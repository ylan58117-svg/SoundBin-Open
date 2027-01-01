'use strict';

/* ==========================================================================
   ab-compare.js — 2.5.0 多轨实时叠加对比工作台 (支持 2~6 轨 A-F)
   ========================================================================== */

import { tr } from './i18n.js';
import { hasFade, fadeGainAt, clampPitchSt, varispeedRate } from './fx.js';
import {
  MAX_TRACKS, SLOT_IDS, SLOT_COLORS, db2g, peakDbFromPeaks, drawWaveLane, drawMultiSpectrum
} from './ab-render.js';

export function initAbCompare({ player, state, wavePanel, audioUrl, ensurePeaks, fmtTC, toast, onModeChange, onTransportTick }) {
  const ctx = player.ctx;
  const masterGain = ctx.createGain();
  masterGain.connect(player.gain || ctx.destination);

  const decks = {};
  function getDeck(id) {
    if (decks[id]) return decks[id];
    const el = new Audio();
    el.crossOrigin = 'anonymous';
    el.preload = 'auto';
    const src = ctx.createMediaElementSource(el);
    const fadeGain = ctx.createGain();
    fadeGain.gain.value = 1;
    const gain = ctx.createGain();
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0.78;
    analyser.minDecibels = -95;
    analyser.maxDecibels = 0;
    src.connect(fadeGain);
    fadeGain.connect(gain);
    gain.connect(analyser);
    analyser.connect(masterGain);
    decks[id] = {
      id, el, src, fadeGain, gain, analyser,
      fftBuf: new Uint8Array(analyser.frequencyBinCount),
      item: null, url: '', dur: 0,
      solo: false, mute: false, gainDb: 0, offsetSec: 0
    };
    return decks[id];
  }
  getDeck('A');
  getDeck('B');

  const ab = {
    active: false,
    playing: false,
    viewMode: 'split',
    liveSpec: false,
    activeIds: ['A', 'B'],
    selectedSlot: 'B',
    time: 0,
    clockPerf: 0,
    clockBase: 0,
    rafId: 0
  };

  const activeDecks = () => ab.activeIds.map((id) => getDeck(id));

  function syncMasterGain() {
    const g = player.gain ? 1 : (state.muted ? 0 : db2g(state.gainDb || 0));
    const now = ctx.currentTime;
    masterGain.gain.cancelScheduledValues(now);
    masterGain.gain.setTargetAtTime(g, now, 0.015);
  }

  function emitTransport() {
    if (typeof onTransportTick === 'function' && ab.active) {
      onTransportTick({ playing: ab.playing, time: ab.time, total: totalDuration() });
    }
  }

  function anySolo() {
    return activeDecks().some((d) => d.item && d.solo);
  }

  function isDeckAudible(id) {
    const d = decks[id];
    if (!d || !d.item || !ab.activeIds.includes(id)) return false;
    if (anySolo()) return d.solo && !d.mute;
    return !d.mute;
  }

  function applyMix() {
    syncMasterGain();
    const now = ctx.currentTime;
    for (const id of SLOT_IDS) {
      const d = decks[id];
      if (!d) continue;
      const target = isDeckAudible(id) ? db2g(d.gainDb) : 0;
      d.gain.gain.cancelScheduledValues(now);
      d.gain.gain.setTargetAtTime(target, now, 0.014);
    }
  }

  function deckDur(d) {
    if (!d || !d.item) return 0;
    const ed = Number.isFinite(d.el.duration) && d.el.duration > 0 ? d.el.duration : 0;
    const md = (d.item.meta && Number(d.item.meta.duration)) || 0;
    return Math.max(ed, md, d.dur || 0);
  }

  function totalDuration() {
    let maxEnd = 0.1;
    for (const d of activeDecks()) {
      const dur = deckDur(d);
      if (dur > 0) maxEnd = Math.max(maxEnd, dur + Math.max(0, d.offsetSec));
    }
    return maxEnd;
  }

  function loadTrack(id, item) {
    const d = getDeck(id);
    if (!ab.activeIds.includes(id) && ab.activeIds.length < MAX_TRACKS) ab.activeIds.push(id);
    d.item = item || null;
    d.dur = (item && item.meta && Number(item.meta.duration)) || 0;
    if (!item) {
      d.el.pause();
      d.el.removeAttribute('src');
      d.url = '';
      syncUi();
      return;
    }
    const p = item.playPath || item.path;
    const url = audioUrl(p);
    if (d.url !== url) {
      d.url = url;
      d.el.src = url;
      d.el.load();
    }
    if (!item.peaks && typeof ensurePeaks === 'function') {
      Promise.resolve(ensurePeaks(item)).then(() => drawCanvas()).catch(() => {});
    }
    syncUi();
    drawCanvas();
  }

  function deckRate(d) {
    return d && d.item ? varispeedRate(clampPitchSt(d.item.pitchSt || 0)) : 1;
  }

  function applyDeckFade(d, srcTime, instant = false) {
    if (!d || !d.fadeGain || !d.item) return;
    const dur = deckDur(d);
    const g = hasFade(d.item.fade) && dur > 0.001 ? fadeGainAt(srcTime, 0, dur, d.item.fade) : 1;
    const now = ctx.currentTime;
    d.fadeGain.gain.cancelScheduledValues(now);
    if (instant) d.fadeGain.gain.setValueAtTime(g, now);
    else d.fadeGain.gain.setTargetAtTime(g, now, 0.006);
  }

  function syncDeckAtTime(d, t, wantPlay) {
    if (!d.item || !d.url) return;
    const rate = deckRate(d);
    try {
      d.el.preservesPitch = false;
      d.el.webkitPreservesPitch = false;
      if (Math.abs((d.el.playbackRate || 1) - rate) > 0.0005) d.el.playbackRate = rate;
    } catch {}
    const localT = (t - d.offsetSec) * rate;
    const dur = deckDur(d);
    if (localT < 0 || (dur > 0 && localT >= dur)) {
      if (!d.el.paused) d.el.pause();
      try { d.el.currentTime = localT < 0 ? 0 : Math.max(0, dur - 0.005); } catch {}
      applyDeckFade(d, localT < 0 ? 0 : dur, true);
      return;
    }
    try {
      if (Math.abs((d.el.currentTime || 0) - localT) > 0.04) d.el.currentTime = localT;
    } catch {}
    applyDeckFade(d, localT, !wantPlay);
    if (wantPlay && d.el.paused) d.el.play().catch(() => {});
    else if (!wantPlay && !d.el.paused) d.el.pause();
  }

  async function play() {
    const loaded = activeDecks().filter((d) => d.item);
    if (!loaded.length) return;
    if (ctx.state === 'suspended') await ctx.resume().catch(() => {});
    if (!player.paused) { player.pause(); state.playing = false; }
    const tot = totalDuration();
    if (ab.time >= tot - 0.02) ab.time = 0;
    applyMix();
    ab.playing = true;
    ab.clockBase = ab.time;
    ab.clockPerf = performance.now();
    for (const d of loaded) syncDeckAtTime(d, ab.time, true);
    startLoop();
    syncUi();
  }

  function pause() {
    ab.playing = false;
    for (const d of activeDecks()) d.el.pause();
    syncUi();
    drawCanvas();
  }

  function stop() {
    ab.playing = false;
    ab.time = 0;
    ab.clockBase = 0;
    for (const d of activeDecks()) {
      d.el.pause();
      try { d.el.currentTime = Math.max(0, -d.offsetSec); } catch {}
    }
    syncUi();
    drawCanvas();
  }

  function togglePlay() { if (ab.playing) pause(); else void play(); }

  function seek(t) {
    const tot = totalDuration();
    ab.time = Math.max(0, Math.min(tot, Number(t) || 0));
    ab.clockBase = ab.time;
    ab.clockPerf = performance.now();
    for (const d of activeDecks()) syncDeckAtTime(d, ab.time, ab.playing);
    syncUi();
    drawCanvas();
  }

  function switchAB() {
    const loaded = activeDecks().filter((d) => d.item);
    const pool = loaded.length ? loaded : activeDecks();
    if (!pool.length) return;
    const soloed = pool.filter((d) => d.solo);
    let nextIdx = 0;
    if (soloed.length === 1) {
      const curIdx = pool.indexOf(soloed[0]);
      nextIdx = (curIdx + 1) % pool.length;
    }
    for (const d of activeDecks()) d.solo = false;
    pool[nextIdx].solo = true;
    applyMix();
    syncUi();
    drawCanvas();
  }

  function autoMatchLoudness() {
    const ready = activeDecks()
      .map((d) => ({ d, pk: peakDbFromPeaks(d.item?.peaks) }))
      .filter((x) => x.pk != null);
    if (ready.length < 2) {
      if (toast) toast(tr('请先等待音频波形加载完成后再自动拉平响度'));
      return false;
    }
    const minPk = Math.min(...ready.map((x) => x.pk));
    const parts = [];
    for (const { d, pk } of ready) {
      const diff = pk - minPk;
      d.gainDb = diff < 0.2 ? 0 : Math.max(-18, Math.round(-diff * 10) / 10);
      parts.push(`${d.id} ${d.gainDb.toFixed(1)}dB`);
    }
    applyMix();
    syncUi();
    if (toast) toast(`${tr('已按峰值电平拉平响度')} (${parts.join(' / ')})`);
    return true;
  }

  // ---------------- DOM ----------------
  let dock = document.getElementById('abDock');
  if (!dock) {
    dock = document.createElement('div');
    dock.id = 'abDock';
    dock.className = 'ab-dock hidden';
    dock.innerHTML = [
      '<div class="ab-head">',
      '  <span class="ab-title-badge" id="abBadge">多轨对比</span>',
      '  <div class="ab-ctrl-group">',
      '    <button type="button" class="chip accent-chip" id="abSwitchBtn" title="轮流独听各轨快速对比 (Tab)">轮切独听</button>',
      '    <button type="button" class="chip" id="abLayerBtn" title="同时播放全部音轨叠加听感 (取消 Solo)">全部叠听</button>',
      '    <button type="button" class="chip" id="abViewBtn" title="切换分轨 / 多色叠画波形">视图: 分轨</button>',
      '    <button type="button" class="chip" id="abSpecBtn" title="多色实时频谱叠加">多轨频谱</button>',
      '    <button type="button" class="chip" id="abMatchBtn" title="按峰值自动拉平全部音轨响度，消除声压偏差">响度拉平</button>',
      '    <button type="button" class="chip" id="abAddBtn" title="新增一个对比音轨槽位（最多 6 轨）">＋ 轨</button>',
      '  </div>',
      '  <label class="ab-offset-box" title="微调当前选中音轨的起始时间偏移，对齐瞬态冲击点">',
      '    <span id="abOffsetLabel">B 偏移</span><input type="range" id="abOffsetSlider" min="-2" max="2" step="0.01" value="0" /><em class="mono" id="abOffsetVal">0.00s</em>',
      '  </label>',
      '  <span class="wave-timecode" id="abTimecode">00:00.000</span>',
      '  <button type="button" class="chip ab-exit-btn" id="abExitBtn" title="退出多轨对比，恢复单轨波形 (Esc)">退出对比 ✕</button>',
      '</div>',
      '<div class="ab-body">',
      '  <div class="ab-strips" id="abStrips"></div>',
      '  <div class="ab-canvas-wrap" id="abCanvasWrap"><canvas id="abCanvas"></canvas></div>',
      '</div>'
    ].join('\n');
    wavePanel.appendChild(dock);
  }

  const $id = (s) => dock.querySelector('#' + s);
  const elBadge = $id('abBadge');
  const elStrips = $id('abStrips');
  const elCanvas = $id('abCanvas');
  const elWrap = $id('abCanvasWrap');
  const elSwitch = $id('abSwitchBtn');
  const elLayer = $id('abLayerBtn');
  const elView = $id('abViewBtn');
  const elSpec = $id('abSpecBtn');
  const elMatch = $id('abMatchBtn');
  const elAdd = $id('abAddBtn');
  const elExit = $id('abExitBtn');
  const elOffset = $id('abOffsetSlider');
  const elOffsetLabel = $id('abOffsetLabel');
  const elOffsetVal = $id('abOffsetVal');
  const elTime = $id('abTimecode');

  const uiDeck = {};

  function ensureStripRow(id) {
    if (uiDeck[id]) return uiDeck[id];
    const col = (SLOT_COLORS[id] || SLOT_COLORS.A).hex;
    const row = document.createElement('div');
    row.className = `ab-strip ab-${id.toLowerCase()}`;
    row.dataset.slot = id;
    row.style.setProperty('--slot-col', col);
    row.innerHTML = [
      `<span class="ab-tag" style="background:${col}">${id}</span>`,
      `<span class="ab-name" id="abName${id}"></span>`,
      `<button type="button" class="ab-sm ab-solo" id="abSolo${id}" title="独听 ${id} 轨">S</button>`,
      `<button type="button" class="ab-sm ab-mute" id="abMute${id}" title="静音 ${id} 轨">M</button>`,
      `<input type="range" class="ab-gain" id="abGain${id}" min="-24" max="12" step="0.5" value="0" style="accent-color:${col}" />`,
      `<span class="ab-db mono" id="abDb${id}">0.0dB</span>`,
      `<button type="button" class="ab-rm" id="abRm${id}" title="移除或清空 ${id} 轨">×</button>`
    ].join('');
    const d = getDeck(id);
    const u = {
      strip: row,
      name: row.querySelector(`#abName${id}`),
      solo: row.querySelector(`#abSolo${id}`),
      mute: row.querySelector(`#abMute${id}`),
      gain: row.querySelector(`#abGain${id}`),
      db: row.querySelector(`#abDb${id}`),
      rm: row.querySelector(`#abRm${id}`)
    };
    row.addEventListener('click', (e) => {
      if (e.target.closest('button, input')) return;
      ab.selectedSlot = id;
      syncUi();
    });
    u.solo.addEventListener('click', () => { d.solo = !d.solo; applyMix(); syncUi(); drawCanvas(); });
    u.mute.addEventListener('click', () => { d.mute = !d.mute; applyMix(); syncUi(); drawCanvas(); });
    u.gain.addEventListener('input', () => { d.gainDb = Number(u.gain.value) || 0; applyMix(); syncUi(); drawCanvas(); });
    u.gain.addEventListener('dblclick', () => { d.gainDb = 0; applyMix(); syncUi(); drawCanvas(); });
    u.rm.addEventListener('click', () => removeSlot(id));
    uiDeck[id] = u;
    return u;
  }

  function renderStrips() {
    elStrips.innerHTML = '';
    for (const id of ab.activeIds) elStrips.appendChild(ensureStripRow(id).strip);
    dock.classList.toggle('ab-many', ab.activeIds.length >= 4);
    wavePanel.classList.toggle('ab-many', ab.active && ab.activeIds.length >= 4);
  }

  function syncUi() {
    if (!ab.activeIds.includes(ab.selectedSlot)) ab.selectedSlot = ab.activeIds[ab.activeIds.length - 1] || 'A';
    if (elStrips.children.length !== ab.activeIds.length) renderStrips();
    const loadedCount = activeDecks().filter((d) => d.item).length;
    elBadge.textContent = `${tr('多轨对比')} (${loadedCount}/${ab.activeIds.length})`;
    elView.textContent = tr(ab.viewMode === 'split' ? '视图: 分轨' : '视图: 叠画');
    elView.classList.toggle('on', ab.viewMode === 'overlay');
    elSpec.classList.toggle('on', ab.liveSpec);
    elLayer.classList.toggle('on', !anySolo());
    const soloed = activeDecks().filter((d) => d.solo);
    elSwitch.textContent = soloed.length === 1 ? `${tr('轮切独听')} (${soloed[0].id})` : tr('轮切独听');
    elAdd.disabled = ab.activeIds.length >= MAX_TRACKS;
    const selDeck = getDeck(ab.selectedSlot);
    elOffsetLabel.textContent = `${ab.selectedSlot} ${tr('偏移')}`;
    elOffset.value = String(selDeck.offsetSec);
    elOffsetVal.textContent = `${selDeck.offsetSec >= 0 ? '+' : ''}${selDeck.offsetSec.toFixed(2)}s`;
    elTime.textContent = fmtTC ? fmtTC(ab.time) : `${ab.time.toFixed(3)}s`;
    emitTransport();
    for (const id of ab.activeIds) {
      const d = getDeck(id), u = ensureStripRow(id);
      if (d.item) {
        // 3.7.0 Phase 2 (2.3): 多轨对比 (A-F) 防 UCS 撞名——首尾保留、中间省略并高亮后缀差异
        const fullName = String(d.item.name || '');
        const stem = fullName.replace(/\.[^.]+$/, '');
        if (stem.length > 16) {
          const tailLen = Math.min(10, Math.max(6, Math.floor(stem.length * 0.34)));
          const headPart = stem.slice(0, stem.length - tailLen);
          const tailPart = stem.slice(stem.length - tailLen);
          u.name.setAttribute('data-i18n-skip', '1');
          u.name.textContent = '';
          const spHead = document.createElement('span');
          spHead.className = 'ab-name-head';
          spHead.textContent = headPart;
          const spTail = document.createElement('span');
          spTail.className = 'ab-name-tail';
          spTail.textContent = tailPart;
          u.name.append(spHead, spTail);
        } else {
          u.name.setAttribute('data-i18n-skip', '1');
          u.name.textContent = fullName;
        }
      } else {
        u.name.removeAttribute('data-i18n-skip');
        u.name.textContent = tr('点击列表素材载入此轨');
      }
      u.name.title = d.item ? d.item.path : '';
      u.solo.classList.toggle('on', d.solo);
      u.mute.classList.toggle('on', d.mute);
      u.strip.classList.toggle('dimmed', !isDeckAudible(id));
      u.strip.classList.toggle('selected', ab.selectedSlot === id);
      u.gain.value = String(d.gainDb);
      u.db.textContent = `${d.gainDb > 0 ? '+' : ''}${d.gainDb.toFixed(1)}dB`;
    }
  }

  function drawCanvas() {
    if (!ab.active) return;
    const rect = elWrap.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width));
    const h = Math.max(80, Math.floor(rect.height));
    const dpr = window.devicePixelRatio || 1;
    if (elCanvas.width !== Math.round(w * dpr) || elCanvas.height !== Math.round(h * dpr)) {
      elCanvas.width = Math.round(w * dpr);
      elCanvas.height = Math.round(h * dpr);
    }
    const g = elCanvas.getContext('2d');
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, w, h);

    const list = activeDecks();
    const tot = totalDuration();
    if (ab.viewMode === 'overlay') {
      for (const d of list) drawWaveLane(g, d, 0, 4, w, h - 8, tot, isDeckAudible(d.id), deckDur);
    } else {
      const n = Math.max(1, list.length);
      const laneH = h / n;
      list.forEach((d, idx) => {
        const y0 = Math.round(idx * laneH);
        const lh = Math.round((idx + 1) * laneH) - y0;
        drawWaveLane(g, d, 0, y0 + 1, w, Math.max(16, lh - 2), tot, isDeckAudible(d.id), deckDur);
        if (idx > 0) {
          g.strokeStyle = 'rgba(148,179,218,0.16)';
          g.beginPath(); g.moveTo(0, y0 + 0.5); g.lineTo(w, y0 + 0.5); g.stroke();
        }
      });
    }
    if (ab.liveSpec) drawMultiSpectrum(g, w, h, ctx, list, ab.playing, isDeckAudible);
    const px = Math.max(0, Math.min(w - 1, (ab.time / tot) * w));
    g.strokeStyle = '#ff6b5b'; g.lineWidth = 1.5;
    g.beginPath(); g.moveTo(px + 0.5, 0); g.lineTo(px + 0.5, h); g.stroke();
  }

  function startLoop() {
    if (ab.rafId) return;
    const tick = () => {
      ab.rafId = 0;
      if (!ab.active) return;
      if (ab.playing) {
        const tot = totalDuration();
        const now = performance.now();
        ab.time = ab.clockBase + (now - ab.clockPerf) / 1000;
        if (ab.time >= tot) {
          if (state.loop) {
            ab.time = 0; ab.clockBase = 0; ab.clockPerf = now;
            for (const d of activeDecks()) syncDeckAtTime(d, 0, true);
          } else {
            ab.time = tot;
            pause();
            return;
          }
        } else {
          for (const d of activeDecks()) {
            if (d.item && d.offsetSec > 0 && d.el.paused && ab.time >= d.offsetSec && ab.time < d.offsetSec + deckDur(d)) {
              syncDeckAtTime(d, ab.time, true);
            }
          }
        }
        elTime.textContent = fmtTC ? fmtTC(ab.time) : `${ab.time.toFixed(3)}s`;
        emitTransport();
        drawCanvas();
        ab.rafId = requestAnimationFrame(tick);
      } else {
        drawCanvas();
      }
    };
    ab.rafId = requestAnimationFrame(tick);
  }

  function addSlot(item = null) {
    const nextId = SLOT_IDS.find((id) => !ab.activeIds.includes(id));
    if (!nextId) {
      if (toast) toast(tr('最多同时对比 6 条音轨'));
      return null;
    }
    ab.activeIds.push(nextId);
    ab.selectedSlot = nextId;
    renderStrips();
    if (item) loadTrack(nextId, item);
    else { syncUi(); drawCanvas(); }
    return nextId;
  }

  function removeSlot(id) {
    const d = decks[id];
    if (ab.activeIds.length <= 2) {
      if (d) { d.solo = false; d.mute = false; d.gainDb = 0; d.offsetSec = 0; loadTrack(id, null); }
      applyMix(); drawCanvas();
      return;
    }
    if (d) { d.el.pause(); d.item = null; d.url = ''; d.solo = false; d.mute = false; d.gainDb = 0; d.offsetSec = 0; }
    ab.activeIds = ab.activeIds.filter((x) => x !== id);
    if (ab.selectedSlot === id) ab.selectedSlot = ab.activeIds[ab.activeIds.length - 1] || 'A';
    renderStrips(); applyMix(); syncUi(); drawCanvas();
  }

  elSwitch.addEventListener('click', switchAB);
  elLayer.addEventListener('click', () => {
    for (const d of activeDecks()) { d.solo = false; d.mute = false; }
    applyMix(); syncUi(); drawCanvas();
  });
  elView.addEventListener('click', () => { ab.viewMode = ab.viewMode === 'split' ? 'overlay' : 'split'; syncUi(); drawCanvas(); });
  elSpec.addEventListener('click', () => { ab.liveSpec = !ab.liveSpec; syncUi(); drawCanvas(); });
  elMatch.addEventListener('click', () => autoMatchLoudness());
  elAdd.addEventListener('click', () => addSlot(null));
  elExit.addEventListener('click', () => close());
  elOffset.addEventListener('input', () => {
    const d = getDeck(ab.selectedSlot);
    d.offsetSec = Number(elOffset.value) || 0;
    syncUi();
    if (ab.playing) syncDeckAtTime(d, ab.time, true);
    drawCanvas();
  });
  elOffset.addEventListener('dblclick', () => { getDeck(ab.selectedSlot).offsetSec = 0; syncUi(); drawCanvas(); });
  elWrap.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const seekFromEvent = (ev) => {
      const r = elWrap.getBoundingClientRect();
      seek(Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, r.width))) * totalDuration());
    };
    seekFromEvent(e);
    const onMove = (ev) => seekFromEvent(ev);
    const onUp = () => { window.removeEventListener('mousemove', onMove); window.removeEventListener('mouseup', onUp); };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  });
  window.addEventListener('resize', () => { if (ab.active) drawCanvas(); });

  function activateDock() {
    if (!ab.active) {
      ab.active = true; ab.time = 0;
      wavePanel.classList.add('ab-active');
      dock.classList.remove('hidden');
      if (typeof onModeChange === 'function') onModeChange(true);
    }
    renderStrips(); applyMix(); syncUi();
    requestAnimationFrame(() => drawCanvas());
  }

  function open(itemA = null, itemB = null, { autoPlay = false } = {}) {
    if (itemA) loadTrack('A', itemA);
    if (itemB) loadTrack('B', itemB);
    activateDock();
    if (autoPlay && activeDecks().some((d) => d.item)) void play();
  }

  function openMany(items = [], { autoPlay = false } = {}) {
    const list = (items || []).filter(Boolean).slice(0, MAX_TRACKS);
    const count = Math.max(2, list.length);
    ab.activeIds = SLOT_IDS.slice(0, count);
    for (const id of SLOT_IDS) {
      const d = decks[id];
      if (!d) continue;
      d.solo = false; d.mute = false; d.gainDb = 0; d.offsetSec = 0;
      if (!ab.activeIds.includes(id)) { d.el.pause(); d.item = null; d.url = ''; }
    }
    ab.activeIds.forEach((id, i) => loadTrack(id, list[i] || null));
    ab.selectedSlot = ab.activeIds[Math.min(1, ab.activeIds.length - 1)];
    activateDock();
    if (autoPlay && list.length) void play();
  }

  function close() {
    if (!ab.active) return;
    stop();
    ab.active = false;
    if (ab.rafId) { cancelAnimationFrame(ab.rafId); ab.rafId = 0; }
    wavePanel.classList.remove('ab-active', 'ab-many');
    dock.classList.add('hidden');
    if (typeof onModeChange === 'function') onModeChange(false);
  }

  function setTrack(slot, item, { autoOpen = true, autoPlay = false } = {}) {
    const id = SLOT_IDS.includes(slot) ? slot : ab.selectedSlot;
    loadTrack(id, item);
    ab.selectedSlot = id;
    if (autoOpen) { activateDock(); if (autoPlay) void play(); }
    else if (ab.active) { syncUi(); drawCanvas(); }
  }

  function addItem(item, { autoOpen = true, autoPlay = false } = {}) {
    if (!item) return null;
    const dup = activeDecks().find((d) => d.item && d.item.path === item.path);
    if (dup) { ab.selectedSlot = dup.id; if (autoOpen) activateDock(); return dup.id; }
    const empty = activeDecks().find((d) => !d.item);
    let slot = empty ? empty.id : null;
    if (!slot && ab.activeIds.length < MAX_TRACKS) slot = addSlot(item);
    else if (slot) loadTrack(slot, item);
    else { slot = ab.selectedSlot; loadTrack(slot, item); }
    ab.selectedSlot = slot;
    if (autoOpen) { activateDock(); if (autoPlay) void play(); }
    return slot;
  }

  const slotInfo = (id) => {
    const d = decks[id];
    return d && d.item ? { id, path: d.item.path, name: d.item.name, solo: d.solo, mute: d.mute, gainDb: d.gainDb, offsetSec: d.offsetSec } : null;
  };

  return {
    open, openMany, close, setTrack, addSlot, removeSlot, addItem,
    play, pause, stop, togglePlay, seek, switchAB, autoMatchLoudness, syncMasterGain,
    refreshI18n: () => { syncUi(); if (ab.active) drawCanvas(); },
    setViewMode: (m) => { ab.viewMode = m === 'overlay' ? 'overlay' : 'split'; syncUi(); drawCanvas(); },
    setLiveSpec: (on) => { ab.liveSpec = !!on; syncUi(); drawCanvas(); },
    setOffset: (id, sec) => { const d = getDeck(SLOT_IDS.includes(id) ? id : ab.selectedSlot); d.offsetSec = Math.max(-2, Math.min(2, Number(sec) || 0)); syncUi(); drawCanvas(); },
    setOffsetB: (sec) => { getDeck('B').offsetSec = Math.max(-2, Math.min(2, Number(sec) || 0)); syncUi(); drawCanvas(); },
    setSolo: (id, on) => { if (decks[id]) { decks[id].solo = !!on; applyMix(); syncUi(); drawCanvas(); } },
    setMute: (id, on) => { if (decks[id]) { decks[id].mute = !!on; applyMix(); syncUi(); drawCanvas(); } },
    setGain: (id, db) => { if (decks[id]) { decks[id].gainDb = Math.max(-24, Math.min(12, Number(db) || 0)); applyMix(); syncUi(); drawCanvas(); } },
    isActive: () => ab.active,
    isPlaying: () => ab.playing,
    getState: () => ({
      active: ab.active, playing: ab.playing, viewMode: ab.viewMode, liveSpec: ab.liveSpec,
      time: ab.time, offsetB: getDeck('B').offsetSec,
      activeIds: [...ab.activeIds], selectedSlot: ab.selectedSlot,
      tracks: ab.activeIds.map((id) => slotInfo(id)),
      A: slotInfo('A'), B: slotInfo('B')
    })
  };
}
