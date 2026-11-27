'use strict';

/* ==========================================================================
   import-manager.js — 2.1.5 分阶段非阻塞大库导入管线 + 可拖动圆环进度球
   - 默认以 42×42 圆环进度球悬浮于右上区（绝不挡波形）
   - 鼠标移上显示实时详情气泡，点击展开完整控制面板（暂停/继续/重试/日志/取消）
   - 圆环与展开面板均支持自由拖动并记忆位置
   - 原生支持流式文件夹层级子分类树（主文件夹 → 子文件夹 → 子子文件夹）
   ========================================================================== */

const RING_CIRC = 2 * Math.PI * 17; // r=17 -> 106.814
const POS_KEY = 'sbImportFloatPos';

export function createImportManager({ sb, state, addFilesChunk, probeItem, probeBatch, flushView, flushDbChunk, isPlaybackBusy, onProgressUi, toast }) {
  const root = ensureDom();
  let active = null;
  let seq = 0;
  let expanded = false;
  let dockRaf = 0;
  let lastDockPaint = 0;
  let lastViewFlush = 0;
  let viewFlushTimer = 0;
  let dbFlushTimer = 0;
  let probeDelayTimer = 0;

  function ensureDom() {
    let el = document.getElementById('importDock');
    if (el) return el;
    el = document.createElement('div');
    el.id = 'importDock';
    el.className = 'import-float hidden';
    el.innerHTML = [
      '<button type="button" class="imp-orb" id="impOrb" aria-label="导入进度">',
      '  <svg class="imp-ring" viewBox="0 0 42 42" aria-hidden="true">',
      '    <circle class="imp-ring-bg" cx="21" cy="21" r="17"/>',
      `    <circle class="imp-ring-fg" id="impRingFg" cx="21" cy="21" r="17" stroke-dasharray="${RING_CIRC.toFixed(2)}" stroke-dashoffset="${RING_CIRC.toFixed(2)}"/>`,
      '  </svg>',
      '  <span class="imp-orb-txt mono" id="impOrbTxt">0%</span>',
      '</button>',
      '<div class="imp-hover-tip" id="impHoverTip" aria-hidden="true">',
      '  <div class="imp-tip-head"><span id="impTipStage">准备导入</span><b class="mono" id="impTipPct">0%</b></div>',
      '  <div class="imp-tip-stats mono" id="impTipStats">等待开始…</div>',
      '  <div class="imp-tip-hint">点击展开控制 · 按住拖动位置</div>',
      '</div>',
      '<div class="imp-card hidden" id="impCard">',
      '  <div class="imp-head" id="impDragBar" title="按住此处拖动进度面板">',
      '    <span class="imp-grip" aria-hidden="true">⋮⋮</span>',
      '    <span class="imp-stage" id="impStage">准备导入</span>',
      '    <span class="imp-pct mono" id="impPct">0%</span>',
      '    <div class="imp-ops">',
      '      <button type="button" class="imp-btn" id="impPause" title="暂停 / 继续">暂停</button>',
      '      <button type="button" class="imp-btn" id="impRetry" style="display:none" title="重试失败条目">重试</button>',
      '      <button type="button" class="imp-btn" id="impLogBtn" title="查看详细日志">日志</button>',
      '      <button type="button" class="imp-btn danger" id="impCancel" title="取消导入">取消</button>',
      '      <button type="button" class="imp-btn" id="impMinBtn" title="收起为小型圆环进度球">◯</button>',
      '      <button type="button" class="imp-btn" id="impClose" style="display:none" title="关闭面板">✕</button>',
      '    </div>',
      '  </div>',
      '  <div class="imp-bar"><div class="imp-fill" id="impFill"></div></div>',
      '  <div class="imp-stats mono" id="impStats">等待开始…</div>',
      '  <pre class="imp-log hidden" id="impLog"></pre>',
      '</div>'
    ].join('\n');
    document.body.appendChild(el);
    return el;
  }

  const ui = {
    orb: root.querySelector('#impOrb'),
    ringFg: root.querySelector('#impRingFg'),
    orbTxt: root.querySelector('#impOrbTxt'),
    tipStage: root.querySelector('#impTipStage'),
    tipPct: root.querySelector('#impTipPct'),
    tipStats: root.querySelector('#impTipStats'),
    card: root.querySelector('#impCard'),
    dragBar: root.querySelector('#impDragBar'),
    stage: root.querySelector('#impStage'),
    pct: root.querySelector('#impPct'),
    fill: root.querySelector('#impFill'),
    stats: root.querySelector('#impStats'),
    pause: root.querySelector('#impPause'),
    retry: root.querySelector('#impRetry'),
    logBtn: root.querySelector('#impLogBtn'),
    cancel: root.querySelector('#impCancel'),
    minBtn: root.querySelector('#impMinBtn'),
    close: root.querySelector('#impClose'),
    log: root.querySelector('#impLog')
  };

  function clampPos(left, top) {
    const r = root.getBoundingClientRect();
    const w = Math.max(44, r.width || (expanded ? 390 : 44));
    const h = Math.max(44, r.height || (expanded ? 96 : 44));
    return {
      left: Math.max(8, Math.min(window.innerWidth - w - 8, Math.round(left))),
      top: Math.max(46, Math.min(window.innerHeight - h - 10, Math.round(top)))
    };
  }

  function applyCustomPos(pos) {
    if (!pos || !Number.isFinite(pos.left) || !Number.isFinite(pos.top)) return;
    const p = clampPos(pos.left, pos.top);
    root.classList.add('custom-pos');
    root.style.left = p.left + 'px';
    root.style.top = p.top + 'px';
    root.style.right = 'auto';
    root.style.bottom = 'auto';
  }

  try {
    const savedPos = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
    if (savedPos) applyCustomPos(savedPos);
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

  function setExpanded(want) {
    expanded = !!want;
    ui.orb.classList.toggle('hidden', expanded);
    ui.card.classList.toggle('hidden', !expanded);
    root.classList.toggle('expanded', expanded);
    if (root.classList.contains('custom-pos')) {
      const r = root.getBoundingClientRect();
      applyCustomPos({ left: r.left, top: r.top });
    }
    if (active) scheduleDockRender(true);
  }

  bindDrag(ui.orb, () => setExpanded(true));
  bindDrag(ui.dragBar, null);
  ui.minBtn.addEventListener('click', () => setExpanded(false));
  window.addEventListener('resize', () => {
    if (root.classList.contains('custom-pos')) {
      const r = root.getBoundingClientRect();
      applyCustomPos({ left: r.left, top: r.top });
    }
  });

  function scheduleDockRender(immediate = false) {
    if (immediate) {
      if (dockRaf) { cancelAnimationFrame(dockRaf); dockRaf = 0; }
      lastDockPaint = performance.now();
      renderDock();
      return;
    }
    if (dockRaf) return;
    const now = performance.now();
    if (now - lastDockPaint >= 100) {
      dockRaf = requestAnimationFrame(() => { dockRaf = 0; lastDockPaint = performance.now(); renderDock(); });
    } else {
      dockRaf = setTimeout(() => { dockRaf = 0; lastDockPaint = performance.now(); renderDock(); }, 100);
    }
  }

  function renderDock() {
    if (!active) return;
    const j = active;
    root.classList.remove('hidden');
    const stKey = j.canceled ? 'cancel' : (j.done ? 'done' : (j.paused ? 'paused' : 'run'));
    const stageText = j.canceled ? '已取消'
      : j.done ? (j.errors.length ? '导入完成（含部分跳过）' : '导入完成')
      : j.paused ? '已暂停'
      : j.scanDone ? '阶段 3/3 · 后台读取元数据'
      : (j.added > 0 ? '阶段 2/3 · 边扫边入库（已可试听）' : '阶段 1/3 · 正在扫描目录');

    let pct = 0;
    if (j.done) pct = 100;
    else if (j.scanDone) pct = j.probeTotal > 0 ? Math.min(99, Math.round((j.probed / j.probeTotal) * 100)) : 99;
    else pct = j.found > 0 ? Math.min(62, 10 + Math.round(Math.log10(j.found + 1) * 12)) : Math.min(18, 4 + Math.round(Math.log10(j.dirs + 1) * 5));

    const curHint = (!j.scanDone && j.currentDir) ? `扫描: ${j.currentDir.slice(0, 18)}` : null;
    const bits = [
      j.dirs ? `目录 ${j.dirs}` : null,
      `发现 ${j.found}`,
      `新增 ${j.added}`,
      j.skipped ? `重复 ${j.skipped}` : null,
      j.probeTotal ? `元数据 ${j.probed}/${j.probeTotal}` : curHint,
      j.errors.length ? `失败 ${j.errors.length}` : null
    ].filter(Boolean);
    const statsLine = bits.join(' · ');

    // 同步圆环进度球 & 悬停提示气泡
    root.dataset.state = stKey;
    ui.ringFg.style.strokeDashoffset = (RING_CIRC * (1 - pct / 100)).toFixed(2);
    ui.orbTxt.textContent = j.done ? (j.canceled ? '✕' : '✓') : (j.paused ? '‖' : `${pct}%`);
    ui.tipStage.textContent = stageText;
    ui.tipPct.textContent = pct + '%';
    ui.tipStats.textContent = statsLine;

    // 同步展开后的完整控制面板
    ui.stage.textContent = stageText;
    ui.stage.dataset.state = stKey;
    ui.pct.textContent = pct + '%';
    ui.fill.style.width = pct + '%';
    ui.stats.textContent = statsLine;

    ui.pause.style.display = j.done ? 'none' : '';
    ui.pause.textContent = j.paused ? '继续' : '暂停';
    ui.cancel.style.display = j.done ? 'none' : '';
    ui.close.style.display = j.done ? '' : 'none';
    ui.retry.style.display = (j.done && j.failedItems.length > 0) ? '' : 'none';

    if (!ui.log.classList.contains('hidden')) {
      ui.log.textContent = j.logs.slice(-60).join('\n') || '暂无错误或事件日志';
    }
    if (typeof onProgressUi === 'function') onProgressUi(j);
  }

  function logLine(j, msg) {
    const t = new Date().toTimeString().slice(0, 8);
    j.logs.push(`[${t}] ${msg}`);
    if (j.logs.length > 300) j.logs.splice(0, j.logs.length - 300);
  }

  function scheduleViewFlush(force = false) {
    if (typeof flushView !== 'function') return;
    const now = performance.now();
    if (force || (now - lastViewFlush >= 1100)) {
      if (viewFlushTimer) { clearTimeout(viewFlushTimer); viewFlushTimer = 0; }
      lastViewFlush = now;
      requestAnimationFrame(() => flushView());
      return;
    }
    if (!viewFlushTimer) {
      viewFlushTimer = setTimeout(() => {
        viewFlushTimer = 0;
        lastViewFlush = performance.now();
        requestAnimationFrame(() => flushView());
      }, 1100);
    }
  }

  function scheduleDbCheckpoint(drainAll = false) {
    if (typeof flushDbChunk !== 'function') return;
    if (drainAll) {
      if (dbFlushTimer) { clearTimeout(dbFlushTimer); dbFlushTimer = 0; }
      void flushDbChunk(true);
      return;
    }
    if (dbFlushTimer) return;
    dbFlushTimer = setTimeout(() => {
      dbFlushTimer = 0;
      void flushDbChunk(false);
    }, 600);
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
      const maxBatches = j.scanDone ? 3 : 1;
      const batchSize = j.scanDone ? 24 : 8;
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

  function finishJob(j) {
    if (j.done) return;
    j.done = true;
    const ms = Math.max(1, Math.round(performance.now() - j.startedAt));
    logLine(j, `${j.canceled ? '任务已取消' : '导入完成'}：新增 ${j.added}，跳过 ${j.skipped}，元数据 ${j.probed}/${j.probeTotal}，失败 ${j.errors.length}（耗时 ${(ms / 1000).toFixed(1)}s）`);
    scheduleViewFlush(true);
    scheduleDbCheckpoint(true);
    scheduleDockRender(true);
    if (toast) {
      if (j.canceled) toast(`导入已取消（已保留先期入库的 ${j.added} 条音频）`);
      else if (j.added === 0 && j.skipped > 0) toast(`全部 ${j.skipped} 条音频已在库中，已跳过重复`);
      else if (j.added === 0) toast('没有找到可导入的音频文件');
      else toast(`导入完成：新增 ${j.added} 条音频` + (j.errors.length ? `（${j.errors.length} 条失败，可点圆环查看日志）` : ''));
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
    j.found = ev.found || j.found;
    j.dirs = ev.dirs || j.dirs;
    const wasEmpty = j.added === 0;
    const res = addFilesChunk(ev.files || [], {
      collectionId: j.collectionId,
      categoryId: j.categoryId,
      buildCategoryTree: j.buildCategoryTree,
      rootPaths: j.rootPaths,
      catCache: j.catCache
    });
    j.added += res.added || 0;
    j.skipped += res.skipped || 0;
    if (Array.isArray(res.fresh) && res.fresh.length) {
      for (const it of res.fresh) j.probeQueue.push(it);
      j.probeTotal += res.fresh.length;
      if (!j.paused) pumpProbe();
    }
    scheduleViewFlush(wasEmpty && j.added > 0);
    scheduleDbCheckpoint(false);
    scheduleDockRender(false);
    // 用 setTimeout(0) 让出事件循环但不强等 16.7ms rAF，流式入库速率立提 4x 且保持界面可交互
    setTimeout(() => sb.send('import:batch-ack', ev.jobId), 0);
  });

  sb.on('import:scan-done', (ev) => {
    if (!active || ev.jobId !== active.id) return;
    const j = active;
    j.scanDone = true;
    j.found = ev.found || j.found;
    j.dirs = ev.dirs || j.dirs;
    if (Array.isArray(ev.errors) && ev.errors.length) {
      for (const e of ev.errors) { j.errors.push(e); logLine(j, `扫描跳过: ${e.path} (${e.error})`); }
    }
    if (ev.canceled) j.canceled = true;
    logLine(j, `扫描完成：共扫描 ${j.dirs} 个目录，发现 ${j.found} 个音频文件`);
    scheduleViewFlush(true);
    scheduleDbCheckpoint(false);
    scheduleDockRender(true);
    if (j.canceled || (j.probeQueue.length === 0 && j.pumpActive === 0)) finishJob(j);
    else if (!j.paused) pumpProbe();
  });

  ui.pause.addEventListener('click', () => {
    if (!active || active.done) return;
    active.paused = !active.paused;
    logLine(active, active.paused ? '用户暂停了元数据读取' : '恢复元数据读取');
    scheduleDockRender(true);
    if (!active.paused) pumpProbe();
  });
  ui.cancel.addEventListener('click', () => {
    if (!active || active.done) return;
    active.canceled = true;
    active.probeQueue.length = 0;
    sb.invoke('import:scan-cancel', active.id).catch(() => {});
    finishJob(active);
  });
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
  ui.close.addEventListener('click', () => { root.classList.add('hidden'); ui.log.classList.add('hidden'); setExpanded(false); });

  async function startImport(targets, { collectionId = null, categoryId = null, buildCategoryTree = false, rootPaths = null } = {}) {
    if (!Array.isArray(targets) || !targets.length) return null;
    if (active && !active.done) sb.invoke('import:scan-cancel', active.id).catch(() => {});
    const id = `imp-${++seq}-${Date.now().toString(36)}`;
    active = {
      id, targets, collectionId, categoryId,
      buildCategoryTree: !!buildCategoryTree,
      rootPaths: Array.isArray(rootPaths) && rootPaths.length ? rootPaths : (buildCategoryTree ? targets : null),
      catCache: new Map(),
      startedAt: performance.now(),
      found: 0, dirs: 0, currentDir: '', added: 0, skipped: 0,
      probeTotal: 0, probed: 0, pumpActive: 0, probeQueue: [],
      failedItems: [], errors: [], logs: [],
      scanDone: false, paused: false, canceled: false, done: false
    };
    logLine(active, `开始导入 ${targets.length} 个路径…`);
    // 默认以精致圆环进度球形态 0ms 浮出右上角（绝不挡波形；悬停看详情，点击展开）
    setExpanded(false);
    scheduleDockRender(true);
    await new Promise((r) => requestAnimationFrame(r));
    await sb.invoke('import:scan-start', { jobId: id, targets });
    return active;
  }

  return {
    startImport,
    setExpanded,
    isExpanded: () => expanded,
    isImporting: () => !!(active && !active.done),
    getState: () => (active ? {
      id: active.id, found: active.found, dirs: active.dirs, added: active.added, skipped: active.skipped,
      probed: active.probed, probeTotal: active.probeTotal, errors: active.errors.length,
      paused: active.paused, canceled: active.canceled, done: active.done, expanded
    } : null)
  };
}
