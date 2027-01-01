'use strict';

/**
 * src/db-query-worker.js — SoundBin 3.7.0 独立只读 SQLite 分页查询工作线程
 *
 * 在独立 worker_threads 中以只读连接打开 WAL 模式 library.db，
 * 承担 23 万+ 大库的 queryPage 检索/排序/分页，实现 Electron 主进程事件循环 0 阻塞。
 */

const { parentPort } = require('node:worker_threads');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { executeQueryPage } = require('./db-search-helper');

let db = null;
let openedPath = '';
let cachedGen = -1;
const queryCache = new Map();

function ensureReadOnlyDb(dbPath, gen) {
  if (!dbPath || !fs.existsSync(dbPath)) return null;
  if (db && openedPath === dbPath) {
    if (gen !== cachedGen) {
      queryCache.clear();
      cachedGen = gen;
    }
    return db;
  }
  if (db) {
    try { db.close(); } catch { /* ignore */ }
    db = null;
  }
  queryCache.clear();
  openedPath = dbPath;
  cachedGen = gen;
  db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA temp_store = MEMORY; PRAGMA cache_size = -65536; PRAGMA busy_timeout = 5000;');
  } catch { /* ignore */ }
  return db;
}

parentPort.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  const { id, type, dbPath, gen, opts } = msg;
  if (type === 'close') {
    if (db) {
      try { db.close(); } catch { /* ignore */ }
      db = null;
    }
    queryCache.clear();
    parentPort.postMessage({ id, ok: true });
    return;
  }
  if (type === 'invalidate') {
    queryCache.clear();
    if (Number.isFinite(gen)) cachedGen = gen;
    parentPort.postMessage({ id, ok: true });
    return;
  }
  if (type === 'queryPage') {
    try {
      const d = ensureReadOnlyDb(dbPath, Number(gen) || 0);
      if (!d) {
        parentPort.postMessage({ id, ok: false, fallback: true, error: 'db-not-ready' });
        return;
      }
      const res = executeQueryPage(d, opts || {}, queryCache, 16);
      parentPort.postMessage({ id, ok: true, result: res });
    } catch (err) {
      parentPort.postMessage({ id, ok: false, fallback: true, error: String((err && err.message) || err) });
    }
  }
});
