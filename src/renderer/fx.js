'use strict';

/* ==========================================================================
   fx.js — 试听用的效果链（纯 Web Audio，零依赖）

   链序：输入 → 低切 → 高切 → 中频 → 压缩 → [干声 / 混响 / 延时] → 输出

   同一个图同时给两条路径用：
   - 实时试听：Player 把它插在 <audio> 和总音量之间；
   - 导出成品：OfflineAudioContext 里跑一遍，再编码成 WAV。

   因为用的是 Chromium 自带的 BiquadFilter / DynamicsCompressor / Convolver，
   所以不需要任何原生模块，也不依赖本机装没装 VST。
   ========================================================================== */

export const MAX_EQ_BANDS = 12;

export const EQ_FILTER_TYPES = ['peaking', 'lowshelf', 'highshelf', 'highpass', 'lowpass', 'notch', 'bandpass'];

export const EQ_BAND_PALETTE = [
  '#fbbf24', '#38bdf8', '#34d399', '#fb7185',
  '#a78bfa', '#f97316', '#22d3ee', '#e879f9'
];

export const FX_DEFAULTS = {
  enabled: false,
  eqBands: null,     // 3.6.0 Pro-Q 3 动态多节点数组（null=兼容旧 5 段字段，[]=平直无节点，最多 12 个）
  hp: 20,            // Hz，低切（XY 面板的高通模式能一路推到 18 kHz）
  lp: 18000,         // Hz，高切
  lowMidFreq: 250,   // Hz，兼容旧 5 段预设
  lowMidGain: 0,     // dB，-18..+18
  lowMidQ: 1.0,
  bellFreq: 900,     // Hz
  bellGain: 0,       // dB，-18..+18
  bellQ: 0.9,
  highMidFreq: 3600, // Hz
  highMidGain: 0,    // dB，-18..+18
  highMidQ: 1.0,
  compOn: false,
  compThreshold: -24, // dB
  compRatio: 4,
  compAttack: 0.008,
  compRelease: 0.22,
  revOn: false,
  revMix: 0.18,       // 0..1 湿声比例
  revTime: 1.6,       // 秒
  revDamp: 5200,      // Hz，混响高频衰减
  delayOn: false,     // 1.9.7：延时（与混响并联，可同时开）
  delayTime: 0.28,    // 秒，0.02..1.5
  delayFeedback: 0.32,// 0..0.85，再高容易自激
  delayMix: 0.25,     // 0..1 湿声比例
  driveOn: false,     // 1.9.8：质感（软削波饱和，与混响/延时串联）
  drive: 0.35,        // 0..1 驱动量
  driveMix: 0.5,      // 0..1 饱和湿声比例
  // 3.2.0 音效师扩展内置效果（纯 WebAudio C++ 节点，零额外内存与依赖）
  widthOn: false,     // M/S 立体声场宽度
  width: 1.0,         // 0=单声道, 1=原声场, 2=超宽
  modOn: false,       // 合唱 / 镶边调制
  modRate: 1.8,       // Hz, 0.1..12
  modDepth: 0.45,     // 0..1
  modMix: 0.45,       // 0..1
  ringOn: false,      // 环形调制（科幻/机械声）
  ringFreq: 180,      // Hz, 20..2000
  ringMix: 0.5,       // 0..1
  crushOn: false,     // 比特碎裂 / Lo-Fi 量化
  crushAmt: 0.45,     // 0..1
  crushMix: 0.6       // 0..1
};

export function normalizeEqBand(raw, idx = 0) {
  const b = raw && typeof raw === 'object' ? raw : {};
  const type = EQ_FILTER_TYPES.includes(b.type) ? b.type : 'peaking';
  const f = Number(b.freq);
  const g = Number(b.gain);
  const q = Number(b.q);
  const defQ = (type === 'highpass' || type === 'lowpass') ? 0.71 : 1.0;
  return {
    id: String(b.id || `b${idx + 1}`),
    type,
    freq: Number.isFinite(f) ? Math.max(20, Math.min(20000, Math.round(f))) : 1000,
    gain: Number.isFinite(g) ? Math.max(-18, Math.min(18, Math.round(g * 10) / 10)) : 0,
    q: Number.isFinite(q) ? Math.max(0.15, Math.min(16, Math.round(q * 100) / 100)) : defQ,
    enabled: b.enabled !== false,
    color: typeof b.color === 'string' && /^#[0-9a-f]{3,8}$/i.test(b.color)
      ? b.color
      : EQ_BAND_PALETTE[idx % EQ_BAND_PALETTE.length]
  };
}

export function legacyFieldsToEqBands(p) {
  const out = [];
  if (!p) return out;
  if (Number(p.hp) > 20.5) {
    out.push(normalizeEqBand({ id: 'leg-hp', type: 'highpass', freq: p.hp, gain: 0, q: 0.71, enabled: true, color: '#38bdf8' }, out.length));
  }
  if (Math.abs(Number(p.lowMidGain) || 0) >= 0.05) {
    out.push(normalizeEqBand({ id: 'leg-lm', type: 'peaking', freq: p.lowMidFreq, gain: p.lowMidGain, q: p.lowMidQ, enabled: true, color: '#34d399' }, out.length));
  }
  if (Math.abs(Number(p.bellGain) || 0) >= 0.05) {
    out.push(normalizeEqBand({ id: 'leg-mid', type: 'peaking', freq: p.bellFreq, gain: p.bellGain, q: p.bellQ, enabled: true, color: '#fbbf24' }, out.length));
  }
  if (Math.abs(Number(p.highMidGain) || 0) >= 0.05) {
    out.push(normalizeEqBand({ id: 'leg-hm', type: 'peaking', freq: p.highMidFreq, gain: p.highMidGain, q: p.highMidQ, enabled: true, color: '#fb7185' }, out.length));
  }
  if (Number(p.lp) < 17950) {
    out.push(normalizeEqBand({ id: 'leg-lp', type: 'lowpass', freq: p.lp, gain: 0, q: 0.71, enabled: true, color: '#a78bfa' }, out.length));
  }
  return out;
}

export function effectiveEqBands(params) {
  const p = params || {};
  if (Array.isArray(p.eqBands)) {
    return p.eqBands.slice(0, MAX_EQ_BANDS).map((b, i) => normalizeEqBand(b, i));
  }
  return legacyFieldsToEqBands(p);
}

