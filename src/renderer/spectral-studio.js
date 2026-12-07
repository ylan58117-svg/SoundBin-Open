'use strict';

import { tr } from './i18n.js';

/* ==========================================================================
   spectral-studio.js — 2.1.7 频谱相似检索引擎前端面板 + 压缩格式浏览器 FFT 提取器
   - PCM (WAV/AIFF/RF64) 由主进程 peaks-worker.js 直接 16×1024-pt FFT 并持久化到 SQLite
   - 压缩格式 (MP3/FLAC/OGG/M4A) 通过 Web Audio decodeAudioData 用完全一致的 36 维算法提取并入库
   ========================================================================== */

function fftInPlace(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      let t = re[i]; re[i] = re[j]; re[j] = t;
      t = im[i]; im[i] = im[j]; im[j] = t;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wRe = Math.cos(ang), wIm = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cRe = 1, cIm = 0;
      for (let k = 0; k < len / 2; k++) {
        const uRe = re[i + k], uIm = im[i + k];
        const vRe = re[i + k + len / 2] * cRe - im[i + k + len / 2] * cIm;
        const vIm = re[i + k + len / 2] * cIm + im[i + k + len / 2] * cRe;
        re[i + k] = uRe + vRe; im[i + k] = uIm + vIm;
        re[i + k + len / 2] = uRe - vRe; im[i + k + len / 2] = uIm - vIm;
        const nRe = cRe * wRe - cIm * wIm;
        cIm = cRe * wIm + cIm * wRe; cRe = nRe;
      }
    }
  }
}

