'use strict';

/* ==========================================================================
   local-agents.js — 3.6.0 本机 Agent CLI 统一自动发现与免密钥调用适配层（零依赖）
   支持：
   - CodeBuddy CLI（本地 HTTP / ACP，实时拉取 17 模型 + 识图 + 流式）
   - Claude Code CLI（`claude -p --output-format stream-json --tools ""`）
   - OpenAI Codex CLI（`codex exec --json --sandbox read-only -`）
   - Gemini CLI（`gemini -p "" --output-format json`）
   - Ollama（本地 HTTP `127.0.0.1:11434`，自动探测已拉取模型）
   ========================================================================== */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');
const codebuddy = require('./codebuddy');
const cliDiscovery = require('./cli-discovery');

const MODEL_CACHE_TTL_MS = 5 * 60 * 1000;
const cliModelsCache = new Map(); // cliId -> { ts, live, models, error }

function findBinary(names, extraDirs = [], force = false) {
  return cliDiscovery.findBinary(names, extraDirs, force);
}

const CLI_DEFS = {
  codebuddy: {
    id: 'codebuddy',
    name: 'CodeBuddy CLI',
    baseUrl: `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`,
    transport: 'codebuddy-http',
    winBins: ['codebuddy.cmd', 'codebuddy.exe', 'codebuddy.ps1', 'cbc.cmd', 'cbc.exe', 'cbc.ps1', 'codebuddy.bat'],
    unixBins: ['codebuddy', 'cbc'],
    extraDirs: ['D:\\Tools\\codebuddy-cli', 'C:\\Tools\\codebuddy-cli'],
    defaultModels: [
      { id: 'hy4flash-free', name: 'Hy4 flash (free)' },
      { id: 'hy4std', name: 'Hy4' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
      { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash' },
      { id: 'glm-5.4', name: 'GLM-5.4' },
      { id: 'kimi-k3-1', name: 'Kimi-K3' },
      { id: 'minimax-m4', name: 'MiniMax-M4' }
    ],
    installCmd: 'npm i -g @tencent-ai/codebuddy-code',
    supportsVision: true
  },
  antigravity: {
    id: 'antigravity',
    name: 'Antigravity CLI',
    baseUrl: 'cli://antigravity',
    transport: 'headless-cli',
    winBins: ['agy.exe', 'agy.cmd', 'agy.ps1', 'agy.bat'],
    unixBins: ['agy'],
    extraDirs: [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'agy', 'bin') : '',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'agy', 'bin') : ''
    ],
    defaultModels: [
      {
        id: 'gemini-4-hydrogen',
        name: 'Gemini Hydrogen',
        effortVariants: { low: 'gemini-4-hydrogen-low', medium: 'gemini-4-hydrogen-medium', high: 'gemini-4-hydrogen-high', xhigh: 'gemini-4-hydrogen-xhigh' },
        defaultVariant: 'gemini-4-hydrogen-medium',
        effortOptions: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'XHigh' }]
      },
      {
        id: 'gemini-4-carbon',
        name: 'Gemini Carbon',
        effortVariants: { low: 'gemini-4-carbon-low', medium: 'gemini-4-carbon-medium', high: 'gemini-4-carbon-high' },
        defaultVariant: 'gemini-4-carbon-medium',
        effortOptions: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]
      },
      {
        id: 'gemini-4-neon',
        name: 'Gemini Neon',
        effortVariants: { low: 'gemini-4-neon-low', medium: 'gemini-4-neon-medium', high: 'gemini-4-neon-high', xhigh: 'gemini-4-neon-xhigh' },
        defaultVariant: 'gemini-4-neon-medium',
        effortOptions: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }, { value: 'xhigh', label: 'XHigh' }]
      },
      {
        id: 'claude-sonnet-5-5',
        name: 'Claude Sonnet 5.5',
        effortVariants: { low: 'claude-sonnet-5-5-low', medium: 'claude-sonnet-5-5-medium', high: 'claude-sonnet-5-5-high' },
        defaultVariant: 'claude-sonnet-5-5-medium',
        effortOptions: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]
      },
      {
        id: 'claude-opus-5-5',
        name: 'Claude Opus 5.5',
        effortVariants: { low: 'claude-opus-5-5-low', medium: 'claude-opus-5-5-medium', high: 'claude-opus-5-5-high' },
        defaultVariant: 'claude-opus-5-5-medium',
        effortOptions: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }]
      }
    ],
    installCmd: 'https://antigravity.google/docs/cli',
    supportsVision: false
  },
  claude: {
    id: 'claude',
    name: 'Claude Code CLI',
    baseUrl: 'cli://claude',
    transport: 'headless-cli',
    winBins: ['claude.cmd', 'claude.exe', 'claude.ps1', 'claude.bat'],
    unixBins: ['claude'],
    extraDirs: [],
    defaultModels: [
      { id: 'sonnet', name: 'Claude Sonnet (默认最新)' },
      { id: 'haiku', name: 'Claude Haiku (快速)' },
      { id: 'opus', name: 'Claude Opus (旗舰)' },
      { id: 'claude-sonnet-4-6', name: 'Claude Sonnet 4.6' },
      { id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5' }
    ],
    installCmd: 'npm i -g @anthropic-ai/claude-code',
    supportsVision: false
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    baseUrl: 'cli://codex',
    transport: 'headless-cli',
    winBins: ['codex.cmd', 'codex.exe', 'codex.ps1', 'codex.bat'],
    unixBins: ['codex'],
    extraDirs: [],
    defaultModels: [
      { id: 'gpt-5.4', name: 'GPT-5.4' },
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
      { id: 'gpt-5.2-codex', name: 'GPT-5.2 Codex' },
      { id: 'gpt-5.1-codex-mini', name: 'GPT-5.1 Codex Mini' },
      { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
      { id: 'o4-mini', name: 'o4-mini' },
      { id: 'o3', name: 'o3' }
    ],
    installCmd: 'npm i -g @openai/codex',
    supportsVision: false
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    baseUrl: 'cli://gemini',
    transport: 'headless-cli',
    winBins: ['gemini.cmd', 'gemini.exe', 'gemini.ps1', 'gemini.bat'],
    unixBins: ['gemini'],
    extraDirs: [],
    defaultModels: [
      { id: 'auto', name: 'Auto (Gemini 智能路由)' },
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' },
      { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash Lite' },
      { id: 'gemini-3-flash-preview', name: 'Gemini 3 Flash (Preview)' },
      { id: 'gemini-3-pro-preview', name: 'Gemini 3 Pro (Preview)' },
      { id: 'gemini-3.1-pro-preview', name: 'Gemini 3.1 Pro (Preview)' }
    ],
    installCmd: 'npm i -g @google/gemini-cli',
    supportsVision: false
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama（本地）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    transport: 'local-http',
    winBins: ['ollama.exe', 'ollama.cmd'],
    unixBins: ['ollama'],
    extraDirs: [process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Ollama') : ''],
    defaultModels: [
      { id: 'qwen2.5:7b', name: 'Qwen2.5 7B' },
      { id: 'llama3.1:8b', name: 'Llama3.1 8B' }
    ],
    installCmd: 'https://ollama.com/download',
    supportsVision: false
  }
};

function isCliUrl(baseUrl) {
  return /^cli:\/\/(antigravity|claude|codex|gemini)$/i.test(String(baseUrl || '').trim());
}

function cliIdFromUrl(baseUrl) {
  const m = String(baseUrl || '').trim().match(/^cli:\/\/(antigravity|claude|codex|gemini)$/i);
  return m ? m[1].toLowerCase() : '';
}

function detectCliBinary(id, force = false) {
  const def = CLI_DEFS[id];
  if (!def) return '';
  if (id === 'codebuddy') return codebuddy.detectCli(force);
  const bins = process.platform === 'win32' ? def.winBins : def.unixBins;
  return findBinary(bins, def.extraDirs, force);
}

function mergeUniqueModels(primary, fallback) {
  const seen = new Set();
  const out = [];
  for (const list of [primary, fallback]) {
    for (const m of (Array.isArray(list) ? list : [])) {
      if (!m) continue;
      const id = String(typeof m === 'string' ? m : (m.id || '')).trim();
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const name = (typeof m === 'object' && m.name && String(m.name).trim()) ? String(m.name).trim() : id;
      out.push({ id, name });
    }
  }
  return out;
}

function readConfiguredModelForCli(cliId) {
  const home = os.homedir();
  if (!home) return [];
  const found = [];
  const pushId = (val, note) => {
    const s = String(val || '').trim();
    if (s && s.length <= 120) found.push({ id: s, name: note ? `${s} (${note})` : s });
  };
  try {
    if (cliId === 'gemini') {
      for (const rel of [['.gemini', 'settings.json'], ['.gemini', 'config.json']]) {
        const p = path.join(home, ...rel);
        if (!fs.existsSync(p)) continue;
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (typeof j?.model === 'string') pushId(j.model, '本机默认');
        else if (typeof j?.model?.name === 'string') pushId(j.model.name, '本机默认');
        if (typeof j?.selectedModel === 'string') pushId(j.selectedModel, '本机默认');
      }
    } else if (cliId === 'claude') {
      for (const rel of [['.claude', 'settings.json'], ['.claude', 'settings.local.json']]) {
        const p = path.join(home, ...rel);
        if (!fs.existsSync(p)) continue;
        const j = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (typeof j?.model === 'string') pushId(j.model, '本机默认');
      }
    } else if (cliId === 'codex') {
      const p = path.join(home, '.codex', 'config.toml');
      if (fs.existsSync(p)) {
        const txt = fs.readFileSync(p, 'utf8');
        const m = /^\s*model\s*=\s*["']([^"']+)["']/m.exec(txt);
        if (m && m[1]) pushId(m[1], '本机默认');
      }
    }
  } catch { /* ignore unreadable config */ }
  return found;
}

const AGY_EFFORT_SUFFIX_RE = /-(low|medium|high|xhigh)$/i;
const AGY_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh'];
const AGY_EFFORT_LABELS = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh' };

/** 将 Antigravity CLI 带有 -low/-medium/-high/-xhigh 后缀的同族模型折叠为清晰主模型，由全局「思考强度」统一控制 */
function collapseAntigravityModels(rawList) {
  const byBase = new Map();
  const ordered = [];
  for (const item of (Array.isArray(rawList) ? rawList : [])) {
    if (!item || !item.id) continue;
    const rawId = String(item.id).trim();
    const rawName = String(item.name || rawId).trim();
    const m = AGY_EFFORT_SUFFIX_RE.exec(rawId);
    if (!m) {
      if (!byBase.has(rawId)) {
        const rec = { id: rawId, name: rawName, effortVariants: null, defaultVariant: rawId, effortOptions: [] };
        byBase.set(rawId, rec);
        ordered.push(rec);
      }
      continue;
    }
    const eff = m[1].toLowerCase();
    const baseId = rawId.slice(0, -m[0].length);
    const cleanName = rawName.replace(/\s*\((Low|Medium|High|XHigh|Max)\)\s*$/i, '').trim() || baseId;
    let rec = byBase.get(baseId);
    if (!rec) {
      rec = { id: baseId, name: cleanName, effortVariants: {}, defaultVariant: '', effortOptions: [] };
      byBase.set(baseId, rec);
      ordered.push(rec);
    }
    rec.effortVariants[eff] = rawId;
  }
  for (const rec of ordered) {
    if (rec.effortVariants && Object.keys(rec.effortVariants).length) {
      rec.effortOptions = AGY_EFFORT_ORDER
        .filter((e) => !!rec.effortVariants[e])
        .map((e) => ({ value: e, label: AGY_EFFORT_LABELS[e] || e }));
      rec.defaultVariant = rec.effortVariants.medium
        || rec.effortVariants.high
        || rec.effortVariants.low
        || rec.effortVariants.xhigh
        || Object.values(rec.effortVariants)[0];
    }
  }
  return ordered;
}

function resolveAntigravityRuntimeModel(wantModel, effort) {
  const raw = String(wantModel || '').trim();
  const eff = String(effort || '').trim().toLowerCase();
  const hit = cliModelsCache.get('antigravity');
  const catalog = (hit && Array.isArray(hit.models) && hit.models.length)
    ? hit.models
    : CLI_DEFS.antigravity.defaultModels;

  const mSuffix = AGY_EFFORT_SUFFIX_RE.exec(raw);
  const explicitSuffix = mSuffix ? mSuffix[1].toLowerCase() : '';
  const baseId = mSuffix ? raw.slice(0, -mSuffix[0].length) : raw;
  const entry = catalog.find((x) => x && (x.id === baseId || x.id === raw))
    || (!raw ? catalog[0] : null);

  if (entry && entry.effortVariants && Object.keys(entry.effortVariants).length) {
    const v = entry.effortVariants;
    let chosen = '';
    if (!eff || eff === 'auto') {
      chosen = (explicitSuffix && v[explicitSuffix]) || entry.defaultVariant || v.medium || v.high || v.low || Object.values(v)[0];
    } else if (eff === 'off' || eff === 'none' || eff === 'minimal' || eff === 'low') {
      chosen = v.low || v.medium || v.high || Object.values(v)[0];
    } else if (eff === 'medium') {
      chosen = v.medium || v.low || v.high || Object.values(v)[0];
    } else if (eff === 'high') {
      chosen = v.high || v.xhigh || v.medium || Object.values(v)[0];
    } else if (eff === 'xhigh' || eff === 'max') {
      chosen = v.xhigh || v.high || v.medium || Object.values(v)[0];
    }
    return { modelArg: chosen || raw, effortArg: '' };
  }

  const mappedEff = eff === 'off' ? 'none'
    : (eff === 'minimal' ? 'low'
      : (['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(eff) ? eff : ''));
  return { modelArg: raw || (entry ? entry.id : ''), effortArg: mappedEff };
}

function parseAgyModelsOutput(stdout) {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line) continue;
    if (/^(fetching|loading|available|usage|error|warning|note)\b/i.test(line)) continue;
    let id = '';
    let name = '';
    if (line.includes('\t')) {
      const parts = line.split('\t').map((s) => s.trim()).filter(Boolean);
      id = parts[0] || '';
      name = parts.slice(1).join(' ').trim() || id;
    } else {
      const parts = line.split(/\s{2,}/).map((s) => s.trim()).filter(Boolean);
      if (parts.length >= 2) {
        id = parts[0];
        name = parts.slice(1).join(' ').trim();
      } else {
        const tok = line.split(/\s+/)[0] || '';
        if (/^[a-z0-9][a-z0-9._:-]{2,}$/i.test(tok) && tok.includes('-')) {
          id = tok;
          name = line.slice(tok.length).trim() || tok;
        }
      }
    }
    if (!id || !/^[a-z0-9][a-z0-9._:/-]{1,100}$/i.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: name || id });
  }
  return collapseAntigravityModels(out);
}

function fetchAntigravityModelsLive(binPath, timeoutMs = 12000) {
  return new Promise((resolve) => {
    if (!binPath) { resolve({ ok: false, models: [], error: '未检测到本机 agy CLI' }); return; }
    cliDiscovery.execFileCli(binPath, ['models'], {
      timeout: timeoutMs,
      cwd: cliDiscovery.getEmptyCliCwd(),
      maxBuffer: 1024 * 1024
    }, (err, stdout, stderr) => {
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length) {
        resolve({ ok: true, models: parsed, error: '' });
      } else {
        const msg = String(stderr || (err && err.message) || stdout || '').trim().slice(0, 220);
        resolve({ ok: false, models: [], error: msg || '未能从 agy models 读取到可用模型（请确认已执行 agy login 登录）' });
      }
    });
  });
}

/** 获取指定 CLI 的可用模型列表（Antigravity 实时调用 `agy models`，其余读取本机配置并合并最新预设） */
async function getCliModels(cliId, { force = false } = {}) {
  const def = CLI_DEFS[cliId];
  if (!def) return { ok: false, installed: false, live: false, models: [], error: `未知 CLI：${cliId}` };

  if (cliId === 'codebuddy') {
    const r = await codebuddy.getStatusAndModels(def.baseUrl, { forceRefresh: force });
    return {
      ok: !!(r && r.ok),
      installed: !!(r && r.installed),
      live: !!(r && r.ok && Array.isArray(r.models) && r.models.length),
      models: (r && Array.isArray(r.models) && r.models.length) ? r.models : def.defaultModels,
      error: (r && r.error) || ''
    };
  }

  if (cliId === 'ollama') {
    const p = await probeOllama(1200);
    return {
      ok: p.running,
      installed: p.running || !!detectCliBinary('ollama', force),
      live: p.models.length > 0,
      models: p.models.length ? p.models : def.defaultModels,
      error: p.running ? '' : '未检测到本地 Ollama 服务'
    };
  }

  const binPath = detectCliBinary(cliId, force);
  if (!force) {
    const hit = cliModelsCache.get(cliId);
    if (hit && (Date.now() - hit.ts) < MODEL_CACHE_TTL_MS && hit.models && hit.models.length) {
      return { ok: true, installed: !!binPath, live: hit.live, models: hit.models, error: hit.error || '' };
    }
  }

  if (cliId === 'antigravity') {
    if (!binPath) {
      return { ok: false, installed: false, live: false, models: def.defaultModels, error: '未检测到本机 Antigravity CLI (agy)' };
    }
    const r = await fetchAntigravityModelsLive(binPath);
    if (r.ok && r.models.length) {
      cliModelsCache.set(cliId, { ts: Date.now(), live: true, models: r.models, error: '' });
      return { ok: true, installed: true, live: true, models: r.models, error: '' };
    }
    return { ok: false, installed: true, live: false, models: def.defaultModels, error: r.error };
  }

  const cfgModels = readConfiguredModelForCli(cliId);
  const merged = mergeUniqueModels(cfgModels, def.defaultModels);
  cliModelsCache.set(cliId, { ts: Date.now(), live: cfgModels.length > 0, models: merged, error: '' });
  return { ok: !!binPath, installed: !!binPath, live: cfgModels.length > 0, models: merged, error: binPath ? '' : `未检测到本机安装 ${def.name}` };
}

async function probeOllama(timeoutMs = 900) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: ac.signal });
    if (!res.ok) return { running: false, models: [] };
    const j = await res.json().catch(() => null);
    const list = Array.isArray(j?.models)
      ? j.models.map((m) => ({ id: String(m.name || ''), name: String(m.name || '') })).filter((m) => m.id)
      : [];
    return { running: true, models: list };
  } catch {
    return { running: false, models: [] };
  } finally {
    clearTimeout(timer);
  }
}

