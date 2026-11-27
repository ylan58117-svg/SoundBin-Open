'use strict';
// 两类记录，都放在 userData\records\ 下，纯 JSON，够用就好：
//   lineage.json —— 派生血缘：谁从谁来的、怎么处理的
//   genlog.json  —— 生成台账：每次调模型花了多少、产出哪些文件
// 记录只服务于「事后能查」，读写失败一律静默，不影响主流程。

const fsp = require('node:fs/promises');
const path = require('node:path');

const MAX_LINEAGE = 20000;
const MAX_GENLOG = 400;

function pkey(p) {
  return String(p || '').toLowerCase();
}

function createStore(file, limit) {
  let cache = null;
  let dirty = false;
  let timer = null;

  async function read() {
    if (cache) return cache;
    try {
      const txt = await fsp.readFile(file, 'utf8');
      const arr = JSON.parse(txt);
      cache = Array.isArray(arr) ? arr : [];
    } catch {
      cache = [];
    }
    return cache;
  }

  function schedule() {
    dirty = true;
    if (timer) return;
    timer = setTimeout(async () => {
      timer = null;
      if (!dirty) return;
      dirty = false;
      const rows = await read();
      const tmp = file + '.tmp';
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify(rows), 'utf8');
        await fsp.rename(tmp, file);
      } catch { /* 落盘失败就等下次 */ }
    }, 800);
    if (timer.unref) timer.unref();
  }

  return {
    async all() {
      const rows = await read();
      return rows;
    },
    async push(row) {
      const rows = await read();
      rows.push(row);
      if (rows.length > limit) rows.splice(0, rows.length - limit);
      schedule();
      return row;
    },
    async replace(row, match) {
      const rows = await read();
      const i = rows.findIndex(match);
      if (i >= 0) rows[i] = row;
      else {
        rows.push(row);
        if (rows.length > limit) rows.splice(0, rows.length - limit);
      }
      schedule();
      return row;
    },
    // 按条件删行（1.9.6）：删掉生成出来的音频时，顺手清掉指向它的台账 / 血缘。
    // 返回删掉的条数；没删到东西就不落盘，省一次写。
    async removeWhere(fn) {
      const rows = await read();
      const keep = [];
      let removed = 0;
      for (const r of rows) {
        if (fn(r)) removed += 1;
        else keep.push(r);
      }
      if (!removed) return 0;
      rows.length = 0;
      for (const r of keep) rows.push(r);
      await this.flush();
      return removed;
    },
    async flush() {
      dirty = true;
      await read();
      const rows = await read();
      const tmp = file + '.tmp';
      try {
        await fsp.mkdir(path.dirname(file), { recursive: true });
        await fsp.writeFile(tmp, JSON.stringify(rows), 'utf8');
        await fsp.rename(tmp, file);
        dirty = false;
      } catch { /* 忽略 */ }
    },
    async clear() {
      const rows = await read();
      rows.length = 0;
      await this.flush();
      return true;
    },
  };
}

let lineageStore = null;
let genlogStore = null;

function lineage(filename) {
  if (!lineageStore) lineageStore = createStore(filename, MAX_LINEAGE);
  return lineageStore;
}

function genlog(filename) {
  if (!genlogStore) genlogStore = createStore(filename, MAX_GENLOG);
  return genlogStore;
}

// 派生血缘：同一 child 只保留最后一条（重渲染会覆盖同名缓存文件）
async function markDerived(store, { child, parent, kind, params, model, prompt }) {
  if (!child) return;
  const row = {
    child: String(child),
    parent: parent ? String(parent) : '',
    kind: String(kind || 'other'),
    params: params && typeof params === 'object' ? params : null,
    model: model ? String(model) : '',
    prompt: prompt ? String(prompt).slice(0, 300) : '',
    at: Date.now(),
  };
  await store.replace(row, (r) => r && pkey(r.child) === pkey(child));
}

module.exports = { lineage, genlog, markDerived, pkey };
