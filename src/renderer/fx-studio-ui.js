'use strict';

/* ==========================================================================
   fx-studio-ui.js — 3.5.0 Pro Studio FX Workbench (Zero Dependencies)
   - Giant FabFilter Pro-Q 3 Style Interactive 5-Band EQ + Live FFT Spectrum
     + Dedicated Right-Hand dB Scale (+18 .. -18 dB)
     + Click-Node-to-Reveal 3-Knob Floating Inspector (FREQ / GAIN / Q)
   - Pro-C 2 Style Compressor Transfer Knee + Live GR Meter
   - D-Verb Style Space Size Presets + H-Delay Quick Time Pills
   - Compact Rotary SVG Knobs with Click-to-Type Exact Numeric Value Underneath
   ========================================================================== */

import {
  MAX_EQ_BANDS,
  EQ_BAND_PALETTE,
  effectiveEqBands,
  normalizeEqBand,
  evalEqResponseDb,
  evalSingleBandResponseDb
} from './fx.js';
import { tr } from './i18n.js';

const EQ_MIN_HZ = 20;
const EQ_MAX_HZ = 20000;
const EQ_DB_SPAN = 18;
const EQ_PAD_T = 14;
const EQ_PAD_B = 20;
const EQ_PAD_R = 38; // 右侧专属 dB 刻度标尺宽度

// 3.6.0 Pro-Q 3 风格 7 种滤波形态（带图标与中文名）
const EQ_SHAPES = [
  {
    type: 'peaking',
    name: '钟形',
    short: '钟形',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M1 9 C4.5 9 6 3 9 3 C12 3 13.5 9 17 9" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  },
  {
    type: 'lowshelf',
    name: '低频搁架',
    short: '低搁架',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M1 3.5 L6.5 3.5 C9 3.5 9.5 8.5 12 8.5 L17 8.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  },
  {
    type: 'highpass',
    name: '低切',
    short: '低切',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M2 10.5 L6.2 4.2 C7.2 3 8.5 3 10.5 3 L17 3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  },
  {
    type: 'highshelf',
    name: '高频搁架',
    short: '高搁架',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M1 8.5 L6 8.5 C8.5 8.5 9 3.5 11.5 3.5 L17 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  },
  {
    type: 'lowpass',
    name: '高切',
    short: '高切',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M1 3 L7.5 3 C9.5 3 10.8 3 11.8 4.2 L16 10.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  },
  {
    type: 'notch',
    name: '陷波',
    short: '陷波',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M1 3.5 L6 3.5 C7.5 3.5 8.2 10 9 10 C9.8 10 10.5 3.5 12 3.5 L17 3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  },
  {
    type: 'bandpass',
    name: '带通',
    short: '带通',
    icon: '<svg viewBox="0 0 18 12" aria-hidden="true"><path d="M2 10.5 C4.8 10.5 6.5 3 9 3 C11.5 3 13.2 10.5 16 10.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>'
  }
];

function shapeMetaOf(type) {
  return EQ_SHAPES.find((s) => s.type === type) || EQ_SHAPES[0];
}
function bandUsesGain(type) {
  return type === 'peaking' || type === 'lowshelf' || type === 'highshelf';
}
function bandUsesQ(type) {
  return type !== 'lowshelf' && type !== 'highshelf';
}

function normXOfHz(hz) {
  const c = Math.max(EQ_MIN_HZ, Math.min(EQ_MAX_HZ, Number(hz) || EQ_MIN_HZ));
  return Math.log(c / EQ_MIN_HZ) / Math.log(EQ_MAX_HZ / EQ_MIN_HZ);
}

function hzOfNormX(t) {
  const u = Math.max(0, Math.min(1, t));
  return EQ_MIN_HZ * Math.pow(EQ_MAX_HZ / EQ_MIN_HZ, u);
}

function fmtHzShort(hz) {
  const v = Number(hz) || 0;
  return v >= 1000 ? `${(v / 1000).toFixed(v >= 10000 ? 1 : 2)}k` : `${Math.round(v)} Hz`;
}

function parseTypedNumber(raw, inputEl) {
  let s = String(raw || '').trim().toLowerCase();
  if (!s) return null;
  let mul = 1;
  if (s.endsWith('khz') || s.endsWith('k')) {
    mul = 1000;
    s = s.replace(/k(?:hz)?$/, '');
  } else if (s.endsWith('ms')) {
    const maxV = inputEl ? Number(inputEl.max) : NaN;
    if (Number.isFinite(maxV) && maxV <= 15) mul = 0.001;
    s = s.replace(/ms$/, '');
  } else {
    s = s.replace(/(?:hz|db|%|s|:1)$/g, '');
  }
  const n = Number(s.trim());
  if (!Number.isFinite(n)) return null;
  return n * mul;
}

/**
 * 把 #fxPanel 里非隐藏区的 .fx-row 升级成「SVG 发光旋钮 + 下方点击直输数字框」，
 * 原生 <input type="range"> 仍保留同步，100% 兼容现有事件/预设/XY 面板。
 */
function upgradeRangesToKnobs(panelEl) {
  const knobUpdaters = [];
  const rows = [...panelEl.querySelectorAll('.fx-row')];
  for (const row of rows) {
    if (row.closest('.fx-eq-hidden-inputs')) continue;
    if (row.dataset.knobUpgraded) continue;
    const range = row.querySelector('input[type="range"]');
    const lbl = row.querySelector('label');
    if (!range || !lbl) continue;
    const valSpan = lbl.querySelector('.mono') || lbl.querySelector('span');
    const titleText = lbl.firstChild && lbl.firstChild.nodeType === 3
      ? lbl.firstChild.textContent.trim()
      : lbl.textContent.replace(valSpan ? valSpan.textContent : '', '').trim();

    row.dataset.knobUpgraded = '1';
    row.classList.add('fx-knob-cell');

    const min = Number(range.min);
    const max = Number(range.max);
    const step = Number(range.step) || 1;
    const defVal = Number(range.defaultValue || range.value || 0);
    const bipolar = min < 0 && max > 0;

    range.classList.add('fx-range-sr');
    range.tabIndex = -1;

    const wrap = document.createElement('div');
    wrap.className = 'fx-knob-wrap';

    const titleEl = document.createElement('div');
    titleEl.className = 'fx-knob-title';
    titleEl.textContent = titleText;

    const dial = document.createElement('button');
    dial.type = 'button';
    dial.className = 'fx-knob-dial';
    dial.title = tr('上下拖动调值 · Shift 精调 · 双击归默认');
    dial.innerHTML =
      '<svg class="fx-knob-svg" viewBox="0 0 56 56" aria-hidden="true">' +
      '  <circle class="fx-knob-track" cx="28" cy="28" r="21" />' +
      '  <circle class="fx-knob-arc" cx="28" cy="28" r="21" />' +
      '  <circle class="fx-knob-cap" cx="28" cy="28" r="15.5" />' +
      '  <line class="fx-knob-ptr" x1="28" y1="28" x2="28" y2="15" />' +
      '</svg>';

    const arc = dial.querySelector('.fx-knob-arc');
    const ptr = dial.querySelector('.fx-knob-ptr');
    const R = 21;
    const CIRC = 2 * Math.PI * R;
    const SWEEP = 0.75 * CIRC;
    arc.style.strokeDasharray = `${SWEEP} ${CIRC}`;

    const valBtn = document.createElement('button');
    valBtn.type = 'button';
    valBtn.className = 'fx-knob-val mono';
    valBtn.title = tr('单击直接输入精确数值');
    if (valSpan && valSpan.id) {
      valBtn.id = valSpan.id;
      valSpan.removeAttribute('id');
    }
    valBtn.textContent = valSpan ? valSpan.textContent : range.value;

    lbl.classList.add('fx-range-sr');

    const updateVisual = () => {
      const v = Number(range.value);
      const t = max > min ? Math.max(0, Math.min(1, (v - min) / (max - min))) : 0;
      const deg = -135 + t * 270;
      ptr.setAttribute('transform', `rotate(${deg.toFixed(1)} 28 28)`);
      if (bipolar) {
        const zeroT = (0 - min) / (max - min);
        const startT = Math.min(t, zeroT);
        const spanT = Math.abs(t - zeroT);
        const len = Math.max(1.5, spanT * SWEEP);
        const rot = 135 + startT * 270;
        arc.style.strokeDasharray = `${len.toFixed(1)} ${CIRC.toFixed(1)}`;
        arc.style.transform = `rotate(${rot.toFixed(1)}deg)`;
      } else {
        const len = Math.max(1.5, t * SWEEP);
        arc.style.strokeDasharray = `${len.toFixed(1)} ${CIRC.toFixed(1)}`;
        arc.style.transform = 'rotate(135deg)';
      }
      dial.classList.toggle('active', Math.abs(v - defVal) > step * 0.5);
    };

    const commitRange = (nextVal, fireChange = false) => {
      const clamped = Math.max(min, Math.min(max, nextVal));
      const snapped = Math.round((clamped - min) / step) * step + min;
      const fixed = Number(snapped.toFixed(4));
      if (Number(range.value) !== fixed) {
        range.value = String(fixed);
        range.dispatchEvent(new Event('input', { bubbles: true }));
      }
      updateVisual();
      if (fireChange) range.dispatchEvent(new Event('change', { bubbles: true }));
    };

    dial.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      range.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      const startY = e.clientY;
      const startVal = Number(range.value);
      const span = max - min;
      let moved = false;
      const onMove = (ev) => {
        const dy = startY - ev.clientY;
        if (!moved && Math.abs(dy) > 2) moved = true;
        const scale = (ev.shiftKey || ev.altKey) ? 460 : 150;
        commitRange(startVal + (dy / scale) * span, false);
      };
      const onDone = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onDone);
        window.removeEventListener('pointercancel', onDone);
        if (moved) commitRange(Number(range.value), true);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onDone);
      window.addEventListener('pointercancel', onDone);
    });

    dial.addEventListener('wheel', (e) => {
      e.preventDefault();
      const dir = e.deltaY < 0 ? 1 : -1;
      const mult = (e.shiftKey || e.altKey) ? 1 : 4;
      commitRange(Number(range.value) + dir * step * mult, true);
    }, { passive: false });

    dial.addEventListener('dblclick', (e) => {
      e.preventDefault();
      range.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
      commitRange(defVal, true);
    });

    valBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (wrap.querySelector('.fx-knob-edit')) return;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'fx-knob-edit mono';
      inp.value = String(Number(range.value));
      valBtn.classList.add('hidden');
      wrap.appendChild(inp);
      inp.focus();
      inp.select();
      let done = false;
      const finish = (apply) => {
        if (done) return;
        done = true;
        const parsed = apply ? parseTypedNumber(inp.value, range) : null;
        inp.remove();
        valBtn.classList.remove('hidden');
        if (apply && parsed !== null) {
          range.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
          commitRange(parsed, true);
        }
      };
      inp.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
      inp.addEventListener('blur', () => finish(true));
    });

    range.addEventListener('input', updateVisual);
    range.addEventListener('change', updateVisual);

    wrap.append(titleEl, dial, valBtn);
    row.appendChild(wrap);
    updateVisual();
    knobUpdaters.push(updateVisual);
  }
  return () => { for (const fn of knobUpdaters) fn(); };
}

