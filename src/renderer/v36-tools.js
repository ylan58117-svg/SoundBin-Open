'use strict';

/**
 * src/renderer/v36-tools.js
 * SoundBin 3.6.0:
 *  1) 基于纯音频载荷指纹（audio_sig）的跨库/异名内容查重 + 按目录折叠的批量确认窗 + 全库查重工具
 *  2) 移动硬盘便携记录（<Drive>:\.soundbin\catalog.sbcat）：默认导入后自动更新 + 跨设备插盘自动识别一键载入
 */

import { tr, isEn } from './i18n.js';

const DEDUPE_MODE_KEY = 'sbDedupeModeV1'; // 'ask' | 'auto-skip' | 'allow'
const CATALOG_AUTO_KEY = 'sbCatalogAutoSaveV1'; // '1' (default) | '0'
const CATALOG_HIST_KEY = 'sbCatalogIncludeHistV1'; // '1' (default) | '0'
const CATALOG_DISMISS_KEY = 'sbCatalogDismissedV1';

export function getDedupeMode() {
  try {
    const v = localStorage.getItem(DEDUPE_MODE_KEY);
    if (v === 'ask' || v === 'auto-skip' || v === 'allow') return v;
  } catch { /* ignore */ }
  return 'ask';
}

export function setDedupeMode(mode) {
  const v = (mode === 'auto-skip' || mode === 'allow') ? mode : 'ask';
  try { localStorage.setItem(DEDUPE_MODE_KEY, v); } catch { /* ignore */ }
  return v;
}

export function getCatalogAutoSave() {
  try {
    const v = localStorage.getItem(CATALOG_AUTO_KEY);
    return v === null ? true : v === '1';
  } catch { return true; }
}

