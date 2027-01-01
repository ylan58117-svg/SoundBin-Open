'use strict';

/**
 * src/db-search-helper.js — SoundBin 3.7.0 共享检索分词与分页查询核心（主线程 db.js 与只读 worker_threads 共用）
 *
 * - CJK Bigram 预切分 + 中英边界隔离：消除 23 万大库中文 LIKE '%...%' 全表扫描（< 15 ms 命中）
 * - 彻底清洗 \x00-\x1f 控制字符与全/半角括弧（如【大众 Polo】），杜绝 FTS5 语法报错静默归零
 */

const CJK_CHAR_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]/;
const CJK_RUN_RE = /[\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af]+/g;
const CTRL_AND_BRACKETS_RE = /[\x00-\x1f\x7f【】\[\]()（）{}《》<>「」『』"'`~^*:;|\\/?!@#$%&=+.,，。、；：！？·—–…]/g;

/** 剥离控制字符与常见中英文标点/括弧（保留字母、数字、CJK 及空格） */
function stripSearchNoise(raw) {
  return String(raw || '')
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(CTRL_AND_BRACKETS_RE, ' ')
    .replace(/([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])([a-zA-Z0-9])/g, '$1 $2')
    .replace(/([a-zA-Z0-9])([\u3040-\u30ff\u3400-\u9fff\uf900-\ufaff\uac00-\ud7af])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * 为一条素材的 (name, dir, notes, tagsText) 生成 FTS5 预切分索引文本：
 * - 连续 CJK 字符生成全部 2-gram + 末尾单字（支持 1 字前缀、2 字精确、3+ 字短语零误伤）
 * - ASCII 字母/数字保留小写完整词（已在中英边界和标点处拆分）
 */
function buildSearchIndexText(name, dir, notes, tagsText) {
  const combined = `${name || ''} ${dir || ''} ${notes || ''} ${tagsText || ''}`;
  const cleaned = stripSearchNoise(combined).toLowerCase();
  if (!cleaned) return '';
  const out = [];
  const parts = cleaned.split(' ');
  for (let p = 0; p < parts.length; p++) {
    const tok = parts[p];
    if (!tok) continue;
    if (CJK_CHAR_RE.test(tok)) {
      // 按连续 CJK 段切 Bigram + 末尾单字，保证短语位置连续且单字前缀命中
      const runs = tok.match(CJK_RUN_RE) || [];
      for (let r = 0; r < runs.length; r++) {
        const run = runs[r];
        if (run.length === 1) {
          out.push(run);
        } else {
          for (let i = 0; i < run.length - 1; i++) {
            out.push(run.slice(i, i + 2));
          }
          out.push(run[run.length - 1]);
        }
      }
    } else {
      out.push(tok);
    }
  }
  return out.join(' ').slice(0, 12000);
}

/** 将单个查询词转为 items_search_fts 的安全 FTS5 MATCH 表达式 */
function termToSearchFtsExpr(raw, exact = false) {
  const cleaned = stripSearchNoise(raw).toLowerCase();
  if (!cleaned) return '';
  const pieces = cleaned.split(' ').filter(Boolean);
  if (!pieces.length) return '';
  const subExprs = [];
  for (const piece of pieces) {
    if (CJK_CHAR_RE.test(piece)) {
      const runs = piece.match(CJK_RUN_RE) || [];
      for (const run of runs) {
        if (run.length === 1) {
          subExprs.push(`"${run}"*`);
        } else if (run.length === 2) {
          subExprs.push(`"${run}"`);
        } else {
          const bigrams = [];
          for (let i = 0; i < run.length - 1; i++) bigrams.push(run.slice(i, i + 2));
          subExprs.push(`"${bigrams.join(' ')}"`);
        }
      }
    } else if (/^[a-z0-9]+$/.test(piece)) {
      if (!exact && piece.length >= 2) subExprs.push(`"${piece}"*`);
      else subExprs.push(`"${piece}"`);
    }
  }
  if (!subExprs.length) return '';
  return subExprs.length === 1 ? subExprs[0] : `(${subExprs.join(' AND ')})`;
}

/**
 * 将一组候选同义词拆为 FTS5 表达式与 LIKE 兜底词。
 * - useSearchFts=true 时：全部 CJK 与 ASCII 均走 items_search_fts（零 LIKE 全表扫描）
 * - useSearchFts=false 时（旧库后台回填过渡期）：ASCII 走 items_fts，CJK 走清洗后的 LIKE
 */
function splitSearchAlts(rawAlts, exact = false, useSearchFts = false) {
  const fts = [];
  const likes = [];
  const seenFts = new Set();
  const seenLike = new Set();

  for (const raw of (rawAlts || [])) {
    const s0 = String(raw || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
    if (!s0) continue;
    if (useSearchFts) {
      const expr = termToSearchFtsExpr(s0, exact);
      if (expr && !seenFts.has(expr)) {
        seenFts.add(expr);
        fts.push(expr);
      }
      continue;
    }

    const stripped = stripSearchNoise(s0);
    if (!stripped) continue;
    const subParts = stripped.split(' ').filter(Boolean);
    for (const part of subParts) {
      if (!CJK_CHAR_RE.test(part) && !/[^\x00-\x7f]/.test(part) && /[a-z0-9]/i.test(part) && part.length >= 2) {
        const clean = part.toLowerCase();
        const expr = (!exact && clean.length >= 3 && /^[a-z0-9]+$/.test(clean)) ? `"${clean}"*` : `"${clean}"`;
        if (!seenFts.has(expr)) { seenFts.add(expr); fts.push(expr); }
      } else {
        const lo = part.toLowerCase();
        if (lo && !seenLike.has(lo)) { seenLike.add(lo); likes.push(lo); }
      }
    }
  }
  return { fts, likes };
}

function applyAdvFilterSql(adv, where, params) {
  if (!adv) return;
  const dp = String(adv.durPreset || '');
  if (dp === '0-2') where.push('(i.duration > 0 AND i.duration <= 2)');
  else if (dp === '2-10') where.push('(i.duration > 2 AND i.duration <= 10)');
  else if (dp === '10-60') where.push('(i.duration > 10 AND i.duration <= 60)');
  else if (dp === '60-') where.push('(i.duration > 60)');
  else if (dp === 'custom') {
    if (Number.isFinite(Number(adv.durMin)) && adv.durMin !== '') { where.push('i.duration >= ?'); params.push(Number(adv.durMin)); }
    if (Number.isFinite(Number(adv.durMax)) && adv.durMax !== '') { where.push('(i.duration > 0 AND i.duration <= ?)'); params.push(Number(adv.durMax)); }
  }
  if (adv.channels === '1') where.push('i.ch = 1');
  else if (adv.channels === '2') where.push('i.ch = 2');
  else if (adv.channels === '3+') where.push('i.ch >= 3');
  if (adv.sampleRate === '44100') where.push('i.sr = 44100');
  else if (adv.sampleRate === '48000') where.push('i.sr = 48000');
  else if (adv.sampleRate === '96000+') where.push('i.sr >= 96000');
  if (adv.bitDepth === '16' || adv.bitDepth === '24' || adv.bitDepth === '32') { where.push('i.bits = ?'); params.push(Number(adv.bitDepth)); }
  if (adv.format) {
    const fmtLo = String(adv.format).trim().toLowerCase().replace(/"/g, '');
    where.push('(i.ext = ? OR LOWER(i.payload_json) LIKE ?)');
    params.push(fmtLo, `%"container":"${fmtLo}"%`);
  }
  if (adv.rating === '5') where.push('i.rating = 5');
  else if (adv.rating === '4+') where.push('i.rating >= 4');
  else if (adv.rating === '3+') where.push('i.rating >= 3');
  else if (adv.rating === '1+') where.push('i.rating >= 1');
  else if (adv.rating === '0') where.push('i.rating = 0');
  if (adv.ucsCat) {
    const u = String(adv.ucsCat).trim().toUpperCase();
    where.push("((UPPER(i.ucs_cat) = ? OR ('|' || UPPER(i.ucs_cat) || '|') LIKE ? OR UPPER(i.ucs_cat_id) LIKE ?) OR ((i.ucs_cat = '' OR i.ucs_cat IS NULL) AND (i.ucs_cat_id = '' OR i.ucs_cat_id IS NULL) AND (UPPER(i.name) LIKE ? OR UPPER(i.name) LIKE ? OR UPPER(i.name) LIKE ?)))");
    params.push(u, `%|${u}|%`, `${u}%`, `${u}%`, `%_${u}%`, `% ${u}%`);
  }
}

function overlayMissingJson(jsonStr, missingFlag) {
  if (!jsonStr) return jsonStr;
  const want = missingFlag ? 'true' : 'false';
  if (jsonStr.includes('"missing":')) {
    return jsonStr.replace(/"missing"\s*:\s*(true|false)/, `"missing":${want}`);
  }
  return jsonStr;
}

function fetchRowsByOrderedIds(d, idSlice) {
  if (!idSlice || !idSlice.length) return [];
  const qs = Array.from({ length: idSlice.length }, () => '?').join(',');
  const fetched = d.prepare(`SELECT id, missing, payload_json FROM items WHERE id IN (${qs})`).all(...idSlice);
  const byId = new Map();
  for (const r of fetched) byId.set(r.id, overlayMissingJson(r.payload_json, r.missing));
  const out = [];
  for (let i = 0; i < idSlice.length; i++) {
    const p = byId.get(idSlice[i]);
    if (p !== undefined) out.push(p);
  }
  return out;
}

function isSearchFtsReady(d) {
  try {
    const r = d.prepare("SELECT val FROM kv WHERE key = 'cjk_fts_ready_v1'").get();
    return !!(r && r.val === '1');
  } catch {
    return false;
  }
}

function hasAnyCatLinksDb(d) {
  try {
    return !!d.prepare('SELECT 1 FROM category_links LIMIT 1').get();
  } catch {
    return false;
  }
}

/** 通用只读/读写分页查询核心（供主进程 db.js 与 worker_threads 共享） */
function executeQueryPage(d, opts = {}, cache = null, cacheMax = 12) {
  const off = Math.max(0, opts.offset | 0);
  const lim = Math.max(1, Math.min(1000, Number(opts.limit) || 200));

  const cacheKey = JSON.stringify({
    f: opts.filter || null,
    ai: opts.aiCatIds || null,
    cat: opts.catIds || null,
    un: !!opts.wantUncat,
    col: opts.colIds || null,
    q: String(opts.search || '').trim(),
    sg: opts.searchGlobal !== false,
    sp: opts.searchPlan || null,
    adv: opts.advFilter || null,
    ap: opts.aiPaths || null,
    sort: opts.sort || null
  });

  if (cache) {
    const cached = cache.get(cacheKey);
    if (cached && cached.ids) {
      cache.delete(cacheKey);
      cache.set(cacheKey, cached);
      const total = cached.ids.length;
      const slice = cached.ids.subarray(off, Math.min(off + lim, total));
      return { total, offset: off, limit: lim, rows: fetchRowsByOrderedIds(d, slice) };
    }
  }

  const where = [];
  const params = [];
  let ftsTable = '';
  let joinTemp = false;

  const searchRaw = String(opts.search || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim();
  const terms = searchRaw ? stripSearchNoise(searchRaw).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8) : [];
  const advObj = opts.advFilter || null;
  const hasAdvFilter = !!(advObj && (
    (advObj.durPreset && advObj.durPreset !== 'custom') ||
    (advObj.durPreset === 'custom' && (advObj.durMin !== '' || advObj.durMax !== '')) ||
    advObj.channels || advObj.sampleRate || advObj.bitDepth || advObj.format || advObj.rating || advObj.ucsCat
  ));
  const hasPlanQuery = !!(opts.searchPlan && (
    (Array.isArray(opts.searchPlan.groups) && opts.searchPlan.groups.length > 0) ||
    (Array.isArray(opts.searchPlan.excludes) && opts.searchPlan.excludes.length > 0)
  ));
  const filter = opts.filter || { type: 'all' };
  const skipSide = (terms.length > 0 || hasPlanQuery || hasAdvFilter) && opts.searchGlobal !== false && filter.type !== 'missing';

  if (!skipSide) {
    if (filter.type === 'missing') {
      where.push('i.missing != 0');
    } else if (filter.type === 'ai') {
      const ids = Array.isArray(opts.aiCatIds) ? opts.aiCatIds.filter(Boolean) : [];
      if (ids.length) {
        where.push(`i.category_id IN (${ids.map(() => '?').join(',')})`);
        params.push(...ids);
      } else {
        return { total: 0, rows: [], offset: off, limit: lim };
      }
    } else if (filter.type === 'category') {
      const catIds = Array.isArray(opts.catIds) ? opts.catIds.filter(Boolean) : [];
      const wantUncat = !!opts.wantUncat;
      const sub = [];
      if (wantUncat) sub.push("(i.category_id IS NULL OR i.category_id = '')");
      if (catIds.length) {
        const qs = catIds.map(() => '?').join(',');
        if (hasAnyCatLinksDb(d)) {
          sub.push(`(i.category_id IN (${qs}) OR i.path IN (SELECT item_path FROM category_links WHERE category_id IN (${qs})))`);
          params.push(...catIds, ...catIds);
        } else {
          sub.push(`i.category_id IN (${qs})`);
          params.push(...catIds);
        }
      }
      if (sub.length) where.push('(' + sub.join(' OR ') + ')');
      else return { total: 0, rows: [], offset: off, limit: lim };
    } else if (filter.type === 'collection') {
      const colIds = Array.isArray(opts.colIds) ? opts.colIds.filter(Boolean) : [];
      if (colIds.length) {
        where.push('(' + colIds.map(() => 'i.collections_json LIKE ?').join(' OR ') + ')');
        for (const id of colIds) params.push(`%|${id}|%`);
      } else {
        return { total: 0, rows: [], offset: off, limit: lim };
      }
    } else if (filter.type === 'format' && filter.value) {
      const fvLo = String(filter.value).trim().toLowerCase().replace(/"/g, '');
      where.push('(i.ext = ? OR LOWER(i.payload_json) LIKE ?)');
      params.push(fvLo, `%"container":"${fvLo}"%`);
    } else if (filter.type === 'album') {
      const alb = String(filter.album || '').trim();
      const fDir = String(filter.dir || '').trim();
      if (alb) {
        const low = alb.toLowerCase().replace(/"/g, '');
        where.push('LOWER(i.payload_json) LIKE ?');
        params.push(`%"album":"%${low}%"%`);
      } else if (fDir) {
        where.push('LOWER(i.dir) = LOWER(?)');
        params.push(fDir);
      }
    }
  }

  const useSearchFts = isSearchFtsReady(d);
  const ftsTblName = useSearchFts ? 'items_search_fts' : 'items_fts';

  const applyMixedGroupsViaSubquery = (parsedGroups) => {
    // 兼容只读连接（不可创建 TEMP 表时也可安全运行）：改用标准 WHERE 子句 / FTS5 子查询
    for (const g of parsedGroups) {
      const altsSql = [];
      if (g.fts.length) {
        altsSql.push(`i.id IN (SELECT rowid FROM ${ftsTblName} WHERE ${ftsTblName} MATCH ?)`);
        params.push(g.fts.join(' OR '));
      }
      for (const t of g.likes.slice(0, 6)) {
        const pat = `%${t}%`;
        altsSql.push('(i.name LIKE ? OR i.dir LIKE ? OR i.notes LIKE ? OR i.tags_text LIKE ?)');
        params.push(pat, pat, pat, pat);
      }
      if (altsSql.length) where.push('(' + altsSql.join(' OR ') + ')');
    }
  };

  const plan = hasPlanQuery ? opts.searchPlan : null;
  if (plan) {
    const parsedGroups = (Array.isArray(plan.groups) ? plan.groups : []).slice(0, 8).map((g) => {
      const alts = Array.isArray(g.alts) && g.alts.length ? g.alts.slice(0, 16) : [g.raw];
      return splitSearchAlts(alts, !!g.exact, useSearchFts);
    }).filter((g) => g.fts.length || g.likes.length);

    if (parsedGroups.length) {
      const allPureFts = parsedGroups.every((g) => g.fts.length > 0 && g.likes.length === 0);
      if (allPureFts) {
        ftsTable = ftsTblName;
        const expr = parsedGroups.map((g) => `(${g.fts.join(' OR ')})`).join(' AND ');
        where.push(`${ftsTblName} MATCH ?`);
        params.push(expr);
      } else {
        applyMixedGroupsViaSubquery(parsedGroups);
      }
    }
    for (const ex of (plan.excludes || []).slice(0, 12)) {
      const cleanEx = String(ex || '').replace(/[\x00-\x1f\x7f]/g, '').trim().toLowerCase();
      if (!cleanEx) continue;
      const pat = `%${cleanEx}%`;
      where.push('NOT (LOWER(i.name) LIKE ? OR LOWER(i.notes) LIKE ? OR LOWER(i.tags_text) LIKE ?)');
      params.push(pat, pat, pat);
    }
  } else if (terms.length) {
    const parsedGroups = terms.map((t) => splitSearchAlts([t], false, useSearchFts)).filter((g) => g.fts.length || g.likes.length);
    if (parsedGroups.length && parsedGroups.every((g) => g.fts.length > 0 && g.likes.length === 0)) {
      ftsTable = ftsTblName;
      where.push(`${ftsTblName} MATCH ?`);
      params.push(parsedGroups.map((g) => `(${g.fts.join(' OR ')})`).join(' AND '));
    } else if (parsedGroups.length) {
      applyMixedGroupsViaSubquery(parsedGroups);
    }
  }

  applyAdvFilterSql(opts.advFilter || null, where, params);

  const aiPaths = Array.isArray(opts.aiPaths) && opts.aiPaths.length ? opts.aiPaths.slice(0, 400) : null;
  if (aiPaths) {
    where.push(`i.path IN (${aiPaths.map(() => '?').join(',')})`);
    params.push(...aiPaths);
  }

  const fromSql = joinTemp
    ? 'FROM _q_ids q JOIN items i ON i.id = q.id'
    : (ftsTable ? `FROM ${ftsTable} f JOIN items i ON i.id = f.rowid` : 'FROM items i');
  const whereSql = where.length ? ('WHERE ' + where.join(' AND ')) : '';

  const sortKey = String((opts.sort && opts.sort.key) || 'addedAt');
  const dirSql = (opts.sort && opts.sort.dir === -1) ? 'DESC' : 'ASC';
  const orderMap = {
    addedAt: `i.added_at ${dirSql}, i.id ${dirSql}`,
    name: `i.name COLLATE NOCASE ${dirSql}, i.id ASC`,
    rating: `i.rating ${dirSql}, i.id ASC`,
    duration: `i.duration ${dirSql}, i.id ASC`,
    sampleRate: `i.sr ${dirSql}, i.id ASC`,
    bitDepth: `i.bits ${dirSql}, i.id ASC`,
    channels: `i.ch ${dirSql}, i.id ASC`,
    size: `i.size ${dirSql}, i.id ASC`,
    format: `i.ext COLLATE NOCASE ${dirSql}, i.id ASC`
  };
  const orderSql = orderMap[sortKey] || orderMap.addedAt;

  let idRows;
  try {
    if (aiPaths) {
      idRows = d.prepare(`SELECT i.id, i.path ${fromSql} ${whereSql}`).all(...params);
      const rankMap = new Map();
      for (let i = 0; i < aiPaths.length; i++) rankMap.set(aiPaths[i], i);
      idRows.sort((a, b) => (rankMap.get(a.path) ?? 999999) - (rankMap.get(b.path) ?? 999999));
    } else {
      idRows = d.prepare(`SELECT i.id ${fromSql} ${whereSql} ORDER BY ${orderSql}`).all(...params);
    }
  } catch {
    return { total: 0, offset: off, limit: lim, rows: [] };
  }

  const total = idRows.length;
  const ids = new Int32Array(total);
  for (let i = 0; i < total; i++) ids[i] = idRows[i].id;

  const isMetaSort = sortKey === 'duration' || sortKey === 'sampleRate' || sortKey === 'bitDepth' || sortKey === 'channels' || sortKey === 'size';
  const isMetaAdv = !!(advObj && (
    (advObj.durPreset && advObj.durPreset !== 'custom') ||
    (advObj.durPreset === 'custom' && (advObj.durMin !== '' || advObj.durMax !== '')) ||
    advObj.channels || advObj.sampleRate || advObj.bitDepth
  ));
  if (cache) {
    if (cache.size >= cacheMax) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, { ids, metaDependent: isMetaSort || isMetaAdv });
  }

  const slice = ids.subarray(off, Math.min(off + lim, total));
  return {
    total,
    offset: off,
    limit: lim,
    rows: fetchRowsByOrderedIds(d, slice)
  };
}

/** 3.7.0 轻量查询当前视图的全部匹配路径（供 megaMode Ctrl+A 全选，按排序顺序返回，安全上限 50000） */
function executeQueryPaths(d, opts = {}, maxLimit = 50000) {
  const cap = Math.max(1, Math.min(100000, Number(maxLimit) || 50000));
  const res = executeQueryPage(d, { ...opts, offset: 0, limit: 1 }, null, 0);
  if (!res.total) return { total: 0, paths: [], capped: false };
  const total = res.total;
  const pageSize = 1000;
  const out = [];
  // 直接走一次 ID 缓存或单次轻量路径查询
  const tempCache = new Map();
  executeQueryPage(d, { ...opts, offset: 0, limit: 1 }, tempCache, 2);
  const firstEntry = tempCache.values().next().value;
  if (!firstEntry || !firstEntry.ids) return { total: 0, paths: [], capped: false };
  const want = Math.min(cap, firstEntry.ids.length);
  const slice = firstEntry.ids.subarray(0, want);
  const CHUNK = 500;
  for (let i = 0; i < slice.length; i += CHUNK) {
    const part = slice.subarray(i, Math.min(i + CHUNK, slice.length));
    const qs = Array.from({ length: part.length }, () => '?').join(',');
    const fetched = d.prepare(`SELECT id, path FROM items WHERE id IN (${qs})`).all(...part);
    const byId = new Map();
    for (const r of fetched) byId.set(r.id, r.path);
    for (let j = 0; j < part.length; j++) {
      const p = byId.get(part[j]);
      if (p) out.push(p);
    }
  }
  return { total, paths: out, capped: total > cap };
}

module.exports = {
  CJK_CHAR_RE,
  stripSearchNoise,
  buildSearchIndexText,
  termToSearchFtsExpr,
  splitSearchAlts,
  applyAdvFilterSql,
  overlayMissingJson,
  fetchRowsByOrderedIds,
  isSearchFtsReady,
  executeQueryPage,
  executeQueryPaths
};
