'use strict';

/* ==========================================================================
   ai-copilot.js — SoundBin 3.7.0 悬浮球 AI 助手（多步任务编排 + 精简问答）
   - 复用本机 Agent CLI（CodeBuddy / Claude / Codex / Gemini）与云端 API
   - 统一结构化 JSON 动作白名单协议（零第三方依赖、跨全模型稳定兼容）
   - 上下文严格收敛：实时工作台快照 (~280 tok) + 最近 6 轮滑动摘要 + 一键新对话
   - 默认后台静默执行不抢占主界面；仅当用户要求展示/列出/对比时切入主列表 + 多轨对比
   ========================================================================== */

import { modelBrandSvg } from './brand-icons.js';
import { getLang, isZh, defaultCopySuffix, onLangChange } from './i18n.js';
import { extractRequestedCount } from './ai.js';
import { getUcsEntry, suggestUcsForItem, formatUcsExportName } from './ucs-engine.js';

const MAX_SESSION_TURNS = 60;
const LLM_WINDOW_TURNS = 8;
const MAX_SAVED_SESSIONS = 30;
const MAX_ACTIONS_PER_TURN = 8;
const AUTO_RATE_LIMIT = 60;
const SESSIONS_STORAGE_KEY = 'sbCopilotSessionsV1';

const PANEL_LABELS = {
  settings: '设置',
  settings_ai: 'AI 与插件设置',
  settings_data: '数据与存储设置',
  settings_lan: '局域网共享设置',
  settings_appearance: '外观个性化设置',
  ai_search: 'AI 检索面板',
  ai_gen: 'AI 音频生成',
  fx: '音频效果机架',
  fx_vst: '本机 VST3/AU 插件',
  xy: 'XY Control',
  compare: '多轨对比',
  ucs: 'UCS 整理导出',
  basket: '收集篮',
  lan_send: '局域网传音',
  lan_repos: '共享音库',
  info: '音频信息栏',
  import: '导入文件夹'
};

const LOCAL_HELP_KB = [
  { re: /防爆|护耳|限幅|爆音|limiter|safety/i, ans: '底部播放栏右侧「护耳限幅」按钮：单击开关，右键切「护耳限幅 / 护耳均响」。只保护试听，绝不改变拖入 DAW 的音频。', panel: '' },
  { re: /ucs|整理|重命名|导出目录/i, ans: '顶栏「UCS 整理」（Ctrl+U）：支持按需求全库筛出或载入选中/收集篮，自动匹配 UCS v8.2.1 并安全复制重命名导出。', panel: 'ucs' },
  { re: /效果器|eq|压缩|混响|vst|插件/i, ans: '波形条左侧「效果器」（Ctrl+Shift+E，Ctrl+Shift+B 旁通）：含 12 段 Pro-Q 均衡、压缩、混响/延时/质感及本机 VST3/AU 实时宿主。', panel: 'fx' },
  { re: /xy\s*control|xy|联控/i, ans: '波形条右侧「XY Control」：可同时添加最多 4 个联控面板实时调制声像/滤波/混响/质感，支持场景预设与撤销。', panel: 'xy' },
  { re: /对比|多轨|compare/i, ans: '选中 2~6 条音频点波形条「多轨对比」：支持分轨/叠画、Tab 轮切独听、响度拉平与偏移对齐。', panel: 'compare' },
  { re: /开放仓库|共享仓库|共享音库|局域网|隔空|传音|airdrop|lan|shared\s*library/i, ans: '悬浮球「工具箱」或顶栏「导入 ▾」内可打开「局域网传音 / 共享音库」，右键任意音频/分类也可直接发送或共享。', panel: 'lan_repos' },
  { re: /收集篮|basket/i, ans: '顶栏「收集篮」（快捷键 B）：跨分类暂存候选音效，支持批量拖入 DAW、UCS 导出或隔空传音。', panel: 'basket' },
  { re: /便携|移动硬盘|换设备|sbcat|记录/i, ans: '把移动硬盘根目录或 .sbcat 拖进 SoundBin 任意位置即弹出载入记录；也可在「设置 → 数据与存储」管理硬盘记录。', panel: 'settings_data' },
  { re: /备份|缓存|低配|防卡顿|听感/i, ans: '清空缓存、低配防卡顿和后台听感在「设置 → 常规」；清单备份、查重和缺失重定位在「设置 → 数据与存储」。', panel: 'settings_data' },
  { re: /快捷键|热键|shortcut/i, ans: '常用：空格播放、1-5 评分、Ctrl+F 搜索、Ctrl+J 悬浮助手、Ctrl+K AI 工具、Ctrl+U UCS、Ctrl+Shift+E 效果器、Ctrl+Z 撤回。', panel: 'settings' },
  { re: /模型|api|cli|codebuddy|antigravity|密钥|设置|思考/i, ans: '点击助手顶部模型按钮可秒切本机 CLI（CodeBuddy / Antigravity / Gemini / Claude / Codex）或云端 API，右侧「✦」按钮可随时调思考强度；详细配置在「设置 → AI 与插件」。', panel: 'settings_ai' }
];

function stripCodeFencesAndThink(raw) {
  let s = String(raw || '').trim();
  s = s.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence && fence[1]) s = fence[1].trim();
  return s;
}

function parseCopilotJson(raw) {
  const cleaned = stripCodeFencesAndThink(raw);
  if (!cleaned) return { reply: '', actions: [], suggestPanel: '' };
  const tryParse = (str) => {
    try {
      const obj = JSON.parse(str);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
    } catch { /* ignore */ }
    return null;
  };
  let parsed = tryParse(cleaned);
  if (!parsed) {
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start >= 0 && end > start) {
      parsed = tryParse(cleaned.slice(start, end + 1));
    }
  }
  if (!parsed) {
    return { reply: cleaned.slice(0, 600), actions: [], suggestPanel: '' };
  }
  const reply = typeof parsed.reply === 'string' ? parsed.reply.trim() : '';
  const suggestPanel = typeof parsed.suggestPanel === 'string' ? parsed.suggestPanel.trim() : '';
  const actions = Array.isArray(parsed.actions)
    ? parsed.actions.filter((a) => a && typeof a === 'object' && typeof a.type === 'string').slice(0, MAX_ACTIONS_PER_TURN)
    : [];
  return { reply, actions, suggestPanel };
}

function buildSystemPrompt(snapshot, langCode) {
  const replyLang = langCode === 'en-US' ? 'English'
    : langCode === 'zh-TW' ? 'Traditional Chinese'
    : langCode === 'ja-JP' ? 'Japanese'
    : langCode === 'ko-KR' ? 'Korean'
    : 'Simplified Chinese';

  return [
    `You are SoundBin Copilot, the embedded AI assistant inside SoundBin (a pro SFX library & DSP studio). Reply in ${replyLang}.`,
    'STRICT BREVITY: Keep "reply" concise (1-3 short sentences, <= 120 chars for Q&A). No fluff or walls of text.',
    'OUTPUT FORMAT: Return ONLY a single valid JSON object (no markdown outside JSON):',
    '{"reply":"short reply","suggestPanel":"","actions":[...]}',
    '',
    'AVAILABLE ACTIONS (whitelist only, chainable via source:"pipe" or "last_results"):',
    '1. search_audio: {"type":"search_audio","query":"keywords","mode":"ai|local","category":"分类名或current(当前分类)","minRating":0,"maxRating":5,"format":"","minDur":0,"maxDur":0,"sortBy":"score|rating|duration|name","limit":24,"showInMain":false,"viewTitle":""}',
    '   - IMPORTANT: Default showInMain=false (silent background) when chaining to copy_to_category/move_to_category/create_open_repo/add_to_open_repo/ucs_export/lan_send/batch_rate/add_to_basket/rename_audio!',
    '   - Set showInMain=true ONLY when user explicitly asks to show/list/view/compare results on the main page (e.g. "找出评分前5的锯木头声并对比").',
    '   - When user refers to "当前所选分类 / 当前分类", set "category":"current".',
    '   - STRICT COUNT FIDELITY: Whenever user specifies a count N (e.g. "找5个", "前3条", "来15个", "top 8"), ALWAYS set "limit":N accurately! For "评分前N" / "top rated", set sortBy:"rating" and limit:N. If no keyword is specified, use mode:"local" and query:"". ',
    '2. select_scope: {"type":"select_scope","scope":"selected|current|category|collection|basket|last_results|all","name":"","minRating":0,"limit":500}',
    '3. show_in_main: {"type":"show_in_main","source":"pipe|last_results|category","title":"","category":""}',
    '4. open_compare: {"type":"open_compare","source":"pipe|last_results|selected","limit":5,"autoPlay":false} (max 6 tracks on bottom multi-track compare deck)',
    '5. batch_rate: {"type":"batch_rate","rating":4,"source":"category|selected|pipe|last_results","category":""} (rating 0..5)',
    '6. batch_tag_notes: {"type":"batch_tag_notes","notes":"","appendNotes":true,"ucsCatId":"","source":"selected|category|pipe|last_results","category":""}',
    '7. apply_fx: {"type":"apply_fx","source":"selected|current|pipe|last_results","reset":false,"enable":true,"presetId":"","eqBands":[{"type":"highpass|lowpass|peaking|lowshelf|highshelf|notch|bandpass","freq":120,"gain":0,"q":0.71}],"compOn":true,"compThreshold":-20,"compRatio":3.5,"revOn":false,"revMix":0.2,"revTime":1.6,"revDamp":5200,"delayOn":false,"delayTime":0.28,"delayFeedback":0.32,"delayMix":0.25,"driveOn":false,"drive":0.35,"driveMix":0.5,"widthOn":false,"width":1.0,"modOn":false,"modRate":1.8,"modDepth":0.45,"modMix":0.45,"ringOn":false,"ringFreq":180,"ringMix":0.5,"crushOn":false,"crushAmt":0.45,"crushMix":0.6,"pitchSt":0,"fadePreset":"declick|p5|p15|p30|clear"}',
    '   - Built-in DSP reality: 12-band parametric EQ + broadband DynamicsCompressor (NOT multiband). If user asks for "high-frequency compression", combine a highshelf/peaking tame (e.g. 5-7kHz -2 to -3.5dB) + broadband compOn:true, and note in 1 short clause that built-in comp is broadband.',
    '   - Only include fields you intend to change. Preserving existing eqBands is automatic unless reset:true.',
    '8. create_open_repo: {"type":"create_open_repo","name":"repo name","source":"pipe|last_results|selected|category","category":"","minRating":0,"pin":"","useModified":"auto|modified|raw"}',
    '9. add_to_open_repo: {"type":"add_to_open_repo","repoName":"","repoId":"","groupName":"","source":"pipe|last_results|selected|category","category":""}',
    '10. lan_send: {"type":"lan_send","targetPeers":"all|match","peerName":"","peerNames":[],"bundleName":"","source":"pipe|last_results|selected|category","category":""}',
    '    - Use targetPeers:"all" when user says "发送到目前识别到的设备 / 所有在线设备"; set peerName or peerNames when user specifies device name(s). Automatically scans & initiates direct send.',
    '11. ucs_export: {"type":"ucs_export","destDir":"","byCategory":true,"format":"orig|wav24|wav16|wav32f|aiff24","sampleRate":0,"source":"pipe|last_results|selected|category","category":""}',
    '12. add_to_basket: {"type":"add_to_basket","source":"pipe|last_results|selected|category","category":""}',
    '13. create_category: {"type":"create_category","name":"","parentName":"","duplicateSuffix":"副本"} (auto-appends duplicateSuffix if a same-named sibling exists)',
    '14. copy_to_category: {"type":"copy_to_category","categoryName":"","parentName":"","createNew":true,"duplicateSuffix":"副本","source":"pipe|last_results|selected|category","category":""}',
    '    - NON-DESTRUCTIVE COPY: Links audio into target category (creating a new one with duplicateSuffix if name collides) WITHOUT changing or removing items from their original category! Always prefer copy_to_category whenever user says "复制导入/保留原分类不动".',
    '15. move_to_category: {"type":"move_to_category","categoryName":"","parentName":"","createNew":false,"duplicateSuffix":"副本","source":"pipe|last_results|selected"} (moves items out of original category into target category)',
    '16. rename_category: {"type":"rename_category","categoryName":"原分类名或current","newName":"","duplicateSuffix":"副本"}',
    '17. reparent_category: {"type":"reparent_category","categoryName":"分类名或current","targetParentName":"目标父分类名(留空则移至顶层)"}',
    '18. delete_category: {"type":"delete_category","categoryName":"","keepItems":true} (never deletes files on disk; prompts user to confirm)',
    '19. rename_audio: {"type":"rename_audio","source":"selected|current|pipe|last_results","mode":"exact|prefix|suffix|replace","newName":"","prefix":"","suffix":"","find":"","replaceWith":"","duplicateSuffix":"副本"} (renames audio files safely preserving extension & auto-suffixing duplicates; shows preview confirmation)',
    '20. playback_control: {"type":"playback_control","command":"play|pause|stop|toggle|next|prev|play_first","volumeDb":null,"loop":null,"mono":null,"skipSilence":null,"safetyLimiter":"off|limit|auto"}',
    '21. open_panel: {"type":"open_panel","panel":"settings|settings_ai|settings_data|settings_lan|settings_appearance|ai_search|ai_gen|fx|fx_vst|xy|compare|ucs|basket|lan_send|lan_repos|info|import"}',
    '',
    'SOUNDBIN FEATURE MAP (for crisp Q&A; use suggestPanel when helpful):',
    '- 护耳限幅/护耳均响: 底部播放栏右侧「护耳限幅」按钮(单击开关/右键切模式)，仅保护本地试听，不影响拖入DAW文件。',
    '- 效果器(fx): 波形条左侧「效果器」(Ctrl+Shift+E，Ctrl+Shift+B旁通)，12段Pro-Q EQ/压缩/混响/延时/饱和激励 + 本机VST3/AU实时宿主。',
    '- XY Control(xy): 波形条「XY Control」，支持最多4联控面板同时调不同效果。',
    '- 多轨对比(compare): 波形条「多轨对比」或选中2~6条音频触发，Tab轮切独听/叠听/响度拉平。',
    '- AI工具(ai_search/ai_gen): 顶栏「AI 工具」(Ctrl+K)，支持本机CLI/云端API语义检索与本地/云端生成。',
    '- UCS整理(ucs): 顶栏「UCS 整理」(Ctrl+U)，按UCS v8.2.1安全复制重命名导出+CSV清单。',
    '- 收集篮(basket): 顶栏「收集篮」(B)，跨分类暂存、批量拖DAW/导出/传音。',
    '- 局域网传音/共享音库(lan_send/lan_repos): 悬浮球工具箱或顶栏「导入▾」，也可右键音频/分类直接发送或共享；收到的批次在左侧「接收文件」。',
    '- 便携硬盘记录(settings_data): 拖入盘符或.sbcat自动弹出导入；设置→数据与存储可管理、查重、备份、重定位。',
    '- 缓存/低配/听感/悬停试听(settings): 设置→常规。窗口模式(窗口/拉帘)在顶栏右侧，拉帘快捷键 Ctrl+Alt+C。悬浮球助手快捷键 Ctrl+J。',
    '',
    'LIVE WORKBENCH SNAPSHOT:',
    JSON.stringify(snapshot)
  ].join('\n');
}

