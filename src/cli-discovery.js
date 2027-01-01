'use strict';

/* ==========================================================================
   cli-discovery.js — 3.6.2 全生态本机 Agent CLI 统一自动发现引擎（零依赖）
   覆盖：
   - 实时系统/用户 PATH（Windows 自动刷新注册表 HKCU/HKLM Path，macOS 自动补 Homebrew/local）
   - WorkBuddy / CodeBuddy 私有隔离运行时（~/.workbuddy/binaries/node/versions/* 等）
   - Claude Code / Codex / Gemini / Ollama 官方独立安装目录（~/.local/bin、~/.claude/local 等）
   - 全部 Node 版本管理器与包管理器全局目录：
     npm（含 ~/.npmrc 自定义 prefix）、pnpm、yarn、bun、volta、
     nvm / nvm-windows / nvm-desktop、fnm、mise、asdf、proto、n、
     scoop、chocolatey、winget、cargo、Homebrew
   - 启动 CLI 时自动将二进制所在目录（及内置 node.exe 目录）前置注入 PATH，
     即使用户电脑未安装全局 Node.js 也能直接运行隔离目录内的 .cmd / 脚本。
   ========================================================================== */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');

let cachedFreshPath = '';
let cachedFreshPathAt = 0;
let cachedDirs = null;
let cachedDirsAt = 0;

function compareVerDesc(a, b) {
  const pa = String(a || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10));
  const pb = String(b || '').replace(/^v/i, '').split(/[.-]/).map((x) => parseInt(x, 10));
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const na = Number.isFinite(pa[i]) ? pa[i] : -1;
    const nb = Number.isFinite(pb[i]) ? pb[i] : -1;
    if (na !== nb) return nb - na;
  }
  return String(b).localeCompare(String(a));
}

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

