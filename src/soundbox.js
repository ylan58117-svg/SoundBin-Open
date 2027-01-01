'use strict';

/**
 * SoundBox（现名 Mirli）本机 HTTP 桥。
 *
 * SoundBin 不直接跑模型：本机装好 SoundBox 后，它在 127.0.0.1:17494 提供
 * /api/health、/api/models、/api/generate、/api/jobs/{id}、/files/{id}.wav。
 * 这里只做三件事：探活、发起生成并轮询、把 WAV 字节取回来。
 *
 * 安全：SoundBox 只接受 localhost 的 Host；所有改状态的请求必须带
 * X-Soundbox 头（或 JSON Content-Type），没有 body 的 POST 也一样。
 */

const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { mTr, mainErr } = require('./locales/main-i18n');

const DEFAULT_BASE = 'http://127.0.0.1:17494';
const RELEASES_PAGE = 'https://mirli.app/download';

/** 生成接口本身很快，真正慢的是 job；每个 HTTP 请求单独设超时。 */
class SoundboxError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'SoundboxError';
    this.code = code || 'soundbox';
  }
}

function baseUrl() {
  const fromEnv = process.env.SOUNDBIN_SOUNDBOX_URL || process.env.SOUNDBOX_URL;
  return String(fromEnv || DEFAULT_BASE).replace(/\/+$/, '');
}

function authHeaders(base = {}) {
  const tok = (process.env.MIRLI_API_TOKEN || process.env.SOUNDBOX_API_TOKEN || '').trim();
  if (tok) base.authorization = `Bearer ${tok}`;
  return base;
}

