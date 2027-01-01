'use strict';

/* ==========================================================================
   xy-config.js — 配置驱动的正交 XY Control 预设与声学映射模块 (2.1.0)
   
   核心修复与设计：
   1. 正交坐标轴严格统一：X 轴固定为水平方向（Left 0 → Right 1），Y 轴固定为垂直方向（Bottom 0 → Top 1）
   2. 四边中点标注单轴极值（axes），四角标注 X×Y 二维合成听感象限（corners: [TL, TR, BL, BR]）
   3. 声学耦合增强：如「距离 / 空间感」同时在 X（直达声衰减/空气吸收/早反射）与 Y（混响尺度/空间湿声/阻尼）形成真实耦合
   ========================================================================== */

export const XY_MIN_DB = -24;
export const XY_MAX_DB = 6;
export const XY_FILTER_LP = { min: 120, max: 18000 };
export const XY_FILTER_HP = { min: 20, max: 800 };

export const XY_SCENES = {
  room: { mix: 0.18, time: 0.8, damp: 7000 },
  corridor: { mix: 0.32, time: 2.6, damp: 3200 },
  hall: { mix: 0.40, time: 4.2, damp: 2400 },
  church: { mix: 0.45, time: 6.5, damp: 1600 }
};

export function xyClamp01(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
}

export function xyLogNorm(v, min, max) {
  const n = Math.max(min, Math.min(max, Number(v) || min));
  return Math.max(0, Math.min(1, Math.log(n / min) / Math.log(max / min)));
}

export function xyLogVal(t, min, max) {
  return min * Math.pow(max / min, xyClamp01(t));
}

export function xyDbOf(y) {
  return XY_MIN_DB + xyClamp01(y) * (XY_MAX_DB - XY_MIN_DB);
}

export function xyYOfDb(db) {
  const n = Number(db);
  return xyClamp01(((Number.isFinite(n) ? n : 0) - XY_MIN_DB) / (XY_MAX_DB - XY_MIN_DB));
}

export function xyPanOf(x) {
  return xyClamp01(x) * 2 - 1;
}

export function xyFmtHz(hz) {
  const n = Number(hz) || 0;
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + ' kHz';
  return Math.round(n) + ' Hz';
}

export function xyFmtHzShort(hz) {
  const n = Number(hz) || 0;
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
  return String(Math.round(n));
}

export function xyFmtPan(pan) {
  const p = Math.max(-1, Math.min(1, Number(pan) || 0));
  if (Math.abs(p) < 0.02) return '中央';
  return (p < 0 ? '左 ' : '右 ') + Math.round(Math.abs(p) * 100) + '%';
}

function reverbPresetDef(label, extra = {}) {
  return {
    label,
    shortLabel: extra.shortLabel || label,
    tab: 'fx',
    showMode: false,
    ...extra,
    pos: (s) => ({ x: xyClamp01(s.fx.revMix), y: xyLogNorm(s.fx.revTime, 0.15, 8) }),
    apply: (x, y) => ({
      revMix: xyClamp01(x),
      revTime: xyLogVal(y, 0.15, 8),
      revOn: xyClamp01(x) > 0.001
    }),
    readout: (x, y) => [
      `X 干湿 ${Math.round(xyClamp01(x) * 100)}%`,
      `Y 混响 ${Number(xyLogVal(y, 0.15, 8)).toFixed(2)} s`
    ],
    axes: () => ({
      xMin: '干 0%',
      xMax: '湿 100%',
      yMin: '0.15s',
      yMax: '8.0s'
    }),
    // [左上(0,1), 右上(1,1), 左下(0,0), 右下(1,0)]
    corners: () => ['微湿·深尾', '浓密·大厅', '纯干·直达', '饱满·短室']
  };
}

