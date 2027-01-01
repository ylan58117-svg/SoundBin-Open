'use strict';

/**
 * src/vault.js — 2.9.0 跨便携版加密密钥保险库（Windows DPAPI CurrentUser + AES-256-GCM）
 *
 * 解决 Electron safeStorage 绑定单目录 Local State 密钥导致「升级新便携版后 shared 密钥必解密失败」的问题：
 * - 主密钥（32 字节随机值）用本机当前用户 DPAPI 保护后存于 %APPDATA%\SoundBin\shared\vault.key
 * - 所有 API Key 用主密钥通过 Node 原生 AES-256-GCM 加密为 v2:<base64>
 * - 同一 Windows 账户下任意版本的便携目录均可无缝解密，且磁盘文件脱离本机账户无法读取
 * - 兼容旧版 safeStorage keyEnc：解密成功自动静默升级为 keyVault；解密失败标记 keyUnreadable
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');

const PREFIX = 'v2:';
const masterCache = new Map();
const warmupInflight = new Map();
let lastVaultWarning = null;

function buildDpapiScript(action) {
  return [
    'Add-Type -AssemblyName System.Security;',
    '$b=[Convert]::FromBase64String($env:SB_VAULT_IN);',
    action === 'protect'
      ? '$o=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);'
      : '$o=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);',
    '[Console]::Write([Convert]::ToBase64String($o))'
  ].join(' ');
}

function classifyPsError(err) {
  const stderr = String(err?.stderr || err?.message || '').toLowerCase();
  if (stderr.includes('constrainedlanguage') || stderr.includes('core types') || stderr.includes('language mode')) {
    return { code: 'dpapi-constrained-language', message: 'PowerShell 处于企业受限语言模式，无法调用 DPAPI；将改用系统原生 safeStorage 加密保存，绝不静默落盘明文' };
  }
  if (stderr.includes('etimedout') || stderr.includes('timed out')) {
    return { code: 'dpapi-timeout', message: 'DPAPI 响应超时，已避免阻塞主线程并回退原生 safeStorage 加密' };
  }
  return { code: 'dpapi-unavailable', message: 'DPAPI 不可用，将改用系统原生 safeStorage 加密保存' };
}

function dpapiTransformSync(action, b64Input) {
  if (process.platform !== 'win32') return null;
  const script = buildDpapiScript(action);
  try {
    // 3.7.0 限制单次 4s 超时（替代旧版 15s+20s=35s 同步卡死主线程），受限语言模式立即识破并上报告警
    const out = execFileSync(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-InputFormat', 'None', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      {
        encoding: 'utf8',
        timeout: 6000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, SB_VAULT_IN: b64Input }
      }
    );
    const trimmed = String(out || '').trim();
    if (trimmed) {
      lastVaultWarning = null;
      return Buffer.from(trimmed, 'base64');
    }
    lastVaultWarning = { code: 'dpapi-empty', message: 'DPAPI 返回空结果，已回退原生 safeStorage 加密' };
  } catch (err) {
    lastVaultWarning = classifyPsError(err);
  }
  return null;
}

function dpapiTransformAsync(action, b64Input) {
  if (process.platform !== 'win32') return Promise.resolve(null);
  const script = buildDpapiScript(action);
  return new Promise((resolve) => {
    execFile(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-InputFormat', 'None', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
      {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
        env: { ...process.env, SB_VAULT_IN: b64Input }
      },
      (err, stdout, stderr) => {
        if (err) {
          lastVaultWarning = classifyPsError({ message: err.message, stderr });
          resolve(null);
          return;
        }
        const trimmed = String(stdout || '').trim();
        if (trimmed) {
          lastVaultWarning = null;
          resolve(Buffer.from(trimmed, 'base64'));
        } else {
          lastVaultWarning = { code: 'dpapi-empty', message: 'DPAPI 返回空结果' };
          resolve(null);
        }
      }
    );
  });
}

function macKeychainGet(account) {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-a', account, '-s', 'SoundBin.Vault', '-w'],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    const trimmed = String(out || '').trim();
    return trimmed ? Buffer.from(trimmed, 'base64') : null;
  } catch {
    return null;
  }
}

function macKeychainSet(account, b64Secret) {
  if (process.platform !== 'darwin') return false;
  try {
    execFileSync(
      '/usr/bin/security',
      ['add-generic-password', '-U', '-a', account, '-s', 'SoundBin.Vault', '-w', b64Secret],
      { encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return true;
  } catch {
    return false;
  }
}

/** 3.7.0 启动后异步预热 DPAPI 主密钥缓存，使后续读写密钥主线程 0 ms 阻塞 */
function warmupMasterKeyAsync(vaultDir) {
  if (!vaultDir) return Promise.resolve(false);
  const keyFile = path.join(vaultDir, 'vault.key');
  if (masterCache.has(keyFile)) return Promise.resolve(true);
  if (warmupInflight.has(keyFile)) return warmupInflight.get(keyFile);
  const p = (async () => {
    try {
      if (!fs.existsSync(keyFile)) return false;
      const raw = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (raw && raw.mode === 'dpapi' && typeof raw.blob === 'string') {
        const plain = await dpapiTransformAsync('unprotect', raw.blob);
        if (plain && plain.length === 32) {
          masterCache.set(keyFile, plain);
          return true;
        }
      } else if (raw && raw.mode === 'raw' && typeof raw.blob === 'string') {
        const plain = Buffer.from(raw.blob, 'base64');
        if (plain.length === 32) {
          masterCache.set(keyFile, plain);
          return true;
        }
      }
      return false;
    } catch {
      return false;
    } finally {
      warmupInflight.delete(keyFile);
    }
  })();
  warmupInflight.set(keyFile, p);
  return p;
}

