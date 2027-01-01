'use strict';

/* ==========================================================================
   ucs-engine.js — Official UCS v8.2.1 Bilingual Lookup, Validator & Naming Engine
   ========================================================================== */

import { getLang } from './i18n.js';

let ucsMeta = { version: '8.2.1', source: 'UCS v8.2.1', custom: false, count: 0 };
let ucsEntries = [];
const byId = new Map();
const byIdLower = new Map();
const byShort = new Map();
let searchIndex = [];

export function loadUcsData(table) {
  const list = Array.isArray(table?.entries) ? table.entries : [];
  ucsMeta = {
    version: table?.version || '8.2.1',
    source: table?.source || 'UCS v8.2.1',
    custom: !!table?.custom,
    count: list.length
  };
  ucsEntries = list;
  byId.clear();
  byIdLower.clear();
  byShort.clear();
  searchIndex = [];
  for (const e of list) {
    byId.set(e.id, e);
    byIdLower.set(e.id.toLowerCase(), e);
    const sh = (e.short || '').toUpperCase();
    if (sh) {
      if (!byShort.has(sh)) byShort.set(sh, []);
      byShort.get(sh).push(e);
    }
    const idLo = e.id.toLowerCase();
    const catLo = `${e.cat} ${e.sub} ${e.short}`.toLowerCase();
    const zhLo = `${e.catZh || ''} ${e.subZh || ''} ${e.synZh || ''} ${e.catTw || ''} ${e.subTw || ''} ${e.synTw || ''} ${e.catJa || ''} ${e.subJa || ''} ${e.synJa || ''} ${e.catKo || ''} ${e.subKo || ''} ${e.synKo || ''}`.toLowerCase();
    const synLo = `${e.syn} ${e.exp}`.toLowerCase();
    searchIndex.push({ e, idLo, catLo, zhLo, synLo, full: `${idLo} ${catLo} ${zhLo} ${synLo}` });
  }
  buildOfflineUcsIndex(list);
  return ucsMeta;
}

export async function initUcsEngine(sb) {
  try {
    const r = await sb.invoke('ucs:table');
    if (r && r.ok && r.table) return loadUcsData(r.table);
  } catch { /* ignore */ }
  return ucsMeta;
}

export function getUcsMeta() { return ucsMeta; }
export function getUcsEntries() { return ucsEntries; }
export function getUcsEntry(catId) {
  if (!catId) return null;
  const s = String(catId).trim();
  return byId.get(s) || byIdLower.get(s.toLowerCase()) || null;
}
export function isValidCatId(catId) { return !!getUcsEntry(catId); }

export function ucsLocalPair(e, lang = getLang()) {
  if (!e) return { cat: '', sub: '' };
  if (lang === 'zh-CN') return { cat: e.catZh || e.cat, sub: e.subZh || e.sub };
  if (lang === 'zh-TW') return { cat: e.catTw || e.catZh || e.cat, sub: e.subTw || e.subZh || e.sub };
  if (lang === 'ja-JP') return { cat: e.catJa || e.cat, sub: e.subJa || e.sub };
  if (lang === 'ko-KR') return { cat: e.catKo || e.cat, sub: e.subKo || e.sub };
  return { cat: e.cat, sub: e.sub };
}

export function formatUcsLabel(e) {
  if (!e) return '';
  const lang = getLang();
  const en = [e.cat, e.sub].filter(Boolean).join(' · ');
  if (lang === 'en-US') return `${e.id} · ${en}`;
  const lp = ucsLocalPair(e, lang);
  const loc = [lp.cat, lp.sub].filter(Boolean).join('/');
  return loc && loc !== `${e.cat}/${e.sub}` ? `${e.id} · ${loc} (${en})` : `${e.id} · ${en}`;
}

