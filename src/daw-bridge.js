'use strict';

/**
 * SoundBin v3.7 Phase 3 — Wwise / REAPER / Pro Tools 三端专业异步直连桥接层（零 npm 依赖）
 *
 * 1. Wwise WAAPI：基于 Node 24 / Electron 44 原生 WebSocket + wamp.2.json 纯 JSON 协议，
 *    探测工程名、Project Explorer 当前选中容器（Random Container / Actor-Mixer 等），
 *    自动落盘 Originals\SFX\SoundBin\ 并调用 ak.wwise.core.audio.import 创建 Sound SFX。
 * 2. REAPER 真贴轨直连：支持 REAPER Web Remote HTTP API 与 -nonewinst 单实例 ReaScript 桥接，
 *    直接精准贴入当前选中轨（或新建轨）与编辑光标，支持多选顺序连贴与自定义 Sync Point (D_SNAPOFFSET) 对齐，
 *    彻底淘汰旧版 spawn(reaper.exe, files) 抢声卡/弹多窗问题。
 * 3. Pro Tools PTSL 25.6+ 精准适配：纯 Node HTTP/2 gRPC 客户端，完整编码 RequestHeader (含 version_minor/revision)，
 *    修复多帧 gRPC 流解析与 2025.6 枚举前缀，通过 GetTrackList(3) / GetTimelineSelection(82) /
 *    ImportAudioToClipList(123) / CreateNewTracks(72) / SpotClipsByID(124) 实现「当前选中轨 vs 新建轨」与
 *    「编辑光标 / 原始 BWF Timecode / 自定义 Sync Point」帧级入轨。
 */

const fs = require('node:fs');
const fsp = fs.promises;
const path = require('node:path');
const os = require('node:os');
const net = require('node:net');
const http = require('node:http');
const http2 = require('node:http2');
const crypto = require('node:crypto');
const { spawn, execFile } = require('node:child_process');

function probeTcpPort(host, port, timeoutMs = 200) {
  return new Promise((resolve) => {
    const p = Number(port) || 0;
    if (p <= 0 || p > 65535) return resolve(false);
    let settled = false;
    const sock = net.createConnection({ host: host || '127.0.0.1', port: p });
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

function parseHostPortFromUrl(urlStr, defaultPort) {
  try {
    const u = new URL(urlStr);
    return {
      host: u.hostname || '127.0.0.1',
      port: Number(u.port) || defaultPort
    };
  } catch {
    return { host: '127.0.0.1', port: defaultPort };
  }
}

function sanitizeFileStem(name, fallback = 'SoundBin_Clip') {
  const clean = String(name || '')
    .replace(/\.[^.]+$/, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean || fallback;
}

// ===========================================================================
// 1. Wwise WAAPI (ws://127.0.0.1:8080/waapi, wamp.2.json, 0 npm deps)
// ===========================================================================

function detectWwiseWaapiUrlFromSettings() {
  try {
    const appData = process.env.APPDATA || (process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support')
      : '');
    if (!appData) return 'ws://127.0.0.1:8080/waapi';
    const wset = path.join(appData, 'Audiokinetic', 'Wwise', 'Wwise.wsettings');
    if (!fs.existsSync(wset)) return 'ws://127.0.0.1:8080/waapi';
    const txt = fs.readFileSync(wset, 'utf8');
    const portM = txt.match(/Name="Waapi\\WampPort"\s+Type="[^"]+"\s+Value="(\d+)"/i);
    const port = portM ? Number(portM[1]) : 8080;
    if (port > 0 && port <= 65535) return `ws://127.0.0.1:${port}/waapi`;
  } catch { /* ignore */ }
  return 'ws://127.0.0.1:8080/waapi';
}

const WWISE_VALID_CONTAINERS = new Set([
  'RandomSequenceContainer',
  'SwitchContainer',
  'BlendContainer',
  'ActorMixer',
  'WorkUnit',
  'Folder'
]);

async function withWaapiSession(fn, { url = '', timeoutMs = 4500 } = {}) {
  const WS = globalThis.WebSocket;
  if (typeof WS !== 'function') {
    return { ok: false, error: '当前运行时不支持原生 WebSocket' };
  }
  const targetUrl = String(url || '').trim() || detectWwiseWaapiUrlFromSettings();
  const hp = parseHostPortFromUrl(targetUrl, 8080);
  const tcpOk = await probeTcpPort(hp.host, hp.port, Math.min(260, timeoutMs));
  if (!tcpOk) {
    return { ok: false, unreachable: true, url: targetUrl, error: `未检测到 Wwise WAAPI 端口 (${hp.host}:${hp.port})` };
  }

  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let reqSeq = 1;
    const pending = new Map();

    const cleanup = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(guardTimer);
      for (const [, p] of pending) {
        p.resolve({ ok: false, error: 'WAAPI 会话已关闭' });
      }
      pending.clear();
      if (ws) {
        try {
          if (ws.readyState === 1) ws.send(JSON.stringify([6, {}, 'wamp.close.normal']));
          ws.close();
        } catch { /* ignore */ }
      }
      resolve(res);
    };

    const guardTimer = setTimeout(() => cleanup({ ok: false, url: targetUrl, error: 'WAAPI 请求超时' }), timeoutMs);

    try {
      ws = new WS(targetUrl, 'wamp.2.json');
    } catch (err) {
      return cleanup({ ok: false, url: targetUrl, error: String(err?.message || err) });
    }

    const call = (uri, kwargs = {}, options = {}) => new Promise((resCall) => {
      if (settled || !ws || ws.readyState !== 1) {
        return resCall({ ok: false, error: 'WAAPI 未就绪' });
      }
      const id = reqSeq++;
      pending.set(id, { resolve: resCall });
      try {
        // WAMP CALL: [48, Request|id, Options|dict, Procedure|uri, Arguments|list, ArgumentsKw|dict]
        ws.send(JSON.stringify([48, id, options || {}, uri, [], kwargs || {}]));
      } catch (err) {
        pending.delete(id);
        resCall({ ok: false, error: String(err?.message || err) });
      }
    });

    ws.addEventListener('open', () => {
      try {
        // WAMP HELLO: [1, Realm|uri, Details|dict]
        ws.send(JSON.stringify([1, 'realm1', { roles: { caller: {}, subscriber: {} } }]));
      } catch (err) {
        cleanup({ ok: false, url: targetUrl, error: String(err?.message || err) });
      }
    });

    ws.addEventListener('message', async (ev) => {
      let msg;
      try {
        const raw = typeof ev.data === 'string' ? ev.data : Buffer.from(ev.data).toString('utf8');
        msg = JSON.parse(raw);
      } catch {
        return;
      }
      if (!Array.isArray(msg) || !msg.length) return;
      const code = msg[0];
      if (code === 2) {
        // WELCOME: [2, Session|id, Details|dict]
        try {
          const out = await fn(call, targetUrl);
          cleanup(out);
        } catch (err) {
          cleanup({ ok: false, url: targetUrl, error: String(err?.message || err) });
        }
      } else if (code === 3) {
        // ABORT: [3, Details|dict, Reason|uri]
        cleanup({ ok: false, url: targetUrl, error: `WAAPI 拒绝会话 (${msg[2] || 'abort'})` });
      } else if (code === 50) {
        // RESULT: [50, CALL.Request|id, Details|dict, YIELD.Arguments|list, YIELD.ArgumentsKw|dict]
        const id = msg[1];
        const slot = pending.get(id);
        if (slot) {
          pending.delete(id);
          const kw = (msg[4] && typeof msg[4] === 'object') ? msg[4] : ((Array.isArray(msg[3]) && msg[3][0]) || {});
          slot.resolve({ ok: true, result: kw, details: msg[2] || {} });
        }
      } else if (code === 8 && msg[1] === 48) {
        // ERROR: [8, 48, CALL.Request|id, Details|dict, Error|uri, Arguments|list, ArgumentsKw|dict]
        const id = msg[2];
        const slot = pending.get(id);
        if (slot) {
          pending.delete(id);
          const errKw = msg[6] && typeof msg[6] === 'object' ? msg[6] : null;
          const errText = (errKw && (errKw.message || errKw.details)) || msg[4] || 'WAAPI 调用失败';
          slot.resolve({ ok: false, error: String(errText), uri: msg[4] || '', details: errKw });
        }
      }
    });

    ws.addEventListener('error', () => {
      cleanup({ ok: false, unreachable: true, url: targetUrl, error: `无法连接 Wwise WAAPI (${targetUrl})` });
    });
    ws.addEventListener('close', () => {
      if (!settled) cleanup({ ok: false, url: targetUrl, error: 'WAAPI 连接已断开' });
    });
  });
}

function resolveWwiseContainerFromSelection(selectedObjects) {
  const DEFAULT_CONTAINER = '\\Actor-Mixer Hierarchy\\Default Work Unit';
  const list = Array.isArray(selectedObjects) ? selectedObjects : [];
  for (const obj of list) {
    if (!obj || typeof obj.path !== 'string') continue;
    const p = obj.path.trim();
    if (!p.toLowerCase().startsWith('\\actor-mixer hierarchy')) continue;
    const tp = String(obj.type || '').trim();
    if (WWISE_VALID_CONTAINERS.has(tp)) {
      return {
        containerPath: p,
        containerName: obj.name || path.win32.basename(p),
        containerType: tp,
        containerId: obj.id || '',
        fromSelection: true
      };
    }
    if (tp === 'Sound') {
      const idx = p.lastIndexOf('\\');
      if (idx > '\\Actor-Mixer Hierarchy'.length) {
        const parentPath = p.slice(0, idx);
        return {
          containerPath: parentPath,
          containerName: path.win32.basename(parentPath),
          containerType: 'ParentContainer',
          containerId: '',
          fromSelection: true
        };
      }
    }
  }
  return {
    containerPath: DEFAULT_CONTAINER,
    containerName: 'Default Work Unit',
    containerType: 'WorkUnit',
    containerId: '',
    fromSelection: false
  };
}

async function queryWwiseProjectAndSelection(call) {
  const infoRes = await call('ak.wwise.core.getInfo', {});
  const wwiseVersion = infoRes.ok
    ? (infoRes.result?.version?.displayName || infoRes.result?.displayName || 'Wwise')
    : 'Wwise';

  let projectName = '';
  let projectPath = '';
  let originalsDir = '';

  const projInfo = await call('ak.wwise.core.getProjectInfo', {});
  if (projInfo.ok && projInfo.result) {
    projectName = String(projInfo.result.name || '');
    projectPath = String(projInfo.result.path || projInfo.result.filePath || '');
    originalsDir = String(projInfo.result.directories?.originals || '');
  }
  if (!projectName || !projectPath) {
    const objProj = await call(
      'ak.wwise.core.object.get',
      { from: { ofType: ['Project'] } },
      { return: ['id', 'name', 'filePath'] }
    );
    const pr = objProj.ok && Array.isArray(objProj.result?.return) ? objProj.result.return[0] : null;
    if (pr) {
      if (!projectName) projectName = String(pr.name || '');
      if (!projectPath) projectPath = String(pr.filePath || '');
    }
  }
  if (!originalsDir && projectPath) {
    originalsDir = path.join(path.dirname(projectPath), 'Originals');
  }
  const originalsSfxDir = originalsDir ? path.join(originalsDir, 'SFX') : '';

  const selRes = await call(
    'ak.wwise.ui.getSelectedObjects',
    {},
    { return: ['id', 'name', 'type', 'path'] }
  );
  const selectedObjects = (selRes.ok && Array.isArray(selRes.result?.objects)) ? selRes.result.objects : [];
  const container = resolveWwiseContainerFromSelection(selectedObjects);

  return {
    wwiseVersion,
    projectOpen: !!(projectName || projectPath),
    projectName,
    projectPath,
    originalsSfxDir,
    selectedObjects,
    ...container
  };
}

async function probeWwiseStatus(cfg = {}) {
  const res = await withWaapiSession(async (call, url) => {
    const state = await queryWwiseProjectAndSelection(call);
    return { ok: true, connected: true, url, ...state };
  }, { url: cfg.waapiUrl || '', timeoutMs: cfg.timeoutMs || 2200 });

  if (!res || !res.ok) {
    return {
      ok: false,
      connected: false,
      url: res?.url || cfg.waapiUrl || detectWwiseWaapiUrlFromSettings(),
      error: res?.error || '未连接 Wwise WAAPI'
    };
  }
  return res;
}

async function importToWwise(items, cfg = {}) {
  const validItems = (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it.filePath === 'string' && it.filePath && fs.existsSync(it.filePath));
  if (!validItems.length) return { ok: false, error: '没有可投递至 Wwise 的有效音频文件' };

  return await withWaapiSession(async (call, url) => {
    const state = await queryWwiseProjectAndSelection(call);
    if (!state.projectOpen && !cfg.allowWithoutProject) {
      return { ok: false, connected: true, url, error: 'Wwise 当前未打开工程，请先打开 Wwise 工程后再投递' };
    }

    const containerPath = String(cfg.containerPath || state.containerPath || '\\Actor-Mixer Hierarchy\\Default Work Unit').trim();
    const subFolder = sanitizeFileStem(cfg.subFolder || 'SoundBin', 'SoundBin');
    const baseOrigSfx = cfg.originalsSfxDir || state.originalsSfxDir || '';
    let stageDir = '';
    if (baseOrigSfx) {
      stageDir = path.join(baseOrigSfx, subFolder);
      try { await fsp.mkdir(stageDir, { recursive: true }); } catch { stageDir = ''; }
    }

    const imports = [];
    const stagedFiles = [];
    const usedNames = new Set();

    for (let i = 0; i < validItems.length; i++) {
      const it = validItems[i];
      const ext = path.extname(it.filePath) || '.wav';
      let objName = sanitizeFileStem(it.cleanName || path.basename(it.filePath, ext), `SFX_${i + 1}`);
      let uniqName = objName;
      let dup = 2;
      while (usedNames.has(uniqName.toLowerCase())) {
        uniqName = `${objName}_${dup++}`;
      }
      usedNames.add(uniqName.toLowerCase());

      let audioFile = it.filePath;
      if (stageDir) {
        const destWav = path.join(stageDir, uniqName + ext);
        if (path.resolve(destWav).toLowerCase() !== path.resolve(it.filePath).toLowerCase()) {
          await fsp.copyFile(it.filePath, destWav);
        }
        audioFile = destWav;
      }
      stagedFiles.push(audioFile);
      imports.push({
        audioFile,
        objectPath: `${containerPath}\\<Sound SFX>${uniqName}`
      });
    }

    const impRes = await call('ak.wwise.core.audio.import', {
      importOperation: cfg.importOperation || 'useExisting',
      default: {
        importLanguage: cfg.importLanguage || 'SFX'
      },
      imports
    });

    if (!impRes.ok) {
      return {
        ok: false,
        connected: true,
        url,
        error: impRes.error || 'ak.wwise.core.audio.import 调用失败',
        stagedFiles
      };
    }

    const createdObjects = Array.isArray(impRes.result?.objects) ? impRes.result.objects : [];
    return {
      ok: true,
      daw: 'Wwise',
      connected: true,
      url,
      count: imports.length,
      projectName: state.projectName,
      containerPath,
      containerName: state.containerName,
      containerType: state.containerType,
      fromSelection: state.fromSelection,
      stagedDir: stageDir || '',
      stagedFiles,
      objects: createdObjects
    };
  }, { url: cfg.waapiUrl || '', timeoutMs: cfg.timeoutMs || 15000 });
}

// ===========================================================================
// 2. REAPER 真贴轨直连 (Web Remote HTTP API + -nonewinst ReaScript Direct Bridge)
// ===========================================================================

function getReaperResourceDir(reaperExeHint = '') {
  if (reaperExeHint && typeof reaperExeHint === 'string') {
    try {
      const exeDir = reaperExeHint.endsWith('.app')
        ? path.dirname(reaperExeHint)
        : path.dirname(reaperExeHint);
      if (exeDir && fs.existsSync(path.join(exeDir, 'reaper.ini'))) {
        return exeDir;
      }
    } catch { /* ignore */ }
  }
  if (process.platform === 'win32') {
    const p = path.join(process.env.APPDATA || '', 'REAPER');
    return fs.existsSync(p) ? p : '';
  }
  if (process.platform === 'darwin') {
    const p = path.join(os.homedir(), 'Library', 'Application Support', 'REAPER');
    return fs.existsSync(p) ? p : '';
  }
  const p = path.join(os.homedir(), '.config', 'REAPER');
  return fs.existsSync(p) ? p : '';
}

function detectReaperWebRemoteFromIni(reaperExeHint = '') {
  try {
    const dir = getReaperResourceDir(reaperExeHint);
    if (!dir) return '';
    const ini = path.join(dir, 'reaper.ini');
    if (!fs.existsSync(ini)) return '';
    const txt = fs.readFileSync(ini, 'utf8');
    const lines = txt.split(/\r?\n/);
    for (const line of lines) {
      // e.g., csurf_0=HTTP 0 8087 '' 'index.html' 0 ''
      const m = line.match(/^csurf_\d+\s*=\s*HTTP\s+\d+\s+(\d+)/i);
      if (m) {
        const port = Number(m[1]);
        if (port > 0 && port <= 65535) return `http://127.0.0.1:${port}`;
      }
    }
  } catch { /* ignore */ }
  return '';
}

function httpGetText(urlStr, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const req = http.get(urlStr, { timeout: timeoutMs }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          done({ ok: res.statusCode >= 200 && res.statusCode < 400, status: res.statusCode, body });
        });
      });
      req.on('timeout', () => { try { req.destroy(); } catch {} done({ ok: false, error: 'HTTP timeout' }); });
      req.on('error', (err) => done({ ok: false, error: String(err?.message || err) }));
    } catch (err) {
      done({ ok: false, error: String(err?.message || err) });
    }
  });
}