/** 扫描本机所有受支持的本地 Agent CLI（快速、无副作用，不主动拉起任何后台进程） */
async function scanLocalAgents({ force = false } = {}) {
  const isWin = process.platform === 'win32';
  if (isWin && force) cliDiscovery.readFreshWindowsPath(true);

  const ids = ['codebuddy', 'antigravity', 'claude', 'codex', 'gemini', 'ollama'];
  const [ollamaProbe, cbAlive] = await Promise.all([
    probeOllama(900),
    codebuddy.pingHealth(`http://127.0.0.1:${codebuddy.DEFAULT_PORT}`, 350).catch(() => null)
  ]);

  const rawList = ids.map((id) => {
    const def = CLI_DEFS[id];
    const cliPath = detectCliBinary(id, force);
    const cbRunning = id === 'codebuddy' && !!cbAlive;
    const installed = id === 'ollama'
      ? (!!cliPath || ollamaProbe.running)
      : (id === 'codebuddy' ? (!!cliPath || cbRunning) : !!cliPath);
    return { def, cliPath, cbRunning, installed };
  });

  const modelResults = await Promise.all(rawList.map(async (entry) => {
    const { def, installed } = entry;
    if (def.id === 'ollama') {
      return { live: ollamaProbe.models.length > 0, models: ollamaProbe.models.length ? ollamaProbe.models : def.defaultModels };
    }
    if (def.id === 'codebuddy') {
      return { live: false, models: def.defaultModels };
    }
    if (!installed) return { live: false, models: def.defaultModels };
    const mr = await getCliModels(def.id, { force }).catch(() => null);
    return {
      live: !!(mr && mr.live),
      models: (mr && Array.isArray(mr.models) && mr.models.length) ? mr.models : def.defaultModels
    };
  }));

  return rawList.map((entry, idx) => {
    const { def, cliPath, cbRunning, installed } = entry;
    const mr = modelResults[idx] || { live: false, models: def.defaultModels };
    return {
      id: def.id,
      name: def.name,
      baseUrl: def.baseUrl,
      transport: def.transport,
      installed,
      running: def.id === 'ollama' ? ollamaProbe.running : cbRunning,
      cliPath,
      models: mr.models,
      liveModels: !!mr.live,
      installCmd: def.installCmd,
      supportsVision: def.supportsVision
    };
  });
}

