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
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  buildSearchIndexText,
  splitSearchAlts: splitSearchAltsHelper,
  executeQueryPage,
  executeQueryPaths,
  isSearchFtsReady,
  stripSearchNoise
} = require('./db-search-helper');

const KV_KEYS = [
  'collections', 'categories', 'collapsedCategories', 'hiddenCategoryAutos',
  'aiHistory', 'aiSaved', 'settingsTab', 'settings', 'smartCollections', 'basket', 'portableDrives', 'version'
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
  let writeGen = 1;
  let searchFtsBackfillCursor = 0;
  let searchFtsReadyCache = null;
  const queryIdCache = new Map();
  const QUERY_CACHE_MAX = 12;
  let hasCatLinksCache = null;

  function invalidateQueryCache() {
    queryIdCache.clear();
    writeGen++;
  }

  function getWriteGen() { return writeGen; }
  function getDbFile() { return dbFile; }

  function hasAnyCatLinks(d) {
    if (hasCatLinksCache !== null) return hasCatLinksCache;
    try {
      hasCatLinksCache = !!d.prepare('SELECT 1 FROM category_links LIMIT 1').get();
    } catch {
      hasCatLinksCache = false;
    }
    return hasCatLinksCache;
  }

  function invalidateQueryCacheForMetaOnly() {
    for (const [k, entry] of queryIdCache) {
      if (!entry || entry.metaDependent) queryIdCache.delete(k);
    }
    writeGen++;
  }

  /** 3.7.0 级联清理被删素材在 spectral_features / art_index / category_links 中的幽灵记录 */
  function cascadeDeletePaths(d, paths) {
    const clean = [];
    const seen = new Set();
    for (const p of (paths || [])) {
      const s = String(p || '');
      if (s && !seen.has(s)) { seen.add(s); clean.push(s); }
    }
    if (!clean.length) return 0;
    const CHUNK = 450;
    for (let i = 0; i < clean.length; i += CHUNK) {
      const slice = clean.slice(i, i + CHUNK);
      const qs = slice.map(() => '?').join(',');
      try { d.prepare(`DELETE FROM spectral_features WHERE path IN (${qs})`).run(...slice); } catch { /* ignore */ }
      try { d.prepare(`DELETE FROM art_index WHERE path IN (${qs})`).run(...slice); } catch { /* ignore */ }
      try { d.prepare(`DELETE FROM category_links WHERE item_path IN (${qs})`).run(...slice); } catch { /* ignore */ }
      try { d.prepare(`DELETE FROM subclips WHERE parent_path IN (${qs})`).run(...slice); } catch { /* ignore */ }
    }
    hasCatLinksCache = null;
    return clean.length;
  }

  function open() {
    const dir = getUserDataDir();
    const target = path.join(dir, 'library.db');
    if (db && dbFile === target) return db;
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    hasCatLinksCache = null;
    invalidateQueryCache();
    fs.mkdirSync(dir, { recursive: true });
    db = new DatabaseSync(target);
    dbFile = target;
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -131072;
      PRAGMA mmap_size = 536870912;
      PRAGMA wal_autocheckpoint = 4000;
      PRAGMA busy_timeout = 5000;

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
      CREATE TRIGGER IF NOT EXISTS items_au AFTER UPDATE OF name, dir, notes, tags_text ON items
      WHEN old.name IS NOT new.name OR old.dir IS NOT new.dir OR old.notes IS NOT new.notes OR old.tags_text IS NOT new.tags_text
      BEGIN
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

      CREATE TABLE IF NOT EXISTS art_index (
        path TEXT PRIMARY KEY,
        ok INTEGER NOT NULL DEFAULT 0,
        key TEXT DEFAULT '',
        ext TEXT DEFAULT '',
        mime TEXT DEFAULT '',
        bytes INTEGER DEFAULT 0,
        source TEXT DEFAULT '',
        from_path TEXT DEFAULT '',
        rel TEXT DEFAULT '',
        updated_at INTEGER DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS category_links (
        category_id TEXT NOT NULL,
        item_path TEXT NOT NULL,
        added_at INTEGER DEFAULT 0,
        PRIMARY KEY (category_id, item_path)
      );
      CREATE INDEX IF NOT EXISTS idx_catlinks_path ON category_links(item_path);

      CREATE TABLE IF NOT EXISTS subclips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        parent_path TEXT NOT NULL,
        sub_index INTEGER NOT NULL,
        start_sec REAL NOT NULL,
        end_sec REAL NOT NULL,
        label TEXT DEFAULT '',
        rating INTEGER DEFAULT 0,
        notes TEXT DEFAULT '',
        source TEXT DEFAULT 'auto',
        sync_offset REAL DEFAULT NULL,
        peak_db REAL DEFAULT NULL,
        updated_at INTEGER DEFAULT 0,
        UNIQUE(parent_path, sub_index)
      );
      CREATE INDEX IF NOT EXISTS idx_subclips_parent ON subclips(parent_path, sub_index);
    `);
    // 2.9.0 幂等迁移：补充多 TB 分页引擎所需的索引列（零损耗兼容旧 library.db）
    const cols = new Set(db.prepare('PRAGMA table_info(items)').all().map((c) => c.name));
    if (!cols.has('missing')) db.exec('ALTER TABLE items ADD COLUMN missing INTEGER DEFAULT 0;');
    if (!cols.has('ucs_cat_id')) db.exec("ALTER TABLE items ADD COLUMN ucs_cat_id TEXT DEFAULT '';");
    if (!cols.has('ucs_cat')) db.exec("ALTER TABLE items ADD COLUMN ucs_cat TEXT DEFAULT '';");
    if (!cols.has('added_at')) db.exec('ALTER TABLE items ADD COLUMN added_at INTEGER DEFAULT 0;');
    if (!cols.has('collections_json')) db.exec("ALTER TABLE items ADD COLUMN collections_json TEXT DEFAULT '';");
    if (!cols.has('audio_sig')) db.exec("ALTER TABLE items ADD COLUMN audio_sig TEXT DEFAULT '';");
    db.exec(`
      DROP INDEX IF EXISTS idx_items_missing;
      CREATE INDEX IF NOT EXISTS idx_items_rating ON items(rating);
      CREATE INDEX IF NOT EXISTS idx_items_dur ON items(duration);
      CREATE INDEX IF NOT EXISTS idx_items_sr ON items(sr);
      CREATE INDEX IF NOT EXISTS idx_items_ucs_cat ON items(ucs_cat);
      CREATE INDEX IF NOT EXISTS idx_items_ucs_id ON items(ucs_cat_id);
      CREATE INDEX IF NOT EXISTS idx_items_added ON items(added_at);
      CREATE INDEX IF NOT EXISTS idx_items_cat_added ON items(category_id, added_at DESC);
      CREATE INDEX IF NOT EXISTS idx_items_cat_name ON items(category_id, name COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS idx_items_stats ON items(missing, duration, size);
      CREATE INDEX IF NOT EXISTS idx_items_miss_added ON items(missing, added_at DESC);
      CREATE INDEX IF NOT EXISTS idx_items_miss_ext ON items(missing, ext);
      CREATE INDEX IF NOT EXISTS idx_items_miss_id ON items(missing, id);
      CREATE INDEX IF NOT EXISTS idx_items_miss_path ON items(missing, path);
      CREATE INDEX IF NOT EXISTS idx_items_name_nocase ON items(name COLLATE NOCASE, id);
      CREATE INDEX IF NOT EXISTS idx_items_path_nocase ON items(path COLLATE NOCASE);
      DROP INDEX IF EXISTS idx_items_fav;
      DROP INDEX IF EXISTS idx_items_audio_sig;
      CREATE INDEX IF NOT EXISTS idx_items_audio_sig_nn ON items(audio_sig) WHERE audio_sig != '' AND missing = 0;
    `);
    // 3.5.0 / 3.6.0 一次性回填历史库中缺失的 ucs_cat / ucs_cat_id 索引列（修复 kv.val 列名）
    try {
      const doneRow = db.prepare("SELECT val FROM kv WHERE key = 'ucs_backfill_v350'").get();
      if (!doneRow) {
        const emptyRows = db.prepare("SELECT id, payload_json FROM items WHERE (ucs_cat = '' OR ucs_cat IS NULL) AND payload_json LIKE '%\"ucs%'").all();
        if (emptyRows.length) {
          const upd = db.prepare('UPDATE items SET ucs_cat_id = ?, ucs_cat = ? WHERE id = ?');
          db.exec('BEGIN');
          try {
            for (const r of emptyRows) {
              try {
                const it = JSON.parse(r.payload_json);
                const cid = String(it.ucsCatId || (it.ucs && it.ucs.catId) || '');
                const cats = [];
                const addC = (v) => { const s = String(v || '').trim().toUpperCase(); if (s && !cats.includes(s)) cats.push(s); };
                if (it.ucs) { addC(it.ucs.category); addC(it.ucs.catShort); }
                if (Array.isArray(it.ucsTags)) for (const x of it.ucsTags) addC(x);
                if (Array.isArray(it.ucsCats)) for (const x of it.ucsCats) addC(x);
                const catStr = cats.join('|');
                if (cid || catStr) upd.run(cid, catStr, r.id);
              } catch { /* ignore */ }
            }
            db.exec('COMMIT');
          } catch {
            try { db.exec('ROLLBACK'); } catch { /* ignore */ }
          }
        }
        db.prepare("INSERT OR REPLACE INTO kv (key, val) VALUES ('ucs_backfill_v350', '1')").run();
      }
    } catch { /* ignore */ }
    // 3.6.2 幂等升级 items_au 触发器：仅在 FTS 文本列真实变化时才更新 items_fts，避免更新 missing/rating/audio_sig 等列时触发十万次全文索引重建导致主线程未响应
    try {
      const ftsTrgDone = db.prepare("SELECT val FROM kv WHERE key = 'fts_au_trigger_v362'").get();
      if (!ftsTrgDone) {
        db.exec(`
          DROP TRIGGER IF EXISTS items_au;
          CREATE TRIGGER items_au AFTER UPDATE OF name, dir, notes, tags_text ON items
          WHEN old.name IS NOT new.name OR old.dir IS NOT new.dir OR old.notes IS NOT new.notes OR old.tags_text IS NOT new.tags_text
          BEGIN
            INSERT INTO items_fts(items_fts, rowid, name, dir, notes, tags_text)
            VALUES ('delete', old.id, old.name, old.dir, old.notes, old.tags_text);
            INSERT INTO items_fts(rowid, name, dir, notes, tags_text)
            VALUES (new.id, new.name, new.dir, new.notes, new.tags_text);
          END;
        `);
        db.prepare("INSERT OR REPLACE INTO kv (key, val) VALUES ('fts_au_trigger_v362', '1')").run();
      }
    } catch { /* ignore */ }

    // 3.7.0 CJK Bigram + 边界隔离 FTS5 独立检索表（消除 23 万大库中文 LIKE 全表扫描，支持【大众 Polo】与控制字符免疫）
    try {
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS items_search_fts USING fts5(
          txt,
          tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS items_ad_search_fts AFTER DELETE ON items BEGIN
          DELETE FROM items_search_fts WHERE rowid = old.id;
        END;
      `);
      searchFtsReadyCache = isSearchFtsReady(db);
      if (!searchFtsReadyCache) {
        const cnt = Number(db.prepare('SELECT COUNT(*) AS c FROM items').get().c) || 0;
        if (cnt === 0) {
          db.prepare("INSERT OR REPLACE INTO kv (key, val) VALUES ('cjk_fts_ready_v1', '1')").run();
          searchFtsReadyCache = true;
        } else if (cnt <= 30000) {
          rebuildSearchFtsSync(db);
        } else {
          searchFtsBackfillCursor = 0;
        }
      }
    } catch { /* ignore */ }
    return db;
  }

  function rebuildSearchFtsSync(d) {
    const conn = d || open();
    const stIns = conn.prepare('INSERT INTO items_search_fts(rowid, txt) VALUES (?, ?)');
    conn.exec('BEGIN');
    try {
      conn.exec('DELETE FROM items_search_fts;');
      const stAll = conn.prepare('SELECT id, name, dir, notes, tags_text FROM items ORDER BY id ASC');
      for (const r of stAll.iterate()) {
        stIns.run(r.id, buildSearchIndexText(r.name, r.dir, r.notes, r.tags_text));
      }
      conn.prepare("INSERT OR REPLACE INTO kv (key, val) VALUES ('cjk_fts_ready_v1', '1')").run();
      conn.exec('COMMIT');
      searchFtsReadyCache = true;
      invalidateQueryCache();
      return { ok: true, done: true };
    } catch (err) {
      try { conn.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  /** 3.7.0 大库分片非阻塞回填 CJK Bigram FTS5（每片约 15000 条，完成后自动启用毫秒中文检索） */
  function backfillSearchFtsStep(batchSize = 15000) {
    const d = open();
    if (searchFtsReadyCache === true || isSearchFtsReady(d)) {
      searchFtsReadyCache = true;
      return { ok: true, done: true, processed: 0 };
    }
    const lim = Math.max(1000, Math.min(50000, Number(batchSize) || 15000));
    const rows = d.prepare('SELECT id, name, dir, notes, tags_text FROM items WHERE id > ? ORDER BY id ASC LIMIT ?')
      .all(searchFtsBackfillCursor, lim);
    if (!rows.length) {
      d.prepare("INSERT OR REPLACE INTO kv (key, val) VALUES ('cjk_fts_ready_v1', '1')").run();
      searchFtsReadyCache = true;
      invalidateQueryCache();
      return { ok: true, done: true, processed: 0 };
    }
    const stDel = d.prepare('DELETE FROM items_search_fts WHERE rowid = ?');
    const stIns = d.prepare('INSERT INTO items_search_fts(rowid, txt) VALUES (?, ?)');
    d.exec('BEGIN');
    try {
      if (searchFtsBackfillCursor === 0) d.exec('DELETE FROM items_search_fts;');
      for (const r of rows) {
        if (searchFtsBackfillCursor > 0) stDel.run(r.id);
        stIns.run(r.id, buildSearchIndexText(r.name, r.dir, r.notes, r.tags_text));
        searchFtsBackfillCursor = r.id;
      }
      if (rows.length < lim) {
        d.prepare("INSERT OR REPLACE INTO kv (key, val) VALUES ('cjk_fts_ready_v1', '1')").run();
        searchFtsReadyCache = true;
      }
      d.exec('COMMIT');
    } catch (err) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    if (searchFtsReadyCache) invalidateQueryCache();
    return { ok: true, done: !!searchFtsReadyCache, processed: rows.length };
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
    const ucsCatId = String(it.ucsCatId || (it.ucs && it.ucs.catId) || '');
    const ucsList = [];
    const pushUcs = (v) => { const s = String(v || '').trim().toUpperCase(); if (s && !ucsList.includes(s)) ucsList.push(s); };
    if (it.ucs) { pushUcs(it.ucs.category); pushUcs(it.ucs.catShort); }
    if (Array.isArray(it.ucsTags)) for (const t of it.ucsTags) pushUcs(t);
    if (Array.isArray(it.ucsCats)) for (const t of it.ucsCats) pushUcs(t);
    const ucsCat = ucsList.join('|');
    const colStr = Array.isArray(it.collections) && it.collections.length ? ('|' + it.collections.join('|') + '|') : '';
    return {
      p, name, dir, ext,
      size: Number(it.size || m.size) || 0,
      mtime: Number(it.mtime || it.mtimeMs || m.mtime || m.mtimeMs) || 0,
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
      missing: it.missing ? 1 : 0,
      ucsCatId,
      ucsCat,
      addedAt: Number(it.addedAt) || 0,
      colStr,
      audioSig: String(it.audioSig || (m && m.audioSig) || ''),
      now: Date.now()
    };
  }

  function insertNewBatch(d, list, validCatIds = null) {
    if (!list || !list.length) return { inserted: 0, skipped: 0, rebound: 0 };
    const stItem = d.prepare(`
      INSERT OR IGNORE INTO items (path, name, dir, ext, size, mtime, duration, sr, ch, bits, category_id, rating, fav, notes, tags_text, payload_json, missing, ucs_cat_id, ucs_cat, added_at, collections_json, audio_sig, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const stSearchIns = d.prepare('INSERT OR REPLACE INTO items_search_fts(rowid, txt) VALUES (?, ?)');
    const validSet = Array.isArray(validCatIds) && validCatIds.length ? new Set(validCatIds.filter(Boolean)) : null;
    let stSelExist = null;
    let stRebind = null;
    let inserted = 0;
    let skipped = 0;
    let rebound = 0;
    for (const entry of list) {
      const it = entry && entry.item ? entry.item : entry;
      if (!it || !it.path) continue;
      const r = rowParams(it, entry && entry.json);
      const info = stItem.run(
        r.p, r.name, r.dir, r.ext, r.size, r.mtime, r.duration, r.sr, r.ch, r.bits,
        r.category_id, r.rating, r.fav, r.notes, r.tagsText, r.jsonStr,
        r.missing, r.ucsCatId, r.ucsCat, r.addedAt, r.colStr, r.audioSig, r.now
      );
      if (info && info.changes > 0) {
        try { stSearchIns.run(Number(info.lastInsertRowid), buildSearchIndexText(r.name, r.dir, r.notes, r.tagsText)); } catch { /* ignore */ }
        inserted++;
      } else if (validSet && r.category_id) {
        if (!stSelExist) stSelExist = d.prepare('SELECT id, category_id, payload_json FROM items WHERE path = ?');
        const ex = stSelExist.get(r.p);
        const exCat = ex && ex.category_id ? String(ex.category_id) : '';
        if (ex && (!exCat || !validSet.has(exCat))) {
          if (!stRebind) stRebind = d.prepare('UPDATE items SET category_id = ?, payload_json = ?, updated_at = ? WHERE id = ?');
          let nextJson = ex.payload_json;
          try {
            const obj = JSON.parse(ex.payload_json);
            obj.categoryId = r.category_id;
            nextJson = JSON.stringify(obj);
          } catch { /* keep raw */ }
          stRebind.run(r.category_id, nextJson, r.now, ex.id);
          rebound++;
        } else {
          skipped++;
        }
      } else {
        skipped++;
      }
    }
    return { inserted, skipped, rebound };
  }

  function upsertBatch(d, list) {
    if (!list || !list.length) return 0;
    const stItem = d.prepare(`
      INSERT INTO items (path, name, dir, ext, size, mtime, duration, sr, ch, bits, category_id, rating, fav, notes, tags_text, payload_json, missing, ucs_cat_id, ucs_cat, added_at, collections_json, audio_sig, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        name=excluded.name, dir=excluded.dir, ext=excluded.ext,
        size=excluded.size, mtime=excluded.mtime, duration=excluded.duration,
        sr=excluded.sr, ch=excluded.ch, bits=excluded.bits,
        category_id=excluded.category_id, rating=excluded.rating, fav=excluded.fav,
        notes=excluded.notes, tags_text=excluded.tags_text,
        payload_json=excluded.payload_json,
        missing=excluded.missing, ucs_cat_id=excluded.ucs_cat_id, ucs_cat=excluded.ucs_cat,
        added_at=excluded.added_at, collections_json=excluded.collections_json,
        audio_sig=CASE WHEN excluded.audio_sig != '' THEN excluded.audio_sig ELSE items.audio_sig END,
        updated_at=excluded.updated_at
      RETURNING id
    `);
    const stSearchDel = d.prepare('DELETE FROM items_search_fts WHERE rowid = ?');
    const stSearchIns = d.prepare('INSERT INTO items_search_fts(rowid, txt) VALUES (?, ?)');
    let n = 0;
    for (const entry of list) {
      const it = entry && entry.item ? entry.item : entry;
      if (!it || !it.path) continue;
      const r = rowParams(it, entry && entry.json);
      const ret = stItem.get(
        r.p, r.name, r.dir, r.ext, r.size, r.mtime, r.duration, r.sr, r.ch, r.bits,
        r.category_id, r.rating, r.fav, r.notes, r.tagsText, r.jsonStr,
        r.missing, r.ucsCatId, r.ucsCat, r.addedAt, r.colStr, r.audioSig, r.now
      );
      if (ret && ret.id) {
        try {
          stSearchDel.run(ret.id);
          stSearchIns.run(ret.id, buildSearchIndexText(r.name, r.dir, r.notes, r.tagsText));
        } catch { /* ignore */ }
      }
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
        try { d.exec('ROLLBACK'); } catch { /* ignore */ }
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

  function overlayMissingJson(jsonStr, missingInt) {
    if (typeof jsonStr !== 'string' || !jsonStr) return jsonStr;
    const wantBool = !!missingInt;
    // 快速路径：仅当字符串中已有一致标记（或为 false 且无 true 标记）时零解析直接返回
    const hasTrue = jsonStr.includes('"missing":true') || /"missing"\s*:\s*true/.test(jsonStr);
    const hasFalse = jsonStr.includes('"missing":false') || /"missing"\s*:\s*false/.test(jsonStr);
    if (wantBool && hasTrue && !hasFalse) return jsonStr;
    if (!wantBool && !hasTrue) return jsonStr;
    try {
      const obj = JSON.parse(jsonStr);
      if (obj && typeof obj === 'object') {
        if (!!obj.missing === wantBool) return jsonStr;
        obj.missing = wantBool;
        return JSON.stringify(obj);
      }
    } catch { /* fallback below */ }
    const want = wantBool ? 'true' : 'false';
    if (/"missing"\s*:\s*(?:true|false)/.test(jsonStr)) {
      return jsonStr.replace(/"missing"\s*:\s*(?:true|false)/, `"missing":${want}`);
    }
    if (wantBool && jsonStr.startsWith('{')) {
      return `{"missing":true,${jsonStr.slice(1)}`;
    }
    return jsonStr;
  }

  function loadRawJson() {
    migrateFromLegacyJsonIfNeeded();
    const d = open();
    const kv = readAllKv(d);
    const rows = d.prepare('SELECT missing, payload_json FROM items ORDER BY rowid ASC').all();
    const itemsArrStr = '[' + rows.map((r) => overlayMissingJson(r.payload_json, r.missing)).join(',') + ']';
    const metaParts = [];
    for (const k of KV_KEYS) {
      if (k === 'version') continue;
      if (kv[k] !== undefined) metaParts.push(`${JSON.stringify(k)}:${JSON.stringify(kv[k])}`);
    }
    const rawJson = `{"version":3,"items":${itemsArrStr}${metaParts.length ? ',' + metaParts.join(',') : ''}}`;
    return { rawJson, itemCount: rows.length };
  }

  /** 2.9.0 分片流式加载元数据（彻底打破 V8 512MB 单字符串上限） */
  function loadMeta() {
    migrateFromLegacyJsonIfNeeded();
    const d = open();
    const kv = readAllKv(d);
    const st = stats();
    const catLinks = {};
    if (hasAnyCatLinks(d)) {
      const rows = d.prepare('SELECT category_id, item_path FROM category_links').all();
      for (const r of rows) {
        const cid = String(r.category_id || '');
        const p = String(r.item_path || '');
        if (!cid || !p) continue;
        if (!catLinks[cid]) catLinks[cid] = [];
        catLinks[cid].push(p);
      }
    }
    return { version: 3, kv, catLinks, itemCount: st.itemCount, dbStats: st };
  }

  /** 2.9.0 分片读取条目（每片默认 5000 条，百万库零爆字符串） */
  function loadChunk(offset = 0, limit = 5000) {
    const d = open();
    const off = Math.max(0, offset | 0);
    const lim = Math.max(1, Math.min(20000, limit | 0));
    const rows = d.prepare('SELECT missing, payload_json FROM items ORDER BY id ASC LIMIT ? OFFSET ?').all(lim, off);
    return {
      items: rows.map((r) => overlayMissingJson(r.payload_json, r.missing)),
      offset: off,
      count: rows.length,
      hasMore: rows.length === lim
    };
  }

  /** 2.9.0 按路径批量查回完整条目（AI / 找相似 / 收集篮在超大库分页模式下按需取详情） */
  function getByPaths(paths) {
    const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
    if (!list.length) return [];
    const d = open();
    const out = [];
    const CHUNK = 400;
    for (let i = 0; i < list.length; i += CHUNK) {
      const slice = list.slice(i, i + CHUNK);
      const qs = slice.map(() => '?').join(',');
      const rows = d.prepare(`SELECT missing, payload_json FROM items WHERE path IN (${qs})`).all(...slice);
      for (const r of rows) out.push(overlayMissingJson(r.payload_json, r.missing));
    }
    return out;
  }

  function getItemDetail(filePath) {
    if (typeof filePath !== 'string' || !filePath) return null;
    const d = open();
    const r = d.prepare('SELECT missing, payload_json FROM items WHERE path = ?').get(filePath);
    return r ? overlayMissingJson(r.payload_json, r.missing) : null;
  }

  /** 2.9.0 第二阶段多 TB 级 SQLite 侧栏聚合统计（200 万条亦毫秒级返回） */
  function getSidebarStats(aiCatIds = []) {
    const d = open();
    const agg = d.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN missing != 0 THEN 1 ELSE 0 END) AS missing,
        COALESCE(SUM(size), 0) AS totalBytes,
        COALESCE(SUM(CASE WHEN duration > 0 THEN duration ELSE 0 END), 0) AS totalDur,
        SUM(CASE WHEN duration > 0 THEN 1 ELSE 0 END) AS knownDur
      FROM items
    `).get();
    const catRows = d.prepare('SELECT category_id, COUNT(*) AS c FROM items GROUP BY category_id').all();
    const catCounts = {};
    let uncatCount = 0;
    for (const r of catRows) {
      const k = String(r.category_id || '');
      if (!k) uncatCount += r.c;
      else catCounts[k] = r.c;
    }
    if (hasAnyCatLinks(d)) {
      const linkRows = d.prepare('SELECT l.category_id, COUNT(*) AS c FROM category_links l JOIN items i ON i.path = l.item_path WHERE i.category_id != l.category_id GROUP BY l.category_id').all();
      for (const r of linkRows) {
        const k = String(r.category_id || '');
        if (k) catCounts[k] = (catCounts[k] || 0) + (Number(r.c) || 0);
      }
    }
    const fmtRows = d.prepare("SELECT UPPER(ext) AS ext, COUNT(*) AS c FROM items WHERE ext != '' GROUP BY UPPER(ext) ORDER BY c DESC").all();
    const fmtCounts = {};
    for (const r of fmtRows) fmtCounts[r.ext] = r.c;
    let aiCount = 0;
    if (Array.isArray(aiCatIds) && aiCatIds.length) {
      for (const id of aiCatIds) aiCount += (catCounts[id] || 0);
    }
    return {
      total: Number(agg.total) || 0,
      missing: Number(agg.missing) || 0,
      totalBytes: Number(agg.totalBytes) || 0,
      totalDur: Number(agg.totalDur) || 0,
      knownDur: Number(agg.knownDur) || 0,
      uncatCount,
      catCounts,
      fmtCounts,
      aiCount
    };
  }

  function splitSearchAlts(rawAlts, exact = false) {
    return splitSearchAltsHelper(rawAlts, exact, false);
  }

  /** 3.2.1 / 3.7.0 多 TB 级 SQLite 分页检索与排序引擎（CJK Bigram FTS5 优先 + 有序 Int32Array LRU 缓存） */
  function queryPage(opts = {}) {
    const d = open();
    return executeQueryPage(d, opts, queryIdCache, QUERY_CACHE_MAX);
  }

  /** 3.7.0 轻量查出当前视图全部匹配路径（megaMode Ctrl+A 全选） */
  function queryAllPaths(opts = {}, maxLimit = 50000) {
    const d = open();
    return executeQueryPaths(d, opts, maxLimit);
  }

  /** 3.6.0 大库 AI 检索多路精准召回：核心词 AND 交集 + 目标库必达 + FTS5 BM25 相关性排序 + 中文多词加权 + 目录多样性配额 */
  function aiCandidates(opts = {}) {
    const d = open();
    const limit = Math.max(20, Math.min(900, Number(opts.limit) || 640));
    const query = String(opts.query || '').trim();
    const rawKeywords = Array.isArray(opts.keywords) ? opts.keywords : [];
    const rawTerms = Array.isArray(opts.terms) ? opts.terms : [];
    const queryTokens = query ? query.split(/[\s,，、;；/]+/).filter(Boolean) : [];
    const coreGroups = Array.isArray(opts.coreGroups) ? opts.coreGroups.filter((g) => Array.isArray(g) && g.length).slice(0, 5) : [];
    const ucsCatIds = Array.isArray(opts.ucsCatIds) ? opts.ucsCatIds.filter(Boolean).slice(0, 14) : [];
    const targetLibs = Array.isArray(opts.targetLibs) ? opts.targetLibs.filter(Boolean).slice(0, 12) : [];
    const avoid = Array.isArray(opts.avoid) ? opts.avoid.filter(Boolean).slice(0, 12) : [];

    d.exec('DROP TABLE IF EXISTS _ai_ids; CREATE TEMP TABLE _ai_ids (id INTEGER PRIMARY KEY, prio INTEGER DEFAULT 10, score REAL DEFAULT 0);');
    const stUpsert = d.prepare(
      'INSERT INTO _ai_ids(id, prio, score) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET prio = MIN(_ai_ids.prio, excluded.prio), score = MAX(_ai_ids.score, excluded.score)'
    );

    const runFtsBm25 = (expr, prio, baseScore, cap) => {
      if (!expr) return;
      try {
        const hits = d.prepare('SELECT rowid AS id, bm25(items_fts) AS r FROM items_fts WHERE items_fts MATCH ? ORDER BY r ASC LIMIT ?').all(expr, cap);
        for (let idx = 0; idx < hits.length; idx++) {
          const rankScore = baseScore + Math.max(0, 25 - idx * 0.08) + Math.min(25, Math.max(0, -Number(hits[idx].r || 0)));
          stUpsert.run(hits[idx].id, prio, rankScore);
        }
      } catch { /* ignore malformed FTS expr */ }
    };

    // 拆分中文 2-3 字核心词，解决中文无空格词组漏召回问题（如「铁门开关」「关节摩擦」）
    const extractCjkWords = (arr) => {
      const out = [];
      const seen = new Set();
      const push = (w) => { if (w && !seen.has(w)) { seen.add(w); out.push(w); } };
      for (const raw of arr) {
        const s = String(raw || '').trim();
        if (!/[\u4e00-\u9fff]/.test(s)) continue;
        const runs = s.match(/[\u4e00-\u9fff]+/g) || [];
        for (const r of runs) {
          if (r.length <= 4) push(r);
          if (r.length >= 4) {
            for (let i = 0; i + 2 <= r.length; i += 2) push(r.slice(i, i + 2));
            for (let i = 1; i + 2 <= r.length && out.length < 24; i += 2) push(r.slice(i, i + 2));
          }
        }
      }
      return out.slice(0, 18);
    };

    // 0) 核心概念组 AND 交集召回（最高优先级 prio=0：同时命中「门+铁/金属」或「门+摩擦/吱呀」优先排最前）
    if (coreGroups.length >= 2) {
      const ftsGroups = coreGroups
        .map((g) => splitSearchAlts(g.slice(0, 12), false).fts.slice(0, 8))
        .filter((g) => g.length > 0);
      if (ftsGroups.length >= 3) {
        const tripleExpr = ftsGroups.slice(0, 3).map((g) => '(' + g.join(' OR ') + ')').join(' AND ');
        runFtsBm25(tripleExpr, 0, 120, Math.ceil(limit * 0.5));
      }
      for (let a = 0; a < ftsGroups.length && a < 4; a++) {
        for (let b = a + 1; b < ftsGroups.length && b < 4; b++) {
          const pairExpr = `(${ftsGroups[a].join(' OR ')}) AND (${ftsGroups[b].join(' OR ')})`;
          runFtsBm25(pairExpr, 0, 95, Math.ceil(limit * 0.45));
        }
      }
      // 中文多概念组 AND 交集
      const cjkGroups = coreGroups
        .map((g) => extractCjkWords(g).slice(0, 6))
        .filter((g) => g.length > 0);
      if (cjkGroups.length >= 2) {
        const g1 = cjkGroups[0];
        const g2 = cjkGroups[1];
        const mkGrp = (grp, params) => '(' + grp.map((w) => {
          const pat = `%${w}%`;
          params.push(pat, pat, pat);
          return '(name LIKE ? OR dir LIKE ? OR tags_text LIKE ?)';
        }).join(' OR ') + ')';
        const pAnd = [];
        const c1 = mkGrp(g1, pAnd);
        const c2 = mkGrp(g2, pAnd);
        try {
          const hits = d.prepare(`SELECT id FROM items WHERE missing = 0 AND ${c1} AND ${c2} LIMIT ?`).all(...pAnd, Math.ceil(limit * 0.4));
          for (const h of hits) stUpsert.run(h.id, 0, 92);
        } catch { /* ignore */ }
      }
    }

    const kwSplit = splitSearchAlts([...queryTokens, ...rawKeywords].slice(0, 36), false);
    const termSplit = splitSearchAlts(rawTerms.slice(0, 56), false);

    // 1) 目标库定向必达召回（prio=1：不再受 cnt < limit 截断，每个 AI 选中的目录都保证有代表候选！）
    if (targetLibs.length) {
      const perLibCap = Math.max(24, Math.ceil((limit * 0.36) / Math.max(1, targetLibs.length)));
      const kwHints = [...new Set([...rawKeywords, ...queryTokens, ...rawTerms.slice(0, 12)])]
        .map((w) => String(w || '').trim().toLowerCase())
        .filter((w) => w.length >= 2)
        .slice(0, 10);
      for (const lib of targetLibs.slice(0, 10)) {
        const segs = String(lib).split(/\s*\/\s*/).map((s) => s.trim()).filter(Boolean);
        if (!segs.length) continue;
        const dirCond = segs.length >= 2 ? '(dir LIKE ? AND dir LIKE ?)' : 'dir LIKE ?';
        const dirParams = segs.length >= 2 ? [`%${segs[0]}%`, `%${segs[segs.length - 1]}%`] : [`%${segs[0]}%`];
        let got = 0;
        // 先在目标库里找命中关键词的素材
        if (kwHints.length) {
          const kwClauses = [];
          const kwParams = [...dirParams];
          for (const kw of kwHints.slice(0, 8)) {
            const pat = `%${kw}%`;
            kwClauses.push('(LOWER(name) LIKE ? OR LOWER(tags_text) LIKE ?)');
            kwParams.push(pat, pat);
          }
          try {
            const hits = d.prepare(`SELECT id FROM items WHERE missing = 0 AND ${dirCond} AND (${kwClauses.join(' OR ')}) ORDER BY rating DESC, id ASC LIMIT ?`).all(...kwParams, perLibCap);
            for (const h of hits) { stUpsert.run(h.id, 1, 74); got++; }
          } catch { /* ignore */ }
        }
        // 目标库代表补齐（确保即使文件名全是编号也能进候选）
        if (got < perLibCap) {
          try {
            const reps = d.prepare(`SELECT id FROM items WHERE missing = 0 AND ${dirCond} ORDER BY rating DESC, id ASC LIMIT ?`).all(...dirParams, perLibCap - got);
            for (const h of reps) stUpsert.run(h.id, 2, 46);
          } catch { /* ignore */ }
        }
      }
    }

    // 2) UCS CatID 索引召回（按 CatID 均分限额，防止单一超大分类占满配额）
    if (ucsCatIds.length) {
      const perCat = Math.max(32, Math.ceil((limit * 0.42) / Math.max(1, ucsCatIds.length)));
      const stUcs = d.prepare('SELECT id FROM items WHERE +missing = 0 AND (ucs_cat_id = ? OR ucs_cat_id LIKE ?) ORDER BY rating DESC, id ASC LIMIT ?');
      for (const cid of ucsCatIds) {
        const up = String(cid).toUpperCase();
        const hits = stUcs.all(up, `${up}%`, perCat);
        for (const h of hits) stUpsert.run(h.id, 1, 66);
      }
    }

    // 3) FTS5 BM25 相关性排序召回：核心关键词(prio=2)优先于宽泛扩展词(prio=3)
    if (kwSplit.fts.length) {
      for (let i = 0; i < Math.min(kwSplit.fts.length, 32); i += 8) {
        runFtsBm25(kwSplit.fts.slice(i, i + 8).join(' OR '), 2, 58, Math.ceil(limit * 0.85));
      }
    }
    if (termSplit.fts.length) {
      const kwSet = new Set(kwSplit.fts);
      const extraFts = termSplit.fts.filter((t) => !kwSet.has(t));
      for (let i = 0; i < Math.min(extraFts.length, 40); i += 10) {
        runFtsBm25(extraFts.slice(i, i + 10).join(' OR '), 3, 38, Math.ceil(limit * 0.85));
      }
    }

    // 4) 中文 / 日韩文精准 + 多词加权召回（覆盖中文文件名与中文目录名）
    const cjkWords = extractCjkWords([...queryTokens, ...rawKeywords, ...rawTerms, ...kwSplit.likes, ...termSplit.likes]);
    if (cjkWords.length) {
      const hitCounts = new Map();
      const stCjk = d.prepare('SELECT id FROM items WHERE missing = 0 AND (name LIKE ? OR dir LIKE ? OR notes LIKE ? OR tags_text LIKE ?) LIMIT ?');
      const perWord = Math.max(50, Math.ceil(limit * 0.55));
      for (const w of cjkWords) {
        const pat = `%${w}%`;
        try {
          const rowsCjk = stCjk.all(pat, pat, pat, pat, perWord);
          for (const h of rowsCjk) hitCounts.set(h.id, (hitCounts.get(h.id) || 0) + 1);
        } catch { /* ignore */ }
      }
      for (const [id, cnt] of hitCounts.entries()) {
        stUpsert.run(id, cnt >= 2 ? 1 : 3, 35 + Math.min(5, cnt) * 16);
      }
    }

    const where = ['i.missing = 0'];
    const params = [];
    const categoryIds = Array.isArray(opts.categoryIds) ? opts.categoryIds.filter(Boolean) : [];
    if (categoryIds.length) {
      where.push(`i.category_id IN (${categoryIds.map(() => '?').join(',')})`);
      params.push(...categoryIds);
    }
    applyAdvFilterSql(opts.advFilter || null, where, params);
    const maxRatingOpt = Number(opts.maxRating);
    if (Number.isFinite(maxRatingOpt) && maxRatingOpt > 0 && maxRatingOpt < 5) {
      where.push('i.rating <= ?');
      params.push(maxRatingOpt);
    }
    const minDurOpt = Number(opts.minDur);
    if (Number.isFinite(minDurOpt) && minDurOpt > 0) {
      where.push('i.duration >= ?');
      params.push(minDurOpt);
    }
    const maxDurOpt = Number(opts.maxDur);
    if (Number.isFinite(maxDurOpt) && maxDurOpt > 0) {
      where.push('i.duration > 0 AND i.duration <= ?');
      params.push(maxDurOpt);
    }
    for (const ex of avoid) {
      const pat = `%${String(ex).toLowerCase()}%`;
      where.push('NOT (LOWER(i.name) LIKE ? OR LOWER(i.notes) LIKE ? OR LOWER(i.tags_text) LIKE ?)');
      params.push(pat, pat, pat);
    }

    const hasSearchSignals = !!(
      query || rawKeywords.length || rawTerms.length || coreGroups.length || ucsCatIds.length || targetLibs.length
    );
    const sortBy = String(opts.sortBy || '').toLowerCase();
    const directOrder = sortBy === 'rating'
      ? 'i.rating DESC, i.duration DESC, i.id ASC'
      : (sortBy === 'duration'
        ? 'i.duration DESC, i.id ASC'
        : (sortBy === 'name'
          ? 'LOWER(i.name) ASC, i.id ASC'
          : 'i.rating DESC, i.id ASC'));

    // 3.7.0 纯筛选无关键词查询（如 Copilot "找出评分前5的音效"）：直接查 items 表，避免 JOIN 空 _ai_ids 返回 0 条
    let rawRows;
    if (!hasSearchSignals) {
      rawRows = d.prepare(`
        SELECT i.dir, i.payload_json
        FROM items i
        WHERE ${where.join(' AND ')}
        ORDER BY ${directOrder}
        LIMIT ?
      `).all(...params, limit);
    } else {
      const aiOrder = sortBy === 'rating'
        ? 'i.rating DESC, a.prio ASC, a.score DESC, i.id ASC'
        : 'a.prio ASC, a.score DESC, i.rating DESC, i.id ASC';
      // 多取 3 倍候选再做单目录配额均衡，防止某个 5000 条超大金属库挤掉门/铁门目录
      rawRows = d.prepare(`
        SELECT i.dir, i.payload_json
        FROM _ai_ids a
        JOIN items i ON i.id = a.id
        WHERE ${where.join(' AND ')}
        ORDER BY ${aiOrder}
        LIMIT ?
      `).all(...params, limit * 3);
    }

    const perDirCap = (!hasSearchSignals || categoryIds.length) ? limit : Math.max(24, Math.ceil(limit / 14));
    const dirSeen = new Map();
    const picked = [];
    const overflow = [];
    for (const r of rawRows) {
      const dk = String(r.dir || '').toLowerCase();
      const c = dirSeen.get(dk) || 0;
      const cleanJson = overlayMissingJson(r.payload_json, 0);
      if (c < perDirCap) {
        dirSeen.set(dk, c + 1);
        picked.push(cleanJson);
        if (picked.length >= limit) break;
      } else {
        overflow.push(cleanJson);
      }
    }
    if (picked.length < limit && overflow.length) {
      for (const p of overflow) {
        picked.push(p);
        if (picked.length >= limit) break;
      }
    }

    const total = Number(d.prepare('SELECT COUNT(*) AS c FROM items WHERE missing = 0').get().c) || 0;
    return { total, items: picked };
  }

  /** 3.6.0 大库目录聚合清单（支持查询词优先匹配全库所有中英文目录 + 大库代表兜底，彻底杜绝小目录被大库挤出视野） */
  function sampleCatalog(arg = 60) {
    const d = open();
    const isObj = arg && typeof arg === 'object';
    const maxDirs = Math.max(10, Math.min(400, Number(isObj ? arg.maxDirs : arg) || 60));
    const query = isObj ? String(arg.query || '').trim() : '';
    const terms = isObj && Array.isArray(arg.terms) ? arg.terms : [];

    if (!query && !terms.length) {
      const rows = d.prepare('SELECT dir, COUNT(*) AS c FROM items WHERE missing = 0 AND dir != \'\' GROUP BY dir ORDER BY c DESC LIMIT ?').all(Math.max(40, Math.min(400, maxDirs * 4)));
      return rows.map((r) => ({ dir: r.dir, count: Number(r.c) || 0 }));
    }

    // 提取全部检索词（英文词 + 中文 2 字词），扫全库全部目录（通常几百到几千个，SQLite <15ms）
    const tokenSet = new Set();
    const addTok = (raw) => {
      const s = String(raw || '').trim().toLowerCase();
      if (!s) return;
      if (/[\u4e00-\u9fff]/.test(s)) {
        const runs = s.match(/[\u4e00-\u9fff]+/g) || [];
        for (const r of runs) {
          if (r.length <= 4) tokenSet.add(r);
          if (r.length >= 2) {
            for (let i = 0; i + 2 <= r.length; i++) tokenSet.add(r.slice(i, i + 2));
          }
        }
      } else {
        for (const p of s.split(/[^a-z0-9]+/)) {
          if (p.length >= 2) tokenSet.add(p);
        }
      }
    };
    for (const t of query.split(/[\s,，、;；/]+/)) addTok(t);
    for (const t of terms.slice(0, 60)) addTok(t);
    const tokens = [...tokenSet].slice(0, 48);

    const allDirs = d.prepare('SELECT dir, COUNT(*) AS c FROM items WHERE missing = 0 AND dir != \'\' GROUP BY dir').all();
    const matched = [];
    const general = [];
    for (const row of allDirs) {
      const dirStr = String(row.dir || '');
      const count = Number(row.c) || 0;
      const segs = dirStr.split(/[\\/]/).filter(Boolean);
      const tail = (segs[segs.length - 1] || '').toLowerCase();
      const parent = (segs.length >= 2 ? segs[segs.length - 2] : '').toLowerCase();
      const fullLo = dirStr.toLowerCase();
      let score = 0;
      let hitCount = 0;
      for (const tok of tokens) {
        if (tail.includes(tok)) {
          score += tok.length >= 3 ? 4.5 : 3.2;
          hitCount++;
        } else if (parent.includes(tok)) {
          score += tok.length >= 3 ? 3.0 : 2.0;
          hitCount++;
        } else if (fullLo.includes(tok)) {
          score += 1.2;
          hitCount++;
        }
      }
      if (hitCount >= 2) score += hitCount * 2.5;
      if (score > 0) matched.push({ dir: dirStr, count, score, matched: true });
      else general.push({ dir: dirStr, count, score: 0, matched: false });
    }

    matched.sort((a, b) => b.score - a.score || b.count - a.count);
    general.sort((a, b) => b.count - a.count);

    const matchQuota = Math.min(matched.length, Math.max(40, Math.ceil(maxDirs * 0.7)));
    const out = matched.slice(0, matchQuota);
    const rem = Math.max(0, maxDirs - out.length);
    if (rem > 0) out.push(...general.slice(0, rem));
    return out.map(({ dir, count, matched: m }) => ({ dir, count, matched: m }));
  }

  /** 3.2.1 大库流式抽样条目（供 AI 定向翻库 / 深度翻库使用） */
  function sampleItems(opts = {}) {
    const d = open();
    const limit = Math.max(1, Math.min(500, Number(opts.limit) || 160));
    const offset = Math.max(0, opts.offset | 0);
    const targetLibs = Array.isArray(opts.targetLibs) ? opts.targetLibs.filter(Boolean).slice(0, 8) : [];
    const where = ['missing = 0'];
    const params = [];
    if (targetLibs.length) {
      const clauses = [];
      for (const lib of targetLibs) {
        const seg = String(lib).split('/').pop().trim();
        if (seg) { clauses.push('dir LIKE ?'); params.push(`%${seg}%`); }
      }
      if (clauses.length) where.push('(' + clauses.join(' OR ') + ')');
    }
    const whereSql = 'WHERE ' + where.join(' AND ');
    const total = Number(d.prepare(`SELECT COUNT(*) AS c FROM items ${whereSql}`).get(...params).c) || 0;
    const rows = d.prepare(`SELECT payload_json FROM items ${whereSql} ORDER BY id ASC LIMIT ? OFFSET ?`).all(...params, limit, offset);
    return { total, offset, items: rows.map((r) => overlayMissingJson(r.payload_json, 0)) };
  }

  /** 3.2.1 大库未建频谱索引的路径按批读取（供后台自动学习与全库索引使用） */
  function getUnindexedSpectralPaths(limit = 600) {
    const d = open();
    const lim = Math.max(1, Math.min(50000, Number(limit) || 600));
    const rows = d.prepare(`
      SELECT i.path
      FROM items i
      LEFT JOIN spectral_features s ON s.path = i.path AND s.algo_ver = 2
      WHERE i.missing = 0 AND s.path IS NULL
      ORDER BY i.id ASC
      LIMIT ?
    `).all(lim);
    return rows.map((r) => r.path);
  }

  /** 3.2.1 / 3.6.2 大库按批游标取丢失条目（支持 afterId 翻页，彻底消除 10,000 条截断上限） */
  function getMissingItemsPage(limit = 20000, afterId = 0) {
    const d = open();
    const lim = Math.max(1, Math.min(50000, Number(limit) || 20000));
    const after = Math.max(0, Number(afterId) || 0);
    const rows = after > 0
      ? d.prepare('SELECT id, missing, payload_json FROM items WHERE missing != 0 AND id > ? ORDER BY id ASC LIMIT ?').all(after, lim)
      : d.prepare('SELECT id, missing, payload_json FROM items WHERE missing != 0 ORDER BY id ASC LIMIT ?').all(lim);
    const lastId = rows.length ? Number(rows[rows.length - 1].id) || after : after;
    return {
      items: rows.map((r) => overlayMissingJson(r.payload_json, r.missing)),
      lastId,
      hasMore: rows.length >= lim
    };
  }

  function getMissingItems(limit = 20000, afterId = 0) {
    return getMissingItemsPage(limit, afterId).items;
  }

  /** 3.6.2 轻量游标分页拉取丢失条目 (id, path)，供大库全量找回不截断、不爆内存 */
  function getMissingPathsPage(afterId = 0, limit = 10000) {
    const d = open();
    const lim = Math.max(1, Math.min(50000, Number(limit) || 10000));
    const after = Math.max(0, Number(afterId) || 0);
    const rows = d.prepare('SELECT id, path FROM items WHERE missing != 0 AND id > ? ORDER BY id ASC LIMIT ?').all(after, lim);
    const lastId = rows.length ? Number(rows[rows.length - 1].id) || after : after;
    return {
      rows: rows.map((r) => ({ id: Number(r.id) || 0, path: String(r.path || '') })),
      lastId,
      hasMore: rows.length >= lim
    };
  }

  /** 3.2.1 大库侧栏分类/资料库/缺失批量 SQLite 事务操作 */
  function batchOp(op = {}) {
    const d = open();
    const type = String(op.type || '');
    let affected = 0;
    d.exec('BEGIN');
    try {
      if (type === 'purgeMissing') {
        const gone = d.prepare('SELECT path FROM items WHERE missing != 0').all().map((x) => x.path);
        const r = d.prepare('DELETE FROM items WHERE missing != 0').run();
        cascadeDeletePaths(d, gone);
        affected = Number(r.changes) || 0;
      } else if (type === 'clearCategory') {
        const ids = Array.isArray(op.catIds) ? op.catIds.filter(Boolean) : [];
        if (ids.length) {
          const upd = d.prepare("UPDATE items SET category_id = '', payload_json = ?, updated_at = ? WHERE id = ?");
          const now = Date.now();
          for (let off = 0; off < ids.length; off += 500) {
            const slice = ids.slice(off, off + 500);
            const qs = slice.map(() => '?').join(',');
            const rows = d.prepare(`SELECT id, payload_json FROM items WHERE category_id IN (${qs})`).all(...slice);
            for (const row of rows) {
              try {
                const obj = JSON.parse(row.payload_json);
                obj.categoryId = null;
                upd.run(JSON.stringify(obj), now, row.id);
                affected++;
              } catch { /* ignore */ }
            }
            if (hasAnyCatLinks(d)) {
              const dr = d.prepare(`DELETE FROM category_links WHERE category_id IN (${qs})`).run(...slice);
              affected += Number(dr.changes) || 0;
            }
          }
          hasCatLinksCache = null;
        }
      } else if (type === 'deleteCategoryItems' || type === 'deleteByCategories') {
        const rawIds = Array.isArray(op.catIds) ? op.catIds : (Array.isArray(op.categoryIds) ? op.categoryIds : []);
        const ids = rawIds.filter(Boolean);
        if (ids.length) {
          for (let off = 0; off < ids.length; off += 500) {
            const slice = ids.slice(off, off + 500);
            const qs = slice.map(() => '?').join(',');
            const gone = d.prepare(`SELECT path FROM items WHERE category_id IN (${qs})`).all(...slice).map((x) => x.path);
            const r = d.prepare(`DELETE FROM items WHERE category_id IN (${qs})`).run(...slice);
            cascadeDeletePaths(d, gone);
            affected += Number(r.changes) || 0;
            if (hasAnyCatLinks(d)) {
              d.prepare(`DELETE FROM category_links WHERE category_id IN (${qs})`).run(...slice);
            }
          }
          hasCatLinksCache = null;
        }
      } else if (type === 'clearAllUserCategories') {
        // 3.3.1 / 3.7.0 清空所有用户分类及其音频并级联清理幽灵频谱/封面/分类链接
        const keepIds = Array.isArray(op.keepCatIds) ? op.keepCatIds.filter(Boolean) : [];
        let r;
        let gone = [];
        if (keepIds.length) {
          const qs = keepIds.map(() => '?').join(',');
          gone = d.prepare(`SELECT path FROM items WHERE category_id != '' AND category_id NOT IN (${qs})`).all(...keepIds).map((x) => x.path);
          r = d.prepare(`DELETE FROM items WHERE category_id != '' AND category_id NOT IN (${qs})`).run(...keepIds);
          if (hasAnyCatLinks(d)) d.prepare(`DELETE FROM category_links WHERE category_id NOT IN (${qs})`).run(...keepIds);
        } else {
          gone = d.prepare("SELECT path FROM items WHERE category_id != ''").all().map((x) => x.path);
          r = d.prepare("DELETE FROM items WHERE category_id != ''").run();
          if (hasAnyCatLinks(d)) d.exec('DELETE FROM category_links');
        }
        cascadeDeletePaths(d, gone);
        hasCatLinksCache = null;
        affected = Number(r.changes) || 0;
      } else if (type === 'mergeCategories') {
        const fromIds = Array.isArray(op.fromIds) ? op.fromIds.filter(Boolean) : [];
        const toId = String(op.toId || '');
        if (fromIds.length && toId) {
          const upd = d.prepare('UPDATE items SET category_id = ?, payload_json = ?, updated_at = ? WHERE id = ?');
          const now = Date.now();
          for (let off = 0; off < fromIds.length; off += 500) {
            const slice = fromIds.slice(off, off + 500);
            const qs = slice.map(() => '?').join(',');
            const rows = d.prepare(`SELECT id, payload_json FROM items WHERE category_id IN (${qs})`).all(...slice);
            for (const row of rows) {
              try {
                const obj = JSON.parse(row.payload_json);
                obj.categoryId = toId;
                upd.run(toId, JSON.stringify(obj), now, row.id);
                affected++;
              } catch { /* ignore */ }
            }
            if (hasAnyCatLinks(d)) {
              d.prepare(`INSERT OR IGNORE INTO category_links(category_id, item_path, added_at) SELECT ?, item_path, added_at FROM category_links WHERE category_id IN (${qs})`).run(toId, ...slice);
              d.prepare(`DELETE FROM category_links WHERE category_id IN (${qs})`).run(...slice);
            }
          }
          hasCatLinksCache = null;
        }
      } else if (type === 'mergeCollections') {
        const fromIds = Array.isArray(op.fromIds) ? op.fromIds.filter(Boolean) : [];
        const toId = String(op.toId || '');
        if (fromIds.length && toId) {
          const fromSet = new Set(fromIds);
          const where = fromIds.map(() => 'collections_json LIKE ?').join(' OR ');
          const params = fromIds.map((id) => `%|${id}|%`);
          const rows = d.prepare(`SELECT id, payload_json FROM items WHERE ${where}`).all(...params);
          const upd = d.prepare('UPDATE items SET collections_json = ?, payload_json = ?, updated_at = ? WHERE id = ?');
          const now = Date.now();
          for (const row of rows) {
            try {
              const obj = JSON.parse(row.payload_json);
              const next = (Array.isArray(obj.collections) ? obj.collections : []).filter((x) => !fromSet.has(x));
              if (!next.includes(toId)) next.push(toId);
              obj.collections = next;
              const colStr = next.length ? ('|' + next.join('|') + '|') : '';
              upd.run(colStr, JSON.stringify(obj), now, row.id);
              affected++;
            } catch { /* ignore */ }
          }
        }
      } else if (type === 'deleteCollections') {
        const ids = Array.isArray(op.colIds) ? op.colIds.filter(Boolean) : [];
        const detachOnlyHere = !!op.detachOnlyHere;
        if (ids.length) {
          const remSet = new Set(ids);
          const where = ids.map(() => 'collections_json LIKE ?').join(' OR ');
          const params = ids.map((id) => `%|${id}|%`);
          const rows = d.prepare(`SELECT id, path, payload_json FROM items WHERE ${where}`).all(...params);
          const del = d.prepare('DELETE FROM items WHERE id = ?');
          const upd = d.prepare('UPDATE items SET collections_json = ?, payload_json = ?, updated_at = ? WHERE id = ?');
          const now = Date.now();
          let detached = 0;
          let kept = 0;
          const gonePaths = [];
          for (const row of rows) {
            try {
              const obj = JSON.parse(row.payload_json);
              const prev = Array.isArray(obj.collections) ? obj.collections : [];
              const next = prev.filter((x) => !remSet.has(x));
              if (detachOnlyHere && prev.length > 0 && next.length === 0) {
                del.run(row.id);
                if (row.path) gonePaths.push(row.path);
                detached++;
              } else {
                obj.collections = next;
                const colStr = next.length ? ('|' + next.join('|') + '|') : '';
                upd.run(colStr, JSON.stringify(obj), now, row.id);
                kept++;
              }
              affected++;
            } catch { /* ignore */ }
          }
          if (gonePaths.length) cascadeDeletePaths(d, gonePaths);
          d.exec('COMMIT');
          invalidateQueryCache();
          const remaining = Number(d.prepare('SELECT COUNT(*) AS c FROM items').get().c) || 0;
          return { ok: true, affected, detached, kept, remaining };
        }
      } else if (type === 'markFound') {
        const paths = Array.isArray(op.paths) ? op.paths.filter(Boolean) : [];
        if (paths.length) {
          const sel = d.prepare('SELECT id, payload_json FROM items WHERE path = ?');
          const upd = d.prepare('UPDATE items SET missing = 0, payload_json = ?, updated_at = ? WHERE id = ?');
          const now = Date.now();
          for (const p of paths) {
            const row = sel.get(p);
            if (!row) continue;
            try {
              const obj = JSON.parse(row.payload_json);
              obj.missing = false;
              upd.run(JSON.stringify(obj), now, row.id);
              affected++;
            } catch { /* ignore */ }
          }
        }
      } else if (type === 'markMissing') {
        const paths = Array.isArray(op.paths) ? op.paths.filter(Boolean) : [];
        if (paths.length) {
          const sel = d.prepare('SELECT id, payload_json FROM items WHERE path = ?');
          const upd = d.prepare('UPDATE items SET missing = 1, payload_json = ?, updated_at = ? WHERE id = ?');
          const now = Date.now();
          for (const p of paths) {
            const row = sel.get(p);
            if (!row) continue;
            try {
              const obj = JSON.parse(row.payload_json);
              obj.missing = true;
              upd.run(JSON.stringify(obj), now, row.id);
              affected++;
            } catch { /* ignore */ }
          }
        }
      } else if (type === 'relinkPaths') {
        const pairs = Array.isArray(op.pairs) ? op.pairs : [];
        if (pairs.length) {
          const sel = d.prepare('SELECT id, path, payload_json FROM items WHERE path = ?');
          const existsNew = d.prepare('SELECT id FROM items WHERE path COLLATE NOCASE = ? LIMIT 1');
          const upd = d.prepare('UPDATE items SET path = ?, name = ?, dir = ?, missing = 0, payload_json = ?, updated_at = ? WHERE id = ?');
          const updSpec = d.prepare('UPDATE OR IGNORE spectral_features SET path = ? WHERE path = ?');
          const updArt = d.prepare('UPDATE OR IGNORE art_index SET path = ? WHERE path = ?');
          const now = Date.now();
          for (const pair of pairs) {
            const oldP = String(pair?.oldPath || '');
            const newP = String(pair?.newPath || '');
            if (!oldP || !newP || oldP === newP) continue;
            const row = sel.get(oldP);
            if (!row) continue;
            const conflict = existsNew.get(newP);
            if (conflict && conflict.id !== row.id) continue;
            try {
              const obj = JSON.parse(row.payload_json);
              const nName = path.basename(newP);
              const nDir = path.dirname(newP);
              obj.path = newP;
              obj.name = nName;
              obj.dir = nDir;
              obj.missing = false;
              upd.run(newP, nName, nDir, JSON.stringify(obj), now, row.id);
              try { updSpec.run(newP, oldP); } catch { /* ignore */ }
              try { updArt.run(newP, oldP); } catch { /* ignore */ }
              if (hasAnyCatLinks(d)) {
                try { d.prepare('UPDATE OR IGNORE category_links SET item_path = ? WHERE item_path = ?').run(newP, oldP); } catch { /* ignore */ }
              }
              try { d.prepare('UPDATE OR IGNORE subclips SET parent_path = ?, updated_at = ? WHERE parent_path = ?').run(newP, now, oldP); } catch { /* ignore */ }
              affected++;
            } catch { /* ignore */ }
          }
        }
      } else if (type === 'setRatingByScope') {
        const now = Date.now();
        const upd = d.prepare('UPDATE items SET rating = ?, payload_json = ?, updated_at = ? WHERE id = ?');
        const prevRatings = [];
        if (Array.isArray(op.pairs) && op.pairs.length) {
          const sel = d.prepare('SELECT id, path, rating, payload_json FROM items WHERE path = ?');
          for (const pair of op.pairs) {
            const p = String(pair?.path || '');
            if (!p) continue;
            const rVal = Math.max(0, Math.min(5, Math.round(Number(pair?.rating) || 0)));
            const row = sel.get(p);
            if (!row) continue;
            try {
              const obj = JSON.parse(row.payload_json);
              obj.rating = rVal;
              upd.run(rVal, JSON.stringify(obj), now, row.id);
              affected++;
            } catch { /* ignore */ }
          }
        } else {
          const rVal = Math.max(0, Math.min(5, Math.round(Number(op.rating) || 0)));
          const catIds = Array.isArray(op.catIds) ? op.catIds.filter(Boolean) : [];
          const paths = Array.isArray(op.paths) ? op.paths.filter(Boolean) : [];
          const seenId = new Set();
          const applyRows = (rows) => {
            for (const row of rows) {
              if (seenId.has(row.id)) continue;
              seenId.add(row.id);
              try {
                const obj = JSON.parse(row.payload_json);
                const oldR = Number(obj.rating ?? row.rating) || 0;
                if (prevRatings.length < 4000) prevRatings.push({ path: row.path, rating: oldR });
                obj.rating = rVal;
                upd.run(rVal, JSON.stringify(obj), now, row.id);
                affected++;
              } catch { /* ignore */ }
            }
          };
          for (let off = 0; off < catIds.length; off += 450) {
            const sl = catIds.slice(off, off + 450);
            const qs = sl.map(() => '?').join(',');
            applyRows(d.prepare(`SELECT id, path, rating, payload_json FROM items WHERE category_id IN (${qs})`).all(...sl));
          }
          for (let off = 0; off < paths.length; off += 450) {
            const sl = paths.slice(off, off + 450);
            const qs = sl.map(() => '?').join(',');
            applyRows(d.prepare(`SELECT id, path, rating, payload_json FROM items WHERE path IN (${qs})`).all(...sl));
          }
        }
        d.exec('COMMIT');
        invalidateQueryCache();
        const remaining = Number(d.prepare('SELECT COUNT(*) AS c FROM items').get().c) || 0;
        return { ok: true, affected, remaining, prevRatings };
      } else if (type === 'setNotesUcsByScope') {
        const now = Date.now();
        const hasNotes = typeof op.notes === 'string';
        const appendNotes = !!op.appendNotes;
        const ucsCatId = typeof op.ucsCatId === 'string' ? op.ucsCatId.trim() : '';
        const ucsCat = typeof op.ucsCat === 'string' ? op.ucsCat.trim() : '';
        const catIds = Array.isArray(op.catIds) ? op.catIds.filter(Boolean) : [];
        const paths = Array.isArray(op.paths) ? op.paths.filter(Boolean) : [];
        const upd = d.prepare('UPDATE items SET notes = ?, ucs_cat_id = ?, ucs_cat = ?, payload_json = ?, updated_at = ? WHERE id = ?');
        const seenId = new Set();
        const applyRows = (rows) => {
          for (const row of rows) {
            if (seenId.has(row.id)) continue;
            seenId.add(row.id);
            try {
              const obj = JSON.parse(row.payload_json);
              if (hasNotes) {
                const prevN = String(obj.notes || '').trim();
                obj.notes = (appendNotes && prevN) ? `${prevN} ${op.notes.trim()}`.trim() : op.notes.trim();
              }
              if (ucsCatId) {
                obj.ucsCatId = ucsCatId;
                if (!obj.ucs || typeof obj.ucs !== 'object') obj.ucs = {};
                obj.ucs.catId = ucsCatId;
                if (ucsCat) obj.ucs.category = ucsCat;
              }
              upd.run(String(obj.notes || ''), String(obj.ucsCatId || row.ucs_cat_id || ''), String(obj.ucs?.category || row.ucs_cat || ''), JSON.stringify(obj), now, row.id);
              affected++;
            } catch { /* ignore */ }
          }
        };
        for (let off = 0; off < catIds.length; off += 450) {
          const sl = catIds.slice(off, off + 450);
          const qs = sl.map(() => '?').join(',');
          applyRows(d.prepare(`SELECT id, notes, ucs_cat_id, ucs_cat, payload_json FROM items WHERE category_id IN (${qs})`).all(...sl));
        }
        for (let off = 0; off < paths.length; off += 450) {
          const sl = paths.slice(off, off + 450);
          const qs = sl.map(() => '?').join(',');
          applyRows(d.prepare(`SELECT id, notes, ucs_cat_id, ucs_cat, payload_json FROM items WHERE path IN (${qs})`).all(...sl));
        }
      } else if (type === 'linkItemsToCategory') {
        const catId = String(op.catId || '').trim();
        const paths = Array.isArray(op.paths) ? [...new Set(op.paths.filter(Boolean))] : [];
        if (catId && paths.length) {
          const ins = d.prepare('INSERT OR IGNORE INTO category_links(category_id, item_path, added_at) VALUES (?, ?, ?)');
          const selCat = d.prepare('SELECT category_id FROM items WHERE path = ?');
          const now = Date.now();
          for (const p of paths) {
            const existing = selCat.get(p);
            if (!existing) continue;
            if (String(existing.category_id || '') === catId) continue;
            const r = ins.run(catId, p, now);
            affected += Number(r.changes) || 0;
          }
          if (affected > 0) hasCatLinksCache = true;
        }
      } else if (type === 'unlinkItemsFromCategory') {
        const catId = String(op.catId || '').trim();
        const paths = Array.isArray(op.paths) ? op.paths.filter(Boolean) : [];
        if (catId && paths.length) {
          const del = d.prepare('DELETE FROM category_links WHERE category_id = ? AND item_path = ?');
          for (const p of paths) {
            const r = del.run(catId, p);
            affected += Number(r.changes) || 0;
          }
          hasCatLinksCache = null;
        } else if (catId && op.allInCat) {
          const r = d.prepare('DELETE FROM category_links WHERE category_id = ?').run(catId);
          affected += Number(r.changes) || 0;
          hasCatLinksCache = null;
        }
      }
      d.exec('COMMIT');
      invalidateQueryCache();
      const remaining = Number(d.prepare('SELECT COUNT(*) AS c FROM items').get().c) || 0;
      return { ok: true, affected, remaining };
    } catch (err) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function saveDelta(payload) {
    const d = open();
    const upserts = Array.isArray(payload?.upserts) ? payload.upserts : [];
    const deletes = Array.isArray(payload?.deletes) ? payload.deletes : [];
    const kv = payload?.kv && typeof payload.kv === 'object' ? payload.kv : null;
    const allowEmpty = payload?.allowEmpty === true;
    const insertOnly = payload?.insertOnly === true;
    const metaOnly = payload?.metaOnly === true && deletes.length === 0 && !insertOnly;
    const validCatIds = Array.isArray(payload?.validCatIds) ? payload.validCatIds : null;

    const prevCount = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    if (deletes.length && deletes.length >= prevCount && upserts.length === 0 && prevCount > 0 && !allowEmpty) {
      return { ok: false, refused: 'empty-guard', prevCount };
    }

    let inserted = 0;
    let skipped = 0;
    let rebound = 0;
    d.exec('BEGIN');
    try {
      if (deletes.length) {
        const delItem = d.prepare('DELETE FROM items WHERE path = ?');
        for (const p of deletes) {
          if (p) delItem.run(p);
        }
        cascadeDeletePaths(d, deletes);
      }
      if (upserts.length) {
        if (insertOnly) {
          const r = insertNewBatch(d, upserts, validCatIds);
          inserted = r.inserted;
          skipped = r.skipped;
          rebound = r.rebound || 0;
        } else {
          inserted = upsertBatch(d, upserts);
        }
      }
      if (kv) writeKv(d, kv);
      d.exec('COMMIT');
    } catch (err) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    if ((insertOnly ? (inserted > 0 || rebound > 0) : upserts.length > 0) || deletes.length) {
      if (metaOnly) invalidateQueryCacheForMetaOnly();
      else invalidateQueryCache();
    }
    const nextCount = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    return { ok: true, count: nextCount, upserted: inserted, inserted, skipped, rebound, deleted: deletes.length };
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
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
    invalidateQueryCache();
    return { ok: true, count: items.length };
  }

  function ftsSearch(query, limit = 5000) {
    const q = stripSearchNoise(query);
    if (!q) return [];
    const d = open();
    const useSearchFts = searchFtsReadyCache === true || isSearchFtsReady(d);
    const tokens = q.split(/\s+/).filter(Boolean).slice(0, 12);
    if (!tokens.length) return [];
    if (useSearchFts) {
      const parsed = tokens.map((t) => splitSearchAltsHelper([t], false, true)).filter((g) => g.fts.length);
      if (!parsed.length) return [];
      const matchExpr = parsed.map((g) => `(${g.fts.join(' OR ')})`).join(' AND ');
      try {
        const rows = d.prepare('SELECT i.path FROM items_search_fts f JOIN items i ON i.id = f.rowid WHERE items_search_fts MATCH ? LIMIT ?').all(matchExpr, Math.max(1, Math.min(50000, limit | 0)));
        return rows.map((r) => r.path);
      } catch {
        return [];
      }
    }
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
    let dbBytes = 0, walBytes = 0, freelistBytes = 0, autoVacuum = 0;
    try { dbBytes = fs.statSync(dbFile).size; } catch { /* ignore */ }
    try { walBytes = fs.statSync(dbFile + '-wal').size; } catch { /* ignore */ }
    try {
      const fl = Number(d.prepare('PRAGMA freelist_count').get().freelist_count) || 0;
      const ps = Number(d.prepare('PRAGMA page_size').get().page_size) || 4096;
      freelistBytes = fl * ps;
      autoVacuum = Number(d.prepare('PRAGMA auto_vacuum').get().auto_vacuum) || 0;
    } catch { /* ignore */ }
    return { engine: 'sqlite-wal-fts5', dbPath: dbFile, dbBytes, walBytes, freelistBytes, autoVacuum, itemCount, ftsReady: true };
  }

  function vacuum() {
    const d = open();
    d.exec('PRAGMA auto_vacuum = INCREMENTAL; PRAGMA wal_checkpoint(TRUNCATE); VACUUM;');
    return stats();
  }

  function reclaimFreelist(maxPages = 4000) {
    try {
      const d = open();
      const av = Number(d.prepare('PRAGMA auto_vacuum').get().auto_vacuum) || 0;
      if (av === 2) {
        const n = Math.max(200, Math.min(50000, Number(maxPages) || 4000));
        d.exec(`PRAGMA incremental_vacuum(${n});`);
      }
      return stats();
    } catch {
      return null;
    }
  }

  function checkpointTruncate() {
    try {
      const d = open();
      d.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      return true;
    } catch {
      return false;
    }
  }

  function backupTo(destPath) {
    const d = open();
    const target = String(destPath || '');
    if (!target) throw new Error('missing backup destination');
    try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch { /* ignore */ }
    const esc = target.replace(/'/g, "''");
    d.exec(`VACUUM INTO '${esc}';`);
    return { ok: true, path: target, bytes: fs.statSync(target).size };
  }

  /** 2.9.0 流式导出 JSON 备份：百万条零内存峰值，永不触发 V8 512MB 字符串上限 */
  function exportJsonBackup(destPath) {
    const d = open();
    const kv = readAllKv(d);
    const fd = fs.openSync(destPath, 'w');
    let bytes = 0;
    let itemCount = 0;
    const write = (str) => {
      const b = Buffer.from(str, 'utf8');
      fs.writeSync(fd, b);
      bytes += b.length;
    };
    try {
      write('{"version":3,"items":[');
      const stmt = d.prepare('SELECT missing, payload_json FROM items ORDER BY id ASC');
      let buf = [];
      let bufBytes = 0;
      let first = true;
      for (const r of stmt.iterate()) {
        const piece = (first ? '' : ',') + overlayMissingJson(r.payload_json, r.missing);
        first = false;
        buf.push(piece);
        bufBytes += piece.length;
        itemCount++;
        if (bufBytes >= 1024 * 1024) {
          write(buf.join(''));
          buf = [];
          bufBytes = 0;
        }
      }
      if (buf.length) write(buf.join(''));
      write(']');
      for (const k of KV_KEYS) {
        if (k === 'version') continue;
        if (kv[k] !== undefined) write(`,${JSON.stringify(k)}:${JSON.stringify(kv[k])}`);
      }
      write('}');
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    return { ok: true, path: destPath, itemCount, bytes };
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
    } catch (e) { try { d.exec('ROLLBACK'); } catch { /* ignore */ } throw e; }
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

  /** 2.9.0 流式 Top-K 频谱相似检索：百万向量仅占 O(K) 内存，零主进程内存爆炸 */
  function searchSpectralSimilar(target, opts = {}) {
    if (!target || !target.vec || target.vec.length < 36) return [];
    const d = open();
    const mode = opts.mode || 'spectral';
    const limit = Math.max(1, Math.min(200, Number(opts.limit) || 50));
    const minScore = Number(opts.minScore) || 0;
    const tv = target.vec;
    const tDur = Number(target.duration) || 0;
    const tPath = String(target.path || '');
    const excludeSet = opts.excludePaths instanceof Set ? opts.excludePaths : null;
    // 3.7.0 INNER JOIN items 彻底隔离任何历史幽灵向量，杜绝已删素材挤爆「找听感相似」返回 0 条
    const stmt = d.prepare('SELECT s.path, s.duration, s.vec, s.centroid, s.rolloff, s.flatness, s.transient FROM spectral_features s INNER JOIN items i ON i.path = s.path WHERE s.algo_ver = 2 AND i.missing = 0');
    const top = [];
    let worstScore = minScore;
    const alignedCopy = new Uint8Array(144);
    const alignedF32 = new Float32Array(alignedCopy.buffer);

    for (const r of stmt.iterate()) {
      if (r.path === tPath || !r.vec || (excludeSet && excludeSet.has(r.path))) continue;
      const buf = r.vec instanceof Uint8Array ? r.vec : new Uint8Array(r.vec);
      if (buf.byteLength < 144) continue;
      let v;
      if ((buf.byteOffset & 3) === 0) {
        v = new Float32Array(buf.buffer, buf.byteOffset, 36);
      } else {
        alignedCopy.set(buf.subarray(0, 144));
        v = alignedF32;
      }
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
      if (score < worstScore) continue;
      const cand = {
        path: r.path, score, timbre, env, stat,
        centroid: v[32], rolloff: v[33], flatness: v[34], transient: v[35],
        bands: Array.from(v.subarray(0, 16))
      };
      // 有序插入 Top-K 窗口（K <= 200）
      let pos = top.length;
      while (pos > 0 && top[pos - 1].score < score) pos--;
      top.splice(pos, 0, cand);
      if (top.length > limit) top.pop();
      if (top.length === limit) worstScore = Math.max(minScore, top[limit - 1].score);
    }
    return top.map((x) => ({
      path: x.path, score: x.score, timbre: x.timbre, env: x.env, stat: x.stat,
      centroid: x.centroid, flatness: x.flatness, transient: x.transient,
      bands: x.bands,
      tags: describeAcoustic(x.centroid, x.rolloff, x.flatness, x.transient)
    }));
  }

  /** 3.1.0 双音频特性混合 / 嫁接检索（mix: 加权插值；graft: A 音色 + B 包络节奏） */
  function searchSpectralBlend(targetA, targetB, opts = {}) {
    if (!targetA?.vec || targetA.vec.length < 36 || !targetB?.vec || targetB.vec.length < 36) return { results: [], bands: [] };
    const va = targetA.vec;
    const vb = targetB.vec;
    const blendMode = opts.blendMode === 'graft' ? 'graft' : 'mix';
    const alpha = Math.max(0.05, Math.min(0.95, Number.isFinite(Number(opts.alpha)) ? Number(opts.alpha) : 0.5));
    const wa = 1 - alpha;
    const wb = alpha;
    const vec = new Float32Array(36);
    const normRange = (start, len) => {
      let s = 0;
      for (let i = start; i < start + len; i++) s += vec[i] * vec[i];
      const n = Math.sqrt(s);
      if (n > 1e-8) for (let i = start; i < start + len; i++) vec[i] /= n;
    };
    if (blendMode === 'graft') {
      for (let i = 0; i < 16; i++) vec[i] = va[i];
      for (let i = 16; i < 32; i++) vec[i] = vb[i];
      vec[32] = va[32]; vec[33] = va[33]; vec[34] = va[34]; vec[35] = vb[35];
    } else {
      for (let i = 0; i < 32; i++) vec[i] = wa * va[i] + wb * vb[i];
      normRange(0, 16);
      normRange(16, 8);
      normRange(24, 8);
      for (let i = 32; i < 36; i++) vec[i] = wa * va[i] + wb * vb[i];
    }
    const durA = Number(targetA.duration) || 0;
    const durB = Number(targetB.duration) || 0;
    const duration = blendMode === 'graft' ? (durB || durA) : ((durA && durB) ? (wa * durA + wb * durB) : (durA || durB));
    const synthTarget = { path: '', duration, vec };
    const searchMode = blendMode === 'graft' ? 'hybrid' : (opts.mode || 'hybrid');
    const results = searchSpectralSimilar(synthTarget, {
      ...opts,
      mode: searchMode,
      excludePaths: new Set([String(targetA.path || ''), String(targetB.path || '')])
    });
    return {
      results,
      bands: Array.from(vec.subarray(0, 16)),
      tags: describeAcoustic(vec[32], vec[33], vec[34], vec[35])
    };
  }

  function matchSpectralProfile(profile = {}, paths = null) {
    const d = open();
    const { brightness = 'any', texture = 'any', envelope = 'any' } = profile || {};
    const allow = Array.isArray(paths) && paths.length ? new Set(paths) : null;
    const stmt = d.prepare('SELECT path, centroid, rolloff, flatness, transient FROM spectral_features WHERE algo_ver = 2');
    const out = {};
    for (const r of stmt.iterate()) {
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
    const hasNew = d.prepare('SELECT 1 FROM spectral_features WHERE path = ? LIMIT 1');
    const delOld = d.prepare('DELETE FROM spectral_features WHERE path = ?');
    const updPath = d.prepare('UPDATE spectral_features SET path = ?, updated_at = ? WHERE path = ?');
    const now = Date.now();
    let moved = 0;
    d.exec('BEGIN');
    try {
      for (const pair of pairs) {
        const oldP = pair && pair.oldPath ? String(pair.oldPath) : '';
        const newP = pair && pair.newPath ? String(pair.newPath) : '';
        if (!oldP || !newP || oldP === newP) continue;
        if (hasNew.get(newP)) {
          delOld.run(oldP);
          continue;
        }
        const info = updPath.run(newP, now, oldP);
        if (info && info.changes > 0) moved++;
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return moved;
  }

  /** 3.6.0 / 3.7.0 后台低优先级补齐未分析条目（彻底过滤 0 B 文件与 macOS ._ AppleDouble 幽灵文件） */
  function getUnanalyzedPaths(limit = 32, opts = {}) {
    const d = open();
    const n = Math.max(1, Math.min(200, Number(limit) || 32));
    const needSig = !!(opts && opts.needSig);
    const ghostGuard = "AND size > 0 AND name NOT LIKE '._%' AND path NOT LIKE '%\\._%' AND path NOT LIKE '%/._%'";
    if (needSig) {
      return d.prepare(`SELECT path FROM items WHERE missing = 0 ${ghostGuard} AND (duration <= 0 OR audio_sig = '' OR audio_sig IS NULL) ORDER BY (duration <= 0) DESC, added_at DESC LIMIT ?`)
        .all(n).map((r) => r.path).filter(Boolean);
    }
    return d.prepare(`SELECT path FROM items WHERE missing = 0 ${ghostGuard} AND duration <= 0 LIMIT ?`)
      .all(n).map((r) => r.path).filter(Boolean);
  }

  /** 3.6.0 批量写入纯音频载荷指纹（不重写整行 JSON，极速落盘） */
  function updateAudioSigs(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return 0;
    const d = open();
    const st = d.prepare('UPDATE items SET audio_sig = ?, updated_at = ? WHERE path = ?');
    const now = Date.now();
    let n = 0;
    d.exec('BEGIN');
    try {
      for (const pair of pairs) {
        if (!pair || !pair.path || !pair.sig) continue;
        const info = st.run(String(pair.sig), now, String(pair.path));
        if (info && info.changes > 0) n++;
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return n;
  }

  /** 3.6.0 根据音频内容指纹批量查最早入库的已有副本（跨文件名/跨分类查重） */
  function findByAudioSigs(sigs) {
    const clean = [...new Set((Array.isArray(sigs) ? sigs : []).filter((s) => typeof s === 'string' && s.length > 4))];
    if (!clean.length) return {};
    const d = open();
    const out = Object.create(null);
    const CHUNK = 400;
    for (let i = 0; i < clean.length; i += CHUNK) {
      const part = clean.slice(i, i + CHUNK);
      const ph = part.map(() => '?').join(',');
      const rows = d.prepare(`
        SELECT audio_sig, path, name, dir, category_id, added_at, size, duration, sr, ch, bits
        FROM items
        WHERE audio_sig IN (${ph}) AND missing = 0
        ORDER BY added_at ASC, id ASC
      `).all(...part);
      for (const r of rows) {
        if (!r.audio_sig || out[r.audio_sig]) continue;
        out[r.audio_sig] = {
          sig: r.audio_sig,
          path: r.path,
          name: r.name,
          dir: r.dir,
          categoryId: r.category_id || '',
          addedAt: Number(r.added_at) || 0,
          size: Number(r.size) || 0,
          duration: Number(r.duration) || 0,
          sr: Number(r.sr) || 0,
          ch: Number(r.ch) || 0,
          bits: Number(r.bits) || 0
        };
      }
    }
    return out;
  }

  /** 3.6.2 极速检查库中是否已有任意音频指纹（空库/首次大批量导入零寻道直通） */
  function hasAnyAudioSig() {
    const d = open();
    const row = d.prepare("SELECT 1 AS ok FROM items WHERE audio_sig != '' AND audio_sig IS NOT NULL AND missing = 0 LIMIT 1").get();
    return !!(row && row.ok);
  }

  /** 3.6.0 全库查重：找出拥有相同 audio_sig 的所有重复分组（每组第一条为最早入库原件） */
  function findDuplicateAudioSigGroups(limitGroups = 500) {
    const d = open();
    const lim = Math.max(1, Math.min(2000, Number(limitGroups) || 500));
    const sigRows = d.prepare(`
      SELECT audio_sig, COUNT(*) AS cnt
      FROM items
      WHERE audio_sig != '' AND audio_sig IS NOT NULL AND missing = 0
      GROUP BY audio_sig
      HAVING COUNT(*) > 1
      ORDER BY cnt DESC
      LIMIT ?
    `).all(lim);
    if (!sigRows.length) return [];
    const stItems = d.prepare(`
      SELECT path, name, dir, category_id, added_at, size, duration, sr, ch, bits, rating, notes
      FROM items
      WHERE audio_sig = ? AND missing = 0
      ORDER BY added_at ASC, id ASC
    `);
    const groups = [];
    for (const sr of sigRows) {
      const list = stItems.all(sr.audio_sig).map((r) => ({
        path: r.path,
        name: r.name,
        dir: r.dir,
        categoryId: r.category_id || '',
        addedAt: Number(r.added_at) || 0,
        size: Number(r.size) || 0,
        duration: Number(r.duration) || 0,
        sr: Number(r.sr) || 0,
        ch: Number(r.ch) || 0,
        bits: Number(r.bits) || 0,
        rating: Number(r.rating) || 0,
        notes: r.notes || ''
      }));
      if (list.length > 1) {
        groups.push({ sig: sr.audio_sig, original: list[0], duplicates: list.slice(1) });
      }
    }
    return groups;
  }

  function parseDrivePrefixInfo(p) {
    const s = String(p || '');
    const m = /^([A-Za-z]:\\)/.exec(s);
    if (m) return { raw: m[1], norm: m[1].toUpperCase(), bound: m[1].slice(0, 2) + ']', posixRoot: false };
    const unc = /^(\\\\[^\\]+\\[^\\]+\\)/.exec(s);
    if (unc) return { raw: unc[1], norm: unc[1].toUpperCase(), bound: unc[1].slice(0, -1) + ']', posixRoot: false };
    if (s.startsWith('/Volumes/')) {
      const vm = /^(\/Volumes\/[^/]+\/)/.exec(s);
      if (vm) return { raw: vm[1], norm: vm[1], bound: vm[1].slice(0, -1) + '0', posixRoot: false };
    }
    if (s.startsWith('/')) {
      return { raw: '/', norm: '/', bound: '0', posixRoot: true };
    }
    return null;
  }

  /** 3.6.2 O(盘符数) B-tree 跳跃扫描（10 万~100 万条素材 < 2ms 返回所有盘符、抽样路径与在线/缺失状态） */
  function listDriveRootsForSync() {
    const d = open();
    const map = new Map();
    const stNext = d.prepare('SELECT path FROM items WHERE path >= ? ORDER BY path ASC LIMIT 1');
    let cursor = '';
    for (let guard = 0; guard < 128; guard++) {
      const row = stNext.get(cursor);
      if (!row || !row.path) break;
      const p = String(row.path);
      const info = parseDrivePrefixInfo(p);
      let nextCursor = '';
      if (info) {
        let rec = map.get(info.norm);
        if (!rec) {
          rec = { root: info.norm, rawPrefixes: [], _seenRaw: new Set(), samplePaths: [], hasMissing: false, hasOnline: false };
          map.set(info.norm, rec);
        }
        if (!rec._seenRaw.has(info.raw)) {
          rec._seenRaw.add(info.raw);
          rec.rawPrefixes.push({ raw: info.raw, bound: info.bound, posixRoot: info.posixRoot });
        }
        if (info.posixRoot) {
          nextCursor = p < '/Volumes/' ? '/Volumes/' : '0';
        } else {
          nextCursor = info.bound;
        }
      } else {
        nextCursor = p + '\u0001';
      }
      if (!nextCursor || nextCursor <= cursor) break;
      cursor = nextCursor;
    }

    const anyMissing = !!d.prepare('SELECT 1 FROM items WHERE missing = 1 LIMIT 1').get();
    const anyOnline = !!d.prepare('SELECT 1 FROM items WHERE missing = 0 LIMIT 1').get();
    const stSampleAsc = d.prepare('SELECT path FROM items WHERE path >= ? AND path < ? ORDER BY path ASC LIMIT ?');
    const stSampleDesc = d.prepare('SELECT path FROM items WHERE path >= ? AND path < ? ORDER BY path DESC LIMIT ?');
    const stSampleOk = d.prepare('SELECT path FROM items WHERE missing = 0 AND path >= ? AND path < ? LIMIT ?');
    const stSamplePosixAsc = d.prepare("SELECT path FROM items WHERE path >= '/' AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0') ORDER BY path ASC LIMIT ?");
    const stSamplePosixDesc = d.prepare("SELECT path FROM items WHERE path >= '/' AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0') ORDER BY path DESC LIMIT ?");
    const stHasMiss = d.prepare('SELECT 1 FROM items WHERE missing = 1 AND path >= ? AND path < ? LIMIT 1');
    const stHasMissPosix = d.prepare("SELECT 1 FROM items WHERE missing = 1 AND path >= '/' AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0') LIMIT 1");
    const stHasOk = d.prepare('SELECT 1 FROM items WHERE missing = 0 AND path >= ? AND path < ? LIMIT 1');
    const stHasOkPosix = d.prepare("SELECT 1 FROM items WHERE missing = 0 AND path >= '/' AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0') LIMIT 1");

    const out = [];
    for (const rec of map.values()) {
      const sampleSeen = new Set();
      const pushSamples = (rows, maxTotal) => {
        for (const r of rows) {
          if (rec.samplePaths.length >= maxTotal) break;
          const p = r && r.path ? String(r.path) : '';
          if (p && !sampleSeen.has(p)) {
            sampleSeen.add(p);
            rec.samplePaths.push(p);
          }
        }
      };
      for (const rp of rec.rawPrefixes) {
        if (rec.samplePaths.length < 12) {
          // 3.6.2 多段分散抽样（首 4 + 尾 4 + 在线 4），防止仅删掉字母排最前的单个目录就被误判整盘离线
          const headRows = rp.posixRoot ? stSamplePosixAsc.all(4) : stSampleAsc.all(rp.raw, rp.bound, 4);
          pushSamples(headRows, 12);
          const tailRows = rp.posixRoot ? stSamplePosixDesc.all(4) : stSampleDesc.all(rp.raw, rp.bound, 4);
          pushSamples(tailRows, 12);
          if (anyOnline && !rp.posixRoot && rec.samplePaths.length < 12) {
            pushSamples(stSampleOk.all(rp.raw, rp.bound, 4), 12);
          }
        }
        if (anyMissing && !rec.hasMissing) {
          rec.hasMissing = !!(rp.posixRoot ? stHasMissPosix.get() : stHasMiss.get(rp.raw, rp.bound));
        }
        if (anyOnline && !rec.hasOnline) {
          rec.hasOnline = !!(rp.posixRoot ? stHasOkPosix.get() : stHasOk.get(rp.raw, rp.bound));
        }
      }
      out.push({
        root: rec.root,
        rawPrefixes: rec.rawPrefixes,
        samplePaths: rec.samplePaths,
        hasMissing: rec.hasMissing,
        hasOnline: rec.hasOnline
      });
    }
    return out;
  }

  /** 3.6.2 / 3.7.0 分片游标更新单盘 missing 状态（O(N) 覆盖索引键集游标推进，14 万条重连零卡顿） */
  function syncDriveMissingStep(rawPrefixes = [], targetMissing = 1, limit = 5000, cursorState = null) {
    const d = open();
    const list = Array.isArray(rawPrefixes) ? rawPrefixes : [];
    if (!list.length) return 0;
    const lim = Math.max(200, Math.min(20000, Number(limit) || 5000));
    const want = targetMissing ? 1 : 0;
    const now = Date.now();
    const cur = (cursorState && typeof cursorState === 'object') ? cursorState : { prefixIdx: 0, afterPath: '' };
    if (!Number.isInteger(cur.prefixIdx) || cur.prefixIdx < 0) cur.prefixIdx = 0;
    if (typeof cur.afterPath !== 'string') cur.afterPath = '';

    const missCond = want ? 'missing = 0' : 'missing = 1';
    const stRangeFirst = d.prepare(`SELECT id, path FROM items WHERE ${missCond} AND path >= ? AND path < ? ORDER BY path ASC LIMIT ?`);
    const stRangeNext = d.prepare(`SELECT id, path FROM items WHERE ${missCond} AND path > ? AND path < ? ORDER BY path ASC LIMIT ?`);
    const stPosixFirst = d.prepare(`SELECT id, path FROM items WHERE ${missCond} AND path >= '/' AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0') ORDER BY path ASC LIMIT ?`);
    const stPosixNext = d.prepare(`SELECT id, path FROM items WHERE ${missCond} AND path > ? AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0') ORDER BY path ASC LIMIT ?`);
    const stUpd = d.prepare('UPDATE items SET missing = ?, updated_at = ? WHERE id = ?');

    let totalChanges = 0;
    let remaining = lim;
    d.exec('BEGIN');
    try {
      while (cur.prefixIdx < list.length && remaining > 0) {
        const rp = list[cur.prefixIdx];
        const rows = rp.posixRoot
          ? (cur.afterPath ? stPosixNext.all(cur.afterPath, remaining) : stPosixFirst.all(remaining))
          : (cur.afterPath ? stRangeNext.all(cur.afterPath, rp.bound, remaining) : stRangeFirst.all(rp.raw, rp.bound, remaining));
        for (let i = 0; i < rows.length; i++) {
          stUpd.run(want, now, rows[i].id);
        }
        totalChanges += rows.length;
        remaining -= rows.length;
        if (rows.length > 0 && remaining <= 0) {
          cur.afterPath = String(rows[rows.length - 1].path || '');
        } else {
          cur.prefixIdx += 1;
          cur.afterPath = '';
        }
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return totalChanges;
  }

  function countMissing() {
    const d = open();
    return Number(d.prepare('SELECT COUNT(*) AS c FROM items WHERE missing != 0').get().c) || 0;
  }

  /** 3.6.0 / 3.6.2 汇总当前资料库中涉及的盘符、总条数、缺失条数及抽样路径（SQL 聚合提速，供便携记录管理页使用） */
  function listDrivesSummary() {
    const d = open();
    const roots = listDriveRootsForSync();
    if (!roots.length) return [];
    const stAgg = d.prepare(`
      SELECT
        COUNT(*) AS cnt,
        SUM(CASE WHEN missing != 0 THEN 1 ELSE 0 END) AS mc,
        SUM(COALESCE(size, 0)) AS bytes,
        COUNT(DISTINCT CASE WHEN category_id != '' THEN category_id ELSE NULL END) AS catCnt
      FROM items
      WHERE path >= ? AND path < ?
    `);
    const stAggPosix = d.prepare(`
      SELECT
        COUNT(*) AS cnt,
        SUM(CASE WHEN missing != 0 THEN 1 ELSE 0 END) AS mc,
        SUM(COALESCE(size, 0)) AS bytes,
        COUNT(DISTINCT CASE WHEN category_id != '' THEN category_id ELSE NULL END) AS catCnt
      FROM items
      WHERE path >= '/' AND path < '0' AND NOT (path >= '/Volumes/' AND path < '/Volumes0')
    `);
    const out = [];
    for (const drv of roots) {
      let count = 0;
      let missingCount = 0;
      let bytes = 0;
      let catCount = 0;
      for (const rp of drv.rawPrefixes) {
        const r = rp.posixRoot ? stAggPosix.get() : stAgg.get(rp.raw, rp.bound);
        if (!r) continue;
        count += Number(r.cnt) || 0;
        missingCount += Number(r.mc) || 0;
        bytes += Number(r.bytes) || 0;
        catCount = Math.max(catCount, Number(r.catCnt) || 0);
      }
      if (count > 0) {
        out.push({ root: drv.root, count, missingCount, bytes, catCount, samplePaths: drv.samplePaths });
      }
    }
    return out.sort((a, b) => b.count - a.count);
  }

  /** 3.6.2 兼容整盘缺失/恢复同步接口（内部复用索引范围与最新触发器，供直接调用与自动化测试） */
  function syncDriveMissingState(offlineRoots = [], restoreRoots = []) {
    const d = open();
    const offList = [...new Set((Array.isArray(offlineRoots) ? offlineRoots : []).filter(Boolean))];
    const onList = [...new Set((Array.isArray(restoreRoots) ? restoreRoots : []).filter(Boolean))];
    let markedMissing = 0;
    let markedFound = 0;
    if (offList.length || onList.length) {
      const drvByNorm = new Map(listDriveRootsForSync().map((x) => [x.root.toUpperCase(), x]));
      for (const root of offList) {
        const drv = drvByNorm.get(String(root).toUpperCase());
        if (drv) {
          const cur = {};
          while (true) {
            const ch = syncDriveMissingStep(drv.rawPrefixes, 1, 10000, cur);
            markedMissing += ch;
            if (ch < 10000) break;
          }
        }
      }
      for (const root of onList) {
        const drv = drvByNorm.get(String(root).toUpperCase());
        if (drv) {
          const cur = {};
          while (true) {
            const ch = syncDriveMissingStep(drv.rawPrefixes, 0, 10000, cur);
            markedFound += ch;
            if (ch < 10000) break;
          }
        }
      }
      if (markedMissing > 0 || markedFound > 0) invalidateQueryCache();
    }
    const totalMissing = countMissing();
    return { ok: true, markedMissing, markedFound, totalMissing };
  }

  /** 3.7.0 检查本机数据库是否完整载入合并过指定 driveUid（防未完整加载大盘时反向覆盖 .sbcat） */
  function hasLoadedDriveUid(driveUid, minItemCount = 0) {
    const uid = String(driveUid || '').trim();
    if (!uid) return false;
    const d = open();
    const kv = readAllKv(d);
    const pd = kv.portableDrives && typeof kv.portableDrives === 'object' ? kv.portableDrives[uid] : null;
    if (!pd) return false;
    if (pd.fullLoaded === true) {
      const loadedCnt = Number(pd.loadedItemCount) || 0;
      if (minItemCount <= 0 || loadedCnt >= minItemCount) return true;
    }
    return false;
  }

  /** 3.7.0 按 rel 相对路径将新导出档案增量合并进既有盘根档案（绝不因部分子目录导入而丢失大盘其余条目） */
  function mergeCatalogDocs(prevCat, nextCat) {
    if (!prevCat || !Array.isArray(prevCat.items)) return nextCat;
    if (!nextCat || !Array.isArray(nextCat.items)) return prevCat;

    const mergedCats = [];
    const catIds = new Set();
    const catByParentName = new Map();
    const pushCat = (c, remap) => {
      if (!c || !c.id) return null;
      const parentMapped = c.parentId && remap ? (remap.get(c.parentId) || c.parentId) : (c.parentId || null);
      const key = `${parentMapped || ''}||${String(c.name || '').toLowerCase()}`;
      if (catByParentName.has(key)) {
        const hit = catByParentName.get(key);
        if (remap) remap.set(c.id, hit);
        return hit;
      }
      let id = c.id;
      if (catIds.has(id)) {
        id = `cat_m_${crypto.randomBytes(4).toString('hex')}`;
      }
      catIds.add(id);
      catByParentName.set(key, id);
      mergedCats.push({ ...c, id, parentId: parentMapped || null });
      if (remap) remap.set(c.id, id);
      return id;
    };

    for (const c of (Array.isArray(prevCat.categories) ? prevCat.categories : [])) pushCat(c, null);
    const nextCatRemap = new Map();
    const nextCatById = new Map((Array.isArray(nextCat.categories) ? nextCat.categories : []).map((c) => [c.id, c]));
    const ensureNextCat = (cid, depth = 0) => {
      if (!cid || depth > 24) return null;
      if (nextCatRemap.has(cid)) return nextCatRemap.get(cid);
      const node = nextCatById.get(cid);
      if (!node) return cid;
      if (node.parentId) ensureNextCat(node.parentId, depth + 1);
      return pushCat(node, nextCatRemap);
    };
    for (const c of (Array.isArray(nextCat.categories) ? nextCat.categories : [])) ensureNextCat(c.id, 0);

    const mergedCols = [];
    const colIds = new Set();
    const colByName = new Map();
    const nextColRemap = new Map();
    for (const c of (Array.isArray(prevCat.collections) ? prevCat.collections : [])) {
      if (!c || !c.id) continue;
      colIds.add(c.id);
      colByName.set(String(c.name || '').toLowerCase(), c.id);
      mergedCols.push({ ...c });
    }
    for (const c of (Array.isArray(nextCat.collections) ? nextCat.collections : [])) {
      if (!c || !c.id) continue;
      const hit = colByName.get(String(c.name || '').toLowerCase());
      if (hit) { nextColRemap.set(c.id, hit); continue; }
      let id = c.id;
      if (colIds.has(id)) id = `col_m_${crypto.randomBytes(4).toString('hex')}`;
      colIds.add(id);
      colByName.set(String(c.name || '').toLowerCase(), id);
      nextColRemap.set(c.id, id);
      mergedCols.push({ ...c, id });
    }

    const normRel = (r) => String(r || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    const byRel = new Map();
    const orderedRels = [];
    for (const it of prevCat.items) {
      if (!it || !it.rel) continue;
      const k = normRel(it.rel);
      if (!k || byRel.has(k)) continue;
      byRel.set(k, { ...it });
      orderedRels.push(k);
    }

    const unionStrArr = (a, b) => {
      const s = new Set([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])].filter(Boolean));
      return s.size ? [...s] : undefined;
    };

    for (const raw of nextCat.items) {
      if (!raw || !raw.rel) continue;
      const k = normRel(raw.rel);
      if (!k) continue;
      const mappedCat = raw.categoryId ? (nextCatRemap.get(raw.categoryId) || raw.categoryId) : null;
      const mappedCols = Array.isArray(raw.collections) && raw.collections.length
        ? [...new Set(raw.collections.map((cid) => nextColRemap.get(cid) || cid).filter(Boolean))]
        : undefined;
      const prev = byRel.get(k);
      if (!prev) {
        byRel.set(k, { ...raw, categoryId: mappedCat, ...(mappedCols ? { collections: mappedCols } : {}) });
        orderedRels.push(k);
      } else {
        const nextNewer = (Number(raw.updatedAt) || 0) >= (Number(prev.updatedAt) || 0);
        const merged = {
          ...prev,
          ...(nextNewer ? raw : {}),
          rel: prev.rel,
          categoryId: (nextNewer && mappedCat) ? mappedCat : (prev.categoryId || mappedCat || null),
          collections: unionStrArr(prev.collections, mappedCols),
          fav: (prev.fav || raw.fav) ? 1 : 0,
          tags: unionStrArr(prev.tags, raw.tags),
          ucsCats: unionStrArr(prev.ucsCats, raw.ucsCats),
          ucsTags: unionStrArr(prev.ucsTags, raw.ucsTags),
          rating: nextNewer ? (Number(raw.rating) || Number(prev.rating) || 0) : (Number(prev.rating) || Number(raw.rating) || 0),
          notes: nextNewer ? (raw.notes || prev.notes || '') : (prev.notes || raw.notes || ''),
          updatedAt: Math.max(Number(prev.updatedAt) || 0, Number(raw.updatedAt) || 0)
        };
        if (!merged.collections) delete merged.collections;
        if (!merged.tags) delete merged.tags;
        if (!merged.ucsCats) delete merged.ucsCats;
        if (!merged.ucsTags) delete merged.ucsTags;
        byRel.set(k, merged);
      }
    }

    const linkSeen = new Set();
    const mergedLinks = [];
    for (const l of (Array.isArray(prevCat.categoryLinks) ? prevCat.categoryLinks : [])) {
      if (!l || !l.rel || !l.categoryId) continue;
      const lk = `${l.categoryId}||${normRel(l.rel)}`;
      if (linkSeen.has(lk)) continue;
      linkSeen.add(lk);
      mergedLinks.push({ rel: l.rel, categoryId: l.categoryId, addedAt: Number(l.addedAt) || 0 });
    }
    for (const l of (Array.isArray(nextCat.categoryLinks) ? nextCat.categoryLinks : [])) {
      if (!l || !l.rel || !l.categoryId) continue;
      const mappedCid = nextCatRemap.get(l.categoryId) || l.categoryId;
      const lk = `${mappedCid}||${normRel(l.rel)}`;
      if (linkSeen.has(lk)) continue;
      linkSeen.add(lk);
      mergedLinks.push({ rel: l.rel, categoryId: mappedCid, addedAt: Number(l.addedAt) || 0 });
    }

    const mergeHistList = (a, b) => {
      const seen = new Set();
      const out = [];
      for (const x of [...(Array.isArray(b) ? b : []), ...(Array.isArray(a) ? a : [])]) {
        const k = String(x?.id || `${x?.q || x?.name || x?.text || x || ''}||${x?.mode || ''}`).toLowerCase();
        if (k && !seen.has(k)) { seen.add(k); out.push(x); }
      }
      return out.slice(0, 60);
    };

    const mergedItems = orderedRels.map((k) => byRel.get(k));
    return {
      ...nextCat,
      driveUid: prevCat.driveUid || nextCat.driveUid || '',
      schemaVersion: 3,
      itemCount: mergedItems.length,
      categoryCount: mergedCats.length,
      categories: mergedCats,
      collections: mergedCols,
      categoryLinks: mergedLinks,
      aiHistory: mergeHistList(prevCat.aiHistory, nextCat.aiHistory),
      aiSaved: mergeHistList(prevCat.aiSaved, nextCat.aiSaved),
      items: mergedItems
    };
  }

  /** 3.6.0 / 3.7.0 导出指定盘符/根目录的便携档案（完整含 fav / tags / ucsCats / category_links，全部转相对路径） */
  function exportDriveCatalog(drivePrefix, opts = {}) {
    const d = open();
    const rawPre = String(drivePrefix || '').trim();
    const isPosixPre = rawPre.startsWith('/');
    let normPrefix = isPosixPre ? rawPre.replace(/\\/g, '/') : rawPre.replace(/\//g, '\\');
    if (!isPosixPre && /^[A-Za-z]:$/.test(normPrefix)) normPrefix += '\\';
    if (normPrefix && !normPrefix.endsWith('\\') && !normPrefix.endsWith('/')) normPrefix += (isPosixPre ? '/' : '\\');
    const loPrefix = normPrefix.replace(/\\/g, '/').toLowerCase();
    const kv = readAllKv(d);
    const allCats = Array.isArray(kv.categories) ? kv.categories : [];
    const catById = new Map(allCats.map((c) => [c.id, c]));
    const allCols = Array.isArray(kv.collections) ? kv.collections : [];
    const colById = new Map(allCols.map((c) => [c.id, c]));

    const usedCatIds = new Set();
    const usedColIds = new Set();
    const markCatChain = (catId) => {
      let cur = catId;
      let guard = 0;
      while (cur && !usedCatIds.has(cur) && guard++ < 32) {
        usedCatIds.add(cur);
        const c = catById.get(cur);
        cur = c ? c.parentId : null;
      }
    };

    const items = [];
    const st = d.prepare('SELECT path, category_id, fav, audio_sig, updated_at, payload_json FROM items');
    for (const r of st.iterate()) {
      const full = String(r.path || '');
      const fullSlash = full.replace(/\\/g, '/');
      if (loPrefix && !fullSlash.toLowerCase().startsWith(loPrefix)) continue;
      const rel = fullSlash.slice(loPrefix.length).replace(/^\/+/, '');
      if (!rel) continue;
      let obj;
      try { obj = JSON.parse(r.payload_json); } catch { continue; }
      if (!obj) continue;
      const effectiveCatId = (r.category_id && String(r.category_id)) || obj.categoryId || null;
      const updatedAt = Number(r.updated_at || obj.updatedAt || obj.addedAt) || 0;
      const isFav = (Number(r.fav) || (obj.fav ? 1 : 0)) ? 1 : 0;
      const entry = {
        rel,
        name: obj.name || path.basename(full),
        size: Number(obj.size || (obj.meta && obj.meta.size)) || 0,
        mtimeMs: Number(obj.mtimeMs || (obj.meta && obj.meta.mtimeMs)) || 0,
        addedAt: Number(obj.addedAt) || 0,
        updatedAt,
        categoryId: effectiveCatId,
        collections: Array.isArray(obj.collections) && obj.collections.length ? obj.collections : undefined,
        rating: Number(obj.rating) || 0,
        fav: isFav,
        tags: Array.isArray(obj.tags) && obj.tags.length ? obj.tags : undefined,
        notes: obj.notes || '',
        ucsCatId: obj.ucsCatId || null,
        ucsTags: Array.isArray(obj.ucsTags) && obj.ucsTags.length ? obj.ucsTags : undefined,
        ucsCats: Array.isArray(obj.ucsCats) && obj.ucsCats.length ? obj.ucsCats : undefined,
        ucs: obj.ucs || null,
        trim: obj.trim || null,
        fade: obj.fade || null,
        pitchSt: Number(obj.pitchSt) || 0,
        fx: obj.fx || null,
        xyUsed: obj.xyUsed ? 1 : 0,
        fpHash: obj.fpHash || null,
        audioSig: r.audio_sig || obj.audioSig || null,
        meta: obj.meta || null
      };
      items.push(entry);
      if (entry.categoryId) markCatChain(entry.categoryId);
      if (entry.collections) {
        for (const cid of entry.collections) usedColIds.add(cid);
      }
    }

    // 3.7.0 导出该盘关联的 category_links（跨分类挂载）
    const categoryLinks = [];
    if (hasAnyCatLinks(d)) {
      const stLinks = d.prepare('SELECT category_id, item_path, added_at FROM category_links');
      for (const lr of stLinks.iterate()) {
        const full = String(lr.item_path || '');
        const fullSlash = full.replace(/\\/g, '/');
        if (loPrefix && !fullSlash.toLowerCase().startsWith(loPrefix)) continue;
        const rel = fullSlash.slice(loPrefix.length).replace(/^\/+/, '');
        if (!rel || !lr.category_id) continue;
        categoryLinks.push({ rel, categoryId: String(lr.category_id), addedAt: Number(lr.added_at) || 0 });
        markCatChain(String(lr.category_id));
      }
    }

    const categories = allCats
      .filter((c) => c && usedCatIds.has(c.id))
      .map((c) => ({
        id: c.id,
        name: c.name,
        parentId: c.parentId || null,
        auto: c.auto || null,
        pinned: c.pinned ? true : null,
        ...(Number.isFinite(c.order) ? { order: c.order } : {})
      }));
    const collections = allCols.filter((c) => c && usedColIds.has(c.id));
    const includeHistory = opts.includeHistory !== false;
    const driveUid = String(opts.driveUid || '').trim() || `sbdrv_${crypto.randomUUID()}`;
    const revision = Math.max(1, Number(opts.revision) || 1);
    const createdAt = Date.now();
    const prevLineage = Array.isArray(opts.lineage) ? opts.lineage.slice(-11) : [];
    const lineage = [...prevLineage, { device: String(opts.deviceName || ''), at: createdAt, rev: revision }];

    return {
      format: 'soundbin-portable-catalog',
      schemaVersion: 3,
      driveUid,
      revision,
      lineage,
      appVersion: String(opts.appVersion || '3.7.0'),
      createdAt,
      deviceName: String(opts.deviceName || ''),
      sourcePrefix: normPrefix,
      itemCount: items.length,
      categoryCount: categories.length,
      categories,
      collections,
      categoryLinks,
      aiHistory: includeHistory && Array.isArray(kv.aiHistory) ? kv.aiHistory.slice(0, 60) : [],
      aiSaved: includeHistory && Array.isArray(kv.aiSaved) ? kv.aiSaved.slice(0, 60) : [],
      items
    };
  }

  /** 3.6.0 / 3.7.0 将移动硬盘便携档案无损合并到当前设备 SQLite（轻量预读降内存 85% + 完整还原 fav/tags/ucsCats/category_links） */
  function importDriveCatalog(catalog, mountPrefix, opts = {}) {
    if (!catalog || catalog.format !== 'soundbin-portable-catalog' || !Array.isArray(catalog.items)) {
      return { ok: false, error: 'invalid-catalog' };
    }
    const d = open();
    const rawMount = String(mountPrefix || '').trim();
    const isPosixMount = rawMount.startsWith('/');
    let normMount = isPosixMount ? rawMount.replace(/\\/g, '/') : rawMount.replace(/\//g, '\\');
    if (!isPosixMount && /^[A-Za-z]:$/.test(normMount)) normMount += '\\';
    if (normMount && !normMount.endsWith('\\') && !normMount.endsWith('/')) normMount += (isPosixMount ? '/' : '\\');
    if (!isPosixMount && /^[a-z]:\\/.test(normMount)) normMount = normMount[0].toUpperCase() + normMount.slice(1);
    const loMount = normMount.replace(/\\/g, '/').toLowerCase();

    const kv = readAllKv(d);
    const curCats = Array.isArray(kv.categories) ? kv.categories.map((c) => ({ ...c })) : [];
    const curCols = Array.isArray(kv.collections) ? kv.collections.map((c) => ({ ...c })) : [];
    const portableDrives = (kv.portableDrives && typeof kv.portableDrives === 'object' && !Array.isArray(kv.portableDrives))
      ? { ...kv.portableDrives }
      : {};

    const driveUid = String(catalog.driveUid || '').trim() || '';
    const catalogRev = Math.max(1, Number(catalog.revision) || 1);
    const catalogCreatedAt = Number(catalog.createdAt) || Date.now();
    const prevDrive = driveUid && portableDrives[driveUid] ? portableDrives[driveUid] : null;
    const prevMount = prevDrive && typeof prevDrive.mountPrefix === 'string' ? prevDrive.mountPrefix : '';
    const loPrevMount = prevMount ? prevMount.replace(/\\/g, '/').toLowerCase() : '';
    const prevCatIds = new Set(Array.isArray(prevDrive?.catIds) ? prevDrive.catIds : []);
    const isNewerRevision = !!(prevDrive && catalogRev > Number(prevDrive.lastRevision || 0));

    const existingCatIds = new Set(curCats.map((c) => c.id));
    const pinnedCatById = new Map();
    const catByParentName = new Map();
    for (const c of curCats) {
      if (!c || !c.id) continue;
      if (c.pinned) pinnedCatById.set(c.id, c.id);
      catByParentName.set(`${c.parentId || ''}||${String(c.name || '').toLowerCase()}`, c.id);
    }

    const srcCats = Array.isArray(catalog.categories) ? catalog.categories : [];
    const srcCatMap = new Map(srcCats.map((c) => [c.id, c]));
    const catIdRemap = new Map();
    const newlyAddedCatIds = new Set();
    let categoriesAdded = 0;

    const ensureCat = (srcId, depth = 0) => {
      if (!srcId || depth > 24) return null;
      if (catIdRemap.has(srcId)) return catIdRemap.get(srcId);
      const sc = srcCatMap.get(srcId);
      if (!sc) return null;
      if (sc.pinned && pinnedCatById.has(sc.id)) {
        const pid = pinnedCatById.get(sc.id);
        catIdRemap.set(srcId, pid);
        return pid;
      }
      const mappedParent = sc.parentId ? ensureCat(sc.parentId, depth + 1) : null;
      const key = `${mappedParent || ''}||${String(sc.name || '').toLowerCase()}`;
      const hit = catByParentName.get(key);
      if (hit) {
        catIdRemap.set(srcId, hit);
        return hit;
      }
      let newId = sc.id;
      if (!newId || existingCatIds.has(newId)) {
        newId = `cat_imp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      }
      existingCatIds.add(newId);
      newlyAddedCatIds.add(newId);
      curCats.push({
        id: newId,
        name: sc.name || 'Imported',
        parentId: mappedParent || null,
        auto: sc.auto || null,
        pinned: sc.pinned ? true : null,
        ...(Number.isFinite(sc.order) ? { order: sc.order } : {})
      });
      catByParentName.set(key, newId);
      catIdRemap.set(srcId, newId);
      categoriesAdded++;
      return newId;
    };
    for (const sc of srcCats) ensureCat(sc.id, 0);

    const existingColIds = new Set(curCols.map((c) => c.id));
    const colByName = new Map(curCols.map((c) => [String(c.name || '').toLowerCase(), c.id]));
    const colIdRemap = new Map();
    for (const sc of (Array.isArray(catalog.collections) ? catalog.collections : [])) {
      if (!sc || !sc.id) continue;
      const hit = colByName.get(String(sc.name || '').toLowerCase());
      if (hit) { colIdRemap.set(sc.id, hit); continue; }
      let newId = sc.id;
      if (existingColIds.has(newId)) newId = `col_imp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      existingColIds.add(newId);
      curCols.push({ id: newId, name: sc.name || 'Imported', createdAt: sc.createdAt || Date.now() });
      colByName.set(String(sc.name || '').toLowerCase(), newId);
      colIdRemap.set(sc.id, newId);
    }

    // 3.7.0 仅预读轻量列（不读 payload_json），峰值内存直降 85%+；仅在冲突合并时单点读取 payload_json
    const existingByLoPath = new Map();
    const prevDriveByLoRel = new Map();
    const canRelinkPrev = !!(loPrevMount && loPrevMount !== loMount);
    const stAllExist = d.prepare('SELECT id, path, category_id, updated_at, audio_sig, missing FROM items');
    for (const row of stAllExist.iterate()) {
      const p = String(row.path || '');
      if (!p) continue;
      const loP = p.replace(/\\/g, '/').toLowerCase();
      const light = {
        id: row.id,
        path: p,
        category_id: row.category_id,
        updated_at: row.updated_at,
        audio_sig: row.audio_sig,
        missing: row.missing
      };
      existingByLoPath.set(loP, light);
      if (canRelinkPrev && loP.startsWith(loPrevMount)) {
        const relLo = loP.slice(loPrevMount.length).replace(/^\/+/, '');
        if (relLo && !prevDriveByLoRel.has(relLo)) prevDriveByLoRel.set(relLo, light);
      }
    }
    const stGetPayload = d.prepare('SELECT payload_json FROM items WHERE id = ?');

    const validCatSet = new Set(curCats.map((c) => c.id));
    const mode = opts.mode === 'overwrite' ? 'overwrite' : 'merge';
    const upserts = [];
    const deleteOldPaths = [];
    const spectralRelinks = [];
    const seenCatalogLoPaths = new Set();
    const usedMappedCatIds = new Set();
    const resolvedPathByRelLo = new Map();
    let inserted = 0;
    let updated = 0;
    let relinked = 0;
    let skipped = 0;

    for (const raw of catalog.items) {
      if (!raw || !raw.rel) continue;
      const relParts = String(raw.rel).replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
      if (!relParts.length || relParts.some((s) => s === '..' || /^[A-Za-z]:/.test(s))) continue;
      const relNative = isPosixMount ? relParts.join('/') : relParts.join('\\');
      const fullPath = normMount + relNative;
      const loFull = fullPath.replace(/\\/g, '/').toLowerCase();
      const relLoKey = relParts.join('/').toLowerCase();
      if (seenCatalogLoPaths.has(loFull)) continue;
      seenCatalogLoPaths.add(loFull);

      const mappedCat = raw.categoryId ? (catIdRemap.get(raw.categoryId) || null) : null;
      const mappedCols = Array.isArray(raw.collections)
        ? [...new Set(raw.collections.map((cid) => colIdRemap.get(cid)).filter(Boolean))]
        : [];
      const rawUpdatedAt = Number(raw.updatedAt || catalogCreatedAt) || Date.now();

      let ex = existingByLoPath.get(loFull) || null;
      let isRelink = false;
      if (!ex && canRelinkPrev) {
        const prevRow = prevDriveByLoRel.get(relLoKey);
        if (prevRow) {
          ex = prevRow;
          isRelink = true;
        }
      }

      if (ex && mode === 'merge') {
        const payloadRow = stGetPayload.get(ex.id);
        let exObj = null;
        try { exObj = payloadRow ? JSON.parse(payloadRow.payload_json) : null; } catch { exObj = null; }
        if (exObj) {
          const exUpdatedAt = Number(ex.updated_at || exObj.updatedAt || exObj.addedAt) || 0;
          const incomingWins = (rawUpdatedAt > exUpdatedAt + 2000) || (isNewerRevision && rawUpdatedAt >= exUpdatedAt - 2000);
          let changed = false;

          if (isRelink) {
            deleteOldPaths.push(ex.path);
            spectralRelinks.push({ oldPath: ex.path, newPath: fullPath });
            exObj.path = fullPath;
            exObj.name = raw.name || exObj.name || path.basename(fullPath);
            exObj.dir = path.dirname(fullPath);
            changed = true;
          } else {
            exObj.path = ex.path;
            if (!exObj.dir) exObj.dir = path.dirname(ex.path);
          }
          resolvedPathByRelLo.set(relLoKey, exObj.path);

          const exCatId = (ex.category_id && String(ex.category_id)) || exObj.categoryId || null;
          const exCatOrphan = !exCatId || !validCatSet.has(exCatId);
          if (mappedCat && (exCatOrphan || (incomingWins && exCatId !== mappedCat))) {
            exObj.categoryId = mappedCat;
            changed = true;
          }
          if (exObj.categoryId) usedMappedCatIds.add(exObj.categoryId);

          if (mappedCols.length) {
            const curC = Array.isArray(exObj.collections) ? exObj.collections : [];
            const mergedC = [...new Set([...curC, ...mappedCols])];
            if (mergedC.length !== curC.length) { exObj.collections = mergedC; changed = true; }
          }
          if (raw.rating > 0 && (!exObj.rating || (incomingWins && exObj.rating !== raw.rating))) {
            exObj.rating = raw.rating; changed = true;
          }
          if (raw.fav && !exObj.fav) {
            exObj.fav = true; changed = true;
          } else if (incomingWins && raw.fav !== undefined && Boolean(raw.fav) !== Boolean(exObj.fav)) {
            exObj.fav = !!raw.fav; changed = true;
          }
          if (Array.isArray(raw.tags) && raw.tags.length) {
            const curT = Array.isArray(exObj.tags) ? exObj.tags : [];
            const mergedT = [...new Set([...curT, ...raw.tags])];
            if (mergedT.length !== curT.length) { exObj.tags = mergedT; changed = true; }
          }
          if (Array.isArray(raw.ucsCats) && raw.ucsCats.length) {
            const curU = Array.isArray(exObj.ucsCats) ? exObj.ucsCats : [];
            const mergedU = [...new Set([...curU, ...raw.ucsCats])];
            if (mergedU.length !== curU.length) { exObj.ucsCats = mergedU; changed = true; }
          }
          if (raw.notes && (!exObj.notes || (incomingWins && exObj.notes !== raw.notes))) {
            exObj.notes = raw.notes; changed = true;
          }
          if (raw.meta && raw.meta.duration && ((!exObj.meta || !exObj.meta.duration) || incomingWins)) {
            exObj.meta = raw.meta; changed = true;
          }
          if (raw.size && (!exObj.size || (incomingWins && exObj.size !== raw.size))) {
            exObj.size = raw.size; changed = true;
          }
          if (raw.mtimeMs && (!exObj.mtimeMs || (incomingWins && exObj.mtimeMs !== raw.mtimeMs))) {
            exObj.mtimeMs = raw.mtimeMs; changed = true;
          }
          if (raw.ucs && (!exObj.ucs || incomingWins)) {
            exObj.ucs = raw.ucs;
            exObj.ucsCatId = raw.ucsCatId || (raw.ucs && raw.ucs.catId) || null;
            if (Array.isArray(raw.ucsTags) && raw.ucsTags.length) exObj.ucsTags = raw.ucsTags;
            changed = true;
          }
          if (raw.trim && (!exObj.trim || incomingWins)) { exObj.trim = raw.trim; changed = true; }
          if (raw.fade && (!exObj.fade || incomingWins)) { exObj.fade = raw.fade; changed = true; }
          if (Number(raw.pitchSt) && (!Number(exObj.pitchSt) || incomingWins)) { exObj.pitchSt = Number(raw.pitchSt); changed = true; }
          if (raw.fx && (!exObj.fx || incomingWins)) { exObj.fx = raw.fx; changed = true; }
          if (raw.xyUsed && !exObj.xyUsed) { exObj.xyUsed = true; changed = true; }
          if (raw.audioSig && (!exObj.audioSig || !ex.audio_sig || incomingWins)) { exObj.audioSig = raw.audioSig; changed = true; }
          if (raw.fpHash && (!exObj.fpHash || incomingWins)) { exObj.fpHash = raw.fpHash; changed = true; }
          if (exObj.missing || ex.missing) { exObj.missing = false; changed = true; }

          if (changed) {
            exObj.updatedAt = Math.max(exUpdatedAt, rawUpdatedAt);
            upserts.push({ item: exObj, json: JSON.stringify(exObj) });
            if (isRelink) relinked++; else updated++;
          } else {
            skipped++;
          }
          continue;
        }
      }

      if (isRelink && ex) {
        deleteOldPaths.push(ex.path);
        spectralRelinks.push({ oldPath: ex.path, newPath: fullPath });
      }
      const targetPath = (!isRelink && ex && ex.path) ? ex.path : fullPath;
      resolvedPathByRelLo.set(relLoKey, targetPath);
      const itemObj = {
        path: targetPath,
        name: raw.name || path.basename(targetPath),
        size: Number(raw.size) || 0,
        mtimeMs: Number(raw.mtimeMs) || 0,
        addedAt: Number(raw.addedAt) || Date.now(),
        updatedAt: rawUpdatedAt,
        missing: false,
        meta: raw.meta || null,
        collections: mappedCols,
        categoryId: mappedCat,
        ucsCatId: raw.ucsCatId || (raw.ucs && raw.ucs.catId) || null,
        ucsTags: Array.isArray(raw.ucsTags) && raw.ucsTags.length ? raw.ucsTags : null,
        ucsCats: Array.isArray(raw.ucsCats) && raw.ucsCats.length ? raw.ucsCats : null,
        ucs: raw.ucs || null,
        trim: raw.trim || null,
        fade: raw.fade || null,
        pitchSt: Number(raw.pitchSt) || 0,
        fx: raw.fx || null,
        xyUsed: !!raw.xyUsed,
        fpHash: raw.fpHash || null,
        audioSig: raw.audioSig || null,
        rating: Number(raw.rating) || 0,
        fav: !!raw.fav,
        tags: Array.isArray(raw.tags) && raw.tags.length ? raw.tags : [],
        notes: raw.notes || ''
      };
      if (mappedCat) usedMappedCatIds.add(mappedCat);
      upserts.push({ item: itemObj, json: JSON.stringify(itemObj) });
      if (isRelink) relinked++;
      else if (ex) updated++;
      else inserted++;
    }

    // 3.7.0 还原跨分类挂载 category_links
    const linkInserts = [];
    if (Array.isArray(catalog.categoryLinks) && catalog.categoryLinks.length) {
      for (const l of catalog.categoryLinks) {
        if (!l || !l.rel || !l.categoryId) continue;
        const relParts = String(l.rel).replace(/\\/g, '/').split('/').filter((s) => s && s !== '.');
        if (!relParts.length || relParts.some((s) => s === '..' || /^[A-Za-z]:/.test(s))) continue;
        const mappedCid = catIdRemap.get(l.categoryId) || (validCatSet.has(l.categoryId) ? l.categoryId : null);
        if (!mappedCid) continue;
        const relLoKey = relParts.join('/').toLowerCase();
        const relNative = isPosixMount ? relParts.join('/') : relParts.join('\\');
        const itemPath = resolvedPathByRelLo.get(relLoKey) || (normMount + relNative);
        linkInserts.push({ categoryId: mappedCid, itemPath, addedAt: Number(l.addedAt) || Date.now() });
        usedMappedCatIds.add(mappedCid);
      }
    }

    const includeHistory = opts.includeHistory === true;
    const nextKv = { collections: curCols };
    if (includeHistory && Array.isArray(catalog.aiHistory) && catalog.aiHistory.length) {
      const curH = Array.isArray(kv.aiHistory) ? kv.aiHistory : [];
      const seen = new Set(curH.map((x) => String(x?.id || `${x?.q || x?.text || x || ''}||${x?.mode || ''}`).toLowerCase()));
      const mergedH = curH.slice();
      for (const h of catalog.aiHistory) {
        const k = String(h?.id || `${h?.q || h?.text || h || ''}||${h?.mode || ''}`).toLowerCase();
        if (k && !seen.has(k)) { seen.add(k); mergedH.push(h); }
      }
      mergedH.sort((a, b) => (Number(b?.at) || 0) - (Number(a?.at) || 0));
      nextKv.aiHistory = mergedH.slice(0, 60);
    }
    if (includeHistory && Array.isArray(catalog.aiSaved) && catalog.aiSaved.length) {
      const curS = Array.isArray(kv.aiSaved) ? kv.aiSaved : [];
      const seen = new Set(curS.map((x) => String(x?.id || `${x?.q || x?.name || ''}||${x?.mode || ''}`).toLowerCase()));
      const mergedS = curS.slice();
      for (const s of catalog.aiSaved) {
        const k = String(s?.id || `${s?.q || s?.name || ''}||${s?.mode || ''}`).toLowerCase();
        if (k && !seen.has(k)) { seen.add(k); mergedS.push(s); }
      }
      nextKv.aiSaved = mergedS.slice(0, 60);
    }

    let finalCats = curCats;
    let prunedEmptyCats = 0;

    d.exec('BEGIN');
    try {
      if (deleteOldPaths.length) {
        const stDel = d.prepare('DELETE FROM items WHERE path = ?');
        for (const oldP of deleteOldPaths) stDel.run(oldP);
      }
      const BATCH = 2000;
      for (let i = 0; i < upserts.length; i += BATCH) {
        upsertBatch(d, upserts.slice(i, i + BATCH));
      }
      if (linkInserts.length) {
        const stInsLink = d.prepare('INSERT OR IGNORE INTO category_links(category_id, item_path, added_at) VALUES (?, ?, ?)');
        for (const l of linkInserts) stInsLink.run(l.categoryId, l.itemPath, l.addedAt);
        hasCatLinksCache = true;
      }

      const nonEmptyRows = d.prepare("SELECT DISTINCT category_id FROM items WHERE category_id != ''").all();
      const nonEmptyLinkRows = d.prepare("SELECT DISTINCT category_id FROM category_links WHERE category_id != ''").all();
      const catByIdNow = new Map(curCats.map((c) => [c.id, c]));
      const populatedCatIds = new Set();
      for (const r of [...nonEmptyRows, ...nonEmptyLinkRows]) {
        let cur = String(r.category_id || '');
        let guard = 0;
        while (cur && !populatedCatIds.has(cur) && guard++ < 32) {
          populatedCatIds.add(cur);
          const node = catByIdNow.get(cur);
          cur = node ? node.parentId : null;
        }
      }
      finalCats = curCats.filter((c) => {
        if (!c || !c.id) return false;
        if (c.pinned) return true;
        if (populatedCatIds.has(c.id)) return true;
        if (newlyAddedCatIds.has(c.id) || prevCatIds.has(c.id)) {
          prunedEmptyCats++;
          return false;
        }
        return true;
      });
      categoriesAdded = [...newlyAddedCatIds].filter((id) => populatedCatIds.has(id)).length;

      if (driveUid) {
        const trackedCats = [...usedMappedCatIds].filter((id) => populatedCatIds.has(id));
        portableDrives[driveUid] = {
          mountPrefix: normMount,
          lastRevision: Math.max(catalogRev, Number(prevDrive?.lastRevision) || 0),
          lastSyncAt: Date.now(),
          fullLoaded: true,
          loadedItemCount: Math.max(catalog.items.length, Number(prevDrive?.loadedItemCount) || 0),
          deviceName: String(catalog.deviceName || ''),
          catIds: trackedCats.slice(0, 4000)
        };
        nextKv.portableDrives = portableDrives;
      }
      nextKv.categories = finalCats;
      writeKv(d, nextKv);
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    if (spectralRelinks.length) {
      try { relinkSpectralPaths(spectralRelinks); } catch { /* ignore */ }
      try { rewriteKvPathsByPairs(spectralRelinks); } catch { /* ignore */ }
    }
    invalidateQueryCache();
    const total = d.prepare('SELECT COUNT(*) AS c FROM items').get().c;
    return {
      ok: true,
      inserted,
      updated,
      relinked,
      skipped,
      linksImported: linkInserts.length,
      categoriesAdded,
      prunedEmptyCats,
      total,
      driveUid,
      revision: catalogRev,
      categories: finalCats,
      collections: curCols,
      ...(nextKv.aiHistory ? { aiHistory: nextKv.aiHistory } : {}),
      ...(nextKv.aiSaved ? { aiSaved: nextKv.aiSaved } : {})
    };
  }

  function getArtBatch(paths) {
    const d = open();
    const list = Array.isArray(paths) ? paths.filter((p) => typeof p === 'string' && p) : [];
    const out = Object.create(null);
    if (!list.length) return out;
    const CHUNK = 400;
    for (let i = 0; i < list.length; i += CHUNK) {
      const part = list.slice(i, i + CHUNK);
      const ph = part.map(() => '?').join(',');
      const rows = d.prepare(
        `SELECT path, ok, key, ext, mime, bytes, source, from_path, rel, updated_at FROM art_index WHERE path IN (${ph})`
      ).all(...part);
      for (const r of rows) out[r.path] = r;
    }
    return out;
  }

  function upsertArtBatch(rows) {
    const list = Array.isArray(rows) ? rows : [];
    if (!list.length) return 0;
    const d = open();
    const now = Date.now();
    const stmt = d.prepare(`
      INSERT INTO art_index (path, ok, key, ext, mime, bytes, source, from_path, rel, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        ok=excluded.ok, key=excluded.key, ext=excluded.ext, mime=excluded.mime,
        bytes=excluded.bytes, source=excluded.source, from_path=excluded.from_path,
        rel=excluded.rel, updated_at=excluded.updated_at
    `);
    d.exec('BEGIN');
    try {
      for (const r of list) {
        if (!r || !r.path) continue;
        stmt.run(
          String(r.path),
          r.ok ? 1 : 0,
          String(r.key || ''),
          String(r.ext || ''),
          String(r.mime || ''),
          Number(r.bytes) || 0,
          String(r.source || ''),
          String(r.from_path || r.from || ''),
          r.rel ? String(r.rel) : '',
          now
        );
      }
      d.exec('COMMIT');
      return list.length;
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      return 0;
    }
  }

  function clearArtIndex() {
    try {
      const d = open();
      d.exec('DELETE FROM art_index;');
      return true;
    } catch { return false; }
  }

  // =========================================================================
  // 3.6.3 大库极速分片删除、前缀秒重定位（换盘符 1~3 秒恢复 14 万条）与 AI 历史跨盘自愈
  // =========================================================================

  function batchDeleteStep(type, op = {}, limit = 2500) {
    const d = open();
    const lim = Math.max(200, Math.min(20000, Number(limit) || 2500));
    let affected = 0;
    d.exec('BEGIN');
    try {
      let picked = [];
      if (type === 'purgeMissing') {
        picked = d.prepare('SELECT id, path FROM items WHERE missing != 0 LIMIT ?').all(lim);
      } else if (type === 'clearAllUserCategories') {
        const keepIds = Array.isArray(op.keepCatIds) ? op.keepCatIds.filter(Boolean) : [];
        if (keepIds.length) {
          const qs = keepIds.map(() => '?').join(',');
          picked = d.prepare(`SELECT id, path FROM items WHERE category_id != '' AND category_id NOT IN (${qs}) LIMIT ?`).all(...keepIds, lim);
        } else {
          picked = d.prepare("SELECT id, path FROM items WHERE category_id != '' LIMIT ?").all(lim);
        }
      } else if (type === 'deleteCategoryItems' || type === 'deleteByCategories') {
        const rawIds = Array.isArray(op.catIds) ? op.catIds : (Array.isArray(op.categoryIds) ? op.categoryIds : []);
        const ids = rawIds.filter(Boolean).slice(0, 900);
        if (ids.length) {
          const qs = ids.map(() => '?').join(',');
          picked = d.prepare(`SELECT id, path FROM items WHERE category_id IN (${qs}) LIMIT ?`).all(...ids, lim);
        }
      }
      if (picked.length) {
        const CHUNK = 500;
        for (let i = 0; i < picked.length; i += CHUNK) {
          const sl = picked.slice(i, i + CHUNK);
          const qs = sl.map(() => '?').join(',');
          const r = d.prepare(`DELETE FROM items WHERE id IN (${qs})`).run(...sl.map((x) => x.id));
          affected += Number(r.changes) || 0;
        }
        cascadeDeletePaths(d, picked.map((x) => x.path));
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    if (affected > 0) invalidateQueryCache();
    return affected;
  }

  function prefixRangeBounds(prefix) {
    const p = String(prefix || '');
    if (!p) return null;
    const sep = p.endsWith('\\') ? '\\' : (p.endsWith('/') ? '/' : '');
    const norm = sep ? p : (p + (p.includes('\\') || /^[A-Za-z]:/.test(p) ? '\\' : '/'));
    const tailChar = norm.charCodeAt(norm.length - 1);
    const bound = norm.slice(0, -1) + String.fromCharCode(tailChar + 1);
    return { norm, bound };
  }

  function getMissingSamplePaths(limit = 48) {
    const d = open();
    const lim = Math.max(8, Math.min(200, Number(limit) || 48));
    const half = Math.ceil(lim / 2);
    const seen = new Set();
    const out = [];
    const pushRows = (rows) => {
      for (const r of rows) {
        const p = r && r.path ? String(r.path) : '';
        if (p && !seen.has(p)) {
          seen.add(p);
          out.push({ id: Number(r.id) || 0, path: p, name: String(r.name || ''), size: Number(r.size) || 0 });
        }
      }
    };
    pushRows(d.prepare('SELECT id, path, name, size FROM items WHERE missing != 0 ORDER BY id ASC LIMIT ?').all(half));
    pushRows(d.prepare('SELECT id, path, name, size FROM items WHERE missing != 0 ORDER BY id DESC LIMIT ?').all(half));
    return out.slice(0, lim);
  }

  function getMissingLightPage(afterId = 0, limit = 10000) {
    const d = open();
    const lim = Math.max(100, Math.min(50000, Number(limit) || 10000));
    const after = Math.max(0, Number(afterId) || 0);
    const rows = d.prepare('SELECT id, path, name, size FROM items WHERE missing != 0 AND id > ? ORDER BY id ASC LIMIT ?').all(after, lim);
    const lastId = rows.length ? Number(rows[rows.length - 1].id) || after : after;
    return {
      rows: rows.map((r) => ({ id: Number(r.id) || 0, path: String(r.path || ''), name: String(r.name || ''), size: Number(r.size) || 0 })),
      lastId,
      hasMore: rows.length >= lim
    };
  }

  function countMissingByPrefix(oldPrefix) {
    const b = prefixRangeBounds(oldPrefix);
    if (!b) return 0;
    const d = open();
    return Number(d.prepare('SELECT COUNT(*) AS c FROM items WHERE path COLLATE NOCASE >= ? AND path COLLATE NOCASE < ? AND missing != 0').get(b.norm, b.bound).c) || 0;
  }

  function relinkPrefixStep(oldPrefix, newPrefix, limit = 2000, afterId = 0) {
    const ob = prefixRangeBounds(oldPrefix);
    const nb = prefixRangeBounds(newPrefix);
    if (!ob || !nb || ob.norm.toLowerCase() === nb.norm.toLowerCase()) {
      return { affected: 0, skipped: 0, scanned: 0, lastId: afterId, hasMore: false };
    }
    const d = open();
    const lim = Math.max(100, Math.min(10000, Number(limit) || 2000));
    const after = Math.max(0, Number(afterId) || 0);
    const rows = d.prepare(`
      SELECT id, path, payload_json
      FROM items
      WHERE path COLLATE NOCASE >= ? AND path COLLATE NOCASE < ? AND missing != 0 AND id > ?
      ORDER BY id ASC
      LIMIT ?
    `).all(ob.norm, ob.bound, after, lim);
    if (!rows.length) {
      return { affected: 0, skipped: 0, scanned: 0, lastId: after, hasMore: false };
    }
    const targetSep = nb.norm.endsWith('\\') ? '\\' : '/';
    const existsNew = d.prepare('SELECT id FROM items WHERE path COLLATE NOCASE = ? LIMIT 1');
    const upd = d.prepare('UPDATE items SET path = ?, name = ?, dir = ?, missing = 0, payload_json = ?, updated_at = ? WHERE id = ?');
    const delSearchFts = d.prepare('DELETE FROM items_search_fts WHERE rowid = ?');
    const insSearchFts = d.prepare('INSERT INTO items_search_fts(rowid, txt) VALUES (?, ?)');
    const hasSpecNew = d.prepare('SELECT 1 FROM spectral_features WHERE path = ? LIMIT 1');
    const updSpec = d.prepare('UPDATE spectral_features SET path = ?, updated_at = ? WHERE path = ?');
    const delSpec = d.prepare('DELETE FROM spectral_features WHERE path = ?');
    const hasArtNew = d.prepare('SELECT 1 FROM art_index WHERE path = ? LIMIT 1');
    const updArt = d.prepare('UPDATE art_index SET path = ?, updated_at = ? WHERE path = ?');
    const delArt = d.prepare('DELETE FROM art_index WHERE path = ?');
    const now = Date.now();
    let affected = 0;
    let skipped = 0;
    const lastId = Number(rows[rows.length - 1].id) || after;

    d.exec('BEGIN');
    try {
      for (const row of rows) {
        const oldP = String(row.path || '');
        const tail = oldP.slice(ob.norm.length).replace(/[\\/]+/g, targetSep);
        const newP = nb.norm + tail;
        if (!newP || newP === oldP) { skipped++; continue; }
        const conflict = existsNew.get(newP);
        if (conflict && conflict.id !== row.id) { skipped++; continue; }
        try {
          const obj = JSON.parse(row.payload_json);
          const nName = path.basename(newP);
          const nDir = path.dirname(newP);
          obj.path = newP;
          obj.name = nName;
          obj.dir = nDir;
          obj.missing = false;
          upd.run(newP, nName, nDir, JSON.stringify(obj), now, row.id);
          try {
            delSearchFts.run(row.id);
            insSearchFts.run(row.id, buildSearchIndexText(nName, nDir, String(obj.notes || ''), extractTagsText(obj)));
          } catch { /* ignore */ }
          try {
            if (hasSpecNew.get(newP)) delSpec.run(oldP);
            else updSpec.run(newP, now, oldP);
          } catch { /* ignore */ }
          try {
            if (hasArtNew.get(newP)) delArt.run(oldP);
            else updArt.run(newP, now, oldP);
          } catch { /* ignore */ }
          try {
            d.prepare('UPDATE OR IGNORE subclips SET parent_path = ?, updated_at = ? WHERE parent_path = ?').run(newP, now, oldP);
          } catch { /* ignore */ }
          affected++;
        } catch {
          skipped++;
        }
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    if (affected > 0) invalidateQueryCache();
    return { affected, skipped, scanned: rows.length, lastId, hasMore: rows.length >= lim };
  }

  function rewritePathInKvLists(d, mapper) {
    let changedKeys = 0;
    const kv = readAllKv(d);
    const updates = {};
    for (const key of ['aiHistory', 'aiSaved']) {
      const list = Array.isArray(kv[key]) ? kv[key] : null;
      if (!list || !list.length) continue;
      let dirty = false;
      for (const entry of list) {
        if (!entry || !Array.isArray(entry.results)) continue;
        for (const r of entry.results) {
          if (!r || !r.path) continue;
          const mapped = mapper(String(r.path));
          if (mapped && mapped !== r.path) {
            r.path = mapped;
            dirty = true;
          }
        }
      }
      if (dirty) { updates[key] = list; changedKeys++; }
    }
    if (Array.isArray(kv.basket) && kv.basket.length) {
      let dirty = false;
      for (const b of kv.basket) {
        if (!b || !b.path) continue;
        const mapped = mapper(String(b.path));
        if (mapped && mapped !== b.path) {
          b.path = mapped;
          dirty = true;
        }
      }
      if (dirty) { updates.basket = kv.basket; changedKeys++; }
    }
    if (changedKeys > 0) {
      d.exec('BEGIN');
      try {
        writeKv(d, updates);
        d.exec('COMMIT');
      } catch (e) {
        try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      }
    }
    return { changedKeys, updates };
  }

  function rewriteKvPathsByPrefix(oldPrefix, newPrefix) {
    const ob = prefixRangeBounds(oldPrefix);
    const nb = prefixRangeBounds(newPrefix);
    if (!ob || !nb || ob.norm.toLowerCase() === nb.norm.toLowerCase()) return { changedKeys: 0, updates: {} };
    const oldLo = ob.norm.toLowerCase();
    const targetSep = nb.norm.endsWith('\\') ? '\\' : '/';
    const d = open();
    return rewritePathInKvLists(d, (p) => {
      const pNorm = p.replace(/[\\/]+/g, ob.norm.endsWith('\\') ? '\\' : '/');
      if (pNorm.toLowerCase().startsWith(oldLo)) {
        return nb.norm + pNorm.slice(ob.norm.length).replace(/[\\/]+/g, targetSep);
      }
      return p;
    });
  }

  function rewriteKvPathsByPairs(pairs) {
    if (!Array.isArray(pairs) || !pairs.length) return { changedKeys: 0, updates: {} };
    const mapLo = new Map();
    for (const pair of pairs) {
      if (pair && pair.oldPath && pair.newPath && pair.oldPath !== pair.newPath) {
        mapLo.set(String(pair.oldPath).replace(/\//g, '\\').toLowerCase(), String(pair.newPath));
      }
    }
    if (!mapLo.size) return { changedKeys: 0, updates: {} };
    const d = open();
    return rewritePathInKvLists(d, (p) => mapLo.get(String(p).replace(/\//g, '\\').toLowerCase()) || p);
  }

  /**
   * 3.6.3 AI 检索历史 / 收集篮跨盘符 & 清空重导自愈解析器：
   * 精确路径(不区分大小写) -> 去盘符同相对路径(探测全部在线盘符) -> audioSig -> 同名+同大小 -> 同父目录+同名 -> 唯一同名
   */
  function resolvePathsSmart(entries = []) {
    const list = Array.isArray(entries) ? entries.slice(0, 400) : [];
    if (!list.length) return [];
    const d = open();
    const driveRoots = listDriveRootsForSync().map((x) => x.root).filter(Boolean);
    const stExact = d.prepare('SELECT missing, payload_json, path FROM items WHERE path COLLATE NOCASE = ? LIMIT 1');
    const stSig = d.prepare("SELECT missing, payload_json, path FROM items WHERE audio_sig = ? AND audio_sig != '' AND missing = 0 LIMIT 1");
    const stByName = d.prepare('SELECT missing, payload_json, path, size, dir FROM items WHERE name COLLATE NOCASE = ? ORDER BY missing ASC LIMIT 12');

    const stripDrive = (p) => {
      const s = String(p || '');
      const mWin = /^[A-Za-z]:[\\/](.+)$/.exec(s);
      if (mWin) return mWin[1];
      const mVol = /^\/Volumes\/[^/]+\/(.+)$/.exec(s);
      if (mVol) return mVol[1];
      const mUnc = /^\\\\[^\\]+\\[^\\]+\\(.+)$/.exec(s);
      if (mUnc) return mUnc[1];
      return '';
    };

    const out = [];
    for (const raw of list) {
      const e = typeof raw === 'string' ? { path: raw } : (raw || {});
      const oldPath = String(e.path || '');
      if (!oldPath) continue;
      let hit = stExact.get(oldPath);
      let via = 'exact';

      if (!hit) {
        const rel = String(e.relPath || stripDrive(oldPath) || '').replace(/^[\\/]+/, '');
        if (rel) {
          for (const drv of driveRoots) {
            const sep = drv.endsWith('\\') ? '\\' : '/';
            const cand = drv + rel.replace(/[\\/]+/g, sep);
            const r = stExact.get(cand);
            if (r) { hit = r; via = 'drive-rel'; break; }
          }
        }
      }

      if (!hit && e.audioSig) {
        const r = stSig.get(String(e.audioSig));
        if (r) { hit = r; via = 'audio-sig'; }
      }

      if (!hit) {
        const nm = String(e.name || path.basename(oldPath.replace(/\\/g, '/')) || '').trim();
        if (nm) {
          const cands = stByName.all(nm);
          if (cands.length) {
            const wantSize = Number(e.size) || 0;
            const oldSegs = oldPath.replace(/\\/g, '/').split('/').filter(Boolean);
            const oldParent = oldSegs.length >= 2 ? oldSegs[oldSegs.length - 2].toLowerCase() : '';
            const parentOf = (dirStr) => {
              const segs = String(dirStr || '').replace(/\\/g, '/').split('/').filter(Boolean);
              return segs.length ? segs[segs.length - 1].toLowerCase() : '';
            };
            let pick = null;
            if (oldParent && wantSize > 0) {
              pick = cands.find((c) => parentOf(c.dir) === oldParent && Number(c.size) === wantSize);
            }
            if (!pick && oldParent) {
              pick = cands.find((c) => parentOf(c.dir) === oldParent);
            }
            if (!pick && wantSize > 0) {
              pick = cands.find((c) => Number(c.size) === wantSize);
            }
            if (!pick && cands.length === 1) {
              pick = cands[0];
            }
            if (!pick) {
              // 多个同名候选时，优先匹配后缀重合度最高的一条
              const oldLo = oldPath.replace(/\\/g, '/').toLowerCase();
              let bestScore = -1;
              for (const c of cands) {
                const cLo = String(c.path || '').replace(/\\/g, '/').toLowerCase();
                let k = 0;
                while (k < oldLo.length && k < cLo.length && oldLo[oldLo.length - 1 - k] === cLo[cLo.length - 1 - k]) k++;
                if (k > bestScore) { bestScore = k; pick = c; }
              }
            }
            if (pick) { hit = pick; via = 'name'; }
          }
        }
      }

      if (hit) {
        out.push({
          oldPath,
          newPath: String(hit.path || oldPath),
          via,
          itemJson: overlayMissingJson(hit.payload_json, hit.missing)
        });
      }
    }
    return out;
  }

  /** 3.7.0 局域网传音与开放共享仓库：极速统计分类子树 + 单条路径覆盖的在线音频数与总字节（< 2ms） */
  function expandCategoryIdsWithDescendants(allCats, rootIds) {
    const out = new Set();
    const byParent = new Map();
    for (const c of allCats) {
      if (!c || !c.id) continue;
      const p = c.parentId || null;
      if (!byParent.has(p)) byParent.set(p, []);
      byParent.get(p).push(c.id);
    }
    const queue = [];
    for (const raw of (rootIds || [])) {
      const id = String(raw || '').trim();
      if (!id || out.has(id)) continue;
      out.add(id);
      queue.push(id);
    }
    while (queue.length) {
      const cur = queue.shift();
      const kids = byParent.get(cur) || [];
      for (const k of kids) {
        if (!out.has(k)) { out.add(k); queue.push(k); }
      }
    }
    return [...out];
  }

  function loadCategoriesArray(d) {
    try {
      const row = d.prepare("SELECT val FROM kv WHERE key = 'categories'").get();
      if (row && row.val) {
        const arr = JSON.parse(row.val);
        if (Array.isArray(arr)) return arr;
      }
    } catch { /* ignore */ }
    return [];
  }

  function countLanScopeStats(opts = {}) {
    const d = open();
    const allCats = loadCategoriesArray(d);
    const catIds = expandCategoryIdsWithDescendants(allCats, opts.categoryIds || []);
    const paths = [...new Set((opts.paths || []).map((p) => String(p || '').trim()).filter(Boolean))];
    if (!catIds.length && !paths.length) return { count: 0, totalBytes: 0 };

    const catIdSet = new Set(catIds);
    let count = 0;
    let totalBytes = 0;

    // 3.7.0 使用 +missing = 0 阻止 SQLite 误选 idx_items_miss_id 导致 20 万行全表扫描（2100ms → <15ms）
    const CHUNK = 450;
    const extraPaths = [...paths];
    if (catIds.length && hasAnyCatLinks(d)) {
      for (let i = 0; i < catIds.length; i += CHUNK) {
        const sl = catIds.slice(i, i + CHUNK);
        const qs = sl.map(() => '?').join(',');
        const lrows = d.prepare(`SELECT item_path FROM category_links WHERE category_id IN (${qs})`).all(...sl);
        for (const lr of lrows) if (lr && lr.item_path) extraPaths.push(String(lr.item_path));
      }
    }
    for (let i = 0; i < catIds.length; i += CHUNK) {
      const sl = catIds.slice(i, i + CHUNK);
      const qs = sl.map(() => '?').join(',');
      const row = d.prepare(`SELECT COUNT(*) AS c, COALESCE(SUM(size), 0) AS b FROM items WHERE +missing = 0 AND category_id IN (${qs})`).get(...sl);
      if (row) {
        count += Number(row.c) || 0;
        totalBytes += Number(row.b) || 0;
      }
    }
    if (extraPaths.length) {
      const uniqExtra = [...new Set(extraPaths)];
      const seenPaths = new Set();
      for (let i = 0; i < uniqExtra.length; i += CHUNK) {
        const sl = uniqExtra.slice(i, i + CHUNK);
        const qs = sl.map(() => '?').join(',');
        const rows = d.prepare(`SELECT path, size, category_id FROM items WHERE +missing = 0 AND path IN (${qs})`).all(...sl);
        for (const r of rows) {
          const cid = r.category_id ? String(r.category_id) : '';
          if (cid && catIdSet.has(cid)) continue;
          const key = String(r.path || '').toLowerCase();
          if (!key || seenPaths.has(key)) continue;
          seenPaths.add(key);
          count++;
          totalBytes += Number(r.size) || 0;
        }
      }
    }
    return { count, totalBytes };
  }

  /** 3.7.0 局域网传音与开放仓库：按分类子树 + 单条路径提取规范元数据条目（支持 14 万大库，零全库加载） */
  function listLanScopeItems(opts = {}) {
    const d = open();
    const allCats = loadCategoriesArray(d);
    const catIds = expandCategoryIdsWithDescendants(allCats, opts.categoryIds || []);
    const paths = [...new Set((opts.paths || []).map((p) => String(p || '').trim()).filter(Boolean))];
    const includeMissing = !!opts.includeMissing;
    if (!catIds.length && !paths.length) return { categories: allCats, items: [] };

    const seen = new Set();
    const items = [];
    // +missing = 0 确保命中 category_id / path 索引而非全表扫 idx_items_miss_id
    const missClause = includeMissing ? '' : '+missing = 0 AND ';
    const cols = 'path, name, dir, ext, size, duration, sr, ch, bits, category_id, rating, notes, tags_text, ucs_cat_id, ucs_cat, audio_sig';

    const pushRows = (rows, overrideCatId = null) => {
      for (const r of rows) {
        const p = String(r.path || '');
        const key = p.toLowerCase();
        if (!key || seen.has(key)) continue;
        seen.add(key);
        items.push({
          path: p,
          name: String(r.name || ''),
          dir: String(r.dir || ''),
          ext: String(r.ext || ''),
          size: Number(r.size) || 0,
          duration: Number(r.duration) || 0,
          sr: Number(r.sr) || 0,
          ch: Number(r.ch) || 0,
          bits: Number(r.bits) || 0,
          categoryId: overrideCatId || (r.category_id ? String(r.category_id) : null),
          rating: Number(r.rating) || 0,
          notes: String(r.notes || ''),
          tags: String(r.tags_text || '').split(/\s+/).filter(Boolean),
          ucsCatId: String(r.ucs_cat_id || ''),
          ucsCat: String(r.ucs_cat || ''),
          audioSig: String(r.audio_sig || '')
        });
      }
    };

    const CHUNK = 450;
    for (let i = 0; i < catIds.length; i += CHUNK) {
      const sl = catIds.slice(i, i + CHUNK);
      const qs = sl.map(() => '?').join(',');
      pushRows(d.prepare(`SELECT ${cols} FROM items WHERE ${missClause}category_id IN (${qs}) ORDER BY name COLLATE NOCASE ASC`).all(...sl));
    }
    if (catIds.length && hasAnyCatLinks(d)) {
      const linkByPath = new Map();
      for (let i = 0; i < catIds.length; i += CHUNK) {
        const sl = catIds.slice(i, i + CHUNK);
        const qs = sl.map(() => '?').join(',');
        const lrows = d.prepare(`SELECT category_id, item_path FROM category_links WHERE category_id IN (${qs})`).all(...sl);
        for (const lr of lrows) {
          const p = String(lr.item_path || '');
          if (p && !seen.has(p.toLowerCase()) && !linkByPath.has(p)) linkByPath.set(p, String(lr.category_id || ''));
        }
      }
      const lPaths = [...linkByPath.keys()];
      for (let i = 0; i < lPaths.length; i += CHUNK) {
        const sl = lPaths.slice(i, i + CHUNK);
        const qs = sl.map(() => '?').join(',');
        const rows = d.prepare(`SELECT ${cols} FROM items WHERE ${missClause}path IN (${qs}) ORDER BY name COLLATE NOCASE ASC`).all(...sl);
        for (const r of rows) pushRows([r], linkByPath.get(String(r.path || '')) || null);
      }
    }
    for (let i = 0; i < paths.length; i += CHUNK) {
      const sl = paths.slice(i, i + CHUNK);
      const qs = sl.map(() => '?').join(',');
      pushRows(d.prepare(`SELECT ${cols} FROM items WHERE ${missClause}path IN (${qs}) ORDER BY name COLLATE NOCASE ASC`).all(...sl));
    }
    return { categories: allCats, items };
  }

  // -------------------------------------------------------------------------
  // 3.7.0 Phase 3: 长录音多事件虚拟子片段（Subclips）持久化与独立打星/命名
  // -------------------------------------------------------------------------
  function getSubclipCounts() {
    const d = open();
    const out = Object.create(null);
    const rows = d.prepare('SELECT parent_path, COUNT(*) AS cnt FROM subclips GROUP BY parent_path').all();
    for (const r of rows) {
      if (r.parent_path && r.cnt > 0) out[r.parent_path] = Number(r.cnt) || 0;
    }
    return out;
  }

  function getSubclipsForParents(paths) {
    const d = open();
    const list = [...new Set((Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && p))];
    const out = Object.create(null);
    if (!list.length) return out;
    const CHUNK = 400;
    for (let i = 0; i < list.length; i += CHUNK) {
      const sl = list.slice(i, i + CHUNK);
      const qs = sl.map(() => '?').join(',');
      const rows = d.prepare(`
        SELECT id, parent_path, sub_index, start_sec, end_sec, label, rating, notes, source, sync_offset, peak_db, updated_at
        FROM subclips
        WHERE parent_path IN (${qs})
        ORDER BY parent_path ASC, sub_index ASC
      `).all(...sl);
      for (const r of rows) {
        const pp = r.parent_path;
        if (!out[pp]) out[pp] = [];
        out[pp].push({
          id: Number(r.id) || 0,
          parentPath: pp,
          subIndex: Number(r.sub_index) || 1,
          startSec: Number(r.start_sec) || 0,
          endSec: Number(r.end_sec) || 0,
          label: String(r.label || ''),
          rating: Math.max(0, Math.min(5, Number(r.rating) || 0)),
          notes: String(r.notes || ''),
          source: String(r.source || 'auto'),
          syncOffset: r.sync_offset != null ? Number(r.sync_offset) : null,
          peakDb: r.peak_db != null ? Number(r.peak_db) : null,
          updatedAt: Number(r.updated_at) || 0
        });
      }
    }
    return out;
  }

  function replaceSubclips(parentPath, segments, source = 'auto') {
    const pp = String(parentPath || '');
    if (!pp) return [];
    const d = open();
    const prev = (getSubclipsForParents([pp])[pp] || []);
    const usedPrev = new Set();
    const clean = (Array.isArray(segments) ? segments : [])
      .filter((s) => s && Number(s.endSec) > Number(s.startSec) + 0.002)
      .sort((a, b) => Number(a.startSec) - Number(b.startSec));

    const now = Date.now();
    const rows = clean.map((s, idx) => {
      const subIndex = idx + 1;
      const startSec = Math.max(0, Number(s.startSec) || 0);
      const endSec = Math.max(startSec + 0.002, Number(s.endSec) || 0);
      // 重新调整阈值拆条时，按时间区间 IoU >= 0.45 自动继承既有星级评分、备注与用户自定义命名
      let matched = null;
      let bestIou = 0.45;
      for (let j = 0; j < prev.length; j++) {
        if (usedPrev.has(j)) continue;
        const p = prev[j];
        const inter = Math.max(0, Math.min(endSec, p.endSec) - Math.max(startSec, p.startSec));
        if (inter <= 0) continue;
        const union = Math.max(endSec, p.endSec) - Math.min(startSec, p.startSec);
        const iou = union > 0 ? inter / union : 0;
        if (iou >= bestIou) {
          bestIou = iou;
          matched = { p, j };
        }
      }
      if (matched) usedPrev.add(matched.j);
      const defaultLbl = `#${String(subIndex).padStart(2, '0')}`;
      const prevCustomLbl = matched && matched.p.label && !/^#\d+$/.test(matched.p.label) ? matched.p.label : '';
      const rawLbl = String(s.label || '').trim();
      const label = (rawLbl && !/^#\d+$/.test(rawLbl)) ? rawLbl : (prevCustomLbl || rawLbl || defaultLbl);
      const rating = s.rating != null ? Math.max(0, Math.min(5, Number(s.rating) || 0)) : (matched ? matched.p.rating : 0);
      const notes = s.notes != null ? String(s.notes) : (matched ? matched.p.notes : '');
      const syncOffset = s.syncOffset != null ? Number(s.syncOffset) : (matched && matched.p.syncOffset != null ? matched.p.syncOffset : null);
      const peakDb = s.peakDb != null && Number.isFinite(Number(s.peakDb)) ? Number(s.peakDb) : null;
      return {
        parentPath: pp,
        subIndex,
        startSec,
        endSec,
        label,
        rating,
        notes,
        source: String(s.source || source || 'auto'),
        syncOffset,
        peakDb,
        updatedAt: now
      };
    });

    const del = d.prepare('DELETE FROM subclips WHERE parent_path = ?');
    const ins = d.prepare(`
      INSERT INTO subclips (parent_path, sub_index, start_sec, end_sec, label, rating, notes, source, sync_offset, peak_db, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    d.exec('BEGIN');
    try {
      del.run(pp);
      for (const r of rows) {
        ins.run(r.parentPath, r.subIndex, r.startSec, r.endSec, r.label, r.rating, r.notes, r.source, r.syncOffset, r.peakDb, r.updatedAt);
      }
      d.exec('COMMIT');
    } catch (e) {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
      throw e;
    }
    return getSubclipsForParents([pp])[pp] || [];
  }

  function updateSubclipMeta(parentPath, subIndex, patch = {}) {
    const pp = String(parentPath || '');
    const idx = Number(subIndex) || 0;
    if (!pp || idx <= 0) return null;
    const d = open();
    const cur = d.prepare('SELECT * FROM subclips WHERE parent_path = ? AND sub_index = ?').get(pp, idx);
    if (!cur) return null;
    const rating = patch.rating != null ? Math.max(0, Math.min(5, Math.round(Number(patch.rating) || 0))) : (Number(cur.rating) || 0);
    const label = patch.label != null ? String(patch.label).trim() : String(cur.label || '');
    const notes = patch.notes != null ? String(patch.notes) : String(cur.notes || '');
    const startSec = patch.startSec != null ? Math.max(0, Number(patch.startSec)) : Number(cur.start_sec);
    const endSec = patch.endSec != null ? Math.max(startSec + 0.002, Number(patch.endSec)) : Number(cur.end_sec);
    const syncOffset = patch.syncOffset !== undefined ? (patch.syncOffset == null ? null : Number(patch.syncOffset)) : cur.sync_offset;
    const now = Date.now();
    d.prepare(`
      UPDATE subclips
      SET start_sec = ?, end_sec = ?, label = ?, rating = ?, notes = ?, sync_offset = ?, updated_at = ?
      WHERE parent_path = ? AND sub_index = ?
    `).run(startSec, endSec, label, rating, notes, syncOffset, now, pp, idx);
    const list = getSubclipsForParents([pp])[pp] || [];
    return list.find((x) => x.subIndex === idx) || null;
  }

  function deleteSubclips(parentPath, subIndices = null) {
    const pp = String(parentPath || '');
    if (!pp) return 0;
    const d = open();
    if (!Array.isArray(subIndices) || !subIndices.length) {
      const r = d.prepare('DELETE FROM subclips WHERE parent_path = ?').run(pp);
      return Number(r.changes) || 0;
    }
    const clean = subIndices.map((n) => Number(n)).filter((n) => Number.isInteger(n) && n > 0);
    if (!clean.length) return 0;
    const qs = clean.map(() => '?').join(',');
    const r = d.prepare(`DELETE FROM subclips WHERE parent_path = ? AND sub_index IN (${qs})`).run(pp, ...clean);
    // 重新连续编号剩余子片段
    const rem = d.prepare('SELECT id FROM subclips WHERE parent_path = ? ORDER BY start_sec ASC, sub_index ASC').all(pp);
    const upd = d.prepare('UPDATE subclips SET sub_index = ? WHERE id = ?');
    d.exec('BEGIN');
    try {
      for (let i = 0; i < rem.length; i++) upd.run(i + 1, rem[i].id);
      d.exec('COMMIT');
    } catch {
      try { d.exec('ROLLBACK'); } catch { /* ignore */ }
    }
    return Number(r.changes) || 0;
  }

  function close() {
    if (db) {
      try {
        db.exec('PRAGMA optimize;');
        let walBytes = 0;
        try { walBytes = fs.statSync(dbFile + '-wal').size; } catch { /* ignore */ }
        db.exec(walBytes > 16 * 1024 * 1024 ? 'PRAGMA wal_checkpoint(TRUNCATE);' : 'PRAGMA wal_checkpoint(PASSIVE);');
        db.close();
      } catch { /* ignore */ }
      db = null;
    }
  }

  return {
    open, getWriteGen, getDbFile, backfillSearchFtsStep, rebuildSearchFtsSync,
    migrateFromLegacyJsonIfNeeded, loadRawJson, loadMeta, loadChunk,
    getByPaths, getItemDetail, getSidebarStats, queryPage, queryAllPaths,
    aiCandidates, sampleCatalog, sampleItems, getUnindexedSpectralPaths, getMissingItems, getMissingItemsPage, getMissingPathsPage, getMissingSamplePaths, getMissingLightPage,
    batchOp, batchDeleteStep, countMissingByPrefix, relinkPrefixStep, rewriteKvPathsByPrefix, rewriteKvPathsByPairs, resolvePathsSmart, invalidateQueryCache,
    saveDelta, saveFullFromJson,
    ftsSearch, stats, vacuum, reclaimFreelist, checkpointTruncate, backupTo, exportJsonBackup, close,
    saveSpectralBatch, getSpectral, getSpectralPathSet, spectralStats,
    searchSpectralSimilar, searchSpectralBlend, matchSpectralProfile, relinkSpectralPaths,
    getUnanalyzedPaths, updateAudioSigs, findByAudioSigs, hasAnyAudioSig, findDuplicateAudioSigGroups,
    listDrivesSummary, listDriveRootsForSync, syncDriveMissingStep, countMissing, syncDriveMissingState,
    exportDriveCatalog, importDriveCatalog, hasLoadedDriveUid, mergeCatalogDocs,
    countLanScopeStats, listLanScopeItems,
    getArtBatch, upsertArtBatch, clearArtIndex,
    getSubclipCounts, getSubclipsForParents, replaceSubclips, updateSubclipMeta, deleteSubclips
  };
}

module.exports = { createLibraryDb };
