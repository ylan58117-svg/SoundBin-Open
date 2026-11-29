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
  const nBins = bins.length >> 1;
  const scale = db2g(d.gainDb);
  const ampH = Math.max(8, h * 0.44);
  g.fillStyle = col;
  g.globalAlpha = audible ? 0.86 : 0.22;
  for (let px = 0; px < w; px++) {
    const t = (px / w) * totalDur - d.offsetSec;
    if (t < 0 || t > dur) continue;
    const bi = Math.min(nBins - 1, Math.max(0, Math.floor((t / dur) * nBins)));
    const lo = (bins[bi * 2] / 32768) * scale;
    const hi = (bins[bi * 2 + 1] / 32768) * scale;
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
