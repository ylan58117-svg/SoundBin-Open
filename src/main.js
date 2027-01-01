'use strict';

// 2.9.0 扩容 libuv 磁盘线程池（默认仅 4 线程，大库后台巡检易堵死波形/封面交互 I/O）
if (!process.env.UV_THREADPOOL_SIZE || Number(process.env.UV_THREADPOOL_SIZE) < 12) {
  process.env.UV_THREADPOOL_SIZE = '12';
}

const { app, BrowserWindow, ipcMain, protocol, dialog, shell, Menu, screen, globalShortcut, safeStorage, nativeImage, net, session } = require('electron');

// 3.2.0 / 3.6.2 云端请求代理兼容：公网地址在 Electron 就绪后优先走 Chromium net.fetch（自动遵循系统代理/Clash/PAC），
// 本机 loopback 直连 Node fetch，失败时以未超时信号互为兜底，彻底杜绝复用已中止 AbortSignal 导致的假超时。
async function cloudFetch(url, init) {
  const isLoopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::|\/|$)/i.test(String(url || ''));
  const hasNet = !!(net && typeof net.fetch === 'function' && app && app.isReady());
  const tryNetFirst = hasNet && !isLoopback;
  const primary = tryNetFirst ? (u, o) => net.fetch(u, o) : (u, o) => fetch(u, o);
  const secondary = tryNetFirst ? (u, o) => fetch(u, o) : (hasNet ? (u, o) => net.fetch(u, o) : null);
  try {
    return await primary(url, init);
  } catch (err) {
    if (!secondary) throw err;
    if (err && err.name === 'AbortError' && init?.signal && !/timeout/i.test(String(err.message || ''))) throw err;
    const fallbackInit = init ? { ...init } : {};
    if (fallbackInit.signal && fallbackInit.signal.aborted) {
      fallbackInit.signal = AbortSignal.timeout(15000);
    }
    return await secondary(url, fallbackInit);
  }
}
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { Readable } = require('node:stream');
const { Worker } = require('node:worker_threads');

const audio = require('./audio/audio');
const { createLibraryDb } = require('./db');
const ucs = require('./ucs');
const records = require('./records');
const soundbox = require('./soundbox');
const vault = require('./vault');
const { createHotUpdater } = require('./updater');
const { createLanDropService } = require('./lan-drop');
const { getLang, setLang, normalizeLang, mTr, mainErr } = require('./locales/main-i18n');
const codebuddy = require('./codebuddy');
const localAgents = require('./local-agents');
const dawBridge = require('./daw-bridge');

// 2.8.0 桌面音效工作台允许悬停直接试听，避免首次点击前被 Chromium 自动播放策略静音
try { app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required'); } catch { /* ignore */ }

// 2.1.10 / 3.7.0 显式 --user-data-dir 沙盒隔离标志（提前至模块顶层供 catalog:save / vault / shared 配置统一守卫）
const IS_ISOLATED_DATA_DIR = process.argv.some((a) => a.startsWith('--user-data-dir'));

// 3.7.0 snd://app/audio 严格扩展名白名单（仅放行音频与封面图片，严禁读取 win.ini 等任意系统文件）
const SND_AUDIO_ALLOW_EXTS = new Set([
  ...audio.AUDIO_EXTS,
  '.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif'
]);

// ---------------------------------------------------------------------------
// Portable data directory
//
// 打包后的 SoundBin.exe 旁边放 data\，整个文件夹就能拷着走（换机器、进 U 盘都行）。
// 开发时用 --user-data-dir=data 启动，这里不接管，免得和启动脚本打架。
// 必须在 requestSingleInstanceLock 之前执行：单实例锁就是按 userData 目录算的。
// ---------------------------------------------------------------------------
if (app.isPackaged && !process.argv.some((a) => a.startsWith('--user-data-dir'))) {
  try {
    // macOS 上 exe 在 SoundBin.app/Contents/MacOS/ 里，data 要放到 .app 旁边，
    // 不能写进 bundle（签名会失效）。
    const exe = app.getPath('exe');
    const base = process.platform === 'darwin'
      ? path.resolve(path.dirname(exe), '..', '..', '..')
      : path.dirname(exe);
    const portable = path.join(base, 'data');
    fs.mkdirSync(portable, { recursive: true });
    app.setPath('userData', portable);
  } catch {
    /* 没有写权限就用系统的用户目录，不拦着用户用 */
  }
}

// ---------------------------------------------------------------------------
// 数据位置（存储更换）
//
// 指针文件放在 %APPDATA%\SoundBin\data-location.json —— 不能放进 data\ 里，
// 因为要搬走的正是 data\。存在且目录还在就以它为准（用户自己搬过盘）。
// 由 --user-data-dir 显式指定时以命令行参数为准，测试和便携启动不被劫持。
// ---------------------------------------------------------------------------
function dataLocationFile() {
  return path.join(app.getPath('appData'), 'SoundBin', 'data-location.json');
}
function readDataLocation() {
  try {
    const j = JSON.parse(fs.readFileSync(dataLocationFile(), 'utf8'));
    if (j && typeof j.dir === 'string' && j.dir && fs.existsSync(j.dir)) return j.dir;
  } catch { /* 没有指针文件是最常见的情况 */ }
  return null;
}
if (!process.argv.some((a) => a.startsWith('--user-data-dir'))) {
  const located = readDataLocation();
  if (located) {
    try { app.setPath('userData', located); } catch { /* 目录不可用时退回默认 */ }
  }
}

// ---------------------------------------------------------------------------
// Single instance
// ---------------------------------------------------------------------------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.exit(0);
}

// ---------------------------------------------------------------------------
// Privileged custom scheme.
//
// Everything (UI + audio) is served from snd://app so that <audio> and the
// Web Audio graph share an origin. A cross-origin media element feeding a
// MediaElementAudioSourceNode is silenced by CORS, which would look like
// "the gain slider is broken".
// ---------------------------------------------------------------------------
protocol.registerSchemesAsPrivileged([{
  scheme: 'snd',
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: true,
    stream: true,
    codeCache: true
  }
}]);

const SRC_DIR = __dirname;
const RENDERER_DIR = path.join(SRC_DIR, 'renderer');
// Static files are addressed as snd://app/renderer/... — resolved against src/.
const WEB_ROOTS = [RENDERER_DIR, path.join(SRC_DIR, 'assets'), path.join(SRC_DIR, 'locales')];
const AUDIO_EXT_SET = audio.AUDIO_EXTS;

let mainWindow = null;
let curtainBarWin = null;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------
function userDataDir() {
  return app.getPath('userData');
}
function cacheDir() {
  return path.join(userDataDir(), 'cache');
}
function wavCacheDir() {
  return path.join(cacheDir(), 'wav');
}
function peakCacheDir() {
  return path.join(cacheDir(), 'peaks');
}
function artCacheDir() {
  return path.join(cacheDir(), 'art');
}
/** 拖出时用的"修剪后成品"缓存：清单里的条目带 trim 时，拖出去的是这里的文件。 */
function clipCacheDir() {
  return path.join(cacheDir(), 'clips');
}
/** 开着效果器时拖出去的是离线渲染过的版本，按参数签名分目录缓存。 */
function fxCacheDir(sig) {
  return path.join(cacheDir(), 'fx', String(sig || 'default'));
}
/** 采样器渲染出来的版本，同样按参数签名分目录。 */
function samplerCacheDir(sig) {
  return path.join(cacheDir(), 'sampler', String(sig || 'default'));
}
/** 2.6.0 多声道独听/拆轨单声道 WAV 缓存目录（随清空缓存一起清理）。 */
function channelCacheDir() {
  return path.join(cacheDir(), 'ch');
}
function perfPrefsPath() {
  return path.join(userDataDir(), 'perf-prefs.json');
}
function importSessionPath() {
  return path.join(userDataDir(), 'import-session.json');
}
function libraryPath() {
  return path.join(userDataDir(), 'library.json');
}
// 派生血缘 / 生成台账（1.9.0）：只用来事后追溯，坏了不影响主流程
function recordsDir() {
  return path.join(userDataDir(), 'records');
}
function lineageStore() {
  return records.lineage(path.join(recordsDir(), 'lineage.json'));
}
function genLogStore() {
  return records.genlog(path.join(recordsDir(), 'genlog.json'));
}
function noteDerived(info) {
  records.markDerived(lineageStore(), info).catch(() => {});
}

/** "00m03.250s" — safe in a Windows file name, and readable in a DAW browser. */
function stampSec(sec) {
  const t = Math.max(0, Number(sec) || 0);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}m${s.toFixed(3).padStart(6, '0')}s`;
}

/** Where a trim export lands when the renderer does not pick a path. */
function defaultTrimPath(filePath, start, end) {
  const dir = path.dirname(filePath);
  const ext = path.extname(filePath);
  const base = path.basename(filePath, ext);
  return path.join(dir, `${base}_trim_${stampSec(start)}-${stampSec(end)}.wav`);
}

async function ensureDirs() {
  await fsp.mkdir(wavCacheDir(), { recursive: true });
  await fsp.mkdir(peakCacheDir(), { recursive: true });
  await fsp.mkdir(artCacheDir(), { recursive: true });
  await fsp.mkdir(clipCacheDir(), { recursive: true });
  await fsp.mkdir(channelCacheDir(), { recursive: true });
}

// ---------------------------------------------------------------------------
// MIME
// ---------------------------------------------------------------------------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.aac': 'audio/aac',
  '.mp4': 'audio/mp4',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.aifc': 'audio/aiff'
};

function mimeFor(p) {
  return MIME[path.extname(p).toLowerCase()] || 'application/octet-stream';
}

// ---------------------------------------------------------------------------
// File serving with Range support (needed for seeking inside <audio>)
// ---------------------------------------------------------------------------
async function serveFile(filePath, rangeHeader) {
  if (!filePath.startsWith(artCacheDir())) markUserDiskActivity(1400);
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return new Response('not found', { status: 404, headers: { 'Access-Control-Allow-Origin': '*' } });
  }
  if (!stat.isFile()) {
    return new Response('not a file', { status: 404 });
  }

  const size = stat.size;
  const headers = {
    'Content-Type': mimeFor(filePath),
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cross-Origin-Resource-Policy': 'cross-origin',
    'Cache-Control': 'no-store'
  };

  if (rangeHeader) {
    const m = /bytes=(\d*)-(\d*)/.exec(rangeHeader);
    if (m) {
      let start = m[1] === '' ? size - Number(m[2]) : Number(m[1]);
      let end = (m[1] !== '' && m[2] !== '') ? Number(m[2]) : size - 1;
      if (!Number.isFinite(start) || start < 0) start = 0;
      if (!Number.isFinite(end) || end >= size) end = size - 1;
      if (start > end) {
        return new Response(null, {
          status: 416,
          headers: { 'Content-Range': `bytes */${size}`, 'Access-Control-Allow-Origin': '*' }
        });
      }
      const stream = fs.createReadStream(filePath, { start, end });
      return new Response(Readable.toWeb(stream), {
        status: 206,
        headers: {
          ...headers,
          'Content-Length': String(end - start + 1),
          'Content-Range': `bytes ${start}-${end}/${size}`
        }
      });
    }
  }

  const stream = fs.createReadStream(filePath);
  return new Response(Readable.toWeb(stream), {
    status: 200,
    headers: { ...headers, 'Content-Length': String(size) }
  });
}

// ---------------------------------------------------------------------------
// Peak cache
// ---------------------------------------------------------------------------
// Bumped whenever the peak layout/producer changes: a mismatch silently
// invalidates every cached file, which is cheaper than tracking a schema.
const PEAK_MAGIC = 'SBP4';
const PEAK_MEM_LRU = new Map();
const PEAK_MEM_MAX_ITEMS = 36;
const PEAK_MEM_MAX_BYTES = 32 * 1024 * 1024;
let peakMemBytes = 0;

function peakMemByteSize(p) {
  if (!p || !p.data) return 0;
  return (p.data.byteLength || 0) + (Array.isArray(p.zcr) ? p.zcr.length * 8 : 0) + 128;
}

function peakMemGet(key) {
  const hit = PEAK_MEM_LRU.get(key);
  if (!hit) return null;
  PEAK_MEM_LRU.delete(key);
  PEAK_MEM_LRU.set(key, hit);
  return hit;
}

function peakMemSet(key, peaks) {
  if (!key || !peaks || !peaks.data) return;
  const sz = peakMemByteSize(peaks);
  if (sz > PEAK_MEM_MAX_BYTES / 2) return;
  const prev = PEAK_MEM_LRU.get(key);
  if (prev) {
    peakMemBytes = Math.max(0, peakMemBytes - peakMemByteSize(prev));
    PEAK_MEM_LRU.delete(key);
  }
  PEAK_MEM_LRU.set(key, peaks);
  peakMemBytes += sz;
  while (PEAK_MEM_LRU.size > PEAK_MEM_MAX_ITEMS || peakMemBytes > PEAK_MEM_MAX_BYTES) {
    const oldestKey = PEAK_MEM_LRU.keys().next().value;
    if (oldestKey === undefined) break;
    const oldVal = PEAK_MEM_LRU.get(oldestKey);
    PEAK_MEM_LRU.delete(oldestKey);
    peakMemBytes = Math.max(0, peakMemBytes - peakMemByteSize(oldVal));
  }
}

function peakCachePath(key) {
  const bucket = String(key || '00').slice(0, 2);
  return path.join(peakCacheDir(), bucket, key + '.bin');
}

function legacyPeakCachePath(key) {
  return path.join(peakCacheDir(), key + '.bin');
}

async function loadPeakCache(key) {
  const memHit = peakMemGet(key);
  if (memHit) return memHit;
  let file = peakCachePath(key);
  let buf = null;
  try {
    buf = await fsp.readFile(file);
  } catch {
    file = legacyPeakCachePath(key);
    try { buf = await fsp.readFile(file); } catch { return null; }
  }
  try {
    if (!buf || buf.length < 20) return null;
    if (buf.toString('latin1', 0, 4) !== PEAK_MAGIC) return null;
    const binsPerSecond = buf.readUInt32LE(4);
    const channels = buf.readUInt32LE(8);
    const bins = buf.readUInt32LE(12);
    const zcrCount = buf.readUInt32LE(16);
    const expected = bins * channels * 2 * 2;
    if (buf.length - 20 < expected) return null;
    const dataBuf = Buffer.from(buf.subarray(20, 20 + expected));
    const data = new Int16Array(dataBuf.buffer, dataBuf.byteOffset, bins * channels * 2);
    let zcr = null;
    const zcrOff = 20 + expected;
    if (zcrCount > 0 && zcrCount <= 4096 && buf.length - zcrOff >= zcrCount * 4) {
      const zBuf = Buffer.from(buf.subarray(zcrOff, zcrOff + zcrCount * 4));
      zcr = Array.from(new Float32Array(zBuf.buffer, zBuf.byteOffset, zcrCount));
    }
    const parsed = { binsPerSecond, channels, bins, data, zcr };
    peakMemSet(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

let peakWritesSincePrune = 0;
let cachePruneRunning = false;

async function pruneCacheLru(maxMB = 2048) {
  if (cachePruneRunning) return { ok: false, busy: true };
  const limitBytes = Math.max(128, Number(maxMB) || 2048) * 1024 * 1024;
  cachePruneRunning = true;
  try {
    const files = [];
    let total = 0;
    const scanDirs = [peakCacheDir(), wavCacheDir(), clipCacheDir(), channelCacheDir(), path.join(cacheDir(), 'fx'), path.join(cacheDir(), 'sampler')];
    const walk = async (dir) => {
      let ents;
      try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) await walk(full);
        else {
          try {
            const st = await fsp.stat(full);
            total += st.size;
            files.push({ full, size: st.size, mtimeMs: st.mtimeMs });
          } catch { /* ignore */ }
        }
      }
    };
    for (const d of scanDirs) await walk(d);
    if (total <= limitBytes) return { ok: true, total, removed: 0 };
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const target = Math.floor(limitBytes * 0.82);
    let removed = 0;
    for (const f of files) {
      if (total <= target) break;
      try {
        await fsp.unlink(f.full);
        total -= f.size;
        removed++;
      } catch { /* ignore */ }
    }
    return { ok: true, total, removed };
  } finally {
    cachePruneRunning = false;
  }
}

async function savePeakCache(key, peaks) {
  try {
    peakMemSet(key, {
      binsPerSecond: peaks.binsPerSecond,
      channels: peaks.channels,
      bins: peaks.bins,
      data: peaks.data,
      zcr: Array.isArray(peaks.zcr) ? peaks.zcr : null,
      layout: peaks.layout || null
    });
    const head = Buffer.alloc(20);
    head.write(PEAK_MAGIC, 0, 'latin1');
    head.writeUInt32LE(peaks.binsPerSecond, 4);
    head.writeUInt32LE(peaks.channels, 8);
    head.writeUInt32LE(peaks.bins, 12);
    const zcr = Array.isArray(peaks.zcr) ? peaks.zcr : null;
    head.writeUInt32LE(zcr ? zcr.length : 0, 16);
    const body = Buffer.from(peaks.data.buffer, peaks.data.byteOffset, peaks.data.byteLength);
    const parts = [head, body];
    if (zcr && zcr.length) parts.push(Buffer.from(Float32Array.from(zcr).buffer));
    const dest = peakCachePath(key);
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    await fsp.writeFile(dest, Buffer.concat(parts));
    if (++peakWritesSincePrune >= 200) {
      peakWritesSincePrune = 0;
      const cap = (loadPerfPrefs().cacheMaxMB) || 2048;
      setTimeout(() => { void pruneCacheLru(cap); }, 3000);
    }
  } catch {
    /* cache is best-effort */
  }
}

// ---------------------------------------------------------------------------
// Analysis
//
// 分析拆成两步，这是「上万条素材也能用」的关键：
//   probe —— 只读文件头（时长/采样率/声道/位深/标签），单个 2~7 ms；
//   peaks —— 波形包络，要把整个负载读一遍（250 MB ≈ 0.7 s），只给真正要看
//            波形 / 要算指纹的素材做，而且放到工作线程，不堵主进程。
// 早先两步是一起做的：把 9000 个素材拖进来就等于把 100 GB 全部读一遍，
// 主进程被占满、每条素材的峰值（单条最多 1.6 MB）还全留在内存里，
// 于是「导入半天没动静、导入完也卡」。
// ---------------------------------------------------------------------------
const CPU_COUNT = Math.max(1, (os.cpus() || []).length);
const TOTAL_MEM_GB = Math.round((os.totalmem() / (1024 ** 3)) * 10) / 10;
const AUTO_LOW_SPEC = (os.totalmem() <= 9 * (1024 ** 3)) || (CPU_COUNT <= 4);

let perfPrefsCache = null;
function loadPerfPrefs() {
  if (perfPrefsCache) return perfPrefsCache;
  let saved = null;
  try { saved = JSON.parse(fs.readFileSync(perfPrefsPath(), 'utf8')); } catch { saved = null; }
  const mode = (saved && (saved.lowSpecMode === 'on' || saved.lowSpecMode === 'off' || saved.lowSpecMode === 'auto'))
    ? saved.lowSpecMode : 'auto';
  const lowSpec = mode === 'on' ? true : (mode === 'off' ? false : AUTO_LOW_SPEC);
  const autoSpectral = (saved && typeof saved.autoSpectral === 'boolean') ? saved.autoSpectral : !lowSpec;
  const cacheMaxMB = (saved && Number.isFinite(Number(saved.cacheMaxMB)))
    ? Math.max(256, Math.min(32768, Math.round(Number(saved.cacheMaxMB)))) : 2048;
  const megaMode = (saved && (saved.megaMode === 'auto' || saved.megaMode === 'on' || saved.megaMode === 'off'))
    ? saved.megaMode : 'auto';
  perfPrefsCache = { lowSpecMode: mode, autoSpectral, cacheMaxMB, megaMode };
  return perfPrefsCache;
}
function isLowSpec() {
  const p = loadPerfPrefs();
  return p.lowSpecMode === 'on' ? true : (p.lowSpecMode === 'off' ? false : AUTO_LOW_SPEC);
}
function getPerfSnapshot() {
  const p = loadPerfPrefs();
  const lowSpec = isLowSpec();
  return {
    lowSpec,
    lowSpecMode: p.lowSpecMode,
    autoLowSpec: AUTO_LOW_SPEC,
    autoSpectral: !!p.autoSpectral,
    cacheMaxMB: p.cacheMaxMB || 2048,
    megaMode: p.megaMode || 'auto',
    cpus: CPU_COUNT,
    totalMemGB: TOTAL_MEM_GB
  };
}
function savePerfPrefs(patch) {
  const cur = loadPerfPrefs();
  const next = { ...cur };
  if (patch && (patch.lowSpecMode === 'auto' || patch.lowSpecMode === 'on' || patch.lowSpecMode === 'off')) {
    next.lowSpecMode = patch.lowSpecMode;
  }
  if (patch && typeof patch.autoSpectral === 'boolean') next.autoSpectral = patch.autoSpectral;
  if (patch && Number.isFinite(Number(patch.cacheMaxMB))) {
    next.cacheMaxMB = Math.max(256, Math.min(32768, Math.round(Number(patch.cacheMaxMB))));
  }
  if (patch && (patch.megaMode === 'auto' || patch.megaMode === 'on' || patch.megaMode === 'off')) {
    next.megaMode = patch.megaMode;
  }
  perfPrefsCache = next;
  try {
    fs.mkdirSync(path.dirname(perfPrefsPath()), { recursive: true });
    fs.writeFileSync(perfPrefsPath(), JSON.stringify(next, null, 2), 'utf8');
  } catch { /* ignore */ }
  return getPerfSnapshot();
}

function withTimeout(promise, ms, fallbackVal) {
  let timer = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => { timer = setTimeout(() => resolve(fallbackVal), ms); })
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

/** 动态并发闸门：支持运行时切换低配防卡死模式（4 路 vs 16 路）。 */
function makeLimiter(limitOrFn) {
  const queue = [];
  let running = 0;
  const getLimit = typeof limitOrFn === 'function' ? limitOrFn : () => limitOrFn;
  return function withLimit(fn) {
    return new Promise((resolve, reject) => {
      const run = () => {
        running++;
        Promise.resolve()
          .then(fn)
          .then(resolve, reject)
          .finally(() => {
            running--;
            while (running < getLimit() && queue.length) {
              const next = queue.shift();
              if (next) next();
            }
          });
      };
      if (running < getLimit()) run();
      else queue.push(run);
    });
  };
}

const withProbeLimit = makeLimiter(() => (isLowSpec() ? 4 : 10));
const withPeaksLimit = makeLimiter(() => (isLowSpec() ? 2 : 4));
const withReadLimit = makeLimiter(() => (isLowSpec() ? 2 : 4));
const withArtSlowLimit = makeLimiter(() => (isLowSpec() ? 2 : 4));
let activeHighPeaks = 0;
let userDiskBusyUntil = 0;
let peakLowResumeTimer = null;

function markUserDiskActivity(ms = 1600) {
  const until = Date.now() + ms;
  if (until > userDiskBusyUntil) userDiskBusyUntil = until;
}
function isUserDiskBusy() {
  return activeHighPeaks > 0 || Date.now() < userDiskBusyUntil;
}

// 2.9.0 / 3.6.0 优先级线程池：交互波形（peaks/deep）采用 LIFO 抢占（最新点击绝对优先）并自动丢弃积压的旧切歌任务
function maxPeakWorkers() {
  return isLowSpec() ? 1 : Math.max(1, Math.min(4, CPU_COUNT - 1));
}
const peakWorkers = [];
const peakHighQueue = [];
const peakLowQueue = [];
let peakSeq = 0;

function activeLowWorkerCount() {
  let n = 0;
  for (const w of peakWorkers) if (w.busy && w.priority === 'low') n++;
  return n;
}

function pumpPeakQueue() {
  const cap = maxPeakWorkers();
  const lowCap = cap >= 3 ? Math.min(2, cap - 2) : 1;
  while (peakHighQueue.length || peakLowQueue.length) {
    let pickHigh = peakHighQueue.length > 0;
    if (!pickHigh) {
      if (isUserDiskBusy()) {
        if (!peakLowResumeTimer) {
          peakLowResumeTimer = setTimeout(() => {
            peakLowResumeTimer = null;
            pumpPeakQueue();
          }, 260);
          if (peakLowResumeTimer.unref) peakLowResumeTimer.unref();
        }
        return;
      }
      if (activeLowWorkerCount() >= lowCap) return;
    }
    let w = peakWorkers.find((x) => !x.busy);
    if (!w) {
      if (peakWorkers.length >= cap) return;
      w = spawnPeakWorker();
    }
    // 3.6.0 高优波形用 LIFO（pop），用户连点多个大文件时永远先算当前正在看的那条
    const job = pickHigh ? peakHighQueue.pop() : peakLowQueue.shift();
    w.busy = true;
    w.priority = pickHigh ? 'high' : 'low';
    w.job = job.resolve;
    if (w.jobTimer) clearTimeout(w.jobTimer);
    w.jobTimer = setTimeout(() => {
      if (!w.busy) return;
      const idx = peakWorkers.indexOf(w);
      if (idx >= 0) peakWorkers.splice(idx, 1);
      const j = w.job;
      w.job = null;
      w.busy = false;
      w.jobTimer = null;
      try { w.terminate(); } catch { /* ignore */ }
      if (j) j({ ok: false, error: 'peaks-worker-timeout' });
      pumpPeakQueue();
    }, 25000);
    w.postMessage({ id: ++peakSeq, pcm: job.pcm, mode: job.mode, ...(job.extra || {}) });
  }
}

function spawnPeakWorker() {
  const w = new Worker(path.join(__dirname, 'peaks-worker.js'));
  w.busy = false;
  w.priority = 'high';
  w.job = null;
  w.jobTimer = null;
  const settle = (msg) => {
    if (w.jobTimer) { clearTimeout(w.jobTimer); w.jobTimer = null; }
    const job = w.job;
    w.job = null;
    w.busy = false;
    if (job) job(msg);
    pumpPeakQueue();
  };
  w.on('message', (msg) => settle(msg));
  w.on('error', (err) => {
    const idx = peakWorkers.indexOf(w);
    if (idx >= 0) peakWorkers.splice(idx, 1);
    settle({ ok: false, error: String((err && err.message) || err) });
  });
  w.on('exit', (code) => {
    const idx = peakWorkers.indexOf(w);
    if (idx >= 0) peakWorkers.splice(idx, 1);
    if (w.job) settle({ ok: false, error: `peaks worker exit ${code}` });
    else pumpPeakQueue();
  });
  w.unref();
  peakWorkers.push(w);
  return w;
}

function terminatePeakWorkers() {
  while (peakWorkers.length) {
    const w = peakWorkers.pop();
    try { w.terminate(); } catch { /* ignore */ }
  }
  peakHighQueue.length = 0;
  peakLowQueue.length = 0;
}

function peaksInWorker(pcm, mode = 'peaks', priority = null, extra = null) {
  const prio = priority || (mode === 'spectral' ? 'low' : 'high');
  return new Promise((resolve) => {
    if (prio === 'high') {
      // 3.6.0 / 3.7.0 连切大文件防积压：若高优队列已有过时未启动的同类 peaks/spectrogram 请求，作废其他路径的旧请求（绝不误杀同路径）
      const myPath = pcm && pcm.path;
      if ((mode === 'peaks' || mode === 'spectrogram') && peakHighQueue.length >= 2) {
        for (let i = peakHighQueue.length - 1; i >= 0; i--) {
          if (peakHighQueue[i].mode === mode && (!myPath || peakHighQueue[i].pcm?.path !== myPath)) {
            const stale = peakHighQueue.splice(i, 1)[0];
            if (stale && stale.resolve) stale.resolve({ ok: false, reason: 'superseded', error: 'superseded' });
          }
        }
      }
      peakHighQueue.push({ pcm, mode, extra, resolve });
    } else {
      peakLowQueue.push({ pcm, mode, extra, resolve });
    }
    pumpPeakQueue();
  });
}

const peakAnalyzeInflight = new Map();
let peakWarmSeq = 0;

async function warmPeakCacheBatch(paths, { maxFiles = 12, maxBytes = 96 << 20 } = {}) {
  const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p).slice(0, Math.min(20, Math.max(1, Number(maxFiles) || 12))) : [];
  if (!list.length) return { ok: true, warmed: 0, cached: 0 };
  const mySeq = ++peakWarmSeq;
  let warmed = 0;
  let cached = 0;
  for (const fp of list) {
    if (mySeq !== peakWarmSeq || scanJobs.size > 0) break;
    while ((isUserDiskBusy() || activeHighPeaks > 0) && mySeq === peakWarmSeq && scanJobs.size === 0) {
      await new Promise((r) => setTimeout(r, 180));
    }
    if (mySeq !== peakWarmSeq || scanJobs.size > 0) break;
    if (peakAnalyzeInflight.has(fp)) continue;
    try {
      const stat = await withTimeout(fsp.stat(fp).catch(() => null), 3000, null);
      if (!stat || !stat.isFile() || stat.size <= 0 || stat.size > maxBytes) continue;
      const key = audio.cacheKey(fp, stat.size, stat.mtimeMs);
      const hit = await loadPeakCache(key);
      if (hit) { cached++; continue; }
      const info = await withTimeout(audio.inspect(fp).catch(() => null), 3500, null);
      if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) continue;
      if (mySeq !== peakWarmSeq || activeHighPeaks > 0) continue;
      const pcm = info.pcm;
      pcm.path = fp;
      const r = await peaksInWorker(pcm, 'peaks', 'low');
      if (r && r.ok && r.data) {
        await savePeakCache(key, {
          binsPerSecond: r.peaks.binsPerSecond,
          channels: r.peaks.channels,
          bins: r.peaks.bins,
          zcr: r.peaks.zcr || null,
          layout: r.peaks.layout || pcm.layout || null,
          data: r.data
        });
        warmed++;
      }
    } catch { /* best-effort background warm */ }
    if (isLowSpec()) await new Promise((r) => setTimeout(r, 40));
  }
  return { ok: true, warmed, cached };
}

async function analyze(filePath, opts = {}) {
  // peaks=false 时只读文件头（probe）：不保留多 MB 封面字节、限流在低优先级信号量里；
  // peaks=true 或 priority=true 是用户点播/波形高优先级请求，直接绕过后台 probe 队列确保秒响！
  const wantPeaks = opts.peaks !== false;
  const isPriority = opts.priority === true;
  const tagBytes = Number.isFinite(opts.tagBytes) ? opts.tagBytes : (wantPeaks ? (2 << 20) : (256 * 1024));
  const run = async () => {
    if (!wantPeaks && !isPriority && activeHighPeaks > 0) {
      for (let w = 0; w < 12 && activeHighPeaks > 0; w++) {
        await new Promise((r) => setTimeout(r, 90));
      }
    }
    if (wantPeaks) {
      activeHighPeaks++;
      markUserDiskActivity(2500);
    } else if (isPriority) {
      markUserDiskActivity(1200);
    }
    try {
    if (audio.isGhostAudioFile(filePath)) return { ok: false, reason: 'appledouble', path: filePath };
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      return { ok: false, reason: 'missing', path: filePath };
    }
    if (!stat.isFile()) return { ok: false, reason: 'not-a-file', path: filePath };
    if (stat.size <= 0) return { ok: false, reason: 'empty-file', path: filePath };

    const key = audio.cacheKey(filePath, stat.size, stat.mtimeMs);
    const needTags = opts.includeTags === true || !wantPeaks;
    // 2.9.0 / 3.6.0 波形缓存秒开直通：附带推算时长与文件大小，杜绝未探测条目命中峰值缓存时 duration=0 造成波形黑屏
    if (wantPeaks && !needTags) {
      const fastPeaks = await loadPeakCache(key);
      if (fastPeaks) {
        const estDur = (fastPeaks.binsPerSecond > 0 && fastPeaks.bins > 0) ? (fastPeaks.bins / fastPeaks.binsPerSecond) : 0;
        const fastMeta = { size: stat.size, mtimeMs: stat.mtimeMs, duration: estDur, channels: fastPeaks.channels || 0 };
        const needsWavCache = /\.(aif|aiff|aifc|w64)$/i.test(filePath);
        if (!needsWavCache) {
          return { ok: true, kind: 'pcm', path: filePath, playPath: filePath, meta: fastMeta, peaks: fastPeaks };
        }
        const wavFile = path.join(wavCacheDir(), key + '.wav');
        try {
          const st = await fsp.stat(wavFile);
          if (st.size > 44) return { ok: true, kind: 'pcm', path: filePath, playPath: wavFile, meta: fastMeta, peaks: fastPeaks };
        } catch { /* need transcode below */ }
      }
    }

    const info = await audio.inspect(filePath);
    const wavHasNoTrailer = !wantPeaks && info.ok && info.pcm && info.pcm.container === 'WAV' &&
      Number.isFinite(info.pcm.dataOffset) && Number.isFinite(info.pcm.dataBytes) &&
      (info.pcm.dataOffset + info.pcm.dataBytes >= stat.size - 8);
    const tags = needTags ? await audio.readTags(filePath, wavHasNoTrailer ? (64 * 1024) : tagBytes, {
      skipPicture: !wantPeaks,
      skipTrailingChunks: wavHasNoTrailer,
      maxChunkBytes: wantPeaks ? (4 << 20) : (256 * 1024)
    }).catch(() => null) : null;

    if (!info.ok) {
      return {
        ok: false,
        reason: info.reason || 'unsupported',
        path: filePath,
        format: info.format,
        meta: info.meta || {}
      };
    }

    // 3.6.0 仅在明确需要指纹（去重/空闲补齐）时计算 audioSig，避免交互滚屏探测对机械盘做 3 次额外随机寻道（提速 4×）
    const audioSig = (opts.withSig === true)
      ? await audio.computeAudioSig(filePath, info, stat).catch(() => null)
      : null;

    if (info.kind === 'browser') {
      const cachedPeaks = wantPeaks ? await loadPeakCache(key) : null;
      return {
        ok: true,
        kind: 'browser',
        path: filePath,
        playPath: filePath,
        format: info.format,
        meta: {
          ...info.meta,
          size: stat.size,
          mtimeMs: stat.mtimeMs,
          audioSig: audioSig || undefined,
          tags: tags ? tags.flat : null,
          tagGroups: tags && tags.groups.length ? tags.groups : null,
          cover: tags && tags.picture
            ? { mime: tags.picture.mime || 'image/jpeg', bytes: tags.picture.bytes || 0, source: 'embedded' }
            : null
        },
        peaks: cachedPeaks || null
      };
    }

    const pcm = info.pcm;
    pcm.path = filePath;

    let playPath = filePath;

    if (!pcm.nativePlayback && wantPeaks) {
      const wavFile = path.join(wavCacheDir(), key + '.wav');
      let have = false;
      try {
        const st = await fsp.stat(wavFile);
        have = st.size > 44;
      } catch { /* not cached */ }
      if (!have) {
        try {
          await audio.aiffToWav(pcm, wavFile);
        } catch (err) {
          return { ok: false, reason: 'transcode-failed', path: filePath, meta: info.meta };
        }
      }
      playPath = wavFile;
    }

    let peaks = wantPeaks ? await loadPeakCache(key) : null;
    let peakSuperseded = false;
    if (wantPeaks && !peaks) {
      try {
        const r = await peaksInWorker(pcm);
        if (r && r.reason === 'superseded') {
          peakSuperseded = true;
        } else if (r && r.ok && r.data) {
          peaks = {
            binsPerSecond: r.peaks.binsPerSecond,
            channels: r.peaks.channels,
            bins: r.peaks.bins,
            zcr: r.peaks.zcr || null,
            layout: r.peaks.layout || pcm.layout || null,
            data: r.data
          };
          await savePeakCache(key, peaks);
        }
      } catch (err) {
        peaks = null;
      }
    }
    if (peakSuperseded) {
      return { ok: false, reason: 'superseded', path: filePath };
    }
    if (peaks && wantPeaks && !peaks.layout) peaks.layout = pcm.layout || null;

    return {
      ok: true,
      kind: 'pcm',
      path: filePath,
      playPath,
      format: info.format,
      meta: {
        ...info.meta,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        audioSig: audioSig || undefined,
        tags: tags ? tags.flat : null,
        tagGroups: tags && tags.groups.length ? tags.groups : null,
        cover: tags && tags.picture
          ? { mime: tags.picture.mime || 'image/jpeg', bytes: tags.picture.bytes || 0, source: 'embedded' }
          : null
      },
      peaks: peaks ? {
        binsPerSecond: peaks.binsPerSecond,
        channels: peaks.channels,
        bins: peaks.bins,
        data: peaks.data,
        zcr: peaks.zcr || null,
        layout: peaks.layout || null
      } : null
    };
    } finally {
      if (wantPeaks) activeHighPeaks = Math.max(0, activeHighPeaks - 1);
    }
  };
  return (wantPeaks || isPriority)
    ? withTimeout(run(), wantPeaks ? 25000 : 12000, { ok: false, reason: 'timeout', path: filePath })
    : withProbeLimit(() => withTimeout(run(), 12000, { ok: false, reason: 'timeout', path: filePath }));
}

// ---------------------------------------------------------------------------
// Library scanning
// ---------------------------------------------------------------------------
const SKIP_DIRS = new Set(['node_modules', '$recycle.bin', 'system volume information']);
const IMAGE_EXT_SET = new Set(['.jpg', '.jpeg', '.png', '.webp', '.bmp', '.gif']);

/**
 * 把一棵目录扫成「分类树」：只保留**里面确实有音频（直接放着或更深层有）**的分支。
 * 顺带把每层的图片名字带回去，让渲染层知道这层有没有封面可挑。
 */
async function scanTreeDir(dir, depth) {
  if (depth > 20) return null;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  const node = { name: path.basename(dir), path: dir, files: [], children: [], images: 0, imageNames: [] };
  for (const ent of entries) {
    const name = ent.name;
    if (name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (ent.isDirectory()) {
      if (SKIP_DIRS.has(name.toLowerCase())) continue;
      const child = await scanTreeDir(full, depth + 1);
      if (child && (child.files.length || child.children.length)) node.children.push(child);
    } else if (ent.isFile()) {
      const ext = path.extname(name).toLowerCase();
      if (IMAGE_EXT_SET.has(ext)) {
        node.images++;
        if (node.imageNames.length < 40) node.imageNames.push(name);
        continue;
      }
      if (audio.isGhostAudioFile(name)) continue;
      if (!AUDIO_EXT_SET.has(ext)) continue;
      let fst;
      try {
        fst = await fsp.stat(full);
      } catch {
        continue;
      }
      if (!fst || fst.size <= 0) continue;
      node.files.push({ path: full, name, size: fst.size, mtimeMs: fst.mtimeMs });
    }
  }
  node.files.sort((a, b) => a.name.localeCompare(b.name));
  node.children.sort((a, b) => a.name.localeCompare(b.name));
  return node;
}

async function scanOne(target, out, depth) {
  if (depth > 16) return;
  let st;
  try {
    st = await fsp.stat(target);
  } catch {
    return;
  }
  if (st.isFile()) {
    const base = path.basename(target);
    if (st.size > 0 && !audio.isGhostAudioFile(base) && AUDIO_EXT_SET.has(path.extname(target).toLowerCase())) {
      out.push({
        path: target,
        name: base,
        size: st.size,
        mtimeMs: st.mtimeMs
      });
    }
    return;
  }
  if (!st.isDirectory()) return;

  let entries;
  try {
    entries = await fsp.readdir(target, { withFileTypes: true });
  } catch {
    return;
  }
  const subdirs = [];
  const fileJobs = [];
  for (const ent of entries) {
    const name = ent.name;
    if (name.startsWith('.') || audio.isGhostAudioFile(name)) continue;
    const full = path.join(target, name);
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(name.toLowerCase())) subdirs.push(full);
    } else if (ent.isFile()) {
      if (!AUDIO_EXT_SET.has(path.extname(name).toLowerCase())) continue;
      fileJobs.push({ full, name });
    }
  }
  await Promise.all(fileJobs.map(async ({ full, name }) => {
    try {
      const fst = await fsp.stat(full);
      if (fst && fst.size > 0) out.push({ path: full, name, size: fst.size, mtimeMs: fst.mtimeMs });
    } catch {
      /* 读不到就跳过，不要让整个扫描失败 */
    }
  }));
  for (const d of subdirs) await scanOne(d, out, depth + 1);
}

// ---------------------------------------------------------------------------
// Library persistence
// ---------------------------------------------------------------------------
// 本次运行有没有成功读到过清单、读到了多少条。用来守住「读到空 → 立刻把好清单
// 覆盖成空」这个事故：只有真的读到过内容、用户自己删干净了，才允许写回空清单。
let libraryLoadedCount = 0;

// ---------------------------------------------------------------------------
// SQLite + WAL + FTS5 大库引擎（5TB~10TB 规模）+ 图标皮肤管理
// ---------------------------------------------------------------------------
const libDb = createLibraryDb(() => userDataDir());
const lanDrop = createLanDropService({
  getDataDir: () => userDataDir(),
  libDb,
  emitEvent: (ch, data) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
        mainWindow.webContents.send(ch, data);
      }
    } catch { /* ignore */ }
  },
  logFn: (msg, err) => {
    try { uiLog(err ? `${msg}: ${err.message || err}` : msg); } catch { /* ignore */ }
  },
  getAppVersion: () => app.getVersion()
});
const ICON_COLORS = new Set(['tech-blue', 'future-purple', 'geek-teal', 'vibrant-orange']);
const ICON_STYLES = new Set(['standard', 'minimal', 'wireframe', 'neon']);
const LEGACY_ICON_MAP = {
  'tech-blue': 'tech-blue--standard',
  'future-purple': 'future-purple--standard',
  'geek-teal': 'geek-teal--standard',
  'vibrant-orange': 'vibrant-orange--standard',
  'minimal-mono': 'tech-blue--minimal',
  'wireframe': 'tech-blue--wireframe',
  'neon-glow': 'tech-blue--neon'
};

function normalizeIconSkin(raw) {
  const s = String(raw || '').trim();
  if (LEGACY_ICON_MAP[s]) return LEGACY_ICON_MAP[s];
  const parts = s.split('--');
  if (parts.length === 2 && ICON_COLORS.has(parts[0]) && ICON_STYLES.has(parts[1])) return s;
  return 'tech-blue--standard';
}
function iconSkinFile() {
  return path.join(userDataDir(), 'icon-skin.txt');
}
function getIconSkin() {
  try {
    return normalizeIconSkin(fs.readFileSync(iconSkinFile(), 'utf8'));
  } catch { /* default */ }
  return 'tech-blue--standard';
}
function resolveIconPath(skin) {
  const id = normalizeIconSkin(skin);
  const png = path.join(__dirname, 'assets', 'icons', `${id}.png`);
  if (fs.existsSync(png)) return png;
  return path.join(__dirname, 'assets', 'app.ico');
}
function applyWindowIcon(skin) {
  const id = normalizeIconSkin(skin);
  try {
    fs.mkdirSync(userDataDir(), { recursive: true });
    fs.writeFileSync(iconSkinFile(), id, 'utf8');
  } catch { /* ignore */ }
  const p = resolveIconPath(id);
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const img = nativeImage.createFromPath(p);
      if (!img.isEmpty()) mainWindow.setIcon(img);
    }
    if (curtainBarWin && !curtainBarWin.isDestroyed()) {
      curtainBarWin.webContents.executeJavaScript(`(() => { const i = document.getElementById('barIco'); if (i) i.src = '../assets/icons/${id}.png'; })()`).catch(() => {});
    }
  } catch { /* ignore */ }
  return { ok: true, skin: id };
}

async function loadLibrary() {
  try {
    const { rawJson, itemCount } = libDb.loadRawJson();
    libraryLoadedCount = itemCount;
    return { rawJson, dbStats: libDb.stats() };
  } catch (err) {
    saveLog(`db load failed, fallback json: ${err?.message || err}`);
    try {
      const raw = await fsp.readFile(libraryPath(), 'utf8');
      if (raw && raw.trim()) {
        libraryLoadedCount = raw.includes('"path"') ? 1 : 0;
        return { rawJson: raw };
      }
    } catch { /* ignore */ }
    return { items: [], settings: {} };
  }
}

async function saveLibrary(data) {
  try {
    const pre = typeof data?.json === 'string' ? data : null;
    const allowEmpty = data?.allowEmpty === true;
    const res = libDb.saveFullFromJson(pre ? pre.json : data, allowEmpty);
    if (!res.ok) {
      saveLog(`refused empty save: prev=${res.prevCount} loaded=${libraryLoadedCount}`);
      return false;
    }
    libraryLoadedCount = res.count;
    saveLog(`saved(sqlite) items=${res.count}`);
    return true;
  } catch (err) {
    saveLog(`save failed: ${err && err.message ? err.message : err}`);
    return false;
  }
}

const logWriteQueues = new Map();
function appendTrimmedLogAsync(fileName, line) {
  try {
    const file = path.join(path.dirname(libraryPath()), fileName);
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);
    const entry = `${stamp} ${line}\n`;
    const prev = logWriteQueues.get(fileName) || Promise.resolve();
    const next = prev.then(async () => {
      try {
        await fsp.appendFile(file, entry, 'utf8');
        const st = await fsp.stat(file).catch(() => null);
        if (st && st.size > 24576) {
          const raw = await fsp.readFile(file, 'utf8').catch(() => '');
          const lines = raw.split('\n').filter(Boolean);
          while (lines.length > 200) lines.shift();
          await fsp.writeFile(file, lines.join('\n') + '\n', 'utf8');
        }
      } catch { /* ignore */ }
    });
    logWriteQueues.set(fileName, next);
  } catch { /* ignore */ }
}

// 每次写清单留一行记录（只留最近 200 行，异步追加绝不阻塞主线程）。
function saveLog(line) {
  appendTrimmedLogAsync('save.log', line);
}

// 界面层面的异常（卡住、渲染进程崩了、黑屏自救触发）记到 data\ui.log，异步追加防卡顿。
function uiLog(line) {
  appendTrimmedLogAsync('ui.log', line);
}

// 主进程层面的兜底日志：拖拽闪退时 Application 日志里什么都没有，
// 只能靠自己写。崩了也留个时间线，别让下一次又变成"查无此案"。
process.on('uncaughtException', (err) => {
  uiLog('uncaughtException ' + String((err && (err.stack || err.message)) || err).slice(0, 600));
});
process.on('unhandledRejection', (reason) => {
  uiLog('unhandledRejection ' + String((reason && (reason.stack || reason.message)) || reason).slice(0, 600));
});
app.on('child-process-gone', (_e, details) => {
  uiLog('child-process-gone ' + (details && details.type) +
        ' reason=' + (details && details.reason) +
        ' exit=' + (details && details.exitCode));
});

let shutdownDone = false;
let forceExitTimer = null;

function killProcTreeSyncWin(pid) {
  if (!pid || process.platform !== 'win32') return;
  try {
    const { execFileSync } = require('node:child_process');
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 1500
    });
  } catch { /* process already exited */ }
}

function scheduleForceExit(ms = 900) {
  if (forceExitTimer) return;
  forceExitTimer = setTimeout(() => {
    forceExitTimer = null;
    try { app.exit(0); } catch { process.exit(0); }
  }, ms);
}

app.on('quit', () => {
  if (forceExitTimer) {
    clearTimeout(forceExitTimer);
    forceExitTimer = null;
  }
});

// ---------------------------------------------------------------------------
// Window
// ---------------------------------------------------------------------------
function createWindow() {
  shutdownDone = false;
  mainWindow = new BrowserWindow({
    width: 1560,
    height: 980,
    minWidth: 880,
    minHeight: 640,
    backgroundColor: '#0c1017',
    icon: resolveIconPath(getIconSkin()),
    show: false,
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0c1017',
      symbolColor: '#96a5b8',
      height: 42
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      spellcheck: false,
      backgroundThrottling: false
    }
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  mainWindow.loadURL('snd://app/renderer/index.html');

  mainWindow.webContents.on('will-navigate', (e) => e.preventDefault());
  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  // 界面卡住 / 渲染进程没了的时候，先重绘，再不行就整页重载（清单在磁盘上，不会丢）
  mainWindow.webContents.on('did-start-loading', () => {
    lastUiAlive = Date.now();
    uiSuppressUntil = Date.now() + 15000;
  });
  mainWindow.webContents.on('did-finish-load', () => {
    lastUiAlive = Date.now();
    uiSuppressUntil = Date.now() + 6000;
  });
  mainWindow.on('unresponsive', () => {
    uiLog('window unresponsive');
    safeRepaint([0, 300, 900]);
  });
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    uiLog('render-process-gone ' + (details && details.reason));
    setTimeout(() => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      try { mainWindow.webContents.reload(); } catch { /* ignore */ }
    }, 400);
  });

  // A stray file dropped outside our handler must not navigate the window.
  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    if (code !== -3) {
      console.error('did-fail-load', code, desc);
      uiLog('did-fail-load ' + code + ' ' + desc);
    }
  });

  // 3.5.0 主窗移动时让停靠在软件内部的原厂 VST3 插件窗同步跟随平移
  let lastMainScreenX = null;
  let lastMainScreenY = null;
  mainWindow.on('move', () => {
    try {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
      const b = mainWindow.getBounds();
      if (b.x <= -20000 || b.y <= -20000) return;
      const phys = (process.platform === 'win32' && typeof screen.dipToScreenRect === 'function')
        ? screen.dipToScreenRect(mainWindow, b)
        : b;
      if (lastMainScreenX != null && lastMainScreenY != null) {
        const dx = Math.round(phys.x - lastMainScreenX);
        const dy = Math.round(phys.y - lastMainScreenY);
        if ((dx !== 0 || dy !== 0) && Math.abs(dx) < 8000 && Math.abs(dy) < 8000 && activeVstEditorHelper && !activeVstEditorHelper.killed && activeVstEditorHelper.exitCode === null && activeVstEditorHelper.stdin && !activeVstEditorHelper.stdin.destroyed) {
          activeVstEditorHelper.stdin.write(`move:${dx},${dy}\n`);
        }
      }
      lastMainScreenX = phys.x;
      lastMainScreenY = phys.y;
    } catch { /* ignore */ }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    // 2.1.3 / 3.7.0 彻底清理隐藏拉帘窗口、定时器、Worker 与局域网 Socket，防止关闭主窗口后进程残留占用目录
    shutdownBackgroundResources();
    if (process.platform !== 'darwin') {
      scheduleForceExit(900);
      app.quit();
    }
  });
}

function shutdownBackgroundResources() {
  if (shutdownDone) return;
  shutdownDone = true;
  try {
    if (typeof closeVstLiveSocket === 'function') closeVstLiveSocket();
    if (typeof stopWin32VstWindowHelper === 'function') stopWin32VstWindowHelper(true);
    if (activeVstEditorChild && !activeVstEditorChild.killed && activeVstEditorChild.exitCode === null) {
      if (process.platform === 'win32' && activeVstEditorChild.pid) killProcTreeSyncWin(activeVstEditorChild.pid);
      try { activeVstEditorChild.kill(); } catch { /* ignore */ }
    }
    activeVstEditorChild = null;
  } catch { /* ignore */ }
  try {
    if (curtainBarWin && !curtainBarWin.isDestroyed()) curtainBarWin.destroy();
    curtainBarWin = null;
  } catch { /* ignore */ }
  try {
    if (globalDawHudTimer) { clearTimeout(globalDawHudTimer); globalDawHudTimer = null; }
    if (globalDawHudWin && !globalDawHudWin.isDestroyed()) globalDawHudWin.destroy();
    globalDawHudWin = null;
  } catch { /* ignore */ }
  try { if (uiWatchdogTimer) { clearInterval(uiWatchdogTimer); uiWatchdogTimer = null; } } catch { /* ignore */ }
  try { spectralIndexJob.canceled = true; } catch { /* ignore */ }
  try {
    if (typeof activeFolderWatchers !== 'undefined' && activeFolderWatchers) {
      for (const k of [...activeFolderWatchers.keys()]) {
        try { closeFolderWatcher(k); } catch { /* ignore */ }
      }
    }
  } catch { /* ignore */ }
  try { terminatePeakWorkers(); } catch { /* ignore */ }
  try { terminateDbQueryWorker(); } catch { /* ignore */ }
  try { searchFtsBackfillCanceled = true; } catch { /* ignore */ }
  try { codebuddy.stopServer(true); } catch { /* ignore */ }
  try { lanDrop.stop(); } catch { /* ignore */ }
  try { if (localAgents && typeof localAgents.killAllActive === 'function') localAgents.killAllActive(true); } catch { /* ignore */ }
  try { globalShortcut.unregisterAll(); } catch { /* ignore */ }
  try { flushArtDbRecords(); } catch { /* ignore */ }
  try { libDb.close(); } catch { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
app.on('second-instance', () => {
  if (!mainWindow || mainWindow.isDestroyed()) {
    try { createWindow(); } catch { /* ignore */ }
    return;
  }
  if (curtainState.enabled && curtainState.collapsed) {
    try { curtainToggle(); } catch { /* ignore */ }
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  if (!mainWindow.isVisible()) mainWindow.show();
  mainWindow.focus();
});

function langPrefPath() {
  return path.join(userDataDir(), 'lang.json');
}

function loadSavedLang() {
  try {
    if (fs.existsSync(langPrefPath())) {
      const obj = JSON.parse(fs.readFileSync(langPrefPath(), 'utf8'));
      if (obj && obj.lang) return setLang(obj.lang);
    }
  } catch { /* ignore */ }
  try {
    const shared = readSharedJson('ui-prefs.json');
    const saved = shared?.prefs?.sbLangV1 || shared?.sbLangV1;
    if (saved) return setLang(saved);
  } catch { /* ignore */ }
  return getLang();
}

function applyAppMenu() {
  if (process.platform === 'darwin') {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      {
        label: app.name,
        submenu: [
          { role: 'about', label: mTr('menu.about') },
          { type: 'separator' },
          { role: 'hide', label: mTr('menu.hide') },
          { role: 'hideOthers', label: mTr('menu.hideOthers') },
          { role: 'unhide', label: mTr('menu.unhide') },
          { type: 'separator' },
          { role: 'quit', label: mTr('menu.quit') }
        ]
      },
      { role: 'editMenu', label: mTr('menu.edit') },
      {
        label: mTr('menu.view'),
        submenu: [
          { role: 'reload', label: mTr('menu.reload') },
          { role: 'toggleDevTools', label: mTr('menu.devTools') },
          { type: 'separator' },
          { role: 'togglefullscreen', label: mTr('menu.fullscreen') }
        ]
      },
      {
        label: mTr('menu.window'),
        submenu: [
          { role: 'minimize', label: mTr('menu.minimize') },
          { role: 'zoom', label: mTr('menu.zoom') },
          { role: 'close', label: mTr('menu.close') }
        ]
      }
    ]));
  } else {
    Menu.setApplicationMenu(null);
  }
}

app.whenReady().then(async () => {
  await ensureDirs();
  loadSavedLang();
  // 每天第一次启动留一份清单备份（保留 7 天）。放后台跑，不拖慢启动。
  autoBackupDaily().catch(() => {});
  applyAppMenu();

  // Windows 上给任务栏一个稳定的 AppUserModelID（图标分组 / 通知都靠它）；
  // macOS 没有窗口图标的概念，图标要走 dock。
  if (process.platform === 'win32') {
    try { app.setAppUserModelId('com.soundbin.app'); } catch { /* 老系统忽略 */ }
  } else if (process.platform === 'darwin' && app.dock) {
    try { app.dock.setIcon(path.join(SRC_DIR, 'assets', 'app.png')); } catch { /* 图标缺失不影响启动 */ }
  }

  // 3.2.1 允许本地渲染层枚举音频输出设备并调用 AudioContext.setSinkId（外接/虚拟声卡热切换）
  try {
    session.defaultSession.setPermissionCheckHandler((_wc, permission, origin) => {
      if (permission === 'media' || permission === 'speaker-selection') {
        return !origin || String(origin).startsWith('snd://');
      }
      return true;
    });
    session.defaultSession.setPermissionRequestHandler((_wc, permission, callback, details) => {
      const origin = String(details?.requestingUrl || '');
      if (permission === 'media' || permission === 'speaker-selection') {
        callback(!origin || origin.startsWith('snd://'));
        return;
      }
      callback(false);
    });
  } catch { /* ignore */ }

  protocol.handle('snd', async (request) => {
    let url;
    try {
      url = new URL(request.url);
    } catch {
      return new Response('bad url', { status: 400 });
    }

    if (url.hostname !== 'app') {
      return new Response('not found', { status: 404 });
    }

    const pathname = decodeURIComponent(url.pathname);

    if (pathname === '/audio') {
      const p = url.searchParams.get('p');
      if (!p || p.includes('\0')) return new Response('bad path', { status: 400 });
      const resolved = path.normalize(p);
      if (!path.isAbsolute(resolved)) return new Response('bad path', { status: 400 });
      const ext = path.extname(resolved).toLowerCase();
      if (!ext || !SND_AUDIO_ALLOW_EXTS.has(ext)) {
        return new Response('forbidden', { status: 403 });
      }
      return serveFile(resolved, request.headers.get('range'));
    }

    if (pathname === '/lan-stream') {
      const peerId = url.searchParams.get('peer') || '';
      const repoId = url.searchParams.get('repo') || '';
      const fileToken = url.searchParams.get('file') || '';
      const token = url.searchParams.get('token') || '';
      if (!peerId || !repoId || !fileToken) return new Response('bad lan-stream params', { status: 400 });
      const proxied = await lanDrop.proxyRemoteFileStream({
        deviceId: peerId,
        repoId,
        fileToken,
        token,
        rangeHeader: request.headers.get('range') || ''
      });
      if (proxied.stream) {
        const nodeStream = proxied.stream;
        const webStream = new ReadableStream({
          start(controller) {
            nodeStream.on('data', (chunk) => {
              try {
                controller.enqueue(chunk);
              } catch {
                if (typeof proxied.abort === 'function') proxied.abort();
              }
            });
            nodeStream.on('end', () => {
              try { controller.close(); } catch { /* ignore */ }
            });
            nodeStream.on('error', (err) => {
              try { controller.error(err); } catch { /* ignore */ }
            });
          },
          cancel() {
            if (typeof proxied.abort === 'function') proxied.abort();
          }
        });
        return new Response(webStream, {
          status: proxied.status || 200,
          headers: proxied.headers || {}
        });
      }
      return new Response(proxied.body || 'stream failed', {
        status: proxied.status || 502,
        headers: proxied.headers || {}
      });
    }

    // Static renderer files.
    const rel = pathname.replace(/^\/+/, '');
    const target = path.normalize(path.join(SRC_DIR, rel));
    const allowed = WEB_ROOTS.some((root) => target === root || target.startsWith(root + path.sep));
    if (!allowed) {
      return new Response('forbidden', { status: 403 });
    }
    return serveFile(target, request.headers.get('range'));
  });

  createWindow();
  uiWatchdogStart();
  registerGlobalDawShortcut();
  scheduleSearchFtsBackfill();
  vault.warmupMasterKeyAsync(vaultDir()).catch(() => {});
  lanDrop.start().catch((err) => uiLog(`lanDrop start failed: ${err && err.message}`));

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('before-quit', () => {
  try {
    if (curtainBarWin && !curtainBarWin.isDestroyed()) curtainBarWin.destroy();
    curtainBarWin = null;
  } catch { /* ignore */ }
  try {
    if (globalDawHudTimer) { clearTimeout(globalDawHudTimer); globalDawHudTimer = null; }
    if (globalDawHudWin && !globalDawHudWin.isDestroyed()) globalDawHudWin.destroy();
    globalDawHudWin = null;
  } catch { /* ignore */ }
  if (process.platform !== 'darwin') {
    scheduleForceExit(1200);
  }
});

app.on('will-quit', () => {
  shutdownBackgroundResources();
});

app.on('window-all-closed', () => {
  if (process.platform === 'darwin') return;
  shutdownBackgroundResources();
  scheduleForceExit(900);
  app.quit();
});

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('app:info', () => ({
  version: app.getVersion(),
  platform: process.platform,
  userData: userDataDir(),
  cache: cacheDir(),
  home: os.homedir(),
  lang: getLang(),
  perf: getPerfSnapshot()
}));

ipcMain.handle('perf:get', () => ({ ok: true, ...getPerfSnapshot() }));
ipcMain.handle('perf:set', (_e, patch) => {
  const next = savePerfPrefs(patch || {});
  if (!next.autoSpectral && spectralIndexJob.active) spectralIndexJob.canceled = true;
  return { ok: true, ...next };
});

ipcMain.handle('app:get-lang', () => ({ ok: true, lang: getLang() }));

ipcMain.handle('app:set-lang', (_e, rawLang) => {
  const next = setLang(normalizeLang(rawLang));
  try {
    fs.mkdirSync(path.dirname(langPrefPath()), { recursive: true });
    fs.writeFileSync(langPrefPath(), JSON.stringify({ lang: next }, null, 2), 'utf8');
  } catch { /* ignore */ }
  applyAppMenu();
  for (const w of [mainWindow, curtainBarWin]) {
    if (w && !w.isDestroyed()) {
      try { w.webContents.send('app:lang-changed', { lang: next }); } catch { /* ignore */ }
    }
  }
  return { ok: true, lang: next };
});

// 搬完 data\ 或从备份回滚之后，必须重启：清单、缓存、worker 都按旧路径打开着。
ipcMain.handle('app:relaunch', () => {
  setTimeout(() => {
    app.relaunch();
    app.exit(0);
  }, 120);
  return { ok: true };
});

ipcMain.handle('library:load', () => loadLibrary());
ipcMain.handle('library:load-meta', () => {
  try {
    const meta = libDb.loadMeta();
    libraryLoadedCount = meta.itemCount;
    return { ok: true, ...meta };
  } catch (err) {
    saveLog(`load-meta failed: ${err?.message || err}`);
    return { ok: false, error: String(err) };
  }
});
ipcMain.handle('library:load-chunk', (_e, opts) => {
  try {
    return { ok: true, ...libDb.loadChunk(opts?.offset || 0, opts?.limit || 5000) };
  } catch (err) {
    return { ok: false, items: [], error: String(err) };
  }
});
// 3.7.0 独立 worker_threads 只读 SQLite 分页查询池 + CJK Bigram FTS5 非阻塞后台回填
let dbQueryWorker = null;
let dbQuerySeq = 1;
const dbQueryPending = new Map();
let searchFtsBackfillCanceled = false;

function terminateDbQueryWorker() {
  if (dbQueryWorker) {
    const w = dbQueryWorker;
    dbQueryWorker = null;
    for (const entry of dbQueryPending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    dbQueryPending.clear();
    try { w.terminate().catch(() => {}); } catch { /* ignore */ }
  }
}

function getDbQueryWorker() {
  if (shutdownDone) return null;
  if (dbQueryWorker) return dbQueryWorker;
  try {
    const w = new Worker(path.join(__dirname, 'db-query-worker.js'));
    w.on('message', (msg) => {
      if (!msg || !msg.id) return;
      const p = dbQueryPending.get(msg.id);
      if (!p) return;
      dbQueryPending.delete(msg.id);
      clearTimeout(p.timer);
      p.resolve(msg);
    });
    w.on('error', () => {
      if (dbQueryWorker === w) terminateDbQueryWorker();
    });
    w.on('exit', () => {
      if (dbQueryWorker === w) {
        dbQueryWorker = null;
        for (const entry of dbQueryPending.values()) {
          clearTimeout(entry.timer);
          entry.resolve(null);
        }
        dbQueryPending.clear();
      }
    });
    dbQueryWorker = w;
    return w;
  } catch {
    return null;
  }
}

async function queryPageInWorker(opts) {
  const dbPath = libDb.getDbFile ? libDb.getDbFile() : '';
  if (!dbPath) return null;
  const w = getDbQueryWorker();
  if (!w) return null;
  const id = dbQuerySeq++;
  const gen = libDb.getWriteGen ? libDb.getWriteGen() : 0;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      dbQueryPending.delete(id);
      resolve(null);
    }, 15000);
    dbQueryPending.set(id, { resolve, timer });
    try {
      w.postMessage({ id, type: 'queryPage', dbPath, gen, opts: opts || {} });
    } catch {
      clearTimeout(timer);
      dbQueryPending.delete(id);
      resolve(null);
    }
  });
}

function scheduleSearchFtsBackfill() {
  if (searchFtsBackfillCanceled || shutdownDone) return;
  const step = () => {
    if (searchFtsBackfillCanceled || shutdownDone) return;
    try {
      const r = libDb.backfillSearchFtsStep ? libDb.backfillSearchFtsStep(12000) : { done: true };
      if (!r || r.done) return;
    } catch {
      return;
    }
    const t = setTimeout(step, 35);
    if (t && typeof t.unref === 'function') t.unref();
  };
  const initTimer = setTimeout(step, 400);
  if (initTimer && typeof initTimer.unref === 'function') initTimer.unref();
}

ipcMain.handle('library:query-page', async (_e, opts) => {
  try {
    libDb.open();
    const wr = await queryPageInWorker(opts || {});
    if (wr && wr.ok && wr.result) return { ok: true, ...wr.result };
    return { ok: true, ...libDb.queryPage(opts || {}) };
  } catch (err) {
    return { ok: false, total: 0, rows: [], error: String(err) };
  }
});
ipcMain.handle('library:query-paths', (_e, opts) => {
  try {
    return { ok: true, ...libDb.queryAllPaths(opts || {}, opts?.maxLimit || 50000) };
  } catch (err) {
    return { ok: false, total: 0, paths: [], error: String(err) };
  }
});
ipcMain.handle('library:sidebar-stats', (_e, opts) => {
  try {
    return { ok: true, ...libDb.getSidebarStats(opts?.aiCatIds || []) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});
ipcMain.handle('library:get-by-paths', (_e, paths) => {
  try {
    return { ok: true, items: libDb.getByPaths(paths) };
  } catch (err) {
    return { ok: false, items: [], error: String(err) };
  }
});
ipcMain.handle('library:item-detail', (_e, p) => {
  try {
    return { ok: true, raw: libDb.getItemDetail(p) };
  } catch (err) {
    return { ok: false, raw: null, error: String(err) };
  }
});
ipcMain.handle('library:ai-candidates', (_e, opts) => {
  try {
    return { ok: true, ...libDb.aiCandidates(opts || {}) };
  } catch (err) {
    return { ok: false, total: 0, items: [], error: String(err) };
  }
});
ipcMain.handle('library:sample-catalog', (_e, arg) => {
  try {
    return { ok: true, dirs: libDb.sampleCatalog(arg == null ? 60 : arg) };
  } catch (err) {
    return { ok: false, dirs: [], error: String(err) };
  }
});
ipcMain.handle('library:sample-items', (_e, opts) => {
  try {
    return { ok: true, ...libDb.sampleItems(opts || {}) };
  } catch (err) {
    return { ok: false, total: 0, items: [], error: String(err) };
  }
});
ipcMain.handle('library:unindexed-spectral', (_e, limit) => {
  try {
    return { ok: true, paths: libDb.getUnindexedSpectralPaths(limit || 600) };
  } catch (err) {
    return { ok: false, paths: [], error: String(err) };
  }
});
ipcMain.handle('library:missing-items', (_e, limit, afterId) => {
  try {
    return { ok: true, ...libDb.getMissingItemsPage(limit || 20000, afterId || 0) };
  } catch (err) {
    return { ok: false, items: [], lastId: 0, hasMore: false, error: String(err) };
  }
});

ipcMain.handle('library:missing-paths-page', (_e, afterId, limit) => {
  try {
    return { ok: true, ...libDb.getMissingPathsPage(afterId || 0, limit || 10000) };
  } catch (err) {
    return { ok: false, rows: [], lastId: 0, hasMore: false, error: String(err) };
  }
});

async function listMountedDriveRoots() {
  if (process.platform === 'win32') {
    const cands = 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`);
    const alive = await Promise.all(cands.map(async (r) => {
      const st = await withTimeout(fsp.stat(r), 1200, null).catch(() => null);
      return st ? r : null;
    }));
    return alive.filter(Boolean);
  }
  if (process.platform === 'darwin') {
    try {
      const ents = await fsp.readdir('/Volumes', { withFileTypes: true });
      return ents.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => `/Volumes/${e.name}/`);
    } catch { return []; }
  }
  return [];
}

async function migrateLineageByPrefix(oldPrefix, newPrefix) {
  try {
    const raw = await fsp.readFile(lineageStore(), 'utf8').catch(() => '');
    if (!raw) return 0;
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== 'object') return 0;
    const oldNorm = String(oldPrefix || '').replace(/[\\/]+/g, oldPrefix.includes('\\') ? '\\' : '/');
    const oldLo = oldNorm.toLowerCase();
    const targetSep = String(newPrefix || '').endsWith('\\') ? '\\' : '/';
    const remap = (p) => {
      if (typeof p !== 'string' || !p) return p;
      const pNorm = p.replace(/[\\/]+/g, oldNorm.endsWith('\\') ? '\\' : '/');
      if (pNorm.toLowerCase().startsWith(oldLo)) {
        return newPrefix + pNorm.slice(oldNorm.length).replace(/[\\/]+/g, targetSep);
      }
      return p;
    };
    const next = {};
    let changed = false;
    let moved = 0;
    for (const [k, v] of Object.entries(obj)) {
      const nk = remap(k);
      const nv = v && typeof v === 'object' ? { ...v } : v;
      if (nv && nv.parent) {
        const np = remap(nv.parent);
        if (np !== nv.parent) { nv.parent = np; changed = true; }
      }
      if (nk !== k) { changed = true; moved++; }
      next[nk] = nv;
    }
    if (changed) {
      const tmp = lineageStore() + '.tmp';
      await fsp.writeFile(tmp, JSON.stringify(next), 'utf8');
      await fsp.rename(tmp, lineageStore());
    }
    return moved;
  } catch { return 0; }
}

const pendingRelinkPlans = new Map();
const canceledRelinkJobs = new Set();

function emitRelinkProgress(payload) {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('relink:progress', payload);
    }
  } catch { /* ignore */ }
}

// 3.6.3 毫秒级无卡顿整盘通断巡检：区分机械盘休眠超时与真正拔盘，并自动探测同盘换盘符（如 E:\ -> F:\）
ipcMain.handle('library:sync-drives', async () => {
  try {
    const drives = libDb.listDriveRootsForSync();
    if (!drives.length) {
      return { ok: true, offlineDrives: [], onlineDrives: [], offlineRoots: [], restoreRoots: [], driveSwaps: [], spinningDrives: [], markedMissing: 0, markedFound: 0, totalMissing: 0 };
    }
    const offlineDrives = [];
    const onlineDrives = [];
    const offlineRoots = [];
    const restoreRoots = [];
    const offlineTodo = [];
    const restoreTodo = [];
    const spinningDrives = [];
    const TIMEOUT_MARK = '__TIMEOUT__';

    await Promise.all(drives.map(async (drv) => {
      const root = drv.root;
      const rootStat = await withTimeout(fsp.stat(root), 4500, TIMEOUT_MARK).catch(() => null);
      if (rootStat === TIMEOUT_MARK) {
        // 5TB 机械硬盘休眠起转超时：绝不误判为离线导致 10 万条标缺失
        spinningDrives.push(root);
        return;
      }
      if (!rootStat) {
        offlineDrives.push({ root, reason: 'unmounted', samplePaths: drv.samplePaths || [] });
        offlineRoots.push(root);
        if (drv.hasOnline) offlineTodo.push(drv);
        return;
      }
      // 盘符在线：分散抽样最多 12 个该盘文件路径（首/尾/在线），任意命中 1 条即确认该盘已就绪
      const samples = Array.isArray(drv.samplePaths) ? drv.samplePaths.slice(0, 12) : [];
      let sampleHits = 0;
      let sampleTimeouts = 0;
      for (const sp of samples) {
        const st = await withTimeout(fsp.stat(sp), 2000, TIMEOUT_MARK).catch(() => null);
        if (st === TIMEOUT_MARK) { sampleTimeouts++; continue; }
        if (st && st.isFile()) { sampleHits++; break; }
      }
      if (samples.length > 0 && sampleHits === 0) {
        if (sampleTimeouts > 0) {
          spinningDrives.push(root);
          return;
        }
        offlineDrives.push({ root, reason: 'files-missing', samplePaths: samples });
        offlineRoots.push(root);
        if (drv.hasOnline) offlineTodo.push(drv);
      } else {
        onlineDrives.push({ root });
        if (drv.hasMissing) {
          restoreRoots.push(root);
          restoreTodo.push(drv);
        }
      }
    }));

    // 若存在离线盘，顺手用抽样路径极速探测本机其他在线盘符，自动识别「换盘符」（如 E:\ -> F:\）
    const driveSwaps = [];
    if (offlineDrives.length) {
      const mounted = await listMountedDriveRoots();
      const onlineRootSet = new Set(onlineDrives.map((d) => String(d.root).toUpperCase()));
      for (const off of offlineDrives) {
        const offRoot = String(off.root || '');
        const samples = (off.samplePaths || []).slice(0, 8);
        if (!offRoot || !samples.length) continue;
        const offLo = offRoot.toLowerCase();
        const candRoots = mounted.filter((m) => m.toLowerCase() !== offLo && !onlineRootSet.has(m.toUpperCase()));
        let best = null;
        await Promise.all(candRoots.map(async (candRoot) => {
          const sep = candRoot.endsWith('\\') ? '\\' : '/';
          let hits = 0;
          for (const sp of samples) {
            if (!sp.toLowerCase().startsWith(offLo)) continue;
            const swapped = candRoot + sp.slice(offRoot.length).replace(/[\\/]+/g, sep);
            const st = await withTimeout(fsp.stat(swapped), 900, null).catch(() => null);
            if (st && st.isFile()) hits++;
          }
          const minNeed = samples.length >= 2 ? 2 : 1;
          if (hits >= minNeed && (!best || hits > best.hits)) {
            best = { from: offRoot, to: candRoot, hits, checked: samples.length };
          }
        }));
        if (best) driveSwaps.push(best);
      }
    }

    const CHUNK = 1500;
    let markedMissing = 0;
    let markedFound = 0;
    for (const drv of offlineTodo) {
      const cur = {};
      while (true) {
        const ch = libDb.syncDriveMissingStep(drv.rawPrefixes, 1, CHUNK, cur);
        markedMissing += ch;
        if (ch < CHUNK) break;
        await new Promise((r) => setTimeout(r, 4));
      }
    }
    for (const drv of restoreTodo) {
      const cur = {};
      while (true) {
        const ch = libDb.syncDriveMissingStep(drv.rawPrefixes, 0, CHUNK, cur);
        markedFound += ch;
        if (ch < CHUNK) break;
        await new Promise((r) => setTimeout(r, 4));
      }
    }
    if (markedMissing > 0 || markedFound > 0) {
      libDb.invalidateQueryCache();
      try { lanDrop.invalidateRepoCache(); } catch { /* ignore */ }
    }
    const totalMissing = libDb.countMissing();

    return {
      ok: true,
      offlineDrives: offlineDrives.map(({ root, reason }) => ({ root, reason })),
      onlineDrives,
      offlineRoots,
      restoreRoots,
      driveSwaps,
      spinningDrives,
      markedMissing,
      markedFound,
      totalMissing
    };
  } catch (err) {
    return { ok: false, offlineDrives: [], onlineDrives: [], offlineRoots: [], restoreRoots: [], driveSwaps: [], spinningDrives: [], markedMissing: 0, markedFound: 0, totalMissing: 0, error: String(err?.message || err) };
  }
});

// 3.6.3 极速分片换盘符/前缀重定位：14 万条仅需 1~3 秒，零渲染进程内存爆炸、同步迁移频谱/封面/AI 历史/收集篮
ipcMain.handle('library:relink-prefix', async (_e, payload) => {
  try {
    const fromPrefix = String(payload?.fromPrefix || '').trim();
    const toPrefix = String(payload?.toPrefix || '').trim();
    if (!fromPrefix || !toPrefix || fromPrefix.toLowerCase() === toPrefix.toLowerCase()) {
      return { ok: false, error: 'bad-prefix' };
    }
    const total = libDb.countMissingByPrefix(fromPrefix);
    let affected = 0;
    let skipped = 0;
    let scanned = 0;
    let afterId = 0;
    const CHUNK = 2000;
    emitRelinkProgress({ phase: 'applying', done: 0, total, pct: 0 });
    while (true) {
      const step = libDb.relinkPrefixStep(fromPrefix, toPrefix, CHUNK, afterId);
      affected += step.affected;
      skipped += step.skipped;
      scanned += step.scanned;
      afterId = step.lastId;
      emitRelinkProgress({
        phase: 'applying',
        done: scanned,
        affected,
        total: Math.max(total, scanned),
        pct: total > 0 ? Math.min(99, Math.round((scanned / total) * 100)) : 99
      });
      if (!step.hasMore || step.scanned === 0) break;
      await new Promise((r) => setImmediate(r));
    }
    const kvRes = libDb.rewriteKvPathsByPrefix(fromPrefix, toPrefix);
    await migrateLineageByPrefix(fromPrefix, toPrefix);
    const remainingMissing = libDb.countMissing();
    emitRelinkProgress({ phase: 'done', done: affected, affected, total: Math.max(total, affected), pct: 100 });
    return { ok: true, affected, skipped, remainingMissing, kvUpdates: kvRes.updates || {} };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// 3.6.3 主进程智能重定位规划器：优先前缀秒探测（不盲扫 5TB 盘），未覆盖再走深度 20 并发流式扫盘
ipcMain.handle('library:relink-from-roots', async (_e, payload) => {
  const roots = (Array.isArray(payload?.roots) ? payload.roots : []).filter((r) => typeof r === 'string' && r);
  const scopePaths = Array.isArray(payload?.scopePaths) && payload.scopePaths.length ? payload.scopePaths : null;
  if (!roots.length) return { ok: false, error: 'no-roots' };
  const jobId = 'rl_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 6);
  try {
    const totalMissing = scopePaths ? scopePaths.length : libDb.countMissing();
    if (!totalMissing) return { ok: true, jobId, matched: 0, totalMissing: 0, previewLines: [] };

    // 阶段一：毫秒级前缀映射探测（针对换盘符 E:\ -> F:\ 或整目录迁移，零全盘扫描）
    const samples = scopePaths
      ? scopePaths.slice(0, 48).map((p) => ({ path: String(p), name: path.basename(String(p)), size: 0 }))
      : libDb.getMissingSamplePaths(48);

    const voteMap = new Map();
    const normSep = (p) => String(p || '').replace(/[\\/]+/g, process.platform === 'win32' ? '\\' : '/');
    const ensureTrail = (p) => {
      const s = normSep(p);
      const sep = s.includes('\\') ? '\\' : '/';
      return s.endsWith(sep) ? s : (s + sep);
    };
    const rootList = roots.map((r) => ({ raw: r, trail: ensureTrail(r) }));

    emitRelinkProgress({ jobId, phase: 'probing', done: 0, total: samples.length, pct: 5 });
    for (const s of samples) {
      if (canceledRelinkJobs.has(jobId)) {
        canceledRelinkJobs.delete(jobId);
        return { ok: false, canceled: true };
      }
      const pNorm = normSep(s.path);
      const sep = pNorm.includes('\\') ? '\\' : '/';
      const parts = pNorm.split(sep).filter(Boolean);
      const isUnixAbs = pNorm.startsWith('/');
      let matchedSample = false;
      for (const rt of rootList) {
        if (matchedSample) break;
        const maxCut = Math.min(parts.length - 1, 10);
        for (let k = 1; k <= maxCut; k++) {
          const oldPref = (isUnixAbs ? '/' : '') + parts.slice(0, k).join(sep) + sep;
          const tail = parts.slice(k).join(sep);
          const cand = rt.trail + tail.replace(/[\\/]+/g, rt.trail.endsWith('\\') ? '\\' : '/');
          const st = await withTimeout(fsp.stat(cand), 1200, null).catch(() => null);
          if (st && st.isFile()) {
            const key = `${oldPref.toLowerCase()}=>${rt.trail.toLowerCase()}`;
            const rec = voteMap.get(key) || { fromPrefix: oldPref, toPrefix: rt.trail, hits: 0, examples: [] };
            rec.hits++;
            if (rec.examples.length < 6) rec.examples.push({ name: s.name || path.basename(pNorm), to: cand });
            voteMap.set(key, rec);
            matchedSample = true;
            break;
          }
        }
      }
    }

    // 整理无冲突前缀映射（按命中数降序）
    const mappings = [];
    const seenFrom = new Set();
    for (const rec of [...voteMap.values()].sort((a, b) => b.hits - a.hits)) {
      const fl = rec.fromPrefix.toLowerCase();
      if (seenFrom.has(fl)) continue;
      if (rec.fromPrefix.toLowerCase() === rec.toPrefix.toLowerCase()) continue;
      const cnt = scopePaths
        ? scopePaths.filter((p) => normSep(p).toLowerCase().startsWith(fl)).length
        : libDb.countMissingByPrefix(rec.fromPrefix);
      if (cnt > 0) {
        seenFrom.add(fl);
        mappings.push({ ...rec, count: cnt });
      }
    }

    const prefixTotal = mappings.reduce((a, b) => a + b.count, 0);
    if (!scopePaths && mappings.length && prefixTotal >= Math.max(1, Math.floor(totalMissing * 0.6))) {
      const previewLines = [];
      for (const m of mappings) {
        for (const ex of m.examples) {
          if (previewLines.length < 12) previewLines.push(`${ex.name}\n  → ${ex.to}`);
        }
      }
      if (prefixTotal > previewLines.length) previewLines.push(`…… 还有 ${(prefixTotal - previewLines.length).toLocaleString()} 条`);
      pendingRelinkPlans.set(jobId, { mode: 'prefix', mappings, createdAt: Date.now() });
      emitRelinkProgress({ jobId, phase: 'planned', done: prefixTotal, total: totalMissing, pct: 100 });
      return {
        ok: true,
        jobId,
        mode: 'prefix',
        matched: prefixTotal,
        totalMissing,
        byPrefixCount: prefixTotal,
        nameOnlyCount: 0,
        topOldPrefix: mappings[0].fromPrefix,
        mappings: mappings.map((m) => ({ fromPrefix: m.fromPrefix, toPrefix: m.toPrefix, count: m.count })),
        previewLines
      };
    }

    // 阶段二：拆散/改名文件兜底——主进程流式并发扫盘（支持 20 层目录、实时进度、可取消，绝不把大树跨 IPC 传给前端）
    const byRel = new Map();
    const byName = new Map();
    const normLow = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const rootLows = roots.map(normLow).sort((a, b) => b.length - a.length);
    const dirQueue = roots.map((r) => ({ dir: r, depth: 0 }));
    let scannedFiles = 0;
    let scannedDirs = 0;
    let lastEmit = 0;

    const CONC = isLowSpec() ? 2 : 3;
    let active = 0;
    await new Promise((resolve) => {
      const pump = () => {
        if (canceledRelinkJobs.has(jobId)) {
          if (active === 0) resolve();
          return;
        }
        while (active < CONC && dirQueue.length > 0) {
          const item = dirQueue.shift();
          active++;
          (async () => {
            try {
              if (item.depth > 20) return;
              const ents = await withTimeout(fsp.readdir(item.dir, { withFileTypes: true }), 4000, null).catch(() => null);
              if (!ents) return;
              scannedDirs++;
              for (const ent of ents) {
                if (canceledRelinkJobs.has(jobId)) return;
                const nm = ent.name;
                if (!nm || nm.startsWith('.')) continue;
                const full = path.join(item.dir, nm);
                if (ent.isDirectory()) {
                  if (!SKIP_DIRS.has(nm.toLowerCase())) dirQueue.push({ dir: full, depth: item.depth + 1 });
                } else if (ent.isFile()) {
                  const ext = path.extname(nm).toLowerCase();
                  if (!AUDIO_EXT_SET.has(ext)) continue;
                  const low = normLow(full);
                  const segs = low.split('/');
                  const parentName = segs.length >= 2 ? segs[segs.length - 2] : '';
                  const rec = { path: full, name: nm, size: 0, parentName, normLow: low };
                  for (const rl of rootLows) {
                    if (low.startsWith(rl + '/')) {
                      const rel = low.slice(rl.length + 1);
                      if (rel && !byRel.has(rel)) byRel.set(rel, rec);
                      break;
                    }
                  }
                  const nmLo = nm.toLowerCase();
                  let arr = byName.get(nmLo);
                  if (!arr) { arr = []; byName.set(nmLo, arr); }
                  if (arr.length < 32) arr.push(rec);
                  scannedFiles++;
                }
              }
              const now = Date.now();
              if (now - lastEmit >= 200) {
                lastEmit = now;
                emitRelinkProgress({ jobId, phase: 'scanning', scannedFiles, scannedDirs });
              }
            } finally {
              active--;
              if (dirQueue.length === 0 && active === 0) resolve();
              else pump();
            }
          })();
        }
        if (dirQueue.length === 0 && active === 0) resolve();
      };
      pump();
    });

    if (canceledRelinkJobs.has(jobId)) {
      canceledRelinkJobs.delete(jobId);
      return { ok: false, canceled: true };
    }
    if (!scannedFiles) {
      return { ok: true, jobId, mode: 'scan', matched: 0, totalMissing, scannedFiles: 0, previewLines: [] };
    }

    // 流式匹配缺失项（每次从 SQLite 取 10,000 条轻量行，不读 payload_json，带 usedTo 唯一性保护）
    const pairs = [];
    const usedTo = new Set();
    let byPrefixCount = 0;
    let nameOnlyCount = 0;

    const matchBatch = (rows) => {
      for (const it of rows) {
        const oldLow = normLow(it.path);
        const parts = oldLow.split('/');
        let picked = null;
        let via = 'prefix';
        for (let k = 1; k < parts.length; k++) {
          const suf = parts.slice(k).join('/');
          const hit = byRel.get(suf);
          if (hit && !usedTo.has(hit.normLow)) {
            picked = hit;
            via = 'prefix';
            break;
          }
        }
        if (!picked) {
          const nmLo = String(it.name || parts[parts.length - 1] || '').toLowerCase();
          const cands = byName.get(nmLo);
          if (cands && cands.length) {
            const oldParent = parts.length >= 2 ? parts[parts.length - 2] : '';
            picked = cands.find((c) => !usedTo.has(c.normLow) && oldParent && c.parentName === oldParent)
              || cands.find((c) => !usedTo.has(c.normLow));
            via = 'fallback';
          }
        }
        if (!picked) continue;
        if (picked.normLow === oldLow) continue;
        usedTo.add(picked.normLow);
        pairs.push({ oldPath: it.path, newPath: picked.path, name: it.name || picked.name, via });
        if (via === 'prefix') byPrefixCount++;
        else nameOnlyCount++;
      }
    };

    if (scopePaths) {
      matchBatch(scopePaths.map((p) => ({ path: String(p), name: path.basename(String(p)), size: 0 })));
    } else {
      let afterId = 0;
      while (true) {
        const page = libDb.getMissingLightPage(afterId, 10000);
        if (!page.rows.length) break;
        matchBatch(page.rows);
        if (!page.hasMore || page.lastId <= afterId) break;
        afterId = page.lastId;
        await new Promise((r) => setImmediate(r));
      }
    }

    const previewLines = pairs.slice(0, 12).map((p) => `${p.name}\n  → ${p.newPath}`);
    if (pairs.length > 12) previewLines.push(`…… 还有 ${(pairs.length - 12).toLocaleString()} 条`);
    if (pairs.length) {
      pendingRelinkPlans.set(jobId, { mode: 'scan', pairs, createdAt: Date.now() });
      // 只保留最近 3 个待确认计划防内存占用
      if (pendingRelinkPlans.size > 3) {
        const oldestKey = pendingRelinkPlans.keys().next().value;
        if (oldestKey && oldestKey !== jobId) pendingRelinkPlans.delete(oldestKey);
      }
    }
    emitRelinkProgress({ jobId, phase: 'planned', done: pairs.length, total: totalMissing, pct: 100 });
    return {
      ok: true,
      jobId,
      mode: 'scan',
      matched: pairs.length,
      totalMissing,
      scannedFiles,
      byPrefixCount,
      nameOnlyCount,
      previewLines
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('library:relink-apply', async (_e, payload) => {
  const jobId = String(payload?.jobId || '');
  const plan = pendingRelinkPlans.get(jobId);
  if (!plan) return { ok: false, error: 'relink-plan-expired' };
  pendingRelinkPlans.delete(jobId);
  try {
    let affected = 0;
    let skipped = 0;
    let kvUpdates = {};
    if (plan.mode === 'prefix') {
      const total = plan.mappings.reduce((a, b) => a + (b.count || 0), 0);
      let done = 0;
      for (const m of plan.mappings) {
        let afterId = 0;
        while (true) {
          const step = libDb.relinkPrefixStep(m.fromPrefix, m.toPrefix, 2000, afterId);
          affected += step.affected;
          skipped += step.skipped;
          done += step.scanned;
          afterId = step.lastId;
          emitRelinkProgress({ jobId, phase: 'applying', done, affected, total: Math.max(total, done), pct: total > 0 ? Math.min(99, Math.round((done / total) * 100)) : 99 });
          if (!step.hasMore || step.scanned === 0) break;
          await new Promise((r) => setImmediate(r));
        }
        const kvRes = libDb.rewriteKvPathsByPrefix(m.fromPrefix, m.toPrefix);
        if (kvRes && kvRes.updates) Object.assign(kvUpdates, kvRes.updates);
        await migrateLineageByPrefix(m.fromPrefix, m.toPrefix);
      }
    } else {
      const pairs = plan.pairs || [];
      const CHUNK = 2000;
      for (let off = 0; off < pairs.length; off += CHUNK) {
        const slice = pairs.slice(off, off + CHUNK);
        const r = libDb.batchOp({ type: 'relinkPaths', pairs: slice });
        affected += Number(r?.affected) || 0;
        emitRelinkProgress({ jobId, phase: 'applying', done: Math.min(pairs.length, off + slice.length), affected, total: pairs.length, pct: Math.min(99, Math.round(((off + slice.length) / Math.max(1, pairs.length)) * 100)) });
        await new Promise((r2) => setImmediate(r2));
      }
      const kvRes = libDb.rewriteKvPathsByPairs(pairs);
      if (kvRes && kvRes.updates) Object.assign(kvUpdates, kvRes.updates);
      // 迁移血缘记录
      try {
        const raw = await fsp.readFile(lineageStore(), 'utf8').catch(() => '');
        if (raw) {
          const obj = JSON.parse(raw);
          const map = new Map(pairs.map((p) => [p.oldPath, p.newPath]));
          const next = {};
          let changed = false;
          for (const [k, v] of Object.entries(obj || {})) {
            const nk = map.get(k) || k;
            const nv = v && typeof v === 'object' ? { ...v } : v;
            if (nv && nv.parent && map.has(nv.parent)) { nv.parent = map.get(nv.parent); changed = true; }
            if (nk !== k) changed = true;
            next[nk] = nv;
          }
          if (changed) {
            const tmp = lineageStore() + '.tmp';
            await fsp.writeFile(tmp, JSON.stringify(next), 'utf8');
            await fsp.rename(tmp, lineageStore());
          }
        }
      } catch { /* ignore */ }
    }
    const remainingMissing = libDb.countMissing();
    const st = libDb.stats();
    libraryLoadedCount = st.itemCount;
    emitRelinkProgress({ jobId, phase: 'done', done: affected, affected, total: affected, pct: 100 });
    return { ok: true, affected, skipped, remainingMissing, itemCount: st.itemCount, kvUpdates };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('library:relink-cancel', (_e, payload) => {
  const jobId = String(payload?.jobId || '');
  if (jobId) {
    canceledRelinkJobs.add(jobId);
    pendingRelinkPlans.delete(jobId);
  }
  return { ok: true };
});

ipcMain.handle('library:resolve-paths', (_e, entries) => {
  try {
    const resolved = libDb.resolvePathsSmart(entries || []);
    return { ok: true, resolved };
  } catch (err) {
    return { ok: false, resolved: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('library:scope-items', (_e, opts) => {
  try {
    const res = libDb.listLanScopeItems(opts || {});
    return { ok: true, items: res.items || [], categories: res.categories || [] };
  } catch (err) {
    return { ok: false, items: [], categories: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('library:batch-op', async (_e, op) => {
  try {
    const type = String(op?.type || '');
    // 3.6.3 大库删除与大批量重定位改为分片让步事务，彻底消除十万条清空/删除时的主进程 AppHangTransient 无响应
    if (type === 'purgeMissing' || type === 'clearAllUserCategories' || type === 'deleteCategoryItems' || type === 'deleteByCategories') {
      let affected = 0;
      const CHUNK = 2500;
      while (true) {
        const ch = libDb.batchDeleteStep(type, op || {}, CHUNK);
        affected += ch;
        if (ch < CHUNK) break;
        await new Promise((r) => setImmediate(r));
      }
      if (affected > 0) libDb.reclaimFreelist(4000);
      const st = libDb.stats();
      libraryLoadedCount = st.itemCount;
      return { ok: true, affected, remaining: st.itemCount, itemCount: st.itemCount };
    }
    if (type === 'relinkPaths' && Array.isArray(op?.pairs) && op.pairs.length > 2000) {
      let affected = 0;
      const CHUNK = 2000;
      for (let off = 0; off < op.pairs.length; off += CHUNK) {
        const r = libDb.batchOp({ type: 'relinkPaths', pairs: op.pairs.slice(off, off + CHUNK) });
        affected += Number(r?.affected) || 0;
        await new Promise((r2) => setImmediate(r2));
      }
      try { libDb.rewriteKvPathsByPairs(op.pairs); } catch { /* ignore */ }
      const st = libDb.stats();
      libraryLoadedCount = st.itemCount;
      return { ok: true, affected, remaining: st.itemCount, itemCount: st.itemCount };
    }
    const res = libDb.batchOp(op || {});
    if (type === 'relinkPaths' && Array.isArray(op?.pairs) && op.pairs.length) {
      try { libDb.rewriteKvPathsByPairs(op.pairs); } catch { /* ignore */ }
    }
    const st = libDb.stats();
    libraryLoadedCount = st.itemCount;
    return { ...res, itemCount: st.itemCount };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});
ipcMain.handle('library:save', (_e, data) => {
  const r = saveLibrary(data);
  try { lanDrop.invalidateRepoCache(); } catch { /* ignore */ }
  return r;
});
ipcMain.handle('library:save-delta', (_e, payload) => {
  try {
    const res = libDb.saveDelta(payload);
    if (res.ok) {
      libraryLoadedCount = res.count;
      if (!payload?.metaOnly) {
        try { lanDrop.invalidateRepoCache(); } catch { /* ignore */ }
      }
    }
    return res;
  } catch (err) {
    saveLog(`save-delta failed: ${err?.message || err}`);
    return { ok: false, error: String(err) };
  }
});
ipcMain.handle('library:fts-search', (_e, opts) => {
  const q = typeof opts === 'string' ? opts : (opts && opts.query);
  const limit = opts && opts.limit ? opts.limit : 5000;
  try { return { ok: true, paths: libDb.ftsSearch(q, limit) }; }
  catch (err) { return { ok: false, paths: [], error: String(err) }; }
});
const SOUNDBIN_REPO_URLS = {
  repo: 'https://github.com/ylan58117-svg/SoundBin-Open',
  releases: 'https://github.com/ylan58117-svg/SoundBin-Open/releases',
  issues: 'https://github.com/ylan58117-svg/SoundBin-Open/issues',
  license: 'https://github.com/ylan58117-svg/SoundBin-Open/blob/main/LICENSE'
};

function compareSemver(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').replace(/^v/i, '').split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length, 3); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

ipcMain.handle('app:open-repo', async (_e, target = 'repo') => {
  const url = SOUNDBIN_REPO_URLS[String(target || 'repo')] || SOUNDBIN_REPO_URLS.repo;
  try {
    await shell.openExternal(url);
    return { ok: true, url };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// 3.3.0 / 3.6.2 游戏式增量热更新 IPC（支持多镜像自动回退 + 自定义镜像，仅替换 resources/app，不触碰 data/ 与 runtime/）
const hotUpdater = createHotUpdater({ app, cloudFetch, getUserDataDir: () => userDataDir() });
ipcMain.handle('app:check-update', async (_e, opts) => hotUpdater.checkUpdate(opts || {}));
ipcMain.handle('update:check', async (_e, opts) => hotUpdater.checkUpdate(opts || {}));
ipcMain.handle('update:get-config', () => hotUpdater.getConfig());
ipcMain.handle('update:set-config', async (_e, cfg) => hotUpdater.setConfig(cfg || {}));
ipcMain.handle('update:download', async (_e, opts) => {
  return hotUpdater.downloadPatch(opts || {}, (prog) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('update:progress', prog);
    } catch { /* ignore */ }
  });
});
ipcMain.handle('update:apply', async () => hotUpdater.applyAndRestart());

// 3.6.2 Windows WASAPI 独占模式/静音自诊（专治 Voicemeeter WDM / ASIO / DAW 独占声卡导致 Chromium 静默无声）
let audioDiagCache = { at: 0, key: '', res: null };
const AUDIO_DIAG_PS = `[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -TypeDefinition @"
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class SbWasapiProbe {
  [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")] class MMDeviceEnumerator {}
  [Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceEnumerator {
    int EnumAudioEndpoints(int dataFlow, int dwStateMask, out IMMDeviceCollection ppDevices);
    int GetDefaultAudioEndpoint(int dataFlow, int role, out IMMDevice ppEndpoint);
  }
  [Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDeviceCollection { int GetCount(out uint c); int Item(uint n, out IMMDevice d); }
  [Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IMMDevice {
    int Activate(ref Guid iid, int cls, IntPtr p, [MarshalAs(UnmanagedType.IUnknown)] out object o);
    int OpenPropertyStore(int acc, out IPropertyStore ps);
    int GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
    int GetState(out int st);
  }
  [Guid("886d8eeb-8cf2-4446-8d02-cdba1dbdcf99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IPropertyStore { int GetCount(out uint c); int GetAt(uint i, out PROPERTYKEY k); int GetValue(ref PROPERTYKEY k, out PROPVARIANT v); }
  [StructLayout(LayoutKind.Sequential)] struct PROPERTYKEY { public Guid fmtid; public uint pid; }
  [StructLayout(LayoutKind.Explicit)] struct PROPVARIANT { [FieldOffset(0)] public ushort vt; [FieldOffset(8)] public IntPtr ptr; }
  [Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioClient {
    [PreserveSig] int Initialize(int mode, int flags, long dur, long per, IntPtr fmt, IntPtr guid);
    [PreserveSig] int GetBufferSize(out uint n);
    [PreserveSig] int GetStreamLatency(out long l);
    [PreserveSig] int GetCurrentPadding(out uint p);
    [PreserveSig] int IsFormatSupported(int m, IntPtr f, out IntPtr c);
    [PreserveSig] int GetMixFormat(out IntPtr fmt);
  }
  [Guid("5CDF2C82-841E-4546-9722-0CF74078229A"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioEndpointVolume {
    int R1(IntPtr p); int R2(IntPtr p); int R3(out uint c); int R4(float l, ref Guid g); int R5(float l, ref Guid g);
    int R6(out float l); int GetMasterVolumeLevelScalar(out float l); int R8(uint n, float l, ref Guid g);
    int R9(uint n, float l, ref Guid g); int R10(uint n, out float l); int R11(uint n, out float l);
    int R12(bool m, ref Guid g); int GetMute(out bool m);
  }
  [Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionManager2 { int A(IntPtr g, int f, out IntPtr c); int B(IntPtr g, int f, out IntPtr v); int GetSessionEnumerator(out IAudioSessionEnumerator se); }
  [Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionEnumerator { int GetCount(out int c); int GetSession(int i, out IAudioSessionControl2 s); }
  [Guid("bfb7ff88-7239-4fc9-8fa2-07c950be9c6d"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAudioSessionControl2 {
    int GetState(out int st); int A([MarshalAs(UnmanagedType.LPWStr)] out string n); int B(string v, ref Guid c);
    int C([MarshalAs(UnmanagedType.LPWStr)] out string p); int D(string v, ref Guid c); int E(out Guid g);
    int F(ref Guid g, ref Guid c); int G(IntPtr n); int H(IntPtr n);
    int I([MarshalAs(UnmanagedType.LPWStr)] out string id); int J([MarshalAs(UnmanagedType.LPWStr)] out string id);
    int GetProcessId(out uint pid); int K(); int L(bool o);
  }
  static string GetName(IMMDevice d) {
    try {
      IPropertyStore ps; d.OpenPropertyStore(0, out ps);
      var k = new PROPERTYKEY { fmtid = new Guid("a45c254e-df1c-4efd-8020-67d146a850e0"), pid = 14 };
      PROPVARIANT v; ps.GetValue(ref k, out v);
      return v.ptr != IntPtr.Zero ? Marshal.PtrToStringUni(v.ptr) : "";
    } catch { return ""; }
  }
  public static Dictionary<string, object> Probe(string targetLabel) {
    var res = new Dictionary<string, object>();
    res["status"] = "ok"; res["device"] = ""; res["holder"] = ""; res["disabledVirtual"] = ""; res["vol"] = 100; res["mute"] = false; res["hr"] = "";
    var en = (IMMDeviceEnumerator)(new MMDeviceEnumerator());
    IMMDevice chosen = null;
    string want = (targetLabel ?? "").Trim();
    if (want.StartsWith("Default - ", StringComparison.OrdinalIgnoreCase)) want = want.Substring(10).Trim();
    IMMDeviceCollection colAll; en.EnumAudioEndpoints(0, 3, out colAll);
    uint cntAll; colAll.GetCount(out cntAll);
    for (uint i = 0; i < cntAll; i++) {
      IMMDevice d; colAll.Item(i, out d);
      int st; d.GetState(out st);
      string nm = GetName(d);
      if (st == 2 && nm.IndexOf("Voicemeeter Input", StringComparison.OrdinalIgnoreCase) >= 0) {
        res["disabledVirtual"] = nm;
      }
      if (st == 1 && !string.IsNullOrEmpty(want) && chosen == null) {
        if (nm.Equals(want, StringComparison.OrdinalIgnoreCase) || nm.IndexOf(want, StringComparison.OrdinalIgnoreCase) >= 0 || want.IndexOf(nm, StringComparison.OrdinalIgnoreCase) >= 0) {
          chosen = d;
        }
      }
    }
    if (chosen == null) en.GetDefaultAudioEndpoint(0, 0, out chosen);
    if (chosen == null) return res;
    res["device"] = GetName(chosen);
    var iidVol = new Guid("5CDF2C82-841E-4546-9722-0CF74078229A");
    try {
      object ov; chosen.Activate(ref iidVol, 23, IntPtr.Zero, out ov);
      var ev = (IAudioEndpointVolume)ov;
      float vl; bool mt; ev.GetMasterVolumeLevelScalar(out vl); ev.GetMute(out mt);
      res["vol"] = (int)Math.Round(vl * 100); res["mute"] = mt;
      if (mt || vl <= 0.001f) res["status"] = "endpoint_muted";
    } catch {}
    var iidCli = new Guid("1CB9AD4C-DBFA-4c32-B178-C2F568A703B2");
    try {
      object oc; chosen.Activate(ref iidCli, 23, IntPtr.Zero, out oc);
      var cli = (IAudioClient)oc;
      IntPtr pFmt; int hrMix = cli.GetMixFormat(out pFmt);
      if (hrMix == 0 && pFmt != IntPtr.Zero) {
        int hrInit = cli.Initialize(0, 0, 1000000, 0, pFmt, IntPtr.Zero);
        res["hr"] = "0x" + hrInit.ToString("X8");
        Marshal.FreeCoTaskMem(pFmt);
        if ((uint)hrInit == 0x8889000Au) {
          res["status"] = "exclusive_locked";
          var iidMgr = new Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F");
          try {
            object om; chosen.Activate(ref iidMgr, 23, IntPtr.Zero, out om);
            var mgr = (IAudioSessionManager2)om;
            IAudioSessionEnumerator se; mgr.GetSessionEnumerator(out se);
            int sc; se.GetCount(out sc);
            for (int j = 0; j < sc; j++) {
              IAudioSessionControl2 s; se.GetSession(j, out s);
              int sst; uint pid; s.GetState(out sst); s.GetProcessId(out pid);
              if (sst == 1 && pid > 0) {
                try { res["holder"] = System.Diagnostics.Process.GetProcessById((int)pid).ProcessName; break; } catch {}
              }
            }
          } catch {}
        }
      }
    } catch {}
    return res;
  }
}
"@
[SbWasapiProbe]::Probe($TargetLabel) | ConvertTo-Json -Compress
`;

ipcMain.handle('audio:diagnose-output', async (_e, opts = {}) => {
  if (process.platform !== 'win32') return { ok: true, status: 'ok' };
  const label = String(opts?.deviceLabel || '').trim();
  const now = Date.now();
  if (!opts?.force && audioDiagCache.res && audioDiagCache.key === label && (now - audioDiagCache.at) < 6000) {
    return audioDiagCache.res;
  }
  try {
    const { execFile } = require('node:child_process');
    const safeLabel = label.replace(/'/g, "''");
    const script = `$TargetLabel = '${safeLabel}'\n` + AUDIO_DIAG_PS;
    const enc = Buffer.from(script, 'utf16le').toString('base64');
    const out = await new Promise((resolve) => {
      execFile(
        'powershell.exe',
        ['-NoProfile', '-InputFormat', 'None', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc],
        { windowsHide: true, timeout: 6000, maxBuffer: 64 * 1024 },
        (err, stdout) => {
          if (err || !stdout) { resolve(null); return; }
          try { resolve(JSON.parse(String(stdout).trim().split(/\r?\n/).pop())); } catch { resolve(null); }
        }
      );
    });
    const res = out && typeof out === 'object' ? { ok: true, ...out } : { ok: true, status: 'ok' };
    audioDiagCache = { at: Date.now(), key: label, res };
    return res;
  } catch {
    return { ok: true, status: 'ok' };
  }
});

ipcMain.handle('audio:open-sound-settings', async () => {
  if (process.platform === 'win32') {
    try {
      const { spawn } = require('node:child_process');
      const child = spawn('control.exe', ['mmsys.cpl,,0'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      return { ok: true };
    } catch (err) {
      return { ok: false, error: String(err?.message || err) };
    }
  }
  return { ok: false };
});

ipcMain.handle('db:stats', () => { try { return { ok: true, ...libDb.stats() }; } catch (e) { return { ok: false, error: String(e) }; } });
ipcMain.handle('db:vacuum', () => { try { return { ok: true, ...libDb.vacuum() }; } catch (e) { return { ok: false, error: String(e) }; } });
ipcMain.handle('db:reclaim-space', () => { try { return { ok: true, ...(libDb.reclaimFreelist(8000) || libDb.stats()) }; } catch (e) { return { ok: false, error: String(e) }; } });
ipcMain.handle('db:relink-paths', async (_e, pairs) => {
  try {
    const clean = Array.isArray(pairs)
      ? pairs.filter((p) => p && typeof p.oldPath === 'string' && typeof p.newPath === 'string' && p.oldPath !== p.newPath)
      : [];
    const spectralMoved = libDb.relinkSpectralPaths(clean);
    let lineageMoved = 0;
    if (clean.length) {
      try {
        const map = new Map(clean.map((p) => [p.oldPath, p.newPath]));
        const raw = await fsp.readFile(lineageStore(), 'utf8').catch(() => '');
        if (raw) {
          const obj = JSON.parse(raw);
          if (obj && typeof obj === 'object') {
            const next = {};
            let changed = false;
            for (const [k, v] of Object.entries(obj)) {
              const nk = map.get(k) || k;
              const nv = v && typeof v === 'object' ? { ...v } : v;
              if (nv && nv.parent && map.has(nv.parent)) { nv.parent = map.get(nv.parent); changed = true; }
              if (nk !== k) { changed = true; lineageMoved++; }
              next[nk] = nv;
            }
            if (changed) {
              const tmp = lineageStore() + '.tmp';
              await fsp.writeFile(tmp, JSON.stringify(next), 'utf8');
              await fsp.rename(tmp, lineageStore());
            }
          }
        }
      } catch { /* non-critical */ }
    }
    return { ok: true, spectralMoved, lineageMoved };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// ---------------------------------------------------------------------------
// 3.6.0 后台未分析元数据队列 / 纯音频内容查重 / 移动硬盘便携记录（.soundbin\catalog.sbcat）
// ---------------------------------------------------------------------------
ipcMain.handle('library:unanalyzed-paths', (_e, opts) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(opts?.limit) || 24));
    const paths = libDb.getUnanalyzedPaths(limit, { needSig: !!opts?.needSig });
    return { ok: true, paths };
  } catch (err) {
    return { ok: false, paths: [], error: String(err) };
  }
});

ipcMain.handle('dedupe:check-files', async (_e, payload) => {
  try {
    const paths = Array.isArray(payload?.paths) ? payload.paths.filter((p) => typeof p === 'string' && p) : [];
    if (!paths.length) return { ok: true, sigByPath: {}, matches: [] };
    // 3.6.2 空库/无历史指纹时，大批量首次导入直接跳过逐文件 15 次随机寻道，避免 5TB 机械硬盘卡死
    const hasLibSigs = libDb.hasAnyAudioSig();
    if (!hasLibSigs && payload?.skipIfEmptyLib !== false && paths.length > 200) {
      return { ok: true, sigByPath: {}, matches: [], skippedEmptyLib: true };
    }
    const sigByPath = Object.create(null);
    const metaByPath = Object.create(null);
    let cursor = 0;
    // 机械外接盘 8 并发随机寻道会严重磁头抖动，限制 4 并发更顺滑
    const CONC = isLowSpec() ? 2 : 4;
    const worker = async () => {
      while (cursor < paths.length) {
        const p = paths[cursor++];
        try {
          const st = await withTimeout(fsp.stat(p), 4000, null);
          if (!st || !st.isFile()) continue;
          const info = await withTimeout(audio.inspect(p), 5000, null);
          const sig = await withTimeout(audio.computeAudioSig(p, info, st), 5000, null);
          if (sig) {
            sigByPath[p] = sig;
            metaByPath[p] = {
              size: st.size,
              mtimeMs: st.mtimeMs,
              duration: (info && info.meta && info.meta.duration) || 0,
              sr: (info && info.meta && info.meta.sampleRate) || 0,
              ch: (info && info.meta && info.meta.channels) || 0,
              bits: (info && info.meta && info.meta.bitDepth) || 0
            };
          }
        } catch { /* ignore unreadable */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, paths.length) }, worker));

    const sigs = Object.values(sigByPath);
    const existingBySig = hasLibSigs ? libDb.findByAudioSigs(sigs) : Object.create(null);
    const batchFirstBySig = Object.create(null);
    const matches = [];
    for (const p of paths) {
      const sig = sigByPath[p];
      if (!sig) continue;
      const ex = existingBySig[sig];
      if (ex && ex.path.toLowerCase() !== p.toLowerCase()) {
        matches.push({ newPath: p, sig, newMeta: metaByPath[p] || null, existing: ex, source: 'library' });
        continue;
      }
      if (batchFirstBySig[sig] && batchFirstBySig[sig].path.toLowerCase() !== p.toLowerCase()) {
        matches.push({ newPath: p, sig, newMeta: metaByPath[p] || null, existing: batchFirstBySig[sig], source: 'batch' });
      } else if (!batchFirstBySig[sig]) {
        batchFirstBySig[sig] = {
          sig,
          path: p,
          name: path.basename(p),
          dir: path.dirname(p),
          categoryId: '',
          addedAt: Date.now(),
          ...(metaByPath[p] || {})
        };
      }
    }
    return { ok: true, sigByPath, matches };
  } catch (err) {
    return { ok: false, sigByPath: {}, matches: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('dedupe:backfill-sigs', async (_e, opts) => {
  try {
    if (isUserDiskBusy()) return { ok: true, updated: 0, checked: 0, deferred: true };
    const limit = Math.max(1, Math.min(200, Number(opts?.limit) || 40));
    const paths = libDb.getUnanalyzedPaths(limit, { needSig: true });
    if (!paths.length) return { ok: true, updated: 0, remaining: 0 };
    const pairs = [];
    let cursor = 0;
    const CONC = isLowSpec() ? 2 : 3;
    const worker = async () => {
      while (cursor < paths.length) {
        if (isUserDiskBusy()) return;
        const p = paths[cursor++];
        try {
          const sig = await withTimeout(audio.computeAudioSig(p), 5000, null);
          if (sig) pairs.push({ path: p, sig });
        } catch { /* ignore */ }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, paths.length) }, worker));
    const updated = libDb.updateAudioSigs(pairs);
    return { ok: true, updated, checked: paths.length };
  } catch (err) {
    return { ok: false, updated: 0, error: String(err?.message || err) };
  }
});

ipcMain.handle('dedupe:scan-library', (_e, opts) => {
  try {
    const limit = Math.max(1, Math.min(2000, Number(opts?.limit) || 500));
    const groups = libDb.findDuplicateAudioSigGroups(limit);
    return { ok: true, groups };
  } catch (err) {
    return { ok: false, groups: [], error: String(err?.message || err) };
  }
});

const CATALOG_DIR_NAME = '.soundbin';
const CATALOG_FILE_NAME = 'catalog.sbcat';
const CATALOG_META_NAME = 'catalog.meta.json';

function normalizeDriveRoot(rootStr) {
  let s = String(rootStr || '').trim().replace(/\//g, '\\');
  if (/^[A-Za-z]:$/.test(s)) s += '\\';
  if (s && !s.endsWith('\\')) s += '\\';
  return s;
}

async function readCatalogMetaQuick(rootDir) {
  const base = path.join(rootDir, CATALOG_DIR_NAME);
  const metaFile = path.join(base, CATALOG_META_NAME);
  const catFile = path.join(base, CATALOG_FILE_NAME);
  try {
    const st = await withTimeout(fsp.stat(catFile), 700, null);
    if (!st || !st.isFile() || st.size <= 0) return null;
    const rawMeta = await withTimeout(fsp.readFile(metaFile, 'utf8'), 700, null).catch(() => null);
    if (rawMeta) {
      const m = JSON.parse(rawMeta);
      return {
        root: normalizeDriveRoot(rootDir),
        catalogPath: catFile,
        fileBytes: st.size,
        itemCount: Number(m.itemCount) || 0,
        categoryCount: Number(m.categoryCount) || 0,
        createdAt: Number(m.createdAt) || Math.round(st.mtimeMs),
        deviceName: String(m.deviceName || ''),
        sourcePrefix: String(m.sourcePrefix || ''),
        appVersion: String(m.appVersion || ''),
        driveUid: String(m.driveUid || ''),
        revision: Number(m.revision) || 1,
        lineage: Array.isArray(m.lineage) ? m.lineage : []
      };
    }
    return {
      root: normalizeDriveRoot(rootDir),
      catalogPath: catFile,
      fileBytes: st.size,
      itemCount: 0,
      categoryCount: 0,
      createdAt: Math.round(st.mtimeMs),
      deviceName: '',
      sourcePrefix: '',
      appVersion: '',
      driveUid: '',
      revision: 1,
      lineage: []
    };
  } catch {
    return null;
  }
}

ipcMain.handle('catalog:drives', async () => {
  try {
    const drives = libDb.listDrivesSummary();
    const out = [];
    for (const d of drives) {
      const existing = await readCatalogMetaQuick(d.root);
      out.push({ ...d, existing });
    }
    return { ok: true, drives: out, deviceName: os.hostname() };
  } catch (err) {
    return { ok: false, drives: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('catalog:detect', async () => {
  try {
    let roots = [];
    if (process.platform === 'win32') {
      roots = 'DEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`);
    } else if (process.platform === 'darwin') {
      try {
        const ents = await fsp.readdir('/Volumes', { withFileTypes: true });
        roots = ents.filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => `/Volumes/${e.name}/`);
      } catch { roots = []; }
    }
    const results = await Promise.all(roots.map((r) => readCatalogMetaQuick(r)));
    const found = results.filter(Boolean).map((c) => ({
      ...c,
      localLoaded: !!(c.driveUid && libDb.hasLoadedDriveUid && libDb.hasLoadedDriveUid(c.driveUid, c.itemCount))
    }));
    return { ok: true, found, deviceName: os.hostname() };
  } catch (err) {
    return { ok: false, found: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('catalog:save', async (_e, payload) => {
  try {
    const drivePrefix = normalizeDriveRoot(payload?.drivePrefix);
    if (!drivePrefix) return { ok: false, error: 'bad-drive' };
    const isAuto = payload?.auto === true;
    const customDir = payload?.customDir ? String(payload.customDir).trim() : '';

    // 3.7.0 门禁 1：IS_ISOLATED_DATA_DIR 沙盒模式一律禁止自动写盘或触碰真实盘根 .soundbin
    if (IS_ISOLATED_DATA_DIR && (isAuto || !customDir)) {
      return { ok: false, error: 'sandbox-blocked', sandboxBlocked: true };
    }

    const targetRoot = customDir || drivePrefix;
    const includeHistory = payload?.includeHistory !== false;
    const dir = path.join(targetRoot, CATALOG_DIR_NAME);
    const catPath = path.join(dir, CATALOG_FILE_NAME);
    const prevMeta = await readCatalogMetaQuick(targetRoot).catch(() => null);
    const prevUid = (prevMeta && prevMeta.driveUid) ? prevMeta.driveUid : `sbdrv_${crypto.randomUUID()}`;
    const nextRev = prevMeta ? Math.max(1, (Number(prevMeta.revision) || 1) + 1) : 1;
    const prevLineage = prevMeta && Array.isArray(prevMeta.lineage) ? prevMeta.lineage : [];

    let cat = libDb.exportDriveCatalog(drivePrefix, {
      includeHistory,
      deviceName: os.hostname(),
      appVersion: app.getVersion(),
      driveUid: prevUid,
      revision: nextRev,
      lineage: prevLineage
    });
    if (!cat.itemCount) return { ok: false, error: 'no-items-on-drive' };

    // 3.7.0 门禁 2：写盘前校验磁盘既有档案条数；若旧档案大于当前导出条数且本机未完整合并载入该 driveUid，严禁覆写，改为按 rel 增量合并
    let mergedWithExisting = false;
    let prevCatOnDisk = null;
    const hasExistingFile = fs.existsSync(catPath);
    if (hasExistingFile) {
      let diskCount = prevMeta ? (Number(prevMeta.itemCount) || 0) : 0;
      const needInspectPrev = (diskCount === 0) || (diskCount > cat.itemCount);
      if (needInspectPrev) {
        try {
          const rawPrev = await fsp.readFile(catPath);
          const isGz = rawPrev.length >= 2 && rawPrev[0] === 0x1f && rawPrev[1] === 0x8b;
          prevCatOnDisk = JSON.parse((isGz ? zlib.gunzipSync(rawPrev) : rawPrev).toString('utf8'));
          if (prevCatOnDisk && Array.isArray(prevCatOnDisk.items)) {
            diskCount = Math.max(diskCount, prevCatOnDisk.items.length);
          }
        } catch {
          prevCatOnDisk = null;
        }
      }
      const locallyLoaded = !!(prevUid && libDb.hasLoadedDriveUid && libDb.hasLoadedDriveUid(prevUid, diskCount));
      if (diskCount > cat.itemCount && !locallyLoaded) {
        if (!prevCatOnDisk || !Array.isArray(prevCatOnDisk.items)) {
          return { ok: false, error: 'existing-catalog-larger-unreadable', prevItemCount: diskCount, currentCount: cat.itemCount };
        }
        cat = libDb.mergeCatalogDocs(prevCatOnDisk, cat);
        mergedWithExisting = true;
      }
    }

    await fsp.mkdir(dir, { recursive: true });
    const gz = zlib.gzipSync(Buffer.from(JSON.stringify(cat), 'utf8'), { level: 6 });
    const tmpPath = `${catPath}.tmp-${process.pid}-${Date.now()}`;
    await fsp.writeFile(tmpPath, gz);
    // 保留上一版备份 catalog.sbcat.bak，再原子替换
    if (hasExistingFile) {
      const bakPath = catPath + '.bak';
      await fsp.copyFile(catPath, bakPath).catch(() => {});
    }
    await fsp.rename(tmpPath, catPath);
    const metaObj = {
      format: cat.format,
      schemaVersion: cat.schemaVersion,
      driveUid: cat.driveUid,
      revision: cat.revision,
      lineage: cat.lineage,
      appVersion: cat.appVersion,
      createdAt: cat.createdAt,
      deviceName: cat.deviceName,
      sourcePrefix: cat.sourcePrefix,
      itemCount: cat.itemCount,
      categoryCount: cat.categoryCount
    };
    const metaPath = path.join(dir, CATALOG_META_NAME);
    await fsp.writeFile(metaPath, JSON.stringify(metaObj, null, 2), 'utf8');
    return {
      ok: true,
      catalogPath: catPath,
      fileBytes: gz.length,
      itemCount: cat.itemCount,
      categoryCount: cat.categoryCount,
      createdAt: cat.createdAt,
      deviceName: cat.deviceName,
      driveUid: cat.driveUid,
      revision: cat.revision,
      mergedWithExisting
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

async function verifyMountPrefixHasSamples(prefix, sampleRels) {
  if (!prefix || !sampleRels.length) return 0;
  let hits = 0;
  for (const rel of sampleRels) {
    const relWin = String(rel).replace(/\//g, '\\').replace(/^\\+/, '');
    const p = prefix + relWin;
    try {
      const st = await withTimeout(fsp.stat(p), 400, null);
      if (st && st.isFile()) hits++;
    } catch { /* ignore */ }
  }
  return hits;
}

ipcMain.handle('catalog:load', async (_e, payload) => {
  try {
    let catPath = String(payload?.catalogPath || '');
    let mountPrefix = normalizeDriveRoot(payload?.mountPrefix || '');
    if (!catPath && payload?.pickFile) {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: '选择 SoundBin 硬盘便携记录 (catalog.sbcat)',
        properties: ['openFile'],
        filters: [{ name: 'SoundBin Catalog', extensions: ['sbcat', 'json'] }]
      });
      if (picked.canceled || !picked.filePaths?.[0]) return { ok: false, canceled: true };
      catPath = picked.filePaths[0];
    }
    if (!catPath) return { ok: false, error: 'no-catalog-path' };
    if (!mountPrefix) {
      const parent = path.dirname(catPath);
      mountPrefix = normalizeDriveRoot(path.basename(parent) === CATALOG_DIR_NAME ? path.dirname(parent) : parent);
    }
    const raw = await fsp.readFile(catPath);
    const isGzip = raw.length >= 2 && raw[0] === 0x1f && raw[1] === 0x8b;
    const text = (isGzip ? zlib.gunzipSync(raw) : raw).toString('utf8');
    const cat = JSON.parse(text);

    // 3.6.2 若从桌面/其它位置手动选了 .sbcat，自动抽样 6 条反查真实挂载盘符，避免路径全漂移
    const sampleRels = [];
    if (Array.isArray(cat?.items) && cat.items.length) {
      const step = Math.max(1, Math.floor(cat.items.length / 6));
      for (let i = 0; i < cat.items.length && sampleRels.length < 6; i += step) {
        if (cat.items[i] && cat.items[i].rel) sampleRels.push(cat.items[i].rel);
      }
    }
    let verifiedSamples = await verifyMountPrefixHasSamples(mountPrefix, sampleRels);
    let autoDetectedMount = false;
    if (verifiedSamples === 0 && sampleRels.length > 0 && process.platform === 'win32') {
      const letters = 'DEFGHIJKLMNOPQRSTUVWXYZC'.split('').map((l) => `${l}:\\`);
      for (const drv of letters) {
        if (drv.toLowerCase() === mountPrefix.toLowerCase()) continue;
        const h = await verifyMountPrefixHasSamples(drv, sampleRels.slice(0, 3));
        if (h > 0) {
          mountPrefix = drv;
          verifiedSamples = h;
          autoDetectedMount = true;
          break;
        }
      }
    }

    const res = libDb.importDriveCatalog(cat, mountPrefix, {
      mode: payload?.mode || 'merge',
      includeHistory: !!payload?.includeHistory
    });
    if (res && res.ok) libraryLoadedCount = res.total;
    return {
      ...res,
      mountPrefix,
      verifiedSamples,
      sampleTotal: sampleRels.length,
      autoDetectedMount,
      sourceDevice: cat.deviceName || '',
      sourcePrefix: cat.sourcePrefix || ''
    };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// ---------- 2.2.0 目录伴生评分/备注清单 (.soundbin.meta.json，不改动原音频文件) ----------
const SIDECAR_FILE = '.soundbin.meta.json';

async function readSidecarFile(dirPath) {
  if (!dirPath) return null;
  const fp = path.join(dirPath, SIDECAR_FILE);
  try {
    const st = await fsp.stat(fp).catch(() => null);
    if (!st || !st.isFile() || st.size > 5 * 1024 * 1024) return null;
    const raw = await fsp.readFile(fp, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !parsed.items || typeof parsed.items !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeSidecarUpdates(dirPath, updates) {
  if (!dirPath || !updates || !updates.length) return { ok: false, reason: 'empty' };
  const fp = path.join(dirPath, SIDECAR_FILE);
  const existing = (await readSidecarFile(dirPath)) || { version: 1, generator: 'SoundBin', items: {} };
  const map = { ...(existing.items || {}) };
  for (const u of updates) {
    const name = String(u.name || '');
    if (!name) continue;
    const prev = (map[name] && typeof map[name] === 'object') ? map[name] : {};
    const rating = u.rating !== undefined
      ? Math.max(0, Math.min(5, Math.round(Number(u.rating) || 0)))
      : (Number(prev.rating) || 0);
    const notes = u.notes !== undefined ? String(u.notes || '').trim() : String(prev.notes || '');
    const nextEntry = { ...prev, rating, notes, updatedAt: Number(u.updatedAt) || Date.now() };
    for (const k of ['ucsCatId', 'category', 'subCategory', 'fxName', 'description', 'keywords', 'designer', 'library']) {
      if (u[k] !== undefined) {
        const v = String(u[k] || '').trim();
        if (v) nextEntry[k] = v;
        else delete nextEntry[k];
      }
    }
    if (u.syncPoint !== undefined) {
      if (u.syncPoint != null && Number.isFinite(Number(u.syncPoint)) && Number(u.syncPoint) >= 0) {
        nextEntry.syncPoint = Math.round(Number(u.syncPoint) * 10000) / 10000;
      } else {
        delete nextEntry.syncPoint;
      }
    }
    const hasExtra = ['ucsCatId', 'category', 'subCategory', 'fxName', 'description', 'keywords', 'designer', 'library', 'syncPoint']
      .some((k) => nextEntry[k] !== undefined && nextEntry[k] !== '');
    if (!rating && !notes && !hasExtra) {
      delete map[name];
    } else {
      map[name] = nextEntry;
    }
  }
  const keys = Object.keys(map);
  if (!keys.length) {
    await fsp.unlink(fp).catch(() => {});
    return { ok: true, removed: true, count: 0 };
  }
  const payload = JSON.stringify({ version: 1, generator: 'SoundBin', updatedAt: Date.now(), items: map }, null, 2);
  const tmp = fp + '.sb-tmp';
  await fsp.writeFile(tmp, payload, 'utf8');
  try {
    await fsp.rename(tmp, fp);
  } catch {
    await fsp.writeFile(fp, payload, 'utf8');
    await fsp.unlink(tmp).catch(() => {});
  }
  return { ok: true, count: keys.length, path: fp };
}

ipcMain.handle('sidecar:read-dirs', async (_e, dirs) => {
  try {
    const unique = [...new Set((Array.isArray(dirs) ? dirs : []).filter((d) => typeof d === 'string' && d))];
    const map = {};
    let filesRead = 0;
    for (const dir of unique) {
      const sc = await readSidecarFile(dir);
      if (!sc) continue;
      filesRead++;
      for (const [name, meta] of Object.entries(sc.items)) {
        if (!name || !meta || typeof meta !== 'object') continue;
        const fullPath = path.join(dir, name);
        map[fullPath] = {
          rating: Math.max(0, Math.min(5, Math.round(Number(meta.rating) || 0))),
          notes: typeof meta.notes === 'string' ? meta.notes : '',
          ucsCatId: typeof meta.ucsCatId === 'string' ? meta.ucsCatId : '',
          category: typeof meta.category === 'string' ? meta.category : '',
          subCategory: typeof meta.subCategory === 'string' ? meta.subCategory : '',
          fxName: typeof meta.fxName === 'string' ? meta.fxName : '',
          description: typeof meta.description === 'string' ? meta.description : '',
          keywords: typeof meta.keywords === 'string' ? meta.keywords : '',
          designer: typeof meta.designer === 'string' ? meta.designer : '',
          library: typeof meta.library === 'string' ? meta.library : '',
          syncPoint: (meta.syncPoint != null && Number.isFinite(Number(meta.syncPoint))) ? Number(meta.syncPoint) : null,
          updatedAt: Number(meta.updatedAt) || 0
        };
      }
    }
    return { ok: true, filesRead, map };
  } catch (err) {
    return { ok: false, error: String(err), map: {} };
  }
});

ipcMain.handle('sidecar:write', async (_e, payload) => {
  try {
    const filePath = payload && typeof payload.filePath === 'string' ? payload.filePath : '';
    if (!filePath) return { ok: false, error: 'missing-path' };
    return await writeSidecarUpdates(path.dirname(filePath), [{
      name: path.basename(filePath),
      rating: payload.rating,
      notes: payload.notes,
      ucsCatId: payload.ucsCatId,
      category: payload.category,
      subCategory: payload.subCategory,
      fxName: payload.fxName,
      description: payload.description,
      keywords: payload.keywords,
      designer: payload.designer,
      library: payload.library,
      syncPoint: payload.syncPoint,
      updatedAt: Date.now()
    }]);
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('sidecar:export-batch', async (_e, items) => {
  try {
    const byDir = new Map();
    for (const it of (Array.isArray(items) ? items : [])) {
      if (!it || typeof it.path !== 'string' || !it.path) continue;
      const d = path.dirname(it.path);
      if (!byDir.has(d)) byDir.set(d, []);
      byDir.get(d).push({ name: path.basename(it.path), rating: it.rating, notes: it.notes, updatedAt: Date.now() });
    }
    let dirs = 0, count = 0, failed = 0;
    for (const [dir, list] of byDir.entries()) {
      try {
        const r = await writeSidecarUpdates(dir, list);
        if (r && r.ok) { dirs++; count += list.length; }
        else failed++;
      } catch { failed++; }
    }
    return { ok: true, dirs, count, failed };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('db:export-json', async () => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: mTr('dlg.exportJson'),
    defaultPath: `SoundBin-backup-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: 'JSON', extensions: ['json'] }]
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };
  try { return libDb.exportJsonBackup(res.filePath); }
  catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('window:set-icon', (_e, opts) => applyWindowIcon(typeof opts === 'string' ? opts : opts?.skin));
ipcMain.handle('window:get-icon', () => ({ ok: true, skin: getIconSkin() }));

// ---------- 2.1.7 UCS v8.2.1 官方双语表 + 频谱相似检索 IPC ----------
ipcMain.handle('ucs:table', () => {
  try { return { ok: true, table: ucs.loadTable(userDataDir()) }; }
  catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('ucs:import-table', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: mTr('dlg.importUcs'),
    properties: ['openFile'],
    filters: [{ name: mTr('dlg.filterUcs'), extensions: ['csv', 'json'] }]
  });
  if (res.canceled || !res.filePaths?.[0]) return { ok: false, canceled: true };
  try { return ucs.importCustomTable(res.filePaths[0], userDataDir()); }
  catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('ucs:reset-table', () => {
  try { return ucs.resetCustomTable(userDataDir()); }
  catch (err) { return { ok: false, error: String(err) }; }
});

async function extractOneSpectral(filePath) {
  const existing = libDb.getSpectral(filePath);
  if (existing) return { ok: true, cached: true, ...existing, vec: Array.from(existing.vec) };
  const stat = await fsp.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile()) return { ok: false, reason: 'missing' };
  const info = await audio.inspect(filePath).catch(() => null);
  if (!info || !info.ok) return { ok: false, reason: 'unsupported' };
  if (info.kind !== 'pcm' || !info.pcm) return { ok: false, needBrowserDecode: true, kind: info.kind };
  const pcm = info.pcm;
  pcm.path = filePath;
  const r = await peaksInWorker(pcm, 'spectral').catch((err) => ({ ok: false, error: String(err) }));
  if (!r || !r.ok || !r.spectral || !r.spectral.vec) return { ok: false, reason: r?.error || 'worker-failed' };
  const sp = r.spectral;
  libDb.saveSpectralBatch([{
    path: filePath, mtime: stat.mtimeMs, duration: sp.duration,
    vec: sp.vec, centroid: sp.centroid, rolloff: sp.rolloff, flatness: sp.flatness, transient: sp.transient
  }]);
  const saved = libDb.getSpectral(filePath);
  return saved ? { ok: true, cached: false, ...saved, vec: Array.from(saved.vec) } : { ok: false, reason: 'save-failed' };
}

ipcMain.handle('spectral:extract', (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  return extractOneSpectral(filePath);
});
ipcMain.handle('spectral:get', (_e, filePath) => {
  try {
    const sp = libDb.getSpectral(filePath);
    return sp ? { ok: true, ...sp, vec: Array.from(sp.vec) } : { ok: false };
  } catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('spectral:put', (_e, payload) => {
  try {
    const rows = Array.isArray(payload?.rows) ? payload.rows : (payload?.path ? [payload] : []);
    const n = libDb.saveSpectralBatch(rows);
    return { ok: true, saved: n };
  } catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('spectral:stats', () => {
  try { return { ok: true, ...libDb.spectralStats() }; }
  catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('spectral:search', async (_e, opts) => {
  try {
    const filePath = String(opts?.path || '');
    if (!filePath) return { ok: false, error: 'missing-path', results: [] };
    let target = libDb.getSpectral(filePath);
    if (!target) {
      const ex = await extractOneSpectral(filePath);
      if (!ex.ok) return { ok: false, needBrowserDecode: !!ex.needBrowserDecode, reason: ex.reason || 'extract-failed', results: [] };
      target = libDb.getSpectral(filePath);
    }
    const results = libDb.searchSpectralSimilar(target, opts || {});
    const stats = libDb.spectralStats();
    return {
      ok: true,
      target: { path: target.path, duration: target.duration, centroid: target.centroid, flatness: target.flatness, transient: target.transient, bands: target.bands, tags: target.tags },
      results,
      stats
    };
  } catch (err) { return { ok: false, error: String(err), results: [] }; }
});
ipcMain.handle('spectral:search-blend', async (_e, opts) => {
  try {
    const pathA = String(opts?.pathA || '');
    const pathB = String(opts?.pathB || '');
    if (!pathA || !pathB) return { ok: false, error: 'missing-paths', results: [] };
    const ensureOne = async (p) => {
      let t = libDb.getSpectral(p);
      if (!t) {
        const ex = await extractOneSpectral(p);
        if (!ex.ok) return { err: { ok: false, needBrowserDecode: !!ex.needBrowserDecode, decodePath: p, reason: ex.reason || 'extract-failed', results: [] } };
        t = libDb.getSpectral(p);
      }
      return { t };
    };
    const a = await ensureOne(pathA);
    if (a.err) return a.err;
    const b = await ensureOne(pathB);
    if (b.err) return b.err;
    const blended = libDb.searchSpectralBlend(a.t, b.t, opts || {});
    const stats = libDb.spectralStats();
    const slim = (t) => ({ path: t.path, duration: t.duration, centroid: t.centroid, flatness: t.flatness, transient: t.transient, bands: t.bands, tags: t.tags });
    return {
      ok: true,
      targetA: slim(a.t),
      targetB: slim(b.t),
      blended: { bands: blended.bands, tags: blended.tags },
      results: blended.results,
      stats
    };
  } catch (err) { return { ok: false, error: String(err), results: [] }; }
});
ipcMain.handle('spectral:profile-match', (_e, opts) => {
  try { return { ok: true, map: libDb.matchSpectralProfile(opts?.profile, opts?.paths) }; }
  catch (err) { return { ok: false, map: {}, error: String(err) }; }
});

let spectralIndexJob = { active: false, canceled: false, seq: 0 };
ipcMain.handle('spectral:index-cancel', () => { spectralIndexJob.canceled = true; return { ok: true }; });
ipcMain.handle('spectral:index-start', async (_e, opts) => {
  const paths = Array.isArray(opts?.paths) ? opts.paths.filter((p) => typeof p === 'string' && p) : [];
  if (!paths.length) return { ok: true, queued: 0, ...libDb.spectralStats() };
  spectralIndexJob.canceled = true;
  const seq = ++spectralIndexJob.seq;
  const job = { active: true, canceled: false, seq };
  spectralIndexJob = job;

  const existing = libDb.getSpectralPathSet();
  const todo = paths.filter((p) => !existing.has(p));
  const total = todo.length;
  if (!total) return { ok: true, queued: 0, alreadyIndexed: paths.length, ...libDb.spectralStats() };

  const sendProg = (done, okCount, skipped, finished = false) => {
    try {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('spectral:progress', { seq, done, total, okCount, skipped, finished, ...libDb.spectralStats() });
      }
    } catch { /* ignore */ }
  };

  setImmediate(async () => {
    let cursor = 0, done = 0, okCount = 0, skipped = 0, lastEmit = 0;
    const pendingRows = [];
    const flushRows = () => {
      if (!pendingRows.length) return;
      try { libDb.saveSpectralBatch(pendingRows.splice(0, pendingRows.length)); } catch { /* ignore */ }
    };
    const low = isLowSpec();
    const CONC = low ? 1 : Math.min(2, Math.max(1, maxPeakWorkers() - 1));
    const worker = async () => {
      while (cursor < total && !job.canceled) {
        if (scanJobs.size > 0) { job.canceled = true; break; }
        // 3.6.0 交互绝对优先：用户滚屏、点播、算波形期间，后台声学学习立刻让出磁盘，零抢占！
        while ((isUserDiskBusy() || activeHighPeaks > 0) && !job.canceled && scanJobs.size === 0) {
          await new Promise((r) => setTimeout(r, 240));
        }
        if (job.canceled || scanJobs.size > 0) break;
        const fp = todo[cursor++];
        try {
          const stat = await withTimeout(fsp.stat(fp).catch(() => null), 4000, null);
          const info = stat && stat.isFile() ? await withTimeout(audio.inspect(fp).catch(() => null), 4500, null) : null;
          if (info && info.ok && info.kind === 'pcm' && info.pcm) {
            const pcm = info.pcm; pcm.path = fp;
            const r = await peaksInWorker(pcm, 'spectral').catch(() => null);
            if (r && r.ok && r.spectral && r.spectral.vec) {
              const sp = r.spectral;
              pendingRows.push({ path: fp, mtime: stat.mtimeMs, duration: sp.duration, vec: sp.vec, centroid: sp.centroid, rolloff: sp.rolloff, flatness: sp.flatness, transient: sp.transient });
              okCount++;
              if (pendingRows.length >= 40) flushRows();
            } else skipped++;
          } else skipped++;
        } catch { skipped++; }
        done++;
        const now = Date.now();
        if (now - lastEmit >= 160) { flushRows(); sendProg(done, okCount, skipped, false); lastEmit = now; }
        await new Promise((r) => setTimeout(r, low ? 45 : 24));
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONC, total) }, worker));
    flushRows();
    job.active = false;
    sendProg(done, okCount, skipped, true);
  });

  return { ok: true, seq, queued: total, alreadyIndexed: paths.length - total };
});

ipcMain.handle('basket:export', async (_e, payload) => {
  const entries = Array.isArray(payload?.entries) ? payload.entries : [];
  if (!entries.length) return mainErr('ERR_BASKET_EMPTY');
  let destRoot = payload?.destDir;
  if (!destRoot) {
    const pick = await dialog.showOpenDialog(mainWindow, {
      title: mTr('dlg.basketExport'),
      properties: ['openDirectory', 'createDirectory']
    });
    if (pick.canceled || !pick.filePaths?.[0]) return { ok: false, canceled: true };
    destRoot = pick.filePaths[0];
  }
  const bySubdir = !!payload?.byCategory;
  const manifest = [];
  let copied = 0, failed = 0;
  for (const ent of entries) {
    const src = String(ent.src || '');
    const rawName = String(ent.targetName || path.basename(src)).replace(/[\\/:*?"<>|]/g, '_').trim();
    if (!src || !rawName) { failed++; continue; }
    const sub = bySubdir && ent.catFolder ? String(ent.catFolder).replace(/[\\/:*?"<>|]/g, '_') : '';
    const outDir = sub ? path.join(destRoot, sub) : destRoot;
    try {
      await fsp.mkdir(outDir, { recursive: true });
      const ext = path.extname(rawName) || path.extname(src);
      const stem = rawName.slice(0, rawName.length - ext.length);
      let dest = path.join(outDir, stem + ext);
      let idx = 1;
      while (fs.existsSync(dest)) {
        dest = path.join(outDir, `${stem}_${String(idx++).padStart(2, '0')}${ext}`);
      }
      const copySrc = (ent.convertedSrc && fs.existsSync(ent.convertedSrc)) ? ent.convertedSrc : src;
      await fsp.copyFile(copySrc, dest);
      copied++;
      manifest.push({ status: 'ok', src, dest, originalName: path.basename(src), exportedName: path.basename(dest), catId: ent.catId || '', notes: ent.notes || '' });
    } catch (err) {
      failed++;
      manifest.push({ status: 'error', src, dest: '', originalName: path.basename(src), error: String(err?.message || err) });
    }
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const csvPath = path.join(destRoot, `SoundBin-Handoff-${stamp}.csv`);
  const esc = (s) => `"${String(s ?? '').replace(/"/g, '""')}"`;
  const csvRows = ['status,originalName,exportedName,catId,notes,src,dest,error',
    ...manifest.map((m) => [m.status, m.originalName, m.exportedName, m.catId, m.notes, m.src, m.dest, m.error || ''].map(esc).join(','))];
  try { await fsp.writeFile(csvPath, '\uFEFF' + csvRows.join('\r\n'), 'utf8'); } catch { /* ignore */ }
  return { ok: true, destDir: destRoot, copied, failed, manifestPath: csvPath, manifest };
});

ipcMain.handle('dialog:pick-files', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: mTr('dlg.pickFiles'),
    properties: ['openFile', 'multiSelections'],
    filters: [
      { name: mTr('dlg.filterAudio'), extensions: ['wav', 'wave', 'bwf', 'rf64', 'aif', 'aiff', 'aifc', 'mp3', 'flac', 'ogg', 'oga', 'opus', 'm4a', 'aac', 'caf'] },
      { name: mTr('dlg.filterAll'), extensions: ['*'] }
    ]
  });
  if (res.canceled) return [];
  return res.filePaths;
});

ipcMain.handle('dialog:pick-folder', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: mTr('dlg.pickFolder'),
    properties: ['openDirectory', 'multiSelections']
  });
  if (res.canceled) return [];
  return res.filePaths;
});

ipcMain.handle('library:scan', async (_e, targets) => {
  const out = [];
  if (!Array.isArray(targets)) return out;
  for (const t of targets) {
    if (typeof t !== 'string' || !t) continue;
    await scanOne(t, out, 0);
  }
  return out;
});

// 2.1.4 背压流式大库扫描：受控 stat 并发(6) + 目录心跳(120ms) + 渲染层 ACK 背压，
// 整盘扫描 E:\ 永不打满 libuv 线程池、永不积压 IPC 队列、不抢占音频试听与波形 I/O
const scanJobs = new Map();
const scanBatchAcks = new Map();

ipcMain.on('import:batch-ack', (_e, jobId) => {
  const key = String(jobId || '');
  const fn = scanBatchAcks.get(key);
  if (fn) {
    scanBatchAcks.delete(key);
    fn();
  }
});

ipcMain.handle('import:session-get', async () => {
  try {
    const raw = await fsp.readFile(importSessionPath(), 'utf8');
    const data = JSON.parse(raw);
    if (!data || !Array.isArray(data.targets) || !data.targets.length) return { ok: true, session: null };
    return { ok: true, session: data };
  } catch {
    return { ok: true, session: null };
  }
});

ipcMain.handle('import:session-save', async (_e, session) => {
  try {
    if (!session || !Array.isArray(session.targets) || !session.targets.length) return { ok: false };
    const fp = importSessionPath();
    const tmp = fp + '.tmp';
    await fsp.mkdir(path.dirname(fp), { recursive: true });
    await fsp.writeFile(tmp, JSON.stringify({ ...session, updatedAt: Date.now() }), 'utf8');
    await fsp.rename(tmp, fp);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle('import:session-clear', async () => {
  try { await fsp.unlink(importSessionPath()); } catch { /* ignore */ }
  return { ok: true };
});

ipcMain.handle('import:scan-pause', (_e, payload) => {
  const key = String(payload?.jobId || '');
  const paused = !!payload?.paused;
  const j = scanJobs.get(key);
  if (j) {
    j.paused = paused;
    if (!paused && typeof j.resumeWait === 'function') {
      const fn = j.resumeWait;
      j.resumeWait = null;
      fn();
    }
  }
  return { ok: true };
});

ipcMain.handle('import:scan-cancel', (_e, jobId) => {
  const key = String(jobId || '');
  const j = scanJobs.get(key);
  if (j) {
    j.canceled = true;
    j.paused = false;
    if (typeof j.resumeWait === 'function') {
      const fn = j.resumeWait;
      j.resumeWait = null;
      fn();
    }
  }
  const fn = scanBatchAcks.get(key);
  if (fn) { scanBatchAcks.delete(key); fn(); }
  return { ok: true };
});

ipcMain.handle('import:scan-start', async (_e, payload) => {
  if (spectralIndexJob.active) spectralIndexJob.canceled = true;
  const jobId = String(payload?.jobId || ('imp-' + Date.now()));
  const targets = Array.isArray(payload?.targets) ? payload.targets : [];
  const job = { canceled: false, paused: false, resumeWait: null, found: 0, dirs: 0, errors: [], lastPing: 0, lastFlush: Date.now() };
  scanJobs.set(jobId, job);
  const batch = [];
  const yieldLoop = () => new Promise((r) => setImmediate(r));
  const waitIfPaused = async () => {
    while (job.paused && !job.canceled && mainWindow && !mainWindow.isDestroyed()) {
      await new Promise((r) => { job.resumeWait = r; });
    }
  };

  const sendProgress = (curDir, force = false) => {
    const now = Date.now();
    if (!force && now - job.lastPing < 120) return;
    job.lastPing = now;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      mainWindow.webContents.send('import:scan-progress', {
        jobId, found: job.found, dirs: job.dirs, currentDir: curDir || '', errorCount: job.errors.length
      });
    } catch { /* ignore */ }
  };

  const flushAndWait = async () => {
    await waitIfPaused();
    if (!batch.length || !mainWindow || mainWindow.isDestroyed() || job.canceled) return;
    const chunk = batch.splice(0, batch.length);
    job.lastFlush = Date.now();
    // 3.3.1 严格背压：等待渲染层完成本批落盘（含 5 万条自动切换 SQLite 分页全量落盘）后再发下一批，
    // 彻底杜绝 2.5s 误超时导致的批次洪泛与丢数据；窗口销毁/取消会立即唤醒退出。
    const ackP = new Promise((resolve) => {
      const timer = setTimeout(() => { scanBatchAcks.delete(jobId); resolve(); }, 120000);
      scanBatchAcks.set(jobId, () => { clearTimeout(timer); resolve(); });
    });
    try {
      mainWindow.webContents.send('import:scan-batch', {
        jobId, files: chunk, found: job.found, dirs: job.dirs, errorCount: job.errors.length
      });
    } catch {
      const fn = scanBatchAcks.get(jobId);
      if (fn) { scanBatchAcks.delete(jobId); fn(); }
      return;
    }
    await ackP;
    await waitIfPaused();
    await yieldLoop();
  };

  const walk = async (target, depth) => {
    await waitIfPaused();
    if (job.canceled || depth > 18) return;
    let st;
    try {
      st = await withTimeout(fsp.stat(target), 6000, null);
      if (!st) throw new Error('timeout');
    } catch (err) {
      if (job.errors.length < 200) job.errors.push({ path: target, error: String(err?.message || err) });
      return;
    }
    if (st.isFile()) {
      if (AUDIO_EXT_SET.has(path.extname(target).toLowerCase())) {
        batch.push({ path: target, name: path.basename(target), size: st.size, mtimeMs: st.mtimeMs });
        job.found++;
        if (batch.length >= 250 || (Date.now() - job.lastFlush) >= 220) await flushAndWait();
      }
      return;
    }
    if (!st.isDirectory()) return;
    job.dirs++;
    sendProgress(path.basename(target) || target, job.dirs <= 2);
    let entries;
    try {
      entries = await withTimeout(fsp.readdir(target, { withFileTypes: true }), 6000, null);
      if (!entries) throw new Error('timeout');
    } catch (err) {
      if (job.errors.length < 200) job.errors.push({ path: target, error: String(err?.message || err) });
      return;
    }
    const subdirs = [];
    const files = [];
    for (const ent of entries) {
      if (ent.name.startsWith('.') || ent.name.startsWith('$')) continue;
      const full = path.join(target, ent.name);
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name.toLowerCase())) subdirs.push(full);
      } else if (ent.isFile() && AUDIO_EXT_SET.has(path.extname(ent.name).toLowerCase())) {
        files.push({ full, name: ent.name });
      }
    }
    // 2.1.6/3.3.1 极速扫描：首批 80 条秒出首屏，后续每批 1500 条严格背压串行落盘
    for (let i = 0; i < files.length; i++) {
      if (job.canceled) break;
      const { full, name } = files[i];
      batch.push({ path: full, name, size: 0, mtimeMs: 0 });
      job.found++;
      const batchLimit = job.found <= 100 ? 80 : 1500;
      if (batch.length >= batchLimit || (batch.length >= 60 && (Date.now() - job.lastFlush) >= 180)) {
        await flushAndWait();
      }
    }
    if ((job.dirs & 15) === 0) await yieldLoop();
    for (const d of subdirs) {
      if (job.canceled) break;
      await walk(d, depth + 1);
    }
  };

  (async () => {
    sendProgress(targets[0] || '', true);
    for (const t of targets) {
      if (job.canceled) break;
      if (typeof t === 'string' && t) await walk(t, 0);
    }
    await flushAndWait();
    scanJobs.delete(jobId);
    scanBatchAcks.delete(jobId);
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.send('import:scan-done', {
          jobId, found: job.found, dirs: job.dirs, errors: job.errors, canceled: job.canceled
        });
      } catch { /* ignore */ }
    }
  })();
  return { ok: true, jobId };
});

/**
 * 文件夹拖到分类上时用：把目录扫成分类树（主文件夹 → 子文件夹 → …），
 * 只保留里面有音频的分支。图片/封面不进来，但会报数量。
 */
ipcMain.handle('library:scan-tree', async (_e, targets) => {
  const out = [];
  if (!Array.isArray(targets)) return out;
  for (const t of targets) {
    if (typeof t !== 'string' || !t) continue;
    try {
      const st = await fsp.stat(t);
      if (!st.isDirectory()) continue;
    } catch {
      continue;
    }
    const node = await scanTreeDir(t, 0);
    if (node) out.push(node);
  }
  return out;
});

/**
 * What a drop actually carried: a folder the user can name a library after, or
 * just files. The renderer cannot tell from a `File` object alone.
 */
ipcMain.handle('drag:inspect', async (_e, paths) => {
  const out = [];
  if (!Array.isArray(paths)) return out;
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    try {
      const st = await fsp.stat(p);
      out.push({ path: p, isDir: st.isDirectory(), name: path.basename(p) });
    } catch {
      out.push({ path: p, isDir: false, name: path.basename(p) });
    }
  }
  return out;
});

ipcMain.handle('audio:inspect', (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  return analyze(filePath);
});

// 只要元数据（时长/采样率/声道/位深/标签）：导入时批量调用，单个几毫秒。
// 波形峰值不在这里算——那是按需的（audio:peaks）。
ipcMain.handle('audio:probe', (_e, payload) => {
  const filePath = typeof payload === 'string' ? payload : (payload && payload.path);
  const priority = !!(payload && typeof payload === 'object' && payload.priority);
  const withSig = !!(payload && typeof payload === 'object' && payload.withSig);
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  if (priority) markUserDiskActivity(1200);
  return analyze(filePath, { peaks: false, priority, withSig, tagBytes: 256 * 1024 });
});

// 2.1.6 / 3.6.0 批量并发元数据探测：支持 fast 视口模式（跳过 3 次随机寻道 audioSig，提速 4×）
ipcMain.handle('audio:probe-batch', async (_e, payload) => {
  const isObj = payload && typeof payload === 'object' && !Array.isArray(payload);
  const paths = isObj ? payload.paths : payload;
  const fast = !!(isObj && payload.fast);
  const withSig = isObj ? !!payload.withSig : false;
  if (!Array.isArray(paths) || !paths.length) return [];
  if (fast) markUserDiskActivity(1200);
  const results = new Array(paths.length);
  let cursor = 0;
  const CONC = isLowSpec() ? 4 : (fast ? 6 : 8);
  const worker = async () => {
    while (cursor < paths.length) {
      const i = cursor++;
      const p = paths[i];
      if (typeof p !== 'string' || !p) { results[i] = { ok: false, reason: 'bad-path', path: p }; continue; }
      try {
        results[i] = await analyze(p, { peaks: false, priority: fast, withSig, tagBytes: 256 * 1024 });
      } catch (err) {
        results[i] = { ok: false, reason: String(err?.message || err), path: p };
      }
      if (isLowSpec()) await new Promise((r) => setImmediate(r));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, paths.length) }, worker));
  return results;
});

// 波形峰值：命中内存/磁盘缓存就秒返，没有才把负载读一遍（同路径并发去重，在工作线程里算）。
ipcMain.handle('audio:peaks', (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  markUserDiskActivity(2500);
  const existing = peakAnalyzeInflight.get(filePath);
  if (existing) return existing;
  const p = analyze(filePath, { peaks: true }).finally(() => {
    if (peakAnalyzeInflight.get(filePath) === p) peakAnalyzeInflight.delete(filePath);
  });
  peakAnalyzeInflight.set(filePath, p);
  return p;
});

// 3.6.1 AI 检索结果静默低优预热波形缓存（遇用户点击/播放立刻让路，绝不抢磁盘）
ipcMain.handle('audio:peaks-warm', (_e, payload) => {
  const paths = Array.isArray(payload) ? payload : (Array.isArray(payload?.paths) ? payload.paths : []);
  const maxFiles = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload.maxFiles : 12;
  const maxBytes = (payload && typeof payload === 'object' && !Array.isArray(payload)) ? payload.maxBytes : (96 << 20);
  void warmPeakCacheBatch(paths, { maxFiles, maxBytes }).catch(() => {});
  return { ok: true, queued: Math.min(paths.length, Math.min(20, Math.max(1, Number(maxFiles) || 12))) };
});

// 2.8.0 非 PCM（MP3/FLAC/OGG/M4A）首次浏览器解码后回写波形峰值到磁盘缓存
ipcMain.handle('audio:peaks-put', async (_e, payload) => {
  try {
    const filePath = payload && payload.path;
    const peaks = payload && payload.peaks;
    if (typeof filePath !== 'string' || !filePath || !peaks || !peaks.data) return { ok: false };
    const stat = await fsp.stat(filePath);
    if (!stat.isFile()) return { ok: false };
    const key = audio.cacheKey(filePath, stat.size, stat.mtimeMs);
    const data = peaks.data instanceof Int16Array ? peaks.data
      : ArrayBuffer.isView(peaks.data) ? new Int16Array(peaks.data.buffer, peaks.data.byteOffset, Math.floor(peaks.data.byteLength / 2))
      : null;
    if (!data || !data.length) return { ok: false };
    await savePeakCache(key, {
      binsPerSecond: Number(peaks.binsPerSecond) || 320,
      channels: Number(peaks.channels) || 1,
      bins: Number(peaks.bins) || 1,
      zcr: peaks.zcr || null,
      layout: peaks.layout || null,
      data
    });
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

// 响度（EBU R128 近似）/ 峰值 / 频谱图：都在工作线程里算，不依赖 ffmpeg。
ipcMain.handle('audio:deep', async (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  const info = await audio.inspect(filePath).catch(() => null);
  if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) {
    return { ok: false, reason: (info && info.kind) || 'not-pcm' };
  }
  const pcm = info.pcm;
  pcm.path = filePath;
  const r = await peaksInWorker(pcm, 'deep').catch((err) => ({ ok: false, error: String(err) }));
  if (!r || !r.ok || !r.deep) return { ok: false, reason: (r && r.error) || 'worker-failed' };
  return { ok: true, ...r.deep };
});

// 批量判断路径是否还在（找回丢失素材用）：先按卷在线性快速裁剪，再以机械盘友好并发 + 超时探测，防止打爆磁头队列。
ipcMain.handle('fs:exists', async (_e, paths) => {
  const list = Array.isArray(paths) ? paths : [];
  const out = new Array(list.length).fill(false);
  const aliveRoot = new Map();
  const rootOf = (p) => {
    const m = /^([A-Za-z]:\\)/.exec(String(p || ''));
    return m ? m[1].toUpperCase() : '';
  };
  const uniqRoots = [...new Set(list.map(rootOf).filter(Boolean))];
  await Promise.all(uniqRoots.map(async (r) => {
    aliveRoot.set(r, await volumeAlive(r));
  }));
  let at = 0;
  const CONC = isLowSpec() ? 4 : 8;
  const run = async () => {
    for (;;) {
      const i = at++;
      if (i >= list.length) return;
      const p = list[i];
      if (typeof p !== 'string' || !p) continue;
      const r = rootOf(p);
      if (r && aliveRoot.get(r) === false) { out[i] = false; continue; }
      try {
        const st = await withTimeout(fsp.stat(p), 2500, null);
        out[i] = !!(st && st.isFile());
      } catch {
        out[i] = false;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONC, list.length || 1) }, run));
  return out;
});

// 把 UCS / 标签字段写回 WAV 的 RIFF LIST-INFO（磁盘文件本身被改写）。
ipcMain.handle('audio:write-info', async (_e, payload) => {
  const { path: filePath, fields } = payload || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  if (!fields || typeof fields !== 'object') return { ok: false, reason: 'no-fields' };
  try {
    return await audio.writeWavInfo(filePath, fields);
  } catch (err) {
    return { ok: false, reason: 'error', error: String((err && err.message) || err) };
  }
});

// ---------------------------------------------------------------------------
// 3.7.0 Phase 3: WAV Cue/Regions 解析、彩色频谱热力图、工业级 BWF/iXML 分级写回与虚拟拆条 Subclips
// ---------------------------------------------------------------------------
ipcMain.handle('audio:cues', async (_e, payload) => {
  const filePath = typeof payload === 'string' ? payload : (payload && payload.path);
  const srHint = (payload && typeof payload === 'object') ? (Number(payload.sampleRate) || 0) : 0;
  if (typeof filePath !== 'string' || !filePath) return { ok: false, cues: [] };
  return await audio.readWavCues(filePath, srHint);
});

ipcMain.handle('audio:spectrogram', async (_e, payload) => {
  const filePath = typeof payload === 'string' ? payload : (payload && payload.path);
  const specOpts = (payload && typeof payload === 'object') ? (payload.opts || payload) : {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  markUserDiskActivity(1800);
  const info = await audio.inspect(filePath).catch(() => null);
  if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) {
    return { ok: false, reason: (info && info.kind) || 'not-pcm' };
  }
  const pcm = info.pcm;
  pcm.path = filePath;
  const r = await peaksInWorker(pcm, 'spectrogram', 'high', {
    specOpts: {
      cols: Number(specOpts.cols) || 640,
      rows: Number(specOpts.rows) || 160,
      startSec: Number(specOpts.startSec) || 0,
      endSec: Number(specOpts.endSec) || 0
    }
  }).catch((err) => ({ ok: false, error: String(err) }));
  if (!r || !r.ok || !r.spectrogram) {
    return { ok: false, reason: (r && (r.reason || r.error)) || 'worker-failed' };
  }
  return r.spectrogram;
});

ipcMain.handle('audio:write-bwf-ixml', async (_e, payload) => {
  const { path: filePath, meta, confirmWriteOriginal, writeSidecar } = payload || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  const m = (meta && typeof meta === 'object') ? meta : {};
  let sidecarRes = null;
  if (writeSidecar !== false) {
    try {
      sidecarRes = await writeSidecarUpdates(path.dirname(filePath), [{
        name: path.basename(filePath),
        rating: m.rating,
        notes: m.notes !== undefined ? m.notes : m.description,
        ucsCatId: m.ucs?.catId || m.ucsCatId,
        category: m.ucs?.category || m.category,
        subCategory: m.ucs?.subCategory || m.subCategory,
        fxName: m.ucs?.fxName || m.fxName || m.title,
        description: m.description,
        keywords: m.keywords,
        designer: m.designer || m.originator,
        library: m.library,
        syncPoint: m.syncPointSec !== undefined ? m.syncPointSec : m.syncPoint,
        updatedAt: Date.now()
      }]);
    } catch (err) {
      sidecarRes = { ok: false, error: String(err) };
    }
  }
  if (!confirmWriteOriginal) {
    return {
      ok: true,
      mode: 'sidecar-only',
      wroteWav: false,
      sidecarPath: sidecarRes?.path || '',
      sidecarOk: !!(sidecarRes && sidecarRes.ok)
    };
  }
  try {
    const wavRes = await audio.writeWavBwfIxml(filePath, m, {
      confirmWriteOriginal: true,
      keepBackup: true
    });
    return {
      ...wavRes,
      mode: 'wav+sidecar',
      wroteWav: !!wavRes.ok,
      sidecarPath: sidecarRes?.path || '',
      sidecarOk: !!(sidecarRes && sidecarRes.ok)
    };
  } catch (err) {
    return { ok: false, reason: 'error', error: String(err?.message || err) };
  }
});

ipcMain.handle('subclips:counts', () => {
  try { return { ok: true, counts: libDb.getSubclipCounts() }; }
  catch (err) { return { ok: false, counts: {}, error: String(err) }; }
});

ipcMain.handle('subclips:list', (_e, payload) => {
  try {
    const paths = Array.isArray(payload) ? payload : (payload?.paths || [payload?.path].filter(Boolean));
    return { ok: true, byParent: libDb.getSubclipsForParents(paths) };
  } catch (err) {
    return { ok: false, byParent: {}, error: String(err) };
  }
});

ipcMain.handle('subclips:detect', async (_e, payload) => {
  try {
    const filePath = payload && payload.path;
    if (typeof filePath !== 'string' || !filePath) return { ok: false, error: 'bad-path' };
    const subclipOpts = (payload && payload.opts) || {};
    const save = !(payload && payload.save === false);
    let peaks = payload && payload.peaks;
    let duration = Number(payload && payload.duration) || 0;

    if (!peaks || !peaks.data) {
      const stat = await fsp.stat(filePath).catch(() => null);
      if (stat && stat.isFile()) {
        const key = audio.cacheKey(filePath, stat.size, stat.mtimeMs);
        peaks = await loadPeakCache(key);
      }
    }
    let workerRes = null;
    if (peaks && peaks.data) {
      const data = peaks.data instanceof Int16Array
        ? peaks.data
        : (ArrayBuffer.isView(peaks.data)
          ? new Int16Array(peaks.data.buffer, peaks.data.byteOffset, Math.floor(peaks.data.byteLength / 2))
          : Int16Array.from(peaks.data));
      workerRes = await peaksInWorker(null, 'subclips', 'high', {
        peaks: { binsPerSecond: peaks.binsPerSecond || 320, channels: peaks.channels || 1, bins: peaks.bins || Math.floor(data.length / 2), data },
        duration,
        subclipOpts
      });
    } else {
      const info = await audio.inspect(filePath).catch(() => null);
      if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) {
        return { ok: false, reason: 'need-peaks', error: '请先加载波形峰值再执行自动拆条' };
      }
      const pcm = info.pcm;
      pcm.path = filePath;
      if (!duration && info.meta?.duration > 0) duration = info.meta.duration;
      workerRes = await peaksInWorker(pcm, 'subclips', 'high', { duration, subclipOpts });
    }
    if (!workerRes || !workerRes.ok) {
      return { ok: false, error: workerRes?.error || '自动拆条失败' };
    }
    let subclips = workerRes.subclips || [];
    if (save) {
      subclips = libDb.replaceSubclips(filePath, subclips, 'auto');
    }
    return { ok: true, subclips, params: workerRes.params };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('subclips:from-cues', async (_e, payload) => {
  try {
    const filePath = payload && payload.path;
    if (typeof filePath !== 'string' || !filePath) return { ok: false, error: 'bad-path' };
    let cues = Array.isArray(payload?.cues) ? payload.cues : null;
    let totalDur = Number(payload?.duration) || 0;
    if (!cues || !cues.length) {
      const cueRes = await audio.readWavCues(filePath, Number(payload?.sampleRate) || 0);
      cues = cueRes.cues || [];
    }
    if (!totalDur) {
      const info = await audio.inspect(filePath).catch(() => null);
      totalDur = Number(info?.meta?.duration) || 0;
    }
    if (!cues.length) return { ok: false, error: '该 WAV 文件未包含内嵌 Cue / Region 标记' };
    const sorted = [...cues].sort((a, b) => a.startSec - b.startSec);
    const segs = [];
    for (let i = 0; i < sorted.length; i++) {
      const c = sorted[i];
      const startSec = Math.max(0, Number(c.startSec) || 0);
      let endSec = (c.isRegion && Number(c.endSec) > startSec + 0.005)
        ? Number(c.endSec)
        : (i + 1 < sorted.length ? Number(sorted[i + 1].startSec) : totalDur);
      if (totalDur > 0 && endSec > totalDur) endSec = totalDur;
      if (endSec > startSec + 0.01) {
        segs.push({
          startSec,
          endSec,
          label: String(c.label || `#${String(segs.length + 1).padStart(2, '0')}`),
          notes: String(c.note || ''),
          source: 'cue'
        });
      }
    }
    if (!segs.length) return { ok: false, error: '内嵌 Cue 区间长度不足以生成子片段' };
    const saved = payload?.save === false ? segs : libDb.replaceSubclips(filePath, segs, 'cue');
    return { ok: true, subclips: saved };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('subclips:save', (_e, payload) => {
  try {
    const saved = libDb.replaceSubclips(payload?.parentPath, payload?.subclips || [], payload?.source || 'manual');
    return { ok: true, subclips: saved };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('subclips:update', (_e, payload) => {
  try {
    const updated = libDb.updateSubclipMeta(payload?.parentPath, payload?.subIndex, payload?.patch || {});
    return { ok: !!updated, subclip: updated };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('subclips:delete', (_e, payload) => {
  try {
    const removed = libDb.deleteSubclips(payload?.parentPath, payload?.subIndices || null);
    return { ok: true, removed };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('subclips:export-batch', async (_e, payload) => {
  try {
    const parentPath = payload && payload.parentPath;
    if (typeof parentPath !== 'string' || !parentPath) return { ok: false, error: 'bad-path' };
    let list = Array.isArray(payload?.subclips) && payload.subclips.length
      ? payload.subclips
      : (libDb.getSubclipsForParents([parentPath])[parentPath] || []);
    if (!list.length) return { ok: false, error: '没有可导出的子片段' };

    let destDir = typeof payload?.destDir === 'string' && payload.destDir ? payload.destDir : '';
    if (!destDir && payload?.chooseDir) {
      const picked = await dialog.showOpenDialog(mainWindow, {
        title: '选择子片段批量导出目录',
        defaultPath: path.dirname(parentPath),
        properties: ['openDirectory', 'createDirectory']
      });
      if (picked.canceled || !picked.filePaths || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      destDir = picked.filePaths[0];
    }
    const parentStem = path.basename(parentPath, path.extname(parentPath));
    if (!destDir) {
      destDir = path.join(path.dirname(parentPath), `${parentStem}_Subclips`);
    }
    await fsp.mkdir(destDir, { recursive: true });

    const info = await audio.inspect(parentPath).catch(() => null);
    if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) {
      return { ok: false, reason: 'not-pcm', needRendererDecode: true, destDir };
    }
    const pcm = info.pcm;
    pcm.path = parentPath;

    const padDigits = Math.max(2, String(list.length).length);
    const exported = [];
    let failed = 0;
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      const idxNum = Number(s.subIndex) || (i + 1);
      const numTag = String(idxNum).padStart(padDigits, '0');
      const customLbl = (s.label && !/^#\d+$/.test(String(s.label).trim()))
        ? '_' + String(s.label).trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_').replace(/\s+/g, '_').slice(0, 40)
        : '';
      let outFile = path.join(destDir, `${parentStem}_${numTag}${customLbl}.wav`);
      if (path.resolve(outFile).toLowerCase() === path.resolve(parentPath).toLowerCase()) {
        outFile = path.join(destDir, `${parentStem}_sub_${numTag}.wav`);
      }
      const r = await audio.writeWavRegion(pcm, s.startSec, s.endSec, outFile).catch(() => null);
      if (r && r.path) {
        exported.push(r.path);
        noteDerived(r.path, 'subclip', parentPath, { subIndex: idxNum, start: s.startSec, end: s.endSec, label: s.label || '' });
      } else {
        failed++;
      }
    }
    return { ok: exported.length > 0, count: exported.length, failed, destDir, files: exported };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// 批量复制到工程目录：不移动原文件，重名自动加 (2)(3)。
ipcMain.handle('files:copy', async (_e, payload) => {
  const { paths, dest } = payload || {};
  if (!Array.isArray(paths) || !dest) return { ok: false, reason: 'bad-args' };
  try {
    const st = await fsp.stat(dest);
    if (!st.isDirectory()) return { ok: false, reason: 'not-a-dir' };
  } catch {
    // 目标目录不存在就建（用户可能选到一个还没建的工程子目录）
    try {
      await fsp.mkdir(dest, { recursive: true });
    } catch {
      return { ok: false, reason: 'no-dest' };
    }
  }
  const done = [];
  const failed = [];
  for (const src of paths) {
    if (typeof src !== 'string' || !src) continue;
    try {
      const base = path.basename(src);
      const ext = path.extname(base);
      const stem = base.slice(0, base.length - ext.length);
      let target = path.join(dest, base);
      let i = 2;
      // 已存在就换名，不覆盖别人的素材
      while (true) {
        try {
          const s = await fsp.stat(target);
          if (!s) break;
          target = path.join(dest, `${stem} (${i++})${ext}`);
        } catch {
          break;
        }
      }
      await fsp.copyFile(src, target);
      done.push({ from: src, to: target });
    } catch (err) {
      failed.push({ path: src, reason: String((err && err.message) || err) });
    }
  }
  return { ok: true, copied: done.length, failed: failed.length, dest, done, errors: failed };
});

// 批量改名：默认任何一条目标已存在就整批不干；当 payload.autoSuffix 为真或字符串（如 "副本"）时自动追加后缀避重。
ipcMain.handle('files:rename', async (_e, payload) => {
  const items = (payload && payload.items) || [];
  if (!Array.isArray(items) || !items.length) return { ok: false, reason: 'no-items' };
  const autoSuffixRaw = payload && payload.autoSuffix;
  const langSuffix = (() => {
    const l = String(getLang() || 'en-US').toLowerCase();
    if (l.startsWith('zh')) return '副本';
    if (l.startsWith('ja')) return 'コピー';
    if (l.startsWith('ko')) return '사본';
    return 'Copy';
  })();
  const suffixWord = typeof autoSuffixRaw === 'string' && autoSuffixRaw.trim()
    ? autoSuffixRaw.trim()
    : (autoSuffixRaw ? langSuffix : '');

  const planned = [];
  const usedTargets = new Set();
  const conflicts = [];
  for (const it of items) {
    if (!it || !it.from || !it.to) continue;
    const fromRes = path.resolve(it.from);
    let toPath = String(it.to);
    if (path.resolve(toPath) !== fromRes) {
      const dir = path.dirname(toPath);
      const ext = path.extname(toPath);
      const stem = path.basename(toPath, ext);
      const existsOnDisk = async (cand) => {
        if (path.resolve(cand) === fromRes) return false;
        if (usedTargets.has(path.resolve(cand).toLowerCase())) return true;
        try { await fsp.stat(cand); return true; } catch { return false; }
      };
      if (await existsOnDisk(toPath)) {
        if (suffixWord) {
          let n = 1;
          while (n < 500) {
            const tag = n === 1 ? suffixWord : `${suffixWord}${n}`;
            const cand = path.join(dir, `${stem}_${tag}${ext}`);
            if (!(await existsOnDisk(cand))) { toPath = cand; break; }
            n++;
          }
          if (await existsOnDisk(toPath)) conflicts.push(toPath);
        } else {
          conflicts.push(toPath);
        }
      }
    }
    usedTargets.add(path.resolve(toPath).toLowerCase());
    planned.push({ from: it.from, to: toPath });
  }
  if (conflicts.length) return { ok: false, reason: 'exists', conflicts: conflicts.slice(0, 20) };
  const done = [];
  const failed = [];
  for (const it of planned) {
    try {
      if (path.resolve(it.from) === path.resolve(it.to)) {
        done.push({ from: it.from, to: it.to });
        continue;
      }
      await fsp.rename(it.from, it.to);
      done.push({ from: it.from, to: it.to });
    } catch (err) {
      failed.push({ path: it.from, reason: String((err && err.message) || err) });
    }
  }
  return { ok: failed.length === 0, renamed: done.length, done, errors: failed };
});

// 保存文本（选片单 CSV / Markdown）
ipcMain.handle('dialog:save-text', async (_e, payload) => {
  const { content, defaultName, filters } = payload || {};
  if (typeof content !== 'string') return { ok: false, reason: 'no-content' };
  const win = BrowserWindow.getFocusedWindow() || mainWindow;
  const r = await dialog.showSaveDialog(win, {
    defaultPath: defaultName || 'export.txt',
    filters: Array.isArray(filters) && filters.length ? filters : [{ name: mTr('dlg.filterText'), extensions: ['txt'] }]
  });
  if (r.canceled || !r.filePath) return { ok: false, canceled: true };
  try {
    // CSV 加 BOM，Excel 打开中文才不乱码
    const isCsv = /\.csv$/i.test(r.filePath);
    const body = isCsv ? '\ufeff' + content : content;
    await fsp.writeFile(r.filePath, body, 'utf8');
    return { ok: true, path: r.filePath };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

// Zoomed-in waveform detail: reduce only the visible window to `cols` min/max
// columns straight from the samples, instead of interpolating the 320 bins/s
// envelope. Renderer debounces by view window, so this stays cheap.
ipcMain.handle('audio:window', (_e, opts) => {
  const { path: filePath, start, end, cols } = opts || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { ok: false, reason: 'bad-range' };
  }
  return withReadLimit(async () => {
    try {
      const info = await audio.inspect(filePath);
      if (!info.ok || info.kind !== 'pcm' || !info.pcm) {
        return { ok: false, reason: 'not-pcm' };
      }
      const pcm = info.pcm;
      pcm.path = filePath;
      const win = await audio.readWindow(pcm, start, end, cols);
      if (!win) return { ok: false, reason: 'read-failed' };
      return {
        ok: true,
        channels: win.channels,
        cols: win.cols,
        startSec: win.startSec,
        endSec: win.endSec,
        data: win.data,
        layout: win.layout || null
      };
    } catch (err) {
      return { ok: false, reason: 'error' };
    }
  });
});

// Tags only: cheap enough to refresh lazily for entries restored from an old
// library.json that predates tag support.
ipcMain.handle('audio:tags', async (_e, filePath) => {
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  try {
    const tags = await audio.readTags(filePath);
    return {
      ok: true,
      tags: tags.flat,
      tagGroups: tags.groups,
      cover: tags.picture
        ? { mime: tags.picture.mime || 'image/jpeg', bytes: tags.picture.bytes || 0, source: 'embedded' }
        : null
    };
  } catch {
    return { ok: false, reason: 'error' };
  }
});

// Trim export: copy the selected region out as a normal WAV, next to the source
// by default. The library file is never modified, so the "cut the front off"
// workflow is always reversible — the original stays as it is.
ipcMain.handle('audio:trim', async (_e, opts) => {
  const { path: filePath, start, end, outPath } = opts || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { ok: false, reason: 'bad-range' };
  }
  try {
    const info = await audio.inspect(filePath);
    if (!info.ok || info.kind !== 'pcm' || !info.pcm) return { ok: false, reason: 'not-pcm' };
    const pcm = info.pcm;
    pcm.path = filePath;
    const dest = (typeof outPath === 'string' && outPath && path.isAbsolute(outPath))
      ? outPath
      : defaultTrimPath(filePath, start, end);
    if (path.resolve(dest) === path.resolve(filePath)) return { ok: false, reason: 'same-file' };
    const res = await audio.writeWavRegion(pcm, start, end, dest);
    if (!res) return { ok: false, reason: 'write-failed' };
    return {
      ok: true,
      path: dest,
      name: path.basename(dest),
      frames: res.frames,
      bytes: res.bytes,
      duration: res.frames / (info.meta.sampleRate || pcm.sampleRate || 1)
    };
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err && err.message) };
  }
});

// Cached "trimmed as a real file" clip, used by drag-out. Dragging a row that
// has a trim region must hand the DAW the trimmed audio (not the whole source),
// so the clip is rendered into data\cache\clips\ once and reused afterwards.
// Key includes size+mtime, so editing the source or moving the trim endpoints
// produces a fresh file instead of a stale one.
ipcMain.handle('audio:clip', async (_e, opts) => {
  const { path: filePath, start, end, cleanName } = opts || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) {
    return { ok: false, reason: 'bad-range' };
  }
  try {
    const st = await fsp.stat(filePath);
    const key = crypto.createHash('sha1')
      .update(`${filePath}|${st.size}|${Math.round(st.mtimeMs)}|${start.toFixed(4)}|${end.toFixed(4)}`)
      .digest('hex');
    const base = path.basename(filePath, path.extname(filePath));
    const cleanStem = typeof cleanName === 'string' && cleanName.trim()
      ? cleanName.trim().replace(/\.[^.]+$/, '').replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
      : '';
    const dest = cleanStem
      ? path.join(clipCacheDir(), key.slice(0, 8), `${cleanStem}.wav`)
      : path.join(clipCacheDir(), `${base}_trim_${stampSec(start)}-${stampSec(end)}_${key.slice(0, 6)}.wav`);

    // 缓存命中就不必再解析源文件
    try {
      const dst = await fsp.stat(dest);
      if (dst.size > 44) {
        noteDerived({ child: dest, parent: filePath, kind: 'trim', params: { start, end } });
        return { ok: true, path: dest, name: path.basename(dest), cached: true, bytes: dst.size - 44 };
      }
    } catch { /* 没有缓存，接着生成 */ }

    const info = await audio.inspect(filePath);
    if (!info.ok || info.kind !== 'pcm' || !info.pcm) return { ok: false, reason: 'not-pcm' };
    const pcm = info.pcm;
    pcm.path = filePath;
    const res = await audio.writeWavRegion(pcm, start, end, dest);
    if (!res) return { ok: false, reason: 'write-failed' };
    noteDerived({ child: dest, parent: filePath, kind: 'trim', params: { start, end } });
    return { ok: true, path: dest, name: path.basename(dest), cached: false, bytes: res.bytes };
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err && err.message) };
  }
});

// 开着效果器时拖出去的版本：渲染层用 OfflineAudioContext 跑完效果器链、
// 编成 24-bit WAV 之后发过来，这里按"效果器参数签名"分目录落盘并返回真实路径。
// 放到 cache 下是为了「清空缓存」能一次清干净，也不会污染用户的素材目录。
ipcMain.handle('audio:fx-wav', async (_e, payload) => {
  try {
    const src = payload && payload.buffer;
    if (!src) return { ok: false, reason: 'no-buffer' };
    const bytes = Buffer.isBuffer(src) ? src : Buffer.from(new Uint8Array(src));
    if (bytes.length < 44) return { ok: false, reason: 'too-short' };
    if (bytes.length > 400 * 1024 * 1024) return { ok: false, reason: 'too-big' };
    const head = bytes.toString('latin1', 0, 4);
    if (head !== 'RIFF' && head !== 'FORM') return { ok: false, reason: 'not-wav' };
    const ext = head === 'FORM' ? '.aiff' : '.wav';

    const sig = String(payload.sig || 'default').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
    const rawBase = String(payload.base || 'audio').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80) || 'audio';
    const suffix = typeof payload.suffix === 'string' ? payload.suffix.replace(/[\\/:*?"<>|]/g, '_').slice(0, 24) : ' (fx)';
    const dir = fxCacheDir(sig);
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${rawBase}${suffix}${ext}`);
    await fsp.writeFile(dest, bytes);
    noteDerived({
      child: dest,
      parent: payload.parent || '',
      kind: 'fx',
      params: payload.params || null,
    });
    return { ok: true, path: dest, name: path.basename(dest), bytes: bytes.length };
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err && err.message) };
  }
});

// 3.2.0 另存格式转换成品（支持 WAV / AIFF，自动避重名绝不覆盖原文件）
ipcMain.handle('audio:save-converted', async (_e, payload) => {
  try {
    const src = payload && payload.buffer;
    if (!src) return { ok: false, error: 'no-buffer' };
    const bytes = Buffer.isBuffer(src) ? src : Buffer.from(new Uint8Array(src));
    if (bytes.length < 44) return { ok: false, error: 'too-short' };
    if (bytes.length > 512 * 1024 * 1024) return { ok: false, error: 'too-big' };
    const head = bytes.toString('latin1', 0, 4);
    if (head !== 'RIFF' && head !== 'FORM') return { ok: false, error: 'bad-header' };

    const outDir = String(payload.destDir || '').trim();
    if (!outDir) return { ok: false, error: 'no-dir' };
    await fsp.mkdir(outDir, { recursive: true });

    const ext = String(payload.ext || '.wav').startsWith('.') ? String(payload.ext || '.wav') : ('.' + String(payload.ext || 'wav'));
    const rawBase = String(payload.base || 'audio').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 120) || 'audio';
    let dest = path.join(outDir, `${rawBase}${ext}`);
    let idx = 1;
    while (fs.existsSync(dest)) {
      dest = path.join(outDir, `${rawBase}_${String(idx++).padStart(2, '0')}${ext}`);
    }
    await fsp.writeFile(dest, bytes);
    noteDerived({
      child: dest,
      parent: payload.parent || '',
      kind: 'convert',
      params: payload.params || null
    });
    return { ok: true, path: dest, name: path.basename(dest), bytes: bytes.length };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// 2.6.0 多声道无损拆单声道 WAV（单声道独听 & 拆轨拖入 DAW 共享缓存）
async function extractSingleChannelCached(filePath, chIndex, labelHint) {
  const st = await fsp.stat(filePath);
  const info = await audio.inspect(filePath);
  if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) {
    return { ok: false, reason: 'not-pcm' };
  }
  const pcm = info.pcm;
  pcm.path = filePath;
  const channels = pcm.channels || 1;
  const idx = Math.floor(Number(chIndex));
  if (idx < 0 || idx >= channels) return { ok: false, reason: 'bad-channel' };
  const layout = pcm.layout || audio.channelLayout(channels, 0);
  const rawLabel = (labelHint && String(labelHint)) || (layout.labels && layout.labels[idx]) || `C${idx + 1}`;
  const safeLabel = rawLabel.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || `C${idx + 1}`;
  const key = crypto.createHash('sha1')
    .update(`${filePath}|${st.size}|${Math.round(st.mtimeMs)}|ch:${idx}`)
    .digest('hex').slice(0, 8);
  const base = path.basename(filePath, path.extname(filePath)).replace(/[\\/:*?"<>|]/g, '_').slice(0, 72) || 'audio';
  const dest = path.join(channelCacheDir(), `${base}_${safeLabel}_${key}.wav`);
  try {
    const dst = await fsp.stat(dest);
    if (dst.size > 44) {
      return { ok: true, path: dest, name: path.basename(dest), label: rawLabel, channel: idx, channels, cached: true };
    }
  } catch { /* generate below */ }
  const res = await audio.writeWavChannel(pcm, idx, dest);
  if (!res) return { ok: false, reason: 'write-failed' };
  noteDerived({ child: dest, parent: filePath, kind: 'channel', params: { channel: idx, label: rawLabel } });
  return { ok: true, path: dest, name: path.basename(dest), label: rawLabel, channel: idx, channels, cached: false };
}

ipcMain.handle('audio:channel-wav', async (_e, opts) => {
  const { path: filePath, channel, label } = opts || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  try {
    return await extractSingleChannelCached(filePath, channel, label);
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err && err.message) };
  }
});

ipcMain.handle('audio:split-channels', async (_e, opts) => {
  const { path: filePath, destDir } = opts || {};
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };
  try {
    const info = await audio.inspect(filePath);
    if (!info || !info.ok || info.kind !== 'pcm' || !info.pcm) return { ok: false, reason: 'not-pcm' };
    const pcm = info.pcm;
    pcm.path = filePath;
    const channels = pcm.channels || 1;
    const layout = pcm.layout || audio.channelLayout(channels, 0);
    const outFiles = [];
    const base = path.basename(filePath, path.extname(filePath)).replace(/[\\/:*?"<>|]/g, '_').slice(0, 72) || 'audio';
    let targetDir = null;
    if (destDir === 'pick') {
      const pick = await dialog.showOpenDialog(mainWindow, {
        title: mTr('dlg.basketExport'),
        defaultPath: path.dirname(filePath),
        properties: ['openDirectory', 'createDirectory']
      });
      if (pick.canceled || !pick.filePaths?.[0]) return { ok: false, canceled: true };
      targetDir = pick.filePaths[0];
    } else if (typeof destDir === 'string' && destDir && path.isAbsolute(destDir)) {
      targetDir = destDir;
    }
    for (let c = 0; c < channels; c++) {
      const label = (layout.labels && layout.labels[c]) || `C${c + 1}`;
      const safeLabel = label.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || `C${c + 1}`;
      if (targetDir) {
        const dest = path.join(targetDir, `${base}_${safeLabel}.wav`);
        const res = await audio.writeWavChannel(pcm, c, dest);
        if (res) outFiles.push({ path: dest, name: path.basename(dest), label, channel: c });
      } else {
        const r = await extractSingleChannelCached(filePath, c, label);
        if (r && r.ok) outFiles.push({ path: r.path, name: r.name, label: r.label, channel: c });
      }
    }
    return { ok: outFiles.length > 0, files: outFiles, channels, layout: layout.name, destDir: targetDir };
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err && err.message) };
  }
});

// 采样器渲染出来的版本：渲染层按采样器参数离线渲一遍、编成 24-bit WAV 发过来，
// 这里按"参数签名"分目录落盘并返回真实路径。同样放 cache 下，清缓存能一起清掉。
ipcMain.handle('audio:sampler-wav', async (_e, payload) => {
  try {
    const src = payload && payload.buffer;
    if (!src) return { ok: false, reason: 'no-buffer' };
    const bytes = Buffer.isBuffer(src) ? src : Buffer.from(new Uint8Array(src));
    if (bytes.length < 44) return { ok: false, reason: 'too-short' };
    if (bytes.length > 400 * 1024 * 1024) return { ok: false, reason: 'too-big' };
    if (bytes.toString('latin1', 0, 4) !== 'RIFF') return { ok: false, reason: 'not-wav' };

    const sig = String(payload.sig || 'default').replace(/[^a-zA-Z0-9]/g, '').slice(0, 16) || 'default';
    const rawBase = String(payload.base || 'audio').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80) || 'audio';
    const dir = samplerCacheDir(sig);
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${rawBase} (sampler).wav`);
    await fsp.writeFile(dest, bytes);
    noteDerived({
      child: dest,
      parent: payload.parent || '',
      kind: 'sampler',
      params: payload.params || null,
    });
    return { ok: true, path: dest, name: path.basename(dest), bytes: bytes.length };
  } catch (err) {
    return { ok: false, reason: 'error', message: String(err && err.message) };
  }
});

// Cover art for one audio file: embedded art when present, otherwise the
// folder's cover/folder image. Cached as a real file so the renderer can use a
// normal <img src="snd://..."> (no data: URL bloat, no CSP change).
const MAX_COVER_BYTES = 16 << 20;
function sniffImageMime(data, fallback) {
  if (data.length > 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length > 3 && data[0] === 0xff && data[1] === 0xd8) return 'image/jpeg';
  if (data.length > 12 && data.toString('latin1', 0, 4) === 'RIFF' && data.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  if (data.length > 6 && data.toString('latin1', 0, 3) === 'GIF') return 'image/gif';
  if (data.length > 2 && data.toString('latin1', 0, 2) === 'BM') return 'image/bmp';
  return fallback || 'image/jpeg';
}

// 3.5.0 / 3.6.0 封面极速缓存：内存 + SQLite 持久索引 (art_index) + 96×96 缩略图
// 重启软件后直接毫秒级命中 SSD 缩略图缓存，0 次读取机械盘大 WAV！
const ART_PATH_MEM = new Map();
const ART_DIR_MEM = new Map();
const ART_THUMB_EXISTS = new Set();
const ART_EXTRACT_INFLIGHT = new Map();
const ART_MEM_MAX = 6000;
const ART_NEG_TTL_MS = 7 * 24 * 3600 * 1000;
function artMemSet(map, k, v) {
  if (map.size >= ART_MEM_MAX) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(k, v);
}

const ART_DB_WRITE_BUF = new Map();
let artDbFlushTimer = null;
function queueArtDbRecord(rec) {
  if (!rec || !rec.path) return;
  ART_DB_WRITE_BUF.set(rec.path, rec);
  if (ART_DB_WRITE_BUF.size >= 80) {
    flushArtDbRecords();
    return;
  }
  if (!artDbFlushTimer) {
    artDbFlushTimer = setTimeout(flushArtDbRecords, 260);
    if (artDbFlushTimer.unref) artDbFlushTimer.unref();
  }
}
function flushArtDbRecords() {
  if (artDbFlushTimer) { clearTimeout(artDbFlushTimer); artDbFlushTimer = null; }
  if (!ART_DB_WRITE_BUF.size) return;
  const rows = [...ART_DB_WRITE_BUF.values()];
  ART_DB_WRITE_BUF.clear();
  try { libDb.upsertArtBatch(rows); } catch { /* best effort */ }
}

function resolveCoverFromIndexRow(row) {
  if (!row) return undefined;
  if (!row.ok) {
    if (row.updated_at && Date.now() - Number(row.updated_at) > ART_NEG_TTL_MS) return undefined;
    return { ok: false, reason: 'no-cover' };
  }
  const key = String(row.key || '').trim();
  if (!key) return undefined;
  const ext = String(row.ext || 'jpg').trim() || 'jpg';
  const dir = artCacheDir();
  const dest = path.join(dir, `${key}.${ext}`);
  const thumbDest = path.join(dir, `${key}_t96.jpg`);
  let hasThumb = ART_THUMB_EXISTS.has(key);
  let hasFull = hasThumb;
  if (!hasThumb) {
    try {
      const st = fs.statSync(thumbDest);
      if (st.size > 32) {
        ART_THUMB_EXISTS.add(key);
        hasThumb = true;
      }
    } catch { /* check full */ }
    if (!hasThumb) {
      try {
        const st2 = fs.statSync(dest);
        if (st2.size > 32) hasFull = true;
      } catch { /* cache file removed */ }
    }
  }
  if (!hasThumb && !hasFull) return undefined;
  const fullUrl = `snd://app/audio?p=${encodeURIComponent(dest)}`;
  const thumbUrl = hasThumb ? `snd://app/audio?p=${encodeURIComponent(thumbDest)}` : fullUrl;
  return {
    ok: true,
    url: hasFull ? fullUrl : thumbUrl,
    thumbUrl,
    mime: row.mime || 'image/jpeg',
    bytes: Number(row.bytes) || 0,
    source: row.source || 'embedded',
    from: row.from_path || row.path,
    rel: row.rel || null
  };
}

const ART_THUMB_INFLIGHT = new Map();
async function ensureCoverThumb(key, rawData, fullPath = '') {
  const thumbDest = path.join(artCacheDir(), `${key}_t96.jpg`);
  const thumbUrl = `snd://app/audio?p=${encodeURIComponent(thumbDest)}`;
  if (ART_THUMB_EXISTS.has(key)) return thumbUrl;
  try {
    const st = await fsp.stat(thumbDest);
    if (st.size > 32) {
      ART_THUMB_EXISTS.add(key);
      return thumbUrl;
    }
  } catch { /* generate */ }
  if (ART_THUMB_INFLIGHT.has(key)) return ART_THUMB_INFLIGHT.get(key);
  const job = (async () => {
    try {
      let img = nativeImage.createFromBuffer(rawData);
      if ((!img || img.isEmpty()) && fullPath) img = nativeImage.createFromPath(fullPath);
      if (!img || img.isEmpty()) return null;
      const sz = img.getSize();
      const resized = (sz.width > 96 || sz.height > 96)
        ? (sz.width >= sz.height ? img.resize({ width: 96, quality: 'good' }) : img.resize({ height: 96, quality: 'good' }))
        : img;
      const jpg = resized.toJPEG(82);
      if (jpg && jpg.length > 32) {
        await fsp.mkdir(artCacheDir(), { recursive: true });
        const tmp = `${thumbDest}.${process.pid}_${Math.random().toString(36).slice(2, 7)}.tmp`;
        await fsp.writeFile(tmp, jpg);
        try { await fsp.rename(tmp, thumbDest); } catch { await fsp.unlink(tmp).catch(() => {}); }
        ART_THUMB_EXISTS.add(key);
        return thumbUrl;
      }
    } catch { /* fallback to full image */ }
    return null;
  })().finally(() => ART_THUMB_INFLIGHT.delete(key));
  ART_THUMB_INFLIGHT.set(key, job);
  return job;
}

const ART_FULL_INFLIGHT = new Map();

async function ensureCoverFullAtomic(dest, data) {
  try {
    const st = await fsp.stat(dest);
    if (st.size > 32) return;
  } catch { /* need write */ }
  const inflight = ART_FULL_INFLIGHT.get(dest);
  if (inflight) return inflight;
  const job = (async () => {
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const tmp = `${dest}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 7)}.tmp`;
    try {
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, dest).catch(async () => {
        try {
          const st2 = await fsp.stat(dest);
          if (st2.size > 32) { await fsp.unlink(tmp).catch(() => {}); return; }
        } catch { /* ignore */ }
        await fsp.copyFile(tmp, dest).catch(() => {});
        await fsp.unlink(tmp).catch(() => {});
      });
    } catch {
      await fsp.unlink(tmp).catch(() => {});
    }
  })().finally(() => ART_FULL_INFLIGHT.delete(dest));
  ART_FULL_INFLIGHT.set(dest, job);
  return job;
}

async function resolveCoverSlow(filePath, wantThumb) {
  const inflight = ART_EXTRACT_INFLIGHT.get(filePath);
  if (inflight) return inflight;
  const job = withArtSlowLimit(async () => {
    if (activeHighPeaks > 0) {
      for (let w = 0; w < 10 && activeHighPeaks > 0; w++) {
        await new Promise((r) => setTimeout(r, 110));
      }
    }
    const dir = path.dirname(filePath);
    const extLo = path.extname(filePath).toLowerCase();
    const dirHit = ART_DIR_MEM.get(dir);
    if (dirHit !== undefined && wantThumb && (extLo === '.wav' || extLo === '.aif' || extLo === '.aiff')) {
      return dirHit;
    }
    try {
      const art = await audio.extractCover(filePath);
      if (!art.ok) {
        const miss = { ok: false, reason: art.reason || 'none' };
        artMemSet(ART_PATH_MEM, filePath, miss);
        if (extLo === '.wav' || extLo === '.aif' || extLo === '.aiff') artMemSet(ART_DIR_MEM, dir, miss);
        if (art.reason !== 'error') queueArtDbRecord({ path: filePath, ok: 0 });
        return miss;
      }
      if (art.data.length > MAX_COVER_BYTES) return { ok: false, reason: 'too-big' };

      const mime = sniffImageMime(art.data, art.mime);
      const ext = mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp'
        : mime === 'image/gif' ? 'gif' : mime === 'image/bmp' ? 'bmp' : 'jpg';

      // 内容哈希去重 + 原子写入：防止并发列表读取撕裂缓存图
      const key = crypto.createHash('sha1').update(art.data).digest('hex').slice(0, 24);
      const dest = path.join(artCacheDir(), `${key}.${ext}`);
      await ensureCoverFullAtomic(dest, art.data);

      const fullUrl = `snd://app/audio?p=${encodeURIComponent(dest)}`;
      const thumbUrl = (await ensureCoverThumb(key, art.data, dest)) || fullUrl;
      const payload = {
        ok: true,
        url: fullUrl,
        thumbUrl,
        mime,
        bytes: art.data.length,
        source: art.source,
        from: art.from,
        rel: art.rel || null
      };
      artMemSet(ART_PATH_MEM, filePath, payload);
      if (art.source !== 'embedded') artMemSet(ART_DIR_MEM, dir, payload);
      queueArtDbRecord({
        path: filePath,
        ok: 1,
        key,
        ext,
        mime,
        bytes: art.data.length,
        source: art.source || 'embedded',
        from_path: art.from || filePath,
        rel: art.rel || ''
      });
      return payload;
    } catch {
      return { ok: false, reason: 'error' };
    }
  }).finally(() => ART_EXTRACT_INFLIGHT.delete(filePath));
  ART_EXTRACT_INFLIGHT.set(filePath, job);
  return job;
}

ipcMain.handle('art:cover', async (_e, opts) => {
  const filePath = typeof opts === 'string' ? opts : (opts && opts.path);
  const wantThumb = !!(opts && typeof opts === 'object' && opts.thumb);
  if (typeof filePath !== 'string' || !filePath) return { ok: false, reason: 'bad-path' };

  const pathHit = ART_PATH_MEM.get(filePath);
  if (pathHit !== undefined) return pathHit;

  try {
    const dbMap = libDb.getArtBatch([filePath]);
    const idxHit = resolveCoverFromIndexRow(dbMap[filePath]);
    if (idxHit !== undefined) {
      artMemSet(ART_PATH_MEM, filePath, idxHit);
      return idxHit;
    }
  } catch { /* fall through */ }

  return resolveCoverSlow(filePath, wantThumb);
});

// 3.6.0 批量首屏封面极速命中：一次 IPC + 一次 SQLite IN 查询，重启后整屏缩略图 <5ms 秒出
ipcMain.handle('art:cover-batch', (_e, payload) => {
  const paths = Array.isArray(payload) ? payload : (Array.isArray(payload?.paths) ? payload.paths : []);
  const hits = Object.create(null);
  const needDb = [];
  for (const p of paths) {
    if (typeof p !== 'string' || !p) continue;
    const mem = ART_PATH_MEM.get(p);
    if (mem !== undefined) {
      hits[p] = mem;
    } else {
      needDb.push(p);
    }
  }
  const pending = [];
  if (needDb.length) {
    let dbMap = Object.create(null);
    try { dbMap = libDb.getArtBatch(needDb); } catch { /* ignore */ }
    for (const p of needDb) {
      const resolved = resolveCoverFromIndexRow(dbMap[p]);
      if (resolved !== undefined) {
        artMemSet(ART_PATH_MEM, p, resolved);
        hits[p] = resolved;
      } else {
        pending.push(p);
      }
    }
  }
  return { ok: true, hits, pending };
});

// 判断一个盘还在不在（移动盘拔掉时，整卷的素材都算缺失，不用逐个 stat）。
// 结果缓存 3 秒，避免一次核对里对同一个盘反复 access。
const VOLUME_ALIVE = new Map();
async function volumeAlive(root) {
  const hit = VOLUME_ALIVE.get(root);
  if (hit && Date.now() - hit.at < 3000) return hit.ok;
  let ok = true;
  try { await fsp.access(root); } catch { ok = false; }
  VOLUME_ALIVE.set(root, { ok, at: Date.now() });
  return ok;
}

/**
 * 批量核对文件是否还在。
 *
 * 老实现是 `Promise.all(paths.map(stat))`——5 万条素材会同时甩出 5 万个 stat，
 * 全部挤进 libuv 的 4 个线程，把主进程的磁盘队列占满：启动后界面能点，
 * 但任何要读盘的操作（音频、峰值、保存）都排在后面，看起来就是"卡很久"。
 * 现在：先按盘分组，盘不在就直接判缺失；在的按 16 路并发 stat。
 */
ipcMain.handle('file:exists', async (_e, paths) => {
  const result = {};
  if (!Array.isArray(paths)) return result;

  const byRoot = new Map();
  for (const p of paths) {
    if (typeof p !== 'string' || !p) { result[p] = { ok: false }; continue; }
    let root = path.parse(p).root;
    if (!root) root = '';
    if (!byRoot.has(root)) byRoot.set(root, []);
    byRoot.get(root).push(p);
  }

  const LIMIT = 16;
  const statOne = async (p) => {
    try {
      const st = await fsp.stat(p);
      result[p] = st.isFile() ? { ok: true, size: st.size, mtimeMs: st.mtimeMs } : { ok: false };
    } catch {
      result[p] = { ok: false };
    }
  };

  const roots = [...byRoot.keys()];
  const alive = new Map();
  await Promise.all(roots.map(async (r) => {
    if (!r) return;
    // 网络路径（\\server\share）和空根不做整卷判断，逐条 stat
    if (!/^[A-Za-z]:\\/.test(r)) return;
    alive.set(r, await volumeAlive(r));
  }));

  const queue = [];
  for (const [root, list] of byRoot) {
    if (alive.get(root) === false) {
      for (const p of list) result[p] = { ok: false };
    } else {
      for (const p of list) queue.push(p);
    }
  }

  let idx = 0;
  const worker = async () => {
    while (idx < queue.length) {
      const p = queue[idx++];
      await statOne(p);
    }
  };
  await Promise.all(Array.from({ length: Math.min(LIMIT, queue.length) }, worker));
  return result;
});

ipcMain.handle('shell:reveal', (_e, filePath) => {
  if (typeof filePath === 'string' && filePath) shell.showItemInFolder(filePath);
});

ipcMain.handle('shell:open', (_e, filePath) => {
  if (typeof filePath === 'string' && filePath) shell.openPath(filePath);
});

ipcMain.handle('cache:size', async () => {
  let total = 0;
  async function walk(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(full);
      else {
        try { total += (await fsp.stat(full)).size; } catch { /* ignore */ }
      }
    }
  }
  await walk(cacheDir());
  return total;
});

ipcMain.handle('cache:clear', async () => {
  try {
    PEAK_MEM_LRU.clear();
    peakMemBytes = 0;
    ART_PATH_MEM.clear();
    ART_DIR_MEM.clear();
    ART_THUMB_EXISTS.clear();
    ART_DB_WRITE_BUF.clear();
    try { libDb.clearArtIndex(); } catch { /* ignore */ }
    await fsp.rm(cacheDir(), { recursive: true, force: true });
    await ensureDirs();
    try { if (lanDrop && typeof lanDrop.invalidateRepoCache === 'function') lanDrop.invalidateRepoCache(); } catch { /* ignore */ }
    return true;
  } catch {
    return false;
  }
});

ipcMain.handle('cache:prune', async (_e, maxMB) => {
  const cap = Number.isFinite(Number(maxMB)) ? Number(maxMB) : (loadPerfPrefs().cacheMaxMB || 2048);
  return pruneCacheLru(cap);
});

// ---------------------------------------------------------------------------
// 数据位置 / 备份
//
// 「存储更换」：把整个 data\ 搬到别的盘。指针写进 %APPDATA%\SoundBin\，下次启动
// 就按指针走；搬完要重启（清单、缓存、worker 全部按旧路径打开的）。
// 备份：每天第一次启动自动留一份 library.json，保留 7 天；搬盘/误删之后能回滚。
// ---------------------------------------------------------------------------
function dataLocationPath() {
  return path.join(app.getPath('appData'), 'SoundBin', 'data-location.json');
}
function backupDir() {
  return path.join(userDataDir(), 'backups');
}
function backupStamp(d) {
  const t = d || new Date();
  return `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, '0')}-${String(t.getDate()).padStart(2, '0')}`;
}
// 备份文件名：「library-2026-11-14.db」或历史「library-2026-11-14.json」均支持恢复。
const BACKUP_RE = /^library-\d{4}-\d{2}-\d{2}(?:-\d{6})?\.(?:db|json)$/;
function libraryDbPath() {
  return path.join(userDataDir(), 'library.db');
}
async function dirSizeBytes(dir) {
  let total = 0;
  async function walk(d) {
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else {
        try { total += (await fsp.stat(p)).size; } catch { /* 正在被写的文件跳过 */ }
      }
    }
  }
  await walk(dir);
  return total;
}
async function pruneBackups(keep = 7) {
  let names = [];
  try {
    names = (await fsp.readdir(backupDir())).filter((n) => BACKUP_RE.test(n));
  } catch { return; }
  names.sort().reverse();
  for (const n of names.slice(keep)) {
    try { await fsp.unlink(path.join(backupDir(), n)); } catch { /* ignore */ }
  }
}
async function autoBackupDaily() {
  const dbPath = libraryDbPath();
  try {
    const st = await fsp.stat(dbPath).catch(() => null);
    if (st && st.isFile() && st.size >= 4096) {
      await fsp.mkdir(backupDir(), { recursive: true });
      const target = path.join(backupDir(), `library-${backupStamp()}.db`);
      try {
        await fsp.access(target);
        return; // 今天已经备份过
      } catch { /* 继续写 */ }
      // 超大库(>200MB)避免阻塞启动太久，采用 checkpoint + 异步 copy；中小库用原子 VACUUM INTO
      if (st.size < 200 * 1024 * 1024) {
        libDb.backupTo(target);
      } else {
        libDb.checkpointTruncate();
        await fsp.copyFile(dbPath, target);
      }
      await pruneBackups(7);
      return;
    }
    const lib = libraryPath();
    const jst = await fsp.stat(lib);
    if (!jst.isFile() || jst.size < 1024) return;
    await fsp.mkdir(backupDir(), { recursive: true });
    const target = path.join(backupDir(), `library-${backupStamp()}.json`);
    try { await fsp.access(target); return; } catch { /* 继续写 */ }
    await fsp.copyFile(lib, target);
    await pruneBackups(7);
  } catch { /* 首次启动还没有清单 */ }
}

ipcMain.handle('storage:info', async () => {
  const cur = userDataDir();
  let size = 0;
  try { size = await dirSizeBytes(cur); } catch { /* ignore */ }
  let libBytes = 0;
  try { libBytes = (await fsp.stat(path.join(cur, 'library.db'))).size; } catch {
    try { libBytes = (await fsp.stat(libraryPath())).size; } catch { /* ignore */ }
  }
  return {
    ok: true,
    current: cur,
    portable: app.isPackaged && !process.argv.some((a) => a.startsWith('--user-data-dir')),
    size,
    libraryBytes: libBytes,
    custom: !!readDataLocation(),
    pointer: dataLocationPath()
  };
});

ipcMain.handle('storage:migrate', async (_e, target) => {
  if (typeof target !== 'string' || !target) return { ok: false, reason: 'bad-target' };
  const dest = path.resolve(target);
  const cur = path.resolve(userDataDir());
  if (dest === cur) return { ok: false, reason: 'same-dir' };
  if (dest.startsWith(cur + path.sep) || cur.startsWith(dest + path.sep)) {
    return { ok: false, reason: 'nested' };
  }
  try {
    await fsp.mkdir(dest, { recursive: true });
    // 迁移前必须先将 SQLite WAL 刷盘并关闭连接，避免拷贝到半截 WAL 导致目标库损坏
    try { libDb.checkpointTruncate(); } catch { /* ignore */ }
    try { libDb.close(); } catch { /* ignore */ }
    await fsp.cp(cur, dest, { recursive: true, force: true, errorOnExist: false });
    const srcDb = path.join(cur, 'library.db');
    const dstDb = path.join(dest, 'library.db');
    const srcJson = path.join(cur, 'library.json');
    const dstJson = path.join(dest, 'library.json');
    if ((fs.existsSync(srcDb) && !fs.existsSync(dstDb)) || (fs.existsSync(srcJson) && !fs.existsSync(dstJson))) {
      try { libDb.open(); } catch { /* ignore */ }
      return { ok: false, reason: 'verify-failed' };
    }
    await fsp.mkdir(path.dirname(dataLocationPath()), { recursive: true });
    await fsp.writeFile(dataLocationPath(), JSON.stringify({ dir: dest, at: Date.now() }, null, 2), 'utf8');
    try { libDb.open(); } catch { /* ignore */ }
    return { ok: true, dir: dest };
  } catch (err) {
    try { libDb.open(); } catch { /* ignore */ }
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

ipcMain.handle('storage:reset', async () => {
  try {
    await fsp.rm(dataLocationPath(), { force: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

ipcMain.handle('backup:list', async () => {
  const out = [];
  try {
    const names = (await fsp.readdir(backupDir())).filter((n) => BACKUP_RE.test(n));
    for (const n of names.sort().reverse()) {
      try {
        const st = await fsp.stat(path.join(backupDir(), n));
        out.push({ name: n, bytes: st.size, mtime: st.mtimeMs });
      } catch { /* ignore */ }
    }
  } catch { /* 没有备份目录 */ }
  return { ok: true, dir: backupDir(), list: out };
});

ipcMain.handle('backup:create', async () => {
  try {
    await fsp.mkdir(backupDir(), { recursive: true });
    const now = new Date();
    const hhmmss = `${String(now.getHours()).padStart(2, '0')}${String(now.getMinutes()).padStart(2, '0')}${String(now.getSeconds()).padStart(2, '0')}`;
    const dbPath = libraryDbPath();
    if (fs.existsSync(dbPath)) {
      const target = path.join(backupDir(), `library-${backupStamp(now)}-${hhmmss}.db`);
      const st = await fsp.stat(dbPath).catch(() => null);
      if (st && st.size < 250 * 1024 * 1024) {
        libDb.backupTo(target);
      } else {
        libDb.checkpointTruncate();
        await fsp.copyFile(dbPath, target);
      }
      await pruneBackups(7);
      return { ok: true, name: path.basename(target) };
    }
    const target = path.join(backupDir(), `library-${backupStamp(now)}-${hhmmss}.json`);
    await fsp.copyFile(libraryPath(), target);
    await pruneBackups(7);
    return { ok: true, name: path.basename(target) };
  } catch (err) {
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

ipcMain.handle('backup:restore', async (_e, name) => {
  if (typeof name !== 'string' || !BACKUP_RE.test(name)) {
    return { ok: false, reason: 'bad-name' };
  }
  try {
    const src = path.join(backupDir(), name);
    await fsp.access(src);
    if (name.endsWith('.db')) {
      const dbPath = libraryDbPath();
      try {
        libDb.checkpointTruncate();
        if (fs.existsSync(dbPath)) {
          await fsp.copyFile(dbPath, path.join(backupDir(), `library-before-restore-${Date.now()}.db`));
        }
      } catch { /* ignore */ }
      try { libDb.close(); } catch { /* ignore */ }
      await fsp.rm(dbPath + '-wal', { force: true }).catch(() => {});
      await fsp.rm(dbPath + '-shm', { force: true }).catch(() => {});
      await fsp.copyFile(src, dbPath);
      libDb.open();
      libDb.invalidateQueryCache();
      return { ok: true };
    }
    // 兼容历史 .json 备份：导入回 SQLite
    const raw = await fsp.readFile(src, 'utf8');
    const r = libDb.saveFullFromJson(raw, true);
    if (!r || !r.ok) return { ok: false, reason: r?.refused || 'json-restore-failed' };
    return { ok: true };
  } catch (err) {
    try { libDb.open(); } catch { /* ignore */ }
    return { ok: false, reason: String((err && err.message) || err) };
  }
});

// Drag-and-drop out to the OS (this is what makes DAW drops work).
// `handle` rather than `on` on purpose: startDrag blocks until the mouse button
// is released, so the resolved promise is the renderer's only reliable signal
// that the drag is over. Without it the renderer cannot tell its own drag from
// an external file drag and would offer to re-import what it just dragged out.
let nativeDragActive = false;

ipcMain.handle('drag:start', (event, payload) => {
  try {
    const rawFiles = Array.isArray(payload?.files) ? payload.files : (Array.isArray(payload?.paths) ? payload.paths : []);
    let files = rawFiles.filter((f) => typeof f === 'string' && f);
    if (!files.length) return { ok: false };
    // 一次只允许一个拖拽在跑。并发 startDrag 会把 OLE 拖拽源搞成两份，
    // 表现就是 DAW 拿到半截数据、或者目标进程直接崩。
    if (nativeDragActive) return { ok: false, busy: true };
    nativeDragActive = true;
    // 记一行：拖的哪些文件、多大。闪退之后能对时间线。
    try {
      const sizes = files.map((f) => {
        try { return fs.statSync(f).size; } catch { return -1; }
      });
      uiLog('drag start n=' + files.length + ' sizes=' + sizes.join(','));
    } catch { /* ignore */ }
    if (files.length === 1) {
      const file = files[0];
      event.sender.startDrag({
        file,
        icon: payload?.icon || path.join(__dirname, 'assets', 'drag-icon.png')
      });
    } else {
      event.sender.startDrag({
        files,
        icon: payload?.icon || path.join(__dirname, 'assets', 'drag-icon.png')
      });
    }
    // startDrag 返回 = 鼠标已松开。稍等 250 ms 再放开拖拽并发锁。
    setTimeout(() => {
      nativeDragActive = false;
      uiLog('drag end');
    }, 250);
    // 拖拽结束后把窗口拉回前台并重绘一次：某些 DAW 拿完数据后不还焦点，
    // 看起来就像卡住了（窗口不响应、也不重绘）
    setTimeout(() => {
      try {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.focus();
          repaintWindow();
        }
      } catch { /* ignore */ }
    }, 30);
    return { ok: true, files: files.length };
  } catch (err) {
    console.error('drag:start failed', err);
    nativeDragActive = false;
    return { ok: false, error: String(err) };
  }
});

// ===========================================================================
// 窗口标题栏主题叠加层 / 重绘保护 / 界面心跳
// ===========================================================================
let themeOverlay = { color: '#0c1017', symbolColor: '#96a5b8', height: 42 };
let windowFloatPinned = false;

function setTitleBarOverlayHeight(h) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    mainWindow.setTitleBarOverlay(h < 10
      ? { color: themeOverlay.color, symbolColor: themeOverlay.color, height: h }
      : { color: themeOverlay.color, symbolColor: themeOverlay.symbolColor, height: h });
  } catch { /* 某些平台改不了就算了，不影响主功能 */ }
}

function repaintWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try { mainWindow.webContents.invalidate(); } catch { /* ignore */ }
}

function safeRepaint(times = [0, 120]) {
  for (const t of times) {
    setTimeout(() => repaintWindow(), t);
  }
}

// 界面心跳：渲染层在 rAF 里节流到每 400 ms 发一次 ui:alive。
// 窗口明明可见却好几秒没心跳，先强制重绘把黑帧清掉。
let lastUiAlive = Date.now();
let lastUiRepair = 0;
let uiSuppressUntil = 0;

ipcMain.on('ui:alive', () => { lastUiAlive = Date.now(); });

let uiWatchdogTimer = null;

function uiWatchdogStart() {
  if (uiWatchdogTimer) clearInterval(uiWatchdogTimer);
  uiWatchdogTimer = setInterval(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (Date.now() < uiSuppressUntil) return;
    let visible = false;
    try { visible = mainWindow.isVisible() && !mainWindow.isMinimized(); } catch { return; }
    if (!visible) return;
    // 导入大库期间不干预重绘
    if (scanJobs.size > 0) return;
    const silent = Date.now() - lastUiAlive;
    if (silent < 10000) return;
    if (Date.now() - lastUiRepair > 4000) {
      lastUiRepair = Date.now();
      uiLog('ui silent ' + Math.round(silent / 1000) + 's, force repaint');
      safeRepaint([0, 200]);
    }
  }, 1500);
  if (uiWatchdogTimer && typeof uiWatchdogTimer.unref === 'function') uiWatchdogTimer.unref();
}

function isThemeColorLight(hex) {
  const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
  if (!m) return false;
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255;
  const g = (n >> 8) & 255;
  const b = n & 255;
  return (r * 0.299 + g * 0.587 + b * 0.114) > 165;
}

ipcMain.handle('window:theme', (_e, opts) => {
  if (opts && typeof opts.color === 'string') themeOverlay.color = opts.color;
  if (opts && typeof opts.symbolColor === 'string') themeOverlay.symbolColor = opts.symbolColor;
  if (opts && Number.isFinite(opts.height) && opts.height >= 28) themeOverlay.height = Math.round(opts.height);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.setBackgroundColor(themeOverlay.color); } catch { /* ignore */ }
    setTitleBarOverlayHeight(themeOverlay.height);
  }
  if (curtainBarWin && !curtainBarWin.isDestroyed()) {
    curtainSend();
  }
  return { ok: true, overlay: themeOverlay };
});

ipcMain.handle('window:pin', (_e, pinned) => {
  windowFloatPinned = !!pinned;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setAlwaysOnTop(windowFloatPinned, windowFloatPinned ? 'floating' : 'normal');
    } catch { /* ignore */ }
  }
  return { ok: true, pinned: windowFloatPinned };
});

ipcMain.handle('window:pin-state', () => ({ ok: true, pinned: windowFloatPinned }));

// ---------------------------------------------------------------------------
// 顶部窗帘拉条式置顶悬浮模式（2.1.1）
// 屏幕顶部点一下拉下来一直悬浮在 DAW 上，再点一下收回去只留顶部细拉条
// ---------------------------------------------------------------------------
const CURTAIN_EDGES = new Set(['top', 'bottom', 'left', 'right']);
const curtainState = {
  enabled: false,
  collapsed: false,
  edge: 'top',
  offsetRatio: 0.5,
  before: null,
  expandedBounds: null,
  animating: false,
  dragOffset: null
};

function curtainPrefsPath() {
  return path.join(userDataDir(), 'curtain.json');
}

function loadCurtainPrefs() {
  try {
    const p = curtainPrefsPath();
    if (!fs.existsSync(p)) return;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (raw && CURTAIN_EDGES.has(raw.edge)) curtainState.edge = raw.edge;
    if (raw && typeof raw.offsetRatio === 'number' && Number.isFinite(raw.offsetRatio)) {
      curtainState.offsetRatio = Math.max(0.05, Math.min(0.95, raw.offsetRatio));
    }
  } catch { /* ignore */ }
}

function saveCurtainPrefs() {
  try {
    const p = curtainPrefsPath();
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, JSON.stringify({ edge: curtainState.edge, offsetRatio: curtainState.offsetRatio }, null, 2), 'utf8');
  } catch { /* ignore */ }
}

function curtainSend() {
  const payload = {
    enabled: curtainState.enabled,
    collapsed: curtainState.collapsed,
    edge: curtainState.edge,
    offsetRatio: curtainState.offsetRatio,
    light: isThemeColorLight(themeOverlay.color)
  };
  for (const w of [mainWindow, curtainBarWin]) {
    if (!w || w.isDestroyed()) continue;
    try { w.webContents.send('curtain:mode', payload); } catch { /* ignore */ }
  }
}

function curtainWorkArea(refWin) {
  try {
    const w = refWin && !refWin.isDestroyed() ? refWin : (mainWindow && !mainWindow.isDestroyed() ? mainWindow : null);
    const b = w ? w.getBounds() : null;
    const disp = b ? screen.getDisplayMatching(b) : screen.getPrimaryDisplay();
    return disp.workArea;
  } catch {
    return { x: 0, y: 0, width: 1920, height: 1040 };
  }
}

function curtainBarRect(edge, ratio, wa) {
  const e = CURTAIN_EDGES.has(edge) ? edge : 'top';
  const r = Math.max(0.05, Math.min(0.95, Number.isFinite(ratio) ? ratio : 0.5));
  if (e === 'left' || e === 'right') {
    const bw = 34, bh = 192;
    const cy = wa.y + Math.round(wa.height * r - bh / 2);
    const y = Math.max(wa.y + 8, Math.min(wa.y + wa.height - bh - 8, cy));
    const x = e === 'left' ? wa.x : (wa.x + wa.width - bw);
    return { x, y, width: bw, height: bh };
  }
  const bw = 282, bh = 32;
  const cx = wa.x + Math.round(wa.width * r - bw / 2);
  const x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - bw - 8, cx));
  const y = e === 'bottom' ? (wa.y + wa.height - bh) : wa.y;
  return { x, y, width: bw, height: bh };
}

function curtainExpandedRect(edge, ratio, wa, prev) {
  const e = CURTAIN_EDGES.has(edge) ? edge : 'top';
  const r = Math.max(0.05, Math.min(0.95, Number.isFinite(ratio) ? ratio : 0.5));
  const defW = (e === 'left' || e === 'right')
    ? Math.min(Math.max(920, Math.round(wa.width * 0.64)), wa.width - 28)
    : Math.min(Math.max(1060, Math.round(wa.width * 0.78)), wa.width - 28);
  const defH = (e === 'left' || e === 'right')
    ? Math.min(Math.max(660, Math.round(wa.height * 0.84)), wa.height - 28)
    : Math.min(Math.max(660, Math.round(wa.height * 0.74)), wa.height - 48);
  const w = prev ? Math.min(Math.max(880, prev.width), wa.width - 20) : defW;
  const h = prev ? Math.min(Math.max(520, prev.height), wa.height - 20) : defH;
  if (e === 'left' || e === 'right') {
    const cy = wa.y + Math.round(wa.height * r - h / 2);
    const y = Math.max(wa.y + 8, Math.min(wa.y + wa.height - h - 8, cy));
    const x = e === 'left' ? wa.x : (wa.x + wa.width - w);
    return { x, y, width: w, height: h };
  }
  const cx = wa.x + Math.round(wa.width * r - w / 2);
  const x = Math.max(wa.x + 8, Math.min(wa.x + wa.width - w - 8, cx));
  const y = e === 'bottom' ? (wa.y + wa.height - h) : wa.y;
  return { x, y, width: w, height: h };
}

function curtainAnimateTo(targetRect, onDone) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  curtainState.animating = true;
  const start = mainWindow.getBounds();
  const steps = 6;
  let i = 0;
  const tick = () => {
    if (!mainWindow || mainWindow.isDestroyed()) { curtainState.animating = false; return; }
    i++;
    const t = i / steps;
    const ease = 1 - Math.pow(1 - t, 3);
    const rect = {
      x: Math.round(start.x + (targetRect.x - start.x) * ease),
      y: Math.round(start.y + (targetRect.y - start.y) * ease),
      width: Math.round(start.width + (targetRect.width - start.width) * ease),
      height: Math.round(start.height + (targetRect.height - start.height) * ease)
    };
    try { mainWindow.setBounds(rect); } catch { /* ignore */ }
    if (i < steps) setTimeout(tick, 16);
    else {
      curtainState.animating = false;
      try { mainWindow.setBounds(targetRect); } catch { /* ignore */ }
      if (onDone) onDone();
      repaintWindow();
    }
  };
  tick();
}

// 2.1.2 独立无边框透明顶部拉条窗口：收起时完全没有 Windows 原生「- □ ×」按钮，彻底杜绝误点最小化
// curtainBarWin declared at top of file next to mainWindow to avoid TDZ on early IPC calls

function ensureCurtainBar() {
  if (curtainBarWin && !curtainBarWin.isDestroyed()) return curtainBarWin;
  const wa = curtainWorkArea();
  const w = 282, h = 32;
  const x = wa.x + Math.round((wa.width - w) / 2);
  curtainBarWin = new BrowserWindow({
    x, y: wa.y, width: w, height: h,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    closable: true,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  });
  curtainBarWin.loadURL('snd://app/renderer/curtain-bar.html');
  curtainBarWin.webContents.on('did-finish-load', () => curtainSend());
  curtainBarWin.on('closed', () => {
    curtainBarWin = null;
    // 若用户直接关闭了折叠态拉条，自动恢复隐藏主窗，绝不留无界面的后台僵尸进程
    if (!shutdownDone && curtainState.collapsed && mainWindow && !mainWindow.isDestroyed()) {
      curtainState.collapsed = false;
      curtainState.enabled = false;
      try {
        mainWindow.setAlwaysOnTop(false);
        mainWindow.show();
        mainWindow.focus();
      } catch { /* ignore */ }
    }
  });
  return curtainBarWin;
}

function hideCurtainBar() {
  try {
    if (curtainBarWin && !curtainBarWin.isDestroyed()) curtainBarWin.hide();
  } catch { /* ignore */ }
}

function curtainSet(enabled) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const want = !!enabled;
  if (!want) {
    hideCurtainBar();
    if (!curtainState.enabled) return { ok: true, enabled: false, collapsed: false };
    curtainState.enabled = false;
    curtainState.collapsed = false;
    windowFloatPinned = false;
    try {
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.setAlwaysOnTop(false);
      mainWindow.setResizable(true);
      mainWindow.setMinimumSize(880, 640);
      setTitleBarOverlayHeight(themeOverlay.height || 42);
      if (curtainState.before) mainWindow.setBounds(curtainState.before);
    } catch { /* ignore */ }
    curtainState.before = null;
    curtainState.expandedBounds = null;
    curtainSend();
    safeRepaint([0, 120]);
    return { ok: true, enabled: false, collapsed: false };
  }

  hideCurtainBar();
  if (!curtainState.before) {
    try {
      if (mainWindow.isMaximized()) mainWindow.unmaximize();
      curtainState.before = mainWindow.getBounds();
    } catch { /* ignore */ }
  }
  loadCurtainPrefs();
  const wa = curtainWorkArea();
  const rect = curtainExpandedRect(curtainState.edge, curtainState.offsetRatio, wa, null);
  curtainState.enabled = true;
  curtainState.collapsed = false;
  curtainState.expandedBounds = rect;
  windowFloatPinned = true;
  try {
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.setMinimumSize(880, 520);
    mainWindow.setResizable(true);
    mainWindow.setAlwaysOnTop(true, 'floating');
    setTitleBarOverlayHeight(themeOverlay.height || 42);
    mainWindow.setBounds(rect);
  } catch { /* ignore */ }
  try {
    if (!globalShortcut.isRegistered('Control+Alt+C')) {
      globalShortcut.register('Control+Alt+C', () => {
        if (curtainState.enabled) curtainToggle();
      });
    }
  } catch { /* ignore */ }
  curtainSend();
  safeRepaint([0, 120]);
  return { ok: true, enabled: true, collapsed: false, edge: curtainState.edge, offsetRatio: curtainState.offsetRatio };
}

function curtainSnapTo(edge, offsetRatio) {
  if (CURTAIN_EDGES.has(edge)) curtainState.edge = edge;
  if (typeof offsetRatio === 'number' && Number.isFinite(offsetRatio)) {
    curtainState.offsetRatio = Math.max(0.05, Math.min(0.95, offsetRatio));
  }
  saveCurtainPrefs();
  const wa = curtainWorkArea(curtainBarWin && curtainBarWin.isVisible() ? curtainBarWin : mainWindow);
  const barRect = curtainBarRect(curtainState.edge, curtainState.offsetRatio, wa);
  if (curtainState.collapsed && curtainBarWin && !curtainBarWin.isDestroyed()) {
    try { curtainBarWin.setBounds(barRect); } catch { /* ignore */ }
  } else if (curtainState.enabled && !curtainState.collapsed && mainWindow && !mainWindow.isDestroyed()) {
    const exp = curtainExpandedRect(curtainState.edge, curtainState.offsetRatio, wa, curtainState.expandedBounds);
    curtainState.expandedBounds = exp;
    try { mainWindow.setBounds(exp); } catch { /* ignore */ }
  }
  curtainSend();
  return { ok: true, edge: curtainState.edge, offsetRatio: curtainState.offsetRatio, barBounds: barRect };
}

function curtainToggle() {
  if (!mainWindow || mainWindow.isDestroyed() || !curtainState.enabled) {
    return { ok: false, enabled: curtainState.enabled, collapsed: curtainState.collapsed, edge: curtainState.edge };
  }
  if (!curtainState.collapsed) {
    let curBounds = null;
    try { curBounds = mainWindow.getBounds(); curtainState.expandedBounds = curBounds; } catch { /* ignore */ }
    const wa = curtainWorkArea(mainWindow);
    // 2.8.0 若用户在展开状态下移动了主窗口位置，收起时自动贴靠离当前窗口最近的屏幕边缘与对应比例
    if (curBounds && wa && wa.width > 0 && wa.height > 0) {
      const cx = curBounds.x + curBounds.width / 2;
      const cy = curBounds.y + curBounds.height / 2;
      const dTop = Math.max(0, curBounds.y - wa.y);
      const dBot = Math.max(0, (wa.y + wa.height) - (curBounds.y + curBounds.height));
      const dLeft = Math.max(0, curBounds.x - wa.x);
      const dRight = Math.max(0, (wa.x + wa.width) - (curBounds.x + curBounds.width));
      const edges = [
        { edge: 'top', d: dTop },
        { edge: 'bottom', d: dBot },
        { edge: 'left', d: dLeft },
        { edge: 'right', d: dRight }
      ].sort((a, b) => a.d - b.d);
      const best = edges[0].edge;
      const ratio = (best === 'left' || best === 'right')
        ? (cy - wa.y) / wa.height
        : (cx - wa.x) / wa.width;
      curtainState.edge = best;
      curtainState.offsetRatio = Math.max(0.08, Math.min(0.92, ratio));
      saveCurtainPrefs();
    }
    const barRect = curtainBarRect(curtainState.edge, curtainState.offsetRatio, wa);
    curtainState.collapsed = true;
    try {
      const bar = ensureCurtainBar();
      bar.setBounds(barRect);
      bar.setAlwaysOnTop(true, 'screen-saver');
      bar.showInactive();
      mainWindow.hide();
    } catch { /* ignore */ }
    ensureGlobalDawShortcutsRegistered();
    curtainSend();
    return { ok: true, enabled: true, collapsed: true, edge: curtainState.edge, offsetRatio: curtainState.offsetRatio, barBounds: barRect };
  }
  const wa = curtainWorkArea(curtainBarWin || mainWindow);
  const exp = curtainExpandedRect(curtainState.edge, curtainState.offsetRatio, wa, curtainState.expandedBounds);
  curtainState.expandedBounds = exp;
  curtainState.collapsed = false;
  hideCurtainBar();
  try {
    mainWindow.setResizable(true);
    mainWindow.setMinimumSize(880, 520);
    setTitleBarOverlayHeight(themeOverlay.height || 42);
    mainWindow.setBounds(exp);
    mainWindow.setAlwaysOnTop(true, 'floating');
    mainWindow.show();
    mainWindow.focus();
  } catch { /* ignore */ }
  curtainSend();
  safeRepaint([0, 100]);
  return { ok: true, enabled: true, collapsed: false, edge: curtainState.edge, offsetRatio: curtainState.offsetRatio, bounds: exp };
}

// ===========================================================================
// 3.1.0 文件夹增量同步（folder:diff-scan）+ 单目录可选防抖实时监控（folder:watch-set）
// ===========================================================================
const activeFolderWatchers = new Map(); // normRoot -> { watcher, rootDir, categoryId, timers: Map }

function normDirKey(p) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase();
}

function isWatchableAudioFile(name) {
  if (!name || name.startsWith('._') || name.startsWith('.')) return false;
  return AUDIO_EXT_SET.has(path.extname(name).toLowerCase());
}

async function walkFolderAudioDiff(rootDir, knownLowerSet, maxFiles = 50000) {
  const added = [];
  const diskLowerSet = new Set();
  const stack = [rootDir];
  while (stack.length && added.length < maxFiles) {
    const dir = stack.pop();
    let entries;
    try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); }
    catch { continue; }
    for (const ent of entries) {
      if (!ent || !ent.name || ent.name.startsWith('.') || ent.name.startsWith('._')) continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && isWatchableAudioFile(ent.name)) {
        const key = full.toLowerCase();
        diskLowerSet.add(key);
        if (!knownLowerSet.has(key)) {
          try {
            const st = await fs.promises.stat(full);
            if (st.isFile() && st.size > 0) {
              const relDir = path.relative(rootDir, dir);
              added.push({
                path: full,
                name: ent.name,
                dir,
                relDir: relDir && relDir !== '.' ? relDir : '',
                size: st.size,
                mtimeMs: st.mtimeMs
              });
            }
          } catch { /* skip unreadable */ }
        }
      }
    }
  }
  return { added, diskLowerSet };
}

function closeFolderWatcher(normKey) {
  const rec = activeFolderWatchers.get(normKey);
  if (!rec) return;
  for (const t of rec.timers.values()) clearTimeout(t);
  rec.timers.clear();
  try { rec.watcher.close(); } catch { /* ignore */ }
  activeFolderWatchers.delete(normKey);
}

ipcMain.handle('folder:diff-scan', async (_e, opts) => {
  try {
    const rootDir = String(opts?.rootDir || '').trim();
    if (!rootDir) return { ok: false, error: 'missing-root' };
    try {
      const st = await fs.promises.stat(rootDir);
      if (!st.isDirectory()) return { ok: false, error: 'not-directory' };
    } catch {
      return { ok: false, error: 'folder-unavailable' };
    }
    const knownPaths = Array.isArray(opts?.knownPaths) ? opts.knownPaths : [];
    const knownLower = new Set(knownPaths.map((p) => String(p || '').toLowerCase()));
    const { added, diskLowerSet } = await walkFolderAudioDiff(rootDir, knownLower, Number(opts?.maxFiles) || 50000);
    const missing = [];
    for (const kp of knownPaths) {
      if (!kp) continue;
      const realLower = String(kp).replace(/#sub:.*$/i, '').toLowerCase();
      if (!diskLowerSet.has(realLower)) missing.push(kp);
    }
    return { ok: true, rootDir, added, missing };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('folder:watch-set', async (_e, opts) => {
  try {
    const rootDir = String(opts?.rootDir || '').trim();
    const categoryId = String(opts?.categoryId || '').trim();
    const enabled = !!opts?.enabled;
    if (!rootDir) return { ok: false, error: 'missing-root' };
    const key = normDirKey(rootDir);
    closeFolderWatcher(key);
    if (!enabled) return { ok: true, watching: false, rootDir };
    try {
      const st = await fs.promises.stat(rootDir);
      if (!st.isDirectory()) return { ok: false, error: 'not-directory' };
    } catch {
      return { ok: false, error: 'folder-unavailable' };
    }
    const timers = new Map();
    const scheduleVerify = (fullPath, attempt = 0) => {
      if (attempt >= 10) return;
      const fpKey = fullPath.toLowerCase();
      const prev = timers.get(fpKey);
      if (prev) clearTimeout(prev);
      timers.set(fpKey, setTimeout(async () => {
        timers.delete(fpKey);
        try {
          const st1 = await fs.promises.stat(fullPath);
          if (!st1.isFile() || st1.size <= 0) return;
          // 等 250ms 二次确认文件大小稳定，避免拷盘写到一半就入库
          await new Promise((r) => setTimeout(r, 250));
          const st2 = await fs.promises.stat(fullPath);
          if (!st2.isFile() || st2.size !== st1.size) { scheduleVerify(fullPath, attempt + 1); return; }
          const dir = path.dirname(fullPath);
          const relDir = path.relative(rootDir, dir);
          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('folder:watch-event', {
              kind: 'add',
              rootDir,
              categoryId,
              file: {
                path: fullPath,
                name: path.basename(fullPath),
                dir,
                relDir: relDir && relDir !== '.' ? relDir : '',
                size: st2.size,
                mtimeMs: st2.mtimeMs
              }
            });
          }
        } catch { /* file vanished or locked, skip */ }
      }, 1400));
    };
    const watcher = fs.watch(rootDir, { recursive: true, persistent: false }, (_ev, relName) => {
      if (!relName) return;
      const str = String(relName);
      const base = path.basename(str);
      if (!isWatchableAudioFile(base)) return;
      scheduleVerify(path.join(rootDir, str), 0);
    });
    watcher.on('error', () => { closeFolderWatcher(key); });
    activeFolderWatchers.set(key, { watcher, rootDir, categoryId, timers });
    return { ok: true, watching: true, rootDir, categoryId };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('folder:watch-list', () => ({
  ok: true,
  list: [...activeFolderWatchers.values()].map((r) => ({ rootDir: r.rootDir, categoryId: r.categoryId }))
}));

ipcMain.handle('window:curtain-set', (_e, opts) => curtainSet(opts && opts.enabled));
ipcMain.handle('window:curtain-toggle', () => curtainToggle());
ipcMain.handle('window:curtain-snap', (_e, opts) => curtainSnapTo(opts && opts.edge, opts && opts.offsetRatio));
ipcMain.handle('window:curtain-bar-drag-start', () => {
  if (!curtainBarWin || curtainBarWin.isDestroyed()) return { ok: false };
  try {
    const pt = screen.getCursorScreenPoint();
    const b = curtainBarWin.getBounds();
    curtainState.dragOffset = { dx: pt.x - b.x, dy: pt.y - b.y, w: b.width, h: b.height };
    return { ok: true };
  } catch { return { ok: false }; }
});
ipcMain.handle('window:curtain-bar-drag-move', () => {
  if (!curtainBarWin || curtainBarWin.isDestroyed() || !curtainState.dragOffset) return { ok: false };
  try {
    const pt = screen.getCursorScreenPoint();
    const wa = screen.getDisplayNearestPoint(pt).workArea;
    const { dx, dy, w, h } = curtainState.dragOffset;
    const x = Math.max(wa.x, Math.min(wa.x + wa.width - w, Math.round(pt.x - dx)));
    const y = Math.max(wa.y, Math.min(wa.y + wa.height - h, Math.round(pt.y - dy)));
    curtainBarWin.setBounds({ x, y, width: w, height: h });
    return { ok: true, x, y };
  } catch { return { ok: false }; }
});
ipcMain.handle('window:curtain-bar-drag-end', () => {
  curtainState.dragOffset = null;
  if (!curtainBarWin || curtainBarWin.isDestroyed()) return { ok: false };
  try {
    const pt = screen.getCursorScreenPoint();
    const b = curtainBarWin.getBounds();
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const wa = screen.getDisplayNearestPoint(pt).workArea;
    const dists = [
      { edge: 'top', d: Math.abs(cy - wa.y) },
      { edge: 'bottom', d: Math.abs(wa.y + wa.height - cy) },
      { edge: 'left', d: Math.abs(cx - wa.x) },
      { edge: 'right', d: Math.abs(wa.x + wa.width - cx) }
    ].sort((a, b2) => a.d - b2.d);
    const edge = dists[0].edge;
    const ratio = (edge === 'left' || edge === 'right')
      ? (cy - wa.y) / Math.max(1, wa.height)
      : (cx - wa.x) / Math.max(1, wa.width);
    return curtainSnapTo(edge, ratio);
  } catch { return { ok: false }; }
});
ipcMain.handle('window:curtain-state', () => ({
  ok: true,
  enabled: curtainState.enabled,
  collapsed: curtainState.collapsed,
  edge: curtainState.edge,
  offsetRatio: curtainState.offsetRatio,
  light: isThemeColorLight(themeOverlay.color),
  barVisible: !!(curtainBarWin && !curtainBarWin.isDestroyed() && curtainBarWin.isVisible()),
  barBounds: curtainBarWin && !curtainBarWin.isDestroyed() ? curtainBarWin.getBounds() : null
}));

// ===========================================================================
// Agent 接入（OpenAI 兼容的 /chat/completions）
//
// 密钥不写进 library.json（那份文件用户会拷来拷去），单独放 data\agent.json，
// 能用系统钥匙串加密就加密（safeStorage），拿不到再加个明文兜底。
// 渲染进程只拿到 hasKey，永远看不到 key 本身。
// ===========================================================================
// 2.1.10 跨版本加密配置自动继承（IS_ISOLATED_DATA_DIR 已在文件顶层定义）
function sharedConfigDir() {
  return path.join(app.getPath('appData'), 'SoundBin', 'shared');
}
function readSharedJson(fileName) {
  if (IS_ISOLATED_DATA_DIR) return null;
  try {
    const p = path.join(sharedConfigDir(), fileName);
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { return null; }
}
function writeSharedJson(fileName, obj) {
  if (IS_ISOLATED_DATA_DIR) return;
  try {
    const dir = sharedConfigDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, fileName), JSON.stringify(obj, null, 2), 'utf8');
  } catch { /* 共享目录写失败不影响当前便携目录保存 */ }
}

function vaultDir() {
  return IS_ISOLATED_DATA_DIR ? userDataDir() : sharedConfigDir();
}
function encryptKeyInto(rec, plain) {
  const k = String(plain || '').trim();
  if (!k) return;
  const v = vault.encryptSecret(k, vaultDir());
  if (v) {
    rec.keyVault = v;
    delete rec.keyEnc;
    delete rec.keyPlain;
    delete rec.keyStorageWarning;
    return;
  }
  const vs = typeof vault.getVaultStatus === 'function' ? vault.getVaultStatus() : null;
  if (vs && vs.warning) {
    uiLog(`[vault] ${vs.warning.code}: ${vs.warning.message}`);
  }
  if (safeStorage.isEncryptionAvailable()) {
    try {
      rec.keyEnc = safeStorage.encryptString(k).toString('base64');
      delete rec.keyPlain;
      delete rec.keyVault;
      if (vs && vs.warning) rec.keyStorageWarning = vs.warning.code;
      else delete rec.keyStorageWarning;
      return;
    } catch { /* fallback */ }
  }
  // 3.7.0 严禁静默落盘明文密钥：DPAPI 与 safeStorage 均不可用时显式记录告警并拒绝写入明文
  delete rec.keyEnc;
  delete rec.keyVault;
  delete rec.keyPlain;
  rec.keyStorageWarning = (vs && vs.warning && vs.warning.code) || 'encryption-unavailable';
  uiLog(`[vault] refused plaintext key fallback (${rec.keyStorageWarning})`);
}
function resolveKeyInfo(rec) {
  return vault.resolveSecret(rec, vaultDir(), safeStorage);
}

function agentConfigPath() {
  return path.join(app.getPath('userData'), 'agent.json');
}

function readAgentFile() {
  try {
    const localPath = agentConfigPath();
    if (fs.existsSync(localPath)) {
      const localObj = JSON.parse(fs.readFileSync(localPath, 'utf8')) || {};
      if (localObj.keyVault || localObj.keyEnc || localObj.keyPlain || localObj.baseUrl) return localObj;
    }
  } catch { /* fall through */ }
  const shared = readSharedJson('agent.json');
  if (shared && (shared.keyVault || shared.keyEnc || shared.keyPlain || shared.baseUrl)) {
    try {
      fs.mkdirSync(path.dirname(agentConfigPath()), { recursive: true });
      fs.writeFileSync(agentConfigPath(), JSON.stringify(shared, null, 2), 'utf8');
    } catch { /* ignore */ }
    return shared;
  }
  return {};
}

function agentKey() {
  const cfg = readAgentFile();
  const info = resolveKeyInfo(cfg);
  if (info.key && info.migrated && !cfg.keyVault) {
    try {
      encryptKeyInto(cfg, info.key);
      fs.mkdirSync(path.dirname(agentConfigPath()), { recursive: true });
      fs.writeFileSync(agentConfigPath(), JSON.stringify(cfg, null, 2), 'utf8');
      writeSharedJson('agent.json', cfg);
    } catch { /* ignore */ }
  }
  return info.key;
}

function agentPublic() {
  const cfg = readAgentFile();
  const info = resolveKeyInfo(cfg);
  const key = info.key;
  return {
    baseUrl: typeof cfg.baseUrl === 'string' ? cfg.baseUrl : '',
    model: typeof cfg.model === 'string' ? cfg.model : '',
    temperature: Number.isFinite(cfg.temperature) ? cfg.temperature : 0.3,
    hasKey: !!key,
    keyUnreadable: !!info.unreadable,
    // 只回尾号，用来确认「上次那个 key 还记得」，明文一律不出主进程
    keyTail: key ? key.slice(-4) : '',
    hasPlainKey: !!cfg.keyPlain
  };
}

ipcMain.handle('agent:config-load', () => agentPublic());

ipcMain.handle('agent:config-save', (_e, payload) => {
  const cur = readAgentFile();
  const next = {
    baseUrl: typeof payload?.baseUrl === 'string' ? payload.baseUrl.trim() : (cur.baseUrl || ''),
    model: typeof payload?.model === 'string' ? payload.model.trim() : (cur.model || ''),
    temperature: Number.isFinite(Number(payload?.temperature)) ? Number(payload.temperature) : (cur.temperature ?? 0.3),
    keyVault: cur.keyVault,
    keyEnc: cur.keyEnc,
    keyPlain: cur.keyPlain
  };

  if (payload && Object.prototype.hasOwnProperty.call(payload, 'apiKey')) {
    const k = payload.apiKey;
    if (k === null) {
      delete next.keyVault;
      delete next.keyEnc;
      delete next.keyPlain;
    } else if (typeof k === 'string' && k.trim()) {
      encryptKeyInto(next, k.trim());
    }
  }

  try {
    fs.mkdirSync(path.dirname(agentConfigPath()), { recursive: true });
    fs.writeFileSync(agentConfigPath(), JSON.stringify(next, null, 2), 'utf8');
    writeSharedJson('agent.json', next);
    // 改的是「当前生效」这一套，顺带把它在配置列表里的那份也更新掉
    try {
      const file = ensureProfilesSeed();
      if (file.active) {
        const profiles = file.profiles.map((p) => (p.id === file.active
          ? { ...p, baseUrl: next.baseUrl, model: next.model, temperature: next.temperature, keyVault: next.keyVault, keyEnc: next.keyEnc, keyPlain: next.keyPlain }
          : p));
        writeProfilesFile({ active: file.active, profiles });
      }
    } catch { /* 配置列表坏掉不该挡住保存 */ }
    return { ok: true, ...agentPublic() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// ---------------------------------------------------------------------------
// 多套 AI 配置（不同厂家的 key / 模型各存一套，随时切换）
//
// agent.json 仍然是「当前生效的那一套」（所有请求都读它），另外用
// agent-profiles.json 存若干具名配置；切换 = 把选中的那套覆盖进 agent.json。
// ---------------------------------------------------------------------------
function agentProfilesPath() {
  return path.join(app.getPath('userData'), 'agent-profiles.json');
}

function readProfilesFile() {
  try {
    const p = agentProfilesPath();
    if (fs.existsSync(p)) {
      const obj = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      if (Array.isArray(obj.profiles) && obj.profiles.length) {
        return { active: typeof obj.active === 'string' ? obj.active : '', profiles: obj.profiles };
      }
    }
  } catch { /* fall through */ }
  const shared = readSharedJson('agent-profiles.json');
  if (shared && Array.isArray(shared.profiles) && shared.profiles.length) {
    try {
      fs.mkdirSync(path.dirname(agentProfilesPath()), { recursive: true });
      fs.writeFileSync(agentProfilesPath(), JSON.stringify(shared, null, 2), 'utf8');
    } catch { /* ignore */ }
    return { active: typeof shared.active === 'string' ? shared.active : '', profiles: shared.profiles };
  }
  return { active: '', profiles: [] };
}

function writeProfilesFile(obj) {
  fs.mkdirSync(path.dirname(agentProfilesPath()), { recursive: true });
  fs.writeFileSync(agentProfilesPath(), JSON.stringify(obj, null, 2), 'utf8');
  writeSharedJson('agent-profiles.json', obj);
}

// 2.1.10 跨版本共享外观/偏好（绝不含任何密钥与大库）+ 一键导出/导入配置 JSON
ipcMain.handle('prefs:load-shared', () => {
  const data = readSharedJson('ui-prefs.json');
  return { ok: true, isolated: IS_ISOLATED_DATA_DIR, prefs: data && typeof data === 'object' ? data : null };
});
ipcMain.handle('prefs:save-shared', (_e, prefs) => {
  if (!prefs || typeof prefs !== 'object') return { ok: false };
  writeSharedJson('ui-prefs.json', { version: 1, updatedAt: Date.now(), prefs });
  return { ok: true, isolated: IS_ISOLATED_DATA_DIR };
});
ipcMain.handle('prefs:export-file', async (_e, prefs) => {
  const res = await dialog.showSaveDialog(mainWindow, {
    title: mTr('dlg.exportPrefs'),
    defaultPath: `SoundBin-prefs-${new Date().toISOString().slice(0, 10)}.json`,
    filters: [{ name: mTr('dlg.filterPrefs'), extensions: ['json'] }]
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };
  try {
    const doc = { app: 'SoundBin', kind: 'ui-prefs', version: 1, exportedAt: new Date().toISOString(), prefs: prefs || {} };
    fs.writeFileSync(res.filePath, JSON.stringify(doc, null, 2), 'utf8');
    return { ok: true, path: res.filePath };
  } catch (err) { return { ok: false, error: String(err) }; }
});
ipcMain.handle('prefs:import-file', async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: mTr('dlg.importPrefs'),
    properties: ['openFile'],
    filters: [{ name: mTr('dlg.filterPrefs'), extensions: ['json'] }]
  });
  if (res.canceled || !res.filePaths?.[0]) return { ok: false, canceled: true };
  try {
    const raw = JSON.parse(fs.readFileSync(res.filePaths[0], 'utf8'));
    const prefs = raw && raw.prefs && typeof raw.prefs === 'object' ? raw.prefs : (raw && typeof raw === 'object' ? raw : null);
    if (!prefs) return mainErr('ERR_INVALID_PREFS');
    return { ok: true, prefs };
  } catch (err) { return { ok: false, error: String(err) }; }
});

function profileKey(p) {
  return resolveKeyInfo(p).key;
}

function profilePublic(p) {
  const info = resolveKeyInfo(p);
  const key = info.key;
  return {
    id: String(p.id || ''),
    name: String(p.name || ''),
    baseUrl: String(p.baseUrl || ''),
    model: String(p.model || ''),
    temperature: Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.3,
    hasKey: !!key,
    keyUnreadable: !!info.unreadable,
    keyTail: key ? key.slice(-4) : ''
  };
}

/** 老用户只有 agent.json：第一次打开时把它搬成一套叫「默认」的配置。 */
function ensureProfilesSeed() {
  const file = readProfilesFile();
  if (file.profiles.length) {
    let changed = false;
    for (const p of file.profiles) {
      if (!p.keyVault && (p.keyEnc || p.keyPlain)) {
        const info = resolveKeyInfo(p);
        if (info.key && info.migrated) { encryptKeyInto(p, info.key); changed = true; }
      }
    }
    if (changed) { try { writeProfilesFile(file); } catch { /* ignore */ } }
    return file;
  }
  const cfg = readAgentFile();
  if (!cfg.baseUrl && !cfg.model && !cfg.keyVault && !cfg.keyEnc && !cfg.keyPlain) return file;
  const id = 'p' + Date.now().toString(36);
  const k = agentKey();
  const seeded = {
    id,
    name: (cfg.model || '默认配置') + (k ? '（' + k.slice(-4) + '）' : ''),
    baseUrl: cfg.baseUrl || '',
    model: cfg.model || '',
    temperature: Number.isFinite(cfg.temperature) ? cfg.temperature : 0.3,
    keyVault: cfg.keyVault,
    keyEnc: cfg.keyEnc,
    keyPlain: cfg.keyPlain
  };
  const next = { active: id, profiles: [seeded] };
  try { writeProfilesFile(next); } catch { /* 写不了就算了，不影响主流程 */ }
  return next;
}

function profilesPublic() {
  const file = ensureProfilesSeed();
  return { active: file.active, profiles: file.profiles.map(profilePublic) };
}

/** 把某套配置写成 agent.json（保留另一套的密钥形式不变）。 */
function activateProfile(id) {
  const file = ensureProfilesSeed();
  const p = file.profiles.find((x) => x.id === id);
  if (!p) return mainErr('ERR_PROFILE_NOT_FOUND');
  const next = {
    baseUrl: p.baseUrl || '',
    model: p.model || '',
    temperature: Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.3
  };
  if (p.keyVault) next.keyVault = p.keyVault;
  if (p.keyEnc) next.keyEnc = p.keyEnc;
  if (p.keyPlain) next.keyPlain = p.keyPlain;
  fs.mkdirSync(path.dirname(agentConfigPath()), { recursive: true });
  fs.writeFileSync(agentConfigPath(), JSON.stringify(next, null, 2), 'utf8');
  writeSharedJson('agent.json', next);
  writeProfilesFile({ active: id, profiles: file.profiles });
  return { ok: true, ...agentPublic(), profiles: profilesPublic() };
}

ipcMain.handle('agent:profiles', () => profilesPublic());

ipcMain.handle('agent:profile-activate', (_e, payload) => {
  try {
    const r = activateProfile(String(payload?.id || ''));
    return r.ok ? { ...r, ...profilesPublic() } : r;
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('agent:profile-save', (_e, payload) => {
  try {
    const file = ensureProfilesSeed();
    let id = String(payload?.id || '');
    // 没给 id 时先按名字找：同一个名字再存一次就是改它，而不是又添一条一模一样的
    if (!id) {
      const wantName = String(payload?.name || '').trim();
      const same = wantName ? file.profiles.find((x) => String(x.name || '').trim() === wantName) : null;
      id = same ? same.id : 'p' + Date.now().toString(36);
    }
    const name = String(payload?.name || '').trim() || '未命名配置';
    const baseUrl = String(payload?.baseUrl || '').trim();
    const model = String(payload?.model || '').trim();
    const temperature = Number.isFinite(Number(payload?.temperature)) ? Number(payload.temperature) : 0.3;
    const exist = file.profiles.find((x) => x.id === id);
    const rec = {
      id,
      name,
      baseUrl,
      model,
      temperature,
      keyVault: exist ? exist.keyVault : undefined,
      keyEnc: exist ? exist.keyEnc : undefined,
      keyPlain: exist ? exist.keyPlain : undefined
    };
    const apiKey = payload?.apiKey;
    if (typeof apiKey === 'string' && apiKey.trim()) {
      encryptKeyInto(rec, apiKey.trim());
    }
    const profiles = file.profiles.filter((x) => x.id !== id);
    profiles.unshift(rec);
    writeProfilesFile({ active: id, profiles });
    const applied = activateProfile(id);
    if (!applied.ok) return applied;
    return { ok: true, id, ...applied, ...profilesPublic() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('agent:profile-delete', (_e, payload) => {
  try {
    const file = ensureProfilesSeed();
    const id = String(payload?.id || '');
    const profiles = file.profiles.filter((x) => x.id !== id);
    const active = file.active === id ? (profiles[0] ? profiles[0].id : '') : file.active;
    writeProfilesFile({ active, profiles });
    if (active) activateProfile(active);
    else {
      try { fs.unlinkSync(agentConfigPath()); } catch { /* 没有就算了 */ }
    }
    return { ok: true, ...profilesPublic() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// ---------------------------------------------------------------------------
// 3.6.0 多 Agent 分工协作路由（识图 / 翻译扩词 / 精选排序）+ CodeBuddy 本地 HTTP
// ---------------------------------------------------------------------------
function agentRolesPath() {
  return path.join(app.getPath('userData'), 'agent-roles.json');
}

const VALID_EFFORTS = new Set(['auto', 'off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

function normalizeAgentRoles(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const cleanSpec = (v) => String(v || '').trim().slice(0, 140);
  const rawEff = String(s.effort || 'auto').trim().toLowerCase();
  return {
    enabled: !!s.enabled,
    vision: cleanSpec(s.vision),
    expand: cleanSpec(s.expand),
    rank: cleanSpec(s.rank),
    effort: VALID_EFFORTS.has(rawEff) ? rawEff : 'auto',
    codebuddyUrl: String(s.codebuddyUrl || '').trim() || `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`
  };
}

function readAgentRoles() {
  try {
    const p = agentRolesPath();
    if (fs.existsSync(p)) return normalizeAgentRoles(JSON.parse(fs.readFileSync(p, 'utf8')));
  } catch { /* fall through */ }
  const shared = readSharedJson('agent-roles.json');
  if (shared) return normalizeAgentRoles(shared);
  return normalizeAgentRoles({});
}

function writeAgentRoles(roles) {
  const clean = normalizeAgentRoles(roles);
  fs.mkdirSync(path.dirname(agentRolesPath()), { recursive: true });
  fs.writeFileSync(agentRolesPath(), JSON.stringify(clean, null, 2), 'utf8');
  writeSharedJson('agent-roles.json', clean);
  return clean;
}

ipcMain.handle('agent:roles-load', () => ({ ok: true, ...readAgentRoles() }));

ipcMain.handle('agent:roles-save', (_e, payload) => {
  try {
    const cur = readAgentRoles();
    const saved = writeAgentRoles({ ...cur, ...(payload && typeof payload === 'object' ? payload : {}) });
    return { ok: true, ...saved };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('codebuddy:status', async (_e, payload) => {
  try {
    const roles = readAgentRoles();
    const cfg = agentPublic();
    const url = (payload && payload.baseUrl)
      || (codebuddy.isCodeBuddyUrl(cfg.baseUrl) ? cfg.baseUrl : '')
      || roles.codebuddyUrl
      || `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`;
    return await codebuddy.getStatusAndModels(url, { forceRefresh: !!(payload && payload.forceRefresh) });
  } catch (err) {
    return { ok: false, error: String(err), models: [] };
  }
});

ipcMain.handle('codebuddy:stop', () => {
  try { codebuddy.stopServer(); return { ok: true }; } catch (err) { return { ok: false, error: String(err) }; }
});

ipcMain.handle('local-agents:scan', async (_e, payload) => {
  try {
    const agents = await localAgents.scanLocalAgents({ force: !!(payload && payload.forceRefresh) });
    return { ok: true, agents };
  } catch (err) {
    return { ok: false, agents: [], error: String(err) };
  }
});

ipcMain.handle('local-agents:models', async (_e, payload) => {
  try {
    const cliId = String(payload && payload.cliId || '').trim().toLowerCase();
    if (!cliId) return { ok: false, models: [], error: 'missing cliId' };
    return await localAgents.getCliModels(cliId, { force: !!(payload && payload.forceRefresh) });
  } catch (err) {
    return { ok: false, models: [], error: String(err) };
  }
});

// ---------------------------------------------------------------------------
// 3.6.0 / 3.7.0 独立本机 CLI 配置与引擎模式（api | cli），切换 CLI 时绝不修改/删除云端 API 配置
// ---------------------------------------------------------------------------
function agentCliPath() {
  return path.join(app.getPath('userData'), 'agent-cli.json');
}

const VALID_CLI_IDS = ['codebuddy', 'antigravity', 'claude', 'codex', 'gemini'];

function normalizeAgentCli(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const mode = s.mode === 'cli' ? 'cli' : 'api';
  const cliId = VALID_CLI_IDS.includes(s.cliId) ? s.cliId : 'codebuddy';
  const defModels = {
    codebuddy: 'hy4flash-free',
    antigravity: 'gemini-4-hydrogen',
    claude: 'sonnet',
    codex: 'gpt-5.4',
    gemini: 'gemini-2.5-flash'
  };
  const stripAgyEffort = (m) => String(m || '').trim().replace(/-(low|medium|high|xhigh)$/i, '');
  const modelsByCli = { ...defModels };
  if (s.modelsByCli && typeof s.modelsByCli === 'object') {
    for (const k of VALID_CLI_IDS) {
      if (typeof s.modelsByCli[k] === 'string' && s.modelsByCli[k].trim()) {
        modelsByCli[k] = k === 'antigravity' ? stripAgyEffort(s.modelsByCli[k]) : s.modelsByCli[k].trim();
      }
    }
  }
  const rawModel = String(s.cliModel || modelsByCli[cliId] || defModels[cliId] || '').trim();
  const cliModel = cliId === 'antigravity' ? stripAgyEffort(rawModel) : rawModel;
  if (cliModel) modelsByCli[cliId] = cliModel;
  return {
    mode,
    cliId,
    cliModel,
    cliUrl: String(s.cliUrl || '').trim() || `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`,
    modelsByCli
  };
}

function readAgentCli() {
  try {
    const p = agentCliPath();
    if (fs.existsSync(p)) return normalizeAgentCli(JSON.parse(fs.readFileSync(p, 'utf8')));
  } catch { /* fall through */ }
  const shared = readSharedJson('agent-cli.json');
  if (shared) return normalizeAgentCli(shared);
  // 兼容旧版：若之前把 codebuddy:// 或 cli:// 存进了 agent.json，自动迁出到独立 CLI 配置并恢复 API 配置
  const legacy = agentPublic();
  if (codebuddy.isCodeBuddyUrl(legacy.baseUrl) || localAgents.isCliUrl(legacy.baseUrl)) {
    const isCb = codebuddy.isCodeBuddyUrl(legacy.baseUrl);
    const cliId = isCb ? 'codebuddy' : localAgents.cliIdFromUrl(legacy.baseUrl);
    const migrated = normalizeAgentCli({
      mode: 'cli',
      cliId,
      cliModel: legacy.model || '',
      cliUrl: isCb ? legacy.baseUrl : undefined
    });
    try {
      writeAgentCli(migrated);
      const pf = ensureProfilesSeed();
      const apiProfs = pf.profiles.filter((x) => !codebuddy.isCodeBuddyUrl(x.baseUrl) && !localAgents.isCliUrl(x.baseUrl));
      if (apiProfs.length) activateProfile(apiProfs[0].id);
    } catch { /* ignore */ }
    return migrated;
  }
  return normalizeAgentCli({});
}

function writeAgentCli(cfg) {
  const clean = normalizeAgentCli(cfg);
  fs.mkdirSync(path.dirname(agentCliPath()), { recursive: true });
  fs.writeFileSync(agentCliPath(), JSON.stringify(clean, null, 2), 'utf8');
  writeSharedJson('agent-cli.json', clean);
  return clean;
}

ipcMain.handle('agent:cli-load', () => ({ ok: true, ...readAgentCli() }));

ipcMain.handle('agent:cli-save', (_e, payload) => {
  try {
    const cur = readAgentCli();
    const patch = payload && typeof payload === 'object' ? payload : {};
    const nextCliId = VALID_CLI_IDS.includes(patch.cliId) ? patch.cliId : cur.cliId;
    const modelsByCli = { ...(cur.modelsByCli || {}), ...(patch.modelsByCli && typeof patch.modelsByCli === 'object' ? patch.modelsByCli : {}) };
    const nextModel = typeof patch.cliModel === 'string' && patch.cliModel.trim()
      ? patch.cliModel.trim()
      : (modelsByCli[nextCliId] || '');
    if (nextModel) modelsByCli[nextCliId] = nextModel;
    const saved = writeAgentCli({
      ...cur,
      ...patch,
      cliId: nextCliId,
      cliModel: nextModel,
      modelsByCli
    });
    return { ok: true, ...saved };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// ---------------------------------------------------------------------------
// 音频生成（云端 AI）：和 Agent 一样，key 只留在主进程，可以存多套命名配置。
//
// 支持三种：Stability（Stable Audio）、ElevenLabs（SFX）、自定义（POST JSON，
// 返回二进制音频或 {audio|audio_base64|data} 的 base64）。生成结果落到
// %APPDATA%\SoundBin\generated\，由渲染层「入库」再进清单。
// ---------------------------------------------------------------------------
const GEN_DEFAULTS = {
  stability: {
    name: 'Stability',
    endpoint: 'https://api.stability.ai',
    model: 'stable-audio-2'
  },
  elevenlabs: {
    name: 'ElevenLabs',
    endpoint: 'https://api.elevenlabs.io',
    model: 'sound-generation'
  },
  custom: {
    name: '自定义',
    endpoint: '',
    model: ''
  }
};

function genProfilesPath() {
  return path.join(app.getPath('userData'), 'gen-profiles.json');
}

function readGenFile() {
  try {
    const p = genProfilesPath();
    if (fs.existsSync(p)) {
      const obj = JSON.parse(fs.readFileSync(p, 'utf8')) || {};
      if (Array.isArray(obj.profiles) && obj.profiles.length) {
        let changed = false;
        for (const rec of obj.profiles) {
          if (!rec.keyVault && (rec.keyEnc || rec.keyPlain)) {
            const info = resolveKeyInfo(rec);
            if (info.key && info.migrated) { encryptKeyInto(rec, info.key); changed = true; }
          }
        }
        const out = { active: typeof obj.active === 'string' ? obj.active : '', profiles: obj.profiles };
        if (changed) { try { writeGenFile(out); } catch { /* ignore */ } }
        return out;
      }
    }
  } catch { /* fall through */ }
  const shared = readSharedJson('gen-profiles.json');
  if (shared && Array.isArray(shared.profiles) && shared.profiles.length) {
    const out = { active: typeof shared.active === 'string' ? shared.active : '', profiles: shared.profiles };
    try {
      fs.mkdirSync(path.dirname(genProfilesPath()), { recursive: true });
      fs.writeFileSync(genProfilesPath(), JSON.stringify(out, null, 2), 'utf8');
    } catch { /* ignore */ }
    return out;
  }
  return { active: '', profiles: [] };
}

function writeGenFile(obj) {
  fs.mkdirSync(path.dirname(genProfilesPath()), { recursive: true });
  fs.writeFileSync(genProfilesPath(), JSON.stringify(obj, null, 2), 'utf8');
  writeSharedJson('gen-profiles.json', obj);
}

function genKey(p) {
  return resolveKeyInfo(p).key;
}

function genPublic(p) {
  const info = resolveKeyInfo(p);
  const key = info.key;
  const provider = String(p.provider || 'stability');
  const defaults = GEN_DEFAULTS[provider] || GEN_DEFAULTS.stability;
  return {
    id: String(p.id || ''),
    name: String(p.name || defaults.name),
    provider,
    endpoint: String(p.endpoint || defaults.endpoint || ''),
    model: String(p.model || defaults.model || ''),
    hasKey: !!key,
    keyUnreadable: !!info.unreadable,
    keyTail: key ? key.slice(-4) : ''
  };
}

function genProfilesPublic() {
  const file = readGenFile();
  const active = file.profiles.find((x) => x.id === file.active) || file.profiles[0] || null;
  return {
    providers: Object.entries(GEN_DEFAULTS).map(([id, d]) => ({ id, name: d.name, endpoint: d.endpoint, model: d.model })),
    active: file.active,
    profiles: file.profiles.map(genPublic),
    current: active ? genPublic(active) : null
  };
}

ipcMain.handle('gen:profiles', () => genProfilesPublic());

ipcMain.handle('gen:profile-save', (_e, payload) => {
  try {
    const file = readGenFile();
    let id = String(payload?.id || '');
    const name = String(payload?.name || '').trim();
    if (!id) {
      const same = name ? file.profiles.find((x) => String(x.name || '').trim() === name) : null;
      id = same ? same.id : 'g' + Date.now().toString(36);
    }
    const provider = GEN_DEFAULTS[payload?.provider] ? String(payload.provider) : 'stability';
    const defaults = GEN_DEFAULTS[provider];
    const exist = file.profiles.find((x) => x.id === id);
    const rec = {
      id,
      name: name || (exist ? exist.name : defaults.name),
      provider,
      endpoint: String(payload?.endpoint || '').trim() || defaults.endpoint,
      model: String(payload?.model || '').trim() || defaults.model,
      keyVault: exist ? exist.keyVault : undefined,
      keyEnc: exist ? exist.keyEnc : undefined,
      keyPlain: exist ? exist.keyPlain : undefined
    };
    const key = typeof payload?.apiKey === 'string' ? payload.apiKey.trim() : '';
    if (payload?.apiKey === null) {
      rec.keyVault = undefined;
      rec.keyEnc = undefined;
      rec.keyPlain = undefined;
    } else if (key) {
      encryptKeyInto(rec, key);
    }
    const profiles = exist ? file.profiles.map((x) => (x.id === id ? rec : x)) : [...file.profiles, rec];
    writeGenFile({ active: file.active || id, profiles });
    return { ok: true, ...genProfilesPublic() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('gen:profile-activate', (_e, payload) => {
  try {
    const file = readGenFile();
    const id = String(payload?.id || '');
    if (!file.profiles.find((x) => x.id === id)) return mainErr('ERR_PROFILE_NOT_FOUND');
    writeGenFile({ active: id, profiles: file.profiles });
    return { ok: true, ...genProfilesPublic() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('gen:profile-delete', (_e, payload) => {
  try {
    const file = readGenFile();
    const id = String(payload?.id || '');
    const profiles = file.profiles.filter((x) => x.id !== id);
    const active = file.active === id ? (profiles[0] ? profiles[0].id : '') : file.active;
    writeGenFile({ active, profiles });
    return { ok: true, ...genProfilesPublic() };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

/** 取当前生效的一套（含明文 key），只在本文件里用。 */
function genActive() {
  const file = readGenFile();
  const rec = file.profiles.find((x) => x.id === file.active) || file.profiles[0] || null;
  if (!rec) return null;
  return { ...genPublic(rec), key: genKey(rec) };
}

function genExtFor(contentType, url) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('wav')) return '.wav';
  if (ct.includes('mpeg') || ct.includes('mp3')) return '.mp3';
  if (ct.includes('ogg')) return '.ogg';
  if (ct.includes('flac')) return '.flac';
  const m = /\.(wav|mp3|ogg|flac)(\?|$)/i.exec(String(url || ''));
  return m ? '.' + m[1].toLowerCase() : '.mp3';
}

/** 把响应变成音频 Buffer（二进制或 JSON 里的 base64 都认）。 */
async function genReadAudio(res) {
  const ct = res.headers.get('content-type') || '';
  if (/json/i.test(ct)) {
    const obj = await res.json().catch(() => null);
    const b64 = obj && (obj.audio || obj.audio_base64 || obj.data || obj.audioData);
    if (typeof b64 === 'string' && b64.length > 64) {
      const ext = obj.output_format ? '.' + String(obj.output_format).replace(/^\./, '') : '.wav';
      return { buffer: Buffer.from(b64, 'base64'), ext };
    }
    return { buffer: null, ext: '', json: obj };
  }
  const ab = await res.arrayBuffer();
  return { buffer: Buffer.from(ab), ext: genExtFor(ct) };
}

ipcMain.handle('gen:generate', async (_e, payload) => {
  const cfg = genActive();
  if (!cfg) return mainErr('ERR_GEN_NO_CFG');
  if (!cfg.key) return mainErr('ERR_GEN_NO_KEY');

  const prompt = String(payload?.prompt || '').trim();
  if (!prompt) return mainErr('ERR_GEN_EMPTY_PROMPT');
  const seconds = Math.min(180, Math.max(1, Number(payload?.seconds) || 20));
  const saveDir = path.join(app.getPath('userData'), 'generated');
  try { fs.mkdirSync(saveDir, { recursive: true }); } catch { /* ignore */ }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Number(payload?.timeoutMs) || 240000);
  const started = Date.now();
  try {
    let url;
    let headers;
    let body;
    if (cfg.provider === 'stability') {
      const base = String(cfg.endpoint || GEN_DEFAULTS.stability.endpoint).replace(/\/+$/, '');
      url = base + '/v2beta/audio/stable-audio-2/text-to-audio';
      // 这个接口只收 multipart/form-data（JSON 会 400: must be multipart/form-data）
      const form = new FormData();
      form.append('prompt', prompt);
      form.append('duration', String(Math.min(190, Math.max(1, Math.round(seconds)))));
      form.append('steps', '30');
      form.append('cfg_scale', '7');
      form.append('output_format', 'wav');
      form.append('seed', '0');
      headers = { Authorization: 'Bearer ' + cfg.key, Accept: 'audio/*' };
      body = form;
    } else if (cfg.provider === 'elevenlabs') {
      const base = String(cfg.endpoint || GEN_DEFAULTS.elevenlabs.endpoint).replace(/\/+$/, '');
      url = base + '/v1/sound-generation';
      headers = { 'xi-api-key': cfg.key, 'Content-Type': 'application/json' };
      body = JSON.stringify({
        text: prompt,
        duration_seconds: Math.min(22, Math.max(0.5, seconds)),
        prompt_influence: 0.3
      });
    } else {
      url = String(cfg.endpoint || '').trim();
      if (!url) return mainErr('ERR_GEN_NO_ENDPOINT');
      headers = { Authorization: 'Bearer ' + cfg.key, 'Content-Type': 'application/json' };
      body = JSON.stringify({ prompt, seconds, model: cfg.model || undefined, duration: seconds });
    }

    const res = await cloudFetch(url, { method: 'POST', headers, body, signal: ctrl.signal });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let hint = '';
      if (res.status === 401) hint = mTr('ERR_GEN_HTTP_401');
      else if (res.status === 402 || res.status === 429) hint = mTr('ERR_GEN_HTTP_402');
      else if (res.status === 404) hint = mTr('ERR_GEN_HTTP_404');
      else if (res.status === 403 && /content_moderation|flagged|moderation/i.test(text)) {
        return mainErr('ERR_GEN_MODERATION', null, { status: 403 });
      }
      return { ok: false, code: 'ERR_HTTP_' + res.status, error: `HTTP ${res.status}${hint} ${text.slice(0, 300)}`.trim(), status: res.status };
    }
    const got = await genReadAudio(res);
    if (!got.buffer || got.buffer.length < 512) {
      return mainErr('ERR_GEN_NO_AUDIO', { detail: JSON.stringify(got.json || {}).slice(0, 200) });
    }
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const safe = prompt.replace(/[\\/:*?"<>|\s]+/g, '_').slice(0, 24) || 'gen';
    const file = path.join(saveDir, `GEN_${safe}_${stamp}${got.ext}`);
    fs.writeFileSync(file, got.buffer);
    const ms = Date.now() - started;
    // 生成台账：谁、用什么描述、多长、花了多久、产出哪个文件
    genLogStore()
      .push({
        at: Date.now(),
        provider: cfg.provider,
        profile: cfg.name || '',
        model: cfg.model || '',
        prompt: String(prompt).slice(0, 300),
        seconds: seconds,
        file: file,
        bytes: got.buffer.length,
        ms: ms,
      })
      .catch(() => {});
    noteDerived({ child: file, parent: '', kind: 'ai', params: { seconds }, model: cfg.model || '', prompt });
    return { ok: true, path: file, bytes: got.buffer.length, ms, provider: cfg.provider, name: cfg.name };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  } finally {
    clearTimeout(timer);
  }
});

ipcMain.handle('gen:balance', async () => {
  const cfg = genActive();
  if (!cfg) return mainErr('ERR_GEN_NO_CFG_SHORT');
  if (!cfg.key) return mainErr('ERR_GEN_NO_KEY');
  try {
    if (cfg.provider === 'elevenlabs') {
      // ElevenLabs 没有「积分」，订阅接口回的是字符额度（本月已用 / 上限）
      const base = String(cfg.endpoint || GEN_DEFAULTS.elevenlabs.endpoint).replace(/\/+$/, '');
      const res = await cloudFetch(base + '/v1/user/subscription', {
        headers: { 'xi-api-key': cfg.key, Accept: 'application/json' }
      });
      const text = await res.text();
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
      let j = {};
      try { j = JSON.parse(text) || {}; } catch { /* 返回不是 JSON 就把原文带回去 */ }
      return {
        ok: true,
        provider: 'elevenlabs',
        tier: typeof j.tier === 'string' ? j.tier : '',
        characterCount: Number(j.character_count) || 0,
        characterLimit: Number(j.character_limit) || 0,
        resetUnix: Number(j.next_character_count_reset_unix) || null,
        raw: text.slice(0, 400)
      };
    }
    if (cfg.provider !== 'stability') return mainErr('ERR_GEN_BALANCE_UNSUPPORTED');
    const base = String(cfg.endpoint || GEN_DEFAULTS.stability.endpoint).replace(/\/+$/, '');
    const res = await cloudFetch(base + '/v1/user/balance', { headers: { Authorization: 'Bearer ' + cfg.key } });
    const text = await res.text();
    if (!res.ok) return { ok: false, error: `HTTP ${res.status} ${text.slice(0, 200)}` };
    let credits = null;
    try { credits = JSON.parse(text).credits ?? null; } catch { /* ignore */ }
    return { ok: true, credits, raw: text.slice(0, 300) };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------------------------------------------------------------------------
// 记录查询（1.9.0）：派生血缘 + 生成台账
// ---------------------------------------------------------------------------
ipcMain.handle('records:lineage', async () => {
  try {
    const rows = await lineageStore().all();
    return { ok: true, rows };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

/** 一条素材的来龙去脉：往上追父级，最多 8 层，防止脏数据成环。 */
ipcMain.handle('records:ancestry', async (_e, p) => {
  try {
    const rows = await lineageStore().all();
    const byChild = new Map();
    for (const r of rows) byChild.set(records.pkey(r.child), r);
    const chain = [];
    let cur = records.pkey(p);
    const seen = new Set();
    while (cur && !seen.has(cur) && chain.length < 8) {
      seen.add(cur);
      const row = byChild.get(cur);
      if (!row) break;
      chain.push({ child: row.child, parent: row.parent, kind: row.kind, params: row.params, at: row.at });
      cur = row.parent ? records.pkey(row.parent) : '';
    }
    return { ok: true, chain };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('records:gen', async () => {
  try {
    const rows = await genLogStore().all();
    return { ok: true, rows: rows.slice(-200).reverse() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('records:gen-clear', async () => {
  try {
    await genLogStore().clear();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

// ---------------------------------------------------------------------------
// 删除已生成的音频（1.9.6）
//
// 只认这两棵目录：generated\（云端生成）、generated-lab\（Lab 本地模型生成）。
// 别的路径一律拒绝——渲染层传什么都删不到用户自己的素材。
// 删除不是 unlink：挪进 trash\<yyyymmdd-hhmmss>\，留一次后悔的机会；
// 回收目录总量超过 1 GB 时，从最旧的一批开始清。
// 同时清台账和血缘：不然「最近生成」里点开全是死链。
// ---------------------------------------------------------------------------
function generatedDirCloud() {
  return path.join(userDataDir(), 'generated');
}
function generatedDirLab() {
  return path.join(userDataDir(), 'generated-lab');
}
function trashDir() {
  return path.join(userDataDir(), 'trash');
}
// 严格的「在里面」：相等不算；先相对化再判断，generated-lab 不会被 generated 误收
function insideDir(dir, file) {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function trashStamp(d) {
  const t = d || new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${t.getFullYear()}${p(t.getMonth() + 1)}${p(t.getDate())}-${p(t.getHours())}${p(t.getMinutes())}${p(t.getSeconds())}`;
}
function trashBatchTime(name) {
  const m = /^(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})$/.exec(String(name || ''));
  if (!m) return 0;
  return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime();
}
const TRASH_LIMIT_BYTES = 1024 * 1024 * 1024;
async function pruneTrash() {
  let names = [];
  try { names = await fsp.readdir(trashDir()); } catch { return; }
  const batches = [];
  for (const n of names) {
    const dir = path.join(trashDir(), n);
    try {
      const st = await fsp.stat(dir);
      if (!st.isDirectory()) continue;
      batches.push({ dir, at: trashBatchTime(n) || st.mtimeMs, size: await dirSizeBytes(dir) });
    } catch { /* 正在写进来的批次下轮再算 */ }
  }
  let total = batches.reduce((a, b) => a + b.size, 0);
  if (total <= TRASH_LIMIT_BYTES) return;
  batches.sort((a, b) => a.at - b.at);
  for (const b of batches) {
    if (total <= TRASH_LIMIT_BYTES) break;
    try {
      await fsp.rm(b.dir, { recursive: true, force: true });
      total -= b.size;
    } catch { /* 删不掉就留着，下次再清 */ }
  }
}

// 现有生成文件清单（渲染层「已生成的文件」用）：只报磁盘上真的还在的文件，
// 台账里的时间 / 时长由渲染层自己按 records:gen 合并。
ipcMain.handle('gen:list', async () => {
  const dirs = { cloud: generatedDirCloud(), lab: generatedDirLab() };
  const files = [];
  for (const kind of ['cloud', 'lab']) {
    const dir = dirs[kind];
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of ents) {
      if (!e.isFile()) continue;
      const full = path.join(dir, e.name);
      try {
        const st = await fsp.stat(full);
        files.push({ kind, path: full, name: e.name, size: st.size, mtimeMs: st.mtimeMs });
      } catch { /* 正在被写的跳过 */ }
    }
  }
  return { ok: true, dirs, files };
});

ipcMain.handle('gen:delete', async (_e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const allowed = [generatedDirCloud(), generatedDirLab()];
  const targets = [];

  if (p.all === 'cloud' || p.all === 'lab') {
    // 「全部删除」按目录枚举，不信任渲染层传来的列表
    const dir = p.all === 'lab' ? allowed[1] : allowed[0];
    let ents = [];
    try { ents = await fsp.readdir(dir, { withFileTypes: true }); } catch { ents = []; }
    for (const e of ents) if (e.isFile()) targets.push(path.join(dir, e.name));
  } else {
    const list = Array.isArray(p.paths) ? p.paths : [];
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      // 原字符串里带 .. 直接拒绝；再用 resolve 后的绝对路径做前缀校验
      if (/(^|[\\/])\.\.([\\/]|$)/.test(raw)) return mainErr('ERR_PATH_OUTSIDE_GEN');
      const abs = path.resolve(raw);
      if (!allowed.some((d) => insideDir(d, abs))) return mainErr('ERR_PATH_OUTSIDE_GEN');
      targets.push(abs);
    }
  }
  if (!targets.length) return { ok: true, moved: [], failed: [] };

  const dest = path.join(trashDir(), trashStamp());
  const moved = [];
  const failed = [];
  const seen = new Set();
  for (const src of targets) {
    if (seen.has(src.toLowerCase())) continue;
    seen.add(src.toLowerCase());
    try {
      const st = await fsp.stat(src);
      if (!st.isFile()) { failed.push({ path: src, code: 'ERR_NOT_FILE', error: mTr('ERR_NOT_FILE') }); continue; }
      await fsp.mkdir(dest, { recursive: true });
      const base = path.basename(src);
      const ext = path.extname(base);
      const stem = base.slice(0, base.length - ext.length);
      let to = path.join(dest, base);
      // 同一秒删两次同名文件时别覆盖上一份
      for (let i = 1; ; i += 1) {
        try { await fsp.access(to); } catch { break; }
        to = path.join(dest, `${stem}-${i}${ext}`);
      }
      try {
        await fsp.rename(src, to);
      } catch (err) {
        // 回收目录和生成目录不在同一个卷时 rename 会失败，退回复制 + 删原件
        if (err && err.code === 'EXDEV') {
          await fsp.copyFile(src, to);
          await fsp.unlink(src);
        } else {
          throw err;
        }
      }
      moved.push({ from: src, to });
    } catch (err) {
      failed.push({ path: src, error: String(err && err.message ? err.message : err) });
    }
  }

  if (moved.length) {
    const keys = new Set(moved.map((m) => records.pkey(m.from)));
    try { await lineageStore().removeWhere((r) => r && keys.has(records.pkey(r.child))); } catch { /* 记录只供事后查，坏了不影响删除 */ }
    try { await genLogStore().removeWhere((r) => r && keys.has(records.pkey(r.file))); } catch { /* 同上 */ }
    try { await pruneTrash(); } catch { /* 清回收目录失败不影响这次删除 */ }
  }
  return { ok: true, moved, failed };
});

// 2.8.0 误删撤回：安全把 trash\ 中的 AI 生成文件原路放回 generated\（仅允许 trash -> generated/lab）
ipcMain.handle('gen:restore', async (_e, payload) => {
  const pairs = Array.isArray(payload && payload.pairs) ? payload.pairs : [];
  const tDir = trashDir();
  const allowedDest = [generatedDirCloud(), generatedDirLab()];
  const restored = [];
  const failed = [];
  for (const p of pairs) {
    if (!p || typeof p.from !== 'string' || typeof p.to !== 'string') continue;
    const src = path.resolve(p.to);   // 文件当前位于 trash\ 中
    const dst = path.resolve(p.from); // 原位于 generated\ 中
    if (!insideDir(tDir, src) || !allowedDest.some((d) => insideDir(d, dst))) {
      failed.push({ from: p.from, reason: 'outside-allowed' });
      continue;
    }
    try {
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      try {
        await fsp.rename(src, dst);
      } catch (err) {
        if (err && err.code === 'EXDEV') {
          await fsp.copyFile(src, dst);
          await fsp.unlink(src);
        } else {
          throw err;
        }
      }
      restored.push({ from: src, to: dst });
    } catch (err) {
      failed.push({ from: p.from, error: String((err && err.message) || err) });
    }
  }
  return { ok: true, restored, failed };
});

// ---------------------------------------------------------------------------
// 本机生成：SoundBox（现名 Mirli）桥（1.9.7）
//
// SoundBox 在自己的进程里跑模型，HTTP 只监听 127.0.0.1:17494。渲染层不直接
// fetch（跨源 + 安全头都在主进程处理更稳），这里只做探活 / 模型清单 / 启动 /
// 生成轮询 / 下载 WAV。生成结果落到 userData\generated\，跟云端生成共用入库、
// 台账、血缘、删除与「已生成的文件」列表。
// ---------------------------------------------------------------------------
const soundboxJobs = new Map(); // webContents.id → jobId（取消按钮不用等渲染层拿到 id）

function soundboxSend(sender, payload) {
  try {
    if (sender && !sender.isDestroyed()) sender.send('soundbox:progress', payload);
  } catch { /* 窗口关了就丢这一帧 */ }
}

function soundboxPathFile() {
  return path.join(app.getPath('userData'), 'soundbox-path.txt');
}

function soundboxSavedPath() {
  try {
    return fs.readFileSync(soundboxPathFile(), 'utf8').trim();
  } catch {
    return '';
  }
}

ipcMain.handle('soundbox:status', async () => {
  try {
    soundbox.setPreferred(soundboxSavedPath());
    const st = await soundbox.status();
    return { ok: true, ...st };
  } catch (err) {
    return { ok: false, reachable: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('soundbox:locate', async () => {
  try {
    const picked = await dialog.showOpenDialog({
      title: mTr('dlg.pickSoundbox'),
      properties: ['openFile'],
      filters: [{ name: 'SoundBox', extensions: ['exe'] }]
    });
    const exe = picked && !picked.canceled ? String((picked.filePaths || [])[0] || '') : '';
    if (!exe) return { ok: false, cancelled: true };
    try { fs.writeFileSync(soundboxPathFile(), exe, 'utf8'); } catch { /* 下次再选 */ }
    soundbox.setPreferred(exe);
    return { ok: true, path: exe };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('soundbox:models', async () => {
  try {
    return { ok: true, models: await soundbox.models() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), models: [] };
  }
});

ipcMain.handle('soundbox:runtime', async () => {
  try {
    return { ok: true, runtime: await soundbox.runtime() };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err), runtime: null };
  }
});

ipcMain.handle('soundbox:runtime-install', async () => {
  try {
    return await soundbox.startRuntimeInstall();
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('soundbox:model-download', async (e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const id = String(p.id || '').trim();
  if (!id) return mainErr('ERR_SB_NO_MODEL_ID');
  try {
    return await soundbox.startModelDownload(id);
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('soundbox:model-job', async (e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const jobId = String(p.jobId || '').trim();
  if (!jobId) return mainErr('ERR_SB_NO_JOB_ID');
  try {
    const job = await soundbox.jobStatus(jobId);
    return { ok: true, job };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('soundbox:launch', async () => {
  soundbox.setPreferred(soundboxSavedPath());
  const r = await soundbox.launch();
  if (!r.ok) return r;
  // 桌面程序起来后 server 还要几秒；最多等 25 秒
  for (let i = 0; i < 32; i += 1) {
    const st = await soundbox.status();
    if (st.reachable) return { ...r, status: st };
    await new Promise((resolve) => setTimeout(resolve, 800));
  }
  return mainErr('ERR_SB_START_TIMEOUT', null, r);
});

ipcMain.handle('soundbox:open-download', async () => {
  try {
    await shell.openExternal(soundbox.RELEASES_PAGE);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err && err.message ? err.message : err) };
  }
});

ipcMain.handle('soundbox:cancel', async (e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const jobId = String(p.jobId || soundboxJobs.get(e.sender.id) || '');
  if (!jobId) return mainErr('ERR_SB_NO_ACTIVE_JOB');
  return soundbox.cancel(jobId);
});

ipcMain.handle('soundbox:generate', async (e, payload) => {
  const p = payload && typeof payload === 'object' ? payload : {};
  const model = String(p.model || '').trim();
  const prompt = String(p.prompt || '').trim();
  if (!model) return mainErr('ERR_SB_NO_MODEL');
  if (!prompt) return mainErr('ERR_SB_NO_PROMPT');

  const sec = Number(p.duration_s);
  const duration = Number.isFinite(sec) && sec > 0 ? Math.min(600, sec) : undefined;
  const started = Date.now();
  soundboxSend(e.sender, { type: 'started', jobId: '', progress: 0, phase: 'queued', message: mTr('sb.submitting') });

  let result;
  try {
    result = await soundbox.generate({
      model,
      prompt,
      duration_s: duration,
      seed: p.seed,
      steps: p.steps,
      cfg: p.cfg,
      negative_prompt: p.negative_prompt
    }, {
      onJob: (jobId) => {
        soundboxJobs.set(e.sender.id, jobId);
        soundboxSend(e.sender, { type: 'started', jobId, progress: 0, phase: 'queued', message: mTr('sb.queued') });
      },
      onProgress: (job) => {
        soundboxSend(e.sender, {
          type: 'progress',
          jobId: job.id,
          status: job.status,
          phase: job.phase,
          progress: Number(job.progress) || 0,
          message: job.message || '',
          eta_s: job.eta_s,
          queue_position: job.queue_position
        });
      }
    });
  } catch (err) {
    const code = err && err.code ? err.code : 'error';
    const message = String(err && err.message ? err.message : err);
    return { ok: false, error: message, code };
  } finally {
    soundboxJobs.delete(e.sender.id);
  }

  // 保存到和云端生成同一个目录：已生成文件列表 / 删除 / 血缘都自动认它
  try {
    const dir = generatedDirCloud();
    await fsp.mkdir(dir, { recursive: true });
    const safe = prompt.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24) || 'soundbox';
    const d = new Date();
    const p2 = (n) => String(n).padStart(2, '0');
    // 本地时间，跟台账 / 文件列表显示的时间对得上（云端那套用 UTC，别跟着改）
    const stamp = `${d.getFullYear()}${p2(d.getMonth() + 1)}${p2(d.getDate())}${p2(d.getHours())}${p2(d.getMinutes())}${p2(d.getSeconds())}`;
    let file = path.join(dir, `SB_${safe}_${stamp}.wav`);
    for (let i = 1; ; i += 1) {
      try { await fsp.access(file); } catch { break; }
      file = path.join(dir, `SB_${safe}_${stamp}-${i}.wav`);
    }
    await fsp.writeFile(file, result.wav);
    const bytes = result.wav.length;
    const ms = result.elapsedMs;
    try {
      await genLogStore().push({
        at: Date.now(),
        provider: 'soundbox',
        profile: 'local',
        model,
        prompt,
        seconds: duration || null,
        file,
        bytes,
        ms
      });
    } catch { /* 台账坏了不影响生成 */ }
    noteDerived({
      child: file,
      parent: '',
      kind: 'ai',
      params: { seconds: duration || null, seed: result.seed || null, source: 'soundbox' },
      model,
      prompt
    });
    return {
      ok: true,
      path: file,
      bytes,
      ms,
      jobId: result.jobId,
      soundId: result.soundId,
      model,
      prompt,
      seconds: duration || null,
      seed: result.seed || null
    };
  } catch (err) {
    return mainErr('ERR_SB_SAVE', { detail: String(err && err.message ? err.message : err) });
  }
});

function agentEndpoint(baseUrl) {
  const raw = String(baseUrl || '').trim().replace(/\/+$/, '');
  if (!raw) return '';
  if (/\/chat\/completions$/i.test(raw)) return raw;
  return raw + '/chat/completions';
}

function resolveDefaultAgentTarget(forceMode = '') {
  const cliCfg = readAgentCli();
  const mode = forceMode === 'api' || forceMode === 'cli' ? forceMode : cliCfg.mode;
  if (mode === 'cli') {
    if (cliCfg.cliId === 'codebuddy') {
      return {
        kind: 'codebuddy',
        baseUrl: cliCfg.cliUrl || `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`,
        model: cliCfg.cliModel || 'hy4flash-free',
        temperature: 0.25,
        key: '',
        isRoleOverride: false
      };
    }
    return {
      kind: 'cli',
      cliId: cliCfg.cliId,
      baseUrl: `cli://${cliCfg.cliId}`,
      model: cliCfg.cliModel || '',
      temperature: 0.25,
      key: '',
      isRoleOverride: false
    };
  }
  const cfg = agentPublic();
  const baseUrl = String(cfg.baseUrl || '').trim();
  const model = String(cfg.model || '').trim();
  const temperature = Number.isFinite(cfg.temperature) ? cfg.temperature : 0.3;
  if (codebuddy.isCodeBuddyUrl(baseUrl)) {
    return { kind: 'codebuddy', baseUrl, model: model || 'hy4flash-free', temperature, key: '', isRoleOverride: false };
  }
  if (localAgents.isCliUrl(baseUrl)) {
    const cliId = localAgents.cliIdFromUrl(baseUrl);
    return { kind: 'cli', cliId, baseUrl, model, temperature, key: '', isRoleOverride: false };
  }
  return { kind: 'openai', baseUrl, model, temperature, key: agentKey(), isRoleOverride: false };
}

function resolveAgentTarget(role) {
  const def = resolveDefaultAgentTarget();
  const rKey = role === 'vision' || role === 'expand' || role === 'rank' ? role : '';
  if (!rKey) return def;
  const roles = readAgentRoles();
  if (!roles.enabled) return def;
  const spec = String(roles[rKey] || '').trim();
  if (!spec) return def;

  if (spec.startsWith('codebuddy:')) {
    const model = spec.slice('codebuddy:'.length).trim();
    const cbUrl = codebuddy.isCodeBuddyUrl(def.baseUrl) ? def.baseUrl : (roles.codebuddyUrl || `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`);
    if (model) {
      return { kind: 'codebuddy', baseUrl: cbUrl, model, temperature: 0.25, key: '', isRoleOverride: true };
    }
  } else if (spec.startsWith('cli:')) {
    const rest = spec.slice('cli:'.length).trim();
    const colon = rest.indexOf(':');
    const cliId = (colon >= 0 ? rest.slice(0, colon) : rest).trim().toLowerCase();
    const model = colon >= 0 ? rest.slice(colon + 1).trim() : '';
    if (cliId && localAgents.CLI_DEFS[cliId] && localAgents.CLI_DEFS[cliId].transport === 'headless-cli') {
      return { kind: 'cli', cliId, baseUrl: `cli://${cliId}`, model, temperature: 0.25, key: '', isRoleOverride: true };
    }
  } else if (spec.startsWith('profile:')) {
    const pid = spec.slice('profile:'.length).trim();
    const file = ensureProfilesSeed();
    const p = file.profiles.find((x) => x.id === pid);
    if (p && p.baseUrl && p.model) {
      const baseUrl = String(p.baseUrl).trim();
      const model = String(p.model).trim();
      const temperature = Number.isFinite(Number(p.temperature)) ? Number(p.temperature) : 0.3;
      if (codebuddy.isCodeBuddyUrl(baseUrl)) {
        return { kind: 'codebuddy', baseUrl, model, temperature, key: '', isRoleOverride: true };
      }
      if (localAgents.isCliUrl(baseUrl)) {
        return { kind: 'cli', cliId: localAgents.cliIdFromUrl(baseUrl), baseUrl, model, temperature, key: '', isRoleOverride: true };
      }
      return { kind: 'openai', baseUrl, model, temperature, key: profileKey(p), isRoleOverride: true };
    }
  }
  return def;
}

function targetEquals(a, b) {
  return !!(a && b && a.kind === b.kind && a.baseUrl === b.baseUrl && a.model === b.model);
}

function resolveThinkingEffort(opts) {
  const explicit = String(opts?.effort || '').trim().toLowerCase();
  if (explicit && VALID_EFFORTS.has(explicit)) return explicit;
  try {
    return readAgentRoles().effort || 'auto';
  } catch {
    return 'auto';
  }
}

function mapOpenAiReasoningEffort(eff) {
  if (!eff || eff === 'auto') return '';
  if (eff === 'off') return 'none';
  if (eff === 'minimal' || eff === 'low') return 'low';
  if (eff === 'medium') return 'medium';
  if (eff === 'high' || eff === 'xhigh' || eff === 'max') return 'high';
  return '';
}

async function agentRequestDirect(target, messages, opts = {}) {
  const effort = resolveThinkingEffort(opts);
  if (target.kind === 'codebuddy') {
    return codebuddy.chat(messages, {
      baseUrl: target.baseUrl,
      model: target.model,
      effort,
      timeoutMs: opts.timeoutMs || 65000
    });
  }
  if (target.kind === 'cli') {
    return localAgents.chatCli(target.cliId, messages, {
      model: target.model,
      effort,
      timeoutMs: opts.timeoutMs || 70000
    });
  }
  const url = agentEndpoint(target.baseUrl);
  if (!url) return mainErr('ERR_AGENT_NO_URL');
  if (!target.model) return mainErr('ERR_AGENT_NO_MODEL');

  const headers = { 'Content-Type': 'application/json' };
  if (target.key) headers.Authorization = 'Bearer ' + target.key;

  const sendOnce = async (withEffort) => {
    const body = {
      model: target.model,
      messages,
      temperature: Number.isFinite(opts.temperature) ? opts.temperature : target.temperature,
      stream: false
    };
    if (Number.isFinite(opts.maxTokens)) body.max_tokens = opts.maxTokens;
    const reff = withEffort ? mapOpenAiReasoningEffort(effort) : '';
    if (reff) body.reasoning_effort = reff;

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 60000);
    const started = Date.now();
    try {
      const res = await cloudFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      const text = await res.text();
      if (!res.ok) {
        if (withEffort && reff && (res.status === 400 || res.status === 422) && /reasoning|effort|unknown|invalid|unsupported|extra/i.test(text)) {
          return sendOnce(false);
        }
        return {
          ok: false,
          status: res.status,
          ms: Date.now() - started,
          error: text.slice(0, 400) || ('HTTP ' + res.status)
        };
      }
      let json;
      try { json = JSON.parse(text); } catch { return mainErr('ERR_AGENT_BAD_JSON', null, { ms: Date.now() - started }); }
      const content = json?.choices?.[0]?.message?.content;
      if (typeof content !== 'string') {
        return mainErr('ERR_AGENT_NO_CONTENT', null, { ms: Date.now() - started });
      }
      const trimmed = content.trim();
      if (!trimmed) {
        const used = json?.usage?.completion_tokens;
        return mainErr('ERR_AGENT_EMPTY_CONTENT', { tokens: used ? ` (completion_tokens=${used})` : '' }, { ms: Date.now() - started });
      }
      return { ok: true, text: content, ms: Date.now() - started, usage: json.usage || null, model: target.model, provider: 'openai' };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err)));
      return aborted
        ? mainErr('ERR_REQ_TIMEOUT', null, { ms: Date.now() - started })
        : { ok: false, error: String(err), ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  };
  return sendOnce(true);
}

async function agentRequest(messages, opts = {}) {
  const target = resolveAgentTarget(opts.role);
  const r = await agentRequestDirect(target, messages, opts);
  if (r && r.ok) return r;
  if (target.isRoleOverride) {
    const def = resolveDefaultAgentTarget();
    if (def.baseUrl && def.model && !targetEquals(target, def)) {
      const fb = await agentRequestDirect(def, messages, opts);
      if (fb && fb.ok) return { ...fb, fallbackFrom: target.model };
    }
  }
  return r;
}

async function agentStreamRequestDirect(target, sender, streamId, messages, opts = {}) {
  const effort = resolveThinkingEffort(opts);
  const emit = (payload) => {
    try {
      if (sender && !sender.isDestroyed()) sender.send('agent:stream-chunk', { streamId, ...payload });
    } catch { /* window closed */ }
  };

  if (target.kind === 'codebuddy') {
    const r = await codebuddy.chat(messages, {
      baseUrl: target.baseUrl,
      model: target.model,
      effort,
      timeoutMs: opts.timeoutMs || 70000,
      onDelta: (piece) => emit({ delta: piece, done: false })
    });
    if (r && r.ok) emit({ delta: '', done: true });
    return r;
  }
  if (target.kind === 'cli') {
    const r = await localAgents.chatCli(target.cliId, messages, {
      model: target.model,
      effort,
      timeoutMs: opts.timeoutMs || 75000,
      onDelta: (piece) => emit({ delta: piece, done: false })
    });
    if (r && r.ok) emit({ delta: '', done: true });
    return r;
  }

  const url = agentEndpoint(target.baseUrl);
  if (!url) return mainErr('ERR_AGENT_NO_URL');
  if (!target.model) return mainErr('ERR_AGENT_NO_MODEL');

  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream, application/json' };
  if (target.key) headers.Authorization = 'Bearer ' + target.key;

  const runStream = async (withExtras) => {
    const body = {
      model: target.model,
      messages,
      temperature: Number.isFinite(opts.temperature) ? opts.temperature : target.temperature,
      stream: true
    };
    if (Number.isFinite(opts.maxTokens)) body.max_tokens = opts.maxTokens;
    if (withExtras) {
      body.stream_options = { include_usage: true };
      const reff = mapOpenAiReasoningEffort(effort);
      if (reff) body.reasoning_effort = reff;
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 65000);
    const started = Date.now();

    try {
      const res = await cloudFetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: ctrl.signal
      });
      if (!res.ok) {
        const errTxt = await res.text().catch(() => '');
        if (withExtras && (res.status === 400 || res.status === 422) && /stream_options|reasoning|effort|unknown|invalid|unsupported|extra/i.test(errTxt)) {
          return runStream(false);
        }
        // 部分老中转站若不支持 stream=true，自动无感回退标准非流式接口
        if (res.status === 400 || res.status === 422 || /stream/i.test(errTxt)) {
          const fb = await agentRequestDirect(target, messages, opts);
          if (fb && fb.ok && fb.text) emit({ delta: fb.text, done: true });
          return fb;
        }
        return { ok: false, status: res.status, ms: Date.now() - started, error: errTxt.slice(0, 400) || ('HTTP ' + res.status) };
      }

      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      const isJsonResp = ct.includes('application/json');
      if (isJsonResp || !res.body || typeof res.body.getReader !== 'function') {
        const text = await res.text();
        if (/^\s*data:/m.test(text)) {
          let fullTxt = '';
          let lastUsage = null;
          for (const rawLine of text.split(/\r?\n/)) {
            const line = rawLine.trim();
            if (!line.startsWith('data:')) continue;
            const ds = line.slice(5).trim();
            if (!ds || ds === '[DONE]') continue;
            try {
              const ev = JSON.parse(ds);
              if (ev?.usage) lastUsage = ev.usage;
              const piece = ev?.choices?.[0]?.delta?.content || ev?.choices?.[0]?.message?.content || '';
              if (typeof piece === 'string' && piece) { fullTxt += piece; emit({ delta: piece, done: false }); }
            } catch { /* ignore */ }
          }
          emit({ delta: '', done: true });
          if (fullTxt.trim()) return { ok: true, text: fullTxt, ms: Date.now() - started, streamed: true, model: target.model, provider: 'openai', usage: lastUsage };
        }
        let json;
        try { json = JSON.parse(text); } catch { return mainErr('ERR_AGENT_BAD_JSON', null, { ms: Date.now() - started }); }
        const content = json?.choices?.[0]?.message?.content;
        if (typeof content !== 'string' || !content.trim()) {
          return mainErr('ERR_AGENT_EMPTY_CONTENT', { tokens: '' }, { ms: Date.now() - started });
        }
        emit({ delta: content, done: true });
        return { ok: true, text: content, ms: Date.now() - started, streamed: false, model: target.model, provider: 'openai', usage: json.usage || null };
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      let full = '';
      let hasReasoning = false;
      let lastUsage = null;
      const consumeSseLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) return;
        const dataStr = line.slice(5).trim();
        if (!dataStr || dataStr === '[DONE]') return;
        try {
          const ev = JSON.parse(dataStr);
          if (ev?.usage) lastUsage = ev.usage;
          const deltaObj = ev?.choices?.[0]?.delta;
          const piece = typeof deltaObj?.content === 'string' ? deltaObj.content : '';
          if (deltaObj?.reasoning_content) hasReasoning = true;
          if (piece) {
            full += piece;
            emit({ delta: piece, done: false });
          }
        } catch { /* ignore keepalive or partial SSE comment */ }
      };
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          consumeSseLine(buf.slice(0, nl));
          buf = buf.slice(nl + 1);
        }
      }
      buf += decoder.decode();
      if (buf.trim()) {
        for (const tail of buf.split(/\r?\n/)) consumeSseLine(tail);
      }
      emit({ delta: '', done: true });
      if (!full.trim()) {
        return mainErr('ERR_AGENT_EMPTY_CONTENT', { tokens: hasReasoning ? ' (reasoning only)' : '' }, { ms: Date.now() - started });
      }
      return { ok: true, text: full, ms: Date.now() - started, streamed: true, model: target.model, provider: 'openai', usage: lastUsage };
    } catch (err) {
      const aborted = err && (err.name === 'AbortError' || /abort/i.test(String(err)));
      return aborted
        ? mainErr('ERR_REQ_TIMEOUT', null, { ms: Date.now() - started })
        : { ok: false, error: String(err), ms: Date.now() - started };
    } finally {
      clearTimeout(timer);
    }
  };
  return runStream(true);
}

async function agentStreamRequest(sender, streamId, messages, opts = {}) {
  const target = resolveAgentTarget(opts.role);
  const r = await agentStreamRequestDirect(target, sender, streamId, messages, opts);
  if (r && r.ok) return r;
  if (target.isRoleOverride) {
    const def = resolveDefaultAgentTarget();
    if (def.baseUrl && def.model && !targetEquals(target, def)) {
      const fb = await agentStreamRequestDirect(def, sender, streamId, messages, opts);
      if (fb && fb.ok) return { ...fb, fallbackFrom: target.model };
    }
  }
  return r;
}

/** 3.6.0 实时查询主流云端 API 余额（DeepSeek / OpenRouter / Moonshot / SiliconFlow） */
async function fetchCloudAgentBalance(target) {
  const rawUrl = String(target?.baseUrl || '').trim();
  const key = String(target?.key || '').trim();
  if (!rawUrl || !key) return { ok: true, kind: 'api', supportsBalance: false };
  let origin = '';
  let host = '';
  try {
    const u = new URL(rawUrl);
    origin = u.origin;
    host = u.hostname.toLowerCase();
  } catch {
    return { ok: true, kind: 'api', supportsBalance: false };
  }

  let endpoint = '';
  let provider = '';
  if (host.includes('deepseek.com')) {
    endpoint = `${origin}/user/balance`;
    provider = 'deepseek';
  } else if (host.includes('openrouter.ai')) {
    endpoint = 'https://openrouter.ai/api/v1/credits';
    provider = 'openrouter';
  } else if (host.includes('moonshot.cn') || host.includes('moonshot.ai')) {
    endpoint = `${origin}/v1/users/me/balance`;
    provider = 'moonshot';
  } else if (host.includes('siliconflow.cn') || host.includes('siliconflow.com')) {
    endpoint = `${origin}/v1/user/info`;
    provider = 'siliconflow';
  } else {
    return { ok: true, kind: 'api', supportsBalance: false };
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 6000);
  try {
    const res = await cloudFetch(endpoint, {
      method: 'GET',
      headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
      signal: ctrl.signal
    });
    if (!res.ok) return { ok: false, kind: 'api', provider, supportsBalance: true, error: `HTTP ${res.status}` };
    const j = await res.json().catch(() => null);
    if (!j) return { ok: false, kind: 'api', provider, supportsBalance: true, error: 'bad-json' };
    if (provider === 'deepseek') {
      const list = Array.isArray(j.balance_infos) ? j.balance_infos : [];
      const info = list.find((x) => x.currency === 'CNY') || list[0];
      if (!info) return { ok: false, kind: 'api', provider, supportsBalance: true, error: 'no-info' };
      const cur = info.currency === 'USD' ? '$' : '¥';
      const val = Number(info.total_balance);
      return {
        ok: true,
        kind: 'api',
        provider,
        supportsBalance: true,
        currency: info.currency || 'CNY',
        balance: Number.isFinite(val) ? val : 0,
        formatted: `${cur}${Number.isFinite(val) ? val.toFixed(2) : String(info.total_balance)}`
      };
    }
    if (provider === 'openrouter') {
      const total = Number(j?.data?.total_credits);
      const used = Number(j?.data?.total_usage) || 0;
      if (!Number.isFinite(total)) return { ok: false, kind: 'api', provider, supportsBalance: true, error: 'no-info' };
      const rem = Math.max(0, total - used);
      return { ok: true, kind: 'api', provider, supportsBalance: true, currency: 'USD', balance: rem, formatted: `$${rem.toFixed(2)}` };
    }
    if (provider === 'moonshot') {
      const val = Number(j?.data?.available_balance);
      if (!Number.isFinite(val)) return { ok: false, kind: 'api', provider, supportsBalance: true, error: 'no-info' };
      return { ok: true, kind: 'api', provider, supportsBalance: true, currency: 'CNY', balance: val, formatted: `¥${val.toFixed(2)}` };
    }
    if (provider === 'siliconflow') {
      const val = Number(j?.data?.totalBalance ?? j?.data?.balance);
      if (!Number.isFinite(val)) return { ok: false, kind: 'api', provider, supportsBalance: true, error: 'no-info' };
      return { ok: true, kind: 'api', provider, supportsBalance: true, currency: 'CNY', balance: val, formatted: `¥${val.toFixed(2)}` };
    }
    return { ok: true, kind: 'api', supportsBalance: false };
  } catch (err) {
    return { ok: false, kind: 'api', provider, supportsBalance: true, error: String(err?.message || err) };
  } finally {
    clearTimeout(timer);
  }
}

ipcMain.handle('agent:balance', async (_e, payload) => {
  const wantMode = payload && (payload.mode === 'api' || payload.mode === 'cli') ? payload.mode : '';
  const target = resolveDefaultAgentTarget(wantMode);
  if (target.kind === 'codebuddy') {
    return { ok: true, kind: 'codebuddy', supportsBalance: false, note: 'session-credits-only' };
  }
  if (target.kind === 'cli') {
    return { ok: true, kind: 'cli', cliId: target.cliId, supportsBalance: false };
  }
  return fetchCloudAgentBalance(target);
});

ipcMain.handle('agent:chat', (_e, payload) => {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  if (!messages.length) return mainErr('ERR_AGENT_NO_MESSAGES');
  return agentRequest(messages, {
    temperature: payload?.temperature,
    maxTokens: payload?.maxTokens,
    timeoutMs: payload?.timeoutMs,
    role: payload?.role,
    effort: payload?.effort
  });
});

ipcMain.handle('agent:chat-stream', (e, payload) => {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const streamId = String(payload?.streamId || '');
  if (!messages.length) return mainErr('ERR_AGENT_NO_MESSAGES');
  return agentStreamRequest(e.sender, streamId, messages, {
    temperature: payload?.temperature,
    maxTokens: payload?.maxTokens,
    timeoutMs: payload?.timeoutMs,
    role: payload?.role,
    effort: payload?.effort
  });
});

ipcMain.handle('agent:test', async (_e, payload) => {
  // 支持分别测试「云端 API 板块」或「本机 CLI 板块」，互不干扰
  const wantMode = payload && (payload.mode === 'api' || payload.mode === 'cli') ? payload.mode : '';
  const target = resolveDefaultAgentTarget(wantMode);
  const r = await agentRequestDirect(
    target,
    [{ role: 'user', content: mTr('agent.ping') }],
    { maxTokens: 1200, temperature: 0, timeoutMs: 45000 }
  );
  return r.ok ? { ok: true, ms: r.ms, reply: r.text.trim().slice(0, 60), model: r.model || target.model || '', credits: r.credits ?? null, usage: r.usage || null } : r;
});

// ===========================================================================
// 本机音频插件清单（只看不用）
//
// 说清楚：SoundBin 自己**不加载** VST/VST3/CLAP——宿主协议 + 授权 + 崩溃隔离
// 不是这个项目该背的。这里扫出来只是让你知道这台机器上有什么，
// 效果器本身用的是 Web Audio 自带的那几个节点。
// ===========================================================================
function getPluginDirs() {
  if (process.platform === 'darwin') {
    const home = os.homedir();
    return [
      ['VST3', '/Library/Audio/Plug-Ins/VST3'],
      ['VST3', path.join(home, 'Library', 'Audio', 'Plug-Ins', 'VST3')],
      ['AU', '/Library/Audio/Plug-Ins/Components'],
      ['AU', path.join(home, 'Library', 'Audio', 'Plug-Ins', 'Components')],
      ['VST2', '/Library/Audio/Plug-Ins/VST'],
      ['VST2', path.join(home, 'Library', 'Audio', 'Plug-Ins', 'VST')],
      ['CLAP', '/Library/Audio/Plug-Ins/CLAP'],
      ['CLAP', path.join(home, 'Library', 'Audio', 'Plug-Ins', 'CLAP')]
    ];
  }
  if (process.platform === 'linux') {
    const home = os.homedir();
    return [
      ['VST3', path.join(home, '.vst3')],
      ['VST3', '/usr/lib/vst3'],
      ['VST3', '/usr/local/lib/vst3'],
      ['CLAP', path.join(home, '.clap')],
      ['CLAP', '/usr/lib/clap'],
      ['VST2', path.join(home, '.vst')],
      ['VST2', '/usr/lib/vst']
    ];
  }
  const winDirs = [
    ['VST3', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Common Files', 'VST3')],
    ['VST3', path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Common', 'VST3')],
    ['VST3', path.join(process.env.APPDATA || '', 'VST3')],
    ['VST2', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'VstPlugins')],
    ['VST2', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Steinberg', 'VstPlugins')],
    ['CLAP', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Common Files', 'CLAP')],
    ['CLAP', path.join(process.env.ProgramFiles || 'C:\\Program Files', 'CLAP')]
  ];
  // 64 位 Windows 上排除 Program Files (x86) 的 32 位插件目录，避免 64 位 pedalboard 加载必败
  if (process.arch !== 'x64') {
    winDirs.push(['VST3', path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Common Files', 'VST3')]);
    winDirs.push(['VST2', path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Steinberg', 'VstPlugins')]);
  }
  return winDirs;
}

async function scanPlugins() {
  const plugins = [];
  const dirs = [];
  const seen = new Set();
  const seenDirs = new Set();
  let truncated = false;

  async function walk(dir, format, depth) {
    if (truncated || depth > 3) return;
    let entries;
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (plugins.length >= 3000) { truncated = true; return; }
      const full = path.join(dir, ent.name);
      const lower = ent.name.toLowerCase();
      if (lower.endsWith('.vst3')) {
        if (seen.has(full)) continue;
        seen.add(full);
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch { /* ignore */ }
        plugins.push({ name: ent.name.replace(/\.vst3$/i, ''), path: full, format: 'VST3', kind: ent.isDirectory() ? 'bundle' : 'file', size });
      } else if (lower.endsWith('.component') && format === 'AU') {
        if (seen.has(full)) continue;
        seen.add(full);
        plugins.push({ name: ent.name.replace(/\.component$/i, ''), path: full, format: 'AU', kind: ent.isDirectory() ? 'bundle' : 'file', size: 0 });
      } else if (lower.endsWith('.clap')) {
        if (seen.has(full)) continue;
        seen.add(full);
        plugins.push({ name: ent.name.replace(/\.clap$/i, ''), path: full, format: 'CLAP', kind: ent.isDirectory() ? 'bundle' : 'file', size: 0 });
      } else if (lower.endsWith('.vst') && format === 'VST2') {
        if (seen.has(full)) continue;
        seen.add(full);
        plugins.push({ name: ent.name.replace(/\.vst$/i, ''), path: full, format: 'VST2', kind: ent.isDirectory() ? 'bundle' : 'file', size: 0 });
      } else if (ent.isDirectory()) {
        await walk(full, format, depth + 1);
      } else if (lower.endsWith('.dll') && format === 'VST2') {
        if (seen.has(full)) continue;
        seen.add(full);
        let size = 0;
        try { size = (await fsp.stat(full)).size; } catch { /* ignore */ }
        plugins.push({ name: ent.name.replace(/\.dll$/i, ''), path: full, format: 'VST2', kind: 'file', size });
      }
    }
  }

  for (const [format, dir] of getPluginDirs()) {
    if (!dir) continue;
    const normKey = `${format}|${path.resolve(dir).toLowerCase()}`;
    if (seenDirs.has(normKey)) continue;
    seenDirs.add(normKey);
    let exists = false;
    try { exists = (await fsp.stat(dir)).isDirectory(); } catch { exists = false; }
    if (!exists) continue;
    const before = plugins.length;
    await walk(dir, format, 0);
    dirs.push({ format, path: dir, count: plugins.length - before });
  }

  return {
    ok: true,
    platform: process.platform,
    dirs,
    plugins: plugins.sort((a, b) => a.name.localeCompare(b.name)),
    truncated
  };
}

ipcMain.handle('plugins:scan', () => scanPlugins());

// ===========================================================================
// 导出处理后的音频（渲染进程离线渲染 + 编码 WAV，这里只负责落盘）
// ===========================================================================
ipcMain.handle('audio:save-wav', async (_e, payload) => {
  const src = payload?.buffer;
  if (!src || typeof src.length !== 'number' || src.length < 44) {
    return mainErr('ERR_AUDIO_EMPTY');
  }
  if (src.length > 600 * 1024 * 1024) {
    return mainErr('ERR_AUDIO_TOO_BIG');
  }
  const suggested = typeof payload?.name === 'string' && payload.name ? payload.name : 'soundbin_fx.wav';
  const res = await dialog.showSaveDialog(mainWindow, {
    title: mTr('dlg.exportAudio'),
    defaultPath: path.join(payload?.dir || app.getPath('music'), suggested),
    filters: [{ name: 'WAV', extensions: ['wav'] }]
  });
  if (res.canceled || !res.filePath) return { ok: false, canceled: true };
  try {
    await fsp.writeFile(res.filePath, Buffer.from(src));
    return { ok: true, path: res.filePath, size: src.length };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// ===========================================================================
// 声音合成（缝合底噪）落盘
//
// 为什么写进 <userData>\generated：数据目录是可以在设置里整体搬盘的（storage:migrate
// 会把 data\ 挪到别的盘），所以这里一律走 userDataDir() 而不是写死某个绝对路径，
// 搬迁之后生成的音频跟着数据目录走，不会留下一堆孤儿文件。
// 生成的条目不入库，用户点「保存并入库」才写盘，所以这里只管写文件、不做库操作。
// ===========================================================================

/** 把渲染进程递过来的二进制统一成 Buffer：Uint8Array / ArrayBuffer / 类数组对象都可能。 */
function synthBytes(src) {
  if (!src) return null;
  if (Buffer.isBuffer(src)) return src;
  if (src instanceof ArrayBuffer) return Buffer.from(new Uint8Array(src));
  if (ArrayBuffer.isView(src)) return Buffer.from(src.buffer, src.byteOffset, src.byteLength);
  // 跨进程结构化克隆过的 Uint8Array 有时会退化成 { 0:.., 1:.., length:.. } 这样的普通对象
  if (typeof src.length === 'number' && src.length >= 0) {
    const out = Buffer.allocUnsafe(src.length);
    for (let i = 0; i < src.length; i++) out[i] = src[i] & 0xff;
    return out;
  }
  return null;
}

/** 文件名消毒：去扩展名、去 Windows 非法字符、去首尾空白和结尾的点。空则给默认名。 */
function synthSafeName(raw) {
  let base = typeof raw === 'string' ? raw : '';
  base = base.trim();                                        // 先 trim，否则 "底噪.wav " 的扩展名去不掉
  base = base.replace(/\.[A-Za-z0-9]{1,5}$/, '');            // 扩展名统一由这里补 .wav
  base = base.replace(/[\\/:*?"<>|]/g, '');                  // Windows 不允许的字符
  base = base.replace(/[\u0000-\u001f]/g, '');               // 控制字符
  base = base.replace(/[.\s]+$/, '');                        // Windows 不允许结尾是点或空格
  if (!base) base = 'soundbin_synth';
  if (base.length > 120) base = base.slice(0, 120);          // 防 ENAMETOOLONG
  return base;
}

/** 重名时依次试 name.wav、name (2).wav…；用 wx 独占打开，避免并发写穿。 */
async function synthWriteUnique(dir, base, buf) {
  for (let i = 1; i <= 999; i++) {
    const full = path.join(dir, i === 1 ? `${base}.wav` : `${base} (${i}).wav`);
    try {
      await fsp.writeFile(full, buf, { flag: 'wx' });
      return full;
    } catch (err) {
      if (err && err.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(mTr('ERR_TOO_MANY_DUPES'));
}

ipcMain.handle('synth:stage', async (_e, payload) => {
  // 生成完先落一份到 generated\_preview：这样结果行立刻能拖进 DAW，
  // 不用先「保存并入库」；用户不要的预览文件由这里的机会式清理收走。
  try {
    const raw = payload?.buffer;
    const declared = raw && typeof raw === 'object'
      ? (typeof raw.byteLength === 'number' ? raw.byteLength : raw.length)
      : undefined;
    if (typeof declared === 'number' && declared > 600 * 1024 * 1024) {
      return mainErr('ERR_AUDIO_TOO_BIG_SHORT');
    }
    const buf = synthBytes(raw);
    if (!buf || buf.length < 44) return mainErr('ERR_AUDIO_INVALID_WAV');
    const dir = path.join(userDataDir(), 'generated', '_preview');
    await fsp.mkdir(dir, { recursive: true });
    const full = await synthWriteUnique(dir, synthSafeName(payload?.name), buf);
    synthPrunePreview(dir).catch(() => {});
    return { ok: true, path: full, bytes: buf.length };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

/** 预览目录只留最近 60 个文件：用户生成十几次就会堆几十条，别让临时文件长成垃圾场。 */
async function synthPrunePreview(dir) {
  const list = await fsp.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const d of list) {
    if (!d.isFile() || !/\.wav$/i.test(d.name)) continue;
    const full = path.join(dir, d.name);
    const st = await fsp.stat(full).catch(() => null);
    if (st) files.push({ full, t: st.mtimeMs });
  }
  files.sort((a, b) => b.t - a.t);
  for (const f of files.slice(60)) await fsp.unlink(f.full).catch(() => {});
}

ipcMain.handle('synth:save', async (_e, payload) => {
  try {
    const dir = path.join(userDataDir(), 'generated');
    await fsp.mkdir(dir, { recursive: true });

    // 预览文件转正：直接复制过去，省得把几百 MB 再从渲染层传一遍
    const from = typeof payload?.from === 'string' ? payload.from : '';
    if (from) {
      if (!/\.wav$/i.test(from)) return mainErr('ERR_AUDIO_NOT_WAV');
      const st = await fsp.stat(from).catch(() => null);
      if (!st || !st.isFile()) return mainErr('ERR_AUDIO_NOT_FOUND');
      const full = await synthWriteUnique(dir, synthSafeName(payload?.name), await fsp.readFile(from));
      return { ok: true, path: full, bytes: st.size };
    }

    const raw = payload?.buffer;
    // 先按声明的长度挡一次：类数组形态要真分配内存，600 MB 以上没必要转
    const declared = raw && typeof raw === 'object'
      ? (typeof raw.byteLength === 'number' ? raw.byteLength : raw.length)
      : undefined;
    if (typeof declared === 'number' && declared > 600 * 1024 * 1024) {
      return mainErr('ERR_AUDIO_TOO_BIG_SHORT');
    }
    const buf = synthBytes(raw);
    if (!buf || buf.length < 44) return mainErr('ERR_AUDIO_INVALID_WAV');

    const full = await synthWriteUnique(dir, synthSafeName(payload?.name), buf);
    return { ok: true, path: full, bytes: buf.length };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

ipcMain.handle('synth:open-folder', async () => {
  try {
    const dir = path.join(userDataDir(), 'generated');
    await fsp.mkdir(dir, { recursive: true });
    const err = await shell.openPath(dir);
    return err ? { ok: false, error: err } : { ok: true };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
});

// ---------------------------------------------------------------------------
// VST3 离线渲染（内置 Python + pedalboard）
//
// 应用里没法在渲染进程里直接加载 VST3，所以在 resources\py 里带了一份精简的
// Python 运行时和 pedalboard，主进程用 sidecar 的方式调它：
//   参数查询：python vst_render.py --job job.json  (mode=params / names)
//   渲染：    python vst_render.py --job job.json  (mode=render)
// 渲染结果写到 <userData>\cache\vst\<签名>\ 下，拖出/试听都用这个文件。
// ---------------------------------------------------------------------------

/** 内置运行时位置：打包后 resources/py，开发时项目根 pyrt/；macOS/Linux 自动回退系统 python3。 */
function vstRuntimeExe() {
  const roots = [];
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'py'));
  roots.push(path.join(SRC_DIR, '..', 'pyrt'));
  if (process.platform === 'win32') {
    for (const dir of roots) {
      const exe = path.join(dir, 'python.exe');
      if (fs.existsSync(exe)) return exe;
    }
    return null;
  }
  const relCandidates = ['bin/python3', 'bin/python', 'python3'];
  for (const dir of roots) {
    for (const rel of relCandidates) {
      const exe = path.join(dir, rel);
      if (fs.existsSync(exe)) return exe;
    }
  }
  const sysCandidates = ['/opt/homebrew/bin/python3', '/usr/local/bin/python3', '/usr/bin/python3'];
  for (const exe of sysCandidates) {
    if (fs.existsSync(exe)) return exe;
  }
  return 'python3';
}

/** 渲染脚本：打包后在 resources\py 里，开发时用 src\vst。 */
function vstRenderScript() {
  const roots = [];
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'py', 'vst_render.py'));
  roots.push(path.join(SRC_DIR, 'vst', 'vst_render.py'));
  for (const p of roots) if (fs.existsSync(p)) return p;
  return null;
}

let activeVstEditorChild = null;

function closeVstLiveSocket() { /* 3.5.0 已升级为 stdin/stdout 零依赖管道，无需额外 socket */ }

function sendVstLiveCmd(obj) {
  const c = activeVstEditorChild;
  if (!c || c.killed || c.exitCode !== null || !c.stdin || c.stdin.destroyed) return false;
  try {
    c.stdin.write(JSON.stringify(obj) + '\n');
    return true;
  } catch {
    return false;
  }
}

function getMainWindowHwndInt() {
  try {
    if (!mainWindow || mainWindow.isDestroyed() || process.platform !== 'win32') return 0;
    const buf = mainWindow.getNativeWindowHandle();
    if (!buf || !buf.length) return 0;
    if (buf.length >= 8 && typeof buf.readBigUInt64LE === 'function') {
      return Number(buf.readBigUInt64LE(0));
    }
    return buf.readUInt32LE(0);
  } catch {
    return 0;
  }
}

/** 计算 SoundBin 软件内部的默认原厂插件停靠框（避开顶栏和底部波形台，转换为物理屏幕像素）。 */
function computeVstDockScreenRect() {
  try {
    if (!mainWindow || mainWindow.isDestroyed()) return { x: 160, y: 120, w: 920, h: 560 };
    const b = mainWindow.getContentBounds();
    const padX = Math.max(24, Math.round(b.width * 0.06));
    const topBar = 64;
    const bottomDeck = Math.min(250, Math.round(b.height * 0.30));
    const dipRect = {
      x: b.x + padX,
      y: b.y + topBar,
      width: Math.max(420, b.width - padX * 2),
      height: Math.max(260, b.height - topBar - bottomDeck)
    };
    const phys = (process.platform === 'win32' && typeof screen.dipToScreenRect === 'function')
      ? screen.dipToScreenRect(mainWindow, dipRect)
      : dipRect;
    return {
      x: Math.round(phys.x),
      y: Math.round(phys.y),
      w: Math.max(360, Math.round(phys.width)),
      h: Math.max(240, Math.round(phys.height))
    };
  } catch {
    return { x: 160, y: 120, w: 920, h: 560 };
  }
}

let activeVstEditorHelper = null;

function stopWin32VstWindowHelper(immediate = false) {
  const h = activeVstEditorHelper;
  activeVstEditorHelper = null;
  if (!h || h.killed || h.exitCode !== null) return;
  if (immediate && process.platform === 'win32' && h.pid) {
    killProcTreeSyncWin(h.pid);
    try { h.kill(); } catch { /* ignore */ }
    return;
  }
  try {
    if (h.stdin && !h.stdin.destroyed) h.stdin.write('exit\n');
  } catch { /* ignore */ }
  const t = setTimeout(() => {
    try { if (h.exitCode === null) h.kill(); } catch { /* ignore */ }
  }, 500);
  if (t && typeof t.unref === 'function') t.unref();
}

/** 3.5.0 Windows 原生 .NET P/Invoke 插件窗辅助器（不依赖 Python _ctypes）：
 * 1) 过滤 IME/UAC 浮层，精准锁定真正主插件窗口；
 * 2) 补全可拖标题栏与可缩放边框 (WS_CAPTION|WS_SYSMENU|WS_THICKFRAME)，精准居中停靠到 SoundBin 软件内部；
 * 3) 绑定 Owned Floating Window、支持随主窗平移 (move)、一键归位 (dock)、优雅关闭 (WM_CLOSE)、Pin 置顶与安全热键透传。 */
function startWin32VstWindowHelper(targetPid, ownerHwnd = 0, initialPinned = false, dockRect = null, pluginTitle = '') {
  if (process.platform !== 'win32' || !targetPid) return null;
  stopWin32VstWindowHelper();
  const r = dockRect || computeVstDockScreenRect();
  const safeTitle = String(pluginTitle || 'VST3 插件').replace(/[\r\n'"]/g, ' ').slice(0, 60);
  const cs = `
using System;
using System.IO;
using System.Text;
using System.Threading;
using System.Diagnostics;
using System.Runtime.InteropServices;

public class SbVstHelperV2 {
  const int GWL_STYLE = -16;
  const int GWL_EXSTYLE = -20;
  const int GWLP_HWNDPARENT = -8;
  const uint GW_OWNER = 4;
  const long WS_CAPTION = 0x00C00000L;
  const long WS_SYSMENU = 0x00080000L;
  const long WS_THICKFRAME = 0x00040000L;
  const long WS_MAXIMIZEBOX = 0x00010000L;
  const long WS_EX_TOPMOST = 0x00000008L;
  const uint WM_CLOSE = 0x0010;
  const uint WM_QUIT = 0x0012;
  const int WH_KEYBOARD_LL = 13;
  const int WM_KEYDOWN = 0x0100;
  const int WM_SYSKEYDOWN = 0x0104;
  const uint GUI_CARETBLINKING = 0x0001;
  const int IDC_IBEAM = 32513;
  static readonly IntPtr HWND_TOP = new IntPtr(0);
  static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
  static readonly IntPtr HWND_NOTOPMOST = new IntPtr(-2);
  const uint SWP_NOSIZE = 0x0001;
  const uint SWP_NOMOVE = 0x0002;
  const uint SWP_NOZORDER = 0x0004;
  const uint SWP_NOACTIVATE = 0x0010;
  const uint SWP_FRAMECHANGED = 0x0020;
  const uint SWP_SHOWWINDOW = 0x0040;

  delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  delegate IntPtr LowLevelKeyboardProc(int nCode, IntPtr wParam, IntPtr lParam);

  [StructLayout(LayoutKind.Sequential)]
  struct KBDLLHOOKSTRUCT { public uint vkCode, scanCode, flags, time; public UIntPtr dwExtraInfo; }
  [StructLayout(LayoutKind.Sequential)]
  struct RECT { public int Left, Top, Right, Bottom; }
  [StructLayout(LayoutKind.Sequential)]
  struct POINT { public int X, Y; }
  [StructLayout(LayoutKind.Sequential)]
  struct CURSORINFO { public uint cbSize, flags; public IntPtr hCursor; public POINT ptScreenPos; }
  [StructLayout(LayoutKind.Sequential)]
  struct GUITHREADINFO {
    public uint cbSize, flags;
    public IntPtr hwndActive, hwndFocus, hwndCapture, hwndMenuOwner, hwndMoveSize, hwndCaret;
    public RECT rcCaret;
  }
  [StructLayout(LayoutKind.Sequential)]
  struct MSG { public IntPtr hwnd; public uint message; public UIntPtr wParam; public IntPtr lParam; public uint time; public int ptX, ptY; }

  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lp);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll", EntryPoint="GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr64(IntPtr h, int idx);
  [DllImport("user32.dll", EntryPoint="GetWindowLongW")] static extern IntPtr GetWindowLong32(IntPtr h, int idx);
  [DllImport("user32.dll", EntryPoint="SetWindowLongPtrW")] static extern IntPtr SetWindowLongPtr64(IntPtr h, int idx, IntPtr val);
  [DllImport("user32.dll", EntryPoint="SetWindowLongW")] static extern IntPtr SetWindowLong32(IntPtr h, int idx, IntPtr val);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern bool SetWindowTextW(IntPtr h, string text);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern bool PostThreadMessageW(uint tid, uint msg, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint tid, ref GUITHREADINFO info);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder sb, int max);
  [DllImport("user32.dll")] static extern bool GetCursorInfo(ref CURSORINFO pci);
  [DllImport("user32.dll")] static extern IntPtr LoadCursorW(IntPtr hInst, IntPtr lpCursorName);
  [DllImport("imm32.dll")] static extern IntPtr ImmGetContext(IntPtr hWnd);
  [DllImport("imm32.dll")] static extern bool ImmGetOpenStatus(IntPtr hIMC);
  [DllImport("imm32.dll")] static extern bool ImmReleaseContext(IntPtr hWnd, IntPtr hIMC);
  [DllImport("user32.dll")] static extern IntPtr SetWindowsHookExW(int id, LowLevelKeyboardProc fn, IntPtr hMod, uint tid);
  [DllImport("user32.dll")] static extern bool UnhookWindowsHookEx(IntPtr hhk);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hhk, int nCode, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessageW(out MSG msg, IntPtr h, uint min, uint max);
  [DllImport("user32.dll")] static extern bool TranslateMessage(ref MSG msg);
  [DllImport("user32.dll")] static extern IntPtr DispatchMessageW(ref MSG msg);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();

  static volatile IntPtr _pluginHwnd = IntPtr.Zero;
  static volatile uint _hookTid = 0;
  static volatile bool _stop = false;
  static volatile bool _userPinned = false;
  static volatile int _dockX = 160, _dockY = 120, _dockW = 920, _dockH = 560;
  static long _lastTypingTicks = 0;
  static IntPtr _ibeamCursor = IntPtr.Zero;
  static LowLevelKeyboardProc _hookDelegate;

  static long GetLong(IntPtr h, int idx) {
    return IntPtr.Size == 8 ? GetWindowLongPtr64(h, idx).ToInt64() : GetWindowLong32(h, idx).ToInt64();
  }
  static void SetLong(IntPtr h, int idx, long val) {
    try {
      if (IntPtr.Size == 8) SetWindowLongPtr64(h, idx, new IntPtr(val));
      else SetWindowLong32(h, idx, new IntPtr(val));
    } catch {}
  }

  static void EnsureOwnerAndZ(IntPtr h, IntPtr owner, bool bringAboveOwner) {
    if (h == IntPtr.Zero || !IsWindow(h)) return;
    try {
      if (owner != IntPtr.Zero && IsWindow(owner)) {
        if (GetWindow(h, GW_OWNER) != owner) {
          SetLong(h, GWLP_HWNDPARENT, owner.ToInt64());
        }
        bool ownerTopMost = (GetLong(owner, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
        bool wantTopMost = _userPinned || ownerTopMost;
        bool isTopMost = (GetLong(h, GWL_EXSTYLE) & WS_EX_TOPMOST) != 0;
        if (wantTopMost != isTopMost) {
          SetWindowPos(h, wantTopMost ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        } else if (bringAboveOwner) {
          SetWindowPos(h, wantTopMost ? HWND_TOPMOST : HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
      } else {
        SetWindowPos(h, _userPinned ? HWND_TOPMOST : HWND_NOTOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
      }
    } catch {}
  }

  static void DockWindow(IntPtr h, int dx, int dy, int dw, int dh, string title, IntPtr owner) {
    if (h == IntPtr.Zero || !IsWindow(h)) return;
    try {
      long st = GetLong(h, GWL_STYLE);
      long want = st | WS_CAPTION | WS_SYSMENU | WS_THICKFRAME | WS_MAXIMIZEBOX;
      if (want != st) SetLong(h, GWL_STYLE, want);
      if (!string.IsNullOrEmpty(title)) SetWindowTextW(h, "SoundBin · " + title);
      RECT cur;
      GetWindowRect(h, out cur);
      int w = Math.Max(300, cur.Right - cur.Left);
      int hh = Math.Max(200, cur.Bottom - cur.Top);
      if (dw > 360 && w > dw) w = dw;
      if (dh > 240 && hh > dh) hh = dh;
      int x = dx + Math.Max(0, (dw - w) / 2);
      int y = dy + Math.Max(0, (dh - hh) / 2);
      // 兼容多屏负坐标：仅当目标区域位于主屏正坐标且标题栏被顶出屏幕顶边时做下限夹紧
      if (dy >= 0 && y < 12) y = 12;
      if (dx >= 0 && x < 12) x = 12;
      SetWindowPos(h, IntPtr.Zero, x, y, w, hh, SWP_NOZORDER | SWP_FRAMECHANGED | SWP_SHOWWINDOW | SWP_NOACTIVATE);
      EnsureOwnerAndZ(h, owner, true);
    } catch {}
  }

  static void ShiftWindow(IntPtr h, int deltaX, int deltaY) {
    if (h == IntPtr.Zero || !IsWindow(h)) return;
    try {
      RECT cur;
      if (!GetWindowRect(h, out cur)) return;
      SetWindowPos(h, IntPtr.Zero, cur.Left + deltaX, cur.Top + deltaY, 0, 0, SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE);
    } catch {}
  }

  static IntPtr FindPluginWindow(uint targetPid) {
    IntPtr best = IntPtr.Zero;
    long bestArea = 0;
    EnumWindows((h, lp) => {
      if (!IsWindowVisible(h)) return true;
      uint pid = 0;
      GetWindowThreadProcessId(h, out pid);
      if (pid != targetPid) return true;
      var cl = new StringBuilder(128);
      GetClassNameW(h, cl, 128);
      string cls = cl.ToString();
      if (cls.StartsWith("UAC_") || cls.Contains("Input Indicator") || cls.Contains("IME") || cls.Contains("MSCTFIME")) return true;
      RECT r;
      GetWindowRect(h, out r);
      long w = r.Right - r.Left, hh = r.Bottom - r.Top;
      if (w > 120 && hh > 80 && w * hh > bestArea) {
        bestArea = w * hh;
        best = h;
      }
      return true;
    }, IntPtr.Zero);
    return best;
  }

  static bool IsTypingVk(int vk, bool ctrl, bool alt) {
    if (alt) return false;
    if (ctrl) return vk == 0x56 || vk == 0x41 || vk == 0x58;
    if ((vk >= 0x30 && vk <= 0x39) || (vk >= 0x41 && vk <= 0x5A) || (vk >= 0x60 && vk <= 0x6F)) return true;
    return vk == 0x08 || vk == 0x2E || (vk >= 0xBA && vk <= 0xC0) || (vk >= 0xDB && vk <= 0xDE);
  }

  static bool IsEditFocused(IntPtr h) {
    try {
      long lastTicks = Interlocked.Read(ref _lastTypingTicks);
      if (lastTicks > 0 && (DateTime.UtcNow.Ticks - lastTicks) < TimeSpan.TicksPerMillisecond * 2800) {
        return true;
      }
      uint dummy;
      uint tid = GetWindowThreadProcessId(h, out dummy);
      if (tid != 0) {
        var gti = new GUITHREADINFO();
        gti.cbSize = (uint)Marshal.SizeOf(typeof(GUITHREADINFO));
        if (GetGUIThreadInfo(tid, ref gti)) {
          if (gti.hwndCaret != IntPtr.Zero || (gti.flags & GUI_CARETBLINKING) != 0) return true;
          if ((gti.rcCaret.Right - gti.rcCaret.Left) > 0 || (gti.rcCaret.Bottom - gti.rcCaret.Top) > 0) return true;
          IntPtr fh = gti.hwndFocus != IntPtr.Zero ? gti.hwndFocus : gti.hwndCaret;
          if (fh != IntPtr.Zero) {
            var sb = new StringBuilder(128);
            GetClassNameW(fh, sb, 128);
            string cls = sb.ToString().ToLowerInvariant();
            if (cls.Contains("edit") || cls.Contains("richedit") || cls.Contains("textbox")) return true;
          }
        }
      }
      try {
        IntPtr fg = GetForegroundWindow();
        if (fg != IntPtr.Zero) {
          IntPtr himc = ImmGetContext(fg);
          if (himc != IntPtr.Zero) {
            try { if (ImmGetOpenStatus(himc)) return true; } finally { ImmReleaseContext(fg, himc); }
          }
        }
      } catch {}
      if (_ibeamCursor != IntPtr.Zero) {
        var ci = new CURSORINFO();
        ci.cbSize = (uint)Marshal.SizeOf(typeof(CURSORINFO));
        if (GetCursorInfo(ref ci) && (ci.flags & 1) != 0 && ci.hCursor == _ibeamCursor) return true;
      }
      return false;
    } catch { return false; }
  }

  static IntPtr HookProc(int nCode, IntPtr wParam, IntPtr lParam) {
    try {
      int wp = wParam.ToInt32();
      if (nCode >= 0 && (wp == WM_KEYDOWN || wp == WM_SYSKEYDOWN)) {
        IntPtr cur = _pluginHwnd;
        if (cur != IntPtr.Zero) {
          IntPtr fg = GetForegroundWindow();
          if (fg == cur || GetAncestor(fg, 2) == cur) {
            var kb = (KBDLLHOOKSTRUCT)Marshal.PtrToStructure(lParam, typeof(KBDLLHOOKSTRUCT));
            int vk = (int)kb.vkCode;
            bool ctrl = (GetAsyncKeyState(0x11) & 0x8000) != 0;
            bool shift = (GetAsyncKeyState(0x10) & 0x8000) != 0;
            bool alt = (GetAsyncKeyState(0x12) & 0x8000) != 0;
            if (IsTypingVk(vk, ctrl, alt)) {
              Interlocked.Exchange(ref _lastTypingTicks, DateTime.UtcNow.Ticks);
            } else if (!IsEditFocused(cur)) {
              string action = null;
              if (vk == 0x20 && !ctrl && !shift && !alt) action = "play-toggle";
              else if (vk == 0x26 && !ctrl && !shift && !alt) action = "prev-track";
              else if (vk == 0x28 && !ctrl && !shift && !alt) action = "next-track";
              else if (vk == 0x4C && ctrl && !shift && !alt) action = "loop-toggle";
              else if (vk == 0x42 && ctrl && shift && !alt) action = "fx-bypass";
              if (action != null) {
                Console.WriteLine("{\\"event\\":\\"hotkey\\",\\"action\\":\\"" + action + "\\"}");
                Console.Out.Flush();
                return new IntPtr(1);
              }
            }
          }
        }
      }
    } catch {}
    return CallNextHookEx(IntPtr.Zero, nCode, wParam, lParam);
  }

  public static void Run(int targetPid, long ownerHwnd, bool pinned, int dx, int dy, int dw, int dh, string title) {
    _userPinned = pinned;
    _dockX = dx; _dockY = dy; _dockW = dw; _dockH = dh;
    try { _ibeamCursor = LoadCursorW(IntPtr.Zero, new IntPtr(IDC_IBEAM)); } catch {}
    IntPtr ownerPtr = ownerHwnd != 0 ? new IntPtr(ownerHwnd) : IntPtr.Zero;

    var tWatch = new Thread(() => {
      try {
        var proc = Process.GetProcessById(targetPid);
        proc.WaitForExit();
      } catch {}
      _stop = true;
      if (_hookTid != 0) PostThreadMessageW(_hookTid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
    });
    tWatch.IsBackground = true;
    tWatch.Start();

    var tIn = new Thread(() => {
      try {
        string line;
        while (!_stop && (line = Console.ReadLine()) != null) {
          string cmd = line.Trim();
          string low = cmd.ToLowerInvariant();
          if (low == "close") {
            IntPtr h = _pluginHwnd != IntPtr.Zero ? _pluginHwnd : FindPluginWindow((uint)targetPid);
            if (h != IntPtr.Zero) PostMessageW(h, WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
          } else if (low == "pin:1") {
            _userPinned = true;
            IntPtr h = _pluginHwnd != IntPtr.Zero ? _pluginHwnd : FindPluginWindow((uint)targetPid);
            EnsureOwnerAndZ(h, ownerPtr, true);
          } else if (low == "pin:0") {
            _userPinned = false;
            IntPtr h = _pluginHwnd != IntPtr.Zero ? _pluginHwnd : FindPluginWindow((uint)targetPid);
            EnsureOwnerAndZ(h, ownerPtr, false);
          } else if (low.StartsWith("move:")) {
            var parts = cmd.Substring(5).Split(',');
            int mx, my;
            if (parts.Length == 2 && int.TryParse(parts[0], out mx) && int.TryParse(parts[1], out my)) {
              _dockX += mx; _dockY += my;
              ShiftWindow(_pluginHwnd, mx, my);
            }
          } else if (low.StartsWith("dock:")) {
            var parts = cmd.Substring(5).Split(',');
            int rx, ry, rw, rh;
            if (parts.Length == 4 && int.TryParse(parts[0], out rx) && int.TryParse(parts[1], out ry) && int.TryParse(parts[2], out rw) && int.TryParse(parts[3], out rh)) {
              _dockX = rx; _dockY = ry; _dockW = rw; _dockH = rh;
              IntPtr h = _pluginHwnd != IntPtr.Zero ? _pluginHwnd : FindPluginWindow((uint)targetPid);
              DockWindow(h, rx, ry, rw, rh, title, ownerPtr);
            }
          } else if (low == "exit") {
            _stop = true;
            if (_hookTid != 0) PostThreadMessageW(_hookTid, WM_QUIT, IntPtr.Zero, IntPtr.Zero);
            break;
          }
        }
      } catch {}
    });
    tIn.IsBackground = true;
    tIn.Start();

    // 3.5.0 持续守护线程：彻底根治概率性左上角卡死（插件晚建主窗/首帧重置位置）与点击主窗后插件被盖住！
    var tGuard = new Thread(() => {
      DateTime dockedAt = DateTime.MinValue;
      IntPtr lastFg = IntPtr.Zero;
      while (!_stop) {
        try {
          IntPtr found = FindPluginWindow((uint)targetPid);
          if (found != IntPtr.Zero) {
            if (found != _pluginHwnd) {
              _pluginHwnd = found;
              dockedAt = DateTime.UtcNow;
              DockWindow(found, _dockX, _dockY, _dockW, _dockH, title, ownerPtr);
            } else {
              // 出现后的前 4 秒内持续防回弹到屏幕外 (兼容多屏负坐标：相对停靠区判断) 或丢失标题栏，4 秒后尊重用户手动拖动
              bool inGrace = (DateTime.UtcNow - dockedAt).TotalSeconds < 4.0;
              if (inGrace) {
                RECT rc;
                long st = GetLong(found, GWL_STYLE);
                bool badPos = GetWindowRect(found, out rc) && (
                  (_dockY >= 0 && rc.Top < 6) ||
                  (_dockX >= 0 && rc.Left < -2) ||
                  (rc.Top < _dockY - 80 || rc.Left < _dockX - 80)
                );
                bool badStyle = (st & WS_CAPTION) == 0 || (st & WS_THICKFRAME) == 0;
                if (badPos || badStyle) {
                  DockWindow(found, _dockX, _dockY, _dockW, _dockH, title, ownerPtr);
                }
              }
              // 每次核对 Owner 与置顶一致性：当用户点击 SoundBin 主窗时，插件窗绝不被主窗覆盖
              IntPtr fg = GetForegroundWindow();
              bool ownerJustActivated = (ownerPtr != IntPtr.Zero && fg == ownerPtr && lastFg != ownerPtr);
              lastFg = fg;
              EnsureOwnerAndZ(found, ownerPtr, ownerJustActivated);
            }
          }
        } catch {}
        Thread.Sleep(180);
      }
    });
    tGuard.IsBackground = true;
    tGuard.Start();

    _hookTid = GetCurrentThreadId();
    _hookDelegate = new LowLevelKeyboardProc(HookProc);
    IntPtr hhk = SetWindowsHookExW(WH_KEYBOARD_LL, _hookDelegate, IntPtr.Zero, 0);
    if (hhk == IntPtr.Zero) {
      while (!_stop) Thread.Sleep(100);
      return;
    }
    try {
      MSG msg;
      while (!_stop && GetMessageW(out msg, IntPtr.Zero, 0, 0) > 0) {
        TranslateMessage(ref msg);
        DispatchMessageW(ref msg);
      }
    } finally {
      UnhookWindowsHookEx(hhk);
    }
  }
}
`;
  const csHash = crypto.createHash('sha1').update(cs).digest('hex').slice(0, 8);
  const psScript = `param([int]$TargetPid,[long]$OwnerHwnd,[int]$Pinned,[int]$Dx,[int]$Dy,[int]$Dw,[int]$Dh,[string]$Title,[string]$DllPath)
$loaded = $false
if ((Test-Path -LiteralPath $DllPath) -and ((Get-Item -LiteralPath $DllPath -ErrorAction SilentlyContinue).Length -gt 1024)) {
  try { Add-Type -Path $DllPath -ErrorAction Stop; $loaded = $true } catch { Remove-Item -Force -LiteralPath $DllPath -ErrorAction SilentlyContinue }
}
if (-not $loaded) {
  $src = @'
${cs}
'@
  try {
    $tmpDll = $DllPath + '.' + $PID + '.tmp'
    Add-Type -TypeDefinition $src -OutputAssembly $tmpDll -ErrorAction Stop
    try { Move-Item -Force -LiteralPath $tmpDll -Destination $DllPath } catch { Remove-Item -Force -LiteralPath $tmpDll -ErrorAction SilentlyContinue }
    Add-Type -Path $DllPath -ErrorAction Stop
    $loaded = $true
  } catch {
    Add-Type -TypeDefinition $src -ErrorAction Stop
  }
}
[SbVstHelperV2]::Run($TargetPid, $OwnerHwnd, ($Pinned -ne 0), $Dx, $Dy, $Dw, $Dh, $Title)
`;
  try {
    const helperDir = path.join(cacheDir(), 'vst');
    fs.mkdirSync(helperDir, { recursive: true });
    const psPath = path.join(helperDir, `sb_vst_helper_${csHash}.ps1`);
    const dllPath = path.join(helperDir, `SbVstHelper_${csHash}.dll`);
    if (!fs.existsSync(psPath)) {
      fs.writeFileSync(psPath, '\uFEFF' + psScript, 'utf8');
    }
    const { spawn } = require('node:child_process');
    const helper = spawn('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-STA',
      '-File', psPath,
      String(Number(targetPid)),
      String(Number(ownerHwnd) || 0),
      initialPinned ? '1' : '0',
      String(r.x), String(r.y), String(r.w), String(r.h),
      safeTitle,
      dllPath
    ], {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore']
    });
    activeVstEditorHelper = helper;
    let buf = '';
    helper.stdout.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.event === 'hotkey' && msg.action && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vst:hotkey', msg.action);
          }
        } catch { /* ignore */ }
      }
    });
    helper.on('close', () => {
      if (activeVstEditorHelper === helper) activeVstEditorHelper = null;
    });
    helper.on('error', () => {
      if (activeVstEditorHelper === helper) activeVstEditorHelper = null;
    });
    return helper;
  } catch {
    return null;
  }
}

let activeVstCloseKillTimer = null;

function closeActiveVstEditor(opts = {}) {
  const skipRender = !!(opts && opts.skipRender);
  return new Promise((resolve) => {
    closeVstLiveSocket();
    const child = activeVstEditorChild;
    const helper = activeVstEditorHelper;
    if (!child || child.killed || child.exitCode !== null) {
      activeVstEditorChild = null;
      stopWin32VstWindowHelper();
      resolve({ ok: true, wasOpen: false });
      return;
    }
    let settled = false;
    const clearKill = () => {
      if (activeVstCloseKillTimer) {
        clearTimeout(activeVstCloseKillTimer);
        activeVstCloseKillTimer = null;
      }
    };
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      clearKill();
      stopWin32VstWindowHelper();
      resolve({ ok, wasOpen: true });
    };
    child.once('close', () => finish(true));
    try {
      if (skipRender && child.stdin && !child.stdin.destroyed) {
        child.stdin.write(JSON.stringify({ cmd: 'skip_render' }) + '\n');
      }
      if (helper && !helper.killed && helper.exitCode === null && helper.stdin && !helper.stdin.destroyed) {
        helper.stdin.write('close\n');
      }
      if (child.stdin && !child.stdin.destroyed) {
        child.stdin.write('close\n');
      } else if (!helper) {
        child.kill();
      }
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    // 3.5.0 仅在插件窗卡死未响应 WM_CLOSE 时 2.5s 强杀；若收到 editor_closed 事件则自动切到 120s 渲染保护超时，绝不中断长音频直渲！
    clearKill();
    activeVstCloseKillTimer = setTimeout(() => {
      activeVstCloseKillTimer = null;
      try { child.kill(); } catch { /* ignore */ }
      finish(true);
    }, 2500);
  });
}

const pendingVstSnapshots = new Map();

/** 跑一次 sidecar，返回脚本最后一行 JSON（editor 模式实时转发插件热键事件、实时音频流与开窗活体快照）。 */
async function vstRunJob(job, timeoutMs = 240000, { isEditor = false, pluginTitle = '' } = {}) {
  const exe = vstRuntimeExe();
  const script = vstRenderScript();
  if (!exe) return mainErr('ERR_VST_NO_PY');
  if (!script) return mainErr('ERR_VST_NO_SCRIPT');

  const tmpDir = path.join(cacheDir(), 'vst', 'jobs');
  await fsp.mkdir(tmpDir, { recursive: true });
  const jobPayload = Object.assign({}, job);
  if (isEditor && process.platform === 'win32') {
    // 3.7.0 Phase 2 (P0-8): Windows 下由 SbVstHelperV2 统一接管键盘钩子，告知 Python 端不重复装钩子
    jobPayload.externalWin32Helper = true;
  }
  const jobPath = path.join(tmpDir, `job_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.json`);
  await fsp.writeFile(jobPath, JSON.stringify(jobPayload), 'utf8');

  return await new Promise((resolve) => {
    const { spawn } = require('node:child_process');
    const child = spawn(exe, [script, '--job', jobPath], {
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' },
    });
    if (isEditor) {
      activeVstEditorChild = child;
      if (process.platform === 'win32' && child.pid) {
        startWin32VstWindowHelper(
          child.pid,
          jobPayload.ownerHwnd || 0,
          !!jobPayload.pinned,
          computeVstDockScreenRect(),
          pluginTitle || jobPayload.pluginName || path.basename(jobPayload.plugin || '', path.extname(jobPayload.plugin || ''))
        );
      }
    }
    let out = '';
    let lineBuf = '';
    let err = '';
    let done = false;
    const finish = (payload) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (isEditor && activeVstEditorChild === child) {
        activeVstEditorChild = null;
        if (activeVstCloseKillTimer) { clearTimeout(activeVstCloseKillTimer); activeVstCloseKillTimer = null; }
        for (const [reqId, pending] of pendingVstSnapshots.entries()) {
          clearTimeout(pending.timer);
          pending.resolve({ ok: false, error: 'editor_closed' });
          pendingVstSnapshots.delete(reqId);
        }
        closeVstLiveSocket();
        stopWin32VstWindowHelper();
      }
      fsp.unlink(jobPath).catch(() => {});
      resolve(payload);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 已经退出了 */ }
      finish(mainErr('ERR_VST_TIMEOUT', { sec: Math.round(timeoutMs / 1000) }));
    }, timeoutMs);

    child.stdout.on('data', (b) => {
      const chunk = b.toString('utf8');
      if (!isEditor) {
        out += chunk;
        return;
      }
      lineBuf += chunk;
      let nl;
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg && msg.event === 'live_snapshot' && msg.reqId) {
            const pending = pendingVstSnapshots.get(msg.reqId);
            if (pending) {
              clearTimeout(pending.timer);
              pendingVstSnapshots.delete(msg.reqId);
              pending.resolve(msg);
            }
            continue;
          }
          if (msg && msg.event === 'editor_closed') {
            if (activeVstCloseKillTimer) {
              clearTimeout(activeVstCloseKillTimer);
              activeVstCloseKillTimer = setTimeout(() => {
                activeVstCloseKillTimer = null;
                try { child.kill(); } catch { /* ignore */ }
              }, 120000);
            }
            continue;
          }
          if (msg && msg.event === 'live_pcm' && msg.b64) {
            if (mainWindow && !mainWindow.isDestroyed()) {
              const raw = Buffer.from(msg.b64, 'base64');
              mainWindow.webContents.send('vst:live-pcm', {
                pos: Number(msg.pos) || 0,
                frames: Number(msg.frames) || 0,
                sr: Number(msg.sr) || 48000,
                pcm: new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
              });
            }
            continue;
          }
          if (msg && msg.event === 'hotkey' && msg.action && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vst:hotkey', msg.action);
            continue;
          }
          if (msg && msg.event === 'live_ready' && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vst:live-ready', { ok: true, sr: Number(msg.sr) || 48000 });
            continue;
          }
          if (msg && msg.event === 'live_ended' && mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('vst:live-ended', {});
            continue;
          }
          if (msg && typeof msg.ok === 'boolean') {
            out = line;
          }
        } catch { /* ignore */ }
      }
    });
    child.stderr.on('data', (b) => { err += b.toString('utf8'); });
    child.on('error', (e) => finish(mainErr('ERR_VST_SPAWN', { detail: e.message })));
    child.on('close', () => {
      const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      let parsed = null;
      for (let i = lines.length - 1; i >= 0; i--) {
        try {
          const obj = JSON.parse(lines[i]);
          if (obj && typeof obj.ok === 'boolean') { parsed = obj; break; }
        } catch { /* continue */ }
      }
      if (!parsed) {
        finish(mainErr('ERR_VST_NO_RESULT', null, { detail: (err || out).slice(-400) }));
        return;
      }
      finish(parsed);
    });
  });
}

/** 3.7.0 Phase 2 (2.2): 全格式进 VST3 — MP3/FLAC/OGG/AIFF/W64 等非 WAV 统一流式转为临时 32-bit Float WAV。 */
async function vstInputWav(item) {
  const src = item && item.path;
  if (!src || !fs.existsSync(src)) return mainErr('ERR_FILE_NOT_FOUND');
  if (path.extname(src).toLowerCase() === '.wav') return { ok: true, path: src };

  const st = await fsp.stat(src);
  const key = crypto.createHash('sha1')
    .update(`${src}|${st.size}|${Math.round(st.mtimeMs)}|f32`)
    .digest('hex')
    .slice(0, 10);
  const base = path.basename(src, path.extname(src)).replace(/[\\/:*?"<>|]/g, '_').slice(0, 64) || 'audio';
  const dest = path.join(cacheDir(), 'vst', 'input', `${base}_${key}.wav`);
  try {
    const dst = await fsp.stat(dest);
    if (dst.size > 44) return { ok: true, path: dest };
  } catch { /* 还没有缓存 */ }

  await fsp.mkdir(path.dirname(dest), { recursive: true });
  // 1) 优先用内置 pedalboard AudioFile 流式解码 MP3 / FLAC / OGG / AIFF / W64 为 32-bit Float WAV（零 OOM，保多声道与 >0dBFS 余量）
  const tc = await vstRunJob({ mode: 'transcode', in: src, out: dest }, 120000).catch(() => null);
  if (tc && tc.ok && fs.existsSync(dest)) {
    try {
      const dst = await fsp.stat(dest);
      if (dst.size > 44) return { ok: true, path: dest };
    } catch { /* fallback below */ }
  }

  // 2) 回退原生 PCM 写 WAV（W64 / 特殊 AIFF 等）
  const info = await audio.inspect(src).catch(() => null);
  if (info && info.ok && info.pcm) {
    const pcm = info.pcm;
    pcm.path = src;
    const dur = info.duration || (pcm.frames ? pcm.frames / (pcm.sampleRate || 44100) : 0);
    if (dur > 0) {
      const res = await audio.writeWavRegion(pcm, 0, dur, dest).catch(() => null);
      if (res && res.ok !== false && fs.existsSync(dest)) return { ok: true, path: dest };
    }
  }
  // 3) 仍无法由主进程直接解码（如 M4A/AAC/OPUS 等）：标记 needRendererDecode，由渲染层 Web Audio 解码成 32-bit Float WAV 临时文件
  return Object.assign(mainErr('ERR_AUDIO_DECODE'), { needRendererDecode: true });
}

ipcMain.handle('vst:status', async () => {
  const exe = vstRuntimeExe();
  return { ok: !!exe && !!vstRenderScript(), exe, script: vstRenderScript() };
});

ipcMain.handle('vst:names', async (_e, payload) => {
  const plugin = payload && payload.plugin;
  if (typeof plugin !== 'string' || !plugin) return mainErr('ERR_VST_NO_PLUGIN');
  // 壳插件（Waves 这种）列举子插件可能很慢，超时就放弃，不能把界面挂住
  return await vstRunJob({ mode: 'names', plugin }, 25000);
});

ipcMain.handle('vst:params', async (_e, payload) => {
  const plugin = payload && payload.plugin;
  if (typeof plugin !== 'string' || !plugin) return mainErr('ERR_VST_NO_PLUGIN');
  return await vstRunJob({
    mode: 'params',
    plugin,
    pluginName: payload.pluginName || null,
  }, 120000);
});

ipcMain.handle('vst:open-editor', async (_e, payload) => {
  const opts = payload || {};
  if (typeof opts.plugin !== 'string' || !opts.plugin) return mainErr('ERR_VST_NO_PLUGIN');
  if (!fs.existsSync(opts.plugin)) return mainErr('ERR_VST_PLUGIN_MISSING', { detail: opts.plugin });
  // 切换插件或重开前先自动关闭上一个原厂界面，彻底解决窗口关不掉/重叠问题
  await closeActiveVstEditor();
  let initWav = null;
  if (opts.audioPath && typeof opts.audioPath === 'string' && fs.existsSync(opts.audioPath)) {
    const prep = await vstInputWav({ path: opts.audioPath }).catch(() => null);
    if (prep && prep.ok && prep.path) initWav = prep.path;
  }
  const renderOutDir = path.join(cacheDir(), 'vst', 'live_out');
  const pluginTitle = opts.pluginName || path.basename(opts.plugin, path.extname(opts.plugin));
  const res = await vstRunJob({
    mode: 'editor',
    plugin: opts.plugin,
    pluginName: opts.pluginName || null,
    paramValues: opts.params || {},
    rawStateBase64: opts.rawStateBase64 || null,
    applyParamValues: opts.applyParamValues !== undefined ? !!opts.applyParamValues : !opts.rawStateBase64,
    ownerHwnd: getMainWindowHwndInt(),
    pinned: !!opts.pinned,
    liveAudio: opts.liveAudio !== false,
    in: initWav,
    renderOutDir,
    tailSeconds: 0.6,
    targetSampleRate: Number(opts.targetSampleRate) || 48000,
    initPos: Number(opts.initPos) || 0,
    initPlaying: !!opts.initPlaying,
    initLoop: !!opts.initLoop,
    wetDry: Number.isFinite(Number(opts.wetDry)) ? Math.max(0, Math.min(1, Number(opts.wetDry))) : 1,
    initBypass: !!opts.initBypass,
    clipStart: Number(opts.clipStart) || 0,
    clipEnd: Number(opts.clipEnd) || 0
  }, 1800000, { isEditor: true, pluginTitle });
  if (res && res.ok && res.renderedPath && opts.audioPath) {
    try {
      noteDerived({
        child: res.renderedPath,
        parent: opts.audioPath,
        kind: 'vst',
        params: { plugin: res.name || pluginTitle, wetDry: res.wetDry }
      });
    } catch { /* ignore */ }
  }
  return res;
});

ipcMain.handle('vst:close-editor', async (_e, payload) => {
  return await closeActiveVstEditor(payload || {});
});

ipcMain.handle('vst:center-editor', async () => {
  const helper = activeVstEditorHelper;
  if (!helper || helper.killed || helper.exitCode !== null || !helper.stdin || helper.stdin.destroyed) {
    return { ok: false };
  }
  try {
    const r = computeVstDockScreenRect();
    helper.stdin.write(`dock:${r.x},${r.y},${r.w},${r.h}\n`);
    return { ok: true };
  } catch {
    return { ok: false };
  }
});

ipcMain.handle('vst:live-cmd', async (_e, payload) => {
  const cmdObj = Object.assign({}, payload || {});
  if (cmdObj.cmd === 'load' && cmdObj.path && typeof cmdObj.path === 'string') {
    const prep = await vstInputWav({ path: cmdObj.path }).catch(() => null);
    if (!prep || !prep.ok || !prep.path) return { ok: false, error: '解码音频失败' };
    cmdObj.path = prep.path;
  }
  return { ok: sendVstLiveCmd(cmdObj) };
});

ipcMain.handle('vst:pin-editor', async (_e, payload) => {
  const cmd = payload && payload.pinned ? 'pin:1\n' : 'pin:0\n';
  let sent = false;
  const helper = activeVstEditorHelper;
  if (helper && !helper.killed && helper.exitCode === null && helper.stdin && !helper.stdin.destroyed) {
    try { helper.stdin.write(cmd); sent = true; } catch { /* ignore */ }
  }
  const child = activeVstEditorChild;
  if (child && !child.killed && child.exitCode === null && child.stdin && !child.stdin.destroyed) {
    try { child.stdin.write(cmd); sent = true; } catch { /* ignore */ }
  }
  return { ok: sent };
});

ipcMain.handle('vst:render', async (_e, payload) => {
  const opts = payload || {};
  if (typeof opts.plugin !== 'string' || !opts.plugin) return mainErr('ERR_VST_NO_PLUGIN');
  if (typeof opts.path !== 'string' || !opts.path) return mainErr('ERR_VST_NO_ASSET');
  if (!fs.existsSync(opts.plugin)) return mainErr('ERR_VST_PLUGIN_MISSING', { detail: opts.plugin });

  const prepared = await vstInputWav({ path: opts.path });
  if (!prepared.ok) return prepared;

  const st = await fsp.stat(opts.path);
  const wetDry = Number.isFinite(Number(opts.wetDry)) ? Math.max(0, Math.min(1, Number(opts.wetDry))) : 1;
  const rawStateHash = opts.rawStateBase64
    ? crypto.createHash('sha1').update(String(opts.rawStateBase64)).digest('hex').slice(0, 12)
    : '';
  const sig = crypto.createHash('sha1')
    .update(JSON.stringify({
      p: opts.path,
      s: st.size,
      m: Math.round(st.mtimeMs),
      plugin: opts.plugin,
      name: opts.pluginName || '',
      params: opts.params || {},
      rawStateHash,
      wetDry: Math.round(wetDry * 1000) / 1000,
      tail: opts.tailSeconds || 0,
    }))
    .digest('hex')
    .slice(0, 10);
  const base = path.basename(opts.path, path.extname(opts.path));
  const tag = (opts.label || path.basename(opts.plugin, path.extname(opts.plugin)))
    .replace(/[\\/:*?"<>|]/g, '_')
    .slice(0, 40);
  const cleanBase = opts.cleanBaseName
    ? String(opts.cleanBaseName).replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 96)
    : `${base}_${tag.replace(/\s+/g, '_')}`;
  const bitDepth = Number(opts.bitDepth) === 32 ? 32 : (Number(opts.bitDepth) === 16 ? 16 : 24);
  const targetSampleRate = Number(opts.targetSampleRate) > 0 ? Math.round(Number(opts.targetSampleRate)) : 0;
  const sig2 = crypto.createHash('sha1')
    .update(`${sig}|${bitDepth}|${targetSampleRate}|${cleanBase}`)
    .digest('hex')
    .slice(0, 12);
  const destDir = path.join(cacheDir(), 'vst', sig2);
  const dest = path.join(destDir, `${cleanBase || base}.wav`);
  await fsp.mkdir(destDir, { recursive: true });

  try {
    const dst = await fsp.stat(dest);
    if (dst.size > 44) {
      noteDerived({
        child: dest,
        parent: opts.parent || opts.path,
        kind: 'vst',
        params: { plugin: opts.pluginName || path.basename(opts.plugin), params: opts.params || null, wetDry },
      });
      return { ok: true, path: dest, cached: true, bytes: dst.size - 44, sig: sig2 };
    }
  } catch { /* 还没渲染过 */ }

  const res = await vstRunJob({
    mode: 'render',
    plugin: opts.plugin,
    pluginName: opts.pluginName || null,
    in: prepared.path,
    out: dest,
    paramValues: opts.params || {},
    rawStateBase64: opts.rawStateBase64 || null,
    applyParamValues: opts.applyParamValues !== undefined ? !!opts.applyParamValues : !opts.rawStateBase64,
    wetDry,
    tailSeconds: opts.tailSeconds || 0,
    bitDepth,
    targetSampleRate,
    preserveMono: !!opts.preserveMono,
  });
  if (!res.ok) return res;

  let bytes = 0;
  try { bytes = (await fsp.stat(dest)).size - 44; } catch { /* 插件没写出文件 */ }
  if (!bytes) return mainErr('ERR_VST_NO_AUDIO');
  noteDerived({
    child: dest,
    parent: opts.parent || opts.path,
    kind: 'vst',
    params: { plugin: opts.pluginName || path.basename(opts.plugin), params: opts.params || null },
  });
  return { ok: true, path: dest, bytes, channels: res.channels || 0, samplerate: res.samplerate || 0, sig: sig2 };
});

// 3.7.0 Phase 2 (2.2): 活体 VST3 状态快照与开窗直渲（无需先关插件窗口即可秒拖 DAW）
ipcMain.handle('vst:live-snapshot', async (_e, payload) => {
  const opts = payload || {};
  const child = activeVstEditorChild;
  if (!child || child.killed || child.exitCode !== null || !child.stdin || child.stdin.destroyed) {
    return { ok: false, notOpen: true };
  }
  let inPath = '';
  let outPath = '';
  if (opts.path && typeof opts.path === 'string' && fs.existsSync(opts.path)) {
    const prep = await vstInputWav({ path: opts.path });
    if (!prep || !prep.ok) return prep || mainErr('ERR_AUDIO_DECODE');
    inPath = prep.path;
    const cleanBase = String(opts.cleanBaseName || path.basename(opts.path, path.extname(opts.path)))
      .replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 96) || 'audio';
    const subSig = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const destDir = path.join(cacheDir(), 'vst', 'live_snap', subSig);
    await fsp.mkdir(destDir, { recursive: true });
    outPath = path.join(destDir, `${cleanBase}.wav`);
  }
  const reqId = `snap_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const timeoutMs = Math.max(5000, Math.min(90000, Number(opts.timeoutMs) || 30000));
  return await new Promise((resolve) => {
    const timer = setTimeout(() => {
      pendingVstSnapshots.delete(reqId);
      resolve({ ok: false, error: 'snapshot_timeout' });
    }, timeoutMs);
    pendingVstSnapshots.set(reqId, { resolve, timer });
    const ok = sendVstLiveCmd({
      cmd: inPath ? 'snapshot_render' : 'get_state',
      reqId,
      in: inPath,
      out: outPath,
      tailSeconds: Number.isFinite(Number(opts.tailSeconds)) ? Number(opts.tailSeconds) : 0.6,
      wetDry: opts.wetDry !== undefined ? Number(opts.wetDry) : undefined,
      bypass: opts.bypass !== undefined ? !!opts.bypass : undefined,
      bitDepth: Number(opts.bitDepth) === 32 ? 32 : (Number(opts.bitDepth) === 16 ? 16 : 24),
      targetSampleRate: Number(opts.targetSampleRate) > 0 ? Math.round(Number(opts.targetSampleRate)) : 0,
    });
    if (!ok) {
      clearTimeout(timer);
      pendingVstSnapshots.delete(reqId);
      resolve({ ok: false, error: 'send_failed' });
    }
  });
});

// 3.7.0 Phase 2 (2.2): 渲染层解码好的临时 32-bit Float WAV 落盘（用于 M4A/OPUS 或内置 DSP 前级结果喂给 VST3）
ipcMain.handle('audio:vst-temp-wav', async (_e, payload) => {
  try {
    const src = payload && payload.buffer;
    if (!src) return { ok: false, error: 'no-buffer' };
    const bytes = Buffer.isBuffer(src) ? src : Buffer.from(new Uint8Array(src));
    if (bytes.length < 44) return { ok: false, error: 'too-short' };
    if (bytes.length > 512 * 1024 * 1024) return { ok: false, error: 'too-big' };
    const sig = String(payload.sig || crypto.createHash('sha1').update(bytes.subarray(0, Math.min(4096, bytes.length))).digest('hex')).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 16) || 'tmp';
    const base = String(payload.base || 'audio').replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 64) || 'audio';
    const dir = path.join(cacheDir(), 'vst', 'input');
    await fsp.mkdir(dir, { recursive: true });
    const dest = path.join(dir, `${base}_${sig}.wav`);
    await fsp.writeFile(dest, bytes);
    return { ok: true, path: dest, bytes: bytes.length };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// 3.7.0 Phase 2 (2.2): 突破 480s / 120MB 天花板的原生分块流式统一烘焙管线（Trim → Fade → Reverse → Varispeed → 多声道 DSP → VST3）
ipcMain.handle('audio:bake-stream', async (_e, payload) => {
  try {
    const opts = payload || {};
    if (typeof opts.path !== 'string' || !opts.path || !fs.existsSync(opts.path)) {
      return mainErr('ERR_FILE_NOT_FOUND');
    }
    const st = await fsp.stat(opts.path);
    const bitDepth = Number(opts.bitDepth) === 32 ? 32 : (Number(opts.bitDepth) === 16 ? 16 : 24);
    const targetSampleRate = Number(opts.targetSampleRate) > 0 ? Math.round(Number(opts.targetSampleRate)) : 0;
    const cleanBase = String(opts.cleanBaseName || path.basename(opts.path, path.extname(opts.path)))
      .replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 96) || 'audio';
    const sig = crypto.createHash('sha1')
      .update(JSON.stringify({
        p: opts.path, s: st.size, m: Math.round(st.mtimeMs),
        clip: opts.clip || null, fade: opts.fade || null, reverse: !!opts.reverse,
        pitchSt: opts.pitchSt || 0, fx: opts.fx || null, vst: opts.vst ? {
          plugin: opts.vst.plugin, name: opts.vst.pluginName, rawLen: (opts.vst.rawStateBase64 || '').length,
          rawHash: opts.vst.rawStateBase64 ? crypto.createHash('sha1').update(String(opts.vst.rawStateBase64)).digest('hex').slice(0, 10) : '',
          wetDry: opts.vst.wetDry, params: opts.vst.paramValues || {}
        } : null,
        bitDepth, targetSampleRate, cleanBase
      }))
      .digest('hex').slice(0, 14);
    const destDir = fxCacheDir(sig);
    await fsp.mkdir(destDir, { recursive: true });
    const dest = path.join(destDir, `${cleanBase}.wav`);
    try {
      const dst = await fsp.stat(dest);
      if (dst.size > 44) return { ok: true, path: dest, cached: true, bytes: dst.size - 44, sig };
    } catch { /* render below */ }

    const res = await vstRunJob({
      mode: 'bake_stream',
      in: opts.path,
      out: dest,
      clip: opts.clip || null,
      fade: opts.fade || null,
      reverse: !!opts.reverse,
      pitchSt: Number(opts.pitchSt) || 0,
      fx: opts.fx || null,
      vst: opts.vst || null,
      bitDepth,
      targetSampleRate,
    }, 300000);
    if (!res || !res.ok) return res || mainErr('ERR_VST_NO_AUDIO');
    noteDerived({
      child: dest,
      parent: opts.parent || opts.path,
      kind: 'fx',
      params: { stream: true, reverse: !!opts.reverse, pitchSt: Number(opts.pitchSt) || 0, bitDepth, targetSampleRate },
    });
    return { ok: true, path: dest, bytes: res.bytes || 0, channels: res.channels || 0, samplerate: res.samplerate || 0, sig };
  } catch (err) {
    return { ok: false, error: String(err && err.message || err) };
  }
});

// ===========================================================================
// 3.5.0 DAW 深度联动（通用文件剪贴板 CF_HDROP / REAPER 原生 Spot / Pro Tools）
// ===========================================================================
function runPsEncoded(scriptText, timeoutMs = 6000) {
  const { execFile } = require('node:child_process');
  const b64 = Buffer.from(scriptText, 'utf16le').toString('base64');
  return new Promise((resolve) => {
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-STA', '-EncodedCommand', b64], {
      windowsHide: true,
      timeout: timeoutMs
    }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout: String(stdout || '').trim(), stderr: String(stderr || '').trim(), error: err ? String(err.message || err) : '' });
    });
  });
}

function probeLocalTcpPort(port, timeoutMs = 250) {
  const tcp = require('node:net');
  return new Promise((resolve) => {
    let settled = false;
    const sock = tcp.createConnection({ host: '127.0.0.1', port });
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function copyFilesToOsClipboard(filePaths) {
  const valid = (Array.isArray(filePaths) ? filePaths : [])
    .filter((p) => typeof p === 'string' && p && fs.existsSync(p));
  if (!valid.length) return { ok: false, error: '没有可复制的有效音频文件' };

  if (process.platform === 'win32') {
    // 3.5.0 使用 .NET SetFileDropList，彻底解决 Set-Clipboard -Path 把文件名里的 [ ] 当通配符导致复制失败的 Bug
    const addLines = valid
      .map((p) => `[void]$col.Add('${p.replace(/'/g, "''")}')`)
      .join('; ');
    const ps = `Add-Type -AssemblyName System.Windows.Forms; ` +
      `$col = New-Object System.Collections.Specialized.StringCollection; ` +
      `${addLines}; ` +
      `[System.Windows.Forms.Clipboard]::SetFileDropList($col)`;
    const r = await runPsEncoded(ps, 6000);
    if (!r.ok) return { ok: false, error: r.stderr || r.error || 'SetFileDropList 失败' };
    return { ok: true, count: valid.length, files: valid };
  }
  if (process.platform === 'darwin') {
    const { execFile } = require('node:child_process');
    const jsonPaths = JSON.stringify(valid);
    const jxa = `ObjC.import('AppKit'); ObjC.import('Foundation'); ` +
      `var pb = $.NSPasteboard.generalPasteboard; pb.clearContents; ` +
      `var arr = $.NSMutableArray.alloc.init; ` +
      `var list = ${jsonPaths}; ` +
      `for (var i = 0; i < list.length; i++) { arr.addObject($.NSURL.fileURLWithPath(list[i])); } ` +
      `pb.writeObjects(arr);`;
    const r = await new Promise((resolve) => {
      execFile('osascript', ['-l', 'JavaScript', '-e', jxa], { timeout: 5000 }, (err, _o, stderr) => {
        resolve({ ok: !err, error: stderr || (err ? err.message : '') });
      });
    });
    return r.ok ? { ok: true, count: valid.length, files: valid } : { ok: false, error: r.error || 'osascript 失败' };
  }
  return { ok: false, error: '当前系统暂不支持文件剪贴板' };
}

async function detectRunningDaws() {
  const ptslAlive = await probeLocalTcpPort(31416, 220);
  if (process.platform === 'win32') {
    // 3.5.0 / 3.7.0 进程存在判断与 .Path 读取解耦 + 单 DAW 极速零编译路径 + 多 DAW Win32 Z-order 活跃感知
    const ps = `$rpAll = @(Get-Process -Name 'reaper' -ErrorAction SilentlyContinue); ` +
      `$rpVis = $rpAll | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1; ` +
      `$rp = if ($rpVis) { $rpVis } else { $rpAll | Select-Object -First 1 }; ` +
      `$pp = Get-Process -Name 'ProTools' -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
      `$wp = Get-Process -Name 'Wwise' -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
      `$re = ''; if ($rp) { try { $re = [string]$rp.Path } catch {} }; ` +
      `$pe = ''; if ($pp) { try { $pe = [string]$pp.Path } catch {} }; ` +
      `$fgDaw = ''; $topDaw = ''; ` +
      `$dawCnt = ([int][bool]$rp) + ([int][bool]$pp) + ([int][bool]$wp); ` +
      `if ($dawCnt -eq 1) { ` +
      `  $topDaw = if ($pp) { 'protools' } elseif ($rp) { 'reaper' } else { 'wwise' }; ` +
      `} elseif ($dawCnt -ge 2) { ` +
      `  try { ` +
      `    if (-not ('Win32.SbDawZ2' -as [type])) { ` +
      `      Add-Type -TypeDefinition 'using System; using System.Collections.Generic; using System.Runtime.InteropServices; namespace Win32 { public static class SbDawZ2 { [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow(); [DllImport("user32.dll")] static extern IntPtr GetTopWindow(IntPtr h); [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd); [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h); [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h); [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint p); public static string[] Detect(uint[] rpIds, uint ptId, uint wwId) { var map = new Dictionary<uint, string>(); if (rpIds != null) foreach (var id in rpIds) map[id] = "reaper"; if (ptId != 0) map[ptId] = "protools"; if (wwId != 0) map[wwId] = "wwise"; string fg = "", top = "", minTop = ""; uint fpid = 0; GetWindowThreadProcessId(GetForegroundWindow(), out fpid); if (map.ContainsKey(fpid)) fg = map[fpid]; for (IntPtr h = GetTopWindow(IntPtr.Zero); h != IntPtr.Zero; h = GetWindow(h, 2)) { if (!IsWindowVisible(h)) continue; uint wpid = 0; GetWindowThreadProcessId(h, out wpid); if (!map.ContainsKey(wpid)) continue; if (!IsIconic(h)) { top = map[wpid]; break; } else if (minTop.Length == 0) { minTop = map[wpid]; } } return new string[] { fg, top.Length > 0 ? top : minTop }; } } }'; ` +
      `    } ` +
      `    [uint32[]]$rIds = @($rpAll | ForEach-Object { [uint32]$_.Id }); ` +
      `    [uint32]$pId = if ($pp) { [uint32]$pp.Id } else { 0 }; ` +
      `    [uint32]$wId = if ($wp) { [uint32]$wp.Id } else { 0 }; ` +
      `    $resZ = [Win32.SbDawZ2]::Detect($rIds, $pId, $wId); ` +
      `    $fgDaw = $resZ[0]; $topDaw = $resZ[1] ` +
      `  } catch {} ` +
      `} ` +
      `@{ reaperRun = [bool]$rp; reaperVis = [bool]$rpVis; reaper = $re; ptRun = [bool]$pp; protools = $pe; fgDaw = $fgDaw; topDaw = $topDaw } | ConvertTo-Json -Compress`;
    const r = await runPsEncoded(ps, 4000);
    let info = { reaperRun: false, reaper: '', ptRun: false, protools: '', fgDaw: '', topDaw: '' };
    if (r.ok && r.stdout) {
      try { info = JSON.parse(r.stdout); } catch { /* ignore */ }
    }
    return {
      ok: true,
      reaperRunning: !!(info.reaperRun || info.reaper),
      reaperVisible: !!info.reaperVis,
      reaperExe: info.reaper || '',
      proToolsRunning: !!(info.ptRun || info.protools || ptslAlive),
      proToolsExe: info.protools || '',
      proToolsPtsl: ptslAlive,
      foregroundDaw: info.fgDaw || '',
      topmostDaw: info.topDaw || info.fgDaw || ''
    };
  }
  if (process.platform === 'darwin') {
    const { execFile } = require('node:child_process');
    const out = await new Promise((resolve) => {
      execFile('ps', ['-axo', 'comm'], { timeout: 3000 }, (_e, stdout) => resolve(String(stdout || '')));
    });
    return {
      ok: true,
      reaperRunning: /\bREAPER\b/i.test(out),
      reaperExe: fs.existsSync('/Applications/REAPER.app') ? '/Applications/REAPER.app' : '',
      proToolsRunning: /Pro Tools/i.test(out) || ptslAlive,
      proToolsExe: fs.existsSync('/Applications/Pro Tools.app') ? '/Applications/Pro Tools.app' : '',
      proToolsPtsl: ptslAlive
    };
  }
  return { ok: true, reaperRunning: false, reaperExe: '', proToolsRunning: ptslAlive, proToolsExe: '', proToolsPtsl: ptslAlive };
}

// ---------- 3.7.0 Phase 3: Wwise / REAPER / Pro Tools 三端专业异步直连 IPC ----------
function normalizeDawDispatchItems(payload) {
  if (Array.isArray(payload?.items) && payload.items.length) {
    return payload.items.filter((it) => it && typeof it.filePath === 'string' && it.filePath && fs.existsSync(it.filePath));
  }
  const files = Array.isArray(payload?.files) ? payload.files : [];
  return files
    .filter((p) => typeof p === 'string' && p && fs.existsSync(p))
    .map((filePath) => ({
      filePath,
      cleanName: path.basename(filePath, path.extname(filePath))
    }));
}

ipcMain.handle('daw:status', async (_e, cfg) => {
  const base = await detectRunningDaws();
  const all = await dawBridge.probeAllDawTargets(cfg || {}, () => Promise.resolve(base));
  return {
    ...base,
    reaperRunning: !!(base.reaperRunning || all.reaper?.webRemoteAlive),
    proToolsRunning: !!(base.proToolsRunning || all.protools?.ptslConnected),
    proToolsPtsl: !!all.protools?.ptslConnected,
    wwiseConnected: !!all.wwise?.connected,
    wwise: all.wwise,
    reaper: all.reaper,
    protools: all.protools
  };
});

ipcMain.handle('daw:probe-all', async (_e, cfg) => {
  const all = await dawBridge.probeAllDawTargets(cfg || {}, detectRunningDaws);
  return { ...all, globalHotkeys: globalDawShortcuts.slice(), customGlobalHotkey: customGlobalDawHotkey };
});

ipcMain.handle('daw:wwise-status', async (_e, cfg) => {
  return await dawBridge.probeWwiseStatus(cfg || {});
});

ipcMain.handle('daw:wwise-import', async (_e, payload) => {
  const items = normalizeDawDispatchItems(payload);
  if (!items.length) return { ok: false, error: '没有可发送至 Wwise 的音频文件' };
  const cfg = (payload && payload.config) ? payload.config : (payload || {});
  return await dawBridge.importToWwise(items, cfg);
});

ipcMain.handle('daw:copy-files', async (_e, payload) => {
  const files = Array.isArray(payload?.files)
    ? payload.files
    : normalizeDawDispatchItems(payload).map((x) => x.filePath);
  return await copyFilesToOsClipboard(files);
});

ipcMain.handle('daw:reaper-spot', async (_e, payload) => {
  const items = normalizeDawDispatchItems(payload);
  if (!items.length) return { ok: false, error: '没有可发送的音频文件' };
  const st = await detectRunningDaws();
  const cfg = {
    stageDir: path.join(cacheDir(), 'daw-spot'),
    reaperExe: (payload && (payload.reaperExe || payload.config?.reaperExe)) || st.reaperExe || '',
    reaperHttpUrl: (payload && (payload.reaperHttpUrl || payload.config?.reaperHttpUrl)) || '',
    reaperBridgeActionId: (payload && (payload.reaperBridgeActionId || payload.config?.reaperBridgeActionId)) || '',
    targetTrack: (payload && (payload.targetTrack || payload.config?.targetTrack)) || 'selected',
    multiLayout: (payload && (payload.multiLayout || payload.config?.multiLayout)) || 'parallel',
    locationMode: (payload && (payload.locationMode || payload.config?.locationMode)) || 'cursor',
    gapSec: (payload && (payload.gapSec ?? payload.config?.gapSec)) ?? 0.12,
    trackName: (payload && (payload.trackName || payload.config?.trackName)) || 'SoundBin SFX'
  };
  const r = await dawBridge.spotToReaper(items, cfg);
  if (r && r.ok) return { ...r, running: true };

  const files = items.map((x) => x.filePath);
  await copyFilesToOsClipboard(files);
  return {
    ok: false,
    fallbackClipboard: true,
    error: (r && r.error) || '未检测到运行中的 REAPER（已将烘焙文件复制到系统剪贴板，可在 DAW 中粘贴）'
  };
});

ipcMain.handle('daw:pt-spot', async (_e, payload) => {
  const items = normalizeDawDispatchItems(payload);
  if (!items.length) return { ok: false, error: '没有可发送的音频文件' };
  const cfg = {
    ptslHost: (payload && (payload.ptslHost || payload.config?.ptslHost)) || '127.0.0.1',
    ptslPort: Number((payload && (payload.ptslPort || payload.config?.ptslPort)) || 31416),
    targetTrack: (payload && (payload.targetTrack || payload.config?.targetTrack)) || 'selected',
    multiLayout: (payload && (payload.multiLayout || payload.config?.multiLayout)) || 'parallel',
    locationMode: (payload && (payload.locationMode || payload.config?.locationMode)) || 'cursor',
    gapSec: (payload && (payload.gapSec ?? payload.config?.gapSec)) ?? 0.12,
    trackName: (payload && (payload.trackName || payload.config?.trackName)) || 'SoundBin SFX'
  };

  const imp = await dawBridge.spotToProTools(items, cfg);
  if (imp && imp.ok && imp.ptslImported) {
    return {
      ...imp,
      running: true,
      ptslAlive: true
    };
  }
  if (imp && imp.trackMismatch) {
    return {
      ok: false,
      ptslImported: false,
      trackMismatch: true,
      fallbackClipboard: false,
      daw: 'Pro Tools',
      running: true,
      ptslAlive: true,
      error: imp.error || '目标轨道声道数与音频不匹配'
    };
  }

  const st = await detectRunningDaws();
  const files = items.map((x) => x.filePath);
  const clip = await copyFilesToOsClipboard(files);
  return {
    ok: !!clip.ok,
    ptslImported: false,
    ptslDest: '',
    ptslError: (imp && imp.error) || '',
    count: files.length,
    daw: 'Pro Tools',
    running: st.proToolsRunning,
    ptslAlive: !!(imp && imp.connected) || st.proToolsPtsl,
    fallbackClipboard: !!clip.ok,
    error: !clip.ok ? (clip.error || imp?.error || '发送 Pro Tools 失败') : ''
  };
});

const globalDawShortcuts = [];
let globalDawHudWin = null;
let globalDawHudTimer = null;

function showGlobalDawHud(message, kind = 'ok', durationMs = 2300) {
  if (shutdownDone) return;
  const text = String(message || '').trim();
  if (!text) return;
  try {
    const pt = screen.getCursorScreenPoint();
    const disp = screen.getDisplayNearestPoint(pt) || screen.getPrimaryDisplay();
    const wa = disp.workArea || { x: 0, y: 0, width: 1280, height: 720 };
    const hudW = Math.max(260, Math.min(540, Math.round(text.length * 13 + 76)));
    const hudH = 44;
    const hudX = Math.round(wa.x + (wa.width - hudW) / 2);
    const hudY = Math.round(wa.y + 42);
    if (!globalDawHudWin || globalDawHudWin.isDestroyed()) {
      globalDawHudWin = new BrowserWindow({
        width: hudW,
        height: hudH,
        x: hudX,
        y: hudY,
        frame: false,
        transparent: true,
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        focusable: false,
        show: false,
        alwaysOnTop: true,
        hasShadow: false,
        webPreferences: {
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true
        }
      });
      globalDawHudWin.setAlwaysOnTop(true, 'screen-saver');
      globalDawHudWin.setIgnoreMouseEvents(true);
    } else {
      globalDawHudWin.setBounds({ x: hudX, y: hudY, width: hudW, height: hudH });
    }
    const accent = kind === 'error' ? '#f87171' : (kind === 'info' ? '#60a5fa' : '#34d399');
    const esc = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const html = `<!doctype html><html><head><meta charset="utf-8"><style>` +
      `*{box-sizing:border-box;margin:0;padding:0}` +
      `html,body{width:100%;height:100%;background:transparent;overflow:hidden;display:flex;align-items:center;justify-content:center;font-family:"Segoe UI","Microsoft YaHei UI",system-ui,sans-serif}` +
      `.pill{max-width:100%;padding:8px 16px;border-radius:999px;background:rgba(15,23,42,0.92);color:#f8fafc;border:1px solid ${accent};box-shadow:0 6px 20px rgba(0,0,0,0.42);font-size:13px;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:8px}` +
      `.dot{width:8px;height:8px;border-radius:50%;background:${accent};flex:0 0 auto}` +
      `</style></head><body><div class="pill"><span class="dot"></span><span>${esc}</span></div></body></html>`;
    globalDawHudWin.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
      if (globalDawHudWin && !globalDawHudWin.isDestroyed() && !shutdownDone) {
        globalDawHudWin.showInactive();
      }
    }).catch(() => {});
    if (globalDawHudTimer) clearTimeout(globalDawHudTimer);
    globalDawHudTimer = setTimeout(() => {
      try {
        if (globalDawHudWin && !globalDawHudWin.isDestroyed()) globalDawHudWin.hide();
      } catch { /* ignore */ }
    }, Math.max(1200, Number(durationMs) || 2300));
  } catch { /* ignore */ }
}

let customGlobalDawHotkey = 'F9';
const ALLOWED_CUSTOM_DAW_HOTKEYS = new Set(['F9', 'F10', 'F11', 'Alt+D', 'Alt+Shift+D', 'Alt+Shift+V', 'Control+Alt+D', 'off']);
let lastDawDetectCache = { ts: 0, st: null };

function dawHotkeyPrefsPath() {
  return path.join(userDataDir(), 'daw-hotkey.json');
}

function loadCustomDawHotkey() {
  try {
    const raw = JSON.parse(fs.readFileSync(dawHotkeyPrefsPath(), 'utf8'));
    const hk = String(raw && raw.customHotkey || '').trim();
    customGlobalDawHotkey = ALLOWED_CUSTOM_DAW_HOTKEYS.has(hk) ? hk : 'F9';
  } catch {
    customGlobalDawHotkey = 'F9';
  }
  return customGlobalDawHotkey;
}

function saveCustomDawHotkey(hk) {
  const s = String(hk || '').trim();
  const clean = ALLOWED_CUSTOM_DAW_HOTKEYS.has(s) ? s : 'F9';
  customGlobalDawHotkey = clean;
  try {
    fs.writeFileSync(dawHotkeyPrefsPath(), JSON.stringify({ customHotkey: clean }, null, 2), 'utf8');
  } catch { /* ignore */ }
  return clean;
}

async function detectRunningDawsFast() {
  const now = Date.now();
  if (lastDawDetectCache.st && (now - lastDawDetectCache.ts) < 2500) {
    return lastDawDetectCache.st;
  }
  // 极速单 Pro Tools 通道：先 120ms TCP 探测 31416，后台刷新全量进程状态，省去 500ms PowerShell 冷启动！
  const ptslAlive = await probeLocalTcpPort(31416, 120);
  if (ptslAlive && lastDawDetectCache.st && !lastDawDetectCache.st.reaperRunning && !lastDawDetectCache.st.wwiseConnected) {
    void detectRunningDaws().then((s) => { lastDawDetectCache = { ts: Date.now(), st: s }; }).catch(() => {});
    return { ...lastDawDetectCache.st, proToolsPtsl: true, proToolsRunning: true, topmostDaw: 'protools' };
  }
  const st = await detectRunningDaws();
  lastDawDetectCache = { ts: Date.now(), st };
  return st;
}

async function fireGlobalDawDeliver(sourceLabel = 'hotkey') {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'no-window' };
  try {
    uiLog(`global-daw-hotkey fired: ${sourceLabel}`);
    // 0ms 即时悬浮回执（不抢占 Pro Tools / REAPER 焦点），避免跨采样率重采样 2~3 秒内屏幕毫无反馈
    showGlobalDawHud('⚡ 正在投递到 DAW…', 'info', 8000);
    const st = await detectRunningDawsFast();
    const want = st.foregroundDaw || st.topmostDaw || 'auto';
    mainWindow.webContents.send('daw:global-deliver', { target: want, fromGlobal: true, hotkey: sourceLabel });
    return { ok: true, target: want };
  } catch {
    try { mainWindow.webContents.send('daw:global-deliver', { target: 'auto', fromGlobal: true, hotkey: sourceLabel }); } catch { /* ignore */ }
    return { ok: true, target: 'auto' };
  }
}

function registerGlobalDawShortcut(reRegister = false) {
  if (reRegister) {
    for (const prev of globalDawShortcuts.slice()) {
      try { globalShortcut.unregister(prev); } catch { /* ignore */ }
    }
  } else {
    loadCustomDawHotkey();
  }
  globalDawShortcuts.length = 0;
  if (customGlobalDawHotkey === 'off') {
    uiLog('global-daw-hotkey disabled by user');
    return;
  }
  // 默认主热键为单键 F9（零冲突、跨 DAW/拉帘收起态均稳定），并附带零冲突备用热键 Alt+Shift+V
  const candidates = [customGlobalDawHotkey || 'F9'];
  if (!candidates.includes('Alt+Shift+V')) candidates.push('Alt+Shift+V');
  for (const accel of candidates) {
    try {
      if (globalShortcut.isRegistered(accel)) {
        globalDawShortcuts.push(accel);
        continue;
      }
      const ok = globalShortcut.register(accel, () => { void fireGlobalDawDeliver(accel); });
      if (ok) {
        globalDawShortcuts.push(accel);
        uiLog(`global-daw-hotkey registered: ${accel}`);
      } else {
        uiLog(`global-daw-hotkey busy/unavailable: ${accel}`);
      }
    } catch (err) {
      uiLog(`global-daw-hotkey error (${accel}): ${err && err.message}`);
    }
  }
}

function ensureGlobalDawShortcutsRegistered() {
  if (customGlobalDawHotkey === 'off') return;
  const missing = globalDawShortcuts.some((k) => {
    try { return !globalShortcut.isRegistered(k); } catch { return true; }
  });
  if (!globalDawShortcuts.length || missing) {
    registerGlobalDawShortcut(false);
  }
}

ipcMain.handle('daw:quick-deliver', async () => {
  return await fireGlobalDawDeliver('curtain-bar');
});

ipcMain.handle('daw:set-global-hotkey', async (_e, payload) => {
  const hk = saveCustomDawHotkey(payload?.customHotkey || 'F9');
  registerGlobalDawShortcut(true);
  return { ok: true, customGlobalHotkey: hk, globalHotkeys: globalDawShortcuts.slice() };
});

ipcMain.handle('daw:undo-last', async (_e, cfg) => {
  const r = await dawBridge.undoLastProToolsSpot(cfg || {});
  if (r && r.ok) {
    uiLog(`daw:undo-last ok=true levels=${r.levels} dest=${r.destLabel || ''}`);
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused()) {
      showGlobalDawHud(`↩ 已撤回 Pro Tools 上次投递（${r.levels} 步）`, 'info', 2400);
    }
  }
  return r;
});

ipcMain.handle('daw:hud-notify', async (_e, payload) => {
  const txt = String(payload?.text || '').trim();
  const kind = String(payload?.kind || 'info');
  if (txt) showGlobalDawHud(txt, kind, Number(payload?.durationMs) || (kind === 'error' ? 3200 : 2300));
  return { ok: true };
});

ipcMain.handle('daw:deliver', async (_e, payload) => {
  const items = normalizeDawDispatchItems(payload);
  const fromGlobal = !!(payload && payload.fromGlobal);
  const wantHud = fromGlobal || !mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || !mainWindow.isFocused();
  if (!items.length) {
    if (wantHud) showGlobalDawHud('SoundBin：请先在列表中选中音频素材', 'error', 2800);
    return { ok: false, error: '没有可投递的有效音频文件' };
  }
  const cfg = (payload && payload.config) ? payload.config : (payload || {});
  let target = String(payload?.target || cfg.target || 'auto').toLowerCase();

  if (target === 'auto') {
    const procSt = await detectRunningDaws();
    const all = await dawBridge.probeAllDawTargets(cfg, () => Promise.resolve(procSt));
    const prefDaw = procSt.foregroundDaw || procSt.topmostDaw || '';
    // 双开或多开 DAW（如同时开 Pro Tools + REAPER）时，优先投递到当前前台 / 最近活跃顶层可见 DAW！
    if (prefDaw === 'reaper' && (all.reaper?.webRemoteAlive || all.reaper?.running)) target = 'reaper';
    else if (prefDaw === 'protools' && all.protools?.ptslConnected && all.protools?.sessionOpen) target = 'protools';
    else if (prefDaw === 'wwise' && all.wwise?.connected && all.wwise?.projectOpen) target = 'wwise';
    else if (all.wwise?.connected && all.wwise?.projectOpen) target = 'wwise';
    else if (all.protools?.ptslConnected && all.protools?.sessionOpen) target = 'protools';
    else if (all.reaper?.webRemoteAlive || all.reaper?.running) target = 'reaper';
    else if (all.wwise?.connected) target = 'wwise';
    else if (all.protools?.ptslConnected) target = 'protools';
    else target = 'clipboard';
  }

  let res;
  if (target === 'wwise') {
    res = await dawBridge.importToWwise(items, cfg);
  } else if (target === 'reaper') {
    const st = await detectRunningDaws();
    const r = await dawBridge.spotToReaper(items, {
      stageDir: path.join(cacheDir(), 'daw-spot'),
      reaperExe: cfg.reaperExe || st.reaperExe || '',
      ...cfg
    });
    if (r && r.ok) {
      res = r;
    } else {
      await copyFilesToOsClipboard(items.map((x) => x.filePath));
      res = { ok: false, fallbackClipboard: true, daw: 'REAPER', error: r?.error || 'REAPER 未就绪，已复制烘焙文件到剪贴板' };
    }
  } else if (target === 'protools') {
    const r = await dawBridge.spotToProTools(items, cfg);
    if (r && r.ok) {
      res = r;
    } else if (r && r.trackMismatch) {
      // 严格遵循 Pro Tools 原生轨宽规范：轨道声道不匹配时明确提示，绝不静默篡改剪贴板或误导
      res = {
        ok: false,
        ptslImported: false,
        trackMismatch: true,
        fallbackClipboard: false,
        daw: 'Pro Tools',
        error: r.error || 'Pro Tools 目标轨道声道不匹配'
      };
    } else {
      const clip = await copyFilesToOsClipboard(items.map((x) => x.filePath));
      res = {
        ok: false,
        ptslImported: false,
        fallbackClipboard: !!clip.ok,
        daw: 'Pro Tools',
        error: r?.error || 'Pro Tools 入轨未成功，已复制烘焙文件到剪贴板'
      };
    }
  } else {
    const clip = await copyFilesToOsClipboard(items.map((x) => x.filePath));
    res = { ...clip, daw: 'Clipboard', target: 'clipboard' };
  }

  uiLog(`daw:deliver target=${target} ok=${!!res?.ok} count=${res?.count || items.length} dest=${res?.ptslDest || res?.trackName || res?.containerName || ''} err=${res?.error || ''}`);
  if (wantHud) {
    if (res && res.ok) {
      if (res.daw === 'Pro Tools') {
        showGlobalDawHud(`⚡ 已贴入 Pro Tools「${res.ptslDest || '轨道'}」（${res.count} 条）`, 'ok', 2200);
      } else if (res.daw === 'REAPER') {
        showGlobalDawHud(`⚡ 已贴入 REAPER「${res.trackName || '当前轨'}」（${res.count} 条）`, 'ok', 2200);
      } else if (res.daw === 'Wwise') {
        showGlobalDawHud(`⚡ 已投递 Wwise（${res.containerName || res.containerPath} · ${res.count} 条）`, 'ok', 2200);
      } else {
        showGlobalDawHud(`已复制 ${items.length} 条音频至系统剪贴板`, 'info', 2200);
      }
    } else {
      showGlobalDawHud(`SoundBin 投递失败：${(res && res.error) || '未知错误'}`, 'error', 3200);
    }
  }
  return res;
});

// ---------------------------------------------------------------------------
// 3.7.0 局域网隔空传音 & 本机开放共享仓库 IPC
// ---------------------------------------------------------------------------
ipcMain.handle('lan:status', async () => {
  try { return { ok: true, ...lanDrop.getStatus() }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:settings-save', async (_e, patch) => {
  try { return { ok: true, ...(await lanDrop.updateSettings(patch || {})) }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:peers', async () => {
  try { return { ok: true, peers: lanDrop.listPeers(), openRepos: lanDrop.listRemoteOpenRepos() }; }
  catch (err) { return { ok: false, peers: [], openRepos: [], error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:scan', async () => {
  try { return await lanDrop.scanPeersNow(); }
  catch (err) { return { ok: false, peers: [], openRepos: [], error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:probe-manual', async (_e, opts) => {
  try { return await lanDrop.probeManualPeer(opts && opts.address, opts && opts.pairCode); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:trust-remove', async (_e, deviceId) => {
  try { lanDrop.untrustDevice(deviceId); return { ok: true, status: lanDrop.getStatus() }; }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-save', async (_e, repo) => {
  try { return lanDrop.saveOpenRepo(repo || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-add-targets', async (_e, opts) => {
  try { return lanDrop.addTargetsToOpenRepo(opts && opts.repoId, opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-local-browse', async (_e, opts) => {
  try { return await lanDrop.browseLocalRepo(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-remove-items', async (_e, opts) => {
  try { return lanDrop.removeItemsFromOpenRepo(opts && opts.repoId, opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-delete', async (_e, repoId) => {
  try { return lanDrop.deleteOpenRepo(repoId); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:send', async (_e, opts) => {
  try { return await lanDrop.sendToPeers(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:offer-respond', async (_e, opts) => {
  try { return await lanDrop.respondIncomingOffer(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:cancel-job', async (_e, jobId) => {
  try { return lanDrop.cancelJob(jobId); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-auth', async (_e, opts) => {
  try { return await lanDrop.authRemoteRepo(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-browse', async (_e, opts) => {
  try { return await lanDrop.browseRemoteRepo(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-peaks', async (_e, opts) => {
  try { return await lanDrop.fetchRemoteRepoPeaks(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:repo-download', async (_e, opts) => {
  try { return await lanDrop.downloadFromRemoteRepo(opts || {}); }
  catch (err) { return { ok: false, error: String(err && err.message || err) }; }
});
ipcMain.handle('lan:pick-folder', async (_e, opts) => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: (opts && opts.title) || '选择接收音频保存位置',
    defaultPath: (opts && opts.defaultPath && fs.existsSync(opts.defaultPath)) ? opts.defaultPath : undefined,
    properties: ['openDirectory', 'createDirectory']
  });
  if (res.canceled || !res.filePaths || !res.filePaths.length) return { ok: false, canceled: true };
  return { ok: true, path: res.filePaths[0] };
});
