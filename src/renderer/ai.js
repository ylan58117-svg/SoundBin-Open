'use strict';

/* ==========================================================================
   ai.js — 库内语义检索（本地规则）+ 给外部 Agent 的提示词与回包解析

   设计目标：声音设计师用中文描述一个还不存在的声音（"硬底鞋在瓷砖走廊慢走"），
   库里的素材名却基本是英文（UCS 命名，如 FOLEY_Footsteps_Tile_Slow_01.wav）。
   所以这里做两件事：

   1. 本地本体匹配：中文概念 -> 英文词根 -> 素材名/分类/标签/路径的打分。
      不联网、不要 key 也能用，结果是"候选排序 + 为什么匹配"。
   2. 把本地召回的前 N 条交给外部 Agent（DeepSeek / 任意 OpenAI 兼容接口）
      重排并给理由；Agent 只能在候选里挑，避免它编出不存在的文件名。

   这个模块不碰 DOM，可以单独用 ELECTRON_RUN_AS_NODE 跑测试。
   ========================================================================== */

// ---------------------------------------------------------------------------
// 概念表
//
// zh: 用户可能打出来的中文片段（子串匹配）
// en: 素材名里的英文词根（按 token 前缀匹配，所以 "foot" 能命中 footsteps）
// w : 概念权重——越"具体"的给越高，泛词（氛围、紧张）给低，免得它们吃掉排序
// ---------------------------------------------------------------------------
export const CONCEPTS = [
  // ---- 恐怖 / 氛围 ----
  { id: 'horror', label: '恐怖/诡异', w: 1.5,
    zh: ['恐怖', '诡异', '阴森', '惊悚', '幽灵', '鬼', '灵异', '不祥', '邪门', '悬疑', '毛骨悚然', '压迫'],
    en: ['horror', 'eerie', 'creepy', 'sinister', 'ghost', 'haunt', 'demon', 'dread', 'unsettl', 'scare', 'sting', 'ritual', 'occult', 'spectral', 'nightmare', 'sinister'] },
  { id: 'tension', label: '紧张/悬念', w: 0.9,
    zh: ['紧张', '悬念', '危机', '不安'],
    en: ['tension', 'tense', 'suspense', 'thrill', 'rising', 'ominous'] },
  { id: 'waterphone', label: '水琴/弓弦金属', w: 1.8,
    zh: ['水琴', '弓弦', '金属摩擦', '钢片', '玻璃琴', '歌唱碗'],
    en: ['waterphone', 'bowed', 'bow', 'singing', 'harmonica', 'scrape', 'friction'] },
  { id: 'whisper', label: '低语/耳语', w: 1.2,
    zh: ['低语', '耳语', '窃窃私语', '呢喃'],
    en: ['whisper', 'murmur', 'chant'] },
  { id: 'drone', label: '持续低频/嗡鸣', w: 1.0,
    zh: ['持续低频', '低频', '嗡鸣', '持续音', '底噪'],
    en: ['drone', 'hum', 'rumble', 'sub', 'low'] },

  // ---- 具体动作 / 拟音 ----
  { id: 'knock', label: '敲门/叩击', w: 1.7,
    zh: ['敲门', '叩', '敲打', '拍门', '敲击'],
    en: ['knock', 'rap', 'tap', 'thump'] },
  { id: 'door', label: '门/吱呀', w: 1.3,
    zh: ['门', '吱呀', '合页', '门框'],
    en: ['door', 'creak', 'hinge', 'slam', 'gate'] },
  { id: 'drop', label: '掉落/坠落', w: 1.6,
    zh: ['掉落', '落下', '坠落', '跌落', '倒塌', '倒地'],
    en: ['drop', 'fall', 'fell', 'tumble', 'collapse', 'topple', 'slump'] },
  { id: 'smash', label: '摔碎/破碎', w: 1.8,
    zh: ['摔碎', '破碎', '碎裂', '玻璃碎', '砸', '爆裂', '分崩'],
    en: ['smash', 'shatter', 'break', 'debris', 'crash', 'broken', 'fracture', 'shard'] },
  { id: 'footstep', label: '脚步', w: 1.9,
    zh: ['脚步', '走路', '步行', '鞋', '靴', '踏步', '足音', '慢走', '行走'],
    en: ['footstep', 'foot', 'step', 'walk', 'heel', 'shoe', 'boot', 'stomp', 'sneaker'] },
  { id: 'tile', label: '瓷砖/硬质地面', w: 1.5,
    zh: ['瓷砖', '地砖', '陶瓷', '大理石', '水泥', '混凝土', '石板', '油毡', '硬地'],
    en: ['tile', 'tiled', 'ceramic', 'marble', 'concrete', 'linoleum', 'hard'] },
  { id: 'corridor', label: '走廊/通道', w: 1.4,
    zh: ['走廊', '过道', '通道', '楼道', '楼梯间', '巷道', '狭长', '狭窄'],
    en: ['corridor', 'hallway', 'hall', 'passage', 'stairwell', 'alley', 'narrow'] },
  { id: 'room', label: '房间/室内', w: 0.8,
    zh: ['房间', '室内', '屋子'],
    en: ['room', 'interior', 'indoor', 'apartment'] },

  // ---- 空间 / 混响（用户需求里最常见的约束）----
  { id: 'reverb', label: '混响/尾音', w: 1.6,
    zh: ['混响', '回响', '回声', '尾音', '残响', '空间感'],
    en: ['reverb', 'reverber', 'echo', 'tail', 'reflection', 'wet', 'cavern'] },
  { id: 'early', label: '早期反射', w: 1.5,
    zh: ['早期反射', '早期', '直达声', '反射'],
    en: ['early', 'reflection', 'slap', 'direct'] },
  { id: 'dry', label: '干声/近距', w: 1.3,
    zh: ['干声', '干净', '近距离', '贴耳', '近场', '无混响'],
    en: ['dry', 'close', 'near', 'intimate', 'tight'] },
  { id: 'distant', label: '远处/远场', w: 1.1,
    zh: ['远处', '遥远', '远场', '远方'],
    en: ['distant', 'far', 'depth', 'recede'] },

  // ---- 材质 ----
  { id: 'metal', label: '金属', w: 1.2,
    zh: ['金属', '铁', '钢', '铜', '铝', '铃'],
    en: ['metal', 'metallic', 'steel', 'iron', 'brass', 'copper', 'bell', 'anvil'] },
  { id: 'wood', label: '木头', w: 1.2,
    zh: ['木头', '木质', '木箱', '木门'],
    en: ['wood', 'wooden', 'timber', 'plank', 'log'] },
  { id: 'glass', label: '玻璃', w: 1.3,
    zh: ['玻璃', '酒杯', '灯泡'],
    en: ['glass', 'bottle', 'bulb', 'window'] },
  { id: 'plastic', label: '塑料/合成', w: 1.0,
    zh: ['塑料', '合成材料'],
    en: ['plastic', 'synthetic', 'pvc'] },
  { id: 'stone', label: '石头/沙砾', w: 1.2,
    zh: ['石头', '岩石', '碎石', '沙砾', '土'],
    en: ['stone', 'rock', 'gravel', 'rubble', 'sand', 'dirt', 'soil', 'pebble'] },
  { id: 'fabric', label: '布料/皮革', w: 1.0,
    zh: ['布', '织物', '衣服', '丝绸', '皮革'],
    en: ['cloth', 'fabric', 'textile', 'silk', 'leather', 'denim'] },
  { id: 'water', label: '水', w: 1.2,
    zh: ['水', '水声', '水滴', '浪', '溅', '潮'],
    en: ['water', 'liquid', 'splash', 'drip', 'wave', 'pour', 'bubble'] },
  { id: 'fire', label: '火', w: 1.1,
    zh: ['火', '火焰', '燃烧', '篝火'],
    en: ['fire', 'flame', 'burn', 'ember', 'torch'] },
  { id: 'wind', label: '风', w: 1.1,
    zh: ['风', '风声', '阵风', '呼啸'],
    en: ['wind', 'gust', 'breeze', 'howl', 'whistle'] },
  { id: 'rain', label: '雨', w: 1.1,
    zh: ['雨', '暴雨'],
    en: ['rain', 'downpour', 'drizzle', 'storm'] },
  { id: 'thunder', label: '雷', w: 1.2,
    zh: ['雷', '打雷'],
    en: ['thunder', 'lightning'] },
  { id: 'snow', label: '雪/冰', w: 1.0,
    zh: ['雪', '冰'],
    en: ['snow', 'ice', 'frost'] },

  // ---- 生物 ----
  { id: 'animal', label: '动物', w: 1.1,
    zh: ['动物', '狗', '猫', '鸟', '马', '牛', '虫', '狼', '乌鸦', '鼠'],
    en: ['animal', 'dog', 'cat', 'bird', 'horse', 'crow', 'wolf', 'insect', 'rat', 'cow'] },
  { id: 'human', label: '人声', w: 1.1,
    zh: ['人声', '人群', '说话', '笑', '尖叫', '喘', '呼吸', '喊'],
    en: ['human', 'voice', 'crowd', 'people', 'laugh', 'scream', 'breath', 'shout', 'grunt'] },
  { id: 'creature', label: '怪物/巨兽', w: 1.3,
    zh: ['怪物', '巨兽', '野兽', '嘶吼'],
    en: ['creature', 'monster', 'beast', 'growl', 'roar', 'snarl'] },
  { id: 'child', label: '小孩', w: 1.0,
    zh: ['小孩', '儿童', '婴儿', '童声'],
    en: ['child', 'kid', 'baby', 'children'] },

  // ---- 机械 / 电子 ----
  { id: 'machine', label: '机械', w: 1.2,
    zh: ['机械', '机器', '引擎', '马达', '电机', '伺服', '液压', '机器人', '齿轮'],
    en: ['machine', 'engine', 'motor', 'servo', 'hydraulic', 'robot', 'gear', 'mech', 'piston'] },
  { id: 'electric', label: '电子/电流', w: 1.1,
    zh: ['电子', '电流', '电', '电流声', '嗡'],
    en: ['electric', 'electro', 'buzz', 'hum', 'static', 'glitch', 'zap'] },
  { id: 'weapon', label: '武器/爆炸', w: 1.3,
    zh: ['枪', '武器', '刀', '剑', '弓', '爆炸', '炮'],
    en: ['gun', 'weapon', 'sword', 'knife', 'explosion', 'blast', 'shot', 'rifle', 'cannon'] },
  { id: 'impact', label: '撞击/重击', w: 1.4,
    zh: ['撞击', '冲击', '重击', '锤', '猛击'],
    en: ['impact', 'hit', 'strike', 'punch', 'hammer', 'slam', 'thud'] },
  { id: 'friction', label: '摩擦/刮擦', w: 1.2,
    zh: ['摩擦', '刮', '蹭', '拖'],
    en: ['friction', 'scrape', 'scrub', 'rub', 'drag', 'slide'] },

  // ---- 转场 / UI ----
  { id: 'whoosh', label: '呼啸/转场', w: 1.2,
    zh: ['呼啸', '转场', '掠过', '风切', '过渡'],
    en: ['whoosh', 'swoosh', 'swish', 'transition', 'riser', 'passby', 'flyby'] },
  { id: 'ui', label: '界面音', w: 1.0,
    zh: ['界面', '提示音', '点击', '按钮', '通知'],
    en: ['ui', 'interface', 'click', 'beep', 'notification', 'button', 'menu', 'error'] },
  { id: 'alarm', label: '警报', w: 1.2,
    zh: ['警报', '警笛', '报警'],
    en: ['alarm', 'siren', 'warning', 'alert', 'klaxon'] },
  { id: 'phone', label: '电话/铃', w: 1.0,
    zh: ['电话', '手机', '铃响'],
    en: ['phone', 'telephone', 'ring', 'ringtone'] },
  { id: 'clock', label: '钟表/滴答', w: 1.0,
    zh: ['钟', '表', '滴答'],
    en: ['clock', 'tick', 'tock', 'alarm', 'watch'] },

  // ---- 音色 / 音乐 ----
  { id: 'scifi', label: '科幻', w: 1.2,
    zh: ['科幻', '未来', '太空', '外星', '飞船', '激光'],
    en: ['sci-fi', 'scifi', 'space', 'alien', 'spaceship', 'laser', 'futuristic'] },
  { id: 'magic', label: '魔法', w: 1.1,
    zh: ['魔法', '法术', '施法', '奇幻'],
    en: ['magic', 'spell', 'arcane', 'fantasy', 'shimmer'] },
  { id: 'synth', label: '合成器/音调', w: 1.0,
    zh: ['合成', '音调', '和弦', '低音', '鼓点', '节拍'],
    en: ['synth', 'bass', 'pad', 'chord', 'beat', 'loop', 'arp'] },
  { id: 'music', label: '音乐/旋律', w: 1.0,
    zh: ['音乐', '旋律', '节奏'],
    en: ['music', 'melody', 'rhythm', 'tempo', 'score'] },
  { id: 'ambience', label: '环境氛围', w: 0.8,
    zh: ['环境', '氛围', '背景', '底噪', '场'],
    en: ['ambience', 'ambient', 'atmos', 'background', 'bed', 'tone'] },
  { id: 'old', label: '老旧/复古', w: 0.9,
    zh: ['老旧', '破旧', '复古', '年代感', '锈'],
    en: ['old', 'vintage', 'retro', 'antique', 'rusty', 'worn'] },
  { id: 'vehicle', label: '交通工具', w: 1.2,
    zh: ['车', '汽车', '摩托', '火车', '飞机', '船'],
    en: ['car', 'vehicle', 'motorcycle', 'train', 'plane', 'boat', 'truck', 'tire'] }
];

