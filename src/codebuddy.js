'use strict';

/* ==========================================================================
   codebuddy.js — 3.6.0 本机 CodeBuddy CLI HTTP API 桥接（零依赖）
   - 自动发现本机 codebuddy CLI（自动刷新 Windows 注册表 PATH，无需重启系统）
   - 自动复用或按需拉起 `codebuddy --serve --port <port> --host 127.0.0.1
     --auth none --tools "" --no-session-persistence --permission-mode dontAsk`
   - 通过 ACP JSON-RPC + SSE (`/api/v1/acp`) 实现：
     1) 实时读取当前账号可用的全部内置模型列表
     2) 单账号按调用实时切换模型 (`session/new` + `session/set_model`)，零上下文串扰
     3) 支持多模态图片块 (`type: "image"`) 与流式逐块回调 (`agent_message_chunk`)
     4) 串行队列保护，防止并发请求在同一 server 上相互覆盖会话
   ========================================================================== */

const fs = require('node:fs');
const path = require('node:path');
const { spawn, execFileSync } = require('node:child_process');

const DEFAULT_PORT = 18765;
const REQ_HEADERS = { 'X-CodeBuddy-Request': '1' };

let managedProc = null;
let managedPort = 0;
let cachedCliPath = null;
let cachedModels = null;
let cachedModelsAt = 0;
let rpcSeq = 1;

