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
const { execFileSync } = require('node:child_process');

const PREFIX = 'v2:';
const masterCache = new Map();

function dpapiTransform(action, b64Input) {
  if (process.platform !== 'win32') return null;
  const script = [
    'Add-Type -AssemblyName System.Security;',
    `$b=[Convert]::FromBase64String($env:SB_VAULT_IN);`,
    action === 'protect'
      ? `$o=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);`
      : `$o=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);`,
    '[Console]::Write([Convert]::ToBase64String($o))'
  ].join(' ');
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
        {
          encoding: 'utf8',
          timeout: attempt === 0 ? 15000 : 20000,
          windowsHide: true,
          env: { ...process.env, SB_VAULT_IN: b64Input }
        }
      );
      const trimmed = String(out || '').trim();
      if (trimmed) return Buffer.from(trimmed, 'base64');
    } catch {
      /* retry once on cold PowerShell startup / transient DPAPI delay */
    }
  }
  return null;
}

function macKeychainGet(account) {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync(
      '/usr/bin/security',
      ['find-generic-password', '-a', account, '-s', 'SoundBin.Vault', '-w'],
      { encoding: 'utf8', timeout: 4500, stdio: ['ignore', 'pipe', 'ignore'] }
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
      { encoding: 'utf8', timeout: 4500, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return true;
  } catch {
    return false;
  }
}

function getMasterKey(vaultDir, { createIfMissing = false } = {}) {
  const keyFile = path.join(vaultDir, 'vault.key');
  if (masterCache.has(keyFile)) return masterCache.get(keyFile);

  if (fs.existsSync(keyFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
      if (raw && raw.mode === 'dpapi' && typeof raw.blob === 'string') {
        const plain = dpapiTransform('unprotect', raw.blob);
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
      // 3.2.0 安全保护：已存在合法 DPAPI / Keychain 保险库文件时，解封失败绝不覆盖重写（防止瞬时超时误毁已有密钥）
      if (raw && (raw.mode === 'dpapi' || raw.mode === 'keychain')) return null;
    } catch { /* recreate only if requested and unreadable */ }
    if (!createIfMissing) return null;
  }

  if (!createIfMissing) return null;
  const master = crypto.randomBytes(32);
  let doc = { v: 1, mode: 'raw', blob: master.toString('base64') };
  if (process.platform === 'win32') {
    const enc = dpapiTransform('protect', master.toString('base64'));
    if (enc && enc.length > 0) {
      doc = { v: 1, mode: 'dpapi', blob: enc.toString('base64') };
    }
  } else if (process.platform === 'darwin') {
    const account = 'master-key';
    if (macKeychainSet(account, master.toString('base64'))) {
      doc = { v: 1, mode: 'keychain', account };
    }
  }
  try {
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(keyFile, JSON.stringify(doc, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch { /* keep in memory */ }
  masterCache.set(keyFile, master);
  return master;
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

module.exports = { encryptSecret, decryptVaultBlob, resolveSecret };