export function setCatalogAutoSave(on) {
  try { localStorage.setItem(CATALOG_AUTO_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  return !!on;
}

export function getCatalogIncludeHistory() {
  try {
    const v = localStorage.getItem(CATALOG_HIST_KEY);
    return v === null ? true : v === '1';
  } catch { return true; }
}

export function setCatalogIncludeHistory(on) {
  try { localStorage.setItem(CATALOG_HIST_KEY, on ? '1' : '0'); } catch { /* ignore */ }
  return !!on;
}

function getDismissedCatalogMap() {
  try { return JSON.parse(localStorage.getItem(CATALOG_DISMISS_KEY) || '{}') || {}; }
  catch { return {}; }
}

function dismissCatalogKey(key) {
  try {
    const m = getDismissedCatalogMap();
    const now = Date.now();
    const cutoff = now - 30 * 86400 * 1000;
    m[key] = now;
    const entries = Object.entries(m)
      .filter(([, ts]) => Number(ts) > cutoff)
      .sort((a, b) => Number(b[1]) - Number(a[1]))
      .slice(0, 80);
    localStorage.setItem(CATALOG_DISMISS_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* ignore */ }
}

function baseName(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i >= 0 ? s.slice(i + 1) : s;
}

function dirName(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i > 0 ? s.slice(0, i) : '';
}

function fmtDurShort(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '—';
  const m = Math.floor(s / 60);
  const r = s - m * 60;
  return m > 0 ? `${m}:${r.toFixed(1).padStart(4, '0')}` : `${r.toFixed(2)}s`;
}

function fmtBytesShort(b) {
  const n = Number(b) || 0;
  if (n <= 0) return '—';
  if (n < 1024) return `${n} B`;
  if (n < 1048576) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1073741824) return `${(n / 1048576).toFixed(1)} MB`;
  return `${(n / 1073741824).toFixed(2)} GB`;
}

function fmtDateShort(ts) {
  if (!ts) return '—';
  try {
    const d = new Date(ts);
    const pad = (x) => String(x).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  } catch { return '—'; }
}

function extractDriveRoot(p) {
  const m = /^([A-Za-z]:)[\\/]/.exec(String(p || ''));
  return m ? `${m[1].toUpperCase()}\\` : '';
}

export function createV36Tools({
  sb,
  state,
  categoryName,
  fmtSize,
  toast,
  previewPath,
  importRawFiles,
  removePathsFromLibrary,
  reloadAfterCatalogImport,
  pruneEmptyCategories
}) {
  // 本次导入期间暂存的内容重复项（不阻断非重复文件入库）
  let pendingImportDupes = [];
  let pendingImportOpts = null;
  let pendingCreatedCatIds = null;
  let pendingAutoSaveDrives = new Set();
  let lastAutoSavePromise = Promise.resolve();
  let importSessionCandidates = 0;
  let importBulkDedupeSkipped = false;
  let importEmptyLibBypassed = false;
  const BULK_SYNC_DEDUPE_LIMIT = 400;
  const DEDUPE_SUBCHUNK = 64;

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function ensureModal(id, titleText, extraClass = '') {
    let scrim = document.getElementById(id + 'Scrim');
    let modal = document.getElementById(id);
    if (!scrim) {
      scrim = document.createElement('div');
      scrim.id = id + 'Scrim';
      scrim.className = 'v36-scrim hidden';
      document.body.appendChild(scrim);
    }
    if (!modal) {
      modal = document.createElement('div');
      modal.id = id;
      modal.className = `v36-modal hidden ${extraClass}`.trim();
      modal.setAttribute('role', 'dialog');
      modal.setAttribute('aria-modal', 'true');
      modal.innerHTML = `
        <div class="v36-modal-head">
          <h3 class="v36-modal-title"></h3>
          <button type="button" class="icon-btn v36-close" aria-label="Close">✕</button>
        </div>
        <div class="v36-modal-body"></div>
        <div class="v36-modal-foot"></div>
      `;
      document.body.appendChild(modal);
      const close = () => {
        modal.classList.add('hidden');
        scrim.classList.add('hidden');
      };
      modal.querySelector('.v36-close').addEventListener('click', close);
      scrim.addEventListener('click', close);
      modal._close = close;
    }
    modal.querySelector('.v36-modal-title').textContent = tr(titleText);
    return {
      scrim,
      modal,
      body: modal.querySelector('.v36-modal-body'),
      foot: modal.querySelector('.v36-modal-foot'),
      open: () => { scrim.classList.remove('hidden'); modal.classList.remove('hidden'); },
      close: () => modal._close()
    };
  }

  // -------------------------------------------------------------------------
  // 1) 导入期纯音频载荷查重（非重复直入库，仅把重复项收集并在结束时批量确认）
  // -------------------------------------------------------------------------
  function beginImportSession(targets, opts) {
    pendingImportDupes = [];
    pendingImportOpts = opts ? { ...opts } : null;
    pendingCreatedCatIds = null;
    pendingAutoSaveDrives = new Set();
    importSessionCandidates = 0;
    importBulkDedupeSkipped = false;
    importEmptyLibBypassed = false;
    if (Array.isArray(targets)) {
      for (const t of targets) {
        const root = extractDriveRoot(t);
        if (root) pendingAutoSaveDrives.add(root);
      }
    }
  }

  async function filterImportChunk(chunk, opts) {
    const files = Array.isArray(chunk) ? chunk : [];
    if (!files.length) return { pass: [], heldCount: 0, autoSkipped: 0 };
    if (opts && opts.createdCatIds) pendingCreatedCatIds = opts.createdCatIds;
    for (const f of files) {
      const root = extractDriveRoot(f && f.path);
      if (root) pendingAutoSaveDrives.add(root);
    }

    const mode = getDedupeMode();
    if (mode === 'allow') return { pass: files, heldCount: 0, autoSkipped: 0 };

    // 只检查尚未以相同路径入库的新文件
    const candidates = files.filter((f) => f && f.path && !state.byPath.has(f.path));
    if (!candidates.length) return { pass: files, heldCount: 0, autoSkipped: 0 };

    // 3.6.2 大批量导入（> 400 条，如整盘 5TB / 几万条音效库）切入极速直通模式，
    // 绝不在扫描热路径做每文件 15 次随机寻道卡死机械硬盘；导入完成后可一键后台查重
    importSessionCandidates += candidates.length;
    if (importEmptyLibBypassed || importBulkDedupeSkipped || importSessionCandidates > BULK_SYNC_DEDUPE_LIMIT) {
      if (!importEmptyLibBypassed) importBulkDedupeSkipped = true;
      return { pass: files, heldCount: 0, autoSkipped: 0 };
    }

    // 中小批量（<= 400 条）：拆成 64 条微批实时查重，外接机械盘也能顺滑响应不卡进度
    const sigByPath = Object.create(null);
    const matchByPath = new Map();
    for (let i = 0; i < candidates.length; i += DEDUPE_SUBCHUNK) {
      const sub = candidates.slice(i, i + DEDUPE_SUBCHUNK);
      let res = null;
      try {
        res = await sb.invoke('dedupe:check-files', { paths: sub.map((f) => f.path), skipIfEmptyLib: true });
      } catch {
        continue;
      }
      if (!res || !res.ok) continue;
      if (res.skippedEmptyLib) {
        importEmptyLibBypassed = true;
        return { pass: files, heldCount: 0, autoSkipped: 0 };
      }
      if (res.sigByPath) Object.assign(sigByPath, res.sigByPath);
      for (const m of (res.matches || [])) {
        if (m && m.newPath) matchByPath.set(m.newPath, m);
      }
    }

    // 同步附加算好的 audioSig 和基础 size/mtime，非重复文件直接带着指纹落盘
    const pass = [];
    let heldCount = 0;
    let autoSkipped = 0;

    for (const f of files) {
      if (!f || !f.path) continue;
      const sig = sigByPath[f.path];
      if (sig) f.audioSig = sig;
      const match = matchByPath.get(f.path);
      if (match) {
        if (match.newMeta) {
          if (!f.size && match.newMeta.size) f.size = match.newMeta.size;
          if (!f.mtimeMs && match.newMeta.mtimeMs) f.mtimeMs = match.newMeta.mtimeMs;
        }
        if (mode === 'auto-skip') {
          autoSkipped++;
        } else {
          pendingImportDupes.push({ file: f, match, opts: opts ? { ...opts } : null });
          heldCount++;
        }
      } else {
        pass.push(f);
      }
    }
    return { pass, heldCount, autoSkipped };
  }

  async function onImportFinished(summary) {
    const dupes = pendingImportDupes.slice();
    const importOptsSnap = pendingImportOpts ? { ...pendingImportOpts } : null;
    const createdCatIds = pendingCreatedCatIds;
    const drivesToSave = [...pendingAutoSaveDrives];
    const bulkBypassed = importBulkDedupeSkipped;
    pendingImportDupes = [];
    pendingImportOpts = null;
    pendingCreatedCatIds = null;
    pendingAutoSaveDrives = new Set();
    importSessionCandidates = 0;
    importBulkDedupeSkipped = false;
    importEmptyLibBypassed = false;

    if (dupes.length > 0) {
      openImportDedupeModal(dupes, createdCatIds, drivesToSave, importOptsSnap);
    } else {
      if (bulkBypassed && getDedupeMode() !== 'allow' && summary && summary.added > 0) {
        toast(isEn()
          ? `Fast-imported ${summary.added.toLocaleString()} files (live fingerprint skipped for bulk speed)`
          : `已极速入库 ${summary.added.toLocaleString()} 条（大批量已跳过同步算指纹，可随时查重）`, {
          ms: 9000,
          action: { label: tr('全库查重'), run: () => void openLibraryDedupeModal() }
        });
      }
      if (getCatalogAutoSave() && drivesToSave.length && ((summary && (summary.added > 0 || summary.rebound > 0)))) {
        scheduleAutoSaveDrives(drivesToSave);
      }
    }
  }

  function openImportDedupeModal(dupes, createdCatIds, drivesToSave, importOptsSnap = null) {
    const ui = ensureModal('v36DedupeModal', '发现内容相同的重复音频', 'v36-modal-wide');

    // 按导入目录分组，哪怕几千条重复也只显示为清晰目录组，支持按组全选/反选
    const groupMap = new Map();
    for (let i = 0; i < dupes.length; i++) {
      const d = dupes[i];
      const folder = dirName(d.file.path) || '/';
      let g = groupMap.get(folder);
      if (!g) {
        g = { folder, label: baseName(folder) || folder, items: [], expanded: false };
        groupMap.set(folder, g);
      }
      // skip = true 表示跳过（保留库中最早导入的副本），默认全部勾选跳过
      g.items.push({ idx: i, skip: true, ...d });
    }
    const groups = [...groupMap.values()].sort((a, b) => b.items.length - a.items.length);
    if (groups.length <= 3) groups.forEach((g) => { g.expanded = true; });

    const countState = () => {
      let skipN = 0, impN = 0;
      for (const g of groups) {
        for (const it of g.items) { if (it.skip) skipN++; else impN++; }
      }
      return { skipN, impN, total: skipN + impN };
    };

    const render = () => {
      const st = countState();
      ui.body.innerHTML = '';

      const bar = document.createElement('div');
      bar.className = 'v36-dedupe-bar';
      bar.innerHTML = `
        <span class="v36-dedupe-stat">${esc(isEn()
          ? `${st.total} duplicate audio files detected across ${groups.length} folders (non-duplicates already imported). Checked = Skip & keep earliest.`
          : `共检测到 ${st.total} 条波形内容一致的重复音频（分布于 ${groups.length} 个目录，其余非重复音频已正常入库）。勾选 = 跳过并保留最早版本。`)}</span>
        <div class="v36-dedupe-quick">
          <button type="button" class="btn small" id="v36CheckAllSkip">${esc(tr('全选跳过'))}</button>
          <button type="button" class="btn small ghost" id="v36UncheckAll">${esc(tr('全选导入'))}</button>
        </div>
      `;
      ui.body.appendChild(bar);

      const list = document.createElement('div');
      list.className = 'v36-dedupe-list';

      for (const g of groups) {
        const gSkip = g.items.filter((x) => x.skip).length;
        const gAllSkip = gSkip === g.items.length;
        const gEl = document.createElement('div');
        gEl.className = 'v36-dedupe-group';

        const head = document.createElement('div');
        head.className = 'v36-dedupe-ghead';
        head.innerHTML = `
          <label class="v36-chk-wrap">
            <input type="checkbox" class="v36-gchk" ${gAllSkip ? 'checked' : ''} />
            <span class="v36-gcaret">${g.expanded ? '▾' : '▸'}</span>
            <span class="v36-gname" title="${esc(g.folder)}">${esc(g.label)}</span>
          </label>
          <span class="v36-gpath muted" title="${esc(g.folder)}">${esc(g.folder)}</span>
          <span class="v36-gcnt mono">${gSkip}/${g.items.length} ${esc(tr('跳过'))}</span>
        `;
        const gchk = head.querySelector('.v36-gchk');
        gchk.indeterminate = gSkip > 0 && gSkip < g.items.length;
        gchk.addEventListener('change', (e) => {
          e.stopPropagation();
          const v = gchk.checked;
          for (const it of g.items) it.skip = v;
          render();
        });
        head.addEventListener('click', (e) => {
          if (e.target.tagName === 'INPUT') return;
          g.expanded = !g.expanded;
          render();
        });
        gEl.appendChild(head);

        if (g.expanded) {
          const rowsWrap = document.createElement('div');
          rowsWrap.className = 'v36-dedupe-rows';
          const showLimit = 120;
          const shown = g.items.slice(0, showLimit);
          for (const it of shown) {
            const ex = it.match.existing || {};
            const exCat = ex.categoryId && categoryName ? categoryName(ex.categoryId) : '';
            const row = document.createElement('div');
            row.className = 'v36-dedupe-row' + (it.skip ? ' is-skip' : ' is-import');
            row.innerHTML = `
              <input type="checkbox" class="v36-ichk" ${it.skip ? 'checked' : ''} title="${esc(tr('勾选跳过，取消勾选则仍导入'))}" />
              <div class="v36-dcell v36-dnew">
                <div class="v36-dname" title="${esc(it.file.path)}">${esc(it.file.name || baseName(it.file.path))}</div>
                <div class="v36-dsub muted">${esc(fmtDurShort(it.match.newMeta?.duration))} · ${esc(fmtBytesShort(it.file.size || it.match.newMeta?.size))}</div>
              </div>
              <span class="v36-darrow">＝</span>
              <div class="v36-dcell v36-dex">
                <div class="v36-dname" title="${esc(ex.path || '')}">${esc(ex.name || baseName(ex.path || ''))}</div>
                <div class="v36-dsub muted">${esc(exCat ? `[${exCat}] ` : '')}${esc(dirName(ex.path || ''))}</div>
              </div>
              <div class="v36-dops">
                <button type="button" class="btn tiny ghost v36-play-ex" title="${esc(tr('试听库中已有版本'))}">▶ ${esc(tr('已有'))}</button>
                <button type="button" class="btn tiny ghost v36-play-new" title="${esc(tr('试听本次新文件'))}">▶ ${esc(tr('新'))}</button>
              </div>
            `;
            row.querySelector('.v36-ichk').addEventListener('change', (e) => {
              it.skip = e.target.checked;
              render();
            });
            row.querySelector('.v36-play-ex').addEventListener('click', () => {
              if (ex.path && previewPath) void previewPath(ex.path);
            });
            row.querySelector('.v36-play-new').addEventListener('click', () => {
              if (it.file.path && previewPath) void previewPath(it.file.path);
            });
            rowsWrap.appendChild(row);
          }
          if (g.items.length > showLimit) {
            const more = document.createElement('div');
            more.className = 'v36-dedupe-more muted';
            more.textContent = isEn()
              ? `…and ${g.items.length - showLimit} more in this folder (use folder checkbox above to toggle all)`
              : `…该目录还有 ${g.items.length - showLimit} 条，直接勾选上方目录复选框即可批量控制`;
            rowsWrap.appendChild(more);
          }
          gEl.appendChild(rowsWrap);
        }
        list.appendChild(gEl);
      }

      ui.body.appendChild(list);

      bar.querySelector('#v36CheckAllSkip').addEventListener('click', () => {
        for (const g of groups) for (const it of g.items) it.skip = true;
        render();
      });
      bar.querySelector('#v36UncheckAll').addEventListener('click', () => {
        for (const g of groups) for (const it of g.items) it.skip = false;
        render();
      });

      ui.foot.innerHTML = `
        <button type="button" class="btn small ghost" id="v36SkipAllBtn">${esc(tr('全部跳过（保留已有）'))}</button>
        <button type="button" class="btn small ghost" id="v36ImportAllBtn">${esc(tr('全部仍导入'))}</button>
        <button type="button" class="btn small primary" id="v36ApplySelBtn">${esc(isEn()
          ? `Apply (Skip ${st.skipN} · Import ${st.impN})`
          : `应用选择（跳过 ${st.skipN} · 导入 ${st.impN}）`)}</button>
      `;

      let finished = false;
      const finish = async (toImportItems) => {
        if (finished) return;
        finished = true;
        ui.close();
        const skippedN = dupes.length - toImportItems.length;
        if (toImportItems.length > 0 && importRawFiles) {
          await importRawFiles(toImportItems.map((x) => x.file), importOptsSnap || toImportItems[0].opts || {});
        }
        if (createdCatIds && pruneEmptyCategories) {
          await pruneEmptyCategories(createdCatIds);
        }
        toast(isEn()
          ? `Duplicate review done: skipped ${skippedN}, imported ${toImportItems.length}`
          : `重复处理完成：跳过 ${skippedN} 条，导入 ${toImportItems.length} 条`);
        if (getCatalogAutoSave() && drivesToSave.length) {
          scheduleAutoSaveDrives(drivesToSave);
        }
      };

      // 点击右上角 × 或遮罩关闭时，视作「跳过重复」仍执行空分类清理与自动保存
      const origClose = ui.modal._close;
      ui.modal._close = () => {
        origClose();
        if (!finished) {
          finished = true;
          if (createdCatIds && pruneEmptyCategories) void pruneEmptyCategories(createdCatIds);
          if (getCatalogAutoSave() && drivesToSave.length) scheduleAutoSaveDrives(drivesToSave);
        }
      };

      ui.foot.querySelector('#v36SkipAllBtn').addEventListener('click', () => { void finish([]); });
      ui.foot.querySelector('#v36ImportAllBtn').addEventListener('click', () => {
        const all = [];
        for (const g of groups) for (const it of g.items) all.push(it);
        void finish(all);
      });
      ui.foot.querySelector('#v36ApplySelBtn').addEventListener('click', () => {
        const toImp = [];
        for (const g of groups) for (const it of g.items) if (!it.skip) toImp.push(it);
        void finish(toImp);
      });
    };

    render();
    ui.open();
  }

  // -------------------------------------------------------------------------
  // 全库存量查重工具（只清理资料库重复引用，绝不删除磁盘原文件）
  // -------------------------------------------------------------------------
  async function openLibraryDedupeModal() {
    const ui = ensureModal('v36LibDedupeModal', '全库音频内容查重', 'v36-modal-wide');
    let canceled = false;
    ui.body.innerHTML = `<div class="v36-loading">${esc(tr('正在建立音频内容指纹并比对重复项…'))}</div>`;
    ui.foot.innerHTML = `<button type="button" class="btn small ghost" id="v36ScanCancel">${esc(tr('取消'))}</button>`;
    ui.foot.querySelector('#v36ScanCancel').addEventListener('click', () => { canceled = true; ui.close(); });
    ui.open();

    // 增量补齐尚未生成 audio_sig 的条目（每次 120 条，最多 25 批 = 3000 条先扫描，避免一次卡住）
    let totalChecked = 0;
    for (let round = 0; round < 30; round++) {
      if (canceled) return;
      const bf = await sb.invoke('dedupe:backfill-sigs', { limit: 120 }).catch(() => null);
      if (!bf || !bf.ok || !bf.checked) break;
      totalChecked += bf.checked;
      const ld = ui.body.querySelector('.v36-loading');
      if (ld) {
        ld.textContent = isEn()
          ? `Indexing audio content signatures… (${totalChecked} scanned)`
          : `正在计算音频内容指纹…（已扫描 ${totalChecked} 条）`;
      }
      if (bf.checked < 120) break;
    }
    if (canceled) return;

    const scanRes = await sb.invoke('dedupe:scan-library', { limit: 600 }).catch(() => null);
    const groups = (scanRes && scanRes.ok && Array.isArray(scanRes.groups)) ? scanRes.groups : [];
    if (!groups.length) {
      ui.body.innerHTML = `<div class="v36-empty">${esc(tr('未发现内容重复的音频文件'))}</div>`;
      ui.foot.innerHTML = `<button type="button" class="btn small primary" id="v36OkClose">${esc(tr('关闭'))}</button>`;
      ui.foot.querySelector('#v36OkClose').addEventListener('click', () => ui.close());
      return;
    }

    const selected = new Set();
    for (const g of groups) {
      for (const d of g.duplicates) selected.add(d.path);
    }

    const render = () => {
      const totalDupes = groups.reduce((a, g) => a + g.duplicates.length, 0);
      ui.body.innerHTML = '';
      const bar = document.createElement('div');
      bar.className = 'v36-dedupe-bar';
      bar.innerHTML = `
        <span class="v36-dedupe-stat">${esc(isEn()
          ? `Found ${groups.length} duplicate groups (${totalDupes} extra copies). Removing only cleans library entries; disk files are untouched.`
          : `发现 ${groups.length} 组内容完全一致的音频（共 ${totalDupes} 条冗余副本）。移除仅清理 SoundBin 清单，绝不删除磁盘原文件。`)}</span>
        <div class="v36-dedupe-quick">
          <button type="button" class="btn small" id="v36LibSelAll">${esc(tr('全选副本'))}</button>
          <button type="button" class="btn small ghost" id="v36LibSelNone">${esc(tr('清空选择'))}</button>
        </div>
      `;
      ui.body.appendChild(bar);

      const list = document.createElement('div');
      list.className = 'v36-dedupe-list';
      for (const g of groups.slice(0, 200)) {
        const box = document.createElement('div');
        box.className = 'v36-dedupe-group';
        const orig = g.original;
        const origCat = orig.categoryId && categoryName ? categoryName(orig.categoryId) : '';
        box.innerHTML = `
          <div class="v36-dedupe-ghead v36-orig-head">
            <span class="v36-tag-keep">${esc(tr('保留最早'))}</span>
            <span class="v36-gname" title="${esc(orig.path)}">${esc(orig.name)}</span>
            <span class="v36-gpath muted">${esc(origCat ? `[${origCat}] ` : '')}${esc(orig.dir)}</span>
            <span class="v36-gcnt mono">${esc(fmtDurShort(orig.duration))}</span>
          </div>
        `;
        const wrap = document.createElement('div');
        wrap.className = 'v36-dedupe-rows';
        for (const d of g.duplicates) {
          const dCat = d.categoryId && categoryName ? categoryName(d.categoryId) : '';
          const row = document.createElement('div');
          row.className = 'v36-dedupe-row' + (selected.has(d.path) ? ' is-skip' : '');
          row.innerHTML = `
            <input type="checkbox" class="v36-ichk" ${selected.has(d.path) ? 'checked' : ''} />
            <div class="v36-dcell">
              <div class="v36-dname" title="${esc(d.path)}">${esc(d.name)}</div>
              <div class="v36-dsub muted">${esc(dCat ? `[${dCat}] ` : '')}${esc(d.dir)}</div>
            </div>
            <div class="v36-dops">
              <button type="button" class="btn tiny ghost v36-pbtn">▶</button>
            </div>
          `;
          row.querySelector('.v36-ichk').addEventListener('change', (e) => {
            if (e.target.checked) selected.add(d.path); else selected.delete(d.path);
            render();
          });
          row.querySelector('.v36-pbtn').addEventListener('click', () => {
            if (previewPath) void previewPath(d.path);
          });
          wrap.appendChild(row);
        }
        box.appendChild(wrap);
        list.appendChild(box);
      }
      ui.body.appendChild(list);

      bar.querySelector('#v36LibSelAll').addEventListener('click', () => {
        for (const g of groups) for (const d of g.duplicates) selected.add(d.path);
        render();
      });
      bar.querySelector('#v36LibSelNone').addEventListener('click', () => {
        selected.clear();
        render();
      });

      ui.foot.innerHTML = `
        <button type="button" class="btn small ghost" id="v36LibClose">${esc(tr('关闭'))}</button>
        <button type="button" class="btn small danger" id="v36LibRemove" ${selected.size ? '' : 'disabled'}>${esc(isEn()
          ? `Remove ${selected.size} Duplicates from Library`
          : `从清单移除选中的 ${selected.size} 条重复项`)}</button>
      `;
      ui.foot.querySelector('#v36LibClose').addEventListener('click', () => ui.close());
      ui.foot.querySelector('#v36LibRemove').addEventListener('click', async () => {
        const paths = [...selected];
        ui.close();
        if (paths.length && removePathsFromLibrary) {
          await removePathsFromLibrary(paths);
          toast(isEn()
            ? `Removed ${paths.length} duplicate entries from library (disk files untouched)`
            : `已从清单移除 ${paths.length} 条重复记录（磁盘原文件未动）`);
        }
      });
    };
    render();
  }

  // -------------------------------------------------------------------------
  // 2) 移动硬盘便携记录（.soundbin\catalog.sbcat）：自动保存 + 跨设备自动识别载入
  // -------------------------------------------------------------------------
  function catalogDismissKey(infoOrRoot, createdAt) {
    if (infoOrRoot && typeof infoOrRoot === 'object') {
      return `${infoOrRoot.driveUid || infoOrRoot.root}|${infoOrRoot.createdAt}`;
    }
    return `${infoOrRoot}|${createdAt}`;
  }

  function formatCatalogLoadToast(res, fallbackRoot) {
    const root = res.mountPrefix || fallbackRoot || '';
    const changed = (Number(res.inserted) || 0) + (Number(res.updated) || 0) + (Number(res.relinked) || 0);
    const relinkNote = res.relinked
      ? (isEn() ? ` (${res.relinked} relinked)` : `（含 ${res.relinked} 条换盘符重链）`)
      : '';
    const warnMissing = (res.sampleTotal > 0 && res.verifiedSamples === 0)
      ? (isEn() ? ' — source drive not found; please rescan or relink folder' : '（提示：暂未找到原音频所在磁盘，可重新扫描或一键重定位目录）')
      : '';
    return isEn()
      ? `Loaded ${changed.toLocaleString()} items${relinkNote} & ${res.categoriesAdded || 0} categories from ${root}${warnMissing}`
      : `已从 ${root} 载入 ${changed.toLocaleString()} 条素材${relinkNote}、${res.categoriesAdded || 0} 个分类${warnMissing}`;
  }

  function scheduleAutoSaveDrives(driveRoots) {
    const roots = [...new Set((driveRoots || []).filter(Boolean))];
    if (!roots.length) return;
    lastAutoSavePromise = lastAutoSavePromise.then(async () => {
      const includeHistory = getCatalogIncludeHistory();
      for (const root of roots) {
        try {
          const r = await sb.invoke('catalog:save', { drivePrefix: root, includeHistory, auto: true });
          if (r && r.ok) {
            // 记录本机刚写的快照戳（同时兼容 driveUid 与盘符键），避免本机重启把自己当成「外部新盘」提醒
            dismissCatalogKey(`${r.driveUid || root}|${r.createdAt}`);
            dismissCatalogKey(`${root}|${r.createdAt}`);
          }
        } catch { /* ignore read-only drives or sandbox block */ }
      }
    });
  }

  async function checkPortableDrivesBanner() {
    // 3.7.0 取消开机自动弹横幅；改为用户向 SoundBin 任意区域拖入硬盘/目录/.sbcat 时按需提示
    const old = document.getElementById('catalogBanner');
    if (old) old.classList.add('hidden');
  }

  /**
   * 3.7.0 拖入检测：当用户把外接盘根目录、含 .soundbin 的目录、或 .sbcat 文件拖进 SoundBin 任意位置时，
   * 弹窗询问「载入便携记录」还是「按普通文件夹导入」。返回 'loaded' | 'scan' | 'cancel'。
   */
  async function checkDroppedPathsForCatalog(paths) {
    try {
      const list = Array.isArray(paths) ? paths.filter(Boolean) : [];
      if (!list.length) return 'scan';

      // Case A: 直接拖入了 .sbcat 文件
      const directSbcat = list.find((p) => /\.sbcat$/i.test(String(p)));
      let matchInfo = null;
      if (directSbcat) {
        const root = extractDriveRoot(directSbcat) || dirName(directSbcat);
        matchInfo = {
          catalogPath: directSbcat,
          root,
          deviceName: '',
          itemCount: 0,
          categoryCount: 0,
          createdAt: 0,
          isDirectFile: true
        };
      } else {
        // Case B: 拖入的是目录或盘符（单拖散落音频文件不打扰）
        const info = await sb.invoke('drag:inspect', list).catch(() => []);
        const dirs = (Array.isArray(info) ? info : []).filter((x) => x && x.isDir && x.path);
        if (!dirs.length) return 'scan';

        const det = await sb.invoke('catalog:detect').catch(() => null);
        if (!det || !det.ok || !Array.isArray(det.found) || !det.found.length) return 'scan';

        // 优先匹配直接拖入盘符根目录或 .soundbin 目录；也匹配拖入目录所在盘的外部设备记录
        const myDevice = det.deviceName || '';
        for (const d of dirs) {
          const dp = String(d.path);
          const dRoot = extractDriveRoot(dp).toUpperCase() || (/^(\/Volumes\/[^/]+)/i.exec(dp)?.[1]?.toUpperCase() || '');
          const isDriveRoot = /^[A-Za-z]:\\?$/.test(dp.trim()) || /^\/Volumes\/[^/]+\/?$/i.test(dp.trim()) || /[\\/]\.soundbin[\\/]?$/i.test(dp.trim());
          const found = det.found.find((c) => {
            if (!c || !c.catalogPath) return false;
            const cRoot = String(c.root || '').toUpperCase();
            if (dRoot && cRoot && (cRoot === dRoot || cRoot.startsWith(dRoot) || dRoot.startsWith(cRoot))) {
              // 3.7.0 拖入盘符根/.soundbin，或拖入子目录时该盘存在未在本库完整载入的旧档案（含同机重装/新建库）时均询问
              return isDriveRoot || (c.deviceName && c.deviceName !== myDevice) || (!c.localLoaded && Number(c.itemCount) > 0);
            }
            return false;
          });
          if (found) { matchInfo = found; break; }
        }
      }
      if (!matchInfo) return 'scan';

      return await new Promise((resolve) => {
        const ui = ensureModal('v36DropCatalogModal', '检测到移动硬盘便携记录', 'v36-modal-sm');
        const devNote = matchInfo.deviceName ? `${matchInfo.deviceName}` : tr('便携记录文件');
        const countBits = [];
        if (matchInfo.itemCount) countBits.push(`${matchInfo.itemCount.toLocaleString()} ${tr('条音频')}`);
        if (matchInfo.categoryCount) countBits.push(`${matchInfo.categoryCount} ${tr('个分类')}`);
        if (matchInfo.createdAt) countBits.push(fmtDateShort(matchInfo.createdAt));

        ui.body.innerHTML = `
          <div class="v36-drop-cat-card">
            <div class="v36-drop-cat-title">💾 <strong>${esc(matchInfo.root || baseName(matchInfo.catalogPath))}</strong> · ${esc(devNote)}</div>
            ${countBits.length ? `<div class="v36-drop-cat-meta mono">${esc(countBits.join(' · '))}</div>` : ''}
            <label class="v36-switch-row" style="margin-top:10px">
              <input type="checkbox" id="v36DropCatHist" ${getCatalogIncludeHistory() ? 'checked' : ''} />
              <span>${esc(tr('同步载入检索历史'))}</span>
            </label>
          </div>
        `;
        ui.foot.innerHTML = `
          <button type="button" class="btn small ghost" id="v36DropCatCancel">${esc(tr('取消'))}</button>
          ${matchInfo.isDirectFile ? '' : `<button type="button" class="btn small" id="v36DropCatScan">${esc(tr('按普通文件夹导入'))}</button>`}
          <button type="button" class="btn small accent-soft" id="v36DropCatLoad">${esc(tr('✓ 载入便携记录'))}</button>
        `;

        let settled = false;
        const done = (val) => {
          if (settled) return;
          settled = true;
          ui.close();
          resolve(val);
        };
        const origClose = ui.modal._close;
        ui.modal._close = () => { origClose(); if (!settled) { settled = true; resolve('cancel'); } };

        ui.foot.querySelector('#v36DropCatCancel').addEventListener('click', () => done('cancel'));
        const scanBtn = ui.foot.querySelector('#v36DropCatScan');
        if (scanBtn) scanBtn.addEventListener('click', () => done('scan'));
        const loadBtn = ui.foot.querySelector('#v36DropCatLoad');
        loadBtn.addEventListener('click', async () => {
          loadBtn.disabled = true;
          loadBtn.textContent = tr('载入中…');
          const includeHistory = !!ui.body.querySelector('#v36DropCatHist')?.checked;
          const res = await sb.invoke('catalog:load', {
            catalogPath: matchInfo.catalogPath,
            mountPrefix: matchInfo.root,
            mode: 'merge',
            includeHistory
          }).catch((e) => ({ ok: false, error: String(e) }));
          if (!res || !res.ok) {
            loadBtn.disabled = false;
            loadBtn.textContent = tr('✓ 载入便携记录');
            toast(isEn() ? `Load failed: ${res?.error || 'error'}` : `载入失败：${res?.error || '未知错误'}`);
            return;
          }
          if (reloadAfterCatalogImport) await reloadAfterCatalogImport(res);
          toast(formatCatalogLoadToast(res, matchInfo.root || ''), 4800);
          done('loaded');
        });
        ui.open();
      });
    } catch {
      return 'scan';
    }
  }

  function showCatalogBanner(info) {
    let banner = document.getElementById('catalogBanner');
    if (!banner) {
      const host = document.getElementById('missingBanner')?.parentElement || document.querySelector('.main-pane') || document.body;
      banner = document.createElement('div');
      banner.id = 'catalogBanner';
      banner.className = 'catalog-banner';
      const ref = document.getElementById('missingBanner');
      if (ref && ref.parentElement) ref.parentElement.insertBefore(banner, ref.nextSibling);
      else host.prepend(banner);
    }
    const devNote = info.deviceName ? ` · ${info.deviceName}` : '';
    const revNote = info.revision > 1 ? ` · v${info.revision}` : '';
    const countTxt = info.itemCount ? `${info.itemCount.toLocaleString()} ${tr('条')}` : '';
    const catTxt = info.categoryCount ? `${info.categoryCount} ${tr('分类')}` : '';
    const metaStr = [countTxt, catTxt].filter(Boolean).join(' · ');
    banner.innerHTML = `
      <span class="catalog-banner-icon">💾</span>
      <span class="catalog-banner-text">${esc(isEn()
        ? `Detected portable SoundBin catalog on ${info.root} (${metaStr}${devNote}${revNote})`
        : `检测到硬盘 ${info.root} 的 SoundBin 便携记录（${metaStr}${devNote}${revNote}）`)}</span>
      <label class="catalog-banner-chk"><input type="checkbox" id="catBannerHist" ${getCatalogIncludeHistory() ? 'checked' : ''} /> <span>${esc(tr('含检索历史'))}</span></label>
      <button type="button" class="btn small primary" id="catBannerLoad">${esc(tr('一键载入'))}</button>
      <button type="button" class="btn small ghost" id="catBannerIgnore">${esc(tr('忽略'))}</button>
    `;
    banner.classList.remove('hidden');

    banner.querySelector('#catBannerIgnore').addEventListener('click', () => {
      dismissCatalogKey(catalogDismissKey(info));
      dismissCatalogKey(`${info.root}|${info.createdAt}`);
      banner.classList.add('hidden');
    });
    banner.querySelector('#catBannerLoad').addEventListener('click', async () => {
      const btn = banner.querySelector('#catBannerLoad');
      const includeHistory = !!banner.querySelector('#catBannerHist')?.checked;
      btn.disabled = true;
      btn.textContent = tr('载入中…');
      const res = await sb.invoke('catalog:load', {
        catalogPath: info.catalogPath,
        mountPrefix: info.root,
        mode: 'merge',
        includeHistory
      }).catch((e) => ({ ok: false, error: String(e) }));
      if (!res || !res.ok) {
        btn.disabled = false;
        btn.textContent = tr('一键载入');
        toast(isEn() ? `Load failed: ${res?.error || 'unknown'}` : `载入失败：${res?.error || '未知错误'}`);
        return;
      }
      dismissCatalogKey(catalogDismissKey(info));
      dismissCatalogKey(`${info.root}|${info.createdAt}`);
      banner.classList.add('hidden');
      if (reloadAfterCatalogImport) await reloadAfterCatalogImport(res);
      toast(formatCatalogLoadToast(res, info.root), 4800);
    });
  }

  async function openCatalogModal() {
    const ui = ensureModal('v36CatalogModal', '移动硬盘便携记录', 'v36-modal-med');
    const render = async () => {
      ui.body.innerHTML = `<div class="v36-loading">${esc(tr('正在读取盘符信息…'))}</div>`;
      ui.foot.innerHTML = '';
      const [drvRes, detRes] = await Promise.all([
        sb.invoke('catalog:drives').catch(() => null),
        sb.invoke('catalog:detect').catch(() => null)
      ]);
      const drives = (drvRes && drvRes.ok && Array.isArray(drvRes.drives)) ? drvRes.drives : [];
      const detected = (detRes && detRes.ok && Array.isArray(detRes.found)) ? detRes.found : [];

      ui.body.innerHTML = '';

      // 顶部开关条
      const prefs = document.createElement('div');
      prefs.className = 'v36-cat-prefs';
      prefs.innerHTML = `
        <label class="v36-switch-row">
          <input type="checkbox" id="v36CatAuto" ${getCatalogAutoSave() ? 'checked' : ''} />
          <span>${esc(tr('导入完成后自动更新对应硬盘的便携记录（.soundbin\\catalog.sbcat）'))}</span>
        </label>
        <label class="v36-switch-row">
          <input type="checkbox" id="v36CatHist" ${getCatalogIncludeHistory() ? 'checked' : ''} />
          <span>${esc(tr('保存 / 载入时包含检索历史与收藏方案'))}</span>
        </label>
      `;
      prefs.querySelector('#v36CatAuto').addEventListener('change', (e) => setCatalogAutoSave(e.target.checked));
      prefs.querySelector('#v36CatHist').addEventListener('change', (e) => setCatalogIncludeHistory(e.target.checked));
      ui.body.appendChild(prefs);

      // 本机已索引盘符列表（保存到移动硬盘）
      const secA = document.createElement('div');
      secA.className = 'v36-cat-sec';
      secA.innerHTML = `<div class="v36-cat-sec-title">${esc(tr('保存到硬盘（跨设备免重扫）'))}</div>`;
      if (!drives.length) {
        secA.innerHTML += `<div class="v36-empty-sm muted">${esc(tr('当前库暂无素材'))}</div>`;
      } else {
        for (const d of drives) {
          const ex = d.existing;
          const row = document.createElement('div');
          row.className = 'v36-cat-row';
          row.innerHTML = `
            <div class="v36-cat-info">
              <div class="v36-cat-name"><strong>${esc(d.root)}</strong> · ${d.count.toLocaleString()} ${esc(tr('条'))} · ${esc(fmtSize ? fmtSize(d.bytes) : fmtBytesShort(d.bytes))} · ${d.catCount} ${esc(tr('分类'))}</div>
              <div class="v36-cat-sub muted">${ex
                ? esc(isEn()
                  ? `Saved: ${fmtDateShort(ex.createdAt)} (${fmtBytesShort(ex.fileBytes)})`
                  : `已存记录：${fmtDateShort(ex.createdAt)}（${fmtBytesShort(ex.fileBytes)}）`)
                : esc(tr('尚未生成便携记录'))}</div>
            </div>
            <button type="button" class="btn small primary v36-save-drv">${esc(ex ? tr('更新记录') : tr('保存记录'))}</button>
          `;
          row.querySelector('.v36-save-drv').addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = tr('写入中…');
            const r = await sb.invoke('catalog:save', {
              drivePrefix: d.root,
              includeHistory: getCatalogIncludeHistory()
            }).catch((e) => ({ ok: false, error: String(e) }));
            if (r && r.ok) {
              dismissCatalogKey(`${r.driveUid || d.root}|${r.createdAt}`);
              dismissCatalogKey(`${d.root}|${r.createdAt}`);
              const revTag = r.revision ? ` · v${r.revision}` : '';
              toast(isEn()
                ? `Saved portable record to ${d.root}.soundbin\\catalog.sbcat (${fmtBytesShort(r.fileBytes)}${revTag})`
                : `已写入 ${d.root}.soundbin\\catalog.sbcat（${r.itemCount.toLocaleString()} 条，${fmtBytesShort(r.fileBytes)}${revTag}）`, 3600);
              await render();
            } else {
              btn.disabled = false;
              btn.textContent = tr('保存记录');
              toast(isEn() ? `Save failed: ${r?.error || 'error'}` : `保存失败：${r?.error || '未知错误'}`);
            }
          });
          secA.appendChild(row);
        }
      }
      ui.body.appendChild(secA);

      // 已检测到的移动硬盘记录（一键载入）
      const secB = document.createElement('div');
      secB.className = 'v36-cat-sec';
      secB.innerHTML = `<div class="v36-cat-sec-title">${esc(tr('已检测到的硬盘记录（一键恢复分类与元数据）'))}</div>`;
      if (!detected.length) {
        secB.innerHTML += `<div class="v36-empty-sm muted">${esc(tr('暂未在已挂载盘符根目录检测到 .soundbin\\catalog.sbcat'))}</div>`;
      } else {
        for (const c of detected) {
          const row = document.createElement('div');
          row.className = 'v36-cat-row';
          const revTxt = c.revision > 1 ? ` · v${c.revision}` : '';
          row.innerHTML = `
            <div class="v36-cat-info">
              <div class="v36-cat-name"><strong>${esc(c.root)}</strong> · ${c.itemCount.toLocaleString()} ${esc(tr('条'))} · ${c.categoryCount} ${esc(tr('分类'))}</div>
              <div class="v36-cat-sub muted">${esc(c.deviceName || 'Unknown')}${esc(revTxt)} · ${esc(fmtDateShort(c.createdAt))} · ${esc(fmtBytesShort(c.fileBytes))}</div>
            </div>
            <button type="button" class="btn small accent-soft v36-load-drv">${esc(tr('一键载入'))}</button>
          `;
          row.querySelector('.v36-load-drv').addEventListener('click', async (ev) => {
            const btn = ev.currentTarget;
            btn.disabled = true;
            btn.textContent = tr('载入中…');
            const r = await sb.invoke('catalog:load', {
              catalogPath: c.catalogPath,
              mountPrefix: c.root,
              mode: 'merge',
              includeHistory: getCatalogIncludeHistory()
            }).catch((e) => ({ ok: false, error: String(e) }));
            if (r && r.ok) {
              dismissCatalogKey(catalogDismissKey(c));
              dismissCatalogKey(`${c.root}|${c.createdAt}`);
              if (reloadAfterCatalogImport) await reloadAfterCatalogImport(r);
              ui.close();
              toast(formatCatalogLoadToast(r, c.root), 4800);
            } else {
              btn.disabled = false;
              btn.textContent = tr('一键载入');
              toast(isEn() ? `Load failed: ${r?.error || 'error'}` : `载入失败：${r?.error || '未知错误'}`);
            }
          });
          secB.appendChild(row);
        }
      }
      ui.body.appendChild(secB);

      ui.foot.innerHTML = `
        <button type="button" class="btn small ghost" id="v36PickCatFile">${esc(tr('从文件选择载入…'))}</button>
        <button type="button" class="btn small primary" id="v36CatDone">${esc(tr('完成'))}</button>
      `;
      ui.foot.querySelector('#v36PickCatFile').addEventListener('click', async () => {
        const r = await sb.invoke('catalog:load', {
          pickFile: true,
          mode: 'merge',
          includeHistory: getCatalogIncludeHistory()
        }).catch((e) => ({ ok: false, error: String(e) }));
        if (!r || r.canceled) return;
        if (r.ok) {
          if (reloadAfterCatalogImport) await reloadAfterCatalogImport(r);
          ui.close();
          toast(formatCatalogLoadToast(r, r.mountPrefix || ''), 4800);
        } else {
          toast(isEn() ? `Load failed: ${r?.error || 'error'}` : `载入失败：${r?.error || '未知错误'}`);
        }
      });
      ui.foot.querySelector('#v36CatDone').addEventListener('click', () => ui.close());
    };
    ui.open();
    await render();
  }

  const V36_MODAL_IDS = ['v36DedupeModal', 'v36LibDedupeModal', 'v36DropCatalogModal', 'v36CatalogModal'];
  function hasOpenModal() {
    return V36_MODAL_IDS.some((id) => {
      const el = document.getElementById(id);
      return !!(el && !el.classList.contains('hidden'));
    });
  }
  function closeTopModal() {
    for (let i = V36_MODAL_IDS.length - 1; i >= 0; i--) {
      const el = document.getElementById(V36_MODAL_IDS[i]);
      if (el && !el.classList.contains('hidden')) {
        if (typeof el._close === 'function') el._close();
        else el.classList.add('hidden');
        return true;
      }
    }
    return false;
  }

  return {
    beginImportSession,
    filterImportChunk,
    onImportFinished,
    openLibraryDedupeModal,
    openCatalogModal,
    checkPortableDrivesBanner,
    checkDroppedPathsForCatalog,
    scheduleAutoSaveDrives,
    hasOpenModal,
    closeTopModal,
    getDedupeMode,
    setDedupeMode,
    getCatalogAutoSave,
    setCatalogAutoSave,
    _reloadAfterCatalogImport: reloadAfterCatalogImport
  };
}
