'use strict';

/**
 * src/lan-drop.js — SoundBin v3.7.0 局域网隔空传音 & 开放共享仓库引擎（零第三方 npm 依赖）
 *
 * 1) 局域网自动发现（UDP 多播 239.255.77.88 + 私有网段广播）+ 手动 IP:端口/6位配对码兜底
 * 2) 主动隔空推送（Push）：支持单选/多选目标设备群发；支持若干条音频、单个/多个分类树、跨分类收集篮合集；
 *    接收端弹窗确认（可当场改落盘目录 / 勾选信任免确认）；3 路 HTTP Keep-Alive 流式直传 + 端到端 SHA-256 校验 + 断点续传/秒传跳过
 * 3) 本机开放共享仓库（Pull）：零磁盘复制虚拟索引，单机可建多个命名仓库且音频/分类可自由重复；
 *    外机自动识别为「设备名 · 仓库名」，支持分页检索、HTTP Range 在线流式试听、单条或整子分类勾选下载并自动入库
 */

const fs = require('node:fs');
const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const dgram = require('node:dgram');
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const audioMod = require('./audio/audio');

const DEFAULT_UDP_PORT = Number(process.env.SOUNDBIN_LAN_UDP_PORT) || 41288;
const DEFAULT_HTTP_PORT = Number(process.env.SOUNDBIN_LAN_DEFAULT_HTTP_PORT) || 41289;
const HTTP_PORT_CANDIDATES = [DEFAULT_HTTP_PORT, DEFAULT_HTTP_PORT + 1, DEFAULT_HTTP_PORT + 2, DEFAULT_HTTP_PORT + 3, DEFAULT_HTTP_PORT + 4, DEFAULT_HTTP_PORT + 5, 0];
const MULTICAST_ADDR = '239.255.77.88';
const BEACON_INTERVAL_MS = 2500;
const PEER_EXPIRE_MS = 12000;
const OFFER_TTL_MS = 180000; // 3 min user confirmation window
const SESSION_TTL_MS = 6 * 3600 * 1000;
const UPLOAD_CONCURRENCY = 3;
const MAX_JSON_BODY = 32 * 1024 * 1024;
const MAX_OFFER_BODY = 4 * 1024 * 1024; // 3.7.0 /api/v1/offer 单请求上限 4 MB
const MAX_PENDING_OFFERS = 10;          // 3.7.0 待确认接收队列上限 10 条
const PIN_MAX_FAILS = 5;                // 3.7.0 开放仓库 PIN 连续失败 5 次锁定 60 秒
const PIN_LOCK_MS = 60 * 1000;

const AUDIO_MIME = {
  '.wav': 'audio/wav',
  '.wave': 'audio/wav',
  '.bwf': 'audio/wav',
  '.rf64': 'audio/wav',
  '.w64': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.flac': 'audio/flac',
  '.ogg': 'audio/ogg',
  '.oga': 'audio/ogg',
  '.opus': 'audio/opus',
  '.m4a': 'audio/mp4',
  '.mp4': 'audio/mp4',
  '.aac': 'audio/aac',
  '.aif': 'audio/aiff',
  '.aiff': 'audio/aiff',
  '.aifc': 'audio/aiff',
  '.webm': 'audio/webm',
  '.caf': 'audio/x-caf',
  '.wv': 'audio/wavpack'
};

const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i;
const VIRTUAL_IFACE_RE = /(vethernet|wsl|docker|hyper-v|vmware|virtualbox|vbox|loopback|isatap|teredo|npcap|bluetooth|utun|llw|awdl|bridge|clash|mihomo|meta|wintun|sing-box|singbox|v2ray|wireguard|tailscale|zerotier|radmin|hamachi|vpn|\btun\d*\b|\btap\d*\b)/i;

