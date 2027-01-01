'use strict';

/* ==========================================================================
   offline-search.js — Zero-Dependency Offline Multilingual Natural-Language Search
   Merges official UCS v8.2.1 multilingual synonyms + SFX bilingual ontology
   Supports ZH/TW/EN/JA/KO cross-language lookup, -exclude, "exact", relevance
   ranking, and optional local 36-dim acoustic affinity weighting.
   ========================================================================== */

import { getUcsEntries } from './ucs-engine.js';
import { CONCEPTS } from './ai.js';

// High-frequency SFX & instrument cross-language lexicon (complements UCS & CONCEPTS)
const EXTRA_LEXICON = [
  // Vehicles & Traffic
  [['车流', '交通', '马路', '公路', '堵车', '车来车往', '行车', '車流', '交通量', '교통'], ['traffic', 'car', 'cars', 'vehicle', 'vehicles', 'road', 'highway', 'street', 'passby', 'driving', 'auto', 'veh']],
  [['鸣笛', '喇叭', '按喇叭', '车笛', '汽笛', '鳴笛', 'クラクション', '경적'], ['horn', 'honk', 'klaxon', 'vehhorn']],
  [['汽车', '轿车', '小车', '车辆', '汽車', '車', '自動車', '자동차'], ['car', 'cars', 'auto', 'automobile', 'sedan', 'vehicle', 'vehicles', 'vehcar']],
  [['引擎', '发动机', '轰油门', '发动', '怠速', '加速', '發動機', 'エンジン', '엔진'], ['engine', 'motor', 'rev', 'revving', 'idle', 'idling', 'accel', 'accelerating', 'ignition', 'start']],
  [['刹车', '急刹', '轮胎', '打滑', '漂移', '煞車', 'ブレーキ', '브레이크'], ['brake', 'braking', 'skid', 'screech', 'tire', 'tyre', 'drift', 'squeal']],
  [['摩托', '机车', '重机', 'バイク', '오토바이'], ['motorcycle', 'motorbike', 'moto', 'bike', 'harley', 'scooter', 'vehmoto']],
  [['卡车', '货车', '大车', '重卡', 'トラック', '트럭'], ['truck', 'lorry', 'semi', 'tractor', 'rig', 'heavy', 'vehtrck']],
  [['警车', '救护车', '消防车', '警笛', 'パトカー', 'サイレン', '사이렌'], ['siren', 'police', 'ambulance', 'firetruck', 'emergency', 'alarm']],
  [['火车', '列车', '地铁', '高铁', '電車', '列車', '기차', '지하철'], ['train', 'subway', 'metro', 'rail', 'railway', 'locomotive', 'tram', 'trai']],
  [['飞机', '客机', '战斗机', '直升机', '无人机', '飛行機', 'ヘリ', '비행기'], ['plane', 'airplane', 'aircraft', 'jet', 'helicopter', 'chopper', 'drone', 'aviation', 'airp']],
  [['船', '轮船', '汽艇', '划船', '船笛', 'ボート', '배'], ['boat', 'ship', 'yacht', 'ferry', 'vessel', 'motorboat', 'row']],
  // Nature & Weather
  [['下雨', '雨声', '暴雨', '小雨', '细雨', '雨滴', '雨', 'あめ', '비'], ['rain', 'raining', 'rainfall', 'drizzle', 'downpour', 'storm', 'raindrop', 'weather']],
  [['打雷', '雷声', '雷电', '闪电', '雷鸣', '雷', 'かみなり', '천둥'], ['thunder', 'thunderclap', 'lightning', 'storm', 'rumble']],
  [['风声', '狂风', '大风', '微风', '呼啸', '刮风', '風', '바람'], ['wind', 'windy', 'breeze', 'gust', 'gale', 'howl', 'howling', 'blow', 'blowing']],
  [['海浪', '大海', '波浪', '海边', '沙滩', '浪花', '海', '波', '파도', '바다'], ['ocean', 'sea', 'wave', 'waves', 'surf', 'beach', 'shore', 'coast', 'water']],
  [['水流', '流水', '溪流', '河水', '瀑布', '水滴', '水花', '泼水', '溅水', '游泳', '水下', '水', 'みず', '물'], ['water', 'stream', 'river', 'creek', 'waterfall', 'drip', 'drop', 'splash', 'pour', 'bubble', 'underwater', 'liquid']],
  [['火焰', '燃烧', '篝火', '大火', '火星', '噼啪', '打火机', '火', '炎', '불'], ['fire', 'flame', 'burn', 'burning', 'campfire', 'bonfire', 'crackle', 'ember', 'torch', 'lighter', 'zippo']],
  [['森林', '树林', '丛林', '草丛', '树叶', '自然', '森', '숲'], ['forest', 'woods', 'jungle', 'foliage', 'leaves', 'nature', 'bush', 'rustle']],
  [['沙漠', '荒漠', '戈壁', '砂漠', '사막'], ['desert', 'sand', 'dune', 'arid', 'canyon']],
  // Animals & Birds
  [['鸟叫', '鸟鸣', '小鸟', '群鸟', '乌鸦', '海鸥', '猫头鹰', '老鹰', '鳥', '새'], ['bird', 'birds', 'chirp', 'tweet', 'crow', 'raven', 'seagull', 'owl', 'eagle', 'hawk', 'flock', 'wing']],
  [['狗叫', '犬吠', '狼嚎', '猫叫', '马蹄', '马嘶', '虫鸣', '青蛙', '蟋蟀', '昆虫'], ['dog', 'bark', 'growl', 'wolf', 'howl', 'cat', 'meow', 'horse', 'gallop', 'neigh', 'insect', 'cricket', 'frog', 'cicada', 'animal']],
  // Doors, Foley, Tools, Household
  [['开门', '关门', '木门', '铁门', '敲门', '门锁', '推拉门', '门轴', '门', 'ドア', '문'], ['door', 'doors', 'gate', 'knock', 'slam', 'creak', 'latch', 'lock', 'hinge', 'knob', 'sliding']],
  [['脚步', '脚步声', '走路', '跑步', '皮鞋', '高跟鞋', '靴子', '踩踏', '足音', '足音', '발소리'], ['footstep', 'footsteps', 'step', 'steps', 'walk', 'walking', 'run', 'running', 'shoe', 'boot', 'heel', 'stomp', 'feet']],
  [['布料', '衣服', '衣物', '摩擦', '抖衣', '拉链', '手套', '皮革', '布'], ['cloth', 'clothes', 'fabric', 'rustle', 'garment', 'jacket', 'zipper', 'glove', 'leather', 'velcro', 'foley']],
  [['玻璃', '玻璃碎', '碎裂', '酒杯', '瓶子', '破碎', 'ガラス', '유리'], ['glass', 'shatter', 'smash', 'break', 'bottle', 'cup', 'window', 'shard', 'crash']],
  [['金属', '铁', '钢', '敲铁', '铁链', '碰撞', '锅', '铲', '勺', '金属声', '金属', '금속'], ['metal', 'metallic', 'steel', 'iron', 'chain', 'clang', 'clank', 'ring', 'pan', 'pot', 'spoon', 'hit']],
  [['木头', '木质', '木板', '敲木', '木箱', '木'], ['wood', 'wooden', 'timber', 'plank', 'stick', 'knock', 'creak', 'crate']],
  [['工具', '扳手', '锯子', '剪刀', '刀片', '电钻', '锤子', '螺丝刀', '钳子', '胶带', '锉'], ['tool', 'tools', 'wrench', 'saw', 'scissors', 'blade', 'knife', 'drill', 'hammer', 'screwdriver', 'pliers', 'tape', 'scrape', 'ratchet']],
  [['厨房', '做饭', '炒菜', '切菜', '餐具', '碗筷', '倒水', '咖啡', '烧水'], ['kitchen', 'cook', 'cooking', 'fry', 'sizzle', 'chop', 'cut', 'dish', 'plate', 'cutlery', 'pour', 'coffee', 'boil', 'pan']],
  [['纸', '翻书', '撕纸', '书页', '写字', '键盘', '打字', '鼠标'], ['paper', 'page', 'book', 'tear', 'rip', 'write', 'pen', 'keyboard', 'type', 'typing', 'mouse', 'click']],
  // Combat, Weapons, Impacts, Explosions
  [['爆炸', '爆破', '炸弹', '轰鸣', '手雷', '爆裂', '爆発', '폭발'], ['explosion', 'explode', 'blast', 'bomb', 'grenade', 'detonation', 'boom', 'debris', 'expl']],
  [['枪声', '开枪', '手枪', '步枪', '霰弹枪', '狙击', '上膛', '子弹', '弹壳', '射击', '銃', '총'], ['gun', 'gunshot', 'shot', 'pistol', 'rifle', 'shotgun', 'sniper', 'reload', 'bullet', 'shell', 'firearm', 'shoot', 'weap']],
  [['刀剑', '挥剑', '拔剑', '剑击', '砍', '劈', '冷兵器', '匕首', '刀'], ['sword', 'blade', 'knife', 'dagger', 'slash', 'swing', 'unsheathe', 'clash', 'stab', 'slice', 'whoosh']],
  [['撞击', '重击', '击打', '拳击', '打斗', '摔倒', '拍打', '砸', '冲击', '打撃', '타격'], ['impact', 'hit', 'punch', 'kick', 'slap', 'thud', 'thump', 'slam', 'smash', 'crash', 'strike', 'bodyfall', 'blow']],
  // Transitions, UI, Sci-Fi, Magic, Horror
  [['呼啸', '转场', '掠过', '风切', '嗖', '飞过', '过渡', '上升', '推进'], ['whoosh', 'swoosh', 'swish', 'whip', 'passby', 'flyby', 'transition', 'riser', 'sweep', 'zoom']],
  [['提示音', '按键', '点击', '按钮', '通知', '弹窗', '界面', '菜单', '确认', '报错', '叮', '嘀'], ['ui', 'click', 'beep', 'bleep', 'chime', 'button', 'notification', 'alert', 'popup', 'menu', 'confirm', 'error', 'ping', 'interface']],
  [['科幻', '激光', '太空', '飞船', '未来', '机器人', '能量', '充能', '全息', '电流', '故障'], ['scifi', 'sci-fi', 'laser', 'space', 'spaceship', 'futuristic', 'robot', 'mech', 'energy', 'charge', 'hologram', 'electric', 'zap', 'glitch', 'plasma', 'beam']],
  [['魔法', '法术', '施法', '奇幻', '治愈', '传送', '符文', '召唤', '闪耀'], ['magic', 'spell', 'cast', 'arcane', 'fantasy', 'heal', 'teleport', 'portal', 'shimmer', 'sparkle', 'enchant']],
  [['恐怖', '惊悚', '诡异', '悬疑', '鬼', '阴森', '水琴', '尖啸', '压迫'], ['horror', 'scary', 'eerie', 'creepy', 'sinister', 'ghost', 'haunt', 'suspense', 'tension', 'sting', 'drone', 'waterphone', 'shriek']],
  [['人群', '人声', '说话', '聊天', '欢呼', '掌声', '鼓掌', '笑声', '哭声', '尖叫', '喘息', '呼吸', '咳嗽', '心跳'], ['crowd', 'voice', 'vocal', 'talk', 'chatter', 'cheer', 'applause', 'clap', 'laugh', 'cry', 'scream', 'gasp', 'breath', 'cough', 'heartbeat', 'human']],
  [['城市', '街道', '都市', '商场', '咖啡厅', '酒吧', '办公室', '地铁站', '医院', '房间', '室内', '底噪', '环境', '氛围'], ['city', 'urban', 'street', 'mall', 'cafe', 'bar', 'office', 'station', 'hospital', 'room', 'roomtone', 'interior', 'exterior', 'ambience', 'ambient', 'atmos', 'background']],
  // Instruments (lightweight search support without UI clutter)
  [['钢琴', '琴键', 'ピアノ', '피아노'], ['piano', 'keys', 'grand', 'upright', 'rhodes']],
  [['吉他', '木吉他', '电吉他', 'ギター', '기타'], ['guitar', 'acoustic', 'electric', 'strum', 'pluck']],
  [['鼓', '底鼓', '军鼓', '踩镲', '吊镲', '鼓点', '打击乐', 'ドラム', '드럼'], ['drum', 'drums', 'kick', 'snare', 'hihat', 'hat', 'cymbal', 'perc', 'percussion', 'tom', 'clap', '808']],
  [['贝斯', '低音', 'ベース', '베이스'], ['bass', 'sub', '808', 'synthbass', 'lowend']],
  [['小提琴', '大提琴', '弦乐', '提琴', 'ストリングス', '현악기'], ['violin', 'cello', 'viola', 'strings', 'string', 'bowed', 'orchestra']],
  [['合成器', '铺底', '音色', '旋律', '和弦', 'シンセ', '신스'], ['synth', 'pad', 'lead', 'arp', 'chord', 'melody', 'pluck']],
  [['笛子', '长笛', '萨克斯', '小号', '铜管', '管乐', '钟声', '铃铛', '风铃'], ['flute', 'sax', 'saxophone', 'trumpet', 'brass', 'horn', 'bell', 'bells', 'chime', 'windchime']]
];