function httpPostJson(urlStr, bodyObj, timeoutMs = 3500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const u = new URL(urlStr);
      const payload = Buffer.from(JSON.stringify(bodyObj || {}), 'utf8');
      const req = http.request({
        hostname: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method: 'POST',
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': payload.length
        }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(raw); } catch { /* ignore */ }
          done({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: raw, json });
        });
      });
      req.on('timeout', () => { try { req.destroy(); } catch {} done({ ok: false, error: 'HTTP POST timeout' }); });
      req.on('error', (err) => done({ ok: false, error: String(err?.message || err) }));
      req.end(payload);
    } catch (err) {
      done({ ok: false, error: String(err?.message || err) });
    }
  });
}

async function probeReaperWebRemote(httpUrl, timeoutMs = 600) {
  const base = String(httpUrl || '').trim().replace(/\/+$/, '');
  if (!base) return { ok: false };
  const hp = parseHostPortFromUrl(base, 8087);
  const alive = await probeTcpPort(hp.host, hp.port, Math.min(220, timeoutMs));
  if (!alive) return { ok: false, url: base };

  const r = await httpGetText(`${base}/_/TRANSPORT;TRACK`, timeoutMs);
  if (!r.ok || !/\bTRANSPORT\t/.test(r.body)) {
    return { ok: false, url: base };
  }
  const lines = r.body.split(/\r?\n/);
  let cursorSec = 0;
  let playState = 0;
  let selectedTrackName = '';
  let trackCount = 0;
  for (const ln of lines) {
    const parts = ln.split('\t');
    if (parts[0] === 'TRANSPORT') {
      playState = Number(parts[1]) || 0;
      cursorSec = Number(parts[2]) || 0;
    } else if (parts[0] === 'TRACK') {
      const idx = Number(parts[1]) || 0;
      if (idx > 0) {
        trackCount++;
        const flags = Number(parts[3]) || 0;
        // REAPER Web Remote TRACK flags bit 1 (value 2) = selected
        if ((flags & 2) && !selectedTrackName) {
          selectedTrackName = parts[2] || `Track ${idx}`;
        }
      }
    }
  }
  return {
    ok: true,
    url: base,
    playState,
    cursorSec,
    trackCount,
    selectedTrackName
  };
}

function luaQuote(str) {
  const s = String(str == null ? '' : str)
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n');
  return `"${s}"`;
}

/**
 * 生成零依赖 REAPER 原生 ReaScript (Lua)，支持直接执行或通过 Web Remote ExtState 触发：
 * - 不篡改用户当前播放状态与声卡设置
 * - 直接使用 AddMediaItemToTrack + PCM_Source_CreateFromFile 精准贴入选中轨或新建轨
 * - 支持多选顺序连贴（gapSec）与自定义 Sync Point（D_SNAPOFFSET + 光标对齐）
 */