async function request(route, opts = {}) {
  const method = opts.method || 'GET';
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 8000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  const headers = authHeaders({ accept: 'application/json' });
  let body;
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
    headers['x-soundbox'] = '1';
    body = JSON.stringify(opts.body);
  } else if (method !== 'GET' && method !== 'HEAD') {
    headers['x-soundbox'] = '1';
  }
  try {
    const res = await fetch(baseUrl() + route, { method, headers, body, signal: ctl.signal });
    const buf = Buffer.from(await res.arrayBuffer());
    const text = buf.toString('utf8');
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
    if (!res.ok) {
      const detail = data && (data.detail || data.error || data.message);
      throw new SoundboxError(detail ? String(detail) : mTr('ERR_SB_HTTP', { status: res.status }), 'http_' + res.status);
    }
    return data;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new SoundboxError(mTr('ERR_SB_TIMEOUT'), 'timeout');
    }
    if (err && err.cause && (err.cause.code === 'ECONNREFUSED' || err.cause.code === 'ECONNRESET')) {
      throw new SoundboxError(mTr('ERR_SB_OFFLINE'), 'offline');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/** 取二进制（WAV）。和 request 分开，避免把音频塞进 JSON 解析。 */
async function requestBinary(route, opts = {}) {
  const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : 60000;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  try {
    const res = await fetch(baseUrl() + route, { signal: ctl.signal, headers: authHeaders({ accept: 'audio/wav' }) });
    if (!res.ok) throw new SoundboxError(mTr('ERR_SB_DOWNLOAD_HTTP', { status: res.status }), 'download');
    return Buffer.from(await res.arrayBuffer());
  } catch (err) {
    if (err && err.name === 'AbortError') throw new SoundboxError(mTr('ERR_SB_DOWNLOAD_TIMEOUT'), 'timeout');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

const SBOX_EXES = [
  'Soundbox.exe', 'soundbox.exe', 'SoundBox.exe',
  'soundbox-desktop.exe', 'Soundbox-desktop.exe',
  'Mirli.exe', 'mirli.exe', 'mirli-desktop.exe'
];
const SBOX_EXES_LOWER = new Set(SBOX_EXES.map((s) => s.toLowerCase()));
const SBOX_DIRS = ['Mirli', 'mirli', 'soundbox', 'Soundbox', 'SoundBox'];
const INSTALL_CACHE_TTL_MS = 30 * 1000;
let preferredExe = '';
let cachedInstallPath = '';
let cachedInstallAt = 0;

/** 用户手动定位过的 SoundBox 主程序；优先于自动扫描。 */
function setPreferred(exePath) {
  preferredExe = String(exePath || '').trim();
  cachedInstallAt = 0;
}

/** 3.7.0 仅收集候选目录与显式文件，使用 Set 去重，杜绝旧版 15,624 次笛卡尔积无效扫盘。 */
function installCandidateDirs() {
  const dirs = new Set();
  const directFiles = new Set();
  const normKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const seenDir = new Set();
  const seenFile = new Set();

  const addDir = (p) => {
    if (!p) return;
    const full = path.resolve(p);
    const k = normKey(full);
    if (!seenDir.has(k)) { seenDir.add(k); dirs.add(full); }
  };
  const addEnv = (p) => {
    if (!p) return;
    const full = path.resolve(p);
    if (SBOX_EXES_LOWER.has(path.basename(full).toLowerCase())) {
      const k = normKey(full);
      if (!seenFile.has(k)) { seenFile.add(k); directFiles.add(full); }
    } else {
      addDir(full);
    }
  };

  if (process.env.MIRLI_PATH) addEnv(process.env.MIRLI_PATH);
  if (process.env.SOUNDBOX_PATH) addEnv(process.env.SOUNDBOX_PATH);
  const local = process.env.LOCALAPPDATA || '';
  const programFiles = process.env.PROGRAMFILES || '';
  const programFilesX86 = process.env['PROGRAMFILES(X86)'] || '';
  const appDir = path.dirname(process.execPath);
  const appParent = path.dirname(appDir);
  const bases = [
    appParent, path.dirname(appParent), appDir,
    local, local && path.join(local, 'Programs'),
    programFiles, programFilesX86
  ];
  for (const base of bases) {
    if (!base) continue;
    addDir(base);
    for (const d of SBOX_DIRS) {
      const sub = path.join(base, d);
      addDir(sub);
    }
  }
  return { dirs: [...dirs], directFiles: [...directFiles], appRoots: [appParent, path.dirname(appParent), appDir].filter(Boolean) };
}

async function pickExeInDir(dir) {
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return { exe: '', subdirs: [] };
  }
  const subdirs = [];
  for (const ent of entries) {
    if (ent.isFile() && SBOX_EXES_LOWER.has(ent.name.toLowerCase())) {
      return { exe: path.join(dir, ent.name), subdirs };
    }
    if (ent.isDirectory()) subdirs.push(ent.name);
  }
  return { exe: '', subdirs };
}

async function findInstall({ force = false } = {}) {
  if (preferredExe) {
    try {
      if ((await fsp.stat(preferredExe)).isFile()) return preferredExe;
    } catch { /* 继续找 */ }
  }
  if (!force && cachedInstallAt > 0 && (Date.now() - cachedInstallAt) < INSTALL_CACHE_TTL_MS) {
    return cachedInstallPath;
  }

  const { dirs, directFiles, appRoots } = installCandidateDirs();
  for (const f of directFiles) {
    try {
      if ((await fsp.stat(f)).isFile()) {
        cachedInstallPath = f;
        cachedInstallAt = Date.now();
        return f;
      }
    } catch { /* ignore */ }
  }

  // 并发探测存在的候选目录（通常仅 3~8 个目录实际存在，总耗时 < 10ms）
  const scanned = await Promise.all(dirs.map((d) => pickExeInDir(d).then((r) => ({ dir: d, ...r }))));
  for (const r of scanned) {
    if (r.exe) {
      cachedInstallPath = r.exe;
      cachedInstallAt = Date.now();
      return r.exe;
    }
  }

  // 仅对确实存在的目录展开一层匹配的嵌套目录（如 Soundbox-0.6.2\Soundbox\Soundbox.exe）
  const nestedDirs = new Set();
  const sboxDirSet = new Set(SBOX_DIRS.map((d) => d.toLowerCase()));
  const rootSet = new Set(appRoots.map((r) => (process.platform === 'win32' ? path.resolve(r).toLowerCase() : path.resolve(r))));
  for (const r of scanned) {
    if (!r.subdirs.length) continue;
    const isAppRoot = rootSet.has(process.platform === 'win32' ? r.dir.toLowerCase() : r.dir);
    for (const sub of r.subdirs) {
      const lo = sub.toLowerCase();
      if (sboxDirSet.has(lo) || (isAppRoot && (lo.includes('soundbox') || lo.includes('mirli')))) {
        nestedDirs.add(path.join(r.dir, sub));
      }
    }
  }
  if (nestedDirs.size) {
    const nestedRes = await Promise.all([...nestedDirs].map((d) => pickExeInDir(d)));
    for (const r of nestedRes) {
      if (r.exe) {
        cachedInstallPath = r.exe;
        cachedInstallAt = Date.now();
        return r.exe;
      }
    }
  }

  cachedInstallPath = '';
  cachedInstallAt = Date.now();
  return '';
}

/**
 * 3.7.0 探活：先并发探测 127.0.0.1:17494/api/health 与带 30s TTL 缓存的目录查找，整体 < 30ms。
 */
async function status() {
  const healthPromise = request('/api/health', { timeout: 2500 })
    .then((health) => ({ ok: true, health }))
    .catch((err) => ({ ok: false, error: err && err.message ? err.message : String(err) }));
  const installPromise = findInstall();
  const [hp, installPath] = await Promise.all([healthPromise, installPromise]);
  const base = { baseUrl: baseUrl(), installPath, installUrl: RELEASES_PAGE };
  if (hp.ok) {
    return { ...base, reachable: true, health: hp.health };
  }
  return { ...base, reachable: false, error: hp.error };
}

async function models() {
  const data = await request('/api/models', { timeout: 10000 });
  // 文档写的是 Model[]；留一手，兼容以后包成 { models: [...] } / { items: [...] } 的版本。
  if (Array.isArray(data)) return data;
  if (data && Array.isArray(data.models)) return data.models;
  if (data && Array.isArray(data.items)) return data.items;
  return [];
}

/** 只认安装包里的桌面程序，不替用户开命令行 / 装依赖。 */
async function launch() {
  const exe = await findInstall();
  if (!exe) {
    return mainErr('ERR_SB_NOT_FOUND', null, { installUrl: RELEASES_PAGE });
  }
  // 已经在跑就不重复拉起
  try {
    await request('/api/health', { timeout: 800 });
    return { ok: true, already: true, path: exe };
  } catch { /* 继续启动 */ }
  try {
    const child = spawn(exe, [], {
      detached: true,
      stdio: 'ignore',
      cwd: path.dirname(exe),
      windowsHide: false
    });
    child.unref();
    return { ok: true, started: true, path: exe };
  } catch (err) {
    return mainErr('ERR_SB_LAUNCH', { detail: err && err.message ? err.message : String(err) }, { path: exe });
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 正在轮询的 job：jobId → {aborted}，取消时同时通知对端和本地循环。 */
const activeJobs = new Map();

/**
 * 发起一次生成，轮询到完成，下载第一条 WAV。
 * @param {object} payload {model,prompt,duration_s,seed,steps,cfg,negative_prompt,tags}
 * @param {{onProgress?:Function, startedAt?:number}} opts
 */
async function generate(payload, opts = {}) {
  const model = String(payload.model || '').trim();
  const prompt = String(payload.prompt || '').trim();
  if (!model) throw new SoundboxError(mTr('ERR_SB_NO_MODEL'), 'bad_request');
  if (!prompt) throw new SoundboxError(mTr('ERR_SB_NO_PROMPT'), 'bad_request');

  const body = {
    model,
    prompt,
    duration_s: Number(payload.duration_s) || undefined,
    seed: payload.seed === null || payload.seed === undefined || payload.seed === ''
      ? undefined
      : Number(payload.seed),
    steps: payload.steps === '' || payload.steps === undefined ? undefined : Number(payload.steps),
    cfg: payload.cfg === '' || payload.cfg === undefined ? undefined : Number(payload.cfg),
    negative_prompt: payload.negative_prompt ? String(payload.negative_prompt) : undefined,
    tags: Array.isArray(payload.tags) ? payload.tags : undefined
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];

  const started = Date.now();
  const job = await request('/api/generate', { method: 'POST', body, timeout: 30000 });
  const jobId = job && (job.job_id || job.jobId || job.id);
  if (!jobId) throw new SoundboxError(mTr('ERR_SB_NO_JOB_RET'), 'bad_response');
  if (opts.onJob) {
    try { opts.onJob(jobId); } catch { /* 渲染层异常不影响生成 */ }
  }

  const stop = { aborted: false };
  activeJobs.set(jobId, stop);
  try {
    // 30 分钟兜底：模型加载 + 长音频生成足够；卡死时别无限等
    const deadline = started + 30 * 60 * 1000;
    let last = null;
    for (;;) {
      if (stop.aborted) throw new SoundboxError(mTr('ERR_SB_CANCELLED'), 'cancelled');
      if (Date.now() > deadline) throw new SoundboxError(mTr('ERR_SB_GEN_TIMEOUT'), 'timeout');
      let j;
      try {
        j = await request('/api/jobs/' + encodeURIComponent(jobId), { timeout: 15000 });
      } catch (err) {
        // 轮询期间偶发超时不算失败，继续；连续失败交给 deadline 兜底
        if (err && err.code === 'timeout') { await sleep(900); continue; }
        throw err;
      }
      last = j;
      if (opts.onProgress) {
        try { opts.onProgress(j); } catch { /* 渲染层异常不影响生成 */ }
      }
      if (j.status === 'done') {
        const sounds = (j.result && Array.isArray(j.result.sounds)) ? j.result.sounds : [];
        const first = sounds[0];
        const soundId = typeof first === 'string' ? first : (first && (first.id || first.sound_id));
        if (!soundId) throw new SoundboxError(mTr('ERR_SB_NO_RESULT'), 'no_result');
        const wav = await requestBinary('/files/' + encodeURIComponent(soundId) + '.wav', { timeout: 120000 });
        if (!wav || wav.length < 44) throw new SoundboxError(mTr('ERR_SB_BAD_WAV'), 'bad_wav');
        return {
          jobId,
          soundId,
          wav,
          job: j,
          elapsedMs: Date.now() - started,
          model,
          prompt,
          duration_s: body.duration_s || null,
          seed: body.seed !== undefined ? body.seed : (j.request && j.request.seed) || null
        };
      }
      if (j.status === 'error') {
        throw new SoundboxError(j.error || j.message || mTr('ERR_SB_JOB_FAILED'), 'job_error');
      }
      if (j.status === 'cancelled') {
        throw new SoundboxError(mTr('ERR_SB_CANCELLED'), 'cancelled');
      }
      await sleep(800);
    }
  } finally {
    activeJobs.delete(jobId);
  }
}

/** 让 SoundBox 在后台下载模型；返回 job id，由调用方轮询进度。 */
async function startModelDownload(modelId) {
  const id = String(modelId || '').trim();
  if (!id) throw new SoundboxError(mTr('ERR_SB_NO_MODEL_ID'), 'bad_request');
  const job = await request('/api/models/' + encodeURIComponent(id) + '/download', {
    method: 'POST',
    timeout: 30000
  });
  const jobId = job && (job.job_id || job.jobId || job.id);
  if (!jobId) throw new SoundboxError(mTr('ERR_SB_NO_JOB_RET'), 'bad_response');
  return { ok: true, jobId: String(jobId), job };
}

/** audio.cpp 运行时状态。旧版 SoundBox 可能没有这个路由，返回 null 表示未知。 */
async function runtime() {
  try {
    return await request('/api/models/audiocpp/runtime', { timeout: 5000 });
  } catch (err) {
    if (err && err.code === 'http_404') return null;
    throw err;
  }
}

/** 让 SoundBox 下载并安装 audio.cpp 运行时；返回 job id。 */
async function startRuntimeInstall() {
  const job = await request('/api/models/audiocpp/engine/install', {
    method: 'POST',
    body: {},
    timeout: 30000
  });
  const jobId = job && (job.job_id || job.jobId || job.id);
  if (!jobId) throw new SoundboxError(mTr('ERR_SB_NO_JOB_RET'), 'bad_response');
  return { ok: true, jobId: String(jobId), job };
}

/** 查询任意 job（生成 / 模型下载 / 运行时安装）。 */
async function jobStatus(jobId) {
  const id = String(jobId || '').trim();
  if (!id) throw new SoundboxError(mTr('ERR_SB_NO_JOB_ID'), 'bad_request');
  return request('/api/jobs/' + encodeURIComponent(id), { timeout: 10000 });
}

async function cancel(jobId) {
  const id = String(jobId || '').trim();
  if (!id) return mainErr('ERR_SB_NO_JOB_ID');
  const live = activeJobs.get(id);
  if (live) live.aborted = true;
  try {
    await request('/api/jobs/' + encodeURIComponent(id) + '/cancel', { method: 'POST', timeout: 5000 });
    return { ok: true };
  } catch (err) {
    // 对端已经结束（404）也算取消成功；网络错误则如实返回
    if (err && err.code === 'http_404') return { ok: true, finished: true };
    return { ok: false, error: err && err.message ? err.message : String(err) };
  }
}

module.exports = {
  RELEASES_PAGE,
  SoundboxError,
  baseUrl,
  status,
  models,
  launch,
  findInstall,
  setPreferred,
  generate,
  startModelDownload,
  startRuntimeInstall,
  runtime,
  jobStatus,
  cancel
};
