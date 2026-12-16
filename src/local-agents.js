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
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');
const codebuddy = require('./codebuddy');

let cachedFreshPath = '';
let cachedFreshPathAt = 0;

function readFreshWindowsPath(force = false) {
  if (process.platform !== 'win32') return process.env.PATH || '';
  if (!force && cachedFreshPath && Date.now() - cachedFreshPathAt < 60000) return cachedFreshPath;
  const parts = [];
  const regKeys = [
    'HKCU\\Environment',
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment'
  ];
  for (const key of regKeys) {
    try {
      const out = execFileSync('reg', ['query', key, '/v', 'Path'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 2500
      });
      const m = out.match(/Path\s+REG_(?:EXPAND_)?SZ\s+(.+)/i);
      if (m && m[1]) {
        const expanded = m[1].trim().replace(/%([^%]+)%/g, (_a, name) => process.env[name] || `%${name}%`);
        parts.push(expanded);
      }
    } catch { /* ignore */ }
  }
  if (process.env.PATH) parts.push(process.env.PATH);
  cachedFreshPath = parts.join(';');
  cachedFreshPathAt = Date.now();
  return cachedFreshPath;
}

function getSearchDirs(extraDirs = [], force = false) {
  const isWin = process.platform === 'win32';
  const rawPath = readFreshWindowsPath(force);
  const dirs = rawPath.split(isWin ? ';' : ':').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);
  if (isWin) {
    const appData = process.env.APPDATA || '';
    const localApp = process.env.LOCALAPPDATA || '';
    const userProfile = process.env.USERPROFILE || '';
    const common = [
      ...extraDirs,
      appData ? path.join(appData, 'npm') : '',
      localApp ? path.join(localApp, 'Programs', 'nodejs') : '',
      userProfile ? path.join(userProfile, '.local', 'bin') : '',
      userProfile ? path.join(userProfile, '.cargo', 'bin') : ''
    ];
    for (const d of common) if (d && !dirs.includes(d)) dirs.push(d);
  } else {
    for (const d of extraDirs) if (d && !dirs.includes(d)) dirs.push(d);
  }
  return dirs;
}

function findBinary(names, extraDirs = [], force = false) {
  const dirs = getSearchDirs(extraDirs, force);
  for (const d of dirs) {
    for (const n of names) {
      const full = path.join(d, n);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
      } catch { /* ignore */ }
    }
  }
  return '';
}