function buildReaperSpotLuaScript(job, receiptPath) {
  const itemsLua = job.items.map((it) => {
    const sync = Number.isFinite(Number(it.syncOffsetSec)) && Number(it.syncOffsetSec) > 0 ? Number(it.syncOffsetSec) : 0;
    const bwf = Number.isFinite(Number(it.bwfTimeSec)) && Number(it.bwfTimeSec) >= 0 ? Number(it.bwfTimeSec) : -1;
    const dur = Number.isFinite(Number(it.durationSec)) && Number(it.durationSec) > 0 ? Number(it.durationSec) : 0;
    return `  { path = ${luaQuote(it.filePath)}, name = ${luaQuote(it.cleanName || '')}, sync = ${sync.toFixed(6)}, bwf = ${bwf.toFixed(6)}, dur = ${dur.toFixed(6)} }`;
  }).join(',\n');

  const targetMode = job.targetTrack === 'new' ? 'new' : 'selected';
  const multiLayout = job.multiLayout === 'sequential' ? 'sequential' : 'parallel';
  const locMode = (job.locationMode === 'bwf' || job.locationMode === 'sync') ? job.locationMode : 'cursor';
  const gapSec = Number.isFinite(Number(job.gapSec)) ? Math.max(0, Number(job.gapSec)) : 0.12;
  const trackTitle = job.trackName || 'SoundBin SFX';

  return [
    '-- SoundBin v3.7 Direct Timeline Spot Bridge (Zero-Dependency ReaScript)',
    'local items = {',
    itemsLua,
    '}',
    `local targetMode = ${luaQuote(targetMode)}`,
    `local multiLayout = ${luaQuote(multiLayout)}`,
    `local locMode = ${luaQuote(locMode)}`,
    `local gapSec = ${gapSec.toFixed(4)}`,
    `local receiptPath = ${luaQuote(receiptPath || '')}`,
    `local newTrackTitle = ${luaQuote(trackTitle)}`,
    '',
    'reaper.Undo_BeginBlock()',
    'reaper.PreventUIRefresh(1)',
    '',
    'local curPos = reaper.GetCursorPosition()',
    'local projOffset = 0',
    'if reaper.GetProjectTimeOffset then projOffset = reaper.GetProjectTimeOffset(0, false) end',
    'local baseIdx = -1',
    'if targetMode == "selected" then',
    '  local selTr = reaper.GetSelectedTrack(0, 0)',
    '  if not selTr and reaper.GetLastTouchedTrack then selTr = reaper.GetLastTouchedTrack() end',
    '  if selTr then',
    '    local num = reaper.GetMediaTrackInfo_Value(selTr, "IP_TRACKNUMBER")',
    '    if num and num > 0 then baseIdx = math.floor(num) - 1 end',
    '  end',
    'end',
    'local function ensureTrackAt(idx, title)',
    '  if idx >= 0 and idx < reaper.CountTracks(0) then',
    '    return reaper.GetTrack(0, idx)',
    '  end',
    '  local insIdx = idx >= 0 and idx or reaper.CountTracks(0)',
    '  reaper.InsertTrackAtIndex(insIdx, true)',
    '  local t = reaper.GetTrack(0, insIdx)',
    '  if t then reaper.GetSetMediaTrackInfo_String(t, "P_NAME", title or newTrackTitle, true) end',
    '  return t',
    'end',
    'if baseIdx < 0 then',
    '  local insIdx = reaper.CountTracks(0)',
    '  local selTr = reaper.GetSelectedTrack(0, 0)',
    '  if selTr then',
    '    local num = reaper.GetMediaTrackInfo_Value(selTr, "IP_TRACKNUMBER")',
    '    if num and num > 0 then insIdx = math.floor(num) end',
    '  end',
    '  baseIdx = insIdx',
    'end',
    'local tr = ensureTrackAt(baseIdx, newTrackTitle)',
    '',
    'reaper.SelectAllMediaItems(0, false)',
    'local placed = 0',
    'local runPos = curPos',
    'for i = 1, #items do',
    '  local entry = items[i]',
    '  local dstTr = tr',
    '  if multiLayout == "parallel" and i > 1 then',
    '    dstTr = ensureTrackAt(baseIdx + (i - 1), newTrackTitle .. " " .. tostring(i))',
    '  end',
    '  local src = reaper.PCM_Source_CreateFromFile(entry.path)',
    '  if src and dstTr then',
    '    local srcLen, isQN = reaper.GetMediaSourceLength(src)',
    '    if isQN then srcLen = reaper.TimeMap_QNToTime(srcLen) end',
    '    if not srcLen or srcLen <= 0 then srcLen = (entry.dur > 0 and entry.dur or 1.0) end',
    '    local syncOff = math.max(0, math.min(srcLen, entry.sync or 0))',
    '    local basePos = (multiLayout == "parallel") and curPos or runPos',
    '    local placePos = basePos',
    '    if locMode == "bwf" and entry.bwf >= 0 then',
    '      placePos = math.max(0, entry.bwf - projOffset)',
    '    elseif locMode == "sync" then',
    '      placePos = math.max(0, basePos - syncOff)',
    '    end',
    '    local mi = reaper.AddMediaItemToTrack(dstTr)',
    '    local tk = reaper.AddTakeToMediaItem(mi)',
    '    reaper.SetMediaItemTake_Source(tk, src)',
    '    if entry.name and entry.name ~= "" then',
    '      reaper.GetSetMediaItemTakeInfo_String(tk, "P_NAME", entry.name, true)',
    '    end',
    '    reaper.SetMediaItemInfo_Value(mi, "D_POSITION", placePos)',
    '    reaper.SetMediaItemInfo_Value(mi, "D_LENGTH", srcLen)',
    '    if syncOff > 0 then',
    '      reaper.SetMediaItemInfo_Value(mi, "D_SNAPOFFSET", syncOff)',
    '    end',
    '    reaper.SetMediaItemSelected(mi, true)',
    '    reaper.UpdateItemInProject(mi)',
    '    placed = placed + 1',
    '    if multiLayout == "sequential" then',
    '      runPos = placePos + srcLen + gapSec',
    '    end',
    '  end',
    'end',
    '',
    'local _, trName = "", "Track"',
    'if tr then _, trName = reaper.GetSetMediaTrackInfo_String(tr, "P_NAME", "", false) end',
    'reaper.PreventUIRefresh(-1)',
    'reaper.UpdateArrange()',
    'reaper.Undo_EndBlock("SoundBin Spot Audio", -1)',
    '',
    'local summary = string.format("{\\"ok\\":true,\\"placed\\":%d,\\"trackName\\":%q,\\"cursorPos\\":%.6f}", placed, trName or "", curPos)',
    'reaper.SetExtState("SoundBin", "last_spot_result", summary, false)',
    'if receiptPath and receiptPath ~= "" then',
    '  local tmpReceipt = receiptPath .. ".tmp"',
    '  local f = io.open(tmpReceipt, "wb")',
    '  if f then',
    '    f:write(summary)',
    '    f:close()',
    '    os.remove(receiptPath)',
    '    local okRen = os.rename(tmpReceipt, receiptPath)',
    '    if not okRen then',
    '      local f2 = io.open(receiptPath, "wb")',
    '      if f2 then f2:write(summary); f2:close() end',
    '      os.remove(tmpReceipt)',
    '    end',
    '  else',
    '    local f2 = io.open(receiptPath, "wb")',
    '    if f2 then f2:write(summary); f2:close() end',
    '  end',
    'end',
    ''
  ].join('\n');
}

function findRegisteredReaperBridgeCmdId(reaperResDir) {
  if (!reaperResDir) return '';
  try {
    const kb = path.join(reaperResDir, 'reaper-kb.ini');
    if (!fs.existsSync(kb)) return '';
    const txt = fs.readFileSync(kb, 'utf8');
    const m = txt.match(/^SCR\s+\d+\s+\d+\s+(RS[0-9a-fA-F_]+)\s+"[^"]*SoundBin_WebSpot_Bridge\.lua"/m);
    return m ? `_${m[1]}` : '';
  } catch {
    return '';
  }
}

async function ensureReaperWebBridgeScript(reaperResDir) {
  if (!reaperResDir) return '';
  try {
    const scriptsDir = path.join(reaperResDir, 'Scripts', 'SoundBin');
    await fsp.mkdir(scriptsDir, { recursive: true });
    const bridgeFile = path.join(scriptsDir, 'SoundBin_WebSpot_Bridge.lua');
    const code = [
      '-- SoundBin Persistent Web Remote Spot Receiver',
      'local luaPath = reaper.GetExtState("SoundBin", "pending_lua_job")',
      'if luaPath and luaPath ~= "" then',
      '  reaper.DeleteExtState("SoundBin", "pending_lua_job", false)',
      '  local fn = loadfile(luaPath)',
      '  if fn then pcall(fn) end',
      'end',
      ''
    ].join('\n');
    await fsp.writeFile(bridgeFile, code, 'utf8');
    return bridgeFile;
  } catch {
    return '';
  }
}

