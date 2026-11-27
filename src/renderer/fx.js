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

export const FX_DEFAULTS = {
  enabled: false,
  hp: 20,            // Hz，低切（XY 面板的高通模式能一路推到 18 kHz）
  lp: 18000,         // Hz，高切
  bellFreq: 900,     // Hz，中频中心
  bellGain: 0,       // dB，-18..+18
  bellQ: 0.9,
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
  driveMix: 0.5       // 0..1 饱和湿声比例
};

export function clampFx(p) {
  const src = p || {};
  const num = (v, def, lo, hi) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
  };
  return {
    enabled: !!src.enabled,
    hp: num(src.hp, FX_DEFAULTS.hp, 20, 18000),
    lp: num(src.lp, FX_DEFAULTS.lp, 120, 20000),
    bellFreq: num(src.bellFreq, FX_DEFAULTS.bellFreq, 120, 9000),
    bellGain: num(src.bellGain, FX_DEFAULTS.bellGain, -18, 18),
    bellQ: num(src.bellQ, FX_DEFAULTS.bellQ, 0.2, 8),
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
    driveMix: num(src.driveMix, FX_DEFAULTS.driveMix, 0, 1)
  };
}

/** 混响用的脉冲响应：指数衰减噪声 + 一阶低通做高频阻尼，听感比纯噪声自然。 */
function makeImpulse(ctx, seconds, dampHz) {
  const sr = ctx.sampleRate;
  const len = Math.max(1, Math.floor(sr * seconds));
  const buf = ctx.createBuffer(2, len, sr);
  const damp = Math.max(0.02, Math.min(1, (dampHz || 5000) / (sr / 2)));
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let z = 0;
    // 前后两段不同的随机种子，左右声道去相关，声像才不会挤在中间
    let seed = (ch ? 0x9e3779b1 : 0x85ebca6b) >>> 0;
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

/**
 * 建立一条效果链。返回 input/output 两个 GainNode，外部只管两头。
 * update() 是幂等的：实时试听时拖动滑杆会反复调用。
 */
export function createFxChain(ctx, params) {
  const p0 = clampFx(params);

  const input = ctx.createGain();
  const output = ctx.createGain();

  const hp = ctx.createBiquadFilter();
  hp.type = 'highpass';
  hp.frequency.value = p0.hp;
  hp.Q.value = 0.707;

  const lp = ctx.createBiquadFilter();
  lp.type = 'lowpass';
  lp.frequency.value = p0.lp;
  lp.Q.value = 0.707;

  const bell = ctx.createBiquadFilter();
  bell.type = 'peaking';
  bell.frequency.value = p0.bellFreq;
  bell.gain.value = p0.bellGain;
  bell.Q.value = p0.bellQ;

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
  conv.buffer = makeImpulse(ctx, p0.revTime, p0.revDamp);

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

  // 串联主链
  input.connect(hp);
  hp.connect(lp);
  lp.connect(bell);
  bell.connect(comp);

  // 质感：干湿并联后再汇合
  comp.connect(driveDry);
  driveDry.connect(driveOut);
  comp.connect(drivePre);
  drivePre.connect(driveShaper);
  driveShaper.connect(driveWet);
  driveWet.connect(driveOut);

  // 干湿并联（混响 / 延时从 driveOut 之后取信号）
  driveOut.connect(dry);
  dry.connect(output);
  driveOut.connect(conv);
  conv.connect(wet);
  wet.connect(output);
  driveOut.connect(delay);
  delay.connect(delayTone);
  delayTone.connect(delayFb);
  delayFb.connect(delay);
  delay.connect(delayWet);
  delayWet.connect(output);

  let lastDrive = p0.drive;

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
    ramp(hp.frequency, p.hp);
    ramp(lp.frequency, p.lp);
    ramp(bell.frequency, p.bellFreq);
    ramp(bell.gain, p.bellGain);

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
    try { input.disconnect(); } catch { /* ignore */ }
    try { output.disconnect(); } catch { /* ignore */ }
  }

  return {
    input, output, update, dispose, flushImpulse,
    impulseInfo: () => ({ seconds: builtRevTime, damp: builtDamp, pending: !!impulseTimer }),
    nodes: { hp, lp, bell, comp, driveDry, drivePre, driveShaper, driveWet, driveOut, dry, wet, conv, delay, delayTone, delayFb, delayWet }
  };
}

/**
 * 离线跑一遍效果链，返回处理后的 AudioBuffer。
 * 只取前两个声道（SoundBin 的试听和修剪都是立体声语义），多声道素材会在 UI 上提示。
 */
export async function renderOffline(buffer, params) {
  const ch = Math.min(2, buffer.numberOfChannels);
  const off = new OfflineAudioContext(ch, buffer.length, buffer.sampleRate);
  const chain = createFxChain(off, params);

  const src = off.createBufferSource();
  src.buffer = buffer;
  src.connect(chain.input);
  chain.output.connect(off.destination);
  src.start(0);

  return await off.startRendering();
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
