import type {
  AdjustParams,
  AiDemoPresetKey,
  CurvePoint,
  HslChannel,
  ImageTelemetrySummary
} from '@shared/types';
import type { BuiltinLutMeta } from '../worker/lut3d';

export type AdaptiveLookKey = AiDemoPresetKey | BuiltinLutMeta['id'];

export interface AdaptiveAdjustStep {
  paramKey: keyof AdjustParams;
  targetKey: string;
  to: number;
}

export interface AdaptiveHslStep {
  hueIdx: number;
  field: keyof HslChannel;
  to: number;
}

export interface AdaptiveGradingPlan {
  title: string;
  lutId: BuiltinLutMeta['id'];
  lutIntensity: number;
  adjust: Partial<AdjustParams>;
  adjustSteps: AdaptiveAdjustStep[];
  hslSteps: AdaptiveHslStep[];
  curveRgb: CurvePoint[];
}

const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const round1 = (v: number): number => Math.round(v * 10) / 10;
const round2 = (v: number): number => Math.round(v * 100) / 100;

/** 从主色 HEX 列表估算原图平均色温倾向（正值偏暖，负值偏冷，约 -60..+60） */
function estimateWarmthBias(dominantColors?: [string, string, string]): number {
  if (!dominantColors) return 0;
  let sum = 0;
  let count = 0;
  for (const hex of dominantColors) {
    const clean = hex.replace('#', '');
    if (clean.length !== 6) continue;
    const r = parseInt(clean.slice(0, 2), 16);
    const b = parseInt(clean.slice(4, 6), 16);
    if (Number.isFinite(r) && Number.isFinite(b)) {
      sum += (r - b) * 0.45;
      count++;
    }
  }
  return count > 0 ? clamp(sum / count, -60, 60) : 0;
}

/**
 * 基于原图遥测（亮度分位数、高光/暗部裁切率、主色调冷暖）生成自适应调色方案：
 * 1) 高光硬保护：只要画面存在亮天空/云层（p95 >= 178），严禁为了提亮暗部而硬加 exposure，
 *    改用 shadows 拉开暗部并压 highlights 保云层细节；
 * 2) 风格定调：搭配 33³ 光学级 3D LUT，强度控制在克制区间（36%~56%）；
 * 3) 精调收尾：低幅度的肤色保护 HSL 与平滑胶片曲线，杜绝盲套叠爆与过曝。
 */