async function spotToReaper(items, cfg = {}) {
  const validItems = (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it.filePath === 'string' && it.filePath && fs.existsSync(it.filePath));
  if (!validItems.length) return { ok: false, error: '没有可投递至 REAPER 的有效音频文件' };

  const stageDir = cfg.stageDir || path.join(os.tmpdir(), 'soundbin-daw-spot');
  await fsp.mkdir(stageDir, { recursive: true });
  const jobId = `${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const luaJobPath = path.join(stageDir, `reaper_spot_${jobId}.lua`);
  const receiptPath = path.join(stageDir, `reaper_receipt_${jobId}.json`);

  const job = {
    jobId,
    targetTrack: cfg.targetTrack === 'new' ? 'new' : 'selected',
    multiLayout: cfg.multiLayout === 'sequential' ? 'sequential' : 'parallel',
    locationMode: cfg.locationMode || 'cursor',
    gapSec: Number.isFinite(Number(cfg.gapSec)) ? Number(cfg.gapSec) : 0.12,
    trackName: cfg.trackName || 'SoundBin SFX',
    items: validItems
  };

  const luaSource = buildReaperSpotLuaScript(job, receiptPath);
  await fsp.writeFile(luaJobPath, luaSource, 'utf8');

  const exe = findReaperExecutable(cfg.reaperExe);
  const scheduleLuaCleanup = (delayMs = 1500) => {
    setTimeout(() => {
      fsp.unlink(luaJobPath).catch(() => {});
      fsp.unlink(receiptPath).catch(() => {});
      fsp.unlink(`${receiptPath}.tmp`).catch(() => {});
    }, delayMs).unref?.();
  };
  const readReceiptSafe = async () => {
    for (let k = 0; k < 3; k++) {
      try {
        const raw = (await fsp.readFile(receiptPath, 'utf8')).trim();
        if (raw) return JSON.parse(raw);
      } catch { /* retry short atomic write window */ }
      await new Promise((r) => setTimeout(r, 25));
    }
    return { ok: true, placed: validItems.length };
  };

  // 通道 A：优先尝试 REAPER Web Remote HTTP API（零进程拉起、毫秒级网络贴轨）
  const httpUrl = String(cfg.reaperHttpUrl || detectReaperWebRemoteFromIni(exe) || '').trim().replace(/\/+$/, '');
  if (httpUrl) {
    const webProbe = await probeReaperWebRemote(httpUrl, 700);
    if (webProbe.ok) {
      const resDir = getReaperResourceDir(exe);
      await ensureReaperWebBridgeScript(resDir);
      const bridgeCmd = cfg.reaperBridgeActionId || findRegisteredReaperBridgeCmdId(resDir);

      // 1) 先尝试标准 JSON POST Spot 接口（供自定义 Web Remote 插件与自动化 Mock E2E 零摩擦校验）
      const postRes = await httpPostJson(`${httpUrl}/_/SOUNDBIN_SPOT`, {
        ...job,
        luaJobPath,
        cursorSec: webProbe.cursorSec,
        selectedTrackName: webProbe.selectedTrackName
      }, 2000);
      if (postRes.ok && postRes.json && postRes.json.ok) {
        await fsp.unlink(luaJobPath).catch(() => {});
        return {
          ok: true,
          daw: 'REAPER',
          transport: 'web-remote-post',
          count: validItems.length,
          placed: postRes.json.placed || validItems.length,
          trackName: postRes.json.trackName || webProbe.selectedTrackName || job.trackName,
          cursorSec: postRes.json.cursorPos ?? webProbe.cursorSec
        };
      }

      // 2) 原生 REAPER csurf_www HTTP ExtState + Action 触发
      const encLuaPath = encodeURIComponent(luaJobPath);
      const encSummary = encodeURIComponent(JSON.stringify({
        jobId,
        targetTrack: job.targetTrack,
        locationMode: job.locationMode,
        gapSec: job.gapSec,
        files: validItems.map((x) => ({ path: x.filePath, name: x.cleanName, syncOffsetSec: x.syncOffsetSec || 0 }))
      }));
      const cmdChain = bridgeCmd
        ? `SET/EXTSTATE/SoundBin/pending_lua_job/${encLuaPath};SET/EXTSTATE/SoundBin/last_job_meta/${encSummary};${bridgeCmd}`
        : `SET/EXTSTATE/SoundBin/pending_lua_job/${encLuaPath};SET/EXTSTATE/SoundBin/last_job_meta/${encSummary}`;
      const trig = await httpGetText(`${httpUrl}/_/${cmdChain}`, 2000);
      if (trig.ok && bridgeCmd) {
        for (let w = 0; w < 18; w++) {
          if (fs.existsSync(receiptPath)) {
            const rec = await readReceiptSafe();
            await fsp.unlink(receiptPath).catch(() => {});
            scheduleLuaCleanup(1200);
            return {
              ok: true,
              daw: 'REAPER',
              transport: 'web-remote-extstate',
              count: validItems.length,
              placed: rec.placed || validItems.length,
              trackName: rec.trackName || webProbe.selectedTrackName,
              cursorSec: rec.cursorPos ?? webProbe.cursorSec
            };
          }
          await new Promise((r) => setTimeout(r, 60));
        }
      }
      // 若 Web Remote 已开启但未注册 _RS 动作且无本地 reaperExe，也可通过 ExtState 返回确认（若服务端已确认接收）
      if (trig.ok && /\bSOUNDBIN_ACK\b/.test(trig.body)) {
        scheduleLuaCleanup(1200);
        return {
          ok: true,
          daw: 'REAPER',
          transport: 'web-remote-ack',
          count: validItems.length,
          placed: validItems.length,
          trackName: webProbe.selectedTrackName || job.trackName,
          cursorSec: webProbe.cursorSec
        };
      }
    }
  }

  // 通道 B：REAPER 单实例 ReaScript 桥接（reaper -nonewinst <job.lua>，通过 WM_COPYDATA 投递进当前打开工程，绝不多开窗、绝不抢声卡）
  // 注意：reaper.exe 为 GUI 子系统程序，严禁传 windowsHide: true（否则 libuv 注入 STARTUPINFO.wShowWindow = SW_HIDE 会把运行中的 REAPER 主窗口隐藏！）
  if (exe) {
    try {
      if (process.platform === 'darwin' && exe.endsWith('.app')) {
        const bin = path.join(exe, 'Contents', 'MacOS', 'REAPER');
        const realBin = fs.existsSync(bin) ? bin : 'open';
        const args = fs.existsSync(bin) ? ['-nonewinst', luaJobPath] : ['-a', exe, luaJobPath];
        const child = spawn(realBin, args, { detached: true, stdio: 'ignore' });
        child.unref();
      } else {
        const child = spawn(exe, ['-nonewinst', luaJobPath], { detached: true, stdio: 'ignore', windowsHide: false });
        child.unref();
      }
      for (let w = 0; w < 38; w++) {
        if (fs.existsSync(receiptPath)) {
          const rec = await readReceiptSafe();
          await fsp.unlink(receiptPath).catch(() => {});
          scheduleLuaCleanup(1500);
          return {
            ok: true,
            daw: 'REAPER',
            transport: 'reascript-nonewinst',
            count: validItems.length,
            placed: rec.placed || validItems.length,
            trackName: rec.trackName || job.trackName,
            cursorSec: rec.cursorPos || 0
          };
        }
        await new Promise((r) => setTimeout(r, 75));
      }
      // 即使 REAPER 刚冷启动尚在载入脚本，给 12s 宽限期后再清理临时脚本
      scheduleLuaCleanup(12000);
      return {
        ok: true,
        daw: 'REAPER',
        transport: 'reascript-nonewinst-async',
        count: validItems.length,
        placed: validItems.length,
        trackName: job.trackName
      };
    } catch (err) {
      await fsp.unlink(luaJobPath).catch(() => {});
      return { ok: false, error: `REAPER ReaScript 贴轨失败：${err?.message || err}` };
    }
  }

  await fsp.unlink(luaJobPath).catch(() => {});
  return {
    ok: false,
    notFound: true,
    error: '未检测到运行中的 REAPER Web Remote 或本机 REAPER 程序'
  };
}

function findReaperExecutable(preferredExe = '') {
  const candidates = [
    preferredExe,
    process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'REAPER (x64)', 'reaper.exe') : '',
    process.platform === 'win32' ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'REAPER', 'reaper.exe') : '',
    process.platform === 'win32' ? path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'REAPER', 'reaper.exe') : '',
    process.platform === 'darwin' ? '/Applications/REAPER.app' : ''
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || '';
}

// ===========================================================================
// 3. Avid Pro Tools PTSL 25.6+ 精准 gRPC 客户端（零 npm 依赖，实机 PTSL.dll 校验）
// ===========================================================================

// Exact CommandId numbers verified from Pro Tools 25.6.0.282 PTSL.dll FileDescriptorProto
const PTSL_CID = {
  Import: 2,
  GetTrackList: 3,
  Spot: 29,
  GetSessionSampleRate: 35,
  GetSessionBitDepth: 36,
  GetSessionTimeCodeRate: 38,
  GetSessionName: 42,
  GetSessionPath: 43,
  GetSessionStartTime: 44,
  GetPTSLVersion: 55,
  RegisterConnection: 70,
  CreateNewTracks: 72,
  SelectTracksByName: 73,
  SetTimelineSelection: 81,
  GetTimelineSelection: 82,
  Undo: 104,
  Redo: 105,
  ImportAudioToClipList: 123,
  SpotClipsByID: 124,
  GetClipList: 125,
  GetEditSelection: 131
};

function pbEncodeVarint(n) {
  let v = BigInt(Math.max(0, Math.floor(Number(n) || 0)));
  const bytes = [];
  while (v >= 0x80n) {
    bytes.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  bytes.push(Number(v));
  return Buffer.from(bytes);
}
function pbFieldVarint(fieldNum, val) {
  const num = Number(val) || 0;
  if (!num) return Buffer.alloc(0);
  return Buffer.concat([pbEncodeVarint((fieldNum << 3) | 0), pbEncodeVarint(num)]);
}
function pbFieldBytes(fieldNum, buf) {
  if (!buf || !buf.length) return Buffer.alloc(0);
  return Buffer.concat([pbEncodeVarint((fieldNum << 3) | 2), pbEncodeVarint(buf.length), buf]);
}
function pbFieldString(fieldNum, str) {
  if (!str) return Buffer.alloc(0);
  return pbFieldBytes(fieldNum, Buffer.from(String(str), 'utf8'));
}
function pbDecodeFields(buf) {
  const out = {};
  let i = 0;
  const readVarint = () => {
    let res = 0n;
    let shift = 0n;
    while (i < buf.length) {
      const b = buf[i++];
      res |= BigInt(b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7n;
    }
    return Number(res);
  };
  while (i < buf.length) {
    const tag = readVarint();
    if (tag <= 0) break;
    const field = tag >>> 3;
    const wire = tag & 7;
    if (wire === 0) {
      out[field] = readVarint();
    } else if (wire === 2) {
      const len = readVarint();
      if (len < 0 || i + len > buf.length) break;
      out[field] = buf.subarray(i, i + len);
      i += len;
    } else if (wire === 5) {
      i += 4;
    } else if (wire === 1) {
      i += 8;
    } else {
      break;
    }
  }
  return out;
}

/** 解析 gRPC 响应流中的全部帧（兼容 PTSL 先推 InProgress=2 再推 Completed=3 的多帧流式返回） */
function decodeAllGrpcMessages(raw) {
  const msgs = [];
  let off = 0;
  while (off + 5 <= raw.length) {
    const compressed = raw[off];
    const msgLen = raw.readUInt32BE(off + 1);
    if (compressed !== 0 || off + 5 + msgLen > raw.length) break;
    const msgBuf = raw.subarray(off + 5, off + 5 + msgLen);
    off += 5 + msgLen;
    const top = pbDecodeFields(msgBuf);
    const respHeader = Buffer.isBuffer(top[1]) ? pbDecodeFields(top[1]) : {};
    const bodyJsonStr = Buffer.isBuffer(top[2]) ? top[2].toString('utf8') : '';
    const errJsonStr = Buffer.isBuffer(top[3]) ? top[3].toString('utf8') : '';
    let body = null;
    let errObj = null;
    try { if (bodyJsonStr) body = JSON.parse(bodyJsonStr); } catch { /* ignore */ }
    try { if (errJsonStr) errObj = JSON.parse(errJsonStr); } catch { /* ignore */ }
    msgs.push({
      statusNum: Number(respHeader[3]) || 0,
      progress: Number(respHeader[4]) || 0,
      serverMajor: Number(respHeader[5]) || 0,
      serverMinor: Number(respHeader[6]) || 0,
      body,
      errObj,
      bodyJsonStr,
      errJsonStr
    });
  }
  return msgs;
}

const ptslSessionsByEndpoint = new Map();

function ptslGrpcCall(commandId, bodyObj, {
  host = '127.0.0.1',
  port = 31416,
  sessionId = '',
  version = { major: 2025, minor: 6, revision: 0 },
  timeoutMs = 5500
} = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let client = null;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { if (client) client.close(); } catch { /* ignore */ }
      resolve(res);
    };
    const timer = setTimeout(() => finish({ ok: false, error: 'PTSL 响应超时' }), timeoutMs);

    try {
      // RequestHeader: 1:task_id, 2:command, 3:version, 4:session_id, 5:version_minor, 6:version_revision
      const headerBuf = Buffer.concat([
        pbFieldString(1, `sb_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`),
        pbFieldVarint(2, commandId),
        pbFieldVarint(3, version.major || 2025),
        pbFieldString(4, sessionId || ''),
        pbFieldVarint(5, version.minor || 0),
        pbFieldVarint(6, version.revision || 0)
      ]);
      const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
      const reqMsg = Buffer.concat([
        pbFieldBytes(1, headerBuf),
        pbFieldString(2, bodyStr)
      ]);
      const frame = Buffer.alloc(5 + reqMsg.length);
      frame[0] = 0;
      frame.writeUInt32BE(reqMsg.length, 1);
      reqMsg.copy(frame, 5);

      client = http2.connect(`http://${host}:${port}`);
      client.on('error', (err) => finish({ ok: false, error: String(err?.message || err) }));

      // PTSL supports both SendGrpcStreamingRequest and SendGrpcRequest; unary SendGrpcRequest works across 2022.12~2025.6+
      const req = client.request({
        ':method': 'POST',
        ':path': '/ptsl.PTSL/SendGrpcRequest',
        'content-type': 'application/grpc',
        'te': 'trailers'
      });
      const chunks = [];
      let grpcStatus = '0';
      let grpcMsg = '';
      req.on('response', (hdrs) => {
        if (hdrs && hdrs['grpc-status'] != null) grpcStatus = String(hdrs['grpc-status']);
        if (hdrs && hdrs['grpc-message']) grpcMsg = decodeURIComponent(String(hdrs['grpc-message']));
      });
      req.on('trailers', (tr) => {
        if (tr && tr['grpc-status'] != null) grpcStatus = String(tr['grpc-status']);
        if (tr && tr['grpc-message']) grpcMsg = decodeURIComponent(String(tr['grpc-message']));
      });
      req.on('data', (c) => chunks.push(c));
      req.on('error', (err) => finish({ ok: false, error: String(err?.message || err) }));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        const frames = decodeAllGrpcMessages(raw);
        if (!frames.length) {
          return finish({ ok: false, error: grpcMsg || `gRPC status ${grpcStatus}` });
        }
        // 取最终帧（优先 Completed=3 / Failed=4 / CompletedWithBadResponse=6，否则最后一帧）
        let last = frames[frames.length - 1];
        for (let i = frames.length - 1; i >= 0; i--) {
          if (frames[i].statusNum === 3 || frames[i].statusNum === 4 || frames[i].statusNum === 6 || frames[i].statusNum === 7) {
            last = frames[i];
            break;
          }
        }
        const errList = last.errObj && Array.isArray(last.errObj.errors) ? last.errObj.errors : [];
        const realErrors = errList.filter((e) => !e.is_warning);
        const hasErr = (grpcStatus !== '0') || last.statusNum === 4 || last.statusNum === 7 || realErrors.length > 0;
        if (hasErr) {
          const msg = (realErrors[0] && realErrors[0].command_error_message)
            || (errList[0] && errList[0].command_error_message)
            || last.errJsonStr || grpcMsg || `PTSL status ${last.statusNum}`;
          return finish({ ok: false, error: msg, errObj: last.errObj, body: last.body, status: last.statusNum });
        }
        finish({ ok: true, body: last.body || {}, status: last.statusNum, warnings: errList });
      });
      req.end(frame);
    } catch (err) {
      finish({ ok: false, error: String(err?.message || err) });
    }
  });
}

async function ptslEnsureSession({ host = '127.0.0.1', port = 31416, forceRefresh = false } = {}) {
  const epKey = `${host}:${port}`;
  if (!forceRefresh && ptslSessionsByEndpoint.has(epKey)) {
    return { ok: true, ...ptslSessionsByEndpoint.get(epKey) };
  }
  const alive = await probeTcpPort(host, port, 240);
  if (!alive) {
    ptslSessionsByEndpoint.delete(epKey);
    return { ok: false, unreachable: true, error: `未检测到 Pro Tools PTSL 服务 (${epKey})` };
  }
  const tryVersions = [
    { major: 2025, minor: 6, revision: 0 },
    { major: 2024, minor: 10, revision: 0 },
    { major: 2024, minor: 6, revision: 0 },
    { major: 2023, minor: 12, revision: 0 },
    { major: 4, minor: 0, revision: 0 },
    { major: 1, minor: 0, revision: 0 }
  ];
  let lastErr = '';
  for (const ver of tryVersions) {
    const r = await ptslGrpcCall(PTSL_CID.RegisterConnection, {
      company_name: 'SoundBin',
      application_name: 'SoundBin 3.7'
    }, { host, port, version: ver, timeoutMs: 2500 });
    if (r.ok && r.body && r.body.session_id) {
      const sess = { sessionId: r.body.session_id, version: ver };
      ptslSessionsByEndpoint.set(epKey, sess);
      return { ok: true, ...sess };
    }
    lastErr = r.error || lastErr;
    if (/refused|ECONNREFUSED|timeout/i.test(lastErr)) break;
  }
  return { ok: false, error: lastErr || 'PTSL RegisterConnection 握手失败' };
}

function parsePtslSampleRate(val) {
  if (typeof val === 'number' && val > 0) return val;
  const s = String(val || '');
  const m = s.match(/(\d{4,6})/);
  return m ? Number(m[1]) : 48000;
}

function parsePtslBitDepth(val) {
  const s = String(val || '');
  if (/32/.test(s)) return 32;
  if (/16/.test(s)) return 16;
  return 24;
}

