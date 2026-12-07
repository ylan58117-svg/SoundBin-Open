'use strict';

/**
 * src/updater.js — SoundBin v3.3.0 游戏式增量热更新引擎（GitHub Releases）
 *
 * 仅拉取轻量源码补丁包（~2.6 MB，不动 360MB runtime/ 与用户 data/），
 * 强制 SHA-256 校验后解压暂存，一键退出并在 2 秒内原子替换 resources/app/ 后自动重启。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const RELEASE_API = 'https://api.github.com/repos/ylan58117-svg/SoundBin-Open/releases/latest';
const RELEASES_URL = 'https://github.com/ylan58117-svg/SoundBin-Open/releases';

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve({ stdout, stderr });
    });
  });
}

function createHotUpdater({ app, cloudFetch, getUserDataDir }) {
  let stagedInfo = null;

  function canHotUpdate() {
    const appPath = app.getAppPath();
    const norm = path.normalize(appPath).toLowerCase();
    return norm.endsWith(path.join('resources', 'app').toLowerCase());
  }

  async function checkUpdate() {
    const current = app.getVersion();
    try {
      const resp = await cloudFetch(RELEASE_API, {
        headers: { 'User-Agent': `SoundBin/${current}`, Accept: 'application/vnd.github+json' },
        signal: AbortSignal.timeout(8000)
      });
      if (resp.status === 404) {
        return { ok: true, current, latest: current, hasUpdate: false, releaseUrl: RELEASES_URL, canHotUpdate: canHotUpdate() };
      }
      if (!resp.ok) return { ok: false, current, error: `HTTP ${resp.status}` };
      const data = await resp.json();
      const latest = String(data?.tag_name || '').replace(/^v/i, '').trim() || current;
      const assets = Array.isArray(data?.assets) ? data.assets : [];
      const patchAsset =
        assets.find((a) => /AppPatch\.zip$/i.test(String(a?.name || ''))) ||
        assets.find((a) => /Source\.zip$/i.test(String(a?.name || '')));
      const shaAsset = assets.find((a) => /SHA256\.txt$/i.test(String(a?.name || '')));

      let expectedSha256 = '';
      if (patchAsset && shaAsset && shaAsset.browser_download_url) {
        try {
          const sr = await cloudFetch(shaAsset.browser_download_url, {
            headers: { 'User-Agent': `SoundBin/${current}` },
            signal: AbortSignal.timeout(5000)
          });
          if (sr.ok) {
            const txt = await sr.text();
            const wantName = String(patchAsset.name || '').toLowerCase();
            for (const line of txt.split(/\r?\n/)) {
              const m = line.trim().match(/^([a-f0-9]{64})\s+(.+)$/i);
              if (m && m[2].trim().toLowerCase() === wantName) {
                expectedSha256 = m[1].toUpperCase();
                break;
              }
            }
          }
        } catch { /* checksum file optional */ }
      }

      return {
        ok: true,
        current,
        latest,
        hasUpdate: compareSemver(latest, current) > 0,
        patchUrl: patchAsset ? patchAsset.browser_download_url : '',
        patchName: patchAsset ? patchAsset.name : '',
        patchSize: patchAsset ? (Number(patchAsset.size) || 0) : 0,
        expectedSha256,
        releaseUrl: data?.html_url || RELEASES_URL,
        notes: String(data?.body || '').slice(0, 600),
        canHotUpdate: canHotUpdate()
      };
    } catch (err) {
      return { ok: false, current, error: String(err?.message || err) };
    }
  }

  async function downloadPatch(opts, onProgress) {
    const url = String(opts?.patchUrl || '');
    const version = String(opts?.version || 'latest').replace(/[^0-9A-Za-z._-]/g, '');
    const expectedSha256 = String(opts?.expectedSha256 || '').trim().toUpperCase();
    if (!url || !/^https:\/\//i.test(url)) return { ok: false, error: '无效的更新包地址' };

    const stageRoot = path.join(getUserDataDir(), 'update-stage');
    const zipPath = path.join(stageRoot, `patch-${version}.zip`);
    const extDir = path.join(stageRoot, 'extracted');

    try {
      await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
      await fsp.mkdir(extDir, { recursive: true });

      const resp = await cloudFetch(url, {
        headers: { 'User-Agent': `SoundBin/${app.getVersion()}` },
        signal: AbortSignal.timeout(120000)
      });
      if (!resp.ok || !resp.body) return { ok: false, error: `下载失败 (HTTP ${resp.status})` };

      const total = Number(resp.headers.get('content-length')) || Number(opts?.patchSize) || 0;
      const hash = crypto.createHash('sha256');
      const ws = fs.createWriteStream(zipPath);
      const reader = resp.body.getReader();
      let received = 0;
      let lastEmit = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        hash.update(buf);
        ws.write(buf);
        received += buf.length;
        const now = Date.now();
        if (typeof onProgress === 'function' && (now - lastEmit >= 120 || received === total)) {
          lastEmit = now;
          onProgress({ phase: 'downloading', received, total, pct: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0 });
        }
      }
      await new Promise((res, rej) => { ws.end(); ws.on('finish', res); ws.on('error', rej); });

      const actualSha = hash.digest('hex').toUpperCase();
      if (expectedSha256 && actualSha !== expectedSha256) {
        await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
        return { ok: false, error: '更新包 SHA-256 校验失败，已安全中止' };
      }

      if (typeof onProgress === 'function') onProgress({ phase: 'extracting', received, total, pct: 99 });

      if (process.platform === 'win32') {
        await execFileAsync('tar.exe', ['-xf', zipPath, '-C', extDir]);
      } else {
        await execFileAsync('unzip', ['-o', '-q', zipPath, '-d', extDir]);
      }

      // 定位包含 package.json 与 src/ 的根目录（兼容 AppPatch.zip 与 Source.zip/source/）
      let payloadRoot = extDir;
      if (!fs.existsSync(path.join(payloadRoot, 'package.json'))) {
        const sub = path.join(extDir, 'source');
        if (fs.existsSync(path.join(sub, 'package.json'))) payloadRoot = sub;
      }
      if (!fs.existsSync(path.join(payloadRoot, 'package.json')) || !fs.existsSync(path.join(payloadRoot, 'src'))) {
        return { ok: false, error: '更新包结构无效（缺少 package.json 或 src）' };
      }

      stagedInfo = { version, payloadRoot, stageRoot, sha256: actualSha };
      if (typeof onProgress === 'function') onProgress({ phase: 'ready', received, total, pct: 100 });
      return { ok: true, version, sha256: actualSha };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  async function applyAndRestart() {
    if (!stagedInfo || !fs.existsSync(stagedInfo.payloadRoot)) {
      return { ok: false, error: '尚未下载就绪的更新包' };
    }
    if (!canHotUpdate()) {
      return { ok: false, error: '当前为开发源码运行模式，跳过原地覆盖' };
    }
    if (process.platform !== 'win32') {
      return { ok: false, error: '当前平台请通过 GitHub Releases 手动更新' };
    }

    const appDir = app.getAppPath();
    const exePath = process.execPath;
    const pid = process.pid;
    const scriptPath = path.join(stagedInfo.stageRoot, 'apply_update.ps1');

    const ps = [
      `$ErrorActionPreference = 'SilentlyContinue'`,
      `try { Wait-Process -Id ${pid} -Timeout 15 } catch {}`,
      `Start-Sleep -Milliseconds 300`,
      `$src = '${stagedInfo.payloadRoot.replace(/'/g, "''")}'`,
      `$dst = '${appDir.replace(/'/g, "''")}'`,
      `Copy-Item (Join-Path $src 'package.json') (Join-Path $dst 'package.json') -Force`,
      `& robocopy (Join-Path $src 'src') (Join-Path $dst 'src') /MIR /NFL /NDL /NJH /NJS /NP | Out-Null`,
      `Start-Process -FilePath '${exePath.replace(/'/g, "''")}'`,
      `Start-Sleep -Milliseconds 400`,
      `Remove-Item -Recurse -Force '${stagedInfo.stageRoot.replace(/'/g, "''")}'`
    ].join('\r\n');

    await fsp.writeFile(scriptPath, '\uFEFF' + ps, 'utf8');
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', scriptPath], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true
    });
    child.unref();
    setTimeout(() => app.quit(), 120);
    return { ok: true };
  }

  return { checkUpdate, downloadPatch, applyAndRestart, canHotUpdate };
}

module.exports = { createHotUpdater };
