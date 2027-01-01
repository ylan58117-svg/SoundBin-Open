'use strict';

import { EN_HTML_A } from '../locales/en-html-a.js';
import { EN_HTML_B } from '../locales/en-html-b.js';
import { EN_HTML_C } from '../locales/en-html-c.js';
import { EN_HTML_D } from '../locales/en-html-d.js';
import { EN_HTML_E } from '../locales/en-html-e.js';
import { EN_HTML_ATTRS } from '../locales/en-html-attrs.js';
import { EN_STUDIO } from '../locales/en-studio.js';
import { EN_STUDIO_B } from '../locales/en-studio-b.js';
import { EN_APP_A } from '../locales/en-app-a.js';
import { EN_APP_B } from '../locales/en-app-b.js';
import { EN_RULES_A } from '../locales/en-patterns-a.js';
import { EN_RULES_B } from '../locales/en-patterns-b.js';
import { toZhTw } from '../locales/zh-tw.js';
import { JA_A } from '../locales/ja-a.js';
import { JA_B } from '../locales/ja-b.js';
import { JA_C } from '../locales/ja-c.js';
import { JA_PATTERNS } from '../locales/ja-patterns.js';
import { KO_A } from '../locales/ko-a.js';
import { KO_B } from '../locales/ko-b.js';
import { KO_C } from '../locales/ko-c.js';
import { KO_PATTERNS } from '../locales/ko-patterns.js';

export const LANG_KEY = 'sbLangV1';
export const SUPPORTED_LANGS = ['en-US', 'zh-CN', 'zh-TW', 'ja-JP', 'ko-KR'];
export const LANG_META = {
  'en-US': { label: 'English', llmName: 'English' },
  'zh-CN': { label: '简体中文', llmName: 'Simplified Chinese' },
  'zh-TW': { label: '繁體中文', llmName: 'Traditional Chinese' },
  'ja-JP': { label: '日本語', llmName: 'Japanese' },
  'ko-KR': { label: '한국어', llmName: 'Korean' }
};
const ZH_RE = /[\u4e00-\u9fff]/;
const NON_ZH_CJK_RE = /[\u3040-\u30ff\uac00-\ud7af]/;

const EN_EXACT = Object.assign(
  Object.create(null),
  EN_HTML_A, EN_HTML_B, EN_HTML_C, EN_HTML_D, EN_HTML_E,
  EN_HTML_ATTRS, EN_STUDIO, EN_STUDIO_B, EN_APP_A, EN_APP_B
);
const EN_RULES = [...EN_RULES_A, ...EN_RULES_B];
const JA_EXACT = Object.assign(Object.create(null), JA_A, JA_B, JA_C);
const KO_EXACT = Object.assign(Object.create(null), KO_A, KO_B, KO_C);
const JA_VAL_SET = new Set(Object.values(JA_EXACT));
const KO_VAL_SET = new Set(Object.values(KO_EXACT));

// 3.7.0 Phase 2 (2.3): 构建反向译文→中文源键映射 + tr() 动态输出记忆表，
// 彻底修复动态节点（el.textContent = tr(...)）在语言来回切换时卡死在英文的缺陷。
const REV_TO_ZH = new Map();
for (const tbl of [EN_EXACT, JA_EXACT, KO_EXACT]) {
  for (const [zh, val] of Object.entries(tbl)) {
    if (!val || typeof val !== 'string') continue;
    const t = val.trim();
    if (t.length >= 2 && t !== zh && !REV_TO_ZH.has(t)) {
      REV_TO_ZH.set(t, zh);
    }
  }
}
const DYNAMIC_REV_MAP = new Map();
const DYNAMIC_REV_MAX = 2500;

function recordDynamicRev(translated, zhSource) {
  if (!translated || !zhSource) return;
  const t = String(translated).trim();
  const z = String(zhSource).trim();
  if (t.length < 2 || t === z) return;
  DYNAMIC_REV_MAP.set(t, z);
  if (DYNAMIC_REV_MAP.size > DYNAMIC_REV_MAX) {
    const first = DYNAMIC_REV_MAP.keys().next().value;
    DYNAMIC_REV_MAP.delete(first);
  }
}