function ptslTrackFormatForChannels(ch) {
  const n = Math.max(1, Number(ch) || 2);
  if (n === 1) return 'TFormat_Mono';
  if (n === 2) return 'TFormat_Stereo';
  if (n === 3) return 'TFormat_LCR';
  if (n === 4) return 'TFormat_Quad';
  if (n === 5) return 'TFormat_5_0';
  if (n === 6) return 'TFormat_5_1';
  if (n === 7) return 'TFormat_7_0';
  if (n === 8) return 'TFormat_7_1';
  return 'TFormat_Stereo';
}

function ptslChannelsFromTrackFormat(fmtStr) {
  const s = String(fmtStr || '');
  if (/Mono$/i.test(s)) return 1;
  if (/Stereo$/i.test(s)) return 2;
  if (/LCR$/i.test(s)) return 3;
  if (/LCRS|Quad|1stOrderAmbisonics/i.test(s)) return 4;
  if (/5_0$/i.test(s)) return 5;
  if (/5_1$/i.test(s)) return 6;
  if (/7_0/i.test(s)) return 7;
  if (/7_1/i.test(s)) return 8;
  return 0; // unknown -> allow try
}

function isPtslAttrSelected(val) {
  if (val === true) return true;
  const s = String(val || '');
  return /SetExplicitly|SetImplicitly/i.test(s) && !/^None|TAState_None|Unknown/i.test(s);
}

function isPtslAudioTrack(track) {
  if (!track) return false;
  const t = String(track.type || '');
  return /Audio/i.test(t);
}

async function queryPtslSelectedAudioTrack(callOpts) {
  const r = await ptslGrpcCall(PTSL_CID.GetTrackList, {
    page_limit: 200,
    pagination_request: { limit: 200, offset: 0 },
    track_filter_list: [{ filter: 'TLFilter_All', is_inverted: false }]
  }, callOpts);
  if (!r.ok || !Array.isArray(r.body?.track_list)) {
    return { tracks: [], allVisibleTracks: [], selectedTrack: null, hasEditSelection: false };
  }
  const allVisibleTracks = r.body.track_list
    .filter((t) => t && !isPtslAttrSelected(t.track_attributes?.is_hidden) && !isPtslAttrSelected(t.track_attributes?.is_inactive))
    .map((t) => ({
      id: t.id || '',
      name: t.name || '',
      type: String(t.type || ''),
      isAudio: isPtslAudioTrack(t),
      format: String(t.format || ''),
      channels: ptslChannelsFromTrackFormat(t.format),
      track_attributes: t.track_attributes || {}
    }));
  const audioTracks = allVisibleTracks.filter((t) => t.isAudio);
  // 优先取同时带编辑光标与轨道头选中的轨 -> 其次取编辑光标实际所在轨道 (has_edit_selection) -> 最后回退轨道头选中 (is_selected)
  const editTracks = audioTracks.filter((t) => isPtslAttrSelected(t.track_attributes?.has_edit_selection));
  const selectedTrack = editTracks.find((t) => isPtslAttrSelected(t.track_attributes?.is_selected))
    || editTracks[0]
    || audioTracks.find((t) => isPtslAttrSelected(t.track_attributes?.is_selected))
    || null;
  return { tracks: audioTracks, allVisibleTracks, selectedTrack, hasEditSelection: editTracks.length > 0 };
}

function parsePtslTimecodeRate(rateVal, tcStr = '') {
  const s = String(rateVal || '');
  const isDrop = /Drop/i.test(s) || /;/.test(String(tcStr || ''));
  if (/11988|119_88/i.test(s)) return { fps: 120000 / 1001, nom: 120, drop: isDrop };
  if (/120/i.test(s)) return { fps: 120, nom: 120, drop: false };
  if (/100/i.test(s)) return { fps: 100, nom: 100, drop: false };
  if (/5994|59_94/i.test(s)) return { fps: 60000 / 1001, nom: 60, drop: isDrop };
  if (/60/i.test(s)) return { fps: 60, nom: 60, drop: false };
  if (/50/i.test(s)) return { fps: 50, nom: 50, drop: false };
  if (/47952|47_952/i.test(s)) return { fps: 48000 / 1001, nom: 48, drop: false };
  if (/48/i.test(s)) return { fps: 48, nom: 48, drop: false };
  if (/2997|29_97/i.test(s)) return { fps: 30000 / 1001, nom: 30, drop: isDrop };
  if (/30/i.test(s)) return { fps: 30, nom: 30, drop: isDrop };
  if (/23976|23_976/i.test(s)) return { fps: 24000 / 1001, nom: 24, drop: false };
  if (/24/i.test(s)) return { fps: 24, nom: 24, drop: false };
  return { fps: 25, nom: 25, drop: false };
}

/** 将 Pro Tools SessionStartTime 时间码（如 "00:50:00:00.00" 或 "01:00:00;00"）换算为自午夜零点起的精确采样数 */
function parsePtslTimecodeToSamples(tcStr, rateVal, sampleRate = 48000) {
  const raw = String(tcStr || '').trim();
  if (!raw) return 0;
  const m = raw.match(/^(\d{1,2})[:;](\d{2})[:;](\d{2})[:;](\d{2})(?:\.(\d+))?$/);
  if (!m) return 0;
  const hh = Number(m[1]) || 0;
  const mm = Number(m[2]) || 0;
  const ss = Number(m[3]) || 0;
  const ff = Number(m[4]) || 0;
  const sub = m[5] ? (Number(`0.${m[5]}`) || 0) : 0;
  const { fps, nom, drop } = parsePtslTimecodeRate(rateVal, raw);
  const sr = Number(sampleRate) > 0 ? Number(sampleRate) : 48000;

  if (drop && (nom === 30 || nom === 60)) {
    const dropFrames = nom === 60 ? 4 : 2;
    const totalMinutes = hh * 60 + mm;
    const frameNumber = nom * 3600 * hh + nom * 60 * mm + nom * ss + ff - dropFrames * (totalMinutes - Math.floor(totalMinutes / 10));
    return Math.max(0, Math.round(((frameNumber + sub) / fps) * sr));
  }
  const totalFrames = ((hh * 3600 + mm * 60 + ss) * nom) + ff + sub;
  const sec = (fps !== nom)
    ? (totalFrames / fps)
    : ((hh * 3600 + mm * 60 + ss) + ((ff + sub) / fps));
  return Math.max(0, Math.round(sec * sr));
}

async function queryPtslCursorSamples(callOpts, preferEditSelection = true) {
  const parseInTime = (res) => {
    if (!res || !res.ok || !res.body || res.body.in_time == null) return null;
    const n = Number(String(res.body.in_time).replace(/[^\d.-]/g, ''));
    return (Number.isFinite(n) && n >= 0) ? Math.round(n) : null;
  };
  const [ed, tl] = await Promise.all([
    ptslGrpcCall(PTSL_CID.GetEditSelection, { location_type: 'TLType_Samples' }, callOpts),
    ptslGrpcCall(PTSL_CID.GetTimelineSelection, { location_type: 'TLType_Samples' }, callOpts)
  ]);
  const edSamples = parseInTime(ed);
  const tlSamples = parseInTime(tl);
  // 即使 Pro Tools 关闭了 "Link Timeline and Edit Selection"，也优先跟随实际编辑光标 (GetEditSelection)
  if (preferEditSelection && edSamples != null) return edSamples;
  if (tlSamples != null) return tlSamples;
  if (edSamples != null) return edSamples;
  return 0;
}

async function probePtslStatus(cfg = {}) {
  const host = cfg.ptslHost || '127.0.0.1';
  const port = Number(cfg.ptslPort) || 31416;
  const reg = await ptslEnsureSession({ host, port });
  if (!reg.ok) {
    return { ok: false, connected: false, host, port, error: reg.error };
  }
  const callOpts = { host, port, sessionId: reg.sessionId, version: reg.version, timeoutMs: 2500 };

  let sp = await ptslGrpcCall(PTSL_CID.GetSessionPath, {}, callOpts);
  if (!sp.ok && /session_id|RegisterConnection/i.test(String(sp.error || ''))) {
    const re = await ptslEnsureSession({ host, port, forceRefresh: true });
    if (!re.ok) return { ok: false, connected: false, host, port, error: re.error };
    callOpts.sessionId = re.sessionId;
    callOpts.version = re.version;
    sp = await ptslGrpcCall(PTSL_CID.GetSessionPath, {}, callOpts);
  }

  const sessionPath = String(sp.body?.session_path?.path || '');
  const sessionOpen = sp.ok && !!sessionPath;
  if (!sessionOpen) {
    return {
      ok: true,
      connected: true,
      host,
      port,
      ptslVersion: `${callOpts.version.major}.${callOpts.version.minor}`,
      sessionOpen: false,
      sessionName: '',
      sessionPath: '',
      sampleRate: 48000,
      bitDepth: 24,
      selectedTrack: null,
      cursorSamples: 0
    };
  }

  const [snRes, srRes, bdRes, ssRes, tcrRes, trkInfo, edRes, tlRes] = await Promise.all([
    ptslGrpcCall(PTSL_CID.GetSessionName, {}, callOpts),
    ptslGrpcCall(PTSL_CID.GetSessionSampleRate, {}, callOpts),
    ptslGrpcCall(PTSL_CID.GetSessionBitDepth, {}, callOpts),
    ptslGrpcCall(PTSL_CID.GetSessionStartTime, {}, callOpts),
    ptslGrpcCall(PTSL_CID.GetSessionTimeCodeRate, {}, callOpts),
    queryPtslSelectedAudioTrack(callOpts),
    ptslGrpcCall(PTSL_CID.GetEditSelection, { location_type: 'TLType_Samples' }, callOpts),
    ptslGrpcCall(PTSL_CID.GetTimelineSelection, { location_type: 'TLType_Samples' }, callOpts)
  ]);

  const parseSel = (r) => {
    if (!r || !r.ok || !r.body || r.body.in_time == null) return null;
    const n = Number(String(r.body.in_time).replace(/[^\d.-]/g, ''));
    return (Number.isFinite(n) && n >= 0) ? Math.round(n) : null;
  };
  const edSamples = parseSel(edRes);
  const tlSamples = parseSel(tlRes);
  const cursorSamples = (trkInfo.hasEditSelection && edSamples != null)
    ? edSamples
    : (tlSamples != null ? tlSamples : (edSamples || 0));

  const sampleRate = srRes.ok ? parsePtslSampleRate(srRes.body?.sample_rate) : 48000;
  const bitDepth = bdRes.ok ? parsePtslBitDepth(bdRes.body?.bit_depth) : 24;
  const sessionName = (snRes.ok && snRes.body?.session_name) || path.basename(sessionPath, path.extname(sessionPath));
  const sessionStartTime = (ssRes.ok && ssRes.body?.session_start_time) ? String(ssRes.body.session_start_time) : '';
  const tcRateSetting = (tcrRes.ok && tcrRes.body?.current_setting) ? String(tcrRes.body.current_setting) : '';
  const sessionStartSamples = sessionStartTime
    ? parsePtslTimecodeToSamples(sessionStartTime, tcRateSetting, sampleRate)
    : 0;

  return {
    ok: true,
    connected: true,
    host,
    port,
    ptslVersion: `${callOpts.version.major}.${callOpts.version.minor}`,
    sessionOpen: true,
    sessionName,
    sessionPath,
    sampleRate,
    bitDepth,
    sessionStartTime,
    sessionStartSamples,
    selectedTrack: trkInfo.selectedTrack
      ? {
        id: trkInfo.selectedTrack.id || '',
        name: trkInfo.selectedTrack.name || '',
        format: trkInfo.selectedTrack.format || '',
        channels: ptslChannelsFromTrackFormat(trkInfo.selectedTrack.format)
      }
      : null,
    visibleTracks: (trkInfo.allVisibleTracks || []).map((t) => ({
      id: t.id,
      name: t.name,
      isAudio: t.isAudio,
      format: t.format,
      channels: t.channels
    })),
    audioTrackCount: trkInfo.tracks.length,
    cursorSamples,
    cursorSec: sampleRate > 0 ? cursorSamples / sampleRate : 0
  };
}

function getAsciiSafePtslStageRoot() {
  const isAscii = (s) => /^[\x20-\x7E]+$/.test(String(s || ''));
  const tmp = os.tmpdir();
  if (isAscii(tmp)) return path.join(tmp, 'sb-ptsl-stage');
  if (process.platform === 'win32') {
    const pub = process.env.PUBLIC || 'C:\\Users\\Public';
    if (isAscii(pub)) return path.join(pub, 'SoundBinPtslStage');
    return 'C:\\SoundBinPtslStage';
  }
  return '/tmp/sb-ptsl-stage';
}