export function searchUcs(query, limit = 24) {
  const q = String(query || '').trim().toLowerCase();
  if (!q) return ucsEntries.slice(0, limit);
  const rawToks = q.split(/[\s,，、/|_-]+/).filter(Boolean);
  const toks = [];
  const seenTok = new Set();
  const pushTok = (tk) => {
    if (!tk || seenTok.has(tk)) return;
    if (/^\d{1,2}$/.test(tk)) return; // 跳过自然语言数量数字（如「找 5 个爆炸声」中的 5），防止误命中 B-52 / F-15
    seenTok.add(tk);
    toks.push(tk);
  };
  for (const rt of rawToks) {
    if (/[\u4e00-\u9fff]/.test(rt)) {
      const stripped = rt.replace(/^(?:帮我|请帮我|给我|找出|找到|寻找|搜索|筛选|只要|来|找|要|的|个|条|段|款)+/g, '').replace(/(?:声音|音效|声|的|吧|呢|啊)+$/g, '');
      if (stripped.length >= 2) pushTok(stripped);
      const runs = stripped.match(/[\u4e00-\u9fff]+/g) || [];
      for (const r of runs) {
        if (r.length >= 2 && r.length <= 4) pushTok(r);
        else if (r.length > 4) {
          for (let i = 0; i + 2 <= r.length && toks.length < 16; i += 2) pushTok(r.slice(i, i + 2));
        }
      }
    } else if (rt.length >= 2) {
      pushTok(rt);
    }
  }
  if (!toks.length) return ucsEntries.slice(0, limit);
  const scored = [];
  for (const row of searchIndex) {
    let sc = 0;
    let hits = 0;
    for (const t of toks) {
      if (row.idLo === t) { sc += 120; hits++; }
      else if (row.idLo.startsWith(t)) { sc += 75; hits++; }
      else if (row.zhLo.includes(t)) { sc += 62; hits++; }
      else if (row.catLo.includes(t)) { sc += 52; hits++; }
      else if (row.synLo.includes(t)) { sc += 26; hits++; }
      else if (row.idLo.includes(t)) { sc += 32; hits++; }
    }
    if (hits === 0) continue;
    if (hits === toks.length && toks.length > 1) sc += 35;
    if (row.e.sub === 'MISC') sc -= 2;
    scored.push({ e: row.e, sc });
  }
  scored.sort((a, b) => b.sc - a.sc || a.e.id.localeCompare(b.e.id));
  return scored.slice(0, limit).map((x) => x.e);
}

export function parseUcsFilename(filename) {
  const base = String(filename || '').replace(/\.[^.]+$/, '').trim();
  if (!base) return null;
  const parts = base.split('_').filter(Boolean);
  if (parts.length < 2) return null;
  // 1) Official UCS v8.2.1: CatID[-UserCat]_FXName[_CreatorID[_SourceID[_UserData]]]
  const headParts = parts[0].split('-');
  const headId = headParts[0];
  const userCat = headParts.length > 1 ? headParts.slice(1).join('-') : '';
  const entry = getUcsEntry(headId);
  if (entry) {
    return {
      catId: entry.id,
      official: true,
      category: entry.cat,
      sub: entry.sub,
      catZh: entry.catZh,
      subZh: entry.subZh,
      catShort: entry.short,
      userCat,
      desc: parts[1] || '',
      fxName: parts[1] || '',
      creator: parts[2] || '',
      source: parts[3] || '',
      num: /^\d{1,4}$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : 0
    };
  }
  // 2) Short-prefix match (e.g., EXPL_Building_01 -> official EXPLMisc)
  const shortHits = byShort.get(headId.toUpperCase());
  if (shortHits && shortHits.length) {
    const subToken = (parts[1] || '').toLowerCase();
    const subMatch = shortHits.find((e) => e.sub.toLowerCase() === subToken || e.sub.toLowerCase().startsWith(subToken))
      || shortHits.find((e) => e.sub === 'MISC') || shortHits[0];
    return {
      catId: subMatch.id,
      official: false,
      category: subMatch.cat,
      sub: subMatch.sub,
      catZh: subMatch.catZh,
      subZh: subMatch.subZh,
      catShort: subMatch.short,
      userCat,
      desc: parts.slice(1).join('_'),
      fxName: parts.slice(1).join(' '),
      creator: '',
      source: '',
      num: /^\d{1,4}$/.test(parts[parts.length - 1]) ? Number(parts[parts.length - 1]) : 0
    };
  }
  return null;
}

