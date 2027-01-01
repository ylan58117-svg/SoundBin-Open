'use strict';

/* ==========================================================================
   lan-drop-ui.js — SoundBin v3.7.0 局域网隔空传音 & 开放共享仓库工作台
   - 隔空发送：可折叠带条数父子联动分类树 / 收集篮合集 / 选中音频 / AI 结果，多设备勾选群发
   - 共享音库：顶部直显「我的共享音库」（默认命名一键建库、原地重命名、增删分类与音频、开关/删除），
     下方直显「局域网发现」（设备名 · 仓库名），支持下载前隔空流式试听与选择性下载
   - 接收确认弹窗：当场改落盘目录，接收后按批次自动归入左侧「接收文件」子分类
   ========================================================================== */

function fmtBytes(b) {
  const n = Number(b) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function fmtSpeed(bps) {
  const n = Number(bps) || 0;
  return n > 0 ? `${fmtBytes(n)}/s` : '—';
}

function fmtDurShort(sec) {
  const s = Number(sec) || 0;
  if (s <= 0) return '—';
  const m = Math.floor(s / 60);
  const r = s % 60;
  return m > 0 ? `${m}:${r.toFixed(1).padStart(4, '0')}` : `${r.toFixed(2)}s`;
}

function fmtTime(ts) {
  try {
    const d = new Date(ts || Date.now());
    const p = (x) => String(x).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  } catch { return ''; }
}

function osBadgeText(plat) {
  if (plat === 'darwin') return 'macOS';
  if (plat === 'win32') return 'Windows';
  return plat || 'LAN';
}

function baseNameOf(p) {
  const s = String(p || '');
  const i = Math.max(s.lastIndexOf('\\'), s.lastIndexOf('/'));
  return i >= 0 ? s.slice(i + 1) : s;
}

export function initLanDropStudio({
  sb,
  state,
  getSelectedItems,
  getBasketItems,
  getCategories,
  getCategoryCounts,
  getItemByPath,
  getItemEditInfo,
  playLocalAudio,
  getPlayingPath,
  bakeItemForShare,
  onReceiveComplete,
  openSettingsLanTab,
  onStateBadgeChange,
  tr,
  toast
}) {
  const t = (s) => (typeof tr === 'function' ? tr(s) : s);

  let status = null;
  let peers = [];
  let remoteRepos = [];
  const selectedPeerIds = new Set();
  const activeJobs = new Map();
  const pendingOffers = [];
  let activeOffer = null;

  // Send tab staged payload
  let staged = {
    mode: 'files',
    bundleName: '',
    preserveSubcats: true,
    categoryIds: [],
    paths: [],
    fallbackItems: [],
    summaryLabel: ''
  };
  let catPickerOpen = false;
  const sendPickerSelected = new Set();
  const sendPickerCollapsed = new Set();
  let sendPickerInitializedFold = false;

  // Open Repo tab views: 'list' | 'local-browser' | 'editor' | 'browser'
  let repoSubView = 'list';
  let renamingRepoId = '';

  // Local Open Repo Owner Content Browser state
  let activeLocalRepoId = '';
  let localBrowseData = null;
  let localQuery = '';
  let localCatFilter = '';
  let localOffset = 0;
  let localPlayingPath = '';
  const localSelectedPaths = new Set();
  let editorReturnToLocal = false;

  // Local Open Repo Editor state (lives inside Open Repos tab for zero-friction creation & editing)
  let editingRepo = null; // { id, name, enabled, pin, categoryIds: Set, itemPaths: [], excludedPaths: [] }
  let repoEdQuery = '';
  let repoEdFilesExpanded = false;
  const repoEdCollapsed = new Set();
  let repoEdInitializedFold = false;

  // Remote Open Repo Browser state
  let activeRemoteRepo = null;
  let remoteBrowseData = null;
  let remoteQuery = '';
  let remoteCatFilter = '';
  let remoteMinRating = 0;
  let remoteOffset = 0;
  const remoteSelectedTokens = new Map();
  const remoteSelectedCats = new Set();
  let remoteDownloadDest = '';
  let remoteAuditionAudio = null;
  let remotePlayingToken = '';
  let remoteAuditionGen = 0;
  let remoteAuditionItem = null;
  let remoteAuditionPeaks = null;
  let remoteAuditionRaf = 0;
  const remoteRowSubByToken = new Map();
  const remoteRowBtnByToken = new Map();

  // Modified-audio (FX/trim/pitch) raw vs baked per-item selector state
  const sendBakedChoice = new Map();
  let sendModListOpen = false;
  const repoEdBakedChoice = new Map();
  let repoEdModListOpen = false;
  let addRepoCtx = null;

  function detectModifiedItemsFromScope({ paths = [], categoryIds = [], fallbackItems = [] } = {}) {
    if (typeof getItemEditInfo !== 'function') return [];
    const seen = new Set();
    const out = [];
    const checkIt = (it) => {
      if (!it || !it.path) return;
      const key = it.path.toLowerCase();
      if (seen.has(key)) return;
      seen.add(key);
      const info = getItemEditInfo(it);
      if (info && info.modified) {
        out.push({ item: it, path: it.path, name: it.name || baseNameOf(it.path), parts: info.parts || [] });
      }
    };
    for (const p of (paths || [])) {
      const live = typeof getItemByPath === 'function' ? getItemByPath(p) : null;
      if (live) checkIt(live);
    }
    for (const f of (fallbackItems || [])) {
      const live = (f && f.path && typeof getItemByPath === 'function') ? (getItemByPath(f.path) || f) : f;
      if (live) checkIt(live);
    }
    if (categoryIds && categoryIds.length && state && Array.isArray(state.items) && state.items.length) {
      const graph = buildCatGraph();
      const catSet = new Set();
      for (const id of categoryIds) {
        catSet.add(id);
        for (const d of graph.descendantsOf(id)) catSet.add(d);
      }
      for (const it of state.items) {
        if (it && it.categoryId && catSet.has(it.categoryId)) checkIt(it);
      }
    }
    return out;
  }

  function renderModifiedAudioBox({ container, modifiedList, choiceMap, isOpen, setOpen }) {
    if (!container) return;
    if (!modifiedList || !modifiedList.length) {
      container.classList.add('hidden');
      container.textContent = '';
      return;
    }
    for (const m of modifiedList) {
      if (!choiceMap.has(m.path)) choiceMap.set(m.path, true);
    }
    container.classList.remove('hidden');
    container.textContent = '';

    const bakedCnt = modifiedList.filter((m) => choiceMap.get(m.path) !== false).length;
    const allBaked = bakedCnt === modifiedList.length;
    const allRaw = bakedCnt === 0;

    const bar = document.createElement('div');
    bar.className = 'lan-mod-bar';

    const title = document.createElement('span');
    title.className = 'lan-mod-title';
    title.textContent = `🎛 ${t('已修改音频')} (${modifiedList.length})`;

    const seg = document.createElement('div');
    seg.className = 'lan-mod-seg';
    const bAllBaked = document.createElement('button');
    bAllBaked.type = 'button';
    bAllBaked.className = 'lan-mod-pill' + (allBaked ? ' active' : '');
    bAllBaked.textContent = t('全部修改版');
    bAllBaked.addEventListener('click', () => {
      for (const m of modifiedList) choiceMap.set(m.path, true);
      renderModifiedAudioBox({ container, modifiedList, choiceMap, isOpen, setOpen });
    });
    const bAllRaw = document.createElement('button');
    bAllRaw.type = 'button';
    bAllRaw.className = 'lan-mod-pill' + (allRaw ? ' active' : '');
    bAllRaw.textContent = t('全部原文件');
    bAllRaw.addEventListener('click', () => {
      for (const m of modifiedList) choiceMap.set(m.path, false);
      renderModifiedAudioBox({ container, modifiedList, choiceMap, isOpen, setOpen });
    });
    seg.append(bAllBaked, bAllRaw);

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'btn small ghost';
    toggleBtn.textContent = isOpen ? t('收起 ▴') : `${t('逐条选择')} (${bakedCnt}/${modifiedList.length}) ▾`;
    toggleBtn.addEventListener('click', () => {
      setOpen(!isOpen);
      renderModifiedAudioBox({ container, modifiedList, choiceMap, isOpen: !isOpen, setOpen });
    });

    bar.append(title, seg, toggleBtn);
    container.appendChild(bar);

    if (isOpen) {
      const list = document.createElement('div');
      list.className = 'lan-mod-list';
      for (const m of modifiedList) {
        const useBaked = choiceMap.get(m.path) !== false;
        const row = document.createElement('div');
        row.className = 'lan-mod-row';

        const pill = document.createElement('button');
        pill.type = 'button';
        pill.className = 'lan-mod-toggle ' + (useBaked ? 'baked' : 'raw');
        pill.textContent = useBaked ? t('修改版') : t('原文件');
        pill.addEventListener('click', () => {
          choiceMap.set(m.path, !useBaked);
          renderModifiedAudioBox({ container, modifiedList, choiceMap, isOpen, setOpen });
        });

        const nm = document.createElement('span');
        nm.className = 'lan-tree-name';
        nm.textContent = m.name;
        nm.title = m.path;

        const tags = document.createElement('span');
        tags.className = 'lan-mod-tags mono';
        tags.textContent = (m.parts || []).slice(0, 2).join(' · ');

        row.append(pill, nm, tags);
        list.appendChild(row);
      }
      container.appendChild(list);
    }
  }

  async function resolveBakedPaths(modifiedList, choiceMap, onStep) {
    const out = {};
    if (typeof bakeItemForShare !== 'function' || !modifiedList.length) return out;
    const toBake = modifiedList.filter((m) => choiceMap.get(m.path) !== false);
    for (let i = 0; i < toBake.length; i++) {
      const m = toBake[i];
      if (typeof onStep === 'function') onStep(i + 1, toBake.length, m.name);
      try {
        const bp = await bakeItemForShare(m.item);
        if (bp && bp !== m.path) out[m.path] = bp;
      } catch { /* fallback to original */ }
    }
    return out;
  }

  // ---------------- Reusable Foldable Multi-Select Category Tree ----------------

  function buildCatGraph() {
    const raw = (typeof getCategories === 'function' ? getCategories() : []).filter((c) => c && c.id);
    const byId = new Map(raw.map((c) => [c.id, c]));
    const kidsOf = new Map();
    const roots = [];
    for (const c of raw) {
      const pid = (c.parentId && byId.has(c.parentId) && c.parentId !== c.id) ? c.parentId : null;
      if (pid) {
        if (!kidsOf.has(pid)) kidsOf.set(pid, []);
        kidsOf.get(pid).push(c);
      } else {
        roots.push(c);
      }
    }
    const counts = (typeof getCategoryCounts === 'function' ? getCategoryCounts() : null) || new Map();

    const descendantsOf = (id) => {
      const out = [];
      const stack = [...(kidsOf.get(id) || [])];
      const seen = new Set([id]);
      while (stack.length) {
        const cur = stack.shift();
        if (!cur || seen.has(cur.id)) continue;
        seen.add(cur.id);
        out.push(cur.id);
        for (const ch of (kidsOf.get(cur.id) || [])) stack.push(ch);
      }
      return out;
    };

    const ancestorsOf = (id) => {
      const out = [];
      let cur = byId.get(id);
      const seen = new Set([id]);
      while (cur && cur.parentId && byId.has(cur.parentId) && !seen.has(cur.parentId)) {
        seen.add(cur.parentId);
        out.push(cur.parentId);
        cur = byId.get(cur.parentId);
      }
      return out;
    };

    return { raw, byId, kidsOf, roots, counts, descendantsOf, ancestorsOf };
  }

  function renderFoldableCatTree({ container, selectedSet, collapsedSet, query, initFoldFlag, setInitFoldFlag, onChange }) {
    if (!container) return;
    const prevScroll = container.scrollTop;
    const graph = buildCatGraph();
    const q = String(query || '').trim().toLowerCase();

    if (!initFoldFlag && graph.raw.length > 10) {
      for (const c of graph.raw) {
        if ((graph.kidsOf.get(c.id) || []).length > 0) collapsedSet.add(c.id);
      }
      setInitFoldFlag(true);
    }

    // Determine visible set when searching (keep matched nodes & all ancestors)
    let visibleIds = null;
    if (q) {
      visibleIds = new Set();
      for (const c of graph.raw) {
        if (String(c.name || '').toLowerCase().includes(q)) {
          visibleIds.add(c.id);
          for (const anc of graph.ancestorsOf(c.id)) visibleIds.add(anc);
        }
      }
    }

    const chkById = new Map();

    const syncCheckVisuals = () => {
      for (const [cid, chk] of chkById.entries()) {
        const desc = graph.descendantsOf(cid);
        if (!desc.length) {
          chk.checked = selectedSet.has(cid);
          chk.indeterminate = false;
        } else {
          let selDesc = 0;
          for (const d of desc) if (selectedSet.has(d)) selDesc++;
          const selfSel = selectedSet.has(cid);
          if (selfSel && selDesc === desc.length) {
            chk.checked = true;
            chk.indeterminate = false;
          } else if (selfSel || selDesc > 0) {
            chk.checked = false;
            chk.indeterminate = true;
          } else {
            chk.checked = false;
            chk.indeterminate = false;
          }
        }
      }
    };

    const toggleNodeSelection = (cid, wantChecked) => {
      const desc = graph.descendantsOf(cid);
      if (wantChecked) {
        selectedSet.add(cid);
        for (const d of desc) selectedSet.add(d);
      } else {
        selectedSet.delete(cid);
        for (const d of desc) selectedSet.delete(d);
      }
      // Update ancestors automatically: if all children selected -> parent selected; else parent unchecked (shows indeterminate if partial)
      for (const anc of graph.ancestorsOf(cid)) {
        const ancDesc = graph.descendantsOf(anc);
        const allSel = ancDesc.length > 0 && ancDesc.every((d) => selectedSet.has(d));
        if (allSel) selectedSet.add(anc);
        else selectedSet.delete(anc);
      }
      syncCheckVisuals();
      if (typeof onChange === 'function') onChange(graph);
    };

    container.textContent = '';

    const renderBranch = (nodes, depth) => {
      for (const c of nodes) {
        if (visibleIds && !visibleIds.has(c.id)) continue;
        const kids = (graph.kidsOf.get(c.id) || []).filter((k) => !visibleIds || visibleIds.has(k.id));
        const hasKids = kids.length > 0;
        const isCollapsed = hasKids && !q && collapsedSet.has(c.id);

        const row = document.createElement('div');
        row.className = 'lan-tree-row';
        row.style.paddingLeft = (8 + Math.min(6, depth) * 16) + 'px';

        const caret = document.createElement('button');
        caret.type = 'button';
        caret.className = 'lan-tree-caret' + (hasKids ? '' : ' leaf');
        caret.textContent = hasKids ? (isCollapsed ? '▸' : '▾') : '';
        caret.tabIndex = hasKids ? 0 : -1;
        if (hasKids) {
          caret.addEventListener('click', (ev) => {
            ev.stopPropagation();
            if (collapsedSet.has(c.id)) collapsedSet.delete(c.id);
            else collapsedSet.add(c.id);
            renderFoldableCatTree({ container, selectedSet, collapsedSet, query, initFoldFlag: true, setInitFoldFlag, onChange });
          });
        }

        const lbl = document.createElement('label');
        lbl.className = 'lan-tree-lbl';
        const chk = document.createElement('input');
        chk.type = 'checkbox';
        chk.addEventListener('change', () => toggleNodeSelection(c.id, chk.checked));
        chkById.set(c.id, chk);

        const nm = document.createElement('span');
        nm.className = 'lan-tree-name';
        nm.textContent = c.name;
        nm.title = c.name;

        const cntVal = Number(graph.counts.get(c.id)) || 0;
        const cnt = document.createElement('span');
        cnt.className = 'lan-tree-cnt mono';
        cnt.textContent = cntVal.toLocaleString();

        lbl.append(chk, nm, cnt);
        row.append(caret, lbl);
        container.appendChild(row);

        if (hasKids && !isCollapsed) {
          renderBranch(kids, depth + 1);
        }
      }
    };

    if (!graph.roots.length || (visibleIds && visibleIds.size === 0)) {
      const empty = document.createElement('div');
      empty.className = 'lan-empty-inline';
      empty.textContent = t('没有匹配的分类');
      container.appendChild(empty);
    } else {
      renderBranch(graph.roots, 0);
      syncCheckVisuals();
    }
    container.scrollTop = prevScroll;
    return graph;
  }

  function collapseOrExpandAll(collapsedSet, collapse) {
    const graph = buildCatGraph();
    collapsedSet.clear();
    if (collapse) {
      for (const c of graph.raw) {
        if ((graph.kidsOf.get(c.id) || []).length > 0) collapsedSet.add(c.id);
      }
    }
  }

  // ---------------- Create Main LAN Modal + Incoming Offer Modal ----------------

  let modal = document.getElementById('lanDropModal');
  if (modal) modal.remove();
  modal = document.createElement('div');
  modal.id = 'lanDropModal';
  modal.className = 'modal-backdrop hidden lan-modal-backdrop';
  modal.innerHTML = [
    '<div class="modal lan-modal" role="dialog" aria-label="局域网传音">',
    '  <div class="lan-head">',
    '    <div class="lan-head-title">',
    '      <span class="lan-head-ico" aria-hidden="true">📡</span>',
    '      <div class="lan-head-title-col">',
    '        <h3>局域网传音</h3>',
    '        <span class="lan-self-pill mono" id="lanSelfPill">—</span>',
    '      </div>',
    '    </div>',
    '    <div class="lan-head-tabs" id="lanMainTabs">',
    '      <button type="button" class="lan-tab active" data-ltab="send">隔空发送</button>',
    '      <button type="button" class="lan-tab" data-ltab="repos">共享音库 <em class="lan-tab-cnt hidden" id="lanRepoTabCnt">0</em></button>',
    '      <button type="button" class="lan-tab" data-ltab="history">记录</button>',
    '    </div>',
    '    <div class="lan-head-ops">',
    '      <button type="button" class="btn small ghost" id="lanJumpSettings" title="局域网设置">⚙</button>',
    '      <button type="button" class="icon-btn" id="lanModalClose" title="关闭 (Esc)">✕</button>',
    '    </div>',
    '  </div>',
    '  <div class="lan-body">',
    // --- Tab 1: Send ---
    '    <div class="lan-pane" data-lpane="send">',
    '      <section class="lan-section">',
    '        <div class="lan-sec-head">',
    '          <span class="lan-step-badge">1</span><strong>选择内容</strong>',
    '          <div class="lan-quick-picks">',
    '            <button type="button" class="btn small" id="lanPickBasket">收集篮</button>',
    '            <button type="button" class="btn small" id="lanPickCats">选分类 ▾</button>',
    '            <button type="button" class="btn small" id="lanPickSel">当前选中</button>',
    '          </div>',
    '        </div>',
    '        <div class="lan-payload-summary" id="lanPayloadSummary">未选内容</div>',
    '        <div class="lan-cat-picker hidden" id="lanCatPicker">',
    '          <div class="lan-tree-toolbar">',
    '            <input type="text" id="lanCatPickerSearch" class="lan-input small" placeholder="筛选分类…" />',
    '            <button type="button" class="btn small ghost" id="lanSendTreeExpand">展开</button>',
    '            <button type="button" class="btn small ghost" id="lanSendTreeFold">折叠</button>',
    '            <button type="button" class="btn small accent-soft" id="lanCatPickerApply">确定</button>',
    '          </div>',
    '          <div class="lan-tree-box" id="lanCatPickerList"></div>',
    '        </div>',
    '        <div class="lan-payload-opts">',
    '          <label class="lan-inline-field"><span>名称</span><input type="text" id="lanBundleName" class="lan-input" placeholder="合集或批次名称" maxlength="80" /></label>',
    '          <select id="lanSendMinRating" class="lan-input small lan-rating-sel" title="按音频评分筛选"><option value="0">评分：全部</option><option value="3">仅 ★3+</option><option value="4">仅 ★4+</option><option value="5">仅 ★5</option></select>',
    '          <label class="lan-chk"><input type="checkbox" id="lanPreserveSubcats" checked /><span>保留分类目录</span></label>',
    '        </div>',
    '        <div class="lan-mod-box hidden" id="lanSendModBox"></div>',
    '      </section>',
    '      <section class="lan-section">',
    '        <div class="lan-sec-head">',
    '          <span class="lan-step-badge">2</span><strong>目标设备</strong>',
    '          <div class="lan-quick-picks">',
    '            <button type="button" class="btn small ghost" id="lanSelectAllPeers">全选</button>',
    '            <button type="button" class="btn small" id="lanRescanPeers">↻ 扫描</button>',
    '          </div>',
    '        </div>',
    '        <div class="lan-peer-grid" id="lanPeerGrid"></div>',
    '        <div class="lan-manual-bar">',
    '          <span class="muted">手动直连</span>',
    '          <input type="text" id="lanManualAddr" class="lan-input small mono" placeholder="IP 或 IP:端口" />',
    '          <input type="text" id="lanManualCode" class="lan-input small mono lan-code-in" placeholder="配对码(选填)" maxlength="6" />',
    '          <button type="button" class="btn small" id="lanManualConnect">连接</button>',
    '        </div>',
    '      </section>',
    '      <div class="lan-send-foot">',
    '        <span class="muted mono" id="lanSendHint">未选设备</span>',
    '        <button type="button" class="btn accent-soft lan-send-go" id="lanSendBtn" disabled>📡 发送</button>',
    '      </div>',
    '      <div class="lan-jobs-wrap hidden" id="lanJobsWrap">',
    '        <div class="lan-sec-head"><strong>传输队列</strong></div>',
    '        <div class="lan-jobs-list" id="lanJobsList"></div>',
    '      </div>',
    '    </div>',
    // --- Tab 2: Open Shared Repositories (My Repos + Discovered Peers + Inline Editor + Remote Browser) ---
    '    <div class="lan-pane hidden" data-lpane="repos">',
    '      <div id="lanRepoListView">',
    '        <section class="lan-section">',
    '          <div class="lan-sec-head">',
    '            <strong>我的共享音库</strong><span class="lan-pill-cnt mono" id="lanMyRepoCount">0</span>',
    '            <div class="lan-quick-picks">',
    '              <button type="button" class="btn small accent-soft" id="lanNewLocalRepoBtn">＋ 新建仓库</button>',
    '            </div>',
    '          </div>',
    '          <div class="lan-my-repos-grid" id="lanMyReposGrid"></div>',
    '        </section>',
    '        <section class="lan-section">',
    '          <div class="lan-sec-head">',
    '            <strong>局域网发现</strong><span class="lan-pill-cnt mono" id="lanRemoteRepoCount">0</span>',
    '            <div class="lan-quick-picks">',
    '              <button type="button" class="btn small" id="lanRefreshRepos">↻ 刷新</button>',
    '            </div>',
    '          </div>',
    '          <div class="lan-repo-grid" id="lanRemoteRepoGrid"></div>',
    '        </section>',
    '      </div>',
    // --- Sub-view: Local Open Repo Owner Browser (direct audition into real bottom waveform + quick prune!) ---
    '      <div id="lanLocalRepoView" class="hidden">',
    '        <div class="lan-browser-head">',
    '          <button type="button" class="btn small" id="lanLocalBack">← 返回</button>',
    '          <strong class="lan-browser-title" id="lanLocalTitle">—</strong>',
    '          <span class="lan-trust-tag hidden" id="lanLocalStateTag">开放中</span>',
    '          <span class="muted mono" id="lanLocalStats"></span>',
    '          <div class="lan-browser-search">',
    '            <input type="text" id="lanLocalQuery" class="lan-input small" placeholder="搜索仓内音频…" />',
    '            <select id="lanLocalCatSel" class="lan-input small"></select>',
    '            <button type="button" class="btn small" id="lanLocalEditRulesBtn">⚙ 规则/添加</button>',
    '          </div>',
    '        </div>',
    '        <div class="lan-local-scope-bar hidden" id="lanLocalScopeChips"></div>',
    '        <div class="lan-browser-tools">',
    '          <label class="lan-chk"><input type="checkbox" id="lanLocalSelPage" /><span>全选本页</span></label>',
    '          <button type="button" class="btn small danger-soft" id="lanLocalBatchRemove" disabled>🗑 移出所选</button>',
    '          <button type="button" class="btn small ghost" id="lanLocalAddSelected">＋ 加入当前选中</button>',
    '          <div class="lan-browser-pager">',
    '            <button type="button" class="btn small ghost" id="lanLocalPagePrev">上一页</button>',
    '            <span class="mono muted" id="lanLocalPageInfo">1 / 1</span>',
    '            <button type="button" class="btn small ghost" id="lanLocalPageNext">下一页</button>',
    '          </div>',
    '        </div>',
    '        <div class="lan-remote-list lan-local-list" id="lanLocalItemsList"></div>',
    '      </div>',
    // --- Sub-view: Local Open Repo Editor ---
    '      <div id="lanRepoEditorView" class="hidden">',
    '        <div class="lan-browser-head">',
    '          <button type="button" class="btn small" id="lanRepoEdBack">← 返回</button>',
    '          <strong class="lan-browser-title" id="lanRepoEdTitle">新建共享音库</strong>',
    '          <span class="muted mono" id="lanRepoEdStats" style="margin-left:auto"></span>',
    '        </div>',
    '        <section class="lan-section">',
    '          <div class="lan-repo-ed-row">',
    '            <label class="lan-inline-field"><span>仓库名称</span><input type="text" id="lanRepoEdName" class="lan-input" placeholder="留空自动命名" maxlength="60" /></label>',
    '            <label class="lan-inline-field lan-pin-field"><span>访问码</span><input type="text" id="lanRepoEdPin" class="lan-input mono lan-code-in" placeholder="留空免密" maxlength="6" /></label>',
    '            <select id="lanRepoEdMinRating" class="lan-input small lan-rating-sel" title="仅开放达到指定星级的音频"><option value="0">评分：全部</option><option value="3">仅 ★3+</option><option value="4">仅 ★4+</option><option value="5">仅 ★5</option></select>',
    '          </div>',
    '        </section>',
    '        <section class="lan-section hidden" id="lanRepoEdGroupsSec">',
    '          <div class="lan-sec-head">',
    '            <strong>仓内分组</strong><span class="muted mono" id="lanRepoEdGroupBadge">0 个</span>',
    '          </div>',
    '          <div class="lan-ed-groups-list" id="lanRepoEdGroupsList"></div>',
    '        </section>',
    '        <section class="lan-section">',
    '          <div class="lan-sec-head">',
    '            <strong>包含分类</strong><span class="muted mono" id="lanRepoEdCatBadge">0 个</span>',
    '            <div class="lan-quick-picks">',
    '              <button type="button" class="btn small ghost" id="lanRepoEdExpand">展开</button>',
    '              <button type="button" class="btn small ghost" id="lanRepoEdFold">折叠</button>',
    '              <button type="button" class="btn small ghost" id="lanRepoEdClearCats">清空</button>',
    '            </div>',
    '          </div>',
    '          <input type="text" id="lanRepoEdCatSearch" class="lan-input small" placeholder="筛选分类…" style="margin-top:8px;width:100%" />',
    '          <div class="lan-tree-box tall" id="lanRepoEdCatTree" style="margin-top:6px"></div>',
    '        </section>',
    '        <section class="lan-section">',
    '          <div class="lan-sec-head">',
    '            <strong>单独音频</strong><span class="muted mono" id="lanRepoEdFileBadge">0 条</span>',
    '            <div class="lan-quick-picks">',
    '              <button type="button" class="btn small" id="lanRepoEdAddSel">＋ 当前选中</button>',
    '              <button type="button" class="btn small" id="lanRepoEdAddBasket">＋ 收集篮</button>',
    '              <button type="button" class="btn small ghost" id="lanRepoEdToggleFiles">查看 ▾</button>',
    '              <button type="button" class="btn small ghost" id="lanRepoEdClearFiles">清空</button>',
    '            </div>',
    '          </div>',
    '          <div class="lan-ed-files-list hidden" id="lanRepoEdFilesList"></div>',
    '          <div class="lan-mod-box hidden" id="lanRepoEdModBox"></div>',
    '        </section>',
    '        <div class="lan-send-foot">',
    '          <button type="button" class="btn ghost" id="lanRepoEdCancel">取消</button>',
    '          <button type="button" class="btn accent-soft lan-send-go" id="lanRepoEdSave">✓ 保存并开放</button>',
    '        </div>',
    '      </div>',
    // --- Sub-view: Remote Open Repo Browser ---
    '      <div id="lanRepoBrowserView" class="hidden">',
    '        <div class="lan-browser-head">',
    '          <button type="button" class="btn small" id="lanBrowserBack">← 返回</button>',
    '          <strong class="lan-browser-title" id="lanBrowserTitle">—</strong>',
    '          <span class="muted mono" id="lanBrowserStats"></span>',
    '          <div class="lan-browser-search">',
    '            <input type="text" id="lanBrowserQuery" class="lan-input small" placeholder="搜索音频…" />',
    '            <select id="lanBrowserCatSel" class="lan-input small"></select>',
    '            <select id="lanBrowserMinRating" class="lan-input small lan-rating-sel" title="按评分筛选"><option value="0">全部评分</option><option value="3">★3+</option><option value="4">★4+</option><option value="5">★5</option></select>',
    '          </div>',
    '        </div>',
    '        <div class="lan-pin-gate hidden" id="lanRepoPinGate">',
    '          <p>请输入 4–6 位访问码</p>',
    '          <div class="lan-pin-row">',
    '            <input type="password" id="lanRepoPinInput" class="lan-input mono" placeholder="访问码" maxlength="6" />',
    '            <button type="button" class="btn accent-soft" id="lanRepoPinSubmit">解锁</button>',
    '          </div>',
    '        </div>',
    '        <div id="lanRepoBrowserContent">',
    '          <div class="lan-browser-tools">',
    '            <label class="lan-chk"><input type="checkbox" id="lanBrowserSelPage" /><span>全选本页</span></label>',
    '            <button type="button" class="btn small ghost" id="lanBrowserSelCatBtn">选整分类</button>',
    '            <button type="button" class="btn small ghost" id="lanBrowserClearSel">清空</button>',
    '            <div class="lan-browser-pager">',
    '              <button type="button" class="btn small ghost" id="lanPagePrev">上一页</button>',
    '              <span class="mono muted" id="lanPageInfo">1 / 1</span>',
    '              <button type="button" class="btn small ghost" id="lanPageNext">下一页</button>',
    '            </div>',
    '          </div>',
    '          <div class="lan-browser-audition hidden" id="lanAuditionBar">',
    '            <div class="lan-aud-top">',
    '              <button type="button" class="btn small accent-soft" id="lanAuditionToggle" title="播放 / 暂停">⏸</button>',
    '              <button type="button" class="btn small ghost" id="lanAuditionStop" title="停止">■</button>',
    '              <span class="lan-aud-name" id="lanAuditionName">—</span>',
    '              <span class="mono lan-aud-meta muted" id="lanAuditionMeta"></span>',
    '              <span class="mono lan-aud-time" id="lanAuditionTime">0:00 / —</span>',
    '            </div>',
    '            <canvas class="lan-aud-wave" id="lanAuditionWave" height="36"></canvas>',
    '          </div>',
    '          <div class="lan-remote-list" id="lanRemoteItemsList"></div>',
    '          <div class="lan-browser-foot">',
    '            <div class="lan-dest-pick">',
    '              <span class="muted">落盘</span>',
    '              <span class="mono lan-dest-path" id="lanRemoteDestPath">—</span>',
    '              <button type="button" class="btn small ghost" id="lanRemotePickDest">更改…</button>',
    '              <label class="lan-chk"><input type="checkbox" id="lanRemotePreserveSub" checked /><span>保留目录</span></label>',
    '            </div>',
    '            <button type="button" class="btn accent-soft" id="lanRemoteDownloadBtn" disabled>⬇ 下载并入库</button>',
    '          </div>',
    '        </div>',
    '      </div>',
    '    </div>',
    // --- Tab 3: History & Self Info ---
    '    <div class="lan-pane hidden" data-lpane="history">',
    '      <section class="lan-section">',
    '        <div class="lan-sec-head">',
    '          <strong>本机地址</strong>',
    '          <button type="button" class="btn small" id="lanCopyAddrBtn">复制</button>',
    '        </div>',
    '        <div class="lan-self-grid mono" id="lanSelfInfoGrid"></div>',
    '      </section>',
    '      <section class="lan-section">',
    '        <div class="lan-sec-head"><strong>最近记录</strong></div>',
    '        <div class="lan-history-list" id="lanHistoryList"></div>',
    '      </section>',
    '    </div>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(modal);

  let offerModal = document.getElementById('lanOfferModal');
  if (offerModal) offerModal.remove();
  offerModal = document.createElement('div');
  offerModal.id = 'lanOfferModal';
  offerModal.className = 'modal-backdrop hidden lan-modal-backdrop';
  offerModal.innerHTML = [
    '<div class="modal lan-offer-modal" role="dialog" aria-label="收到音频传输">',
    '  <div class="lan-offer-head">',
    '    <span class="lan-head-ico" aria-hidden="true">📥</span>',
    '    <div class="lan-offer-titles">',
    '      <h3>收到局域网音频</h3>',
    '      <span class="muted" id="lanOfferFrom">—</span>',
    '    </div>',
    '  </div>',
    '  <div class="lan-offer-body">',
    '    <div class="lan-offer-meta" id="lanOfferMeta"></div>',
    '    <div class="lan-offer-preview" id="lanOfferPreview"></div>',
    '    <div class="lan-offer-dest">',
    '      <label>保存位置</label>',
    '      <div class="lan-offer-dest-row">',
    '        <span class="mono lan-dest-path" id="lanOfferDestPath">—</span>',
    '        <button type="button" class="btn small" id="lanOfferPickDest">更改…</button>',
    '      </div>',
    '    </div>',
    '    <label class="lan-chk" style="margin-top:10px"><input type="checkbox" id="lanOfferTrustChk" /><span>信任该设备（后续自动接收）</span></label>',
    '  </div>',
    '  <div class="lan-offer-foot">',
    '    <button type="button" class="btn ghost" id="lanOfferReject">拒绝</button>',
    '    <button type="button" class="btn accent-soft" id="lanOfferAccept">✓ 接受并入库</button>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(offerModal);

  let addRepoModal = document.getElementById('lanAddRepoModal');
  if (addRepoModal) addRepoModal.remove();
  addRepoModal = document.createElement('div');
  addRepoModal.id = 'lanAddRepoModal';
  addRepoModal.className = 'modal-backdrop hidden lan-modal-backdrop';
  addRepoModal.innerHTML = [
    '<div class="modal lan-add-repo-modal" role="dialog" aria-label="加入共享音库">',
    '  <div class="lan-offer-head">',
    '    <span class="lan-head-ico" aria-hidden="true">📦</span>',
    '    <div class="lan-offer-titles">',
    '      <h3 id="lanAddRepoTitle">加入共享音库</h3>',
    '      <span class="muted mono" id="lanAddRepoSub">—</span>',
    '    </div>',
    '    <button type="button" class="icon-btn" id="lanAddRepoClose" style="margin-left:auto" title="关闭">✕</button>',
    '  </div>',
    '  <div class="lan-offer-body">',
    '    <div class="lan-add-field" id="lanAddGroupWrap">',
    '      <label id="lanAddNameLbl">仓内新建分类名</label>',
    '      <input type="text" id="lanAddGroupName" class="lan-input" placeholder="留空按当前时间自动命名" maxlength="60" />',
    '      <label class="lan-chk" id="lanAddCreateGroupRow" style="margin-top:7px"><input type="checkbox" id="lanAddCreateGroupChk" checked /><span>以此批音频在仓库内建独立分类</span></label>',
    '    </div>',
    '    <div class="lan-mod-box hidden" id="lanAddModBox"></div>',
    '  </div>',
    '  <div class="lan-offer-foot">',
    '    <button type="button" class="btn ghost" id="lanAddRepoCancel">取消</button>',
    '    <button type="button" class="btn accent-soft" id="lanAddRepoConfirm">✓ 确认</button>',
    '  </div>',
    '</div>'
  ].join('\n');
  document.body.appendChild(addRepoModal);

  const $m = (id) => modal.querySelector('#' + id);
  const $o = (id) => offerModal.querySelector('#' + id);
  const $a = (id) => addRepoModal.querySelector('#' + id);

  // ---------------- Navigation & State ----------------

  let currentTab = 'send';

  function syncLanModalBounds() {
    if (modal.classList.contains('hidden')) return;
    const wave = document.getElementById('wavePanel');
    let waveH = 0;
    if (wave && !wave.classList.contains('hidden')) {
      const r = wave.getBoundingClientRect();
      if (r.height > 40 && r.top > 240 && r.top < window.innerHeight) {
        waveH = Math.max(0, Math.round(window.innerHeight - r.top));
      }
    }
    if (waveH > 0) {
      modal.classList.add('above-wave');
      modal.style.bottom = waveH + 'px';
    } else {
      modal.classList.remove('above-wave');
      modal.style.bottom = '';
    }
  }
  window.addEventListener('resize', () => syncLanModalBounds());

  function setRepoSubView(v) {
    repoSubView = v;
    $m('lanRepoListView').classList.toggle('hidden', v !== 'list');
    $m('lanLocalRepoView').classList.toggle('hidden', v !== 'local-browser');
    $m('lanRepoEditorView').classList.toggle('hidden', v !== 'editor');
    $m('lanRepoBrowserView').classList.toggle('hidden', v !== 'browser');
    if (v !== 'browser') stopRemoteAudition();
  }

  function switchMainTab(tab) {
    currentTab = tab;
    modal.querySelectorAll('.lan-tab').forEach((b) => {
      b.classList.toggle('active', b.dataset.ltab === tab);
    });
    modal.querySelectorAll('.lan-pane').forEach((p) => {
      p.classList.toggle('hidden', p.dataset.lpane !== tab);
    });
    if (tab !== 'repos') stopRemoteAudition();
    if (tab === 'repos') {
      if (repoSubView === 'list') {
        renderMyLocalReposGrid();
        renderRemoteReposList();
      } else if (repoSubView === 'local-browser' && activeLocalRepoId) {
        void loadLocalRepoPage();
      } else if (repoSubView === 'editor') {
        renderRepoEditorBody();
      }
    }
    if (tab === 'history') renderHistoryTab();
  }

  function openModal(tab = 'send') {
    modal.classList.remove('hidden');
    syncLanModalBounds();
    if (tab === 'repos' && repoSubView === 'editor' && !editingRepo) setRepoSubView('list');
    if (tab === 'repos' && repoSubView === 'local-browser' && !activeLocalRepoId) setRepoSubView('list');
    switchMainTab(tab);
    void refreshStatusAndPeers(true);
  }

  function closeModal() {
    stopRemoteAudition();
    modal.classList.add('hidden');
  }

  function openSendWithPayload(payload = {}) {
    const mode = payload.mode || 'files';
    const paths = Array.isArray(payload.paths) ? [...new Set(payload.paths.filter(Boolean))] : [];
    const categoryIds = Array.isArray(payload.categoryIds) ? [...new Set(payload.categoryIds.filter(Boolean))] : [];
    const fallbackItems = Array.isArray(payload.fallbackItems) ? payload.fallbackItems : [];
    const bundleName = String(payload.bundleName || '').trim();
    const preserveSubcats = payload.preserveSubcats !== false;

    staged = {
      mode,
      bundleName,
      preserveSubcats,
      categoryIds,
      paths,
      fallbackItems,
      summaryLabel: payload.summaryLabel || ''
    };
    $m('lanBundleName').value = bundleName;
    $m('lanPreserveSubcats').checked = preserveSubcats;
    $m('lanSendMinRating').value = '0';
    sendBakedChoice.clear();
    sendModListOpen = false;
    catPickerOpen = false;
    $m('lanCatPicker').classList.add('hidden');
    renderPayloadSummary();
    openModal('send');
  }

  function notifyBadges() {
    const myOpenCount = status && Array.isArray(status.openRepos) ? status.openRepos.filter((r) => r.enabled).length : 0;
    const totalReposBadge = remoteRepos.length + myOpenCount;
    if (typeof onStateBadgeChange === 'function') {
      onStateBadgeChange({
        peerCount: peers.length,
        remoteRepoCount: remoteRepos.length,
        localRepoCount: myOpenCount,
        pendingOffers: pendingOffers.length + (activeOffer ? 1 : 0),
        running: !!(status && status.running),
        visibility: status ? status.visibility : 'lan'
      });
    }
    const repoCntEl = $m('lanRepoTabCnt');
    if (repoCntEl) {
      repoCntEl.textContent = String(totalReposBadge);
      repoCntEl.classList.toggle('hidden', totalReposBadge === 0);
    }
  }

  async function refreshStatusAndPeers(scan = false) {
    try {
      const [stRes, pRes] = await Promise.all([
        sb.invoke('lan:status'),
        scan ? sb.invoke('lan:scan') : sb.invoke('lan:peers')
      ]);
      if (stRes && stRes.ok) {
        status = stRes;
        if (!remoteDownloadDest) remoteDownloadDest = stRes.inboxDir || '';
        renderSelfHeader();
        if (repoSubView === 'list') renderMyLocalReposGrid();
        renderSettingsLanPane();
      }
      if (pRes && pRes.ok) {
        peers = Array.isArray(pRes.peers) ? pRes.peers : [];
        remoteRepos = Array.isArray(pRes.openRepos) ? pRes.openRepos : [];
        const onlineIds = new Set(peers.map((p) => p.deviceId));
        for (const id of [...selectedPeerIds]) {
          if (!onlineIds.has(id)) selectedPeerIds.delete(id);
        }
        if (selectedPeerIds.size === 0 && peers.length === 1) {
          selectedPeerIds.add(peers[0].deviceId);
        }
        renderPeersGrid();
        renderRemoteReposList();
        notifyBadges();
      }
    } catch (err) {
      console.error('lan refresh failed', err);
    }
  }

  function renderSelfHeader() {
    const pill = $m('lanSelfPill');
    if (!pill || !status) return;
    if (!status.running || status.visibility === 'off') {
      pill.textContent = t('局域网服务已关闭');
      pill.title = '';
    } else {
      pill.textContent = `${status.deviceName} · ${status.primaryIp}:${status.httpPort} · ${t('码')} ${status.pairCode}`;
      pill.title = t('点击复制本机局域网地址');
      pill.style.cursor = 'pointer';
    }
  }

  // ---------------- Tab 1: Send ----------------

  function renderPayloadSummary() {
    const el = $m('lanPayloadSummary');
    if (!el) return;
    const catCnt = staged.categoryIds.length;
    const fileCnt = staged.paths.length;
    if (!catCnt && !fileCnt) {
      el.textContent = t('未选内容');
      el.classList.add('empty');
    } else {
      el.classList.remove('empty');
      if (staged.summaryLabel) {
        el.textContent = staged.summaryLabel;
      } else if (catCnt && fileCnt) {
        el.textContent = `已选 ${catCnt} 分类 + ${fileCnt} 条音频`;
      } else if (catCnt) {
        const cats = typeof getCategories === 'function' ? getCategories() : [];
        const counts = (typeof getCategoryCounts === 'function' ? getCategoryCounts() : null) || new Map();
        const names = staged.categoryIds.map((id) => (cats.find((c) => c.id === id) || {}).name || id).slice(0, 3);
        // Estimate non-overlapping root audio count
        const rootOnly = staged.categoryIds.filter((id) => {
          const c = cats.find((x) => x.id === id);
          return !c || !c.parentId || !staged.categoryIds.includes(c.parentId);
        });
        const est = rootOnly.reduce((s, id) => s + (Number(counts.get(id)) || 0), 0);
        el.textContent = `${names.join('、')}${catCnt > 3 ? ` 等 ${catCnt} 分类` : ''}` + (est > 0 ? ` · ${est.toLocaleString()} 条` : '');
      } else {
        el.textContent = `已选 ${fileCnt} 条音频`;
      }
    }
    const modList = detectModifiedItemsFromScope({
      paths: staged.paths,
      categoryIds: staged.categoryIds,
      fallbackItems: staged.fallbackItems
    });
    renderModifiedAudioBox({
      container: $m('lanSendModBox'),
      modifiedList: modList,
      choiceMap: sendBakedChoice,
      isOpen: sendModListOpen,
      setOpen: (v) => { sendModListOpen = v; }
    });
    updateSendBtnState();
  }

  function renderSendCategoryTree() {
    renderFoldableCatTree({
      container: $m('lanCatPickerList'),
      selectedSet: sendPickerSelected,
      collapsedSet: sendPickerCollapsed,
      query: $m('lanCatPickerSearch').value,
      initFoldFlag: sendPickerInitializedFold,
      setInitFoldFlag: (v) => { sendPickerInitializedFold = v; }
    });
  }

  function renderPeersGrid() {
    const grid = $m('lanPeerGrid');
    if (!grid) return;
    grid.textContent = '';

    if (!status || status.visibility === 'off') {
      const box = document.createElement('div');
      box.className = 'lan-empty-box';
      const txt = document.createElement('span');
      txt.textContent = t('局域网服务已关闭');
      const btnOn = document.createElement('button');
      btnOn.type = 'button';
      btnOn.className = 'btn small primary';
      btnOn.style.marginLeft = '10px';
      btnOn.textContent = t('一键开启局域网共享');
      btnOn.addEventListener('click', async () => {
        btnOn.disabled = true;
        try {
          const st = await sb.invoke('lan:update-settings', { visibility: 'lan' });
          if (st) status = st;
          renderSelfHeader();
          await refreshStatusAndPeers(true);
        } finally {
          btnOn.disabled = false;
        }
      });
      box.append(txt, btnOn);
      grid.appendChild(box);
      updateSendBtnState();
      return;
    }

    if (!peers.length) {
      const box = document.createElement('div');
      box.className = 'lan-empty-box';
      box.textContent = t('未发现周边设备 · 热点/公用网络请确认系统防火墙已放行，或直接输入对方 IP 连接');
      grid.appendChild(box);
      updateSendBtnState();
      return;
    }

    for (const p of peers) {
      const card = document.createElement('label');
      card.className = 'lan-peer-card' + (selectedPeerIds.has(p.deviceId) ? ' selected' : '');

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = selectedPeerIds.has(p.deviceId);
      chk.addEventListener('change', () => {
        if (chk.checked) selectedPeerIds.add(p.deviceId);
        else selectedPeerIds.delete(p.deviceId);
        card.classList.toggle('selected', chk.checked);
        updateSendBtnState();
      });

      const info = document.createElement('div');
      info.className = 'lan-peer-info';
      const top = document.createElement('div');
      top.className = 'lan-peer-name-row';
      const nm = document.createElement('strong');
      nm.textContent = p.deviceName;
      const osTag = document.createElement('span');
      osTag.className = 'lan-os-tag';
      osTag.textContent = osBadgeText(p.platform);
      top.append(nm, osTag);
      if (p.trusted) {
        const trTag = document.createElement('span');
        trTag.className = 'lan-trust-tag';
        trTag.textContent = t('已信任');
        top.appendChild(trTag);
      }

      const sub = document.createElement('div');
      sub.className = 'lan-peer-sub mono';
      sub.textContent = `${p.ip}:${p.port}` + (p.repoCount > 0 ? ` · ${p.repoCount} 仓库` : '');
      info.append(top, sub);
      card.append(chk, info);
      grid.appendChild(card);
    }
    updateSendBtnState();
  }

  function updateSendBtnState() {
    const btn = $m('lanSendBtn');
    const hint = $m('lanSendHint');
    const hasContent = staged.categoryIds.length > 0 || staged.paths.length > 0;
    const n = selectedPeerIds.size;
    if (hint) hint.textContent = n > 0 ? `已选 ${n} 台设备` : t('请选择目标设备');
    if (btn) {
      btn.disabled = !hasContent || n === 0;
      btn.textContent = n > 1 ? `📡 群发至 ${n} 台` : '📡 发送';
    }
  }

  function renderActiveJobs() {
    const wrap = $m('lanJobsWrap');
    const list = $m('lanJobsList');
    if (!wrap || !list) return;
    const jobs = [...activeJobs.values()];
    wrap.classList.toggle('hidden', jobs.length === 0);
    list.textContent = '';

    for (const j of jobs) {
      const row = document.createElement('div');
      row.className = 'lan-job-row ' + (j.status || '');
      const top = document.createElement('div');
      top.className = 'lan-job-top';
      const title = document.createElement('span');
      title.textContent = `${j.direction === 'send' ? '↑' : '↓'} ${j.peerName}${j.bundleName ? ' · ' + j.bundleName : ''}`;
      const stat = document.createElement('span');
      stat.className = 'mono lan-job-stat';
      const pct = j.totalBytes > 0 ? Math.min(100, Math.round((j.doneBytes / j.totalBytes) * 100)) : (j.status === 'done' ? 100 : 0);
      if (j.status === 'offering') stat.textContent = t('等待确认…');
      else if (j.status === 'transferring') {
        const bytesTxt = j.totalBytes > 0 ? `${fmtBytes(j.doneBytes)}/${fmtBytes(j.totalBytes)}` : fmtBytes(j.doneBytes);
        stat.textContent = j.totalBytes > 0
          ? `${j.doneFiles}/${j.totalFiles} · ${pct}% · ${bytesTxt} · ${fmtSpeed(j.speedBps)}`
          : `${j.doneFiles}/${j.totalFiles} · ${bytesTxt} · ${fmtSpeed(j.speedBps)}`;
      }
      else if (j.status === 'done') stat.textContent = `✓ ${j.doneFiles}/${j.totalFiles} · ${fmtBytes(j.totalBytes || j.doneBytes)}`;
      else if (j.status === 'rejected') stat.textContent = t('对方已拒绝');
      else if (j.status === 'cancelled') stat.textContent = t('已取消');
      else stat.textContent = `✕ ${j.error || t('失败')}`;
      top.append(title, stat);

      const barWrap = document.createElement('div');
      barWrap.className = 'lan-job-bar-row';
      const track = document.createElement('div');
      track.className = 'lan-job-track';
      const fill = document.createElement('div');
      fill.className = 'lan-job-fill';
      fill.style.width = `${pct}%`;
      track.appendChild(fill);
      barWrap.appendChild(track);

      const actBtn = document.createElement('button');
      actBtn.type = 'button';
      actBtn.className = 'btn small ghost';
      if (j.status === 'offering' || j.status === 'transferring') {
        actBtn.textContent = t('取消');
        actBtn.addEventListener('click', () => { void sb.invoke('lan:cancel-job', j.jobId); });
      } else {
        actBtn.textContent = '✕';
        actBtn.addEventListener('click', () => { activeJobs.delete(j.jobId); renderActiveJobs(); });
      }
      barWrap.appendChild(actBtn);
      row.append(top, barWrap);
      list.appendChild(row);
    }
  }

  // ---------------- Tab 2: My Open Repos + Local Editor + Remote Browser ----------------

  function generateDefaultRepoName(catIdsSet, itemPaths) {
    const existing = new Set(((status && status.openRepos) || []).map((r) => String(r.name || '').toLowerCase()));
    const cats = typeof getCategories === 'function' ? getCategories() : [];
    let base = '';
    if (catIdsSet && catIdsSet.size > 0) {
      const ids = [...catIdsSet];
      const topId = ids.find((id) => {
        const c = cats.find((x) => x.id === id);
        return !c || !c.parentId || !catIdsSet.has(c.parentId);
      }) || ids[0];
      const c = cats.find((x) => x.id === topId);
      if (c && c.name) base = c.name.slice(0, 32);
    }
    if (!base && itemPaths && itemPaths.length === 1) {
      base = baseNameOf(itemPaths[0]).replace(/\.[^.]+$/, '').slice(0, 32);
    }
    if (!base) base = '共享仓库';
    if (!existing.has(base.toLowerCase())) return base;
    let n = 2;
    while (existing.has(`${base} (${n})`.toLowerCase())) n++;
    return `${base} (${n})`;
  }

  function renderMyLocalReposGrid() {
    const grid = $m('lanMyReposGrid');
    const cntEl = $m('lanMyRepoCount');
    if (!grid) return;
    const repos = (status && Array.isArray(status.openRepos)) ? status.openRepos : [];
    if (cntEl) cntEl.textContent = String(repos.length);
    grid.textContent = '';

    if (!repos.length) {
      const box = document.createElement('div');
      box.className = 'lan-empty-box';
      box.textContent = t('暂无本机共享音库 · 点击右上角「＋ 新建仓库」即可对外开放');
      grid.appendChild(box);
      return;
    }

    for (const r of repos) {
      const card = document.createElement('div');
      card.className = 'lan-local-repo-card' + (r.enabled ? ' open' : ' paused');

      const head = document.createElement('div');
      head.className = 'lan-repo-card-head';

      if (renamingRepoId === r.id) {
        const inp = document.createElement('input');
        inp.type = 'text';
        inp.className = 'lan-input small';
        inp.value = r.name;
        inp.maxLength = 60;
        const commitRename = async () => {
          const nextName = inp.value.trim();
          renamingRepoId = '';
          if (nextName && nextName !== r.name) {
            const res = await sb.invoke('lan:repo-save', { ...r, name: nextName });
            if (res && res.ok) { status = res.status; toast(`已重命名为「${nextName}」`); }
          }
          renderMyLocalReposGrid();
          renderSettingsLanPane();
        };
        inp.addEventListener('keydown', (ev) => {
          if (ev.key === 'Enter') { ev.preventDefault(); void commitRename(); }
          else if (ev.key === 'Escape') { renamingRepoId = ''; renderMyLocalReposGrid(); }
        });
        const okBtn = document.createElement('button');
        okBtn.type = 'button';
        okBtn.className = 'btn small accent-soft';
        okBtn.textContent = '✓';
        okBtn.addEventListener('click', () => void commitRename());
        head.append(inp, okBtn);
        setTimeout(() => { inp.focus(); inp.select(); }, 10);
      } else {
        const title = document.createElement('strong');
        title.textContent = r.name;
        title.title = `${status ? status.deviceName : ''} · ${r.name}`;
        head.appendChild(title);

        const tags = document.createElement('div');
        tags.className = 'lan-card-tags';
        const stTag = document.createElement('span');
        stTag.className = r.enabled ? 'lan-trust-tag' : 'lan-os-tag';
        stTag.textContent = r.enabled ? t('开放中') : t('已暂停');
        tags.appendChild(stTag);
        if (r.pin) {
          const lk = document.createElement('span');
          lk.className = 'lan-lock-tag';
          lk.textContent = `🔒 ${r.pin}`;
          tags.appendChild(lk);
        }
        head.appendChild(tags);
      }

      const meta = document.createElement('div');
      meta.className = 'lan-repo-card-meta mono';
      const bits = [`${r.count || 0} 条`, fmtBytes(r.totalBytes || 0)];
      if ((r.categoryIds || []).length) bits.push(`${r.categoryIds.length} 分类`);
      if ((r.virtualGroups || []).length) bits.push(`${r.virtualGroups.length} 分组`);
      if ((r.itemPaths || []).length) bits.push(`${r.itemPaths.length} 单曲`);
      if (r.minRating > 0) bits.push(`★${r.minRating}+`);
      meta.textContent = bits.join(' · ');

      if (renamingRepoId !== r.id) {
        head.style.cursor = 'pointer';
        meta.style.cursor = 'pointer';
        const openBrowser = () => void openLocalRepoBrowser(r.id);
        head.addEventListener('click', openBrowser);
        meta.addEventListener('click', openBrowser);
      }

      const ops = document.createElement('div');
      ops.className = 'lan-local-repo-ops';

      const browseBtn = document.createElement('button');
      browseBtn.type = 'button';
      browseBtn.className = 'btn small accent-soft';
      browseBtn.textContent = t('查看音频');
      browseBtn.addEventListener('click', () => void openLocalRepoBrowser(r.id));

      const editBtn = document.createElement('button');
      editBtn.type = 'button';
      editBtn.className = 'btn small ghost';
      editBtn.textContent = t('规则');
      editBtn.addEventListener('click', () => { editorReturnToLocal = false; openRepoEditor(r); });

      const togBtn = document.createElement('button');
      togBtn.type = 'button';
      togBtn.className = 'btn small ghost';
      togBtn.textContent = r.enabled ? t('暂停') : t('开放');
      togBtn.addEventListener('click', async () => {
        const res = await sb.invoke('lan:repo-save', { ...r, enabled: !r.enabled });
        if (res && res.ok) { status = res.status; renderMyLocalReposGrid(); renderSettingsLanPane(); notifyBadges(); }
      });

      const renBtn = document.createElement('button');
      renBtn.type = 'button';
      renBtn.className = 'btn small ghost';
      renBtn.textContent = t('重命名');
      renBtn.addEventListener('click', () => { renamingRepoId = r.id; renderMyLocalReposGrid(); });

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'btn small ghost danger-txt';
      delBtn.textContent = t('删除');
      delBtn.addEventListener('click', async () => {
        const res = await sb.invoke('lan:repo-delete', r.id);
        if (res && res.ok) {
          status = res.status;
          renderMyLocalReposGrid();
          renderSettingsLanPane();
          notifyBadges();
          toast(`已删除仓库「${r.name}」`);
        }
      });

      ops.append(browseBtn, editBtn, togBtn, renBtn, delBtn);
      card.append(head, meta, ops);
      grid.appendChild(card);
    }
  }

  // ---------------- Owner Local Open Repo Content Browser (Waveform Audition + Quick Remove) ----------------

  async function openLocalRepoBrowser(repoId) {
    activeLocalRepoId = repoId;
    localQuery = '';
    localCatFilter = '';
    localOffset = 0;
    localSelectedPaths.clear();
    localPlayingPath = (typeof getPlayingPath === 'function' ? getPlayingPath() : '') || '';
    $m('lanLocalQuery').value = '';
    $m('lanLocalCatSel').innerHTML = `<option value="">${t('全部分类')}</option>`;
    setRepoSubView('local-browser');
    if (modal.classList.contains('hidden')) openModal('repos');
    else switchMainTab('repos');
    await loadLocalRepoPage();
  }

  function updateLocalBatchBtn() {
    const btn = $m('lanLocalBatchRemove');
    if (!btn) return;
    const n = localSelectedPaths.size;
    btn.disabled = n === 0;
    btn.textContent = n > 0 ? `${t('🗑 移出所选')} (${n})` : t('🗑 移出所选');
  }

  function renderLocalScopeChips(repo) {
    const bar = $m('lanLocalScopeChips');
    if (!bar || !repo) return;
    const cats = typeof getCategories === 'function' ? getCategories() : [];
    const catById = new Map(cats.map((c) => [c.id, c]));
    const catIds = Array.isArray(repo.categoryIds) ? repo.categoryIds : [];
    const groups = Array.isArray(repo.virtualGroups) ? repo.virtualGroups : [];
    const exCount = Number(repo.excludedCount || (repo.excludedPaths || []).length || 0);

    // Show only top-level selected categories (avoid spamming 40 child chips when a parent folder is included)
    const catSet = new Set(catIds);
    const rootCatIds = catIds.filter((id) => {
      const c = catById.get(id);
      return !c || !c.parentId || !catSet.has(c.parentId);
    });

    if (!rootCatIds.length && !groups.length && exCount === 0) {
      bar.classList.add('hidden');
      bar.textContent = '';
      return;
    }

    bar.classList.remove('hidden');
    bar.textContent = '';

    const makeChip = (label, titleText, onRemove, cls = '') => {
      const chip = document.createElement('span');
      chip.className = 'lan-scope-chip' + (cls ? ' ' + cls : '');
      chip.title = titleText || label;
      const txt = document.createElement('span');
      txt.textContent = label;
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'lan-scope-chip-x';
      x.textContent = '×';
      x.title = titleText || t('移出');
      x.addEventListener('click', (e) => { e.stopPropagation(); void onRemove(); });
      chip.append(txt, x);
      return chip;
    };

    const graph = buildCatGraph();
    for (const cid of rootCatIds) {
      const nm = (catById.get(cid) || {}).name || cid;
      bar.appendChild(makeChip(`📂 ${nm}`, t('从本仓库移出此分类（不影响原素材库）'), async () => {
        const dropIds = [cid, ...graph.descendantsOf(cid)];
        const res = await sb.invoke('lan:repo-remove-items', { repoId: repo.id, categoryIds: dropIds });
        if (res && res.ok) {
          status = res.status || status;
          toast(`已移出分类「${nm}」`);
          await loadLocalRepoPage();
          renderSettingsLanPane();
          notifyBadges();
        }
      }));
    }

    for (const g of groups) {
      bar.appendChild(makeChip(`🗂 ${g.name} (${(g.itemPaths || []).length})`, t('从本仓库移出此分组'), async () => {
        const res = await sb.invoke('lan:repo-remove-items', { repoId: repo.id, groupIds: [g.id] });
        if (res && res.ok) {
          status = res.status || status;
          toast(`已移出分组「${g.name}」`);
          await loadLocalRepoPage();
          renderSettingsLanPane();
          notifyBadges();
        }
      }, 'group'));
    }

    if (exCount > 0) {
      const btnRestore = document.createElement('button');
      btnRestore.type = 'button';
      btnRestore.className = 'lan-scope-chip restore';
      btnRestore.textContent = `↺ ${t('恢复已移出')} (${exCount})`;
      btnRestore.title = t('恢复之前从包含分类中单独移出的音频');
      btnRestore.addEventListener('click', async () => {
        const res = await sb.invoke('lan:repo-remove-items', { repoId: repo.id, clearExcluded: true });
        if (res && res.ok) {
          status = res.status || status;
          toast(`已恢复 ${exCount} 条音频`);
          await loadLocalRepoPage();
          renderSettingsLanPane();
          notifyBadges();
        }
      });
      bar.appendChild(btnRestore);
    }
  }

  async function loadLocalRepoPage() {
    if (!activeLocalRepoId) return;
    const res = await sb.invoke('lan:repo-local-browse', {
      repoId: activeLocalRepoId,
      q: localQuery,
      catPath: localCatFilter,
      offset: localOffset,
      limit: 200
    });
    if (!res || !res.ok) {
      toast((res && res.error) || t('加载仓库内容失败'));
      setRepoSubView('list');
      renderMyLocalReposGrid();
      return;
    }
    localBrowseData = res;
    const repo = res.repo;

    $m('lanLocalTitle').textContent = repo.name;
    const stTag = $m('lanLocalStateTag');
    if (stTag) {
      stTag.classList.remove('hidden');
      stTag.className = repo.enabled ? 'lan-trust-tag' : 'lan-os-tag';
      stTag.textContent = repo.enabled ? t('开放中') : t('已暂停');
    }
    $m('lanLocalStats').textContent = `${res.totalAll} 条 · ${fmtBytes(res.totalBytes || 0)}` + (repo.minRating > 0 ? ` · ★${repo.minRating}+` : '');
    renderLocalScopeChips(repo);

    // Populate category filter select cleanly
    const catSel = $m('lanLocalCatSel');
    if (catSel) {
      const prevVal = localCatFilter;
      catSel.innerHTML = `<option value="">${t('全部分类')} (${res.totalAll})</option>`;
      for (const c of (res.categories || [])) {
        const o = document.createElement('option');
        o.value = c.path;
        o.textContent = `${c.path} (${c.count})`;
        catSel.appendChild(o);
      }
      catSel.value = [...catSel.options].some((o) => o.value === prevVal) ? prevVal : '';
    }

    const totalPages = Math.max(1, Math.ceil((res.total || 0) / (res.limit || 200)));
    const curPage = Math.min(totalPages, Math.floor((res.offset || 0) / (res.limit || 200)) + 1);
    $m('lanLocalPageInfo').textContent = `${curPage} / ${totalPages}`;
    $m('lanLocalPagePrev').disabled = curPage <= 1;
    $m('lanLocalPageNext').disabled = curPage >= totalPages;

    const listEl = $m('lanLocalItemsList');
    listEl.textContent = '';
    const items = res.items || [];
    const selAllChk = $m('lanLocalSelPage');
    if (selAllChk) {
      selAllChk.checked = items.length > 0 && items.every((it) => localSelectedPaths.has(it.origPath));
    }

    if (!items.length) {
      const em = document.createElement('div');
      em.className = 'lan-empty-box';
      em.textContent = localQuery || localCatFilter
        ? t('当前筛选下没有匹配的音频')
        : t('仓库内暂无音频 · 点右上角「⚙ 规则/添加」或「＋ 加入当前选中」添加声音');
      listEl.appendChild(em);
      updateLocalBatchBtn();
      return;
    }

    const triggerLocalPlay = async (it, rowEl, btnEl) => {
      if (typeof playLocalAudio !== 'function') return;
      localPlayingPath = it.absPath;
      listEl.querySelectorAll('.lan-local-row.playing').forEach((r) => r.classList.remove('playing'));
      listEl.querySelectorAll('.lan-play-btn.playing').forEach((b) => { b.classList.remove('playing'); b.textContent = '▶'; });
      rowEl.classList.add('playing');
      btnEl.classList.add('playing');
      btnEl.textContent = '♫';
      await playLocalAudio(it.absPath, it);
    };

    for (const it of items) {
      const isPlaying = localPlayingPath && localPlayingPath.toLowerCase() === String(it.absPath || '').toLowerCase();
      const row = document.createElement('div');
      row.className = 'lan-remote-row lan-local-row' + (isPlaying ? ' playing' : '');

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = localSelectedPaths.has(it.origPath);
      chk.addEventListener('change', () => {
        if (chk.checked) localSelectedPaths.add(it.origPath);
        else localSelectedPaths.delete(it.origPath);
        if (selAllChk) selAllChk.checked = items.length > 0 && items.every((x) => localSelectedPaths.has(x.origPath));
        updateLocalBatchBtn();
      });

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'lan-play-btn' + (isPlaying ? ' playing' : '');
      playBtn.textContent = isPlaying ? '♫' : '▶';
      playBtn.title = t('在底部波形面板试听');
      playBtn.addEventListener('click', (e) => { e.stopPropagation(); void triggerLocalPlay(it, row, playBtn); });

      const main = document.createElement('div');
      main.className = 'lan-remote-main';
      main.style.cursor = 'pointer';
      main.title = `${it.origPath}\n${t('点击在底部波形试听')}`;
      main.addEventListener('click', () => void triggerLocalPlay(it, row, playBtn));

      const nm = document.createElement('span');
      nm.className = 'lan-remote-name';
      nm.textContent = it.name;
      main.appendChild(nm);

      const sub = document.createElement('span');
      sub.className = 'lan-remote-sub mono';
      const metaBits = [];
      if (it.catStr) metaBits.push(it.catStr);
      if (it.rating > 0) metaBits.push('★'.repeat(it.rating));
      if (it.duration > 0) metaBits.push(fmtDurShort(it.duration));
      if (it.sr > 0) metaBits.push(`${Math.round(it.sr / 1000)}k${it.bits ? '/' + it.bits + 'b' : ''}`);
      metaBits.push(fmtBytes(it.size));
      sub.textContent = metaBits.join(' · ');
      main.appendChild(sub);

      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'btn small ghost danger-txt lan-row-rm';
      rmBtn.textContent = t('移出');
      rmBtn.title = t('仅从本共享音库移出，绝不删除本地原文件');
      rmBtn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const r = await sb.invoke('lan:repo-remove-items', { repoId: activeLocalRepoId, paths: [it.origPath] });
        if (r && r.ok) {
          status = r.status || status;
          localSelectedPaths.delete(it.origPath);
          await loadLocalRepoPage();
          renderSettingsLanPane();
          notifyBadges();
        }
      });

      row.append(chk, playBtn, main, rmBtn);
      listEl.appendChild(row);
    }
    updateLocalBatchBtn();
  }

  function openRepoEditor(repoObj = null, prefillTargets = null) {
    const catSet = new Set(repoObj ? (repoObj.categoryIds || []) : (prefillTargets && prefillTargets.categoryIds) || []);
    const graph = buildCatGraph();
    for (const id of [...catSet]) {
      for (const d of graph.descendantsOf(id)) catSet.add(d);
    }
    const paths = repoObj ? [...(repoObj.itemPaths || [])] : [...((prefillTargets && prefillTargets.itemPaths) || [])];
    editingRepo = {
      id: repoObj ? repoObj.id : '',
      name: repoObj ? repoObj.name : (prefillTargets && prefillTargets.defaultName) || '',
      enabled: repoObj ? (repoObj.enabled !== false) : true,
      pin: repoObj ? (repoObj.pin || '') : '',
      minRating: repoObj ? (Number(repoObj.minRating) || 0) : 0,
      categoryIds: catSet,
      itemPaths: [...new Set(paths.filter(Boolean))],
      excludedPaths: repoObj && Array.isArray(repoObj.excludedPaths) ? [...repoObj.excludedPaths] : [],
      virtualGroups: repoObj && Array.isArray(repoObj.virtualGroups)
        ? repoObj.virtualGroups.map((g) => ({ ...g, itemPaths: [...(g.itemPaths || [])], bakedPaths: { ...(g.bakedPaths || {}) } }))
        : [],
      bakedPaths: repoObj && repoObj.bakedPaths ? { ...repoObj.bakedPaths } : {}
    };
    repoEdQuery = '';
    repoEdFilesExpanded = false;
    repoEdInitializedFold = false;
    repoEdCollapsed.clear();
    repoEdBakedChoice.clear();
    repoEdModListOpen = false;
    for (const [origP] of Object.entries(editingRepo.bakedPaths)) repoEdBakedChoice.set(origP, true);
    $m('lanRepoEdTitle').textContent = editingRepo.id ? `${t('编辑仓库')} · ${editingRepo.name}` : t('新建共享音库');
    $m('lanRepoEdName').value = editingRepo.name;
    $m('lanRepoEdPin').value = editingRepo.pin;
    $m('lanRepoEdMinRating').value = String(editingRepo.minRating || 0);
    $m('lanRepoEdCatSearch').value = '';
    $m('lanRepoEdFilesList').classList.add('hidden');
    $m('lanRepoEdToggleFiles').textContent = t('查看 ▾');

    setRepoSubView('editor');
    if (modal.classList.contains('hidden')) openModal('repos');
    else switchMainTab('repos');
    renderRepoEditorBody();
  }

  function renderRepoEdGroups() {
    const sec = $m('lanRepoEdGroupsSec');
    const list = $m('lanRepoEdGroupsList');
    const badge = $m('lanRepoEdGroupBadge');
    if (!sec || !list || !editingRepo) return;
    const grps = editingRepo.virtualGroups || [];
    sec.classList.toggle('hidden', grps.length === 0);
    if (badge) badge.textContent = `${grps.length} 个`;
    list.textContent = '';
    for (const g of grps) {
      const row = document.createElement('div');
      row.className = 'lan-ed-file-row';
      const nm = document.createElement('input');
      nm.type = 'text';
      nm.className = 'lan-input small';
      nm.value = g.name || '';
      nm.maxLength = 60;
      nm.addEventListener('input', () => { g.name = nm.value; });
      const cnt = document.createElement('span');
      cnt.className = 'lan-tree-cnt mono';
      cnt.textContent = `${(g.itemPaths || []).length} 条`;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'icon-btn tiny';
      rm.textContent = '✕';
      rm.title = t('删除分组');
      rm.addEventListener('click', () => {
        editingRepo.virtualGroups = editingRepo.virtualGroups.filter((x) => x.id !== g.id);
        renderRepoEdGroups();
        updateRepoEdBadges();
      });
      row.append(nm, cnt, rm);
      list.appendChild(row);
    }
  }

  function renderRepoEdModifiedBox() {
    if (!editingRepo) return;
    const modList = detectModifiedItemsFromScope({
      paths: editingRepo.itemPaths,
      categoryIds: [...editingRepo.categoryIds]
    });
    renderModifiedAudioBox({
      container: $m('lanRepoEdModBox'),
      modifiedList: modList,
      choiceMap: repoEdBakedChoice,
      isOpen: repoEdModListOpen,
      setOpen: (v) => { repoEdModListOpen = v; }
    });
  }

  function updateRepoEdBadges() {
    if (!editingRepo) return;
    $m('lanRepoEdCatBadge').textContent = `${editingRepo.categoryIds.size} 个`;
    $m('lanRepoEdFileBadge').textContent = `${editingRepo.itemPaths.length} 条`;
    const graph = buildCatGraph();
    const topCats = [...editingRepo.categoryIds].filter((id) => {
      const c = graph.byId.get(id);
      return !c || !c.parentId || !editingRepo.categoryIds.has(c.parentId);
    });
    const estCatItems = topCats.reduce((s, id) => s + (Number(graph.counts.get(id)) || 0), 0);
    const grpItems = (editingRepo.virtualGroups || []).reduce((s, g) => s + (g.itemPaths || []).length, 0);
    $m('lanRepoEdStats').textContent = `约 ${(estCatItems + editingRepo.itemPaths.length + grpItems).toLocaleString()} 条`;
    renderRepoEdModifiedBox();
  }

  function renderRepoEditorBody() {
    if (!editingRepo) return;
    renderRepoEdGroups();
    renderFoldableCatTree({
      container: $m('lanRepoEdCatTree'),
      selectedSet: editingRepo.categoryIds,
      collapsedSet: repoEdCollapsed,
      query: repoEdQuery,
      initFoldFlag: repoEdInitializedFold,
      setInitFoldFlag: (v) => { repoEdInitializedFold = v; },
      onChange: () => updateRepoEdBadges()
    });
    renderRepoEditorFilesList();
    updateRepoEdBadges();
  }

  function renderRepoEditorFilesList() {
    const list = $m('lanRepoEdFilesList');
    if (!list || !editingRepo) return;
    list.textContent = '';
    if (!editingRepo.itemPaths.length) {
      const em = document.createElement('div');
      em.className = 'lan-empty-inline';
      em.textContent = t('暂无单独加入的音频');
      list.appendChild(em);
      return;
    }
    for (const p of editingRepo.itemPaths) {
      const row = document.createElement('div');
      row.className = 'lan-ed-file-row';
      if (typeof playLocalAudio === 'function') {
        const pb = document.createElement('button');
        pb.type = 'button';
        pb.className = 'lan-play-btn tiny';
        pb.textContent = '▶';
        pb.title = t('试听');
        pb.addEventListener('click', () => void playLocalAudio(p));
        row.appendChild(pb);
      }
      const nm = document.createElement('span');
      nm.className = 'lan-tree-name';
      nm.textContent = baseNameOf(p);
      nm.title = p;
      const rm = document.createElement('button');
      rm.type = 'button';
      rm.className = 'icon-btn tiny';
      rm.textContent = '✕';
      rm.addEventListener('click', () => {
        editingRepo.itemPaths = editingRepo.itemPaths.filter((x) => x !== p);
        renderRepoEditorFilesList();
        updateRepoEdBadges();
      });
      row.append(nm, rm);
      list.appendChild(row);
    }
  }

  function renderRemoteReposList() {
    const grid = $m('lanRemoteRepoGrid');
    const cntEl = $m('lanRemoteRepoCount');
    if (!grid) return;
    if (cntEl) cntEl.textContent = String(remoteRepos.length);
    grid.textContent = '';

    if (!remoteRepos.length) {
      const box = document.createElement('div');
      box.className = 'lan-empty-box';
      box.textContent = t('暂未发现其他设备的共享音库');
      grid.appendChild(box);
      return;
    }

    for (const r of remoteRepos) {
      const card = document.createElement('div');
      card.className = 'lan-repo-card';

      const head = document.createElement('div');
      head.className = 'lan-repo-card-head';
      const title = document.createElement('strong');
      title.textContent = r.displayName;
      head.appendChild(title);
      if (r.locked) {
        const lk = document.createElement('span');
        lk.className = 'lan-lock-tag';
        lk.textContent = '🔒 ' + t('访问码');
        head.appendChild(lk);
      }

      const meta = document.createElement('div');
      meta.className = 'lan-repo-card-meta mono';
      meta.textContent = `${osBadgeText(r.platform)} · ${r.count} 条 · ${fmtBytes(r.totalBytes)}`;

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'btn small accent-soft';
      openBtn.textContent = t('浏览与试听 →');
      openBtn.addEventListener('click', () => { void enterRemoteRepo(r); });

      card.append(head, meta, openBtn);
      grid.appendChild(card);
    }
  }

  function formatRemoteItemSub(it) {
    const parts = [];
    if (it.catStr) parts.push(it.catStr);
    if (Number(it.duration) > 0) parts.push(fmtDurShort(it.duration));
    if (Number(it.sr) > 0) parts.push(`${Math.round(it.sr / 1000)}k`);
    if (Number(it.bits) > 0) parts.push(`${it.bits}b`);
    if (Number(it.ch) > 0) parts.push(`${it.ch}ch`);
    if (Number(it.size) > 0) parts.push(fmtBytes(it.size));
    return parts.join(' · ');
  }

  function formatAuditionSpecs(it) {
    if (!it) return '';
    const parts = [];
    if (Number(it.sr) > 0) parts.push(`${Math.round(it.sr / 1000)}kHz`);
    if (Number(it.bits) > 0) parts.push(`${it.bits}bit`);
    if (Number(it.ch) > 0) parts.push(`${it.ch}ch`);
    if (Number(it.size) > 0) parts.push(fmtBytes(it.size));
    return parts.join(' · ');
  }

  function getRemoteAuditionDuration() {
    const aDur = remoteAuditionAudio && Number.isFinite(remoteAuditionAudio.duration) && remoteAuditionAudio.duration > 0
      ? remoteAuditionAudio.duration : 0;
    const mDur = remoteAuditionItem && Number(remoteAuditionItem.duration) > 0 ? Number(remoteAuditionItem.duration) : 0;
    return aDur || mDur || 0;
  }

  function drawRemoteAuditionWave() {
    const cvs = $m('lanAuditionWave');
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const w = Math.max(120, Math.floor(rect.width || 420));
    const h = Math.max(28, Math.floor(rect.height || 36));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (cvs.width !== Math.floor(w * dpr) || cvs.height !== Math.floor(h * dpr)) {
      cvs.width = Math.floor(w * dpr);
      cvs.height = Math.floor(h * dpr);
    }
    const ctx = cvs.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const dur = getRemoteAuditionDuration();
    const cur = remoteAuditionAudio ? (remoteAuditionAudio.currentTime || 0) : 0;
    const frac = dur > 0 ? Math.max(0, Math.min(1, cur / dur)) : 0;
    const splitX = frac * w;

    const cs = getComputedStyle(document.documentElement);
    const accent = (cs.getPropertyValue('--accent') || '#4ea3ff').trim() || '#4ea3ff';
    const midY = h / 2;

    if (Array.isArray(remoteAuditionPeaks) && remoteAuditionPeaks.length) {
      const bars = remoteAuditionPeaks;
      const n = bars.length;
      const step = w / n;
      const bw = Math.max(1, step - 0.8);
      for (let i = 0; i < n; i++) {
        const amp = Math.max(0.05, Math.min(1, (Number(bars[i]) || 0) / 1000));
        const bh = Math.max(2, amp * (h - 6));
        const x = i * step;
        ctx.fillStyle = accent;
        ctx.globalAlpha = x <= splitX ? 0.95 : 0.32;
        ctx.fillRect(x, midY - bh / 2, bw, bh);
      }
      ctx.globalAlpha = 1;
    } else {
      // Clean fallback progress track while peaks load or for non-PCM stream formats
      ctx.fillStyle = accent;
      ctx.globalAlpha = 0.22;
      ctx.fillRect(0, midY - 2, w, 4);
      ctx.globalAlpha = 0.9;
      ctx.fillRect(0, midY - 2, splitX, 4);
      ctx.globalAlpha = 1;
    }

    if (dur > 0) {
      ctx.fillStyle = '#ffffff';
      ctx.globalAlpha = 0.9;
      ctx.fillRect(Math.min(w - 2, Math.max(0, splitX - 0.75)), 2, 1.5, h - 4);
      ctx.globalAlpha = 1;
    }

    const tm = $m('lanAuditionTime');
    if (tm) {
      tm.textContent = `${fmtDurShort(cur)} / ${dur > 0 ? fmtDurShort(dur) : '—'}`;
    }
  }

  function syncRemoteAuditionButtons() {
    const paused = !remoteAuditionAudio || remoteAuditionAudio.paused;
    const tog = $m('lanAuditionToggle');
    if (tog) tog.textContent = paused ? '▶' : '⏸';
    $m('lanRemoteItemsList')?.querySelectorAll('.lan-play-btn.playing').forEach((b) => {
      b.classList.remove('playing');
      b.textContent = '▶';
    });
    if (remotePlayingToken) {
      const btn = remoteRowBtnByToken.get(remotePlayingToken);
      if (btn) {
        btn.classList.toggle('playing', !paused);
        btn.textContent = paused ? '▶' : '⏸';
      }
    }
  }

  function pumpRemoteAuditionFrame() {
    remoteAuditionRaf = 0;
    if (!remoteAuditionAudio) return;
    drawRemoteAuditionWave();
    if (!remoteAuditionAudio.paused && !remoteAuditionAudio.ended) {
      remoteAuditionRaf = requestAnimationFrame(pumpRemoteAuditionFrame);
    }
  }

  function stopRemoteAudition() {
    remoteAuditionGen++;
    if (remoteAuditionRaf) { cancelAnimationFrame(remoteAuditionRaf); remoteAuditionRaf = 0; }
    const oldAudio = remoteAuditionAudio;
    remoteAuditionAudio = null;
    remotePlayingToken = '';
    remoteAuditionItem = null;
    remoteAuditionPeaks = null;
    if (oldAudio) {
      try {
        oldAudio.pause();
        oldAudio.removeAttribute('src');
        oldAudio.load();
      } catch { /* ignore */ }
    }
    const bar = $m('lanAuditionBar');
    if (bar) bar.classList.add('hidden');
    syncRemoteAuditionButtons();
  }

  function toggleRemoteAuditionPause() {
    if (!remoteAuditionAudio) return;
    if (remoteAuditionAudio.paused) {
      remoteAuditionAudio.play().then(() => {
        syncRemoteAuditionButtons();
        if (!remoteAuditionRaf) remoteAuditionRaf = requestAnimationFrame(pumpRemoteAuditionFrame);
      }).catch(() => {});
    } else {
      remoteAuditionAudio.pause();
      syncRemoteAuditionButtons();
      drawRemoteAuditionWave();
    }
  }

  function playRemoteItem(it, btn) {
    if (remotePlayingToken === it.token && remoteAuditionAudio) {
      toggleRemoteAuditionPause();
      return;
    }
    stopRemoteAudition();
    const myGen = ++remoteAuditionGen;
    const audio = new Audio(it.streamUrl);
    audio.preload = 'metadata';
    remoteAuditionAudio = audio;
    remotePlayingToken = it.token;
    remoteAuditionItem = it;
    remoteAuditionPeaks = Array.isArray(it._peaks) ? it._peaks : null;

    const bar = $m('lanAuditionBar');
    const nm = $m('lanAuditionName');
    const metaEl = $m('lanAuditionMeta');
    if (bar) bar.classList.remove('hidden');
    if (nm) { nm.textContent = it.name; nm.title = it.name; }
    if (metaEl) metaEl.textContent = formatAuditionSpecs(it);
    syncRemoteAuditionButtons();
    drawRemoteAuditionWave();

    audio.addEventListener('loadedmetadata', () => {
      if (myGen !== remoteAuditionGen || remoteAuditionAudio !== audio) return;
      if (Number.isFinite(audio.duration) && audio.duration > 0 && !(Number(it.duration) > 0)) {
        it.duration = audio.duration;
        const subEl = remoteRowSubByToken.get(it.token);
        if (subEl) subEl.textContent = formatRemoteItemSub(it);
      }
      drawRemoteAuditionWave();
    });
    audio.addEventListener('playing', () => {
      if (myGen !== remoteAuditionGen || remoteAuditionAudio !== audio) return;
      syncRemoteAuditionButtons();
      if (!remoteAuditionRaf) remoteAuditionRaf = requestAnimationFrame(pumpRemoteAuditionFrame);
    });
    audio.addEventListener('pause', () => {
      if (myGen !== remoteAuditionGen || remoteAuditionAudio !== audio) return;
      syncRemoteAuditionButtons();
      drawRemoteAuditionWave();
    });
    audio.addEventListener('ended', () => {
      if (myGen !== remoteAuditionGen || remoteAuditionAudio !== audio) return;
      syncRemoteAuditionButtons();
      drawRemoteAuditionWave();
    });
    audio.addEventListener('error', () => {
      if (myGen !== remoteAuditionGen || remoteAuditionAudio !== audio) return;
      stopRemoteAudition();
      toast(t('流式试听失败，可直接勾选下载'));
    });

    // Fetch lightweight host waveform peaks + hydrated metadata in parallel
    if (activeRemoteRepo && !remoteAuditionPeaks) {
      void sb.invoke('lan:repo-peaks', {
        deviceId: activeRemoteRepo.deviceId,
        repoId: activeRemoteRepo.repoId,
        fileToken: it.token,
        token: activeRemoteRepo.token || ''
      }).then((pk) => {
        if (!pk || !pk.ok) return;
        if (Number(pk.size) > 0) it.size = Number(pk.size);
        if (Number(pk.duration) > 0) it.duration = Number(pk.duration);
        if (Number(pk.sr) > 0) it.sr = Number(pk.sr);
        if (Number(pk.ch) > 0) it.ch = Number(pk.ch);
        if (Number(pk.bits) > 0) it.bits = Number(pk.bits);
        if (Array.isArray(pk.peaks) && pk.peaks.length) it._peaks = pk.peaks;
        const subEl = remoteRowSubByToken.get(it.token);
        if (subEl) subEl.textContent = formatRemoteItemSub(it);
        if (myGen !== remoteAuditionGen || remotePlayingToken !== it.token) return;
        if (Array.isArray(pk.peaks) && pk.peaks.length) remoteAuditionPeaks = pk.peaks;
        const mEl = $m('lanAuditionMeta');
        if (mEl) mEl.textContent = formatAuditionSpecs(it);
        drawRemoteAuditionWave();
      }).catch(() => {});
    }

    audio.play().catch((err) => {
      if (myGen !== remoteAuditionGen || remoteAuditionAudio !== audio) return;
      if (err && err.name === 'AbortError') return;
      stopRemoteAudition();
    });
  }

  async function enterRemoteRepo(repo) {
    activeRemoteRepo = { ...repo, token: '' };
    remoteQuery = '';
    remoteCatFilter = '';
    remoteMinRating = 0;
    remoteOffset = 0;
    remoteSelectedTokens.clear();
    remoteSelectedCats.clear();
    $m('lanBrowserQuery').value = '';
    $m('lanBrowserMinRating').value = '0';
    $m('lanBrowserTitle').textContent = repo.displayName;
    const destTxt = remoteDownloadDest || (status && status.inboxDir) || '—';
    $m('lanRemoteDestPath').textContent = destTxt;
    $m('lanRemoteDestPath').title = destTxt;
    setRepoSubView('browser');
    await loadRemoteRepoPage();
  }

  async function loadRemoteRepoPage() {
    if (!activeRemoteRepo) return;
    stopRemoteAudition();
    remoteRowSubByToken.clear();
    remoteRowBtnByToken.clear();
    const res = await sb.invoke('lan:repo-browse', {
      deviceId: activeRemoteRepo.deviceId,
      repoId: activeRemoteRepo.repoId,
      q: remoteQuery,
      catPath: remoteCatFilter,
      minRating: remoteMinRating,
      offset: remoteOffset,
      limit: 100,
      token: activeRemoteRepo.token || ''
    });

    if (res && res.locked) {
      $m('lanRepoPinGate').classList.remove('hidden');
      $m('lanRepoBrowserContent').classList.add('hidden');
      $m('lanRepoPinInput').value = '';
      $m('lanRepoPinInput').focus();
      return;
    }

    $m('lanRepoPinGate').classList.add('hidden');
    $m('lanRepoBrowserContent').classList.remove('hidden');

    if (!res || !res.ok) {
      toast(`${t('读取仓库失败')}：${(res && res.error) || ''}`);
      return;
    }

    remoteBrowseData = res;
    $m('lanBrowserStats').textContent = res.totalBytesAll > 0
      ? `${res.totalAll} 条 · ${fmtBytes(res.totalBytesAll)}`
      : `${res.totalAll} 条`;

    const sel = $m('lanBrowserCatSel');
    const prevVal = remoteCatFilter;
    sel.textContent = '';
    const optAll = document.createElement('option');
    optAll.value = '';
    optAll.textContent = `${t('全部分类')} (${res.totalAll})`;
    sel.appendChild(optAll);
    for (const c of (res.categories || [])) {
      const o = document.createElement('option');
      o.value = c.path;
      o.textContent = `${c.path} (${c.count})`;
      sel.appendChild(o);
    }
    sel.value = prevVal;

    const pageSize = res.limit || 100;
    const totalPages = Math.max(1, Math.ceil((res.total || 0) / pageSize));
    const curPage = Math.floor((res.offset || 0) / pageSize) + 1;
    $m('lanPageInfo').textContent = `${curPage}/${totalPages}`;
    $m('lanPagePrev').disabled = curPage <= 1;
    $m('lanPageNext').disabled = curPage >= totalPages;
    $m('lanBrowserSelCatBtn').disabled = !remoteCatFilter;

    const list = $m('lanRemoteItemsList');
    list.textContent = '';
    const items = res.items || [];
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'lan-empty-box';
      empty.textContent = t('无匹配音频');
      list.appendChild(empty);
      updateRemoteDownloadBtn();
      return;
    }

    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'lan-remote-row';

      const chk = document.createElement('input');
      chk.type = 'checkbox';
      chk.checked = remoteSelectedTokens.has(it.token);
      chk.addEventListener('change', () => {
        if (chk.checked) remoteSelectedTokens.set(it.token, it);
        else remoteSelectedTokens.delete(it.token);
        updateRemoteDownloadBtn();
      });

      const playBtn = document.createElement('button');
      playBtn.type = 'button';
      playBtn.className = 'lan-play-btn';
      playBtn.textContent = '▶';
      playBtn.title = t('在线试听');
      playBtn.addEventListener('click', () => playRemoteItem(it, playBtn));
      remoteRowBtnByToken.set(it.token, playBtn);

      const main = document.createElement('div');
      main.className = 'lan-remote-main';
      const nmRow = document.createElement('div');
      nmRow.className = 'lan-remote-name-row';
      const nm = document.createElement('span');
      nm.className = 'lan-remote-name';
      nm.textContent = it.name;
      nmRow.appendChild(nm);
      if (it.rating > 0) {
        const star = document.createElement('span');
        star.className = 'lan-star-badge mono';
        star.textContent = '★'.repeat(Math.min(5, it.rating));
        nmRow.appendChild(star);
      }
      const sub = document.createElement('div');
      sub.className = 'lan-remote-sub mono';
      sub.textContent = formatRemoteItemSub(it);
      remoteRowSubByToken.set(it.token, sub);
      main.append(nmRow, sub);

      row.append(chk, playBtn, main);
      list.appendChild(row);
    }

    $m('lanBrowserSelPage').checked = items.length > 0 && items.every((it) => remoteSelectedTokens.has(it.token));
    updateRemoteDownloadBtn();
  }

  function updateRemoteDownloadBtn() {
    const btn = $m('lanRemoteDownloadBtn');
    if (!btn) return;
    const fCnt = remoteSelectedTokens.size;
    const cCnt = remoteSelectedCats.size;
    let bytes = 0;
    for (const it of remoteSelectedTokens.values()) bytes += Number(it.size) || 0;
    btn.disabled = fCnt === 0 && cCnt === 0;
    if (cCnt && fCnt) btn.textContent = `⬇ 下载 ${fCnt} 条 + ${cCnt} 分类`;
    else if (cCnt) btn.textContent = `⬇ 下载 ${cCnt} 分类`;
    else if (fCnt) btn.textContent = `⬇ 下载 ${fCnt} 条 (${fmtBytes(bytes)})`;
    else btn.textContent = t('⬇ 下载并入库');
  }

  // ---------------- Tab 3: History ----------------

  function renderHistoryTab() {
    const grid = $m('lanSelfInfoGrid');
    if (grid && status) {
      grid.textContent = '';
      for (const [k, v] of [
        [t('设备名称'), status.deviceName],
        [t('局域网地址'), status.running ? `${status.primaryIp}:${status.httpPort}` : t('已关闭')],
        [t('配对码'), status.pairCode || '—'],
        [t('接收目录'), status.inboxDir || '—']
      ]) {
        const d = document.createElement('div');
        d.className = 'lan-kv';
        const lk = document.createElement('span');
        lk.className = 'muted';
        lk.textContent = k;
        const lv = document.createElement('b');
        lv.textContent = v;
        lv.title = v;
        d.append(lk, lv);
        grid.appendChild(d);
      }
    }

    const list = $m('lanHistoryList');
    if (!list) return;
    const hist = (status && Array.isArray(status.history)) ? status.history : [];
    list.textContent = '';
    if (!hist.length) {
      const empty = document.createElement('div');
      empty.className = 'lan-empty-box';
      empty.textContent = t('暂无记录');
      list.appendChild(empty);
      return;
    }
    for (const h of hist) {
      const row = document.createElement('div');
      row.className = 'lan-hist-row';
      const left = document.createElement('div');
      left.className = 'lan-hist-left';
      const title = document.createElement('strong');
      const dirTag = h.direction === 'send' ? '↑' : (h.direction === 'repo-download' ? '⬇' : '↓');
      title.textContent = `${dirTag} ${h.peerName || ''}${h.bundleName ? ' · ' + h.bundleName : ''}`;
      const sub = document.createElement('span');
      sub.className = 'muted mono';
      sub.textContent = `${fmtTime(h.at)} · ${h.fileCount || 0} 条 · ${fmtBytes(h.totalBytes || 0)}`;
      left.append(title, sub);
      row.appendChild(left);
      if (h.destDir) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'btn small ghost';
        btn.textContent = t('打开');
        btn.addEventListener('click', () => { void sb.invoke('shell:open', h.destDir); });
        row.appendChild(btn);
      }
      list.appendChild(row);
    }
  }

  // ---------------- Incoming Offer Modal ----------------

  function showNextIncomingOffer() {
    if (activeOffer || !pendingOffers.length) {
      notifyBadges();
      return;
    }
    activeOffer = pendingOffers.shift();
    activeOffer.chosenDestDir = activeOffer.defaultDestDir || (status && status.inboxDir) || '';

    $o('lanOfferFrom').textContent = `${activeOffer.sender.deviceName} · ${osBadgeText(activeOffer.sender.platform)} · ${activeOffer.sender.ip || 'LAN'}`;
    const metaEl = $o('lanOfferMeta');
    metaEl.textContent = '';
    const b1 = document.createElement('strong');
    b1.textContent = activeOffer.bundleName || t('音频包');
    const s1 = document.createElement('span');
    s1.className = 'mono muted';
    s1.textContent = `${activeOffer.totalFiles} 条 · ${fmtBytes(activeOffer.totalBytes)}`;
    metaEl.append(b1, s1);

    const prevEl = $o('lanOfferPreview');
    prevEl.textContent = '';
    for (const nm of (activeOffer.previewNames || []).slice(0, 6)) {
      const li = document.createElement('div');
      li.className = 'lan-offer-prev-item mono';
      li.textContent = nm;
      prevEl.appendChild(li);
    }
    if (activeOffer.totalFiles > 6) {
      const more = document.createElement('div');
      more.className = 'muted';
      more.textContent = `… 共 ${activeOffer.totalFiles} 条`;
      prevEl.appendChild(more);
    }

    $o('lanOfferDestPath').textContent = activeOffer.chosenDestDir || '—';
    $o('lanOfferDestPath').title = activeOffer.chosenDestDir || '';
    $o('lanOfferTrustChk').checked = false;
    offerModal.classList.remove('hidden');
    notifyBadges();
  }

  async function finalizeActiveOffer(accept) {
    if (!activeOffer) {
      offerModal.classList.add('hidden');
      return;
    }
    const offer = activeOffer;
    const trust = !!$o('lanOfferTrustChk').checked;
    const destDir = offer.chosenDestDir;
    activeOffer = null;
    offerModal.classList.add('hidden');
    const res = await sb.invoke('lan:offer-respond', {
      offerId: offer.offerId,
      accept,
      destDir,
      trust
    });
    if (accept && res && res.ok) {
      toast(`开始接收「${offer.bundleName || offer.sender.deviceName}」(${offer.totalFiles} 条)`);
    } else if (!accept) {
      toast(t('已拒绝传输'));
    } else if (res && res.error) {
      toast(`${t('接收失败')}：${res.error}`);
    }
    showNextIncomingOffer();
  }

  // ---------------- Settings Tab (Clean & Non-Destructive) ----------------

  function renderSettingsLanPane() {
    const host = document.getElementById('lanSettingsMount');
    if (!host || !status) return;
    host.textContent = '';

    // Card 1: Device Identity & Inbox
    const sec1 = document.createElement('div');
    sec1.className = 'setting';
    sec1.dataset.group = 'lan';

    const lbl1 = document.createElement('label');
    lbl1.textContent = t('本机身份与可见性');
    sec1.appendChild(lbl1);

    const rowName = document.createElement('div');
    rowName.className = 'setting-row wrap';
    const nameIn = document.createElement('input');
    nameIn.type = 'text';
    nameIn.className = 'lan-input';
    nameIn.value = status.deviceName || '';
    nameIn.maxLength = 48;
    nameIn.placeholder = t('设备名称');
    const visSel = document.createElement('select');
    visSel.className = 'inline-select';
    for (const [v, txt] of [
      ['lan', t('局域网可见')],
      ['code_only', t('仅配对码连接')],
      ['off', t('关闭')]
    ]) {
      const o = document.createElement('option');
      o.value = v; o.textContent = txt;
      visSel.appendChild(o);
    }
    visSel.value = status.visibility || 'lan';
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'btn small accent-soft';
    saveBtn.textContent = t('保存');
    saveBtn.addEventListener('click', async () => {
      const r = await sb.invoke('lan:settings-save', {
        deviceName: nameIn.value.trim(),
        visibility: visSel.value
      });
      if (r && r.ok) {
        status = r;
        renderSelfHeader();
        renderSettingsLanPane();
        toast(t('已保存'));
      }
    });
    rowName.append(nameIn, visSel, saveBtn);
    sec1.appendChild(rowName);

    const addrRow = document.createElement('div');
    addrRow.className = 'setting-row wrap';
    addrRow.style.marginTop = '8px';
    const addrSpan = document.createElement('span');
    addrSpan.className = 'mono muted';
    addrSpan.textContent = status.running
      ? `${status.primaryIp}:${status.httpPort}  ·  ${t('配对码')} ${status.pairCode}`
      : t('已关闭');
    const refreshCodeBtn = document.createElement('button');
    refreshCodeBtn.type = 'button';
    refreshCodeBtn.className = 'btn small ghost';
    refreshCodeBtn.textContent = t('刷新码');
    refreshCodeBtn.addEventListener('click', async () => {
      const r = await sb.invoke('lan:settings-save', { refreshPairCode: true });
      if (r && r.ok) { status = r; renderSelfHeader(); renderSettingsLanPane(); }
    });
    addrRow.append(addrSpan, refreshCodeBtn);
    sec1.appendChild(addrRow);

    const inboxRow = document.createElement('div');
    inboxRow.className = 'setting-row wrap';
    inboxRow.style.marginTop = '10px';
    const inboxLbl = document.createElement('span');
    inboxLbl.className = 'muted';
    inboxLbl.textContent = t('默认落盘');
    const inboxVal = document.createElement('code');
    inboxVal.className = 'lan-dest-code';
    inboxVal.textContent = status.inboxDir || '—';
    inboxVal.title = status.inboxDir || '';
    const inboxBtn = document.createElement('button');
    inboxBtn.type = 'button';
    inboxBtn.className = 'btn small';
    inboxBtn.textContent = t('更改…');
    inboxBtn.addEventListener('click', async () => {
      const pick = await sb.invoke('lan:pick-folder', { defaultPath: status.inboxDir });
      if (pick && pick.ok && pick.path) {
        const r = await sb.invoke('lan:settings-save', { inboxDir: pick.path });
        if (r && r.ok) { status = r; remoteDownloadDest = pick.path; renderSettingsLanPane(); toast(t('已更新默认落盘目录')); }
      }
    });
    inboxRow.append(inboxLbl, inboxVal, inboxBtn);
    sec1.appendChild(inboxRow);
    host.appendChild(sec1);

    // Card 2: Local Open Repositories Summary (click opens clean full editor in LAN modal!)
    const sec2 = document.createElement('div');
    sec2.className = 'setting';
    sec2.dataset.group = 'lan';

    const lbl2 = document.createElement('label');
    const lbl2Txt = document.createElement('span');
    lbl2Txt.textContent = t('本机共享音库');
    const newBtn = document.createElement('button');
    newBtn.type = 'button';
    newBtn.className = 'btn small accent-soft';
    newBtn.textContent = t('＋ 新建仓库');
    newBtn.addEventListener('click', () => {
      const sClose = document.getElementById('settingsClose');
      if (sClose) sClose.click();
      openRepoEditor(null);
    });
    lbl2.append(lbl2Txt, newBtn);
    sec2.appendChild(lbl2);

    const repos = status.openRepos || [];
    const listWrap = document.createElement('div');
    listWrap.className = 'lan-my-repos-list';
    if (!repos.length) {
      const em = document.createElement('div');
      em.className = 'muted';
      em.textContent = t('暂无共享音库');
      listWrap.appendChild(em);
    }
    for (const r of repos) {
      const row = document.createElement('div');
      row.className = 'lan-my-repo-row';
      const left = document.createElement('div');
      left.className = 'lan-my-repo-left';
      const nm = document.createElement('strong');
      nm.textContent = `${status.deviceName} · ${r.name}`;
      const sub = document.createElement('span');
      sub.className = 'muted mono';
      sub.textContent = `${r.count || 0} 条 · ${fmtBytes(r.totalBytes || 0)}` + (r.pin ? ` · 🔒 ${r.pin}` : '');
      left.append(nm, sub);

      const ops = document.createElement('div');
      ops.className = 'lan-my-repo-ops';
      const tog = document.createElement('button');
      tog.type = 'button';
      tog.className = 'btn small ' + (r.enabled ? 'accent-soft' : 'ghost');
      tog.textContent = r.enabled ? t('开放中') : t('已暂停');
      tog.addEventListener('click', async () => {
        const res = await sb.invoke('lan:repo-save', { ...r, enabled: !r.enabled });
        if (res && res.ok) { status = res.status; renderMyLocalReposGrid(); renderSettingsLanPane(); notifyBadges(); }
      });
      const ed = document.createElement('button');
      ed.type = 'button';
      ed.className = 'btn small ghost';
      ed.textContent = t('编辑');
      ed.addEventListener('click', () => {
        const sClose = document.getElementById('settingsClose');
        if (sClose) sClose.click();
        openRepoEditor(r);
      });
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn small ghost';
      del.textContent = t('删除');
      del.addEventListener('click', async () => {
        const res = await sb.invoke('lan:repo-delete', r.id);
        if (res && res.ok) { status = res.status; renderMyLocalReposGrid(); renderSettingsLanPane(); notifyBadges(); }
      });
      ops.append(tog, ed, del);
      row.append(left, ops);
      listWrap.appendChild(row);
    }
    sec2.appendChild(listWrap);
    host.appendChild(sec2);

    // Card 3: Trusted Devices (only if any)
    if (status.trustedDevices && status.trustedDevices.length) {
      const sec3 = document.createElement('div');
      sec3.className = 'setting';
      sec3.dataset.group = 'lan';
      const lbl3 = document.createElement('label');
      lbl3.textContent = t('已信任设备');
      sec3.appendChild(lbl3);
      for (const td of status.trustedDevices) {
        const row = document.createElement('div');
        row.className = 'lan-my-repo-row';
        const nm = document.createElement('span');
        nm.textContent = `${td.deviceName} (${osBadgeText(td.platform)})`;
        const rm = document.createElement('button');
        rm.type = 'button';
        rm.className = 'btn small ghost';
        rm.textContent = t('移除');
        rm.addEventListener('click', async () => {
          const r = await sb.invoke('lan:trust-remove', td.deviceId);
          if (r && r.ok) { status = r.status; renderSettingsLanPane(); }
        });
        row.append(nm, rm);
        sec3.appendChild(row);
      }
      host.appendChild(sec3);
    }
  }

  // ---------------- Wire DOM Listeners ----------------

  $m('lanModalClose').addEventListener('click', closeModal);
  modal.addEventListener('click', (e) => { if (e.target === modal) closeModal(); });
  modal.querySelectorAll('.lan-tab').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.dataset.ltab === 'repos' && repoSubView === 'editor' && !editingRepo) setRepoSubView('list');
      switchMainTab(b.dataset.ltab);
    });
  });

  $m('lanJumpSettings').addEventListener('click', () => {
    closeModal();
    if (typeof openSettingsLanTab === 'function') openSettingsLanTab();
  });

  // Tab 1: Send listeners
  $m('lanPickBasket').addEventListener('click', () => {
    const items = typeof getBasketItems === 'function' ? getBasketItems() : [];
    if (!items.length) { toast(t('收集篮为空')); return; }
    staged = {
      mode: 'collection',
      bundleName: $m('lanBundleName').value.trim() || '收集篮合集',
      preserveSubcats: $m('lanPreserveSubcats').checked,
      categoryIds: [],
      paths: items.map((it) => it.path),
      fallbackItems: items,
      summaryLabel: `收集篮合集 · ${items.length} 条`
    };
    if (!$m('lanBundleName').value.trim()) $m('lanBundleName').value = '收集篮合集';
    renderPayloadSummary();
  });

  $m('lanPickSel').addEventListener('click', () => {
    const items = typeof getSelectedItems === 'function' ? getSelectedItems() : [];
    if (!items.length) { toast(t('未选中任何音频')); return; }
    staged = {
      mode: 'files',
      bundleName: $m('lanBundleName').value.trim() || (items.length === 1 ? items[0].name : `${items.length} 条音频`),
      preserveSubcats: $m('lanPreserveSubcats').checked,
      categoryIds: [],
      paths: items.map((it) => it.path),
      fallbackItems: items,
      summaryLabel: `已选 ${items.length} 条音频`
    };
    $m('lanBundleName').value = staged.bundleName;
    renderPayloadSummary();
  });

  $m('lanPickCats').addEventListener('click', () => {
    catPickerOpen = !catPickerOpen;
    $m('lanCatPicker').classList.toggle('hidden', !catPickerOpen);
    if (catPickerOpen) {
      sendPickerSelected.clear();
      const graph = buildCatGraph();
      for (const id of staged.categoryIds) {
        sendPickerSelected.add(id);
        for (const d of graph.descendantsOf(id)) sendPickerSelected.add(d);
      }
      renderSendCategoryTree();
    }
  });
  $m('lanCatPickerSearch').addEventListener('input', renderSendCategoryTree);
  $m('lanSendTreeExpand').addEventListener('click', () => { collapseOrExpandAll(sendPickerCollapsed, false); renderSendCategoryTree(); });
  $m('lanSendTreeFold').addEventListener('click', () => { collapseOrExpandAll(sendPickerCollapsed, true); renderSendCategoryTree(); });
  $m('lanCatPickerApply').addEventListener('click', () => {
    const ids = [...sendPickerSelected];
    if (!ids.length) { toast(t('请勾选至少 1 个分类')); return; }
    const cats = typeof getCategories === 'function' ? getCategories() : [];
    const topIds = ids.filter((id) => {
      const c = cats.find((x) => x.id === id);
      return !c || !c.parentId || !sendPickerSelected.has(c.parentId);
    });
    const firstName = (cats.find((c) => c.id === (topIds[0] || ids[0])) || {}).name || '分类包';
    staged = {
      mode: 'categories',
      bundleName: topIds.length === 1 ? firstName : `${firstName} 等 ${topIds.length} 分类`,
      preserveSubcats: true,
      categoryIds: ids,
      paths: [],
      fallbackItems: [],
      summaryLabel: ''
    };
    $m('lanBundleName').value = staged.bundleName;
    $m('lanPreserveSubcats').checked = true;
    catPickerOpen = false;
    $m('lanCatPicker').classList.add('hidden');
    renderPayloadSummary();
  });

  $m('lanSelectAllPeers').addEventListener('click', () => {
    if (selectedPeerIds.size === peers.length) selectedPeerIds.clear();
    else for (const p of peers) selectedPeerIds.add(p.deviceId);
    renderPeersGrid();
  });

  $m('lanRescanPeers').addEventListener('click', () => {
    void refreshStatusAndPeers(true);
    toast(t('正在扫描…'));
  });

  $m('lanSelfPill').addEventListener('click', () => {
    if (!status || !status.running) return;
    const addr = `${status.primaryIp}:${status.httpPort}`;
    navigator.clipboard?.writeText(addr).then(() => toast(`已复制本机地址：${addr}`)).catch(() => {});
  });

  $m('lanManualConnect').addEventListener('click', async () => {
    const addr = $m('lanManualAddr').value.trim();
    const code = $m('lanManualCode').value.trim();
    if (!addr) { toast(t('请输入对方 IP 或 IP:端口')); return; }
    const r = await sb.invoke('lan:probe-manual', { address: addr, pairCode: code });
    if (r && r.ok && r.peer) {
      selectedPeerIds.add(r.peer.deviceId);
      await refreshStatusAndPeers(false);
      toast(`已连接：${r.peer.deviceName}`);
    } else {
      toast((r && r.error) || t('连接失败'));
    }
  });

  $m('lanSendBtn').addEventListener('click', async () => {
    const peerIds = [...selectedPeerIds];
    if (!peerIds.length) return;
    const bundleName = $m('lanBundleName').value.trim() || staged.bundleName || '音频包';
    const preserveSubcats = !!$m('lanPreserveSubcats').checked;
    const minRating = parseInt($m('lanSendMinRating').value || '0', 10) || 0;
    const btn = $m('lanSendBtn');
    btn.disabled = true;
    try {
      const modList = detectModifiedItemsFromScope({
        paths: staged.paths,
        categoryIds: staged.categoryIds,
        fallbackItems: staged.fallbackItems
      });
      const bakedPaths = await resolveBakedPaths(modList, sendBakedChoice, (cur, tot) => {
        btn.textContent = `${t('烘焙修改版')} ${cur}/${tot}…`;
      });
      const res = await sb.invoke('lan:send', {
        peerIds,
        pairCodeOverride: $m('lanManualCode').value.trim(),
        payload: {
          mode: staged.mode,
          bundleName,
          preserveSubcats,
          minRating,
          categoryIds: staged.categoryIds,
          paths: staged.paths,
          fallbackItems: staged.fallbackItems,
          bakedPaths
        }
      });
      if (res && res.ok) {
        toast(`已发往 ${peerIds.length} 台设备（${res.totalFiles} 条 · ${fmtBytes(res.totalBytes)}）`);
      } else {
        toast(`${t('发送失败')}：${(res && res.error) || ''}`);
      }
    } finally {
      updateSendBtnState();
    }
  });

  // Tab 2: Local Open Repo Owner Browser listeners
  $m('lanLocalBack').addEventListener('click', () => {
    activeLocalRepoId = '';
    setRepoSubView('list');
    renderMyLocalReposGrid();
  });
  let localQueryTimer = 0;
  $m('lanLocalQuery').addEventListener('input', () => {
    clearTimeout(localQueryTimer);
    localQueryTimer = setTimeout(() => {
      localQuery = $m('lanLocalQuery').value.trim();
      localOffset = 0;
      void loadLocalRepoPage();
    }, 200);
  });
  $m('lanLocalCatSel').addEventListener('change', () => {
    localCatFilter = $m('lanLocalCatSel').value;
    localOffset = 0;
    void loadLocalRepoPage();
  });
  $m('lanLocalEditRulesBtn').addEventListener('click', () => {
    const repo = (status && Array.isArray(status.openRepos)) ? status.openRepos.find((r) => r.id === activeLocalRepoId) : null;
    if (!repo) return;
    editorReturnToLocal = true;
    openRepoEditor(repo);
  });
  $m('lanLocalSelPage').addEventListener('change', (e) => {
    const items = (localBrowseData && localBrowseData.items) || [];
    if (e.target.checked) for (const it of items) localSelectedPaths.add(it.origPath);
    else for (const it of items) localSelectedPaths.delete(it.origPath);
    $m('lanLocalItemsList')?.querySelectorAll('input[type="checkbox"]').forEach((c) => { c.checked = e.target.checked; });
    updateLocalBatchBtn();
  });
  $m('lanLocalBatchRemove').addEventListener('click', async () => {
    if (!activeLocalRepoId || !localSelectedPaths.size) return;
    const paths = [...localSelectedPaths];
    const res = await sb.invoke('lan:repo-remove-items', { repoId: activeLocalRepoId, paths });
    if (res && res.ok) {
      status = res.status || status;
      localSelectedPaths.clear();
      toast(`已从仓库移出 ${paths.length} 条音频`);
      await loadLocalRepoPage();
      renderSettingsLanPane();
      notifyBadges();
    }
  });
  $m('lanLocalAddSelected').addEventListener('click', async () => {
    if (!activeLocalRepoId) return;
    const items = typeof getSelectedItems === 'function' ? getSelectedItems() : [];
    if (!items.length) { toast(t('主列表未选中音频')); return; }
    const res = await sb.invoke('lan:repo-add-targets', {
      repoId: activeLocalRepoId,
      itemPaths: items.map((x) => x.path).filter(Boolean)
    });
    if (res && res.ok) {
      status = res.status || status;
      toast(`已加入 ${items.length} 条选中音频`);
      await loadLocalRepoPage();
      renderSettingsLanPane();
      notifyBadges();
    }
  });
  $m('lanLocalPagePrev').addEventListener('click', () => {
    if (localOffset >= 200) { localOffset -= 200; void loadLocalRepoPage(); }
  });
  $m('lanLocalPageNext').addEventListener('click', () => {
    const tot = (localBrowseData && localBrowseData.total) || 0;
    if (localOffset + 200 < tot) { localOffset += 200; void loadLocalRepoPage(); }
  });

  // Tab 2: Local Open Repo Editor listeners
  $m('lanNewLocalRepoBtn').addEventListener('click', () => { editorReturnToLocal = false; openRepoEditor(null); });
  const exitRepoEditor = () => {
    const backId = editorReturnToLocal ? (editingRepo && editingRepo.id) || activeLocalRepoId : '';
    editingRepo = null;
    editorReturnToLocal = false;
    if (backId) void openLocalRepoBrowser(backId);
    else { setRepoSubView('list'); renderMyLocalReposGrid(); }
  };
  $m('lanRepoEdBack').addEventListener('click', exitRepoEditor);
  $m('lanRepoEdCancel').addEventListener('click', exitRepoEditor);
  $m('lanRepoEdName').addEventListener('input', (e) => { if (editingRepo) editingRepo.name = e.target.value; });
  $m('lanRepoEdPin').addEventListener('input', (e) => {
    if (!editingRepo) return;
    const clean = e.target.value.replace(/\D/g, '').slice(0, 6);
    e.target.value = clean;
    editingRepo.pin = clean;
  });
  $m('lanRepoEdCatSearch').addEventListener('input', (e) => {
    repoEdQuery = e.target.value;
    renderRepoEditorBody();
  });
  $m('lanRepoEdExpand').addEventListener('click', () => { collapseOrExpandAll(repoEdCollapsed, false); renderRepoEditorBody(); });
  $m('lanRepoEdFold').addEventListener('click', () => { collapseOrExpandAll(repoEdCollapsed, true); renderRepoEditorBody(); });
  $m('lanRepoEdClearCats').addEventListener('click', () => { if (!editingRepo) return; editingRepo.categoryIds.clear(); renderRepoEditorBody(); });
  $m('lanRepoEdAddSel').addEventListener('click', () => {
    if (!editingRepo) return;
    const items = typeof getSelectedItems === 'function' ? getSelectedItems() : [];
    if (!items.length) { toast(t('主列表未选中音频')); return; }
    const s = new Set(editingRepo.itemPaths);
    for (const it of items) if (it && it.path) s.add(it.path);
    editingRepo.itemPaths = [...s];
    renderRepoEditorFilesList();
    updateRepoEdBadges();
    toast(`已加入 ${items.length} 条选中音频`);
  });
  $m('lanRepoEdAddBasket').addEventListener('click', () => {
    if (!editingRepo) return;
    const items = typeof getBasketItems === 'function' ? getBasketItems() : [];
    if (!items.length) { toast(t('收集篮为空')); return; }
    const s = new Set(editingRepo.itemPaths);
    for (const it of items) if (it && it.path) s.add(it.path);
    editingRepo.itemPaths = [...s];
    renderRepoEditorFilesList();
    updateRepoEdBadges();
    toast(`已加入收集篮 ${items.length} 条音频`);
  });
  $m('lanRepoEdToggleFiles').addEventListener('click', () => {
    repoEdFilesExpanded = !repoEdFilesExpanded;
    $m('lanRepoEdFilesList').classList.toggle('hidden', !repoEdFilesExpanded);
    $m('lanRepoEdToggleFiles').textContent = repoEdFilesExpanded ? t('收起 ▴') : t('查看 ▾');
  });
  $m('lanRepoEdClearFiles').addEventListener('click', () => {
    if (!editingRepo) return;
    editingRepo.itemPaths = [];
    renderRepoEditorFilesList();
    updateRepoEdBadges();
  });
  $m('lanRepoEdMinRating').addEventListener('change', (e) => {
    if (editingRepo) editingRepo.minRating = parseInt(e.target.value || '0', 10) || 0;
  });
  $m('lanRepoEdSave').addEventListener('click', async () => {
    if (!editingRepo) return;
    const saveBtn = $m('lanRepoEdSave');
    saveBtn.disabled = true;
    try {
      const modList = detectModifiedItemsFromScope({
        paths: editingRepo.itemPaths,
        categoryIds: [...editingRepo.categoryIds]
      });
      const newlyBaked = await resolveBakedPaths(modList, repoEdBakedChoice, (cur, tot) => {
        saveBtn.textContent = `${t('烘焙修改版')} ${cur}/${tot}…`;
      });
      const mergedBaked = { ...(editingRepo.bakedPaths || {}) };
      for (const m of modList) {
        if (repoEdBakedChoice.get(m.path) === false) delete mergedBaked[m.path];
      }
      Object.assign(mergedBaked, newlyBaked);

      const finalName = editingRepo.name.trim() || generateDefaultRepoName(editingRepo.categoryIds, editingRepo.itemPaths);
      const res = await sb.invoke('lan:repo-save', {
        id: editingRepo.id || undefined,
        name: finalName,
        enabled: editingRepo.enabled !== false,
        pin: editingRepo.pin,
        minRating: editingRepo.minRating || 0,
        categoryIds: [...editingRepo.categoryIds],
        itemPaths: editingRepo.itemPaths,
        excludedPaths: editingRepo.excludedPaths || [],
        virtualGroups: editingRepo.virtualGroups || [],
        bakedPaths: mergedBaked
      });
      if (res && res.ok) {
        status = res.status || status;
        const savedId = (res.repo && res.repo.id) || editingRepo.id;
        const goLocal = editorReturnToLocal && savedId;
        editingRepo = null;
        editorReturnToLocal = false;
        renderSelfHeader();
        renderSettingsLanPane();
        notifyBadges();
        if (goLocal) {
          await openLocalRepoBrowser(savedId);
        } else {
          setRepoSubView('list');
          renderMyLocalReposGrid();
        }
        toast(`✓ 共享音库「${finalName}」已生效`);
      } else {
        toast((res && res.error) || t('保存失败'));
      }
    } finally {
      saveBtn.disabled = false;
      saveBtn.textContent = t('✓ 保存并开放');
    }
  });

  // Tab 2: Remote Repo Browser listeners
  $m('lanRefreshRepos').addEventListener('click', () => void refreshStatusAndPeers(true));
  $m('lanBrowserBack').addEventListener('click', () => {
    activeRemoteRepo = null;
    setRepoSubView('list');
  });
  $m('lanRepoPinSubmit').addEventListener('click', async () => {
    if (!activeRemoteRepo) return;
    const pin = $m('lanRepoPinInput').value.trim();
    const r = await sb.invoke('lan:repo-auth', {
      deviceId: activeRemoteRepo.deviceId,
      repoId: activeRemoteRepo.repoId,
      pin
    });
    if (r && r.ok && r.token) {
      activeRemoteRepo.token = r.token;
      await loadRemoteRepoPage();
    } else {
      toast((r && r.error) || t('访问码错误'));
    }
  });
  let browseQueryTimer = 0;
  $m('lanBrowserQuery').addEventListener('input', () => {
    clearTimeout(browseQueryTimer);
    browseQueryTimer = setTimeout(() => {
      remoteQuery = $m('lanBrowserQuery').value.trim();
      remoteOffset = 0;
      void loadRemoteRepoPage();
    }, 240);
  });
  $m('lanBrowserCatSel').addEventListener('change', () => {
    remoteCatFilter = $m('lanBrowserCatSel').value;
    remoteOffset = 0;
    void loadRemoteRepoPage();
  });
  $m('lanBrowserMinRating').addEventListener('change', () => {
    remoteMinRating = parseInt($m('lanBrowserMinRating').value || '0', 10) || 0;
    remoteOffset = 0;
    void loadRemoteRepoPage();
  });
  $m('lanBrowserSelPage').addEventListener('change', (e) => {
    const items = (remoteBrowseData && remoteBrowseData.items) || [];
    if (e.target.checked) for (const it of items) remoteSelectedTokens.set(it.token, it);
    else for (const it of items) remoteSelectedTokens.delete(it.token);
    void loadRemoteRepoPage();
  });
  $m('lanBrowserSelCatBtn').addEventListener('click', () => {
    if (!remoteCatFilter) return;
    remoteSelectedCats.add(remoteCatFilter);
    updateRemoteDownloadBtn();
    toast(`已选分类「${remoteCatFilter}」`);
  });
  $m('lanBrowserClearSel').addEventListener('click', () => {
    remoteSelectedTokens.clear();
    remoteSelectedCats.clear();
    void loadRemoteRepoPage();
  });
  $m('lanAuditionToggle').addEventListener('click', toggleRemoteAuditionPause);
  $m('lanAuditionStop').addEventListener('click', stopRemoteAudition);
  $m('lanAuditionWave').addEventListener('click', (e) => {
    const dur = getRemoteAuditionDuration();
    if (!remoteAuditionAudio || dur <= 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    try { remoteAuditionAudio.currentTime = frac * dur; } catch { /* ignore */ }
    drawRemoteAuditionWave();
  });
  $m('lanPagePrev').addEventListener('click', () => { remoteOffset = Math.max(0, remoteOffset - 100); void loadRemoteRepoPage(); });
  $m('lanPageNext').addEventListener('click', () => { remoteOffset += 100; void loadRemoteRepoPage(); });
  $m('lanRemotePickDest').addEventListener('click', async () => {
    const r = await sb.invoke('lan:pick-folder', { defaultPath: remoteDownloadDest || (status && status.inboxDir) });
    if (r && r.ok && r.path) {
      remoteDownloadDest = r.path;
      $m('lanRemoteDestPath').textContent = r.path;
      $m('lanRemoteDestPath').title = r.path;
    }
  });
  $m('lanRemoteDownloadBtn').addEventListener('click', async () => {
    if (!activeRemoteRepo) return;
    const items = [...remoteSelectedTokens.values()];
    const catPaths = [...remoteSelectedCats];
    if (!items.length && !catPaths.length) return;
    const res = await sb.invoke('lan:repo-download', {
      deviceId: activeRemoteRepo.deviceId,
      repoId: activeRemoteRepo.repoId,
      repoName: activeRemoteRepo.repoName,
      items,
      catPaths,
      destDir: remoteDownloadDest || (status && status.inboxDir),
      token: activeRemoteRepo.token || '',
      preserveSubcats: !!$m('lanRemotePreserveSub').checked
    });
    if (res && res.ok) {
      toast(`开始下载 ${res.totalFiles} 条音频`);
      remoteSelectedTokens.clear();
      remoteSelectedCats.clear();
      updateRemoteDownloadBtn();
      switchMainTab('send');
    } else {
      toast(`${t('下载失败')}：${(res && res.error) || ''}`);
    }
  });

  // Tab 3: Copy address
  $m('lanCopyAddrBtn').addEventListener('click', () => {
    if (!status) return;
    const txt = `${status.primaryIp}:${status.httpPort} (${status.pairCode})`;
    try { navigator.clipboard.writeText(txt); } catch { /* ignore */ }
    toast(`已复制：${txt}`);
  });

  function closeAddRepoModal() {
    addRepoCtx = null;
    addRepoModal.classList.add('hidden');
  }
  function openAddToRepoDialog({ mode = 'add', repoId = '', repoName = '', items = [], defaultGroupName = '' }) {
    const cleanItems = (items || []).filter((it) => it && it.path);
    if (!cleanItems.length) { toast(t('没有可加入的音频')); return; }
    const modList = detectModifiedItemsFromScope({ fallbackItems: cleanItems });
    addRepoCtx = {
      mode,
      repoId,
      repoName,
      items: cleanItems,
      modList,
      bakedChoice: new Map(),
      modOpen: false
    };
    $a('lanAddRepoTitle').textContent = mode === 'create' ? t('新建共享音库') : `${t('加入仓库')} · ${repoName}`;
    $a('lanAddRepoSub').textContent = `${cleanItems.length} 条音频` + (modList.length ? ` · ${modList.length} 条已修改` : '');
    $a('lanAddNameLbl').textContent = mode === 'create' ? t('仓库名称') : t('仓内新建分类名');
    $a('lanAddGroupName').placeholder = mode === 'create' ? t('留空自动命名') : t('留空按当前时间自动命名');
    $a('lanAddGroupName').value = defaultGroupName || '';
    $a('lanAddCreateGroupRow').classList.toggle('hidden', mode === 'create');
    $a('lanAddCreateGroupChk').checked = true;
    renderModifiedAudioBox({
      container: $a('lanAddModBox'),
      modifiedList: modList,
      choiceMap: addRepoCtx.bakedChoice,
      isOpen: false,
      setOpen: (v) => { if (addRepoCtx) addRepoCtx.modOpen = v; }
    });
    addRepoModal.classList.remove('hidden');
    setTimeout(() => $a('lanAddGroupName').focus(), 20);
  }

  $a('lanAddRepoClose').addEventListener('click', closeAddRepoModal);
  $a('lanAddRepoCancel').addEventListener('click', closeAddRepoModal);
  addRepoModal.addEventListener('click', (e) => { if (e.target === addRepoModal) closeAddRepoModal(); });
  $a('lanAddRepoConfirm').addEventListener('click', async () => {
    if (!addRepoCtx) return;
    const ctx = addRepoCtx;
    const btn = $a('lanAddRepoConfirm');
    btn.disabled = true;
    try {
      const bakedPaths = await resolveBakedPaths(ctx.modList, ctx.bakedChoice, (cur, tot) => {
        btn.textContent = `${t('烘焙修改版')} ${cur}/${tot}…`;
      });
      const inputName = $a('lanAddGroupName').value.trim();
      if (ctx.mode === 'create') {
        const finalName = inputName || generateDefaultRepoName(new Set(), ctx.items.map((x) => x.path));
        const res = await sb.invoke('lan:repo-save', {
          name: finalName,
          enabled: true,
          pin: '',
          categoryIds: [],
          itemPaths: ctx.items.map((x) => x.path),
          bakedPaths
        });
        if (res && res.ok) {
          status = res.status || status;
          renderSelfHeader();
          if (repoSubView === 'list') renderMyLocalReposGrid();
          renderSettingsLanPane();
          notifyBadges();
          closeAddRepoModal();
          toast(`✓ 已共享音库「${finalName}」(${ctx.items.length} 条)`, {
            ms: 7000,
            action: { label: t('查看仓库'), run: () => { setRepoSubView('list'); openModal('repos'); } }
          });
        } else {
          toast((res && res.error) || t('创建失败'));
        }
      } else {
        const createGroup = !!$a('lanAddCreateGroupChk').checked;
        const r = await sb.invoke('lan:repo-add-targets', {
          repoId: ctx.repoId,
          itemPaths: ctx.items.map((x) => x.path),
          createGroup,
          groupName: inputName,
          bakedPaths
        });
        if (r && r.ok) {
          status = r.status || status;
          renderSelfHeader();
          if (repoSubView === 'list') renderMyLocalReposGrid();
          renderSettingsLanPane();
          notifyBadges();
          closeAddRepoModal();
          toast(`✓ 已加入「${ctx.repoName}」(${ctx.items.length} 条)`, {
            ms: 6000,
            action: { label: t('查看仓库'), run: () => { setRepoSubView('list'); openModal('repos'); } }
          });
        } else {
          toast((r && r.error) || t('加入失败'));
        }
      }
    } finally {
      btn.disabled = false;
      btn.textContent = t('✓ 确认');
    }
  });

  // Incoming Offer listeners
  $o('lanOfferPickDest').addEventListener('click', async () => {
    if (!activeOffer) return;
    const r = await sb.invoke('lan:pick-folder', { defaultPath: activeOffer.chosenDestDir });
    if (r && r.ok && r.path) {
      activeOffer.chosenDestDir = r.path;
      $o('lanOfferDestPath').textContent = r.path;
      $o('lanOfferDestPath').title = r.path;
    }
  });
  $o('lanOfferReject').addEventListener('click', () => void finalizeActiveOffer(false));
  $o('lanOfferAccept').addEventListener('click', () => void finalizeActiveOffer(true));

  // ---------------- Subscribe Main Events ----------------

  sb.on('lan:status-changed', (st) => {
    status = st;
    if (!remoteDownloadDest && st && st.inboxDir) remoteDownloadDest = st.inboxDir;
    renderSelfHeader();
    if (repoSubView === 'list' && !renamingRepoId) renderMyLocalReposGrid();
    renderSettingsLanPane();
    notifyBadges();
  });

  sb.on('lan:peers-changed', (ev) => {
    peers = Array.isArray(ev && ev.peers) ? ev.peers : [];
    remoteRepos = Array.isArray(ev && ev.openRepos) ? ev.openRepos : [];
    if (selectedPeerIds.size === 0 && peers.length === 1) selectedPeerIds.add(peers[0].deviceId);
    renderPeersGrid();
    renderRemoteReposList();
    notifyBadges();
  });

  sb.on('lan:incoming-offer', (offer) => {
    pendingOffers.push(offer);
    showNextIncomingOffer();
  });

  sb.on('lan:transfer-progress', (job) => {
    if (!job || !job.jobId) return;
    activeJobs.set(job.jobId, job);
    renderActiveJobs();
    if (job.status === 'done' && job.direction === 'send') {
      toast(`✓ 已发送至 ${job.peerName}（${job.doneFiles} 条）`);
    } else if (job.status === 'rejected') {
      toast(`${job.peerName} 拒绝了接收`);
    } else if (job.status === 'error') {
      toast(`发送失败：${job.error || ''}`);
    }
  });

  sb.on('lan:receive-complete', (summary) => {
    if (typeof onReceiveComplete === 'function') void onReceiveComplete(summary);
  });

  sb.on('lan:history-changed', (ev) => {
    if (status && ev && Array.isArray(ev.history)) {
      status.history = ev.history;
      if (currentTab === 'history') renderHistoryTab();
    }
  });

  void refreshStatusAndPeers(false);

  return {
    openModal,
    closeModal: () => {
      if (!offerModal.classList.contains('hidden')) {
        void finalizeActiveOffer(false);
        return;
      }
      if (!addRepoModal.classList.contains('hidden')) {
        closeAddRepoModal();
        return;
      }
      closeModal();
    },
    isOpen: () => !modal.classList.contains('hidden') || !addRepoModal.classList.contains('hidden') || !offerModal.classList.contains('hidden'),
    openSendWithPayload,
    openAddToRepoDialog,
    async createOrPromptOpenRepo({ name = '', items = [] } = {}) {
      const clean = (items || []).filter((x) => x && x.path);
      if (!clean.length) return;
      const modList = detectModifiedItemsFromScope({ fallbackItems: clean });
      if (modList.length > 0) {
        openAddToRepoDialog({ mode: 'create', items: clean, defaultGroupName: name });
        return;
      }
      await quickCreateOpenRepoImpl({ name, itemPaths: clean.map((x) => x.path) });
    },
    openRemoteRepos: () => { setRepoSubView('list'); openModal('repos'); },
    refreshSettingsPane: () => void refreshStatusAndPeers(false),
    getLocalOpenRepos: () => (status && Array.isArray(status.openRepos) ? status.openRepos : []),
    getPeers: () => peers.slice(),
    async quickAddToOpenRepo(repoId, targets) {
      const r = await sb.invoke('lan:repo-add-targets', { repoId, ...targets });
      if (r && r.ok) {
        status = r.status || status;
        renderSelfHeader();
        if (repoSubView === 'list') renderMyLocalReposGrid();
        renderSettingsLanPane();
        notifyBadges();
        toast(`✓ 已加入仓库「${r.repo && r.repo.name || ''}」`);
        return { ok: true, repo: r.repo };
      } else {
        toast((r && r.error) || t('加入失败'));
        return { ok: false, error: (r && r.error) || t('加入失败') };
      }
    },
    quickCreateOpenRepo: quickCreateOpenRepoImpl,
    startNewRepoWithTargets(targets) {
      openRepoEditor(null, targets);
    }
  };

  async function quickCreateOpenRepoImpl({ name = '', categoryIds = [], itemPaths = [], minRating = 0, pin = '', bakedPaths = null, silent = false } = {}) {
    const catSet = new Set(categoryIds || []);
    let finalName = String(name || '').trim() || generateDefaultRepoName(catSet, itemPaths);
    const existing = new Set(((status && status.openRepos) || []).map((r) => String(r.name || '').toLowerCase()));
    if (existing.has(finalName.toLowerCase())) {
      let n = 2;
      while (existing.has(`${finalName} (${n})`.toLowerCase())) n++;
      finalName = `${finalName} (${n})`;
    }
    const payload = {
      name: finalName,
      enabled: true,
      pin: String(pin || '').trim(),
      minRating: Math.max(0, Math.min(5, Number(minRating) || 0)),
      categoryIds: [...catSet],
      itemPaths: [...new Set((itemPaths || []).filter(Boolean))]
    };
    if (bakedPaths && typeof bakedPaths === 'object') payload.bakedPaths = bakedPaths;
    const res = await sb.invoke('lan:repo-save', payload);
    if (res && res.ok) {
      status = res.status || status;
      renderSelfHeader();
      if (repoSubView === 'list') renderMyLocalReposGrid();
      renderSettingsLanPane();
      notifyBadges();
      if (!silent) {
        toast(`✓ 已共享音库「${finalName}」(${(itemPaths || []).length} 条)`, {
          ms: 7000,
          action: {
            label: t('查看仓库'),
            run: () => { setRepoSubView('list'); openModal('repos'); }
          }
        });
      }
      return { ok: true, repo: res.repo, name: finalName };
    }
    if (!silent) toast((res && res.error) || t('创建共享音库失败'));
    return { ok: false, error: (res && res.error) || t('创建共享音库失败') };
  }
}