// Acoustic descriptors mapped to local 36-dim spectral hints (zero-cost hybrid boost)
const ACOUSTIC_HINTS = [
  { words: ['低沉', '深沉', '厚重', '闷', '重低音', '低频', '浑厚', 'deep', 'dark', 'sub', 'heavy', 'boomy', 'low'], brightness: 'dark' },
  { words: ['明亮', '清脆', '尖锐', '高频', '脆', '透亮', '刺耳', 'bright', 'crisp', 'sharp', 'airy', 'metallic'], brightness: 'bright' },
  { words: ['瞬态', '冲击', '短促', '干脆', '猛', '爆发', '清脆', 'punchy', 'snappy', 'transient', 'impact', 'sharp'], envelope: 'transient' },
  { words: ['持续', '绵长', '铺底', '长音', '连绵', '延绵', '舒缓', 'sustained', 'pad', 'drone', 'long', 'ambient', 'smooth'], envelope: 'sustained' },
  { words: ['噪', '沙沙', '粗糙', '颗粒', '失真', '杂音', '白噪', 'noisy', 'gritty', 'rough', 'harsh', 'static'], texture: 'noisy' },
  { words: ['音调', '旋律', '和谐', '纯净', '通透', 'tonal', 'harmonic', 'pure', 'melodic', 'musical'], texture: 'tonal' }
];

