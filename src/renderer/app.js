'use strict';

/* ==========================================================================
   SoundBin — renderer
   ========================================================================== */

import {
  PRESETS,
  getAiPresets,
  parseQuery,
  searchLibrary,
  candidateRows,
  buildAgentMessages,
  buildStreamRankMessages,
  parseStreamRankLine,
  parseStreamRankFull,
  parseAgentReply,
  resolvePicks,
  invalidateDoc,
  buildExpandMessages,
  parseExpandReply,
  buildScanMessages,
  parseScanReply,
  buildImageMessages,
  parseImageReply,
  buildUcsClassifyMessages,
  parseUcsClassifyReply,
  classifyQuery,
  planPrune,
  invalidateFamilies
} from './ai.js';
import { modelBrandSvg } from './brand-icons.js';

import {
  FX_DEFAULTS,
  clampFx,
  effectiveEqBands,
  normalizeEqBand,
  createFxChain,
  renderOffline,
  renderUnifiedOffline,
  encodeWav24,
  encodeAudioFormat,
  resampleAudioBuffer,
  bufferPeakDb,
  fadeCurveDefaultShape,
  evalFadeCurve,
  fadeShapeFromMidGain,
  normalizeFade,
  fadeSignature,
  hasFade,
  clampFadeToSpan,
  fadeGainAt,
  sliceAudioBuffer,
  applyFadeToBuffer,
  clampPitchSt,
  hasPitch,
  varispeedRate,
  renderVarispeedBuffer,
  extractChannelFromBuffer,
  detectLeadingSilenceFromPeaks
} from './fx.js';

import {
  SAMPLER_DEFAULTS,
  clampSampler,
  samplerWindow,
  samplerSig,
  playSamplerNote,
  renderSampler,
  KEY_MAP
} from './sampler.js';

import {
  XY_MIN_DB,
  XY_MAX_DB,
  XY_FILTER_LP,
  XY_FILTER_HP,
  XY_SCENES,
  xyClamp01,
  xyLogNorm,
  xyLogVal,
  xyDbOf,
  xyYOfDb,
  xyPanOf,
  xyFmtHz,
  xyFmtHzShort,
  xyFmtPan,
  createXyPresets
} from './xy-config.js';

import {
  getWavePalette,
  initThemePopover,
  initWindowModeBar,
  initAudioVisualizers,
  initIconSkinSwitcher,
  initAppearanceCustomizer
} from './ui-studio.js';

import { createImportManager } from './import-manager.js';
import { initWorkflowStudio } from './workflow-studio.js';
import {
  initUcsEngine,
  loadUcsData,
  parseUcsFilename,
  getUcsEntry,
  searchUcs,
  suggestUcsForItem,
  expandTermsFromCatIds,
  formatUcsLabel,
  getUcsMeta,
  ucsLocalPair,
  ensureItemUcsTags
} from './ucs-engine.js';
import { initSpectralStudio } from './spectral-studio.js';
import { initUcsHub } from './ucs-hub.js';
import { parseOfflineQuery, scoreOfflineItem } from './offline-search.js';
import { createV36Tools } from './v36-tools.js';
import {
  DEFAULT_ADV_FILTER,
  normalizeAdvFilter,
  countActiveAdvFilters,
  matchAdvFilter,
  describeAdvFilter,
  extractTechConstraintsFromText,
  LIST_COL_DEFS,
  INFO_SECTION_DEFS,
  planSmartRelink
} from './studio-enhancements.js';
import { initAbCompare } from './ab-compare.js';
import { initAudioOutput, AUDIO_OUT_KEY } from './audio-output.js';
import { initI18n, getLang, setLang, isEn, tr, tPair, localizeErr, onLangChange, applyDomI18n, LANG_META } from './i18n.js';

import { SYNTH_DEFAULTS, clampSynth, decodeBuffer, buildBed, buildTexture, clampTexture } from './synth.js';
import { initFxStudioUi } from './fx-studio-ui.js';
import { initXyMultiRack } from './xy-rack.js';
let studioAbCtl = null;
let studioAudioOutCtl = null;
let fxStudioCtl = null;
let xyMultiCtl = null;

const sb = window.sb;

// 界面心跳：主进程靠它区分「窗口黑掉但进程还在」和「只是我太慢」。
// 用 setInterval 而不是 rAF：窗口还没 show 的时候 rAF 根本不跑，
// 大库启动那十几秒会被误判成卡死。主线程真被卡住时定时器同样停摆，所以指标照样准。
(function uiHeartbeat() {
  const beat = () => {
    try { sb.send('ui:alive'); } catch { /* preload 没挂上也别炸 */ }
  };
  beat();
  setInterval(beat, 400);
})();

const $ = (id) => document.getElementById(id);

const ROW_H = 31;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------
const pad = (n, w = 2) => String(Math.floor(Math.abs(n))).padStart(w, '0');

function fmtTC(sec) {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const h = Math.floor(sec / 3600);
  const m = Math.floor(sec / 60) % 60;
  const s = Math.floor(sec) % 60;
  const ms = Math.round((sec - Math.floor(sec)) * 1000) % 1000;
  return h > 0
    ? `${h}:${pad(m)}:${pad(s)}.${pad(ms, 3)}`
    : `${pad(m)}:${pad(s)}.${pad(ms, 3)}`;
}

function fmtDur(sec) {
  if (!sec || !Number.isFinite(sec)) return '—';
  if (sec >= 3600) {
    return `${Math.floor(sec / 3600)}:${pad(Math.floor(sec / 60) % 60)}:${pad(Math.floor(sec) % 60)}`;
  }
  return `${Math.floor(sec / 60)}:${pad(Math.floor(sec) % 60)}.${pad(Math.round((sec % 1) * 1000) % 1000, 3)}`;
}

function fmtSize(b) {
  if (!b || b < 0) return '—';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = b;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  const s = v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : String(Math.round(v));
  return `${s} ${units[i]}`;
}

function fmtRate(hz) {
  if (!hz) return '—';
  const k = hz / 1000;
  return `${Number.isInteger(k) ? k : k.toFixed(1)}k`;
}

function fmtChannels(n, layout) {
  if (!n) return '—';
  if (layout && layout.name && n > 2) return layout.name;
  if (n === 1) return '1';
  if (n === 2) return '2';
  if (n === 6) return '5.1';
  if (n === 8) return '7.1';
  return String(n);
}

function channelLayoutForCount(n) {
  const count = Math.max(1, Math.min(8, Number(n) || 1));
  let labels;
  if (count === 1) labels = ['M'];
  else if (count === 2) labels = ['L', 'R'];
  else if (count === 6) labels = ['L', 'R', 'C', 'LFE', 'Lb', 'Rb'];
  else if (count === 8) labels = ['L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs'];
  else labels = Array.from({ length: count }, (_, i) => 'C' + (i + 1));
  const name = count === 1 ? 'Mono' : count === 2 ? 'Stereo' : count === 4 ? 'Quad' : count === 6 ? '5.1' : count === 8 ? '7.1' : count + 'ch';
  return { name, labels };
}

const dbToGain = (db) => (db <= -60 ? 0 : Math.pow(10, db / 20));

/**
 * Drawing-only gain for the waveform. Takes a high percentile of |peak| rather
 * than the absolute max so one stray transient does not squash the whole file,
 * then snaps to a power of two so the look is stable between reloads.
 */
function computeWaveGain(peaks) {
  if (!peaks || !peaks.data || !peaks.data.length) return 1;
  const n = peaks.data.length;
  const stride = Math.max(1, Math.ceil(n / 24000));
  const vals = [];
  let maxPeak = 0;
  for (let i = 0; i + 1 < n; i += stride) {
    const a = Math.abs(peaks.data[i] || 0);
    const b = Math.abs(peaks.data[i + 1] || 0);
    const m = a > b ? a : b;
    if (m > maxPeak) maxPeak = m;
    if (m) vals.push(m);
  }
  if (vals.length < 8 || maxPeak < 4) return 1;
  vals.sort((a, b) => a - b);
  // 3.6.2 用 99.2% 分位结合最大峰值下限（0.42×max）计算平滑 0.1 精度增益，
  // 彻底解决旧版 2 的幂取整导致 -3.5~0 dBFS 素材全部退化为 ×1、与「波形 实际」毫无区别的问题。
  const p992 = vals[Math.min(vals.length - 1, Math.floor(vals.length * 0.992))];
  const ref = Math.max(4, p992, maxPeak * 0.42);
  const rawG = (0.94 * 32767) / ref;
  if (rawG < 1.08) return 1;
  const smooth = Math.round(rawG * 10) / 10;
  return Math.min(64, Math.max(1.1, smooth));
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function extOf(name) {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toUpperCase();
}

function baseName(p) {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i < 0 ? p : p.slice(i + 1);
}

function dirName(p) {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i <= 0 ? '' : p.slice(0, i);
}

// Deterministic category colour so the same UCS category always looks the same.
const PALETTE = [
  '#5fd0a8', '#63b3ff', '#ffb454', '#c792ea', '#ff8a80',
  '#8ed081', '#4dd0e1', '#f4a3c8', '#b8c4d0', '#dce775',
  '#ffab91', '#9fa8da'
];
function colorForCategory(cat) {
  let h = 0;
  for (let i = 0; i < cat.length; i++) h = (h * 31 + cat.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

// ---------------------------------------------------------------------------
// UCS parsing: Category_SubCategory_Description_Number
// ---------------------------------------------------------------------------
function parseUcs(name) {
  const official = parseUcsFilename(name);
  if (official) return official;
  const base = name.replace(/\.[^.]+$/, '');
  const parts = base.split('_');
  if (parts.length < 3) return null;
  const last = parts[parts.length - 1];
  if (!/^\d{1,4}$/.test(last)) return null;
  const category = parts[0];
  if (!/^[A-Za-z][A-Za-z0-9-]*$/.test(category)) return null;
  return {
    category: category.toUpperCase(),
    sub: parts[1] || '',
    desc: parts.slice(2, -1).join('_'),
    num: Number(last)
  };
}

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
const state = {
  items: [],
  byPath: new Map(),
  view: [],
  // 2.9.0 多 TB 级 SQLite 虚拟分页引擎状态（>=15 万条自动激活，或在设置中手动开关）
  megaMode: false,
  megaTotal: 0,
  megaStats: null,
  // 2.9.0 本轮会话已试听路径集合（列表行柔和标记，避免海量同名素材反复重听）
  auditionedPaths: new Set(),

  selection: new Set(),
  focusPath: null,

  // 暂存区（1.8.0）：跨「检索 / 相似波形」收集起来的素材路径，一次拖出到 DAW。
  bin: [],

  // 派生血缘（1.9.0）：child 路径 → { parent, kind, params, at }，
  // lineageChildren 是反查表（parent → 子项列表）。只在启动时从主进程拉一次。
  lineage: new Map(),
  lineageChildren: new Map(),

  filter: { type: 'all', value: null },
  search: '',
  sort: { key: 'addedAt', dir: 1 },

  // User-created libraries. An item may live in several; deleting one only
  // drops the tag, never the file or the item itself.
  collections: [],

  // Main category per item (exactly one, or none). Seeded from the UCS name
  // but fully editable: rename, delete, create, and drag clips onto one.
  categories: [],
  // 分类现在是树：每条记录可以有 parentId，侧栏用倒三角展开子分类。
  // 这里记住哪些文件夹被收起了（存进 library.json）。
  collapsedCats: [],
  // UCS prefixes whose auto-category was deleted on purpose. Without this a
  // re-import would silently recreate the category the user just removed.
  hiddenCategoryAutos: [],

  // Ctrl/Shift-click multi-selection of libraries or categories, so several can
  // be merged or deleted at once. Kept separate from `filter` because the list
  // shows the union of everything selected while this is active.
  sideSelection: { type: null, ids: new Set(), anchor: null },

  gainDb: 0,
  muted: false,
  loop: false,
  mono: false,
  pan: 0,

  waveHeight: 208,
  // Field recordings are often 20-40 dB below full scale; drawing them at true
  // amplitude makes the waveform look like a flat line. Auto-gain scales the
  // drawing only — playback level is untouched.
  waveAutoGain: true,
  settingsOpen: false,
  infoOpen: false,
  // 3.2.0 信息栏严格跟随顶部「信息」按钮状态：关闭时不自动弹出，点亮时点击任意音频实时联动更新
  autoInfo: false,
  // 鼠停即试听：3.6.1 起默认关闭，可在设置里随时开启（存进 settings）
  hoverAudition: false,
  hoverAuditionExplicit: false,
  // 3.2.0 悬停可接管手动点击播放：鼠标停到另一行超过延迟即可无缝切歌，移出列表调波形仍不断播
  hoverTakeover: true,
  // 悬停多久开始播（秒）。用户可调，默认 0.3
  hoverDelay: 0.3,
  // 2.6.0 轻量化跳过开头静音开关（本地记忆，零破坏）
  skipSilence: (() => { try { return localStorage.getItem('sbSkipSilenceV1') === '1'; } catch { return false; } })(),
  // 2.6.0 常驻快捷悬浮球开关（默认常驻）
  orbAlways: (() => { try { return localStorage.getItem('sbOrbAlwaysV1') !== '0'; } catch { return true; } })(),
  // 2.6.0 硬件档位与防卡死保护状态（启动时由主进程 perf:get 同步）
  perf: { lowSpec: false, lowSpecMode: 'auto', autoLowSpec: false, autoSpectral: true, cpus: 0, totalMemGB: 0 },
  sideWNarrow: 132,
  // 侧栏宽度（拖动 —— 需求 1）
  sideW: 228,
  // 表头列宽（px，11 列，最后一列是"路径"的最小宽度）。
  // null = 用 CSS 里的默认比例；用户拖动表头后变成具体像素并存进 library.json。
  colWidths: null,

  currentPath: null,
  playing: false,
  loading: false,

  // 贴边隐藏：窗口几何由主进程负责，这里只留用户偏好和当前模式
  dock: { enabled: false, edge: 'right', width: 480, hidden: false, docked: false },

  // 播放链上的效果器参数（随 library.json 的 settings 持久化）
  fx: { ...FX_DEFAULTS },

  // 内置采样器参数（同样是"处理当前素材"的一组旋钮）
  sampler: { ...SAMPLER_DEFAULTS },

  // Agent 语义检索面板
  agentProfiles: { active: '', profiles: [] },
  agentRoles: { enabled: false, vision: '', expand: '', rank: '', effort: 'auto', codebuddyUrl: 'codebuddy://127.0.0.1:18765' },
  agentCli: { mode: 'api', cliId: 'codebuddy', cliModel: 'hy4flash-free', cliUrl: 'codebuddy://127.0.0.1:18765', modelsByCli: {} },
  apiAgentOk: false,
  apiStatusText: '未配置',
  codebuddyModels: [],
  localAgents: [],
  aiUsage: {
    lastCredits: null,
    lastHasCredits: false,
    lastTokens: 0,
    lastStages: [],
    totalCredits: 0,
    totalHasCredits: false,
    totalTokens: 0,
    balance: null,
    balanceFetching: false
  },
  ai: {
    open: false,
    query: '',
    results: [],
    parsed: null,
    expand: null,
    deep: false,
    only: false,
    busy: false,
    limit: 36,
    note: '',
    image: null,
    imageScene: '',
    imageError: '',
    sounds: [],
    // 上一次「看图」的结果缓存：改完文字再检索时直接复用，不再赌第二次看图能不能成功
    // （以前第二次看图一旦失败，画面描述就被清空，看起来就像「图片丢了」）
    look: null,
    forceLook: false,
    // 连上 Agent 后默认不再拿本地命中当门槛：候选由模型给的 where/keywords 去全库捞，
    // 本地命中只在勾选「附带本地命中」时附在后面（老用户存的设置会覆盖这个默认值）
    keepLocal: false,
    offline: false,         // 勾上就不发送给 AI，只用本地命中
    // 语义检索历史（手动保存），持久化在 library.json 的 aiHistory 里
    // 自动记录的检索历史 / 手动保存的检索
    history: [],
  tab: 'search',
    saved: [],
    // 'none' = 看结果；'history' / 'saved' = 看对应的列表
    histView: 'none',
    // 设置抽屉上次停在哪个分区：general / data / ai
    settingsTab: 'general'
  },

  advFilter: { ...DEFAULT_ADV_FILTER },
  advFilterOpen: false,
  searchGlobal: (() => { try { return localStorage.getItem('sbSearchGlobalV1') !== '0'; } catch { return true; } })(),
  sidecarSync: false,
  lastRemoved: null
};

const settings = {
  toLibrary() {
    return {
      gainDb: state.gainDb,
      muted: state.muted,
      loop: state.loop,
      mono: state.mono,
      waveHeight: state.waveHeight,
      waveAutoGain: state.waveAutoGain,
      colWidths: state.colWidths ? state.colWidths.slice() : null,
      fx: { ...state.fx },
      sampler: { ...state.sampler },
      dock: { enabled: state.dock.enabled, edge: state.dock.edge, width: state.dock.width },
      ai: { keepLocal: !!state.ai.keepLocal, offline: !!state.ai.offline },
      ui: { autoInfo: !!state.autoInfo, sideW: Math.round(state.sideW), sideWNarrow: Math.round(state.sideWNarrow || 132), hoverAudition: !!state.hoverAudition, hoverAuditionExplicit: !!state.hoverAuditionExplicit, hoverTakeover: state.hoverTakeover !== false, hoverDelay: Number(state.hoverDelay) || 0.3 }
    };
  }
};

let saveTimer = null;
let saveDeferredAt = 0;
let libraryReady = false;
let emptyByUser = false;

/** 2.9.0 轻量签名函数：替代常驻百 MB 的 lastSavedItemJson（省 95% 内存，同时修复手动绑定 UCS 重启丢失） */
function itemSaveSig(it) {
  const m = it.meta || null;
  const colKey = it.collections && it.collections.length ? it.collections.join('\u0001') : '';
  const trimKey = it.trim ? `${it.trim.start},${it.trim.end}` : '';
  const fadeKey = fadeSignature(it.fade);
  const pitchSt = clampPitchSt(it.pitchSt);
  const fx = it.fx || null;
  const eqBandsKey = fx && Array.isArray(fx.eqBands)
    ? fx.eqBands.map((b) => `${b.enabled ? 1 : 0}:${b.type}:${b.freq}:${b.gain}:${b.q}`).join(';')
    : '';
  const fxKey = fx
    ? `${fx.enabled ? 1 : 0}|${eqBandsKey}|${fx.hp}|${fx.lp}|${fx.lowMidFreq}|${fx.lowMidGain}|${fx.lowMidQ}|${fx.bellFreq}|${fx.bellGain}|${fx.bellQ}|${fx.highMidFreq}|${fx.highMidGain}|${fx.highMidQ}|${fx.compOn ? 1 : 0}|${fx.compThreshold}|${fx.compRatio}|${fx.revOn ? 1 : 0}|${fx.revMix}|${fx.revTime}|${fx.revDamp}|${fx.delayOn ? 1 : 0}|${fx.delayTime}|${fx.delayFeedback}|${fx.delayMix}|${fx.driveOn ? 1 : 0}|${fx.drive}|${fx.driveMix}|${fx.widthOn ? 1 : 0}|${fx.width}|${fx.modOn ? 1 : 0}|${fx.modRate}|${fx.modDepth}|${fx.modMix}|${fx.ringOn ? 1 : 0}|${fx.ringFreq}|${fx.ringMix}|${fx.crushOn ? 1 : 0}|${fx.crushAmt}|${fx.crushMix}`
    : '';
  const ucsTagsKey = Array.isArray(it.ucsTags) && it.ucsTags.length ? it.ucsTags.join(',') : '';
  const ucsKey = `${it.ucsCatId || ''}|${it.ucs && it.ucs.catId ? it.ucs.catId : ''}|${it.ucs && it.ucs.official ? 1 : 0}|${ucsTagsKey}`;
  return `${it.path}\0${it.name}\0${it.size}\0${it.mtimeMs}\0${it.addedAt}\0${it.missing ? 1 : 0}\0${it.categoryId || ''}\0${colKey}\0${trimKey}\0${fadeKey}\0${pitchSt}\0${ucsKey}\0${it.fpHash || ''}\0${it.audioSig || ''}\0${it.xyUsed ? 1 : 0}\0${fxKey}\0${it.rating || 0}\0${it.notes || ''}\0${m ? m.duration || 0 : -1}`;
}

function serializeItemCached(it) {
  const m = it.meta || null;
  const pitchSt = clampPitchSt(it.pitchSt);
  const fx = it.fx || null;
  const sig = itemSaveSig(it);
  if (
    it._json &&
    it._jsonSig === sig &&
    it._jsonMeta === m &&
    it._jsonTags === (m && m.tags) &&
    it._jsonGroups === (m && m.tagGroups) &&
    it._jsonCover === (m && m.cover) &&
    it._jsonFp === it.fp &&
    it._jsonZcr === it.zcr
  ) {
    return it._json;
  }
  const str = JSON.stringify({
    path: it.path,
    name: it.name,
    size: it.size,
    mtimeMs: it.mtimeMs,
    addedAt: it.addedAt,
    missing: !!it.missing,
    meta: m,
    collections: it.collections.slice(),
    categoryId: it.categoryId || null,
    ucsCatId: it.ucsCatId || null,
    ucsTags: Array.isArray(it.ucsTags) && it.ucsTags.length ? it.ucsTags : null,
    ucs: it.ucs ? {
      catId: it.ucs.catId || it.ucsCatId || null,
      official: !!it.ucs.official,
      category: it.ucs.category || null,
      sub: it.ucs.sub || null,
      catZh: it.ucs.catZh || null,
      subZh: it.ucs.subZh || null,
      catShort: it.ucs.catShort || null,
      desc: it.ucs.desc || null
    } : null,
    trim: it.trim || null,
    fade: it.fade || null,
    pitchSt: pitchSt || 0,
    fp: it.fp || null,
    zcr: it.zcr || null,
    fpHash: it.fpHash || null,
    audioSig: it.audioSig || null,
    fx,
    xyUsed: !!it.xyUsed,
    rating: Number(it.rating) || 0,
    notes: typeof it.notes === 'string' ? it.notes : ''
  });
  it._json = str;
  it._jsonSig = sig;
  it._jsonMeta = m;
  it._jsonTags = m && m.tags;
  it._jsonGroups = m && m.tagGroups;
  it._jsonCover = m && m.cover;
  it._jsonFp = it.fp;
  it._jsonZcr = it.zcr;
  return str;
}

function scheduleSave() {
  if (!libraryReady) return;
  if (!saveDeferredAt) saveDeferredAt = Date.now();
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    // 正在播放试听时延后落盘，避免大库序列化与 IPC 抢占播放帧；最长不超过 12 秒兜底落盘
    if (state.playing && !player.paused && (Date.now() - saveDeferredAt) < 12000) {
      saveTimer = setTimeout(saveLibraryNow, 900);
      return;
    }
    void saveLibraryNow();
  }, 750);
}

const lastSavedItemJson = new Map(); // 2.9.0 仅存短签名 itemSaveSig（非整条 JSON），内存直降 95%
const pendingDirtyPaths = new Set();
const pendingDirtyItems = new Map(); // 3.3.1 跨 megaMode 切换保底引用，防止已探针元数据因 byPath.clear 丢失
const pendingDeletedPaths = new Set();
let dbBaselineSynced = false;
let dbFlushInFlight = false;
let dbFlushPromise = null;
let kvCategoriesDirty = false;
let megaImportBatchNo = 0;

function buildUpsertEntry(it) {
  if (!Array.isArray(it.ucsTags) && typeof ensureItemUcsTags === 'function') {
    try { ensureItemUcsTags(it); } catch { /* ignore */ }
  }
  const str = serializeItemCached(it);
  return {
    item: {
      path: it.path, name: it.name, dir: it.dir, ext: it.ext,
      size: it.size, mtime: it.mtimeMs, addedAt: it.addedAt, missing: !!it.missing,
      categoryId: it.categoryId, collections: it.collections,
      ucsCatId: it.ucsCatId || null, ucs: it.ucs || null,
      ucsTags: Array.isArray(it.ucsTags) && it.ucsTags.length ? it.ucsTags : null,
      ucsCats: it.ucsCats || it.ucsTags || null,
      audioSig: it.audioSig || (it.meta && it.meta.audioSig) || null,
      rating: Number(it.rating) || 0, notes: it.notes || '', meta: it.meta
    },
    json: str,
    sig: it._jsonSig || itemSaveSig(it)
  };
}

function buildLibraryKv() {
  return {
    collections: state.collections.map((c) => ({ id: c.id, name: c.name, createdAt: c.createdAt })),
    categories: state.categories.map((c) => ({
      id: c.id,
      name: c.name,
      parentId: c.parentId || null,
      auto: c.auto || null,
      pinned: c.pinned || null,
      ...(Number.isFinite(c.order) ? { order: c.order } : {})
    })),
    collapsedCategories: state.collapsedCats.slice(),
    hiddenCategoryAutos: state.hiddenCategoryAutos.slice(),
    aiHistory: state.ai.history.slice(0, AI_HISTORY_MAX),
    aiSaved: state.ai.saved.slice(0, AI_SAVED_MAX),
    settingsTab: state.ai.settingsTab,
    settings: settings.toLibrary()
  };
}

/**
 * 2.1.4 / 3.3.1 分片 SQLite 无损增量落盘：
 * - 非 drain 模式每次最多写 2000 行，绝不阻塞主进程音频流与界面帧率；
 * - drainAll 模式严格等待前序写盘完成，将所有脏条目（及可选全量 state.items）顺序 100% 写入 SQLite，
 *   并在最后一批落盘最新完整 kv（categories/collections/settings），杜绝丢行与孤儿分类。
 */
async function flushDirtyDbChunk(drainAll = false, { forceAllItems = false, writeKv = drainAll } = {}) {
  if (!libraryReady) return { ok: false, written: 0, count: 0 };
  if (dbFlushInFlight) {
    if (!drainAll && !forceAllItems) return { ok: true, written: 0, count: 0, skippedBusy: true };
    if (dbFlushPromise) {
      try { await dbFlushPromise; } catch { /* ignore */ }
    }
  }
  if (forceAllItems && !state.megaMode) {
    for (let i = 0; i < state.items.length; i++) {
      const it = state.items[i];
      if (!it || !it.path) continue;
      const sig = itemSaveSig(it);
      if (!dbBaselineSynced || lastSavedItemJson.get(it.path) !== sig) {
        pendingDirtyPaths.add(it.path);
      }
    }
  }
  if (!pendingDirtyPaths.size && !writeKv) return { ok: true, written: 0, count: state.megaTotal || 0 };

  let written = 0;
  let lastCount = state.megaTotal || 0;
  let okAll = true;
  dbFlushInFlight = true;
  const run = (async () => {
    try {
      const CHUNK = 2000;
      let chunks = 0;
      do {
        const batchPaths = [];
        for (const p of pendingDirtyPaths) {
          batchPaths.push(p);
          pendingDirtyPaths.delete(p);
          if (batchPaths.length >= CHUNK) break;
        }
        const upserts = [];
        for (const p of batchPaths) {
          const it = state.byPath.get(p) || pendingDirtyItems.get(p);
          if (!it) { pendingDirtyItems.delete(p); continue; }
          const sig = itemSaveSig(it);
          if (forceAllItems || !dbBaselineSynced || lastSavedItemJson.get(p) !== sig) {
            upserts.push(buildUpsertEntry(it));
          } else {
            pendingDirtyItems.delete(p);
          }
        }
        const moreLeft = drainAll && pendingDirtyPaths.size > 0;
        const shouldWriteKv = !moreLeft && (writeKv || kvCategoriesDirty);
        if (upserts.length || shouldWriteKv) {
          const res = await sb.invoke('library:save-delta', {
            upserts,
            deletes: [],
            kv: shouldWriteKv ? buildLibraryKv() : null,
            allowEmpty: false
          });
          if (res && res.ok) {
            for (const u of upserts) {
              lastSavedItemJson.set(u.item.path, u.sig);
              pendingDirtyItems.delete(u.item.path);
            }
            if (shouldWriteKv) kvCategoriesDirty = false;
            written += upserts.length;
            if (Number.isFinite(Number(res.count))) lastCount = Number(res.count);
            if (state.items.length || lastCount > 0) emptyByUser = false;
          } else {
            // 落盘失败：放回脏集合，绝不默默丢失
            for (const u of upserts) pendingDirtyPaths.add(u.item.path);
            okAll = false;
            break;
          }
        }
        chunks++;
        if (moreLeft) {
          await new Promise((r) => setTimeout(r, chunks % 4 === 0 ? 12 : 0));
        }
      } while (drainAll && pendingDirtyPaths.size > 0);
    } catch {
      okAll = false;
    } finally {
      dbFlushInFlight = false;
      dbFlushPromise = null;
    }
    return { ok: okAll, written, count: lastCount };
  })();
  dbFlushPromise = run;
  return run;
}

async function saveLibraryNow() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  saveDeferredAt = 0;
  if (!libraryReady) return;
  if (studioImportMgr && studioImportMgr.isImporting()) {
    void flushDirtyDbChunk(false);
    return;
  }
  const itemCount = state.megaMode ? state.megaTotal : state.items.length;
  const allowEmpty = itemCount === 0 && emptyByUser;
  const kv = buildLibraryKv();

  try {
    const upserts = [];
    const deletes = [...pendingDeletedPaths];
    if (state.megaMode) {
      // 2.9.0 多 TB 分页模式：state.byPath 仅缓存少量活跃视口页（<=4000 条），对比签名自动捕获所有改星/备注/淡入淡出/变调/FX/UCS 改动
      const picked = new Set();
      for (const p of pendingDirtyPaths) {
        const it = state.byPath.get(p) || pendingDirtyItems.get(p);
        if (it) { upserts.push(buildUpsertEntry(it)); picked.add(p); }
        else pendingDirtyItems.delete(p);
      }
      for (const [p, it] of state.byPath) {
        if (picked.has(p) || !it) continue;
        const sig = itemSaveSig(it);
        if (lastSavedItemJson.get(p) !== sig) {
          upserts.push(buildUpsertEntry(it));
          picked.add(p);
        }
      }
    } else if (!dbBaselineSynced) {
      // 启动基线尚未建立完毕：绝不触发全库重写，只写真正标脏的条目 + kv
      for (const p of pendingDirtyPaths) {
        const it = state.byPath.get(p) || pendingDirtyItems.get(p);
        if (!it) { pendingDirtyItems.delete(p); continue; }
        upserts.push(buildUpsertEntry(it));
      }
    } else {
      const seen = new Set();
      for (let i = 0; i < state.items.length; i++) {
        const it = state.items[i];
        const sig = itemSaveSig(it);
        seen.add(it.path);
        if (lastSavedItemJson.get(it.path) !== sig || pendingDirtyPaths.has(it.path)) {
          upserts.push(buildUpsertEntry(it));
        }
      }
      for (const oldPath of lastSavedItemJson.keys()) {
        if (!seen.has(oldPath) && !pendingDeletedPaths.has(oldPath)) deletes.push(oldPath);
      }
    }
    const CHUNK = 500;
    if (upserts.length <= CHUNK) {
      const res = await sb.invoke('library:save-delta', { upserts, deletes, kv, allowEmpty });
      if (res && res.ok) {
        for (const u of upserts) {
          lastSavedItemJson.set(u.item.path, u.sig);
          pendingDirtyPaths.delete(u.item.path);
          pendingDirtyItems.delete(u.item.path);
        }
        for (const d of deletes) {
          lastSavedItemJson.delete(d);
          pendingDirtyPaths.delete(d);
          pendingDirtyItems.delete(d);
          pendingDeletedPaths.delete(d);
        }
        if (itemCount) emptyByUser = false;
        if (state.megaMode && (upserts.length || deletes.length)) void refreshMegaStats();
        return;
      }
      if (res && res.refused === 'empty-guard') {
        if (!saveWarned) {
          saveWarned = true;
          toast('清单这次没写进磁盘：为了不覆盖磁盘上已经存好的内容，这一下先停下了。磁盘上的清单没动。', { ms: 9000 });
        }
        return;
      }
    } else {
      for (let off = 0; off < upserts.length; off += CHUNK) {
        const slice = upserts.slice(off, off + CHUNK);
        const isLast = (off + CHUNK >= upserts.length);
        const res = await sb.invoke('library:save-delta', {
          upserts: slice,
          deletes: isLast ? deletes : [],
          kv: isLast ? kv : null,
          allowEmpty
        });
        if (res && res.ok) {
          for (const u of slice) {
            lastSavedItemJson.set(u.item.path, u.sig);
            pendingDirtyPaths.delete(u.item.path);
            pendingDirtyItems.delete(u.item.path);
          }
          if (isLast) {
            for (const d of deletes) {
              lastSavedItemJson.delete(d);
              pendingDirtyPaths.delete(d);
              pendingDirtyItems.delete(d);
              pendingDeletedPaths.delete(d);
            }
            if (itemCount) emptyByUser = false;
          }
        }
        if (!isLast) await new Promise((r) => setTimeout(r, 12));
      }
      if (state.megaMode) void refreshMegaStats();
      return;
    }
  } catch { /* fallback to full save below */ }

  if (state.megaMode) return;
  let json;
  try {
    const itemParts = new Array(state.items.length);
    for (let i = 0; i < state.items.length; i++) itemParts[i] = serializeItemCached(state.items[i]);
    const tail = JSON.stringify(kv);
    json = `{"version":3,"items":[${itemParts.join(',')}],${tail.slice(1)}`;
  } catch (err) {
    toast('保存清单失败：' + (err && err.message ? err.message : err));
    return;
  }
  const ok = await sb.invoke('library:save', { json, itemCount, allowEmpty });
  if (ok === false) {
    if (!saveWarned) {
      saveWarned = true;
      toast('清单这次没写进磁盘：为了不覆盖磁盘上已经存好的内容，这一下先停下了。磁盘上的清单没动。', { ms: 9000 });
    }
  } else if (itemCount) {
    emptyByUser = false;
  }
}

window.addEventListener('beforeunload', () => {
  if (saveTimer) void saveLibraryNow();
});

let saveWarned = false;

// ---------------------------------------------------------------------------
// Item factory
// ---------------------------------------------------------------------------
let seq = 0;
function makeItem(file) {
  const p = file.path;
  const name = file.name || baseName(p);
  const parsedUcs = parseUcs(name);
  const savedUcs = file.ucs && typeof file.ucs === 'object' ? file.ucs : null;
  const ucs = savedUcs ? { ...(parsedUcs || {}), ...savedUcs } : parsedUcs;
  const it = {
    id: p,
    path: p,
    name,
    dir: dirName(p),
    size: file.size || 0,
    mtimeMs: file.mtimeMs || 0,
    addedAt: Date.now() + (seq++),
    meta: file.meta || null,
    playPath: null,
    playable: true,
    // A restored library entry carries metadata but no peaks: waveform data
    // lives in the main-process cache, so it always has to be re-fetched.
    analysis: !file.needsAnalysis && file.meta ? 'ready' : 'idle',
    peaks: null,
    peaksState: 'idle',
    missing: !!file.missing,
    ucs,
    ucsCatId: file.ucsCatId || (savedUcs && savedUcs.catId) || null,
    // Main category: one per item, editable. Resolved by ensureCategory().
    categoryId: file.categoryId || null,
    // User-made collections this item lives in (ids). Empty = only in "all".
    collections: Array.isArray(file.collections) ? file.collections.slice() : [],
    trim: file.trim && file.trim.end > file.trim.start ? { start: file.trim.start, end: file.trim.end } : null,
    fade: normalizeFade(file.fade),
    pitchSt: clampPitchSt(file.pitchSt),
    soloChannel: -1,
    fp: Array.isArray(file.fp) && file.fp.length === FP_BINS ? file.fp : null,
    zcr: Array.isArray(file.zcr) ? file.zcr : null,
    fpHash: typeof file.fpHash === 'string' ? file.fpHash : null,
    audioSig: typeof file.audioSig === 'string' ? file.audioSig : ((file.meta && file.meta.audioSig) || null),
    // 1.9.4：效果器按素材独立——it.fx 就是这条素材自己的效果参数，null 表示没调过（=默认关闭）
    fx: file.fx && typeof file.fx === 'object' ? clampFx(file.fx) : null,
    // XY Control 修改过这条素材（哪怕面板关闭，chip 也要保持点亮）
    xyUsed: !!file.xyUsed,
    rating: Math.max(0, Math.min(5, Math.round(Number(file.rating) || 0))),
    notes: typeof file.notes === 'string' ? file.notes : '',
    haystack: ''
  };
  rebuildHaystack(it);
  return it;
}

function rebuildHaystack(it) {
  const parts = [
    it.name,
    it.notes || '',
    it.ucs ? it.ucs.category : '',
    it.ucs ? it.ucs.sub : '',
    it.ucs ? it.ucs.desc : '',
    it.dir
  ];
  const t = it.meta && it.meta.tags;
  if (t) for (const k of Object.keys(t)) if (t[k]) parts.push(String(t[k]));
  const groups = (it.meta && it.meta.tagGroups) || [];
  for (const g of groups) for (const row of g.rows) if (row[1]) parts.push(String(row[1]));
  it.haystack = parts.join(' ').toLowerCase();
}

// ---------------------------------------------------------------------------
// Player
// ---------------------------------------------------------------------------
class Player {
  constructor() {
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    this.gain = this.ctx.createGain();

    // 3.5.0 监听防爆 / 护耳均响保护链（仅作用于试听总线，绝不写入 DAW 导出文件）
    // 路径：gain -> [safetyTrim (线性只降不升) -> safetyLimiter (-1/-3 dBFS 前瞻限幅)] -> destination & analyser
    this.safetyTrim = this.ctx.createGain();
    this.safetyTrim.gain.value = 1;
    this.safetyTrimDb = 0;
    this.safetyLimiter = this.ctx.createDynamicsCompressor();
    this.safetyLimiter.threshold.value = -1.0;
    this.safetyLimiter.knee.value = 2.0;
    this.safetyLimiter.ratio.value = 20.0;
    this.safetyLimiter.attack.value = 0.002;
    this.safetyLimiter.release.value = 0.14;
    this.safetyMode = 'limit'; // 'off' | 'limit' | 'auto'

    // 实时频谱与总输出电平采样支路（旁路监听，不增加额外音频延迟）
    this.analyser = this.ctx.createAnalyser();
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.78;
    this.analyser.minDecibels = -95;
    this.analyser.maxDecibels = 0;
    this._rewireSafetyOutput();

    // 高刷锁相平滑时钟（解决 <audio>.currentTime 仅 25~30Hz 阶梯跳变导致的播放指针微卡顿）
    this._clockMedia = 0;
    this._clockPerf = 0;
    this._lastRawTime = -1;
    this._smoothTime = 0;

    // 声像节点 -> 实时淡入淡出包络节点 -> 总音量（同时馈入底栏 OUT 电平表）
    this.panner = this.ctx.createStereoPanner();
    this.panner.pan.value = Math.max(-1, Math.min(1, Number(state.pan) || 0));
    this.fadeGain = this.ctx.createGain();
    this.fadeGain.gain.value = 1;
    this.fade = null;
    this.panner.connect(this.fadeGain);
    this.fadeGain.connect(this.gain);

    this.el = new Audio();
    this.el.crossOrigin = 'anonymous';
    this.el.preload = 'auto';

    this.src = this.ctx.createMediaElementSource(this.el);
    this.src.connect(this.panner);

    // Mono fold-down path
    this.splitter = this.ctx.createChannelSplitter(2);
    this.halfL = this.ctx.createGain(); this.halfL.gain.value = 0.5;
    this.halfR = this.ctx.createGain(); this.halfR.gain.value = 0.5;
    this.monoSum = this.ctx.createGain();
    this.monoSum.channelCount = 1;
    this.monoSum.channelCountMode = 'explicit';
    this.monoSum.channelInterpretation = 'speakers';
    this.splitter.connect(this.halfL, 0);
    this.splitter.connect(this.halfR, 1);
    this.halfL.connect(this.monoSum);
    this.halfR.connect(this.monoSum);
    this.monoSum.connect(this.panner);

    // 效果器链（默认旁通）：fx.output 固定在 panner 之前，
    // 启用时才把 src / monoSum 从 panner 改接到 fx.input。
    this.fx = createFxChain(this.ctx, state.fx);
    this.fx.output.connect(this.panner);
    this.fxOn = false;
    if (state.fx.enabled) this.setFx(true);

    this.onEnded = null;
    this.onError = null;
    this.onLoaded = null;
    this.url = null;
    // 播放入口区间（秒）：被修剪过的素材只播 [clipStart, clipEnd]
    this.clipStart = null;
    this.clipEnd = null;
    // 2.6.0 跳过开头静音起音偏移（秒）+ 磁带变调/变速（半音）
    this.silenceOffset = 0;
    this.pitchSt = 0;
    this._applyPlaybackRate();

    this.vstLive = {
      active: false,
      playing: false,
      endedPending: false,
      pos: 0,
      dur: 0,
      q: [],
      qOff: 0,
      totalFrames: 0,
      node: null,
      onDrainedEnd: null
    };

    this.el.addEventListener('ended', () => {
      this._syncClock(this.el.currentTime || 0);
      if (this.onEnded) this.onEnded();
    });
    this.el.addEventListener('playing', () => this._syncClock(this.el.currentTime || 0));
    this.el.addEventListener('seeked', () => this._syncClock(this.el.currentTime || 0));
    this.el.addEventListener('ratechange', () => this._syncClock(this.el.currentTime || 0));
    this.el.addEventListener('error', () => {
      const e = this.el.error;
      this.onError && this.onError(e ? `解码失败 (code ${e.code})` : '加载失败');
    });
    this.el.addEventListener('loadedmetadata', () => {
      this._applyPlaybackRate();
      this.onLoaded && this.onLoaded();
    });
  }

  /** 3.5.0 原厂 VST3 实时边听边改音频流接管（接入同一 panner/gain/防爆限幅器/电平表） */
  enableVstLive(initPos = 0, dur = 0, initPlaying = false) {
    this.el.pause();
    const lv = this.vstLive;
    lv.q.length = 0;
    lv.qOff = 0;
    lv.totalFrames = 0;
    lv.endedPending = false;
    lv.pos = Number.isFinite(initPos) ? Math.max(0, initPos) : 0;
    lv.dur = Number.isFinite(dur) && dur > 0 ? dur : (this.el.duration || 0);
    lv.playing = !!initPlaying;
    lv.active = true;
    if (!lv.node) {
      const sp = this.ctx.createScriptProcessor(2048, 0, 2);
      sp.onaudioprocess = (ev) => {
        const outL = ev.outputBuffer.getChannelData(0);
        const outR = ev.outputBuffer.getChannelData(1);
        const need = outL.length;
        if (!lv.active || !lv.playing || lv.totalFrames <= 0) {
          outL.fill(0);
          outR.fill(0);
          if (lv.active && lv.playing && lv.endedPending && lv.totalFrames <= 0) {
            lv.endedPending = false;
            lv.playing = false;
            if (typeof lv.onDrainedEnd === 'function') setTimeout(() => lv.onDrainedEnd(), 0);
          }
          return;
        }
        let w = 0;
        while (w < need && lv.q.length > 0) {
          const head = lv.q[0];
          const avail = (head.length >> 1) - lv.qOff;
          const take = Math.min(need - w, avail);
          let srcIdx = lv.qOff << 1;
          for (let i = 0; i < take; i++) {
            outL[w + i] = head[srcIdx++];
            outR[w + i] = head[srcIdx++];
          }
          w += take;
          lv.qOff += take;
          lv.totalFrames = Math.max(0, lv.totalFrames - take);
          if (lv.qOff >= (head.length >> 1)) {
            lv.q.shift();
            lv.qOff = 0;
          }
        }
        if (w < need) {
          outL.fill(0, w);
          outR.fill(0, w);
        }
        if (lv.endedPending && lv.totalFrames <= 0) {
          lv.endedPending = false;
          lv.playing = false;
          if (typeof lv.onDrainedEnd === 'function') setTimeout(() => lv.onDrainedEnd(), 0);
        }
      };
      lv.node = sp;
    }
    try { lv.node.disconnect(); } catch { /* ignore */ }
    lv.node.connect(this.panner);
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
  }

  flushVstLiveQueue() {
    const lv = this.vstLive;
    if (!lv) return;
    lv.q.length = 0;
    lv.qOff = 0;
    lv.totalFrames = 0;
    lv.endedPending = false;
  }

  pushVstLivePcm(pos, pcmU8) {
    const lv = this.vstLive;
    // 暂停/停止后到达的在途 PCM 包一律丢弃，防止播放头回弹与队列污染
    if (!lv || !lv.active || !lv.playing || !pcmU8 || !pcmU8.byteLength) return;
    const copy = new Uint8Array(pcmU8.byteLength);
    copy.set(pcmU8);
    const f32 = new Float32Array(copy.buffer);
    const frames = f32.length >> 1;
    if (!frames) return;
    lv.q.push(f32);
    lv.totalFrames += frames;
    // 队列封顶 ~0.35s，确保参数调整延迟永远保持跟手
    const maxFrames = Math.max(8192, Math.round((this.ctx.sampleRate || 48000) * 0.35));
    while (lv.totalFrames > maxFrames && lv.q.length > 1) {
      const drop = lv.q.shift();
      lv.totalFrames = Math.max(0, lv.totalFrames - ((drop.length >> 1) - lv.qOff));
      lv.qOff = 0;
    }
    if (Number.isFinite(pos)) lv.pos = Math.max(0, pos);
  }

  disableVstLive() {
    const lv = this.vstLive;
    if (!lv || !lv.active) return;
    lv.active = false;
    lv.playing = false;
    this.flushVstLiveQueue();
    if (lv.node) {
      try { lv.node.disconnect(); } catch { /* ignore */ }
    }
  }

  _applyPlaybackRate() {
    try {
      this.el.preservesPitch = false;
      if ('mozPreservesPitch' in this.el) this.el.mozPreservesPitch = false;
      if ('webkitPreservesPitch' in this.el) this.el.webkitPreservesPitch = false;
      this.el.playbackRate = varispeedRate(this.pitchSt);
    } catch { /* ignore */ }
  }

  setPitchSt(st) {
    this.pitchSt = clampPitchSt(st);
    this._applyPlaybackRate();
    this._syncClock(this.el.currentTime || 0);
  }

  setSilenceOffset(sec) {
    this.silenceOffset = Number.isFinite(sec) && sec > 0.025 ? sec : 0;
    this.el.loop = (this.clipActive || this.silenceOffset > 0) ? false : state.loop;
  }

  get effectiveStart() {
    return this.clipActive ? this.clipStart : (this.silenceOffset > 0 ? this.silenceOffset : 0);
  }

  _syncClock(t) {
    const v = Number.isFinite(t) ? Math.max(0, t) : 0;
    this._clockMedia = v;
    this._clockPerf = performance.now();
    this._lastRawTime = v;
    this._smoothTime = v;
  }

  get currentTime() {
    if (this.vstLive && this.vstLive.active) return this.vstLive.pos || 0;
    return this.el.currentTime || 0;
  }

  /** 60~240fps 亚毫秒平滑时间：锁定真实媒体时钟并做平滑相位校准，零回退抖动 */
  get smoothTime() {
    if (this.vstLive && this.vstLive.active) return this.vstLive.pos || 0;
    const raw = this.el.currentTime || 0;
    if (this.el.paused || this.el.seeking || this.el.ended || this.el.readyState < 2) {
      this._syncClock(raw);
      return raw;
    }
    const now = performance.now();
    const rate = this.el.playbackRate || 1;
    let pred = this._clockMedia + ((now - this._clockPerf) / 1000) * rate;
    if (raw !== this._lastRawTime) {
      if (raw < this._lastRawTime - 0.02 || Math.abs(pred - raw) > 0.045) {
        this._clockMedia = raw;
        this._clockPerf = now;
        pred = raw;
        this._smoothTime = raw;
      } else {
        pred = pred + (raw - pred) * 0.28;
        this._clockMedia = pred;
        this._clockPerf = now;
      }
      this._lastRawTime = raw;
    }
    if (pred >= this._smoothTime - 0.015) {
      pred = Math.max(this._smoothTime, pred);
    }
    const dur = this.duration;
    if (dur > 0 && pred > dur) pred = dur;
    if (this.clipActive && pred > this.clipEnd) pred = this.clipEnd;
    this._smoothTime = pred;
    return pred;
  }
  get duration() {
    if (this.vstLive && this.vstLive.active && this.vstLive.dur > 0) return this.vstLive.dur;
    const d = this.el.duration;
    return Number.isFinite(d) && d > 0 ? d : 0;
  }
  get paused() {
    if (this.vstLive && this.vstLive.active) return !this.vstLive.playing;
    return this.el.paused;
  }

  /** 提前把音频输出打开并把图跑一遍（拿 0.05 秒静音走一次）。 */
  warm() {
    if (this._warmed) return;
    this._warmed = true;
    try {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      const n = Math.max(1, Math.round(this.ctx.sampleRate * 0.05));
      const buf = this.ctx.createBuffer(1, n, this.ctx.sampleRate);
      const src = this.ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.ctx.destination);
      src.start();
    } catch (err) {
      /* 热身失败不影响正常播放 */
    }
  }

  setUrl(url) {
    this.url = url;
    this._syncClock(0);
    this.el.src = url;
    this.el.load();
    this._applyPlaybackRate();
  }

  async play() {
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch { /* ignore */ }
    }
    if (this.vstLive && this.vstLive.active) {
      this.vstLive.playing = true;
      void sb.invoke('vst:live-cmd', { cmd: 'play', pos: this.vstLive.pos, loop: !!state.loop }).catch(() => {});
      return;
    }
    try {
      await this.el.play();
      if (studioAudioOutCtl && typeof studioAudioOutCtl.checkOnPlay === 'function') {
        studioAudioOutCtl.checkOnPlay();
      }
    } catch (err) {
      if (err && err.name === 'AbortError') return;
      this.onError && this.onError('无法播放：' + (err && err.message ? err.message : err));
    }
  }

  pause() {
    if (this.vstLive && this.vstLive.active) {
      this.vstLive.playing = false;
      this.flushVstLiveQueue();
      void sb.invoke('vst:live-cmd', { cmd: 'pause' }).catch(() => {});
      return;
    }
    this.el.pause();
  }

  get clipActive() { return this.clipStart != null && this.clipEnd != null && this.clipEnd > this.clipStart; }

  /** 设定"只播这一段"的区间；传 null 恢复整段播放。 */
  setClip(start, end) {
    if (start == null || end == null || !(end > start)) {
      this.clipStart = null;
      this.clipEnd = null;
    } else {
      this.clipStart = start;
      this.clipEnd = end;
    }
    // 区间播放或跳过开头静音时由 tickPlayhead 管循环，交给 <audio loop> 会循环回 0
    this.el.loop = (this.clipActive || this.silenceOffset > 0) ? false : state.loop;
    if (this.vstLive && this.vstLive.active) {
      void sb.invoke('vst:live-cmd', {
        cmd: 'clip',
        clipStart: this.clipActive ? this.clipStart : 0,
        clipEnd: this.clipActive ? this.clipEnd : 0
      }).catch(() => {});
    }
  }

  stop() {
    if (this.vstLive && this.vstLive.active) {
      this.vstLive.playing = false;
      this.vstLive.pos = this.effectiveStart;
      this.flushVstLiveQueue();
      void sb.invoke('vst:live-cmd', { cmd: 'stop' }).catch(() => {});
      return;
    }
    this.el.pause();
    const target = this.effectiveStart;
    try { this.el.currentTime = target; } catch { /* ignore */ }
    this._syncClock(target);
  }

  seek(t) {
    try {
      const d = this.duration;
      let lo = 0;
      let hi = d ? d - 0.001 : t;
      if (this.clipActive) {
        lo = this.clipStart;
        hi = Math.min(hi, this.clipEnd - 0.001);
      }
      const clamped = Math.max(lo, Math.min(t, hi));
      if (this.vstLive && this.vstLive.active) {
        this.vstLive.pos = clamped;
        this.flushVstLiveQueue();
        void sb.invoke('vst:live-cmd', { cmd: 'seek', pos: clamped }).catch(() => {});
        return;
      }
      this.el.currentTime = clamped;
      this._syncClock(clamped);
      this.applyLiveFade(clamped, d, true);
    } catch { /* ignore */ }
  }

  setFade(fade) {
    this.fade = normalizeFade(fade);
    this.applyLiveFade(this.smoothTime || this.currentTime || 0, this.duration || 0, true);
  }

  applyLiveFade(t, dur, instant = false) {
    if (!this.fadeGain) return;
    const winStart = this.clipActive ? this.clipStart : 0;
    const winEnd = this.clipActive ? this.clipEnd : (dur || this.duration || 0);
    const target = hasFade(this.fade) && winEnd > winStart + 0.001
      ? fadeGainAt(t, winStart, winEnd, this.fade)
      : 1;
    const now = this.ctx.currentTime;
    this.fadeGain.gain.cancelScheduledValues(now);
    if (instant) this.fadeGain.gain.setValueAtTime(target, now);
    else this.fadeGain.gain.setTargetAtTime(target, now, 0.004);
  }

  _rewireSafetyOutput() {
    try { this.gain.disconnect(); } catch { /* ignore */ }
    try { this.safetyTrim.disconnect(); } catch { /* ignore */ }
    try { this.safetyLimiter.disconnect(); } catch { /* ignore */ }
    if (this.safetyMode === 'off') {
      this.safetyTrimDb = 0;
      const now = this.ctx.currentTime;
      this.safetyTrim.gain.cancelScheduledValues(now);
      this.safetyTrim.gain.setValueAtTime(1, now);
      this.gain.connect(this.ctx.destination);
      this.gain.connect(this.analyser);
      return;
    }
    const now = this.ctx.currentTime;
    const thresh = this.safetyMode === 'auto' ? -3.0 : -1.0;
    this.safetyLimiter.threshold.setValueAtTime(thresh, now);
    if (this.safetyMode !== 'auto') {
      this.safetyTrimDb = 0;
      this.safetyTrim.gain.cancelScheduledValues(now);
      this.safetyTrim.gain.setTargetAtTime(1, now, 0.015);
    }
    this.gain.connect(this.safetyTrim);
    this.safetyTrim.connect(this.safetyLimiter);
    this.safetyLimiter.connect(this.ctx.destination);
    this.safetyLimiter.connect(this.analyser);
  }

  setSafetyMode(mode) {
    const next = (mode === 'off' || mode === 'auto') ? mode : 'limit';
    this.safetyMode = next;
    this._rewireSafetyOutput();
  }

  /** 护耳均响模式：按波形包络估测整体响度，仅对极响素材做纯线性预衰减（绝不改变原失真质感，不抬升安静环境音） */
  applyAutoLevelForPeaks(peaks) {
    const now = this.ctx.currentTime;
    if (this.safetyMode !== 'auto' || !peaks || !peaks.data || !peaks.data.length) {
      this.safetyTrimDb = 0;
      this.safetyTrim.gain.cancelScheduledValues(now);
      this.safetyTrim.gain.setTargetAtTime(1, now, 0.015);
      return 0;
    }
    const d = peaks.data;
    const step = Math.max(2, Math.floor(d.length / 4000) * 2);
    let sumSq = 0;
    let cnt = 0;
    let maxAbs = 0;
    for (let i = 0; i < d.length; i += step) {
      const a = Math.abs(d[i] || 0) / 32767;
      const b = Math.abs(d[i + 1] || 0) / 32767;
      const pk = a > b ? a : b;
      if (pk > maxAbs) maxAbs = pk;
      if (pk > 0.012) {
        sumSq += pk * pk * 0.5;
        cnt++;
      }
    }
    if (!cnt) {
      this.safetyTrimDb = 0;
      this.safetyTrim.gain.cancelScheduledValues(now);
      this.safetyTrim.gain.setTargetAtTime(1, now, 0.015);
      return 0;
    }
    const rmsDb = 20 * Math.log10(Math.max(1e-5, Math.sqrt(sumSq / cnt)));
    const pkDb = 20 * Math.log10(Math.max(1e-5, maxAbs));
    const overRms = Math.max(0, rmsDb - (-15));
    const overPk = Math.max(0, pkDb - (-6)) * 0.55;
    const cutDb = Math.min(14, Math.max(overRms, overPk));
    this.safetyTrimDb = cutDb > 0.6 ? -Math.round(cutDb * 10) / 10 : 0;
    const lin = this.safetyTrimDb < 0 ? dbToGain(this.safetyTrimDb) : 1;
    this.safetyTrim.gain.cancelScheduledValues(now);
    this.safetyTrim.gain.setTargetAtTime(lin, now, 0.012);
    return this.safetyTrimDb;
  }

  getSafetyReductionDb() {
    if (this.safetyMode === 'off' || !this.safetyLimiter) return 0;
    const r = Number(this.safetyLimiter.reduction);
    return Number.isFinite(r) && r < 0 ? r : 0;
  }

  setGainDb(db) {
    const g = state.muted ? 0 : dbToGain(db);
    const now = this.ctx.currentTime;
    this.gain.gain.cancelScheduledValues(now);
    this.gain.gain.setTargetAtTime(g, now, 0.02);
  }

  /** 实时声像：-1 左 … +1 右，20 ms 平滑。 */
  setPan(v) {
    const n = Number(v);
    const p = Math.max(-1, Math.min(1, Number.isFinite(n) ? n : 0));
    const now = this.ctx.currentTime;
    this.panner.pan.cancelScheduledValues(now);
    this.panner.pan.setTargetAtTime(p, now, 0.02);
  }

  setLoop(on) {
    // 有播放入口区间或跳过开头静音时，循环由 tickPlayhead() 自己滚，不用 <audio.loop>
    this.el.loop = (this.clipActive || this.silenceOffset > 0) ? false : on;
    if (this.vstLive && this.vstLive.active) {
      void sb.invoke('vst:live-cmd', { cmd: 'loop', loop: !!on }).catch(() => {});
    }
  }

  setMono(on) {
    try { this.src.disconnect(); } catch { /* ignore */ }
    try { this.monoSum.disconnect(); } catch { /* ignore */ }
    const dest = this.fxOn ? this.fx.input : this.panner;
    if (on) {
      this.src.connect(this.splitter);
      this.monoSum.connect(dest);
    } else {
      this.src.connect(dest);
    }
  }

  /** 打开/旁通效果器。params 给了就顺手更新参数。 */
  setFx(on, params) {
    if (params) this.fx.update(params);
    on = !!on;
    if (on === this.fxOn) return;
    this.fxOn = on;
    this.setMono(state.mono);
  }
}

const player = new Player();

// ---------------------------------------------------------------------------
// 效果器按素材独立（1.9.4）
// ---------------------------------------------------------------------------
// 以前效果器是全局一份：切到别的素材会串味、还会被顺手关掉，切回来也找不回。
// 现在每条素材自己带一份 it.fx（结构跟 state.fx 一样，来自 fx.js 的 FX_DEFAULTS/clampFx），
// state.fx 永远只是「当前这条素材的效果」——切素材时换成目标素材的 it.fx，
// 没存过的素材就是默认值（关闭）。渲染、导出、拖出快照继续读 state.fx，不用改。

/** 当前正在播/选中的那条素材。 */
function fxItem() {
  return state.currentPath ? (state.byPath.get(state.currentPath) || null) : null;
}

/** 某条素材自己的效果参数；没有 it.fx 的素材 = 默认（关闭）。 */
function fxOfItem(it) {
  return clampFx(it && it.fx ? it.fx : FX_DEFAULTS);
}

let lastFxItemPath = null;
/** 把 state.fx 写回它所属的那条素材（等 scheduleSave 落盘，重启后还在）。 */
function storeFxToItem(it = fxItem()) {
  if (!it) return false;
  it.fx = clampFx({ ...state.fx });
  scheduleSideBadgeSync();
  if (typeof scheduleDragPrebake === 'function') scheduleDragPrebake(it, 480);
  return true;
}

/** 切换素材时调用：state.fx 换成这条素材的，重建播放链，抽屉和面板跟着刷新。 */
function setFxForItem(it) {
  const nextPath = it ? it.path : null;
  const switched = nextPath !== lastFxItemPath;
  lastFxItemPath = nextPath;
  // 3.2.0 切换到另一条音频时自动收起 XY Control 浮窗（单条独立调控，需要时再点开）
  if (switched && typeof xyPad !== 'undefined' && xyPad && xyPad.open && typeof xyClose === 'function') {
    xyClose();
  }
  state.fx = fxOfItem(it);
  player.setFx(!!state.fx.enabled, state.fx);
  // 换素材等于换了一份参数：上一条的撤回/重置基准和“我的预设”标签都不能跟过来
  xyPad.snapshot = null;
  xyPad.lastRest = null;
  xyPad.activated = false;
  xyPad.userPresetId = '';
  syncFxUI();
  xySyncFromState();
  xySyncPresetUI();
  xySyncChip();
  scheduleSideBadgeSync();
}

/** 3.5.0 判断该素材是否需要系统兼容转码才能由 Chromium 播放（如 AIFF / AIFC） */
function needsNativePlayTranscode(it) {
  return !!(it && (it.needsTranscode || /\.(aif|aiff|aifc)$/i.test(it.path || '')));
}

/** 3.5.0 区分「用户主动生成的 VST/采样器渲染版」与「系统自动生成的 AIFF 播放兼容缓存 (cache/wav)」 */
function isUserRenderedPath(it, p) {
  if (!it || !p || p === it.path) return false;
  if (it.transcodePath && p === it.transcodePath) return false;
  if (/[\\/]cache[\\/]wav[\\/]/i.test(p)) return false;
  return true;
}

/** 3.2.0 统一汇总一条音频的所有非破坏性更改（裁剪 / 淡入淡出 / 变调 / 单轨独听 / 效果器 / VST衍生） */
function getItemEditInfo(it) {
  if (!it) return { modified: false, parts: [], label: '', title: '' };
  const parts = [];
  const clip = trimmableClip(it);
  if (clip) parts.push(`裁剪 ${fmtTC(clip.start)}–${fmtTC(clip.end)}`);
  if (hasFade(it.fade)) parts.push('淡入淡出');
  const pSt = clampPitchSt(it.pitchSt);
  if (hasPitch(pSt)) parts.push(`变调 ${pSt > 0 ? '+' : ''}${pSt}st`);
  if (Number.isInteger(it.soloChannel) && it.soloChannel >= 0) parts.push(`单轨独听 C${it.soloChannel + 1}`);
  const fxObj = (it.path === state.currentPath) ? state.fx : fxOfItem(it);
  if (fxObj && fxObj.enabled && typeof fxAudible === 'function' && fxAudible(fxObj)) parts.push('效果器');
  if (isUserRenderedPath(it, it.playPath)) parts.push('VST/渲染版');
  if (!parts.length) return { modified: false, parts, label: '', title: '' };
  return {
    modified: true,
    parts,
    label: tr('已更改'),
    title: tr(`已更改：${parts.join(' · ')}（拖入 DAW 自动生效）`)
  };
}
window.__sbGetItemEditInfo = getItemEditInfo;

let _sideBadgeRaf = 0;
function refreshSideEditedBadges() {
  _sideBadgeRaf = 0;
  const syncRows = (selector, nameSel) => {
    const rows = document.querySelectorAll(selector);
    for (const row of rows) {
      const p = row.dataset && row.dataset.path;
      if (!p) continue;
      const it = state.byPath.get(p);
      const nameEl = row.querySelector(nameSel);
      if (!nameEl) continue;
      const info = getItemEditInfo(it);
      let b = nameEl.querySelector('.badge-side-edited');
      if (info.modified) {
        if (!b) {
          b = document.createElement('span');
          b.className = 'badge-trim badge-side-edited';
          nameEl.appendChild(b);
        }
        b.textContent = info.label;
        b.title = info.title;
      } else if (b) {
        b.remove();
      }
    }
  };
  syncRows('#aiResults .ai-row[data-path]', '.ai-name');
  syncRows('#similarPanel .sim-row[data-path]', '.sim-name');
  syncRows('#basketPanel [data-path]', '.basket-name, .row-name');
}

function scheduleSideBadgeSync() {
  if (_sideBadgeRaf) return;
  _sideBadgeRaf = requestAnimationFrame(refreshSideEditedBadges);
}

/** 3.2.0 一键还原选中音频的所有非破坏性更改 */
function resetAllItemEdits(items) {
  const list = (Array.isArray(items) ? items : [items]).filter(Boolean);
  if (!list.length) return;
  let changed = 0;
  for (const it of list) {
    const info = getItemEditInfo(it);
    if (!info.modified) continue;
    it.trim = null;
    it.fade = null;
    it.pitchSt = 0;
    it.soloChannel = -1;
    it.fx = clampFx({ ...FX_DEFAULTS });
    if (isUserRenderedPath(it, it.playPath) || it.vstPath) {
      delete it.vstPath;
      it.playPath = it.transcodePath || null;
      it.vstLabel = '';
    }
    if (it.path === state.currentPath) {
      state.fx = clampFx({ ...FX_DEFAULTS });
      player.setFx(false, state.fx);
      player.setPitchSt(0);
      if (!(player.vstLive && player.vstLive.active)) {
        const nextSrc = it.playPath || it.path;
        if (player.url !== audioUrl(nextSrc)) player.setUrl(audioUrl(nextSrc));
      }
      if (typeof syncFxUI === 'function') syncFxUI();
      if (typeof xySyncFromState === 'function') xySyncFromState();
      if (typeof xySyncChip === 'function') xySyncChip();
      updateWavePanel();
    }
    changed++;
  }
  if (changed) {
    scheduleSave();
    scheduleRender();
    scheduleSideBadgeSync();
    toast(changed > 1 ? `已还原 ${changed} 条音频的所有更改` : '已还原这条音频的所有更改');
  }
}

// ---------------------------------------------------------------------------
// 2.1.11 通用撤回 / 重做栈（Ctrl+Z / Ctrl+Y / Ctrl+Shift+Z）
// 覆盖：XY Control 拖动/场景/预设/重置、效果器开关与滑杆、修剪选区、移除列表项、
//      分类与资料库移动/删除。单条素材参数即使已关闭面板或切歌也能准确回滚。
// ---------------------------------------------------------------------------
const HISTORY_MAX = 50;
const undoStack = [];
const redoStack = [];
let historyReplaying = false;

function pushHistory(entry) {
  if (historyReplaying || !entry || typeof entry.undo !== 'function') return;
  undoStack.push(entry);
  if (undoStack.length > HISTORY_MAX) undoStack.shift();
  redoStack.length = 0;
  if (typeof xySyncUndo === 'function') { try { xySyncUndo(); } catch { /* ignore */ } }
}

function undoLastAction() {
  if (!undoStack.length) {
    toast('没有可撤回的操作');
    return false;
  }
  const entry = undoStack.pop();
  historyReplaying = true;
  try {
    entry.undo();
    if (typeof entry.redo === 'function') {
      redoStack.push(entry);
      if (redoStack.length > HISTORY_MAX) redoStack.shift();
    }
    toast(`已撤回：${entry.label || '上一步操作'}`);
    return true;
  } finally {
    historyReplaying = false;
    if (typeof xySyncUndo === 'function') { try { xySyncUndo(); } catch { /* ignore */ } }
  }
}

function redoLastAction() {
  if (!redoStack.length) {
    toast('没有可重做的操作');
    return false;
  }
  const entry = redoStack.pop();
  historyReplaying = true;
  try {
    entry.redo();
    undoStack.push(entry);
    if (undoStack.length > HISTORY_MAX) undoStack.shift();
    toast(`已重做：${entry.label || '操作'}`);
    return true;
  } finally {
    historyReplaying = false;
    if (typeof xySyncUndo === 'function') { try { xySyncUndo(); } catch { /* ignore */ } }
  }
}

function historySummary() {
  return {
    undoCount: undoStack.length,
    redoCount: redoStack.length,
    topUndo: undoStack.length ? undoStack[undoStack.length - 1].label : null,
    topRedo: redoStack.length ? redoStack[redoStack.length - 1].label : null
  };
}

function captureAudioFxSnap(pathOverride) {
  const path = pathOverride || state.currentPath || null;
  const it = path ? state.byPath.get(path) : null;
  const fxObj = (path && path === state.currentPath) ? state.fx : fxOfItem(it);
  const def = (typeof xyPresetDef === 'function') ? xyPresetDef() : { tab: 'fx' };
  const tab = def.tab || 'fx';
  return {
    path,
    preset: typeof xyPad !== 'undefined' ? xyPad.preset : 'reverb',
    tab,
    pos: typeof xyPad !== 'undefined' && xyPad.pos && xyPad.pos[tab] ? { ...xyPad.pos[tab] } : { x: 0.5, y: 0.5 },
    fx: clampFx({ ...fxObj }),
    gainDb: state.gainDb,
    pan: state.pan,
    xyUsed: it ? !!it.xyUsed : false
  };
}

function restoreAudioFxSnap(snap) {
  if (!snap) return;
  const it = snap.path ? state.byPath.get(snap.path) : null;
  const isCur = !snap.path || snap.path === state.currentPath;
  if (it) {
    it.fx = clampFx({ ...snap.fx });
    it.xyUsed = !!snap.xyUsed;
  }
  if (isCur) {
    if (typeof xyRestoreSnapshot === 'function') {
      xyRestoreSnapshot(snap);
    } else {
      state.fx = clampFx({ ...snap.fx });
      player.setFx(!!state.fx.enabled, state.fx);
      syncFxUI();
    }
  } else {
    scheduleSave();
    scheduleRender();
  }
}

function fxSnapChanged(a, b) {
  if (!a || !b) return true;
  if (a.gainDb !== b.gainDb || a.pan !== b.pan || a.xyUsed !== b.xyUsed) return true;
  const fa = a.fx || {}, fb = b.fx || {};
  for (const k of Object.keys(FX_DEFAULTS)) {
    if (fa[k] !== fb[k]) return true;
  }
  return false;
}

function recordAudioFxHistory(label, before, after) {
  if (historyReplaying || !before || !after) return;
  if (!fxSnapChanged(before, after)) return;
  pushHistory({
    label,
    kind: 'audio-fx',
    undo: () => restoreAudioFxSnap(before),
    redo: () => restoreAudioFxSnap(after)
  });
}

/** 面板「重置」：当前素材的效果恢复 FX_DEFAULTS（关闭），并同步抽屉 + 面板 + 清单。 */
let xyResetTimer = 0;
function xyResetFx(announce = true) {
  const before = captureAudioFxSnap();
  state.fx = clampFx({ ...FX_DEFAULTS });
  player.setFx(false, state.fx);
  storeFxToItem();
  xyMarkUsed(false);
  syncFxUI();
  // 重置后回到混响视图：默认参数是 18% / 1.6 s，光点落在面板中间偏左，不会贴着角
  xyPad.preset = 'reverb';
  xyPad.userPresetId = '';
  xyPad.snapshot = null;
  xyPad.lastRest = null;
  xyPad.activated = false;
  try { localStorage.setItem('sbXyPreset', 'reverb'); } catch { /* ignore */ }
  if (xyPad.open) xySetPreset('reverb');
  else xySyncPresetUI();
  xySyncFromState();
  scheduleSave();
  recordAudioFxHistory('重置默认效果', before, captureAudioFxSnap());
  if (dom.xyPad && !dom.xyPad.classList.contains('hidden')) {
    xySetReadout('已重置为默认效果', '');
    if (xyResetTimer) clearTimeout(xyResetTimer);
    xyResetTimer = setTimeout(() => {
      xyResetTimer = 0;
      if (dom.xyPad && !dom.xyPad.classList.contains('hidden')) xyRefreshReadout();
    }, 1800);
  }
  if (announce) toast('已重置为默认效果（Ctrl+Z 可撤回）');
}


// ---------------------------------------------------------------------------
// Waveform view (two canvases: static body + per-frame playhead)
// ---------------------------------------------------------------------------
class WaveView {
  constructor(wrap, canvas, headCanvas) {
    this.wrap = wrap;
    this.canvas = canvas;
    this.headCanvas = headCanvas;
    this.ctx = canvas.getContext('2d');
    this.headCtx = headCanvas.getContext('2d');
    this.peaks = null;
    this.duration = 0;
    this.time = 0;
    this.hoverX = -1;
    this.hovering = false;
    this.dpr = 1;
    this.w = 0;
    this.h = 0;
    this.rulerH = 15;           // 顶部时间码标尺的高度，波形画在它下面
    this.dirty = true;
    this.zoom = 1;
    this.viewStart = 0;
    this.follow = true;         // 缩放后播放头是否自动跟随
    this.selection = null;      // { start, end } 秒，修剪选区
    this.selDragging = null;    // 拖动选区时的临时 { start, end }
    this.fade = null;           // { inSec, outSec, inCurve, outCurve, inShape, outShape } 非破坏性淡入淡出
    this.fadeHoverSide = null;  // 'in' | 'out' | null
    this.fadeBendHoverSide = null; // 'in' | 'out' | null
    this.fadeBendDragSide = null;  // 'in' | 'out' | null
    this.silenceOffset = 0;     // 2.6.0 跳过开头静音视觉标记（秒）
    this.soloChannel = -1;      // 2.6.0 多声道单轨独听泳道高亮索引
    this.srcPath = null;        // 原始 PCM 路径，缩放时用来取真实采样
    this.detail = null;         // { key, channels, cols, data } 当前视窗的真实采样包络
    this.detailReq = null;      // 已发出的请求键
    this.detailFail = new Set();

    this._onResize = () => this.resize();
    window.addEventListener('resize', this._onResize);

    // 窗口宽度没变、但上面那排按钮换行（缩放倍数变长、贴边面板变窄）时，
    // canvas 的高度会跟实际可用高度对不上，波形就被挤出去裁掉一半。
    // 用 ResizeObserver 盯住容器自己的尺寸，比只听 window.resize 可靠。
    if (typeof ResizeObserver === 'function') {
      let lastW = 0;
      let lastH = 0;
      this._ro = new ResizeObserver((entries) => {
        const box = entries[0] && entries[0].contentRect;
        if (!box) return;
        const w = Math.round(box.width);
        const h = Math.round(box.height);
        if (w === lastW && h === lastH) return;
        lastW = w;
        lastH = h;
        this.resize();
      });
      this._ro.observe(this.wrap);
    }

    this._raf = () => {
      this.tick();
      requestAnimationFrame(this._raf);
    };
    requestAnimationFrame(this._raf);
  }

  resize() {
    const rect = this.wrap.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = Math.max(1, Math.floor(rect.width));
    this.h = Math.max(1, Math.floor(rect.height));
    // 面板很矮时把标尺压薄一点，别把波形挤没
    this.rulerH = this.h < 90 ? 13 : 15;
    for (const c of [this.canvas, this.headCanvas]) {
      c.width = Math.floor(this.w * this.dpr);
      c.height = Math.floor(this.h * this.dpr);
      c.style.width = this.w + 'px';
      c.style.height = this.h + 'px';
    }
    this.dirty = true;
    this.drawBody();
    this.drawHead();
    this.maybeRequestDetail();
  }

  setData(peaks, duration, srcPath) {
    this.peaks = peaks;
    this.duration = duration || 0;
    this.autoGain = computeWaveGain(peaks);
    this.zoom = 1;
    this.viewStart = 0;
    this.selection = null;
    this.selDragging = null;
    this.fade = null;
    this.silenceOffset = 0;
    this.soloChannel = -1;
    this.srcPath = srcPath || null;
    this.detail = null;
    this.detailReq = null;
    this.detailFail.clear();
    this.dirty = true;
    this.drawBody();
    this.drawHead();
    if (typeof syncZoomChip === 'function') syncZoomChip();
    if (typeof syncWaveGainChip === 'function') syncWaveGainChip();
  }

  setTime(t) {
    if (Math.abs(t - this.time) < 0.0005) return;
    this.time = t;
    if (this.zoom > 1 && this.follow) this.followTime(t);
    this.drawHead();
  }

  tick() {
    if (this.dirty) {
      this.dirty = false;
      this.drawBody();
      this.drawHead();
    }
  }

  // ---- view window -------------------------------------------------------
  get viewSpan() {
    return this.duration > 0 ? this.duration / this.zoom : 0;
  }

  get viewEnd() {
    return Math.min(this.duration, this.viewStart + this.viewSpan);
  }

  maxZoom() {
    const bps = (this.peaks && this.peaks.binsPerSecond) || 320;
    const bins = this.duration * bps;
    // 视窗里至少留 ~96 个包络柱；再细就靠真实采样补齐
    return Math.max(1, Math.min(4096, bins / 96));
  }

  clampView() {
    const maxStart = Math.max(0, this.duration - this.viewSpan);
    this.viewStart = Math.max(0, Math.min(maxStart, this.viewStart));
  }

  tToX(t) {
    const span = this.viewSpan;
    if (!span) return 0;
    return ((t - this.viewStart) / span) * this.w;
  }

  xToTime(x) {
    if (!this.w) return this.viewStart;
    const span = this.viewSpan;
    const t = this.viewStart + (x / this.w) * span;
    return Math.max(0, Math.min(this.duration, t));
  }

  /** 以 anchorT 为锚缩放，锚点在屏幕上的相对位置保持不变。 */
  setZoom(z, anchorT) {
    if (!this.duration) return false;
    const next = Math.max(1, Math.min(this.maxZoom(), z));
    if (Math.abs(next - this.zoom) < 1e-6) return false;
    const span = this.viewSpan;
    const anchor = anchorT == null ? this.viewStart + span / 2 : anchorT;
    const frac = span > 0 ? (anchor - this.viewStart) / span : 0.5;
    this.zoom = next;
    this.viewStart = anchor - frac * this.viewSpan;
    this.clampView();
    this.markDirty();
    if (typeof syncZoomChip === 'function') syncZoomChip();
    return true;
  }

  zoomBy(factor, anchorT) {
    return this.setZoom(this.zoom * factor, anchorT);
  }

  resetZoom() {
    if (this.zoom === 1 && this.viewStart === 0) return false;
    this.zoom = 1;
    this.viewStart = 0;
    this.markDirty();
    if (typeof syncZoomChip === 'function') syncZoomChip();
    return true;
  }

  setViewStart(t) {
    const next = Math.max(0, Math.min(Math.max(0, this.duration - this.viewSpan), t));
    if (Math.abs(next - this.viewStart) < 1e-9) return false;
    this.viewStart = next;
    this.markDirty();
    return true;
  }

  panBy(seconds) {
    return this.setViewStart(this.viewStart + seconds);
  }

  followTime(t) {
    const span = this.viewSpan;
    if (!span) return;
    if (t < this.viewStart || t > this.viewStart + span * 0.92) {
      this.setViewStart(t - span * 0.12);
    }
  }

  markDirty() {
    this.dirty = true;
    this.drawBody();
    this.drawHead();
    this.maybeRequestDetail();
  }

  detailKey() {
    return `${this.viewStart.toFixed(4)}|${this.viewEnd.toFixed(4)}|${this.w}`;
  }

  /**
   * 缩放到 320 bins/s 包络分辨率以下时，向主进程要这段视窗的真实采样 min/max，
   * 这样放大后看到的是真实波形细节而不是插值出来的平滑线。
   * 只对 PCM 文件有效；mp3 等继续用包络插值。
   */
  maybeRequestDetail() {
    if (!this.srcPath || !this.peaks || !this.duration || this.w <= 0) { this.detail = null; return; }
    const bps = this.peaks.binsPerSecond || 320;
    const binsPerPx = (this.viewSpan * bps) / this.w;
    if (binsPerPx >= 1.6) { this.detail = null; return; }
    const key = this.detailKey();
    if (this.detail && this.detail.key === key) return;
    if (this.detailReq === key || this.detailFail.has(key)) return;
    this.detailReq = key;
    const cols = this.w;
    Promise.resolve(sb.invoke('audio:window', {
      path: this.srcPath, start: this.viewStart, end: this.viewEnd, cols
    })).then((res) => {
      if (this.detailReq !== key) return;
      if (!res || !res.data) { this.detailFail.add(key); return; }
      this.detail = { key, channels: res.channels, cols: res.cols, data: res.data, layout: res.layout || null };
      this.markDirty();
    }).catch(() => { this.detailFail.add(key); });
  }

  // ---- drawing -----------------------------------------------------------
  drawBody() {
    const c = this.ctx;
    const W = this.w, H = this.h;
    if (!W || !H) return;
    const pal = getWavePalette();
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, W, H);

    c.fillStyle = pal.bg;
    c.fillRect(0, 0, W, H);

    const rh = this.rulerH || 0;
    if (rh > 0) {
      c.fillStyle = pal.rulerBg;
      c.fillRect(0, 0, W, rh);
      c.fillStyle = pal.rulerLine;
      c.fillRect(0, rh - 1, W, 1);
    }

    const peaks = this.peaks;
    const duration = this.duration;
    const span = this.viewSpan;

    if (!peaks || !peaks.bins || !duration) {
      c.fillStyle = pal.zeroLine;
      c.fillRect(0, rh + (H - rh) / 2, W, 1);
      this.drawGrid(c, W, H, span, rh);
      this.drawSelection(c, W, H, rh);
      this.drawFade(c, W, H, rh);
      return;
    }

    this.drawGrid(c, W, H, span, rh);

    const detail = (this.detail && this.detail.key === this.detailKey() && this.detail.cols === W)
      ? this.detail : null;
    const dch = detail ? Math.min(8, detail.channels || 1) : 0;
    const ch = Math.min(8, (detail ? detail.channels : peaks.channels) || 1);
    const layout = (detail && detail.layout) || peaks.layout || null;
    const laneLabels = layout && Array.isArray(layout.labels) ? layout.labels : [];
    const bins = peaks.bins;
    const bps = peaks.binsPerSecond || 320;
    const data = peaks.data;
    const vg = state.waveAutoGain ? (this.autoGain || 1) : 1;
    const norm = (v) => Math.max(-1, Math.min(1, (v * vg) / 32767));

    const padY = 6;
    const laneH = (H - rh - padY * 2) / ch;
    const b0f = this.viewStart * bps;
    const perPx = (span / W) * bps;

    const tops = new Float32Array(W);
    const bots = new Float32Array(W);

    // 波形只在标尺带下面画，别盖住时间码
    c.save();
    if (rh > 0) {
      c.beginPath();
      c.rect(0, rh, W, H - rh);
      c.clip();
    }

    for (let lane = 0; lane < ch; lane++) {
      const top = rh + padY + lane * laneH;
      const mid = top + laneH / 2;
      const half = Math.max(1, laneH / 2 - 2);
      const laneDimmed = this.soloChannel >= 0 && ch > 1 && lane !== this.soloChannel;
      const laneSoloed = this.soloChannel >= 0 && ch > 1 && lane === this.soloChannel;
      c.save();
      if (laneDimmed) c.globalAlpha = 0.22;
      if (laneSoloed) {
        c.fillStyle = 'rgba(79, 179, 255, 0.08)';
        c.fillRect(0, top, W, laneH);
      }

      c.fillStyle = pal.zeroLine;
      c.fillRect(0, Math.round(mid), W, 1);

      const clipCols = new Uint8Array(W);
      let hasClipInLane = false;

      for (let x = 0; x < W; x++) {
        let lo = 0, hi = 0;
        if (detail) {
          if (lane < dch) {
            const o = (Math.min(detail.cols - 1, x) * dch + lane) * 2;
            lo = detail.data[o];
            hi = detail.data[o + 1];
          }
          if (Math.abs(lo) >= 32440 || Math.abs(hi) >= 32440) { clipCols[x] = 1; hasClipInLane = true; }
          tops[x] = mid - norm(hi) * half;
          bots[x] = mid - norm(lo) * half;
          continue;
        }
        const cb0 = b0f + (x / W) * (span * bps);
        const cb1 = b0f + ((x + 1) / W) * (span * bps);
        if (perPx <= 1.0001) {
          // 一个像素比一个包络柱还窄：在相邻柱之间线性插值
          const i0 = Math.max(0, Math.min(bins - 1, Math.floor(cb0)));
          const i1 = Math.min(bins - 1, i0 + 1);
          const f = Math.max(0, Math.min(1, cb0 - i0));
          const o0 = (i0 * ch + lane) * 2;
          const o1 = (i1 * ch + lane) * 2;
          lo = data[o0] + (data[o1] - data[o0]) * f;
          hi = data[o0 + 1] + (data[o1 + 1] - data[o0 + 1]) * f;
        } else {
          let b0 = Math.floor(cb0);
          let b1 = Math.ceil(cb1);
          if (b1 <= b0) b1 = b0 + 1;
          if (b0 < 0) b0 = 0;
          if (b1 > bins) b1 = bins;
          for (let b = b0; b < b1; b++) {
            const o = (b * ch + lane) * 2;
            if (data[o] < lo) lo = data[o];
            if (data[o + 1] > hi) hi = data[o + 1];
          }
        }
        if (Math.abs(lo) >= 32440 || Math.abs(hi) >= 32440) { clipCols[x] = 1; hasClipInLane = true; }
        tops[x] = mid - norm(hi) * half;
        bots[x] = mid - norm(lo) * half;
      }

      // 填充
      c.beginPath();
      c.moveTo(0, tops[0]);
      for (let x = 1; x < W; x++) c.lineTo(x, tops[x]);
      for (let x = W - 1; x >= 0; x--) c.lineTo(x, bots[x]);
      c.closePath();
      const grad = c.createLinearGradient(0, mid - half, 0, mid + half);
      const tint = lane % 2 === 0 ? pal.tintL : pal.tintR;
      grad.addColorStop(0, `rgba(${tint},0.28)`);
      grad.addColorStop(0.5, `rgba(${tint},0.66)`);
      grad.addColorStop(1, `rgba(${tint},0.28)`);
      c.fillStyle = grad;
      c.fill();

      // 上下包络线
      c.strokeStyle = lane % 2 === 0 ? pal.strokeL : pal.strokeR;
      c.lineWidth = laneSoloed ? 1.3 : 1;
      c.lineJoin = 'round';
      c.beginPath();
      c.moveTo(0, tops[0]);
      for (let x = 1; x < W; x++) c.lineTo(x, tops[x]);
      c.stroke();
      c.beginPath();
      c.moveTo(0, bots[0]);
      for (let x = 1; x < W; x++) c.lineTo(x, bots[x]);
      c.stroke();

      // 3.5.0 波形爆音/削波提示（|raw| >= -0.09 dBFS 标猩红细线 + 顶底红点）
      if (hasClipInLane) {
        c.fillStyle = 'rgba(255, 68, 92, 0.24)';
        for (let x = 0; x < W; x++) {
          if (clipCols[x]) c.fillRect(x, top, 1, laneH);
        }
        c.fillStyle = '#ff445c';
        for (let x = 0; x < W; x++) {
          if (clipCols[x]) {
            c.fillRect(x, top, 1.5, 3);
            c.fillRect(x, top + laneH - 3, 1.5, 3);
          }
        }
      }

      // 多声道时在每条泳道左上角标 L/R/C/LFE…，双声道不标，保持干净
      if (ch > 2 && laneLabels[lane]) {
        const label = laneSoloed ? `${laneLabels[lane]} · SOLO` : laneLabels[lane];
        c.font = '9px "Cascadia Mono", Consolas, monospace';
        c.textBaseline = 'top';
        const tw = c.measureText(label).width;
        c.fillStyle = laneSoloed ? 'rgba(79, 179, 255, 0.85)' : pal.laneBadgeBg;
        c.fillRect(3, top + 2, tw + 6, 12);
        c.fillStyle = laneSoloed ? '#05111e' : pal.laneBadgeTx;
        c.fillText(label, 6, top + 3);
      }
      c.restore();
    }

    c.restore();
    this.drawSilenceSkip(c, W, H, rh);
    this.drawSelection(c, W, H, rh);
    this.drawFade(c, W, H, rh);
  }

  drawSilenceSkip(c, W, H, rh = 0) {
    if (!state.skipSilence || this.selection || this.selDragging) return;
    const off = this.silenceOffset || 0;
    if (!(off > 0.025) || !this.duration) return;
    const xEnd = Math.max(0, Math.min(W, this.tToX(off)));
    if (xEnd <= 1) return;
    c.save();
    c.fillStyle = 'rgba(245, 158, 11, 0.11)';
    c.fillRect(0, rh, xEnd, H - rh);
    c.strokeStyle = 'rgba(245, 158, 11, 0.72)';
    c.lineWidth = 1;
    c.setLineDash([3, 3]);
    const px = Math.round(xEnd) + 0.5;
    c.beginPath();
    c.moveTo(px, rh);
    c.lineTo(px, H);
    c.stroke();
    c.restore();
  }

  drawGrid(c, W, H, span, rh = 0) {
    if (!span) return;
    const targetPx = 110;
    const steps = [0.0005, 0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5,
                   1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600];
    let step = steps[steps.length - 1];
    for (const s of steps) {
      if ((s / span) * W >= targetPx) { step = s; break; }
    }
    const pal = getWavePalette();
    c.strokeStyle = pal.grid;
    c.lineWidth = 1;
    c.font = '10px "Cascadia Mono", Consolas, monospace';
    c.textBaseline = 'top';

    const t0 = Math.floor(this.viewStart / step) * step;
    for (let i = 0; ; i++) {
      const t = t0 + i * step;
      if (t > this.viewStart + span + 1e-9) break;
      const x = Math.round(((t - this.viewStart) / span) * W) + 0.5;
      if (x < -1) continue;
      if (x > W + 1) break;
      c.beginPath();
      c.moveTo(x, rh);
      c.lineTo(x, H);
      c.stroke();
      if (t >= 0) {
        const label = fmtTC(t);
        const tw = c.measureText(label).width;
        if (x + 4 + tw > W - 2) continue;
        c.fillStyle = pal.rulerText;
        const ty = rh > 0 ? Math.max(2, Math.round((rh - 10) / 2)) : 4;
        c.fillText(label, x + 4, ty);
      }
    }
  }

  /** 修剪选区：区域外压暗 + 两侧 IN/OUT 竖线 */
  drawSelection(c, W, H, rh = 0) {
    const sel = this.selDragging || this.selection;
    if (!sel || !this.duration) return;
    const a = Math.min(sel.start, sel.end);
    const b = Math.max(sel.start, sel.end);
    if (b - a <= 0.0005) return;
    const x0 = this.tToX(a);
    const x1 = this.tToX(b);

    const pal = getWavePalette();
    c.fillStyle = pal.selDim;
    if (x0 > 0) c.fillRect(0, rh, Math.min(W, x0), H - rh);
    if (x1 < W) c.fillRect(Math.max(0, x1), rh, W - Math.max(0, x1), H - rh);

    c.strokeStyle = pal.selStroke;
    c.lineWidth = 1;
    for (const x of [x0, x1]) {
      if (x < -1 || x > W + 1) continue;
      const px = Math.round(x) + 0.5;
      c.beginPath();
      c.moveTo(px, rh);
      c.lineTo(px, H);
      c.stroke();
    }

    c.font = '600 10px "Cascadia Mono", Consolas, monospace';
    c.textBaseline = 'top';
    const label = tr(`选区 ${fmtTC(a)} – ${fmtTC(b)}`);
    const tw = c.measureText(label).width;
    const fClamped = clampFadeToSpan(this.fade, b - a);
    const xIn = fClamped.inSec > 0.0005 ? this.tToX(a + fClamped.inSec) : x0;
    const xOut = fClamped.outSec > 0.0005 ? this.tToX(b - fClamped.outSec) : x1;
    const safeL = Math.max(x0, xIn) + 10;
    const safeR = Math.min(x1, xOut) - 10;
    if (tw + 8 < Math.max(0, safeR - safeL)) {
      c.fillStyle = pal.selPillBg;
      c.fillRect(x0, rh, x1 - x0, 15);
      c.fillStyle = pal.selPillTx;
      c.fillText(label, safeL, rh + 2);
    } else if (tw + 14 < Math.max(40, x1 - x0)) {
      c.fillStyle = pal.selPillBg;
      c.fillRect(x0, rh, x1 - x0, 15);
      c.fillStyle = pal.selPillTx;
      c.fillText(label, x0 + 13, rh + 2);
    }
  }

  activeFadeWindow() {
    if (!this.duration || this.duration <= 0.001) return null;
    const sel = this.selDragging || this.selection;
    if (sel && Math.abs(sel.end - sel.start) > 0.002) {
      return { start: Math.max(0, Math.min(sel.start, sel.end)), end: Math.min(this.duration, Math.max(sel.start, sel.end)) };
    }
    return { start: 0, end: this.duration };
  }

  hitFadeHandle(x, y) {
    const win = this.activeFadeWindow();
    if (!win) return null;
    const rh = this.rulerH || 0;
    if (y < rh - 2 || y > rh + 24) return null;
    const f = clampFadeToSpan(this.fade, win.end - win.start);
    const xIn = Math.max(6, Math.min(this.w - 6, this.tToX(win.start + f.inSec)));
    const xOut = Math.max(6, Math.min(this.w - 6, this.tToX(win.end - f.outSec)));
    const dIn = Math.abs(x - xIn);
    const dOut = Math.abs(x - xOut);
    if (dIn <= 13 && dIn <= dOut) return 'in';
    if (dOut <= 13) return 'out';
    return null;
  }

  fadeBendPoint(side) {
    const win = this.activeFadeWindow();
    if (!win) return null;
    const span = win.end - win.start;
    const f = clampFadeToSpan(this.fade, span);
    const sec = side === 'in' ? f.inSec : f.outSec;
    if (sec <= 0.0005) return null;
    const xEdge = this.tToX(side === 'in' ? win.start : win.end);
    const xTip = this.tToX(side === 'in' ? (win.start + f.inSec) : (win.end - f.outSec));
    if (Math.abs(xTip - xEdge) < 20) return null;
    const rh = this.rulerH || 0;
    const bodyH = Math.max(10, this.h - rh);
    const curve = side === 'in' ? f.inCurve : f.outCurve;
    const shape = side === 'in' ? f.inShape : f.outShape;
    const gMid = evalFadeCurve(0.5, curve, shape);
    return {
      x: (xEdge + xTip) * 0.5,
      y: this.h - gMid * bodyH,
      xEdge,
      xTip,
      curve,
      shape
    };
  }

  hitFadeBendHandle(x, y) {
    let best = null;
    let bestD = 12;
    for (const side of ['in', 'out']) {
      const pt = this.fadeBendPoint(side);
      if (!pt) continue;
      const d = Math.hypot(x - pt.x, y - pt.y);
      if (d <= bestD) { best = side; bestD = d; }
    }
    return best;
  }

  hitFadeRegion(x, y) {
    const win = this.activeFadeWindow();
    if (!win) return null;
    const rh = this.rulerH || 0;
    if (y < rh) return null;
    const f = clampFadeToSpan(this.fade, win.end - win.start);
    if (f.inSec > 0.0005) {
      const xA = this.tToX(win.start), xIn = this.tToX(win.start + f.inSec);
      if (x >= Math.min(xA, xIn) - 4 && x <= Math.max(xA, xIn) + 4) return 'in';
    }
    if (f.outSec > 0.0005) {
      const xB = this.tToX(win.end), xOut = this.tToX(win.end - f.outSec);
      if (x >= Math.min(xB, xOut) - 4 && x <= Math.max(xB, xOut) + 4) return 'out';
    }
    return null;
  }

  /** 2.5.0 / 2.7.0 非破坏性淡入淡出独立曲线、顶角时长把手与中段弧度控制点 */
  drawFade(c, W, H, rh = 0) {
    const win = this.activeFadeWindow();
    if (!win) return;
    const span = win.end - win.start;
    const f = clampFadeToSpan(this.fade, span);
    const xA = this.tToX(win.start);
    const xB = this.tToX(win.end);
    const xIn = this.tToX(win.start + f.inSec);
    const xOut = this.tToX(win.end - f.outSec);
    const bodyH = Math.max(10, H - rh);
    const fmtMs = (s) => (s >= 1 ? `${s.toFixed(2)}s` : `${Math.round(s * 1000)}ms`);

    const drawCurve = (side, sec, xEdge, xTip, curve, shape) => {
      if (sec <= 0.0005 || Math.abs(xTip - xEdge) < 1) return;
      const steps = Math.max(12, Math.min(56, Math.round(Math.abs(xTip - xEdge) / 3)));
      const strokeCol = side === 'in' ? '#38bdf8' : '#fb923c';
      c.save();
      c.beginPath();
      c.moveTo(xEdge, rh);
      c.lineTo(xTip, rh);
      for (let i = steps; i >= 0; i--) {
        const u = i / steps;
        const g = evalFadeCurve(u, curve, shape);
        c.lineTo(xEdge + (xTip - xEdge) * u, H - g * bodyH);
      }
      c.closePath();
      c.fillStyle = 'rgba(8, 13, 22, 0.56)';
      c.fill();
      c.beginPath();
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const g = evalFadeCurve(u, curve, shape);
        const px = xEdge + (xTip - xEdge) * u;
        const py = H - g * bodyH;
        if (i === 0) c.moveTo(px, py); else c.lineTo(px, py);
      }
      c.strokeStyle = strokeCol;
      c.lineWidth = (this.fadeBendHoverSide === side || this.fadeBendDragSide === side) ? 2.4 : 1.8;
      c.stroke();

      // 视觉宽度 ≥ 20px 时在中段绘制可拖拽弧度控制点
      if (Math.abs(xTip - xEdge) >= 20) {
        const mx = (xEdge + xTip) * 0.5;
        const my = H - evalFadeCurve(0.5, curve, shape) * bodyH;
        const hotBend = this.fadeBendHoverSide === side || this.fadeBendDragSide === side;
        c.beginPath();
        c.arc(mx, my, hotBend ? 5.2 : 3.6, 0, Math.PI * 2);
        c.fillStyle = hotBend ? '#ffffff' : strokeCol;
        c.fill();
        c.strokeStyle = hotBend ? strokeCol : '#07111f';
        c.lineWidth = hotBend ? 2 : 1.2;
        c.stroke();
      }

      const tag = `${side === 'in' ? 'IN' : 'OUT'} ${fmtMs(sec)}`;
      c.font = '600 9.5px "Cascadia Mono", Consolas, monospace';
      c.fillStyle = side === 'in' ? '#7dd3fc' : '#fdba74';
      c.textBaseline = 'top';
      const tw = c.measureText(tag).width;
      const lx = side === 'in' ? Math.max(4, Math.min(W - tw - 4, xEdge + 4)) : Math.max(4, Math.min(W - tw - 4, xEdge - tw - 4));
      c.fillText(tag, lx, rh + 17);
      c.restore();
    };
    drawCurve('in', f.inSec, xA, xIn, f.inCurve, f.inShape);
    drawCurve('out', f.outSec, xB, xOut, f.outCurve, f.outShape);

    // 顶角小三角/圆角把手（随时可向右/向左拖拽拉出淡入淡出）
    for (const [side, hx, active, col] of [
      ['in', xIn, f.inSec > 0.0005, '#38bdf8'],
      ['out', xOut, f.outSec > 0.0005, '#fb923c']
    ]) {
      if (hx < -8 || hx > W + 8) continue;
      const cx = Math.max(6, Math.min(W - 6, hx));
      const hot = this.fadeHoverSide === side;
      c.save();
      c.fillStyle = active || hot ? col : 'rgba(148, 179, 218, 0.45)';
      c.beginPath();
      c.roundRect(cx - 5, rh + 2, 10, 10, 3);
      c.fill();
      c.strokeStyle = '#07111f';
      c.lineWidth = 1;
      c.stroke();
      c.restore();
    }
  }

  drawHead() {
    const c = this.headCtx;
    const W = this.w, H = this.h;
    if (!W || !H) return;
    const pal = getWavePalette();
    c.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    c.clearRect(0, 0, W, H);
    const rh = this.rulerH || 0;

    if (this.hovering && this.hoverX >= 0) {
      c.strokeStyle = pal.hoverLine;
      c.lineWidth = 1;
      c.beginPath();
      c.moveTo(Math.round(this.hoverX) + 0.5, rh);
      c.lineTo(Math.round(this.hoverX) + 0.5, H);
      c.stroke();
    }

    if (!this.duration) return;
    const span = this.viewSpan;
    const x = ((this.time - this.viewStart) / span) * W;

    // 动态已播放区域柔光遮罩（移入动态 headCanvas，每帧与播放指针同步丝滑推进）
    if (this.time > this.viewStart && x > 0) {
      const px = Math.min(W, x);
      c.fillStyle = pal.playedFill;
      c.fillRect(0, rh, px, H - rh);
    }

    if (x < -2 || x > W + 2) return;

    c.strokeStyle = pal.head;
    c.lineWidth = 1.6;
    c.beginPath();
    c.moveTo(x, rh);
    c.lineTo(x, H);
    c.stroke();

    // Head cap
    c.fillStyle = pal.head;
    c.beginPath();
    c.moveTo(x - 4.5, rh);
    c.lineTo(x + 4.5, rh);
    c.lineTo(x, rh + 6.5);
    c.closePath();
    c.fill();

    // Time bubble（实时频谱开启时避开底部频率标尺，上移至时间标尺正下方）
    const label = fmtTC(this.time);
    c.font = '600 10.5px "Cascadia Mono", Consolas, monospace';
    const tw = c.measureText(label).width;
    let bx = x + 6;
    if (bx + tw + 10 > W) bx = x - tw - 16;
    if (bx < 0) bx = 0;
    const specActive = studioVisCtl && studioVisCtl.isLiveSpec();
    const by = specActive ? (rh + 6) : (H - 21);
    c.fillStyle = pal.headBubble;
    c.beginPath();
    c.roundRect(bx, by, tw + 10, 15, 4);
    c.fill();
    c.fillStyle = pal.headText;
    c.textBaseline = 'middle';
    c.fillText(label, bx + 5, by + 7.5);
  }
}

// ---------------------------------------------------------------------------
// DOM refs
// ---------------------------------------------------------------------------
const dom = {
  search: $('search'),
  searchClear: $('searchClear'),
  searchKbd: $('searchKbd'),
  winModeBar: $('winModeBar'),
  btnTheme: $('btnTheme'),
  btnAddFiles: $('btnAddFiles'),
  btnAddFolder: $('btnAddFolder'),
  btnSettings: $('btnSettings'),
  btnAiSearch: $('btnAiSearch'),
  btnFx: $('btnFx'),
  fxMini: $('fxMini'),
  fxMiniToggle: $('fxMiniToggle'),
  fxMiniHp: $('fxMiniHp'),
  fxMiniLp: $('fxMiniLp'),
  fxMiniRev: $('fxMiniRev'),

  categoryList: $('categoryList'),
  catTitle: $('catTitle'),
  btnNewCategory: $('btnNewCategory'),
  formatList: $('formatList'),
  collectionList: $('collectionList'),
  libTitle: $('libTitle'),
  btnNewCollection: $('btnNewCollection'),
  countAll: $('countAll'),
  countMissing: $('countMissing'),
  countAi: $('countAi'),
  libStats: $('libStats'),

  listHeader: $('listHeader'),
  listBody: $('listBody'),
  listSpacer: $('listSpacer'),
  listRows: $('listRows'),
  emptyState: $('emptyState'),

  wavePanel: $('wavePanel'),
  waveResize: $('waveResize'),
  waveName: $('waveName'),
  waveMeta: $('waveMeta'),
  waveTime: $('waveTime'),
  waveWrap: $('waveWrap'),
  waveCanvas: $('waveCanvas'),
  waveHint: $('waveHint'),
  chipLoop: $('chipLoop'),
  chipMono: $('chipMono'),
  chipSkipSilence: $('chipSkipSilence'),
  chipPitch: $('chipPitch'),
  pitchPop: $('pitchPop'),
  pitchPopVal: $('pitchPopVal'),
  pitchPopReset: $('pitchPopReset'),
  pitchSlider: $('pitchSlider'),
  pitchPresets: $('pitchPresets'),
  waveChBar: $('waveChBar'),
  waveChBadge: $('waveChBadge'),
  waveChPills: $('waveChPills'),
  btnChDragAll: $('btnChDragAll'),
  btnChExportAll: $('btnChExportAll'),
  segLowSpecMode: $('segLowSpecMode'),
  perfHwInfo: $('perfHwInfo'),
  chkAutoSpectral: $('chkAutoSpectral'),
  chkOrbAlways: $('chkOrbAlways'),
  fadePop: $('fadePop'),
  fadePopVal: $('fadePopVal'),
  fadePopClear: $('fadePopClear'),
  fadeTargetSeg: $('fadeTargetSeg'),
  fadeCurveGrid: $('fadeCurveGrid'),
  fadeRatioRow: $('fadeRatioRow'),
  fadeBatchRow: $('fadeBatchRow'),
  fadeBatchChk: $('fadeBatchChk'),
  fadeBatchLabel: $('fadeBatchLabel'),
  chipWaveGain: $('chipWaveGain'),
  chipLiveSpec: $('chipLiveSpec'),
  chipZoom: $('chipZoom'),
  // XY Control（1.9.7，原「面板调控」）
  chipXyPad: $('chipXyPad'),
  waveHead: document.querySelector('.wave-head'),
  xyPad: $('xyPad'),
  xyDragBar: $('xyDragBar'),
  xyGrid: $('xyGrid'),
  xyCrossX: $('xyCrossX'),
  xyCrossY: $('xyCrossY'),
  xyDot: $('xyDot'),
  xyReadout: $('xyReadout'),
  xyReadX: $('xyReadX'),
  xyReadY: $('xyReadY'),
  xyPresetBtn: $('xyPresetBtn'),
  xyPresetLabel: $('xyPresetLabel'),
  xyPicker: $('xyPicker'),
  xyMenu: $('xyMenu'),
  xySceneParent: $('xySceneParent'),
  xySceneBtn: $('xySceneBtn'),
  xySceneMenu: $('xySceneMenu'),
  xyUserPresets: $('xyUserPresets'),
  xySaveName: $('xySaveName'),
  xySaveBtn: $('xySaveBtn'),
  xyUndo: $('xyUndo'),
  xyMode: $('xyMode'),
  xyModeLp: $('xyModeLp'),
  xyModeHp: $('xyModeHp'),
  xyReset: $('xyReset'),
  xyClose: $('xyClose'),
  xyGrip: $('xyGrip'),
  xyCornerTl: $('xyCornerTl'),
  xyCornerTr: $('xyCornerTr'),
  xyCornerBl: $('xyCornerBl'),
  xyCornerBr: $('xyCornerBr'),
  xyAxisTop: $('xyAxisTop'),
  xyAxisRight: $('xyAxisRight'),
  xyAxisBottom: $('xyAxisBottom'),
  xyAxisLeft: $('xyAxisLeft'),
  xyWarn: $('xyWarn'),

  btnPrev: $('btnPrev'),
  btnPlay: $('btnPlay'),
  btnNext: $('btnNext'),
  btnStop: $('btnStop'),
  iconPlay: $('iconPlay'),
  iconPause: $('iconPause'),
  btnMute: $('btnMute'),
  iconVol: $('iconVol'),
  iconMuted: $('iconMuted'),
  volume: $('volume'),
  volReadout: $('volReadout'),
  outMeterCanvas: $('outMeterCanvas'),
  // 贴边面板里时间码右边的增益旋钮（同一份音量状态）
  gainKnob: $('gainKnob'),
  gainKnobDial: $('gainKnobDial'),
  gainKnobValue: $('gainKnobValue'),
  tcCurrent: $('tcCurrent'),
  tcTotal: $('tcTotal'),

  dropOverlay: $('dropOverlay'),
  dropHint: $('dropHint'),
  settings: $('settings'),
  settingsScrim: $('settingsScrim'),
  infoPanel: $('infoPanel'),
  infoBody: $('infoBody'),
  infoTitle: $('infoTitle'),
  infoClose: $('infoClose'),
  chipInfo: $('chipInfo'),
  chipSimilar: $('chipSimilar'),
  chipTrim: $('chipTrim'),
  chipFade: $('chipFade'),
  chipAi: $('chipAi'),
  chipFx: $('chipFx'),
  similarPanel: $('similarPanel'),
  similarScrim: $('similarScrim'),
  similarBody: $('similarBody'),
  similarTitle: $('similarTitle'),
  similarClose: $('similarClose'),
  settingsClose: $('settingsClose'),
  cacheSize: $('cacheSize'),
  userDataPath: $('userDataPath'),
  btnClearCache: $('btnClearCache'),
  btnOpenUserData: $('btnOpenUserData'),
  btnCleanCategories: $('btnCleanCategories'),
  cleanupStats: $('cleanupStats'),
  btnCleanupNow: $('btnCleanupNow'),
  btnPurgeMissing: $('btnPurgeMissing'),
  btnPurgeEmptyCats: $('btnPurgeEmptyCats'),
  btnClearCategories: $('btnClearCategories'),
  // 找回：重新检查 / 按新位置找回
  relinkStats: $('relinkStats'),
  btnRelinkCheck: $('btnRelinkCheck'),
  btnRelinkFolder: $('btnRelinkFolder'),
  // 存储位置 / 备份 / 悬停试听
  storagePath: $('storagePath'),
  storageHint: $('storageHint'),
  btnStorageOpen: $('btnStorageOpen'),
  btnStorageMove: $('btnStorageMove'),
  btnStorageReset: $('btnStorageReset'),
  backupList: $('backupList'),
  btnBackupNow: $('btnBackupNow'),
  btnBackupOpen: $('btnBackupOpen'),
  chkHoverAudition: $('chkHoverAudition'),
  hoverAuditionHint: $('hoverAuditionHint'),
  hoverDelay: $('hoverDelay'),
  hoverDelayVal: $('hoverDelayVal'),
  hoverAuditionDesc: $('hoverAuditionDesc'),
  toast: $('toast')
};

const wave = new WaveView(
  dom.waveWrap,
  dom.waveCanvas,
  (() => {
    const c = document.createElement('canvas');
    c.id = 'waveHead';
    c.style.position = 'absolute';
    c.style.inset = '0';
    c.style.pointerEvents = 'none';
    dom.waveWrap.appendChild(c);
    return c;
  })()
);

// ---------------------------------------------------------------------------
// Toast
// ---------------------------------------------------------------------------
let toastTimer = null;
function toast(msg, opts = {}) {
  const ms = typeof opts === 'number' ? opts : (opts.ms || 2200);
  const action = typeof opts === 'object' ? opts.action : null;

  dom.toast.textContent = tr(msg);
  dom.toast.classList.toggle('has-action', !!action);
  if (action) {
    const btn = document.createElement('button');
    btn.className = 'toast-action';
    btn.type = 'button';
    btn.textContent = tr(action.label);
    btn.addEventListener('click', () => {
      dom.toast.classList.remove('show');
      if (toastTimer) clearTimeout(toastTimer);
      action.run();
    });
    dom.toast.appendChild(btn);
  }

  dom.toast.classList.add('show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => dom.toast.classList.remove('show'), ms);
}

// ---------------------------------------------------------------------------
// View computation
// ---------------------------------------------------------------------------
function plural(n, unit) { return `${n} ${unit}`; }

/** Bucket for clips that belong to no category. */
const UNCATEGORIZED = '未分类';

const NAME_COLLATOR = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
const MEGA_THRESHOLD = 50000;
const MEGA_PAGE_SIZE = 200;
const MEGA_CACHE_MAX_PAGES = 20;
const megaPageCache = new Map();
const megaPageInflight = new Set();
let megaDesiredPages = [];
let megaPumpRunning = false;
let megaQuerySeq = 0;
let megaViewKey = '';

function hydrateRawItem(raw) {
  if (!raw || !raw.path) return null;
  const it = makeItem({
    path: raw.path,
    name: raw.name || baseName(raw.path),
    size: raw.size || (raw.meta && raw.meta.size) || 0,
    mtimeMs: raw.mtimeMs || (raw.meta && raw.meta.mtimeMs) || 0,
    missing: !!raw.missing,
    meta: raw.meta || null,
    collections: raw.collections,
    categoryId: raw.categoryId || null,
    ucsCatId: raw.ucsCatId || (raw.ucs && raw.ucs.catId) || null,
    ucs: raw.ucs || null,
    trim: raw.trim || null,
    fade: raw.fade || null,
    pitchSt: raw.pitchSt || 0,
    fp: raw.fp || null,
    zcr: raw.zcr || null,
    fpHash: raw.fpHash || null,
    audioSig: raw.audioSig || (raw.meta && raw.meta.audioSig) || null,
    fx: raw.fx || null,
    xyUsed: !!raw.xyUsed,
    rating: Number(raw.rating) || 0,
    notes: typeof raw.notes === 'string' ? raw.notes : '',
    needsAnalysis: !(raw.meta && Number(raw.meta.duration) > 0 && Number(raw.size || raw.meta.size) > 0)
  });
  if (/\.(aif|aiff|aifc)$/i.test(raw.path)) it.needsTranscode = true;
  it.addedAt = raw.addedAt || it.addedAt;
  return it;
}

function buildMegaQueryOpts(offset = 0, limit = MEGA_PAGE_SIZE) {
  const f = state.filter || { type: 'all' };
  let aiCatIds = [];
  let catIds = [];
  let wantUncat = false;
  let colIds = [];
  if (f.type === 'ai') {
    aiCatIds = [AI_ROOT_ID, ...categoryDescendantIds(AI_ROOT_ID)];
  } else if (f.type === 'category') {
    const ids = f.ids && f.ids.length ? f.ids : [f.value];
    const ix = categoryTreeIndex();
    const set = new Set();
    for (const id of ids) {
      if (id === UNCAT_SENTINEL) { wantUncat = true; continue; }
      for (const x of categorySubtreeIds(id, ix)) set.add(x);
    }
    catIds = [...set];
  } else if (f.type === 'collection') {
    colIds = f.ids && f.ids.length ? f.ids.slice() : [f.value].filter(Boolean);
  }
  const aiRank = aiRankMap();
  return {
    filter: f,
    aiCatIds,
    catIds,
    wantUncat,
    colIds,
    search: state.search.trim(),
    searchGlobal: !!state.searchGlobal,
    searchPlan: state.search.trim() ? parseOfflineQuery(state.search.trim(), { smart: state.searchSmart !== false }) : null,
    advFilter: countActiveAdvFilters(state.advFilter) > 0 ? state.advFilter : null,
    aiPaths: aiRank ? [...aiRank.keys()] : null,
    sort: state.sort,
    offset,
    limit
  };
}

function clearMegaPageCache() {
  megaPageCache.clear();
  megaPageInflight.clear();
  megaDesiredPages = [];
}

let _megaStatsInflight = null;
async function refreshMegaStats({ force = false } = {}) {
  if (!state.megaMode) return null;
  if (_megaStatsInflight) {
    if (!force) return _megaStatsInflight;
    try { await _megaStatsInflight; } catch { /* ignore */ }
  }
  const aiCatIds = [AI_ROOT_ID, ...categoryDescendantIds(AI_ROOT_ID)];
  const req = sb.invoke('library:sidebar-stats', { aiCatIds })
    .catch(() => null)
    .then((res) => {
      if (res && res.ok) {
        state.megaStats = res;
        if (state.filter && state.filter.type === 'all' && !state.search.trim() && countActiveAdvFilters(state.advFilter) === 0 && !aiRankMap()) {
          state.megaTotal = Number(res.total) || 0;
        }
        renderSidebar();
        scheduleStats();
      }
      return res;
    })
    .finally(() => { if (_megaStatsInflight === req) _megaStatsInflight = null; });
  _megaStatsInflight = req;
  return req;
}

/** 3.2.1 仅拉取最新可见页 + 前后 1 页预取，快速拖滚动条自动丢弃沿途过期页防 IPC 堵车 */
function requestMegaPages(pages) {
  if (!state.megaMode) return;
  const maxPage = state.megaTotal > 0 ? Math.max(0, Math.ceil(state.megaTotal / MEGA_PAGE_SIZE) - 1) : 0;
  const next = [];
  for (const p of pages) {
    if (!Number.isInteger(p) || p < 0) continue;
    if (state.megaTotal > 0 && p > maxPage) continue;
    const key = `${megaViewKey}|${p}`;
    if (megaPageCache.has(key) || next.includes(p)) continue;
    next.push(p);
  }
  megaDesiredPages = next;
  if (!megaPumpRunning && megaDesiredPages.length) void pumpMegaPages();
}

async function pumpMegaPages() {
  if (megaPumpRunning) return;
  megaPumpRunning = true;
  try {
    while (state.megaMode && megaDesiredPages.length) {
      const seq = megaQuerySeq;
      const pageIdx = megaDesiredPages.shift();
      const cacheKey = `${megaViewKey}|${pageIdx}`;
      if (megaPageCache.has(cacheKey) || megaPageInflight.has(cacheKey)) continue;
      await ensureMegaPage(pageIdx, { seq });
    }
  } finally {
    megaPumpRunning = false;
    if (state.megaMode && megaDesiredPages.length) void pumpMegaPages();
  }
}

async function ensureMegaPage(pageIdx, { seq = megaQuerySeq } = {}) {
  if (!state.megaMode || pageIdx < 0) return;
  const cacheKey = `${megaViewKey}|${pageIdx}`;
  if (megaPageCache.has(cacheKey) || megaPageInflight.has(cacheKey)) return;
  megaPageInflight.add(cacheKey);
  try {
    const opts = buildMegaQueryOpts(pageIdx * MEGA_PAGE_SIZE, MEGA_PAGE_SIZE);
    const res = await sb.invoke('library:query-page', opts).catch(() => null);
    if (!res || !res.ok || seq !== megaQuerySeq) return;
    state.megaTotal = Number(res.total) || 0;
    const rows = [];
    for (const jsonStr of (res.rows || [])) {
      try {
        const raw = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
        if (!raw || !raw.path) continue;
        let it = state.byPath.get(raw.path);
        if (!it) {
          it = hydrateRawItem(raw);
          if (it) {
            state.byPath.set(it.path, it);
            lastSavedItemJson.set(it.path, itemSaveSig(it));
          }
        }
        if (it) rows.push(it);
      } catch { /* skip malformed row */ }
    }
    if (megaPageCache.size >= MEGA_CACHE_MAX_PAGES) {
      const oldest = megaPageCache.keys().next().value;
      if (oldest !== undefined) {
        const evicted = megaPageCache.get(oldest) || [];
        megaPageCache.delete(oldest);
        // 同步裁剪 state.byPath（保留当前播放/焦点/选中/待写脏条目/当前 AI 检索结果，防止翻页淘汰造成波形/元数据分裂）
        const aiKeep = state.ai && Array.isArray(state.ai.results) && state.ai.results.length
          ? new Set(state.ai.results.map((r) => r && r.item && r.item.path).filter(Boolean))
          : null;
        for (const ev of evicted) {
          if (!ev || !ev.path) continue;
          if (ev.path === state.currentPath || ev.path === state.focusPath || state.selection.has(ev.path) || pendingDirtyPaths.has(ev.path) || (aiKeep && aiKeep.has(ev.path))) continue;
          state.byPath.delete(ev.path);
          lastSavedItemJson.delete(ev.path);
        }
      }
    }
    megaPageCache.set(cacheKey, rows);
    if (pageIdx === 0) state.view = rows;
    updateTitlebarStatus();
    scheduleRender();
  } finally {
    megaPageInflight.delete(cacheKey);
  }
}

async function hydratePathsFromDb(paths) {
  const need = (paths || []).filter((p) => p && !state.byPath.has(p));
  if (!need.length) return;
  const res = await sb.invoke('library:get-by-paths', need).catch(() => null);
  const rows = (res && res.ok && Array.isArray(res.items)) ? res.items : [];
  for (const rawStr of rows) {
    try {
      const raw = typeof rawStr === 'string' ? JSON.parse(rawStr) : rawStr;
      const it = hydrateRawItem(raw);
      if (it && !state.byPath.has(it.path)) {
        state.byPath.set(it.path, it);
        lastSavedItemJson.set(it.path, itemSaveSig(it));
      }
    } catch { /* ignore */ }
  }
}

function hydrateJsonRowsIntoCache(jsonRows) {
  const out = [];
  for (const rawStr of (jsonRows || [])) {
    try {
      const raw = typeof rawStr === 'string' ? JSON.parse(rawStr) : rawStr;
      if (!raw || !raw.path) continue;
      let it = state.byPath.get(raw.path);
      if (!it) {
        it = hydrateRawItem(raw);
        if (it) {
          state.byPath.set(it.path, it);
          lastSavedItemJson.set(it.path, itemSaveSig(it));
        }
      }
      if (it) out.push(it);
    } catch { /* skip malformed */ }
  }
  return out;
}

async function fetchMegaAiCandidates(opts = {}) {
  const res = await sb.invoke('library:ai-candidates', opts).catch(() => null);
  if (!res || !res.ok) return { total: Number(state.megaStats?.total) || 0, items: [] };
  return {
    total: Number(res.total) || Number(state.megaStats?.total) || 0,
    items: hydrateJsonRowsIntoCache(res.items || [])
  };
}

function getMegaRow(idx) {
  const pageIdx = Math.floor(idx / MEGA_PAGE_SIZE);
  const cacheKey = `${megaViewKey}|${pageIdx}`;
  const page = megaPageCache.get(cacheKey);
  if (page) return page[idx - pageIdx * MEGA_PAGE_SIZE] || null;
  return null;
}

function computeView() {
  if (state.megaMode) {
    const seq = ++megaQuerySeq;
    megaViewKey = `${seq}`;
    clearMegaPageCache();
    void ensureMegaPage(0, { seq });
    updateTitlebarStatus();
    updateMissingBanner();
    return;
  }

  const qRaw = state.search.trim();
  const smartOn = state.searchSmart !== false;
  const searchPlan = qRaw ? parseOfflineQuery(qRaw, { smart: smartOn }) : null;
  const hasQuery = !!(searchPlan && (searchPlan.groups.length || searchPlan.excludes.length));
  let list = state.items;

  const f = state.filter;
  const hasAdv = countActiveAdvFilters(state.advFilter) > 0;
  // 2.8.0 / 3.5.0 有搜索关键词或高级筛选（如 UCS）且开启「全库」模式时跨所有分类检索（缺失视图仍只看缺失）
  const skipSideScope = (hasQuery || hasAdv) && state.searchGlobal && f.type !== 'missing';
  if (!skipSideScope) {
    if (f.type === 'ai') {
      const ids = new Set([AI_ROOT_ID, ...categoryDescendantIds(AI_ROOT_ID)]);
      list = list.filter((i) => i.categoryId && ids.has(i.categoryId));
    } else if (f.type === 'missing') {
      list = list.filter((i) => i.missing);
    } else if (f.type === 'collection') {
      const ids = f.ids && f.ids.length ? f.ids : [f.value];
      list = list.filter((i) => ids.some((id) => i.collections.includes(id)));
    } else if (f.type === 'category') {
      const ids = f.ids && f.ids.length ? f.ids : [f.value];
      const ix = categoryTreeIndex();
      const keepCats = new Set();
      let wantUncat = false;
      for (const id of ids) {
        if (id === UNCAT_SENTINEL) { wantUncat = true; continue; }
        for (const x of categorySubtreeIds(id, ix)) keepCats.add(x);
      }
      list = list.filter((i) => (wantUncat && !i.categoryId) ||
        (i.categoryId && keepCats.has(i.categoryId)));
    } else if (f.type === 'format') {
      list = list.filter((i) => extOf(i.name) === f.value);
    } else if (f.type === 'album') {
      const albLo = String(f.album || '').trim().toLowerCase();
      const dirLo = String(f.dir || '').trim().toLowerCase();
      if (albLo) {
        list = list.filter((i) => {
          const tAlb = String(i.meta && i.meta.tags && i.meta.tags.album || '').trim().toLowerCase();
          return tAlb === albLo || (tAlb && tAlb.includes(albLo));
        });
      } else if (dirLo) {
        list = list.filter((i) => String(i.dir || '').trim().toLowerCase() === dirLo);
      }
    }
  }

  let searchScores = null;
  if (hasQuery) {
    const acousticMap = (searchPlan.acoustic && state._offlineAcousticKey === qRaw) ? state._offlineAcousticMap : null;
    if (searchPlan.acoustic && state._offlineAcousticKey !== qRaw) {
      const reqKey = qRaw;
      state._offlineAcousticKey = reqKey;
      state._offlineAcousticMap = null;
      sb.invoke('spectral:profile-match', { profile: searchPlan.acoustic }).then((r) => {
        if (r && r.ok && state.search.trim() === reqKey) {
          state._offlineAcousticMap = r.map || r.matches || {};
          computeView();
          scheduleRender();
        }
      }).catch(() => {});
    }
    searchScores = new Map();
    const matched = [];
    for (let idx = 0; idx < list.length; idx++) {
      const it = list[idx];
      const sc = scoreOfflineItem(it, searchPlan, acousticMap);
      if (sc > 0) { searchScores.set(it.path, sc); matched.push(it); }
    }
    list = matched;
  }

  if (countActiveAdvFilters(state.advFilter) > 0) {
    if (state.advFilter.ucsCat) {
      for (let idx = 0; idx < list.length; idx++) ensureItemUcsTags(list[idx]);
    }
    list = list.filter((i) => matchAdvFilter(i, state.advFilter, extOf));
  }

  // Agent 检索的「只看这些结果」：按相关度顺序展示，忽略当前排序键
  const aiRank = aiRankMap();
  if (aiRank) {
    list = list.filter((i) => aiRank.has(i.path));
    list = list.slice().sort((a, b) => aiRank.get(a.path).rank - aiRank.get(b.path).rank);
    state.view = list;
    updateTitlebarStatus();
    updateMissingBanner();
    return;
  }

  const key = state.sort.key;
  const dir = state.sort.dir;
  const metaVal = (i, k) => (i.meta ? (i.meta[k] || 0) : -1);

  const sorters = {
    addedAt: (a, b) => a.addedAt - b.addedAt,
    name: (a, b) => NAME_COLLATOR.compare(a.name, b.name),
    rating: (a, b) => (Number(a.rating) || 0) - (Number(b.rating) || 0),
    duration: (a, b) => metaVal(a, 'duration') - metaVal(b, 'duration'),
    sampleRate: (a, b) => metaVal(a, 'sampleRate') - metaVal(b, 'sampleRate'),
    bitDepth: (a, b) => metaVal(a, 'bitDepth') - metaVal(b, 'bitDepth'),
    channels: (a, b) => metaVal(a, 'channels') - metaVal(b, 'channels'),
    size: (a, b) => a.size - b.size,
    format: (a, b) => NAME_COLLATOR.compare(extOf(a.name), extOf(b.name))
  };

  const sorter = sorters[key] || sorters.addedAt;
  if (searchScores && searchPlan.expanded && key === 'addedAt') {
    list = list.slice().sort((a, b) => {
      const ds = (searchScores.get(b.path) || 0) - (searchScores.get(a.path) || 0);
      if (Math.abs(ds) > 0.01) return ds;
      return sorter(a, b) * dir;
    });
  } else {
    list = list.slice().sort((a, b) => {
      const r = sorter(a, b);
      return r !== 0 ? r * dir : a.addedAt - b.addedAt;
    });
  }

  state.view = list;
  updateTitlebarStatus();
  updateMissingBanner();
}

// ---------------------------------------------------------------------------
// Rendering: sidebar
// ---------------------------------------------------------------------------
function renderSidebar() {
  const ms = state.megaMode && state.megaStats ? state.megaStats : null;
  const total = ms ? ms.total : state.items.length;
  const missing = ms ? ms.missing : state.items.filter((i) => i.missing).length;
  dom.countAll.textContent = String(total);
  dom.countMissing.textContent = String(missing);
  if (dom.countAi) dom.countAi.textContent = String(ms ? ms.aiCount : aiLibraryCount());

  // Categories
  renderCategories();

  // Formats
  let fmts;
  if (ms && ms.fmtCounts) {
    fmts = Object.entries(ms.fmtCounts).sort((a, b) => b[1] - a[1]);
  } else {
    const fmtCounts = new Map();
    for (const it of state.items) {
      const e = extOf(it.name);
      if (!e) continue;
      fmtCounts.set(e, (fmtCounts.get(e) || 0) + 1);
    }
    fmts = [...fmtCounts.entries()].sort((a, b) => b[1] - a[1]);
  }
  const fFrag = document.createDocumentFragment();
  for (const [e, n] of fmts) {
    const chip = document.createElement('button');
    chip.className = 'fmt-chip';
    chip.dataset.filter = 'format';
    chip.dataset.value = e;
    if (state.filter.type === 'format' && state.filter.value === e) chip.classList.add('active');
    chip.textContent = `${e} ${n}`;
    fFrag.appendChild(chip);
  }
  dom.formatList.replaceChildren(fFrag);

  renderCollections();
  renderStats();
}

// ---------------------------------------------------------------------------
// Categories (one per clip; seeded from the UCS name, fully editable)
// ---------------------------------------------------------------------------
const UNCAT_SENTINEL = '__uncat__';

// 内置分类："经过处理"。导出修剪片段时新条目自动落到这里，
// 并且它固定排在分类列表最上面（pinned），不能删。
const AI_ROOT_ID = 'cat_ai_lib';
const AI_ROOT_NAME = 'AI 音效库';
const PROCESSED_ID = 'cat_processed';
const PROCESSED_NAME = '经过处理';

/**
 * 「AI 音效库」根分类：侧栏资料库里固定出现的一行。
 * 每次云端生成都在这下面建一个子分类（「2026-11-16 20:44 · 点状动效」），
 * 生成的音频都落在对应子分类里，便于按批次找回。
 */
function ensureAiLibraryRoot() {
  let cat = state.categories.find((c) => c.id === AI_ROOT_ID);
  if (!cat) {
    cat = { id: AI_ROOT_ID, name: AI_ROOT_NAME, parentId: null, auto: null, pinned: true };
    state.categories.unshift(cat);
  } else {
    cat.name = AI_ROOT_NAME;
    cat.parentId = null;
    cat.pinned = true;
  }
  return cat;
}

/** 侧栏「AI 音效库」这一行的计数：根分类 + 所有子分类里的音频。 */
function aiLibraryCount() {
  const root = state.categories.find((c) => c.id === AI_ROOT_ID);
  if (!root) return 0;
  const ids = new Set([AI_ROOT_ID, ...categoryDescendantIds(AI_ROOT_ID)]);
  let n = 0;
  for (const it of state.items) if (it.categoryId && ids.has(it.categoryId)) n++;
  return n;
}

/** 给这一批生成建一个子分类，名字带时间与类型。 */
function createAiBatchCategory(label) {
  ensureAiLibraryRoot();
  const d = new Date();
  const pad = (x) => String(x).padStart(2, '0');
  const stamp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate())
    + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  let name = stamp + (label ? ' · ' + label : '');
  // 同一分钟连生成两次时加序号，避免同层重名建不出来
  let n = 2;
  const base = name;
  while (state.categories.some((c) => c.name === name && catParentId(c) === AI_ROOT_ID)) {
    name = base + ' (' + n + ')';
    n += 1;
  }
  const cat = { id: newCategoryId(), name: name, parentId: AI_ROOT_ID, auto: null };
  state.categories.push(cat);
  setCatCollapsed(AI_ROOT_ID, false);
  return cat;
}

function ensureProcessedCategory() {
  let cat = state.categories.find((c) => c.id === PROCESSED_ID);
  if (!cat) {
    cat = { id: PROCESSED_ID, name: PROCESSED_NAME, auto: null, pinned: true };
    state.categories.unshift(cat);
  } else {
    cat.pinned = true;
  }
  return cat;
}

/** Category record an item belongs to, or null for the uncategorized bucket. */
function categoryRecordOf(it) {
  if (!it || !it.categoryId) return null;
  return state.categories.find((c) => c.id === it.categoryId) || null;
}

/**
 * Display name of the category an item belongs to. Used by both the sidebar
 * counts and the filter, because when those two disagree the count advertises
 * files that the filter then refuses to show.
 */
function categoryOf(it) {
  const c = categoryRecordOf(it);
  return c ? c.name : UNCATEGORIZED;
}

let _catIdSeq = 0;
function newCategoryId() {
  _catIdSeq = (_catIdSeq + 1) & 0xfffff;
  return 'cat_' + Date.now().toString(36) + _catIdSeq.toString(36) + Math.random().toString(36).slice(2, 5);
}

let _catByIdMap = new Map();
let _catByIdRef = null;
let _catByIdLen = -1;
let _catByIdFirst = null;
let _catByIdLast = null;

function _ensureCatByIdMap() {
  const arr = state.categories;
  const len = arr.length;
  const first = len ? arr[0] : null;
  const last = len ? arr[len - 1] : null;
  if (_catByIdRef === arr && _catByIdLen === len && _catByIdFirst === first && _catByIdLast === last) {
    return _catByIdMap;
  }
  const m = new Map();
  for (let i = 0; i < len; i++) {
    const c = arr[i];
    if (c && c.id) m.set(c.id, c);
  }
  _catByIdMap = m;
  _catByIdRef = arr;
  _catByIdLen = len;
  _catByIdFirst = first;
  _catByIdLast = last;
  return m;
}

function categoryById(id) {
  if (!id) return null;
  const m = _ensureCatByIdMap();
  const hit = m.get(id);
  if (hit) return hit;
  return null;
}

function categoryName(id) {
  const c = categoryById(id);
  return c ? c.name : '';
}

function countInCategory(id) {
  let n = 0;
  for (const it of state.items) if ((it.categoryId || null) === id) n++;
  return n;
}

// ---------------------------------------------------------------------------
// 分类树（文件夹 / 子文件夹）
//
// 每条分类记录多一个 parentId；侧栏按层级画，文件夹左侧有倒三角。
// 点文件夹等于看它自己和所有子文件夹里的音频，计数也是整棵子树的和。
// ---------------------------------------------------------------------------
function catParentId(cat) {
  return cat && cat.parentId && categoryById(cat.parentId) && cat.parentId !== cat.id
    ? cat.parentId
    : null;
}

/** 直接子分类（按 state.categories 里的顺序，也就是用户的排列顺序）。 */
function categoryChildren(id) {
  return state.categories.filter((c) => catParentId(c) === (id || null));
}

function categoryHasKids(id) {
  return state.categories.some((c) => catParentId(c) === id);
}

function categoryDescendantIds(id, out = []) {
  for (const c of categoryChildren(id)) {
    if (out.includes(c.id)) continue;
    out.push(c.id);
    categoryDescendantIds(c.id, out);
  }
  return out;
}

/**
 * 自己 + 所有子孙分类的 id。
 *
 * 早期版本走 categoryDescendantIds → categoryChildren，每次都对 1553 条分类做一遍
 * filter，子树一大就是几十万次比较；用户那份清单里点「106 Fields」（4428 条素材）
 * 会同步卡 8 秒。这里改成用 kidsOf 索引一趟走完（线性）。
 */
function categorySubtreeIds(id, ix = null) {
  const { kidsOf } = ix || categoryTreeIndex();
  const out = [];
  const seen = new Set([id]);
  const stack = [id];
  while (stack.length) {
    const cur = stack.pop();
    for (const k of kidsOf.get(cur) || []) {
      if (seen.has(k.id)) continue;
      seen.add(k.id);
      out.push(k.id);
      stack.push(k.id);
    }
  }
  return [id, ...out];
}

function categoryDepth(id) {
  let d = 0;
  let cur = categoryById(id);
  const seen = new Set();
  while (cur && catParentId(cur) && !seen.has(cur.id)) {
    seen.add(cur.id);
    d++;
    cur = categoryById(catParentId(cur));
  }
  return d;
}

/** 整棵子树的音频数。 */
function countInCategoryTree(id) {
  const ids = new Set(categorySubtreeIds(id));
  let n = 0;
  for (const it of state.items) if (it.categoryId && ids.has(it.categoryId)) n++;
  return n;
}

/**
 * 一次遍历算好侧栏要用的所有东西：子分类表、每棵子树的音频数、未分类数。
 *
 * 之前 renderCategories 对每一行都调 categoryChildren()（内部又是 O(分类数) 的
 * find）和 countInCategoryTree()（O(素材数)），分类一多就是平方级——用户那份
 * 1553 个分类的清单一渲染要 2.6 秒，点一下卡住 5 秒。这里改成线性。
 */
function categoryTreeIndex() {
  const byId = new Map(state.categories.map((c) => [c.id, c]));
  const parentOf = (c) => (c && c.parentId && byId.has(c.parentId) && c.parentId !== c.id ? c.parentId : null);

  const kidsOf = new Map();
  for (const c of state.categories) {
    const p = parentOf(c);
    if (!p) continue;
    if (!kidsOf.has(p)) kidsOf.set(p, []);
    kidsOf.get(p).push(c);
  }

  const total = new Map();
  let uncat = 0;
  if (state.megaMode && state.megaStats) {
    uncat = Number(state.megaStats.uncatCount) || 0;
    const cc = state.megaStats.catCounts || {};
    for (const [k, v] of Object.entries(cc)) total.set(k, Number(v) || 0);
  } else {
    for (const it of state.items) {
      if (!it.categoryId) { uncat++; continue; }
      total.set(it.categoryId, (total.get(it.categoryId) || 0) + 1);
    }
  }

  // 先排出一个父在子前的顺序，再从后往前把子树的数加到父级，每个分类只碰一次。
  const order = [];
  const seen = new Set();
  const push = (c) => {
    if (seen.has(c.id)) return;
    seen.add(c.id);
    order.push(c);
    for (const k of kidsOf.get(c.id) || []) push(k);
  };
  for (const c of state.categories) if (!parentOf(c)) push(c);
  for (const c of state.categories) if (!seen.has(c.id)) push(c); // 兜底：孤儿或环
  for (let i = order.length - 1; i >= 0; i--) {
    const c = order[i];
    const p = parentOf(c);
    if (p) total.set(p, (total.get(p) || 0) + (total.get(c.id) || 0));
  }

  return { kidsOf, total, uncat, roots: state.categories.filter((c) => !parentOf(c)) };
}

/** 老清单没有 parentId；把悬空父级和成环的父级退回顶层，别让侧栏画崩。 */
function repairCategoryTree() {
  const byId = new Map(state.categories.map((c) => [c.id, c]));
  for (const c of state.categories) {
    if (!c.parentId) { c.parentId = null; continue; }
    if (!byId.has(c.parentId) || c.parentId === c.id) { c.parentId = null; continue; }
    const seen = new Set([c.id]);
    let p = byId.get(c.parentId);
    let bad = false;
    while (p) {
      if (seen.has(p.id)) { bad = true; break; }
      seen.add(p.id);
      p = p.parentId ? byId.get(p.parentId) : null;
    }
    if (bad) c.parentId = null;
  }
}

let _collapsedSet = new Set();
let _collapsedRef = null;
let _collapsedLen = -1;

function _ensureCollapsedSet() {
  const arr = state.collapsedCats;
  const len = arr ? arr.length : 0;
  if (_collapsedRef === arr && _collapsedLen === len) return _collapsedSet;
  _collapsedSet = new Set(arr || []);
  _collapsedRef = arr;
  _collapsedLen = len;
  return _collapsedSet;
}

function isCatCollapsed(id) {
  return _ensureCollapsedSet().has(id);
}

function setCatCollapsed(id, on) {
  const set = _ensureCollapsedSet();
  if (on && !set.has(id)) {
    state.collapsedCats.push(id);
    set.add(id);
    _collapsedLen = state.collapsedCats.length;
  } else if (!on && set.has(id)) {
    const i = state.collapsedCats.indexOf(id);
    if (i >= 0) state.collapsedCats.splice(i, 1);
    set.delete(id);
    _collapsedLen = state.collapsedCats.length;
  }
}

/** 让某个分类可见：把它的祖先都展开。 */
function revealCategory(id) {
  let cur = categoryById(id);
  const seen = new Set();
  while (cur && catParentId(cur) && !seen.has(cur.id)) {
    seen.add(cur.id);
    setCatCollapsed(catParentId(cur), false);
    cur = categoryById(catParentId(cur));
  }
}

/**
 * Give an item its category, creating the UCS-seeded category on first use.
 * Items the user already placed keep their choice: a re-import must not steal
 * a clip out of the category someone filed it into.
 */
function ensureCategory(it) {
  if (!it) return;
  if (it.categoryId && categoryById(it.categoryId)) return;
  it.categoryId = null;
  const auto = it.ucs && it.ucs.category ? it.ucs.category : null;
  if (!auto) return;
  if (state.hiddenCategoryAutos.includes(auto)) return;
  let cat = state.categories.find((c) => c.auto === auto);
  if (!cat) {
    cat = { id: newCategoryId(), name: auto, auto };
    state.categories.push(cat);
  }
  it.categoryId = cat.id;
}

function ensureAllCategories() {
  for (const it of state.items) ensureCategory(it);
}

function createCategory(name, seedItems, parentId) {
  const clean = (name || '').trim();
  if (!clean) return null;
  const parent = parentId ? categoryById(parentId) : null;
  // 只在同一层里查重：A/金属 和 B/金属 是允许的
  if (state.categories.some((c) => c.name === clean && catParentId(c) === (parent ? parent.id : null))) {
    toast('这一层已经有同名分类');
    return null;
  }
  const cat = { id: newCategoryId(), name: clean, parentId: parent ? parent.id : null, auto: null };
  state.categories.push(cat);
  if (parent) {
    setCatCollapsed(parent.id, false);
    revealCategory(parent.id);
  }
  if (seedItems && seedItems.length) addItemsToCategory(seedItems, cat.id, true);
  scheduleSave();
  renderSidebar();
  toast(parent ? `已在「${parent.name}」里新建「${clean}」` : `已新建分类「${clean}」`);
  return cat;
}

function renameCategory(id, name) {
  const clean = (name || '').trim();
  const cat = categoryById(id);
  if (!cat || !clean || clean === cat.name) return;
  if (state.categories.some((c) => c.name === clean && c.id !== id)) {
    toast('已存在同名分类');
    return;
  }
  cat.name = clean;
  scheduleSave();
  renderSidebar();
}

function addItemsToCategory(items, id, silent) {
  const cat = categoryById(id);
  if (!cat) return 0;
  const changes = [];
  for (const it of items) {
    if (!it || it.categoryId === id) continue;
    changes.push({ path: it.path, prevCat: it.categoryId || null });
    it.categoryId = id;
  }
  const n = changes.length;
  if (n) {
    pushHistory({
      label: `移动到分类「${cat.name}」(${n})`,
      undo: () => {
        for (const c of changes) {
          const it = state.byPath.get(c.path);
          if (it) it.categoryId = c.prevCat;
        }
        scheduleSave();
        renderSidebar();
        computeView();
        scheduleRender();
      },
      redo: () => {
        for (const c of changes) {
          const it = state.byPath.get(c.path);
          if (it) it.categoryId = id;
        }
        scheduleSave();
        renderSidebar();
        computeView();
        scheduleRender();
      }
    });
    scheduleSave();
    if (!silent) {
      toast(`已移动到「${cat.name}」${n > 1 ? `（${n} 个）` : ''}`);
      if (state.filter.type === 'category') { computeView(); scheduleRender(); }
      renderSidebar();
    }
  } else if (!silent) {
    toast(`已在「${cat.name}」中`);
  }
  return n;
}

// ---------------------------------------------------------------------------
// Detaching items from the library
//
// Deleting a category or a library takes its contents with it: those clips
// leave the list (the files on disk are never touched) instead of piling up
// in 未分类. Both directions are reversible through the undo toast, which is
// why the undo window for these is longer than the usual 6.5s.
// ---------------------------------------------------------------------------

/** Take items out of the library. Returns snapshots for reattachItems(). */
function detachItems(items) {
  const snap = [];
  const paths = new Set();
  for (const it of items) {
    if (!it || !it.path) continue;
    if (state.megaMode) {
      if (!state.byPath.has(it.path)) continue;
      snap.push({ it, index: 0 });
      state.byPath.delete(it.path);
      pendingDeletedPaths.add(it.path);
      pendingDirtyPaths.delete(it.path);
      paths.add(it.path);
      continue;
    }
    const i = state.items.indexOf(it);
    if (i < 0) continue;
    snap.push({ it, index: i });
    state.byPath.delete(it.path);
    state.items.splice(i, 1);
    pendingDeletedPaths.add(it.path);
    pendingDirtyPaths.delete(it.path);
    paths.add(it.path);
  }
  if (!snap.length) return snap;
  if (state.megaMode) {
    state.megaTotal = Math.max(0, state.megaTotal - snap.length);
    clearMegaPageCache();
    if (!state.megaTotal) emptyByUser = true;
  } else if (!state.items.length) {
    // 用户把最后一条也删掉了：这才允许写空清单
    emptyByUser = true;
  }
  for (const p of paths) state.selection.delete(p);
  if (state.currentPath && paths.has(state.currentPath)) {
    player.stop();
    state.currentPath = null;
    state.playing = false;
    // 当前素材没了：效果器回到默认（1.9.4）
    setFxForItem(null);
    updateWavePanel();
    updateTransport();
  }
  return snap;
}

/** Put detached items back at (roughly) the index they came from. */
function reattachItems(snap) {
  let n = 0;
  for (const { it, index } of snap.slice().sort((a, b) => a.index - b.index)) {
    if (state.byPath.has(it.path)) continue;
    if (!state.megaMode) {
      const at = Math.max(0, Math.min(index, state.items.length));
      state.items.splice(at, 0, it);
    }
    state.byPath.set(it.path, it);
    pendingDeletedPaths.delete(it.path);
    lastSavedItemJson.delete(it.path);
    pendingDirtyPaths.add(it.path);
    n++;
  }
  if (state.megaMode && n) {
    state.megaTotal += n;
    clearMegaPageCache();
  }
  if (!n) return 0;
  emptyByUser = false;
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();
  return n;
}

/** Delete a category together with its clips (they do not fall back to 未分类). */
function deleteCategory(id) {
  const cat = categoryById(id);
  if (!cat) return;
  if (cat.pinned) { toast(`「${cat.name}」是内置分类，不能删除`); return; }

  // 文件夹连同里面的子分类一起删：只删外壳会把子分类变成孤儿，看着像丢了
  const cats = categorySubtreeIds(id)
    .map((x) => categoryById(x))
    .filter((c) => c && !c.pinned);
  if (!cats.length) return;
  const idSet = new Set(cats.map((c) => c.id));
  const snaps = cats.map((c) => ({ cat: c, index: state.categories.indexOf(c) }));

  if (state.megaMode) {
    for (const c of cats) {
      state.categories = state.categories.filter((x) => x.id !== c.id);
      if (c.auto && !state.hiddenCategoryAutos.includes(c.auto)) state.hiddenCategoryAutos.push(c.auto);
      setCatCollapsed(c.id, false);
    }
    evictMegaCachedItems((it) => !!(it && it.categoryId && idSet.has(it.categoryId)));
    if (state.filter.type === 'category' && idSet.has(state.filter.value)) {
      state.filter = { type: 'all', value: null };
    }
    clearMegaPageCache();
    renderSidebar();
    computeView();
    scheduleRender();
    sb.invoke('library:batch-op', { type: 'deleteCategoryItems', catIds: [...idSet] }).then(async (r) => {
      const cnt = (r && r.ok) ? (Number(r.affected) || 0) : 0;
      const rem = (r && r.ok && Number.isFinite(Number(r.remaining))) ? Number(r.remaining) : null;
      await syncAfterMegaBulkDelete(rem);
      scheduleSave();
      const extraKids = cats.length > 1 ? `及其 ${cats.length - 1} 个子分类` : '';
      toast(`已删除分类「${cat.name}」${extraKids}${cnt ? `，${cnt.toLocaleString()} 个音频一并移除` : ''}`);
    }).catch(() => {
      scheduleSave();
    });
    return;
  }

  const snap = detachItems(state.items.filter((it) => it.categoryId && idSet.has(it.categoryId)));

  for (const c of cats) {
    state.categories = state.categories.filter((x) => x.id !== c.id);
    // 记住 UCS 前缀，免得下次导入又把它建回来
    if (c.auto && !state.hiddenCategoryAutos.includes(c.auto)) state.hiddenCategoryAutos.push(c.auto);
    setCatCollapsed(c.id, false);
  }
  if (state.filter.type === 'category' && idSet.has(state.filter.value)) {
    state.filter = { type: 'all', value: null };
  }
  computeView();
  // 数据删了，侧栏那张 DOM 还在：不重画的话分类行和计数会留在屏幕上，
  // 看着像"删了但分类还在"（用户报过）。批量删 deleteCategories 本来就有这行。
  renderSidebar();
  scheduleRender();
  scheduleSave();

  const restoreCat = () => {
    reattachItems(snap);
    for (const s of snaps.slice().sort((a, b) => a.index - b.index)) {
      if (categoryById(s.cat.id)) continue;
      const at = Math.max(0, Math.min(s.index, state.categories.length));
      state.categories.splice(at, 0, s.cat);
      const hi = state.hiddenCategoryAutos.indexOf(s.cat.auto);
      if (hi >= 0) state.hiddenCategoryAutos.splice(hi, 1);
    }
    scheduleSave();
    renderSidebar();
    computeView();
    scheduleRender();
  };
  pushHistory({
    label: `删除分类「${cat.name}」`,
    undo: restoreCat
  });

  const extraKids = cats.length > 1 ? `及其 ${cats.length - 1} 个子分类` : '';
  toast(`已删除分类「${cat.name}」${extraKids}${snap.length ? `，${snap.length} 个音频一并移除` : ''}`, {
    ms: 12000,
    action: {
      label: '撤销',
      run: () => {
        restoreCat();
        toast('已撤销');
      }
    }
  });
}

function undoDeleteCategory(cat, memberPaths, index) {
  if (categoryById(cat.id)) return;
  const at = Math.max(0, Math.min(index, state.categories.length));
  state.categories.splice(at, 0, cat);
  const hi = state.hiddenCategoryAutos.indexOf(cat.auto);
  if (hi >= 0) state.hiddenCategoryAutos.splice(hi, 1);
  let n = 0;
  for (const p of memberPaths) {
    const it = state.byPath.get(p);
    if (it && !it.categoryId) { it.categoryId = cat.id; n++; }
  }
  scheduleSave();
  renderSidebar();
  if (state.filter.type === 'category') { computeView(); scheduleRender(); }
  toast(`已恢复分类「${cat.name}」${n ? `，${n} 个音频` : ''}`);
}

function doDeleteCategory(id, opts = {}) {
  const cat = categoryById(id);
  if (!cat) return;
  state.categories = state.categories.filter((c) => c.id !== id);
  // Remember the UCS prefix so a later import does not resurrect it.
  if (cat.auto && !state.hiddenCategoryAutos.includes(cat.auto)) {
    state.hiddenCategoryAutos.push(cat.auto);
  }
  for (const it of state.items) {
    if (it.categoryId === id) it.categoryId = null;
  }
  if (state.megaMode) {
    for (const it of state.byPath.values()) {
      if (it && it.categoryId === id) it.categoryId = null;
    }
    if (!opts.skipDbOp) {
      sb.invoke('library:batch-op', { type: 'clearCategory', catIds: [id] })
        .then(() => { void refreshMegaStats(); computeView(); scheduleRender(); })
        .catch(() => {});
    }
  }
  if (state.filter.type === 'category' && state.filter.value === id) {
    state.filter = { type: 'all', value: null };
    computeView();
    scheduleRender();
  }
  scheduleSave();
  renderSidebar();
  if (!opts.quiet) toast(`已删除分类「${cat.name}」`);
}

// ---------------------------------------------------------------------------
// 清理维护：已丢失的音频 / 空分类 / 清空所有分类
// ---------------------------------------------------------------------------
// 三种清理都走"先留快照 → 改 → toast 里给撤销"，和删分类/删资料库一个套路。
// 空分类的判定看子树计数：父分类自己没音频、子分类也全空，就一起算空。

function missingItemCount() {
  if (state.megaMode && state.megaStats) return Number(state.megaStats.missing) || 0;
  let n = 0;
  for (const it of state.items) if (it.missing) n++;
  return n;
}

/** 子树里一条音频都没有的分类（内置「经过处理」永远留着）。 */
function emptyCategoryIds() {
  const ix = categoryTreeIndex();
  const out = [];
  for (const c of state.categories) {
    if (c.pinned) continue;
    if ((ix.total.get(c.id) || 0) > 0) continue;
    out.push(c.id);
  }
  return out;
}

function cleanupStatsText() {
  const miss = missingItemCount();
  const empty = emptyCategoryIds().length;
  const cats = state.categories.filter((c) => !c.pinned).length;
  return `丢失音频 ${miss} 条 · 空分类 ${empty} 个 · 可清空分类 ${cats} 个`;
}

function renderCleanupStats() {
  if (!dom.cleanupStats) return;
  dom.cleanupStats.textContent = cleanupStatsText();
}

/** 设置页「找回丢失素材」那一行统计。 */
function renderRelinkStats() {
  if (!dom.relinkStats) return;
  const miss = missingItemCount();
  const total = state.megaMode
    ? (Number(state.megaStats && state.megaStats.total) || Number(state.megaTotal) || 0)
    : state.items.length;
  if (!miss) {
    dom.relinkStats.textContent = `${total} 条素材，全部能找到文件`;
    return;
  }
  // 缺失的都在哪个盘上：给一句更有用的提示
  const roots = new Map();
  for (const it of state.items) {
    if (!it.missing) continue;
    const m = /^([A-Za-z]:\\|\\\\[^\\]+)/.exec(it.path);
    const k = m ? m[1] : '其他';
    roots.set(k, (roots.get(k) || 0) + 1);
  }
  const where = [...roots.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(([k, n]) => `${k}（${n}）`)
    .join('、');
  dom.relinkStats.textContent = `${miss} / ${total} 条找不到文件，主要在：${where || '—'}`;
}

// ---------------------------------------------------------------------------
// 存储位置与备份
//
// 「存储更换」实际搬文件的是主进程；这里只负责问路径、确认、搬完重启。
// 备份是每天启动自动留一份清单，设置页里能手动备份、也能挑一个日期恢复。
// ---------------------------------------------------------------------------
function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v >= 1024 ** 3) return (v / 1024 ** 3).toFixed(2) + ' GB';
  if (v >= 1024 ** 2) return (v / 1024 ** 2).toFixed(1) + ' MB';
  if (v >= 1024) return Math.round(v / 1024) + ' KB';
  return v + ' B';
}

async function renderStorageInfo() {
  if (!dom.storagePath) return;
  try {
    const info = await sb.invoke('storage:info');
    if (!info || !info.ok) { dom.storagePath.textContent = '读取失败'; return; }
    dom.storagePath.textContent = info.current;
    dom.storagePath.title = info.current;
    if (dom.storageHint) {
      dom.storageHint.textContent = info.custom
        ? `当前用的是自己指定的位置（清单 ${fmtBytes(info.libraryBytes)}，整个目录 ${fmtBytes(info.size)}）。换回去点「恢复默认位置」。`
        : `清单 ${fmtBytes(info.libraryBytes)}，整个目录 ${fmtBytes(info.size)}。C 盘紧张时点「迁移到…」把它搬到别的盘。`;
    }
  } catch {
    dom.storagePath.textContent = '读取失败';
  }
}

async function migrateStorage() {
  const pick = await sb.invoke('dialog:pick-folder', { title: '选择新的数据目录（会新建一个 SoundBin-data 子目录）' });
  const dirs = Array.isArray(pick) ? pick : (pick && pick.dirs) || [];
  if (!dirs.length) return;
  const base = dirs[0];
  const target = base.replace(/[\\/]+$/, '') + '\\SoundBin-data';
  showBatchDialog({
    title: '迁移数据目录',
    hint: `把清单和缓存整个搬到：\n${target}\n\n搬完程序会自动重启；原来的 data\ 不会自动删除，确认新位置能用之后可以自己删掉。`,
    lines: ['数据位置迁移需要几秒到几十秒（取决于缓存大小）', '迁移过程中请不要关闭程序'],
    okText: '开始迁移',
    onOk: async () => {
      closeBatchDialog();
      toast('正在迁移数据…', { ms: 4000 });
      const r = await sb.invoke('storage:migrate', target);
      if (!r || !r.ok) {
        toast('迁移失败：' + ((r && r.reason) || '未知原因'), { ms: 8000 });
        return;
      }
      toast('迁移完成，正在重启…', { ms: 2000 });
      sb.invoke('app:relaunch');
    }
  });
}

async function resetStorage() {
  const info = await sb.invoke('storage:info').catch(() => null);
  if (!info || !info.custom) { toast('现在就是默认位置'); return; }
  showBatchDialog({
    title: '恢复默认数据位置',
    hint: '迁移记录会被清除，下次启动回到程序旁边（便携版是 exe 旁的 data\\)。\n原来搬走的目录不会自动删除，里面的清单还在，可以自己拷回来。',
    lines: [`当前：${info.current}`],
    okText: '恢复并重启',
    onOk: async () => {
      closeBatchDialog();
      const r = await sb.invoke('storage:reset');
      if (!r || !r.ok) { toast('恢复失败'); return; }
      sb.invoke('app:relaunch');
    }
  });
}

async function renderBackupList() {
  if (!dom.backupList) return;
  try {
    const r = await sb.invoke('backup:list');
    const list = (r && r.list) || [];
    if (!list.length) { dom.backupList.textContent = '还没有备份'; return; }
    dom.backupList.replaceChildren();
    dom.backupList.appendChild(document.createTextNode('点日期可恢复：'));
    list.slice(0, 7).forEach((b, i) => {
      // library-2026-11-14.json → 11-14；library-2026-11-14-171907.json → 11-14 17:19
      const m = /^library-(\d{4})-(\d{2})-(\d{2})(?:-(\d{2})(\d{2})\d{2})?\.json$/.exec(b.name);
      const name = m
        ? (m[4] ? `${m[2]}-${m[3]} ${m[4]}:${m[5]}` : `${m[2]}-${m[3]}`)
        : b.name.replace(/^library-|\.json$/g, '');
      const a = document.createElement('a');
      a.href = '#';
      a.className = 'backup-link';
      a.textContent = name;
      a.title = `${fmtBytes(b.bytes)} · 点一下恢复这份`;
      a.addEventListener('click', (e) => {
        e.preventDefault();
        restoreBackup(b.name, name);
      });
      if (i) dom.backupList.appendChild(document.createTextNode(' · '));
      dom.backupList.appendChild(a);
    });
  } catch {
    dom.backupList.textContent = '读取失败';
  }
}

function restoreBackup(file, label) {
  showBatchDialog({
    title: '从备份恢复清单',
    hint: `用 ${label} 的备份覆盖当前清单。\n\n恢复前会先把「现在的清单」再存一份到备份目录，所以做错了还能退回来。恢复后程序自动重启。`,
    lines: ['会丢的是：这份备份之后新增的条目与分类', '不会动的是：磁盘上的音频文件本身'],
    okText: '恢复并重启',
    onOk: async () => {
      closeBatchDialog();
      const r = await sb.invoke('backup:restore', file);
      if (!r || !r.ok) { toast('恢复失败：' + ((r && r.reason) || ''), { ms: 7000 }); return; }
      toast('已恢复，正在重启…', { ms: 1500 });
      sb.invoke('app:relaunch');
    }
  });
}

async function createBackupNow() {
  const r = await sb.invoke('backup:create');
  if (r && r.ok) {
    toast('已备份：' + r.name);
    renderBackupList();
  } else {
    toast('备份失败：' + ((r && r.reason) || '未知原因'));
  }
}

// ---------------------------------------------------------------------------
// 悬停即试听
//
// 停 0.7 秒才开始播，避免鼠标扫过列表时一路响；播 8 秒自动停，移开立刻停。
// 有东西正在播（用户自己点的）就不抢——否则找素材的时候会被打断。
// ---------------------------------------------------------------------------
let hoverTimer = 0;
let hoverStopTimer = 0;
let hoverPath = null;
// 当前这声音是不是"悬停放出来的"：是的话，移到别的行可以直接切走；
// 用户自己点/空格放的那条不许被悬停打断。
let hoverPlayingPath = null;
// 悬停发起 playItem 时置真，用来区分"这条是悬停放的吗"
let hoverPlayIntent = false;
// 正在准备/进行原生拖出：这期间禁止悬停试听，并保证一按下就停掉所有试听。
let dragOutActive = false;

function hoverDelayMs() {
  const sec = Number(state.hoverDelay);
  return Math.round((Number.isFinite(sec) ? Math.min(3, Math.max(0.1, sec)) : 0.3) * 1000);
}

function cancelHoverPreview(stopAudio) {
  if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = 0; }
  if (hoverStopTimer) { clearTimeout(hoverStopTimer); hoverStopTimer = 0; }
  const p = hoverPath;
  hoverPath = null;
  const stopPath = hoverPlayingPath;
  hoverPlayingPath = null;
  if (stopAudio && stopPath && state.currentPath === stopPath) {
    player.pause();
    state.playing = false;
    updateTransport();
    scheduleRender();
  }
  void p;
}

/** 用户自己点了某一行 / 按了播放键：这条不再算"悬停播放"，以后移开也不停它。 */
function releaseHoverPlayback() {
  hoverPlayingPath = null;
  if (hoverStopTimer) { clearTimeout(hoverStopTimer); hoverStopTimer = 0; }
}

let hoverPlaySeq = 0;
function queueHoverPreview(it) {
  if (dragOutActive) return;
  if (!state.hoverAudition) return;
  if (!it || it.missing) return;
  const activelyPlaying = state.playing && !player.paused;
  // 同一行已经在等着/已经在放：不用重来
  if (hoverPath === it.path && (hoverTimer || (state.currentPath === it.path && activelyPlaying))) return;
  // 谁在占着喇叭？
  if (activelyPlaying) {
    const byHover = hoverPlayingPath && state.currentPath === hoverPlayingPath;
    if (state.currentPath === it.path) return;
    // 3.2.0 默认允许鼠标停在“另一行”超过延迟后无缝接管手动播放（解决点一下后悬停失灵）
    if (!byHover && state.hoverTakeover === false) return;
  }
  if (hoverTimer) { clearTimeout(hoverTimer); hoverTimer = 0; }
  if (hoverStopTimer) { clearTimeout(hoverStopTimer); hoverStopTimer = 0; }
  hoverPath = it.path;
  hoverTimer = setTimeout(() => {
    hoverTimer = 0;
    if (!state.hoverAudition || hoverPath !== it.path || dragOutActive) return;
    const playingNow = state.playing && !player.paused;
    if (playingNow) {
      const byHover = hoverPlayingPath && state.currentPath === hoverPlayingPath;
      if (!byHover && state.hoverTakeover === false && state.currentPath !== it.path) return;
      if (state.currentPath === it.path) return;
    }
    // 2.9.0 使用单调令牌避免快速滑过两行时旧 .finally 提前清掉新行的 hoverPlayIntent
    const mySeq = ++hoverPlaySeq;
    hoverPlayIntent = true;
    hoverPlayingPath = it.path;
    try { player.warm(); } catch { /* ignore */ }
    playItem(it).then(() => {
      if (mySeq !== hoverPlaySeq || hoverPath !== it.path || dragOutActive) return;
      hoverPlayingPath = it.path;
      hoverStopTimer = setTimeout(() => {
        hoverStopTimer = 0;
        if (hoverPath === it.path) cancelHoverPreview(true);
      }, 8000);
    }).catch(() => {
      if (hoverPlayingPath === it.path) hoverPlayingPath = null;
    }).finally(() => {
      if (mySeq === hoverPlaySeq) hoverPlayIntent = false;
    });
  }, hoverDelayMs());
}

function applyHoverAudition() {
  if (dom.chkHoverAudition) dom.chkHoverAudition.checked = !!state.hoverAudition;
  if (dom.hoverAuditionHint) dom.hoverAuditionHint.textContent = state.hoverAudition ? '悬停即试听' : '悬停不试听';
  const sec = Number(state.hoverDelay) || 0.3;
  if (dom.hoverDelay) {
    dom.hoverDelay.value = String(Math.round(sec * 10));
    dom.hoverDelay.disabled = !state.hoverAudition;
  }
  if (dom.hoverDelayVal) dom.hoverDelayVal.textContent = `${sec.toFixed(1)} s`;
  if (dom.hoverAuditionDesc) {
    dom.hoverAuditionDesc.textContent = state.hoverAudition
      ? `悬停 ${sec.toFixed(1)}s 试听（手动播放优先）`
      : '悬停试听已关闭';
  }
  if (!state.hoverAudition) cancelHoverPreview(true);
}


/** 把 missing 的条目从清单里摘掉（不删磁盘文件，可撤销）。 */
function purgeMissingItems(opts = {}) {
  if (state.megaMode) {
    const cnt = missingItemCount();
    if (!cnt) {
      if (!opts.quiet) toast('没有已丢失的音频');
      return { count: 0, undo: null };
    }
    sb.invoke('library:batch-op', { type: 'purgeMissing' }).then((r) => {
      const removed = (r && r.ok) ? (Number(r.affected) || cnt) : 0;
      for (const [p, it] of state.byPath.entries()) {
        if (it && it.missing) state.byPath.delete(p);
      }
      clearMegaPageCache();
      void refreshMegaStats();
      computeView();
      scheduleRender();
      renderCleanupStats();
      if (!opts.quiet) toast(`已清除 ${removed} 条已丢失的音频`);
    }).catch(() => {});
    return { count: cnt, undo: null };
  }
  const targets = state.items.filter((it) => it.missing);
  if (!targets.length) {
    if (!opts.quiet) toast('没有已丢失的音频');
    return { count: 0, undo: null };
  }
  const snap = detachItems(targets);
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();
  renderCleanupStats();
  const undo = () => {
    reattachItems(snap);
    renderCleanupStats();
    toast('已撤销');
  };
  if (!opts.quiet) {
    toast(`已清除 ${snap.length} 条已丢失的音频`, { ms: 12000, action: { label: '撤销', run: undo } });
  }
  return { count: snap.length, undo };
}

function purgeEmptyCategories(opts = {}) {
  const ids = emptyCategoryIds();
  if (!ids.length) {
    if (!opts.quiet) toast('没有空分类');
    return { count: 0, undo: null };
  }
  const idSet = new Set(ids);
  const snaps = [];
  for (const c of state.categories) {
    if (idSet.has(c.id)) snaps.push({ cat: c, index: state.categories.indexOf(c) });
  }
  const hiddenPushed = [];
  for (const c of state.categories) {
    if (!idSet.has(c.id)) continue;
    if (c.auto && !state.hiddenCategoryAutos.includes(c.auto)) {
      state.hiddenCategoryAutos.push(c.auto);
      hiddenPushed.push(c.auto);
    }
    setCatCollapsed(c.id, false);
  }
  state.categories = state.categories.filter((c) => !idSet.has(c.id));
  if (state.filter.type === 'category' && idSet.has(state.filter.value)) {
    state.filter = { type: 'all', value: null };
  }
  if (state.sideSelection && state.sideSelection.type === 'category') {
    for (const id of [...state.sideSelection.ids]) if (idSet.has(id)) state.sideSelection.ids.delete(id);
  }
  renderSidebar();
  computeView();
  scheduleRender();
  scheduleSave();
  renderCleanupStats();

  const undo = () => {
    for (const s of snaps.slice().sort((a, b) => a.index - b.index)) {
      if (categoryById(s.cat.id)) continue;
      const at = Math.max(0, Math.min(s.index, state.categories.length));
      state.categories.splice(at, 0, s.cat);
    }
    for (const a of hiddenPushed) {
      const i = state.hiddenCategoryAutos.indexOf(a);
      if (i >= 0) state.hiddenCategoryAutos.splice(i, 1);
    }
    renderSidebar();
    computeView();
    scheduleRender();
    scheduleSave();
    renderCleanupStats();
    toast('已撤销');
  };
  if (!opts.quiet) {
    toast(`已清除 ${snaps.length} 个空分类`, { ms: 12000, action: { label: '撤销', run: undo } });
  }
  return { count: snaps.length, undo };
}

/** 3.3.1 大库批量删分类/清空分类前，清理渲染层缓存、脏队列与正在播放的已删音频 */
function evictMegaCachedItems(shouldRemove) {
  const removedPaths = new Set();
  for (const [p, it] of state.byPath.entries()) {
    if (shouldRemove(it, p)) {
      state.byPath.delete(p);
      pendingDirtyPaths.delete(p);
      pendingDirtyItems.delete(p);
      lastSavedItemJson.delete(p);
      state.selection.delete(p);
      removedPaths.add(p);
    }
  }
  for (const [p, it] of pendingDirtyItems.entries()) {
    if (shouldRemove(it, p)) {
      pendingDirtyItems.delete(p);
      pendingDirtyPaths.delete(p);
      lastSavedItemJson.delete(p);
      removedPaths.add(p);
    }
  }
  if (state.items.length) {
    state.items = state.items.filter((it) => !shouldRemove(it, it && it.path));
  }
  if (state.currentPath && (removedPaths.has(state.currentPath) || !state.byPath.has(state.currentPath))) {
    player.stop();
    state.currentPath = null;
    state.playing = false;
    state.focusPath = null;
    state.anchorPath = null;
    setFxForItem(null);
    updateWavePanel();
    updateTransport();
    if (state.infoOpen) renderInfoPanel(null);
  }
}

/** 3.3.1 大库批量删除落盘后同步统计；若已彻底清空（0 条）则干净退出 megaMode 并重置空库状态 */
async function syncAfterMegaBulkDelete(remaining) {
  clearMegaPageCache();
  const rem = Number.isFinite(Number(remaining)) ? Number(remaining) : null;
  if (rem === 0) {
    state.megaMode = false;
    state.megaTotal = 0;
    state.megaStats = null;
    state.items = [];
    state.byPath.clear();
    state.selection.clear();
    pendingDirtyPaths.clear();
    pendingDirtyItems.clear();
    pendingDeletedPaths.clear();
    lastSavedItemJson.clear();
    emptyByUser = true;
    if (state.currentPath || state.playing) {
      player.stop();
      state.currentPath = null;
      state.playing = false;
      state.focusPath = null;
      state.anchorPath = null;
      setFxForItem(null);
      updateWavePanel();
      updateTransport();
      if (state.infoOpen) renderInfoPanel(null);
    }
  } else {
    if (rem !== null) state.megaTotal = rem;
    await refreshMegaStats({ force: true });
  }
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleStats();
  renderCleanupStats();
}

/** 3.3.1 检测大库是否存在已脱离当前分类树的残留分类音频（例如旧版清空后遗留的孤儿 category_id） */
function orphanCategorizedItemCount() {
  if (!state.megaMode || !state.megaStats) return 0;
  const cc = state.megaStats.catCounts || {};
  const pinnedIds = new Set(state.categories.filter((c) => c.pinned).map((c) => c.id));
  const validIds = new Set(state.categories.map((c) => c.id));
  let n = 0;
  for (const [cid, cnt] of Object.entries(cc)) {
    if (!cid || pinnedIds.has(cid)) continue;
    if (!validIds.has(cid)) n += Number(cnt) || 0;
  }
  return n;
}

/**
 * 清空所有分类：分类连同里面的音频一起删掉（和右键删分类一个语义，只是范围是全部分类）。
 * 内置「AI 音效库」「经过处理」永远保留；没归到任何分类的音频不受影响。整批可撤销（非大库模式）。
 */
function clearAllCategories(opts = {}) {
  const targets = state.categories.filter((c) => !c.pinned);
  const orphanCnt = orphanCategorizedItemCount();
  if (!targets.length && !orphanCnt) {
    if (!opts.quiet) toast('没有可清空的分类');
    return { count: 0, items: 0, undo: null };
  }
  const snaps = targets.map((c) => ({ cat: c, index: state.categories.indexOf(c) }));
  const hiddenPushed = [];
  for (const c of targets) {
    if (c.auto && !state.hiddenCategoryAutos.includes(c.auto)) {
      state.hiddenCategoryAutos.push(c.auto);
      hiddenPushed.push(c.auto);
    }
  }
  const idSet = new Set(targets.map((c) => c.id));
  if (state.megaMode) {
    const keepCatIds = state.categories.filter((c) => c.pinned).map((c) => c.id);
    const keepSet = new Set(keepCatIds);
    state.categories = state.categories.filter((c) => c.pinned);
    state.collapsedCats = [];
    state.filter = { type: 'all', value: null };
    if (state.sideSelection && state.sideSelection.type === 'category') state.sideSelection.ids.clear();
    evictMegaCachedItems((it) => !!(it && it.categoryId && !keepSet.has(it.categoryId)));
    clearMegaPageCache();
    renderSidebar();
    computeView();
    scheduleRender();
    sb.invoke('library:batch-op', { type: 'clearAllUserCategories', keepCatIds }).then(async (r) => {
      const affected = (r && r.ok) ? (Number(r.affected) || 0) : 0;
      const rem = (r && r.ok && Number.isFinite(Number(r.remaining))) ? Number(r.remaining) : null;
      await syncAfterMegaBulkDelete(rem);
      scheduleSave();
      if (!opts.quiet) {
        if (snaps.length) toast(`已清空 ${snaps.length} 个分类，连带移除 ${affected.toLocaleString()} 条音频`, { ms: 10000 });
        else toast(`已清理 ${affected.toLocaleString()} 条残留分类音频`, { ms: 10000 });
      }
    }).catch(() => {
      scheduleSave();
    });
    return { count: snaps.length, items: 0, undo: null };
  }

  const snap = detachItems(state.items.filter((it) => it.categoryId && idSet.has(it.categoryId)));
  const keepCatIds = state.categories.filter((c) => c.pinned).map((c) => c.id);
  state.categories = state.categories.filter((c) => c.pinned);
  state.collapsedCats = [];
  state.filter = { type: 'all', value: null };
  if (state.sideSelection && state.sideSelection.type === 'category') state.sideSelection.ids.clear();
  if (!state.items.length) emptyByUser = true;
  // 3.6.2 同步清理 SQLite 中任何历史/同步残留的孤儿分类条目，防止重新导入时误触发重复校验卡死
  let dbCleanedOrphans = 0;
  sb.invoke('library:batch-op', { type: 'clearAllUserCategories', keepCatIds }).then((r) => {
    if (r && r.ok) dbCleanedOrphans = Number(r.affected) || 0;
    scheduleSave();
  }).catch(() => {
    scheduleSave();
  });
  renderSidebar();
  computeView();
  scheduleRender();
  scheduleSave();
  renderCleanupStats();

  const undo = () => {
    reattachItems(snap);
    for (const s of snaps.slice().sort((a, b) => a.index - b.index)) {
      if (categoryById(s.cat.id)) continue;
      const at = Math.max(0, Math.min(s.index, state.categories.length));
      state.categories.splice(at, 0, s.cat);
    }
    for (const a of hiddenPushed) {
      const i = state.hiddenCategoryAutos.indexOf(a);
      if (i >= 0) state.hiddenCategoryAutos.splice(i, 1);
    }
    renderSidebar();
    computeView();
    scheduleRender();
    scheduleSave();
    renderCleanupStats();
    toast('已撤销');
  };
  if (!opts.quiet) {
    toast(`已清空 ${snaps.length} 个分类，连带删除 ${snap.length} 条音频`, {
      ms: 15000,
      action: { label: '撤销', run: undo }
    });
  }
  return { count: snaps.length, items: snap.length, undo };
}

/** 一键：先摘掉丢失的音频，再清因为摘掉而变空的分类，一次撤销全回来。 */
function cleanupMissingAndEmpty() {
  const missCount = state.megaMode ? missingCount() : state.items.filter((it) => it.missing).length;
  if (!missCount && !emptyCategoryIds().length) {
    toast('没有需要清理的内容');
    return { missing: 0, empty: 0 };
  }
  const missRes = missCount ? purgeMissingItems({ quiet: true }) : { count: 0, undo: null };
  // 摘完丢失条目会有分类变空，所以空分类要在这之后再算
  const emptyRes = purgeEmptyCategories({ quiet: true });
  renderSidebar();
  computeView();
  scheduleRender();
  scheduleSave();
  renderCleanupStats();

  const parts = [];
  if (missRes.count) parts.push(`${missRes.count} 条已丢失音频`);
  if (emptyRes.count) parts.push(`${emptyRes.count} 个空分类`);
  toast(`一键清理：${parts.length ? parts.join('、') : '没有变化'}`, {
    ms: 15000,
    action: {
      label: '撤销',
      run: () => {
        if (emptyRes.undo) emptyRes.undo();
        if (missRes.undo) missRes.undo();
        renderCleanupStats();
      }
    }
  });
  return { missing: missRes.count, empty: emptyRes.count };
}

/** 分类标题右边那个 🧹：点开就是清理菜单，数字直接写在菜单项里。 */
function openCleanupMenu(anchor) {
  const r = anchor.getBoundingClientRect();
  const miss = missingItemCount();
  const empty = emptyCategoryIds().length;
  const cats = state.categories.filter((c) => !c.pinned).length;
  const orphanCnt = orphanCategorizedItemCount();
  const acts = [
    {
      label: miss ? `重新检查丢失素材（${miss} 条，只查文件在不在）` : '重新检查丢失素材',
      muted: !miss,
      run: () => relinkMissing()
    },
    { label: `按新位置找回…（盘符/目录变了时用）`, muted: !miss, run: relinkFromFolder },
    { sep: true },
    {
      label: miss || empty ? `一键清理（${miss} 条丢失 + ${empty} 个空分类）` : '一键清理（当前很干净）',
      muted: !miss && !empty,
      run: cleanupMissingAndEmpty
    },
    { sep: true },
    { label: `清除已丢失音频（${miss}）`, muted: !miss, run: () => purgeMissingItems() },
    { label: `清除空分类（${empty}）`, muted: !empty, run: () => purgeEmptyCategories() },
    {
      label: cats
        ? `清空所有分类（${cats} 个，连同音频）`
        : (orphanCnt ? `清空残留分类音频（${orphanCnt.toLocaleString()} 条）` : `清空所有分类（0 个，连同音频）`),
      muted: !cats && !orphanCnt,
      danger: true,
      run: () => clearAllCategories()
    }
  ];
  showContextMenu(r.left, r.bottom + 4, null, acts);
}

// ---------------------------------------------------------------------------
// 找回丢失素材（移动硬盘没插 / 盘符变了 / 整个目录被改名）
// ---------------------------------------------------------------------------
// 场景：上次导入的素材在移动盘 E: 上，这次没插盘打开，全部标成「文件缺失」；
// 插上盘以后以前必须重启才能重新探测。这里做三件事：
//   1) 一键重新检查（只 stat，不读音频），插上盘后点一下就好；
//   2) 整库换位置（盘符变了：E:\声音 → F:\声音），按"同名 + 同大小"重新对上；
//   3) 后台每 30 秒悄悄检查一批，找回的自动恢复，不用重启也不用点。

let relinkBusy = false;

function missingItems() {
  return state.items.filter((it) => it.missing);
}

/** 改一条素材的路径，并把所有以路径为键的地方一起搬过去。 */
function relinkItemPath(it, newPath, { keepCache = false } = {}) {
  const old = it.path;
  if (!newPath || old === newPath) return false;
  if (state.byPath.has(newPath) && state.byPath.get(newPath) !== it) return false;
  state.byPath.delete(old);
  it.path = newPath;
  it.name = baseName(newPath);
  it.dir = dirName(newPath);
  it.playPath = newPath;
  it.missing = false;
  if (!keepCache) {
    it.peaks = null;
    it.peaksState = 'idle';
    it.fp = null;
    it.analysis = 'known';
  }
  rebuildHaystack(it);
  state.byPath.set(newPath, it);
  pendingDirtyPaths.add(newPath);
  if (state.selection.delete(old)) state.selection.add(newPath);
  if (state.focusPath === old) state.focusPath = newPath;
  if (state.currentPath === old) state.currentPath = newPath;
  deepCache.delete(old);
  clipCacheKeysDrop(old);
  return true;
}

// 修剪/效果器渲染出来的临时文件是按源路径命名的，旧路径的记录直接丢掉
function clipCacheKeysDrop(oldPath) {
  const prefix = oldPath + '|';
  for (const k of Array.from(fxDragCache.keys())) {
    if (k.startsWith(prefix)) fxDragCache.delete(k);
  }
}

async function getMissingItemsForRelink(scopeItems = null) {
  if (Array.isArray(scopeItems)) return scopeItems.filter((it) => it && it.missing);
  if (state.megaMode) {
    // 3.6.2 游标分页全量拉取缺失素材，彻底取消 10,000 条截断上限
    const all = [];
    let afterId = 0;
    const PAGE = 20000;
    for (let guard = 0; guard < 15; guard++) {
      const r = await sb.invoke('library:missing-items', PAGE, afterId).catch(() => null);
      if (!r || !r.ok || !Array.isArray(r.items) || !r.items.length) break;
      const hydrated = hydrateJsonRowsIntoCache(r.items).filter((it) => it && it.missing);
      for (const it of hydrated) all.push(it);
      if (!r.hasMore || !r.lastId || r.lastId <= afterId) break;
      afterId = r.lastId;
    }
    return all;
  }
  return missingItems();
}

/** 重新 stat 一遍丢失的素材；优先整盘极速恢复再全量游标分页扫剩余项（彻底取消 10,000 条上限）。 */
async function relinkMissing({ silent = false, limit = 0 } = {}) {
  if (relinkBusy) return 0;
  relinkBusy = true;
  try {
    // 1) 先跑整盘通断恢复：重插移动硬盘时 0.5 秒一次性恢复全部 10 万+ 条，避免逐条 stat 卡顿或只扫前 1 万条
    let driveRestored = 0;
    const drvRes = await syncDrivePresence({ silent: true });
    if (drvRes && drvRes.ok && Number(drvRes.markedFound) > 0) {
      driveRestored = Number(drvRes.markedFound) || 0;
    }

    let found = driveRestored;
    let checked = 0;

    if (state.megaMode) {
      if (missingItemCount() > 0 && (!state.offlineDrives || !state.offlineDrives.length)) {
        let afterId = 0;
        const PAGE = 10000;
        const CHUNK = 1000;
        while (true) {
          const page = await sb.invoke('library:missing-paths-page', afterId, PAGE).catch(() => null);
          if (!page || !page.ok || !Array.isArray(page.rows) || !page.rows.length) break;
          let sliceRows = page.rows;
          if (limit > 0 && checked + sliceRows.length > limit) {
            sliceRows = sliceRows.slice(0, Math.max(0, limit - checked));
          }
          const pageFoundPaths = [];
          for (let off = 0; off < sliceRows.length; off += CHUNK) {
            const sub = sliceRows.slice(off, off + CHUNK);
            const flags = await sb.invoke('fs:exists', sub.map((x) => x.path));
            for (let i = 0; i < sub.length; i++) {
              if (flags && flags[i]) {
                pageFoundPaths.push(sub[i].path);
                const cached = state.byPath.get(sub[i].path);
                if (cached) cached.missing = false;
                found++;
              }
            }
            checked += sub.length;
            if (off + CHUNK < sliceRows.length) await new Promise((r) => setTimeout(r, 4));
          }
          if (pageFoundPaths.length) {
            await sb.invoke('library:batch-op', { type: 'markFound', paths: pageFoundPaths }).catch(() => {});
          }
          if (!page.hasMore || (limit > 0 && checked >= limit)) break;
          afterId = page.lastId;
        }
        if (found > driveRestored) {
          clearMegaPageCache();
          await refreshMegaStats({ force: true });
        }
      }
    } else {
      const miss = missingItems();
      const todo = limit > 0 ? miss.slice(0, limit) : miss;
      checked = todo.length;
      const CHUNK = 1000;
      for (let off = 0; off < todo.length; off += CHUNK) {
        const slice = todo.slice(off, off + CHUNK);
        const flags = await sb.invoke('fs:exists', slice.map((it) => it.path));
        for (let i = 0; i < slice.length; i++) {
          if (flags && flags[i]) {
            slice[i].missing = false;
            found++;
          }
        }
        if (off + CHUNK < todo.length) await new Promise((r) => setTimeout(r, 4));
      }
    }

    if (found > 0) {
      computeView();
      renderSidebar();
      scheduleRender();
      scheduleSave();
      updateMissingBanner();
      if (!silent) {
        const left = missingItemCount();
        toast(`找回了 ${found.toLocaleString()} 条${left ? `，还剩 ${left.toLocaleString()} 条没找到` : '，全部齐了'}`);
      }
    } else if (!silent) {
      const left = missingItemCount();
      if (!left) toast('没有丢失的素材');
      else toast(`这 ${(checked || left).toLocaleString()} 条还是找不到文件（盘没插上？）`);
    }
    return found;
  } finally {
    relinkBusy = false;
  }
}

/**
 * 整库/单库换位置（2.8.0 升级）：支持一次多选多个文件夹合并扫描，优先按完整相对子路径精确映射，
 * 找不到再按同名+同大小兜底；同时迁移 SQLite 频谱索引、派生记录与收集篮路径。
 */
async function relinkFromFolder(scopeItems = null, scopeLabel = '') {
  const miss = await getMissingItemsForRelink(scopeItems);
  if (!miss.length) {
    toast(scopeLabel ? `「${scopeLabel}」里没有丢失的素材` : '没有丢失的素材');
    return;
  }
  const dirs = await sb.invoke('dialog:pick-folder');
  if (!dirs || !dirs.length) return;
  await relinkFromRoot(dirs, miss);
}

/** 真正的"换位置找回"：给定一个或多个新根目录，一次合并扫描并智能映射。 */
async function relinkFromRoot(rootOrRoots, scopeMissing = null) {
  const roots = (Array.isArray(rootOrRoots) ? rootOrRoots : [rootOrRoots]).filter((r) => typeof r === 'string' && r);
  if (!roots.length) return { matched: 0, total: 0 };
  const miss = await getMissingItemsForRelink(scopeMissing);
  if (!miss.length) {
    toast('没有丢失的素材');
    return { matched: 0, total: 0 };
  }
  const tree = await sb.invoke('library:scan-tree', roots);
  const scanned = [];
  const walk = (node) => {
    if (!node) return;
    for (const f of node.files || []) scanned.push(f);
    for (const c of node.children || []) walk(c);
  };
  for (const t of tree || []) walk(t);
  const label = roots.length > 1 ? `${baseName(roots[0])} 等 ${roots.length} 个目录` : baseName(roots[0]);
  if (!scanned.length) {
    toast('所选目录里没找到音频文件');
    return { matched: 0, total: miss.length };
  }

  const plan = planSmartRelink(miss, scanned, roots);
  const pairs = plan.pairs;
  if (!pairs.length) {
    toast(`在「${label}」里没对上任何一条（${miss.length} 条缺失）`);
    return { matched: 0, total: miss.length };
  }

  const lines = pairs.slice(0, 12).map((p) => `${p.it.name}\n  → ${p.to}`);
  if (pairs.length > 12) lines.push(`…… 还有 ${pairs.length - 12} 条`);
  const prefixHint = plan.byPrefixCount
    ? `其中 ${plan.byPrefixCount} 条按目录结构精确映射` + (plan.topOldPrefix ? `（原根 ${plan.topOldPrefix}）` : '') + '。'
    : '';

  showBatchDialog({
    title: `智能重定位找回（${pairs.length} / ${miss.length} 条）`,
    hint: `将「${label}」里的音频重新关联回清单，同时迁移频谱索引与收集篮路径；原文件不动。${prefixHint}`,
    lines,
    okText: '开始重定位',
    onOk: () => applyRelinkPairs(pairs, plan.nameOnlyCount)
  });
  return { matched: pairs.length, total: miss.length, byPrefix: plan.byPrefixCount, pending: true };
}

/** 把"找回"的配对真正落到清单、SQLite 频谱表、派生血缘与收集篮上。 */
function applyRelinkPairs(pairs, nameOnly = 0) {
  let n = 0;
  const movedPairs = [];
  for (const p of pairs) {
    const oldPath = p.it.path;
    if (relinkItemPath(p.it, p.to, { keepCache: p.via === 'prefix' })) {
      movedPairs.push({ oldPath, newPath: p.to });
      n++;
    }
  }
  if (movedPairs.length) {
    if (state.megaMode) {
      sb.invoke('library:batch-op', { type: 'relinkPaths', pairs: movedPairs })
        .then(() => { void refreshMegaStats(); computeView(); scheduleRender(); })
        .catch(() => {});
    }
    sb.invoke('db:relink-paths', movedPairs).catch(() => {});
    if (studioWorkflowCtl && typeof studioWorkflowCtl.relinkPaths === 'function') {
      studioWorkflowCtl.relinkPaths(movedPairs);
    }
    loadLineage().catch(() => {});
  }
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();
  renderRelinkStats();
  toast(`已智能重定位 ${n} 条${nameOnly ? `（其中 ${nameOnly} 条大小不同，建议抽查）` : ''}`);
  return n;
}

/** 单条素材：重新 stat 一次，在就恢复。 */
async function relinkOne(it) {
  if (!it) return;
  const flags = await sb.invoke('fs:exists', [it.path]);
  if (flags && flags[0]) {
    it.missing = false;
    computeView();
    renderSidebar();
    scheduleRender();
    scheduleSave();
    toast(`找到了：${it.name}`);
  } else {
    toast(`还是找不到：${it.path}`);
  }
}

// 3.6.2 毫秒级整盘通断巡检：大库与普通库均在启动/切回窗口/每 30 秒极速检测存储盘状态（不绑死具体盘符名，跨设备通用）
let driveSyncBusy = false;
let lastDriveSyncAt = 0;
function driveRootOfPath(p) {
  const s = String(p || '');
  const m = /^([A-Za-z]:\\)/.exec(s);
  if (m) return m[1].toUpperCase();
  const vm = /^(\/Volumes\/[^/]+\/)/.exec(s);
  return vm ? vm[1] : '';
}

function formatMissingPlayToast(it) {
  const drv = driveRootOfPath(it && it.path);
  const offSet = new Set((state.offlineDrives || []).map((d) => String(d.root || '').toUpperCase()));
  if (drv && offSet.has(drv.toUpperCase())) {
    return `未找到素材所在磁盘，暂不可播放（请重新扫描或重定位目录）：${it.name}`;
  }
  return `文件已不在原位置（请重新扫描或重定位目录）：${it.name}`;
}

async function syncDrivePresence({ silent = true } = {}) {
  if (driveSyncBusy || !libraryReady) return null;
  driveSyncBusy = true;
  lastDriveSyncAt = Date.now();
  try {
    const res = await sb.invoke('library:sync-drives').catch(() => null);
    if (!res || !res.ok) return null;
    const prevOffKey = (state.offlineDrives || []).map((d) => d.root).sort().join('|');
    state.offlineDrives = Array.isArray(res.offlineDrives) ? res.offlineDrives : [];
    const nextOffKey = state.offlineDrives.map((d) => d.root).sort().join('|');
    const changed = (Number(res.markedMissing) || 0) > 0 || (Number(res.markedFound) || 0) > 0;

    if (changed) {
      if (state.megaMode) {
        clearMegaPageCache();
        for (const it of state.byPath.values()) {
          if (!it || !it.path) continue;
          const drv = driveRootOfPath(it.path).toUpperCase();
          if ((res.offlineRoots || []).some((r) => String(r).toUpperCase() === drv)) it.missing = true;
          else if ((res.restoreRoots || []).some((r) => String(r).toUpperCase() === drv)) it.missing = false;
        }
        await refreshMegaStats({ force: true });
      } else {
        const offSet = new Set((res.offlineRoots || []).map((r) => String(r).toUpperCase()));
        const onSet = new Set((res.restoreRoots || []).map((r) => String(r).toUpperCase()));
        for (const it of state.items) {
          if (!it || !it.path) continue;
          const drv = driveRootOfPath(it.path).toUpperCase();
          if (offSet.has(drv) && !it.missing) {
            it.missing = true;
            lastSavedItemJson.set(it.path, itemSaveSig(it));
          } else if (onSet.has(drv) && it.missing) {
            it.missing = false;
            lastSavedItemJson.set(it.path, itemSaveSig(it));
          }
        }
      }
      computeView();
      renderSidebar();
      scheduleRender();
      scheduleStats();
    } else if (prevOffKey !== nextOffKey) {
      updateMissingBanner();
    } else {
      updateMissingBanner();
    }

    if (res.markedFound > 0) {
      toast(`已重新找到素材磁盘，自动恢复 ${res.markedFound.toLocaleString()} 条素材`, 4200);
    } else if (!silent) {
      if (state.offlineDrives.length) {
        toast(`未找到素材所在磁盘（共 ${res.totalMissing.toLocaleString()} 条素材暂不可用），请重新扫描或重定位目录`, 4200);
      } else if (res.totalMissing === 0) {
        toast('全部素材磁盘均在线正常');
      }
    }
    return res;
  } finally {
    driveSyncBusy = false;
  }
}

// 后台自动巡检：拔盘立即标缺失，插上盘以后不用点，切回窗口或 30 秒内自动恢复。
let relinkTimer = 0;
function startMissingWatch() {
  const tick = async () => {
    if (document.hidden) return;
    await syncDrivePresence({ silent: true });
    if (relinkBusy) return;
    if (!missingItemCount()) return;
    // 若还有同盘在线但单条缺失的文件，再做细粒度找回
    if (!state.offlineDrives || !state.offlineDrives.length) {
      await relinkMissing({ silent: true, limit: 0 });
    }
  };
  if (relinkTimer) clearInterval(relinkTimer);
  relinkTimer = setInterval(() => { void tick(); }, 30000);
  window.addEventListener('focus', () => {
    if (Date.now() - lastDriveSyncAt < 4000) return;
    void tick();
  });
  // 启动后短延迟（800ms）做一次无卡顿分片巡检，未找到磁盘立刻标缺失并显示顶部提示条
  setTimeout(() => { void tick(); }, 800);
}

// ---------------------------------------------------------------------------
// 批量工作流：UCS 改名 / 写回元数据 / 复制到工程目录 / 导出选片单
// ---------------------------------------------------------------------------
// UCS（Universal Category System）文件名约定：
//   分类_子类_描述_作者ID_来源ID[_补充].wav
// 这里只解析前 5 段，多余的并进描述。
function ucsPartsOf(it) {
  const base = String(it.name || '').replace(/\.[^.]+$/, '');
  const bits = base.split('_').map((s) => s.trim()).filter(Boolean);
  const parsed = parseUcs(it.name);
  if (parsed) {
    return {
      category: parsed.category,
      sub: parsed.sub,
      name: parsed.desc.replace(/_/g, ' '),
      creator: '',
      source: '',
      extra: '',
      conforming: true
    };
  }
  // 不是标准 UCS：把现有名字当描述，其余留空
  return {
    category: (it.meta && it.meta.container) === 'WAV' ? 'SFX' : 'SFX',
    sub: 'Misc',
    name: bits.join(' ') || base,
    creator: '',
    source: '',
    extra: '',
    conforming: false
  };
}

function ucsSafe(s) {
  return String(s || '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_.]+|[-_.]+$/g, '');
}

function makeUcsName(it) {
  const p = ucsPartsOf(it);
  const bits = [
    ucsSafe(p.category) || 'SFX',
    ucsSafe(p.sub) || 'Misc',
    ucsSafe(p.name) || 'Untitled'
  ];
  if (it.ucsCreator) bits.push(ucsSafe(it.ucsCreator));
  if (it.ucsSource) bits.push(ucsSafe(it.ucsSource));
  const ext = (it.name.match(/\.[^.]+$/) || ['.wav'])[0].toLowerCase();
  return bits.join('_') + ext;
}

function batchTargets(item) {
  const t = menuTargets(item).filter((it) => it && !it.missing);
  return t.length ? t : [];
}

function showBatchMenu(x, y, item) {
  const targets = batchTargets(item);
  const n = targets.length;
  if (!n) {
    toast('这些素材的文件不在（先找回或清除）');
    return;
  }
  showContextMenu(x, y, null, [
    { label: `复制到工程文件夹…（${n} 条）`, run: () => batchCopyToProject(targets) },
    { label: `按 UCS 规则改名…（${n} 条）`, run: () => batchRenameUcs(targets) },
    { label: `把 UCS / 标签写回 WAV…（${n} 条）`, run: () => batchWriteInfo(targets) },
    { sep: true },
    { label: `导出选片单…（${n} 条）`, run: () => exportPickList(targets) }
  ]);
}

async function batchCopyToProject(targets) {
  const dirs = await sb.invoke('dialog:pick-folder');
  if (!dirs || !dirs.length) return;
  const dest = dirs[0];
  const lines = targets.slice(0, 8).map((it) => `${it.name}  →  ${baseName(dest)}\\`);
  if (targets.length > 8) lines.push(`…… 还有 ${targets.length - 8} 条`);
  showBatchDialog({
    title: `复制到「${baseName(dest)}」`,
    hint: '原文件不移动、不改名；目标里已有同名文件会自动加 (2)(3)。',
    lines,
    okText: '开始复制',
    onOk: () => doCopyTo(targets, dest)
  });
}

/** 复制本身（不弹目录选择，便于自动化）。 */
async function doCopyTo(targets, dest) {
  const r = await sb.invoke('files:copy', { paths: targets.map((it) => it.path), dest });
  if (!r || !r.ok) {
    toast(`复制失败：${(r && r.reason) || '未知原因'}`);
    return { ok: false, copied: 0 };
  }
  toast(`已复制 ${r.copied} 条到「${baseName(dest)}」${r.failed ? `，${r.failed} 条失败` : ''}`);
  return r;
}

/** 只算改名计划，不动文件。 */
function planUcsRenames(targets) {
  const plan = [];
  for (const it of targets) {
    const to = makeUcsName(it);
    if (to === it.name) continue;
    const dir = dirName(it.path);
    plan.push({ it, from: it.path, to: dir.replace(/[\\/]+$/, '') + '\\' + to, name: to });
  }
  return plan;
}

async function batchRenameUcs(targets) {
  const plan = planUcsRenames(targets);
  if (!plan.length) {
    toast('这些素材已经是 UCS 命名了');
    return;
  }
  const lines = plan.slice(0, 15).map((p) => `${p.it.name}\n  → ${p.name}`);
  if (plan.length > 15) lines.push(`…… 还有 ${plan.length - 15} 条`);
  showBatchDialog({
    title: `按 UCS 改名（${plan.length} 条）`,
    hint: '规则：分类_子类_描述[_作者_来源].wav。目标文件已存在时会整批取消，不会覆盖。',
    lines,
    okText: '改名',
    onOk: () => applyUcsRenames(plan)
  });
}

/** 真正改名 + 更新清单路径（对话框确认后，或自动化直接调）。 */
async function applyUcsRenames(plan) {
  const r = await sb.invoke('files:rename', {
    items: plan.map((p) => ({ from: p.from, to: p.to }))
  });
  if (!r || !r.ok) {
    toast(r && r.reason === 'exists' ? '有同名文件，已取消（没有改动任何文件）' : `改名失败：${(r && r.reason) || ''}`);
    return { ok: false, renamed: 0 };
  }
  let n = 0;
  for (const p of plan) if (relinkItemPath(p.it, p.to)) n++;
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();
  toast(`已改名 ${n} 条`);
  return { ok: true, renamed: n };
}

// WAV 的 LIST-INFO 只安全放 Latin-1；中文会被跳过并统计，不硬塞乱码。
function latin1Ok(s) {
  return /^[\x00-\xFF]*$/.test(s);
}

async function batchWriteInfo(targets) {
  const wavs = targets.filter((it) => /\.wav$/i.test(it.path));
  if (!wavs.length) {
    toast('写回元数据目前只支持 WAV');
    return;
  }
  const skipped = targets.length - wavs.length;
  const lines = wavs.slice(0, 10).map((it) => {
    const p = ucsPartsOf(it);
    return `${it.name}\n  分类=${p.category}/${p.sub} 描述=${p.name}`;
  });
  if (wavs.length > 10) lines.push(`…… 还有 ${wavs.length - 10} 条`);
  showBatchDialog({
    title: `写回元数据（${wavs.length} 个 WAV）`,
    hint: '把分类、描述、标签写进 WAV 的 RIFF LIST-INFO 块（其他软件如 Soundminer / Basehead 能读到）。含中文的字段会跳过。原始音频数据不动。',
    lines,
    okText: '写入',
    onOk: async () => {
      let ok = 0;
      let skippedField = 0;
      let fail = 0;
      for (const it of wavs) {
        const p = ucsPartsOf(it);
        const tags = (it.meta && it.meta.tags) || {};
        const fields = {};
        const put = (key, val) => {
          const s = String(val == null ? '' : val).trim();
          if (!s) return;
          if (!latin1Ok(s)) {
            skippedField++;
            return;
          }
          fields[key] = s;
        };
        put('title', baseName(it.name));
        put('genre', `${p.category}/${p.sub}`);
        put('comment', p.name);
        put('keywords', [p.category, p.sub, ...(it.meta && it.meta.tags ? Object.values(it.meta.tags).slice(0, 3) : [])].join(',').slice(0, 200));
        put('software', 'SoundBin');
        put('artist', tags.artist || tags.IART || '');
        const r = await sb.invoke('audio:write-info', { path: it.path, fields });
        if (r && r.ok) ok++;
        else fail++;
      }
      toast(`已写入 ${ok} 个文件${fail ? `，${fail} 个失败` : ''}${skippedField ? `，跳过 ${skippedField} 个含中文的字段` : ''}${skipped ? `；${skipped} 个非 WAV 未处理` : ''}`);
      // 重新读一次标签，让信息面板显示新值
      const cur = state.byPath.get(state.currentPath);
      if (cur) ensureTags(cur).then(() => {
        if (state.currentPath === cur.path) renderInfoPanel(cur);
      });
    }
  });
}

function buildPickListCsv(targets) {
  const rows = [
    ['序号', '文件名', '时长', '时长(s)', '格式', '采样率', '位深', '声道', 'LUFS-I', '峰值(dBFS)', '分类', '资料库', '路径']
  ];
  for (let i = 0; i < targets.length; i++) {
    const it = targets[i];
    const m = it.meta || {};
    const d = deepCache.get(it.path);
    rows.push([
      String(i + 1),
      it.name,
      fmtTC(m.duration || 0),
      (m.duration || 0).toFixed(3),
      m.container || '',
      m.sampleRate || '',
      m.bitDepth || '',
      m.channels || '',
      d && d.loudness && isFinite(d.loudness.integrated) ? d.loudness.integrated.toFixed(1) : '',
      d && d.loudness && isFinite(d.loudness.peakDb) ? d.loudness.peakDb.toFixed(1) : '',
      it.categoryId ? categoryName(it.categoryId) : '',
      (it.collections || []).map((id) => collectionName(id)).filter(Boolean).join('/'),
      it.path
    ]);
  }
  const esc = (s) => `"${String(s).replace(/"/g, '""')}"`;
  return rows.map((r) => r.map(esc).join(',')).join('\r\n');
}

async function exportPickList(targets) {
  const csv = buildPickListCsv(targets);
  const r = await sb.invoke('dialog:save-text', {
    content: csv,
    defaultName: `选片单_${new Date().toISOString().slice(0, 10)}.csv`,
    filters: [{ name: 'CSV', extensions: ['csv'] }]
  });
  if (r && r.ok) toast(`已导出 ${targets.length} 条到 ${baseName(r.path)}`);
}

// ---------------------------------------------------------------------------
// 响度 / 峰值 / 频谱图（本地计算，结果按路径缓存）
// ---------------------------------------------------------------------------
const deepCache = new Map();
const deepInflight = new Map();

function ensureDeep(it) {
  if (!it || it.missing) return Promise.resolve(null);
  const key = it.path;
  if (deepCache.has(key)) return Promise.resolve(deepCache.get(key));
  if (deepInflight.has(key)) return deepInflight.get(key);
  const job = sb.invoke('audio:deep', it.path)
    .then((r) => {
      if (r && r.ok) deepCache.set(key, r);
      return r && r.ok ? r : null;
    })
    .catch(() => null)
    .finally(() => deepInflight.delete(key));
  deepInflight.set(key, job);
  return job;
}

function drawSpectrum(canvas, spec) {
  if (!canvas || !spec || !spec.data) return;
  const { cols, rows } = spec;
  const data = spec.data;
  const cssW = canvas.clientWidth || 320;
  const cssH = canvas.clientHeight || 96;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(cssW * dpr);
  canvas.height = Math.round(cssH * dpr);
  const ctx = canvas.getContext('2d');
  const img = ctx.createImageData(cols, rows);
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) {
      const v = data[x * rows + y] || 0;          // row 0 = 低频
      const o = ((rows - 1 - y) * cols + x) * 4;   // 画的时候翻过来
      const t = v / 255;
      img.data[o] = Math.round(20 + 235 * Math.min(1, t * 1.6));
      img.data[o + 1] = Math.round(40 + 200 * Math.max(0, t - 0.15) * 1.4);
      img.data[o + 2] = Math.round(90 + 165 * Math.max(0, t - 0.55) * 2.2);
      img.data[o + 3] = 255;
    }
  }
  const off = document.createElement('canvas');
  off.width = cols;
  off.height = rows;
  off.getContext('2d').putImageData(img, 0, 0);
  ctx.imageSmoothingEnabled = true;
  ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
}

// Clips waiting to land in a category whose name is still being typed.
let pendingCategorySeed = null;

// ---------------------------------------------------------------------------
// 批量确认对话框（改名/复制/写回/找回都先给一份清单再执行）
// ---------------------------------------------------------------------------
let batchDialogEl = null;
let batchOkRun = null;

function ensureBatchDialog() {
  if (batchDialogEl) return batchDialogEl;
  const mask = document.createElement('div');
  mask.className = 'batch-mask hidden';
  mask.id = 'batchMask';
  mask.innerHTML = [
    '<div class="batch-dialog" role="dialog" aria-modal="true">',
    '  <div class="batch-head">',
    '    <h3 id="batchTitle">批量操作</h3>',
    '    <button class="icon-btn" id="batchClose" title="关闭">✕</button>',
    '  </div>',
    '  <div class="batch-body">',
    '    <p class="batch-hint" id="batchHint"></p>',
    '    <pre class="batch-list" id="batchList"></pre>',
    '  </div>',
    '  <div class="batch-foot">',
    '    <button class="btn ghost" id="batchCancel">取消</button>',
    '    <button class="btn" id="batchOk">执行</button>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(mask);
  mask.addEventListener('mousedown', (e) => {
    if (e.target === mask) closeBatchDialog();
  });
  mask.querySelector('#batchClose').addEventListener('click', closeBatchDialog);
  mask.querySelector('#batchCancel').addEventListener('click', closeBatchDialog);
  mask.querySelector('#batchOk').addEventListener('click', async () => {
    const run = batchOkRun;
    closeBatchDialog();
    if (run) await run();
  });
  batchDialogEl = mask;
  return mask;
}

function showBatchDialog({ title, hint, lines = [], okText = '执行', onOk }) {
  const mask = ensureBatchDialog();
  mask.querySelector('#batchTitle').textContent = title || '批量操作';
  mask.querySelector('#batchHint').textContent = hint || '';
  mask.querySelector('#batchList').textContent = (lines || []).join('\n');
  mask.querySelector('#batchOk').textContent = okText;
  batchOkRun = onOk || null;
  mask.classList.remove('hidden');
}

function closeBatchDialog() {
  batchOkRun = null;
  if (batchDialogEl) batchDialogEl.classList.add('hidden');
}
// 新建子分类时的父级（输入框重绘会丢参数，所以记在模块级）
let pendingCategoryParent = null;

function categoryRow(id, name, n, color, opts = {}) {
  const depth = opts.depth || 0;
  const hasKids = !!opts.hasKids;
  const btn = document.createElement('button');
  btn.className = 'side-item category';
  btn.dataset.filter = 'category';
  btn.dataset.value = id;
  btn.dataset.depth = String(depth);
  if (depth) btn.style.paddingLeft = (8 + depth * 13) + 'px';
  const sel = state.sideSelection;
  if (id !== UNCAT_SENTINEL && sel.type === 'category' && sel.ids.has(id)) btn.classList.add('multi');
  else if (state.filter.type === 'category' && state.filter.value === id) btn.classList.add('active');

  // 倒三角：有子分类才画，点它展开 / 收起，不触发筛选
  const caret = document.createElement('span');
  caret.className = 'side-caret' + (hasKids ? '' : ' leaf');
  caret.dataset.caret = '1';
  caret.textContent = hasKids ? (opts.collapsed ? '▸' : '▾') : '';
  if (hasKids) caret.title = opts.collapsed ? '展开子分类' : '收起子分类';

  const dot = document.createElement('span');
  dot.className = 'dot';
  dot.style.background = color;
  const label = document.createElement('span');
  label.className = 'side-label';
  const isBuiltinCat = id === UNCAT_SENTINEL || id === AI_ROOT_ID || id === PROCESSED_ID;
  if (!isBuiltinCat) {
    label.setAttribute('data-i18n-skip', '1');
    btn.draggable = true;
  }
  const sq = opts.searchQuery || '';
  if (sq) {
    const loName = String(name).toLowerCase();
    const pos = loName.indexOf(sq);
    if (pos >= 0) {
      label.innerHTML = `${escapeHtml(name.slice(0, pos))}<mark class="cat-hit-mark">${escapeHtml(name.slice(pos, pos + sq.length))}</mark>${escapeHtml(name.slice(pos + sq.length))}`;
    } else {
      label.textContent = name;
    }
  } else {
    label.textContent = name;
  }
  label.title = name;
  const cnt = document.createElement('span');
  cnt.className = 'side-count';
  cnt.textContent = String(n);
  if (typeof isCategoryWatched === 'function' && isCategoryWatched(id)) {
    const wDot = document.createElement('span');
    wDot.className = 'cat-watch-dot';
    wDot.title = tr('已开启文件夹实时监控新增音频');
    btn.append(caret, dot, label, wDot, cnt);
  } else {
    btn.append(caret, dot, label, cnt);
  }
  return btn;
}

let catSortMode = (() => { try { return localStorage.getItem('sbCatSortV1') || 'custom'; } catch { return 'custom'; } })();
let catSearchQuery = '';

function sortCatSiblings(list, totalMap, idxMap) {
  const orderMap = idxMap || new Map(state.categories.map((c, i) => [c.id, i]));
  return list.slice().sort((a, b) => {
    const pinDiff = (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0);
    if (pinDiff) return pinDiff;
    if (catSortMode === 'name') return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN');
    if (catSortMode === 'count') {
      const d = (totalMap.get(b.id) || 0) - (totalMap.get(a.id) || 0);
      if (d) return d;
    }
    const oa = Number.isFinite(a.order) ? a.order : (orderMap.get(a.id) ?? 0) * 10;
    const ob = Number.isFinite(b.order) ? b.order : (orderMap.get(b.id) ?? 0) * 10;
    return oa - ob;
  });
}

function isCatDescendant(ancestorId, candidateId) {
  if (!ancestorId || !candidateId) return false;
  let cur = categoryById(candidateId);
  const seen = new Set();
  while (cur && cur.parentId && !seen.has(cur.id)) {
    seen.add(cur.id);
    if (cur.parentId === ancestorId) return true;
    cur = categoryById(cur.parentId);
  }
  return false;
}

function renderCategories() {
  const host = dom.categoryList;
  if (!host) return;
  const editing = host.querySelector('.side-input');

  const frag = document.createDocumentFragment();
  const ix = categoryTreeIndex();
  const idxMap = new Map();
  for (let i = 0; i < state.categories.length; i++) idxMap.set(state.categories[i].id, i);
  const q = catSearchQuery.trim().toLowerCase();

  // 搜索过滤：命中任意子分类时自动保留并展开其全部祖先路径
  let visibleSet = null;
  if (q) {
    visibleSet = new Set();
    for (const c of state.categories) {
      if (String(c.name || '').toLowerCase().includes(q)) {
        visibleSet.add(c.id);
        let p = c.parentId ? categoryById(c.parentId) : null;
        const guard = new Set();
        while (p && !guard.has(p.id)) {
          guard.add(p.id);
          visibleSet.add(p.id);
          p = p.parentId ? categoryById(p.parentId) : null;
        }
      }
    }
  }

  const roots = sortCatSiblings(ix.roots, ix.total, idxMap);

  const walk = (cat, depth) => {
    if (visibleSet && !visibleSet.has(cat.id)) return;
    const rawKids = ix.kidsOf.get(cat.id) || [];
    const kids = sortCatSiblings(visibleSet ? rawKids.filter((k) => visibleSet.has(k.id)) : rawKids, ix.total, idxMap);
    const collapsed = !q && kids.length > 0 && isCatCollapsed(cat.id);
    frag.appendChild(categoryRow(cat.id, cat.name, ix.total.get(cat.id) || 0, colorForCategory(cat.name), {
      depth,
      hasKids: kids.length > 0,
      collapsed,
      searchQuery: q
    }));
    if (collapsed) return;
    for (const k of kids) walk(k, depth + 1);
  };
  for (const r of roots) walk(r, 0);

  const uncatN = ix.uncat;
  if (uncatN && (!q || UNCATEGORIZED.toLowerCase().includes(q))) {
    frag.appendChild(categoryRow(UNCAT_SENTINEL, UNCATEGORIZED, uncatN, '#4a5566', { searchQuery: q }));
  }

  if (q && !frag.childElementCount) {
    const hint = document.createElement('div');
    hint.className = 'side-empty';
    hint.textContent = `未找到包含「${catSearchQuery.trim()}」的分类`;
    frag.appendChild(hint);
  } else if (!state.categories.some((c) => !c.pinned) && !uncatN && !state.items.length && !editing) {
    const hint = document.createElement('div');
    hint.className = 'side-empty';
    hint.textContent = '右键此处或点 ＋ 新建分类';
    frag.appendChild(hint);
  }

  host.replaceChildren(frag);
  if (editing) beginCategoryInput(editing.dataset.mode, editing.dataset.colId, editing.value, editing.dataset.parentId);
}

/** 3.2.0 左侧分类搜索、排序切换、以及防误触三区拖拽（上35%插前 / 中30%+250ms移入 / 下35%插后） */
function setupCategorySearchAndDrag() {
  const inp = $('catSearchInput');
  const clr = $('catSearchClear');
  const sortBtn = $('btnCatSort');
  const sortLabels = { custom: '自定义拖动', name: '按名称 A-Z', count: '按数量降序' };
  const syncSortBtn = () => {
    if (!sortBtn) return;
    sortBtn.title = `当前分类排序：${sortLabels[catSortMode] || '自定义拖动'}（点击切换）`;
    sortBtn.classList.toggle('on', catSortMode !== 'custom');
  };
  syncSortBtn();
  if (sortBtn && !sortBtn._catSortBound) {
    sortBtn._catSortBound = true;
    sortBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const order = ['custom', 'name', 'count'];
      catSortMode = order[(order.indexOf(catSortMode) + 1) % order.length];
      try { localStorage.setItem('sbCatSortV1', catSortMode); } catch { /* ignore */ }
      syncSortBtn();
      renderCategories();
      toast(`分类排序：${sortLabels[catSortMode]}`);
    });
  }
  let searchTimer = 0;
  if (inp && !inp._catSearchBound) {
    inp._catSearchBound = true;
    inp.addEventListener('input', () => {
      catSearchQuery = inp.value || '';
      if (clr) clr.classList.toggle('hidden', !catSearchQuery);
      if (searchTimer) clearTimeout(searchTimer);
      searchTimer = setTimeout(() => { searchTimer = 0; renderCategories(); }, 70);
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && inp.value) {
        inp.value = '';
        catSearchQuery = '';
        if (clr) clr.classList.add('hidden');
        renderCategories();
      }
    });
  }
  if (clr && !clr._catClearBound) {
    clr._catClearBound = true;
    clr.addEventListener('click', () => {
      if (inp) { inp.value = ''; inp.focus(); }
      catSearchQuery = '';
      clr.classList.add('hidden');
      renderCategories();
    });
  }

  const host = dom.categoryList;
  if (!host || host._catDragBound) return;
  host._catDragBound = true;

  const rootZone = $('catRootDropZone');
  const catTitleEl = $('catTitle');
  const catSecEl = $('sideSecCat');

  let draggingCatId = null;
  let activeRow = null;
  let activeMode = null; // 'before' | 'after' | 'into' | 'root'
  let intoTimer = 0;
  let pendingIntoRow = null;
  let autoScrollRaf = 0;
  let autoScrollVel = 0;

  const stopAutoScroll = () => {
    autoScrollVel = 0;
    if (autoScrollRaf) { cancelAnimationFrame(autoScrollRaf); autoScrollRaf = 0; }
  };

  const pumpAutoScroll = () => {
    if (!draggingCatId || !autoScrollVel) { autoScrollRaf = 0; return; }
    host.scrollTop += autoScrollVel;
    autoScrollRaf = requestAnimationFrame(pumpAutoScroll);
  };

  const updateAutoScroll = (clientY) => {
    const r = host.getBoundingClientRect();
    const edge = 36;
    if (clientY >= r.top && clientY < r.top + edge) {
      autoScrollVel = -Math.max(3, Math.round(((r.top + edge - clientY) / edge) * 12));
      if (!autoScrollRaf) autoScrollRaf = requestAnimationFrame(pumpAutoScroll);
    } else if (clientY <= r.bottom && clientY > r.bottom - edge) {
      autoScrollVel = Math.max(3, Math.round(((clientY - (r.bottom - edge)) / edge) * 12));
      if (!autoScrollRaf) autoScrollRaf = requestAnimationFrame(pumpAutoScroll);
    } else {
      stopAutoScroll();
    }
  };

  const clearRootHighlights = () => {
    if (rootZone) rootZone.classList.remove('active');
    if (catTitleEl) catTitleEl.classList.remove('cat-drop-root');
    host.classList.remove('cat-drop-root');
  };

  const clearDropVisual = () => {
    if (intoTimer) { clearTimeout(intoTimer); intoTimer = 0; }
    pendingIntoRow = null;
    if (activeRow) {
      activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
      activeRow = null;
    }
    clearRootHighlights();
    activeMode = null;
  };

  const hideRootZone = () => {
    if (rootZone) {
      rootZone.classList.add('hidden');
      rootZone.classList.remove('active');
    }
  };

  const commitReparentToRoot = (dragId, { atStart = false } = {}) => {
    const dragCat = categoryById(dragId);
    if (!dragCat || dragCat.pinned) return;
    const oldParent = catParentId(dragCat);
    dragCat.parentId = null;
    const ix = categoryTreeIndex();
    const roots = sortCatSiblings(
      state.categories.filter((c) => c.id !== dragId && !catParentId(c)),
      ix.total
    );
    const firstNonPinned = roots.findIndex((c) => !c.pinned);
    const insertAt = atStart ? (firstNonPinned < 0 ? roots.length : firstNonPinned) : roots.length;
    roots.splice(insertAt, 0, dragCat);
    roots.forEach((c, i) => { c.order = (i + 1) * 10; });
    if (catSortMode !== 'custom') {
      catSortMode = 'custom';
      try { localStorage.setItem('sbCatSortV1', 'custom'); } catch { /* ignore */ }
      syncSortBtn();
    }
    if (oldParent) toast(`已将「${dragCat.name}」移出为顶级分类`);
    else toast(`已调整「${dragCat.name}」排序`);
    scheduleSave();
    renderCategories();
  };

  window.__sbPromoteCatToRoot = (id) => commitReparentToRoot(id, { atStart: false });

  host.addEventListener('dragstart', (e) => {
    const row = e.target.closest ? e.target.closest('.side-item.category[data-value]') : null;
    if (!row) return;
    const id = row.dataset.value;
    if (!id || id === UNCAT_SENTINEL || id === AI_ROOT_ID || id === PROCESSED_ID) return;
    draggingCatId = id;
    const dragCat = categoryById(id);
    const isNested = !!(dragCat && catParentId(dragCat));
    try {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('application/x-sb-cat-id', id);
      // Chromium 原生拖拽某些元素（尤其是 <button>）必须写入 text/plain 才稳定开启拖拽会话
      e.dataTransfer.setData('text/plain', id);
    } catch { /* ignore */ }
    // 3.6.2 关键修复：绝不在 dragstart 同步触发布局/样式变更！
    // 之前同步把 rootZone 去掉 hidden 把列表往下顶了 32px，Chromium 会立刻中止子分类的原生拖拽。
    // 现在 rootZone 绝对定位覆在搜索框上（零布局位移），并且延后到下一帧显示。
    requestAnimationFrame(() => {
      if (draggingCatId !== id) return;
      row.classList.add('dragging');
      if (rootZone && isNested) {
        rootZone.textContent = tr('↑ 拖到此处成为独立顶级分类');
        rootZone.classList.remove('hidden');
      }
    });
  });

  host.addEventListener('dragend', () => {
    draggingCatId = null;
    stopAutoScroll();
    clearDropVisual();
    hideRootZone();
    for (const r of host.querySelectorAll('.side-item.dragging')) r.classList.remove('dragging');
  });

  // 3.6.2 支持把子分类拖到「独立顶级分类区」或「分类标题栏」直接脱离父文件夹成为顶级分类
  const bindRootDropTarget = (el, atStart) => {
    if (!el || el._catRootDropBound) return;
    el._catRootDropBound = true;
    el.addEventListener('dragover', (e) => {
      if (!draggingCatId) return;
      const dragCat = categoryById(draggingCatId);
      if (!dragCat || dragCat.pinned) return;
      e.preventDefault();
      e.stopPropagation();
      try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
      stopAutoScroll();
      if (activeRow) {
        activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
        activeRow = null;
      }
      if (intoTimer) { clearTimeout(intoTimer); intoTimer = 0; pendingIntoRow = null; }
      clearRootHighlights();
      activeMode = 'root';
      if (el === rootZone) el.classList.add('active');
      else el.classList.add('cat-drop-root');
    });
    el.addEventListener('dragleave', (e) => {
      if (!draggingCatId) return;
      if (!el.contains(e.relatedTarget)) {
        el.classList.remove('active', 'cat-drop-root');
        if (activeMode === 'root') activeMode = null;
      }
    });
    el.addEventListener('drop', (e) => {
      if (!draggingCatId) return;
      e.preventDefault();
      e.stopPropagation();
      const dragId = draggingCatId;
      draggingCatId = null;
      stopAutoScroll();
      clearDropVisual();
      hideRootZone();
      commitReparentToRoot(dragId, { atStart });
    });
  };
  bindRootDropTarget(rootZone, true);
  bindRootDropTarget(catTitleEl, true);

  host.addEventListener('dragover', (e) => {
    if (!draggingCatId) return;
    updateAutoScroll(e.clientY);
    const row = e.target.closest ? e.target.closest('.side-item.category[data-value]') : null;
    if (!row) {
      // 3.6.2 拖到分类列表下方空白处：直接成为顶级分类并排在末尾
      const dragCat = categoryById(draggingCatId);
      if (!dragCat || dragCat.pinned) { clearDropVisual(); return; }
      e.preventDefault();
      e.stopPropagation();
      try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
      if (activeRow) {
        activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
        activeRow = null;
      }
      if (intoTimer) { clearTimeout(intoTimer); intoTimer = 0; pendingIntoRow = null; }
      clearRootHighlights();
      activeMode = 'root';
      host.classList.add('cat-drop-root');
      return;
    }
    const targetId = row.dataset.value;
    if (!targetId || targetId === draggingCatId || targetId === UNCAT_SENTINEL || isCatDescendant(draggingCatId, targetId)) {
      clearDropVisual();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    try { e.dataTransfer.dropEffect = 'move'; } catch { /* ignore */ }
    clearRootHighlights();

    const targetCat = categoryById(targetId);
    const canNestInto = !!(targetCat && !targetCat.pinned && targetId !== AI_ROOT_ID && targetId !== PROCESSED_ID);
    const rect = row.getBoundingClientRect();
    const ratio = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    if (ratio < 0.28 || (!canNestInto && ratio < 0.5)) {
      if (intoTimer) { clearTimeout(intoTimer); intoTimer = 0; pendingIntoRow = null; }
      if (activeRow && activeRow !== row) activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
      activeRow = row;
      activeMode = 'before';
      row.classList.remove('cat-drop-after', 'cat-drop-into');
      row.classList.add('cat-drop-before');
    } else if (ratio > 0.72 || !canNestInto) {
      if (intoTimer) { clearTimeout(intoTimer); intoTimer = 0; pendingIntoRow = null; }
      if (activeRow && activeRow !== row) activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
      activeRow = row;
      activeMode = 'after';
      row.classList.remove('cat-drop-before', 'cat-drop-into');
      row.classList.add('cat-drop-after');
    } else {
      // 中间 44% 区域：120ms 轻防抖切为「移入成为子分类」（松手时若指针已在中间带也按移入生效）
      if (activeRow === row && activeMode === 'into') return;
      if (pendingIntoRow !== row) {
        if (intoTimer) clearTimeout(intoTimer);
        pendingIntoRow = row;
        intoTimer = setTimeout(() => {
          intoTimer = 0;
          if (!draggingCatId || pendingIntoRow !== row) return;
          if (activeRow && activeRow !== row) activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
          activeRow = row;
          activeMode = 'into';
          row.classList.remove('cat-drop-before', 'cat-drop-after');
          row.classList.add('cat-drop-into');
        }, 120);
      }
    }
  });

  host.addEventListener('dragleave', (e) => {
    if (!draggingCatId) return;
    if (!host.contains(e.relatedTarget)) {
      stopAutoScroll();
      if (catSecEl && catSecEl.contains(e.relatedTarget)) {
        if (activeRow) {
          activeRow.classList.remove('cat-drop-before', 'cat-drop-after', 'cat-drop-into');
          activeRow = null;
        }
        host.classList.remove('cat-drop-root');
      } else {
        clearDropVisual();
      }
    }
  });

  host.addEventListener('drop', (e) => {
    if (!draggingCatId) return;
    e.preventDefault();
    e.stopPropagation();
    const dragId = draggingCatId;
    const hitRow = e.target.closest ? e.target.closest('.side-item.category[data-value]') : null;
    const row = hitRow || activeRow;
    let mode = activeMode;
    // 若用户直接拖到某行中间 44% 迅速松手（不足 120ms），仍按预期移入该分类
    if (hitRow && pendingIntoRow === hitRow && mode !== 'into') {
      const r = hitRow.getBoundingClientRect();
      const ratio = r.height > 0 ? (e.clientY - r.top) / r.height : 0.5;
      if (ratio >= 0.28 && ratio <= 0.72) mode = 'into';
    }
    stopAutoScroll();
    clearDropVisual();
    hideRootZone();
    draggingCatId = null;

    if (!hitRow && mode === 'root') {
      commitReparentToRoot(dragId, { atStart: false });
      return;
    }
    if (!row) return;
    const targetId = row.dataset.value;
    if (!targetId || targetId === dragId || targetId === UNCAT_SENTINEL || isCatDescendant(dragId, targetId)) return;
    const dragCat = categoryById(dragId);
    const targetCat = categoryById(targetId);
    if (!dragCat || !targetCat) return;
    const oldParent = catParentId(dragCat);

    if (mode === 'into' && !targetCat.pinned && targetId !== AI_ROOT_ID && targetId !== PROCESSED_ID) {
      dragCat.parentId = targetCat.id;
      const sibs = state.categories.filter((c) => c.id !== dragId && (c.parentId || null) === targetCat.id);
      dragCat.order = (sibs.length + 1) * 10;
      // 展开目标父分类让用户立刻看到落位结果
      state.collapsedCats = (state.collapsedCats || []).filter((id) => id !== targetCat.id);
      toast(`已将「${dragCat.name}」移入「${targetCat.name}」下`);
    } else {
      const dropMode = mode === 'before' ? 'before' : 'after';
      const newParent = catParentId(targetCat);
      dragCat.parentId = newParent;
      const ix = categoryTreeIndex();
      const sibs = sortCatSiblings(
        state.categories.filter((c) => c.id !== dragId && catParentId(c) === newParent),
        ix.total
      );
      const tIdx = sibs.findIndex((c) => c.id === targetId);
      const insertAt = tIdx < 0 ? sibs.length : (dropMode === 'before' ? tIdx : tIdx + 1);
      sibs.splice(insertAt, 0, dragCat);
      sibs.forEach((c, i) => { c.order = (i + 1) * 10; });
      if (catSortMode !== 'custom') {
        catSortMode = 'custom';
        try { localStorage.setItem('sbCatSortV1', 'custom'); } catch { /* ignore */ }
        syncSortBtn();
      }
      if (oldParent && !newParent) {
        toast(`已将「${dragCat.name}」移出为顶级分类`);
      } else if (newParent && newParent !== oldParent) {
        const pCat = categoryById(newParent);
        toast(`已将「${dragCat.name}」移入「${pCat ? pCat.name : ''}」下`);
      } else {
        toast(`已调整「${dragCat.name}」排序`);
      }
    }
    scheduleSave();
    renderCategories();
  });
}

// ---------------------------------------------------------------------------
// Sidebar multi-selection: merge or delete several libraries/categories at once
// ---------------------------------------------------------------------------
function sidePool(type) {
  return type === 'collection' ? state.collections : state.categories;
}

function clearSideSelection() {
  state.sideSelection.type = null;
  state.sideSelection.ids.clear();
  state.sideSelection.anchor = null;
}

/** Drop the multi-selection and show everything again. */
function resetSideSelection() {
  clearSideSelection();
  state.filter = { type: 'all', value: null };
  computeView();
  dom.listBody.scrollTop = 0;
  refreshSideHighlight();
  scheduleRender();
}

/**
 * 只刷新侧栏选中 / 多选高亮，不重建 DOM 行。
 *
 * 之前每次点分类都调 renderSidebar() 重建整个侧栏：分类多的时候（用户那份
 * 1553 个）一次 10~20 毫秒，加上两轮 querySelectorAll 扫 3000 多个节点，
 * 连续快速点就会积压成卡顿。筛选只改变「哪一行高亮」，改 class 就够。
 */
function refreshSideHighlight() {
  const sel = state.sideSelection;
  const f = state.filter;
  for (const host of [document.querySelector('.side-pin-top'), $('sideBodyLib'), dom.collectionList, dom.categoryList]) {
    if (!host) continue;
    for (const el of host.querySelectorAll('.side-item[data-filter]')) {
      const type = el.dataset.filter;
      const id = el.dataset.value || null;
      const multi = !!sel.type && sel.type === type && !!id && id !== UNCAT_SENTINEL && sel.ids.has(id);
      const active = !multi && f.type === type && (f.value || null) === id;
      el.classList.toggle('multi', multi);
      el.classList.toggle('active', active);
    }
  }
}

/** Ctrl toggles one entry, Shift extends from the anchor, plain click resets. */
function selectSide(type, id, { additive = false, range = false } = {}) {
  const sel = state.sideSelection;
  if (id === UNCAT_SENTINEL) return; // "未分类" is a bucket, not a record
  if (sel.type !== type) { sel.type = type; sel.ids.clear(); sel.anchor = null; }

  if (range && sel.anchor) {
    const ids = sidePool(type).map((c) => c.id);
    const a = ids.indexOf(sel.anchor);
    const b = ids.indexOf(id);
    if (a >= 0 && b >= 0) {
      sel.ids.clear();
      for (let i = Math.min(a, b); i <= Math.max(a, b); i++) sel.ids.add(ids[i]);
    }
  } else if (additive) {
    if (sel.ids.has(id)) sel.ids.delete(id); else sel.ids.add(id);
    sel.anchor = id;
  } else {
    sel.ids.clear();
    sel.ids.add(id);
    sel.anchor = id;
  }

  if (!sel.ids.size) { sel.type = null; sel.anchor = null; }

  if (sel.type) {
    // The list shows the union so a bulk selection is visible before acting.
    state.filter = { type: sel.type, value: sel.anchor, ids: [...sel.ids] };
    computeView();
    dom.listBody.scrollTop = 0;
    scheduleRender();
  }
  refreshSideHighlight();
}

/** "合并资料库", "合并资料库1", "合并资料库2", ... */
function uniqueName(base, pool) {
  if (!pool.some((c) => c.name === base)) return base;
  let n = 1;
  while (pool.some((c) => c.name === base + n)) n++;
  return base + n;
}

function mergeCollections(ids) {
  const cols = ids.map(collectionById).filter(Boolean);
  if (cols.length < 2) return;
  const name = uniqueName('合并资料库', state.collections);

  // Collect members before deleting the sources: that strips their tags.
  const members = state.items.filter((it) => ids.some((id) => it.collections.includes(id)));

  const merged = createCollection(name);
  if (!merged) return;
  for (const it of members) if (!it.collections.includes(merged.id)) it.collections.push(merged.id);

  state.collections = state.collections.filter((c) => !ids.includes(c.id));
  for (const it of state.items) it.collections = it.collections.filter((id) => !ids.includes(id));

  // Put the result at the top, where the eye lands.
  const at = state.collections.indexOf(merged);
  if (at > 0) { state.collections.splice(at, 1); state.collections.unshift(merged); }

  if (state.megaMode) {
    for (const it of state.byPath.values()) {
      if (!it || !Array.isArray(it.collections)) continue;
      if (ids.some((id) => it.collections.includes(id))) {
        it.collections = it.collections.filter((id) => !ids.includes(id));
        if (!it.collections.includes(merged.id)) it.collections.push(merged.id);
      }
    }
    sb.invoke('library:batch-op', { type: 'mergeCollections', fromIds: ids, toId: merged.id }).then((r) => {
      const cnt = (r && r.ok) ? (Number(r.affected) || 0) : 0;
      clearMegaPageCache();
      void refreshMegaStats();
      computeView();
      scheduleRender();
      toast(`合并 ${cols.length} 个资料库为「${name}」，共 ${cnt} 个音频`);
    }).catch(() => {});
  }

  clearSideSelection();
  state.filter = { type: 'collection', value: merged.id };
  computeView();
  dom.listBody.scrollTop = 0;
  renderSidebar();
  scheduleRender();
  scheduleSave();
  if (!state.megaMode) toast(`合并 ${cols.length} 个资料库为「${name}」，共 ${members.length} 个音频`);
}

function deleteCollections(ids) {
  const snaps = ids.map((id) => {
    const col = collectionById(id);
    if (!col) return null;
    return {
      col,
      members: state.items.filter((it) => it.collections.includes(id)).map((it) => it.path),
      index: state.collections.indexOf(col)
    };
  }).filter(Boolean);
  if (!snaps.length) return;

  const removedIds = new Set(snaps.map((s) => s.col.id));
  if (state.megaMode) {
    for (const s of snaps) doDeleteCollection(s.col.id, { quiet: true, skipDbOp: true });
    sb.invoke('library:batch-op', { type: 'deleteCollections', colIds: [...removedIds], detachOnlyHere: true }).then((r) => {
      clearMegaPageCache();
      void refreshMegaStats();
      computeView();
      renderSidebar();
      scheduleRender();
      const det = (r && r.ok) ? (Number(r.detached) || 0) : 0;
      const kept = (r && r.ok) ? (Number(r.kept) || 0) : 0;
      const parts = [];
      if (det) parts.push(`${det} 个音频一并移除`);
      if (kept > 0) parts.push(`${kept} 个仍在其他资料库`);
      toast(`已删除 ${snaps.length} 个资料库${parts.length ? `，${parts.join('，')}` : ''}`);
    }).catch(() => {});
    clearSideSelection();
    state.filter = { type: 'all', value: null };
    computeView();
    renderSidebar();
    scheduleRender();
    scheduleSave();
    return;
  }

  const losing = state.items.filter((it) => it.collections.some((id) => removedIds.has(id)));
  const onlyHere = losing.filter((it) => it.collections.every((id) => removedIds.has(id)));
  const snap = detachItems(onlyHere);
  const kept = losing.length - snap.length;
  for (const s of snaps) doDeleteCollection(s.col.id, { quiet: true });

  clearSideSelection();
  state.filter = { type: 'all', value: null };
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();

  const parts = [];
  if (snap.length) parts.push(`${snap.length} 个音频一并移除`);
  if (kept > 0) parts.push(`${kept} 个仍在其他资料库`);
  toast(`已删除 ${snaps.length} 个资料库${parts.length ? `，${parts.join('，')}` : ''}`, {
    ms: 12000,
    action: {
      label: '撤销',
      run: () => {
        reattachItems(snap);
        for (const s of snaps.slice().sort((a, b) => a.index - b.index)) {
          undoDeleteCollection(s.col, [], s.index);
        }
      }
    }
  });
}

function mergeCategories(ids) {
  // 内置分类（经过处理）不参与合并，否则它会被并掉然后又被 init 重建
  const allowed = ids.filter((id) => {
    const c = categoryById(id);
    return c && !c.pinned;
  });
  const cats = allowed.map(categoryById).filter(Boolean);
  if (cats.length < 2) return;
  const name = uniqueName('合并分类', state.categories);
  const members = state.items.filter((it) => allowed.includes(it.categoryId));

  const merged = createCategory(name);
  if (!merged) return;
  for (const it of members) it.categoryId = merged.id;

  // Deliberately NOT doDeleteCategory(): merging is not "the user removed this
  // UCS prefix", so it must not leak into hiddenCategoryAutos.
  state.categories = state.categories.filter((c) => !allowed.includes(c.id));
  // 被并掉的如果是文件夹，它的子分类跟着搬到合并后的分类下面
  for (const c of state.categories) {
    if (c.parentId && allowed.includes(c.parentId)) c.parentId = merged.id;
  }
  const at = state.categories.indexOf(merged);
  if (at > 0) { state.categories.splice(at, 1); state.categories.unshift(merged); }

  if (state.megaMode) {
    for (const it of state.byPath.values()) {
      if (it && allowed.includes(it.categoryId)) it.categoryId = merged.id;
    }
    sb.invoke('library:batch-op', { type: 'mergeCategories', fromIds: allowed, toId: merged.id }).then((r) => {
      const cnt = (r && r.ok) ? (Number(r.affected) || 0) : 0;
      clearMegaPageCache();
      void refreshMegaStats();
      computeView();
      scheduleRender();
      toast(`合并 ${cats.length} 个分类为「${name}」，共 ${cnt} 个音频`);
    }).catch(() => {});
  }

  clearSideSelection();
  state.filter = { type: 'category', value: merged.id };
  computeView();
  dom.listBody.scrollTop = 0;
  renderSidebar();
  scheduleRender();
  scheduleSave();
  if (!state.megaMode) toast(`合并 ${cats.length} 个分类为「${name}」，共 ${members.length} 个音频`);
}

function deleteCategories(ids) {
  // 勾了文件夹就等于勾了它里面所有子分类
  const allIds = new Set();
  for (const id of ids) for (const x of categorySubtreeIds(id)) allIds.add(x);
  const snaps = [...allIds].map((id) => {
    const cat = categoryById(id);
    if (!cat || cat.pinned) return null;
    return {
      cat,
      members: state.items.filter((it) => it.categoryId === id).map((it) => it.path),
      index: state.categories.indexOf(cat)
    };
  }).filter(Boolean);
  if (!snaps.length) return;

  const removedIds = new Set(snaps.map((s) => s.cat.id));
  if (state.megaMode) {
    for (const s of snaps) doDeleteCategory(s.cat.id, { quiet: true, skipDbOp: true });
    evictMegaCachedItems((it) => !!(it && it.categoryId && removedIds.has(it.categoryId)));
    clearSideSelection();
    state.filter = { type: 'all', value: null };
    clearMegaPageCache();
    computeView();
    renderSidebar();
    scheduleRender();
    sb.invoke('library:batch-op', { type: 'deleteCategoryItems', catIds: [...removedIds] }).then(async (r) => {
      const cnt = (r && r.ok) ? (Number(r.affected) || 0) : 0;
      const rem = (r && r.ok && Number.isFinite(Number(r.remaining))) ? Number(r.remaining) : null;
      await syncAfterMegaBulkDelete(rem);
      scheduleSave();
      toast(`已删除 ${snaps.length} 个分类${cnt ? `，${cnt.toLocaleString()} 个音频一并移除` : ''}`);
    }).catch(() => {
      scheduleSave();
    });
    return;
  }

  const snap = detachItems(state.items.filter((it) => removedIds.has(it.categoryId)));
  for (const s of snaps) doDeleteCategory(s.cat.id, { quiet: true });

  clearSideSelection();
  state.filter = { type: 'all', value: null };
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();

  toast(`已删除 ${snaps.length} 个分类${snap.length ? `，${snap.length} 个音频一并移除` : ''}`, {
    ms: 12000,
    action: {
      label: '撤销',
      run: () => {
        reattachItems(snap);
        for (const s of snaps.slice().sort((a, b) => a.index - b.index)) {
          undoDeleteCategory(s.cat, [], s.index);
        }
      }
    }
  });
}

// ---------------------------------------------------------------------------
// Collections (user-made libraries)
// ---------------------------------------------------------------------------
const COL_COLORS = ['#5a9fd4', '#5fb98a', '#d9a441', '#c07ad4', '#d4715c', '#4fb8b0', '#8f9fd4'];

// Items waiting to be dropped into a library whose name is still being typed.
let pendingCollectionSeed = null;

function colorForCollection(id) {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) & 0xffff;
  return COL_COLORS[h % COL_COLORS.length];
}

function newCollectionId() {
  return 'col_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function collectionById(id) {
  return state.collections.find((c) => c.id === id) || null;
}

function collectionName(id) {
  const c = collectionById(id);
  return c ? c.name : '';
}

function countInCollection(id) {
  let n = 0;
  for (const it of state.items) if (it.collections.includes(id)) n++;
  return n;
}

function createCollection(name, seedItems) {
  const clean = (name || '').trim();
  if (!clean) return null;
  if (state.collections.some((c) => c.name === clean)) {
    toast('已存在同名资料库');
    return null;
  }
  const col = { id: newCollectionId(), name: clean, createdAt: Date.now() };
  state.collections.push(col);
  if (seedItems && seedItems.length) addItemsToCollection(seedItems, col.id, true);
  scheduleSave();
  renderSidebar();
  toast(`已新建资料库「${clean}」`);
  return col;
}

function renameCollection(id, name) {
  const clean = (name || '').trim();
  const col = collectionById(id);
  if (!col || !clean || clean === col.name) return;
  if (state.collections.some((c) => c.name === clean && c.id !== id)) {
    toast('已存在同名资料库');
    return;
  }
  col.name = clean;
  scheduleSave();
  renderSidebar();
}

/**
 * Deleting a library takes its clips with it — clips that also sit in another
 * library only lose this tag, so they are not lost from that other one.
 * One click plus an undo, not a two-step confirm: the confirm menu used to open
 * at exactly the spot and width of the menu it replaced, so clicking "delete"
 * looked like it had done nothing at all.
 */
function deleteCollection(id) {
  const col = collectionById(id);
  if (!col) return;
  const index = state.collections.indexOf(col);
  const members = state.items.filter((it) => it.collections.includes(id));
  const onlyHere = members.filter((it) => it.collections.every((c) => c === id));
  const snap = detachItems(onlyHere);
  doDeleteCollection(id, { quiet: true });
  computeView();
  scheduleRender();
  scheduleSave();
  const kept = members.length - snap.length;
  const parts = [];
  if (snap.length) parts.push(`${snap.length} 个音频一并移除`);
  if (kept > 0) parts.push(`${kept} 个仍在其他资料库`);
  const restoreCol = () => {
    reattachItems(snap);
    undoDeleteCollection(col, [], index);
  };
  pushHistory({
    label: `删除资料库「${col.name}」`,
    undo: restoreCol
  });
  toast(`已删除资料库「${col.name}」${parts.length ? `，${parts.join('，')}` : ''}`, {
    ms: 12000,
    action: {
      label: '撤销',
      run: restoreCol
    }
  });
}

function undoDeleteCollection(col, memberPaths, index) {
  if (collectionById(col.id)) return;
  const at = Math.max(0, Math.min(index, state.collections.length));
  state.collections.splice(at, 0, col);
  let n = 0;
  for (const p of memberPaths) {
    const it = state.byPath.get(p);
    if (it && !it.collections.includes(col.id)) { it.collections.push(col.id); n++; }
  }
  scheduleSave();
  renderSidebar();
  if (state.filter.type === 'collection' && state.filter.value === col.id) {
    computeView();
    scheduleRender();
  }
  toast(`已恢复资料库「${col.name}」${n ? `，${n} 个音频` : ''}`);
}

function doDeleteCollection(id, opts = {}) {
  const col = collectionById(id);
  if (!col) return;
  state.collections = state.collections.filter((c) => c.id !== id);
  for (const it of state.items) {
    const i = it.collections.indexOf(id);
    if (i >= 0) it.collections.splice(i, 1);
  }
  if (state.megaMode) {
    for (const it of state.byPath.values()) {
      if (!it || !Array.isArray(it.collections)) continue;
      const i = it.collections.indexOf(id);
      if (i >= 0) it.collections.splice(i, 1);
    }
    if (!opts.skipDbOp) {
      sb.invoke('library:batch-op', { type: 'deleteCollections', colIds: [id], detachOnlyHere: false })
        .then(() => { clearMegaPageCache(); void refreshMegaStats(); computeView(); scheduleRender(); })
        .catch(() => {});
    }
  }
  if (state.filter.type === 'collection' && state.filter.value === id) {
    state.filter = { type: 'all', value: null };
    computeView();
    scheduleRender();
  }
  scheduleSave();
  renderSidebar();
  if (!opts.quiet) toast(`已删除资料库「${col.name}」`);
}

function addItemsToCollection(items, id, silent) {
  const col = collectionById(id);
  if (!col) return 0;
  const addedPaths = [];
  for (const it of items) {
    if (!it || it.collections.includes(id)) continue;
    it.collections.push(id);
    addedPaths.push(it.path);
  }
  const n = addedPaths.length;
  if (n) {
    pushHistory({
      label: `加入资料库「${col.name}」(${n})`,
      undo: () => {
        for (const p of addedPaths) {
          const it = state.byPath.get(p);
          if (!it) continue;
          const idx = it.collections.indexOf(id);
          if (idx >= 0) it.collections.splice(idx, 1);
        }
        scheduleSave();
        renderSidebar();
        computeView();
        scheduleRender();
      },
      redo: () => {
        for (const p of addedPaths) {
          const it = state.byPath.get(p);
          if (it && !it.collections.includes(id)) it.collections.push(id);
        }
        scheduleSave();
        renderSidebar();
        computeView();
        scheduleRender();
      }
    });
    scheduleSave();
    if (!silent) {
      toast(col ? `已加入「${col.name}」${n > 1 ? ` （${n} 个）` : ''}` : '');
      if (state.filter.type === 'collection' && state.filter.value === id) {
        computeView();
        scheduleRender();
      }
      renderSidebar();
    }
  } else if (!silent) {
    toast(`已在「${col.name}」中`);
  }
  return n;
}

function removeItemsFromCollection(items, id) {
  const col = collectionById(id);
  if (!col) return;
  const removedPaths = [];
  for (const it of items) {
    const i = it.collections.indexOf(id);
    if (i >= 0) { it.collections.splice(i, 1); removedPaths.push(it.path); }
  }
  const n = removedPaths.length;
  if (!n) return;
  pushHistory({
    label: `从「${col.name}」移出 (${n})`,
    undo: () => {
      for (const p of removedPaths) {
        const it = state.byPath.get(p);
        if (it && !it.collections.includes(id)) it.collections.push(id);
      }
      scheduleSave();
      renderSidebar();
      computeView();
      scheduleRender();
    },
    redo: () => {
      for (const p of removedPaths) {
        const it = state.byPath.get(p);
        if (!it) continue;
        const idx = it.collections.indexOf(id);
        if (idx >= 0) it.collections.splice(idx, 1);
      }
      scheduleSave();
      renderSidebar();
      computeView();
      scheduleRender();
    }
  });
  scheduleSave();
  renderSidebar();
  computeView();
  scheduleRender();
  toast(`已从「${col.name}」移出 ${n} 个`);
}

function renderCollections() {
  const host = dom.collectionList;
  if (!host) return;

  // Don't blow away an in-progress name field.
  const editing = host.querySelector('.side-input');

  const frag = document.createDocumentFragment();
  const sel = state.sideSelection;
  for (const col of state.collections) {
    const btn = document.createElement('button');
    btn.className = 'side-item collection';
    btn.dataset.filter = 'collection';
    btn.dataset.value = col.id;
    if (sel.type === 'collection' && sel.ids.has(col.id)) btn.classList.add('multi');
    else if (state.filter.type === 'collection' && state.filter.value === col.id) {
      btn.classList.add('active');
    }
    const dot = document.createElement('span');
    dot.className = 'dot';
    dot.style.background = colorForCollection(col.id);
    const label = document.createElement('span');
    label.className = 'side-label';
    label.setAttribute('data-i18n-skip', '1');
    label.textContent = col.name;
    label.title = col.name;
    const cnt = document.createElement('span');
    cnt.className = 'side-count';
    cnt.textContent = String(countInCollection(col.id));
    btn.append(dot, label, cnt);
    frag.appendChild(btn);
  }

  if (!state.collections.length && !editing) {
    const hint = document.createElement('div');
    hint.className = 'side-empty';
    hint.textContent = '右键此处或点 ＋ 新建资料库';
    frag.appendChild(hint);
  }

  host.replaceChildren(frag);
  if (editing) beginCollectionInput(editing.dataset.mode, editing.dataset.colId, editing.value);
}

/**
 * Inline name field, shared by libraries and categories. Electron disables
 * window.prompt, and a full modal for one text field would be heavier than the
 * feature it serves.
 */
function beginNameInput({ host, mode, id, initial, placeholder, rerender, commit, parentId }) {
  if (!host) return;
  if (host.querySelector('.side-input-row')) return;

  const row = document.createElement('div');
  row.className = 'side-input-row';
  const input = document.createElement('input');
  input.className = 'side-input';
  input.type = 'text';
  input.maxLength = 60;
  input.dataset.mode = mode;
  input.dataset.colId = id || '';
  input.dataset.parentId = parentId || '';
  input.value = initial || '';
  input.placeholder = placeholder;
  input.spellcheck = false;

  let settled = false;
  const finish = (ok) => {
    if (settled) return;
    settled = true;
    const value = input.value.trim();
    row.remove();
    if (!ok || !value) { rerender(); return; }
    commit(value, mode, id);
  };

  input.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));

  row.appendChild(input);
  host.appendChild(row);
  input.focus();
  input.select();
}

function beginCollectionInput(mode, colId, initial) {
  beginNameInput({
    host: dom.collectionList,
    mode,
    id: colId,
    initial,
    placeholder: mode === 'create' ? '新资料库名称' : '重命名',
    rerender: renderCollections,
    commit: (value) => {
      if (mode === 'create') {
        const seed = pendingCollectionSeed;
        pendingCollectionSeed = null;
        if (!createCollection(value, seed)) renderCollections();
      } else {
        renameCollection(colId, value);
        renderCollections();
      }
    }
  });
}

function beginCategoryInput(mode, catId, initial, parentId) {
  // 新建子分类时把父级记下来：输入框被重绘时也还能还原
  pendingCategoryParent = mode === 'create' ? (parentId || null) : pendingCategoryParent;
  beginNameInput({
    host: dom.categoryList,
    mode,
    id: catId,
    initial,
    parentId: mode === 'create' ? (parentId || null) : null,
    placeholder: mode === 'create' ? (parentId ? '新子分类名称' : '新分类名称') : '重命名分类',
    rerender: renderCategories,
    commit: (value) => {
      if (mode === 'create') {
        const seed = pendingCategorySeed;
        const parent = pendingCategoryParent;
        pendingCategorySeed = null;
        pendingCategoryParent = null;
        if (!createCategory(value, seed, parent)) renderCategories();
      } else {
        renameCategory(catId, value);
        renderCategories();
      }
    }
  });
}

function renderStats() {
  const ms = state.megaMode && state.megaStats ? state.megaStats : null;
  const total = ms ? ms.total : state.items.length;
  let dur = ms ? ms.totalDur : 0;
  let bytes = ms ? ms.totalBytes : 0;
  let known = ms ? ms.knownDur : 0;
  if (!ms) {
    for (const it of state.items) {
      bytes += it.size || 0;
      if (it.meta && it.meta.duration) { dur += it.meta.duration; known++; }
    }
  }
  if (!total) {
    dom.libStats.textContent = '资料库为空';
    return;
  }
  const durStr = dur >= 3600
    ? `${(dur / 3600).toFixed(2)} 小时`
    : `${Math.floor(dur / 60)} 分 ${Math.round(dur % 60)} 秒`;
  const prog = probeProgress();
  const megaTag = state.megaMode ? ' · <span style="color:var(--accent)">SQLite 分页</span>' : '';
  dom.libStats.innerHTML =
    `${plural(total, '个文件')} · ${fmtSize(bytes)}${megaTag}<br />` +
    `总时长 ${durStr}` +
    (prog
      ? ` <span style="opacity:.55">· 读取信息 ${prog.known}/${prog.total}</span>`
      : (known < total ? ` <span style="opacity:.55">(${total - known} 待分析)</span>` : ''));
}

let statsTimer = null;
function scheduleStats() {
  if (statsTimer) return;
  statsTimer = setTimeout(() => { statsTimer = null; renderStats(); }, 300);
}

// ---------------------------------------------------------------------------
// Rendering: list (virtualised)
// ---------------------------------------------------------------------------
const rowPool = [];

function makeRow() {
  const el = document.createElement('div');
  el.className = 'row';
  el.draggable = true;
  const starsHtml = '<span class="star-row empty">' + [1, 2, 3, 4, 5].map((n) => `<button type="button" class="star-btn" data-star="${n}" tabindex="-1" title="评 ${n} 星（再点取消）">★</button>`).join('') + '</span>';
  el.innerHTML =
    '<div class="col col-idx" data-col="idx"></div>' +
    '<div class="col col-art" data-col="art"><img class="row-art empty" alt="" decoding="async" /></div>' +
    '<div class="col col-name" data-col="name"><span class="cat-dot"></span><span class="name-text"></span></div>' +
    '<div class="col col-desc" data-col="desc"></div>' +
    `<div class="col col-rating" data-col="rating">${starsHtml}</div>` +
    '<div class="col col-dur" data-col="dur"></div>' +
    '<div class="col col-fmt" data-col="fmt"></div>' +
    '<div class="col col-sr" data-col="sr"></div>' +
    '<div class="col col-bd" data-col="bd"></div>' +
    '<div class="col col-ch" data-col="ch"></div>' +
    '<div class="col col-size" data-col="size"></div>' +
    '<div class="col col-path" data-col="path"></div>';
  el._r = {
    idx: el.children[0],
    art: el.children[1].children[0],
    dot: el.children[2].children[0],
    name: el.children[2].children[1],
    desc: el.children[3],
    rating: el.children[4],
    stars: [...el.children[4].querySelectorAll('.star-btn')],
    starRow: el.children[4].firstElementChild,
    dur: el.children[5],
    fmt: el.children[6],
    sr: el.children[7],
    bd: el.children[8],
    ch: el.children[9],
    size: el.children[10],
    path: el.children[11]
  };
  el._r.art.addEventListener('error', () => {
    if (el._item) {
      const fb = placeholderArt(el._item);
      if (el._r.art.getAttribute('src') !== fb) el._r.art.src = fb;
    }
  });
  applyRowHiddenCols(el);
  return el;
}

// ---------------------------------------------------------------------------
// Cover art (row thumbnails)
// ---------------------------------------------------------------------------
// path -> { url, source, from, mime, bytes } | null (no cover).
// Fetched lazily for visible rows only.
const artCache = new Map();
const artQueue = [];
const artQueued = new Set();
const artBatchPending = new Map();
let artBatchScheduled = false;
let artActive = 0;
const ART_CONCURRENCY = 12;

// 没有图片文件时的占位封面：按「音频所在目录」生成稳定的色块 + 两字母缩写。
// 音效库常常整包共用一张封面，或者根本没带图；前者由主进程找到真实图片，
// 后者（如 BOOM 这类只有 wav 的包）就靠这个占位图让人一眼看出属于哪个包。
const placeholderCache = new Map();

function artLabelFor(it) {
  const dir = it.dir || dirName(it.path);
  return baseName(dir) || 'SoundBin';
}

function artInitials(label) {
  const clean = String(label).replace(/[_\.]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!clean) return 'SB';
  const words = clean.split(' ').filter((w) => /[A-Za-z0-9\u4e00-\u9fa5]/.test(w));
  if (!words.length) return 'SB';
  if (words.length === 1) {
    const w = words[0].replace(/[^A-Za-z0-9\u4e00-\u9fa5]/g, '');
    return (w.slice(0, 2) || 'SB').toUpperCase();
  }
  const a = words[0][0] || '';
  const b = words[1][0] || '';
  return (a + b).toUpperCase();
}

function artHue(text) {
  let h = 0;
  for (let i = 0; i < text.length; i++) h = (h * 31 + text.charCodeAt(i)) % 360;
  return h;
}

function placeholderArt(it) {
  const dir = it.dir || dirName(it.path);
  const hit = placeholderCache.get(dir);
  if (hit) return hit;
  const label = artLabelFor(it);
  const initials = artInitials(label);
  const hue = artHue(dir);
  const size = initials.length > 1 ? 34 : 44;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="96" height="96" viewBox="0 0 96 96">` +
    `<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0" stop-color="hsl(${hue}, 40%, 27%)"/>` +
    `<stop offset="1" stop-color="hsl(${hue}, 46%, 13%)"/></linearGradient></defs>` +
    `<rect width="96" height="96" fill="url(#g)"/>` +
    `<rect x="0.5" y="0.5" width="95" height="95" fill="none" stroke="hsl(${hue}, 45%, 38%)" stroke-opacity="0.65"/>` +
    `<text x="48" y="49" text-anchor="middle" dominant-baseline="central" ` +
    `font-family="Segoe UI, Microsoft YaHei, sans-serif" font-size="${size}" font-weight="600" ` +
    `fill="hsl(${hue}, 62%, 84%)" letter-spacing="0.5">${escapeHtml(initials)}</text>` +
    `</svg>`;
  const url = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
  placeholderCache.set(dir, url);
  return url;
}

function queueArt(it) {
  if (!it || !it.path || artCache.has(it.path)) return;
  if (artQueued.has(it.path) || artBatchPending.has(it.path)) return;
  artBatchPending.set(it.path, it);
  if (!artBatchScheduled) {
    artBatchScheduled = true;
    Promise.resolve().then(flushArtBatch);
  }
}

async function flushArtBatch() {
  artBatchScheduled = false;
  if (!artBatchPending.size) return;
  const entries = [...artBatchPending.entries()];
  artBatchPending.clear();
  const paths = entries.map(([p]) => p);
  const byP = new Map(entries);
  try {
    const res = await sb.invoke('art:cover-batch', { paths });
    if (res && res.ok) {
      const hits = res.hits || {};
      for (const p of Object.keys(hits)) {
        const h = hits[p];
        setArtCache(p, h && h.ok
          ? { url: h.url, thumbUrl: h.thumbUrl || h.url, source: h.source, from: h.from, rel: h.rel, mime: h.mime, bytes: h.bytes }
          : null);
        if (h && h.ok) dispatchArtLoaded(p, h.thumbUrl || h.url);
      }
      const pending = Array.isArray(res.pending) ? res.pending : [];
      for (const p of pending) {
        const it = byP.get(p);
        if (!it || artCache.has(p) || artQueued.has(p)) continue;
        artQueued.add(p);
        artQueue.push(it);
      }
      // 滚屏极速优先当前视口：超出 72 条积压时丢弃最老的离屏项
      while (artQueue.length > 72) {
        const old = artQueue.shift();
        if (old) artQueued.delete(old.path);
      }
      pumpArt();
      return;
    }
  } catch { /* fallback to single queue */ }
  for (const [p, it] of entries) {
    if (!artCache.has(p) && !artQueued.has(p)) {
      artQueued.add(p);
      artQueue.push(it);
    }
  }
  pumpArt();
}

function pumpArt() {
  while (artActive < ART_CONCURRENCY && artQueue.length) {
    // 3.6.0 LIFO：优先解码当前屏幕刚滚到的最新行，绝不让离屏旧行堵死视口
    const it = artQueue.pop();
    if (!it || artCache.has(it.path)) {
      if (it) artQueued.delete(it.path);
      continue;
    }
    artActive++;
    sb.invoke('art:cover', { path: it.path, thumb: true })
      .then((res) => {
        setArtCache(it.path, res && res.ok
          ? { url: res.url, thumbUrl: res.thumbUrl || res.url, source: res.source, from: res.from, rel: res.rel, mime: res.mime, bytes: res.bytes }
          : null);
        if (res && res.ok) dispatchArtLoaded(it.path, res.thumbUrl || res.url);
      })
      .catch(() => { setArtCache(it.path, null); })
      .finally(() => {
        artActive--;
        artQueued.delete(it.path);
        // 2.9.0 仅就地刷新封面占位，不重建整个右侧检查器 DOM（防止打断备注输入或 UCS 选择）
        if (it.path === state.currentPath && state.infoOpen) {
          const holder = document.getElementById('infoCover');
          const cur = state.byPath.get(it.path);
          if (holder && cur && !holder.querySelector('img')) {
            loadCoverInto(holder, cur, holder.parentElement);
          }
        }
        pumpArt();
      });
  }
}

const ART_CACHE_MAX = 4000;
function setArtCache(p, val) {
  if (artCache.size >= ART_CACHE_MAX) {
    const firstKey = artCache.keys().next().value;
    if (firstKey !== undefined) artCache.delete(firstKey);
  }
  artCache.set(p, val);
}

function filterBySameAlbum(it) {
  if (!it) return;
  const album = String((it.meta && it.meta.tags && it.meta.tags.album) || '').trim();
  const dir = String(it.dir || dirName(it.path) || '').trim();
  const label = album || baseName(dir) || artLabelFor(it);
  if (!album && !dir) return;
  state.filter = { type: 'album', album, dir, label };
  if (state.ai.only) state.ai.only = false;
  computeView();
  renderSidebar();
  scheduleRender();
  if (dom.listBody) dom.listBody.scrollTop = 0;
  toast(album ? `已筛选同专辑「${label}」` : `已筛选同素材包「${label}」`);
}

function updateNowPlayingArt(it) {
  const wrap = document.getElementById('npArtWrap');
  const img = document.getElementById('npArtImg');
  const tag = document.getElementById('npArtTag');
  if (!wrap || !img) return;
  if (!it) { wrap.classList.add('hidden'); return; }
  const cached = artCache.get(it.path);
  const url = cached && (cached.thumbUrl || cached.url) ? (cached.thumbUrl || cached.url) : placeholderArt(it);
  wrap.classList.remove('hidden');
  wrap.title = tr('单击打开信息 · 双击查看同专辑声音');
  if (img.getAttribute('src') !== url) img.src = url;
  const isEmb = !!(cached && cached.source === 'embedded');
  wrap.classList.toggle('embedded', isEmb);
  if (tag) tag.classList.toggle('hidden', !isEmb);
  if (!artCache.has(it.path)) queueArt(it);
}

function dispatchArtLoaded(path, url) {
  for (const el of rowPool) {
    if (el._item && el._item.path === path) applyRowArt(el, el._item);
  }
  if (state.currentPath === path) {
    const cur = state.byPath.get(path);
    if (cur) updateNowPlayingArt(cur);
  }
}

function applyRowArt(el, it) {
  const img = el._r && el._r.art;
  if (!img) return;
  const cached = it ? artCache.get(it.path) : null;
  const url = cached && (cached.thumbUrl || cached.url) ? (cached.thumbUrl || cached.url) : (it ? placeholderArt(it) : '');
  if (!url) {
    img.removeAttribute('src');
    img.classList.add('empty');
    img.classList.remove('is-embedded');
    return;
  }
  if (img.getAttribute('src') !== url) img.src = url;
  img.title = tr('双击展示同专辑 / 同目录其他声音');
  img.classList.remove('empty');
  img.classList.toggle('is-embedded', !!(cached && cached.source === 'embedded'));
}

function setRowArt(el, it) {
  applyRowArt(el, it);
  if (!artCache.has(it.path)) queueArt(it);
}


let renderScheduled = false;
function scheduleRender() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderList();
    refreshSideEditedBadges();
  });
}

function highlightName(name) {
  const q = state.search.trim();
  if (!q) return escapeHtml(name);
  const terms = q.split(/\s+/).filter(Boolean).map(escapeRegExp);
  if (!terms.length) return escapeHtml(name);
  const re = new RegExp(`(${terms.join('|')})`, 'gi');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(name)) !== null) {
    if (m.index > last) out += escapeHtml(name.slice(last, m.index));
    out += '<mark>' + escapeHtml(m[0]) + '</mark>';
    last = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex++;
  }
  out += escapeHtml(name.slice(last));
  return out;
}

function renderList() {
  const mega = !!state.megaMode;
  const rows = state.view;
  const n = mega ? state.megaTotal : rows.length;
  const MAX_SPACER_PX = 24000000;
  const rawH = n * ROW_H;
  const spacerH = Math.min(rawH, MAX_SPACER_PX);

  dom.listSpacer.style.height = spacerH + 'px';

  // Two distinct empty states: an empty library vs. filters that hid everything.
  const emptyEl = dom.emptyState;
  if (n > 0) {
    emptyEl.classList.add('hidden');
  } else {
    emptyEl.classList.remove('hidden');
    const libTotal = mega ? ((state.megaStats && state.megaStats.total) || 0) : state.items.length;
    const isEmptyLib = libTotal === 0;
    const title = emptyEl.querySelector('h2');
    const sub = emptyEl.querySelector('p');
    if (title) title.textContent = isEmptyLib ? '把音频拖进这里' : '没有匹配的音频';
    if (sub) {
      sub.innerHTML = isEmptyLib
        ? '或点击 <b>添加文件</b> / <b>添加文件夹</b><br />文件不会被复制，始终留在原位置'
        : '试试清空搜索，或在左侧选择“全部音频”';
    }
  }

  if (n === 0) {
    dom.listRows.replaceChildren();
    rowPool.length = 0;
    updateHeaderCounts();
    updateSelectionBar();
    return;
  }

  const scrollTop = dom.listBody.scrollTop;
  const viewH = dom.listBody.clientHeight;
  let first;
  let offsetY;
  if (rawH > MAX_SPACER_PX) {
    const maxScroll = Math.max(1, spacerH - viewH);
    const ratio = Math.max(0, Math.min(1, scrollTop / maxScroll));
    const maxFirst = Math.max(0, n - Math.ceil(viewH / ROW_H));
    first = Math.max(0, Math.floor(ratio * maxFirst) - 4);
    offsetY = Math.max(0, Math.round(scrollTop - ((scrollTop % ROW_H) + 4 * ROW_H)));
  } else {
    first = Math.max(0, Math.floor(scrollTop / ROW_H) - 6);
    offsetY = first * ROW_H;
  }
  const visible = Math.ceil(viewH / ROW_H) + 12;
  const last = Math.min(n, first + visible);

  const needed = last - first;
  while (rowPool.length < needed) {
    const el = makeRow();
    rowPool.push(el);
    dom.listRows.appendChild(el);
  }
  for (let i = needed; i < rowPool.length; i++) {
    rowPool[i].style.display = 'none';
  }

  dom.listRows.style.transform = `translateY(${offsetY}px)`;

  if (mega) {
    const visStartPage = Math.floor(first / MEGA_PAGE_SIZE);
    const visEndPage = Math.floor(Math.max(first, last - 1) / MEGA_PAGE_SIZE);
    requestMegaPages([visStartPage, visEndPage, visEndPage + 1, visStartPage - 1]);
  }

  for (let k = 0; k < needed; k++) {
    const idx = first + k;
    const it = mega ? getMegaRow(idx) : rows[idx];
    const el = rowPool[k];
    el.style.display = '';
    el._item = it;
    updateRow(el, it, idx);
  }

  updateHeaderCounts();
  updateSelectionBar();
  if (mega) kickVisibleMegaAnalysis(first, last);
  else kickVisibleAnalysis(rows, first, last);
}

/** 2.1.11 主列表多选悬浮条：多选时立刻提示并支持直接按住任意选中行或胶囊拖入 DAW */
function updateSelectionBar() {
  const bar = $('selBar');
  if (!bar) return;
  let count = 0;
  for (const p of state.selection) {
    if (state.byPath.has(p)) count++;
  }
  if (count <= 1) {
    bar.classList.add('hidden');
    if (typeof syncFadePop === 'function') syncFadePop();
    return;
  }
  bar.classList.remove('hidden');
  const cntEl = $('selBarCount');
  if (cntEl) cntEl.textContent = `已选 ${count} 条`;
  const cmpBtn = $('selBarCompare');
  if (cmpBtn) {
    const showCmp = count >= 2 && count <= 6;
    cmpBtn.classList.toggle('hidden', !showCmp);
    if (showCmp) cmpBtn.textContent = count === 2 ? tr('A/B 对比') : `${tr('多轨对比')} (${count})`;
  }
  if (typeof syncFadePop === 'function') syncFadePop();
}

// ---------------------------------------------------------------------------
// 派生血缘（1.9.0）：谁是从谁做出来的
// ---------------------------------------------------------------------------
const KIND_LABEL = {
  trim: '修剪',
  fx: '效果器',
  vst: 'VST 插件',
  sampler: '采样器',
  ai: 'AI 生成'
};

// 降低写法的路径作为索引键（Windows 不区分大小写）
function lineageKey(p) {
  return String(p || '').toLowerCase();
}

function lineageOf(p) {
  if (!p) return null;
  return state.lineage.get(lineageKey(p)) || null;
}

// 反查：这条素材派生出了哪些（信息面板显示用）
function lineageChildrenOf(p) {
  if (!p) return [];
  return state.lineageChildren.get(lineageKey(p)) || [];
}

async function loadLineage() {
  try {
    const r = await sb.invoke('records:lineage');
    if (!r || !r.ok || !Array.isArray(r.rows)) return;
    const map = new Map();
    const kids = new Map();
    for (const row of r.rows) {
      if (!row || !row.child) continue;
      map.set(lineageKey(row.child), row);
      if (row.parent) {
        const k = lineageKey(row.parent);
        if (!kids.has(k)) kids.set(k, []);
        kids.get(k).push(row);
      }
    }
    state.lineage = map;
    state.lineageChildren = kids;
  } catch { /* 记录只是旁证，读不到不影响使用 */ }
}

function applyLineageToItems() {
  for (const it of state.items) {
    it.derived = lineageOf(it.path) ? true : undefined;
  }
}

function updateRow(el, it, idx) {
  const r = el._r;
  r.idx.textContent = String(idx + 1);
  if (!it) {
    r.name.textContent = '正在加载…';
    r.desc.textContent = '';
    r.dur.textContent = '…';
    r.fmt.textContent = '';
    r.sr.textContent = '';
    r.bd.textContent = '';
    r.ch.textContent = '';
    r.size.textContent = '';
    r.path.textContent = '';
    el.classList.remove('selected', 'playing', 'missing', 'auditioned');
    return;
  }
  r.name.innerHTML = highlightName(it.name);
  setRowArt(el, it);

  const cat = it.ucs ? it.ucs.category : '';
  r.dot.style.background = cat ? colorForCategory(cat) : '#39424f';
  r.dot.title = cat || '未分类';

  const m = it.meta;
  const tags = (m && m.tags) || {};
  const desc = it.notes || tags.comment || tags.description || '';
  r.desc.textContent = desc;
  r.desc.title = desc;
  const rate = Math.max(0, Math.min(5, Math.round(Number(it.rating) || 0)));
  if (r.starRow) r.starRow.classList.toggle('empty', rate === 0);
  if (r.stars) {
    for (let s = 0; s < r.stars.length; s++) r.stars[s].classList.toggle('on', s < rate);
  }
  applyRowHiddenCols(el);
  const clip = trimmableClip(it);
  if (clip) {
    // 时长列显示"拖出去会得到多长"，title 里保留原长
    r.dur.textContent = fmtDur(clip.end - clip.start);
    r.dur.title = `修剪后 ${fmtTC(clip.end - clip.start)}（原长 ${fmtTC(m && m.duration ? m.duration : 0)}）`;
  } else {
    r.dur.textContent = m && m.duration ? fmtDur(m.duration) : (it.analysis === 'loading' ? '…' : '—');
    r.dur.title = '';
  }
  const fmtLabel = (m && m.container ? m.container : extOf(it.name)) || '';
  r.fmt.textContent = fmtLabel;
  r.fmt.dataset.fmt = String(fmtLabel).toUpperCase();
  r.sr.textContent = m && m.sampleRate ? fmtRate(m.sampleRate) : '—';
  r.bd.textContent = m && m.bitDepth ? String(m.bitDepth) : '—';
  r.ch.textContent = m && m.channels ? fmtChannels(m.channels, m.channelLayout) : '—';
  r.size.textContent = fmtSize(it.size || (m && m.size) || 0);
  r.path.textContent = it.dir;
  r.path.title = it.path;

  el.classList.toggle('selected', state.selection.has(it.path));
  el.classList.toggle('playing', state.currentPath === it.path && state.playing);
  el.classList.toggle('missing', it.missing);
  el.classList.toggle('auditioned', state.auditionedPaths.has(it.path));

  // badges
  let badge = null;
  if (it.missing) badge = 'missing';
  else if (state.currentPath === it.path && state.playing) badge = 'playing';

  const existing = r.name.parentElement.querySelector('.badge-missing, .badge-playing');
  if (badge === 'missing') {
    if (!existing || !existing.classList.contains('badge-missing')) {
      if (existing) existing.remove();
      const b = document.createElement('span');
      b.className = 'badge-missing';
      b.textContent = '缺失';
      r.name.parentElement.appendChild(b);
    }
  } else if (badge === 'playing') {
    if (existing) existing.remove();
    const b = document.createElement('span');
    b.className = 'badge-playing';
    b.textContent = state.mono ? 'MONO' : 'PLAY';
    r.name.parentElement.appendChild(b);
  } else if (existing) {
    existing.remove();
  }

  // 3.2.0 「已更改」统一标记：裁剪 / 淡入淡出 / 变调 / 单轨独听 / 效果器 / VST 渲染任意一项生效均提示
  const editInfo = getItemEditInfo(it);
  let trimBadge = r.name.parentElement.querySelector('.badge-trim');
  if (editInfo.modified) {
    if (!trimBadge) {
      trimBadge = document.createElement('span');
      trimBadge.className = 'badge-trim';
      r.name.parentElement.appendChild(trimBadge);
    }
    trimBadge.textContent = editInfo.label;
    trimBadge.title = editInfo.title;
  } else if (trimBadge) {
    trimBadge.remove();
  }

  // 「派生」标记（1.9.0）：这条是从别的素材处理的（修剪/效果器/VST/采样器/AI 生成）
  let derBadge = r.name.parentElement.querySelector('.badge-derived');
  const lin = lineageOf(it.path);
  if (lin) {
    if (!derBadge) {
      derBadge = document.createElement('span');
      derBadge.className = 'badge-derived';
      r.name.parentElement.appendChild(derBadge);
    }
    derBadge.textContent = '派生';
    const parentName = lin.parent ? baseName(lin.parent) : '';
    derBadge.title = lin.parent
      ? `${KIND_LABEL[lin.kind] || lin.kind}·来自 ${parentName}`
      : (KIND_LABEL[lin.kind] || lin.kind);
  } else if (derBadge) {
    derBadge.remove();
  }
}

function updateHeaderCounts() {
  for (const el of dom.listHeader.querySelectorAll('.sortable')) {
    // 表头文字包在 .col-text 里（拖拽把手是它的兄弟节点），所以不能直接写 textContent
    const textEl = el.querySelector('.col-text') || el;
    el.classList.toggle('sorted', el.dataset.sort === state.sort.key);
    textEl.textContent = textEl.textContent.replace(/\s*[▲▼]$/, '');
    if (el.dataset.sort === state.sort.key) {
      textEl.textContent += state.sort.dir > 0 ? ' ▲' : ' ▼';
    }
  }
}

// ---------------------------------------------------------------------------
// Column widths — drag the grip on a header cell to resize that column
// ---------------------------------------------------------------------------
// 最后一列（路径）永远吃掉剩余宽度，其余 10 列是固定像素，所以任何一次拖动
// 都要先把当前渲染出来的宽度量下来"冻结"，否则列宽会在拖动瞬间跳一下。
const COL_MIN = LIST_COL_DEFS.map((c) => c.min);
const COL_COUNT = LIST_COL_DEFS.length;
const HIDDEN_COLS_KEY = 'sbHiddenColsV1';
let hiddenColsSet = new Set();
try {
  const savedHc = JSON.parse(localStorage.getItem(HIDDEN_COLS_KEY) || '[]');
  if (Array.isArray(savedHc)) hiddenColsSet = new Set(savedHc.filter((k) => LIST_COL_DEFS.some((c) => c.key === k && !c.lock)));
} catch { /* ignore */ }

function applyRowHiddenCols(rowEl) {
  if (!rowEl) return;
  for (const cell of rowEl.children) {
    const k = cell.dataset && cell.dataset.col;
    if (k) cell.classList.toggle('col-hidden', hiddenColsSet.has(k));
  }
}

function saveHiddenCols() {
  try { localStorage.setItem(HIDDEN_COLS_KEY, JSON.stringify([...hiddenColsSet])); } catch { /* ignore */ }
}

const ELASTIC_COL_KEYS = new Set(['name', 'desc', 'path']);

function visibleColDefs() {
  return LIST_COL_DEFS.map((d, idx) => ({ d, idx })).filter(({ d }) => !hiddenColsSet.has(d.key));
}

function absorbingColIndex(visDefs) {
  for (let k = visDefs.length - 1; k >= 0; k--) {
    if (ELASTIC_COL_KEYS.has(visDefs[k].d.key)) return visDefs[k].idx;
  }
  return 2; // 'name' is locked visible
}

function syncColResizerTails() {
  if (!dom.listHeader) return;
  const visDefs = visibleColDefs();
  const lastVisIdx = visDefs.length ? visDefs[visDefs.length - 1].idx : COL_COUNT - 1;
  const cells = [...dom.listHeader.querySelectorAll('.col')];
  cells.forEach((cell, idx) => {
    const grip = cell.querySelector('.col-resizer');
    if (grip) grip.classList.toggle('tail', idx === lastVisIdx);
  });
}

function applyHiddenColsLayout() {
  if (dom.listHeader) {
    for (const cell of dom.listHeader.querySelectorAll('.col')) {
      const k = cell.dataset.col;
      if (k) cell.classList.toggle('col-hidden', hiddenColsSet.has(k));
    }
  }
  for (const rowEl of rowPool) applyRowHiddenCols(rowEl);
  syncColResizerTails();
  if (state.colWidths) fitColWidths();
  applyColWidths();
}

function toggleColVisibility(key) {
  const def = LIST_COL_DEFS.find((c) => c.key === key);
  if (!def || def.lock) return false;
  if (hiddenColsSet.has(key)) hiddenColsSet.delete(key);
  else hiddenColsSet.add(key);
  saveHiddenCols();
  applyHiddenColsLayout();
  return !hiddenColsSet.has(key);
}

// 侧栏宽度（需求 1：侧栏可以拖宽）。宽窗口 150~360，贴边面板里 100~240
const SIDE_MIN = 100;
const SIDE_MAX = 360;
const COL_GAP = 12; // 与 style.css 里 .row / .list-header 的 column-gap 保持一致
let colDrag = null;
let suppressHeaderClick = false;

function colMaxWidth(i, widths) {
  const cs = getComputedStyle(dom.listHeader);
  const inner = (dom.listHeader.clientWidth || 800) - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  const visDefs = visibleColDefs();
  const absorbIdx = absorbingColIndex(visDefs);
  const gaps = COL_GAP * Math.max(0, visDefs.length - 1);
  let others = 0;
  for (const { idx: j } of visDefs) {
    if (j === i) continue;
    if (j === absorbIdx) {
      others += COL_MIN[j];
    } else {
      others += Math.max(COL_MIN[j], Math.round(widths[j] || COL_MIN[j]));
    }
  }
  return Math.max(COL_MIN[i], Math.floor(inner - gaps - others));
}

function defaultColPx(idx) {
  const d = LIST_COL_DEFS[idx];
  if (!d) return 40;
  const m = String(d.def).match(/^(\d+)px$/);
  if (m) return Math.max(d.min, Number(m[1]));
  if (d.key === 'name') return 220;
  if (d.key === 'desc') return 140;
  if (d.key === 'path') return 160;
  return d.min;
}

function captureColWidths() {
  const cells = [...dom.listHeader.querySelectorAll('.col')];
  return cells.map((el, i) => {
    const key = LIST_COL_DEFS[i] && LIST_COL_DEFS[i].key;
    if (key && hiddenColsSet.has(key)) {
      return state.colWidths && Number.isFinite(state.colWidths[i])
        ? Math.max(COL_MIN[i], Math.round(state.colWidths[i]))
        : defaultColPx(i);
    }
    const w = Math.round(el.getBoundingClientRect().width);
    return Math.max(COL_MIN[i] || 28, w || defaultColPx(i));
  });
}

function applyColWidths() {
  const root = document.documentElement;
  if (window.innerWidth <= 820) {
    root.style.removeProperty('--cols');
    return;
  }
  const hasCustomW = Array.isArray(state.colWidths) && state.colWidths.length === COL_COUNT && Math.round(state.colWidths[2]) >= COL_MIN[2];
  const parts = [];
  const visDefs = visibleColDefs();
  const absorbIdx = absorbingColIndex(visDefs);
  for (let k = 0; k < visDefs.length; k++) {
    const { d, idx } = visDefs[k];
    if (hasCustomW) {
      const px = Math.max(COL_MIN[idx], Math.round(state.colWidths[idx] || defaultColPx(idx)));
      parts.push(idx === absorbIdx ? `minmax(${px}px, 1fr)` : `${px}px`);
    } else {
      // 3.5.0 永不强行把短固定列（格式/声道/位深等）拉成 1fr，只让弹性列（名称/描述/路径）吸收剩余宽度
      parts.push(d.def);
    }
  }
  root.style.setProperty('--cols', parts.join(' '));
}

function resetColWidths() {
  state.colWidths = null;
  hiddenColsSet.clear();
  saveHiddenCols();
  applyHiddenColsLayout();
  scheduleSave();
  toast('列宽与显示列已恢复默认');
}

function fitColWidths() {
  if (!state.colWidths || state.colWidths.length !== COL_COUNT) return false;
  const cs = getComputedStyle(dom.listHeader);
  const inner =
    (dom.listHeader.clientWidth || 0) - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
  if (!inner) return false;
  const visDefs = visibleColDefs();
  const gaps = COL_GAP * Math.max(0, visDefs.length - 1);
  let total = gaps;
  for (const { idx } of visDefs) total += Math.max(COL_MIN[idx], Math.round(state.colWidths[idx] || defaultColPx(idx)));
  let over = total - inner;
  if (over <= 0) return false;
  // 先收缩可见弹性列，再按从宽到窄收缩可见固定列
  const order = visDefs
    .map(({ d, idx }) => ({ idx, elastic: ELASTIC_COL_KEYS.has(d.key) ? 1 : 0, w: state.colWidths[idx] || defaultColPx(idx) }))
    .sort((a, b) => b.elastic - a.elastic || b.w - a.w)
    .map((x) => x.idx);
  for (const i of order) {
    if (over <= 0) break;
    const cur = Math.max(COL_MIN[i], Math.round(state.colWidths[i] || defaultColPx(i)));
    const room = Math.max(0, cur - COL_MIN[i]);
    const take = Math.min(room, over);
    if (take > 0) {
      state.colWidths[i] = cur - take;
      over -= take;
    }
  }
  return true;
}

/** 布局出来之后（以及窗口第一次真正绘制时）再校正一次列宽 */
function scheduleFitColWidths() {
  const run = () => {
    if (!state.colWidths) return;
    if (fitColWidths()) {
      applyColWidths();
      scheduleSave();
    }
  };
  requestAnimationFrame(run);
  setTimeout(run, 700);
  window.addEventListener('load', run, { once: true });
}

function setupColumnResize() {
  const cells = [...dom.listHeader.querySelectorAll('.col')];
  cells.forEach((cell, i) => {
    // 文字单独一个 span，updateHeaderCounts() 只改它，不会把把手一起清掉
    const label = document.createElement('span');
    label.className = 'col-text';
    label.textContent = cell.textContent;
    cell.replaceChildren(label);

    const isTail = i === cells.length - 1;
    const grip = document.createElement('span');
    grip.className = isTail ? 'col-resizer tail' : 'col-resizer';
    grip.title = '拖动调整列宽 · 双击恢复默认宽度';
    cell.appendChild(grip);

    grip.addEventListener('mousedown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      if (!state.colWidths) state.colWidths = captureColWidths();
      const visDefs = visibleColDefs();
      const absorbIdx = absorbingColIndex(visDefs);
      // 拖动前同步当前真实渲染宽（特别是弹性列），防止起拖瞬间跳变
      const curCellW = Math.round(cell.getBoundingClientRect().width);
      if (curCellW >= COL_MIN[i]) state.colWidths[i] = curCellW;
      colDrag = { i, x: e.clientX, w0: state.colWidths[i], absorbIdx };
      document.body.classList.add('col-resizing');
    });
    grip.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      resetColWidths();
    });
  });
  syncColResizerTails();

  window.addEventListener('mousemove', (e) => {
    if (!colDrag) return;
    const dx = e.clientX - colDrag.x;
    const i = colDrag.i;
    const max = colMaxWidth(i, state.colWidths);
    const nextW = Math.max(COL_MIN[i], Math.min(max, Math.round(colDrag.w0 + dx)));
    // 若拖动的是吸收列自身（例如隐藏了描述/路径后拖名称列），则反向调节右侧相邻可见列或保留自由宽度
    state.colWidths[i] = nextW;
    if (colDrag.absorbIdx !== i) {
      // 确保吸收列不会把总宽撑爆容器
      const cs = getComputedStyle(dom.listHeader);
      const inner = (dom.listHeader.clientWidth || 800) - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
      const visDefs = visibleColDefs();
      const gaps = COL_GAP * Math.max(0, visDefs.length - 1);
      let used = gaps;
      for (const { idx: j } of visDefs) if (j !== colDrag.absorbIdx) used += Math.max(COL_MIN[j], Math.round(state.colWidths[j] || defaultColPx(j)));
      state.colWidths[colDrag.absorbIdx] = Math.max(COL_MIN[colDrag.absorbIdx], Math.min(state.colWidths[colDrag.absorbIdx], Math.floor(inner - used)));
    }
    applyColWidths();
  });

  window.addEventListener('mouseup', () => {
    if (!colDrag) return;
    const moved = Math.abs(state.colWidths[colDrag.i] - colDrag.w0) > 1;
    colDrag = null;
    document.body.classList.remove('col-resizing');
    // 松手后浏览器还会补一个 click：刚拖过列宽就不该顺手把列表排序切了
    if (moved) {
      suppressHeaderClick = true;
      setTimeout(() => { suppressHeaderClick = false; }, 0);
      scheduleSave();
    }
  });

  // 窗口变窄时把列宽收回容器内，否则右侧列会被裁掉
  window.addEventListener('resize', () => {
    if (!state.colWidths) return;
    const shrank = fitColWidths();
    applyColWidths();
    if (shrank) scheduleSave();
  });
}

// ---------------------------------------------------------------------------
// Analysis
//
// 两段式：
//   probe —— 只读文件头（时长/采样率/声道/位深/标签），单个 2~7 ms，导入后
//            整库跑一遍也不疼，列表立刻有信息；
//   peaks —— 波形包络，得把整段音频读一遍（250 MB ≈ 0.7 s），只在真正要看
//            波形 / 算指纹时才做，而且主进程放到工作线程里算。
// 早先一步到位：9000 条素材 = 读 100 GB + 每条留最多 1.6 MB 峰值在内存里，
// 于是「导入卡半天，导入完还卡」。
// ---------------------------------------------------------------------------
const analysisQueue = [];
const analysisSet = new Set();
let analysisActive = 0;
function maxAnalysisConcurrency() {
  return (state.perf && state.perf.lowSpec) ? 2 : 6;
}

// 峰值只给最近看过的几条留着，别的算完就丢（.bin 缓存还在，回来时秒开）
const PEAKS_KEEP = 8;
const peaksOrder = [];
const peaksInflight = new Map();

/** 3.6.1 规范化大库条目引用：确保任何入口（AI 检索 / 历史恢复 / 列表点击）始终与 state.byPath 指向同一份 live 实例 */
function resolveLiveItem(it) {
  if (!it || !it.path) return it;
  const live = state.byPath.get(it.path);
  if (!live) {
    state.byPath.set(it.path, it);
    return it;
  }
  if (live !== it) {
    if (it.meta && (!live.meta || !live.meta.duration || !live.meta.container)) {
      live.meta = { ...(it.meta || {}), ...(live.meta || {}) };
    }
    if (it.size && !live.size) live.size = it.size;
    if (it.mtimeMs && !live.mtimeMs) live.mtimeMs = it.mtimeMs;
    if (it.peaks && !live.peaks) {
      live.peaks = it.peaks;
      live.peaksState = 'ready';
    }
    if (it.analysis === 'ready' && live.analysis !== 'ready') live.analysis = 'ready';
    if (it.playPath && it.playPath !== it.path && !live.playPath) live.playPath = it.playPath;
  }
  return live;
}

function requestAnalysis(it, priority = false) {
  it = resolveLiveItem(it);
  if (!it || it.analysis === 'ready' || it.analysis === 'failed') return;
  if (priority) {
    // 3.6.0 用户点击试听：即使该条目已被慢速滚屏批次标为 loading，也立即走直通高优通道秒出元数据！
    if (it._prioProbeInflight) return;
    it._prioProbeInflight = true;
    it.analysis = 'loading';
    runAnalysis(it, true).finally(() => { it._prioProbeInflight = false; });
    return;
  }
  if (it.analysis === 'loading') return;
  if (analysisSet.has(it.path)) return;
  analysisSet.add(it.path);
  it.analysis = 'loading';
  analysisQueue.push(it);
  pumpAnalysis();
}

function pumpAnalysis() {
  const cap = maxAnalysisConcurrency();
  while (analysisActive < cap && analysisQueue.length) {
    const it = analysisQueue.shift();
    analysisActive++;
    runAnalysis(it, false).finally(() => {
      analysisActive--;
      pumpAnalysis();
    });
  }
}

function probeProgress() {
  const total = state.items.length;
  if (!total) return null;
  const waiting = analysisQueue.length + analysisActive;
  if (!waiting) return null;
  let known = 0;
  for (const it of state.items) if (it.meta && it.meta.duration) known++;
  return { known, total, waiting };
}

async function runAnalysis(it, priority = false) {
  let res;
  try {
    res = await sb.invoke('audio:probe', priority ? { path: it.path, priority: true } : it.path);
  } catch (err) {
    res = { ok: false, reason: String(err) };
  }

  analysisSet.delete(it.path);

  if (!res || res.ok === false) {
    if (res && res.reason === 'timeout' && (it._probeRetries || 0) < 3) {
      it._probeRetries = (it._probeRetries || 0) + 1;
      it.analysis = 'idle';
      scheduleRender();
      setTimeout(() => {
        if (it.analysis === 'idle' && !it.missing) requestAnalysis(it, state.currentPath === it.path);
      }, 600 * it._probeRetries);
      return;
    }
    it.analysis = 'failed';
    if (res && res.reason === 'missing') it.missing = true;
    if (res && res.meta) it.meta = { ...(it.meta || {}), ...res.meta };
    if (res && res.reason && res.reason !== 'missing' && res.reason !== 'timeout') {
      it.playable = false;
    }
    scheduleRender();
    scheduleStats();
    return;
  }

  const live = state.byPath.get(it.path) || it;
  const targets = live !== it ? [it, live] : [it];
  for (const t of targets) {
    t.meta = { ...(t.meta || {}), ...(res.meta || {}) };
    // 3.6.0 同步回写文件大小、mtime 与音频载荷指纹，彻底修复大库极速导入后「大小」列永久显示 —
    if (res.meta) {
      if (Number(res.meta.size) > 0) t.size = Number(res.meta.size);
      if (Number(res.meta.mtimeMs) > 0) t.mtimeMs = Number(res.meta.mtimeMs);
      if (res.meta.audioSig) t.audioSig = res.meta.audioSig;
    }
    if (res.playPath && res.playPath !== t.path) {
      t.transcodePath = res.playPath;
      if (!isUserRenderedPath(t, t.playPath)) t.playPath = res.playPath;
    }
    t.needsTranscode = !!res.needsTranscode || /\.(aif|aiff|aifc)$/i.test(t.path || '');
    t.analysis = 'ready';
    t._probeRetries = 0;
    rebuildHaystack(t);
  }
  if (state.currentPath === live.path && state.byPath.get(live.path) !== live) state.byPath.set(live.path, live);
  pendingDirtyPaths.add(live.path);
  pendingDirtyItems.set(live.path, live);
  if (state.megaMode) scheduleSave();
  if (typeof patchAiRowMeta === 'function') patchAiRowMeta(live.path);

  scheduleRender();
  scheduleStats();
  // 正在看的这条：顺手把波形也取过来（进视口时已经排过队，这里不重复）
  if (state.currentPath === live.path) {
    ensurePeaks(live);
    refreshWaveIfCurrent(live);
  }
}

/**
 * 取波形峰值。命中内存/磁盘缓存都很快；第一次要读整段音频，所以只对
 * 「当前选中 / 要播 / 要算相似度」的素材调用。
 */
function ensurePeaks(it) {
  it = resolveLiveItem(it);
  if (!it || it.missing) return Promise.resolve(null);
  const needPlayWav = needsNativePlayTranscode(it) && (!it.playPath || it.playPath === it.path);
  if (it.peaks && it.peaks.data && !needPlayWav) {
    touchPeaks(it);
    return Promise.resolve(it.peaks);
  }
  const inflight = peaksInflight.get(it.path);
  if (inflight) return inflight;

  // 注意顺序：先把状态和 inflight 登记好，再去刷新面板。
  // 反过来的话 refreshWaveIfCurrent → updateWavePanel → ensurePeaks 会查不到 inflight，
  // 于是无限递归（RangeError: Maximum call stack size exceeded），整个界面卡死。
  it.peaksState = 'loading';

  let job = null;
  job = (async () => {
    let res;
    try {
      res = await sb.invoke('audio:peaks', it.path);
    } catch (err) {
      res = { ok: false, reason: String(err) };
    }
    const live = state.byPath.get(it.path) || it;
    const targets = live !== it ? [it, live] : [it];
    if (!res || res.ok === false) {
      if (peaksInflight.get(it.path) === job) peaksInflight.delete(it.path);
      if (res && res.reason === 'superseded') {
        // 3.6.1 先移除 inflight 再决定是否自动补拉，根治 superseded 后波形永久卡在「正在解析波形…」
        for (const t of targets) t.peaksState = 'idle';
        if (state.currentPath === it.path && !live.peaks) {
          setTimeout(() => {
            const cur = state.byPath.get(it.path) || live;
            if (state.currentPath === it.path && cur && !cur.peaks && !peaksInflight.has(it.path)) {
              ensurePeaks(cur);
            }
          }, 40);
        }
        refreshWaveIfCurrent(live);
        return null;
      }
      if (state.currentPath === it.path && !live._peakRetried && res?.reason !== 'missing' && res?.reason !== 'unsupported') {
        live._peakRetried = true;
        for (const t of targets) t.peaksState = 'idle';
        setTimeout(() => {
          const cur = state.byPath.get(it.path) || live;
          if (state.currentPath === it.path && cur && !cur.peaks && !peaksInflight.has(it.path)) ensurePeaks(cur);
        }, 260);
        refreshWaveIfCurrent(live);
        return null;
      }
      for (const t of targets) t.peaksState = 'failed';
      refreshWaveIfCurrent(live);
      return null;
    }
    live._peakRetried = false;
    if (res.meta) {
      for (const t of targets) {
        const prev = t.meta || {};
        t.meta = {
          ...res.meta,
          ...prev,
          container: prev.container || res.meta.container || '',
          codec: prev.codec || res.meta.codec || '',
          isBWF: prev.isBWF || res.meta.isBWF || false,
          channelLayout: prev.channelLayout || res.meta.channelLayout || null,
          duration: prev.duration || res.meta.duration || 0,
          channels: prev.channels || res.meta.channels || 0,
          sampleRate: prev.sampleRate || res.meta.sampleRate || 0,
          bitDepth: prev.bitDepth || res.meta.bitDepth || 0,
          size: prev.size || res.meta.size || 0,
          mtimeMs: prev.mtimeMs || res.meta.mtimeMs || 0
        };
        if (!t.size && Number(res.meta.size) > 0) t.size = Number(res.meta.size);
        if (!t.mtimeMs && Number(res.meta.mtimeMs) > 0) t.mtimeMs = Number(res.meta.mtimeMs);
      }
      if (typeof patchAiRowMeta === 'function') patchAiRowMeta(live.path);
    }
    if (res.playPath && res.playPath !== it.path) {
      for (const t of targets) {
        t.transcodePath = res.playPath;
        if (!isUserRenderedPath(t, t.playPath)) t.playPath = res.playPath;
      }
    }
    if (res.kind === 'browser' && !(res.peaks && res.peaks.data)) {
      for (const t of targets) t.peaksState = 'pending';
      refreshWaveIfCurrent(live);
      try {
        await computeBrowserPeaks(live);
        if (live !== it && live.peaks) { it.peaks = live.peaks; it.peaksState = 'ready'; }
      } catch {
        for (const t of targets) t.peaksState = 'failed';
      }
      refreshWaveIfCurrent(live);
      return live.peaks || null;
    }
    if (res.peaks && res.peaks.data) {
      for (const t of targets) {
        t.peaks = res.peaks;
        t.peaksState = 'ready';
      }
      if (state.currentPath === live.path && state.byPath.get(live.path) !== live) state.byPath.set(live.path, live);
      ensureFingerprint(live);
      touchPeaks(live);
      scheduleRender();
      scheduleStats();
      refreshWaveIfCurrent(live);
      if (state.currentPath === live.path && state.skipSilence && !trimmableClip(live)) {
        const sk = getLeadingSilenceOffset(live);
        player.setSilenceOffset(sk);
        if (sk > 0.025 && state.playing && !player.paused && (player.currentTime || 0) < sk - 0.015) {
          player.seek(sk);
        }
      }
      return live.peaks;
    }
    for (const t of targets) t.peaksState = 'failed';
    refreshWaveIfCurrent(live);
    return null;
  })().finally(() => {
    if (peaksInflight.get(it.path) === job) peaksInflight.delete(it.path);
  });

  peaksInflight.set(it.path, job);
  refreshWaveIfCurrent(it);
  return job;
}

function touchPeaks(it) {
  const i = peaksOrder.indexOf(it.path);
  if (i >= 0) peaksOrder.splice(i, 1);
  peaksOrder.push(it.path);
  trimPeaksMemory();
}

function trimPeaksMemory() {
  if (peaksOrder.length <= PEAKS_KEEP) return;
  const keep = new Set([state.currentPath].filter(Boolean));
  for (let i = 0; i < peaksOrder.length && peaksOrder.length > PEAKS_KEEP;) {
    const p = peaksOrder[i];
    if (keep.has(p)) { i++; continue; }
    peaksOrder.splice(i, 1);
    const it = state.byPath.get(p);
    if (it && it.path !== state.currentPath) {
      it.peaks = null;
      if (it.peaksState === 'ready') it.peaksState = 'idle';
    }
  }
}


async function computeBrowserPeaks(it) {
  const url = audioUrl(it.playPath || it.path);
  const res = await fetch(url);
  if (!res.ok) throw new Error('fetch failed');
  const buf = await res.arrayBuffer();
  const audioBuf = await player.ctx.decodeAudioData(buf);
  if (!it.meta || !it.meta.duration) {
    it.meta = { ...(it.meta || {}), duration: audioBuf.duration, sampleRate: audioBuf.sampleRate, channels: audioBuf.numberOfChannels };
  } else {
    it.meta = {
      ...it.meta,
      duration: it.meta.duration || audioBuf.duration,
      sampleRate: it.meta.sampleRate || audioBuf.sampleRate,
      channels: it.meta.channels || audioBuf.numberOfChannels
    };
  }
  const peaks = await peaksFromAudioBufferAsync(audioBuf);
  if (it.meta && it.meta.channelLayout) peaks.layout = it.meta.channelLayout;
  it.peaks = peaks;
  it.peaksState = 'ready';
  ensureFingerprint(it);
  scheduleRender();
  scheduleStats();
  refreshWaveIfCurrent(it);
  // 2.8.0 异步落盘波形峰值缓存，重启后秒出波形不再重复解码
  sb.invoke('audio:peaks-put', {
    path: it.path,
    peaks: {
      binsPerSecond: peaks.binsPerSecond,
      channels: peaks.channels,
      bins: peaks.bins,
      zcr: peaks.zcr || null,
      layout: peaks.layout || null,
      data: peaks.data
    }
  }).catch(() => {});
}

async function peaksFromAudioBufferAsync(audioBuf) {
  const chCount = Math.min(8, audioBuf.numberOfChannels);
  const duration = audioBuf.duration;
  const binsPerSecond = 320;
  const bins = Math.max(1, Math.min(400000, Math.ceil(duration * binsPerSecond)));
  const framesPerBin = audioBuf.length / bins;
  const data = new Int16Array(bins * chCount * 2);

  // 过零率轮廓：64 段，配合包络做相似度判断（见 computeFingerprint）。
  const zcrBins = Math.min(64, Math.max(1, bins));
  const zcrCross = new Float64Array(zcrBins);
  const zcrFrames = new Float64Array(zcrBins);
  const segFrames = Math.max(1, audioBuf.length / zcrBins);
  const lastSign = new Int8Array(chCount);
  const shouldYield = audioBuf.length > 300000;
  let lastYieldAt = performance.now();

  for (let c = 0; c < chCount; c++) {
    const chData = audioBuf.getChannelData(c);
    for (let b = 0; b < bins; b++) {
      const s = Math.floor(b * framesPerBin);
      let e = Math.floor((b + 1) * framesPerBin);
      if (e <= s) e = s + 1;
      if (e > chData.length) e = chData.length;
      let lo = 1, hi = -1;
      for (let i = s; i < e; i++) {
        const v = chData[i];
        if (v < lo) lo = v;
        if (v > hi) hi = v;

        let zi = (i / segFrames) | 0;
        if (zi >= zcrBins) zi = zcrBins - 1;
        if (c === 0) zcrFrames[zi] += 1;
        const sign = v > 0 ? 1 : v < 0 ? -1 : 0;
        if (sign !== 0) {
          if (lastSign[c] !== 0 && sign !== lastSign[c]) zcrCross[zi] += 1;
          lastSign[c] = sign;
        }
      }
      if (lo > hi) { lo = 0; hi = 0; }
      const o = (b * chCount + c) * 2;
      data[o] = Math.max(-32768, Math.min(32767, Math.round(lo * 32767)));
      data[o + 1] = Math.max(-32768, Math.min(32767, Math.round(hi * 32767)));
      // 3.5.0 长音频（如 2 分钟 FLAC）每 12ms 让出主线程一次，防止信息面板/列表滚轮冻结
      if (shouldYield && (b & 511) === 511 && (performance.now() - lastYieldAt) > 12) {
        await new Promise((r) => setTimeout(r, 0));
        lastYieldAt = performance.now();
      }
    }
  }

  const zcr = new Array(zcrBins);
  for (let i = 0; i < zcrBins; i++) {
    const denom = zcrFrames[i] * chCount;
    zcr[i] = denom > 0 ? Math.min(1, zcrCross[i] / denom) : 0;
  }

  return { binsPerSecond, channels: chCount, bins, data, zcr, layout: channelLayoutForCount(chCount) };
}

// ---------------------------------------------------------------------------
// Waveform fingerprint (similarity search)
// ---------------------------------------------------------------------------
// 64 列归一化包络 + 峰值哈希。包络只描述"响度随时间的走向"，所以同一素材的
// 不同采样率/位深版本、同一段的单声道/立体声版本都会落在同一个指纹附近；
// 峰值哈希逐 bin 比对，用来认出内容完全相同的文件。
const FP_BINS = 64;

function computeFingerprint(peaks) {
  if (!peaks || !peaks.data || !peaks.bins) return null;
  const bins = peaks.bins;
  const chCount = Math.max(1, Math.min(2, peaks.channels || 1));
  const per = Math.max(1, bins / FP_BINS);
  const out = new Array(FP_BINS).fill(0);
  for (let c = 0; c < chCount; c++) {
    for (let i = 0; i < FP_BINS; i++) {
      const b0 = Math.floor(i * per);
      let b1 = Math.floor((i + 1) * per);
      if (b1 <= b0) b1 = b0 + 1;
      if (b1 > bins) b1 = bins;
      let peak = 0;
      for (let b = b0; b < b1; b++) {
        const o = (b * chCount + c) * 2;
        const mn = Math.abs(peaks.data[o]);
        const mx = Math.abs(peaks.data[o + 1]);
        if (mn > peak) peak = mn;
        if (mx > peak) peak = mx;
      }
      out[i] += peak / 32767;
    }
  }
  let norm = 0;
  for (let i = 0; i < FP_BINS; i++) {
    out[i] /= chCount;
    norm += out[i] * out[i];
  }
  norm = Math.sqrt(norm);
  if (!norm) return null;
  return out.map((v) => Math.round((v / norm) * 10000) / 10000);
}

function fingerprintHash(peaks) {
  if (!peaks || !peaks.data) return null;
  const d = peaks.data;
  let h = 0x811c9dc5;
  for (let i = 0; i < d.length; i++) {
    h ^= d[i] & 0xffff;
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return `${d.length.toString(16)}-${h.toString(16)}`;
}

function ensureFingerprint(it) {
  if (!it || !it.peaks || !it.peaks.data) return;
  if (Array.isArray(it.peaks.zcr) && it.peaks.zcr.length) it.zcr = it.peaks.zcr;
  if (!it.fp) {
    const fp = computeFingerprint(it.peaks);
    if (fp) {
      it.fp = fp;
      it.fpHash = fingerprintHash(it.peaks);
      scheduleSave();
      // 「相似波形」面板开着的时候，算出一条就刷新一次，让结果逐步补全
      if (similarTargetPath) scheduleSimilarRender();
    }
  } else if (!it.fpHash) {
    it.fpHash = fingerprintHash(it.peaks);
  }
}

let similarRerenderTimer = 0;
function scheduleSimilarRender() {
  if (!similarTargetPath || similarRerenderTimer) return;
  if (studioSpectralCtl) return;
  similarRerenderTimer = setTimeout(() => {
    similarRerenderTimer = 0;
    if (!similarTargetPath) return;
    if (dom.similarPanel.classList.contains('hidden')) return;
    renderSimilarPanel();
  }, 160);
}

function itemDuration(it) {
  return (it.meta && it.meta.duration) || (it.peaks ? it.peaks.bins / (it.peaks.binsPerSecond || 320) : 0);
}

/** 0..1，1 = 波形完全一致（包络 + 过零率 + 时长都吻合）。 */
function similarityScore(a, b) {
  if (!a || !b || !a.fp || !b.fp) return 0;
  let dot = 0;
  const n = Math.min(a.fp.length, b.fp.length);
  for (let i = 0; i < n; i++) dot += a.fp[i] * b.fp[i];
  const env = Math.max(0, Math.min(1, dot));

  // 过零率轮廓差异：同一包络但音高/亮度不同的素材会在这里掉分。
  // 用相对差（差值 / 两侧平均水平）而不是绝对差，否则安静段的微小差别
  // 会被当成噪声吃掉，两段完全不同的音色也会显示成 99%。
  let tone = 1;
  if (Array.isArray(a.zcr) && Array.isArray(b.zcr) && a.zcr.length && a.zcr.length === b.zcr.length) {
    let diff = 0;
    let sum = 0;
    for (let i = 0; i < a.zcr.length; i++) {
      const x = a.zcr[i] || 0;
      const y = b.zcr[i] || 0;
      diff += Math.abs(x - y);
      sum += Math.abs(x) + Math.abs(y);
    }
    tone = sum > 1e-6 ? Math.max(0, 1 - diff / sum) : 1;
  }

  let score = env * 0.62 + tone * 0.38;

  const da = itemDuration(a);
  const db = itemDuration(b);
  if (da > 0 && db > 0) {
    const ratio = Math.min(da, db) / Math.max(da, db);
    // 时长差一倍左右仍然该算相似（剪辑版本），差太多才压分。
    score *= 0.45 + 0.55 * Math.pow(ratio, 0.5);
  }
  return Math.max(0, Math.min(1, score));
}

function similarCandidates(target) {
  const out = [];
  let pending = 0;
  for (const it of state.items) {
    if (it.path === target.path || it.missing) continue;
    if (!it.fp && it.peaks) ensureFingerprint(it);
    if (!it.fp) {
      pending++;
      continue;
    }
    const score = similarityScore(target, it);
    out.push({ it, score, same: !!(target.fpHash && it.fpHash && target.fpHash === it.fpHash) });
  }
  out.sort((x, y) => (y.same - x.same) || (y.score - x.score));
  return { list: out, pending };
}

let similarTargetPath = null;

function openSimilarPanel(it) {
  if (!it) return;
  similarTargetPath = it.path;
  closeOtherDrawers('similar');
  dom.similarPanel.classList.remove('hidden');
  dom.similarScrim.classList.remove('hidden');
  if (studioSpectralCtl) {
    void studioSpectralCtl.render(it.path);
  } else {
    if (!it.fp) { if (it.peaks) ensureFingerprint(it); else ensurePeaks(it); }
    renderSimilarPanel();
  }
  if (typeof xyPad !== 'undefined' && xyPad.open) requestAnimationFrame(() => xyLayout());
}

function closeSimilarPanel() {
  similarTargetPath = null;
  if (studioSpectralCtl) studioSpectralCtl.clearTarget();
  dom.similarPanel.classList.add('hidden');
  dom.similarScrim.classList.add('hidden');
  if (typeof xyPad !== 'undefined' && xyPad.open) requestAnimationFrame(() => xyLayout());
}

function toggleSimilarPanel() {
  if (similarTargetPath) { closeSimilarPanel(); return; }
  const it = state.byPath.get(state.currentPath) ||
             (state.selection.size === 1 ? state.byPath.get([...state.selection][0]) : null);
  if (!it) { toast('先选中一个音频'); return; }
  openSimilarPanel(it);
}

function renderSimilarPanel() {
  if (studioSpectralCtl && similarTargetPath) { void studioSpectralCtl.render(similarTargetPath); return; }
  const target = similarTargetPath ? state.byPath.get(similarTargetPath) : null;
  if (!target) { closeSimilarPanel(); return; }
  const body = dom.similarBody;
  body.replaceChildren();
  dom.similarTitle.textContent = '频谱相似检索';

  const head = document.createElement('div');
  head.className = 'sim-head';
  const name = document.createElement('div');
  name.className = 'sim-target';
  name.textContent = target.name;
  name.title = target.path;
  head.appendChild(name);
  const dur = document.createElement('div');
  dur.className = 'setting-desc';
  dur.textContent = `比对对象：${fmtTC(itemDuration(target))}`;
  head.appendChild(dur);
  body.appendChild(head);

  const { list, pending } = similarCandidates(target);
  const top = list.slice(0, 40);

  if (!top.length) {
    const p = document.createElement('p');
    p.className = 'setting-desc';
    p.textContent = pending
      ? '资料库里还没有别的波形指纹，正在分析…'
      : '资料库里没有别的音频可以比对。';
    body.appendChild(p);
  } else {
    const wrap = document.createElement('div');
    wrap.className = 'sim-list';
    top.forEach((m, i) => {
      const row = document.createElement('div');
      row.className = 'sim-row' + (m.same ? ' same' : '') + (m.score > 0.9 ? ' close' : '');
      row.dataset.path = m.it.path;
      row.title = m.it.path;

      const rank = document.createElement('span');
      rank.className = 'sim-rank';
      rank.textContent = String(i + 1);

      const nm = document.createElement('span');
      nm.className = 'sim-name';
      nm.textContent = m.it.name;

      const dm = document.createElement('span');
      dm.className = 'sim-dur';
      dm.textContent = fmtDur(itemDuration(m.it));

      const bar = document.createElement('span');
      bar.className = 'sim-bar';
      const fill = document.createElement('i');
      fill.style.width = Math.round(m.score * 100) + '%';
      bar.appendChild(fill);

      const sc = document.createElement('span');
      sc.className = 'sim-score';
      sc.textContent = String(Math.round(m.score * 100));

      row.append(rank, nm, dm, bar, sc);
      if (m.same) {
        const tag = document.createElement('span');
        tag.className = 'sim-tag';
        tag.textContent = '相同';
        row.appendChild(tag);
      }
      row.addEventListener('click', () => {
        const it = state.byPath.get(m.it.path);
        if (!it) return;
        state.selection.clear();
        state.selection.add(it.path);
        state.focusPath = it.path;
        selectItem(it, { play: true });
        scheduleRender();
      });
      wrap.appendChild(row);
    });
    body.appendChild(wrap);

    const legend = document.createElement('p');
    legend.className = 'setting-desc';
    legend.textContent = '按 64 段响度包络的相似度排序（含时长权重）。数值 100 = 波形走向完全一致。'
      + (pending ? ` 还有 ${pending} 条音频尚未分析出波形，分析完会自动出现。` : '');
    body.appendChild(legend);
  }

  if (pending) {
    // 给没算过波形的项目排上队，面板下次打开就能看到它们。
    let n = 0;
    for (const it of state.items) {
      if (n >= 24) break;
      if (it.path !== target.path && !it.fp && !it.missing && it.analysis !== 'failed') {
        ensurePeaks(it);
        n++;
      }
    }
  }
}

function kickVisibleAnalysis(rows, first, last) {
  const cap = (state.perf && state.perf.lowSpec) ? 20 : 36;
  const limit = Math.min(last, first + cap);
  for (let i = first; i < limit; i++) {
    const it = rows[i];
    if (it && it.analysis === 'idle') requestAnalysis(it);
  }
}

// 3.5.0 / 3.6.0 大库模式（megaMode）视口元数据批量秒探：
// 滚屏即取消过时离屏批次、6条小批渐进秒刷、跳过 3 次随机寻道 audioSig（提速 4×）
const megaProbeInflight = new Set();
let megaProbeTimer = null;
let megaProbePendingRange = null;
let megaLastVisibleRange = null;
let megaProbeGen = 0;

function kickVisibleMegaAnalysis(first, last) {
  megaLastVisibleRange = { first, last };
  megaProbePendingRange = { first, last };
  megaProbeGen++;
  if (megaProbeTimer) return;
  megaProbeTimer = setTimeout(() => {
    megaProbeTimer = null;
    const rng = megaProbePendingRange;
    const myGen = megaProbeGen;
    megaProbePendingRange = null;
    if (!state.megaMode || !rng) return;
    const todo = [];
    for (let i = rng.first; i < rng.last; i++) {
      const it = getMegaRow(i);
      if (!it || !it.path || it.missing) continue;
      if (it.analysis === 'loading' || it.analysis === 'failed') continue;
      const hasMeta = !!(it.meta && Number(it.meta.duration) > 0 && Number(it.meta.sampleRate) > 0 && Number(it.size || it.meta.size) > 0);
      if (it.analysis === 'ready' && hasMeta) continue;
      if (megaProbeInflight.has(it.path)) continue;
      megaProbeInflight.add(it.path);
      it.analysis = 'loading';
      if (it.path === state.currentPath || it.path === state.focusPath) todo.unshift(it);
      else todo.push(it);
    }
    if (!todo.length) return;
    // 6 条小批渐进刷屏：~120ms 即出首批元数据，滚走后立刻中止离屏批次
    const CHUNK = (state.perf && state.perf.lowSpec) ? 4 : 6;
    const runChunks = async () => {
      let dirty = 0;
      let hadTimeout = false;
      for (let off = 0; off < todo.length; off += CHUNK) {
        const slice = todo.slice(off, off + CHUNK);
        if (myGen !== megaProbeGen) {
          // 用户已滚动到新位置：把尚未探测的离屏项立刻退回 idle，零浪费磁盘带宽
          for (let j = off; j < todo.length; j++) {
            const stale = todo[j];
            megaProbeInflight.delete(stale.path);
            if (stale.analysis === 'loading') stale.analysis = 'idle';
          }
          break;
        }
        const paths = slice.map((x) => x.path);
        let results = null;
        try {
          results = await sb.invoke('audio:probe-batch', { paths, fast: true });
        } catch {
          for (const it of slice) {
            megaProbeInflight.delete(it.path);
            if (it.analysis === 'loading') it.analysis = 'idle';
          }
          continue;
        }
        for (let i = 0; i < slice.length; i++) {
          const orig = slice[i];
          megaProbeInflight.delete(orig.path);
          const live = state.byPath.get(orig.path) || orig;
          const targets = live !== orig ? [orig, live] : [orig];
          const res = Array.isArray(results) ? results[i] : null;
          if (!res || res.ok === false) {
            if (res && res.reason === 'timeout' && (live._probeRetries || 0) < 3) {
              live._probeRetries = (live._probeRetries || 0) + 1;
              for (const it of targets) it.analysis = 'idle';
              hadTimeout = true;
              continue;
            }
            for (const it of targets) {
              it.analysis = 'failed';
              if (res && res.reason === 'missing') it.missing = true;
              if (res && res.meta) it.meta = { ...(it.meta || {}), ...res.meta };
              if (res && res.reason && res.reason !== 'missing' && res.reason !== 'timeout') it.playable = false;
            }
            if (res && res.reason === 'missing') {
              pendingDirtyPaths.add(live.path);
              pendingDirtyItems.set(live.path, live);
              dirty++;
            }
            continue;
          }
          for (const it of targets) {
            it.meta = { ...(it.meta || {}), ...(res.meta || {}) };
            if (res.meta) {
              if (Number(res.meta.size) > 0) it.size = Number(res.meta.size);
              if (Number(res.meta.mtimeMs) > 0) it.mtimeMs = Number(res.meta.mtimeMs);
              if (res.meta.audioSig) it.audioSig = res.meta.audioSig;
            }
            if (res.playPath && res.playPath !== it.path) {
              it.transcodePath = res.playPath;
              if (!isUserRenderedPath(it, it.playPath)) it.playPath = res.playPath;
            }
            it.needsTranscode = !!res.needsTranscode || /\.(aif|aiff|aifc)$/i.test(it.path || '');
            it.analysis = 'ready';
            it._probeRetries = 0;
            rebuildHaystack(it);
          }
          pendingDirtyPaths.add(live.path);
          pendingDirtyItems.set(live.path, live);
          dirty++;
          if (state.currentPath === live.path) {
            ensurePeaks(live);
            refreshWaveIfCurrent(live);
          }
        }
        scheduleRender();
      }
      scheduleStats();
      if (dirty > 0) scheduleSave();
      if (hadTimeout && megaLastVisibleRange && myGen === megaProbeGen) {
        setTimeout(() => {
          if (state.megaMode && megaLastVisibleRange) {
            kickVisibleMegaAnalysis(megaLastVisibleRange.first, megaLastVisibleRange.last);
          }
        }, 900);
      }
    };
    void runChunks();
  }, 20);
}

// 3.6.0 大库空闲后台静默元数据补齐器（仅在未导入/未播放/未算波形时温和补齐「待分析」条目，不抢磁盘不卡界面）
let idleMetaTimer = null;
let idleMetaRunning = false;
function startIdleMetaBackfill() {
  if (idleMetaTimer) return;
  const tick = async () => {
    const delay = (state.perf && state.perf.lowSpec) ? 3200 : 1400;
    if (!libraryReady || !state.megaMode || idleMetaRunning) {
      idleMetaTimer = setTimeout(tick, delay);
      return;
    }
    const busy = state.playing || state.loading || peaksInflight.size > 0 || megaProbeInflight.size > 0
      || (studioImportMgr && studioImportMgr.isImporting && studioImportMgr.isImporting());
    if (busy) {
      idleMetaTimer = setTimeout(tick, delay);
      return;
    }
    idleMetaRunning = true;
    let didWork = false;
    try {
      const batchN = (state.perf && state.perf.lowSpec) ? 6 : 12;
      const r = await sb.invoke('library:unanalyzed-paths', { limit: batchN }).catch(() => null);
      const paths = (r && r.ok && Array.isArray(r.paths)) ? r.paths : [];
      if (paths.length) {
        await hydratePathsFromDb(paths);
        const results = await sb.invoke('audio:probe-batch', { paths, withSig: true }).catch(() => null);
        if (Array.isArray(results)) {
          let dirty = 0;
          for (let i = 0; i < paths.length; i++) {
            const p = paths[i];
            const it = state.byPath.get(p);
            const res = results[i];
            if (!it || !res) continue;
            if (res.ok === false) {
              if (res.reason === 'missing') {
                it.missing = true;
                pendingDirtyPaths.add(p);
                pendingDirtyItems.set(p, it);
                dirty++;
              }
              continue;
            }
            it.meta = { ...(it.meta || {}), ...(res.meta || {}) };
            if (res.meta) {
              if (Number(res.meta.size) > 0) it.size = Number(res.meta.size);
              if (Number(res.meta.mtimeMs) > 0) it.mtimeMs = Number(res.meta.mtimeMs);
              if (res.meta.audioSig) it.audioSig = res.meta.audioSig;
            }
            it.analysis = 'ready';
            rebuildHaystack(it);
            pendingDirtyPaths.add(p);
            pendingDirtyItems.set(p, it);
            dirty++;
          }
          if (dirty > 0) {
            didWork = true;
            await flushDirtyDbChunk(false, { writeKv: false });
            scheduleRender();
            if (Math.random() < 0.25) void refreshMegaStats();
          }
        }
      }
    } catch { /* ignore */ }
    idleMetaRunning = false;
    idleMetaTimer = setTimeout(tick, didWork ? delay : 8000);
  };
  idleMetaTimer = setTimeout(tick, 3500);
}

// ---------------------------------------------------------------------------
// Playback
// ---------------------------------------------------------------------------
function audioUrl(p) {
  return `snd://app/audio?p=${encodeURIComponent(p)}`;
}

function refreshWaveIfCurrent(it) {
  if (state.currentPath !== it.path) return;
  updateWavePanel();
}

async function selectItem(it, { play = true } = {}) {
  it = resolveLiveItem(it);
  if (!it) return;
  state.focusPath = it.path;
  if (!state.selection.has(it.path)) {
    state.selection.clear();
    state.selection.add(it.path);
  }
  scheduleRender();

  if (play) await playItem(it);
  else {
    // 选中但不播（导出后用 play:false 定位、从 AI 结果里拖出）：当前素材也要切过去，
    // 波形和效果器都跟着这条素材（1.9.4）
    if (state.currentPath !== it.path) {
      state.currentPath = it.path;
      setFxForItem(it);
    }
    updateWavePanel();
  }
}

/**
 * 修剪区间 → 可用的播放入口。没有标记、区间退化、起点已经越过文件尾都返回 null。
 */
function trimmableClip(it) {
  const t = it && it.trim;
  if (!t) return null;
  const dur = (it.meta && it.meta.duration) || 0;
  const start = Math.max(0, Math.min(t.start, t.end));
  let end = Math.max(t.start, t.end);
  if (!(end > start + 0.005)) return null;
  if (dur > 0) {
    if (start >= dur - 0.005) return null;
    end = Math.min(end, dur);
  }
  return { start, end };
}

function playheadOutsideClip() {
  if (!player.clipActive) return false;
  const t = player.currentTime || 0;
  return t < player.clipStart - 0.005 || t >= player.clipEnd - 0.005;
}

// ---------------------------------------------------------------------------
// 2.6.0 跳过开头静音 / 变调变速 (Varispeed) / 多声道单轨独听与拆轨拖出
// ---------------------------------------------------------------------------
const channelSoloCache = new Map();

function getLeadingSilenceOffset(it) {
  if (!state.skipSilence || !it || !it.peaks || trimmableClip(it)) return 0;
  if (it._silencePeaksRef !== it.peaks) {
    const dur = (it.meta && it.meta.duration) || player.duration || 0;
    it._silenceOffset = detectLeadingSilenceFromPeaks(it.peaks, dur);
    it._silencePeaksRef = it.peaks;
  }
  return it._silenceOffset || 0;
}

function channelLayoutForItem(it) {
  const m = (it && it.meta) || {};
  const count = Math.max(1, Number((it && it.peaks && it.peaks.channels) || m.channels || 1));
  const rawLayout = (it && it.peaks && it.peaks.layout) || m.channelLayout || null;
  let labels = rawLayout && Array.isArray(rawLayout.labels) && rawLayout.labels.length === count
    ? rawLayout.labels.slice()
    : null;
  if (!labels) {
    if (count === 1) labels = ['M'];
    else if (count === 2) labels = ['L', 'R'];
    else if (count === 3) labels = ['L', 'R', 'C'];
    else if (count === 4) labels = ['L', 'R', 'Ls', 'Rs'];
    else if (count === 5) labels = ['L', 'R', 'C', 'Ls', 'Rs'];
    else if (count === 6) labels = ['L', 'R', 'C', 'LFE', 'Lb', 'Rb'];
    else if (count === 7) labels = ['L', 'R', 'C', 'LFE', 'Cb', 'Ls', 'Rs'];
    else if (count === 8) labels = ['L', 'R', 'C', 'LFE', 'Lb', 'Rb', 'Ls', 'Rs'];
    else labels = Array.from({ length: count }, (_, i) => `C${i + 1}`);
  }
  const name = (rawLayout && rawLayout.name)
    || (count === 6 ? '5.1' : count === 8 ? '7.1' : count === 4 ? 'Quad' : count === 2 ? 'Stereo' : count === 1 ? 'Mono' : `${count}ch`);
  return { count, name, labels };
}

async function ensureChannelMonoPath(it, chIndex, labelHint) {
  if (!it) return null;
  const src = it.playPath || it.path;
  const idx = Math.floor(Number(chIndex));
  const lay = channelLayoutForItem(it);
  if (idx < 0 || idx >= lay.count) return null;
  const label = labelHint || lay.labels[idx] || `C${idx + 1}`;
  const key = `${src}|${it.size || 0}|${Math.round(it.mtimeMs || 0)}|ch:${idx}`;
  const hit = channelSoloCache.get(key);
  if (hit) return hit;

  const native = await sb.invoke('audio:channel-wav', { path: src, channel: idx, label }).catch(() => null);
  if (native && native.ok && native.path) {
    channelSoloCache.set(key, native.path);
    return native.path;
  }
  try {
    const res = await fetch(audioUrl(src));
    if (!res.ok) return null;
    const rawBuf = await res.arrayBuffer();
    const rate = peekWavRate(rawBuf);
    const decodeCtx = rate ? new OfflineAudioContext(Math.min(8, lay.count), 1, rate) : player.ctx;
    const decoded = await decodeCtx.decodeAudioData(rawBuf.slice(0));
    const monoBuf = extractChannelFromBuffer(decoded, idx);
    if (!monoBuf) return null;
    const wav = encodeWav24(monoBuf);
    const base = String(it.name || 'audio').replace(/\.[^.]+$/, '') + '_' + label;
    const saved = await sb.invoke('audio:fx-wav', {
      buffer: wav,
      sig: hash32(key),
      base,
      suffix: '',
      parent: it.path,
      params: { channel: idx, label }
    });
    if (saved && saved.ok && saved.path) {
      channelSoloCache.set(key, saved.path);
      return saved.path;
    }
  } catch (err) {
    console.warn('channel mono extract fallback failed', err);
  }
  return null;
}

function syncSkipSilenceChip() {
  if (!dom.chipSkipSilence) return;
  dom.chipSkipSilence.classList.toggle('on', !!state.skipSilence);
  const it = state.byPath.get(state.currentPath);
  const off = it ? getLeadingSilenceOffset(it) : 0;
  dom.chipSkipSilence.textContent = (state.skipSilence && off > 0.025)
    ? `${tr('去静音')} +${Math.round(off * 1000)}ms`
    : tr('去静音');
}

function toggleSkipSilence(forceVal) {
  const next = typeof forceVal === 'boolean' ? forceVal : !state.skipSilence;
  state.skipSilence = next;
  try { localStorage.setItem('sbSkipSilenceV1', next ? '1' : '0'); } catch { /* ignore */ }
  const it = state.byPath.get(state.currentPath);
  const off = it ? getLeadingSilenceOffset(it) : 0;
  player.setSilenceOffset(off);
  wave.silenceOffset = off;
  wave.markDirty();
  if (next && off > 0.025 && !trimmableClip(it) && (player.currentTime || 0) < off) {
    player.seek(off);
    wave.setTime(off);
  }
  syncSkipSilenceChip();
  if (studioImportMgr && typeof studioImportMgr.refreshToolbox === 'function') studioImportMgr.refreshToolbox();
  toast(next ? '已开启跳过开头静音（自动从有效起音试听）' : '已关闭跳过开头静音');
}

function fmtPitchBadge(st) {
  const s = clampPitchSt(st);
  const r = varispeedRate(s);
  const sign = s > 0 ? '+' : '';
  return `${sign}${s.toFixed(1)} st · ${r.toFixed(2)}×`;
}

function syncPitchChip() {
  const it = state.byPath.get(state.currentPath);
  const st = clampPitchSt(it ? it.pitchSt : 0);
  const on = hasPitch(st);
  if (dom.chipPitch) {
    dom.chipPitch.classList.toggle('on', on);
    dom.chipPitch.textContent = on
      ? `${st > 0 ? '+' : ''}${st % 1 === 0 ? st.toFixed(0) : st.toFixed(1)} st`
      : tr('变调');
  }
  if (dom.pitchSlider && Number(dom.pitchSlider.value) !== st) dom.pitchSlider.value = String(st);
  if (dom.pitchPopVal) dom.pitchPopVal.textContent = fmtPitchBadge(st);
  if (dom.pitchPresets) {
    for (const b of dom.pitchPresets.querySelectorAll('button[data-st]')) {
      b.classList.toggle('on', Math.abs(Number(b.dataset.st) - st) < 0.05);
    }
  }
  if (studioImportMgr && typeof studioImportMgr.refreshToolbox === 'function') studioImportMgr.refreshToolbox();
}

function setCurrentPitchSt(nextSt, { undo = true, announce = false } = {}) {
  const it = state.byPath.get(state.currentPath);
  if (!it) { if (announce) toast('先选一条音频'); return false; }
  const prev = clampPitchSt(it.pitchSt);
  const norm = clampPitchSt(nextSt);
  if (Math.abs(prev - norm) < 0.01) { syncPitchChip(); return true; }
  const apply = (val) => {
    it.pitchSt = clampPitchSt(val);
    if (state.currentPath === it.path) {
      player.setPitchSt(it.pitchSt);
      syncPitchChip();
    }
    scheduleSave();
    if (hasPitch(it.pitchSt)) scheduleDragPrebake(it);
  };
  apply(norm);
  if (undo) {
    pushHistory({
      kind: 'pitch',
      label: norm === 0 ? '重置变调' : `变调 ${fmtPitchBadge(norm)}`,
      undo: () => apply(prev),
      redo: () => apply(norm)
    });
  }
  if (announce) {
    toast(norm === 0 ? '已重置为原调原速 (0 st · 1.00×)' : `变调 / 变速：${fmtPitchBadge(norm)}（拖入 DAW 自动烘焙）`);
  }
  return true;
}

function positionPitchPop() {
  if (!dom.pitchPop || !dom.chipPitch) return;
  const br = dom.chipPitch.getBoundingClientRect();
  const popW = dom.pitchPop.offsetWidth || 296;
  const popH = dom.pitchPop.offsetHeight || 126;
  const left = Math.max(8, Math.min(window.innerWidth - popW - 8, Math.round(br.left + br.width / 2 - popW / 2)));
  const top = Math.max(46, Math.round(br.top - popH - 8));
  dom.pitchPop.style.left = left + 'px';
  dom.pitchPop.style.top = top + 'px';
  dom.pitchPop.style.right = 'auto';
  dom.pitchPop.style.bottom = 'auto';
}

function syncTransportPopBodyClass() {
  const fOpen = !!(dom.fadePop && !dom.fadePop.classList.contains('hidden'));
  const pOpen = !!(dom.pitchPop && !dom.pitchPop.classList.contains('hidden'));
  document.body.classList.toggle('transport-pop-open', fOpen || pOpen);
}

function togglePitchPop(force) {
  if (!dom.pitchPop) return;
  const open = typeof force === 'boolean' ? force : dom.pitchPop.classList.contains('hidden');
  if (open && typeof toggleFadePop === 'function') toggleFadePop(false);
  if (open && studioAudioOutCtl && studioAudioOutCtl.isPopOpen()) studioAudioOutCtl.togglePop(false);
  dom.pitchPop.classList.toggle('hidden', !open);
  syncTransportPopBodyClass();
  if (open) {
    syncPitchChip();
    positionPitchPop();
  }
}

function renderWaveChannelBar(it) {
  if (!dom.waveChBar || !dom.waveChPills) return;
  const lay = it ? channelLayoutForItem(it) : { count: 1, name: 'Mono', labels: ['M'] };
  const show = !!(it && !it.missing && lay.count >= 3);
  dom.waveChBar.classList.toggle('hidden', !show);
  if (!show) {
    wave.soloChannel = -1;
    return;
  }
  if (dom.waveChBadge) dom.waveChBadge.textContent = `${lay.name} · ${lay.count}ch`;
  const soloIdx = Number.isInteger(it.soloChannel) && it.soloChannel >= 0 && it.soloChannel < lay.count ? it.soloChannel : -1;
  wave.soloChannel = soloIdx;

  const frag = document.createDocumentFragment();
  const allBtn = document.createElement('button');
  allBtn.type = 'button';
  allBtn.className = 'ch-pill' + (soloIdx < 0 ? ' on' : '');
  allBtn.textContent = tr('全部');
  allBtn.title = tr('恢复全部多声道混合试听');
  allBtn.addEventListener('click', () => void setSoloChannel(it, -1));
  frag.appendChild(allBtn);

  lay.labels.forEach((lbl, idx) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ch-pill' + (soloIdx === idx ? ' on solo' : '');
    btn.draggable = true;
    btn.dataset.ch = String(idx);
    btn.setAttribute('data-i18n-skip', '1');
    btn.textContent = lbl;
    btn.title = tr('单击独听此声道 · 按住直接拖出单声道 WAV 到 DAW');
    btn.addEventListener('click', () => void setSoloChannel(it, soloIdx === idx ? -1 : idx));
    btn.addEventListener('dragstart', (e) => void dragChannelOut(it, idx, lbl, e));
    frag.appendChild(btn);
  });
  dom.waveChPills.replaceChildren(frag);
}

async function setSoloChannel(it, chIndex) {
  if (!it) return;
  const lay = channelLayoutForItem(it);
  const next = (Number.isInteger(chIndex) && chIndex >= 0 && chIndex < lay.count) ? chIndex : -1;
  if (it.soloChannel === next) return;
  const wasPlaying = state.playing && !player.paused && state.currentPath === it.path;
  const curPos = state.currentPath === it.path ? (player.currentTime || 0) : 0;
  it.soloChannel = next;
  wave.soloChannel = next;
  wave.markDirty();
  renderWaveChannelBar(it);

  let targetPath = it.playPath || it.path;
  if (next >= 0) {
    const lbl = lay.labels[next] || `C${next + 1}`;
    const monoPath = await ensureChannelMonoPath(it, next, lbl);
    if (!monoPath) {
      it.soloChannel = -1;
      wave.soloChannel = -1;
      wave.markDirty();
      renderWaveChannelBar(it);
      toast('无法提取该声道');
      return;
    }
    targetPath = monoPath;
    toast(`正在独听 ${lbl} 声道（单声道居中监听 · 可直接拖拽该声道按钮到 DAW）`, 2800);
  } else {
    toast(`已恢复全部 ${lay.name} 声道试听`, 2000);
  }

  if (state.currentPath === it.path) {
    const url = audioUrl(targetPath);
    player.setUrl(url);
    player.setPitchSt(it.pitchSt || 0);
    player.setFade(it.fade || null);
    if (curPos > 0.01) {
      const seekBack = () => { try { player.seek(curPos); } catch { /* ignore */ } };
      player.el.addEventListener('loadedmetadata', seekBack, { once: true });
    }
    if (wasPlaying) {
      try { await player.play(); state.playing = true; } catch { state.playing = false; }
      updateTransport();
    }
  }
}

async function dragChannelOut(it, chIndex, label, e) {
  if (!it) return;
  if (e) e.preventDefault();
  dragOutActive = true;
  dragOutGuardUntil = Infinity;
  cancelHoverPreview(true);
  if (state.playing) { player.pause(); state.playing = false; updateTransport(); }
  toast(`正在准备 ${label} 单声道轨拖入 DAW…`, 1800);
  try {
    let filePath = await ensureChannelMonoPath(it, chIndex, label);
    if (!filePath) { toast('该声道拆轨失败'); return; }
    const clip = trimmableClip(it);
    const pitchSt = clampPitchSt(it.pitchSt);
    if (clip || hasPitch(pitchSt) || hasFade(it.fade)) {
      const processed = await ensureProcessedDragFile(it, filePath, { clip, pitchSt, fade: it.fade, chLabel: label });
      if (processed) filePath = processed;
    }
    await sb.invoke('drag:start', { files: [filePath] });
  } finally {
    dragOutActive = false;
    dragOutGuardUntil = Date.now() + 900;
  }
}

async function dragAllSplitChannels(it, e) {
  if (!it) return;
  if (e) e.preventDefault();
  dragOutActive = true;
  dragOutGuardUntil = Infinity;
  cancelHoverPreview(true);
  if (state.playing) { player.pause(); state.playing = false; updateTransport(); }
  const lay = channelLayoutForItem(it);
  toast(`正在拆分全部 ${lay.count} 个单声道轨并拖入 DAW…`, 2200);
  try {
    const src = it.playPath || it.path;
    const res = await sb.invoke('audio:split-channels', { path: src }).catch(() => null);
    let files = (res && res.ok && Array.isArray(res.files)) ? res.files.map((f) => f.path).filter(Boolean) : [];
    if (!files.length) {
      for (let c = 0; c < lay.count; c++) {
        const p = await ensureChannelMonoPath(it, c, lay.labels[c]);
        if (p) files.push(p);
      }
    }
    if (!files.length) { toast('未能拆分出单声道文件'); return; }
    // 2.9.0 拆轨全拖也同步烘焙裁剪 / 淡入淡出 / 变调
    const clip = trimmableClip(it);
    const pitchSt = clampPitchSt(it.pitchSt);
    if (clip || hasPitch(pitchSt) || hasFade(it.fade)) {
      const baked = [];
      for (let idx = 0; idx < files.length; idx++) {
        const lbl = (lay.labels && lay.labels[idx]) || `C${idx + 1}`;
        const p = await ensureProcessedDragFile(it, files[idx], { clip, pitchSt, fade: it.fade, chLabel: lbl });
        baked.push(p || files[idx]);
      }
      files = baked;
    }
    await sb.invoke('drag:start', { files });
  } finally {
    dragOutActive = false;
    dragOutGuardUntil = Date.now() + 900;
  }
}

async function exportAllSplitChannels(it) {
  if (!it) return;
  const src = it.playPath || it.path;
  const res = await sb.invoke('audio:split-channels', { path: src, destDir: 'pick' }).catch(() => null);
  if (!res || res.canceled) return;
  if (!res.ok || !res.files || !res.files.length) {
    toast('拆轨导出失败（请确认音频为 WAV / BWF / RF64 / W64 / AIFF）');
    return;
  }
  toast(`已无损拆分导出 ${res.files.length} 条单声道 WAV（${res.layout || ''}）`, {
    ms: 6000,
    action: res.destDir ? { label: '打开目录', run: () => sb.invoke('shell:open', res.destDir) } : null
  });
}

async function playItem(it) {
  it = resolveLiveItem(it);
  if (!it) return;
  if (studioAbCtl && studioAbCtl.isActive() && !hoverPlayIntent) {
    if (it.missing) { toast(formatMissingPlayToast(it)); return; }
    const st = studioAbCtl.getState();
    const emptyIdx = (st.tracks || []).findIndex((x) => !x);
    const slot = emptyIdx >= 0 ? st.activeIds[emptyIdx] : (st.selectedSlot || 'B');
    studioAbCtl.setTrack(slot, it, { autoOpen: true, autoPlay: true });
    toast(`已载入对比 ${slot} 轨：${it.name}`);
    return;
  }
  // 悬停试听的 playItem 是异步的：如果拖拽已经开始，哪怕文件已经读完也不能再出声
  if (hoverPlayIntent && dragOutActive) return;
  // 不是悬停发起的播放 → 这条归用户管，之后鼠标移开也不许停它
  if (!hoverPlayIntent) releaseHoverPlayback();
  if (it.missing) {
    toast(formatMissingPlayToast(it));
    return;
  }
  const playSeq = (window.__sbPlaySeq = (window.__sbPlaySeq || 0) + 1);
  if (state.byPath.get(it.path) !== it) state.byPath.set(it.path, it);
  const wasSamePath = state.currentPath === it.path;
  if (it.analysis !== 'ready') {
    // Ensure metadata before we touch the player.
    requestAnalysis(it, true);
  }
  // 3.5.0 AIFF / AIFC 这类 Chromium 无法原生解码的格式，首次播放必须先等待转码缓存 WAV 就绪，
  // 彻底修复“首次点击无法播放、返回再点才能播”的问题；同时用 playSeq 防止期间切歌抢播。
  const waitTranscode = needsNativePlayTranscode(it) && (!it.playPath || it.playPath === it.path);
  if (waitTranscode) {
    state.currentPath = it.path;
    state.loading = true;
    updateNowPlayingArt(it);
    updateWavePanel();
    updateTransport();
    await ensurePeaks(it);
    if (playSeq !== window.__sbPlaySeq) return;
    if (hoverPlayIntent && dragOutActive) return;
  } else if (!it.peaks) {
    // 3.6.1 先设定 currentPath 再触发 ensurePeaks，确保内存/磁盘峰值秒命中时立刻刷新波形画布
    state.currentPath = it.path;
    ensurePeaks(it);
  }

  let playSrc = it.playPath || it.path;
  if (Number.isInteger(it.soloChannel) && it.soloChannel >= 0) {
    const lay = channelLayoutForItem(it);
    if (it.soloChannel < lay.count) {
      const monoP = await ensureChannelMonoPath(it, it.soloChannel, lay.labels[it.soloChannel]);
      if (playSeq !== window.__sbPlaySeq) return;
      if (monoP) playSrc = monoP;
    } else {
      it.soloChannel = -1;
    }
  }
  const url = audioUrl(playSrc);

  // 被修剪过的素材：只播保留的那一段（见 Player.setClip）；未修剪时按开关跳过开头静音
  const clip = trimmableClip(it);
  const skipStart = clip ? 0 : getLeadingSilenceOffset(it);
  player.setClip(clip ? clip.start : null, clip ? clip.end : null);
  player.setSilenceOffset(skipStart);
  player.setFade(it.fade || null);
  player.setPitchSt(it.pitchSt || 0);

  // 3.5.0 原厂 VST3 实时监听中：切歌直接喂给运行中的插件无缝实时试听，无需关闭插件窗！
  if (player.vstLive && player.vstLive.active) {
    const startPos = clip ? clip.start : (skipStart > 0.025 ? skipStart : 0);
    state.currentPath = it.path;
    state.auditionedPaths.add(it.path);
    wave.follow = true;
    setGainDb(0, false);
    setFxForItem(it);
    updateNowPlayingArt(it);
    updateWavePanel();
    player.vstLive.dur = Number(it.meta && it.meta.duration) || 0;
    player.vstLive.pos = startPos;
    player.vstLive.endedPending = false;
    player.vstLive.playing = true;
    player.flushVstLiveQueue();
    state.playing = true;
    state.loading = false;
    updateTransport();
    scheduleRender();
    void sb.invoke('vst:live-cmd', {
      cmd: 'load',
      path: it.path,
      pos: startPos,
      playing: true,
      loop: !!state.loop,
      clipStart: clip ? clip.start : 0,
      clipEnd: clip ? clip.end : 0
    }).catch(() => {});
    return;
  }

  // Already loaded? just resume.
  if (wasSamePath && player.url === url) {
    if (!player.paused) return;
    if (player.clipActive && playheadOutsideClip()) player.seek(player.clipStart);
    else if (!player.clipActive && skipStart > 0.025 && ((player.currentTime || 0) < skipStart - 0.015 || (player.duration > 0 && (player.currentTime || 0) >= player.duration - 0.02))) {
      player.seek(skipStart);
    }
    state.playing = true;
    updateTransport();
    await player.play();
    if (hoverPlayIntent && dragOutActive) {
      player.pause();
      state.playing = false;
      updateTransport();
      scheduleRender();
    }
    return;
  }

  state.currentPath = it.path;
  state.auditionedPaths.add(it.path);
  state.loading = true;
  // 换了文件就把视图带回 100% 并恢复播放头跟随
  wave.follow = true;
  // 换新素材时归零试听增益，但不触发全库磁盘写入（修复切歌约 0.7s 后必现的主线程卡顿）
  setGainDb(0, false);
  // 1.9.4：每条素材各自的效果——换文件时把 state.fx 换成这条素材自己的，
  // 并让 player.setFx 重建链路（开/关状态不同才重接，参数始终按新的写进去）
  setFxForItem(it);
  updateNowPlayingArt(it);
  updateWavePanel();
  updateTransport();

  player.setUrl(url);
  try {
    await player.play();
    state.playing = true;
  } catch {
    state.playing = false;
  }
  if (hoverPlayIntent && dragOutActive) {
    player.pause();
    state.playing = false;
  }
  if (player.clipActive && playheadOutsideClip()) player.seek(player.clipStart);
  else if (!player.clipActive && skipStart > 0.025 && (player.currentTime || 0) < skipStart - 0.015) {
    player.seek(skipStart);
  }
  state.loading = false;
  updateTransport();
  scheduleRender();
}

function togglePlay() {
  if (studioAbCtl && studioAbCtl.isActive()) {
    studioAbCtl.togglePlay();
    return;
  }
  if (!state.currentPath) {
    const first = state.view[0] || state.items[0];
    if (first) selectItem(first);
    return;
  }
  if (state.playing) {
    player.pause();
    state.playing = false;
  } else {
    // 已播到修剪区间的尾巴时，空格应该是"从头再听一遍"，而不是原地卡住
    if (player.clipActive && playheadOutsideClip()) player.seek(player.clipStart);
    else if (!player.clipActive && player.silenceOffset > 0.025 && ((player.currentTime || 0) < player.silenceOffset - 0.015 || (player.duration > 0 && (player.currentTime || 0) >= player.duration - 0.02))) {
      player.seek(player.silenceOffset);
    }
    state.playing = true;
    player.play();
  }
  updateTransport();
  scheduleRender();
}

function stopPlayback() {
  if (studioAbCtl && studioAbCtl.isActive()) {
    studioAbCtl.stop();
    return;
  }
  player.stop();
  state.playing = false;
  updateTransport();
  updateWavePanel();
  scheduleRender();
}

function stepSelection(delta, extend = false) {
  const rows = state.view;
  if (!rows.length) return;
  let idx = state.focusPath ? rows.findIndex((i) => i.path === state.focusPath) : -1;
  if (idx < 0) idx = delta > 0 ? -1 : rows.length;
  let next = idx + delta;
  if (next < 0) next = 0;
  if (next >= rows.length) next = rows.length - 1;
  const it = rows[next];
  if (extend) {
    if (!state.anchorPath) state.anchorPath = state.focusPath || it.path;
    const anchorIdx = rows.findIndex((i) => i.path === state.anchorPath);
    const a = anchorIdx >= 0 ? Math.min(anchorIdx, next) : next;
    const b = anchorIdx >= 0 ? Math.max(anchorIdx, next) : next;
    state.selection.clear();
    for (let i = a; i <= b; i++) state.selection.add(rows[i].path);
    state.focusPath = it.path;
    scrollToRow(next);
    updateWavePanelForSelection();
    scheduleRender();
    return;
  }
  state.selection.clear();
  state.selection.add(it.path);
  state.focusPath = it.path;
  state.anchorPath = it.path;
  scrollToRow(next);
  playItem(it);
  scheduleRender();
}

/** 2.1.11 Ctrl+A：全选当前分类 / 资料库 / 搜索视图中的全部音频，选完可直接拖入 DAW */
function selectAllInView() {
  const rows = state.view;
  if (!rows.length) {
    toast('当前列表没有音频');
    return 0;
  }
  state.selection.clear();
  for (const it of rows) state.selection.add(it.path);
  if (!state.focusPath || !state.selection.has(state.focusPath)) {
    state.focusPath = rows[0].path;
  }
  state.anchorPath = rows[0].path;
  updateSelectionBar();
  scheduleRender();
  toast(`已全选当前列表 ${rows.length} 条音频（按住任意选中行可直接拖入 DAW）`);
  return rows.length;
}

function jumpSelectionEdge(toEnd) {
  const rows = state.view;
  if (!rows.length) return;
  const idx = toEnd ? rows.length - 1 : 0;
  const it = rows[idx];
  state.selection.clear();
  state.selection.add(it.path);
  state.focusPath = it.path;
  state.anchorPath = it.path;
  scrollToRow(idx);
  playItem(it);
  scheduleRender();
}

function scrollToRow(idx) {
  const top = idx * ROW_H;
  const viewTop = dom.listBody.scrollTop;
  const viewBottom = viewTop + dom.listBody.clientHeight;
  if (top < viewTop) dom.listBody.scrollTop = top;
  else if (top + ROW_H > viewBottom) dom.listBody.scrollTop = top + ROW_H - dom.listBody.clientHeight + 4;
}

function updateTransport() {
  if (studioAbCtl && studioAbCtl.isActive()) {
    const st = studioAbCtl.getState();
    dom.iconPlay.classList.toggle('hidden', st.playing);
    dom.iconPause.classList.toggle('hidden', !st.playing);
    dom.btnPlay.title = st.playing ? '暂停对比 (空格)' : '播放对比 (空格)';
  } else {
    const it = state.byPath.get(state.currentPath) || null;
    dom.iconPlay.classList.toggle('hidden', state.playing);
    dom.iconPause.classList.toggle('hidden', !state.playing);
    dom.btnPlay.title = state.playing ? '暂停 (空格)' : '播放 (空格)';
    const dur = player.duration || (it && it.meta ? it.meta.duration : 0) || 0;
    dom.tcTotal.textContent = fmtTC(dur);
    dom.tcCurrent.textContent = fmtTC(player.currentTime || 0);
  }
  updateTitlebarStatus();
  if (fxStudioCtl && typeof fxStudioCtl.onPlayStateChange === 'function') fxStudioCtl.onPlayStateChange();
  if (studioVisCtl && typeof studioVisCtl.wake === 'function') studioVisCtl.wake();

  dom.iconVol.classList.toggle('hidden', state.muted);
  dom.iconMuted.classList.toggle('hidden', !state.muted);
  dom.chipLoop.classList.toggle('on', state.loop);
  dom.chipMono.classList.toggle('on', state.mono);
  syncWaveGainChip();

  const label = state.muted ? '静音' : (state.gainDb <= -60 ? '-∞ dB' : `${state.gainDb > 0 ? '+' : ''}${state.gainDb.toFixed(1)} dB`);
  dom.volReadout.textContent = label;
  dom.volume.value = String(state.gainDb);
  const pct = Math.max(0, Math.min(100, ((state.gainDb + 60) / 72) * 100));
  dom.volume.style.setProperty('--p', `${state.muted ? 0 : pct}%`);

  // 贴边面板里的增益旋钮（和主音量是同一份状态）
  if (dom.gainKnobValue) {
    dom.gainKnobValue.textContent = state.muted ? 'MUTE' : label;
    dom.gainKnob.classList.toggle('muted', state.muted);
    const rot = -135 + Math.max(0, Math.min(1, (state.gainDb + 60) / 72)) * 270;
    dom.gainKnobDial.style.setProperty('--rot', `${rot.toFixed(1)}deg`);
  }

  const hasAny = state.megaMode ? state.megaTotal > 0 : state.items.length > 0;
  dom.btnPrev.classList.toggle('disabled', !hasAny);
  dom.btnNext.classList.toggle('disabled', !hasAny);
}

// ---------------------------------------------------------------------------
// Waveform panel
// ---------------------------------------------------------------------------
let wavePanelBusy = false;
let wavePanelPending = false;
function updateWavePanel() {
  // 防重入：ensurePeaks 的进度回调会再进这里，若重入则记脏并在本轮结束后立刻补刷一次（不丢更新）
  if (wavePanelBusy) {
    wavePanelPending = true;
    return;
  }
  wavePanelBusy = true;
  try {
    do {
      wavePanelPending = false;
      updateWavePanelInner();
    } while (wavePanelPending);
  } finally {
    wavePanelBusy = false;
  }
}

function updateWavePanelInner() {
  const it = state.byPath.get(state.currentPath) || null;
  if (!it) {
    dom.waveName.removeAttribute('data-i18n-skip');
    dom.waveName.textContent = tr('未选择音频');
    dom.waveMeta.textContent = '';
    dom.waveHint.classList.remove('hidden');
    dom.waveHint.classList.remove('retryable');
    dom.waveHint.textContent = tr('点击列表中的音频开始试听');
    wave.setData(null, 0);
    dom.waveTime.textContent = '00:00.000';
    if (dom.waveChBar) dom.waveChBar.classList.add('hidden');
    if (typeof syncWaveDragBtn === 'function') syncWaveDragBtn(null);
    syncSkipSilenceChip();
    syncPitchChip();
    return;
  }

  dom.waveName.setAttribute('data-i18n-skip', '1');
  dom.waveName.textContent = it.name;
  const m = it.meta || {};
  const bits = [];
  if (m.container) bits.push(m.container);
  if (m.codec) bits.push(m.codec + (m.bitDepth ? ` ${m.bitDepth}bit` : ''));
  if (m.sampleRate) bits.push(`${m.sampleRate} Hz`);
  if (m.channels) bits.push(m.channels === 1 ? '单声道' : `${m.channels} ch`);
  if (m.isBWF) bits.push('BWF');
  if (it.trim) bits.push(`修剪 ${fmtTC(it.trim.start)}–${fmtTC(it.trim.end)}`);
  if (it.missing) bits.push('文件缺失');
  dom.waveMeta.textContent = bits.join('  ·  ');
  dom.waveMeta.title = it.path;

  if (it.peaks) {
    dom.waveHint.classList.add('hidden');
    const srcKey = it.playPath || it.path;
    const peaksDur = (it.peaks.binsPerSecond > 0 && it.peaks.bins > 0) ? (it.peaks.bins / it.peaks.binsPerSecond) : 0;
    const effDur = (m.duration > 0 ? m.duration : 0) || (player.duration > 0 ? player.duration : 0) || peaksDur;
    // 3.6.0 修复波形画布黑屏：必须校验 wave.duration > 0 且未发生时长补全变化，否则立刻重绘
    const sameData = wave.peaks === it.peaks && wave.srcPath === srcKey && wave.duration > 0 && (effDur <= 0 || Math.abs(wave.duration - effDur) < 0.05);
    const silOff = getLeadingSilenceOffset(it);
    if (!sameData) {
      wave.setData(it.peaks, effDur, srcKey);
      if (it.trim) wave.selection = { start: it.trim.start, end: it.trim.end };
      wave.fade = it.fade || null;
      wave.silenceOffset = silOff;
      wave.soloChannel = Number.isInteger(it.soloChannel) ? it.soloChannel : -1;
      wave.markDirty();
      if (typeof window.syncWaveClipBadge === 'function') window.syncWaveClipBadge(it.peaks);
      if (player && typeof player.applyAutoLevelForPeaks === 'function') {
        player.applyAutoLevelForPeaks(it.peaks);
        if (typeof window.syncSafetyUi === 'function') window.syncSafetyUi();
      }
    } else if (wave.fade !== (it.fade || null) || wave.silenceOffset !== silOff || wave.soloChannel !== (Number.isInteger(it.soloChannel) ? it.soloChannel : -1)) {
      wave.fade = it.fade || null;
      wave.silenceOffset = silOff;
      wave.soloChannel = Number.isInteger(it.soloChannel) ? it.soloChannel : -1;
      wave.markDirty();
    }
  } else {
    if (typeof window.syncWaveClipBadge === 'function') window.syncWaveClipBadge(null);
    if (player && typeof player.applyAutoLevelForPeaks === 'function') player.applyAutoLevelForPeaks(null);
    dom.waveHint.classList.remove('hidden');
    dom.waveHint.textContent = it.missing ? '文件缺失' :
      (it.analysis === 'failed' ? '无法解析该格式' :
        (it.peaksState === 'failed' ? '波形解析失败（点击重试）' : '正在解析波形…'));
    dom.waveHint.classList.toggle('retryable', it.peaksState === 'failed' && !it.missing && it.analysis !== 'failed');
    wave.setData(null, m.duration || 0);
    // 波形是按需算的：选中一条就顺手取（缓存命中时是毫秒级的）；仅当确有 inflight 请求时视为 loading，杜绝僵尸 loading 态
    if (!it.missing && it.analysis !== 'failed' && it.peaksState !== 'failed' && !(it.peaksState === 'loading' && peaksInflight.has(it.path)) && !peaksInflight.has(it.path)) {
      ensurePeaks(it);
    }
  }
  syncWaveGainChip();
  syncZoomChip();
  syncTrimChip();
  if (typeof syncFadeChip === 'function') syncFadeChip();
  syncSkipSilenceChip();
  syncPitchChip();
  if (typeof syncWaveDragBtn === 'function') syncWaveDragBtn(it);
  renderWaveChannelBar(it);
  // 3.5.0 顶部「信息」按钮亮起时仅当切换了音频或关键元数据真正变更时才刷新，且同条音频原地保留 scrollTop 不回弹
  if (state.infoOpen) syncInfoPanelSmart(it);
  dom.waveTime.textContent = fmtTC(player.currentTime || 0);
}

// ---------------------------------------------------------------------------
// Per-frame playhead
// ---------------------------------------------------------------------------
let lastTc = -1;
function tickPlayhead() {
  const activePlay = state.playing && !player.paused;
  const t = activePlay ? player.smoothTime : (player.currentTime || 0);
  const dur = player.duration || 0;
  if (activePlay && hasFade(player.fade)) player.applyLiveFade(t, dur, false);
  wave.setTime(t);

  const shown = Math.round(t * 1000);
  if (shown !== lastTc) {
    lastTc = shown;
    const tc = fmtTC(t);
    dom.tcCurrent.textContent = tc;
    dom.waveTime.textContent = tc;
  }

  // 修剪过的素材：播到区间尾巴就停（或循环回起点），不要一路播到文件结尾（VST Live 模式由引擎精准管控）
  if (!(player.vstLive && player.vstLive.active) && state.playing && player.clipActive && t >= player.clipEnd - 0.006) {
    if (state.loop) {
      player.seek(player.clipStart);
      wave.setTime(player.clipStart);
      dom.tcCurrent.textContent = fmtTC(player.clipStart);
      dom.waveTime.textContent = fmtTC(player.clipStart);
      lastTc = Math.round(player.clipStart * 1000);
    } else {
      player.pause();
      player.seek(player.clipEnd);
      wave.setTime(player.clipEnd);
      dom.tcCurrent.textContent = fmtTC(player.clipEnd);
      dom.waveTime.textContent = fmtTC(player.clipEnd);
      lastTc = Math.round(player.clipEnd * 1000);
      state.playing = false;
      updateTransport();
      scheduleRender();
    }
  }

  if (state.playing && !player.clipActive && state.loop && player.silenceOffset > 0.025 && dur > 0 && t >= dur - 0.015) {
    player.seek(player.silenceOffset);
    wave.setTime(player.silenceOffset);
    if (player.paused) player.play();
  }

  if (state.playing && dur > 0 && t > dur - 0.01 && player.paused && !(state.loop && player.silenceOffset > 0.025)) {
    state.playing = false;
    updateTransport();
    scheduleRender();
  }
  requestAnimationFrame(tickPlayhead);
}

// ---------------------------------------------------------------------------
// Library import
// ---------------------------------------------------------------------------
// 2.1.5 / 3.3.1 流式文件夹层级子分类树：O(1) 哈希索引按真实目录结构建立嵌套分类（消除 3700+ 分类时的 O(N^2) 卡顿）
function resolveFolderTreeCategoryId(filePath, rootPaths, baseParentId, catCache, createdCatIds = null) {
  if (!filePath || !Array.isArray(rootPaths) || !rootPaths.length) return null;
  const norm = (p) => String(p).replace(/[/\\]+$/, '').replace(/\//g, '\\');
  const fileNorm = norm(filePath);
  const fileLow = fileNorm.toLowerCase();

  let matchedRoot = null;
  for (const r of rootPaths) {
    const rn = norm(r);
    const rl = rn.toLowerCase();
    if (fileLow.startsWith(rl + '\\')) {
      if (!matchedRoot || rn.length > matchedRoot.length) matchedRoot = rn;
    }
  }
  if (!matchedRoot) return null;

  const rootParts = matchedRoot.split('\\').filter(Boolean);
  const isDriveRoot = rootParts.length === 1 && /^[A-Za-z]:$/.test(rootParts[0]);
  const relDirFull = fileNorm.slice(matchedRoot.length + 1);
  const relParts = relDirFull.split('\\');
  relParts.pop(); // 去掉文件名

  const chain = [];
  if (!isDriveRoot && rootParts.length) chain.push(rootParts[rootParts.length - 1]);
  for (const seg of relParts) { if (seg) chain.push(seg); }
  if (!chain.length) return baseParentId || null;

  const cache = catCache || new Map();
  if (!cache._seeded) {
    const byId = _ensureCatByIdMap();
    for (let i = 0; i < state.categories.length; i++) {
      const c = state.categories[i];
      if (!c || !c.id) continue;
      const p = c.parentId && byId.has(c.parentId) && c.parentId !== c.id ? c.parentId : null;
      const k = `${p || ''}\0${c.name}`;
      if (!cache.has(k)) cache.set(k, c);
    }
    cache._seeded = true;
  }

  const byId = _ensureCatByIdMap();
  const colSet = _ensureCollapsedSet();
  let pid = baseParentId || null;
  for (let depth = 0; depth < chain.length; depth++) {
    const seg = chain[depth];
    const key = `${pid || ''}\0${seg}`;
    let cat = cache.get(key);
    if (!cat) {
      cat = { id: newCategoryId(), name: seg, parentId: pid, auto: null };
      state.categories.push(cat);
      if (createdCatIds && typeof createdCatIds.add === 'function') createdCatIds.add(cat.id);
      byId.set(cat.id, cat);
      _catByIdLen = state.categories.length;
      _catByIdLast = cat;
      if (_catByIdLen === 1) _catByIdFirst = cat;
      kvCategoriesDirty = true;
      // 大目录导入时自动折叠深层子目录，保持侧栏整洁不卡顿；浅层目录保持展开方便一眼看到子树
      if (depth >= 1 && state.categories.length > 24 && !colSet.has(cat.id)) {
        state.collapsedCats.push(cat.id);
        colSet.add(cat.id);
        _collapsedLen = state.collapsedCats.length;
      }
      cache.set(key, cat);
    }
    pid = cat.id;
  }
  return pid;
}

/** 3.3.1 导入结束后自动裁掉本次新建但最终 0 条音频的空壳目录（例如重复拖入已被跳过），绝不产生孤儿 0 分类 */
function pruneEmptyCreatedCategories(createdCatIds) {
  if (!createdCatIds || !createdCatIds.size) return 0;
  const directCount = new Map();
  if (state.megaMode && state.megaStats && state.megaStats.catCounts) {
    for (const [cid, cnt] of Object.entries(state.megaStats.catCounts)) {
      if (cid) directCount.set(cid, Number(cnt) || 0);
    }
  } else {
    for (let i = 0; i < state.items.length; i++) {
      const cid = state.items[i] && state.items[i].categoryId;
      if (cid) directCount.set(cid, (directCount.get(cid) || 0) + 1);
    }
  }
  const removed = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    const hasChild = new Set();
    for (let i = 0; i < state.categories.length; i++) {
      const c = state.categories[i];
      if (!c || removed.has(c.id)) continue;
      if (c.parentId && !removed.has(c.parentId)) hasChild.add(c.parentId);
    }
    for (let i = 0; i < state.categories.length; i++) {
      const c = state.categories[i];
      if (!c || c.pinned || removed.has(c.id)) continue;
      if (!createdCatIds.has(c.id)) continue;
      if ((directCount.get(c.id) || 0) === 0 && !hasChild.has(c.id)) {
        removed.add(c.id);
        changed = true;
      }
    }
  }
  if (!removed.size) return 0;
  state.categories = state.categories.filter((c) => c && !removed.has(c.id));
  state.collapsedCats = state.collapsedCats.filter((id) => !removed.has(id));
  kvCategoriesDirty = true;
  return removed.size;
}

let _megaPromoting = null;
async function promoteToMegaModeIfNeeded() {
  if (_megaPromoting) return _megaPromoting;
  if (state.megaMode || !libraryReady) return false;
  const megaPref = (() => { try { return localStorage.getItem('sbMegaModeV1') || 'auto'; } catch { return 'auto'; } })();
  if (megaPref === 'off') return false;
  if (state.items.length < MEGA_THRESHOLD) return false;

  _megaPromoting = (async () => {
    try {
      // 3.3.1 无损切换核心：必须把内存中的全部待落盘条目 + 完整分类树 100% 写入 SQLite 并校验成功，
      // 严禁在落盘未完成前清空 state.items / state.byPath（彻底修复 9W 导入丢 3~4W 条的致命 BUG）。
      const drained = await flushDirtyDbChunk(true, { forceAllItems: true, writeKv: true });
      if (!drained || !drained.ok || pendingDirtyPaths.size > 0) {
        return false;
      }
      state.megaMode = true;
      // 释放渲染层全量内存数组，只保留当前选中/播放项，后续全走 SQLite 虚拟分页（支持 6–8 TB / 百万级）
      const keep = new Set([state.currentPath, state.focusPath, ...state.selection].filter(Boolean));
      const keptItems = state.items.filter((it) => keep.has(it.path));
      state.items = keptItems;
      state.byPath.clear();
      for (const it of keptItems) state.byPath.set(it.path, it);
      const stRes = await refreshMegaStats();
      state.megaTotal = (stRes && stRes.ok) ? (Number(stRes.total) || drained.count || 0) : (drained.count || state.megaTotal);
      computeView();
      toast(`音库已超过 ${MEGA_THRESHOLD.toLocaleString()} 条，已自动切换 6–8 TB SQLite 流式虚拟分页引擎（低内存运行）`, 5000);
      return true;
    } catch {
      return false;
    } finally {
      _megaPromoting = null;
    }
  })();
  return _megaPromoting;
}

function addFiles(fileInfos, { silent = false, analyzeFirst = false, collectionId = null, categoryId = null, deferRender = false, deferSave = false, buildCategoryTree = false, rootPaths = null, catCache = null, createdCatIds = null } = {}) {
  const existing = state.byPath;
  let added = 0;
  let skipped = 0;
  const fresh = [];
  const treeCache = buildCategoryTree ? (catCache || new Map()) : null;
  const validCatId = categoryId && categoryById(categoryId) ? categoryId : null;
  const validColId = collectionId && collectionById(collectionId) ? collectionId : null;

  // 3.2.0 / 3.3.1 大库流式直写模式：已处于 megaMode 时严格串行分批落盘 SQLite + 数据库唯一索引精准去重
  if (state.megaMode && libraryReady) {
    const upserts = [];
    const keepInCache = !deferRender && fileInfos.length <= 64;
    const catCountBefore = state.categories.length;
    for (const f of fileInfos) {
      const p = f && f.path;
      if (!p) continue;
      const it = makeItem(f);
      const treeCatId = buildCategoryTree ? resolveFolderTreeCategoryId(p, rootPaths, validCatId, treeCache, createdCatIds) : null;
      if (treeCatId) it.categoryId = treeCatId;
      else if (validCatId) it.categoryId = validCatId;
      else if (!buildCategoryTree) ensureCategory(it);
      if (validColId && !it.collections.includes(validColId)) {
        it.collections.push(validColId);
      }
      if (keepInCache) state.byPath.set(p, it);
      upserts.push(buildUpsertEntry(it));
      added++;
      if (fresh.length < 32) fresh.push(it);
    }
    const catsGrew = state.categories.length !== catCountBefore;
    if (catsGrew) kvCategoriesDirty = true;
    megaImportBatchNo++;
    // 非强制改归属的普通扫描使用 INSERT OR IGNORE：百万级零内存精准去重，且重复拖入绝不覆盖已有元数据/星级/备注；
    // 同时传入当前有效分类 ID 集合，若旧记录为孤儿分类（已删分类或未分类），自动自愈重新归类
    const canInsertOnly = !(validColId || (validCatId && !buildCategoryTree));
    const shouldWriteKv = !deferSave || (kvCategoriesDirty && (megaImportBatchNo % 6 === 0));
    const validCatIds = canInsertOnly ? state.categories.map((c) => c.id).filter(Boolean) : null;
    let writePromise = Promise.resolve({ ok: true, added: 0, skipped: 0, rebound: 0, count: state.megaTotal || 0 });
    if (upserts.length) {
      writePromise = sb.invoke('library:save-delta', {
        upserts,
        deletes: [],
        kv: shouldWriteKv ? buildLibraryKv() : null,
        allowEmpty: false,
        insertOnly: canInsertOnly,
        validCatIds
      }).then((res) => {
        if (res && res.ok) {
          if (shouldWriteKv) kvCategoriesDirty = false;
          if (keepInCache) {
            for (const u of upserts) lastSavedItemJson.set(u.item.path, u.sig);
          }
          emptyByUser = false;
          const realInserted = Number.isFinite(Number(res.inserted)) ? Number(res.inserted) : upserts.length;
          const realSkipped = Number.isFinite(Number(res.skipped)) ? Number(res.skipped) : 0;
          const realRebound = Number.isFinite(Number(res.rebound)) ? Number(res.rebound) : 0;
          const realCount = Number.isFinite(Number(res.count)) ? Number(res.count) : state.megaTotal;
          if (state.filter && state.filter.type === 'all' && !state.search.trim() && countActiveAdvFilters(state.advFilter) === 0 && !aiRankMap()) {
            state.megaTotal = realCount;
          }
          if (!deferRender) {
            void refreshMegaStats();
            computeView();
          }
          return { ok: true, added: realInserted, skipped: realSkipped, rebound: realRebound, count: realCount };
        }
        return { ok: false, added: 0, skipped: 0, rebound: 0, count: state.megaTotal || 0 };
      }).catch(() => ({ ok: false, added: 0, skipped: 0, rebound: 0, count: state.megaTotal || 0 }));
    }
    if (analyzeFirst && fresh.length) {
      fresh.slice(0, 8).forEach((it) => requestAnalysis(it, true));
    }
    if (!silent && added) toast(`流式直写 SQLite：新增 ${added} 个音频`);
    return { added, skipped, rebound: 0, tagged: 0, fresh, streamedToDb: true, writePromise };
  }

  for (const f of fileInfos) {
    const p = f.path;
    if (!p) continue;
    if (existing.has(p)) { skipped++; continue; }
    const it = makeItem(f);
    const treeCatId = buildCategoryTree ? resolveFolderTreeCategoryId(p, rootPaths, validCatId, treeCache, createdCatIds) : null;
    if (treeCatId) {
      it.categoryId = treeCatId;
    } else if (validCatId) {
      it.categoryId = validCatId;
    } else if (!buildCategoryTree) {
      ensureCategory(it);
    }
    state.items.push(it);
    existing.set(p, it);
    pendingDirtyPaths.add(p);
    added++;
    fresh.push(it);
  }

  let tagged = 0;
  if (validColId) {
    for (const f of fileInfos) {
      const it = existing.get(f.path);
      if (it && !it.collections.includes(validColId)) { it.collections.push(validColId); pendingDirtyPaths.add(it.path); tagged++; }
    }
  } else if (validCatId && !buildCategoryTree) {
    for (const f of fileInfos) {
      const it = existing.get(f.path);
      if (it && it.categoryId !== validCatId) { it.categoryId = validCatId; pendingDirtyPaths.add(it.path); tagged++; }
    }
  }

  if (added || tagged) {
    if (!deferRender) {
      computeView();
      renderSidebar();
      scheduleRender();
    }
    if (!deferSave) scheduleSave();
  }

  if (!silent) {
    const parts = [];
    if (added) parts.push(`导入 ${added} 个音频`);
    if (skipped) parts.push(`跳过 ${skipped} 个重复`);
    if (tagged) {
      parts.push(validColId
        ? `加入「${collectionName(validColId)}」`
        : `归入「${categoryName(validCatId)}」`);
    }
    toast(parts.length ? parts.join('，') : '没有可导入的音频');
  }

  if (analyzeFirst && fresh.length) {
    // 首屏那几条先插队（马上能看到时长/格式），剩下的排队 probe。
    // probe 只读文件头，9000 条也就是十几秒，而不是把 100 GB 全读一遍。
    fresh.slice(0, 8).forEach((it) => requestAnalysis(it, true));
    for (let i = 8; i < Math.min(fresh.length, 2000); i++) requestAnalysis(fresh[i]);
  }
  if (fresh.length && fresh.length <= 2000) void hydrateSidecarForItems(fresh, { silent: true });
  let promotePromise = null;
  if (state.items.length >= MEGA_THRESHOLD) {
    promotePromise = promoteToMegaModeIfNeeded();
    if (!deferSave) void promotePromise;
  }
  return { added, skipped, tagged, fresh, promotePromise };
}

async function importViaDialog(kind) {
  const paths = await sb.invoke(kind === 'folder' ? 'dialog:pick-folder' : 'dialog:pick-files');
  if (!paths || !paths.length) return;
  if (studioImportMgr) {
    const isFolder = kind === 'folder';
    await studioImportMgr.startImport(paths, {
      buildCategoryTree: isFolder,
      rootPaths: isFolder ? paths : null
    });
    return;
  }
  const files = await sb.invoke('library:scan', paths);
  if (!files || !files.length) {
    toast('没有找到音频文件');
    return;
  }
  addFiles(files, { analyzeFirst: true });
}

// ---------------------------------------------------------------------------
// Drag out to DAW
// ---------------------------------------------------------------------------

/**
 * Set while a drag we started ourselves is in flight. The OS feeds that drag
 * straight back into this window, so without this the app sees its own drag as
 * an external file drop and offers to import the clips it is carrying.
 */
let dragOutGuardUntil = 0;
const dragOutInFlight = () => Date.now() < dragOutGuardUntil;

function dragPathsFor(item) {
  if (state.selection.size > 1 && state.selection.has(item.path)) {
    // 2.1.11 按当前列表视觉顺序排列多选路径，拖入 DAW 轨道顺序与列表完全一致
    const out = [];
    const seen = new Set();
    for (const it of state.view) {
      if (state.selection.has(it.path) && !it.missing) {
        out.push(it.path);
        seen.add(it.path);
      }
    }
    for (const p of state.selection) {
      if (seen.has(p)) continue;
      const it = state.byPath.get(p);
      if (it && !it.missing) out.push(p);
    }
    return out;
  }
  return item.missing ? [] : [item.path];
}

// 拖出去的文件路径：带修剪区间的条目要换成"裁剪成品"的缓存文件，
// 这样从列表里拖的时候拿到的一定是改过的那一段，不必再去「经过处理」里找。
const clipPathCache = new Map();  // "路径|起点|终点" → 缓存文件路径
const clipPending = new Map();    // 同一区间只发一次 IPC

function clipCacheKey(src, clip) {
  return `${src}|${clip.start.toFixed(3)}|${clip.end.toFixed(3)}`;
}

// 开着效果器时，拖出去的必须是"处理过的那一版"：离线跑一遍效果器链、
// 编成 24-bit WAV 落到 cache\fx\<参数签名>\ 里，再把那个文件的路径交给系统。
// 参数没动过（或者效果器等于直通）就不折腾，直接拖原文件。
const fxDragCache = new Map();   // "源路径|参数签名" → 缓存文件路径
const fxDragPending = new Map();

/** 效果器参数是不是真的会改变声音（默认值 = 直通）。 */
function fxAudible(f) {
  if (!f) return false;
  const eqDirty = effectiveEqBands(f).some((b) =>
    b.enabled && (b.type === 'highpass' || b.type === 'lowpass' || b.type === 'notch' || b.type === 'bandpass' || Math.abs(Number(b.gain) || 0) > 0.05)
  );
  return eqDirty ||
    !!f.compOn || !!f.revOn || !!f.delayOn || !!f.driveOn ||
    !!f.widthOn || !!f.modOn || !!f.ringOn || !!f.crushOn;
}

function fxSignature(fxOverride) {
  const f = fxOverride || state.fx;
  const eqSig = effectiveEqBands(f)
    .filter((b) => b.enabled)
    .map((b) => `${b.type}:${b.freq}:${b.gain}:${b.q}`)
    .join(';');
  return [eqSig, f.hp, f.lp, f.lowMidFreq, f.lowMidGain, f.lowMidQ, f.bellFreq, f.bellGain, f.bellQ,
    f.highMidFreq, f.highMidGain, f.highMidQ, f.compOn, f.compThreshold, f.compRatio,
    f.revOn, f.revMix, f.revTime, f.revDamp, f.delayOn, f.delayTime, f.delayFeedback, f.delayMix,
    f.driveOn, f.drive, f.driveMix, f.widthOn, f.width, f.modOn, f.modRate, f.modDepth, f.modMix,
    f.ringOn, f.ringFreq, f.ringMix, f.crushOn, f.crushAmt, f.crushMix].join('|');
}

function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(36);
}

/**
 * 给一条素材渲染"效果器版本"，返回缓存文件路径；用不上或失败返回 null
 * （调用方退回原始文件，拖拽本身不会因此失败）。
 */
async function ensureFxDragFile(it, srcOverride = null) {
  // 2.1.11 按每条素材独立效果判断：多选批量拖出时不会把当前播放条目的效果误套给未调效的素材，且速度极快
  const itemFx = (it && it.path === state.currentPath) ? state.fx : fxOfItem(it);
  if (!itemFx || !itemFx.enabled || !fxAudible(itemFx)) return null;
  const src = srcOverride || it.playPath || it.path;
  const sig = fxSignature(itemFx);
  const key = `${src}|${sig}`;
  const hit = fxDragCache.get(key);
  if (hit) return hit;

  // 先用清单里已知的时长/大小挡一道：解码本身就要几百 MB，
  // 等解出来再拦已经晚了（渲染进程会直接崩，看起来就是"软件闪退"）。
  const metaDur = Number(it.meta && it.meta.duration) || 0;
  const metaSize = Number(it.size) || 0;
  if (metaDur > 480 || metaSize > 120 * 1024 * 1024) {
    toast('这条太长（' + fmtTC(metaDur) + '），效果器版本请先用「导出处理后的 WAV」，或划一段修剪区间再拖', 5200);
    return null;
  }

  let pending = fxDragPending.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const res = await fetch(audioUrl(src));
        if (!res.ok) return null;
        const buf = await res.arrayBuffer();
        const rate = peekWavRate(buf);
        const decodeCtx = rate ? new OfflineAudioContext(2, 1, rate) : player.ctx;
        let decoded;
        try {
          decoded = await decodeCtx.decodeAudioData(buf.slice(0));
        } catch {
          return null;  // 浏览器解不开的格式（APE/WMA…）就退回原文件
        }
        const chans = Math.min(2, decoded.numberOfChannels || 1);
        const samples = decoded.length * chans;
        const tooLong = decoded.duration > 480 || samples > 6e7;
        if (tooLong) {
          toast('这条太长（' + fmtTC(decoded.duration) + '），效果器版本请先用「导出处理后的 WAV」，或在波形上划一段修剪区间再拖', 5200);
          return null;
        }
        const out = await renderOffline(decoded, itemFx);
        const wav = encodeWav24(out);
        const base = String(it.name || 'audio').replace(/\.[^.]+$/, '');
        const saved = await sb.invoke('audio:fx-wav', {
          buffer: wav,
          sig: hash32(sig),
          base,
          parent: it.path,
          params: { ...itemFx },
        });
        if (saved && saved.ok && saved.path) {
          fxDragCache.set(key, saved.path);
          return saved.path;
        }
        return null;
      } catch (err) {
        console.warn('fx drag render failed', err);
        return null;
      } finally {
        fxDragPending.delete(key);
      }
    })();
    fxDragPending.set(key, pending);
  }
  return pending;
}

/**
 * 给一条素材准备"拖出用"的文件路径。
 * 返回 { path, clipped, fxed }：没有修剪区间／格式不支持时 clipped=false；
 * 开着效果器时 fxed=true，path 是离线渲染过的版本。
 */
const procDragPending = new Map();
const dragPrebakeTimers = new Map();
// 3.2.0 轻量解码 AudioBuffer LRU 缓存（最近 8 条），拖出/预烘焙/转格式免重复读盘解码
const decodedBufCache = new Map();
const DECODED_BUF_MAX = 8;

async function decodeAudioCached(srcPath) {
  if (!srcPath) return null;
  if (decodedBufCache.has(srcPath)) {
    const buf = decodedBufCache.get(srcPath);
    decodedBufCache.delete(srcPath);
    decodedBufCache.set(srcPath, buf);
    return buf;
  }
  const res = await fetch(audioUrl(srcPath));
  if (!res.ok) return null;
  const rawBuf = await res.arrayBuffer();
  const rate = peekWavRate(rawBuf);
  const decodeCtx = rate ? new OfflineAudioContext(2, 1, rate) : player.ctx;
  const buf = await decodeCtx.decodeAudioData(rawBuf.slice(0));
  decodedBufCache.set(srcPath, buf);
  while (decodedBufCache.size > DECODED_BUF_MAX) {
    const oldest = decodedBufCache.keys().next().value;
    decodedBufCache.delete(oldest);
  }
  return buf;
}

function scheduleDragPrebake(it, delayMs = 450) {
  if (!it || !it.path) return;
  if (state.perf && state.perf.lowSpec) return;
  const itemFx = (it.path === state.currentPath) ? state.fx : fxOfItem(it);
  const needFx = !!(itemFx && itemFx.enabled && fxAudible(itemFx));
  if (!needFx && !hasFade(it.fade) && !hasPitch(it.pitchSt) && !trimmableClip(it)) return;
  const key = it.path;
  const old = dragPrebakeTimers.get(key);
  if (old) clearTimeout(old);
  dragPrebakeTimers.set(key, setTimeout(() => {
    dragPrebakeTimers.delete(key);
    const cur = state.byPath.get(key);
    if (!cur) return;
    const fx2 = (cur.path === state.currentPath) ? state.fx : fxOfItem(cur);
    const need2 = !!(fx2 && fx2.enabled && fxAudible(fx2));
    if (!need2 && !hasFade(cur.fade) && !hasPitch(cur.pitchSt) && !trimmableClip(cur)) return;
    ensureDragFile(cur).catch(() => {});
  }, delayMs));
}

async function ensureProcessedDragFile(it, basePath, { clip = null, fx = null, pitchSt = 0, fade = null, chLabel = '' } = {}) {
  const f = hasFade(fade) ? normalizeFade(fade) : null;
  const pSt = clampPitchSt(pitchSt);
  const useFx = !!(fx && fx.enabled && fxAudible(fx));
  if (!f && !hasPitch(pSt) && !clip && !useFx) return null;
  const clipTag = clip ? `${clip.start.toFixed(4)}-${clip.end.toFixed(4)}` : 'full';
  const fadeTag = f ? fadeSignature(f) : 'nofade';
  const fxTag = useFx ? hash32(fxSignature(fx)) : 'nofx';
  const sig = `uni|${basePath}|${clipTag}|fx:${fxTag}|p:${pSt}|${fadeTag}|ch:${chLabel}`;
  const hit = fxDragCache.get(sig);
  if (hit) return hit;
  const inflight = procDragPending.get(sig);
  if (inflight) return inflight;
  const task = (async () => {
    try {
      const rawAudio = await decodeAudioCached(basePath);
      if (!rawAudio) return null;
      // 3.2.0 统一单次离线烘焙：先裁切再一次性过 FX / 淡入淡出 / 变调，长音频提速 5–20 倍
      const buf = await renderUnifiedOffline(rawAudio, {
        clip,
        fx: useFx ? fx : null,
        fade: f,
        pitchSt: pSt
      });
      const wav = encodeWav24(buf);
      const tags = [];
      if (chLabel) tags.push(chLabel);
      if (clip) tags.push('trim');
      if (useFx) tags.push('fx');
      if (hasPitch(pSt)) tags.push(`p${pSt > 0 ? '+' : ''}${pSt}st`);
      if (f) tags.push('fade');
      const base = String(it.name || 'audio').replace(/\.[^.]+$/, '') + (tags.length ? '_' + tags.join('_') : '');
      const saved = await sb.invoke('audio:fx-wav', {
        buffer: wav,
        sig: hash32(sig),
        base,
        suffix: '',
        parent: it.path,
        params: { fade: f, pitchSt: pSt, trim: clip || null, chLabel: chLabel || null, fx: useFx ? fx : null }
      });
      if (saved && saved.ok && saved.path) {
        fxDragCache.set(sig, saved.path);
        return saved.path;
      }
    } catch (err) {
      console.warn('processed drag render failed', err);
    } finally {
      procDragPending.delete(sig);
    }
    return null;
  })();
  procDragPending.set(sig, task);
  return task;
}

async function ensureDragFile(it) {
  let soloPath = null;
  let chLabel = '';
  if (Number.isInteger(it.soloChannel) && it.soloChannel >= 0) {
    const lay = channelLayoutForItem(it);
    if (it.soloChannel < lay.count) {
      chLabel = lay.labels[it.soloChannel] || `C${it.soloChannel + 1}`;
      soloPath = await ensureChannelMonoPath(it, it.soloChannel, chLabel).catch(() => null);
    }
  }
  // 3.5.0 区分「用户渲染版」与「系统 AIFF 播放兼容缓存」：未编辑的 AIFF 必须拖出原文件而非 cache/wav 哈希临时文件；
  // 而需要走 Web Audio 解码的 FX/淡入/变调链路则优先使用兼容 WAV 避免 Chromium 解码 AIFF 失败。
  const rawBase = soloPath || (isUserRenderedPath(it, it.playPath) ? it.playPath : it.path);
  const clip = trimmableClip(it);
  const pitchSt = clampPitchSt(it.pitchSt);
  const itemFx = (it && it.path === state.currentPath) ? state.fx : fxOfItem(it);
  const useFx = !!(itemFx && itemFx.enabled && fxAudible(itemFx));

  // 3.2.0 只要带 FX / 淡入淡出 / 变调，全部走单次合并离线渲染管线（不再双重解码写盘）
  if (useFx || hasFade(it.fade) || hasPitch(pitchSt)) {
    let decodeBase = soloPath || it.playPath || it.transcodePath || it.path;
    if (!soloPath && !isUserRenderedPath(it, it.playPath) && needsNativePlayTranscode(it) && (!it.transcodePath && (!it.playPath || it.playPath === it.path))) {
      await ensurePeaks(it);
      decodeBase = it.transcodePath || it.playPath || it.path;
    }
    const procPath = await ensureProcessedDragFile(it, decodeBase, { clip, fx: useFx ? itemFx : null, pitchSt, fade: it.fade, chLabel });
    if (procPath) return { path: procPath, clipped: !!clip, fxed: useFx, faded: hasFade(it.fade), pitched: hasPitch(pitchSt), soloed: !!soloPath };
  }
  const basePath = rawBase;
  if (!clip) return { path: basePath, clipped: false, fxed: false, soloed: !!soloPath };

  const key = clipCacheKey(basePath, clip);
  const hit = clipPathCache.get(key);
  if (hit) return { path: hit, clipped: true, fxed: false, soloed: !!soloPath };

  let pending = clipPending.get(key);
  if (!pending) {
    pending = (async () => {
      try {
        const res = await sb.invoke('audio:clip', { path: basePath, start: clip.start, end: clip.end });
        if (res && res.ok && res.path) {
          clipPathCache.set(key, res.path);
          return res.path;
        }
        // 3.2.0 非 PCM 格式（MP3 / OGG / FLAC / M4A / AI 生成音效）自动无感兜底解码裁剪为 24-bit WAV
        if (res && res.reason === 'not-pcm') {
          const fallbackPath = await ensureProcessedDragFile(it, basePath, { clip, chLabel });
          if (fallbackPath) {
            clipPathCache.set(key, fallbackPath);
            return fallbackPath;
          }
        }
        return null;
      } catch {
        return null;
      } finally {
        clipPending.delete(key);
      }
    })();
    clipPending.set(key, pending);
  }
  const done = await pending;
  return done ? { path: done, clipped: true, fxed: false, soloed: !!soloPath } : { path: basePath, clipped: false, fxed: false, soloed: !!soloPath };
}

/** 3.2.0 辅助格式转换（单条/多选右键 & 信息栏一键转换，绝不覆盖原文件） */
async function convertItemsToFormat(items, fmtId = 'wav24', targetRate = 0, { chooseDir = false } = {}) {
  const list = (Array.isArray(items) ? items : [items]).filter((it) => it && !it.missing);
  if (!list.length) return { ok: 0, failed: 0 };
  let destDir = '';
  if (chooseDir) {
    const picked = await sb.invoke('dialog:pick-folder');
    if (!picked || !picked.length) return { ok: 0, failed: 0, canceled: true };
    destDir = picked[0];
  }
  const fmtNames = { wav24: 'WAV 24-bit', wav16: 'WAV 16-bit', wav32f: 'WAV 32-bit Float', aiff24: 'AIFF 24-bit' };
  const srTag = targetRate ? `_${Math.round(targetRate / 1000)}k` : '';
  toast(`正在转换 ${list.length} 条音频为 ${fmtNames[fmtId] || fmtId}…`, 2400);
  let ok = 0, failed = 0;
  const createdPaths = [];
  for (const it of list) {
    try {
      const rawBuf = await decodeAudioCached(it.playPath || it.path);
      if (!rawBuf) { failed++; continue; }
      const workBuf = targetRate ? await resampleAudioBuffer(rawBuf, targetRate) : rawBuf;
      const enc = encodeAudioFormat(workBuf, fmtId);
      const base = String(it.name || 'audio').replace(/\.[^.]+$/, '') + `_${fmtId}${srTag}`;
      const outDir = destDir || it.dir;
      const saved = await sb.invoke('audio:save-converted', {
        buffer: enc.bytes,
        destDir: outDir,
        base,
        ext: enc.ext,
        parent: it.path,
        params: { fmtId, targetRate: targetRate || workBuf.sampleRate }
      });
      if (saved && saved.ok && saved.path) { ok++; createdPaths.push(saved.path); }
      else failed++;
    } catch {
      failed++;
    }
  }
  if (createdPaths.length) {
    try {
      const scanned = await sb.invoke('library:scan', createdPaths);
      if (Array.isArray(scanned) && scanned.length) addFiles(scanned, { silent: true, analyzeFirst: true });
    } catch { /* ignore */ }
  }
  toast(ok ? `格式转换完成：成功 ${ok} 条${failed ? `，失败 ${failed} 条` : ''}（已自动入库，原文件完好）` : '格式转换失败', 4500);
  return { ok, failed, paths: createdPaths };
}
window.__sbConvertAudioBufferToTemp = async (srcPath, fmtId = 'wav24', targetRate = 0, baseHint = 'audio') => {
  const rawBuf = await decodeAudioCached(srcPath);
  if (!rawBuf) return null;
  const workBuf = targetRate ? await resampleAudioBuffer(rawBuf, targetRate) : rawBuf;
  const enc = encodeAudioFormat(workBuf, fmtId);
  const sig = hash32(`ucsconv|${srcPath}|${fmtId}|${targetRate}`);
  const saved = await sb.invoke('audio:fx-wav', {
    buffer: enc.bytes,
    sig,
    base: String(baseHint || 'audio').replace(/\.[^.]+$/, ''),
    suffix: '',
    parent: srcPath,
    params: { fmtId, targetRate: targetRate || workBuf.sampleRate }
  });
  return (saved && saved.ok && saved.path) ? { path: saved.path, ext: enc.ext } : null;
};

function showConvertFormatMenu(x, y, item) {
  const targets = menuTargets(item);
  const n = targets.length;
  const tag = n > 1 ? ` (${n} 条)` : '';
  const acts = [
    { label: `转为 WAV 24-bit（同目录）${tag}`, run: () => void convertItemsToFormat(targets, 'wav24', 0) },
    { label: `转为 WAV 16-bit（同目录）${tag}`, run: () => void convertItemsToFormat(targets, 'wav16', 0) },
    { label: `转为 WAV 32-bit Float（同目录）${tag}`, run: () => void convertItemsToFormat(targets, 'wav32f', 0) },
    { label: `转为 AIFF 24-bit（同目录）${tag}`, run: () => void convertItemsToFormat(targets, 'aiff24', 0) },
    { sep: true },
    { label: `转为 WAV 24-bit / 48kHz 到指定文件夹…${tag}`, run: () => void convertItemsToFormat(targets, 'wav24', 48000, { chooseDir: true }) },
    { label: `转为 WAV 24-bit / 96kHz 到指定文件夹…${tag}`, run: () => void convertItemsToFormat(targets, 'wav24', 96000, { chooseDir: true }) }
  ];
  showContextMenu(x, y, null, acts);
}

/** 把本次拖拽要交给系统的文件收集齐（多选时限并发处理，保持原顺序）。 */
async function collectDragFiles(item) {
  const items = dragPathsFor(item)
    .map((p) => state.byPath.get(p))
    .filter(Boolean);
  const results = new Array(items.length);
  const concurrency = (state.perf && state.perf.lowSpec) ? 1 : 3;
  let nextIdx = 0;
  const worker = async () => {
    while (nextIdx < items.length) {
      const i = nextIdx++;
      results[i] = await ensureDragFile(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  const out = [];
  let fallback = false;
  let fxed = false;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const got = results[i];
    if (!got) continue;
    if (!got.clipped && trimmableClip(it)) fallback = true;
    if (got.fxed) fxed = true;
    if (got.path && !out.includes(got.path)) out.push(got.path);
  }
  return { files: out, fallback, fxed };
}

/** 把一个条目真正拖出去（列表行和 Agent 检索结果共用）。 */
// 拖出去那一行会调暗（.dragging），用来和别的行区分开。
// 但 native 拖拽（webContents.startDrag）接管之后 HTML5 的 dragend 不一定还会发，
// 松手后这行就会一直灰着——所以除了 dragend，还有下面几处兜底。
function clearDragMarks() {
  for (const el of document.querySelectorAll('.row.dragging, .ai-row.dragging, .sim-row.dragging')) {
    el.classList.remove('dragging');
  }
}

async function startDragOut(item, e) {
  if (!item) return;
  if (e) e.preventDefault();
  // 拖拽一开始就进入“拖出模式”：停掉悬停试听和当前播放，准备文件期间也不许再响。
  // 以前是等 collectDragFiles（可能几秒）之后才停，悬停试听正好在这个空档里冒出来。
  dragOutActive = true;
  dragOutGuardUntil = Infinity;
  cancelHoverPreview(true);
  if (state.playing) {
    player.pause();
    state.playing = false;
    updateTransport();
    scheduleRender();
  }
  const srcRow =
    e && e.target && e.target.closest
      ? e.target.closest('.row') || e.target.closest('.ai-row') || e.target.closest('.sim-row')
      : null;
  const isMultiDrag = state.selection.size > 1 && state.selection.has(item.path);
  if (isMultiDrag) {
    for (const r of dom.listRows.querySelectorAll('.row.selected')) r.classList.add('dragging');
  } else if (srcRow) {
    srcRow.classList.add('dragging');
  }
  // 万一 drag:start 永远不返回（系统拖拽被别的程序吃掉），也别把灰一直留着
  const watchdog = setTimeout(clearDragMarks, 15000);
  // 渲染效果版 / 裁切要读整段音频，大文件会要几秒：先说一声，免得像卡死
  const plannedCount = dragPathsFor(item).length;
  toast(plannedCount > 1 ? `正在批量拖出 ${plannedCount} 条音效到 DAW…` : '正在准备拖出的文件…', 1600);
  let picked;
  try {
    picked = await collectDragFiles(item);
  } catch {
    clearTimeout(watchdog);
    dragOutActive = false;
    dragOutGuardUntil = 0;
    clearDragMarks();
    toast('准备拖出的文件失败，已取消这次拖拽');
    return;
  }
  const files = picked.files;
  if (!files.length) {
    clearTimeout(watchdog);
    dragOutActive = false;
    dragOutGuardUntil = 0;
    clearDragMarks();
    toast('文件缺失，无法拖出');
    return;
  }
  if (files.length > 1) {
    toast(`已打包 ${files.length} 条音频，松手即可一起导入 DAW${picked.fxed ? '（含效果器渲染版）' : ''}`, 2800);
  } else if (picked.fxed) {
    toast('拖出去的是效果器处理后的版本（24-bit WAV）', 3000);
  } else if (picked.fallback) {
    toast('这条素材的格式不支持裁剪，拖出去的是原始文件', 4000);
  }
  // Our own drag re-enters this window as an ordinary file drag, so the
  // import overlay would pop up over the row the user just grabbed and a
  // release inside the window would re-import it. Hold the guard for the
  // whole drag, plus a short tail for the drop event that follows the
  // promise resolving.
  dom.dropOverlay.classList.remove('active');
  try {
    // 原生拖拽在 Windows 上是个模态循环，落点是某些 DAW 时偶尔不会回来；
    // 超时就当它结束，至少把「正在拖」的状态和图标清掉
    await Promise.race([
      sb.invoke('drag:start', { files }),
      new Promise((resolve) => setTimeout(resolve, 90000))
    ]);
  } catch {
    /* the guard is released below regardless */
  } finally {
    clearTimeout(watchdog);
    dragOutActive = false;
    dragOutGuardUntil = Date.now() + 800;
    clearDragMarks();
    dom.dropOverlay.classList.remove('active');
    requestAnimationFrame(() => scheduleRender());
  }
}

function setupDragOut() {
  let lastHoverPt = { x: -1, y: -1, inside: false };
  let scrollHoverTimer = 0;
  // 悬停即试听：记录光标坐标，滚轮停止后也能自动对准新落点行续播，移开/点击/拖拽即停
  dom.listBody.addEventListener('mousemove', (e) => {
    lastHoverPt = { x: e.clientX, y: e.clientY, inside: true };
  }, { passive: true });
  dom.listBody.addEventListener('mouseover', (e) => {
    lastHoverPt = { x: e.clientX, y: e.clientY, inside: true };
    const rowEl = e.target.closest ? e.target.closest('.row') : null;
    if (!rowEl || !rowEl._item) return;
    if (rowEl._item.path === hoverPath && (hoverTimer || (state.currentPath === rowEl._item.path && state.playing && !player.paused))) return;
    queueHoverPreview(rowEl._item);
  });
  dom.listBody.addEventListener('mouseleave', () => {
    lastHoverPt.inside = false;
    if (scrollHoverTimer) { clearTimeout(scrollHoverTimer); scrollHoverTimer = 0; }
    cancelHoverPreview(true);
  });
  dom.listBody.addEventListener('mousedown', () => cancelHoverPreview(false));
  dom.listBody.addEventListener('dragstart', () => cancelHoverPreview(true));
  dom.listBody.addEventListener('scroll', () => {
    cancelHoverPreview(false);
    if (scrollHoverTimer) clearTimeout(scrollHoverTimer);
    if (!state.hoverAudition || !lastHoverPt.inside) return;
    scrollHoverTimer = setTimeout(() => {
      scrollHoverTimer = 0;
      if (!lastHoverPt.inside || !state.hoverAudition || dragOutActive) return;
      const el = document.elementFromPoint(lastHoverPt.x, lastHoverPt.y);
      const rowEl = el && el.closest ? el.closest('.row') : null;
      if (rowEl && rowEl._item) queueHoverPreview(rowEl._item);
    }, 180);
  }, { passive: true });

  // AI 结果行也要能悬停试听：删掉那条的空行占位后重新绑
  function bindAiRowHover() {
    const box = document.getElementById('aiResults');
    if (!box || box._hoverBound) return;
    box._hoverBound = true;
    box.addEventListener('mouseover', (e) => {
      const row = e.target.closest ? e.target.closest('.ai-row') : null;
      if (!row || !row.dataset.path) return;
      if (row.dataset.path === hoverPath) return;
      const it = state.byPath.get(row.dataset.path);
      if (it) queueHoverPreview(it);
    });
    box.addEventListener('mouseleave', () => cancelHoverPreview(true));
    box.addEventListener('mousedown', () => cancelHoverPreview(false));
    box.addEventListener('dragstart', () => cancelHoverPreview(true));
    box.addEventListener('scroll', () => cancelHoverPreview(false), { passive: true });
  }
  bindAiRowHover();
  // 3.2.0 相似声音列表也同步支持悬停试听
  const simBody = document.getElementById('similarBody');
  if (simBody && !simBody._hoverBound) {
    simBody._hoverBound = true;
    simBody.addEventListener('mouseover', (e) => {
      const row = e.target.closest ? e.target.closest('.sim-row') : null;
      if (!row || !row.dataset.path) return;
      if (row.dataset.path === hoverPath) return;
      const it = state.byPath.get(row.dataset.path);
      if (it) queueHoverPreview(it);
    });
    simBody.addEventListener('mouseleave', () => cancelHoverPreview(true));
    simBody.addEventListener('mousedown', () => cancelHoverPreview(false));
    simBody.addEventListener('dragstart', () => cancelHoverPreview(true));
    simBody.addEventListener('scroll', () => cancelHoverPreview(false), { passive: true });
  }

  dom.listRows.addEventListener('dragstart', (e) => {
    const rowEl = e.target.closest ? e.target.closest('.row') : null;
    const item = rowEl && rowEl._item;
    if (!item) return;
    startDragOut(item, e);
  });

  dom.listRows.addEventListener('dragend', () => {
    clearDragMarks();
  });

  // dragend 靠不住：拖到别的窗口、或者系统拖拽抢走事件时都要靠这两条
  window.addEventListener('blur', clearDragMarks);
  document.addEventListener('pointerup', clearDragMarks, true);
  document.addEventListener('drop', () => setTimeout(clearDragMarks, 0), true);
}

// ---------------------------------------------------------------------------
// Selection handling
// ---------------------------------------------------------------------------
let pendingPlainClick = null;

let lastRowMouseDown = { path: '', x: 0, y: 0, at: 0 };
let prevRowMouseDown = { path: '', x: 0, y: 0, at: 0 };

function setupListInteraction() {
  dom.listBody.addEventListener('mousedown', (e) => {
    const rowEl = e.target.closest ? e.target.closest('.row') : null;
    if (!rowEl || !rowEl._item) return;
    const it = rowEl._item;
    const starBtn = e.target.closest ? e.target.closest('.star-btn') : null;
    if (starBtn && e.button === 0) {
      e.preventDefault();
      e.stopPropagation();
      const want = Number(starBtn.dataset.star) || 0;
      const next = (Number(it.rating) || 0) === want ? 0 : want;
      setItemRating(it, next);
      if (next === 0) {
        starBtn.classList.add('just-cleared');
        starBtn.addEventListener('mouseleave', () => starBtn.classList.remove('just-cleared'), { once: true });
      } else {
        starBtn.classList.remove('just-cleared');
      }
      return;
    }
    if (e.button === 0) {
      prevRowMouseDown = lastRowMouseDown;
      lastRowMouseDown = { path: it.path, x: e.clientX, y: e.clientY, at: performance.now() };
    }
    const idx = state.view.indexOf(it);

    if (e.button === 2) return; // context menu handled separately
    pendingPlainClick = null;

    if (e.shiftKey && (state.anchorPath || state.focusPath)) {
      const anchorKey = state.anchorPath || state.focusPath;
      const anchor = state.view.findIndex((i) => i.path === anchorKey);
      if (anchor >= 0) {
        const [a, b] = anchor < idx ? [anchor, idx] : [idx, anchor];
        if (!(e.ctrlKey || e.metaKey)) state.selection.clear();
        for (let i = a; i <= b; i++) state.selection.add(state.view[i].path);
        state.focusPath = it.path;
        scheduleRender();
        updateWavePanelForSelection();
        return;
      }
    }

    if (e.ctrlKey || e.metaKey) {
      if (state.selection.has(it.path)) state.selection.delete(it.path);
      else state.selection.add(it.path);
      state.focusPath = it.path;
      state.anchorPath = it.path;
      scheduleRender();
      return;
    }

    // 2.1.11 关键修复：多选状态下按住已选中的任意一行时，绝不在 mousedown 清空选区！
    // 这样用户直接拖动这一行到 DAW 就会触发原生多文件拖出；若没有拖动直接松手，才在 mouseup 收敛为单选并试听。
    if (state.selection.size > 1 && state.selection.has(it.path)) {
      pendingPlainClick = { path: it.path, x: e.clientX, y: e.clientY };
      return;
    }

    const wasOnly = state.selection.size === 1 && state.selection.has(it.path);
    state.selection.clear();
    state.selection.add(it.path);
    state.focusPath = it.path;
    state.anchorPath = it.path;
    scheduleRender();

    if (wasOnly && state.currentPath === it.path) {
      togglePlay();
    } else {
      playItem(it);
    }
  });

  dom.listBody.addEventListener('mouseup', (e) => {
    if (!pendingPlainClick || e.button !== 0) return;
    const pending = pendingPlainClick;
    pendingPlainClick = null;
    if (dragOutActive) return;
    if (Math.hypot(e.clientX - pending.x, e.clientY - pending.y) >= 6) return;
    const it = state.byPath.get(pending.path);
    if (!it) return;
    state.selection.clear();
    state.selection.add(it.path);
    state.focusPath = it.path;
    state.anchorPath = it.path;
    scheduleRender();
    playItem(it);
  });

  dom.listRows.addEventListener('dragstart', () => {
    pendingPlainClick = null;
  }, true);

  // 多选悬浮条交互：直接拖出全部选中项 / 送入 UCS 整理 / 取消多选
  const selBarDrag = $('selBarDrag');
  if (selBarDrag) {
    selBarDrag.addEventListener('dragstart', (e) => {
      pendingPlainClick = null;
      const firstPath = [...state.selection].find((p) => state.byPath.has(p));
      const it = firstPath ? state.byPath.get(firstPath) : null;
      if (it) startDragOut(it, e);
    });
  }
  const selBarUcs = $('selBarUcs');
  if (selBarUcs) {
    selBarUcs.addEventListener('click', () => {
      const items = [...state.selection].map((p) => state.byPath.get(p)).filter(Boolean);
      if (items.length && studioUcsHubCtl) studioUcsHubCtl.open({ items });
    });
  }
  const selBarClear = $('selBarClear');
  if (selBarClear) {
    selBarClear.addEventListener('click', () => {
      const keep = state.focusPath && state.byPath.has(state.focusPath) ? state.focusPath : null;
      state.selection.clear();
      if (keep) state.selection.add(keep);
      scheduleRender();
    });
  }

  dom.listBody.addEventListener('dblclick', (e) => {
    // 3.5.0 双击列表封面缩略图：直接筛选同专辑 / 同目录其他声音
    if (e.target && e.target.closest && e.target.closest('.col-art, .row-art')) {
      const rowEl = e.target.closest('.row');
      if (rowEl && rowEl._item) {
        e.preventDefault();
        e.stopPropagation();
        filterBySameAlbum(rowEl._item);
      }
      return;
    }
    // 2.8.0 屏蔽评分星星/按钮上的双击，且严格要求两次点击落在同一条音频且位移 ≤ 12px 才打开所在文件夹
    if (e.target && e.target.closest && e.target.closest('.star-btn, .star-row, button, input, a')) return;
    const rowEl = e.target.closest ? e.target.closest('.row') : null;
    if (!rowEl || !rowEl._item) return;
    const it = rowEl._item;
    if (prevRowMouseDown.path !== it.path || lastRowMouseDown.path !== it.path) return;
    if (Math.hypot(lastRowMouseDown.x - prevRowMouseDown.x, lastRowMouseDown.y - prevRowMouseDown.y) > 12) return;
    openInFinder(it);
  });

  dom.listBody.addEventListener('contextmenu', (e) => {
    const rowEl = e.target.closest ? e.target.closest('.row') : null;
    if (!rowEl || !rowEl._item) return;
    e.preventDefault();
    const it = rowEl._item;
    if (!state.selection.has(it.path)) {
      state.selection.clear();
      state.selection.add(it.path);
      state.focusPath = it.path;
      scheduleRender();
    }
    showContextMenu(e.clientX, e.clientY, it);
  });

  dom.listBody.addEventListener('scroll', () => scheduleRender(), { passive: true });
  // 3.2.1 监听列表视口高度变化（修复拉帘收起→展开后 display:none 导致 scrollTop 归零与列表空白）
  if (typeof ResizeObserver === 'function') {
    let lastListH = dom.listBody.clientHeight || 0;
    const listRo = new ResizeObserver(() => {
      const h = dom.listBody.clientHeight || 0;
      if (h > 0 && h !== lastListH) {
        lastListH = h;
        scheduleRender();
      } else if (h === 0) {
        lastListH = 0;
      }
    });
    listRo.observe(dom.listBody);
  }
  window.addEventListener('sb:curtain-expanded', () => {
    requestAnimationFrame(() => {
      renderList();
      if (wave && typeof wave.resize === 'function') wave.resize();
    });
  });
}

function updateWavePanelForSelection() {
  const p = state.focusPath;
  if (!p) return;
  const it = state.byPath.get(p);
  if (it) {
    const changed = state.currentPath !== it.path;
    state.currentPath = it.path;
    // 1.9.4：焦点换了素材，效果器也换成它自己那份
    if (changed) setFxForItem(it);
    updateWavePanel();
  }
}

// ---------------------------------------------------------------------------
// Context menu (custom, no Electron menu needed)
// ---------------------------------------------------------------------------
let ctxEl = null;
function showContextMenu(x, y, item, customActions) {
  closeContextMenu();
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.style.left = x + 'px';
  menu.style.top = y + 'px';

  const actions = customActions || [
    { label: '试听 / 暂停', run: () => playItem(item) },
    // 3.5.0 快速直导 DAW 入口暂隐藏（代码保留，后续探讨重启）
    { label: '音频信息 (Ctrl+I)', run: () => openInfoPanel(item) },
    ...(state.selection.size >= 2 && state.selection.size <= 6
      ? [{ label: `多轨实时对比所选 ${state.selection.size} 条`, run: () => openAbCompareFromSelection() }]
      : [
          { label: '加入多轨对比（最多 6 轨）', run: () => {
            if (!studioAbCtl) return;
            const cur = state.byPath.get(state.currentPath);
            if (!studioAbCtl.isActive() && cur && cur.path !== item.path) {
              studioAbCtl.openMany([cur, item], { autoPlay: true });
            } else {
              const slot = studioAbCtl.addItem(item, { autoOpen: true, autoPlay: true });
              if (slot) toast(`已载入对比 ${slot} 轨：${item.name}`);
            }
          } },
          { label: '设为对比 A 轨（跨目录对比）', run: () => studioAbCtl && studioAbCtl.setTrack('A', item, { autoOpen: true, autoPlay: false }) }
        ]),
    { label: '找听感相似 (Ctrl+Shift+F)', run: () => openSimilarPanel(item) },
    { label: '✦ AI 找同款 / 变体', run: () => openAiWithRefTrack(item, { autoRun: true }) },
    { label: '按 UCS 整理并导出…', run: () => studioUcsHubCtl && studioUcsHubCtl.open({ items: menuTargets(item) }) },
    { label: '在资源管理器中显示', run: () => openInFinder(item) },
    { label: '复制文件路径', run: () => copyText(item.path) },
    { label: '复制文件名', run: () => copyText(item.name) },
    { sep: true },
    { label: '加入资料库…', run: () => showCollectionPicker(x, y, item) },
    { label: '移动到分类…', run: () => showCategoryPicker(x, y, item) },
    { label: '转换格式…', run: () => showConvertFormatMenu(x, y, item) },
    { label: '批量工作流…', run: () => showBatchMenu(x, y, item) },
    ...(menuTargets(item).some((x) => getItemEditInfo(x).modified)
      ? [{
          label: menuTargets(item).filter((x) => getItemEditInfo(x).modified).length > 1
            ? `还原所有更改 (${menuTargets(item).filter((x) => getItemEditInfo(x).modified).length})`
            : '还原所有更改（清空修剪 / 淡入 / 变调 / 效果器）',
          run: () => resetAllItemEdits(menuTargets(item))
        }]
      : []),
    ...(item.missing
      ? [{ label: '重新检查这个文件', run: () => relinkOne(item) }]
      : []),
    ...(state.filter.type === 'collection'
      ? [{ label: `从「${collectionName(state.filter.value)}」移出`, run: () => removeItemsFromCollection(menuTargets(item), state.filter.value) }]
      : []),
    { sep: true },
    ...(menuTargets(item).some((x) => isAiGeneratedItem(x))
      ? [{
          label: menuTargets(item).filter((x) => isAiGeneratedItem(x)).length > 1
            ? `删除 AI 生成文件 (${menuTargets(item).filter((x) => isAiGeneratedItem(x)).length}，可撤回)`
            : '删除 AI 生成文件（移入回收站，可撤回）',
          danger: true,
          run: () => void deleteAiGeneratedItems(menuTargets(item).filter((x) => isAiGeneratedItem(x)))
        }]
      : []),
    { label: state.selection.size > 1 ? `从列表移除所选 (${state.selection.size})` : '从列表移除', run: () => removeSelection() },
    { label: '用系统播放器打开', run: () => sb.invoke('shell:open', item.path) }
  ];

  for (const a of actions) {
    if (a.sep) {
      const s = document.createElement('div');
      s.className = 'ctx-sep';
      menu.appendChild(s);
      continue;
    }
    const b = document.createElement('button');
    b.className = 'ctx-item';
    if (a.danger) b.classList.add('danger');
    if (a.muted) b.classList.add('muted');
    b.textContent = a.label;
    b.addEventListener('click', () => {
      closeContextMenu();
      a.run();
    });
    menu.appendChild(b);
  }

  document.body.appendChild(menu);
  ctxEl = menu;

  const rect = menu.getBoundingClientRect();
  if (rect.right > window.innerWidth - 6) menu.style.left = Math.max(6, window.innerWidth - rect.width - 6) + 'px';
  if (rect.bottom > window.innerHeight - 6) menu.style.top = Math.max(6, window.innerHeight - rect.height - 6) + 'px';
}

/** The row that was right-clicked plus the rest of the selection when it is part of it. */
function menuTargets(item) {
  if (!item) return [];
  if (state.selection.size > 1 && state.selection.has(item.path)) {
    return [...state.selection].map((p) => state.byPath.get(p)).filter(Boolean);
  }
  return [item];
}

/** Second-level menu: pick (or create) a library to drop the current rows into. */
function showCollectionPicker(x, y, item) {
  const items = menuTargets(item || state.byPath.get(state.focusPath));
  const acts = state.collections.map((col) => ({
    label: col.name,
    run: () => addItemsToCollection(items, col.id)
  }));
  if (state.collections.length) acts.push({ sep: true });
  acts.push({
    label: '＋ 新建资料库…',
    run: () => createCollectionFromPrompt(items)
  });
  showContextMenu(x, y, null, acts);
}

function createCollectionFromPrompt(seedItems) {
  pendingCollectionSeed = seedItems && seedItems.length ? seedItems : null;
  beginCollectionInput('create', null);
}

/** Second-level menu: move the current rows into one category. */
function showCategoryPicker(x, y, item) {
  const items = menuTargets(item || state.byPath.get(state.focusPath));
  const acts = state.categories.map((cat) => ({
    label: cat.name,
    run: () => addItemsToCategory(items, cat.id)
  }));
  if (state.categories.length) acts.push({ sep: true });
  acts.push({
    label: '＋ 新建分类…',
    run: () => {
      pendingCategorySeed = items;
      beginCategoryInput('create', null);
    }
  });
  showContextMenu(x, y, null, acts);
}

function closeContextMenu() {
  if (ctxEl) { ctxEl.remove(); ctxEl = null; }
}

document.addEventListener('mousedown', (e) => {
  if (ctxEl && !ctxEl.contains(e.target)) closeContextMenu();
}, true);

async function copyText(t) {
  try {
    await navigator.clipboard.writeText(t);
    toast('已复制');
  } catch {
    toast('复制失败');
  }
}

function openInFinder(item) {
  if (item.missing) {
    toast('文件已不在原位置');
    return;
  }
  sb.invoke('shell:reveal', item.path);
}

function removeSelection() {
  const paths = [...state.selection];
  if (!paths.length) return;
  const targets = paths.map((p) => state.byPath.get(p)).filter(Boolean);
  if (!targets.length) return;
  const prevFocus = state.focusPath;
  const snap = detachItems(targets);
  state.lastRemoved = snap.map((s) => s.it.path);
  state.selection.clear();
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();
  pushHistory({
    label: `移除 ${snap.length} 条音频`,
    undo: () => {
      reattachItems(snap);
      state.selection.clear();
      for (const s of snap) state.selection.add(s.it.path);
      if (prevFocus && state.byPath.has(prevFocus)) state.focusPath = prevFocus;
      scheduleRender();
    },
    redo: () => {
      detachItems(snap.map((s) => state.byPath.get(s.it.path)).filter(Boolean));
      computeView();
      renderSidebar();
      scheduleRender();
      scheduleSave();
    }
  });
  toast(`已从列表移除 ${snap.length} 个（Ctrl+Z 可撤回，磁盘文件不动）`);
}

// ---------------------------------------------------------------------------
// Volume
// ---------------------------------------------------------------------------
function applyGain(save = true) {
  player.setGainDb(state.gainDb);
  if (studioAbCtl) studioAbCtl.syncMasterGain();
  updateTransport();
  if (save) scheduleSave();
}

function setGainDb(db, save = true) {
  const next = Math.max(-60, Math.min(12, Math.round(db * 10) / 10));
  const changed = next !== state.gainDb;
  state.gainDb = next;
  applyGain(save && changed);
}

function adjustGain(delta) {
  setGainDb(state.gainDb + delta);
}

// ---------------------------------------------------------------------------
// Settings drawer
// ---------------------------------------------------------------------------
// 设置项越来越多，分成三块：常规 / 数据与位置 / AI 与插件。
// 只做「显示哪一组」，隐藏逻辑全在 style.css 的 `#settings[data-tab=…]` 规则里，
// 所以这里只负责给 data-tab 赋值 + 高亮按钮 + 记住上次看的是哪块。
const SETTINGS_TABS = ['general', 'appearance', 'data', 'ai', 'about'];

function setSettingsAiSub(sub) {
  const want = ['agent', 'gen', 'plugins'].includes(sub) ? sub : 'agent';
  if (dom.settings) dom.settings.dataset.aiSub = want;
  const subnav = $('aiSettingsSubtabs');
  if (subnav) {
    for (const btn of subnav.querySelectorAll('.ai-subtab')) {
      btn.classList.toggle('active', btn.dataset.aiSub === want);
    }
  }
}

function setSettingsTab(tab, save = true) {
  const want = SETTINGS_TABS.includes(tab) ? tab : 'general';
  if (dom.settings) dom.settings.dataset.tab = want;
  const bar = $('settingsTabs');
  if (bar) {
    for (const btn of bar.querySelectorAll('.settings-tab')) {
      btn.classList.toggle('active', btn.dataset.tab === want);
    }
  }
  if (state.ai.settingsTab !== want) {
    state.ai.settingsTab = want;
    if (save) scheduleSave();
  }
}

function setupSettingsTabs() {
  const bar = $('settingsTabs');
  if (!bar || bar._tabsBound) return;
  bar._tabsBound = true;
  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('.settings-tab');
    if (!btn) return;
    setSettingsTab(btn.dataset.tab);
  });
}

async function openSettings() {
  closeOtherDrawers('settings');
  state.settingsOpen = true;
  dom.settings.classList.remove('hidden');
  dom.settingsScrim.classList.remove('hidden');
  setSettingsTab(state.ai.settingsTab, false);
  syncDockTabs();
  // 每次打开都顺手问一下主进程：快捷键到底注册上没有（可能被别的程序占用）
  sb.invoke('dock:state')
    .then((st) => {
      if (st && typeof st.shortcut === 'boolean') {
        state.dock.shortcut = st.shortcut;
        syncDockUI();
      }
    })
    .catch(() => {});
  const info = await sb.invoke('app:info');
  dom.userDataPath.textContent = info.userData;
  const bytes = await sb.invoke('cache:size');
  dom.cacheSize.textContent = fmtSize(bytes);
  renderCleanupStats();
  renderRelinkStats();
  renderStorageInfo();
  renderBackupList();
  applyHoverAudition();
}

function closeSettings() {
  closeSbSelectMenu();
  state.settingsOpen = false;
  dom.settings.classList.add('hidden');
  dom.settingsScrim.classList.add('hidden');
  syncDockTabs();
}

// ---------------------------------------------------------------------------
// Metadata drawer
// ---------------------------------------------------------------------------
/** 老 library.json 里的条目没有标签层：选中时按需补一次（很便宜）。 */
async function ensureTags(it) {
  if (!it || !it.meta || it.meta.tags !== undefined || it.tagLoading) return;
  if (it.analysis === 'idle') return; // 完整分析会带上标签
  it.tagLoading = true;
  try {
    const res = await sb.invoke('audio:tags', it.path);
    if (res && res.ok) {
      it.meta.tags = res.tags || null;
      it.meta.tagGroups = res.tagGroups && res.tagGroups.length ? res.tagGroups : null;
      it.meta.cover = res.cover || null;
      rebuildHaystack(it);
      if (state.infoOpen && state.currentPath === it.path) renderInfoPanel(it);
      scheduleSave();
    }
  } catch {
    /* 文件没了就算了 */
  } finally {
    it.tagLoading = false;
  }
}
function fmtDate(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** 从包络数据里取真实峰值电平（dBFS）——不用再扫一遍文件。 */
function peakDbOf(peaks) {
  if (!peaks || !peaks.data) return null;
  let max = 0;
  for (let i = 1; i < peaks.data.length; i += 2) {
    const v = Math.abs(peaks.data[i]);
    if (v > max) max = v;
  }
  if (!max) return -Infinity;
  return 20 * Math.log10(max / 32767);
}

let infoViewPreset = 'all';
try { infoViewPreset = localStorage.getItem('sbInfoPreset') || 'all'; } catch { /* ignore */ }

function filterByMetaValue(val) {
  const q = String(val || '').trim();
  if (!q || !dom.search) return;
  dom.search.value = q;
  state.search = q;
  if (dom.searchClear) dom.searchClear.classList.toggle('hidden', !q);
  computeView();
  renderList();
  toast(`已按「${q.slice(0, 24)}」筛选同类素材`);
}

function infoRow(label, value, opts = {}) {
  const row = document.createElement('div');
  row.className = 'info-row';
  const k = document.createElement('span');
  k.className = 'info-key';
  k.textContent = label;
  const v = document.createElement('span');
  v.className = 'info-val' + (opts.mono ? ' mono' : '') + (opts.filter ? ' filterable' : '');
  if (opts.skipI18n) v.setAttribute('data-i18n-skip', '1');
  v.textContent = value;
  v.title = opts.title || (opts.filter ? '点击复制 · 点击右侧放大镜按此值筛选' : '点击复制');
  v.addEventListener('click', () => copyText(String(value)));
  row.append(k, v);
  if (opts.filter && String(value).trim()) {
    row.classList.add('has-filter');
    const fbtn = document.createElement('button');
    fbtn.type = 'button';
    fbtn.className = 'info-filter-btn';
    fbtn.textContent = '⌕';
    fbtn.title = `按「${String(value).slice(0, 24)}」筛选同类音效`;
    fbtn.addEventListener('click', (e) => { e.stopPropagation(); filterByMetaValue(value); });
    row.appendChild(fbtn);
  }
  return row;
}

const collapsedInfoSections = new Set();

function infoSection(title, secKey = '') {
  const sec = document.createElement('section');
  sec.className = 'info-sec' + (collapsedInfoSections.has(title) ? ' collapsed' : '');
  if (secKey) sec.dataset.sec = secKey;
  const h = document.createElement('h4');
  h.className = 'info-sec-head';
  const span = document.createElement('span');
  span.textContent = title;
  const caret = document.createElement('i');
  caret.className = 'info-sec-caret';
  caret.textContent = '▾';
  h.append(span, caret);
  h.addEventListener('click', () => {
    const isCol = sec.classList.toggle('collapsed');
    if (isCol) collapsedInfoSections.add(title);
    else collapsedInfoSections.delete(title);
  });
  sec.appendChild(h);
  return sec;
}

let deepScheduleTimer = 0;

const INFO_HIDDEN_KEY = 'sbInfoHiddenSecV1';
let infoHiddenSecs = new Set();
try {
  const arr = JSON.parse(localStorage.getItem(INFO_HIDDEN_KEY) || '[]');
  if (Array.isArray(arr)) infoHiddenSecs = new Set(arr.map(String));
} catch { /* ignore */ }
const isInfoSecOn = (k) => !infoHiddenSecs.has(k);

function renderInfoCustomizePopover() {
  const pop = $('infoCustPopover');
  if (!pop) return;
  pop.textContent = '';
  const head = document.createElement('div');
  head.className = 'info-cust-title';
  head.innerHTML = '<span>自定义显示区块</span>';
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'btn small ghost';
  resetBtn.textContent = '全部显示';
  resetBtn.addEventListener('click', () => {
    infoHiddenSecs.clear();
    try { localStorage.setItem(INFO_HIDDEN_KEY, '[]'); } catch { /* ignore */ }
    renderInfoCustomizePopover();
    const cur = state.byPath.get(state.currentPath);
    if (cur) renderInfoPanel(cur);
  });
  head.appendChild(resetBtn);
  const grid = document.createElement('div');
  grid.className = 'info-cust-grid';
  for (const def of INFO_SECTION_DEFS) {
    const lbl = document.createElement('label');
    lbl.className = 'info-cust-chk';
    const chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = isInfoSecOn(def.key);
    chk.addEventListener('change', () => {
      if (chk.checked) infoHiddenSecs.delete(def.key);
      else infoHiddenSecs.add(def.key);
      try { localStorage.setItem(INFO_HIDDEN_KEY, JSON.stringify([...infoHiddenSecs])); } catch { /* ignore */ }
      const cur = state.byPath.get(state.currentPath);
      if (cur) renderInfoPanel(cur);
    });
    const sp = document.createElement('span');
    sp.textContent = def.label;
    lbl.append(chk, sp);
    grid.appendChild(lbl);
  }
  pop.append(head, grid);
}

let _lastInfoRenderedPath = null;
let _lastInfoRenderedSig = '';

function infoPanelRenderSig(it) {
  if (!it) return 'null';
  const m = it.meta || {};
  const t = m.tags || null;
  const trimK = it.trim ? `${it.trim.start.toFixed(2)}:${it.trim.end.toFixed(2)}` : '';
  return [
    it.path, it.name, it.missing ? 1 : 0, it.rating || 0, it.notes || '',
    it.ucsCatId || '', it.categoryId || '', (it.collections || []).join(','),
    trimK, m.container || '', m.sampleRate || 0, m.bitDepth || 0, m.channels || 0,
    m.duration ? Math.round(m.duration * 100) : 0,
    t ? Object.keys(t).length : -1,
    m.tagGroups ? m.tagGroups.length : 0,
    infoViewPreset, state.sidecarSync ? 1 : 0,
    [...infoHiddenSecs].sort().join(',')
  ].join('|');
}

function syncInfoPanelSmart(it) {
  const nextPath = it ? it.path : null;
  const nextSig = infoPanelRenderSig(it);
  if (nextPath === _lastInfoRenderedPath && nextSig === _lastInfoRenderedSig) return;
  renderInfoPanel(it, { preserveScroll: nextPath === _lastInfoRenderedPath });
}

function renderInfoPanel(it, opts = {}) {
  const body = dom.infoBody;
  const sameItem = !!(it && it.path === _lastInfoRenderedPath);
  const keepScroll = sameItem && opts.preserveScroll !== false;
  const prevScrollTop = keepScroll ? body.scrollTop : 0;
  _lastInfoRenderedPath = it ? it.path : null;
  _lastInfoRenderedSig = infoPanelRenderSig(it);
  body.textContent = '';
  if (!it) {
    dom.infoTitle.textContent = '音频信息';
    const p = document.createElement('p');
    p.className = 'setting-desc';
    p.textContent = '点击任意音频即可在右侧实时显示完整元数据与信息。';
    body.appendChild(p);
    return;
  }

  dom.infoTitle.textContent = it.name;
  const m = it.meta || {};
  const t = m.tags || {};

  // 2.1.2 检查器视图预设切换（全部 / 音效设计 / 录音师 / 音乐）
  const presetBar = document.createElement('div');
  presetBar.className = 'info-presets';
  for (const [pid, plabel] of [['all', '全部'], ['sfx', '音效设计'], ['record', '录音师'], ['music', '音乐']]) {
    const pb = document.createElement('button');
    pb.type = 'button';
    pb.className = 'info-preset-btn' + (infoViewPreset === pid ? ' active' : '');
    pb.textContent = plabel;
    pb.addEventListener('click', () => {
      infoViewPreset = pid;
      try { localStorage.setItem('sbInfoPreset', pid); } catch { /* ignore */ }
      renderInfoPanel(it);
    });
    presetBar.appendChild(pb);
  }
  body.appendChild(presetBar);

  // 封面置顶展示（双击查看同专辑/同目录素材）
  if (isInfoSecOn('cover')) {
    const cover = infoSection('封面', 'cover');
    const holder = document.createElement('div');
    holder.className = 'info-cover';
    holder.id = 'infoCover';
    holder.title = tr('双击展示同专辑 / 同目录其他声音');
    holder.addEventListener('dblclick', () => filterBySameAlbum(it));
    cover.appendChild(holder);
    body.appendChild(cover);
    loadCoverInto(holder, it, cover);
  }

  // 2.2.0 评分与备注（支持本地 SQLite + 可选目录伴生 .soundbin.meta.json 跨设备同步）
  if (isInfoSecOn('rating')) {
    const rSec = infoSection('评分与备注', 'rating');
    const rBar = document.createElement('div');
    rBar.className = 'info-rate-bar';
    const starWrap = document.createElement('span');
    starWrap.className = 'star-row';
    const curRate = Math.max(0, Math.min(5, Math.round(Number(it.rating) || 0)));
    for (let s = 1; s <= 5; s++) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'star-btn' + (s <= curRate ? ' on' : '');
      b.textContent = '★';
      b.title = `评 ${s} 星（再点取消）`;
      b.addEventListener('click', () => {
        const nextR = curRate === s ? 0 : s;
        setItemRating(it, nextR);
        if (nextR === 0) {
          const freshBtns = dom.infoBody && dom.infoBody.querySelectorAll('.info-rate-bar .star-btn');
          const curB = freshBtns && freshBtns[s - 1];
          if (curB) {
            curB.classList.add('just-cleared');
            curB.addEventListener('mouseleave', () => curB.classList.remove('just-cleared'), { once: true });
          }
        }
      });
      starWrap.appendChild(b);
    }
    const rLbl = document.createElement('span');
    rLbl.className = 'mono muted';
    rLbl.textContent = curRate ? `${curRate} / 5 ★` : '未评分';
    rBar.append(starWrap, rLbl);
    const ta = document.createElement('textarea');
    ta.className = 'info-note-input';
    ta.id = 'infoNoteInput';
    ta.placeholder = '输入素材备注、场记或听感笔记（失焦自动保存，可搜可跨设备同步）…';
    ta.value = it.notes || '';
    ta.addEventListener('change', () => setItemNotes(it, ta.value));
    const hint = document.createElement('div');
    hint.className = 'info-note-hint';
    hint.innerHTML = `<span>${state.sidecarSync ? '✓ 已开启目录伴生同步' : '仅保存在本地数据库'}</span>`;
    rSec.append(rBar, ta, hint);
    body.appendChild(rSec);
  }

  // 2.1.7 检查器快捷操作：频谱找相似 + UCS v8.2.1 官方 CatID 识别与归类
  if (isInfoSecOn('ucs')) {
    const ucsSec = infoSection('UCS v8.2.1 与声学检索', 'ucs');
    const curUcs = getUcsEntry(it.ucsCatId || it.ucs?.catId) || suggestUcsForItem(it);
    const bar = document.createElement('div');
    bar.className = 'info-ucs-card';
    bar.innerHTML = [
      `<div class="info-ucs-top">`,
      `  <span class="ucs-pill${it.ucsCatId ? ' assigned' : ''}">${curUcs ? (() => { const lp = ucsLocalPair(curUcs, getLang()); return `${curUcs.id} · ${lp.cat}/${lp.sub}`; })() : tr('未匹配 UCS')}</span>`,
      `  <div style="display:flex;gap:4px">`,
      `    <button type="button" class="btn small" id="infoBtnSpecSim">找听感相似</button>`,
      `    <button type="button" class="btn small accent-soft" id="infoBtnAiVar">✦ AI 找变体</button>`,
      `  </div>`,
      `</div>`,
      `<div class="info-ucs-pick">`,
      `  <input type="text" id="infoUcsFilter" placeholder="搜索指定官方分类（如 爆炸/汽车/脚步）…"/>`,
      `  <select id="infoUcsSel"></select>`,
      `  <button type="button" class="btn small" id="infoUcsSave">绑定</button>`,
      `</div>`
    ].join('');
    const sel = bar.querySelector('#infoUcsSel');
    const flt = bar.querySelector('#infoUcsFilter');
    const fill = (q) => {
      let list = searchUcs(q, 36);
      // 2.9.0 无搜索词时确保当前已识别/绑定的 UCS 排在首位并选中，彻底避免误绑成第一条 AIRBlow
      if (!String(q || '').trim() && curUcs && !list.some((e) => e.id === curUcs.id)) {
        list = [curUcs, ...list.slice(0, 35)];
      }
      sel.innerHTML = list.map((e) => `<option value="${e.id}">${formatUcsLabel(e)}</option>`).join('');
      if (curUcs && list.some((e) => e.id === curUcs.id)) sel.value = curUcs.id;
    };
    fill('');
    flt.addEventListener('input', () => fill(flt.value));
    bar.querySelector('#infoUcsSave').addEventListener('click', () => {
      const e = getUcsEntry(sel.value);
      if (!e) return;
      it.ucsCatId = e.id;
      it.ucs = { ...(it.ucs || {}), catId: e.id, official: true, category: e.cat, sub: e.sub, catZh: e.catZh, subZh: e.subZh, catShort: e.short };
      rebuildHaystack(it);
      pendingDirtyPaths.add(it.path);
      scheduleSave();
      renderInfoPanel(it);
      const lp = ucsLocalPair(e);
      toast(tPair(`已绑定行业标准分类：${e.id}（${lp.cat}/${lp.sub}）`, `Bound UCS CatID: ${e.id} (${lp.cat}/${lp.sub})`));
    });
    bar.querySelector('#infoBtnSpecSim').addEventListener('click', () => openSimilarPanel(it));
    bar.querySelector('#infoBtnAiVar').addEventListener('click', () => openAiWithRefTrack(it, { autoRun: true }));
    ucsSec.appendChild(bar);
    body.appendChild(ucsSec);
  }

  // 2.1.2 专业元数据摘要卡（按视图预设突出关键字段，每项支持一键点击筛选同类）
  if (isInfoSecOn('meta')) {
    const metaRows = [];
    const pushIf = (cond, lbl, val, filter = true) => { if (cond && val) metaRows.push([lbl, String(val), filter]); };
    const isAll = infoViewPreset === 'all', isSfx = infoViewPreset === 'sfx', isRec = infoViewPreset === 'record', isMus = infoViewPreset === 'music';
    const ucsObj = getUcsEntry(it.ucsCatId || it.ucs?.catId);
    const ucsLp = ucsObj ? ucsLocalPair(ucsObj) : null;
    pushIf(true, 'UCS 分类', ucsObj ? `${ucsObj.id} · ${ucsLp.cat}/${ucsLp.sub}` : (it.ucs?.catId || ''));
    pushIf(isAll || isSfx || isMus, '标题', t.title);
    pushIf(isAll || isSfx || isRec, '描述 / 备注', t.comment || it.notes, false);
    pushIf(isAll || isSfx || isMus, '分类 / 风格', t.genre);
    pushIf(isAll || isSfx, '子分类', t.subCategory);
    pushIf(isAll || isSfx, '关键词', t.keywords);
    pushIf(isAll || isSfx || isRec || isMus, '设计师 / 艺术家', t.artist);
    pushIf(isAll || isSfx || isMus, '音色库 / 专辑', t.album);
    pushIf(isAll || isRec, '话筒', t.microphone);
    pushIf(isAll || isRec, '录音地点', t.location);
    pushIf(isAll || isRec || isSfx, '来源', t.source);
    pushIf(isAll || isMus, 'BPM', t.bpm);
    pushIf(isAll || isMus, '调性', t.key);
    pushIf(isAll || isRec, '日期', t.date, false);
    pushIf(isAll || isRec, '版权', t.copyright, false);
    if (metaRows.length) {
      const mSec = infoSection('内容与制作元数据', 'meta');
      for (const [lbl, val, flt] of metaRows) mSec.appendChild(infoRow(lbl, val, { filter: flt }));
      body.appendChild(mSec);
    }
  }

  if (isInfoSecOn('file')) {
    const basic = infoSection('文件', 'file');
    basic.appendChild(infoRow('文件名', it.name, { skipI18n: true }));
    basic.appendChild(infoRow('路径', it.path, { mono: true, title: it.path, skipI18n: true }));
    basic.appendChild(infoRow('大小', fmtSize(it.size)));
    basic.appendChild(infoRow('修改时间', fmtDate(it.mtimeMs)));
    if (it.trim) {
      basic.appendChild(infoRow('修剪选区',
        `${fmtTC(it.trim.start)} – ${fmtTC(it.trim.end)}（${(it.trim.end - it.trim.start).toFixed(3)} s）`));
    }
    if (!it.missing) {
      const convRow = document.createElement('div');
      convRow.className = 'info-convert-bar';
      convRow.style.cssText = 'display:flex;gap:6px;align-items:center;margin-top:8px;flex-wrap:wrap;';
      convRow.innerHTML = [
        '<select id="infoConvFmt" class="btn small ghost" style="padding:3px 6px">',
        '  <option value="wav24">WAV 24-bit</option>',
        '  <option value="wav16">WAV 16-bit</option>',
        '  <option value="wav32f">WAV 32-bit Float</option>',
        '  <option value="aiff24">AIFF 24-bit</option>',
        '</select>',
        '<button type="button" class="btn small" id="infoBtnConvert">一键转换格式</button>'
      ].join('');
      convRow.querySelector('#infoBtnConvert').addEventListener('click', () => {
        const fmt = convRow.querySelector('#infoConvFmt').value || 'wav24';
        void convertItemsToFormat([it], fmt, 0);
      });
      basic.appendChild(convRow);
    }
    body.appendChild(basic);
  }

  // 来源（1.9.0）：这条是从哪条素材做出来的、用什么参数、又派生出了什么
  if (isInfoSecOn('lineage')) {
    const lin = lineageOf(it.path);
    const kids = lineageChildrenOf(it.path);
    if (lin || kids.length) {
      const src = infoSection('来源', 'lineage');
      if (lin) {
        if (lin.parent) {
          src.appendChild(infoRow('派生自', baseName(lin.parent), { title: lin.parent }));
        } else {
          src.appendChild(infoRow('派生自', 'AI 生成（没有源文件）'));
        }
        src.appendChild(infoRow('方式', KIND_LABEL[lin.kind] || lin.kind || '—'));
        const p = lin.params || {};
        const bits = [];
        if (p.start != null && p.end != null) bits.push(`${fmtTC(p.start)}–${fmtTC(p.end)}`);
        if (p.seconds != null) bits.push(`${p.seconds} 秒`);
        if (p.plugin) bits.push(String(p.plugin));
        if (bits.length) src.appendChild(infoRow('参数', bits.join(' · ')));
        if (lin.at) src.appendChild(infoRow('记录时间', fmtDate(lin.at)));
      }
      if (kids.length) {
        const kinds = [...new Set(kids.map((k) => KIND_LABEL[k.kind] || k.kind))];
        src.appendChild(infoRow('派生出', `${kids.length} 条（${kinds.join('、')}）`));
      }
      body.appendChild(src);
    }
  }

  if (isInfoSecOn('tech')) {
    const tech = infoSection('技术参数', 'tech');
    if (m.container) tech.appendChild(infoRow('容器', m.container));
    if (m.codec) tech.appendChild(infoRow('编码', m.codec));
    if (m.sampleRate) tech.appendChild(infoRow('采样率', `${m.sampleRate} Hz`));
    if (m.bitDepth) tech.appendChild(infoRow('位深', `${m.bitDepth} bit${m.isFloat ? ' float' : ''}`));
    if (m.channels) tech.appendChild(infoRow('声道', `${m.channels}（${fmtChannels(m.channels, m.channelLayout)}）`));
    if (m.channels > 2) {
      const note = document.createElement('p');
      note.className = 'setting-desc';
      note.textContent = '多声道文件仅用于波形显示与声道布局；试听会按立体声降混，内置效果器与导出目前也是立体声。';
      tech.appendChild(note);
    }
    if (m.duration) tech.appendChild(infoRow('时长', fmtTC(m.duration)));
    if (m.frames) tech.appendChild(infoRow('采样帧数', String(m.frames)));
    const db = peakDbOf(it.peaks);
    if (db != null) {
      tech.appendChild(infoRow('峰值电平', db === -Infinity ? '-∞ dBFS' : `${db.toFixed(2)} dBFS`));
    }
    if (m.isBWF) tech.appendChild(infoRow('BWF', '是'));
    if (it.categoryId) tech.appendChild(infoRow('分类', categoryName(it.categoryId)));
    const cols = (it.collections || []).map((id) => collectionName(id)).filter(Boolean);
    if (cols.length) tech.appendChild(infoRow('资料库', cols.join('、')));
    body.appendChild(tech);
  }

  // 电平与响度 + 频谱图：本地算，异步填进来（几百 MB 的文件要一两秒）
  if (isInfoSecOn('loudness')) {
    const lv = infoSection('电平与响度', 'loudness');
    const lufs = infoRow('响度（LUFS-I）', '计算中…');
    lufs.id = 'infoLufs';
    const pk = infoRow('数字峰值', '计算中…');
    pk.id = 'infoPeakRow';
    const lra = infoRow('动态范围（LRA）', '计算中…');
    lra.id = 'infoLra';
    const hl = infoRow('电平起伏 / 安静段', '计算中…');
    hl.id = 'infoHealth';
    lv.appendChild(lufs);
    lv.appendChild(pk);
    lv.appendChild(lra);
    lv.appendChild(hl);
    body.appendChild(lv);

    const sp = infoSection('频谱图');
    const canvas = document.createElement('canvas');
    canvas.className = 'info-spec';
    canvas.id = 'infoSpecCanvas';
    const note = document.createElement('p');
    note.className = 'setting-desc';
    note.id = 'infoSpecNote';
    note.textContent = '计算中…';
    sp.appendChild(canvas);
    sp.appendChild(note);
    body.appendChild(sp);

    const want = it.path;
    const isNonPcmExt = /\.(flac|mp3|ogg|opus|m4a|aac|mp4|webm|wma)$/i.test(want) ||
      (m.container && !/^(WAV|AIFF|AIF|RF64|BWF|PCM)$/i.test(String(m.container)));
    if (deepScheduleTimer) { clearTimeout(deepScheduleTimer); deepScheduleTimer = 0; }
    if (isNonPcmExt) {
      const setQuick = (el, txt) => { const v = el && el.querySelector('.info-val'); if (v) v.textContent = txt; };
      setQuick(lufs, '—');
      const pkDb = peakDbOf(it.peaks);
      setQuick(pk, pkDb != null ? (pkDb === -Infinity ? '-∞ dBFS' : `${pkDb.toFixed(2)} dBFS`) : '—');
      setQuick(lra, '—');
      setQuick(hl, '—');
      note.textContent = '当前为压缩/非 PCM 格式，已跳过离线响度与频谱图计算（波形试听不受影响）';
    } else {
      deepScheduleTimer = setTimeout(() => {
        deepScheduleTimer = 0;
        if (state.currentPath !== want) return;
        ensureDeep(it).then((d) => {
          if (state.currentPath !== want) return;
          const setVal = (id, text) => {
            const row = document.getElementById(id);
            const v = row && row.querySelector('.info-val');
            if (v) v.textContent = text;
          };
          if (!d) {
            setVal('infoLufs', '—');
            setVal('infoPeakRow', '—');
            setVal('infoLra', '—');
            setVal('infoHealth', '—');
            const n2 = document.getElementById('infoSpecNote');
            if (n2) n2.textContent = '这个文件算不了（可能不是 PCM，或者读不到）';
            return;
          }
          const L = d.loudness || {};
          setVal('infoLufs', isFinite(L.integrated) ? `${L.integrated.toFixed(1)} LUFS` : '-∞');
          setVal('infoPeakRow', isFinite(L.peakDb) ? `${L.peakDb.toFixed(2)} dBFS` : '-∞');
          setVal('infoLra', isFinite(L.lra) ? `${L.lra.toFixed(1)} LU` : '—');
          const H = d.health;
          if (H && isFinite(H.spread)) {
            setVal('infoHealth',
              `起伏 ${H.spread.toFixed(1)} dB · 安静段 ${H.quietPct.toFixed(1)}%`);
          } else {
            setVal('infoHealth', '—');
          }
          const c2 = document.getElementById('infoSpecCanvas');
          if (c2 && d.spectrum) drawSpectrum(c2, d.spectrum);
          const n3 = document.getElementById('infoSpecNote');
          if (n3) {
            n3.textContent = d.spectrum
              ? `30 Hz – 20 kHz，横轴时间，越亮越响（K 加权前的原始频谱）`
              : '文件太短或读不到，没有频谱';
          }
        });
      }, deepCache.has(want) ? 0 : 150);
    }
  }

  if (isInfoSecOn('rawTags')) {
    for (const g of (m.tagGroups || [])) {
      const sec = infoSection(g.title);
      for (const [label, value] of g.rows) sec.appendChild(infoRow(label, value));
      body.appendChild(sec);
    }

    if (!m.tagGroups || !m.tagGroups.length) {
      const none = infoSection('元数据');
      const p = document.createElement('p');
      p.className = 'setting-desc';
      p.textContent = m.tags && Object.keys(m.tags).length
        ? '只找到通用字段，没有 BWF / iXML / ID3 标签块。'
        : '这个文件没有内嵌标签（bext / iXML / LIST-INFO / ID3 都没找到）。';
      none.appendChild(p);
      body.appendChild(none);
    }
  }

  const foot = document.createElement('div');
  foot.className = 'info-foot';
  const copyBtn = document.createElement('button');
  copyBtn.className = 'btn small';
  copyBtn.textContent = '复制全部信息';
  copyBtn.addEventListener('click', () => copyText(infoAsText(it)));
  foot.appendChild(copyBtn);
  body.appendChild(foot);
  if (keepScroll && prevScrollTop > 0) {
    body.scrollTop = prevScrollTop;
    requestAnimationFrame(() => { if (_lastInfoRenderedPath === it.path) body.scrollTop = prevScrollTop; });
  } else if (!sameItem) {
    body.scrollTop = 0;
  }
}

function infoAsText(it) {
  const lines = [it.name, it.path];
  const rows = dom.infoBody.querySelectorAll('.info-sec');
  for (const sec of rows) {
    const title = sec.querySelector('h4');
    if (title) lines.push('', `[${title.textContent}]`);
    for (const row of sec.querySelectorAll('.info-row')) {
      const k = row.querySelector('.info-key');
      const v = row.querySelector('.info-val');
      if (k && v) lines.push(`${k.textContent}: ${v.textContent}`);
    }
  }
  return lines.join('\n');
}

function syncInfoToggleBtn() {
  const btn = $('btnInfoToggle');
  if (!btn) return;
  btn.classList.toggle('active', !!state.infoOpen);
  btn.setAttribute('aria-pressed', state.infoOpen ? 'true' : 'false');
}

function openInfoPanel(it) {
  if (document.body.classList.contains('dock-docked') || window.innerWidth <= 960) {
    closeOtherDrawers('info');
  }
  state.infoOpen = true;
  state.autoInfo = true;
  document.body.classList.add('info-open');
  dom.infoPanel.classList.remove('hidden');
  syncInfoToggleBtn();
  renderInfoPanel(it);
  if (it) ensureTags(it);
  if (typeof window.__sbSyncDeckH === 'function') requestAnimationFrame(window.__sbSyncDeckH);
  requestAnimationFrame(() => {
    scheduleRender();
    if (studioImportMgr && typeof studioImportMgr.placeAtSidebarDefault === 'function') {
      studioImportMgr.placeAtSidebarDefault();
    }
  });
  if (typeof xyPad !== 'undefined' && xyPad.open) requestAnimationFrame(() => xyLayout());
}

function closeInfoPanel(keepAuto = false) {
  state.infoOpen = false;
  // 用户手动关掉之后就别再自动弹了，直到他自己用 Ctrl+I 或再点开
  // 进贴边模式时是程序自己收起的，不能当成用户主动关掉
  if (!keepAuto) state.autoInfo = false;
  document.body.classList.remove('info-open');
  dom.infoPanel.classList.add('hidden');
  const pop = $('infoCustPopover');
  if (pop) pop.classList.add('hidden');
  syncInfoToggleBtn();
  requestAnimationFrame(() => {
    scheduleRender();
    if (studioImportMgr && typeof studioImportMgr.placeAtSidebarDefault === 'function') {
      studioImportMgr.placeAtSidebarDefault();
    }
  });
  if (typeof xyPad !== 'undefined' && xyPad.open) requestAnimationFrame(() => xyLayout());
}

function toggleInfoPanel() {
  if (state.infoOpen) { closeInfoPanel(); return; }
  const it = state.byPath.get(state.currentPath) ||
             (state.selection.size === 1 ? state.byPath.get([...state.selection][0]) : null);
  // 3.2.0 即使尚未选中音频也允许点亮顶部「信息」按钮打开信息栏，之后点哪条就实时显示哪条
  openInfoPanel(it || null);
}

/** 封面预览：内嵌图片优先，其次同目录的 cover/folder 图片。 */
async function loadCoverInto(holder, it, section) {
  holder.textContent = '正在读取封面…';
  const addNote = (text) => {
    if (!section) return;
    const p = document.createElement('p');
    p.className = 'setting-desc';
    p.textContent = text;
    section.appendChild(p);
  };
  try {
    let res = artCache.get(it.path);
    if (res === undefined) {
      const raw = await sb.invoke('art:cover', { path: it.path });
      res = raw && raw.ok
        ? { url: raw.url, source: raw.source, from: raw.from, rel: raw.rel, mime: raw.mime, bytes: raw.bytes }
        : null;
      artCache.set(it.path, res);
    }
    if (!res || !res.url) {
      const img = new Image();
      img.className = 'cover-placeholder';
      img.onload = () => {
        holder.textContent = '';
        holder.appendChild(img);
      };
      img.src = placeholderArt(it);
      img.alt = it.name;
      return;
    }
    const img = new Image();
    img.onload = () => {
      holder.textContent = '';
      holder.appendChild(img);
      const rel = res.rel || (res.from ? baseName(res.from) : '');
      if (res.source === 'folder') {
        addNote(`来自同目录图片：${rel}`);
      } else if (res.source === 'artwork') {
        addNote(`来自封面目录：${rel}`);
      } else if (res.source === 'ancestor') {
        addNote(`来自上级目录：${rel}`);
      } else if (res.source === 'embedded') {
        addNote(`内嵌图片 · ${res.mime || 'image'} · ${fmtSize(res.bytes || 0)}`);
      }
    };
    img.onerror = () => { holder.textContent = '图片无法解码'; };
    img.src = res.url;
    img.alt = it.name;
  } catch {
    holder.textContent = '封面数据无法读取';
  }
}

// ---------------------------------------------------------------------------
// Keyboard
// ---------------------------------------------------------------------------
function setupKeyboard() {
  window.addEventListener('keydown', (e) => {
    const active = document.activeElement;
    const tag = active && active.tagName;
    const typing = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!(active && active.isContentEditable);
    const mod = e.ctrlKey || e.metaKey;
    const k = String(e.key || '').toLowerCase();

    // 面板开关、搜索、旁通是全局的：光标停在输入框里也能直接按
    if (mod && !e.altKey) {
      if (k === 'f' && !e.shiftKey) {
        e.preventDefault();
        if (dom.search) { dom.search.focus(); dom.search.select(); }
        return;
      }
      if (k === 'f' && e.shiftKey) { e.preventDefault(); toggleSimilarPanel(); return; }
      if (k === 'k' && !e.shiftKey) { e.preventDefault(); toggleAiPanel(); return; }
      if (k === 'u' && !e.shiftKey) {
        e.preventDefault();
        if (studioUcsHubCtl) {
          if (studioUcsHubCtl.isOpen && studioUcsHubCtl.isOpen()) studioUcsHubCtl.close();
          else studioUcsHubCtl.open();
        }
        return;
      }
      if (k === 'i' && !e.shiftKey) { e.preventDefault(); toggleInfoPanel(); return; }
      if (k === 'e' && e.shiftKey) { e.preventDefault(); toggleFxPanel(); return; }
      if (k === 'b' && e.shiftKey) { e.preventDefault(); fxBypass(); return; }
    }

    if (typing) {
      if (e.key === 'Escape') {
        // 焦点在抽屉里的输入框时，Escape 先关抽屉，再谈清空搜索
        if (active && active.closest && active.closest('#ucsHubPanel') && studioUcsHubCtl && studioUcsHubCtl.isOpen && studioUcsHubCtl.isOpen()) { studioUcsHubCtl.close(); return; }
        if (active && active.closest && active.closest('#aiPanel') && state.ai.open) { closeAiPanel(); return; }
        if (active && active.closest && active.closest('#fxPanel') && fxOpen) {
          if (vst.editorOpen) {
            active.blur();
            player.disableVstLive();
            void sb.invoke('vst:close-editor').catch(() => {});
          } else {
            closeFxPanel();
          }
          return;
        }
        if (active && active.closest && active.closest('#aiSynthSection') && synth.open) { closeSynthPanel(); return; }
        active.blur();
        if (dom.search && dom.search.value) { dom.search.value = ''; applySearch(''); }
      }
      return;
    }

    // 2.1.11 通用大众化组合键（仅非文本输入态接管，绝不抢输入框原生 Ctrl+Z / Ctrl+A / Ctrl+C）
    if (mod && !e.altKey) {
      if (k === 'z' && !e.shiftKey) {
        e.preventDefault();
        undoLastAction();
        return;
      }
      if ((k === 'y' && !e.shiftKey) || (k === 'z' && e.shiftKey)) {
        e.preventDefault();
        redoLastAction();
        return;
      }
      if (k === 'a' && !e.shiftKey) {
        e.preventDefault();
        selectAllInView();
        return;
      }
      if (k === 'c' && !e.shiftKey) {
        const txtSel = window.getSelection && window.getSelection().toString();
        if (!txtSel && state.selection.size > 0) {
          e.preventDefault();
          const paths = [];
          for (const it of state.view) {
            if (state.selection.has(it.path)) paths.push(it.path);
          }
          for (const p of state.selection) {
            if (!paths.includes(p) && state.byPath.has(p)) paths.push(p);
          }
          if (paths.length) {
            navigator.clipboard.writeText(paths.join('\n'))
              .then(() => toast(paths.length > 1 ? `已复制 ${paths.length} 条音频路径` : '已复制文件路径'))
              .catch(() => toast('复制失败'));
          }
          return;
        }
      }
      if (k === 'c' && e.shiftKey) {
        e.preventDefault();
        if (typeof window.dawBakeAndDispatch === 'function') void window.dawBakeAndDispatch('clipboard');
        return;
      }
      // 3.5.0 避开 Pro Tools 原生 Ctrl+Shift+S (Save Copy In) 冲突，改用 Ctrl+Alt+Enter / Ctrl+Shift+D 一键 Spot
      if ((k === 'enter' && e.altKey) || (k === 'd' && e.shiftKey)) {
        e.preventDefault();
        if (typeof window.dawBakeAndDispatch === 'function') void window.dawBakeAndDispatch('auto');
        return;
      }
      if (k === 'e' && !e.shiftKey) {
        e.preventDefault();
        exportTrimSelection();
        return;
      }
      return;
    }

    if (e.altKey) return;

    // 2.9.0 采样器打开时钢琴键盘（A W S E D F T G Y H U J K）独占单键，绝不误触淡入淡出/缩放/单声道/播放
    if (typeof samplerUi !== 'undefined' && samplerUi && samplerUi.open && e.key !== 'Escape' && e.key !== ' ') {
      if (/^[awsedftgyhujk]$/i.test(e.key)) return;
    }

    // 2.9.0 单键快速评分（1-5 标星，0 清零评分；仅非输入态且无修饰键）
    if (!e.ctrlKey && !e.metaKey && !e.shiftKey && /^[0-5]$/.test(e.key)) {
      const target = state.byPath.get(state.currentPath) || state.byPath.get(state.focusPath);
      if (target) {
        e.preventDefault();
        const want = Number(e.key);
        const cur = Math.round(Number(target.rating) || 0);
        const nextR = (want > 0 && cur === want) ? 0 : want;
        setItemRating(target, nextR);
        toast(nextR ? `已评 ${nextR} ★：${target.name}` : `已清除评分：${target.name}`, 1400);
        return;
      }
    }

    switch (e.key) {
      case 'Tab':
        if (studioAbCtl && studioAbCtl.isActive()) {
          e.preventDefault();
          studioAbCtl.switchAB();
        }
        break;
      case ' ':
      case 'k':
      case 'K':
        e.preventDefault();
        togglePlay();
        break;
      case 'f':
      case 'F':
        e.preventDefault();
        if (e.shiftKey) clearQuickFadeSide('in', { fallbackAll: true });
        else fadeInToPlayhead();
        break;
      case 'g':
      case 'G':
        e.preventDefault();
        if (e.shiftKey) clearQuickFadeSide('out');
        else fadeOutFromPlayhead();
        break;
      case 'Escape':
        e.preventDefault();
        if (studioAudioOutCtl && studioAudioOutCtl.isPopOpen && studioAudioOutCtl.isPopOpen()) { studioAudioOutCtl.togglePop(false); break; }
        if (dom.fadePop && !dom.fadePop.classList.contains('hidden')) { toggleFadePop(false); break; }
        if (dom.pitchPop && !dom.pitchPop.classList.contains('hidden')) { togglePitchPop(false); break; }
        if (xyPad.menuOpen) { xyCloseMenu(); break; }
        if (xyPad.open) { xyClose(); break; }
        if (ctxEl) { closeContextMenu(); break; }
        if (studioUcsHubCtl && studioUcsHubCtl.isOpen && studioUcsHubCtl.isOpen()) { studioUcsHubCtl.close(); break; }
        if (studioWorkflowCtl && studioWorkflowCtl.isOpen && studioWorkflowCtl.isOpen()) { studioWorkflowCtl.toggleBasket(false); break; }
        if ($('sbSelectMenu') && !$('sbSelectMenu').classList.contains('hidden')) { closeSbSelectMenu(); break; }
        if (($('aiModelMenu') && !$('aiModelMenu').classList.contains('hidden')) || ($('aiEffortMenu') && !$('aiEffortMenu').classList.contains('hidden')) || ($('aiRolesDrawer') && !$('aiRolesDrawer').classList.contains('hidden'))) { closeAiPopMenus(true); break; }
        if (state.ai.open) { closeAiPanel(); break; }
        if (fxOpen) {
          // 3.5.0 原厂插件界面开着时，按 Esc 先仅关闭原厂插件，再按一次 Esc 才关闭整个效果器面板
          if (vst.editorOpen) {
            player.disableVstLive();
            void sb.invoke('vst:close-editor').catch(() => {});
          } else {
            closeFxPanel();
          }
          break;
        }
        if (typeof vst !== 'undefined' && vst && vst.open) { closeVstPanel(); break; }
        if (typeof samplerUi !== 'undefined' && samplerUi && samplerUi.open) { closeSamplerPanel(); break; }
        if (synth.open) { closeSynthPanel(); break; }
        if (state.settingsOpen) { closeSettings(); break; }
        if (state.infoOpen) { closeInfoPanel(); break; }
        if (similarTargetPath) { closeSimilarPanel(); break; }
        if (studioAbCtl && studioAbCtl.isActive()) { studioAbCtl.close(); break; }
        if (state.sideSelection.ids.size) { resetSideSelection(); break; }
        if (state.selection.size > 1) {
          const keep = state.focusPath && state.byPath.has(state.focusPath) ? state.focusPath : null;
          state.selection.clear();
          if (keep) state.selection.add(keep);
          updateSelectionBar();
          scheduleRender();
          break;
        }
        if (wave.selection) { clearTrimSelection(); break; }
        stopPlayback();
        break;
      case 't':
      case 'T':
        e.preventDefault();
        wave.zoomBy(2, wave.hovering ? wave.xToTime(wave.hoverX) : wave.time);
        break;
      case 'r':
      case 'R':
        e.preventDefault();
        wave.zoomBy(0.5, wave.hovering ? wave.xToTime(wave.hoverX) : wave.time);
        break;
      case 'i':
      case 'I':
        e.preventDefault();
        setTrimPoint('in');
        break;
      case 'o':
      case 'O':
        e.preventDefault();
        setTrimPoint('out');
        break;
      case 'ArrowUp':
      case 'ArrowDown': {
        e.preventDefault();
        const delta = e.key === 'ArrowUp' ? -1 : 1;
        // 2.9.0 打开 AI 检索或找相似抽屉时，↑/↓ 直接在结果列表里丝滑上下切换试听
        if (!e.shiftKey && (state.ai.open || similarTargetPath)) {
          const box = state.ai.open ? $('aiResults') : dom.similarBody;
          const sel = state.ai.open ? '.ai-row' : '.sim-row';
          const list = box ? [...box.querySelectorAll(sel)] : [];
          if (list.length) {
            let curIdx = list.findIndex((r) => r.classList.contains('active') || r.dataset.path === state.currentPath);
            if (curIdx < 0) curIdx = delta > 0 ? -1 : list.length;
            const nextIdx = Math.max(0, Math.min(list.length - 1, curIdx + delta));
            const row = list[nextIdx];
            if (row) {
              row.click();
              try { row.scrollIntoView({ block: 'nearest' }); } catch { /* ignore */ }
              break;
            }
          }
        }
        stepSelection(delta, e.shiftKey);
        break;
      }
      case 'Home':
        e.preventDefault();
        jumpSelectionEdge(false);
        break;
      case 'End':
        e.preventDefault();
        jumpSelectionEdge(true);
        break;
      case 'Enter':
        e.preventDefault();
        if (state.focusPath) {
          const it = state.byPath.get(state.focusPath);
          if (it) playItem(it);
        }
        break;
      case 'l':
      case 'L':
        toggleLoop();
        break;
      case 'm':
      case 'M':
        toggleMute();
        break;
      case 's':
      case 'S':
        toggleMono();
        break;
      case 'Delete':
      case 'Backspace':
        e.preventDefault();
        removeSelection();
        break;
      case '/':
        e.preventDefault();
        dom.search.focus();
        dom.search.select();
        break;
      default:
        break;
    }
  });
}

function toggleLoop() {
  state.loop = !state.loop;
  player.setLoop(state.loop);
  updateTransport();
  scheduleSave();
}

function toggleMute() {
  state.muted = !state.muted;
  applyGain();
}

function toggleMono() {
  state.mono = !state.mono;
  player.setMono(state.mono);
  updateTransport();
  scheduleRender();
  scheduleSave();
}

function syncWaveGainChip() {
  if (!dom.chipWaveGain) return;
  const g = wave.autoGain || 1;
  dom.chipWaveGain.classList.toggle('on', state.waveAutoGain);
  const multStr = g >= 1.1 ? ` ×${Number.isInteger(g) ? g : g.toFixed(1)}` : '';
  dom.chipWaveGain.textContent = state.waveAutoGain
    ? tr(`波形 适应${multStr}`)
    : tr('波形 实际');
}

function toggleWaveGain() {
  state.waveAutoGain = !state.waveAutoGain;
  wave.dirty = true;
  wave.drawBody();
  syncWaveGainChip();
  scheduleSave();
  if (wave.peaks && (wave.autoGain || 1) <= 1.05) {
    toast('当前音频峰值已接近 0 dBFS，波形适应与实际幅度一致', 2600);
  }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------
function applySearch(value) {
  state.search = value;
  dom.searchClear.classList.toggle('hidden', !value);
  computeView();
  dom.listBody.scrollTop = 0;
  scheduleRender();
  renderSidebar();
}

// ---------------------------------------------------------------------------
// Waveform interaction
// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// 波形缩放 / 修剪选区
// ---------------------------------------------------------------------------
function syncZoomChip() {
  if (!dom.chipZoom) return;
  const z = wave.zoom;
  let label;
  if (z >= 1.995) label = String(Math.round(z));
  else if (z > 1.001) label = String(Math.round(z * 10) / 10);
  else label = '1';
  const parts = [`×${label}`];
  if (z > 1.001) parts.push(`${fmtTC(wave.viewStart)}–${fmtTC(wave.viewEnd)}`);
  dom.chipZoom.textContent = parts.join('  ');
  dom.chipZoom.classList.toggle('on', z > 1.001);
}

/** 把修剪选区写回当前条目（内存 + 持久化） */
function commitTrimSelection() {
  const it = state.byPath.get(state.currentPath);
  if (!it) return;
  const prevTrim = it.trim ? { start: it.trim.start, end: it.trim.end } : null;
  const sel = wave.selection;
  const nextTrim = (sel && Math.abs(sel.end - sel.start) > 0.0005)
    ? { start: Math.min(sel.start, sel.end), end: Math.max(sel.start, sel.end) }
    : null;
  const changed = (!prevTrim && !!nextTrim) || (!!prevTrim && !nextTrim) ||
    (prevTrim && nextTrim && (Math.abs(prevTrim.start - nextTrim.start) > 0.0005 || Math.abs(prevTrim.end - nextTrim.end) > 0.0005));
  if (nextTrim) it.trim = nextTrim;
  else delete it.trim;

  if (changed && !historyReplaying) {
    const targetPath = it.path;
    const applyTrim = (tr) => {
      const item = state.byPath.get(targetPath);
      if (!item) return;
      if (tr) item.trim = { start: tr.start, end: tr.end };
      else delete item.trim;
      if (state.currentPath === targetPath) {
        wave.selection = tr ? { start: tr.start, end: tr.end } : null;
        wave.markDirty();
        applyClipToPlayer();
        updateWavePanel();
      }
      scheduleSave();
      scheduleRender();
    };
    pushHistory({
      label: nextTrim ? '调整修剪选区' : '清除修剪选区',
      undo: () => applyTrim(prevTrim),
      redo: () => applyTrim(nextTrim)
    });
  }
  scheduleSave();
  // 正在听的这条改了修剪区间，立刻按新区间播（不用等下一次点击）
  applyClipToPlayer();
  // 顺手把"拖出用"的裁剪文件准备好：真正拖的时候就不用等生成，
  // 手感上跟直接拖原文件一样。
  if (it.trim) ensureDragFile(it).catch(() => {});
  scheduleRender();
}

/** 把当前条目的修剪区间同步给播放器。 */
function applyClipToPlayer() {
  const it = state.byPath.get(state.currentPath);
  if (!it) return;
  const clip = trimmableClip(it);
  player.setClip(clip ? clip.start : null, clip ? clip.end : null);
  if (clip && state.playing && playheadOutsideClip()) player.seek(clip.start);
}

function clearTrimSelection(silent) {
  if (!wave.selection) return;
  wave.selection = null;
  wave.markDirty();
  commitTrimSelection();
  if (!silent) updateWavePanel();
}

/** 播放头处打点：kind='in' 设置选区起点，'out' 设置终点 */
function setTrimPoint(kind) {
  const it = state.byPath.get(state.currentPath);
  if (!it || !wave.peaks) return;
  const t = wave.time;
  const cur = wave.selection;
  if (kind === 'in') {
    wave.selection = { start: t, end: cur ? Math.max(cur.end, t + 0.001) : wave.duration };
  } else {
    wave.selection = { start: cur ? Math.min(cur.start, t) : 0, end: t };
  }
  wave.markDirty();
  commitTrimSelection();
  updateWavePanel();
}

function setTrimAll() {
  const it = state.byPath.get(state.currentPath);
  if (!it || !wave.duration) return;
  wave.selection = { start: 0, end: wave.duration };
  wave.markDirty();
  commitTrimSelection();
  updateWavePanel();
}

/** "00m03.250s" —— 与主进程 defaultTrimPath 同格式，Windows 文件名安全。 */
function trimStamp(sec) {
  const t = Math.max(0, Number(sec) || 0);
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${String(m).padStart(2, '0')}m${s.toFixed(3).padStart(6, '0')}s`;
}

function trimSpan() {
  const sel = wave.selection;
  return sel ? Math.abs(sel.end - sel.start) : 0;
}

function syncTrimChip() {
  if (!dom.chipTrim) return;
  const span = trimSpan();
  const on = span > 0.005;
  dom.chipTrim.classList.toggle('hidden', !on);
  if (!on) return;
  dom.chipTrim.textContent = `导出选区 ${span.toFixed(2)}s`;
  const sel = wave.selection;
  dom.chipTrim.title = `把 ${fmtTC(Math.min(sel.start, sel.end))} – ${fmtTC(Math.max(sel.start, sel.end))} ` +
    `导出成 WAV 并加入列表 (Ctrl+E)`;
}

// 2.5.0 / 2.7.0 非破坏性淡入淡出（F 淡入到指针 / G 指针后淡出 / 独立曲线预设与弧度拖拽 / 比例预设与多选批量）
const FADE_PRESETS = [
  { id: 'declick', label: '防爆音', fixedSec: 0.015 },
  { id: 'p5', label: '5%', ratio: 0.05 },
  { id: 'p15', label: '15%', ratio: 0.15 },
  { id: 'p30', label: '30%', ratio: 0.30 }
];
let fadePopTarget = 'in'; // 'in' | 'out' | 'both'

function calcFadePresetSec(preset, span) {
  const s = Math.max(0.01, Number(span) || 1);
  if (preset && preset.fixedSec != null) return Math.max(0.005, Math.min(preset.fixedSec, s * 0.45));
  const r = (preset && preset.ratio) || 0.15;
  return Math.max(0.008, Math.min(s * 0.45, s * r));
}

function fmtFadeShort(s) {
  return s >= 1 ? `${s.toFixed(2)}s` : `${Math.round(s * 1000)}ms`;
}

function activeClipSpan(it) {
  const clip = trimmableClip(it);
  if (clip) return Math.max(0.01, clip.end - clip.start);
  return Math.max(0.01, (it && it.meta && Number(it.meta.duration)) || wave.duration || player.duration || 1);
}

function fadeCurveLabel(curve) {
  if (curve === 'linear') return tr('直线');
  if (curve === 'concave') return tr('下凹');
  if (curve === 'scurve') return tr('S 型');
  if (curve === 'custom') return tr('自定义');
  return tr('上凸');
}

function syncFadePop() {
  if (!dom.fadePop) return;
  dom.fadePop.dataset.target = fadePopTarget;
  const it = state.byPath.get(state.currentPath);
  const span = it ? activeClipSpan(it) : 1;
  const f = it && hasFade(it.fade) ? clampFadeToSpan(it.fade, span) : null;
  if (dom.fadePopVal) {
    dom.fadePopVal.textContent = f
      ? `IN ${fmtFadeShort(f.inSec)} · OUT ${fmtFadeShort(f.outSec)}`
      : tr('未启用');
  }
  if (dom.fadeTargetSeg) {
    for (const b of dom.fadeTargetSeg.querySelectorAll('button[data-fade-target]')) {
      b.classList.toggle('on', b.dataset.fadeTarget === fadePopTarget);
    }
  }
  if (dom.fadeCurveGrid) {
    const activeCurve = !f ? '' : (
      fadePopTarget === 'in' ? f.inCurve
        : fadePopTarget === 'out' ? f.outCurve
          : (f.inCurve === f.outCurve ? f.inCurve : '')
    );
    for (const b of dom.fadeCurveGrid.querySelectorAll('button[data-curve]')) {
      b.classList.toggle('on', !!activeCurve && b.dataset.curve === activeCurve);
    }
  }
  if (dom.fadeRatioRow) {
    for (const p of FADE_PRESETS) {
      const sec = calcFadePresetSec(p, span);
      const em = dom.fadeRatioRow.querySelector(`em[data-est="${p.id}"]`);
      if (em) em.textContent = it ? fmtFadeShort(sec) : '--';
      const btn = dom.fadeRatioRow.querySelector(`button[data-fade-preset="${p.id}"]`);
      if (btn) {
        const match = !!(f && Math.abs(f.inSec - sec) < Math.max(0.005, sec * 0.04) && Math.abs(f.outSec - sec) < Math.max(0.005, sec * 0.04));
        btn.classList.toggle('on', match);
      }
    }
  }
  if (dom.fadeBatchRow && dom.fadeBatchLabel) {
    const selN = state.selection.size;
    dom.fadeBatchRow.classList.toggle('hidden', selN <= 1);
    if (selN > 1) dom.fadeBatchLabel.textContent = tr(`应用到已选 ${selN} 条（拖入 DAW 一并生效）`);
    else if (dom.fadeBatchChk) dom.fadeBatchChk.checked = false;
  }
}

function syncFadeChip() {
  if (!dom.chipFade) return;
  const it = state.byPath.get(state.currentPath);
  const f = it && hasFade(it.fade) ? clampFadeToSpan(it.fade, activeClipSpan(it)) : null;
  const on = !!(f && (f.inSec > 0.0005 || f.outSec > 0.0005));
  dom.chipFade.classList.toggle('on', on);
  if (!on) {
    dom.chipFade.textContent = tr('淡入淡出');
  } else {
    const same = Math.abs(f.inSec - f.outSec) < 0.002;
    dom.chipFade.textContent = same
      ? `${tr('淡入淡出')} ${fmtFadeShort(f.inSec)}`
      : `${fmtFadeShort(f.inSec)} / ${fmtFadeShort(f.outSec)}`;
  }
  syncFadePop();
  if (studioImportMgr && typeof studioImportMgr.refreshToolbox === 'function') studioImportMgr.refreshToolbox();
}

function positionFadePop() {
  if (!dom.fadePop || !dom.chipFade) return;
  const br = dom.chipFade.getBoundingClientRect();
  const popW = dom.fadePop.offsetWidth || 316;
  const popH = dom.fadePop.offsetHeight || 220;
  const left = Math.max(8, Math.min(window.innerWidth - popW - 8, Math.round(br.left + br.width / 2 - popW / 2)));
  const top = Math.max(46, Math.round(br.top - popH - 8));
  dom.fadePop.style.left = left + 'px';
  dom.fadePop.style.top = top + 'px';
  dom.fadePop.style.right = 'auto';
  dom.fadePop.style.bottom = 'auto';
}

function toggleFadePop(force) {
  if (!dom.fadePop) return;
  const open = typeof force === 'boolean' ? force : dom.fadePop.classList.contains('hidden');
  if (open && typeof togglePitchPop === 'function') togglePitchPop(false);
  if (open && studioAudioOutCtl && studioAudioOutCtl.isPopOpen()) studioAudioOutCtl.togglePop(false);
  dom.fadePop.classList.toggle('hidden', !open);
  syncTransportPopBodyClass();
  if (open) {
    syncFadePop();
    positionFadePop();
  }
}

function setCurrentFade(nextFade, { undo = true, announce = true, prebake = true, label = '淡入淡出' } = {}) {
  const it = state.byPath.get(state.currentPath);
  if (!it) { if (announce) toast('先选一条音频'); return false; }
  const prev = it.fade ? { ...it.fade } : null;
  const norm = normalizeFade(nextFade);
  const apply = (val) => {
    it.fade = val ? { ...val } : null;
    if (state.currentPath === it.path) {
      player.setFade(it.fade);
      wave.fade = it.fade;
      wave.markDirty();
      syncFadeChip();
    }
    scheduleSave();
    if (prebake && hasFade(it.fade)) scheduleDragPrebake(it);
  };
  apply(norm);
  if (undo) {
    pushHistory({
      kind: 'fade',
      label,
      undo: () => apply(prev),
      redo: () => apply(norm)
    });
  }
  if (announce) {
    if (!norm) toast('已清除淡入淡出');
    else toast(`淡入 ${fmtFadeShort(norm.inSec)} / 淡出 ${fmtFadeShort(norm.outSec)}（F 淡入到指针 · G 指针后淡出）`);
  }
  return true;
}

function applyFadeBatch(items, buildNextFade, { label = '批量淡入淡出', announceMsg = '' } = {}) {
  const targets = items.filter(Boolean);
  if (!targets.length) return false;
  const snapshots = targets.map((it) => ({
    it,
    prev: it.fade ? { ...it.fade } : null,
    next: normalizeFade(buildNextFade(it))
  }));
  const run = (useNext) => {
    let prebaked = 0;
    for (const s of snapshots) {
      const val = useNext ? s.next : s.prev;
      s.it.fade = val ? { ...val } : null;
      if (state.currentPath === s.it.path) {
        player.setFade(s.it.fade);
        wave.fade = s.it.fade;
        wave.markDirty();
        syncFadeChip();
      }
      if (hasFade(s.it.fade) && prebaked < 12) {
        scheduleDragPrebake(s.it, 300 + prebaked * 180);
        prebaked++;
      }
    }
    scheduleSave();
  };
  run(true);
  pushHistory({ kind: 'fade', label, undo: () => run(false), redo: () => run(true) });
  if (announceMsg) toast(announceMsg);
  return true;
}

function fadeInToPlayhead() {
  const it = state.byPath.get(state.currentPath);
  if (!it) { toast('先选一条音频'); return false; }
  const win = wave.activeFadeWindow();
  if (!win) { toast('请等待波形加载完成'); return false; }
  const span = Math.max(0.01, win.end - win.start);
  const t = Number.isFinite(wave.time) ? wave.time : (player.currentTime || 0);
  if (t <= win.start + 0.005 || t >= win.end - 0.001) {
    toast('请先点击波形定位播放指针，再按 F 设为淡入终点');
    return false;
  }
  const cur = clampFadeToSpan(it.fade, span);
  const inSec = Math.max(0.005, Math.min(span, t - win.start));
  const outSec = Math.min(cur.outSec, Math.max(0, span - inSec));
  return setCurrentFade({ ...cur, inSec, outSec }, {
    label: `淡入到指针 (${fmtFadeShort(inSec)})`,
    announce: true
  });
}

function fadeOutFromPlayhead() {
  const it = state.byPath.get(state.currentPath);
  if (!it) { toast('先选一条音频'); return false; }
  const win = wave.activeFadeWindow();
  if (!win) { toast('请等待波形加载完成'); return false; }
  const span = Math.max(0.01, win.end - win.start);
  const t = Number.isFinite(wave.time) ? wave.time : (player.currentTime || 0);
  if (t >= win.end - 0.005 || t <= win.start + 0.001) {
    toast('请先点击波形定位播放指针，再按 G 设为淡出起点');
    return false;
  }
  const cur = clampFadeToSpan(it.fade, span);
  const outSec = Math.max(0.005, Math.min(span, win.end - t));
  const inSec = Math.min(cur.inSec, Math.max(0, span - outSec));
  return setCurrentFade({ ...cur, inSec, outSec }, {
    label: `指针后淡出 (${fmtFadeShort(outSec)})`,
    announce: true
  });
}

function setFadeCurveSide(side, curve, { announce = true, batch = false } = {}) {
  const shape = fadeCurveDefaultShape(curve);
  const build = (it) => {
    const span = activeClipSpan(it);
    const cur = clampFadeToSpan(it.fade, span);
    const seed = calcFadePresetSec(FADE_PRESETS[2], span);
    const next = { ...cur };
    if (side === 'in' || side === 'both') {
      next.inCurve = curve;
      next.inShape = shape;
      if (next.inSec <= 0.0005) next.inSec = Math.min(seed, Math.max(0.005, span - next.outSec));
    }
    if (side === 'out' || side === 'both') {
      next.outCurve = curve;
      next.outShape = shape;
      if (next.outSec <= 0.0005) next.outSec = Math.min(seed, Math.max(0.005, span - next.inSec));
    }
    return next;
  };
  if (batch && state.selection.size > 1) {
    const items = [...state.selection].map((p) => state.byPath.get(p)).filter(Boolean);
    return applyFadeBatch(items, build, {
      label: `批量曲线 (${fadeCurveLabel(curve)})`,
      announceMsg: announce ? `已为 ${items.length} 条音频设置曲线：${fadeCurveLabel(curve)}` : ''
    });
  }
  const it = state.byPath.get(state.currentPath);
  if (!it) { if (announce) toast('先选一条音频'); return false; }
  const ok = setCurrentFade(build(it), { announce: false, label: `淡入淡出曲线 (${fadeCurveLabel(curve)})` });
  if (ok && announce) {
    const who = side === 'in' ? '淡入' : (side === 'out' ? '淡出' : '淡入淡出');
    toast(`${who}曲线：${fadeCurveLabel(curve)}`);
  }
  return ok;
}

function applyFadePreset(presetId, { batch = false } = {}) {
  const preset = FADE_PRESETS.find((p) => p.id === presetId) || FADE_PRESETS[0];
  const build = (it) => {
    const span = activeClipSpan(it);
    const cur = clampFadeToSpan(it.fade, span);
    const v = calcFadePresetSec(preset, span);
    return { ...cur, inSec: v, outSec: v };
  };
  if (batch && state.selection.size > 1) {
    const items = [...state.selection].map((p) => state.byPath.get(p)).filter(Boolean);
    return applyFadeBatch(items, build, {
      label: `批量淡入淡出 (${preset.label})`,
      announceMsg: `已为 ${items.length} 条音频应用淡入淡出 (${preset.label})，多选拖入 DAW 将一并烘焙`
    });
  }
  const it = state.byPath.get(state.currentPath);
  if (!it) { toast('先选一条音频'); return null; }
  const next = build(it);
  setCurrentFade(next, { label: `淡入淡出 (${preset.label})` });
  return next;
}

function cycleQuickFade() {
  const it = state.byPath.get(state.currentPath);
  if (!it) { toast('先选一条音频'); return null; }
  const span = activeClipSpan(it);
  const cur = it.fade;
  let idx = -1;
  if (hasFade(cur) && Math.abs(cur.inSec - cur.outSec) < 0.004) {
    idx = FADE_PRESETS.findIndex((p) => {
      const v = calcFadePresetSec(p, span);
      return Math.abs(v - cur.inSec) < Math.max(0.005, v * 0.05);
    });
  }
  const next = idx < 0 ? FADE_PRESETS[0] : (idx + 1 < FADE_PRESETS.length ? FADE_PRESETS[idx + 1] : null);
  if (!next) { setCurrentFade(null, { label: '清除淡入淡出' }); return null; }
  return applyFadePreset(next.id);
}

function clearQuickFadeSide(side, { fallbackAll = false } = {}) {
  const it = state.byPath.get(state.currentPath);
  if (!it || !hasFade(it.fade)) return false;
  const cur = clampFadeToSpan(it.fade, activeClipSpan(it));
  if (side === 'in') {
    if (cur.inSec > 0.0005) return setCurrentFade({ ...cur, inSec: 0 }, { label: '清除淡入' });
    if (fallbackAll) return clearQuickFade();
    return false;
  }
  if (cur.outSec > 0.0005) return setCurrentFade({ ...cur, outSec: 0 }, { label: '清除淡出' });
  return false;
}

function clearQuickFade({ batch = false } = {}) {
  if (batch && state.selection.size > 1) {
    const items = [...state.selection].map((p) => state.byPath.get(p)).filter((x) => x && hasFade(x.fade));
    if (!items.length) return false;
    return applyFadeBatch(items, () => null, {
      label: '批量清除淡入淡出',
      announceMsg: `已清除 ${items.length} 条音频的淡入淡出`
    });
  }
  const it = state.byPath.get(state.currentPath);
  if (!it || !hasFade(it.fade)) return false;
  return setCurrentFade(null, { label: '清除淡入淡出' });
}

/**
 * 便携修改：把当前选区复制成一个新的 WAV 文件（默认落在源文件旁边），
 * 并加进列表。原文件一个字节都不动，所以"去掉前一段、只把后半段拖进 DAW"
 * 这个流程永远可逆。
 */
async function exportTrimSelection() {
  const it = state.byPath.get(state.currentPath);
  if (!it) { toast('先选一条音频'); return; }
  const sel = wave.selection || it.trim;
  if (!sel || Math.abs(sel.end - sel.start) < 0.005) {
    toast('先在波形上 Shift+拖拽（或按 I / O 打点）选出要保留的一段');
    return;
  }
  const start = Math.max(0, Math.min(sel.start, sel.end));
  const end = Math.max(sel.start, sel.end);
  // AIFF 走的是缓存里的 wav，但输出位置必须按用户原始文件算。
  const src = it.playPath || it.path;
  const base = baseName(it.path).replace(/\.[^.]+$/, '');
  const outPath = `${dirName(it.path)}\\${base}_trim_${trimStamp(start)}-${trimStamp(end)}.wav`;

  dom.chipTrim.disabled = true;
  let res;
  try {
    const pitchSt = clampPitchSt(it.pitchSt);
    if (hasFade(it.fade) || hasPitch(pitchSt)) {
      const f = hasFade(it.fade) ? normalizeFade(it.fade) : null;
      const rawBuf = await (await fetch(audioUrl(src))).arrayBuffer();
      const rate = peekWavRate(rawBuf);
      const decodeCtx = rate ? new OfflineAudioContext(2, 1, rate) : player.ctx;
      const decoded = await decodeCtx.decodeAudioData(rawBuf.slice(0));
      let outBuf = sliceAudioBuffer(decoded, start, end);
      if (f) outBuf = applyFadeToBuffer(outBuf, f);
      if (hasPitch(pitchSt)) outBuf = await renderVarispeedBuffer(outBuf, pitchSt);
      const wav = encodeWav24(outBuf);
      const tag = (hasPitch(pitchSt) ? `_p${pitchSt > 0 ? '+' : ''}${pitchSt}st` : '') + (f ? '_fade' : '');
      const saved = await sb.invoke('audio:save-wav', {
        buffer: wav,
        dir: dirName(it.path),
        name: `${base}_trim${tag}_${trimStamp(start)}-${trimStamp(end)}.wav`
      });
      res = saved && saved.ok
        ? { ok: true, path: saved.path, name: baseName(saved.path), bytes: (saved.size || wav.length) - 44 }
        : (saved && saved.canceled ? { ok: false, canceled: true } : { ok: false, reason: (saved && saved.error) || 'save-failed' });
    } else {
      res = await sb.invoke('audio:trim', { path: src, start, end, outPath });
    }
  } finally {
    dom.chipTrim.disabled = false;
  }
  if (res && res.canceled) return;
  if (!res || !res.ok) {
    const why = !res ? '无响应'
      : res.reason === 'not-pcm' ? '该格式不支持裁剪导出（支持 WAV / BWF / RF64 / W64 / AIFF）'
      : res.reason === 'bad-range' ? '选区无效'
      : res.reason === 'same-file' ? '输出路径和源文件相同'
      : `${res.reason}`;
    toast(`导出失败：${why}`);
    return;
  }

  ensureProcessedCategory();
  addFiles([{ path: res.path, name: res.name, size: res.bytes + 44, mtimeMs: Date.now() }],
           { analyzeFirst: true, silent: true, categoryId: PROCESSED_ID });
  const created = state.byPath.get(res.path);
  if (created) {
    selectItem(created, { play: false });
    const idx = state.view.indexOf(created);
    if (idx >= 0) scrollToRow(idx);
  }
  toast(`已导出 ${fmtTC(start)}–${fmtTC(end)} → ${res.name}（已加入列表）`, {
    ms: 9000,
    action: {
      label: '撤销',
      run: () => {
        if (!created) return;
        const cur = state.byPath.get(res.path);
        if (!cur) return;
        state.selection = new Set([cur.path]);
        removeSelection();
        toast('已从列表移除（导出的 WAV 文件保留在磁盘上）');
      }
    }
  });
}


// ---------------------------------------------------------------------------
// XY Control（2.1.0 正交配置驱动版：预设定义与声学映射位于 ./xy-config.js）
// ---------------------------------------------------------------------------
const xyPad = {
  open: false,
  preset: 'reverb',
  tab: 'fx',
  mode: 'lp',        // filter 预设里 X 轴驱动哪个滤波器：'lp' 低通 / 'hp' 高通
  size: 246,
  resized: false,
  customPos: null,
  moveDrag: null,
  snap: null,
  pos: {
    fx: { x: 1, y: 0 },
    pan: { x: 0.5, y: (0 - XY_MIN_DB) / (XY_MAX_DB - XY_MIN_DB) }
  },
  drag: null,
  dragStart: null,
  dragMoved: false,
  dragBefore: null,
  snapshot: null,      // 进入当前预设前的状态：本项「重置」回到这里
  lastRest: null,      // 上一次松手/应用预设前的状态：撤回用
  activated: false,
  userPresetId: '',
  menuOpen: false,
  raf: 0,
  pending: null,
  grip: null,
  dotRetry: 0,
  dotTries: 0
};

const XY_PRESETS = createXyPresets(() => xyPad.mode);

function xyPresetDef() {
  return XY_PRESETS[xyPad.preset] || XY_PRESETS.filter;
}

// ---------------------------------------------------------------------------
// XY 自己的整组预设：把当前映射、位置和效果参数一起存下来。
// 和效果链预设（FX_PRESETS）不同，这里保存的是「XY 的一个落点」。
// ---------------------------------------------------------------------------
const XY_USER_STORE = 'sbXyUserPresets';

function xyLoadUserPresets() {
  try {
    const raw = JSON.parse(localStorage.getItem(XY_USER_STORE) || '[]');
    const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
    return items
      .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string'
        && XY_PRESETS[p.base] && p.pos && p.fx)
      .map((p) => ({
        id: p.id,
        name: String(p.name).slice(0, 24),
        base: p.base,
        pos: { x: xyClamp01(p.pos.x), y: xyClamp01(p.pos.y) },
        fx: clampFx(p.fx),
        gainDb: Number.isFinite(p.gainDb) ? p.gainDb : 0,
        pan: Number.isFinite(p.pan) ? p.pan : 0
      }));
  } catch {
    return [];
  }
}

let xyUserPresets = xyLoadUserPresets();

function xyUserPresetById(id) {
  return xyUserPresets.find((p) => p.id === id) || null;
}

function xySaveUserPresets() {
  try {
    localStorage.setItem(XY_USER_STORE, JSON.stringify({ version: 1, items: xyUserPresets }));
  } catch { /* localStorage 不可写时只在本次会话里生效 */ }
}

function xyRenderUserPresets() {
  const box = dom.xyUserPresets;
  if (!box) return;
  box.textContent = '';
  if (!xyUserPresets.length) {
    const empty = document.createElement('div');
    empty.className = 'xy-user-empty';
    empty.textContent = '还没有保存的预设';
    box.appendChild(empty);
    return;
  }
  for (const p of xyUserPresets) {
    const row = document.createElement('div');
    row.className = 'xy-user-row';
    const use = document.createElement('button');
    use.type = 'button';
    use.className = 'xy-menu-item';
    use.dataset.xyUser = p.id;
    use.textContent = p.name;
    use.title = `应用「${p.name}」`;
    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'xy-user-del';
    del.dataset.xyUserDel = p.id;
    del.textContent = '×';
    del.title = `删除「${p.name}」`;
    row.append(use, del);
    box.appendChild(row);
  }
}

const xyUndoState = () => !!(xyPad && xyPad.lastRest);

// 素材是否已经被 XY Control 动过。挂在条目上，和 it.fx 一起落盘；
// 这样面板关掉后按钮还能一直亮着，换素材/重启也不会丢。
function xyItemUsed(it = fxItem()) {
  return !!(it && it.xyUsed);
}

function xySyncChip() {
  if (!dom.chipXyPad) return;
  const used = xyItemUsed();
  dom.chipXyPad.classList.toggle('on', !!xyPad.open || used);
  dom.chipXyPad.title = used
    ? 'XY Control：此素材已调整（全部重置或关闭效果器后熄灭）'
    : 'XY Control：按住拖动，实时调滤波、混响、延时、声像与音量';
}

function xyMarkUsed(used = true) {
  const it = fxItem();
  if (!it) return;
  if (used) {
    if (it.xyUsed) { xySyncChip(); return; }
    it.xyUsed = true;
  } else {
    if (!it.xyUsed) { xySyncChip(); return; }
    delete it.xyUsed;
  }
  xySyncChip();
  scheduleSave();
}

function xySyncUndo() {
  if (dom.xyUndo) dom.xyUndo.disabled = !(xyUndoState() || (undoStack.length && undoStack[undoStack.length - 1].kind === 'audio-fx'));
}

function xySnapshotState() {
  const def = xyPresetDef();
  return {
    path: state.currentPath || null,
    preset: xyPad.preset,
    tab: def.tab,
    pos: { ...(xyPad.pos[def.tab] || { x: 0.5, y: 0.5 }) },
    fx: { ...state.fx },
    gainDb: state.gainDb,
    pan: state.pan,
    xyUsed: xyItemUsed()
  };
}

/** 把面板状态完整恢复成快照。用于「撤回」和「我的预设」。 */
function xyRestoreSnapshot(snap) {
  if (!snap) return false;
  const def = XY_PRESETS[snap.preset];
  if (def) {
    xyPad.preset = snap.preset;
    xyPad.tab = def.tab;
    try { localStorage.setItem('sbXyPreset', snap.preset); } catch { /* ignore */ }
  }
  state.fx = clampFx({ ...snap.fx });
  state.pan = Number.isFinite(snap.pan) ? snap.pan : state.pan;
  player.setFx(!!state.fx.enabled, state.fx);
  if (player.fx && player.fx.flushImpulse) player.fx.flushImpulse();
  player.setPan(state.pan);
  setGainDb(Number.isFinite(snap.gainDb) ? snap.gainDb : 0, false);
  const it = fxItem();
  if (it) it.xyUsed = !!snap.xyUsed;
  if (storeFxToItem()) scheduleSave();
  xySyncChip();
  xyPad.pos[xyPad.tab] = { ...snap.pos };
  xySyncPresetUI();
  const p = xyPad.pos[xyPad.tab] || { x: 0.5, y: 0.5 };
  xyPlaceDot(p.x, p.y, true);
  xyRefreshReadout();
  syncFxUI();
  return true;
}

/** 把当前预设「自己负责的效果」关掉/归零，不碰别的效果。 */
function xyPresetOff() {
  const p = xyPad.preset;
  if (p === 'pan') {
    state.pan = 0;
    player.setPan(0);
    setGainDb(0, false);
    scheduleSave();
    xySyncFromState();
    return;
  }
  const patch = {};
  if (p === 'texture') patch.driveOn = false;
  else if (p === 'comp') patch.compOn = false;
  else if (p === 'delay') patch.delayOn = false;
  else if (p === 'reverb' || p.startsWith('scene-')) patch.revOn = false;
  else if (p === 'filter') { patch.hp = 20; patch.lp = 18000; }
  else if (p === 'eq') patch.bellGain = 0;
  else if (p === 'distance') { patch.lp = 18000; patch.revOn = false; }
  fxApply(patch);
  if (p === 'distance') setGainDb(0, false);
  xyRefreshReadout();
}

/** 只重置当前预设：回到进入这个预设前的值；没有基准时才单独关掉它负责的效果。 */
function xyResetPreset() {
  const beforeReset = xySnapshotState();
  const snap = xyPad.snapshot;
  if (snap) {
    const prevDef = xyPresetDef();
    const isScene = !!prevDef.scene;
    const keep = xyPad.preset;
    xyRestoreSnapshot(snap);
    // 控制模式只重置参数，仍留在当前映射；场景本身就是一组参数，重置后退回混响控制
    if (!isScene) {
      xyPad.preset = keep;
      xyPad.tab = xyPresetDef().tab;
      xyPad.pos[xyPad.tab] = xyPresetDef().pos(state);
      try { localStorage.setItem('sbXyPreset', keep); } catch { /* ignore */ }
    } else {
      xyPad.preset = 'reverb';
      xyPad.tab = 'fx';
      xyPad.pos.fx = XY_PRESETS.reverb.pos(state);
      try { localStorage.setItem('sbXyPreset', 'reverb'); } catch { /* ignore */ }
    }
    xyPad.snapshot = null;
    xyPad.lastRest = null;
    xyPad.activated = false;
    xyPad.userPresetId = '';
    xySyncPresetUI();
    xySyncFromState();
    xySyncUndo();
    syncFxUI();
    recordAudioFxHistory(isScene ? '重置 XY 场景' : '重置 XY 本项', beforeReset, xySnapshotState());
    toast(isScene ? '已重置场景（Ctrl+Z 可撤回）' : '已重置本项（Ctrl+Z 可撤回）');
    return;
  }
  const keep = xyPad.preset;
  xyPad.preset = keep;
  xyPad.tab = xyPresetDef().tab;
  xyPad.lastRest = null;
  xyPad.activated = false;
  xyPad.userPresetId = '';
  xyPresetOff();
  xyPad.pos[xyPad.tab] = xyPresetDef().pos(state);
  xySyncPresetUI();
  xySyncFromState();
  xySyncUndo();
  syncFxUI();
  recordAudioFxHistory('重置 XY 本项', beforeReset, xySnapshotState());
  toast('已重置本项（效果已关闭，Ctrl+Z 可撤回）');
}

/** 撤回上一次拖动：与全局 Ctrl+Z 联动，支持连续多步撤回。 */
function xyUndo() {
  if (undoStack.length && undoStack[undoStack.length - 1].kind === 'audio-fx') {
    undoLastAction();
    xyPad.activated = false;
    xyPad.userPresetId = '';
    xySyncPresetUI();
    xySyncUndo();
    return;
  }
  if (!xyPad.lastRest) {
    toast('没有可撤回的操作');
    return;
  }
  const snap = xyPad.lastRest;
  xyPad.lastRest = null;
  xyRestoreSnapshot(snap);
  xyPad.activated = false;
  xyPad.userPresetId = '';
  xySyncPresetUI();
  xySyncUndo();
  toast('已撤回上一次拖动');
}

function xyOpenMenu() {
  if (!dom.xyMenu || !dom.xyPresetBtn) return;
  xyPad.menuOpen = true;
  // 菜单挂到 body：波形区有 overflow 裁剪，留在面板里会被截断
  if (dom.xyMenu.parentElement !== document.body) document.body.appendChild(dom.xyMenu);
  dom.xyMenu.classList.remove('hidden');
  xyRenderUserPresets();
  const r = dom.xyPresetBtn.getBoundingClientRect();
  const mw = dom.xyMenu.offsetWidth || 204;
  const mh = dom.xyMenu.offsetHeight || 0;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - mw - 8));
  let top = r.bottom + 8;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 8);
  dom.xyMenu.style.left = left + 'px';
  dom.xyMenu.style.top = top + 'px';
  const subW = 156;
  const flipSubLeft = (left + mw + subW > window.innerWidth - 8) && (left - subW >= 8);
  const flipSubUp = (top + mh > window.innerHeight - 64);
  dom.xyMenu.classList.toggle('flip-sub-left', flipSubLeft);
  dom.xyMenu.classList.toggle('flip-sub-up', flipSubUp);
  if (dom.xySceneBtn) {
    const arrow = dom.xySceneBtn.querySelector('.xy-sub-arrow, span:last-child');
    if (arrow && (arrow.textContent === '▸' || arrow.textContent === '◂')) {
      arrow.textContent = flipSubLeft ? '◂' : '▸';
    }
  }
  applyDomI18n(dom.xyMenu);
  dom.xyPresetBtn.setAttribute('aria-expanded', 'true');
}

function xyCloseMenu() {
  if (!dom.xyMenu) return;
  xyPad.menuOpen = false;
  dom.xyMenu.classList.add('hidden');
  if (dom.xySceneParent) dom.xySceneParent.classList.remove('open');
  if (dom.xySceneBtn) dom.xySceneBtn.setAttribute('aria-expanded', 'false');
  if (dom.xyPresetBtn) dom.xyPresetBtn.setAttribute('aria-expanded', 'false');
}

function xyToggleMenu() {
  if (xyPad.menuOpen) xyCloseMenu();
  else xyOpenMenu();
}

function xyApplyUserPreset(id) {
  const preset = xyUserPresetById(id);
  if (!preset) return;
  const before = xySnapshotState();
  xyRestoreSnapshot({
    preset: preset.base,
    pos: preset.pos,
    fx: preset.fx,
    gainDb: preset.gainDb,
    pan: preset.pan
  });
  xyPad.snapshot = before;
  xyPad.lastRest = before;
  xyPad.activated = true;
  xyPad.userPresetId = preset.id;
  xyMarkUsed(true);
  try { localStorage.setItem('sbXyPreset', preset.base); } catch { /* ignore */ }
  xySyncPresetUI();
  xySyncUndo();
  xyCloseMenu();
  recordAudioFxHistory(`应用 XY 预设「${preset.name}」`, before, xySnapshotState());
  toast(`已应用预设：${preset.name}`);
}

function xySaveUserPreset() {
  const name = dom.xySaveName ? dom.xySaveName.value.trim().slice(0, 24) : '';
  if (!name) {
    toast('先给预设起个名字，再点保存');
    if (dom.xySaveName) dom.xySaveName.focus();
    return;
  }
  const snap = xySnapshotState();
  const existing = xyUserPresets.find((p) => p.name === name);
  const id = existing ? existing.id : `xyu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const item = {
    id,
    name,
    base: xyPad.preset,
    pos: snap.pos,
    fx: snap.fx,
    gainDb: snap.gainDb,
    pan: snap.pan
  };
  if (existing) Object.assign(existing, item);
  else xyUserPresets.push(item);
  xySaveUserPresets();
  xyPad.userPresetId = id;
  xySyncPresetUI();
  xyRenderUserPresets();
  if (dom.xySaveName) dom.xySaveName.value = '';
  toast(existing ? `已更新预设：${name}` : `已保存预设：${name}`);
}

function xyDeleteUserPreset(id) {
  const preset = xyUserPresetById(id);
  if (!preset) return;
  xyUserPresets = xyUserPresets.filter((p) => p.id !== id);
  xySaveUserPresets();
  if (xyPad.userPresetId === id) xyPad.userPresetId = '';
  xySyncPresetUI();
  xyRenderUserPresets();
  toast(`已删除预设：${preset.name}`);
}


// 上次用的预设：重开软件时接着用，不用每次从「混响」找回来
try {
  const savedPreset = localStorage.getItem('sbXyPreset');
  if (savedPreset && XY_PRESETS[savedPreset]) xyPad.preset = savedPreset;
} catch { /* ignore */ }

function xySetReadout(xText, yText) {
  const tx = tr(xText);
  const ty = tr(yText);
  if (dom.xyReadX) dom.xyReadX.textContent = tx;
  if (dom.xyReadY) dom.xyReadY.textContent = ty;
  if (dom.xyReadout) dom.xyReadout.setAttribute('aria-label', tx + ', ' + ty);
}

function xyRefreshReadout() {
  const def = xyPresetDef();
  const p = xyPad.pos[def.tab] || { x: 0.5, y: 0.5 };
  const [xText, yText] = def.readout(p.x, p.y);
  xySetReadout(xText, yText);
  xySyncWarn();
}

/** 兼容旧代码 / 调试接口：把当前两行读数拼成一行。 */
function xyReadoutText() {
  const def = xyPresetDef();
  const p = xyPad.pos[def.tab] || { x: 0.5, y: 0.5 };
  return def.readout(p.x, p.y).join(' · ');
}

function xySyncCorners() {
  if (!dom.xyCornerTl) return;
  const def = xyPresetDef();
  const [tl, trC, bl, br] = def.corners();
  dom.xyCornerTl.textContent = tr(tl);
  dom.xyCornerTr.textContent = tr(trC);
  dom.xyCornerBl.textContent = tr(bl);
  dom.xyCornerBr.textContent = tr(br);
  if (typeof def.axes === 'function') {
    const ax = def.axes();
    if (dom.xyAxisTop) dom.xyAxisTop.textContent = `↑ Y ${tr(ax.yMax)}`;
    if (dom.xyAxisBottom) dom.xyAxisBottom.textContent = `↓ Y ${tr(ax.yMin)}`;
    if (dom.xyAxisLeft) dom.xyAxisLeft.textContent = `← X ${tr(ax.xMin)}`;
    if (dom.xyAxisRight) dom.xyAxisRight.textContent = `X ${tr(ax.xMax)} →`;
  }
}

/** 频率预设的边界提醒：高通已经顶到低通上面时，通带会窄到几乎没声。 */
function xySyncWarn() {
  if (!dom.xyWarn) return;
  const show = xyPad.preset === 'filter' && state.fx.hp >= state.fx.lp;
  dom.xyWarn.classList.toggle('hidden', !show);
  if (show) {
    dom.xyWarn.textContent = '通带很窄 · 高通 ≥ 低通';
  }
}

/** 同步「低通 / 高通」小切换的高亮与 aria 状态。 */
function xySyncMode() {
  if (!dom.xyModeLp || !dom.xyModeHp) return;
  const hp = xyPad.mode === 'hp';
  dom.xyModeLp.classList.toggle('on', !hp);
  dom.xyModeHp.classList.toggle('on', hp);
  dom.xyModeLp.setAttribute('aria-pressed', hp ? 'false' : 'true');
  dom.xyModeHp.setAttribute('aria-pressed', hp ? 'true' : 'false');
}

function xySyncPresetUI() {
  const def = xyPresetDef();
  const user = xyPad.userPresetId ? xyUserPresetById(xyPad.userPresetId) : null;
  const lblFull = tr(def.label);
  const short = lblFull.split(/[（(/]/)[0].trim();
  if (dom.xyPresetLabel) dom.xyPresetLabel.textContent = user ? user.name : (xyPad.size <= 200 ? short : lblFull);
  if (dom.xyPresetBtn) {
    dom.xyPresetBtn.setAttribute('aria-expanded', xyPad.menuOpen ? 'true' : 'false');
    dom.xyPresetBtn.title = user ? tr(`当前：${user.name}`) : tr(`选择 X / Y 分别控制什么（当前：${lblFull}）`);
  }
  // 低通/高通只对 filter 预设有意义，别的预设藏起来
  if (dom.xyMode) dom.xyMode.classList.toggle('hidden', !def.showMode);
  // 菜单里的当前项高亮；用户预设按 id 高亮
  if (dom.xyMenu) {
    for (const item of dom.xyMenu.querySelectorAll('[data-xy-preset]')) {
      const on = !user && item.dataset.xyPreset === xyPad.preset;
      item.classList.toggle('on', on);
      item.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    for (const item of dom.xyMenu.querySelectorAll('[data-xy-user]')) {
      const on = !!(user && item.dataset.xyUser === user.id);
      item.classList.toggle('on', on);
      item.setAttribute('aria-selected', on ? 'true' : 'false');
    }
    if (dom.xySceneBtn) {
      const on = !user && xyPad.preset.startsWith('scene-');
      dom.xySceneBtn.classList.toggle('on', on);
      dom.xySceneBtn.setAttribute('aria-expanded', dom.xySceneParent?.classList.contains('open') ? 'true' : 'false');
    }
  }
  xyRenderUserPresets();
  xySyncMode();
  xySyncCorners();
  xySyncWarn();
  xySyncUndo();
  // 显示/隐藏模式行会改变面板高度：重新量一遍，避免面板底部顶出波形区
  if (xyPad.open) xyLayout();
}

function xyPlaceDot(x, y, show) {
  if (!dom.xyDot) return;
  const gw = dom.xyGrid ? dom.xyGrid.clientWidth : 0;
  const gh = dom.xyGrid ? dom.xyGrid.clientHeight : 0;
  if (!gw || !gh) {
    // 面板刚显示时 grid 可能还没量出尺寸：先让 CSS 的居中兜底生效，下一帧再放
    if (xyPad.open && !xyPad.dotRetry && xyPad.dotTries < 5) {
      xyPad.dotTries++;
      xyPad.dotRetry = requestAnimationFrame(() => {
        xyPad.dotRetry = 0;
        if (!xyPad.open) return;
        const p = xyPad.pos[xyPad.tab] || { x: 0.5, y: 0.5 };
        xyPlaceDot(p.x, p.y, true);
      });
    }
    return;
  }
  // 极值时给光点留半个直径，否则会被 grid 的 overflow 裁掉一半
  const cx = xyClamp01(x);
  const cy = xyClamp01(y);
  const half = (dom.xyDot.offsetWidth || 12) / 2;
  // 四周留出标签安全内边距，避免极值时（如 0% / 100%）光点光晕压住角落或轴标文字
  const ix = Math.min(0.28, Math.max(half + 4, 18) / gw);
  const iy = Math.min(0.28, Math.max(half + 4, 20) / gh);
  const leftPct = ((ix + cx * (1 - 2 * ix)) * 100) + '%';
  const topPct = ((iy + (1 - cy) * (1 - 2 * iy)) * 100) + '%';
  dom.xyDot.style.left = leftPct;
  dom.xyDot.style.top = topPct;
  if (dom.xyCrossX) dom.xyCrossX.style.left = leftPct;
  if (dom.xyCrossY) dom.xyCrossY.style.top = topPct;
  dom.xyDot.classList.toggle('on', show !== false);
  if (dom.xyCrossX) dom.xyCrossX.classList.toggle('on', show !== false);
  if (dom.xyCrossY) dom.xyCrossY.classList.toggle('on', show !== false);
}

/**
 * 把光点与读数同步到当前 state（切素材、点重置、在抽屉里改参数时调用）。
 * 同时把两个页签的坐标都算好，切预设时直接落位。
 */
function xySyncFromState() {
  if (!xyPad.open || !dom.xyPad) return;
  xyPad.pos.pan = XY_PRESETS.pan.pos(state);
  const def = xyPresetDef();
  xyPad.pos.fx = def.tab === 'fx' ? def.pos(state) : XY_PRESETS.filter.pos(state);
  const p = xyPad.pos[xyPad.tab] || xyPad.pos.fx;
  xyPlaceDot(p.x, p.y, true);
  if (!xyResetTimer) xyRefreshReadout();
  if (xyMultiCtl) xyMultiCtl.syncAll();
}

function xyApplyFx(forceOn) {
  if (xyPad.tab !== 'fx') return;
  const def = xyPresetDef();
  const p = xyPad.pos.fx;
  const patch = def.apply(p.x, p.y, state);
  // 距离预设会同时改音量；音量不属于 FX 参数，单独走 setGainDb
  const wantGain = patch && Object.prototype.hasOwnProperty.call(patch, 'gainDb') ? patch.gainDb : null;
  if (patch && Object.prototype.hasOwnProperty.call(patch, 'gainDb')) delete patch.gainDb;
  state.fx = clampFx({
    ...state.fx,
    ...patch,
    enabled: forceOn ? true : !!state.fx.enabled
  });
  if (Number.isFinite(wantGain)) setGainDb(wantGain, false);
  player.setFx(!!state.fx.enabled, state.fx);
  if (storeFxToItem()) scheduleSave();
  syncFxUI();
}

function xyApplyPan() {
  const p = xyPad.pos.pan;
  const pan = xyPanOf(p.x);
  state.pan = pan;
  player.setPan(pan);
  setGainDb(Math.round(xyDbOf(p.y) * 10) / 10, false);
  scheduleSave();
}

function xyApplyCurrent(forceFxOn) {
  if (!xyPad.open) return;
  xyPad.activated = true;
  if (xyPad.tab === 'pan') xyApplyPan();
  else xyApplyFx(forceFxOn);
  xyMarkUsed(true);
  if (!xyResetTimer) xyRefreshReadout();
  if (xyMultiCtl) xyMultiCtl.syncAll();
}

function xyPointOf(e) {
  const r = dom.xyGrid ? dom.xyGrid.getBoundingClientRect() : null;
  if (!r || !r.width || !r.height) return { x: 0.5, y: 0.5 };
  return {
    x: xyClamp01((e.clientX - r.left) / r.width),
    y: xyClamp01(1 - (e.clientY - r.top) / r.height)
  };
}

function xyFlush() {
  xyPad.raf = 0;
  const p = xyPad.pending;
  xyPad.pending = null;
  if (!p || !xyPad.open) return;
  xyPad.pos[xyPad.tab] = { x: p.x, y: p.y };
  xyPlaceDot(p.x, p.y, true);
  xyApplyCurrent(true);
}

function xyQueue(x, y) {
  xyPad.pending = { x, y };
  if (!xyPad.raf) xyPad.raf = requestAnimationFrame(xyFlush);
}

function xyOnDown(e) {
  if (!xyPad.open) return;
  if (e.button != null && e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  if (xyPad.menuOpen) xyCloseMenu();
  xyPad.drag = e.pointerId == null ? 1 : e.pointerId;
  xyPad.dragStart = { x: e.clientX, y: e.clientY };
  xyPad.dragMoved = false;
  xyPad.dragBefore = xySnapshotState();
  // 面板打开后直接拖、或重置后又拖：用这次拖动前的状态作为本项重置基准
  if (!xyPad.snapshot) xyPad.snapshot = xyPad.dragBefore;
  try { dom.xyGrid.setPointerCapture(xyPad.drag); } catch { /* ignore */ }
  // 只按下、不移动时不改任何参数：避免「点一下面板就突然开效果」。
}

function xyOnMove(e) {
  if (!xyPad.open) return;
  // 只有按住（pointerdown 之后）才跟随：悬停移动、松开后的移动一律完全忽略
  if (xyPad.drag == null) return;
  if (!xyPad.dragMoved) {
    const s = xyPad.dragStart;
    if (s && Math.hypot(e.clientX - s.x, e.clientY - s.y) < 3) return;
    xyPad.dragMoved = true;
    if (xyPad.userPresetId) {
      // 用户开始拖了：当前值已经偏离保存的预设，标签回到基础预设名
      xyPad.userPresetId = '';
      xySyncPresetUI();
    }
  }
  const p = xyPointOf(e);
  xyPlaceDot(p.x, p.y, true);
  xyQueue(p.x, p.y);
}

/** 结束拖动：光点停在最后一次的位置，不回中、不读松开时的坐标。 */
function xyEndDrag() {
  if (xyPad.drag == null) return;
  const id = xyPad.drag;
  xyPad.drag = null;
  try { dom.xyGrid.releasePointerCapture(id); } catch { /* ignore */ }
  if (!xyPad.dragMoved) {
    // 只是点了一下、没移动：不应用、不留撤回记录
    xyPad.dragStart = null;
    xyPad.dragBefore = null;
    if (xyPad.raf) { cancelAnimationFrame(xyPad.raf); xyPad.raf = 0; }
    xyPad.pending = null;
    return;
  }
  if (xyPad.raf) { cancelAnimationFrame(xyPad.raf); xyPad.raf = 0; }
  const p = xyPad.pending || xyPad.pos[xyPad.tab];
  xyPad.pending = null;
  xyPad.pos[xyPad.tab] = { x: p.x, y: p.y };
  xyPlaceDot(p.x, p.y, true);
  xyApplyCurrent(true);
  const dragBefore = xyPad.dragBefore;
  xyPad.lastRest = dragBefore;
  xyPad.dragStart = null;
  xyPad.dragBefore = null;
  xyPad.dragMoved = false;
  recordAudioFxHistory(`调整 XY Control（${xyPresetDef().label}）`, dragBefore, xySnapshotState());
  // 松手时把防抖中的混响 IR 立刻补齐，避免停手后还听到一小段旧空间
  if (player.fx && player.fx.flushImpulse) player.fx.flushImpulse();
  xySyncUndo();
}

function xySizeToViewport() {
  const panelW = (dom.wavePanel && dom.wavePanel.clientWidth) || window.innerWidth || 480;
  const maxFit = Math.max(148, Math.min(300, panelW - 24));
  if (!xyPad.resized) {
    const base = window.innerWidth < 900 || document.body.classList.contains('dock-docked') ? 172 : 246;
    xyPad.size = Math.min(base, maxFit);
  } else {
    xyPad.size = Math.min(xyPad.size, maxFit);
  }
  dom.xyPad.style.width = xyPad.size + 'px';
}

const XY_POS_KEY = 'sbXyFloatPos';
try {
  const savedXy = JSON.parse(localStorage.getItem(XY_POS_KEY) || 'null');
  if (savedXy && Number.isFinite(savedXy.left) && Number.isFinite(savedXy.top)) xyPad.customPos = savedXy;
} catch { /* ignore */ }

function xyLayout() {
  if (!xyPad.open) return;
  const vw = window.innerWidth || 1280;
  const vh = window.innerHeight || 800;
  const padW = dom.xyPad.offsetWidth || xyPad.size || 246;
  const padH = dom.xyPad.offsetHeight || (xyPad.size + 52);
  const narrow = document.body.classList.contains('dock-docked') || vw < 560;
  const minTop = narrow ? 96 : 48;
  const maxLeft = Math.max(8, vw - padW - 8);
  const maxTop = Math.max(minTop, vh - padH - 12);

  // 2.1.6 全窗口自由悬浮定位：默认停靠在「波形面板正上方」右下角（完全不遮挡波形！），拖动后全屏任意停靠并记忆
  if (xyPad.customPos && !narrow) {
    const cx = Math.max(8, Math.min(maxLeft, xyPad.customPos.left));
    const cy = Math.max(minTop, Math.min(maxTop, xyPad.customPos.top));
    dom.xyPad.style.left = cx + 'px';
    dom.xyPad.style.top = cy + 'px';
    dom.xyPad.style.right = 'auto';
    dom.xyPad.style.bottom = 'auto';
    return;
  }
  const waveRect = dom.wavePanel ? dom.wavePanel.getBoundingClientRect() : null;
  let rightLimit = vw - 18;
  if (!narrow) {
    const rightPanels = ['infoPanel', 'aiPanel', 'similarPanel', 'fxPanel', 'basketPanel', 'ucsHubPanel', 'samplerPanel', 'vstPanel', 'settings'];
    for (const pid of rightPanels) {
      const el = $(pid);
      if (!el || el.classList.contains('hidden')) continue;
      const pr = el.getBoundingClientRect();
      if (pr.width > 40 && pr.height > 40 && pr.right >= vw - 44 && pr.left > 0) {
        rightLimit = Math.min(rightLimit, Math.round(pr.left) - 14);
      }
    }
  }
  const defLeft = rightLimit - padW >= 16
    ? Math.max(8, Math.min(maxLeft, rightLimit - padW))
    : Math.max(8, Math.min(maxLeft, vw - padW - 18));
  const aboveWaveTop = waveRect ? (waveRect.top - padH - 12) : (vh - padH - 220);
  const defTop = Math.max(minTop, Math.min(maxTop, aboveWaveTop));
  dom.xyPad.style.left = defLeft + 'px';
  dom.xyPad.style.top = defTop + 'px';
  dom.xyPad.style.right = 'auto';
  dom.xyPad.style.bottom = 'auto';
}

function xyOpen() {
  if (!dom.xyPad || xyPad.open) return;
  // 2.1.6 挂载到 body 顶层：彻底避免 wave-panel 在磨砂玻璃 backdrop-filter 下劫持 position: fixed 坐标系！
  if (dom.xyPad.parentElement !== document.body) document.body.appendChild(dom.xyPad);
  // 只记波形区原来的高度：关面板不还原效果参数
  xyPad.snap = { height: dom.wavePanel.style.height };
  xyPad.resized = false;
  if (!XY_PRESETS[xyPad.preset]) xyPad.preset = 'filter';
  const def = xyPresetDef();
  xyPad.tab = def.tab;
  xyPad.pos.fx = def.tab === 'fx' ? def.pos(state) : XY_PRESETS.filter.pos(state);
  xyPad.pos.pan = XY_PRESETS.pan.pos(state);
  xyPad.open = true;
  xyPad.drag = null;
  xyPad.dragStart = null;
  xyPad.dragMoved = false;
  xyPad.dragBefore = null;
  xyPad.snapshot = null;
  xyPad.lastRest = null;
  xyPad.activated = false;
  xyPad.menuOpen = false;
  xyPad.pending = null;
  xyPad.dotTries = 0;
  xySizeToViewport();
  dom.xyPad.classList.remove('hidden');
  xySyncChip();
  xySyncPresetUI();
  xyCloseMenu();
  xyLayout();
  const p = xyPad.pos[xyPad.tab];
  xyPlaceDot(p.x, p.y, true);
  xyRefreshReadout();
  // 布局完成后的下一帧再放一次：面板刚显示时 clientWidth 可能还是 0；同时确保多 XY 面板严控在视口内且不遮波形台
  requestAnimationFrame(() => {
    if (!xyPad.open) return;
    const q = xyPad.pos[xyPad.tab];
    xyPlaceDot(q.x, q.y, true);
    if (xyMultiCtl && xyMultiCtl.clampToViewport) xyMultiCtl.clampToViewport();
  });
}

function xyClose() {
  if (!xyPad.open) return;
  xyPad.open = false;
  xyPad.drag = null;
  xyPad.dragStart = null;
  xyPad.dragMoved = false;
  xyPad.dragBefore = null;
  xyPad.pending = null;
  xyCloseMenu();
  if (xyPad.raf) { cancelAnimationFrame(xyPad.raf); xyPad.raf = 0; }
  if (xyPad.dotRetry) { cancelAnimationFrame(xyPad.dotRetry); xyPad.dotRetry = 0; }
  dom.xyPad.classList.add('hidden');
  dom.xyDot.classList.remove('on');
  xySyncChip();
  // 关面板只藏起来——效果器参数、启用状态、声像、音量全部原样保留
  const s = xyPad.snap;
  if (xyResetTimer) { clearTimeout(xyResetTimer); xyResetTimer = 0; }
  dom.wavePanel.style.height = s && s.height ? s.height : '';
  xyPad.snap = null;
  if (player.fx && player.fx.flushImpulse) player.fx.flushImpulse();
  if (wave && wave.resize) wave.resize();
}

function xyToggle() {
  if (xyPad.open) xyClose();
  else xyOpen();
}

function xyApplySceneValues(def) {
  const sc = def.scene;
  state.fx = clampFx({
    ...state.fx,
    revMix: sc.mix,
    revTime: sc.time,
    revDamp: sc.damp,
    revOn: true,
    enabled: true
  });
  player.setFx(true, state.fx);
  if (player.fx && player.fx.flushImpulse) player.fx.flushImpulse();
  if (storeFxToItem()) scheduleSave();
  xyMarkUsed(true);
  syncFxUI();
}

/**
 * 换预设。
 * 控制模式只换映射、不立刻开效果；用户真的在网格里拖动后才应用。
 * 场景预设和「我的预设」是显式选择，选中即应用，但都留了本项重置/撤回。
 */
function xySetPreset(id) {
  if (!xyPad.open) {
    if (XY_PRESETS[id]) {
      xyPad.preset = id;
      try { localStorage.setItem('sbXyPreset', id); } catch { /* ignore */ }
    }
    return;
  }
  const def = XY_PRESETS[id];
  if (!def) return;
  const before = xySnapshotState();
  xyPad.snapshot = before;
  xyPad.userPresetId = '';
  xyPad.preset = id;
  try { localStorage.setItem('sbXyPreset', id); } catch { /* ignore */ }
  xyPad.tab = def.tab;

  if (def.scene) {
    // 场景是明确的「套用这一组空间」，选中即应用；可撤回/重置
    xyPad.lastRest = before;
    xyPad.activated = true;
    xyApplySceneValues(def);
    const p = def.pos(state);
    xyPad.pos[def.tab] = p;
    xySyncPresetUI();
    xyPlaceDot(p.x, p.y, true);
    xyRefreshReadout();
    recordAudioFxHistory(`应用 XY 场景「${def.label}」`, before, xySnapshotState());
    toast(`已应用场景：${def.label}`);
  } else {
    // 控制模式：不写任何参数，等第一次真正拖动
    xyPad.lastRest = null;
    xyPad.activated = false;
    xyPad.pos[def.tab] = def.pos(state);
    xySyncPresetUI();
    const p = xyPad.pos[def.tab];
    xyPlaceDot(p.x, p.y, true);
    xyRefreshReadout();
  }
  xyCloseMenu();
  xySyncUndo();
}

/**
 * 切换 filter 预设的 X 轴：低通 / 高通。
 * 只换驱动对象，不立刻改任何一个滤波器的值——切过去只是把光点挪到该滤波器
 * 当前值对应的位置，等用户按住拖动才动它；另一个保持它当时的参数。
 */
function xySetMode(mode) {
  if (!xyPad.open || xyPad.preset !== 'filter') return;
  if (mode !== 'hp' && mode !== 'lp') return;
  if (xyPad.mode === mode) return;
  xyPad.mode = mode;
  xyPad.pos.fx = XY_PRESETS.filter.pos(state);
  const p = xyPad.pos.fx;
  xyPlaceDot(p.x, p.y, true);
  xySyncMode();
  xySyncCorners();
  xyLayout();
  xyRefreshReadout();
}

function setupXyPad() {
  if (!dom.chipXyPad || !dom.xyPad || !dom.xyGrid) return;
  dom.chipXyPad.addEventListener('click', xyToggle);
  dom.xyClose.addEventListener('click', xyClose);

  if (dom.xyPresetBtn) {
    dom.xyPresetBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      xyToggleMenu();
    });
  }
  if (dom.xySceneBtn) {
    dom.xySceneBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const open = dom.xySceneParent ? dom.xySceneParent.classList.toggle('open') : false;
      dom.xySceneBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
  }
  if (dom.xyMenu) {
    dom.xyMenu.addEventListener('click', (e) => {
      const del = e.target.closest('[data-xy-user-del]');
      if (del) {
        e.preventDefault();
        e.stopPropagation();
        xyDeleteUserPreset(del.dataset.xyUserDel);
        return;
      }
      const user = e.target.closest('[data-xy-user]');
      if (user) {
        e.preventDefault();
        e.stopPropagation();
        xyApplyUserPreset(user.dataset.xyUser);
        return;
      }
      const preset = e.target.closest('[data-xy-preset]');
      if (preset) {
        e.preventDefault();
        e.stopPropagation();
        xySetPreset(preset.dataset.xyPreset);
        return;
      }
      if (e.target.closest('#xySceneBtn')) return;
      if (e.target.closest('#xySaveBtn')) {
        e.preventDefault();
        e.stopPropagation();
        xySaveUserPreset();
      }
    });
  }
  if (dom.xySaveName) {
    dom.xySaveName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        e.stopPropagation();
        xySaveUserPreset();
      }
    });
  }
  if (dom.xyUndo) {
    dom.xyUndo.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      xyUndo();
    });
  }
  if (dom.xyModeLp) dom.xyModeLp.addEventListener('click', () => xySetMode('lp'));
  if (dom.xyModeHp) dom.xyModeHp.addEventListener('click', () => xySetMode('hp'));
  // 面板「重置」——默认只重置本项；Shift+点击才恢复整条效果链默认
  if (dom.xyReset) {
    dom.xyReset.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.shiftKey) xyResetFx(true);
      else xyResetPreset();
    });
  }

  // 点面板外面关菜单；点网格则先关菜单再开始拖动
  document.addEventListener('pointerdown', (e) => {
    if (!xyPad.menuOpen) return;
    if (dom.xyPicker && dom.xyPicker.contains(e.target)) return;
    if (dom.xyMenu && dom.xyMenu.contains(e.target)) return;
    xyCloseMenu();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape' || !xyPad.menuOpen) return;
    e.preventDefault();
    e.stopPropagation();
    xyCloseMenu();
  }, true);
  dom.xyMenu?.addEventListener('pointerdown', (e) => e.stopPropagation());

  dom.xyGrid.addEventListener('pointerdown', xyOnDown);
  dom.xyGrid.addEventListener('pointermove', xyOnMove);
  dom.xyGrid.addEventListener('pointerup', xyEndDrag);
  dom.xyGrid.addEventListener('pointercancel', xyEndDrag);
  dom.xyGrid.addEventListener('lostpointercapture', xyEndDrag);
  // 1.9.7：不再监听 pointerleave——鼠标移出后光点保持可见，用户能一直看到当前参数位置

  dom.xyGrip.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    xyPad.grip = { x: e.clientX, y: e.clientY, size: xyPad.size };
    try { dom.xyGrip.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  dom.xyGrip.addEventListener('pointermove', (e) => {
    const g = xyPad.grip;
    if (!g) return;
    const d = Math.max(e.clientX - g.x, e.clientY - g.y);
    xyPad.size = Math.max(120, Math.min(300, Math.round(g.size + d)));
    xyPad.resized = true;
    dom.xyPad.style.width = xyPad.size + 'px';
    xyLayout();
    const p = xyPad.pos[xyPad.tab];
    xyPlaceDot(p.x, p.y, true);
  });
  const gripEnd = () => { xyPad.grip = null; };
  dom.xyGrip.addEventListener('pointerup', gripEnd);
  dom.xyGrip.addEventListener('pointercancel', gripEnd);

  // 2.1.6 / 3.5.0 仅按住顶栏空白处或外框空白边缘拖动 XY 面板，严禁劫持任何槽位画布或预设下拉框
  if (dom.xyPad) {
    const startXyMove = (e) => {
      if (e.button !== 0) return;
      if (e.target.closest('button, input, select, .xy-picker, .xy-extra-picker, .xy-grid, .xy-extra-grid, .xy-slot-card, .xy-grip, .xy-menu, .xy-extra-menu')) return;
      e.preventDefault();
      const pr = dom.xyPad.getBoundingClientRect();
      xyPad.moveDrag = { startX: e.clientX, startY: e.clientY, origLeft: pr.left, origTop: pr.top };
      dom.xyPad.classList.add('dragging');
      const onMove = (ev) => {
        const m = xyPad.moveDrag;
        if (!m) return;
        const waveEl = document.getElementById('wavePanel');
        const waveTop = waveEl ? waveEl.getBoundingClientRect().top : (window.innerHeight - 260);
        const maxLeft = Math.max(8, window.innerWidth - dom.xyPad.offsetWidth - 8);
        const maxTop = Math.max(46, Math.min(window.innerHeight - dom.xyPad.offsetHeight - 10, Math.round(waveTop - dom.xyPad.offsetHeight - 8)));
        xyPad.customPos = {
          left: Math.max(8, Math.min(maxLeft, Math.round(m.origLeft + (ev.clientX - m.startX)))),
          top: Math.max(46, Math.min(maxTop, Math.round(m.origTop + (ev.clientY - m.startY))))
        };
        dom.xyPad.style.left = xyPad.customPos.left + 'px';
        dom.xyPad.style.top = xyPad.customPos.top + 'px';
        dom.xyPad.style.right = 'auto';
        dom.xyPad.style.bottom = 'auto';
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
        xyPad.moveDrag = null;
        dom.xyPad.classList.remove('dragging');
        if (xyPad.customPos) {
          try { localStorage.setItem(XY_POS_KEY, JSON.stringify(xyPad.customPos)); } catch { /* ignore */ }
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    };
    dom.xyPad.addEventListener('pointerdown', startXyMove);
    const btnPosReset = $('xyPosReset');
    if (btnPosReset) {
      btnPosReset.addEventListener('click', (e) => {
        e.stopPropagation();
        xyPad.customPos = null;
        try { localStorage.removeItem(XY_POS_KEY); } catch { /* ignore */ }
        xyLayout();
        toast('XY 面板已归位到波形上方');
      });
    }
  }

  window.addEventListener('resize', () => {
    if (!xyPad.open) return;
    xyCloseMenu();
    xySizeToViewport();
    xySyncPresetUI();
    const p = xyPad.pos[xyPad.tab];
    xyPlaceDot(p.x, p.y, true);
  });
}


function setupWaveInteraction() {
  let mode = null; // 'scrub' | 'pan' | 'select' | 'fade-in' | 'fade-out'
  let selAnchor = 0;
  let panLastX = 0;
  let fadeBeforeDrag = null;

  const posOf = (e) => {
    const rect = dom.waveWrap.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(rect.width, e.clientX - rect.left)),
      y: Math.max(0, Math.min(rect.height, e.clientY - rect.top)),
      rect
    };
  };

  const seekFromEvent = (e, silent) => {
    const { x } = posOf(e);
    const t = wave.xToTime(x);
    player.seek(t);
    wave.setTime(t);
    dom.tcCurrent.textContent = fmtTC(t);
    dom.waveTime.textContent = fmtTC(t);
    if (!silent) return t;
  };

  dom.waveWrap.addEventListener('mousedown', (e) => {
    if (!wave.peaks) return;
    const { x, y } = posOf(e);

    if (e.button === 1 || (e.button === 0 && e.altKey)) {
      mode = 'pan';
      panLastX = e.clientX;
      wave.follow = false;
      e.preventDefault();
      return;
    }
    if (e.button !== 0) return;

    if (!e.shiftKey) {
      const hitFade = wave.hitFadeHandle(x, y);
      if (hitFade) {
        const it = state.byPath.get(state.currentPath);
        fadeBeforeDrag = it && it.fade ? { ...it.fade } : null;
        mode = hitFade === 'in' ? 'fade-in' : 'fade-out';
        e.preventDefault();
        return;
      }
      const hitBend = wave.hitFadeBendHandle(x, y);
      if (hitBend) {
        const it = state.byPath.get(state.currentPath);
        fadeBeforeDrag = it && it.fade ? { ...it.fade } : null;
        wave.fadeBendDragSide = hitBend;
        mode = hitBend === 'in' ? 'fade-bend-in' : 'fade-bend-out';
        wave.markDirty();
        e.preventDefault();
        return;
      }
    }

    if (e.shiftKey) {
      mode = 'select';
      selAnchor = wave.xToTime(x);
      wave.selDragging = { start: selAnchor, end: selAnchor };
      wave.markDirty();
      e.preventDefault();
      return;
    }

    mode = 'scrub';
    seekFromEvent(e);
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    const { x, y, rect } = posOf(e);
    const inside = e.clientX >= rect.left && e.clientX <= rect.right &&
                   e.clientY >= rect.top && e.clientY <= rect.bottom;

    if (mode === 'fade-in' || mode === 'fade-out') {
      const win = wave.activeFadeWindow();
      const it = state.byPath.get(state.currentPath);
      if (win && it) {
        const t = wave.xToTime(x);
        const span = Math.max(0.01, win.end - win.start);
        const cur = clampFadeToSpan(it.fade, span);
        let inSec = cur.inSec, outSec = cur.outSec;
        if (mode === 'fade-in') inSec = Math.max(0, Math.min(span - outSec, t - win.start));
        else outSec = Math.max(0, Math.min(span - inSec, win.end - t));
        setCurrentFade({ ...cur, inSec, outSec }, { undo: false, announce: false, prebake: false });
      }
      return;
    }
    if (mode === 'fade-bend-in' || mode === 'fade-bend-out') {
      const win = wave.activeFadeWindow();
      const it = state.byPath.get(state.currentPath);
      if (win && it && hasFade(it.fade)) {
        const rh = wave.rulerH || 0;
        const bodyH = Math.max(10, wave.h - rh);
        const midGain = (wave.h - y) / bodyH;
        const shape = fadeShapeFromMidGain(midGain);
        const curve = shape === 0 ? 'linear' : 'custom';
        const cur = clampFadeToSpan(it.fade, Math.max(0.01, win.end - win.start));
        const next = mode === 'fade-bend-in'
          ? { ...cur, inCurve: curve, inShape: shape }
          : { ...cur, outCurve: curve, outShape: shape };
        setCurrentFade(next, { undo: false, announce: false, prebake: false });
      }
      return;
    }
    if (mode === 'scrub') {
      seekFromEvent(e);
      return;
    }
    if (mode === 'pan') {
      const dx = e.clientX - panLastX;
      panLastX = e.clientX;
      if (dx) wave.panBy(-(dx / Math.max(1, rect.width)) * wave.viewSpan);
      return;
    }
    if (mode === 'select') {
      const t = wave.xToTime(x);
      wave.selDragging = { start: selAnchor, end: t };
      wave.markDirty();
      return;
    }

    const hitHover = inside ? wave.hitFadeHandle(x, y) : null;
    const hitBendHover = (!hitHover && inside) ? wave.hitFadeBendHandle(x, y) : null;
    if (hitHover !== wave.fadeHoverSide || hitBendHover !== wave.fadeBendHoverSide) {
      wave.fadeHoverSide = hitHover;
      wave.fadeBendHoverSide = hitBendHover;
      dom.waveWrap.style.cursor = hitHover ? 'ew-resize' : (hitBendHover ? 'ns-resize' : '');
      wave.markDirty();
    }
    wave.hovering = inside;
    if (inside) {
      wave.hoverX = x;
      wave.drawHead();
    } else if (wave.hovering) {
      wave.hovering = false;
      wave.drawHead();
    }
  });

  window.addEventListener('mouseup', () => {
    if (mode === 'fade-in' || mode === 'fade-out' || mode === 'fade-bend-in' || mode === 'fade-bend-out') {
      const it = state.byPath.get(state.currentPath);
      const after = it && it.fade ? { ...it.fade } : null;
      const before = fadeBeforeDrag;
      wave.fadeBendDragSide = null;
      if (it && JSON.stringify(before) !== JSON.stringify(after)) {
        const lbl = mode === 'fade-in' ? '调整淡入'
          : mode === 'fade-out' ? '调整淡出'
          : mode === 'fade-bend-in' ? '调整淡入弧度' : '调整淡出弧度';
        pushHistory({
          kind: 'fade',
          label: lbl,
          undo: () => setCurrentFade(before, { undo: false, announce: false }),
          redo: () => setCurrentFade(after, { undo: false, announce: false })
        });
        if (typeof scheduleDragPrebake === 'function') scheduleDragPrebake(it);
      }
      fadeBeforeDrag = null;
      wave.markDirty();
    }
    if (mode === 'select' && wave.selDragging) {
      const a = Math.min(wave.selDragging.start, wave.selDragging.end);
      const b = Math.max(wave.selDragging.start, wave.selDragging.end);
      wave.selDragging = null;
      if (b - a > 0.002) {
        wave.selection = { start: a, end: b };
        commitTrimSelection();
        updateWavePanel();
      }
      wave.markDirty();
    }
    mode = null;
  });

  dom.waveWrap.addEventListener('wheel', (e) => {
    if (!wave.peaks) return;
    e.preventDefault();
    const { x, rect } = posOf(e);
    if (e.shiftKey) {
      // Shift+滚轮：横向平移
      const delta = (e.deltaY || e.deltaX) / Math.max(1, rect.width);
      wave.follow = false;
      wave.panBy(delta * wave.viewSpan);
    } else {
      const factor = Math.pow(1.002, -e.deltaY);
      wave.zoomBy(factor, wave.xToTime(x));
    }
  }, { passive: false });

  dom.waveWrap.addEventListener('dblclick', (e) => {
    if (!wave.peaks) return;
    const { x, y } = posOf(e);
    const hitBend = wave.hitFadeBendHandle(x, y);
    if (hitBend && typeof setFadeCurveSide === 'function') {
      setFadeCurveSide(hitBend, 'convex', { announce: true });
      return;
    }
    if (wave.zoom > 1.001) {
      wave.resetZoom();
    } else if (wave.selection) {
      clearTrimSelection();
    }
  });

  dom.waveWrap.addEventListener('mouseleave', () => {
    wave.hovering = false;
    wave.drawHead();
  });

  dom.waveWrap.addEventListener('contextmenu', (e) => {
    if (!wave.peaks) return;
    e.preventDefault();
    e.stopPropagation();
    const { x, y } = posOf(e);
    const fadeSide = wave.hitFadeRegion(x, y);
    const fadeMenu = fadeSide && typeof setFadeCurveSide === 'function' ? [
      { label: fadeSide === 'in' ? '淡入曲线：上凸（默认）' : '淡出曲线：上凸（默认）', run: () => setFadeCurveSide(fadeSide, 'convex') },
      { label: fadeSide === 'in' ? '淡入曲线：直斜线' : '淡出曲线：直斜线', run: () => setFadeCurveSide(fadeSide, 'linear') },
      { label: fadeSide === 'in' ? '淡入曲线：下凹（长尾）' : '淡出曲线：下凹（长尾）', run: () => setFadeCurveSide(fadeSide, 'concave') },
      { label: fadeSide === 'in' ? '淡入曲线：S 型平滑' : '淡出曲线：S 型平滑', run: () => setFadeCurveSide(fadeSide, 'scurve') },
      { label: fadeSide === 'in' ? '清除淡入 (Shift+F)' : '清除淡出 (Shift+G)', run: () => clearQuickFadeSide(fadeSide) },
      { sep: true }
    ] : [];
    showContextMenu(e.clientX, e.clientY, null, [
      ...fadeMenu,
      {
        label: wave.selection ? '清除修剪选区' : '选区：在波形上 Shift+拖拽',
        muted: !wave.selection,
        run: () => { if (wave.selection) clearTrimSelection(); }
      },
      { label: '选取整段 (I 起点 / O 终点)', run: () => setTrimAll() },
      {
        label: '导出选区为 WAV (Ctrl+E)',
        muted: !wave.selection,
        run: () => { if (wave.selection) exportTrimSelection(); }
      },
      { sep: true },
      { label: '缩放还原 (双击)', run: () => wave.resetZoom() },
      { label: '缩放 ×2 (T)', run: () => wave.zoomBy(2, wave.time) },
      { label: '缩放 ÷2 (R)', run: () => wave.zoomBy(0.5, wave.time) }
    ]);
  });
}

// ---------------------------------------------------------------------------
// Window resize of the wave panel
// ---------------------------------------------------------------------------
function setupWaveResize() {
  let dragging = false;
  let startY = 0;
  let startH = 0;

  dom.waveResize.addEventListener('mousedown', (e) => {
    dragging = true;
    startY = e.clientY;
    startH = dom.wavePanel.getBoundingClientRect().height;
    e.preventDefault();
  });

  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    const h = Math.max(108, Math.min(window.innerHeight - 260, startH - (e.clientY - startY)));
    dom.wavePanel.style.height = h + 'px';
    state.waveHeight = h;
    wave.resize();
    syncAiPanelBounds();
  });

  window.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      scheduleSave();
    }
  });
}

// ---------------------------------------------------------------------------
// Drop target for import
// ---------------------------------------------------------------------------
function setupDropImport() {
  let depth = 0;
  let hoveredRow = null;
  let hoveredZone = null;

  const isFileDrag = (e) => {
    if (dragOutInFlight()) return false; // our own drag-out, never an import
    const dt = e.dataTransfer;
    if (!dt) return false;
    const types = dt.types ? [...dt.types] : [];
    return types.includes('Files');
  };

  /**
   * Where a drop would land:
   *   { kind: 'collection', id }   a library row
   *   { kind: 'category', id }     a category row
   *   { kind: 'new-collection' }   the libraries section, away from any row
   *   { kind: 'new-category' }     the categories section, away from any row
   * Dropping a folder on a section builds a new library/category named after it.
   */
  const dropHitAt = (e) => {
    if (!e.target || !e.target.closest) return null;
    const col = e.target.closest('.side-item.collection');
    if (col && col.dataset.value) return { kind: 'collection', id: col.dataset.value, row: col };
    const cat = e.target.closest('.side-item.category');
    if (cat && cat.dataset.value && cat.dataset.value !== UNCAT_SENTINEL) {
      return { kind: 'category', id: cat.dataset.value, row: cat };
    }
    const zone = e.target.closest('[data-dropzone]');
    if (zone) {
      const k = zone.dataset.dropzone === 'category' ? 'new-category' : 'new-collection';
      return { kind: k, id: null, row: null, zone };
    }
    return null;
  };

  const paintHover = (hit) => {
    const row = hit && hit.row ? hit.row : null;
    const zone = hit && !hit.row ? hit.zone : null;
    if (hoveredRow === row && hoveredZone === zone) return;
    if (hoveredRow) hoveredRow.classList.remove('drop-target');
    if (hoveredZone) hoveredZone.classList.remove('drop-zone');
    hoveredRow = row;
    hoveredZone = zone;
    if (hoveredRow) hoveredRow.classList.add('drop-target');
    if (hoveredZone) hoveredZone.classList.add('drop-zone');
    // The full-screen hint would hide the row the user is aiming at.
    dom.dropOverlay.classList.toggle('active', !hit);
  };

  /** Tell the user what releasing here will do, before they release. */
  const paintHint = (hit) => {
    if (!dom.dropHint) return;
    if (hit && hit.kind === 'collection') {
      dom.dropHint.textContent = `松手导入并加入「${collectionName(hit.id)}」`;
    } else if (hit && hit.kind === 'category') {
      dom.dropHint.textContent = `松手导入并归入「${categoryName(hit.id)}」`;
    } else if (hit && hit.kind === 'new-collection') {
      dom.dropHint.textContent = '拖入文件夹，每个文件夹各建一个资料库；单独的文件只导入';
    } else if (hit && hit.kind === 'new-category') {
      dom.dropHint.textContent = '拖入文件夹，按文件夹结构建分类（主文件夹 + 里面的子文件夹）；单独的文件只导入';
    } else if (state.filter.type === 'collection') {
      dom.dropHint.textContent = `松手导入并加入「${collectionName(state.filter.value)}」`;
    } else if (state.filter.type === 'category' && state.filter.value !== UNCAT_SENTINEL) {
      dom.dropHint.textContent = `松手导入并归入「${categoryName(state.filter.value)}」`;
    } else {
      dom.dropHint.textContent = '想让它们进某个资料库？把文件夹拖到左侧那个库上';
    }
  };

  window.addEventListener('dragenter', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    depth++;
    const hit = dropHitAt(e);
    paintHint(hit);
    if (!hit) dom.dropOverlay.classList.add('active');
  });

  window.addEventListener('dragover', (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const hit = dropHitAt(e);
    paintHover(hit);
    paintHint(hit);
  });

  window.addEventListener('dragleave', (e) => {
    if (!isFileDrag(e)) return;
    depth = Math.max(0, depth - 1);
    if (depth === 0) { paintHover(null); dom.dropOverlay.classList.remove('active'); }
  });

  window.addEventListener('drop', async (e) => {
    if (!isFileDrag(e)) return;
    e.preventDefault();
    depth = 0;
    const hit = dropHitAt(e);
    paintHover(null);
    dom.dropOverlay.classList.remove('active');

    const files = e.dataTransfer.files;
    if (!files || !files.length) return;
    const paths = [];
    for (const f of files) {
      const p = sb.getPathForFile(f);
      if (p) paths.push(p);
    }
    if (!paths.length) { toast('无法读取拖入的文件路径'); return; }
    await dropPaths(paths, hit);
  });
}

/**
 * Import whatever was dropped, honouring the drop target:
 * - a library/category row files the clips into it;
 * - a section header/blank area builds a new one named after the dropped
 *   folder (only for a single folder — a pile of loose files has no name);
 * - anywhere else falls back to the library/category currently being viewed.
 */
async function dropPaths(paths, hit) {
  let collectionId = null;
  let categoryId = null;
  let buildFor = null;

  if (hit && (hit.kind === 'new-collection' || hit.kind === 'new-category')) {
    const info = await sb.invoke('drag:inspect', paths);
    const dirs = info.filter((x) => x.isDir && x.name);
    const loose = info.filter((x) => !x.isDir && x.path);
    if (dirs.length) buildFor = { kind: hit.kind, dirs, loose };
  } else if (hit && hit.kind === 'collection') {
    collectionId = hit.id;
  } else if (hit && hit.kind === 'category') {
    categoryId = hit.id;
  } else if (state.filter.type === 'collection') {
    collectionId = state.filter.value;
  } else if (state.filter.type === 'category' && state.filter.value !== UNCAT_SENTINEL) {
    categoryId = state.filter.value;
  }

  if (buildFor) {
    await buildFromFolders(buildFor);
    return;
  }

  if (studioImportMgr) {
    // 检查拖入路径里是否包含文件夹：有文件夹时自动按目录结构建嵌套子分类树，不再强走 UCS
    let dirRoots = [];
    try {
      const info = await sb.invoke('drag:inspect', paths);
      dirRoots = (info || []).filter((x) => x.isDir && x.path).map((x) => x.path);
    } catch { /* ignore */ }
    await studioImportMgr.startImport(paths, {
      collectionId,
      categoryId,
      buildCategoryTree: dirRoots.length > 0,
      rootPaths: dirRoots.length > 0 ? dirRoots : null
    });
    return;
  }
  const files = await sb.invoke('library:scan', paths);
  if (!files || !files.length) {
    toast('没有找到音频文件');
    return;
  }

  const res = addFiles(files, { analyzeFirst: true, collectionId, categoryId });
  return res;
}

// Dropping folders on a sidebar section builds one library/category per folder,
// so a whole pack can be filed in a single gesture. Folders whose name already
// exists are merged into that one instead of piling up duplicates.
//
// 拖到「分类」上时还会照着目录结构建子树：主文件夹 → 子文件夹 → 子子文件夹，
// 音频跟着自己所在的目录走；只有真的含音频的分支才会建分类。
async function importCategoryTree(dir) {
  const nodes = await sb.invoke('library:scan-tree', [dir.path]);
  const root = nodes && nodes[0];
  if (!root) return { made: [], added: 0, skipped: 0, images: 0, empty: true };
  if (!root.files.length && !root.children.length) {
    return { made: [], added: 0, skipped: 0, images: root.images, empty: true };
  }

  const made = [];
  let added = 0;
  let skipped = 0;
  let images = 0;

  const walk = (node, parentId, displayName) => {
    const pid = parentId || null;
    let cat = state.categories.find((c) => c.name === displayName && catParentId(c) === pid);
    if (!cat) {
      cat = { id: newCategoryId(), name: displayName, parentId: pid, auto: null };
      state.categories.push(cat);
      made.push(displayName);
    }
    if (pid) setCatCollapsed(pid, false);
    if (node.files.length) {
      const res = addFiles(node.files, {
        analyzeFirst: true,
        categoryId: cat.id,
        silent: true,
        deferRender: true
      });
      added += res.added;
      skipped += res.skipped;
    }
    images += node.images;
    for (const kid of node.children) walk(kid, cat.id, kid.name);
  };

  walk(root, null, dir.name);
  return { made, added, skipped, images, empty: false };
}

async function buildFromFolders({ kind, dirs, loose }) {
  const isCollection = kind === 'new-collection';
  const pool = isCollection ? state.collections : state.categories;
  // 2.1.5 拖文件夹进侧栏「分类」或「资料库」：流式非阻塞导入 + 完整还原「主文件夹 → 子文件夹 → 子子文件夹」嵌套子分类树！
  if (studioImportMgr && dirs.length) {
    const dirPaths = dirs.map((d) => d.path);
    const targets = [...dirPaths, ...loose.map((x) => x.path)];
    if (isCollection) {
      let colId = null;
      if (dirs.length === 1) {
        let target = pool.find((c) => c.name === dirs[0].name);
        if (!target) target = createCollection(dirs[0].name);
        colId = target ? target.id : null;
        renderSidebar();
      }
      await studioImportMgr.startImport(targets, {
        collectionId: colId,
        buildCategoryTree: true,
        rootPaths: dirPaths
      });
      return;
    }
    await studioImportMgr.startImport(targets, {
      buildCategoryTree: true,
      rootPaths: dirPaths
    });
    return;
  }
  const what = isCollection ? '资料库' : '分类';
  const made = [];
  let added = 0;
  let skipped = 0;
  let empty = 0;
  let images = 0;

  for (const dir of dirs) {
    if (!isCollection) {
      const tree = await importCategoryTree(dir);
      if (tree.empty) { empty++; continue; }
      made.push(...tree.made);
      added += tree.added;
      skipped += tree.skipped;
      images += tree.images;
      continue;
    }

    const files = await sb.invoke('library:scan', [dir.path]);
    if (!files || !files.length) { empty++; continue; }

    let target = pool.find((c) => c.name === dir.name);
    let created = false;
    if (!target) {
      target = isCollection ? createCollection(dir.name) : createCategory(dir.name);
      if (!target) continue;
      created = true;
    }
    const res = addFiles(files, {
      analyzeFirst: true,
      collectionId: isCollection ? target.id : null,
      categoryId: isCollection ? null : target.id,
      silent: true,
      deferRender: true
    });
    added += res.added;
    skipped += res.skipped;
    if (created) made.push(target.name);
  }

  // Files that came along with the folders still get imported normally.
  if (loose.length) {
    const files = await sb.invoke('library:scan', loose.map((x) => x.path));
    if (files && files.length) {
      const res = addFiles(files, { analyzeFirst: true, silent: true, deferRender: true });
      added += res.added;
      skipped += res.skipped;
    }
  }

  computeView();
  renderSidebar();
  scheduleRender();
  scheduleSave();

  if (!made.length && !added) {
    toast(empty ? '这些文件夹里没有音频文件' : '这些音频已经在列表里了');
    return;
  }
  const parts = [];
  if (made.length === 1) parts.push(`新建${what}「${made[0]}」`);
  else if (made.length > 1) {
    const head = made.length > 3 ? `${made.slice(0, 3).join('、')} 等 ${made.length} 个` : made.join('、');
    parts.push(`新建 ${made.length} 个${what}：${head}`);
  } else parts.push(`加入已有的${what}`);
  if (added) parts.push(`共 ${added} 个音频`);
  if (skipped) parts.push(`跳过 ${skipped} 个重复`);
  if (images) parts.push(`其中 ${images} 张图片会当封面用`);
  toast(parts.join('，'));
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
async function verifyMissing() {
  if (!state.items.length) return;
  const paths = state.items.map((i) => i.path);
  const res = await sb.invoke('file:exists', paths);
  let changed = false;
  for (const it of state.items) {
    const r = res[it.path];
    const missing = !r || !r.ok;
    if (missing !== it.missing) { it.missing = missing; changed = true; }
    if (!missing && r) {
      if (r.size !== it.size || Math.round(r.mtimeMs) !== Math.round(it.mtimeMs)) {
        it.size = r.size;
        it.mtimeMs = r.mtimeMs;
        changed = true;
      }
    }
  }
  if (changed) scheduleSave();
}

// 2.9.0 后台温柔分块核对：小分块 + 喘息间隔 + 遇到点播/波形解析自动让路，绝不抢占交互 I/O
let missingSweepToken = 0;
async function verifyMissingInBackground({ chunk } = {}) {
  if (!state.items.length || state.megaMode) return { checked: 0, changed: false };
  const low = !!(state.perf && state.perf.lowSpec);
  const step = Number(chunk) || (low ? 150 : 400);
  const pauseMs = low ? 80 : 28;
  const token = ++missingSweepToken;
  const paths = state.items.map((i) => i.path);
  let changed = false;
  for (let i = 0; i < paths.length; i += step) {
    if (token !== missingSweepToken) return { cancelled: true, checked: i };
    // 交互音频加载或波形解析进行中：让出磁盘队列直到空闲
    let waited = 0;
    while ((state.loading || peaksInflight.size > 0) && waited < 4000) {
      await new Promise((r) => setTimeout(r, 120));
      waited += 120;
    }
    const slice = paths.slice(i, i + step);
    let res = null;
    try { res = await sb.invoke('file:exists', slice); } catch { return { failed: true, checked: i }; }
    if (!res) return { failed: true, checked: i };
    for (const p of slice) {
      const it = state.byPath.get(p);
      if (!it) continue;
      const r = res[p];
      const missing = !r || !r.ok;
      if (missing !== it.missing) { it.missing = missing; pendingDirtyPaths.add(p); changed = true; }
      if (!missing && r && (r.size !== it.size || Math.round(r.mtimeMs) !== Math.round(it.mtimeMs))) {
        it.size = r.size;
        it.mtimeMs = r.mtimeMs;
        pendingDirtyPaths.add(p);
        changed = true;
      }
    }
    await new Promise((r) => setTimeout(r, pauseMs));
  }
  if (token !== missingSweepToken) return { cancelled: true, checked: paths.length };
  if (changed) {
    scheduleSave();
    computeView();
    renderSidebar();
    scheduleRender();
    scheduleStats();
  }
  markStartup('verify-done');
  return { checked: paths.length, changed };
}

// ===========================================================================
// 贴边隐藏（QQ 那种「贴屏幕边自动缩起来、鼠标一碰又滑出来」）
//
// 窗口几何全在主进程算——只有它知道显示器工作区和真实鼠标坐标。
// 渲染进程这边只做三件事：记住用户偏好、把模式画成紧凑布局、在收起时露出那条把手。
// ===========================================================================
/** 贴边模式下顶部的「音频 / 设置」标签跟着状态走。 */
function syncDockTabs() {
  const a = $('dockTabAudio');
  const s = $('dockTabSettings');
  if (a) a.classList.toggle('active', !state.settingsOpen);
  if (s) s.classList.toggle('active', !!state.settingsOpen);
  const hint = $('dockTabsHint');
  if (hint) {
    // 右上角还有系统画的窗口按钮，这里只放最短的一行字，避免挤在一起
    hint.textContent = state.dock.enabled ? `${Math.round(state.dock.width)} px` : '';
  }
}

/** 2.1.10 全站抽屉统一互斥：打开任意一个右侧抽屉时自动收起其余抽屉与悬浮菜单，彻底杜绝叠抽屉/遮挡 */
function closeOtherDrawers(except = '') {
  try { closeContextMenu(); } catch { /* ignore */ }
  if (except !== 'audioOut' && studioAudioOutCtl && studioAudioOutCtl.isPopOpen && studioAudioOutCtl.isPopOpen()) {
    try { studioAudioOutCtl.togglePop(false); } catch { /* ignore */ }
  }
  if (except === 'audioOut') {
    try { if (typeof togglePitchPop === 'function') togglePitchPop(false); } catch { /* ignore */ }
    try { if (typeof toggleFadePop === 'function') toggleFadePop(false); } catch { /* ignore */ }
  }
  if (except !== 'ai' && state.ai.open) { try { closeAiPanel(); } catch { /* ignore */ } }
  if (except !== 'fx' && fxOpen) { try { closeFxPanel(); } catch { /* ignore */ } }
  if (except !== 'similar' && similarTargetPath) { try { closeSimilarPanel(); } catch { /* ignore */ } }
  if (except !== 'settings' && state.settingsOpen) { try { closeSettings(); } catch { /* ignore */ } }
  if (except !== 'vst' && typeof vst !== 'undefined' && vst && vst.open) { try { closeVstPanel(); } catch { /* ignore */ } }
  if (except !== 'sampler' && typeof samplerUi !== 'undefined' && samplerUi && samplerUi.open) { try { closeSamplerPanel(); } catch { /* ignore */ } }
  if (except !== 'synth' && typeof synth !== 'undefined' && synth && synth.open) { try { closeSynthPanel(); } catch { /* ignore */ } }
  if (except !== 'basket' && studioWorkflowCtl) { try { studioWorkflowCtl.toggleBasket(false); } catch { /* ignore */ } }
  if (except !== 'ucsHub' && studioUcsHubCtl) { try { studioUcsHubCtl.close(); } catch { /* ignore */ } }
  if (except !== 'info' && state.infoOpen && (document.body.classList.contains('dock-docked') || window.innerWidth <= 960)) {
    try { closeInfoPanel(true); } catch { /* ignore */ }
  }
  if (typeof xyPad !== 'undefined' && xyPad.open) {
    if (except === '' || except === 'settings') { try { xyClose(); } catch { /* ignore */ } }
    else requestAnimationFrame(() => { try { xyLayout(); } catch { /* ignore */ } });
  }
}

/** 面板叠在一起时，切页前把其它抽屉先关掉。 */
function closeOverlays() {
  closeOtherDrawers('');
  try { closeInfoPanel(); } catch { /* ignore */ }
}

function syncDockUI() {
  const d = state.dock;
  const en = $('dockEnabled');
  if (en) en.checked = !!d.enabled;
  for (const b of document.querySelectorAll('#dockEdge .seg-btn')) {
    b.classList.toggle('active', b.dataset.edge === d.edge);
  }
  const w = $('dockWidth');
  if (w) {
    w.value = String(d.width);
    w.disabled = !d.enabled;
  }
  const wv = $('dockWidthVal');
  if (wv) wv.textContent = Math.round(d.width) + 'px';
  const hint = $('dockHint');
  if (hint) {
    hint.textContent = !d.enabled
      ? '未开启'
      : d.hidden
        ? '已收起'
        : '已展开';
  }
  const sh = $('dockScreenHint');
  if (sh) {
    sh.innerHTML = state.dock.shortcut === false
      ? '<strong>Ctrl+Alt+S 被别的程序占用了</strong>，这个组合键在 SoundBin 里不生效，只能用鼠标贴边。'
      : '';
  }
  syncDockTabs();
}

function applyDockMode(m) {
  const d = state.dock;
  const wasEnabled = !!d.enabled;
  if (m) {
    if (typeof m.enabled === 'boolean') d.enabled = m.enabled;
    if (m.edge) d.edge = m.edge === 'left' ? 'left' : 'right';
    if (typeof m.width === 'number' && m.width > 0) d.width = Math.round(m.width);
    if (typeof m.hidden === 'boolean') d.hidden = m.hidden;
  }
  d.docked = !!d.enabled && !d.hidden;
  document.body.classList.toggle('dock-docked', !!d.enabled);
  // 只有窗口真的收成一条（≤80px）才把界面藏起来。
  // 主进程的 hidden 是异步发过来的：拖宽到一半时可能先收到「已收起」，
  // 而窗口还停在半屏宽，这时照 hidden 去藏界面就会得到一整块黑屏。
  const reallyCollapsed = !!d.enabled && !!d.hidden && window.innerWidth <= 80;
  document.body.classList.toggle('dock-collapsed', reallyCollapsed);
  document.body.dataset.dockEdge = d.edge;
  if (d.enabled && state.infoOpen) closeInfoPanel(true);
  if (!!d.enabled !== wasEnabled) {
    // 需求 2：切换时窗口会重新建表面，未重绘的那一帧是空的（看着就像黑屏），
    // 先盖一层和面板同色的底，等尺寸定下来再淡出
    document.body.classList.add('dock-switching');
    clearTimeout(applyDockMode.switchTimer);
    applyDockMode.switchTimer = setTimeout(() => {
      document.body.classList.remove('dock-switching');
    }, 260);
    // 进/出贴边面板时列数不一样（ 4 列 / 11 列），留着旧宽度只会把名字挤没
    state.colWidths = null;
    applyColWidths();
  }
  const strip = $('edgeStrip');
  if (strip) strip.dataset.edge = d.edge;
  syncDockUI();
  if (studioWinModeCtl) studioWinModeCtl.sync();
  // 切换贴边/窗口模式时重算 XY 面板尺寸与位置，避免切到窄贴边后被截掉一半
  if (xyPad.open) {
    xyPad.customPos = null;
    requestAnimationFrame(() => {
      if (!xyPad.open) return;
      xySizeToViewport();
      xySyncPresetUI();
      xyLayout();
      const p = xyPad.pos[xyPad.tab] || { x: 0.5, y: 0.5 };
      xyPlaceDot(p.x, p.y, true);
    });
  }
  syncAiPanelBounds();
  if (typeof window.__sbSyncDeckH === 'function') {
    requestAnimationFrame(window.__sbSyncDeckH);
    setTimeout(window.__sbSyncDeckH, 160);
  }
  // 被拖走了（或被外部关掉）：把偏好也存下来，下次启动别再贴回去
  if (wasEnabled && !d.enabled) scheduleSave();
}

// 兜底自愈：窗口宽度和「收起」状态一旦对不上，立刻按实际宽度纠正。
// （主进程的 hidden 是异步消息，动画被打断时可能和真实尺寸短暂错位）
window.addEventListener('resize', () => {
  if (!state.dock.enabled) return;
  const cls = document.body.classList;
  const narrow = window.innerWidth <= 80;
  if (narrow && state.dock.hidden && !cls.contains('dock-collapsed')) cls.add('dock-collapsed');
  if (!narrow && cls.contains('dock-collapsed')) cls.remove('dock-collapsed');
});

async function dockSet(patch = {}) {
  const d = state.dock;
  if (patch.enabled != null) d.enabled = !!patch.enabled;
  if (patch.edge) d.edge = patch.edge === 'left' ? 'left' : 'right';
  if (patch.width != null) d.width = Math.max(320, Math.round(patch.width));
  syncDockUI();

  let res = null;
  try {
    res = await sb.invoke('dock:set', { enabled: d.enabled, edge: d.edge, width: d.width });
  } catch (err) {
    toast('贴边隐藏设置失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (!res || !res.ok) {
    toast('贴边隐藏设置失败：' + (res && res.error ? res.error : '未知错误'));
    return res;
  }
  applyDockMode({ enabled: d.enabled, edge: d.edge, width: d.width, hidden: false });
  // 从设置里把开关打开后，直接回到音频页；想继续调就点顶上「设置」标签
  if (patch.enabled === true && state.settingsOpen) closeSettings();
  scheduleSave();
  return res;
}

/** 启动时把上次的偏好交给主进程；主进程不存偏好（它只执行），所以这里以清单为准。 */
async function dockRestore() {
  const want = !!state.dock.enabled;
  const wantEdge = state.dock.edge;
  const wantWidth = state.dock.width;
  let st = null;
  try { st = await sb.invoke('dock:state'); } catch { /* ignore */ }
  if (st && typeof st.shortcut === 'boolean') state.dock.shortcut = st.shortcut;
  if (want) {
    // 上次是贴着边的：让主进程按存下来的边和宽度重新贴回去
    await dockSet({ enabled: true, edge: wantEdge, width: wantWidth });
  } else if (st && st.enabled) {
    // 上次已经关掉了，但主进程还贴着边：恢复普通窗口
    await dockSet({ enabled: false });
  } else {
    applyDockMode({ enabled: false, hidden: false });
  }
}

// ===========================================================================
// Agent 语义检索
//
// 两级：先用本地的概念表把整库过一遍（快、离线、可解释），
// 配了接口的话再把前 24 条候选交给模型复核，模型只能从候选里挑。
// ===========================================================================
const AI_LIMIT = 80;

function aiStatus(text, kind = '') {
  const el = $('aiStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-status' + (kind ? ' ' + kind : '');
}

function aiRankMap() {
  if (!state.ai.only || !state.ai.results.length) return null;
  const m = new Map();
  state.ai.results.forEach((r, idx) => m.set(r.item.path, { rank: idx, pct: r.pct }));
  return m;
}

/**
 * 贴边（侧栏）模式下，Agent 检索面板只占列表那一块：
 * 下面的波形条、效果器小块要能继续看见、继续操作（试听 / 修剪 / 拖出）。
 * 宽屏模式下不动它，抽屉照旧从右边盖上来。
 */
function syncAiPanelBounds() {
  const root = document.documentElement;
  if (!root) return;
  if (typeof window.__sbSyncDeckH === 'function') window.__sbSyncDeckH();
  const docked = document.body.classList.contains('dock-docked');
  const wave = $('wavePanel');
  let bottom = 0;
  if (docked && wave) {
    const r = wave.getBoundingClientRect();
    bottom = Math.max(0, Math.round(window.innerHeight - r.top));
  }
  root.style.setProperty('--ai-bottom', bottom + 'px');
}

function openAiPanel() {
  closeOtherDrawers('ai');
  state.ai.open = true;
  $('aiScrim').classList.remove('hidden');
  $('aiPanel').classList.remove('hidden');
  setAiTab(state.ai.tab || 'search');
  renderAiPresets();
  renderAiChips();
  renderAiResults();
  renderAiModelBar();
  renderAiTelemetry();
  syncAiPanelBounds();
  if (!state.ai.offline) {
    if (state.agentCli && state.agentCli.mode === 'cli' && state.agentCli.cliId === 'codebuddy') {
      const hasRich = Array.isArray(state.codebuddyModels) && state.codebuddyModels.some((m) => m && (m.credits || (m.effortOptions && m.effortOptions.length)));
      if (!hasRich) void refreshCodebuddyModels({ forceRefresh: false, silent: true });
    } else if (state.agentCli && state.agentCli.mode === 'api' && state.apiAgentOk) {
      void refreshAiBalance({ silent: true });
    }
  }
  const deepBox = $('aiDeep');
  if (deepBox) deepBox.checked = !!state.ai.deep;
  const keepBox = $('aiKeepLocal');
  if (keepBox) keepBox.checked = !!state.ai.keepLocal;
  const offBox = $('aiOffline');
  if (offBox) offBox.checked = !!state.ai.offline;
  // 每次打开都按 state 重画一遍：图片、画面描述、声音标签都跟着回来
  renderAiImage();
  const q = $('aiQuery');
  if (q && !q.value && state.ai.query) q.value = state.ai.query;
  if (q) q.focus();
}

function closeAiPanel() {
  closeSbSelectMenu();
  closeAiPopMenus(true);
  state.ai.open = false;
  synth.open = false;
  try { synthStop(); } catch { /* 合成没开过就算了 */ }
  $('aiScrim').classList.add('hidden');
  $('aiPanel').classList.add('hidden');
  syncAiPanelBounds();
  if (typeof xyPad !== 'undefined' && xyPad.open) requestAnimationFrame(() => xyLayout());
  const el = document.activeElement;
  if (el && el.closest && el.closest('#aiPanel')) el.blur();
}

function toggleAiPanel() {
  if (state.ai.open) closeAiPanel();
  else openAiPanel();
}

function renderAiPresets(force = false) {
  const box = $('aiPresets');
  if (!box || (!force && box.childElementCount)) return;
  box.textContent = '';
  for (const p of getAiPresets()) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip';
    b.setAttribute('data-i18n-skip', '1');
    b.textContent = p.label;
    b.title = p.text;
    b.addEventListener('click', () => {
      const q = $('aiQuery');
      if (q) q.value = p.text;
      state.ai.query = p.text;
      runAiSearch();
    });
    box.appendChild(b);
  }
}

function renderAiChips() {
  const box = $('aiTags');
  if (!box) return;
  box.textContent = '';
  const parsed = state.ai.parsed;
  if (!parsed) return;
  const add = (text, neg) => {
    const s = document.createElement('span');
    s.className = 'ai-tag' + (neg ? ' neg' : '');
    s.textContent = text;
    box.appendChild(s);
  };
  for (const p of parsed.positive) add(p.concept.label, false);
  for (const n of parsed.negative) add('避开 ' + n.concept.label, true);
  for (const lit of parsed.literals) add(lit, false);
}

// ---------------------------------------------------------------------------
// 参考图：把图缩到 1024 以内再发给模型（原图动辄几 MB，白烧 token）
// ---------------------------------------------------------------------------
const AI_IMAGE_MAX = 1024;

function renderAiImage() {
  const img = state.ai.image;
  const box = $('aiImageBox');
  const thumb = $('aiImageThumb');
  const nameEl = $('aiImageName');
  const btn = $('aiImageBtn');
  if (box) box.classList.toggle('hidden', !img);
  if (thumb) {
    if (img) thumb.src = img.dataUrl;
    else thumb.removeAttribute('src');
  }
  if (nameEl) nameEl.textContent = img ? `${img.name} · ${img.w}×${img.h}` : '';
  if (btn) btn.textContent = img ? '换一张图' : '＋ 导入图片';
  const retry = $('aiImageRetry');
  if (retry) retry.classList.toggle('hidden', !img);
  const info = $('aiImageInfo');
  if (info) {
    const err = state.ai.imageError;
    const scene = state.ai.imageScene;
    info.classList.toggle('err', !!err);
    info.textContent = err ? '这次看图没成功：' + err + '（已退回文字检索）' : scene ? '画面：' + scene : '';
    info.classList.toggle('hidden', !err && !scene);
  }
  renderAiSounds();
}

function renderAiSounds() {
  const box = $('aiSounds');
  if (!box) return;
  box.textContent = '';
  const list = state.ai.sounds || [];
  box.classList.toggle('hidden', !list.length);
  for (const s of list) {
    const span = document.createElement('span');
    span.className = 'ai-sound';
    span.textContent = s;
    box.appendChild(span);
  }
}

function clearAiImage() {
  state.ai.image = null;
  state.ai.imageScene = '';
  state.ai.imageError = '';
  state.ai.sounds = [];
  state.ai.look = null;
  state.ai.forceLook = false;
  renderAiImage();
}

async function shrinkImageFile(file) {
  const bmp = await createImageBitmap(file);
  const scale = Math.min(1, AI_IMAGE_MAX / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const cv = document.createElement('canvas');
  cv.width = w;
  cv.height = h;
  const ctx = cv.getContext('2d');
  ctx.drawImage(bmp, 0, 0, w, h);
  if (bmp.close) bmp.close();
  return { dataUrl: cv.toDataURL('image/jpeg', 0.82), w, h };
}

async function loadAiImage(file) {
  try {
    const shot = await shrinkImageFile(file);
    state.ai.image = { dataUrl: shot.dataUrl, name: file.name, w: shot.w, h: shot.h };
    state.ai.imageScene = '';
    state.ai.imageError = '';
    state.ai.sounds = [];
    state.ai.look = null;
    state.ai.forceLook = false;
    renderAiImage();
    aiStatus('图片已就绪：点「检索」让 Agent 看画面（需求那一栏可以留空）', 'ok');
  } catch (err) {
    toast('这张图读不进来：' + (err && err.message ? err.message : err));
  }
}

function pickAiImage() {
  if (!state.ai.agentOk) {
    aiStatus('图片分析要用到视觉模型：先在设置里填好接口、模型和密钥。', 'err');
    return;
  }
  const input = $('aiImageInput');
  if (input) input.click();
}

/** 让模型看图，产出 {scene, sounds, terms, avoid, note}。 */
async function aiAnalyzeImage(query) {
  const img = state.ai.image;
  if (!img) return { ok: false, error: '还没有图片', scene: '', sounds: [], terms: [], avoid: [], note: '' };
  const ask = async (budget) =>
    sb.invoke('agent:chat', {
      messages: buildImageMessages(query, img.dataUrl),
      role: 'vision',
      temperature: 0.2,
      maxTokens: budget,
      timeoutMs: 120000
    });

  let r = await ask(2600);
  // 带推理的模型偶尔会把预算花在 reasoning 上、content 变空，或者偶发 5xx；
  // 鉴权类错误重试没有意义，别浪费时间
  const authFail = r && !r.ok && (r.status === 401 || r.status === 403);
  if (r && !r.ok && !authFail) {
    aiStatus('看图没成功，再试一次…', 'busy');
    r = await ask(4600);
  }
  if (!r || !r.ok) {
    return { ok: false, error: (r && r.error) || '接口没有返回内容', scene: '', sounds: [], terms: [], avoid: [], note: '' };
  }
  recordAiUsage(r, 'vision');
  const parsed = parseImageReply(r.text);
  if (parsed.error) return { ok: false, error: parsed.error, scene: '', sounds: [], terms: [], avoid: [], note: '' };
  return { ok: true, ...parsed, ms: r.ms };
}

function formatAiWhyText(r) {
  const bits = [];
  if (r.reason) bits.push(r.reason);
  else if (Array.isArray(r.reasons) && r.reasons.length) bits.push(r.reasons.join(' · '));
  if (r.local) bits.push(tr('本地命中'));
  const live = (r.item && state.byPath.get(r.item.path)) || r.item;
  const meta = (live && live.meta) || {};
  if (Number.isFinite(meta.duration) && meta.duration > 0) bits.push(fmtDur(meta.duration));
  if (meta.sampleRate) bits.push((meta.sampleRate / 1000).toFixed(1) + 'k');
  if (meta.channels) bits.push(meta.channels === 1 ? tr('单声道') : meta.channels + ' ch');
  return bits.join(' · ');
}

function patchAiRowMeta(filePath) {
  if (!filePath || state.ai.histView !== 'none') return;
  const box = $('aiResults');
  if (!box) return;
  const rec = (state.ai.results || []).find((r) => r && r.item && r.item.path === filePath);
  if (!rec) return;
  const live = state.byPath.get(filePath);
  if (live) rec.item = live;
  for (const row of box.querySelectorAll('.ai-row')) {
    if (row.dataset.path !== filePath) continue;
    const why = row.querySelector('.ai-why');
    if (why) {
      const txt = formatAiWhyText(rec);
      why.textContent = txt;
      why.classList.toggle('hidden', !txt);
    }
    break;
  }
}

let aiWarmSeq = 0;
let aiWarmStreamTimer = 0;
/**
 * 3.6.1 AI 检索结果自动元数据补齐 + 波形缓存低优预热：
 * - 首批未探测条目走 fast 批量探测（6 条/批），原地补齐时长/采样率/声道，并写入待落盘脏队列；
 * - 同步把前 12 条可见结果的波形峰值静默预热进主进程内存 LRU + 磁盘 .bin 缓存（遇用户点击立刻让路），
 *   点击任意检索结果直接 <3ms 命中缓存秒出波形。
 */
function warmAiResults(rows, { maxProbe = 36, maxPeaks = 12 } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return;
  const mySeq = ++aiWarmSeq;
  const seen = new Set();
  const items = [];
  for (const r of list) {
    if (!r || !r.item || !r.item.path || r.item.missing) continue;
    const live = resolveLiveItem(r.item);
    r.item = live;
    if (seen.has(live.path)) continue;
    seen.add(live.path);
    items.push(live);
  }
  if (!items.length) return;

  const peakPaths = items.slice(0, maxPeaks).filter((it) => !it.peaks).map((it) => it.path);
  if (peakPaths.length) {
    void sb.invoke('audio:peaks-warm', { paths: peakPaths, maxFiles: maxPeaks }).catch(() => {});
  }

  const todo = [];
  for (const it of items.slice(0, maxProbe)) {
    const hasMeta = !!(it.meta && Number(it.meta.duration) > 0 && Number(it.meta.sampleRate) > 0);
    if (hasMeta || it.analysis === 'failed' || it.analysis === 'loading') continue;
    todo.push(it);
  }
  if (!todo.length) return;

  const CHUNK = (state.perf && state.perf.lowSpec) ? 4 : 6;
  void (async () => {
    let dirty = 0;
    for (let off = 0; off < todo.length; off += CHUNK) {
      if (mySeq !== aiWarmSeq) return;
      const slice = todo.slice(off, off + CHUNK);
      const paths = slice.map((x) => x.path);
      let results = null;
      try {
        results = await sb.invoke('audio:probe-batch', { paths, fast: true });
      } catch {
        continue;
      }
      if (mySeq !== aiWarmSeq) return;
      for (let i = 0; i < slice.length; i++) {
        const orig = slice[i];
        const live = state.byPath.get(orig.path) || orig;
        const targets = live !== orig ? [orig, live] : [orig];
        const res = Array.isArray(results) ? results[i] : null;
        if (!res || res.ok === false) {
          if (res && res.reason === 'missing') {
            for (const t of targets) t.missing = true;
          }
          continue;
        }
        for (const t of targets) {
          t.meta = { ...(t.meta || {}), ...(res.meta || {}) };
          if (res.meta) {
            if (Number(res.meta.size) > 0) t.size = Number(res.meta.size);
            if (Number(res.meta.mtimeMs) > 0) t.mtimeMs = Number(res.meta.mtimeMs);
            if (res.meta.audioSig) t.audioSig = res.meta.audioSig;
          }
          if (res.playPath && res.playPath !== t.path) {
            t.transcodePath = res.playPath;
            if (!isUserRenderedPath(t, t.playPath)) t.playPath = res.playPath;
          }
          t.needsTranscode = !!res.needsTranscode || /\.(aif|aiff|aifc)$/i.test(t.path || '');
          t.analysis = 'ready';
          t._probeRetries = 0;
          rebuildHaystack(t);
        }
        pendingDirtyPaths.add(live.path);
        pendingDirtyItems.set(live.path, live);
        dirty++;
        patchAiRowMeta(live.path);
        if (state.currentPath === live.path) refreshWaveIfCurrent(live);
      }
    }
    if (dirty > 0 && state.megaMode) scheduleSave();
  })();
}

function renderAiResults() {
  const box = $('aiResults');
  if (!box) return;
  // 历史 / 已保存列表正开着时别被「重新渲染结果」顶掉（切回来时 renderAiList 会自己调这里）
  if (state.ai.histView !== 'none') return;
  box.textContent = '';
  const list = state.ai.results;

  const count = $('aiCount');
  if (count) count.textContent = list.length ? String(list.length) : '';
  const handoff = $('aiHandoffBar');
  if (handoff) handoff.classList.toggle('hidden', !list.length);

  // 「补齐缺失的」按钮：只在结果里有「库里缺失」的条目时出现
  const missBtn = $('aiGenMissing');
  if (missBtn) {
    const miss = list.filter((r) => r.item && r.item.missing).length;
    missBtn.classList.toggle('hidden', !miss);
    if (miss) missBtn.textContent = '补齐缺失的（' + Math.min(4, miss) + '）';
  }

  if (!list.length) {
    if (typeof setAiControlsFolded === 'function') setAiControlsFolded(false);
    const p = document.createElement('div');
    p.className = 'ai-empty';
    p.textContent = state.ai.parsed
      ? '没有匹配的素材。'
      : '写一句话，回车检索。';
    box.appendChild(p);
    return;
  }
  // 2.9.0 检索出结果后自动折叠上方条件区，首屏直接看见结果列表（随时可点「展开筛选 ▾」）
  if (typeof setAiControlsFolded === 'function' && !state.ai.userExpanded) {
    setAiControlsFolded(true);
  }

  list.forEach((r, i) => {
    const liveItem = resolveLiveItem(r.item);
    r.item = liveItem;
    const row = document.createElement('div');
    row.className = 'ai-row';
    row.dataset.path = liveItem.path;
    row.draggable = true;
    if (liveItem.path === state.currentPath) row.classList.add('active');
    row.title = liveItem.path + '\n点一下试听 / 修剪，直接拖到 DAW 就是这条素材';

    const rank = document.createElement('div');
    rank.className = 'ai-rank';
    rank.textContent = String(i + 1);

    const main = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'ai-name';
    name.setAttribute('data-i18n-skip', '1');
    name.textContent = liveItem.name;
    const aiEditInfo = getItemEditInfo(liveItem);
    if (aiEditInfo.modified) {
      const eb = document.createElement('span');
      eb.className = 'badge-trim badge-side-edited';
      eb.textContent = aiEditInfo.label;
      eb.title = aiEditInfo.title;
      name.appendChild(eb);
    }
    const why = document.createElement('div');
    why.className = 'ai-why';
    const whyTxt = formatAiWhyText(r);
    why.textContent = whyTxt;
    if (!whyTxt) why.classList.add('hidden');
    main.appendChild(name);
    main.appendChild(why);

    const score = document.createElement('div');
    score.className = 'ai-score';
    score.textContent = r.pct + '%';

    const addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'icon-btn tiny ai-add-btn';
    addBtn.textContent = '＋';
    addBtn.title = '加入 Sound Basket 收集篮';
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (studioWorkflowCtl) studioWorkflowCtl.addItems([resolveLiveItem(r.item)]);
    });

    const tail = document.createElement('div');
    tail.className = 'ai-row-tail';
    tail.append(score, addBtn);

    row.appendChild(rank);
    row.appendChild(main);
    row.appendChild(tail);
    row.addEventListener('click', () => {
      for (const el of box.querySelectorAll('.ai-row.active')) el.classList.remove('active');
      row.classList.add('active');
      const cur = resolveLiveItem(r.item);
      r.item = cur;
      selectItem(cur, { play: true });
    });
    box.appendChild(row);
  });
}

function currentAiTarget() {
  const it = state.byPath.get(state.currentPath);
  return it ? it.name : '';
}

// ---------------------------------------------------------------------------
// 检索记录：两种东西，分开存
//   history —— 每次检索完自动记一条（不用点按钮），解决「刚才那句我要什么来着」
//   saved   —— 手动点「保存」才记，解决「这几句是我常用的」
// 都只存需求 + 路径 + 分数 + 理由，恢复时按 path 从 state.byPath 取。
// ---------------------------------------------------------------------------
const AI_HISTORY_MAX = 60;
const AI_SAVED_MAX = 40;

function fmtHistoryWhen(ts) {
  const d = new Date(Number(ts) || Date.now());
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function aiHistorySnapshot() {
  const input = $('aiQuery');
  const q = String((input && input.value) || state.ai.query || '').trim();
  return {
    id: 'h' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5),
    q,
    at: Date.now(),
    mode: state.ai.agentOk && !state.ai.offline ? 'agent' : 'local',
    count: state.ai.results.length,
    scene: state.ai.imageScene || '',
    // 存 120 条：列表最多也就看这么多，再多的恢复时也用不上
    results: state.ai.results.slice(0, 120).map((r) => ({
      path: r.item.path,
      pct: Number(r.pct) || 0,
      reason: r.reason || ''
    }))
  };
}

/** 同一句需求的旧记录先摘掉，再插到最前面（两种列表都这么去重）。 */
function pushAiEntry(list, snap, max) {
  const at = list.findIndex((h) => h.q === snap.q);
  if (at >= 0) list.splice(at, 1);
  list.unshift(snap);
  if (list.length > max) list.length = max;
  return snap;
}

/** 自动记录：每次检索结束时调用，不需要用户做任何事。 */
function recordAiHistory() {
  const snap = aiHistorySnapshot();
  if (!snap.q || !snap.results.length) return null;   // 没结果不记账，免得历史里全是空壳
  pushAiEntry(state.ai.history, snap, AI_HISTORY_MAX);
  if (state.ai.histView === 'history') renderAiList();
  scheduleSave();
  return snap;
}

/** 手动保存：只有点「保存」才会进这个列表。 */
function saveAiCurrent(silent) {
  if (!state.ai.results.length) {
    if (!silent) toast('这次还没有结果，先检索再保存');
    return null;
  }
  const snap = aiHistorySnapshot();
  if (!snap.q) snap.q = '（未命名的检索）';
  pushAiEntry(state.ai.saved, snap, AI_SAVED_MAX);
  if (state.ai.histView === 'saved') renderAiList();
  scheduleSave();
  if (!silent) toast(`已保存这次检索（共 ${state.ai.saved.length} 条）`);
  return snap;
}

function aiListOf(kind) {
  return kind === 'saved' ? state.ai.saved : state.ai.history;
}

function deleteAiEntry(kind, id) {
  const list = aiListOf(kind);
  const at = list.findIndex((h) => h.id === id);
  if (at < 0) return;
  list.splice(at, 1);
  renderAiList();
  scheduleSave();
}

function clearAiList(kind) {
  const list = aiListOf(kind);
  if (!list.length) return;
  list.length = 0;
  renderAiList();
  scheduleSave();
  toast(kind === 'saved' ? '已清空「已保存」' : '检索历史已清空');
}

async function restoreAiEntry(h) {
  if (!h) return;
  if (state.megaMode && Array.isArray(h.results) && h.results.length) {
    await hydratePathsFromDb(h.results.map((r) => r && r.path).filter(Boolean)).catch(() => {});
  }
  const rows = [];
  let lost = 0;
  for (const r of (h.results || [])) {
    const it = state.byPath.get(r.path);
    if (!it) {
      lost++;
      continue;
    }
    rows.push({ item: it, score: (Number(r.pct) || 0) / 100, pct: Number(r.pct) || 0, reason: r.reason || '' });
  }
  const input = $('aiQuery');
  if (input) input.value = h.q;
  state.ai.query = h.q;
  state.ai.results = rows;
  state.ai.histView = 'none';
  renderAiChips();
  renderAiResults();
  if (rows.length) warmAiResults(rows);
  const tail = lost ? `，${lost} 条已不在库里` : '';
  if (rows.length) {
    aiStatus(`回到 ${fmtHistoryWhen(h.at)} 的检索：${h.q} · ${rows.length} 条${tail}`, 'ok');
  } else {
    aiStatus(`这条记录里的素材现在都找不到了${tail}`, 'err');
  }
}

/** 画「历史 / 已保存」列表；两个列表长得一样，只是标题与提示不同。 */
function renderAiList() {
  const box = $('aiResults');
  if (!box) return;
  const kind = state.ai.histView;
  if (kind !== 'history' && kind !== 'saved') {
    renderAiResults();
    return;
  }
  const handoff = $('aiHandoffBar');
  if (handoff) handoff.classList.add('hidden');
  box.textContent = '';
  const list = aiListOf(kind);
  const head = document.createElement('div');
  head.className = 'ai-hist-head';
  const n = list.length;
  const headTxt = document.createElement('span');
  headTxt.className = 'ai-hist-title';
  headTxt.textContent = kind === 'saved'
    ? (n ? `已保存（${n} 条，点一条就回到那次的搜索结果）` : '还没有保存过检索。检索完点「保存」就会存到这里。')
    : (n ? `检索历史（${n} 条，每次检索自动记，点一条回到那次的结果）` : '还没有检索过。检索一次就会自动记在这里。');
  head.appendChild(headTxt);
  box.appendChild(head);
  if (n) {
    const clearBtn = document.createElement('button');
    clearBtn.type = 'button';
    clearBtn.className = 'btn ghost mini ai-hist-clear';
    clearBtn.textContent = '清空';
    clearBtn.addEventListener('click', () => clearAiList(kind));
    head.appendChild(clearBtn);
  }
  const tabBar = $('aiTags');
  if (tabBar) tabBar.textContent = '';
  if (!n) return;
  for (const h of list) {
    const row = document.createElement('div');
    row.className = 'ai-hist-row';
    row.dataset.id = h.id;

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'ai-hist-main';
    const qText = String(h.q || '').trim() || (h.scene ? `[${tr('看图')}] ${h.scene}` : tr('（未命名的检索）'));
    main.title = qText + (h.scene && h.q ? `\n${tr('画面描述')}：${h.scene}` : '');
    const q = document.createElement('span');
    q.className = 'ai-hist-q';
    q.setAttribute('data-i18n-skip', '1');
    q.textContent = qText;
    const meta = document.createElement('span');
    meta.className = 'ai-hist-meta';
    const timeEl = document.createElement('span');
    timeEl.className = 'ai-hist-time mono';
    timeEl.setAttribute('data-i18n-skip', '1');
    timeEl.textContent = fmtHistoryWhen(h.at);
    const infoEl = document.createElement('span');
    infoEl.className = 'ai-hist-info';
    infoEl.textContent = `· ${h.mode === 'agent' ? 'Agent' : tr('本地')} · ${h.count} ${tr('条')}`;
    meta.appendChild(timeEl);
    meta.appendChild(infoEl);
    if (h.scene) {
      const badge = document.createElement('span');
      badge.className = 'ai-hist-badge';
      badge.textContent = tr('看图');
      meta.appendChild(badge);
    }
    main.appendChild(q);
    main.appendChild(meta);
    main.addEventListener('click', () => { void restoreAiEntry(h); });
    row.appendChild(main);

    const del = document.createElement('button');
    del.type = 'button';
    del.className = 'ai-hist-del';
    del.title = kind === 'saved' ? '从「已保存」里删掉这条' : '从历史里删掉这条';
    del.textContent = '\u00d7';
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteAiEntry(kind, h.id);
    });
    row.appendChild(del);
    box.appendChild(row);
  }
}

function toggleAiList(view) {
  state.ai.histView = state.ai.histView === view ? 'none' : view;
  renderAiList();
}

// 交给模型终排的候选上限（再多 token 就不划算了）
const AI_TERM_LIMIT = 240;
// 全库扫描：每段条数 / 最多看多少条 / 并发几段
const AI_SCAN_CHUNK = 900;
const AI_SCAN_MAX = 12000;
const AI_SCAN_PARALLEL = 3;

/**
 * 素材库的「库」是哪一层：把所有素材目录的公共前缀去掉以后的第一段。
 * 真实资料库里这正好是 `E:\声音\071 Cyber Weapons` 这种音效包名，
 * 拿它来按库统计「这一库是不是全是爆炸/尖叫」最省事。
 */
let libPrefixCache = { n: -1, prefix: '' };

function libraryPrefix() {
  if (libPrefixCache.n === state.items.length) return libPrefixCache.prefix;
  let prefix = '';
  const dirs = [];
  for (const it of state.items) if (it.dir) dirs.push(it.dir);
  if (dirs.length) {
    const first = dirs[0].split('\\');
    let depth = first.length;
    for (const d of dirs) {
      const p = d.split('\\');
      let k = 0;
      const lim = Math.min(depth, p.length);
      while (k < lim && p[k].toLowerCase() === first[k].toLowerCase()) k++;
      depth = Math.min(depth, k);
      if (!depth) break;
    }
    prefix = first.slice(0, depth).join('\\');
  }
  libPrefixCache = { n: state.items.length, prefix };
  return prefix;
}

function libraryKeyOf(it) {
  const dir = (it && it.dir) || '';
  if (!dir) return '';
  const prefix = libraryPrefix();
  const rest = prefix && dir.toLowerCase().startsWith(prefix.toLowerCase())
    ? dir.slice(prefix.length).replace(/^\\+/, '')
    : dir.replace(/^[a-z]:\\/i, '');
  const first = rest.split('\\')[0];
  return first || rest || dir;
}

/** 把「这次跳过了多少条、因为哪几类」写进面板里的一行小字。 */
function renderAiPrune(note) {
  const el = $('aiPrune');
  if (!el) return;
  const text = note || '';
  el.textContent = text;
  el.classList.toggle('hidden', !text);
}

/** 3.5.0 把候选行交给模型流式终排（SSE + 短序号 NDJSON）：出一条立即推一条到列表，总耗时砍半，失败返回 null（调用方回退本地顺序）。 */
async function aiRankRows(rows, headText, opts = {}) {
  if (!state.ai.agentOk || !rows.length) return null;
  const sel = currentAiTarget();
  const target = sel && rows.some((r) => String(r[1] || '') === sel) ? sel : '';
  const candItems = Array.isArray(opts.localRows) ? opts.localRows.map((x) => x && x.item).filter(Boolean) : [];
  const poolMap = new Map();
  for (const it of candItems) if (it && it.path) poolMap.set(it.path, it);
  for (const it of state.byPath.values()) if (it && it.path && !poolMap.has(it.path)) poolMap.set(it.path, it);
  for (const it of state.items) if (it && it.path && !poolMap.has(it.path)) poolMap.set(it.path, it);
  const fullPool = [...poolMap.values()];

  const maxPicks = Math.max(12, Math.min(100, Number(opts.maxPicks) || getAiResultLimit()));
  const messages = buildStreamRankMessages(state.ai.query, rows, { target, ucsCatIds: opts.ucsCatIds, maxPicks, vision: opts.vision || null });
  const onPick = typeof opts.onPick === 'function' ? opts.onPick : null;
  aiStatus(headText || '✦ AI 正在实时筛选最匹配素材（出一条显一条）…', 'busy');

  const streamId = `s_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const livePicked = [];
  const liveSeen = new Set();
  let liveNote = '';
  let lineBuf = '';
  let inThink = false;

  const consumeLine = (rawLine) => {
    const parsedLine = parseStreamRankLine(rawLine);
    if (!parsedLine) return;
    if (parsedLine.kind === 'note') {
      if (parsedLine.note) liveNote = parsedLine.note;
      return;
    }
    const resolved = resolvePicks([parsedLine], fullPool, candItems);
    if (!resolved.length) return;
    const hit = resolved[0];
    if (!hit || !hit.item || liveSeen.has(hit.item.path)) return;
    liveSeen.add(hit.item.path);
    livePicked.push(hit);
    if (onPick) onPick(livePicked.slice());
    aiStatus(`✦ AI 已实时检出 ${livePicked.length} 条匹配素材，继续筛选中…`, 'busy');
  };

  const unsub = sb.on('agent:stream-chunk', (ev) => {
    if (!ev || ev.streamId !== streamId) return;
    const delta = typeof ev.delta === 'string' ? ev.delta : '';
    if (delta) {
      lineBuf += delta;
      // 跳过推理模型 <think>...</think> 段落，避免干扰 NDJSON 逐行解析
      for (;;) {
        if (inThink) {
          const endIdx = lineBuf.indexOf('</think>');
          if (endIdx < 0) return;
          lineBuf = lineBuf.slice(endIdx + 8);
          inThink = false;
        }
        const startIdx = lineBuf.indexOf('<think>');
        if (startIdx >= 0) {
          const before = lineBuf.slice(0, startIdx);
          for (const ln of before.split(/\r?\n/)) consumeLine(ln);
          lineBuf = lineBuf.slice(startIdx + 7);
          inThink = true;
          continue;
        }
        break;
      }
      let nl;
      while ((nl = lineBuf.indexOf('\n')) >= 0) {
        const ln = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        consumeLine(ln);
      }
    }
    if (ev.done && lineBuf.trim() && !inThink) {
      consumeLine(lineBuf);
      lineBuf = '';
    }
  });

  const tokBudget = Math.min(4800, 1400 + maxPicks * 45);
  let r;
  try {
    r = await sb.invoke('agent:chat-stream', { streamId, messages, role: 'rank', temperature: 0.2, maxTokens: tokBudget });
    if (r && !r.ok && /空内容/.test(String(r.error))) {
      aiStatus('模型把预算花在推理上了，加大预算再试一次…', 'busy');
      r = await sb.invoke('agent:chat', { messages, role: 'rank', temperature: 0.2, maxTokens: Math.min(6000, tokBudget + 1600) });
    }
  } catch (err) {
    aiStatus('Agent 请求失败，已用本地结果：' + (err && err.message ? err.message : err), 'err');
    return null;
  } finally {
    if (typeof unsub === 'function') unsub();
  }
  if (!r || !r.ok) {
    aiStatus('Agent 不可用，已用本地结果：' + (r && r.error ? String(r.error).slice(0, 160) : '未知错误'), 'err');
    return null;
  }
  recordAiUsage(r, 'rank');

  // 兜底把未触发换行的整包文本再扫一遍（兼顾非流式回退或标准 JSON 阵列的模型）
  const parsed = parseStreamRankFull(r.text);
  const fullResolved = resolvePicks(parsed.picks || [], fullPool, candItems);
  for (const hit of fullResolved) {
    if (!hit || !hit.item || liveSeen.has(hit.item.path)) continue;
    liveSeen.add(hit.item.path);
    livePicked.push(hit);
  }
  const finalNote = parsed.note || liveNote || '';
  if (!livePicked.length) {
    if (!(parsed.picks && parsed.picks.length)) {
      aiStatus(
        finalNote
          ? `AI 认为当前候选中无高度匹配（${finalNote}），已展示本地初筛`
          : 'AI 认为当前候选中暂无高度匹配素材，已展示本地初筛供参考',
        'muted'
      );
    } else {
      aiStatus(
        `Agent 回了 ${parsed.picks.length} 条，但路径未匹配到库内素材，已保留本地初筛`,
        'err'
      );
    }
    return null;
  }
  livePicked.sort((a, b) => (b.score || 0) - (a.score || 0));
  return { picked: livePicked, note: finalNote };
}

function getAiResultLimit() {
  const sel = $('aiLimitSelect');
  const raw = sel ? Number(sel.value) : Number(state.ai.limit);
  return Number.isFinite(raw) ? Math.max(12, Math.min(100, raw)) : 36;
}

/** 3.6.0 统计用户当前真实库目录清单（支持按需求双语关键词优先置顶相关中英文小目录） */
function buildLibraryCatalog(items, maxDirs = 100, hintTerms = []) {
  const counts = new Map();
  for (const it of (items || [])) {
    if (!it || it.missing) continue;
    const key = libraryKeyOf(it) || (it.dir ? it.dir.split(/[\\/]/).filter(Boolean).slice(-1)[0] : '');
    if (!key) continue;
    counts.set(key, (counts.get(key) || 0) + 1);
    const tail = it.dir ? it.dir.split(/[\\/]/).filter(Boolean).slice(-1)[0] : '';
    if (tail && tail !== key && tail.length >= 2) {
      const subKey = `${key} / ${tail}`;
      counts.set(subKey, (counts.get(subKey) || 0) + 1);
    }
  }
  const toks = [...new Set((hintTerms || []).map((t) => String(t || '').trim().toLowerCase()).filter((t) => t.length >= 2))].slice(0, 48);
  const matched = [];
  const rest = [];
  for (const [name, count] of counts.entries()) {
    const lo = name.toLowerCase();
    let sc = 0;
    let hits = 0;
    for (const tk of toks) {
      if (lo.includes(tk)) { sc += tk.length >= 3 ? 3.5 : 2.2; hits++; }
    }
    if (hits >= 2) sc += hits * 2;
    if (sc > 0) matched.push({ name, count, sc });
    else rest.push({ name, count, sc: 0 });
  }
  matched.sort((a, b) => b.sc - a.sc || b.count - a.count);
  rest.sort((a, b) => b.count - a.count);
  const mQuota = Math.min(matched.length, Math.max(40, Math.ceil(maxDirs * 0.7)));
  return matched.slice(0, mQuota).concat(rest.slice(0, Math.max(0, maxDirs - mQuota))).map(({ name, count }) => ({ name, count }));
}

function itemMatchesTargetLibs(it, targetLibs) {
  if (!it || !Array.isArray(targetLibs) || !targetLibs.length) return false;
  const lk = (libraryKeyOf(it) || '').toLowerCase();
  const dirLo = String(it.dir || '').toLowerCase();
  for (const raw of targetLibs) {
    const t = String(raw || '').trim().toLowerCase();
    if (!t) continue;
    const segs = t.split(/\s*\/\s*/).filter(Boolean);
    if (segs.length >= 2) {
      if (dirLo.includes(segs[0]) && dirLo.includes(segs[1])) return true;
    } else if (lk === t || lk.includes(t) || dirLo.includes(t)) {
      return true;
    }
  }
  return false;
}

/**
 * 第一步：让模型结合「真实目录清单（按需求优先筛出全部相关中英文目录）+ 官方 UCS v8.2.1 表」智能选库路由 + 拆解关键词 + 声学画像。
 */
async function aiExpandQuery(queryOverride, { silent = false } = {}) {
  if (!state.ai.agentOk) return null;
  const q = queryOverride || state.ai.query;
  if (!silent) aiStatus('✦ AI 正在分析需求并挑选相关音效库…', 'busy');
  const ucsHints = searchUcs(q, 26);
  const prePlan = q ? parseOfflineQuery(q, { smart: true }) : null;
  const preTokens = [];
  for (const g of (prePlan?.groups || [])) for (const a of (g.alts || [])) preTokens.push(a);
  for (const u of ucsHints.slice(0, 8)) {
    if (u.cat) preTokens.push(u.cat);
    if (u.sub) preTokens.push(u.sub);
    if (u.catZh) preTokens.push(u.catZh);
    if (u.subZh) preTokens.push(u.subZh);
  }
  let libCatalog = [];
  if (state.megaMode) {
    const catRes = await sb.invoke('library:sample-catalog', { maxDirs: 100, query: q, terms: preTokens }).catch(() => null);
    if (catRes && catRes.ok && Array.isArray(catRes.dirs)) {
      const seen = new Map();
      for (const row of catRes.dirs) {
        const segs = String(row.dir || '').split(/[\\/]/).filter(Boolean);
        const tail = segs[segs.length - 1] || '';
        const parent = segs.length >= 2 ? segs[segs.length - 2] : tail;
        const key = parent && tail && parent !== tail ? `${parent} / ${tail}` : tail;
        if (!key) continue;
        const prev = seen.get(key);
        if (prev) {
          prev.count += (Number(row.count) || 0);
          prev.matched = prev.matched || !!row.matched;
        } else {
          seen.set(key, { name: key, count: Number(row.count) || 0, matched: !!row.matched });
        }
      }
      libCatalog = [...seen.values()].slice(0, 100);
    }
  }
  if (!libCatalog.length) {
    libCatalog = buildLibraryCatalog(state.items, 100, preTokens);
  }
  let r;
  try {
    r = await sb.invoke('agent:chat', { messages: buildExpandMessages(q, ucsHints, libCatalog), role: 'expand', temperature: 0.2, maxTokens: 1800 });
  } catch (err) {
    if (!silent) aiStatus('AI 请求异常，已退回本地检索：' + (err?.message || err), 'err');
    return { _error: String(err?.message || err) };
  }
  if (!r || !r.ok) {
    if (!silent) aiStatus('AI 接口返回错误，已退回本地检索：' + (r?.error || '未知错误'), 'err');
    return { _error: String(r?.error || 'agent-error') };
  }
  recordAiUsage(r, 'expand');
  const parsed = parseExpandReply(r.text);
  if (parsed.error) {
    if (!silent) aiStatus('AI 拆词解析失败，已退回本地检索：' + parsed.error, 'err');
    return { _error: parsed.error };
  }
  parsed.ucsCatIds = (parsed.ucsCatIds || []).map((c) => getUcsEntry(c)?.id).filter(Boolean);
  if (!parsed.terms.length && !parsed.avoid.length && !parsed.where.length && !parsed.keywords.length && !parsed.ucsCatIds.length && !parsed.targetLibs.length) {
    return null;
  }
  return parsed;
}

/** 2.1.7 AI + 官方 UCS v8.2.1 批量精准归类（严禁表外编码，离线自动回退本地表匹配） */
async function aiClassifyItemsUcs(items) {
  const list = Array.isArray(items) ? items : [];
  const out = new Map();
  if (!list.length) return out;
  const useAgent = !!(state.ai.agentOk && !state.ai.offline);
  const candSet = new Map();
  for (const it of list.slice(0, 40)) {
    const bag = `${it.name || ''} ${(it.dir || '').split(/[\\/]/).slice(-2).join(' ')}`.replace(/[0-9_.()[\]【】\-]+/g, ' ');
    for (const u of searchUcs(bag, 6)) candSet.set(u.id, u);
  }
  if (useAgent && candSet.size > 0) {
    try {
      const msgs = buildUcsClassifyMessages(list, [...candSet.values()]);
      const r = await sb.invoke('agent:chat', { messages: msgs, role: 'rank', temperature: 0.1, maxTokens: 1400 });
      if (r && r.ok) {
        const picked = parseUcsClassifyReply(r.text);
        for (const p of picked) {
          const it = list[Number(p.i)];
          const entry = getUcsEntry(p.catId);
          if (it && entry) out.set(it.path, entry.id);
        }
      }
    } catch { /* fallback below */ }
  }
  for (const it of list) {
    if (!out.has(it.path)) {
      const sug = suggestUcsForItem(it);
      if (sug) out.set(it.path, sug.id);
    }
  }
  return out;
}

function aiHayOf(it) {
  if (it._aiHay) return it._aiHay;
  const ucs = it.ucs ? [it.ucs.catId, it.ucs.category, it.ucs.sub, it.ucs.catZh, it.ucs.subZh, it.ucs.desc].filter(Boolean).join(' ') : '';
  const tags = it.meta?.tags ? Object.values(it.meta.tags).slice(0, 6).join(' ') : '';
  const raw = [it.name || '', it.dir || '', ucs, tags, it.notes || ''].join(' ').toLowerCase();
  const hay = raw.replace(/[_\-/\\()[\]【】.]+/g, ' ');
  it._aiHay = hay;
  return hay;
}

const CJK_CORE_1 = /^[\u4e00-\u9fff]$/;
function matchWordInHay(hay, w) {
  if (!w) return false;
  if (hay.includes(w)) return true;
  if (w.includes(' ')) {
    const parts = w.split(/\s+/).filter((p) => p.length >= 2);
    if (parts.length > 1 && parts.every((p) => hay.includes(p))) return true;
  }
  return false;
}

function aiRecallByHints(pool, expand, maxLimit = 220) {
  const norm = (arr) => [...new Set((Array.isArray(arr) ? arr : [])
    .map((w) => String(w || '').trim().toLowerCase())
    .filter((w) => w.length >= 2 || CJK_CORE_1.test(w)))];
  const kws = norm([...(expand?.keywords || []), ...(expand?.terms || []).slice(0, 24)]);
  const wheres = norm(expand?.where);
  const avoid = norm(expand?.avoid);
  const targetLibs = Array.isArray(expand?.targetLibs) ? expand.targetLibs : [];
  const ucsSet = new Set((Array.isArray(expand?.ucsCatIds) ? expand.ucsCatIds : []).map((u) => String(u || '').toUpperCase()).filter(Boolean));
  if (!kws.length && !wheres.length && !targetLibs.length && !ucsSet.size) return [];
  const out = [];
  for (const it of pool) {
    if (!it || it.missing) continue;
    const hay = aiHayOf(it);
    if (avoid.length && avoid.some((w) => matchWordInHay(hay, w))) continue;
    const inTarget = targetLibs.length ? itemMatchesTargetLibs(it, targetLibs) : false;
    const kwHit = kws.filter((w) => matchWordInHay(hay, w));
    const whHit = wheres.filter((w) => matchWordInHay(hay, w));
    const itemUcs = String(it.ucsCatId || it.ucs?.catId || '').toUpperCase();
    const ucsHit = !!(itemUcs && ucsSet.size && (ucsSet.has(itemUcs) || [...ucsSet].some((u) => itemUcs.startsWith(u))));
    if (!kwHit.length && !whHit.length && !inTarget && !ucsHit) continue;
    let score = 0;
    const why = [];
    if (kwHit.length) {
      score = Math.min(0.94, 0.50 + 0.11 * Math.min(4, kwHit.length));
      why.push('命中 ' + kwHit.slice(0, 3).join('/'));
    }
    if (whHit.length) {
      score = Math.max(score, Math.min(0.80, 0.34 + 0.09 * Math.min(3, whHit.length)));
      if (!kwHit.length) why.push('范围 ' + whHit.slice(0, 2).join('/'));
    }
    if (ucsHit) {
      score = Math.min(0.98, Math.max(score + 0.12, 0.54));
      why.push('UCS:' + itemUcs);
    }
    if (inTarget) {
      score = kwHit.length || whHit.length || ucsHit ? Math.min(0.99, score + 0.15) : 0.34;
      why.unshift('AI选库命中');
    }
    out.push({ item: it, score, inTarget, ucsHit, why: why.join(' · ') });
  }
  out.sort((a, b) => b.score - a.score || (b.inTarget - a.inTarget) || (b.ucsHit - a.ucsHit) || String(a.item.name).localeCompare(String(b.item.name)));
  return out.slice(0, maxLimit).map((h) => ({
    item: h.item,
    score: h.score,
    pct: Math.max(1, Math.min(99, Math.round(h.score * 100))),
    reason: h.why || 'AI 语义召回'
  }));
}

/**
 * 第三步（可选）：全库扫描。把整库的「名字 + 分类」分段发给模型逐段点名，
 * 这样即使本地一个词都没命中，也能靠模型自己把素材找出来。
 */
async function aiDeepScan(query, onProgress, chunkSize = AI_SCAN_CHUNK, pool = state.items, extraOpts = {}) {
  const total = Math.min(pool.length, AI_SCAN_MAX);
  const step = Math.max(20, Math.floor(chunkSize));
  const jobs = [];
  for (let s = 0; s < total; s += step) {
    jobs.push({ start: s, count: Math.min(step, total - s) });
  }
  const found = new Map();
  let scanned = 0;
  let failed = 0;
  let next = 0;

  const worker = async () => {
    for (;;) {
      const slot = next++;
      if (slot >= jobs.length) return;
      const job = jobs[slot];
      const payload = buildScanMessages(query, pool, { ...job, vision: extraOpts.vision || null });
      let r = null;
      try {
        r = await sb.invoke('agent:chat', { messages: payload.messages, role: 'rank', temperature: 0.2, maxTokens: 2000 });
      } catch {
        r = null;
      }
      scanned += payload.count;
      if (!r || !r.ok) {
        failed++;
      } else {
        recordAiUsage(r, 'scan');
        const parsed = parseScanReply(r.text);
        for (const p of parsed.picks) {
          const it = pool[payload.start + p.i];
          if (!it) continue;
          const prev = found.get(it.path);
          if (!prev || prev.score < p.score) {
            found.set(it.path, { item: it, score: p.score / 100, pct: Math.round(p.score), reason: p.reason, reasons: p.reason ? [p.reason] : [], agent: true });
          }
        }
      }
      if (onProgress) onProgress(scanned, total, failed);
    }
  };

  await Promise.all(Array.from({ length: Math.min(AI_SCAN_PARALLEL, jobs.length) }, worker));
  return { found: [...found.values()].sort((a, b) => b.score - a.score), scanned, failed, total };
}

/** 2.1.9 为独立「UCS 智能整理导出」工作台按需求全库收集所有匹配音频（与 AI 试听检索完全解耦） */
async function aiGatherMatchingTracks(query, { maxResults = 300, onStatus } = {}) {
  const q = String(query || '').trim();
  if (!q) return { items: [], ucsMap: new Map(), note: '请先输入整理需求' };
  const say = (m) => { if (typeof onStatus === 'function') onStatus(m); };
  if (!state.ai.offline && !state.ai.agentOk) await loadAgentConfig().catch(() => {});
  const useAgent = !!(state.ai.agentOk && !state.ai.offline);

  let expand = null;
  if (useAgent) {
    say('✦ AI 正在分析需求并定位相关音效库…');
    const ex = await aiExpandQuery(q, { silent: true });
    if (ex && !ex._error) expand = ex;
  }
  const ucsIds = (expand?.ucsCatIds?.length ? expand.ucsCatIds : searchUcs(q, 5).map((u) => u.id));
  const ucsExtra = expandTermsFromCatIds(ucsIds, 28);
  const terms = [...new Set([...(expand?.terms || []), ...ucsExtra])].slice(0, 60);
  const avoid = expand?.avoid || [];

  say(`正在全库筛选匹配音频${expand?.targetLibs?.length ? `（重点库：${expand.targetLibs.slice(0, 3).join('、')}）` : ''}…`);
  let ucsPool = state.items;
  if (state.megaMode) {
    const offPlan = parseOfflineQuery(q, { smart: true });
    const offAlts = [];
    for (const g of (offPlan?.groups || [])) for (const a of (g.alts || [])) offAlts.push(a);
    const fetched = await fetchMegaAiCandidates({
      query: q,
      terms: [...new Set([...terms, ...offAlts])],
      keywords: expand?.keywords || [],
      ucsCatIds: ucsIds,
      targetLibs: expand?.targetLibs || [],
      avoid,
      limit: Math.max(480, maxResults)
    });
    ucsPool = fetched.items;
  }
  const localRes = searchLibrary(ucsPool, q, { limit: maxResults, extraTerms: terms, extraAvoid: avoid, minScore: 0.08 });
  // UCS 批量导出追求精准：仅纳入「关键词/UCS 真实命中」的素材，绝不把无关同目录素材整包塞进导出清单
  const hintExpand = expand
    ? { ...expand, where: [], keywords: [...new Set([...(expand.keywords || []), ...ucsIds, ...ucsExtra.slice(0, 8)])], targetLibs: [] }
    : { keywords: [...ucsIds, ...ucsExtra.slice(0, 10)], where: [], avoid, targetLibs: [] };
  const recalled = aiRecallByHints(ucsPool, hintExpand, maxResults).filter((r) => r.score >= 0.50);

  const mergedMap = new Map();
  const addHit = (it, score, why) => {
    if (!it || it.missing) return;
    const prev = mergedMap.get(it.path);
    if (!prev || prev.score < score) mergedMap.set(it.path, { item: it, score, why });
  };
  for (const r of recalled) addHit(r.item, r.score, r.reason || '');
  for (const r of localRes.results) {
    if (r.score >= 0.14) addHit(r.item, r.score, (r.reasons || []).join(' · '));
  }

  // 若选定了目标库且命中仍稀少，自动抽样目标库让 AI 兜底挑出
  if (useAgent && mergedMap.size < 12) {
    let sample = [];
    if (state.megaMode) {
      const sRes = await sb.invoke('library:sample-items', { targetLibs: expand?.targetLibs || [], limit: 140, offset: 0 }).catch(() => null);
      if (sRes && sRes.ok) sample = hydrateJsonRowsIntoCache(sRes.items || []);
    } else {
      const targetPool = expand?.targetLibs?.length
        ? state.items.filter((it) => !it.missing && itemMatchesTargetLibs(it, expand.targetLibs))
        : state.items.filter((it) => !it.missing);
      sample = targetPool.slice(0, 140);
    }
    if (sample.length) {
      say(`✦ 正在定向翻阅目标库（${sample.length} 条）精准筛查…`);
      const scan = await aiDeepScan(q, null, 70, sample);
      for (const f of scan.found) addHit(f.item, Math.max(0.7, f.score), f.reason || 'AI 定向筛出');
    }
  }

  const hits = [...mergedMap.values()].sort((a, b) => b.score - a.score).slice(0, maxResults);
  const items = hits.map((h) => h.item);
  say(`已筛出 ${items.length} 条匹配素材，正在逐条匹配官方 UCS v8.2.1 分类…`);
  const ucsMap = new Map();
  // 前 30 条可由 AI 精准匹配，其余由 UCS v8.2.1 官方表毫秒级匹配并强制官方白名单校验
  if (items.length) {
    const aiBatch = await aiClassifyItemsUcs(items.slice(0, 30));
    for (const [k, v] of aiBatch.entries()) ucsMap.set(k, v);
    const fallbackUcs = ucsIds[0] ? getUcsEntry(ucsIds[0]) : null;
    for (const it of items) {
      if (!ucsMap.has(it.path)) {
        const sug = suggestUcsForItem(it) || fallbackUcs;
        if (sug) ucsMap.set(it.path, sug.id);
      }
    }
  }
  const libNote = expand?.targetLibs?.length ? `（重点库：${expand.targetLibs.slice(0, 3).join('、')}）` : '';
  return {
    items,
    ucsMap,
    targetLibs: expand?.targetLibs || [],
    ucsIds,
    note: `共筛出 ${items.length} 条${libNote}${useAgent ? ' · AI + UCS v8.2.1 联合整理' : ' · 本地 UCS v8.2.1 整理'}`
  };
}

async function runAiSearch() {
  if (state.ai.busy) return;
  state.ai.userExpanded = false;
  const input = $('aiQuery');
  let q = input ? input.value.trim() : '';
  const hasImage = !!state.ai.image;
  const refPath = state.ai.spectralRefPath || '';
  const refItem = refPath ? state.byPath.get(refPath) : null;
  const activeMods = Array.isArray(state.ai.modChips) ? state.ai.modChips.filter(Boolean) : [];
  // 2.1.9 防止启动竞态或新配置密钥未同步：非离线模式下若 agentOk=false，先即时刷新一次配置
  if (!state.ai.offline && !state.ai.agentOk) await loadAgentConfig().catch(() => {});
  const useAgent = !!(state.ai.agentOk && !state.ai.offline);

  // 2.1.8 免打字「以声找声」：挂了参考音轨或点了方向胶囊时，输入框留空也能直接开搜！
  if (!q && !hasImage && !refItem && !activeMods.length) {
    aiStatus('写一句需求、点下方听感胶囊，或点「＋ 带当前声音」直接找同款。', 'err');
    return;
  }
  if (hasImage && !useAgent) {
    aiStatus('图片分析要用视觉模型：先在设置里填好接口、模型和密钥。', 'err');
    return;
  }
  const modLabels = activeMods.map((m) => tr(m));
  if (!q && refItem) {
    const ucsSug = getUcsEntry(refItem.ucsCatId || refItem.ucs?.catId) || suggestUcsForItem(refItem);
    const sp = await sb.invoke('spectral:extract', refItem.path).catch(() => null);
    const cleanStem = String(refItem.name || '').replace(/\.[^.]+$/, '').replace(/[_\-.]+/g, ' ').trim();
    const pair = ucsSug ? ucsLocalPair(ucsSug, getLang()) : null;
    const ucsDesc = pair ? `${pair.cat}${pair.sub ? ' ' + pair.sub : ''}` : '';
    const spDesc = sp && sp.ok && Array.isArray(sp.tags) ? sp.tags.map((t) => tr(t)).join(' ') : '';
    const refPrefix = getLang() === 'zh-CN' ? `寻找与「${cleanStem}」同类相似的声音`
      : getLang() === 'zh-TW' ? `尋找與「${cleanStem}」同類相似的聲音`
      : getLang() === 'ja-JP' ? `「${cleanStem}」に近いサウンドを検索`
      : getLang() === 'ko-KR' ? `'${cleanStem}'와 유사한 사운드 찾기`
      : `Find sounds similar to "${cleanStem}"`;
    q = [refPrefix, ucsDesc, spDesc, modLabels.join(' ')].filter(Boolean).join(', ');
  } else if (modLabels.length) {
    const missing = modLabels.filter((m) => !q.includes(m));
    if (missing.length) q = [q, missing.join(' ')].filter(Boolean).join(', ');
  }

  const deepEl = $('aiDeep');
  const deep = !!(deepEl && deepEl.checked);
  state.ai.busy = true;
  beginAiSearchUsage();
  const btn = $('aiRun');
  if (btn) btn.disabled = true;

  try {
    // 0) 有参考图就先让模型看图：这一步同时产出「画面里会出现什么声音」和检索词，
    //    所以它替代了后面的「拆词」，不再额外花一次请求。
    //    已经看过同一张图就直接复用上次的结果：改完文字再检索时，不会因为第二次看图
    //    偶发失败而把画面描述清空（以前那种情况看起来就像「图片丢了、AI 也看不到图」）。
    let look = null;
    if (hasImage && useAgent) {
      const cached = state.ai.look && state.ai.image && state.ai.look.name === state.ai.image.name ? state.ai.look : null;
      if (cached && !state.ai.forceLook) {
        look = { ...cached, ok: true, cached: true };
        state.ai.imageError = '';
        state.ai.imageScene = cached.scene || '';
        state.ai.sounds = cached.sounds || [];
        renderAiImage();
      } else {
        aiStatus('正在看图片…', 'busy');
        await new Promise((r) => setTimeout(r, 0));
        look = await aiAnalyzeImage(q);
        if (!look.ok) {
          // 还有上一次的结果就继续用它，只在状态栏说明这次没重新看图
          if (cached) {
            look = { ...cached, ok: true, cached: true };
            state.ai.imageError = '';
            state.ai.imageScene = cached.scene || '';
            state.ai.sounds = cached.sounds || [];
            renderAiImage();
            aiStatus('这次重新看图没成功（' + (look.error || '接口没返回') + '），继续用上一次看图的描述。', '');
          } else {
            state.ai.imageScene = '';
            state.ai.sounds = [];
            state.ai.imageError = look.error || '未知错误';
            renderAiImage();
            aiStatus('看图没成功：' + look.error + '。已经退回纯文字检索。', 'err');
            look = null;
          }
        } else {
          state.ai.imageError = '';
          state.ai.imageScene = look.scene;
          state.ai.sounds = look.sounds;
          state.ai.look = { ...look, name: state.ai.image ? state.ai.image.name : '' };
          state.ai.forceLook = false;
          renderAiImage();
        }
        if (!q && look) q = [look.scene, ...look.sounds].join(' ');
      }
      if (!q && look) q = [look.scene, ...look.sounds].join(' ');
    }
    if (!q) {
      aiStatus('图片没看出可用内容，写一句需求再检索。', 'err');
      return;
    }
    state.ai.query = q;
    // 3.6.0 多 AI 协作看图接力：把视觉模型解析出的画面与声音清单完整传递给下游检索与精排模型，
    // 绝不让纯文本精排模型只收到「这个图片里可能出现的所有声音」而误报「图片未提供」！
    const visionBrief = look ? { scene: look.scene || '', sounds: look.sounds || [], note: look.note || '' } : null;
    const effectiveQ = look
      ? [look.scene, ...(look.sounds || []), q].filter(Boolean).join(' ')
      : q;

    // 1) 有接口就先让模型结合官方 UCS v8.2.1 拆需求 + 声学画像；离线也用本地 UCS 双语同义词扩召回
    const expand = look
      ? {
          terms: look.terms || [],
          keywords: (look.sounds || []).slice(0, 12),
          avoid: look.avoid || [],
          ucsCatIds: [],
          targetLibs: [],
          acoustic: null,
          note: look.note || ''
        }
      : (useAgent ? await aiExpandQuery() : null);
    const expandOk = !!(expand && !expand._error);
    const matchedUcsIds = (expandOk && Array.isArray(expand.ucsCatIds) && expand.ucsCatIds.length)
      ? expand.ucsCatIds
      : searchUcs(effectiveQ, 5).map((u) => u.id);
    const ucsExtra = expandTermsFromCatIds(matchedUcsIds, 26);
    if (expandOk) {
      expand.ucsCatIds = matchedUcsIds;
      expand.terms = [...new Set([...(expand.terms || []), ...ucsExtra])].slice(0, 56);
      expand.keywords = [...new Set([...(expand.keywords || []), ...matchedUcsIds, ...ucsExtra.slice(0, 10)])].slice(0, 26);
    }
    state.ai.expand = expandOk ? expand : null;
    const extraTerms = expandOk ? expand.terms : ucsExtra;
    const extraAvoid = expandOk ? expand.avoid : [];

    // 2) 先按需求取向与组合式硬技术条件筛一遍（2.2.0：支持 UI 筛选条联动 + 自然语言技术参数解析）
    const intent = classifyQuery(effectiveQ);
    const useHardChk = $('aiUseHardFilters');
    const uiHardActive = (!useHardChk || useHardChk.checked) && countActiveAdvFilters(state.advFilter) > 0;
    const parsedHard = extractTechConstraintsFromText(q);
    const mergedHard = uiHardActive
      ? { ...parsedHard, ...Object.fromEntries(Object.entries(state.advFilter).filter(([, v]) => v !== '')) }
      : parsedHard;
    const hardBits = describeAdvFilter(mergedHard);
    let baseItems = state.items;
    let megaTotalCount = 0;
    if (state.megaMode) {
      aiStatus('正在从 SQLite 索引高速召回候选…', 'busy');
      const offPlanPre = effectiveQ ? parseOfflineQuery(effectiveQ, { smart: true }) : null;
      const offAlts = [];
      const coreGroups = [];
      for (const g of (offPlanPre?.groups || [])) {
        const alts = Array.isArray(g.alts) ? g.alts.filter(Boolean) : [];
        if (alts.length) {
          coreGroups.push(alts.slice(0, 14));
          for (const a of alts) offAlts.push(a);
        }
      }
      const fetched = await fetchMegaAiCandidates({
        query: effectiveQ,
        terms: [...new Set([...(extraTerms || []), ...offAlts])],
        keywords: expandOk ? (expand.keywords || []) : [],
        coreGroups,
        ucsCatIds: matchedUcsIds,
        targetLibs: expandOk ? (expand.targetLibs || []) : [],
        avoid: [...new Set([...(extraAvoid || []), ...(offPlanPre?.excludes || [])])],
        advFilter: hardBits.length ? mergedHard : null,
        limit: 640
      });
      baseItems = fetched.items;
      megaTotalCount = fetched.total;
    } else if (hardBits.length) {
      const hardMatched = baseItems.filter((it) => matchAdvFilter(it, mergedHard, extOf));
      if (hardMatched.length || uiHardActive) {
        baseItems = hardMatched;
      }
    }
    const prune = planPrune(baseItems, intent, { libraryOf: libraryKeyOf });
    const pool = prune.keep;
    state.ai.intent = { mood: intent.mood, nature: intent.nature };
    state.ai.prune = { dropped: prune.dropped, libs: prune.libs, labels: prune.labels };
    if (hardBits.length && !pool.length) {
      renderAiPrune(`已套用技术条件（${hardBits.join(' · ')}）：当前库中无完全符合条件的素材`);
    } else if (hardBits.length) {
      renderAiPrune(`已按技术条件（${hardBits.join(' · ')}）锁定 ${pool.length} 条候选参与检索`);
    } else if (intent.mood === 'calm') {
      renderAiPrune(
        prune.dropped
          ? `安静取向：已跳过 ${prune.dropped} 条强烈无关素材${prune.labels.length ? '（' + prune.labels.join('、') + '）' : ''}，剩下 ${pool.length} 条参与检索`
          : ''
      );
    } else {
      renderAiPrune('');
    }

    // 3) 本地对整个库打分。扩出来的词只当辅证，阈值也压低，宁愿多召回
    aiStatus(expand ? `用 Agent 给的 ${extraTerms.length} 个词筛全库…` : '正在本地检索…', 'busy');
    await new Promise((r) => setTimeout(r, 0));

    const res = searchLibrary(pool, effectiveQ, {
      limit: AI_TERM_LIMIT,
      extraTerms,
      extraAvoid,
      minScore: extraTerms.length ? 0.01 : 0.02
    });

    // 3.2.0 与主搜索栏彻底统一离线多语语义规则（中文→英文扩词 / -排除词 / "精确短语"）
    if (effectiveQ) {
      const offPlan = parseOfflineQuery(effectiveQ, { smart: true });
      if (offPlan && ((offPlan.groups && offPlan.groups.length) || (offPlan.excludes && offPlan.excludes.length))) {
        const byP = new Map(res.results.map((r) => [r.item.path, r]));
        let mergedChanged = false;
        for (const it of pool) {
          const sc = scoreOfflineItem(it, offPlan, null);
          if (sc <= 0) {
            // 若用户写了 -排除词 且命中排除项，同步从结果剔除
            if (offPlan.excludes && offPlan.excludes.length && byP.has(it.path)) {
              byP.delete(it.path);
              mergedChanged = true;
            }
            continue;
          }
          const existing = byP.get(it.path);
          if (existing) {
            existing.score = Math.max(existing.score || 0, Math.min(0.95, 0.35 + sc * 0.06));
            existing.pct = Math.max(existing.pct || 0, Math.min(98, Math.round(52 + sc * 4.5)));
          } else {
            byP.set(it.path, {
              item: it,
              score: Math.min(0.92, 0.32 + sc * 0.06),
              pct: Math.min(96, Math.round(50 + sc * 4.5)),
              local: true,
              reason: '离线语义命中'
            });
            mergedChanged = true;
          }
        }
        if (mergedChanged) {
          res.results = [...byP.values()]
            .sort((a, b) => (b.score || 0) - (a.score || 0))
            .slice(0, AI_TERM_LIMIT);
        }
      }
    }

    state.ai.parsed = res.parsed;
    state.ai.results = res.results;
    renderAiChips();
    // 3.5.0 云端 AI 模式初筛阶段不先塞一堆未复核的本地命中，等流式检出第 1 条立刻滑入列表
    if (!useAgent) {
      renderAiResults();
    } else {
      const listEl = $('aiResults');
      if (listEl) listEl.innerHTML = `<div class="ai-empty ai-stream-wait">✦ ${escapeHtml(tr('AI 正在实时筛选高匹配音频，出一条显示一条…'))}</div>`;
    }

    if (look) {
      aiStatus(
        `看图得到 ${look.sounds.length} 条可能的声音、${extraTerms.length} 个检索词，初筛 ${res.results.length} 条（共 ${res.total} 条素材）`,
        'ok'
      );
    } else if (expand && !expand._error) {
      const libHint = expand.targetLibs?.length ? `，选中 ${expand.targetLibs.length} 个相关库（${expand.targetLibs.slice(0, 2).join('、')}）` : '';
      aiStatus(`✦ AI 拆出 ${extraTerms.length} 个检索词${libHint}，初筛 ${res.results.length} 条`, 'ok');
    } else if (!useAgent && !state.ai.offline) {
      aiStatus(`未配置云端 API 密钥，已自动使用纯本地离线命中 ${res.results.length} 条（顶部可一键切「纯本地离线」或点「管理…」接入任意兼容 API）`, 'ok');
    } else if (res.results.length) {
      aiStatus(`纯本地离线模式（免 API）：命中 ${res.results.length} 条（共 ${res.total} 条素材）`, 'ok');
    } else {
      aiStatus(state.ai.offline ? `纯本地离线未命中（共 ${res.total} 条素材），可尝试换词或切回「云端 AI 检索」` : `本地初筛暂未命中（共 ${res.total} 条素材）`, '');
    }

    // 3.5) 2.1.9 / 3.6.0 AI 智能选库 + 关键词多路召回（含目标目录优先加权）
    if (useAgent && expand && !expand._error && (expand.where?.length || expand.keywords?.length || expand.targetLibs?.length)) {
      const recalled = aiRecallByHints(pool, expand, 220);
      if (recalled.length) {
        const seen = new Set(recalled.map((r) => r.item.path));
        const keep = res.results.filter((r) => !seen.has(r.item.path));
        state.ai.results = recalled.concat(keep).slice(0, 220);
        const libStr = expand.targetLibs?.length ? `选库「${expand.targetLibs.slice(0, 2).join(' / ')}」` : '';
        const kk = (expand.keywords || []).slice(0, 3).join('/');
        aiStatus(`✦ AI ${[libStr, kk].filter(Boolean).join(' · ')} 召回 ${state.ai.results.length} 条候选，正在流式精选…`, 'busy');
      }
    }

    // 3.6) 2.1.9 智能定向翻库（无需切「深度翻库」）：当 AI 选出了相关库但候选偏少(<12条)，自动抽样目标库交由 AI 精准挑拣！
    if (useAgent && !deep && state.ai.results.length < 12 && (pool.length > 0 || state.megaMode)) {
      const tLibs = expand && !expand._error && Array.isArray(expand.targetLibs) ? expand.targetLibs : [];
      let samplePool = [];
      if (state.megaMode) {
        const sRes = await sb.invoke('library:sample-items', { targetLibs: tLibs, limit: 160, offset: 0 }).catch(() => null);
        if (sRes && sRes.ok) samplePool = hydrateJsonRowsIntoCache(sRes.items || []);
      } else {
        samplePool = tLibs.length ? pool.filter((it) => !it.missing && itemMatchesTargetLibs(it, tLibs)) : [];
        if (!samplePool.length) samplePool = pool.filter((it) => !it.missing);
        const maxSample = 160;
        if (samplePool.length > maxSample) {
          const step = samplePool.length / maxSample;
          const picked = [];
          for (let i = 0; i < maxSample; i++) picked.push(samplePool[Math.floor(i * step)]);
          samplePool = picked;
        }
      }
      if (samplePool.length) {
        const scopeName = tLibs.length ? `目标库（${tLibs.slice(0, 2).join('、')}）` : '代表库';
        aiStatus(`✦ AI 正在定向翻阅${scopeName}的 ${samplePool.length} 条素材…`, 'busy');
        const tScan = await aiDeepScan(effectiveQ, null, 80, samplePool, { vision: visionBrief });
        if (tScan.found.length) {
          const seen = new Set(tScan.found.map((r) => r.item.path));
          const merged = tScan.found.concat(state.ai.results.filter((r) => !seen.has(r.item.path))).slice(0, 80);
          state.ai.results = merged;
          renderAiResults();
          aiStatus(`✦ AI 定向翻阅${scopeName}找到 ${tScan.found.length} 条相关素材`, 'ok');
        }
      }
    }

    // 4) 勾了「深度翻库」才做：把整库名字分段发给模型，兜底覆盖最全（3.2.1 支持 megaMode 分批流式读取 SQLite）
    if (deep && useAgent) {
      let deepPool = pool;
      if (state.megaMode && deepPool.length < AI_SCAN_MAX) {
        const deepTargetLibs = expandOk && Array.isArray(expand.targetLibs) ? expand.targetLibs : [];
        const batches = [...deepPool];
        const seenDeep = new Set(batches.map((x) => x.path));
        for (let off = 0; batches.length < Math.min(AI_SCAN_MAX, 1200); off += 300) {
          const sr = await sb.invoke('library:sample-items', { targetLibs: deepTargetLibs, offset: off, limit: 300 }).catch(() => null);
          if (!sr || !sr.ok || !sr.items || !sr.items.length) break;
          for (const it of hydrateJsonRowsIntoCache(sr.items)) {
            if (!seenDeep.has(it.path)) { seenDeep.add(it.path); batches.push(it); }
          }
          if (sr.items.length < 300) break;
        }
        deepPool = batches;
      }
      const scan = await aiDeepScan(effectiveQ, (done, total, bad) => {
        aiStatus(`深度翻库 ${done}/${total} 条…${bad ? '（' + bad + ' 段失败）' : ''}`, 'busy');
      }, AI_SCAN_CHUNK, deepPool, { vision: visionBrief });
      if (scan.found.length) {
        const seen = new Set(scan.found.map((r) => r.item.path));
        const merged = scan.found.slice(0, 60);
        for (const r of state.ai.results) {
          if (merged.length >= 60) break;
          if (!seen.has(r.item.path)) merged.push(r);
        }
        state.ai.results = merged;
        renderAiResults();
        aiStatus(
          `深度翻库找到 ${scan.found.length} 条（已扫 ${scan.scanned}/${scan.total} 条${scan.failed ? '，' + scan.failed + ' 段失败' : ''}）`,
          'ok'
        );
      } else if (!state.ai.results.length) {
        aiStatus(`深度翻库未找到匹配项（已扫 ${scan.scanned} 条${scan.failed ? '，' + scan.failed + ' 段失败' : ''}）`, '');
      }
    }

    // 3.8) 2.1.8 听感特征融合 + 参考音轨直召回 + 方向胶囊声学加权
    let spectralMap = null;
    const specRefOn = !!($('aiSpectralRef') && $('aiSpectralRef').checked) || !!refPath;
    const specPath = refPath || state.currentPath;
    if (specRefOn && specPath) {
      const sr = await sb.invoke('spectral:search', { path: specPath, mode: 'spectral', limit: 60 }).catch(() => null);
      if (sr && sr.ok && Array.isArray(sr.results) && sr.results.length) {
        if (state.megaMode) {
          await hydratePathsFromDb(sr.results.slice(0, 40).map((x) => x.path)).catch(() => {});
        }
        const byP = new Map(sr.results.map((x) => [x.path, x]));
        const seen = new Set(state.ai.results.map((r) => r.item.path));
        for (const r of state.ai.results) {
          const m = byP.get(r.item.path);
          if (!m) continue;
          r.specTags = m.tags;
          r.score = Math.min(1, r.score * 0.58 + m.score * 0.42);
          r.pct = Math.max(1, Math.min(99, Math.round(r.score * 100)));
          r.reason = (r.reason ? r.reason + ' · ' : '') + `听感相似 ${Math.round(m.score * 100)}%`;
        }
        // 即使文字命中稀少，也把纯听感高相似素材并入候选，实现真正的「0打字以声找声」
        for (const m of sr.results.slice(0, 32)) {
          if (seen.has(m.path)) continue;
          const it = state.byPath.get(m.path);
          if (!it || it.missing) continue;
          seen.add(m.path);
          state.ai.results.push({
            item: it, score: m.score * 0.88, pct: Math.max(1, Math.min(99, Math.round(m.score * 100))),
            reason: `听感相似 ${Math.round(m.score * 100)}%` + (m.tags?.length ? ' · ' + m.tags.slice(0, 2).join('/') : ''),
            specTags: m.tags || []
          });
        }
        state.ai.results.sort((a, b) => b.score - a.score);
        renderAiResults();
      }
    }
    const modProfile = { ...(expand?.acoustic || { brightness: 'any', texture: 'any', envelope: 'any' }) };
    if (activeMods.includes('更低沉')) modProfile.brightness = 'dark';
    else if (activeMods.includes('更清亮')) modProfile.brightness = 'bright';
    if (activeMods.includes('冲击更猛')) modProfile.envelope = 'transient';
    else if (activeMods.includes('更平缓铺底')) modProfile.envelope = 'sustained';

    if (state.ai.results.length && (modProfile.brightness !== 'any' || modProfile.texture !== 'any' || modProfile.envelope !== 'any')) {
      const candPaths = state.ai.results.slice(0, 80).map((r) => r.item.path);
      const pm = await sb.invoke('spectral:profile-match', { profile: modProfile, paths: candPaths }).catch(() => null);
      if (pm && pm.ok && pm.map) {
        spectralMap = pm.map;
        for (const r of state.ai.results) {
          const sp = spectralMap[r.item.path];
          if (!sp) continue;
          r.specTags = sp.tags;
          r.score = Math.min(1, r.score * 0.78 + sp.affinity * 0.22);
          r.pct = Math.max(1, Math.min(99, Math.round(r.score * 100)));
          if (sp.affinity >= 0.65 && sp.tags.length && !String(r.reason || '').includes('听感吻合')) {
            r.reason = (r.reason ? r.reason + ' · ' : '') + '听感吻合:' + sp.tags.slice(0, 2).join('/');
          }
        }
        if (activeMods.includes('更短促') || activeMods.includes('尾音更长')) {
          const wantShort = activeMods.includes('更短促');
          const refDur = (refItem?.meta?.duration) || 2.5;
          for (const r of state.ai.results) {
            const d = r.item?.meta?.duration || 0;
            if (!d) continue;
            const bonus = wantShort ? (d < refDur ? 0.08 : -0.05) : (d > refDur ? 0.08 : -0.04);
            r.score = Math.max(0.05, Math.min(1, r.score + bonus));
            r.pct = Math.max(1, Math.min(99, Math.round(r.score * 100)));
          }
        }
        state.ai.results.sort((a, b) => b.score - a.score);
        renderAiResults();
      }
    }

    // 4) 有接口就让模型在候选里流式终排（动态上限 20/36/60/100，短序号 NDJSON 逐条弹出，失败自动兜底本地初筛）
    const aiMaxPicks = getAiResultLimit();
    if (useAgent && state.ai.results.length) {
      const localRows = state.ai.results.slice();
      const candCap = Math.min(120, Math.max(60, aiMaxPicks * 2));
      const rows = candidateRows(localRows, candCap, spectralMap);
      const better = await aiRankRows(rows, `✦ 候选就绪，AI 正在实时筛选高匹配音频（上限 ${aiMaxPicks} 条，出一条显一条）…`, {
        ucsCatIds: matchedUcsIds,
        localRows,
        maxPicks: aiMaxPicks,
        vision: visionBrief,
        onPick: (liveList) => {
          state.ai.results = liveList;
          renderAiResults();
          if (liveList.length <= 8) {
            if (aiWarmStreamTimer) clearTimeout(aiWarmStreamTimer);
            aiWarmStreamTimer = setTimeout(() => {
              aiWarmStreamTimer = 0;
              if (state.ai.results.length) warmAiResults(state.ai.results.slice(0, 6), { maxProbe: 6, maxPeaks: 4 });
            }, 180);
          }
        }
      });
      if (better) {
        let merged = better.picked.slice(0, aiMaxPicks);
        let extra = 0;
        if (state.ai.keepLocal) {
          const seen = new Set(merged.map((r) => r.item.path));
          const rest = localRows.filter((r) => !seen.has(r.item.path)).slice(0, Math.max(0, aiMaxPicks - merged.length));
          extra = rest.length;
          merged = merged.concat(rest.map((r) => ({ ...r, local: true })));
        }
        state.ai.results = merged;
        renderAiResults();
        const ucsNote = matchedUcsIds.length ? ` [UCS: ${matchedUcsIds.slice(0, 3).join('/')}]` : '';
        const note = better.note ? '：' + better.note : '';
        const tail = extra ? `，另附本地命中 ${extra} 条` : '';
        aiStatus(`Agent 流式精选出 ${better.picked.length} 条${tail}${ucsNote}${note}`, 'ok');
      } else {
        // AI 未返回有效命中或接口异常时，兜底展示本地初筛
        state.ai.results = localRows.slice(0, aiMaxPicks);
        renderAiResults();
      }
    } else if (!res.results.length && state.ai.agentOk && !deep) {
      renderAiResults();
      aiStatus('本地和扩词都没命中，可以勾上「全库扫描」让 Agent 直接翻全库。', '');
    } else if (useAgent) {
      renderAiResults();
    }
  } finally {
    if (aiWarmStreamTimer) { clearTimeout(aiWarmStreamTimer); aiWarmStreamTimer = 0; }
    state.ai.busy = false;
    if (btn) btn.disabled = false;
    if (state.ai.results && state.ai.results.length) {
      warmAiResults(state.ai.results, { maxProbe: 36, maxPeaks: 12 });
    }
    renderAiTelemetry();
    if (state.agentCli && state.agentCli.mode === 'api' && state.aiUsage.balance && state.aiUsage.balance.supportsBalance) {
      void refreshAiBalance({ silent: true });
    }
    // 每次检索完自动记一条历史（不用点保存）；空结果不记，免得列表里全是空壳
    try {
      recordAiHistory();
    } catch {
      /* 记历史失败不影响检索结果 */
    }
    if (state.ai.only) {
      computeView();
      renderList();
    }
  }
}

function setAiOnly(on) {
  state.ai.only = !!on;
  const b = $('aiOnly');
  if (b) b.classList.toggle('active', state.ai.only);
  computeView();
  renderList();
  dom.listBody.scrollTop = 0;
  if (state.ai.only) toast(`列表只显示这 ${state.ai.results.length} 条`);
}

// ===========================================================================
// 效果器（播放链上实时 + 离线渲染导出）
// ===========================================================================
let fxOpen = false;

const FX_PCT_KEYS = new Set(['revMix', 'delayFeedback', 'delayMix', 'drive', 'driveMix', 'width', 'modDepth', 'modMix', 'ringMix', 'crushAmt', 'crushMix']);

// 1.10 / 3.2.0：整条效果链预设（内置 11 套音效设计常用预设，按单条素材应用，不复制文件）。
const FX_PRESETS = [
  {
    id: 'preset-dialog-far',
    name: '远距离对白',
    params: { hp: 180, lp: 4200, bellFreq: 1800, bellGain: -2, bellQ: 1, compOn: true, compThreshold: -26, compRatio: 3, revOn: true, revMix: 0.16, revTime: 1.8, revDamp: 4200 }
  },
  {
    id: 'preset-phone',
    name: '电话听筒',
    params: { hp: 500, lp: 3200, bellFreq: 1200, bellGain: 6, bellQ: 1.1, compOn: true, compThreshold: -30, compRatio: 6, driveOn: true, drive: 0.45, driveMix: 0.3 }
  },
  {
    id: 'preset-walkie',
    name: '老式对讲机',
    params: { hp: 620, lp: 2800, bellFreq: 1500, bellGain: 8, bellQ: 1.6, compOn: true, compThreshold: -34, compRatio: 10, driveOn: true, drive: 0.6, driveMix: 0.5, crushOn: true, crushAmt: 0.32, crushMix: 0.35, widthOn: true, width: 0 }
  },
  {
    id: 'preset-muffled-wall',
    name: '隔墙闷声',
    params: { hp: 35, lp: 580, bellFreq: 260, bellGain: 4.5, bellQ: 0.9, revOn: true, revMix: 0.22, revTime: 1.1, revDamp: 1400, widthOn: true, width: 0.4 }
  },
  {
    id: 'preset-room',
    name: '室内空间',
    params: { hp: 50, lp: 16000, compOn: true, compThreshold: -20, compRatio: 2, revOn: true, revMix: 0.28, revTime: 1.2, revDamp: 6000 }
  },
  {
    id: 'preset-cave',
    name: '巨型山洞',
    params: { hp: 45, lp: 4800, revOn: true, revMix: 0.58, revTime: 6.2, revDamp: 2100, delayOn: true, delayTime: 0.38, delayFeedback: 0.45, delayMix: 0.32, widthOn: true, width: 1.6 }
  },
  {
    id: 'preset-scifi-mech',
    name: '科幻机械',
    params: { hp: 80, lp: 14000, ringOn: true, ringFreq: 145, ringMix: 0.55, modOn: true, modRate: 3.4, modDepth: 0.55, modMix: 0.45, driveOn: true, drive: 0.35, driveMix: 0.35 }
  },
  {
    id: 'preset-punch-impact',
    name: '冲击增强',
    params: { hp: 30, lp: 18000, bellFreq: 160, bellGain: 5, bellQ: 0.8, compOn: true, compThreshold: -28, compRatio: 7, compAttack: 0.018, compRelease: 0.14, driveOn: true, drive: 0.4, driveMix: 0.35, widthOn: true, width: 1.3 }
  },
  {
    id: 'preset-lofi-crush',
    name: '复古碎裂 / 8-bit',
    params: { hp: 160, lp: 5600, crushOn: true, crushAmt: 0.68, crushMix: 0.78, modOn: true, modRate: 0.8, modDepth: 0.3, modMix: 0.3, driveOn: true, drive: 0.3, driveMix: 0.3 }
  },
  {
    id: 'preset-tape',
    name: '老旧磁带',
    params: { hp: 120, lp: 7000, bellFreq: 2400, bellGain: 2, driveOn: true, drive: 0.55, driveMix: 0.45, compOn: true, compThreshold: -22, compRatio: 4, revOn: true, revMix: 0.12, revTime: 0.9, revDamp: 4800 }
  },
  {
    id: 'preset-hall',
    name: '空旷大厅',
    params: { hp: 40, lp: 12000, compOn: true, compThreshold: -24, compRatio: 2.5, revOn: true, revMix: 0.42, revTime: 4.8, revDamp: 2600, delayOn: true, delayTime: 0.22, delayFeedback: 0.28, delayMix: 0.18, widthOn: true, width: 1.45 }
  }
];

const FX_PRESET_STORE = 'sbFxPresets';

function loadFxUserPresets() {
  try {
    const raw = JSON.parse(localStorage.getItem(FX_PRESET_STORE) || '[]');
    const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
    return items
      .filter((p) => p && typeof p.id === 'string' && typeof p.name === 'string' && p.params)
      .map((p) => ({ id: p.id, name: String(p.name).slice(0, 24), params: clampFx(p.params) }));
  } catch {
    return [];
  }
}

let fxUserPresets = loadFxUserPresets();

function saveFxUserPresets() {
  try {
    localStorage.setItem(FX_PRESET_STORE, JSON.stringify({ version: 1, items: fxUserPresets }));
  } catch { /* localStorage 不可写时只在本次会话里生效 */ }
}

function fxPresetById(id) {
  const builtin = FX_PRESETS.find((p) => p.id === id);
  if (builtin) return { ...builtin, user: false };
  const user = fxUserPresets.find((p) => p.id === id);
  return user ? { ...user, user: true } : null;
}

function syncFxPresetUI(selected) {
  const sel = $('fxPreset');
  if (!sel) return;
  const want = selected != null ? selected : sel.value;
  const frag = document.createDocumentFragment();
  const ph = document.createElement('option');
  ph.value = '';
  ph.textContent = '选择预设…';
  frag.appendChild(ph);

  const builtin = document.createElement('optgroup');
  builtin.label = '内置';
  for (const p of FX_PRESETS) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name;
    builtin.appendChild(o);
  }
  frag.appendChild(builtin);

  if (fxUserPresets.length) {
    const mine = document.createElement('optgroup');
    mine.label = '我的';
    for (const p of fxUserPresets) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name;
      mine.appendChild(o);
    }
    frag.appendChild(mine);
  }
  sel.replaceChildren(frag);
  if (want && fxPresetById(want)) sel.value = want;
  const del = $('fxPresetDel');
  if (del) del.disabled = !(sel.value && (fxPresetById(sel.value) || {}).user);
}

function applyFxPreset(id) {
  const preset = fxPresetById(id);
  if (!preset) return;
  const before = captureAudioFxSnap();
  // 预设是整条链，不是增量：从 FX_DEFAULTS 起算，避免上一套的残留参数混进来
  fxApply(clampFx({ ...FX_DEFAULTS, ...preset.params, enabled: true }));
  recordAudioFxHistory(`应用效果预设「${preset.name}」`, before, captureAudioFxSnap());
  const note = $('fxPresetNote');
  if (note) note.textContent = `已应用：${preset.name}`;
  const nameInput = $('fxPresetName');
  if (nameInput) nameInput.value = preset.user ? preset.name : '';
  syncFxPresetUI(preset.id);
}

function saveCurrentFxPreset() {
  const input = $('fxPresetName');
  const name = input ? input.value.trim().slice(0, 24) : '';
  if (!name) {
    toast('先给预设起个名字，再点「保存当前」');
    if (input) input.focus();
    return;
  }
  const params = clampFx({ ...state.fx, enabled: true });
  const existing = fxUserPresets.find((p) => p.name === name);
  let id;
  if (existing) {
    existing.params = params;
    id = existing.id;
  } else {
    id = `fxu-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    fxUserPresets.push({ id, name, params });
  }
  saveFxUserPresets();
  syncFxPresetUI(id);
  const note = $('fxPresetNote');
  if (note) note.textContent = existing ? `已更新：${name}` : `已保存：${name}`;
  toast(existing ? `已更新预设：${name}` : `已保存预设：${name}`);
}

function deleteCurrentFxPreset() {
  const sel = $('fxPreset');
  const id = sel ? sel.value : '';
  const preset = fxPresetById(id);
  if (!preset || !preset.user) return;
  fxUserPresets = fxUserPresets.filter((p) => p.id !== id);
  saveFxUserPresets();
  syncFxPresetUI('');
  const nameInput = $('fxPresetName');
  if (nameInput) nameInput.value = '';
  const note = $('fxPresetNote');
  if (note) note.textContent = `已删除：${preset.name}`;
  toast(`已删除预设：${preset.name}`);
}


const FX_SLIDERS = [
  ['fxHp', 'hp', 'fxHpVal', (v) => Math.round(v) + ' Hz'],
  ['fxLowMidFreq', 'lowMidFreq', 'fxLowMidFreqVal', (v) => Math.round(v) + ' Hz'],
  ['fxLowMidGain', 'lowMidGain', 'fxLowMidGainVal', (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB'],
  ['fxBellFreq', 'bellFreq', 'fxBellFreqVal', (v) => Math.round(v) + ' Hz'],
  ['fxBellGain', 'bellGain', 'fxBellGainVal', (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB'],
  ['fxHighMidFreq', 'highMidFreq', 'fxHighMidFreqVal', (v) => Math.round(v) + ' Hz'],
  ['fxHighMidGain', 'highMidGain', 'fxHighMidGainVal', (v) => (v > 0 ? '+' : '') + Number(v).toFixed(1) + ' dB'],
  ['fxLp', 'lp', 'fxLpVal', (v) => (v >= 1000 ? (v / 1000).toFixed(1) + ' kHz' : Math.round(v) + ' Hz')],
  ['fxCompThresh', 'compThreshold', 'fxCompThreshVal', (v) => Math.round(v) + ' dB'],
  ['fxCompRatio', 'compRatio', 'fxCompRatioVal', (v) => Number(v).toFixed(1) + ':1'],
  ['fxRevMix', 'revMix', 'fxRevMixVal', (v) => Math.round(v * 100) + '%'],
  ['fxRevTime', 'revTime', 'fxRevTimeVal', (v) => Number(v).toFixed(2) + ' s'],
  ['fxRevDamp', 'revDamp', 'fxRevDampVal', (v) => (v >= 1000 ? (v / 1000).toFixed(1) + ' kHz' : Math.round(v) + ' Hz')],
  ['fxDelayTime', 'delayTime', 'fxDelayTimeVal', (v) => Math.round(v * 1000) + ' ms'],
  ['fxDelayFb', 'delayFeedback', 'fxDelayFbVal', (v) => Math.round(v * 100) + '%'],
  ['fxDelayMix', 'delayMix', 'fxDelayMixVal', (v) => Math.round(v * 100) + '%'],
  ['fxDrive', 'drive', 'fxDriveVal', (v) => Math.round(v * 100) + '%'],
  ['fxDriveMix', 'driveMix', 'fxDriveMixVal', (v) => Math.round(v * 100) + '%'],
  ['fxWidth', 'width', 'fxWidthVal', (v) => Math.round(v * 100) + '%'],
  ['fxModRate', 'modRate', 'fxModRateVal', (v) => Number(v).toFixed(1) + ' Hz'],
  ['fxModDepth', 'modDepth', 'fxModDepthVal', (v) => Math.round(v * 100) + '%'],
  ['fxModMix', 'modMix', 'fxModMixVal', (v) => Math.round(v * 100) + '%'],
  ['fxRingFreq', 'ringFreq', 'fxRingFreqVal', (v) => Math.round(v) + ' Hz'],
  ['fxRingMix', 'ringMix', 'fxRingMixVal', (v) => Math.round(v * 100) + '%'],
  ['fxCrushAmt', 'crushAmt', 'fxCrushAmtVal', (v) => Math.round(v * 100) + '%'],
  ['fxCrushMix', 'crushMix', 'fxCrushMixVal', (v) => Math.round(v * 100) + '%']
];

const FX_MS_KEYS = new Set(['delayTime']);

function syncFxUI() {
  const p = state.fx;
  const en = $('fxEnabled');
  if (en) en.checked = !!p.enabled;
  for (const [inputId, key, labelId, fmt] of FX_SLIDERS) {
    const el = $(inputId);
    // 湿声滑杆是 0~100 百分比刻度，delayTime 滑杆是 20~1500 ms 刻度
    if (el) {
      const uiVal = FX_PCT_KEYS.has(key) ? Math.round(p[key] * 100)
        : (FX_MS_KEYS.has(key) ? Math.round(p[key] * 1000) : p[key]);
      el.value = String(uiVal);
    }
    const lab = $(labelId);
    if (lab) lab.textContent = fmt(p[key]);
  }
  for (const [cid, ckey] of [['fxCompOn', 'compOn'], ['fxRevOn', 'revOn'], ['fxDelayOn', 'delayOn'], ['fxDriveOn', 'driveOn'], ['fxWidthOn', 'widthOn'], ['fxModOn', 'modOn'], ['fxRingOn', 'ringOn'], ['fxCrushOn', 'crushOn']]) {
    const c = $(cid);
    if (c) c.checked = !!p[ckey];
  }
  for (const [inputId] of FX_SLIDERS) {
    const el = $(inputId);
    if (el) el.disabled = false;
  }
  const dotEq = $('fxDotEq');
  const dotSpace = $('fxDotSpace');
  const dotColor = $('fxDotColor');
  const dotVst = $('fxDotVst');
  const cDotEq = $('fxChainDotEq');
  const cDotSpace = $('fxChainDotSpace');
  const cDotColor = $('fxChainDotColor');
  const cDotVst = $('fxChainDotVst');
  const dynEqActive = effectiveEqBands(p).some((b) =>
    b.enabled && (b.type === 'highpass' || b.type === 'lowpass' || b.type === 'notch' || b.type === 'bandpass' || Math.abs(Number(b.gain) || 0) >= 0.3)
  );
  const eqActive = !!(p.compOn || p.widthOn || dynEqActive);
  const spActive = !!(p.revOn || p.delayOn);
  const colActive = !!(p.driveOn || p.modOn || p.ringOn || p.crushOn);
  const curIt = state.currentPath ? state.byPath.get(state.currentPath) : null;
  const vstActive = !!(curIt && curIt.vstPath && curIt.playPath === curIt.vstPath);
  if (dotEq) dotEq.classList.toggle('on', !!p.enabled && eqActive);
  if (dotSpace) dotSpace.classList.toggle('on', !!p.enabled && spActive);
  if (dotColor) dotColor.classList.toggle('on', !!p.enabled && colActive);
  if (dotVst) dotVst.classList.toggle('on', vstActive);
  if (cDotEq) cDotEq.classList.toggle('on', !!p.enabled && eqActive);
  if (cDotSpace) cDotSpace.classList.toggle('on', !!p.enabled && spActive);
  if (cDotColor) cDotColor.classList.toggle('on', !!p.enabled && colActive);
  if (cDotVst) cDotVst.classList.toggle('on', vstActive);
  syncFxMini();
  if (fxStudioCtl) fxStudioCtl.sync();
}

// 波形条左侧那一小块：开关 + 三个基础旋钮 + 「更多」
function syncFxMini() {
  const p = state.fx;
  if (dom.fxMini) dom.fxMini.classList.toggle('on', !!p.enabled);
  if (dom.fxMiniToggle) dom.fxMiniToggle.title = p.enabled
    ? '效果器已开：点开选择效果器 / 调参数（Ctrl+Shift+B 旁通）'
    : '效果器已旁通：点开选择效果器（Ctrl+Shift+B 启用）';
  const set = (input, label, value, fmt) => {
    if (input) input.value = String(value);
    if (label) label.textContent = fmt(value);
  };
  set(dom.fxMiniHp, $('fxMiniHpVal'), p.hp, (v) => Math.round(v) + '');
  set(dom.fxMiniLp, $('fxMiniLpVal'), p.lp, (v) => (v >= 1000 ? (v / 1000).toFixed(1) + 'k' : String(Math.round(v))));
  set(dom.fxMiniRev, $('fxMiniRevVal'), Math.round(p.revMix * 100), (v) => Math.round(v) + '%');
}

const LEGACY_EQ_KEYS = ['hp', 'lp', 'lowMidFreq', 'lowMidGain', 'lowMidQ', 'bellFreq', 'bellGain', 'bellQ', 'highMidFreq', 'highMidGain', 'highMidQ'];

/** 3.6.0 合并效果器补丁：无缝桥接动态 Pro-Q 3 eqBands 与 XY Control / 迷你旋钮 / 内置预设的旧字段 */
function mergeFxPatch(cur, patch = {}) {
  const p = patch && typeof patch === 'object' ? patch : {};
  const merged = { ...cur, ...p };
  if (Object.prototype.hasOwnProperty.call(p, 'eqBands')) {
    const out = clampFx(merged);
    // 同步低切/高切读数给底部迷你栏
    if (Array.isArray(out.eqBands)) {
      const hpB = out.eqBands.find((b) => b.enabled && b.type === 'highpass');
      const lpB = out.eqBands.find((b) => b.enabled && b.type === 'lowpass');
      out.hp = hpB ? hpB.freq : 20;
      out.lp = lpB ? lpB.freq : 18000;
    }
    return out;
  }
  const touchesLegacyEq = LEGACY_EQ_KEYS.some((k) => Object.prototype.hasOwnProperty.call(p, k));
  if (touchesLegacyEq && Array.isArray(cur.eqBands)) {
    const bands = cur.eqBands.map((b) => ({ ...b }));
    const upsertLegacy = (id, type, freq, gain, q, color, active) => {
      const idx = bands.findIndex((b) => b.id === id || b.type === type);
      if (!active) {
        if (idx >= 0 && bands[idx].id === id) bands.splice(idx, 1);
        return;
      }
      const next = normalizeEqBand({ id, type, freq, gain, q, enabled: true, color }, idx >= 0 ? idx : bands.length);
      if (idx >= 0) bands[idx] = { ...bands[idx], ...next, id: bands[idx].id };
      else if (bands.length < 12) bands.push(next);
    };
    if ('hp' in p) upsertLegacy('leg-hp', 'highpass', merged.hp, 0, 0.71, '#38bdf8', Number(merged.hp) > 20.5);
    if ('lp' in p) upsertLegacy('leg-lp', 'lowpass', merged.lp, 0, 0.71, '#a78bfa', Number(merged.lp) < 17950);
    if ('bellFreq' in p || 'bellGain' in p || 'bellQ' in p) {
      upsertLegacy('leg-mid', 'peaking', merged.bellFreq, merged.bellGain, merged.bellQ, '#fbbf24', Math.abs(Number(merged.bellGain) || 0) >= 0.05);
    }
    merged.eqBands = bands;
  }
  return clampFx(merged);
}

function fxApply(patch = {}, save = true) {
  state.fx = mergeFxPatch(state.fx, patch);
  player.setFx(!!state.fx.enabled, state.fx);
  if (player.fx && player.fx.flushImpulse) player.fx.flushImpulse();
  // 1.9.4：抽屉里改参数 → 写回这条素材自己的 it.fx，并同步面板光点
  storeFxToItem();
  // 关闭效果器 = 这条素材暂时没有 XY 修改在生效，按钮熄灭；再打开不会凭空点亮。
  if (patch.enabled === false) xyMarkUsed(false);
  syncFxUI();
  xySyncFromState();
  if (save) scheduleSave();
}

/** 效果器选择菜单：点「效果 ▾」先选要用哪套效果器，选中后直接打开它自己的参数窗。 */
function openImportMenu(anchor) {
  const el = anchor && anchor.getBoundingClientRect ? anchor : $('btnImport');
  const r = el ? el.getBoundingClientRect() : { left: 24, bottom: 24 };
  showContextMenu(r.left, r.bottom + 4, null, [
    { label: '导入文件…', run: () => importViaDialog('files') },
    { label: '导入文件夹…', run: () => importViaDialog('folder') },
    { sep: true },
    { label: '移动硬盘便携记录…', run: () => studioV36Tools && studioV36Tools.openCatalogModal() },
    { label: '全库音频查重…', run: () => studioV36Tools && studioV36Tools.openLibraryDedupeModal() }
  ]);
}

function openInspectorMenu(anchor) {
  const el = anchor && anchor.getBoundingClientRect ? anchor : $('btnInspector');
  const r = el ? el.getBoundingClientRect() : { left: 24, bottom: 24 };
  const cur = state.currentPath ? state.byPath.get(state.currentPath) : null;
  const on = !!state.fx.enabled;
  const vstInfo = (typeof vst !== 'undefined' && vst) ? vst : null;
  const vstLabel = vstInfo && vstInfo.plugin
    ? (vstInfo.name || String(vstInfo.plugin).split(/[\\/]/).pop().replace(/\.vst3$/i, ''))
    : '';
  // 2.1.10 扁平化一步直达：去掉二级嵌套菜单，效果器 / 采样器 / VST3 / 检查器一眼直达
  showContextMenu(r.left, r.bottom + 4, cur ? cur.name : null, [
    { label: '内置效果器（EQ / 压缩 / 混响）', run: () => openFxPanel() },
    { label: '采样器（变调 / 循环 / 包络）', run: () => openSamplerPanel() },
    { label: vstLabel ? `VST3 插件：${vstLabel}` : 'VST3 插件…', run: () => openVstPanel() },
    {
      label: (on ? '✓ ' : '○ ') + '启用 / 旁通效果器（Ctrl+Shift+B）',
      run: () => { fxApply({ enabled: !on }); toast(on ? '效果器已旁通' : '效果器已开启'); }
    },
    { sep: true },
    { label: '音频信息检查器（Ctrl+I）', run: () => toggleInfoPanel() },
    { label: '找听感相似（Ctrl+F）', run: () => toggleSimilarPanel() }
  ]);
}

function openFxMenu(anchor) {
  const el = anchor && anchor.getBoundingClientRect ? anchor : dom.fxMiniToggle;
  const r = el ? el.getBoundingClientRect() : { left: 24, bottom: 24 };
  const on = !!state.fx.enabled;
  const vstInfo = (typeof vst !== 'undefined' && vst) ? vst : null;
  const vstLabel = vstInfo && vstInfo.plugin
    ? (vstInfo.name || String(vstInfo.plugin).split(/[\\/]/).pop().replace(/\.vst3$/i, ''))
    : '';
  const acts = [
    {
      label: (on ? '✓ ' : '○ ') + '启用效果器（Ctrl+Shift+B）',
      run: () => {
        fxApply({ enabled: !on });
        toast(on ? '效果器已旁通' : '效果器已开启');
      }
    },
    { sep: true },
    { label: '内置效果链：EQ / 压缩 / 混响…', run: () => openFxPanel() },
    { label: '采样器：变调 / 循环 / 包络…', run: () => openSamplerPanel() },
    { label: vstLabel ? `VST3 插件：${vstLabel}…` : 'VST3 插件…', run: () => openVstPanel() }
  ];
  const cur = state.byPath.get(state.currentPath);
  const hasVstRender = !!(cur && cur.playPath && /[\\/]cache[\\/]vst[\\/]/i.test(cur.playPath));
  if (vstLabel && hasVstRender) acts.push({ label: '撤掉 VST 渲染，还原原始素材', run: () => vstRestore() });
  acts.push({ sep: true }, {
    label: '收起效果器窗口',
    run: () => {
      if (fxOpen) closeFxPanel();
      if (typeof samplerUi !== 'undefined' && samplerUi && samplerUi.open) closeSamplerPanel();
      if (vstInfo && vstInfo.open) closeVstPanel();
      if (synth.open) closeSynthPanel();
    }
  });
  showContextMenu(r.left, r.bottom + 4, null, acts);
}

function setFxRackPane(want) {
  const paneName = want || 'eq';
  const panel = $('fxPanel');
  if (!panel) return;
  panel.dataset.fxTab = paneName;
  for (const b of panel.querySelectorAll('#fxRackTabs [data-fx-pane], #fxChainBar [data-fx-pane]')) {
    b.classList.toggle('active', b.dataset.fxPane === paneName);
  }
  for (const pane of panel.querySelectorAll('.fx-pane[data-fx-pane]')) {
    pane.classList.toggle('hidden', pane.dataset.fxPane !== paneName);
  }
  if (paneName === 'vst') {
    ensureVstDom();
    renderVstFavChips();
    if (!vst.plugins.length) vstScan();
  } else if (fxStudioCtl) {
    requestAnimationFrame(() => fxStudioCtl.sync());
  }
}

function openFxPanel(pane = null) {
  closeOtherDrawers('fx');
  fxOpen = true;
  $('fxScrim').classList.remove('hidden');
  $('fxPanel').classList.remove('hidden');
  if (pane) setFxRackPane(pane);
  syncFxUI();
  syncFxPresetUI();
}

function closeFxPanel() {
  fxOpen = false;
  vst.open = false;
  // 3.5.0 关闭效果器面板时自动优雅关闭原厂插件窗口并停止实时监听流，绝不残留在屏幕上
  if (vst.editorOpen) {
    player.disableVstLive();
    void sb.invoke('vst:close-editor').catch(() => {});
  }
  $('fxScrim').classList.add('hidden');
  $('fxPanel').classList.add('hidden');
  const el = document.activeElement;
  if (el && el.closest && el.closest('#fxPanel')) el.blur();
}

function toggleFxPanel() {
  if (fxOpen) closeFxPanel();
  else openFxPanel();
}

/** 快速旁通：保留参数，只把效果器从试听链里摘掉（导出仍按参数走）。 */
function fxBypass() {
  const before = captureAudioFxSnap();
  const on = !state.fx.enabled;
  fxApply({ enabled: on });
  recordAudioFxHistory(on ? '开启效果器' : '旁通效果器', before, captureAudioFxSnap());
  toast(on ? '效果器已开启' : '效果器已旁通');
}

/** 从 WAV 头读采样率，导出时按原采样率解码，避免被声卡采样率重采样一遍。 */
function peekWavRate(buf) {
  try {
    const v = new DataView(buf);
    const tag = (off) => String.fromCharCode(v.getUint8(off), v.getUint8(off + 1), v.getUint8(off + 2), v.getUint8(off + 3));
    if (tag(0) === 'RIFF' && tag(8) === 'WAVE') {
      const rate = v.getUint32(24, true);
      if (rate >= 8000 && rate <= 384000) return rate;
    }
  } catch { /* ignore */ }
  return 0;
}

async function fxExport() {
  const it = state.byPath.get(state.currentPath) ||
    (state.selection.size === 1 ? state.byPath.get([...state.selection][0]) : null);
  const note = $('fxNote');
  if (!it) {
    if (note) note.textContent = '先在列表里选一个音频。';
    toast('先选中一个音频');
    return;
  }
  const btn = $('fxExport');
  if (btn) btn.disabled = true;
  try {
    if (note) note.textContent = '正在读取原始音频…';
    const src = it.playPath || it.path;
    const res = await fetch(audioUrl(src));
    if (!res.ok) throw new Error('读取音频失败（' + res.status + '）');
    const buf = await res.arrayBuffer();

    if (note) note.textContent = '正在解码…';
    const rate = peekWavRate(buf);
    const decodeCtx = rate ? new OfflineAudioContext(2, 1, rate) : player.ctx;
    let audio;
    try {
      audio = await decodeCtx.decodeAudioData(buf.slice(0));
    } catch {
      // 有些格式（APE/WMA 等）浏览器解不了，说明清楚而不是报个看不懂的错
      throw new Error('这个格式解不开（' + extOf(it.name).toUpperCase() + '），先转成 WAV 再处理');
    }

    if (note) note.textContent = '正在离线渲染效果…';
    const out = await renderOffline(audio, state.fx);

    if (note) note.textContent = '正在编码 24-bit WAV…';
    const wav = encodeWav24(out);
    const peak = bufferPeakDb(out);
    const base = it.name.replace(/\.[^.]+$/, '');
    const r = await sb.invoke('audio:save-wav', {
      buffer: wav,
      name: base + ' (fx).wav',
      dir: it.dir || undefined
    });
    if (r && r.ok) {
      if (note) {
        note.textContent = `已导出 ${r.path}（${fmtSize(r.size)}，${out.sampleRate} Hz，峰值 ${peak.toFixed(1)} dBFS）`;
      }
      toast('已导出处理后的音频');
    } else if (r && r.canceled) {
      if (note) note.textContent = '已取消。';
    } else {
      if (note) note.textContent = '导出失败：' + (r && r.error ? r.error : '未知错误');
    }
  } catch (err) {
    if (note) note.textContent = '导出失败：' + (err && err.message ? err.message : err);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ===========================================================================
// 生成底噪（把库里的几条素材缝成一条可循环的环境声）
//
// 流程分两段：先用模型把需求拆成检索词、再从库里召回候选，然后让模型按频率/质感
// 把候选分成若干层；真正的声音合成全在 synth.js（纯数组运算），这里只负责
// 读参数、喂 URL、把结果编码成 WAV 并给用户试听。生成的条目默认不写盘，
// 只有点「保存并入库」才走 synth:save 落到 <数据目录>\generated。
// ===========================================================================
const synth = {
  open: false,
  busy: false,
  plan: [],
  // 纹理参数（模式为 texture / hybrid 时才有）：面板上要显示这一条
  texture: null,
  result: null,
  // 一次可以生成好几条候选：各自带自己的 plan / stats / 预览文件路径
  candidates: [],
  active: -1,
  detailIdx: -1,
  liveBusy: false,
  liveAgain: false,
  detailOpen: false,
  opts: { ...SYNTH_DEFAULTS, mode: 'stitch', color: 'brown' }
};

// 试听用的是 blob URL，重生成时要把它收回，否则一条条攒着不放
let synthObjectUrl = '';

function synthStatus(text, kind = '') {
  const el = $('synthStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-status' + (kind ? ' ' + kind : '');
}

/** 数字格式化：stats 里缺字段时别显示 NaN，直接给个破折号。 */
function synthNum(v, digits = 1) {
  return Number.isFinite(Number(v)) ? Number(v).toFixed(digits) : '—';
}

/** 面板上几个控件 → 夹紧后的参数。以界面为准，别信内存里的旧值。 */
function synthReadOpts() {
  const num = (id, dflt) => {
    const el = $(id);
    const v = el ? Number(el.value) : NaN;
    return Number.isFinite(v) ? v : dflt;
  };
  const modeEl = $('synthMode');
  const mode = modeEl ? String(modeEl.value || 'stitch') : 'stitch';
  const colorEl = $('synthColor');
  const color = colorEl ? String(colorEl.value || 'brown') : 'brown';
  // clampSynth 只认识它自己那几个字段，mode / color 会被丢掉，所以夹完再挂回去
  const layersEl = $('synthLayers');
  const layersRaw = layersEl ? String(layersEl.value) : '';
  const layersAuto = layersRaw === 'auto';
  const base = clampSynth({
    ...synth.opts,
    seconds: num('synthSecondsN', SYNTH_DEFAULTS.seconds),
    layers: layersAuto ? SYNTH_DEFAULTS.layers : num('synthLayers', SYNTH_DEFAULTS.layers),
    targetLufs: num('synthLufs', SYNTH_DEFAULTS.targetLufs)
  });
  return {
    ...base,
    layersAuto,
    mode: ['stitch', 'texture', 'hybrid'].includes(mode) ? mode : 'stitch',
    color: ['brown', 'pink', 'white'].includes(color) ? color : 'brown'
  };
}

/** 一条候选压成一行给模型看：名字 + 所在目录 + 时段标签（时间错了是最容易被听出来的错）。 */
// 一条素材听着像不像是「合成音色 / 设计音效」而不是现场录音。
// 造「夜晚马路」出来像星球大战，多半是挑到了 Drone / Synth / Laser 这类音色库。
const SYNTHY_RE = /(drone|synth|tonal|laser|sci[-_ ]?fi|scifi|pad|atmos(?:phere)?\s*design|designed|sound\s*design|texture|resonance|pulse|bleep|glitch|riser|impulse\s*design|合成|电子音|科幻)/i;
function synthIsSynthetic(it) {
  const hay = `${(it && it.name) || ''} ${(it && it.path) || ''}`;
  return SYNTHY_RE.test(hay);
}
const WANT_SYNTH_RE = /(合成|电子|科幻|sci-?fi|laser|drone|pad|星际|太空|未来|机器|机械|信号|蜂鸣)/i;

function synthCandidateLine(it) {
  const dir = String(it.dir || '');
  const where = dir ? dir.split(/[\\/]/).filter(Boolean).slice(-1)[0] : '';
  const desc = where || (it.meta && it.meta.container ? String(it.meta.container) : '');
  const tag = synthTimeTag(it);
  const tagText = tag === 'day' ? '[白天]' : (tag === 'night' ? '[夜]' : (tag === 'dawn' ? '[晨昏]' : ''));
  // 合成音色也标出来：提示词里让模型「除非明说要电子/科幻，否则别选」，没有这个标注那句话就是空的
  const synthText = synthIsSynthetic(it) ? '[合成音色]' : '';
  return String(it.name || '') + (desc ? ' — ' + desc : '') + tagText + synthText;
}

/* --------------------------------------------------------------------------
   时段判定：白天的鸟叫 / 夜晚的蟋蟀，是两条完全不同的底噪。
   素材库的命名习惯很统一（day / night / morning / 夜 / 晨），所以用关键词就够，
   真拿不准就返回 'any'，交给模型自己判断。
   -------------------------------------------------------------------------- */

const TIME_DAY_RE = /(^|[^a-z])(day|midday|noon|afternoon|morning|sunrise|dawn|am\b)/i;
const TIME_NIGHT_RE = /(^|[^a-z])(night|nite|midnight|evening|dusk|sunset|owl|bat|cricket|frog)/i;
const TIME_DAY_CN = /(白天|白昼|正午|中午|午后|清晨|早晨|早上|晨间|日出)/;
const TIME_NIGHT_CN = /(夜晚|夜里|夜间|深夜|午夜|凌晨|傍晚|黄昏|日落|夜)/;

function synthTimeTag(it) {
  const s = String((it && (it.name || '')) + ' ' + (it && it.dir ? it.dir : '')).toLowerCase();
  const dayEn = TIME_DAY_RE.test(s);
  const nightEn = TIME_NIGHT_RE.test(s);
  if (dayEn && !nightEn) return 'day';
  if (nightEn && !dayEn) return 'night';
  if (TIME_DAY_CN.test(s) && !TIME_NIGHT_CN.test(s)) return 'day';
  if (TIME_NIGHT_CN.test(s) && !TIME_DAY_CN.test(s)) return 'night';
  return 'any';
}

/** 需求里的时段；判断不出来就 any。 */
function synthQueryTime(q) {
  const s = String(q || '').toLowerCase();
  if (TIME_NIGHT_CN.test(s) || /(night|midnight|evening|dusk)/.test(s)) return 'night';
  if (TIME_DAY_CN.test(s) || /(daytime|morning|noon|afternoon|sunrise)/.test(s)) return 'day';
  return 'any';
}

/** 面板里那串「每层用了哪几条素材」，生成完用来核对缝合来源。 */
function renderSynthLayers() {
  // 层列表已经搬进「参数」面板（内嵌在候选行下面），这里只保留兼容入口
  const box = $('synthLayerList');
  if (!box) return;
  if (!box) return;
  const tex = synth.texture;
  if (!synth.plan.length && !tex) { box.innerHTML = ''; return; }
  const head = tex
    ? `<div class="synth-layer"><b>纹理：${escapeHtml(tex.colorLabel || tex.color || '')}</b><span>`
      + `低切 ${Math.round(tex.lowCut)} Hz · 高切 ${Math.round(tex.highCut)} Hz · 呼吸 ${Number(tex.lfoRate).toFixed(2)} Hz`
      + ` · 起伏 ${Math.round(tex.gust * 100)}%`
      + (tex.rumble > 0 ? ` · 低频轰鸣 ${Math.round(tex.rumble * 100)}%` : '')
      + (tex.why ? `；${escapeHtml(tex.why)}` : '')
      + (tex.degraded ? '（本地规则）' : '')
      + '</span></div>'
    : '';
  const layers = synth.plan.map((layer, i) => {
    const label = layer && layer.label ? String(layer.label) : ('第 ' + (i + 1) + ' 层');
    const gain = Number(layer && layer.gainDb);
    const gainText = Number.isFinite(gain) ? ` <i>${gain > 0 ? '+' : ''}${gain} dB</i>` : '';
    const names = (layer && Array.isArray(layer.items) ? layer.items : [])
      .map((it) => escapeHtml(it.name || ''))
      .join('、');
    const why = layer && layer.why ? `<em>${escapeHtml(layer.why)}</em>` : '';
    return `<div class="synth-layer"><b>${escapeHtml(label)}${gainText}</b><span>${names || '（这一层没取到素材）'}</span>${why}</div>`;
  }).join('');
  box.innerHTML = head + layers;
}

function syncSynthModeUi() {
  // 只有纹理/混合才用到噪声底色；缝合模式下这栏灰掉，免得误以为它在起作用。
  // 注意要读下拉框的当前值（synth.opts 是上一次「生成」时才写的，读它会慢一拍）
  const sel = $('synthMode');
  const mode = sel ? String(sel.value || 'stitch') : ((synth && synth.opts && synth.opts.mode) || 'stitch');
  const color = $('synthColor');
  if (color) color.disabled = mode === 'stitch';
}

function openSynthPanel() {
  // 合成现在是 AI 工作台的第二个板块，不再是独立抽屉
  if (!state.ai.open) openAiPanel();
  setAiTab('synth');
  renderSynthLayers();
  renderSynthCandidates();
  synthStatus(synth.candidates.length
    ? '已经有生成好的候选，可以试听 / 参数 / 入库，也可以改需求再生成一批'
    : '写一句需求，点「生成」');
}

function closeSynthPanel() {
  synthStop();
  setAiTab('search');
}

function isCliProfile(p) {
  const prov = agentProviderOf(p);
  return prov === 'codebuddy' || prov === 'claude' || prov === 'codex' || prov === 'gemini';
}

/** 两个板块顶部的模型条：同时支持「本机 CLI 模型」与「云端 API 配置」一键切换，互不删除 */
// ---------------------------------------------------------------------------
// 3.6.0 官方模型品牌 SVG 图标（见 brand-icons.js）+ 思考强度 + 积分/余额/消耗实时展示
// ---------------------------------------------------------------------------

const EFFORT_ITEMS = [
  { id: 'auto', short: '默认', shortEn: 'Auto', name: '默认思考', desc: '跟随模型默认' },
  { id: 'low', short: '低', shortEn: 'Low', name: '低强度', desc: '响应更快、更省积分' },
  { id: 'medium', short: '中', shortEn: 'Med', name: '中等思考', desc: '速度与精度均衡' },
  { id: 'high', short: '高', shortEn: 'High', name: '高强度', desc: '复杂描述深度分析' },
  { id: 'max', short: '极致', shortEn: 'Max', name: '极致思考', desc: '最强推理（耗时长）' },
  { id: 'off', short: '关', shortEn: 'Off', name: '关闭思考', desc: '兼容模型直出结果' }
];

function fmtTokShort(n) {
  const v = Number(n) || 0;
  if (v >= 1e6) return (v / 1e6).toFixed(2) + 'M';
  if (v >= 1000) return (v / 1000).toFixed(1) + 'k';
  return String(Math.round(v));
}

function fmtCreditsNum(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '0';
  if (v === 0) return '0';
  if (v < 0.01) return v.toFixed(4).replace(/0+$/, '').replace(/\.$/, '');
  return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

function beginAiSearchUsage() {
  state.aiUsage.lastCredits = 0;
  state.aiUsage.lastHasCredits = false;
  state.aiUsage.lastTokens = 0;
  state.aiUsage.lastStages = [];
  renderAiTelemetry();
}

function recordAiUsage(res, stage = '') {
  if (!res || typeof res !== 'object') return;
  const u = res.usage || null;
  const tok = u
    ? (Number(u.total_tokens) || ((Number(u.prompt_tokens || u.inputTokens) || 0) + (Number(u.completion_tokens || u.outputTokens) || 0)))
    : 0;
  const hasCred = !!(res.hasCredits || (res.provider === 'codebuddy' && Number.isFinite(Number(res.credits))));
  const cred = hasCred ? Math.max(0, Number(res.credits) || 0) : 0;
  if (tok > 0) {
    state.aiUsage.lastTokens += tok;
    state.aiUsage.totalTokens += tok;
  }
  if (hasCred) {
    state.aiUsage.lastHasCredits = true;
    state.aiUsage.totalHasCredits = true;
    state.aiUsage.lastCredits = (Number(state.aiUsage.lastCredits) || 0) + cred;
    state.aiUsage.totalCredits += cred;
  }
  if (stage || res.model) {
    state.aiUsage.lastStages.push({
      stage: stage || 'chat',
      model: res.model || '',
      credits: hasCred ? cred : null,
      tokens: tok
    });
  }
  renderAiTelemetry();
}

async function refreshAiBalance({ silent = false } = {}) {
  const cli = state.agentCli || { mode: 'api' };
  if (cli.mode === 'cli') {
    state.aiUsage.balance = { ok: true, kind: cli.cliId === 'codebuddy' ? 'codebuddy' : 'cli', supportsBalance: false };
    renderAiTelemetry();
    return state.aiUsage.balance;
  }
  if (state.aiUsage.balanceFetching) return state.aiUsage.balance;
  state.aiUsage.balanceFetching = true;
  const btn = $('aiBalanceRefresh');
  if (btn) btn.disabled = true;
  try {
    const r = await sb.invoke('agent:balance', { mode: 'api' });
    state.aiUsage.balance = r || null;
    renderAiTelemetry();
    if (!silent && r && r.supportsBalance) {
      toast(r.ok && r.formatted ? `当前 API 余额：${r.formatted}` : ('余额刷新失败：' + (r.error || '未知错误')));
    }
    return r;
  } catch {
    return null;
  } finally {
    state.aiUsage.balanceFetching = false;
    if (btn) btn.disabled = false;
  }
}

function getActiveCbModelMeta() {
  const cli = state.agentCli || {};
  if (cli.mode !== 'cli' || cli.cliId !== 'codebuddy') return null;
  const list = Array.isArray(state.codebuddyModels) ? state.codebuddyModels : [];
  return list.find((m) => m && m.id === cli.cliModel) || null;
}

function renderAiTelemetry() {
  const bar = $('aiTelemetryBar');
  const txt = $('aiCostText');
  const refBtn = $('aiBalanceRefresh');
  if (!bar || !txt) return;
  if (state.ai.offline) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const cli = state.agentCli || { mode: 'api' };
  const u = state.aiUsage;

  if (cli.mode === 'cli' && cli.cliId === 'codebuddy') {
    if (refBtn) refBtn.classList.add('hidden');
    const meta = getActiveCbModelMeta();
    const mult = String(meta?.credits || '').replace(/\s*credits?/i, '').trim();
    const isFree = /x0\.00/i.test(mult) || /free/i.test(String(cli.cliModel || ''));
    const multHtml = isFree
      ? `<span class="ai-cost-free">◇ ${escapeHtml(tr('限时免费'))}</span>`
      : (mult ? `<span>◇ ${escapeHtml(tr('倍率'))} <b>${escapeHtml(mult)}</b></span>` : `<span>◇ ${escapeHtml(tr('CodeBuddy 积分'))}</span>`);

    if (u.totalHasCredits || u.totalTokens > 0) {
      const unitCred = escapeHtml(tr('积分'));
      const curStr = u.lastHasCredits
        ? (u.lastCredits === 0 ? `<span class="ai-cost-free">${escapeHtml(tr('免费'))}</span>` : `<b>${fmtCreditsNum(u.lastCredits)}</b> ${unitCred}`)
        : (u.lastTokens > 0 ? `<b>${fmtTokShort(u.lastTokens)}</b> tok` : '—');
      const totStr = u.totalHasCredits
        ? `${escapeHtml(tr('累计'))} <b>${fmtCreditsNum(u.totalCredits)}</b> ${unitCred}` + (u.totalTokens > 0 ? ` (${fmtTokShort(u.totalTokens)} tok)` : '')
        : `${escapeHtml(tr('累计'))} <b>${fmtTokShort(u.totalTokens)}</b> tok`;
      txt.innerHTML = `${multHtml} · ${escapeHtml(tr('本次'))} ${curStr} · ${totStr}`;
    } else {
      txt.innerHTML = `${multHtml} · ${escapeHtml(tr('检索后实时显示本次与累计积分消耗'))}`;
    }
    const stageTip = u.lastStages.length
      ? `\n${tr('本次各阶段')}：` + u.lastStages.map((s) => `${s.stage}(${s.model || '?'}): ${s.credits !== null ? fmtCreditsNum(s.credits) + ' ' + tr('积分') : ''}${s.tokens ? ' ' + fmtTokShort(s.tokens) + 'tok' : ''}`).join(' → ')
      : '';
    bar.title = tr('CodeBuddy CLI 实时返回单次/会话积分账本与 Token 消耗（WorkBuddy 账号总剩余积分请在 WorkBuddy 客户端查看）。') + stageTip;
    return;
  }

  if (cli.mode === 'cli') {
    if (refBtn) refBtn.classList.add('hidden');
    const cliLbl = escapeHtml(CLI_LABELS[cli.cliId] || cli.cliId);
    txt.innerHTML = u.totalTokens > 0
      ? `${escapeHtml(tr('本机'))} ${cliLbl} · ${escapeHtml(tr('本次'))} <b>${fmtTokShort(u.lastTokens)}</b> tok · ${escapeHtml(tr('累计'))} <b>${fmtTokShort(u.totalTokens)}</b> tok`
      : `${escapeHtml(tr('本机'))} ${cliLbl} · ${escapeHtml(tr('免密钥直连'))}`;
    bar.title = tr('本机无头 CLI 调用统计');
    return;
  }

  const bal = u.balance;
  const showBalRefresh = !!(bal && bal.supportsBalance);
  if (refBtn) refBtn.classList.toggle('hidden', !showBalRefresh);
  const parts = [];
  if (bal && bal.supportsBalance) {
    if (bal.ok && bal.formatted) parts.push(`${escapeHtml(tr('余额'))} <span class="ai-cost-bal">${escapeHtml(bal.formatted)}</span>`);
    else parts.push(`${escapeHtml(tr('余额'))} <b>${escapeHtml(tr('暂不可用'))}</b>`);
  }
  if (u.totalTokens > 0) {
    parts.push(`${escapeHtml(tr('本次'))} <b>${fmtTokShort(u.lastTokens)}</b> tok`);
    parts.push(`${escapeHtml(tr('累计'))} <b>${fmtTokShort(u.totalTokens)}</b> tok`);
  } else if (!parts.length) {
    parts.push(escapeHtml(tr('云端 API 就绪 · 检索后实时显示 Token 消耗')));
  }
  txt.innerHTML = parts.join(' · ');
  bar.title = bal && bal.supportsBalance
    ? tr('已支持实时查询余额（DeepSeek / OpenRouter / Moonshot / SiliconFlow），点击右侧 ↻ 可手动刷新')
    : tr('当前服务商未开放通用余额查询接口，仅实时统计本次与累计 Token 消耗');
}

function closeAiPopMenus(includeRoles = false) {
  const m1 = $('aiModelMenu');
  const m2 = $('aiEffortMenu');
  if (m1) m1.classList.add('hidden');
  if (m2) m2.classList.add('hidden');
  const t1 = $('aiModelTrigger');
  const t2 = $('aiEffortBtn');
  if (t1) t1.classList.remove('open');
  if (t2) t2.classList.remove('open');
  if (includeRoles) {
    const dr = $('aiRolesDrawer');
    const pl = $('aiRolesPill');
    if (dr) dr.classList.add('hidden');
    if (pl) pl.classList.remove('open');
  }
}

/** 3.6.0 通用顶层视口边界钳制定位：确保菜单永远挂载在 document.body 下且绝不超出软件四边 */
function positionFixedPop(menu, anchor, opts = {}) {
  if (!menu || !anchor) return;
  if (menu.parentElement !== document.body) document.body.appendChild(menu);
  const pad = 10;
  const gap = 5;
  const r = anchor.getBoundingClientRect();
  const availBelow = Math.max(0, window.innerHeight - r.bottom - gap - pad);
  const availAbove = Math.max(0, r.top - gap - pad);
  const wantMaxH = Math.min(opts.maxHeight || 360, window.innerHeight - pad * 2);

  if (opts.minWidth) menu.style.minWidth = Math.round(Math.min(opts.minWidth, window.innerWidth - pad * 2)) + 'px';
  else menu.style.minWidth = '';

  menu.style.maxHeight = Math.round(wantMaxH) + 'px';
  menu.style.visibility = 'hidden';
  menu.classList.remove('hidden');

  const naturalH = menu.scrollHeight || menu.offsetHeight || 220;
  let placeAbove = false;
  let maxH = wantMaxH;
  if (naturalH <= availBelow || availBelow >= wantMaxH) {
    placeAbove = false;
    maxH = Math.min(wantMaxH, Math.max(120, availBelow));
  } else if (availAbove > availBelow) {
    placeAbove = true;
    maxH = Math.min(wantMaxH, Math.max(120, availAbove));
  } else {
    placeAbove = false;
    maxH = Math.min(wantMaxH, Math.max(120, availBelow));
  }
  menu.style.maxHeight = Math.round(maxH) + 'px';

  const mw = menu.offsetWidth || 268;
  const mh = menu.offsetHeight || Math.min(naturalH, maxH);
  let left = opts.alignRight ? (r.right - mw) : r.left;
  if (left + mw > window.innerWidth - pad) left = window.innerWidth - mw - pad;
  if (left < pad) left = pad;

  let top = placeAbove ? (r.top - mh - gap) : (r.bottom + gap);
  if (top + mh > window.innerHeight - pad) top = window.innerHeight - mh - pad;
  if (top < pad) top = pad;

  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  menu.style.visibility = '';
}

// ---------------------------------------------------------------------------
// 3.6.0 窗口内边界钳制自定义下拉（彻底杜绝 Windows 原生 <select> 冲出软件边框）
// ---------------------------------------------------------------------------
const boundedSelectMap = new Map();
let activeSbSelect = null;

function resolveModelOptionMeta(sel, val, label) {
  const isModelSel = sel && sel.dataset && sel.dataset.sbModelIcons === '1';
  if (!isModelSel) return { iconHtml: '', badge: '', badgeCls: '', display: label };
  const raw = String(val || '');
  if (!raw) {
    return { iconHtml: '', badge: '', badgeCls: '', display: label };
  }
  let modelId = raw;
  let providerHint = '';
  if (raw.startsWith('codebuddy:')) {
    modelId = raw.slice('codebuddy:'.length);
    providerHint = 'codebuddy';
  } else if (raw.startsWith('cli:')) {
    const rest = raw.slice(4);
    const idx = rest.indexOf(':');
    providerHint = idx >= 0 ? rest.slice(0, idx) : rest;
    modelId = idx >= 0 ? rest.slice(idx + 1) : rest;
  } else if (raw.startsWith('profile:')) {
    const pid = raw.slice('profile:'.length);
    const prof = ((state.agentProfiles && state.agentProfiles.profiles) || []).find((p) => p.id === pid);
    modelId = prof ? (prof.model || prof.name || raw) : raw;
    providerHint = prof ? (prof.baseUrl || '') : '';
  } else if (sel.id === 'cliModelSelect') {
    providerHint = (state.agentCli && state.agentCli.cliId) || 'codebuddy';
  }
  const cbMeta = (providerHint === 'codebuddy')
    ? (state.codebuddyModels || []).find((m) => m && m.id === modelId)
    : null;
  let badge = '';
  let badgeCls = '';
  let display = label;
  if (cbMeta) {
    const mult = String(cbMeta.credits || '').replace(/\s*credits?/i, '').trim();
    const isFree = /x0\.00/i.test(mult) || /free/i.test(modelId);
    badge = isFree ? tr('限时免费') : mult;
    badgeCls = isFree ? 'free' : (mult ? 'muted' : '');
    display = (cbMeta.name && cbMeta.name !== cbMeta.id) ? cbMeta.name : cbMeta.id;
  } else if (raw.startsWith('profile:')) {
    badge = 'API';
    badgeCls = 'muted';
  }
  return {
    iconHtml: modelBrandSvg(modelId, providerHint),
    badge,
    badgeCls,
    display
  };
}

function closeSbSelectMenu() {
  const menu = $('sbSelectMenu');
  if (menu) menu.classList.add('hidden');
  if (activeSbSelect) {
    const rec = boundedSelectMap.get(activeSbSelect);
    if (rec && rec.btn) rec.btn.classList.remove('open');
    activeSbSelect = null;
  }
}

function syncBoundedSelect(sel) {
  if (typeof sel === 'string') sel = $(sel);
  if (!sel) return;
  const rec = boundedSelectMap.get(sel);
  if (!rec) return;
  const { btn, icoEl, txtEl, tagEl } = rec;
  const isHidden = sel.classList.contains('hidden');
  btn.classList.toggle('hidden', isHidden);
  btn.disabled = !!sel.disabled;
  if (sel.title) btn.title = sel.title;
  const opt = sel.options && sel.selectedIndex >= 0 ? sel.options[sel.selectedIndex] : null;
  const rawVal = opt ? opt.value : (sel.value || '');
  const rawLabel = opt ? (opt.textContent || opt.label || rawVal) : '';
  const skipI18n = sel.hasAttribute('data-i18n-skip');
  const displayRaw = skipI18n ? rawLabel : tr(rawLabel);
  const meta = resolveModelOptionMeta(sel, rawVal, displayRaw);
  if (icoEl) {
    if (meta.iconHtml) {
      icoEl.innerHTML = meta.iconHtml;
      icoEl.classList.remove('hidden');
    } else {
      icoEl.textContent = '';
      icoEl.classList.add('hidden');
    }
  }
  if (txtEl) txtEl.textContent = meta.display || tr('选择…');
  if (tagEl) {
    if (meta.badge) {
      tagEl.textContent = meta.badge;
      tagEl.className = 'ai-model-trigger-tag' + (meta.badgeCls === 'free' ? ' free' : '');
    } else {
      tagEl.textContent = '';
      tagEl.className = 'ai-model-trigger-tag hidden';
    }
  }
}

function syncAllBoundedSelects() {
  for (const sel of boundedSelectMap.keys()) syncBoundedSelect(sel);
}

function openSbSelectMenu(sel) {
  const menu = $('sbSelectMenu');
  const rec = boundedSelectMap.get(sel);
  if (!menu || !rec || sel.disabled) return;
  const wasSame = activeSbSelect === sel && !menu.classList.contains('hidden');
  closeSbSelectMenu();
  if (wasSame) return;

  const isInsideRoles = !!(sel.closest && sel.closest('#aiRolesDrawer'));
  closeAiPopMenus(!isInsideRoles);

  activeSbSelect = sel;
  rec.btn.classList.add('open');

  const skipI18n = sel.hasAttribute('data-i18n-skip');
  const curVal = sel.value;
  const totalOpts = sel.options ? sel.options.length : 0;

  menu.textContent = '';
  let filterInp = null;
  if (totalOpts >= 12) {
    const sw = document.createElement('div');
    sw.className = 'sb-sel-search-wrap';
    filterInp = document.createElement('input');
    filterInp.type = 'text';
    filterInp.className = 'sb-sel-search';
    filterInp.placeholder = tr('搜索过滤…');
    filterInp.spellcheck = false;
    filterInp.autocomplete = 'off';
    sw.appendChild(filterInp);
    menu.appendChild(sw);
  }

  const listWrap = document.createElement('div');
  listWrap.className = 'sb-sel-list';
  menu.appendChild(listWrap);

  const renderOptions = (q = '') => {
    const needle = String(q || '').trim().toLowerCase();
    listWrap.textContent = '';
    let rendered = 0;

    const appendOpt = (opt) => {
      if (!opt || opt.hidden) return false;
      const val = opt.value;
      const rawTxt = opt.textContent || opt.label || val;
      const labelTxt = skipI18n ? rawTxt : tr(rawTxt);
      const meta = resolveModelOptionMeta(sel, val, labelTxt);
      if (needle && !meta.display.toLowerCase().includes(needle) && !String(val).toLowerCase().includes(needle) && !rawTxt.toLowerCase().includes(needle)) {
        return false;
      }
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ai-pop-item' + (val === curVal ? ' selected' : '');
      btn.disabled = !!opt.disabled;
      if (meta.iconHtml) {
        const ico = document.createElement('span');
        ico.className = 'ai-brand-ico';
        ico.innerHTML = meta.iconHtml;
        btn.appendChild(ico);
      }
      const nm = document.createElement('span');
      nm.className = 'ai-pop-name';
      nm.textContent = meta.display;
      btn.appendChild(nm);
      if (meta.badge) {
        const b = document.createElement('span');
        b.className = 'ai-pop-badge' + (meta.badgeCls ? ' ' + meta.badgeCls : '');
        b.textContent = meta.badge;
        btn.appendChild(b);
      }
      const chk = document.createElement('span');
      chk.className = 'ai-pop-check';
      chk.textContent = val === curVal ? '✓' : '';
      btn.appendChild(chk);
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeSbSelectMenu();
        if (sel.value !== val) {
          sel.value = val;
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }
        syncBoundedSelect(sel);
      });
      listWrap.appendChild(btn);
      rendered++;
      return true;
    };

    for (const child of sel.children) {
      if (child.tagName === 'OPTGROUP') {
        const grpLabel = skipI18n ? child.label : tr(child.label);
        const matching = [];
        for (const opt of child.children) {
          if (opt.tagName !== 'OPTION' || opt.hidden) continue;
          const val = opt.value;
          const rawTxt = opt.textContent || opt.label || val;
          const labelTxt = skipI18n ? rawTxt : tr(rawTxt);
          const meta = resolveModelOptionMeta(sel, val, labelTxt);
          if (!needle || meta.display.toLowerCase().includes(needle) || String(val).toLowerCase().includes(needle) || rawTxt.toLowerCase().includes(needle)) {
            matching.push(opt);
          }
        }
        if (matching.length) {
          if (listWrap.children.length) {
            const sep = document.createElement('div');
            sep.className = 'ai-pop-sep';
            listWrap.appendChild(sep);
          }
          if (grpLabel) {
            const g = document.createElement('div');
            g.className = 'ai-pop-group';
            g.textContent = grpLabel;
            listWrap.appendChild(g);
          }
          for (const opt of matching) appendOpt(opt);
        }
      } else if (child.tagName === 'OPTION') {
        appendOpt(child);
      }
    }

    if (!rendered) {
      const empty = document.createElement('div');
      empty.className = 'sb-sel-empty';
      empty.textContent = tr('无匹配项');
      listWrap.appendChild(empty);
    }
  };

  renderOptions('');
  if (filterInp) {
    filterInp.addEventListener('input', () => renderOptions(filterInp.value));
    filterInp.addEventListener('click', (e) => e.stopPropagation());
    filterInp.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); closeSbSelectMenu(); }
    });
  }

  const trigRect = rec.btn.getBoundingClientRect();
  positionFixedPop(menu, rec.btn, {
    minWidth: Math.max(210, Math.min(340, trigRect.width)),
    maxHeight: 340
  });

  const selItem = listWrap.querySelector('.ai-pop-item.selected');
  if (selItem && typeof selItem.scrollIntoView === 'function') {
    selItem.scrollIntoView({ block: 'nearest' });
  }
  if (filterInp) setTimeout(() => filterInp.focus(), 10);
}

function enhanceBoundedSelect(id, opts = {}) {
  const sel = typeof id === 'string' ? $(id) : id;
  if (!sel || boundedSelectMap.has(sel)) return;
  if (opts.modelIcons) sel.dataset.sbModelIcons = '1';
  sel.classList.add('sb-sel-native');
  sel.tabIndex = -1;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'sb-sel-trigger' + (opts.compact ? ' compact' : '') + (opts.inline ? ' inline' : '');
  btn.setAttribute('data-i18n-skip', '1');
  btn.setAttribute('aria-haspopup', 'listbox');

  const icoEl = document.createElement('span');
  icoEl.className = 'ai-brand-ico' + (opts.compact ? ' sm' : '') + ' hidden';
  const txtEl = document.createElement('span');
  txtEl.className = 'sb-sel-trigger-text';
  const tagEl = document.createElement('span');
  tagEl.className = 'ai-model-trigger-tag hidden';
  const caret = document.createElement('span');
  caret.className = 'ai-caret';
  caret.textContent = '▾';
  btn.append(icoEl, txtEl, tagEl, caret);

  sel.insertAdjacentElement('afterend', btn);
  boundedSelectMap.set(sel, { btn, icoEl, txtEl, tagEl, opts });

  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    openSbSelectMenu(sel);
  });
  sel.addEventListener('change', () => syncBoundedSelect(sel));

  const mo = new MutationObserver(() => syncBoundedSelect(sel));
  mo.observe(sel, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'class', 'title'] });
  syncBoundedSelect(sel);
}

function initBoundedSelects() {
  const modelIds = [
    ['cliModelSelect', { modelIcons: true }],
    ['agentRoleVision', { modelIcons: true }],
    ['agentRoleExpand', { modelIcons: true }],
    ['agentRoleRank', { modelIcons: true }],
    ['aiPopRoleVision', { modelIcons: true, compact: true }],
    ['aiPopRoleExpand', { modelIcons: true, compact: true }],
    ['aiPopRoleRank', { modelIcons: true, compact: true }]
  ];
  for (const [id, opts] of modelIds) enhanceBoundedSelect(id, opts);

  const regularIds = [
    ['cliAgentSelect', {}],
    ['agentProvider', {}],
    ['agentProfile', {}],
    ['genProvider', {}],
    ['genProfile', {}],
    ['selLang', {}],
    ['selAudioOut', {}],
    ['v36DedupeModeSel', { inline: true }],
    ['megaModeSel', { inline: true }],
    ['cacheMaxSel', { inline: true }],
    ['aiLimitSelect', { inline: true }],
    ['fxPreset', { inline: true }],
    ['vstPlugin', { compact: true }],
    ['vstName', { compact: true }],
    ['sboxModel', { compact: true }],
    ['genModelSelect', { compact: true }],
    ['genKind', { compact: true }],
    ['genCount', { compact: true }]
  ];
  for (const [id, opts] of regularIds) enhanceBoundedSelect(id, opts);
}

function openAiModelMenu() {
  const menu = $('aiModelMenu');
  const trig = $('aiModelTrigger');
  if (!menu || !trig) return;
  const wasOpen = !menu.classList.contains('hidden');
  closeAiPopMenus();
  if (wasOpen) return;

  const apiList = ((state.agentProfiles && state.agentProfiles.profiles) || []).filter((p) => !isCliProfile(p));
  const activeApi = (state.agentProfiles && state.agentProfiles.active) || '';
  const cli = state.agentCli || { mode: 'api', cliId: 'codebuddy', cliModel: 'hy4flash-free' };
  const installedClis = (Array.isArray(state.localAgents) ? state.localAgents : []).filter((a) => a.installed && a.id !== 'ollama');
  const cbModels = state.codebuddyModels && state.codebuddyModels.length
    ? state.codebuddyModels
    : CLI_MODEL_PRESETS.codebuddy.map((id) => ({ id, name: id }));
  const curVal = cli.mode === 'cli'
    ? `cli:${cli.cliId || 'codebuddy'}:${cli.cliModel || 'hy4flash-free'}`
    : (activeApi ? `api:${activeApi}` : '');

  menu.textContent = '';
  const addItem = (val, modelIdForIcon, displayName, badgeText, badgeCls, providerHint = '') => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-pop-item' + (val === curVal ? ' selected' : '');
    btn.dataset.val = val;
    const ico = document.createElement('span');
    ico.className = 'ai-brand-ico';
    ico.innerHTML = modelBrandSvg(modelIdForIcon, providerHint);
    const nm = document.createElement('span');
    nm.className = 'ai-pop-name';
    nm.textContent = displayName;
    btn.append(ico, nm);
    if (badgeText) {
      const b = document.createElement('span');
      b.className = 'ai-pop-badge' + (badgeCls ? ' ' + badgeCls : '');
      b.textContent = badgeText;
      btn.appendChild(b);
    }
    const chk = document.createElement('span');
    chk.className = 'ai-pop-check';
    chk.textContent = val === curVal ? '✓' : '';
    btn.appendChild(chk);
    btn.addEventListener('click', () => {
      closeAiPopMenus();
      void switchAiProfile(val);
    });
    menu.appendChild(btn);
  };

  if (cli.mode === 'cli' || installedClis.length) {
    const g = document.createElement('div');
    g.className = 'ai-pop-group';
    g.textContent = tr('⚡ 本机 Agent CLI（免密钥）');
    menu.appendChild(g);
    const curCliId = cli.cliId || 'codebuddy';
    const curModels = curCliId === 'codebuddy'
      ? cbModels
      : (CLI_MODEL_PRESETS[curCliId] || []).map((m) => ({ id: m, name: m }));
    for (const m of curModels) {
      const val = `cli:${curCliId}:${m.id}`;
      const mult = String(m.credits || '').replace(/\s*credits?/i, '').trim();
      const isFree = /x0\.00/i.test(mult) || /free/i.test(m.id);
      const badge = isFree ? tr('限时免费') : (mult || (curCliId !== 'codebuddy' ? (CLI_LABELS[curCliId] || curCliId) : ''));
      const bCls = isFree ? 'free' : (mult ? 'muted' : '');
      const lbl = m.name && m.name !== m.id && !/^\s*$/.test(m.name) ? m.name : m.id;
      addItem(val, m.id, lbl, badge, bCls, curCliId);
    }
    for (const ag of installedClis) {
      if (ag.id === curCliId) continue;
      const dm = (cli.modelsByCli && cli.modelsByCli[ag.id]) || (CLI_MODEL_PRESETS[ag.id] && CLI_MODEL_PRESETS[ag.id][0]) || '';
      if (!dm) continue;
      addItem(`cli:${ag.id}:${dm}`, dm, `${ag.name} · ${dm}`, 'CLI', 'muted', ag.id);
    }
  }

  if (apiList.length) {
    if (menu.children.length) {
      const sep = document.createElement('div');
      sep.className = 'ai-pop-sep';
      menu.appendChild(sep);
    }
    const g = document.createElement('div');
    g.className = 'ai-pop-group';
    g.textContent = tr('☁ 云端 API 接口');
    menu.appendChild(g);
    for (const p of apiList) {
      const base = p.name || p.model || tr('未命名');
      const lbl = p.model && !base.includes(p.model) ? `${base} · ${p.model}` : base;
      const badge = agentProviderOf(p) === 'ollama' ? tr('本地') : (p.keyTail ? `…${p.keyTail}` : 'API');
      addItem(`api:${p.id}`, p.model || p.name || '', lbl, badge, 'muted', p.baseUrl || '');
    }
  }

  const sep2 = document.createElement('div');
  sep2.className = 'ai-pop-sep';
  menu.appendChild(sep2);
  const foot = document.createElement('button');
  foot.type = 'button';
  foot.className = 'ai-pop-foot';
  foot.textContent = '⚙ ' + tr('配置接口 / 密钥…');
  foot.addEventListener('click', () => {
    closeAiPopMenus(true);
    setSettingsTab('ai');
    openSettings();
  });
  menu.appendChild(foot);

  trig.classList.add('open');
  positionFixedPop(menu, trig, { maxHeight: 360 });
}

function openAiEffortMenu() {
  const menu = $('aiEffortMenu');
  const trig = $('aiEffortBtn');
  if (!menu || !trig) return;
  const wasOpen = !menu.classList.contains('hidden');
  closeSbSelectMenu();
  closeAiPopMenus(true);
  if (wasOpen) return;

  const curEff = (state.agentRoles && state.agentRoles.effort) || 'auto';
  const cbMeta = getActiveCbModelMeta();
  const supSet = cbMeta && Array.isArray(cbMeta.effortOptions) && cbMeta.effortOptions.length
    ? new Set(cbMeta.effortOptions.map((o) => String(o.value || '').toLowerCase()))
    : null;

  menu.textContent = '';
  const g = document.createElement('div');
  g.className = 'ai-pop-group';
  g.textContent = tr('思考强度（Reasoning Effort）');
  menu.appendChild(g);

  for (const item of EFFORT_ITEMS) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-pop-item' + (item.id === curEff ? ' selected' : '');
    const nm = document.createElement('span');
    nm.className = 'ai-pop-name';
    nm.textContent = tr(item.name);
    const sub = document.createElement('span');
    sub.className = 'ai-pop-sub';
    if (supSet && item.id !== 'auto' && item.id !== 'off') {
      sub.textContent = supSet.has(item.id) ? tr('原生') : tr('自动就近');
    } else {
      sub.textContent = tr(item.desc);
    }
    const chk = document.createElement('span');
    chk.className = 'ai-pop-check';
    chk.textContent = item.id === curEff ? '✓' : '';
    btn.append(nm, sub, chk);
    btn.addEventListener('click', () => {
      closeAiPopMenus();
      void setAgentEffort(item.id);
    });
    menu.appendChild(btn);
  }
  trig.classList.add('open');
  positionFixedPop(menu, trig, { maxHeight: 300 });
}

async function setAgentEffort(eff) {
  const clean = String(eff || 'auto').trim().toLowerCase();
  state.agentRoles = { ...(state.agentRoles || {}), effort: clean };
  renderAiEffortUi();
  try {
    await sb.invoke('agent:roles-save', { effort: clean });
  } catch { /* ignore */ }
}

function renderAiEffortUi() {
  const eff = (state.agentRoles && state.agentRoles.effort) || 'auto';
  const info = EFFORT_ITEMS.find((x) => x.id === eff) || EFFORT_ITEMS[0];
  const lbl = $('aiEffortLabel');
  const btn = $('aiEffortBtn');
  if (lbl) lbl.textContent = tr(info.short, info.shortEn);
  if (btn) {
    btn.classList.toggle('custom', eff !== 'auto');
    btn.title = `${tr('思考强度')}：${tr(info.name)}（${tr(info.desc)}）`;
  }
}

function syncInlineRoleIcons() {
  for (const id of ['aiPopRoleVision', 'aiPopRoleExpand', 'aiPopRoleRank']) {
    syncBoundedSelect(id);
  }
}

function toggleAiRolesDrawer(force) {
  const drawer = $('aiRolesDrawer');
  const pill = $('aiRolesPill');
  if (!drawer) return;
  const isOpen = !drawer.classList.contains('hidden');
  const open = typeof force === 'boolean' ? force : !isOpen;
  if (open === isOpen) return;
  closeSbSelectMenu();
  if (open) closeAiPopMenus(false);
  drawer.classList.toggle('hidden', !open);
  if (pill) pill.classList.toggle('open', open);
  if (open) {
    renderAgentRolesUi();
    syncInlineRoleIcons();
    const anchor = pill || $('aiModelBar');
    positionFixedPop(drawer, anchor, { alignRight: true, maxHeight: 300 });
  }
}

function renderAiModelBar() {
  const apiList = ((state.agentProfiles && state.agentProfiles.profiles) || []).filter((p) => !isCliProfile(p));
  const activeApi = (state.agentProfiles && state.agentProfiles.active) || '';
  const cli = state.agentCli || { mode: 'api', cliId: 'codebuddy', cliModel: 'hy4flash-free' };
  const installedClis = (Array.isArray(state.localAgents) ? state.localAgents : []).filter((a) => a.installed && a.id !== 'ollama');
  const cbModels = state.codebuddyModels && state.codebuddyModels.length
    ? state.codebuddyModels
    : CLI_MODEL_PRESETS.codebuddy.map((id) => ({ id, name: id }));

  for (const id of ['aiModelSelect', 'synthModelSelect']) {
    const sel = $(id);
    if (!sel) continue;
    sel.textContent = '';

    let hasAny = false;
    if (cli.mode === 'cli' || installedClis.length) {
      const grpCli = document.createElement('optgroup');
      grpCli.label = tr('⚡ 本机 Agent CLI（免密钥）');
      const curCliId = cli.cliId || 'codebuddy';
      const curModels = curCliId === 'codebuddy'
        ? cbModels
        : (CLI_MODEL_PRESETS[curCliId] || []).map((m) => ({ id: m, name: m }));
      const cliLabel = CLI_LABELS[curCliId] || curCliId;
      for (const m of curModels) {
        const o = document.createElement('option');
        o.value = `cli:${curCliId}:${m.id}`;
        o.textContent = `⚡ ${cliLabel} · ${m.id}`;
        grpCli.appendChild(o);
        hasAny = true;
      }
      if (cli.cliModel && !curModels.some((m) => m.id === cli.cliModel)) {
        const o = document.createElement('option');
        o.value = `cli:${curCliId}:${cli.cliModel}`;
        o.textContent = `⚡ ${cliLabel} · ${cli.cliModel}`;
        grpCli.appendChild(o);
        hasAny = true;
      }
      for (const ag of installedClis) {
        if (ag.id === curCliId) continue;
        const dm = (cli.modelsByCli && cli.modelsByCli[ag.id]) || (CLI_MODEL_PRESETS[ag.id] && CLI_MODEL_PRESETS[ag.id][0]) || '';
        if (!dm) continue;
        const o = document.createElement('option');
        o.value = `cli:${ag.id}:${dm}`;
        o.textContent = `⚡ ${ag.name} · ${dm}`;
        grpCli.appendChild(o);
        hasAny = true;
      }
      if (grpCli.children.length) sel.appendChild(grpCli);
    }

    if (apiList.length) {
      const grpApi = document.createElement('optgroup');
      grpApi.label = tr('☁ 云端 API 接口');
      for (const p of apiList) {
        const o = document.createElement('option');
        o.value = `api:${p.id}`;
        const tail = agentProviderOf(p) === 'ollama'
          ? ' · 本地'
          : (p.keyTail ? ` · 尾号 ${p.keyTail}` : (p.keyUnreadable ? ' · 密钥需重填' : ' · 无密钥'));
        const base = p.name || p.model || '未命名';
        const modelPart = p.model && !base.includes(p.model) ? ` · ${p.model}` : '';
        o.textContent = `☁ ${base}${modelPart}${tail}`;
        grpApi.appendChild(o);
        hasAny = true;
      }
      sel.appendChild(grpApi);
    }

    if (!hasAny) {
      const o = document.createElement('option');
      o.value = '';
      o.textContent = tr('未配置（点「管理…」选择 API 或本机 CLI）');
      sel.appendChild(o);
      sel.disabled = true;
      continue;
    }
    sel.disabled = false;
    const wantVal = cli.mode === 'cli'
      ? `cli:${cli.cliId || 'codebuddy'}:${cli.cliModel || 'hy4flash-free'}`
      : (activeApi && apiList.some((p) => p.id === activeApi) ? `api:${activeApi}` : (apiList[0] ? `api:${apiList[0].id}` : ''));
    if (wantVal) sel.value = wantVal;
  }

  const trigIco = $('aiModelTriggerIco');
  const trigName = $('aiModelTriggerName');
  const trigTag = $('aiModelTriggerTag');
  if (trigIco && trigName) {
    if (cli.mode === 'cli') {
      const curCliId = cli.cliId || 'codebuddy';
      const curModel = cli.cliModel || 'hy4flash-free';
      const cbMeta = curCliId === 'codebuddy' ? cbModels.find((m) => m.id === curModel) : null;
      trigIco.innerHTML = modelBrandSvg(curModel, curCliId);
      trigName.textContent = (cbMeta && cbMeta.name) ? cbMeta.name : curModel;
      if (trigTag) {
        const mult = String(cbMeta?.credits || '').replace(/\s*credits?/i, '').trim();
        const isFree = /x0\.00/i.test(mult) || /free/i.test(curModel);
        if (isFree) {
          trigTag.textContent = tr('限时免费');
          trigTag.className = 'ai-model-trigger-tag free';
        } else if (mult) {
          trigTag.textContent = mult;
          trigTag.className = 'ai-model-trigger-tag';
        } else {
          trigTag.textContent = 'CLI';
          trigTag.className = 'ai-model-trigger-tag';
        }
      }
    } else if (apiList.length) {
      const prof = apiList.find((p) => p.id === activeApi) || apiList[0];
      trigIco.innerHTML = modelBrandSvg(prof.model || prof.name || '', prof.baseUrl || '');
      trigName.textContent = prof.model || prof.name || tr('未命名');
      if (trigTag) {
        trigTag.textContent = agentProviderOf(prof) === 'ollama' ? tr('本地') : 'API';
        trigTag.className = 'ai-model-trigger-tag';
      }
    } else {
      trigIco.innerHTML = modelBrandSvg('');
      trigName.textContent = tr('选择模型…');
      if (trigTag) trigTag.classList.add('hidden');
    }
  }

  const pill = $('aiRolesPill');
  if (pill) {
    const r = state.agentRoles || {};
    const anyAssigned = !!(r.vision || r.expand || r.rank);
    pill.classList.toggle('active', !!(r.enabled && anyAssigned));
    pill.title = r.enabled && anyAssigned
      ? tr('多模型分工已启用，点击直接在当前面板修改（不跳设置）')
      : tr('展开/收起多模型分工协作（无需跳转设置）');
  }
  renderAiEffortUi();
  syncInlineRoleIcons();
  renderAiTelemetry();
}

/** 模型条切换：支持直接切本机 CLI 模型或切回云端 API 配置（互不覆盖） */
async function switchAiProfile(val) {
  if (!val) return;
  if (val.startsWith('cli:')) {
    const rest = val.slice(4);
    const idx = rest.indexOf(':');
    const cliId = idx >= 0 ? rest.slice(0, idx) : rest;
    const cliModel = idx >= 0 ? rest.slice(idx + 1) : '';
    await saveAgentCliPatch({ mode: 'cli', cliId, cliModel }, false);
    renderAiTelemetry();
    toast(`已切换至本机 CLI：${CLI_LABELS[cliId] || cliId} · ${cliModel}`);
    return;
  }
  const id = val.startsWith('api:') ? val.slice(4) : val;
  try {
    if (state.agentCli.mode !== 'api') {
      await saveAgentCliPatch({ mode: 'api' }, true);
    }
    if (id && id !== state.agentProfiles.active) {
      const r = await sb.invoke('agent:profile-activate', { id });
      if (!r || !r.ok) throw new Error((r && r.error) || '切换失败');
    }
    await loadAgentConfig();
    await loadAgentProfiles();
    renderAiModelBar();
    void refreshAiBalance({ silent: true });
    toast('已切换至云端 API：' + ((state.agentProfiles.profiles.find((p) => p.id === id) || {}).name || '当前配置'));
  } catch (err) {
    toast('切换失败：' + (err && err.message ? err.message : err));
    await loadAgentProfiles();
    renderAiModelBar();
  }
}

/** AI 工具面板：检索 / 生成 两个板块。 */
let genBoard = 'local';
try {
  if (localStorage.getItem('sbGenBoard') === 'cloud') genBoard = 'cloud';
} catch { /* ignore */ }

/** 生成板块内部：本地 SoundBox 与云端 API 分开显示，结果/台账共用。 */
function setGenBoard(board, remember = true) {
  const want = board === 'cloud' ? 'cloud' : 'local';
  genBoard = want;
  for (const [id, on] of [['genBoardLocal', want === 'local'], ['genBoardCloud', want === 'cloud']]) {
    const el = $(id);
    if (el) el.classList.toggle('hidden', !on);
  }
  for (const b of document.querySelectorAll('#genBoardSwitch [data-gen-board]')) {
    const on = b.dataset.genBoard === want;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', on ? 'true' : 'false');
  }
  if (remember) {
    try { localStorage.setItem('sbGenBoard', want); } catch { /* ignore */ }
  }
  if (want === 'local') void sboxEnsureProbed();
}

function setAiTab(tab) {
  const want = tab === 'gen' ? 'gen' : 'search';
  state.ai.tab = want;
  const search = $('aiSearchSection');
  if (search) search.classList.toggle('hidden', want !== 'search');
  const gen = $('aiGenSection');
  if (gen) gen.classList.toggle('hidden', want !== 'gen');
  for (const b of document.querySelectorAll('#aiTabs .settings-tab')) {
    b.classList.toggle('active', b.dataset.aiTab === want);
  }
  if (want === 'gen') {
    loadGenConfig();
    genKindSetup(true);
    refreshGenBalance();
    loadGenLog();
    // 「已生成的文件」列表：折叠着也要读一遍，标题上的条数才是真的
    void genFilesLoad('cloud');
    void sboxEnsureProbed();
    setGenBoard(genBoard, false);
  }
  renderAiModelBar();
}

/** 停掉试听并收回 blob URL（关面板、重新生成、保存前都调一次）。 */
function synthStop() {
  // 预览用的是主播放器：切走板块/关闭面板时把它停掉，否则空格会接着放那条底噪
  if (state.currentPath) {
    const cur = state.byPath.get(state.currentPath);
    if (cur && cur.preview) {
      try { player.pause(); } catch { /* ignore */ }
      state.playing = false;
      updateTransport();
    }
  }
  const a = $('synthAudio');
  if (a) {
    try { a.pause(); } catch { /* ignore */ }
    a.removeAttribute('src');
    try { a.load(); } catch { /* ignore */ }
  }
  if (synthObjectUrl) {
    try { URL.revokeObjectURL(synthObjectUrl); } catch { /* ignore */ }
    synthObjectUrl = '';
  }
}

function synthPlay() {
  const idx = synth.active >= 0 ? synth.active : (synth.candidates.length ? 0 : -1);
  if (idx < 0) return;
  playSynthCandidate(idx).catch((err) => toast('试听失败：' + String(err && err.message ? err.message : err)));
}

/** 候选行上的「试听」：先切到那条，再走统一的 synthPlay。 */
function synthPlayCandidate(idx) {
  selectSynthCandidate(idx);
  synthPlay();
}

/** 候选行拖到 DAW / 资源管理器：拖预览文件本身，不依赖入库。 */
async function synthDragCandidate(idx, ev) {
  const c = synth.candidates[idx];
  if (!c) return;
  ev.preventDefault();
  if (!c.path) { toast('这条还没写到磁盘，先等一下或点「参数」重做一次'); return; }
  try {
    await sb.invoke('drag:start', { files: [c.path] });
  } catch (err) {
    toast('拖出失败：' + String(err && err.message ? err.message : err));
  }
}

/** 看起来像环境声却选了点状动效时，提一句。 */
function genKindHint() {
  const note = $('genKindNote');
  if (!note) return;
  const kindSel = $('genKind');
  const kind = (kindSel && kindSel.value) || 'ambience';
  const promptEl = $('genPrompt');
  const text = (promptEl && promptEl.value.trim()) || '';
  const sceneLike = /夜晚|夜里|街|马路|环境|氛围|场景|公园|室内|室外|城市|海边|森林|雨声|风声/.test(text);
  const shortish = kind === 'event' || kind === 'foley' || kind === 'ui';
  if (sceneLike && shortish) {
    note.textContent = '看起来你要的是一段环境声，建议把类型改成「环境底噪」：'
      + '点状动效会往提示词里加 single one-shot / dry / close，'
      + '生成出来就是一下子很响的声音，与“安静的街道”相反。';
    note.classList.remove('hidden');
  } else {
    note.textContent = '';
    note.classList.add('hidden');
  }
}

/** 把模型回的 JSON 解析成分层结果；任何不合规的序号/空层都丢掉。 */
function parseSynthLayers(text, wantLayers, shown) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj = null;
  try { obj = JSON.parse(m[0]); } catch { return null; }
  if (!obj || !Array.isArray(obj.layers) || !obj.layers.length) return null;
  const out = [];
  for (const raw of obj.layers) {
    if (!raw || out.length >= wantLayers) continue;
    const items = [];
    for (const p of (Array.isArray(raw.picks) ? raw.picks : [])) {
      const n = Number(p);
      // 序号从 1 开始，且只能落在真正发给模型的那批候选里
      if (!Number.isInteger(n) || n < 1 || n > shown.length) continue;
      const it = shown[n - 1];
      if (it && !items.includes(it)) items.push(it);
    }
    if (!items.length) continue;
    // gainDb 是模型建议的层电平（低频层可以给 0，细节层通常 −6…−14）；夹在 −18…+3
    const g = Number(raw.gainDb);
    const gainDb = Number.isFinite(g) ? Math.max(-18, Math.min(3, g)) : null;
    const label = String(raw.label || '').trim().slice(0, 24) || ('第 ' + (out.length + 1) + ' 层');
    const why = String(raw.why || raw.role || '').trim().slice(0, 60);
    out.push({ label, items: items.slice(0, 3), gainDb, why });
  }
  // 同一条素材不许占满所有层：超过两层就把后出现的层里它剔掉
  const seen = new Map();
  for (const layer of out) {
    layer.items = layer.items.filter((it) => {
      const used = seen.get(it) || 0;
      if (used >= 2) return false;
      seen.set(it, used + 1);
      return true;
    });
  }
  return out.filter((l) => l.items.length).length ? out.filter((l) => l.items.length) : null;
}

/**
 * 降级方案：模型不可用（没网 / 没配密钥 / 回的 JSON 不合法）时自己分组。
 * 候选按 3 段平均切（低 / 中 / 高），第 N 层取对应那段的头两条；
 * 层数超过 3 时多出来的层复用最后一段——总比一条都出不来强。
 */
function degradeSynthLayers(pool, layers, query) {
  const n = Math.max(1, layers);
  // 降级也得守时段：模型不可用时最容易翻车的正是「夜里配白天鸟」
  const wantTime = synthQueryTime(String(query || ''));
  let use = pool;
  if (wantTime !== 'any') {
    const bad = wantTime === 'night' ? 'day' : 'night';
    const kept = pool.filter((it) => synthTimeTag(it) !== bad);
    if (kept.length >= 6) use = kept;
  }
  pool = use;
  const segs = 3;
  const chunks = [];
  const per = Math.max(1, Math.ceil(pool.length / segs));
  for (let s = 0; s < segs; s++) chunks.push(pool.slice(s * per, s * per + per));
  const out = [];
  for (let i = 0; i < n; i++) {
    const seg = chunks[Math.min(i, segs - 1)] || [];
    let items = seg.slice(0, 2);
    // 这一段不够两条就从头补：每一层都必须有东西可铺
    for (const it of pool) {
      if (items.length >= 2) break;
      if (!items.includes(it)) items.push(it);
    }
    out.push({ label: '第 ' + (i + 1) + ' 层', items });
  }
  return out;
}

/**
 * 把 plan 里的条目逐条解码成 buildBed 能吃的形状。
 * 某条坏了就跳过（记进 skips），别让一条损坏素材毁掉整次生成。
 */
async function decodePlanLayers(plan, skips) {
  const decoded = [];
  let n = 0;
  for (const layer of plan) {
    const bucket = [];
    for (const it of (layer.items || [])) {
      n++;
      synthStatus(`解码素材…（第 ${n} 条  ${it.name || ''}）`, 'busy');
      // 已知时长超上限就不解码了：几分钟的素材光解码就能把内存吃光
      const known = Number(it.meta && it.meta.duration) || 0;
      if (known > 720) {
        skips.push({ name: it.name, reason: `长 ${Math.round(known)} 秒，超过 720 秒上限` });
        continue;
      }
      try {
        const d = await decodeBuffer(audioUrl(it.playPath || it.path));
        // 把文件名带进解码结果：buildBed 的 layerUsed / skips 都靠它显示人话
        if (d && !d.name) d.name = it.name;
        bucket.push(d);
      } catch (err) {
        skips.push({ name: it.name, reason: String(err && err.message ? err.message : err) });
      }
    }
    if (bucket.length) decoded.push(bucket);
  }
  return decoded;
}

const TEXTURE_COLOR_LABEL = { brown: '棕噪（低频厚）', pink: '粉噪（均衡）', white: '白噪（亮）' };

/** 从一句中文里猜纹理参数：没网 / 没密钥时至少别给一条白噪了事。 */
function guessTextureParams(q) {
  const s = String(q || '').toLowerCase();
  const has = (...keys) => keys.some((k) => s.includes(k));
  const p = { color: 'brown', lowCut: 25, highCut: 9000, lfoRate: 0.05, lfoDepth: 0.3, gust: 0.35, rumble: 0, why: '' };
  if (has('白噪', '嘶', '静电', '磁带', '电视', '蒸汽', '喷')) {
    p.color = 'white'; p.highCut = 14000; p.lowCut = 60; p.lfoDepth = 0.1; p.gust = 0.1;
    p.why = '高频为主的嘶声';
  } else if (has('雨', '水', '风扇', '空调', '机房', '风')) {
    p.color = 'pink'; p.lowCut = 60; p.highCut = 11000; p.gust = has('风') ? 0.6 : 0.2;
    p.lfoRate = has('风') ? 0.09 : 0.03;
    p.why = has('风') ? '有起伏的风' : '宽而平的空气层';
  } else if (has('车', '路', '发动机', '低频', '轰', '地铁', '远处')) {
    p.color = 'brown'; p.lowCut = 22; p.highCut = 3500; p.rumble = 0.45; p.gust = 0.25; p.lfoRate = 0.04;
    p.why = '低频铺底 + 缓慢车流起伏';
  } else if (has('安静', '室内', '房间', '夜', '图书馆', '卧室')) {
    p.color = 'brown'; p.lowCut = 30; p.highCut = 5000; p.lfoDepth = 0.12; p.gust = 0.12;
    p.why = '低能量房间底噪';
  }
  return p;
}

function parseTextureParams(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let obj = null;
  try { obj = JSON.parse(m[0]); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  const n = (v, def) => (Number.isFinite(Number(v)) ? Number(v) : def);
  return {
    color: ['brown', 'pink', 'white'].includes(String(obj.color)) ? String(obj.color) : 'brown',
    lowCut: n(obj.lowCut, 25),
    highCut: n(obj.highCut, 9000),
    lfoRate: n(obj.lfoRate, 0.05),
    lfoDepth: n(obj.lfoDepth, 0.3),
    gust: n(obj.gust, 0.35),
    rumble: n(obj.rumble, 0),
    detailGainDb: n(obj.detailGainDb, -8),
    why: String(obj.why || obj.note || '').trim().slice(0, 60)
  };
}

/**
 * 需求 → 纹理参数。
 * 有模型就让模型判断（它知道「老式空调」和「海边风」该不一样），没有就走关键词规则。
 */
async function synthTextureParams(q) {
  const useAgent = !!(state.ai.agentOk && !state.ai.offline);
  const base = guessTextureParams(q);
  if (!useAgent) return { ...base, degraded: true };

  const messages = [
    {
      role: 'system',
      content: '你是声音设计师，负责把一句中文需求翻译成「程序化底噪」的合成参数。'
        + '可选的颜色：brown（低频厚、像车流/远雷/厚重空气）、pink（均衡、像雨/风扇/人群远底）、'
        + 'white（亮、像嘶声/蒸汽/静电）。只输出 JSON，不要解释：'
        + '{"color":"brown|pink|white","lowCut":数字Hz,"highCut":数字Hz,'
        + '"lfoRate":数字Hz(0.01–0.5),"lfoDepth":0–1,"gust":0–1,'
        + '"rumble":0–1,"detailGainDb":-18–0,"why":"一句话说这条底噪的质感"}。'
        + '参考：室内安静底噪 lowCut 30 / highCut 5000 / gust 0.1；海边风 gust 0.6、lfoRate 0.09；'
        + '雨 highCut 9000–12000；机房/车流 rumble 0.4–0.6、highCut 3000–4500。'
    },
    { role: 'user', content: `需求：${q}\n时长：${synth.opts.seconds} 秒\n目标响度：${synth.opts.targetLufs} LUFS` }
  ];
  try {
    const r = await sb.invoke('agent:chat', { messages, temperature: 0.2, maxTokens: 1500 });
    if (r && r.ok) {
      const parsed = parseTextureParams(r.text);
      if (parsed) return parsed;
    }
  } catch { /* 掉线就用关键词规则 */ }
  return { ...base, degraded: true };
}


async function synthPlan(query, layersOverride) {
  const q = String(query || '').trim();
  if (!q) return [];
  const useAgent = !!(state.ai.agentOk && !state.ai.offline);

  // 1) 拆需求：和 Agent 检索共用同一套 prompt，省得两套话术互相打架
  let expand = null;
  if (useAgent) {
    synthStatus('正在理解需求…', 'busy');
    try {
      const r = await sb.invoke('agent:chat', {
        messages: buildExpandMessages(q),
        role: 'expand',
        temperature: 0.2,
        maxTokens: 3500
      });
      if (r && r.ok) { recordAiUsage(r, 'expand'); expand = parseExpandReply(r.text); }
      else if (r && !r.ok) synth.degradeReason = String(r.error || '拆词接口没返回内容').slice(0, 80);
    } catch { /* 没网 / 接口挂了，下面走降级 */ }
  }

  // 2) 本地召回：拿模型给的 where/keywords 去全库扫，最多留 200 条（3.3.1 支持 megaMode SQLite 召回）
  let sourceItems = state.items;
  if (state.megaMode) {
    try {
      const kws = [];
      if (expand && !expand.error) {
        if (Array.isArray(expand.keywords)) kws.push(...expand.keywords);
        if (Array.isArray(expand.where)) kws.push(...expand.where);
      }
      const fetched = await fetchMegaAiCandidates({ query: [q, ...kws].filter(Boolean).join(' '), limit: 400 });
      if (fetched && Array.isArray(fetched.items) && fetched.items.length) sourceItems = fetched.items;
    } catch { /* ignore */ }
  }
  let pool = [];
  if (expand && !expand.error) {
    pool = aiRecallByHints(sourceItems, expand)
      .slice(0, 200)
      .map((hit) => hit.item)
      .filter(Boolean);
  }
  if (!pool.length) {
    // 召回一条都没有：先用本地检索按需求抓一批（比整库前 200 条靠谱得多），
    // 再不行才退回整库——整库前 200 条往往全是同一套包，听感会跑偏。
    try {
      const local = searchLibrary(sourceItems, q, { limit: 240 }) || [];
      pool = local.map((r) => r.item).filter(Boolean);
    } catch { /* 检索挂了才用下面的兜底 */ }
  }
  if (!pool.length) {
    pool = sourceItems.filter((it) => it && !it.missing).slice(0, 200);
  }
  // 生成出来的底噪自己也在库里，别拿它当原料（越叠越糊、也容易自指循环）
  pool = pool.filter((it) => it && !/[\\/]generated[\\/]/i.test(String(it.path || '')));

  // 2.2) 合成音色惩罚：需求没提电子/科幻/机械时，把 Drone/Synth/Laser 这类排到最后。
  //      这一步是「夜晚马路变成星球大战」的直接对策：候选池里现场录音优先。
  if (!WANT_SYNTH_RE.test(q)) {
    const real = [];
    const synthetic = [];
    for (const it of pool) (synthIsSynthetic(it) ? synthetic : real).push(it);
    if (real.length) pool = real.concat(synthetic);
  }

  // 2.5) 时段过滤：要「夜晚」却拿白天鸟叫来铺，是最容易被听出来的错。
  //      先按名字/目录给每条打时段标签，再按需求把不合适的排到最后（不直接删，避免库太小没得挑）。
  const wantTime = synthQueryTime(q);
  if (wantTime !== 'any') {
    const bad = wantTime === 'night' ? 'day' : (wantTime === 'day' ? 'night' : null);
    const good = [];
    const rest = [];
    for (const it of pool) {
      const tag = synthTimeTag(it);
      if (bad && tag === bad) rest.push(it);
      else good.push(it);
    }
    // 池子够大就直接剔掉错时段的（夜间配上白天鸟叫，是用户第一句就点出来的问题）；
    // 池子太小才退化成「排在后面」，免得一条都挑不出来。
    pool = good.length >= 12 ? good : good.concat(rest);
  }
  if (!pool.length) return [];

  // 混合模式只要一层细节，别让模型硬凑层数；
  // 「自主合成」时 layers = 0，让模型自己判断 2–4 层。
  const autoLayers = !!synth.opts.layersAuto && !(Number(layersOverride) > 0);
  const want = autoLayers ? 0 : (Number(layersOverride) > 0 ? Number(layersOverride) : synth.opts.layers);
  const layers = autoLayers ? 0 : Math.max(1, Math.min(5, Number(want) || 3));

  // 3) 让模型分层。候选最多发 80 条：再长模型就容易把序号数错
  const shown = pool.slice(0, 80);
  let picked = null;
  if (useAgent) {
    synthStatus('正在分层…', 'busy');
    const list = shown.map((it, i) => `${i + 1}. ${synthCandidateLine(it)}`).join('\n');
    const messages = [
      {
        role: 'system',
        content: '你是拟音师。用户要一条环境底噪，你会从候选素材里为每一层各挑 1–3 条，'
          + '叠在一起后要能互相补足、不要打架：低频层铺底、中频层给质感、高频层给细节。'
          + '同一条素材最多出现在两层里。候选只能从给出的序号里选。只输出 JSON，不要解释，格式：'
          + '{"layers":[{"label":"低频底","picks":[序号...],"gainDb":0,"why":"一句话说这层负责什么"}]}。'
          + '层名用两个到六个字的中文（比如「低频底」「风噪」「细碎高频」）。'
          + '层数：用户给了具体层数就严格照做；写「自主」时由你判断，2–4 层之间，别为了凑数硬拆。'
          + 'gainDb 是这层的电平（低频铺底通常 0，越高频越往下让：−6、−10、−14），'
          + '让叠出来不糊、不抢戏；如果某一层只是很轻的质感，可以给到 −16。'
          + '候选行尾的 [白天]/[夜]/[晨昏] 是这条素材**只适合的时段**：需求写的是夜晚就别选 [白天]，'
          + '写的是白天就别选 [夜]；标 [晨昏] 的两头都可以用。宁可少一条，也不要拿错时段的素材凑数。'
          + '行尾标了 [合成音色] 的是设计出来的音效（Drone/Synth/Laser 之类），'
          + '除非需求明确要电子、科幻、机械感，否则不要选它——要真实世界的现场录音质感。'
      },
      {
        role: 'user',
        content: `需求：${q}\n\n层数：${layers ? layers : '自主（2–4 层，你判断）'}\n\n候选素材（序号. 文件名 — 所在目录）：\n${list}`
      }
    ];
    try {
      const r = await sb.invoke('agent:chat', { messages, role: 'rank', temperature: 0.2, maxTokens: 3500 });
      if (r && r.ok) { recordAiUsage(r, 'rank'); picked = parseSynthLayers(r.text, layers || 4, shown); }
      else if (r && !r.ok) synth.degradeReason = String(r.error || '接口没有返回内容').slice(0, 80);
    } catch { /* 同上去降级 */ }
  }

  // 4) 任何一步失败都用本地分组兜底，并把原因写在状态行
  if (!picked) {
    synth.degraded = true;
    synth.degradeReason = synth.degradeReason || '模型没给出可用的分层结果';
    synthStatus('模型这次没给可用结果（' + synth.degradeReason + '），已改为本地降级分组', '');
    picked = degradeSynthLayers(pool, layers || 3, q);
  } else {
    synth.degraded = false;
  }
  return picked;
}

async function synthRun() {
  if (synth.busy) return;
  const q = String(($('synthPrompt') && $('synthPrompt').value) || '').trim();
  if (!q) {
    synthStatus('先写一句需求，比如「夜晚的海边，只有海浪和一点点虫鸣」。', 'err');
    toast('先写一句需求');
    return;
  }
  const btnRun = $('synthRun');
  const btnPlay = $('synthPlay');
  const btnSave = $('synthSave');
  synth.busy = true;
  synth.candidates = [];
  synth.active = -1;
  synth.degraded = false;
  synth.degradeReason = '';
  syncSynthModeUi();
  if (btnRun) btnRun.disabled = true;
  if (btnPlay) btnPlay.disabled = true;
  if (btnSave) btnSave.disabled = true;
  renderSynthCandidates();
  closeSynthDetail();

  const skips = [];
  let aborted = false;
  try {
    const n = Math.max(1, Math.min(4, Number($('synthCount') && $('synthCount').value) || 1));
    synth.opts = synthReadOpts();
    const mode = synth.opts.mode || 'stitch';
    synth.plan = [];

    // ---- 先把「怎么搭」定下来，再按条数生成 —— 只调一次模型，省时间和 token ----
    let plan = [];
    let tex = null;
    let extrasFor = null;

    if (mode === 'texture' || mode === 'hybrid') {
      synthStatus('理解音色…', 'busy');
      tex = await synthTextureParams(q);
      tex.colorLabel = TEXTURE_COLOR_LABEL[tex.color] || tex.color;
      synth.texture = tex;
      if (mode === 'hybrid') {
        synthStatus('挑细节素材…', 'busy');
        plan = await synthPlan(q, 1);
        synth.plan = plan;
      }
    } else {
      synthStatus('挑素材…', 'busy');
      plan = await synthPlan(q);
      if (!plan.length) throw new Error('库里没找到能用的素材');
      synth.plan = plan;
    }
    renderSynthLayers();
    renderSynthCandidates();

    // 层增益（参数面板可以改）：存在候选自己的 plan 里，重做时读它
    const baseGains = plan.map((l) => l.gainDb);

    // 解码只做一次：变体之间只是层内顺序/电平不同，素材是同一批。
    // 96k / 几百 MB 的素材解一遍就要好几秒，按条数重复解码是纯粹的浪费。
    let decodedBase = null;
    if (mode === 'stitch' && plan.length) {
      synthStatus('解码素材…', 'busy');
      decodedBase = await decodePlanLayers(plan, skips);
      if (!decodedBase.length) throw new Error('素材都解码失败' + (skips.length ? '：' + skips[0].reason : ''));
    }

    for (let k = 0; k < n; k++) {
      if (aborted) break;
      const variantPlan = synthVariantPlan(plan, k, baseGains);
      const variantTex = tex ? synthVariantTexture(tex, k) : null;
      const cand = {
        idx: k,
        kind: mode,
        query: q,
        seconds: synth.opts.seconds,
        targetLufs: synth.opts.targetLufs,
        plan: variantPlan,
        texture: variantTex,
        extraGainDb: tex && Number.isFinite(Number(tex.detailGainDb)) ? Number(tex.detailGainDb) : -8,
        stats: null,
        wav: null,
        path: ''
      };

      synthStatus(n > 1 ? `生成第 ${k + 1}/${n} 条…` : '生成…', 'busy');
      await new Promise((r) => setTimeout(r, 0));

      let out = null;
      if (mode === 'texture' || mode === 'hybrid') {
        let extras = [];
        if (mode === 'hybrid' && variantPlan.length) {
          synthStatus(`解码细节层…（第 ${k + 1}/${n} 条）`, 'busy');
          const decodedDetail = await decodePlanLayers(variantPlan.slice(0, 1), skips);
          if (decodedDetail.length) {
            const detail = buildBed(decodedDetail, {
              ...synth.opts,
              seconds: cand.seconds,
              layers: 1,
              targetLufs: cand.targetLufs
            });
            extras = [{
              channels: detail.channels,
              gainDb: Math.max(-18, Math.min(0, Number(cand.extraGainDb))),
              name: variantPlan[0].label || '细节层'
            }];
          }
        }
        out = buildTexture(clampTexture({
          ...variantTex,
          seconds: cand.seconds,
          sampleRate: 48000,
          targetLufs: cand.targetLufs
        }), extras);
      } else {
        // 复用已解码的素材：只在层内换一下先后顺序，听感就是另一个版本
        const decoded = (decodedBase || []).map((bucket) => {
          if (!bucket || bucket.length < 2 || k === 0) return bucket;
          const shift = k % bucket.length;
          return bucket.slice(shift).concat(bucket.slice(0, shift));
        });
        if (!decoded.length) throw new Error('素材都解码失败');
        synthStatus(`拼接…（第 ${k + 1}/${n} 条）`, 'busy');
        await new Promise((r) => setTimeout(r, 0));
        out = buildBed(decoded, {
          ...synth.opts,
          seconds: cand.seconds,
          layers: variantPlan.length,
          targetLufs: cand.targetLufs,
          layerGains: variantPlan.map((l) => l.gainDb)
        });
      }

      if (!out || !Array.isArray(out.channels) || !out.channels.length) {
        throw new Error('合成没有返回可用的声道');
      }
      cand.stats = out.stats || {};
      // 记住生成时为了达到目标响度整体加了多少 dB：拖比例时按这个数还原，
      // 而不是每次都重新归一（重新归一会把拉低的层又抬回来，听起来就是「拉到底还在响」）
      cand.masterGainDb = Number.isFinite(Number(cand.stats.gainDb)) ? Number(cand.stats.gainDb) : 0;
      cand.wav = synthEncode(out);
      cand.baseName = synthStem(q, cand.seconds, n > 1 ? k + 1 : 0);

      // 先落到 generated\_preview：结果行立刻就能拖进 DAW，不用先入库
      synthStatus(`写入预览…（第 ${k + 1}/${n} 条）`, 'busy');
      const staged = await sb.invoke('synth:stage', { buffer: cand.wav, name: cand.baseName });
      if (staged && staged.ok) cand.path = staged.path;
      synth.candidates.push(cand);
      renderSynthCandidates();
      if (k === 0) selectSynthCandidate(0);
    }

    if (!synth.candidates.length) throw new Error('一条都没生成出来');
    synthStop();
    const st = synth.candidates[0].stats;
    const tex0 = synth.texture;
    const source = st.mode === 'texture'
      ? (tex0 && tex0.colorLabel ? `纹理（${tex0.colorLabel}）` : '纹理')
        + (st.layerUsed && st.layerUsed.length ? ` + ${st.layerUsed.length} 层库细节` : '')
      : `${Number(st.layers) || synth.plan.length} 层`;
    synthStatus(
      `已生成 ${synth.candidates.length} 条 · 每条 ${Math.round(Number(st.seconds) || synth.opts.seconds)} 秒 · ${source}`
        + ` · ${synthNum(st.lufs)} LUFS · 峰值 ${synthNum(st.peakDb)} dBFS`
        + (st.seamOk ? ' · 循环点无缝' : ' · 循环点有台阶（可先试听再决定要不要用）')
        + (synth.degraded || (tex0 && tex0.degraded) ? ' · 本地降级' : '')
        + (skips.length ? `（跳过 ${skips.length} 条解不开的素材）` : '')
        + ' —— 点「参数」看/改每一层的比例',
      'ok'
    );
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    synthStatus('失败：' + msg, 'err');
    toast(msg);
  } finally {
    synth.busy = false;
    if (btnRun) btnRun.disabled = false;
    if (btnPlay) btnPlay.disabled = !synth.result;
    if (btnSave) btnSave.disabled = !synth.result;
  }
}

/** Float32 声道 → 24-bit WAV（AudioBuffer 只是 encodeWav24 的入参形状）。 */
function synthEncode(out) {
  const ab = new AudioBuffer({
    length: out.channels[0].length,
    sampleRate: out.sampleRate,
    numberOfChannels: 2
  });
  ab.copyToChannel(out.channels[0], 0);
  ab.copyToChannel(out.channels[1] || out.channels[0], 1);
  return encodeWav24(ab);
}

/** 取需求第一句做文件名主干；多条时加 _v2/_v3。 */
function synthStem(q, seconds, variantNo) {
  const firstClause = String(q || '').split(/[，。、；：！？,.;:!?\n]/)[0] || '';
  const word = firstClause
    .replace(/[\s“”"'‘’（）()《》〈〉【】\[\]\\/:*?"<>|~`]/g, '')
    .slice(0, 12) || 'bed';
  const sec = Math.round(Number(seconds) || 60);
  return `BED_${word}_${sec}s` + (variantNo > 1 ? `_v${variantNo}` : '');
}

/** 第 k 条变体：转一层里的素材顺序（换相位）+ 层电平 ±1 dB，听感上是"另一个版本"。 */
function synthVariantPlan(plan, k, baseGains) {
  const gains = Array.isArray(baseGains) ? baseGains : [];
  return (plan || []).map((layer, li) => {
    const items = (layer.items || []).slice();
    if (k > 0 && items.length > 1) {
      const shift = k % items.length;
      items.push(...items.splice(0, shift));
    }
    let g = Number(gains[li]);
    if (!Number.isFinite(g)) g = Number(layer.gainDb);
    if (!Number.isFinite(g)) g = li === 0 ? 0 : -(6 + (li - 1) * 4);
    if (k > 0) g = Math.max(-18, Math.min(3, g + (k % 2 ? -1 : 1)));
    return { ...layer, items, gainDb: g };
  });
}

function synthVariantTexture(tex, k) {
  if (!tex || k === 0) return tex;
  const seed = (Number(tex.seed) || 1) + k * 37;
  const wobble = (v, amp) => Number((Number(v) || 0) * (k % 2 ? 1 + amp : 1 - amp));
  return {
    ...tex,
    seed,
    lfoRate: Math.max(0.01, wobble(tex.lfoRate, 0.25)),
    gust: Math.max(0, Math.min(1, (Number(tex.gust) || 0) + (k % 2 ? 0.1 : -0.1))),
    why: tex.why
  };
}

/* ---------- 候选列表 ---------- */

/* ---------- 候选列表 / 参数面板：点一行就在下方波形里试听 ---------- */

// 生成结果是 generated\_preview 下的真实文件，但不在清单里。
// 造一个「临时条目」塞进 byPath，就能直接用主播放器播它：波形、选区、裁剪、拖出全都能用。
function synthCandidateItem(c) {
  if (!c || !c.path) return null;
  if (c._item && c._item.path === c.path) return c._item;
  const secs = Number(c.stats && c.stats.seconds) || Number(c.seconds) || 60;
  const it = {
    path: c.path,
    playPath: c.path,
    name: (c.baseName || 'bed') + '.wav',
    ext: 'wav',
    dir: String(c.path).replace(/[\\/][^\\/]+$/, ''),
    size: (c.wav && c.wav.byteLength) || 0,
    mtimeMs: Date.now(),
    analysis: 'ready',
    missing: false,
    preview: true,          // 标记：不是清单里的条目，别参与保存/统计
    meta: {
      container: 'WAV',
      codec: 'PCM',
      sampleRate: 48000,
      channels: 2,
      bitsPerSample: 24,
      duration: secs,
      frames: Math.round(secs * 48000)
    },
    peaks: null,
    peaksState: 'idle',
    trim: null
  };
  c._item = it;
  state.byPath.set(it.path, it);
  return it;
}

// 重新合成之后路径会变（每次 stage 都是新文件），把临时条目指到新文件上
function retargetSynthItem(it, c) {
  if (!it || !c || !c.path) return false;
  const old = it.path;
  it.path = c.path;
  it.playPath = c.path;
  it.size = (c.wav && c.wav.byteLength) || it.size;
  it.meta.duration = Number(c.stats && c.stats.seconds) || it.meta.duration;
  it.peaks = null;
  it.peaksState = 'idle';
  if (old !== it.path) {
    state.byPath.delete(old);
    state.byPath.set(it.path, it);
    if (state.currentPath === old) state.currentPath = it.path;
    if (state.selection.has(old)) { state.selection.delete(old); state.selection.add(it.path); }
    if (state.focusPath === old) state.focusPath = it.path;
  }
  return true;
}

function synthDetailHtml(c, i) {
  const head = c.kind === 'texture'
    ? `纹理：${escapeHtml((c.texture && c.texture.colorLabel) || '')}`
      + `（低切 ${Math.round(Number(c.texture && c.texture.lowCut) || 0)} Hz / 高切 ${Math.round(Number(c.texture && c.texture.highCut) || 0)} Hz`
      + ` · 呼吸 ${Number(c.texture && c.texture.lfoRate || 0).toFixed(2)} Hz · 阵风 ${Math.round((Number(c.texture && c.texture.gust) || 0) * 100)}%`
      + ` · 低频轰鸣 ${Math.round((Number(c.texture && c.texture.rumble) || 0) * 100)}%）`
    : '这条由下面几层叠成：';
  const rows = (c.plan || []).map((layer, li) => {
    const g = Number.isFinite(Number(layer.gainDb)) ? Number(layer.gainDb) : 0;
    const names = (layer.items || []).map((it) => escapeHtml(it.name || '')).join('、');
    return `<div class="synth-detail-layer" data-layer="${li}">
        <div class="synth-detail-row"><b>${escapeHtml(layer.label || ('第 ' + (li + 1) + ' 层'))}</b>
          <input type="range" class="synth-gain" min="-60" max="6" step="0.5" value="${g}" data-layer="${li}">
          <span class="synth-gain-val" data-layer="${li}">${g <= -59.5 ? '静音' : (g > 0 ? '+' : '') + g + ' dB'}</span></div>
        <div class="synth-detail-names">${names || '（空）'}</div>
        ${layer.why ? `<div class="synth-detail-why">${escapeHtml(layer.why)}</div>` : ''}
      </div>`;
  }).join('');
  // 纹理/混合底噪没有「层」，但它的参数一样可以拖：低切/高切/呼吸/阵风/低频轰鸣
  const texRows = (c.kind === 'texture' || c.kind === 'hybrid') && c.texture ? (() => {
    const t = c.texture;
    const mk = (key, label, min, max, step, val, unit, scale) => {
      const v = Number(val) || 0;
      const shown = scale ? Math.round(v * 100) + '%' : (step < 1 ? v.toFixed(2) : Math.round(v)) + unit;
      return `<div class="synth-detail-layer" data-tex="${key}">
          <div class="synth-detail-row"><b>${label}</b>
            <input type="range" class="synth-tex" min="${min}" max="${max}" step="${step}" value="${v}" data-tex="${key}">
            <span class="synth-tex-val" data-tex="${key}">${shown}</span></div>
        </div>`;
    };
    return mk('lowCut', '低切', 20, 400, 5, t.lowCut, ' Hz', false)
      + mk('highCut', '高切', 800, 18000, 100, t.highCut, ' Hz', false)
      + mk('lfoRate', '呼吸', 0, 0.3, 0.01, t.lfoRate, '', false)
      + mk('gust', '阵风', 0, 1, 0.05, t.gust, '', true)
      + mk('rumble', '低频轰鸣', 0, 1, 0.05, t.rumble, '', true);
  })() : '';
  const texNote = (c.kind === 'hybrid' && c.plan && c.plan.length)
    ? `<p class="synth-detail-why">细节层：${escapeHtml(c.plan[0].label || '')}（当前 ${Number(c.extraGainDb) || 0} dB）</p>`
    : '';
  return `<div class="synth-detail" data-detail="${i}">
      <div class="synth-detail-head">${head}</div>${texNote}${texRows}${rows}
      <div class="synth-detail-foot">
        <button class="btn small ghost" data-act="save" data-idx="${i}">入库这条</button>
        <span class="synth-detail-why">拖比例会立刻按新比例重合成这一条，不用点按钮</span>
      </div>
    </div>`;
}

function renderSynthCandidates() {
  const box = $('synthResults');
  if (!box) return;
  if (!synth.candidates.length) { box.innerHTML = ''; return; }
  box.innerHTML = synth.candidates.map((c, i) => {
    const st = c.stats || {};
    const bits = [
      `${Math.round(Number(st.seconds) || c.seconds)} 秒`,
      st.mode === 'texture' ? '纹理' : `${Number(st.layers) || (c.plan || []).length} 层`,
      `${synthNum(st.lufs)} LUFS`,
      `峰值 ${synthNum(st.peakDb)} dBFS`,
      st.seamOk === false ? '循环点有台阶' : '循环点无缝'
    ];
    const detail = synth.detailIdx === i ? synthDetailHtml(c, i) : '';
    return `<div class="synth-cand-wrap">
      <div class="synth-cand${i === synth.active ? ' active' : ''}${synth.detailIdx === i ? ' expanded' : ''}"
           draggable="true" data-idx="${i}" title="点一下就在下方波形里试听；也可以直接拖进 DAW / 资源管理器">
        <div class="synth-cand-main">
          <b>${escapeHtml(c.baseName || ('候选 ' + (i + 1)))}</b>
          <span>${bits.join(' · ')}</span>
        </div>
        <div class="synth-cand-ops">
          <button class="btn small ghost" data-act="play" data-idx="${i}">试听</button>
          <button class="btn small ghost" data-act="detail" data-idx="${i}">${synth.detailIdx === i ? '收起' : '参数'}</button>
          <button class="btn small ghost" data-act="save" data-idx="${i}">入库</button>
        </div>
      </div>${detail}
    </div>`;
  }).join('');
  bindSynthGainSliders(box);
}

function selectSynthCandidate(idx) {
  const c = synth.candidates[idx];
  if (!c) return;
  synth.active = idx;
  // 兼容旧按钮：synthPlay / synthSave 认「当前选中」那条
  synth.result = { wav: c.wav, stats: c.stats, name: (c.baseName || 'bed') + '.wav', path: c.path };
  renderSynthCandidates();
  const btnPlay = $('synthPlay');
  const btnSave = $('synthSave');
  if (btnPlay) btnPlay.disabled = false;
  if (btnSave) btnSave.disabled = false;
}

/** 点「试听」/ 点整行：把这条挂到主播放器上（波形、选区、裁剪、拖出都能用） */
async function playSynthCandidate(idx) {
  const c = synth.candidates[idx];
  if (!c || !c.path) { toast('这条还没生成好'); return; }
  selectSynthCandidate(idx);
  const it = synthCandidateItem(c);
  if (!it) return;
  await selectItem(it, { play: true });
}

function closeSynthDetail() {
  synth.detailIdx = -1;
  renderSynthCandidates();
}

function openSynthDetail(idx) {
  if (!synth.candidates[idx]) return;
  if (synth.detailIdx === idx) {
    synth.detailIdx = -1;
    renderSynthCandidates();
    return;
  }
  synth.detailIdx = idx;
  selectSynthCandidate(idx);
  const el = document.querySelector(`.synth-detail[data-detail="${idx}"]`);
  if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
}

let synthGainTimer = 0;
function bindSynthGainSliders(root) {
  if (!root) return;
  root.querySelectorAll('.synth-gain').forEach((el) => {
    el.addEventListener('input', () => {
      const idx = synth.detailIdx;
      const c = synth.candidates[idx];
      if (!c) return;
      const li = Number(el.dataset.layer);
      const v = Number(el.value);
      const label = root.querySelector(`.synth-gain-val[data-layer="${li}"]`);
      if (label) label.textContent = v <= -59.5 ? '静音' : (v > 0 ? '+' : '') + v + ' dB';
      const layer = (c.plan || [])[li];
      if (layer) layer.gainDb = v;
      // 不用点「重做」：停手 220 ms 就按新比例重合成这一条
      clearTimeout(synthGainTimer);
      synthGainTimer = setTimeout(() => { applySynthDetailLive(idx).catch(() => {}); }, 220);
    });
  });
  root.querySelectorAll('.synth-tex').forEach((el) => {
    el.addEventListener('input', () => {
      const idx = synth.detailIdx;
      const c = synth.candidates[idx];
      if (!c || !c.texture) return;
      const key = el.dataset.tex;
      const v = Number(el.value);
      c.texture[key] = v;
      const label = root.querySelector(`.synth-tex-val[data-tex="${key}"]`);
      if (label) {
        const pct = (key === 'gust' || key === 'rumble');
        const hz = (key === 'lowCut' || key === 'highCut');
        label.textContent = pct ? Math.round(v * 100) + '%' : hz ? Math.round(v) + ' Hz' : (key === 'lfoRate' ? v.toFixed(2) : String(v));
      }
      clearTimeout(synthGainTimer);
      synthGainTimer = setTimeout(() => { applySynthDetailLive(idx).catch(() => {}); }, 260);
    });
  });
}

/** 按当前层比例重合成「这一条」（不改其它候选），并把正在播的那条无缝指到新文件 */
async function applySynthDetailLive(idx) {
  const c = synth.candidates[idx];
  if (!c) return null;
  if (synth.liveBusy) { synth.liveAgain = true; return null; }
  synth.liveBusy = true;
  const it = c._item;
  const wasLoaded = !!(it && state.currentPath === it.path);
  const pos = wasLoaded ? (player.currentTime || 0) : 0;
  const wasPlaying = wasLoaded && !player.paused;
  const skips = [];
  try {
    let out = null;
    if (c.kind === 'texture' || c.kind === 'hybrid') {
      let extras = [];
      if (c.kind === 'hybrid' && c.plan.length) {
        const decodedDetail = await decodePlanLayers(c.plan.slice(0, 1), skips);
        if (decodedDetail.length) {
          const detail = buildBed(decodedDetail, { ...synth.opts, seconds: c.seconds, layers: 1, targetLufs: null });
          extras = [{
            channels: detail.channels,
            gainDb: Math.max(-18, Math.min(0, Number(c.extraGainDb) || -8)),
            name: c.plan[0].label || '细节层'
          }];
        }
      }
      out = buildTexture(clampTexture({ ...c.texture, seconds: c.seconds, sampleRate: 48000, targetLufs: null }), extras);
    } else {
      const decoded = await decodePlanLayers(c.plan, skips);
      if (!decoded.length) throw new Error('素材解码失败');
      out = buildBed(decoded, {
        ...synth.opts,
        seconds: c.seconds,
        layers: c.plan.length,
        targetLufs: null,
        layerGains: c.plan.map((l) => l.gainDb)
      });
    }
    // 拖比例时不做响度归一：拉低哪层就真的小下去，拉到 -60 就真的没声
    if (Number.isFinite(Number(c.masterGainDb))) {
      const g = Math.pow(10, Number(c.masterGainDb) / 20);
      if (g !== 1) {
        out.channels = out.channels.map((ch) => {
          const copy = new Float32Array(ch.length);
          for (let i = 0; i < ch.length; i++) copy[i] = ch[i] * g;
          return copy;
        });
        let lv = measureLufsLite(out.channels, out.sampleRate);
        // 不归一意味着可能混音过载：超过 -0.3 dBFS 就整体压回去，宁可小一点也不削波
        if (Number.isFinite(lv.peakDb) && lv.peakDb > -0.3) {
          const fix = Math.pow(10, (-0.3 - lv.peakDb) / 20);
          out.channels = out.channels.map((ch) => {
            const copy = new Float32Array(ch.length);
            for (let i = 0; i < ch.length; i++) copy[i] = ch[i] * fix;
            return copy;
          });
          lv = measureLufsLite(out.channels, out.sampleRate);
        }
        out.stats = { ...(out.stats || {}), ...lv, gainDb: Number(c.masterGainDb) };
      }
    }
    c.stats = out.stats || {};
    c.wav = synthEncode(out);
    const staged = await sb.invoke('synth:stage', { buffer: c.wav, name: (c.baseName || 'bed') + '_' + Date.now().toString(36) });
    if (staged && staged.ok) c.path = staged.path;
    if (synth.active === idx) {
      synth.result = { wav: c.wav, stats: c.stats, name: (c.baseName || 'bed') + '.wav', path: c.path };
    }
    if (wasLoaded) {
      retargetSynthItem(it, c);
      try {
        player.setUrl(audioUrl(c.path));
        if (wasPlaying) await player.play();
        player.seek(Math.max(0, Math.min(pos, (Number(c.stats.seconds) || pos))));
      } catch { /* 播放器换不了文件就等下次点播 */ }
      updateWavePanel();
      updateTransport();
    }
    renderSynthCandidates();
    synthStatus(`已按新比例重合成：${synthNum(c.stats.lufs)} LUFS · 峰值 ${synthNum(c.stats.peakDb)} dBFS`, 'ok');
    return c;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    synthStatus('重新合成失败：' + msg, 'err');
    return null;
  } finally {
    synth.liveBusy = false;
    if (synth.liveAgain) { synth.liveAgain = false; applySynthDetailLive(idx).catch(() => {}); }
  }
}

// 拖比例重合成后算一下响度，只用于状态行显示（不做归一）
function measureLufsLite(channels, sampleRate) {
  let sum = 0, n = 0, peak = 0;
  for (const ch of channels) {
    for (let i = 0; i < ch.length; i++) {
      const v = ch[i];
      sum += v * v;
      const a = Math.abs(v);
      if (a > peak) peak = a;
      n++;
    }
  }
  const rms = n ? Math.sqrt(sum / n) : 0;
  return {
    lufs: rms > 0 ? (-0.691 + 10 * Math.log10(rms * rms + 1e-12)) : -Infinity,
    peakDb: peak > 0 ? 20 * Math.log10(peak) : -Infinity
  };
}

// 老名字保留（__sb 里还在用）
async function applySynthDetail(idx) {
  return applySynthDetailLive(idx);
}

/* ---------- 入库 ---------- */

async function synthSaveCandidate(idx) {
  const c = synth.candidates[idx];
  if (!c) { toast('先生成一条底噪'); return null; }
  synthStatus('保存中…', 'busy');
  try {
    const saved = await sb.invoke('synth:save', {
      from: c.path || '',
      buffer: c.path ? undefined : c.wav,
      name: c.baseName
    });
    if (!saved || !saved.ok) throw new Error((saved && saved.error) || '保存失败');
    c.savedPath = saved.path;
    synthStatus('入库中…', 'busy');
    const files = await sb.invoke('library:scan', [saved.path]);
    const added = await addFiles(files || [], { analyzeFirst: true });
    const name = String(saved.path).split(/[\\/]/).pop();
    toast('已入库：' + name);
    synthStatus(`已保存并入库：${saved.path}` + (added && added.added ? '' : '（清单里已有这条）'), 'ok');
    return saved;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    synthStatus('保存失败：' + msg, 'err');
    toast(msg);
    return null;
  }
}

// ===========================================================================
// 云端音频生成（Stability / ElevenLabs / 自定义）
//
// 和 Agent 一样：密钥只存在主进程（safeStorage 加密），渲染层拿到的只有
// hasKey 和尾号。这里管三件事：多套配置的增删切换、查余额、点「云端生成」。
// ===========================================================================
const genState = { profiles: [], active: '', current: null, providers: [], busy: false, credits: null, quota: null };

function genStatus(text, kind = '') {
  const el = $('genStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'mono muted' + (kind ? ' ' + kind : '');
}

function fillGenFields(cur) {
  const set = (id, v) => { const el = $(id); if (el) el.value = v == null ? '' : String(v); };
  const keyEl = $('genKey');
  const pv = $('genProvider');
  if (!cur) {
    set('genName', '');
    set('genEndpoint', 'https://api.stability.ai');
    set('genModel', 'stable-audio-2');
    if (pv) pv.value = 'stability';
    if (keyEl) { keyEl.value = ''; keyEl.placeholder = '留空 = 不修改'; }
    genStatus('未配置');
    return;
  }
  set('genName', cur.name);
  set('genEndpoint', cur.endpoint);
  set('genModel', cur.model);
  if (pv) pv.value = cur.provider || 'stability';
  if (keyEl) {
    keyEl.value = '';
    keyEl.placeholder = cur.hasKey ? '已记住（尾号 ' + cur.keyTail + '），留空 = 不修改' : '填上服务商的 API Key';
  }
  genStatus(cur.hasKey ? '已记住：' + (cur.name || '') + '（尾号 ' + cur.keyTail + '）' : '还差密钥');
}

// Stable Audio 实测按秒计费：12 秒 44.1k 立体声 ≈ 18.8 credits（≈1.57/秒）
const GEN_CREDITS_PER_SEC = 1.57;

/* 生成类型：决定提示词尾部补哪些英文修饰词、默认时长与上限。
   点状动效 / 脚步这类要短、要干；长时长反而会生成一串重复。 */
const GEN_KINDS = {
  ambience: {
    label: '环境底噪',
    suffix: 'continuous ambience bed, seamless loop, steady level, no music, no speech',
    seconds: 30,
    max: 190
  },
  event: {
    label: '点状动效',
    suffix: 'single one-shot sound effect, dry, close perspective, no music, no reverb tail',
    seconds: 3,
    max: 30
  },
  foley: {
    label: '脚步 / 拟音',
    suffix: 'foley recording, natural, close-miked, small cloth movement, no music',
    seconds: 5,
    max: 30
  },
  ui: {
    label: '界面 / 提示音',
    suffix: 'short UI notification sound, clean, designed, no music, dry',
    seconds: 2,
    max: 15
  },
  custom: { label: '自定义', suffix: '', seconds: 10, max: 190 }
};

const HAS_CJK = /[\u3400-\u9fff\uff00-\uffef]/;
const HAS_NON_ASCII = /[^\x00-\x7F]/;

/** 按类型对齐时长与上限（类型决定「这种声音该多长」）。 */
function genKindSetup(keepSeconds) {
  const sel = $('genKind');
  const kind = (sel && sel.value) || 'ambience';
  const conf = GEN_KINDS[kind] || GEN_KINDS.ambience;
  const secEl = $('genSeconds');
  if (secEl) {
    secEl.max = String(conf.max);
    if (!keepSeconds) secEl.value = String(conf.seconds);
    const v = Math.max(1, Math.min(conf.max, Number(secEl.value) || conf.seconds));
    secEl.value = String(v);
  }
  const promptEl = $('genPrompt');
  if (promptEl) {
    promptEl.placeholder = kind === 'ambience'
      ? '例如：night park ambience, distant crickets, light breeze in trees, no music'
      : kind === 'event'
        ? '例如：a heavy wooden door slamming shut, close, dry'
        : kind === 'foley'
          ? '例如：leather shoes on wet concrete, slow walk'
          : kind === 'ui'
            ? '例如：soft confirmation blip for a desktop app'
            : (getLang() === 'en-US'
              ? 'e.g. crisp metallic latch clicking shut, close mic, dry room'
              : tr('例如：中文也行，打开开关会自动翻成英文'));
  }
}

/** 把中文需求翻成英文（用当前接入的语义检索模型）。失败就原样返回。 */
async function genTranslateToEnglish(text) {
  const raw = String(text || '').trim();
  if (!raw || !HAS_NON_ASCII.test(raw)) return { ok: true, text: raw };
  const sys =
    'Translate and refine the user sound-effect request from any language into a single concise English prompt for an audio generation model. ' +
    'Output ONLY pure ASCII English comma-separated acoustic descriptors (8-25 words), no explanations, no quotes, no non-English characters. ' +
    'Preserve material, action, distance, space, and mood; do not add music unless explicitly requested. ' +
    'Avoid violent moderation triggers (avoid slam/smash/explode/scream/shoot; prefer neutral wording like shut/close/impact/burst/voice).';
  const cleanEn = (str) => String(str || '')
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/[，、；：]/g, ', ')
    .replace(/[。“”‘’（）【】]/g, ' ')
    .replace(/[—–]/g, '-');
  let lastErr = '';
  // deepseek-flash 等思考模型会先消耗推理 token，加大两档预算并在所有输出行里检索纯英文句
  const budgets = [1600, 2800];
  for (let attempt = 0; attempt < budgets.length; attempt += 1) {
    try {
      const r = await sb.invoke('agent:chat', {
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: raw }
        ],
        role: 'expand',
        temperature: 0.2,
        maxTokens: budgets[attempt]
      });
      if (r && r.ok) {
        recordAiUsage(r, 'translate');
        const lines = cleanEn(r.text || r.content || '').split(/\r?\n/).map((s) =>
          s.trim().replace(/^[-*\d.)\s]+/, '').replace(/^["'`]+|["'`]+$/g, '').replace(/\s+/g, ' ').trim()
        ).filter(Boolean);
        const enLine = lines.find((ln) => /[a-zA-Z]{2,}/.test(ln) && !HAS_NON_ASCII.test(ln));
        if (enLine) return { ok: true, text: enLine };
        lastErr = '模型未返回纯英文描述';
      } else if (r && r.error) {
        lastErr = String(r.error).slice(0, 120);
      }
    } catch (e) {
      lastErr = String((e && e.message) || e).slice(0, 120);
    }
  }
  return { ok: false, text: raw, error: lastErr || '翻译未返回有效英文' };
}

function fmtSpan(sec) {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h) return h + ' 小时 ' + m + ' 分';
  if (m) return m + ' 分 ' + r + ' 秒';
  return r + ' 秒';
}

/** 把「余额 / 还能生成多长 / 本次大约花多少」写进生成面板那一行。 */
function renderGenBalance() {
  const el = $('genBalance');
  if (!el) return;
  // ElevenLabs 是「字符额度」不是积分：只说真实数值，不套 Stability 的 credits 估算
  if (genState.current && genState.current.provider === 'elevenlabs') {
    const promptEl = $('genPrompt');
    const chars = promptEl ? promptEl.value.trim().length : 0;
    const q = genState.quota;
    if (!q || !q.characterLimit) {
      el.textContent = '字符额度 — · 点右侧「查余额」读取 ElevenLabs 订阅';
      el.className = 'ai-status mono';
      el.title = 'ElevenLabs 按字符计费，不是积分；查一次订阅就能看到本月已用 / 上限';
      return;
    }
    const left = Math.max(0, q.characterLimit - q.characterCount);
    el.textContent = '字符额度 ' + q.characterCount.toLocaleString('en-US') + ' / '
      + q.characterLimit.toLocaleString('en-US') + '（剩余 ' + left.toLocaleString('en-US') + '）'
      + (chars ? ' · 本次描述 ' + chars + ' 字符' : '');
    el.className = 'ai-status mono' + (chars > left ? ' err' : '');
    el.title = 'ElevenLabs' + (q.tier ? '（' + q.tier + '）' : '')
      + '：这里读的是订阅的字符用量（不是积分），服务端统计有延迟；'
      + '刚生成完可能还没扣，过一会儿再查一次才是最终数字。';
    return;
  }
  const secEl = $('genSeconds');
  const cntEl = $('genCount');
  const seconds = Math.max(1, Math.min(190, Number(secEl && secEl.value) || 30));
  const count = Math.max(1, Math.min(4, Number(cntEl && cntEl.value) || 1));
  const cost = Math.round(seconds * count * GEN_CREDITS_PER_SEC);
  const tail = '本次约 ' + cost + ' credits（' + seconds + ' 秒 × ' + count + ' 条）';
  if (genState.credits == null) {
    el.textContent = '余额 — · ' + tail;
    el.className = 'ai-status mono';
    el.title = '点右侧「查余额」可以查当前配置的剩余额度';
    return;
  }
  const creditsShown = Math.round(genState.credits * 10) / 10;
  const canSec = Math.floor(genState.credits / GEN_CREDITS_PER_SEC);
  const short = genState.credits < cost;
  el.textContent =
    '余额 ' + creditsShown + ' credits ≈ 还能生成 ' + fmtSpan(canSec) + ' · ' + tail +
    (short ? ' · 余额可能不够这次' : '');
  el.className = 'ai-status mono' + (short ? ' err' : '');
  el.title = short
    ? '余额可能不够本次生成，先去账户充值或把时长/条数调小'
    : '按 1.57 credits/秒估算（Stability Stable Audio）';
}

/** 查一次余额（失败只写「—」，不打扰）。 */
async function refreshGenBalance() {
  try {
    const r = await sb.invoke('gen:balance');
    if (r && r.ok && typeof r.credits === 'number') {
      genState.credits = r.credits;
      genState.quota = null;
    } else if (r && r.ok && typeof r.characterLimit === 'number' && r.characterLimit > 0) {
      genState.credits = null;
      genState.quota = {
        characterCount: Number(r.characterCount) || 0,
        characterLimit: Number(r.characterLimit) || 0,
        tier: r.tier || ''
      };
    } else {
      genState.credits = null;
      genState.quota = null;
    }
  } catch {
    genState.credits = null;
    genState.quota = null;
  }
  renderGenBalance();
}

/** AI 工具面板里那排「模型」下拉：只列音频生成配置。 */
function renderGenModelBar() {
  const sel = $('genModelSelect');
  if (!sel) return;
  sel.textContent = '';
  const list = genState.profiles || [];
  if (!list.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '未配置（点「管理…」填接口和密钥）';
    sel.appendChild(o);
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  for (const p of list) {
    const o = document.createElement('option');
    o.value = p.id;
    o.textContent = p.name + (p.hasKey ? '（尾号 ' + p.keyTail + '）' : '（未填密钥）');
    sel.appendChild(o);
  }
  sel.value = genState.active || (list[0] && list[0].id) || '';
}

function renderGenProfiles() {
  const sel = $('genProfile');
  if (!sel) { renderGenModelBar(); return; }
  sel.innerHTML = '';
  if (!genState.profiles.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = '还没有配置（填好下面几项点「保存」）';
    sel.appendChild(o);
  } else {
    for (const p of genState.profiles) {
      const o = document.createElement('option');
      o.value = p.id;
      o.textContent = p.name + (p.hasKey ? '（尾号 ' + p.keyTail + '）' : '（未填密钥）');
      sel.appendChild(o);
    }
    if (genState.active) sel.value = genState.active;
  }
  fillGenFields(genState.current);
  renderGenModelBar();
}

async function loadGenConfig() {
  let r = null;
  try { r = await sb.invoke('gen:profiles'); } catch { r = null; }
  if (r && !r.error) {
    genState.providers = r.providers || [];
    genState.profiles = r.profiles || [];
    genState.active = r.active || '';
    genState.current = r.current || null;
  }
  renderGenProfiles();
}

async function saveGenProfile(asNew = false) {
  const payload = {
    id: asNew ? '' : (genState.current && genState.current.id) || '',
    name: ($('genName') && $('genName').value.trim()) || '',
    provider: ($('genProvider') && $('genProvider').value) || 'stability',
    endpoint: ($('genEndpoint') && $('genEndpoint').value.trim()) || '',
    model: ($('genModel') && $('genModel').value.trim()) || ''
  };
  const keyEl = $('genKey');
  const key = keyEl && keyEl.value.trim();
  if (key) payload.apiKey = key;
  genStatus('保存中…', 'busy');
  try {
    const r = await sb.invoke('gen:profile-save', payload);
    if (!r || !r.ok) throw new Error((r && r.error) || '保存失败');
    genState.profiles = r.profiles || [];
    genState.active = r.active || '';
    genState.current = r.current || null;
    if (keyEl) keyEl.value = '';
    renderGenProfiles();
    toast('音频生成配置已保存');
  } catch (err) {
    genStatus('保存失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

async function deleteGenProfile() {
  if (!genState.current || !genState.current.id) { toast('当前没有可删除的配置'); return; }
  if (!confirm('删除配置「' + (genState.current.name || '') + '」？密钥也会一起删掉。')) return;
  try {
    const r = await sb.invoke('gen:profile-delete', { id: genState.current.id });
    if (!r || !r.ok) throw new Error((r && r.error) || '删除失败');
    genState.profiles = r.profiles || [];
    genState.active = r.active || '';
    genState.current = r.current || null;
    renderGenProfiles();
  } catch (err) {
    genStatus('删除失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

async function clearGenKey() {
  if (!genState.current) { toast('还没有配置'); return; }
  try {
    const r = await sb.invoke('gen:profile-save', { id: genState.current.id, apiKey: null });
    if (!r || !r.ok) throw new Error((r && r.error) || '删除失败');
    genState.profiles = r.profiles || [];
    genState.current = r.current || null;
    renderGenProfiles();
    toast('已删除密钥');
  } catch (err) {
    genStatus('删除密钥失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

async function checkGenBalance() {
  genStatus('查询中…', 'busy');
  try {
    const r = await sb.invoke('gen:balance');
    if (!r || !r.ok) throw new Error((r && r.error) || '查询失败');
    const c = r.credits;
    // 实测 Stable Audio 2 按秒计费：12 秒 44.1k 立体声约 18.8 credits（≈1.57/秒）
    if (typeof c === 'number') {
      const secs = Math.floor(c / 1.57);
      genStatus('余额 ' + c + ' credits ≈ ' + secs + ' 秒音频（60 秒的约 ' + Math.floor(secs / 60) + ' 条）', 'ok');
    } else if (typeof r.characterLimit === 'number' && r.characterLimit > 0) {
      const used = Number(r.characterCount) || 0;
      const lim = r.characterLimit;
      genStatus('ElevenLabs 字符额度：已用 ' + used.toLocaleString('en-US') + ' / ' + lim.toLocaleString('en-US')
        + '（剩余 ' + Math.max(0, lim - used).toLocaleString('en-US') + ' 字符）'
        + (r.tier ? ' · 订阅 ' + r.tier : ''), 'ok');
      genState.quota = { characterCount: used, characterLimit: lim, tier: r.tier || '' };
      genState.credits = null;
      renderGenBalance();
    } else {
      genStatus('余额：' + (r.raw || '未知'), 'ok');
    }
  } catch (err) {
    genStatus('查询失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

/** 设置 → 音频生成：按当前需求 + 时长 + 条数，调云端模型生成并入库。 */
async function genRunCloud() {
  if (genState.busy) return null;
  const promptEl = $('genPrompt');
  const prompt = (promptEl && promptEl.value.trim()) || '';
  const setRun = (text, kind) => {
    const el = $('genRunStatus');
    if (!el) return;
    el.textContent = text || '';
    el.className = 'mono muted' + (kind ? ' ' + kind : '');
  };
  if (!prompt) { setRun('先写一句你要的声音', 'err'); toast('先写一句你要的声音'); return null; }
  const kindSel = $('genKind');
  const kind = (kindSel && kindSel.value) || 'ambience';
  const kindConf = GEN_KINDS[kind] || GEN_KINDS.ambience;
  const trEl = $('genTranslated');
  let finalPrompt = prompt;
  const nonEn = HAS_NON_ASCII.test(prompt);
  const trOn = !isEn() && (!$('genTranslate') || $('genTranslate').checked);
  if (nonEn && trOn) {
    setRun(tPair('正在将提示词翻成英文…', 'Translating prompt to English…'), 'busy');
    const trRes = await genTranslateToEnglish(prompt);
    if (!trRes || !trRes.ok || HAS_NON_ASCII.test(trRes.text)) {
      const why = (trRes && trRes.error) ? `（${trRes.error}）` : '';
      const msg = `翻译成英文失败，已拦截生成以防白扣额度${why}，请重试或直接输入英文描述`;
      setRun(msg, 'err');
      toast(msg);
      if (trEl) { trEl.textContent = ''; trEl.classList.add('hidden'); }
      return null;
    }
    finalPrompt = trRes.text;
    if (trEl) {
      trEl.textContent = tPair('发送给音效模型的英文：', 'English prompt sent to model: ') + trRes.text;
      trEl.classList.toggle('hidden', false);
    }
  } else if (trEl) {
    trEl.textContent = '';
    trEl.classList.add('hidden');
  }
  // 「稀疏 / 偶尔 / 远处」这类需求，要额外强调留白，否则模型会给一条不间断的厚噪声
  const SPARSE_RE = /sparse|occasional|distant|quiet|calm|light traffic|empty|\u7a00\u758f|\u5076\u5c14|\u8fdc\u5904|\u5b89\u9759|\u7a7a\u65f7/;
  let kindSuffix = kindConf.suffix || '';
  if (kind === 'ambience' && SPARSE_RE.test(finalPrompt)) {
    kindSuffix += (kindSuffix ? ', ' : '') + 'sparse, low level, distant, wide spaces of near silence between events';
  }
  if (kindSuffix) finalPrompt = finalPrompt.replace(/[,\s]+$/, '') + ', ' + kindSuffix;
  const secEl = $('genSeconds');
  const seconds = Math.max(1, Math.min(kindConf.max, Number(secEl && secEl.value) || kindConf.seconds));
  const cntEl = $('genCount');
  const count = Math.max(1, Math.min(4, Number(cntEl && cntEl.value) || 1));
  genState.busy = true;
  const btn = $('btnGenRun');
  if (btn) btn.disabled = true;
  const done = [];
  let firstItem = null;
  const batchCat = createAiBatchCategory(kindConf.label);
  const addedToBatch = [];
  const pendingWrites = [];
  let playedFirst = false;
  try {
    for (let i = 0; i < count; i += 1) {
      setRun('第 ' + (i + 1) + '/' + count + ' 条生成中…（' + seconds + ' 秒，可能要十几秒）', 'busy');
      const r = await sb.invoke('gen:generate', { prompt: finalPrompt, seconds });
      if (!r || !r.ok) throw new Error((r && r.error) || '生成失败');
      const want = String(r.path);
      const base = want.split(/[\\/]/).pop();
      // 3.2.1 AI 生成秒播：文件已落地，立即注册到 state.byPath 并第一时间起播，落盘/查余额/大库统计全部后置异步
      const quickFile = { path: want, name: base, size: Number(r.bytes) || 0, mtimeMs: Date.now() };
      const addRes = addFiles([quickFile], {
        analyzeFirst: true,
        silent: true,
        categoryId: batchCat ? batchCat.id : null
      });
      if (addRes && addRes.writePromise) pendingWrites.push(addRes.writePromise);
      const it = state.byPath.get(want)
        || state.items.find((x) => x.path === want || x.name === base)
        || (addRes && Array.isArray(addRes.fresh) ? addRes.fresh[0] : null);
      if (it) {
        if (batchCat && it.categoryId !== batchCat.id) {
          it.categoryId = batchCat.id;
          pendingDirtyPaths.add(it.path);
        }
        addedToBatch.push(it);
        if (!firstItem) firstItem = it;
      }
      if (firstItem && !playedFirst) {
        playedFirst = true;
        void selectItem(firstItem, { play: true });
      }
      done.push(base);
      setRun('第 ' + (i + 1) + '/' + count + ' 条已生成（' + Math.round((r.ms || 0) / 1000) + 's，'
        + Math.round((r.bytes || 0) / 1024) + ' KB）' + (i === 0 && firstItem ? '，正在试听…' : ''), 'busy');
    }
    scheduleSave();
    renderSidebar();
    renderGenResults(addedToBatch);
    void refreshGenBalance();
    void Promise.all(pendingWrites).then(() => {
      if (state.megaMode) void refreshMegaStats();
    });
    void genFilesLoad('cloud');
    void loadGenLog();
    setRun(
      '已入库 ' + done.length + ' 条（' + kindConf.label + (finalPrompt !== prompt ? '，已翻成英文' : '')
        + (firstItem ? '；正在试听第 1 条，可直接修剪 / 加效果 / 拖出' : '') + '）：' + done.join('、'),
      'ok'
    );
    toast('云端生成并入库 ' + done.length + ' 条');
    return done;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    setRun('生成失败：' + msg + (done.length ? '（已入库 ' + done.length + ' 条）' : ''), 'err');
    toast(msg);
    return done.length ? done : null;
  } finally {
    genState.busy = false;
    if (btn) btn.disabled = false;
  }
}

/* ---- 本机生成：桥接 SoundBox（1.9.7） ---------------------------------- */

const sboxState = {
  reachable: false,
  health: null,
  models: [],
  installPath: '',
  installUrl: '',
  probed: false,
  probedAt: 0,
  probing: false,
  busy: false,
  jobId: '',
  dl: null,
  dlTimer: null,
  runtime: null,
  runtimeJob: null,
  runtimeTimer: null,
  last: null
};

function sboxRunStatus(text, kind = '') {
  const el = $('sboxRunStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-status' + (kind ? ' ' + kind : '');
}

function sboxBadge(kind, text) {
  const el = $('sboxBadge');
  if (!el) return;
  el.className = 'sbox-badge' + (kind ? ' ' + kind : '');
  const t = $('sboxStatusText');
  if (t) t.textContent = text || '';
}

function sboxHint(text) {
  const el = $('sboxHint');
  if (el) el.textContent = text || '';
}

function sboxSetBusy(on) {
  sboxState.busy = !!on;
  const gen = $('sboxGenerate');
  const cancel = $('sboxCancel');
  if (gen) gen.disabled = !!on;
  if (cancel) cancel.classList.toggle('hidden', !on);
  const wrap = $('sboxProgressWrap');
  if (wrap) wrap.classList.toggle('hidden', !on);
  if (!on) {
    const bar = $('sboxProgressBar');
    if (bar) bar.style.width = '0%';
  }
}

function ensureSoundboxCategory() {
  ensureAiLibraryRoot();
  const name = 'SoundBox 生成';
  let cat = state.categories.find((c) => c.name === name && catParentId(c) === AI_ROOT_ID);
  if (!cat) {
    cat = { id: newCategoryId(), name, parentId: AI_ROOT_ID, auto: null };
    state.categories.push(cat);
    setCatCollapsed(AI_ROOT_ID, false);
  }
  return cat;
}

function sboxProgress(pct) {
  const bar = $('sboxProgressBar');
  if (!bar) return;
  const v = Math.max(0, Math.min(1, Number(pct) || 0));
  bar.style.width = Math.round(v * 100) + '%';
}

const SBOX_PHASE = {
  queued: '排队中',
  downloading: '下载模型',
  loading: '加载模型',
  generating: '生成中',
  encoding: '编码 WAV',
  done: '完成'
};

function sboxModelOf(id) {
  return (sboxState.models || []).find((m) => m && m.id === id) || null;
}

function sboxModelUsable(m) {
  return !!m && (m.status === 'installed' || m.status === 'loaded');
}

/** audio.cpp 运行时是否就绪。旧版 SoundBox 没有 runtime 路由时按“未知/就绪”处理。 */
function sboxRuntimeReady() {
  const rt = sboxState.runtime;
  const engine = rt && rt.engine;
  if (!engine) return true;
  return engine.installed !== false;
}

/** 未安装的模型是否缺 audio.cpp 运行时。 */
function sboxModelNeedsRuntime(m) {
  if (!m || sboxModelUsable(m)) return false;
  if (!sboxRuntimeReady()) return true;
  return m.status === 'needs_runtime' || m.installed_deps === false;
}

/** 模型擅长什么：只做展示/选型提示，不参与生成逻辑。 */
function sboxModelPref(m) {
  const id = String((m && m.id) || '');
  const name = String((m && m.name) || '');
  const text = id + ' ' + name;
  if (/stable-audio-3-sfx|\bsfx\b|sound-?effect/i.test(text)) {
    return { key: 'sfx', label: '音效强', hint: '拟音 / 环境声 / 点状动效首选' };
  }
  if (/tts|speech|voice|chatterbox|cosyvoice|qwen3-tts|kokoro|index-?tts|fish|vibevoice|higgs/i.test(text)) {
    return { key: 'voice', label: '对白强', hint: '配音 / 台词 / 旁白；不是音效模型' };
  }
  if (/music|ace-step|minimax/i.test(text)) {
    return { key: 'music', label: '音乐强', hint: '配乐 / 歌曲 / 循环；不是对白模型' };
  }
  return { key: 'general', label: '通用', hint: '按模型描述选择用途' };
}

function sboxFillModels(preferId) {
  const sel = $('sboxModel');
  if (!sel) return;
  const prev = preferId || sel.value;
  const list = (sboxState.models || []).slice().sort((a, b) => {
    const rank = (m) => (m.status === 'loaded' ? 0 : m.status === 'installed' ? 1 : m.status === 'downloading' ? 2 : 3);
    return rank(a) - rank(b) || String(a.name || a.id).localeCompare(String(b.name || b.id));
  });
  sel.textContent = '';
  if (!list.length) {
    const o = document.createElement('option');
    o.value = '';
    o.textContent = sboxState.reachable ? '没有模型' : '未连接';
    sel.appendChild(o);
    sel.disabled = true;
    sboxModelChanged();
    return;
  }
  for (const m of list) {
    const o = document.createElement('option');
    o.value = m.id;
    const status = m.status === 'loaded' ? '已加载'
      : m.status === 'installed' ? '已安装'
        : m.status === 'downloading' ? '下载中'
          : m.status === 'needs_runtime' ? '缺运行库' : '未下载';
    const pref = sboxModelPref(m);
    o.textContent = `${m.name || m.id} · ${status} · ${pref.label}`;
    o.title = pref.hint || '';
    // 未下载也可以选中：选中后才能点下方的「下载模型」
    sel.appendChild(o);
  }
  const pick = list.find((m) => m.id === prev) || list.find(sboxModelUsable) || list[0];
  sel.value = pick ? pick.id : '';
  sel.disabled = false;
  sboxModelChanged();
}

function sboxModelChanged() {
  const m = sboxModelOf($('sboxModel') && $('sboxModel').value);
  const sec = $('sboxSeconds');
  if (sec && m) {
    const max = Math.max(1, Math.min(600, Number(m.max_duration_s) || 190));
    sec.max = String(max);
    const def = Math.max(1, Math.min(max, Number(m.defaults && m.defaults.duration_s) || 8));
    // 只有当前值越界 / 还是空的才改，别覆盖用户手填的时长
    const cur = Number(sec.value);
    if (!cur || cur > max) sec.value = String(def);
  }
  const usable = sboxModelUsable(m);
  const gen = $('sboxGenerate');
  if (gen) gen.disabled = sboxState.busy || !sboxState.reachable || !usable;
  sboxSyncModelMeta();
}

function sboxSyncModelMeta() {
  const m = sboxModelOf($('sboxModel') && $('sboxModel').value);
  const pref = m ? sboxModelPref(m) : null;
  const badge = $('sboxModelPref');
  if (badge) {
    badge.className = 'sbox-pref' + (pref ? ' on ' + pref.key : '');
    badge.textContent = pref ? pref.label : '';
    badge.title = pref ? pref.hint : '';
  }
  const btn = $('sboxModelDownload');
  const note = $('sboxModelNote');
  if (!btn || !note) return;
  const dl = sboxState.dl && m && sboxState.dl.id === m.id ? sboxState.dl : null;
  const rtJob = sboxState.runtimeJob;
  const needsRuntime = !!m && sboxModelNeedsRuntime(m);
  const needMb = m ? Number(m.vram_estimate_mb) || 0 : 0;
  const haveMb = Number(sboxState.health && sboxState.health.vram_total_mb) || 0;
  const vramWarn = needMb && haveMb && needMb > haveMb * 0.9
    ? `约需 ${(needMb / 1024).toFixed(1)} GB 显存，本机 ${(haveMb / 1024).toFixed(1)} GB，可能跑不动。`
    : '';
  let action = '下载模型';
  let disabled = true;
  let text = '';
  if (!sboxState.reachable) {
    action = '未连接';
    text = '先启动 SoundBox，再回来下载模型。';
  } else if (!m) {
    action = '下载模型';
    text = sboxState.models.length ? '先选一个模型。' : 'SoundBox 还没有返回模型清单；点「重新检查」。';
  } else if (sboxModelUsable(m)) {
    action = m.status === 'loaded' ? '已加载' : '已安装';
    text = (pref ? pref.hint + '。' : '') + vramWarn + '可以直接生成。';
  } else if (needsRuntime) {
    if (rtJob) {
      const pct = Math.round((Number(rtJob.pct) || 0) * 100);
      action = '安装运行时 ' + pct + '%';
      text = '正在通过 SoundBox 安装 audio.cpp 运行时；装好后会自动开始下载当前模型。';
    } else {
      action = '安装运行时';
      disabled = sboxState.busy || !!sboxState.dl;
      text = (pref ? pref.hint + '。' : '') + vramWarn
        + '这个模型需要 audio.cpp 运行时。点右侧按钮由 SoundBox 自动安装，装好后会自动继续下载当前模型。';
    }
  } else if (dl || m.status === 'downloading') {
    const pct = dl ? Math.round((Number(dl.pct) || 0) * 100) : 0;
    action = '下载中 ' + pct + '%';
    text = vramWarn + '正在通过 SoundBox 下载；完成后会自动刷新并选中。';
  } else {
    action = '下载模型';
    disabled = sboxState.busy;
    text = (pref ? pref.hint + '。' : '') + vramWarn + '还没下载，点右侧按钮在后台下载；完成后会自动出现在可选模型里。';
  }
  btn.textContent = action;
  btn.disabled = disabled;
  btn.classList.toggle('hidden', !m || !sboxState.reachable);
  note.textContent = text;
}

function sboxStopModelPoll() {
  if (sboxState.dlTimer) clearInterval(sboxState.dlTimer);
  sboxState.dlTimer = null;
}

async function sboxPollModelDownload() {
  const dl = sboxState.dl;
  if (!dl || !dl.jobId) return;
  if (dl.polling) return;
  dl.polling = true;
  try {
    const r = await sb.invoke('soundbox:model-job', { jobId: dl.jobId });
    if (!r || !r.ok) {
      sboxRunStatus('模型下载状态读取失败：' + ((r && r.error) || '未知错误'), 'err');
      return;
    }
    const j = (r && r.job) || {};
    const pct = Math.max(0, Math.min(1, Number(j.progress) || 0));
    dl.pct = pct;
    dl.phase = j.phase || j.status || '';
    const phase = SBOX_PHASE[dl.phase] || dl.phase || '下载模型';
    if (j.status === 'error' || j.status === 'cancelled') {
      sboxStopModelPoll();
      sboxState.dl = null;
      await sboxLoadModels();
      sboxRunStatus(j.status === 'cancelled' ? '已取消模型下载' : ('模型下载失败：' + (j.error || j.message || '未知错误')), j.status === 'cancelled' ? '' : 'err');
      return;
    }
    if (j.status === 'done') {
      sboxStopModelPoll();
      sboxState.dl = null;
      await sboxLoadModels(dl.id);
      sboxRunStatus('模型下载完成：' + (sboxModelOf(dl.id)?.name || dl.id) + '，已刷新可选模型。', 'ok');
      toast('模型下载完成：' + (sboxModelOf(dl.id)?.name || dl.id));
      return;
    }
    sboxSyncModelMeta();
    const label = dl.phase === 'downloading' ? '模型下载中' : ('模型' + phase);
    sboxRunStatus(label + ' ' + Math.round(pct * 100) + '%', 'busy');
  } catch (err) {
    sboxRunStatus('模型下载状态读取失败：' + String(err && err.message ? err.message : err), 'err');
  } finally {
    dl.polling = false;
  }
}

async function sboxDownloadModel() {
  const m = sboxModelOf($('sboxModel') && $('sboxModel').value);
  if (!m) return;
  if (!sboxState.reachable) {
    sboxRunStatus('SoundBox 没有运行：先点「启动 SoundBox」', 'err');
    return;
  }
  if (sboxModelUsable(m)) {
    sboxRunStatus('这个模型已经安装好了。', '');
    return;
  }
  if (sboxModelNeedsRuntime(m)) {
    void sboxInstallRuntime();
    return;
  }
  if (m.status === 'needs_runtime') {
    sboxRunStatus('缺 audio.cpp 运行时：先安装运行时，再下载模型。', 'err');
    return;
  }
  if (sboxState.dl) return;
  const btn = $('sboxModelDownload');
  if (btn) btn.disabled = true;
  sboxRunStatus('正在让 SoundBox 准备下载：' + (m.name || m.id) + '…', 'busy');
  try {
    const r = await sb.invoke('soundbox:model-download', { id: m.id });
    if (!r || !r.ok) {
      throw new Error((r && r.error) || 'SoundBox 没有接受下载任务');
    }
    sboxState.dl = { id: m.id, jobId: String(r.jobId || ''), pct: 0, phase: 'queued', polling: false };
    if (!sboxState.dl.jobId) throw new Error('SoundBox 没有返回下载任务 id');
    sboxSyncModelMeta();
    sboxRunStatus('已提交下载：' + (m.name || m.id) + '，后台下载中…', 'busy');
    sboxStopModelPoll();
    sboxState.dlTimer = setInterval(() => { void sboxPollModelDownload(); }, 1000);
    void sboxPollModelDownload();
  } catch (err) {
    sboxState.dl = null;
    sboxSyncModelMeta();
    sboxRunStatus('模型下载失败：' + String(err && err.message ? err.message : err), 'err');
    toast('模型下载失败');
  }
}

async function sboxLoadRuntime() {
  try {
    const r = await sb.invoke('soundbox:runtime');
    sboxState.runtime = r && r.ok ? r.runtime : null;
  } catch {
    sboxState.runtime = null;
  }
}

function sboxStopRuntimePoll() {
  if (sboxState.runtimeTimer) clearInterval(sboxState.runtimeTimer);
  sboxState.runtimeTimer = null;
}

async function sboxPollRuntime() {
  const rt = sboxState.runtimeJob;
  if (!rt || !rt.jobId) return;
  if (rt.polling) return;
  rt.polling = true;
  try {
    const r = await sb.invoke('soundbox:model-job', { jobId: rt.jobId });
    if (!r || !r.ok) {
      sboxRunStatus('运行时安装状态读取失败：' + ((r && r.error) || '未知错误'), 'err');
      return;
    }
    const j = (r && r.job) || {};
    rt.pct = Math.max(0, Math.min(1, Number(j.progress) || 0));
    rt.phase = j.phase || j.status || '';
    if (j.status === 'error' || j.status === 'cancelled') {
      sboxStopRuntimePoll();
      sboxState.runtimeJob = null;
      await sboxLoadRuntime();
      await sboxLoadModels();
      sboxRunStatus(j.status === 'cancelled' ? '已取消运行时安装' : ('运行时安装失败：' + (j.error || j.message || '未知错误')), 'err');
      return;
    }
    if (j.status === 'done') {
      sboxStopRuntimePoll();
      const modelId = rt.modelId;
      sboxState.runtimeJob = null;
      await sboxLoadRuntime();
      await sboxLoadModels(modelId);
      if (modelId) {
        sboxRunStatus('audio.cpp 运行时安装完成，开始下载模型…', 'ok');
        await sboxDownloadModel();
      } else {
        sboxRunStatus('audio.cpp 运行时安装完成。', 'ok');
      }
      toast('audio.cpp 运行时已安装');
      return;
    }
    sboxSyncModelMeta();
    sboxRunStatus('安装 audio.cpp 运行时 ' + Math.round(rt.pct * 100) + '%', 'busy');
  } catch (err) {
    sboxRunStatus('运行时安装状态读取失败：' + String(err && err.message ? err.message : err), 'err');
  } finally {
    rt.polling = false;
  }
}

async function sboxInstallRuntime() {
  if (sboxState.runtimeJob) return;
  const m = sboxModelOf($('sboxModel') && $('sboxModel').value);
  if (!sboxState.reachable) {
    sboxRunStatus('SoundBox 没有运行：先点「启动 SoundBox」', 'err');
    return;
  }
  const btn = $('sboxModelDownload');
  if (btn) btn.disabled = true;
  sboxRunStatus('正在让 SoundBox 安装 audio.cpp 运行时…', 'busy');
  try {
    const r = await sb.invoke('soundbox:runtime-install');
    if (!r || !r.ok) throw new Error((r && r.error) || 'SoundBox 没有接受运行时安装任务');
    const jobId = String(r.jobId || '');
    if (!jobId) throw new Error('SoundBox 没有返回运行时安装任务 id');
    sboxState.runtimeJob = { jobId, modelId: m ? m.id : '', pct: 0, phase: 'queued', polling: false };
    sboxSyncModelMeta();
    sboxRunStatus('已提交 audio.cpp 运行时安装，后台进行中…', 'busy');
    sboxStopRuntimePoll();
    sboxState.runtimeTimer = setInterval(() => { void sboxPollRuntime(); }, 1200);
    void sboxPollRuntime();
  } catch (err) {
    sboxState.runtimeJob = null;
    sboxSyncModelMeta();
    sboxRunStatus('运行时安装失败：' + String(err && err.message ? err.message : err), 'err');
    toast('运行时安装失败');
  }
}

function sboxModelAction() {
  const m = sboxModelOf($('sboxModel') && $('sboxModel').value);
  if (m && sboxModelNeedsRuntime(m)) return sboxInstallRuntime();
  return sboxDownloadModel();
}

function sboxApplyStatus(r) {
  const st = r || {};
  sboxState.reachable = !!st.reachable;
  sboxState.health = st.health || null;
  sboxState.installPath = st.installPath || '';
  sboxState.installUrl = st.installUrl || '';
  const launch = $('sboxLaunch');
  const locate = $('sboxLocate');
  const get = $('sboxGet');
  if (launch) launch.classList.toggle('hidden', !(st.reachable === false && st.installPath));
  if (locate) locate.classList.toggle('hidden', st.reachable !== false);
  if (get) get.classList.toggle('hidden', !(st.reachable === false && !st.installPath));
  if (st.reachable) {
    const h = st.health || {};
    const gpu = h.gpu_name ? ' · ' + h.gpu_name : '';
    sboxBadge('on', '已连接' + (h.version ? ' v' + h.version : ''));
    sboxHint('SoundBox 已连接' + gpu + '。生成结果直接进库：可以修剪、加效果、拖进 DAW；不满意就再生成一条。');
    sboxModelChanged();
  } else {
    sboxBadge('off', '未连接');
    sboxHint(st.installPath
      ? '检测到 SoundBox，但服务没有运行。点「启动 SoundBox」，等它起来再生成。'
      : '没有检测到本机 SoundBox。先安装（Mirli），装好后回到这里点「重新检查」。');
    sboxState.models = [];
    sboxState.runtime = null;
    sboxStopModelPoll();
    sboxStopRuntimePoll();
    sboxState.runtimeJob = null;
    sboxState.dl = null;
    sboxFillModels();
    const gen = $('sboxGenerate');
    if (gen) gen.disabled = true;
  }
}

async function sboxProbe(force = false) {
  if (sboxState.probing) return;
  if (!force && sboxState.probed && Date.now() - sboxState.probedAt < 30000) return;
  sboxState.probing = true;
  sboxBadge('busy', '检查中…');
  sboxRunStatus('正在连接 127.0.0.1:17494…');
  try {
    const r = await sb.invoke('soundbox:status');
    sboxState.probed = true;
    sboxState.probedAt = Date.now();
    sboxApplyStatus(r);
    if (r && r.reachable) {
      await sboxLoadRuntime();
      await sboxLoadModels();
      sboxRunStatus('已连接 SoundBox。写一句需求，点「生成」。', 'ok');
    } else {
      sboxRunStatus('未连接：' + ((r && r.error) || 'SoundBox 没有运行'), 'err');
    }
  } catch (err) {
    sboxApplyStatus({ reachable: false, error: String(err && err.message ? err.message : err) });
    sboxRunStatus('检测失败：' + String(err && err.message ? err.message : err), 'err');
  } finally {
    sboxState.probing = false;
  }
}

async function sboxLoadModels(preferId) {
  try {
    const r = await sb.invoke('soundbox:models');
    sboxState.models = (r && r.models) || [];
    if (r && !r.ok) {
      sboxRunStatus('模型清单读取失败：' + (r.error || '未知错误'), 'err');
    }
    sboxFillModels(preferId);
    if (!sboxState.models.some(sboxModelUsable)) {
      sboxHint('已连接 SoundBox，但还没有可用模型。选一个模型，点「下载模型」即可在后台下载（也可以去 SoundBox 里下载）。');
      sboxRunStatus('已连接 SoundBox，但还没有可用的模型。选一个模型点「下载模型」。', '');
    } else if (preferId && sboxModelUsable(sboxModelOf(preferId))) {
      sboxHint('SoundBox 已连接。模型已经下载好，可以直接生成。');
    }
  } catch (err) {
    sboxState.models = [];
    sboxFillModels();
    sboxRunStatus('模型清单读取失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

function sboxEnsureProbed() {
  return sboxProbe(false);
}

async function sboxLaunch() {
  const btn = $('sboxLaunch');
  if (btn) btn.disabled = true;
  sboxBadge('busy', '启动中…');
  sboxRunStatus('正在启动 SoundBox，最多等 25 秒…');
  try {
    const r = await sb.invoke('soundbox:launch');
    if (r && r.ok) {
      sboxState.probed = false;
      await sboxProbe(true);
    } else {
      sboxBadge('off', '未连接');
      sboxRunStatus((r && r.error) || '启动失败', 'err');
    }
  } catch (err) {
    sboxBadge('off', '未连接');
    sboxRunStatus('启动失败：' + String(err && err.message ? err.message : err), 'err');
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function sboxOpenDownload() {
  try { await sb.invoke('soundbox:open-download'); } catch { /* 浏览器没打开就算了 */ }
}

async function sboxLocate() {
  try {
    const r = await sb.invoke('soundbox:locate');
    if (!r || r.cancelled) return;
    if (!r.ok) {
      sboxRunStatus((r && r.error) || '没有选到 SoundBox 主程序', 'err');
      return;
    }
    sboxState.installPath = r.path;
    const locate = $('sboxLocate');
    const launch = $('sboxLaunch');
    if (locate) locate.classList.add('hidden');
    if (launch) launch.classList.remove('hidden');
    toast('已记住 SoundBox 的位置');
    await sboxLaunch();
  } catch (err) {
    sboxRunStatus('定位 SoundBox 失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

async function sboxGenerate() {
  if (sboxState.busy) return null;
  const promptEl = $('sboxPrompt');
  const prompt = (promptEl && promptEl.value.trim()) || '';
  const sel = $('sboxModel');
  const model = (sel && sel.value) || '';
  if (!prompt) {
    sboxRunStatus('先写一句你要的声音', 'err');
    toast('先写一句你要的声音');
    return null;
  }
  if (!model || !sboxModelUsable(sboxModelOf(model))) {
    sboxRunStatus('这个模型还没下载：先点「下载模型」，装好再生成', 'err');
    toast('模型还没安装');
    return null;
  }
  if (!sboxState.reachable) {
    sboxRunStatus('SoundBox 没有运行：先点「启动 SoundBox」', 'err');
    toast('SoundBox 没有运行');
    return null;
  }
  const secEl = $('sboxSeconds');
  const seconds = Math.max(1, Math.min(600, Number(secEl && secEl.value) || 8));
  const seedEl = $('sboxSeed');
  const seedRaw = seedEl ? String(seedEl.value || '').trim() : '';
  sboxState.jobId = '';
  sboxSetBusy(true);
  sboxProgress(0);
  sboxBadge('busy', '生成中…');
  sboxRunStatus(`已提交给 SoundBox（${seconds} 秒）…`, 'busy');
  const btn = $('sboxGenerate');
  if (btn) btn.disabled = true;
  try {
    const r = await sb.invoke('soundbox:generate', {
      model,
      prompt,
      duration_s: seconds,
      seed: seedRaw === '' ? null : seedRaw
    });
    if (!r || !r.ok) {
      const e = new Error((r && r.error) || '生成失败');
      e.code = (r && r.code) || '';
      throw e;
    }
    // 3.2.1 SoundBox 本地生成秒播：音频已落地即立刻注册并起播，SQLite 落盘与历史列表全部异步后置
    const want = String(r.path);
    const name = want.split(/[\\/]/).pop();
    const batchCat = ensureSoundboxCategory();
    const quickFile = { path: want, name, size: Number(r.bytes) || 0, mtimeMs: Date.now() };
    const addRes = addFiles([quickFile], {
      analyzeFirst: true,
      silent: true,
      categoryId: batchCat ? batchCat.id : null
    });
    const firstItem = state.byPath.get(want)
      || state.items.find((x) => x.path === want || x.name === name)
      || (addRes && Array.isArray(addRes.fresh) ? addRes.fresh[0] : null);
    const added = [];
    if (firstItem) {
      if (batchCat && firstItem.categoryId !== batchCat.id) {
        firstItem.categoryId = batchCat.id;
        pendingDirtyPaths.add(firstItem.path);
      }
      added.push(firstItem);
      void selectItem(firstItem, { play: true });
    }
    sboxState.last = { model, prompt, seconds, seed: r.seed || null };
    scheduleSave();
    renderSidebar();
    renderGenResults(added);
    if (addRes && addRes.writePromise) {
      void addRes.writePromise.then(() => { if (state.megaMode) void refreshMegaStats(); });
    } else if (state.megaMode) {
      void refreshMegaStats();
    }
    void loadGenLog();
    void genFilesLoad('cloud');
    sboxProgress(1);
    sboxRunStatus('已入库：' + name + '（' + Math.round((r.ms || 0) / 1000) + 's，'
      + Math.round((r.bytes || 0) / 1024) + ' KB）' + (r.seed ? ' · 种子 ' + r.seed : '')
      + '；正在试听，可以直接修剪 / 加效果 / 拖出。', 'ok');
    toast('SoundBox 生成并入库：' + name);
    return name;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    const code = (err && err.code) || '';
    if (code === 'cancelled') {
      sboxRunStatus('已取消生成（没有入库）', '');
      toast('已取消生成');
      return null;
    }
    sboxRunStatus('生成失败：' + msg, 'err');
    if (code === 'offline' || code === 'timeout') {
      sboxBadge('off', '未连接');
      sboxState.reachable = false;
      sboxApplyStatus({ reachable: false, installPath: sboxState.installPath, installUrl: sboxState.installUrl });
    }
    toast(msg);
    return null;
  } finally {
    sboxSetBusy(false);
    const hv = (sboxState.health && sboxState.health.version) ? ' v' + sboxState.health.version : '';
    sboxBadge(sboxState.reachable ? 'on' : 'off', sboxState.reachable ? ('已连接' + hv) : '未连接');
    const gen = $('sboxGenerate');
    if (gen) gen.disabled = !sboxState.reachable || !sboxModelUsable(sboxModelOf($('sboxModel') && $('sboxModel').value));
  }
}

async function sboxCancel() {
  if (!sboxState.busy) return;
  sboxRunStatus('正在取消…', 'busy');
  try {
    const r = await sb.invoke('soundbox:cancel', { jobId: sboxState.jobId || '' });
    if (!r || !r.ok) sboxRunStatus('取消失败：' + ((r && r.error) || '未知错误'), 'err');
  } catch (err) {
    sboxRunStatus('取消失败：' + String(err && err.message ? err.message : err), 'err');
  }
}

function setupSoundbox() {
  const gen = $('sboxGenerate');
  if (gen) gen.addEventListener('click', () => { void sboxGenerate(); });
  const cancel = $('sboxCancel');
  if (cancel) cancel.addEventListener('click', () => { void sboxCancel(); });
  const refresh = $('sboxRefresh');
  if (refresh) refresh.addEventListener('click', () => { void sboxProbe(true); });
  const launch = $('sboxLaunch');
  if (launch) launch.addEventListener('click', () => { void sboxLaunch(); });
  const locate = $('sboxLocate');
  if (locate) locate.addEventListener('click', () => { void sboxLocate(); });
  const get = $('sboxGet');
  if (get) get.addEventListener('click', () => { void sboxOpenDownload(); });
  const model = $('sboxModel');
  if (model) model.addEventListener('change', sboxModelChanged);
  const download = $('sboxModelDownload');
  if (download) download.addEventListener('click', () => { void sboxModelAction(); });
  // SoundBox 里装完模型后，回到窗口/隔一会儿自动刷新，不用手动找按钮
  const autoProbe = () => {
    const panel = $('aiPanel');
    if (!panel || panel.classList.contains('hidden') || genBoard !== 'local') return;
    if (sboxState.busy || sboxState.probing) return;
    void sboxProbe(true);
  };
  window.addEventListener('focus', autoProbe);
  setInterval(autoProbe, 45000);
  for (const b of document.querySelectorAll('#genBoardSwitch [data-gen-board]')) {
    b.addEventListener('click', () => setGenBoard(b.dataset.genBoard));
  }
  setGenBoard(genBoard, false);
  // 面板打开/切到生成页时再探活，不在启动时打网络
  sb.on('soundbox:progress', (p) => {
    if (!p || typeof p !== 'object') return;
    if (p.jobId) sboxState.jobId = String(p.jobId);
    if (!sboxState.busy) return;
    const phase = SBOX_PHASE[p.phase] || p.phase || p.status || '生成中';
    const pct = Number(p.progress) || 0;
    if (p.type === 'started') {
      sboxRunStatus('SoundBox 已接收任务，' + phase + '…', 'busy');
      return;
    }
    sboxProgress(pct);
    const queue = p.queue_position ? '（前面还有 ' + p.queue_position + ' 个）' : '';
    sboxRunStatus(phase + ' ' + Math.round(pct * 100) + '%' + (p.message ? ' · ' + p.message : '') + queue, 'busy');
  });
}



/** 生成结果列表：每一条都可以点一下试听，也可以直接拖进 DAW。 */
function renderGenLog(rows) {
  const box = $('genLogBox');
  const list = $('genLogRows');
  if (!box || !list) return;
  list.textContent = '';
  const items = Array.isArray(rows) ? rows : [];
  if (!items.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  for (const r of items.slice(0, 30)) {
    const row = document.createElement('div');
    row.className = 'gen-log-row';
    row.title = `${r.prompt || ''}\n${r.provider || ''} ${r.model || ''}\n点一下把这句需求填回输入框`;
    const when = document.createElement('span');
    when.className = 'gen-log-time';
    when.textContent = fmtDate(r.at);
    const txt = document.createElement('span');
    txt.className = 'gen-log-text';
    const sec = r.seconds ? `${r.seconds}s · ` : '';
    txt.textContent = `${sec}${r.prompt || '(无描述)'}`;
    row.appendChild(when);
    row.appendChild(txt);
    row.addEventListener('click', () => {
      const p = $('genPrompt');
      if (p && r.prompt) p.value = r.prompt;
      const s = $('genSeconds');
      if (s && r.seconds) s.value = String(r.seconds);
      genKindHint();
    });
    list.appendChild(row);
  }
}

async function loadGenLog() {
  try {
    const r = await sb.invoke('records:gen');
    if (!r || !r.ok) return;
    renderGenLog(r.rows);
  } catch { /* 台账读不到不影响生成 */ }
}

function renderGenResults(items) {
  const box = $('genResults');
  if (!box) return;
  box.textContent = '';
  const list = (items || []).filter(Boolean);
  if (!list.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  for (const it of list) {
    const row = document.createElement('div');
    row.className = 'gen-row';
    row.dataset.path = it.path;
    row.draggable = true;
    row.title = it.path + '\n点一下试听；直接拖到 DAW 就是这条';

    const name = document.createElement('div');
    name.className = 'gen-row-name';
    name.textContent = it.name;

    const meta = document.createElement('div');
    meta.className = 'gen-row-meta';
    const m = it.meta || {};
    const bits = [];
    if (m.duration) bits.push(fmtTC(m.duration));
    if (m.sampleRate) bits.push(Math.round(m.sampleRate / 1000) + 'k');
    if (m.channels) bits.push(m.channels + ' ch');
    meta.textContent = bits.join(' \u00b7 ');

    row.appendChild(name);
    row.appendChild(meta);
    row.addEventListener('click', () => { selectItem(it, { play: true }); });
    row.addEventListener('dragstart', (ev) => {
      // 2.9.0 AI 生成结果列表统一走 startDragOut，完整保留裁剪 / 淡入淡出 / 变调 / FX 烘焙与拖出保护
      selectItem(it, { play: false }).catch(() => {});
      startDragOut(it, ev);
    });
    box.appendChild(row);
  }
}

/* ---------------------------------------------------------------------------
 * 已生成的文件（1.9.6）：把磁盘上的生成结果列出来，勾选后删掉。
 *
 * 数据来源：先看台账（records:gen 的 file 字段，带生成时间 / 时长 / 字节），
 * 台账里没有的（清过台账、别处写进来的）再扫 generated\ 补上，时间用文件 mtime。
 * 删的时候走 gen:delete：主进程核对目录前缀，把文件挪进 trash\，不是 unlink。
 * 删完必须把库里的条目一起撤掉，否则列表里还挂着一行指向不存在文件的素材。
 * ------------------------------------------------------------------------- */
const GEN_FILES_UI = {
  cloud: {
    box: 'genFilesBox',
    toggle: 'btnGenFilesToggle',
    count: 'genFilesCount',
    body: 'genFilesBody',
    all: 'btnGenFilesAll',
    invert: 'btnGenFilesInvert',
    sel: 'genFilesSel',
    del: 'btnGenFilesDel',
    delAll: 'btnGenFilesDelAll',
    rows: 'genFilesRows',
    status: 'genFilesStatus'
  }
};

const genFilesState = {
  cloud: { open: false, rows: [], busy: false, busyKind: '', loaded: false }
};

/** 这个绝对路径属于哪个生成目录：generated\ = cloud，generated-lab\ = lab。 */
function genKindOfPath(p) {
  const s = String(p || '');
  if (/[\\/]generated-lab[\\/]/i.test(s)) return 'lab';
  if (/[\\/]generated[\\/]/i.test(s)) return 'cloud';
  return '';
}

function genFilesStatusMsg(key, text, kind) {
  const ui = GEN_FILES_UI[key];
  if (!ui) return;
  const el = $(ui.status);
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-status mono' + (kind ? ' ' + kind : '') + (text ? '' : ' hidden');
}

/** 按台账 + 目录扫描重新读一遍列表（每次展开都读，磁盘上可能刚多出几条）。 */
async function genFilesLoad(key) {
  const st = genFilesState[key];
  const ui = GEN_FILES_UI[key];
  if (!st || !ui) return;
  const rows = [];
  const index = new Map(); // 小写路径 → 行，台账和扫描结果按同一个文件合并
  const add = (file, meta) => {
    const p = String(file || '');
    if (!p || genKindOfPath(p) !== key) return;
    const k = p.toLowerCase();
    let row = index.get(k);
    if (!row) {
      row = { path: p, name: p.split(/[\\/]/).pop(), at: 0, size: 0, seconds: 0, sel: false };
      index.set(k, row);
      rows.push(row);
    }
    const m = meta || {};
    if (!row.size) row.size = Number(m.bytes || m.size) || 0;
    if (!row.at) row.at = Number(m.at || m.mtimeMs) || 0;
    if (!row.seconds) row.seconds = Number(m.seconds) || 0;
  };

  // 1) 台账优先
  try {
    const r = await sb.invoke('records:gen');
    if (r && r.ok) for (const one of r.rows || []) add(one && one.file, one);
  } catch { /* 台账读不到就只靠扫目录 */ }

  // 2) 扫目录补漏
  try {
    const disk = await sb.invoke('gen:list');
    if (disk && disk.ok) for (const f of disk.files || []) add(f.path, { mtimeMs: f.mtimeMs, size: f.size });
  } catch { /* 扫不到就只显示台账里的 */ }

  // 3) 库里的条目补时长 / 时间（文件已经入库过，文件头解析过一次就够了）
  for (const row of rows) {
    const it = state.byPath.get(row.path);
    if (!it) continue;
    if (!row.size && it.size) row.size = it.size;
    if (!row.at && it.addedAt) row.at = it.addedAt;
    if (!row.seconds && it.meta && it.meta.duration) row.seconds = it.meta.duration;
  }

  rows.sort((a, b) => (b.at || 0) - (a.at || 0));
  st.rows = rows;
  st.loaded = true;
  renderGenFiles(key);
}

/** 按钮 / 计数 / 「已选 N 条」的状态都从这里统一刷新。 */
function genFilesSyncSel(key) {
  const st = genFilesState[key];
  const ui = GEN_FILES_UI[key];
  if (!st || !ui) return;
  const n = st.rows.filter((r) => r.sel).length;
  const empty = !st.rows.length;
  const sel = $(ui.sel);
  if (sel) sel.textContent = `已选 ${n} 条`;
  const bAll = $(ui.all);
  if (bAll) bAll.disabled = st.busy || empty;
  const bInv = $(ui.invert);
  if (bInv) bInv.disabled = st.busy || empty;
  const del = $(ui.del);
  if (del) {
    del.disabled = st.busy || n === 0;
    del.textContent = st.busy && st.busyKind === 'sel' ? '删除中…' : '删除选中';
  }
  const delAll = $(ui.delAll);
  if (delAll) {
    delAll.disabled = st.busy || empty;
    delAll.textContent = st.busy && st.busyKind === 'all' ? '删除中…' : '全部删除';
  }
}

function renderGenFiles(key) {
  const st = genFilesState[key];
  const ui = GEN_FILES_UI[key];
  if (!st || !ui) return;
  const box = $(ui.box);
  if (!box) return;
  const cnt = $(ui.count);
  if (cnt) cnt.textContent = String(st.rows.length);
  const list = $(ui.rows);
  if (list) {
    list.textContent = '';
    if (!st.rows.length) {
      const empty = document.createElement('p');
      empty.className = 'gen-files-empty muted';
      empty.textContent = '还没有生成过文件';
      list.appendChild(empty);
    }
    for (const row of st.rows) {
      const line = document.createElement('div');
      line.className = 'gen-file-row' + (row.sel ? ' sel' : '');
      line.dataset.path = row.path;
      line.title = row.path;

      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.className = 'gen-file-cb';
      cb.checked = !!row.sel;
      // 勾选不能冒泡到整行：行上是试听，勾选是「选中待删」，两件事
      cb.addEventListener('click', (ev) => ev.stopPropagation());
      cb.addEventListener('change', () => {
        row.sel = cb.checked;
        line.classList.toggle('sel', row.sel);
        genFilesSyncSel(key);
      });

      const name = document.createElement('span');
      name.className = 'gen-file-name';
      name.textContent = row.name;

      const when = document.createElement('span');
      when.className = 'gen-file-time';
      when.textContent = row.at ? fmtDate(row.at) : '—';

      const size = document.createElement('span');
      size.className = 'gen-file-size';
      size.textContent = fmtSize(row.size);

      const dur = document.createElement('span');
      dur.className = 'gen-file-dur';
      dur.textContent = row.seconds ? fmtTC(row.seconds) : '—';

      // 点行 = 试听这一条（勾选框已经把自己那次点击拦住了）
      line.addEventListener('click', async () => {
        let it = state.byPath.get(row.path);
        if (!it && state.megaMode) {
          await hydratePathsFromDb([row.path]);
          it = state.byPath.get(row.path);
        }
        if (it) selectItem(it, { play: true });
        else toast('这条不在库里，文件还在磁盘上');
      });

      line.append(cb, name, when, size, dur);
      list.appendChild(line);
    }
  }
  genFilesSyncSel(key);
}

/**
 * 磁盘上已经挪走了，库里不能再挂着：items / byPath / selection / 深度缓存一起收拾。
 * 返回从库里撤掉的条目数。
 */
function genFilesForgetInLibrary(paths) {
  const want = new Set((paths || []).map((p) => String(p || '').toLowerCase()).filter(Boolean));
  if (!want.size) return 0;
  const hit = (p) => !!p && want.has(String(p).toLowerCase());

  // 正在放的就是它：先停，不然播放器握着已经挪走的文件
  if (hit(state.currentPath)) {
    try { player.stop(); } catch { /* ignore */ }
    state.currentPath = null;
    state.playing = false;
    try { setFxForItem(null); } catch { /* ignore */ }
    updateWavePanel();
    updateTransport();
  }

  const remove = state.items.filter((it) => hit(it.path) || hit(it.playPath));
  let n = remove.length;
  if (n) detachItems(remove); // items / byPath / selection 一起撤
  if (state.megaMode) {
    for (const p of paths) {
      const sp = String(p || '');
      if (!sp) continue;
      if (state.byPath.delete(sp)) n++;
      pendingDeletedPaths.add(sp);
      pendingDirtyPaths.delete(sp);
    }
  }
  for (const p of paths) state.selection.delete(String(p));
  if (state.focusPath && hit(state.focusPath)) state.focusPath = null;
  // 响度 / 频谱这些是异步算完塞进 deepCache 的，按 it.path 串键
  for (const k of Array.from(deepCache.keys())) if (hit(k)) deepCache.delete(k);

  computeView();
  renderList();
  renderSidebar();
  saveLibraryNow();
  return n;
}

async function genFilesRunDelete(key, payload, wantPaths) {
  const st = genFilesState[key];
  if (!st) return;
  st.busy = true;
  st.busyKind = payload && payload.all ? 'all' : 'sel';
  genFilesSyncSel(key);
  genFilesStatusMsg(key, '删除中…', 'busy');
  try {
    const r = await sb.invoke('gen:delete', payload);
    if (!r || !r.ok) throw new Error((r && r.error) || '删除失败');
    const moved = (Array.isArray(r.moved) ? r.moved : [])
      .map((m) => String(m && m.from ? m.from : m || ''))
      .filter(Boolean);
    const failed = (Array.isArray(r.failed) ? r.failed : []).filter(Boolean);
    const gone = new Set(moved.map((p) => p.toLowerCase()));
    st.rows = st.rows.filter((row) => !gone.has(row.path.toLowerCase()));
    const dropped = genFilesForgetInLibrary(moved);
    renderGenFiles(key);
    // 台账里这些行已经被主进程清掉了，这边跟着重画「最近生成」
    void loadGenLog();
    if (failed.length) {
      const why = failed[0] && failed[0].error ? String(failed[0].error) : '未知原因';
      genFilesStatusMsg(key, `已删除 ${moved.length} 条，${failed.length} 条没删成（${why}）`, 'err');
    } else {
      genFilesStatusMsg(key, `已删除 ${moved.length} 条（文件移到回收目录）`, 'ok');
      toast(`已删除 ${moved.length} 条（文件移到回收目录）`);
    }
    if (dropped && dropped !== moved.length) {
      genFilesStatusMsg(key, `已删除 ${moved.length} 条（文件移到回收目录；库里撤掉 ${dropped} 条）`, 'ok');
    }
    return moved.length;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    genFilesStatusMsg(key, '删除失败：' + msg, 'err');
    toast(msg);
    return 0;
  } finally {
    st.busy = false;
    st.busyKind = '';
    renderGenFiles(key);
  }
}

/** 「删除选中」直接删；「全部删除」先弹一次二次确认（写明不可撤销）。 */
async function genFilesDelete(key, mode) {
  const st = genFilesState[key];
  if (!st || st.busy) return;
  const picked = mode === 'all' ? st.rows.slice() : st.rows.filter((r) => r.sel);
  if (!picked.length) {
    toast(mode === 'all' ? '还没有生成过文件' : '先勾选要删的文件');
    return;
  }
  const names = picked.map((r) => r.name);
  if (mode === 'all') {
    showBatchDialog({
      title: '全部删除已生成的文件',
      hint: `将删除磁盘文件，不可撤销（先挪进 userData\\trash，需要时能手动捞回来）。共 ${names.length} 条：`,
      lines: names.slice(0, 40),
      okText: '全部删除',
      onOk: () => genFilesRunDelete(key, { paths: [], all: key }, picked.map((r) => r.path))
    });
    return;
  }
  await genFilesRunDelete(key, { paths: picked.map((r) => r.path) }, picked.map((r) => r.path));
}

/** 折叠区块 / 全选 / 反选 / 两个删除按钮，一次绑好（每个列表各绑一次）。 */
function bindGenFiles(key) {
  const ui = GEN_FILES_UI[key];
  const st = genFilesState[key];
  if (!ui || !st) return;
  const toggle = $(ui.toggle);
  const body = $(ui.body);
  const box = $(ui.box);
  if (toggle) {
    toggle.addEventListener('click', () => {
      st.open = !st.open;
      if (body) body.classList.toggle('hidden', !st.open);
      if (box) box.classList.toggle('open', st.open);
      toggle.setAttribute('aria-expanded', st.open ? 'true' : 'false');
      if (st.open) void genFilesLoad(key);
    });
  }
  const bAll = $(ui.all);
  if (bAll) bAll.addEventListener('click', () => {
    for (const row of st.rows) row.sel = true;
    renderGenFiles(key);
  });
  const bInv = $(ui.invert);
  if (bInv) bInv.addEventListener('click', () => {
    for (const row of st.rows) row.sel = !row.sel;
    renderGenFiles(key);
  });
  const del = $(ui.del);
  if (del) del.addEventListener('click', () => { void genFilesDelete(key, 'sel'); });
  const delAll = $(ui.delAll);
  if (delAll) delAll.addEventListener('click', () => { void genFilesDelete(key, 'all'); });
  renderGenFiles(key);
}

/** 从条目名 + 描述里拼一条英文提示词（去掉库编号、下划线、扩展名）。 */
function genPromptFromItem(it) {
  let base = String(it.name || '').replace(/\.[a-z0-9]+$/i, '');
  base = base.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  base = base.replace(/^[A-Za-z]{1,4}\d{0,4}\s+/, '').replace(/^[A-Za-z]{1,4}\s+/, '');
  base = base.split(' ').filter((w) => !/^(loopcgzyw|tchq|com|wav)$/i.test(w)).join(' ');
  const desc = String(it.desc || '').trim();
  return (base + (desc ? ', ' + desc : '')).trim();
}

/** 这一轮检索里「库里没有」的结果（最多 4 条，按相关度）。 */
function aiMissingCandidates(limit = 4) {
  const rows = state.ai.results || [];
  const out = [];
  for (const r of rows) {
    const it = r && r.item;
    if (!it) continue;
    if (!it.missing) continue;
    if (out.some((x) => x.path === it.path)) continue;
    out.push(it);
    if (out.length >= limit) break;
  }
  return out;
}

async function genFromSearchResults() {
  const picks = aiMissingCandidates(4);
  if (!picks.length) {
    aiStatus('这一轮结果里没有「库里缺失」的条目，没什么要补的', 'warn');
    toast('这轮结果库里都有');
    return;
  }
  const seconds = 8;
  const cost = Math.round(picks.length * seconds * GEN_CREDITS_PER_SEC);
  showBatchDialog({
    title: '把检索结果里缺的生成出来',
    hint: '用云端音效模型逐条生成，生成完自动入库并归到「AI 音效库 → 本次批次」里。'
      + '约 ' + cost + ' credits（' + picks.length + ' 条 × ' + seconds + ' 秒）。',
    lines: picks.map((it, i) => (i + 1) + '. ' + it.name + (it.desc ? ' — ' + it.desc.slice(0, 40) : '')),
    okText: '生成这 ' + picks.length + ' 条',
    onOk: async () => {
      const batchCat = createAiBatchCategory('检索补录');
      const done = [];
      for (let i = 0; i < picks.length; i += 1) {
        const it = picks[i];
        aiStatus('生成第 ' + (i + 1) + '/' + picks.length + ' 条…（' + seconds + ' 秒）', 'busy');
        let prompt = genPromptFromItem(it);
        if (HAS_NON_ASCII.test(prompt)) {
          const trRes = await genTranslateToEnglish(prompt);
          if (!trRes || !trRes.ok || HAS_NON_ASCII.test(trRes.text)) {
            aiStatus('第 ' + (i + 1) + ' 条翻译成英文失败，已跳过以防白扣额度', 'err');
            continue;
          }
          prompt = trRes.text;
        }
        const r = await sb.invoke('gen:generate', { prompt, seconds });
        if (!r || !r.ok) {
          aiStatus('第 ' + (i + 1) + ' 条失败：' + ((r && r.error) || '未知错误'), 'err');
          continue;
        }
        const files = await sb.invoke('library:scan', [r.path]);
        const addRes = addFiles(files || [], {
          analyzeFirst: true,
          silent: true,
          categoryId: batchCat ? batchCat.id : null
        });
        if (addRes && addRes.writePromise) await addRes.writePromise;
        for (const one of files || []) {
          const got = state.byPath.get(String(one.path)) || state.items.find((x) => x.path === one.path);
          if (got && batchCat && got.categoryId !== batchCat.id) {
            got.categoryId = batchCat.id;
            pendingDirtyPaths.add(got.path);
          }
        }
        done.push(String(r.path).split(/[\\/]/).pop());
      }
      scheduleSave();
      renderSidebar();
      refreshGenBalance();
      aiStatus(done.length
        ? '已生成并入库 ' + done.length + ' 条，归到「AI 音效库 → ' + batchCat.name + '」'
        : '一条都没生成成功，看看上面的错误', done.length ? 'ok' : 'err');
      toast(done.length ? 'AI 音效库新增 ' + done.length + ' 条' : '生成失败');
    }
  });
}

async function synthSaveAndImport() {
  if (synth.busy) return null;
  const idx = synth.active >= 0 ? synth.active : 0;
  if (!synth.candidates[idx]) { toast('先生成一条底噪'); return null; }
  synth.busy = true;
  const btn = $('synthSave');
  if (btn) btn.disabled = true;
  try {
    return await synthSaveCandidate(idx);
  } finally {
    synth.busy = false;
    if (btn) btn.disabled = !synth.result;
  }
}

// ===========================================================================
// 设置里的 Agent 配置 / 本机插件清单
// ===========================================================================
function setAgentStatus(text) {
  const el = $('agentStatus');
  if (el) el.textContent = text || '';
}

// 接口地址 / 模型 / 密钥都是「填一次就记住」：输入完自动存进 data\agent.json，
// 下次打开设置已经填好了。密钥只回尾号，输入框永远是空的（留空 = 不改）。
let agentSaveTimer = 0;

const CLI_LABELS = {
  codebuddy: 'CodeBuddy CLI',
  claude: 'Claude Code CLI',
  codex: 'Codex CLI',
  gemini: 'Gemini CLI'
};

const CLI_MODEL_PRESETS = {
  codebuddy: ['hy4flash-free', 'hy4std', 'deepseek-v4.1-flash', 'glm-5.3-flash', 'glm-5.4', 'kimi-k3-1', 'minimax-m4', 'deepseek-v4-pro'],
  claude: ['sonnet', 'haiku', 'opus'],
  codex: ['gpt-5.3-codex', 'gpt-5-codex', 'o4-mini'],
  gemini: ['gemini-2.5-flash', 'gemini-2.5-pro']
};

function agentKeyHint(cfg) {
  const el = $('agentKey');
  if (!el) return;
  el.disabled = false;
  const prov = agentProviderOf(cfg);
  if (prov === 'ollama') {
    el.placeholder = '本地 Ollama 无需密钥（留空即可）';
    return;
  }
  el.placeholder = cfg && cfg.hasKey
    ? '已记住（尾号 ' + (cfg.keyTail || '****') + '），留空 = 不修改'
    : '粘贴密钥（留空 = 不修改）';
}

/* 云端 API 服务商预设（仅 API 板块使用，与本机 CLI 板块完全分离） */
const AGENT_PROVIDERS = {
  deepseek: {
    label: 'DeepSeek',
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-flash', 'deepseek-chat']
  },
  openai: {
    label: 'OpenAI',
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4o-mini', 'gpt-4.1-mini', 'gpt-4o']
  },
  ollama: {
    label: 'Ollama（本地）',
    baseUrl: 'http://127.0.0.1:11434/v1',
    keyless: true,
    models: ['qwen2.5:7b', 'llama3.1:8b']
  },
  custom: { label: '自定义', baseUrl: '', models: [] }
};

/** 从接口地址（地址为空时再看模型名）判断是哪一家。 */
function agentProviderOf(cfg) {
  const url = String((cfg && cfg.baseUrl) || '').toLowerCase();
  if (/^codebuddy:\/\//.test(url)) return 'codebuddy';
  if (/^cli:\/\/claude$/.test(url)) return 'claude';
  if (/^cli:\/\/codex$/.test(url)) return 'codex';
  if (/^cli:\/\/gemini$/.test(url)) return 'gemini';
  if (/deepseek\.com/.test(url)) return 'deepseek';
  if (/openai\.com/.test(url)) return 'openai';
  if (/(127\.0\.0\.1|localhost):11434/.test(url)) return 'ollama';
  if (url) return 'custom';
  const model = String((cfg && cfg.model) || '').toLowerCase();
  if (/^deepseek/.test(model)) return 'deepseek';
  if (/^(gpt-|o1|o3|o4)/.test(model)) return 'openai';
  if (/^(qwen|llama|mistral|gemma)/.test(model)) return 'ollama';
  return 'custom';
}

function isKeylessAgent(cfg) {
  const p = agentProviderOf(cfg);
  return p === 'codebuddy' || p === 'claude' || p === 'codex' || p === 'gemini' || p === 'ollama';
}

function recomputeAgentOk() {
  if (state.agentCli && state.agentCli.mode === 'cli') {
    state.ai.agentOk = !!(state.agentCli.cliId && state.agentCli.cliModel);
  } else {
    state.ai.agentOk = !!state.apiAgentOk;
  }
}

function renderAgentModeUi() {
  const mode = state.agentCli && state.agentCli.mode === 'cli' ? 'cli' : 'api';
  const sw = $('agentModeSwitch');
  if (sw) {
    sw.querySelectorAll('[data-agent-mode]').forEach((b) => {
      const on = b.dataset.agentMode === mode;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }
  const boardApi = $('agentBoardApi');
  const boardCli = $('agentBoardCli');
  if (boardApi) boardApi.classList.toggle('hidden', mode !== 'api');
  if (boardCli) boardCli.classList.toggle('hidden', mode !== 'cli');

  const keepNote = $('agentCliKeepNote');
  if (keepNote) {
    keepNote.textContent = state.apiAgentOk
      ? tr('已保留您的云端 API 配置（当前暂未启用，切回随时恢复）。')
      : tr('云端 API 配置会完整保留，当前仅暂停使用，随时可切回。');
  }

  recomputeAgentOk();
  if (mode === 'cli') {
    const cliId = state.agentCli.cliId || 'codebuddy';
    const m = state.agentCli.cliModel || '';
    setAgentStatus(`本机 CLI · ${CLI_LABELS[cliId] || cliId}${m ? ' · ' + m : ''}`);
  } else {
    setAgentStatus(state.apiStatusText || '未配置');
  }
  renderCliBoardUi();
  renderAiModelBar();
}

function renderCliBoardUi() {
  const cli = state.agentCli || { cliId: 'codebuddy', cliModel: 'hy4flash-free', modelsByCli: {} };
  const cliId = cli.cliId || 'codebuddy';
  const agentSel = $('cliAgentSelect');
  if (agentSel) agentSel.value = cliId;

  const refBtn = $('btnCodebuddyRefresh');
  if (refBtn) refBtn.classList.toggle('hidden', cliId !== 'codebuddy');

  const modelSel = $('cliModelSelect');
  const customInp = $('cliModelCustom');
  const list = cliId === 'codebuddy' && state.codebuddyModels && state.codebuddyModels.length
    ? state.codebuddyModels
    : (CLI_MODEL_PRESETS[cliId] || []).map((id) => ({ id, name: id }));
  const curModel = cli.cliModel || (list[0] ? list[0].id : '');
  if (modelSel) {
    modelSel.innerHTML = list.map((m) => {
      const lbl = m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id;
      return `<option value="${escapeHtml(m.id)}">${escapeHtml(lbl)}</option>`;
    }).join('');
    if (curModel && list.some((m) => m.id === curModel)) {
      modelSel.value = curModel;
      if (customInp && document.activeElement !== customInp) customInp.value = '';
    } else if (curModel) {
      const o = document.createElement('option');
      o.value = curModel;
      o.textContent = curModel;
      modelSel.appendChild(o);
      modelSel.value = curModel;
      if (customInp && document.activeElement !== customInp) customInp.value = curModel;
    }
  }

  const pill = $('codebuddyStatusPill');
  if (pill) {
    const found = (state.localAgents || []).find((a) => a.id === cliId);
    if (cliId === 'codebuddy' && state.codebuddyModels.length) {
      pill.textContent = tr(`已连接 · ${state.codebuddyModels.length} 模型`);
    } else if (found) {
      pill.textContent = found.installed ? tr('已安装') : tr('未安装');
    }
  }
  renderLocalAgentsStrip();
  syncBoundedSelect('cliAgentSelect');
  syncBoundedSelect('cliModelSelect');
}

async function saveAgentCliPatch(patch = {}, silent = true) {
  try {
    const r = await sb.invoke('agent:cli-save', patch);
    if (r && r.ok) {
      state.agentCli = {
        mode: r.mode === 'cli' ? 'cli' : 'api',
        cliId: r.cliId || 'codebuddy',
        cliModel: r.cliModel || '',
        cliUrl: r.cliUrl || 'codebuddy://127.0.0.1:18765',
        modelsByCli: r.modelsByCli || {}
      };
      renderAgentModeUi();
      if (state.agentCli.mode === 'cli' && state.agentCli.cliId === 'codebuddy' && !state.codebuddyModels.length) {
        refreshCodebuddyModels({ forceRefresh: false, silent: true }).catch(() => {});
      }
      if (!silent) toast(state.agentCli.mode === 'cli' ? `已启用本机 CLI（${CLI_LABELS[state.agentCli.cliId] || state.agentCli.cliId}）` : '已切回云端 API 接口');
      return r;
    }
  } catch { /* ignore */ }
  return null;
}

async function loadAgentCliConfig() {
  try {
    const r = await sb.invoke('agent:cli-load');
    if (r && r.ok) {
      state.agentCli = {
        mode: r.mode === 'cli' ? 'cli' : 'api',
        cliId: r.cliId || 'codebuddy',
        cliModel: r.cliModel || 'hy4flash-free',
        cliUrl: r.cliUrl || 'codebuddy://127.0.0.1:18765',
        modelsByCli: r.modelsByCli || {}
      };
      renderAgentModeUi();
      if (state.agentCli.mode === 'cli' && state.agentCli.cliId === 'codebuddy' && !state.codebuddyModels.length) {
        refreshCodebuddyModels({ forceRefresh: false, silent: true }).catch(() => {});
      }
    }
  } catch { /* ignore */ }
}

function renderLocalAgentsStrip() {
  const box = $('localAgentsChips');
  if (!box) return;
  const list = (Array.isArray(state.localAgents) ? state.localAgents : []).filter((a) => a.id !== 'ollama');
  if (!list.length) {
    box.innerHTML = `<span class="setting-desc small">${escapeHtml(tr('点击「扫描本机」自动检测已安装的 Agent CLI'))}</span>`;
    return;
  }
  const activeCliId = (state.agentCli && state.agentCli.cliId) || 'codebuddy';
  box.textContent = '';
  for (const ag of list) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'local-agent-chip'
      + (ag.installed ? ' installed' : ' missing')
      + (ag.id === activeCliId ? ' active' : '');
    btn.title = ag.installed
      ? `${ag.name} · ${ag.cliPath || ag.baseUrl}（点击选中）`
      : `${ag.name}（未检测到安装 · ${ag.installCmd}）`;
    const dot = document.createElement('i');
    dot.className = 'local-agent-dot';
    const nameEl = document.createElement('span');
    nameEl.textContent = tr(ag.name);
    const tagEl = document.createElement('span');
    tagEl.className = 'local-agent-tag';
    tagEl.textContent = ag.installed ? tr('已安装') : tr('未安装');
    btn.append(dot, nameEl, tagEl);
    btn.addEventListener('click', async () => {
      if (!ag.installed) {
        setAgentStatus(`未检测到本机安装 ${ag.name}（安装命令：${ag.installCmd}），可直接使用已装 CLI 或切回云端 API。`);
        toast(`本机未安装 ${ag.name}`);
        return;
      }
      const nextModel = (state.agentCli.modelsByCli && state.agentCli.modelsByCli[ag.id])
        || (CLI_MODEL_PRESETS[ag.id] && CLI_MODEL_PRESETS[ag.id][0]) || '';
      await saveAgentCliPatch({ mode: 'cli', cliId: ag.id, cliModel: nextModel }, true);
      if (ag.id === 'codebuddy') refreshCodebuddyModels({ forceRefresh: false, silent: true }).catch(() => {});
      toast(`已选中本机 CLI：${ag.name}`);
    });
    box.appendChild(btn);
  }
}

async function scanLocalAgentsUi({ forceRefresh = false, silent = false } = {}) {
  const btn = $('btnLocalAgentsScan');
  if (btn) btn.disabled = true;
  try {
    const r = await sb.invoke('local-agents:scan', { forceRefresh });
    if (r && r.ok && Array.isArray(r.agents)) {
      state.localAgents = r.agents;
      const oll = r.agents.find((a) => a.id === 'ollama' && a.running && Array.isArray(a.models) && a.models.length);
      if (oll) AGENT_PROVIDERS.ollama.models = oll.models.map((m) => m.id);
      renderCliBoardUi();
      renderAgentRolesUi();
      if (!silent) {
        const found = r.agents.filter((a) => a.installed && a.id !== 'ollama').map((a) => a.name);
        toast(found.length ? `已检测到本机 CLI：${found.join('、')}` : '暂未检测到本机 Agent CLI，可继续使用云端 API 或本地离线检索');
      }
    }
  } catch { /* ignore */ } finally {
    if (btn) btn.disabled = false;
  }
}

async function refreshCodebuddyModels({ forceRefresh = false, silent = false } = {}) {
  const pill = $('codebuddyStatusPill');
  const btn = $('btnCodebuddyRefresh');
  if (pill && !silent) pill.textContent = '连接中…';
  if (btn) btn.disabled = true;
  try {
    const baseUrl = (state.agentCli && state.agentCli.cliUrl) || (state.agentRoles && state.agentRoles.codebuddyUrl) || 'codebuddy://127.0.0.1:18765';
    const r = await sb.invoke('codebuddy:status', { baseUrl, forceRefresh });
    if (r && r.ok && Array.isArray(r.models)) {
      state.codebuddyModels = r.models;
      if (pill) pill.textContent = `已连接 · ${r.models.length} 模型`;
      renderCliBoardUi();
      renderAgentRolesUi();
      renderAiModelBar();
      if (!silent) toast(`CodeBuddy 已连接，读取到 ${r.models.length} 个可用模型`);
      return r;
    }
    if (pill) pill.textContent = r && r.installed ? '未就绪' : '未安装 CLI';
    if (!silent) toast(r && r.error ? r.error : '未能连接本机 CodeBuddy CLI');
    return r;
  } catch (err) {
    if (pill) pill.textContent = '连接失败';
    if (!silent) toast('CodeBuddy 探测失败：' + (err && err.message ? err.message : err));
    return null;
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function testCliAgent() {
  const pill = $('codebuddyStatusPill');
  setAgentStatus('正在测试本机 CLI 连接…');
  if (pill) pill.textContent = '测试中…';
  let r = null;
  try {
    r = await sb.invoke('agent:test', { mode: 'cli' });
  } catch (err) {
    setAgentStatus('CLI 测试失败：' + (err && err.message ? err.message : err));
    if (pill) pill.textContent = '测试失败';
    return null;
  }
  if (r && r.ok) {
    recomputeAgentOk();
    setAgentStatus(`本机 CLI 可用（${r.ms} ms · ${r.model || state.agentCli.cliModel}），返回：${r.reply}`);
    if (pill) pill.textContent = `可用 · ${r.ms} ms`;
    toast('本机 Agent CLI 连接正常');
  } else {
    setAgentStatus('本机 CLI 不可用：' + (r && r.error ? String(r.error).slice(0, 260) : '未知错误'));
    if (pill) pill.textContent = '不可用';
  }
  return r;
}

function renderAgentRolesUi() {
  const roles = state.agentRoles || {};
  const chk = $('agentRolesEnabled');
  if (chk) chk.checked = !!roles.enabled;
  const badge = $('agentRolesBadge');
  const anyAssigned = !!(roles.vision || roles.expand || roles.rank);
  if (badge) badge.classList.toggle('hidden', !(roles.enabled && anyAssigned));

  const cbList = state.codebuddyModels && state.codebuddyModels.length
    ? state.codebuddyModels
    : CLI_MODEL_PRESETS.codebuddy.map((id) => ({ id, name: id }));
  const profiles = ((state.agentProfiles && state.agentProfiles.profiles) || []).filter((p) => !isCliProfile(p));

  const buildOpts = () => {
    const parts = [`<option value="">${escapeHtml(tr('跟随默认主模型'))}</option>`];
    if (cbList.length) {
      parts.push(`<optgroup label="${escapeHtml(tr('CodeBuddy 本机内置模型（免密钥）'))}">`);
      for (const m of cbList) {
        const val = 'codebuddy:' + m.id;
        const lbl = m.name && m.name !== m.id ? `${m.id} (${m.name})` : m.id;
        parts.push(`<option value="${escapeHtml(val)}">${escapeHtml(lbl)}</option>`);
      }
      parts.push('</optgroup>');
    }
    const installedClis = (Array.isArray(state.localAgents) ? state.localAgents : [])
      .filter((a) => a.installed && a.transport === 'headless-cli');
    if (installedClis.length) {
      parts.push(`<optgroup label="${escapeHtml(tr('本机已装 Agent CLI（免密钥）'))}">`);
      for (const a of installedClis) {
        for (const m of (a.models || []).slice(0, 3)) {
          const val = `cli:${a.id}:${m.id}`;
          parts.push(`<option value="${escapeHtml(val)}">${escapeHtml(a.name)} · ${escapeHtml(m.id)}</option>`);
        }
      }
      parts.push('</optgroup>');
    }
    if (profiles.length) {
      parts.push(`<optgroup label="${escapeHtml(tr('已保存云端 API 配置'))}">`);
      for (const p of profiles) {
        const val = 'profile:' + p.id;
        const lbl = (p.name || p.model || tr('未命名')) + (p.model && !(p.name || '').includes(p.model) ? ` · ${p.model}` : '');
        parts.push(`<option value="${escapeHtml(val)}">${escapeHtml(lbl)}</option>`);
      }
      parts.push('</optgroup>');
    }
    return parts.join('');
  };

  const popChk = $('aiPopRolesEnabled');
  if (popChk) popChk.checked = !!roles.enabled;

  const optsHtml = buildOpts();
  for (const [id, key] of [
    ['agentRoleVision', 'vision'], ['agentRoleExpand', 'expand'], ['agentRoleRank', 'rank'],
    ['aiPopRoleVision', 'vision'], ['aiPopRoleExpand', 'expand'], ['aiPopRoleRank', 'rank']
  ]) {
    const sel = $(id);
    if (!sel) continue;
    const val = String(roles[key] || '');
    sel.innerHTML = optsHtml;
    if (val && ![...sel.options].some((o) => o.value === val)) {
      const o = document.createElement('option');
      o.value = val;
      o.textContent = val.replace(/^(codebuddy|profile|cli):/, '');
      sel.appendChild(o);
    }
    sel.value = val;
    sel.disabled = !roles.enabled;
    syncBoundedSelect(sel);
  }
  syncInlineRoleIcons();
  renderAiModelBar();
}

async function loadAgentRoles() {
  try {
    const r = await sb.invoke('agent:roles-load');
    if (r && r.ok) {
      state.agentRoles = {
        enabled: !!r.enabled,
        vision: String(r.vision || ''),
        expand: String(r.expand || ''),
        rank: String(r.rank || ''),
        effort: String(r.effort || 'auto'),
        codebuddyUrl: String(r.codebuddyUrl || 'codebuddy://127.0.0.1:18765')
      };
      renderAgentRolesUi();
    }
  } catch { /* ignore */ }
}

async function saveAgentRolesFromUi(silent = true, source = 'settings') {
  const fromPop = source === 'popover';
  const next = {
    enabled: !!(fromPop
      ? ($('aiPopRolesEnabled') && $('aiPopRolesEnabled').checked)
      : ($('agentRolesEnabled') && $('agentRolesEnabled').checked)),
    vision: ((fromPop ? $('aiPopRoleVision') : $('agentRoleVision'))?.value) || '',
    expand: ((fromPop ? $('aiPopRoleExpand') : $('agentRoleExpand'))?.value) || '',
    rank: ((fromPop ? $('aiPopRoleRank') : $('agentRoleRank'))?.value) || '',
    effort: (state.agentRoles && state.agentRoles.effort) || 'auto'
  };
  try {
    const r = await sb.invoke('agent:roles-save', next);
    if (r && r.ok) {
      state.agentRoles = { ...state.agentRoles, ...next };
      renderAgentRolesUi();
      if (!silent) toast('多 Agent 分工配置已保存');
    }
  } catch { /* ignore */ }
}

async function applyCodebuddyThreeModelPreset() {
  let list = state.codebuddyModels;
  if (!list || !list.length) {
    const st = await refreshCodebuddyModels({ forceRefresh: false, silent: true });
    list = (st && Array.isArray(st.models) && st.models.length) ? st.models : CLI_MODEL_PRESETS.codebuddy.map((id) => ({ id, name: id }));
  }
  const has = (id) => list.some((m) => m.id === id);
  const pickFirst = (cands, fb) => cands.find((c) => has(c)) || (list[0] ? list[0].id : fb);
  const vModel = pickFirst(['hy4std', 'glm-5.4', 'kimi-k3-1'], 'hy4std');
  const eModel = pickFirst(['hy4flash-free', 'glm-5.3-flash', 'hy4flash'], 'hy4flash-free');
  const rModel = pickFirst(['deepseek-v4.1-flash', 'deepseek-v4-pro', 'minimax-m4', 'hy4flash-free'], 'deepseek-v4.1-flash');
  state.agentRoles = {
    ...state.agentRoles,
    enabled: true,
    vision: 'codebuddy:' + vModel,
    expand: 'codebuddy:' + eModel,
    rank: 'codebuddy:' + rModel
  };
  const r = await sb.invoke('agent:roles-save', state.agentRoles).catch(() => null);
  renderAgentRolesUi();
  if (r && r.ok) {
    toast(`已套用三模型分工：识图 ${vModel} · 扩词 ${eModel} · 精排 ${rModel}`);
  }
}

/** 模型下拉的预设：跟着云端 API 服务商换；用户照样能手输。 */
function renderAgentModelPresets(providerId) {
  const list = $('agentModelPresets');
  const conf = AGENT_PROVIDERS[providerId] || AGENT_PROVIDERS.custom;
  const models = conf.models || [];
  if (list) {
    list.innerHTML = models
      .map((m) => `<option value="${escapeHtml(m)}"></option>`)
      .join('');
  }
  const model = $('agentModel');
  if (model) model.placeholder = models.length ? models.slice(0, 4).join(' / ') : '模型名，可自由输入';
  const hint = $('agentModelHint');
  if (hint) {
    hint.textContent = models.length
      ? `预设：${models.slice(0, 6).join(' / ')}（也可以手输别的）`
      : '自定义服务商没有预设，直接填模型名。';
  }
}

async function loadAgentConfig() {
  let cfg = null;
  try { cfg = await sb.invoke('agent:config-load'); } catch { return; }
  if (!cfg) return;
  const url = $('agentBaseUrl');
  if (url) url.value = cfg.baseUrl || '';
  const model = $('agentModel');
  if (model) model.value = cfg.model || '';
  const rawProv = agentProviderOf(cfg);
  const provider = AGENT_PROVIDERS[rawProv] ? rawProv : 'custom';
  const provSel = $('agentProvider');
  if (provSel) provSel.value = provider;
  renderAgentModelPresets(provider);
  const keyEl = $('agentKey');
  if (keyEl) keyEl.value = '';
  agentKeyHint(cfg);
  const keyless = provider === 'ollama';
  state.apiAgentOk = !!(cfg.baseUrl && cfg.model && (cfg.hasKey || keyless));
  if (provider === 'ollama' && cfg.baseUrl && cfg.model) {
    state.apiStatusText = `Ollama 本地 · 模型 ${cfg.model}`;
  } else if (cfg.hasKey) {
    state.apiStatusText = '已记住：' +
      (cfg.baseUrl ? '接口 ' + cfg.baseUrl : '接口未填') +
      (cfg.model ? '，模型 ' + cfg.model : '，模型未填') +
      '，密钥尾号 ' + (cfg.keyTail || '****') + '。改完自动保存，不用再点保存。' +
      (cfg.hasPlainKey ? '（这台机器没法用系统加密，密钥在 data\\agent.json 里是明文）' : '');
  } else if (cfg.baseUrl || cfg.model) {
    state.apiStatusText = '已记住接口和模型，还差密钥';
  } else {
    state.apiStatusText = '未配置';
  }
  await loadAgentCliConfig();
  loadAgentProfiles().catch(() => {});
  loadAgentRoles().catch(() => {});
  if (!state.localAgents.length) scanLocalAgentsUi({ forceRefresh: false, silent: true }).catch(() => {});
  return cfg;
}

/**
 * 切服务商：
 * - 「自定义」：地址 / 模型保持原值，只刷新提示，让用户自己改；
 * - 已经有这一家的配置：直接切过去（密钥、模型都在，原来是哪套还是哪套）；
 * - 还没有：另存一套新配置（名字用服务商名），绝不覆盖当前这套。
 *   这样 DeepSeek 主号在切到 OpenAI / Ollama 之后仍完整留在 agent-profiles.json。
 */
async function onAgentProviderChange() {
  const sel = $('agentProvider');
  if (!sel) return null;
  const id = sel.value;
  const conf = AGENT_PROVIDERS[id] || AGENT_PROVIDERS.custom;
  renderAgentModelPresets(id);
  if (id === 'custom') {
    setAgentStatus('自定义：接口地址和模型按你现在填的来，不会被自动改。');
    return null;
  }
  const profiles = (state.agentProfiles && state.agentProfiles.profiles) || [];
  const activeId = (state.agentProfiles && state.agentProfiles.active) || '';
  const same = profiles.find((p) => agentProviderOf(p) === id);
  if (same && same.id !== activeId) {
    const r = await activateAgentProfile(same.id);
    if (r) renderAgentModelPresets(id);
    return r;
  }
  if (same) {
    // 当前就是这一家：只补空着的地址 / 模型，密钥不动
    const urlEl = $('agentBaseUrl');
    if (urlEl && !urlEl.value.trim()) urlEl.value = conf.baseUrl;
    const modelEl = $('agentModel');
    if (modelEl && !modelEl.value.trim()) modelEl.value = conf.models[0] || '';
    queueAgentAutoSave(0);
    setAgentStatus('当前已经是「' + conf.label + '」这套配置。');
    return null;
  }
  // 给新配置起个不重名的名字，再显式传一个全新 id：
  // 不按名字复用，避免把用户自己起的同名配置（比如走代理的 OpenAI）覆盖掉。
  const used = new Set(profiles.map((p) => String(p.name || '').trim()));
  let name = conf.label;
  for (let n = 2; used.has(name); n += 1) name = conf.label + ' ' + n;
  const keyEl = $('agentKey');
  const apiKey = keyEl ? keyEl.value.trim() : '';
  let r = null;
  try {
    r = await sb.invoke('agent:profile-save', {
      id: 'p' + Date.now().toString(36) + Math.floor(Math.random() * 1e4).toString(36),
      name,
      baseUrl: conf.baseUrl,
      model: conf.models[0] || '',
      temperature: 0.25,
      ...(apiKey ? { apiKey } : {})
    });
  } catch (err) {
    setAgentStatus('新建配置失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (!r || !r.ok) {
    setAgentStatus('新建配置失败：' + ((r && r.error) || '未知错误'));
    return null;
  }
  if (keyEl) keyEl.value = '';
  await loadAgentConfig();
  renderAgentModelPresets(id);
  toast('已为「' + conf.label + '」新建一套配置；原来那套没有动，随时可以切回');
  return r;
}

/* --------------------------------------------------------------------------
 * 多套 AI 配置：下拉切换 / 另存 / 删除
 * 主进程把「当前生效」那套写进 agent.json，所以切换后重新读一次表单即可。
 * ------------------------------------------------------------------------ */

async function loadAgentProfiles() {
  let r = null;
  try { r = await sb.invoke('agent:profiles'); } catch { return; }
  if (!r) return;
  state.agentProfiles = {
    active: String(r.active || ''),
    profiles: Array.isArray(r.profiles) ? r.profiles : []
  };
  renderAgentProfiles();
  renderAiModelBar();
}

function renderAgentProfiles() {
  const sel = $('agentProfile');
  if (!sel) return;
  const active = state.agentProfiles.active;
  const profiles = (state.agentProfiles.profiles || []).filter((p) => !isCliProfile(p));
  const opts = profiles.map((p) => {
    const tail = agentProviderOf(p) === 'ollama'
      ? ' · 本地'
      : (p.hasKey && p.keyTail ? ' · 尾号 ' + p.keyTail : (p.keyUnreadable ? ' · 密钥需重填' : ' · 无密钥'));
    return `<option value="${escapeHtml(p.id)}">${escapeHtml(p.name || p.model || '未命名')}${escapeHtml(tail)}</option>`;
  });
  if (!profiles.length) opts.push('<option value="">（还没有保存过配置）</option>');
  sel.innerHTML = opts.join('');
  sel.value = (active && profiles.some((p) => p.id === active)) ? active : (profiles[0] ? profiles[0].id : '');
  const hint = $('agentProfileHint');
  if (hint) {
    hint.textContent = profiles.length
      ? `共 ${profiles.length} 套配置；换厂家或换号时切一下，接口、模型、密钥会一起换。`
      : '每套配置各自记住接口地址、模型和密钥；换厂家（DeepSeek / OpenAI / 本地 Ollama）时切一下就行。';
  }
  renderAgentRolesUi();
}

async function activateAgentProfile(id) {
  if (!id) return null;
  let r = null;
  try { r = await sb.invoke('agent:profile-activate', { id }); } catch (err) {
    setAgentStatus('切换失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (!r || !r.ok) {
    setAgentStatus('切换失败：' + ((r && r.error) || '未知错误'));
    return null;
  }
  await loadAgentConfig();
  toast('已切换到：' + ((r.profiles && r.profiles.profiles.find((p) => p.id === id) || {}).name || '这套配置'));
  return r;
}

async function saveAgentProfileAsNew() {
  const nameEl = $('agentProfileName');
  const name = nameEl ? nameEl.value.trim() : '';
  const baseUrl = ($('agentBaseUrl') && $('agentBaseUrl').value.trim()) || '';
  const model = ($('agentModel') && $('agentModel').value.trim()) || '';
  if (!baseUrl && !model) { toast('先把接口地址或模型填上'); return null; }
  const keyEl = $('agentKey');
  const apiKey = keyEl ? keyEl.value.trim() : '';
  let r = null;
  try {
    r = await sb.invoke('agent:profile-save', {
      name: name || (model || '未命名配置'),
      baseUrl,
      model,
      temperature: 0.25,
      ...(apiKey ? { apiKey } : {})
    });
  } catch (err) {
    setAgentStatus('保存配置失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (!r || !r.ok) {
    setAgentStatus('保存配置失败：' + ((r && r.error) || '未知错误'));
    return null;
  }
  if (keyEl) keyEl.value = '';
  if (nameEl) nameEl.value = '';
  await loadAgentConfig();
  toast('已存成一套新配置，可以随时在这里切回来');
  return r;
}

async function deleteAgentProfile() {
  const id = state.agentProfiles.active || ($('agentProfile') && $('agentProfile').value);
  if (!id) { toast('没有可删的配置'); return null; }
  const p = state.agentProfiles.profiles.find((x) => x.id === id);
  const name = p ? (p.name || p.model || '这套配置') : '这套配置';
  const ok = await showBatchDialog({
    title: '删除一套 AI 配置',
    hint: `会从列表里删掉「${name}」，包括它自己保存的那份密钥。别的配置不受影响。`,
    lines: [],
    okText: '删除'
  });
  if (!ok) return null;
  let r = null;
  try { r = await sb.invoke('agent:profile-delete', { id }); } catch (err) {
    setAgentStatus('删除失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (!r || !r.ok) {
    setAgentStatus('删除失败：' + ((r && r.error) || '未知错误'));
    return null;
  }
  await loadAgentConfig();
  toast('已删掉：' + name);
  return r;
}

async function saveAgentConfig(opts = {}) {
  const silent = !!opts.silent;
  const payload = {
    baseUrl: ($('agentBaseUrl') && $('agentBaseUrl').value.trim()) || '',
    model: ($('agentModel') && $('agentModel').value.trim()) || '',
    temperature: 0.25
  };
  const keyEl = $('agentKey');
  const key = keyEl ? keyEl.value.trim() : '';
  if (key) payload.apiKey = key;

  let r = null;
  try { r = await sb.invoke('agent:config-save', payload); } catch (err) {
    setAgentStatus('保存失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (r && r.ok) {
    if (key && keyEl) keyEl.value = '';
    agentKeyHint(r);
    const keyless = agentProviderOf(r) === 'ollama';
    state.apiAgentOk = !!(r.baseUrl && r.model && (r.hasKey || keyless));
    recomputeAgentOk();
    if (keyless) {
      state.apiStatusText = `本地 Ollama · 模型 ${r.model}`;
      if (state.agentCli.mode === 'api') setAgentStatus(state.apiStatusText);
      if (!silent) toast('Agent 配置已保存');
    } else if (silent) {
      state.apiStatusText = r.hasKey
        ? '已自动记住（密钥尾号 ' + (r.keyTail || '****') + '）'
        : '已自动记住接口和模型，还差密钥';
      if (state.agentCli.mode === 'api') setAgentStatus(state.apiStatusText);
    } else {
      state.apiStatusText = r.hasKey
        ? '已保存（密钥尾号 ' + (r.keyTail || '****') + '，不会显示明文）'
        : '已保存，但还没有密钥';
      if (state.agentCli.mode === 'api') setAgentStatus(state.apiStatusText);
      toast('Agent 配置已保存');
    }
    loadAgentProfiles().catch(() => {});
  } else {
    setAgentStatus('保存失败：' + (r && r.error ? r.error : '未知错误'));
  }
  return r;
}

// 输入停手 700ms 就存一次；密钥框等失焦 / 回车再存，免得存进半截 key
function queueAgentAutoSave(delay = 700) {
  clearTimeout(agentSaveTimer);
  agentSaveTimer = setTimeout(() => { saveAgentConfig({ silent: true }).catch(() => {}); }, delay);
}

async function clearAgentKey() {
  const r = await sb.invoke('agent:config-save', { apiKey: null });
  if (r && r.ok) {
    state.apiAgentOk = false;
    recomputeAgentOk();
    const keyEl = $('agentKey');
    if (keyEl) keyEl.value = '';
    agentKeyHint(null);
    state.apiStatusText = '密钥已删除。接口地址和模型还留着。';
    if (state.agentCli.mode === 'api') setAgentStatus(state.apiStatusText);
    toast('已删除 Agent 密钥');
  } else {
    setAgentStatus('删除失败：' + (r && r.error ? r.error : '未知错误'));
  }
}

async function testAgent() {
  setAgentStatus('正在请求接口…');
  await saveAgentConfig({ silent: true });
  let r = null;
  try {
    r = await sb.invoke('agent:test', { mode: 'api' });
  } catch (err) {
    setAgentStatus('请求失败：' + (err && err.message ? err.message : err));
    return null;
  }
  if (r && r.ok) {
    state.apiAgentOk = true;
    recomputeAgentOk();
    state.apiStatusText = `接口可用（${r.ms} ms），模型回：${r.reply}`;
    setAgentStatus(state.apiStatusText);
    toast('Agent 接口可用');
  } else {
    setAgentStatus('接口不可用：' + (r && r.error ? String(r.error).slice(0, 300) : '未知错误'));
  }
  return r;
}

async function scanPluginsNow() {
  const st = $('pluginStatus');
  const list = $('pluginList');
  const btn = $('btnScanPlugins');
  if (st) st.textContent = '正在扫描本机插件目录…';
  if (btn) btn.disabled = true;
  try {
    const r = await sb.invoke('plugins:scan');
    if (!r || !r.ok) {
      if (st) st.textContent = '扫描失败：' + (r && r.error ? r.error : '未知错误');
      return null;
    }
    if (list) {
      list.textContent = '';
      const shown = r.plugins.slice(0, 200);
      for (const p of shown) {
        const row = document.createElement('div');
        row.className = 'plugin-row';
        row.title = p.path;
        const fmt = document.createElement('span');
        fmt.className = 'plugin-fmt';
        fmt.textContent = p.format;
        const nm = document.createElement('span');
        nm.className = 'plugin-name';
        nm.textContent = p.name;
        row.appendChild(fmt);
        row.appendChild(nm);
        list.appendChild(row);
      }
      if (r.plugins.length > shown.length) {
        const more = document.createElement('div');
        more.className = 'plugin-row';
        more.textContent = `……还有 ${r.plugins.length - shown.length} 个没列出来`;
        list.appendChild(more);
      }
    }
    const byFmt = new Map();
    for (const p of r.plugins) byFmt.set(p.format, (byFmt.get(p.format) || 0) + 1);
    const parts = [...byFmt.entries()].map(([f, n]) => `${f} ${n}`);
    if (st) {
      st.textContent = r.plugins.length
        ? `找到 ${r.plugins.length} 个：${parts.join('，')}${r.truncated ? '（超过上限，只列了前 3000 个）' : ''}。SoundBin 自己不加载它们，只是让你知道这台机器上有什么。`
        : '这些标准目录里没找到插件。有些软件把插件装在自定义路径，那就扫不到。';
    }
    return r;
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ===========================================================================
// 贴边隐藏 + 三个新面板的事件绑定
// ===========================================================================
// ---------------------------------------------------------------------------
// 贴边：拖内侧那条边改宽度 / 拖最上面把窗口整个挪走（挪走就解除贴边）
// ---------------------------------------------------------------------------
function setupDockResize() {
  const grip = $('dockGrip');
  if (!grip) return;
  let rs = null;
  // 每 55 ms 才真的动一次窗口。紧贴着鼠标每帧 setBounds 时，渲染进程来不及重排，
  // 新露出来那块区域会黑着——这正是「拖宽时瞬间黑屏」的来源。
  const RESIZE_INTERVAL = 55;
  let pendingTimer = 0;
  let lastApplyAt = 0;
  let applied = 0;

  const applyNow = () => {
    pendingTimer = 0;
    if (!rs) return;
    if (Math.abs(rs.w - applied) < 3) return;
    applied = rs.w;
    lastApplyAt = performance.now();
    state.dock.width = rs.w;
    syncDockTabs();
    sb.invoke('dock:resize', { width: rs.w }).catch(() => {});
  };

  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state.dock.enabled || state.dock.hidden) return;
    e.preventDefault();
    rs = { id: e.pointerId, sx: e.screenX, w0: window.innerWidth, w: window.innerWidth };
    applied = window.innerWidth;
    lastApplyAt = 0;
    try { grip.setPointerCapture(e.pointerId); } catch { /* ignore */ }
    grip.classList.add('dragging');
    document.body.classList.add('dock-resizing');
    sb.invoke('dock:resize-start').catch(() => {});
  });

  grip.addEventListener('pointermove', (e) => {
    if (!rs || e.pointerId !== rs.id) return;
    // 右边贴边时往左拖是加宽，左边贴边时反过来
    const dx = state.dock.edge === 'right' ? (rs.sx - e.screenX) : (e.screenX - rs.sx);
    rs.w = Math.max(320, Math.round(rs.w0 + dx));
    // 数字和提示每帧都跟上，窗口本身按节奏动
    state.dock.width = rs.w;
    syncDockTabs();
    if (pendingTimer) return;
    const wait = Math.max(0, RESIZE_INTERVAL - (performance.now() - lastApplyAt));
    pendingTimer = setTimeout(applyNow, wait);
  });

  const finish = async () => {
    if (!rs) return;
    const w = rs.w;
    const id = rs.id;
    rs = null;
    if (pendingTimer) { clearTimeout(pendingTimer); pendingTimer = 0; }
    try { grip.releasePointerCapture(id); } catch { /* ignore */ }
    grip.classList.remove('dragging');
    document.body.classList.remove('dock-resizing');
    let res = null;
    try { res = await sb.invoke('dock:resize-end', { width: w }); } catch { /* ignore */ }
    if (res && res.ok && res.width) state.dock.width = res.width;
    syncDockUI();
    scheduleSave();
  };
  grip.addEventListener('pointerup', finish);
  grip.addEventListener('pointercancel', finish);
}

function setupDockDrag() {
  let drag = null;

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !state.dock.enabled || state.dock.hidden) return;
    const t = e.target;
    if (!t || !t.closest) return;
    // 只有最上面那两条（标签栏 / 标题栏的空白处）能拖，按钮和输入框照常点
    const onTabs = !!t.closest('#dockTabs');
    const onBar = !!t.closest('.titlebar');
    if (!onTabs && !onBar) return;
    if (t.closest('button, input, textarea, .search-wrap, .brand, .titlebar-actions, .dock-tabs-hint')) return;
    e.preventDefault();
    drag = {
      pid: e.pointerId,
      sx: e.screenX,
      sy: e.screenY,
      ox: e.screenX - e.clientX,   // 窗口左上角在屏幕上的位置（DIP）
      oy: e.screenY - e.clientY,
      moved: false,
      detached: false,
      busy: false
    };
    document.body.classList.add('dock-dragging');
    try { document.body.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  }, true);

  document.addEventListener('pointermove', (e) => {
    if (!drag || e.pointerId !== drag.pid) return;
    const dx = e.screenX - drag.sx;
    const dy = e.screenY - drag.sy;
    if (!drag.moved && Math.abs(dx) + Math.abs(dy) < 5) return;
    drag.moved = true;
    // 解除贴边那一下要等主进程把窗口尺寸/位置都改完，期间不能插 setPosition，
    // 否则窗口一边被系统改尺寸一边被我们挪位置，DWM 偶发黑屏。
    if (drag.busy) return;
    const x = Math.round(drag.ox + dx);
    const y = Math.round(drag.oy + dy);
    if (!drag.detached) {
      drag.detached = true;
      drag.busy = true;
      const px = e.screenX;
      const py = e.screenY;
      sb.invoke('window:detach', { x, y })
        .catch(() => null)
        .then((res) => {
          if (!drag) return;
          if (!res || res.ok === false) { drag.detached = false; }
          // 窗口大小变了，抓取参考点改成「当前指针 + 当前窗口左上角」
          drag.sx = px;
          drag.sy = py;
          drag.ox = window.screenX;
          drag.oy = window.screenY;
          drag.busy = false;
        });
      return;
    }
    sb.invoke('window:move-to', { x, y }).catch(() => {});
  }, true);

  const end = () => {
    if (!drag) return;
    const didDetach = drag.moved && drag.detached;
    const pid = drag.pid;
    drag = null;
    document.body.classList.remove('dock-dragging');
    try { document.body.releasePointerCapture(pid); } catch { /* ignore */ }
    if (didDetach) toast('已解除贴边隐藏，窗口恢复成普通大小');
  };
  document.addEventListener('pointerup', end, true);
  document.addEventListener('pointercancel', end, true);
  // 窗口被系统挪动 / 失去焦点时收不到 pointerup，兜一下，别把 dragging 状态留在身上
  window.addEventListener('blur', end);
}

function isNarrowUI() {
  return window.innerWidth <= 820;
}

function sideLimits() {
  return isNarrowUI() ? { min: 96, max: 200 } : { min: 150, max: SIDE_MAX };
}

/** 窄面板里用单独一份宽度，不要拿普通窗口的 228 去挤列表 */
function currentSideW() {
  return isNarrowUI() ? (state.sideWNarrow || 132) : (state.sideW || 228);
}

function applySideWidth() {
  const lim = sideLimits();
  const w = Math.max(lim.min, Math.min(lim.max, Math.round(currentSideW())));
  document.documentElement.style.setProperty('--side-w', w + 'px');
  if (typeof wave !== 'undefined' && wave && wave.resize) requestAnimationFrame(() => wave.resize());
  return w;
}

function setSideW(w) {
  if (isNarrowUI()) state.sideWNarrow = Math.round(w);
  else state.sideW = Math.round(w);
}

function setupSideSplitter() {
  setupCategorySearchAndDrag();
  const grip = $('sideSplit');
  if (!grip) return;
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const lim = sideLimits();
    drag = { x: e.clientX, w0: Math.max(lim.min, Math.min(lim.max, Math.round(currentSideW()))) };
    document.body.classList.add('side-splitting');
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const lim = sideLimits();
    setSideW(Math.max(lim.min, Math.min(lim.max, drag.w0 + (e.clientX - drag.x))));
    applySideWidth();
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    document.body.classList.remove('side-splitting');
    scheduleSave();
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  window.addEventListener('blur', end);
  // 窗口宽度变了（进/出贴边）时按当前模式重新夹一次
  window.addEventListener('resize', () => applySideWidth());
}

function setupInfoSplitter() {
  const grip = $('infoSplit');
  if (!grip) return;
  const INFO_KEY = 'sbInfoW';
  const applyW = (w) => {
    const clamped = Math.max(260, Math.min(560, Math.round(w || 344)));
    document.documentElement.style.setProperty('--info-w', clamped + 'px');
    return clamped;
  };
  let curW = 344;
  try {
    const saved = Number(localStorage.getItem(INFO_KEY));
    if (Number.isFinite(saved) && saved >= 260) curW = applyW(saved);
    else curW = applyW(344);
  } catch { curW = applyW(344); }
  let drag = null;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    drag = { x: e.clientX, w0: curW };
    document.body.classList.add('info-splitting');
    grip.setPointerCapture(e.pointerId);
    e.preventDefault();
  });
  grip.addEventListener('pointermove', (e) => {
    if (!drag) return;
    curW = applyW(drag.w0 - (e.clientX - drag.x));
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    document.body.classList.remove('info-splitting');
    try { localStorage.setItem(INFO_KEY, String(curW)); } catch { /* ignore */ }
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
  window.addEventListener('blur', end);
}

function openAiWithRefTrack(target, { autoRun = true } = {}) {
  if (!target) { toast('先在列表里选中一条音效'); return; }
  state.ai.spectralRefPath = target.path;
  closeSimilarPanel();
  openAiPanel();
  setAiTab('search');
  const chk = $('aiSpectralRef');
  if (chk) chk.checked = true;
  const bar = $('aiRefBar');
  const nm = $('aiRefName');
  if (nm) nm.textContent = `参考：${target.name}`;
  if (bar) bar.classList.remove('hidden');
  const qEl = $('aiQuery');
  if (qEl) qEl.placeholder = '想怎么微调？如「换成金属质感」「不要风声」（可留空直接点下方胶囊或检索）';
  if (autoRun) void runAiSearch();
}

function clearAiRefTrack() {
  state.ai.spectralRefPath = '';
  const chk = $('aiSpectralRef');
  if (chk) chk.checked = false;
  const bar = $('aiRefBar');
  if (bar) bar.classList.add('hidden');
  const qEl = $('aiQuery');
  if (qEl) qEl.placeholder = '一句话描述你要的声音，回车检索（也可点下方「带当前声音」直接找同款）';
}

function setupDockAndPanels() {
  // ---- 贴边模式顶部的「音频 / 设置」标签 ----
  const tabAudio = $('dockTabAudio');
  if (tabAudio) {
    tabAudio.addEventListener('click', () => {
      closeOverlays();
      closeSettings();
      syncDockTabs();
    });
  }
  const tabSettings = $('dockTabSettings');
  if (tabSettings) {
    tabSettings.addEventListener('click', () => {
      openSettings();
      syncDockTabs();
    });
  }

  // ---- 贴边隐藏 ----
  const en = $('dockEnabled');
  if (en) {
    en.addEventListener('change', () => dockSet({ enabled: en.checked }));
  }
  for (const b of document.querySelectorAll('#dockEdge .seg-btn')) {
    b.addEventListener('click', () => dockSet({ edge: b.dataset.edge }));
  }
  const w = $('dockWidth');
  if (w) {
    w.addEventListener('input', () => {
      const v = Math.max(320, Math.round(Number(w.value) || 480));
      state.dock.width = v;
      const wv = $('dockWidthVal');
      if (wv) wv.textContent = v + 'px';
    });
    // 拖动过程中不重设窗口（会一卡一卡的），松手才应用
    w.addEventListener('change', () => dockSet({ width: state.dock.width }));
  }
  const strip = $('edgeStrip');
  if (strip) {
    strip.addEventListener('click', () => { sb.invoke('dock:peek').catch(() => {}); });
    strip.addEventListener('mouseenter', () => { sb.invoke('dock:peek').catch(() => {}); });
  }
  setupDockResize();
  setupDockDrag();
  if (sb.on) sb.on('dock:mode', (m) => applyDockMode(m));
  if (sb.on) {
    sb.on('dock:hint', () => {
      toast('贴边隐藏还没开启：这里勾上「贴边隐藏」，之后 Ctrl+Alt+S 就能展开 / 收起');
      openSettings();
      const sec = document.getElementById('dockSection');
      if (sec && sec.scrollIntoView) sec.scrollIntoView({ block: 'center', behavior: 'smooth' });
    });
  }

  // ---- Agent 检索 ----
  const openAi = () => openAiPanel();
  if (dom.btnAiSearch) dom.btnAiSearch.addEventListener('click', openAi);
  if (dom.chipAi) dom.chipAi.addEventListener('click', openAi);
  const aiClose = $('aiClose');
  if (aiClose) aiClose.addEventListener('click', closeAiPanel);
  const aiScrim = $('aiScrim');
  if (aiScrim) aiScrim.addEventListener('click', closeAiPanel);
  const aiRun = $('aiRun');
  if (aiRun) aiRun.addEventListener('click', () => runAiSearch());
  const aiQuery = $('aiQuery');
  if (aiQuery) {
    aiQuery.addEventListener('keydown', (e) => {
      // 回车直接检索（Shift+回车才换行），写需求的时候不用再去点按钮
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        runAiSearch();
      }
    });
  }
  const aiOnly = $('aiOnly');
  if (aiOnly) aiOnly.addEventListener('click', () => setAiOnly(!state.ai.only));
  const aiAll = $('aiAll');
  if (aiAll) aiAll.addEventListener('click', () => setAiOnly(false));
  const aiHistoryBtn = $('aiHistory');
  if (aiHistoryBtn) {
    aiHistoryBtn.addEventListener('click', () => toggleAiList('history'));
  }
  const aiSavedBtn = $('aiSaved');
  if (aiSavedBtn) {
    aiSavedBtn.addEventListener('click', () => toggleAiList('saved'));
  }
  const aiSaveHist = $('aiSaveHist');
  if (aiSaveHist) {
    aiSaveHist.addEventListener('click', () => {
      const snap = saveAiCurrent();
      if (snap) aiStatus(`已保存（${snap.q} · ${snap.count} 条），点「已保存」可回看`, 'ok');
    });
  }
  const aiDeep = $('aiDeep');
  if (aiDeep) {
    aiDeep.checked = !!state.ai.deep;
    aiDeep.addEventListener('change', () => {
      state.ai.deep = !!aiDeep.checked;
      if (state.ai.deep && !state.ai.agentOk) {
        aiStatus('「全库扫描」要先在设置里填好 Agent 接口和密钥，否则还是本地规则检索。', 'err');
      }
    });
  }
  // 需求 4：连上密钥也可以选择不发送给 AI
  const aiOffline = $('aiOffline');
  if (aiOffline) {
    aiOffline.checked = !!state.ai.offline;
    aiOffline.addEventListener('change', () => {
      state.ai.offline = !!aiOffline.checked;
      scheduleSave();
      toast(state.ai.offline
        ? '已切到离线模式：语义检索只用本地词表，不会发送任何内容'
        : '已恢复联网检索：会把需求和候选名字发给 Agent');
    });
  }
  const aiKeep = $('aiKeepLocal');
  if (aiKeep) {
    aiKeep.checked = !!state.ai.keepLocal;
    aiKeep.addEventListener('change', () => {
      state.ai.keepLocal = !!aiKeep.checked;
      scheduleSave();
      toast(state.ai.keepLocal
        ? '连上 Agent 时，除了模型召回的结果，也会把本地词表命中的附在后面'
        : '连上 Agent 时只按模型给的「范围 + 关键词」全库召回，不再附带本地命中');
    });
  }

  // ---- 参考图（看图取声）----
  const aiImageBtn = $('aiImageBtn');
  if (aiImageBtn) aiImageBtn.addEventListener('click', () => pickAiImage());
  const aiImageInput = $('aiImageInput');
  if (aiImageInput) {
    aiImageInput.addEventListener('change', () => {
      const f = aiImageInput.files && aiImageInput.files[0];
      if (f) loadAiImage(f);
      aiImageInput.value = '';
    });
  }
  const aiImageClear = $('aiImageClear');
  if (aiImageClear) aiImageClear.addEventListener('click', () => clearAiImage());
  const aiImageRetry = $('aiImageRetry');
  if (aiImageRetry) {
    aiImageRetry.addEventListener('click', () => {
      if (!state.ai.image) {
        aiStatus('先导入一张图片。', 'err');
        return;
      }
      state.ai.forceLook = true;
      runAiSearch();
    });
  }
  renderAiImage();

  // ---- 效果器 ----
  const openFx = () => openFxPanel();
  if (dom.btnFx) dom.btnFx.addEventListener('click', openFx);
  if (dom.chipFx) dom.chipFx.addEventListener('click', (e) => openFxMenu(e.currentTarget));
  const fxClose = $('fxClose');
  if (fxClose) fxClose.addEventListener('click', closeFxPanel);
  // 3.5.0 禁止点击效果器面板外的空白遮罩直接关闭效果器，防止调完原厂插件/EQ 后误触空白处整个页面退出
  const fxScrim = $('fxScrim');
  if (fxScrim) fxScrim.addEventListener('click', (e) => { e.stopPropagation(); });

  // ---- AI 工作台的板块切换与模型条 ----
  const aiTabBar = $('aiTabs');
  if (aiTabBar) {
    aiTabBar.addEventListener('click', (ev) => {
      const b = ev.target && ev.target.closest ? ev.target.closest('[data-ai-tab]') : null;
      if (b) setAiTab(b.dataset.aiTab);
    });
  }
  for (const id of ['aiModelSelect', 'synthModelSelect']) {
    const sel = $(id);
    if (sel) sel.addEventListener('change', () => switchAiProfile(sel.value));
  }
  for (const id of ['aiModelManage', 'synthModelManage']) {
    const b = $(id);
    if (b) b.addEventListener('click', () => {
      closeAiPopMenus();
      setSettingsTab('ai');
      openSettings();
    });
  }
  const aiModelTrigger = $('aiModelTrigger');
  if (aiModelTrigger) aiModelTrigger.addEventListener('click', (e) => { e.stopPropagation(); closeSbSelectMenu(); openAiModelMenu(); });
  const aiEffortBtn = $('aiEffortBtn');
  if (aiEffortBtn) aiEffortBtn.addEventListener('click', (e) => { e.stopPropagation(); closeSbSelectMenu(); openAiEffortMenu(); });
  const aiRolesPill = $('aiRolesPill');
  if (aiRolesPill) aiRolesPill.addEventListener('click', (e) => { e.stopPropagation(); toggleAiRolesDrawer(); });
  const aiPopRolesClose = $('aiPopRolesClose');
  if (aiPopRolesClose) aiPopRolesClose.addEventListener('click', () => toggleAiRolesDrawer(false));
  const aiPopRolesEnabled = $('aiPopRolesEnabled');
  if (aiPopRolesEnabled) aiPopRolesEnabled.addEventListener('change', () => saveAgentRolesFromUi(true, 'popover'));
  for (const id of ['aiPopRoleVision', 'aiPopRoleExpand', 'aiPopRoleRank']) {
    const s = $(id);
    if (s) s.addEventListener('change', () => { syncInlineRoleIcons(); void saveAgentRolesFromUi(true, 'popover'); });
  }
  const aiPopRolesPreset = $('aiPopRolesPreset');
  if (aiPopRolesPreset) aiPopRolesPreset.addEventListener('click', () => applyCodebuddyThreeModelPreset());
  const aiBalRefresh = $('aiBalanceRefresh');
  if (aiBalRefresh) aiBalRefresh.addEventListener('click', () => refreshAiBalance({ silent: false }));
  document.addEventListener('click', (ev) => {
    const t = ev.target;
    if (!t || !t.closest) return;
    if (!t.closest('#sbSelectMenu') && !t.closest('.sb-sel-trigger')) {
      closeSbSelectMenu();
    }
    if (!t.closest('#aiModelMenu') && !t.closest('#aiModelTrigger') && !t.closest('#aiEffortMenu') && !t.closest('#aiEffortBtn')) {
      closeAiPopMenus(false);
    }
    if (!t.closest('#aiRolesDrawer') && !t.closest('#aiRolesPill') && !t.closest('#sbSelectMenu')) {
      toggleAiRolesDrawer(false);
    }
  });
  window.addEventListener('resize', () => { closeSbSelectMenu(); closeAiPopMenus(true); });
  const settingsBodyEl = document.querySelector('#settings .settings-body');
  if (settingsBodyEl) settingsBodyEl.addEventListener('scroll', () => closeSbSelectMenu(), { passive: true });
  initBoundedSelects();
  const aiLimitSel = $('aiLimitSelect');
  if (aiLimitSel) {
    try {
      const savedLim = Number(localStorage.getItem('sbAiLimit'));
      if ([20, 36, 60, 100].includes(savedLim)) {
        state.ai.limit = savedLim;
        aiLimitSel.value = String(savedLim);
      }
    } catch { /* ignore */ }
    aiLimitSel.addEventListener('change', () => {
      const v = Number(aiLimitSel.value) || 36;
      state.ai.limit = v;
      try { localStorage.setItem('sbAiLimit', String(v)); } catch { /* ignore */ }
    });
  }

  // ---- 生成底噪 ----
  const synthClose = $('synthClose');
  if (synthClose) synthClose.addEventListener('click', closeSynthPanel);
  const synthScrim = $('synthScrim');
  if (synthScrim) synthScrim.addEventListener('click', closeSynthPanel);
  const synthRunBtn = $('synthRun');
  if (synthRunBtn) synthRunBtn.addEventListener('click', () => synthRun());
  const synthPlayBtn = $('synthPlay');
  if (synthPlayBtn) synthPlayBtn.addEventListener('click', () => synthPlay());
  const synthSaveBtn = $('synthSave');
  if (synthSaveBtn) synthSaveBtn.addEventListener('click', () => synthSaveAndImport());
  // 候选行：点按钮 / 拖出（draggable 行把文件路径直接交给主进程的 startDrag）
  const synthResults = $('synthResults');
  if (synthResults) {
    synthResults.addEventListener('click', (ev) => {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-act]') : null;
      if (btn) {
        const idx = Number(btn.dataset.idx);
        const act = btn.dataset.act;
        if (act === 'play') playSynthCandidate(idx);
        else if (act === 'detail') openSynthDetail(idx);
        else if (act === 'save') synthSaveCandidate(idx);
        return;
      }
      // 点整行 = 试听（走主播放器，波形/裁剪/拖出都能用）
      const row = ev.target && ev.target.closest ? ev.target.closest('.synth-cand') : null;
      if (row) playSynthCandidate(Number(row.dataset.idx));
    });
    synthResults.addEventListener('dragstart', (ev) => {
      const row = ev.target && ev.target.closest ? ev.target.closest('.synth-cand') : null;
      if (!row) return;
      synthDragCandidate(Number(row.dataset.idx), ev);
    });
  }
  // 模式换成「缝合」时把「底色」灰掉（那一栏只对纹理/混合有意义）
  const synthModeSel = $('synthMode');
  if (synthModeSel) synthModeSel.addEventListener('change', syncSynthModeUi);
  syncSynthModeUi();
  // AI 面板里的「合成」入口：从检索面板直接开合成抽屉
  const btnSynthOpen = $('btnSynthOpen');
  if (btnSynthOpen) btnSynthOpen.addEventListener('click', () => openSynthPanel());

  const fxEn = $('fxEnabled');
  if (fxEn) fxEn.addEventListener('change', () => {
    const before = captureAudioFxSnap();
    fxApply({ enabled: fxEn.checked });
    recordAudioFxHistory(fxEn.checked ? '开启效果器' : '旁通效果器', before, captureAudioFxSnap());
  });

  const fxPresetSel = $('fxPreset');
  if (fxPresetSel) {
    fxPresetSel.addEventListener('change', () => {
      if (fxPresetSel.value) applyFxPreset(fxPresetSel.value);
      else {
        const del = $('fxPresetDel');
        if (del) del.disabled = true;
        const note = $('fxPresetNote');
        if (note) note.textContent = '';
      }
    });
  }
  const fxPresetSave = $('fxPresetSave');
  if (fxPresetSave) fxPresetSave.addEventListener('click', () => saveCurrentFxPreset());
  const fxPresetName = $('fxPresetName');
  if (fxPresetName) {
    fxPresetName.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); saveCurrentFxPreset(); }
    });
  }
  const fxPresetDel = $('fxPresetDel');
  if (fxPresetDel) fxPresetDel.addEventListener('click', () => deleteCurrentFxPreset());

  // 波形条左侧那个小块
  if (dom.fxMiniToggle) dom.fxMiniToggle.addEventListener('click', (e) => openFxMenu(e.currentTarget));
  for (const [el, key, label] of [[dom.fxMiniHp, 'hp', '低切'], [dom.fxMiniLp, 'lp', '高切'], [dom.fxMiniRev, 'revMix', '混响']]) {
    if (!el) continue;
    let beforeSnap = null;
    const arm = () => { if (!beforeSnap) beforeSnap = captureAudioFxSnap(); };
    el.addEventListener('pointerdown', arm);
    el.addEventListener('focus', arm);
    el.addEventListener('input', () => {
      arm();
      const v = Number(el.value);
      state.fx = clampFx({ ...state.fx, [key]: key === 'revMix' ? v / 100 : v });
      if (key === 'revMix') state.fx.revOn = state.fx.revMix > 0.001 ? true : state.fx.revOn;
      player.fx.update(state.fx);
      // 1.9.4：旋钮也写回当前素材
      if (storeFxToItem()) scheduleSave();
      xySyncFromState();
      syncFxMini();
    });
    el.addEventListener('change', () => {
      const prev = beforeSnap || captureAudioFxSnap();
      beforeSnap = null;
      const v = Number(el.value);
      fxApply(key === 'revMix' ? { revMix: v / 100, revOn: v > 0.001 ? true : state.fx.revOn } : { [key]: v });
      recordAudioFxHistory(`调整效果器（${label}）`, prev, captureAudioFxSnap());
    });
  }
  for (const [inputId, key, labelId, fmt] of FX_SLIDERS) {
    const el = $(inputId);
    if (!el) continue;
    let beforeSnap = null;
    const arm = () => { if (!beforeSnap) beforeSnap = captureAudioFxSnap(); };
    el.addEventListener('pointerdown', arm);
    el.addEventListener('focus', arm);
    // 湿声滑杆是 0~100 百分比，delayTime 滑杆是 ms 刻度
    const readVal = () => (FX_PCT_KEYS.has(key) ? Number(el.value) / 100 : (FX_MS_KEYS.has(key) ? Number(el.value) / 1000 : Number(el.value)));
    const patchOf = () => {
      const v = readVal();
      if (!FX_PCT_KEYS.has(key)) return { [key]: v };
      if (key === 'revMix') return { revMix: v, revOn: v > 0.001 ? true : state.fx.revOn };
      if (key === 'delayMix') return { delayMix: v, delayOn: v > 0.001 ? true : state.fx.delayOn };
      if (key === 'drive' || key === 'driveMix') return { [key]: v, driveOn: v > 0.001 ? true : state.fx.driveOn };
      return { [key]: v };
    };
    el.addEventListener('input', () => {
      arm();
      const v = readVal();
      state.fx = clampFx({ ...state.fx, [key]: v });
      // 拖动湿声滑杆本身就是在用这个效果，顺手把开关打开（和混响一致）
      if (key === 'revMix' && v > 0.001) state.fx.revOn = true;
      if (key === 'delayMix' && v > 0.001) state.fx.delayOn = true;
      if ((key === 'drive' || key === 'driveMix') && v > 0.001) state.fx.driveOn = true;
      if (key === 'width' && Math.abs(v - 1) > 0.02) state.fx.widthOn = true;
      if ((key === 'modRate' || key === 'modDepth' || key === 'modMix') && v > 0.001) state.fx.modOn = true;
      if ((key === 'ringFreq' || key === 'ringMix') && v > 0.001) state.fx.ringOn = true;
      if ((key === 'crushAmt' || key === 'crushMix') && v > 0.001) state.fx.crushOn = true;
      player.fx.update(state.fx);
      // 1.9.4：抽屉滑杆也写回当前素材
      if (storeFxToItem()) scheduleSave();
      xySyncFromState();
      const lab = $(labelId);
      if (lab) lab.textContent = fmt(state.fx[key]);
      if (fxStudioCtl) fxStudioCtl.sync();
    });
    el.addEventListener('change', () => {
      const prev = beforeSnap || captureAudioFxSnap();
      beforeSnap = null;
      fxApply(patchOf());
      recordAudioFxHistory('调整效果器参数', prev, captureAudioFxSnap());
    });
  }
  for (const [id, key, label] of [
    ['fxCompOn', 'compOn', '压缩'], ['fxRevOn', 'revOn', '混响'], ['fxDelayOn', 'delayOn', '延时'], ['fxDriveOn', 'driveOn', '饱和'],
    ['fxWidthOn', 'widthOn', '声场宽度'], ['fxModOn', 'modOn', '合唱调制'], ['fxRingOn', 'ringOn', '科幻环调'], ['fxCrushOn', 'crushOn', '比特碎裂']
  ]) {
    const el = $(id);
    if (el) el.addEventListener('change', () => {
      const before = captureAudioFxSnap();
      fxApply({ [key]: el.checked });
      recordAudioFxHistory(`${el.checked ? '开启' : '关闭'}${label}`, before, captureAudioFxSnap());
    });
  }
  const fxReset = $('fxReset');
  if (fxReset) fxReset.addEventListener('click', () => {
    const before = captureAudioFxSnap();
    const keep = { enabled: state.fx.enabled };
    fxApply({ ...FX_DEFAULTS, ...keep });
    recordAudioFxHistory('重置效果器参数', before, captureAudioFxSnap());
    syncFxPresetUI('');
    const note = $('fxPresetNote');
    if (note) note.textContent = '';
    toast('已重置为默认效果（Ctrl+Z 可撤回）');
  });
  const fxExportBtn = $('fxExport');
  if (fxExportBtn) fxExportBtn.addEventListener('click', () => fxExport());

  // 3.5.0 初始化工作室效果器 UI（5 段频谱 EQ + 压缩 Knee/GR + 旋转旋钮直输）与多 XY 联控架
  fxStudioCtl = initFxStudioUi({
    getFx: () => state.fx,
    isOpen: () => fxOpen,
    isPlaying: () => !!state.playing,
    getAnalyser: () => (player && player.analyser) || null,
    getCompReduction: () => (player && player.fx && player.fx.nodes && player.fx.nodes.comp ? player.fx.nodes.comp.reduction : 0),
    applyFxLive: (patch) => {
      state.fx = mergeFxPatch(state.fx, patch);
      player.setFx(!!state.fx.enabled, state.fx);
      if (storeFxToItem()) scheduleSave();
      syncFxUI();
      xySyncFromState();
    },
    commitFxPatch: (patch, beforeSnap, label) => {
      fxApply(patch);
      if (beforeSnap) recordAudioFxHistory(label || '调整效果器', beforeSnap, captureAudioFxSnap());
    },
    captureSnap: () => captureAudioFxSnap(),
    recordUndo: (label, before) => recordAudioFxHistory(label, before, captureAudioFxSnap())
  });

  xyMultiCtl = initXyMultiRack({
    XY_PRESETS,
    getState: () => state,
    getPrimaryPreset: () => xyPad.preset,
    applyFxPatch: (patch, forceOn) => {
      const p = { ...(patch || {}) };
      const wantGain = Object.prototype.hasOwnProperty.call(p, 'gainDb') ? p.gainDb : null;
      if (Object.prototype.hasOwnProperty.call(p, 'gainDb')) delete p.gainDb;
      state.fx = mergeFxPatch(state.fx, { ...p, enabled: forceOn ? true : !!state.fx.enabled });
      if (Number.isFinite(wantGain)) setGainDb(wantGain, false);
      player.setFx(!!state.fx.enabled, state.fx);
      if (storeFxToItem()) scheduleSave();
      syncFxUI();
    },
    applyPanGain: (pan, gainDb) => {
      state.pan = pan;
      player.setPan(pan);
      setGainDb(gainDb, false);
      scheduleSave();
    },
    flushImpulse: () => { if (player.fx && player.fx.flushImpulse) player.fx.flushImpulse(); },
    captureSnap: () => captureAudioFxSnap(),
    recordUndo: (label, before) => recordAudioFxHistory(label, before, captureAudioFxSnap()),
    markUsed: (v) => xyMarkUsed(v),
    onAnyChange: () => xySyncFromState()
  });

  const fxRackTabs = $('fxRackTabs');
  const fxChainBar = $('fxChainBar');
  const bindFxTabClick = (el) => {
    if (!el) return;
    el.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-fx-pane]');
      if (!btn) return;
      setFxRackPane(btn.dataset.fxPane);
    });
  };
  bindFxTabClick(fxRackTabs);
  bindFxTabClick(fxChainBar);

  // Agent 检索结果也能直接拖到 DAW / 资源管理器（贴边模式下尤其要能拖）
  const aiResultsEl = $('aiResults');
  if (aiResultsEl) {
    aiResultsEl.addEventListener('dragstart', (e) => {
      const row = e.target.closest ? e.target.closest('.ai-row') : null;
      const item = row && state.byPath.get(row.dataset.path);
      if (!item) return;
      row.classList.add('dragging');
      // 拖哪条，下面的波形条就显示哪条，修剪 / 效果器也就作用在它身上
      selectItem(item, { play: false }).catch(() => {});
      startDragOut(item, e);
    });
    aiResultsEl.addEventListener('dragend', () => {
      clearDragMarks();
    });
  }

  // ---- 设置里的 Agent / 插件（API 与 CLI 双板块分离）----
  const modeSwitch = $('agentModeSwitch');
  if (modeSwitch) {
    modeSwitch.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('[data-agent-mode]') : null;
      if (!btn) return;
      const nextMode = btn.dataset.agentMode === 'cli' ? 'cli' : 'api';
      if (state.agentCli.mode === nextMode) return;
      saveAgentCliPatch({ mode: nextMode }, false);
    });
  }
  const btnAgentSave = $('btnAgentSave');
  if (btnAgentSave) btnAgentSave.addEventListener('click', () => saveAgentConfig());
  const btnAgentTest = $('btnAgentTest');
  if (btnAgentTest) btnAgentTest.addEventListener('click', () => testAgent());
  const btnAgentClear = $('btnAgentClearKey');
  if (btnAgentClear) btnAgentClear.addEventListener('click', () => clearAgentKey());
  const agentProfileSel = $('agentProfile');
  if (agentProfileSel) {
    agentProfileSel.addEventListener('change', () => activateAgentProfile(agentProfileSel.value));
  }
  const agentProviderSel = $('agentProvider');
  if (agentProviderSel) {
    agentProviderSel.addEventListener('change', () => onAgentProviderChange());
  }
  const cliAgentSel = $('cliAgentSelect');
  if (cliAgentSel) {
    cliAgentSel.addEventListener('change', () => {
      const id = cliAgentSel.value || 'codebuddy';
      const nextModel = (state.agentCli.modelsByCli && state.agentCli.modelsByCli[id])
        || (CLI_MODEL_PRESETS[id] && CLI_MODEL_PRESETS[id][0]) || '';
      saveAgentCliPatch({ mode: 'cli', cliId: id, cliModel: nextModel }, true);
      if (id === 'codebuddy' && !state.codebuddyModels.length) {
        refreshCodebuddyModels({ forceRefresh: false, silent: true }).catch(() => {});
      }
    });
  }
  const cliModelSel = $('cliModelSelect');
  if (cliModelSel) {
    cliModelSel.addEventListener('change', () => {
      const customInp = $('cliModelCustom');
      if (customInp) customInp.value = '';
      saveAgentCliPatch({ mode: 'cli', cliModel: cliModelSel.value }, true);
    });
  }
  const cliModelCustom = $('cliModelCustom');
  if (cliModelCustom) {
    let cliCustomTimer = 0;
    const applyCustom = () => {
      const v = cliModelCustom.value.trim();
      const chosen = v || ($('cliModelSelect') && $('cliModelSelect').value) || '';
      if (chosen) saveAgentCliPatch({ mode: 'cli', cliModel: chosen }, true);
    };
    cliModelCustom.addEventListener('input', () => {
      clearTimeout(cliCustomTimer);
      cliCustomTimer = setTimeout(applyCustom, 500);
    });
    cliModelCustom.addEventListener('change', applyCustom);
  }
  const btnCliTest = $('btnCliTest');
  if (btnCliTest) btnCliTest.addEventListener('click', () => testCliAgent());
  const btnLocalScan = $('btnLocalAgentsScan');
  if (btnLocalScan) btnLocalScan.addEventListener('click', () => scanLocalAgentsUi({ forceRefresh: true, silent: false }));
  const btnCbRef = $('btnCodebuddyRefresh');
  if (btnCbRef) btnCbRef.addEventListener('click', () => refreshCodebuddyModels({ forceRefresh: true, silent: false }));
  const rolesChk = $('agentRolesEnabled');
  if (rolesChk) rolesChk.addEventListener('change', () => saveAgentRolesFromUi(true));
  for (const rid of ['agentRoleVision', 'agentRoleExpand', 'agentRoleRank']) {
    const sel = $(rid);
    if (sel) sel.addEventListener('change', () => saveAgentRolesFromUi(true));
  }
  const btnRolesPreset = $('btnAgentRolesPreset');
  if (btnRolesPreset) btnRolesPreset.addEventListener('click', () => applyCodebuddyThreeModelPreset());
  const btnRolesRefCb = $('btnAgentRolesRefreshCb');
  if (btnRolesRefCb) btnRolesRefCb.addEventListener('click', () => refreshCodebuddyModels({ forceRefresh: true, silent: false }));
  const btnProfileSave = $('btnAgentProfileSave');
  if (btnProfileSave) btnProfileSave.addEventListener('click', () => saveAgentProfileAsNew());
  const btnProfileDel = $('btnAgentProfileDelete');
  if (btnProfileDel) btnProfileDel.addEventListener('click', () => deleteAgentProfile());

  // ---- 设置里的音频生成（云端 AI）----
  const btnGenSave = $('btnGenSave');
  if (btnGenSave) btnGenSave.addEventListener('click', () => saveGenProfile(false));
  const btnGenNew = $('btnGenProfileNew');
  if (btnGenNew) btnGenNew.addEventListener('click', () => saveGenProfile(true));
  const btnGenDel = $('btnGenProfileDelete');
  if (btnGenDel) btnGenDel.addEventListener('click', () => deleteGenProfile());
  const btnGenClear = $('btnGenClearKey');
  if (btnGenClear) btnGenClear.addEventListener('click', () => clearGenKey());
  const btnGenBal = $('btnGenBalance');
  if (btnGenBal) btnGenBal.addEventListener('click', () => checkGenBalance());
  const genSel = $('genProfile');
  if (genSel) {
    genSel.addEventListener('change', async () => {
      const id = genSel.value;
      if (!id) return;
      try {
        const r = await sb.invoke('gen:profile-activate', { id });
        if (r && r.ok) {
          genState.profiles = r.profiles || [];
          genState.active = r.active || '';
          genState.current = r.current || null;
          renderGenProfiles();
          genState.credits = null;
          genState.quota = null;
          refreshGenBalance();
        }
      } catch { /* 切不过去就保持原样 */ }
    });
  }
  const genProvSel = $('genProvider');
  if (genProvSel) {
    // 换服务商时把地址/模型带成该家的默认值，省得用户自己记
    genProvSel.addEventListener('change', () => {
      const p = genState.providers.find((x) => x.id === genProvSel.value);
      if (!p) return;
      const ep = $('genEndpoint');
      const md = $('genModel');
      if (ep && (!ep.value.trim() || genState.current === null)) ep.value = p.endpoint || '';
      if (md && (!md.value.trim() || genState.current === null)) md.value = p.model || '';
    });
  }
  // 云端生成的按钮绑定在 init 的「AI 工具」段
  // 填完就记：地址和模型停手 0.7 秒自动存，密钥失焦 / 回车存
  const agentUrlEl = $('agentBaseUrl');
  if (agentUrlEl) {
    agentUrlEl.addEventListener('input', () => queueAgentAutoSave());
    agentUrlEl.addEventListener('change', () => queueAgentAutoSave(0));
    agentUrlEl.addEventListener('blur', () => queueAgentAutoSave(0));
  }
  const agentModelEl = $('agentModel');
  if (agentModelEl) {
    agentModelEl.addEventListener('input', () => queueAgentAutoSave());
    agentModelEl.addEventListener('change', () => queueAgentAutoSave(0));
    agentModelEl.addEventListener('blur', () => queueAgentAutoSave(0));
  }
  const agentKeyEl = $('agentKey');
  if (agentKeyEl) {
    agentKeyEl.addEventListener('change', () => queueAgentAutoSave(0));
    agentKeyEl.addEventListener('blur', () => queueAgentAutoSave(0));
    agentKeyEl.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); queueAgentAutoSave(0); }
    });
  }
  const btnScan = $('btnScanPlugins');
  if (btnScan) btnScan.addEventListener('click', () => scanPluginsNow());

  syncDockUI();
  syncFxUI();
  renderAiPresets();
  renderAiResults();
}

// 启动计时：排障用。打开 DevTools 或远程调试读 window.__startup 就能看到每一段耗时。
if (!window.__startup) window.__startup = [];
function markStartup(name) {
  try { window.__startup.push({ name, t: Math.round(performance.now()) }); } catch { /* ignore */ }
}

function setSplash(text, pct) {
  const st = document.getElementById('splashStatus');
  const fl = document.getElementById('splashFill');
  if (st && text) st.textContent = text;
  if (fl && Number.isFinite(pct)) fl.style.width = Math.max(0, Math.min(100, pct)) + '%';
}

function dismissSplash() {
  const el = document.getElementById('appSplash');
  if (!el || el.classList.contains('fade-out')) return;
  setSplash('准备就绪', 100);
  el.classList.add('fade-out');
  setTimeout(() => { el.classList.add('hidden'); }, 220);
}

async function init() {
  // macOS 的窗口按钮（红绿灯）会压在最左边，给标题栏让出位置
  markStartup('init');
  setSplash('正在读取本地素材库…', 18);
  sb.invoke('app:info')
    .then((info) => { document.body.classList.add('platform-' + (info.platform || 'unknown')); })
    .catch(() => {});

  // 2.9.0 分片流式加载元数据（彻底打破 V8 512MB 单字符串上限）+ 多 TB SQLite 分页自动切换
  const [metaRes, perfInfo] = await Promise.all([
    sb.invoke('library:load-meta').catch(() => null),
    sb.invoke('perf:get').catch(() => null)
  ]);
  if (perfInfo && perfInfo.ok) Object.assign(state.perf, perfInfo);
  let lib = { items: [], settings: {} };
  let useChunkedDb = !!(metaRes && metaRes.ok);
  let dbItemCount = useChunkedDb ? (Number(metaRes.itemCount) || 0) : 0;
  let dbStatsRef = useChunkedDb ? metaRes.dbStats : null;
  if (useChunkedDb) {
    lib = { ...(metaRes.kv || {}), items: [] };
  } else {
    const rawLib = await sb.invoke('library:load').catch(() => null);
    dbStatsRef = rawLib && rawLib.dbStats ? rawLib.dbStats : null;
    if (rawLib && typeof rawLib.rawJson === 'string') {
      setSplash('正在解析素材索引…', 38);
      try {
        const parsed = JSON.parse(rawLib.rawJson);
        if (parsed && Array.isArray(parsed.items)) lib = parsed;
      } catch { /* 损坏兜底空库 */ }
    } else if (rawLib && Array.isArray(rawLib.items)) {
      lib = rawLib;
    }
  }
  const megaPref = (state.perf && state.perf.megaMode) || 'auto';
  state.megaMode = useChunkedDb && (
    megaPref === 'on' || (megaPref !== 'off' && dbItemCount >= MEGA_THRESHOLD)
  );
  const savedSettings = lib.settings || {};

  if (typeof savedSettings.gainDb === 'number') state.gainDb = savedSettings.gainDb;
  if (typeof savedSettings.muted === 'boolean') state.muted = savedSettings.muted;
  if (typeof savedSettings.loop === 'boolean') state.loop = savedSettings.loop;
  if (typeof savedSettings.mono === 'boolean') state.mono = savedSettings.mono;
  if (typeof savedSettings.waveAutoGain === 'boolean') state.waveAutoGain = savedSettings.waveAutoGain;
  if (typeof savedSettings.waveHeight === 'number') {
    state.waveHeight = Math.max(108, savedSettings.waveHeight);
    dom.wavePanel.style.height = state.waveHeight + 'px';
  }
  if (Array.isArray(savedSettings.colWidths) && savedSettings.colWidths.length === COL_COUNT &&
      savedSettings.colWidths.every((w) => typeof w === 'number' && isFinite(w))) {
    state.colWidths = savedSettings.colWidths.slice();
  }

  // 效果器参数：恢复上次的设置，并接进播放链（默认是旁通的）
  if (savedSettings.fx && typeof savedSettings.fx === 'object') {
    state.fx = clampFx({ ...FX_DEFAULTS, ...savedSettings.fx });
  }
  // 采样器参数：同样是"下次打开还是上次那组旋钮"
  if (savedSettings.sampler && typeof savedSettings.sampler === 'object') {
    state.sampler = clampSampler({ ...SAMPLER_DEFAULTS, ...savedSettings.sampler });
  }
  // 贴边隐藏的偏好（真正的窗口几何由主进程按这份偏好重算）
  if (savedSettings.dock && typeof savedSettings.dock === 'object') {
    const d = savedSettings.dock;
    if (typeof d.enabled === 'boolean') state.dock.enabled = d.enabled;
    if (d.edge === 'left' || d.edge === 'right') state.dock.edge = d.edge;
    if (typeof d.width === 'number') state.dock.width = Math.max(320, Math.round(d.width));
  }
  // Agent 检索的偏好：连上接口时是否还保留本地命中
  if (savedSettings.ai && typeof savedSettings.ai === 'object') {
    if (typeof savedSettings.ai.keepLocal === 'boolean') state.ai.keepLocal = savedSettings.ai.keepLocal;
    if (typeof savedSettings.ai.offline === 'boolean') state.ai.offline = savedSettings.ai.offline;
  }
  if (typeof lib.settingsTab === 'string' && /^(general|appearance|data|ai|about)$/.test(lib.settingsTab)) {
    state.ai.settingsTab = lib.settingsTab;
  }
  // 检索记录：history（自动）/ saved（手动）两条独立列表，形状一样
  const readEntries = (arr, max) => (Array.isArray(arr) ? arr : [])
    .filter((h) => h && typeof h.q === 'string' && Array.isArray(h.results))
    .slice(0, max)
    .map((h) => ({
      id: String(h.id || ('h' + Math.random().toString(36).slice(2, 8))),
      q: h.q,
      at: Number(h.at) || Date.now(),
      mode: h.mode === 'agent' ? 'agent' : 'local',
      count: Number(h.count) || h.results.length,
      scene: typeof h.scene === 'string' ? h.scene : '',
      results: h.results
        .filter((r) => r && typeof r.path === 'string')
        .slice(0, 120)
        .map((r) => ({ path: r.path, pct: Number(r.pct) || 0, reason: typeof r.reason === 'string' ? r.reason : '' }))
    }));
  state.ai.history = readEntries(lib.aiHistory, AI_HISTORY_MAX);
  state.ai.saved = readEntries(lib.aiSaved, AI_SAVED_MAX);
  // 1.4.2 之前只有一条「手动保存」的列表，搬进「已保存」再继续用
  if (!Array.isArray(lib.aiSaved) && state.ai.history.length) {
    state.ai.saved = state.ai.history.slice(0, AI_SAVED_MAX);
    state.ai.history = [];
  }
  // 界面偏好：右侧信息栏是否自动弹、侧栏宽度
  if (savedSettings.ui && typeof savedSettings.ui === 'object') {
    if (typeof savedSettings.ui.autoInfo === 'boolean') state.autoInfo = savedSettings.ui.autoInfo;
    if (typeof savedSettings.ui.sideW === 'number' && isFinite(savedSettings.ui.sideW)) {
      state.sideW = Math.max(SIDE_MIN, Math.min(SIDE_MAX, Math.round(savedSettings.ui.sideW)));
    }
    if (typeof savedSettings.ui.sideWNarrow === 'number' && isFinite(savedSettings.ui.sideWNarrow)) {
      state.sideWNarrow = Math.max(96, Math.min(200, Math.round(savedSettings.ui.sideWNarrow)));
    }
    // 3.6.1 悬停试听改为默认关闭：仅当用户明确切换过（hoverAuditionExplicit）或显式保存为 false 时沿用，旧版默认 true 自动迁移为关闭
    if (savedSettings.ui.hoverAuditionExplicit === true) {
      state.hoverAuditionExplicit = true;
      if (typeof savedSettings.ui.hoverAudition === 'boolean') {
        state.hoverAudition = savedSettings.ui.hoverAudition;
      }
    } else {
      state.hoverAuditionExplicit = false;
      state.hoverAudition = false;
    }
    if (typeof savedSettings.ui.hoverTakeover === 'boolean') {
      state.hoverTakeover = savedSettings.ui.hoverTakeover;
    }
    if (Number.isFinite(Number(savedSettings.ui.hoverDelay))) {
      state.hoverDelay = Math.min(3, Math.max(0.1, Number(savedSettings.ui.hoverDelay)));
    }
  }
  applySideWidth();
  player.setFx(!!state.fx.enabled, state.fx);
  markStartup('settings');

  // 贴边几何先恢复：这一步只依赖存下来的偏好，不该等 5 万条素材建完索引。
  // 之前放在 init 末尾，用户看到的是「窗口先正常大小出现，过几秒才刷地贴边」。
  dockRestore();
  markStartup('dock');

  state.collections = (Array.isArray(lib.collections) ? lib.collections : [])
    .filter((c) => c && c.id && c.name)
    .map((c) => ({ id: String(c.id), name: String(c.name), createdAt: c.createdAt || Date.now() }));

  state.categories = (Array.isArray(lib.categories) ? lib.categories : [])
    .filter((c) => c && c.id && c.name)
    .map((c) => ({
      id: String(c.id),
      name: String(c.name),
      parentId: c.parentId ? String(c.parentId) : null,
      auto: c.auto ? String(c.auto) : null,
      pinned: c.pinned ? true : null,
      ...(Number.isFinite(Number(c.order)) ? { order: Number(c.order) } : {})
    }));
  // 老清单没有 parentId；顺手把悬空父级和环改回顶层，免得侧栏画不出来
  repairCategoryTree();
  ensureProcessedCategory();
  state.collapsedCats = (Array.isArray(lib.collapsedCategories) ? lib.collapsedCategories : [])
    .filter((id) => typeof id === 'string' && categoryById(id));
  state.hiddenCategoryAutos = (Array.isArray(lib.hiddenCategoryAutos) ? lib.hiddenCategoryAutos : [])
    .filter((s) => typeof s === 'string')
    .map((s) => s.toUpperCase());

  if (state.megaMode) {
    // 2.9.0 第二阶段多 TB 级 SQLite 虚拟分页启动：不把几十万~数百万条全拉进渲染内存，毫秒级首屏！
    setSplash(`正在启用多 TB SQLite 分页引擎（${dbItemCount.toLocaleString()} 条）…`, 64);
    state.megaTotal = dbItemCount;
    await refreshMegaStats();
    libraryReady = true;
    dbBaselineSynced = true;
    markStartup('items');
  } else if (useChunkedDb) {
    const CHUNK = 5000;
    let loaded = 0;
    for (let offset = 0; offset < dbItemCount; offset += CHUNK) {
      const chunkRes = await sb.invoke('library:load-chunk', { offset, limit: CHUNK }).catch(() => null);
      const arr = (chunkRes && chunkRes.ok && Array.isArray(chunkRes.items)) ? chunkRes.items : [];
      if (!arr.length) break;
      for (let i = 0; i < arr.length; i++) {
        let raw = null;
        try { raw = typeof arr[i] === 'string' ? JSON.parse(arr[i]) : arr[i]; } catch { continue; }
        const it = hydrateRawItem(raw);
        if (!it) continue;
        state.items.push(it);
        state.byPath.set(it.path, it);
      }
      loaded += arr.length;
      if (dbItemCount > CHUNK) {
        setSplash(`正在流式载入素材 ${Math.min(loaded, dbItemCount).toLocaleString()} / ${dbItemCount.toLocaleString()}…`, 34 + Math.round((loaded / Math.max(1, dbItemCount)) * 56));
        await new Promise((r) => setTimeout(r, 0));
      }
      if (!chunkRes.hasMore) break;
    }
    ensureAllCategories();
    markStartup('items');
    libraryReady = true;
  } else {
    const items = Array.isArray(lib.items) ? lib.items : [];
    const totalItems = items.length;
    const CHUNK = 5000;
    for (let offset = 0; offset < totalItems; offset += CHUNK) {
      const end = Math.min(totalItems, offset + CHUNK);
      for (let i = offset; i < end; i++) {
        const it = hydrateRawItem(items[i]);
        if (!it) continue;
        state.items.push(it);
        state.byPath.set(it.path, it);
      }
      if (totalItems > CHUNK) {
        setSplash(`正在载入素材 ${end.toLocaleString()} / ${totalItems.toLocaleString()}…`, 42 + Math.round((end / totalItems) * 48));
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    ensureAllCategories();
    markStartup('items');
    libraryReady = true;
  }

  if (!state.megaMode && dbStatsRef) {
    lastSavedItemJson.clear();
    if (state.items.length <= 6000) {
      for (let i = 0; i < state.items.length; i++) {
        const it = state.items[i];
        lastSavedItemJson.set(it.path, itemSaveSig(it));
      }
      dbBaselineSynced = true;
    } else {
      // 2.9.0 轻量短签名基线（内存仅原来的 5%，且未完成前 saveLibraryNow 仅写 pendingDirtyPaths 绝不全库重写）
      let curIdx = 0;
      const fillBaseline = () => {
        const end = Math.min(state.items.length, curIdx + 6000);
        for (; curIdx < end; curIdx++) {
          const it = state.items[curIdx];
          if (it) lastSavedItemJson.set(it.path, itemSaveSig(it));
        }
        if (curIdx < state.items.length) setTimeout(fillBaseline, 10);
        else dbBaselineSynced = true;
      };
      setTimeout(fillBaseline, 60);
    }
  }

  // 派生血缘先拉一次（只是记录，读不到就算了），再出界面，列表才能标「派生」
  await loadLineage();
  applyLineageToItems();

  computeView();
  renderSidebar();
  renderList();
  markStartup('first-paint');
  dismissSplash();

  // 2.9.0 大库温柔后台缺失巡检：避开首屏加载与播放高峰，Mega 模式下仅在空闲校验视口条目
  if (!state.megaMode) {
    setTimeout(() => { void verifyMissingInBackground(); }, state.perf.lowSpec ? 5500 : 3800);
  }

  player.setGainDb(state.gainDb);
  player.setLoop(state.loop);
  if (state.mono) player.setMono(true);
  updateTransport();

  // Wire up events
  setupColumnResize();
  // 首帧之前表头还没有布局（clientWidth 为 0），等布局出来再校正存下来的列宽
  scheduleFitColWidths();
  applyHiddenColsLayout();
  // 第一次点界面时顺手把音频设备打开，避免第一次按播放时卡一下
  window.addEventListener('pointerdown', () => player.warm(), { once: true, capture: true });
  setupKeyboard();
  setupSettingsTabs();
  setSettingsTab(state.ai.settingsTab, false);
  setupListInteraction();
  setupDropImport();
  setupDragOut();
  setupWaveInteraction();
  setupWaveResize();
  setupXyPad();

  // 贴边隐藏、Agent 检索、效果器这一套的事件
  setupDockAndPanels();
  setupSideSplitter();
  setupInfoSplitter();
  loadAgentConfig();
  loadGenConfig();
  // AI 音效库的根分类一启动就要在（没生成过也要能看到这一栏），否则分类树里要等第一次生成才冒出来
  ensureAiLibraryRoot();
  // 插上移动盘后自动找回丢失素材（每 30 秒一批，不抢磁盘）
  startMissingWatch();

  const btnImport = $('btnImport');
  if (btnImport) btnImport.addEventListener('click', (e) => openImportMenu(e.currentTarget));
  const btnInfoToggle = $('btnInfoToggle');
  if (btnInfoToggle) btnInfoToggle.addEventListener('click', () => toggleInfoPanel());
  syncInfoToggleBtn();

  // ---- 2.1.0 主题系统 / 三态窗口工作流 / 实时频谱与输出电平表 ----
  studioThemeCtl = initThemePopover({
    btnTheme: dom.btnTheme,
    sb,
    wave,
    toast
  });
  studioWinModeCtl = initWindowModeBar({
    bar: dom.winModeBar,
    sb,
    getDockEnabled: () => !!state.dock.enabled,
    setDockEnabled: (on) => dockSet({ enabled: !!on }),
    toast
  });
  studioVisCtl = initAudioVisualizers({
    player,
    waveWrap: dom.waveWrap,
    chipLiveSpec: dom.chipLiveSpec,
    meterCanvas: dom.outMeterCanvas,
    isPlaying: () => !!(state.playing && !player.paused)
  });
  studioV36Tools = createV36Tools({
    sb,
    state,
    categoryName,
    fmtSize,
    toast,
    previewPath: async (p) => {
      if (!p) return;
      let it = state.byPath.get(p);
      if (!it) {
        await hydratePathsFromDb([p]);
        it = state.byPath.get(p);
      }
      if (!it) it = makeItem({ path: p, name: baseName(p) });
      void playItem(it);
    },
    importRawFiles: async (rawFiles, opts) => {
      if (!Array.isArray(rawFiles) || !rawFiles.length) return;
      const res = addFiles(rawFiles, {
        silent: true,
        analyzeFirst: true,
        deferRender: false,
        deferSave: false,
        collectionId: opts?.collectionId || null,
        categoryId: opts?.categoryId || null,
        buildCategoryTree: !!opts?.buildCategoryTree,
        rootPaths: opts?.rootPaths || null,
        catCache: opts?.catCache || null,
        createdCatIds: opts?.createdCatIds || null
      });
      if (res.writePromise) await res.writePromise;
      if (res.promotePromise) await res.promotePromise;
      await flushDirtyDbChunk(true, { writeKv: true }).catch(() => {});
      if (state.megaMode) await refreshMegaStats({ force: true });
      computeView();
      renderSidebar();
      scheduleRender();
    },
    removePathsFromLibrary: async (paths) => {
      const set = new Set(paths || []);
      if (!set.size) return;
      if (state.megaMode) {
        const list = [...set];
        for (let i = 0; i < list.length; i += 2000) {
          await sb.invoke('library:save-delta', { upserts: [], deletes: list.slice(i, i + 2000), kv: null, allowEmpty: true });
        }
        evictMegaCachedItems((_it, p) => set.has(p));
        await refreshMegaStats({ force: true });
        clearMegaPageCache();
        computeView();
        renderSidebar();
        scheduleRender();
      } else {
        for (const p of set) {
          state.byPath.delete(p);
          pendingDirtyPaths.delete(p);
          pendingDirtyItems.delete(p);
          pendingDeletedPaths.add(p);
          state.selection.delete(p);
        }
        state.items = state.items.filter((it) => it && !set.has(it.path));
        if (state.currentPath && set.has(state.currentPath)) {
          player.stop();
          state.currentPath = null;
          state.playing = false;
          updateWavePanel();
          updateTransport();
        }
        computeView();
        renderSidebar();
        scheduleRender();
        scheduleSave();
      }
    },
    reloadAfterCatalogImport: async (res) => {
      if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
      saveDeferredAt = 0;
      if (Array.isArray(res?.categories)) {
        state.categories = res.categories
          .filter((c) => c && c.id && c.name)
          .map((c) => ({
            id: String(c.id),
            name: String(c.name),
            parentId: c.parentId ? String(c.parentId) : null,
            auto: c.auto ? String(c.auto) : null,
            pinned: c.pinned ? true : null,
            ...(Number.isFinite(Number(c.order)) ? { order: Number(c.order) } : {})
          }));
      }
      if (Array.isArray(res?.collections)) {
        state.collections = res.collections
          .filter((c) => c && c.id && c.name)
          .map((c) => ({ id: String(c.id), name: String(c.name), createdAt: c.createdAt || Date.now() }));
      }
      if (Array.isArray(res?.aiHistory)) {
        state.ai.history = res.aiHistory
          .filter((h) => h && typeof h.q === 'string' && Array.isArray(h.results))
          .slice(0, AI_HISTORY_MAX);
      }
      if (Array.isArray(res?.aiSaved)) {
        state.ai.saved = res.aiSaved
          .filter((h) => h && typeof h.q === 'string' && Array.isArray(h.results))
          .slice(0, AI_SAVED_MAX);
      }
      repairCategoryTree();
      ensureProcessedCategory();

      pendingDirtyPaths.clear();
      pendingDirtyItems.clear();
      pendingDeletedPaths.clear();
      lastSavedItemJson.clear();
      kvCategoriesDirty = false;

      const total = Number(res?.total) || 0;
      if (total >= MEGA_THRESHOLD || state.megaMode) {
        state.megaMode = true;
        state.megaTotal = total;
        state.items = [];
        state.byPath.clear();
        clearMegaPageCache();
        await refreshMegaStats({ force: true });
        dbBaselineSynced = true;
      } else {
        // 3.6.2 修复：library:load 返回的是 { rawJson } 而非 { items }，改用分片流式 load-chunk（兼容 rawJson 兜底），彻底解决换机载入后全是空分类
        state.items = [];
        state.byPath.clear();
        const CHUNK = 5000;
        let loadedCount = 0;
        for (let offset = 0; offset < Math.max(total, CHUNK); offset += CHUNK) {
          const chunkRes = await sb.invoke('library:load-chunk', { offset, limit: CHUNK }).catch(() => null);
          const arr = (chunkRes && chunkRes.ok && Array.isArray(chunkRes.items)) ? chunkRes.items : [];
          if (!arr.length) break;
          for (let i = 0; i < arr.length; i++) {
            let raw = null;
            try { raw = typeof arr[i] === 'string' ? JSON.parse(arr[i]) : arr[i]; } catch { continue; }
            const it = hydrateRawItem(raw);
            if (!it) continue;
            state.items.push(it);
            state.byPath.set(it.path, it);
            lastSavedItemJson.set(it.path, itemSaveSig(it));
          }
          loadedCount += arr.length;
          if (!chunkRes.hasMore) break;
        }
        // 兜底：若分片读取异常但 total > 0，解析 library:load 的 rawJson
        if (loadedCount === 0 && total > 0) {
          const loaded = await sb.invoke('library:load').catch(() => null);
          let fallbackItems = null;
          if (loaded && Array.isArray(loaded.items)) fallbackItems = loaded.items;
          else if (loaded && typeof loaded.rawJson === 'string') {
            try {
              const parsed = JSON.parse(loaded.rawJson);
              if (parsed && Array.isArray(parsed.items)) fallbackItems = parsed.items;
            } catch { /* ignore */ }
          }
          if (Array.isArray(fallbackItems)) {
            for (const raw of fallbackItems) {
              const it = hydrateRawItem(raw);
              if (!it) continue;
              state.items.push(it);
              state.byPath.set(it.path, it);
              lastSavedItemJson.set(it.path, itemSaveSig(it));
            }
          }
        }
        ensureAllCategories();
        dbBaselineSynced = true;
      }
      emptyByUser = false;
      libraryReady = true;
      state.filter = { type: 'all', value: null };
      computeView();
      renderSidebar();
      scheduleRender();
      scheduleStats();
    },
    pruneEmptyCategories: async (createdCatIds) => {
      if (!createdCatIds || !createdCatIds.size) return;
      if (state.megaMode) await refreshMegaStats({ force: true });
      const pruned = pruneEmptyCreatedCategories(createdCatIds);
      if (pruned > 0) {
        await flushDirtyDbChunk(true, { writeKv: true }).catch(() => {});
        if (state.megaMode) await refreshMegaStats({ force: true });
        renderSidebar();
      }
    }
  });

  // 3.6.0 设置页：重复音频策略 & 硬盘便携记录控件绑定
  const dedupeSel = $('v36DedupeModeSel');
  if (dedupeSel) {
    dedupeSel.value = studioV36Tools.getDedupeMode();
    dedupeSel.addEventListener('change', () => {
      studioV36Tools.setDedupeMode(dedupeSel.value);
      toast('已更新导入查重策略');
    });
  }
  const btnScanDupes = $('btnV36ScanDupes');
  if (btnScanDupes) btnScanDupes.addEventListener('click', () => studioV36Tools.openLibraryDedupeModal());
  const chkCatAuto = $('chkV36CatalogAuto');
  if (chkCatAuto) {
    chkCatAuto.checked = studioV36Tools.getCatalogAutoSave();
    chkCatAuto.addEventListener('change', () => studioV36Tools.setCatalogAutoSave(chkCatAuto.checked));
  }
  const btnCatMgr = $('btnV36CatalogMgr');
  if (btnCatMgr) btnCatMgr.addEventListener('click', () => studioV36Tools.openCatalogModal());

  let _lastImportMegaStatsAt = 0;
  studioImportMgr = createImportManager({
    sb,
    state,
    onImportStart: (targets, opts) => {
      if (studioV36Tools) studioV36Tools.beginImportSession(targets, opts);
    },
    onImportComplete: (summary) => {
      if (studioV36Tools) void studioV36Tools.onImportFinished(summary);
    },
    addFilesChunk: async (chunk, opts) => {
      let toAdd = chunk;
      let heldDupes = 0;
      let autoSkipped = 0;
      if (studioV36Tools) {
        const filtered = await studioV36Tools.filterImportChunk(chunk, opts);
        toAdd = filtered.pass;
        heldDupes = filtered.heldCount || 0;
        autoSkipped = filtered.autoSkipped || 0;
      }
      if (!toAdd.length) {
        return { added: 0, skipped: autoSkipped, rebound: 0, heldDupes, fresh: [], streamedToDb: state.megaMode };
      }
      const res = addFiles(toAdd, {
        silent: true,
        analyzeFirst: false,
        deferRender: true,
        deferSave: true,
        collectionId: opts.collectionId,
        categoryId: opts.categoryId,
        buildCategoryTree: opts.buildCategoryTree,
        rootPaths: opts.rootPaths,
        catCache: opts.catCache,
        createdCatIds: opts.createdCatIds
      });
      if (res.writePromise) {
        const wr = await res.writePromise;
        if (wr && wr.ok) {
          res.added = wr.added;
          res.skipped = wr.skipped;
          res.rebound = wr.rebound || 0;
        }
      }
      res.skipped = (res.skipped || 0) + autoSkipped;
      res.heldDupes = heldDupes;
      if (res.promotePromise) {
        await res.promotePromise;
      }
      return res;
    },
    flushView: async (opts = {}) => {
      const isFinal = !!(opts && opts.final);
      const isInitial = !!(opts && opts.initial);
      const createdCatIds = opts && opts.createdCatIds;
      if (state.megaMode) {
        const now = performance.now();
        if (isFinal) {
          await refreshMegaStats({ force: true });
          if (createdCatIds && createdCatIds.size) {
            const pruned = pruneEmptyCreatedCategories(createdCatIds);
            if (pruned > 0) {
              await flushDirtyDbChunk(true, { writeKv: true }).catch(() => {});
              await refreshMegaStats({ force: true });
            }
          }
          computeView();
          renderSidebar();
          scheduleRender();
        } else {
          if (isInitial || (now - _lastImportMegaStatsAt >= 1800)) {
            _lastImportMegaStatsAt = now;
            void refreshMegaStats();
          }
          if (isInitial || !state.view || state.view.length < 40) {
            computeView();
          }
          scheduleRender();
        }
      } else {
        if (isFinal && createdCatIds && createdCatIds.size) {
          const pruned = pruneEmptyCreatedCategories(createdCatIds);
          if (pruned > 0) scheduleSave();
        }
        computeView();
        renderSidebar();
        scheduleRender();
      }
      if (studioWorkflowCtl) studioWorkflowCtl.refreshSmarts();
    },
    flushDbChunk: async (drainAll) => {
      const r = await flushDirtyDbChunk(drainAll, { writeKv: !!drainAll });
      if (drainAll && studioSpectralCtl && (state.megaMode ? state.megaTotal > 0 : state.items.length > 0)) {
        studioSpectralCtl.scheduleIdleIndex(null, 2400);
      }
      return r;
    },
    isPlaybackBusy: () => !!(state.loading || peaksInflight.size > 0),
    probeBatch: async (items) => {
      const need = items.filter((it) => it && it.analysis !== 'ready');
      if (!need.length) return items.map(() => true);
      const resList = await sb.invoke('audio:probe-batch', need.map((it) => it.path));
      const byPath = new Map();
      for (let i = 0; i < need.length; i++) byPath.set(need[i].path, resList && resList[i]);
      const out = items.map((it) => {
        if (!it || it.analysis === 'ready') return true;
        const res = byPath.get(it.path);
        analysisSet.delete(it.path);
        if (!res || res.ok === false) {
          if (res && res.reason === 'timeout') {
            it.analysis = 'idle';
            return true;
          }
          it.analysis = 'failed';
          if (res && res.reason === 'missing') it.missing = true;
          if (res && res.meta) it.meta = { ...(it.meta || {}), ...res.meta };
          if (res && res.reason && res.reason !== 'missing') it.playable = false;
          return false;
        }
        it.meta = { ...(it.meta || {}), ...(res.meta || {}) };
        if (res.meta && res.meta.size) it.size = res.meta.size;
        if (res.meta && res.meta.mtimeMs) it.mtimeMs = res.meta.mtimeMs;
        if (res.meta && res.meta.audioSig) it.audioSig = res.meta.audioSig;
        if (res.playPath && res.playPath !== it.path) {
          it.transcodePath = res.playPath;
          if (!isUserRenderedPath(it, it.playPath)) it.playPath = res.playPath;
        }
        it.needsTranscode = !!res.needsTranscode || /\.(aif|aiff|aifc)$/i.test(it.path || '');
        it.analysis = 'ready';
        rebuildHaystack(it);
        pendingDirtyItems.set(it.path, it);
        pendingDirtyPaths.add(it.path);
        if (state.currentPath === it.path) ensurePeaks(it);
        return true;
      });
      scheduleRender();
      scheduleStats();
      return out;
    },
    probeItem: async (it) => {
      if (!it || it.analysis === 'ready') return true;
      await runAnalysis(it);
      return it.analysis === 'ready';
    },
    onImportStateChange: (importing) => {
      if (importing && studioSpectralCtl && typeof studioSpectralCtl.cancelIndex === 'function') {
        studioSpectralCtl.cancelIndex();
      }
    },
    toolbox: {
      tr,
      fmtSize,
      isAlwaysVisible: () => !!state.orbAlways,
      setAlwaysVisible: (on) => setOrbAlways(on),
      importFolder: () => importViaDialog('folder'),
      backupNow: () => createBackupNow(),
      clearCache: () => clearCacheNow(),
      getCacheSize: () => sb.invoke('cache:size').catch(() => 0),
      getLibraryCount: () => (state.megaMode ? state.megaTotal : state.items.length),
      getCurrentItem: () => state.byPath.get(state.currentPath) || null,
      getFxPresets: () => [...FX_PRESETS.map((p) => ({ id: p.id, name: p.name, user: false })), ...fxUserPresets.map((p) => ({ id: p.id, name: p.name, user: true }))],
      getActiveFxPresetId: () => ($('fxPreset') ? $('fxPreset').value : ''),
      applyFxPreset: (id) => {
        if (!id) { if (state.fx.enabled) fxBypass(); return; }
        applyFxPreset(id);
      },
      toggleFxBypass: () => fxBypass(),
      openFxPanel: () => toggleFxPanel(),
      isFxOn: () => !!state.fx.enabled,
      isSkipSilence: () => !!state.skipSilence,
      toggleSkipSilence: () => toggleSkipSilence(),
      cycleFade: () => cycleQuickFade(),
      hasCurrentFade: () => {
        const cur = state.byPath.get(state.currentPath);
        return !!(cur && hasFade(cur.fade));
      },
      getCurrentPitchSt: () => {
        const cur = state.byPath.get(state.currentPath);
        return clampPitchSt(cur ? cur.pitchSt : 0);
      },
      resetPitch: () => setCurrentPitchSt(0, { announce: true }),
      openPitchPop: () => togglePitchPop(true),
      getPerf: () => ({ ...state.perf }),
      setPerf: (patch) => updatePerfSetting(patch),
      getSpectralStats: () => sb.invoke('spectral:stats').catch(() => ({ indexed: 0, total: state.megaMode ? state.megaTotal : state.items.length })),
      isSpectralIndexing: () => !!(studioSpectralCtl && studioSpectralCtl.isIndexing && studioSpectralCtl.isIndexing())
    },
    toast
  });
  studioAppearCtl = initAppearanceCustomizer({
    wave,
    onDensityChange: () => { scheduleRender(); },
    toast
  });
  studioAudioOutCtl = initAudioOutput({
    player,
    getSamplerCtx: () => samplerUi.ctx,
    toast,
    closeOtherDrawers,
    onLangChange,
    sb
  });

  // 3.3.0 游戏式非阻塞热更新卡片控制器（GitHub Releases，启动 6 秒后静默检查）
  const hotUpdateCtl = (() => {
    const card = $('updateCard');
    const titleEl = $('updateCardTitle');
    const sizeEl = $('updateCardSize');
    const descEl = $('updateCardDesc');
    const barEl = $('updateCardBar');
    const fillEl = $('updateCardFill');
    const btnGo = $('updateCardGo');
    const btnIgnore = $('updateCardIgnore');
    const btnClose = $('updateCardClose');
    const IGNORE_KEY = 'sbIgnoredUpdateVerV1';
    let info = null;
    let stateMode = 'idle'; // idle | available | downloading | ready

    const hide = () => { if (card) card.classList.add('hidden'); };
    const show = (nextInfo) => {
      if (!card || !nextInfo) return;
      info = nextInfo;
      stateMode = 'available';
      if (titleEl) titleEl.textContent = `${tr('✦ 发现新版本')} v${info.latest}`;
      if (sizeEl) sizeEl.textContent = info.patchSize > 0 ? `${(info.patchSize / 1048576).toFixed(1)} MB` : '';
      if (descEl) {
        descEl.textContent = info.canHotUpdate && info.patchUrl
          ? tr('点击立即增量热更新，仅下载约 2~3 MB，保留全部数据与设置。')
          : tr('发现新版本，点击前往 GitHub Releases 获取安装包。');
      }
      if (barEl) barEl.classList.add('hidden');
      if (fillEl) fillEl.style.width = '0%';
      if (btnGo) {
        btnGo.disabled = false;
        btnGo.textContent = (info.canHotUpdate && info.patchUrl) ? tr('立即热更新') : tr('前往下载');
      }
      card.classList.remove('hidden');
    };

    if (sb && typeof sb.on === 'function') {
      sb.on('update:progress', (p) => {
        if (!p || !barEl || !fillEl) return;
        barEl.classList.remove('hidden');
        fillEl.style.width = `${Math.max(0, Math.min(100, Number(p.pct) || 0))}%`;
        const srcTag = p.source ? ` · ${tr(p.source)}` : '';
        if (descEl && p.phase === 'downloading') descEl.textContent = `${tr('正在下载热更新包…')} ${p.pct || 0}%${srcTag}`;
        else if (descEl && p.phase === 'fallback') descEl.textContent = tr(`当前线路不可用，自动切换至 ${p.source || ''}…`);
        else if (descEl && p.phase === 'extracting') descEl.textContent = tr('校验通过，正在解压准备…');
      });
    }

    if (btnClose) btnClose.addEventListener('click', hide);
    if (btnIgnore) {
      btnIgnore.addEventListener('click', () => {
        if (info && info.latest) {
          try { localStorage.setItem(IGNORE_KEY, info.latest); } catch { /* ignore */ }
        }
        hide();
      });
    }
    if (btnGo) {
      btnGo.addEventListener('click', async () => {
        if (!info) return;
        if (stateMode === 'ready') {
          btnGo.disabled = true;
          const ar = await sb.invoke('update:apply').catch((e) => ({ ok: false, error: String(e) }));
          if (!ar || !ar.ok) {
            btnGo.disabled = false;
            toast(tr('重启更新失败：') + (ar?.error || ''));
          }
          return;
        }
        if (!info.canHotUpdate || !info.patchUrl) {
          void sb.invoke('app:open-repo', 'releases');
          hide();
          return;
        }
        stateMode = 'downloading';
        btnGo.disabled = true;
        btnGo.textContent = tr('下载中…');
        if (barEl) barEl.classList.remove('hidden');
        const dr = await sb.invoke('update:download', {
          patchUrl: info.patchUrl,
          version: info.latest,
          patchSize: info.patchSize,
          expectedSha256: info.expectedSha256,
          preferredSourceId: info.sourceId || ''
        }).catch((e) => ({ ok: false, error: String(e) }));
        if (dr && dr.ok) {
          stateMode = 'ready';
          if (fillEl) fillEl.style.width = '100%';
          if (descEl) descEl.textContent = tr('热更新包已校验就绪，点击下方按钮 2 秒重启生效。');
          btnGo.disabled = false;
          btnGo.textContent = tr('立即重启生效');
        } else {
          stateMode = 'available';
          btnGo.disabled = false;
          btnGo.textContent = tr('重试热更新');
          if (descEl) descEl.textContent = `${tr('下载失败')}：${tr(dr?.error || '')}`;
        }
      });
    }

    const checkNow = async ({ silent = true } = {}) => {
      const r = await sb.invoke('update:check').catch(() => null);
      if (!r || !r.ok || !r.hasUpdate) return r;
      let ignored = '';
      try { ignored = localStorage.getItem(IGNORE_KEY) || ''; } catch { /* ignore */ }
      if (silent && ignored && ignored === r.latest) return r;
      show(r);
      return r;
    };

    setTimeout(() => { void checkNow({ silent: true }); }, 6000);
    return { checkNow, show, hide, getState: () => ({ stateMode, visible: !!(card && !card.classList.contains('hidden')), info }) };
  })();
  window.__sbHotUpdate = hotUpdateCtl;
  studioIconCtl = initIconSkinSwitcher({
    sb,
    toast,
    onSkinChange: (parts) => {
      if (studioAppearCtl && parts && parts.color) studioAppearCtl.syncFromIconColor(parts.color);
    }
  });
  if (studioIconCtl && studioAppearCtl) {
    studioAppearCtl.syncFromIconColor(studioIconCtl.getParts().color);
  }
  const startDragOutPaths = async (paths, e) => {
    if (e) e.preventDefault();
    const clean = (paths || []).filter(Boolean);
    if (!clean.length) return;
    if (state.megaMode) await hydratePathsFromDb(clean);
    dragOutActive = true;
    dragOutGuardUntil = Infinity;
    cancelHoverPreview(true);
    if (state.playing) { player.pause(); state.playing = false; updateTransport(); scheduleRender(); }
    toast(clean.length > 1 ? `正在准备 ${clean.length} 条收集篮音频拖入 DAW…` : '正在准备拖出的文件…', 1800);
    try {
      const files = [];
      for (const p of clean) {
        const it = state.byPath.get(p);
        if (it) {
          const got = await ensureDragFile(it).catch(() => null);
          if (got && got.path && !files.includes(got.path)) files.push(got.path);
        } else if (!files.includes(p)) {
          files.push(p);
        }
      }
      if (!files.length) { toast('收集篮中没有可拖出的有效文件'); return; }
      await Promise.race([
        sb.invoke('drag:start', { files }),
        new Promise((resolve) => setTimeout(resolve, 90000))
      ]);
    } finally {
      dragOutActive = false;
      dragOutGuardUntil = Date.now() + 800;
      dom.dropOverlay.classList.remove('active');
    }
  };

  studioWorkflowCtl = initWorkflowStudio({
    sb,
    state,
    getSelectedItems: () => [...state.selection].map((p) => state.byPath.get(p)).filter(Boolean),
    playItem,
    startDragOut,
    startDragOutPaths,
    hydratePaths: hydratePathsFromDb,
    aiAssignUcs: aiClassifyItemsUcs,
    onOpen: () => closeOtherDrawers('basket'),
    applySmartRule: (rule, name) => {
      if (dom.search) {
        dom.search.value = rule?.query || '';
        state.search = dom.search.value;
        if (dom.searchClear) dom.searchClear.classList.toggle('hidden', !state.search);
      }
      state.advFilter = normalizeAdvFilter(rule?.advFilter || (rule?.format && rule.format !== 'all' ? { format: rule.format } : {}));
      syncAdvFilterUi();
      computeView();
      renderSidebar();
      renderList();
      toast(`已切换到智能集合「${name}」`);
    },
    getCurrentRule: () => ({ query: state.search || '', format: state.advFilter.format || 'all', advFilter: { ...state.advFilter } }),
    toast
  });

  studioSpectralCtl = initSpectralStudio({
    sb,
    state,
    dom,
    selectItem,
    startDragOut,
    hydratePaths: hydratePathsFromDb,
    addToBasket: (items) => studioWorkflowCtl && studioWorkflowCtl.addItems(items),
    openAiWithSpectral: (target) => openAiWithRefTrack(target, { autoRun: true }),
    canAutoIndex: () => !!(state.perf && state.perf.autoSpectral) && !(studioImportMgr && studioImportMgr.isImporting()),
    getBatchLimit: () => (state.perf && state.perf.lowSpec ? 150 : 600),
    fmtDur,
    fmtTC,
    toast
  });

  studioUcsHubCtl = initUcsHub({
    sb,
    state,
    getSelectedItems: () => [...state.selection].map((p) => state.byPath.get(p)).filter(Boolean),
    getBasketItems: () => (studioWorkflowCtl ? studioWorkflowCtl.getBasket().map((b) => state.byPath.get(b.path)).filter(Boolean) : []),
    playItem,
    gatherByPrompt: (q, opts) => aiGatherMatchingTracks(q, opts),
    aiAssignUcs: aiClassifyItemsUcs,
    onOpen: () => closeOtherDrawers('ucsHub'),
    toast
  });
  const btnUcsHub = $('btnUcsHub');
  if (btnUcsHub) btnUcsHub.addEventListener('click', () => {
    if (studioUcsHubCtl) studioUcsHubCtl.open();
  });

  // 2.1.10 AI 检索结果页 → 一键送进「UCS 整理导出」/「全部加收集篮」
  const btnAiToUcs = $('aiToUcsHub');
  if (btnAiToUcs) btnAiToUcs.addEventListener('click', () => {
    const items = (state.ai.results || []).map((r) => r.item).filter((it) => it && !it.missing);
    if (!items.length) { toast('当前没有可整理的检索结果'); return; }
    if (studioUcsHubCtl) {
      studioUcsHubCtl.open({ items, label: `已从 AI 检索载入 ${items.length} 条结果，可直接一键安全导出` });
      toast(`已将 ${items.length} 条 AI 检索结果送入「UCS 整理」工作台`);
    }
  });
  const btnAiToBasket = $('aiToBasket');
  if (btnAiToBasket) btnAiToBasket.addEventListener('click', () => {
    const items = (state.ai.results || []).map((r) => r.item).filter((it) => it && !it.missing);
    if (!items.length) { toast('当前没有可加入的检索结果'); return; }
    if (studioWorkflowCtl) studioWorkflowCtl.addItems(items);
  });

  // 2.1.10 跨版本共享外观配置自动继承 + 手动导出/导入个性配置（绝不含密钥与大库）
  const PREF_KEYS = ['sbStudioTheme', 'sbAppearanceV1', 'sbIconSkinV2', 'sbUcsHubPrefV1', 'sbUcsExportPrefV2', 'sbSmartColsV1', 'sbInfoW', 'sbHiddenColsV1', 'sbInfoHiddenSecV1', 'sbSidecarSyncV1', 'sbLangV1', 'sbSkipSilenceV1', 'sbOrbAlwaysV1', AUDIO_OUT_KEY];
  const collectUiPrefs = () => {
    const out = {};
    for (const k of PREF_KEYS) {
      try { const v = localStorage.getItem(k); if (v !== null) out[k] = v; } catch { /* ignore */ }
    }
    return out;
  };
  const applyUiPrefs = (prefs, { silent = false } = {}) => {
    if (!prefs || typeof prefs !== 'object') return false;
    let applied = 0;
    for (const k of PREF_KEYS) {
      if (typeof prefs[k] === 'string') {
        try { localStorage.setItem(k, prefs[k]); applied++; } catch { /* ignore */ }
      }
    }
    if (!applied) return false;
    try {
      if (prefs.sbStudioTheme && studioThemeCtl) studioThemeCtl.setTheme(prefs.sbStudioTheme);
      if (prefs.sbIconSkinV2 && studioIconCtl) studioIconCtl.setSkin(prefs.sbIconSkinV2, true);
      if (prefs.sbAppearanceV1 && studioAppearCtl) studioAppearCtl.setOption(JSON.parse(prefs.sbAppearanceV1));
      if (prefs.sbInfoW) document.documentElement.style.setProperty('--info-w', Math.max(260, Math.min(560, Number(prefs.sbInfoW) || 344)) + 'px');
      if (prefs.sbLangV1) setLang(prefs.sbLangV1);
    } catch { /* ignore */ }
    if (!silent) toast(`已导入个性配置（${applied} 项外观与规则设置）`);
    return true;
  };
  // 首次在全新便携版本启动时，若本机共享区有外观配置则自动继承
  if (!localStorage.getItem('sbStudioTheme') && !localStorage.getItem('sbAppearanceV1')) {
    sb.invoke('prefs:load-shared').then((r) => {
      if (r && r.ok && r.prefs && r.prefs.prefs) applyUiPrefs(r.prefs.prefs, { silent: true });
    }).catch(() => {});
  }
  window.addEventListener('beforeunload', () => {
    try { sb.invoke('prefs:save-shared', collectUiPrefs()); } catch { /* ignore */ }
  });
  const btnPrefsExport = $('btnPrefsExport');
  if (btnPrefsExport) btnPrefsExport.addEventListener('click', async () => {
    const r = await sb.invoke('prefs:export-file', collectUiPrefs()).catch(() => null);
    if (r && r.ok) toast('已导出个性配置 JSON（不含密钥与音频库）');
    else if (r && !r.canceled) toast('导出失败：' + (r.error || '未知错误'));
  });
  const btnPrefsImport = $('btnPrefsImport');
  if (btnPrefsImport) btnPrefsImport.addEventListener('click', async () => {
    const r = await sb.invoke('prefs:import-file').catch(() => null);
    if (r && r.ok && r.prefs) {
      applyUiPrefs(r.prefs);
      sb.invoke('prefs:save-shared', collectUiPrefs()).catch(() => {});
    } else if (r && !r.canceled) toast('导入失败：' + (r.error || '格式无效'));
  });

  // 2.6.0 / 3.6.0 后台静默听感学习：推迟到启动空闲 12s 后温和启动，且用户滚屏/点播时主进程即时让出磁盘
  setTimeout(() => {
    const hasItems = state.megaMode ? ((state.megaStats && state.megaStats.total > 0) || state.megaTotal > 0) : state.items.length > 0;
    if (studioSpectralCtl && hasItems && state.perf.autoSpectral && !(studioImportMgr && studioImportMgr.isImporting())) {
      studioSpectralCtl.scheduleIdleIndex(null, state.perf.lowSpec ? 8000 : 4000);
    }
  }, state.perf.lowSpec ? 10000 : 8000);

  initUcsEngine(sb).then((meta) => {
    if (studioWorkflowCtl) studioWorkflowCtl.refreshUcs();
    const el = $('ucsTableStats');
    if (el && meta) el.textContent = `当前表：${meta.source}（v${meta.version} · ${meta.count} 条官方 CatID）`;
  });

  // 播放条封面：单击直达检查器，双击查看同专辑声音
  const npWrap = $('npArtWrap');
  if (npWrap) {
    let npClickTimer = null;
    npWrap.addEventListener('click', () => {
      if (npClickTimer) clearTimeout(npClickTimer);
      npClickTimer = setTimeout(() => {
        npClickTimer = null;
        const cur = state.byPath.get(state.currentPath);
        if (cur) openInfoPanel(cur);
      }, 220);
    });
    npWrap.addEventListener('dblclick', (e) => {
      e.preventDefault();
      if (npClickTimer) { clearTimeout(npClickTimer); npClickTimer = null; }
      const cur = state.byPath.get(state.currentPath);
      if (cur) filterBySameAlbum(cur);
    });
  }
  const btnAlbumClear = $('btnAlbumClear');
  if (btnAlbumClear) btnAlbumClear.addEventListener('click', () => {
    state.filter = { type: 'all' };
    computeView();
    renderSidebar();
    scheduleRender();
  });

  // SQLite 引擎 + 频谱索引 + UCS 分类表状态与维护按钮
  const refreshDbStats = async () => {
    const el = $('dbEngineStats');
    if (el) {
      const [st, sp] = await Promise.all([
        sb.invoke('db:stats').catch(() => null),
        sb.invoke('spectral:stats').catch(() => null)
      ]);
      if (st && st.ok) {
        const mb = ((st.dbBytes + (st.walBytes || 0)) / 1048576).toFixed(2);
        const spTxt = sp && sp.ok ? ` · 频谱指纹 ${sp.indexed.toLocaleString()} 条` : '';
        el.textContent = `引擎：SQLite WAL + FTS5 · 素材 ${st.itemCount.toLocaleString()} 条${spTxt} · 体积 ${mb} MB`;
      }
    }
    const uEl = $('ucsTableStats');
    if (uEl) {
      const m = getUcsMeta();
      uEl.textContent = `当前表：${m.source}（v${m.version} · ${m.count} 条官方 CatID）`;
    }
  };
  const btnSettingsEl = $('btnSettings');
  if (btnSettingsEl) btnSettingsEl.addEventListener('click', () => void refreshDbStats());
  const btnDbVacuum = $('btnDbVacuum');
  if (btnDbVacuum) btnDbVacuum.addEventListener('click', async () => {
    const r = await sb.invoke('db:vacuum').catch(() => null);
    if (r && r.ok) { await refreshDbStats(); toast('SQLite 数据库压缩优化完成'); }
  });
  const btnDbExportJson = $('btnDbExportJson');
  if (btnDbExportJson) btnDbExportJson.addEventListener('click', async () => {
    const r = await sb.invoke('db:export-json').catch(() => null);
    if (r && r.ok) toast(`已流式导出 JSON 备份（${r.itemCount} 条）`);
  });
  // 2.9.0 多 TB 分页引擎与缓存上限设置联动
  const megaSel = $('megaModeSel');
  if (megaSel) {
    megaSel.value = (state.perf && state.perf.megaMode) || 'auto';
    megaSel.addEventListener('change', async () => {
      const r = await sb.invoke('perf:set', { megaMode: megaSel.value }).catch(() => null);
      if (r && r.ok) Object.assign(state.perf, r);
      toast('已保存超大库分页模式，重启软件后立即生效', 3200);
    });
  }
  const cacheMaxSel = $('cacheMaxSel');
  if (cacheMaxSel) {
    cacheMaxSel.value = String((state.perf && state.perf.cacheMaxMB) || 2048);
    cacheMaxSel.addEventListener('change', async () => {
      const mb = Number(cacheMaxSel.value) || 2048;
      const r = await sb.invoke('perf:set', { cacheMaxMB: mb }).catch(() => null);
      if (r && r.ok) Object.assign(state.perf, r);
      const pr = await sb.invoke('cache:prune', mb).catch(() => null);
      toast(`缓存上限已设为 ${mb >= 1024 ? (mb / 1024) + ' GB' : mb + ' MB'}${pr && pr.removed ? `（已自动回收 ${pr.removed} 个旧缓存）` : ''}`, 2800);
    });
  }
  const btnSpecIndexAll = $('btnSpecIndexAll');
  if (btnSpecIndexAll) btnSpecIndexAll.addEventListener('click', async () => {
    if (!studioSpectralCtl) return;
    if (state.megaMode) {
      const r = await sb.invoke('library:unindexed-spectral', 5000).catch(() => null);
      const paths = (r && r.ok && Array.isArray(r.paths)) ? r.paths : [];
      studioSpectralCtl.startIndex(paths, '全库');
    } else {
      studioSpectralCtl.startIndex(state.items.map((x) => x.path), '全库');
    }
  });
  const btnUcsImport = $('btnUcsImport');
  if (btnUcsImport) btnUcsImport.addEventListener('click', async () => {
    const r = await sb.invoke('ucs:import-table').catch(() => null);
    if (r && r.ok && r.table) {
      loadUcsData(r.table);
      if (studioWorkflowCtl) studioWorkflowCtl.refreshUcs();
      await refreshDbStats();
      toast(`已导入自定义 UCS 表：${r.table.count} 条 CatID`);
    } else if (r && !r.canceled) toast('导入失败：' + (r.error || '格式不兼容'));
  });
  const btnUcsReset = $('btnUcsReset');
  if (btnUcsReset) btnUcsReset.addEventListener('click', async () => {
    const r = await sb.invoke('ucs:reset-table').catch(() => null);
    if (r && r.ok && r.table) {
      loadUcsData(r.table);
      if (studioWorkflowCtl) studioWorkflowCtl.refreshUcs();
      await refreshDbStats();
      toast(`已恢复内置 UCS v${r.table.version} 官方表（${r.table.count} 条）`);
    }
  });
  void refreshDbStats();

  // 快捷键 B：快速把当前选中音效加入 Sound Basket 收集篮
  window.addEventListener('keydown', (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (typeof samplerUi !== 'undefined' && samplerUi && samplerUi.open) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || e.target?.isContentEditable) return;
    if (e.key === 'b' || e.key === 'B') {
      if (studioWorkflowCtl) studioWorkflowCtl.addSelected();
    }
  });

  if (dom.search && dom.searchKbd) {
    const syncKbd = () => dom.searchKbd.classList.toggle('hidden', !!dom.search.value || document.activeElement === dom.search);
    dom.search.addEventListener('focus', syncKbd);
    dom.search.addEventListener('blur', syncKbd);
    dom.search.addEventListener('input', syncKbd);
    syncKbd();
  }

  // 2.1.8 顶栏搜索框一键直达 AI 检索（点「✦ AI」或 Shift+回车，不用重打字）
  const launchTopSearchToAi = () => {
    const q = dom.search ? dom.search.value.trim() : '';
    openAiPanel();
    setAiTab('search');
    const aiInput = $('aiQuery');
    if (aiInput && q) aiInput.value = q;
    if (q || state.ai.spectralRefPath) void runAiSearch();
    else if (aiInput) aiInput.focus();
  };
  const btnSearchToAi = $('btnSearchToAi');
  if (btnSearchToAi) btnSearchToAi.addEventListener('click', launchTopSearchToAi);
  if (dom.search) {
    dom.search.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && e.shiftKey) { e.preventDefault(); launchTopSearchToAi(); }
    });
  }

  // 2.1.8 / 3.2.0 AI 面板模式同步（顶部双引擎切换卡 + 仅云端显示标准/深度细分 + 离线自动藏模型栏）
  const aiModeSeg = $('aiModeSeg');
  const aiEngineSwitch = $('aiEngineSwitch');
  const aiModelBar = $('aiModelBar');
  let lastCloudMode = 'smart';
  if (aiModeSeg || aiEngineSwitch) {
    const syncAiMode = (mode) => {
      const isOff = mode === 'offline';
      if (!isOff) lastCloudMode = mode === 'deep' ? 'deep' : 'smart';
      const deepEl = $('aiDeep'), offEl = $('aiOffline'), keepEl = $('aiKeepLocal');
      if (deepEl) deepEl.checked = mode === 'deep';
      if (offEl) offEl.checked = isOff;
      state.ai.offline = isOff;
      if (keepEl) keepEl.checked = false;
      state.ai.keepLocal = false;
      if (aiModeSeg) {
        aiModeSeg.classList.toggle('hidden', isOff);
        for (const b of aiModeSeg.querySelectorAll('.seg-btn')) b.classList.toggle('active', b.dataset.aimode === (isOff ? lastCloudMode : mode));
      }
      if (aiEngineSwitch) {
        const eng = isOff ? 'offline' : 'cloud';
        for (const b of aiEngineSwitch.querySelectorAll('.ai-eng-btn')) b.classList.toggle('active', b.dataset.aiEng === eng);
      }
      if (aiModelBar) aiModelBar.classList.toggle('hidden', isOff);
      const aiTel = $('aiTelemetryBar');
      if (aiTel) aiTel.classList.toggle('hidden', isOff);
      if (isOff) {
        toggleAiRolesDrawer(false);
        closeAiPopMenus();
      } else {
        renderAiTelemetry();
      }
      scheduleSave();
    };
    syncAiMode(state.ai.offline ? 'offline' : 'smart');
    if (aiModeSeg) {
      aiModeSeg.addEventListener('click', (e) => {
        const b = e.target.closest('.seg-btn[data-aimode]');
        if (!b) return;
        syncAiMode(b.dataset.aimode);
      });
    }
    if (aiEngineSwitch) {
      aiEngineSwitch.addEventListener('click', (e) => {
        const b = e.target.closest('.ai-eng-btn[data-ai-eng]');
        if (!b) return;
        syncAiMode(b.dataset.aiEng === 'offline' ? 'offline' : lastCloudMode);
      });
    }
  }
  const btnRefClear = $('aiRefClear');
  if (btnRefClear) btnRefClear.addEventListener('click', () => clearAiRefTrack());
  const btnAttachCur = $('aiAttachCur');
  if (btnAttachCur) btnAttachCur.addEventListener('click', () => {
    const cur = state.byPath.get(state.currentPath) || (state.selection.size ? state.byPath.get([...state.selection][0]) : null);
    openAiWithRefTrack(cur, { autoRun: true });
  });
  const modBox = $('aiModChips');
  if (modBox) {
    state.ai.modChips = [];
    modBox.addEventListener('click', (e) => {
      const b = e.target.closest('.ai-mod-chip[data-mod]');
      if (!b) return;
      const m = b.dataset.mod;
      const active = b.classList.toggle('active');
      const set = new Set(state.ai.modChips || []);
      if (active) set.add(m); else set.delete(m);
      state.ai.modChips = [...set];
      const hasInput = !!($('aiQuery') && $('aiQuery').value.trim()) || !!state.ai.spectralRefPath;
      if (!hasInput) {
        const cur = state.byPath.get(state.currentPath);
        if (cur) { openAiWithRefTrack(cur, { autoRun: true }); return; }
      }
      if (hasInput || state.ai.modChips.length) void runAiSearch();
    });
  }
  const aiDrop = $('aiDropZone');
  if (aiDrop) {
    aiDrop.addEventListener('dragover', (e) => { e.preventDefault(); aiDrop.classList.add('drag-over'); });
    aiDrop.addEventListener('dragleave', () => aiDrop.classList.remove('drag-over'));
    aiDrop.addEventListener('drop', (e) => {
      e.preventDefault(); aiDrop.classList.remove('drag-over');
      const cur = state.byPath.get(state.focusPath) || state.byPath.get(state.currentPath);
      if (cur) openAiWithRefTrack(cur, { autoRun: true });
    });
  }

  // ---- AI 工具（检索 / 生成）----
  const btnAiTool = $('btnAiTool');
  if (btnAiTool) btnAiTool.addEventListener('click', () => { openAiPanel(); setAiTab('search'); });
  for (const b of document.querySelectorAll('#aiTabs .settings-tab')) {
    b.addEventListener('click', () => setAiTab(b.dataset.aiTab));
  }
  const genKindSel = $('genKind');
  if (genKindSel) {
    genKindSel.addEventListener('change', () => {
      genKindSetup(false);
      renderGenBalance();
    });
  }
  const genTrChk = $('genTranslate');
  if (genTrChk) {
    genTrChk.addEventListener('change', () => {
      const trEl = $('genTranslated');
      if (trEl && !genTrChk.checked) {
        trEl.textContent = '';
        trEl.classList.add('hidden');
      }
    });
  }
  const aiGenBtn = $('btnAiGen');
  if (aiGenBtn) aiGenBtn.addEventListener('click', () => { openAiPanel(); setGenBoard('cloud'); setAiTab('gen'); });
  const aiGenMissingBtn = $('aiGenMissing');
  if (aiGenMissingBtn) aiGenMissingBtn.addEventListener('click', () => { void genFromSearchResults(); });
  genKindSetup(true);
  for (const id of ['genSeconds', 'genCount', 'genModelSelect']) {
    const el = $(id);
    if (el) el.addEventListener('change', () => renderGenBalance());
  }
  const genRunBtn = $('btnGenRun');
  if (genRunBtn) genRunBtn.addEventListener('click', () => genRunCloud());
  // 类型 / 描述变了就刷新「是不是选错类型了」的提示
  const genKindEl = $('genKind');
  if (genKindEl) genKindEl.addEventListener('change', () => { genKindSetup(true); genKindHint(); });
  const genPromptEl = $('genPrompt');
  if (genPromptEl) genPromptEl.addEventListener('input', () => { genKindHint(); renderGenBalance(); });
  const genBalBtn = $('btnGenBalance2');
  if (genBalBtn) genBalBtn.addEventListener('click', () => checkGenBalance());
  const genLogClear = $('btnGenLogClear');
  if (genLogClear) {
    genLogClear.addEventListener('click', async () => {
      try { await sb.invoke('records:gen-clear'); } catch { /* 清不掉就算了 */ }
      renderGenLog([]);
      loadGenLog();
      // 台账清了，文件还在磁盘上：列表重新读一遍，别把行数也一起清掉
      void genFilesLoad('cloud');
    });
  }
  // 已生成的文件：折叠区 + 勾选删除（1.9.6）
  bindGenFiles('cloud');
  // 本机生成 · SoundBox（1.9.7）
  setupSoundbox();
  const genManage = $('genModelManage');
  if (genManage) genManage.addEventListener('click', () => { setSettingsTab('ai'); openSettings(); });
  const genSelTop = $('genModelSelect');
  if (genSelTop) {
    genSelTop.addEventListener('change', async () => {
      const id = genSelTop.value;
      if (!id) return;
      try {
        const r = await sb.invoke('gen:profile-activate', { id });
        if (r && r.ok) {
          genState.profiles = r.profiles || [];
          genState.active = r.active || '';
          genState.current = r.current || null;
          renderGenProfiles();
          genState.credits = null;
          genState.quota = null;
          refreshGenBalance();
        }
      } catch { /* ignore */ }
    });
  }
  if (dom.btnAddFiles) dom.btnAddFiles.addEventListener('click', () => importViaDialog('files'));
  if (dom.btnAddFolder) dom.btnAddFolder.addEventListener('click', () => importViaDialog('folder'));
  dom.btnSettings.addEventListener('click', openSettings);
  dom.settingsClose.addEventListener('click', closeSettings);
  dom.settingsScrim.addEventListener('click', closeSettings);
  dom.infoClose.addEventListener('click', closeInfoPanel);
  if (dom.chipInfo) dom.chipInfo.addEventListener('click', toggleInfoPanel);
  dom.similarScrim.addEventListener('click', closeSimilarPanel);
  dom.similarClose.addEventListener('click', closeSimilarPanel);
  if (dom.chipSimilar) dom.chipSimilar.addEventListener('click', toggleSimilarPanel);
  if (dom.chipTrim) dom.chipTrim.addEventListener('click', () => { exportTrimSelection(); });

  let searchDebounceTimer = 0;
  dom.search.addEventListener('input', (e) => {
    const v = e.target.value;
    if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = 0; }
    if (!v || (!state.megaMode && state.items.length <= 2000)) { applySearch(v); return; }
    searchDebounceTimer = setTimeout(() => { searchDebounceTimer = 0; applySearch(v); }, state.megaMode ? 150 : 120);
  });
  dom.searchClear.addEventListener('click', () => {
    dom.search.value = '';
    applySearch('');
    dom.search.focus();
  });

  // Sidebar filter clicks are delegated: the collection list is rebuilt on
  // every sidebar render, so per-element listeners would go stale.
  document.querySelector('.sidebar').addEventListener('click', (e) => {
    const el = e.target.closest('.side-item[data-filter]');
    if (!el) return;
    const f = el.dataset.filter;
    const id = el.dataset.value || null;

    // Ctrl/Cmd/Shift on a library or category row builds a multi-selection
    // instead of filtering, so several can be merged or deleted in one go.
    const multi = f === 'collection' || f === 'category';
    if (multi && (e.ctrlKey || e.metaKey || e.shiftKey)) {
      e.preventDefault();
      selectSide(f, id, { additive: e.ctrlKey || e.metaKey, range: e.shiftKey });
      return;
    }

    clearSideSelection();
    if (f === 'all') state.filter = { type: 'all', value: null };
    else if (f === 'missing') state.filter = { type: 'missing', value: null };
    else state.filter = { type: f, value: id };
    refreshSideHighlight();
    computeView();
    dom.listBody.scrollTop = 0;
    scheduleRender();
  });

  dom.btnNewCollection.addEventListener('click', () => beginCollectionInput('create', null));
  dom.btnNewCollection.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  dom.btnNewCategory.addEventListener('click', () => beginCategoryInput('create', null));
  dom.btnNewCategory.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
  });

  // 分类标题右边那个 🧹：清理菜单（丢失音频 / 空分类 / 清空分类）
  if (dom.btnCleanCategories) {
    dom.btnCleanCategories.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      openCleanupMenu(dom.btnCleanCategories);
    });
    dom.btnCleanCategories.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
  }

  for (const el of [dom.libTitle, dom.collectionList]) {
    el.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.side-item.collection');
      e.preventDefault();
      const sel = state.sideSelection;
      const id = row && row.dataset.value;

      // Right-click inside a multi-selection offers the bulk actions.
      if (row && sel.type === 'collection' && sel.ids.size > 1 && sel.ids.has(id)) {
        const n = sel.ids.size;
        showContextMenu(e.clientX, e.clientY, null, [
          { label: `合并所选 ${n} 个资料库`, run: () => mergeCollections([...sel.ids]) },
          { sep: true },
          { label: `删除所选 ${n} 个资料库`, danger: true, run: () => deleteCollections([...sel.ids]) },
          { sep: true },
          { label: '取消选择', muted: true, run: () => resetSideSelection() }
        ]);
        return;
      }

      // Right-clicking an unselected row narrows the selection back to it.
      if (row && sel.ids.size) { clearSideSelection(); renderSidebar(); }

      if (row) {
        const colItems = state.items.filter((i) => i.collections.includes(id));
        const colMiss = colItems.filter((i) => i.missing).length;
        showContextMenu(e.clientX, e.clientY, null, [
          { label: '重命名…', run: () => beginCollectionInput('rename', id, collectionName(id)) },
          ...(colMiss ? [{ label: `重定位该库丢失素材 (${colMiss})…`, run: () => relinkFromFolder(colItems, collectionName(id)) }] : []),
          { sep: true },
          { label: '删除资料库（连同音频）…', danger: true, run: () => deleteCollection(id) },
          { sep: true },
          { label: '新建资料库…', run: () => beginCollectionInput('create', null) }
        ]);
      } else {
        showContextMenu(e.clientX, e.clientY, null, [
          { label: '新建资料库…', run: () => beginCollectionInput('create', null) }
        ]);
      }
    });
  }

  for (const el of [dom.catTitle, dom.categoryList]) {
    el.addEventListener('contextmenu', (e) => {
      const row = e.target.closest('.side-item.category');
      e.preventDefault();
      const sel = state.sideSelection;
      const id = row && row.dataset.value;
      const isUncat = !id || id === UNCAT_SENTINEL;

      // Right-click inside a multi-selection offers the bulk actions.
      if (row && !isUncat && sel.type === 'category' && sel.ids.size > 1 && sel.ids.has(id)) {
        const n = sel.ids.size;
        const deletable = [...sel.ids].filter((x) => !(categoryById(x) || {}).pinned);
        const items = [
          { label: `合并所选 ${n} 个分类`, run: () => mergeCategories([...sel.ids]) },
          { sep: true }
        ];
        if (deletable.length) {
          items.push({ label: `删除所选 ${deletable.length} 个分类`, danger: true, run: () => deleteCategories(deletable) });
        }
        items.push({ sep: true }, { label: '取消选择', muted: true, run: () => resetSideSelection() });
        showContextMenu(e.clientX, e.clientY, null, items);
        return;
      }

      // Right-clicking an unselected row narrows the selection back to it.
      if (row && !isUncat && sel.ids.size) { clearSideSelection(); renderSidebar(); }

      const actions = [];
      if (row && !isUncat) {
        const catObj = categoryById(id) || {};
        const pinned = !!catObj.pinned;
        actions.push({ label: '重命名…', run: () => beginCategoryInput('rename', id, categoryName(id)) });
        actions.push({
          label: '新建子分类…',
          run: () => { revealCategory(id); beginCategoryInput('create', null, '', id); }
        });
        if (!pinned && catParentId(catObj) && typeof window.__sbPromoteCatToRoot === 'function') {
          actions.push({
            label: '移出为顶级分类',
            run: () => window.__sbPromoteCatToRoot(id)
          });
        }
        if (!pinned && typeof syncCategoryFolder === 'function') {
          const boundDir = resolveCategoryDir(id);
          const watched = isCategoryWatched(id);
          actions.push({ sep: true });
          actions.push({
            label: boundDir ? '↻ 同步文件夹新增文件' : '绑定磁盘文件夹并同步…',
            run: () => void syncCategoryFolder(id, { pickIfUnbound: !boundDir })
          });
          actions.push({
            label: watched ? '✓ 实时监控新增文件（点击关闭）' : '◉ 开启实时监控新增文件',
            run: () => void toggleCategoryWatch(id)
          });
        }
        actions.push({ sep: true });
        if (pinned) actions.push({ label: '内置分类，不能删除', muted: true });
        else actions.push({ label: '删除分类（连同音频）…', danger: true, run: () => deleteCategory(id) });
        actions.push({ sep: true });
      }
      actions.push({ label: '新建分类…', run: () => beginCategoryInput('create', null) });
      // 原地就能清理：丢失的音频 / 空分类 / 整个清空
      const missN = missingItemCount();
      const emptyN = emptyCategoryIds().length;
      actions.push({ sep: true });
      actions.push({
        label: missN || emptyN ? `清理…（${missN} 条丢失 · ${emptyN} 个空分类）` : '清理…',
        run: () => openCleanupMenu({ getBoundingClientRect: () => ({ left: e.clientX, bottom: e.clientY }) })
      });
      showContextMenu(e.clientX, e.clientY, null, actions);
    });
  }

  dom.formatList.addEventListener('click', (e) => {
    const chip = e.target.closest('.fmt-chip');
    if (!chip) return;
    const value = chip.dataset.value;
    if (state.filter.type === 'format' && state.filter.value === value) {
      state.filter = { type: 'all', value: null };
    } else {
      state.filter = { type: 'format', value };
    }
    computeView();
    dom.listBody.scrollTop = 0;
    renderSidebar();
    scheduleRender();
  });

  dom.categoryList.addEventListener('click', (e) => {
    // 倒三角只管展开 / 收起，不改变筛选
    const caret = e.target.closest('.side-caret');
    if (caret) {
      const row = caret.closest('.side-item.category');
      const id = row && row.dataset.value;
      if (id && id !== UNCAT_SENTINEL) {
        e.stopPropagation();
        e.preventDefault();
        setCatCollapsed(id, !isCatCollapsed(id));
        scheduleSave();
        renderSidebar();
      }
      return;
    }
    const btn = e.target.closest('.side-item');
    if (!btn) return;
    state.filter = { type: 'category', value: btn.dataset.value };
    refreshSideHighlight();
    computeView();
    dom.listBody.scrollTop = 0;
    scheduleRender();
  });

  for (const el of dom.listHeader.querySelectorAll('.sortable')) {
    el.addEventListener('click', () => {
      if (suppressHeaderClick) return;
      const key = el.dataset.sort;
      if (state.sort.key === key) state.sort.dir *= -1;
      else { state.sort.key = key; state.sort.dir = 1; }
      computeView();
      scheduleRender();
    });
  }

  dom.btnPlay.addEventListener('click', togglePlay);
  dom.btnStop.addEventListener('click', stopPlayback);
  dom.btnPrev.addEventListener('click', () => stepSelection(-1));
  dom.btnNext.addEventListener('click', () => stepSelection(1));
  dom.btnMute.addEventListener('click', toggleMute);
  dom.chipLoop.addEventListener('click', toggleLoop);
  dom.chipMono.addEventListener('click', toggleMono);
  dom.chipWaveGain.addEventListener('click', toggleWaveGain);
  if (dom.chipZoom) {
    dom.chipZoom.addEventListener('click', () => {
      if (wave.zoom > 1.001) wave.resetZoom();
      else wave.zoomBy(2, wave.time);
    });
  }

  dom.volume.addEventListener('input', (e) => setGainDb(parseFloat(e.target.value)));
  dom.volume.addEventListener('dblclick', () => setGainDb(0));
  dom.volume.addEventListener('wheel', (e) => {
    e.preventDefault();
    adjustGain(e.deltaY < 0 ? (e.shiftKey ? 0.1 : 0.5) : (e.shiftKey ? -0.1 : -0.5));
  }, { passive: false });

  // 贴边面板里的增益旋钮：按住上下拖 = 粗调（0.5 dB/px），按住 Alt = 精调（0.1 dB/px）
  if (dom.gainKnob) {
    let kn = null;
    dom.gainKnob.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      kn = { id: e.pointerId, y0: e.screenY, g0: state.gainDb, fine: e.altKey };
      try { dom.gainKnob.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      dom.gainKnob.classList.add('dragging');
    });
    dom.gainKnob.addEventListener('pointermove', (e) => {
      if (!kn || e.pointerId !== kn.id) return;
      const perPx = kn.fine || e.altKey ? 0.1 : 0.5;
      setGainDb(kn.g0 + (kn.y0 - e.screenY) * perPx);
    });
    const knEnd = (e) => {
      if (!kn) return;
      kn = null;
      dom.gainKnob.classList.remove('dragging');
      try { dom.gainKnob.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
    };
    dom.gainKnob.addEventListener('pointerup', knEnd);
    dom.gainKnob.addEventListener('pointercancel', knEnd);
    dom.gainKnob.addEventListener('dblclick', () => setGainDb(0));
    dom.gainKnob.addEventListener('wheel', (e) => {
      e.preventDefault();
      adjustGain(e.deltaY < 0 ? (e.altKey ? 0.1 : 0.5) : (e.altKey ? -0.1 : -0.5));
    }, { passive: false });
  }

  dom.btnClearCache.addEventListener('click', () => { void clearCacheNow(); });

  dom.btnOpenUserData.addEventListener('click', async () => {
    const info = await sb.invoke('app:info');
    sb.invoke('shell:open', info.userData);
  });

  // 设置页「清理维护」
  if (dom.btnCleanupNow) dom.btnCleanupNow.addEventListener('click', () => cleanupMissingAndEmpty());
  if (dom.btnPurgeMissing) dom.btnPurgeMissing.addEventListener('click', () => purgeMissingItems());
  if (dom.btnPurgeEmptyCats) dom.btnPurgeEmptyCats.addEventListener('click', () => purgeEmptyCategories());
  if (dom.btnClearCategories) dom.btnClearCategories.addEventListener('click', () => clearAllCategories());
  if (dom.btnRelinkCheck) {
    dom.btnRelinkCheck.addEventListener('click', async () => {
      await relinkMissing();
      renderRelinkStats();
    });
  }
  if (dom.btnRelinkFolder) {
    dom.btnRelinkFolder.addEventListener('click', async () => {
      await relinkFromFolder();
      renderRelinkStats();
    });
  }

  // 设置页「数据位置」/「清单备份」/「悬停即试听」
  if (dom.btnStorageOpen) {
    dom.btnStorageOpen.addEventListener('click', async () => {
      const info = await sb.invoke('storage:info').catch(() => null);
      if (info && info.current) sb.invoke('shell:open', info.current);
    });
  }
  if (dom.btnStorageMove) dom.btnStorageMove.addEventListener('click', () => migrateStorage());
  if (dom.btnStorageReset) dom.btnStorageReset.addEventListener('click', () => resetStorage());
  if (dom.btnBackupNow) dom.btnBackupNow.addEventListener('click', () => createBackupNow());
  if (dom.btnBackupOpen) {
    dom.btnBackupOpen.addEventListener('click', async () => {
      const r = await sb.invoke('backup:list').catch(() => null);
      if (r && r.dir) sb.invoke('shell:open', r.dir);
    });
  }
  if (dom.chkHoverAudition) {
    dom.chkHoverAudition.addEventListener('change', () => {
      state.hoverAudition = !!dom.chkHoverAudition.checked;
      state.hoverAuditionExplicit = true;
      applyHoverAudition();
      scheduleSave();
      toast(state.hoverAudition ? '悬停即试听：开' : '悬停即试听：关');
    });
  }
  if (dom.hoverDelay) {
    // 1..30 的滑杆 = 0.1..3.0 秒；拖动时只更新文字，松手再存盘
    dom.hoverDelay.addEventListener('input', () => {
      const v = Number(dom.hoverDelay.value) || 3;
      state.hoverDelay = Math.min(3, Math.max(0.1, v / 10));
      applyHoverAudition();
    });
    dom.hoverDelay.addEventListener('change', () => {
      scheduleSave();
      toast(`悬停 ${Number(state.hoverDelay).toFixed(1)} 秒开始试听`);
    });
  }

  player.onEnded = () => {
    if (state.loop) {
      if (!player.clipActive && player.silenceOffset > 0.025) {
        player.seek(player.silenceOffset);
        wave.setTime(player.silenceOffset);
        player.play();
      }
      return;
    }
    state.playing = false;
    updateTransport();
    scheduleRender();
  };

  player.onError = (msg) => {
    state.playing = false;
    state.loading = false;
    updateTransport();
    const curPath = state.currentPath;
    const cur = curPath ? state.byPath.get(curPath) : null;
    if (cur && cur.path) {
      // 3.6.2 播放报错时立即反查磁盘文件是否存在，若断盘或文件缺失直接标缺失并提示具体盘符，不再只报模糊的「无法播放」
      sb.invoke('fs:exists', [cur.path]).then(async (flags) => {
        if (flags && flags[0] === false) {
          const wasMissing = !!cur.missing;
          cur.missing = true;
          if (!wasMissing) {
            if (state.megaMode) {
              await sb.invoke('library:batch-op', { type: 'markMissing', paths: [cur.path] }).catch(() => {});
            } else {
              pendingDirtyPaths.add(cur.path);
              scheduleSave();
            }
          }
          await syncDrivePresence({ silent: true });
          renderSidebar();
          scheduleRender();
          updateMissingBanner();
          toast(formatMissingPlayToast(cur), 4200);
        } else {
          toast(msg);
        }
      }).catch(() => toast(msg));
      return;
    }
    toast(msg);
  };

  player.onLoaded = () => {
    updateTransport();
    updateWavePanel();
  };

  requestAnimationFrame(tickPlayhead);
  wave.resize();

  // 2.6.0 低配防卡死：启动仅按需探测首屏可见条目，其余随滚动/选中惰性探测，彻底消除重启全库 I/O 风暴
  const initialWarmCount = state.perf.lowSpec ? 16 : 30;
  state.view.slice(0, initialWarmCount).forEach((it) => {
    if (it.analysis === 'idle') requestAnalysis(it);
  });
  syncPerfUi();
  applyHoverAudition();
  syncSkipSilenceChip();
  syncPitchChip();

  if (state.items.length) {
    setTimeout(() => {
      if (!state.currentPath && state.view.length) {
        // Highlight the first row without auto-playing.
        state.focusPath = state.view[0].path;
        state.selection.add(state.view[0].path);
        state.currentPath = state.view[0].path;
        // 1.9.4：首条素材高亮时，效果器也换成它自己那份（重启后光点/抽屉都是它的值）
        setFxForItem(state.view[0]);
        requestAnalysis(state.view[0], true);
        updateWavePanel();
        scheduleRender();
      }
    }, 60);
  }
  // 3.6.0 启动大库空闲元数据补齐器 + 自动检测已挂载移动硬盘的 SoundBin 便携记录
  startIdleMetaBackfill();
  setTimeout(() => { if (studioV36Tools) void studioV36Tools.checkPortableDrivesBanner(); }, 2200);
}

init().catch((err) => {
  console.error(err);
  toast('启动失败: ' + err.message);
});

// ---------------------------------------------------------------------------
// Debug hook — lets the devtools console drive the store while developing.
// ---------------------------------------------------------------------------
let studioThemeCtl = null;
let studioWinModeCtl = null;
let studioVisCtl = null;
let studioImportMgr = null;
let studioV36Tools = null;
let studioIconCtl = null;
let studioAppearCtl = null;
let studioWorkflowCtl = null;
let studioSpectralCtl = null;
let studioUcsHubCtl = null;

window.__sb = {
  state,
  player,
  xyPadState: () => ({
    ...xyPad,
    label: xyPresetDef().label,
    corners: xyPresetDef().corners(),
    axes: typeof xyPresetDef().axes === 'function' ? xyPresetDef().axes() : null,
    readout: xyReadoutText()
  }),
  setStudioTheme: (id) => studioThemeCtl && studioThemeCtl.setTheme(id),
  getStudioTheme: () => studioThemeCtl && studioThemeCtl.getTheme(),
  setIconSkin: (id, silent) => studioIconCtl && studioIconCtl.setSkin(id, silent),
  getIconSkin: () => studioIconCtl && studioIconCtl.getSkin(),
  appearance: () => studioAppearCtl,
  audioOutput: () => studioAudioOutCtl,
  workflow: () => studioWorkflowCtl,
  spectral: () => studioSpectralCtl,
  ucsHub: () => studioUcsHubCtl,
  v36Tools: () => studioV36Tools,
  reloadAfterCatalogImport: (res) => studioV36Tools && studioV36Tools._reloadAfterCatalogImport && studioV36Tools._reloadAfterCatalogImport(res),
  ucs: { searchUcs, getUcsEntry, suggestUcsForItem, getUcsMeta, aiClassifyItemsUcs, aiGatherMatchingTracks },
  runAiSearch,
  openAiWithRefTrack,
  clearAiRefTrack,
  setInfoPreset: (pid) => { infoViewPreset = pid; const cur = state.byPath.get(state.currentPath); if (cur) renderInfoPanel(cur); },
  dbStats: () => sb.invoke('db:stats'),
  setWinMode: (m, silent) => studioWinModeCtl && studioWinModeCtl.setMode(m, silent),
  toggleCurtain: () => studioWinModeCtl && studioWinModeCtl.toggleCurtain(),
  getCurtainState: () => studioWinModeCtl && studioWinModeCtl.getCurtainState(),
  startStagedImport: (paths, opts) => studioImportMgr && studioImportMgr.startImport(paths, opts),
  importState: () => studioImportMgr && studioImportMgr.getState(),
  setLiveSpec: (on) => studioVisCtl && studioVisCtl.setLiveSpec(on),
  wave,
  fitColWidths,
  applyColWidths,
  resetColWidths,
  addFiles,
  playItem,
  togglePlay,
  computeView,
  renderSidebar,
  renderList,
  updateWavePanel,
  removeSelection,
  saveLibraryNow,
  createCollection,
  renameCollection,
  deleteCollection,
  doDeleteCollection,
  undoDeleteCollection,
  categoryOf,
  addItemsToCollection,
  removeItemsFromCollection,
  countInCollection,
  beginCollectionInput,
  showCollectionPicker,
  renderCollections,
  // categories
  categoryOf,
  categoryRecordOf,
  countInCategory,
  createCategory,
  renameCategory,
  deleteCategory,
  undoDeleteCategory,
  doDeleteCategory,
  // 清理维护
  missingItemCount,
  emptyCategoryIds,
  purgeMissingItems,
  purgeEmptyCategories,
  clearAllCategories,
  cleanupMissingAndEmpty,
  renderCleanupStats,
  openCleanupMenu,
  // 找回丢失素材 / 批量工作流 / 响度与频谱
  missingItems,
  relinkMissing,
  syncDrivePresence,
  relinkOne,
  relinkFromFolder,
  relinkItemPath,
  renderRelinkStats,
  relinkFromRoot,
  applyRelinkPairs,
  ucsPartsOf,
  makeUcsName,
  showBatchMenu,
  batchCopyToProject,
  doCopyTo,
  planUcsRenames,
  applyUcsRenames,
  batchRenameUcs,
  batchWriteInfo,
  buildPickListCsv,
  exportPickList,
  showBatchDialog,
  closeBatchDialog,
  ensureDeep,
  deepCache,
  addItemsToCategory,
  beginCategoryInput,
  showCategoryPicker,
  renderCategories,
  ensureAllCategories,
  UNCAT_SENTINEL,
  dragGuard: () => dragOutGuardUntil,
  ensureDragFile,
  collectDragFiles,
  trimmableClip,
  dropPaths,
  // 文件夹拖进分类 → 按目录结构建子树
  buildFromFolders,
  importCategoryTree,
  // sidebar multi-selection
  selectSide,
  clearSideSelection,
  resetSideSelection,
  mergeCollections,
  deleteCollections,
  mergeCategories,
  deleteCategories,
  select: (paths) => {
    state.selection = new Set(paths);
    scheduleRender();
  },
  scanAndAdd: async (paths) => {
    const files = await sb.invoke('library:scan', paths);
    return addFiles(files, { analyzeFirst: true });
  },
  // 波形缩放 / 修剪 / 相似 / 信息（给自动化验证用）
  zoomBy: (factor) => wave.zoomBy(factor, wave.hovering ? wave.xToTime(wave.hoverX) : wave.time),
  resetZoom: () => {
    wave.resetZoom();
    wave.follow = true;
  },
  setTrimPoint,
  clearTrimSelection,
  commitTrimSelection,
  exportTrimSelection,
  similarCandidates,
  openSimilarPanel,
  closeSimilarPanel,
  openInfoPanel,
  closeInfoPanel,
  renderInfoPanel,
  fingerprintOf: (it) => (it && it.fp ? { fp: it.fp, zcr: it.zcr, fpHash: it.fpHash } : null),

  // 贴边隐藏 / Agent 检索 / 效果器（给自动化验证用）
  toggleAiList,
  saveAiCurrent,
  restoreAiEntry,
  deleteAiEntry,
  clearAiList,
  recordAiHistory,
  renderAiList,
  aiRecallByHints,
  setSettingsTab,
  dockSet,
  dockRestore,
  applyDockMode,
  openAiPanel,
  genRunCloud,
  genTranslateToEnglish,
  genKindSetup,
  setAiTab,
  loadGenConfig,
  genState,
  closeAiPanel,
  runAiSearch,
  aiDeepScan,
  aiExpandQuery,
  aiAnalyzeImage,
  loadAiImage,
  clearAiImage,
  renderAiImage,
  setAiOnly,
  aiRankMap,
  renderAiResults,
  openFxPanel,
  closeFxPanel,
  fxApply,
  fxBypass,
  fxExport,
  syncFxUI,
  loadAgentConfig,
  saveAgentConfig,
  testAgent,
  scanPluginsNow,
  searchLibrary: (q) => searchLibrary(state.items, q, { limit: AI_LIMIT }),
  parseQuery,
  classifyQuery,
  planPrune: (q) => planPrune(state.items, classifyQuery(q), { libraryOf: libraryKeyOf }),
  libraryKeyOf,
  libraryPrefix,
  // 拖出链路与 2.1.11 通用撤回/多选口（便于自动化验证）
  ensureDragFile,
  ensureFxDragFile,
  dragPathsFor,
  collectDragFiles,
  fxAudible,
  startDragOut,
  undoLastAction,
  redoLastAction,
  historySummary,
  selectAllInView,
  toggleInfoPanel,
  updateSelectionBar,
  syncAiPanelBounds,
  // 分类树（便于自动化验证）
  createCategory,
  categorySubtreeIds,
  categoryChildren,
  setCatCollapsed,
  isCatCollapsed,
  countInCategoryTree,
  // 采样器（便于自动化验证：不用真的按键也能触发试听/渲染）
  openSamplerPanel,
  closeSamplerPanel,
  samplerSet,
  samplerSyncUI,
  samplerPreview,
  samplerStop,
  samplerRender,
  samplerRestore,
  samplerLoadBuffer,
  renderSampler,
  samplerSig,
  samplerWindow,
  // 拖出前的准备（自动化验证用：不触发原生拖拽也能验证渲染/闸门）
  ensureFxDragFile,
  ensureDragFile,
  collectDragFiles,
  // 存储位置 / 备份 / 悬停试听
  renderStorageInfo,
  migrateStorage,
  resetStorage,
  renderBackupList,
  createBackupNow,
  restoreBackup,
  applyHoverAudition,
  queueHoverPreview,
  cancelHoverPreview,
  storageOf: () => sb.invoke('storage:info'),
  backupsOf: () => sb.invoke('backup:list'),
  // 生成底噪（便于自动化验证：不用点菜单也能开面板、跑生成、试听、入库）
  openSynthPanel,
  closeSynthPanel,
  // 混音（CDP 实测用）
  mixState: () => mix,
  synthRun,
  synthSaveAndImport,
  synthPlay,
  // 合成的候选/参数面板：CDP 实测要用，也方便以后写自动化
  openSynthDetail,
  closeSynthDetail,
  applySynthDetail,
  renderSynthCandidates,
  selectSynthCandidate,
  synthPlayCandidate,
  synthSaveCandidate,
  synthDragCandidate,
  synthTimeTag,
  synthQueryTime,
  setAiTab,
  renderAiModelBar,
  switchAiProfile,
  loadAgentProfiles,
  // 多套 AI 配置（CDP 实测 + 以后做 CLI 用）
  loadAgentProfiles,
  renderAgentProfiles,
  activateAgentProfile,
  saveAgentProfileAsNew,
  deleteAgentProfile,
  // XY 面板（1.9.2）：CDP 实测用的读取口
  openXyPad: () => { xyOpen(); return true; },
  closeXyPad: () => { xyClose(); return true; },
  // 1.9.4：面板「重置」与效果器按素材独立的读取口（CDP 实测用）
  xyResetFx: (announce = true) => { xyResetFx(announce); return { ...state.fx }; },
  xyResetPreset: () => { xyResetPreset(); return { ...state.fx }; },
  xyUndo: () => { xyUndo(); return { ...state.fx }; },
  xyUserPresets: () => xyUserPresets.map((p) => ({ ...p, pos: { ...p.pos }, fx: { ...p.fx } })),
  xySaveUserPreset,
  xyApplyUserPreset,
  selectItem: (it, opts) => selectItem(it, opts),
  setFxForItem,
  storeFxToItem,
  fxOfItem,
  itemFx: (path) => {
    const it = state.byPath.get(path || state.currentPath);
    if (!it) return undefined;
    return it.fx ? { ...it.fx } : null;
  },
  xyPadState: () => {
    const r = dom.xyPad.getBoundingClientRect();
    const wr = dom.wavePanel.getBoundingClientRect();
    const hr = dom.waveHead.getBoundingClientRect();
    const gr = dom.xyGrid ? dom.xyGrid.getBoundingClientRect() : null;
    // 1.9.4：页签/小切换/重置的文字宽度体检——scrollWidth > clientWidth 就是文字被切了
    const box = (el) => {
      if (!el) return null;
      const cs = getComputedStyle(el);
      const b = el.getBoundingClientRect();
      return {
        text: (el.textContent || '').trim(),
        clientWidth: el.clientWidth,
        scrollWidth: el.scrollWidth,
        fontSize: cs.fontSize,
        padding: cs.padding,
        overflow: el.scrollWidth > el.clientWidth + 0.5,
        rect: { left: b.left, right: b.right, top: b.top, bottom: b.bottom, width: b.width, height: b.height }
      };
    };
    return {
      open: xyPad.open,
      preset: xyPad.preset,
      userPresetId: xyPad.userPresetId,
      canUndo: !!xyPad.lastRest,
      menuOpen: xyPad.menuOpen,
      tab: xyPad.tab,
      mode: xyPad.mode,
      size: xyPad.size,
      pos: { fx: { ...xyPad.pos.fx }, pan: { ...xyPad.pos.pan } },
      fx: { ...state.fx },
      gainDb: state.gainDb,
      pan: state.pan,
      readout: [dom.xyReadX ? dom.xyReadX.textContent : '', dom.xyReadY ? dom.xyReadY.textContent : ''],
      rect: { left: r.left, top: r.top, width: r.width, height: r.height, right: r.right, bottom: r.bottom },
      panelRect: { left: wr.left, top: wr.top, width: wr.width, height: wr.height, bottom: wr.bottom },
      headRect: { left: hr.left, top: hr.top, width: hr.width, height: hr.height, bottom: hr.bottom },
      gridRect: gr ? { left: gr.left, top: gr.top, width: gr.width, height: gr.height, right: gr.right, bottom: gr.bottom } : null,
      dot: { left: dom.xyDot.style.left, top: dom.xyDot.style.top, on: dom.xyDot.classList.contains('on') },
      corners: [dom.xyCornerTl.textContent, dom.xyCornerTr.textContent, dom.xyCornerBl.textContent, dom.xyCornerBr.textContent],
      tabs: {
        presetBtn: box(dom.xyPresetBtn),
        menu: box(dom.xyMenu),
        readX: box(dom.xyReadX),
        readY: box(dom.xyReadY),
        lp: box(dom.xyModeLp),
        hp: box(dom.xyModeHp),
        undo: box(dom.xyUndo),
        reset: box(dom.xyReset),
        close: box(dom.xyClose)
      }
    };
  },
  audioState: () => ({
    gain: player.gain.gain.value,
    pan: player.panner.pan.value,
    lp: player.fx.nodes.lp.frequency.value,
    hp: player.fx.nodes.hp.frequency.value,
    wet: player.fx.nodes.wet.gain.value,
    dry: player.fx.nodes.dry.gain.value,
    delayWet: player.fx.nodes.delayWet ? player.fx.nodes.delayWet.gain.value : null,
    delayTime: player.fx.nodes.delay ? player.fx.nodes.delay.delayTime.value : null,
    delayFeedback: player.fx.nodes.delayFb ? player.fx.nodes.delayFb.gain.value : null,
    driveDry: player.fx.nodes.driveDry ? player.fx.nodes.driveDry.gain.value : null,
    driveWet: player.fx.nodes.driveWet ? player.fx.nodes.driveWet.gain.value : null,
    drivePre: player.fx.nodes.drivePre ? player.fx.nodes.drivePre.gain.value : null,
    ir: player.fx.impulseInfo ? player.fx.impulseInfo() : null,
    fxOn: player.fxOn,
    ctxState: player.ctx.state
  }),
  synthState: () => synth
};

// ---------------------------------------------------------------------------
// VST3 插件效果器（离线渲染）
//
// 渲染进程没法直接加载 VST3，所以走主进程的 sidecar：选插件 → 读参数 → 渲染成
// 一份 WAV（<userData>\cache\vst\<签名>\），试听和拖出都用这份文件。
// 纯乐器插件（采样器）不接受音频输入，会明确提示。
// ---------------------------------------------------------------------------

const VST_CATEGORIES = [
  { id: 'all',    label: '全部',      short: '全部', color: '#94a3b8' },
  { id: 'eq',     label: '均衡 EQ',   short: 'EQ',   color: '#38bdf8' },
  { id: 'dyn',    label: '压缩/动态', short: '动态', color: '#f59e0b' },
  { id: 'space',  label: '混响/延迟', short: '空间', color: '#a78bfa' },
  { id: 'sat',    label: '饱和/失真', short: '饱和', color: '#fb7185' },
  { id: 'mod',    label: '调制/创意', short: '调制', color: '#34d399' },
  { id: 'repair', label: '修复/降噪', short: '修复', color: '#60a5fa' },
  { id: 'other',  label: '其他/工具', short: '其他', color: '#cbd5e1' },
];
const VST_CAT_MAP = Object.fromEntries(VST_CATEGORIES.map((c) => [c.id, c]));

const VST_HIDDEN_INST_KEY = 'sbVstHiddenInstV1';
function loadHiddenVstInstruments() {
  try { return new Set(JSON.parse(localStorage.getItem(VST_HIDDEN_INST_KEY) || '[]') || []); } catch { return new Set(); }
}
function rememberHiddenVstInstrument(pluginPath) {
  if (!pluginPath) return;
  try {
    const s = loadHiddenVstInstruments();
    s.add(pluginPath);
    localStorage.setItem(VST_HIDDEN_INST_KEY, JSON.stringify(Array.from(s)));
  } catch { /* ignore */ }
}

/** 3.5.0 过滤纯虚拟乐器 / 合成器 / 采样器 / ARA 桥接等无法作为音频效果器使用的插件（放行带 FX 后缀的效果版） */
function isNonEffectVstPlugin(p) {
  const name = String((p && p.name) || '').trim();
  const low = name.toLowerCase();
  if (!name) return true;
  // 显式带 FX 效果版后缀的永远保留（如 SerumFX、Reaktor 6 FX）
  if (/\bfx\b|effects?$/i.test(low) && !/synth/i.test(low)) return false;
  // 常见虚拟乐器 / 合成器 / 采样器 / ARA 桥接
  if (/\b(kontakt|fabfilter[\s_-]+one|fabfilter[\s_-]+twin|ace[\s_-]+bridge|patchwork[\s_-]+synth|serum|massive|sylenth|omnisphere|keyscape|trilian|diva|pigments|vital|spire|nexus|falcon|halion|battery|superior[\s_-]+drummer|ezdrummer|addictive[\s_-]+drums|addictive[\s_-]+keys|pianoteq|synthesizer[\s_-]+v|vocaloid|bbcso|spitfire|sine[\s_-]+player|labs|sampler|drum[\s_-]+machine|synth)\b/i.test(low)) {
    return true;
  }
  if (/\bara\b/i.test(low)) return true;
  return false;
}

/** 3.5.0 多标签本机插件分类器：支持一个插件同时归属多个板块（例如动态 EQ / Channel Strip 同时进 EQ 和 压缩/动态） */
function classifyVstPlugin(p) {
  const name = String((p && p.name) || '');
  const full = `${name} ${String((p && p.path) || '')}`.toLowerCase();
  const n = name.toLowerCase();
  const cats = [];
  const add = (id) => { if (!cats.includes(id)) cats.push(id); };

  // 1) 均衡 EQ / 滤波
  if (
    /\b(eq|pro-q|pro-mb|micro|simplon|volcano|filter|pultec|api[\s_-]?550|api[\s_-]?560|neve[\s_-]?1073|neve[\s_-]?1081|h-eq|f6|q10|req|veq|kirchhoff|crave|nova|gullfoss|soothe|tilt|lowpass|highpass|bandpass|resonator|equalizer|parametric|dynamic[\s_-]?eq)\b/i.test(n) ||
    /\b(channel[\s_-]?strip|scheps[\s_-]?omni|ssl[\s_-]?[eg]|neutron|ozone)\b/i.test(n)
  ) add('eq');

  // 2) 压缩 / 限制 / 门限 / 齿音 / 动态
  if (
    /\b(comp|compressor|pro-c|pro-mb|pro-l|pro-g|pro-ds|limiter|limit|gate|expander|de-?ess|transient|punch|maximizer|leveler|la-?2a|la-?3a|1176|cla-?76|cla-?2a|cla-?3a|rvox|l[123]|c[146]|dbx|distressor|kotelnikov|molot|ott|smack|shadow[\s_-]?hills|dyn|dynamics|de-?clip)\b/i.test(n) ||
    /\b(channel[\s_-]?strip|scheps[\s_-]?omni|ssl[\s_-]?[eg]|neutron|ozone)\b/i.test(n)
  ) add('dyn');

  // 3) 混响 / 延迟 / 空间
  if (
    /\b(reverb|verb|pro-r|valhalla|vintageverb|room|plate|hall|shimmer|supermassive|delay|echo|timeless|echoboy|h-delay|replicant|altiverb|spaces|seventh[\s_-]?heaven|blackhole|raum|neoverb|spring|convolution|rverb|trueverb|chambers|ir-?[1l])\b/i.test(n) &&
    !/\bde-?reverb\b/i.test(n)
  ) add('space');

  // 4) 饱和 / 失真 / 磁带 / 电子管 / 削波
  if (
    /\b(saturn|saturat|distort|overdrive|fuzz|drive|tape|tube|console|crush|bitcrush|lo-?fi|decapitator|radiator|devil-?loc|thermal|trash|j37|kramer|vtm|hg-?2|black[\s_-]?box|exciter|vitamin|warm|clipper|amp|cab|shaper|neutron|ozone)\b/i.test(n)
  ) add('sat');

  // 5) 调制 / 音高 / 声场 / 创意
  if (
    /\b(chorus|flanger|phaser|tremolo|vibrato|rotary|leslie|panman|auto-?pan|widener|stereo|imager|microshift|doubler|dimension|pitch|harmonizer|alterboy|soundshifter|formant|vocoder|morph|portal|infiltrator|shaperbox|effectrix|glitch|crystallizer|doppler|spreader|melodyne|volcano|timeless)\b/i.test(n)
  ) add('mod');

  // 6) 修复 / 降噪 / 清理 / 实用工具
  if (
    /\b(rx[\s_-]?\d+|de-?noise|de-?click|de-?clip|de-?crackle|de-?ess|de-?hum|de-?plosive|de-?reverb|de-?bleed|breath[\s_-]?control|dialogue[\s_-]?isolate|mouth[\s_-]?de-?click|music[\s_-]?rebalance|repair|spectral|clarity|ns1|wns|z-?noise|x-?noise|clear|melodyne|rx[\s_-]?monitor|rx[\s_-]?connect|izotope[\s_-]?rx)\b/i.test(n) ||
    /\b(izotope[/\\]rx|rx[\s_-]?1[012])\b/i.test(full)
  ) add('repair');

  if (!cats.length) add('other');
  return cats;
}

const vst = {
  open: false,
  busy: false,
  editorOpen: false,
  pinned: false,
  bypass: false,
  wetDry: 1.0,
  slot: 'A',
  slotData: { A: null, B: null },
  paramsDirty: false,
  domBound: false,
  plugins: [],
  activeCat: 'all',
  searchQuery: '',
  plugin: null,
  names: [],
  name: null,
  params: [],
  values: {},
  rawState: null,
  lastOut: null,
};

function vstStatus(text, kind = '') {
  const el = document.getElementById('vstStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-status' + (kind ? ' ' + kind : '');
}

function syncVstEditorButtons() {
  const openBtn = document.getElementById('vstOpenGui');
  const closeBtn = document.getElementById('vstCloseGui');
  const centerBtn = document.getElementById('vstCenterGui');
  const pinBtn = document.getElementById('vstPinBtn');
  const bypassBtn = document.getElementById('vstBypassBtn');
  if (openBtn) {
    openBtn.textContent = vst.editorOpen ? tr('● 实时监听中…') : tr('打开原厂界面');
    openBtn.disabled = !!vst.editorOpen || !!vst.busy;
  }
  if (closeBtn) closeBtn.classList.toggle('hidden', !vst.editorOpen);
  if (centerBtn) centerBtn.classList.toggle('hidden', !vst.editorOpen);
  if (pinBtn) pinBtn.classList.toggle('active', !!vst.pinned);
  if (bypassBtn) {
    bypassBtn.classList.toggle('active', !!vst.bypass);
    bypassBtn.textContent = vst.bypass ? tr('已旁通') : tr('旁通');
  }
}

function captureVstSlot() {
  return {
    plugin: vst.plugin,
    name: vst.name,
    rawState: vst.rawState || null,
    values: { ...(vst.values || {}) },
    wetDry: vst.wetDry,
    paramsDirty: !!vst.paramsDirty
  };
}

function switchVstSlot(nextSlot) {
  if (nextSlot !== 'A' && nextSlot !== 'B') return;
  if (nextSlot === vst.slot) return;
  vst.slotData[vst.slot] = captureVstSlot();
  vst.slot = nextSlot;
  const saved = vst.slotData[nextSlot];
  if (saved && saved.plugin === vst.plugin && (saved.name || '') === (vst.name || '')) {
    vst.rawState = saved.rawState || null;
    vst.values = { ...(saved.values || {}) };
    vst.wetDry = Number.isFinite(saved.wetDry) ? saved.wetDry : 1.0;
    vst.paramsDirty = !!saved.paramsDirty;
    const mixEl = document.getElementById('vstWetDry');
    const mixVal = document.getElementById('vstWetDryVal');
    if (mixEl) mixEl.value = String(Math.round(vst.wetDry * 100));
    if (mixVal) mixVal.textContent = `${Math.round(vst.wetDry * 100)}%`;
    renderVstParams();
  } else {
    vst.slotData[nextSlot] = captureVstSlot();
  }
  const btnA = document.getElementById('vstSlotA');
  const btnB = document.getElementById('vstSlotB');
  if (btnA) btnA.classList.toggle('active', vst.slot === 'A');
  if (btnB) btnB.classList.toggle('active', vst.slot === 'B');
  toast(`已切换至插件状态 ${nextSlot}`);
  if (currentVstItem() && vst.plugin && !vst.editorOpen) void vstRenderNow();
}

const VST_NAMES_CACHE_KEY = 'sbVstNamesCacheV1';
const VST_FAV_KEY = 'sbVstFavsV1';
function loadVstNamesCache() {
  try { return JSON.parse(localStorage.getItem(VST_NAMES_CACHE_KEY) || '{}') || {}; } catch { return {}; }
}
function saveVstNamesCache(map) {
  try { localStorage.setItem(VST_NAMES_CACHE_KEY, JSON.stringify(map || {})); } catch { /* ignore */ }
}
function loadVstFavs() {
  try { return JSON.parse(localStorage.getItem(VST_FAV_KEY) || '[]') || []; } catch { return []; }
}
function saveVstFavs(arr) {
  try { localStorage.setItem(VST_FAV_KEY, JSON.stringify(arr || [])); } catch { /* ignore */ }
}

/** 3.5.0 原厂界面开着时中途换插件：带递增序号护栏防并发重入，跳过旧插件无用渲染秒关旧窗并自动弹出新插件 */
async function switchVstPluginSeamless(applyPickFn) {
  const seq = (vst._switchSeq = (vst._switchSeq || 0) + 1);
  const wasOpen = !!vst.editorOpen || !!vst._switchingPlugin;
  const wasPlaying = !!state.playing || !!(player.vstLive && player.vstLive.playing);
  if (wasOpen) {
    vst._switchingPlugin = true;
    player.disableVstLive();
    await sb.invoke('vst:close-editor', { skipRender: true }).catch(() => {});
    const waitStart = Date.now();
    while ((vst.editorOpen || vst.busy) && Date.now() - waitStart < 2500) {
      if (seq !== vst._switchSeq) return;
      await new Promise((r) => setTimeout(r, 35));
    }
    if (seq !== vst._switchSeq) return;
    vst._switchingPlugin = false;
  }
  await applyPickFn();
  if (seq !== vst._switchSeq) return;
  if (wasOpen && vst.plugin) {
    // 壳插件（如 WaveShell）若尚未选定子插件则不强行打开，等用户选子插件时再自动秒开
    const isShellNoSub = /waveshell/i.test(vst.plugin) && !vst.name;
    if (!isShellNoSub) {
      if (wasPlaying) state.playing = true;
      void vstOpenEditor();
    } else if (state.playing) {
      state.playing = false;
      updateTransport();
    }
  }
}

function renderVstFavChips() {
  const box = document.getElementById('vstFavBar');
  if (!box) return;
  const favs = loadVstFavs();
  box.textContent = '';
  if (!favs.length) {
    box.classList.add('hidden');
    return;
  }
  box.classList.remove('hidden');
  for (const f of favs) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn small ghost';
    b.textContent = '★ ' + (f.name || baseName(f.plugin));
    b.title = `${f.plugin}${f.name ? ' → ' + f.name : ''}`;
    b.addEventListener('click', () => {
      void switchVstPluginSeamless(() => {
        const idx = vst.plugins.findIndex((p) => p.path === f.plugin);
        const sel = document.getElementById('vstPlugin');
        if (idx >= 0 && sel) { sel.value = String(idx); vstPick(String(idx)); }
        else vst.plugin = f.plugin;
        vst.name = f.name || null;
        const inp = document.getElementById('vstNameText');
        if (inp) inp.value = vst.name || '';
      });
    });
    box.appendChild(b);
  }
}

function renderVstSubOptions(filterText = '') {
  const sel = document.getElementById('vstName');
  if (!sel) return;
  const q = String(filterText || '').trim().toLowerCase();
  const list = q ? vst.names.filter((n) => n.toLowerCase().includes(q)) : vst.names;
  if (!list.length) {
    sel.innerHTML = vst.names.length
      ? '<option value="">（无匹配子插件）</option>'
      : '<option value="">（点「列子插件」或直接手填）</option>';
    return;
  }
  sel.innerHTML = list.map((n) => `<option value="${escapeHtml(n)}">${escapeHtml(n)}</option>`).join('');
  if (vst.name && list.includes(vst.name)) sel.value = vst.name;
  else {
    vst.name = list[0];
    sel.value = vst.name;
  }
}

function ensureVstDom() {
  if (vst.domBound) return;
  if (!document.getElementById('fxVstPane')) return;
  vst.domBound = true;

  const on = (id, evt, fn) => { const el = document.getElementById(id); if (el) el.addEventListener(evt, fn); };
  on('vstScan', 'click', () => vstScan());
  on('vstPlugin', 'change', (e) => {
    const val = e.target.value;
    void switchVstPluginSeamless(() => vstPick(val));
  });
  on('vstName', 'change', (e) => {
    const subName = e.target.value || null;
    void switchVstPluginSeamless(() => {
      vst.name = subName;
      vst.rawState = null;
      vst.paramsDirty = false;
    });
  });
  on('vstParams', 'click', () => vstLoadParams());
  on('vstOpenGui', 'click', () => vstOpenEditor());
  on('vstCloseGui', 'click', () => void sb.invoke('vst:close-editor').catch(() => {}));
  on('vstCenterGui', 'click', () => void sb.invoke('vst:center-editor').catch(() => {}));
  on('vstBypassBtn', 'click', () => {
    vst.bypass = !vst.bypass;
    syncVstEditorButtons();
    if (vst.editorOpen) {
      void sb.invoke('vst:live-cmd', { cmd: 'mix', bypass: !!vst.bypass }).catch(() => {});
      toast(vst.bypass ? '原厂插件已实时旁通（听干声）' : '原厂插件实时生效中');
    }
  });
  on('vstPinBtn', 'click', () => {
    vst.pinned = !vst.pinned;
    syncVstEditorButtons();
    if (vst.editorOpen) void sb.invoke('vst:pin-editor', { pinned: vst.pinned }).catch(() => {});
  });
  on('vstSlotA', 'click', () => switchVstSlot('A'));
  on('vstSlotB', 'click', () => switchVstSlot('B'));
  on('vstWetDry', 'input', (e) => {
    const pct = Math.max(0, Math.min(100, Number(e.target.value) || 0));
    vst.wetDry = pct / 100;
    const vEl = document.getElementById('vstWetDryVal');
    if (vEl) vEl.textContent = `${Math.round(pct)}%`;
    if (vst.editorOpen) {
      void sb.invoke('vst:live-cmd', { cmd: 'mix', wetDry: vst.wetDry }).catch(() => {});
    }
  });
  on('vstSearchInput', 'input', (e) => {
    vst.searchQuery = String(e.target.value || '').trim().toLowerCase();
    renderVstBrowser();
  });
  on('vstNames', 'click', () => vstListNames(true));
  on('vstFavBtn', 'click', () => {
    if (!vst.plugin) { toast('先选一个 VST3 插件再收藏'); return; }
    const favs = loadVstFavs();
    const keyMatch = (x) => x.plugin === vst.plugin && (x.name || '') === (vst.name || '');
    const exists = favs.some(keyMatch);
    const next = exists ? favs.filter((x) => !keyMatch(x)) : [{ plugin: vst.plugin, name: vst.name || '' }, ...favs].slice(0, 16);
    saveVstFavs(next);
    renderVstFavChips();
    toast(exists ? '已取消收藏该插件' : `已收藏插件：${vst.name || baseName(vst.plugin)}`);
  });
  on('vstNameText', 'input', (e) => {
    const val = e.target.value.trim();
    if (vst.names && vst.names.length) renderVstSubOptions(val);
    else vst.name = val || null;
  });
  on('vstRender', 'click', () => vstRenderNow());
  on('vstRestore', 'click', () => vstRestore());
  renderVstFavChips();
  syncVstEditorButtons();

  // 3.5.0 接收本机插件原厂窗口透传回来的安全热键与实时音频流
  if (sb && typeof sb.on === 'function') {
    sb.on('vst:hotkey', (action) => {
      if (action === 'play-toggle') togglePlay();
      else if (action === 'prev-track') { stepSelection(-1); const cur = state.byPath.get(state.focusPath); if (cur) void playItem(cur); }
      else if (action === 'next-track') { stepSelection(1); const cur = state.byPath.get(state.focusPath); if (cur) void playItem(cur); }
      else if (action === 'loop-toggle') {
        state.loop = !state.loop;
        player.setLoop(state.loop);
        updateTransport();
        scheduleSave();
      } else if (action === 'fx-bypass') {
        if (vst.editorOpen) {
          vst.bypass = !vst.bypass;
          syncVstEditorButtons();
          void sb.invoke('vst:live-cmd', { cmd: 'mix', bypass: !!vst.bypass }).catch(() => {});
          toast(vst.bypass ? '原厂插件已实时旁通（听干声）' : '原厂插件实时生效中');
        } else {
          fxBypass();
        }
      }
    });
    sb.on('vst:live-pcm', (pkt) => {
      if (!pkt || !pkt.pcm || !player.vstLive || !player.vstLive.active) return;
      player.pushVstLivePcm(pkt.pos, pkt.pcm);
    });
    player.vstLive.onDrainedEnd = () => {
      state.playing = false;
      updateTransport();
      scheduleRender();
    };
    sb.on('vst:live-ended', () => {
      if (!player.vstLive || !player.vstLive.active) return;
      // 等 FIFO 队列中剩余的 150~350ms 尾音完整播完后再切为停止态，绝不截断短音效尾巴
      if (player.vstLive.totalFrames > 0) {
        player.vstLive.endedPending = true;
      } else {
        player.vstLive.playing = false;
        state.playing = false;
        updateTransport();
        scheduleRender();
      }
    });
  }
}

function openVstPanel() {
  vst.open = true;
  openFxPanel('vst');
}

function closeVstPanel() {
  vst.open = false;
  if (fxOpen && $('fxPanel')?.dataset.fxTab === 'vst') closeFxPanel();
}

function getFilteredVstPlugins() {
  const cat = vst.activeCat || 'all';
  const q = vst.searchQuery || '';
  return vst.plugins.filter((p) => {
    if (cat !== 'all' && !(Array.isArray(p.cats) && p.cats.includes(cat))) return false;
    if (q && !String(p.name || '').toLowerCase().includes(q)) return false;
    return true;
  });
}

function renderVstSelectOptions() {
  const sel = document.getElementById('vstPlugin');
  if (!sel) return;
  const list = getFilteredVstPlugins();
  if (!list.length) {
    sel.innerHTML = vst.plugins.length
      ? '<option value="">（当前分类/筛选无匹配插件）</option>'
      : '<option value="">（没找到 VST3 / AU）</option>';
    return;
  }
  sel.innerHTML = list.map((p) => {
    const idx = vst.plugins.indexOf(p);
    return `<option value="${idx}">${escapeHtml(p.name)}${p.format === 'AU' ? ' [AU]' : ''}</option>`;
  }).join('');
  const curIdx = vst.plugins.findIndex((p) => p.path === vst.plugin);
  if (curIdx >= 0 && list.includes(vst.plugins[curIdx])) {
    sel.value = String(curIdx);
  } else {
    sel.value = String(vst.plugins.indexOf(list[0]));
  }
}

function renderVstBrowser() {
  const bar = document.getElementById('vstCatBar');
  const grid = document.getElementById('vstCatGrid');
  const cntEl = document.getElementById('vstParamCount');
  if (!bar || !grid) return;

  // 统计各分类数量（多标签插件会同时计入每个所属分类）
  const counts = { all: vst.plugins.length };
  for (const c of VST_CATEGORIES) if (c.id !== 'all') counts[c.id] = 0;
  for (const p of vst.plugins) {
    for (const cid of (p.cats || ['other'])) {
      if (counts[cid] != null) counts[cid]++;
    }
  }

  bar.innerHTML = VST_CATEGORIES.map((c) => {
    const n = counts[c.id] || 0;
    const cls = `fx-vst-cat-pill${vst.activeCat === c.id ? ' active' : ''}${c.id !== 'all' && n === 0 ? ' empty' : ''}`;
    return `<button type="button" class="${cls}" data-vst-cat="${c.id}" style="--cat-col:${c.color}" role="tab" aria-selected="${vst.activeCat === c.id}">
      <span class="fx-vst-cat-dot"></span>
      <span>${escapeHtml(tr(c.label))}</span>
      <span class="fx-vst-cat-cnt">${n}</span>
    </button>`;
  }).join('');
  for (const btn of bar.querySelectorAll('[data-vst-cat]')) {
    btn.addEventListener('click', () => {
      vst.activeCat = btn.dataset.vstCat || 'all';
      renderVstBrowser();
    });
  }

  renderVstSelectOptions();
  const list = getFilteredVstPlugins();
  if (cntEl) {
    const activeMeta = VST_CAT_MAP[vst.activeCat] || VST_CATEGORIES[0];
    cntEl.textContent = `${tr(activeMeta.short)} · ${list.length}/${vst.plugins.length}`;
  }
  if (!list.length) {
    grid.innerHTML = `<p class="setting-desc small" style="grid-column:1/-1;padding:8px 2px">${escapeHtml(tr(vst.plugins.length ? '当前分类或搜索词下没有匹配的插件。' : '尚未扫描到 64 位 VST3 / AU 插件，请点击左侧「扫描」。'))}</p>`;
    return;
  }

  grid.innerHTML = list.map((p) => {
    const idx = vst.plugins.indexOf(p);
    const active = p.path === vst.plugin;
    const tagsHtml = (p.cats || ['other']).map((cid) => {
      const m = VST_CAT_MAP[cid];
      if (!m) return '';
      return `<span class="fx-vst-mini-tag" style="--tag-col:${m.color}">${escapeHtml(tr(m.short))}</span>`;
    }).join('');
    return `<button type="button" class="fx-vst-card${active ? ' active' : ''}" data-vst-idx="${idx}" title="${escapeHtml(p.name)} — ${escapeHtml(tr('单击选中/无缝切换，双击直接打开原厂界面'))}">
      <span class="fx-vst-card-name" data-i18n-skip="1">${escapeHtml(p.name)}</span>
      <span class="fx-vst-card-tags">${tagsHtml}</span>
    </button>`;
  }).join('');

  for (const card of grid.querySelectorAll('[data-vst-idx]')) {
    card.addEventListener('click', () => {
      const idx = card.dataset.vstIdx;
      const sel = document.getElementById('vstPlugin');
      if (sel) sel.value = idx;
      void switchVstPluginSeamless(() => vstPick(idx));
    });
    card.addEventListener('dblclick', async () => {
      if (vst.editorOpen || vst._switchingPlugin) return;
      const idx = card.dataset.vstIdx;
      const sel = document.getElementById('vstPlugin');
      if (sel) sel.value = idx;
      await vstPick(idx);
      void vstOpenEditor();
    });
  }
}

async function vstScan() {
  ensureVstDom();
  vstStatus('正在扫描 VST3…', 'busy');
  const res = await sb.invoke('plugins:scan');
  if (!res || !res.ok) {
    vstStatus('扫描失败：' + (res && res.error ? res.error : '未知原因'), 'err');
    return;
  }
  // 3.5.0 去重（部分 VST3 bundle 内含同名子 .vst3，优先保留顶层 bundle）+ 自动过滤纯乐器/合成器/ARA 桥接
  const hiddenInst = loadHiddenVstInstruments();
  const rawList = (res.plugins || []).filter((p) => /\.(vst3|component)$/i.test(p.path));
  const dedup = new Map();
  let skippedInst = 0;
  for (const p of rawList) {
    if (isNonEffectVstPlugin(p) || hiddenInst.has(p.path)) {
      skippedInst++;
      continue;
    }
    const key = `${(p.format || 'VST3').toLowerCase()}|${String(p.name || '').trim().toLowerCase()}`;
    const prev = dedup.get(key);
    const isInner = /[\\/]contents[\\/]/i.test(p.path || '');
    if (!prev || (/[\\/]contents[\\/]/i.test(prev.path || '') && !isInner)) {
      dedup.set(key, { ...p, cats: classifyVstPlugin(p) });
    }
  }
  vst.plugins = Array.from(dedup.values()).sort((a, b) => a.name.localeCompare(b.name));
  renderVstBrowser();
  if (vst.plugins.length) {
    const curIdx = vst.plugins.findIndex((p) => p.path === vst.plugin);
    const pickIdx = curIdx >= 0 ? String(curIdx) : '0';
    const sel = document.getElementById('vstPlugin');
    if (sel) sel.value = pickIdx;
    vstStatus(`就绪 · ${vst.plugins.length} 插件`);
    vstPick(pickIdx);
  } else {
    vstStatus('未检测到 64 位 VST3 / AU 效果器', 'err');
  }
}

async function vstPick(value) {
  ensureVstDom();
  const idx = Number(value);
  vst.plugin = vst.plugins[idx] ? vst.plugins[idx].path : null;
  vst.name = null;
  vst.names = [];
  vst.params = [];
  vst.values = {};
  vst.rawState = null;
  document.getElementById('vstParamBox').innerHTML = '';
  const grid = document.getElementById('vstCatGrid');
  if (grid) {
    for (const card of grid.querySelectorAll('[data-vst-idx]')) {
      card.classList.toggle('active', Number(card.dataset.vstIdx) === idx);
    }
  }
  const nameRow = document.getElementById('vstNameRow');
  if (!vst.plugin) { nameRow.style.display = 'none'; return; }

  nameRow.style.display = 'flex';
  document.getElementById('vstNameText').value = '';
  const cache = loadVstNamesCache();
  if (Array.isArray(cache[vst.plugin]) && cache[vst.plugin].length) {
    vst.names = cache[vst.plugin];
    renderVstSubOptions('');
    vstStatus(`已载入 ${vst.names.length} 个子插件`);
    return;
  }
  vst.name = null;
  document.getElementById('vstName').innerHTML = '<option value="">（子插件）</option>';
  vstStatus(`就绪 · ${vst.plugins[idx]?.name || 'VST3'}`);
}

async function vstListNames(forceRefresh = false) {
  if (!vst.plugin) { vstStatus('先选插件', 'err'); return; }
  const cache = loadVstNamesCache();
  if (!forceRefresh && Array.isArray(cache[vst.plugin]) && cache[vst.plugin].length) {
    vst.names = cache[vst.plugin];
    renderVstSubOptions(document.getElementById('vstNameText').value);
    vstStatus(`已载入 ${vst.names.length} 个子插件`);
    return;
  }
  const btn = document.getElementById('vstNames');
  btn.disabled = true;
  vstStatus('列举子插件中…', 'busy');
  const res = await sb.invoke('vst:names', { plugin: vst.plugin });
  btn.disabled = false;
  if (!res || !res.ok) {
    vstStatus('列举失败：' + ((res && res.error) || '未知原因'), 'err');
    return;
  }
  const names = (res.names || []).filter(Boolean);
  if (!names.length) { vstStatus('无子插件', 'err'); return; }
  cache[vst.plugin] = names;
  saveVstNamesCache(cache);
  vst.names = names;
  renderVstSubOptions(document.getElementById('vstNameText').value);
  vstStatus(`已缓存 ${names.length} 个子插件`);
}

async function vstLoadParams() {
  if (!vst.plugin) { vstStatus('先选插件', 'err'); return; }
  vstStatus('读取参数中…', 'busy');
  const res = await sb.invoke('vst:params', {
    plugin: vst.plugin,
    pluginName: vst.name,
  });
  if (!res || !res.ok) {
    vstStatus('读参数失败：' + (res && res.error ? res.error : '未知原因'), 'err');
    return;
  }
  vst.params = (res.params || []).filter((p) => typeof p.min_value === 'number' && typeof p.max_value === 'number' && p.max_value > p.min_value);
  vst.values = {};
  for (const p of vst.params) {
    vst.values[p.name] = typeof p.value === 'number' ? p.value : p.min_value;
  }
  renderVstParams();
  vstStatus(`${res.name || 'VST'} · ${vst.params.length} params`);
}

function renderVstParams() {
  const box = document.getElementById('vstParamBox');
  const cntEl = document.getElementById('vstParamCount');
  if (cntEl) cntEl.textContent = vst.params.length ? `${vst.params.length} 项参数` : '未读取';
  if (!vst.params.length) {
    box.innerHTML = '<p class="setting-desc small">这个插件没有暴露数值参数（可点击左侧「打开原厂界面」可视化调参）。</p>';
    return;
  }
  box.innerHTML = vst.params.slice(0, 48).map((p) => {
    const v = vst.values[p.name];
    const step = (p.max_value - p.min_value) / 200;
    return `<label class="vst-param">
      <span class="vst-param-name" title="${escapeHtml(p.name)}">${escapeHtml(p.name)}</span>
      <input type="range" data-param="${escapeHtml(p.name)}" min="${p.min_value}" max="${p.max_value}" step="${step}" value="${v}">
      <span class="vst-param-val" data-for="${escapeHtml(p.name)}">${fmtVstValue(p.name)}</span>
    </label>`;
  }).join('');
  for (const el of box.querySelectorAll('input[type=range]')) {
    el.addEventListener('input', (e) => {
      const name = e.target.dataset.param;
      vst.values[name] = Number(e.target.value);
      vst.paramsDirty = true;
      const out = box.querySelector(`[data-for="${CSS.escape(name)}"]`);
      if (out) out.textContent = fmtVstValue(name);
    });
  }
}

function fmtVstValue(name) {
  const p = vst.params.find((x) => x.name === name);
  const v = vst.values[name];
  if (!p || typeof v !== 'number') return '';
  const span = p.max_value - p.min_value;
  const txt = span >= 20 ? v.toFixed(1) : v.toFixed(3);
  return p.label && p.label !== 'None' ? `${txt} ${p.label}` : txt;
}

function currentVstItem() {
  return state.byPath.get(state.currentPath) || null;
}

/** 3.5.0 将原厂插件渲染结果（或还原后的原文件）立即同步到条目和播放器，保证按空格立刻听到最新声音 */
function applyVstAudioPathToItem(it, outPath, isRestored = false) {
  if (!it) return;
  if (isRestored) {
    delete it.vstPath;
    it.playPath = it.transcodePath || it.path;
  } else if (outPath) {
    it.vstPath = outPath;
    it.playPath = outPath;
  }
  pendingDirtyPaths.add(it.path);
  pendingDirtyItems.set(it.path, it);
  scheduleSave();
  if (state.currentPath === it.path && !(player.vstLive && player.vstLive.active)) {
    const wasPlaying = !!state.playing;
    if (wasPlaying) {
      player.pause();
      state.playing = false;
    }
    const nextUrl = audioUrl(it.playPath || it.path);
    player.setUrl(nextUrl);
    updateTransport();
  }
  syncFxUI();
  if (typeof window.syncWaveDragBtn === 'function') window.syncWaveDragBtn(it);
  requestAnimationFrame(() => { scheduleRender(); updateWavePanel(); });
}

function renderVstDirectStateCard(pluginName, detailText, tagText = '原厂直出') {
  // 3.5.0 右侧已升级为「本机插件分类库」，不再覆写右侧插件列表；简洁更新状态徽标即可
  const cntEl = document.getElementById('vstParamCount');
  if (cntEl && tagText) cntEl.title = `${pluginName || '插件'}：${detailText || ''}`;
}

async function vstOpenEditor() {
  if (!vst.plugin) { vstStatus('先选插件', 'err'); return; }
  if (vst.busy || vst.editorOpen) return;
  const it = currentVstItem() || state.byPath.get(state.focusPath) || null;
  const wasPlaying = !!state.playing;
  const curPos = (it && it.path === state.currentPath) ? (player.currentTime || 0) : 0;
  const clip = it ? trimmableClip(it) : null;

  vst.busy = true;
  vst.editorOpen = true;
  syncVstEditorButtons();
  vstStatus('● 实时监听中', 'busy');

  if (it && !it.missing) {
    if (state.currentPath !== it.path) {
      state.currentPath = it.path;
      updateNowPlayingArt(it);
      updateWavePanel();
    }
    const initDur = Number(it.meta && it.meta.duration) || player.duration || 0;
    player.enableVstLive(curPos, initDur, wasPlaying);
    if (wasPlaying) {
      state.playing = true;
      updateTransport();
    }
  }

  let res = null;
  try {
    res = await sb.invoke('vst:open-editor', {
      plugin: vst.plugin,
      pluginName: vst.name,
      params: vst.values,
      rawStateBase64: vst.rawState || null,
      // 只要已有原厂状态，就严格恢复原厂二进制状态，绝不用参数快调覆盖
      applyParamValues: !vst.rawState && !!vst.paramsDirty,
      pinned: !!vst.pinned,
      liveAudio: true,
      audioPath: (it && !it.missing) ? it.path : null,
      targetSampleRate: player.ctx ? player.ctx.sampleRate : 48000,
      initPos: curPos,
      initPlaying: wasPlaying,
      initLoop: !!state.loop,
      wetDry: vst.wetDry,
      initBypass: !!vst.bypass,
      clipStart: clip ? clip.start : 0,
      clipEnd: clip ? clip.end : 0
    });
  } finally {
    player.disableVstLive();
    vst.busy = false;
    vst.editorOpen = false;
    syncVstEditorButtons();
    if (!vst._switchingPlugin && state.playing) {
      state.playing = false;
      updateTransport();
    }
  }
  const syncPlayerToCurrentAfterExit = () => {
    const cur = currentVstItem() || it;
    if (!cur || cur.missing) return;
    const wantUrl = audioUrl(cur.playPath || cur.path);
    if (player.url !== wantUrl) player.setUrl(wantUrl);
  };
  if (!res || !res.ok) {
    if (vst._switchingPlugin) return;
    syncPlayerToCurrentAfterExit();
    if (res && res.isInstrument && vst.plugin) {
      rememberHiddenVstInstrument(vst.plugin);
      vst.plugins = vst.plugins.filter((p) => p.path !== vst.plugin);
      renderVstBrowser();
      if (vst.plugins.length) vstPick('0');
    }
    vstStatus((res && res.error) ? res.error : '打开原厂界面失败：未知原因', 'err');
    return;
  }
  // 若正在无缝切换插件，旧插件关窗后直接让位给新插件，不覆盖音频
  if (vst._switchingPlugin) return;
  if (res.rawStateBase64) {
    vst.rawState = res.rawStateBase64;
    vst.paramsDirty = false;
  }
  const activeItem = currentVstItem() || it;
  const plugTitle = res.name || vst.name || baseName(vst.plugin);
  if (res.bypass || vst.bypass) {
    syncPlayerToCurrentAfterExit();
    vstStatus(`${plugTitle} · Bypassed`, 'ok');
    renderVstDirectStateCard(plugTitle, 'Bypassed', '已旁通');
    return;
  }
  if (res.renderedPath && activeItem) {
    vst.lastOut = res.renderedPath;
    applyVstAudioPathToItem(activeItem, res.renderedPath, false);
    const mb = ((Number(res.renderedBytes) || 0) / 1024 / 1024).toFixed(1);
    vstStatus(`已应用 · ${plugTitle} (${mb} MB · ${Math.round(vst.wetDry * 100)}% Wet)`, 'ok');
    renderVstDirectStateCard(plugTitle, `${Math.round(vst.wetDry * 100)}% Wet`, '已应用');
    toast(`已应用「${plugTitle}」`);
    return;
  }
  vstStatus(`已保存 · ${plugTitle}`, 'ok');
  if (activeItem) {
    await vstRenderNow();
  }
}

async function vstRenderNow() {
  const it = currentVstItem();
  if (!it) { vstStatus('请先选择音频', 'err'); return; }
  if (!vst.plugin) { vstStatus('先选插件', 'err'); return; }
  if (vst.busy) return;
  vst.busy = true;
  syncVstEditorButtons();
  vstStatus('渲染中…', 'busy');
  const t0 = performance.now();
  const res = await sb.invoke('vst:render', {
    plugin: vst.plugin,
    pluginName: vst.name,
    path: it.path,
    params: vst.values,
    rawStateBase64: vst.rawState || null,
    applyParamValues: !vst.rawState || !!vst.paramsDirty,
    wetDry: vst.wetDry,
    label: vst.name || undefined,
    tailSeconds: 0.6,
  });
  vst.busy = false;
  syncVstEditorButtons();
  if (!res || !res.ok) {
    vstStatus('渲染失败：' + (res && res.error ? res.error : '未知原因'), 'err');
    return;
  }
  vst.lastOut = res.path;
  const ms = Math.round(performance.now() - t0);
  applyVstAudioPathToItem(it, res.path, false);
  const plugTitle = vst.name || baseName(vst.plugin);
  vstStatus(`已应用 · ${plugTitle} (${ms} ms · ${Math.round(vst.wetDry * 100)}% Wet)`, 'ok');
  renderVstDirectStateCard(plugTitle, `${Math.round(vst.wetDry * 100)}% Wet`, '已应用');
  toast(`已应用「${plugTitle}」`);
}

function vstRestore() {
  const it = currentVstItem();
  if (!it) { vstStatus('请先选择音频', 'err'); return; }
  applyVstAudioPathToItem(it, it.path, true);
  vstStatus('已还原原始音频');
  renderVstDirectStateCard('已还原', '', '原始');
  toast('已还原成原始音频');
}

// ---------------------------------------------------------------------------
// 内置采样器
//
// 把当前选中的素材当成一条 one-shot 采样：变调、截取区间、循环、包络、滤波、声像。
// 键盘/按钮只做"试听"；点「渲染成这个版本」才会离线渲染成 WAV 落进 cache\sampler，
// 并把这条素材的播放与拖出换成那份文件（和 VST 渲染一个套路，随时可还原）。
// 采样源永远是原始文件（it.path），不会在已渲染版本上再叠一层。
// ---------------------------------------------------------------------------

const samplerUi = {
  open: false,
  busy: false,
  ctx: null,
  buffer: null,
  bufferKey: '',
  voice: null,
};

function samplerStatus(text, kind = '') {
  const el = document.getElementById('spStatus');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'ai-status' + (kind ? ' ' + kind : '');
}

function samplerItem() {
  return state.byPath.get(state.currentPath) || null;
}

function samplerCtx() {
  if (!samplerUi.ctx) {
    samplerUi.ctx = new AudioContext({ latencyHint: 'interactive' });
    if (studioAudioOutCtl) void studioAudioOutCtl.applyToContext(samplerUi.ctx);
  }
  if (samplerUi.ctx.state === 'suspended') samplerUi.ctx.resume().catch(() => {});
  return samplerUi.ctx;
}

/** 解码采样源；同一个文件只解一次。 */
async function samplerLoadBuffer(force = false) {
  const it = samplerItem();
  if (!it) throw new Error('先在列表里选一条音频');
  const src = it.path;
  // 缓存键带上大小和修改时间：源文件被替换过就不会拿旧的解码结果
  const key = `${src}|${it.size || 0}|${it.mtimeMs || 0}`;
  if (!force && samplerUi.buffer && samplerUi.bufferKey === key) return samplerUi.buffer;
  const ctx = samplerCtx();
  const url = audioUrl(src);
  const res = await fetch(url);
  if (!res.ok) throw new Error('读不到源文件（' + res.status + '）');
  const data = await res.arrayBuffer();
  const buf = await ctx.decodeAudioData(data.slice(0));
  samplerUi.buffer = buf;
  samplerUi.bufferKey = key;
  return buf;
}

const SAMPLER_SLIDERS = [
  { id: 'spPitch', key: 'pitch', min: -24, max: 24, step: 1, fmt: (v) => (v > 0 ? '+' : '') + v + ' 半音' },
  { id: 'spFine', key: 'fine', min: -100, max: 100, step: 1, fmt: (v) => (v > 0 ? '+' : '') + v + ' 音分' },
  { id: 'spAttack', key: 'attack', min: 0, max: 2, step: 0.005, fmt: (v) => v.toFixed(v < 0.1 ? 3 : 2) + ' s' },
  { id: 'spDecay', key: 'decay', min: 0.01, max: 3, step: 0.01, fmt: (v) => v.toFixed(2) + ' s' },
  { id: 'spSustain', key: 'sustain', min: 0, max: 100, step: 1, fmt: (v) => v + '%' },
  { id: 'spRelease', key: 'release', min: 0.01, max: 4, step: 0.01, fmt: (v) => v.toFixed(2) + ' s' },
  { id: 'spLp', key: 'lp', min: 200, max: 20000, step: 50, fmt: (v) => (v >= 1000 ? (v / 1000).toFixed(1) + ' kHz' : v + ' Hz') },
  { id: 'spHp', key: 'hp', min: 10, max: 2000, step: 5, fmt: (v) => v + ' Hz' },
  { id: 'spGain', key: 'gainDb', min: -60, max: 12, step: 0.5, fmt: (v) => (v > 0 ? '+' : '') + v.toFixed(1) + ' dB' },
  { id: 'spPan', key: 'pan', min: -100, max: 100, step: 1, fmt: (v) => (v === 0 ? '居中' : (v < 0 ? '左 ' : '右 ') + Math.abs(v) + '%') }
];

function samplerRowHtml(s) {
  return `<div class="setting-row spread"><span class="mini-label">${s.label}</span><span class="muted" id="${s.id}Val"></span></div>
      <input type="range" class="inline-range" id="${s.id}" min="${s.min}" max="${s.max}" step="${s.step}">`;
}

function ensureSamplerDom() {
  if (document.getElementById('samplerPanel')) return;
  const scrim = document.createElement('div');
  scrim.className = 'settings-scrim hidden';
  scrim.id = 'samplerScrim';

  const panel = document.createElement('aside');
  panel.className = 'settings hidden';
  panel.id = 'samplerPanel';
  const pitchRows = [
    { ...SAMPLER_SLIDERS[0], label: '音高' },
    { ...SAMPLER_SLIDERS[1], label: '微调' }
  ];
  const envRows = [
    { ...SAMPLER_SLIDERS[2], label: '启动 (Attack)' },
    { ...SAMPLER_SLIDERS[3], label: '衰减 (Decay)' },
    { ...SAMPLER_SLIDERS[4], label: '延音 (Sustain)' },
    { ...SAMPLER_SLIDERS[5], label: '释放 (Release)' }
  ];
  const outRows = [
    { ...SAMPLER_SLIDERS[6], label: '低通 (LPF)' },
    { ...SAMPLER_SLIDERS[7], label: '高通 (HPF)' },
    { ...SAMPLER_SLIDERS[8], label: '音量 (Gain)' },
    { ...SAMPLER_SLIDERS[9], label: '声像 (Pan)' }
  ];
  panel.innerHTML = `
    <div class="settings-head sp-modal-head">
      <div class="sp-head-left">
        <h3>采样器</h3>
        <span class="sp-source-pill" id="spSource" data-i18n-skip="1">未选择</span>
      </div>
      <div class="sp-head-right">
        <span class="mini-label">循环</span>
        <div class="seg" id="spLoop">
          <button class="seg-btn active" data-v="off">关</button>
          <button class="seg-btn" data-v="on">开</button>
        </div>
        <button class="icon-btn" id="spClose" title="关闭 (Esc)">✕</button>
      </div>
    </div>
    <div class="settings-body sp-studio-body">
      <div class="ai-status sp-status-bar" id="spStatus">选一条音频，调整参数后点「试听」或弹奏下方钢琴键盘</div>
      <div class="sp-modules">
        <div class="sp-mod-card">
          <div class="sp-mod-title">区间与音调</div>
          <div class="setting-row spread"><span class="mini-label">起点</span><span class="muted mono" id="spStartVal">00:00.000</span></div>
          <input type="range" class="inline-range" id="spStart" min="0" max="1" step="0.005">
          <div class="setting-row spread"><span class="mini-label">终点</span><span class="muted mono" id="spEndVal">整段</span></div>
          <input type="range" class="inline-range" id="spEnd" min="0" max="1" step="0.005">
          ${pitchRows.map((s) => samplerRowHtml(s)).join('\n          ')}
        </div>
        <div class="sp-mod-card">
          <div class="sp-mod-title">包络 (ADSR)</div>
          ${envRows.map((s) => samplerRowHtml(s)).join('\n          ')}
        </div>
        <div class="sp-mod-card">
          <div class="sp-mod-title">滤波与输出</div>
          ${outRows.map((s) => samplerRowHtml(s)).join('\n          ')}
        </div>
      </div>
      <div class="sp-kb-card">
        <div class="sp-kb-head">
          <span class="sp-mod-title">键盘试听</span>
          <span class="sp-kb-hint">点击琴键，或按键盘 A W S E D F T G Y H U J K 实时演奏</span>
        </div>
        <div class="sp-keys" id="spKeys"></div>
        <div class="sp-foot-bar">
          <div class="sp-foot-btns">
            <button class="btn small" id="spPlay">▶ 试听</button>
            <button class="btn small primary" id="spRender">✦ 渲染成这个版本</button>
            <button class="btn small ghost" id="spRestore">还原原始</button>
          </div>
          <span class="sp-foot-note" id="spNote">渲染结果接管试听与拖出（原文件不动）</span>
        </div>
      </div>
    </div>`;
  document.body.appendChild(scrim);
  document.body.appendChild(panel);

  const keys = document.getElementById('spKeys');
  const names = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B', 'C'];
  for (let i = 0; i < 13; i++) {
    const b = document.createElement('button');
    b.className = 'sp-key' + (names[i].includes('#') ? ' black' : '');
    b.dataset.semi = String(i);
    b.textContent = names[i] + (i === 12 ? '5' : '4');
    keys.appendChild(b);
  }

  document.getElementById('spClose').addEventListener('click', () => closeSamplerPanel());
  scrim.addEventListener('click', () => closeSamplerPanel());
  document.getElementById('spPlay').addEventListener('click', () => {
    if (samplerUi.voice) { samplerStop(); return; }
    samplerPreview(0, true);
  });
  document.getElementById('spRender').addEventListener('click', () => samplerRender());
  document.getElementById('spRestore').addEventListener('click', () => samplerRestore());
  document.getElementById('spLoop').addEventListener('click', (e) => {
    const b = e.target.closest('[data-v]');
    if (!b) return;
    samplerSet({ loop: b.dataset.v });
  });
  for (const s of SAMPLER_SLIDERS) {
    const el = document.getElementById(s.id);
    if (!el) continue;
    el.addEventListener('input', () => {
      const raw = Number(el.value);
      const v = s.key === 'sustain' ? raw / 100 : s.key === 'pan' ? raw / 100 : raw;
      samplerSet({ [s.key]: v });
    });
  }
  document.getElementById('spStart').addEventListener('input', (e) => samplerSet({ start: Number(e.target.value) }));
  document.getElementById('spEnd').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    samplerSet({ end: v >= samplerDuration() - 0.005 ? null : v });
  });
  keys.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('[data-semi]');
    if (!b) return;
    b.setPointerCapture(e.pointerId);
    samplerPreview(Number(b.dataset.semi), false);
  });
  // 松手可能落在键外，所以挂在 window 上，避免"一直响"
  window.addEventListener('pointerup', () => { if (samplerUi.voice) samplerStop(); });
  window.addEventListener('pointercancel', () => { if (samplerUi.voice) samplerStop(); });
}

function samplerDuration() {
  return samplerUi.buffer ? samplerUi.buffer.duration : 0;
}

function samplerSyncUI() {
  const p = state.sampler;
  for (const s of SAMPLER_SLIDERS) {
    const el = document.getElementById(s.id);
    const lab = document.getElementById(s.id + 'Val');
    if (!el || !lab) continue;
    const raw = s.key === 'sustain' || s.key === 'pan' ? Math.round(p[s.key] * 100) : p[s.key];
    el.value = String(raw);
    lab.textContent = s.fmt(raw);
  }
  const dur = samplerDuration();
  const startEl = document.getElementById('spStart');
  const endEl = document.getElementById('spEnd');
  if (startEl && endEl) {
    const max = Math.max(0.01, dur || 1);
    startEl.max = endEl.max = String(max.toFixed(3));
    const win = dur ? samplerWindow(p, dur) : { start: 0, end: max };
    startEl.value = String(win.start.toFixed(3));
    endEl.value = String(win.end.toFixed(3));
  }
  const startLab = document.getElementById('spStartVal');
  const endLab = document.getElementById('spEndVal');
  const win = dur ? samplerWindow(p, dur) : null;
  if (startLab) startLab.textContent = win ? fmtTC(win.start) : '00:00.000';
  if (endLab) endLab.textContent = win ? (p.end === null ? '整段（到结尾）' : fmtTC(win.end)) : '整段';
  const loop = document.getElementById('spLoop');
  if (loop) {
    for (const b of loop.querySelectorAll('[data-v]')) {
      b.classList.toggle('active', b.dataset.v === p.loop);
    }
  }
  const it = samplerItem();
  const src = document.getElementById('spSource');
  if (src) src.textContent = it ? it.name : '未选择';
  const play = document.getElementById('spPlay');
  if (play) play.textContent = samplerUi.voice ? '停止' : '试听';
}

function samplerSet(patch) {
  state.sampler = clampSampler({ ...state.sampler, ...patch });
  samplerSyncUI();
  scheduleSave();
}

function samplerStop() {
  if (samplerUi.voice) {
    try { samplerUi.voice.stop(); } catch { /* 已停止 */ }
    samplerUi.voice = null;
  }
  samplerSyncUI();
}

async function samplerPreview(semiOffset, holdFixed) {
  const it = samplerItem();
  if (!it) { samplerStatus('先在列表里选一条音频', 'err'); return; }
  try {
    const buf = await samplerLoadBuffer();
    samplerStop();
    const ctx = samplerCtx();
    const voice = playSamplerNote(ctx, buf, state.sampler, semiOffset, ctx.destination);
    samplerUi.voice = voice;
    samplerSyncUI();
    samplerStatus(`试听 ${semiOffset > 0 ? '+' : ''}${semiOffset} 半音（${fmtTC(samplerWindow(state.sampler, buf.duration).start)} 起）`);
    if (holdFixed) {
      const p = state.sampler;
      const body = (samplerWindow(p, buf.duration).end - samplerWindow(p, buf.duration).start) / Math.pow(2, (p.pitch + p.fine / 100 + semiOffset) / 12);
      const wait = Math.min(8, body + p.attack + p.decay + 0.05);
      setTimeout(() => {
        if (samplerUi.voice === voice) samplerStop();
      }, wait * 1000);
    }
  } catch (err) {
    samplerStatus('读不了这条音频：' + String(err && err.message ? err.message : err), 'err');
  }
}

async function samplerRender() {
  const it = samplerItem();
  if (!it) { samplerStatus('先在列表里选一条音频', 'err'); return; }
  if (samplerUi.busy) return;
  samplerUi.busy = true;
  samplerStop();
  samplerStatus('正在渲染…', 'busy');
  const t0 = performance.now();
  try {
    const buf = await samplerLoadBuffer();
    const out = await renderSampler(buf, state.sampler, { sampleRate: buf.sampleRate });
    const wav = encodeWav24(out);
    const base = String(it.name || 'audio').replace(/\.[^.]+$/, '');
    const res = await sb.invoke('audio:sampler-wav', {
      buffer: wav,
      base,
      sig: samplerSig(state.sampler, it.path),
      // 血缘：这条派生自谁、用了哪套采样器参数（1.9.0）
      parent: it.path,
      params: { ...state.sampler },
    });
    if (!res || !res.ok) throw new Error((res && res.reason) || '写入失败');
    it.samplerPath = res.path;
    it.playPath = res.path;
    scheduleSave();
    const ms = Math.round(performance.now() - t0);
    samplerStatus(`渲染好了（${(res.bytes / 1024).toFixed(0)} KB，${ms} ms），已改用这份文件播放/拖出`, 'ok');
    toast('采样器版本已生效，已切到这一版播放');
    requestAnimationFrame(() => { scheduleRender(); updateWavePanel(); });
    playItem(it);
  } catch (err) {
    samplerStatus('渲染失败：' + String(err && err.message ? err.message : err), 'err');
  } finally {
    samplerUi.busy = false;
  }
}

function samplerRestore() {
  const it = samplerItem();
  if (!it) { samplerStatus('先选一条音频', 'err'); return; }
  delete it.samplerPath;
  it.playPath = it.path;
  samplerStop();
  scheduleSave();
  samplerStatus('已还原成原始素材，下次播放就是原文件');
  toast('已还原');
  requestAnimationFrame(() => { scheduleRender(); updateWavePanel(); });
}

function openSamplerPanel() {
  ensureSamplerDom();
  closeOtherDrawers('sampler');
  if (state.infoOpen) closeInfoPanel(true);
  samplerUi.open = true;
  document.getElementById('samplerPanel').classList.remove('hidden');
  document.getElementById('samplerScrim').classList.remove('hidden');
  samplerSyncUI();
  samplerStatus(samplerItem() ? '调好参数点「试听」，满意再「渲染成这个版本」' : '先在列表里选一条音频');
  // 预解码，省得第一次按键要等一下
  samplerLoadBuffer().then(() => samplerSyncUI()).catch(() => {});
}

function closeSamplerPanel() {
  samplerUi.open = false;
  samplerStop();
  const panel = document.getElementById('samplerPanel');
  const scrim = document.getElementById('samplerScrim');
  if (panel) panel.classList.add('hidden');
  if (scrim) scrim.classList.add('hidden');
}

// 面板打开时接管键盘（A W S E D F T G Y H U J K）
(function hookSamplerKeys() {
  const down = new Set();
  window.addEventListener('keydown', (e) => {
    if (!samplerUi.open) return;
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    const k = String(e.key || '').toLowerCase();
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (!(k in KEY_MAP)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (down.has(k)) return;
    down.add(k);
    samplerPreview(KEY_MAP[k], false);
  });
  window.addEventListener('keyup', (e) => {
    const k = String(e.key || '').toLowerCase();
    if (!down.has(k)) return;
    down.delete(k);
    samplerStop();
  });
  window.addEventListener('blur', () => { down.clear(); samplerStop(); });
})();

// 切换素材时把采样源一并换掉
(function hookSamplerFollow() {
  let lastPath = null;
  setInterval(() => {
    if (!samplerUi.open) return;
    if (state.currentPath === lastPath) return;
    lastPath = state.currentPath;
    samplerUi.buffer = null;
    samplerUi.bufferKey = '';
    samplerStop();
    samplerSyncUI();
    samplerLoadBuffer().then(() => samplerSyncUI()).catch(() => {});
  }, 600);
})();


// ===========================================================================
// 2.2.0 工作台增强：标题栏状态、缺失横幅、组合筛选、星级备注/伴生与列定制
// ===========================================================================
function updateTitlebarStatus() {
  const scopeEl = $('titleScope');
  const cntEl = $('titleCount');
  const nowEl = $('titleNowPlaying');
  if (scopeEl) {
    const f = state.filter || { type: 'all' };
    const hasSearch = !!String(state.search || '').trim();
    const hasAdv = countActiveAdvFilters(state.advFilter) > 0;
    const globalActive = (hasSearch || hasAdv) && !!state.searchGlobal && f.type !== 'missing';
    let name = '全部素材';
    if (f.type === 'missing') name = '丢失素材';
    else if (globalActive) name = hasSearch ? '全库搜索' : '全库筛选';
    else if (f.type === 'ai') name = 'AI 音效库';
    else if (f.type === 'format') name = `${f.value || ''} 格式`;
    else if (f.type === 'album') name = `专辑 · ${f.label || f.album || '同目录'}`;
    else if (f.type === 'collection') name = collectionName(f.value) || '资料库';
    else if (f.type === 'category') name = f.value === UNCAT_SENTINEL ? '未分类' : (categoryName(f.value) || '分类');
    scopeEl.textContent = name;
  }
  const albBar = $('albumBanner');
  const albTxt = $('albumBannerText');
  if (albBar && albTxt) {
    const f = state.filter || { type: 'all' };
    const hasGlobal = (!!String(state.search || '').trim() || countActiveAdvFilters(state.advFilter) > 0) && !!state.searchGlobal;
    const isAlb = f.type === 'album' && !hasGlobal;
    albBar.classList.toggle('hidden', !isAlb);
    if (isAlb) {
      const cnt = (state.megaMode ? state.megaTotal : state.view.length).toLocaleString();
      albTxt.textContent = f.album
        ? `同专辑「${f.label || f.album}」· 共 ${cnt} 条音频`
        : `同素材包「${f.label || baseName(f.dir || '')}」· 共 ${cnt} 条音频`;
    }
  }
  if (cntEl) cntEl.textContent = `${(state.megaMode ? state.megaTotal : state.view.length).toLocaleString()} 条`;
  if (nowEl) {
    const cur = state.playing && state.currentPath ? state.byPath.get(state.currentPath) : null;
    nowEl.setAttribute('data-i18n-skip', '1');
    nowEl.textContent = cur ? `▶ ${cur.name}` : '';
    nowEl.classList.toggle('hidden', !cur);
  }
}

function updateMissingBanner() {
  const bar = $('missingBanner');
  const txt = $('missingBannerText');
  if (!bar || !txt) return;
  const f = state.filter || { type: 'all' };
  const totalMiss = missingItemCount();
  const offline = Array.isArray(state.offlineDrives) ? state.offlineDrives : [];
  const viewMiss = state.megaMode ? totalMiss : state.view.filter((it) => it.missing).length;
  // 3.6.2 未找到存储磁盘或存在缺失素材时，在「全部音频」与大库模式下立即显示顶部提示条（不绑定具体盘符名称，多语言即时同步）
  const show = totalMiss > 0 && (offline.length > 0 || f.type === 'missing' || f.type === 'all' || viewMiss > 0);
  bar.classList.toggle('hidden', !show);
  if (show) {
    if (offline.length > 0) {
      txt.textContent = tr(`未找到素材所在磁盘（${totalMiss.toLocaleString()} 条素材暂不可用），请检查连接后重新扫描或一键重定位目录`);
    } else {
      const n = (f.type === 'missing' || f.type === 'all' || state.megaMode) ? totalMiss : viewMiss;
      txt.textContent = tr(`检测到 ${n.toLocaleString()} 条素材文件缺失，可点击重新扫描或一键重定位目录`);
    }
  }
}

function syncSidecarIfEnabled(it) {
  if (!state.sidecarSync || !it || !it.path || it.missing) return;
  sb.invoke('sidecar:write', { filePath: it.path, rating: it.rating || 0, notes: it.notes || '' }).catch(() => {});
}

function setItemRating(it, nextRating, { recordUndo = true } = {}) {
  if (!it) return;
  const prev = Number(it.rating) || 0;
  const val = Math.max(0, Math.min(5, Math.round(Number(nextRating) || 0)));
  if (prev === val) return;
  const apply = (r) => {
    it.rating = r;
    pendingDirtyPaths.add(it.path);
    if (countActiveAdvFilters(state.advFilter) > 0 || state.sort.key === 'rating') computeView();
    scheduleRender();
    if (state.infoOpen && state.currentPath === it.path) renderInfoPanel(it);
    scheduleSave();
    syncSidecarIfEnabled(it);
  };
  apply(val);
  if (recordUndo) {
    pushHistory({ label: `评分 ${it.name} → ${val}★`, undo: () => apply(prev), redo: () => apply(val) });
  }
}

function setItemNotes(it, nextNotes, { recordUndo = true } = {}) {
  if (!it) return;
  const prev = String(it.notes || '');
  const val = String(nextNotes || '').trim();
  if (prev === val) return;
  const apply = (txt) => {
    it.notes = txt;
    rebuildHaystack(it);
    pendingDirtyPaths.add(it.path);
    scheduleRender();
    if (state.infoOpen && state.currentPath === it.path) {
      const ta = $('infoNoteInput');
      if (ta && ta.value !== txt) ta.value = txt;
    }
    scheduleSave();
    syncSidecarIfEnabled(it);
  };
  apply(val);
  if (recordUndo) {
    pushHistory({ label: `修改备注 ${it.name}`, undo: () => apply(prev), redo: () => apply(val) });
  }
}

async function hydrateSidecarForItems(items, { silent = false } = {}) {
  const list = Array.isArray(items) && items.length ? items : state.items;
  const dirs = [...new Set(list.map((it) => it && it.dir).filter(Boolean))];
  if (!dirs.length) return { merged: 0, filesRead: 0 };
  const res = await sb.invoke('sidecar:read-dirs', dirs).catch(() => null);
  if (!res || !res.ok || !res.map) return { merged: 0, filesRead: 0 };
  let merged = 0;
  for (const it of list) {
    const sc = res.map[it.path];
    if (!sc) continue;
    let changed = false;
    if (!it.rating && sc.rating > 0) { it.rating = sc.rating; changed = true; }
    if (!it.notes && sc.notes) { it.notes = sc.notes; rebuildHaystack(it); changed = true; }
    if (changed) { pendingDirtyPaths.add(it.path); merged++; }
  }
  if (merged) {
    computeView();
    scheduleRender();
    scheduleSave();
    const cur = state.byPath.get(state.currentPath);
    if (state.infoOpen && cur) renderInfoPanel(cur);
  }
  if (!silent) {
    toast(merged ? `已从 ${res.filesRead} 个目录伴生清单恢复 ${merged} 条评分/备注` : '未发现可合并的新伴生评分或备注');
  }
  return { merged, filesRead: res.filesRead || 0 };
}

function syncAdvFilterUi() {
  const f = state.advFilter;
  const setV = (id, val) => { const el = $(id); if (el && el.value !== val) el.value = val; };
  setV('fltDurPreset', f.durPreset);
  setV('fltDurMin', f.durMin);
  setV('fltDurMax', f.durMax);
  setV('fltChannels', f.channels);
  setV('fltSampleRate', f.sampleRate);
  setV('fltBitDepth', f.bitDepth);
  setV('fltFormat', f.format);
  setV('fltRating', f.rating);
  setV('fltUcsCat', f.ucsCat);
  const uInp = $('fltUcsInput');
  if (uInp && document.activeElement !== uInp) {
    const cur = String(f.ucsCat || '').toUpperCase();
    if (!cur) uInp.value = '';
    else {
      if (!ucsCatOptionsCache.length) getUcsCatOptions();
      const hit = ucsCatOptionsCache.find((o) => o.key === cur);
      uInp.value = hit ? hit.label : cur;
    }
  }
  const cust = $('fltDurCustom');
  if (cust) cust.classList.toggle('hidden', f.durPreset !== 'custom');

  const n = countActiveAdvFilters(f);
  const badge = $('filterBadge');
  const toggleBtn = $('btnFilterToggle');
  if (badge) { badge.textContent = String(n); badge.classList.toggle('hidden', n === 0); }
  if (toggleBtn) toggleBtn.classList.toggle('active', state.advFilterOpen || n > 0);

  const aiSyncBar = $('aiFilterSyncBar');
  const aiSyncTxt = $('aiFilterSyncText');
  if (aiSyncBar && aiSyncTxt) {
    const bits = describeAdvFilter(f);
    aiSyncBar.classList.toggle('hidden', bits.length === 0);
    if (bits.length) aiSyncTxt.textContent = `已同步技术筛选：${bits.join(' · ')}`;
  }
}

let ucsCatOptionsCache = [];
function getUcsCatOptions() {
  const entries = searchUcs('', 800) || [];
  const cats = new Map();
  for (const e of entries) {
    if (!e || !e.cat) continue;
    const key = String(e.cat).toUpperCase();
    const lp = ucsLocalPair(e);
    if (!cats.has(key)) {
      const label = isEn() ? e.cat : (lp.cat && lp.cat !== e.cat ? `${lp.cat} (${e.cat})` : e.cat);
      const locList = [e.catZh, e.catTw, e.catJa, e.catKo, lp.cat].filter(Boolean).map((x) => String(x).toLowerCase());
      cats.set(key, {
        key,
        keyLo: key.toLowerCase(),
        words: key.toLowerCase().split(/\s+/).filter(Boolean),
        label,
        locList: [...new Set(locList)],
        shorts: new Set()
      });
    }
    const sh = String(e.short || '').trim().toLowerCase();
    if (sh && sh.length >= 3) cats.get(key).shorts.add(sh);
  }
  ucsCatOptionsCache = [...cats.values()]
    .map((o) => ({ ...o, shorts: [...o.shorts] }))
    .sort((a, b) => a.key.localeCompare(b.key));
  return ucsCatOptionsCache;
}

function populateFilterUcsCats() {
  const opts = getUcsCatOptions();
  const hid = $('fltUcsCat');
  const inp = $('fltUcsInput');
  if (hid && inp) {
    const cur = String(hid.value || state.advFilter.ucsCat || '').toUpperCase();
    const hit = opts.find((o) => o.key === cur);
    inp.value = hit ? hit.label : (cur || '');
  }
}

function openColumnConfigMenu(x, y) {
  const actions = LIST_COL_DEFS.filter((c) => !c.lock).map((c) => {
    const visible = !hiddenColsSet.has(c.key);
    return {
      label: `${visible ? '✓ ' : '　 '}${tr(c.label)}`,
      run: () => { toggleColVisibility(c.key); }
    };
  });
  actions.push({ sep: true }, { label: tr('恢复全部默认列与列宽'), run: () => resetColWidths() });
  showContextMenu(x, y, null, actions);
}

function setAdvFilter(patch = {}, { open = null } = {}) {
  state.advFilter = normalizeAdvFilter({ ...state.advFilter, ...patch });
  if (typeof open === 'boolean') {
    state.advFilterOpen = open;
    const bar = $('advFilterBar');
    if (bar) bar.classList.toggle('hidden', !open);
  }
  syncAdvFilterUi();
  computeView();
  scheduleRender();
  if (studioWorkflowCtl) studioWorkflowCtl.refreshSmarts();
}

function resetAdvFilter() {
  state.advFilter = { ...DEFAULT_ADV_FILTER };
  syncAdvFilterUi();
  computeView();
  scheduleRender();
  if (studioWorkflowCtl) studioWorkflowCtl.refreshSmarts();
}

(function initStudio220() {
  // 1) 伴生同步开关状态
  try { state.sidecarSync = localStorage.getItem('sbSidecarSyncV1') === '1'; } catch { state.sidecarSync = false; }
  const chkSc = $('chkSidecarSync');
  if (chkSc) {
    chkSc.checked = state.sidecarSync;
    chkSc.addEventListener('change', () => {
      state.sidecarSync = !!chkSc.checked;
      try { localStorage.setItem('sbSidecarSyncV1', state.sidecarSync ? '1' : '0'); } catch { /* ignore */ }
      toast(state.sidecarSync ? '已开启目录伴生 .soundbin.meta.json 自动同步' : '已关闭目录伴生自动同步');
      const cur = state.byPath.get(state.currentPath);
      if (state.infoOpen && cur) renderInfoPanel(cur);
    });
  }
  const btnScExp = $('btnSidecarExportAll');
  if (btnScExp) btnScExp.addEventListener('click', async () => {
    const sourceItems = state.megaMode ? [...state.byPath.values()] : state.items;
    const targets = sourceItems.filter((it) => it && !it.missing && ((Number(it.rating) || 0) > 0 || (it.notes && it.notes.trim())));
    if (!targets.length) { toast(state.megaMode ? '当前已加载页中没有已评分或带备注的素材' : '当前库里还没有已评分或带备注的素材'); return; }
    const r = await sb.invoke('sidecar:export-batch', targets.map((it) => ({ path: it.path, rating: it.rating || 0, notes: it.notes || '' }))).catch(() => null);
    if (r && r.ok) toast(`已写入 ${r.dirs} 个目录的伴生清单（共 ${r.count} 条评分/备注）`);
    else toast('写入伴生清单失败：' + (r?.error || '未知错误'));
  });
  const btnScImp = $('btnSidecarImportAll');
  if (btnScImp) btnScImp.addEventListener('click', () => void hydrateSidecarForItems(state.megaMode ? [...state.byPath.values()] : state.items, { silent: false }));

  // 2) 组合式高级筛选条 + AI 联合检索
  const btnFlt = $('btnFilterToggle');
  const fltBar = $('advFilterBar');
  if (btnFlt && fltBar) {
    btnFlt.addEventListener('click', () => {
      state.advFilterOpen = fltBar.classList.toggle('hidden') === false;
      btnFlt.setAttribute('aria-expanded', state.advFilterOpen ? 'true' : 'false');
      if (state.advFilterOpen) populateFilterUcsCats();
      syncAdvFilterUi();
    });
  }
  const bindFlt = (id, key, evt = 'change') => {
    const el = $(id);
    if (!el) return;
    el.addEventListener(evt, () => setAdvFilter({ [key]: el.value }));
  };
  bindFlt('fltDurPreset', 'durPreset');
  bindFlt('fltDurMin', 'durMin', 'input');
  bindFlt('fltDurMax', 'durMax', 'input');
  bindFlt('fltChannels', 'channels');
  bindFlt('fltSampleRate', 'sampleRate');
  bindFlt('fltBitDepth', 'bitDepth');
  bindFlt('fltFormat', 'format');
  bindFlt('fltRating', 'rating');
  bindFlt('fltUcsCat', 'ucsCat');
  const btnFltReset = $('btnFilterReset');
  if (btnFltReset) btnFltReset.addEventListener('click', () => resetAdvFilter());
  const btnFltAi = $('btnFilterToAi');
  if (btnFltAi) btnFltAi.addEventListener('click', () => {
    const q = dom.search ? dom.search.value.trim() : '';
    openAiPanel();
    setAiTab('search');
    const aiInput = $('aiQuery');
    if (aiInput && q) aiInput.value = q;
    syncAdvFilterUi();
    if (q) void runAiSearch();
  });
  const aiSyncClr = $('aiFilterSyncClear');
  if (aiSyncClr) aiSyncClr.addEventListener('click', () => resetAdvFilter());

  // 3) 缺失素材顶部横幅 + 表头列定制 + 信息栏区块定制
  const btnBRelink = $('btnBannerRelink');
  if (btnBRelink) btnBRelink.addEventListener('click', () => void relinkFromFolder());
  const btnBCheck = $('btnBannerCheck');
  if (btnBCheck) btnBCheck.addEventListener('click', async () => {
    const sr = await syncDrivePresence({ silent: false });
    if (!sr || !sr.offlineDrives || !sr.offlineDrives.length) {
      await relinkMissing();
    }
  });
  const btnColCfg = $('btnColConfig');
  if (btnColCfg) btnColCfg.addEventListener('click', () => {
    const rect = btnColCfg.getBoundingClientRect();
    openColumnConfigMenu(Math.max(8, rect.left - 110), rect.bottom + 4);
  });
  if (dom.listHeader) dom.listHeader.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    openColumnConfigMenu(e.clientX, e.clientY);
  });
  const btnInfoCust = $('btnInfoCustomize');
  if (btnInfoCust) btnInfoCust.addEventListener('click', () => {
    const pop = $('infoCustPopover');
    if (!pop) return;
    const show = pop.classList.toggle('hidden') === false;
    if (show) renderInfoCustomizePopover();
  });

  // 4) 设置中心 AI 二级切换 + GitHub 仓库入口与手动检查更新
  const aiSubnav = $('aiSettingsSubtabs');
  if (aiSubnav) aiSubnav.addEventListener('click', (e) => {
    const btn = e.target.closest('.ai-subtab');
    if (btn) setSettingsAiSub(btn.dataset.aiSub);
  });
  for (const [id, target] of [['btnGithubRepo', 'repo'], ['btnAboutGitHub', 'repo'], ['btnAboutReleases', 'releases'], ['btnAboutIssues', 'issues']]) {
    const el = $(id);
    if (el) el.addEventListener('click', () => sb.invoke('app:open-repo', target).catch(() => {}));
  }
  const btnUpd = $('btnCheckUpdate');
  const updSt = $('updateStatus');
  if (btnUpd && updSt) btnUpd.addEventListener('click', async () => {
    btnUpd.disabled = true;
    updSt.textContent = tr('正在检查最新版本（支持多镜像自动回退）…');
    try {
      const r = await sb.invoke('update:check').catch(() => null);
      if (r && r.ok) {
        const srcText = r.sourceLabel ? tr(r.sourceLabel) : '';
        if (r.hasUpdate) {
          updSt.textContent = srcText
            ? tr(`发现新版本 v${r.latest}（当前 v${r.current}）`) + ` · ${srcText}`
            : tr(`发现新版本 v${r.latest}（当前 v${r.current}）`);
          if (window.__sbHotUpdate && typeof window.__sbHotUpdate.show === 'function') {
            window.__sbHotUpdate.show(r);
          }
        } else {
          updSt.textContent = srcText
            ? tr(`当前已是最新版本 v${r.current}`) + ` · ${srcText}`
            : tr(`当前已是最新版本 v${r.current}`);
        }
      } else {
        updSt.textContent = tr(`检查失败：${r?.error || '网络不可达'}`);
      }
    } finally { btnUpd.disabled = false; }
  });

  // 3.6.2 热更新自定义镜像源配置（留空自动依次尝试 GitHub 官方 → 内置多镜像）
  const inpMirror = $('inpUpdateMirror');
  const btnSaveMirror = $('btnSaveUpdateMirror');
  const btnResetMirror = $('btnResetUpdateMirror');
  if (inpMirror) {
    sb.invoke('update:get-config').then((cfg) => {
      if (cfg && cfg.ok && typeof cfg.customMirror === 'string') {
        inpMirror.value = cfg.customMirror;
      }
    }).catch(() => {});
  }
  if (btnSaveMirror && inpMirror) {
    btnSaveMirror.addEventListener('click', async () => {
      const r = await sb.invoke('update:set-config', { customMirror: inpMirror.value.trim() }).catch((e) => ({ ok: false, error: String(e) }));
      if (r && r.ok) {
        inpMirror.value = r.customMirror || '';
        toast(r.customMirror ? '自定义热更新镜像已保存（不可用时自动回退内置线路）' : '已恢复默认多线路自动回退');
      } else {
        toast(tr('镜像地址无效：') + tr(r?.error || ''));
      }
    });
  }
  if (btnResetMirror && inpMirror) {
    btnResetMirror.addEventListener('click', async () => {
      const r = await sb.invoke('update:set-config', { customMirror: '' }).catch(() => null);
      if (r && r.ok) {
        inpMirror.value = '';
        toast('已恢复默认多线路自动回退');
      }
    });
  }

  // 5) 挂载 2.2.0 自动化测试接口到 window.__sb
  if (window.__sb) {
    Object.assign(window.__sb, {
      setAdvFilter,
      resetAdvFilter,
      getAdvFilter: () => ({ ...state.advFilter }),
      setItemRating,
      setItemNotes,
      hydrateSidecarForItems,
      setSidecarSync: (on) => {
        state.sidecarSync = !!on;
        try { localStorage.setItem('sbSidecarSyncV1', state.sidecarSync ? '1' : '0'); } catch { /* ignore */ }
        if (chkSc) chkSc.checked = state.sidecarSync;
      },
      toggleColVisibility,
      getHiddenCols: () => [...hiddenColsSet],
      setInfoHiddenSections: (arr) => {
        infoHiddenSecs = new Set(Array.isArray(arr) ? arr : []);
        try { localStorage.setItem(INFO_HIDDEN_KEY, JSON.stringify([...infoHiddenSecs])); } catch { /* ignore */ }
        const cur = state.byPath.get(state.currentPath);
        if (state.infoOpen && cur) renderInfoPanel(cur);
      },
      getInfoHiddenSections: () => [...infoHiddenSecs],
      setSettingsAiSub,
      updateTitlebarStatus,
      updateMissingBanner
    });
  }
  setTimeout(populateFilterUcsCats, 900);
})();


// ===========================================================================
// 2.3.0 双轨 A/B 实时对比器初始化与入口挂载
// ===========================================================================
function openAbCompareFromSelection() {
  if (!studioAbCtl) return;
  const picked = [];
  for (const it of state.view) {
    if (state.selection.has(it.path) && !it.missing) picked.push(it);
    if (picked.length >= 6) break;
  }
  for (const p of state.selection) {
    if (picked.length >= 6) break;
    const it = state.byPath.get(p);
    if (it && !it.missing && !picked.includes(it)) picked.push(it);
  }
  if (picked.length >= 2) {
    studioAbCtl.openMany(picked, { autoPlay: true });
    toast(`已开启 ${picked.length} 轨对比（按 Tab 轮切独听）`);
  } else if (picked.length === 1) {
    studioAbCtl.openMany([picked[0]], { autoPlay: false });
    toast(`已固定 A 轨「${picked[0].name}」，请在列表中点击其他素材加入对比（最多 6 轨）`);
  } else {
    toast('请先选中 1~6 条音频进行对比');
  }
}

(function initStudio230() {
  if (!dom.wavePanel) return;
  studioAbCtl = initAbCompare({
    player,
    state,
    wavePanel: dom.wavePanel,
    audioUrl,
    ensurePeaks,
    fmtTC,
    toast,
    onModeChange: (active) => {
      const chip = $('chipCompare');
      if (chip) chip.classList.toggle('on', active);
      if (active) {
        if (state.playing) { player.pause(); state.playing = false; }
        updateTransport();
      } else {
        updateTransport();
        requestAnimationFrame(() => updateWavePanel());
      }
    },
    onTransportTick: ({ playing, time, total }) => {
      dom.iconPlay.classList.toggle('hidden', playing);
      dom.iconPause.classList.toggle('hidden', !playing);
      dom.btnPlay.title = playing ? '暂停对比 (空格)' : '播放对比 (空格)';
      dom.tcCurrent.textContent = fmtTC(time || 0);
      dom.tcTotal.textContent = fmtTC(total || 0);
    }
  });
  const chipCmp = $('chipCompare');
  if (chipCmp) chipCmp.addEventListener('click', () => {
    if (studioAbCtl.isActive()) { studioAbCtl.close(); return; }
    if (state.selection.size >= 2 && state.selection.size <= 6) { openAbCompareFromSelection(); return; }
    const cur = state.byPath.get(state.currentPath) || (state.selection.size ? state.byPath.get([...state.selection][0]) : null);
    if (!cur) { toast('先在列表里选中一条音频作为 A 轨'); return; }
    studioAbCtl.openMany([cur], { autoPlay: false });
    toast(`已固定 A 轨「${cur.name}」，点击其他素材加入对比（最多 6 轨，Tab 轮切）`);
  });
  const selCmp = $('selBarCompare');
  if (selCmp) selCmp.addEventListener('click', () => openAbCompareFromSelection());
  const chipFade = $('chipFade');
  if (chipFade) {
    chipFade.addEventListener('click', (e) => { e.stopPropagation(); toggleFadePop(); });
    chipFade.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const it = state.byPath.get(state.currentPath);
      if (!it) { toast('先选一条音频'); return; }
      const batch = state.selection.size > 1 && !!(dom.fadeBatchChk && dom.fadeBatchChk.checked);
      showContextMenu(e.clientX, e.clientY, it, [
        { label: '防爆音淡入淡出 (15ms)', run: () => applyFadePreset('declick', { batch }) },
        { label: '按比例淡入淡出 (5%)', run: () => applyFadePreset('p5', { batch }) },
        { label: '按比例淡入淡出 (15%)', run: () => applyFadePreset('p15', { batch }) },
        { label: '按比例淡入淡出 (30%)', run: () => applyFadePreset('p30', { batch }) },
        { sep: true },
        { label: '淡入到当前指针 (F)', run: () => fadeInToPlayhead() },
        { label: '从当前指针淡出 (G)', run: () => fadeOutFromPlayhead() },
        { sep: true },
        { label: '清除淡入淡出 (Shift+F)', run: () => clearQuickFade({ batch }) }
      ]);
    });
  }
  if (dom.fadeTargetSeg) {
    dom.fadeTargetSeg.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-fade-target]');
      if (!btn) return;
      fadePopTarget = btn.dataset.fadeTarget || 'in';
      syncFadePop();
    });
  }
  if (dom.fadeCurveGrid) {
    dom.fadeCurveGrid.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-curve]');
      if (!btn) return;
      const batch = !!(dom.fadeBatchChk && dom.fadeBatchChk.checked && state.selection.size > 1);
      setFadeCurveSide(fadePopTarget, btn.dataset.curve, { announce: true, batch });
    });
  }
  if (dom.fadeRatioRow) {
    dom.fadeRatioRow.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-fade-preset]');
      if (!btn) return;
      const batch = !!(dom.fadeBatchChk && dom.fadeBatchChk.checked && state.selection.size > 1);
      applyFadePreset(btn.dataset.fadePreset, { batch });
    });
  }
  if (dom.fadePopClear) {
    dom.fadePopClear.addEventListener('click', () => {
      const batch = !!(dom.fadeBatchChk && dom.fadeBatchChk.checked && state.selection.size > 1);
      clearQuickFade({ batch });
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!dom.fadePop || dom.fadePop.classList.contains('hidden')) return;
    if (dom.fadePop.contains(e.target) || (dom.chipFade && dom.chipFade.contains(e.target))) return;
    toggleFadePop(false);
  });
  window.addEventListener('resize', () => {
    if (dom.fadePop && !dom.fadePop.classList.contains('hidden')) positionFadePop();
  });

  if (window.__sb) {
    Object.assign(window.__sb, {
      ab: () => studioAbCtl,
      openAbCompareFromSelection,
      importMgr: () => studioImportMgr,
      setFade: setCurrentFade,
      cycleFade: cycleQuickFade,
      clearFade: clearQuickFade,
      clearFadeSide: clearQuickFadeSide,
      fadeInToPlayhead,
      fadeOutFromPlayhead,
      setFadeCurveSide,
      applyFadePreset,
      toggleFadePop,
      evalFadeCurve,
      fadeShapeFromMidGain,
      fadeSignature,
      collectDragFiles,
      applyFadeToBuffer,
      fadeGainAt
    });
  }
})();

// ===========================================================================
// 2.6.0 跳过开头静音 / 变调变速推子 / 多声道独听拆轨 / 低配性能设置与缓存工具接入
// ===========================================================================
async function clearCacheNow() {
  const before = await sb.invoke('cache:size').catch(() => 0);
  await sb.invoke('cache:clear');
  channelSoloCache.clear();
  fxDragCache.clear();
  clipPathCache.clear();
  for (const it of state.items) {
    it.peaks = null;
    it.peaksState = 'idle';
    it._silencePeaksRef = null;
    it._silenceOffset = 0;
    it.playPath = it.path;
  }
  const bytes = await sb.invoke('cache:size').catch(() => 0);
  if (dom.cacheSize) dom.cacheSize.textContent = fmtSize(bytes);
  const freed = Math.max(0, (Number(before) || 0) - (Number(bytes) || 0));
  toast(freed > 1024 ? `缓存已清空（释放 ${fmtSize(freed)}）` : '缓存已清空');
  if (studioImportMgr && typeof studioImportMgr.refreshToolbox === 'function') studioImportMgr.refreshToolbox();
  scheduleRender();
  return { ok: true, freed };
}

function setOrbAlways(on) {
  state.orbAlways = !!on;
  try { localStorage.setItem('sbOrbAlwaysV1', state.orbAlways ? '1' : '0'); } catch { /* ignore */ }
  if (dom.chkOrbAlways) dom.chkOrbAlways.checked = state.orbAlways;
  if (studioImportMgr && typeof studioImportMgr.setAlwaysVisible === 'function') {
    studioImportMgr.setAlwaysVisible(state.orbAlways);
  }
}

function syncPerfUi() {
  const p = state.perf || {};
  if (dom.segLowSpecMode) {
    for (const b of dom.segLowSpecMode.querySelectorAll('.seg-btn')) {
      b.classList.toggle('active', b.dataset.v === (p.lowSpecMode || 'auto'));
    }
  }
  if (dom.perfHwInfo) {
    const hw = `${p.cpus || '?'} 核 · ${p.totalMemGB || '?'} GB RAM`;
    const activeLabel = p.lowSpec ? tr('低配防卡顿：已启用') : tr('标准性能模式');
    dom.perfHwInfo.textContent = `${hw} · ${activeLabel}`;
  }
  if (dom.chkAutoSpectral) dom.chkAutoSpectral.checked = !!p.autoSpectral;
  if (dom.chkOrbAlways) dom.chkOrbAlways.checked = !!state.orbAlways;
  if (studioImportMgr && typeof studioImportMgr.refreshToolbox === 'function') studioImportMgr.refreshToolbox();
}

async function updatePerfSetting(patch) {
  const res = await sb.invoke('perf:set', patch || {}).catch(() => null);
  if (res && res.ok) {
    Object.assign(state.perf, res);
    if (!state.perf.autoSpectral && studioSpectralCtl && typeof studioSpectralCtl.cancelIndex === 'function') {
      studioSpectralCtl.cancelIndex();
    }
    syncPerfUi();
  }
  return { ...state.perf };
}

(function initStudio260Controls() {
  if (dom.chipSkipSilence) {
    dom.chipSkipSilence.addEventListener('click', () => toggleSkipSilence());
  }
  if (dom.chipPitch) {
    dom.chipPitch.addEventListener('click', (e) => { e.stopPropagation(); togglePitchPop(); });
    dom.chipPitch.addEventListener('contextmenu', (e) => { e.preventDefault(); setCurrentPitchSt(0, { announce: true }); });
  }
  if (dom.pitchSlider) {
    let pitchBefore = null;
    dom.pitchSlider.addEventListener('pointerdown', () => {
      const it = state.byPath.get(state.currentPath);
      pitchBefore = it ? clampPitchSt(it.pitchSt) : 0;
    });
    dom.pitchSlider.addEventListener('input', () => {
      setCurrentPitchSt(Number(dom.pitchSlider.value), { undo: false, announce: false });
    });
    dom.pitchSlider.addEventListener('change', () => {
      const it = state.byPath.get(state.currentPath);
      const next = clampPitchSt(Number(dom.pitchSlider.value));
      if (it && pitchBefore !== null && Math.abs(pitchBefore - next) >= 0.05) {
        const prev = pitchBefore;
        pushHistory({
          kind: 'pitch',
          label: next === 0 ? '重置变调' : `变调 ${fmtPitchBadge(next)}`,
          undo: () => { it.pitchSt = prev; if (state.currentPath === it.path) { player.setPitchSt(prev); syncPitchChip(); } scheduleSave(); },
          redo: () => { it.pitchSt = next; if (state.currentPath === it.path) { player.setPitchSt(next); syncPitchChip(); } scheduleSave(); }
        });
      }
      pitchBefore = null;
    });
    dom.pitchSlider.addEventListener('dblclick', () => setCurrentPitchSt(0, { announce: true }));
  }
  if (dom.pitchPopReset) {
    dom.pitchPopReset.addEventListener('click', () => setCurrentPitchSt(0, { announce: true }));
  }
  if (dom.pitchPresets) {
    dom.pitchPresets.addEventListener('click', (e) => {
      const btn = e.target.closest('button[data-st]');
      if (!btn) return;
      setCurrentPitchSt(Number(btn.dataset.st), { announce: true });
    });
  }
  document.addEventListener('pointerdown', (e) => {
    if (!dom.pitchPop || dom.pitchPop.classList.contains('hidden')) return;
    if (dom.pitchPop.contains(e.target) || (dom.chipPitch && dom.chipPitch.contains(e.target))) return;
    togglePitchPop(false);
  });
  window.addEventListener('resize', () => {
    if (dom.pitchPop && !dom.pitchPop.classList.contains('hidden')) positionPitchPop();
  });

  if (dom.btnChDragAll) {
    dom.btnChDragAll.addEventListener('dragstart', (e) => {
      const it = state.byPath.get(state.currentPath);
      if (it) void dragAllSplitChannels(it, e);
    });
    dom.btnChDragAll.addEventListener('click', () => {
      toast('按住此按钮直接拖入 DAW，即可一次性导入全部拆轨单声道 WAV');
    });
  }
  if (dom.btnChExportAll) {
    dom.btnChExportAll.addEventListener('click', () => {
      const it = state.byPath.get(state.currentPath);
      if (it) void exportAllSplitChannels(it);
    });
  }

  if (dom.segLowSpecMode) {
    dom.segLowSpecMode.addEventListener('click', async (e) => {
      const btn = e.target.closest('.seg-btn');
      if (!btn || !btn.dataset.v) return;
      const p = await updatePerfSetting({ lowSpecMode: btn.dataset.v });
      toast(p.lowSpec ? '低配防卡顿保护已开启（降低后台并发并减少磁盘占用）' : '已切换为标准性能模式');
    });
  }
  if (dom.chkAutoSpectral) {
    dom.chkAutoSpectral.addEventListener('change', async () => {
      const on = !!dom.chkAutoSpectral.checked;
      await updatePerfSetting({ autoSpectral: on });
      toast(on ? '后台静默听感学习：开' : '后台静默听感学习：关（已暂停后台扫描）');
    });
  }
  if (dom.chkOrbAlways) {
    dom.chkOrbAlways.addEventListener('change', () => {
      const on = !!dom.chkOrbAlways.checked;
      setOrbAlways(on);
      toast(on ? '快捷悬浮球已开启常驻显示' : '快捷悬浮球已隐藏（导入时仍会自动出现）');
    });
  }

  if (window.__sb) {
    Object.assign(window.__sb, {
      toggleSkipSilence,
      getLeadingSilenceOffset,
      setPitchSt: setCurrentPitchSt,
      togglePitchPop,
      setSoloChannel,
      channelLayoutForItem,
      ensureChannelMonoPath,
      ensureProcessedDragFile,
      ensureDragFile,
      updatePerfSetting,
      clearCacheNow,
      setOrbAlways,
      renderVarispeedBuffer,
      detectLeadingSilenceFromPeaks
    });
  }
})();

// ===========================================================================
// 2.5.0 五国多语种国际化引擎接入（默认英文 + 实时切换 + AI 联动 + 跨版本偏好）
// ===========================================================================
(function initStudio240I18n() {
  const selLang = $('selLang');
  const syncLangControl = (lang) => {
    if (selLang && selLang.value !== lang) selLang.value = lang;
    const genTrRow = $('genTranslateRow');
    if (genTrRow) genTrRow.classList.toggle('hidden', lang === 'en-US');
  };
  if (selLang) {
    selLang.addEventListener('change', () => {
      const next = setLang(selLang.value);
      syncLangControl(next);
      const msgs = {
        'en-US': 'Switched to English',
        'zh-CN': '已切换为简体中文',
        'zh-TW': '已切換為繁體中文',
        'ja-JP': '日本語に切り替えました',
        'ko-KR': '한국어로 전환되었습니다'
      };
      toast(msgs[next] || 'Language updated');
    });
  }
  const refreshListHeaderI18n = () => {
    if (!dom.listHeader) return;
    for (const def of LIST_COL_DEFS) {
      if (def.key === 'idx' || def.key === 'art') continue;
      const cell = dom.listHeader.querySelector(`[data-col="${def.key}"]`);
      if (!cell) continue;
      const textEl = cell.querySelector('.col-text') || cell;
      textEl.setAttribute('data-i18n-skip', '1');
      textEl.textContent = tr(def.label);
    }
    updateHeaderCounts();
  };
  onLangChange((lang) => {
    syncLangControl(lang);
    try {
      refreshListHeaderI18n();
      updateWavePanelInner();
      updateTitlebarStatus();
      updateMissingBanner();
      syncAdvFilterUi();
      populateFilterUcsCats();
      updateTransport();
      renderSidebar();
      renderAiPresets(true);
      if (state.infoOpen) {
        const cur = state.byPath.get(state.currentPath);
        if (cur) renderInfoPanel(cur);
      }
      if (studioAbCtl?.refreshI18n) studioAbCtl.refreshI18n();
      if (studioImportMgr?.refreshToolbox) studioImportMgr.refreshToolbox();
      syncPerfUi();
      syncWaveGainChip();
      syncSkipSilenceChip();
      syncPitchChip();
      const curCh = state.byPath.get(state.currentPath);
      if (curCh) renderWaveChannelBar(curCh);
      if (studioWorkflowCtl?.refreshUcs) studioWorkflowCtl.refreshUcs();
      if (window.__sb?.syncSmartBtn) window.__sb.syncSmartBtn();
      if (window.__sb?.syncScopeBtn) window.__sb.syncScopeBtn();
      refreshFolderSyncUI();
      if (studioWorkflowCtl?.refreshSmarts) studioWorkflowCtl.refreshSmarts();
      if (typeof xySyncCorners === 'function') xySyncCorners();
      if (typeof xySyncPresetUI === 'function') xySyncPresetUI();
      if (typeof xySyncReadout === 'function') xySyncReadout();
      if (typeof xyRenderUserPresets === 'function') xyRenderUserPresets();
      if (dom.xyMenu) applyDomI18n(dom.xyMenu);
      closeSbSelectMenu();
      closeAiPopMenus(true);
      renderAgentModeUi();
      renderAgentRolesUi();
      renderAiModelBar();
      renderAiEffortUi();
      renderAiTelemetry();
      applyHoverAudition();
      if (state.ai.histView !== 'none') renderAiList();
      else if (state.ai.results.length) renderAiResults();
      if (vst && vst.plugins && vst.plugins.length) renderVstBrowser();
      syncAllBoundedSelects();
    } catch { /* ignore */ }
    requestAnimationFrame(() => {
      applyDomI18n(document.body);
      syncAllBoundedSelects();
    });
  });
  void initI18n().then((lang) => {
    syncLangControl(lang);
    refreshListHeaderI18n();
    renderAiPresets(true);
    if (lang !== 'zh-CN') {
      requestAnimationFrame(() => {
        applyDomI18n(document.body);
        if (typeof xySyncCorners === 'function') xySyncCorners();
        if (typeof xySyncPresetUI === 'function') xySyncPresetUI();
        if (typeof xySyncReadout === 'function') xySyncReadout();
      });
    }
  });
  if (window.__sb) {
    Object.assign(window.__sb, {
      setLang: (l) => setLang(l),
      getLang: () => getLang(),
      localizeErr
    });
  }
})();

// ===========================================================================
// 2.8.0 抽屉让位波形 Deck + AI 折叠输入区 + 侧栏板块折叠/上下拉伸
// ===========================================================================
(function initStudio280Layout() {
  const waveEl = $('wavePanel');
  const transEl = document.querySelector('footer.transport');
  const syncDeckH = () => {
    const wh = waveEl ? waveEl.getBoundingClientRect().height : 218;
    const th = transEl ? transEl.getBoundingClientRect().height : 58;
    // 2.9.0 直接按波形台顶边到视口底边的真实像素计算，兼容 rack/glass 6px 外边距，保证黑幕底边与波形台顶边 0px 精准贴合
    const rectTop = waveEl ? waveEl.getBoundingClientRect().top : 0;
    const total = (waveEl && rectTop > 80)
      ? Math.max(120, Math.round(window.innerHeight - rectTop))
      : Math.max(120, Math.round(wh + th));
    document.documentElement.style.setProperty('--deck-h', total + 'px');
  };
  window.__sbSyncDeckH = syncDeckH;
  syncDeckH();
  window.addEventListener('resize', syncDeckH);
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(syncDeckH);
    if (waveEl) ro.observe(waveEl);
    if (transEl) ro.observe(transEl);
  }

  // AI 面板顶部筛选与提示词一键收起/展开 + 2.9.0 出结果自动收起
  const btnFold = $('btnAiFoldControls');
  const aiSec = $('aiSearchSection');
  window.setAiControlsFolded = (folded) => {
    if (!aiSec || !btnFold) return;
    aiSec.classList.toggle('ai-folded', !!folded);
    btnFold.textContent = folded ? tr('展开筛选 ▾') : tr('收起筛选 ▴');
  };
  if (btnFold && aiSec) {
    btnFold.addEventListener('click', () => {
      const next = !aiSec.classList.contains('ai-folded');
      state.ai.userExpanded = !next;
      window.setAiControlsFolded(next);
    });
  }

  // 2.9.0 / 3.5.0 波形台直拖 DAW 手柄 + 一键 Spot / 烘焙文件剪贴板
  const waveDragBtn = $('btnWaveDragDaw');
  const waveSpotBtn = $('btnWaveSpotDaw');
  window.dawBakeAndDispatch = async function dawBakeAndDispatch(mode = 'auto', explicitTargets = null) {
    const targets = [];
    if (Array.isArray(explicitTargets) && explicitTargets.length) {
      for (const it of explicitTargets) {
        if (it && !it.missing) targets.push(it);
      }
    } else if (state.selection.size > 0) {
      // 3.5.0 选中即直导：无需先播放，也无需手动点烘焙
      for (const p of state.selection) {
        const it = state.byPath.get(p);
        if (it && !it.missing) targets.push(it);
      }
    }
    if (!targets.length) {
      const cur = state.byPath.get(state.focusPath) || state.byPath.get(state.currentPath);
      if (cur && !cur.missing) targets.push(cur);
    }
    if (!targets.length) { toast('先选择一条有效音频'); return; }

    const needsBake = targets.some((it) => {
      const itemFx = (it && it.path === state.currentPath) ? state.fx : fxOfItem(it);
      const useFx = !!(itemFx && itemFx.enabled && fxAudible(itemFx));
      return !!(trimmableClip(it) || hasFade(it.fade) || hasPitch(clampPitchSt(it.pitchSt))
        || useFx || (Number.isInteger(it.soloChannel) && it.soloChannel >= 0));
    });
    if (needsBake) {
      toast(targets.length > 1 ? `正在应用效果并直导 ${targets.length} 条音频…` : '正在应用效果并直导…', 1600);
    }
    const files = [];
    for (const it of targets) {
      const got = await ensureDragFile(it).catch(() => null);
      if (got && got.path && !files.includes(got.path)) files.push(got.path);
    }
    if (!files.length) { toast('准备直导音频失败'); return; }

    let targetMode = mode;
    if (targetMode === 'auto') {
      const st = await sb.invoke('daw:status').catch(() => null);
      if (st && st.reaperRunning) targetMode = 'reaper';
      else if (st && st.proToolsRunning) targetMode = 'protools';
      else targetMode = 'clipboard';
    }

    if (targetMode === 'reaper') {
      const r = await sb.invoke('daw:reaper-spot', { files }).catch(() => null);
      if (r && r.ok) toast(`已一键直导 ${files.length} 条音频到 REAPER 光标处`);
      else toast((r && r.error) || '已复制到系统剪贴板，可在 DAW 中直接粘贴');
      return;
    }
    if (targetMode === 'protools') {
      const r = await sb.invoke('daw:pt-spot', { files }).catch(() => null);
      if (r && r.ptslImported) {
        const where = r.ptslDest === 'ClipList' ? 'Clip List' : '新建轨 / 当前选区';
        toast(`已直导 ${files.length} 条音频到 Pro Tools（${where}）！`, 2800);
      } else if (r && r.ok) {
        const reason = r.ptslError ? `（PTSL：${r.ptslError.slice(0, 64)}）` : (r.ptslAlive ? '' : '（未检测到 PT 31416 端口）');
        toast(r.running
          ? `Pro Tools 直导未成功${reason}；请确认 PT 已打开工程，或直接拖动「⠿ 拖入 DAW」进轨道`
          : `未检测到 Pro Tools 运行，已复制 ${files.length} 条音频文件到剪贴板`, 4200);
      } else {
        toast('直导 Pro Tools 失败：' + ((r && r.error) || '未知错误'));
      }
      return;
    }
    const r = await sb.invoke('daw:copy-files', { files }).catch(() => null);
    if (r && r.ok) toast(`已复制 ${files.length} 条音频文件到剪贴板（切回支持的 DAW 直接 Ctrl+V）`);
    else toast('复制文件到剪贴板失败：' + ((r && r.error) || '未知错误'));
  };

  window.syncWaveDragBtn = (it) => {
    // 3.5.0 快速直导 DAW UI 暂隐藏（后端代码保留，后续重启）
    if (waveSpotBtn) waveSpotBtn.classList.add('hidden');
    if (!waveDragBtn) return;
    if (!it || it.missing) { waveDragBtn.classList.add('hidden'); return; }
    waveDragBtn.classList.remove('hidden');
    const tags = [];
    if (trimmableClip(it)) tags.push(tr('修剪'));
    if (hasFade(it.fade)) tags.push(tr('淡入淡出'));
    if (hasPitch(clampPitchSt(it.pitchSt))) tags.push(`${clampPitchSt(it.pitchSt) > 0 ? '+' : ''}${clampPitchSt(it.pitchSt)}st`);
    if (it.fx && it.fx.enabled) tags.push('FX');
    if (it.vstPath) tags.push('VST');
    waveDragBtn.classList.toggle('processed', tags.length > 0);
    waveDragBtn.textContent = tags.length ? `⠿ ${tr('拖入 DAW')} (${tags.join('·')})` : `⠿ ${tr('拖入 DAW')}`;
  };
  if (waveDragBtn) {
    waveDragBtn.addEventListener('dragstart', (e) => {
      const cur = state.byPath.get(state.currentPath);
      if (!cur) { e.preventDefault(); return; }
      startDragOut(cur, e);
    });
    waveDragBtn.addEventListener('click', () => {
      toast('按住此手柄并直接拖入 DAW 轨道', 2200);
    });
  }
  if (waveSpotBtn) {
    waveSpotBtn.addEventListener('click', () => void window.dawBakeAndDispatch('auto'));
    waveSpotBtn.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      showContextMenu(e.clientX, e.clientY, 'DAW 联动直导', [
        { label: '⚡ 直导到 Pro Tools 25.6 (PTSL 31416 · 免烘焙)', run: () => void window.dawBakeAndDispatch('protools') },
        { label: '⚡ 一键 Spot 到 REAPER 光标处 (Ctrl+Shift+D)', run: () => void window.dawBakeAndDispatch('reaper') },
        { label: '复制文件到系统剪贴板 (Ctrl+Shift+C)', run: () => void window.dawBakeAndDispatch('clipboard') }
      ]);
    });
  }

  // 3.5.0 波形爆音/削波提示徽标 + 监听防爆/护耳均响控制
  const waveClipBadge = $('waveClipBadge');
  window.syncWaveClipBadge = (peaks) => {
    if (!waveClipBadge) return;
    if (!peaks || !peaks.data || !peaks.data.length) {
      waveClipBadge.classList.add('hidden');
      return;
    }
    const d = peaks.data;
    let clipBins = 0;
    let maxRaw = 0;
    for (let i = 0; i < d.length; i += 2) {
      const a = Math.abs(d[i] || 0);
      const b = Math.abs(d[i + 1] || 0);
      const m = a > b ? a : b;
      if (m > maxRaw) maxRaw = m;
      if (m >= 32440) clipBins++;
    }
    if (clipBins > 0) {
      const pkDb = 20 * Math.log10(Math.max(1e-5, maxRaw / 32767));
      waveClipBadge.textContent = `CLIP ${pkDb >= -0.05 ? '0.0' : pkDb.toFixed(1)} dB`;
      waveClipBadge.title = tr(`检测到 ${clipBins} 处波形达到 ≥ -0.1 dBFS 削波/爆音点（波形红线标出）；可开启底栏「防爆/护耳」保护听力`);
      waveClipBadge.classList.remove('hidden');
    } else {
      waveClipBadge.classList.add('hidden');
    }
  };

  const SAFETY_KEY = 'sbSafetyModeV1';
  const btnSafety = $('btnSafetyLimit');
  const lblSafety = $('safetyLimitLabel');
  let lastSafetyOnMode = 'limit';
  const loadSavedSafety = () => {
    try {
      const v = localStorage.getItem(SAFETY_KEY);
      if (v === 'off' || v === 'limit' || v === 'auto') return v;
    } catch { /* ignore */ }
    return 'limit';
  };
  const applySafetyMode = (mode, announce = false) => {
    const m = (mode === 'off' || mode === 'auto') ? mode : 'limit';
    if (m !== 'off') lastSafetyOnMode = m;
    try { localStorage.setItem(SAFETY_KEY, m); } catch { /* ignore */ }
    player.setSafetyMode(m);
    const cur = state.byPath.get(state.currentPath);
    player.applyAutoLevelForPeaks(cur && cur.peaks ? cur.peaks : null);
    window.syncSafetyUi();
    if (announce) {
      const msg = m === 'off'
        ? '已关闭监听防爆（直通原始电平）'
        : (m === 'auto'
          ? '已开启「护耳均响」（超响素材自动线性衰减 + 防爆，仅限试听、不改原失真与 DAW 导出）'
          : '已开启「安全防爆」（-1 dBFS 前瞻限幅兜底，仅限试听、绝不影响 DAW 导出）');
      toast(msg, 2600);
    }
  };
  window.syncSafetyUi = () => {
    if (!btnSafety || !lblSafety) return;
    const m = player.safetyMode || 'off';
    const trim = player.safetyTrimDb || 0;
    const gr = state.playing ? player.getSafetyReductionDb() : 0;
    btnSafety.classList.toggle('on', m === 'limit');
    btnSafety.classList.toggle('auto-mode', m === 'auto');
    btnSafety.classList.toggle('engaging', m !== 'off' && (trim < -0.5 || gr < -0.5));
    if (m === 'off') {
      lblSafety.textContent = tr('直通');
    } else if (m === 'auto') {
      lblSafety.textContent = trim < -0.5 ? `${tr('护耳')} ${Math.round(trim)}dB` : tr('护耳');
    } else {
      lblSafety.textContent = gr < -0.6 ? `${tr('防爆')} ${Math.round(gr)}dB` : tr('防爆');
    }
  };
  applySafetyMode(loadSavedSafety(), false);
  if (btnSafety) {
    btnSafety.addEventListener('click', () => {
      applySafetyMode(player.safetyMode === 'off' ? lastSafetyOnMode : 'off', true);
    });
    btnSafety.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      const curM = player.safetyMode;
      showContextMenu(e.clientX, e.clientY, '监听护耳保护（仅试听，不写入 DAW）', [
        { label: `${curM === 'limit' ? '✓ ' : '○ '}安全防爆（-1 dBFS 透明前瞻限幅，不误伤失真）`, run: () => applySafetyMode('limit', true) },
        { label: `${curM === 'auto' ? '✓ ' : '○ '}护耳均响（超响素材自动线性降响 + -3 dBFS 防爆）`, run: () => applySafetyMode('auto', true) },
        { label: `${curM === 'off' ? '✓ ' : '○ '}关闭（直通原始电平）`, run: () => applySafetyMode('off', true) }
      ]);
    });
  }
  setInterval(() => {
    if (state.playing && player && player.safetyMode !== 'off') window.syncSafetyUi();
  }, 180);

  // 2.9.0 波形解析失败提示支持点击原地重试
  if (dom.waveHint) {
    dom.waveHint.addEventListener('click', () => {
      const cur = state.byPath.get(state.currentPath);
      if (!cur || cur.peaksState !== 'failed' || cur.missing) return;
      cur.peaksState = 'idle';
      ensurePeaks(cur);
    });
  }

  // 左侧栏四板块折叠持久化 + 矮窗自动收起空智能集合
  const FOLD_KEY = 'sbSideFoldV1';
  const H_KEY = 'sbSideSecHV1';
  let foldMap = {};
  let hMap = {};
  try { foldMap = JSON.parse(localStorage.getItem(FOLD_KEY) || '{}') || {}; } catch { foldMap = {}; }
  try { hMap = JSON.parse(localStorage.getItem(H_KEY) || '{}') || {}; } catch { hMap = {}; }
  const secIdFor = { lib: 'sideSecLib', smart: 'smartColSection', cat: 'sideSecCat', fmt: 'sideSecFmt' };

  const applySideFolds = () => {
    for (const [key, id] of Object.entries(secIdFor)) {
      const sec = $(id);
      if (!sec) continue;
      // 3.2.0 「资料库」与「智能集合」默认折叠（上方已常驻「全部音频」），把空间优先让给「分类」；用户展开后记住偏好
      let folded = foldMap[key] !== undefined ? !!foldMap[key] : (key === 'lib' || key === 'smart');
      sec.classList.toggle('folded', folded);
      if (!folded && hMap[id] && Number.isFinite(hMap[id])) {
        sec.style.flexBasis = Math.round(hMap[id]) + 'px';
        sec.style.maxHeight = 'none';
      } else if (folded) {
        sec.style.flexBasis = '';
      }
    }
  };
  applySideFolds();
  window.addEventListener('resize', applySideFolds);

  for (const titleEl of document.querySelectorAll('.side-title[data-side-fold]')) {
    titleEl.addEventListener('click', (e) => {
      if (e.target && e.target.closest && e.target.closest('button')) return;
      const key = titleEl.dataset.sideFold;
      const sec = $(secIdFor[key]);
      if (!sec) return;
      const next = !sec.classList.contains('folded');
      foldMap[key] = next;
      try { localStorage.setItem(FOLD_KEY, JSON.stringify(foldMap)); } catch { /* ignore */ }
      applySideFolds();
    });
  }

  // 左侧栏板块间上下拖动调高（保障分类区始终保有可见高度）
  for (const grip of document.querySelectorAll('.side-hsplit[data-target]')) {
    grip.addEventListener('mousedown', (e) => {
      const targetId = grip.dataset.target;
      const sec = $(targetId);
      const sidebar = document.querySelector('.sidebar');
      if (!sec || !sidebar || sec.classList.contains('folded')) return;
      e.preventDefault();
      const startY = e.clientY;
      const startH = sec.getBoundingClientRect().height;
      const maxH = Math.max(88, Math.round(sidebar.getBoundingClientRect().height * 0.48));
      grip.classList.add('active');
      const onMove = (ev) => {
        const nh = Math.max(48, Math.min(maxH, Math.round(startH + (ev.clientY - startY))));
        sec.style.flexBasis = nh + 'px';
        sec.style.maxHeight = 'none';
        hMap[targetId] = nh;
      };
      const onUp = () => {
        grip.classList.remove('active');
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        try { localStorage.setItem(H_KEY, JSON.stringify(hMap)); } catch { /* ignore */ }
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
    });
  }

  // 3.1.0 离线多语言智能搜索模式切换（默认智能跨语言扩词 / 点击切严格字面）
  try {
    const savedSmart = localStorage.getItem('sbSearchSmartV1');
    state.searchSmart = savedSmart !== '0';
  } catch { state.searchSmart = true; }
  const btnSmart = $('btnSearchSmart');
  const syncSmartBtn = () => {
    if (!btnSmart) return;
    const on = state.searchSmart !== false;
    btnSmart.classList.toggle('on', on);
    btnSmart.textContent = on ? tr('⚡ 离线语义') : tr('精确');
    btnSmart.title = on
      ? tr('离线多语语义搜索（免 API / 不联网）：中文搜英文素材、支持 -排除词与双引号精确匹配；点击切换为严格字面搜索')
      : tr('当前为严格字面匹配；点击开启离线多语语义检索');
  };
  syncSmartBtn();
  if (btnSmart) {
    btnSmart.addEventListener('click', () => {
      state.searchSmart = state.searchSmart === false;
      try { localStorage.setItem('sbSearchSmartV1', state.searchSmart ? '1' : '0'); } catch { /* ignore */ }
      syncSmartBtn();
      computeView();
      scheduleRender();
    });
  }

  // 2.8.0 搜索范围切换（默认全库 / 一键切当前分类）
  const btnScope = $('btnSearchScope');
  const syncScopeBtn = () => {
    if (!btnScope) return;
    btnScope.classList.toggle('on', !!state.searchGlobal);
    btnScope.textContent = state.searchGlobal ? tr('全库') : tr('当前分类');
    btnScope.title = state.searchGlobal
      ? tr('搜索范围：当前为全库搜索，点击切换为仅搜当前选中分类')
      : tr('搜索范围：仅搜索当前选中分类，点击切换为全库搜索');
  };
  syncScopeBtn();
  if (btnScope) {
    btnScope.addEventListener('click', () => {
      state.searchGlobal = !state.searchGlobal;
      try { localStorage.setItem('sbSearchGlobalV1', state.searchGlobal ? '1' : '0'); } catch { /* ignore */ }
      syncScopeBtn();
      computeView();
      scheduleRender();
    });
  }

  // 2.8.0 可搜索 UCS 大类组合框（支持字母 / 英文 / 中文 / CatID 实时过滤与键盘选择）
  const ucsInp = $('fltUcsInput');
  const ucsMenu = $('fltUcsMenu');
  let ucsHot = 0;
  let ucsFiltered = [];
  const closeUcsMenu = () => { if (ucsMenu) ucsMenu.classList.add('hidden'); };
  const pickUcsOpt = (key, label) => {
    if (ucsInp) ucsInp.value = key ? label : '';
    closeUcsMenu();
    setAdvFilter({ ucsCat: key || '' });
  };
  const renderUcsMenu = (q = '') => {
    if (!ucsMenu || !ucsInp) return;
    const all = ucsCatOptionsCache.length ? ucsCatOptionsCache : getUcsCatOptions();
    const s = String(q || '').trim().toLowerCase();
    const cur = String(state.advFilter.ucsCat || '').toUpperCase();
    const list = [{ key: '', label: tr('全部大类') }];
    if (!s) {
      for (const o of all) list.push(o);
    } else {
      const scored = [];
      for (const o of all) {
        let sc = 0;
        if (o.keyLo === s || o.locList.includes(s)) sc = 100;
        else if (o.keyLo.startsWith(s) || o.locList.some((x) => x.startsWith(s))) sc = 85;
        else if (o.words.some((w) => w.startsWith(s)) || o.shorts.some((sh) => sh.startsWith(s))) sc = 72;
        else if (o.locList.some((x) => x.includes(s))) sc = 58;
        else if (s.length >= 2 && o.keyLo.includes(s)) sc = 42;
        if (sc > 0) scored.push({ o, sc });
      }
      scored.sort((a, b) => (b.sc - a.sc) || a.o.key.localeCompare(b.o.key));
      for (const x of scored) list.push(x.o);
    }
    ucsFiltered = list.slice(0, 80);
    if (s && ucsFiltered.length > 1 && ucsHot === 0) ucsHot = 1;
    ucsHot = Math.min(ucsHot, Math.max(0, ucsFiltered.length - 1));
    ucsMenu.innerHTML = '';
    ucsFiltered.forEach((o, idx) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'flt-ucs-opt' + (o.key === cur ? ' on' : '') + (idx === ucsHot ? ' hot' : '');
      b.innerHTML = `<span>${escapeHtml(o.label)}</span>${o.key ? `<small>${escapeHtml(o.key)}</small>` : ''}`;
      b.addEventListener('mousedown', (ev) => { ev.preventDefault(); pickUcsOpt(o.key, o.label); });
      ucsMenu.appendChild(b);
    });
    // 2.9.0 低频「刷新离线 UCS 索引」收进下拉底部，释放筛选栏空间不折行
    const foot = document.createElement('div');
    foot.className = 'flt-ucs-foot';
    const rBtn = document.createElement('button');
    rBtn.type = 'button';
    rBtn.id = 'btnReindexUcs';
    rBtn.textContent = tr('↻ 刷新全库离线 UCS 索引');
    rBtn.addEventListener('mousedown', (ev) => { ev.preventDefault(); closeUcsMenu(); void reindexOfflineUcsAll(); });
    foot.appendChild(rBtn);
    ucsMenu.appendChild(foot);
    const r = ucsInp.getBoundingClientRect();
    ucsMenu.style.left = Math.max(8, Math.min(window.innerWidth - 248, Math.round(r.left))) + 'px';
    ucsMenu.style.top = Math.min(window.innerHeight - 268, Math.round(r.bottom + 4)) + 'px';
    ucsMenu.classList.remove('hidden');
  };
  if (ucsInp && ucsMenu) {
    ucsInp.addEventListener('focus', () => { ucsHot = 0; ucsInp.select(); renderUcsMenu(''); });
    ucsInp.addEventListener('input', () => { ucsHot = 0; renderUcsMenu(ucsInp.value); if (!ucsInp.value.trim()) setAdvFilter({ ucsCat: '' }); });
    ucsInp.addEventListener('keydown', (e) => {
      if (ucsMenu.classList.contains('hidden')) return;
      if (e.key === 'ArrowDown') { e.preventDefault(); ucsHot = (ucsHot + 1) % Math.max(1, ucsFiltered.length); renderUcsMenu(ucsInp.value); }
      else if (e.key === 'ArrowUp') { e.preventDefault(); ucsHot = (ucsHot - 1 + ucsFiltered.length) % Math.max(1, ucsFiltered.length); renderUcsMenu(ucsInp.value); }
      else if (e.key === 'Enter') { e.preventDefault(); const o = ucsFiltered[ucsHot]; if (o) pickUcsOpt(o.key, o.label); }
      else if (e.key === 'Escape') { e.preventDefault(); closeUcsMenu(); ucsInp.blur(); }
    });
    ucsInp.addEventListener('blur', () => setTimeout(closeUcsMenu, 120));
  }
  // 2.8.0 / 3.5.0 刷新全库离线 UCS 索引（兼容普通库与 megaMode SQLite 分页大库）
  const btnReindexUcs = $('btnReindexUcs');
  const reindexOfflineUcsAll = async ({ silent = false } = {}) => {
    if (state.megaMode) {
      let processed = 0;
      const CHUNK = 1500;
      let offset = 0;
      while (true) {
        const res = await sb.invoke('library:load-chunk', { offset, limit: CHUNK }).catch(() => null);
        const rows = (res && Array.isArray(res.items)) ? res.items : [];
        if (!rows.length) break;
        const upserts = [];
        for (const raw of rows) {
          let obj = null;
          try { obj = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { continue; }
          if (!obj || !obj.path) continue;
          const it = state.byPath.get(obj.path) || reviveItem(obj);
          const prev = Array.isArray(it.ucsTags) ? it.ucsTags.join(',') : '';
          const tags = ensureItemUcsTags(it, true);
          if (tags.join(',') !== prev || tags.length) {
            upserts.push(buildUpsertEntry(it));
          }
          processed++;
        }
        if (upserts.length) {
          await sb.invoke('library:save-delta', { upserts, deletes: [], kv: null, allowEmpty: false }).catch(() => null);
        }
        offset += rows.length;
        if (rows.length < CHUNK) break;
        await new Promise((r) => setTimeout(r, 8));
      }
      computeView();
      scheduleRender();
      if (!silent) toast(`已刷新并写入 ${processed.toLocaleString()} 条素材的离线 UCS 分类索引`);
      return processed;
    }
    const CHUNK = 4000;
    for (let i = 0; i < state.items.length; i += CHUNK) {
      const end = Math.min(state.items.length, i + CHUNK);
      for (let j = i; j < end; j++) ensureItemUcsTags(state.items[j], true);
      if (end < state.items.length) await new Promise((r) => setTimeout(r, 4));
    }
    computeView();
    scheduleRender();
    if (!silent) toast(`已刷新 ${state.items.length.toLocaleString()} 条素材的离线 UCS 分类索引`);
    return state.items.length;
  };
  if (btnReindexUcs) btnReindexUcs.addEventListener('click', () => void reindexOfflineUcsAll());

  if (window.__sb) {
    Object.assign(window.__sb, {
      syncScopeBtn,
      syncSmartBtn,
      reindexOfflineUcsAll,
      ensureItemUcsTags,
      isAiGeneratedItem,
      deleteAiGeneratedItems,
      relinkFromRoot,
      syncCategoryFolder,
      toggleCategoryWatch,
      syncAllBoundFolders,
      resolveCategoryDir,
      isCategoryWatched
    });
  }
})();

// ===========================================================================
// 3.1.0 文件夹增量同步与按需实时监控（零句柄常驻默认模式 + 单目录可选 Watch）
// ===========================================================================
const FOLDER_SYNC_KEY = 'sbWatchedFoldersV1';
const AUTO_SYNC_START_KEY = 'sbAutoSyncStartV1';
let folderSyncMap = {};
try {
  const parsed = JSON.parse(localStorage.getItem(FOLDER_SYNC_KEY) || '{}');
  if (parsed && typeof parsed === 'object') folderSyncMap = parsed;
} catch { folderSyncMap = {}; }

function saveFolderSyncMap() {
  try { localStorage.setItem(FOLDER_SYNC_KEY, JSON.stringify(folderSyncMap)); } catch { /* ignore */ }
  refreshFolderSyncUI();
}

function isCategoryWatched(catId) {
  return !!(catId && folderSyncMap[catId] && folderSyncMap[catId].watch);
}

function resolveCategoryDir(catId) {
  if (!catId) return '';
  if (folderSyncMap[catId] && folderSyncMap[catId].rootDir) return folderSyncMap[catId].rootDir;
  const subIds = new Set(categorySubtreeIds(catId));
  const dirs = [];
  for (const it of state.items) {
    if (it.categoryId && subIds.has(it.categoryId) && it.dir) dirs.push(it.dir);
    if (dirs.length >= 256) break;
  }
  if (!dirs.length) return '';
  const splitParts = dirs.map((d) => String(d).replace(/[\\/]+$/, '').split(/[\\/]/));
  let common = splitParts[0];
  for (let i = 1; i < splitParts.length; i++) {
    const cur = splitParts[i];
    let k = 0;
    while (k < common.length && k < cur.length && common[k].toLowerCase() === cur[k].toLowerCase()) k++;
    common = common.slice(0, k);
    if (!common.length) break;
  }
  if (!common.length) return '';
  const sep = dirs[0].includes('\\') ? '\\' : '/';
  let joined = common.join(sep);
  if (/^[a-zA-Z]:$/.test(joined)) joined += sep;
  return joined;
}

function ensureChildCategoryByRel(rootCatId, relDir) {
  let parentId = rootCatId;
  const segs = String(relDir || '').split(/[\\/]+/).filter(Boolean);
  for (const seg of segs) {
    const existing = state.categories.find((c) => (c.parentId || null) === (parentId || null) && c.name.toLowerCase() === seg.toLowerCase());
    if (existing) {
      parentId = existing.id;
    } else {
      const created = createCategory(seg, null, parentId);
      if (created && created.id) parentId = created.id;
    }
  }
  return parentId;
}

async function ingestSyncedFiles(catId, files, { silent = false } = {}) {
  const addedItems = [];
  for (const f of (files || [])) {
    if (!f || !f.path || state.byPath.has(f.path)) continue;
    const targetCat = f.relDir ? ensureChildCategoryByRel(catId, f.relDir) : catId;
    const it = makeItem({ path: f.path, name: f.name, size: f.size || 0, mtimeMs: f.mtimeMs || 0, categoryId: targetCat });
    state.items.push(it);
    state.byPath.set(it.path, it);
    addedItems.push(it);
  }
  if (!addedItems.length) return 0;
  computeView();
  renderSidebar();
  scheduleRender();
  scheduleStats();
  scheduleSave();

  // 后台快速补读新增音频的时长/采样率/位深/声道元数据
  const probePaths = addedItems.map((x) => x.path);
  sb.invoke('audio:probe-batch', probePaths).then((res) => {
    const rows = Array.isArray(res) ? res : [];
    let changed = false;
    for (let idx = 0; idx < rows.length; idx++) {
      const r = rows[idx];
      const it = addedItems[idx];
      if (!it || !r || !r.ok) continue;
      it.meta = {
        format: r.format,
        codec: r.codec,
        duration: r.duration,
        sampleRate: r.sampleRate,
        bitDepth: r.bitDepth,
        channels: r.channels,
        bitrate: r.bitrate,
        tags: r.tags || null,
        tagGroups: r.tagGroups || null,
        hasPicture: !!r.hasPicture
      };
      it.analysis = 'ready';
      rebuildHaystack(it);
      changed = true;
    }
    if (changed) { computeView(); scheduleRender(); scheduleStats(); scheduleSave(); }
  }).catch(() => {});

  if (!silent) toast(`已同步新增 ${addedItems.length} 条音频`);
  return addedItems.length;
}

async function syncCategoryFolder(catId, { pickIfUnbound = false, silent = false } = {}) {
  let rootDir = resolveCategoryDir(catId);
  if (!rootDir && pickIfUnbound) {
    const picked = await sb.invoke('dialog:pick-folder').catch(() => null);
    if (!picked) return { ok: false, canceled: true };
    rootDir = typeof picked === 'string' ? picked : (picked.path || picked[0] || '');
  }
  if (!rootDir) {
    if (!silent) toast('该分类未关联磁盘文件夹');
    return { ok: false, error: 'unbound' };
  }
  if (!folderSyncMap[catId]) folderSyncMap[catId] = { rootDir, watch: false };
  else folderSyncMap[catId].rootDir = rootDir;
  saveFolderSyncMap();

  const subIds = new Set(categorySubtreeIds(catId));
  const knownPaths = [];
  for (const it of state.items) {
    if (it.categoryId && subIds.has(it.categoryId)) knownPaths.push(it.path);
  }
  const res = await sb.invoke('folder:diff-scan', { rootDir, knownPaths }).catch(() => null);
  if (!res || !res.ok) {
    if (!silent) toast('目录暂不可访问（可能未挂载硬盘）');
    return { ok: false, error: res?.error || 'scan-failed' };
  }
  const addedN = await ingestSyncedFiles(catId, res.added || [], { silent: true });
  let missChanged = 0;
  for (const mp of (res.missing || [])) {
    const it = state.byPath.get(mp);
    if (it && !it.missing) { it.missing = true; missChanged++; }
  }
  if (missChanged) { computeView(); renderSidebar(); scheduleRender(); scheduleSave(); }
  if (!silent) {
    if (addedN || missChanged) toast(`文件夹同步完成：新增 ${addedN} 条${missChanged ? `，标记缺失 ${missChanged} 条` : ''}`);
    else toast('文件夹已是最新，无新增音频');
  }
  return { ok: true, added: addedN, missing: missChanged, rootDir };
}

async function toggleCategoryWatch(catId) {
  if (!catId || !categoryById(catId)) return { ok: false, error: 'invalid-category' };
  const prev = !!(folderSyncMap[catId] && folderSyncMap[catId].watch);
  let rootDir = resolveCategoryDir(catId);
  if (!rootDir && !prev) {
    const picked = await sb.invoke('dialog:pick-folder').catch(() => null);
    rootDir = typeof picked === 'string' ? picked : (picked && (picked.path || picked[0]) || '');
  }
  if (!rootDir) { toast('请先指定该分类对应的磁盘目录'); return { ok: false }; }
  const next = !prev;
  const r = await sb.invoke('folder:watch-set', { rootDir, categoryId: catId, enabled: next }).catch(() => null);
  if (!r || !r.ok) { toast('无法开启目录实时监控：' + (r?.error || '目录不可用')); return { ok: false }; }
  folderSyncMap[catId] = { rootDir, watch: next };
  saveFolderSyncMap();
  renderCategories();
  toast(next ? `已开启实时监控：${baseName(rootDir)}（新增音频约 2 秒自动入库）` : `已关闭实时监控：${baseName(rootDir)}`);
  if (next) void syncCategoryFolder(catId, { silent: true });
  return { ok: true, watching: next, rootDir };
}

async function syncAllBoundFolders({ silent = false } = {}) {
  const ids = Object.keys(folderSyncMap).filter((id) => categoryById(id) && folderSyncMap[id]?.rootDir);
  if (!ids.length) {
    if (!silent) toast('暂无已绑定同步的分类目录（请在左侧分类右键开启）');
    return { ok: true, totalAdded: 0, dirs: 0 };
  }
  let totalAdded = 0;
  for (const id of ids) {
    const r = await syncCategoryFolder(id, { silent: true });
    if (r && r.ok) totalAdded += (r.added || 0);
  }
  if (!silent) toast(totalAdded ? `全部目录增量同步完成：新增 ${totalAdded} 条音频` : `已同步 ${ids.length} 个目录，全部为最新`);
  return { ok: true, totalAdded, dirs: ids.length };
}

function refreshFolderSyncUI() {
  const el = $('folderSyncStats');
  if (!el) return;
  const entries = Object.entries(folderSyncMap).filter(([id, v]) => categoryById(id) && v && v.rootDir);
  const wCount = entries.filter(([, v]) => v.watch).length;
  el.textContent = entries.length
    ? tr(`已绑定 ${entries.length} 个目录 · 实时监控 ${wCount} 个`)
    : tr('未开启目录监控（可在左侧分类右键开启）');
}

(function initFolderSync() {
  const chk = $('chkAutoSyncStart');
  const btn = $('btnSyncAllFolders');
  let autoOn = false;
  try { autoOn = localStorage.getItem(AUTO_SYNC_START_KEY) === '1'; } catch { autoOn = false; }
  if (chk) {
    chk.checked = autoOn;
    chk.addEventListener('change', () => {
      try { localStorage.setItem(AUTO_SYNC_START_KEY, chk.checked ? '1' : '0'); } catch { /* ignore */ }
    });
  }
  if (btn) btn.addEventListener('click', () => void syncAllBoundFolders());
  refreshFolderSyncUI();

  // 订阅主进程防抖推送的实时新增文件
  sb.on('folder:watch-event', (ev) => {
    if (!ev || ev.kind !== 'add' || !ev.file || !ev.categoryId) return;
    if (!categoryById(ev.categoryId)) return;
    void ingestSyncedFiles(ev.categoryId, [ev.file], { silent: false });
  });

  // 启动 4 秒后恢复已开启的实时监控，并在勾选「启动自动同步」时执行一次无感增量扫描
  setTimeout(() => {
    for (const [catId, rec] of Object.entries(folderSyncMap)) {
      if (!rec || !rec.rootDir || !categoryById(catId)) continue;
      if (rec.watch) {
        sb.invoke('folder:watch-set', { rootDir: rec.rootDir, categoryId: catId, enabled: true }).catch(() => {});
      }
    }
    refreshFolderSyncUI();
    if (autoOn) void syncAllBoundFolders({ silent: true });
  }, 4000);
})();

function isAiGeneratedItem(it) {
  if (!it || !it.path) return false;
  if (/[\\/](generated|lab)[\\/]/i.test(it.path)) return true;
  if (it.categoryId) {
    const aiIds = new Set([AI_ROOT_ID, ...categoryDescendantIds(AI_ROOT_ID)]);
    if (aiIds.has(it.categoryId)) return true;
  }
  return false;
}

/** 2.8.0 便携安全删除 AI 生成音效（移入 trash\ 释放生成目录空间 + 全局 Ctrl+Z 一键撤回还原文件与条目） */
async function deleteAiGeneratedItems(items) {
  const list = (items || []).filter((x) => x && x.path && isAiGeneratedItem(x));
  if (!list.length) { toast('所选音频不属于 AI 生成文件'); return { ok: false, moved: [] }; }
  const snapshots = list.map((it) => ({ it, idx: state.items.indexOf(it) })).filter((s) => s.idx >= 0);
  const paths = snapshots.map((s) => s.it.path);
  const r = await sb.invoke('gen:delete', { paths }).catch(() => null);
  if (!r || !r.ok) {
    toast('删除 AI 生成文件失败：' + ((r && r.error) || '未知错误'));
    return { ok: false, moved: [] };
  }
  const moved = Array.isArray(r.moved) ? r.moved : [];
  const movedSet = new Set(moved.map((m) => m.from));
  const removedSnaps = snapshots.filter((s) => movedSet.has(s.it.path) || !moved.length);
  if (!removedSnaps.length) { toast('没有可删除的 AI 生成文件'); return { ok: false, moved: [] }; }

  const removeLocal = (snaps) => {
    const drop = new Set(snaps.map((s) => s.it.path));
    if (state.currentPath && drop.has(state.currentPath)) stopPlayback();
    state.items = state.items.filter((x) => !drop.has(x.path));
    for (const p of drop) { state.byPath.delete(p); state.selection.delete(p); }
    computeView(); renderSidebar(); scheduleRender(); scheduleStats(); scheduleSave();
  };
  const restoreLocal = (snaps) => {
    const sorted = snaps.slice().sort((a, b) => a.idx - b.idx);
    for (const s of sorted) {
      if (state.byPath.has(s.it.path)) continue;
      s.it.missing = false;
      state.items.splice(Math.min(s.idx, state.items.length), 0, s.it);
      state.byPath.set(s.it.path, s.it);
    }
    computeView(); renderSidebar(); scheduleRender(); scheduleStats(); scheduleSave();
  };

  removeLocal(removedSnaps);
  if (moved.length) {
    let curMoved = moved;
    pushHistory({
      kind: 'ai-gen-delete',
      label: `删除 ${moved.length} 条 AI 生成音效`,
      undo: async () => {
        const rr = await sb.invoke('gen:restore', { pairs: curMoved }).catch(() => null);
        if (rr && rr.ok) {
          restoreLocal(removedSnaps);
          toast(`已撤回恢复 ${rr.restored.length} 条 AI 生成音效`);
        }
      },
      redo: async () => {
        const rd = await sb.invoke('gen:delete', { paths: curMoved.map((m) => m.from) }).catch(() => null);
        if (rd && rd.ok && rd.moved) curMoved = rd.moved;
        removeLocal(removedSnaps);
      }
    });
  }
  toast(`已安全删除 ${removedSnaps.length} 条 AI 生成文件（可按 Ctrl+Z 撤回还原）`);
  return { ok: true, moved };
}
