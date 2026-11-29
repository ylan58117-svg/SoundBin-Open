'use strict';

/* ==========================================================================
   ucs-engine.js — Official UCS v8.2.1 Bilingual Lookup, Validator & Naming Engine
   ========================================================================== */

import { getLang } from './i18n.js';

let ucsMeta = { version: '8.2.1', source: 'UCS v8.2.1', custom: false, count: 0 };
let ucsEntries = [];
const byId = new Map();
const byIdLower = new Map();
const byShort = new Map();
let searchIndex = [];

export function loadUcsData(table) {
  const list = Array.isArray(table?.entries) ? table.entries : [];
  ucsMeta = {
    version: table?.version || '8.2.1',
    source: table?.source || 'UCS v8.2.1',
    custom: !!table?.custom,
    count: list.length
  };
  ucsEntries = list;
  byId.clear();
  byIdLower.clear();
  byShort.clear();
  searchIndex = [];
  for (const e of list) {
    byId.set(e.id, e);
    byIdLower.set(e.id.toLowerCase(), e);
    const sh = (e.short || '').toUpperCase();
    if (sh) {
      if (!byShort.has(sh)) byShort.set(sh, []);
      byShort.get(sh).push(e);
    }
    const idLo = e.id.toLowerCase();
    const catLo = `${e.cat} ${e.sub} ${e.short}`.toLowerCase();
    const zhLo = `${e.catZh || ''} ${e.subZh || ''} ${e.synZh || ''} ${e.catTw || ''} ${e.subTw || ''} ${e.synTw || ''} ${e.catJa || ''} ${e.subJa || ''} ${e.synJa || ''} ${e.catKo || ''} ${e.subKo || ''} ${e.synKo || ''}`.toLowerCase();
    const synLo = `${e.syn} ${e.exp}`.toLowerCase();
    searchIndex.push({ e, idLo, catLo, zhLo, synLo, full: `${idLo} ${catLo} ${zhLo} ${synLo}` });
  }
  return ucsMeta;
}

export async function initUcsEngine(sb) {
  try {
    const r = await sb.invoke('ucs:table');
    if (r && r.ok && r.table) return loadUcsData(r.table);
  } catch { /* ignore */ }
  return ucsMeta;
}

export function getUcsMeta() { return ucsMeta; }
export function getUcsEntries() { return ucsEntries; }
export function getUcsEntry(catId) {
  if (!catId) return null;
  const s = String(catId).trim();
  return byId.get(s) || byIdLower.get(s.toLowerCase()) || null;
}
export function isValidCatId(catId) { return !!getUcsEntry(catId); }

export function ucsLocalPair(e, lang = getLang()) {
  if (!e) return { cat: '', sub: '' };
  if (lang === 'zh-CN') return { cat: e.catZh || e.cat, sub: e.subZh || e.sub };
  if (lang === 'zh-TW') return { cat: e.catTw || e.catZh || e.cat, sub: e.subTw || e.subZh || e.sub };
  if (lang === 'ja-JP') return { cat: e.catJa || e.cat, sub: e.subJa || e.sub };
  if (lang === 'ko-KR') return { cat: e.catKo || e.cat, sub: e.subKo || e.sub };
  return { cat: e.cat, sub: e.sub };
}

export function formatUcsLabel(e) {
  if (!e) return '';
  const lang = getLang();
  const en = [e.cat, e.sub].filter(Boolean).join(' · ');
  if (lang === 'en-US') return `${e.id} · ${en}`;
  const lp = ucsLocalPair(e, lang);
  const loc = [lp.cat, lp.sub].filter(Boolean).join('/');
  return loc && loc !== `${e.cat}/${e.sub}` ? `${e.id} · ${loc} (${en})` : `${e.id} · ${en}`;
}

