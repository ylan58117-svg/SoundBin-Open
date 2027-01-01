'use strict';

/* ==========================================================================
   studio-enhancements.js — 2.2.0 组合式高级筛选、列/信息栏定制与智能前缀重定位
   ========================================================================== */

import { tr } from './i18n.js';

export const DEFAULT_ADV_FILTER = Object.freeze({
  durPreset: '',
  durMin: '',
  durMax: '',
  channels: '',
  sampleRate: '',
  bitDepth: '',
  format: '',
  rating: '',
  ucsCat: ''
});

export function normalizeAdvFilter(raw) {
  const f = raw && typeof raw === 'object' ? raw : {};
  return {
    durPreset: String(f.durPreset || ''),
    durMin: f.durMin === '' || f.durMin == null ? '' : String(f.durMin),
    durMax: f.durMax === '' || f.durMax == null ? '' : String(f.durMax),
    channels: String(f.channels || ''),
    sampleRate: String(f.sampleRate || ''),
    bitDepth: String(f.bitDepth || ''),
    format: String(f.format || '').toUpperCase(),
    rating: String(f.rating || ''),
    ucsCat: String(f.ucsCat || '').toUpperCase()
  };
}

export function countActiveAdvFilters(f) {
  if (!f) return 0;
  let n = 0;
  if (f.durPreset && (f.durPreset !== 'custom' || f.durMin !== '' || f.durMax !== '')) n++;
  if (f.channels) n++;
  if (f.sampleRate) n++;
  if (f.bitDepth) n++;
  if (f.format) n++;
  if (f.rating) n++;
  if (f.ucsCat) n++;
  return n;
}

export function resolveDurationRange(f) {
  if (!f || !f.durPreset) return null;
  if (f.durPreset === '0-2') return { min: 0, max: 2 };
  if (f.durPreset === '2-10') return { min: 2, max: 10 };
  if (f.durPreset === '10-60') return { min: 10, max: 60 };
  if (f.durPreset === '60-') return { min: 60, max: Infinity };
  if (f.durPreset === 'custom') {
    const lo = f.durMin !== '' && Number.isFinite(Number(f.durMin)) ? Number(f.durMin) : 0;
    const hi = f.durMax !== '' && Number.isFinite(Number(f.durMax)) ? Number(f.durMax) : Infinity;
    if (f.durMin === '' && f.durMax === '') return null;
    return { min: Math.max(0, lo), max: hi };
  }
  return null;
}

export function matchAdvFilter(it, f, extOfFn) {
  if (!it || !f) return true;
  const m = it.meta || {};
  const durRange = resolveDurationRange(f);
  if (durRange) {
    const d = Number(m.duration);
    if (!Number.isFinite(d) || d <= 0) return false;
    if (d < durRange.min || d > durRange.max) return false;
  }
  if (f.channels) {
    const ch = Number(m.channels) || 0;
    if (f.channels === '1' && ch !== 1) return false;
    if (f.channels === '2' && ch !== 2) return false;
    if (f.channels === '3+' && ch < 3) return false;
  }
  if (f.sampleRate) {
    const sr = Number(m.sampleRate) || 0;
    if (f.sampleRate === '44100' && sr !== 44100) return false;
    if (f.sampleRate === '48000' && sr !== 48000) return false;
    if (f.sampleRate === '96000+' && sr < 96000) return false;
  }
  if (f.bitDepth) {
    const bd = Number(m.bitDepth) || 0;
    if (bd !== Number(f.bitDepth)) return false;
  }
  if (f.format) {
    const ext = (typeof extOfFn === 'function' ? extOfFn(it.name) : '').toUpperCase();
    const cont = String(m.container || '').toUpperCase();
    if (ext !== f.format && cont !== f.format) return false;
  }
  if (f.rating) {
    const r = Number(it.rating) || 0;
    if (f.rating === '5' && r < 5) return false;
    if (f.rating === '4+' && r < 4) return false;
    if (f.rating === '3+' && r < 3) return false;
    if (f.rating === '1+' && r < 1) return false;
    if (f.rating === '0' && r > 0) return false;
  }
  if (f.ucsCat) {
    const want = String(f.ucsCat).toUpperCase();
    const tags = Array.isArray(it.ucsTags) ? it.ucsTags : null;
    if (tags && tags.includes(want)) {
      /* 命中三层离线预打标索引 */
    } else {
      const u = String(it.ucs?.category || it.ucs?.catShort || it.ucsCatId || '').toUpperCase();
      if (!u || !u.startsWith(want)) return false;
    }
  }
  return true;
}