// 否定词：出现在概念前一小段里，就当成"要避开这个"
const NEG = ['不要', '不能', '没有', '不用', '无需', '避免', '别', '无', '去掉', '减去', '不', 'without', 'no', 'avoid', 'exclude', 'excluding', 'not', 'minus'];

// 字段权重：名字最可信，标签和路径次之
const FIELD_W = [1.0, 0.7, 0.6, 0.35];
const FIELD_MAX = FIELD_W.reduce((a, b) => a + b, 0);

// ---------------------------------------------------------------------------
// 分词 / 文档
// ---------------------------------------------------------------------------
const TOKEN_RE = /[a-z0-9]+/g;

function tokensOf(text) {
  const out = new Set();
  const s = (text || '').toLowerCase();
  let m;
  while ((m = TOKEN_RE.exec(s))) {
    let t = m[0];
    if (t.length > 3) {
      if (t.endsWith('ies')) t = t.slice(0, -3) + 'y';
      else if (t.endsWith('es') && !t.endsWith('ses')) t = t.slice(0, -2);
      else if (t.endsWith('s') && !t.endsWith('ss')) t = t.slice(0, -1);
    }
    out.add(t);
  }
  return out;
}

function tagText(it) {
  const parts = [];
  const t = it.meta && it.meta.tags;
  if (t && typeof t === 'object') {
    for (const k of Object.keys(t)) {
      const v = t[k];
      if (typeof v === 'string' || typeof v === 'number') parts.push(String(v));
      else if (Array.isArray(v)) parts.push(v.join(' '));
    }
  }
  for (const g of (it.meta && it.meta.tagGroups) || []) {
    for (const row of g.rows || []) if (row[1]) parts.push(String(row[1]));
  }
  return parts.join(' ');
}

/** 一个条目的检索文档：保留原文（给中文子串用）和 token 集合（给英文词根用）。 */
function docFor(it) {
  if (it._aiDoc) return it._aiDoc;
  const ucs = [
    it.ucsCatId || '',
    it.ucs ? [it.ucs.catId, it.ucs.category, it.ucs.sub, it.ucs.fxName, it.ucs.desc].filter(Boolean).join(' ') : ''
  ].filter(Boolean).join(' ');
  const tagAndNotes = [tagText(it), it.notes || ''].filter(Boolean).join(' ');
  const texts = [
    (it.name || '').replace(/\.[^.]+$/, ''),
    ucs,
    tagAndNotes,
    it.dir || ''
  ].map((s) => String(s).toLowerCase());
  const fields = texts.map((text, i) => ({ text, tokens: tokensOf(text), w: FIELD_W[i] }));
  const all = new Set();
  for (const f of fields) for (const t of f.tokens) all.add(t);
  it._aiDoc = { fields, all, blob: texts.join(' ') };
  return it._aiDoc;
}

/** 名字、分类等改过以后要重新生成文档。 */
export function invalidateDoc(it) {
  if (!it) return;
  delete it._aiDoc;
  delete it._aiFam;
}

// ---------------------------------------------------------------------------
// 查询解析
// ---------------------------------------------------------------------------
// 2.1.10 修复中文否定词跨分句误判（如「夜晚无人街道所能铺底的环境」把「无」错挂到「环境氛围」上）
import { getLang, LANG_META } from './i18n.js';

function aiLangName(lang) {
  const code = lang || getLang();
  return (LANG_META[code] && LANG_META[code].llmName) || 'English';
}