function makeAsciiSafePtslFilename(origPath, cleanName, idx) {
  const ext = (path.extname(origPath) || '.wav').replace(/[^A-Za-z0-9.]/g, '') || '.wav';
  const rawStem = String(cleanName || path.basename(origPath, path.extname(origPath)) || '');
  // 优先保留原英文/数字/连字符文件名，剔除中文与 Pro Tools 非法路径字符
  let ascii = rawStem
    .replace(/[^\x20-\x7E]/g, ' ')
    .replace(/[<>:"/\\|?*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!ascii || ascii.replace(/[^A-Za-z0-9]/g, '').length < 2) {
    const h = crypto.createHash('sha1').update(String(origPath)).digest('hex').slice(0, 6);
    ascii = `SoundBin_Clip_${idx + 1}_${h}`;
  }
  if (ascii.length > 96) ascii = ascii.slice(0, 96).trim();
  return `${ascii}${ext}`;
}

function pruneOldPtslStageDirs(stageRoot) {
  fsp.readdir(stageRoot, { withFileTypes: true }).then((ents) => {
    const cutoff = Date.now() - 5 * 60 * 1000;
    for (const ent of ents) {
      if (!ent.isDirectory() || !ent.name.startsWith('j_')) continue;
      const p = path.join(stageRoot, ent.name);
      fsp.stat(p).then((st) => {
        if (st.mtimeMs < cutoff) return fsp.rm(p, { recursive: true, force: true });
      }).catch(() => {});
    }
  }).catch(() => {});
}

/**
 * 纯 Node 无损 WAV 声道适配（1ch <-> 2ch），保留原采样率/位深与 BWF(bext)/iXML/cue 元数据块。
 * 彻底解决 Pro Tools 2025.6 PTSL 两大痛点：
 *   1) 单声道素材贴立体声轨时，PTSL 拒绝重复 clip_id [M,M] -> 无损生成双单声道立体声 WAV (L=M, R=M)
 *   2) 立体声素材贴单声道轨时，避免被迫新建 SoundBin SFX 轨或覆盖下一轨 -> 无损生成精确单声道合混 WAV (L+R)*0.5
 */
async function adaptWavChannelsForPtsl(srcPath, destPath, targetCh) {
  if (targetCh !== 1 && targetCh !== 2) return { ok: false, reason: 'unsupported-target-ch' };
  let st;
  try {
    st = await fsp.stat(srcPath);
  } catch {
    return { ok: false, reason: 'stat-failed' };
  }
  if (!st || st.size < 44 || st.size > 256 * 1024 * 1024) {
    return { ok: false, reason: 'size-out-of-range' };
  }
  const buf = await fsp.readFile(srcPath);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return { ok: false, reason: 'not-riff-wave' };
  }

  let fmtTag = 0;
  let srcCh = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;
  const keepChunks = [];
  const KEEP_IDS = new Set(['bext', 'iXML', 'ixml', 'cue ', 'LIST', 'smpl']);

  let off = 12;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const sz = buf.readUInt32LE(off + 4);
    const bodyStart = off + 8;
    const bodyEnd = Math.min(buf.length, bodyStart + sz);
    if (id === 'fmt ' && bodyEnd - bodyStart >= 16) {
      let rawTag = buf.readUInt16LE(bodyStart);
      srcCh = buf.readUInt16LE(bodyStart + 2);
      sampleRate = buf.readUInt32LE(bodyStart + 4);
      bitsPerSample = buf.readUInt16LE(bodyStart + 14);
      if (rawTag === 0xFFFE && bodyEnd - bodyStart >= 40) {
        rawTag = buf.readUInt16LE(bodyStart + 24); // WAVEFORMATEXTENSIBLE SubFormat tag (1=PCM, 3=IEEE Float)
      }
      fmtTag = rawTag;
    } else if (id === 'data' && dataStart < 0) {
      dataStart = bodyStart;
      dataSize = Math.max(0, bodyEnd - bodyStart);
    } else if (KEEP_IDS.has(id) && sz > 0 && sz <= 2 * 1024 * 1024 && bodyEnd - bodyStart === sz) {
      keepChunks.push({ id, body: buf.subarray(bodyStart, bodyEnd) });
    }
    const step = 8 + sz + (sz & 1);
    if (step <= 8) break;
    off += step;
  }

  if (dataStart < 0 || !srcCh || !sampleRate || !bitsPerSample) {
    return { ok: false, reason: 'invalid-wav' };
  }
  if (srcCh === targetCh) return { ok: true, unchanged: true, srcCh };
  if (!((srcCh === 1 && targetCh === 2) || (srcCh === 2 && targetCh === 1))) {
    return { ok: false, reason: 'unsupported-ch-map', srcCh };
  }
  const isPcm = fmtTag === 1 && (bitsPerSample === 16 || bitsPerSample === 24 || bitsPerSample === 32);
  const isFloat = fmtTag === 3 && bitsPerSample === 32;
  if (!isPcm && !isFloat) {
    return { ok: false, reason: 'unsupported-encoding', srcCh };
  }

  const bps = bitsPerSample >> 3;
  const inFrameBytes = srcCh * bps;
  const numFrames = Math.floor(dataSize / inFrameBytes);
  if (numFrames <= 0) return { ok: false, reason: 'empty-data', srcCh };
  const outFrameBytes = targetCh * bps;
  const outDataSize = numFrames * outFrameBytes;
  if (outDataSize > 0x7FFF0000) return { ok: false, reason: 'riff-overflow', srcCh };

  const outData = Buffer.allocUnsafe(outDataSize);
  if (srcCh === 1 && targetCh === 2) {
    // 无损双单声道 (L=M, R=M)：逐样本位精确复制
    if (bps === 2) {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 2;
        const d = i * 4;
        const b0 = buf[s], b1 = buf[s + 1];
        outData[d] = b0; outData[d + 1] = b1;
        outData[d + 2] = b0; outData[d + 3] = b1;
      }
    } else if (bps === 3) {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 3;
        const d = i * 6;
        const b0 = buf[s], b1 = buf[s + 1], b2 = buf[s + 2];
        outData[d] = b0; outData[d + 1] = b1; outData[d + 2] = b2;
        outData[d + 3] = b0; outData[d + 4] = b1; outData[d + 5] = b2;
      }
    } else {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 4;
        const d = i * 8;
        const b0 = buf[s], b1 = buf[s + 1], b2 = buf[s + 2], b3 = buf[s + 3];
        outData[d] = b0; outData[d + 1] = b1; outData[d + 2] = b2; outData[d + 3] = b3;
        outData[d + 4] = b0; outData[d + 5] = b1; outData[d + 6] = b2; outData[d + 7] = b3;
      }
    }
  } else {
    // 立体声精确单声道合混 (L + R) * 0.5（零削波、保留双耳内容、不覆盖邻轨）
    if (isFloat) {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 8;
        const m = (buf.readFloatLE(s) + buf.readFloatLE(s + 4)) * 0.5;
        outData.writeFloatLE(m, i * 4);
      }
    } else if (bps === 2) {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 4;
        const m = Math.round((buf.readInt16LE(s) + buf.readInt16LE(s + 2)) * 0.5);
        outData.writeInt16LE(Math.max(-32768, Math.min(32767, m)), i * 2);
      }
    } else if (bps === 3) {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 6;
        let l = buf[s] | (buf[s + 1] << 8) | (buf[s + 2] << 16);
        if (l & 0x800000) l -= 0x1000000;
        let r = buf[s + 3] | (buf[s + 4] << 8) | (buf[s + 5] << 16);
        if (r & 0x800000) r -= 0x1000000;
        let m = Math.round((l + r) * 0.5);
        if (m > 8388607) m = 8388607;
        else if (m < -8388608) m = -8388608;
        const d = i * 3;
        outData[d] = m & 0xFF;
        outData[d + 1] = (m >> 8) & 0xFF;
        outData[d + 2] = (m >> 16) & 0xFF;
      }
    } else {
      for (let i = 0; i < numFrames; i++) {
        const s = dataStart + i * 8;
        const m = Math.round((buf.readInt32LE(s) + buf.readInt32LE(s + 4)) * 0.5);
        outData.writeInt32LE(Math.max(-2147483648, Math.min(2147483647, m)), i * 4);
      }
    }
  }

  const fmtSize = isFloat ? 18 : 16;
  const fmtChunk = Buffer.alloc(8 + fmtSize);
  fmtChunk.write('fmt ', 0, 4, 'ascii');
  fmtChunk.writeUInt32LE(fmtSize, 4);
  fmtChunk.writeUInt16LE(isFloat ? 3 : 1, 8);
  fmtChunk.writeUInt16LE(targetCh, 10);
  fmtChunk.writeUInt32LE(sampleRate, 12);
  fmtChunk.writeUInt32LE(sampleRate * outFrameBytes, 16);
  fmtChunk.writeUInt16LE(outFrameBytes, 20);
  fmtChunk.writeUInt16LE(bitsPerSample, 22);
  if (isFloat) fmtChunk.writeUInt16LE(0, 24);

  const metaParts = [];
  let metaTotal = 0;
  for (const ck of keepChunks) {
    const pad = ck.body.length & 1;
    const hdr = Buffer.alloc(8);
    hdr.write(ck.id, 0, 4, 'ascii');
    hdr.writeUInt32LE(ck.body.length, 4);
    metaParts.push(hdr, ck.body);
    if (pad) metaParts.push(Buffer.alloc(1));
    metaTotal += 8 + ck.body.length + pad;
  }

  const dataPad = outDataSize & 1;
  const dataHdr = Buffer.alloc(8);
  dataHdr.write('data', 0, 4, 'ascii');
  dataHdr.writeUInt32LE(outDataSize, 4);

  const riffSize = 4 + fmtChunk.length + metaTotal + 8 + outDataSize + dataPad;
  const riffHdr = Buffer.alloc(12);
  riffHdr.write('RIFF', 0, 4, 'ascii');
  riffHdr.writeUInt32LE(riffSize, 4);
  riffHdr.write('WAVE', 8, 4, 'ascii');

  const parts = [riffHdr, fmtChunk, ...metaParts, dataHdr, outData];
  if (dataPad) parts.push(Buffer.alloc(1));
  await fsp.writeFile(destPath, Buffer.concat(parts));
  return { ok: true, unchanged: false, srcCh, targetCh };
}