function recoverZhSource(text) {
  if (!text) return null;
  const trimmed = text.trim();
  if (trimmed.length < 2) return null;
  const hit = DYNAMIC_REV_MAP.get(trimmed) || REV_TO_ZH.get(trimmed);
  if (!hit) return null;
  return text.replace(trimmed, hit);
}

export function defaultCopySuffix(lang = currentLang) {
  const n = normalizeLang(lang);
  if (n === 'zh-CN' || n === 'zh-TW') return '副本';
  if (n === 'ja-JP') return 'コピー';
  if (n === 'ko-KR') return '사본';
  return 'Copy';
}

/** 3.2.0 严格区分中文源键与日/韩已译文（防日语汉字被误认作新中文源键导致跨语串语） */
function isLikelyZhSource(s) {
  if (!s || !ZH_RE.test(s)) return false;
  if (NON_ZH_CJK_RE.test(s)) return false;
  const trimmed = s.trim();
  if (currentLang === 'ja-JP' && JA_VAL_SET.has(trimmed)) return false;
  if (currentLang === 'ko-KR' && KO_VAL_SET.has(trimmed)) return false;
  if (currentLang === 'zh-TW' && toZhTw(trimmed) === trimmed && trimmed !== '') {
    // 繁中模式下已转换的繁体串不再回写为简中源键
    if (/[設檢離搜點選開關鎖讀寫檔資類刪還]/.test(trimmed)) return false;
  }
  return true;
}

// Selectors holding user-authored data (filenames, paths, notes, custom folder/category names)
const USER_DATA_SKIP_SEL = [
  '[data-i18n-skip]',
  '.row .col-name', '.row .col-path', '.row .col-desc',
  '.ab-name', '.basket-item-name', '.sim-name', '.ucs-row-name',
  '.cat-name[data-user-cat]', '.col-name-user',
  'code', 'pre', 'script', 'style', 'textarea'
].join(',');

let currentLang = normalizeLang(readInitialLang());
const listeners = new Set();
const origTextMap = new WeakMap();
const origAttrMap = new WeakMap();
const lastAppliedTextMap = new WeakMap();
const lastAppliedAttrMap = new WeakMap();
let observer = null;
let mutQueue = new Set();
let mutScheduled = false;

export function normalizeLang(lang) {
  const s = String(lang || '').trim().toLowerCase();
  if (!s) return 'en-US';
  if (s === 'zh-tw' || s === 'zh-hk' || s === 'zh-hant' || s.startsWith('zh-tw')) return 'zh-TW';
  if (s === 'zh-cn' || s === 'zh-hans' || s === 'zh' || s.startsWith('zh')) return 'zh-CN';
  if (s.startsWith('ja')) return 'ja-JP';
  if (s.startsWith('ko')) return 'ko-KR';
  return 'en-US';
}

function readInitialLang() {
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (saved) return saved;
  } catch { /* ignore */ }
  return 'en-US';
}

export function getLang() { return currentLang; }
export function isEn() { return currentLang === 'en-US'; }
export function isZh() { return currentLang === 'zh-CN' || currentLang === 'zh-TW'; }

function applyTable(s, exact, rules) {
  const trimmed = s.trim();
  if (exact && exact[trimmed]) return s.replace(trimmed, exact[trimmed]);
  if (rules) {
    for (let i = 0; i < rules.length; i++) {
      const [re, rep] = rules[i];
      if (re.test(trimmed)) {
        const mapped = typeof rep === 'function' ? trimmed.replace(re, rep) : trimmed.replace(re, rep);
        return s.replace(trimmed, mapped);
      }
    }
  }
  return null;
}