// Chinese stop/filler particles stripped during natural-language segmentation
const ZH_FILLERS = /(的声音|的音效|音频|音效|声音|素材|那种|一种|一点|一些|稍微|比较|非常|特别|很|的|了|着|在|里|中|上|下|与|和|带|有|加)/g;

let builtVer = -1;
let termMap = new Map(); // normalized term -> Set<expandedTerm>
let zhKeys = [];         // sorted longest-first for greedy CJK phrase segmentation

function addPair(a, bList) {
  const k = String(a || '').trim().toLowerCase();
  if (!k || k.length < 1) return;
  let set = termMap.get(k);
  if (!set) { set = new Set(); termMap.set(k, set); }
  for (const raw of bList) {
    const v = String(raw || '').trim().toLowerCase();
    if (v && v.length >= 2 && v !== k) set.add(v);
  }
}

export function ensureOfflineSearchDict() {
  const entries = getUcsEntries() || [];
  if (builtVer === entries.length && termMap.size > 0) return;
  termMap = new Map();

  // 1) Ingest curated EXTRA_LEXICON (bidirectional CJK <-> EN)
  for (const [zhList, enList] of EXTRA_LEXICON) {
    for (const z of zhList) addPair(z, [...enList, ...zhList]);
    for (const e of enList) addPair(e, [...zhList.filter((w) => w.length >= 2), ...enList]);
  }

  // 2) Ingest CONCEPTS from ai.js
  for (const c of (CONCEPTS || [])) {
    const zh = c.zh || [];
    const en = c.en || [];
    for (const z of zh) addPair(z, [...en, ...zh]);
    for (const e of en) addPair(e, [...zh.filter((w) => w.length >= 2), ...en]);
  }

  // 3) Ingest official UCS v8.2.1 multilingual table (cat + sub + synonyms across ZH/TW/JA/KO/EN)
  for (const e of entries) {
    if (!e) continue;
    const enPool = new Set();
    if (e.short && e.short.length >= 4) enPool.add(e.short.toLowerCase());
    for (const w of String(e.cat || '').toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3) enPool.add(w);
    for (const w of String(e.sub || '').toLowerCase().split(/[^a-z0-9]+/)) if (w.length >= 3 && w !== 'misc') enPool.add(w);
    const syns = String(e.syn || '').split(/[,;]+/).slice(0, 8);
    for (const ph of syns) {
      const ws = ph.trim().toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 3);
      if (ws.length === 1) enPool.add(ws[0]);
    }
    const enArr = [...enPool].slice(0, 14);
    const cjkRaw = [e.catZh, e.subZh, e.synZh, e.catTw, e.subTw, e.catJa, e.subJa, e.catKo, e.subKo]
      .filter(Boolean).join(' ');
    const cjkTerms = cjkRaw.split(/[\s,，、/|()（）;；]+/).map((s) => s.trim()).filter((s) => s.length >= 2 && /[^\x00-\x7f]/.test(s) && s !== '其它' && s !== '其他' && s !== '通用' && s !== '杂项' && s !== '工具');
    for (const z of cjkTerms) addPair(z, enArr);
    for (const en of enArr.slice(0, 5)) addPair(en, cjkTerms.slice(0, 4));
  }

  zhKeys = [...termMap.keys()].filter((k) => /[^\x00-\x7f]/.test(k)).sort((a, b) => b.length - a.length);
  builtVer = entries.length;
}