function getMasterKey(vaultDir, { createIfMissing = false } = {}) {
  const keyFile = path.join(vaultDir, 'vault.key');
  if (masterCache.has(keyFile)) return masterCache.get(keyFile);

  if (fs.existsSync(keyFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (raw && raw.mode === 'dpapi' && typeof raw.blob === 'string') {
        const plain = dpapiTransformSync('unprotect', raw.blob);
        if (plain && plain.length === 32) {
          masterCache.set(keyFile, plain);
          return plain;
        }
      } else if (raw && raw.mode === 'keychain' && typeof raw.account === 'string') {
        const plain = macKeychainGet(raw.account);
        if (plain && plain.length === 32) {
          masterCache.set(keyFile, plain);
          return plain;
        }
      } else if (raw && raw.mode === 'raw' && typeof raw.blob === 'string') {
        const plain = Buffer.from(raw.blob, 'base64');
        if (plain.length === 32) {
          masterCache.set(keyFile, plain);
          return plain;
        }
      }
      // 3.2.0 安全保护：已存在合法 DPAPI / Keychain 保险库文件时，解封失败绝不覆盖重写
      if (raw && (raw.mode === 'dpapi' || raw.mode === 'keychain')) return null;
    } catch { /* recreate only if requested and unreadable */ }
    if (!createIfMissing) return null;
  }

  if (!createIfMissing) return null;
  const master = crypto.randomBytes(32);
  let doc = null;
  if (process.platform === 'win32') {
    const enc = dpapiTransformSync('protect', master.toString('base64'));
    if (enc && enc.length > 0) {
      doc = { v: 1, mode: 'dpapi', blob: enc.toString('base64') };
    }
  } else if (process.platform === 'darwin') {
    const account = 'master-key';
    if (macKeychainSet(account, master.toString('base64'))) {
      doc = { v: 1, mode: 'keychain', account };
    }
  }
  // 3.7.0 严禁在 DPAPI/Keychain 失败（如企业受限语言模式）时静默回退明文主密钥落盘：返回 null 交由上层原生 safeStorage 加密并告警
  if (!doc) {
    if (!lastVaultWarning) {
      lastVaultWarning = { code: 'vault-unprotected', message: '系统保险库不可用，已拒绝明文主密钥落盘，回退原生 safeStorage' };
    }
    return null;
  }
  try {
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(keyFile, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch { /* keep in memory */ }
  masterCache.set(keyFile, master);
  return master;
}

function getVaultStatus() {
  return {
    warning: lastVaultWarning ? { ...lastVaultWarning } : null,
    cachedKeys: masterCache.size
  };
}

function encryptSecret(plain, vaultDir) {
  const text = String(plain || '');
  if (!text) return null;
  const master = getMasterKey(vaultDir, { createIfMissing: true });
  if (!master) return null;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', master, iv);
  const enc = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, enc]).toString('base64');
}

function decryptVaultBlob(blob, vaultDir) {
  if (typeof blob !== 'string' || !blob.startsWith(PREFIX)) return '';
  const master = getMasterKey(vaultDir, { createIfMissing: false });
  if (!master) return '';
  try {
    const raw = Buffer.from(blob.slice(PREFIX.length), 'base64');
    if (raw.length < 29) return '';
    const iv = raw.subarray(0, 12);
    const tag = raw.subarray(12, 28);
    const body = raw.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', master, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function resolveSecret(rec, vaultDir, safeStorage) {
  if (!rec || typeof rec !== 'object') return { key: '', unreadable: false, migrated: false };
  if (rec.keyVault) {
    const k = decryptVaultBlob(rec.keyVault, vaultDir);
    if (k) return { key: k, unreadable: false, migrated: false };
  }
  if (rec.keyEnc && safeStorage && safeStorage.isEncryptionAvailable()) {
    try {
      const k = safeStorage.decryptString(Buffer.from(rec.keyEnc, 'base64'));
      if (k) return { key: k, unreadable: false, migrated: true };
    } catch { /* Local State mismatch across portable folders */ }
  }
  if (typeof rec.keyPlain === 'string' && rec.keyPlain) {
    return { key: rec.keyPlain, unreadable: false, migrated: true };
  }
  const hadStored = !!(rec.keyVault || rec.keyEnc);
  return { key: '', unreadable: hadStored, migrated: false };
}

module.exports = { encryptSecret, decryptVaultBlob, resolveSecret, warmupMasterKeyAsync, getVaultStatus };