export function clampFx(p) {
  const src = p || {};
  const num = (v, def, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
  };
  const eqBands = Array.isArray(src.eqBands)
    ? src.eqBands.slice(0, MAX_EQ_BANDS).map((b, i) => normalizeEqBand(b, i))
    : null;
  return {
    enabled: !!src.enabled,
    eqBands,
    hp: num(src.hp, FX_DEFAULTS.hp, 20, 18000),
    lp: num(src.lp, FX_DEFAULTS.lp, 120, 20000),
    lowMidFreq: num(src.lowMidFreq, FX_DEFAULTS.lowMidFreq, 60, 1200),
    lowMidGain: num(src.lowMidGain, FX_DEFAULTS.lowMidGain, -18, 18),
    lowMidQ: num(src.lowMidQ, FX_DEFAULTS.lowMidQ, 0.25, 8),
    bellFreq: num(src.bellFreq, FX_DEFAULTS.bellFreq, 120, 9000),
    bellGain: num(src.bellGain, FX_DEFAULTS.bellGain, -18, 18),
    bellQ: num(src.bellQ, FX_DEFAULTS.bellQ, 0.2, 8),
    highMidFreq: num(src.highMidFreq, FX_DEFAULTS.highMidFreq, 800, 14000),
    highMidGain: num(src.highMidGain, FX_DEFAULTS.highMidGain, -18, 18),
    highMidQ: num(src.highMidQ, FX_DEFAULTS.highMidQ, 0.25, 8),
    compOn: !!src.compOn,
    compThreshold: num(src.compThreshold, FX_DEFAULTS.compThreshold, -60, 0),
    compRatio: num(src.compRatio, FX_DEFAULTS.compRatio, 1, 20),
    compAttack: num(src.compAttack, FX_DEFAULTS.compAttack, 0.001, 0.2),
    compRelease: num(src.compRelease, FX_DEFAULTS.compRelease, 0.02, 1.2),
    revOn: !!src.revOn,
    revMix: num(src.revMix, FX_DEFAULTS.revMix, 0, 1),
    revTime: num(src.revTime, FX_DEFAULTS.revTime, 0.15, 8),
    revDamp: num(src.revDamp, FX_DEFAULTS.revDamp, 400, 18000),
    delayOn: !!src.delayOn,
    delayTime: num(src.delayTime, FX_DEFAULTS.delayTime, 0.02, 1.5),
    delayFeedback: num(src.delayFeedback, FX_DEFAULTS.delayFeedback, 0, 0.85),
    delayMix: num(src.delayMix, FX_DEFAULTS.delayMix, 0, 1),
    driveOn: !!src.driveOn,
    drive: num(src.drive, FX_DEFAULTS.drive, 0, 1),
    driveMix: num(src.driveMix, FX_DEFAULTS.driveMix, 0, 1),
    widthOn: !!src.widthOn,
    width: num(src.width, FX_DEFAULTS.width, 0, 2),
    modOn: !!src.modOn,
    modRate: num(src.modRate, FX_DEFAULTS.modRate, 0.1, 12),
    modDepth: num(src.modDepth, FX_DEFAULTS.modDepth, 0, 1),
    modMix: num(src.modMix, FX_DEFAULTS.modMix, 0, 1),
    ringOn: !!src.ringOn,
    ringFreq: num(src.ringFreq, FX_DEFAULTS.ringFreq, 20, 2000),
    ringMix: num(src.ringMix, FX_DEFAULTS.ringMix, 0, 1),
    crushOn: !!src.crushOn,
    crushAmt: num(src.crushAmt, FX_DEFAULTS.crushAmt, 0, 1),
    crushMix: num(src.crushMix, FX_DEFAULTS.crushMix, 0, 1)
  };
}

/** 混响用的脉冲响应：指数衰减噪声 + 一阶低通做高频阻尼，听感比纯噪声自然。seedOffset 用于多声道分组去相关。 */
function makeImpulse(ctx, seconds, dampHz, seedOffset = 0) {
  const sr = ctx.sampleRate;
  const len = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  const damp = Math.max(0.02, Math.min(1, (dampHz || 5000) / (sr / 2)));
  const salt = (Math.imul(Number(seedOffset) || 0, 0x27d4eb2d) >>> 0);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let z = 0;
    // 前后两段不同的随机种子，左右声道去相关，声像才不会挤在中间
    let seed = ((ch ? 0x9e3779b1 : 0x85ebca6b) ^ salt) >>> 0;
    if (seed === 0) seed = 0x85ebca6b;
    for (let i = 0; i < len; i++) {
      seed ^= seed << 13; seed >>>= 0;
      seed ^= seed >> 17;
      seed ^= seed << 5; seed >>>= 0;
      const n = (seed / 0xffffffff) * 2 - 1;
      z += damp * (n - z);
      const t = i / len;
      // 前 8 ms 淡入，避免一上来一个爆音
      const attack = Math.min(1, i / (sr * 0.008));
      d[i] = z * Math.pow(1 - t, 2.2) * attack;
    }
  }
  return buf;
}

/**
 * 软削波曲线：amount 0 时接近直线，1 时明显饱和。
 * tanh 归一化到 ±1，避免大电平输入直接削成方波。
 */
function makeDriveCurve(amount) {
  const k = 1 + Math.max(0, Math.min(1, Number(amount) || 0)) * 24;
  const n = 2048;
  const curve = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(x * k) / norm;
  }
  return curve;
}

/** 3.2.0 比特碎裂 / Lo-Fi 阶梯量化曲线（amount 0=平滑，1=极低位深碎裂） */
function makeCrushCurve(amount) {
  const a = Math.max(0, Math.min(1, Number(amount) || 0));
  const steps = Math.max(3, Math.round(Math.pow(2, 6 - a * 4.5)));
  const n = 2048;
  const curve = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.round(x * steps) / steps;
  }
  return curve;
}

/**
 * 建立一条效果链。返回 input/output 两个 GainNode，外部只管两头。
 * update() 是幂等的：实时试听时拖动滑杆会反复调用。
 */