// 串行队列：单 codebuddy --serve 实例一次只跑一个活跃 ACP session turn
let queueTail = Promise.resolve();
function enqueue(fn) {
  const run = queueTail.then(fn, fn);
  queueTail = run.then(() => {}, () => {});
  return run;
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 解析 codebuddy://host:port 或 http://host:port，默认 127.0.0.1:18765 */
function parseTarget(baseUrl) {
  const raw = String(baseUrl || '').trim();
  if (!raw || /^codebuddy:\/\/?$/i.test(raw)) {
    return { origin: `http://127.0.0.1:${DEFAULT_PORT}`, host: '127.0.0.1', port: DEFAULT_PORT, autoSpawn: true };
  }
  const normalized = raw.replace(/^codebuddy:\/\//i, 'http://').replace(/\/+$/, '');
  try {
    const u = new URL(/^https?:\/\//i.test(normalized) ? normalized : 'http://' + normalized);
    const host = u.hostname || '127.0.0.1';
    const port = Number(u.port) || (u.protocol === 'https:' ? 443 : DEFAULT_PORT);
    const local = host === '127.0.0.1' || host === 'localhost';
    return { origin: `${u.protocol}//${host}:${port}`, host, port, autoSpawn: local };
  } catch {
    return { origin: `http://127.0.0.1:${DEFAULT_PORT}`, host: '127.0.0.1', port: DEFAULT_PORT, autoSpawn: true };
  }
}

/** 从 Windows 注册表读取最新 PATH，避免 Electron 继承旧进程环境变量找不到新装 CLI */
function readFreshWindowsPath() {
  if (process.platform !== 'win32') return process.env.PATH || '';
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
  return parts.join(';');
}

function detectCli(force = false) {
  if (!force && cachedCliPath !== null) return cachedCliPath;
  const isWin = process.platform === 'win32';
  const names = isWin ? ['codebuddy.cmd', 'cbc.cmd', 'codebuddy.exe'] : ['codebuddy', 'cbc'];
  const freshPath = readFreshWindowsPath();
  const dirs = freshPath.split(isWin ? ';' : ':').map((s) => s.trim().replace(/^"|"$/g, '')).filter(Boolean);

  if (isWin) {
    const appData = process.env.APPDATA || '';
    const localApp = process.env.LOCALAPPDATA || '';
    const extras = [
      'D:\\Tools\\codebuddy-cli',
      'C:\\Tools\\codebuddy-cli',
      appData ? path.join(appData, 'npm') : '',
      localApp ? path.join(localApp, 'Programs', 'nodejs') : ''
    ];
    for (const d of extras) if (d && !dirs.includes(d)) dirs.push(d);
  }

  for (const d of dirs) {
    for (const n of names) {
      const full = path.join(d, n);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          cachedCliPath = full;
          return full;
        }
      } catch { /* ignore */ }
    }
  }
  cachedCliPath = '';
  return '';
}

async function pingHealth(origin, timeoutMs = 1500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(origin + '/api/v1/health', { headers: REQ_HEADERS, signal: ac.signal });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null);
    return j && j.data ? j.data : { status: 'ok' };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function ensureServer(baseUrl) {
  const target = parseTarget(baseUrl);
  const alive = await pingHealth(target.origin, 1200);
  if (alive) return { ok: true, origin: target.origin, port: target.port, managed: managedPort === target.port && !!managedProc };

  if (!target.autoSpawn) {
    return { ok: false, error: `无法连接到 CodeBuddy HTTP 服务 (${target.origin})` };
  }

  const cli = detectCli(false) || detectCli(true);
  if (!cli) {
    return {
      ok: false,
      error: '未检测到本机 codebuddy CLI。请先安装并登录 @tencent-ai/codebuddy-code，或手动启动 codebuddy --serve --port 18765 --auth none。'
    };
  }

  // 若旧托管进程在别的端口，先停掉再起
  if (managedProc && managedPort !== target.port) {
    stopServer();
  }

  if (!managedProc) {
    const env = { ...process.env };
    if (process.platform === 'win32') {
      const freshPath = readFreshWindowsPath();
      const cliDir = path.dirname(cli);
      env.PATH = cliDir + ';' + freshPath;
    }
    const args = [
      '--serve',
      '--port', String(target.port),
      '--host', '127.0.0.1',
      '--auth', 'none',
      '--tools', '',
      '--no-session-persistence',
      '--permission-mode', 'dontAsk'
    ];
    let proc;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(cli)) {
      proc = spawn('cmd.exe', ['/c', cli, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env
      });
    } else {
      proc = spawn(cli, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        env
      });
    }
    let stderrTail = '';
    proc.stderr?.on('data', (d) => {
      stderrTail = (stderrTail + d.toString()).slice(-1200);
    });
    proc.on('exit', () => {
      if (managedProc === proc) {
        managedProc = null;
        managedPort = 0;
      }
    });
    managedProc = proc;
    managedPort = target.port;

    for (let i = 0; i < 45; i++) {
      if (!managedProc || managedProc.exitCode !== null) {
        return { ok: false, error: 'CodeBuddy 本地服务启动失败：' + (stderrTail.trim() || '进程提前退出') };
      }
      const h = await pingHealth(target.origin, 1000);
      if (h) return { ok: true, origin: target.origin, port: target.port, managed: true };
      await sleep(250);
    }
    return { ok: false, error: 'CodeBuddy 本地服务启动超时，请确认已在本机终端完成 codebuddy 登录。' };
  }

  for (let i = 0; i < 20; i++) {
    const h = await pingHealth(target.origin, 1000);
    if (h) return { ok: true, origin: target.origin, port: target.port, managed: true };
    await sleep(250);
  }
  return { ok: false, error: `CodeBuddy 本地服务未就绪 (${target.origin})` };
}

function stopServer() {
  const proc = managedProc;
  managedProc = null;
  managedPort = 0;
  if (!proc || !proc.pid) return;
  try {
    if (process.platform === 'win32') {
      spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
    } else {
      proc.kill('SIGTERM');
    }
  } catch { /* ignore */ }
}