export function tr(zhText, enOverride) {
  if (zhText == null) return '';
  const s = String(zhText);
  if (currentLang === 'zh-CN') return s;
  if (!ZH_RE.test(s)) return s;
  let out = s;
  if (currentLang === 'zh-TW') {
    out = toZhTw(s);
  } else if (currentLang === 'ja-JP') {
    const hit = applyTable(s, JA_EXACT, JA_PATTERNS);
    if (hit !== null) out = hit;
    else if (typeof enOverride === 'string' && enOverride) out = enOverride;
    else {
      const enHit = applyTable(s, EN_EXACT, EN_RULES);
      if (enHit !== null) out = enHit;
    }
  } else if (currentLang === 'ko-KR') {
    const hit = applyTable(s, KO_EXACT, KO_PATTERNS);
    if (hit !== null) out = hit;
    else if (typeof enOverride === 'string' && enOverride) out = enOverride;
    else {
      const enHit = applyTable(s, EN_EXACT, EN_RULES);
      if (enHit !== null) out = enHit;
    }
  } else if (typeof enOverride === 'string' && enOverride) {
    out = enOverride;
  } else {
    const enHit = applyTable(s, EN_EXACT, EN_RULES);
    if (enHit !== null) out = enHit;
  }
  if (out !== s) recordDynamicRev(out, s);
  return out;
}

export function tPair(zh, en) {
  if (currentLang === 'zh-CN') return zh;
  if (currentLang === 'zh-TW') return toZhTw(zh);
  const hit = tr(zh);
  return hit !== zh ? hit : en;
}

export function localizeErr(resOrMsg, fallbackZh = '未知错误', fallbackEn = 'Unknown error') {
  if (!resOrMsg) return isEn() ? fallbackEn : fallbackZh;
  if (typeof resOrMsg === 'string') return tr(resOrMsg);
  const raw = resOrMsg.error || resOrMsg.message || resOrMsg.reason || '';
  return raw ? tr(String(raw)) : (isEn() ? fallbackEn : fallbackZh);
}

const ATTRS = ['title', 'placeholder', 'aria-label', 'alt'];

function isSkippedEl(el) {
  if (!el || el.nodeType !== 1) return false;
  if (el.hasAttribute('data-i18n-skip')) return true;
  try { return !!el.closest(USER_DATA_SKIP_SEL); } catch { return false; }
}

function translateAttrs(el) {
  if (!el || el.nodeType !== 1) return;
  if (el.hasAttribute('data-i18n-skip')) return;
  let map = origAttrMap.get(el);
  let applied = lastAppliedAttrMap.get(el);
  for (const attr of ATTRS) {
    if (!el.hasAttribute(attr)) continue;
    const cur = el.getAttribute(attr) || '';
    const wasApplied = applied && applied[attr] === cur;
    if (!wasApplied && (!map || !(attr in map))) {
      const srcZh = isLikelyZhSource(cur) ? cur : recoverZhSource(cur);
      if (srcZh) {
        if (!map) { map = {}; origAttrMap.set(el, map); }
        map[attr] = srcZh;
      }
    }
    if (!map || !(attr in map)) continue;
    const orig = map[attr];
    const target = currentLang !== 'zh-CN' ? tr(orig) : orig;
    if (!applied) { applied = {}; lastAppliedAttrMap.set(el, applied); }
    applied[attr] = target;
    if (cur !== target) el.setAttribute(attr, target);
  }
}

function translateTextNode(node) {
  if (!node || node.nodeType !== 3) return;
  const parent = node.parentElement;
  if (!parent || isSkippedEl(parent)) return;
  const cur = node.nodeValue || '';
  const wasApplied = lastAppliedTextMap.get(node) === cur;
  if (!origTextMap.has(node) || !wasApplied) {
    if (isLikelyZhSource(cur)) {
      origTextMap.set(node, cur);
    } else {
      const recovered = recoverZhSource(cur);
      if (recovered) origTextMap.set(node, recovered);
      else if (!origTextMap.has(node)) return;
    }
  }
  const orig = origTextMap.get(node);
  const target = currentLang !== 'zh-CN' ? tr(orig) : orig;
  lastAppliedTextMap.set(node, target);
  if (cur !== target) node.nodeValue = target;
}

