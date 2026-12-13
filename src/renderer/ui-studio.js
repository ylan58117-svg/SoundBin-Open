'use strict';

/* ==========================================================================
   ui-studio.js — 主题视觉引擎、三态窗口切换器与实时频谱/电平分析模块 (2.1.0)
   
   职责分离：独立于 app.js，负责：
   1. 4 套专业主题（Studio Pro / Modern Minimal / Cyber Audio / Light Studio）切换与持久化
   2. 顶栏「普通 / 置顶悬浮 / 贴边隐藏」三态窗口工作流切换器
   3. 实时对数频谱仪（Live Spectrum MVP）与底部总输出实时电平表（Output Meter）
   ========================================================================== */

import { tPair } from './i18n.js';

export const STUDIO_THEMES = [
  {
    id: 'obsidian-acoustic',
    name: '黑曜石声学',
    tag: '2.1.6 首推 · 硬件质感',
    desc: '深空黑曜石多层级硬件机架、1px 顶边微光与示波器波形甲板，与方案一图标浑然一体',
    swatches: ['#05080f', '#101624', '#46a8ff', '#32e6a4'],
    overlay: { color: '#070b14', symbolColor: '#9eb2cc', height: 42 },
    wave: {
      bg: '#05080f',
      rulerBg: '#090e1a',
      rulerLine: 'rgba(130, 178, 255, 0.11)',
      rulerText: 'rgba(176, 206, 245, 0.50)',
      grid: 'rgba(130, 178, 255, 0.06)',
      zeroLine: 'rgba(130, 178, 255, 0.09)',
      tintL: '70, 168, 255',
      tintR: '110, 126, 255',
      strokeL: 'rgba(134, 214, 255, 0.88)',
      strokeR: 'rgba(154, 168, 255, 0.72)',
      laneBadgeBg: 'rgba(6, 10, 18, 0.84)',
      laneBadgeTx: 'rgba(198, 226, 255, 0.86)',
      playedFill: 'rgba(50, 230, 164, 0.095)',
      playedGlow: 'rgba(50, 230, 164, 0.28)',
      hoverLine: 'rgba(204, 228, 255, 0.28)',
      head: '#ff6454',
      headBubble: 'rgba(255, 100, 84, 0.96)',
      headText: '#1a0807',
      selDim: 'rgba(3, 5, 10, 0.54)',
      selStroke: '#ffb454',
      selPillBg: 'rgba(255, 180, 84, 0.20)',
      selPillTx: '#ffd085',
      specLine: '#52b8ff',
      specFillTop: 'rgba(82, 184, 255, 0.34)',
      specFillBot: 'rgba(110, 126, 255, 0.03)',
      specPeak: 'rgba(50, 230, 164, 0.80)'
    }
  },
  {
    id: 'studio-pro',
    name: 'Studio Pro',
    tag: '经典 · 演播室暗色',
    desc: '深邃石墨黑蓝层级与高对比度读数，适合双屏对轨与长时间审听',
    swatches: ['#090d14', '#161e2b', '#3b9eff', '#2ee59d'],
    overlay: { color: '#0c1017', symbolColor: '#96a5b8', height: 42 },
    wave: {
      bg: '#070a0f',
      rulerBg: '#0b1018',
      rulerLine: 'rgba(155, 185, 225, 0.09)',
      rulerText: 'rgba(185, 208, 235, 0.46)',
      grid: 'rgba(155, 185, 225, 0.055)',
      zeroLine: 'rgba(155, 185, 225, 0.06)',
      tintL: '59, 158, 255',
      tintR: '45, 138, 235',
      strokeL: 'rgba(146, 206, 255, 0.76)',
      strokeR: 'rgba(116, 182, 242, 0.62)',
      laneBadgeBg: 'rgba(8, 11, 16, 0.78)',
      laneBadgeTx: 'rgba(196, 220, 248, 0.78)',
      playedFill: 'rgba(46, 229, 157, 0.085)',
      playedGlow: 'rgba(46, 229, 157, 0.22)',
      hoverLine: 'rgba(210, 228, 250, 0.24)',
      head: '#ff6b5b',
      headBubble: 'rgba(255, 107, 91, 0.94)',
      headText: '#1a0b09',
      selDim: 'rgba(3, 5, 9, 0.50)',
      selStroke: '#ffb454',
      selPillBg: 'rgba(255, 180, 84, 0.18)',
      selPillTx: '#ffc270',
      specLine: '#4da6ff',
      specFillTop: 'rgba(77, 166, 255, 0.30)',
      specFillBot: 'rgba(77, 166, 255, 0.02)',
      specPeak: 'rgba(46, 229, 157, 0.72)'
    }
  },
  {
    id: 'modern-minimal',
    name: 'Modern Minimal',
    tag: '柔和 · 现代极简',
    desc: '低视觉噪点的中性炭灰界面，柔和对比与舒展圆角',
    swatches: ['#121316', '#1e2026', '#6ea8fe', '#42d392'],
    overlay: { color: '#15171c', symbolColor: '#a3aab7', height: 42 },
    wave: {
      bg: '#0e1014',
      rulerBg: '#14171d',
      rulerLine: 'rgba(255, 255, 255, 0.07)',
      rulerText: 'rgba(210, 218, 230, 0.44)',
      grid: 'rgba(255, 255, 255, 0.045)',
      zeroLine: 'rgba(255, 255, 255, 0.055)',
      tintL: '110, 168, 254',
      tintR: '94, 148, 232',
      strokeL: 'rgba(172, 206, 255, 0.72)',
      strokeR: 'rgba(148, 186, 240, 0.58)',
      laneBadgeBg: 'rgba(14, 16, 20, 0.80)',
      laneBadgeTx: 'rgba(215, 224, 238, 0.75)',
      playedFill: 'rgba(66, 211, 146, 0.08)',
      playedGlow: 'rgba(66, 211, 146, 0.20)',
      hoverLine: 'rgba(255, 255, 255, 0.22)',
      head: '#ff7b72',
      headBubble: 'rgba(255, 123, 114, 0.94)',
      headText: '#1f0c0a',
      selDim: 'rgba(8, 9, 12, 0.48)',
      selStroke: '#f5b759',
      selPillBg: 'rgba(245, 183, 89, 0.18)',
      selPillTx: '#ffd085',
      specLine: '#7ab0ff',
      specFillTop: 'rgba(122, 176, 255, 0.26)',
      specFillBot: 'rgba(122, 176, 255, 0.02)',
      specPeak: 'rgba(66, 211, 146, 0.68)'
    }
  },
  {
    id: 'cyber-audio',
    name: 'Cyber Audio',
    tag: '电光 · 赛博声学',
    desc: '深空暗底搭配电光青与霓虹紫双色声道包络，科技感拉满',
    swatches: ['#060811', '#11162b', '#00e5ff', '#a855f7'],
    overlay: { color: '#090c18', symbolColor: '#7dd3fc', height: 42 },
    wave: {
      bg: '#050710',
      rulerBg: '#090d1b',
      rulerLine: 'rgba(0, 229, 255, 0.12)',
      rulerText: 'rgba(140, 232, 255, 0.52)',
      grid: 'rgba(0, 229, 255, 0.06)',
      zeroLine: 'rgba(168, 85, 247, 0.10)',
      tintL: '0, 229, 255',
      tintR: '168, 85, 247',
      strokeL: 'rgba(103, 242, 255, 0.82)',
      strokeR: 'rgba(208, 146, 255, 0.74)',
      laneBadgeBg: 'rgba(6, 9, 20, 0.82)',
      laneBadgeTx: 'rgba(130, 238, 255, 0.85)',
      playedFill: 'rgba(0, 245, 160, 0.085)',
      playedGlow: 'rgba(0, 245, 160, 0.25)',
      hoverLine: 'rgba(0, 229, 255, 0.32)',
      head: '#ff3d8b',
      headBubble: 'rgba(255, 61, 139, 0.94)',
      headText: '#ffffff',
      selDim: 'rgba(3, 4, 10, 0.55)',
      selStroke: '#fbbf24',
      selPillBg: 'rgba(251, 191, 36, 0.18)',
      selPillTx: '#fde68a',
      specLine: '#00e5ff',
      specFillTop: 'rgba(0, 229, 255, 0.30)',
      specFillBot: 'rgba(168, 85, 247, 0.03)',
      specPeak: 'rgba(255, 61, 139, 0.80)'
    }
  },
  {
    id: 'light-studio',
    name: 'Light Studio',
    tag: '日光 · 明亮工作室',
    desc: '清爽纸白与银灰分层，高可读深色字迹，适合明亮办公环境',
    swatches: ['#f4f6fa', '#ffffff', '#1a73e8', '#0ea568'],
    overlay: { color: '#f1f4f9', symbolColor: '#374151', height: 42 },
    wave: {
      bg: '#f2f6fb',
      rulerBg: '#e7edf6',
      rulerLine: 'rgba(20, 35, 60, 0.10)',
      rulerText: 'rgba(35, 52, 78, 0.62)',
      grid: 'rgba(20, 35, 60, 0.065)',
      zeroLine: 'rgba(20, 35, 60, 0.085)',
      tintL: '26, 115, 232',
      tintR: '59, 130, 246',
      strokeL: 'rgba(18, 92, 198, 0.84)',
      strokeR: 'rgba(42, 114, 222, 0.70)',
      laneBadgeBg: 'rgba(255, 255, 255, 0.86)',
      laneBadgeTx: 'rgba(25, 42, 68, 0.85)',
      playedFill: 'rgba(14, 165, 104, 0.10)',
      playedGlow: 'rgba(14, 165, 104, 0.24)',
      hoverLine: 'rgba(20, 35, 60, 0.26)',
      head: '#e03e31',
      headBubble: 'rgba(224, 62, 49, 0.95)',
      headText: '#ffffff',
      selDim: 'rgba(15, 23, 42, 0.14)',
      selStroke: '#d97706',
      selPillBg: 'rgba(217, 119, 6, 0.15)',
      selPillTx: '#92400e',
      specLine: '#1a73e8',
      specFillTop: 'rgba(26, 115, 232, 0.24)',
      specFillBot: 'rgba(26, 115, 232, 0.02)',
      specPeak: 'rgba(14, 165, 104, 0.78)'
    }
  },
  {
    id: 'aurora-synth',
    name: '极光合成器',
    tag: '2.1.7 多彩 · 极光频谱',
    desc: '深海靛蓝基底融合极光青、洋红与翡翠三色声学光晕，层次丰盈而不刺眼',
    swatches: ['#070918', '#151936', '#22d3ee', '#e879f9'],
    overlay: { color: '#090c1f', symbolColor: '#a5b4fc', height: 42 },
    wave: {
      bg: '#060816',
      rulerBg: '#0b0e24',
      rulerLine: 'rgba(125, 211, 252, 0.12)',
      rulerText: 'rgba(165, 214, 255, 0.56)',
      grid: 'rgba(167, 139, 250, 0.065)',
      zeroLine: 'rgba(232, 121, 249, 0.11)',
      tintL: '34, 211, 238',
      tintR: '232, 121, 249',
      strokeL: 'rgba(103, 232, 249, 0.90)',
      strokeR: 'rgba(240, 171, 252, 0.76)',
      laneBadgeBg: 'rgba(8, 10, 26, 0.85)',
      laneBadgeTx: 'rgba(186, 230, 253, 0.88)',
      playedFill: 'rgba(52, 211, 153, 0.10)',
      playedGlow: 'rgba(52, 211, 153, 0.30)',
      hoverLine: 'rgba(196, 181, 253, 0.30)',
      head: '#fb7185',
      headBubble: 'rgba(251, 113, 133, 0.96)',
      headText: '#ffffff',
      selDim: 'rgba(4, 5, 14, 0.54)',
      selStroke: '#fbbf24',
      selPillBg: 'rgba(251, 191, 36, 0.20)',
      selPillTx: '#fde68a',
      specLine: '#22d3ee',
      specFillTop: 'rgba(34, 211, 238, 0.36)',
      specFillBot: 'rgba(232, 121, 249, 0.04)',
      specPeak: 'rgba(232, 121, 249, 0.85)'
    }
  },
  {
    id: 'warm-console',
    name: '模拟控台',
    tag: '2.1.7 暖调 · 复古硬件',
    desc: '深咖炭黑模拟台质感配琥珀鎏金与鼠尾草绿电平，致敬经典录音棚控台',
    swatches: ['#100d0b', '#201a16', '#f59e0b', '#34d399'],
    overlay: { color: '#14100d', symbolColor: '#d6c3ae', height: 42 },
    wave: {
      bg: '#0d0a08',
      rulerBg: '#17120e',
      rulerLine: 'rgba(245, 190, 120, 0.11)',
      rulerText: 'rgba(230, 198, 162, 0.54)',
      grid: 'rgba(245, 190, 120, 0.06)',
      zeroLine: 'rgba(245, 190, 120, 0.09)',
      tintL: '245, 158, 11',
      tintR: '251, 146, 60',
      strokeL: 'rgba(253, 211, 128, 0.88)',
      strokeR: 'rgba(253, 186, 116, 0.72)',
      laneBadgeBg: 'rgba(18, 13, 10, 0.86)',
      laneBadgeTx: 'rgba(254, 215, 170, 0.88)',
      playedFill: 'rgba(52, 211, 153, 0.09)',
      playedGlow: 'rgba(52, 211, 153, 0.26)',
      hoverLine: 'rgba(254, 215, 170, 0.28)',
      head: '#ef4444',
      headBubble: 'rgba(239, 68, 68, 0.95)',
      headText: '#ffffff',
      selDim: 'rgba(8, 6, 4, 0.54)',
      selStroke: '#34d399',
      selPillBg: 'rgba(52, 211, 153, 0.18)',
      selPillTx: '#a7f3d0',
      specLine: '#f59e0b',
      specFillTop: 'rgba(245, 158, 11, 0.34)',
      specFillBot: 'rgba(251, 146, 60, 0.03)',
      specPeak: 'rgba(52, 211, 153, 0.82)'
    }
  },
  {
    id: 'apple-light',
    name: 'macOS 浅色',
    tag: '3.0 苹果风 · Finder 浅色',
    desc: '通透磨砂浅灰侧栏、纯白清单与苹果蓝胶囊控件，致敬 macOS / Logic Pro 极简美学',
    swatches: ['#f5f5f7', '#ffffff', '#007aff', '#34c759'],
    overlay: { color: '#f5f5f7', symbolColor: '#1d1d1f', height: 42 },
    wave: {
      bg: '#f7f8fa',
      rulerBg: '#eef0f4',
      rulerLine: 'rgba(60, 60, 67, 0.11)',
      rulerText: 'rgba(60, 60, 67, 0.56)',
      grid: 'rgba(60, 60, 67, 0.06)',
      zeroLine: 'rgba(60, 60, 67, 0.09)',
      tintL: '0, 122, 255',
      tintR: '88, 86, 214',
      strokeL: 'rgba(0, 112, 240, 0.86)',
      strokeR: 'rgba(88, 86, 214, 0.70)',
      laneBadgeBg: 'rgba(255, 255, 255, 0.88)',
      laneBadgeTx: 'rgba(29, 29, 31, 0.84)',
      playedFill: 'rgba(52, 199, 89, 0.11)',
      playedGlow: 'rgba(52, 199, 89, 0.24)',
      hoverLine: 'rgba(60, 60, 67, 0.24)',
      head: '#ff3b30',
      headBubble: 'rgba(255, 59, 48, 0.95)',
      headText: '#ffffff',
      selDim: 'rgba(29, 29, 31, 0.16)',
      selStroke: '#ff9500',
      selPillBg: 'rgba(255, 149, 0, 0.16)',
      selPillTx: '#b25e00',
      specLine: '#007aff',
      specFillTop: 'rgba(0, 122, 255, 0.24)',
      specFillBot: 'rgba(88, 86, 214, 0.02)',
      specPeak: 'rgba(52, 199, 89, 0.78)'
    }
  },
  {
    id: 'apple-dark',
    name: 'macOS 深色',
    tag: '3.0 苹果风 · Logic 深色',
    desc: '深炭磨砂侧栏、1px 极细描边与 Apple Dark 蓝绿配色，柔和耐看的苹果暗黑工作台',
    swatches: ['#1c1c1e', '#2c2c2e', '#0a84ff', '#30d158'],
    overlay: { color: '#1c1c1e', symbolColor: '#e5e5ea', height: 42 },
    wave: {
      bg: '#141416',
      rulerBg: '#1c1c1e',
      rulerLine: 'rgba(235, 235, 245, 0.10)',
      rulerText: 'rgba(235, 235, 245, 0.48)',
      grid: 'rgba(235, 235, 245, 0.055)',
      zeroLine: 'rgba(235, 235, 245, 0.08)',
      tintL: '10, 132, 255',
      tintR: '100, 210, 255',
      strokeL: 'rgba(64, 156, 255, 0.88)',
      strokeR: 'rgba(100, 210, 255, 0.72)',
      laneBadgeBg: 'rgba(28, 28, 30, 0.86)',
      laneBadgeTx: 'rgba(235, 235, 245, 0.86)',
      playedFill: 'rgba(48, 209, 88, 0.10)',
      playedGlow: 'rgba(48, 209, 88, 0.25)',
      hoverLine: 'rgba(235, 235, 245, 0.26)',
      head: '#ff453a',
      headBubble: 'rgba(255, 69, 58, 0.95)',
      headText: '#ffffff',
      selDim: 'rgba(0, 0, 0, 0.50)',
      selStroke: '#ff9f0a',
      selPillBg: 'rgba(255, 159, 10, 0.18)',
      selPillTx: '#ffd166',
      specLine: '#0a84ff',
      specFillTop: 'rgba(10, 132, 255, 0.30)',
      specFillBot: 'rgba(100, 210, 255, 0.03)',
      specPeak: 'rgba(48, 209, 88, 0.82)'
    }
  }
];