const NEG_STRONG = ['不要', '不能', '没有', '沒有', '不用', '无需', '無需', '避免', '去掉', '减去', '别带', '別帶', '别要', '不含', '不要带', 'なし', '無し', '除く', '抜き', '없이', '제외', '빼고', '없는'];
const NEG_FIXED_COMPOUNDS = /无人|無人|无声|無聲|无杂音|无线|无缝|无限|无损|不错|不少|不小/g;
function isNegated(q, at) {
  const from = Math.max(0, at - 14);
  let before = q.slice(from, at);
  // 遇到分句/修饰边界立刻截断，不跨句传染
  const cut = Math.max(
    before.lastIndexOf('，'), before.lastIndexOf(','), before.lastIndexOf('。'),
    before.lastIndexOf('；'), before.lastIndexOf(';'), before.lastIndexOf('、'),
    before.lastIndexOf('\n'), before.lastIndexOf('的'), before.lastIndexOf('能'),
    before.lastIndexOf('所'), before.lastIndexOf('和'), before.lastIndexOf('与')
  );
  if (cut >= 0) before = before.slice(cut + 1);
  if (!before.trim()) return false;
  const tail2 = before.slice(-2);
  if (/^(不要|不能|没有|沒有|不用|无需|無需|避免|去掉|减去|不含)$/.test(tail2) || /(别|別|无|無|不)$/.test(before)) {
    return true;
  }
  const cleaned = before.replace(NEG_FIXED_COMPOUNDS, '');
  if (NEG_STRONG.some((n) => cleaned.includes(n))) return true;
  if (/(?:^|[^a-z])(no|without|avoid|exclude|excluding|not|minus)\s*$/i.test(cleaned)) return true;
  // Japanese/Korean post-position negation right after the keyword (e.g. "音楽なし" / "음악 없이")
  const after = q.slice(at, Math.min(q.length, at + 16));
  if (/^[^\s,，。;；]{1,10}\s*(?:なし|無し|抜き|不要|除く|없이|제외|빼고|없는)/.test(after)) return true;
  return false;
}

/**
 * 把一句中文/英文需求拆成"要什么"和"避开什么"。
 * 返回 { items: [{concept, neg, w}], literals: [英文词], labels: [...] }
 */
export function parseQuery(query) {
  const q = String(query || '').toLowerCase();
  const items = [];
  const seen = new Set();

  for (const c of CONCEPTS) {
    let at = -1;
    for (const z of c.zh) {
      const i = q.indexOf(z);
      if (i >= 0 && (at < 0 || i < at)) at = i;
    }
    for (const e of c.en) {
      const re = new RegExp('(^|[^a-z0-9])' + e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[a-z0-9]*', 'g');
      const m = re.exec(q);
      if (m) {
        const i = m.index + m[1].length;
        if (at < 0 || i < at) at = i;
      }
    }
    if (at < 0) continue;
    const key = c.id + (isNegated(q, at) ? '-neg' : '');
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ concept: c, neg: isNegated(q, at), w: c.w });
  }

  // 概念表里没有的英文词也要能命中（素材名里的专有词）
  const literals = [];
  const known = new Set();
  for (const c of CONCEPTS) for (const e of c.en) known.add(e);
  let m;
  const re = /[a-z0-9]{3,}/g;
  while ((m = re.exec(q))) {
    const t = m[0];
    if (known.has(t)) continue;
    if (isNegated(q, m.index)) continue;
    if (!literals.includes(t)) literals.push(t);
  }

  return {
    items,
    literals,
    positive: items.filter((i) => !i.neg),
    negative: items.filter((i) => i.neg),
    labels: items.map((i) => (i.neg ? '避开 ' : '') + i.concept.label)
  };
}