export function extractSpectralFromAudioBuffer(ab) {
  if (!ab || !ab.length || !ab.sampleRate) return null;
  const sr = ab.sampleRate, frames = ab.length, chCount = Math.min(ab.numberOfChannels || 1, 4);
  const chs = Array.from({ length: chCount }, (_, c) => ab.getChannelData(c));
  const N = 1024, BANDS = 16, M = 16;
  const re = new Float64Array(N), im = new Float64Array(N), win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const nyq = sr / 2, fLo = 40, fHi = Math.min(18000, nyq * 0.96);
  const logLo = Math.log(fLo), logHi = Math.log(Math.max(fLo + 10, fHi));
  const edges = new Int32Array(BANDS + 1);
  for (let b = 0; b <= BANDS; b++) {
    const hz = Math.exp(logLo + ((logHi - logLo) * b) / BANDS);
    edges[b] = Math.min(N / 2 - 1, Math.max(1, Math.round((hz / nyq) * (N / 2))));
  }
  const bandSum = new Float64Array(BANDS), bandSq = new Float64Array(BANDS), frameRms = new Float64Array(M);
  let wSum = 0, centSum = 0, rollSum = 0, flatSum = 0, globalPeak = 0;
  const span = Math.max(0, frames - N);
  for (let w = 0; w < M; w++) {
    const start = span > 0 ? Math.round((0.02 + 0.96 * (w / (M - 1))) * span) : 0;
    re.fill(0); im.fill(0);
    let sq = 0;
    for (let f = 0; f < N; f++) {
      let v = 0;
      const idx = start + f;
      if (idx < frames) {
        for (let c = 0; c < chCount; c++) v += chs[c][idx];
        v /= chCount;
      }
      const av = v < 0 ? -v : v;
      if (av > globalPeak) globalPeak = av;
      sq += v * v;
      re[f] = v * win[f];
    }
    const rms = Math.sqrt(sq / N);
    frameRms[w] = rms;
    fftInPlace(re, im);
    const mag = new Float64Array(N / 2);
    let totE = 0, logGeo = 0, centNum = 0, magSum = 0;
    for (let k = 1; k < N / 2; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]) / (N / 2);
      mag[k] = m; magSum += m;
      const e = m * m; totE += e;
      logGeo += Math.log(m + 1e-9);
      centNum += e * (k / (N / 2));
    }
    const bVal = new Float64Array(BANDS);
    let bNorm = 0;
    for (let b = 0; b < BANDS; b++) {
      const a = edges[b], eIdx = Math.max(a, edges[b + 1] - 1);
      let s = 0;
      for (let k = a; k <= eIdx; k++) s += mag[k];
      const lv = Math.log1p(40 * (s / (eIdx - a + 1)));
      bVal[b] = lv; bNorm += lv * lv;
    }
    bNorm = Math.sqrt(bNorm) || 1;
    const wt = rms + 1e-4; wSum += wt;
    for (let b = 0; b < BANDS; b++) {
      const nv = bVal[b] / bNorm;
      bandSum[b] += nv * wt; bandSq[b] += nv * nv * wt;
    }
    const centHz = totE > 1e-12 ? (centNum / totE) * nyq : fLo;
    const centN = Math.max(0, Math.min(1, (Math.log(Math.max(fLo, centHz)) - logLo) / (logHi - logLo)));
    let acc = 0, rollBin = 1;
    for (let k = 1; k < N / 2; k++) { acc += mag[k] * mag[k]; if (acc >= totE * 0.85) { rollBin = k; break; } }
    const rollN = Math.max(0, Math.min(1, (Math.log(Math.max(fLo, (rollBin / (N / 2)) * nyq)) - logLo) / (logHi - logLo)));
    const flatN = Math.max(0, Math.min(1, Math.exp(logGeo / (N / 2 - 1)) / (magSum / (N / 2 - 1) + 1e-9)));
    centSum += centN * wt; rollSum += rollN * wt; flatSum += flatN * wt;
  }
  const vec = new Float32Array(36);
  let tNorm = 0, eNorm = 0, sNorm = 0, meanRms = 0, maxJump = 0;
  for (let b = 0; b < BANDS; b++) { vec[b] = bandSum[b] / (wSum || 1); tNorm += vec[b] * vec[b]; }
  tNorm = Math.sqrt(tNorm) || 1;
  for (let b = 0; b < BANDS; b++) vec[b] /= tNorm;
  for (let i = 0; i < 8; i++) {
    const v = (frameRms[i * 2] + frameRms[i * 2 + 1]) * 0.5;
    vec[16 + i] = v; eNorm += v * v; meanRms += v;
    if (i > 0) maxJump = Math.max(maxJump, Math.abs(v - vec[16 + i - 1]));
  }
  eNorm = Math.sqrt(eNorm) || 1; meanRms /= 8;
  for (let i = 0; i < 8; i++) vec[16 + i] /= eNorm;
  for (let i = 0; i < 8; i++) {
    const b0 = i * 2, b1 = i * 2 + 1;
    const m0 = bandSum[b0] / (wSum || 1), v0 = Math.max(0, bandSq[b0] / (wSum || 1) - m0 * m0);
    const m1 = bandSum[b1] / (wSum || 1), v1 = Math.max(0, bandSq[b1] / (wSum || 1) - m1 * m1);
    const sd = (Math.sqrt(v0) + Math.sqrt(v1)) * 0.5;
    vec[24 + i] = sd; sNorm += sd * sd;
  }
  sNorm = Math.sqrt(sNorm) || 1;
  for (let i = 0; i < 8; i++) vec[24 + i] /= sNorm;
  const centroid = centSum / (wSum || 1), rolloff = rollSum / (wSum || 1), flatness = flatSum / (wSum || 1);
  const crest = Math.min(1, Math.log1p(globalPeak / (meanRms + 1e-5)) / Math.log(18));
  const transient = Math.max(0, Math.min(1, crest * 0.58 + Math.min(1, maxJump / (meanRms + 1e-4) * 0.45) * 0.42));
  vec[32] = centroid; vec[33] = rolloff; vec[34] = flatness; vec[35] = transient;
  return { duration: ab.duration || (frames / sr), vec: Array.from(vec), centroid, rolloff, flatness, transient };
}

function miniSpecBarsHtml(bands, maxH = 18) {
  if (!Array.isArray(bands) || !bands.length) return '';
  let peak = 0.001;
  for (const v of bands) if (v > peak) peak = v;
  const bars = bands.slice(0, 16).map((v, i) => {
    const h = Math.max(2, Math.round((v / peak) * maxH));
    return `<rect x="${i * 4}" y="${maxH - h}" width="2.8" height="${h}" rx="1"/>`;
  }).join('');
  return `<svg class="spec-mini-bars" viewBox="0 0 64 ${maxH}" width="64" height="${maxH}" aria-hidden="true">${bars}</svg>`;
}