const THEME_STORAGE_KEY = 'sbStudioTheme';
const APPEARANCE_KEY = 'sbAppearanceV1';
let currentThemeId = 'obsidian-acoustic';
let appearanceState = { accentSync: true, surface: 'rack', density: 'normal', waveStyle: 'glow', bgMood: 'obsidian', accentPalette: 'tech-blue' };

const ACCENT_WAVE_OVERRIDES = {
  'tech-blue': { tintL: '70, 168, 255', tintR: '110, 126, 255', strokeL: 'rgba(134, 214, 255, 0.88)', strokeR: 'rgba(154, 168, 255, 0.72)', specLine: '#52b8ff', specFillTop: 'rgba(82, 184, 255, 0.34)' },
  'future-purple': { tintL: '192, 132, 252', tintR: '139, 92, 246', strokeL: 'rgba(226, 178, 255, 0.88)', strokeR: 'rgba(178, 138, 255, 0.72)', specLine: '#c084fc', specFillTop: 'rgba(192, 132, 252, 0.34)' },
  'geek-teal': { tintL: '45, 212, 191', tintR: '14, 165, 233', strokeL: 'rgba(126, 246, 230, 0.88)', strokeR: 'rgba(104, 212, 245, 0.72)', specLine: '#2dd4bf', specFillTop: 'rgba(45, 212, 191, 0.34)' },
  'vibrant-orange': { tintL: '251, 146, 60', tintR: '245, 158, 11', strokeL: 'rgba(255, 198, 128, 0.90)', strokeR: 'rgba(255, 168, 96, 0.72)', specLine: '#fb923c', specFillTop: 'rgba(251, 146, 60, 0.34)' },
  'crimson-rose': { tintL: '251, 113, 133', tintR: '232, 121, 249', strokeL: 'rgba(253, 164, 175, 0.90)', strokeR: 'rgba(240, 171, 252, 0.74)', specLine: '#fb7185', specFillTop: 'rgba(251, 113, 133, 0.34)' },
  'cyber-gold': { tintL: '245, 158, 11', tintR: '250, 204, 21', strokeL: 'rgba(253, 224, 71, 0.90)', strokeR: 'rgba(251, 191, 36, 0.74)', specLine: '#f59e0b', specFillTop: 'rgba(245, 158, 11, 0.34)' },
  'emerald-aurora': { tintL: '52, 211, 153', tintR: '34, 211, 238', strokeL: 'rgba(110, 231, 183, 0.90)', strokeR: 'rgba(103, 232, 249, 0.74)', specLine: '#34d399', specFillTop: 'rgba(52, 211, 153, 0.34)' }
};

