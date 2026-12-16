'use strict';

import { tr } from './i18n.js';

export const MAX_TRACKS = 6;
export const SLOT_IDS = ['A', 'B', 'C', 'D', 'E', 'F'];
export const SLOT_COLORS = {
  A: { hex: '#38bdf8', stroke: 'rgba(56,189,248,0.92)', fill: 'rgba(56,189,248,0.13)' },
  B: { hex: '#fb923c', stroke: 'rgba(251,146,60,0.92)', fill: 'rgba(251,146,60,0.13)' },
  C: { hex: '#34d399', stroke: 'rgba(52,211,153,0.92)', fill: 'rgba(52,211,153,0.13)' },
  D: { hex: '#c084fc', stroke: 'rgba(192,132,252,0.92)', fill: 'rgba(192,132,252,0.13)' },
  E: { hex: '#f472b6', stroke: 'rgba(244,114,182,0.92)', fill: 'rgba(244,114,182,0.13)' },
  F: { hex: '#facc15', stroke: 'rgba(250,204,21,0.92)', fill: 'rgba(250,204,21,0.13)' }
};

export const db2g = (db) => (db <= -60 ? 0 : Math.pow(10, db / 20));

export function peakDbFromPeaks(peaks) {
  if (!peaks || !peaks.data || !peaks.data.length) return null;
  let max = 0;
  const d = peaks.data;
  for (let i = 1; i < d.length; i += 2) {
    const v = Math.abs(d[i]);
    if (v > max) max = v;
  }
  return max > 0 ? 20 * Math.log10(max / 32767) : null;
}

export function drawWaveLane(g, d, x0, y0, w, h, totalDur, audible, deckDur) {
  const mid = y0 + h / 2;
  const col = (SLOT_COLORS[d.id] || SLOT_COLORS.A).hex;
  g.save();
  g.strokeStyle = 'rgba(148,179,218,0.11)';
  g.beginPath(); g.moveTo(x0, mid); g.lineTo(x0 + w, mid); g.stroke();
  const peaks = d.item && d.item.peaks;
  const dur = deckDur(d);
  if (!peaks || !peaks.data || !peaks.data.length || dur <= 0) {
    g.fillStyle = 'rgba(148,179,218,0.38)';
    g.font = '11px system-ui, sans-serif';
    g.fillText(tr(d.item ? `${d.id}: 正在生成波形…` : `${d.id}: 等待选择素材`), x0 + 10, mid + 4);
    g.restore();
    return;
  }
  const bins = peaks.data;
  const ch = Math.max(1, Number(peaks.channels) || 1);
  const stride = ch * 2;
  const nBins = Math.max(1, Math.min(Number(peaks.bins) || Math.floor(bins.length / stride), Math.floor(bins.length / stride)));
  // Compute gentle visual auto-gain for quiet field recordings + proper min/max window across bins per pixel
  let fileMax = 0;
  const scanStep = Math.max(1, Math.floor(nBins / 1200));
  for (let b = 0; b < nBins; b += scanStep) {
    const base = b * stride;
    for (let c = 0; c < ch; c++) {
      const a0 = Math.abs(bins[base + c * 2]);
      const a1 = Math.abs(bins[base + c * 2 + 1]);
      if (a0 > fileMax) fileMax = a0;
      if (a1 > fileMax) fileMax = a1;
    }
  }
  const peakNorm = fileMax / 32768;
  const autoVis = peakNorm > 0.002 && peakNorm < 0.78 ? Math.min(10, 0.86 / peakNorm) : 1;
  const scale = db2g(d.gainDb) * autoVis;
  const ampH = Math.max(8, h * 0.44);
  g.fillStyle = col;
  g.globalAlpha = audible ? 0.88 : 0.22;
  for (let px = 0; px < w; px++) {
    const t0 = (px / w) * totalDur - d.offsetSec;
    const t1 = ((px + 1) / w) * totalDur - d.offsetSec;
    if (t1 < 0 || t0 > dur) continue;
    const b0 = Math.min(nBins - 1, Math.max(0, Math.floor((Math.max(0, t0) / dur) * nBins)));
    const b1 = Math.min(nBins - 1, Math.max(b0, Math.ceil((Math.min(dur, t1) / dur) * nBins) - 1));
    let loRaw = 32767;
    let hiRaw = -32768;
    const innerStep = Math.max(1, Math.floor((b1 - b0 + 1) / 16));
    for (let b = b0; b <= b1; b += innerStep) {
      const base = b * stride;
      for (let c = 0; c < ch; c++) {
        const v0 = bins[base + c * 2];
        const v1 = bins[base + c * 2 + 1];
        if (v0 < loRaw) loRaw = v0;
        if (v1 > hiRaw) hiRaw = v1;
      }
    }
    if (loRaw > hiRaw) { loRaw = 0; hiRaw = 0; }
    const lo = (loRaw / 32768) * scale;
    const hi = (hiRaw / 32768) * scale;
    const yTop = mid - Math.min(1, Math.max(-1, hi)) * ampH;
    const yBot = mid - Math.min(1, Math.max(-1, lo)) * ampH;
    g.fillRect(x0 + px, yTop, 1, Math.max(1.2, yBot - yTop));
  }
  g.restore();
}

export function drawMultiSpectrum(g, w, h, ctx, list, playing, isAudible) {
  const sr = ctx.sampleRate || 48000;
  const nyq = sr / 2;
  const logMin = Math.log10(24), logMax = Math.log10(Math.min(20000, nyq));
  const steps = Math.min(180, w);
  for (const d of list) {
    if (!d.item || !isAudible(d.id)) continue;
    if (playing) d.analyser.getByteFrequencyData(d.fftBuf);
    const buf = d.fftBuf, n = buf.length;
    const col = SLOT_COLORS[d.id] || SLOT_COLORS.A;
    g.save();
    g.beginPath();
    for (let i = 0; i <= steps; i++) {
      const frac = i / steps;
      const hz = Math.pow(10, logMin + frac * (logMax - logMin));
      const idx = Math.min(n - 1, Math.max(1, Math.round((hz / nyq) * n)));
      const x = frac * w;
      const y = h - (buf[idx] / 255) * (h - 14) - 4;
      if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
    }
    g.strokeStyle = col.stroke; g.lineWidth = 1.5; g.stroke();
    g.lineTo(w, h); g.lineTo(0, h); g.closePath();
    g.fillStyle = col.fill; g.fill();
    g.restore();
  }
}
