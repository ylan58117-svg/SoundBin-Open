'use strict';

/**
 * src/updater.js — SoundBin v3.3.0 游戏式增量热更新引擎（GitHub Releases）
 *
 * 仅拉取轻量源码补丁包（~2.6 MB，不动 360MB runtime/ 与用户 data/），
 * 强制 SHA-256 校验后解压暂存，一键退出并在 2 秒内原子替换 resources/app/ 后自动重启。
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

const RELEASE_API = 'https://api.github.com/repos/ylan58117-svg/SoundBin-Open/releases/latest';
const RELEASES_URL = 'https://github.com/ylan58117-svg/SoundBin-Open/releases';
const RAW_PKG_URL = 'https://raw.githubusercontent.com/ylan58117-svg/SoundBin-Open/main/package.json';
const ALLOWED_PATCH_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
  'github-releases.githubusercontent.com'
]);

// 3.7.0 项目专属 Ed25519 发版验签公钥（私钥仅离线保存，配合 scripts/sign_release.js 签发 SHA256.txt.sig）
const RELEASE_PUBLIC_KEY_PEM = [
  '-----BEGIN PUBLIC KEY-----',
  'MCowBQYDK2VwAyEADqbAHfkj3hemlzXt7YJNQuBndxg4NWV9RH2A63OQu9k=',
  '-----END PUBLIC KEY-----'
].join('\n');

// 3.6.2 内置多镜像源（均为前缀透传代理；所有下载均强制校验 Ed25519 签名、SHA-256 与 ZIP 文件头，异常自动无缝回退下一线路）
const BUILT_IN_MIRRORS = [
  { id: 'gh-proxy-org', label: '内置镜像 1 (gh-proxy.org)', base: 'https://gh-proxy.org/' },
  { id: 'wget-la', label: '内置镜像 2 (wget.la)', base: 'https://wget.la/' },
  { id: 'gh-proxy-com', label: '内置镜像 3 (gh-proxy.com)', base: 'https://gh-proxy.com/' },
  { id: 'hk-gh-proxy', label: '内置镜像 4 (hk.gh-proxy.org)', base: 'https://hk.gh-proxy.org/' }
];

/** 校验 patchUrl 是否属于官方 GitHub Releases 域名白名单 */
function isAllowedPatchUrl(rawUrl, allowLocalTest = false) {
  const s = String(rawUrl || '').trim();
  if (!s) return false;
  let u;
  try { u = new URL(s); } catch { return false; }
  const host = String(u.hostname || '').toLowerCase();
  if (allowLocalTest && (u.protocol === 'http:' || u.protocol === 'https:') && (host === '127.0.0.1' || host === 'localhost')) {
    return true;
  }
  if (u.protocol !== 'https:') return false;
  if (!ALLOWED_PATCH_HOSTS.has(host)) return false;
  if (host === 'github.com') {
    return /^\/ylan58117-svg\/SoundBin-Open\/releases\/download\//i.test(u.pathname);
  }
  return true;
}

/** Node 原生 Ed25519 验签（零第三方依赖），兼容原始 64B 签名与 Base64 文本签名 */
function verifySha256Signature(shaBytes, sigRaw, publicKeyPem = RELEASE_PUBLIC_KEY_PEM) {
  if (!shaBytes || !sigRaw || !publicKeyPem) return false;
  try {
    const dataBuf = Buffer.isBuffer(shaBytes) ? shaBytes : Buffer.from(String(shaBytes), 'utf8');
    let sigBuf;
    if (Buffer.isBuffer(sigRaw) && sigRaw.length === 64) {
      sigBuf = sigRaw;
    } else {
      const cleaned = Buffer.isBuffer(sigRaw)
        ? sigRaw.toString('utf8').replace(/\s+/g, '')
        : String(sigRaw).replace(/\s+/g, '');
      if (!cleaned) return false;
      sigBuf = Buffer.from(cleaned, 'base64');
      if (sigBuf.length !== 64) return false;
    }
    const pubKey = crypto.createPublicKey(publicKeyPem);
    return crypto.verify(null, dataBuf, pubKey, sigBuf);
  } catch {
    return false;
  }
}

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function normalizeMirrorBase(raw) {
  const s = String(raw || '').trim();
  if (!s) return { ok: true, base: '' };
  const allowed = /^https:\/\//i.test(s) || /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(s);
  if (!allowed) return { ok: false, error: '镜像地址必须以 https:// 开头' };
  const probe = s.replace(/\{url\}|\{encoded_url\}/g, 'https://github.com/test');
  try {
    // eslint-disable-next-line no-new
    new URL(probe);
  } catch {
    return { ok: false, error: '镜像地址格式无效' };
  }
  if (/\{url\}|\{encoded_url\}/.test(s)) return { ok: true, base: s };
  return { ok: true, base: /[/?=]$/.test(s) ? s : `${s}/` };
}

