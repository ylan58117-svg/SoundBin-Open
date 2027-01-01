'use strict';

/**
 * SoundBin v3.7 Phase 3 — 专业生产力渲染层控制器（零第三方依赖）
 *
 * 包含四大子系统：
 * 1. 长录音多事件虚拟拆条（Subclips 阈值参数浮层、虚拟子行投影、内嵌 Cue 标记与一键批量导出）
 * 2. 彩色频谱热力图（20Hz → Nyquist 全频段 4096-pt 对数频谱离屏渲染 LUT，支持纯热力图 / 波形叠加无缝切换）
 * 3. 工业级 BWF bext + iXML (<UCS> + <SYNC_POINT_LIST>) 分级保护写回与波形自定义 Sync Point 锚点
 * 4. Wwise (WAAPI) / REAPER (Web Remote + ReaScript) / Pro Tools (PTSL 25.6+) 统一「⚡ 一键投递」面板
 */

const SUBCLIP_PREFS_KEY = 'sbSubclipPrefsV1';
const DAW_DELIVER_PREFS_KEY = 'sbDawDeliverPrefsV1';
const SPEC_MODE_KEY = 'sbSpectrogramModeV1';

export const DEFAULT_SUBCLIP_OPTS = Object.freeze({
  thresholdDb: -42,
  minSilenceMs: 180,
  minClipMs: 80,
  preRollMs: 8,
  tailMs: 60
});

const DEFAULT_DAW_PREFS = Object.freeze({
  preferredTarget: 'auto',   // 'auto' | 'wwise' | 'reaper' | 'protools' | 'clipboard'
  targetTrack: 'selected',   // 'selected' | 'selected_overflow' | 'new'
  multiLayout: 'parallel',   // 'parallel' | 'sequential'
  locationMode: 'cursor',    // 'cursor' | 'bwf' | 'sync'
  gapSec: 0.12,
  wwiseSubFolder: 'SoundBin',
  wwiseImportOp: 'useExisting',
  waapiUrl: '',
  reaperHttpUrl: '',
  ptslPort: 31416
});

// Perceptual Magma-like 256-step RGBA LUT (-102 dBFS .. 0 dBFS)
const MAGMA_STOPS = [
  [0.00, [7, 9, 18]],
  [0.14, [22, 15, 54]],
  [0.30, [66, 18, 108]],
  [0.48, [129, 37, 129]],
  [0.65, [196, 60, 110]],
  [0.80, [241, 113, 68]],
  [0.92, [252, 190, 93]],
  [1.00, [254, 252, 196]]
];

function buildColorLut(stops = MAGMA_STOPS) {
  const lut = new Uint8ClampedArray(256 * 4);
  for (let i = 0; i < 256; i++) {
    const t = i / 255;
    let s0 = stops[0], s1 = stops[stops.length - 1];
    for (let k = 0; k < stops.length - 1; k++) {
      if (t >= stops[k][0] && t <= stops[k + 1][0]) {
        s0 = stops[k];
        s1 = stops[k + 1];
        break;
      }
    }
    const span = Math.max(1e-6, s1[0] - s0[0]);
    const u = Math.max(0, Math.min(1, (t - s0[0]) / span));
    const o = i * 4;
    lut[o] = Math.round(s0[1][0] + (s1[1][0] - s0[1][0]) * u);
    lut[o + 1] = Math.round(s0[1][1] + (s1[1][1] - s0[1][1]) * u);
    lut[o + 2] = Math.round(s0[1][2] + (s1[1][2] - s0[1][2]) * u);
    lut[o + 3] = 255;
  }
  return lut;
}

const SPEC_LUT_MAGMA = buildColorLut(MAGMA_STOPS);

// Radix-2 FFT fallback for browser-decoded compressed files (MP3/FLAC/OGG/M4A)
function fftRadix2(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let tr = re[i]; re[i] = re[j]; re[j] = tr;
      let ti = im[i]; im[i] = im[j]; im[j] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang), wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cRe = 1, cIm = 0;
      const half = len >> 1;
      for (let k = 0; k < half; k++) {
        const uRe = re[i + k], uIm = im[i + k];
        const vRe = re[i + k + half] * cRe - im[i + k + half] * cIm;
        const vIm = re[i + k + half] * cIm + im[i + k + half] * cRe;
        re[i + k] = uRe + vRe;
        im[i + k] = uIm + vIm;
        re[i + k + half] = uRe - vRe;
        im[i + k + half] = uIm - vIm;
        const nRe = cRe * wRe - cIm * wIm;
        cIm = cRe * wIm + cIm * wRe;
        cRe = nRe;
      }
    }
  }
}

function computeSpectrogramFromAudioBuffer(audioBuf, { cols = 520, rows = 144 } = {}) {
  if (!audioBuf || !(audioBuf.length >= 128) || !(audioBuf.sampleRate > 0)) return null;
  const sampleRate = audioBuf.sampleRate;
  const frames = audioBuf.length;
  const chCount = Math.min(8, Math.max(1, audioBuf.numberOfChannels || 1));
  const chData = [];
  for (let c = 0; c < chCount; c++) chData.push(audioBuf.getChannelData(c));

  let fftSize = 4096;
  while (fftSize > 256 && frames < fftSize) fftSize >>= 1;
  const halfN = fftSize >> 1;
  const nyq = sampleRate / 2;
  const fLo = 20;
  const fHi = Math.max(fLo + 50, nyq * 0.995);
  const logLo = Math.log(fLo), logHi = Math.log(fHi);
  const logSpan = Math.max(1e-9, logHi - logLo);
  const linSpan = Math.max(1e-9, fHi - fLo);
  const fracToHz = (u) => {
    const t = Math.max(0, Math.min(1, u));
    let lo = fLo, hi = fHi;
    for (let i = 0; i < 18; i++) {
      const mid = 0.5 * (lo + hi);
      const val = 0.68 * ((Math.log(mid) - logLo) / logSpan) + 0.32 * ((mid - fLo) / linSpan);
      if (val < t) lo = mid; else hi = mid;
    }
    return 0.5 * (lo + hi);
  };

  const bandStart = new Int32Array(rows);
  const bandEnd = new Int32Array(rows);
  const bandFrac = new Float32Array(rows);
  for (let r = 0; r < rows; r++) {
    const hz0 = fracToHz(r / rows);
    const hz1 = fracToHz((r + 1) / rows);
    const fk0 = (hz0 / nyq) * halfN;
    const fk1 = (hz1 / nyq) * halfN;
    const k0 = Math.max(1, Math.min(halfN - 1, Math.floor(fk0)));
    const k1 = Math.max(k0, Math.min(halfN - 1, Math.ceil(fk1) - 1));
    bandStart[r] = k0;
    bandEnd[r] = k1;
    bandFrac[r] = k0 === k1 ? Math.max(0, Math.min(1, fk0 - k0)) : -1;
  }

  const win = new Float32Array(fftSize);
  for (let i = 0; i < fftSize; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (fftSize - 1));
  const re = new Float64Array(fftSize);
  const im = new Float64Array(fftSize);
  const mag = new Float32Array(halfN);
  const out = new Uint8Array(cols * rows);
  const invCh = 1 / chCount;
  const normScale = 1 / (fftSize * 0.25);
  const maxStart = Math.max(0, frames - fftSize);

  for (let col = 0; col < cols; col++) {
    const fOff = cols > 1 ? Math.round((col * maxStart) / (cols - 1)) : 0;
    re.fill(0);
    im.fill(0);
    const lim = Math.min(fftSize, frames - fOff);
    for (let f = 0; f < lim; f++) {
      let s = 0;
      for (let c = 0; c < chCount; c++) s += chData[c][fOff + f] || 0;
      re[f] = (s * invCh) * win[f];
    }
    fftRadix2(re, im);
    for (let k = 1; k < halfN; k++) mag[k] = Math.hypot(re[k], im[k]) * normScale;
    const colBase = col * rows;
    for (let r = 0; r < rows; r++) {
      const a = bandStart[r], b = bandEnd[r];
      let m = 0;
      if (bandFrac[r] >= 0 && a + 1 < halfN) {
        const t = bandFrac[r];
        m = mag[a] * (1 - t) + mag[a + 1] * t;
      } else {
        for (let k = a; k <= b; k++) if (mag[k] > m) m = mag[k];
      }
      const db = 20 * Math.log10(m + 1e-9);
      out[colBase + r] = Math.max(0, Math.min(255, Math.round(((db + 102) / 102) * 255)));
    }
  }
  return {
    ok: true,
    cols,
    rows,
    fLo,
    fHi,
    scale: 'hybrid',
    sampleRate,
    duration: frames / sampleRate,
    startSec: 0,
    endSec: frames / sampleRate,
    data: out
  };
}

/** 轻量前端峰值拆条快速预估（与 peaks-worker 算法严格同构，用于 ≥12s 列表行毫秒级显示 `▸ N 段`） */
export function estimateSubclipCountFromPeaks(peaks, durationHint = 0, opts = DEFAULT_SUBCLIP_OPTS) {
  if (!peaks || !peaks.data || !(peaks.bins > 0)) return 0;
  const bins = peaks.bins | 0;
  const bps = Number(peaks.binsPerSecond) > 0 ? Number(peaks.binsPerSecond) : 320;
  const dur = Number(durationHint) > 0 ? Number(durationHint) : (bins / bps);
  if (dur < 12) return 0;
  const ch = Math.max(1, Math.min(8, Number(peaks.channels) || 1));
  const data = peaks.data;
  const thrAmp = Math.max(1, Math.round(Math.pow(10, (Number(opts.thresholdDb) || -42) / 20) * 32767));
  const minSilBins = Math.max(1, Math.round(((Number(opts.minSilenceMs) || 180) / 1000) * bps));
  const minClipBins = Math.max(1, Math.round(((Number(opts.minClipMs) || 80) / 1000) * bps));

  const segs = [];
  let inSeg = false, segStart = 0, lastActive = 0;
  for (let b = 0; b < bins; b++) {
    let m = 0;
    const base = b * ch * 2;
    for (let c = 0; c < ch; c++) {
      const lo = Math.abs(data[base + c * 2] || 0);
      const hi = Math.abs(data[base + c * 2 + 1] || 0);
      if (lo > m) m = lo;
      if (hi > m) m = hi;
    }
    if (m >= thrAmp) {
      if (!inSeg) {
        if (segs.length && (b - segs[segs.length - 1].endBin) < minSilBins) {
          segStart = segs.pop().startBin;
        } else {
          segStart = b;
        }
        inSeg = true;
      }
      lastActive = b;
    } else if (inSeg && (b - lastActive) >= minSilBins) {
      segs.push({ startBin: segStart, endBin: lastActive + 1 });
      inSeg = false;
    }
  }
  if (inSeg) segs.push({ startBin: segStart, endBin: lastActive + 1 });
  let valid = 0;
  for (const s of segs) if ((s.endBin - s.startBin) >= minClipBins) valid++;
  return valid >= 2 ? valid : 0;
}