export function createXyPresets(getFilterMode) {
  const filterAxes = () => {
    const mode = typeof getFilterMode === 'function' ? getFilterMode() : 'lp';
    if (mode === 'hp') {
      return {
        mode: 'hp',
        xKey: 'hp', xName: '高通', xRange: XY_FILTER_HP,
        yKey: 'lp', yName: '低通', yRange: XY_FILTER_LP
      };
    }
    return {
      mode: 'lp',
      xKey: 'lp', xName: '低通', xRange: XY_FILTER_LP,
      yKey: 'hp', yName: '高通', yRange: XY_FILTER_HP
    };
  };

  return {
    pan: {
      label: '声像 / 音量',
      shortLabel: '声像',
      tab: 'pan',
      showMode: false,
      pos: (s) => ({ x: xyClamp01(((s.pan || 0) + 1) / 2), y: xyYOfDb(s.gainDb) }),
      apply: () => ({}),
      readout: (x, y) => {
        const db = Math.round(xyDbOf(y) * 10) / 10;
        return [`X 声像 ${xyFmtPan(xyPanOf(x))}`, `Y 音量 ${db > 0 ? '+' : ''}${db.toFixed(1)} dB`];
      },
      axes: () => ({
        xMin: '左 100%',
        xMax: '右 100%',
        yMin: '−24 dB',
        yMax: '+6 dB'
      }),
      corners: () => ['极左·推进', '极右·推进', '极左·衰减', '极右·衰减']
    },

    filter: {
      label: '低通 / 高通',
      shortLabel: '滤波',
      tab: 'fx',
      showMode: true,
      pos: (s) => {
        const a = filterAxes();
        return {
          x: xyLogNorm(s.fx[a.xKey], a.xRange.min, a.xRange.max),
          y: xyLogNorm(s.fx[a.yKey], a.yRange.min, a.yRange.max)
        };
      },
      apply: (x, y) => {
        const a = filterAxes();
        return {
          [a.xKey]: xyLogVal(x, a.xRange.min, a.xRange.max),
          [a.yKey]: xyLogVal(y, a.yRange.min, a.yRange.max)
        };
      },
      readout: (x, y) => {
        const a = filterAxes();
        return [
          `X ${a.xName} ${xyFmtHz(xyLogVal(x, a.xRange.min, a.xRange.max))}`,
          `Y ${a.yName} ${xyFmtHz(xyLogVal(y, a.yRange.min, a.yRange.max))}`
        ];
      },
      axes: () => {
        const a = filterAxes();
        return {
          xMin: `${a.xName} ${xyFmtHzShort(a.xRange.min)}`,
          xMax: `${a.xName} ${xyFmtHzShort(a.xRange.max)}`,
          yMin: `${a.yName} ${xyFmtHzShort(a.yRange.min)}`,
          yMax: `${a.yName} ${xyFmtHzShort(a.yRange.max)}`
        };
      },
      corners: () => {
        const a = filterAxes();
        if (a.mode === 'hp') {
          return ['全频·通透', '清脆·滤低', '暗闷·厚低', '窄带·对讲'];
        }
        return ['窄带·对讲', '清脆·滤低', '暗闷·厚低', '全频·通透'];
      }
    },

    eq: {
      label: 'EQ（频率 / 增减）',
      shortLabel: 'EQ',
      tab: 'fx',
      showMode: false,
      pos: (s) => ({
        x: xyLogNorm(s.fx.bellFreq, 120, 9000),
        y: xyClamp01((s.fx.bellGain + 18) / 36)
      }),
      apply: (x, y) => ({
        bellFreq: xyLogVal(x, 120, 9000),
        bellGain: xyClamp01(y) * 36 - 18,
        enabled: true
      }),
      readout: (x, y) => {
        const db = xyClamp01(y) * 36 - 18;
        return [
          `X 频点 ${xyFmtHz(xyLogVal(x, 120, 9000))}`,
          `Y 增益 ${db > 0 ? '+' : ''}${db.toFixed(1)} dB`
        ];
      },
      axes: () => ({
        xMin: '120 Hz',
        xMax: '9 kHz',
        yMin: '−18 dB',
        yMax: '+18 dB'
      }),
      corners: () => ['低频饱满', '高频增亮', '低频挖除', '高频柔化']
    },

    comp: {
      label: '压缩（阈值 / 比例）',
      shortLabel: '压缩',
      tab: 'fx',
      showMode: false,
      pos: (s) => ({
        x: xyClamp01((s.fx.compThreshold + 60) / 60),
        y: xyLogNorm(s.fx.compRatio, 1, 20)
      }),
      apply: (x, y) => ({
        compThreshold: xyClamp01(x) * 60 - 60,
        compRatio: xyLogVal(y, 1, 20),
        compOn: true,
        enabled: true
      }),
      readout: (x, y) => {
        const thr = Math.round(xyClamp01(x) * 60 - 60);
        const ratio = xyLogVal(y, 1, 20);
        return [`X 阈值 ${thr} dB`, `Y 比例 ${ratio.toFixed(1)}:1`];
      },
      axes: () => ({
        xMin: '−60 dB',
        xMax: '0 dB',
        yMin: '1:1',
        yMax: '20:1'
      }),
      corners: () => ['深压限幅', '峰值微限', '轻柔托底', '动态直通']
    },

    distance: {
      label: '距离 / 空间感',
      shortLabel: '距离',
      tab: 'fx',
      showMode: false,
      pos: (s) => ({
        x: xyClamp01(-(Number(s.gainDb) || 0) / 16.5),
        y: xyLogNorm(s.fx.revTime, 0.28, 6.5)
      }),
      apply: (x, y) => {
        const d = xyClamp01(x);
        const space = xyClamp01(y);
        // 二维真实声学耦合：
        // X（近→远）控制直达声衰减、空气高频吸收与距离湿声比；
        // Y（紧→阔）控制空间混响时长、阻尼与环境反射包络量，即使在近处推高 Y 也能清晰听见空间扩张
        const revMix = xyClamp01(0.44 * d + 0.28 * space - 0.08 * d * space);
        return {
          gainDb: -(15 * d + 1.5 * d * space),
          lp: xyLogVal(1 - d * (0.82 + 0.18 * space), 1600, 18500),
          revMix,
          revTime: xyLogVal(0.15 * d + 0.85 * space, 0.28, 6.5),
          revDamp: Math.round(8800 - 4200 * space - 2000 * d),
          revOn: d > 0.015 || space > 0.015,
          enabled: true
        };
      },
      readout: (x, y) => [
        `X 距离 ${Math.round(xyClamp01(x) * 100)}%`,
        `Y 空间 ${Math.round(xyClamp01(y) * 100)}%`
      ],
      axes: () => ({
        xMin: '近 0%',
        xMax: '远 100%',
        yMin: '紧 0%',
        yMax: '阔 100%'
      }),
      corners: () => ['贴耳·宽阔', '远景·宏大', '贴耳·干紧', '远距·干暗']
    },

    texture: {
      label: '质感（驱动 / 混合）',
      shortLabel: '质感',
      tab: 'fx',
      showMode: false,
      defaults: { driveOn: true, drive: 0.35, driveMix: 0.5, enabled: true },
      pos: (s) => ({ x: xyClamp01(s.fx.drive), y: xyClamp01(s.fx.driveMix) }),
      apply: (x, y) => ({
        drive: xyClamp01(x),
        driveMix: xyClamp01(y),
        driveOn: true,
        enabled: true
      }),
      readout: (x, y) => [
        `X 驱动 ${Math.round(xyClamp01(x) * 100)}%`,
        `Y 混合 ${Math.round(xyClamp01(y) * 100)}%`
      ],
      axes: () => ({
        xMin: '净 0%',
        xMax: '驱 100%',
        yMin: '干 0%',
        yMax: '湿 100%'
      }),
      corners: () => ['温润染色', '狂野失真', '原声直通', '平行激励']
    },

    reverb: reverbPresetDef('混响（量 / 时间）', { shortLabel: '混响' }),
    'scene-room': reverbPresetDef('房间', { scene: XY_SCENES.room }),
    'scene-corridor': reverbPresetDef('走廊', { scene: XY_SCENES.corridor }),
    'scene-hall': reverbPresetDef('大厅', { scene: XY_SCENES.hall }),
    'scene-church': reverbPresetDef('教堂', { scene: XY_SCENES.church }),

    delay: {
      label: '延时（时间 / 反馈）',
      shortLabel: '延时',
      tab: 'fx',
      showMode: false,
      pos: (s) => ({ x: xyLogNorm(s.fx.delayTime, 0.02, 1.2), y: xyClamp01(s.fx.delayFeedback / 0.85) }),
      apply: (x, y, s) => ({
        delayTime: xyLogVal(x, 0.02, 1.2),
        delayFeedback: xyClamp01(y) * 0.85,
        delayMix: s.fx.delayMix > 0.001 ? s.fx.delayMix : 0.25,
        delayOn: true
      }),
      readout: (x, y) => [
        `X 时间 ${Math.round(xyLogVal(x, 0.02, 1.2) * 1000)} ms`,
        `Y 反馈 ${Math.round(xyClamp01(y) * 85)}%`
      ],
      axes: () => ({
        xMin: '20 ms',
        xMax: '1.2 s',
        yMin: '0%',
        yMax: '85%'
      }),
      corners: () => ['梳状共振', '深谷回声', '极短加厚', '清晰单次']
    },

    mod: {
      label: '合唱 / 调制（速率 / 深度）',
      shortLabel: '调制',
      tab: 'fx',
      showMode: false,
      defaults: { modOn: true, modRate: 1.8, modDepth: 0.45, modMix: 0.5, enabled: true },
      pos: (s) => ({ x: xyLogNorm(s.fx.modRate, 0.1, 12), y: xyClamp01(s.fx.modDepth) }),
      apply: (x, y, s) => ({
        modRate: xyLogVal(x, 0.1, 12),
        modDepth: xyClamp01(y),
        modMix: s.fx.modMix > 0.05 ? s.fx.modMix : 0.5,
        modOn: true,
        enabled: true
      }),
      readout: (x, y) => [
        `X 速率 ${xyLogVal(x, 0.1, 12).toFixed(2)} Hz`,
        `Y 深度 ${Math.round(xyClamp01(y) * 100)}%`
      ],
      axes: () => ({ xMin: '0.1 Hz', xMax: '12 Hz', yMin: '浅 0%', yMax: '深 100%' }),
      corners: () => ['深潜飘移', '剧烈颤音', '微光加厚', '轻快颤动']
    },

    ring: {
      label: '环形调制 (Ring Mod)',
      shortLabel: '环调',
      tab: 'fx',
      showMode: false,
      defaults: { ringOn: true, ringFreq: 180, ringMix: 0.55, enabled: true },
      pos: (s) => ({ x: xyLogNorm(s.fx.ringFreq, 20, 2000), y: xyClamp01(s.fx.ringMix) }),
      apply: (x, y) => ({
        ringFreq: xyLogVal(x, 20, 2000),
        ringMix: xyClamp01(y),
        ringOn: xyClamp01(y) > 0.01,
        enabled: true
      }),
      readout: (x, y) => [
        `X 载波 ${xyFmtHz(xyLogVal(x, 20, 2000))}`,
        `Y 混合 ${Math.round(xyClamp01(y) * 100)}%`
      ],
      axes: () => ({ xMin: '20 Hz', xMax: '2 kHz', yMin: '干 0%', yMax: '湿 100%' }),
      corners: () => ['低频颤抖', '机械金属', '纯干原声', '高频泛音']
    },

    lofi: {
      label: '位深破碎 (Bitcrusher) / 声场',
      shortLabel: '位深破碎',
      tab: 'fx',
      showMode: false,
      defaults: { crushOn: true, crushAmt: 0.45, crushMix: 0.65, widthOn: true, width: 1.0, enabled: true },
      pos: (s) => ({ x: xyClamp01(s.fx.crushAmt), y: xyClamp01((s.fx.width ?? 1) / 2) }),
      apply: (x, y, s) => ({
        crushAmt: xyClamp01(x),
        crushMix: s.fx.crushMix > 0.05 ? s.fx.crushMix : 0.65,
        crushOn: xyClamp01(x) > 0.02,
        width: xyClamp01(y) * 2,
        widthOn: Math.abs(xyClamp01(y) * 2 - 1) > 0.03,
        enabled: true
      }),
      readout: (x, y) => [
        `X 破碎 ${Math.round(xyClamp01(x) * 100)}%`,
        `Y 声场 ${Math.round(xyClamp01(y) * 200)}%`
      ],
      axes: () => ({ xMin: '0%', xMax: '100%', yMin: '0% Mono', yMax: '200% Wide' }),
      corners: () => ['纯净超宽', '复古宽场', '纯净单声道', '硬核 8-bit']
    }
  };
}