export function searchUcs(query, limit = 24) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return ucsEntries.slice(0, limit);
  const toks = q.split(/[\s,，、/|_-]+/).filter(Boolean);
  if (!toks.length) return ucsEntries.slice(0, limit);
  const scored = [];
  for (const row of searchIndex) {
    let sc = 0;
    let hits = 0;
    for (const t of toks) {
      if (row.idLo === t) { sc += 120; hits++; }
      else if (row.idLo.startsWith(t)) { sc += 75; hits++; }
      else if (row.zhLo.includes(t)) { sc += 62; hits++; }
      else if (row.catLo.includes(t)) { sc += 52; hits++; }
      else if (row.synLo.includes(t)) { sc += 26; hits++; }
      else if (row.idLo.includes(t)) { sc += 32; hits++; }
    }
    if (hits === 0) continue;
    if (hits === toks.length && toks.length > 1) sc += 35;
    if (row.e.sub === 'MISC') sc -= 2;
    scored.push({ e: row.e, sc });
  }
  scored.sort((a, b) => b.sc - a.sc || a.e.id.localeCompare(b.e.id));
  return scored.slice(0, limit).map((x) => x.e);
}

export function parseUcsFilename(filename) {
  const base = String(filename || '').replace(/\.[^.]+$/, '').trim();
  if (!base) return null;
  const parts = base.split('_').filter(Boolean);
  if (parts.length < 2) return null;
  // 1) Official UCS v8.2.1: CatID[-UserCat]_FXName[_CreatorID[_SourceID[_UserData]]]
  const headParts = parts[0].split('-');
  const headId = headParts[0];
  const userCat = headParts.length > 1 ? headParts.slice(1).join('-') : '';
  const entry = getUcsEntry(headId);
  if (entry) {
    return {
      catId: entry.id,
      official: true,
      category: entry.cat,
      sub: entry.sub,
      catZh: entry.catZh,
      subZh: entry.subZh,
      catShort: entry.short,
      userCat,
      desc: parts[1] || '',
      fxName: parts[1] || '',
      creator: parts[2] || '',
      source: parts[3] || '',
      num: /^\d{1,4}$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : 0
    };
  }
  // 2) Short-prefix match (e.g., EXPL_Building_01 -> official EXPLMisc)
  const shortHits = byShort.get(headId.toUpperCase());
  if (shortHits && shortHits.length) {
    const subToken = (parts[1] || '').toLowerCase();
    const subMatch = shortHits.find((e) => e.sub.toLowerCase() === subToken || e.sub.toLowerCase().startsWith(subToken))
      || shortHits.find((e) => e.sub === 'MISC') || shortHits[0];
    return {
      catId: subMatch.id,
      official: false,
      category: subMatch.cat,
      sub: subMatch.sub,
      catZh: subMatch.catZh,
      subZh: subMatch.subZh,
      catShort: subMatch.short,
      userCat,
      desc: parts.slice(1).join('_'),
      fxName: parts.slice(1).join(' '),
      creator: '',
      source: '',
      num: /^\d{1,4}$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : 0
    };
  }
  return null;
}