/** 读取 ~/.npmrc 等配置文件里用户自定义的 npm global prefix（常见于国内把 node_global 移到 D 盘） */
function readNpmrcPrefixes(homeDir) {
  const out = [];
  const candidates = [
    process.env.NPM_CONFIG_PREFIX || '',
    process.env.npm_config_prefix || ''
  ];
  const rcFiles = [
    homeDir ? path.join(homeDir, '.npmrc') : '',
    process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'etc', 'npmrc') : '',
    process.env.PROGRAMFILES ? path.join(process.env.PROGRAMFILES, 'nodejs', 'node_modules', 'npm', 'npmrc') : ''
  ].filter(Boolean);

  for (const fp of rcFiles) {
    try {
      if (!fs.existsSync(fp)) continue;
      const txt = fs.readFileSync(fp, 'utf8');
      for (const line of txt.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) continue;
        const m = /^prefix\s*=\s*(.+)$/i.exec(trimmed);
        if (m && m[1]) {
          const val = m[1].trim().replace(/^["']|["']$/g, '').replace(/^~(?=[\\/]|$)/, homeDir || '~');
          if (val) candidates.push(val);
        }
      }
    } catch { /* ignore */ }
  }

  for (const pref of candidates) {
    const clean = String(pref || '').trim().replace(/^["']|["']$/g, '');
    if (!clean) continue;
    out.push(clean);
    out.push(path.join(clean, 'bin'));
  }
  return out;
}

/** 列出某版本父目录下的所有版本子目录（按版本号从新到旧排序），并按需附加子路径 */
function expandVersionSubdirs(parentDir, subPaths = ['']) {
  if (!parentDir) return [];
  try {
    if (!fs.existsSync(parentDir)) return [];
    const entries = fs.readdirSync(parentDir, { withFileTypes: true })
      .filter((e) => e.isDirectory() || e.isSymbolicLink())
      .map((e) => e.name)
      .sort(compareVerDesc);
    const out = [];
    for (const name of entries.slice(0, 24)) {
      for (const sub of subPaths) {
        const dir = sub ? path.join(parentDir, name, sub) : path.join(parentDir, name);
        out.push(dir);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function buildBaseSearchDirs(force = false) {
  if (!force && cachedDirs && Date.now() - cachedDirsAt < 30000) return cachedDirs.slice();

  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  const home = os.homedir() || process.env.USERPROFILE || process.env.HOME || '';
  const appData = process.env.APPDATA || (isWin && home ? path.join(home, 'AppData', 'Roaming') : '');
  const localApp = process.env.LOCALAPPDATA || (isWin && home ? path.join(home, 'AppData', 'Local') : '');
  const progFiles = process.env.PROGRAMFILES || (isWin ? 'C:\\Program Files' : '');
  const progFiles86 = process.env['PROGRAMFILES(X86)'] || '';

  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    const clean = String(d || '').trim().replace(/^"|"$/g, '');
    if (!clean) return;
    const key = isWin ? clean.toLowerCase().replace(/[\\/]+$/, '') : clean.replace(/\/+$/, '') || '/';
    if (!key || seen.has(key)) return;
    seen.add(key);
    dirs.push(clean);
  };
  const addMany = (arr) => {
    for (const d of arr) addDir(d);
  };

  // 1) 系统/用户 PATH（Windows 实时读取注册表最新 Path）
  const rawPath = readFreshWindowsPath(force);
  addMany(rawPath.split(isWin ? ';' : ':'));

  // 2) WorkBuddy / CodeBuddy 私有隔离运行时（解决未加入系统 PATH 的场景）
  if (home) {
    const verSubs = isWin ? ['', 'bin', path.join('node_modules', '.bin')] : ['bin', '', path.join('node_modules', '.bin')];
    addMany(expandVersionSubdirs(path.join(home, '.workbuddy', 'binaries', 'node', 'versions'), verSubs));
    addMany(expandVersionSubdirs(path.join(home, '.workbuddy', 'binaries', 'node'), verSubs));
    addMany(expandVersionSubdirs(path.join(home, '.workbuddy', 'binaries'), verSubs));
    addMany(expandVersionSubdirs(path.join(home, '.codebuddy', 'binaries', 'node', 'versions'), verSubs));
    addMany(expandVersionSubdirs(path.join(home, '.codebuddy', 'binaries', 'node'), verSubs));
    addMany(expandVersionSubdirs(path.join(home, '.codebuddy', 'binaries'), verSubs));
    addMany([
      path.join(home, '.workbuddy', 'bin'),
      path.join(home, '.workbuddy', 'cli'),
      path.join(home, '.workbuddy', 'tools'),
      path.join(home, '.workbuddy', 'node_modules', '.bin'),
      path.join(home, '.codebuddy', 'bin'),
      path.join(home, '.codebuddy', 'cli'),
      path.join(home, '.codebuddy', 'tools'),
      path.join(home, '.codebuddy', 'node_modules', '.bin')
    ]);
  }
  if (isWin) {
    const wbSubs = ['', 'bin', path.join('node_modules', '.bin')];
    if (localApp) {
      addMany(expandVersionSubdirs(path.join(localApp, 'WorkBuddy', 'binaries', 'node', 'versions'), wbSubs));
      addMany([
        path.join(localApp, 'WorkBuddy'),
        path.join(localApp, 'WorkBuddy', 'bin'),
        path.join(localApp, 'WorkBuddy', 'resources', 'bin'),
        path.join(localApp, 'Programs', 'WorkBuddy'),
        path.join(localApp, 'Programs', 'WorkBuddy', 'resources', 'bin'),
        path.join(localApp, 'CodeBuddy', 'bin')
      ]);
    }
    if (appData) {
      addMany(expandVersionSubdirs(path.join(appData, 'WorkBuddy', 'binaries', 'node', 'versions'), wbSubs));
      addMany([
        path.join(appData, 'WorkBuddy', 'bin'),
        path.join(appData, 'CodeBuddy', 'bin')
      ]);
    }
  } else if (isMac && home) {
    const macAppSup = path.join(home, 'Library', 'Application Support');
    addMany(expandVersionSubdirs(path.join(macAppSup, 'WorkBuddy', 'binaries', 'node', 'versions'), ['bin', '']));
    addMany([
      path.join(macAppSup, 'WorkBuddy', 'bin'),
      path.join(macAppSup, 'CodeBuddy', 'bin'),
      '/Applications/WorkBuddy.app/Contents/Resources/bin',
      '/Applications/Ollama.app/Contents/Resources'
    ]);
  }

  // 3) Claude Code / Codex / Gemini / Antigravity / Ollama 官方与隔离安装目录
  if (home) {
    addMany([
      path.join(home, '.local', 'bin'),
      path.join(home, '.claude', 'local'),
      path.join(home, '.claude', 'local', 'node_modules', '.bin'),
      path.join(home, '.claude', 'bin'),
      ...expandVersionSubdirs(path.join(home, '.claude', 'versions'), ['']),
      path.join(home, '.codex', 'bin'),
      path.join(home, '.openai', 'bin'),
      path.join(home, '.gemini', 'bin'),
      path.join(home, '.gemini', 'antigravity', 'bin'),
      path.join(home, '.antigravity', 'bin'),
      path.join(home, '.agents', 'bin'),
      path.join(home, '.cargo', 'bin')
    ]);
  }
  if (isWin && localApp) {
    addMany([
      path.join(localApp, 'agy', 'bin'),
      path.join(localApp, 'Programs', 'agy', 'bin'),
      appData ? path.join(appData, 'agy', 'bin') : '',
      path.join(localApp, 'Programs', 'claude-code'),
      path.join(localApp, 'Claude', 'bin'),
      path.join(localApp, 'AnthropicClaude', 'bin'),
      path.join(localApp, 'Programs', 'Ollama')
    ]);
  } else if (isMac && home) {
    addMany([
      path.join(home, 'Library', 'Application Support', 'Antigravity', 'bin')
    ]);
  }

  // 4) npm（含 ~/.npmrc 自定义全局目录）、pnpm、yarn、bun、volta
  addMany(readNpmrcPrefixes(home));
  if (isWin) {
    addMany([
      appData ? path.join(appData, 'npm') : '',
      localApp ? path.join(localApp, 'npm') : '',
      progFiles ? path.join(progFiles, 'nodejs') : '',
      progFiles86 ? path.join(progFiles86, 'nodejs') : '',
      localApp ? path.join(localApp, 'Programs', 'nodejs') : '',
      process.env.PNPM_HOME || '',
      localApp ? path.join(localApp, 'pnpm') : '',
      appData ? path.join(appData, 'pnpm') : '',
      localApp ? path.join(localApp, 'Yarn', 'bin') : '',
      appData ? path.join(appData, 'Yarn', 'bin') : '',
      process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, 'bin') : '',
      home ? path.join(home, '.bun', 'bin') : '',
      process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, 'bin') : '',
      home ? path.join(home, '.volta', 'bin') : '',
      'D:\\nodejs\\node_global',
      'D:\\nodejs',
      'C:\\nodejs\\node_global',
      'C:\\nodejs',
      'D:\\node_global',
      'C:\\node_global',
      'D:\\Tools\\codebuddy-cli',
      'C:\\Tools\\codebuddy-cli'
    ]);
  } else {
    addMany([
      '/opt/homebrew/bin',
      '/opt/homebrew/sbin',
      '/usr/local/bin',
      '/usr/bin',
      '/bin',
      process.env.PNPM_HOME || '',
      home ? path.join(home, '.npm-global', 'bin') : '',
      home ? path.join(home, '.npm-global') : '',
      home ? path.join(home, '.npm-packages', 'bin') : '',
      home ? path.join(home, '.local', 'share', 'pnpm') : '',
      isMac && home ? path.join(home, 'Library', 'pnpm') : '',
      home ? path.join(home, '.pnpm-global', 'bin') : '',
      home ? path.join(home, '.yarn', 'bin') : '',
      home ? path.join(home, '.config', 'yarn', 'global', 'node_modules', '.bin') : '',
      process.env.BUN_INSTALL ? path.join(process.env.BUN_INSTALL, 'bin') : '',
      home ? path.join(home, '.bun', 'bin') : '',
      process.env.VOLTA_HOME ? path.join(process.env.VOLTA_HOME, 'bin') : '',
      home ? path.join(home, '.volta', 'bin') : ''
    ]);
  }

  // 5) 全部 Node 版本管理器：nvm / nvm-windows / nvm-desktop / fnm / mise / asdf / proto / n / scoop / choco / winget
  if (isWin) {
    addDir(process.env.NVM_SYMLINK || '');
    const nvmRoots = [
      process.env.NVM_HOME || '',
      appData ? path.join(appData, 'nvm') : '',
      localApp ? path.join(localApp, 'nvm') : '',
      'C:\\nvm',
      'D:\\nvm'
    ].filter(Boolean);
    for (const r of nvmRoots) addMany(expandVersionSubdirs(r, ['']));

    if (home) {
      addDir(path.join(home, '.nvmd', 'bin'));
      addMany(expandVersionSubdirs(path.join(home, '.nvmd', 'versions'), ['']));
    }

    const fnmRoots = [
      process.env.FNM_DIR ? path.join(process.env.FNM_DIR, 'node-versions') : '',
      appData ? path.join(appData, 'fnm', 'node-versions') : '',
      localApp ? path.join(localApp, 'fnm', 'node-versions') : '',
      home ? path.join(home, '.fnm', 'node-versions') : ''
    ].filter(Boolean);
    for (const r of fnmRoots) addMany(expandVersionSubdirs(r, ['installation', path.join('installation', 'bin')]));

    if (localApp) {
      addDir(path.join(localApp, 'mise', 'shims'));
      addMany(expandVersionSubdirs(path.join(localApp, 'mise', 'installs', 'node'), ['', 'bin']));
      addDir(path.join(localApp, 'Microsoft', 'WinGet', 'Links'));
    }
    if (home) {
      addMany([
        path.join(home, '.proto', 'shims'),
        path.join(home, '.proto', 'bin'),
        path.join(home, 'scoop', 'shims'),
        path.join(home, 'scoop', 'apps', 'nodejs', 'current'),
        path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current'),
        ...expandVersionSubdirs(path.join(home, 'scoop', 'apps', 'nvm', 'current', 'nodejs'), [''])
      ]);
    }
    addDir('C:\\ProgramData\\chocolatey\\bin');
  } else if (home) {
    addMany(expandVersionSubdirs(path.join(home, '.nvm', 'versions', 'node'), ['bin']));
    addDir(path.join(home, '.nvmd', 'bin'));
    addMany(expandVersionSubdirs(path.join(home, '.nvmd', 'versions'), ['bin', '']));
    const fnmRoots = [
      process.env.FNM_DIR ? path.join(process.env.FNM_DIR, 'node-versions') : '',
      path.join(home, '.fnm', 'node-versions'),
      path.join(home, '.local', 'share', 'fnm', 'node-versions'),
      isMac ? path.join(home, 'Library', 'Application Support', 'fnm', 'node-versions') : ''
    ].filter(Boolean);
    for (const r of fnmRoots) addMany(expandVersionSubdirs(r, [path.join('installation', 'bin'), 'installation']));
    addMany([
      path.join(home, '.local', 'share', 'mise', 'shims'),
      ...expandVersionSubdirs(path.join(home, '.local', 'share', 'mise', 'installs', 'node'), ['bin']),
      path.join(home, '.asdf', 'shims'),
      ...expandVersionSubdirs(path.join(home, '.asdf', 'installs', 'nodejs'), ['bin']),
      path.join(home, '.proto', 'shims'),
      path.join(home, '.proto', 'bin'),
      ...expandVersionSubdirs('/usr/local/n/versions/node', ['bin'])
    ]);
  }

  cachedDirs = dirs;
  cachedDirsAt = Date.now();
  return dirs.slice();
}

function getSearchDirs(extraDirs = [], force = false) {
  const isWin = process.platform === 'win32';
  const base = buildBaseSearchDirs(force);
  if (!extraDirs || !extraDirs.length) return base;
  const seen = new Set(base.map((d) => (isWin ? d.toLowerCase().replace(/[\\/]+$/, '') : d.replace(/\/+$/, '') || '/')));
  for (const d of extraDirs) {
    const clean = String(d || '').trim().replace(/^"|"$/g, '');
    if (!clean) continue;
    const key = isWin ? clean.toLowerCase().replace(/[\\/]+$/, '') : clean.replace(/\/+$/, '') || '/';
    if (!key || seen.has(key)) continue;
    seen.add(key);
    base.push(clean);
  }
  return base;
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

/** 构造拉起 CLI 的安全环境变量：前置二进制所在目录与伴生 Node 目录，确保私有隔离目录（如 WorkBuddy）即使无全局 Node 也可运行 */
function buildSpawnEnv(binPath, force = false) {
  const isWin = process.platform === 'win32';
  const sep = isWin ? ';' : ':';
  const env = { ...process.env };
  const prefix = [];
  if (binPath) {
    const cliDir = path.dirname(binPath);
    prefix.push(cliDir);
    // 若二进制位于 .../node_modules/.bin 或 .../bin 下，同时把父级可能含 node.exe 的目录加入 PATH
    const parent1 = path.dirname(cliDir);
    const parent2 = path.dirname(parent1);
    const nodeExe = isWin ? 'node.exe' : 'node';
    for (const cand of [parent1, parent2, path.join(parent1, 'bin')]) {
      try {
        if (cand && cand !== cliDir && fs.existsSync(path.join(cand, nodeExe))) prefix.push(cand);
      } catch { /* ignore */ }
    }
  }
  if (isWin) {
    // 清理原有大小写不同的 Path/PATH 键，避免 Windows 子进程环境出现双 PATH 键冲突
    for (const k of Object.keys(env)) {
      if (k.toLowerCase() === 'path') delete env[k];
    }
    const freshPath = readFreshWindowsPath(force);
    env.Path = [...prefix, freshPath].filter(Boolean).join(sep);
  } else {
    const macExtras = ['/opt/homebrew/bin', '/usr/local/bin'];
    env.PATH = [...prefix, process.env.PATH || '', ...macExtras].filter(Boolean).join(sep);
  }
  return env;
}

const SLIM_SYSTEM_PROMPT = 'You are a concise SFX search assistant. Answer directly in the requested format without using tools.';
let cachedRuntimeDirs = null;

/** 创建并缓存用于无头 CLI 检索的隔离空工作目录与零 MCP/极简 Agent 配置（避免加载全局/工作区巨型上下文） */
function getCliRuntimeDirs() {
  if (cachedRuntimeDirs) {
    try {
      if (fs.existsSync(cachedRuntimeDirs.emptyCwd)
        && fs.existsSync(cachedRuntimeDirs.emptyMcpPath)
        && fs.existsSync(cachedRuntimeDirs.agySlimCwd)) {
        return cachedRuntimeDirs;
      }
    } catch { /* recreate */ }
  }
  const base = path.join(os.tmpdir(), 'soundbin-cli-iso');
  const emptyCwd = path.join(base, 'empty-cwd');
  const cfgDir = path.join(base, 'cfg');
  const agySlimCwd = path.join(base, 'agy-slim');
  const agyAgentsDir = path.join(agySlimCwd, '.agents', 'agents');
  const geminiSlimCwd = path.join(base, 'gemini-slim');
  const geminiCfgDir = path.join(geminiSlimCwd, '.gemini');
  const emptyMcpPath = path.join(cfgDir, 'empty-mcp.json');
  const minimalSystemMdPath = path.join(cfgDir, 'minimal-system.md');

  for (const d of [emptyCwd, cfgDir, agyAgentsDir, geminiCfgDir]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch { /* ignore */ }
  }
  try { fs.writeFileSync(emptyMcpPath, '{"mcpServers":{}}\n', 'utf8'); } catch { /* ignore */ }
  try { fs.writeFileSync(minimalSystemMdPath, SLIM_SYSTEM_PROMPT + '\n', 'utf8'); } catch { /* ignore */ }
  try {
    fs.writeFileSync(path.join(agyAgentsDir, 'soundbin-fast.md'), [
      '---',
      'name: soundbin-fast',
      'description: Minimal headless SFX search assistant without tools.',
      'excludeDefaultComponents: true',
      'tools: []',
      'mainAgent: true',
      '---',
      SLIM_SYSTEM_PROMPT
    ].join('\n') + '\n', 'utf8');
  } catch { /* ignore */ }
  try {
    fs.writeFileSync(path.join(geminiCfgDir, 'settings.json'), JSON.stringify({
      mcpServers: {},
      tools: {
        exclude: [
          'run_shell_command', 'read_file', 'write_file', 'replace',
          'glob', 'grep_search', 'list_directory', 'web_fetch',
          'google_web_search', 'save_memory'
        ]
      }
    }, null, 2) + '\n', 'utf8');
  } catch { /* ignore */ }

  cachedRuntimeDirs = {
    emptyCwd,
    agySlimCwd,
    geminiSlimCwd,
    emptyMcpPath,
    minimalSystemMdPath,
    slimSystemPrompt: SLIM_SYSTEM_PROMPT
  };
  return cachedRuntimeDirs;
}

function getEmptyCliCwd() {
  return getCliRuntimeDirs().emptyCwd;
}

/** Windows cmd.exe /d /s /c 安全参数转义（兼容路径含空格、空参数 "" 及特殊字符） */
function quoteWinCmdArg(arg) {
  const s = String(arg == null ? '' : arg);
  if (s === '') return '""';
  if (/[\s"&|<>^()%]/.test(s)) {
    return '"' + s.replace(/"/g, '\\"') + '"';
  }
  return s;
}

/** 统一跨平台安全拉起 CLI（修复 Windows 含空格路径下 .cmd/.bat 启动失败，并支持 .ps1 垫片） */
function spawnCli(binPath, args = [], opts = {}) {
  const baseEnv = opts && opts.env ? { ...opts.env } : buildSpawnEnv(binPath, false);
  if (opts && opts.extraEnv && typeof opts.extraEnv === 'object') {
    Object.assign(baseEnv, opts.extraEnv);
  }
  const spawnOpts = {
    stdio: (opts && opts.stdio) || ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: baseEnv
  };
  if (opts && opts.cwd) spawnOpts.cwd = opts.cwd;

  if (process.platform === 'win32') {
    if (/\.(cmd|bat)$/i.test(binPath)) {
      const argStr = (args || []).map(quoteWinCmdArg).join(' ');
      const cmdLine = argStr ? `""${binPath}" ${argStr}"` : `""${binPath}""`;
      return spawn('cmd.exe', ['/d', '/s', '/c', cmdLine], {
        ...spawnOpts,
        windowsVerbatimArguments: true
      });
    }
    if (/\.ps1$/i.test(binPath)) {
      return spawn('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', binPath, ...(args || [])
      ], spawnOpts);
    }
  }
  return spawn(binPath, args || [], spawnOpts);
}

/** 统一跨平台安全执行短生命周期 CLI 并收集输出（兼容含空格路径 .cmd/.bat/.ps1） */
function execFileCli(binPath, args = [], opts = {}, cb) {
  const baseEnv = opts && opts.env ? { ...opts.env } : buildSpawnEnv(binPath, false);
  if (opts && opts.extraEnv && typeof opts.extraEnv === 'object') {
    Object.assign(baseEnv, opts.extraEnv);
  }
  const execOpts = {
    timeout: (opts && opts.timeout) || 12000,
    windowsHide: true,
    env: baseEnv,
    maxBuffer: (opts && opts.maxBuffer) || 1024 * 1024
  };
  if (opts && opts.cwd) execOpts.cwd = opts.cwd;

  if (process.platform === 'win32') {
    if (/\.(cmd|bat)$/i.test(binPath)) {
      const argStr = (args || []).map(quoteWinCmdArg).join(' ');
      const cmdLine = argStr ? `""${binPath}" ${argStr}"` : `""${binPath}""`;
      return execFile('cmd.exe', ['/d', '/s', '/c', cmdLine], {
        ...execOpts,
        windowsVerbatimArguments: true
      }, cb);
    }
    if (/\.ps1$/i.test(binPath)) {
      return execFile('powershell.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
        '-File', binPath, ...(args || [])
      ], execOpts, cb);
    }
  }
  return execFile(binPath, args || [], execOpts, cb);
}

module.exports = {
  readFreshWindowsPath,
  getSearchDirs,
  findBinary,
  buildSpawnEnv,
  expandVersionSubdirs,
  getCliRuntimeDirs,
  getEmptyCliCwd,
  quoteWinCmdArg,
  spawnCli,
  execFileCli
};