export function getActiveTheme() {
  return STUDIO_THEMES.find((t) => t.id === currentThemeId) || STUDIO_THEMES[0];
}

export function getWavePalette() {
  const base = getActiveTheme().wave;
  if (currentThemeId !== 'light-studio' && currentThemeId !== 'apple-light' && currentThemeId !== 'apple-dark' && appearanceState.accentSync && ACCENT_WAVE_OVERRIDES[appearanceState.accentPalette]) {
    return { ...base, ...ACCENT_WAVE_OVERRIDES[appearanceState.accentPalette], waveStyle: appearanceState.waveStyle };
  }
  return { ...base, waveStyle: appearanceState.waveStyle };
}

export function applyStudioTheme(themeId, { sb, wave, onThemeChanged } = {}) {
  const found = STUDIO_THEMES.find((t) => t.id === themeId) || STUDIO_THEMES[0];
  currentThemeId = found.id;
  document.documentElement.dataset.theme = found.id;
  try { localStorage.setItem(THEME_STORAGE_KEY, found.id); } catch { /* ignore */ }

  if (sb && typeof sb.invoke === 'function') {
    sb.invoke('window:theme', found.overlay).catch(() => {});
  }
  if (wave && typeof wave.markDirty === 'function') {
    wave.markDirty();
  }
  if (typeof onThemeChanged === 'function') {
    onThemeChanged(found);
  }
  return found;
}