export function applyDomI18n(root = document.body) {
  if (!root) return;
  if (root.nodeType === 1) translateAttrs(root);
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  let n = walker.nextNode();
  while (n) {
    if (n.nodeType === 1) translateAttrs(n);
    else if (n.nodeType === 3) translateTextNode(n);
    n = walker.nextNode();
  }
  if (observer) observer.takeRecords();
}

function flushMutations() {
  mutScheduled = false;
  if (currentLang === 'zh-CN') { mutQueue.clear(); return; }
  const nodes = [...mutQueue];
  mutQueue.clear();
  for (const n of nodes) {
    if (!n || !n.isConnected) continue;
    if (n.nodeType === 3) translateTextNode(n);
    else if (n.nodeType === 1) applyDomI18n(n);
  }
  if (observer) observer.takeRecords();
}

function syncObserver() {
  if (currentLang !== 'zh-CN') {
    if (!observer && document.body) {
      observer = new MutationObserver((records) => {
        if (currentLang === 'zh-CN') return;
        for (const r of records) {
          if (r.type === 'characterData' && r.target) {
            const val = r.target.nodeValue || '';
            if (lastAppliedTextMap.get(r.target) === val) continue;
            if (origTextMap.has(r.target) && val === tr(origTextMap.get(r.target))) continue;
            if (isLikelyZhSource(val)) {
              origTextMap.set(r.target, val);
              mutQueue.add(r.target);
            }
          } else if (r.type === 'attributes' && r.target) {
            const val = r.target.getAttribute(r.attributeName) || '';
            const appMap = lastAppliedAttrMap.get(r.target);
            if (appMap && appMap[r.attributeName] === val) continue;
            const curMap = origAttrMap.get(r.target);
            if (curMap && r.attributeName in curMap && val === tr(curMap[r.attributeName])) continue;
            if (isLikelyZhSource(val)) {
              let map = curMap;
              if (!map) { map = {}; origAttrMap.set(r.target, map); }
              map[r.attributeName] = val;
              mutQueue.add(r.target);
            }
          } else if (r.addedNodes && r.addedNodes.length) {
            for (const an of r.addedNodes) mutQueue.add(an);
          }
        }
        if (mutQueue.size && !mutScheduled) {
          mutScheduled = true;
          queueMicrotask(flushMutations);
        }
      });
      observer.observe(document.body, {
        childList: true, subtree: true, characterData: true,
        attributes: true, attributeFilter: ATTRS
      });
    }
  } else if (observer) {
    observer.takeRecords();
    observer.disconnect();
    observer = null;
    mutQueue.clear();
  }
}

export function onLangChange(cb) {
  if (typeof cb === 'function') listeners.add(cb);
  return () => listeners.delete(cb);
}

export function setLang(lang, opts = {}) {
  const next = normalizeLang(lang);
  const changed = next !== currentLang;
  currentLang = next;
  try { localStorage.setItem(LANG_KEY, next); } catch { /* ignore */ }
  if (document.documentElement) {
    document.documentElement.lang = next;
    document.documentElement.dataset.lang = next;
  }
  syncObserver();
  applyDomI18n(document.body);
  if (opts.syncMain !== false && window.sb?.invoke) {
    window.sb.invoke('app:set-lang', next).catch(() => {});
  }
  if (changed || opts.forceNotify) {
    for (const cb of listeners) {
      try { cb(next); } catch { /* ignore */ }
    }
  }
  return next;
}

export async function initI18n() {
  let lang = currentLang;
  try {
    const saved = localStorage.getItem(LANG_KEY);
    if (!saved && window.sb?.invoke) {
      const r = await window.sb.invoke('app:get-lang').catch(() => null);
      if (r && r.lang) lang = normalizeLang(r.lang);
    }
  } catch { /* ignore */ }
  setLang(lang, { syncMain: true, forceNotify: false });
  if (window.sb?.on) {
    window.sb.on('app:lang-changed', (payload) => {
      const next = normalizeLang(typeof payload === 'string' ? payload : payload?.lang);
      if (next !== currentLang) setLang(next, { syncMain: false });
    });
  }
  window.__sbI18n = { getLang, setLang, isEn, tr, tPair, localizeErr, applyDomI18n, defaultCopySuffix };
  return lang;
}