const CLI_DEFS = {
  codebuddy: {
    id: 'codebuddy',
    name: 'CodeBuddy CLI',
    baseUrl: `codebuddy://127.0.0.1:${codebuddy.DEFAULT_PORT}`,
    transport: 'codebuddy-http',
    winBins: ['codebuddy.cmd', 'cbc.cmd', 'codebuddy.exe'],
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
  claude: {
    id: 'claude',
    name: 'Claude Code CLI',
    baseUrl: 'cli://claude',
    transport: 'headless-cli',
    winBins: ['claude.cmd', 'claude.exe'],
    unixBins: ['claude'],
    extraDirs: [],
    defaultModels: [
      { id: 'sonnet', name: 'Claude Sonnet (默认)' },
      { id: 'haiku', name: 'Claude Haiku (快速)' },
      { id: 'opus', name: 'Claude Opus (旗舰)' }
    ],
    installCmd: 'npm i -g @anthropic-ai/claude-code',
    supportsVision: false
  },
  codex: {
    id: 'codex',
    name: 'Codex CLI',
    baseUrl: 'cli://codex',
    transport: 'headless-cli',
    winBins: ['codex.cmd', 'codex.exe'],
    unixBins: ['codex'],
    extraDirs: [],
    defaultModels: [
      { id: 'gpt-5.3-codex', name: 'GPT-5.3 Codex' },
      { id: 'gpt-5-codex', name: 'GPT-5 Codex' },
      { id: 'o4-mini', name: 'o4-mini' }
    ],
    installCmd: 'npm i -g @openai/codex',
    supportsVision: false
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    baseUrl: 'cli://gemini',
    transport: 'headless-cli',
    winBins: ['gemini.cmd', 'gemini.exe'],
    unixBins: ['gemini'],
    extraDirs: [],
    defaultModels: [
      { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' },
      { id: 'gemini-2.5-pro', name: 'Gemini 2.5 Pro' }
    ],
    installCmd: 'npm i -g @google/gemini-cli',
    supportsVision: false
  },
  ollama: {
    id: 'ollama',
    name: 'Ollama（本地）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    transport: 'local-http',
    winBins: ['ollama.exe'],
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
  return /^cli:\/\/(claude|codex|gemini)$/i.test(String(baseUrl || '').trim());
}

function cliIdFromUrl(baseUrl) {
  const m = String(baseUrl || '').trim().match(/^cli:\/\/(claude|codex|gemini)$/i);
  return m ? m[1].toLowerCase() : '';
}

function detectCliBinary(id, force = false) {
  const def = CLI_DEFS[id];
  if (!def) return '';
  if (id === 'codebuddy') return codebuddy.detectCli(force);
  const bins = process.platform === 'win32' ? def.winBins : def.unixBins;
  return findBinary(bins, def.extraDirs, force);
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
  if (isWin && force) readFreshWindowsPath(true);

  const ollamaProbe = await probeOllama(900);
  const out = [];
  for (const id of ['codebuddy', 'claude', 'codex', 'gemini', 'ollama']) {
    const def = CLI_DEFS[id];
    const cliPath = detectCliBinary(id, force);
    const installed = id === 'ollama' ? (!!cliPath || ollamaProbe.running) : !!cliPath;
    const models = id === 'ollama' && ollamaProbe.models.length
      ? ollamaProbe.models
      : def.defaultModels;
    out.push({
      id: def.id,
      name: def.name,
      baseUrl: def.baseUrl,
      transport: def.transport,
      installed,
      running: id === 'ollama' ? ollamaProbe.running : false,
      cliPath,
      models,
      installCmd: def.installCmd,
      supportsVision: def.supportsVision
    });
  }
  return out;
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

function spawnCliProcess(binPath, args) {
  const env = { ...process.env };
  if (process.platform === 'win32') {
    env.PATH = path.dirname(binPath) + ';' + readFreshWindowsPath(false);
  }
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
    return spawn('cmd.exe', ['/c', binPath, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env
    });
  }
  return spawn(binPath, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env
  });
}

function killProcTree(proc) {
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      proc.kill('SIGTERM');
    }
  } catch { /* ignore */ }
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
  let args = [];
  if (cliId === 'claude') {
    args = ['-p', '--output-format', 'stream-json', '--verbose', '--tools', '', '--no-session-persistence'];
    if (wantModel && wantModel !== 'auto') args.push('--model', wantModel);
    if (['low', 'medium', 'high', 'max'].includes(eff)) args.push('--effort', eff);
  } else if (cliId === 'codex') {
    args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--json'];
    if (wantModel && wantModel !== 'auto') args.push('-m', wantModel);
    if (['minimal', 'low', 'medium', 'high', 'xhigh'].includes(eff)) args.push('-c', `model_reasoning_effort=${eff}`);
    args.push('-');
  } else if (cliId === 'gemini') {
    args = ['-p', '', '--output-format', 'json'];
    if (wantModel && wantModel !== 'auto') args.push('-m', wantModel);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(res);
    };

    const proc = spawnCliProcess(binPath, args);
    let stdoutBuf = '';
    let stderrBuf = '';
    let lineBuf = '';
    let extractedText = '';
    let finalResultText = '';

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
      if (cliId === 'claude') {
        if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && ev.delta.text) {
          emitPiece(ev.delta.text);
        } else if (ev.type === 'assistant' && Array.isArray(ev.message?.content)) {
          const txt = ev.message.content.filter((c) => c && c.type === 'text').map((c) => c.text || '').join('');
          if (txt && !extractedText) emitPiece(txt);
        } else if (ev.type === 'result' && typeof ev.result === 'string' && ev.result.trim()) {
          finalResultText = ev.result;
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
        }
      }
    };

    proc.stdout.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      stdoutBuf += s;
      if (cliId === 'claude' || cliId === 'codex') {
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
      finish({ ok: false, error: `启动 ${def.name} 失败：${err.message || err}`, ms: Date.now() - started });
    });

    proc.on('close', (code) => {
      if (lineBuf.trim() && (cliId === 'claude' || cliId === 'codex')) parseJsonLine(lineBuf);

      let outText = extractedText || finalResultText;
      if (!outText && cliId === 'gemini') {
        const trimmed = stdoutBuf.trim();
        try {
          const j = JSON.parse(trimmed);
          outText = typeof j.response === 'string' ? j.response
            : (typeof j.text === 'string' ? j.text : '');
        } catch {
          const idx = trimmed.indexOf('{');
          if (idx >= 0) {
            try {
              const j = JSON.parse(trimmed.slice(idx));
              outText = typeof j.response === 'string' ? j.response : (typeof j.text === 'string' ? j.text : '');
            } catch { /* fall through */ }
          }
          if (!outText) outText = trimmed;
        }
        if (outText && typeof onDelta === 'function') {
          try { onDelta(outText); } catch { /* ignore */ }
        }
      } else if (!outText && stdoutBuf.trim() && code === 0) {
        outText = stdoutBuf.trim();
        if (typeof onDelta === 'function') {
          try { onDelta(outText); } catch { /* ignore */ }
        }
      }

      if (outText && outText.trim()) {
        finish({
          ok: true,
          text: outText,
          ms: Date.now() - started,
          streamed: typeof onDelta === 'function',
          provider: cliId,
          model: wantModel || def.defaultModels[0]?.id || ''
        });
      } else {
        const errHint = stderrBuf.trim().slice(0, 260) || `退出码 ${code}`;
        finish({
          ok: false,
          error: `${def.name} 未返回内容（请确认已在本机终端登录）：${errHint}`,
          ms: Date.now() - started
        });
      }
    });

    try {
      proc.stdin.write(fullPrompt, 'utf8');
      proc.stdin.end();
    } catch { /* ignore */ }
  });
}

module.exports = {
  CLI_DEFS,
  isCliUrl,
  cliIdFromUrl,
  detectCliBinary,
  scanLocalAgents,
  chatCli
};