function fmtFxSummary(patch) {
  const parts = [];
  if (patch.reset) parts.push('重置效果器');
  if (Array.isArray(patch.eqBands) && patch.eqBands.length) {
    for (const b of patch.eqBands.slice(0, 4)) {
      const f = Number(b.freq) >= 1000 ? `${(Number(b.freq) / 1000).toFixed(1)}kHz` : `${Math.round(Number(b.freq) || 0)}Hz`;
      if (b.type === 'highpass') parts.push(`低切 ${f}`);
      else if (b.type === 'lowpass') parts.push(`高切 ${f}`);
      else {
        const g = Number(b.gain) || 0;
        parts.push(`EQ ${f} ${g >= 0 ? '+' : ''}${g.toFixed(1)}dB`);
      }
    }
  } else {
    if (Number(patch.hp) > 25) parts.push(`低切 ${Math.round(patch.hp)}Hz`);
    if (Number(patch.lp) > 0 && Number(patch.lp) < 17900) parts.push(`高切 ${Math.round(patch.lp)}Hz`);
  }
  if (patch.compOn === true) parts.push(`压缩 ${patch.compThreshold ?? -20}dB/${patch.compRatio ?? 4}:1`);
  if (patch.revOn === true) parts.push(`混响 ${Math.round((Number(patch.revMix ?? 0.2)) * 100)}%`);
  if (patch.delayOn === true) parts.push(`延时 ${Math.round((Number(patch.delayTime ?? 0.28)) * 1000)}ms`);
  if (patch.driveOn === true) parts.push(`饱和 ${Math.round((Number(patch.drive ?? 0.35)) * 100)}%`);
  if (patch.widthOn === true) parts.push(`声场 ${Math.round((Number(patch.width ?? 1)) * 100)}%`);
  if (patch.modOn === true) parts.push('合唱调制');
  if (patch.ringOn === true) parts.push('环调');
  if (patch.crushOn === true) parts.push('Lo-Fi');
  if (patch.pitchSt !== null && patch.pitchSt !== undefined && String(patch.pitchSt).trim() !== '' && Number.isFinite(Number(patch.pitchSt)) && Math.abs(Number(patch.pitchSt)) >= 0.05) {
    const p = Number(patch.pitchSt);
    parts.push(`变调 ${p > 0 ? '+' : ''}${p}st`);
  }
  if (patch.fadePreset) parts.push(patch.fadePreset === 'clear' ? '清除淡入淡出' : `淡入淡出(${patch.fadePreset})`);
  return parts.join(' · ') || '更新效果参数';
}

