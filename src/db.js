'use strict';

/**
 * src/db.js — SoundBin 2.1.2 SQLite + WAL + FTS5 大库存储引擎
 *
 * 面向 5TB~10TB（数十万~百万级音效）资料库设计：
 * - 基于 Electron 44 / Node 24 内置 node:sqlite（零原生编译依赖、纯本地单文件）
 * - WAL 日志模式 + 64MB 页缓存 + FTS5 全文索引
 * - 首次启动自动无损迁移旧 library.json（原文件自动保留为 library.json.bak-pre-sqlite）
 * - 支持增量脏行写入（saveDelta），单次改标签/评分/入库仅写变更行，耗时 < 2ms
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const KV_KEYS = [
  'collections', 'categories', 'collapsedCategories', 'hiddenCategoryAutos',
  'aiHistory', 'aiSaved', 'settingsTab', 'settings', 'smartCollections', 'basket', 'version'
];

function extractTagsText(it) {
  const parts = [];
  if (it.notes) parts.push(it.notes);
  if (Array.isArray(it.tags)) parts.push(it.tags.join(' '));
  const m = it.meta || {};
  if (m.tags && typeof m.tags === 'object') {
    for (const v of Object.values(m.tags)) {
      if (v) parts.push(String(v));
    }
  }
  if (Array.isArray(m.tagGroups)) {
    for (const g of m.tagGroups) {
      if (!g || !Array.isArray(g.rows)) continue;
      for (const r of g.rows) {
        if (Array.isArray(r) && r[1]) parts.push(String(r[1]));
      }
    }
  }
  return parts.join(' ').slice(0, 4000);
}

function createLibraryDb(getUserDataDir) {
  let db = null;
  let dbFile = '';

  function open() {
    const dir = getUserDataDir();
    const target = path.join(dir, 'library.db');
    if (db && dbFile === target) return db;
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    fs.mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(target);
    dbFile = target;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -65536;
      PRAGMA mmap_size = 268435456;

      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        val TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        dir TEXT NOT NULL DEFAULT '',
        ext TEXT NOT NULL DEFAULT '',
        size INTEGER DEFAULT 0,
        mtime REAL DEFAULT 0,
        duration REAL DEFAULT 0,
        sr INTEGER DEFAULT 0,
        ch INTEGER DEFAULT 0,
        bits INTEGER DEFAULT 0,
        category_id TEXT DEFAULT '',
        rating INTEGER DEFAULT 0,
        fav INTEGER DEFAULT 0,
        notes TEXT DEFAULT '',
        tags_text TEXT DEFAULT '',
        payload_json TEXT NOT NULL,
        updated_at INTEGER DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_items_dir ON items(dir);
      CREATE INDEX IF NOT EXISTS idx_items_cat ON items(category_id);
      CREATE INDEX IF NOT EXISTS idx_items_ext ON items(ext);
      CREATE INDEX IF NOT EXISTS idx_items_fav ON items(fav);

      CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
        name,
        dir,
        notes,
        tags_text,
        content='items',
        content_rowid='id',
        tokenize='unicode61'
      );

      CREATE TRIGGER IF NOT EXISTS items_ai AFTER INSERT ON items BEGIN
        INSERT INTO items_fts(rowid, name, dir, notes, tags_text)
        VALUES (new.id, new.name, new.dir, new.notes, new.tags_text);
      END;
      CREATE TRIGGER IF NOT EXISTS items_ad AFTER DELETE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, name, dir, notes, tags_text)
        VALUES ('delete', old.id, old.name, old.dir, old.notes, old.tags_text);
      END;
      CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE ON items BEGIN
        INSERT INTO items_fts(items_fts, rowid, name, dir, notes, tags_text)
        VALUES ('delete', old.id, old.name, old.dir, old.notes, old.tags_text);
        INSERT INTO items_fts(rowid, name, dir, notes, tags_text)
        VALUES (new.id, new.name, new.dir, new.notes, new.tags_text);
      END;

      CREATE TABLE IF NOT EXISTS spectral_features (
        path TEXT PRIMARY KEY,
        algo_ver INTEGER NOT NULL DEFAULT 2,
        mtime REAL DEFAULT 0,
        duration REAL DEFAULT 0,
        vec BLOB NOT NULL,
        centroid REAL DEFAULT 0,
        rolloff REAL DEFAULT 0,
        flatness REAL DEFAULT 0,
        transient REAL DEFAULT 0,
        updated_at INTEGER DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_spectral_ver ON spectral_features(algo_ver);
    `);
    return db;
  }

  function rowParams(it, rawJson) {
    const p = String(it.path || '');
    const m = it.meta || {};
    const name = String(it.name || path.basename(p));
    const dir = String(it.dir || path.dirname(p));
    const ext = String(it.ext || path.extname(p).slice(1).toLowerCase());
    const notes = String(it.notes || '');
    const tagsText = extractTagsText(it);
    const jsonStr = typeof rawJson === 'string' ? rawJson : JSON.stringify(it);
    return {
      p, name, dir, ext,
      size: Number(it.size || m.size) || 0,
      mtime: Number(it.mtime || m.mtime) || 0,
      duration: Number(m.duration || it.duration) || 0,
      sr: Number(m.sampleRate) || 0,
      ch: Number(m.channels) || 0,
      bits: Number(m.bitDepth) || 0,
      category_id: String(it.categoryId || ''),
      rating: Number(it.rating) || 0,
      fav: it.fav ? 1 : 0,
      notes,
      tagsText,
      jsonStr,
      now: Date.now()
    };
  }

  function upsertBatch(d, list) {
    if (!list || !list.length) return 0;
    const stItem = d.prepare(`
      INSERT INTO items (path, name, dir, ext, size, mtime, duration, sr, ch, bits, category_id, rating, fav, notes, tags_text, payload_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        name=excluded.name, dir=excluded.dir, ext=excluded.ext,
        size=excluded.size, mtime=excluded.mtime, duration=excluded.duration,
        sr=excluded.sr, ch=excluded.ch, bits=excluded.bits,
        category_id=excluded.category_id, rating=excluded.rating, fav=excluded.fav,
        notes=excluded.notes, tags_text=excluded.tags_text,
        payload_json=excluded.payload_json, updated_at=excluded.updated_at
    `);
    let n = 0;
    for (const entry of list) {
      const it = entry && entry.item ? entry.item : entry;
      if (!it || !it.path) continue;
      const r = rowParams(it, entry && entry.json);
      stItem.run(r.p, r.name, r.dir, r.ext, r.size, r.mtime, r.duration, r.sr, r.ch, r.bits, r.category_id, r.rating, r.fav, r.notes, r.tagsText, r.jsonStr, r.now);
      n++;
    }
    return n;
  }

  function writeKv(d, kvObj) {
    if (!kvObj || typeof kvObj !== 'object') return;
    const st = d.prepare('INSERT INTO kv (key, val) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET val=excluded.val');
    for (const [k, v] of Object.entries(kvObj)) {
      if (v === undefined) continue;
      st.run(k, typeof v === 'string' ? v : JSON.stringify(v));
    }
  }

  function readAllKv(d) {
    const out = {};
    const rows = d.prepare('SELECT key, val FROM kv').all();
    for (const r of rows) {
      try { out[r.key] = JSON.parse(r.val); } catch { out[r.key] = r.val; }
    }
    return out;
  }

  function migrateFromLegacyJsonIfNeeded() {
    const d = open();
    const count = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    const migrated = d.prepare("SELECT val FROM kv WHERE key = 'migrated_json'").get();
    if (count > 0 || migrated) return { migrated: false, count };

    const jsonFile = path.join(getUserDataDir(), 'library.json');
    if (!fs.existsSync(jsonFile)) return { migrated: false, count: 0 };
    try {
      const raw = fs.readFileSync(jsonFile, 'utf8');
      if (!raw || !raw.trim()) return { migrated: false, count: 0 };
      const parsed = JSON.parse(raw);
      const items = Array.isArray(parsed.items) ? parsed.items : [];
      const kv = {};
      for (const k of KV_KEYS) {
        if (parsed[k] !== undefined) kv[k] = parsed[k];
      }
      kv.migrated_json = { at: new Date().toISOString(), fromCount: items.length };
      d.exec('BEGIN');
      try {
        upsertBatch(d, items);
        writeKv(d, kv);
        d.exec('COMMIT');
      } catch (e) {
        d.exec('ROLLBACK');
        throw e;
      }
      const bak = jsonFile + '.bak-pre-sqlite';
      if (!fs.existsSync(bak)) {
        try { fs.copyFileSync(jsonFile, bak); } catch { /* keep original safe */ }
      }
      return { migrated: true, count: items.length };
    } catch (err) {
      return { migrated: false, error: String(err) };
    }
  }

  function loadRawJson() {
    migrateFromLegacyJsonIfNeeded();
    const d = open();
    const kv = readAllKv(d);
    const rows = d.prepare('SELECT payload_json FROM items ORDER BY rowid ASC').all();
    const itemsArrStr = '[' + rows.map((r) => r.payload_json).join(',') + ']';
    const metaParts = [];
    for (const k of KV_KEYS) {
      if (k === 'version') continue;
      if (kv[k] !== undefined) metaParts.push(`${JSON.stringify(k)}:${JSON.stringify(kv[k])}`);
    }
    const rawJson = `{"version":3,"items":${itemsArrStr}${metaParts.length ? ',' + metaParts.join(',') : ''}}`;
    return { rawJson, itemCount: rows.length };
  }

  function saveDelta(payload) {
    const d = open();
    const upserts = Array.isArray(payload?.upserts) ? payload.upserts : [];
    const deletes = Array.isArray(payload?.deletes) ? payload.deletes : [];
    const kv = payload?.kv && typeof payload.kv === 'object' ? payload.kv : null;
    const allowEmpty = payload?.allowEmpty === true;

    const prevCount = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    if (deletes.length && deletes.length >= prevCount && upserts.length === 0 && prevCount > 0 && !allowEmpty) {
      return { ok: false, refused: 'empty-guard', prevCount };
    }

    d.exec('BEGIN');
    try {
      if (deletes.length) {
        const delItem = d.prepare('DELETE FROM items WHERE path = ?');
        for (const p of deletes) {
          if (p) delItem.run(p);
        }
      }
      if (upserts.length) upsertBatch(d, upserts);
      if (kv) writeKv(d, kv);
      d.exec('COMMIT');
    } catch (err) {
      d.exec('ROLLBACK');
      throw err;
    }
    const nextCount = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    return { ok: true, count: nextCount, upserted: upserts.length, deleted: deletes.length };
  }

  function saveFullFromJson(jsonStr, allowEmpty = false) {
    const parsed = typeof jsonStr === 'string' ? JSON.parse(jsonStr) : jsonStr;
    const items = Array.isArray(parsed?.items) ? parsed.items : [];
    const d = open();
    const prevCount = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    if (items.length === 0 && prevCount > 0 && !allowEmpty) {
      return { ok: false, refused: 'empty-guard', prevCount };
    }
    const kv = {};
    for (const k of KV_KEYS) {
      if (parsed[k] !== undefined) kv[k] = parsed[k];
    }
    d.exec('BEGIN');
    try {
      d.exec('DELETE FROM items;');
      upsertBatch(d, items);
      writeKv(d, kv);
      d.exec('COMMIT');
    } catch (err) {
      d.exec('ROLLBACK');
      throw err;
    }
    return { ok: true, count: items.length };
  }

  function ftsSearch(query, limit = 5000) {
    const q = String(query || '').trim();
    if (!q) return [];
    const d = open();
    // Sanitize tokens into safe FTS5 prefix terms: "gun shot" -> "gun"* "shot"*
    const tokens = q.replace(/["'()*^:]/g, ' ').split(/\s+/).filter(Boolean).slice(0, 12);
    if (!tokens.length) return [];
    const matchExpr = tokens.map((t) => `"${t}"*`).join(' ');
    try {
      const rows = d.prepare('SELECT i.path FROM items_fts f JOIN items i ON i.id = f.rowid WHERE items_fts MATCH ? LIMIT ?').all(matchExpr, Math.max(1, Math.min(50000, limit | 0)));
      return rows.map((r) => r.path);
    } catch {
      return [];
    }
  }

  function stats() {
    const d = open();
    const itemCount = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    let dbBytes = 0, walBytes = 0;
    try { dbBytes = fs.statSync(dbFile).size; } catch { /* ignore */ }
    try { walBytes = fs.statSync(dbFile + '-wal').size; } catch { /* ignore */ }
    return { engine: 'sqlite-wal-fts5', dbPath: dbFile, dbBytes, walBytes, itemCount, ftsReady: true };
  }

  function vacuum() {
    const d = open();
    d.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    return stats();
  }

  function exportJsonBackup(destPath) {
    const { rawJson, itemCount } = loadRawJson();
    fs.writeFileSync(destPath, rawJson, 'utf8');
    return { ok: true, path: destPath, itemCount, bytes: Buffer.byteLength(rawJson, 'utf8') };
  }

  function describeAcoustic(c, r, f, t) {
    const tags = [];
    if (c < 0.30) tags.push('低频厚实');
    else if (c > 0.62) tags.push('高频清亮');
    else tags.push('中频均衡');
    if (t > 0.56) tags.push('冲击力强');
    else if (t < 0.30) tags.push('铺底平稳');
    if (f > 0.48) tags.push('颗粒/噪声');
    else if (f < 0.22) tags.push('音调明显');
    if (r > 0.72) tags.push('空气感强');
    return tags;
  }

  function saveSpectralBatch(rows) {
    if (!Array.isArray(rows) || !rows.length) return 0;
    const d = open();
    const st = d.prepare(`
      INSERT INTO spectral_features (path, algo_ver, mtime, duration, vec, centroid, rolloff, flatness, transient, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        algo_ver=excluded.algo_ver, mtime=excluded.mtime, duration=excluded.duration,
        vec=excluded.vec, centroid=excluded.centroid, rolloff=excluded.rolloff,
        flatness=excluded.flatness, transient=excluded.transient, updated_at=excluded.updated_at
    `);
    const now = Date.now();
    d.exec('BEGIN');
    let n = 0;
    try {
      for (const row of rows) {
        if (!row || !row.path || !row.vec) continue;
        const f32 = row.vec instanceof Float32Array ? row.vec : Float32Array.from(row.vec);
        if (f32.length < 36) continue;
        const bytes = new Uint8Array(f32.buffer, f32.byteOffset, 36 * 4);
        st.run(
          String(row.path), 2, Number(row.mtime) || 0, Number(row.duration) || 0,
          bytes, Number(row.centroid ?? f32[32]) || 0, Number(row.rolloff ?? f32[33]) || 0,
          Number(row.flatness ?? f32[34]) || 0, Number(row.transient ?? f32[35]) || 0, now
        );
        n++;
      }
      d.exec('COMMIT');
    } catch (e) { d.exec('ROLLBACK'); throw e; }
    return n;
  }

  function rowToSpectral(r) {
    if (!r || !r.vec) return null;
    const buf = r.vec instanceof Uint8Array ? r.vec : new Uint8Array(r.vec);
    if (buf.byteLength < 144) return null;
    const copy = new Uint8Array(144);
    copy.set(buf.subarray(0, 144));
    const f32 = new Float32Array(copy.buffer);
    return {
      path: r.path, duration: Number(r.duration) || 0,
      centroid: Number(r.centroid) || f32[32], rolloff: Number(r.rolloff) || f32[33],
      flatness: Number(r.flatness) || f32[34], transient: Number(r.transient) || f32[35],
      bands: Array.from(f32.subarray(0, 16)),
      vec: f32,
      tags: describeAcoustic(f32[32], f32[33], f32[34], f32[35])
    };
  }

  function getSpectral(filePath) {
    const d = open();
    const r = d.prepare('SELECT path, duration, vec, centroid, rolloff, flatness, transient FROM spectral_features WHERE path = ? AND algo_ver = 2').get(String(filePath || ''));
    return rowToSpectral(r);
  }

  function getSpectralPathSet() {
    const d = open();
    const rows = d.prepare('SELECT path FROM spectral_features WHERE algo_ver = 2').all();
    return new Set(rows.map((r) => r.path));
  }

  function spectralStats() {
    const d = open();
    const indexed = d.prepare('SELECT COUNT(*) AS c FROM spectral_features WHERE algo_ver = 2').get().c;
    const total = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    return { indexed, total };
  }

  function searchSpectralSimilar(target, opts = {}) {
    if (!target || !target.vec || target.vec.length < 36) return [];
    const d = open();
    const mode = opts.mode || 'spectral';
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    const minScore = Number(opts.minScore) || 0;
    const tv = target.vec;
    const tDur = Number(target.duration) || 0;
    const tPath = String(target.path || '');
    const rows = d.prepare('SELECT path, duration, vec, centroid, rolloff, flatness, transient FROM spectral_features WHERE algo_ver = 2').all();
    const out = [];
    for (const r of rows) {
      if (r.path === tPath || !r.vec) continue;
      const buf = r.vec instanceof Uint8Array ? r.vec : new Uint8Array(r.vec);
      if (buf.byteLength < 144) continue;
      const v = new Float32Array(buf.buffer, buf.byteOffset, 36);
      let tDot = 0, eDot = 0, fDot = 0;
      for (let i = 0; i < 16; i++) tDot += tv[i] * v[i];
      for (let i = 16; i < 24; i++) eDot += tv[i] * v[i];
      for (let i = 24; i < 32; i++) fDot += tv[i] * v[i];
      const timbre = Math.max(0, Math.min(1, tDot));
      const env = Math.max(0, Math.min(1, eDot));
      const flux = Math.max(0, Math.min(1, fDot));
      const statDiff = Math.abs(tv[32] - v[32]) * 0.35 + Math.abs(tv[33] - v[33]) * 0.20 +
        Math.abs(tv[34] - v[34]) * 0.25 + Math.abs(tv[35] - v[35]) * 0.20;
      const stat = Math.max(0, 1 - statDiff * 1.45);
      let durFactor = 1;
      const cd = Number(r.duration) || 0;
      if (tDur > 0 && cd > 0) durFactor = Math.pow(Math.min(tDur, cd) / Math.max(tDur, cd), 0.45);
      let score;
      if (mode === 'envelope') score = (0.60 * env + 0.24 * timbre + 0.16 * stat) * (0.50 + 0.50 * durFactor);
      else if (mode === 'hybrid') score = (0.44 * timbre + 0.24 * env + 0.12 * flux + 0.20 * stat) * (0.64 + 0.36 * durFactor);
      else score = (0.58 * timbre + 0.16 * flux + 0.26 * stat) * (0.82 + 0.18 * durFactor);
      if (score < minScore) continue;
      out.push({
        path: r.path, score, timbre, env, stat,
        centroid: v[32], flatness: v[34], transient: v[35],
        bands: Array.from(v.subarray(0, 16)),
        tags: describeAcoustic(v[32], v[33], v[34], v[35])
      });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }

  function matchSpectralProfile(profile = {}, paths = null) {
    const d = open();
    const { brightness = 'any', texture = 'any', envelope = 'any' } = profile || {};
    const rows = d.prepare('SELECT path, centroid, rolloff, flatness, transient FROM spectral_features WHERE algo_ver = 2').all();
    const allow = Array.isArray(paths) && paths.length ? new Set(paths) : null;
    const out = {};
    for (const r of rows) {
      if (allow && !allow.has(r.path)) continue;
      let sc = 0, checks = 0;
      if (brightness === 'dark') { sc += Math.max(0, 1 - r.centroid * 1.8); checks++; }
      else if (brightness === 'bright') { sc += Math.max(0, (r.centroid - 0.35) * 1.6); checks++; }
      else if (brightness === 'mid') { sc += Math.max(0, 1 - Math.abs(r.centroid - 0.45) * 2.5); checks++; }
      if (texture === 'noisy') { sc += Math.max(0, (r.flatness - 0.25) * 1.5); checks++; }
      else if (texture === 'tonal') { sc += Math.max(0, 1 - r.flatness * 2.2); checks++; }
      if (envelope === 'transient') { sc += Math.max(0, (r.transient - 0.30) * 1.5); checks++; }
      else if (envelope === 'sustained') { sc += Math.max(0, 1 - r.transient * 1.9); checks++; }
      const aff = checks ? Math.max(0, Math.min(1, sc / checks)) : 0.5;
      out[r.path] = {
        affinity: Math.round(aff * 100) / 100,
        tags: describeAcoustic(r.centroid, r.rolloff, r.flatness, r.transient)
      };
    }
    return out;
  }

  function relinkSpectralPaths(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return 0;
    const d = open();
    const sel = d.prepare('SELECT algo_ver, mtime, duration, vec, centroid, rolloff, flatness, transient, updated_at FROM spectral_features WHERE path = ?');
    const ins = d.prepare(`
      INSERT INTO spectral_features (path, algo_ver, mtime, duration, vec, centroid, rolloff, flatness, transient, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        algo_ver=excluded.algo_ver, mtime=excluded.mtime, duration=excluded.duration,
        vec=excluded.vec, centroid=excluded.centroid, rolloff=excluded.rolloff,
        flatness=excluded.flatness, transient=excluded.transient, updated_at=excluded.updated_at
    `);
    const del = d.prepare('DELETE FROM spectral_features WHERE path = ?');
    let moved = 0;
    d.exec('BEGIN');
    try {
      for (const pair of pairs) {
        const oldP = pair && pair.oldPath ? String(pair.oldPath) : '';
        const newP = pair && pair.newPath ? String(pair.newPath) : '';
        if (!oldP || !newP || oldP === newP) continue;
        const row = sel.get(oldP);
        if (!row) continue;
        ins.run(newP, row.algo_ver, row.mtime, row.duration, row.vec, row.centroid, row.rolloff, row.flatness, row.transient, Date.now());
        del.run(oldP);
        moved++;
      }
      d.exec('COMMIT');
    } catch (e) {
      d.exec('ROLLBACK');
      throw e;
    }
    return moved;
  }

  function close() {
    if (db) {
      try { db.exec('PRAGMA wal_checkpoint(PASSIVE);'); db.close(); } catch { /* ignore */ }
      db = null;
    }
  }

  return {
    open, migrateFromLegacyJsonIfNeeded, loadRawJson, saveDelta, saveFullFromJson,
    ftsSearch, stats, vacuum, exportJsonBackup, close,
    saveSpectralBatch, getSpectral, getSpectralPathSet, spectralStats,
    searchSpectralSimilar, matchSpectralProfile, relinkSpectralPaths
  };
}

module.exports = { createLibraryDb };