async function acpRpc(origin, connId, method, params, { onDelta = null, timeoutMs = 60000 } = {}) {
  const id = rpcSeq++;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error('timeout')), timeoutMs);
  try {
    const res = await fetch(origin + '/api/v1/acp', {
      method: 'POST',
      signal: ac.signal,
      headers: {
        ...REQ_HEADERS,
        'Content-Type': 'application/json',
        'Accept': 'application/json, text/event-stream',
        'acp-connection-id': connId
      },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params })
    });
    if (!res.ok) {
      const errTxt = await res.text().catch(() => '');
      throw new Error(`HTTP ${res.status}: ${errTxt.slice(0, 300)}`);
    }
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json') || !res.body || typeof res.body.getReader !== 'function') {
      const j = await res.json();
      if (j.error) throw new Error(j.error.data?.details || j.error.message || JSON.stringify(j.error));
      return { result: j.result ?? j, text: '' };
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder('utf-8');
    let buf = '';
    let text = '';
    let rpcResult = null;
    let rpcError = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === '[DONE]') continue;
        try {
          const msg = JSON.parse(payload);
          if (msg.method === 'session/update') {
            const upd = msg.params?.update;
            if (upd?.sessionUpdate === 'agent_message_chunk' && upd.content?.type === 'text') {
              const piece = upd.content.text || '';
              if (piece) {
                text += piece;
                if (typeof onDelta === 'function') onDelta(piece);
              }
            }
          } else if (msg.id === id) {
            if (msg.error) rpcError = msg.error;
            else rpcResult = msg.result;
            try { await reader.cancel(); } catch { /* ignore */ }
            break;
          }
        } catch { /* ignore non-json SSE line */ }
      }
      if (rpcResult !== null || rpcError !== null) break;
    }
    if (rpcError) {
      throw new Error(rpcError.data?.details || rpcError.message || JSON.stringify(rpcError));
    }
    return { result: rpcResult, text };
  } finally {
    clearTimeout(timer);
  }
}

async function openConnection(origin) {
  const r = await fetch(origin + '/api/v1/acp/connect', {
    method: 'POST',
    headers: { ...REQ_HEADERS, 'Content-Type': 'application/json' },
    body: '{}'
  });
  if (!r.ok) throw new Error(`ACP connect HTTP ${r.status}`);
  const d = await r.json();
  const connId = d.connectionId;
  if (!connId) throw new Error('ACP connect 未返回 connectionId');
  await acpRpc(origin, connId, 'initialize', {
    protocolVersion: 1,
    clientInfo: { name: 'SoundBin', version: '3.6.0' },
    clientCapabilities: {}
  }, { timeoutMs: 12000 });
  return connId;
}

async function closeConnection(origin, connId) {
  if (!connId) return;
  try {
    await fetch(origin + '/api/v1/acp', {
      method: 'DELETE',
      headers: { ...REQ_HEADERS, 'acp-connection-id': connId }
    });
  } catch { /* ignore */ }
}

/** 将 OpenAI chat/completions messages 转成 ACP prompt 块（同时原生支持图片 base64 识图） */
function messagesToAcpPrompt(messages) {
  const sysParts = [];
  const blocks = [];
  const list = Array.isArray(messages) ? messages : [];

  for (const m of list) {
    if (!m) continue;
    const role = String(m.role || 'user');
    if (role === 'system') {
      if (typeof m.content === 'string' && m.content.trim()) sysParts.push(m.content.trim());
      continue;
    }
    const prefix = list.length > 2 && role === 'assistant' ? '[Assistant]\n' : '';
    if (typeof m.content === 'string') {
      if (m.content.trim()) blocks.push({ type: 'text', text: prefix + m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part) continue;
        if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
          blocks.push({ type: 'text', text: prefix + part.text });
        } else if (part.type === 'image_url') {
          const url = typeof part.image_url === 'string' ? part.image_url : (part.image_url?.url || '');
          const dm = String(url).match(/^data:([^;]+);base64,(.+)$/i);
          if (dm) {
            blocks.push({ type: 'image', mimeType: dm[1], data: dm[2] });
          }
        }
      }
    }
  }

  const prompt = [];
  if (sysParts.length) {
    prompt.push({
      type: 'text',
      text: 'Follow these strict instructions (do not invoke tools, answer directly as requested):\n' + sysParts.join('\n\n')
    });
  }
  prompt.push(...blocks);
  if (!prompt.length) prompt.push({ type: 'text', text: 'OK' });
  return prompt;
}