export function createFxChain(ctx, params, { impulseSeed = 0 } = {}) {
  const p0 = clampFx(params);

  const input = ctx.createGain();
  const output = ctx.createGain();

  // 3.6.0 Pro-Q 3 风格 12 段预分配动态均衡池（零重连爆音：空闲/旁通段直设为 0dB Peaking 透明直通）
  const eqNodes = [];
  for (let i = 0; i < MAX_EQ_BANDS; i++) {
    const f = ctx.createBiquadFilter();
    f.type = 'peaking';
    f.frequency.value = 1000;
    f.gain.value = 0;
    f.Q.value = 1.0;
    eqNodes.push(f);
  }

  const comp = ctx.createDynamicsCompressor();
  comp.threshold.value = p0.compThreshold;
  comp.ratio.value = p0.compRatio;
  comp.attack.value = p0.compAttack;
  comp.release.value = p0.compRelease;
  comp.knee.value = 12;

  // 1.9.8 质感：comp → 干声 + 预增益 → 软削波 → 湿声 → 汇合，再进混响/延时
  const driveDry = ctx.createGain();
  const drivePre = ctx.createGain();
  const driveShaper = ctx.createWaveShaper();
  driveShaper.oversample = '2x';
  driveShaper.curve = makeDriveCurve(p0.drive);
  const driveWet = ctx.createGain();
  const driveOut = ctx.createGain();

  const dry = ctx.createGain();
  const wet = ctx.createGain();
  const conv = ctx.createConvolver();
  conv.normalize = true;
  conv.buffer = makeImpulse(ctx, p0.revTime, p0.revDamp, impulseSeed);

  // 1.9.7 延时：comp → delay → 湿声 → output；delay → 低通阻尼 → feedback → delay
  // 反馈环里放一个低通，重复几次会越来越暗，听感像空间里的回声而不是机械叠响。
  const delay = ctx.createDelay(1.6);
  delay.delayTime.value = p0.delayTime;
  const delayTone = ctx.createBiquadFilter();
  delayTone.type = 'lowpass';
  delayTone.frequency.value = 5200;
  delayTone.Q.value = 0.707;
  const delayFb = ctx.createGain();
  delayFb.gain.value = p0.delayFeedback;
  const delayWet = ctx.createGain();
  delayWet.gain.value = p0.delayOn ? p0.delayMix : 0;

  // 串联主链（12 段动态均衡池 → 压缩）
  input.connect(eqNodes[0]);
  for (let i = 0; i < eqNodes.length - 1; i++) {
    eqNodes[i].connect(eqNodes[i + 1]);
  }
  eqNodes[eqNodes.length - 1].connect(comp);

  // 质感：干湿并联后再汇合
  comp.connect(driveDry);
  driveDry.connect(driveOut);
  comp.connect(drivePre);
  drivePre.connect(driveShaper);
  driveShaper.connect(driveWet);
  driveWet.connect(driveOut);

  // 3.2.0 扩展效果链节点：driveOut → 比特碎裂 → 科幻环调 → 合唱调制 → M/S 声场 → 混响/延时
  const crushDry = ctx.createGain();
  const crushShaper = ctx.createWaveShaper();
  crushShaper.oversample = 'none';
  crushShaper.curve = makeCrushCurve(p0.crushAmt);
  const crushWet = ctx.createGain();
  const crushOut = ctx.createGain();

  const ringDry = ctx.createGain();
  const ringMod = ctx.createGain();
  ringMod.gain.value = 0;
  let ringOsc = null;
  const ringWet = ctx.createGain();
  const ringOut = ctx.createGain();

  const modDry = ctx.createGain();
  const modDelay = ctx.createDelay(0.08);
  modDelay.delayTime.value = 0.014;
  let modLfo = null;
  const modLfoGain = ctx.createGain();
  modLfoGain.gain.value = 0;
  modLfoGain.connect(modDelay.delayTime);
  const modWet = ctx.createGain();
  const modOut = ctx.createGain();

  function syncRingOsc(active, freq) {
    if (active) {
      if (!ringOsc) {
        ringOsc = ctx.createOscillator();
        ringOsc.type = 'sine';
        ringOsc.frequency.value = freq;
        ringOsc.connect(ringMod.gain);
        ringOsc.start(0);
      } else {
        ramp(ringOsc.frequency, freq);
      }
    } else if (ringOsc) {
      try { ringOsc.stop(); } catch { /* ignore */ }
      try { ringOsc.disconnect(); } catch { /* ignore */ }
      ringOsc = null;
    }
  }

  function syncModLfo(active, rate) {
    if (active) {
      if (!modLfo) {
        modLfo = ctx.createOscillator();
        modLfo.type = 'sine';
        modLfo.frequency.value = rate;
        modLfo.connect(modLfoGain);
        modLfo.start(0);
      } else {
        ramp(modLfo.frequency, rate);
      }
    } else if (modLfo) {
      try { modLfo.stop(); } catch { /* ignore */ }
      try { modLfo.disconnect(); } catch { /* ignore */ }
      modLfo = null;
    }
  }

  // M/S 立体声宽度矩阵（L' = aL + bR, R' = bL + aR，width=1 原声，0 单声道，2 超宽）
  const widthSplit = ctx.createChannelSplitter(2);
  const widthMerge = ctx.createChannelMerger(2);
  const wLL = ctx.createGain();
  const wLR = ctx.createGain();
  const wRL = ctx.createGain();
  const wRR = ctx.createGain();
  const widthOut = ctx.createGain();
  modOut.connect(widthSplit);
  widthSplit.connect(wLL, 0); wLL.connect(widthMerge, 0, 0);
  widthSplit.connect(wLR, 1); wLR.connect(widthMerge, 0, 0);
  widthSplit.connect(wRL, 0); wRL.connect(widthMerge, 0, 1);
  widthSplit.connect(wRR, 1); wRR.connect(widthMerge, 0, 1);
  widthMerge.connect(widthOut);

  // 串联：driveOut → crush → ring → mod → width → 混响/延时
  driveOut.connect(crushDry); crushDry.connect(crushOut);
  driveOut.connect(crushShaper); crushShaper.connect(crushWet); crushWet.connect(crushOut);

  crushOut.connect(ringDry); ringDry.connect(ringOut);
  crushOut.connect(ringMod); ringMod.connect(ringWet); ringWet.connect(ringOut);

  ringOut.connect(modDry); modDry.connect(modOut);
  ringOut.connect(modDelay); modDelay.connect(modWet); modWet.connect(modOut);

  // 干湿并联（混响 / 延时从 widthOut 之后取信号）
  widthOut.connect(dry);
  dry.connect(output);
  widthOut.connect(conv);
  conv.connect(wet);
  wet.connect(output);
  widthOut.connect(delay);
  delay.connect(delayTone);
  delayTone.connect(delayFb);
  delayFb.connect(delay);
  delay.connect(delayWet);
  delayWet.connect(output);

  let lastDrive = p0.drive;
  let lastCrush = p0.crushAmt;

  // 1.10：混响 IR 重建防抖。
  // 拖动 XY 时 revTime / revDamp 每帧都可能变；直接每帧重建 8 秒 IR 要 10ms + 3MiB，
  // 主线程会被占满，Convolver 也会被反复重置。这里只在参数停稳后重建，松手时强制补齐。
  const IMPULSE_DEBOUNCE_MS = 160;
  let builtRevTime = p0.revTime;
  let builtDamp = p0.revDamp;
  let pendingImpulse = null;
  let impulseTimer = 0;

  function buildImpulseNow() {
    if (impulseTimer) { clearTimeout(impulseTimer); impulseTimer = 0; }
    if (!pendingImpulse) return;
    const next = pendingImpulse;
    pendingImpulse = null;
    conv.buffer = makeImpulse(ctx, next.seconds, next.damp);
    builtRevTime = next.seconds;
    builtDamp = next.damp;
  }

  function scheduleImpulse(seconds, damp) {
    pendingImpulse = { seconds, damp };
    if (impulseTimer) clearTimeout(impulseTimer);
    impulseTimer = setTimeout(buildImpulseNow, IMPULSE_DEBOUNCE_MS);
  }

  /** 松手 / 关面板 / 导出前调用：把还没落地的 IR 立刻建出来。 */
  function flushImpulse() {
    if (pendingImpulse) buildImpulseNow();
    else if (impulseTimer) { clearTimeout(impulseTimer); impulseTimer = 0; }
  }

  function ramp(param, value, tc = 0.02) {
    try {
      param.cancelScheduledValues(ctx.currentTime);
      param.setTargetAtTime(value, ctx.currentTime, tc);
    } catch {
      param.value = value;
    }
  }

  function update(params) {
    const p = clampFx(params);
    const bands = effectiveEqBands(p);
    const nyq = Math.max(4000, ((ctx.sampleRate || 48000) / 2) * 0.98);
    for (let i = 0; i < eqNodes.length; i++) {
      const node = eqNodes[i];
      const b = i < bands.length ? bands[i] : null;
      if (!b || !b.enabled) {
        if (node.type !== 'peaking') node.type = 'peaking';
        ramp(node.gain, 0);
        ramp(node.Q, 1.0);
        continue;
      }
      if (node.type !== b.type) node.type = b.type;
      ramp(node.frequency, Math.max(20, Math.min(nyq, b.freq)));
      if (b.type === 'highpass' || b.type === 'lowpass') {
        // Web Audio HP/LP 的 Q 单位为 dB（0dB = Butterworth 0.707），换算后与 RBJ 曲线完全一致
        const qDb = 20 * Math.log10(Math.max(0.15, b.q) / Math.SQRT1_2);
        ramp(node.Q, Math.max(-18, Math.min(24, qDb)));
        ramp(node.gain, 0);
      } else if (b.type === 'lowshelf' || b.type === 'highshelf') {
        ramp(node.gain, b.gain);
        ramp(node.Q, 0.707);
      } else if (b.type === 'notch' || b.type === 'bandpass') {
        ramp(node.Q, Math.max(0.15, Math.min(16, b.q)));
        ramp(node.gain, 0);
      } else {
        ramp(node.gain, b.gain);
        ramp(node.Q, Math.max(0.15, Math.min(16, b.q)));
      }
    }

    // 压缩器关掉的时候把阈值推到顶、比例 1:1，等于直通
    if (p.compOn) {
      ramp(comp.threshold, p.compThreshold);
      ramp(comp.ratio, p.compRatio);
      ramp(comp.attack, p.compAttack);
      ramp(comp.release, p.compRelease);
    } else {
      ramp(comp.threshold, 0);
      ramp(comp.ratio, 1);
    }

    const revMix = p.revOn ? p.revMix : 0;
    const delayMix = p.delayOn ? p.delayMix : 0;
    const driveMix = p.driveOn ? p.driveMix : 0;
    // 两路湿声都开的时候，干声让一点位置出来，但最多让到 45%，避免听感发空
    const duck = Math.min(0.45, revMix * 0.35 + delayMix * 0.3);
    // 质感：干湿等功率混合；湿声按驱动量补偿一点响度，避免一开就炸
    const driveWetGain = driveMix * (0.72 / (1 + p.drive * 1.1));
    ramp(driveDry.gain, 1 - driveMix);
    ramp(driveWet.gain, driveWetGain);
    ramp(drivePre.gain, 1 + p.drive * 9);
    if (Math.abs(p.drive - lastDrive) > 0.01) {
      lastDrive = p.drive;
      driveShaper.curve = makeDriveCurve(p.drive);
    }
    // 3.2.0 比特碎裂 / 科幻环调 / 合唱调制 / M/S 声场
    const crushMix = p.crushOn ? p.crushMix : 0;
    ramp(crushDry.gain, 1 - crushMix);
    ramp(crushWet.gain, crushMix);
    if (Math.abs(p.crushAmt - lastCrush) > 0.01) {
      lastCrush = p.crushAmt;
      crushShaper.curve = makeCrushCurve(p.crushAmt);
    }
    const ringMix = p.ringOn ? p.ringMix : 0;
    ramp(ringDry.gain, 1 - ringMix);
    ramp(ringWet.gain, ringMix);
    syncRingOsc(!!p.enabled && !!p.ringOn && ringMix > 0.001, p.ringFreq);

    const modMix = p.modOn ? p.modMix : 0;
    ramp(modDry.gain, 1 - modMix * 0.5);
    ramp(modWet.gain, modMix * 0.65);
    syncModLfo(!!p.enabled && !!p.modOn && modMix > 0.001, p.modRate);
    ramp(modLfoGain.gain, p.modOn ? (0.001 + p.modDepth * 0.009) : 0);

    const w = p.widthOn ? p.width : 1.0;
    const same = 0.5 + 0.5 * w;
    const cross = 0.5 - 0.5 * w;
    ramp(wLL.gain, same);
    ramp(wRR.gain, same);
    ramp(wLR.gain, cross);
    ramp(wRL.gain, cross);

    ramp(dry.gain, 1 - duck);
    ramp(wet.gain, revMix);
    ramp(delayWet.gain, delayMix);
    ramp(delay.delayTime, p.delayTime, 0.04);
    ramp(delayFb.gain, p.delayFeedback);
    ramp(delayTone.frequency, Math.max(900, Math.min(12000, 9000 - p.delayFeedback * 5000)));

    const revChanged = Math.abs(p.revTime - builtRevTime) > 0.05 || Math.abs(p.revDamp - builtDamp) > 50;
    if (p.revOn && revChanged) {
      // 值已经和待建 IR 一样时不要重置计时器：否则拖别的参数也会把重建无限往后推
      if (!pendingImpulse ||
          Math.abs(pendingImpulse.seconds - p.revTime) > 0.0001 ||
          Math.abs(pendingImpulse.damp - p.revDamp) > 0.01) {
        scheduleImpulse(p.revTime, p.revDamp);
      }
    } else if (!p.revOn && (impulseTimer || pendingImpulse)) {
      if (impulseTimer) { clearTimeout(impulseTimer); impulseTimer = 0; }
      pendingImpulse = null;
    }
  }

  update(p0);

  function dispose() {
    if (impulseTimer) { clearTimeout(impulseTimer); impulseTimer = 0; }
    pendingImpulse = null;
    syncRingOsc(false, 0);
    syncModLfo(false, 0);
    try { input.disconnect(); } catch { /* ignore */ }
    try { output.disconnect(); } catch { /* ignore */ }
  }

  return {
    input, output, update, dispose, flushImpulse,
    impulseInfo: () => ({ seconds: builtRevTime, damp: builtDamp, pending: !!impulseTimer }),
    nodes: { eqNodes, comp, driveDry, drivePre, driveShaper, driveWet, driveOut, dry, wet, conv, delay, delayTone, delayFb, delayWet }
  };
}

