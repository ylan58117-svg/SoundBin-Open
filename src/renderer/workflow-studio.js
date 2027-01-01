'use strict';

/* ==========================================================================
   workflow-studio.js — 2.1.2 工作流与 DAW 深化模块
   1) Sound Basket（声音收集篮：跨库临时收集、快速试听、一键多文件拖入 DAW、UCS v8.2.1 规范自定义模板导出 + AI 官方 CatID 匹配）
   2) Smart Collections（跨库虚拟智能集合：按搜索词/格式/声道/时长实时筛选，零文件复制）
   ========================================================================== */

import {
  UCS_TEMPLATES,
  searchUcs,
  getUcsEntry,
  formatUcsLabel,
  formatUcsExportName,
  suggestUcsForItem,
  getUcsMeta
} from './ucs-engine.js';
import { matchAdvFilter, describeAdvFilter } from './studio-enhancements.js';

const BASKET_KEY = 'sbSoundBasketV1';
const SMART_KEY = 'sbSmartColsV1';
const UCS_PREF_KEY = 'sbUcsExportPrefV2';

export function initWorkflowStudio({ sb, state, getSelectedItems, playItem, startDragOut, startDragOutPaths, hydratePaths, applySmartRule, getCurrentRule, aiAssignUcs, onOpen, onLanSendBasket, toast }) {
  // ---------------- Persistence ----------------
  let basket = [];
  let smartCols = [];
  try { basket = JSON.parse(localStorage.getItem(BASKET_KEY) || '[]') || []; } catch { basket = []; }
  try { smartCols = JSON.parse(localStorage.getItem(SMART_KEY) || '[]') || []; } catch { smartCols = []; }
  const saveBasket = () => { try { localStorage.setItem(BASKET_KEY, JSON.stringify(basket)); } catch { /* ignore */ } };
  const saveSmarts = () => { try { localStorage.setItem(SMART_KEY, JSON.stringify(smartCols)); } catch { /* ignore */ } };

  // ---------------- 1. Sound Basket Panel ----------------
  const btnBasket = document.getElementById('btnBasket');
  const badge = document.getElementById('basketBadge');
  let panel = document.getElementById('basketPanel');
  if (!panel) {
    panel = document.createElement('aside');
    panel.id = 'basketPanel';
    panel.className = 'basket-panel hidden';
    panel.innerHTML = [
      '<div class="basket-head">',
      '  <div class="basket-title"><span>Sound Basket · 收集篮</span><em id="basketCount">0 条</em></div>',
      '  <div class="basket-head-ops">',
      '    <button type="button" class="btn small accent-soft" id="basketAddSel" title="把列表当前选中的音效加入收集篮 (B)">＋ 加入选中</button>',
      '    <button type="button" class="icon-btn" id="basketClose" title="关闭收集篮">✕</button>',
      '  </div>',
      '</div>',
      '<div class="basket-actions">',
      '  <button type="button" class="btn small" id="basketDragDaw" draggable="true" title="按住直接把篮内全部素材拖进 Pro Tools / Reaper / Cubase / Ableton">拖全部入 DAW</button>',
      '  <button type="button" class="btn small accent-soft" id="basketLanSend" title="将收集篮内跨分类挑出的音频作为合集隔空发送到局域网其他设备">📡 隔空发送…</button>',
      '  <button type="button" class="btn small" id="basketCopyPaths" title="复制所有素材路径">复制路径</button>',
      '  <button type="button" class="btn small" id="basketUcsToggle" title="按行业标准 (UCS) 一键分类整理导出">标准导出 ▾</button>',
      '  <button type="button" class="btn small ghost" id="basketClear">清空</button>',
      '</div>',
      '<div class="basket-ucs hidden" id="basketUcsBox">',
      '  <div class="ucs-ver-bar"><span id="ucsMetaBadge">行业标准命名 (UCS v8.2.1)</span><button type="button" class="btn small ghost" id="ucsAiMatchBtn" title="用 AI 结合官方 UCS v8.2.1 标准为篮内音频自动归类">✦ AI 自动归类</button></div>',
      '  <div class="ucs-simple-bar">',
      '    <select id="ucsTplPreset" title="选择导出命名风格">' + UCS_TEMPLATES.map((t) => `<option value="${t.id}">${t.label}</option>`).join('') + '<option value="custom">自定义模板…</option></select>',
      '    <button type="button" class="btn small ghost" id="ucsAdvToggle" title="展开/收起 CatID 检索与自定义命名格式">高级规则 ▾</button>',
      '    <button type="button" class="btn small accent-soft" id="ucsRunExport">一键安全导出…</button>',
      '  </div>',
      '  <div class="ucs-adv-box hidden" id="ucsAdvBox">',
      '    <div class="ucs-grid">',
      '      <label>搜索官方分类（中/英/同义词）<input id="ucsCatSearch" type="text" placeholder="如：爆炸 / 脚步 / 汽车 / EXPL…"/></label>',
      '      <label>按大类建文件夹<span class="ucs-chk" style="margin-top:4px"><input type="checkbox" id="ucsSubdir" checked/> 自动分目录整理</span></label>',
      '      <label class="ucs-span2">目标分类 (CatID)<select id="ucsCat"><option value="__AUTO__">自动按每条素材匹配（推荐）</option></select></label>',
      '      <label class="ucs-span2">自定义命名格式 <em class="ucs-vars">{CatID} {SubCategory} {FXName} {CreatorID} {SourceID} {Index}</em><input id="ucsTemplate" type="text" value="{CatID}_{FXName}_{CreatorID}_{SourceID}"/></label>',
      '      <label>作者缩写 (CreatorID)<input id="ucsCreator" type="text" value="SB" placeholder="如：ZH / Studio" maxlength="16"/></label>',
      '      <label>项目代号 (SourceID)<input id="ucsSource" type="text" value="PROJ01" placeholder="如：FILM01" maxlength="20"/></label>',
      '    </div>',
      '  </div>',
      '  <div class="ucs-preview mono" id="ucsPreview"></div>',
      '</div>',
      '<div class="basket-list" id="basketList"></div>'
    ].join('\n');
    document.body.appendChild(panel);
  }

  const elCount = panel.querySelector('#basketCount');
  const elList = panel.querySelector('#basketList');
  const elUcsBox = panel.querySelector('#basketUcsBox');
  const elUcsPreset = panel.querySelector('#ucsTplPreset');
  const elUcsTpl = panel.querySelector('#ucsTemplate');
  const elUcsSearch = panel.querySelector('#ucsCatSearch');
  const elUcsCat = panel.querySelector('#ucsCat');
  const elUcsCreator = panel.querySelector('#ucsCreator');
  const elUcsSource = panel.querySelector('#ucsSource');
  const elUcsSubdir = panel.querySelector('#ucsSubdir');
  const elUcsPreview = panel.querySelector('#ucsPreview');
  const elUcsBadge = panel.querySelector('#ucsMetaBadge');

  try {
    const savedPref = JSON.parse(localStorage.getItem(UCS_PREF_KEY) || 'null');
    if (savedPref) {
      if (savedPref.template) elUcsTpl.value = savedPref.template;
      if (savedPref.preset) elUcsPreset.value = savedPref.preset;
      if (savedPref.creator) elUcsCreator.value = savedPref.creator;
      if (savedPref.source) elUcsSource.value = savedPref.source;
      if (typeof savedPref.subdir === 'boolean') elUcsSubdir.checked = savedPref.subdir;
    }
  } catch { /* ignore */ }
  const saveUcsPref = () => {
    try {
      localStorage.setItem(UCS_PREF_KEY, JSON.stringify({
        preset: elUcsPreset.value, template: elUcsTpl.value,
        creator: elUcsCreator.value, source: elUcsSource.value, subdir: elUcsSubdir.checked
      }));
    } catch { /* ignore */ }
  };

  function populateUcsCatSelect(filterQuery = '') {
    const curVal = elUcsCat.value || '__AUTO__';
    const matches = searchUcs(filterQuery, 60);
    const meta = getUcsMeta();
    if (elUcsBadge) elUcsBadge.textContent = `UCS v${meta.version} · ${meta.count || 753} 官方 CatID`;
    elUcsCat.textContent = '';
    const autoOpt = document.createElement('option');
    autoOpt.value = '__AUTO__';
    autoOpt.textContent = '自动按每条素材匹配官方 CatID（推荐）';
    elUcsCat.appendChild(autoOpt);
    for (const e of matches) {
      const opt = document.createElement('option');
      opt.value = e.id;
      opt.textContent = formatUcsLabel(e);
      elUcsCat.appendChild(opt);
    }
    if ([...elUcsCat.options].some((o) => o.value === curVal)) elUcsCat.value = curVal;
    else if (filterQuery && matches.length) elUcsCat.value = matches[0].id;
  }

  function buildExportEntries() {
    const catSel = elUcsCat.value || '__AUTO__';
    const tpl = (elUcsTpl.value || '{CatID}_{FXName}_{CreatorID}_{SourceID}').trim();
    const creator = elUcsCreator.value || 'SB';
    const source = elUcsSource.value || 'PROJ01';
    const seenNames = new Map();
    return basket.map((b, idx) => {
      const it = state.byPath.get(b.path) || { path: b.path, name: b.name };
      const overrideCat = b.ucsCatId || (catSel !== '__AUTO__' ? catSel : (it.ucsCatId || '__AUTO__'));
      const res = formatUcsExportName(it, {
        catId: overrideCat, template: tpl, creator, source, index: idx + 1
      });
      const dupKey = (elUcsSubdir.checked ? res.catFolder + '/' : '') + res.targetName.toLowerCase();
      const dupCnt = (seenNames.get(dupKey) || 0) + 1;
      seenNames.set(dupKey, dupCnt);
      if (dupCnt > 1) res.warnings.push('同批重名，导出自动顺延编号');
      return {
        src: b.path, origName: it.name || b.name, targetName: res.targetName,
        catId: res.catId, validCatId: res.validCatId, catFolder: res.catFolder,
        warnings: res.warnings, notes: b.notes || ''
      };
    });
  }

  function renderUcsPreview() {
    if (elUcsBox.classList.contains('hidden')) return;
    const entries = buildExportEntries();
    if (!entries.length) {
      elUcsPreview.textContent = '收集篮为空，先加入音效再预览 UCS v8.2.1 规范导出命名。';
      return;
    }
    const validCnt = entries.filter((e) => e.validCatId).length;
    const warnCnt = entries.filter((e) => e.warnings.length).length;
    const hdr = `校验：${validCnt}/${entries.length} 条符合官方 UCS v8.2.1 CatID` + (warnCnt ? ` · ⚠ ${warnCnt} 条提示` : ' · ✓ 全部通过');
    const lines = [hdr, ...entries.slice(0, 6).map((e, i) => {
      const tag = e.validCatId ? '✓' : '⚠';
      const w = e.warnings.length ? ` [${e.warnings[0]}]` : '';
      return `${i + 1}. ${tag} ${e.origName} → ${elUcsSubdir.checked ? e.catFolder + '/' : ''}${e.targetName}${w}`;
    })];
    if (entries.length > 6) lines.push(`… 共 ${entries.length} 条（冲突自动顺延编号，绝不覆盖原文件）`);
    elUcsPreview.textContent = lines.join('\n');
  }

  function renderBasket() {
    if (badge) {
      badge.textContent = String(basket.length);
      badge.classList.toggle('hidden', basket.length === 0);
    }
    elCount.textContent = `${basket.length} 条`;
    elList.textContent = '';
    if (!basket.length) {
      const empty = document.createElement('div');
      empty.className = 'basket-empty';
      empty.textContent = '按 B 键或点「＋ 加入选中」把候选音效放入收集篮，随时一键拖进 DAW 或按 UCS 规范安全导出。';
      elList.appendChild(empty);
      renderUcsPreview();
      return;
    }
    for (const entry of basket) {
      const it = state.byPath.get(entry.path);
      const row = document.createElement('div');
      row.className = 'basket-row';
      row.draggable = true;
      row.addEventListener('dragstart', (e) => {
        // 3.6.3 拖拽时实时读取 state.byPath，彻底避免分页模式闭包陈旧丢失裁剪/变调/FX 烘焙
        const liveIt = state.byPath.get(entry.path);
        if (liveIt && typeof startDragOut === 'function') {
          startDragOut(liveIt, e);
          return;
        }
        e.preventDefault();
        sb.invoke('drag:start', { files: [entry.path] }).catch(() => {});
      });

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'basket-play';
      playBtn.textContent = '▶';
      playBtn.title = '立即试听';
      playBtn.addEventListener('click', async () => {
        if (typeof playItem !== 'function') return;
        let cur = state.byPath.get(entry.path);
        if (!cur && typeof hydratePaths === 'function') {
          try { await hydratePaths([entry.path]); } catch { /* ignore */ }
          cur = state.byPath.get(entry.path);
        }
        if (!cur) {
          const healed = await selfHealBasketEntries([entry]);
          if (healed > 0) cur = state.byPath.get(entry.path);
        }
        if (cur) playItem(cur);
      });

      const info = document.createElement('div');
      info.className = 'basket-info';
      const nm = document.createElement('div');
      nm.className = 'basket-name';
      nm.textContent = it ? it.name : entry.name;
      nm.title = entry.path;
      const note = document.createElement('input');
      note.type = 'text';
      note.className = 'basket-note';
      note.placeholder = '添加场记 / DAW 轨道备注…';
      note.value = entry.notes || '';
      note.addEventListener('change', () => { entry.notes = note.value.trim(); saveBasket(); });
      info.append(nm, note);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'basket-del';
      del.textContent = '✕';
      del.title = '移出收集篮';
      del.addEventListener('click', () => {
        basket = basket.filter((x) => x.path !== entry.path);
        saveBasket();
        renderBasket();
      });

      row.append(playBtn, info, del);
      elList.appendChild(row);
    }
    renderUcsPreview();
  }

  function stripDriveRel(p) {
    const s = String(p || '');
    const mWin = /^[A-Za-z]:[\\/](.+)$/.exec(s);
    if (mWin) return mWin[1];
    const mVol = /^\/Volumes\/[^/]+\/(.+)$/.exec(s);
    return mVol ? mVol[1] : '';
  }

  async function selfHealBasketEntries(targetList = basket) {
    const missingEntries = (targetList || []).filter((b) => b && b.path && !state.byPath.has(b.path));
    if (!missingEntries.length) return 0;
    const res = await sb.invoke('library:resolve-paths', missingEntries.map((b) => ({
      path: b.path,
      name: b.name || '',
      size: Number(b.size) || 0,
      audioSig: b.audioSig || '',
      relPath: b.relPath || stripDriveRel(b.path)
    }))).catch(() => null);
    if (!res || !res.ok || !Array.isArray(res.resolved) || !res.resolved.length) return 0;
    const byOld = new Map(res.resolved.map((r) => [r.oldPath, r]));
    let healed = 0;
    const toHydrate = [];
    for (const b of missingEntries) {
      const hit = byOld.get(b.path);
      if (!hit || !hit.newPath) continue;
      if (hit.newPath !== b.path) {
        b.path = hit.newPath;
        b.name = hit.newPath.split(/[\\/]/).pop() || b.name;
        b.relPath = stripDriveRel(hit.newPath);
        healed++;
      }
      toHydrate.push(hit.newPath);
    }
    if (toHydrate.length && typeof hydratePaths === 'function') {
      await hydratePaths(toHydrate).catch(() => {});
    }
    if (healed > 0) {
      saveBasket();
      renderBasket();
    }
    return healed;
  }

  function addItemsToBasket(items) {
    const arr = Array.isArray(items) ? items : [];
    if (!arr.length) { if (toast) toast('请先在列表中选中音效'); return 0; }
    const existing = new Set(basket.map((b) => b.path));
    let added = 0, dup = 0;
    for (const it of arr) {
      if (!it || !it.path) continue;
      if (existing.has(it.path)) { dup++; continue; }
      existing.add(it.path);
      basket.push({
        path: it.path,
        name: it.name || it.path.split(/[\\/]/).pop(),
        size: Number(it.size || it.meta?.size) || 0,
        audioSig: it.audioSig || '',
        relPath: stripDriveRel(it.path),
        notes: '',
        addedAt: Date.now()
      });
      added++;
    }
    saveBasket();
    renderBasket();
    if (toast) {
      if (added && dup) toast(`已加入收集篮 ${added} 条（跳过重复 ${dup} 条）`);
      else if (added) toast(`已加入收集篮 ${added} 条（共 ${basket.length} 条）`);
      else toast(`选中的 ${dup} 条音频已在收集篮中`);
    }
    return added;
  }

  function toggleBasket(forceOpen) {
    const want = typeof forceOpen === 'boolean' ? forceOpen : panel.classList.contains('hidden');
    if (want && typeof onOpen === 'function') onOpen();
    if (want && basket.length) {
      const needPaths = basket.map((b) => b.path).filter((p) => p && !state.byPath.has(p));
      if (needPaths.length && typeof hydratePaths === 'function') {
        hydratePaths(needPaths).then(() => selfHealBasketEntries(basket)).then(() => renderBasket()).catch(() => {});
      } else {
        void selfHealBasketEntries(basket);
      }
    }
    panel.classList.toggle('hidden', !want);
    if (btnBasket) btnBasket.classList.toggle('active', want);
    if (want) renderBasket();
    return want;
  }

  if (btnBasket) btnBasket.addEventListener('click', () => toggleBasket());
  panel.querySelector('#basketClose').addEventListener('click', () => toggleBasket(false));
  panel.querySelector('#basketAddSel').addEventListener('click', () => addItemsToBasket(getSelectedItems()));
  panel.querySelector('#basketClear').addEventListener('click', () => {
    basket = []; saveBasket(); renderBasket();
    if (toast) toast('收集篮已清空');
  });
  panel.querySelector('#basketCopyPaths').addEventListener('click', async () => {
    if (!basket.length) { if (toast) toast('收集篮为空'); return; }
    try { await navigator.clipboard.writeText(basket.map((b) => b.path).join('\n')); if (toast) toast(`已复制 ${basket.length} 条素材路径`); } catch { /* ignore */ }
  });
  const btnBasketLan = panel.querySelector('#basketLanSend');
  if (btnBasketLan) {
    btnBasketLan.addEventListener('click', () => {
      if (!basket.length) { if (toast) toast('收集篮为空，请先按 B 键加入音频'); return; }
      if (typeof onLanSendBasket === 'function') {
        const items = basket.map((b) => state.byPath.get(b.path) || { path: b.path, name: b.name, notes: b.notes || '' });
        onLanSendBasket(items);
      }
    });
  }
  panel.querySelector('#basketDragDaw').addEventListener('dragstart', (e) => {
    if (!basket.length) { e.preventDefault(); return; }
    if (typeof startDragOutPaths === 'function') {
      startDragOutPaths(basket.map((b) => b.path), e);
      return;
    }
    e.preventDefault();
    sb.invoke('drag:start', { files: basket.map((b) => b.path) }).catch(() => {});
  });
  panel.querySelector('#basketUcsToggle').addEventListener('click', () => {
    elUcsBox.classList.toggle('hidden');
    if (!elUcsBox.classList.contains('hidden')) populateUcsCatSelect(elUcsSearch.value);
    renderUcsPreview();
  });
  const elAdvBox = panel.querySelector('#ucsAdvBox');
  const elAdvBtn = panel.querySelector('#ucsAdvToggle');
  if (elAdvBtn && elAdvBox) {
    elAdvBtn.addEventListener('click', () => {
      const open = elAdvBox.classList.toggle('hidden') === false;
      elAdvBtn.textContent = open ? '收起规则 ▴' : '高级规则 ▾';
    });
  }
  elUcsPreset.addEventListener('change', () => {
    const found = UCS_TEMPLATES.find((t) => t.id === elUcsPreset.value);
    if (found) elUcsTpl.value = found.tpl;
    else if (elUcsPreset.value === 'custom' && elAdvBox) {
      elAdvBox.classList.remove('hidden');
      if (elAdvBtn) elAdvBtn.textContent = '收起规则 ▴';
    }
    saveUcsPref(); renderUcsPreview();
  });
  elUcsSearch.addEventListener('input', () => {
    populateUcsCatSelect(elUcsSearch.value);
    renderUcsPreview();
  });
  elUcsTpl.addEventListener('input', () => {
    const match = UCS_TEMPLATES.find((t) => t.tpl === elUcsTpl.value.trim());
    elUcsPreset.value = match ? match.id : 'custom';
    saveUcsPref(); renderUcsPreview();
  });
  for (const el of [elUcsCat, elUcsCreator, elUcsSource, elUcsSubdir]) {
    el.addEventListener('input', () => { saveUcsPref(); renderUcsPreview(); });
    el.addEventListener('change', () => { saveUcsPref(); renderUcsPreview(); });
  }
  const btnAiUcs = panel.querySelector('#ucsAiMatchBtn');
  if (btnAiUcs) {
    btnAiUcs.addEventListener('click', async () => {
      if (!basket.length) { if (toast) toast('收集篮为空'); return; }
      if (typeof aiAssignUcs !== 'function') {
        for (const b of basket) {
          const sug = suggestUcsForItem(state.byPath.get(b.path) || { name: b.name });
          if (sug) b.ucsCatId = sug.id;
        }
        saveBasket(); renderBasket();
        if (toast) toast('已按 UCS v8.2.1 官方表自动匹配 CatID');
        return;
      }
      btnAiUcs.disabled = true;
      btnAiUcs.textContent = 'AI 匹配中…';
      try {
        const items = basket.map((b) => state.byPath.get(b.path) || { path: b.path, name: b.name });
        const map = await aiAssignUcs(items);
        let hit = 0;
        for (const b of basket) {
          const cid = map && map.get(b.path);
          if (cid && getUcsEntry(cid)) { b.ucsCatId = getUcsEntry(cid).id; hit++; }
        }
        saveBasket(); renderBasket();
        if (toast) toast(`已完成 UCS v8.2.1 官方 CatID 精准匹配：${hit}/${basket.length} 条`);
      } finally {
        btnAiUcs.disabled = false;
        btnAiUcs.textContent = '✦ AI 自动归类';
      }
    });
  }
  panel.querySelector('#ucsRunExport').addEventListener('click', async () => {
    const entries = buildExportEntries();
    if (!entries.length) { if (toast) toast('收集篮为空'); return; }
    const res = await sb.invoke('basket:export', { entries, byCategory: elUcsSubdir.checked });
    if (res && res.ok) {
      if (toast) toast(`导出完成：成功 ${res.copied} 条` + (res.failed ? `，失败 ${res.failed} 条` : '') + '（已生成 CSV 交接清单）', { ms: 6000 });
    } else if (res && !res.canceled && toast) {
      toast('导出失败：' + (res.error || '未知错误'));
    }
  });

  // ---------------- 2. Smart Collections（跨库虚拟智能集合） ----------------
  const sideSec = document.getElementById('smartColSection');
  const smartListEl = document.getElementById('smartColList');
  const btnSaveSmart = document.getElementById('btnNewSmartCol');
  let activeSmartId = null;

  function matchSmart(it, rule) {
    if (!rule) return true;
    const q = (rule.query || '').trim().toLowerCase();
    if (q) {
      const hay = (it.haystack || `${it.name} ${it.dir}`).toLowerCase();
      for (const tok of q.split(/\s+/).filter(Boolean)) {
        if (!hay.includes(tok)) return false;
      }
    }
    if (rule.format && rule.format !== 'all' && (it.ext || '').toLowerCase() !== rule.format.toLowerCase()) return false;
    if (rule.advFilter && !matchAdvFilter(it, rule.advFilter, (n) => String(n || '').split('.').pop().toUpperCase())) return false;
    return true;
  }

  function renderSmarts() {
    if (!smartListEl) return;
    smartListEl.textContent = '';
    if (!smartCols.length) {
      const hint = document.createElement('div');
      hint.className = 'smart-empty';
      hint.textContent = '点右上角 ＋ 把当前搜索与筛选保存为智能集合';
      smartListEl.appendChild(hint);
      return;
    }
    for (const sc of smartCols) {
      // 2.9.0 多 TB 分页模式下不做全量内存 reduce，避免百万库冻结侧栏
      const cnt = state.megaMode ? 'SQL' : String(state.items.reduce((acc, it) => acc + (matchSmart(it, sc.rule) ? 1 : 0), 0));
      const row = document.createElement('div');
      row.className = 'side-item smart-item' + (activeSmartId === sc.id ? ' active' : '');
      const advBits = describeAdvFilter(sc.rule?.advFilter);
      row.title = `条件：${sc.rule?.query || '全部'}${sc.rule?.format && sc.rule.format !== 'all' ? ' · ' + sc.rule.format : ''}${advBits.length ? ' · ' + advBits.join(' ') : ''}`;
      const dot = document.createElement('span'); dot.className = 'dot smart';
      const lbl = document.createElement('span'); lbl.className = 'side-label'; lbl.textContent = sc.name;
      const num = document.createElement('span'); num.className = 'side-count'; num.textContent = cnt;
      const del = document.createElement('button'); del.type = 'button'; del.className = 'smart-del'; del.textContent = '×'; del.title = '删除智能集合';
      del.addEventListener('click', (e) => {
        e.stopPropagation();
        smartCols = smartCols.filter((x) => x.id !== sc.id);
        if (activeSmartId === sc.id) activeSmartId = null;
        saveSmarts();
        renderSmarts();
      });
      row.addEventListener('click', () => {
        activeSmartId = sc.id;
        if (typeof applySmartRule === 'function') applySmartRule(sc.rule, sc.name);
        renderSmarts();
      });
      row.append(dot, lbl, num, del);
      smartListEl.appendChild(row);
    }
  }

  function saveCurrentAsSmart(customName) {
    const rule = typeof getCurrentRule === 'function' ? getCurrentRule() : { query: '' };
    const autoName = customName || (rule.query ? `检索：${rule.query.slice(0, 14)}` : `智能集合 ${smartCols.length + 1}`);
    const sc = { id: 'sc-' + Date.now().toString(36), name: autoName, rule, createdAt: Date.now() };
    smartCols.unshift(sc);
    saveSmarts();
    renderSmarts();
    if (toast) toast(`已创建智能集合「${autoName}」（虚拟引用，不复制音频）`);
    return sc;
  }

  if (btnSaveSmart && sideSec) {
    btnSaveSmart.addEventListener('click', () => saveCurrentAsSmart());
  }

  renderBasket();
  renderSmarts();

  return {
    toggleBasket,
    isOpen: () => !panel.classList.contains('hidden'),
    addSelected: () => addItemsToBasket(getSelectedItems()),
    addItems: addItemsToBasket,
    getBasket: () => basket.slice(),
    buildExportEntries,
    saveCurrentAsSmart,
    getSmartCols: () => smartCols.slice(),
    refreshSmarts: renderSmarts,
    refreshUcs: () => { populateUcsCatSelect(elUcsSearch.value); renderUcsPreview(); },
    clearSmartActive: () => { activeSmartId = null; renderSmarts(); },
    relinkPaths: (pairs) => {
      if (!Array.isArray(pairs) || !pairs.length) return 0;
      const map = new Map(pairs.map((p) => [String(p.oldPath || '').toLowerCase(), p.newPath]));
      let moved = 0;
      for (const b of basket) {
        const hit = map.get(String(b.path || '').toLowerCase());
        if (hit && hit !== b.path) {
          b.path = hit;
          b.name = hit.split(/[\\/]/).pop() || b.name;
          b.relPath = stripDriveRel(hit);
          moved++;
        }
      }
      if (moved) { saveBasket(); renderBasket(); }
      return moved;
    },
    relinkPrefix: (fromPrefix, toPrefix) => {
      const fp = String(fromPrefix || '');
      const tp = String(toPrefix || '');
      if (!fp || !tp) return 0;
      const sepOld = fp.includes('\\') ? '\\' : '/';
      const sepNew = tp.includes('\\') ? '\\' : '/';
      const fpNorm = fp.endsWith(sepOld) ? fp : fp + sepOld;
      const tpNorm = tp.endsWith(sepNew) ? tp : tp + sepNew;
      const fpLo = fpNorm.toLowerCase();
      let moved = 0;
      for (const b of basket) {
        const pNorm = String(b.path || '').replace(/[\\/]+/g, sepOld);
        if (pNorm.toLowerCase().startsWith(fpLo)) {
          b.path = tpNorm + pNorm.slice(fpNorm.length).replace(/[\\/]+/g, sepNew);
          b.name = b.path.split(/[\\/]/).pop() || b.name;
          b.relPath = stripDriveRel(b.path);
          moved++;
        }
      }
      if (moved) { saveBasket(); renderBasket(); }
      return moved;
    }
  };
}