export function describeAdvFilter(f) {
  if (!f) return [];
  const bits = [];
  if (f.durPreset === '0-2') bits.push('≤2s');
  else if (f.durPreset === '2-10') bits.push('2–10s');
  else if (f.durPreset === '10-60') bits.push('10–60s');
  else if (f.durPreset === '60-') bits.push('>60s');
  else if (f.durPreset === 'custom' && (f.durMin !== '' || f.durMax !== '')) {
    bits.push(`${f.durMin || '0'}–${f.durMax || '∞'}s`);
  }
  if (f.channels === '1') bits.push(tr('单声道'));
  else if (f.channels === '2') bits.push(tr('立体声'));
  else if (f.channels === '3+') bits.push(tr('多声道'));
  if (f.sampleRate === '44100') bits.push('44.1kHz');
  else if (f.sampleRate === '48000') bits.push('48kHz');
  else if (f.sampleRate === '96000+') bits.push('≥96kHz');
  if (f.bitDepth) bits.push(`${f.bitDepth}bit`);
  if (f.format) bits.push(f.format);
  if (f.rating === '5') bits.push('5★');
  else if (f.rating === '4+') bits.push('≥4★');
  else if (f.rating === '3+') bits.push('≥3★');
  else if (f.rating === '1+') bits.push(tr('已评分'));
  else if (f.rating === '0') bits.push(tr('未评分'));
  if (f.ucsCat) bits.push(`UCS:${f.ucsCat}`);
  return bits;
}

/** 从自然语言需求里自动提取显式技术参数（如“2秒以内、单声道、48kHz”） */
export function extractTechConstraintsFromText(text) {
  const s = String(text || '');
  const out = {};
  const maxDur = s.match(/(\d+(?:\.\d+)?)\s*(?:秒|초|sec(?:ond)?s?|s)\s*(?:以内|以下|内|短于|未満|이하)/i)
    || s.match(/(?:小于|不超过|under|below|less\s+than|max|shorter\s+than|≤|<=|<)\s*(\d+(?:\.\d+)?)\s*(?:秒|초|sec(?:ond)?s?|s)\b/i);
  const minDur = s.match(/(\d+(?:\.\d+)?)\s*(?:秒|초|sec(?:ond)?s?|s)\s*(?:以上|长于|이상)/i)
    || s.match(/(?:大于|超过|over|above|more\s+than|longer\s+than|at\s+least|≥|>=|>)\s*(\d+(?:\.\d+)?)\s*(?:秒|초|sec(?:ond)?s?|s)\b/i);
  if (maxDur || minDur) {
    out.durPreset = 'custom';
    out.durMin = minDur ? minDur[1] : '';
    out.durMax = maxDur ? maxDur[1] : '';
  }
  if (/(单声道|單聲道|モノラル|모노|\bmono\b)/i.test(s)) out.channels = '1';
  else if (/(立体声|立體聲|ステレオ|스테레오|\bstereo\b)/i.test(s)) out.channels = '2';
  else if (/(多声道|多聲道|マルチチャンネル|멀티채널|5\.1|7\.1|环绕声|surround)/i.test(s)) out.channels = '3+';

  if (/(96\s*k(?:hz)?|192\s*k(?:hz)?|高采样)/i.test(s)) out.sampleRate = '96000+';
  else if (/(48\s*k(?:hz)?|48000)/i.test(s)) out.sampleRate = '48000';
  else if (/(44\.1\s*k(?:hz)?|44100)/i.test(s)) out.sampleRate = '44100';

  if (/(32\s*bit|32位)/i.test(s)) out.bitDepth = '32';
  else if (/(24\s*bit|24位)/i.test(s)) out.bitDepth = '24';
  else if (/(16\s*bit|16位)/i.test(s)) out.bitDepth = '16';

  const fmt = s.match(/\b(wav|flac|mp3|aiff|ogg|m4a)\b/i);
  if (fmt) out.format = fmt[1].toUpperCase();
  return out;
}

export const LIST_COL_DEFS = [
  { key: 'idx', label: '#', min: 24, def: '28px', lock: true },
  { key: 'art', label: '封面', min: 24, def: '28px', lock: true },
  { key: 'name', label: '名称', min: 80, def: 'minmax(112px, 2.3fr)', lock: true },
  { key: 'desc', label: '描述', min: 40, def: 'minmax(44px, 0.9fr)' },
  { key: 'rating', label: '评分', min: 62, def: '68px' },
  { key: 'dur', label: '时长', min: 58, def: '68px' },
  { key: 'fmt', label: '格式', min: 34, def: '38px' },
  { key: 'sr', label: '采样率', min: 42, def: '48px' },
  { key: 'bd', label: '位深', min: 30, def: '34px' },
  { key: 'ch', label: '声道', min: 32, def: '38px' },
  { key: 'size', label: '大小', min: 62, def: '70px' },
  { key: 'path', label: '路径', min: 44, def: 'minmax(44px, 0.9fr)' }
];

export const INFO_SECTION_DEFS = [
  { key: 'cover', label: '封面图' },
  { key: 'rating', label: '评分与备注' },
  { key: 'ucs', label: 'UCS 快捷归类' },
  { key: 'meta', label: '制作元数据' },
  { key: 'file', label: '文件属性' },
  { key: 'lineage', label: '派生来源' },
  { key: 'tech', label: '技术参数' },
  { key: 'loudness', label: '响度与频谱图' },
  { key: 'rawTags', label: '原始标签块' }
];

function normPath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '');
}

