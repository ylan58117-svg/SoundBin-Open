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

import { evalEqResponseDb } from './fx.js';
import { tr } from './i18n.js';

const EQ_MIN_HZ = 20;
const EQ_MAX_HZ = 20000;
const EQ_DB_SPAN = 18;
const EQ_PAD_T = 14;
const EQ_PAD_B = 20;
const EQ_PAD_R = 38; // 右侧专属 dB 刻度标尺宽度

const EQ_BANDS = [
  { id: 'hp', name: 'HP', label: '低切 HP', color: '#38bdf8', kind: 'hp', freqKey: 'hp', minHz: 20, maxHz: 800, defFreq: 20 },
  { id: 'lm', name: 'LM', label: '低中 LM', color: '#34d399', kind: 'peak', freqKey: 'lowMidFreq', gainKey: 'lowMidGain', qKey: 'lowMidQ', minHz: 60, maxHz: 1200, defFreq: 250, defGain: 0, defQ: 1.0 },
  { id: 'mid', name: 'MID', label: '中频 MID', color: '#fbbf24', kind: 'peak', freqKey: 'bellFreq', gainKey: 'bellGain', qKey: 'bellQ', minHz: 120, maxHz: 9000, defFreq: 900, defGain: 0, defQ: 0.9 },
  { id: 'hm', name: 'HM', label: '高中 HM', color: '#fb7185', kind: 'peak', freqKey: 'highMidFreq', gainKey: 'highMidGain', qKey: 'highMidQ', minHz: 800, maxHz: 14000, defFreq: 3600, defGain: 0, defQ: 1.0 },
  { id: 'lp', name: 'LP', label: '高切 LP', color: '#a78bfa', kind: 'lp', freqKey: 'lp', minHz: 120, maxHz: 20000, defFreq: 18000 }
];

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

  let activeBandId = 'mid';
  let inspectedBandId = null; // Pro-Q 3 风格：点击节点/频段胶囊后才展开对应 3 旋钮
  let dragBand = null;
  let dragBeforeSnap = null;
  let hoverBandId = null;
  let rafId = 0;

  const CURVE_PTS = 180;
  const curveFreqs = new Float32Array(CURVE_PTS);
  for (let i = 0; i < CURVE_PTS; i++) curveFreqs[i] = hzOfNormX(i / (CURVE_PTS - 1));
  let fftBuf = null;

  function eqMetrics(W, H) {
    const plotW = Math.max(120, W - EQ_PAD_R);
    const plotH = Math.max(60, H - EQ_PAD_T - EQ_PAD_B);
    return { plotW, plotH, padT: EQ_PAD_T, padB: EQ_PAD_B, padR: EQ_PAD_R };
  }

  function bandCoords(b, fx, W, H) {
    const m = eqMetrics(W, H);
    const x = normXOfHz(fx[b.freqKey]) * m.plotW;
    const gain = b.kind === 'peak' ? (Number(fx[b.gainKey]) || 0) : 0;
    const y = m.padT + ((EQ_DB_SPAN - gain) / (2 * EQ_DB_SPAN)) * m.plotH;
    return { x, y, ...m };
  }

  function syncBandPills() {
    if (!eqBandPills) return;
    const fx = getFx();
    for (const btn of eqBandPills.querySelectorAll('[data-eq-band]')) {
      const id = btn.dataset.eqBand;
      const b = EQ_BANDS.find((x) => x.id === id);
      const engaged = b && (
        (b.kind === 'peak' && Math.abs(Number(fx[b.gainKey]) || 0) > 0.1) ||
        (b.kind === 'hp' && Number(fx[b.freqKey]) > 25) ||
        (b.kind === 'lp' && Number(fx[b.freqKey]) < 17500)
      );
      btn.classList.toggle('active', id === inspectedBandId);
      btn.classList.toggle('engaged', !!engaged);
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

  let proQBandIdRendered = null;
  let proQUpdaters = null;

  function renderBandBar(forceRebuild = false) {
    if (!eqBandBar) return;
    syncBandPills();
    const fx = getFx();

    // 未点选节点时保持精简提示栏（Pro-Q 3 极简态）
    if (!inspectedBandId) {
      if (proQBandIdRendered !== null || forceRebuild || !eqBandBar.firstChild) {
        proQBandIdRendered = null;
        proQUpdaters = null;
        const b = EQ_BANDS.find((x) => x.id === activeBandId) || EQ_BANDS[2];
        const hz = fmtHzShort(fx[b.freqKey]);
        const gTxt = b.kind === 'peak'
          ? `<span class="mono">${(Number(fx[b.gainKey]) || 0) > 0 ? '+' : ''}${(Number(fx[b.gainKey]) || 0).toFixed(1)} dB</span>` +
            `<span class="mono muted">Q ${(Number(fx[b.qKey]) || 1).toFixed(2)}</span>`
          : '';
        eqBandBar.classList.remove('proq-open');
        eqBandBar.innerHTML =
          `<span class="fx-eq-pill" style="--band-col:${b.color}">${tr(b.label)}</span>` +
          `<span class="mono">${hz}</span>${gTxt}` +
          `<span class="fx-eq-hint">${tr('点击节点展开 3 旋钮精调 · 滚轮调 Q · 双击复位')}</span>`;
      }
      return;
    }

    const b = EQ_BANDS.find((x) => x.id === inspectedBandId) || EQ_BANDS[2];

    // 同一频段已经展开：只增量更新旋钮指针和数值，避免拖动时重建 DOM
    if (!forceRebuild && proQBandIdRendered === b.id && proQUpdaters) {
      if (proQUpdaters.freq) proQUpdaters.freq(Number(fx[b.freqKey]) || b.defFreq);
      if (proQUpdaters.gain && b.kind === 'peak') proQUpdaters.gain(Number(fx[b.gainKey]) || 0);
      if (proQUpdaters.q && b.kind === 'peak') proQUpdaters.q(Number(fx[b.qKey]) || b.defQ);
      return;
    }

    proQBandIdRendered = b.id;
    proQUpdaters = {};
    eqBandBar.classList.add('proq-open');
    eqBandBar.textContent = '';

    const badge = document.createElement('span');
    badge.className = 'fx-eq-pill';
    badge.style.setProperty('--band-col', b.color);
    badge.textContent = tr(b.label);
    eqBandBar.appendChild(badge);

    const knobsBox = document.createElement('div');
    knobsBox.className = 'fx-proq-knobs';

    const kFreq = makeProQMiniKnob({
      label: 'FREQ',
      color: b.color,
      value: Number(fx[b.freqKey]) || b.defFreq,
      min: b.minHz,
      max: b.maxHz,
      step: 1,
      defVal: b.defFreq,
      isLog: true,
      fmt: (v) => fmtHzShort(v),
      onLive: (v) => { applyFxLive({ [b.freqKey]: Math.round(v), enabled: true }); drawEqCanvas(); },
      onCommit: (v, before) => { commitFxPatch({ [b.freqKey]: Math.round(v), enabled: true }, before, `调整 EQ (${b.name} 频率)`); drawEqCanvas(); }
    });
    knobsBox.appendChild(kFreq.el);
    proQUpdaters.freq = kFreq.update;

    if (b.kind === 'peak') {
      const kGain = makeProQMiniKnob({
        label: 'GAIN',
        color: b.color,
        value: Number(fx[b.gainKey]) || 0,
        min: -EQ_DB_SPAN,
        max: EQ_DB_SPAN,
        step: 0.5,
        defVal: b.defGain,
        bipolar: true,
        fmt: (v) => `${v > 0 ? '+' : ''}${v.toFixed(1)} dB`,
        onLive: (v) => { applyFxLive({ [b.gainKey]: v, enabled: true }); drawEqCanvas(); },
        onCommit: (v, before) => { commitFxPatch({ [b.gainKey]: v, enabled: true }, before, `调整 EQ (${b.name} 增益)`); drawEqCanvas(); }
      });
      knobsBox.appendChild(kGain.el);
      proQUpdaters.gain = kGain.update;

      const kQ = makeProQMiniKnob({
        label: 'Q',
        color: b.color,
        value: Number(fx[b.qKey]) || b.defQ,
        min: 0.25,
        max: 8,
        step: 0.05,
        defVal: b.defQ,
        isLog: true,
        fmt: (v) => v.toFixed(2),
        onLive: (v) => { applyFxLive({ [b.qKey]: Number(v.toFixed(2)), enabled: true }); drawEqCanvas(); },
        onCommit: (v, before) => { commitFxPatch({ [b.qKey]: Number(v.toFixed(2)), enabled: true }, before, `调整 EQ (${b.name} Q值)`); drawEqCanvas(); }
      });
      knobsBox.appendChild(kQ.el);
      proQUpdaters.q = kQ.update;
    }

    eqBandBar.appendChild(knobsBox);

    const ops = document.createElement('div');
    ops.className = 'fx-proq-ops';
    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn small ghost';
    resetBtn.textContent = tr('复位此段');
    resetBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const before = captureSnap();
      const patch = { [b.freqKey]: b.defFreq };
      if (b.kind === 'peak') {
        patch[b.gainKey] = b.defGain;
        patch[b.qKey] = b.defQ;
      }
      commitFxPatch(patch, before, `重置 EQ (${b.name})`);
      renderBandBar(true);
      drawEqCanvas();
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
    ops.append(resetBtn, closeBtn);
    eqBandBar.appendChild(ops);
  }

  if (eqBandPills) {
    eqBandPills.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-eq-band]');
      if (!btn) return;
      const id = btn.dataset.eqBand;
      activeBandId = id;
      inspectedBandId = (inspectedBandId === id) ? null : id;
      renderBandBar(true);
      drawEqCanvas();
    });
  }

  function drawEqCanvas() {
    if (!eqCanvas) return;
    const W = eqCanvas.clientWidth || 520;
    const H = eqCanvas.clientHeight || 212;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (eqCanvas.width !== Math.floor(W * dpr) || eqCanvas.height !== Math.floor(H * dpr)) {
      eqCanvas.width = Math.floor(W * dpr);
      eqCanvas.height = Math.floor(H * dpr);
    }
    const ctx = eqCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    const { plotW, plotH, padT, padB } = eqMetrics(W, H);
    const midY = padT + plotH / 2;

    // 1) Pro-Q 3 深炭底板 + 频率网格 + 右侧 dB 标尺区
    const bgGrad = ctx.createLinearGradient(0, 0, 0, H);
    bgGrad.addColorStop(0, '#0d1118');
    bgGrad.addColorStop(1, '#080b11');
    ctx.fillStyle = bgGrad;
    ctx.fillRect(0, 0, W, H);

    // 右侧 dB 刻度槽微暗背景与分隔线
    ctx.fillStyle = 'rgba(255, 255, 255, 0.02)';
    ctx.fillRect(plotW, 0, EQ_PAD_R, H);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(plotW) + 0.5, 0);
    ctx.lineTo(Math.round(plotW) + 0.5, H - padB);
    ctx.stroke();

    const freqMarks = [30, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 16000];
    ctx.font = '9.5px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    for (const hz of freqMarks) {
      const x = Math.round(normXOfHz(hz) * plotW) + 0.5;
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
      ctx.beginPath();
      ctx.moveTo(x, padT);
      ctx.lineTo(x, H - padB);
      ctx.stroke();
      ctx.fillStyle = 'rgba(180, 198, 224, 0.52)';
      const lbl = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      const tw = ctx.measureText(lbl).width;
      ctx.fillText(lbl, Math.max(3, Math.min(plotW - tw - 3, x - tw / 2)), H - padB / 2);
    }

    // 水平 dB 网格线 + 右侧 dB 刻度文字（+18 / +12 / +6 / 0 / -6 / -12 / -18 dB）
    ctx.textAlign = 'right';
    for (const db of [18, 12, 6, 0, -6, -12, -18]) {
      const y = Math.round(padT + ((EQ_DB_SPAN - db) / (2 * EQ_DB_SPAN)) * plotH) + 0.5;
      ctx.strokeStyle = db === 0 ? 'rgba(255, 255, 255, 0.20)' : 'rgba(255, 255, 255, 0.055)';
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(plotW, y);
      ctx.stroke();
      ctx.fillStyle = db === 0 ? 'rgba(226, 232, 240, 0.78)' : 'rgba(148, 163, 184, 0.58)';
      const txt = db > 0 ? `+${db}` : String(db);
      ctx.fillText(txt, W - 5, y);
    }
    ctx.fillStyle = 'rgba(148, 163, 184, 0.45)';
    ctx.fillText('dB', W - 5, H - padB / 2);
    ctx.textAlign = 'left';

    // 2) 实时 FFT 频谱背景填充（播放时自动跃动）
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

    // 3) 真实 5 段合成 EQ 响应曲线（裁切在 plotW 左侧，不越过 dB 标尺）
    const fx = getFx();
    const sr = (analyser && analyser.context && analyser.context.sampleRate) || 48000;
    const dbs = evalEqResponseDb(fx, curveFreqs, sr);
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, H - padB + 1);
    ctx.clip();

    ctx.beginPath();
    ctx.moveTo(0, midY);
    for (let i = 0; i < CURVE_PTS; i++) {
      const x = (i / (CURVE_PTS - 1)) * plotW;
      const db = Math.max(-EQ_DB_SPAN, Math.min(EQ_DB_SPAN, dbs[i]));
      const y = padT + ((EQ_DB_SPAN - db) / (2 * EQ_DB_SPAN)) * plotH;
      ctx.lineTo(x, y);
    }
    ctx.lineTo(plotW, midY);
    ctx.closePath();
    const fillGrad = ctx.createLinearGradient(0, padT, 0, H - padB);
    fillGrad.addColorStop(0, fx.enabled ? 'rgba(251, 191, 36, 0.24)' : 'rgba(148, 163, 184, 0.10)');
    fillGrad.addColorStop(0.5, 'rgba(251, 191, 36, 0.03)');
    fillGrad.addColorStop(1, fx.enabled ? 'rgba(56, 189, 248, 0.22)' : 'rgba(148, 163, 184, 0.10)');
    ctx.fillStyle = fillGrad;
    ctx.fill();

    ctx.beginPath();
    for (let i = 0; i < CURVE_PTS; i++) {
      const x = (i / (CURVE_PTS - 1)) * plotW;
      const db = Math.max(-EQ_DB_SPAN, Math.min(EQ_DB_SPAN, dbs[i]));
      const y = padT + ((EQ_DB_SPAN - db) / (2 * EQ_DB_SPAN)) * plotH;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = fx.enabled ? '#fbbf24' : 'rgba(148, 163, 184, 0.55)';
    ctx.lineWidth = 2.1;
    ctx.stroke();

    // 4) 5 个彩色可拖节点
    for (const b of EQ_BANDS) {
      const c = bandCoords(b, fx, W, H);
      const isAct = b.id === inspectedBandId || b.id === dragBand?.id;
      const isHov = b.id === hoverBandId;
      const rad = isAct ? 8 : (isHov ? 7 : 6);

      if (isAct || isHov) {
        ctx.beginPath();
        ctx.arc(c.x, c.y, rad + 5, 0, Math.PI * 2);
        ctx.fillStyle = b.color + '33';
        ctx.fill();
      }
      ctx.beginPath();
      ctx.arc(c.x, c.y, rad, 0, Math.PI * 2);
      ctx.fillStyle = '#0c1018';
      ctx.fill();
      ctx.lineWidth = isAct ? 2.5 : 2;
      ctx.strokeStyle = b.color;
      ctx.stroke();

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 8.5px system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(EQ_BANDS.indexOf(b) + 1), c.x, c.y + 0.5);
    }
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
    const pad = 8;
    const pw = W - pad * 2;
    const ph = H - pad * 2;

    ctx.fillStyle = '#0b0f16';
    ctx.fillRect(0, 0, W, H);

    ctx.strokeStyle = 'rgba(255, 255, 255, 0.08)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(pad, H - pad);
    ctx.lineTo(W - pad, pad);
    ctx.stroke();

    // 修复 compThreshold = 0 dB 时 `|| -24` 误回落的 falsy bug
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
    ctx.strokeStyle = fx.compOn && fx.enabled ? '#38bdf8' : 'rgba(148, 163, 184, 0.45)';
    ctx.lineWidth = 2;
    ctx.stroke();

    const tx = pad + ((thresh + 60) / 60) * pw;
    const ty = H - pad - ((thresh + 60) / 60) * ph;
    ctx.beginPath();
    ctx.arc(tx, ty, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = fx.compOn ? '#fbbf24' : '#64748b';
    ctx.fill();

    const red = (fx.compOn && fx.enabled && isPlaying() && typeof getCompReduction === 'function')
      ? Math.max(0, -(Number(getCompReduction()) || 0))
      : 0;
    if (grBarFill) grBarFill.style.height = `${Math.min(100, (red / 24) * 100).toFixed(1)}%`;
    if (grValEl) grValEl.textContent = red > 0.1 ? `-${red.toFixed(1)} dB` : '0.0 dB';
  }

  // EQ 交互：点击节点展开 Pro-Q 3 旋钮 / 拖拽节点 / 点空白收起 / 滚轮调 Q / 双击复位
  if (eqCanvas) {
    const findHitBand = (clientX, clientY) => {
      const r = eqCanvas.getBoundingClientRect();
      const mx = clientX - r.left;
      const my = clientY - r.top;
      const fx = getFx();
      let best = null;
      let bestD = 18;
      for (const b of EQ_BANDS) {
        const c = bandCoords(b, fx, r.width, r.height);
        const d = Math.hypot(mx - c.x, my - c.y);
        if (d < bestD) { bestD = d; best = b; }
      }
      return best;
    };

    eqCanvas.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const hit = findHitBand(e.clientX, e.clientY);
      if (!hit) {
        // 点空白处自动收起 3 旋钮精调栏（Pro-Q 3 手感）
        if (inspectedBandId !== null) {
          inspectedBandId = null;
          renderBandBar(true);
          drawEqCanvas();
        }
        return;
      }
      e.preventDefault();
      activeBandId = hit.id;
      inspectedBandId = hit.id;
      dragBand = hit;
      dragBeforeSnap = captureSnap();
      renderBandBar(true);
      drawEqCanvas();

      const onMove = (ev) => {
        if (!dragBand) return;
        const r = eqCanvas.getBoundingClientRect();
        const m = eqMetrics(r.width, r.height);
        const nx = Math.max(0, Math.min(1, (ev.clientX - r.left) / Math.max(1, m.plotW)));
        const hz = Math.max(dragBand.minHz, Math.min(dragBand.maxHz, Math.round(hzOfNormX(nx))));
        const patch = { [dragBand.freqKey]: hz, enabled: true };
        if (dragBand.kind === 'peak') {
          const ny = Math.max(0, Math.min(1, (ev.clientY - r.top - m.padT) / m.plotH));
          const db = Math.round((EQ_DB_SPAN - ny * 2 * EQ_DB_SPAN) * 2) / 2;
          patch[dragBand.gainKey] = Math.max(-EQ_DB_SPAN, Math.min(EQ_DB_SPAN, db));
        }
        applyFxLive(patch);
        renderBandBar(false);
        drawEqCanvas();
      };
      const onDone = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onDone);
        window.removeEventListener('pointercancel', onDone);
        if (dragBand) {
          const b = dragBand;
          dragBand = null;
          commitFxPatch({}, dragBeforeSnap, `调整 EQ (${b.name})`);
          dragBeforeSnap = null;
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onDone);
      window.addEventListener('pointercancel', onDone);
    });

    eqCanvas.addEventListener('pointermove', (e) => {
      if (dragBand) return;
      const hit = findHitBand(e.clientX, e.clientY);
      const nextId = hit ? hit.id : null;
      eqCanvas.style.cursor = hit ? 'grab' : 'crosshair';
      if (nextId !== hoverBandId) {
        hoverBandId = nextId;
        drawEqCanvas();
      }
    });

    eqCanvas.addEventListener('wheel', (e) => {
      const hit = findHitBand(e.clientX, e.clientY) || EQ_BANDS.find((x) => x.id === (inspectedBandId || activeBandId));
      if (!hit || hit.kind !== 'peak') return;
      e.preventDefault();
      activeBandId = hit.id;
      inspectedBandId = hit.id;
      const before = captureSnap();
      const fx = getFx();
      const curQ = Number(fx[hit.qKey]) || 1;
      const nextQ = Math.max(0.25, Math.min(8, Number((curQ + (e.deltaY < 0 ? 0.15 : -0.15)).toFixed(2))));
      commitFxPatch({ [hit.qKey]: nextQ, enabled: true }, before, `调整 EQ Q (${hit.name})`);
      renderBandBar(false);
      drawEqCanvas();
    }, { passive: false });

    eqCanvas.addEventListener('dblclick', (e) => {
      const hit = findHitBand(e.clientX, e.clientY);
      if (!hit) return;
      e.preventDefault();
      const before = captureSnap();
      const patch = { [hit.freqKey]: hit.defFreq };
      if (hit.kind === 'peak') {
        patch[hit.gainKey] = hit.defGain;
        patch[hit.qKey] = hit.defQ;
      }
      commitFxPatch(patch, before, `重置 EQ (${hit.name})`);
      renderBandBar(false);
      drawEqCanvas();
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
      if (id) activeBandId = id;
      renderBandBar(true);
      drawEqCanvas();
    }
  };
}