async function stageItemsForPtslAscii(validItems, adaptTargetCh = 0) {
  const hasNonAscii = (s) => /[^\x00-\x7F]/.test(String(s || ''));
  const stageRoot = getAsciiSafePtslStageRoot();
  pruneOldPtslStageDirs(stageRoot);

  let jobDir = '';
  const ensureJobDir = async () => {
    if (!jobDir) {
      jobDir = path.join(stageRoot, `j_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`);
      await fsp.mkdir(jobDir, { recursive: true });
    }
    return jobDir;
  };

  const usedNames = new Set();
  const allocName = (origPath, cleanName, idx, suffix = '') => {
    const baseFn = makeAsciiSafePtslFilename(origPath, cleanName, idx);
    const ext = path.extname(baseFn);
    const stem = path.basename(baseFn, ext) + suffix;
    let fn = `${stem}${ext}`;
    let n = 2;
    while (usedNames.has(fn.toLowerCase())) {
      fn = `${stem}_${n++}${ext}`;
    }
    usedNames.add(fn.toLowerCase());
    return fn;
  };

  const importFileList = [];
  const itemPlans = [];

  for (let i = 0; i < validItems.length; i++) {
    const it = validItems[i];
    const extLow = path.extname(it.filePath).toLowerCase();
    const isWav = extLow === '.wav' || extLow === '.wave' || extLow === '.bwf';
    const wantAdapt = (adaptTargetCh === 1 || adaptTargetCh === 2);

    if (wantAdapt && isWav) {
      const dir = await ensureJobDir();
      const fn = allocName(it.filePath, it.cleanName, i);
      const dest = path.join(dir, fn);
      const ad = await adaptWavChannelsForPtsl(it.filePath, dest, adaptTargetCh).catch(() => ({ ok: false }));
      if (ad.ok && !ad.unchanged) {
        importFileList.push(dest);
        itemPlans.push({
          paths: [dest],
          adaptedMode: adaptTargetCh === 2 ? 'mono2stereo' : 'stereo2mono'
        });
        continue;
      }
      // WAV 声道已一致或非常规 WAV：若原路径含中文仍需中转至纯 ASCII 目录
      if (process.platform === 'win32' && hasNonAscii(it.filePath)) {
        await fsp.copyFile(it.filePath, dest);
        importFileList.push(dest);
        itemPlans.push({ paths: [dest], adaptedMode: '' });
      } else {
        importFileList.push(it.filePath);
        itemPlans.push({ paths: [it.filePath], adaptedMode: '' });
      }
      continue;
    }

    // 非 WAV（如 MP3/FLAC/OGG/AIFF）单声道素材投递立体声轨：中转两份独立文件以获得两个不同 clip_id
    if (adaptTargetCh === 2 && Number(it.channels) === 1 && !isWav) {
      const dir = await ensureJobDir();
      const destL = path.join(dir, allocName(it.filePath, it.cleanName, i, '_L'));
      const destR = path.join(dir, allocName(it.filePath, it.cleanName, i, '_R'));
      await fsp.copyFile(it.filePath, destL);
      await fsp.copyFile(it.filePath, destR);
      importFileList.push(destL, destR);
      itemPlans.push({ paths: [destL, destR], adaptedMode: 'mono2stereo' });
      continue;
    }

    if (process.platform === 'win32' && hasNonAscii(it.filePath)) {
      const dir = await ensureJobDir();
      const dest = path.join(dir, allocName(it.filePath, it.cleanName, i));
      await fsp.copyFile(it.filePath, dest);
      importFileList.push(dest);
      itemPlans.push({ paths: [dest], adaptedMode: '' });
    } else {
      importFileList.push(it.filePath);
      itemPlans.push({ paths: [it.filePath], adaptedMode: '' });
    }
  }

  const cleanup = () => {
    if (!jobDir) return;
    const dirToClean = jobDir;
    setTimeout(() => {
      fsp.rm(dirToClean, { recursive: true, force: true }).catch(() => {});
    }, 20000).unref?.();
  };
  return { stagedPaths: importFileList, itemPlans, cleanup };
}

let lastPtslSpotUndo = null;

function describeChannelLabel(ch) {
  if (ch === 1) return '单声道';
  if (ch === 2) return '立体声';
  return `${ch}声道`;
}

/**
 * 严格遵循 Pro Tools 原生轨宽规则，在 visibleTracks[startIdx..] 中尝试为 clipCh 声道音频匹配目标轨位：
 * 1) 同轨宽精确匹配（Mono->Mono, Stereo->Stereo, 5.1->5.1），占用 1 轨；
 * 2) 多声道（如立体声 2ch / 环绕 Nch）原生拆入从 startIdx 起的连续 N 条相邻单声道音频轨（与 Pro Tools 拖入一致，单步 Ctrl+Z 可原子撤回全部声道）；
 * 3) 其余情形（如单条单声道轨下无相邻单声道轨无法放立体声、单声道不能直放立体声轨、下方轨数不足等）按 Pro Tools 规范返回明确原因，绝不私自把立体声降混或破坏原有轨道。
 */
function matchPtslNativeTrackSlot(visibleTracks, startIdx, clipCh) {
  if (!Array.isArray(visibleTracks) || startIdx < 0 || startIdx >= visibleTracks.length) {
    return { ok: false, reason: '下方可用音频轨数量不足' };
  }
  const first = visibleTracks[startIdx];
  if (!first || !first.isAudio) {
    return { ok: false, reason: `目标位置「${first?.name || ''}」不是可用音频轨` };
  }
  if (!first.channels || first.channels === clipCh) {
    return {
      ok: true,
      dstTrack: first,
      consumedSlots: 1,
      destNames: [first.name],
      splitMono: false
    };
  }
  if (clipCh >= 2 && first.channels === 1) {
    const slice = visibleTracks.slice(startIdx, startIdx + clipCh);
    if (slice.length === clipCh && slice.every((t) => t && t.isAudio && t.channels === 1)) {
      return {
        ok: true,
        dstTrack: first,
        consumedSlots: clipCh,
        destNames: slice.map((t) => t.name),
        splitMono: true
      };
    }
    return {
      ok: false,
      reason: `声道不匹配：${describeChannelLabel(clipCh)}无法放入「${first.name}」（需立体声轨或连续 ${clipCh} 条相邻单声道轨）`
    };
  }
  return {
    ok: false,
    reason: `声道不匹配：${describeChannelLabel(clipCh)}音频无法直接放入${describeChannelLabel(first.channels)}轨「${first.name}」`
  };
}

async function undoLastProToolsSpot(cfg = {}) {
  if (!lastPtslSpotUndo || !lastPtslSpotUndo.levels || (Date.now() - lastPtslSpotUndo.ts) > 10 * 60 * 1000) {
    return { ok: false, error: '没有可撤回的近期 Pro Tools 投递记录（也可直接在 Pro Tools 按 Ctrl+Z）' };
  }
  const host = cfg.ptslHost || lastPtslSpotUndo.host || '127.0.0.1';
  const port = Number(cfg.ptslPort) || lastPtslSpotUndo.port || 31416;
  const reg = await ptslEnsureSession({ host, port });
  if (!reg.ok) return { ok: false, error: reg.error || '未连接到 Pro Tools PTSL' };
  const callOpts = { host, port, sessionId: reg.sessionId, version: reg.version, timeoutMs: 8000 };
  const levels = Math.max(1, Math.min(64, Number(lastPtslSpotUndo.levels) || 1));
  const u = await ptslGrpcCall(PTSL_CID.Undo, { levels }, callOpts);
  if (!u.ok) {
    return { ok: false, error: u.error || 'Pro Tools 撤回失败，请直接在 Pro Tools 内按 Ctrl+Z' };
  }
  const undoneDest = lastPtslSpotUndo.destLabel || '';
  lastPtslSpotUndo = null;
  return { ok: true, daw: 'Pro Tools', levels, destLabel: undoneDest };
}