function segmentCjkChunk(chunk) {
  const cleaned = chunk.replace(ZH_FILLERS, ' ').trim();
  if (!cleaned) return [];
  const parts = cleaned.split(/\s+/).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (termMap.has(p)) { out.push(p); continue; }
    // Greedy longest dictionary match inside natural-language CJK phrase
    let i = 0;
    let matchedAny = false;
    while (i < p.length) {
      let found = '';
      for (const k of zhKeys) {
        if (k.length <= p.length - i && p.startsWith(k, i)) { found = k; break; }
      }
      if (found) {
        out.push(found);
        i += found.length;
        matchedAny = true;
      } else {
        i++;
      }
    }
    if (!matchedAny) out.push(p);
  }
  return [...new Set(out)];
}

/**
 * Parse raw user query into structured offline search plan:
 * - groups: [{ raw, exact, alts: string[] }]  (AND across groups, OR within alts)
 * - excludes: string[]                        (-term exclusions)
 * - acoustic: { brightness?, texture?, envelope? } | null
 * - expanded: boolean                         (true if any cross-language expansion occurred)
 */
export function parseOfflineQuery(rawQuery, { smart = true } = {}) {
  const q = String(rawQuery || '').trim();
  if (!q) return { groups: [], excludes: [], acoustic: null, expanded: false, raw: '' };
  if (smart) ensureOfflineSearchDict();

  const groups = [];
  const excludes = [];
  const acoustic = {};
  let hasAcoustic = false;
  let expanded = false;

  // 1) Extract quoted exact phrases "..."
  let rest = q.replace(/"([^"]+)"/g, (_m, inner) => {
    const t = inner.trim().toLowerCase();
    if (t) groups.push({ raw: t, exact: true, alts: [t] });
    return ' ';
  });

  // 2) Extract -exclude terms
  rest = rest.replace(/(?:^|\s)-([^\s]+)/g, (_m, inner) => {
    const t = inner.trim().toLowerCase();
    if (t) {
      const exAlts = [t];
      if (smart && termMap.has(t)) exAlts.push(...[...termMap.get(t)].slice(0, 4));
      excludes.push(...exAlts);
    }
    return ' ';
  });

  // 3) Check acoustic hints (purely additive boost, never drops keyword hits)
  if (smart) {
    const qLo = rest.toLowerCase();
    for (const h of ACOUSTIC_HINTS) {
      if (h.words.some((w) => qLo.includes(w))) {
        if (h.brightness && !acoustic.brightness) { acoustic.brightness = h.brightness; hasAcoustic = true; }
        if (h.texture && !acoustic.texture) { acoustic.texture = h.texture; hasAcoustic = true; }
        if (h.envelope && !acoustic.envelope) { acoustic.envelope = h.envelope; hasAcoustic = true; }
      }
    }
  }

  // 4) Split remaining text into whitespace/bracket/punctuation tokens & split CJK/ASCII boundaries;
  // strip NUL/control chars so queries like "【大众 Polo】" never collapse into a single unmatchable token.
  const cleanedRest = rest
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/[【】\[\]()（）{}《》<>「」『』"'`~|\\/+=*^%$#@!?！？。：:，、;；·—–]+/g, ' ')
    .replace(/([\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])([a-zA-Z0-9])/g, '$1 $2')
    .replace(/([a-zA-Z0-9])([\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af])/g, '$1 $2');
  const rawTokens = cleanedRest.toLowerCase().split(/\s+/).filter(Boolean);
  for (const tok of rawTokens) {
    if (!smart) {
      groups.push({ raw: tok, exact: true, alts: [tok] });
      continue;
    }
    if (/[^\x00-\x7f]/.test(tok)) {
      const segs = segmentCjkChunk(tok);
      for (const seg of segs) {
        const alts = new Set([seg]);
        const mapped = termMap.get(seg);
        if (mapped) {
          for (const m of mapped) { alts.add(m); if (alts.size >= 16) break; }
          expanded = true;
        }
        groups.push({ raw: seg, exact: false, alts: [...alts] });
      }
    } else {
      const alts = new Set([tok]);
      const mapped = termMap.get(tok);
      if (mapped) {
        for (const m of mapped) { alts.add(m); if (alts.size >= 12) break; }
        expanded = true;
      }
      groups.push({ raw: tok, exact: false, alts: [...alts] });
    }
  }

  return {
    groups: groups.slice(0, 8),
    excludes: [...new Set(excludes)].slice(0, 16),
    acoustic: hasAcoustic ? acoustic : null,
    expanded,
    raw: q
  };
}

