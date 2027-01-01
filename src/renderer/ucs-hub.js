'use strict';

/* ==========================================================================
   ucs-hub.js — 2.1.9 独立「UCS 智能整理与批量导出」工作台
   与 AI 试听检索完全解耦：
   - 模式 A：输入一句需求（如「所有的开门声」）→ AI 选库+全库筛出 → 逐条匹配官方 UCS v8.2.1 CatID → 一键安全复制重命名导出到指定目录
   - 模式 B：直接导入当前列表选中 / 当前视图 / 收集篮素材 → AI 自动匹配 UCS → 安全批量导出 + CSV 交接清单
   ========================================================================== */

import {
  UCS_TEMPLATES,
  searchUcs,
  getUcsEntry,
  formatUcsLabel,
  formatUcsExportName,
  suggestUcsForItem,
  getUcsMeta,
  ucsLocalPair
} from './ucs-engine.js';

import { getLang, tPair } from './i18n.js';

const UCS_HUB_PREF_KEY = 'sbUcsHubPrefV1';

export function initUcsHub({ sb, state, getSelectedItems, getBasketItems, playItem, gatherByPrompt, aiAssignUcs, onOpen, toast }) {
  let rows = []; // [{ item, checked, catId }]
  let activeTab = 'ai';
  let lastExportDir = '';

  let scrim = document.getElementById('ucsHubScrim');
  let panel = document.getElementById('ucsHubPanel');
  if (!scrim) {
    scrim = document.createElement('div');
    scrim.id = 'ucsHubScrim';
    scrim.className = 'settings-scrim hidden';
    document.body.appendChild(scrim);
  }
  if (!panel) {
    panel = document.createElement('aside');
    panel.id = 'ucsHubPanel';
    panel.className = 'settings ucs-hub-panel hidden';
    panel.innerHTML = [
      '<div class="settings-head">',
      '  <div><h3>UCS 智能整理导出</h3><span class="ucs-hub-sub" id="ucsHubMeta">UCS v8.2.1 官方中英表 · 安全复制绝不改动原文件</span></div>',
      '  <button type="button" class="icon-btn" id="ucsHubClose" title="关闭">✕</button>',
      '</div>',
      '<div class="settings-tabs" id="ucsHubTabs">',
      '  <button type="button" class="settings-tab active" data-uh-tab="ai">✦ AI 按需求批量整理</button>',
      '  <button type="button" class="settings-tab" data-uh-tab="manual">整理选中 / 收集篮</button>',
      '</div>',
      '<div class="settings-body ucs-hub-body">',
      '  <div class="ucs-hub-box" id="uhModeAi">',
      '    <textarea id="uhPrompt" class="ai-query" rows="2" spellcheck="false" placeholder="说一句要整理哪类音效，例如：把库里所有的开门声整理出来 / 夜晚街道环境铺底…"></textarea>',
      '    <div class="ai-mod-chips" id="uhQuickPills">',
      '      <button type="button" class="ai-mod-chip" data-q="所有的开门声和关门声">所有开门声</button>',
      '      <button type="button" class="ai-mod-chip" data-q="夜晚无人街道环境铺底">夜晚街道环境</button>',
      '      <button type="button" class="ai-mod-chip" data-q="所有城市爆炸与冲击音效">所有爆炸冲击</button>',
      '      <button type="button" class="ai-mod-chip" data-q="所有汽车引擎与开关车门声">所有车辆音效</button>',
      '    </div>',
      '    <div class="ucs-hub-runbar">',
      '      <button type="button" class="btn small primary" id="uhBtnGather">1. 智能筛出并匹配 UCS</button>',
      '      <span class="ucs-hub-status" id="uhStatus">输入需求后一键全库筛出并按 UCS v8.2.1 自动归类</span>',
      '    </div>',
      '  </div>',
      '  <div class="ucs-hub-box hidden" id="uhModeManual">',
      '    <div class="setting-row wrap">',
      '      <button type="button" class="btn small" id="uhLoadSel">导入列表选中</button>',
      '      <button type="button" class="btn small" id="uhLoadView">导入当前视图</button>',
      '      <button type="button" class="btn small" id="uhLoadBasket">导入收集篮</button>',
      '      <button type="button" class="btn small accent-soft" id="uhAiClassify">✦ AI 匹配官方 UCS</button>',
      '    </div>',
      '  </div>',
      '  <div class="ucs-hub-rule">',
      '    <div class="ucs-simple-bar">',
      '      <select id="uhPreset">' + UCS_TEMPLATES.map((t) => `<option value="${t.id}">${t.label}</option>`).join('') + '<option value="custom">自定义模板…</option></select>',
      '      <select id="uhExportFmt" title="导出格式：不选则原样复制原文件；选定后将自动转换格式再导出">',
      '        <option value="orig">保持原格式</option>',
      '        <option value="wav24">转为 WAV 24-bit</option>',
      '        <option value="wav16">转为 WAV 16-bit</option>',
      '        <option value="wav32f">转为 WAV 32-bit Float</option>',
      '        <option value="aiff24">转为 AIFF 24-bit</option>',
      '      </select>',
      '      <select id="uhExportSr" class="hidden" title="目标采样率">',
      '        <option value="0">原采样率</option>',
      '        <option value="48000">48 kHz</option>',
      '        <option value="96000">96 kHz</option>',
      '        <option value="44100">44.1 kHz</option>',
      '      </select>',
      '      <label class="ucs-chk"><input type="checkbox" id="uhSubdir" checked/> 按大类建目录</label>',
      '      <button type="button" class="btn small ghost" id="uhAdvToggle">高级规则 ▾</button>',
      '    </div>',
      '    <div class="ucs-adv-box hidden" id="uhAdvBox">',
      '      <div class="ucs-grid">',
      '        <label>统一覆盖分类搜索<input id="uhCatSearch" type="text" placeholder="如：门 / 爆炸 / DOOR…"/></label>',
      '        <label>统一覆盖 CatID<select id="uhCatOverride"><option value="__AUTO__">保持每条各自官方 CatID（推荐）</option></select></label>',
      '        <label class="ucs-span2">自定义模板 <em class="ucs-vars">{CatID} {SubCategory} {FXName} {CreatorID} {SourceID} {Index}</em><input id="uhTpl" type="text" value="{CatID}_{FXName}_{CreatorID}_{SourceID}"/></label>',
      '        <label>CreatorID<input id="uhCreator" type="text" value="SB" maxlength="16"/></label>',
      '        <label>SourceID<input id="uhSource" type="text" value="PROJ01" maxlength="20"/></label>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="ucs-hub-listhead">',
      '    <span id="uhCountText">待导出清单（0 条）</span>',
      '    <input type="text" id="uhFilter" class="uh-filter-input" placeholder="过滤清单（文件名 / CatID）…" spellcheck="false" />',
      '    <div class="ucs-hub-listops">',
      '      <button type="button" class="btn small ghost" id="uhSelAll">全选</button>',
      '      <button type="button" class="btn small ghost" id="uhSelInv">反选</button>',
      '      <button type="button" class="btn small ghost" id="uhClear">清空</button>',
      '    </div>',
      '  </div>',
      '  <div class="uh-table-head"><span></span><span>试听</span><span>原文件名</span><span>导出新文件名（实时预览）</span><span>UCS CatID</span></div>',
      '  <div class="ucs-hub-list" id="uhList"></div>',
      '</div>',
      '<div class="ucs-hub-foot">',
      '  <button type="button" class="btn small ghost hidden" id="uhOpenDir">打开上次导出文件夹</button>',
      '  <button type="button" class="btn primary" id="uhBtnExport">复制重命名并导出到指定文件夹…</button>',
      '</div>'
    ].join('\n');
    document.body.appendChild(panel);
  }

  const $p = (s) => panel.querySelector(s);
  const elMeta = $p('#ucsHubMeta');
  const elPrompt = $p('#uhPrompt');
  const elStatus = $p('#uhStatus');
  const elPreset = $p('#uhPreset');
  const elExportFmt = $p('#uhExportFmt');
  const elExportSr = $p('#uhExportSr');
  const elSubdir = $p('#uhSubdir');
  const elAdvBtn = $p('#uhAdvToggle');
  const elAdvBox = $p('#uhAdvBox');
  const elCatSearch = $p('#uhCatSearch');
  const elCatOver = $p('#uhCatOverride');
  const elTpl = $p('#uhTpl');
  const elCreator = $p('#uhCreator');
  const elSource = $p('#uhSource');
  const elCount = $p('#uhCountText');
  const elList = $p('#uhList');
  const elOpenDir = $p('#uhOpenDir');
  const elBtnGather = $p('#uhBtnGather');
  const elBtnExport = $p('#uhBtnExport');

  const syncExportSrVis = () => {
    if (elExportSr) elExportSr.classList.toggle('hidden', !elExportFmt || elExportFmt.value === 'orig');
  };
  try {
    const saved = JSON.parse(localStorage.getItem(UCS_HUB_PREF_KEY) || 'null');
    if (saved) {
      if (saved.preset) elPreset.value = saved.preset;
      if (saved.tpl) elTpl.value = saved.tpl;
      if (saved.creator) elCreator.value = saved.creator;
      if (saved.source) elSource.value = saved.source;
      if (typeof saved.subdir === 'boolean') elSubdir.checked = saved.subdir;
      if (saved.exportFmt && elExportFmt) elExportFmt.value = saved.exportFmt;
      if (saved.exportSr != null && elExportSr) elExportSr.value = String(saved.exportSr);
    }
  } catch { /* ignore */ }
  syncExportSrVis();
  const savePref = () => {
    try {
      localStorage.setItem(UCS_HUB_PREF_KEY, JSON.stringify({
        preset: elPreset.value, tpl: elTpl.value,
        creator: elCreator.value, source: elSource.value, subdir: elSubdir.checked,
        exportFmt: elExportFmt ? elExportFmt.value : 'orig',
        exportSr: elExportSr ? Number(elExportSr.value) || 0 : 0
      }));
    } catch { /* ignore */ }
  };

  function escHtml(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function populateCatOverride(q = '') {
    const cur = elCatOver.value || '__AUTO__';
    const hits = searchUcs(q, 50);
    elCatOver.innerHTML = '<option value="__AUTO__">保持每条各自官方 CatID（推荐）</option>' +
      hits.map((e) => `<option value="${escHtml(e.id)}">${escHtml(formatUcsLabel(e))}</option>`).join('');
    if ([...elCatOver.options].some((o) => o.value === cur)) elCatOver.value = cur;
    else if (q && hits.length) elCatOver.value = hits[0].id;
  }

  function computeEntry(row, idx) {
    const override = elCatOver.value && elCatOver.value !== '__AUTO__' ? elCatOver.value : (row.catId || '__AUTO__');
    return formatUcsExportName(row.item, {
      catId: override,
      template: (elTpl.value || '{CatID}_{FXName}_{CreatorID}_{SourceID}').trim(),
      creator: elCreator.value || 'SB',
      source: elSource.value || 'PROJ01',
      index: idx + 1
    });
  }

  function targetNameWithFmt(rawName) {
    const fmt = elExportFmt ? elExportFmt.value : 'orig';
    if (!fmt || fmt === 'orig') return rawName;
    const ext = fmt === 'aiff24' ? '.aiff' : '.wav';
    return String(rawName || '').replace(/\.[^.]+$/, '') + ext;
  }

  function buildExportPlan() {
    const checked = rows.filter((r) => r.checked && r.item && !r.item.missing);
    return checked.map((r, idx) => {
      const res = computeEntry(r, idx);
      return {
        src: r.item.path,
        origName: r.item.name,
        targetName: targetNameWithFmt(res.targetName),
        catId: res.catId,
        validCatId: res.validCatId,
        catFolder: res.catFolder,
        warnings: res.warnings,
        notes: ''
      };
    });
  }

  function renderList() {
    const meta = getUcsMeta();
    if (elMeta) elMeta.textContent = `UCS v${meta.version}（${meta.count || 753} 官方分类）· 仅安全复制重命名，原文件不动`;
    const checkedCnt = rows.filter((r) => r.checked).length;
    const plan = buildExportPlan();
    const validCnt = plan.filter((e) => e.validCatId).length;
    elCount.textContent = rows.length
      ? `已勾选 ${checkedCnt} / ${rows.length} 条 · ${validCnt}/${plan.length} 条符合官方 UCS`
      : '待导出清单（0 条）';
    elBtnExport.textContent = checkedCnt
      ? `复制重命名并导出（${checkedCnt} 条）到指定文件夹…`
      : '复制重命名并导出到指定文件夹…';
    elBtnExport.disabled = checkedCnt === 0;

    elList.textContent = '';
    if (!rows.length) {
      const empty = document.createElement('div');
      empty.className = 'basket-empty';
      empty.textContent = activeTab === 'ai'
        ? '在上方输入一句需求（例如「所有的开门声」），点「1. 智能筛出并匹配 UCS」即可自动汇总预览并一键导出。'
        : '点击上方按钮导入「列表选中」「当前视图」或「收集篮」素材，即可统一按 UCS 规范安全导出。';
      elList.appendChild(empty);
      return;
    }

    const qFlt = String(panel.querySelector('#uhFilter')?.value || '').trim().toLowerCase();
    const visibleRows = qFlt
      ? rows.filter((r) => String(r.item?.name || '').toLowerCase().includes(qFlt) || String(r.catId || '').toLowerCase().includes(qFlt))
      : rows;
    const frag = document.createDocumentFragment();
    visibleRows.slice(0, 200).forEach((r, idx) => {
      const res = computeEntry(r, idx);
      const itemEl = document.createElement('div');
      itemEl.className = 'uh-row' + (r.checked ? '' : ' muted-row');
      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = r.checked;
      chk.addEventListener('change', () => { r.checked = chk.checked; renderList(); });

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'basket-play';
      playBtn.textContent = '▶';
      playBtn.title = '点击试听';
      playBtn.addEventListener('click', () => { if (typeof playItem === 'function') playItem(r.item); });

      const info = document.createElement('div');
      info.className = 'uh-row-info';
      const orig = document.createElement('div');
      orig.className = 'uh-orig';
      orig.textContent = r.item.name;
      orig.title = r.item.path;
      const dest = document.createElement('div');
      dest.className = 'uh-dest mono';
      dest.textContent = `→ ${elSubdir.checked ? res.catFolder + '/' : ''}${targetNameWithFmt(res.targetName)}`;
      dest.title = res.warnings.length ? res.warnings.join('；') : '符合官方 UCS v8.2.1 规范';
      info.append(orig, dest);

      const badge = document.createElement('span');
      badge.className = 'uh-cat-badge' + (res.validCatId ? ' ok' : ' warn');
      badge.textContent = res.catId || 'MISC';
      const lp = res.entry ? ucsLocalPair(res.entry) : null;
      badge.title = res.entry ? `${lp.cat} / ${lp.sub}` : tPair('非标准分类', 'Non-standard category');

      itemEl.append(chk, playBtn, info, badge);
      frag.appendChild(itemEl);
    });
    if (rows.length > 200) {
      const more = document.createElement('div');
      more.className = 'setting-desc';
      more.style.padding = '8px 6px';
      more.textContent = `… 预览前 200 条，导出时将完整处理全部已勾选的 ${checkedCnt} 条素材`;
      frag.appendChild(more);
    }
    elList.appendChild(frag);
  }

  function loadItems(items, ucsMap = null, label = '') {
    const arr = Array.isArray(items) ? items.filter((it) => it && !it.missing) : [];
    rows = arr.map((it) => {
      const fromMap = ucsMap && ucsMap.get(it.path);
      const sug = fromMap ? getUcsEntry(fromMap) : (getUcsEntry(it.ucsCatId || it.ucs?.catId) || suggestUcsForItem(it));
      return { item: it, checked: true, catId: sug ? sug.id : '' };
    });
    if (label && elStatus) elStatus.textContent = label;
    renderList();
  }

  function setTab(tab) {
    activeTab = tab === 'manual' ? 'manual' : 'ai';
    for (const b of panel.querySelectorAll('[data-uh-tab]')) b.classList.toggle('active', b.dataset.uhTab === activeTab);
    $p('#uhModeAi').classList.toggle('hidden', activeTab !== 'ai');
    $p('#uhModeManual').classList.toggle('hidden', activeTab !== 'manual');
    renderList();
  }

  function open(opts = {}) {
    if (typeof onOpen === 'function') onOpen();
    scrim.classList.remove('hidden');
    panel.classList.remove('hidden');
    populateCatOverride(elCatSearch.value);
    if (opts.items && opts.items.length) {
      setTab('manual');
      loadItems(opts.items, opts.ucsMap || null, opts.label || `已载入 ${opts.items.length} 条待整理素材`);
    } else if (opts.tab) {
      setTab(opts.tab);
    } else {
      renderList();
    }
    if (opts.prompt && elPrompt) {
      elPrompt.value = opts.prompt;
      setTab('ai');
      if (opts.autoRun) void runGather();
    }
  }
  function close() {
    scrim.classList.add('hidden');
    panel.classList.add('hidden');
  }

  async function runGather() {
    const q = elPrompt.value.trim();
    if (!q) { if (toast) toast('先输入要整理的音效需求，例如「所有的开门声」'); return; }
    elBtnGather.disabled = true;
    elBtnGather.textContent = '整理中…';
    elStatus.textContent = '✦ 正在全库筛出并匹配官方 UCS v8.2.1…';
    try {
      const res = await gatherByPrompt(q, {
        maxResults: 300,
        onStatus: (msg) => { elStatus.textContent = msg; }
      });
      loadItems(res.items || [], res.ucsMap || null, res.note || `共筛出 ${(res.items || []).length} 条`);
      if (!res.items || !res.items.length) {
        if (toast) toast('未在当前库里找到匹配素材，换个关键词试试');
      }
    } finally {
      elBtnGather.disabled = false;
      elBtnGather.textContent = '1. 智能筛出并匹配 UCS';
    }
  }

  $p('#ucsHubClose').addEventListener('click', close);
  const elUhFilter = $p('#uhFilter');
  if (elUhFilter) elUhFilter.addEventListener('input', () => renderList());
  scrim.addEventListener('click', close);
  for (const b of panel.querySelectorAll('[data-uh-tab]')) b.addEventListener('click', () => setTab(b.dataset.uhTab));
  const UH_QUICK_BY_LANG = {
    'en-US': { '所有的开门声和关门声': 'all door open and close sounds', '夜晚无人街道环境铺底': 'quiet night city street ambience bed', '所有城市爆炸与冲击音效': 'urban explosions and heavy impact sounds', '所有汽车引擎与开关车门声': 'car engine and vehicle door sounds' },
    'zh-TW': { '所有的开门声和关门声': '所有的開門聲和關門聲', '夜晚无人街道环境铺底': '夜晚無人街道環境鋪底', '所有城市爆炸与冲击音效': '所有城市爆炸與衝擊音效', '所有汽车引擎与开关车门声': '所有汽車引擎與開關車門聲' },
    'ja-JP': { '所有的开门声和关门声': 'すべてのドア開閉音', '夜晚无人街道环境铺底': '夜の静かな街の環境音', '所有城市爆炸与冲击音效': '爆発と衝撃の効果音すべて', '所有汽车引擎与开关车门声': '車のエンジンとドア開閉音すべて' },
    'ko-KR': { '所有的开门声和关门声': '모든 문 여닫는 소리', '夜晚无人街道环境铺底': '조용한 밤거리 앰비언스', '所有城市爆炸与冲击音效': '모든 폭발 및 충격 효과음', '所有汽车引擎与开关车门声': '자동차 엔진 및 문 여닫는 소리' }
  };
  $p('#uhQuickPills').addEventListener('click', (e) => {
    const b = e.target.closest('[data-q]');
    if (!b) return;
    const raw = b.dataset.q;
    const locMap = UH_QUICK_BY_LANG[getLang()];
    elPrompt.value = (locMap && locMap[raw]) || raw;
    void runGather();
  });
  elPrompt.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void runGather(); }
  });
  elBtnGather.addEventListener('click', () => void runGather());

  $p('#uhLoadSel').addEventListener('click', () => loadItems(getSelectedItems ? getSelectedItems() : [], null, '已载入当前选中素材'));
  $p('#uhLoadView').addEventListener('click', () => loadItems(state.view.length ? state.view : state.items, null, '已载入当前列表视图'));
  $p('#uhLoadBasket').addEventListener('click', () => loadItems(getBasketItems ? getBasketItems() : [], null, '已载入收集篮素材'));
  $p('#uhAiClassify').addEventListener('click', async () => {
    if (!rows.length) { if (toast) toast('先导入要整理的素材'); return; }
    const btn = $p('#uhAiClassify');
    btn.disabled = true; btn.textContent = 'AI 匹配中…';
    try {
      const map = aiAssignUcs ? await aiAssignUcs(rows.map((r) => r.item)) : null;
      let n = 0;
      for (const r of rows) {
        const cid = map && map.get(r.item.path);
        const e = cid ? getUcsEntry(cid) : suggestUcsForItem(r.item);
        if (e) { r.catId = e.id; n++; }
      }
      renderList();
      if (toast) toast(`已完成官方 UCS v8.2.1 分类匹配：${n}/${rows.length} 条`);
    } finally {
      btn.disabled = false; btn.textContent = '✦ AI 匹配官方 UCS';
    }
  });

  elAdvBtn.addEventListener('click', () => {
    const openAdv = elAdvBox.classList.toggle('hidden') === false;
    elAdvBtn.textContent = openAdv ? '收起规则 ▴' : '高级规则 ▾';
  });
  elPreset.addEventListener('change', () => {
    const f = UCS_TEMPLATES.find((t) => t.id === elPreset.value);
    if (f) elTpl.value = f.tpl;
    else { elAdvBox.classList.remove('hidden'); elAdvBtn.textContent = '收起规则 ▴'; }
    savePref(); renderList();
  });
  elCatSearch.addEventListener('input', () => { populateCatOverride(elCatSearch.value); renderList(); });
  for (const el of [elCatOver, elTpl, elCreator, elSource, elSubdir, elExportFmt, elExportSr].filter(Boolean)) {
    el.addEventListener('input', () => { syncExportSrVis(); savePref(); renderList(); });
    el.addEventListener('change', () => { syncExportSrVis(); savePref(); renderList(); });
  }
  $p('#uhSelAll').addEventListener('click', () => { rows.forEach((r) => { r.checked = true; }); renderList(); });
  $p('#uhSelInv').addEventListener('click', () => { rows.forEach((r) => { r.checked = !r.checked; }); renderList(); });
  $p('#uhClear').addEventListener('click', () => { rows = []; renderList(); });
  elOpenDir.addEventListener('click', () => { if (lastExportDir) sb.invoke('shell:open', lastExportDir).catch(() => {}); });

  elBtnExport.addEventListener('click', async () => {
    const entries = buildExportPlan();
    if (!entries.length) { if (toast) toast('请先勾选至少一条要导出的音效'); return; }
    elBtnExport.disabled = true;
    const prevTxt = elBtnExport.textContent;
    const fmt = elExportFmt ? elExportFmt.value : 'orig';
    const sr = elExportSr ? (Number(elExportSr.value) || 0) : 0;
    try {
      let convFailed = 0;
      if (fmt && fmt !== 'orig' && typeof window.__sbConvertAudioBufferToTemp === 'function') {
        for (let i = 0; i < entries.length; i++) {
          elBtnExport.textContent = `正在转换格式 (${i + 1}/${entries.length})…`;
          try {
            const conv = await window.__sbConvertAudioBufferToTemp(entries[i].src, fmt, sr, entries[i].targetName);
            if (conv && conv.path) {
              entries[i].convertedSrc = conv.path;
            } else {
              // 转换未成功：还原源扩展名，绝不把未转换音频伪装成 .wav/.aiff
              const origExt = (String(entries[i].origName || entries[i].src || '').match(/\.[^.]+$/) || [''])[0];
              if (origExt) entries[i].targetName = String(entries[i].targetName || '').replace(/\.[^.]+$/, '') + origExt;
              convFailed++;
            }
          } catch {
            const origExt = (String(entries[i].origName || entries[i].src || '').match(/\.[^.]+$/) || [''])[0];
            if (origExt) entries[i].targetName = String(entries[i].targetName || '').replace(/\.[^.]+$/, '') + origExt;
            convFailed++;
          }
        }
      }
      elBtnExport.textContent = '正在安全复制导出…';
      const res = await sb.invoke('basket:export', { entries, byCategory: elSubdir.checked });
      if (res && res.ok) {
        lastExportDir = res.destDir || '';
        elOpenDir.classList.toggle('hidden', !lastExportDir);
        const fmtNote = fmt && fmt !== 'orig'
          ? (convFailed
            ? `（已转换 ${Math.max(0, entries.length - convFailed)} 条，${convFailed} 条保留原格式）`
            : `（已统一转换为 ${fmt.toUpperCase()}${sr ? ' / ' + Math.round(sr / 1000) + 'kHz' : ''}）`)
          : '';
        if (toast) toast(`UCS 导出完成：成功导出 ${res.copied} 条${fmtNote}（原文件完好，已生成 CSV 交接清单）`, { ms: 6000 });
      } else if (res && !res.canceled && toast) {
        toast('导出失败：' + (res.error || '未知错误'));
      }
    } finally {
      elBtnExport.disabled = false;
      elBtnExport.textContent = prevTxt;
    }
  });

  return { open, close, isOpen: () => !panel.classList.contains('hidden'), runGather, loadItems, buildExportPlan, getRows: () => rows.slice() };
}