export function initThemePopover({ btnTheme, sb, wave, toast }) {
  let saved = 'obsidian-acoustic';
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY);
    if (raw && STUDIO_THEMES.some((t) => t.id === raw)) saved = raw;
  } catch { /* ignore */ }

  let popover = document.getElementById('themePopover');
  if (!popover) {
    popover = document.createElement('div');
    popover.id = 'themePopover';
    popover.className = 'theme-popover hidden';
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', '界面主题');
    document.body.appendChild(popover);
  }

  const buildCardsInto = (container, compact = false) => {
    if (!container) return;
    container.textContent = '';
    for (const t of STUDIO_THEMES) {
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'theme-card' + (compact ? ' compact' : '') + (t.id === currentThemeId ? ' active' : '');
      card.dataset.themeId = t.id;
      const sw = document.createElement('div');
      sw.className = 'theme-swatches';
      for (const c of t.swatches) {
        const dot = document.createElement('i');
        dot.style.background = c;
        sw.appendChild(dot);
      }
      const meta = document.createElement('div');
      meta.className = 'theme-meta';
      meta.innerHTML = `<div class="theme-title"><b>${t.name}</b><span>${t.tag}</span></div><p>${t.desc}</p>`;
      card.append(sw, meta);
      card.addEventListener('click', () => {
        applyStudioTheme(t.id, { sb, wave, onThemeChanged: renderCards });
        if (toast) toast(`已切换主题：${t.name}`);
      });
      container.appendChild(card);
    }
  };

  const renderCards = () => {
    popover.textContent = '';
    const head = document.createElement('div');
    head.className = 'theme-pop-head';
    head.innerHTML = '<span>界面主题</span><em>设置 → 个性化可精调材质</em>';
    popover.appendChild(head);
    const list = document.createElement('div');
    list.className = 'theme-pop-list';
    buildCardsInto(list, false);
    popover.appendChild(list);
    const settingsGrid = document.getElementById('settingsThemeGrid');
    if (settingsGrid) {
      settingsGrid.className = 'settings-theme-list';
      buildCardsInto(settingsGrid, true);
    }
  };

  applyStudioTheme(saved, { sb, wave, onThemeChanged: renderCards });

  if (!btnTheme) return { setTheme: (id) => applyStudioTheme(id, { sb, wave, onThemeChanged: renderCards }) };

  const close = () => {
    popover.classList.add('hidden');
    btnTheme.classList.remove('active');
  };

  const toggle = (e) => {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    if (!popover.classList.contains('hidden')) {
      close();
      return;
    }
    renderCards();
    popover.classList.remove('hidden');
    btnTheme.classList.add('active');
    const r = btnTheme.getBoundingClientRect();
    const pw = popover.offsetWidth || 292;
    const left = Math.max(10, Math.min(r.right - pw, window.innerWidth - pw - 10));
    const top = Math.min(r.bottom + 8, window.innerHeight - (popover.offsetHeight || 280) - 10);
    popover.style.left = left + 'px';
    popover.style.top = top + 'px';
  };

  btnTheme.addEventListener('click', toggle);
  document.addEventListener('pointerdown', (e) => {
    if (popover.classList.contains('hidden')) return;
    if (popover.contains(e.target) || btnTheme.contains(e.target)) return;
    close();
  }, true);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !popover.classList.contains('hidden')) close();
  });

  return {
    setTheme: (id) => applyStudioTheme(id, { sb, wave, onThemeChanged: renderCards }),
    getTheme: () => currentThemeId
  };
}

/**
 * 顶栏三态窗口工作流切换器：
 * - normal：普通独立窗口
 * - float：始终置顶悬浮（与 DAW 同屏对轨时不掉到后台）
 * - dock：贴边自动隐藏侧栏
 */
export function initWindowModeBar({ bar, sb, getDockEnabled, setDockEnabled, toast }) {
  if (!bar) return { sync: () => {}, setMode: async () => {} };
  let curtainEnabled = false;
  let curtainCollapsed = false;
  let curtainEdge = 'top';

  const pill = document.getElementById('curtainPill');
  const handle = document.getElementById('curtainHandle');
  const dockExitBtn = document.getElementById('dockExitBtn');

  let savedListScrollTop = 0;
  let wasCurtainCollapsed = false;

  const sync = () => {
    const docked = !!(getDockEnabled && getDockEnabled());
    const mode = docked ? 'dock' : (curtainEnabled ? 'float' : 'normal');
    for (const btn of bar.querySelectorAll('[data-win-mode]')) {
      const on = btn.dataset.winMode === mode;
      btn.classList.toggle('active', on);
      btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
    const cActive = curtainEnabled && !docked;
    const nowCollapsed = cActive && curtainCollapsed;
    const listBody = document.getElementById('listBody');
    if (nowCollapsed && !wasCurtainCollapsed && listBody) {
      savedListScrollTop = listBody.scrollTop || 0;
    }
    document.body.classList.toggle('win-float-pinned', cActive);
    document.body.classList.toggle('curtain-mode', cActive);
    document.body.classList.toggle('curtain-collapsed', nowCollapsed);
    document.body.dataset.curtainEdge = curtainEdge;
    if (pill) pill.classList.toggle('hidden', !nowCollapsed);
    if (handle) {
      handle.classList.toggle('hidden', !(cActive && !curtainCollapsed));
      const arrow = curtainEdge === 'bottom' ? '▼' : curtainEdge === 'left' ? '◀' : curtainEdge === 'right' ? '▶' : '▲';
      handle.textContent = `${arrow} 收起窗帘`;
    }
    if (wasCurtainCollapsed && !nowCollapsed) {
      const restore = () => {
        const lb = document.getElementById('listBody');
        if (lb && savedListScrollTop > 0 && lb.clientHeight > 0) {
          lb.scrollTop = savedListScrollTop;
        }
        window.dispatchEvent(new CustomEvent('sb:curtain-expanded', { detail: { scrollTop: savedListScrollTop } }));
      };
      requestAnimationFrame(() => {
        restore();
        setTimeout(restore, 80);
      });
    }
    wasCurtainCollapsed = nowCollapsed;
    return mode;
  };

  const setMode = async (want, silent = false) => {
    const docked = !!(getDockEnabled && getDockEnabled());
    if (want === 'dock') {
      curtainEnabled = false;
      curtainCollapsed = false;
      if (sb) await sb.invoke('window:curtain-set', { enabled: false }).catch(() => {});
      if (!docked && setDockEnabled) await setDockEnabled(true);
      sync();
      if (!silent && toast) toast('已进入贴边侧栏模式（鼠标移开自动收起）');
      return;
    }
    if (docked && setDockEnabled) {
      await setDockEnabled(false);
    }
    if (want === 'float') {
      curtainEnabled = true;
      curtainCollapsed = false;
      if (sb) await sb.invoke('window:curtain-set', { enabled: true }).catch(() => {});
      sync();
      if (!silent && toast) toast('已进入顶部拉帘悬浮模式（点底部拉条或 Ctrl+Alt+C 收起/拉下）');
    } else {
      curtainEnabled = false;
      curtainCollapsed = false;
      if (sb) await sb.invoke('window:curtain-set', { enabled: false }).catch(() => {});
      sync();
      if (!silent && toast) toast('已恢复普通窗口模式');
    }
  };

  const toggleCurtain = async () => {
    if (!curtainEnabled || !sb) return;
    const r = await sb.invoke('window:curtain-toggle').catch(() => null);
    if (r && typeof r.collapsed === 'boolean') {
      curtainCollapsed = r.collapsed;
      sync();
    }
  };

  bar.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-win-mode]');
    if (!btn) return;
    void setMode(btn.dataset.winMode);
  });
  if (pill) pill.addEventListener('click', () => void toggleCurtain());
  if (handle) handle.addEventListener('click', () => void toggleCurtain());
  if (dockExitBtn) dockExitBtn.addEventListener('click', () => void setMode('normal'));

  if (sb && typeof sb.on === 'function') {
    sb.on('curtain:mode', (m) => {
      if (!m) return;
      curtainEnabled = !!m.enabled;
      curtainCollapsed = !!m.collapsed;
      if (m.edge) curtainEdge = m.edge;
      sync();
    });
  }
  if (sb) {
    sb.invoke('window:curtain-state').then((r) => {
      if (r && typeof r.enabled === 'boolean') {
        curtainEnabled = r.enabled;
        curtainCollapsed = !!r.collapsed;
        if (r.edge) curtainEdge = r.edge;
        sync();
      }
    }).catch(() => {});
  }

  sync();
  return {
    sync,
    setMode,
    toggleCurtain,
    getCurtainState: () => ({ enabled: curtainEnabled, collapsed: curtainCollapsed, edge: curtainEdge })
  };
}

