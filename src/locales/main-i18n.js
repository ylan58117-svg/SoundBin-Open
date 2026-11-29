'use strict';

/**
 * Unified Main-Process 5-Language i18n & Error Code Table (en-US default, zh-CN, zh-TW, ja-JP, ko-KR).
 * Zero external dependencies; consumed by main.js, soundbox.js, ucs.js.
 */

const SUPPORTED_LANGS = ['en-US', 'zh-CN', 'zh-TW', 'ja-JP', 'ko-KR'];
let currentLang = 'en-US';

function normalizeLang(lang) {
  const s = String(lang || '').trim().toLowerCase();
  if (!s) return 'en-US';
  if (s === 'zh-tw' || s === 'zh-hk' || s === 'zh-hant' || s.startsWith('zh-tw')) return 'zh-TW';
  if (s === 'zh-cn' || s === 'zh-hans' || s === 'zh' || s.startsWith('zh')) return 'zh-CN';
  if (s.startsWith('ja')) return 'ja-JP';
  if (s.startsWith('ko')) return 'ko-KR';
  return 'en-US';
}

function getLang() {
  return currentLang;
}

function setLang(lang) {
  currentLang = normalizeLang(lang);
  return currentLang;
}

function isEn() {
  return currentLang === 'en-US';
}

const MAIN_STRINGS = {
  // macOS / App menu
  'menu.about': { 'zh-CN': '关于 SoundBin', 'en-US': 'About SoundBin' },
  'menu.hide': { 'zh-CN': '隐藏 SoundBin', 'en-US': 'Hide SoundBin' },
  'menu.hideOthers': { 'zh-CN': '隐藏其他', 'en-US': 'Hide Others' },
  'menu.unhide': { 'zh-CN': '全部显示', 'en-US': 'Show All' },
  'menu.quit': { 'zh-CN': '退出 SoundBin', 'en-US': 'Quit SoundBin' },
  'menu.edit': { 'zh-CN': '编辑', 'en-US': 'Edit' },
  'menu.view': { 'zh-CN': '视图', 'en-US': 'View' },
  'menu.reload': { 'zh-CN': '重新载入', 'en-US': 'Reload' },
  'menu.devTools': { 'zh-CN': '开发者工具', 'en-US': 'Developer Tools' },
  'menu.fullscreen': { 'zh-CN': '全屏', 'en-US': 'Toggle Full Screen' },
  'menu.window': { 'zh-CN': '窗口', 'en-US': 'Window' },
  'menu.minimize': { 'zh-CN': '最小化', 'en-US': 'Minimize' },
  'menu.zoom': { 'zh-CN': '缩放', 'en-US': 'Zoom' },
  'menu.close': { 'zh-CN': '关闭窗口', 'en-US': 'Close Window' },
  // Native dialogs & file filters
  'dlg.exportJson': { 'zh-CN': '导出便携 JSON 资料库备份', 'en-US': 'Export Portable JSON Library Backup' },
  'dlg.importUcs': { 'zh-CN': '导入自定义 UCS 分类表（CSV / JSON）', 'en-US': 'Import Custom UCS Table (CSV / JSON)' },
  'dlg.filterUcs': { 'zh-CN': 'UCS 表格', 'en-US': 'UCS Table' },
  'dlg.basketExport': { 'zh-CN': '选择 Sound Basket / UCS 交接导出目录', 'en-US': 'Select Sound Basket / UCS Export Folder' },
  'dlg.pickFiles': { 'zh-CN': '添加音频文件', 'en-US': 'Add Audio Files' },
  'dlg.filterAudio': { 'zh-CN': '音频', 'en-US': 'Audio Files' },
  'dlg.filterAll': { 'zh-CN': '全部文件', 'en-US': 'All Files' },
  'dlg.pickFolder': { 'zh-CN': '添加文件夹', 'en-US': 'Add Folder' },
  'dlg.filterText': { 'zh-CN': '文本', 'en-US': 'Text Files' },
  'dlg.exportPrefs': { 'zh-CN': '导出 SoundBin 个性配置（不含 API 密钥与音频库）', 'en-US': 'Export SoundBin Preferences (Excludes API Keys & Library)' },
  'dlg.importPrefs': { 'zh-CN': '导入 SoundBin 个性配置 JSON', 'en-US': 'Import SoundBin Preferences JSON' },
  'dlg.filterPrefs': { 'zh-CN': 'SoundBin 配置', 'en-US': 'SoundBin Preferences' },
  'dlg.pickSoundbox': { 'zh-CN': '选择 SoundBox（Mirli）主程序', 'en-US': 'Select SoundBox (Mirli) Executable' },
  'dlg.exportAudio': { 'zh-CN': '导出处理后的音频', 'en-US': 'Export Processed Audio' },
  // Profile / status strings
  'profile.default': { 'zh-CN': '默认配置', 'en-US': 'Default Profile' },
  'profile.unnamed': { 'zh-CN': '未命名配置', 'en-US': 'Untitled Profile' },
  'profile.custom': { 'zh-CN': '自定义', 'en-US': 'Custom' },
  'sb.submitting': { 'zh-CN': '正在提交给 SoundBox…', 'en-US': 'Submitting to SoundBox…' },
  'sb.queued': { 'zh-CN': '已排队', 'en-US': 'Queued' },
  'agent.ping': { 'zh-CN': '只回复两个字：可用', 'en-US': 'Reply with one word only: OK' },
  'ucs.customSource': { 'zh-CN': '自定义 UCS 表', 'en-US': 'Custom UCS Table' },
  'ucs.officialSource': { 'zh-CN': 'UCS v8.2.1 官方中英双语表', 'en-US': 'UCS v8.2.1 Official Bilingual Table' }
};

const { ERR_TABLE } = require('./err-table');
const { EXTRA_MAIN } = require('./main-extra');

function interpolate(tpl, params) {
  if (!params || typeof params !== 'object') return tpl;
  return String(tpl).replace(/\{(\w+)\}/g, (_, k) => (params[k] != null ? String(params[k]) : ''));
}

function lookupRaw(key) {
  const extra = EXTRA_MAIN[currentLang];
  if (extra && extra[key]) return extra[key];
  const row = MAIN_STRINGS[key] || ERR_TABLE[key];
  if (!row) return String(key);
  return row[currentLang] || row['en-US'] || row['zh-CN'] || String(key);
}

function mTr(key, params) {
  return interpolate(lookupRaw(key), params);
}

function mainErr(code, params, extra) {
  const msg = interpolate(lookupRaw(code), params);
  return Object.assign({ ok: false, code, error: msg }, extra || null);
}

module.exports = {
  SUPPORTED_LANGS,
  normalizeLang,
  getLang,
  setLang,
  isEn,
  mTr,
  mainErr,
  ERR_TABLE,
  MAIN_STRINGS
};