export function createAiCopilot({ mountEl, sb, state, host, tr, toast, onEmptyStateChange }) {
  const t = (s) => (typeof tr === 'function' ? tr(s) : s);

  let sessions = [];
  let activeSessionId = '';
  let history = []; // [{ role: 'user'|'assistant', content: string, steps?: [{label,status}], llmContent?: string }]
  let lastResultItems = [];
  let lastResultQuery = '';
  let busy = false;
  let runSeq = 0;
  let isEmpty = true;
  let lastQuickKey = '';
  let histPopOpen = false;

  const makeSessionId = () => `cs_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;

  function loadSessionsFromDisk() {
    try {
      const raw = localStorage.getItem(SESSIONS_STORAGE_KEY);
      const parsed = raw ? JSON.parse(raw) : [];
      if (Array.isArray(parsed)) {
        sessions = parsed
          .filter((s) => s && typeof s === 'object' && s.id && Array.isArray(s.messages) && s.messages.length > 0)
          .slice(0, MAX_SAVED_SESSIONS);
      }
    } catch {
      sessions = [];
    }
  }

  function saveSessionsToDisk() {
    try {
      const clean = sessions
        .filter((s) => s && s.id && Array.isArray(s.messages) && s.messages.length > 0)
        .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
        .slice(0, MAX_SAVED_SESSIONS);
      sessions = clean;
      localStorage.setItem(SESSIONS_STORAGE_KEY, JSON.stringify(clean));
    } catch { /* ignore quota */ }
  }

  function fmtRelTime(ts) {
    const diff = Math.max(0, Date.now() - (Number(ts) || 0));
    const m = Math.floor(diff / 60000);
    if (m < 1) return t('刚刚');
    if (m < 60) return `${m} ${t('分钟前')}`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} ${t('小时前')}`;
    const d = Math.floor(h / 24);
    return `${d} ${t('天前')}`;
  }

  loadSessionsFromDisk();

  const setEmptyState = (empty) => {
    const next = !!empty;
    isEmpty = next;
    if (elMessages) elMessages.classList.toggle('is-empty', next);
    if (typeof onEmptyStateChange === 'function') onEmptyStateChange(next);
  };

  mountEl.innerHTML = [
    '<div class="cop-root" id="copRoot">',
    '  <div class="cop-subbar">',
    '    <button type="button" class="cop-model-btn" id="copModelTrigger" title="切换 AI 模型（本机 CLI / 云端 API）">',
    '      <span class="ai-brand-ico" id="copModelIco"></span>',
    '      <span class="cop-model-name" id="copModelName">选择模型…</span>',
    '      <span class="cop-model-tag hidden" id="copModelTag"></span>',
    '      <span class="cop-caret">▾</span>',
    '    </button>',
    '    <button type="button" class="cop-effort-btn" id="copEffortBtn" title="切换思考强度（Reasoning Effort）">',
    '      <span class="ai-effort-ico">✦</span><span id="copEffortLabel">默认</span><span class="cop-caret">▾</span>',
    '    </button>',
    '    <span class="cop-ctx-pill mono" id="copCtxPill" title="当前工作台上下文">就绪</span>',
    '    <button type="button" class="cop-hist-btn" id="copHistoryBtn" title="查看并切换历史会话">🕒<span class="cop-hist-cnt hidden" id="copHistCnt">0</span></button>',
    '    <button type="button" class="imp-btn cop-new-btn" id="copNewChat" title="保存当前会话并开启新对话">＋ 新对话</button>',
    '  </div>',
    '  <div class="cop-history-pop hidden" id="copHistoryPop">',
    '    <div class="cop-hist-head"><span>历史会话</span><button type="button" class="cop-hist-clear" id="copHistClear">清空</button></div>',
    '    <div class="cop-hist-list" id="copHistList"></div>',
    '  </div>',
    '  <div class="cop-messages" id="copMessages" role="log" aria-live="polite"></div>',
    '  <div class="cop-composer">',
    '    <textarea id="copInput" class="cop-input" rows="2" spellcheck="false" placeholder="说你想做的事，如：找铁门声复制建新分类 / 隔空发给在线设备 / 切低频…"></textarea>',
    '    <button type="button" class="btn small primary cop-send-btn" id="copSend">发送</button>',
    '  </div>',
    '  <div class="cop-foot">',
    '    <span class="cop-foot-hint" id="copFootHint">Enter 发送 · Shift+Enter 换行 · Ctrl+J 唤出</span>',
    '    <span class="cop-turns mono" id="copTurns" title="支持长对话（自动保持最近 8 轮精准上下文）">0 轮</span>',
    '  </div>',
    '</div>'
  ].join('\n');

  const $c = (sel) => mountEl.querySelector(sel);
  const elModelBtn = $c('#copModelTrigger');
  const elModelIco = $c('#copModelIco');
  const elModelName = $c('#copModelName');
  const elModelTag = $c('#copModelTag');
  const elEffortBtn = $c('#copEffortBtn');
  const elEffortLabel = $c('#copEffortLabel');
  const elCtxPill = $c('#copCtxPill');
  const elHistBtn = $c('#copHistoryBtn');
  const elHistCnt = $c('#copHistCnt');
  const elHistPop = $c('#copHistoryPop');
  const elHistList = $c('#copHistList');
  const elHistClear = $c('#copHistClear');
  const elNewChat = $c('#copNewChat');
  const elMessages = $c('#copMessages');
  const elInput = $c('#copInput');
  const elSend = $c('#copSend');
  const elTurns = $c('#copTurns');

  function scrollBottom() {
    requestAnimationFrame(() => {
      if (elMessages) elMessages.scrollTop = elMessages.scrollHeight;
    });
  }

  function syncEffortUi() {
    if (!elEffortBtn || !host || typeof host.getActiveEffortInfo !== 'function') return;
    const info = host.getActiveEffortInfo() || { id: 'auto', shortLabel: t('默认'), title: '' };
    if (elEffortLabel) elEffortLabel.textContent = info.shortLabel || t('默认');
    elEffortBtn.classList.toggle('custom', info.id && info.id !== 'auto');
    if (info.title) elEffortBtn.title = info.title;
  }

  function syncModelUi() {
    if (!host || typeof host.getActiveModelInfo !== 'function') return;
    const info = host.getActiveModelInfo() || {};
    if (elModelIco) elModelIco.innerHTML = modelBrandSvg(info.modelId || '', info.providerHint || '');
    if (elModelName) elModelName.textContent = info.name || t('未配置模型');
    if (elModelTag) {
      if (info.badge) {
        elModelTag.textContent = info.badge;
        elModelTag.className = 'cop-model-tag' + (info.badgeCls ? ' ' + info.badgeCls : '');
      } else {
        elModelTag.classList.add('hidden');
      }
    }
    syncEffortUi();
  }

  function getContextQuickPrompts() {
    const sel = host && host.getSelectedItems ? host.getSelectedItems() : [];
    const cur = host && host.getCurrentItem ? host.getCurrentItem() : null;
    const activeCat = host && host.getActiveCategoryName ? host.getActiveCategoryName() : '';
    const lang = getLang();
    const zh = isZh();

    if (sel.length >= 2) {
      const n = sel.length;
      const list = zh ? [
        { label: `🎛 ${t('切低频 + 轻压缩')} (${n})`, text: `把当前选中的 ${n} 条音频切掉 110Hz 以下低频，轻微柔化高频并做轻度压缩`, autoSend: false },
        { label: `★ ${t('选中批量评 4 星')}`, text: `把当前选中的 ${n} 条音频批量评为 4 星`, autoSend: false },
        { label: `📁 ${t('选中按 UCS 导出')}`, text: `把当前选中的 ${n} 条音频按 UCS 规则导出到指定目录`, autoSend: false },
        { label: `📦 ${t('选中建共享音库')}`, text: `把当前选中的 ${n} 条音频在后台新建一个共享音库`, autoSend: false }
      ] : [
        { label: `🎛 ${t('切低频 + 轻压缩')} (${n})`, text: `Apply a 110 Hz high-pass filter, gentle high-end smoothing, and light compression to the ${n} selected sounds`, autoSend: false },
        { label: `★ ${t('选中批量评 4 星')}`, text: `Batch rate the ${n} selected sounds 4 stars`, autoSend: false },
        { label: `📁 ${t('选中按 UCS 导出')}`, text: `Export the ${n} selected sounds with UCS naming rules to a folder`, autoSend: false },
        { label: `📦 ${t('选中建共享音库')}`, text: `Create a Shared Library in the background with the ${n} selected sounds`, autoSend: false }
      ];
      if (n <= 6) {
        list.splice(1, 0, {
          label: `📊 ${t('送入多轨对比')} (${n})`,
          text: zh ? `把当前选中的 ${n} 条音频开启多轨对比` : `Open Multi-Track Compare for the ${n} selected sounds`,
          autoSend: true
        });
      }
      return { key: `sel:${n}:${lang}`, hint: `${t('针对当前已选')} ${n} ${t('条素材')}`, items: list.slice(0, 4) };
    }

    if (activeCat) {
      const shortCat = activeCat.length > 10 ? activeCat.slice(0, 10) + '…' : activeCat;
      const list = zh ? [
        { label: `🏆 ${t('本分类高分对比')}`, text: `找出「${activeCat}」里评分前 5 的音频在主页列出并开启多轨对比`, autoSend: false },
        { label: `★ ${t('本分类批量评分')}`, text: `把「${activeCat}」分类里的所有音频批量评为 4 星`, autoSend: false },
        { label: `📁 ${t('本分类 UCS 导出')}`, text: `把「${activeCat}」分类里的音频按 UCS 规则导出到指定目录`, autoSend: false },
        { label: `📦 ${t('本分类建共享音库')}`, text: `把「${activeCat}」分类在后台设为共享音库`, autoSend: false }
      ] : [
        { label: `🏆 ${t('本分类高分对比')}`, text: `Find the top 5 highest-rated sounds in "${activeCat}", list them and open Multi-Track Compare`, autoSend: false },
        { label: `★ ${t('本分类批量评分')}`, text: `Batch rate all sounds in "${activeCat}" 4 stars`, autoSend: false },
        { label: `📁 ${t('本分类 UCS 导出')}`, text: `Export sounds in "${activeCat}" using UCS naming rules to a folder`, autoSend: false },
        { label: `📦 ${t('本分类建共享音库')}`, text: `Share the "${activeCat}" category as a LAN Shared Library`, autoSend: false }
      ];
      return { key: `cat:${activeCat}:${lang}`, hint: `${t('当前分类')}：${shortCat}`, items: list };
    }

    if (cur) {
      return {
        key: `cur:${cur.path}:${lang}`,
        hint: t('快捷模板（点击填入并定位光标）'),
        items: zh ? [
          { label: `🎛 ${t('当前音频切低频')}`, text: '把当前选中的音频切掉 110Hz 以下低频并轻微压缩', autoSend: false },
          { label: `🔍 ${t('检索并高分对比')}`, text: '帮我找出评分前 5 的「」在主页列出并开启多轨对比', focusCursorInQuotes: true },
          { label: `📁 ${t('检索并 UCS 导出')}`, text: '帮我检索「」并按 UCS 规则导出到指定目录', focusCursorInQuotes: true },
          { label: `📦 ${t('后台建共享音库')}`, text: '帮我在后台检索「」，新建一个共享音库', focusCursorInQuotes: true }
        ] : [
          { label: `🎛 ${t('当前音频切低频')}`, text: 'Apply a 110 Hz high-pass filter and gentle compression to the current sound', autoSend: false },
          { label: `🔍 ${t('检索并高分对比')}`, text: 'Find the top 5 rated "" sounds, list them and open Multi-Track Compare', focusCursorInQuotes: true },
          { label: `📁 ${t('检索并 UCS 导出')}`, text: 'Search "" sounds and export them with UCS naming rules', focusCursorInQuotes: true },
          { label: `📦 ${t('后台建共享音库')}`, text: 'Search "" in the background and create a Shared Library', focusCursorInQuotes: true }
        ]
      };
    }

    return {
      key: `global:${lang}`,
      hint: t('快捷模板（点击填入并定位光标）'),
      items: zh ? [
        { label: `🔍 ${t('检索并高分对比')}`, text: '帮我找出评分前 5 的「」在主页列出并开启多轨对比', focusCursorInQuotes: true },
        { label: `📁 ${t('检索并 UCS 导出')}`, text: '帮我检索「」并按 UCS 规则导出到指定目录', focusCursorInQuotes: true },
        { label: `📦 ${t('后台建共享音库')}`, text: '帮我在后台检索「」，新建一个共享音库', focusCursorInQuotes: true },
        { label: `❓ ${t('功能入口速查')}`, text: '护耳限幅、多轨对比和 UCS 导出分别在哪里？', autoSend: false }
      ] : [
        { label: `🔍 ${t('检索并高分对比')}`, text: 'Find the top 5 rated "" sounds, list them and open Multi-Track Compare', focusCursorInQuotes: true },
        { label: `📁 ${t('检索并 UCS 导出')}`, text: 'Search "" sounds and export them with UCS naming rules', focusCursorInQuotes: true },
        { label: `📦 ${t('后台建共享音库')}`, text: 'Search "" in the background and create a Shared Library', focusCursorInQuotes: true },
        { label: `❓ ${t('功能入口速查')}`, text: 'Where are Safe Limiter, Multi-Track Compare, and UCS Export?', autoSend: false }
      ]
    };
  }

  onLangChange(() => {
    lastQuickKey = '';
    syncContextUi();
    syncModelUi();
  });

  function syncContextUi() {
    if (!elCtxPill) return;
    const sel = host && host.getSelectedItems ? host.getSelectedItems() : [];
    const cur = host && host.getCurrentItem ? host.getCurrentItem() : null;
    if (sel.length > 1) {
      elCtxPill.textContent = `${t('已选')} ${sel.length} ${t('条')}`;
      elCtxPill.classList.add('active');
    } else if (cur) {
      const nm = String(cur.name || '').replace(/\.[^.]+$/, '');
      elCtxPill.textContent = nm.length > 14 ? nm.slice(0, 14) + '…' : nm;
      elCtxPill.classList.add('active');
    } else {
      const total = state.megaMode ? (state.megaTotal || 0) : (state.items ? state.items.length : 0);
      elCtxPill.textContent = `${total.toLocaleString()} ${t('条素材')}`;
      elCtxPill.classList.remove('active');
    }
    if (elTurns) {
      const turns = Math.floor(history.length / 2);
      elTurns.textContent = `${turns} ${t('轮')}`;
    }
    if (elHistCnt) {
      elHistCnt.textContent = String(sessions.length);
      elHistCnt.classList.toggle('hidden', sessions.length === 0);
    }
    if (isEmpty) renderWelcome(false);
  }

  function renderWelcome(force = true) {
    const spec = getContextQuickPrompts();
    if (!force && spec.key === lastQuickKey && elMessages.querySelector('.cop-welcome')) return;
    lastQuickKey = spec.key;
    elMessages.textContent = '';
    const box = document.createElement('div');
    box.className = 'cop-welcome';
    const sub = document.createElement('div');
    sub.className = 'cop-welcome-sub';
    sub.textContent = spec.hint;
    const chips = document.createElement('div');
    chips.className = 'cop-quick-chips';
    for (const q of spec.items) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cop-quick-chip';
      b.textContent = q.label;
      b.title = q.text;
      b.addEventListener('click', () => {
        if (q.autoSend) {
          void sendPrompt(q.text);
          return;
        }
        elInput.value = q.text;
        elInput.focus();
        if (q.focusCursorInQuotes) {
          let idx = q.text.indexOf('「」');
          if (idx < 0) idx = q.text.indexOf('""');
          if (idx >= 0) elInput.setSelectionRange(idx + 1, idx + 1);
        } else {
          elInput.setSelectionRange(q.text.length, q.text.length);
        }
      });
      chips.appendChild(b);
    }
    box.append(sub, chips);
    elMessages.appendChild(box);
    setEmptyState(true);
  }

  function clearWelcomeIfPresent() {
    const w = elMessages.querySelector('.cop-welcome');
    if (w) w.remove();
    if (isEmpty) setEmptyState(false);
  }

  function appendUserBubble(text) {
    clearWelcomeIfPresent();
    const row = document.createElement('div');
    row.className = 'cop-msg user';
    const bub = document.createElement('div');
    bub.className = 'cop-bubble';
    bub.textContent = text;
    row.appendChild(bub);
    elMessages.appendChild(row);
    scrollBottom();
    return row;
  }

  function createAssistantBubble(initialText = '') {
    clearWelcomeIfPresent();
    const row = document.createElement('div');
    row.className = 'cop-msg assistant';
    const bub = document.createElement('div');
    bub.className = 'cop-bubble';
    const txtEl = document.createElement('div');
    txtEl.className = 'cop-text';
    txtEl.textContent = initialText;
    const stepsEl = document.createElement('div');
    stepsEl.className = 'cop-steps hidden';
    const cardsEl = document.createElement('div');
    cardsEl.className = 'cop-cards hidden';
    const pillsEl = document.createElement('div');
    pillsEl.className = 'cop-pills hidden';
    bub.append(txtEl, stepsEl, cardsEl, pillsEl);
    row.appendChild(bub);
    elMessages.appendChild(row);
    scrollBottom();

    const recordedSteps = [];
    const addStep = (label, status = 'running') => {
      stepsEl.classList.remove('hidden');
      const s = document.createElement('div');
      s.className = `cop-step ${status}`;
      const ico = document.createElement('span');
      ico.className = 'cop-step-ico';
      ico.textContent = status === 'ok' ? '✓' : (status === 'err' ? '✕' : (status === 'warn' ? '!' : '⟳'));
      const lbl = document.createElement('span');
      lbl.className = 'cop-step-lbl';
      lbl.textContent = label;
      s.append(ico, lbl);
      stepsEl.appendChild(s);
      const rec = { label: String(label || ''), status };
      recordedSteps.push(rec);
      scrollBottom();
      return {
        update(nextLabel, nextStatus) {
          if (nextLabel != null) { lbl.textContent = nextLabel; rec.label = String(nextLabel); }
          if (nextStatus) {
            rec.status = nextStatus;
            s.className = `cop-step ${nextStatus}`;
            ico.textContent = nextStatus === 'ok' ? '✓' : (nextStatus === 'err' ? '✕' : (nextStatus === 'warn' ? '!' : '⟳'));
          }
          scrollBottom();
        }
      };
    };

    const addPill = (label, onClick, cls = '') => {
      pillsEl.classList.remove('hidden');
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'cop-act-pill' + (cls ? ' ' + cls : '');
      b.textContent = label;
      b.addEventListener('click', () => onClick(b));
      pillsEl.appendChild(b);
      scrollBottom();
      return b;
    };

    const addCard = (el) => {
      cardsEl.classList.remove('hidden');
      cardsEl.appendChild(el);
      scrollBottom();
    };

    return {
      row, bub, txtEl, stepsEl, cardsEl, pillsEl,
      setText(s) { txtEl.textContent = s || ''; txtEl.classList.toggle('hidden', !s); scrollBottom(); },
      getSteps: () => recordedSteps.map((x) => ({ label: x.label, status: x.status })),
      addStep, addPill, addCard
    };
  }

  function syncActiveSessionRecord() {
    if (!history.length) return;
    const now = Date.now();
    if (!activeSessionId) activeSessionId = makeSessionId();
    let sess = sessions.find((s) => s.id === activeSessionId);
    const firstUser = history.find((m) => m.role === 'user');
    const title = String(firstUser ? firstUser.content : '').replace(/\s+/g, ' ').trim().slice(0, 26) || t('历史会话');
    if (!sess) {
      sess = { id: activeSessionId, title, createdAt: now, updatedAt: now, messages: [], lastResultQuery: '', lastResultPaths: [] };
      sessions.unshift(sess);
    }
    sess.title = title;
    sess.updatedAt = now;
    sess.messages = history.map((m) => ({
      role: m.role,
      content: m.content,
      llmContent: m.llmContent || m.content,
      steps: Array.isArray(m.steps) ? m.steps.slice(0, 10) : undefined
    }));
    sess.lastResultQuery = lastResultQuery || '';
    sess.lastResultPaths = lastResultItems.slice(0, 60).map((it) => it && it.path).filter(Boolean);
    saveSessionsToDisk();
  }

  function pushHistoryTurn(userText, assistantDisplay, assistantLlmSummary, steps = []) {
    history.push({ role: 'user', content: String(userText || '').slice(0, 800) });
    history.push({
      role: 'assistant',
      content: String(assistantDisplay || '').slice(0, 800),
      llmContent: String(assistantLlmSummary || assistantDisplay || '').slice(0, 600),
      steps: Array.isArray(steps) && steps.length ? steps.slice(0, 10) : undefined
    });
    const maxMsgs = MAX_SESSION_TURNS * 2;
    if (history.length > maxMsgs) history = history.slice(history.length - maxMsgs);
    syncActiveSessionRecord();
    syncContextUi();
  }

  function buildLlmHistoryMessages() {
    const winMsgs = LLM_WINDOW_TURNS * 2;
    if (history.length <= winMsgs) {
      return history.map((m) => ({ role: m.role, content: m.llmContent || m.content }));
    }
    const older = history.slice(0, history.length - winMsgs);
    const recent = history.slice(history.length - winMsgs);
    const digests = [];
    for (let i = 0; i < older.length; i += 2) {
      const u = String(older[i]?.content || '').slice(0, 42);
      const a = String(older[i + 1]?.llmContent || older[i + 1]?.content || '').slice(0, 60);
      if (u) digests.push(`U:${u} => A:${a}`);
    }
    const summaryText = `[Earlier session summary (${Math.floor(older.length / 2)} turns): ${digests.slice(-6).join(' | ')}]`;
    return [
      { role: 'assistant', content: summaryText },
      ...recent.map((m) => ({ role: m.role, content: m.llmContent || m.content }))
    ];
  }

  function closeHistoryPop() {
    histPopOpen = false;
    if (elHistPop) elHistPop.classList.add('hidden');
    if (elHistBtn) elHistBtn.classList.remove('open');
  }

  async function switchToSession(sessionId) {
    const sess = sessions.find((s) => s.id === sessionId);
    if (!sess) return;
    if (busy) { runSeq++; setBusy(false); }
    closeHistoryPop();
    activeSessionId = sess.id;
    history = (sess.messages || []).map((m) => ({
      role: m.role,
      content: String(m.content || ''),
      llmContent: String(m.llmContent || m.content || ''),
      steps: Array.isArray(m.steps) ? m.steps : undefined
    }));
    lastResultQuery = sess.lastResultQuery || '';
    lastResultItems = [];
    elMessages.textContent = '';
    setEmptyState(history.length === 0);
    for (const m of history) {
      if (m.role === 'user') {
        appendUserBubble(m.content);
      } else {
        const b = createAssistantBubble(m.content);
        if (Array.isArray(m.steps)) {
          for (const st of m.steps) b.addStep(st.label, st.status || 'ok');
        }
      }
    }
    syncContextUi();
    scrollBottom();
    if (Array.isArray(sess.lastResultPaths) && sess.lastResultPaths.length && host && host.hydratePaths) {
      try {
        await host.hydratePaths(sess.lastResultPaths);
        lastResultItems = sess.lastResultPaths.map((p) => state.byPath.get(p)).filter(Boolean);
      } catch { /* ignore */ }
    }
  }

  function renderHistoryPop() {
    if (!elHistList) return;
    elHistList.textContent = '';
    if (!sessions.length) {
      const emp = document.createElement('div');
      emp.className = 'cop-hist-empty';
      emp.textContent = t('暂无历史会话');
      elHistList.appendChild(emp);
      if (elHistClear) elHistClear.classList.add('hidden');
      return;
    }
    if (elHistClear) elHistClear.classList.remove('hidden');
    for (const sess of sessions) {
      const row = document.createElement('div');
      row.className = 'cop-hist-row' + (sess.id === activeSessionId ? ' active' : '');
      const main = document.createElement('div');
      main.className = 'cop-hist-main';
      const ttl = document.createElement('div');
      ttl.className = 'cop-hist-title';
      ttl.textContent = sess.title || t('未命名会话');
      ttl.title = sess.title || '';
      const meta = document.createElement('div');
      meta.className = 'cop-hist-meta mono';
      const turns = Math.floor((sess.messages ? sess.messages.length : 0) / 2);
      meta.textContent = `${turns} ${t('轮')} · ${fmtRelTime(sess.updatedAt)}`;
      main.append(ttl, meta);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'cop-hist-del';
      del.title = t('删除会话');
      del.textContent = '×';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        sessions = sessions.filter((x) => x.id !== sess.id);
        saveSessionsToDisk();
        if (activeSessionId === sess.id) {
          activeSessionId = '';
          history = [];
          lastResultItems = [];
          lastResultQuery = '';
          renderWelcome(true);
        }
        syncContextUi();
        renderHistoryPop();
      });
      row.addEventListener('click', () => { void switchToSession(sess.id); });
      row.append(main, del);
      elHistList.appendChild(row);
    }
  }

  function toggleHistoryPop() {
    histPopOpen = !histPopOpen;
    if (histPopOpen) {
      renderHistoryPop();
      if (elHistPop) elHistPop.classList.remove('hidden');
      if (elHistBtn) elHistBtn.classList.add('open');
    } else {
      closeHistoryPop();
    }
  }

  function resetChat() {
    if (busy) {
      runSeq++;
      setBusy(false);
    }
    closeHistoryPop();
    const hadPrev = history.length > 0;
    if (hadPrev) syncActiveSessionRecord();
    activeSessionId = '';
    history = [];
    lastResultItems = [];
    lastResultQuery = '';
    renderWelcome(true);
    syncContextUi();
    if (toast) toast(hadPrev ? t('已保存旧会话并开启新对话') : t('已开启新对话'));
  }

  function setBusy(next) {
    busy = !!next;
    if (elSend) {
      elSend.textContent = busy ? t('停止') : t('发送');
      elSend.classList.toggle('danger-soft', busy);
      elSend.classList.toggle('primary', !busy);
    }
  }

  async function resolveActionItems(act, pipeItems) {
    const rawSrc = String(act.source || '').trim().toLowerCase();
    const src = rawSrc || (act.category ? 'category' : (pipeItems && pipeItems.length ? 'pipe' : 'selected'));
    if (src === 'category') {
      const catName = String(act.category || act.name || '').trim();
      const found = catName && host.resolveCategoryByName ? host.resolveCategoryByName(catName) : null;
      if (!found) return { items: [], cat: null, catIds: [], error: catName ? `${t('未找到分类')}「${catName}」` : t('未指定分类') };
      const items = host.getItemsInCategory ? await host.getItemsInCategory(found.cat.id) : [];
      return { items, cat: found.cat, catIds: found.subtreeIds };
    }
    if (src === 'pipe') {
      if (pipeItems && pipeItems.length) return { items: pipeItems.slice(), cat: null, catIds: [] };
      if (lastResultItems.length) return { items: lastResultItems.slice(), cat: null, catIds: [] };
      return { items: [], cat: null, catIds: [], error: t('上一步未匹配到音频') };
    }
    if (src === 'last_results') {
      if (lastResultItems.length) return { items: lastResultItems.slice(), cat: null, catIds: [] };
      if (pipeItems && pipeItems.length) return { items: pipeItems.slice(), cat: null, catIds: [] };
      return { items: [], cat: null, catIds: [], error: t('暂无上次检索结果') };
    }
    if (src === 'selected') {
      const sel = host.getSelectedItems ? host.getSelectedItems() : [];
      if (sel.length) return { items: sel, cat: null, catIds: [] };
      const cur = host.getCurrentItem ? host.getCurrentItem() : null;
      if (cur) return { items: [cur], cat: null, catIds: [] };
      return { items: [], cat: null, catIds: [], error: t('请先在列表中选中至少一条音频') };
    }
    if (src === 'current') {
      const cur = host.getCurrentItem ? host.getCurrentItem() : null;
      if (cur) return { items: [cur], cat: null, catIds: [] };
      const sel = host.getSelectedItems ? host.getSelectedItems() : [];
      return sel.length ? { items: [sel[0]], cat: null, catIds: [] } : { items: [], cat: null, catIds: [], error: t('当前未选中音频') };
    }
    if (src === 'basket') {
      const b = host.getBasketItems ? host.getBasketItems() : [];
      return { items: b, cat: null, catIds: [], error: b.length ? '' : t('收集篮为空') };
    }
    if (src === 'collection') {
      const items = host.getCollectionItems ? host.getCollectionItems(act.name || '') : [];
      return { items, cat: null, catIds: [], error: items.length ? '' : t('未找到该资料库或为空') };
    }
    if (src === 'all') {
      const items = host.filterLocalTracks ? await host.filterLocalTracks({ minRating: act.minRating, limit: act.limit || 300 }) : [];
      return { items, cat: null, catIds: [] };
    }
    return { items: pipeItems ? pipeItems.slice() : [], cat: null, catIds: [] };
  }

  function applyPostFilters(items, act) {
    let out = Array.isArray(items) ? items.filter((it) => it && !it.missing) : [];
    const minR = Number(act.minRating);
    const maxR = Number(act.maxRating);
    if (Number.isFinite(minR) && minR > 0) out = out.filter((it) => (Number(it.rating) || 0) >= minR);
    if (Number.isFinite(maxR) && maxR > 0 && maxR < 5) out = out.filter((it) => (Number(it.rating) || 0) <= maxR);
    const fmt = String(act.format || '').trim().toUpperCase();
    if (fmt) {
      out = out.filter((it) => String(it.name || '').split('.').pop().toUpperCase() === fmt);
    }
    const minD = Number(act.minDur);
    const maxD = Number(act.maxDur);
    if (Number.isFinite(minD) && minD > 0) out = out.filter((it) => Number(it.meta?.duration || it.duration || 0) >= minD);
    if (Number.isFinite(maxD) && maxD > 0) out = out.filter((it) => {
      const d = Number(it.meta?.duration || it.duration || 0);
      return d > 0 && d <= maxD;
    });
    const sortBy = String(act.sortBy || 'score').toLowerCase();
    if (sortBy === 'rating') {
      out = out.slice().sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
    } else if (sortBy === 'duration') {
      out = out.slice().sort((a, b) => Number(b.meta?.duration || b.duration || 0) - Number(a.meta?.duration || a.duration || 0));
    } else if (sortBy === 'name') {
      out = out.slice().sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
    }
    const lim = Math.max(1, Math.min(300, Number(act.limit) || 36));
    return out.slice(0, lim);
  }

  function buildConfirmCard({ title, detail, confirmLabel, extraBuilder, onConfirm }) {
    const card = document.createElement('div');
    card.className = 'cop-confirm-card';
    const hd = document.createElement('div');
    hd.className = 'cop-confirm-title';
    hd.textContent = title;
    const dt = document.createElement('div');
    dt.className = 'cop-confirm-detail';
    dt.textContent = detail;
    card.append(hd, dt);
    if (typeof extraBuilder === 'function') extraBuilder(card);
    const ops = document.createElement('div');
    ops.className = 'cop-confirm-ops';
    const btnOk = document.createElement('button');
    btnOk.type = 'button';
    btnOk.className = 'btn small primary';
    btnOk.textContent = confirmLabel || t('确认执行');
    const btnNo = document.createElement('button');
    btnNo.type = 'button';
    btnNo.className = 'btn small ghost';
    btnNo.textContent = t('取消');
    ops.append(btnOk, btnNo);
    card.appendChild(ops);

    btnNo.addEventListener('click', () => {
      btnOk.disabled = true;
      btnNo.disabled = true;
      card.classList.add('canceled');
      dt.textContent = t('已取消此操作');
    });
    btnOk.addEventListener('click', async () => {
      btnOk.disabled = true;
      btnNo.disabled = true;
      btnOk.textContent = t('执行中…');
      try {
        const res = await onConfirm({ card, detailEl: dt, opsEl: ops });
        if (res && res.canceled) {
          btnOk.disabled = false;
          btnNo.disabled = false;
          btnOk.textContent = confirmLabel || t('确认执行');
          return;
        }
        card.classList.add('done');
        ops.remove();
        if (res && res.summary) dt.textContent = res.summary;
        if (res && Array.isArray(res.afterButtons) && res.afterButtons.length) {
          const post = document.createElement('div');
          post.className = 'cop-confirm-ops';
          for (const ab of res.afterButtons) {
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'btn small ' + (ab.cls || 'ghost');
            b.textContent = ab.label;
            b.addEventListener('click', () => ab.onClick(b));
            post.appendChild(b);
          }
          card.appendChild(post);
        }
      } catch (err) {
        btnOk.disabled = false;
        btnNo.disabled = false;
        btnOk.textContent = t('重试');
        dt.textContent = `${t('执行失败')}：${err && err.message ? err.message : err}`;
      }
      scrollBottom();
    });
    return card;
  }

  async function executeActions(actions, uiBub, seq, { requestedCount = 0 } = {}) {
    let pipeItems = [];
    let lastCreatedCat = null;
    const logs = [];

    const resolveCatRef = (rawName) => {
      const s = String(rawName || '').trim();
      if (!s || /^(current|当前|当前分类|当前所选分类|this)$/i.test(s)) {
        const cur = host.getActiveCategory ? host.getActiveCategory() : null;
        if (cur && host.resolveCategoryByName) return host.resolveCategoryByName(cur.name) || { cat: cur, subtreeIds: [cur.id] };
        return cur ? { cat: cur, subtreeIds: [cur.id] } : null;
      }
      return host.resolveCategoryByName ? host.resolveCategoryByName(s) : null;
    };

    for (const act of actions) {
      if (seq !== runSeq) break;
      const type = String(act.type || '').trim();

      if (type === 'search_audio') {
        const q = String(act.query || '').trim();
        const mode = String(act.mode || (q ? 'ai' : 'local')).toLowerCase();
        const rawCatFilter = String(act.category || '').trim();
        const resolvedCat = rawCatFilter ? resolveCatRef(rawCatFilter) : null;
        const catFilter = resolvedCat ? resolvedCat.cat.name : rawCatFilter;
        const explicitActLimit = Number(act.limit);
        const effLimit = (requestedCount > 0 && (!Number.isFinite(explicitActLimit) || explicitActLimit <= 0 || explicitActLimit === 24))
          ? requestedCount
          : (Number.isFinite(explicitActLimit) && explicitActLimit > 0 ? explicitActLimit : (requestedCount || 24));
        const actWithLimit = { ...act, limit: effLimit };
        const st = uiBub.addStep(q ? `${t('后台检索')}「${q}」…` : t('正在筛选素材库…'), 'running');
        let rawItems = [];
        if (mode === 'local' || !q) {
          rawItems = host.filterLocalTracks ? await host.filterLocalTracks({
            query: q,
            category: catFilter,
            minRating: act.minRating,
            maxRating: act.maxRating,
            format: act.format,
            minDur: act.minDur,
            maxDur: act.maxDur,
            sortBy: act.sortBy,
            limit: Math.max(80, effLimit * 2)
          }) : [];
        } else {
          let pool = null;
          let categoryIds = [];
          if (resolvedCat && host.getItemsInCategory) {
            categoryIds = Array.isArray(resolvedCat.subtreeIds) ? resolvedCat.subtreeIds : [resolvedCat.cat.id];
            pool = await host.getItemsInCategory(resolvedCat.cat.id);
          }
          const res = host.gatherTracks
            ? await host.gatherTracks(q, {
                maxResults: Math.max(120, effLimit * 3),
                pool,
                categoryIds,
                minRating: Number(act.minRating) || 0,
                sortBy: act.sortBy || '',
                skipUcs: true,
                onStatus: (m) => st.update(m, 'running')
              })
            : { items: [] };
          rawItems = Array.isArray(res?.items) ? res.items : [];
          if (pool && pool.length) {
            const pSet = new Set(pool.map((x) => x.path));
            rawItems = rawItems.filter((x) => pSet.has(x.path));
          }
        }
        const filtered = applyPostFilters(rawItems, actWithLimit);
        pipeItems = filtered;
        if (filtered.length) {
          lastResultItems = filtered.slice();
          lastResultQuery = q || catFilter || t('筛选结果');
        }
        const label = String(act.viewTitle || '').trim() || (q ? `${t('AI 检索')} · ${q}` : t('AI 筛选结果'));
        if (act.showInMain && filtered.length && host.showAiResultsInMain) {
          host.showAiResultsInMain(filtered, { label, query: q });
          st.update(`${t('已列出')} ${filtered.length} ${t('条结果')}（${label}）`, 'ok');
        } else if (filtered.length) {
          st.update(`${t('后台命中')} ${filtered.length} ${t('条素材')}`, 'ok');
          if (!actions.some((a) => a.type === 'show_in_main' || a.type === 'open_compare')) {
            uiBub.addPill(`${t('在主列表查看')} (${filtered.length})`, () => {
              if (host.showAiResultsInMain) host.showAiResultsInMain(filtered, { label, query: q });
            });
          }
        } else {
          st.update(t('未在当前库中找到匹配素材'), 'warn');
        }
        logs.push(`search_audio(${q || 'local'})=${filtered.length}`);
        continue;
      }

      if (type === 'select_scope') {
        const res = await resolveActionItems({ ...act, source: act.scope || 'selected' }, pipeItems);
        const filtered = applyPostFilters(res.items, { ...act, limit: act.limit || 500 });
        pipeItems = filtered;
        if (filtered.length) lastResultItems = filtered.slice();
        uiBub.addStep(
          filtered.length
            ? `${t('已锁定范围')}：${filtered.length} ${t('条素材')}`
            : (res.error || t('范围内无可用素材')),
          filtered.length ? 'ok' : 'warn'
        );
        logs.push(`select_scope=${filtered.length}`);
        continue;
      }

      if (type === 'show_in_main') {
        if (act.category && host.resolveCategoryByName && host.navigateToCategory) {
          const cf = host.resolveCategoryByName(act.category);
          if (cf) {
            host.navigateToCategory(cf.cat.id);
            uiBub.addStep(`${t('已切换至分类')}「${cf.cat.name}」`, 'ok');
            logs.push(`nav_cat(${cf.cat.name})`);
            continue;
          }
        }
        const res = await resolveActionItems({ ...act, source: act.source || 'pipe' }, pipeItems);
        if (!res.items.length) {
          uiBub.addStep(res.error || t('没有可展示的结果'), 'warn');
          continue;
        }
        const title = String(act.title || '').trim() || (lastResultQuery ? `${t('AI 检索')} · ${lastResultQuery}` : t('AI 检索结果'));
        if (host.showAiResultsInMain) host.showAiResultsInMain(res.items, { label: title, query: lastResultQuery });
        uiBub.addStep(`${t('已在主列表展示')} ${res.items.length} ${t('条')}`, 'ok');
        logs.push(`show_in_main=${res.items.length}`);
        continue;
      }

      if (type === 'open_compare') {
        const res = await resolveActionItems({ ...act, source: act.source || (pipeItems.length ? 'pipe' : 'selected') }, pipeItems);
        const lim = Math.max(1, Math.min(6, Number(act.limit) || 6));
        const tracks = res.items.slice(0, lim);
        if (!tracks.length) {
          uiBub.addStep(res.error || t('没有可加入对比的音频'), 'warn');
          continue;
        }
        if (host.openCompare) host.openCompare(tracks, { autoPlay: !!act.autoPlay });
        uiBub.addStep(`${t('已开启')} ${tracks.length} ${t('轨对比（按 Tab 轮切独听）')}`, 'ok');
        logs.push(`open_compare=${tracks.length}`);
        continue;
      }

      if (type === 'batch_rate') {
        const rating = Math.max(0, Math.min(5, Math.round(Number(act.rating) || 0)));
        const res = await resolveActionItems(act, pipeItems);
        if (!res.items.length && !res.catIds.length) {
          uiBub.addStep(res.error || t('未找到要评分的素材'), 'warn');
          continue;
        }
        const cnt = res.items.length;
        const scopeName = res.cat ? `「${res.cat.name}」` : `${cnt} ${t('条素材')}`;
        const doRate = async () => {
          const r = await host.batchRate(res.items, rating, { catIds: res.catIds, label: scopeName });
          return r;
        };
        if (cnt > AUTO_RATE_LIMIT) {
          uiBub.addCard(buildConfirmCard({
            title: `${t('确认批量评分')}（${rating} ★）`,
            detail: `${t('将把')} ${scopeName}（${cnt} ${t('条')}）${t('全部设为')} ${rating} ★`,
            confirmLabel: `${t('确认评为')} ${rating} ★`,
            onConfirm: async () => {
              const r = await doRate();
              return {
                summary: `${t('已批量评分')} ${r.count} ${t('条')} → ${rating} ★`,
                afterButtons: r.undo ? [{
                  label: `↶ ${t('撤回评分')}`,
                  onClick: (b) => { r.undo(); b.disabled = true; b.textContent = t('已撤回'); }
                }] : []
              };
            }
          }));
        } else {
          const st = uiBub.addStep(`${t('正在评分')}…`, 'running');
          const r = await doRate();
          st.update(`${t('已将')} ${r.count} ${t('条设为')} ${rating} ★`, 'ok');
          if (r && r.undo) {
            uiBub.addPill(`↶ ${t('撤回评分')}`, (b) => { r.undo(); b.disabled = true; b.textContent = t('已撤回'); });
          }
        }
        logs.push(`batch_rate(${rating})=${cnt}`);
        continue;
      }

      if (type === 'batch_tag_notes') {
        const res = await resolveActionItems(act, pipeItems);
        if (!res.items.length && !res.catIds.length) {
          uiBub.addStep(res.error || t('未找到要标注的素材'), 'warn');
          continue;
        }
        const st = uiBub.addStep(t('正在批量更新备注/UCS…'), 'running');
        const r = await host.batchTagNotes(res.items, {
          notes: act.notes,
          appendNotes: act.appendNotes !== false,
          ucsCatId: act.ucsCatId,
          catIds: res.catIds
        });
        st.update(`${t('已更新')} ${r.count} ${t('条元数据')}`, 'ok');
        if (r && r.undo) {
          uiBub.addPill(`↶ ${t('撤回修改')}`, (b) => { r.undo(); b.disabled = true; b.textContent = t('已撤回'); });
        }
        logs.push(`batch_tag_notes=${r.count}`);
        continue;
      }

      if (type === 'apply_fx') {
        const res = await resolveActionItems({ ...act, source: act.source || 'selected' }, pipeItems);
        if (!res.items.length) {
          uiBub.addStep(res.error || t('请先在列表中选中要处理的音频'), 'warn');
          continue;
        }
        const st = uiBub.addStep(`${t('正在应用效果器至')} ${res.items.length} ${t('条音频')}…`, 'running');
        const r = await host.applyFxToItems(res.items, act);
        const fxDesc = fmtFxSummary(act);
        st.update(`${t('已处理')} ${r.count} ${t('条')}：${fxDesc}`, 'ok');
        if (r && r.undo) {
          uiBub.addPill(`↶ ${t('撤回效果')}`, (b) => { r.undo(); b.disabled = true; b.textContent = t('已撤回'); });
        }
        uiBub.addPill(`🎛 ${t('打开效果器')}`, () => { if (host.openPanel) host.openPanel('fx'); });
        logs.push(`apply_fx(${r.count}):${fxDesc}`);
        continue;
      }

      if (type === 'create_open_repo') {
        const res = await resolveActionItems(act, pipeItems);
        const items = res.items;
        const catIds = act.category && res.cat ? [res.cat.id] : [];
        if (!items.length && !catIds.length) {
          uiBub.addStep(res.error || t('没有可加入共享音库的音频'), 'warn');
          continue;
        }
        const minR = Number(act.minRating) || 0;
        const matchedCnt = items.filter((it) => !minR || (Number(it.rating) || 0) >= minR).length;
        const st = uiBub.addStep(t('正在后台创建共享音库…'), 'running');
        const r = await host.createOpenRepo({
          name: String(act.name || '').trim(),
          items: catIds.length ? [] : items,
          catIds,
          minRating: minR,
          pin: String(act.pin || '').trim(),
          useModified: act.useModified || 'auto',
          expectedCount: matchedCnt
        });
        if (r && r.ok) {
          const dispCnt = Number(r.count) || matchedCnt || items.length;
          st.update(`${t('已创建共享音库')}「${r.name}」（${dispCnt} ${t('条')}）`, 'ok');
          uiBub.addPill(`📦 ${t('查看共享音库')}`, () => { if (host.openPanel) host.openPanel('lan_repos'); });
          logs.push(`create_open_repo(${r.name})=${r.count}`);
        } else {
          st.update(`${t('创建仓库失败')}：${r?.error || ''}`, 'err');
        }
        continue;
      }

      if (type === 'add_to_open_repo') {
        const res = await resolveActionItems(act, pipeItems);
        const items = res.items;
        const catIds = act.category && res.cat ? [res.cat.id] : [];
        if (!items.length && !catIds.length) {
          uiBub.addStep(res.error || t('没有可加入仓库的音频'), 'warn');
          continue;
        }
        const st = uiBub.addStep(t('正在后台写入共享音库…'), 'running');
        const r = await host.addToOpenRepo({
          repoName: String(act.repoName || '').trim(),
          repoId: String(act.repoId || '').trim(),
          groupName: String(act.groupName || '').trim(),
          items: catIds.length ? [] : items,
          catIds
        });
        if (r && r.ok) {
          st.update(`${t('已加入仓库')}「${r.repoName}」${r.groupName ? ` / ${r.groupName}` : ''}（+${items.length || r.added}）`, 'ok');
          uiBub.addPill(`📦 ${t('查看共享音库')}`, () => { if (host.openPanel) host.openPanel('lan_repos'); });
          logs.push(`add_to_open_repo(${r.repoName})`);
        } else {
          st.update(`${t('加入仓库失败')}：${r?.error || ''}`, 'err');
        }
        continue;
      }

      if (type === 'ucs_export') {
        const res = await resolveActionItems(act, pipeItems);
        const items = res.items.filter((it) => it && !it.missing);
        if (!items.length) {
          uiBub.addStep(res.error || t('没有可导出的匹配音频'), 'warn');
          continue;
        }
        const st = uiBub.addStep(`${t('正在为')} ${items.length} ${t('条素材匹配 UCS v8.2.1…')}`, 'running');
        const ucsMap = host.classifyUcs ? await host.classifyUcs(items) : new Map();
        const fmt = String(act.format || 'orig').toLowerCase();
        const sr = Number(act.sampleRate) || 0;
        const byCat = act.byCategory !== false;
        const entries = items.map((it, idx) => {
          const cid = (ucsMap && ucsMap.get(it.path)) || it.ucsCatId || it.ucs?.catId || '__AUTO__';
          const sug = getUcsEntry(cid) || suggestUcsForItem(it);
          const fRes = formatUcsExportName(it, {
            catId: sug ? sug.id : '__AUTO__',
            template: String(act.template || '{CatID}_{FXName}_{CreatorID}_{SourceID}'),
            creator: String(act.creator || 'SB'),
            source: String(act.sourceId || 'PROJ01'),
            index: idx + 1
          });
          const targetName = fRes.targetName;
          return { src: it.path, origName: it.name, targetName, catId: fRes.catId, catFolder: fRes.catFolder, notes: it.notes || '' };
        });
        st.update(`${t('UCS 匹配完成')}（${entries.length} ${t('条')}），${t('等待确认导出')}`, 'ok');

        let chosenDir = String(act.destDir || '').trim();
        let dirValEl = null;
        let dirRowEl = null;
        uiBub.addCard(buildConfirmCard({
          title: `📁 ${t('确认按 UCS 规则导出')}（${entries.length} ${t('条')}）`,
          detail: `${t('仅安全复制重命名，原文件不动')} · ${byCat ? t('按大类建子目录') : t('平铺目录')}`,
          confirmLabel: `✓ ${t('确认导出')}`,
          extraBuilder: (card) => {
            const row = document.createElement('div');
            row.className = 'cop-dir-row';
            dirRowEl = row;
            dirValEl = document.createElement('span');
            dirValEl.className = 'cop-dir-path mono';
            dirValEl.textContent = chosenDir || t('（导出时选择文件夹）');
            const pickBtn = document.createElement('button');
            pickBtn.type = 'button';
            pickBtn.className = 'imp-btn';
            pickBtn.textContent = t('选择目录…');
            pickBtn.addEventListener('click', async () => {
              const picked = host.pickFolder ? await host.pickFolder(t('选择 UCS 导出目录')) : '';
              if (picked) {
                chosenDir = picked;
                dirValEl.textContent = chosenDir;
              }
            });
            row.append(dirValEl, pickBtn);
            card.appendChild(row);
          },
          onConfirm: async () => {
            const r = await host.ucsExport({ entries, destDir: chosenDir || '', byCategory: byCat, format: fmt, sampleRate: sr });
            if (r && r.canceled) return { canceled: true };
            if (!r || !r.ok) throw new Error(r?.error || t('导出失败'));
            if (dirRowEl) dirRowEl.classList.add('hidden');
            st.update(`${t('导出完成')}（${r.copied} ${t('条')}）`, 'ok');
            return {
              summary: `${t('导出完成')}：${r.copied} ${t('条已导出至')} ${r.destDir}`,
              afterButtons: r.destDir ? [{
                label: `📂 ${t('打开导出目录')}`,
                onClick: () => { if (host.openFolder) host.openFolder(r.destDir); }
              }] : []
            };
          }
        }));
        logs.push(`ucs_export_ready=${entries.length}`);
        continue;
      }

      if (type === 'lan_send') {
        const res = await resolveActionItems(act, pipeItems);
        const items = res.items;
        const catIds = act.category && res.cat ? [res.cat.id] : [];
        if (!items.length && !catIds.length) {
          uiBub.addStep(res.error || t('没有可发送的音频'), 'warn');
          continue;
        }
        const st = uiBub.addStep(t('正在检测局域网在线设备…'), 'running');
        const peers = host.getFreshLanPeers
          ? await host.getFreshLanPeers()
          : (host.getLanState ? (host.getLanState().peers || []) : []);
        const wantNames = [];
        if (Array.isArray(act.peerNames)) {
          for (const pn of act.peerNames) { const s = String(pn || '').trim().toLowerCase(); if (s) wantNames.push(s); }
        }
        if (act.peerName && String(act.peerName).trim()) wantNames.push(String(act.peerName).trim().toLowerCase());
        const wantAll = String(act.targetPeers || '').toLowerCase() === 'all' || wantNames.length === 0;
        const matched = wantNames.length
          ? peers.filter((p) => {
              const nm = String(p.name || p.deviceName || '').toLowerCase();
              const id = String(p.deviceId || '').toLowerCase();
              return wantNames.some((w) => nm.includes(w) || id === w);
            })
          : (wantAll ? peers : (peers.length === 1 ? peers : []));
        const bundleName = String(act.bundleName || '').trim() || (res.cat ? res.cat.name : `${t('AI 选集')} (${items.length})`);
        if (matched.length) {
          const peerLabels = matched.map((p) => p.name || p.deviceName || p.ip).join('、');
          st.update(`${t('正在隔空发送')} ${items.length} ${t('条')} → ${peerLabels}…`, 'running');
          const r = await host.lanSendDirect({
            peerIds: matched.map((p) => p.deviceId),
            bundleName,
            items: catIds.length ? [] : items,
            catIds
          });
          if (r && r.ok) {
            st.update(`${t('已向')}「${peerLabels}」${t('发起发送')}（${items.length} ${t('条')}）`, 'ok');
            const jobIds = Array.isArray(r.jobs) ? r.jobs.map((j) => j && j.jobId).filter(Boolean) : (r.jobId ? [r.jobId] : []);
            if (jobIds.length && host.cancelLanJob) {
              uiBub.addPill(`✕ ${t('取消发送')}`, async (b) => {
                for (const jid of jobIds) await host.cancelLanJob(jid);
                b.disabled = true;
                b.textContent = t('已取消');
              });
            }
            uiBub.addPill(`📡 ${t('查看传输')}`, () => { if (host.openPanel) host.openPanel('lan_send'); });
          } else {
            st.update(`${t('发送失败')}：${(r && r.error) || ''}`, 'err');
          }
        } else {
          st.update(wantNames.length ? `${t('未找到在线设备')}「${wantNames.join('、')}」` : t('当前局域网未识别到其他在线设备'), 'warn');
          uiBub.addPill(`📡 ${t('打开局域网传音')}`, () => {
            if (host.openLanSendModal) host.openLanSendModal({ bundleName, items: catIds.length ? [] : items, catIds });
            else if (host.openPanel) host.openPanel('lan_send');
          });
        }
        logs.push(`lan_send=${items.length}->${matched.length}peers`);
        continue;
      }

      if (type === 'add_to_basket') {
        const res = await resolveActionItems(act, pipeItems);
        if (!res.items.length) {
          uiBub.addStep(res.error || t('没有可加入收集篮的音频'), 'warn');
          continue;
        }
        if (host.addToBasket) host.addToBasket(res.items);
        uiBub.addStep(`${t('已加入收集篮')}：${res.items.length} ${t('条')}`, 'ok');
        logs.push(`add_to_basket=${res.items.length}`);
        continue;
      }

      if (type === 'create_category') {
        const nm = String(act.name || '').trim();
        if (!nm) continue;
        let parentId = null;
        if (act.parentName) {
          const pf = resolveCatRef(act.parentName);
          if (pf) parentId = pf.cat.id;
        }
        const cat = host.createCategory ? host.createCategory(nm, parentId, { duplicateSuffix: act.duplicateSuffix || '副本' }) : null;
        if (cat) lastCreatedCat = cat;
        uiBub.addStep(cat ? `${t('已新建分类')}「${cat.name}」` : t('新建分类失败'), cat ? 'ok' : 'err');
        if (cat && host.navigateToCategory) {
          uiBub.addPill(`📂 ${t('查看分类')}「${cat.name}」`, () => host.navigateToCategory(cat.id));
        }
        logs.push(`create_category(${cat ? cat.name : nm})`);
        continue;
      }

      if (type === 'copy_to_category') {
        const res = await resolveActionItems({ ...act, source: act.source || (pipeItems.length ? 'pipe' : 'selected') }, pipeItems);
        const nm = String(act.categoryName || act.name || '').trim();
        if (!res.items.length || (!nm && !lastCreatedCat)) {
          uiBub.addStep(res.error || t('未指定目标分类或素材'), 'warn');
          continue;
        }
        let parentId = null;
        if (act.parentName) {
          const pf = resolveCatRef(act.parentName);
          if (pf) parentId = pf.cat.id;
        }
        let targetCat = null;
        if (lastCreatedCat && (!nm || lastCreatedCat.name === nm || lastCreatedCat.name.startsWith(nm + ' '))) {
          targetCat = lastCreatedCat;
        } else if (act.createNew === true) {
          targetCat = host.createCategory ? host.createCategory(nm, parentId, { duplicateSuffix: act.duplicateSuffix || '副本' }) : null;
          if (targetCat) lastCreatedCat = targetCat;
        } else {
          const found = resolveCatRef(nm);
          targetCat = found ? found.cat : (host.createCategory ? host.createCategory(nm, parentId, { duplicateSuffix: act.duplicateSuffix || '副本' }) : null);
          if (targetCat && !found) lastCreatedCat = targetCat;
        }
        if (!targetCat || !host.copyToCategory) {
          uiBub.addStep(t('创建或定位目标分类失败'), 'err');
          continue;
        }
        const st = uiBub.addStep(`${t('正在复制归类至')}「${targetCat.name}」…`, 'running');
        const r = await host.copyToCategory(res.items, targetCat.id);
        if (r && r.ok) {
          st.update(`${t('已复制')} ${res.items.length} ${t('条至分类')}「${targetCat.name}」（${t('原分类未改动')}）`, 'ok');
          if (host.navigateToCategory) {
            uiBub.addPill(`📂 ${t('查看分类')}「${targetCat.name}」`, () => host.navigateToCategory(targetCat.id));
          }
          if (r.undo) {
            uiBub.addPill(`↶ ${t('撤回复制')}`, (b) => { void r.undo(); b.disabled = true; b.textContent = t('已撤回'); });
          }
          logs.push(`copy_to_category(${targetCat.name})=${res.items.length}`);
        } else {
          st.update(`${t('复制归类失败')}：${(r && r.error) || ''}`, 'err');
        }
        continue;
      }

      if (type === 'move_to_category') {
        const res = await resolveActionItems(act, pipeItems);
        const nm = String(act.categoryName || act.name || '').trim();
        if (!res.items.length || (!nm && !lastCreatedCat)) {
          uiBub.addStep(res.error || t('未指定目标分类或素材'), 'warn');
          continue;
        }
        let parentId = null;
        if (act.parentName) {
          const pf = resolveCatRef(act.parentName);
          if (pf) parentId = pf.cat.id;
        }
        let targetCat = null;
        if (lastCreatedCat && (!nm || lastCreatedCat.name === nm || lastCreatedCat.name.startsWith(nm + ' '))) {
          targetCat = lastCreatedCat;
        } else if (act.createNew === true) {
          targetCat = host.createCategory ? host.createCategory(nm, parentId, { duplicateSuffix: act.duplicateSuffix || '副本' }) : null;
          if (targetCat) lastCreatedCat = targetCat;
        } else {
          targetCat = resolveCatRef(nm)?.cat || null;
          if (!targetCat && host.createCategory) {
            targetCat = host.createCategory(nm, parentId, { duplicateSuffix: act.duplicateSuffix || '副本' });
            if (targetCat) lastCreatedCat = targetCat;
          }
        }
        if (targetCat && host.moveToCategory) {
          host.moveToCategory(res.items, targetCat.id);
          uiBub.addStep(`${t('已移动')} ${res.items.length} ${t('条至')}「${targetCat.name}」`, 'ok');
          if (host.navigateToCategory) {
            uiBub.addPill(`📂 ${t('查看分类')}「${targetCat.name}」`, () => host.navigateToCategory(targetCat.id));
          }
        }
        logs.push(`move_to_category(${targetCat ? targetCat.name : nm})=${res.items.length}`);
        continue;
      }

      if (type === 'rename_category') {
        const found = resolveCatRef(act.categoryName || 'current');
        const nextNm = String(act.newName || act.name || '').trim();
        if (!found || !nextNm) {
          uiBub.addStep(!found ? t('未找到要重命名的分类') : t('未指定新分类名'), 'warn');
          continue;
        }
        const r = host.renameCategory ? host.renameCategory(found.cat.id, nextNm, { duplicateSuffix: act.duplicateSuffix || '副本' }) : null;
        if (r && r.ok) {
          uiBub.addStep(`${t('已重命名分类')}「${r.oldName}」→「${r.newName}」`, 'ok');
          if (r.undo) uiBub.addPill(`↶ ${t('撤回重命名')}`, (b) => { r.undo(); b.disabled = true; b.textContent = t('已撤回'); });
          logs.push(`rename_category(${r.oldName}->${r.newName})`);
        } else {
          uiBub.addStep(`${t('重命名分类失败')}：${(r && r.error) || ''}`, 'err');
        }
        continue;
      }

      if (type === 'reparent_category') {
        const found = resolveCatRef(act.categoryName || 'current');
        if (!found) {
          uiBub.addStep(t('未找到要调整层级的分类'), 'warn');
          continue;
        }
        const rawParent = String(act.targetParentName || '').trim();
        let targetPid = null;
        if (rawParent && !/^(root|顶层|根目录|无)$/i.test(rawParent)) {
          const pf = resolveCatRef(rawParent);
          if (!pf) {
            uiBub.addStep(`${t('未找到目标父分类')}「${rawParent}」`, 'warn');
            continue;
          }
          targetPid = pf.cat.id;
        }
        const r = host.reparentCategory ? host.reparentCategory(found.cat.id, targetPid) : null;
        if (r && r.ok) {
          uiBub.addStep(targetPid ? `${t('已将')}「${r.catName}」${t('移入')}「${r.parentName}」` : `${t('已将')}「${r.catName}」${t('移至顶层分类')}`, 'ok');
          if (r.undo) uiBub.addPill(`↶ ${t('撤回层级')}`, (b) => { r.undo(); b.disabled = true; b.textContent = t('已撤回'); });
          logs.push(`reparent_category(${r.catName}->${r.parentName || 'root'})`);
        } else {
          uiBub.addStep(`${t('调整分类层级失败')}：${(r && r.error) || ''}`, 'err');
        }
        continue;
      }

      if (type === 'delete_category') {
        const found = resolveCatRef(act.categoryName || 'current');
        if (!found) {
          uiBub.addStep(t('未找到要删除的分类'), 'warn');
          continue;
        }
        const keepItems = act.keepItems !== false;
        uiBub.addCard(buildConfirmCard({
          title: `🗑 ${t('确认删除分类')}「${found.cat.name}」`,
          detail: keepItems ? t('仅移除分类标签，音频保留在库中，绝不删除磁盘文件') : t('从素材库移除该分类条目（绝不删除磁盘原文件）'),
          confirmLabel: t('确认删除'),
          onConfirm: async () => {
            const r = host.deleteCategorySafe ? await host.deleteCategorySafe(found.cat.id, { keepItems }) : null;
            if (!r || !r.ok) throw new Error((r && r.error) || t('删除失败'));
            return { summary: `${t('已删除分类')}「${r.name}」` };
          }
        }));
        logs.push(`delete_category_prompt(${found.cat.name})`);
        continue;
      }

      if (type === 'rename_audio') {
        const res = await resolveActionItems({ ...act, source: act.source || (pipeItems.length ? 'pipe' : 'selected') }, pipeItems);
        const items = res.items.filter((it) => it && !it.missing && it.path);
        if (!items.length) {
          uiBub.addStep(res.error || t('没有可重命名的音频'), 'warn');
          continue;
        }
        const mode = String(act.mode || (act.newName ? 'exact' : (act.find ? 'replace' : (act.prefix ? 'prefix' : 'suffix')))).toLowerCase();
        const sanitizeName = (s) => String(s || '').replace(/[\\/:*?"<>|]/g, '_').replace(/\s+/g, ' ').trim();
        const autoSuf = String(act.duplicateSuffix || defaultCopySuffix()).trim() || defaultCopySuffix();
        const plan = [];
        const usedNew = new Set();
        for (let idx = 0; idx < items.length; idx++) {
          const it = items[idx];
          const pStr = String(it.path);
          const sep = pStr.includes('\\') ? '\\' : '/';
          const cut = Math.max(pStr.lastIndexOf('\\'), pStr.lastIndexOf('/'));
          const dir = cut >= 0 ? pStr.slice(0, cut) : '';
          const fileName = cut >= 0 ? pStr.slice(cut + 1) : pStr;
          const dot = fileName.lastIndexOf('.');
          const stem = dot > 0 ? fileName.slice(0, dot) : fileName;
          const ext = dot > 0 ? fileName.slice(dot) : '';
          let nextStem = stem;
          if (mode === 'exact' && act.newName) {
            const baseClean = sanitizeName(String(act.newName).replace(/\.[^.]+$/, ''));
            nextStem = items.length > 1 ? `${baseClean}_${String(idx + 1).padStart(2, '0')}` : baseClean;
          } else if (mode === 'prefix' && act.prefix) {
            nextStem = `${sanitizeName(act.prefix)}${stem}`;
          } else if (mode === 'suffix' && act.suffix) {
            nextStem = `${stem}${sanitizeName(act.suffix)}`;
          } else if (mode === 'replace' && act.find) {
            nextStem = sanitizeName(stem.split(String(act.find)).join(String(act.replaceWith ?? '')));
          }
          if (!nextStem) nextStem = stem;
          let candPath = dir ? `${dir}${sep}${nextStem}${ext}` : `${nextStem}${ext}`;
          let dupN = 1;
          while (usedNew.has(candPath.toLowerCase()) && dupN < 500) {
            const tag = dupN === 1 ? autoSuf : `${autoSuf}${dupN}`;
            candPath = dir ? `${dir}${sep}${nextStem}_${tag}${ext}` : `${nextStem}_${tag}${ext}`;
            dupN++;
          }
          usedNew.add(candPath.toLowerCase());
          if (candPath !== pStr) {
            plan.push({ it, from: pStr, to: candPath, oldName: fileName, newName: candPath.slice(candPath.lastIndexOf(sep) + 1) });
          }
        }
        if (!plan.length) {
          uiBub.addStep(t('文件名无变化，无需重命名'), 'warn');
          continue;
        }
        const preview = plan.slice(0, 4).map((p) => `${p.oldName} → ${p.newName}`).join('；')
          + (plan.length > 4 ? ` …(${t('共')} ${plan.length} ${t('条')})` : '');
        uiBub.addCard(buildConfirmCard({
          title: `✏ ${t('确认重命名音频')}（${plan.length} ${t('条')}）`,
          detail: preview,
          confirmLabel: `✓ ${t('确认改名')}`,
          onConfirm: async () => {
            const r = host.renameAudioItems ? await host.renameAudioItems(plan, { autoSuffix: autoSuf }) : null;
            if (!r || !r.ok) throw new Error((r && r.error) || t('重命名失败'));
            return {
              summary: `${t('已重命名')} ${r.renamed} ${t('条音频')}`,
              afterButtons: r.undo ? [{
                label: `↶ ${t('撤回改名')}`,
                onClick: (b) => { void r.undo(); b.disabled = true; b.textContent = t('已撤回'); }
              }] : []
            };
          }
        }));
        logs.push(`rename_audio_prompt=${plan.length}`);
        continue;
      }

      if (type === 'playback_control') {
        const r = host.playbackControl ? host.playbackControl(act, pipeItems) : null;
        uiBub.addStep((r && r.label) || t('已执行播放控制'), 'ok');
        logs.push(`playback(${act.command || 'cfg'})`);
        continue;
      }

      if (type === 'open_panel') {
        const pId = String(act.panel || '').trim();
        if (pId && host.openPanel) {
          host.openPanel(pId);
          uiBub.addStep(`${t('已打开')} ${t(PANEL_LABELS[pId] || pId)}`, 'ok');
          logs.push(`open_panel(${pId})`);
        }
        continue;
      }
    }

    syncContextUi();
    return logs;
  }

  function tryLocalHelpAnswer(prompt) {
    const q = String(prompt || '').trim();
    const hits = LOCAL_HELP_KB.filter((k) => k.re.test(q));
    if (!hits.length) return null;
    const reply = hits.slice(0, 2).map((h) => t(h.ans)).join('\n');
    return { reply, suggestPanel: hits[0].panel || '' };
  }

  async function sendPrompt(rawText) {
    if (busy) {
      runSeq++;
      setBusy(false);
      return;
    }
    const text = String(rawText != null ? rawText : (elInput ? elInput.value : '')).trim();
    if (!text) return;
    if (elInput) elInput.value = '';
    const seq = ++runSeq;
    const requestedCount = extractRequestedCount(text);
    appendUserBubble(text);
    const uiBub = createAssistantBubble(t('思考中…'));
    setBusy(true);

    try {
      const mInfo = host.getActiveModelInfo ? host.getActiveModelInfo() : { configured: false };
      if (!mInfo.configured) {
        const localAns = tryLocalHelpAnswer(text);
        if (localAns) {
          uiBub.setText(localAns.reply);
          if (localAns.suggestPanel) {
            uiBub.addPill(`${t('打开')} ${t(PANEL_LABELS[localAns.suggestPanel] || localAns.suggestPanel)}`, () => {
              if (host.openPanel) host.openPanel(localAns.suggestPanel);
            });
          }
          uiBub.addPill(`⚙ ${t('配置 AI 模型以解锁指令编排')}`, () => {
            if (host.openPanel) host.openPanel('settings_ai');
          });
        } else {
          uiBub.setText(t('尚未配置 AI 模型（云端 API 或本机 CLI）。配置后即可直接用自然语言完成检索、调效、批量评分与导出。'));
          uiBub.addPill(`⚙ ${t('去配置 AI 模型')}`, () => {
            if (host.openPanel) host.openPanel('settings_ai');
          }, 'primary-soft');
        }
        return;
      }

      const snap = host.getWorkbenchSnapshot ? host.getWorkbenchSnapshot({ lastResultItems, lastResultQuery }) : {};
      const sysPrompt = buildSystemPrompt(snap, getLang());
      const messages = [
        { role: 'system', content: sysPrompt },
        ...buildLlmHistoryMessages(),
        { role: 'user', content: text }
      ];

      const effort = host && typeof host.getActiveEffort === 'function' ? host.getActiveEffort() : 'auto';
      const res = await sb.invoke('agent:chat', {
        messages,
        temperature: 0.15,
        maxTokens: 1600,
        timeoutMs: 65000,
        effort
      });
      if (seq !== runSeq) return;

      if (!res || !res.ok) {
        const errMsg = (res && res.error) ? String(res.error) : t('模型请求失败');
        uiBub.setText(`${t('请求未成功')}：${errMsg.slice(0, 180)}`);
        uiBub.addPill(`⚙ ${t('检查模型设置')}`, () => { if (host.openPanel) host.openPanel('settings_ai'); });
        return;
      }

      const plan = parseCopilotJson(res.text);
      const replyDisp = plan.reply || (plan.actions.length ? t('正在按指令执行：') : t('已完成。'));
      uiBub.setText(replyDisp);

      let actLogs = [];
      if (plan.actions.length) {
        actLogs = await executeActions(plan.actions, uiBub, seq, { requestedCount });
      }
      if (seq !== runSeq) return;

      if (plan.suggestPanel && PANEL_LABELS[plan.suggestPanel] && !plan.actions.some((a) => a.type === 'open_panel' && a.panel === plan.suggestPanel)) {
        uiBub.addPill(`→ ${t('打开')}${t(PANEL_LABELS[plan.suggestPanel])}`, () => {
          if (host.openPanel) host.openPanel(plan.suggestPanel);
        });
      }

      const llmSummary = [plan.reply, actLogs.length ? `[Executed: ${actLogs.join(', ')}]` : ''].filter(Boolean).join(' ');
      pushHistoryTurn(text, replyDisp, llmSummary || 'OK', uiBub.getSteps ? uiBub.getSteps() : []);
    } catch (err) {
      if (seq === runSeq) {
        uiBub.setText(`${t('执行出错')}：${err && err.message ? err.message : err}`);
      }
    } finally {
      if (seq === runSeq) setBusy(false);
    }
  }

  // Test & debug entry: directly run a structured plan without LLM latency (for automated E2E)
  async function runPlanDirect(planObj, userLabel = '') {
    const seq = ++runSeq;
    if (userLabel) appendUserBubble(userLabel);
    const uiBub = createAssistantBubble(planObj?.reply || '');
    const logs = await executeActions(Array.isArray(planObj?.actions) ? planObj.actions : [], uiBub, seq, {
      requestedCount: extractRequestedCount(userLabel)
    });
    if (planObj?.suggestPanel && PANEL_LABELS[planObj.suggestPanel]) {
      uiBub.addPill(`→ ${t('打开')}${t(PANEL_LABELS[planObj.suggestPanel])}`, () => {
        if (host.openPanel) host.openPanel(planObj.suggestPanel);
      });
    }
    if (userLabel) {
      const llmSum = [planObj?.reply, logs.length ? `[Executed: ${logs.join(', ')}]` : ''].filter(Boolean).join(' ');
      pushHistoryTurn(userLabel, planObj?.reply || '', llmSum || 'OK', uiBub.getSteps ? uiBub.getSteps() : []);
    }
    return { ok: true, logs, lastResultCount: lastResultItems.length };
  }

  if (elModelBtn) {
    elModelBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeHistoryPop();
      if (host && typeof host.openModelMenu === 'function') host.openModelMenu(elModelBtn);
    });
  }
  if (elEffortBtn) {
    elEffortBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      closeHistoryPop();
      if (host && typeof host.openEffortMenu === 'function') host.openEffortMenu(elEffortBtn);
    });
  }
  if (elHistBtn) {
    elHistBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleHistoryPop();
    });
  }
  if (elHistClear) {
    elHistClear.addEventListener('click', (e) => {
      e.stopPropagation();
      sessions = [];
      saveSessionsToDisk();
      activeSessionId = '';
      syncContextUi();
      renderHistoryPop();
      if (toast) toast(t('已清空历史会话'));
    });
  }
  document.addEventListener('click', (e) => {
    if (!histPopOpen) return;
    if (elHistPop && elHistPop.contains(e.target)) return;
    if (elHistBtn && elHistBtn.contains(e.target)) return;
    closeHistoryPop();
  });
  if (elNewChat) elNewChat.addEventListener('click', () => resetChat());
  if (elSend) elSend.addEventListener('click', () => void sendPrompt());
  if (elInput) {
    elInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        void sendPrompt();
      }
    });
  }

  renderWelcome();
  syncModelUi();
  syncEffortUi();
  syncContextUi();

  return {
    sendPrompt,
    runPlanDirect,
    resetChat,
    switchToSession,
    getSessions: () => sessions.slice(),
    syncModelUi,
    syncEffortUi,
    syncContextUi,
    focusInput: () => { if (elInput) elInput.focus(); },
    isBusy: () => busy,
    getState: () => ({
      busy,
      activeSessionId,
      sessionCount: sessions.length,
      historyTurns: Math.floor(history.length / 2),
      lastResultCount: lastResultItems.length,
      lastResultQuery
    })
  };
}