/**
 * 实时对数频谱仪（Live Spectrum MVP）+ 底部总输出电平表（Output Meter）
 * 完全复用 Web Audio AnalyserNode，不重扫磁盘文件；暂停且电平归零后自动休眠 rAF。
 */
export function initAudioVisualizers({ player, waveWrap, chipLiveSpec, meterCanvas, isPlaying }) {
  if (!player || !player.analyser) return { setLiveSpec: () => {}, isLiveSpec: () => false };

  let liveOn = false;
  try { liveOn = localStorage.getItem('sbLiveSpec') === '1'; } catch { /* ignore */ }

  let specCanvas = document.getElementById('liveSpecCanvas');
  if (!specCanvas && waveWrap) {
    specCanvas = document.createElement('canvas');
    specCanvas.id = 'liveSpecCanvas';
    specCanvas.className = 'live-spec-canvas hidden';
    waveWrap.appendChild(specCanvas);
  }

  const analyser = player.analyser;
  const freqBins = new Float32Array(analyser.frequencyBinCount);
  const peakHold = new Float32Array(analyser.frequencyBinCount);
  peakHold.fill(-120);
  const timeBuf = new Float32Array(analyser.fftSize);

  let hoverX = -1;
  let hoverY = -1;
  let meterLevel = 0;
  let meterPeak = 0;
  let meterHoldFrames = 0;

  if (specCanvas && waveWrap) {
    waveWrap.addEventListener('mousemove', (e) => {
      if (!liveOn) return;
      const r = waveWrap.getBoundingClientRect();
      hoverX = e.clientX - r.left;
      hoverY = e.clientY - r.top;
      if (!isPlaying()) drawSpecFrame(true);
    });
    waveWrap.addEventListener('mouseleave', () => {
      hoverX = -1;
      hoverY = -1;
      if (liveOn && !isPlaying()) drawSpecFrame(true);
    });
  }

  const syncChip = () => {
    if (chipLiveSpec) {
      chipLiveSpec.classList.toggle('on', liveOn);
      chipLiveSpec.setAttribute('aria-pressed', liveOn ? 'true' : 'false');
    }
    if (specCanvas) specCanvas.classList.toggle('hidden', !liveOn);
  };

  function freqAtNorm(t) {
    return 20 * Math.pow(20000 / 20, Math.max(0, Math.min(1, t)));
  }

  function normAtFreq(f) {
    return Math.log(Math.max(20, Math.min(20000, f)) / 20) / Math.log(20000 / 20);
  }

  function sampleDbAtFreq(hz, sr) {
    const nyq = sr / 2;
    const idx = (hz / nyq) * freqBins.length;
    const i0 = Math.max(0, Math.min(freqBins.length - 1, Math.floor(idx)));
    const i1 = Math.min(freqBins.length - 1, i0 + 1);
    const frac = idx - i0;
    const v = freqBins[i0] + (freqBins[i1] - freqBins[i0]) * frac;
    return Number.isFinite(v) ? v : -110;
  }

  function samplePeakAtFreq(hz, sr) {
    const nyq = sr / 2;
    const idx = Math.max(0, Math.min(peakHold.length - 1, Math.round((hz / nyq) * peakHold.length)));
    const v = peakHold[idx];
    return Number.isFinite(v) ? v : -110;
  }

  function drawSpecFrame(frozen = false) {
    if (!liveOn || !specCanvas || !waveWrap) return;
    const rect = waveWrap.getBoundingClientRect();
    const W = Math.max(1, Math.floor(rect.width));
    const H = Math.max(1, Math.floor(rect.height));
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (specCanvas.width !== Math.floor(W * dpr) || specCanvas.height !== Math.floor(H * dpr)) {
      specCanvas.width = Math.floor(W * dpr);
      specCanvas.height = Math.floor(H * dpr);
      specCanvas.style.width = W + 'px';
      specCanvas.style.height = H + 'px';
    }
    const ctx = specCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    const pal = getWavePalette();
    const rh = H < 90 ? 13 : 15;
    const padB = 18;
    const plotH = Math.max(20, H - rh - padB);
    const minDb = -90;
    const maxDb = 0;
    const sr = player.ctx.sampleRate || 48000;

    if (!frozen && isPlaying()) {
      analyser.getFloatFrequencyData(freqBins);
      for (let i = 0; i < freqBins.length; i++) {
        const v = Number.isFinite(freqBins[i]) ? freqBins[i] : -120;
        if (v > peakHold[i]) peakHold[i] = v;
        else peakHold[i] = Math.max(-120, peakHold[i] - 0.32);
      }
    }

    const isLight = currentThemeId === 'light-studio' || currentThemeId === 'apple-light';
    // 半透明底衬，让频谱折线和下层波形都清晰可辨
    ctx.fillStyle = isLight
      ? 'rgba(242, 246, 251, 0.72)'
      : 'rgba(6, 9, 14, 0.62)';
    ctx.fillRect(0, rh, W, H - rh);

    // 频率对数参考线与专属底栏（含 20 Hz ~ 20 kHz 完整边界刻度）
    const padB2 = 18;
    const marks = [20, 50, 100, 250, 500, 1000, 2000, 5000, 10000, 20000];
    ctx.fillStyle = pal.rulerBg;
    ctx.fillRect(0, H - padB2, W, padB2);
    ctx.fillStyle = pal.rulerLine;
    ctx.fillRect(0, H - padB2, W, 1);

    ctx.font = '9.5px "Cascadia Mono", Consolas, monospace';
    ctx.textBaseline = 'middle';
    ctx.strokeStyle = isLight ? 'rgba(20, 35, 60, 0.09)' : 'rgba(155, 200, 255, 0.09)';
    ctx.lineWidth = 1;
    for (const hz of marks) {
      const x = Math.round(normAtFreq(hz) * W) + 0.5;
      if (hz > 20 && hz < 20000) {
        ctx.beginPath();
        ctx.moveTo(x, rh);
        ctx.lineTo(x, H - padB2);
        ctx.stroke();
      }
      ctx.fillStyle = pal.rulerText;
      const lbl = hz >= 1000 ? `${hz / 1000}k` : String(hz);
      const tw = ctx.measureText(lbl).width;
      const tx = hz === 20 ? 4 : (hz === 20000 ? W - tw - 4 : Math.max(4, Math.min(W - tw - 4, x - tw / 2)));
      ctx.fillText(lbl, tx, H - padB2 / 2 + 0.5);
    }

    // dB 横向参考线 (-24 / -48 / -72 dB)
    for (const db of [-24, -48, -72]) {
      const y = Math.round(rh + ((maxDb - db) / (maxDb - minDb)) * plotH) + 0.5;
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }

    const points = Math.min(240, Math.max(96, Math.floor(W / 3)));
    const xs = new Float32Array(points);
    const ys = new Float32Array(points);
    const pys = new Float32Array(points);

    for (let i = 0; i < points; i++) {
      const t = i / (points - 1);
      const hz = freqAtNorm(t);
      const db = Math.max(minDb, Math.min(maxDb, sampleDbAtFreq(hz, sr)));
      const pk = Math.max(minDb, Math.min(maxDb, samplePeakAtFreq(hz, sr)));
      xs[i] = t * W;
      ys[i] = rh + ((maxDb - db) / (maxDb - minDb)) * plotH;
      pys[i] = rh + ((maxDb - pk) / (maxDb - minDb)) * plotH;
    }

    // 峰值保持虚线
    ctx.strokeStyle = pal.specPeak;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(xs[0], pys[0]);
    for (let i = 1; i < points; i++) ctx.lineTo(xs[i], pys[i]);
    ctx.stroke();

    // 频谱渐变填充
    ctx.beginPath();
    ctx.moveTo(xs[0], rh + plotH);
    for (let i = 0; i < points; i++) ctx.lineTo(xs[i], ys[i]);
    ctx.lineTo(xs[points - 1], rh + plotH);
    ctx.closePath();
    const grad = ctx.createLinearGradient(0, rh, 0, rh + plotH);
    grad.addColorStop(0, pal.specFillTop);
    grad.addColorStop(1, pal.specFillBot);
    ctx.fillStyle = grad;
    ctx.fill();

    // 主频谱折线
    ctx.strokeStyle = pal.specLine;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(xs[0], ys[0]);
    for (let i = 1; i < points; i++) ctx.lineTo(xs[i], ys[i]);
    ctx.stroke();

    // 3.5.0 实时 RMS 参考虚线与右上角 PEAK / RMS / CREST 专业读数徽章
    const rmsLineDb = Math.max(minDb, Math.min(maxDb, lastRmsDb));
    if (isPlaying() && rmsLineDb > minDb + 4) {
      const ry = Math.round(rh + ((maxDb - rmsLineDb) / (maxDb - minDb)) * plotH) + 0.5;
      ctx.save();
      ctx.setLineDash([4, 4]);
      ctx.strokeStyle = isLight ? 'rgba(14, 165, 104, 0.52)' : 'rgba(46, 229, 157, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(0, ry);
      ctx.lineTo(W, ry);
      ctx.stroke();
      ctx.restore();
    }

    const fmtMeterDb = (v) => (v <= -59.5 ? '-∞' : `${v.toFixed(1)}`);
    const hudText = `PEAK ${fmtMeterDb(lastPeakDb)} dB · RMS ${fmtMeterDb(lastRmsDb)} dB · CREST ${lastCrestDb.toFixed(1)} dB`;
    ctx.font = '600 9.5px "Cascadia Mono", Consolas, monospace';
    const hudW = ctx.measureText(hudText).width + 14;
    const hudX = Math.max(6, W - hudW - 8);
    const hudY = rh + 5;
    ctx.fillStyle = isLight ? 'rgba(255, 255, 255, 0.86)' : 'rgba(9, 13, 21, 0.78)';
    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.14)' : 'rgba(255, 255, 255, 0.12)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.roundRect(hudX, hudY, hudW, 18, 4);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = isLight ? '#0f172a' : '#d7e3f5';
    ctx.textBaseline = 'middle';
    ctx.fillText(hudText, hudX + 7, hudY + 9);

    // 悬停读数（频率 + dBFS）
    if (hoverX >= 0 && hoverX <= W && hoverY >= rh && hoverY <= H) {
      const hz = freqAtNorm(hoverX / W);
      const dbAtCursor = maxDb - ((hoverY - rh) / plotH) * (maxDb - minDb);
      const sigDb = sampleDbAtFreq(hz, sr);
      const hzStr = hz >= 1000 ? `${(hz / 1000).toFixed(2)} kHz` : `${Math.round(hz)} Hz`;
      const sigStr = sigDb <= -105 ? '-∞ dB' : `${sigDb.toFixed(1)} dBFS`;
      const label = tPair(
        `${hzStr}  ·  曲线 ${sigStr}（光标 ${dbAtCursor.toFixed(0)} dB）`,
        `${hzStr}  ·  Curve ${sigStr} (Cursor ${dbAtCursor.toFixed(0)} dB)`
      );
      ctx.font = '600 10px "Cascadia Mono", Consolas, monospace';
      const tw = ctx.measureText(label).width;
      const bx = Math.max(6, Math.min(hoverX + 10, W - tw - 16));
      const by = Math.max(rh + 26, Math.min(hoverY - 22, H - padB - 20));
      ctx.fillStyle = pal.laneBadgeBg;
      ctx.beginPath();
      ctx.roundRect(bx, by, tw + 12, 18, 4);
      ctx.fill();
      ctx.fillStyle = pal.laneBadgeTx;
      ctx.textBaseline = 'middle';
      ctx.fillText(label, bx + 6, by + 9);
    }
  }

  let meterRmsLevel = 0;
  let lastPeakDb = -60;
  let lastRmsDb = -60;
  let lastCrestDb = 0;

  function drawMeterFrame() {
    if (!meterCanvas) return;
    const W = meterCanvas.clientWidth || 88;
    const H = meterCanvas.clientHeight || 12;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    if (meterCanvas.width !== Math.floor(W * dpr) || meterCanvas.height !== Math.floor(H * dpr)) {
      meterCanvas.width = Math.floor(W * dpr);
      meterCanvas.height = Math.floor(H * dpr);
    }
    const ctx = meterCanvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);

    if (isPlaying()) {
      analyser.getFloatTimeDomainData(timeBuf);
      let peak = 0;
      let sumSq = 0;
      let cnt = 0;
      for (let i = 0; i < timeBuf.length; i += 2) {
        const s = timeBuf[i];
        const a = Math.abs(s);
        if (a > peak) peak = a;
        sumSq += s * s;
        cnt++;
      }
      const rms = cnt > 0 ? Math.sqrt(sumSq / cnt) : 0;
      const db = peak > 1e-5 ? 20 * Math.log10(peak) : -60;
      const rDb = rms > 1e-5 ? 20 * Math.log10(rms) : -60;
      lastPeakDb = db > lastPeakDb ? db : lastPeakDb * 0.85 + db * 0.15;
      // 300ms 滑动窗近似平滑 RMS
      lastRmsDb = lastRmsDb * 0.91 + rDb * 0.09;
      lastCrestDb = Math.max(0, Math.min(36, lastPeakDb - lastRmsDb));

      const norm = Math.max(0, Math.min(1, (db + 54) / 54));
      const rmsNorm = Math.max(0, Math.min(1, (lastRmsDb + 54) / 54));
      meterLevel = norm > meterLevel ? norm : meterLevel * 0.86 + norm * 0.14;
      meterRmsLevel = meterRmsLevel * 0.88 + rmsNorm * 0.12;
      if (meterLevel >= meterPeak) {
        meterPeak = meterLevel;
        meterHoldFrames = 28;
      } else if (meterHoldFrames > 0) {
        meterHoldFrames--;
      } else {
        meterPeak = Math.max(0, meterPeak - 0.018);
      }
    } else {
      meterLevel *= 0.82;
      meterRmsLevel *= 0.82;
      meterPeak *= 0.88;
      lastPeakDb = Math.max(-60, lastPeakDb - 1.5);
      lastRmsDb = Math.max(-60, lastRmsDb - 1.2);
      lastCrestDb = Math.max(0, lastPeakDb - lastRmsDb);
      if (meterLevel < 0.004) meterLevel = 0;
      if (meterRmsLevel < 0.004) meterRmsLevel = 0;
      if (meterPeak < 0.004) meterPeak = 0;
    }

    const isLight = currentThemeId === 'light-studio' || currentThemeId === 'apple-light';
    const trackBg = isLight ? 'rgba(15, 23, 42, 0.10)' : 'rgba(255, 255, 255, 0.07)';
    ctx.fillStyle = trackBg;
    ctx.beginPath();
    ctx.roundRect(0, 2, W, H - 4, 3);
    ctx.fill();

    // 双层电平表：外层半透明为 Peak 瞬态峰值，内层实色为 300ms RMS 平均响度
    const grad = ctx.createLinearGradient(0, 0, W, 0);
    grad.addColorStop(0, '#2ee59d');
    grad.addColorStop(0.72, '#3b9eff');
    grad.addColorStop(0.90, '#ffb454');
    grad.addColorStop(1, '#ff5f6d');

    if (meterLevel > 0.005) {
      const fw = Math.max(2, meterLevel * W);
      ctx.save();
      ctx.globalAlpha = 0.42;
      ctx.beginPath();
      ctx.roundRect(0, 2, fw, H - 4, 3);
      ctx.clip();
      ctx.fillStyle = grad;
      ctx.fillRect(0, 2, W, H - 4);
      ctx.restore();
    }
    if (meterRmsLevel > 0.005) {
      const rw = Math.max(2, meterRmsLevel * W);
      ctx.save();
      ctx.beginPath();
      ctx.roundRect(0, 3, rw, Math.max(2, H - 6), 2);
      ctx.clip();
      ctx.fillStyle = grad;
      ctx.fillRect(0, 3, W, Math.max(2, H - 6));
      ctx.restore();
    }

    // -24 / -12 / -6 dB 微刻度线，提升监听参考精度
    ctx.fillStyle = isLight ? 'rgba(15, 23, 42, 0.18)' : 'rgba(255, 255, 255, 0.16)';
    for (const db of [-24, -12, -6]) {
      const tx = Math.round(((db + 54) / 54) * W);
      ctx.fillRect(tx, 2, 1, H - 4);
    }

    if (meterPeak > 0.015) {
      const px = Math.min(W - 2, Math.max(1, meterPeak * W));
      ctx.fillStyle = meterPeak > 0.92 ? '#ff5f6d' : (isLight ? '#1a73e8' : '#a8d5ff');
      ctx.fillRect(px, 1, 2, H - 2);
    }
  }

  let meterRafId = 0;
  function hasResidualSignal() {
    if (meterLevel > 0.004 || meterRmsLevel > 0.004 || meterPeak > 0.004) return true;
    if (liveOn) {
      for (let i = 0; i < smoothBars.length; i++) {
        if (smoothBars[i] > 0.006 || peakBars[i] > 0.006) return true;
      }
    }
    return false;
  }

  function loop() {
    meterRafId = 0;
    const playing = !!isPlaying();
    drawMeterFrame();
    if (liveOn) drawSpecFrame(!playing);
    // 3.5.0 暂停且电平完全衰减归零后自动休眠 rAF，彻底消除空闲 60/144Hz 耗电
    if (playing || hasResidualSignal()) {
      meterRafId = requestAnimationFrame(loop);
    }
  }

  function wake() {
    if (!meterRafId) meterRafId = requestAnimationFrame(loop);
  }

  const setLiveSpec = (on) => {
    liveOn = !!on;
    try { localStorage.setItem('sbLiveSpec', liveOn ? '1' : '0'); } catch { /* ignore */ }
    syncChip();
    if (liveOn) drawSpecFrame(!isPlaying());
    wake();
  };

  if (chipLiveSpec) {
    chipLiveSpec.addEventListener('click', () => setLiveSpec(!liveOn));
  }

  syncChip();
  wake();

  return {
    setLiveSpec,
    isLiveSpec: () => liveOn,
    wake,
    redraw: () => { if (liveOn) drawSpecFrame(!isPlaying()); drawMeterFrame(); wake(); }
  };
}