/** 3.7.0 从自然语言检索句中解析用户明确指定的条数（如「找5个铁门声」「评分前8」「top 10 sounds」），避开 Hz/dB/秒/星/bit 等技术单位 */
export function extractRequestedCount(query) {
  const q = String(query || '').trim();
  if (!q) return 0;
  const zhNumToInt = (raw) => {
    const s = String(raw || '').trim();
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const map = { '零': 0, '一': 1, '二': 2, '两': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
    if (s === '十') return 10;
    if (s.includes('十')) {
      const [a, b] = s.split('十');
      const tens = a ? (map[a] ?? 0) : 1;
      const ones = b ? (map[b] ?? 0) : 0;
      return tens * 10 + ones;
    }
    if (s === '百' || s === '一百') return 100;
    return map[s] ?? 0;
  };
  const clampN = (n) => (Number.isFinite(n) && n >= 1 && n <= 100) ? Math.floor(n) : 0;
  // 先剔除明确技术参数，避免「4星」「5秒」「100Hz」「24bit」「4 star」误触发
  const clean = q
    .replace(/\b\d+(?:\.\d+)?\s*(?:k?hz|db|ms|sec|secs|seconds?|bits?|bpm|ch|channels?|stars?|k)\b/gi, ' ')
    .replace(/\d+(?:\.\d+)?\s*(?:赫兹|千赫|分贝|毫秒|秒钟|秒|分钟|小时|星以上|星以下|星|位|声道|比特|千字节|兆)/g, ' ');

  const patterns = [
    /(?:排名前|评分前|高分前|最像的?前|最匹配的?前|只要前|前)\s*([1-9]\d{0,2}|[一二两兩三四五六七八九十]{1,3})\s*(?:个|条|段|首|款|份|声|组|位|名|支)?/,
    /(?:找(?:出)?|挑(?:选|出)?|选(?:出)?|给(?:我)?|来|列(?:出)?|搜(?:索|出)?|筛(?:选|出)?|只要|最多|返回|输出|要)\s*(?:最[好佳匹配高分相似]*的?\s*)?(?:大约|大概|约)?\s*([1-9]\d{0,2}|[一二两兩三四五六七八九十]{1,3})\s*(?:个|条|段|首|款|份|声|组|支)/,
    /\b(?:top|best|first)\s+([1-9]\d{0,2})\b/i,
    /\b(?:find|give\s+me|show(?:\s+me)?|pick|return|list|get)\s+(?:me\s+)?(?:the\s+)?(?:top\s+|best\s+)?([1-9]\d{0,2})\s+[a-z][a-z0-9-]*/i
  ];
  for (const re of patterns) {
    const hit = clean.match(re);
    if (hit && hit[1]) {
      const n = clampN(zhNumToInt(hit[1]));
      if (n > 0) return n;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// 打分
// ---------------------------------------------------------------------------
function conceptHit(concept, doc) {
  const hits = [];
  for (const f of doc.fields) {
    let hit = false;
    for (const z of concept.zh) if (f.text.includes(z)) { hit = true; break; }
    if (!hit) {
      for (const e of concept.en) {
        for (const t of f.tokens) {
          if (t === e || (e.length >= 3 && t.startsWith(e))) { hit = true; break; }
        }
        if (hit) break;
      }
    }
    if (hit) hits.push(f.w);
  }
  return hits;
}

/**
 * 在 items 里按需求打分排序。
 * @returns {{results: Array<{item, score, pct, reasons, hits}>, parsed, matched}}
 */
export function searchLibrary(items, query, opts = {}) {
  const limit = opts.limit || 80;
  const minScore = Number.isFinite(opts.minScore) ? opts.minScore : 0.02;
  const extraTerms = (Array.isArray(opts.extraTerms) ? opts.extraTerms : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  const extraAvoid = (Array.isArray(opts.extraAvoid) ? opts.extraAvoid : [])
    .map((t) => String(t || '').trim())
    .filter(Boolean);
  const parsed = parseQuery(query);
  const pool = Array.isArray(items) ? items : [];
  if (!parsed.items.length && !parsed.literals.length && !extraTerms.length) {
    return { results: [], parsed, total: pool.length };
  }

  const posW = parsed.positive.reduce((s, i) => s + i.w, 0) || 1;
  const results = [];

  for (const it of pool) {
    const doc = docFor(it);
    let score = 0;
    const reasons = [];
    const hitIds = [];

    for (const entry of parsed.items) {
      const hits = conceptHit(entry.concept, doc);
      if (!hits.length) continue;
      const raw = hits.reduce((a, b) => a + b, 0) / FIELD_MAX;
      if (entry.neg) {
        score -= entry.w * 1.6 * raw;
      } else {
        score += entry.w * raw;
        reasons.push(entry.concept.label);
        hitIds.push(entry.concept.id);
      }
    }

    for (const lit of parsed.literals) {
      let best = 0;
      for (const f of doc.fields) {
        for (const t of f.tokens) {
          if (t === lit || t.startsWith(lit)) { best = Math.max(best, f.w); break; }
        }
      }
      if (best) {
        score += 0.5 * best;
        if (!reasons.length) reasons.push(lit);
      }
    }

    // Agent 扩出来的词只当「辅证」：权重压到原句概念命中的 45% 并封顶，
    // 作用是扩大召回（点名到词的也能捞上来），不是让它盖过原始需求。
    if (extraTerms.length) {
      let ex = 0;
      let firstHit = '';
      for (const term of extraTerms) {
        const w = termWeight(doc, term);
        if (!w) continue;
        ex += w;
        if (!firstHit) firstHit = term;
      }
      if (ex > 0) {
        score += Math.min(1.1, ex * 0.45);
        if (firstHit && !reasons.includes(firstHit)) reasons.push(firstHit);
      }
    }
    for (const term of extraAvoid) {
      if (termWeight(doc, term)) score -= 0.35;
    }

    if (score <= minScore) continue;
    // 归一化：正概念全中、且都在名字里时接近 1
    const norm = Math.min(1, score / (posW * 1.15));
    results.push({
      item: it,
      score: norm,
      pct: Math.round(norm * 100),
      reasons,
      hits: hitIds
    });
  }

  results.sort((a, b) => b.score - a.score || String(a.item.name).localeCompare(String(b.item.name)));
  return { results: results.slice(0, limit), parsed, total: pool.length };
}

/** 一个检索词在条目里的命中强度（0..1，按命中字段的权重取最大）。2.1.9 修复英文多词短语匹配为 0 的 BUG！ */
function termWeight(doc, term) {
  const t = String(term || '').toLowerCase().trim();
  if (!t) return 0;
  const isLatin = /^[a-z0-9 .'&()_-]+$/.test(t);
  let best = 0;
  if (isLatin) {
    const parts = t.split(/[^a-z0-9]+/).filter(Boolean);
    if (!parts.length) return 0;
    const latinHit = (f, p) => {
      // 短拉丁词（如 car / ice / gun / dog）强制按词边界或词根前缀命中，杜绝 scar/carpet/voice 误召回
      if (p.length <= 4) {
        for (const tok of f.tokens) {
          if (tok === p || (p.length >= 3 && tok.startsWith(p))) return true;
        }
        return false;
      }
      if (f.text.includes(p)) return true;
      for (const tok of f.tokens) {
        if (tok.startsWith(p)) return true;
      }
      return false;
    };
    for (const f of doc.fields) {
      if (parts.length === 1) {
        if (latinHit(f, parts[0])) best = Math.max(best, f.w);
      } else {
        // 多词短语（如 "night street" / "door open"）：所有词都出现在同一字段内即命中，跨字段部分命中给 0.65 权重
        if (parts.every((p) => latinHit(f, p))) best = Math.max(best, f.w);
      }
    }
    if (!best && parts.length > 1) {
      if (parts.every((p) => doc.fields.some((f) => latinHit(f, p)))) best = 0.65;
    }
    return best;
  }
  for (const f of doc.fields) {
    if (f.text.includes(t)) best = Math.max(best, f.w);
  }
  return best;
}

// ---------------------------------------------------------------------------
// Agent（OpenAI 兼容 /chat/completions）
// ---------------------------------------------------------------------------

/** 给模型看的精简候选行：省 token，也让它只能在这几条里挑；2.1.7 附带官方 UCS CatID 与真实 FFT 声学特征。 */
export function candidateRows(results, max = 60, spectralMap = null) {
  return results.slice(0, max).map((r) => {
    const it = r.item;
    const m = it.meta || {};
    const why = Array.isArray(r.reasons) && r.reasons.length ? r.reasons : r.reason ? [r.reason] : [];
    const sp = spectralMap && spectralMap[it.path];
    const specNote = sp && Array.isArray(sp.tags) && sp.tags.length ? sp.tags.join('/') : (r.specTags ? r.specTags.join('/') : '');
    const ucsStr = it.ucsCatId || (it.ucs ? [it.ucs.catId || it.ucs.category, it.ucs.sub].filter(Boolean).join('/') : '');
    return [
      it.path,
      it.name,
      ucsStr,
      (it.ucs && (it.ucs.fxName || it.ucs.desc)) || '',
      Number.isFinite(m.duration) ? Math.round(m.duration * 10) / 10 : 0,
      m.sampleRate || 0,
      m.channels || 0,
      [why.join(' '), specNote ? `声学:${specNote}` : ''].filter(Boolean).join(' | ')
    ];
  });
}

function formatVisionBrief(vision, rawQuery) {
  if (!vision || typeof vision !== 'object') return '需求：' + String(rawQuery || '');
  const scene = String(vision.scene || '').trim();
  const sounds = Array.isArray(vision.sounds) ? vision.sounds.map((s) => String(s || '').trim()).filter(Boolean) : [];
  const note = String(vision.note || '').trim();
  const ask = String(rawQuery || '').trim();
  const lines = ['【参考图已由前置视觉模型解析完成，以下场景与声音拆解即代表原图内容】'];
  if (scene) lines.push('画面场景：' + scene);
  if (sounds.length) lines.push('画面中应出现的声音：' + sounds.join('；'));
  if (note) lines.push('听感补充：' + note);
  if (ask) lines.push('用户原话：' + ask);
  return lines.join('\n');
}

/** 3.5.0 流式极简短序号候选表：不传冗长磁盘路径，输出 token 直降 65%，出一条即播一条。 */
export function buildStreamRankMessages(query, rows, opts = {}) {
  const target = opts.target ? `\n当前选中的素材：${opts.target}` : '';
  const ucsHint = Array.isArray(opts.ucsCatIds) && opts.ucsCatIds.length ? `\n匹配到的官方 UCS v8.2.1 分类：${opts.ucsCatIds.join(', ')}` : '';
  const outLang = aiLangName(opts.lang);
  const maxPicks = Math.max(1, Math.min(100, Number(opts.maxPicks) || 36));
  const exactCount = !!opts.exactCount;
  const hasVision = !!(opts.vision && (opts.vision.scene || (opts.vision.sounds && opts.vision.sounds.length)));
  const compactRows = rows.map((r, idx) => [
    idx,
    r[1] || '',
    r[2] || '',
    r[3] || '',
    r[4] || 0,
    r[5] || 0,
    r[6] || 0,
    r[7] || ''
  ]);
  const systemLines = [
    'You are a film/game sound design SFX library search assistant.',
    'The user provides a query and indexed candidates [i, name, ucs, desc, durSec, sr, ch, hints].',
    'Pick ONLY matching candidates by their integer index i (0-based). Never invent indices.',
    'Strictly exclude candidates matching anything the user asked to avoid/exclude.',
    exactCount
      ? `STRICT COUNT: The user specifically requested ${maxPicks} match(es). Output at most ${maxPicks} best matches, ranked best-first.`
      : `Include ALL genuinely relevant matches (up to ${maxPicks}) rather than stopping early at 10-12 when more strong matches exist.`
  ];
  if (hasVision) {
    systemLines.push(
      'CRITICAL: A dedicated vision model has ALREADY inspected the user reference image and provided the authoritative scene & sound list below. NEVER say "图片未提供" / "未收到图片" / "no image provided" or complain about missing images; evaluate and summarize directly from the parsed scene and target sounds.'
    );
  }
  systemLines.push(
    `CRITICAL OUTPUT FORMAT: Output ONE compact JSON object per line (NDJSON), NO markdown fences, NO array wrapper, NO commentary, best match FIRST, up to ${maxPicks} lines:`,
    `{"i":0,"s":95,"r":"concise reason in ${outLang}"}`,
    `Optionally emit one final summary line: {"note":"one-sentence summary in ${outLang}"}`,
    'If nothing matches, output only: {"note":"no match"}'
  );
  const system = systemLines.join('\n');

  const user = [
    formatVisionBrief(hasVision ? opts.vision : null, query) + target + ucsHint,
    '候选 [i, 名称, UCS, 描述, 时长s, 采样率, 声道, 依据]：',
    JSON.stringify(compactRows),
    `立即逐行输出 NDJSON（最匹配先输出，最多 ${maxPicks} 条），只用短序号 i：`
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/** 解析流式 NDJSON 单行（容忍前缀符号、逗号结尾、字段别名）。 */
export function parseStreamRankLine(rawLine) {
  const s = String(rawLine || '').trim().replace(/^[-*•]\s*/, '').replace(/,\s*$/, '');
  if (!s.startsWith('{') || !s.endsWith('}')) return null;
  let obj;
  try { obj = JSON.parse(s); } catch { return null; }
  if (!obj || typeof obj !== 'object') return null;
  if (typeof obj.note === 'string' && obj.i === undefined && obj.id === undefined) {
    return { kind: 'note', note: obj.note };
  }
  const idxVal = obj.i !== undefined ? obj.i : (obj.idx !== undefined ? obj.idx : obj.index);
  const scoreRaw = obj.s !== undefined ? obj.s : obj.score;
  const reasonRaw = obj.r !== undefined ? obj.r : (obj.reason !== undefined ? obj.reason : '');
  const score = Number.isFinite(Number(scoreRaw)) ? Math.max(0, Math.min(100, Number(scoreRaw))) : 75;
  if (Number.isInteger(Number(idxVal)) && String(idxVal).trim() !== '') {
    return { kind: 'pick', i: Number(idxVal), id: String(idxVal), score, reason: String(reasonRaw || '') };
  }
  const id = obj.id || obj.path || obj.file || obj.name;
  if (typeof id === 'string' && id.trim()) {
    return { kind: 'pick', id: id.trim(), score, reason: String(reasonRaw || '') };
  }
  return null;
}

/** 兜底整包解析（同时兼容 NDJSON 与传统 {"picks":[...]} JSON）。 */
export function parseStreamRankFull(text) {
  const cleaned = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const picks = [];
  let note = '';
  for (const line of cleaned.split(/\r?\n/)) {
    const item = parseStreamRankLine(line);
    if (!item) continue;
    if (item.kind === 'note' && item.note) note = item.note;
    else if (item.kind === 'pick') picks.push(item);
  }
  if (picks.length || note) return { picks, note, error: '' };
  return parseAgentReply(cleaned);
}

export function buildAgentMessages(query, rows, opts = {}) {
  const target = opts.target ? `\n当前选中的素材：${opts.target}` : '';
  const ucsHint = Array.isArray(opts.ucsCatIds) && opts.ucsCatIds.length ? `\n匹配到的官方 UCS v8.2.1 分类：${opts.ucsCatIds.join(', ')}` : '';
  const outLang = aiLangName(opts.lang);
  const maxPicks = Math.max(1, Math.min(100, Number(opts.maxPicks) || 36));
  const hasVision = !!(opts.vision && (opts.vision.scene || (opts.vision.sounds && opts.vision.sounds.length)));
  const systemLines = [
    'You are a film/game sound design SFX library search assistant.',
    'The user provides a query in any language and an array of candidate assets. Pick ONLY from candidates; never invent items.',
    'Evaluate subject, material, action, official UCS category, spectral timbre/envelope, space/reverb, and mood.',
    'Strictly exclude candidates matching anything the user asked to avoid/exclude.'
  ];
  if (hasVision) {
    systemLines.push(
      'CRITICAL: A dedicated vision model has ALREADY inspected the reference image and provided the scene & sound breakdown below. NEVER say "图片未提供" or "no image provided"; rank directly from the parsed scene & sounds.'
    );
  }
  systemLines.push(
    `Write every "reason" and "note" concisely in ${outLang}.`,
    'Output strict JSON only (no markdown fences, no commentary):',
    `{"picks":[{"id":"exact full path from index 0","score":0-100,"reason":"concise reason in ${outLang}"}],"note":"optional one-sentence summary in ${outLang}"}`,
    `Sort descending by relevance, max ${maxPicks} picks; return {"picks":[]} if none match.`
  );
  const system = systemLines.join('\n');

  const legend = '字段顺序：[id, 名称, UCS分类, 描述, 时长秒, 采样率, 声道, 命中依据与FFT声学特征]';
  const user = [
    formatVisionBrief(hasVision ? opts.vision : null, query) + target + ucsHint,
    legend,
    '候选 JSON：' + JSON.stringify(rows),
    '再提醒一次：id 必须是候选里出现的完整路径，只输出 JSON。'
  ].join('\n');

  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/** 从模型的回包里抠出 picks，容忍 <think>、```json 代码块、前后废话与常见字段变体。 */
export function parseAgentReply(text) {
  const raw = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : raw;
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start < 0 || end <= start) return { picks: [], note: '', error: '模型没有返回 JSON' };
  let obj;
  try {
    obj = JSON.parse(body.slice(start, end + 1));
  } catch {
    return { picks: [], note: '', error: 'JSON 解析失败' };
  }
  const picks = Array.isArray(obj.picks) ? obj.picks
    : Array.isArray(obj.results) ? obj.results
    : Array.isArray(obj.items) ? obj.items
    : Array.isArray(obj.matches) ? obj.matches : [];
  const clean = [];
  for (const p of picks) {
    if (!p) continue;
    if (typeof p === 'string') {
      clean.push({ id: p.trim(), score: 70, reason: '' });
      continue;
    }
    const id = p.id || p.path || p.file || p.name;
    if (typeof id !== 'string' || !id.trim()) continue;
    const score = Number(p.score);
    clean.push({
      id: id.trim(),
      score: Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 50,
      reason: typeof p.reason === 'string' ? p.reason : ''
    });
  }
  return { picks: clean, note: typeof obj.note === 'string' ? obj.note : '', error: '' };
}

/** 把 Agent 的 picks 映射回条目（支持短序号 i、反斜杠、大小写与纯文件名宽松匹配）。 */
export function resolvePicks(picks, items, candidateItems = null) {
  const byPath = new Map();
  const byPathLow = new Map();
  const byName = new Map();
  const byNameLow = new Map();
  const addPool = (list) => {
    if (!list) return;
    for (const it of list) {
      if (!it || !it.path) continue;
      const fwd = it.path.replace(/\\/g, '/');
      if (!byPath.has(it.path)) byPath.set(it.path, it);
      if (!byPath.has(fwd)) byPath.set(fwd, it);
      const low = fwd.toLowerCase();
      if (!byPathLow.has(low)) byPathLow.set(low, it);
      if (it.name) {
        if (!byName.has(it.name)) byName.set(it.name, it);
        const nLow = it.name.toLowerCase();
        if (!byNameLow.has(nLow)) byNameLow.set(nLow, it);
      }
    }
  };
  addPool(candidateItems);
  addPool(items);

  const candArr = Array.isArray(candidateItems) ? candidateItems : null;
  const out = [];
  for (const p of picks) {
    let it = null;
    if (candArr && Number.isInteger(p.i) && p.i >= 0 && p.i < candArr.length) {
      it = candArr[p.i];
    }
    if (!it && p.id != null) {
      const pid = String(p.id || '').trim().replace(/^["']+|["']+$/g, '');
      if (candArr && /^\d+$/.test(pid)) {
        const idx = Number(pid);
        if (idx >= 0 && idx < candArr.length) it = candArr[idx];
      }
      if (!it && pid) {
        const fwd = pid.replace(/\\/g, '/');
        const bn = baseName(pid);
        it = byPath.get(pid)
          || byPath.get(pid.replace(/\//g, '\\'))
          || byPathLow.get(fwd.toLowerCase())
          || byName.get(pid)
          || byName.get(bn)
          || byNameLow.get(bn.toLowerCase());
      }
    }
    if (!it) continue;
    if (out.some((o) => o.item && o.item.path === it.path)) continue;
    out.push({ item: it, score: p.score / 100, pct: Math.round(p.score), reason: p.reason, agent: true });
  }
  return out;
}

function baseName(p) {
  const i = Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/'));
  return i < 0 ? p : p.slice(i + 1);
}

// ---------------------------------------------------------------------------
// 连上 Agent 之后的两条路：
//   1) 扩词：模型把中文需求翻成检索词 → 本地对**整个库**重新打分（不再只看原句命中）
//   2) 全库扫描：把整库的名字分段发给模型逐段看（慢、费 token，但看得最全）
// ---------------------------------------------------------------------------

/** 第一步：让模型结合「用户当前真实素材库目录 + 官方 UCS v8.2.1 表」智能选库路由并拆解检索词与声学画像。 */
export function buildExpandMessages(query, ucsHints = [], libCatalog = []) {
  const ucsRef = Array.isArray(ucsHints) && ucsHints.length
    ? '\n官方 UCS v8.2.1 候选参考（ucsCatIds 从中挑选）：\n' +
      ucsHints.slice(0, 26).map((u) => `${u.id}(${u.catZh || u.cat}/${u.subZh || u.sub})`).join(' | ')
    : '';
  const libRef = Array.isArray(libCatalog) && libCatalog.length
    ? '\n用户当前素材库真实目录清单（包含中文与英文目录，请判断最可能藏着目标声音的目录，填入 targetLibs，写原始目录名）：\n' +
      libCatalog.slice(0, 100).map((c) => `- ${c.name} (${c.count}条)`).join('\n')
    : '';
  const outLang = aiLangName();
  const system = [
    'You are an expert SFX library routing and query-expansion assistant (UCS v8.2.1 + bilingual folder routing + acoustic profile).',
    'The user describes a desired sound in any language. Return:',
    '1) targetLibs: 1-10 exact folder names from the provided catalog most likely to contain the sound (check BOTH Chinese and English folder names; copy verbatim; empty if none).',
    '2) terms: 10-28 short search tokens matching BOTH English/UCS AND Chinese/native filenames (e.g. for iron door creak: door, gate, iron, metal, hinge, creak, squeak, groan, latch, slam, 铁门, 开关门, 金属门, 门轴, 吱呀, 摩擦).',
    '3) keywords: 6-16 high-signal core words (both English and Chinese core words; no filler words like "sound"/"sfx"/"音效").',
    '4) where: broad category terms (ambience, city, door, metal, vehicle, foley, etc.).',
    '5) avoid: excluded traits/keywords.',
    '6) ucsCatIds: up to 8 matching official UCS v8.2.1 CatIDs (e.g., DOORMetl, DOORCrk, METLSqk).',
    '7) acoustic: {brightness:"dark|mid|bright|any", texture:"noisy|tonal|any", envelope:"transient|sustained|any"}.',
    `Write "note" concisely in ${outLang}. Output strict JSON only:`,
    `{"targetLibs":["..."],"terms":["..."],"avoid":["..."],"where":["..."],"keywords":["..."],"ucsCatIds":["..."],"acoustic":{"brightness":"any","texture":"any","envelope":"any"},"note":"one-line summary in ${outLang}"}`
  ].join('\n');
  return [
    { role: 'system', content: system },
    { role: 'user', content: '需求：' + String(query || '') + libRef + ucsRef + '\n只输出 JSON。' }
  ];
}

function stripThinkAndFences(text) {
  const noThink = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  const fenced = noThink.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return (fenced ? fenced[1] : noThink).trim();
}

/** 抠出 {targetLibs, terms, avoid, where, keywords, ucsCatIds, acoustic, note}，容忍 <think>、代码块和前后废话。 */
export function parseExpandReply(text) {
  const raw = stripThinkAndFences(text);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return { targetLibs: [], terms: [], avoid: [], where: [], keywords: [], ucsCatIds: [], acoustic: null, note: '', error: '模型没有返回 JSON' };
  let obj;
  try {
    obj = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return { targetLibs: [], terms: [], avoid: [], where: [], keywords: [], ucsCatIds: [], acoustic: null, note: '', error: 'JSON 解析失败' };
  }
  const clean = (v, max, maxLen = 40) =>
    (Array.isArray(v) ? v : [])
      .filter((t) => typeof t === 'string')
      .map((t) => t.trim())
      .filter((t) => t && t.length <= maxLen)
      .slice(0, max);
  const ac = obj.acoustic && typeof obj.acoustic === 'object' ? {
    brightness: ['dark', 'mid', 'bright', 'any'].includes(obj.acoustic.brightness) ? obj.acoustic.brightness : 'any',
    texture: ['noisy', 'tonal', 'any'].includes(obj.acoustic.texture) ? obj.acoustic.texture : 'any',
    envelope: ['transient', 'sustained', 'any'].includes(obj.acoustic.envelope) ? obj.acoustic.envelope : 'any'
  } : null;
  return {
    targetLibs: clean(obj.targetLibs, 10, 120),
    terms: clean(obj.terms, 40),
    avoid: clean(obj.avoid, 10),
    where: clean(obj.where, 12),
    keywords: clean(obj.keywords, 18),
    ucsCatIds: clean(obj.ucsCatIds, 8),
    acoustic: ac,
    note: typeof obj.note === 'string' ? obj.note : '',
    error: ''
  };
}

/** 2.1.7 AI 官方 UCS v8.2.1 分类：把待归类素材 + 候选官方 CatID 交给模型，严禁编造表外编码。 */
export function buildUcsClassifyMessages(items, candidateUcs) {
  const ucsList = candidateUcs.slice(0, 60).map((u) => `${u.id}:${u.catZh || u.cat}/${u.subZh || u.sub}`).join(', ');
  const rows = items.slice(0, 30).map((it, i) => [i, it.name, (it.dir || '').split(/[\\/]/).slice(-2).join('/')]);
  return [
    {
      role: 'system',
      content: '你是专业音频 UCS v8.2.1 编目专家。只能从提供的「允许的官方 CatID 列表」里为每条音频选出最贴切的 1 个 CatID，绝不编造列表外的编码。只输出 JSON：{"items":[{"i":0,"catId":"EXPLReal"}]}'
    },
    {
      role: 'user',
      content: `允许的官方 CatID 列表：\n${ucsList}\n\n待分类音频 [i, 文件名, 目录]：\n${JSON.stringify(rows)}\n只输出 JSON。`
    }
  ];
}

export function parseUcsClassifyReply(text) {
  const raw = stripThinkAndFences(text);
  const s = raw.indexOf('{'), e = raw.lastIndexOf('}');
  if (s < 0 || e <= s) return [];
  try {
    const obj = JSON.parse(raw.slice(s, e + 1));
    return Array.isArray(obj.items) ? obj.items : [];
  } catch { return []; }
}

/**
 * 看图取声：把一张参考图（data URL）加上用户写的文字要求，一起交给视觉模型。
 * 要求模型先说清画面里会出现什么声音，再给能在英文命名素材库里匹配的词。
 */
export function buildImageMessages(query, dataUrl) {
  const outLang = aiLangName();
  const system = [
    'You are a film/game sound design assistant analyzing a reference image (plus optional user request) to determine matching sound effects.',
    'Think in 3 layers: (1) Ambience/space/weather; (2) Visible objects/materials/actions/foley; (3) Plausible off-screen subtle details.',
    `Write "scene", "sounds" (4-8 concrete sound items), and "note" in ${outLang}.`,
    'Write "terms" (12-30 search tokens) prioritizing English SFX/UCS words plus user-language equivalents.',
    'Put any excluded traits into "avoid". Output strict JSON only:',
    `{"scene":"one-line scene description in ${outLang}","sounds":["..."],"terms":["..."],"avoid":["..."],"note":"one-line search plan in ${outLang}"}`
  ].join('\n');
  const ask = String(query || '').trim();
  const user = [
    {
      type: 'text',
      text: ask
        ? '用户的要求：' + ask + '\n结合这张图，按上面的要求只输出 JSON。'
        : '用户没写要求，你按画面自己判断该配什么声音，只输出 JSON。'
    },
    { type: 'image_url', image_url: { url: String(dataUrl || '') } }
  ];
  return [
    { role: 'system', content: system },
    { role: 'user', content: user }
  ];
}

/** 抠出 {scene, sounds, terms, avoid, note}，容忍 <think>、代码块和前后废话。 */
export function parseImageReply(text) {
  const raw = stripThinkAndFences(text);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { scene: '', sounds: [], terms: [], avoid: [], note: '', error: '模型没有返回 JSON' };
  }
  let obj;
  try {
    obj = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return { scene: '', sounds: [], terms: [], avoid: [], note: '', error: 'JSON 解析失败' };
  }
  const clean = (v, max, limit) =>
    (Array.isArray(v) ? v : [])
      .filter((t) => typeof t === 'string')
      .map((t) => t.trim())
      .filter((t) => t && t.length <= limit)
      .slice(0, max);
  return {
    scene: typeof obj.scene === 'string' ? obj.scene.trim().slice(0, 120) : '',
    sounds: clean(obj.sounds, 8, 40),
    terms: clean(obj.terms, 30, 40),
    avoid: clean(obj.avoid, 10, 40),
    note: typeof obj.note === 'string' ? obj.note.trim().slice(0, 120) : '',
    error: ''
  };
}

/** 扫描用的最省字符表示：[段内序号, 名字, 分类]。 */
function scanRow(it, idx) {
  const name = String(it.name || '').replace(/\.[^.]+$/, '').slice(0, 58);
  const cat = it.ucs ? [it.ucs.category, it.ucs.sub].filter(Boolean).join('/') : (it.dir || '');
  return [idx, name, String(cat).slice(0, 26)];
}

/** 第二步（可选）：把库里一段素材名发给模型，让它直接点名。 */
export function buildScanMessages(query, items, opts = {}) {
  const start = Math.max(0, Math.floor(opts.start || 0));
  const count = Math.max(1, Math.floor(opts.count || 1000));
  const pool = Array.isArray(items) ? items : [];
  const slice = pool.slice(start, start + count);
  const rows = slice.map((it, i) => scanRow(it, i));
  const outLang = aiLangName(opts.lang);
  const maxPicks = Math.max(1, Math.min(100, Number(opts.maxPicks) || 20));
  const hasVision = !!(opts.vision && (opts.vision.scene || (opts.vision.sounds && opts.vision.sounds.length)));
  const systemLines = [
    'You are a film/game sound design SFX library search assistant.',
    'The user gives a request and a slice of library filenames. Pick ONLY from the provided list; never invent entries.',
    'Exclude anything matching user exclusions.'
  ];
  if (hasVision) {
    systemLines.push('CRITICAL: The reference image was ALREADY analyzed by a vision model below; never say "图片未提供" or "no image provided".');
  }
  systemLines.push(
    `Write each "r" (short reason) and optional "note" in ${outLang}. Output strict JSON only:`,
    `{"picks":[{"i":sliceIndex,"s":0-100,"r":"short reason in ${outLang}"}],"note":"optional summary in ${outLang}"}`,
    `Max ${maxPicks} picks sorted descending by relevance; return {"picks":[]} if none match.`
  );
  const system = systemLines.join('\n');
  const user = [
    formatVisionBrief(hasVision ? opts.vision : null, query),
    '这一段是素材库的第 ' + (start + 1) + '~' + (start + slice.length) + ' 条（全库共 ' + pool.length + ' 条）。',
    '字段顺序：[段内序号, 名称, 分类]',
    JSON.stringify(rows),
    '再提醒一次：i 必须是名单里出现过的段内序号，只输出 JSON。'
  ].join('\n');
  return {
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user }
    ],
    start,
    count: slice.length
  };
}

/** 抠出扫描结果里的 picks（段内序号）。 */
export function parseScanReply(text) {
  const raw = stripThinkAndFences(text);
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return { picks: [], note: '', error: '模型没有返回 JSON' };
  let obj;
  try {
    obj = JSON.parse(raw.slice(start, end + 1));
  } catch {
    return { picks: [], note: '', error: 'JSON 解析失败' };
  }
  const picks = Array.isArray(obj.picks) ? obj.picks : [];
  const clean = [];
  for (const p of picks) {
    if (!p) continue;
    const idx = Number(p.i);
    if (!Number.isFinite(idx)) continue;
    const score = Number(p.s ?? p.score);
    clean.push({
      i: Math.max(0, Math.floor(idx)),
      score: Number.isFinite(score) ? Math.max(0, Math.min(100, score)) : 50,
      reason: typeof p.r === 'string' ? p.r : (typeof p.reason === 'string' ? p.reason : '')
    });
  }
  return { picks: clean, note: typeof obj.note === 'string' ? obj.note : '', error: '' };
}

// ---------------------------------------------------------------------------
// 声类（给「安静取向」的查询做前置过滤用）
// ---------------------------------------------------------------------------
// 每个声类是一组线索词：命中越多，说明这条素材越偏向这一族。
// intense 是「强冲突」：爆炸、重击、尖叫、警报、转场提示音；
// calm 是「安静/自然」：公园、草原、风、环境底噪、轻细节。
export const FAMILIES = [
  { id: 'explosion', label: '爆炸', kind: 'intense',
    zh: ['爆炸', '爆破', '爆裂', '炸药', '轰隆', '炮火', '轰鸣'],
    en: ['explosion', 'explode', 'blast', 'bomb', 'detonat', 'boom', 'braam', 'sub boom'] },
  { id: 'impact', label: '重击', kind: 'intense',
    zh: ['重击', '撞击', '冲击', '砸', '重物', '撞击声', '轰击'],
    en: ['impact', 'slam', 'smash', 'crash', 'thud', 'stomp', 'punch', 'hammer', 'hit hard'] },
  { id: 'scream', label: '尖叫', kind: 'intense',
    zh: ['尖叫', '嘶吼', '惊叫', '惨叫', '咆哮', '哀嚎', '叫喊'],
    en: ['scream', 'shriek', 'screech', 'yell', 'roar', 'snarl', 'cry'] },
  { id: 'stinger', label: '转场提示音', kind: 'intense',
    zh: ['转场', '预告', '片头', '提示音', '震撼', '冲击音'],
    en: ['trailer', 'stinger', 'riser', 'transition', 'whoosh hit', 'swoosh hit', 'cinematic hit'] },
  { id: 'alarm', label: '警报', kind: 'intense',
    zh: ['警报', '警笛', '报警', '防空', '紧急'],
    en: ['alarm', 'siren', 'klaxon', 'warning', 'emergency'] },
  { id: 'weapon', label: '武器', kind: 'intense',
    zh: ['枪声', '炮', '射击', '武器', '弹药', '榴弹'],
    en: ['gun', 'rifle', 'shotgun', 'cannon', 'artillery', 'grenade', 'weapon'] },
  { id: 'horrorhit', label: '惊吓点', kind: 'intense',
    zh: ['惊吓', '惊悚', '鬼叫', '嘶鸣', '阴森'],
    en: ['jumpscare', 'horror sting', 'scare hit', 'eerie hit', 'dissonant'] },
  { id: 'nature', label: '自然户外', kind: 'calm',
    zh: ['公园', '草原', '草地', '森林', '树林', '田野', '乡间', '海滩', '海边', '湖', '山', '自然', '户外', '清晨', '黄昏', '阳光', '微风', '鸟'],
    en: ['park', 'meadow', 'grass', 'field', 'forest', 'woodland', 'nature', 'outdoor', 'beach', 'shore', 'lake', 'mountain', 'breeze', 'bird', 'dawn', 'sunny', 'countryside'] },
  { id: 'ambient', label: '环境底噪', kind: 'calm',
    zh: ['环境', '氛围', '空气感', '底噪', '房间声', '空间声', '背景'],
    en: ['ambience', 'ambient', 'atmos', 'room tone', 'air', 'bed', 'background', 'atmosphere'] },
  { id: 'soft', label: '轻柔细节', kind: 'calm',
    zh: ['轻', '柔', '细微', '安静', '宁静', '舒适', '安逸', '温暖', '温柔', '近距', '小声'],
    en: ['soft', 'gentle', 'subtle', 'quiet', 'calm', 'warm', 'cozy', 'light', 'delicate', 'close'] }
];

const FAMILY_BY_ID = new Map(FAMILIES.map((f) => [f.id, f]));
const INTENSE_IDS = FAMILIES.filter((f) => f.kind === 'intense').map((f) => f.id);
const CALM_IDS = FAMILIES.filter((f) => f.kind === 'calm').map((f) => f.id);

// 查询里的「安静取向」和「强冲突取向」用词
const MOOD_CALM = [
  '安静', '宁静', '安逸', '舒适', '平和', '平静', '悠闲', '慵懒', '温暖', '轻柔', '温柔',
  '清晨', '傍晚', '阳光', '微风', '公园', '草原', '草地', '森林', '树林', '田野', '乡间',
  '海边', '海滩', '自然', '户外', '治愈', '放松', '舒缓', '睡', '读书', '咖啡', '野餐'
];
const MOOD_NATURE = [
  '公园', '草原', '草地', '森林', '树林', '田野', '乡间', '海边', '海滩', '湖', '山',
  '自然', '户外', '鸟', '风', '雨', '溪', '河', '阳光', '清晨', '黄昏'
];
const MOOD_INTENSE = [
  '爆炸', '尖叫', '震撼', '激烈', '冲击', '战斗', '打斗', '动作', '紧张', '惊悚', '暴力',
  '破坏', '撞击', '武器', '枪', '警报', '恐怖', '吓'
];

/** 这条素材在各声类上的命中次数（缓存在条目上）。 */
function familyHits(it) {
  if (it._aiFam) return it._aiFam;
  const doc = docFor(it);
  const blob = doc.blob;
  const tokens = doc.all;
  const out = {};
  for (const f of FAMILIES) {
    let n = 0;
    for (const z of f.zh) if (blob.includes(z)) n++;
    for (const e of f.en) {
      for (const t of tokens) {
        if (t === e || (e.length >= 4 && t.startsWith(e))) { n++; break; }
      }
    }
    out[f.id] = n;
  }
  it._aiFam = out;
  return out;
}

/** 条目改过以后清掉声类缓存。 */
export function invalidateFamilies(it) {
  if (it) delete it._aiFam;
}

const sumOf = (hits, ids) => ids.reduce((s, id) => s + (hits[id] || 0), 0);

/** 库名/目录名里直接写着「爆炸、武器、HIT」这种强冲突词的次数。 */
function nameCueHits(name) {
  const s = String(name || '').toLowerCase();
  if (!s) return 0;
  let n = 0;
  for (const f of FAMILIES) {
    if (f.kind !== 'intense') continue;
    let hit = false;
    for (const z of f.zh) if (s.includes(z)) { hit = true; break; }
    if (!hit) {
      for (const e of f.en) {
        if (e.length >= 3 && s.includes(e)) { hit = true; break; }
      }
    }
    if (hit) n++;
  }
  return n;
}

/** 库名里写着「公园、草原、风」这类安静线索就不动它。 */
function nameCalmHits(name) {
  const s = String(name || '').toLowerCase();
  if (!s) return 0;
  let n = 0;
  for (const f of FAMILIES) {
    if (f.kind !== 'calm') continue;
    let hit = false;
    for (const z of f.zh) if (s.includes(z)) { hit = true; break; }
    if (!hit) {
      for (const e of f.en) {
        if (e.length >= 3 && s.includes(e)) { hit = true; break; }
      }
    }
    if (hit) n++;
  }
  return n;
}

/**
 * 判断这句需求更偏「安静/自然」还是「强冲突」。
 * 只做关键词判断，不花 token；模型给的词仍然照常参与打分。
 */
export function classifyQuery(query) {
  const q = String(query || '').toLowerCase();
  const calm = MOOD_CALM.filter((w) => q.includes(w));
  const nature = MOOD_NATURE.filter((w) => q.includes(w));
  const intense = MOOD_INTENSE.filter((w) => q.includes(w));
  const parsed = parseQuery(query);
  const strongConcepts = new Set(['weapon', 'impact', 'horror', 'tension', 'creature', 'smash', 'alarm']);
  const strongHit = parsed.positive.some((p) => strongConcepts.has(p.concept.id));
  let mood = 'neutral';
  if (intense.length > calm.length || (strongHit && !calm.length && !nature.length)) mood = 'intense';
  else if (calm.length || nature.length) mood = 'calm';
  return {
    mood,
    calm: mood === 'calm',
    nature: nature.length > 0,
    cues: { calm, nature, intense }
  };
}

/**
 * 按需求取向筛掉「整库都跟需求对着干」的素材。
 * 只有安静/自然取向才会动手：按库（libraryOf 给的键）抽样统计强冲突占比，
 * 一整库几乎都是爆炸/尖叫/转场、且没有安静类线索的，整库跳过；
 * 剩下的库里再把「自己就是强冲突、而且毫无安静线索」的单条剔掉。
 * @returns {{keep:Array, dropped:number, kept:number, libs:Array<{key,items,intense}>, labels:string[]}}
 */
export function planPrune(items, intent, opts = {}) {
  const pool = Array.isArray(items) ? items : [];
  const libraryOf = typeof opts.libraryOf === 'function' ? opts.libraryOf : () => '';
  if (!intent || intent.mood !== 'calm' || pool.length < 40) {
    return { keep: pool, dropped: 0, kept: pool.length, libs: [], labels: [] };
  }

  const groups = new Map();
  for (const it of pool) {
    const key = libraryOf(it) || '';
    let g = groups.get(key);
    if (!g) { g = { key, items: [], intense: 0, calm: 0 }; groups.set(key, g); }
    g.items.push(it);
  }

  const libs = [];
  for (const g of groups.values()) {
    // 大库抽样即可，免得为了 9 千条素材做全量统计
    const step = g.items.length > 240 ? Math.ceil(g.items.length / 240) : 1;
    let intense = 0;
    let calmish = 0;
    let n = 0;
    for (let i = 0; i < g.items.length; i += step) {
      const hit = familyHits(g.items[i]);
      n++;
      const intenHit = sumOf(hit, INTENSE_IDS);
      const calmHit = sumOf(hit, CALM_IDS);
      if (intenHit >= 2 && calmHit === 0) intense++;
      else if (intenHit === 0) calmish++;
    }
    g.ratio = n ? intense / n : 0;
    g.calmRatio = n ? calmish / n : 0;
    g.nameIntense = nameCueHits(g.key);
    g.nameCalm = nameCalmHits(g.key);
    // 一整库几乎都是强冲突（≥70%）就整库跳过；
    // 库名自己就写着爆炸/武器/HIT、而且强冲突占比也不低（≥35%）的，同样跳过。
    if (g.nameCalm > 0) continue;
    if ((g.ratio >= 0.7 && g.calmRatio < 0.15) || (g.nameIntense >= 1 && g.ratio >= 0.35)) libs.push(g);
  }

  if (!libs.length) return { keep: pool, dropped: 0, kept: pool.length, libs: [], labels: [] };

  const skip = new Set(libs.map((g) => g.key));
  const keep = [];
  let dropped = 0;
  const labelSet = new Map();
  for (const it of pool) {
    if (skip.has(libraryOf(it) || '')) {
      dropped++;
      const hit = familyHits(it);
      for (const id of INTENSE_IDS) {
        if ((hit[id] || 0) > 0) {
          const f = FAMILY_BY_ID.get(id);
          labelSet.set(id, (labelSet.get(id) || 0) + 1);
        }
      }
      continue;
    }
    const hit = familyHits(it);
    const intenHit = sumOf(hit, INTENSE_IDS);
    const calmHit = sumOf(hit, CALM_IDS);
    if (intenHit >= 2 && calmHit === 0) {
      dropped++;
      for (const id of INTENSE_IDS) {
        if ((hit[id] || 0) > 0) labelSet.set(id, (labelSet.get(id) || 0) + 1);
      }
      continue;
    }
    keep.push(it);
  }

  const labels = [...labelSet.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([id]) => FAMILY_BY_ID.get(id).label);

  return {
    keep,
    dropped,
    kept: keep.length,
    libs: libs.map((g) => ({ key: g.key, items: g.items.length, intense: Math.round(g.ratio * 100) })),
    labels
  };
}

// ---------------------------------------------------------------------------
// 快捷示例
// ---------------------------------------------------------------------------
const PRESETS_BY_LANG = {
  'en-US': [
    { label: 'Horror Ambience', text: 'Eerie horror ambience with bowed metal resonance, unsettling door knocks, heavy drops, and shattering glass' },
    { label: 'Hard Shoes · Tile Hallway', text: 'Person in hard-soled shoes walking slowly down a narrow tiled hallway with clear early reflections, no long reverb tail' },
    { label: 'Metal Impact', text: 'Heavy metallic impact with subtle natural ring tail, without electronic synth' }
  ],
  'zh-CN': [
    { label: '恐怖氛围', text: '恐怖氛围：像水琴一样的诡异金属共鸣，加上诡异的敲门声、阴沉的物品掉落和玻璃摔碎' },
    { label: '硬底鞋·瓷砖走廊', text: '一个人穿硬底鞋，在铺了瓷砖的狭窄走廊里缓慢行走；要有明显的早期反射，但不要有太长的混响尾音' },
    { label: '金属撞击', text: '沉重的金属撞击，带一点尾音，不要电子音' }
  ],
  'zh-TW': [
    { label: '恐怖氛圍', text: '恐怖氛圍：像水琴一樣的詭異金屬共鳴，加上詭異敲門聲、低沉物品掉落與玻璃碎裂' },
    { label: '硬底鞋·磁磚走廊', text: '穿硬底鞋在磁磚窄廊緩慢行走；要有明顯早期反射，但不要過長殘響尾音' },
    { label: '金屬撞擊', text: '沉重的金屬撞擊，帶一點尾音，不要電子音' }
  ],
  'ja-JP': [
    { label: 'ホラー環境音', text: 'ウォーターフォンのような不気味な金属共鳴、不穏なノック音、重い落下音とガラス割れ' },
    { label: '革靴・タイル廊下', text: '革靴で狭いタイル廊下をゆっくり歩く足音、初期反射あり、長い残響なし' },
    { label: '金属インパクト', text: '重厚な金属の衝突音、わずかな余韻あり、シンセ音なし' }
  ],
  'ko-KR': [
    { label: '공포 앰비언스', text: '기괴한 금속 공명, 섬뜩한 노크 소리, 무거운 물체 낙하 및 유리 깨지는 공포 분위기' },
    { label: '구두 · 타일 복도', text: '구두를 신고 좁은 타일 복도를 천천히 걷는 발소리, 초기 반사음 뚜렷하게, 긴 리버브 제외' },
    { label: '금속 충돌', text: '묵직한 금속 충돌음, 약간의 자연스러운 잔향, 전자음 없이' }
  ]
};
export const PRESETS = PRESETS_BY_LANG['zh-CN'];
export function getAiPresets(lang = getLang()) {
  return PRESETS_BY_LANG[lang] || PRESETS_BY_LANG['en-US'];
}