function biquadCoeffsForBand(band, sr) {
  if (!band || !band.enabled) return null;
  const type = band.type || 'peaking';
  const fc = Math.max(10, Math.min(sr * 0.49, Number(band.freq) || 1000));
  const w0 = (2 * Math.PI * fc) / sr;
  const cosw = Math.cos(w0);
  const sinw = Math.sin(w0);
  const Q = Math.max(0.15, Number(band.q) || 0.707);
  const gainDb = Number(band.gain) || 0;
  let b0, b1, b2, a0, a1, a2;

  if (type === 'highpass') {
    const alpha = sinw / (2 * Q);
    b0 = (1 + cosw) / 2; b1 = -(1 + cosw); b2 = (1 + cosw) / 2;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'lowpass') {
    const alpha = sinw / (2 * Q);
    b0 = (1 - cosw) / 2; b1 = 1 - cosw; b2 = (1 - cosw) / 2;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'notch') {
    const alpha = sinw / (2 * Q);
    b0 = 1; b1 = -2 * cosw; b2 = 1;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'bandpass') {
    const alpha = sinw / (2 * Q);
    b0 = alpha; b1 = 0; b2 = -alpha;
    a0 = 1 + alpha; a1 = -2 * cosw; a2 = 1 - alpha;
  } else if (type === 'lowshelf') {
    if (Math.abs(gainDb) < 0.01) return null;
    const A = Math.pow(10, gainDb / 40);
    const alpha = sinw * Math.SQRT1_2; // Web Audio lowshelf 固定 S=1
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) - (A - 1) * cosw + twoSqrtAAlpha);
    b1 = 2 * A * ((A - 1) - (A + 1) * cosw);
    b2 = A * ((A + 1) - (A - 1) * cosw - twoSqrtAAlpha);
    a0 = (A + 1) + (A - 1) * cosw + twoSqrtAAlpha;
    a1 = -2 * ((A - 1) + (A + 1) * cosw);
    a2 = (A + 1) + (A - 1) * cosw - twoSqrtAAlpha;
  } else if (type === 'highshelf') {
    if (Math.abs(gainDb) < 0.01) return null;
    const A = Math.pow(10, gainDb / 40);
    const alpha = sinw * Math.SQRT1_2; // Web Audio highshelf 固定 S=1
    const twoSqrtAAlpha = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cosw + twoSqrtAAlpha);
    b1 = -2 * A * ((A - 1) + (A + 1) * cosw);
    b2 = A * ((A + 1) + (A - 1) * cosw - twoSqrtAAlpha);
    a0 = (A + 1) - (A - 1) * cosw + twoSqrtAAlpha;
    a1 = 2 * ((A - 1) - (A + 1) * cosw);
    a2 = (A + 1) - (A - 1) * cosw - twoSqrtAAlpha;
  } else {
    if (Math.abs(gainDb) < 0.01) return null;
    const A = Math.pow(10, gainDb / 40);
    const alpha = sinw / (2 * Q);
    b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A;
    a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A;
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

function evalCoeffsDb(coeffs, freqs, sr) {
  const out = new Float32Array(freqs.length);
  if (!coeffs.length) return out;
  for (let i = 0; i < freqs.length; i++) {
    const w = (2 * Math.PI * Math.min(sr * 0.49, freqs[i])) / sr;
    const c1 = Math.cos(w), s1 = Math.sin(w);
    const c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    let magSq = 1;
    for (let k = 0; k < coeffs.length; k++) {
      const [b0, b1, b2, a1, a2] = coeffs[k];
      const numRe = b0 + b1 * c1 + b2 * c2;
      const numIm = -b1 * s1 - b2 * s2;
      const denRe = 1 + a1 * c1 + a2 * c2;
      const denIm = -a1 * s1 - a2 * s2;
      const den = denRe * denRe + denIm * denIm;
      if (den > 1e-18) magSq *= (numRe * numRe + numIm * numIm) / den;
    }
    out[i] = magSq > 1e-9 ? 10 * Math.log10(magSq) : -48;
  }
  return out;
}

/** 3.6.0 单段 RBJ Biquad 响应曲线（供 Pro-Q 3 风格单个节点高亮彩色填充绘制） */
export function evalSingleBandResponseDb(band, freqs, sampleRate = 48000) {
  const sr = Math.max(8000, Number(sampleRate) || 48000);
  const c = biquadCoeffsForBand(band, sr);
  return evalCoeffsDb(c ? [c] : [], freqs, sr);
}

/** 3.6.0 纯数学 RBJ Biquad 动态多段 EQ 总幅频响应（支持全部 7 种滤波形态） */
export function evalEqResponseDb(params, freqs, sampleRate = 48000) {
  const p = clampFx(params);
  const sr = Math.max(8000, Number(sampleRate) || 48000);
  const bands = effectiveEqBands(p);
  const coeffs = [];
  for (const b of bands) {
    const c = biquadCoeffsForBand(b, sr);
    if (c) coeffs.push(c);
  }
  return evalCoeffsDb(coeffs, freqs, sr);
}

/** 3.7.0 Phase 2 (2.2): 无损时间轴倒放（完整保留全部声道，用于 Whoosh / Riser 等高频声音设计）。 */
export function reverseAudioBuffer(buffer) {
  if (!buffer) return buffer;
  const ch = Math.max(1, buffer.numberOfChannels);
  const len = buffer.length;
  const sr = buffer.sampleRate;
  const out = new AudioBuffer({ numberOfChannels: ch, length: len, sampleRate: sr });
  for (let c = 0; c < ch; c++) {
    const src = buffer.getChannelData(c);
    const dst = out.getChannelData(c);
    for (let i = 0, j = len - 1; i < len; i++, j--) {
      dst[i] = src[j];
    }
  }
  return out;
}

/** 计算混响/延时所需的尾音帧数（追加于干声之后，不截断尾音）。 */
function fxTailFrames(fx, sampleRate) {
  if (!fx || !fx.enabled) return 0;
  const tailSec = (fx.revOn ? Math.min(2.5, Number(fx.revTime) || 0.8) : 0)
    + (fx.delayOn ? Math.min(1.5, (Number(fx.delayTime) || 0.25) * 2.5) : 0);
  return Math.round(Math.min(3.5, tailSec) * sampleRate);
}

/**
 * 3.7.0 Phase 2 (2.2): 多声道无损分组内置 DSP 渲染器。
 * - 移除旧版 Math.min(2, ch) 硬截断，完整保留 5.0 / 5.1 / 7.1 / Ambisonics 原始声道数；
 * - 5.1 (6ch) / 7.1 (8ch) 将 L/R、Ls/Rs、Lrs/Rrs 按立体声对渲染，C 与 LFE 独立单轨渲染避免串音；
 * - 混响与延时尾音按声道完整保留并追加在干声末端。
 */
export async function renderFxMultichannel(buffer, params, { includeTail = true } = {}) {
  const ch = Math.max(1, buffer.numberOfChannels);
  const sr = buffer.sampleRate;
  const fx = clampFx(params);
  const tail = includeTail ? fxTailFrames(fx, sr) : 0;
  const totalLen = buffer.length + tail;

  if (ch <= 2) {
    // 单声道时 width 矩阵需 2ch 内部通道，渲染后还原单声道；立体声直通 2ch
    const renderCh = ch === 1 && !fx.widthOn && !fx.revOn && !fx.modOn ? 1 : 2;
    const off = new OfflineAudioContext(renderCh, totalLen, sr);
    const chain = createFxChain(off, ch === 1 ? { ...fx, widthOn: false } : fx);
    const src = off.createBufferSource();
    if (ch === 1 && renderCh === 2) {
      const dup = new AudioBuffer({ numberOfChannels: 2, length: buffer.length, sampleRate: sr });
      const d0 = buffer.getChannelData(0);
      dup.getChannelData(0).set(d0);
      dup.getChannelData(1).set(d0);
      src.buffer = dup;
    } else {
      src.buffer = buffer;
    }
    src.connect(chain.input);
    chain.output.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    if (ch === 1 && rendered.numberOfChannels > 1) {
      const mono = new AudioBuffer({ numberOfChannels: 1, length: rendered.length, sampleRate: sr });
      const l = rendered.getChannelData(0);
      const r = rendered.getChannelData(1);
      const dst = mono.getChannelData(0);
      for (let i = 0; i < rendered.length; i++) dst[i] = 0.5 * (l[i] + r[i]);
      return mono;
    }
    return rendered;
  }

  // 多声道分组策略：5.1 (L,R,C,LFE,Ls,Rs) & 7.1 (L,R,C,LFE,Ls,Rs,Lrs,Rrs) 隔离中置与低音炮防串音
  let groups;
  if (ch === 6) groups = [[0, 1], [2], [3], [4, 5]];
  else if (ch === 8) groups = [[0, 1], [2], [3], [4, 5], [6, 7]];
  else {
    groups = [];
    for (let i = 0; i < ch; i += 2) {
      if (i + 1 < ch) groups.push([i, i + 1]);
      else groups.push([i]);
    }
  }

  const out = new AudioBuffer({ numberOfChannels: ch, length: totalLen, sampleRate: sr });
  for (let gIdx = 0; gIdx < groups.length; gIdx++) {
    const grp = groups[gIdx];
    const isMonoGrp = grp.length === 1;
    const subIn = new AudioBuffer({ numberOfChannels: 2, length: buffer.length, sampleRate: sr });
    if (isMonoGrp) {
      const monoData = buffer.getChannelData(grp[0]);
      subIn.getChannelData(0).set(monoData);
      subIn.getChannelData(1).set(monoData);
    } else {
      subIn.getChannelData(0).set(buffer.getChannelData(grp[0]));
      subIn.getChannelData(1).set(buffer.getChannelData(grp[1]));
    }
    const off = new OfflineAudioContext(2, totalLen, sr);
    const subFx = isMonoGrp ? { ...fx, widthOn: false, width: 1.0 } : fx;
    const chain = createFxChain(off, subFx, { impulseSeed: gIdx + 1 });
    const src = off.createBufferSource();
    src.buffer = subIn;
    src.connect(chain.input);
    chain.output.connect(off.destination);
    src.start(0);
    const rendered = await off.startRendering();
    if (isMonoGrp) {
      const l = rendered.getChannelData(0);
      const r = rendered.getChannelData(1);
      const dst = out.getChannelData(grp[0]);
      for (let i = 0; i < totalLen; i++) dst[i] = 0.5 * (l[i] + r[i]);
    } else {
      out.getChannelData(grp[0]).set(rendered.getChannelData(0));
      out.getChannelData(grp[1]).set(rendered.getChannelData(1));
    }
  }
  return out;
}

/**
 * 离线跑一遍效果链，返回处理后的 AudioBuffer（完整保留全部声道与混响/延时尾音）。
 */
export async function renderOffline(buffer, params) {
  return await renderFxMultichannel(buffer, params, { includeTail: true });
}

// ---------------------------------------------------------------------------
// WAV 编码（24-bit PCM，DAW 里通用，且比 float32 小 1/4）
// ---------------------------------------------------------------------------
export function encodeWav24(buffer) {
  const ch = buffer.numberOfChannels;
  const frames = buffer.length;
  const bytesPerSample = 3;
  const dataBytes = frames * ch * bytesPerSample;
  const ab = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(ab);

  const writeStr = (off, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);                       // PCM
  view.setUint16(22, ch, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * ch * bytesPerSample, true);
  view.setUint16(32, ch * bytesPerSample, true);
  view.setUint16(34, 24, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));

  let off = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      let s = chans[c][i];
      if (!Number.isFinite(s)) s = 0;
      s = Math.max(-1, Math.min(1, s));
      const v = Math.round(s * 8388607);
      view.setUint8(off, v & 0xff);
      view.setUint8(off + 1, (v >> 8) & 0xff);
      view.setUint8(off + 2, (v >> 16) & 0xff);
      off += 3;
    }
  }

  return new Uint8Array(ab);
}