export function buildAdaptiveGradingPlan(
  look: AdaptiveLookKey,
  telemetry: ImageTelemetrySummary | null
): AdaptiveGradingPlan {
  const p05 = telemetry?.lumaPercentiles.p05 ?? 22;
  const p50 = telemetry?.lumaPercentiles.p50 ?? 124;
  const p75 = telemetry?.lumaPercentiles.p75 ?? 168;
  const p95 = telemetry?.lumaPercentiles.p95 ?? 215;
  const hiClip = telemetry?.highlightClipRatio ?? 0.008;
  const shClip = telemetry?.shadowClipRatio ?? 0.02;
  const warmthBias = estimateWarmthBias(telemetry?.dominantColors);
  const dynamicSpan = p95 - p05;
  const hasBrightSky = p95 >= 178 || p75 >= 158;

  // 1. 客观基底纠偏（优先保高光，暗部靠 shadows 拉开而非全局爆 exposure）
  let exposure = 0;
  let highlights = 0;
  let shadows = 0;
  let contrast = 0;
  let temperature = 0;
  let saturation = 0;

  if (hiClip > 0.04 || p95 > 242) {
    highlights = -Math.round(clamp(18 + hiClip * 160, 18, 36));
    exposure = -round2(clamp((p50 - 125) * 0.004, 0.06, 0.2));
  } else if (hiClip > 0.01 || p95 >= 215) {
    highlights = -16;
  } else if (hasBrightSky) {
    // 阴天海边/大面积亮云场景：轻压高光保留云层纹理，不拉爆天空
    highlights = -12;
  }

  if (shClip > 0.06 || p05 < 12) {
    shadows = Math.round(clamp(14 + shClip * 120, 14, 28));
    // 只有高光很安全（没有亮天空）时才允许轻微补曝光
    if (p50 < 96 && !hasBrightSky) {
      exposure += round2(clamp((100 - p50) * 0.0035, 0.04, 0.14));
    }
  } else if (p50 < 104) {
    shadows = Math.round(clamp((108 - p50) * 0.45, 8, 22));
    if (!hasBrightSky && p50 < 92) {
      exposure += round2(clamp((96 - p50) * 0.003, 0.04, 0.1));
    }
  } else if (p50 > 152 && exposure === 0) {
    exposure = -round2(clamp((p50 - 148) * 0.004, 0.05, 0.15));
  }

  // 动态范围偏平才补少量对比度（3D LUT 本身已带线性对比，避免叠加过猛）
  if (dynamicSpan < 140) {
    contrast = Math.round(clamp((148 - dynamicSpan) * 0.14, 4, 9));
  } else if (dynamicSpan > 210) {
    contrast = -4;
  } else {
    contrast = 2;
  }

  const lutDamp = dynamicSpan > 200 ? -6 : dynamicSpan < 140 ? 4 : 0;

  // 2. 按风格目标叠加克制定调
  let title = 'AI · 智能通透';
  let lutId: BuiltinLutMeta['id'] = 'clear';
  let lutIntensity = clamp(46 + lutDamp, 36, 54);
  let hslSteps: AdaptiveHslStep[] = [];
  let curveRgb: CurvePoint[] = [
    { x: 0, y: 0 },
    { x: 64, y: 62 },
    { x: 192, y: 192 },
    { x: 255, y: 255 }
  ];

  switch (look) {
    case 'clear': {
      title = 'AI · 智能通透';
      lutId = 'clear';
      lutIntensity = clamp(46 + lutDamp, 36, 54);
      // 通透核心：拉清暗部 + 压稳高光保云层 + 轻微蓝青润色，严控 exposure 防过曝
      exposure = round2(clamp(exposure, -0.18, hasBrightSky ? 0.0 : 0.06));
      highlights = clamp(highlights - 4, -36, 0);
      shadows = clamp(shadows + 6, 0, 28);
      contrast = clamp(contrast + 2, -4, 9);
      saturation = 4;
      hslSteps = [
        { hueIdx: 5, field: 's', to: 8 },
        { hueIdx: 5, field: 'l', to: -5 }
      ];
      curveRgb = [
        { x: 0, y: 0 },
        { x: 64, y: 62 },
        { x: 192, y: 191 },
        { x: 255, y: 255 }
      ];
      break;
    }

    case 'film': {
      title = 'AI · 胶片定调';
      lutId = 'film';
      lutIntensity = clamp(50 + lutDamp, 38, 58);
      temperature = warmthBias > 18 ? 2 : warmthBias < -12 ? 8 : 5;
      highlights = clamp(highlights - 6, -38, 6);
      shadows = clamp(shadows + 6, -8, 30);
      hslSteps = [
        { hueIdx: 3, field: 's', to: -8 },
        { hueIdx: 5, field: 'l', to: -5 }
      ];
      curveRgb = [
        { x: 0, y: 4 },
        { x: 64, y: 62 },
        { x: 192, y: 192 },
        { x: 255, y: 252 }
      ];
      break;
    }

    case 'portrait': {
      title = 'AI · 质感人像';
      lutId = 'film';
      lutIntensity = clamp(38 + lutDamp, 30, 46);
      exposure = round2(clamp(exposure, -0.18, hasBrightSky ? 0.0 : 0.06));
      contrast = clamp(contrast - 3, -8, 6);
      highlights = clamp(highlights - 10, -40, 4);
      shadows = clamp(shadows + 10, 0, 32);
      temperature = warmthBias > 22 ? -2 : warmthBias < -14 ? 6 : 2;
      hslSteps = [
        { hueIdx: 1, field: 's', to: -6 },
        { hueIdx: 1, field: 'l', to: 5 },
        { hueIdx: 0, field: 's', to: 4 }
      ];
      curveRgb = [
        { x: 0, y: 3 },
        { x: 72, y: 74 },
        { x: 190, y: 190 },
        { x: 255, y: 253 }
      ];
      break;
    }

    case 'cinema': {
      title = 'AI · 暮光电影';
      lutId = 'cinema';
      lutIntensity = clamp(50 + lutDamp, 38, 58);
      exposure = round2(clamp(exposure, -0.2, hasBrightSky ? 0.0 : 0.08));
      contrast = clamp(contrast + 3, -4, 12);
      highlights = clamp(highlights - 10, -40, 4);
      shadows = clamp(shadows + 8, -8, 30);
      temperature = warmthBias > 20 ? 1 : 5;
      saturation = 3;
      hslSteps = [
        { hueIdx: 1, field: 'l', to: 4 },
        { hueIdx: 4, field: 'h', to: -6 },
        { hueIdx: 5, field: 'l', to: -6 }
      ];
      curveRgb = [
        { x: 0, y: 4 },
        { x: 64, y: 60 },
        { x: 192, y: 193 },
        { x: 255, y: 252 }
      ];
      break;
    }

    case 'japanese': {
      title = 'AI · 日系空气';
      lutId = 'japanese';
      lutIntensity = clamp(48 + lutDamp, 36, 56);
      contrast = clamp(contrast - 4, -10, 6);
      exposure = round2(clamp(exposure + (hasBrightSky ? 0.0 : 0.05), -0.2, 0.12));
      temperature = warmthBias > 12 ? -6 : -3;
      hslSteps = [
        { hueIdx: 3, field: 's', to: -10 },
        { hueIdx: 5, field: 'l', to: 3 }
      ];
      curveRgb = [
        { x: 0, y: 4 },
        { x: 72, y: 75 },
        { x: 192, y: 193 },
        { x: 255, y: 255 }
      ];
      break;
    }

    case 'warm_sun': {
      title = 'AI · 黄金暖阳';
      lutId = 'warm_sun';
      lutIntensity = clamp(46 + lutDamp, 36, 54);
      temperature = warmthBias > 22 ? 2 : 7;
      highlights = clamp(highlights - 8, -36, 4);
      hslSteps = [{ hueIdx: 2, field: 's', to: -5 }];
      break;
    }

    case 'cool_night': {
      title = 'AI · 蓝调冷夜';
      lutId = 'cool_night';
      lutIntensity = clamp(48 + lutDamp, 36, 56);
      temperature = warmthBias < -18 ? -2 : -7;
      highlights = clamp(highlights - 12, -40, 4);
      hslSteps = [{ hueIdx: 5, field: 's', to: 6 }];
      break;
    }

    case 'mono': {
      title = 'AI · 银盐黑白';
      lutId = 'mono';
      lutIntensity = clamp(66 + lutDamp, 54, 76);
      contrast = clamp(contrast + 5, 0, 14);
      hslSteps = [];
      curveRgb = [
        { x: 0, y: 2 },
        { x: 60, y: 56 },
        { x: 196, y: 199 },
        { x: 255, y: 254 }
      ];
      break;
    }
  }

  const adjust: Partial<AdjustParams> = {
    brightness: 0,
    exposure: round2(clamp(exposure, -0.3, 0.25)),
    contrast: Math.round(clamp(contrast, -12, 14)),
    highlights: Math.round(clamp(highlights, -42, 10)),
    shadows: Math.round(clamp(shadows, -12, 34)),
    temperature: Math.round(clamp(temperature, -12, 12)),
    saturation: Math.round(clamp(saturation, -12, 12)),
    gamma: 1
  };

  const candidateKeys: Array<keyof AdjustParams> = [
    'highlights',
    'shadows',
    'exposure',
    'contrast',
    'temperature',
    'saturation'
  ];
  const adjustSteps: AdaptiveAdjustStep[] = [];
  for (const key of candidateKeys) {
    const val = adjust[key];
    if (typeof val === 'number' && Math.abs(val) >= (key === 'exposure' ? 0.04 : 2)) {
      adjustSteps.push({
        paramKey: key,
        targetKey: `slider:adjust.${key}`,
        to: key === 'exposure' ? round2(val) : round1(val)
      });
    }
  }
  if (adjustSteps.length === 0) {
    adjustSteps.push(
      { paramKey: 'highlights', targetKey: 'slider:adjust.highlights', to: -8 },
      { paramKey: 'shadows', targetKey: 'slider:adjust.shadows', to: 8 }
    );
  }

  return {
    title,
    lutId,
    lutIntensity,
    adjust,
    adjustSteps,
    hslSteps,
    curveRgb
  };
}