const EFFORT_SCALE = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function normalizeCbModel(m) {
  const id = String(m?.modelId || m?.id || '').trim();
  if (!id) return null;
  const meta = m?._meta && typeof m._meta === 'object' ? m._meta : {};
  const effortOptions = Array.isArray(meta.effortOptions)
    ? meta.effortOptions
      .map((o) => ({ value: String(o?.value || '').trim(), name: String(o?.name || o?.value || '').trim() }))
      .filter((o) => o.value)
    : [];
  const creditsStr = String(meta.credits || m?.description || '').trim();
  return {
    id,
    name: String(m?.name || id),
    description: creditsStr,
    credits: creditsStr,
    supportsImages: meta.supportsImages !== false,
    supportsReasoning: !!meta.supportsReasoning,
    maxInputTokens: Number(meta.maxInputTokens) || 0,
    effortOptions
  };
}

function resolveEffortForModel(wantEffort, modelObj) {
  const eff = String(wantEffort || '').trim().toLowerCase();
  if (!eff || eff === 'auto') return '';
  const opts = Array.isArray(modelObj?.effortOptions) ? modelObj.effortOptions.map((o) => String(o.value || '').toLowerCase()).filter(Boolean) : [];
  if (!opts.length) {
    if (eff === 'off' || eff === 'minimal') return 'low';
    return EFFORT_SCALE.includes(eff) ? eff : '';
  }
  if (opts.includes(eff)) return eff;
  const wantIdx = EFFORT_SCALE.indexOf(eff);
  if (wantIdx < 0) return '';
  let best = opts[0];
  let bestDist = 99;
  for (const o of opts) {
    const oi = EFFORT_SCALE.indexOf(o);
    if (oi < 0) continue;
    const d = Math.abs(oi - wantIdx);
    if (d < bestDist || (d === bestDist && wantIdx <= 2 && oi < EFFORT_SCALE.indexOf(best))) {
      bestDist = d;
      best = o;
    }
  }
  return best;
}