/** 3.2.0 16-bit PCM WAV 编码 */
export function encodeWav16(buffer) {
  const ch = buffer.numberOfChannels;
  const frames = buffer.length;
  const bytesPerSample = 2;
  const dataBytes = frames * ch * bytesPerSample;
  const ab = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(ab);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, ch, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * ch * bytesPerSample, true);
  view.setUint16(32, ch * bytesPerSample, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      let s = chans[c][i];
      if (!Number.isFinite(s)) s = 0;
      s = Math.max(-1, Math.min(1, s));
      view.setInt16(off, s < 0 ? Math.round(s * 32768) : Math.round(s * 32767), true);
      off += 2;
    }
  }
  return new Uint8Array(ab);
}

/** 3.2.0 32-bit IEEE Float WAV 编码 */
export function encodeWav32F(buffer) {
  const ch = buffer.numberOfChannels;
  const frames = buffer.length;
  const bytesPerSample = 4;
  const dataBytes = frames * ch * bytesPerSample;
  const ab = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(ab);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 3, true); // IEEE Float
  view.setUint16(22, ch, true);
  view.setUint32(24, buffer.sampleRate, true);
  view.setUint32(28, buffer.sampleRate * ch * bytesPerSample, true);
  view.setUint16(32, ch * bytesPerSample, true);
  view.setUint16(34, 32, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
  let off = 44;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      const s = chans[c][i];
      view.setFloat32(off, Number.isFinite(s) ? s : 0, true);
      off += 4;
    }
  }
  return new Uint8Array(ab);
}