/**
 * Score a single library item against parsed offline query.
 * Returns 0 if item doesn't match, or positive relevance score (>0).
 */
export function scoreOfflineItem(item, plan, acousticMap = null) {
  if (!item || !plan || !plan.groups.length) return 1;
  const hay = item.haystack || '';
  if (!hay) return 0;

  // Exclusions first
  for (const ex of plan.excludes) {
    if (ex && hay.includes(ex)) return 0;
  }

  const nameLo = item._nameLo || (item._nameLo = String(item.name || '').toLowerCase());
  let totalScore = 0;

  for (const g of plan.groups) {
    let best = 0;
    if (nameLo.includes(g.raw)) best = 10;
    else if (hay.includes(g.raw)) best = 6.5;
    else if (!g.exact) {
      for (let i = 0; i < g.alts.length; i++) {
        const alt = g.alts[i];
        if (alt === g.raw) continue;
        // Guard against tiny 2-letter English substring false positives inside longer words
        if (/^[a-z0-9]{2,3}$/.test(alt)) {
          const re = new RegExp(`(?:^|[^a-z0-9])${alt}(?:$|[^a-z0-9])`);
          if (re.test(nameLo)) { best = Math.max(best, 7.2); break; }
          if (re.test(hay)) best = Math.max(best, 4.2);
        } else {
          if (nameLo.includes(alt)) { best = Math.max(best, 7.5); break; }
          if (hay.includes(alt)) best = Math.max(best, 4.5);
        }
      }
    }
    if (best <= 0) return 0;
    totalScore += best;
  }

  // Optional local 36-dim acoustic affinity boost (when query mentions dark/bright/punchy/sustained)
  if (acousticMap && plan.acoustic) {
    const af = acousticMap[item.path];
    if (af && typeof af.affinity === 'number') totalScore += af.affinity * 3.5;
  }
  return totalScore;
}