export function initFxStudioUi({
  getFx,
  isOpen,
  isPlaying,
  getAnalyser,
  getCompReduction,
  applyFxLive,
  commitFxPatch,
  captureSnap
}) {
  const panel = document.getElementById('fxPanel');
  if (!panel) return { sync: () => {}, onPlayStateChange: () => {} };

  const syncKnobs = upgradeRangesToKnobs(panel);

  const eqCanvas = document.getElementById('fxEqCanvas');
  const eqBandBar = document.getElementById('fxEqBandReadout');
  const eqBandPills = document.getElementById('fxEqBandPills');
  const compCanvas = document.getElementById('fxCompCanvas');
  const grBarFill = document.getElementById('fxCompGrFill');
  const grValEl = document.getElementById('fxCompGrVal');

  let inspectedBandId = null;
  let dragBandId = null;
  let dragBeforeSnap = null;
  let hoverBandId = null;
  let hoverCurvePt = null; // 悬停在曲线上时的预览点 { x, y, hz }
  let eqCtxMenuEl = null;
  let rafId = 0;

  const CURVE_PTS = 200;
  const curveFreqs = new Float32Array(CURVE_PTS);
  for (let i = 0; i < CURVE_PTS; i++) curveFreqs[i] = hzOfNormX(i / (CURVE_PTS - 1));
  let fftBuf = null;
  let lastSummedDbs = new Float32Array(CURVE_PTS);

  function getBands() {
    return effectiveEqBands(getFx());
  }

  function nextBandColor(bands) {
    const used = new Set(bands.map((b) => b.color));
    for (const c of EQ_BAND_PALETTE) {
      if (!used.has(c)) return c;
    }
    return EQ_BAND_PALETTE[bands.length % EQ_BAND_PALETTE.length];
  }

  function makeBandId() {
    return 'eq-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6);
  }

  function eqMetrics(W, H) {
    const plotW = Math.max(120, W - EQ_PAD_R);
    const plotH = Math.max(60, H - EQ_PAD_T - EQ_PAD_B);
    return { plotW, plotH, padT: EQ_PAD_T, padB: EQ_PAD_B, padR: EQ_PAD_R };
  }

  function yOfDb(db, m) {
    const clamped = Math.max(-EQ_DB_SPAN, Math.min(EQ_DB_SPAN, db));
    return m.padT + ((EQ_DB_SPAN - clamped) / (2 * EQ_DB_SPAN)) * m.plotH;
  }

  function dbOfY(y, m) {
    const ny = Math.max(0, Math.min(1, (y - m.padT) / Math.max(1, m.plotH)));
    return Math.round((EQ_DB_SPAN - ny * 2 * EQ_DB_SPAN) * 2) / 2;
  }

  function qOfY(y, m) {
    // 针对低切/高切/陷波/带通：在画布上垂直拖动可平滑微调 Q 值（0.25..10）
    const ny = Math.max(0, Math.min(1, (y - m.padT) / Math.max(1, m.plotH)));
    const t = 1 - ny;
    return Number((0.25 * Math.pow(10 / 0.25, t)).toFixed(2));
  }

  function yOfBand(b, m) {
    if (bandUsesGain(b.type)) return yOfDb(Number(b.gain) || 0, m);
    // 非增益型节点（低切/高切/陷波/带通）落在 0dB 线上，微微反映共振峰偏移
    if (b.type === 'highpass' || b.type === 'lowpass') {
      const resDb = Math.max(-6, Math.min(12, 20 * Math.log10(Math.max(0.2, b.q) / Math.SQRT1_2) * 0.65));
      return yOfDb(resDb, m);
    }
    return yOfDb(0, m);
  }

  function bandCoords(b, W, H) {
    const m = eqMetrics(W, H);
    const x = normXOfHz(b.freq) * m.plotW;
    const y = yOfBand(b, m);
    return { x, y, ...m };
  }

  function updateBandsLive(nextBands, enableFx = true) {
    const patch = { eqBands: nextBands };
    if (enableFx) patch.enabled = true;
    applyFxLive(patch);
  }

  function commitBands(nextBands, beforeSnap, label, enableFx = true) {
    const patch = { eqBands: nextBands };
    if (enableFx) patch.enabled = true;
    commitFxPatch(patch, beforeSnap, label);
  }

  function patchBandById(id, fields, { live = false, before = null, label = '' } = {}) {
    const bands = getBands().map((b, idx) => (b.id === id ? normalizeEqBand({ ...b, ...fields }, idx) : b));
    if (live) updateBandsLive(bands, true);
    else commitBands(bands, before || captureSnap(), label || '调整均衡节点', true);
    return bands;
  }

  function addBandAt({ freq = 1000, gain = 0, type = 'peaking', q = null } = {}, { live = false, before = null } = {}) {
    const cur = getBands();
    if (cur.length >= MAX_EQ_BANDS) return null;
    const defQ = q != null ? q : ((type === 'highpass' || type === 'lowpass') ? 0.71 : 1.0);
    const nb = normalizeEqBand({
      id: makeBandId(),
      type,
      freq: Math.max(EQ_MIN_HZ, Math.min(EQ_MAX_HZ, Math.round(freq))),
      gain: bandUsesGain(type) ? Math.max(-EQ_DB_SPAN, Math.min(EQ_DB_SPAN, gain)) : 0,
      q: defQ,
      enabled: true,
      color: nextBandColor(cur)
    }, cur.length);
    const next = [...cur, nb];
    inspectedBandId = nb.id;
    if (live) updateBandsLive(next, true);
    else commitBands(next, before || captureSnap(), `新增 EQ 节点 (${shapeMetaOf(nb.type).name})`, true);
    renderBandBar(true);
    drawEqCanvas();
    return nb;
  }

  function deleteBandById(id) {
    const cur = getBands();
    const target = cur.find((b) => b.id === id);
    if (!target) return;
    const before = captureSnap();
    const next = cur.filter((b) => b.id !== id);
    if (inspectedBandId === id) inspectedBandId = null;
    if (hoverBandId === id) hoverBandId = null;
    commitBands(next, before, `删除 EQ 节点 (${shapeMetaOf(target.type).name})`, false);
    renderBandBar(true);
    drawEqCanvas();
  }

  function toggleBandPowerById(id) {
    const cur = getBands();
    const target = cur.find((b) => b.id === id);
    if (!target) return;
    const before = captureSnap();
    const nextOn = !target.enabled;
    patchBandById(id, { enabled: nextOn }, {
      live: false,
      before,
      label: nextOn ? '启用 EQ 节点' : '关闭 EQ 节点'
    });
    renderBandBar(true);
    drawEqCanvas();
  }

  function resetBandById(id) {
    const cur = getBands();
    const target = cur.find((b) => b.id === id);
    if (!target) return;
    const before = captureSnap();
    const defQ = (target.type === 'highpass' || target.type === 'lowpass') ? 0.71 : 1.0;
    patchBandById(id, { gain: 0, q: defQ, enabled: true }, { live: false, before, label: '复位 EQ 节点' });
    renderBandBar(true);
    drawEqCanvas();
  }

  function closeEqCtxMenu() {
    if (eqCtxMenuEl) {
      eqCtxMenuEl.remove();
      eqCtxMenuEl = null;
    }
  }

  function openEqNodeMenu(clientX, clientY, band, bandIdx) {
    closeEqCtxMenu();
    const menu = document.createElement('div');
    menu.className = 'fx-proq-ctx-menu';

    const head = document.createElement('div');
    head.className = 'fx-proq-ctx-head';
    head.innerHTML =
      `<span class="fx-proq-ctx-dot" style="background:${band.color}"></span>` +
      `<span>${tr('节点')} #${bandIdx + 1} · ${fmtHzShort(band.freq)}</span>`;
    menu.appendChild(head);

    const shapeGrid = document.createElement('div');
    shapeGrid.className = 'fx-proq-ctx-shapes';
    for (const sh of EQ_SHAPES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fx-proq-ctx-shape' + (band.type === sh.type ? ' active' : '');
      btn.style.setProperty('--band-col', band.color);
      btn.innerHTML = `<span class="fx-shape-ico">${sh.icon}</span><span>${tr(sh.name)}</span>`;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const before = captureSnap();
        const nextQ = (sh.type === 'highpass' || sh.type === 'lowpass') ? 0.71 : (bandUsesQ(sh.type) ? band.q : 1.0);
        patchBandById(band.id, { type: sh.type, q: nextQ, enabled: true }, {
          live: false,
          before,
          label: `切换 EQ 形态 (${sh.name})`
        });
        closeEqCtxMenu();
        renderBandBar(true);
        drawEqCanvas();
      });
      shapeGrid.appendChild(btn);
    }
    menu.appendChild(shapeGrid);

    const sep = document.createElement('div');
    sep.className = 'fx-proq-ctx-sep';
    menu.appendChild(sep);

    const ops = [
      {
        label: band.enabled ? tr('关闭此节点（旁通）') : tr('开启此节点'),
        cls: '',
        run: () => toggleBandPowerById(band.id)
      },
      {
        label: tr('复位此节点'),
        cls: '',
        run: () => resetBandById(band.id)
      },
      {
        label: tr('删除此节点'),
        cls: 'danger',
        run: () => deleteBandById(band.id)
      }
    ];
    for (const op of ops) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'fx-proq-ctx-item ' + op.cls;
      b.textContent = op.label;
      b.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeEqCtxMenu();
        op.run();
      });
      menu.appendChild(b);
    }

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 260;
    menu.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX)) + 'px';
    menu.style.top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY)) + 'px';
    eqCtxMenuEl = menu;
  }

  function openEqCreateMenu(clientX, clientY, hz, gain) {
    closeEqCtxMenu();
    if (getBands().length >= MAX_EQ_BANDS) return;
    const menu = document.createElement('div');
    menu.className = 'fx-proq-ctx-menu';

    const head = document.createElement('div');
    head.className = 'fx-proq-ctx-head';
    head.textContent = `${tr('在此新增节点')} · ${fmtHzShort(hz)}`;
    menu.appendChild(head);

    const shapeGrid = document.createElement('div');
    shapeGrid.className = 'fx-proq-ctx-shapes';
    for (const sh of EQ_SHAPES) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fx-proq-ctx-shape';
      btn.innerHTML = `<span class="fx-shape-ico">${sh.icon}</span><span>${tr(sh.name)}</span>`;
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        closeEqCtxMenu();
        addBandAt({ freq: hz, gain: bandUsesGain(sh.type) ? gain : 0, type: sh.type });
      });
      shapeGrid.appendChild(btn);
    }
    menu.appendChild(shapeGrid);

    document.body.appendChild(menu);
    const mw = menu.offsetWidth || 210;
    const mh = menu.offsetHeight || 190;
    menu.style.left = Math.max(8, Math.min(window.innerWidth - mw - 8, clientX)) + 'px';
    menu.style.top = Math.max(8, Math.min(window.innerHeight - mh - 8, clientY)) + 'px';
    eqCtxMenuEl = menu;
  }

  window.addEventListener('pointerdown', (e) => {
    if (eqCtxMenuEl && !eqCtxMenuEl.contains(e.target)) closeEqCtxMenu();
  }, true);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && eqCtxMenuEl) {
      closeEqCtxMenu();
      return;
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && isOpen() && inspectedBandId) {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (panel.dataset.fxTab !== 'eq') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      deleteBandById(inspectedBandId);
    }
  }, true);

  function syncBandPills() {
    if (!eqBandPills) return;
    const bands = getBands();
    if (inspectedBandId && !bands.some((b) => b.id === inspectedBandId)) {
      inspectedBandId = null;
    }
    eqBandPills.textContent = '';

    bands.forEach((b, idx) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'fx-band-chip'
        + (b.id === inspectedBandId ? ' active' : '')
        + (b.enabled ? ' engaged' : ' bypassed');
      btn.dataset.eqBandId = b.id;
      btn.style.setProperty('--band-col', b.color);
      btn.title = tr('左键选中精调 · 右键切形态 / 开关 / 删除');
      btn.textContent = `${idx + 1} ${tr(shapeMetaOf(b.type).short)}`;
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        inspectedBandId = (inspectedBandId === b.id) ? null : b.id;
        renderBandBar(true);
        drawEqCanvas();
      });
      btn.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        inspectedBandId = b.id;
        renderBandBar(true);
        drawEqCanvas();
        openEqNodeMenu(e.clientX, e.clientY, b, idx);
      });
      eqBandPills.appendChild(btn);
    });

    if (bands.length < MAX_EQ_BANDS) {
      const addBtn = document.createElement('button');
      addBtn.type = 'button';
      addBtn.className = 'fx-band-chip fx-band-add';
      addBtn.title = tr('新增 EQ 节点（也可直接双击或点击曲线添加）');
      addBtn.textContent = '＋ ' + tr('节点');
      addBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const presets = [120, 400, 1000, 2800, 7500, 80, 600, 1800, 4800, 11000, 220, 3600];
        const freq = presets[bands.length % presets.length];
        addBandAt({ freq, gain: 0, type: 'peaking' });
      });
      eqBandPills.appendChild(addBtn);
    }

    if (bands.length > 0) {
      const clrBtn = document.createElement('button');
      clrBtn.type = 'button';
      clrBtn.className = 'fx-band-chip fx-band-clear';
      clrBtn.title = tr('清空全部 EQ 节点');
      clrBtn.textContent = tr('清空');
      clrBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        const before = captureSnap();
        inspectedBandId = null;
        commitBands([], before, '清空 EQ 节点', false);
        renderBandBar(true);
        drawEqCanvas();
      });
      eqBandPills.appendChild(clrBtn);
    }
  }

  /** 构建 Pro-Q 3 风格迷你旋钮（拖动 / 滚轮 / 双击复位 / 单击直输） */
  function makeProQMiniKnob({ label, color, value, min, max, step, defVal, isLog = false, bipolar = false, fmt, onLive, onCommit }) {
    const wrap = document.createElement('div');
    wrap.className = 'fx-proq-knob';

    const dial = document.createElement('button');
    dial.type = 'button';
    dial.className = 'fx-proq-dial';
    dial.style.setProperty('--band-col', color);
    dial.title = tr('上下拖动 · Shift 精调 · 滚轮微调 · 双击复位');
    dial.innerHTML =
      '<svg viewBox="0 0 40 40" aria-hidden="true">' +
      '  <circle class="pq-track" cx="20" cy="20" r="15" />' +
      '  <circle class="pq-arc" cx="20" cy="20" r="15" />' +
      '  <circle class="pq-cap" cx="20" cy="20" r="10.5" />' +
      '  <line class="pq-ptr" x1="20" y1="20" x2="20" y2="10" />' +
      '</svg>';

    const arc = dial.querySelector('.pq-arc');
    const ptr = dial.querySelector('.pq-ptr');
    const CIRC = 2 * Math.PI * 15;
    const SWEEP = 0.75 * CIRC;

    const meta = document.createElement('div');
    meta.className = 'fx-proq-meta';
    const lblEl = document.createElement('span');
    lblEl.className = 'fx-proq-lbl';
    lblEl.textContent = label;
    const valBtn = document.createElement('button');
    valBtn.type = 'button';
    valBtn.className = 'fx-proq-val mono';
    valBtn.title = tr('单击直接输入数值');
    meta.append(lblEl, valBtn);
    wrap.append(dial, meta);

    let cur = value;
    const toNorm = (v) => {
      const c = Math.max(min, Math.min(max, Number(v)));
      if (isLog) return Math.log(c / min) / Math.log(max / min);
      return max > min ? (c - min) / (max - min) : 0;
    };
    const fromNorm = (t) => {
      const u = Math.max(0, Math.min(1, t));
      const raw = isLog ? (min * Math.pow(max / min, u)) : (min + u * (max - min));
      return Math.max(min, Math.min(max, Math.round(raw / step) * step));
    };

    const paint = (v) => {
      cur = v;
      const t = toNorm(v);
      ptr.setAttribute('transform', `rotate(${(-135 + t * 270).toFixed(1)} 20 20)`);
      if (bipolar) {
        const zeroT = toNorm(0);
        const startT = Math.min(t, zeroT);
        const spanT = Math.abs(t - zeroT);
        arc.style.strokeDasharray = `${Math.max(1.5, spanT * SWEEP).toFixed(1)} ${CIRC.toFixed(1)}`;
        arc.style.transform = `rotate(${(135 + startT * 270).toFixed(1)}deg)`;
      } else {
        arc.style.strokeDasharray = `${Math.max(1.5, t * SWEEP).toFixed(1)} ${CIRC.toFixed(1)}`;
        arc.style.transform = 'rotate(135deg)';
      }
      valBtn.textContent = fmt(v);
    };
    paint(value);

    dial.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      const before = captureSnap();
      const startY = e.clientY;
      const startT = toNorm(cur);
      let moved = false;
      const onMove = (ev) => {
        const dy = startY - ev.clientY;
        if (!moved && Math.abs(dy) > 2) moved = true;
        const scale = (ev.shiftKey || ev.altKey) ? 380 : 130;
        const next = fromNorm(startT + dy / scale);
        if (next !== cur) {
          paint(next);
          onLive(next);
        }
      };
      const onDone = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onDone);
        window.removeEventListener('pointercancel', onDone);
        if (moved) onCommit(cur, before);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onDone);
      window.addEventListener('pointercancel', onDone);
    });

    dial.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const before = captureSnap();
      const dir = e.deltaY < 0 ? 1 : -1;
      const deltaT = (e.shiftKey || e.altKey) ? 0.01 : 0.035;
      const next = fromNorm(toNorm(cur) + dir * deltaT);
      paint(next);
      onCommit(next, before);
    }, { passive: false });

    dial.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const before = captureSnap();
      paint(defVal);
      onCommit(defVal, before);
    });

    valBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (meta.querySelector('.fx-proq-edit')) return;
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'fx-proq-edit mono';
      inp.value = String(Number(cur.toFixed(2)));
      valBtn.classList.add('hidden');
      meta.appendChild(inp);
      inp.focus();
      inp.select();
      let done = false;
      const finish = (apply) => {
        if (done) return;
        done = true;
        const parsed = apply ? parseTypedNumber(inp.value, null) : null;
        inp.remove();
        valBtn.classList.remove('hidden');
        if (apply && parsed !== null) {
          const before = captureSnap();
          const next = Math.max(min, Math.min(max, parsed));
          paint(next);
          onCommit(next, before);
        }
      };
      inp.addEventListener('keydown', (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      });
      inp.addEventListener('blur', () => finish(true));
    });

    return { el: wrap, update: paint };
  }

  let proQBandKeyRendered = null;
  let proQUpdaters = null;

  function renderBandBar(forceRebuild = false) {
    if (!eqBandBar) return;
    syncBandPills();
    const bands = getBands();
    const bIdx = inspectedBandId ? bands.findIndex((x) => x.id === inspectedBandId) : -1;
    const b = bIdx >= 0 ? bands[bIdx] : null;

    // 未点选节点时保持精简提示栏
    if (!b) {
      const idleKey = `idle:${bands.length}`;
      if (proQBandKeyRendered !== idleKey || forceRebuild || !eqBandBar.firstChild) {
        proQBandKeyRendered = idleKey;
        proQUpdaters = null;
        eqBandBar.classList.remove('proq-open');
        const cntBadge = bands.length
          ? `<span class="fx-eq-pill" style="--band-col:#fbbf24">${bands.length} ${tr('个节点')}</span>`
          : `<span class="fx-eq-pill" style="--band-col:#64748b">${tr('平直')}</span>`;
        eqBandBar.innerHTML =
          cntBadge +
          `<span class="fx-eq-hint">${tr('双击或拖曲线新增节点 · 右键节点切形态/开关/删除 · 滚轮调 Q')}</span>`;
      }
      return;
    }

    const renderKey = `${b.id}|${b.type}|${b.enabled ? 1 : 0}|${bIdx}`;
    if (!forceRebuild && proQBandKeyRendered === renderKey && proQUpdaters) {
      if (proQUpdaters.freq) proQUpdaters.freq(b.freq);
      if (proQUpdaters.gain && bandUsesGain(b.type)) proQUpdaters.gain(b.gain);
      if (proQUpdaters.q && bandUsesQ(b.type)) proQUpdaters.q(b.q);
      return;
    }

    proQBandKeyRendered = renderKey;
    proQUpdaters = {};
    eqBandBar.classList.add('proq-open');
    eqBandBar.textContent = '';

    // 1) 节点电源开关 + 编号徽章
    const pwrBtn = document.createElement('button');
    pwrBtn.type = 'button';
    pwrBtn.className = 'fx-proq-pwr' + (b.enabled ? ' on' : '');
    pwrBtn.style.setProperty('--band-col', b.color);
    pwrBtn.title = b.enabled ? tr('关闭此节点（旁通）') : tr('开启此节点');
    pwrBtn.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v5" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><path d="M4.8 4.2a5 5 0 1 0 6.4 0" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
    pwrBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleBandPowerById(b.id);
    });
    eqBandBar.appendChild(pwrBtn);

    // 2) Pro-Q 3 风格内联 7 形态切换条（点一下即切形态，也可右键节点切换）
    const shapeStrip = document.createElement('div');
    shapeStrip.className = 'fx-proq-shapes';
    for (const sh of EQ_SHAPES) {
      const sbBtn = document.createElement('button');
      sbBtn.type = 'button';
      sbBtn.className = 'fx-proq-shape-btn' + (b.type === sh.type ? ' active' : '');
      sbBtn.style.setProperty('--band-col', b.color);
      sbBtn.title = tr(sh.name);
      sbBtn.innerHTML = sh.icon;
      sbBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        if (b.type === sh.type) return;
        const before = captureSnap();
        const nextQ = (sh.type === 'highpass' || sh.type === 'lowpass') ? 0.71 : (bandUsesQ(sh.type) ? b.q : 1.0);
        patchBandById(b.id, { type: sh.type, q: nextQ, enabled: true }, {
          live: false,
          before,
          label: `切换 EQ 形态 (${sh.name})`
        });
        renderBandBar(true);
        drawEqCanvas();
      });
      shapeStrip.appendChild(sbBtn);
    }
    eqBandBar.appendChild(shapeStrip);

    // 3) 3 旋钮（频率 / 增益 / Q值）
    const knobsBox = document.createElement('div');
    knobsBox.className = 'fx-proq-knobs';

    const kFreq = makeProQMiniKnob({
      label: tr('频率'),
      color: b.color,
      value: b.freq,
      min: EQ_MIN_HZ,
      max: EQ_MAX_HZ,
      step: 1,
      defVal: 1000,
      isLog: true,
      fmt: (v) => fmtHzShort(v),
      onLive: (v) => { patchBandById(b.id, { freq: Math.round(v), enabled: true }, { live: true }); drawEqCanvas(); },
      onCommit: (v, before) => { patchBandById(b.id, { freq: Math.round(v), enabled: true }, { live: false, before, label: '调整 EQ 频率' }); drawEqCanvas(); }
    });
    knobsBox.appendChild(kFreq.el);
    proQUpdaters.freq = kFreq.update;

    if (bandUsesGain(b.type)) {
      const kGain = makeProQMiniKnob({
        label: tr('增益'),
        color: b.color,
        value: b.gain,
        min: -EQ_DB_SPAN,
        max: EQ_DB_SPAN,
        step: 0.5,
        defVal: 0,
        bipolar: true,
        fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`,
        onLive: (v) => { patchBandById(b.id, { gain: v, enabled: true }, { live: true }); drawEqCanvas(); },
        onCommit: (v, before) => { patchBandById(b.id, { gain: v, enabled: true }, { live: false, before, label: '调整 EQ 增益' }); drawEqCanvas(); }
      });
      knobsBox.appendChild(kGain.el);
      proQUpdaters.gain = kGain.update;
    }

    if (bandUsesQ(b.type)) {
      const defQ = (b.type === 'highpass' || b.type === 'lowpass') ? 0.71 : 1.0;
      const kQ = makeProQMiniKnob({
        label: 'Q',
        color: b.color,
        value: b.q,
        min: 0.15,
        max: 16,
        step: 0.05,
        defVal: defQ,
        isLog: true,
        fmt: (v) => v.toFixed(2),
        onLive: (v) => { patchBandById(b.id, { q: Number(v.toFixed(2)), enabled: true }, { live: true }); drawEqCanvas(); },
        onCommit: (v, before) => { patchBandById(b.id, { q: Number(v.toFixed(2)), enabled: true }, { live: false, before, label: '调整 EQ Q值' }); drawEqCanvas(); }
      });
      knobsBox.appendChild(kQ.el);
      proQUpdaters.q = kQ.update;
    }

    eqBandBar.appendChild(knobsBox);

    // 4) 操作：删除此节点 / 收起
    const ops = document.createElement('div');
    ops.className = 'fx-proq-ops';
    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn small danger-soft fx-proq-del';
    delBtn.title = tr('删除此节点 (Del)');
    delBtn.textContent = tr('删除');
    delBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      deleteBandById(b.id);
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'icon-btn fx-proq-close';
    closeBtn.title = tr('收起精调栏');
    closeBtn.textContent = '✕';
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      inspectedBandId = null;
      renderBandBar(true);
      drawEqCanvas();
    });
    const sep = document.createElement('span');
    sep.className = 'fx-proq-ops-sep';
    sep.setAttribute('aria-hidden', 'true');
    ops.append(delBtn, sep, closeBtn);
    eqBandBar.appendChild(ops);
  }

  function isLightThemeActive() {
    const t = document.documentElement && document.documentElement.dataset ? document.documentElement.dataset.theme : '';
    return t === 'light-studio' || t === 'apple-light';
  }

  function drawEqCanvas() {
    if (!eqCanvas) return;
    const W = eqCanvas.clientWidth || 520;
    const H = eqCanvas.clientHeight || 220;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (eqCanvas.width !== Math.floor(W * dpr) || eqCanvas.height !== Math.floor(H * dpr)) {
      eqCanvas.width = Math.floor(W * dpr);
      eqCanvas.height = Math.floor(H * dpr);
    }
    const ctx = eqCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const light = isLightThemeActive();
    const m = eqMetrics(W, H);
    const { plotW, plotH, padT, padB } = m;
    const midY = padT + plotH / 2;

    // 1) Pro-Q 3 主题自适应底板 + 频率网格 + 右侧 dB 标尺区（明暗主题无缝融合）
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
    if (light) {
      bgGrad.addColorStop(0, '#f5f8fc');
      bgGrad.addColorStop(1, '#eaf0f8');
    } else {
      bgGrad.addColorStop(0, '#0d1118');
      bgGrad.addColorStop(1, '#080b11');
    }
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    ctx.fillStyle = light ? 'rgba(15, 23, 42, 0.035)' : 'rgba(255, 255, 255, 0.02)';
    ctx.fillRect(plotW, 0, EQ_PAD_R, H);
    ctx.strokeStyle = light ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(plotW) + 0.5, 0);
    ctx.lineTo(Math.round(plotW) + 0.5, H - padB);
    ctx.stroke();

    const freqMarks = [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 16000];
    ctx.font = '10.5px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const hz of freqMarks) {
      const x = Math.round(normXOfHz(hz) * plotW) + 0.5;
      ctx.strokeStyle = light ? 'rgba(15, 23, 42, 0.09)' : 'rgba(255, 255, 255, 0.06)';
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, H - padB);
      ctx.stroke();
      ctx.fillStyle = light ? 'rgba(30, 41, 59, 0.72)' : 'rgba(180, 198, 224, 0.68)';
      const lbl = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      const tw = ctx.measureText(lbl).width;
      ctx.fillText(lbl, Math.max(3, Math.min(plotW - tw - 3, x - tw / 2)), H - padB / 2);
    }

    ctx.textAlign = 'right';
    for (const db of [18, 12, 6, 0, -6, -12, -18]) {
      const y = Math.round(yOfDb(db, m)) + 0.5;
      ctx.strokeStyle = db === 0
        ? (light ? 'rgba(15, 23, 42, 0.28)' : 'rgba(255, 255, 255, 0.22)')
        : (light ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.055)');
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.fillStyle = db === 0
        ? (light ? 'rgba(15, 23, 42, 0.88)' : 'rgba(226, 232, 240, 0.86)')
        : (light ? 'rgba(51, 65, 85, 0.72)' : 'rgba(148, 163, 184, 0.68)');
      const txt = db > 0 ? `+${db}` : String(db);
      const labelY = db === -18 ? y - 4 : (db === 18 ? y + 2 : y);
      ctx.fillText(txt, W - 5, labelY);
    }
    ctx.fillStyle = light ? 'rgba(51, 65, 85, 0.68)' : 'rgba(148, 163, 184, 0.56)';
    ctx.fillText('dB', W - 5, H - padB / 2 + 2);
    ctx.textAlign = 'left';

    // 2) 实时 FFT 频谱背景填充
    const analyser = typeof getAnalyser === 'function' ? getAnalyser() : null;
    if (analyser && isPlaying()) {
      if (!fftBuf || fftBuf.length !== analyser.frequencyBinCount) {
        fftBuf = new Float32Array(analyser.frequencyBinCount);
      }
      analyser.getFloatFrequencyData(fftBuf);
      const nyq = (analyser.context && analyser.context.sampleRate ? analyser.context.sampleRate : 48000) / 2;
      ctx.beginPath();
      ctx.moveTo(0, H - padB);
      for (let i = 0; i < CURVE_PTS; i++) {
        const hz = curveFreqs[i];
        const bin = Math.min(fftBuf.length - 1, Math.max(0, Math.round((hz / nyq) * (fftBuf.length - 1))));
        const db = Math.max(-96, Math.min(-6, fftBuf[bin] || -96));
        const norm = (db + 96) / 90;
        const x = (i / (CURVE_PTS - 1)) * plotW;
        const y = (H - padB) - norm * plotH * 0.90;
        ctx.lineTo(x, y);
      }
      ctx.lineTo(plotW, H - padB);
      ctx.closePath();
      const sGrad = ctx.createLinearGradient(0, padT, 0, H - padB);
      sGrad.addColorStop(0, 'rgba(96, 165, 250, 0.28)');
      sGrad.addColorStop(1, 'rgba(96, 165, 250, 0.02)');
      ctx.fillStyle = sGrad;
      ctx.fill();
    }

    // 3) 动态多段 EQ 独立彩色分曲线 + 合成总曲线（Pro-Q 3 风格）
    const fx = getFx();
    const bands = effectiveEqBands(fx);
    const sr = (analyser && analyser.context && analyser.context.sampleRate) || 48000;
    const dbs = evalEqResponseDb(fx, curveFreqs, sr);
    lastSummedDbs = dbs;

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, H - padB + 1);
    ctx.clip();

    // 绘制各启用节点独立细线；当前选中/悬停节点绘制柔和彩色填充
    for (const b of bands) {
      if (!b.enabled) continue;
      const isFocus = b.id === inspectedBandId || b.id === dragBandId || b.id === hoverBandId;
      const bDbs = evalSingleBandResponseDb(b, curveFreqs, sr);
      if (isFocus) {
        ctx.beginPath();
        ctx.moveTo(0, midY);
        for (let i = 0; i < CURVE_PTS; i++) {
          ctx.lineTo((i / (CURVE_PTS - 1)) * plotW, yOfDb(bDbs[i], m));
        }
        ctx.lineTo(plotW, midY);
        ctx.closePath();
        ctx.fillStyle = b.color + '26';
        ctx.fill();
      }
      ctx.beginPath();
      for (let i = 0; i < CURVE_PTS; i++) {
        const x = (i / (CURVE_PTS - 1)) * plotW;
        const y = yOfDb(bDbs[i], m);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.strokeStyle = isFocus ? b.color + 'cc' : b.color + '44';
      ctx.lineWidth = isFocus ? 1.4 : 1;
      ctx.stroke();
    }

    // 总合成曲线底色微填充
    ctx.beginPath();
    ctx.moveTo(0, midY);
    for (let i = 0; i < CURVE_PTS; i++) {
      ctx.lineTo((i / (CURVE_PTS - 1)) * plotW, yOfDb(dbs[i], m));
    }
    ctx.lineTo(plotW, midY);
    ctx.closePath();
    const fillGrad = ctx.createLinearGradient(0, padT, 0, H - padB);
    fillGrad.addColorStop(0, fx.enabled
      ? (light ? 'rgba(217, 119, 6, 0.20)' : 'rgba(251, 191, 36, 0.16)')
      : 'rgba(148, 163, 184, 0.10)');
    fillGrad.addColorStop(0.5, 'rgba(251, 191, 36, 0.02)');
    fillGrad.addColorStop(1, fx.enabled
      ? (light ? 'rgba(2, 132, 199, 0.18)' : 'rgba(56, 189, 248, 0.14)')
      : 'rgba(148, 163, 184, 0.10)');
    ctx.fillStyle = fillGrad;
    ctx.fill();

    // 总合成主线（浅色主题下采用高对比琥珀金）
    ctx.beginPath();
    for (let i = 0; i < CURVE_PTS; i++) {
      const x = (i / (CURVE_PTS - 1)) * plotW;
      const y = yOfDb(dbs[i], m);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = fx.enabled
      ? (light ? '#b45309' : '#fbbf24')
      : (light ? 'rgba(71, 85, 105, 0.65)' : 'rgba(148, 163, 184, 0.55)');
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // 悬停在曲线上的「+ 新增节点」预览点
    if (hoverCurvePt && !hoverBandId && !dragBandId && bands.length < MAX_EQ_BANDS) {
      ctx.beginPath();
      ctx.arc(hoverCurvePt.x, hoverCurvePt.y, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(251, 191, 36, 0.22)';
      ctx.fill();
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = '#fbbf24';
      ctx.stroke();
    }

    // 4) 动态彩色节点绘制
    bands.forEach((b, idx) => {
      const c = bandCoords(b, W, H);
      const isAct = b.id === inspectedBandId || b.id === dragBandId;
      const isHov = b.id === hoverBandId;
      const rad = isAct ? 8.5 : (isHov ? 7.5 : 6.5);

      ctx.save();
      if (!b.enabled) ctx.globalAlpha = 0.42;

      if (isAct || isHov) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, rad + 5.5, 0, Math.PI * 2);
        ctx.fillStyle = b.color + '38';
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(c.x, c.y, rad, 0, Math.PI * 2);
      ctx.fillStyle = b.enabled ? '#0c1018' : '#1e293b';
      ctx.fill();
      ctx.lineWidth = isAct ? 2.6 : 2;
      if (!b.enabled) ctx.setLineDash([2.5, 2]);
      ctx.strokeStyle = b.color;
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = b.enabled ? '#f8fafc' : '#94a3b8';
      ctx.font = 'bold 8.5px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(idx + 1), c.x, c.y + 0.5);
      ctx.restore();
    });

    ctx.restore();
    ctx.textAlign = 'left';
  }

  function drawCompCanvas() {
    if (!compCanvas) return;
    const W = compCanvas.clientWidth || 108;
    const H = compCanvas.clientHeight || 68;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (compCanvas.width !== Math.floor(W * dpr) || compCanvas.height !== Math.floor(H * dpr)) {
      compCanvas.width = Math.floor(W * dpr);
      compCanvas.height = Math.floor(H * dpr);
    }
    const ctx = compCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const fx = getFx();
    const light = isLightThemeActive();
    const pad = 8;
    const pw = W - pad * 2;
    const ph = H - pad * 2;

    ctx.fillStyle = light ? '#f5f8fc' : '#0b0f16';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = light ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, H - pad);
    ctx.lineTo(W - pad, pad);
    ctx.stroke();

    const rawTh = Number(fx.compThreshold);
    const thresh = Number.isFinite(rawTh) ? rawTh : -24;
    const ratio = Math.max(1, Number(fx.compRatio) || 4);
    const knee = 10;
    ctx.beginPath();
    for (let i = 0; i <= 48; i++) {
      const inDb = -60 + (i / 48) * 60;
      let outDb = inDb;
      if (fx.compOn) {
        const diff = inDb - thresh;
        if (diff > knee / 2) {
          outDb = thresh + diff / ratio;
        } else if (diff > -knee / 2) {
          const x = diff + knee / 2;
          outDb = inDb + ((1 / ratio - 1) * x * x) / (2 * knee);
        }
      }
      const x = pad + ((inDb + 60) / 60) * pw;
      const y = H - pad - ((outDb + 60) / 60) * ph;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = fx.compOn && fx.enabled
      ? (light ? '#0284c7' : '#38bdf8')
      : (light ? 'rgba(71, 85, 105, 0.6)' : 'rgba(148, 163, 184, 0.45)');
    ctx.lineWidth = 2;
    ctx.stroke();

    const tx = pad + ((thresh + 60) / 60) * pw;
    const ty = H - pad - ((thresh + 60) / 60) * ph;
    ctx.beginPath();
    ctx.arc(tx, ty, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = fx.compOn ? (light ? '#d97706' : '#fbbf24') : (light ? '#64748b' : '#64748b');
    ctx.fill();

    const red = (fx.compOn && fx.enabled && isPlaying() && typeof getCompReduction === 'function')
      ? Math.max(0, -(Number(getCompReduction()) || 0))
      : 0;
    if (grBarFill) grBarFill.style.height = `${Math.min(100, (red / 24) * 100).toFixed(1)}%`;
    if (grValEl) grValEl.textContent = red > 0.1 ? `-${red.toFixed(1)} dB` : '0.0 dB';
  }

  // EQ 交互：点击曲线/双击新增节点 · 拖拽调频/增益 · 右键菜单切形态/开关/删除 · 滚轮调Q · Alt+点旁通
  if (eqCanvas) {
    const findHitBand = (clientX, clientY) => {
      const r = eqCanvas.getBoundingClientRect();
      const mx = clientX - r.left;
      const my = clientY - r.top;
      const bands = getBands();
      let best = null;
      let bestIdx = -1;
      let bestD = 17;
      bands.forEach((b, idx) => {
        const c = bandCoords(b, r.width, r.height);
        const d = Math.hypot(mx - c.x, my - c.y);
        if (d < bestD) { bestD = d; best = b; bestIdx = idx; }
      });
      return best ? { band: best, index: bestIdx } : null;
    };

    const curveHitAt = (clientX, clientY) => {
      const r = eqCanvas.getBoundingClientRect();
      const m = eqMetrics(r.width, r.height);
      const mx = clientX - r.left;
      const my = clientY - r.top;
      if (mx < 0 || mx > m.plotW || my < m.padT || my > r.height - m.padB) return null;
      const nx = Math.max(0, Math.min(1, mx / Math.max(1, m.plotW)));
      const idx = Math.max(0, Math.min(CURVE_PTS - 1, Math.round(nx * (CURVE_PTS - 1))));
      const cy = yOfDb(lastSummedDbs[idx] || 0, m);
      if (Math.abs(my - cy) <= 13) {
        return { x: mx, y: cy, hz: Math.round(hzOfNormX(nx)), gain: dbOfY(cy, m) };
      }
      return null;
    };

    const startDragBand = (bandId, beforeSnap, isNewBand) => {
      dragBandId = bandId;
      dragBeforeSnap = beforeSnap;
      const onMove = (ev) => {
        if (!dragBandId) return;
        const r = eqCanvas.getBoundingClientRect();
        const m = eqMetrics(r.width, r.height);
        const nx = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, m.plotW)));
        const hz = Math.max(EQ_MIN_HZ, Math.min(EQ_MAX_HZ, Math.round(hzOfNormX(nx))));
        const cur = getBands().find((x) => x.id === dragBandId);
        if (!cur) return;
        const patch = { freq: hz, enabled: true };
        if (bandUsesGain(cur.type)) {
          patch.gain = dbOfY(ev.clientY - r.top, m);
        } else if (bandUsesQ(cur.type)) {
          patch.q = qOfY(ev.clientY - r.top, m);
        }
        patchBandById(dragBandId, patch, { live: true });
        renderBandBar(false);
        drawEqCanvas();
      };
      const onDone = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onDone);
        window.removeEventListener('pointercancel', onDone);
        if (dragBandId) {
          const b = getBands().find((x) => x.id === dragBandId);
          dragBandId = null;
          commitFxPatch({}, dragBeforeSnap, isNewBand ? '新增并调整 EQ 节点' : `调整 EQ (${b ? shapeMetaOf(b.type).name : '节点'})`);
          dragBeforeSnap = null;
          renderBandBar(true);
          drawEqCanvas();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onDone);
      window.addEventListener('pointercancel', onDone);
    };

    eqCanvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      closeEqCtxMenu();
      const hit = findHitBand(e.clientX, e.clientY);
      if (hit) {
        e.preventDefault();
        if (e.altKey) {
          toggleBandPowerById(hit.band.id);
          return;
        }
        inspectedBandId = hit.band.id;
        renderBandBar(true);
        drawEqCanvas();
        startDragBand(hit.band.id, captureSnap(), false);
        return;
      }

      // 点在曲线上：直接新建一个可拖动节点（Pro-Q 3 标志性手感！）
      const ch = curveHitAt(e.clientX, e.clientY);
      if (ch && getBands().length < MAX_EQ_BANDS) {
        e.preventDefault();
        const before = captureSnap();
        const nb = addBandAt({ freq: ch.hz, gain: 0, type: 'peaking' }, { live: true, before });
        if (nb) {
          hoverCurvePt = null;
          startDragBand(nb.id, before, true);
        }
        return;
      }

      // 点空白处自动收起底栏
      if (inspectedBandId !== null) {
        inspectedBandId = null;
        renderBandBar(true);
        drawEqCanvas();
      }
    });

    eqCanvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const hit = findHitBand(e.clientX, e.clientY);
      if (hit) {
        inspectedBandId = hit.band.id;
        renderBandBar(true);
        drawEqCanvas();
        openEqNodeMenu(e.clientX, e.clientY, hit.band, hit.index);
        return;
      }
      const r = eqCanvas.getBoundingClientRect();
      const m = eqMetrics(r.width, r.height);
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      if (mx >= 0 && mx <= m.plotW && my >= m.padT && my <= r.height - m.padB) {
        const hz = Math.round(hzOfNormX(Math.max(0, Math.min(1, mx / Math.max(1, m.plotW)))));
        const gain = dbOfY(my, m);
        openEqCreateMenu(e.clientX, e.clientY, hz, gain);
      }
    });

    eqCanvas.addEventListener('pointermove', (e) => {
      if (dragBandId) return;
      const hit = findHitBand(e.clientX, e.clientY);
      const nextId = hit ? hit.band.id : null;
      const ch = !hit ? curveHitAt(e.clientX, e.clientY) : null;
      const prevPt = hoverCurvePt;
      hoverCurvePt = ch;
      eqCanvas.style.cursor = hit ? 'grab' : (ch ? 'pointer' : 'crosshair');
      if (nextId !== hoverBandId || Boolean(prevPt) !== Boolean(ch) || (ch && prevPt && Math.hypot(ch.x - prevPt.x, ch.y - prevPt.y) > 2)) {
        hoverBandId = nextId;
        drawEqCanvas();
      }
    });

    eqCanvas.addEventListener('pointerleave', () => {
      if (hoverBandId !== null || hoverCurvePt !== null) {
        hoverBandId = null;
        hoverCurvePt = null;
        drawEqCanvas();
      }
    });

    eqCanvas.addEventListener('wheel', (e) => {
      const hit = findHitBand(e.clientX, e.clientY);
      const bands = getBands();
      const target = (hit && hit.band) || bands.find((x) => x.id === inspectedBandId);
      if (!target || !bandUsesQ(target.type)) return;
      e.preventDefault();
      inspectedBandId = target.id;
      const before = captureSnap();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const nextQ = Math.max(0.15, Math.min(16, Number((target.q * factor).toFixed(2))));
      patchBandById(target.id, { q: nextQ, enabled: true }, { live: false, before, label: '调整 EQ Q值' });
      renderBandBar(false);
      drawEqCanvas();
    }, { passive: false });

    eqCanvas.addEventListener('dblclick', (e) => {
      e.preventDefault();
      closeEqCtxMenu();
      const hit = findHitBand(e.clientX, e.clientY);
      if (hit) {
        resetBandById(hit.band.id);
        return;
      }
      // 双击空白处直接在该频率/增益位置新增节点（Pro-Q 3 标准交互！）
      const r = eqCanvas.getBoundingClientRect();
      const m = eqMetrics(r.width, r.height);
      const mx = e.clientX - r.left;
      const my = e.clientY - r.top;
      if (mx < 0 || mx > m.plotW || my < m.padT || my > r.height - m.padB) return;
      const hz = Math.round(hzOfNormX(Math.max(0, Math.min(1, mx / Math.max(1, m.plotW)))));
      const gain = dbOfY(my, m);
      addBandAt({ freq: hz, gain, type: 'peaking' });
    });
  }

  // D-Verb 风格混响空间尺寸胶囊
  panel.querySelectorAll('[data-rev-space]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const space = btn.dataset.revSpace;
      const map = {
        room: { revTime: 0.75, revDamp: 7800, revOn: true, enabled: true },
        plate: { revTime: 1.55, revDamp: 9800, revOn: true, enabled: true },
        hall: { revTime: 2.8, revDamp: 5200, revOn: true, enabled: true },
        cathedral: { revTime: 5.4, revDamp: 3400, revOn: true, enabled: true }
      };
      const patch = map[space];
      if (!patch) return;
      const before = captureSnap();
      commitFxPatch(patch, before, `混响空间：${btn.textContent.trim()}`);
      syncSpacePills();
    });
  });

  // H-Delay 风格快捷延时时间胶囊
  panel.querySelectorAll('[data-delay-ms]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const ms = Number(btn.dataset.delayMs);
      if (!Number.isFinite(ms)) return;
      const before = captureSnap();
      commitFxPatch({ delayTime: ms / 1000, delayOn: true, enabled: true }, before, `延时时间 ${ms}ms`);
    });
  });

  function syncSpacePills() {
    const fx = getFx();
    const t = Number(fx.revTime) || 1.6;
    const active = t < 1.1 ? 'room' : (t < 2.2 ? 'plate' : (t < 4.0 ? 'hall' : 'cathedral'));
    panel.querySelectorAll('[data-rev-space]').forEach((btn) => {
      btn.classList.toggle('active', !!fx.revOn && btn.dataset.revSpace === active);
    });
  }

  function tick() {
    rafId = 0;
    if (!isOpen()) return;
    drawEqCanvas();
    drawCompCanvas();
    if (isPlaying()) rafId = requestAnimationFrame(tick);
  }

  function kickLoop() {
    if (!isOpen()) return;
    drawEqCanvas();
    drawCompCanvas();
    if (isPlaying() && !rafId) rafId = requestAnimationFrame(tick);
  }

  if (typeof MutationObserver === 'function' && document.documentElement) {
    const themeMo = new MutationObserver(() => drawEqCanvas());
    themeMo.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  }

  return {
    sync() {
      syncKnobs();
      syncSpacePills();
      renderBandBar(false);
      kickLoop();
    },
    onPlayStateChange() {
      kickLoop();
    },
    inspectBand(id) {
      inspectedBandId = id || null;
      renderBandBar(true);
      drawEqCanvas();
    }
  };
}