/** 将 OpenAI messages 扁平化为纯文本提示（同时检测是否含图片） */
function flattenMessages(messages) {
  const sysParts = [];
  const userParts = [];
  let hasImage = false;
  for (const m of (Array.isArray(messages) ? messages : [])) {
    if (!m) continue;
    const role = String(m.role || 'user');
    const chunks = [];
    if (typeof m.content === 'string') {
      if (m.content.trim()) chunks.push(m.content.trim());
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (!p) continue;
        if (p.type === 'text' && typeof p.text === 'string' && p.text.trim()) chunks.push(p.text.trim());
        else if (p.type === 'image_url') hasImage = true;
      }
    }
    if (!chunks.length) continue;
    const joined = chunks.join('\n');
    if (role === 'system') sysParts.push(joined);
    else userParts.push(joined);
  }
  const sysText = sysParts.length
    ? 'Follow these strict instructions (do NOT use tools or run commands, output ONLY the requested format):\n' + sysParts.join('\n\n')
    : '';
  const userText = userParts.join('\n\n') || 'OK';
  const fullPrompt = sysText ? `${sysText}\n\n---\n${userText}` : userText;
  return { sysText, userText, fullPrompt, hasImage };
}

function spawnCliProcess(binPath, args, opts = {}) {
  return cliDiscovery.spawnCli(binPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd: opts && opts.cwd ? opts.cwd : undefined,
    extraEnv: opts && opts.extraEnv ? opts.extraEnv : undefined
  });
}

