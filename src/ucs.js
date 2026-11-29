'use strict';

/**
 * src/ucs.js — Official UCS v8.2.1 bilingual table loader & custom table manager
 * Loads bundled src/assets/ucs-v8.2.1.json (753 official CatIDs with EN + Simplified ZH + Synonyms)
 * and optional user-imported custom UCS CSV/JSON from <userData>/ucs-custom.json.
 */

const fs = require('node:fs');
const path = require('node:path');
const { mTr, mainErr } = require('./locales/main-i18n');

const BUILTIN_PATH = path.join(__dirname, 'assets', 'ucs-v8.2.1.json');

let cachedTable = null;
let cachedCustomPath = '';

function parseCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQ && line[i + 1] === '"') { cur += '"'; i++; }
      else inQ = !inQ;
    } else if (ch === ',' && !inQ) {
      out.push(cur.trim()); cur = '';
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function normalizeEntries(arr) {
  if (!Array.isArray(arr)) return [];
  const out = [];
  const seen = new Set();
  for (const r of arr) {
    if (!r || typeof r !== 'object') continue;
    const id = String(r.id || r.CatID || r.catId || '').trim();
    if (!id || seen.has(id.toLowerCase())) continue;
    seen.add(id.toLowerCase());
    out.push({
      id,
      cat: String(r.cat || r.Category || '').trim(),
      sub: String(r.sub || r.SubCategory || '').trim(),
      short: String(r.short || r.CatShort || id.slice(0, 4).toUpperCase()).trim(),
      exp: String(r.exp || r.Explanations || '').trim(),
      syn: String(r.syn || r.Synonyms || r['Synonyms - Comma Separated'] || '').trim(),
      catZh: String(r.catZh || r.Category_zh || '').trim(),
      subZh: String(r.subZh || r.SubCategory_zh || '').trim(),
      synZh: String(r.synZh || r.Synonyms_zh || '').trim(),
      catTw: String(r.catTw || r.Category_tw || '').trim(),
      subTw: String(r.subTw || r.SubCategory_tw || '').trim(),
      synTw: String(r.synTw || r.Synonyms_tw || '').trim(),
      catJa: String(r.catJa || r.Category_ja || '').trim(),
      subJa: String(r.subJa || r.SubCategory_ja || '').trim(),
      synJa: String(r.synJa || r.Synonyms_ja || '').trim(),
      catKo: String(r.catKo || r.Category_kr || '').trim(),
      subKo: String(r.subKo || r.SubCategory_kr || '').trim(),
      synKo: String(r.synKo || r.Synonyms_kr || '').trim()
    });
  }
  return out;
}

function loadTable(userDataDir) {
  const customFile = userDataDir ? path.join(userDataDir, 'ucs-custom.json') : '';
  if (cachedTable && cachedCustomPath === customFile) return cachedTable;
  if (customFile && fs.existsSync(customFile)) {
    try {
      const raw = JSON.parse(fs.readFileSync(customFile, 'utf8'));
      const entries = normalizeEntries(raw.entries || raw);
      if (entries.length) {
        cachedCustomPath = customFile;
        cachedTable = { version: raw.version || 'custom', source: raw.source || mTr('ucs.customSource'), custom: true, count: entries.length, entries };
        return cachedTable;
      }
    } catch { /* fallback to builtin */ }
  }
  const raw = JSON.parse(fs.readFileSync(BUILTIN_PATH, 'utf8'));
  const entries = normalizeEntries(raw.entries);
  cachedCustomPath = customFile;
  cachedTable = { version: raw.version || '8.2.1', source: raw.source || mTr('ucs.officialSource'), custom: false, count: entries.length, entries };
  return cachedTable;
}

function importCustomTable(srcFile, userDataDir) {
  const ext = path.extname(srcFile || '').toLowerCase();
  const txt = fs.readFileSync(srcFile, 'utf8').replace(/^\uFEFF/, '');
  let entries = [];
  if (ext === '.json') {
    const parsed = JSON.parse(txt);
    entries = normalizeEntries(parsed.entries || parsed);
  } else if (ext === '.csv') {
    const lines = txt.split(/\r?\n/).filter((l) => l.trim());
    let hdrIdx = lines.findIndex((l) => /CatID/i.test(l) && /Category/i.test(l));
    if (hdrIdx < 0) hdrIdx = 0;
    const hdr = parseCsvLine(lines[hdrIdx]);
    const rows = [];
    for (let i = hdrIdx + 1; i < lines.length; i++) {
      const cols = parseCsvLine(lines[i]);
      const obj = {};
      hdr.forEach((h, idx) => { obj[h] = cols[idx] || ''; });
      rows.push(obj);
    }
    entries = normalizeEntries(rows);
  } else {
    return mainErr('ERR_UCS_EXT');
  }
  if (!entries.length) return mainErr('ERR_UCS_EMPTY');
  const dest = path.join(userDataDir, 'ucs-custom.json');
  const doc = { version: 'custom', source: path.basename(srcFile), count: entries.length, entries };
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.writeFileSync(dest, JSON.stringify(doc), 'utf8');
  cachedTable = null;
  return { ok: true, table: loadTable(userDataDir) };
}

function resetCustomTable(userDataDir) {
  const dest = path.join(userDataDir, 'ucs-custom.json');
  try { if (fs.existsSync(dest)) fs.unlinkSync(dest); } catch { /* ignore */ }
  cachedTable = null;
  return { ok: true, table: loadTable(userDataDir) };
}

module.exports = { loadTable, importCustomTable, resetCustomTable };