/** 3.2.0 24-bit PCM AIFF 编码（大端序，兼容 macOS / Logic / Pro Tools） */
export function encodeAiff24(buffer) {
  const ch = buffer.numberOfChannels;
  const frames = buffer.length;
  const bytesPerSample = 3;
  const soundBytes = frames * ch * bytesPerSample;
  const ssndSize = 8 + soundBytes;
  const pad = soundBytes & 1;
  const formSize = 4 + (8 + 18) + (8 + ssndSize + pad);
  const ab = new ArrayBuffer(8 + formSize);
  const view = new DataView(ab);
  const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };
  writeStr(0, 'FORM');
  view.setUint32(4, formSize, false);
  writeStr(8, 'AIFF');
  writeStr(12, 'COMM');
  view.setUint32(16, 18, false);
  view.setInt16(20, ch, false);
  view.setUint32(22, frames, false);
  view.setInt16(26, 24, false);
  // 80-bit IEEE 754 extended sampleRate
  let sr = Math.max(1, Number(buffer.sampleRate) || 44100);
  let exp = 16383 + 63;
  while (sr < 0x80000000) { sr *= 2; exp--; }
  const hi = Math.floor(sr) >>> 0;
  const lo = Math.floor((sr - Math.floor(sr)) * 0x100000000) >>> 0;
  view.setUint16(28, exp, false);
  view.setUint32(30, hi, false);
  view.setUint32(34, lo, false);
  writeStr(38, 'SSND');
  view.setUint32(42, ssndSize, false);
  view.setUint32(46, 0, false); // offset
  view.setUint32(50, 0, false); // blockSize
  const chans = [];
  for (let c = 0; c < ch; c++) chans.push(buffer.getChannelData(c));
  let off = 54;
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      let s = chans[c][i];
      if (!Number.isFinite(s)) s = 0;
      s = Math.max(-1, Math.min(1, s));
      const v = Math.round(s * 8388607);
      view.setUint8(off, (v >> 16) & 0xff);
      view.setUint8(off + 1, (v >> 8) & 0xff);
      view.setUint8(off + 2, v & 0xff);
      off += 3;
    }
  }
  return new Uint8Array(ab);
}

/** 3.2.0 高质量重采样到目标采样率（targetRate <= 0 或相同时原样返回） */
export async function resampleAudioBuffer(buffer, targetRate) {
  const sr = Math.round(Number(targetRate) || 0);
  if (!sr || sr === buffer.sampleRate) return buffer;
  const ch = buffer.numberOfChannels;
  const outLen = Math.max(1, Math.round(buffer.duration * sr));
  const off = new OfflineAudioContext(ch, outLen, sr);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(off.destination);
  src.start(0);
  return await off.startRendering();
}

/** 3.2.0 统一按格式 ID 编码：wav24 / wav16 / wav32f / aiff24 */
export function encodeAudioFormat(buffer, fmtId = 'wav24') {
  switch (fmtId) {
    case 'wav16': return { bytes: encodeWav16(buffer), ext: '.wav', label: 'WAV 16-bit' };
    case 'wav32f': return { bytes: encodeWav32F(buffer), ext: '.wav', label: 'WAV 32-bit Float' };
    case 'aiff24': return { bytes: encodeAiff24(buffer), ext: '.aiff', label: 'AIFF 24-bit' };
    case 'wav24':
    default: return { bytes: encodeWav24(buffer), ext: '.wav', label: 'WAV 24-bit' };
  }
}

/**
 * 3.7.0 Phase 2 (2.2) 统一所听即所得离线烘焙管线：
 * 严格与实时试听声学顺序 100% 一致：
 *   Trim 裁剪 → Reverse 倒放 → 干声 Fade 包络 → Varispeed 变调变速
 *   → 多声道直通/分组内置 DSP（EQ/压缩/混响/延时/质感，尾音在干声淡出后自然延展）
 *   → 可选目标工程采样率重采样。
 */