export function suggestUcsForItem(item) {
  if (!item) return null;
  if (item.ucsCatId && isValidCatId(item.ucsCatId)) return getUcsEntry(item.ucsCatId);
  const fromName = parseUcsFilename(item.name);
  if (fromName && fromName.catId) return getUcsEntry(fromName.catId);
  const t = item.meta?.tags || {};
  const bag = [
    t.catId, t.category, t.subCategory, t.genre, t.keywords,
    item.name?.replace(/\.[^.]+$/, ''),
    item.dir ? item.dir.split(/[\\/]/).slice(-2).join(' ') : ''
  ].filter(Boolean).join(' ');
  const cleaned = bag.replace(/[0-9_.()[\]【】\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const hits = searchUcs(cleaned, 3);
  return hits[0] || null;
}

export function expandTermsFromCatIds(catIds, maxTerms = 36) {
  const out = new Set();
  for (const raw of (Array.isArray(catIds) ? catIds : [])) {
    const e = getUcsEntry(raw);
    if (!e) continue;
    out.add(e.id);
    if (e.short && e.short.length >= 3) out.add(e.short);
    if (e.cat) out.add(e.cat.toLowerCase());
    if (e.sub && e.sub !== 'MISC') out.add(e.sub.toLowerCase());
    if (e.catZh) out.add(e.catZh);
    if (e.subZh && e.subZh !== '其它') out.add(e.subZh);
    for (const s of (e.syn || '').split(/[,;]/)) {
      const w = s.trim().toLowerCase();
      if (w.length >= 3 && out.size < maxTerms) out.add(w);
    }
    for (const s of (e.synZh || '').split(/[、,，;；]/)) {
      const w = s.trim();
      if (w.length >= 2 && out.size < maxTerms) out.add(w);
    }
  }
  return [...out].slice(0, maxTerms);
}

export const UCS_TEMPLATES = [
  { id: 'standard', label: '标准 UCS 8.2.1', tpl: '{CatID}_{FXName}_{CreatorID}_{SourceID}' },
  { id: 'usercat', label: '含子类扩展 (UserCat)', tpl: '{CatID}-{SubCategory}_{FXName}_{CreatorID}_{SourceID}' },
  { id: 'indexed', label: '含序号归档', tpl: '{CatID}_{FXName}_{CreatorID}_{SourceID}_{Index}' },
  { id: 'compact', label: '简洁交付', tpl: '{CatID}_{FXName}_{Index}' },
  { id: 'orig', label: '保持原文件名', tpl: '{OrigName}' }
];

function sanitizeUcsSeg(s, allowSpace = false) {
  const re = allowSpace ? /[\\/:*?"<>|_]+/g : /[\\/:*?"<>|_\s]+/g;
  return String(s || '').replace(re, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

export function formatUcsExportName(item, opts = {}) {
  const origName = String(item?.name || 'SFX.wav');
  const extMatch = /\.[^.]+$/.exec(origName);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.wav';
  const rawStem = origName.slice(0, origName.length - (extMatch ? extMatch[0].length : 0));
  const tpl = String(opts.template || '{CatID}_{FXName}_{CreatorID}_{SourceID}').trim();
  const warnings = [];

  if (tpl === '{OrigName}') {
    return { targetName: origName, catId: item?.ucsCatId || '', validCatId: true, catFolder: item?.ucsCatId || 'ORIG', warnings };
  }

  let entry = null;
  if (opts.catId && opts.catId !== '__AUTO__') entry = getUcsEntry(opts.catId);
  if (!entry) entry = suggestUcsForItem(item);
  const catId = entry ? entry.id : sanitizeUcsSeg(opts.catId && opts.catId !== '__AUTO__' ? opts.catId : 'MISC', false);
  const validCatId = !!entry;
  if (!validCatId) warnings.push(`非官方 CatID (${catId})`);

  let fxName = sanitizeUcsSeg(opts.fxOverride || rawStem, false);
  const prefRe = new RegExp(`^(${catId}|${entry?.short || ''})[-_]+`, 'i');
  if (catId && prefRe.test(fxName)) fxName = fxName.replace(prefRe, '') || fxName;
  fxName = fxName.slice(0, 48) || 'SFX';

  const creator = sanitizeUcsSeg(opts.creator || 'SB', false).toUpperCase() || 'SB';
  const source = sanitizeUcsSeg(opts.source || 'PROJ01', false).toUpperCase() || 'PROJ01';
  const idx = String(opts.index || 1).padStart(2, '0');
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const vars = {
    CatID: catId,
    CatShort: entry?.short || catId.slice(0, 4).toUpperCase(),
    Category: sanitizeUcsSeg(entry?.cat || 'MISC', false),
    SubCategory: sanitizeUcsSeg(entry?.sub || 'MISC', false),
    FXName: fxName,
    CreatorID: creator,
    SourceID: source,
    Index: idx,
    Date: dateStr,
    OrigName: rawStem
  };

  let stem = tpl.replace(/\{([A-Za-z0-9]+)\}/g, (_m, k) => (vars[k] !== undefined ? vars[k] : ''));
  stem = stem.replace(/[\\/:*?"<>|]+/g, '').replace(/_+/g, '_').replace(/^_|_$/g, '') || `${catId}_${fxName}`;
  if (stem.length > 110) {
    warnings.push('文件名超过 110 字符，已自动截断');
    stem = stem.slice(0, 110);
  }
  const targetName = stem + ext;
  const catFolder = entry ? `${entry.cat}` : (catId || 'MISC');
  return { targetName, catId, validCatId, entry, catFolder, warnings };
}