export function suggestUcsForItem(item) {
  if (!item) return null;
  if (item.ucsCatId && isValidCatId(item.ucsCatId)) return getUcsEntry(item.ucsCatId);
  const fromName = parseUcsFilename(item.name);
  if (fromName && fromName.catId) return getUcsEntry(fromName.catId);
  const t = item.meta?.tags || {};
  const bag = [
    t.catId, t.category, t.subCategory, t.genre, t.keywords,
    item.name?.replace(/\.[^.]+$/, ''),
    item.dir ? item.dir.split(/[\\/]/).slice(-2).join(' ') : ''
  ].filter(Boolean).join(' ');
  const cleaned = bag.replace(/[0-9_.()[\]【】\-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;
  const hits = searchUcs(cleaned, 3);
  return hits[0] || null;
}

export function expandTermsFromCatIds(catIds, maxTerms = 36) {
  const out = new Set();
  for (const raw of (Array.isArray(catIds) ? catIds : [])) {
    const e = getUcsEntry(raw);
    if (!e) continue;
    out.add(e.id);
    if (e.short && e.short.length >= 3) out.add(e.short);
    if (e.cat) out.add(e.cat.toLowerCase());
    if (e.sub && e.sub !== 'MISC') out.add(e.sub.toLowerCase());
    if (e.catZh) out.add(e.catZh);
    if (e.subZh && e.subZh !== '其它') out.add(e.subZh);
    for (const s of (e.syn || '').split(/[,;]/)) {
      const w = s.trim().toLowerCase();
      if (w.length >= 3 && out.size < maxTerms) out.add(w);
    }
    for (const s of (e.synZh || '').split(/[、,，;；]/)) {
      const w = s.trim();
      if (w.length >= 2 && out.size < maxTerms) out.add(w);
    }
  }
  return [...out].slice(0, maxTerms);
}

export const UCS_TEMPLATES = [
  { id: 'standard', label: '标准 UCS 8.2.1', tpl: '{CatID}_{FXName}_{CreatorID}_{SourceID}' },
  { id: 'usercat', label: '含子类扩展 (UserCat)', tpl: '{CatID}-{SubCategory}_{FXName}_{CreatorID}_{SourceID}' },
  { id: 'indexed', label: '含序号归档', tpl: '{CatID}_{FXName}_{CreatorID}_{SourceID}_{Index}' },
  { id: 'compact', label: '简洁交付', tpl: '{CatID}_{FXName}_{Index}' },
  { id: 'orig', label: '保持原文件名', tpl: '{OrigName}' }
];

function sanitizeUcsSeg(s, allowSpace = false) {
  const re = allowSpace ? /[\\/:*?"<>|_]+/g : /[\\/:*?"<>|_\s]+/g;
  return String(s || '').replace(re, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
}

export function formatUcsExportName(item, opts = {}) {
  const origName = String(item?.name || 'SFX.wav');
  const extMatch = /\.[^.]+$/.exec(origName);
  const ext = extMatch ? extMatch[0].toLowerCase() : '.wav';
  const rawStem = origName.slice(0, origName.length - (extMatch ? extMatch[0].length : 0));
  const tpl = String(opts.template || '{CatID}_{FXName}_{CreatorID}_{SourceID}').trim();
  const warnings = [];

  if (tpl === '{OrigName}') {
    return { targetName: origName, catId: item?.ucsCatId || '', validCatId: true, catFolder: item?.ucsCatId || 'ORIG', warnings };
  }

  let entry = null;
  if (opts.catId && opts.catId !== '__AUTO__') entry = getUcsEntry(opts.catId);
  if (!entry) entry = suggestUcsForItem(item);
  const catId = entry ? entry.id : sanitizeUcsSeg(opts.catId && opts.catId !== '__AUTO__' ? opts.catId : 'MISC', false);
  const validCatId = !!entry;
  if (!validCatId) warnings.push(`非官方 CatID (${catId})`);

  let fxName = sanitizeUcsSeg(opts.fxOverride || rawStem, false);
  const prefRe = new RegExp(`^(${catId}|${entry?.short || ''})[-_]+`, 'i');
  if (catId && prefRe.test(fxName)) fxName = fxName.replace(prefRe, '') || fxName;
  fxName = fxName.slice(0, 48) || 'SFX';

  const creator = sanitizeUcsSeg(opts.creator || 'SB', false).toUpperCase() || 'SB';
  const source = sanitizeUcsSeg(opts.source || 'PROJ01', false).toUpperCase() || 'PROJ01';
  const idx = String(opts.index || 1).padStart(2, '0');
  const dateStr = new Date().toISOString().slice(0, 10).replace(/-/g, '');

  const vars = {
    CatID: catId,
    CatShort: entry?.short || catId.slice(0, 4).toUpperCase(),
    Category: sanitizeUcsSeg(entry?.cat || 'MISC', false),
    SubCategory: sanitizeUcsSeg(entry?.sub || 'MISC', false),
    FXName: fxName,
    CreatorID: creator,
    SourceID: source,
    Index: idx,
    Date: dateStr,
    OrigName: rawStem
  };

  let stem = tpl.replace(/\{([A-Za-z0-9]+)\}/g, (_m, k) => (vars[k] !== undefined ? vars[k] : ''));
  stem = stem.replace(/[\\/:*?"<>|]+/g, '').replace(/_+/g, '_').replace(/^_|_$/g, '') || `${catId}_${fxName}`;
  if (stem.length > 110) {
    warnings.push('文件名超过 110 字符，已自动截断');
    stem = stem.slice(0, 110);
  }
  const targetName = stem + ext;
  const catFolder = entry ? `${entry.cat}` : (catId || 'MISC');
  return { targetName, catId, validCatId, entry, catFolder, warnings };
}

// ===========================================================================
// 2.8.0 三层离线 UCS 分类检索与预打标引擎（大小写/词边界防误伤/中英同义词/父目录兜底）
// ===========================================================================
const UCS_EN_STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'into', 'onto', 'over', 'under', 'near', 'misc', 'other',
  'sound', 'sounds', 'sfx', 'fx', 'wav', 'mp3', 'flac', 'aif', 'aiff', 'ogg', 'm4a', 'loop', 'one',
  'shot', 'short', 'long', 'fast', 'slow', 'big', 'small', 'soft', 'hard', 'loud', 'quiet', 'new',
  'old', 'real', 'high', 'low', 'mid', 'mono', 'stereo', 'edit', 'mix', 'dry', 'wet', 'var', 'v1', 'v2',
  'sample', 'samples', 'sampled', 'sampler', 'sampl', 'audio', 'library', 'libraries', 'pack', 'bundle', 'folder', 'temp', 'test',
  'general', 'various', 'collection', 'kit', 'set', 'file', 'files', 'track', 'clip', 'sfx01',
  'oneshot', 'raw', 'slice', 'snippet', 'excerpt', 'fragment', 'portion', 'section', 'bit', 'bite', 'repeat', 'qa',
  'out', 'side', 'close', 'closing', 'start', 'starting', 'stop', 'first', 'second', 'third', 'hour',
  'flat', 'passing', 'pass', 'arms', 'arm', 'mark', 'marks', 'unit', 'used', 'rare', 'false', 'generic',
  'spare', 'spin', 'peel', 'summer', 'winter', 'spring', 'autumn', 'mountain', 'dirt', 'cream', 'rust',
  'seat', 'spoke', 'open', 'opening', 'pull', 'push', 'turn', 'turning', 'move', 'moving', 'pick', 'picking',
  'put', 'putting', 'take', 'hand', 'hands', 'manual', 'medium', 'heavy', 'light', 'gentle', 'morning',
  'night', 'day', 'calm', 'peaceful', 'desert', 'tropical', 'temperate', 'call', 'utility', 'equipment',
  'service', 'work', 'working', 'item', 'thing', 'part', 'piece', 'pieces', 'two', 'three', 'quick',
  'quickly', 'slowly', 'rapid', 'ext', 'int', 'retract', 'retracting', 'extend', 'extending',
  'single', 'double', 'triple', 'multi', 'front', 'back', 'left', 'right', 'top', 'bottom', 'center',
  'inner', 'outer', 'full', 'half', 'large', 'huge', 'tiny', 'mini', 'micro', 'giant', 'deep', 'wide',
  'narrow', 'thick', 'thin', 'clean', 'dirty', 'dark', 'bright', 'warm', 'cold', 'hot', 'cool',
  'smooth', 'rough', 'sharp', 'dull', 'power', 'normal', 'standard', 'basic', 'special', 'custom'
]);
const UCS_ZH_STOP = new Set([
  '工具', '警报', '设施', '紧急状态', '通用', '其它', '其他', '杂项', '室内', '室外', '背景',
  '动作', '开关', '开启', '关闭', '慢放', '快速', '大型', '小型', '中型', '农场', '军用'
]);

const UCS_EXTRA_SYN = {
  CLOTH: {
    en: ['cloth', 'clothes', 'clothing', 'fabric', 'garment', 'jacket', 'shirt', 'coat', 'jeans', 'pants', 'trousers', 'leather', 'silk', 'velcro', 'rustle', 'zipper', 'curtain', 'towel', 'blanket', 'cape', 'robe', 'sleeve'],
    zh: ['布料', '衣服', '衣物', '服装', '外套', '衬衫', '裤子', '织物', '棉布', '衣料', '拉链', '抖衣', '摩擦衣', '窗帘', '皮革']
  },
  DOORS: {
    en: ['door', 'doors', 'doorway', 'doorknob', 'gate', 'hatch', 'latch', 'knob', 'hinge', 'creak', 'knock', 'slam', 'sliding'],
    zh: ['门', '木门', '铁门', '房门', '开关门', '关门', '开门', '门锁', '门把手', '敲门', '门轴', '大门', '推拉门']
  },
  AIR: {
    en: ['air', 'hiss', 'pneumatic', 'suction', 'blow', 'blast', 'burst', 'steam', 'pressure', 'valve', 'deflate', 'inflate'],
    zh: ['气体', '气流', '喷气', '漏气', '放气', '充气', '气压', '气阀', '蒸汽']
  },
  AMBIENCE: {
    en: ['ambience', 'ambient', 'atmos', 'atmosphere', 'roomtone', 'background', 'bed', 'city', 'street', 'forest', 'park', 'interior', 'exterior'],
    zh: ['环境', '氛围', '底噪', '铺底', '室内环境', '室外环境', '街道', '城市', '森林', '房间底噪']
  },
  FOOTSTEPS: {
    en: ['footstep', 'footsteps', 'step', 'steps', 'walk', 'walking', 'run', 'running', 'boot', 'boots', 'shoe', 'shoes', 'heel', 'sneaker', 'gravel', 'stomp'],
    zh: ['脚步', '脚步声', '走路', '跑步', '皮鞋', '靴子', '高跟鞋', '踩踏']
  },
  WATER: {
    en: ['water', 'splash', 'drip', 'drop', 'pour', 'shower', 'stream', 'river', 'ocean', 'wave', 'bubble', 'underwater', 'faucet', 'tap', 'swim'],
    zh: ['水', '水流', '水花', '水滴', '流水', '淋浴', '喷水', '倒水', '海浪', '溪流', '水下', '气泡', '龙头']
  },
  FIRE: {
    en: ['fire', 'flame', 'burn', 'burning', 'torch', 'campfire', 'bonfire', 'crackle', 'blaze', 'ember', 'inferno'],
    zh: ['火', '火焰', '燃烧', '篝火', '火把', '噼啪', '大火', '火星']
  },
  VEHICLES: {
    en: ['car', 'cars', 'vehicle', 'engine', 'motor', 'truck', 'bus', 'van', 'motorcycle', 'bike', 'traffic', 'tire', 'horn', 'passby', 'drive', 'driving'],
    zh: ['车辆', '汽车', '引擎', '发动机', '卡车', '摩托', '车流', '鸣笛', '刹车', '行驶']
  },
  WEATHER: {
    en: ['rain', 'thunder', 'wind', 'storm', 'hail', 'snow', 'lightning', 'drizzle', 'breeze', 'gust'],
    zh: ['天气', '下雨', '雨声', '雷声', '打雷', '风声', '狂风', '暴风雨', '冰雹', '微风']
  },
  FOLEY: {
    en: ['foley', 'prop', 'props', 'handle', 'handling', 'pickup', 'putdown', 'grab', 'rustle', 'movement'],
    zh: ['拟音', '拿取', '放下', '道具', '摩擦', '动作音']
  },
  EXPLOSIONS: {
    en: ['explosion', 'explode', 'blast', 'bomb', 'grenade', 'detonation', 'boom', 'debris'],
    zh: ['爆炸', '爆破', '炸弹', '手雷', '轰鸣']
  },
  IMPACTS: {
    en: ['impact', 'hit', 'punch', 'thud', 'thump', 'crash', 'smash', 'bang', 'slam', 'strike', 'kick', 'slap'],
    zh: ['撞击', '冲击', '击打', '重击', '敲击', '摔落', '碰撞', '打击']
  },
  WEAPONS: {
    en: ['gun', 'gunshot', 'pistol', 'rifle', 'shotgun', 'sword', 'blade', 'knife', 'bow', 'arrow', 'reload', 'bullet', 'shell'],
    zh: ['武器', '枪声', '手枪', '步枪', '刀剑', '挥剑', '上膛', '弓箭', '子弹']
  },
  'USER INTERFACE': {
    en: ['ui', 'click', 'beep', 'bleep', 'chime', 'button', 'notification', 'alert', 'popup', 'hover', 'menu', 'toggle', 'confirm', 'error', 'ping'],
    zh: ['界面', '按键', '点击', '提示音', '弹窗', '通知', '叮', '嘀', '菜单', '交互']
  },
  TOOLS: {
    en: ['tool', 'tools', 'hammer', 'wrench', 'saw', 'drill', 'screwdriver', 'pliers', 'scissors', 'blade', 'knife', 'ratchet', 'socket', 'file', 'chisel', 'toolbox'],
    zh: ['工具箱', '扳手', '锯子', '电钻', '螺丝刀', '钳子', '剪刀', '刀片', '锉刀', '锤子', '木匠', '维修']
  },
  BIRDS: {
    en: ['bird', 'birds', 'chirp', 'tweet', 'crow', 'owl', 'eagle', 'hawk', 'seagull', 'pigeon', 'sparrow', 'wings', 'flock'],
    zh: ['鸟类', '鸟叫', '鸟鸣', '乌鸦', '猫头鹰', '老鹰', '海鸥', '麻雀', '鸽子']
  }
};

const ZH_NOISE_RE = /热门|专门|部门|窍门|入门|冷门|法门|门派|风格|风景|风俗|风险|风波|水平|水准|水果|水晶|水泥|火车|火星人|火爆/g;

let offlineIdxVer = 0;
let enTokenToCats = new Map();
let zhCatTerms = [];
let knownCatsUpper = new Set();

function stemEnToken(tok) {
  const out = [tok];
  if (tok.length > 4 && tok.endsWith('ies')) out.push(tok.slice(0, -3) + 'y');
  if (tok.length > 4 && tok.endsWith('ves')) out.push(tok.slice(0, -3) + 'f');
  if (tok.length > 4 && (tok.endsWith('es') || tok.endsWith('ed'))) out.push(tok.slice(0, -2));
  if (tok.length > 4 && tok.endsWith('ing')) out.push(tok.slice(0, -3));
  if (tok.length > 3 && tok.endsWith('s') && !tok.endsWith('ss')) out.push(tok.slice(0, -1));
  if (tok === 'clothes' || tok === 'clothing') out.push('cloth');
  return out;
}

function addEnTok(tok, catUpper) {
  const t = String(tok || '').toLowerCase().trim();
  if (!t || t.length < 2 || UCS_EN_STOP.has(t)) return;
  for (const s of stemEnToken(t)) {
    if (s.length < 2 || UCS_EN_STOP.has(s)) continue;
    let set = enTokenToCats.get(s);
    if (!set) { set = new Set(); enTokenToCats.set(s, set); }
    set.add(catUpper);
  }
}

function tokenizeEn(text) {
  const splitCamel = String(text || '').replace(/([a-z])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return splitCamel.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length >= 2);
}

function buildOfflineUcsIndex(list) {
  enTokenToCats = new Map();
  knownCatsUpper = new Set();
  const secondaryEn = new Map();
  const zhByCat = new Map();
  const pushZh = (cat, str) => {
    if (!str) return;
    let set = zhByCat.get(cat);
    if (!set) { set = new Set(); zhByCat.set(cat, set); }
    for (const part of String(str).split(/[\s,，、/|()（）;；]+/)) {
      const p = part.trim();
      if (!p) continue;
      if (/[^\x00-\x7f]/.test(p) && p.length >= 2) set.add(p);
    }
  };
  const addSecondary = (tok, catUpper) => {
    const t = String(tok || '').toLowerCase().trim();
    if (!t || t.length < 3 || UCS_EN_STOP.has(t)) return;
    for (const s of stemEnToken(t)) {
      if (s.length < 3 || UCS_EN_STOP.has(s)) continue;
      let set = secondaryEn.get(s);
      if (!set) { set = new Set(); secondaryEn.set(s, set); }
      set.add(catUpper);
    }
  };
  for (const e of (list || [])) {
    if (!e || !e.cat) continue;
    const cat = String(e.cat).toUpperCase();
    knownCatsUpper.add(cat);
    // 主词：大类自身英文名 + 官方 4 字母短码（始终精确归属）
    for (const tok of tokenizeEn(e.cat)) addEnTok(tok, cat);
    if (e.short && e.short.length >= 4) addEnTok(e.short, cat);
    // 次词：仅吸收 ≥4 字母的官方子类名（稍后严格限定只归属单一独占大类，杜绝跨类泛词污染）
    for (const tok of tokenizeEn(e.sub)) {
      if (tok.length >= 4) addSecondary(tok, cat);
    }
    pushZh(cat, e.catZh);
    pushZh(cat, e.catTw);
    pushZh(cat, e.catJa);
    pushZh(cat, e.catKo);
  }
  // 仅吸收唯一归属某个大类的强特征官方子类词（cats.size === 1）
  for (const [tok, cats] of secondaryEn.entries()) {
    if (cats.size !== 1) continue;
    let set = enTokenToCats.get(tok);
    if (!set) { set = new Set(); enTokenToCats.set(tok, set); }
    for (const c of cats) set.add(c);
  }
  for (const [cat, extra] of Object.entries(UCS_EXTRA_SYN)) {
    const targetCat = knownCatsUpper.has(cat) ? cat : ([...knownCatsUpper].find((k) => k.startsWith(cat.slice(0, 4))) || cat);
    knownCatsUpper.add(targetCat);
    for (const w of (extra.en || [])) addEnTok(w, targetCat);
    let set = zhByCat.get(targetCat);
    if (!set) { set = new Set(); zhByCat.set(targetCat, set); }
    for (const w of (extra.zh || [])) if (w) set.add(w);
  }
  const zhFreq = new Map();
  for (const set of zhByCat.values()) {
    for (const t of set) zhFreq.set(t, (zhFreq.get(t) || 0) + 1);
  }
  zhCatTerms = [...zhByCat.entries()].map(([cat, set]) => ({
    cat,
    terms: [...set].filter((t) => {
      if (UCS_ZH_STOP.has(t)) return false;
      const isCurated = !!(UCS_EXTRA_SYN[cat] && UCS_EXTRA_SYN[cat].zh && UCS_EXTRA_SYN[cat].zh.includes(t));
      return isCurated || ((zhFreq.get(t) || 0) <= 2 && t.length >= 2);
    })
  }));
  offlineIdxVer++;
}

export function getOfflineUcsIndexVersion() { return offlineIdxVer; }

function detectAuthoritativeUcsCats(it) {
  const auth = new Set();
  if (it.ucsCatId) {
    const e = getUcsEntry(it.ucsCatId);
    if (e && e.cat) auth.add(String(e.cat).toUpperCase());
  }
  if (it.ucs) {
    const rawCat = String(it.ucs.category || '').toUpperCase();
    if (rawCat && knownCatsUpper.has(rawCat)) auth.add(rawCat);
    const sh = String(it.ucs.catShort || '').toUpperCase();
    if (sh && byShort.has(sh)) {
      for (const e of byShort.get(sh)) if (e && e.cat) auth.add(String(e.cat).toUpperCase());
    }
  }
  const metaCat = it.meta && it.meta.tags && (it.meta.tags.category || it.meta.tags.Category || it.meta.tags.ucsCategory);
  if (metaCat) {
    const up = String(metaCat).trim().toUpperCase();
    if (knownCatsUpper.has(up)) auth.add(up);
    else {
      const e = getUcsEntry(up);
      if (e && e.cat) auth.add(String(e.cat).toUpperCase());
    }
  }
  // 剥离开头【中文标注】/ [标注] / (标注) 后再识别官方 UCS CatID / 4 字母短码前缀（如【Zippo打火机合盖声】FIRE... / TOOLH... / METLI... / CLOTHMv...）
  const rawStem = String(it.name || '').replace(/\.[^.]+$/, '').trim();
  const stripped = rawStem.replace(/^(?:【[^】]*】|\[[^\]]*\]|\([^)]*\)|（[^）]*）|\s)+/, '').trim();
  const candidates = [stripped.split(/[\s_-]+/)[0] || ''];
  if (rawStem !== stripped) candidates.push(rawStem.split(/[\s_-]+/)[0] || '');
  for (const head of candidates) {
    if (!head || head.length < 4) continue;
    const exact = getUcsEntry(head);
    if (exact && exact.cat) { auth.add(String(exact.cat).toUpperCase()); continue; }
    // 驼峰式官方缩写：4~5 个大写字母开头（如 TOOLHand, METLImp, OBJTMisc, FIREMisc, CLOTHMvmt, VEHCar）
    const m = /^([A-Z]{4,5})(?:[A-Z][a-z]|$)/.exec(head);
    if (m) {
      const p4 = m[1].slice(0, 4);
      if (byShort.has(p4)) {
        for (const e of byShort.get(p4)) if (e && e.cat) auth.add(String(e.cat).toUpperCase());
      } else if (knownCatsUpper.has(m[1])) {
        auth.add(m[1]);
      } else if (m[1] === 'CLOTH' && knownCatsUpper.has('CLOTH')) {
        auth.add('CLOTH');
      }
    }
  }
  return [...auth];
}

export function classifyOfflineUcsTags(it) {
  if (!it) return [];
  // 第 1 层（权威锁定）：明确带官方 UCS CatID / 元数据分类的素材直接锁死，不被父目录/长描述泛词污染
  const auth = detectAuthoritativeUcsCats(it);
  if (auth.length) return auth;

  // 第 2 层（无官方 UCS 前缀时）：按字段权重综合打分，取高置信度 Top-1（必要时 Top-2）
  const scores = new Map();
  const bump = (cat, w) => { scores.set(cat, (scores.get(cat) || 0) + w); };
  const scoreText = (text, w) => {
    if (!text) return;
    const seenEn = new Set();
    for (const tok of tokenizeEn(text)) {
      if (UCS_EN_STOP.has(tok)) continue;
      for (const st of stemEnToken(tok)) {
        if (UCS_EN_STOP.has(st)) continue;
        const hit = enTokenToCats.get(st);
        if (!hit) continue;
        for (const c of hit) {
          const k = `${c}:${st}`;
          if (seenEn.has(k)) continue;
          seenEn.add(k);
          bump(c, w / Math.sqrt(hit.size));
        }
      }
    }
    if (/[^\x00-\x7f]/.test(text)) {
      const cleaned = text.replace(ZH_NOISE_RE, ' ');
      for (const row of zhCatTerms) {
        let hits = 0;
        for (const term of row.terms) {
          if (cleaned.includes(term)) {
            hits++;
            bump(row.cat, w * (term.length >= 2 ? 1.0 : 0.65));
            if (hits >= 2) break;
          }
        }
      }
    }
  };

  const stem = String(it.name || '').replace(/\.[^.]+$/, '');
  const lastDir = String(it.dir || '').split(/[\\/]/).filter(Boolean).slice(-1).join(' ');
  const desc = (it.meta && (it.meta.description || (it.meta.tags && it.meta.tags.description))) || '';
  const kw = (it.meta && it.meta.tags && it.meta.tags.keywords) || '';
  scoreText(stem, 3.0);
  scoreText(`${it.notes || ''} ${kw}`, 1.6);
  scoreText(lastDir, 1.2);
  scoreText(desc, 0.7);

  const ranked = [...scores.entries()].filter(([, s]) => s >= 1.2).sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return [];
  const out = [ranked[0][0]];
  if (ranked.length > 1 && ranked[1][1] >= Math.max(2.5, ranked[0][1] * 0.72)) out.push(ranked[1][0]);
  return out;
}

export function ensureItemUcsTags(it, force = false) {
  if (!it) return [];
  if (!force && it._ucsTagsVer === offlineIdxVer && Array.isArray(it.ucsTags)) return it.ucsTags;
  it.ucsTags = classifyOfflineUcsTags(it);
  it._ucsTagsVer = offlineIdxVer;
  return it.ucsTags;
}