async function fetchSessionCost(origin, sessionId) {
  if (!origin || !sessionId) return null;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 2500);
  try {
    const res = await fetch(`${origin}/api/v1/sessions/${encodeURIComponent(sessionId)}/cost`, {
      headers: REQ_HEADERS,
      signal: ac.signal
    });
    if (!res.ok) return null;
    const j = await res.json().catch(() => null);
    const total = j?.data?.total || j?.total;
    if (!total) return null;
    const u = total.usage || {};
    const inputTokens = Number(u.inputTokens) || 0;
    const outputTokens = Number(u.outputTokens) || 0;
    const cacheReadTokens = Number(u.cacheReadTokens) || 0;
    const cacheWriteTokens = Number(u.cacheWriteTokens) || 0;
    return {
      credits: Number.isFinite(Number(total.credits)) ? Number(total.credits) : 0,
      hasCredits: !!total.hasCredits,
      modelCalls: Number(total.modelCalls) || 1,
      usage: {
        inputTokens,
        outputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens
      }
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 探测 CodeBuddy CLI 状态 + 拉取当前账号可用模型列表（含积分倍率与思考强度档位） */
async function getStatusAndModels(baseUrl, { forceRefresh = false } = {}) {
  const cliPath = detectCli(forceRefresh);
  const target = parseTarget(baseUrl);
  const srv = await ensureServer(target.origin);
  if (!srv.ok) {
    return {
      ok: false,
      installed: !!cliPath,
      cliPath,
      running: false,
      origin: target.origin,
      models: cachedModels || [],
      error: srv.error
    };
  }

  if (!forceRefresh && cachedModels && cachedModels.length && Date.now() - cachedModelsAt < 300000) {
    return {
      ok: true,
      installed: !!cliPath,
      cliPath,
      running: true,
      managed: !!srv.managed,
      origin: srv.origin,
      models: cachedModels
    };
  }

  return enqueue(async () => {
    let connId = '';
    try {
      connId = await openConnection(srv.origin);
      const s = await acpRpc(srv.origin, connId, 'session/new', { cwd: process.cwd(), mcpServers: [] }, { timeoutMs: 15000 });
      const rawModels = s.result?.models?.availableModels || [];
      const models = rawModels.map(normalizeCbModel).filter(Boolean);
      const currentModelId = String(s.result?.models?.currentModelId || (models[0] ? models[0].id : ''));
      if (models.length) {
        cachedModels = models;
        cachedModelsAt = Date.now();
      }
      return {
        ok: true,
        installed: !!cliPath,
        cliPath,
        running: true,
        managed: !!srv.managed,
        origin: srv.origin,
        currentModelId,
        models
      };
    } catch (err) {
      return {
        ok: false,
        installed: !!cliPath,
        cliPath,
        running: true,
        origin: srv.origin,
        models: cachedModels || [],
        error: String(err && err.message ? err.message : err)
      };
    } finally {
      await closeConnection(srv.origin, connId);
    }
  });
}

/** 通过 CodeBuddy 本地 HTTP ACP 执行一次对话（支持指定任意内置模型 + 思考强度 + 多模态图片 + 流式回调 + 实时积分账本） */
async function chat(messages, { baseUrl = '', model = '', effort = '', timeoutMs = 65000, onDelta = null } = {}) {
  const started = Date.now();
  const srv = await ensureServer(baseUrl);
  if (!srv.ok) {
    return { ok: false, error: srv.error, ms: Date.now() - started };
  }

  return enqueue(async () => {
    let connId = '';
    try {
      connId = await openConnection(srv.origin);
      const s = await acpRpc(srv.origin, connId, 'session/new', { cwd: process.cwd(), mcpServers: [] }, { timeoutMs: 15000 });
      const sessionId = s.result?.sessionId;
      if (!sessionId) throw new Error('CodeBuddy session/new 未返回 sessionId');

      const avail = (s.result?.models?.availableModels || []).map(normalizeCbModel).filter(Boolean);
      if (avail.length && !cachedModels) {
        cachedModels = avail;
        cachedModelsAt = Date.now();
      }

      const wantModel = String(model || '').trim();
      const activeModelId = (wantModel && wantModel !== 'auto') ? wantModel : String(s.result?.models?.currentModelId || '');
      if (wantModel && wantModel !== 'auto' && wantModel !== s.result?.models?.currentModelId) {
        await acpRpc(srv.origin, connId, 'session/set_model', { sessionId, modelId: wantModel }, { timeoutMs: 12000 });
      }

      const modelMeta = avail.find((m) => m.id === activeModelId) || (cachedModels || []).find((m) => m.id === activeModelId) || null;
      const mappedEffort = resolveEffortForModel(effort, modelMeta);
      if (mappedEffort) {
        await acpRpc(srv.origin, connId, 'session/set_config_option', {
          sessionId,
          configId: 'thought_level',
          value: mappedEffort
        }, { timeoutMs: 8000 }).catch(() => {});
      }

      const prompt = messagesToAcpPrompt(messages);
      const r = await acpRpc(srv.origin, connId, 'session/prompt', { sessionId, prompt }, { onDelta, timeoutMs });
      const costInfo = await fetchSessionCost(srv.origin, sessionId);
      const outText = String(r.text || '').trim();
      if (!outText) {
        const reason = r.result?.errorMessage || r.result?.stopReason || '空返回';
        return { ok: false, error: `CodeBuddy 未返回内容（${reason}）`, ms: Date.now() - started };
      }
      return {
        ok: true,
        text: r.text,
        ms: Date.now() - started,
        streamed: typeof onDelta === 'function',
        provider: 'codebuddy',
        model: activeModelId,
        effort: mappedEffort || '',
        credits: costInfo ? costInfo.credits : null,
        hasCredits: costInfo ? costInfo.hasCredits : false,
        usage: costInfo ? costInfo.usage : null
      };
    } catch (err) {
      const msg = String(err && err.message ? err.message : err);
      const timedOut = /timeout|abort/i.test(msg);
      return {
        ok: false,
        error: timedOut ? 'CodeBuddy 请求超时，请重试或换更快的 Flash 模型' : ('CodeBuddy 调用失败：' + msg),
        ms: Date.now() - started
      };
    } finally {
      await closeConnection(srv.origin, connId);
    }
  });
}

function isCodeBuddyUrl(baseUrl) {
  return /^codebuddy:\/\//i.test(String(baseUrl || '').trim());
}

module.exports = {
  DEFAULT_PORT,
  detectCli,
  parseTarget,
  isCodeBuddyUrl,
  ensureServer,
  stopServer,
  getStatusAndModels,
  chat
};