/* ---------- 4. 方案一（抽象声音 S）4×4 色彩方案 × 风格延展自由叠加切换（2.1.3） ---------- */

export const ICON_COLORS = [
  { id: 'tech-blue', name: '科技蓝', tag: '默认' },
  { id: 'future-purple', name: '未来紫', tag: '创意' },
  { id: 'geek-teal', name: '极客青', tag: '冷静' },
  { id: 'vibrant-orange', name: '活力橙', tag: '活泼' }
];
export const ICON_STYLES = [
  { id: 'standard', name: '标准质感', tag: '默认' },
  { id: 'minimal', name: '简约版', tag: '小尺寸' },
  { id: 'wireframe', name: '线框风格', tag: '轻量化' },
  { id: 'neon', name: '霓虹光效', tag: '发光边框' }
];

const LEGACY_ICON_MAP = {
  'tech-blue': ['tech-blue', 'standard'],
  'future-purple': ['future-purple', 'standard'],
  'geek-teal': ['geek-teal', 'standard'],
  'vibrant-orange': ['vibrant-orange', 'standard'],
  'minimal-mono': ['tech-blue', 'minimal'],
  'wireframe': ['tech-blue', 'wireframe'],
  'neon-glow': ['tech-blue', 'neon']
};
const ICON_STORAGE_KEY = 'sbIconSkin';