export async function renderUnifiedOffline(buffer, {
  clip = null,
  fx = null,
  fade = null,
  pitchSt = 0,
  reverse = false,
  targetSampleRate = 0
} = {}) {
  let work = clip ? sliceAudioBuffer(buffer, clip.start, clip.end) : buffer;
  if (reverse) work = reverseAudioBuffer(work);
  if (hasFade(fade)) work = applyFadeToBuffer(work, fade);
  if (hasPitch(pitchSt)) work = await renderVarispeedBuffer(work, pitchSt);
  const useFx = !!(fx && fx.enabled);
  if (useFx) {
    work = await renderFxMultichannel(work, fx, { includeTail: true });
  }
  const sr = Math.round(Number(targetSampleRate) || 0);
  if (sr > 0 && sr !== work.sampleRate) {
    work = await resampleAudioBuffer(work, sr);
  }
  return work;
}

/**
 * 3.7.0 Phase 2 (2.2) 干净 DAW 交付命名模板渲染（不含任何随机缓存哈希乱码）。
 * 支持占位符：{ucs} {name} {fx} {pitch} {rev} {trim} {sr} {bd} {ch}
 */
export function formatBakeFileName(it, {
  clip = null,
  fade = null,
  pitchSt = 0,
  reverse = false,
  fx = null,
  vstName = '',
  chLabel = '',
  sampleRate = 0,
  bitDepth = 24,
  template = '{name}{fx}'
} = {}) {
  const rawName = String((it && it.name) || 'audio').replace(/\.[^.]+$/, '').replace(/[\\/:*?"<>|]/g, '_').trim() || 'audio';
  const ucsId = String((it && (it.ucsCatId || (it.ucs && it.ucs.catId))) || '').replace(/[^A-Za-z0-9_-]/g, '');
  const pSt = clampPitchSt(pitchSt);
  const pitchTag = hasPitch(pSt) ? `Pitch${pSt > 0 ? '+' : ''}${pSt % 1 === 0 ? pSt.toFixed(0) : pSt.toFixed(1)}st` : '';
  const revTag = reverse ? 'Rev' : '';
  const trimTag = clip ? 'Trim' : '';
  const fxParts = [];
  if (chLabel) fxParts.push(String(chLabel).replace(/[^A-Za-z0-9_-]/g, ''));
  if (trimTag) fxParts.push(trimTag);
  if (revTag) fxParts.push(revTag);
  if (pitchTag) fxParts.push(pitchTag);
  if (hasFade(fade)) fxParts.push('Fade');
  if (fx && fx.enabled) fxParts.push('FX');
  if (vstName) {
    const cleanVst = String(vstName).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 18);
    if (cleanVst) fxParts.push(cleanVst);
  }
  const fxJoined = fxParts.length ? '_' + fxParts.join('_') : '';
  const srVal = Number(sampleRate) || (it && it.meta && Number(it.meta.sampleRate)) || 48000;
  const srTag = srVal >= 1000 ? `${Math.round(srVal / 100) / 10}k`.replace(/\.0k$/, 'k') : `${srVal}Hz`;
  const bdTag = bitDepth === 32 ? '32f' : `${bitDepth || 24}b`;
  const tpl = String(template || '{name}{fx}').trim() || '{name}{fx}';
  let out = tpl
    .replace(/\{ucs\}/gi, ucsId)
    .replace(/\{name\}/gi, rawName)
    .replace(/\{fx\}/gi, fxJoined)
    .replace(/\{pitch\}/gi, pitchTag)
    .replace(/\{rev\}/gi, revTag)
    .replace(/\{trim\}/gi, trimTag)
    .replace(/\{sr\}/gi, srTag)
    .replace(/\{bd\}/gi, bdTag)
    .replace(/\{ch\}/gi, chLabel || '');
  out = out
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/__+/g, '_')
    .replace(/^[_.\-\s]+|[_.\-\s]+$/g, '')
    .slice(0, 110);
  return out || rawName;
}

/** 峰值电平（dBFS），导出后提示用。 */
export function bufferPeakDb(buffer) {
  let max = 0;
  for (let c = 0; c < buffer.numberOfChannels; c++) {
    const d = buffer.getChannelData(c);
    for (let i = 0; i < d.length; i += 3) {
      const v = Math.abs(d[i]);
      if (v > max) max = v;
    }
  }
  return max > 0 ? 20 * Math.log10(max) : -Infinity;
}


// ---------------------------------------------------------------------------
// 2.5.0 / 2.7.0 非破坏性快捷淡入淡出（独立曲线预设 + 连续弧度弯折，实时与离线共用）
// ---------------------------------------------------------------------------
const FADE_CURVE_BASE = 3.5;

export function fadeCurveDefaultShape(curve) {
  if (curve === 'linear' || curve === 'scurve') return 0;
  if (curve === 'concave') return -0.6;
  return 0.5;
}

function normalizeFadeCurveName(raw, fallback = 'convex') {
  if (raw === 'linear' || raw === 'convex' || raw === 'concave' || raw === 'scurve' || raw === 'custom') return raw;
  if (raw === 'smooth') return 'convex';
  return fallback;
}

function clampFadeShape(v, curve) {
  if (curve === 'scurve') return 0;
  if (curve === 'linear') return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) return fadeCurveDefaultShape(curve);
  const clamped = Math.max(-1, Math.min(1, n));
  return Math.round(clamped * 1000) / 1000;
}

export function evalFadeCurve(u, curve = 'convex', shape = 0.5) {
  const x = Math.max(0, Math.min(1, Number(u) || 0));
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  if (curve === 'scurve') return 0.5 - 0.5 * Math.cos(x * Math.PI);
  const s = curve === 'linear' ? 0 : clampFadeShape(shape, curve);
  if (Math.abs(s) < 0.001) return x;
  if (s > 0) return 1 - Math.pow(1 - x, Math.pow(FADE_CURVE_BASE, s));
  return Math.pow(x, Math.pow(FADE_CURVE_BASE, -s));
}

/** 根据曲线中点 (u=0.5) 目标增益反算连续 shape ∈ [-1, 1]，用于画布 1:1 贴手拖拽弧度 */
export function fadeShapeFromMidGain(midGain) {
  const g = Math.max(0.088, Math.min(0.912, Number(midGain) || 0.5));
  if (Math.abs(g - 0.5) < 0.025) return 0;
  if (g > 0.5) {
    const p = -Math.log2(1 - g);
    const s = Math.log(Math.max(1, p)) / Math.log(FADE_CURVE_BASE);
    return Math.round(Math.max(0, Math.min(1, s)) * 1000) / 1000;
  }
  const p = -Math.log2(g);
  const s = -Math.log(Math.max(1, p)) / Math.log(FADE_CURVE_BASE);
  return Math.round(Math.max(-1, Math.min(0, s)) * 1000) / 1000;
}

export function normalizeFade(fade) {
  if (!fade || typeof fade !== 'object') return null;
  const inSec = Math.max(0, Number(fade.inSec) || 0);
  const outSec = Math.max(0, Number(fade.outSec) || 0);
  if (inSec < 0.0005 && outSec < 0.0005) return null;
  const legacyCurve = normalizeFadeCurveName(fade.curve, 'convex');
  const inCurve = normalizeFadeCurveName(fade.inCurve, legacyCurve);
  const outCurve = normalizeFadeCurveName(fade.outCurve, legacyCurve);
  const inShape = clampFadeShape(fade.inShape != null ? fade.inShape : fade.shape, inCurve);
  const outShape = clampFadeShape(fade.outShape != null ? fade.outShape : fade.shape, outCurve);
  return {
    inSec: Math.round(inSec * 10000) / 10000,
    outSec: Math.round(outSec * 10000) / 10000,
    inCurve,
    outCurve,
    inShape,
    outShape,
    curve: inCurve === 'linear' && outCurve === 'linear' ? 'linear' : 'smooth'
  };
}