/**
 * 智能整库重定位规划器（2.2.0）：
 * 1) 优先按相对子路径后缀（保留原始子目录结构，避免同名文件错配）与最长公共根前缀映射；
 * 2) 若文件夹扁平化或重组，再退回“同名 + 同大小”与“唯一同名”兜底。
 */
export function planSmartRelink(missingList, scannedFiles, newRoots) {
  const roots = (Array.isArray(newRoots) ? newRoots : [newRoots])
    .filter((r) => typeof r === 'string' && r)
    .map((r) => normPath(r).toLowerCase())
    .sort((a, b) => b.length - a.length);
  const byRel = new Map();        // lowercase relative path -> { path, size, normLow }
  const byParentName = new Map(); // "parent/name" -> [{ path, size, normLow }]
  const byNameSize = new Map();   // "name|size" -> [{ path, size, normLow }]
  const byName = new Map();       // lowercase filename -> [{ path, size, normLow }]

  for (const f of (scannedFiles || [])) {
    if (!f || !f.path) continue;
    const np = normPath(f.path);
    const low = np.toLowerCase();
    const rec = { path: f.path, size: Number(f.size) || 0, normLow: low };
    for (const rootLow of roots) {
      if (low.startsWith(rootLow + '/')) {
        const rel = low.slice(rootLow.length + 1);
        if (rel && !byRel.has(rel)) byRel.set(rel, rec);
        break;
      }
    }
    const segs = low.split('/');
    const nm = String(f.name || segs[segs.length - 1] || '').toLowerCase();
    if (!nm) continue;
    if (!byName.has(nm)) byName.set(nm, []);
    byName.get(nm).push(rec);
    if (segs.length >= 2) {
      const pk = segs[segs.length - 2] + '/' + nm;
      if (!byParentName.has(pk)) byParentName.set(pk, []);
      byParentName.get(pk).push(rec);
    }
    if (rec.size > 0) {
      const sk = nm + '|' + rec.size;
      if (!byNameSize.has(sk)) byNameSize.set(sk, []);
      byNameSize.get(sk).push(rec);
    }
  }

  // 第一遍：按完整相对路径后缀从最深到最浅逐级匹配，带 usedTo 唯一性保护与真实大小校验
  const prefixVotes = new Map();
  const pairs = [];
  const matchedSet = new Set();
  const usedTo = new Set();
  let byPrefixCount = 0;
  let nameOnlyCount = 0;

  for (const it of (missingList || [])) {
    const oldLow = normPath(it.path).toLowerCase();
    const parts = oldLow.split('/');
    const wantSize = Number(it.size) || 0;
    for (let k = 1; k < parts.length; k++) {
      const suffix = parts.slice(k).join('/');
      const hit = byRel.get(suffix);
      if (hit && !usedTo.has(hit.normLow) && (!wantSize || !hit.size || hit.size === wantSize)) {
        const oldPrefix = parts.slice(0, k).join('/');
        if (oldPrefix) prefixVotes.set(oldPrefix, (prefixVotes.get(oldPrefix) || 0) + 1);
        pairs.push({ it, to: hit.path, via: 'prefix' });
        matchedSet.add(it);
        usedTo.add(hit.normLow);
        byPrefixCount++;
        break;
      }
    }
  }

  // 第二遍：未命中的按“父目录+文件名”或“同名+同大小”O(1) 桶兜底
  for (const it of (missingList || [])) {
    if (matchedSet.has(it)) continue;
    const nm = String(it.name || '').toLowerCase();
    if (!nm) continue;
    const wantSize = Number(it.size) || 0;
    const oldParts = normPath(it.path).toLowerCase().split('/');
    const parentName = oldParts.length >= 2 ? oldParts[oldParts.length - 2] : '';
    let pick = null;
    if (parentName) {
      const pList = byParentName.get(parentName + '/' + nm);
      if (pList) {
        pick = (wantSize ? pList.find((c) => !usedTo.has(c.normLow) && c.size === wantSize) : null)
          || pList.find((c) => !usedTo.has(c.normLow));
      }
    }
    if (!pick && wantSize > 0) {
      const sList = byNameSize.get(nm + '|' + wantSize);
      if (sList) pick = sList.find((c) => !usedTo.has(c.normLow));
    }
    if (!pick) {
      const cands = byName.get(nm);
      if (cands) {
        const avail = cands.filter((c) => !usedTo.has(c.normLow));
        if (avail.length === 1) pick = avail[0];
        else if (wantSize > 0) pick = avail.find((c) => c.size === wantSize) || null;
      }
    }
    if (!pick) continue;
    if (wantSize && pick.size && pick.size !== wantSize) nameOnlyCount++;
    pairs.push({ it, to: pick.path, via: 'fallback' });
    matchedSet.add(it);
    usedTo.add(pick.normLow);
  }

  let topOldPrefix = '';
  let topVotes = 0;
  for (const [k, v] of prefixVotes.entries()) {
    if (v > topVotes) { topVotes = v; topOldPrefix = k; }
  }
  return { pairs, byPrefixCount, nameOnlyCount, topOldPrefix };
}
