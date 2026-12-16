'use strict';

/* ==========================================================================
   import-manager.js — 2.1.5 分阶段非阻塞大库导入管线 + 可拖动圆环进度球
   - 默认以 42×42 圆环进度球悬浮于右上区（绝不挡波形）
   - 鼠标移上显示实时详情气泡，点击展开完整控制面板（暂停/继续/重试/日志/取消）
   - 圆环与展开面板均支持自由拖动并记忆位置
   - 原生支持流式文件夹层级子分类树（主文件夹 → 子文件夹 → 子子文件夹）
   ========================================================================== */

const RING_CIRC = 2 * Math.PI * 17; // r=17 -> 106.814
const POS_KEY = 'sbImportFloatPosV4';

export function createImportManager({ sb, state, addFilesChunk, probeItem, probeBatch, flushView, flushDbChunk, isPlaybackBusy, onProgressUi, onImportStateChange, onImportStart, onImportComplete, toolbox, toast }) {
  const root = ensureDom();
  let active = null;
  let interruptedSession = null;
  let alwaysVisible = toolbox && typeof toolbox.isAlwaysVisible === 'function' ? !!toolbox.isAlwaysVisible() : true;
  let seq = 0;
  let expanded = false;
  let dockRaf = 0;
  let dockTimer = 0;
  let lastDockPaint = 0;
  let lastViewFlush = 0;
  let lastSessionSave = 0;
  let viewFlushTimer = 0;
  let dbFlushTimer = 0;
  let probeDelayTimer = 0;

  const t = (s) => (toolbox && typeof toolbox.tr === 'function' ? toolbox.tr(s) : s);

  function ensureDom() {
    let el = document.getElementById('importDock');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'importDock';
    el.className = 'import-float';
    el.dataset.state = 'idle';
    el.innerHTML = [
      '<button type="button" class="imp-orb" id="impOrb" aria-label="快捷悬浮球与导入进度">',
      '  <svg class="imp-ring" viewBox="0 0 42 42" aria-hidden="true">',
      '    <circle class="imp-ring-bg" cx="21" cy="21" r="17"/>',
      `    <circle class="imp-ring-fg" id="impRingFg" cx="21" cy="21" r="17" stroke-dasharray="${RING_CIRC.toFixed(2)}" stroke-dashoffset="${RING_CIRC.toFixed(2)}"/>`,
      '  </svg>',
      '  <span class="imp-orb-txt mono" id="impOrbTxt">✦</span>',
      '  <span class="imp-orb-dot hidden" id="impOrbDot" aria-hidden="true">!</span>',
      '</button>',
      '<div class="imp-hover-tip" id="impHoverTip" aria-hidden="true">',
      '  <div class="imp-tip-head"><span id="impTipStage">快捷工具箱</span><b class="mono" id="impTipPct"></b></div>',
      '  <div class="imp-tip-stats mono" id="impTipStats">备份 · 清缓存 · 快捷效果器与导入续传</div>',
      '  <div class="imp-tip-hint">点击展开工具箱 · 按住拖动位置</div>',
      '</div>',
      '<div class="imp-card hidden" id="impCard">',
      '  <div class="imp-head" id="impDragBar" title="按住此处拖动悬浮面板">',
      '    <span class="imp-grip" aria-hidden="true">⋮⋮</span>',
      '    <span class="imp-stage" id="impStage">快捷工具箱</span>',
      '    <span class="imp-pct mono" id="impPct"></span>',
      '    <div class="imp-ops">',
      '      <button type="button" class="imp-btn" id="impPause" style="display:none" title="暂停 / 继续">暂停</button>',
      '      <button type="button" class="imp-btn resume" id="impResume" style="display:none" title="继续导入剩余文件（已入库音频自动跳过不重复）">继续导入</button>',
      '      <button type="button" class="imp-btn" id="impRetry" style="display:none" title="重试失败条目">重试</button>',
      '      <button type="button" class="imp-btn" id="impLogBtn" style="display:none" title="查看详细日志">日志</button>',
      '      <button type="button" class="imp-btn danger" id="impCancel" style="display:none" title="取消导入（取消后仍可点继续导入）">取消</button>',
      '      <button type="button" class="imp-btn" id="impMinBtn" title="收起为悬浮球">◯</button>',
      '      <button type="button" class="imp-btn" id="impClose" style="display:none" title="清除已完成记录">✕</button>',
      '    </div>',
      '  </div>',
      '  <div class="imp-prog-wrap hidden" id="impProgWrap">',
      '    <div class="imp-bar"><div class="imp-fill" id="impFill"></div></div>',
      '    <div class="imp-stats mono" id="impStats">等待开始…</div>',
      '    <pre class="imp-log hidden" id="impLog"></pre>',
      '  </div>',
      '  <div class="orb-recover hidden" id="orbRecover">',
      '    <div class="orb-recover-msg">',
      '      <strong id="orbRecoverTitle">检测到上次导入意外中断</strong>',
      '      <span class="mono" id="orbRecoverSub"></span>',
      '    </div>',
      '    <div class="orb-recover-ops">',
      '      <button type="button" class="imp-btn resume" id="orbRecoverResume">继续导入</button>',
      '      <button type="button" class="imp-btn" id="orbRecoverDiscard">忽略</button>',
      '    </div>',
      '  </div>',
      '  <div class="orb-toolbox" id="orbToolbox">',
      '    <div class="orb-sec-head"><span>便携音频修改</span><span class="orb-cur-name mono" id="orbCurTrack">未选择音频</span></div>',
      '    <div class="orb-fx-row">',
      '      <select class="orb-fx-sel" id="orbFxPreset" aria-label="快捷切换效果器预设"></select>',
      '      <button type="button" class="imp-btn" id="orbFxBypass" title="旁通 / 启用效果器">旁通</button>',
      '      <button type="button" class="imp-btn" id="orbFxOpen" title="打开效果器面板">效果器</button>',
      '    </div>',
      '    <div class="orb-chips-row">',
      '      <button type="button" class="orb-chip" id="orbSkipSilence">去静音</button>',
      '      <button type="button" class="orb-chip" id="orbFadeCycle">淡入淡出</button>',
      '      <button type="button" class="orb-chip" id="orbPitchBtn">变调</button>',
      '    </div>',
      '    <div class="orb-sec-head"><span>高频维护与防卡顿</span><span class="mono" id="orbLibMeta"></span></div>',
      '    <div class="orb-util-grid">',
      '      <button type="button" class="orb-util" id="orbImportBtn"><b>＋ 导入目录</b><span>流式扫描建树</span></button>',
      '      <button type="button" class="orb-util" id="orbBackupBtn"><b>立即备份</b><span>保存素材库快照</span></button>',
      '      <button type="button" class="orb-util" id="orbCacheBtn"><b>清空缓存</b><span class="mono" id="orbCacheMeta">—</span></button>',
      '      <button type="button" class="orb-util" id="orbSpectralBtn"><b>后台听感</b><span class="mono" id="orbSpectralMeta">—</span></button>',
      '    </div>',
      '    <div class="orb-foot-row">',
      '      <button type="button" class="orb-chip" id="orbLowSpecBtn">低配保护：标准</button>',
      '    </div>',
      '  </div>',
      '</div>'
    ].join('\n');
    document.body.appendChild(el);
    return el;
  }

  const ui = {
    orb: root.querySelector('#impOrb'),
    ringFg: root.querySelector('#impRingFg'),
    orbTxt: root.querySelector('#impOrbTxt'),
    orbDot: root.querySelector('#impOrbDot'),
    tipStage: root.querySelector('#impTipStage'),
    tipPct: root.querySelector('#impTipPct'),
    tipStats: root.querySelector('#impTipStats'),
    card: root.querySelector('#impCard'),
    dragBar: root.querySelector('#impDragBar'),
    stage: root.querySelector('#impStage'),
    pct: root.querySelector('#impPct'),
    progWrap: root.querySelector('#impProgWrap'),
    fill: root.querySelector('#impFill'),
    stats: root.querySelector('#impStats'),
    pause: root.querySelector('#impPause'),
    resume: root.querySelector('#impResume'),
    retry: root.querySelector('#impRetry'),
    logBtn: root.querySelector('#impLogBtn'),
    cancel: root.querySelector('#impCancel'),
    minBtn: root.querySelector('#impMinBtn'),
    close: root.querySelector('#impClose'),
    log: root.querySelector('#impLog'),
    recover: root.querySelector('#orbRecover'),
    recoverSub: root.querySelector('#orbRecoverSub'),
    recoverResume: root.querySelector('#orbRecoverResume'),
    recoverDiscard: root.querySelector('#orbRecoverDiscard'),
    toolbox: root.querySelector('#orbToolbox'),
    curTrack: root.querySelector('#orbCurTrack'),
    fxPreset: root.querySelector('#orbFxPreset'),
    fxBypass: root.querySelector('#orbFxBypass'),
    fxOpen: root.querySelector('#orbFxOpen'),
    skipSilence: root.querySelector('#orbSkipSilence'),
    fadeCycle: root.querySelector('#orbFadeCycle'),
    pitchBtn: root.querySelector('#orbPitchBtn'),
    libMeta: root.querySelector('#orbLibMeta'),
    importBtn: root.querySelector('#orbImportBtn'),
    backupBtn: root.querySelector('#orbBackupBtn'),
    cacheBtn: root.querySelector('#orbCacheBtn'),
    cacheMeta: root.querySelector('#orbCacheMeta'),
    spectralBtn: root.querySelector('#orbSpectralBtn'),
    spectralMeta: root.querySelector('#orbSpectralMeta'),
    lowSpecBtn: root.querySelector('#orbLowSpecBtn')
  };

  function safeWaveCeiling() {
    const waveEl = document.getElementById('wavePanel');
    if (waveEl) {
      const wr = waveEl.getBoundingClientRect();
      if (wr.height > 24 && wr.top > 110) return Math.round(wr.top);
    }
    return window.innerHeight - 10;
  }

  function clampPos(left, top) {
    const r = root.getBoundingClientRect();
    const w = Math.max(44, r.width || (expanded ? 390 : 44));
    const h = Math.max(44, r.height || (expanded ? 220 : 44));
    const ceil = safeWaveCeiling();
    const maxTop = Math.max(46, Math.min(window.innerHeight - h - 10, ceil - h - 10));
    return {
      left: Math.max(8, Math.min(window.innerWidth - w - 8, Math.round(left))),
      top: Math.max(46, Math.min(maxTop, Math.round(top)))
    };
  }

  function syncTipSide() {
    const r = root.getBoundingClientRect();
    const cx = r.left + (r.width || 44) / 2;
    root.classList.toggle('tip-right', cx < window.innerWidth * 0.5);
  }

  function placeAtSidebarDefault() {
    if (root.classList.contains('custom-pos')) { syncTipSide(); return; }
    // 3.5.0 默认停靠在主列表右下角（避开行号 # 与滚动条），展开工具箱严格向上生长，绝不遮挡波形台
    const listEl = document.querySelector('.list-body') || document.querySelector('.content');
    const waveTop = safeWaveCeiling();
    const r = root.getBoundingClientRect();
    const w = Math.max(44, r.width || (expanded ? 390 : 44));
    const h = Math.max(44, r.height || (expanded ? 220 : 44));
    let left = Math.round(window.innerWidth - w - 22);
    let top = Math.max(54, Math.round(waveTop - h - 12));
    if (listEl) {
      const lr = listEl.getBoundingClientRect();
      if (lr.width > 120 && lr.height > 70) {
        left = Math.round(lr.right - w - 18);
        top = Math.round(Math.min(lr.bottom, waveTop) - h - 12);
      }
    }
    const p = clampPos(left, top);
    root.style.left = p.left + 'px';
    root.style.top = p.top + 'px';
    root.style.right = 'auto';
    root.style.bottom = 'auto';
    syncTipSide();
  }

  function applyCustomPos(pos) {
    if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) return;
    const p = clampPos(pos.left, pos.top);
    root.classList.add('custom-pos');
    root.style.left = p.left + 'px';
    root.style.top = p.top + 'px';
    root.style.right = 'auto';
    root.style.bottom = 'auto';
    syncTipSide();
  }

  try {
    const savedPos = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    const sideEl = document.querySelector('.sidebar');
    const sideRight = sideEl ? sideEl.getBoundingClientRect().right : 230;
    const waveTop = safeWaveCeiling();
    // 3.5.0 若缓存坐标仍停在旧版左侧行号区或波形台下方，自动迁回主列表右下角安全位
    if (savedPos && Number.isFinite(savedPos.left) && (savedPos.left < sideRight + 56 || (Number.isFinite(savedPos.top) && savedPos.top > waveTop - 44))) {
      try { localStorage.removeItem(POS_KEY); } catch { /* ignore */ }
    } else if (savedPos) {
      applyCustomPos(savedPos);
    }
  } catch { /* ignore */ }

  function bindDrag(handle, onClickNoDrag) {
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      if (handle === ui.dragBar && e.target.closest('button')) return;
      const rect = root.getBoundingClientRect();
      const startX = e.clientX, startY = e.clientY;
      const origLeft = rect.left, origTop = rect.top;
      let moved = false;
      const onMove = (ev) => {
        const dx = ev.clientX - startX, dy = ev.clientY - startY;
        if (!moved && Math.hypot(dx, dy) > 4) moved = true;
        if (moved) applyCustomPos({ left: origLeft + dx, top: origTop + dy });
      };
      const onUp = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        if (moved) {
          const r2 = root.getBoundingClientRect();
          try { localStorage.setItem(POS_KEY, JSON.stringify({ left: Math.round(r2.left), top: Math.round(r2.top) })); } catch { /* ignore */ }
        } else if (typeof onClickNoDrag === 'function') {
          onClickNoDrag();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
    });
  }

  function persistSession(status = 'running', force = false) {
    if (!active || !Array.isArray(active.targets) || !active.targets.length) return;
    const now = Date.now();
    if (!force && now - lastSessionSave < 1200) return;
    lastSessionSave = now;
    sb.invoke('import:session-save', {
      targets: active.targets.slice(),
      collectionId: active.collectionId || null,
      categoryId: active.categoryId || null,
      buildCategoryTree: !!active.buildCategoryTree,
      rootPaths: active.rootPaths ? active.rootPaths.slice() : null,
      found: active.found || 0,
      added: active.added || 0,
      skipped: active.skipped || 0,
      status
    }).catch(() => {});
  }

  function clearSavedSession() {
    interruptedSession = null;
    sb.invoke('import:session-clear').catch(() => {});
  }

  function syncVisibility() {
    const show = alwaysVisible || !!active || !!interruptedSession;
    root.classList.toggle('hidden', !show);
  }

  function setExpanded(want) {
    const anchorBefore = root.getBoundingClientRect();
    expanded = !!want;
    ui.orb.classList.toggle('hidden', expanded);
    ui.card.classList.toggle('hidden', !expanded);
    root.classList.toggle('expanded', expanded);
    syncVisibility();
    if (expanded) refreshToolbox();
    requestAnimationFrame(() => {
      if (root.classList.contains('custom-pos')) {
        const r = root.getBoundingClientRect();
        // 保持锚点底边/右边对齐：展开工具箱时向上/向左生长，绝不盖住底部波形台
        const nextLeft = expanded ? Math.round(anchorBefore.right - r.width) : Math.round(anchorBefore.right - 44);
        const nextTop = expanded ? Math.round(anchorBefore.bottom - r.height) : Math.round(anchorBefore.bottom - 44);
        applyCustomPos({ left: nextLeft, top: nextTop });
      } else {
        placeAtSidebarDefault();
      }
    });
    scheduleDockRender(true);
  }

  bindDrag(ui.orb, () => setExpanded(true));
  bindDrag(ui.dragBar, null);
  ui.minBtn.addEventListener('click', () => setExpanded(false));
  document.addEventListener('pointerdown', (e) => {
    if (!expanded || root.contains(e.target)) return;
    if (active && !active.done) return;
    setExpanded(false);
  });
  const repositionIfDefault = () => {
    if (root.classList.contains('custom-pos')) {
      const r = root.getBoundingClientRect();
      applyCustomPos({ left: r.left, top: r.top });
    } else if (!root.classList.contains('hidden')) {
      placeAtSidebarDefault();
    }
  };
  window.addEventListener('resize', repositionIfDefault);
  if (typeof ResizeObserver === 'function') {
    const listTarget = document.querySelector('.list-body') || document.querySelector('.content');
    if (listTarget) {
      const ro = new ResizeObserver(() => repositionIfDefault());
      ro.observe(listTarget);
    }
  }

  function scheduleDockRender(immediate = false) {
    if (immediate) {
      if (dockRaf) { cancelAnimationFrame(dockRaf); dockRaf = 0; }
      if (dockTimer) { clearTimeout(dockTimer); dockTimer = 0; }
      lastDockPaint = performance.now();
      renderDock();
      return;
    }
    if (dockRaf || dockTimer) return;
    const now = performance.now();
    if (now - lastDockPaint >= 100) {
      dockRaf = requestAnimationFrame(() => { dockRaf = 0; lastDockPaint = performance.now(); renderDock(); });
    } else {
      dockTimer = setTimeout(() => { dockTimer = 0; lastDockPaint = performance.now(); renderDock(); }, 100);
    }
  }

  function renderDock() {
    syncVisibility();
    const hasRec = !!(interruptedSession && (!active || active.done));
    ui.orbDot.classList.toggle('hidden', !hasRec);
    ui.recover.classList.toggle('hidden', !hasRec);
    if (hasRec) {
      const s = interruptedSession;
      const first = String((s.targets && s.targets[0]) || '').split(/[\\/]/).filter(Boolean).pop() || '';
      ui.recoverSub.textContent = `${first}${s.targets.length > 1 ? ` +${s.targets.length - 1}` : ''} · ${t('已入库')} ${s.added || 0}`;
    }

    if (!active) {
      const stKey = hasRec ? 'recover' : 'idle';
      root.dataset.state = stKey;
      ui.ringFg.style.strokeDashoffset = (hasRec ? RING_CIRC * 0.25 : RING_CIRC).toFixed(2);
      ui.orbTxt.textContent = hasRec ? '!' : '✦';
      ui.progWrap.classList.add('hidden');
      ui.stage.textContent = hasRec ? t('上次导入意外中断') : t('快捷工具箱');
      ui.stage.dataset.state = stKey;
      ui.pct.textContent = '';
      ui.tipStage.textContent = hasRec ? t('检测到上次导入意外中断') : t('快捷工具箱');
      ui.tipPct.textContent = hasRec ? '!' : '';
      ui.tipStats.textContent = hasRec ? t('点击一键继续导入剩余音频') : t('备份 · 清缓存 · 快捷效果器与导入续传');
      ui.pause.style.display = 'none';
      ui.resume.style.display = 'none';
      ui.cancel.style.display = 'none';
      ui.close.style.display = 'none';
      ui.retry.style.display = 'none';
      ui.logBtn.style.display = 'none';
      return;
    }

    const j = active;
    ui.progWrap.classList.remove('hidden');
    ui.logBtn.style.display = '';
    const stKey = j.canceled ? 'cancel' : (j.done ? 'done' : (j.paused ? 'paused' : 'run'));
    const stageText = j.canceled ? t('已取消')
      : j.done ? (j.errors.length ? t('导入完成（含部分跳过）') : t('导入完成'))
      : j.finishing ? t('正在落盘索引与分类统计…')
      : j.paused ? t('已暂停')
      : j.scanDone ? t('阶段 3/3 · 后台读取元数据')
      : (j.added > 0 ? t('阶段 2/3 · 边扫边入库（已可试听）') : t('阶段 1/3 · 正在扫描目录'));

    let pct = 0;
    if (j.done) pct = 100;
    else if (j.finishing) pct = 99;
    else if (j.scanDone) pct = j.probeTotal > 0 ? Math.min(98, Math.round((j.probed / j.probeTotal) * 98)) : 98;
    else pct = j.found > 0 ? Math.min(62, 10 + Math.round(Math.log10(j.found + 1) * 12)) : Math.min(18, 4 + Math.round(Math.log10(j.dirs + 1) * 5));

    const curHint = (!j.scanDone && j.currentDir) ? `${t('扫描')}: ${j.currentDir.slice(0, 18)}` : null;
    const bits = [
      j.dirs ? `${t('目录')} ${j.dirs}` : null,
      `${t('发现')} ${j.found}`,
      `${t('新增')} ${j.added}`,
      j.skipped ? `${t('重复')} ${j.skipped}` : null,
      j.probeTotal ? `${t('元数据')} ${j.probed}/${j.probeTotal}` : curHint,
      j.errors.length ? `${t('失败')} ${j.errors.length}` : null
    ].filter(Boolean);
    const statsLine = bits.join(' · ');

    root.dataset.state = stKey;
    ui.ringFg.style.strokeDashoffset = (RING_CIRC * (1 - pct / 100)).toFixed(2);
    ui.orbTxt.textContent = j.done ? (j.canceled ? '▶' : '✓') : (j.paused ? '‖' : `${pct}%`);
    ui.tipStage.textContent = stageText;
    ui.tipPct.textContent = pct + '%';
    ui.tipStats.textContent = j.canceled ? `${statsLine} · ${t('点击继续导入')}` : statsLine;

    ui.stage.textContent = stageText;
    ui.stage.dataset.state = stKey;
    ui.pct.textContent = pct + '%';
    ui.fill.style.width = pct + '%';
    ui.stats.textContent = statsLine;

    ui.pause.style.display = j.done ? 'none' : '';
    ui.pause.textContent = j.paused ? t('继续') : t('暂停');
    ui.resume.style.display = (j.done && j.canceled && j.targets && j.targets.length) ? '' : 'none';
    ui.cancel.style.display = j.done ? 'none' : '';
    ui.close.style.display = j.done ? '' : 'none';
    ui.retry.style.display = (j.done && !j.canceled && j.failedItems.length > 0) ? '' : 'none';

    if (!ui.log.classList.contains('hidden')) {
      ui.log.textContent = j.logs.slice(-60).join('\n') || t('暂无错误或事件日志');
    }
    if (typeof onProgressUi === 'function') onProgressUi(j);
  }

  function logLine(j, msg) {
    const ts = new Date().toTimeString().slice(0, 8);
    j.logs.push(`[${ts}] ${t(msg)}`);
    if (j.logs.length > 300) j.logs.splice(0, j.logs.length - 300);
  }

  function scheduleViewFlush(force = false, opts = null) {
    if (typeof flushView !== 'function') return;
    const now = performance.now();
    if (force || (now - lastViewFlush >= 1100)) {
      if (viewFlushTimer) { clearTimeout(viewFlushTimer); viewFlushTimer = 0; }
      lastViewFlush = now;
      requestAnimationFrame(() => { void flushView(opts || {}); });
      return;
    }
    if (!viewFlushTimer) {
      viewFlushTimer = setTimeout(() => {
        viewFlushTimer = 0;
        lastViewFlush = performance.now();
        requestAnimationFrame(() => { void flushView(opts || {}); });
      }, 1100);
    }
  }

  function scheduleDbCheckpoint(drainAll = false) {
    if (typeof flushDbChunk !== 'function') return Promise.resolve();
    if (drainAll) {
      if (dbFlushTimer) { clearTimeout(dbFlushTimer); dbFlushTimer = 0; }
      return Promise.resolve(flushDbChunk(true));
    }
    if (dbFlushTimer) return Promise.resolve();
    dbFlushTimer = setTimeout(() => {
      dbFlushTimer = 0;
      void flushDbChunk(false);
    }, 600);
    return Promise.resolve();
  }

  function pumpProbe() {
    if (!active || active.paused || active.canceled) return;
    const j = active;
    if (typeof isPlaybackBusy === 'function' && isPlaybackBusy()) {
      if (!probeDelayTimer) probeDelayTimer = setTimeout(() => { probeDelayTimer = 0; pumpProbe(); }, 280);
      return;
    }
    // 2.1.6 批量并发探测：扫描期 1 批×8条（绝不抢磁盘），Stage 3 拉满 2 批×20条并发，提速 5x~8x！
    if (typeof probeBatch === 'function') {
      const low = !!(toolbox && toolbox.getPerf && toolbox.getPerf().lowSpec);
      const maxBatches = j.scanDone ? (low ? 1 : 3) : 1;
      const batchSize = j.scanDone ? (low ? 8 : 24) : 8;
      while (j.pumpActive < maxBatches && j.probeQueue.length) {
        const slice = j.probeQueue.splice(0, batchSize);
        j.pumpActive++;
        Promise.resolve(probeBatch(slice))
          .then((resList) => {
            for (let i = 0; i < slice.length; i++) {
              const it = slice[i];
              const ok = Array.isArray(resList) ? resList[i] : true;
              j.probed++;
              if (ok === false) {
                j.failedItems.push(it);
                j.errors.push({ path: it.path, error: '元数据读取失败' });
                logLine(j, `失败: ${it.name}`);
              }
            }
            scheduleDbCheckpoint(false);
          })
          .catch((err) => {
            for (const it of slice) {
              j.probed++;
              j.failedItems.push(it);
              j.errors.push({ path: it.path, error: String(err?.message || err) });
            }
            logLine(j, `批量探测异常: ${err?.message || err}`);
          })
          .finally(() => {
            j.pumpActive--;
            if (active === j) {
              if (j.scanDone && j.probeQueue.length === 0 && j.pumpActive === 0) finishJob(j);
              else { scheduleDockRender(false); pumpProbe(); }
            }
          });
      }
      if (j.scanDone && j.probeQueue.length === 0 && j.pumpActive === 0) finishJob(j);
      return;
    }
    const maxConc = j.scanDone ? 4 : 1;
    while (j.pumpActive < maxConc && j.probeQueue.length) {
      const it = j.probeQueue.shift();
      j.pumpActive++;
      Promise.resolve(probeItem(it))
        .then((ok) => {
          j.probed++;
          if (ok === false) {
            j.failedItems.push(it);
            j.errors.push({ path: it.path, error: '元数据读取失败' });
            logLine(j, `失败: ${it.name}`);
          } else {
            scheduleDbCheckpoint(false);
          }
        })
        .catch((err) => {
          j.probed++;
          j.failedItems.push(it);
          j.errors.push({ path: it.path, error: String(err?.message || err) });
          logLine(j, `异常: ${it.name} (${err?.message || err})`);
        })
        .finally(() => {
          j.pumpActive--;
          if (active === j) {
            if (j.scanDone && j.probeQueue.length === 0 && j.pumpActive === 0) finishJob(j);
            else { scheduleDockRender(false); pumpProbe(); }
          }
        });
    }
    if (j.scanDone && j.probeQueue.length === 0 && j.pumpActive === 0) finishJob(j);
  }

  async function finishJob(j) {
    if (j.done || j.finishing) return;
    j.finishing = true;
    scheduleDockRender(true);
    try {
      // 3.3.1 必须先等待所有已接收批次落盘 + 全量脏数据与最终完整分类树 kv 写入 SQLite + 刷新侧栏真实计数，
      // 之后再将悬浮球置为 ✓ 并弹出「导入完成」提示，彻底杜绝提前报完成与分类显示 0。
      if (j.batchChain) {
        try { await j.batchChain; } catch { /* ignore */ }
      }
      if (viewFlushTimer) { clearTimeout(viewFlushTimer); viewFlushTimer = 0; }
      if (typeof flushDbChunk === 'function') {
        try { await scheduleDbCheckpoint(true); } catch { /* ignore */ }
      }
      if (typeof flushView === 'function') {
        try { await flushView({ final: true, createdCatIds: j.createdCatIds }); } catch { /* ignore */ }
      }
    } finally {
      j.finishing = false;
      j.done = true;
    }
    if (typeof onImportStateChange === 'function') onImportStateChange(false);
    if (j.canceled) persistSession('canceled', true);
    else clearSavedSession();
    const ms = Math.max(1, Math.round(performance.now() - j.startedAt));
    const rebindNote = j.rebound ? `，重新归类 ${j.rebound}` : '';
    logLine(j, `${j.canceled ? '任务已取消' : '导入完成'}：新增 ${j.added}${rebindNote}，跳过 ${j.skipped}，元数据 ${j.probed}/${j.probeTotal}，失败 ${j.errors.length}（耗时 ${(ms / 1000).toFixed(1)}s）`);
    scheduleDockRender(true);
    if (toast) {
      if (j.canceled) toast(`导入已取消（已保留 ${j.added} 条，可随时点「继续导入」续传剩余）`);
      else if (j.added === 0 && j.heldDupes > 0) { /* 由内容查重弹窗承接，不弹误导提示 */ }
      else if (j.added === 0 && j.rebound > 0) toast(`已将 ${j.rebound} 条已有音频重新归类到导入目录`);
      else if (j.added === 0 && j.skipped > 0) toast(`全部 ${j.skipped} 条音频已在库中，已跳过重复`);
      else if (j.added === 0) toast('没有找到可导入的音频文件');
      else toast(`导入完成：新增 ${j.added} 条音频${j.rebound ? `，重新归类 ${j.rebound} 条` : ''}` + (j.errors.length ? `（${j.errors.length} 条失败，可点圆环查看日志）` : ''));
    }
    if (typeof onImportComplete === 'function' && !j.canceled) {
      void Promise.resolve(onImportComplete({
        added: j.added,
        skipped: j.skipped,
        rebound: j.rebound,
        heldDupes: j.heldDupes || 0,
        targets: j.targets
      }));
    }
  }

  sb.on('import:scan-progress', (ev) => {
    if (!active || ev.jobId !== active.id || active.canceled) return;
    active.dirs = ev.dirs || active.dirs;
    active.found = Math.max(active.found, ev.found || 0);
    active.currentDir = ev.currentDir || active.currentDir;
    scheduleDockRender(false);
  });

  sb.on('import:scan-batch', (ev) => {
    if (!active || ev.jobId !== active.id || active.canceled) { sb.send('import:batch-ack', ev.jobId); return; }
    const j = active;
    j.batchChain = (j.batchChain || Promise.resolve()).then(async () => {
      if (active !== j || j.canceled) { sb.send('import:batch-ack', ev.jobId); return; }
      j.found = Math.max(j.found, ev.found || 0);
      j.dirs = Math.max(j.dirs, ev.dirs || 0);
      const wasEmpty = j.added === 0;
      const res = await Promise.resolve(addFilesChunk(ev.files || [], {
        collectionId: j.collectionId,
        categoryId: j.categoryId,
        buildCategoryTree: j.buildCategoryTree,
        rootPaths: j.rootPaths,
        catCache: j.catCache,
        createdCatIds: j.createdCatIds
      }));
      j.added += (res && res.added) || 0;
      j.skipped += (res && res.skipped) || 0;
      j.rebound += (res && res.rebound) || 0;
      j.heldDupes = (j.heldDupes || 0) + ((res && res.heldDupes) || 0);
      // 3.2.0 两段式极速入库：前景探针队列上限 2000 条，
      // 保证百万级文件瞬间进库可搜且渲染内存平稳，剩余元数据在滚动/点选时按需懒加载
      const PROBE_QUEUE_CAP = 2000;
      if (res && !res.streamedToDb && Array.isArray(res.fresh) && res.fresh.length) {
        const room = Math.max(0, PROBE_QUEUE_CAP - j.probeQueue.length);
        if (room > 0) {
          const take = res.fresh.length <= room ? res.fresh : res.fresh.slice(0, room);
          for (const it of take) j.probeQueue.push(it);
          j.probeTotal += take.length;
          if (!j.paused) pumpProbe();
        }
      }
      const isInitial = wasEmpty && j.added > 0;
      scheduleViewFlush(isInitial, { initial: isInitial });
      if (!res || !res.streamedToDb) scheduleDbCheckpoint(false);
      persistSession('running', false);
      scheduleDockRender(false);
      if (j.paused) {
        j.pendingAckJobId = ev.jobId;
      } else {
        setTimeout(() => sb.send('import:batch-ack', ev.jobId), 0);
      }
    }).catch((err) => {
      logLine(j, `批次入库异常: ${err?.message || err}`);
      sb.send('import:batch-ack', ev.jobId);
    });
  });

  sb.on('import:scan-done', (ev) => {
    if (!active || ev.jobId !== active.id) return;
    const j = active;
    j.batchChain = (j.batchChain || Promise.resolve()).then(() => {
      if (active !== j) return;
      j.scanDone = true;
      j.found = Math.max(j.found, ev.found || 0);
      j.dirs = Math.max(j.dirs, ev.dirs || 0);
      if (Array.isArray(ev.errors) && ev.errors.length) {
        for (const e of ev.errors) { j.errors.push(e); logLine(j, `扫描跳过: ${e.path} (${e.error})`); }
      }
      if (ev.canceled) j.canceled = true;
      logLine(j, `扫描完成：共扫描 ${j.dirs} 个目录，发现 ${j.found} 个音频文件`);
      scheduleDockRender(true);
      if (j.canceled || (j.probeQueue.length === 0 && j.pumpActive === 0)) {
        void finishJob(j);
      } else {
        scheduleViewFlush(true);
        scheduleDbCheckpoint(false);
        if (!j.paused) pumpProbe();
      }
    });
  });

  ui.pause.addEventListener('click', () => {
    if (!active || active.done || active.finishing) return;
    active.paused = !active.paused;
    sb.invoke('import:scan-pause', { jobId: active.id, paused: active.paused }).catch(() => {});
    logLine(active, active.paused ? '用户暂停了导入（扫描与元数据读取均已暂停）' : '继续导入');
    scheduleDockRender(true);
    if (!active.paused) {
      if (active.pendingAckJobId) {
        const jid = active.pendingAckJobId;
        active.pendingAckJobId = null;
        sb.send('import:batch-ack', jid);
      }
      pumpProbe();
    }
  });
  ui.cancel.addEventListener('click', () => {
    if (!active || active.done) return;
    active.canceled = true;
    active.paused = false;
    if (active.pendingAckJobId) {
      sb.send('import:batch-ack', active.pendingAckJobId);
      active.pendingAckJobId = null;
    }
    active.probeQueue.length = 0;
    sb.invoke('import:scan-cancel', active.id).catch(() => {});
    void finishJob(active);
    setExpanded(true);
  });
  async function resumeImport() {
    if (!active || !active.canceled || !Array.isArray(active.targets) || !active.targets.length) return null;
    const prev = active;
    return startImport(prev.targets, {
      collectionId: prev.collectionId,
      categoryId: prev.categoryId,
      buildCategoryTree: prev.buildCategoryTree,
      rootPaths: prev.rootPaths,
      resumeNote: `续传上次中断的任务（已入库 ${prev.added} 条将自动跳过）`
    });
  }
  ui.resume.addEventListener('click', () => void resumeImport());
  ui.retry.addEventListener('click', () => {
    if (!active || !active.failedItems.length) return;
    const j = active;
    const retryList = j.failedItems.splice(0, j.failedItems.length);
    j.done = false; j.paused = false; j.canceled = false; j.errors = [];
    for (const it of retryList) { it.analysis = 'idle'; j.probeQueue.push(it); }
    logLine(j, `开始重试 ${retryList.length} 条失败音频`);
    scheduleDockRender(true);
    pumpProbe();
  });
  ui.logBtn.addEventListener('click', () => { ui.log.classList.toggle('hidden'); scheduleDockRender(true); });
  ui.close.addEventListener('click', () => {
    if (active && active.done) {
      if (active.canceled) clearSavedSession();
      active = null;
    }
    ui.log.classList.add('hidden');
    setExpanded(false);
  });

  async function startImport(targets, { collectionId = null, categoryId = null, buildCategoryTree = false, rootPaths = null, resumeNote = '' } = {}) {
    if (!Array.isArray(targets) || !targets.length) return null;
    if (active && !active.done) sb.invoke('import:scan-cancel', active.id).catch(() => {});
    interruptedSession = null;
    if (typeof onImportStateChange === 'function') onImportStateChange(true);
    if (typeof onImportStart === 'function') {
      onImportStart(targets, { collectionId, categoryId, buildCategoryTree: !!buildCategoryTree, rootPaths });
    }
    const id = `imp-${++seq}-${Date.now().toString(36)}`;
    active = {
      id, targets: targets.slice(), collectionId, categoryId,
      buildCategoryTree: !!buildCategoryTree,
      rootPaths: Array.isArray(rootPaths) && rootPaths.length ? rootPaths.slice() : (buildCategoryTree ? targets.slice() : null),
      catCache: new Map(),
      createdCatIds: new Set(),
      startedAt: performance.now(),
      found: 0, dirs: 0, currentDir: '', added: 0, skipped: 0, rebound: 0, heldDupes: 0,
      probeTotal: 0, probed: 0, pumpActive: 0, probeQueue: [],
      failedItems: [], errors: [], logs: [],
      pendingAckJobId: null,
      batchChain: Promise.resolve(),
      scanDone: false, paused: false, canceled: false, finishing: false, done: false
    };
    persistSession('running', true);
    logLine(active, resumeNote || `开始导入 ${targets.length} 个路径…`);
    root.classList.remove('hidden');
    setExpanded(false);
    placeAtSidebarDefault();
    triggerImportAttention();
    scheduleDockRender(true);
    await new Promise((r) => requestAnimationFrame(r));
    await sb.invoke('import:scan-start', { jobId: id, targets });
    return active;
  }

  let attentionTimer = 0;
  function triggerImportAttention() {
    if (attentionTimer) { clearTimeout(attentionTimer); attentionTimer = 0; }
    root.classList.remove('imp-attention');
    void root.offsetWidth;
    root.classList.add('imp-attention');
    attentionTimer = setTimeout(() => {
      attentionTimer = 0;
      root.classList.remove('imp-attention');
    }, 3200);
  }

  function refreshToolbox() {
    if (!toolbox) return;
    const cur = toolbox.getCurrentItem ? toolbox.getCurrentItem() : null;
    ui.curTrack.textContent = cur ? cur.name : t('未选择音频');
    ui.curTrack.setAttribute('data-i18n-skip', cur ? '1' : '0');
    const fxOn = !!(toolbox.isFxOn && toolbox.isFxOn());
    const presets = toolbox.getFxPresets ? toolbox.getFxPresets() : [];
    const curPreset = toolbox.getActiveFxPresetId ? toolbox.getActiveFxPresetId() : '';
    const frag = document.createDocumentFragment();
    const offOpt = document.createElement('option');
    offOpt.value = '';
    offOpt.textContent = fxOn ? t('切换效果器预设…') : t('效果器：关闭');
    frag.appendChild(offOpt);
    for (const p of presets) {
      const opt = document.createElement('option');
      opt.value = p.id;
      opt.textContent = p.user ? `★ ${p.name}` : t(p.name);
      frag.appendChild(opt);
    }
    ui.fxPreset.replaceChildren(frag);
    if (fxOn && curPreset) ui.fxPreset.value = curPreset;
    ui.fxBypass.classList.toggle('resume', fxOn);
    ui.fxBypass.textContent = fxOn ? t('已启用') : t('已旁通');

    const skipOn = !!(toolbox.isSkipSilence && toolbox.isSkipSilence());
    ui.skipSilence.classList.toggle('on', skipOn);
    ui.skipSilence.textContent = t('去静音');
    const fadeOn = !!(toolbox.hasCurrentFade && toolbox.hasCurrentFade());
    ui.fadeCycle.classList.toggle('on', fadeOn);
    ui.fadeCycle.textContent = t('淡入淡出');
    const pSt = toolbox.getCurrentPitchSt ? toolbox.getCurrentPitchSt() : 0;
    ui.pitchBtn.classList.toggle('on', Math.abs(pSt) >= 0.05);
    ui.pitchBtn.textContent = Math.abs(pSt) >= 0.05 ? `${pSt > 0 ? '+' : ''}${pSt} st` : t('变调');

    const totalCnt = toolbox.getLibraryCount ? toolbox.getLibraryCount() : 0;
    ui.libMeta.textContent = `${totalCnt.toLocaleString()} ${t('条')}`;
    const perf = toolbox.getPerf ? toolbox.getPerf() : {};
    ui.spectralBtn.classList.toggle('on', !!perf.autoSpectral);
    ui.lowSpecBtn.classList.toggle('on', !!perf.lowSpec);
    ui.lowSpecBtn.textContent = perf.lowSpec ? t('低配防卡顿：开启') : t('低配防卡顿：标准');
    if (expanded) {
      if (toolbox.getCacheSize) {
        toolbox.getCacheSize().then((b) => {
          ui.cacheMeta.textContent = toolbox.fmtSize ? toolbox.fmtSize(b) : `${Math.round((b || 0) / 1048576)} MB`;
        }).catch(() => {});
      }
      if (toolbox.getSpectralStats) {
        toolbox.getSpectralStats().then((st) => {
          const idx = (st && st.indexed) || 0;
          ui.spectralMeta.textContent = `${perf.autoSpectral ? t('开') : t('关')} · ${idx.toLocaleString()}`;
        }).catch(() => {});
      }
    }
  }

  async function resumeInterrupted() {
    if (!interruptedSession || !Array.isArray(interruptedSession.targets) || !interruptedSession.targets.length) return null;
    const s = interruptedSession;
    interruptedSession = null;
    return startImport(s.targets, {
      collectionId: s.collectionId || null,
      categoryId: s.categoryId || null,
      buildCategoryTree: !!s.buildCategoryTree,
      rootPaths: s.rootPaths || null,
      resumeNote: `续传上次意外中断的导入（已入库 ${s.added || 0} 条将自动跳过）`
    });
  }

  function discardInterrupted() {
    clearSavedSession();
    scheduleDockRender(true);
    if (toast) toast('已忽略上次中断的导入任务');
  }

  ui.recoverResume.addEventListener('click', () => void resumeInterrupted());
  ui.recoverDiscard.addEventListener('click', () => discardInterrupted());
  ui.fxPreset.addEventListener('change', () => {
    if (toolbox && toolbox.applyFxPreset) toolbox.applyFxPreset(ui.fxPreset.value);
    refreshToolbox();
  });
  ui.fxBypass.addEventListener('click', () => { if (toolbox && toolbox.toggleFxBypass) toolbox.toggleFxBypass(); refreshToolbox(); });
  ui.fxOpen.addEventListener('click', () => { if (toolbox && toolbox.openFxPanel) toolbox.openFxPanel(); setExpanded(false); });
  ui.skipSilence.addEventListener('click', () => { if (toolbox && toolbox.toggleSkipSilence) toolbox.toggleSkipSilence(); refreshToolbox(); });
  ui.fadeCycle.addEventListener('click', () => { if (toolbox && toolbox.cycleFade) toolbox.cycleFade(); refreshToolbox(); });
  ui.pitchBtn.addEventListener('click', () => {
    setExpanded(false);
    if (toolbox && toolbox.openPitchPop) toolbox.openPitchPop();
  });
  ui.pitchBtn.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (toolbox && toolbox.resetPitch) toolbox.resetPitch();
    refreshToolbox();
  });
  ui.importBtn.addEventListener('click', () => { setExpanded(false); if (toolbox && toolbox.importFolder) void toolbox.importFolder(); });
  ui.backupBtn.addEventListener('click', () => { if (toolbox && toolbox.backupNow) void toolbox.backupNow(); });
  ui.cacheBtn.addEventListener('click', async () => { if (toolbox && toolbox.clearCache) await toolbox.clearCache(); refreshToolbox(); });
  ui.spectralBtn.addEventListener('click', async () => {
    if (!toolbox || !toolbox.getPerf || !toolbox.setPerf) return;
    const next = !toolbox.getPerf().autoSpectral;
    await toolbox.setPerf({ autoSpectral: next });
    if (toast) toast(next ? '后台静默听感学习：开' : '后台静默听感学习：关');
    refreshToolbox();
  });
  ui.lowSpecBtn.addEventListener('click', async () => {
    if (!toolbox || !toolbox.getPerf || !toolbox.setPerf) return;
    const next = !toolbox.getPerf().lowSpec;
    await toolbox.setPerf({ lowSpecMode: next ? 'on' : 'off' });
    if (toast) toast(next ? '低配防卡顿保护已开启（降低后台并发）' : '已切换为标准性能模式');
    refreshToolbox();
  });

  function setAlwaysVisible(on) {
    alwaysVisible = !!on;
    syncVisibility();
    if (alwaysVisible && !root.classList.contains('custom-pos')) requestAnimationFrame(() => placeAtSidebarDefault());
  }

  // 启动时初始化常驻位置 + 自动检测上次是否意外退出中断导入
  syncVisibility();
  requestAnimationFrame(() => {
    if (!root.classList.contains('custom-pos')) placeAtSidebarDefault();
    renderDock();
  });
  sb.invoke('import:session-get').then((r) => {
    if (r && r.ok && r.session && Array.isArray(r.session.targets) && r.session.targets.length && !active) {
      interruptedSession = r.session;
      renderDock();
    }
  }).catch(() => {});

  return {
    startImport,
    resumeImport,
    resumeInterrupted,
    discardInterrupted,
    hasInterruptedSession: () => !!interruptedSession,
    setExpanded,
    setAlwaysVisible,
    refreshToolbox,
    placeAtSidebarDefault,
    getOrbRect: () => {
      const r = root.getBoundingClientRect();
      return { left: Math.round(r.left), top: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height), visible: !root.classList.contains('hidden') };
    },
    isExpanded: () => expanded,
    isImporting: () => !!(active && !active.done),
    getState: () => ({
      ...(active ? {
        id: active.id, found: active.found, dirs: active.dirs, added: active.added, skipped: active.skipped, rebound: active.rebound || 0,
        probed: active.probed, probeTotal: active.probeTotal, errors: active.errors.length,
        paused: active.paused, canceled: active.canceled, done: active.done,
        canResume: !!(active.done && active.canceled && active.targets && active.targets.length)
      } : { idle: true }),
      expanded,
      alwaysVisible,
      hasInterrupted: !!interruptedSession
    })
  };
}