export function fadeSignature(fade) {
  const f = normalizeFade(fade);
  if (!f) return '';
  return `${f.inSec},${f.outSec},${f.inCurve},${f.inShape},${f.outCurve},${f.outShape}`;
}

export function hasFade(fade) {
  return !!(fade && ((Number(fade.inSec) || 0) >= 0.0005 || (Number(fade.outSec) || 0) >= 0.0005));
}

export function clampFadeToSpan(fade, spanSec) {
  const f = normalizeFade(fade);
  if (!f || !(spanSec > 0.001)) {
    return { inSec: 0, outSec: 0, inCurve: 'convex', outCurve: 'convex', inShape: 0.5, outShape: 0.5, curve: 'smooth' };
  }
  let fi = Math.min(f.inSec, spanSec);
  let fo = Math.min(f.outSec, spanSec);
  const sum = fi + fo;
  if (sum > spanSec) {
    const k = spanSec / sum;
    fi *= k;
    fo *= k;
  }
  return {
    inSec: fi,
    outSec: fo,
    inCurve: f.inCurve,
    outCurve: f.outCurve,
    inShape: f.inShape,
    outShape: f.outShape,
    curve: f.curve
  };
}

export function fadeGainAt(t, winStart, winEnd, fade) {
  if (!hasFade(fade) || !(winEnd > winStart + 0.001)) return 1;
  const span = winEnd - winStart;
  const f = clampFadeToSpan(fade, span);
  const pos = t - winStart;
  let g = 1;
  if (f.inSec > 0 && pos < f.inSec) {
    const u = Math.max(0, Math.min(1, pos / f.inSec));
    g = Math.min(g, evalFadeCurve(u, f.inCurve, f.inShape));
  }
  const rem = winEnd - t;
  if (f.outSec > 0 && rem < f.outSec) {
    const u = Math.max(0, Math.min(1, rem / f.outSec));
    g = Math.min(g, evalFadeCurve(u, f.outCurve, f.outShape));
  }
  return g;
}

export function sliceAudioBuffer(buffer, startSec, endSec) {
  const sr = buffer.sampleRate;
  const ch = Math.max(1, buffer.numberOfChannels);
  const s0 = Math.max(0, Math.min(buffer.length, Math.floor(startSec * sr)));
  const s1 = Math.max(s0 + 1, Math.min(buffer.length, Math.ceil(endSec * sr)));
  const len = s1 - s0;
  const out = new AudioBuffer({ numberOfChannels: ch, length: len, sampleRate: sr });
  for (let c = 0; c < ch; c++) {
    out.getChannelData(c).set(buffer.getChannelData(c).subarray(s0, s1));
  }
  return out;
}

export function applyFadeToBuffer(buffer, fade) {
  if (!buffer || !hasFade(fade)) return buffer;
  const sr = buffer.sampleRate;
  const len = buffer.length;
  const ch = buffer.numberOfChannels;
  const f = clampFadeToSpan(fade, len / sr);
  const inFrames = Math.min(len, Math.round(f.inSec * sr));
  const outFrames = Math.min(len, Math.round(f.outSec * sr));
  const out = new AudioBuffer({ numberOfChannels: ch, length: len, sampleRate: sr });
  for (let c = 0; c < ch; c++) {
    const dst = out.getChannelData(c);
    dst.set(buffer.getChannelData(c));
    if (inFrames > 1) {
      for (let i = 0; i < inFrames; i++) {
        dst[i] *= evalFadeCurve(i / inFrames, f.inCurve, f.inShape);
      }
    }
    if (outFrames > 1) {
      const start = len - outFrames;
      for (let i = 0; i < outFrames; i++) {
        dst[start + i] *= evalFadeCurve((outFrames - 1 - i) / outFrames, f.outCurve, f.outShape);
      }
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2.6.0 变调/变速 (Varispeed) + 跳过开头静音 + 多声道单轨提取内核
// ---------------------------------------------------------------------------
export function clampPitchSt(st) {
  const n = Number(st);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(Math.max(-12, Math.min(12, n)) * 10) / 10;
  return Math.abs(r) < 0.05 ? 0 : r;
}

export function hasPitch(st) {
  return Math.abs(clampPitchSt(st)) >= 0.05;
}

export function varispeedRate(st) {
  const s = clampPitchSt(st);
  return s === 0 ? 1 : Math.pow(2, s / 12);
}

/** 用 OfflineAudioContext 原生高阶重采样器烘焙磁带式变调/变速（保留全部声道）。 */
export async function renderVarispeedBuffer(buffer, pitchSt) {
  const rate = varispeedRate(pitchSt);
  if (!buffer || Math.abs(rate - 1) < 1e-4) return buffer;
  const ch = Math.max(1, buffer.numberOfChannels);
  const sr = buffer.sampleRate;
  const outLen = Math.max(1, Math.min(sr * 600, Math.round(buffer.length / rate)));
  const off = new OfflineAudioContext(ch, outLen, sr);
  const src = off.createBufferSource();
  src.buffer = buffer;
  src.playbackRate.value = rate;
  src.connect(off.destination);
  src.start(0);
  return await off.startRendering();
}

/** 从解码后的多声道 AudioBuffer 提取单声道（用于 FLAC/OGG/M4A 等非 PCM 兜底拆轨）。 */
export function extractChannelFromBuffer(buffer, chIndex) {
  if (!buffer) return null;
  const idx = Math.floor(Number(chIndex));
  if (idx < 0 || idx >= buffer.numberOfChannels) return null;
  const out = new AudioBuffer({ numberOfChannels: 1, length: buffer.length, sampleRate: buffer.sampleRate });
  out.getChannelData(0).set(buffer.getChannelData(idx));
  return out;
}

/** 基于已有波形峰值包络秒算开头静音时长（约 -48 dBFS，留 6ms 前置保护避免削掉起音）。 */
export function detectLeadingSilenceFromPeaks(peaks, duration, thresholdAmp = 0.004) {
  if (!peaks || !peaks.data || !peaks.bins) return 0;
  const ch = Math.max(1, peaks.channels || 1);
  const bps = peaks.binsPerSecond || 320;
  const data = peaks.data;
  const bins = peaks.bins;
  const thr = Math.max(1, Math.round(thresholdAmp * 32767));
  let hit = -1;
  for (let b = 0; b < bins; b++) {
    const base = b * ch * 2;
    let peak = 0;
    for (let c = 0; c < ch; c++) {
      const lo = Math.abs(data[base + c * 2] || 0);
      const hi = Math.abs(data[base + c * 2 + 1] || 0);
      if (lo > peak) peak = lo;
      if (hi > peak) peak = hi;
    }
    if (peak >= thr) { hit = b; break; }
  }
  if (hit <= 0) return 0;
  const sec = Math.max(0, (hit / bps) - 0.006);
  const dur = Number(duration) || (bins / bps);
  if (sec < 0.025 || (dur > 0 && sec >= dur - 0.05)) return 0;
  return Math.round(sec * 1000) / 1000;
}