function applyMirrorUrl(targetUrl, base) {
  const u = String(targetUrl || '');
  const b = String(base || '');
  if (!b) return u;
  if (b.includes('{encoded_url}')) return b.replace(/\{encoded_url\}/g, encodeURIComponent(u));
  if (b.includes('{url}')) return b.replace(/\{url\}/g, u);
  return `${b}${u}`;
}

function parseSha256Text(txt, wantName) {
  const lo = String(wantName || '').toLowerCase();
  if (!lo || !txt) return '';
  for (const line of String(txt).split(/\r?\n/)) {
    const m = line.trim().match(/^([a-f0-9]{64})\s+\*?(.+)$/i);
    if (m && m[2].trim().toLowerCase() === lo) return m[1].toUpperCase();
  }
  return '';
}

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(stderr || err.message));
      else resolve({ stdout, stderr });
    });
  });
}

function createHotUpdater({ app, cloudFetch, getUserDataDir, publicKeyPem = RELEASE_PUBLIC_KEY_PEM }) {
  let stagedInfo = null;

  function configPath() {
    return path.join(getUserDataDir(), 'update-config.json');
  }

  function readCustomMirror() {
    try {
      const raw = fs.readFileSync(configPath(), 'utf8');
      const obj = JSON.parse(raw);
      const norm = normalizeMirrorBase(obj && obj.customMirror);
      return norm.ok ? norm.base : '';
    } catch {
      return '';
    }
  }

  function getConfig() {
    return {
      ok: true,
      customMirror: readCustomMirror(),
      builtInMirrors: BUILT_IN_MIRRORS.map((m) => ({ id: m.id, label: m.label, base: m.base }))
    };
  }

  async function setConfig(next = {}) {
    const norm = normalizeMirrorBase(next && next.customMirror);
    if (!norm.ok) return { ok: false, error: norm.error };
    try {
      await fsp.mkdir(getUserDataDir(), { recursive: true });
      const tmp = `${configPath()}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify({ customMirror: norm.base }, null, 2), 'utf8');
      await fsp.rename(tmp, configPath());
      return { ok: true, customMirror: norm.base };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }

  function buildSourceOrder(preferredSourceId = '') {
    const customMirror = readCustomMirror();
    const all = [];
    if (customMirror) {
      all.push({ id: 'custom', label: '自定义镜像', base: customMirror });
    }
    all.push({ id: 'github', label: 'GitHub 官方', base: '' });
    for (const m of BUILT_IN_MIRRORS) all.push(m);

    if (preferredSourceId) {
      const idx = all.findIndex((s) => s.id === preferredSourceId);
      if (idx > 0) {
        const [hit] = all.splice(idx, 1);
        all.unshift(hit);
      }
    }
    return all;
  }

  function canHotUpdate() {
    // 3.7.0 修复 macOS 下误返 true 导致下完整个包才提示手动更新的问题
    if (process.platform !== 'win32') return false;
    const appPath = app.getAppPath();
    const norm = path.normalize(appPath).toLowerCase();
    return norm.endsWith(path.join('resources', 'app').toLowerCase());
  }

  async function fetchExpectedSha(shaUrl, wantName, preferredBase = '', timeoutMs = 8000, sigUrl = '') {
    if (!shaUrl || !wantName) return { sha: '', sigVerified: false, status: 0, error: 'missing-sha-url' };
    const effectiveSigUrl = sigUrl || `${shaUrl}.sig`;
    const current = app.getVersion();
    const tryBases = [];
    if (preferredBase !== null && preferredBase !== undefined) tryBases.push(preferredBase);
    if (!tryBases.includes('')) tryBases.push('');
    for (const m of BUILT_IN_MIRRORS) {
      if (!tryBases.includes(m.base)) tryBases.push(m.base);
    }
    let lastStatus = 0;
    let lastErr = '';
    for (const b of tryBases) {
      try {
        const sr = await cloudFetch(applyMirrorUrl(shaUrl, b), {
          headers: { 'User-Agent': `SoundBin/${current}` },
          signal: AbortSignal.timeout(timeoutMs)
        });
        lastStatus = sr.status;
        if (sr.status === 404 && b === '') return { sha: '', sigVerified: false, status: 404, error: 'sha-not-found' };
        if (!sr.ok) continue;
        const shaBytes = Buffer.from(await sr.arrayBuffer());
        const txt = shaBytes.toString('utf8');
        const sha = parseSha256Text(txt, wantName);
        if (!sha) { lastErr = 'sha-entry-missing'; continue; }

        // 3.7.0 强制拉取并校验 SHA256.txt.sig Ed25519 非对称签名
        const sigResp = await cloudFetch(applyMirrorUrl(effectiveSigUrl, b), {
          headers: { 'User-Agent': `SoundBin/${current}` },
          signal: AbortSignal.timeout(timeoutMs)
        }).catch(() => null);
        if (!sigResp || !sigResp.ok) {
          lastErr = 'signature-missing';
          continue;
        }
        const sigRaw = Buffer.from(await sigResp.arrayBuffer());
        if (!verifySha256Signature(shaBytes, sigRaw, publicKeyPem)) {
          lastErr = 'signature-invalid';
          continue;
        }
        return { sha, sigVerified: true, status: 200, error: '' };
      } catch { /* try next mirror */ }
    }
    return { sha: '', sigVerified: false, status: lastStatus, error: lastErr || 'sha-verify-failed' };
  }

  async function checkViaGithubOfficial(current) {
    const resp = await cloudFetch(RELEASE_API, {
      headers: { 'User-Agent': `SoundBin/${current}`, Accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(8000)
    }).catch(() => null);

    if (resp && resp.status === 404) {
      return { ok: true, latest: current, hasUpdate: false, patchUrl: '', patchName: '', patchSize: 0, expectedSha256: '', sigVerified: false, releaseUrl: RELEASES_URL, notes: '' };
    }

    if (resp && resp.ok) {
      const data = await resp.json();
      const latest = String(data?.tag_name || '').replace(/^v/i, '').trim() || current;
      const assets = Array.isArray(data?.assets) ? data.assets : [];
      const patchAsset =
        assets.find((a) => /AppPatch\.zip$/i.test(String(a?.name || ''))) ||
        assets.find((a) => /Source\.zip$/i.test(String(a?.name || '')));
      const shaAsset = assets.find((a) => /SHA256\.txt$/i.test(String(a?.name || '')));
      const sigAsset = assets.find((a) => /SHA256\.txt\.sig$/i.test(String(a?.name || '')));
      const patchUrl = patchAsset ? patchAsset.browser_download_url : '';
      const patchName = patchAsset ? patchAsset.name : '';
      const patchSize = patchAsset ? (Number(patchAsset.size) || 0) : 0;
      const shaUrl = shaAsset ? shaAsset.browser_download_url : '';
      const sigUrl = sigAsset ? sigAsset.browser_download_url : (shaUrl ? `${shaUrl}.sig` : '');
      const releaseUrl = data?.html_url || RELEASES_URL;
      const notes = String(data?.body || '').slice(0, 600);
      const hasUpdate = compareSemver(latest, current) > 0;
      const verified = hasUpdate ? await fetchExpectedSha(shaUrl, patchName, '', 8000, sigUrl) : { sha: '', sigVerified: false };
      return {
        ok: true,
        latest,
        hasUpdate,
        patchUrl: verified.sigVerified ? patchUrl : '',
        patchName,
        patchSize,
        expectedSha256: verified.sigVerified ? verified.sha : '',
        sigVerified: !!verified.sigVerified,
        sigError: verified.sigVerified ? '' : (verified.error || ''),
        releaseUrl,
        notes
      };
    }

    // 共享代理 IP 容易触发 GitHub API 60次/h HTTP 403 限流，回退免限流的 releases/latest 跳转页
    const webResp = await cloudFetch(`${RELEASES_URL}/latest`, {
      headers: { 'User-Agent': `SoundBin/${current}`, Accept: 'text/html' },
      redirect: 'follow',
      signal: AbortSignal.timeout(8000)
    });
    if (!webResp || !webResp.ok) {
      throw new Error(resp ? `HTTP ${resp.status}` : `HTTP ${webResp ? webResp.status : 'ERR'}`);
    }
    const finalUrl = String(webResp.url || '');
    const tagM = /\/releases\/tag\/v?([^/?#]+)/i.exec(finalUrl);
    let latest = '';
    if (!tagM) {
      const html = await webResp.text().catch(() => '');
      const m2 = /\/releases\/tag\/v?([0-9]+\.[0-9]+\.[0-9A-Za-z.-]+)/i.exec(html);
      if (!m2) throw new Error(resp ? `HTTP ${resp.status}` : 'release-tag-not-found');
      latest = m2[1];
    } else {
      latest = tagM[1];
    }
    const tag = latest.startsWith('v') ? latest : `v${latest}`;
    const patchName = `SoundBin-${latest}-AppPatch.zip`;
    const patchUrl = `${RELEASES_URL}/download/${tag}/${patchName}`;
    const shaUrl = `${RELEASES_URL}/download/${tag}/SoundBin-${latest}-SHA256.txt`;
    const releaseUrl = `${RELEASES_URL}/tag/${tag}`;
    const hasUpdate = compareSemver(latest, current) > 0;
    const verified = hasUpdate ? await fetchExpectedSha(shaUrl, patchName, '') : { sha: '', sigVerified: false };
    return {
      ok: true,
      latest,
      hasUpdate,
      patchUrl: verified.sigVerified ? patchUrl : '',
      patchName,
      patchSize: 0,
      expectedSha256: verified.sigVerified ? verified.sha : '',
      sigVerified: !!verified.sigVerified,
      sigError: verified.sigVerified ? '' : (verified.error || ''),
      releaseUrl,
      notes: ''
    };
  }

  async function checkViaMirror(src, current) {
    let latest = '';
    let patchName = '';
    let patchUrl = '';
    let patchSize = 0;
    let shaUrl = '';
    let releaseUrl = RELEASES_URL;
    let notes = '';

    // 1) 通过镜像读取主分支 package.json 获取最新版本号（绝大多数 GitHub 下载镜像放行 raw.githubusercontent.com）
    const pkgResp = await cloudFetch(applyMirrorUrl(RAW_PKG_URL, src.base), {
      headers: { 'User-Agent': `SoundBin/${current}`, Accept: 'application/json, text/plain, */*' },
      signal: AbortSignal.timeout(7000)
    }).catch(() => null);

    if (pkgResp && pkgResp.ok) {
      const txt = await pkgResp.text();
      try {
        const pkg = JSON.parse(txt);
        const ver = String(pkg && pkg.version || '').replace(/^v/i, '').trim();
        if (/^\d+\.\d+\.\d+/.test(ver)) latest = ver;
      } catch { /* fallback to API via mirror */ }
    }

    // 2) 若自定义镜像直接反代了 GitHub API，也兼容解析 releases/latest JSON
    if (!latest) {
      const apiResp = await cloudFetch(applyMirrorUrl(RELEASE_API, src.base), {
        headers: { 'User-Agent': `SoundBin/${current}`, Accept: 'application/vnd.github+json, application/json' },
        signal: AbortSignal.timeout(6000)
      }).catch(() => null);
      if (apiResp && apiResp.ok) {
        const data = await apiResp.json().catch(() => null);
        const ver = String(data?.tag_name || '').replace(/^v/i, '').trim();
        if (/^\d+\.\d+\.\d+/.test(ver)) {
          latest = ver;
          const assets = Array.isArray(data?.assets) ? data.assets : [];
          const patchAsset =
            assets.find((a) => /AppPatch\.zip$/i.test(String(a?.name || ''))) ||
            assets.find((a) => /Source\.zip$/i.test(String(a?.name || '')));
          const shaAsset = assets.find((a) => /SHA256\.txt$/i.test(String(a?.name || '')));
          patchName = patchAsset ? patchAsset.name : '';
          patchUrl = patchAsset ? patchAsset.browser_download_url : '';
          patchSize = patchAsset ? (Number(patchAsset.size) || 0) : 0;
          shaUrl = shaAsset ? shaAsset.browser_download_url : '';
          releaseUrl = data?.html_url || RELEASES_URL;
          notes = String(data?.body || '').slice(0, 600);
        }
      }
    }

    if (!latest) throw new Error('mirror-version-unavailable');

    const tag = latest.startsWith('v') ? latest : `v${latest}`;
    if (!patchName) patchName = `SoundBin-${latest}-AppPatch.zip`;
    if (!patchUrl) patchUrl = `${RELEASES_URL}/download/${tag}/${patchName}`;
    if (!shaUrl) shaUrl = `${RELEASES_URL}/download/${tag}/SoundBin-${latest}-SHA256.txt`;
    if (releaseUrl === RELEASES_URL) releaseUrl = `${RELEASES_URL}/tag/${tag}`;

    const isNewer = compareSemver(latest, current) > 0;
    let expectedSha256 = '';
    let sigVerified = false;
    if (isNewer) {
      // 3.7.0 镜像拉取 SHA256.txt + SHA256.txt.sig 并强制通过内置 Ed25519 公钥验签
      const verified = await fetchExpectedSha(shaUrl, patchName, src.base, 7000);
      if (!verified.sigVerified && verified.status === 404) {
        return { ok: true, latest: current, hasUpdate: false, patchUrl: '', patchName: '', patchSize: 0, expectedSha256: '', sigVerified: false, releaseUrl: RELEASES_URL, notes: '' };
      }
      if (!verified.sigVerified || !verified.sha) {
        throw new Error(verified.error || 'mirror-signature-verify-failed');
      }
      expectedSha256 = verified.sha;
      sigVerified = true;
    }

    return { ok: true, latest, hasUpdate: isNewer, patchUrl, patchName, patchSize, expectedSha256, sigVerified, releaseUrl, notes };
  }

  async function checkUpdate(opts = {}) {
    const current = app.getVersion();
    const skipSet = new Set(Array.isArray(opts?.skipSources) ? opts.skipSources : []);
    const sources = buildSourceOrder(opts?.preferredSourceId || '').filter((s) => !skipSet.has(s.id));
    const triedSources = [];
    const errors = [];

    for (const src of sources) {
      triedSources.push(src.id);
      try {
        const r = src.base
          ? await checkViaMirror(src, current)
          : await checkViaGithubOfficial(current);
        return {
          ...r,
          current,
          canHotUpdate: canHotUpdate(),
          sourceId: src.id,
          sourceLabel: src.label,
          triedSources
        };
      } catch (err) {
        errors.push(`${src.label}: ${String(err?.message || err)}`);
      }
    }
    return {
      ok: false,
      current,
      error: errors.length ? errors[0] : '所有更新线路均不可达',
      triedSources
    };
  }

  async function downloadPatch(opts, onProgress) {
    const canonicalUrl = String(opts?.patchUrl || '');
    const version = String(opts?.version || 'latest').replace(/[^0-9A-Za-z._-]/g, '');
    const expectedSha256 = String(opts?.expectedSha256 || '').trim().toUpperCase();
    if (!isAllowedPatchUrl(canonicalUrl, !!opts?.allowLocalTest)) {
      return { ok: false, error: '更新包地址不在官方域名白名单内，已拒绝下载' };
    }
    if (!/^[A-F0-9]{64}$/.test(expectedSha256)) {
      return { ok: false, error: '缺少或无效的 SHA-256 校验值，已拒绝下载未签名更新包' };
    }

    const skipSet = new Set(Array.isArray(opts?.skipSources) ? opts.skipSources : []);
    const sources = buildSourceOrder(opts?.preferredSourceId || '').filter((s) => !skipSet.has(s.id));
    const stageRoot = path.join(getUserDataDir(), 'update-stage');
    const zipPath = path.join(stageRoot, `patch-${version}.zip`);
    const extDir = path.join(stageRoot, 'extracted');
    const errors = [];

    for (let idx = 0; idx < sources.length; idx++) {
      const src = sources[idx];
      const dlUrl = applyMirrorUrl(canonicalUrl, src.base);
      try {
        await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
        await fsp.mkdir(extDir, { recursive: true });

        if (typeof onProgress === 'function') {
          onProgress({ phase: 'downloading', source: src.label, sourceId: src.id, received: 0, total: Number(opts?.patchSize) || 0, pct: 0 });
        }

        const resp = await cloudFetch(dlUrl, {
          headers: { 'User-Agent': `SoundBin/${app.getVersion()}` },
          signal: AbortSignal.timeout(90000)
        });
        if (!resp || !resp.ok || !resp.body) {
          throw new Error(`HTTP ${resp ? resp.status : 'ERR'}`);
        }
        const ct = String(resp.headers.get('content-type') || '').toLowerCase();
        if (ct.includes('text/html')) {
          throw new Error('镜像返回了网页而非压缩包');
        }

        const total = Number(resp.headers.get('content-length')) || Number(opts?.patchSize) || 0;
        const hash = crypto.createHash('sha256');
        const ws = fs.createWriteStream(zipPath);
        let writeErr = null;
        ws.on('error', (e) => { writeErr = e; });
        const reader = resp.body.getReader();
        let received = 0;
        let lastEmit = 0;
        let headBytes = Buffer.alloc(0);

        try {
          while (true) {
            if (writeErr) throw writeErr;
            const { done, value } = await reader.read();
            if (done) break;
            const buf = Buffer.from(value);
            if (headBytes.length < 4) {
              headBytes = Buffer.concat([headBytes, buf.subarray(0, 4 - headBytes.length)]);
              if (headBytes.length >= 2 && (headBytes[0] !== 0x50 || headBytes[1] !== 0x4B)) {
                throw new Error('下载内容非有效 ZIP 文件');
              }
            }
            hash.update(buf);
            if (!ws.write(buf)) {
              await new Promise((res, rej) => {
                if (writeErr) return rej(writeErr);
                const onErr = (e) => { ws.removeListener('drain', onDrain); rej(e); };
                const onDrain = () => { ws.removeListener('error', onErr); res(); };
                ws.once('error', onErr);
                ws.once('drain', onDrain);
              });
            }
            received += buf.length;
            const now = Date.now();
            if (typeof onProgress === 'function' && (now - lastEmit >= 120 || (total > 0 && received === total))) {
              lastEmit = now;
              onProgress({
                phase: 'downloading',
                source: src.label,
                sourceId: src.id,
                received,
                total,
                pct: total > 0 ? Math.min(99, Math.round((received / total) * 100)) : 0
              });
            }
          }
        } catch (streamErr) {
          try { reader.cancel(); } catch { /* ignore */ }
          try { ws.destroy(); } catch { /* ignore */ }
          throw streamErr;
        }
        await new Promise((res, rej) => {
          if (writeErr) return rej(writeErr);
          ws.once('finish', res);
          ws.once('error', rej);
          ws.end();
        });

        if (received < 128) throw new Error('更新包体积异常');
        const actualSha = hash.digest('hex').toUpperCase();
        if (actualSha !== expectedSha256) {
          throw new Error('SHA-256 校验不匹配');
        }

        if (typeof onProgress === 'function') {
          onProgress({ phase: 'extracting', source: src.label, sourceId: src.id, received, total, pct: 99 });
        }

        if (process.platform === 'win32') {
          try {
            await execFileAsync('tar.exe', ['-xf', zipPath, '-C', extDir], { timeout: 60000 });
          } catch {
            const psCmd = `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${extDir.replace(/'/g, "''")}' -Force`;
            const b64 = Buffer.from(psCmd, 'utf16le').toString('base64');
            await execFileAsync('powershell.exe', ['-NoProfile', '-InputFormat', 'None', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', b64], { timeout: 60000 });
          }
        } else {
          await execFileAsync('unzip', ['-o', '-q', zipPath, '-d', extDir], { timeout: 60000 });
        }

        // 定位包含 package.json 与 src/ 的根目录（兼容 AppPatch.zip 与 Source.zip/source/）
        let payloadRoot = extDir;
        if (!fs.existsSync(path.join(payloadRoot, 'package.json'))) {
          const sub = path.join(extDir, 'source');
          if (fs.existsSync(path.join(sub, 'package.json'))) payloadRoot = sub;
        }
        if (!fs.existsSync(path.join(payloadRoot, 'package.json')) || !fs.existsSync(path.join(payloadRoot, 'src'))) {
          throw new Error('更新包结构无效（缺少 package.json 或 src）');
        }

        stagedInfo = { version, payloadRoot, stageRoot, sha256: actualSha, sourceId: src.id, sourceLabel: src.label };
        if (typeof onProgress === 'function') {
          onProgress({ phase: 'ready', source: src.label, sourceId: src.id, received, total, pct: 100 });
        }
        return { ok: true, version, sha256: actualSha, sourceId: src.id, sourceLabel: src.label };
      } catch (err) {
        const msg = String(err?.message || err);
        errors.push(`${src.label}: ${msg}`);
        await fsp.rm(stageRoot, { recursive: true, force: true }).catch(() => {});
        const nextSrc = sources[idx + 1];
        if (nextSrc && typeof onProgress === 'function') {
          onProgress({ phase: 'fallback', failedSource: src.label, source: nextSrc.label, sourceId: nextSrc.id, reason: msg, pct: 0 });
        }
      }
    }

    return { ok: false, error: errors.length ? `所有线路下载失败（${errors[0]}）` : '更新包下载失败' };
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
    const appRoot = path.dirname(exePath);
    const pid = process.pid;
    const logPath = path.join(getUserDataDir(), 'update-last.log');
    const scriptPath = path.join(os.tmpdir(), `soundbin-hotupdate-${pid}-${Date.now()}.ps1`);
    const psQuote = (s) => `'${String(s || '').replace(/'/g, "''")}'`;

    // 若启动时显式传了 --user-data-dir=...，重启时原样透传；普通便携版不传以沿用 SoundBin.exe 同级 data\
    const forwardArgs = process.argv.slice(1).filter((a) => /^--user-data-dir=/i.test(String(a || '')));
    const psArgsExpr = forwardArgs.length
      ? `@(${forwardArgs.map((a) => psQuote(a)).join(', ')})`
      : '@()';

    const ps = [
      `$ErrorActionPreference = 'Continue'`,
      `$log = ${psQuote(logPath)}`,
      `function Write-UpdLog([string]$msg) {`,
      `  try {`,
      `    $line = ("[{0}] {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff'), $msg)`,
      `    Add-Content -LiteralPath $log -Value $line -Encoding UTF8`,
      `  } catch {}`,
      `}`,
      `try { Set-Content -LiteralPath $log -Value ("[{0}] HotUpdate start: pid=${pid} targetVersion=${stagedInfo.version}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss.fff')) -Encoding UTF8 } catch {}`,
      `$src = ${psQuote(stagedInfo.payloadRoot)}`,
      `$dst = ${psQuote(appDir)}`,
      `$exe = ${psQuote(exePath)}`,
      `$workDir = ${psQuote(appRoot)}`,
      `$stage = ${psQuote(stagedInfo.stageRoot)}`,
      `$selfScript = ${psQuote(scriptPath)}`,
      `$extraArgs = ${psArgsExpr}`,
      `Write-UpdLog "src=$src"`,
      `Write-UpdLog "dst=$dst"`,
      `Write-UpdLog "exe=$exe"`,
      `# 1) 等待旧主进程退出（超时则强杀防止单实例锁或句柄占用）`,
      `try {`,
      `  $p = Get-Process -Id ${pid} -ErrorAction SilentlyContinue`,
      `  if ($p) {`,
      `    $exited = $p.WaitForExit(15000)`,
      `    if (-not $exited) {`,
      `      Write-UpdLog "Main PID ${pid} still alive after 15s, forcing stop"`,
      `      Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`,
      `      Start-Sleep -Milliseconds 500`,
      `    }`,
      `  }`,
      `} catch { Write-UpdLog ("Wait main pid warn: " + $_.Exception.Message) }`,
      `# 2) 等待同路径残留子进程（GPU/Renderer/Worker）退出释放文件锁`,
      `for ($w = 0; $w -lt 20; $w++) {`,
      `  $left = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq $exe })`,
      `  if ($left.Count -eq 0) { break }`,
      `  if ($w -ge 12) {`,
      `    foreach ($lp in $left) { Stop-Process -Id $lp.Id -Force -ErrorAction SilentlyContinue }`,
      `  }`,
      `  Start-Sleep -Milliseconds 250`,
      `}`,
      `Start-Sleep -Milliseconds 300`,
      `# 3) 先备份旧 src/ 与 package.json，再原子镜像覆盖，失败可自动回滚`,
      `$bakDir = Join-Path $dst '_update_rollback_bak'`,
      `try {`,
      `  if (Test-Path -LiteralPath $bakDir) { Remove-Item -LiteralPath $bakDir -Recurse -Force -ErrorAction SilentlyContinue }`,
      `  New-Item -ItemType Directory -Path (Join-Path $bakDir 'src') -Force | Out-Null`,
      `  Copy-Item -LiteralPath (Join-Path $dst 'package.json') -Destination (Join-Path $bakDir 'package.json') -Force -ErrorAction SilentlyContinue`,
      `  & robocopy (Join-Path $dst 'src') (Join-Path $bakDir 'src') /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null`,
      `} catch { Write-UpdLog ("Backup warn: " + $_.Exception.Message) }`,
      `$copiedOk = $false`,
      `for ($try = 1; $try -le 5; $try++) {`,
      `  try {`,
      `    Copy-Item -LiteralPath (Join-Path $src 'package.json') -Destination (Join-Path $dst 'package.json') -Force -ErrorAction Stop`,
      `    & robocopy (Join-Path $src 'src') (Join-Path $dst 'src') /MIR /R:3 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null`,
      `    $rc = $LASTEXITCODE`,
      `    Write-UpdLog "Attempt $try robocopy exit=$rc"`,
      `    if ($rc -lt 8) {`,
      `      $pkgNow = Get-Content -LiteralPath (Join-Path $dst 'package.json') -Raw -Encoding UTF8`,
      `      if ($pkgNow -match '"version"') { $copiedOk = $true; break }`,
      `    }`,
      `  } catch {`,
      `    Write-UpdLog ("Attempt $try copy err: " + $_.Exception.Message)`,
      `  }`,
      `  Start-Sleep -Milliseconds 600`,
      `}`,
      `if (-not $copiedOk -and (Test-Path -LiteralPath (Join-Path $bakDir 'package.json'))) {`,
      `  Write-UpdLog "Update failed after retries, rolling back from backup"`,
      `  try {`,
      `    Copy-Item -LiteralPath (Join-Path $bakDir 'package.json') -Destination (Join-Path $dst 'package.json') -Force -ErrorAction SilentlyContinue`,
      `    & robocopy (Join-Path $bakDir 'src') (Join-Path $dst 'src') /MIR /R:2 /W:1 /NFL /NDL /NJH /NJS /NP | Out-Null`,
      `  } catch {}`,
      `}`,
      `try { if (Test-Path -LiteralPath $bakDir) { Remove-Item -LiteralPath $bakDir -Recurse -Force -ErrorAction SilentlyContinue } } catch {}`,
      `Write-UpdLog "Copy result: copiedOk=$copiedOk"`,
      `# 4) 无论成败重新拉起 SoundBin.exe，确保用户不会停在黑屏/未启动状态`,
      `try {`,
      `  if ($extraArgs.Count -gt 0) {`,
      `    $proc = Start-Process -FilePath $exe -ArgumentList $extraArgs -WorkingDirectory $workDir -PassThru`,
      `  } else {`,
      `    $proc = Start-Process -FilePath $exe -WorkingDirectory $workDir -PassThru`,
      `  }`,
      `  Write-UpdLog ("Relaunched SoundBin.exe newPid=" + ($proc.Id))`,
      `} catch {`,
      `  Write-UpdLog ("Relaunch err: " + $_.Exception.Message)`,
      `}`,
      `# 5) 清理暂存目录与临时脚本`,
      `Start-Sleep -Milliseconds 500`,
      `if ($copiedOk) {`,
      `  try { Remove-Item -LiteralPath $stage -Recurse -Force -ErrorAction SilentlyContinue } catch {}`,
      `}`,
      `Write-UpdLog "HotUpdate finished"`,
      `try { Remove-Item -LiteralPath $selfScript -Force -ErrorAction SilentlyContinue } catch {}`
    ].join('\r\n');

    await fsp.writeFile(scriptPath, '\uFEFF' + ps, 'utf8');

    // 3.6.2 关键修复：Windows 下 Node spawn('powershell.exe', ..., { detached: true }) 会以 DETACHED_PROCESS 启动
    // 导致 PowerShell 5.1 ConsoleHost 静默以 0 退出且一行脚本也不执行！
    // 经实测：通过 cmd.exe /d /c 启动纯 ASCII -EncodedCommand 调用 UTF-16LE 脚本路径，100% 脱离父进程且完美支持中文与空格路径。
    const bootCmd = `& ${psQuote(scriptPath)}`;
    const encodedBoot = Buffer.from(bootCmd, 'utf16le').toString('base64');
    const child = spawn(
      process.env.ComSpec || 'cmd.exe',
      ['/d', '/c', 'powershell.exe', '-NoProfile', '-InputFormat', 'None', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-EncodedCommand', encodedBoot],
      {
        detached: true,
        stdio: 'ignore',
        windowsHide: true
      }
    );
    child.on('error', () => {});
    child.unref();

    setTimeout(() => {
      try { app.quit(); } catch { /* ignore */ }
    }, 120);
    const forceExitTimer = setTimeout(() => {
      try { app.exit(0); } catch { /* ignore */ }
    }, 1800);
    if (forceExitTimer && typeof forceExitTimer.unref === 'function') forceExitTimer.unref();
    return { ok: true, logPath };
  }

  return { checkUpdate, downloadPatch, applyAndRestart, canHotUpdate, getConfig, setConfig };
}

module.exports = {
  createHotUpdater,
  BUILT_IN_MIRRORS,
  RELEASE_PUBLIC_KEY_PEM,
  normalizeMirrorBase,
  applyMirrorUrl,
  isAllowedPatchUrl,
  verifySha256Signature
};