export function initSpectralStudio({ sb, state, dom, selectItem, startDragOut, hydratePaths, addToBasket, openAiWithSpectral, fmtDur, fmtTC, toast, canAutoIndex, getBatchLimit }) {
  let mode = 'spectral';
  let targetPath = null;
  let blendOpen = false;
  let targetBPath = null;
  let blendMode = 'mix'; // 'mix' | 'graft'
  let blendAlpha = 0.5;
  let indexing = false;
  let lastProgress = null;
  let renderSeq = 0;

  async function ensureBrowserSpectral(it) {
    try {
      const url = `snd://app/audio?p=${encodeURIComponent(it.path)}`;
      const resp = await fetch(url);
      if (!resp.ok) return false;
      const arr = await resp.arrayBuffer();
      const AC = window.AudioContext || window.webkitAudioContext;
      const ctx = new AC();
      try {
        const ab = await ctx.decodeAudioData(arr);
        const sp = extractSpectralFromAudioBuffer(ab);
        if (!sp) return false;
        await sb.invoke('spectral:put', { path: it.path, mtime: it.mtimeMs || 0, ...sp });
        return true;
      } finally {
        try { await ctx.close(); } catch { /* ignore */ }
      }
    } catch { return false; }
  }

  async function startIndex(paths, label, { silent = false } = {}) {
    const list = (paths || []).filter(Boolean);
    if (!list.length) { if (!silent && toast) toast('没有可分析听感特征的音频'); return; }
    indexing = true;
    const r = await sb.invoke('spectral:index-start', { paths: list }).catch(() => null);
    if (!r || !r.ok) { indexing = false; if (!silent && toast) toast('后台听感分析启动失败'); return; }
    if (!r.queued) {
      indexing = false;
      if (!silent && toast) toast(`${label || '当前范围'}已完成听感分析（共 ${r.indexed} 条）`);
      if (targetPath) void render(targetPath, { noAutoKick: true });
      return;
    }
    if (!silent && toast) toast(`正在后台静默分析 ${r.queued} 条音频的听感特征…`);
    if (targetPath) void render(targetPath, { noAutoKick: true });
  }

  let idleTimer = 0;
  function cancelIndex() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = 0; }
    indexing = false;
    try { sb.invoke('spectral:index-cancel'); } catch { /* ignore */ }
  }
  function scheduleIdleIndex(paths, delayMs = 4500) {
    if (idleTimer) clearTimeout(idleTimer);
    if (typeof canAutoIndex === 'function' && !canAutoIndex()) return;
    idleTimer = setTimeout(async () => {
      idleTimer = 0;
      if (indexing) return;
      if (typeof canAutoIndex === 'function' && !canAutoIndex()) return;
      const lim = typeof getBatchLimit === 'function' ? Math.max(50, Number(getBatchLimit()) || 600) : 600;
      let list = Array.isArray(paths) && paths.length ? paths : state.items.map((x) => x.path);
      if (!list.length && state.megaMode && sb) {
        const r = await sb.invoke('library:unindexed-spectral', lim).catch(() => null);
        if (r && r.ok && Array.isArray(r.paths)) list = r.paths;
      }
      if (!list.length) return;
      void startIndex(list.slice(0, lim), '后台静默', { silent: true });
    }, delayMs);
  }

  if (sb && typeof sb.on === 'function') {
    sb.on('spectral:progress', (ev) => {
      lastProgress = ev;
      indexing = !ev.finished;
      const pEl = dom.similarBody && dom.similarBody.querySelector('#specProgText');
      const barEl = dom.similarBody && dom.similarBody.querySelector('#specProgFill');
      if (pEl) {
        const pct = ev.total > 0 ? Math.min(100, Math.round((ev.done / ev.total) * 100)) : 100;
        pEl.textContent = ev.finished
          ? `已就绪 · 已学习 ${ev.indexed.toLocaleString()} 条听感特征`
          : `正在后台快速听完同类素材（${pct}%）… 边听边出结果`;
      }
      if (barEl && ev.total > 0) barEl.style.width = `${Math.min(100, Math.round((ev.done / ev.total) * 100))}%`;
      if (targetPath && dom.similarPanel && !dom.similarPanel.classList.contains('hidden')) {
        if (ev.finished || (ev.okCount > 0 && ev.okCount % 25 === 0)) void render(targetPath, { noAutoKick: true });
      }
    });
  }

  async function render(pathStr, opts = {}) {
    const sameTarget = targetPath === pathStr;
    targetPath = pathStr;
    const seq = ++renderSeq;
    const target = state.byPath.get(pathStr);
    if (!target || !dom.similarBody) return;
    if (dom.similarTitle) dom.similarTitle.textContent = '找听感相似';

    const body = dom.similarBody;
    const savedScroll = sameTarget ? body.scrollTop : 0;
    if (!sameTarget || !body.querySelector('.sim-list')) {
      body.innerHTML = `<div class="spec-loading">正在倾听音色与冲击特征，马上为你匹配相似声音…</div>`;
    }

    const activeB = (blendOpen && targetBPath && targetBPath !== target.path) ? state.byPath.get(targetBPath) : null;
    if (blendOpen && targetBPath && !activeB) targetBPath = null;

    let res = null;
    if (activeB) {
      res = await sb.invoke('spectral:search-blend', { pathA: target.path, pathB: activeB.path, mode, blendMode, alpha: blendAlpha, limit: 50 }).catch(() => null);
      if (seq !== renderSeq) return;
      if (res && !res.ok && res.needBrowserDecode) {
        const decItem = state.byPath.get(res.decodePath) || target;
        body.innerHTML = `<div class="spec-loading">正在解析这条音频的听感特征…</div>`;
        const ok = await ensureBrowserSpectral(decItem);
        if (ok) res = await sb.invoke('spectral:search-blend', { pathA: target.path, pathB: activeB.path, mode, blendMode, alpha: blendAlpha, limit: 50 }).catch(() => null);
      }
    } else {
      res = await sb.invoke('spectral:search', { path: target.path, mode, limit: 50 }).catch(() => null);
      if (seq !== renderSeq) return;
      if (res && !res.ok && res.needBrowserDecode) {
        body.innerHTML = `<div class="spec-loading">正在解析这条音频的听感特征…</div>`;
        const ok = await ensureBrowserSpectral(target);
        if (ok) res = await sb.invoke('spectral:search', { path: target.path, mode, limit: 50 }).catch(() => null);
      }
    }
    if (seq !== renderSeq) return;

    const stats = res?.stats || await sb.invoke('spectral:stats').catch(() => ({ indexed: 0, total: state.items.length }));
    const indexed = stats?.indexed || 0;
    const totalItems = (state.megaMode ? (stats?.total || state.megaTotal || 0) : state.items.length) || stats?.total || 0;
    if (!opts.noAutoKick && !indexing && indexed < Math.min(totalItems, 260)) {
      let scope = (state.view.length ? state.view : state.items).slice(0, 260).map((x) => x.path);
      if (state.megaMode && scope.length < 40 && sb) {
        const uRes = await sb.invoke('library:unindexed-spectral', 260).catch(() => null);
        if (uRes && uRes.ok && Array.isArray(uRes.paths) && uRes.paths.length) scope = uRes.paths;
      }
      if (scope.length) void startIndex(scope, '当前列表', { silent: true });
    }

    body.textContent = '';
    const tInfo = activeB ? (res?.targetA || res?.target) : res?.target;
    const blendInfo = activeB ? res?.blended : null;
    const head = document.createElement('div');
    head.className = 'sim-head spec-head-card';
    const tagsList = (blendInfo?.tags || tInfo?.tags || []);
    const tagsHtml = tagsList.map((tg) => `<span class="spec-tag">${tr(tg)}</span>`).join('');
    const progPct = lastProgress?.total ? Math.round((lastProgress.done / lastProgress.total) * 100) : 15;
    const pctA = Math.round((1 - blendAlpha) * 100);
    const pctB = 100 - pctA;
    const blendCardHtml = blendOpen ? [
      `<div class="spec-blend-card">`,
      `  <div class="spec-blend-head">`,
      `    <span class="spec-blend-badge">B</span>`,
      activeB
        ? `<span class="spec-blend-name" title="${activeB.path.replace(/"/g, '&quot;')}">${activeB.name}</span><button type="button" class="icon-btn tiny" id="btnSpecSwapB" title="互换 A / B">⇄</button><button type="button" class="icon-btn tiny" id="btnSpecClearB" title="清除 B 槽位">✕</button>`
        : `<span class="spec-blend-empty">点下方列表「⊕」或点右侧按钮载入第 2 个声音</span>`,
      `    <button type="button" class="btn small ghost" id="btnSpecPickCurB" title="把主列表当前正在试听/选中的音频载入 B 槽位">用当前音频</button>`,
      `  </div>`,
      `  <div class="spec-blend-modes">`,
      `    <button type="button" class="seg-btn${blendMode === 'mix' ? ' active' : ''}" data-bmode="mix">均衡混合 (A ⇄ B)</button>`,
      `    <button type="button" class="seg-btn${blendMode === 'graft' ? ' active' : ''}" data-bmode="graft">A 音色 + B 包络</button>`,
      `  </div>`,
      blendMode === 'mix'
        ? `<div class="spec-blend-slider-row"><span>A ${pctA}%</span><input type="range" id="specBlendRange" min="10" max="90" step="5" value="${pctB}" /><span>B ${pctB}%</span></div>`
        : `<div class="spec-blend-hint">取 A 的频谱音色质地 + B 的冲击起伏包络，寻找跨界融合素材</div>`,
      `</div>`
    ].join('') : '';

    head.innerHTML = [
      `<div class="spec-target-top">`,
      `  <div class="spec-target-info"><div class="sim-target" title="${target.path.replace(/"/g, '&quot;')}">${blendOpen ? '<span class="spec-blend-badge a">A</span> ' : ''}${target.name}</div>`,
      `  <div class="setting-desc">${tr('时长')} ${fmtTC(tInfo?.duration || target.meta?.duration || 0)}${target.ucsCatId ? ` · UCS ${target.ucsCatId}` : ''}</div></div>`,
      `  <div class="spec-target-bars">${miniSpecBarsHtml(blendInfo?.bands || tInfo?.bands, 24)}</div>`,
      `</div>`,
      blendCardHtml,
      tagsHtml ? `<div class="spec-tags-row">${tagsHtml}</div>` : '',
      `<div class="spec-mode-bar">`,
      `  <button type="button" class="seg-btn${mode === 'spectral' ? ' active' : ''}" data-smode="spectral">音色优先</button>`,
      `  <button type="button" class="seg-btn${mode === 'hybrid' ? ' active' : ''}" data-smode="hybrid">音色 + 节奏</button>`,
      `  <button type="button" class="seg-btn${mode === 'envelope' ? ' active' : ''}" data-smode="envelope">起伏包络</button>`,
      `</div>`,
      `<div class="spec-auto-bar">`,
      `  <span id="specProgText">${indexing ? `正在后台快速听完同类素材（${progPct}%）… 边听边出结果` : `已就绪 · 已学习 ${indexed.toLocaleString()} 条听感特征`}</span>`,
      indexing ? `<button type="button" class="btn small ghost" id="btnSpecIdxCancel">暂停</button>` : '',
      `</div>`,
      indexing ? `<div class="spec-prog-track"><div class="spec-prog-fill" id="specProgFill" style="width:${progPct}%"></div></div>` : '',
      `<div class="spec-ai-handoff">`,
      `  <button type="button" class="btn small ghost${blendOpen ? ' on' : ''}" id="btnSpecToggleBlend">${blendOpen ? '收起双音频混合' : '＋ 混合第 2 个声音'}</button>`,
      `  <button type="button" class="btn small accent-soft" id="btnSpecToAi">✦ AI 找同款 / 变体（免打字直出）</button>`,
      `</div>`
    ].join('');
    body.appendChild(head);

    for (const b of head.querySelectorAll('[data-smode]')) {
      b.addEventListener('click', () => { mode = b.dataset.smode; void render(target.path, { noAutoKick: true }); });
    }
    for (const b of head.querySelectorAll('[data-bmode]')) {
      b.addEventListener('click', () => { blendMode = b.dataset.bmode; void render(target.path, { noAutoKick: true }); });
    }
    head.querySelector('#btnSpecToggleBlend')?.addEventListener('click', () => {
      blendOpen = !blendOpen;
      if (!blendOpen) targetBPath = null;
      void render(target.path, { noAutoKick: true });
    });
    head.querySelector('#btnSpecPickCurB')?.addEventListener('click', () => {
      const cur = state.currentPath || (state.selection.size ? [...state.selection][0] : null);
      if (!cur || cur === target.path) { if (toast) toast('请先在主列表点击另一条不同音频'); return; }
      targetBPath = cur;
      blendOpen = true;
      void render(target.path, { noAutoKick: true });
    });
    head.querySelector('#btnSpecSwapB')?.addEventListener('click', () => {
      if (!activeB) return;
      const prevA = target.path;
      targetBPath = prevA;
      void render(activeB.path, { noAutoKick: true });
    });
    head.querySelector('#btnSpecClearB')?.addEventListener('click', () => {
      targetBPath = null;
      void render(target.path, { noAutoKick: true });
    });
    const rangeEl = head.querySelector('#specBlendRange');
    if (rangeEl) {
      rangeEl.addEventListener('change', () => {
        blendAlpha = Math.max(0.1, Math.min(0.9, Number(rangeEl.value) / 100));
        void render(target.path, { noAutoKick: true });
      });
    }
    head.querySelector('#btnSpecIdxCancel')?.addEventListener('click', () => { indexing = false; sb.invoke('spectral:index-cancel'); void render(target.path, { noAutoKick: true }); });
    head.querySelector('#btnSpecToAi')?.addEventListener('click', () => { if (openAiWithSpectral) openAiWithSpectral(target); });

    let rawResults = res?.results || [];
    if (state.megaMode && typeof hydratePaths === 'function' && rawResults.length) {
      const missingPaths = rawResults.map((m) => m.path).filter((p) => p && !state.byPath.has(p));
      if (missingPaths.length) await hydratePaths(missingPaths).catch(() => {});
    }
    const matches = rawResults.map((m) => ({ ...m, it: state.byPath.get(m.path) })).filter((m) => m.it && !m.it.missing);
    if (!matches.length) {
      const p = document.createElement('p');
      p.className = 'setting-desc';
      p.style.marginTop = '12px';
      p.textContent = indexing ? '正在后台悄悄听一遍同类音频，马上自动刷新相似结果…' : '当前目录里暂时没有更多可对比的音频。';
      body.appendChild(p);
      return;
    }

    const wrap = document.createElement('div');
    wrap.className = 'sim-list';
    matches.forEach((m, i) => {
      const pct = Math.max(1, Math.min(99, Math.round(m.score * 100)));
      const row = document.createElement('div');
      row.className = 'sim-row spec-row' + (pct >= 90 ? ' close' : '');
      row.dataset.path = m.it.path;
      row.draggable = true;
      const locTags = (m.tags || []).map((tg) => tr(tg));
      row.title = `${m.it.path}\n${tr('音色')} ${Math.round(m.timbre * 100)}% · ${tr('包络')} ${Math.round(m.env * 100)}% · ${tr('声学')} ${locTags.join('/')}\n${tr('点一下试听；直接按住拖入 DAW（自动带修剪/淡入淡出/变调/FX）')}`;
      const editInfo = (typeof window.__sbGetItemEditInfo === 'function') ? window.__sbGetItemEditInfo(m.it) : null;
      const editBadgeHtml = editInfo && editInfo.modified
        ? `<span class="badge-trim badge-side-edited" title="${String(editInfo.title || '').replace(/"/g, '&quot;')}">${editInfo.label}</span>`
        : '';
      row.innerHTML = [
        `<span class="sim-rank">${i + 1}</span>`,
        `<div class="spec-row-main"><div class="sim-name">${m.it.name}${editBadgeHtml}</div><div class="spec-row-sub">${locTags.slice(0, 2).join(' · ')} · ${fmtDur(m.it.meta?.duration || 0)}</div></div>`,
        `<div class="spec-row-bars">${miniSpecBarsHtml(m.bands, 15)}</div>`,
        `<span class="sim-bar"><i style="width:${pct}%"></i></span>`,
        `<span class="sim-score">${pct}%</span>`,
        `<span class="spec-row-acts"><button type="button" class="icon-btn tiny sim-blend-b" title="设为双音频混合 B 槽位">⊕</button><button type="button" class="icon-btn tiny sim-add" title="加入 Sound Basket 收集篮">＋</button></span>`
      ].join('');
      row.querySelector('.sim-blend-b').addEventListener('click', (e) => {
        e.stopPropagation();
        targetBPath = m.it.path;
        blendOpen = true;
        void render(target.path, { noAutoKick: true });
      });
      row.querySelector('.sim-add').addEventListener('click', (e) => {
        e.stopPropagation();
        if (addToBasket) addToBasket([m.it]);
      });
      row.addEventListener('click', () => {
        for (const el of wrap.querySelectorAll('.sim-row.active')) el.classList.remove('active');
        row.classList.add('active');
        state.selection.clear(); state.selection.add(m.it.path); state.focusPath = m.it.path;
        selectItem(m.it, { play: true });
      });
      row.addEventListener('dragstart', (e) => {
        if (typeof startDragOut === 'function') {
          selectItem(m.it, { play: false });
          startDragOut(m.it, e);
        }
      });
      if (state.currentPath === m.it.path) row.classList.add('active');
      wrap.appendChild(row);
    });
    body.appendChild(wrap);
    if (savedScroll > 0) {
      requestAnimationFrame(() => { body.scrollTop = savedScroll; });
    }
  }

  return {
    render, startIndex, scheduleIdleIndex, cancelIndex, isIndexing: () => indexing, ensureBrowserSpectral,
    clearTarget: () => { targetPath = null; },
    setBlendB: (p) => { targetBPath = p || null; blendOpen = !!p; if (targetPath) void render(targetPath, { noAutoKick: true }); }
  };
}