function parseSkin(raw) {
  const s = String(raw || '').trim();
  if (LEGACY_ICON_MAP[s]) return { color: LEGACY_ICON_MAP[s][0], style: LEGACY_ICON_MAP[s][1] };
  const [c, st] = s.split('--');
  return {
    color: ICON_COLORS.some((x) => x.id === c) ? c : 'tech-blue',
    style: ICON_STYLES.some((x) => x.id === st) ? st : 'standard'
  };
}

export function initIconSkinSwitcher({ sb, toast, onSkinChange } = {}) {
  let sel = { color: 'tech-blue', style: 'standard' };
  try { sel = parseSkin(localStorage.getItem(ICON_STORAGE_KEY)); } catch { /* ignore */ }
  const skinId = () => `${sel.color}--${sel.style}`;

  function applyDom() {
    const id = skinId();
    const src = `../assets/icons/${id}.png`;
    for (const elId of ['brandIconImg', 'splashLogoImg', 'curtainPillIco', 'iconHeroImg', 'aboutIconImg']) {
      const img = document.getElementById(elId);
      if (img) img.src = src;
    }
    const cMeta = ICON_COLORS.find((x) => x.id === sel.color) || ICON_COLORS[0];
    const sMeta = ICON_STYLES.find((x) => x.id === sel.style) || ICON_STYLES[0];
    const nameEl = document.getElementById('iconHeroName');
    if (nameEl) nameEl.textContent = `${cMeta.name} · ${sMeta.name}`;

    // 联动刷新：选色彩时，风格延展 4 张预览跟着换色；选风格时，色彩方案 4 张预览跟着换风格！
    for (const btn of document.querySelectorAll('.icon-skin-tile[data-color]')) {
      btn.classList.toggle('active', btn.dataset.color === sel.color);
      const im = btn.querySelector('img');
      if (im) im.src = `../assets/icons/${btn.dataset.color}--${sel.style}.png`;
    }
    for (const btn of document.querySelectorAll('.icon-skin-tile[data-style]')) {
      btn.classList.toggle('active', btn.dataset.style === sel.style);
      const im = btn.querySelector('img');
      if (im) im.src = `../assets/icons/${sel.color}--${btn.dataset.style}.png`;
    }
  }

  async function commit(silent = false) {
    const id = skinId();
    try { localStorage.setItem(ICON_STORAGE_KEY, id); } catch { /* ignore */ }
    applyDom();
    if (sb && typeof sb.invoke === 'function') {
      await sb.invoke('window:set-icon', id).catch(() => {});
    }
    if (typeof onSkinChange === 'function') onSkinChange({ skin: id, ...sel });
    if (!silent && toast) {
      const cMeta = ICON_COLORS.find((x) => x.id === sel.color) || ICON_COLORS[0];
      const sMeta = ICON_STYLES.find((x) => x.id === sel.style) || ICON_STYLES[0];
      toast(`图标已叠加更新：${cMeta.name} + ${sMeta.name}`);
    }
    return { skin: id, ...sel };
  }

  async function setSkin(rawOrObj, silent = false) {
    if (rawOrObj && typeof rawOrObj === 'object') {
      if (rawOrObj.color && ICON_COLORS.some((x) => x.id === rawOrObj.color)) sel.color = rawOrObj.color;
      if (rawOrObj.style && ICON_STYLES.some((x) => x.id === rawOrObj.style)) sel.style = rawOrObj.style;
    } else {
      sel = parseSkin(rawOrObj);
    }
    return commit(silent);
  }

  function renderGrid(container) {
    if (!container) return;
    container.textContent = '';

    // 顶部实时叠加效果预览条
    const hero = document.createElement('div');
    hero.className = 'icon-hero';
    hero.innerHTML = [
      `<img class="icon-hero-img" id="iconHeroImg" src="../assets/icons/${skinId()}.png" alt="当前图标效果"/>`,
      '<div class="icon-hero-meta">',
      '  <div class="icon-hero-title"><span>当前叠加效果</span><b id="iconHeroName">科技蓝 · 标准质感</b></div>',
      '  <p>任意色彩方案 × 任意风格延展自由叠加（共 16 种组合），实时同步至标题栏、任务栏、开屏与拉帘。</p>',
      '  <button type="button" class="btn small ghost" id="btnResetIconSkin">恢复默认</button>',
      '</div>'
    ].join('');
    container.appendChild(hero);
    hero.querySelector('#btnResetIconSkin').addEventListener('click', () => void setSkin({ color: 'tech-blue', style: 'standard' }, false));

    const mkSection = (title, items, attr) => {
      const hdr = document.createElement('div');
      hdr.className = 'icon-skin-sub';
      hdr.textContent = title;
      container.appendChild(hdr);
      const grid = document.createElement('div');
      grid.className = 'icon-skin-grid';
      for (const item of items) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = 'icon-skin-tile';
        b.dataset[attr] = item.id;
        b.innerHTML = `<img src="../assets/icons/${skinId()}.png" alt="${item.name}"/><b>${item.name}</b><span>${item.tag}</span>`;
        b.addEventListener('click', () => void setSkin({ [attr]: item.id }, false));
        grid.appendChild(b);
      }
      container.appendChild(grid);
    };
    mkSection('① 色彩方案（决定主色调与光效色系）', ICON_COLORS, 'color');
    mkSection('② 风格延展（与上方色彩实时叠加）', ICON_STYLES, 'style');
  }

  renderGrid(document.getElementById('iconSkinContainer'));
  applyDom();
  if (sb && typeof sb.invoke === 'function') {
    sb.invoke('window:get-icon').then((r) => {
      if (r && r.skin) {
        sel = parseSkin(r.skin);
        try { localStorage.setItem(ICON_STORAGE_KEY, skinId()); } catch { /* ignore */ }
        applyDom();
      }
    }).catch(() => {});
  }

  return { setSkin, getSkin: skinId, getParts: () => ({ ...sel }), colors: ICON_COLORS, styles: ICON_STYLES };
}