function renderSpectrogramToCanvas(spec) {
  if (!spec || !spec.data || !(spec.cols > 0) || !(spec.rows > 0)) return null;
  const { cols, rows, data } = spec;
  const off = document.createElement('canvas');
  off.width = cols;
  off.height = rows;
  const ctx = off.getContext('2d');
  const img = ctx.createImageData(cols, rows);
  const px = img.data;
  for (let x = 0; x < cols; x++) {
    const colBase = x * rows;
    for (let r = 0; r < rows; r++) {
      const v = data[colBase + r] & 0xff;
      const lutIdx = v * 4;
      const dstIdx = ((rows - 1 - r) * cols + x) * 4;
      px[dstIdx] = SPEC_LUT_MAGMA[lutIdx];
      px[dstIdx + 1] = SPEC_LUT_MAGMA[lutIdx + 1];
      px[dstIdx + 2] = SPEC_LUT_MAGMA[lutIdx + 2];
      px[dstIdx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return off;
}

export function createPhase3Studio({
  sb,
  state,
  wave,
  player,
  tr,
  toast,
  fmtTC,
  fmtDur,
  escapeHtml,
  baseName,
  extOf,
  ensurePeaks,
  ensureTags,
  ensureDragFile,
  decodeAudioCached,
  getUcsEntry,
  suggestUcsForItem,
  searchUcs,
  formatUcsLabel,
  markItemDirty,
  scheduleSave,
  scheduleRender,
  computeView,
  updateWavePanel,
  renderInfoPanel,
  playItem,
  addFiles,
  closeOtherDrawers
}) {
  // ---- Persistent Preferences --------------------------------------------
  let subclipOpts = { ...DEFAULT_SUBCLIP_OPTS };
  try {
    const raw = JSON.parse(localStorage.getItem(SUBCLIP_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') subclipOpts = { ...DEFAULT_SUBCLIP_OPTS, ...raw };
  } catch { /* ignore */ }

  let dawPrefs = { ...DEFAULT_DAW_PREFS };
  try {
    const raw = JSON.parse(localStorage.getItem(DAW_DELIVER_PREFS_KEY) || 'null');
    if (raw && typeof raw === 'object') dawPrefs = { ...DEFAULT_DAW_PREFS, ...raw };
  } catch { /* ignore */ }

  // 'off' | 'overlay' | 'pure'
  let specMode = 'off';
  try {
    const saved = localStorage.getItem(SPEC_MODE_KEY);
    if (saved === 'overlay' || saved === 'pure' || saved === 'off') specMode = saved;
  } catch { /* ignore */ }

  // ---- Runtime Caches & State --------------------------------------------
  const subclipCounts = new Map();        // parentPath -> saved DB subclip count
  const subclipsByParent = new Map();     // parentPath -> Array<subclip>
  const virtualSubItems = new Map();      // virtualPath ("path#sub:1") -> virtual item
  const expandedParents = new Set();      // parentPath set
  const autoEstimateCache = new Map();    // parentPath -> estimated event count (>=2)
  const cuesCache = new Map();            // filePath -> Array<cue>
  const cuesInflight = new Map();
  const specCache = new Map();            // filePath -> { spec, canvas }
  const specInflight = new Map();
  const SPEC_CACHE_MAX = 24;

  let subclipPopOpen = false;
  let dawModalOpen = false;
  let bwfModalOpen = false;
  let lastDawStatus = null;
  let expansionVersion = 0;

  function saveSubclipPrefs(patch = {}) {
    subclipOpts = { ...subclipOpts, ...patch };
    try { localStorage.setItem(SUBCLIP_PREFS_KEY, JSON.stringify(subclipOpts)); } catch { /* ignore */ }
    return subclipOpts;
  }

  function saveDawPrefs(patch = {}) {
    dawPrefs = { ...dawPrefs, ...patch };
    try { localStorage.setItem(DAW_DELIVER_PREFS_KEY, JSON.stringify(dawPrefs)); } catch { /* ignore */ }
    return dawPrefs;
  }

  // =========================================================================
  // 1. Subclips & WAV Cue / Regions Management
  // =========================================================================
  function makeSubclipKey(parentPath, subIndex) {
    return `${parentPath}#sub:${subIndex}`;
  }

  function isSubclipPath(p) {
    return typeof p === 'string' && p.includes('#sub:');
  }

  function parseSubclipPath(p) {
    if (!isSubclipPath(p)) return null;
    const idx = p.lastIndexOf('#sub:');
    if (idx <= 0) return null;
    const parentPath = p.slice(0, idx);
    const subIndex = parseInt(p.slice(idx + 5), 10);
    if (!parentPath || !Number.isInteger(subIndex) || subIndex <= 0) return null;
    return { parentPath, subIndex };
  }

  function buildVirtualSubclipItem(parentIt, sub, totalCount = 0) {
    if (!parentIt || !sub) return null;
    const vPath = makeSubclipKey(parentIt.path, sub.subIndex);
    const padDigits = Math.max(2, String(totalCount || sub.subIndex || 1).length);
    const numStr = String(sub.subIndex).padStart(padDigits, '0');
    const ext = extOf(parentIt.name) ? `.${extOf(parentIt.name).toLowerCase()}` : '.wav';
    const stem = String(parentIt.name || baseName(parentIt.path)).replace(/\.[^.]+$/, '');
    const customTag = (sub.label && !/^#\d+$/.test(String(sub.label).trim()))
      ? `_${String(sub.label).trim().replace(/[<>:"/\\|?*\x00-\x1f]+/g, '_')}`
      : '';
    const dur = Math.max(0.005, Number(sub.endSec) - Number(sub.startSec));
    const parentDur = Math.max(0.01, Number(parentIt.meta?.duration) || dur);
    const estSize = Math.max(512, Math.round((Number(parentIt.size) || 0) * Math.min(1, dur / parentDur)));

    const existing = virtualSubItems.get(vPath);
    const vItem = existing || {};
    Object.assign(vItem, {
      id: vPath,
      path: vPath,
      realPath: parentIt.path,
      parentPath: parentIt.path,
      isSubclip: true,
      subIndex: sub.subIndex,
      subTotal: totalCount || 1,
      subLabel: sub.label || `#${numStr}`,
      subSource: sub.source || 'auto',
      startSec: sub.startSec,
      endSec: sub.endSec,
      parentDuration: parentDur,
      peakDb: sub.peakDb,
      name: `${stem}_${numStr}${customTag}${ext}`,
      dir: parentIt.dir,
      size: estSize,
      mtimeMs: parentIt.mtimeMs || 0,
      missing: !!parentIt.missing,
      playable: true,
      playPath: parentIt.playPath || parentIt.transcodePath || parentIt.path,
      transcodePath: parentIt.transcodePath || null,
      analysis: 'ready',
      peaks: parentIt.peaks || null,
      peaksState: parentIt.peaks ? 'ready' : 'idle',
      ucs: parentIt.ucs || null,
      ucsCatId: parentIt.ucsCatId || null,
      categoryId: parentIt.categoryId || null,
      collections: parentIt.collections || [],
      trim: { start: sub.startSec, end: sub.endSec },
      fade: vItem.fade || null,
      pitchSt: vItem.pitchSt || parentIt.pitchSt || 0,
      reverse: vItem.reverse != null ? vItem.reverse : !!parentIt.reverse,
      soloChannel: Number.isInteger(parentIt.soloChannel) ? parentIt.soloChannel : -1,
      fx: vItem.fx || parentIt.fx || null,
      syncPoint: sub.syncOffset != null ? Number(sub.syncOffset) : null,
      rating: Math.max(0, Math.min(5, Math.round(Number(sub.rating) || 0))),
      notes: String(sub.notes || ''),
      meta: {
        ...(parentIt.meta || {}),
        duration: dur
      }
    });
    virtualSubItems.set(vPath, vItem);
    state.byPath.set(vPath, vItem);
    return vItem;
  }

  function rebuildParentVirtualSubItems(parentPath) {
    const parentIt = state.byPath.get(parentPath);
    const list = subclipsByParent.get(parentPath) || [];
    for (const [vp, vi] of virtualSubItems.entries()) {
      if (vi.parentPath === parentPath && !list.some((s) => makeSubclipKey(parentPath, s.subIndex) === vp)) {
        virtualSubItems.delete(vp);
        state.byPath.delete(vp);
      }
    }
    if (!parentIt || !list.length) return [];
    return list.map((s) => buildVirtualSubclipItem(parentIt, s, list.length)).filter(Boolean);
  }

  async function initSubclipCounts() {
    const r = await sb.invoke('subclips:counts').catch(() => null);
    if (r && r.ok && r.counts) {
      subclipCounts.clear();
      for (const [pp, cnt] of Object.entries(r.counts)) {
        if (Number(cnt) > 0) subclipCounts.set(pp, Number(cnt));
      }
      scheduleRender();
    }
  }

  async function ensureParentSubclipsLoaded(parentPath) {
    if (!parentPath) return [];
    if (subclipsByParent.has(parentPath)) {
      return subclipsByParent.get(parentPath) || [];
    }
    const r = await sb.invoke('subclips:list', { paths: [parentPath] }).catch(() => null);
    const list = (r && r.ok && r.byParent && Array.isArray(r.byParent[parentPath])) ? r.byParent[parentPath] : [];
    subclipsByParent.set(parentPath, list);
    if (list.length > 0) subclipCounts.set(parentPath, list.length);
    else subclipCounts.delete(parentPath);
    rebuildParentVirtualSubItems(parentPath);
    return list;
  }

  async function ensureWavCues(it) {
    if (!it || it.missing) return [];
    const realPath = it.realPath || it.path;
    if (!/\.(wav|bwf|rf64)$/i.test(realPath)) return [];
    if (cuesCache.has(realPath)) return cuesCache.get(realPath) || [];
    if (it.meta?.tags?.cues && Array.isArray(it.meta.tags.cues)) {
      cuesCache.set(realPath, it.meta.tags.cues);
      return it.meta.tags.cues;
    }
    if (cuesInflight.has(realPath)) return cuesInflight.get(realPath);
    const job = sb.invoke('audio:cues', {
      path: realPath,
      sampleRate: Number(it.meta?.sampleRate) || 0
    }).then((res) => {
      const cues = (res && res.ok && Array.isArray(res.cues)) ? res.cues : [];
      cuesCache.set(realPath, cues);
      const parentIt = state.byPath.get(realPath);
      if (parentIt) {
        if (!parentIt.meta) parentIt.meta = {};
        parentIt.meta.cues = cues;
        if (res && res.bwf && res.bwf.timeRefSamples > 0) {
          parentIt.meta.timeRefSamples = res.bwf.timeRefSamples;
        }
        if (res && res.syncPointSec != null && parentIt.syncPoint == null) {
          parentIt.syncPoint = res.syncPointSec;
        }
      }
      if (cues.length > 0) {
        scheduleRender();
        if (getRealCurrentPath() === realPath) {
          wave.cues = cues;
          wave.markDirty();
        }
      }
      return cues;
    }).catch(() => []).finally(() => cuesInflight.delete(realPath));
    cuesInflight.set(realPath, job);
    return job;
  }

  function getRealCurrentPath() {
    if (!state.currentPath) return '';
    const parsed = parseSubclipPath(state.currentPath);
    return parsed ? parsed.parentPath : state.currentPath;
  }

  /** 判断某父行在列表行首应展示的拆条徽章信息：{ count, expanded, kind: 'saved'|'cue'|'candidate' } | null */
  function getRowSubclipBadgeInfo(it) {
    if (!it || it.isSubclip || it.missing) return null;
    const savedCnt = subclipCounts.get(it.path) || 0;
    if (savedCnt > 0) {
      return { count: savedCnt, expanded: expandedParents.has(it.path), kind: 'saved' };
    }
    const dur = Number(it.meta?.duration) || 0;
    const cues = cuesCache.get(it.path) || it.meta?.cues || it.meta?.tags?.cues || null;
    if (Array.isArray(cues) && cues.length >= 2) {
      return { count: cues.length, expanded: false, kind: 'cue' };
    }
    if (dur < 12) return null;
    if (it.peaks && it.peaks.data) {
      let est = autoEstimateCache.get(it.path);
      if (est === undefined) {
        est = estimateSubclipCountFromPeaks(it.peaks, dur, subclipOpts);
        autoEstimateCache.set(it.path, est);
      }
      if (est >= 2) return { count: est, expanded: false, kind: 'candidate' };
      return null;
    }
    // 对 ≥12s 尚未加载峰值的 WAV 惰性探测一次内嵌 Cue（<1.5ms，不读音频体）
    if (/\.(wav|bwf)$/i.test(it.path) && !cuesCache.has(it.path) && !cuesInflight.has(it.path)) {
      void ensureWavCues(it);
    }
    return null;
  }

  async function autoDetectSubclipsForItem(it, { expand = true, silent = false, opts = null } = {}) {
    if (!it) return [];
    const parentPath = it.realPath || it.path;
    const parentIt = state.byPath.get(parentPath) || it;
    if (parentIt.missing) {
      if (!silent) toast('文件缺失，无法自动拆条');
      return [];
    }
    const effOpts = opts ? saveSubclipPrefs(opts) : subclipOpts;
    if (!parentIt.peaks) {
      await ensurePeaks(parentIt);
    }
    const dur = Number(parentIt.meta?.duration)
      || (parentIt.peaks && parentIt.peaks.binsPerSecond > 0 ? parentIt.peaks.bins / parentIt.peaks.binsPerSecond : 0);
    const res = await sb.invoke('subclips:detect', {
      path: parentPath,
      peaks: parentIt.peaks ? {
        binsPerSecond: parentIt.peaks.binsPerSecond,
        channels: parentIt.peaks.channels,
        bins: parentIt.peaks.bins,
        data: parentIt.peaks.data
      } : null,
      duration: dur,
      opts: effOpts,
      save: true
    }).catch(() => null);

    if (!res || !res.ok) {
      if (!silent) toast((res && res.error) || '自动拆条失败');
      return [];
    }
    const list = Array.isArray(res.subclips) ? res.subclips : [];
    subclipsByParent.set(parentPath, list);
    autoEstimateCache.set(parentPath, list.length);
    if (list.length > 0) {
      subclipCounts.set(parentPath, list.length);
      rebuildParentVirtualSubItems(parentPath);
      if (expand) expandedParents.add(parentPath);
      expansionVersion++;
    } else {
      subclipCounts.delete(parentPath);
      expandedParents.delete(parentPath);
      expansionVersion++;
    }
    syncCurrentWaveOverlays();
    syncSubclipPopUi();
    scheduleRender();
    if (!silent) {
      toast(list.length > 0
        ? `已虚拟拆分为 ${list.length} 段（零改动原文件，按 ↑/↓ 可逐段跳听）`
        : '未检测到多段独立事件，可调低门限 dB 重试');
    }
    return list;
  }

  async function buildSubclipsFromCues(it, { expand = true } = {}) {
    if (!it) return [];
    const parentPath = it.realPath || it.path;
    const parentIt = state.byPath.get(parentPath) || it;
    const cues = await ensureWavCues(parentIt);
    if (!cues.length) {
      toast('当前文件未包含内嵌 WAV Cue / Region 标记');
      return [];
    }
    const dur = Number(parentIt.meta?.duration) || 0;
    const res = await sb.invoke('subclips:from-cues', {
      path: parentPath,
      cues,
      duration: dur,
      sampleRate: Number(parentIt.meta?.sampleRate) || 48000,
      save: true
    }).catch(() => null);
    if (!res || !res.ok || !Array.isArray(res.subclips)) {
      toast((res && res.error) || '从 Cue 生成子片段失败');
      return [];
    }
    subclipsByParent.set(parentPath, res.subclips);
    subclipCounts.set(parentPath, res.subclips.length);
    rebuildParentVirtualSubItems(parentPath);
    if (expand && res.subclips.length) expandedParents.add(parentPath);
    expansionVersion++;
    syncCurrentWaveOverlays();
    syncSubclipPopUi();
    scheduleRender();
    toast(`已按内嵌 Cue 生成 ${res.subclips.length} 个虚拟子片段`);
    return res.subclips;
  }

  async function toggleParentSubclipsExpand(it) {
    if (!it || it.isSubclip) return;
    const pp = it.path;
    if (expandedParents.has(pp)) {
      expandedParents.delete(pp);
      expansionVersion++;
      scheduleRender();
      return;
    }
    let list = await ensureParentSubclipsLoaded(pp);
    if (!list.length) {
      const cues = cuesCache.get(pp) || it.meta?.cues || it.meta?.tags?.cues || [];
      if (Array.isArray(cues) && cues.length >= 2) {
        list = await buildSubclipsFromCues(it, { expand: true });
      } else {
        list = await autoDetectSubclipsForItem(it, { expand: true });
      }
      return;
    }
    rebuildParentVirtualSubItems(pp);
    expandedParents.add(pp);
    expansionVersion++;
    scheduleRender();
  }

  async function clearParentSubclips(it) {
    if (!it) return;
    const parentPath = it.realPath || it.path;
    await sb.invoke('subclips:delete', { parentPath }).catch(() => null);
    subclipsByParent.delete(parentPath);
    subclipCounts.delete(parentPath);
    expandedParents.delete(parentPath);
    for (const [vp, vi] of virtualSubItems.entries()) {
      if (vi.parentPath === parentPath) {
        virtualSubItems.delete(vp);
        state.byPath.delete(vp);
        state.selection.delete(vp);
      }
    }
    if (isSubclipPath(state.currentPath) && parseSubclipPath(state.currentPath)?.parentPath === parentPath) {
      state.currentPath = parentPath;
      state.focusPath = parentPath;
    }
    expansionVersion++;
    syncCurrentWaveOverlays();
    syncSubclipPopUi();
    scheduleRender();
    toast('已清除虚拟拆条记录（原音频文件完好无损）');
  }

  async function setSubclipRating(vItem, nextRating) {
    if (!vItem || !vItem.isSubclip) return;
    const val = Math.max(0, Math.min(5, Math.round(Number(nextRating) || 0)));
    vItem.rating = val;
    const list = subclipsByParent.get(vItem.parentPath) || [];
    const slot = list.find((s) => s.subIndex === vItem.subIndex);
    if (slot) slot.rating = val;
    scheduleRender();
    if (state.infoOpen && state.currentPath === vItem.path) renderInfoPanel(vItem);
    await sb.invoke('subclips:update', {
      parentPath: vItem.parentPath,
      subIndex: vItem.subIndex,
      patch: { rating: val }
    }).catch(() => null);
  }

  async function exportSubclipsBatch(it, { chooseDir = true, destDir = '', autoImport = false } = {}) {
    if (!it) return { ok: false };
    const parentPath = it.realPath || it.path;
    const parentIt = state.byPath.get(parentPath) || it;
    let list = await ensureParentSubclipsLoaded(parentPath);
    if (!list.length) {
      list = await autoDetectSubclipsForItem(parentIt, { expand: true, silent: true });
    }
    if (!list.length) {
      toast('当前音频尚未生成子片段，请先执行自动拆条');
      return { ok: false };
    }
    const res = await sb.invoke('subclips:export-batch', {
      parentPath,
      subclips: list,
      chooseDir,
      destDir
    }).catch((err) => ({ ok: false, error: String(err) }));

    if (res && res.canceled) return { ok: false, canceled: true };
    if (!res || !res.ok) {
      toast((res && res.error) || '批量导出子片段失败');
      return res || { ok: false };
    }
    if (autoImport && Array.isArray(res.files) && res.files.length) {
      const scanned = await sb.invoke('library:scan', res.files).catch(() => null);
      if (Array.isArray(scanned) && scanned.length) addFiles(scanned, { silent: true, analyzeFirst: true });
    }
    toast(`已无损导出 ${res.count} 条编号 WAV 到 ${baseName(res.destDir)}（原文件 0 字节改动）`, 3400);
    return res;
  }

  /** 将基础列表投影为含已展开虚拟子行（Subclips）的显示序列（0 展开时 O(1) 原数组直通，零内存开销） */
  let cachedProjBase = null;
  let cachedProjVer = -1;
  let cachedProjOut = null;

  function projectDisplayRows(baseRows) {
    if (!expandedParents.size || !Array.isArray(baseRows) || !baseRows.length) {
      return baseRows;
    }
    if (cachedProjBase === baseRows && cachedProjVer === expansionVersion && cachedProjOut) {
      return cachedProjOut;
    }
    const out = [];
    let insertedAny = false;
    for (let i = 0; i < baseRows.length; i++) {
      const row = baseRows[i];
      out.push(row);
      if (row && !row.isSubclip && expandedParents.has(row.path)) {
        const subs = rebuildParentVirtualSubItems(row.path);
        if (subs.length) {
          insertedAny = true;
          for (let k = 0; k < subs.length; k++) out.push(subs[k]);
        }
      }
    }
    cachedProjBase = baseRows;
    cachedProjVer = expansionVersion;
    cachedProjOut = insertedAny ? out : baseRows;
    return cachedProjOut;
  }

  // =========================================================================
  // 2. Color Spectrogram View (20Hz -> Nyquist, 60fps Offscreen Canvas)
  // =========================================================================
  async function ensureSpectrogramForItem(it) {
    if (!it || it.missing) return null;
    const realPath = it.realPath || it.path;
    const parentIt = state.byPath.get(realPath) || it;
    const srcPath = parentIt.transcodePath || parentIt.playPath || realPath;
    if (specCache.has(realPath)) return specCache.get(realPath);
    if (specInflight.has(realPath)) return specInflight.get(realPath);

    const job = (async () => {
      let spec = await sb.invoke('audio:spectrogram', {
        path: srcPath,
        opts: { cols: 640, rows: 160 }
      }).catch(() => null);

      if ((!spec || !spec.ok) && typeof decodeAudioCached === 'function') {
        const ab = await decodeAudioCached(srcPath).catch(() => null);
        if (ab) spec = computeSpectrogramFromAudioBuffer(ab, { cols: 520, rows: 144 });
      }
      if (!spec || !spec.ok || !spec.data) return null;
      const canvas = renderSpectrogramToCanvas(spec);
      if (!canvas) return null;
      const entry = { spec, canvas };
      if (specCache.size >= SPEC_CACHE_MAX) {
        const oldest = specCache.keys().next().value;
        if (oldest !== undefined) specCache.delete(oldest);
      }
      specCache.set(realPath, entry);
      if (getRealCurrentPath() === realPath) {
        wave.spectrogram = entry;
        wave.specMode = specMode;
        wave.markDirty();
      }
      return entry;
    })().finally(() => specInflight.delete(realPath));

    specInflight.set(realPath, job);
    return job;
  }

  function setSpectrogramMode(nextMode, { announce = true } = {}) {
    const m = (nextMode === 'overlay' || nextMode === 'pure') ? nextMode : 'off';
    specMode = m;
    try { localStorage.setItem(SPEC_MODE_KEY, m); } catch { /* ignore */ }
    wave.specMode = m;
    syncSpectrogramChip();
    const cur = state.byPath.get(getRealCurrentPath()) || state.byPath.get(state.currentPath);
    if (m !== 'off' && cur) {
      const hit = specCache.get(cur.realPath || cur.path);
      if (hit) {
        wave.spectrogram = hit;
      } else {
        wave.spectrogram = null;
        void ensureSpectrogramForItem(cur);
      }
    }
    wave.markDirty();
    if (announce) {
      const msg = m === 'off'
        ? '已切换回标准波形视图'
        : (m === 'overlay'
          ? '已开启「彩色频谱热力图 + 波形叠加」（20Hz → 奈奎斯特全频段，右键可切换纯热力图）'
          : '已切换为「纯彩色频谱热力图」（清晰检视 50Hz 嗡声与 96k/192k 超声频段）');
      toast(msg, 2400);
    }
  }

  function cycleSpectrogramMode() {
    const next = specMode === 'off' ? 'overlay' : (specMode === 'overlay' ? 'pure' : 'off');
    setSpectrogramMode(next, { announce: true });
  }

  function syncSpectrogramChip() {
    const btn = document.getElementById('chipSpectrogram');
    if (!btn) return;
    btn.classList.toggle('on', specMode !== 'off');
    btn.dataset.specMode = specMode;
    if (specMode === 'pure') btn.textContent = tr('频谱 热力');
    else if (specMode === 'overlay') btn.textContent = tr('频谱 叠加');
    else btn.textContent = tr('频谱图');
  }

  // =========================================================================
  // 3. Waveform Overlays Sync & Sync Point Anchor
  // =========================================================================
  function syncCurrentWaveOverlays() {
    const cur = state.byPath.get(state.currentPath);
    if (!cur) {
      wave.cues = [];
      wave.subclips = [];
      wave.activeSubIndex = 0;
      wave.syncPoint = null;
      wave.spectrogram = null;
      wave.specMode = specMode;
      syncSubclipChip(null);
      syncSpectrogramChip();
      return;
    }
    const realPath = cur.realPath || cur.path;
    const parentIt = state.byPath.get(realPath) || cur;

    // 1) Embedded WAV Cues
    const cachedCues = cuesCache.get(realPath) || parentIt.meta?.cues || parentIt.meta?.tags?.cues || null;
    wave.cues = Array.isArray(cachedCues) ? cachedCues : [];
    if (!cachedCues && /\.(wav|bwf)$/i.test(realPath)) {
      void ensureWavCues(parentIt);
    }

    // 2) Virtual Subclips
    if (subclipsByParent.has(realPath)) {
      wave.subclips = subclipsByParent.get(realPath) || [];
    } else if (subclipCounts.has(realPath)) {
      wave.subclips = [];
      void ensureParentSubclipsLoaded(realPath).then((list) => {
        if (getRealCurrentPath() === realPath) {
          wave.subclips = list;
          wave.markDirty();
          syncSubclipChip(cur);
        }
      });
    } else {
      wave.subclips = [];
    }
    wave.activeSubIndex = cur.isSubclip ? (cur.subIndex || 0) : 0;

    // 3) Custom Sync Point (absolute time on parent waveform)
    if (cur.isSubclip) {
      wave.syncPoint = (cur.syncPoint != null && Number.isFinite(Number(cur.syncPoint)))
        ? (cur.startSec + Number(cur.syncPoint))
        : null;
    } else {
      wave.syncPoint = (parentIt.syncPoint != null && Number.isFinite(Number(parentIt.syncPoint)))
        ? Number(parentIt.syncPoint)
        : null;
    }

    // 4) Color Spectrogram
    wave.specMode = specMode;
    if (specMode !== 'off') {
      const hit = specCache.get(realPath);
      if (hit) wave.spectrogram = hit;
      else {
        wave.spectrogram = null;
        void ensureSpectrogramForItem(parentIt);
      }
    }

    syncSubclipChip(cur);
    syncSpectrogramChip();
  }

  async function setCurrentSyncPoint(timeSec, { announce = true } = {}) {
    const cur = state.byPath.get(state.currentPath);
    if (!cur || cur.missing) return;
    const cleanSec = (timeSec != null && Number.isFinite(Number(timeSec)) && Number(timeSec) >= 0)
      ? Math.round(Number(timeSec) * 10000) / 10000
      : null;

    if (cur.isSubclip) {
      const rel = cleanSec == null ? null : Math.max(0, Math.min(cur.endSec - cur.startSec, cleanSec - cur.startSec));
      cur.syncPoint = rel;
      const list = subclipsByParent.get(cur.parentPath) || [];
      const slot = list.find((s) => s.subIndex === cur.subIndex);
      if (slot) slot.syncOffset = rel;
      await sb.invoke('subclips:update', {
        parentPath: cur.parentPath,
        subIndex: cur.subIndex,
        patch: { syncOffset: rel }
      }).catch(() => null);
    } else {
      cur.syncPoint = cleanSec;
      markItemDirty(cur);
      scheduleSave();
      if (state.sidecarSync) {
        void sb.invoke('sidecar:write', {
          filePath: cur.path,
          rating: cur.rating,
          notes: cur.notes,
          syncPoint: cleanSec
        }).catch(() => {});
      }
    }
    syncCurrentWaveOverlays();
    wave.markDirty();
    if (state.infoOpen) renderInfoPanel(cur);
    if (announce) {
      toast(cleanSec != null
        ? `已设置撞击同步锚点 (Sync Point)：${fmtTC(cleanSec)}（直导 REAPER / Pro Tools 可精准对齐光标）`
        : '已清除同步锚点 (Sync Point)', 2400);
    }
  }

  // =========================================================================
  // 4. Subclips Floating Popover UI (#subclipPop)
  // =========================================================================
  function syncSubclipChip(it = state.byPath.get(state.currentPath)) {
    const btn = document.getElementById('chipSubclips');
    if (!btn) return;
    if (!it) {
      btn.classList.remove('on');
      btn.textContent = tr('拆条');
      return;
    }
    const realPath = it.realPath || it.path;
    const cnt = (subclipsByParent.get(realPath)?.length) || subclipCounts.get(realPath) || 0;
    btn.classList.toggle('on', cnt > 0 || subclipPopOpen);
    btn.textContent = cnt > 0 ? `${tr('拆条')} ${cnt}` : tr('拆条');
  }

  function ensureSubclipPopover() {
    let pop = document.getElementById('subclipPop');
    if (pop) return pop;
    pop = document.createElement('div');
    pop.id = 'subclipPop';
    pop.className = 'pitch-pop subclip-pop hidden';
    pop.setAttribute('role', 'dialog');
    pop.setAttribute('aria-label', '虚拟自动拆条参数');
    pop.innerHTML = [
      '<div class="pitch-pop-head">',
      '  <strong>✂ 瞬态 / 静音自动拆条</strong>',
      '  <div style="display:flex;gap:4px;align-items:center">',
      '    <button type="button" class="btn mini ghost" id="subPopReset" title="恢复默认拆条阈值参数">重置默认</button>',
      '    <button type="button" class="icon-btn tiny" id="subPopClose" title="收起 (Esc)">✕</button>',
      '  </div>',
      '</div>',
      '<div class="subclip-pop-grid">',
      '  <label class="sub-field"><span>触发门限</span><input type="range" id="subThrDb" min="-66" max="-12" step="1" /><em id="subThrDbVal">-42 dB</em></label>',
      '  <label class="sub-field"><span>最短静音间隔</span><input type="range" id="subMinSil" min="30" max="1500" step="10" /><em id="subMinSilVal">180 ms</em></label>',
      '  <label class="sub-field"><span>最短有效片段</span><input type="range" id="subMinClip" min="20" max="1500" step="10" /><em id="subMinClipVal">80 ms</em></label>',
      '  <label class="sub-field"><span>前置留白 Pre-roll</span><input type="range" id="subPreRoll" min="0" max="200" step="1" /><em id="subPreRollVal">8 ms</em></label>',
      '  <label class="sub-field"><span>尾部余音 Tail</span><input type="range" id="subTail" min="0" max="1000" step="5" /><em id="subTailVal">60 ms</em></label>',
      '</div>',
      '<div class="subclip-pop-status muted" id="subPopStatus">零修改原文件、零磁盘膨胀，展开子行可独立试听/打星/拖入 DAW</div>',
      '<div class="subclip-pop-actions">',
      '  <button type="button" class="btn small accent-soft" id="subBtnRun">⚡ 自动拆条</button>',
      '  <button type="button" class="btn small ghost" id="subBtnFromCue">从 Cue 拆条</button>',
      '  <button type="button" class="btn small" id="subBtnExport">批量导出 WAV…</button>',
      '  <button type="button" class="btn small ghost danger" id="subBtnClear">清空</button>',
      '</div>'
    ].join('\n');
    document.body.appendChild(pop);

    const bindSlider = (id, valId, key, fmt) => {
      const inp = pop.querySelector('#' + id);
      const valEl = pop.querySelector('#' + valId);
      inp.addEventListener('input', () => {
        const v = Number(inp.value);
        valEl.textContent = fmt(v);
        saveSubclipPrefs({ [key]: v });
      });
    };
    bindSlider('subThrDb', 'subThrDbVal', 'thresholdDb', (v) => `${v} dB`);
    bindSlider('subMinSil', 'subMinSilVal', 'minSilenceMs', (v) => `${v} ms`);
    bindSlider('subMinClip', 'subMinClipVal', 'minClipMs', (v) => `${v} ms`);
    bindSlider('subPreRoll', 'subPreRollVal', 'preRollMs', (v) => `${v} ms`);
    bindSlider('subTail', 'subTailVal', 'tailMs', (v) => `${v} ms`);

    pop.querySelector('#subPopReset').addEventListener('click', () => {
      saveSubclipPrefs({ ...DEFAULT_SUBCLIP_OPTS });
      syncSubclipPopUi();
    });
    pop.querySelector('#subPopClose').addEventListener('click', () => toggleSubclipPop(false));
    pop.querySelector('#subBtnRun').addEventListener('click', () => {
      const cur = state.byPath.get(state.currentPath) || state.byPath.get(state.focusPath);
      if (!cur) { toast('先在列表中选择一条音频'); return; }
      void autoDetectSubclipsForItem(cur, { expand: true });
    });
    pop.querySelector('#subBtnFromCue').addEventListener('click', () => {
      const cur = state.byPath.get(state.currentPath) || state.byPath.get(state.focusPath);
      if (!cur) { toast('先在列表中选择一条音频'); return; }
      void buildSubclipsFromCues(cur, { expand: true });
    });
    pop.querySelector('#subBtnExport').addEventListener('click', () => {
      const cur = state.byPath.get(state.currentPath) || state.byPath.get(state.focusPath);
      if (!cur) { toast('先在列表中选择一条音频'); return; }
      void exportSubclipsBatch(cur, { chooseDir: true });
    });
    pop.querySelector('#subBtnClear').addEventListener('click', () => {
      const cur = state.byPath.get(state.currentPath) || state.byPath.get(state.focusPath);
      if (cur) void clearParentSubclips(cur);
    });

    document.addEventListener('mousedown', (e) => {
      if (!subclipPopOpen) return;
      const chip = document.getElementById('chipSubclips');
      if (pop.contains(e.target) || (chip && chip.contains(e.target))) return;
      toggleSubclipPop(false);
    });
    return pop;
  }

  function syncSubclipPopUi() {
    const pop = document.getElementById('subclipPop');
    if (!pop) return;
    const setField = (id, valId, v, txt) => {
      const inp = pop.querySelector('#' + id);
      const em = pop.querySelector('#' + valId);
      if (inp) inp.value = String(v);
      if (em) em.textContent = txt;
    };
    setField('subThrDb', 'subThrDbVal', subclipOpts.thresholdDb, `${subclipOpts.thresholdDb} dB`);
    setField('subMinSil', 'subMinSilVal', subclipOpts.minSilenceMs, `${subclipOpts.minSilenceMs} ms`);
    setField('subMinClip', 'subMinClipVal', subclipOpts.minClipMs, `${subclipOpts.minClipMs} ms`);
    setField('subPreRoll', 'subPreRollVal', subclipOpts.preRollMs, `${subclipOpts.preRollMs} ms`);
    setField('subTail', 'subTailVal', subclipOpts.tailMs, `${subclipOpts.tailMs} ms`);

    const cur = state.byPath.get(state.currentPath) || state.byPath.get(state.focusPath);
    const realPath = cur ? (cur.realPath || cur.path) : '';
    const cnt = realPath ? ((subclipsByParent.get(realPath)?.length) || subclipCounts.get(realPath) || 0) : 0;
    const cues = realPath ? (cuesCache.get(realPath) || []) : [];
    const stEl = pop.querySelector('#subPopStatus');
    if (stEl) {
      if (!cur) stEl.textContent = tr('请先选择一条长录音素材');
      else if (cnt > 0) stEl.textContent = tr(`当前已虚拟拆分为 ${cnt} 段 · 原文件 0 字节改动`);
      else if (cues.length > 0) stEl.textContent = tr(`检测到 ${cues.length} 个内嵌 WAV Cue 标记，可一键转为子片段`);
      else stEl.textContent = tr('零修改原文件、零磁盘膨胀，展开子行可独立试听/打星/拖入 DAW');
    }
    const cueBtn = pop.querySelector('#subBtnFromCue');
    if (cueBtn) cueBtn.disabled = !cues.length;
  }

  function toggleSubclipPop(force) {
    const pop = ensureSubclipPopover();
    const next = typeof force === 'boolean' ? force : !subclipPopOpen;
    if (next) {
      if (typeof closeOtherDrawers === 'function') closeOtherDrawers('subclipPop');
      syncSubclipPopUi();
      pop.classList.remove('hidden');
      const anchor = document.getElementById('chipSubclips');
      if (anchor) {
        const r = anchor.getBoundingClientRect();
        const pw = Math.min(360, window.innerWidth - 16);
        const left = Math.max(8, Math.min(window.innerWidth - pw - 8, r.left - 60));
        const bottom = Math.max(8, window.innerHeight - r.top + 6);
        pop.style.left = `${left}px`;
        pop.style.bottom = `${bottom}px`;
        pop.style.top = 'auto';
      }
    } else {
      pop.classList.add('hidden');
    }
    subclipPopOpen = next;
    syncSubclipChip();
  }

  // =========================================================================
  // 5. Unified 3-End「⚡ 一键投递」Engine & Modal (Wwise / REAPER / Pro Tools)
  // =========================================================================
  function collectDeliverTargets(explicitTargets = null) {
    const targets = [];
    if (Array.isArray(explicitTargets) && explicitTargets.length) {
      for (const it of explicitTargets) if (it && !it.missing) targets.push(it);
    } else if (state.selection.size > 0) {
      for (const p of state.selection) {
        const it = state.byPath.get(p) || virtualSubItems.get(p) || (typeof p === 'string' && p ? { path: p, name: baseName(p) } : null);
        if (it && !it.missing) targets.push(it);
      }
    }
    if (!targets.length) {
      const p = state.focusPath || state.currentPath;
      const cur = (p && (state.byPath.get(p) || virtualSubItems.get(p))) || (p ? { path: p, name: baseName(p) } : null);
      if (cur && !cur.missing) targets.push(cur);
    }
    return targets;
  }

  let deliverInFlight = false;

  async function bakeAndDeliverToTarget(mode = 'auto', explicitTargets = null, overrideCfg = null) {
    if (deliverInFlight) return { ok: false, error: 'busy' };
    const fromGlobal = !!(overrideCfg && overrideCfg.fromGlobal);
    const targets = collectDeliverTargets(explicitTargets);
    if (!targets.length) {
      toast('请先选择要投递的音频或子片段');
      if (fromGlobal) void sb.invoke('daw:hud-notify', { text: tr('请先在 SoundBin 中选中要投递的音频'), kind: 'error' }).catch(() => {});
      return { ok: false, error: 'no-targets' };
    }
    deliverInFlight = true;
    try {
    const cfg = { ...dawPrefs, ...(overrideCfg || {}) };
    const effMode = mode === 'auto' ? (cfg.preferredTarget || 'auto') : mode;

    toast(targets.length > 1
      ? `⚡ 正在异步烘焙并准备投递 ${targets.length} 条音频…`
      : '⚡ 正在准备并投递音频…', 2200);

    const preparedItems = [];
    for (let i = 0; i < targets.length; i++) {
      const it = targets[i];
      const realPath = it.realPath || it.path;
      const parentIt = state.byPath.get(realPath) || it;
      const got = await ensureDragFile(it).catch(() => null);
      if (!got || !got.path) continue;

      const origSr = Number(parentIt.meta?.sampleRate) || 48000;
      const ch = (Number.isInteger(it.soloChannel) && it.soloChannel >= 0)
        ? 1
        : (Number(parentIt.meta?.channels) || 2);
      const clipStart = it.isSubclip ? it.startSec : (it.trim ? it.trim.start : 0);
      const clipEnd = it.isSubclip ? it.endSec : (it.trim ? it.trim.end : (Number(parentIt.meta?.duration) || 0));
      const pitchSt = Number(it.pitchSt) || 0;
      const rateRatio = pitchSt ? Math.pow(2, pitchSt / 12) : 1;
      const durSec = Math.max(0.01, (clipEnd > clipStart ? (clipEnd - clipStart) : (Number(it.meta?.duration) || 1)) / rateRatio);

      // Sync Point 相对于最终切片起点的偏移秒数（变调变速后同步按比例伸缩）
      let syncOffsetSec = 0;
      if (it.isSubclip) {
        if (it.syncPoint != null && Number.isFinite(Number(it.syncPoint))) {
          syncOffsetSec = Math.max(0, Number(it.syncPoint) / rateRatio);
        }
      } else if (parentIt.syncPoint != null && Number.isFinite(Number(parentIt.syncPoint))) {
        syncOffsetSec = Math.max(0, (Number(parentIt.syncPoint) - clipStart) / rateRatio);
      }

      // 原始 BWF TimeReference（采样帧）：若为子片段/裁剪片段，自动加上片段在父录音中的帧偏移！
      const baseTimeRef = Number(parentIt.meta?.timeRefSamples || parentIt.meta?.tags?.timeRefSamples) || 0;
      const bwfTimeRefSamples = baseTimeRef > 0
        ? Math.round(baseTimeRef + clipStart * origSr)
        : 0;
      const bwfTimeSec = bwfTimeRefSamples > 0 ? (bwfTimeRefSamples / origSr) : -1;

      const cleanStem = it.isSubclip
        ? String(it.name || baseName(got.path)).replace(/\.[^.]+$/, '')
        : String(baseName(got.path)).replace(/\.[^.]+$/, '');

      preparedItems.push({
        filePath: got.path,
        cleanName: cleanStem,
        channels: ch,
        sampleRate: origSr,
        durationSec: durSec,
        syncOffsetSec,
        bwfTimeRefSamples,
        bwfSampleRate: origSr,
        bwfTimeSec
      });
    }

    if (!preparedItems.length) {
      toast('音频离线烘焙失败，未能生成可投递文件');
      if (fromGlobal) void sb.invoke('daw:hud-notify', { text: tr('音频离线烘焙失败，未能生成可投递文件'), kind: 'error' }).catch(() => {});
      return { ok: false, error: 'bake-failed' };
    }

    const res = await sb.invoke('daw:deliver', {
      target: effMode,
      fromGlobal,
      items: preparedItems,
      config: {
        targetTrack: cfg.targetTrack,
        multiLayout: cfg.multiLayout || 'parallel',
        locationMode: cfg.locationMode,
        gapSec: Number(cfg.gapSec) || 0.12,
        subFolder: cfg.wwiseSubFolder || 'SoundBin',
        importOperation: cfg.wwiseImportOp || 'useExisting',
        waapiUrl: cfg.waapiUrl || '',
        reaperHttpUrl: cfg.reaperHttpUrl || '',
        ptslPort: Number(cfg.ptslPort) || 31416,
        containerPath: cfg.containerPath || '',
        originalsSfxDir: cfg.originalsSfxDir || '',
        allowWithoutProject: !!cfg.allowWithoutProject
      }
    }).catch((err) => ({ ok: false, error: String(err) }));

    if (res && res.ok) {
      if (res.daw === 'Wwise') {
        toast(`⚡ 已投递 ${res.count} 条 Sound SFX 至 Wwise（${res.containerName || res.containerPath}）！`, 3400);
      } else if (res.daw === 'REAPER') {
        toast(`⚡ 已精准贴入 REAPER 轨道「${res.trackName || '当前轨'}」（${res.count} 条）！`, 3200);
      } else if (res.daw === 'Pro Tools') {
        toast(`⚡ 已精准入轨 Pro Tools「${res.ptslDest || '轨道'}」（${res.count} 条 · 支持 Ctrl+Z 撤回）！`, 3400);
      } else {
        toast(`已复制 ${preparedItems.length} 条音频文件到系统剪贴板（REAPER 可直接 Ctrl+V；Pro Tools 请按 F9 全局直贴）`, 3800);
      }
    } else {
      const msg = (res && res.error) || '投递未成功';
      toast(res && res.fallbackClipboard ? `${msg}（已自动复制烘焙文件至剪贴板兜底）` : `投递失败：${msg}`, 4200);
    }
    return res;
    } finally {
      deliverInFlight = false;
    }
  }

  function ensureDawDeliverModal() {
    let scrim = document.getElementById('dawDeliverScrim');
    let modal = document.getElementById('dawDeliverModal');
    if (modal) return { scrim, modal };

    scrim = document.createElement('div');
    scrim.id = 'dawDeliverScrim';
    scrim.className = 'v36-scrim hidden';
    document.body.appendChild(scrim);

    modal = document.createElement('div');
    modal.id = 'dawDeliverModal';
    modal.className = 'v36-modal daw-deliver-modal hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = [
      '<div class="v36-modal-head">',
      '  <h3>⚡ 一键异步烘焙投递（Wwise / REAPER / Pro Tools）</h3>',
      '  <div style="display:flex;gap:6px;align-items:center">',
      '    <button type="button" class="btn small ghost" id="dawBtnRefresh">刷新连接状态</button>',
      '    <button type="button" class="icon-btn" id="dawModalClose" title="关闭 (Esc)">✕</button>',
      '  </div>',
      '</div>',
      '<div class="v36-modal-body daw-deliver-body">',
      '  <div class="daw-cards-grid">',
      '    <div class="daw-target-card" data-daw-card="wwise">',
      '      <div class="daw-card-top"><strong>Wwise (WAAPI)</strong><span class="daw-status-pill" id="dawStWwise">检测中…</span></div>',
      '      <div class="daw-card-meta" id="dawMetaWwise">ws://127.0.0.1:8080/waapi</div>',
      '      <button type="button" class="btn small accent-soft daw-fire-btn" data-fire="wwise">⚡ 投递到 Wwise 容器</button>',
      '    </div>',
      '    <div class="daw-target-card" data-daw-card="reaper">',
      '      <div class="daw-card-top"><strong>REAPER 真贴轨</strong><span class="daw-status-pill" id="dawStReaper">检测中…</span></div>',
      '      <div class="daw-card-meta" id="dawMetaReaper">Web Remote / ReaScript 单实例桥接</div>',
      '      <button type="button" class="btn small accent-soft daw-fire-btn" data-fire="reaper">⚡ 贴入 REAPER 轨道</button>',
      '    </div>',
      '    <div class="daw-target-card" data-daw-card="protools">',
      '      <div class="daw-card-top"><strong>Pro Tools (PTSL)</strong><span class="daw-status-pill" id="dawStPt">检测中…</span></div>',
      '      <div class="daw-card-meta" id="dawMetaPt">gRPC 127.0.0.1:31416</div>',
      '      <button type="button" class="btn small accent-soft daw-fire-btn" data-fire="protools">⚡ 贴入 Pro Tools 轨道</button>',
      '    </div>',
      '  </div>',
      '  <div class="daw-opts-box">',
      '    <div class="daw-opt-row">',
      '      <label>默认直导目标 (软件内 Ctrl+Shift+D · DAW内全局 F9)</label>',
      '      <select id="dawPrefTarget">',
      '        <option value="auto">智能自动识别当前打开的工程</option>',
      '        <option value="wwise">Audiokinetic Wwise (WAAPI)</option>',
      '        <option value="reaper">REAPER (当前轨 + 光标)</option>',
      '        <option value="protools">Avid Pro Tools (PTSL 31416)</option>',
      '        <option value="clipboard">系统剪贴板烘焙文件流 (REAPER 等 Ctrl+V)</option>',
      '      </select>',
      '    </div>',
      '    <div class="daw-opt-row">',
      '      <label>DAW 目标轨道规则（REAPER / Pro Tools）</label>',
      '      <select id="dawTargetTrack">',
      '        <option value="selected">当前选中音频轨（遵循 Pro Tools 原生轨宽 · 立体声自动拆相邻单声道）</option>',
      '        <option value="selected_overflow">当前选中音频轨（声道不匹配或轨数不足时自动补建匹配轨）</option>',
      '        <option value="new">每次自动新建匹配声道音频轨</option>',
      '      </select>',
      '    </div>',
      '    <div class="daw-opt-row">',
      '      <label>多选音频排布方式（同时投递多条音频）</label>',
      '      <select id="dawMultiLayout">',
      '        <option value="parallel">同一光标起点纵向并列铺轨（推荐分层）</option>',
      '        <option value="sequential">同一轨道按间隔顺序连贴</option>',
      '      </select>',
      '    </div>',
      '    <div class="daw-opt-row">',
      '      <label>时间轴定位与对齐基准</label>',
      '      <select id="dawLocationMode">',
      '        <option value="cursor">当前编辑光标起点</option>',
      '        <option value="sync">自定义 Sync Point 撞击点精准对齐编辑光标</option>',
      '        <option value="bwf">原始 BWF TimeReference 时间码定位</option>',
      '      </select>',
      '    </div>',
      '    <div class="daw-opt-row">',
      '      <label>DAW 内全局直贴热键（拉帘收起态也可直接触发）</label>',
      '      <select id="dawGlobalHotkey">',
      '        <option value="F9">单键 F9（默认推荐 · 零冲突 · 兼容 Alt+Shift+V）</option>',
      '        <option value="F10">单键 F10（兼容 Alt+Shift+V）</option>',
      '        <option value="F11">单键 F11（兼容 Alt+Shift+V）</option>',
      '        <option value="Alt+D">Alt+D（单手快捷 · 兼容 Alt+Shift+V）</option>',
      '        <option value="Alt+Shift+D">Alt+Shift+D（兼容 Alt+Shift+V）</option>',
      '        <option value="Alt+Shift+V">Alt+Shift+V</option>',
      '        <option value="Control+Alt+D">Ctrl+Alt+D（经典组合）</option>',
      '        <option value="off">关闭全局热键</option>',
      '      </select>',
      '    </div>',
      '    <div class="daw-opt-row two-col">',
      '      <div><label>顺序连贴间隔 (秒)</label><input type="number" id="dawGapSec" min="0" max="30" step="0.05" value="0.12" /></div>',
      '      <div><label>Wwise Originals 子目录</label><input type="text" id="dawWwiseSub" value="SoundBin" placeholder="SoundBin" /></div>',
      '    </div>',
      '  </div>',
      '  <div class="daw-sel-summary muted" id="dawSelSummary"></div>',
      '</div>',
      '<div class="v36-modal-foot">',
      '  <button type="button" class="btn ghost" id="dawBtnUndoPt" title="一键撤回最近一次投递到 Pro Tools 的全部轨道片段（也可在 Pro Tools 直接按 Ctrl+Z）">↩ 撤回上次 Pro Tools 投递</button>',
      '  <button type="button" class="btn ghost" id="dawBtnClip">复制烘焙文件到剪贴板 (Ctrl+Shift+C)</button>',
      '  <button type="button" class="btn primary" id="dawBtnAutoFire">⚡ 立即一键投递</button>',
      '</div>'
    ].join('\n');
    document.body.appendChild(modal);

    const close = () => closeDawDeliverModal();
    scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) close(); });
    modal.querySelector('#dawModalClose').addEventListener('click', close);
    modal.querySelector('#dawBtnRefresh').addEventListener('click', () => void refreshDawModalStatus());

    const bindPref = (sel, key, parseFn = (v) => v) => {
      const el = modal.querySelector(sel);
      el.addEventListener('change', () => saveDawPrefs({ [key]: parseFn(el.value) }));
    };
    bindPref('#dawPrefTarget', 'preferredTarget');
    bindPref('#dawTargetTrack', 'targetTrack');
    bindPref('#dawMultiLayout', 'multiLayout');
    bindPref('#dawLocationMode', 'locationMode');
    bindPref('#dawGapSec', 'gapSec', (v) => Math.max(0, Number(v) || 0));
    bindPref('#dawWwiseSub', 'wwiseSubFolder', (v) => String(v || 'SoundBin').trim() || 'SoundBin');
    const hkSel = modal.querySelector('#dawGlobalHotkey');
    if (hkSel) {
      hkSel.addEventListener('change', async () => {
        const res = await sb.invoke('daw:set-global-hotkey', { customHotkey: hkSel.value }).catch(() => null);
        if (res && res.ok) {
          const listTxt = (res.globalHotkeys || []).map((k) => k.replace(/Control/g, 'Ctrl')).join(' / ');
          toast(listTxt ? `${tr('全局直贴热键已生效')}：${listTxt}` : tr('全局直贴热键已更新'), 2600);
          void refreshDawModalStatus();
        }
      });
    }

    for (const btn of modal.querySelectorAll('.daw-fire-btn')) {
      btn.addEventListener('click', async () => {
        const target = btn.dataset.fire;
        await bakeAndDeliverToTarget(target);
      });
    }
    const undoPtBtn = modal.querySelector('#dawBtnUndoPt');
    if (undoPtBtn) {
      undoPtBtn.addEventListener('click', async () => {
        const r = await sb.invoke('daw:undo-last', { ptslPort: Number(dawPrefs.ptslPort) || 31416 }).catch((e) => ({ ok: false, error: String(e) }));
        if (r && r.ok) toast(`↩ 已撤回 Pro Tools 上次投递（撤销 ${r.levels} 步）`, 2600);
        else toast((r && r.error) || '没有可撤回的投递记录', 2800);
      });
    }
    modal.querySelector('#dawBtnClip').addEventListener('click', () => void bakeAndDeliverToTarget('clipboard'));
    modal.querySelector('#dawBtnAutoFire').addEventListener('click', async () => {
      await bakeAndDeliverToTarget(dawPrefs.preferredTarget || 'auto');
    });
    return { scrim, modal };
  }

  let dawProbeSeq = 0;

  function renderDawStatusCards(st) {
    const modal = document.getElementById('dawDeliverModal');
    if (!modal || !st) return;
    const setCard = (pillId, metaId, ok, pillTxt, metaTxt) => {
      const p = modal.querySelector('#' + pillId);
      const m = modal.querySelector('#' + metaId);
      if (p) {
        p.textContent = tr(pillTxt);
        p.classList.toggle('online', !!ok);
      }
      if (m) m.textContent = metaTxt;
    };

    if (st.wwise) {
      const w = st.wwise;
      setCard(
        'dawStWwise',
        'dawMetaWwise',
        w.connected,
        w.connected ? (w.projectOpen ? '已连接' : '未开工程') : '未连接',
        w.connected
          ? `${w.projectName || tr('未打开工程')} · ${tr('容器')}: ${w.containerName} (${w.containerType})`
          : (w.url || 'ws://127.0.0.1:8080/waapi')
      );
    }
    if (st.reaper) {
      const r = st.reaper;
      setCard(
        'dawStReaper',
        'dawMetaReaper',
        r.webRemoteAlive || r.running,
        r.webRemoteAlive ? 'Web 直连' : (r.running ? '运行中' : (r.ready ? '已就绪' : '未运行')),
        r.webRemoteAlive
          ? `${r.webRemoteUrl} · ${tr('轨道')}: ${r.selectedTrackName || tr('自动')} · ${tr('光标')}: ${r.cursorSec.toFixed(2)}s`
          : (r.exe ? `${tr('单实例 ReaScript 桥接')} · ${baseName(r.exe)}` : tr('开启 REAPER 或 Web Remote 即可精准贴轨'))
      );
    }
    if (st.protools) {
      const pt = st.protools;
      const hkNote = Array.isArray(st.globalHotkeys) && st.globalHotkeys.length
        ? ` · ${tr('全局热键')}: ${st.globalHotkeys.map((k) => k.replace(/Control/g, 'Ctrl')).join(' / ')}`
        : '';
      const hkSel = modal.querySelector('#dawGlobalHotkey');
      if (hkSel && typeof st.customGlobalHotkey === 'string') hkSel.value = st.customGlobalHotkey;
      setCard(
        'dawStPt',
        'dawMetaPt',
        pt.ptslConnected,
        pt.ptslConnected ? (pt.sessionOpen ? `PTSL ${pt.ptslVersion}` : '未开工程') : '未连接',
        pt.ptslConnected && pt.sessionOpen
          ? `${pt.sessionName} (${pt.sampleRate}Hz/${pt.bitDepth}bit) · ${tr('选中轨')}: ${pt.selectedTrack?.name || tr('将自动新建轨')}${hkNote}`
          : (pt.running ? tr('Pro Tools 运行中（等待 31416 PTSL 响应）') : '127.0.0.1:31416')
      );
    }
  }

  async function refreshDawModalStatus() {
    const { modal } = ensureDawDeliverModal();
    modal.querySelector('#dawPrefTarget').value = dawPrefs.preferredTarget || 'auto';
    const normTrack = (dawPrefs.targetTrack === 'new' || dawPrefs.targetTrack === 'selected_overflow') ? dawPrefs.targetTrack : 'selected';
    modal.querySelector('#dawTargetTrack').value = normTrack;
    const mlEl = modal.querySelector('#dawMultiLayout');
    if (mlEl) mlEl.value = dawPrefs.multiLayout === 'sequential' ? 'sequential' : 'parallel';
    modal.querySelector('#dawLocationMode').value = dawPrefs.locationMode || 'cursor';
    modal.querySelector('#dawGapSec').value = String(dawPrefs.gapSec ?? 0.12);
    modal.querySelector('#dawWwiseSub').value = dawPrefs.wwiseSubFolder || 'SoundBin';

    const targets = collectDeliverTargets();
    const sumEl = modal.querySelector('#dawSelSummary');
    if (sumEl) {
      sumEl.textContent = targets.length
        ? `${tr(`待投递队列：${targets.length} 条`)}（${targets.slice(0, 3).map((x) => x.name).join('、')}${targets.length > 3 ? '…' : ''}）· ${tr('自动包含修剪/淡入淡出/变调/倒放/FX/活体 VST3')}`
        : tr('当前未选中素材：请先在主列表或子片段中选择音频');
    }

    const mySeq = ++dawProbeSeq;
    const st = await sb.invoke('daw:probe-all', {
      waapiUrl: dawPrefs.waapiUrl || undefined,
      reaperHttpUrl: dawPrefs.reaperHttpUrl || undefined,
      ptslPort: dawPrefs.ptslPort || 31416
    }).catch(() => null);
    if (mySeq !== dawProbeSeq || !st) return;
    lastDawStatus = st;
    renderDawStatusCards(st);
  }

  function openDawDeliverModal() {
    if (typeof closeOtherDrawers === 'function') closeOtherDrawers('dawDeliver');
    toggleSubclipPop(false);
    const { scrim, modal } = ensureDawDeliverModal();
    scrim.classList.remove('hidden');
    modal.classList.remove('hidden');
    dawModalOpen = true;
    void refreshDawModalStatus();
  }

  function closeDawDeliverModal() {
    const scrim = document.getElementById('dawDeliverScrim');
    const modal = document.getElementById('dawDeliverModal');
    if (scrim) scrim.classList.add('hidden');
    if (modal) modal.classList.add('hidden');
    dawModalOpen = false;
  }

  // =========================================================================
  // 6. Industrial BWF bext + iXML (<UCS> + Sync Point) Safe Writeback Modal
  // =========================================================================
  let bwfTargets = [];

  function ensureBwfWritebackModal() {
    let scrim = document.getElementById('bwfWriteScrim');
    let modal = document.getElementById('bwfWriteModal');
    if (modal) return { scrim, modal };

    scrim = document.createElement('div');
    scrim.id = 'bwfWriteScrim';
    scrim.className = 'v36-scrim hidden';
    document.body.appendChild(scrim);

    modal = document.createElement('div');
    modal.id = 'bwfWriteModal';
    modal.className = 'v36-modal bwf-write-modal hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.innerHTML = [
      '<div class="v36-modal-head">',
      '  <h3 id="bwfModalTitle">🛡 BWF (bext) + iXML (&lt;UCS&gt;) 元数据分级安全保存</h3>',
      '  <button type="button" class="icon-btn" id="bwfModalClose" title="关闭 (Esc)">✕</button>',
      '</div>',
      '<div class="v36-modal-body bwf-modal-body">',
      '  <div class="bwf-tier-box">',
      '    <label class="bwf-tier-opt">',
      '      <input type="radio" name="bwfTierMode" value="sidecar" checked />',
      '      <div><strong>安全伴生模式（默认推荐 · 0 字节改动原文件）</strong><div class="muted">写入本地 SQLite 数据库与同目录 <code>.soundbin.meta.json</code>，跨设备无损同步 UCS / 备注 / Sync Point。</div></div>',
      '    </label>',
      '    <label class="bwf-tier-opt">',
      '      <input type="radio" name="bwfTierMode" value="wav" />',
      '      <div><strong>工业级内嵌写回原 WAV（BWF bext + iXML &lt;UCS&gt; + Sync Point）</strong><div class="muted">无损写入标准 EBU Tech 3285 <code>bext</code> 与 <code>iXML</code> 块（Soundminer / BaseHead / Pro Tools / Wwise 通用），写前校验完整性并自动留存 <code>.wav.bak</code> 原文件备份。</div></div>',
      '    </label>',
      '    <label class="bwf-confirm-row hidden" id="bwfConfirmWrap">',
      '      <input type="checkbox" id="bwfChkConfirm" />',
      '      <span>我已确认需要将元数据直接写回原 WAV 文件（系统将自动生成 <code>.wav.bak</code> 原始备份）</span>',
      '    </label>',
      '  </div>',
      '  <div class="bwf-form-grid">',
      '    <div><label>UCS CatID / 分类</label><select id="bwfUcsSelect"></select></div>',
      '    <div><label>FXName（标准音效名）</label><input type="text" id="bwfFxName" /></div>',
      '    <div class="full"><label>BWF Description / 描述备注（支持 UTF-8 中英日韩）</label><textarea id="bwfDesc" rows="2"></textarea></div>',
      '    <div><label>Originator / 声音设计师</label><input type="text" id="bwfDesigner" placeholder="Sound Designer" /></div>',
      '    <div><label>Library / 所属音效库</label><input type="text" id="bwfLibrary" /></div>',
      '    <div><label>Keywords / 检索关键词（逗号分隔）</label><input type="text" id="bwfKeywords" /></div>',
      '    <div><label>撞击同步锚点 Sync Point (秒)</label><div style="display:flex;gap:4px"><input type="number" id="bwfSyncSec" min="0" step="0.001" placeholder="未设置" /><button type="button" class="btn mini ghost" id="bwfBtnUsePlayhead" title="取当前波形播放头位置">取播放头</button></div></div>',
      '  </div>',
      '</div>',
      '<div class="v36-modal-foot">',
      '  <button type="button" class="btn ghost" id="bwfBtnCancel">取消</button>',
      '  <button type="button" class="btn primary" id="bwfBtnSave">保存伴生元数据</button>',
      '</div>'
    ].join('\n');
    document.body.appendChild(modal);

    const syncTierUi = () => {
      const mode = modal.querySelector('input[name="bwfTierMode"]:checked')?.value || 'sidecar';
      const confirmWrap = modal.querySelector('#bwfConfirmWrap');
      const chk = modal.querySelector('#bwfChkConfirm');
      const saveBtn = modal.querySelector('#bwfBtnSave');
      confirmWrap.classList.toggle('hidden', mode !== 'wav');
      if (mode === 'wav') {
        saveBtn.textContent = tr('写回原 WAV（自动留 .bak 备份）');
        saveBtn.disabled = !chk.checked;
      } else {
        saveBtn.textContent = tr('保存伴生元数据（零改原文件）');
        saveBtn.disabled = false;
      }
    };

    for (const r of modal.querySelectorAll('input[name="bwfTierMode"]')) {
      r.addEventListener('change', syncTierUi);
    }
    modal.querySelector('#bwfChkConfirm').addEventListener('change', syncTierUi);
    modal.querySelector('#bwfBtnUsePlayhead').addEventListener('click', () => {
      const t = Math.max(0, Number(player.currentTime || wave.time) || 0);
      modal.querySelector('#bwfSyncSec').value = t.toFixed(3);
    });
    modal.querySelector('#bwfModalClose').addEventListener('click', closeBwfWritebackModal);
    modal.querySelector('#bwfBtnCancel').addEventListener('click', closeBwfWritebackModal);
    scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) closeBwfWritebackModal(); });

    modal.querySelector('#bwfBtnSave').addEventListener('click', async () => {
      const mode = modal.querySelector('input[name="bwfTierMode"]:checked')?.value || 'sidecar';
      const confirmed = mode === 'wav' && modal.querySelector('#bwfChkConfirm').checked;
      if (mode === 'wav' && !confirmed) {
        toast('请先勾选确认写回原 WAV 文件');
        return;
      }
      const catId = modal.querySelector('#bwfUcsSelect').value || '';
      const ucsEntry = catId ? getUcsEntry(catId) : null;
      const fxName = modal.querySelector('#bwfFxName').value.trim();
      const description = modal.querySelector('#bwfDesc').value.trim();
      const designer = modal.querySelector('#bwfDesigner').value.trim();
      const library = modal.querySelector('#bwfLibrary').value.trim();
      const keywords = modal.querySelector('#bwfKeywords').value.trim();
      const syncRaw = modal.querySelector('#bwfSyncSec').value.trim();
      const syncPointSec = syncRaw !== '' && Number.isFinite(Number(syncRaw)) && Number(syncRaw) >= 0
        ? Number(syncRaw)
        : null;

      let okCount = 0, wavCount = 0, failCount = 0;
      for (const rawIt of bwfTargets) {
        const realPath = rawIt.realPath || rawIt.path;
        const it = state.byPath.get(realPath) || rawIt;
        if (!it || it.missing) continue;

        if (ucsEntry) {
          it.ucsCatId = ucsEntry.id;
          it.ucs = {
            ...(it.ucs || {}),
            catId: ucsEntry.id,
            official: true,
            category: ucsEntry.cat,
            sub: ucsEntry.sub,
            catZh: ucsEntry.catZh,
            subZh: ucsEntry.subZh,
            catShort: ucsEntry.short
          };
        }
        if (description) it.notes = description;
        it.syncPoint = syncPointSec;
        markItemDirty(it);

        const isWav = /\.wav$/i.test(realPath);
        const res = await sb.invoke('audio:write-bwf-ixml', {
          path: realPath,
          writeSidecar: true,
          confirmWriteOriginal: confirmed && isWav,
          meta: {
            rating: it.rating,
            notes: it.notes,
            description: description || it.notes || '',
            fxName: fxName || String(it.name || '').replace(/\.[^.]+$/, ''),
            designer,
            originator: designer || 'SoundBin 3.7',
            library,
            keywords,
            syncPointSec,
            ucs: ucsEntry ? {
              catId: ucsEntry.id,
              category: ucsEntry.cat,
              subCategory: ucsEntry.sub,
              fxName: fxName || String(it.name || '').replace(/\.[^.]+$/, ''),
              keywords,
              designer,
              library
            } : (catId ? { catId } : null)
          }
        }).catch(() => null);

        if (res && res.ok) {
          okCount++;
          if (res.wroteWav) {
            wavCount++;
            cuesCache.delete(realPath);
            if (it.meta) { it.meta.tags = undefined; it.meta.tagGroups = undefined; it.meta.isBWF = true; }
            void ensureTags(it).then(() => {
              if (getRealCurrentPath() === realPath && state.infoOpen) renderInfoPanel(it);
            });
          }
        } else {
          failCount++;
        }
      }

      scheduleSave();
      syncCurrentWaveOverlays();
      wave.markDirty();
      scheduleRender();
      const cur = state.byPath.get(state.currentPath);
      if (cur && state.infoOpen) renderInfoPanel(cur);
      closeBwfWritebackModal();

      if (mode === 'wav') {
        toast(`已写回 ${wavCount} 个 WAV 的标准 BWF bext + iXML (<UCS>) 块（原文件已自动保留 .bak 备份）${failCount ? `，失败 ${failCount}` : ''}`, 3600);
      } else {
        toast(`已安全保存 ${okCount} 条素材元数据至数据库与 .soundbin.meta.json（原音频 0 字节改动）`, 3200);
      }
    });

    return { scrim, modal };
  }

  function openBwfWritebackModal(targets = null) {
    const list = (Array.isArray(targets) && targets.length ? targets : collectDeliverTargets())
      .map((x) => state.byPath.get(x.realPath || x.path) || x)
      .filter((x, i, a) => x && !x.missing && a.findIndex((y) => y.path === x.path) === i);
    if (!list.length) {
      toast('请先选择要编辑 BWF / iXML 元数据的音频');
      return;
    }
    bwfTargets = list;
    if (typeof closeOtherDrawers === 'function') closeOtherDrawers('bwfWrite');
    toggleSubclipPop(false);

    const { scrim, modal } = ensureBwfWritebackModal();
    const first = list[0];
    const t = first.meta?.tags || {};
    const curUcs = getUcsEntry(first.ucsCatId || first.ucs?.catId) || suggestUcsForItem(first);
    const ucsChoices = searchUcs('', 80);
    if (curUcs && !ucsChoices.some((e) => e.id === curUcs.id)) ucsChoices.unshift(curUcs);
    const sel = modal.querySelector('#bwfUcsSelect');
    sel.innerHTML = `<option value="">${escapeHtml(tr('— 不变更 / 未指定 —'))}</option>`
      + ucsChoices.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(formatUcsLabel(e))}</option>`).join('');
    sel.value = curUcs ? curUcs.id : '';

    modal.querySelector('#bwfFxName').value = t.title || String(first.name || '').replace(/\.[^.]+$/, '');
    modal.querySelector('#bwfDesc').value = first.notes || t.comment || '';
    modal.querySelector('#bwfDesigner').value = t.artist || '';
    modal.querySelector('#bwfLibrary').value = t.album || baseName(first.dir || '');
    modal.querySelector('#bwfKeywords').value = t.keywords || '';
    modal.querySelector('#bwfSyncSec').value = first.syncPoint != null ? Number(first.syncPoint).toFixed(3) : '';

    const radios = modal.querySelectorAll('input[name="bwfTierMode"]');
    radios[0].checked = true;
    radios[1].checked = false;
    modal.querySelector('#bwfChkConfirm').checked = false;
    modal.querySelector('#bwfConfirmWrap').classList.add('hidden');
    modal.querySelector('#bwfBtnSave').textContent = tr('保存伴生元数据（零改原文件）');
    modal.querySelector('#bwfBtnSave').disabled = false;

    scrim.classList.remove('hidden');
    modal.classList.remove('hidden');
    bwfModalOpen = true;
  }

  function closeBwfWritebackModal() {
    const scrim = document.getElementById('bwfWriteScrim');
    const modal = document.getElementById('bwfWriteModal');
    if (scrim) scrim.classList.add('hidden');
    if (modal) modal.classList.add('hidden');
    bwfModalOpen = false;
  }

  function hasOpenModal() {
    return dawModalOpen || bwfModalOpen;
  }

  function closeTopModal() {
    if (bwfModalOpen) { closeBwfWritebackModal(); return true; }
    if (dawModalOpen) { closeDawDeliverModal(); return true; }
    if (subclipPopOpen) { toggleSubclipPop(false); return true; }
    return false;
  }

  function refreshI18n() {
    syncSpectrogramChip();
    syncSubclipChip();
    if (document.getElementById('subclipPop')) syncSubclipPopUi();
    if (document.getElementById('dawDeliverModal')) {
      const targets = collectDeliverTargets();
      const sumEl = document.getElementById('dawSelSummary');
      if (sumEl) {
        sumEl.textContent = targets.length
          ? `${tr(`待投递队列：${targets.length} 条`)}（${targets.slice(0, 3).map((x) => x.name).join('、')}${targets.length > 3 ? '…' : ''}）· ${tr('自动包含修剪/淡入淡出/变调/倒放/FX/活体 VST3')}`
          : tr('当前未选中素材：请先在主列表或子片段中选择音频');
      }
      if (lastDawStatus) {
        dawProbeSeq++;
        renderDawStatusCards(lastDawStatus);
      }
    }
    const bwfSel = document.getElementById('bwfUcsSelect');
    if (bwfSel) {
      const prevVal = bwfSel.value;
      const curUcs = prevVal ? getUcsEntry(prevVal) : null;
      const ucsChoices = searchUcs('', 80);
      if (curUcs && !ucsChoices.some((e) => e.id === curUcs.id)) ucsChoices.unshift(curUcs);
      bwfSel.innerHTML = `<option value="">${escapeHtml(tr('— 不变更 / 未指定 —'))}</option>`
        + ucsChoices.map((e) => `<option value="${escapeHtml(e.id)}">${escapeHtml(formatUcsLabel(e))}</option>`).join('');
      bwfSel.value = prevVal;
    }
  }

  // 3.7.0 监听全局快捷键 Ctrl+Alt+D / Ctrl+Alt+V（在 Pro Tools / REAPER / Wwise 前台直接触发，无需切回 SoundBin）
  if (sb && typeof sb.on === 'function') {
    sb.on('daw:global-deliver', (ev) => {
      const target = (ev && typeof ev.target === 'string' && ev.target) ? ev.target : 'auto';
      void bakeAndDeliverToTarget(target, null, { fromGlobal: true, hotkey: (ev && ev.hotkey) || '' });
    });
  }

  return {
    initSubclipCounts,
    refreshI18n,
    getSubclipOpts: () => ({ ...subclipOpts }),
    saveSubclipPrefs,
    getDawPrefs: () => ({ ...dawPrefs }),
    saveDawPrefs,
    getSpectrogramMode: () => specMode,
    setSpectrogramMode,
    cycleSpectrogramMode,
    ensureSpectrogramForItem,
    ensureWavCues,
    ensureParentSubclipsLoaded,
    getRowSubclipBadgeInfo,
    autoDetectSubclipsForItem,
    buildSubclipsFromCues,
    toggleParentSubclipsExpand,
    clearParentSubclips,
    setSubclipRating,
    exportSubclipsBatch,
    projectDisplayRows,
    isSubclipPath,
    parseSubclipPath,
    getRealCurrentPath,
    syncCurrentWaveOverlays,
    setCurrentSyncPoint,
    toggleSubclipPop,
    isSubclipPopOpen: () => subclipPopOpen,
    bakeAndDeliverToTarget,
    openDawDeliverModal,
    closeDawDeliverModal,
    openBwfWritebackModal,
    closeBwfWritebackModal,
    hasOpenModal,
    closeTopModal,
    getLastDawStatus: () => lastDawStatus
  };
}