const activeCliProcs = new Set();

function killProcTree(proc, sync = false) {
  if (!proc || !proc.pid) return;
  activeCliProcs.delete(proc);
  try {
    if (process.platform === 'win32') {
      if (sync) {
        try {
          execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 1500 });
        } catch {
          try { proc.kill(); } catch { /* ignore */ }
        }
      } else {
        const tk = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        tk.on('error', () => {});
      }
    } else {
      proc.kill('SIGTERM');
    }
  } catch { /* ignore */ }
}

function killAllActive(sync = false) {
  for (const proc of [...activeCliProcs]) {
    killProcTree(proc, sync);
  }
}

/** 通过无头 CLI（Claude Code / Codex / Gemini）执行一次对话 */
async function chatCli(cliId, messages, { model = '', effort = '', timeoutMs = 65000, onDelta = null } = {}) {
  const started = Date.now();
  const def = CLI_DEFS[cliId];
  if (!def || def.transport !== 'headless-cli') {
    return { ok: false, error: `不支持的本机 CLI：${cliId}`, ms: 0 };
  }

  const binPath = detectCliBinary(cliId, false) || detectCliBinary(cliId, true);
  if (!binPath) {
    return {
      ok: false,
      error: `未检测到本机安装 ${def.name}（安装命令：${def.installCmd}）`,
      ms: Date.now() - started
    };
  }

  const { fullPrompt, hasImage } = flattenMessages(messages);
  if (hasImage && !def.supportsVision) {
    return {
      ok: false,
      error: `${def.name} 无头命令行模式暂不支持直接传图，请在「多 Agent 分工协作」里为识图指定 CodeBuddy 或支持视觉的模型`,
      ms: Date.now() - started
    };
  }

  const wantModel = String(model || '').trim();
  const eff = String(effort || '').trim().toLowerCase();
  const rt = cliDiscovery.getCliRuntimeDirs();
  let args = [];
  let stdinPayload = fullPrompt;
  let spawnCwd = rt.emptyCwd;
  let extraEnv = null;

  if (cliId === 'antigravity') {
    const sec = Math.max(15, Math.ceil(timeoutMs / 1000));
    const resolved = resolveAntigravityRuntimeModel(wantModel, eff);
    args = [
      '--disable-slash-commands',
      '--agent', 'soundbin-fast',
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--print-timeout', `${sec}s`
    ];
    if (resolved.modelArg && resolved.modelArg !== 'auto') args.push('--model', resolved.modelArg);
    if (resolved.effortArg) args.push('--effort', resolved.effortArg);
    stdinPayload = JSON.stringify({ event: 'user', message: { content: fullPrompt } }) + '\n';
    spawnCwd = rt.agySlimCwd;
  } else if (cliId === 'claude') {
    args = [
      '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--tools=', '--strict-mcp-config', '--mcp-config', rt.emptyMcpPath,
      '--setting-sources', 'local',
      '--system-prompt', rt.slimSystemPrompt,
      '--no-session-persistence'
    ];
    if (wantModel && wantModel !== 'auto') args.push('--model', wantModel);
    const claudeEff = eff === 'xhigh' ? 'max' : (eff === 'minimal' ? 'low' : eff);
    if (['low', 'medium', 'high', 'max'].includes(claudeEff)) args.push('--effort', claudeEff);
  } else if (cliId === 'codex') {
    args = [
      'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json',
      '-c', 'mcp_servers={}',
      '-c', 'project_doc_max_bytes=0',
      '-c', `developer_instructions="${rt.slimSystemPrompt}"`
    ];
    if (wantModel && wantModel !== 'auto') args.push('-m', wantModel);
    const codexEff = eff === 'max' ? 'xhigh' : (eff === 'off' ? 'minimal' : eff);
    if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(codexEff)) args.push('-c', `model_reasoning_effort=${codexEff}`);
    args.push('-');
  } else if (cliId === 'gemini') {
    args = ['--output-format', 'json', '-e', 'none', '--allowed-mcp-server-names', '__none__'];
    if (wantModel && wantModel !== 'auto') args.push('-m', wantModel);
    args.push('-p', ' ');
    spawnCwd = rt.geminiSlimCwd;
    extraEnv = { GEMINI_SYSTEM_MD: rt.minimalSystemMdPath };
  }

  const isStreamingJson = cliId === 'antigravity' || cliId === 'claude' || cliId === 'codex';

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const proc = spawnCliProcess(binPath, args, { cwd: spawnCwd, extraEnv });
    activeCliProcs.add(proc);
    proc.stdin?.on('error', () => {});
    let stdoutBuf = '';
    const MAX_STDOUT_CHARS = 2 * 1024 * 1024;
    let stderrBuf = '';
    let lineBuf = '';
    let extractedText = '';
    let finalResultText = '';
    let cliErrorMsg = '';
    let usageObj = null;

    const timer = setTimeout(() => {
      killProcTree(proc);
      finish({ ok: false, error: `${def.name} 响应超时（${Math.round(timeoutMs / 1000)}s）`, ms: Date.now() - started });
    }, timeoutMs);

    const emitPiece = (piece) => {
      if (!piece) return;
      extractedText += piece;
      if (typeof onDelta === 'function') {
        try { onDelta(piece); } catch { /* ignore */ }
      }
    };

    const parseJsonLine = (line) => {
      const s = line.trim();
      if (!s || s[0] !== '{') return;
      let ev;
      try { ev = JSON.parse(s); } catch { return; }

      if (cliId === 'antigravity') {
        if (ev.event === 'step_update' && ev.step_update) {
          const su = ev.step_update;
          if (su.step_type === 'agent_response' && typeof su.text_delta === 'string' && su.text_delta) {
            emitPiece(su.text_delta);
          }
        } else if (ev.event === 'result' && ev.result) {
          const res = ev.result;
          if (res.status === 'ERROR' && res.error) {
            cliErrorMsg = String(res.error);
          }
          if (typeof res.response === 'string' && res.response.trim()) {
            finalResultText = res.response;
          }
          if (res.usage && typeof res.usage === 'object') {
            usageObj = {
              prompt_tokens: Number(res.usage.input_tokens) || 0,
              completion_tokens: Number(res.usage.output_tokens) || 0,
              total_tokens: Number(res.usage.total_tokens) || ((Number(res.usage.input_tokens) || 0) + (Number(res.usage.output_tokens) || 0))
            };
          }
        }
      } else if (cliId === 'claude') {
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          emitPiece(ev.delta.text);
        } else if (ev.type === 'stream_event' && ev.event?.type === 'content_block_delta' && ev.event?.delta?.type === 'text_delta' && ev.event.delta.text) {
          emitPiece(ev.event.delta.text);
        } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          const txt = ev.message.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('');
          if (txt && !extractedText) emitPiece(txt);
        } else if (ev.type === 'result') {
          if (ev.is_error && ev.result) cliErrorMsg = String(ev.result);
          else if (typeof ev.result === 'string' && ev.result.trim()) finalResultText = ev.result;
          if (ev.usage && typeof ev.usage === 'object') {
            const pt = Number(ev.usage.input_tokens) || 0;
            const ct = Number(ev.usage.output_tokens) || 0;
            usageObj = { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct };
          }
        }
      } else if (cliId === 'codex') {
        if (ev.type === 'item.completed' && ev.item) {
          const txt = typeof ev.item.text === 'string'
            ? ev.item.text
            : (Array.isArray(ev.item.content) ? ev.item.content.map((c) => c?.text || '').join('') : '');
          if (txt && (ev.item.type === 'agent_message' || ev.item.type === 'message')) {
            emitPiece(txt);
          }
        } else if (typeof ev.delta === 'string' && ev.delta) {
          emitPiece(ev.delta);
        } else if (ev.type === 'turn.completed' && ev.usage) {
          const pt = Number(ev.usage.input_tokens) || 0;
          const ct = Number(ev.usage.output_tokens) || 0;
          usageObj = { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct };
        } else if (ev.type === 'error' && ev.message) {
          cliErrorMsg = String(ev.message);
        }
      }
    };

    proc.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      if (stdoutBuf.length < MAX_STDOUT_CHARS) stdoutBuf += s.slice(0, MAX_STDOUT_CHARS - stdoutBuf.length);
      if (isStreamingJson) {
        lineBuf += s;
        let nl;
        while ((nl = lineBuf.indexOf('\n')) >= 0) {
          parseJsonLine(lineBuf.slice(0, nl));
          lineBuf = lineBuf.slice(nl + 1);
        }
      }
    });

    proc.stderr.on('data', (chunk) => {
      stderrBuf = (stderrBuf + chunk.toString('utf8')).slice(-1500);
    });

    proc.on('error', (err) => {
      activeCliProcs.delete(proc);
      finish({ ok: false, error: `启动 ${def.name} 失败：${err.message || err}`, ms: Date.now() - started });
    });

    proc.on('close', (code) => {
      activeCliProcs.delete(proc);
      if (lineBuf.trim() && isStreamingJson) parseJsonLine(lineBuf);

      let outText = extractedText || finalResultText;
      if (!outText && cliId === 'gemini') {
        const trimmed = stdoutBuf.trim();
        const tryParseGemini = (raw) => {
          const j = JSON.parse(raw);
          if (j?.stats?.models) {
            let pt = 0; let ct = 0;
            for (const st of Object.values(j.stats.models)) {
              pt += Number(st?.tokens?.prompt) || 0;
              ct += Number(st?.tokens?.candidates) || 0;
            }
            if (pt || ct) usageObj = { prompt_tokens: pt, completion_tokens: ct, total_tokens: pt + ct };
          }
          return typeof j.response === 'string' ? j.response : (typeof j.text === 'string' ? j.text : '');
        };
        try {
          outText = tryParseGemini(trimmed);
        } catch {
          const idx = trimmed.indexOf('{');
          if (idx >= 0) {
            try { outText = tryParseGemini(trimmed.slice(idx)); } catch { /* fall through */ }
          }
          if (!outText) outText = trimmed;
        }
        if (outText && typeof onDelta === 'function') {
          try { onDelta(outText); } catch { /* ignore */ }
        }
      } else if (!outText && !cliErrorMsg && stdoutBuf.trim() && code === 0) {
        outText = stdoutBuf.trim();
        if (typeof onDelta === 'function') {
          try { onDelta(outText); } catch { /* ignore */ }
        }
      }

      if (outText && outText.trim()) {
        if (!extractedText && finalResultText && typeof onDelta === 'function') {
          try { onDelta(outText); } catch { /* ignore */ }
        }
        finish({
          ok: true,
          text: outText,
          ms: Date.now() - started,
          streamed: typeof onDelta === 'function',
          provider: cliId,
          model: wantModel || def.defaultModels[0]?.id || '',
          usage: usageObj
        });
      } else {
        const errHint = cliErrorMsg.trim().slice(0, 260) || stderrBuf.trim().slice(0, 260) || `退出码 ${code}`;
        finish({
          ok: false,
          error: `${def.name} 未返回内容（请确认已在本机终端登录）：${errHint}`,
          ms: Date.now() - started
        });
      }
    });

    try {
      proc.stdin.write(stdinPayload, 'utf8');
      proc.stdin.end();
    } catch { /* ignore */ }
  });
}

module.exports = {
  CLI_DEFS,
  isCliUrl,
  cliIdFromUrl,
  detectCliBinary,
  getCliModels,
  scanLocalAgents,
  chatCli,
  killAllActive
};