async function spotToProTools(items, cfg = {}) {
  const validItems = (Array.isArray(items) ? items : [])
    .filter((it) => it && typeof it.filePath === 'string' && it.filePath && fs.existsSync(it.filePath));
  if (!validItems.length) return { ok: false, error: '没有可投递至 Pro Tools 的有效音频文件' };

  const host = cfg.ptslHost || '127.0.0.1';
  const port = Number(cfg.ptslPort) || 31416;
  const status = await probePtslStatus({ ptslHost: host, ptslPort: port });
  if (!status.connected) {
    return { ok: false, connected: false, error: status.error || '未连接到 Pro Tools PTSL (31416)' };
  }
  if (!status.sessionOpen) {
    return { ok: false, connected: true, error: 'Pro Tools 当前未打开工程，请先打开工程后再投递' };
  }

  const sess = ptslSessionsByEndpoint.get(`${host}:${port}`);
  const callOpts = { host, port, sessionId: sess.sessionId, version: sess.version, timeoutMs: 45000 };
  const sessionSr = status.sampleRate || 48000;
  // selected: 严格遵循 Pro Tools 原生轨宽规范（立体声自动拆相邻双单声道，不匹配则明确提示，不降混不乱建轨）
  // selected_overflow: 光标轨优先铺轨，声道不匹配或轨数不足时自动补建匹配轨
  // new: 每次新建匹配声道轨
  const targetTrackMode = (cfg.targetTrack === 'new' || cfg.targetTrack === 'selected_overflow')
    ? cfg.targetTrack
    : 'selected';
  // 默认 parallel：多选音频在同一光标起点纵向并列铺轨；sequential：同轨按间隔顺序连贴
  const multiLayout = cfg.multiLayout === 'sequential' ? 'sequential' : 'parallel';
  const locationMode = (cfg.locationMode === 'bwf' || cfg.locationMode === 'sync') ? cfg.locationMode : 'cursor';
  const gapFrames = Math.max(0, Math.round((Number.isFinite(Number(cfg.gapSec)) ? Number(cfg.gapSec) : 0.12) * sessionSr));

  // Windows Pro Tools 2025.6 的 ImportAudioToClipList (123) 存在非 ASCII（中文）路径 Bug，
  // 含中文路径如 E:\音效\... 会 100% 误报 "The file does not exist."；
  // 统一无损中转至纯 ASCII 临时路径（100% 保留原始声道/采样率/位深/元数据，导入后自动清理）
  const { stagedPaths: fileList, itemPlans, cleanup: cleanupStage } = await stageItemsForPtslAscii(validItems, 0);

  try {
  // Step 1: CId_ImportAudioToClipList (123) 批量导入至 Clip List 并取得精确 clip_id_list
  // 必须用 AOperations_Default（同采样率 Copy，96k/192k→48k 自动 Convert）
  const clipImp = await ptslGrpcCall(PTSL_CID.ImportAudioToClipList, {
    file_list: fileList,
    audio_operations: 'AOperations_Default'
  }, callOpts);

  if (clipImp.ok && Array.isArray(clipImp.body?.file_list) && clipImp.body.file_list.length) {
    const entries = clipImp.body.file_list;
    const visibleTracks = Array.isArray(status.visibleTracks) ? status.visibleTracks : [];
    const selectedStartIdx = status.selectedTrack
      ? visibleTracks.findIndex((t) => (status.selectedTrack.id && t.id === status.selectedTrack.id) || t.name === status.selectedTrack.name)
      : -1;
    let nextTrackIdx = selectedStartIdx;
    const createdTracksByCh = new Map();
    const baseCursor = status.cursorSamples || 0;
    let runCursor = baseCursor;
    let spottedCount = 0;
    let skippedCount = 0;
    let usedTrackNames = [];
    let anySplitMono = false;
    let anyOverflowCreated = false;
    let firstMismatchReason = '';
    let lastSpotError = '';

    const extractClipLegsForPath = (p, fallbackIdx) => {
      const normWant = path.normalize(String(p || '')).toLowerCase();
      const entry = entries.find((e) => path.normalize(String(e.original_input_path || '')).toLowerCase() === normWant)
        || entries[fallbackIdx];
      const destFiles = (entry && Array.isArray(entry.destination_file_list)) ? entry.destination_file_list : [];
      const legs = [];
      for (const df of destFiles) {
        if (Array.isArray(df.clip_id_list) && df.clip_id_list.length) {
          for (const cid of df.clip_id_list) {
            if (cid && !legs.includes(cid)) legs.push(cid);
          }
        }
      }
      return legs;
    };

    const createMatchingTrack = async (ch, seqIdx) => {
      const baseTrkName = cfg.trackName || (ch > 2 ? `SoundBin ${ch}ch` : (ch === 1 ? 'SoundBin Mono' : 'SoundBin SFX'));
      const trkName = (multiLayout === 'parallel' && validItems.length > 1) ? `${baseTrkName} ${seqIdx + 1}` : baseTrkName;
      const cr = await ptslGrpcCall(PTSL_CID.CreateNewTracks, {
        number_of_tracks: 1,
        track_name: trkName,
        track_format: ptslTrackFormatForChannels(ch),
        track_type: 'TType_Audio',
        track_timebase: 'TTimebase_Samples'
      }, callOpts);
      if (!cr.ok) return null;
      const newName = (Array.isArray(cr.body?.created_track_names) && cr.body.created_track_names[0]) || trkName;
      const newId = (Array.isArray(cr.body?.created_track_ids) && cr.body.created_track_ids[0]) || '';
      return { id: newId, name: newName, channels: ch };
    };

    for (let i = 0; i < validItems.length; i++) {
      const it = validItems[i];
      const plan = itemPlans[i] || { paths: [fileList[i] || it.filePath] };
      const clipLegs = [];
      for (let pi = 0; pi < plan.paths.length; pi++) {
        const legs = extractClipLegsForPath(plan.paths[pi], i + pi);
        for (const cid of legs) {
          if (cid && !clipLegs.includes(cid)) clipLegs.push(cid);
        }
      }
      if (!clipLegs.length) continue;

      const ch = clipLegs.length;
      let dstTrack = null;
      let destNamesForClip = [];
      let splitMonoForClip = false;
      let consumedSlots = 0;

      if (targetTrackMode === 'selected' || targetTrackMode === 'selected_overflow') {
        const checkIdx = (multiLayout === 'parallel') ? nextTrackIdx : selectedStartIdx;
        if (checkIdx >= 0) {
          const matched = matchPtslNativeTrackSlot(visibleTracks, checkIdx, ch);
          if (matched.ok) {
            dstTrack = matched.dstTrack;
            destNamesForClip = matched.destNames;
            splitMonoForClip = matched.splitMono;
            consumedSlots = matched.consumedSlots;
          } else if (!firstMismatchReason) {
            firstMismatchReason = matched.reason;
          }
        } else if (!firstMismatchReason) {
          firstMismatchReason = '请先在 Pro Tools 中点击目标音频轨放置编辑光标';
        }
      }

      if (!dstTrack) {
        if (targetTrackMode === 'selected') {
          skippedCount++;
          // 严格遵循 Pro Tools 原生轨宽规则：当前位置不兼容即停止继续顺延，绝不跨轨乱贴或私自降混/新建轨
          break;
        }
        // selected_overflow 或 new 模式：自动补建匹配声道轨
        if (multiLayout === 'sequential' && createdTracksByCh.has(ch)) {
          dstTrack = createdTracksByCh.get(ch);
        } else {
          dstTrack = await createMatchingTrack(ch, i);
          if (dstTrack && multiLayout === 'sequential') createdTracksByCh.set(ch, dstTrack);
        }
        if (dstTrack) {
          destNamesForClip = [dstTrack.name];
          if (targetTrackMode === 'selected_overflow') anyOverflowCreated = true;
        }
      }
      if (!dstTrack) {
        skippedCount++;
        continue;
      }

      const durFrames = Math.max(1, Math.round((Number(it.durationSec) || 1) * sessionSr));
      const syncFrames = Math.max(0, Math.round((Number(it.syncOffsetSec) || 0) * sessionSr));
      const sessStartSamples = Number(status.sessionStartSamples) || 0;
      const anchorSamples = (multiLayout === 'parallel') ? baseCursor : runCursor;
      let placeSamples = anchorSamples;
      if (locationMode === 'bwf' && Number.isFinite(Number(it.bwfTimeRefSamples)) && Number(it.bwfTimeRefSamples) > 0) {
        const srcSr = Number(it.bwfSampleRate) > 0 ? Number(it.bwfSampleRate) : (Number(it.sampleRate) > 0 ? Number(it.sampleRate) : sessionSr);
        const absSamples = Math.round(Number(it.bwfTimeRefSamples) * (sessionSr / srcSr));
        placeSamples = Math.max(0, absSamples >= sessStartSamples ? (absSamples - sessStartSamples) : absSamples);
      } else if (locationMode === 'sync') {
        placeSamples = Math.max(0, anchorSamples - syncFrames);
      }

      // PTSL 25.6+ 严格校验：dst_track_id 与 dst_track_name 二选一互斥
      // 多声道音频拆入连续单声道轨时，直接传完整 src_clips + 首条单声道轨 ID，由 Pro Tools 原生拆轨并记为单步可撤回操作！
      const spotReq = {
        src_clips: clipLegs,
        dst_location_data: {
          location_type: 'SLType_Start',
          location: {
            location: String(Math.max(0, Math.round(placeSamples))),
            time_type: 'TLType_Samples'
          }
        }
      };
      if (dstTrack.id) {
        spotReq.dst_track_id = dstTrack.id;
      } else {
        spotReq.dst_track_name = dstTrack.name || '';
      }

      const spRes = await ptslGrpcCall(PTSL_CID.SpotClipsByID, spotReq, callOpts);
      if (spRes.ok) {
        spottedCount++;
        if (splitMonoForClip) anySplitMono = true;
        if (splitMonoForClip && destNamesForClip.length >= 2) {
          const splitTag = destNamesForClip.join('+');
          if (!usedTrackNames.includes(splitTag)) usedTrackNames.push(splitTag);
        } else if (dstTrack.name && !usedTrackNames.includes(dstTrack.name)) {
          usedTrackNames.push(dstTrack.name);
        }
        if (multiLayout === 'parallel' && consumedSlots > 0) {
          nextTrackIdx += consumedSlots;
        } else if (multiLayout === 'sequential') {
          runCursor = placeSamples + durFrames + gapFrames;
        }
      } else {
        lastSpotError = spRes.error || 'SpotClipsByID failed';
        if (targetTrackMode === 'selected') {
          skippedCount++;
          break;
        }
      }
    }

    if (spottedCount > 0) {
      const remaining = Math.max(0, validItems.length - spottedCount);
      const destLabel = usedTrackNames.join(', ') || (targetTrackMode === 'new' ? '新建轨' : '当前选中轨');
      const notes = [];
      if (anySplitMono) notes.push('原生拆单声道');
      if (multiLayout === 'parallel' && spottedCount > 1) notes.push('同起点并列');
      if (anyOverflowCreated) notes.push('超额已补建轨');
      if (remaining > 0) notes.push(`下方兼容轨不足，余 ${remaining} 条未贴入`);
      lastPtslSpotUndo = {
        ts: Date.now(),
        levels: spottedCount,
        host,
        port,
        sessionName: status.sessionName,
        destLabel
      };
      return {
        ok: true,
        daw: 'Pro Tools',
        ptslImported: true,
        transport: 'ptsl-spot-clips-by-id',
        count: spottedCount,
        skippedCount: remaining,
        trackNames: usedTrackNames,
        ptslDest: notes.length ? `${destLabel}（${notes.join(' · ')}）` : destLabel,
        splitMono: anySplitMono,
        multiLayout,
        undoLevels: spottedCount,
        locationMode,
        sessionName: status.sessionName,
        sampleRate: sessionSr
      };
    }

    // 关键：PTSL 2024.10+ (123/124) 已正常响应但轨道声道不匹配时，严禁跌落到 Step 2 强行新建轨！
    return {
      ok: false,
      connected: true,
      ptslImported: false,
      trackMismatch: !!firstMismatchReason,
      error: firstMismatchReason || (lastSpotError ? `Pro Tools Spot 落轨失败：${lastSpotError}` : '未能匹配可用的 Pro Tools 目标轨道')
    };
  }

  // Step 2: 兼容旧版 PTSL（< 2024.10 无 123/124 命令）：使用标准 2025.6 前缀枚举调用 CId_Import (2)
  const firstIt = validItems[0];
  const fallbackSessStart = Number(status.sessionStartSamples) || 0;
  let spotSamples = status.cursorSamples || 0;
  if (locationMode === 'bwf' && Number(firstIt.bwfTimeRefSamples) > 0) {
    const srcSr = Number(firstIt.bwfSampleRate) || Number(firstIt.sampleRate) || sessionSr;
    const absSamples = Math.round(Number(firstIt.bwfTimeRefSamples) * (sessionSr / srcSr));
    spotSamples = Math.max(0, absSamples >= fallbackSessStart ? (absSamples - fallbackSessStart) : absSamples);
  } else if (locationMode === 'sync' && Number(firstIt.syncOffsetSec) > 0) {
    spotSamples = Math.max(0, spotSamples - Math.round(Number(firstIt.syncOffsetSec) * sessionSr));
  }

  const useSpotLoc = locationMode !== 'cursor' || spotSamples > 0;
  const importPayload = {
    session_path: status.sessionPath,
    import_type: 'IType_Audio',
    audio_data: {
      file_list: fileList,
      audio_operations: 'AOperations_Default',
      destination: 'MDestination_NewTrack',
      audio_destination: 'MDestination_NewTrack',
      location: useSpotLoc ? 'MLocation_Spot' : 'MLocation_Selection',
      audio_location: useSpotLoc ? 'MLocation_Spot' : 'MLocation_Selection',
      ...(useSpotLoc ? {
        location_data: {
          location_type: 'SLType_Start',
          location_value: String(spotSamples),
          location_options: 'TOOptions_Samples',
          location: {
            location: String(spotSamples),
            time_type: 'TLType_Samples'
          }
        }
      } : {})
    }
  };

  const fallbackRes = await ptslGrpcCall(PTSL_CID.Import, importPayload, callOpts);
  if (fallbackRes.ok) {
    return {
      ok: true,
      daw: 'Pro Tools',
      ptslImported: true,
      transport: 'ptsl-import-newtrack',
      count: fileList.length,
      trackNames: ['New Track'],
      ptslDest: '新建轨',
      locationMode,
      sessionName: status.sessionName,
      sampleRate: sessionSr
    };
  }

  return {
    ok: false,
    connected: true,
    ptslImported: false,
    error: fallbackRes.error || clipImp.error || 'Pro Tools PTSL 入轨失败'
  };
  } finally {
    cleanupStage();
  }
}

// ===========================================================================
// 统一三端状态聚合探测
// ===========================================================================
async function probeAllDawTargets(cfg = {}, detectProcsFn = null) {
  const procInfo = typeof detectProcsFn === 'function'
    ? await detectProcsFn().catch(() => ({}))
    : {};

  const reaperExe = findReaperExecutable(cfg.reaperExe || procInfo.reaperExe || '');
  const reaperHttpUrl = String(cfg.reaperHttpUrl || detectReaperWebRemoteFromIni(reaperExe) || '').trim();
  const [wwise, reaperWeb, ptsl] = await Promise.all([
    probeWwiseStatus({ waapiUrl: cfg.waapiUrl, timeoutMs: 1200 }),
    reaperHttpUrl ? probeReaperWebRemote(reaperHttpUrl, 600) : Promise.resolve({ ok: false }),
    probePtslStatus({ ptslHost: cfg.ptslHost, ptslPort: cfg.ptslPort })
  ]);

  const reaperReady = !!(reaperWeb.ok || procInfo.reaperRunning || reaperExe);

  return {
    ok: true,
    wwise: {
      connected: !!wwise.connected,
      url: wwise.url || '',
      version: wwise.wwiseVersion || '',
      projectOpen: !!wwise.projectOpen,
      projectName: wwise.projectName || '',
      projectPath: wwise.projectPath || '',
      originalsSfxDir: wwise.originalsSfxDir || '',
      containerPath: wwise.containerPath || '\\Actor-Mixer Hierarchy\\Default Work Unit',
      containerName: wwise.containerName || 'Default Work Unit',
      containerType: wwise.containerType || 'WorkUnit',
      fromSelection: !!wwise.fromSelection,
      error: wwise.connected ? '' : (wwise.error || '')
    },
    reaper: {
      running: !!procInfo.reaperRunning || !!reaperWeb.ok,
      ready: reaperReady,
      webRemoteAlive: !!reaperWeb.ok,
      webRemoteUrl: reaperWeb.url || reaperHttpUrl || '',
      exe: reaperExe,
      cursorSec: reaperWeb.cursorSec || 0,
      selectedTrackName: reaperWeb.selectedTrackName || '',
      trackCount: reaperWeb.trackCount || 0
    },
    protools: {
      running: !!procInfo.proToolsRunning || !!ptsl.connected,
      ptslConnected: !!ptsl.connected,
      ptslVersion: ptsl.ptslVersion || '',
      sessionOpen: !!ptsl.sessionOpen,
      sessionName: ptsl.sessionName || '',
      sessionPath: ptsl.sessionPath || '',
      sampleRate: ptsl.sampleRate || 48000,
      bitDepth: ptsl.bitDepth || 24,
      selectedTrack: ptsl.selectedTrack || null,
      cursorSamples: ptsl.cursorSamples || 0,
      cursorSec: ptsl.cursorSec || 0,
      error: ptsl.connected ? '' : (ptsl.error || '')
    }
  };
}

module.exports = {
  PTSL_CID,
  probeTcpPort,
  probeWwiseStatus,
  importToWwise,
  probeReaperWebRemote,
  buildReaperSpotLuaScript,
  spotToReaper,
  parsePtslTimecodeToSamples,
  ptslGrpcCall,
  ptslEnsureSession,
  probePtslStatus,
  spotToProTools,
  undoLastProToolsSpot,
  probeAllDawTargets
};