/* ---------- 5. 设置「个性化」声学外观微调与图标强调色联动（2.1.6） ---------- */

export function initAppearanceCustomizer({ wave, onDensityChange, toast } = {}) {
  try {
    const saved = JSON.parse(localStorage.getItem(APPEARANCE_KEY) || 'null');
    if (saved && typeof saved === 'object') appearanceState = { ...appearanceState, ...saved };
  } catch { /* ignore */ }

  const save = () => { try { localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearanceState)); } catch { /* ignore */ } };

  function apply() {
    const root = document.documentElement;
    root.dataset.surface = appearanceState.surface || 'rack';
    root.dataset.density = appearanceState.density || 'normal';
    root.dataset.waveStyle = appearanceState.waveStyle || 'glow';
    root.dataset.bgMood = appearanceState.bgMood || 'obsidian';
    if (appearanceState.accentSync || appearanceState.customAccent) {
      root.dataset.accentPalette = appearanceState.accentPalette || 'tech-blue';
    } else {
      delete root.dataset.accentPalette;
    }

    const chk = document.getElementById('chkAccentSyncIcon');
    if (chk) chk.checked = !!appearanceState.accentSync;
    const syncSeg = (id, val) => {
      const box = document.getElementById(id);
      if (!box) return;
      for (const b of box.querySelectorAll('.seg-btn')) b.classList.toggle('active', b.dataset.v === val);
    };
    syncSeg('segSurfaceStyle', appearanceState.surface);
    syncSeg('segListDensity', appearanceState.density);
    syncSeg('segWaveStyle', appearanceState.waveStyle);
    syncSeg('segBgMood', appearanceState.bgMood || 'obsidian');
    const swGrid = document.getElementById('accentSwatchGrid');
    if (swGrid) {
      for (const b of swGrid.querySelectorAll('.accent-chip[data-acc]')) {
        b.classList.toggle('active', b.dataset.acc === (appearanceState.accentPalette || 'tech-blue'));
      }
    }
    if (wave && typeof wave.markDirty === 'function') wave.markDirty();
    if (typeof onDensityChange === 'function') onDensityChange(appearanceState.density);
  }

  const chk = document.getElementById('chkAccentSyncIcon');
  if (chk) {
    chk.addEventListener('change', () => {
      appearanceState.accentSync = !!chk.checked;
      if (!appearanceState.accentSync) appearanceState.customAccent = false;
      save(); apply();
      if (toast) toast(appearanceState.accentSync ? '已开启强调色与图标配色联动' : '已关闭图标配色联动，恢复主题默认强调色');
    });
  }
  const swGrid = document.getElementById('accentSwatchGrid');
  if (swGrid) {
    swGrid.addEventListener('click', (e) => {
      const b = e.target.closest('.accent-chip[data-acc]');
      if (!b) return;
      appearanceState.accentPalette = b.dataset.acc;
      appearanceState.customAccent = true;
      appearanceState.accentSync = true;
      save(); apply();
      if (toast) toast(`已切换界面强调光谱：${b.textContent.trim()}`);
    });
  }
  const bindSeg = (id, key, labelMap) => {
    const box = document.getElementById(id);
    if (!box) return;
    box.addEventListener('click', (e) => {
      const b = e.target.closest('.seg-btn[data-v]');
      if (!b) return;
      appearanceState[key] = b.dataset.v;
      save(); apply();
      if (toast && labelMap[b.dataset.v]) toast(`已切换：${labelMap[b.dataset.v]}`);
    });
  };
  bindSeg('segBgMood', 'bgMood', { obsidian: '黑曜深空画布', aurora: '极光声浪背景', grid: '声学坐标网格背景', nebula: '星云渐晕背景', analog: '模拟暖棚背景' });
  bindSeg('segSurfaceStyle', 'surface', { rack: '黑曜石机架材质', glass: '磨砂玻璃材质', flat: '经典平铺材质' });
  bindSeg('segListDensity', 'density', { cozy: '舒适列表密度', normal: '标准列表密度', compact: '紧凑列表密度' });
  bindSeg('segWaveStyle', 'waveStyle', { glow: '声学辉光波形', solid: '经典实体波形', line: '精细线条波形' });

  const syncFromIconColor = (colorId) => {
    if (!colorId || !appearanceState.accentSync) return;
    appearanceState.accentPalette = colorId;
    save();
    apply();
  };

  apply();
  return {
    getState: () => ({ ...appearanceState }),
    setOption: (patch) => { appearanceState = { ...appearanceState, ...patch }; save(); apply(); },
    syncFromIconColor
  };
}
