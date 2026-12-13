'use strict';

/* ==========================================================================
   xy-rack.js — 3.5.0 Symmetric Multi-Panel XY Control Rack (1–4 Panels)
   Every slot (primary + up to 3 extra) shares identical dimensions, custom
   dark preset picker, 4-edge axes, 4-corner labels, live tracking crosshairs,
   real-time readouts, and strict pointer-event isolation from window dragging.
   ========================================================================== */

import { xyClamp01, xyPanOf, xyDbOf } from './xy-config.js';
import { tr } from './i18n.js';

const EXTRA_PRESET_ORDER = ['filter', 'reverb', 'delay', 'texture', 'pan', 'comp', 'distance', 'mod', 'lofi', 'ring', 'eq'];
const MAX_EXTRA_PADS = 3; // Primary slot + up to 3 extra slots = 4 simultaneous XY panels

export function initXyMultiRack({
  XY_PRESETS,
  getState,
  getPrimaryPreset,
  applyFxPatch,
  applyPanGain,
  flushImpulse,
  captureSnap,
  recordUndo,
  markUsed,
  onAnyChange
}) {
  const host = document.getElementById('xyMultiHost');
  const addBtn = document.getElementById('xyAddPanelBtn');
  const xyRoot = document.getElementById('xyPad');
  const titleEl = document.getElementById('xyRackTitle');
  if (!host || !addBtn || !xyRoot) {
    return { syncAll: () => {}, count: () => 0, clear: () => {}, clampToViewport: () => {} };
  }

  const pads = [];
  let seq = 1;

  function closeAllSlotMenus(exceptPad = null) {
    for (const p of pads) {
      if (p !== exceptPad && p.menu) {
        p.menu.classList.add('hidden');
        if (p.pickerBtn) p.pickerBtn.setAttribute('aria-expanded', 'false');
      }
    }
  }

  document.addEventListener('pointerdown', (e) => {
    if (!e.target.closest('.xy-extra-picker')) closeAllSlotMenus(null);
  });

  function pickNextPreset() {
    const used = new Set([getPrimaryPreset(), ...pads.map((p) => p.preset)]);
    for (const id of EXTRA_PRESET_ORDER) {
      if (XY_PRESETS[id] && !used.has(id)) return id;
    }
    return 'filter';
  }

  function clampToViewport() {
    if (!xyRoot || xyRoot.classList.contains('hidden')) return;
    const pad = 12;
    const waveEl = document.getElementById('wavePanel');
    const waveTop = waveEl ? waveEl.getBoundingClientRect().top : (window.innerHeight - 260);
    const r = xyRoot.getBoundingClientRect();
    const w = Math.max(200, Math.round(r.width || xyRoot.offsetWidth || 240));
    const h = Math.max(200, Math.round(r.height || xyRoot.offsetHeight || 260));
    const maxLeft = Math.max(pad, window.innerWidth - w - pad);
    const maxTop = Math.max(46, Math.min(window.innerHeight - h - pad, Math.round(waveTop - h - 10)));
    const curLeft = Number.isFinite(parseFloat(xyRoot.style.left)) ? parseFloat(xyRoot.style.left) : Math.round(r.left);
    const curTop = Number.isFinite(parseFloat(xyRoot.style.top)) ? parseFloat(xyRoot.style.top) : Math.round(r.top);
    const nextLeft = Math.max(pad, Math.min(maxLeft, Math.round(curLeft)));
    const nextTop = Math.max(46, Math.min(maxTop, Math.round(curTop)));
    xyRoot.style.left = `${nextLeft}px`;
    xyRoot.style.top = `${nextTop}px`;
    xyRoot.style.right = 'auto';
    xyRoot.style.bottom = 'auto';
  }

  function updateLayoutClass() {
    const total = 1 + pads.length;
    xyRoot.classList.toggle('xy-multi-on', pads.length > 0);
    xyRoot.dataset.xyCount = String(total);
    host.classList.toggle('hidden', pads.length === 0);
    addBtn.disabled = pads.length >= MAX_EXTRA_PADS;
    addBtn.title = pads.length >= MAX_EXTRA_PADS
      ? tr('最多同屏联控 4 个 XY 面板')
      : tr(`添加联控面板（当前 ${total}/4，同时调节多组效果器）`);
    if (titleEl) {
      titleEl.textContent = pads.length > 0
        ? `${tr('XY 联控')} · ${total}/4`
        : 'XY Control';
    }
    requestAnimationFrame(() => clampToViewport());
  }

  function renderPadFromState(pad) {
    const st = getState();
    const def = XY_PRESETS[pad.preset] || XY_PRESETS.filter;
    const pos = def.pos(st);
    const px = xyClamp01(pos.x);
    const py = xyClamp01(pos.y);

    // 同步主面板同款边缘安全内边距，避免光点在极值时裁切或压字
    const gw = pad.grid.clientWidth || 216;
    const gh = pad.grid.clientHeight || 196;
    const half = (pad.dot.offsetWidth || 14) / 2;
    const ix = Math.min(0.28, Math.max(half + 4, 18) / gw);
    const iy = Math.min(0.28, Math.max(half + 4, 20) / gh);
    const leftPct = `${((ix + px * (1 - 2 * ix)) * 100).toFixed(2)}%`;
    const topPct = `${((iy + (1 - py) * (1 - 2 * iy)) * 100).toFixed(2)}%`;

    pad.dot.style.left = leftPct;
    pad.dot.style.top = topPct;
    pad.dot.classList.add('on');
    pad.cx.style.left = leftPct;
    pad.cx.classList.add('on');
    pad.cy.style.top = topPct;
    pad.cy.classList.add('on');

    const rd = typeof def.readout === 'function' ? def.readout(px, py) : ['', ''];
    const rx = Array.isArray(rd) ? (rd[0] || '') : (rd && rd.x ? rd.x : '');
    const ry = Array.isArray(rd) ? (rd[1] || '') : (rd && rd.y ? rd.y : '');
    pad.readX.textContent = tr(rx);
    pad.readY.textContent = tr(ry);
  }

  function addPad(presetId) {
    if (pads.length >= MAX_EXTRA_PADS) return null;
    const pid = (presetId && XY_PRESETS[presetId]) ? presetId : pickNextPreset();
    const id = seq++;

    const card = document.createElement('div');
    card.className = 'xy-extra-card xy-slot-card';
    card.dataset.padId = String(id);
    card.dataset.preset = pid;

    const head = document.createElement('div');
    head.className = 'xy-slot-head xy-extra-head';

    // 统一暗色自定义预设下拉选择器（与 Slot 1 视觉与交互 100% 对齐）
    const picker = document.createElement('div');
    picker.className = 'xy-picker xy-extra-picker';

    const pickerBtn = document.createElement('button');
    pickerBtn.type = 'button';
    pickerBtn.className = 'xy-select xy-select-btn xy-extra-sel-btn';
    pickerBtn.setAttribute('aria-haspopup', 'listbox');
    pickerBtn.setAttribute('aria-expanded', 'false');
    const pickerLabel = document.createElement('span');
    pickerLabel.className = 'xy-select-label';
    const caret = document.createElement('span');
    caret.className = 'xy-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.textContent = '▾';
    pickerBtn.append(pickerLabel, caret);

    const menu = document.createElement('div');
    menu.className = 'xy-menu xy-extra-menu hidden';
    menu.setAttribute('role', 'listbox');

    const menuButtons = new Map();
    const presetKeys = Object.keys(XY_PRESETS).filter((k) => !k.startsWith('scene-'));
    for (const key of presetKeys) {
      const def = XY_PRESETS[key];
      if (!def) continue;
      const itemBtn = document.createElement('button');
      itemBtn.type = 'button';
      itemBtn.className = 'xy-menu-item';
      itemBtn.dataset.xyPreset = key;
      itemBtn.setAttribute('role', 'option');
      itemBtn.textContent = tr(def.label);
      itemBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
      itemBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        selectPreset(key);
        menu.classList.add('hidden');
        pickerBtn.setAttribute('aria-expanded', 'false');
      });
      menu.appendChild(itemBtn);
      menuButtons.set(key, itemBtn);
    }

    pickerBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
    pickerBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const willOpen = menu.classList.contains('hidden');
      closeAllSlotMenus(pad);
      menu.classList.toggle('hidden', !willOpen);
      pickerBtn.setAttribute('aria-expanded', willOpen ? 'true' : 'false');
    });

    picker.append(pickerBtn, menu);

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'xy-extra-close';
    closeBtn.textContent = '×';
    closeBtn.title = tr('移除此联控面板（效果保留）');
    closeBtn.addEventListener('pointerdown', (e) => e.stopPropagation());

    head.append(picker, closeBtn);

    const grid = document.createElement('div');
    grid.className = 'xy-grid xy-extra-grid';
    grid.innerHTML =
      '<span class="xy-cross-x" aria-hidden="true"></span>' +
      '<span class="xy-cross-y" aria-hidden="true"></span>' +
      '<span class="xy-corner tl"></span>' +
      '<span class="xy-corner tr"></span>' +
      '<span class="xy-corner bl"></span>' +
      '<span class="xy-corner br"></span>' +
      '<span class="xy-edge top"></span>' +
      '<span class="xy-edge right"></span>' +
      '<span class="xy-edge bottom"></span>' +
      '<span class="xy-edge left"></span>' +
      '<span class="xy-dot"></span>';

    const cx = grid.querySelector('.xy-cross-x');
    const cy = grid.querySelector('.xy-cross-y');
    const cTl = grid.querySelector('.xy-corner.tl');
    const cTr = grid.querySelector('.xy-corner.tr');
    const cBl = grid.querySelector('.xy-corner.bl');
    const cBr = grid.querySelector('.xy-corner.br');
    const edgeTop = grid.querySelector('.xy-edge.top');
    const edgeRight = grid.querySelector('.xy-edge.right');
    const edgeBottom = grid.querySelector('.xy-edge.bottom');
    const edgeLeft = grid.querySelector('.xy-edge.left');
    const dot = grid.querySelector('.xy-dot');

    const readout = document.createElement('div');
    readout.className = 'xy-readout xy-extra-readout';
    const readX = document.createElement('span');
    readX.className = 'xy-axis xy-axis-x';
    const readY = document.createElement('span');
    readY.className = 'xy-axis xy-axis-y';
    readout.append(readX, readY);

    card.append(head, grid, readout);
    host.appendChild(card);

    const pad = {
      id, preset: pid, card, pickerBtn, pickerLabel, menu, menuButtons,
      grid, cx, cy, cTl, cTr, cBl, cBr, edgeTop, edgeRight, edgeBottom, edgeLeft,
      dot, readX, readY
    };

    const syncLabels = () => {
      const def = XY_PRESETS[pad.preset] || XY_PRESETS.filter;
      card.dataset.preset = pad.preset;
      pickerLabel.textContent = tr(def.label || pad.preset);
      for (const [k, btn] of menuButtons) {
        btn.classList.toggle('active', k === pad.preset);
      }
      const ax = typeof def.axes === 'function' ? def.axes() : null;
      if (ax) {
        edgeTop.textContent = ax.yMax ? `↑ ${tr(ax.yMax)}` : '';
        edgeBottom.textContent = ax.yMin ? `↓ ${tr(ax.yMin)}` : '';
        edgeLeft.textContent = ax.xMin ? `← ${tr(ax.xMin)}` : '';
        edgeRight.textContent = ax.xMax ? `${tr(ax.xMax)} →` : '';
      } else {
        edgeTop.textContent = 'Y+';
        edgeBottom.textContent = 'Y-';
        edgeLeft.textContent = 'X-';
        edgeRight.textContent = 'X+';
      }
      const cn = typeof def.corners === 'function' ? def.corners() : null;
      if (Array.isArray(cn) && cn.length >= 4) {
        cTl.textContent = tr(cn[0] || '');
        cTr.textContent = tr(cn[1] || '');
        cBl.textContent = tr(cn[2] || '');
        cBr.textContent = tr(cn[3] || '');
      } else {
        cTl.textContent = ''; cTr.textContent = ''; cBl.textContent = ''; cBr.textContent = '';
      }
    };

    const selectPreset = (nextKey) => {
      if (!XY_PRESETS[nextKey]) return;
      pad.preset = nextKey;
      syncLabels();
      renderPadFromState(pad);
    };

    syncLabels();

    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const idx = pads.indexOf(pad);
      if (idx >= 0) pads.splice(idx, 1);
      card.remove();
      updateLayoutClass();
    });

    const applyAtEvent = (ev) => {
      const r = grid.getBoundingClientRect();
      if (!r.width || !r.height) return;
      const x = xyClamp01((ev.clientX - r.left) / r.width);
      const y = xyClamp01(1 - (ev.clientY - r.top) / r.height);
      const def = XY_PRESETS[pad.preset] || XY_PRESETS.filter;
      if (def.tab === 'pan') {
        applyPanGain(xyPanOf(x), Math.round(xyDbOf(y) * 10) / 10);
      } else {
        const patch = def.apply(x, y, getState());
        applyFxPatch(patch, true);
      }
      markUsed(true);
      syncAll();
      if (typeof onAnyChange === 'function') onAnyChange();
    };

    grid.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      closeAllSlotMenus(null);
      const before = captureSnap();
      if (typeof grid.setPointerCapture === 'function') {
        try { grid.setPointerCapture(e.pointerId); } catch { /* ignore */ }
      }
      applyAtEvent(e);
      const onMove = (ev) => applyAtEvent(ev);
      const onDone = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onDone);
        window.removeEventListener('pointercancel', onDone);
        if (typeof flushImpulse === 'function') flushImpulse();
        const def = XY_PRESETS[pad.preset] || XY_PRESETS.filter;
        recordUndo(`XY 联控（${def.label}）`, before);
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onDone);
      window.addEventListener('pointercancel', onDone);
    });

    pads.push(pad);
    updateLayoutClass();
    requestAnimationFrame(() => renderPadFromState(pad));
    return pad;
  }

  function syncAll() {
    for (const p of pads) renderPadFromState(p);
  }

  addBtn.addEventListener('pointerdown', (e) => e.stopPropagation());
  addBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    addPad();
  });

  window.addEventListener('resize', clampToViewport);
  updateLayoutClass();
  return {
    syncAll,
    addPad,
    clampToViewport,
    count: () => pads.length,
    getPads: () => pads.slice(),
    clear: () => {
      while (pads.length) {
        const p = pads.pop();
        p.card.remove();
      }
      updateLayoutClass();
    }
  };
}
