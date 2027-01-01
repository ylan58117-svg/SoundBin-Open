'use strict';

import { tr, isZh } from './i18n.js';

export const AUDIO_OUT_KEY = 'sbAudioOutV1';

/**
 * 3.2.1 播放引擎与音频输出设备选择（外接声卡 / 虚拟声卡热切换）
 * 基于 Electron 44 原生 enumerateDevices() + AudioContext.prototype.setSinkId()，零第三方依赖。
 * 统一路由 player.ctx（含 ab-compare.js）与 samplerUi.ctx，并支持 USB/虚拟声卡热插拔自动回退。
 */
export function initAudioOutput({ player, getSamplerCtx, toast, closeOtherDrawers, onLangChange, sb }) {
  const selEl = document.getElementById('selAudioOut');
  const btnRefresh = document.getElementById('btnAudioOutRefresh');
  const btnTest = document.getElementById('btnAudioOutTest');
  const hintEl = document.getElementById('audioOutHint');
  const btnQuick = document.getElementById('btnAudioOutQuick');
  const popEl = document.getElementById('audioOutPop');
  const popWarn = document.getElementById('audioOutPopWarn');
  const popList = document.getElementById('audioOutPopList');
  const popRefresh = document.getElementById('audioOutPopRefresh');
  const popTest = document.getElementById('audioOutPopTest');

  const supported =
    typeof AudioContext !== 'undefined' &&
    typeof AudioContext.prototype.setSinkId === 'function' &&
    typeof navigator !== 'undefined' &&
    !!(navigator.mediaDevices && typeof navigator.mediaDevices.enumerateDevices === 'function');

  let devices = [];
  let knownIds = new Set();
  let hasInitialEnum = false;
  let defaultRawLabel = '';
  let selectedId = '';
  let selectedLabel = '';
  let popOpen = false;
  let deviceChangeTimer = 0;
  let deviceChangeTimer2 = 0;
  let focusRefreshTimer = 0;
  let lastFocusEnumAt = 0;
  let openPollTimer = 0;
  let lastDiag = null;
  let lastPlayDiagKey = '';
  let lastPlayDiagAt = 0;

  // 读取持久化偏好
  try {
    const saved = JSON.parse(localStorage.getItem(AUDIO_OUT_KEY) || 'null');
    if (saved && typeof saved.deviceId === 'string') {
      selectedId = saved.deviceId;
      selectedLabel = typeof saved.label === 'string' ? saved.label : '';
    }
  } catch { /* ignore */ }

  function savePref() {
    try {
      localStorage.setItem(AUDIO_OUT_KEY, JSON.stringify({ deviceId: selectedId, label: selectedLabel }));
    } catch { /* ignore */ }
  }

  function cleanLabel(raw, idx) {
    const s = String(raw || '').trim();
    if (!s) return `${tr('音频输出设备')} #${idx + 1}`;
    return s;
  }

  async function applyToContext(ctx, id = selectedId) {
    if (!ctx || typeof ctx.setSinkId !== 'function') return false;
    try {
      await ctx.setSinkId(id || '');
      return true;
    } catch {
      return false;
    }
  }

  async function applyToAll(id = selectedId) {
    const sink = id || '';
    const okMain = player && player.ctx ? await applyToContext(player.ctx, sink) : true;
    const sCtx = typeof getSamplerCtx === 'function' ? getSamplerCtx() : null;
    if (sCtx && sCtx !== player?.ctx) {
      await applyToContext(sCtx, sink).catch(() => {});
    }
    if (player && player.el && typeof player.el.setSinkId === 'function') {
      try { await player.el.setSinkId(sink); } catch { /* ignore */ }
    }
    return okMain;
  }

  function defaultOptionLabel() {
    if (defaultRawLabel) {
      const stripped = defaultRawLabel.replace(/^Default\s*[-–—:]\s*/i, '').replace(/^默认\s*[-–—:]\s*/, '').trim();
      if (stripped && stripped !== defaultRawLabel) return `${tr('系统默认输出')} (${stripped})`;
    }
    return tr('系统默认输出');
  }

  function activeDeviceLabel() {
    if (!selectedId) return defaultOptionLabel();
    const hit = devices.find((d) => d.deviceId === selectedId);
    return (hit && hit.label) || selectedLabel || tr('系统默认输出');
  }

  function renderUI() {
    if (selEl) {
      selEl.innerHTML = '';
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = defaultOptionLabel();
      selEl.appendChild(defOpt);
      for (const d of devices) {
        const opt = document.createElement('option');
        opt.value = d.deviceId;
        opt.textContent = d.label;
        selEl.appendChild(opt);
      }
      selEl.value = devices.some((d) => d.deviceId === selectedId) ? selectedId : '';
      selEl.disabled = !supported;
    }

    if (hintEl) {
      if (!supported) {
        hintEl.textContent = tr('当前环境不支持切换音频输出设备，将使用系统默认输出。');
      } else if (lastDiag && lastDiag.status === 'exclusive_locked') {
        const dev = lastDiag.device || activeDeviceLabel();
        const holder = lastDiag.holder || tr('其他音频程序');
        hintEl.textContent = tr(`⚠ 输出设备「${dev}」正被 ${holder} 独占导致无声：请改用 MME 共享模式，或启用并切换到虚拟声卡输入`);
      } else if (lastDiag && lastDiag.status === 'endpoint_muted') {
        hintEl.textContent = tr('⚠ 系统声音设置中当前输出设备已静音或音量为 0%');
      } else {
        const curName = activeDeviceLabel();
        const sep = isZh() ? '：' : ': ';
        const op = isZh() ? '（' : ' (';
        const cl = isZh() ? '）' : ')';
        hintEl.textContent = `${tr('当前输出')}${sep}${curName}${op}${tr('主播放器 / 多轨对比 / 采样器同步生效')}${cl}`;
      }
    }

    if (popWarn) {
      if (lastDiag && lastDiag.status === 'exclusive_locked') {
        const holder = lastDiag.holder || tr('其他音频程序');
        const hasDis = !!(lastDiag.disabledVirtual);
        const advice = hasDis
          ? tr(`建议在虚拟声卡中将硬件输出改用 MME 共享模式，或在系统声音里启用「${lastDiag.disabledVirtual}」并选为输出。`)
          : tr('建议在虚拟声卡/DAW 中改用 MME/WASAPI 共享模式，或在下方切换其他输出设备。');
        popWarn.innerHTML = '';
        const tDiv = document.createElement('div');
        tDiv.className = 'audio-out-warn-title';
        tDiv.textContent = tr(`⚠ 当前输出正被 ${holder} 独占导致无声`);
        const dDiv = document.createElement('div');
        dDiv.textContent = advice;
        popWarn.appendChild(tDiv);
        popWarn.appendChild(dDiv);
        if (sb && typeof sb.invoke === 'function') {
          const ops = document.createElement('div');
          ops.className = 'audio-out-warn-ops';
          const btnSys = document.createElement('button');
          btnSys.type = 'button';
          btnSys.className = 'pitch-pop-reset';
          btnSys.textContent = tr('打开系统声音设置');
          btnSys.addEventListener('click', (e) => {
            e.stopPropagation();
            void sb.invoke('audio:open-sound-settings').catch(() => {});
          });
          ops.appendChild(btnSys);
          popWarn.appendChild(ops);
        }
        popWarn.classList.remove('hidden');
      } else if (lastDiag && lastDiag.status === 'endpoint_muted') {
        popWarn.innerHTML = '';
        const tDiv = document.createElement('div');
        tDiv.className = 'audio-out-warn-title';
        tDiv.textContent = tr('⚠ 系统音量混合器中当前设备已静音或音量为 0%');
        popWarn.appendChild(tDiv);
        popWarn.classList.remove('hidden');
      } else {
        popWarn.classList.add('hidden');
        popWarn.innerHTML = '';
      }
    }

    if (btnQuick) {
      const isCustom = !!selectedId && devices.some((d) => d.deviceId === selectedId);
      const isWarn = !!(lastDiag && (lastDiag.status === 'exclusive_locked' || lastDiag.status === 'endpoint_muted'));
      btnQuick.classList.toggle('custom-out', isCustom);
      btnQuick.classList.toggle('active', popOpen);
      btnQuick.classList.toggle('out-warn', isWarn);
      const sep = isZh() ? '：' : ': ';
      btnQuick.title = isWarn
        ? tr('输出设备可能被独占或静音，点击查看详情')
        : `${tr('切换音频输出设备')}${sep}${activeDeviceLabel()}`;
    }

    if (popList) {
      popList.innerHTML = '';
      const allRows = [
        { deviceId: '', label: defaultOptionLabel(), isDefault: true },
        ...devices
      ];
      for (const row of allRows) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'audio-out-item' + (row.deviceId === selectedId ? ' on' : '');
        btn.dataset.deviceId = row.deviceId;
        btn.setAttribute('data-i18n-skip', '1');
        btn.innerHTML = `<span class="audio-out-dot" aria-hidden="true"></span><span class="audio-out-name"></span>`;
        btn.querySelector('.audio-out-name').textContent = row.label;
        btn.title = row.label;
        btn.addEventListener('click', () => {
          void selectDevice(row.deviceId, row.isDefault ? '' : row.label);
          togglePop(false);
        });
        popList.appendChild(btn);
      }
    }
  }

  async function enumerate({ applySaved = false, checkHotplug = false } = {}) {
    if (!supported) {
      devices = [];
      renderUI();
      return devices;
    }
    let raw = [];
    try {
      raw = await navigator.mediaDevices.enumerateDevices();
    } catch {
      raw = [];
    }
    defaultRawLabel = '';
    const seen = new Set();
    const list = [];
    let idx = 0;
    for (const d of raw) {
      if (!d || d.kind !== 'audiooutput') continue;
      if (d.deviceId === 'default') {
        if (d.label) defaultRawLabel = d.label;
        continue;
      }
      if (!d.deviceId || seen.has(d.deviceId)) continue;
      seen.add(d.deviceId);
      list.push({
        deviceId: d.deviceId,
        label: cleanLabel(d.label, idx++)
      });
    }
    const prevIds = knownIds;
    const nextIds = new Set(list.map((d) => d.deviceId));
    const newlyAdded = hasInitialEnum ? list.filter((d) => !prevIds.has(d.deviceId)) : [];
    knownIds = nextIds;
    hasInitialEnum = true;
    devices = list;

    if (selectedId) {
      const exact = devices.find((d) => d.deviceId === selectedId);
      if (exact) {
        selectedLabel = exact.label;
        if (applySaved) await applyToAll(selectedId);
      } else {
        // 检查是否因 USB 重新插拔换了 deviceId 但同名设备已恢复
        const byLabel = selectedLabel ? devices.find((d) => d.label === selectedLabel) : null;
        if (byLabel) {
          selectedId = byLabel.deviceId;
          savePref();
          await applyToAll(selectedId);
        } else if (checkHotplug || applySaved) {
          // 3.6.3 USB 声卡瞬时掉线或未就绪时，仅运行时临时回退默认输出，不覆盖本地已保存偏好，插回后自动恢复
          await applyToAll('');
          if (checkHotplug && typeof toast === 'function') {
            toast(tr('所选音频输出设备已断开，已临时切回系统默认输出（重连后自动恢复）'));
          }
        }
      }
    } else if (applySaved) {
      await applyToAll('');
    }

    if (checkHotplug && newlyAdded.length && typeof toast === 'function') {
      const sep = isZh() ? '：' : ': ';
      toast(`${tr('检测到新音频输出设备')}${sep}${newlyAdded[0].label}`, 2800);
    }

    renderUI();
    return devices;
  }

  async function selectDevice(deviceId, label = '', { silent = false, persist = true } = {}) {
    const wantId = String(deviceId || '');
    const hit = devices.find((d) => d.deviceId === wantId);
    const wantLabel = wantId ? (label || (hit && hit.label) || '') : '';
    const ok = await applyToAll(wantId);
    if (!ok && wantId) {
      selectedId = '';
      selectedLabel = '';
      if (persist) savePref();
      await applyToAll('');
      renderUI();
      if (!silent && typeof toast === 'function') {
        toast(tr('无法切换到该音频输出设备，已切回系统默认输出'));
      }
      return false;
    }
    selectedId = wantId;
    selectedLabel = wantLabel;
    lastDiag = null;
    lastPlayDiagKey = '';
    if (persist) savePref();
    renderUI();
    if (!silent && typeof toast === 'function') {
      toast(`${tr('已切换音频输出')}${isZh() ? '：' : ': '}${activeDeviceLabel()}`);
    }
    if (!silent) void diagnoseCurrentOutput({ force: true, silent: false });
    return true;
  }

  function activeRawDeviceName() {
    if (!selectedId) {
      return defaultRawLabel
        ? defaultRawLabel.replace(/^Default\s*[-–—:]\s*/i, '').replace(/^默认\s*[-–—:]\s*/, '').trim()
        : '';
    }
    const hit = devices.find((d) => d.deviceId === selectedId);
    return (hit && hit.label) || selectedLabel || '';
  }

  async function diagnoseCurrentOutput({ force = false, silent = true } = {}) {
    if (!sb || typeof sb.invoke !== 'function') return null;
    try {
      const res = await sb.invoke('audio:diagnose-output', { deviceLabel: activeRawDeviceName(), force }).catch(() => null);
      if (!res || !res.ok) return null;
      lastDiag = res;
      renderUI();
      if (!silent && typeof toast === 'function') {
        if (res.status === 'exclusive_locked') {
          const holder = res.holder || tr('其他音频程序');
          const msg = res.disabledVirtual
            ? tr(`输出设备正被 ${holder} 独占导致无声：请改用 MME 共享模式，或在系统声音中启用「${res.disabledVirtual}」`)
            : tr(`输出设备正被 ${holder} 独占导致无声：请在虚拟声卡/DAW 改用 MME 共享模式或切换输出设备`);
          toast(msg, {
            ms: 7000,
            action: { label: '打开声音设置', run: () => sb.invoke('audio:open-sound-settings').catch(() => {}) }
          });
        } else if (res.status === 'endpoint_muted') {
          toast(tr('系统声音设置中当前输出设备已静音或音量为 0%'), 4500);
        }
      }
      return res;
    } catch {
      return null;
    }
  }

  function checkOnPlay() {
    const key = selectedId || '__default__';
    const now = Date.now();
    if (lastPlayDiagKey === key && (now - lastPlayDiagAt) < 25000) return;
    lastPlayDiagKey = key;
    lastPlayDiagAt = now;
    void diagnoseCurrentOutput({ force: false, silent: false });
  }

  async function playTestTone() {
    if (!player || !player.ctx) return false;
    try {
      const ctx = player.ctx;
      if (ctx.state === 'suspended') await ctx.resume();
      const now = ctx.currentTime + 0.015;
      const playNote = (freq, start, dur) => {
        const osc = ctx.createOscillator();
        const env = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        env.gain.setValueAtTime(0.0001, start);
        env.gain.exponentialRampToValueAtTime(0.14, start + 0.018);
        env.gain.exponentialRampToValueAtTime(0.0001, start + dur);
        osc.connect(env);
        env.connect(player.gain || ctx.destination);
        osc.start(start);
        osc.stop(start + dur + 0.02);
      };
      playNote(523.25, now, 0.14);
      playNote(659.25, now + 0.13, 0.18);
      const diag = await diagnoseCurrentOutput({ force: true, silent: false });
      if (!diag || diag.status === 'ok') {
        if (typeof toast === 'function') toast(`${tr('测试发声')}${isZh() ? '：' : ': '}${activeDeviceLabel()}`, 1800);
      }
      return true;
    } catch {
      return false;
    }
  }

  function positionPop() {
    if (!popEl || !btnQuick) return;
    const br = btnQuick.getBoundingClientRect();
    const popW = Math.min(310, Math.max(240, window.innerWidth - 16));
    popEl.style.width = popW + 'px';
    const left = Math.max(8, Math.min(window.innerWidth - popW - 8, Math.round(br.right - popW)));
    popEl.style.left = left + 'px';
    popEl.style.bottom = Math.max(46, Math.round(window.innerHeight - br.top + 8)) + 'px';
    popEl.style.top = 'auto';
  }

  function togglePop(force) {
    if (!popEl) return;
    const next = typeof force === 'boolean' ? force : !popOpen;
    if (next && typeof closeOtherDrawers === 'function') closeOtherDrawers('audioOut');
    popOpen = next;
    popEl.classList.toggle('hidden', !popOpen);
    if (btnQuick) btnQuick.classList.toggle('active', popOpen);
    if (popOpen) {
      positionPop();
      void enumerate();
      void diagnoseCurrentOutput({ force: true, silent: true });
    }
  }

  if (selEl) {
    selEl.addEventListener('change', () => {
      const id = selEl.value || '';
      const hit = devices.find((d) => d.deviceId === id);
      void selectDevice(id, hit ? hit.label : '');
    });
  }
  if (btnRefresh) {
    btnRefresh.addEventListener('click', async () => {
      await enumerate();
      if (typeof toast === 'function') toast(`${tr('已刷新音频设备')}（${devices.length}）`, 1800);
    });
  }
  if (btnTest) btnTest.addEventListener('click', () => void playTestTone());
  if (popRefresh) {
    popRefresh.addEventListener('click', async (e) => {
      e.stopPropagation();
      await enumerate();
      if (typeof toast === 'function') toast(`${tr('已刷新音频设备')}（${devices.length}）`, 1600);
    });
  }
  if (popTest) {
    popTest.addEventListener('click', (e) => {
      e.stopPropagation();
      void playTestTone();
    });
  }
  if (btnQuick) {
    btnQuick.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePop();
    });
  }

  document.addEventListener('pointerdown', (e) => {
    if (!popOpen || !popEl) return;
    if (popEl.contains(e.target) || (btnQuick && btnQuick.contains(e.target))) return;
    togglePop(false);
  }, true);

  window.addEventListener('resize', () => {
    if (popOpen) positionPop();
  });

  function stopOpenPoll() {
    if (openPollTimer) { clearInterval(openPollTimer); openPollTimer = 0; }
  }
  function startOpenPoll() {
    stopOpenPoll();
    openPollTimer = setInterval(() => {
      if (!popOpen) { stopOpenPoll(); return; }
      void enumerate({ checkHotplug: true });
    }, 3000);
  }

  function scheduleStaggeredRefresh() {
    if (deviceChangeTimer) clearTimeout(deviceChangeTimer);
    if (deviceChangeTimer2) clearTimeout(deviceChangeTimer2);
    deviceChangeTimer = setTimeout(() => {
      deviceChangeTimer = 0;
      void enumerate({ checkHotplug: true });
    }, 260);
    // 3.3.0 二次阶梯复查：专治后开虚拟声卡 / USB 声卡 WASAPI 端点注册慢半拍的问题
    deviceChangeTimer2 = setTimeout(() => {
      deviceChangeTimer2 = 0;
      void enumerate({ checkHotplug: true });
    }, 1250);
  }

  if (supported && navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', scheduleStaggeredRefresh);
  }
  // 3.3.0 / 3.7.0 窗口重新聚焦或切回前台时合并防抖静默刷新音频设备（避免切回瞬间同步二次枚举造成卡顿）
  function scheduleFocusAudioRefresh() {
    if (Date.now() - lastFocusEnumAt < 5000) return;
    if (focusRefreshTimer) clearTimeout(focusRefreshTimer);
    focusRefreshTimer = setTimeout(() => {
      focusRefreshTimer = 0;
      if (document.hidden) return;
      lastFocusEnumAt = Date.now();
      void enumerate({ checkHotplug: true });
    }, 600);
  }
  window.addEventListener('focus', scheduleFocusAudioRefresh);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleFocusAudioRefresh();
  });
  const btnSettingsEl = document.getElementById('btnSettings');
  if (btnSettingsEl) btnSettingsEl.addEventListener('click', () => void enumerate({ checkHotplug: true }));

  // 语言切换后刷新文案
  if (typeof onLangChange === 'function') onLangChange(() => renderUI());
  window.addEventListener('sb:lang-changed', () => renderUI());

  void enumerate({ applySaved: true });

  return {
    refresh: () => enumerate(),
    selectDevice,
    applyToContext,
    playTestTone,
    diagnoseCurrentOutput,
    checkOnPlay,
    togglePop,
    isPopOpen: () => popOpen,
    getState: () => ({
      supported,
      selectedId,
      selectedLabel: activeDeviceLabel(),
      lastDiag,
      devices: devices.slice()
    })
  };
}