function sanitizeSegment(seg, fallback = 'untitled') {
  let s = String(seg || '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/g, '');
  if (!s || s === '.' || s === '..') s = fallback;
  if (WIN_RESERVED.test(s)) s = '_' + s;
  if (s.length > 140) {
    const ext = path.extname(s);
    const stem = ext && ext.length <= 12 ? s.slice(0, 140 - ext.length) : s.slice(0, 140);
    s = stem.replace(/[. ]+$/g, '') + (ext && ext.length <= 12 ? ext : '');
  }
  return s || fallback;
}

function sanitizeRelPath(rel) {
  const parts = String(rel || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((x) => x.trim())
    .filter((x) => x && x !== '.' && x !== '..')
    .map((x, idx, arr) => sanitizeSegment(x, idx === arr.length - 1 ? 'audio.wav' : 'folder'));
  return parts.length ? parts.join('/') : 'audio.wav';
}

function safeResolveUnder(rootDir, relPosix) {
  const base = path.resolve(rootDir);
  const parts = sanitizeRelPath(relPosix).split('/');
  const target = path.resolve(base, ...parts);
  if (target !== base && !target.startsWith(base + path.sep)) {
    throw new Error('path-traversal-blocked');
  }
  return target;
}

function ipv4ToInt(ip) {
  const parts = String(ip || '').split('.').map((n) => parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return null;
  return (((parts[0] << 24) >>> 0) + ((parts[1] << 16) >>> 0) + ((parts[2] << 8) >>> 0) + (parts[3] >>> 0)) >>> 0;
}

function intToIpv4(n) {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

function ipv4ToBroadcast(address, netmask) {
  const a = address.split('.').map((n) => parseInt(n, 10) & 255);
  const m = netmask.split('.').map((n) => parseInt(n, 10) & 255);
  if (a.length !== 4 || m.length !== 4) return null;
  return a.map((v, i) => (v | (~m[i] & 255)) & 255).join('.');
}

function isPrivateLanIpv4(ip) {
  return /^192\.168\./.test(ip) || /^10\./.test(ip) || /^172\.(1[6-9]|2\d|3[01])\./.test(ip);
}

function isFakeProxyIp(ip) {
  // Clash / Mihomo / sing-box Fake-IP TUN range (RFC 2544 198.18.0.0/15)
  return /^198\.1[89]\./.test(ip);
}

function computeMachineKey() {
  const raw = [
    process.platform,
    process.arch,
    String(os.hostname() || ''),
    String(os.homedir() || ''),
    String(os.totalmem() || 0)
  ].join('|');
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function localIpSet() {
  const set = new Set(['127.0.0.1', '::1']);
  const ifaces = os.networkInterfaces();
  for (const list of Object.values(ifaces || {})) {
    for (const info of (list || [])) {
      if (info && info.address) set.add(String(info.address).replace(/^::ffff:/, ''));
    }
  }
  return set;
}

function enumerateSmallSubnetHosts(address, netmask, maxHosts = 62) {
  const ipInt = ipv4ToInt(address);
  const maskInt = ipv4ToInt(netmask);
  if (ipInt === null || maskInt === null) return [];
  const hostMask = (~maskInt) >>> 0;
  if (hostMask < 3 || hostMask > maxHosts + 1) return [];
  const netInt = (ipInt & maskInt) >>> 0;
  const bcastInt = (netInt | hostMask) >>> 0;
  const out = [];
  for (let n = netInt + 1; n < bcastInt; n++) {
    if (n === ipInt) continue;
    out.push(intToIpv4(n));
  }
  return out;
}

function readArpNeighbors(privateNics) {
  return new Promise((resolve) => {
    if (!privateNics || !privateNics.length) { resolve([]); return; }
    const ranges = privateNics.map((nic) => {
      const ipInt = ipv4ToInt(nic.address);
      const maskInt = ipv4ToInt(nic.netmask || '255.255.255.0');
      if (ipInt === null || maskInt === null) return null;
      const netInt = (ipInt & maskInt) >>> 0;
      const bcastInt = (netInt | ((~maskInt) >>> 0)) >>> 0;
      return { ipInt, maskInt, netInt, bcastInt };
    }).filter(Boolean);
    if (!ranges.length) { resolve([]); return; }

    const filterText = (txt) => {
      const found = new Set();
      const re = /\b(\d{1,3}(?:\.\d{1,3}){3})\b/g;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const ip = m[1];
        if (!isPrivateLanIpv4(ip)) continue;
        const n = ipv4ToInt(ip);
        if (n === null) continue;
        for (const r of ranges) {
          if (((n & r.maskInt) >>> 0) === r.netInt && n !== r.ipInt && n !== r.netInt && n !== r.bcastInt) {
            found.add(ip);
            break;
          }
        }
        if (found.size >= 36) break;
      }
      return [...found];
    };

    if (process.platform === 'linux') {
      fs.readFile('/proc/net/arp', 'utf8', (err, data) => {
        resolve(err ? [] : filterText(data || ''));
      });
      return;
    }

    try {
      execFile('arp', ['-a'], { timeout: 1500, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout) => {
        if (err && !stdout) { resolve([]); return; }
        resolve(filterText(String(stdout || '')));
      });
    } catch {
      resolve([]);
    }
  });
}

function getLanInterfaces() {
  const ifaces = os.networkInterfaces();
  const primary = [];
  const secondary = [];
  for (const [name, list] of Object.entries(ifaces || {})) {
    const isVirtual = VIRTUAL_IFACE_RE.test(name);
    for (const info of (list || [])) {
      if (!info || info.internal || info.family !== 'IPv4') continue;
      if (/^169\.254\./.test(info.address) || isFakeProxyIp(info.address)) continue;
      const entry = {
        name,
        address: info.address,
        netmask: info.netmask || '255.255.255.0',
        broadcast: ipv4ToBroadcast(info.address, info.netmask || '255.255.255.0'),
        isVirtual,
        isPrivate: isPrivateLanIpv4(info.address)
      };
      if (!isVirtual && entry.isPrivate) primary.push(entry);
      else secondary.push(entry);
    }
  }
  return primary.length ? [...primary, ...secondary] : secondary;
}

function makePairCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function makeId(prefix) {
  return `${prefix}_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function readJsonBody(req, maxBytes = MAX_JSON_BODY) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;
    req.on('data', (buf) => {
      if (settled) return;
      total += buf.length;
      if (total > maxBytes) {
        settled = true;
        const e = new Error('body-too-large');
        e.httpStatus = 413;
        req.pause();
        reject(e);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        const e = new Error('invalid-json');
        e.httpStatus = 400;
        reject(e);
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function sendJson(res, status, obj) {
  if (res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': String(body.length),
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function httpJsonRequest(urlStr, opts = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const bodyBuf = opts.body !== undefined
      ? Buffer.from(typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body), 'utf8')
      : null;
    const headers = { ...(opts.headers || {}) };
    if (bodyBuf) {
      headers['Content-Type'] = 'application/json; charset=utf-8';
      headers['Content-Length'] = String(bodyBuf.length);
    }
    const req = http.request({
      hostname: u.hostname,
      port: Number(u.port) || 80,
      path: u.pathname + u.search,
      method: opts.method || (bodyBuf ? 'POST' : 'GET'),
      headers,
      timeout: opts.timeoutMs || 15000,
      agent: opts.agent
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let data = null;
        try { data = raw ? JSON.parse(raw) : {}; } catch { data = { raw }; }
        resolve({ status: res.statusCode || 0, headers: res.headers, data });
      });
    });
    if (opts.signal) {
      const onAbort = () => { try { req.destroy(new Error('aborted')); } catch { /* ignore */ } };
      if (opts.signal.aborted) { onAbort(); return; }
      opts.signal.addEventListener('abort', onAbort, { once: true });
      req.on('close', () => opts.signal.removeEventListener('abort', onAbort));
    }
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

function createLanDropService({ getDataDir, libDb, emitEvent, logFn, getAppVersion, fixedPort, udpPort }) {
  const log = (msg, err) => {
    try { if (typeof logFn === 'function') logFn(`[lan-drop] ${msg}`, err); } catch { /* ignore */ }
  };
  const emit = (channel, payload) => {
    try { if (typeof emitEvent === 'function') emitEvent(channel, payload); } catch { /* ignore */ }
  };

  const RUNTIME_SECRET = crypto.randomBytes(32);
  const RUNTIME_ID = crypto.randomBytes(6).toString('hex');
  const UDP_PORT = Number(udpPort) || DEFAULT_UDP_PORT;
  const FIXED_HTTP_PORT = Number(fixedPort || process.env.SOUNDBIN_LAN_PORT || 0) || 0;

  let config = null;
  let httpServer = null;
  let httpPort = 0;
  let udpSock = null;
  let udpBound = false;
  let joinedMcastIps = new Set();
  let beaconTimer = null;
  let cleanupTimer = null;
  let startupProbeTimer = null;
  let probeAbortCtl = null;
  let neighborProbeInFlight = false;
  let lastNeighborProbeAt = 0;
  let pairCode = makePairCode();
  let running = false;

  // Discovered & manual peers: Map<deviceId, PeerObj>
  const peers = new Map();
  // Pending incoming offers awaiting user confirmation: Map<offerId, OfferRecord>
  const incomingOffers = new Map();
  // Active receive sessions after accept: Map<sessionId, RecvSession>
  const recvSessions = new Map();
  // Active outbound send jobs + remote repo download jobs: Map<jobId, JobRecord>
  const activeJobs = new Map();
  // Host open repo auth tokens: Map<token, { repoId, exp }>
  const repoAuthTokens = new Map();
  // Cached repo file-token maps: Map<repoId, { builtAt, byToken: Map<token, ItemInfo>, categories, items, count, bytes }>
  const repoCache = new Map();
  // Cached lightweight repo counts for 2.5s UDP beacons: Map<repoId, { builtAt, count, totalBytes }>
  const repoQuickStatsCache = new Map();
  // On-demand hydrated file metadata (size/duration/sr/ch/bits) for lazy-imported library entries: Map<absPath, {...}>
  const hydratedMetaCache = new Map();
  // Compact 180-bar waveform peaks cache for remote audition: Map<cacheKey, { size, duration, sr, ch, bits, peaks }>
  const repoPeaksCache = new Map();
  let cachedBeaconBuf = null;
  let cachedBeaconKey = '';
  let cachedBeaconAt = 0;

  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 16, timeout: 60000 });
  // Dedicated agent for media Range streams so Chromium pause/seek aborts never interfere with file downloads
  const streamAgent = new http.Agent({ keepAlive: false, maxSockets: 8, timeout: 30000 });

  function configPath() {
    return path.join(getDataDir(), 'lan-drop-config.json');
  }

  function defaultInboxDir() {
    return path.join(getDataDir(), 'LanInbox');
  }

  function loadConfig() {
    let raw = null;
    try {
      raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    } catch { raw = null; }
    const defName = String(os.hostname() || 'SoundBin-PC').slice(0, 40);
    const curMachineKey = computeMachineKey();

    // Detect portable folder copied onto a DIFFERENT computer so two machines NEVER collide on deviceId/deviceName!
    let copiedToNewMachine = false;
    if (raw && typeof raw === 'object') {
      if (typeof raw.machineKey === 'string' && raw.machineKey.length >= 8) {
        if (raw.machineKey !== curMachineKey) copiedToNewMachine = true;
      } else {
        const rawInbox = typeof raw.inboxDir === 'string' ? raw.inboxDir.trim() : '';
        const curDataNorm = path.resolve(getDataDir()).toLowerCase();
        const rawInboxNorm = rawInbox ? path.resolve(rawInbox).toLowerCase() : '';
        const inboxForeign = !!(rawInbox && !rawInboxNorm.startsWith(curDataNorm) && !fs.existsSync(rawInbox));
        const nameDiffers = !!(raw.deviceName && String(raw.deviceName).trim() !== defName);
        if (inboxForeign || (nameDiffers && !raw.deviceNameCustom && rawInbox && !rawInboxNorm.startsWith(curDataNorm))) {
          copiedToNewMachine = true;
        }
      }
    }

    const cfg = {
      machineKey: curMachineKey,
      deviceId: (!copiedToNewMachine && raw && typeof raw.deviceId === 'string' && raw.deviceId.length >= 8)
        ? raw.deviceId
        : `sb_${crypto.randomBytes(8).toString('hex')}`,
      deviceName: (!copiedToNewMachine && raw && typeof raw.deviceName === 'string' && raw.deviceName.trim())
        ? raw.deviceName.trim().slice(0, 48)
        : defName,
      deviceNameCustom: copiedToNewMachine ? false : !!(raw && raw.deviceNameCustom),
      // 3.7.0 安全基线：默认关闭局域网监听（首次打开局域网功能时一键开启，避免初次启动弹防火墙）
      visibility: (raw && ['lan', 'code_only', 'off'].includes(raw.visibility)) ? raw.visibility : 'off',
      inboxDir: (!copiedToNewMachine && raw && typeof raw.inboxDir === 'string' && raw.inboxDir.trim())
        ? raw.inboxDir.trim()
        : defaultInboxDir(),
      trustedDevices: Array.isArray(raw && raw.trustedDevices) ? raw.trustedDevices.slice(0, 100) : [],
      openRepos: Array.isArray(raw && raw.openRepos)
        ? raw.openRepos.map((r) => normalizeOpenRepo(r)).filter(Boolean)
        : [],
      history: Array.isArray(raw && raw.history) ? raw.history.slice(0, 60) : []
    };
    if (copiedToNewMachine) {
      log(`portable copy detected on new host -> reset deviceId=${cfg.deviceId}, deviceName=${cfg.deviceName}`);
    }
    config = cfg;
    saveConfig();
    return cfg;
  }

  function formatDefaultGroupName() {
    const d = new Date();
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  function normalizeBakedMap(raw) {
    const out = {};
    if (raw && typeof raw === 'object') {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof k === 'string' && k && typeof v === 'string' && v) out[k] = v;
      }
    }
    return out;
  }

  function normalizeVirtualGroup(g) {
    if (!g || typeof g !== 'object') return null;
    const itemPaths = [...new Set((Array.isArray(g.itemPaths) ? g.itemPaths : []).map((x) => String(x || '').trim()).filter(Boolean))];
    if (!itemPaths.length) return null;
    const name = String(g.name || '').trim().slice(0, 60) || formatDefaultGroupName();
    return {
      id: String(g.id || makeId('grp')),
      name,
      itemPaths,
      bakedPaths: normalizeBakedMap(g.bakedPaths),
      createdAt: Number(g.createdAt) || Date.now()
    };
  }

  function normalizeOpenRepo(r) {
    if (!r || typeof r !== 'object') return null;
    const name = String(r.name || '').trim().slice(0, 60);
    if (!name) return null;
    const minRating = Math.max(0, Math.min(5, parseInt(String(r.minRating || '0'), 10) || 0));
    return {
      id: String(r.id || makeId('repo')),
      name,
      enabled: r.enabled !== false,
      pin: String(r.pin || '').replace(/\D/g, '').slice(0, 6),
      minRating,
      categoryIds: [...new Set((Array.isArray(r.categoryIds) ? r.categoryIds : []).map((x) => String(x || '').trim()).filter(Boolean))],
      itemPaths: [...new Set((Array.isArray(r.itemPaths) ? r.itemPaths : []).map((x) => String(x || '').trim()).filter(Boolean))],
      excludedPaths: [...new Set((Array.isArray(r.excludedPaths) ? r.excludedPaths : []).map((x) => String(x || '').trim()).filter(Boolean))],
      virtualGroups: (Array.isArray(r.virtualGroups) ? r.virtualGroups : []).map(normalizeVirtualGroup).filter(Boolean),
      bakedPaths: normalizeBakedMap(r.bakedPaths),
      createdAt: Number(r.createdAt) || Date.now(),
      updatedAt: Number(r.updatedAt) || Date.now()
    };
  }

  function saveConfig() {
    if (!config) return;
    cachedBeaconBuf = null;
    cachedBeaconAt = 0;
    try {
      fs.mkdirSync(getDataDir(), { recursive: true });
      const tmp = configPath() + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
      fs.renameSync(tmp, configPath());
    } catch (err) {
      log('saveConfig failed', err);
    }
  }

  function appendHistory(entry) {
    if (!config) loadConfig();
    config.history.unshift({
      id: makeId('hist'),
      at: Date.now(),
      ...entry
    });
    if (config.history.length > 60) config.history.length = 60;
    saveConfig();
    emit('lan:history-changed', { history: config.history });
  }

  function isTrusted(deviceId, trustToken = '') {
    if (!config || !deviceId) return false;
    const rec = config.trustedDevices.find((d) => d && d.deviceId === deviceId);
    if (!rec) return false;
    // Require matching cryptographic trustToken so a spoofed UDP deviceId cannot bypass pairCode or consent
    if (!rec.trustToken || !trustToken) return false;
    const a = Buffer.from(String(rec.trustToken), 'utf8');
    const b = Buffer.from(String(trustToken), 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function isPeerLocallyTrusted(deviceId) {
    if (!config || !deviceId) return false;
    const rec = config.trustedDevices.find((d) => d && d.deviceId === deviceId);
    return !!(rec && rec.trustToken && isTrusted(deviceId, rec.trustToken));
  }

  const pinAuthAttempts = new Map(); // `${ip}::${repoId}` -> { fails, lockedUntil }

  function trustDevice(deviceId, deviceName, platform) {
    if (!config || !deviceId) return '';
    const idx = config.trustedDevices.findIndex((d) => d && d.deviceId === deviceId);
    const prev = idx >= 0 ? config.trustedDevices[idx] : null;
    const token = (prev && prev.trustToken) ? prev.trustToken : crypto.randomBytes(24).toString('hex');
    const rec = {
      deviceId,
      deviceName: String(deviceName || deviceId).slice(0, 48),
      platform: String(platform || ''),
      trustToken: token,
      trustedAt: Date.now()
    };
    if (idx >= 0) config.trustedDevices[idx] = rec;
    else config.trustedDevices.unshift(rec);
    saveConfig();
    return token;
  }

  function untrustDevice(deviceId) {
    if (!config) return;
    config.trustedDevices = config.trustedDevices.filter((d) => d && d.deviceId !== deviceId);
    saveConfig();
  }

  function savePeerTrustToken(peerDeviceId, token) {
    if (!config || !peerDeviceId || !token) return;
    if (!config.peerTrustTokens || typeof config.peerTrustTokens !== 'object') config.peerTrustTokens = {};
    config.peerTrustTokens[peerDeviceId] = String(token);
    saveConfig();
  }

  // ---------------- Open Shared Repository Indexing (Virtual, Zero Copy) ----------------

  function makeFileToken(repoId, absPath, salt = '') {
    return crypto.createHmac('sha256', RUNTIME_SECRET).update(`${repoId}\0${salt}\0${absPath}`).digest('hex').slice(0, 24);
  }

  function buildCategoryPathMap(allCats) {
    const byId = new Map();
    for (const c of (allCats || [])) {
      if (c && c.id) byId.set(c.id, c);
    }
    const cache = new Map();
    const resolve = (catId) => {
      if (!catId || !byId.has(catId)) return [];
      if (cache.has(catId)) return cache.get(catId);
      const chain = [];
      const visited = new Set();
      let cur = byId.get(catId);
      while (cur && !visited.has(cur.id)) {
        visited.add(cur.id);
        chain.unshift(String(cur.name || cur.id));
        cur = cur.parentId ? byId.get(cur.parentId) : null;
      }
      cache.set(catId, chain);
      return chain;
    };
    return { byId, resolve };
  }

  function invalidateRepoCache(repoId) {
    if (repoId) {
      repoCache.delete(repoId);
      repoQuickStatsCache.delete(repoId);
    } else {
      repoCache.clear();
      repoQuickStatsCache.clear();
    }
    cachedBeaconBuf = null;
    cachedBeaconAt = 0;
  }

  function rememberHydratedMeta(absPath, meta) {
    if (!absPath || !meta) return;
    if (hydratedMetaCache.size >= 8000 && !hydratedMetaCache.has(absPath)) {
      const oldest = hydratedMetaCache.keys().next().value;
      if (oldest !== undefined) hydratedMetaCache.delete(oldest);
    }
    hydratedMetaCache.set(absPath, { ...(hydratedMetaCache.get(absPath) || {}), ...meta, at: Date.now() });
  }

  function applyCachedHydrationToItem(it, snap = null) {
    if (!it || !it.absPath) return;
    const hm = hydratedMetaCache.get(it.absPath);
    if (!hm) return;
    if (!it.size && hm.size > 0) {
      if (snap) snap.totalBytes = (Number(snap.totalBytes) || 0) + hm.size;
      it.size = hm.size;
    }
    if (!it.duration && hm.duration > 0) it.duration = hm.duration;
    if (!it.sr && hm.sr > 0) it.sr = hm.sr;
    if (!it.ch && hm.ch > 0) it.ch = hm.ch;
    if (!it.bits && hm.bits > 0) it.bits = hm.bits;
  }

  async function hydrateRepoItems(items, snap = null, { maxInspect = 36, budgetMs = 900 } = {}) {
    if (!Array.isArray(items) || !items.length) return;
    for (const it of items) applyCachedHydrationToItem(it, snap);

    const needStat = items.filter((it) => it && it.absPath && !(Number(it.size) > 0));
    const deadline = Date.now() + Math.max(250, budgetMs);

    // 1. Fast parallel fsp.stat() for all visible page items missing size (eliminates 0 B display)
    if (needStat.length) {
      let idx = 0;
      const statWorker = async () => {
        while (idx < needStat.length) {
          if (Date.now() > deadline + 300) break;
          const it = needStat[idx++];
          try {
            const st = await fsp.stat(it.absPath);
            if (st && st.isFile() && st.size > 0) {
              const prev = Number(it.size) || 0;
              it.size = st.size;
              if (snap && prev !== st.size) snap.totalBytes = Math.max(0, (Number(snap.totalBytes) || 0) + (st.size - prev));
              rememberHydratedMeta(it.absPath, { size: st.size });
            }
          } catch { /* ignore */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(8, needStat.length) }, statWorker));
    }

    // 2. Bounded parallel header inspection for visible page items missing duration/sr/bits/ch
    const needMeta = items.filter((it) => it && it.absPath && !(Number(it.duration) > 0)).slice(0, maxInspect);
    if (needMeta.length && Date.now() < deadline) {
      let idx = 0;
      const metaWorker = async () => {
        while (idx < needMeta.length) {
          if (Date.now() >= deadline) break;
          const it = needMeta[idx++];
          try {
            const insp = await audioMod.inspect(it.absPath);
            if (insp && insp.meta) {
              const m = insp.meta;
              const patch = {};
              if (Number(m.duration) > 0) { it.duration = Number(m.duration); patch.duration = it.duration; }
              if (Number(m.sampleRate) > 0) { it.sr = Number(m.sampleRate); patch.sr = it.sr; }
              if (Number(m.channels) > 0) { it.ch = Number(m.channels); patch.ch = it.ch; }
              if (Number(m.bitDepth) > 0) { it.bits = Number(m.bitDepth); patch.bits = it.bits; }
              if (Object.keys(patch).length) rememberHydratedMeta(it.absPath, patch);
            }
          } catch { /* ignore */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(6, needMeta.length) }, metaWorker));
    }
  }

  async function computeRemotePeaksForItem(item, snap = null) {
    let st;
    try { st = await fsp.stat(item.absPath); } catch {
      return { ok: false, error: 'file-missing-on-host' };
    }
    if (!st || !st.isFile()) return { ok: false, error: 'not-a-file' };

    const prevSize = Number(item.size) || 0;
    if (st.size > 0 && st.size !== prevSize) {
      item.size = st.size;
      if (snap) snap.totalBytes = Math.max(0, (Number(snap.totalBytes) || 0) + (st.size - prevSize));
      rememberHydratedMeta(item.absPath, { size: st.size });
    }

    const cacheKey = `${item.absPath}|${st.size}|${Math.round(st.mtimeMs)}`;
    const cached = repoPeaksCache.get(cacheKey);
    if (cached) {
      repoPeaksCache.delete(cacheKey);
      repoPeaksCache.set(cacheKey, cached);
      return { ok: true, ...cached };
    }

    const insp = await audioMod.inspect(item.absPath).catch(() => null);
    if (insp && insp.meta) {
      const m = insp.meta;
      const patch = { size: st.size };
      if (Number(m.duration) > 0) { item.duration = Number(m.duration); patch.duration = item.duration; }
      if (Number(m.sampleRate) > 0) { item.sr = Number(m.sampleRate); patch.sr = item.sr; }
      if (Number(m.channels) > 0) { item.ch = Number(m.channels); patch.ch = item.ch; }
      if (Number(m.bitDepth) > 0) { item.bits = Number(m.bitDepth); patch.bits = item.bits; }
      rememberHydratedMeta(item.absPath, patch);
    }

    let peaks = null;
    const BAR_COUNT = 180;
    if (insp && insp.ok && insp.kind === 'pcm' && insp.pcm && insp.pcm.frames > 0 && insp.pcm.blockAlign > 0) {
      try {
        if (insp.pcm.dataSize <= 8 * 1024 * 1024) {
          const raw = await audioMod.computePeaks({ ...insp.pcm, path: item.absPath });
          if (raw && raw.data && raw.bins > 0) {
            const bars = new Array(BAR_COUNT).fill(0);
            const ch = Math.max(1, raw.channels || 1);
            const bins = Math.max(1, raw.bins || 1);
            for (let b = 0; b < BAR_COUNT; b++) {
              const i0 = Math.floor((b / BAR_COUNT) * bins);
              const i1 = Math.max(i0 + 1, Math.floor(((b + 1) / BAR_COUNT) * bins));
              let pk = 0;
              for (let i = i0; i < i1 && i < bins; i++) {
                const base = i * ch * 2;
                for (let c = 0; c < ch; c++) {
                  const mn = Math.abs(raw.data[base + c * 2] || 0);
                  const mx = Math.abs(raw.data[base + c * 2 + 1] || 0);
                  if (mn > pk) pk = mn;
                  if (mx > pk) pk = mx;
                }
              }
              bars[b] = Math.min(1000, Math.round((pk / 32768) * 1000));
            }
            peaks = bars;
          }
        } else {
          // Sparse fast sampling for large WAV/AIFF (>8MB): reads ~720KB instead of 300MB (~40ms on HDD)
          const { dataOffset, dataSize, blockAlign, channels, isFloat, bigEndian, container, frames } = insp.pcm;
          const bps = Math.max(1, Math.round(blockAlign / Math.max(1, channels)));
          const is8u = !isFloat && bps === 1 && !bigEndian && container !== 'AIFF' && container !== 'AIFC';
          const winBytes = Math.max(blockAlign, Math.floor(4096 / blockAlign) * blockAlign);
          const buf = Buffer.allocUnsafe(winBytes);
          const bars = new Array(BAR_COUNT).fill(0);
          const fh = await fsp.open(item.absPath, 'r');
          try {
            for (let b = 0; b < BAR_COUNT; b++) {
              const offFrames = Math.floor((b / BAR_COUNT) * Math.max(1, frames - 1));
              const bytePos = dataOffset + Math.min(Math.max(0, dataSize - blockAlign), offFrames * blockAlign);
              const want = Math.min(winBytes, dataOffset + dataSize - bytePos);
              if (want < blockAlign) continue;
              const { bytesRead } = await fh.read(buf, 0, want, bytePos);
              const nFrames = Math.floor(bytesRead / blockAlign);
              let pk = 0;
              for (let f = 0; f < nFrames; f++) {
                const fb = f * blockAlign;
                for (let c = 0; c < channels; c++) {
                  const o = fb + c * bps;
                  let v = 0;
                  if (isFloat && bps === 4) v = bigEndian ? buf.readFloatBE(o) : buf.readFloatLE(o);
                  else if (isFloat && bps === 8) v = bigEndian ? buf.readDoubleBE(o) : buf.readDoubleLE(o);
                  else if (bps === 1) v = is8u ? (buf[o] - 128) / 128 : buf.readInt8(o) / 128;
                  else if (bps === 2) v = (bigEndian ? buf.readInt16BE(o) : buf.readInt16LE(o)) / 32768;
                  else if (bps === 3) {
                    let x = bigEndian
                      ? ((buf[o] << 16) | (buf[o + 1] << 8) | buf[o + 2])
                      : (buf[o] | (buf[o + 1] << 8) | (buf[o + 2] << 16));
                    if (x & 0x800000) x |= ~0xffffff;
                    v = x / 8388608;
                  } else if (bps === 4) {
                    v = (bigEndian ? buf.readInt32BE(o) : buf.readInt32LE(o)) / 2147483648;
                  }
                  const a = Math.abs(v);
                  if (a > pk && Number.isFinite(a)) pk = a;
                }
              }
              bars[b] = Math.min(1000, Math.round(Math.min(1, pk) * 1000));
            }
            peaks = bars;
          } finally {
            await fh.close().catch(() => {});
          }
        }
      } catch { /* fallback to null peaks */ }
    }

    const payload = {
      size: st.size,
      duration: Number(item.duration) || 0,
      sr: Number(item.sr) || 0,
      ch: Number(item.ch) || 0,
      bits: Number(item.bits) || 0,
      peaks
    };
    if (repoPeaksCache.size >= 150) {
      const oldest = repoPeaksCache.keys().next().value;
      if (oldest !== undefined) repoPeaksCache.delete(oldest);
    }
    repoPeaksCache.set(cacheKey, payload);
    return { ok: true, ...payload };
  }

  function getRepoSnapshot(repoId, force = false, opts = {}) {
    if (!config) loadConfig();
    const allowPaused = !!(opts && opts.allowPaused);
    const repo = config.openRepos.find((r) => r.id === repoId);
    if (!repo || (!repo.enabled && !allowPaused)) return null;
    const prev = repoCache.get(repoId);
    if (!force && prev && (Date.now() - prev.builtAt) < 60000) return prev;

    const minRating = Number(repo.minRating) || 0;
    const excludedSet = new Set((repo.excludedPaths || []).map((p) => String(p || '').toLowerCase()));
    const directItemSet = new Set((repo.itemPaths || []).map((p) => String(p || '').toLowerCase()));
    const allGroupPaths = [];
    for (const g of (repo.virtualGroups || [])) {
      for (const p of (g.itemPaths || [])) allGroupPaths.push(p);
    }

    const scope = libDb && typeof libDb.listLanScopeItems === 'function'
      ? libDb.listLanScopeItems({
          categoryIds: repo.categoryIds,
          paths: [...(repo.itemPaths || []), ...allGroupPaths],
          includeMissing: false
        })
      : { categories: [], items: [] };

    const { resolve: resolveCatPath } = buildCategoryPathMap(scope.categories);
    const itemByPathLo = new Map();
    for (const it of scope.items) {
      if (it && it.path) itemByPathLo.set(it.path.toLowerCase(), it);
    }

    const byToken = new Map();
    const items = [];
    const catCountMap = new Map();
    let totalBytes = 0;
    let ratedCount = 0;

    const pushEntry = (it, origPath, catPath, bakedMap, groupSalt, sourceType = 'item', groupId = '') => {
      if (!origPath || excludedSet.has(String(origPath).toLowerCase())) return;
      const rating = Number(it && it.rating) || 0;
      if (minRating > 0 && rating < minRating) return;

      let servePath = origPath;
      let isBaked = false;
      const candBaked = bakedMap && bakedMap[origPath];
      if (candBaked && typeof candBaked === 'string') {
        try {
          if (fs.existsSync(candBaked)) { servePath = candBaked; isBaked = true; }
        } catch { /* fallback to original */ }
      }

      let size = Number(it && it.size) || 0;
      if (isBaked) {
        try { const st = fs.statSync(servePath); if (st.isFile()) size = st.size; } catch { /* ignore */ }
      }

      const rawName = (it && it.name) || path.basename(origPath);
      const dispName = isBaked
        ? (rawName.replace(/\.[^.]+$/, '') + ' [FX]' + (path.extname(servePath) || '.wav'))
        : rawName;
      const token = makeFileToken(repo.id, servePath, groupSalt);
      const catStr = catPath.join('/');
      const rec = {
        token,
        absPath: servePath,
        origPath,
        sourceType,
        groupId,
        name: dispName,
        size,
        ext: path.extname(servePath).slice(1).toLowerCase() || (it && it.ext) || 'wav',
        duration: Number(it && it.duration) || 0,
        sr: Number(it && it.sr) || 0,
        ch: Number(it && it.ch) || 0,
        bits: Number(it && it.bits) || 0,
        catPath,
        catStr,
        rating,
        notes: (it && it.notes) || '',
        tags: Array.isArray(it && it.tags) ? it.tags : [],
        ucsCatId: (it && it.ucsCatId) || '',
        ucsCat: (it && it.ucsCat) || '',
        audioSig: (it && it.audioSig) || '',
        baked: isBaked
      };
      byToken.set(token, rec);
      items.push(rec);
      totalBytes += size;
      if (rating > 0) ratedCount++;
      if (catStr) {
        for (let d = 1; d <= catPath.length; d++) {
          const prefix = catPath.slice(0, d).join('/');
          catCountMap.set(prefix, (catCountMap.get(prefix) || 0) + 1);
        }
      }
    };

    // 1. Direct categories + individual itemPaths (single SQLite pass — no duplicate query)
    const baseCatSet = new Set();
    if (Array.isArray(repo.categoryIds) && repo.categoryIds.length) {
      const childrenOf = new Map();
      for (const c of (scope.categories || [])) {
        if (!c || !c.id) continue;
        const pid = c.parentId || '';
        if (!childrenOf.has(pid)) childrenOf.set(pid, []);
        childrenOf.get(pid).push(c.id);
      }
      const qCat = repo.categoryIds.filter(Boolean);
      for (const cid of qCat) baseCatSet.add(cid);
      for (let i = 0; i < qCat.length; i++) {
        const kids = childrenOf.get(qCat[i]);
        if (!kids) continue;
        for (const k of kids) {
          if (!baseCatSet.has(k)) { baseCatSet.add(k); qCat.push(k); }
        }
      }
    }
    for (const it of (scope.items || [])) {
      if (!it || !it.path) continue;
      const isDirect = directItemSet.has(String(it.path).toLowerCase());
      const inBaseCat = !!(it.categoryId && baseCatSet.has(it.categoryId));
      if (!isDirect && !inBaseCat) continue;
      const catPath = it.categoryId ? resolveCatPath(it.categoryId) : [];
      const srcType = isDirect ? 'item' : 'category';
      pushEntry(it, it.path, catPath, repo.bakedPaths, 'base', srcType, '');
    }

    // 2. Virtual groups inside this open repo (custom name or timestamp folder!)
    for (const grp of (repo.virtualGroups || [])) {
      for (const p of (grp.itemPaths || [])) {
        const it = itemByPathLo.get(String(p).toLowerCase()) || { path: p, name: path.basename(p) };
        const mergedBaked = { ...(repo.bakedPaths || {}), ...(grp.bakedPaths || {}) };
        pushEntry(it, p, [grp.name], mergedBaked, grp.id, 'group', grp.id);
      }
    }

    const categories = [...catCountMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0], 'zh-Hans-CN'))
      .map(([p, count]) => ({ path: p, count }));

    const snap = {
      repoId: repo.id,
      name: repo.name,
      locked: !!repo.pin,
      minRating,
      ratedCount,
      builtAt: Date.now(),
      byToken,
      items,
      categories,
      count: items.length,
      totalBytes
    };
    repoCache.set(repoId, snap);
    repoQuickStatsCache.set(repoId, { builtAt: snap.builtAt, count: snap.count, totalBytes: snap.totalBytes });
    return snap;
  }

  function computeRepoQuickStats(r) {
    const now = Date.now();
    const qCached = repoQuickStatsCache.get(r.id);
    if (qCached && (now - qCached.builtAt) < 120000) {
      return { count: qCached.count, totalBytes: qCached.totalBytes };
    }
    const cached = repoCache.get(r.id);
    if (cached && (now - cached.builtAt) < 60000) {
      repoQuickStatsCache.set(r.id, { builtAt: cached.builtAt, count: cached.count, totalBytes: cached.totalBytes });
      return { count: cached.count, totalBytes: cached.totalBytes };
    }
    let result = { count: 0, totalBytes: 0 };
    if ((Number(r.minRating) || 0) > 0
      || (r.virtualGroups && r.virtualGroups.length > 0)
      || (r.excludedPaths && r.excludedPaths.length > 0)) {
      const snap = getRepoSnapshot(r.id, false, { allowPaused: true });
      if (snap) result = { count: snap.count, totalBytes: snap.totalBytes };
    } else {
      const groupPaths = [];
      for (const g of (r.virtualGroups || [])) for (const p of (g.itemPaths || [])) groupPaths.push(p);
      if (libDb && typeof libDb.countLanScopeStats === 'function') {
        result = libDb.countLanScopeStats({ categoryIds: r.categoryIds, paths: [...(r.itemPaths || []), ...groupPaths] });
      }
    }
    repoQuickStatsCache.set(r.id, { builtAt: now, count: result.count, totalBytes: result.totalBytes });
    return result;
  }

  function getEnabledRepoSummaries() {
    if (!config) loadConfig();
    const out = [];
    for (const r of config.openRepos) {
      if (!r || !r.enabled) continue;
      const st = computeRepoQuickStats(r);
      out.push({
        id: r.id,
        name: r.name,
        locked: !!r.pin,
        minRating: Number(r.minRating) || 0,
        count: st.count,
        totalBytes: st.totalBytes
      });
    }
    return out;
  }

  // ---------------- UDP Discovery & Hotspot Unicast Fallback ----------------

  function regenerateOwnDeviceId(reason) {
    if (!config) return;
    const prev = config.deviceId;
    config.deviceId = `sb_${crypto.randomBytes(8).toString('hex')}`;
    saveConfig();
    log(`deviceId collision self-healed (${prev} -> ${config.deviceId}): ${reason}`);
    emit('lan:status-changed', getStatus());
    sendBeaconOnce();
  }

  function buildBeaconBuffer() {
    if (!config || !httpPort || config.visibility !== 'lan') return null;
    const now = Date.now();
    const key = `${config.deviceId}|${config.deviceName}|${httpPort}|${config.openRepos.length}`;
    if (cachedBeaconBuf && cachedBeaconKey === key && (now - cachedBeaconAt) < 30000) {
      return cachedBeaconBuf;
    }
    const repos = getEnabledRepoSummaries();
    // Keep UDP payload safely under 1200 bytes for single-packet LAN MTU
    const slimRepos = [];
    for (const r of repos) {
      slimRepos.push({ i: r.id, n: r.name.slice(0, 32), l: r.locked ? 1 : 0, c: r.count, b: r.totalBytes });
      if (Buffer.byteLength(JSON.stringify(slimRepos), 'utf8') > 750) {
        slimRepos.pop();
        break;
      }
    }
    const pkt = {
      t: 'sb_lan_v1',
      id: config.deviceId,
      rid: RUNTIME_ID,
      name: config.deviceName,
      plat: process.platform,
      ver: typeof getAppVersion === 'function' ? getAppVersion() : '3.7.0',
      port: httpPort,
      rc: repos.length,
      r: slimRepos
    };
    cachedBeaconBuf = Buffer.from(JSON.stringify(pkt), 'utf8');
    cachedBeaconKey = key;
    cachedBeaconAt = now;
    return cachedBeaconBuf;
  }

  function syncMulticastMemberships() {
    if (!udpSock || !udpBound) return;
    for (const nic of getLanInterfaces()) {
      if (nic.isVirtual || !nic.isPrivate || joinedMcastIps.has(nic.address)) continue;
      try {
        udpSock.addMembership(MULTICAST_ADDR, nic.address);
        joinedMcastIps.add(nic.address);
      } catch { /* ignore */ }
    }
  }

  function sendBeaconOnce() {
    if (!udpSock || !udpBound || !running || !config || config.visibility !== 'lan' || !httpPort) return;
    const buf = buildBeaconBuffer();
    if (!buf) return;

    syncMulticastMemberships();
    const privateNics = getLanInterfaces().filter((nic) => !nic.isVirtual && nic.isPrivate);

    // 1. Per-NIC Multicast (ensures Windows multi-NIC / hotspot routes multicast out WLAN instead of disconnected Ethernet)
    let sentMcast = false;
    for (const nic of privateNics) {
      try {
        udpSock.setMulticastInterface(nic.address);
        udpSock.send(buf, 0, buf.length, UDP_PORT, MULTICAST_ADDR, () => {});
        sentMcast = true;
      } catch { /* ignore */ }
    }
    if (!sentMcast) {
      try {
        udpSock.send(buf, 0, buf.length, UDP_PORT, MULTICAST_ADDR, () => {});
      } catch { /* ignore */ }
    }

    // 2. Directed subnet broadcast on every active private IPv4 interface
    const sent = new Set();
    for (const nic of privateNics) {
      if (!nic.broadcast || sent.has(nic.broadcast)) continue;
      sent.add(nic.broadcast);
      try {
        udpSock.send(buf, 0, buf.length, UDP_PORT, nic.broadcast, () => {});
      } catch { /* ignore */ }
    }
    // 3. Limited broadcast fallback (helps some routers/hotspots)
    if (privateNics.length > 0) {
      try {
        udpSock.send(buf, 0, buf.length, UDP_PORT, '255.255.255.255', () => {});
      } catch { /* ignore */ }
    }
    // 4. Same-host loopback assist (great for local dual-instance test / localhost dev)
    if (process.env.SOUNDBIN_LAN_LOOPBACK === '1' || sent.size === 0) {
      try {
        udpSock.send(buf, 0, buf.length, UDP_PORT, '127.0.0.1', () => {});
      } catch { /* ignore */ }
    }
  }

  function emitPeersChanged() {
    emit('lan:peers-changed', { peers: listPeers(), openRepos: listRemoteOpenRepos() });
  }

  function upsertDiscoveredPeer(info) {
    if (!info || !info.deviceId || !info.ip || !info.port) return null;
    const prev = peers.get(info.deviceId);
    const repos = Array.isArray(info.repos) ? info.repos : [];
    const next = {
      deviceId: String(info.deviceId),
      deviceName: String(info.deviceName || info.ip).slice(0, 48),
      platform: String(info.platform || ''),
      appVer: String(info.appVer || ''),
      ip: String(info.ip),
      port: Number(info.port),
      repoCount: Number(info.repoCount != null ? info.repoCount : repos.length) || 0,
      repos,
      trusted: isPeerLocallyTrusted(info.deviceId),
      manual: !!(info.manual || (prev && prev.manual)),
      viaProbe: !!(info.viaProbe || (prev && prev.viaProbe)),
      pairCode: info.pairCode !== undefined ? String(info.pairCode || '') : (prev && prev.pairCode || ''),
      lastSeen: Date.now()
    };

    const changed = !prev
      || prev.deviceName !== next.deviceName
      || prev.ip !== next.ip
      || prev.port !== next.port
      || prev.repoCount !== next.repoCount
      || JSON.stringify(prev.repos) !== JSON.stringify(next.repos);

    peers.set(next.deviceId, next);
    if (changed) {
      if (next.repoCount > next.repos.length) {
        void refreshPeerInfo(next);
      }
      emitPeersChanged();
    }
    return next;
  }

  async function announceSelfToPeer(peer) {
    if (!peer || !config || !httpPort || config.visibility === 'off') return;
    try {
      await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/hello`, {
        method: 'POST',
        body: {
          deviceId: config.deviceId,
          runtimeId: RUNTIME_ID,
          deviceName: config.deviceName,
          platform: process.platform,
          appVer: typeof getAppVersion === 'function' ? getAppVersion() : '3.7.0',
          port: httpPort,
          repos: config.visibility === 'lan' ? getEnabledRepoSummaries() : []
        },
        timeoutMs: 2500,
        agent: keepAliveAgent
      });
    } catch { /* ignore */ }
  }

  function handleUdpMessage(msg, rinfo) {
    if (!config || config.visibility === 'off') return;
    let pkt = null;
    try {
      pkt = JSON.parse(msg.toString('utf8'));
    } catch { return; }
    if (!pkt || pkt.t !== 'sb_lan_v1' || !pkt.id || !pkt.port) return;

    const ip = rinfo && rinfo.address ? String(rinfo.address).replace(/^::ffff:/, '') : '';
    const port = Number(pkt.port) || 0;
    if (!ip || port < 1 || port > 65535) return;

    // Exact same running process echo -> ignore
    if (pkt.rid && pkt.rid === RUNTIME_ID) return;
    const isOwnIp = localIpSet().has(ip);
    if (pkt.id === config.deviceId) {
      if (isOwnIp && port === httpPort) return;
      // Another machine (or separate instance) has a copied lan-drop-config.json with identical deviceId -> auto-heal!
      regenerateOwnDeviceId(`udp beacon from ${ip}:${port}`);
    }

    const repos = Array.isArray(pkt.r)
      ? pkt.r.map((x) => ({
          id: String(x.i || ''),
          name: String(x.n || ''),
          locked: !!x.l,
          count: Number(x.c) || 0,
          totalBytes: Number(x.b) || 0
        })).filter((x) => x.id && x.name)
      : [];

    upsertDiscoveredPeer({
      deviceId: String(pkt.id),
      deviceName: String(pkt.name || ip).slice(0, 48),
      platform: String(pkt.plat || ''),
      appVer: String(pkt.ver || ''),
      ip,
      port,
      repoCount: Number(pkt.rc) || repos.length,
      repos
    });
  }

  async function refreshPeerInfo(peer) {
    try {
      const r = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/info`, { timeoutMs: 3500, agent: keepAliveAgent });
      if (r.status === 200 && r.data && r.data.deviceId) {
        peer.deviceName = String(r.data.deviceName || peer.deviceName);
        peer.platform = String(r.data.platform || peer.platform);
        peer.appVer = String(r.data.appVer || peer.appVer);
        peer.repos = Array.isArray(r.data.repos) ? r.data.repos : [];
        peer.repoCount = peer.repos.length;
        peer.lastSeen = Date.now();
        emitPeersChanged();
        return true;
      }
      return false;
    } catch { return false; }
  }

  async function probeLanNeighbors({ force = false } = {}) {
    if (!running || !config || config.visibility !== 'lan' || !httpPort) return;
    if (process.env.SOUNDBIN_LAN_NO_PROBE === '1') return;
    if (neighborProbeInFlight) return;
    const now = Date.now();
    if (!force && (now - lastNeighborProbeAt) < 12000) return;

    neighborProbeInFlight = true;
    lastNeighborProbeAt = now;
    const ac = new AbortController();
    probeAbortCtl = ac;
    try {
      const privateNics = getLanInterfaces().filter((nic) => !nic.isVirtual && nic.isPrivate);
      if (!privateNics.length) return;
      const ownIps = localIpSet();
      const candSet = new Set();
      const largeNics = [];

      // 1. Small subnets (/26~/30, e.g. iPhone Personal Hotspot /28 = 13 sibling IPs): probe all hosts directly!
      for (const nic of privateNics) {
        const small = enumerateSmallSubnetHosts(nic.address, nic.netmask, 62);
        if (small.length) {
          for (const ip of small) if (!ownIps.has(ip)) candSet.add(ip);
        } else {
          largeNics.push(nic);
        }
      }
      // 2. Larger subnets (/24 etc.): check OS ARP neighbor cache only (zero subnet flood!)
      if (largeNics.length && !ac.signal.aborted) {
        const arpIps = await readArpNeighbors(largeNics);
        for (const ip of arpIps) if (!ownIps.has(ip)) candSet.add(ip);
      }

      const candidates = [...candSet].slice(0, 48);
      if (!candidates.length || ac.signal.aborted) return;

      const probePorts = [DEFAULT_HTTP_PORT, DEFAULT_HTTP_PORT + 1];
      let idx = 0;
      const worker = async () => {
        while (idx < candidates.length && !ac.signal.aborted && running) {
          const ip = candidates[idx++];
          for (const port of probePorts) {
            if (ac.signal.aborted || !running) break;
            try {
              const r = await httpJsonRequest(`http://${ip}:${port}/api/v1/info`, {
                timeoutMs: 480,
                signal: ac.signal
              });
              if (r.status !== 200 || !r.data || !r.data.deviceId) continue;
              if (r.data.runtimeId && r.data.runtimeId === RUNTIME_ID) continue;
              if (r.data.deviceId === config.deviceId) {
                if (ownIps.has(ip) && port === httpPort) continue;
                regenerateOwnDeviceId(`tcp neighbor probe ${ip}:${port}`);
              }
              const peer = upsertDiscoveredPeer({
                deviceId: String(r.data.deviceId),
                deviceName: String(r.data.deviceName || ip),
                platform: String(r.data.platform || ''),
                appVer: String(r.data.appVer || ''),
                ip,
                port,
                repoCount: Array.isArray(r.data.repos) ? r.data.repos.length : 0,
                repos: Array.isArray(r.data.repos) ? r.data.repos : [],
                viaProbe: true
              });
              if (peer) void announceSelfToPeer(peer);
              break;
            } catch { /* host does not run SoundBin on this port */ }
          }
        }
      };

      const conc = Math.min(8, candidates.length);
      await Promise.all(Array.from({ length: conc }, worker));
    } finally {
      if (probeAbortCtl === ac) probeAbortCtl = null;
      neighborProbeInFlight = false;
    }
  }

  function startUdpDiscovery() {
    stopUdpDiscovery();
    if (!config || config.visibility === 'off') return;
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      sock.on('error', (err) => {
        log(`udp error: ${err && err.message}`);
      });
      sock.on('message', handleUdpMessage);
      udpSock = sock;
      udpBound = false;
      sock.bind(UDP_PORT, () => {
        if (udpSock !== sock) return;
        udpBound = true;
        try { sock.setBroadcast(true); } catch { /* ignore */ }
        try { sock.setMulticastTTL(2); } catch { /* ignore */ }
        try { sock.setMulticastLoopback(true); } catch { /* ignore */ }
        joinedMcastIps = new Set();
        syncMulticastMemberships();
        try { sock.addMembership(MULTICAST_ADDR); } catch { /* ignore */ }
        sendBeaconOnce();
      });
      try { sock.unref(); } catch { /* ignore */ }
      beaconTimer = setInterval(() => {
        sendBeaconOnce();
        const now = Date.now();
        let pruned = false;
        for (const [id, p] of peers.entries()) {
          if (p.manual) continue;
          if ((now - p.lastSeen) > PEER_EXPIRE_MS) {
            if (p.viaProbe) {
              // Verify over TCP before pruning a hotspot/probe-discovered peer
              void refreshPeerInfo(p).then((alive) => {
                if (!alive && peers.get(id) === p && (Date.now() - p.lastSeen) > PEER_EXPIRE_MS) {
                  peers.delete(id);
                  emitPeersChanged();
                }
              });
            } else {
              peers.delete(id);
              pruned = true;
            }
          }
        }
        if (pruned) emitPeersChanged();
        if (peers.size === 0 && config && config.visibility === 'lan' && (now - lastNeighborProbeAt) >= 20000) {
          void probeLanNeighbors({ force: false });
        }
      }, BEACON_INTERVAL_MS);
      if (beaconTimer && typeof beaconTimer.unref === 'function') beaconTimer.unref();
    } catch (err) {
      log('startUdpDiscovery failed', err);
    }
  }

  function stopUdpDiscovery() {
    if (beaconTimer) { clearInterval(beaconTimer); beaconTimer = null; }
    if (startupProbeTimer) { clearTimeout(startupProbeTimer); startupProbeTimer = null; }
    if (probeAbortCtl) { try { probeAbortCtl.abort(); } catch { /* ignore */ } probeAbortCtl = null; }
    joinedMcastIps = new Set();
    udpBound = false;
    if (udpSock) {
      try { udpSock.close(); } catch { /* ignore */ }
      udpSock = null;
    }
  }

  // ---------------- HTTP Server (Receive Push + Serve Open Repos) ----------------

  function verifyRepoAuth(req, repo) {
    if (config && config.visibility === 'code_only') {
      const hdrCode = String(req.headers['x-sb-pair-code'] || '').trim();
      let qCode = '';
      try { qCode = String(new URL(req.url, 'http://127.0.0.1').searchParams.get('pairCode') || '').trim(); } catch { /* ignore */ }
      if (hdrCode !== pairCode && qCode !== pairCode) return false;
    }
    if (!repo.pin) return true;
    const tok = String(req.headers['x-sb-repo-token'] || '');
    const rec = repoAuthTokens.get(tok);
    if (rec && rec.repoId === repo.id && rec.exp > Date.now()) return true;
    // Also allow ?token= query param for HTML5 <audio src="..."> remote streaming audition!
    try {
      const u = new URL(req.url, 'http://127.0.0.1');
      const qTok = u.searchParams.get('token') || '';
      const qRec = repoAuthTokens.get(qTok);
      if (qRec && qRec.repoId === repo.id && qRec.exp > Date.now()) return true;
    } catch { /* ignore */ }
    return false;
  }

  function formatBatchFolderName(senderName, bundleName) {
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const stamp = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}_${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
    const parts = [stamp, sanitizeSegment(senderName || 'Device', 'Device')];
    if (bundleName) parts.push(sanitizeSegment(bundleName, 'Bundle'));
    return parts.join(' - ');
  }

  function formatBatchCatLabel(senderName, bundleName) {
    const d = new Date();
    const pad = (x) => String(x).padStart(2, '0');
    const stamp = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const who = String(senderName || '设备').slice(0, 24);
    const what = String(bundleName || '').slice(0, 36);
    return what ? `${stamp} · ${who} · ${what}` : `${stamp} · ${who}`;
  }

  async function acceptIncomingOfferInternal(offer, destDir, rememberTrust) {
    if (!offer || offer.status !== 'pending') return { ok: false, error: 'offer-not-pending' };
    const rootDir = path.resolve(String(destDir || config.inboxDir || defaultInboxDir()));
    await fsp.mkdir(rootDir, { recursive: true });
    if (destDir && destDir !== config.inboxDir) {
      config.inboxDir = rootDir;
      saveConfig();
    }
    if (rememberTrust && offer.sender && offer.sender.deviceId) {
      offer.trustToken = trustDevice(offer.sender.deviceId, offer.sender.deviceName, offer.sender.platform);
    }

    const batchFolder = formatBatchFolderName(offer.sender && offer.sender.deviceName, offer.bundleName);
    const batchDir = path.join(rootDir, batchFolder);
    await fsp.mkdir(batchDir, { recursive: true });

    const sessionId = makeId('sess');
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const files = Array.isArray(offer.manifest && offer.manifest.files) ? offer.manifest.files : [];

    // Check existing / partial files for instant skip or resume
    const skipIndices = [];
    const resumeOffsets = {};
    const fileStates = new Map();
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const rel = sanitizeRelPath(f.relPath || f.name || `track_${i}.wav`);
      const finalPath = safeResolveUnder(batchDir, rel);
      const partPath = finalPath + '.sbpart';
      let done = false;
      let offset = 0;
      try {
        const st = await fsp.stat(finalPath);
        if (st.isFile() && st.size === (Number(f.size) || 0) && st.size > 0) {
          done = true;
          skipIndices.push(i);
        }
      } catch { /* not present */ }
      if (!done) {
        try {
          const pst = await fsp.stat(partPath);
          if (pst.isFile() && pst.size > 0 && pst.size < (Number(f.size) || 0)) {
            offset = pst.size;
            resumeOffsets[i] = offset;
          }
        } catch { /* no part */ }
      }
      fileStates.set(i, {
        idx: i,
        relPath: rel,
        finalPath,
        partPath,
        expectedSize: Number(f.size) || 0,
        name: String(f.name || path.basename(finalPath)),
        catPath: Array.isArray(f.catPath) ? f.catPath.map((s) => String(s || '').trim()).filter(Boolean) : [],
        meta: f.meta || {},
        done,
        receivedBytes: done ? (Number(f.size) || 0) : offset,
        partSha256: ''
      });
    }

    const sess = {
      sessionId,
      sessionToken,
      offerId: offer.offerId,
      sender: offer.sender,
      bundleName: offer.bundleName,
      mode: offer.mode,
      preserveSubcats: !!offer.preserveSubcats,
      batchDir,
      batchLabel: formatBatchCatLabel(offer.sender && offer.sender.deviceName, offer.bundleName),
      totalFiles: files.length,
      totalBytes: Number(offer.totalBytes) || 0,
      doneFiles: skipIndices.length,
      doneBytes: skipIndices.reduce((acc, idx) => acc + ((fileStates.get(idx) && fileStates.get(idx).expectedSize) || 0), 0),
      fileStates,
      startedAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
      cancelled: false,
      completed: false
    };
    recvSessions.set(sessionId, sess);

    offer.status = 'accepted';
    offer.sessionId = sessionId;
    offer.sessionToken = sessionToken;
    offer.skipIndices = skipIndices;
    offer.resumeOffsets = resumeOffsets;
    offer.destDir = batchDir;

    emit('lan:transfer-progress', serializeRecvSession(sess));
    return { ok: true, sessionId, batchDir };
  }

  function serializeRecvSession(sess) {
    const elapsedSec = Math.max(0.2, (Date.now() - sess.startedAt) / 1000);
    return {
      jobId: sess.sessionId,
      direction: 'receive',
      peerId: sess.sender && sess.sender.deviceId || '',
      peerName: sess.sender && sess.sender.deviceName || '',
      bundleName: sess.bundleName || '',
      status: sess.cancelled ? 'cancelled' : (sess.completed ? 'done' : 'transferring'),
      doneFiles: sess.doneFiles,
      totalFiles: sess.totalFiles,
      doneBytes: sess.doneBytes,
      totalBytes: sess.totalBytes,
      speedBps: Math.round(sess.doneBytes / elapsedSec),
      destDir: sess.batchDir
    };
  }

  async function handleHttpRequest(req, res) {
    if (!config || config.visibility === 'off') {
      sendJson(res, 503, { ok: false, error: 'lan-drop-disabled' });
      return;
    }

    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = u.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      // 1. Device info & open repos list
      if (method === 'GET' && pathname === '/api/v1/info') {
        sendJson(res, 200, {
          ok: true,
          deviceId: config.deviceId,
          runtimeId: RUNTIME_ID,
          deviceName: config.deviceName,
          platform: process.platform,
          appVer: typeof getAppVersion === 'function' ? getAppVersion() : '3.7.0',
          visibility: config.visibility,
          port: httpPort,
          repos: config.visibility === 'lan' ? getEnabledRepoSummaries() : []
        });
        return;
      }

      // 1b. Bidirectional peer announcement (enables instant mutual discovery when UDP broadcast is blocked by phone hotspot)
      if (method === 'POST' && pathname === '/api/v1/hello') {
        const body = await readJsonBody(req, 512 * 1024);
        const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
        const remotePort = Number(body && body.port) || 0;
        const remoteId = String(body && body.deviceId || '').trim();
        const remoteRid = String(body && body.runtimeId || '').trim();
        if (remoteId && remoteIp && remotePort > 0 && remotePort <= 65535 && remoteRid !== RUNTIME_ID) {
          if (remoteId === config.deviceId) {
            if (!(localIpSet().has(remoteIp) && remotePort === httpPort)) {
              regenerateOwnDeviceId(`hello from ${remoteIp}:${remotePort}`);
            }
          }
          if (remoteId !== config.deviceId) {
            upsertDiscoveredPeer({
              deviceId: remoteId,
              deviceName: String(body.deviceName || remoteIp),
              platform: String(body.platform || ''),
              appVer: String(body.appVer || ''),
              ip: remoteIp,
              port: remotePort,
              repoCount: Array.isArray(body.repos) ? body.repos.length : 0,
              repos: Array.isArray(body.repos) ? body.repos : [],
              viaProbe: true
            });
          }
        }
        sendJson(res, 200, {
          ok: true,
          deviceId: config.deviceId,
          runtimeId: RUNTIME_ID,
          deviceName: config.deviceName,
          platform: process.platform,
          appVer: typeof getAppVersion === 'function' ? getAppVersion() : '3.7.0',
          port: httpPort,
          repos: config.visibility === 'lan' ? getEnabledRepoSummaries() : []
        });
        return;
      }

      // 2. Receive Push Offer (3.7.0 单请求上限 4 MB + 待确认队列上限 10 条)
      if (method === 'POST' && pathname === '/api/v1/offer') {
        const body = await readJsonBody(req, MAX_OFFER_BODY);
        if (!body || !body.manifest || !Array.isArray(body.manifest.files)) {
          sendJson(res, 400, { ok: false, error: 'invalid-manifest' });
          return;
        }
        // In code_only visibility, non-trusted peers must supply the runtime 6-digit pairCode
        const sender = body.sender || {};
        const trusted = isTrusted(sender.deviceId, String(body.trustToken || '').trim());
        if (config.visibility === 'code_only' && !trusted && String(body.pairCode || '').trim() !== pairCode) {
          sendJson(res, 403, { ok: false, error: 'invalid-pair-code' });
          return;
        }

        const nowTs = Date.now();
        let activePending = 0;
        for (const [oid, o] of incomingOffers.entries()) {
          if (o.status === 'pending' && nowTs > o.expiresAt) {
            o.status = 'expired';
            incomingOffers.delete(oid);
          } else if (o.status === 'pending') {
            activePending++;
          }
        }
        if (!trusted && activePending >= MAX_PENDING_OFFERS) {
          sendJson(res, 429, { ok: false, error: 'too-many-pending-offers', maxPending: MAX_PENDING_OFFERS });
          return;
        }

        const files = body.manifest.files;
        const totalBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0);
        const offerId = makeId('off');
        const offer = {
          offerId,
          status: 'pending',
          createdAt: Date.now(),
          expiresAt: Date.now() + OFFER_TTL_MS,
          sender: {
            deviceId: String(sender.deviceId || makeId('peer')),
            deviceName: String(sender.deviceName || req.socket.remoteAddress || 'Unknown').slice(0, 48),
            platform: String(sender.platform || ''),
            appVer: String(sender.appVer || ''),
            ip: String(req.socket.remoteAddress || '').replace(/^::ffff:/, '')
          },
          bundleName: String(body.manifest.bundleName || '').slice(0, 80),
          mode: String(body.manifest.mode || 'files'),
          preserveSubcats: !!body.manifest.preserveSubcats,
          totalFiles: files.length,
          totalBytes,
          previewNames: files.slice(0, 8).map((f) => String(f.name || f.relPath || '')),
          manifest: body.manifest,
          sessionId: '',
          sessionToken: '',
          skipIndices: [],
          resumeOffsets: {},
          destDir: ''
        };
        incomingOffers.set(offerId, offer);

        if (trusted) {
          await acceptIncomingOfferInternal(offer, config.inboxDir, false);
          sendJson(res, 200, {
            ok: true,
            offerId,
            status: 'accepted',
            sessionId: offer.sessionId,
            sessionToken: offer.sessionToken,
            skipIndices: offer.skipIndices,
            resumeOffsets: offer.resumeOffsets
          });
          return;
        }

        // Notify UI to pop up the Receive Confirmation Modal (with customizable destDir!)
        emit('lan:incoming-offer', {
          offerId: offer.offerId,
          sender: offer.sender,
          bundleName: offer.bundleName,
          mode: offer.mode,
          preserveSubcats: offer.preserveSubcats,
          totalFiles: offer.totalFiles,
          totalBytes: offer.totalBytes,
          previewNames: offer.previewNames,
          defaultDestDir: config.inboxDir || defaultInboxDir()
        });

        sendJson(res, 202, { ok: true, offerId, status: 'pending' });
        return;
      }

      // 3. Poll offer decision status
      const mOfferStatus = /^\/api\/v1\/offer\/([^/]+)\/status$/.exec(pathname);
      if (method === 'GET' && mOfferStatus) {
        const offer = incomingOffers.get(mOfferStatus[1]);
        if (!offer) { sendJson(res, 404, { ok: false, error: 'offer-not-found' }); return; }
        if (offer.status === 'pending' && Date.now() > offer.expiresAt) {
          offer.status = 'expired';
        }
        sendJson(res, 200, {
          ok: true,
          offerId: offer.offerId,
          status: offer.status,
          ...(offer.status === 'accepted' ? {
            sessionId: offer.sessionId,
            sessionToken: offer.sessionToken,
            skipIndices: offer.skipIndices,
            resumeOffsets: offer.resumeOffsets,
            ...(offer.trustToken ? { trustToken: offer.trustToken } : {})
          } : {})
        });
        return;
      }

      // 4. Upload single file stream into .sbpart (supports resume offset)
      const mUpload = /^\/api\/v1\/upload\/([^/]+)\/(\d+)$/.exec(pathname);
      if ((method === 'PUT' || method === 'POST') && mUpload) {
        const sess = recvSessions.get(mUpload[1]);
        const idx = parseInt(mUpload[2], 10);
        if (!sess || sess.cancelled) { sendJson(res, 404, { ok: false, error: 'session-not-found' }); return; }
        if (String(req.headers['x-sb-token'] || '') !== sess.sessionToken) {
          sendJson(res, 403, { ok: false, error: 'invalid-token' });
          return;
        }
        const st = sess.fileStates.get(idx);
        if (!st) { sendJson(res, 404, { ok: false, error: 'file-index-not-found' }); return; }
        if (st.uploading) { sendJson(res, 409, { ok: false, error: 'upload-in-progress' }); return; }
        st.uploading = true;

        try {
          await fsp.mkdir(path.dirname(st.finalPath), { recursive: true });
          const offset = Math.max(0, parseInt(String(req.headers['x-sb-offset'] || '0'), 10) || 0);
          if (st.expectedSize > 0 && offset > st.expectedSize) {
            sendJson(res, 413, { ok: false, error: 'offset-exceeds-expected-size' });
            return;
          }
          if (offset > 0) {
            try {
              const curSt = await fsp.stat(st.partPath);
              if (curSt.size !== offset) {
                sendJson(res, 409, { ok: false, error: 'offset-mismatch', actualOffset: curSt.size });
                return;
              }
            } catch {
              sendJson(res, 409, { ok: false, error: 'part-missing', actualOffset: 0 });
              return;
            }
          }

          const hash = crypto.createHash('sha256');
          // If resuming from offset > 0, seed hash with existing prefix bytes so full-file SHA-256 still matches!
          if (offset > 0) {
            await new Promise((resolve, reject) => {
              const rs = fs.createReadStream(st.partPath, { start: 0, end: offset - 1 });
              rs.on('data', (chunk) => hash.update(chunk));
              rs.on('end', resolve);
              rs.on('error', reject);
            });
          }

          // 3.7.0 修复分块上传重试未同步/清零 st.receivedBytes 导致的进度漂移
          if (offset === 0 || offset < st.receivedBytes) {
            sess.doneBytes = Math.max(0, sess.doneBytes - Math.max(0, st.receivedBytes - offset));
            st.receivedBytes = offset;
            st.partSha256 = '';
          }

          let written = offset;
          let lastEmit = 0;
          const maxBytes = st.expectedSize > 0 ? st.expectedSize : (4 * 1024 * 1024 * 1024);
          const ws = fs.createWriteStream(st.partPath, offset > 0 ? { flags: 'r+', start: offset } : { flags: 'w' });
          let streamErr = null;

          try {
            await new Promise((resolve, reject) => {
              const fail = (err) => {
                if (streamErr) return;
                streamErr = err;
                try { ws.destroy(); } catch { /* ignore */ }
                reject(err);
              };
              ws.on('error', fail);
              req.on('error', fail);
              req.on('aborted', () => fail(new Error('client-aborted')));
              req.on('close', () => { if (!req.complete && !streamErr) fail(new Error('client-closed')); });
              req.on('data', (chunk) => {
                if (sess.cancelled) { fail(new Error('session-cancelled')); return; }
                if (written + chunk.length > maxBytes) {
                  const e = new Error('payload-exceeds-expected-size');
                  e.httpStatus = 413;
                  fail(e);
                  return;
                }
                hash.update(chunk);
                written += chunk.length;
                const prevBytes = st.receivedBytes;
                st.receivedBytes = written;
                sess.doneBytes += Math.max(0, written - prevBytes);
                if (!ws.write(chunk)) {
                  req.pause();
                  ws.once('drain', () => { try { req.resume(); } catch { /* ignore */ } });
                }
                const now = Date.now();
                if (now - lastEmit >= 180) {
                  lastEmit = now;
                  emit('lan:transfer-progress', serializeRecvSession(sess));
                }
              });
              req.on('end', () => {
                if (!streamErr) ws.end();
              });
              ws.on('finish', () => {
                if (!streamErr) resolve();
              });
            });
          } catch (uploadErr) {
            let diskSize = 0;
            try { diskSize = (await fsp.stat(st.partPath)).size; } catch { diskSize = 0; }
            const delta = st.receivedBytes - diskSize;
            if (delta > 0) sess.doneBytes = Math.max(0, sess.doneBytes - delta);
            st.receivedBytes = diskSize;
            st.partSha256 = '';
            throw uploadErr;
          }

          st.partSha256 = hash.digest('hex').toUpperCase();
          sendJson(res, 200, { ok: true, idx, bytes: written, sha256: st.partSha256 });
        } finally {
          st.uploading = false;
        }
        return;
      }

      // 5. Commit uploaded file after cryptographic SHA-256 verification (atomic rename .sbpart -> final)
      const mCommit = /^\/api\/v1\/commit\/([^/]+)\/(\d+)$/.exec(pathname);
      if (method === 'POST' && mCommit) {
        const sess = recvSessions.get(mCommit[1]);
        const idx = parseInt(mCommit[2], 10);
        if (!sess || sess.cancelled) { sendJson(res, 404, { ok: false, error: 'session-not-found' }); return; }
        if (String(req.headers['x-sb-token'] || '') !== sess.sessionToken) {
          sendJson(res, 403, { ok: false, error: 'invalid-token' });
          return;
        }
        const st = sess.fileStates.get(idx);
        if (!st) { sendJson(res, 404, { ok: false, error: 'file-index-not-found' }); return; }
        if (st.uploading) { sendJson(res, 409, { ok: false, error: 'upload-in-progress' }); return; }
        const body = await readJsonBody(req, 64 * 1024);
        const wantSha = String(body.sha256 || '').trim().toUpperCase();
        if (!st.done) {
          if (!st.partSha256) {
            sendJson(res, 400, { ok: false, error: 'file-not-uploaded' });
            return;
          }
          if (!wantSha || wantSha !== st.partSha256) {
            try { await fsp.unlink(st.partPath); } catch { /* ignore */ }
            sess.doneBytes = Math.max(0, sess.doneBytes - st.receivedBytes);
            st.receivedBytes = 0;
            st.partSha256 = '';
            sendJson(res, 422, { ok: false, error: wantSha ? 'sha256-mismatch' : 'sha256-required' });
            return;
          }
          await fsp.rename(st.partPath, st.finalPath);
          st.done = true;
          sess.doneFiles++;
        }
        emit('lan:transfer-progress', serializeRecvSession(sess));
        sendJson(res, 200, { ok: true, idx, finalPath: st.finalPath });
        return;
      }

      // 6. Complete receive session & trigger auto-ingest into 「接收文件」 batch subcategory
      const mComplete = /^\/api\/v1\/complete\/([^/]+)$/.exec(pathname);
      if (method === 'POST' && mComplete) {
        const sess = recvSessions.get(mComplete[1]);
        if (!sess) { sendJson(res, 404, { ok: false, error: 'session-not-found' }); return; }
        if (String(req.headers['x-sb-token'] || '') !== sess.sessionToken) {
          sendJson(res, 403, { ok: false, error: 'invalid-token' });
          return;
        }
        sess.completed = true;
        const savedFiles = [];
        for (const st of sess.fileStates.values()) {
          if (!st.done) continue;
          savedFiles.push({
            path: st.finalPath,
            name: st.name,
            size: st.expectedSize,
            catPath: st.catPath,
            meta: st.meta
          });
        }
        const summary = {
          sessionId: sess.sessionId,
          direction: 'receive',
          sender: sess.sender,
          bundleName: sess.bundleName,
          mode: sess.mode,
          preserveSubcats: sess.preserveSubcats,
          batchLabel: sess.batchLabel,
          destDir: sess.batchDir,
          fileCount: savedFiles.length,
          totalBytes: sess.doneBytes,
          files: savedFiles
        };
        emit('lan:transfer-progress', serializeRecvSession(sess));
        emit('lan:receive-complete', summary);
        appendHistory({
          direction: 'receive',
          peerName: sess.sender && sess.sender.deviceName || '',
          bundleName: sess.bundleName || sess.batchLabel,
          fileCount: savedFiles.length,
          totalBytes: sess.doneBytes,
          destDir: sess.batchDir,
          status: 'done'
        });
        sendJson(res, 200, { ok: true, fileCount: savedFiles.length });
        return;
      }

      // 7. Cancel receive session & clean .sbpart remnants
      const mCancel = /^\/api\/v1\/cancel\/([^/]+)$/.exec(pathname);
      if (method === 'POST' && mCancel) {
        const sess = recvSessions.get(mCancel[1]);
        if (sess && String(req.headers['x-sb-token'] || '') === sess.sessionToken) {
          await cancelRecvSessionInternal(sess);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      // ---------------- Open Shared Repository Read-Only Endpoints ----------------

      // 8. Authenticate PIN for locked open repo (3.7.0 连续失败 5 次锁定 60 秒防爆破)
      const mRepoAuth = /^\/api\/v1\/repos\/([^/]+)\/auth$/.exec(pathname);
      if (method === 'POST' && mRepoAuth) {
        const repoId = decodeURIComponent(mRepoAuth[1]);
        const repo = config.openRepos.find((r) => r.id === repoId && r.enabled);
        if (!repo) { sendJson(res, 404, { ok: false, error: 'repo-not-found' }); return; }
        const remoteIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '') || 'unknown';
        const attemptKey = `${remoteIp}::${repo.id}`;
        const nowTs = Date.now();
        const rec = pinAuthAttempts.get(attemptKey);
        if (rec && rec.lockedUntil > nowTs) {
          const retryAfterSec = Math.max(1, Math.ceil((rec.lockedUntil - nowTs) / 1000));
          sendJson(res, 429, { ok: false, error: 'pin-rate-limited', retryAfterSec });
          return;
        }
        const body = await readJsonBody(req, 16 * 1024);
        if (repo.pin && String(body.pin || '').trim() !== repo.pin) {
          const fails = (rec ? rec.fails : 0) + 1;
          if (fails >= PIN_MAX_FAILS) {
            pinAuthAttempts.set(attemptKey, { fails: 0, lockedUntil: nowTs + PIN_LOCK_MS });
            sendJson(res, 429, { ok: false, error: 'pin-rate-limited', retryAfterSec: Math.ceil(PIN_LOCK_MS / 1000) });
          } else {
            pinAuthAttempts.set(attemptKey, { fails, lockedUntil: 0 });
            sendJson(res, 403, { ok: false, error: 'invalid-pin', remainingAttempts: PIN_MAX_FAILS - fails });
          }
          return;
        }
        pinAuthAttempts.delete(attemptKey);
        const token = crypto.randomBytes(20).toString('hex');
        repoAuthTokens.set(token, { repoId: repo.id, exp: Date.now() + SESSION_TTL_MS });
        sendJson(res, 200, { ok: true, token });
        return;
      }

      // 9. Browse / search / paginate an open shared repo
      const mRepoBrowse = /^\/api\/v1\/repos\/([^/]+)\/browse$/.exec(pathname);
      if (method === 'GET' && mRepoBrowse) {
        const repoId = decodeURIComponent(mRepoBrowse[1]);
        const repo = config.openRepos.find((r) => r.id === repoId && r.enabled);
        if (!repo) { sendJson(res, 404, { ok: false, error: 'repo-not-found' }); return; }
        if (!verifyRepoAuth(req, repo)) {
          sendJson(res, 401, { ok: false, error: 'pin-required', locked: true });
          return;
        }
        const snap = getRepoSnapshot(repo.id);
        if (!snap) { sendJson(res, 404, { ok: false, error: 'repo-not-found' }); return; }

        const q = String(u.searchParams.get('q') || '').trim().toLowerCase();
        const catFilter = String(u.searchParams.get('catPath') || '').trim();
        const minRatingQ = Math.max(0, Math.min(5, parseInt(u.searchParams.get('minRating') || '0', 10) || 0));
        const offset = Math.max(0, parseInt(u.searchParams.get('offset') || '0', 10) || 0);
        const limit = Math.max(1, Math.min(500, parseInt(u.searchParams.get('limit') || '200', 10) || 200));

        let filtered = snap.items;
        if (catFilter) {
          filtered = filtered.filter((it) => it.catStr === catFilter || it.catStr.startsWith(catFilter + '/'));
        }
        if (minRatingQ > 0) {
          filtered = filtered.filter((it) => (Number(it.rating) || 0) >= minRatingQ);
        }
        if (q) {
          const terms = q.split(/\s+/).filter(Boolean);
          filtered = filtered.filter((it) => {
            const hay = `${it.name} ${it.catStr} ${it.notes} ${it.ucsCatId} ${it.ucsCat} ${(it.tags || []).join(' ')}`.toLowerCase();
            return terms.every((t) => hay.includes(t));
          });
        }

        const pageSlice = filtered.slice(offset, offset + limit);
        await hydrateRepoItems(pageSlice, snap, { maxInspect: 36, budgetMs: 850 });

        const page = pageSlice.map((it) => ({
          token: it.token,
          name: it.name,
          size: it.size,
          ext: it.ext,
          duration: it.duration,
          sr: it.sr,
          ch: it.ch,
          bits: it.bits,
          catPath: it.catPath,
          catStr: it.catStr,
          rating: it.rating,
          notes: it.notes,
          ucsCatId: it.ucsCatId,
          ucsCat: it.ucsCat,
          baked: !!it.baked
        }));

        sendJson(res, 200, {
          ok: true,
          repoId: snap.repoId,
          repoName: snap.name,
          deviceId: config.deviceId,
          deviceName: config.deviceName,
          totalAll: snap.count,
          totalBytesAll: snap.totalBytes,
          ratedCount: snap.ratedCount || 0,
          total: filtered.length,
          offset,
          limit,
          categories: snap.categories,
          items: page
        });
        return;
      }

      // 9b. Compact waveform peaks & hydrated metadata for instant remote audition UI
      const mRepoPeaks = /^\/api\/v1\/repos\/([^/]+)\/peaks\/([a-f0-9]+)$/i.exec(pathname);
      if (method === 'GET' && mRepoPeaks) {
        const repoId = decodeURIComponent(mRepoPeaks[1]);
        const fileToken = mRepoPeaks[2];
        const repo = config.openRepos.find((r) => r.id === repoId && r.enabled);
        if (!repo) { sendJson(res, 404, { ok: false, error: 'repo-not-found' }); return; }
        if (!verifyRepoAuth(req, repo)) {
          sendJson(res, 401, { ok: false, error: 'pin-required' });
          return;
        }
        const snap = getRepoSnapshot(repo.id);
        const item = snap && snap.byToken.get(fileToken);
        if (!item) { sendJson(res, 404, { ok: false, error: 'file-not-in-repo' }); return; }
        const pk = await computeRemotePeaksForItem(item, snap);
        sendJson(res, pk.ok ? 200 : 404, pk);
        return;
      }

      // 10. Stream or download a whitelisted file from an open shared repo (supports HTTP Range for live remote audition!)
      const mRepoFile = /^\/api\/v1\/repos\/([^/]+)\/file\/([a-f0-9]+)$/i.exec(pathname);
      if ((method === 'GET' || method === 'HEAD') && mRepoFile) {
        const repoId = decodeURIComponent(mRepoFile[1]);
        const fileToken = mRepoFile[2];
        const repo = config.openRepos.find((r) => r.id === repoId && r.enabled);
        if (!repo) { sendJson(res, 404, { ok: false, error: 'repo-not-found' }); return; }
        if (!verifyRepoAuth(req, repo)) {
          sendJson(res, 401, { ok: false, error: 'pin-required' });
          return;
        }
        const snap = getRepoSnapshot(repo.id);
        const item = snap && snap.byToken.get(fileToken);
        if (!item) { sendJson(res, 404, { ok: false, error: 'file-not-in-repo' }); return; }

        let st;
        try { st = await fsp.stat(item.absPath); } catch {
          sendJson(res, 404, { ok: false, error: 'file-missing-on-host' });
          return;
        }
        if (!st.isFile()) { sendJson(res, 404, { ok: false, error: 'not-a-file' }); return; }

        const totalSize = st.size;
        const ext = path.extname(item.absPath).toLowerCase();
        const mime = AUDIO_MIME[ext] || 'application/octet-stream';
        const rangeHdr = String(req.headers.range || '');

        if (rangeHdr) {
          const mRange = /^bytes=(\d*)-(\d*)$/i.exec(rangeHdr.trim());
          if (!mRange) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
          let start = mRange[1] === '' ? Math.max(0, totalSize - (parseInt(mRange[2], 10) || 0)) : parseInt(mRange[1], 10);
          let end = mRange[2] === '' ? (totalSize - 1) : parseInt(mRange[2], 10);
          if (isNaN(start) || isNaN(end) || start > end || start >= totalSize) {
            res.writeHead(416, { 'Content-Range': `bytes */${totalSize}` });
            res.end();
            return;
          }
          end = Math.min(end, totalSize - 1);
          res.writeHead(206, {
            'Content-Type': mime,
            'Accept-Ranges': 'bytes',
            'Content-Range': `bytes ${start}-${end}/${totalSize}`,
            'Content-Length': String(end - start + 1),
            'Cache-Control': 'no-store'
          });
          if (method === 'HEAD') { res.end(); return; }
          try { if (res.socket) res.socket.setNoDelay(true); } catch { /* ignore */ }
          const rs = fs.createReadStream(item.absPath, { start, end, highWaterMark: 512 * 1024 });
          rs.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
          res.on('close', () => { try { rs.destroy(); } catch { /* ignore */ } });
          rs.pipe(res);
          return;
        }

        res.writeHead(200, {
          'Content-Type': mime,
          'Accept-Ranges': 'bytes',
          'Content-Length': String(totalSize),
          'Cache-Control': 'no-store'
        });
        if (method === 'HEAD') { res.end(); return; }
        try { if (res.socket) res.socket.setNoDelay(true); } catch { /* ignore */ }
        const rs = fs.createReadStream(item.absPath, { highWaterMark: 512 * 1024 });
        rs.on('error', () => { try { res.destroy(); } catch { /* ignore */ } });
        res.on('close', () => { try { rs.destroy(); } catch { /* ignore */ } });
        rs.pipe(res);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'not-found' });
    } catch (err) {
      log(`HTTP ${method} ${pathname} error`, err);
      const status = (err && Number(err.httpStatus)) || (String(err?.message || '') === 'body-too-large' ? 413 : 500);
      sendJson(res, status, { ok: false, error: String(err && err.message || err) });
    }
  }

  async function cancelRecvSessionInternal(sess) {
    if (!sess || sess.cancelled) return;
    sess.cancelled = true;
    for (const st of sess.fileStates.values()) {
      if (!st.done && st.partPath) {
        try { await fsp.unlink(st.partPath); } catch { /* ignore */ }
      }
    }
    emit('lan:transfer-progress', serializeRecvSession(sess));
  }

  function startHttpServer() {
    return new Promise((resolve, reject) => {
      if (httpServer) { resolve(httpPort); return; }
      const portsToTry = FIXED_HTTP_PORT > 0 ? [FIXED_HTTP_PORT] : HTTP_PORT_CANDIDATES;
      let idx = 0;

      const tryNext = () => {
        const portAttempt = portsToTry[idx++];
        const srv = http.createServer((req, res) => {
          void handleHttpRequest(req, res);
        });
        srv.keepAliveTimeout = 65000;
        srv.headersTimeout = 70000;

        const onListenError = (err) => {
          if (idx < portsToTry.length && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
            try { srv.close(); } catch { /* ignore */ }
            tryNext();
            return;
          }
          log('httpServer listen error', err);
          reject(err);
        };

        srv.once('error', onListenError);
        srv.listen(portAttempt, '0.0.0.0', () => {
          srv.removeListener('error', onListenError);
          srv.on('error', (err) => log('httpServer error', err));
          const addr = srv.address();
          httpPort = (addr && typeof addr === 'object') ? addr.port : 0;
          httpServer = srv;
          resolve(httpPort);
        });
      };

      tryNext();
    });
  }

  function stopHttpServer() {
    if (httpServer) {
      const srv = httpServer;
      httpServer = null;
      httpPort = 0;
      try { if (typeof srv.closeIdleConnections === 'function') srv.closeIdleConnections(); } catch { /* ignore */ }
      try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch { /* ignore */ }
      try { srv.close(); } catch { /* ignore */ }
    }
  }

  // ---------------- Lifecycle ----------------

  async function start() {
    loadConfig();
    if (config.visibility === 'off') {
      running = false;
      stopUdpDiscovery();
      stopHttpServer();
      return getStatus();
    }
    await startHttpServer();
    running = true;
    startUdpDiscovery();
    if (config.visibility === 'lan') {
      startupProbeTimer = setTimeout(() => {
        startupProbeTimer = null;
        if (running && peers.size === 0) void probeLanNeighbors({ force: true });
      }, 1500);
      if (startupProbeTimer && typeof startupProbeTimer.unref === 'function') startupProbeTimer.unref();
    }
    if (!cleanupTimer) {
      cleanupTimer = setInterval(() => {
        const now = Date.now();
        for (const [id, off] of incomingOffers.entries()) {
          if (now > off.expiresAt + 60000) incomingOffers.delete(id);
        }
        for (const [id, s] of recvSessions.entries()) {
          if (now > s.expiresAt) recvSessions.delete(id);
        }
        for (const [tok, r] of repoAuthTokens.entries()) {
          if (now > r.exp) repoAuthTokens.delete(tok);
        }
      }, 60000);
      if (cleanupTimer && typeof cleanupTimer.unref === 'function') cleanupTimer.unref();
    }
    emit('lan:status-changed', getStatus());
    return getStatus();
  }

  function stop() {
    running = false;
    stopUdpDiscovery();
    stopHttpServer();
    if (cleanupTimer) { clearInterval(cleanupTimer); cleanupTimer = null; }
    for (const job of activeJobs.values()) {
      try { job.abortCtl && job.abortCtl.abort(); } catch { /* ignore */ }
    }
    try { keepAliveAgent.destroy(); } catch { /* ignore */ }
    try { streamAgent.destroy(); } catch { /* ignore */ }
  }

  // ---------------- Public API for IPC ----------------

  function getStatus() {
    if (!config) loadConfig();
    const ifaces = getLanInterfaces();
    const primaryIp = (ifaces.find((x) => !x.isVirtual && x.isPrivate) || ifaces[0] || {}).address || '127.0.0.1';
    return {
      running,
      deviceId: config.deviceId,
      deviceName: config.deviceName,
      platform: process.platform,
      visibility: config.visibility,
      httpPort,
      udpPort: UDP_PORT,
      pairCode,
      primaryIp,
      addresses: ifaces.map((x) => ({ name: x.name, address: x.address, isVirtual: x.isVirtual })),
      inboxDir: config.inboxDir || defaultInboxDir(),
      trustedDevices: config.trustedDevices,
      openRepos: config.openRepos.map((r) => {
        const st = computeRepoQuickStats(r);
        return { ...r, count: st.count, totalBytes: st.totalBytes };
      }),
      peerCount: peers.size,
      remoteRepoCount: listRemoteOpenRepos().length,
      pendingOffers: [...incomingOffers.values()].filter((o) => o.status === 'pending' && Date.now() <= o.expiresAt).length,
      history: config.history
    };
  }

  async function updateSettings(patch = {}) {
    if (!config) loadConfig();
    let needRestart = false;
    if (typeof patch.deviceName === 'string' && patch.deviceName.trim()) {
      const nextName = patch.deviceName.trim().slice(0, 48);
      config.deviceName = nextName;
      config.deviceNameCustom = nextName !== String(os.hostname() || 'SoundBin-PC').slice(0, 40);
    }
    if (typeof patch.visibility === 'string' && ['lan', 'code_only', 'off'].includes(patch.visibility)) {
      if (config.visibility !== patch.visibility) needRestart = true;
      config.visibility = patch.visibility;
    }
    if (typeof patch.inboxDir === 'string' && patch.inboxDir.trim()) {
      config.inboxDir = path.resolve(patch.inboxDir.trim());
    }
    if (patch.refreshPairCode) {
      pairCode = makePairCode();
    }
    saveConfig();
    if (needRestart) {
      stopUdpDiscovery();
      if (config.visibility === 'off') {
        running = false;
        stopHttpServer();
      } else {
        await startHttpServer();
        running = true;
        startUdpDiscovery();
      }
    } else if (running && config.visibility === 'lan') {
      sendBeaconOnce();
    }
    const st = getStatus();
    emit('lan:status-changed', st);
    return st;
  }

  function listPeers() {
    const out = [];
    for (const p of peers.values()) {
      out.push({
        ...p,
        trusted: isPeerLocallyTrusted(p.deviceId)
      });
    }
    out.sort((a, b) => a.deviceName.localeCompare(b.deviceName, 'zh-Hans-CN'));
    return out;
  }

  function listRemoteOpenRepos() {
    const out = [];
    for (const p of peers.values()) {
      for (const r of (p.repos || [])) {
        out.push({
          key: `${p.deviceId}::${r.id}`,
          deviceId: p.deviceId,
          deviceName: p.deviceName,
          platform: p.platform,
          ip: p.ip,
          port: p.port,
          repoId: r.id,
          repoName: r.name,
          displayName: `${p.deviceName} · ${r.name}`,
          locked: !!r.locked,
          count: Number(r.count) || 0,
          totalBytes: Number(r.totalBytes) || 0
        });
      }
    }
    out.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-Hans-CN'));
    return out;
  }

  async function scanPeersNow() {
    sendBeaconOnce();
    // Refresh all manual/probed peers and also run active TCP neighbor probe (rescues phone hotspots blocking UDP!)
    const jobs = [probeLanNeighbors({ force: true })];
    for (const p of peers.values()) {
      if (p.manual || p.viaProbe) jobs.push(refreshPeerInfo(p));
    }
    await Promise.allSettled(jobs);
    return { ok: true, peers: listPeers(), openRepos: listRemoteOpenRepos() };
  }

  async function probeManualPeer(addressStr, codeStr = '') {
    const raw = String(addressStr || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
    let ip = '';
    let port = DEFAULT_HTTP_PORT;
    const mWithPort = /^([^:]+):(\d+)$/.exec(raw);
    if (mWithPort) {
      ip = mWithPort[1].trim();
      port = parseInt(mWithPort[2], 10);
    } else if (/^[\d.a-zA-Z-]+$/.test(raw) && raw.includes('.')) {
      ip = raw;
      port = DEFAULT_HTTP_PORT;
    } else {
      return { ok: false, error: `请输入正确格式：IP 或 IP:端口（例如 192.168.1.25 或 192.168.1.25:${DEFAULT_HTTP_PORT}）` };
    }
    if (!port || port < 1 || port > 65535) return { ok: false, error: '端口范围无效' };

    try {
      const r = await httpJsonRequest(`http://${ip}:${port}/api/v1/info`, { timeoutMs: 5000, agent: keepAliveAgent });
      if (r.status !== 200 || !r.data || !r.data.deviceId) {
        return { ok: false, error: `连接失败（HTTP ${r.status}）` };
      }
      const isSelfProc = (r.data.runtimeId && r.data.runtimeId === RUNTIME_ID)
        || (r.data.deviceId === config.deviceId && localIpSet().has(ip) && port === httpPort);
      if (isSelfProc) {
        return { ok: false, error: '这是当前本机地址，请输入另一台设备的 IP 或 IP:端口' };
      }
      if (r.data.deviceId === config.deviceId) {
        regenerateOwnDeviceId(`manual probe collision with ${ip}:${port}`);
      }
      const peer = upsertDiscoveredPeer({
        deviceId: String(r.data.deviceId),
        deviceName: String(r.data.deviceName || ip).slice(0, 48),
        platform: String(r.data.platform || ''),
        appVer: String(r.data.appVer || ''),
        ip,
        port,
        repoCount: Array.isArray(r.data.repos) ? r.data.repos.length : 0,
        repos: Array.isArray(r.data.repos) ? r.data.repos : [],
        manual: true,
        pairCode: String(codeStr || '').trim()
      });
      if (peer) void announceSelfToPeer(peer);
      return { ok: true, peer };
    } catch (err) {
      return { ok: false, error: `无法连接到 ${ip}:${port}（${err && err.message || '超时/被防火墙拦截'}）` };
    }
  }

  // ---------------- Open Shared Repository CRUD ----------------

  function saveOpenRepo(repoInput = {}) {
    if (!config) loadConfig();
    let rawName = String(repoInput.name || '').trim().slice(0, 60);
    if (!rawName) {
      // 未填写名称时自动生成简洁默认名称（避免保存失败）
      let seq = config.openRepos.length + 1;
      const used = new Set(config.openRepos.map((r) => String(r.name || '').toLowerCase()));
      while (used.has(`共享仓库 ${seq}`.toLowerCase())) seq++;
      rawName = `共享仓库 ${seq}`;
    }
    const norm = normalizeOpenRepo({
      ...repoInput,
      name: rawName,
      id: repoInput.id || makeId('repo'),
      updatedAt: Date.now()
    });
    if (!norm) return { ok: false, error: '创建仓库失败' };
    const idx = config.openRepos.findIndex((r) => r.id === norm.id);
    if (idx >= 0) {
      const prev = config.openRepos[idx];
      norm.createdAt = prev.createdAt || norm.createdAt;
      if (!Array.isArray(repoInput.excludedPaths) && Array.isArray(prev.excludedPaths)) {
        norm.excludedPaths = [...prev.excludedPaths];
      }
      if (norm.excludedPaths.length && norm.itemPaths.length) {
        const readded = new Set(norm.itemPaths.map((p) => p.toLowerCase()));
        norm.excludedPaths = norm.excludedPaths.filter((p) => !readded.has(p.toLowerCase()));
      }
      config.openRepos[idx] = norm;
    } else {
      config.openRepos.push(norm);
    }
    invalidateRepoCache(norm.id);
    saveConfig();
    sendBeaconOnce();
    emit('lan:status-changed', getStatus());
    return { ok: true, repo: norm, status: getStatus() };
  }

  function addTargetsToOpenRepo(repoId, { categoryIds = [], itemPaths = [], createGroup = false, groupName = '', bakedPaths = null } = {}) {
    if (!config) loadConfig();
    const repo = config.openRepos.find((r) => r.id === repoId);
    if (!repo) return { ok: false, error: '未找到目标共享仓库' };
    const cleanBaked = normalizeBakedMap(bakedPaths);
    const cSet = new Set(repo.categoryIds || []);
    for (const c of categoryIds) if (c) cSet.add(String(c));
    repo.categoryIds = [...cSet];

    const cleanItems = [...new Set((itemPaths || []).map((p) => String(p || '').trim()).filter(Boolean))];
    if (cleanItems.length && Array.isArray(repo.excludedPaths) && repo.excludedPaths.length) {
      const readded = new Set(cleanItems.map((p) => p.toLowerCase()));
      repo.excludedPaths = repo.excludedPaths.filter((p) => !readded.has(String(p || '').toLowerCase()));
    }
    if (createGroup && cleanItems.length) {
      if (!Array.isArray(repo.virtualGroups)) repo.virtualGroups = [];
      let baseName = String(groupName || '').trim().slice(0, 60) || formatDefaultGroupName();
      const usedNames = new Set(repo.virtualGroups.map((g) => String(g.name || '').toLowerCase()));
      let finalName = baseName;
      let seq = 2;
      while (usedNames.has(finalName.toLowerCase())) { finalName = `${baseName} (${seq++})`; }
      repo.virtualGroups.push({
        id: makeId('grp'),
        name: finalName,
        itemPaths: cleanItems,
        bakedPaths: cleanBaked,
        createdAt: Date.now()
      });
    } else if (cleanItems.length) {
      const pSet = new Set(repo.itemPaths || []);
      for (const p of cleanItems) pSet.add(p);
      repo.itemPaths = [...pSet];
      repo.bakedPaths = { ...(repo.bakedPaths || {}), ...cleanBaked };
    } else if (Object.keys(cleanBaked).length) {
      repo.bakedPaths = { ...(repo.bakedPaths || {}), ...cleanBaked };
    }

    repo.updatedAt = Date.now();
    invalidateRepoCache(repo.id);
    saveConfig();
    sendBeaconOnce();
    emit('lan:status-changed', getStatus());
    return { ok: true, repo, status: getStatus() };
  }

  async function browseLocalRepo({ repoId, q = '', catPath = '', offset = 0, limit = 200 } = {}) {
    if (!config) loadConfig();
    const repo = config.openRepos.find((r) => r.id === repoId);
    if (!repo) return { ok: false, error: '未找到目标共享仓库' };
    const snap = getRepoSnapshot(repoId, false, { allowPaused: true });
    if (!snap) return { ok: false, error: '无法读取仓库快照' };

    const qLo = String(q || '').trim().toLowerCase();
    const cp = String(catPath || '').trim();
    const off = Math.max(0, parseInt(String(offset || '0'), 10) || 0);
    const lim = Math.max(1, Math.min(500, parseInt(String(limit || '200'), 10) || 200));

    let filtered = snap.items;
    if (cp) {
      filtered = filtered.filter((it) => it.catStr === cp || it.catStr.startsWith(cp + '/'));
    }
    if (qLo) {
      filtered = filtered.filter((it) =>
        it.name.toLowerCase().includes(qLo)
        || it.catStr.toLowerCase().includes(qLo)
        || (it.notes && it.notes.toLowerCase().includes(qLo))
        || (it.ucsCat && it.ucsCat.toLowerCase().includes(qLo))
      );
    }

    const pageSlice = filtered.slice(off, off + lim);
    await hydrateRepoItems(pageSlice, snap, { maxInspect: 36, budgetMs: 700 });

    const page = pageSlice.map((it) => ({
      token: it.token,
      absPath: it.absPath,
      origPath: it.origPath,
      sourceType: it.sourceType || 'item',
      groupId: it.groupId || '',
      name: it.name,
      size: it.size,
      ext: it.ext,
      duration: it.duration,
      sr: it.sr,
      ch: it.ch,
      bits: it.bits,
      catPath: it.catPath,
      catStr: it.catStr,
      rating: it.rating,
      baked: !!it.baked
    }));

    return {
      ok: true,
      repo: {
        ...repo,
        count: snap.count,
        totalBytes: snap.totalBytes,
        excludedCount: (repo.excludedPaths || []).length
      },
      totalAll: snap.count,
      totalBytes: snap.totalBytes,
      total: filtered.length,
      offset: off,
      limit: lim,
      categories: snap.categories,
      items: page
    };
  }

  function removeItemsFromOpenRepo(repoId, { paths = [], categoryIds = [], groupIds = [], clearExcluded = false } = {}) {
    if (!config) loadConfig();
    const repo = config.openRepos.find((r) => r.id === repoId);
    if (!repo) return { ok: false, error: '未找到目标共享仓库' };

    let removedCount = 0;

    if (clearExcluded) {
      removedCount += (repo.excludedPaths || []).length;
      repo.excludedPaths = [];
    }

    if (Array.isArray(categoryIds) && categoryIds.length) {
      const rmCats = new Set(categoryIds.map((x) => String(x || '')));
      const before = (repo.categoryIds || []).length;
      repo.categoryIds = (repo.categoryIds || []).filter((id) => !rmCats.has(id));
      removedCount += Math.max(0, before - repo.categoryIds.length);
    }

    if (Array.isArray(groupIds) && groupIds.length) {
      const rmGrps = new Set(groupIds.map((x) => String(x || '')));
      const before = (repo.virtualGroups || []).length;
      repo.virtualGroups = (repo.virtualGroups || []).filter((g) => !rmGrps.has(g.id));
      removedCount += Math.max(0, before - repo.virtualGroups.length);
    }

    const cleanPaths = [...new Set((Array.isArray(paths) ? paths : []).map((p) => String(p || '').trim()).filter(Boolean))];
    if (cleanPaths.length) {
      const rmSetLo = new Set(cleanPaths.map((p) => p.toLowerCase()));
      repo.itemPaths = (repo.itemPaths || []).filter((p) => !rmSetLo.has(String(p || '').toLowerCase()));
      if (repo.bakedPaths && typeof repo.bakedPaths === 'object') {
        for (const k of Object.keys(repo.bakedPaths)) {
          if (rmSetLo.has(k.toLowerCase())) delete repo.bakedPaths[k];
        }
      }
      if (Array.isArray(repo.virtualGroups)) {
        for (const g of repo.virtualGroups) {
          g.itemPaths = (g.itemPaths || []).filter((p) => !rmSetLo.has(String(p || '').toLowerCase()));
          if (g.bakedPaths && typeof g.bakedPaths === 'object') {
            for (const k of Object.keys(g.bakedPaths)) {
              if (rmSetLo.has(k.toLowerCase())) delete g.bakedPaths[k];
            }
          }
        }
        repo.virtualGroups = repo.virtualGroups.filter((g) => (g.itemPaths || []).length > 0);
      }
      if ((repo.categoryIds || []).length > 0) {
        const exMap = new Map((repo.excludedPaths || []).map((p) => [String(p).toLowerCase(), p]));
        for (const p of cleanPaths) exMap.set(p.toLowerCase(), p);
        repo.excludedPaths = [...exMap.values()];
      }
      removedCount += cleanPaths.length;
    }

    repo.updatedAt = Date.now();
    invalidateRepoCache(repo.id);
    saveConfig();
    sendBeaconOnce();
    emit('lan:status-changed', getStatus());
    return { ok: true, removedCount, repo, status: getStatus() };
  }

  function deleteOpenRepo(repoId) {
    if (!config) loadConfig();
    config.openRepos = config.openRepos.filter((r) => r.id !== repoId);
    invalidateRepoCache(repoId);
    saveConfig();
    sendBeaconOnce();
    emit('lan:status-changed', getStatus());
    return { ok: true, status: getStatus() };
  }

  // ---------------- Outbound Push: Build Manifest & Multi-Target Broadcast Send ----------------

  async function buildSendManifest(payload = {}) {
    const mode = String(payload.mode || 'files');
    const preserveSubcats = payload.preserveSubcats !== false;
    const bundleName = String(payload.bundleName || '').trim().slice(0, 80);
    const minRating = Math.max(0, Math.min(5, parseInt(String(payload.minRating || '0'), 10) || 0));
    const bakedPaths = (payload.bakedPaths && typeof payload.bakedPaths === 'object') ? payload.bakedPaths : {};

    let scopeItems = [];
    let allCats = [];

    if (libDb && typeof libDb.listLanScopeItems === 'function') {
      const res = libDb.listLanScopeItems({
        categoryIds: Array.isArray(payload.categoryIds) ? payload.categoryIds : [],
        paths: Array.isArray(payload.paths) ? payload.paths : [],
        includeMissing: false
      });
      scopeItems = res.items || [];
      allCats = res.categories || [];
    }

    // Fallback if caller passed direct file entries not yet in SQLite
    const seenPaths = new Set(scopeItems.map((x) => x.path.toLowerCase()));
    for (const raw of (Array.isArray(payload.fallbackItems) ? payload.fallbackItems : [])) {
      if (!raw || !raw.path) continue;
      const lo = String(raw.path).toLowerCase();
      if (seenPaths.has(lo)) continue;
      seenPaths.add(lo);
      scopeItems.push({
        path: String(raw.path),
        name: String(raw.name || path.basename(raw.path)),
        size: Number(raw.size) || 0,
        categoryId: raw.categoryId || null,
        rating: Number(raw.rating) || 0,
        notes: String(raw.notes || ''),
        tags: Array.isArray(raw.tags) ? raw.tags : [],
        ucsCatId: String(raw.ucsCatId || ''),
        ucsCat: String(raw.ucsCat || ''),
        audioSig: String(raw.audioSig || '')
      });
    }

    if (minRating > 0) {
      scopeItems = scopeItems.filter((it) => (Number(it && it.rating) || 0) >= minRating);
    }

    const { resolve: resolveCatPath } = buildCategoryPathMap(allCats);
    const manifestFiles = [];
    const localPaths = [];
    const usedRel = new Set();
    let skippedMissing = 0;

    // Stat files with bounded concurrency 16
    const checked = new Array(scopeItems.length);
    let cursor = 0;
    const statWorker = async () => {
      while (cursor < scopeItems.length) {
        const i = cursor++;
        const it = scopeItems[i];
        const actualPath = (bakedPaths[it.path] && typeof bakedPaths[it.path] === 'string') ? bakedPaths[it.path] : it.path;
        try {
          const st = await fsp.stat(actualPath);
          if (st.isFile() && st.size >= 0) {
            checked[i] = { it, actualPath, size: st.size };
          }
        } catch {
          checked[i] = null;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(16, Math.max(1, scopeItems.length)) }, statWorker));

    for (const entry of checked) {
      if (!entry) { skippedMissing++; continue; }
      const { it, actualPath, size } = entry;
      const catPath = (preserveSubcats && it.categoryId) ? resolveCatPath(it.categoryId) : [];
      const fileName = sanitizeSegment(path.basename(actualPath) || it.name || 'audio.wav', 'audio.wav');
      const dirParts = catPath.map((seg) => sanitizeSegment(seg, 'Folder'));
      let rel = sanitizeRelPath([...dirParts, fileName].join('/'));
      // Deduplicate collisions inside same batch folder
      if (usedRel.has(rel.toLowerCase())) {
        const ext = path.extname(rel);
        const stem = ext ? rel.slice(0, -ext.length) : rel;
        let n = 2;
        while (usedRel.has(`${stem}_${n}${ext}`.toLowerCase())) n++;
        rel = `${stem}_${n}${ext}`;
      }
      usedRel.add(rel.toLowerCase());

      const idx = manifestFiles.length;
      localPaths.push(actualPath);
      manifestFiles.push({
        idx,
        relPath: rel,
        name: it.name || fileName,
        size,
        catPath,
        meta: {
          rating: it.rating || 0,
          notes: it.notes || '',
          tags: it.tags || [],
          ucsCatId: it.ucsCatId || '',
          ucsCat: it.ucsCat || '',
          audioSig: it.audioSig || '',
          duration: it.duration || 0,
          sr: it.sr || 0,
          ch: it.ch || 0,
          bits: it.bits || 0
        }
      });
    }

    const totalBytes = manifestFiles.reduce((s, f) => s + f.size, 0);
    return {
      manifest: {
        proto: 1,
        bundleId: makeId('bnd'),
        bundleName: bundleName || (mode === 'categories' ? '分类音频包' : '音频合集'),
        mode,
        preserveSubcats,
        totalFiles: manifestFiles.length,
        totalBytes,
        files: manifestFiles
      },
      localPaths,
      skippedMissing
    };
  }

  async function uploadSingleFile(peer, sessionId, sessionToken, idx, localPath, offset, signal, onDeltaBytes) {
    const hash = crypto.createHash('sha256');
    // Pre-hash prefix if resuming so full-file SHA-256 matches server
    if (offset > 0) {
      await new Promise((resolve, reject) => {
        const rs = fs.createReadStream(localPath, { start: 0, end: offset - 1 });
        rs.on('data', (c) => hash.update(c));
        rs.on('end', resolve);
        rs.on('error', reject);
      });
    }

    const st = await fsp.stat(localPath);
    const remain = Math.max(0, st.size - offset);

    const uploadRes = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: peer.ip,
        port: peer.port,
        path: `/api/v1/upload/${encodeURIComponent(sessionId)}/${idx}`,
        method: 'PUT',
        headers: {
          'x-sb-token': sessionToken,
          'x-sb-offset': String(offset),
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(remain)
        },
        agent: keepAliveAgent,
        timeout: 120000
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            resolve({ status: res.statusCode || 0, data: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') });
          } catch {
            resolve({ status: res.statusCode || 0, data: {} });
          }
        });
      });

      const rs = fs.createReadStream(localPath, offset > 0 ? { start: offset } : undefined);
      const cleanup = () => {
        try { rs.destroy(); } catch { /* ignore */ }
      };
      const onAbort = () => {
        cleanup();
        try { req.destroy(new Error('aborted')); } catch { /* ignore */ }
      };
      if (signal) {
        if (signal.aborted) { onAbort(); reject(new Error('aborted')); return; }
        signal.addEventListener('abort', onAbort, { once: true });
        req.on('close', () => signal.removeEventListener('abort', onAbort));
      }
      req.on('timeout', () => { cleanup(); req.destroy(new Error('upload-timeout')); });
      req.on('error', (err) => { cleanup(); reject(err); });
      rs.on('error', (err) => { try { req.destroy(err); } catch { /* ignore */ } reject(err); });
      rs.on('data', (chunk) => {
        hash.update(chunk);
        if (onDeltaBytes) onDeltaBytes(chunk.length);
        if (!req.write(chunk)) {
          rs.pause();
          req.once('drain', () => { try { rs.resume(); } catch { /* ignore */ } });
        }
      });
      rs.on('end', () => { req.end(); });
    });

    if (uploadRes.status !== 200 || !uploadRes.data || !uploadRes.data.ok) {
      throw new Error((uploadRes.data && uploadRes.data.error) || `upload-http-${uploadRes.status}`);
    }
    const sentSha = hash.digest('hex').toUpperCase();
    if (uploadRes.data.sha256 && uploadRes.data.sha256 !== sentSha) {
      throw new Error('sha256-mismatch');
    }

    // Commit & atomic rename on receiver
    const commitRes = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/commit/${encodeURIComponent(sessionId)}/${idx}`, {
      method: 'POST',
      headers: { 'x-sb-token': sessionToken },
      body: { sha256: sentSha },
      signal,
      agent: keepAliveAgent,
      timeoutMs: 15000
    });
    if (commitRes.status !== 200 || !commitRes.data || !commitRes.data.ok) {
      throw new Error((commitRes.data && commitRes.data.error) || `commit-http-${commitRes.status}`);
    }
  }

  async function runSinglePeerSendJob(job, peer, built, pairCodeOverride) {
    const emitJob = () => {
      const elapsedSec = Math.max(0.2, (Date.now() - job.startedAt) / 1000);
      emit('lan:transfer-progress', {
        jobId: job.jobId,
        direction: 'send',
        peerId: peer.deviceId,
        peerName: peer.deviceName,
        bundleName: built.manifest.bundleName,
        status: job.status,
        doneFiles: job.doneFiles,
        totalFiles: job.totalFiles,
        skippedFiles: job.skippedFiles,
        doneBytes: job.doneBytes,
        totalBytes: job.totalBytes,
        speedBps: Math.round(job.doneBytes / elapsedSec),
        error: job.error || ''
      });
    };

    try {
      job.status = 'offering';
      emitJob();

      const savedTrustTok = (config.peerTrustTokens && config.peerTrustTokens[peer.deviceId]) || '';
      const offerRes = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/offer`, {
        method: 'POST',
        body: {
          sender: {
            deviceId: config.deviceId,
            deviceName: config.deviceName,
            platform: process.platform,
            appVer: typeof getAppVersion === 'function' ? getAppVersion() : '3.7.0'
          },
          pairCode: pairCodeOverride || peer.pairCode || '',
          ...(savedTrustTok ? { trustToken: savedTrustTok } : {}),
          manifest: built.manifest
        },
        signal: job.abortCtl.signal,
        agent: keepAliveAgent,
        timeoutMs: 25000
      });

      if (offerRes.status === 403) {
        throw new Error('对方开启了配对码保护，请核对 6 位配对码');
      }
      if ((offerRes.status !== 200 && offerRes.status !== 202) || !offerRes.data || !offerRes.data.ok) {
        throw new Error((offerRes.data && offerRes.data.error) || `对方拒绝或无法连接 (HTTP ${offerRes.status})`);
      }

      let decision = offerRes.data;
      const offerId = decision.offerId;
      while (decision.status === 'pending') {
        if (job.abortCtl.signal.aborted) throw new Error('aborted');
        await new Promise((r) => setTimeout(r, 700));
        const stRes = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/offer/${encodeURIComponent(offerId)}/status`, {
          signal: job.abortCtl.signal,
          agent: keepAliveAgent,
          timeoutMs: 8000
        });
        if (stRes.status !== 200 || !stRes.data || !stRes.data.ok) {
          throw new Error('等待对方确认超时');
        }
        decision = stRes.data;
      }

      if (decision.trustToken) {
        savePeerTrustToken(peer.deviceId, decision.trustToken);
      }

      if (decision.status === 'rejected') {
        job.status = 'rejected';
        job.error = '对方拒绝了接收请求';
        emitJob();
        return;
      }
      if (decision.status !== 'accepted' || !decision.sessionId || !decision.sessionToken) {
        job.status = 'error';
        job.error = decision.status === 'expired' ? '对方长时间未响应（已超时）' : '握手状态异常';
        emitJob();
        return;
      }

      job.sessionId = decision.sessionId;
      job.sessionToken = decision.sessionToken;
      job.status = 'transferring';
      job.startedAt = Date.now();

      const skipSet = new Set(Array.isArray(decision.skipIndices) ? decision.skipIndices : []);
      const resumeOffsets = (decision.resumeOffsets && typeof decision.resumeOffsets === 'object') ? decision.resumeOffsets : {};
      const queue = [];

      for (let i = 0; i < built.manifest.files.length; i++) {
        const f = built.manifest.files[i];
        if (skipSet.has(i)) {
          job.doneFiles++;
          job.skippedFiles++;
          job.doneBytes += f.size;
        } else {
          const off = Number(resumeOffsets[i]) || 0;
          if (off > 0) job.doneBytes += off;
          queue.push({ idx: i, localPath: built.localPaths[i], offset: off });
        }
      }
      emitJob();

      let qPos = 0;
      let lastEmit = 0;
      const worker = async () => {
        while (qPos < queue.length) {
          if (job.abortCtl.signal.aborted) throw new Error('aborted');
          const task = queue[qPos++];
          await uploadSingleFile(
            peer,
            job.sessionId,
            job.sessionToken,
            task.idx,
            task.localPath,
            task.offset,
            job.abortCtl.signal,
            (delta) => {
              job.doneBytes += delta;
              const now = Date.now();
              if (now - lastEmit >= 160) { lastEmit = now; emitJob(); }
            }
          );
          job.doneFiles++;
          emitJob();
        }
      };

      await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, Math.max(1, queue.length)) }, worker));

      await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/complete/${encodeURIComponent(job.sessionId)}`, {
        method: 'POST',
        headers: { 'x-sb-token': job.sessionToken },
        body: {},
        signal: job.abortCtl.signal,
        agent: keepAliveAgent,
        timeoutMs: 20000
      });

      job.status = 'done';
      emitJob();
      appendHistory({
        direction: 'send',
        peerName: peer.deviceName,
        bundleName: built.manifest.bundleName,
        fileCount: job.totalFiles,
        totalBytes: job.totalBytes,
        status: 'done'
      });
    } catch (err) {
      const msg = String(err && err.message || err);
      if (msg === 'aborted' || job.abortCtl.signal.aborted) {
        job.status = 'cancelled';
        job.error = '已取消';
        if (job.sessionId && job.sessionToken) {
          void httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/cancel/${encodeURIComponent(job.sessionId)}`, {
            method: 'POST',
            headers: { 'x-sb-token': job.sessionToken },
            body: {},
            timeoutMs: 3000
          }).catch(() => {});
        }
      } else {
        job.status = 'error';
        job.error = msg;
      }
      emitJob();
    } finally {
      activeJobs.delete(job.jobId);
    }
  }

  async function sendToPeers({ peerIds = [], payload = {}, pairCodeOverride = '' } = {}) {
    if (!config) loadConfig();
    const targets = [];
    for (const pid of peerIds) {
      const p = peers.get(pid);
      if (p) targets.push(p);
    }
    if (!targets.length) return { ok: false, error: '请至少选择一台在线目标设备' };

    const built = await buildSendManifest(payload);
    if (!built.manifest.files.length) {
      return { ok: false, error: '所选范围内没有可读取的在线音频文件' };
    }

    const jobIds = [];
    for (const peer of targets) {
      const jobId = makeId('send');
      const job = {
        jobId,
        direction: 'send',
        peerId: peer.deviceId,
        peerName: peer.deviceName,
        status: 'offering',
        doneFiles: 0,
        skippedFiles: 0,
        totalFiles: built.manifest.totalFiles,
        doneBytes: 0,
        totalBytes: built.manifest.totalBytes,
        startedAt: Date.now(),
        abortCtl: new AbortController(),
        sessionId: '',
        sessionToken: '',
        error: ''
      };
      activeJobs.set(jobId, job);
      jobIds.push(jobId);
      void runSinglePeerSendJob(job, peer, built, pairCodeOverride);
    }
    return {
      ok: true,
      jobIds,
      totalFiles: built.manifest.totalFiles,
      totalBytes: built.manifest.totalBytes,
      skippedMissing: built.skippedMissing
    };
  }

  async function respondIncomingOffer({ offerId, accept, destDir, trust }) {
    const offer = incomingOffers.get(offerId);
    if (!offer) return { ok: false, error: '该传输请求已失效或超时' };
    if (!accept) {
      offer.status = 'rejected';
      return { ok: true, status: 'rejected' };
    }
    return acceptIncomingOfferInternal(offer, destDir || config.inboxDir, !!trust);
  }

  function cancelJob(jobId) {
    const job = activeJobs.get(jobId);
    if (job) {
      try { job.abortCtl.abort(); } catch { /* ignore */ }
      return { ok: true };
    }
    const rs = recvSessions.get(jobId);
    if (rs) {
      void cancelRecvSessionInternal(rs);
      return { ok: true };
    }
    return { ok: false, error: '未找到进行中的传输任务' };
  }

  // ---------------- Remote Open Repository Client (Browse / Auth / Stream URL / Download) ----------------

  async function authRemoteRepo({ deviceId, repoId, pin }) {
    const peer = peers.get(deviceId);
    if (!peer) return { ok: false, error: '目标设备已离线' };
    try {
      const r = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/repos/${encodeURIComponent(repoId)}/auth`, {
        method: 'POST',
        body: { pin: String(pin || '').trim() },
        agent: keepAliveAgent,
        timeoutMs: 8000
      });
      if (r.status === 200 && r.data && r.data.ok) {
        return { ok: true, token: r.data.token };
      }
      return { ok: false, error: r.status === 403 ? '访问码错误' : (r.data && r.data.error || `HTTP ${r.status}`) };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  }

  async function browseRemoteRepo({ deviceId, repoId, q = '', catPath = '', minRating = 0, offset = 0, limit = 200, token = '' }) {
    const peer = peers.get(deviceId);
    if (!peer) return { ok: false, error: '目标设备已离线' };
    const qs = new URLSearchParams();
    if (q) qs.set('q', q);
    if (catPath) qs.set('catPath', catPath);
    if (Number(minRating) > 0) qs.set('minRating', String(minRating));
    qs.set('offset', String(offset || 0));
    qs.set('limit', String(limit || 200));
    try {
      const r = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/repos/${encodeURIComponent(repoId)}/browse?${qs.toString()}`, {
        headers: token ? { 'x-sb-repo-token': token } : {},
        agent: keepAliveAgent,
        timeoutMs: 12000
      });
      if (r.status === 401) return { ok: false, locked: true, error: 'pin-required' };
      if (r.status !== 200 || !r.data || !r.data.ok) {
        return { ok: false, error: (r.data && r.data.error) || `HTTP ${r.status}` };
      }
      // Attach CSP-safe snd://app/lan-stream URL for live zero-download remote audition
      const items = (r.data.items || []).map((it) => {
        const pqs = new URLSearchParams({
          peer: deviceId,
          repo: repoId,
          file: it.token
        });
        if (token) pqs.set('token', token);
        return {
          ...it,
          streamUrl: `snd://app/lan-stream?${pqs.toString()}`
        };
      });
      return { ...r.data, items };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  }

  async function downloadFromRemoteRepo({ deviceId, repoId, repoName, items = [], catPaths = [], destDir, token = '', preserveSubcats = true }) {
    if (!config) loadConfig();
    const peer = peers.get(deviceId);
    if (!peer) return { ok: false, error: '目标设备已离线' };

    // Expand selected remote categories by fetching all matching pages from host
    const byTok = new Map();
    for (const it of (items || [])) {
      if (it && it.token) byTok.set(it.token, it);
    }
    for (const cp of (catPaths || [])) {
      let off = 0;
      while (true) {
        const pg = await browseRemoteRepo({ deviceId, repoId, catPath: cp, offset: off, limit: 500, token });
        if (!pg.ok) return { ok: false, error: pg.error || '拉取远端分类失败' };
        for (const it of (pg.items || [])) byTok.set(it.token, it);
        off += (pg.items || []).length;
        if (off >= (pg.total || 0) || !(pg.items || []).length) break;
      }
    }

    const targets = [...byTok.values()];
    if (!targets.length) return { ok: false, error: '未选择任何可下载的音频' };

    const rootDir = path.resolve(String(destDir || config.inboxDir || defaultInboxDir()));
    await fsp.mkdir(rootDir, { recursive: true });
    if (destDir && destDir !== config.inboxDir) {
      config.inboxDir = rootDir;
      saveConfig();
    }

    const batchFolder = formatBatchFolderName(peer.deviceName, repoName || repoId);
    const batchDir = path.join(rootDir, batchFolder);
    await fsp.mkdir(batchDir, { recursive: true });

    const jobId = makeId('dl');
    const totalBytes = targets.reduce((s, it) => s + (Number(it.size) || 0), 0);
    const job = {
      jobId,
      direction: 'receive',
      peerId: peer.deviceId,
      peerName: `${peer.deviceName} · ${repoName || repoId}`,
      bundleName: repoName || repoId,
      status: 'transferring',
      doneFiles: 0,
      totalFiles: targets.length,
      doneBytes: 0,
      totalBytes,
      startedAt: Date.now(),
      abortCtl: new AbortController()
    };
    activeJobs.set(jobId, job);

    const emitJob = () => {
      const elapsedSec = Math.max(0.2, (Date.now() - job.startedAt) / 1000);
      emit('lan:transfer-progress', {
        jobId: job.jobId,
        direction: 'receive',
        peerId: peer.deviceId,
        peerName: job.peerName,
        bundleName: job.bundleName,
        status: job.status,
        doneFiles: job.doneFiles,
        totalFiles: job.totalFiles,
        doneBytes: job.doneBytes,
        totalBytes: job.totalBytes,
        speedBps: Math.round(job.doneBytes / elapsedSec),
        destDir: batchDir,
        error: job.error || ''
      });
    };

    const runDownload = async () => {
      const savedFiles = [];
      const usedRel = new Set();
      let qPos = 0;
      let lastEmit = 0;

      const worker = async () => {
        while (qPos < targets.length) {
          if (job.abortCtl.signal.aborted) throw new Error('aborted');
          const it = targets[qPos++];
          const cp = (preserveSubcats && Array.isArray(it.catPath)) ? it.catPath : [];
          const fname = sanitizeSegment(it.name || 'audio.wav', 'audio.wav');
          let rel = sanitizeRelPath([...cp.map((s) => sanitizeSegment(s, 'Folder')), fname].join('/'));
          if (usedRel.has(rel.toLowerCase())) {
            const ext = path.extname(rel);
            const stem = ext ? rel.slice(0, -ext.length) : rel;
            let n = 2;
            while (usedRel.has(`${stem}_${n}${ext}`.toLowerCase())) n++;
            rel = `${stem}_${n}${ext}`;
          }
          usedRel.add(rel.toLowerCase());
          const finalPath = safeResolveUnder(batchDir, rel);
          const partPath = finalPath + '.sbpart';
          await fsp.mkdir(path.dirname(finalPath), { recursive: true });

          const url = `http://${peer.ip}:${peer.port}/api/v1/repos/${encodeURIComponent(repoId)}/file/${it.token}`;
          try {
            let expectedFromHeader = Number(it.size) || 0;
            await new Promise((resolve, reject) => {
              const req = http.get(url, {
                headers: token ? { 'x-sb-repo-token': token } : {},
                agent: keepAliveAgent,
                timeout: 120000
              }, (res) => {
                if (res.statusCode !== 200) {
                  res.resume();
                  reject(new Error(`download-http-${res.statusCode}`));
                  return;
                }
                const cl = parseInt(String(res.headers['content-length'] || '0'), 10) || 0;
                if (cl > 0) {
                  const prevSz = Number(it.size) || 0;
                  if (cl !== prevSz) {
                    job.totalBytes = Math.max(0, (Number(job.totalBytes) || 0) + (cl - prevSz));
                    it.size = cl;
                  }
                  expectedFromHeader = cl;
                  emitJob();
                }
                const ws = fs.createWriteStream(partPath, { highWaterMark: 512 * 1024 });
                let errSeen = null;
                const fail = (e) => {
                  if (errSeen) return;
                  errSeen = e;
                  try { ws.destroy(); } catch { /* ignore */ }
                  reject(e);
                };
                ws.on('error', fail);
                res.on('error', fail);
                res.on('close', () => { if (!res.complete && !errSeen) fail(new Error('download-truncated')); });
                res.on('data', (chunk) => {
                  if (job.abortCtl.signal.aborted) { fail(new Error('aborted')); return; }
                  job.doneBytes += chunk.length;
                  if (!ws.write(chunk)) {
                    res.pause();
                    ws.once('drain', () => { try { res.resume(); } catch { /* ignore */ } });
                  }
                  const now = Date.now();
                  if (now - lastEmit >= 140) { lastEmit = now; emitJob(); }
                });
                res.on('end', () => { if (!errSeen) ws.end(); });
                ws.on('finish', () => { if (!errSeen) resolve(); });
              });
              req.on('socket', (sock) => { try { sock.setNoDelay(true); } catch { /* ignore */ } });
              const onAbort = () => { try { req.destroy(new Error('aborted')); } catch { /* ignore */ } };
              job.abortCtl.signal.addEventListener('abort', onAbort, { once: true });
              req.on('close', () => job.abortCtl.signal.removeEventListener('abort', onAbort));
              req.on('timeout', () => req.destroy(new Error('download-timeout')));
              req.on('error', reject);
            });

            const partSt = await fsp.stat(partPath);
            if (expectedFromHeader > 0 && partSt.size !== expectedFromHeader) {
              throw new Error(`download-size-mismatch:${partSt.size}/${expectedFromHeader}`);
            }
            await fsp.rename(partPath, finalPath);
          } catch (dlErr) {
            try { await fsp.unlink(partPath); } catch { /* ignore */ }
            throw dlErr;
          }
          const st = await fsp.stat(finalPath);
          savedFiles.push({
            path: finalPath,
            name: it.name || fname,
            size: st.size,
            catPath: cp,
            meta: {
              rating: it.rating || 0,
              notes: it.notes || '',
              ucsCatId: it.ucsCatId || '',
              ucsCat: it.ucsCat || '',
              duration: it.duration || 0,
              sr: it.sr || 0,
              ch: it.ch || 0,
              bits: it.bits || 0
            }
          });
          job.doneFiles++;
          emitJob();
        }
      };

      try {
        emitJob();
        await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, Math.max(1, targets.length)) }, worker));
        job.status = 'done';
        emitJob();
        const batchLabel = formatBatchCatLabel(peer.deviceName, repoName || repoId);
        emit('lan:receive-complete', {
          sessionId: jobId,
          direction: 'receive',
          sender: { deviceId: peer.deviceId, deviceName: peer.deviceName, platform: peer.platform },
          bundleName: repoName || repoId,
          mode: 'repo',
          preserveSubcats,
          batchLabel,
          destDir: batchDir,
          fileCount: savedFiles.length,
          totalBytes: job.doneBytes,
          files: savedFiles
        });
        appendHistory({
          direction: 'repo-download',
          peerName: `${peer.deviceName} · ${repoName || repoId}`,
          bundleName: repoName || repoId,
          fileCount: savedFiles.length,
          totalBytes: job.doneBytes,
          destDir: batchDir,
          status: 'done'
        });
      } catch (err) {
        job.status = job.abortCtl.signal.aborted ? 'cancelled' : 'error';
        job.error = String(err && err.message || err);
        emitJob();
      } finally {
        activeJobs.delete(jobId);
      }
    };

    void runDownload();
    return { ok: true, jobId, totalFiles: targets.length, totalBytes, batchDir };
  }

  async function fetchRemoteRepoPeaks({ deviceId, repoId, fileToken, token = '' }) {
    const peer = peers.get(deviceId);
    if (!peer) return { ok: false, error: '目标设备已离线' };
    try {
      const r = await httpJsonRequest(`http://${peer.ip}:${peer.port}/api/v1/repos/${encodeURIComponent(repoId)}/peaks/${encodeURIComponent(fileToken)}`, {
        headers: token ? { 'x-sb-repo-token': token } : {},
        agent: keepAliveAgent,
        timeoutMs: 12000
      });
      if (r.status === 200 && r.data && r.data.ok) return r.data;
      return { ok: false, error: (r.data && r.data.error) || `HTTP ${r.status}` };
    } catch (err) {
      return { ok: false, error: String(err && err.message || err) };
    }
  }

  async function proxyRemoteFileStream({ deviceId, repoId, fileToken, token = '', rangeHeader = '' }) {
    const peer = peers.get(deviceId);
    if (!peer) return { status: 404, headers: { 'Content-Type': 'text/plain' }, body: 'peer-offline' };
    const headers = {};
    if (token) headers['x-sb-repo-token'] = token;
    if (rangeHeader) headers.Range = rangeHeader;
    return new Promise((resolve) => {
      const req = http.request({
        hostname: peer.ip,
        port: peer.port,
        path: `/api/v1/repos/${encodeURIComponent(repoId)}/file/${encodeURIComponent(fileToken)}`,
        method: 'GET',
        headers,
        agent: streamAgent,
        timeout: 20000
      }, (res) => {
        res.on('error', () => { try { req.destroy(); } catch { /* ignore */ } });
        const outHeaders = {
          'Content-Type': res.headers['content-type'] || 'application/octet-stream',
          'Accept-Ranges': res.headers['accept-ranges'] || 'bytes',
          'Cache-Control': 'no-store'
        };
        if (res.headers['content-length']) outHeaders['Content-Length'] = res.headers['content-length'];
        if (res.headers['content-range']) outHeaders['Content-Range'] = res.headers['content-range'];
        resolve({ status: res.statusCode || 200, headers: outHeaders, stream: res, abort: () => { try { res.destroy(); req.destroy(); } catch { /* ignore */ } } });
      });
      req.on('socket', (sock) => { try { sock.setNoDelay(true); } catch { /* ignore */ } });
      req.on('timeout', () => {
        req.destroy();
        resolve({ status: 504, headers: { 'Content-Type': 'text/plain' }, body: 'stream-timeout' });
      });
      req.on('error', (err) => {
        resolve({ status: 502, headers: { 'Content-Type': 'text/plain' }, body: String(err && err.message || 'stream-error') });
      });
      req.end();
    });
  }

  return {
    start,
    stop,
    getStatus,
    updateSettings,
    listPeers,
    listRemoteOpenRepos,
    scanPeersNow,
    probeManualPeer,
    saveOpenRepo,
    addTargetsToOpenRepo,
    browseLocalRepo,
    removeItemsFromOpenRepo,
    deleteOpenRepo,
    invalidateRepoCache,
    trustDevice,
    untrustDevice,
    buildSendManifest,
    sendToPeers,
    respondIncomingOffer,
    cancelJob,
    authRemoteRepo,
    browseRemoteRepo,
    fetchRemoteRepoPeaks,
    downloadFromRemoteRepo,
    proxyRemoteFileStream
  };
}

module.exports = {
  createLanDropService,
  sanitizeSegment,
  sanitizeRelPath,
  safeResolveUnder
};
