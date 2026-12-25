import type { FrameBuffer } from './pipelineCache';

export interface ParsedCubeLut {
  title: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  /** RGB interleaved floats in [0..1], ordered by B-major -> G -> R (Adobe .cube spec) */
  table: Float32Array;
}

export interface BuiltinLutMeta {
  id: 'clear' | 'film' | 'japanese' | 'cinema' | 'warm_sun' | 'cool_night' | 'mono';
  label: string;
  swatch: [string, string];
}

export const BUILTIN_LUTS: readonly BuiltinLutMeta[] = [
  { id: 'clear', label: '通透', swatch: ['#6faee8', '#eef6ff'] },
  { id: 'film', label: '胶片', swatch: ['#d8a982', '#4c5e6b'] },
  { id: 'japanese', label: '日系', swatch: ['#9ec8d8', '#f5eee4'] },
  { id: 'cinema', label: '电影', swatch: ['#245f70', '#d9965b'] },
  { id: 'warm_sun', label: '暖阳', swatch: ['#e8aa63', '#fbf0dc'] },
  { id: 'cool_night', label: '冷夜', swatch: ['#27416b', '#8eb4de'] },
  { id: 'mono', label: '黑白', swatch: ['#232730', '#e1e5ec'] }
] as const;

const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);
const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v);

/**
 * 解析标准 Adobe .cube 3D LUT 文件（兼容 17³ / 33³ / 65³）
 * 规范顺序：R 变化最快，其次 G，最后 B：idx = ((bi * N + gi) * N + ri) * 3
 */
export function parseCubeLut(text: string): ParsedCubeLut {
  const lines = text.split(/\r?\n/);
  let title = '自定义滤镜';
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const values: number[] = [];

  for (const raw of lines) {
    const hashIdx = raw.indexOf('#');
    const line = (hashIdx >= 0 ? raw.slice(0, hashIdx) : raw).trim();
    if (!line) continue;

    if (line.startsWith('TITLE')) {
      const m = line.match(/^TITLE\s+"?([^"]+)"?$/i);
      if (m?.[1]) title = m[1].trim();
      continue;
    }
    if (line.startsWith('LUT_3D_SIZE')) {
      const parts = line.split(/\s+/);
      size = parseInt(parts[1] || '0', 10);
      continue;
    }
    if (line.startsWith('LUT_1D_SIZE')) {
      throw new Error('暂不支持 1D LUT，请导入标准 3D .cube 文件');
    }
    if (line.startsWith('DOMAIN_MIN')) {
      const parts = line.split(/\s+/).slice(1).map(Number);
      if (parts.length === 3 && parts.every(Number.isFinite)) {
        domainMin = [parts[0], parts[1], parts[2]];
      }
      continue;
    }
    if (line.startsWith('DOMAIN_MAX')) {
      const parts = line.split(/\s+/).slice(1).map(Number);
      if (parts.length === 3 && parts.every(Number.isFinite)) {
        domainMax = [parts[0], parts[1], parts[2]];
      }
      continue;
    }

    const parts = line.split(/\s+/);
    if (parts.length >= 3) {
      const r = Number(parts[0]);
      const g = Number(parts[1]);
      const b = Number(parts[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        values.push(clamp01(r), clamp01(g), clamp01(b));
      }
    }
  }

  if (size < 2 || size > 65) {
    throw new Error(`无效的 LUT_3D_SIZE：${size}（需为 2~65）`);
  }
  const expected = size * size * size * 3;
  if (values.length < expected) {
    throw new Error(
      `.cube 数据点不足：预期 ${size * size * size} 项，实际 ${Math.floor(values.length / 3)} 项`
    );
  }

  return {
    title,
    size,
    domainMin,
    domainMax,
    table: Float32Array.from(values.slice(0, expected))
  };
}

/**
 * 标准 3D LUT 四面体插值（Tetrahedral Interpolation）
 * 相比三线性插值，能精确保持灰轴单调与高饱和斜线过渡无色带，单帧 1600px 耗时约 2~4ms。
 */
export function applyLut3DTetrahedral(
  frame: FrameBuffer,
  lut: ParsedCubeLut,
  intensity0to100 = 100
): FrameBuffer {
  const mix = clamp01((intensity0to100 ?? 100) / 100);
  if (mix <= 1e-4) {
    return {
      width: frame.width,
      height: frame.height,
      rgba: new Uint8ClampedArray(frame.rgba)
    };
  }

  const src = frame.rgba;
  const out = new Uint8ClampedArray(src.length);
  const N = lut.size;
  const N2 = N * N;
  const maxIdx = N - 1;
  const tbl = lut.table;
  const [minR, minG, minB] = lut.domainMin;
  const invSpanR = 1 / Math.max(1e-6, lut.domainMax[0] - minR);
  const invSpanG = 1 / Math.max(1e-6, lut.domainMax[1] - minG);
  const invSpanB = 1 / Math.max(1e-6, lut.domainMax[2] - minB);
  const inv255 = 1 / 255;
  const invMix = 1 - mix;

  for (let i = 0; i < src.length; i += 4) {
    const sr = src[i];
    const sg = src[i + 1];
    const sb = src[i + 2];

    const nr = clamp01((sr * inv255 - minR) * invSpanR) * maxIdx;
    const ng = clamp01((sg * inv255 - minG) * invSpanG) * maxIdx;
    const nb = clamp01((sb * inv255 - minB) * invSpanB) * maxIdx;

    const r0 = Math.min(maxIdx, nr | 0);
    const g0 = Math.min(maxIdx, ng | 0);
    const b0 = Math.min(maxIdx, nb | 0);
    const r1 = r0 < maxIdx ? r0 + 1 : maxIdx;
    const g1 = g0 < maxIdx ? g0 + 1 : maxIdx;
    const b1 = b0 < maxIdx ? b0 + 1 : maxIdx;

    const fr = nr - r0;
    const fg = ng - g0;
    const fb = nb - b0;

    const i000 = (b0 * N2 + g0 * N + r0) * 3;
    const i111 = (b1 * N2 + g1 * N + r1) * 3;

    let o0: number;
    let o1: number;
    let o2: number;
    let w0: number;
    let w1: number;
    let w2: number;
    let w3: number;

    if (fr >= fg) {
      if (fg >= fb) {
        o0 = (b0 * N2 + g0 * N + r1) * 3;
        o1 = (b0 * N2 + g1 * N + r1) * 3;
        o2 = i111;
        w0 = 1 - fr;
        w1 = fr - fg;
        w2 = fg - fb;
        w3 = fb;
      } else if (fr >= fb) {
        o0 = (b0 * N2 + g0 * N + r1) * 3;
        o1 = (b1 * N2 + g0 * N + r1) * 3;
        o2 = i111;
        w0 = 1 - fr;
        w1 = fr - fb;
        w2 = fb - fg;
        w3 = fg;
      } else {
        o0 = (b1 * N2 + g0 * N + r0) * 3;
        o1 = (b1 * N2 + g0 * N + r1) * 3;
        o2 = i111;
        w0 = 1 - fb;
        w1 = fb - fr;
        w2 = fr - fg;
        w3 = fg;
      }
    } else {
      if (fb >= fg) {
        o0 = (b1 * N2 + g0 * N + r0) * 3;
        o1 = (b1 * N2 + g1 * N + r0) * 3;
        o2 = i111;
        w0 = 1 - fb;
        w1 = fb - fg;
        w2 = fg - fr;
        w3 = fr;
      } else if (fb >= fr) {
        o0 = (b0 * N2 + g1 * N + r0) * 3;
        o1 = (b1 * N2 + g1 * N + r0) * 3;
        o2 = i111;
        w0 = 1 - fg;
        w1 = fg - fb;
        w2 = fb - fr;
        w3 = fr;
      } else {
        o0 = (b0 * N2 + g1 * N + r0) * 3;
        o1 = (b0 * N2 + g1 * N + r1) * 3;
        o2 = i111;
        w0 = 1 - fg;
        w1 = fg - fr;
        w2 = fr - fb;
        w3 = fb;
      }
    }

    const tr = (tbl[i000] * w0 + tbl[o0] * w1 + tbl[o1] * w2 + tbl[o2] * w3) * 255;
    const tg = (tbl[i000 + 1] * w0 + tbl[o0 + 1] * w1 + tbl[o1 + 1] * w2 + tbl[o2 + 1] * w3) * 255;
    const tb = (tbl[i000 + 2] * w0 + tbl[o0 + 2] * w1 + tbl[o1 + 2] * w2 + tbl[o2 + 2] * w3) * 255;

    out[i] = clamp255(Math.round(sr * invMix + tr * mix));
    out[i + 1] = clamp255(Math.round(sg * invMix + tg * mix));
    out[i + 2] = clamp255(Math.round(sb * invMix + tb * mix));
    out[i + 3] = src[i + 3];
  }

  return { width: frame.width, height: frame.height, rgba: out };
}

/* ------------------------------------------------------------------ */
/* 内置 7 套 33×33×33 光学级 3D LUT（线性光色调映射 + 肤色保护 + 分区润色） */
/* ------------------------------------------------------------------ */

const builtinCache = new Map<string, ParsedCubeLut>();
const customCache = new Map<string, ParsedCubeLut>();

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const v = clamp01(c);
  return v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
}

function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 1e-6) {
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) * 60;
    else if (max === g) h = ((b - r) / d + 2) * 60;
    else h = ((r - g) / d + 4) * 60;
  }
  const s = max > 1e-6 ? d / max : 0;
  return [h, s, max];
}

function hsvToRgb(h: number, s: number, v: number): [number, number, number] {
  const hn = ((h % 360) + 360) % 360;
  const c = v * s;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = v - c;
  let r = 0;
  let g = 0;
  let b = 0;
  if (hn < 60) {
    r = c;
    g = x;
  } else if (hn < 120) {
    r = x;
    g = c;
  } else if (hn < 180) {
    g = c;
    b = x;
  } else if (hn < 240) {
    g = x;
    b = c;
  } else if (hn < 300) {
    r = x;
    b = c;
  } else {
    r = c;
    b = x;
  }
  return [clamp01(r + m), clamp01(g + m), clamp01(b + m)];
}

/** 环状色相高斯权重（单位：度） */
function hueWeight(h: number, center: number, sigma: number): number {
  let d = Math.abs(h - center);
  if (d > 180) d = 360 - d;
  return Math.exp(-(d * d) / (2 * sigma * sigma));
}

/** 肤色保护权重（集中在 16°~42° 中高明度低中饱和区域） */
function skinMask(h: number, s: number, v: number): number {
  const hw = hueWeight(h, 27, 16);
  const sw = s > 0.08 && s < 0.72 ? Math.sin(((s - 0.08) / 0.64) * Math.PI) : 0;
  const vw = v > 0.18 && v < 0.96 ? 1 : 0;
  return clamp01(hw * sw * vw);
}

/** 胶片级线性光对比与高光柔和滚降（避免死白与断层） */
function filmicToneChannel(x: number, contrast: number, toeLift: number, shoulderSoft: number): number {
  // 以 18% 灰（0.18）为支点做线性对比
  const pivoted = Math.max(0, 0.18 * Math.pow(Math.max(1e-6, x) / 0.18, contrast));
  // 柔和肩部滚降，保证高光平滑过渡到 1.0
  const rolled =
    shoulderSoft > 0
      ? (pivoted * (1 + shoulderSoft * 0.35)) / (1 + pivoted * shoulderSoft * 0.35)
      : pivoted;
  // 极克制暗部脚部（仅在暗部起作用，不把全图蒙灰）
  const lifted = rolled + toeLift * Math.pow(1 - clamp01(rolled), 3.2);
  return clamp01(lifted);
}

/** 保持纯黑与纯白干净的三分区润色（阴影 / 中间调 / 高光权重在 0 和 1 处平滑归零） */
function splitToneBalanced(
  r: number,
  g: number,
  b: number,
  shTint: [number, number, number],
  midTint: [number, number, number],
  hiTint: [number, number, number]
): [number, number, number] {
  const y = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  // 阴影权重：在 y≈0.18 达峰，y=0 与 y>0.55 平滑归零
  const wSh = Math.pow(clamp01(1 - y * 1.8), 1.6) * Math.pow(clamp01(y * 7.5), 0.7);
  // 中间调权重：钟形曲线，中心 y=0.5
  const wMid = 4 * y * (1 - y);
  // 高光权重：在 y≈0.76 达峰，y=1 处归零以防纯白偏色
  const wHi = Math.pow(clamp01((y - 0.35) / 0.65), 1.5) * Math.pow(clamp01((1 - y) * 5.2), 0.8);

  return [
    clamp01(r + shTint[0] * wSh + midTint[0] * wMid + hiTint[0] * wHi),
    clamp01(g + shTint[1] * wSh + midTint[1] * wMid + hiTint[1] * wHi),
    clamp01(b + shTint[2] * wSh + midTint[2] * wMid + hiTint[2] * wHi)
  ];
}

/** 自然饱和度（Vibrance）：优先提升低饱和区域，并对肤色自动减半 */
function applyVibrance(
  r: number,
  g: number,
  b: number,
  amount: number,
  skinProtect = 0.65
): [number, number, number] {
  const [h, s, v] = rgbToHsv(r, g, b);
  const skin = skinMask(h, s, v);
  const factor = amount * (1 - s * 0.65) * (1 - skin * skinProtect);
  const ns = clamp01(s * (1 + factor));
  return hsvToRgb(h, ns, v);
}

function buildCalibratedLut(
  id: BuiltinLutMeta['id'],
  title: string,
  fn: (r: number, g: number, b: number) => [number, number, number]
): ParsedCubeLut {
  const N = 33;
  const table = new Float32Array(N * N * N * 3);
  let ptr = 0;
  for (let bi = 0; bi < N; bi++) {
    const b = bi / (N - 1);
    for (let gi = 0; gi < N; gi++) {
      const g = gi / (N - 1);
      for (let ri = 0; ri < N; ri++) {
        const r = ri / (N - 1);
        const [or, og, ob] = fn(r, g, b);
        table[ptr++] = clamp01(or);
        table[ptr++] = clamp01(og);
        table[ptr++] = clamp01(ob);
      }
    }
  }
  return {
    title,
    size: N,
    domainMin: [0, 0, 0],
    domainMax: [1, 1, 1],
    table
  };
}

export function getBuiltinLut(id: string): ParsedCubeLut | null {
  const cached = builtinCache.get(id);
  if (cached) return cached;

  let lut: ParsedCubeLut | null = null;
  switch (id) {
    case 'clear':
      // 通透：线性光柔和反差 + 强高光肩部保护（不拉爆天空）+ 蓝青微润 + 肤色零偏色
      lut = buildCalibratedLut('clear', '通透', (r, g, b) => {
        let lr = filmicToneChannel(srgbToLinear(r), 1.035, 0.0, 0.28);
        let lg = filmicToneChannel(srgbToLinear(g), 1.035, 0.0, 0.28);
        let lb = filmicToneChannel(srgbToLinear(b), 1.035, 0.0, 0.28);
        let sr = linearToSrgb(lr);
        let sg = linearToSrgb(lg);
        let sb = linearToSrgb(lb);
        [sr, sg, sb] = applyVibrance(sr, sg, sb, 0.14, 0.72);
        const [h, s, v] = rgbToHsv(sr, sg, sb);
        const blueW = hueWeight(h, 212, 26);
        const greenW = hueWeight(h, 118, 28);
        const nh = h - blueW * 3.5;
        const ns = clamp01(s * (1 + blueW * 0.07 + greenW * 0.04));
        const nv = clamp01(v * (1 - blueW * 0.025));
        return hsvToRgb(nh, ns, nv);
      });
      break;

    case 'film':
      // 胶片（Portra 400 质感）：极克制暗部脚部 + 暖象牙高光 + 橄榄绿微移 + 温润肤色
      lut = buildCalibratedLut('film', '胶片', (r, g, b) => {
        const lr = filmicToneChannel(srgbToLinear(r), 1.04, 0.008, 0.28);
        const lg = filmicToneChannel(srgbToLinear(g), 1.04, 0.009, 0.28);
        const lb = filmicToneChannel(srgbToLinear(b), 1.03, 0.011, 0.28);
        let sr = linearToSrgb(lr);
        let sg = linearToSrgb(lg);
        let sb = linearToSrgb(lb);

        // 分色微调：植被绿向柔和橄榄偏移、高饱和红略柔化、肤色保持温润
        const [h, s, v] = rgbToHsv(sr, sg, sb);
        const greenW = hueWeight(h, 115, 32);
        const yellowW = hueWeight(h, 58, 20);
        const blueW = hueWeight(h, 215, 30);
        const skin = skinMask(h, s, v);
        const nh = h - greenW * 9 - yellowW * 4 - blueW * 6 + skin * 1.5;
        const ns = clamp01(s * (1 - greenW * 0.14 - blueW * 0.08 - 0.04 + skin * 0.03));
        const nv = clamp01(v * (1 + skin * 0.025 - blueW * 0.02));
        [sr, sg, sb] = hsvToRgb(nh, ns, nv);

        return splitToneBalanced(
          sr,
          sg,
          sb,
          [-0.008, 0.005, 0.011],
          [0.006, 0.002, -0.006],
          [0.018, 0.008, -0.015]
        );
      });
      break;

    case 'japanese':
      // 日系（Classic Air 空气感）：明亮轻盈中灰 + 清淡青影 + 低饱和绿黄 + 干净白位
      lut = buildCalibratedLut('japanese', '日系', (r, g, b) => {
        const lr = filmicToneChannel(srgbToLinear(r) * 1.04, 0.96, 0.006, 0.24);
        const lg = filmicToneChannel(srgbToLinear(g) * 1.04, 0.96, 0.007, 0.24);
        const lb = filmicToneChannel(srgbToLinear(b) * 1.04, 0.96, 0.009, 0.24);
        let sr = linearToSrgb(lr);
        let sg = linearToSrgb(lg);
        let sb = linearToSrgb(lb);

        const [h, s, v] = rgbToHsv(sr, sg, sb);
        const greenW = hueWeight(h, 122, 34);
        const yellowW = hueWeight(h, 55, 22);
        const blueW = hueWeight(h, 210, 32);
        const skin = skinMask(h, s, v);
        const nh = h + greenW * 6 - blueW * 8;
        const ns = clamp01(s * (1 - 0.13 - greenW * 0.12 - yellowW * 0.14 + skin * 0.04));
        const nv = clamp01(v * (1 + skin * 0.03 + blueW * 0.02));
        [sr, sg, sb] = hsvToRgb(nh, ns, nv);

        return splitToneBalanced(
          sr,
          sg,
          sb,
          [-0.012, 0.006, 0.018],
          [-0.002, 0.003, 0.005],
          [0.008, 0.004, -0.004]
        );
      });
      break;

    case 'cinema':
      // 电影（Kodak 2383 灵感 Teal & Orange）：精准按色相分离冷青与暖琥珀，纯白零偏色
      lut = buildCalibratedLut('cinema', '电影', (r, g, b) => {
        const lr = filmicToneChannel(srgbToLinear(r), 1.11, 0.005, 0.34);
        const lg = filmicToneChannel(srgbToLinear(g), 1.11, 0.006, 0.34);
        const lb = filmicToneChannel(srgbToLinear(b), 1.11, 0.007, 0.34);
        let sr = linearToSrgb(lr);
        let sg = linearToSrgb(lg);
        let sb = linearToSrgb(lb);

        const [h, s, v] = rgbToHsv(sr, sg, sb);
        const blueW = hueWeight(h, 218, 34);
        const cyanW = hueWeight(h, 182, 26);
        const greenW = hueWeight(h, 118, 28);
        const warmW = hueWeight(h, 30, 26);
        const skin = skinMask(h, s, v);

        // 蓝偏电影青、绿向深青橄榄压暗、暖色/肤色保持干净琥珀金
        const nh = h - blueW * 14 - greenW * 12 + warmW * 2;
        const ns = clamp01(s * (1 + blueW * 0.06 + cyanW * 0.05 - greenW * 0.18 + warmW * 0.05 - skin * 0.03));
        const nv = clamp01(v * (1 - blueW * 0.04 - greenW * 0.05 + skin * 0.02));
        [sr, sg, sb] = hsvToRgb(nh, ns, nv);

        return splitToneBalanced(
          sr,
          sg,
          sb,
          [-0.018, 0.004, 0.020],
          [0.005, 0.001, -0.006],
          [0.020, 0.008, -0.016]
        );
      });
      break;

    case 'warm_sun':
      // 暖阳（黄金时刻）：柔金中亮部 + 阴影留冷暖对比，避免整图糊黄
      lut = buildCalibratedLut('warm_sun', '暖阳', (r, g, b) => {
        const lr = filmicToneChannel(srgbToLinear(r) * 1.02, 1.04, 0.005, 0.26);
        const lg = filmicToneChannel(srgbToLinear(g) * 1.01, 1.04, 0.005, 0.26);
        const lb = filmicToneChannel(srgbToLinear(b) * 0.99, 1.04, 0.006, 0.26);
        let sr = linearToSrgb(lr);
        let sg = linearToSrgb(lg);
        let sb = linearToSrgb(lb);

        [sr, sg, sb] = applyVibrance(sr, sg, sb, 0.1, 0.7);
        const [h, s, v] = rgbToHsv(sr, sg, sb);
        const greenW = hueWeight(h, 112, 30);
        const nh = h - greenW * 10;
        const ns = clamp01(s * (1 - greenW * 0.08));
        [sr, sg, sb] = hsvToRgb(nh, ns, v);

        return splitToneBalanced(
          sr,
          sg,
          sb,
          [-0.004, 0.0, 0.008],
          [0.014, 0.005, -0.015],
          [0.024, 0.011, -0.020]
        );
      });
      break;

    case 'cool_night':
      // 冷夜（蓝调时刻）：清冽午夜蓝阴影 + 保留暖光灯源的琥珀高光对比
      lut = buildCalibratedLut('cool_night', '冷夜', (r, g, b) => {
        const lr = filmicToneChannel(srgbToLinear(r) * 0.96, 1.09, 0.004, 0.22);
        const lg = filmicToneChannel(srgbToLinear(g) * 0.98, 1.09, 0.005, 0.22);
        const lb = filmicToneChannel(srgbToLinear(b) * 1.02, 1.08, 0.007, 0.22);
        let sr = linearToSrgb(lr);
        let sg = linearToSrgb(lg);
        let sb = linearToSrgb(lb);

        const [h, s, v] = rgbToHsv(sr, sg, sb);
        const blueW = hueWeight(h, 220, 36);
        const warmLightW = hueWeight(h, 34, 28) * clamp01((v - 0.45) * 2.2);
        const nh = h - blueW * 6;
        const ns = clamp01(s * (1 - 0.06 + blueW * 0.09 + warmLightW * 0.14));
        const nv = clamp01(v * (1 + warmLightW * 0.05));
        [sr, sg, sb] = hsvToRgb(nh, ns, nv);

        return splitToneBalanced(
          sr,
          sg,
          sb,
          [-0.018, 0.002, 0.026],
          [-0.008, 0.0, 0.010],
          [0.010, 0.005, -0.006]
        );
      });
      break;

    case 'mono':
      // 黑白（Ilford HP5 银盐质感）：肤色友好泛色混合 + 压暗蓝天出云层 + 经典银盐肩脚曲线
      lut = buildCalibratedLut('mono', '黑白', (r, g, b) => {
        const lr = srgbToLinear(r);
        const lg = srgbToLinear(g);
        const lb = srgbToLinear(b);
        const yLin = clamp01(0.32 * lr + 0.56 * lg + 0.12 * lb);
        const toned = filmicToneChannel(yLin, 1.16, 0.006, 0.28);
        const c = linearToSrgb(toned);
        // 极克制硒调微冷黑灰，纯白纯黑保持干净
        const mid = 4 * c * (1 - c);
        return [clamp01(c - mid * 0.004), c, clamp01(c + mid * 0.006)];
      });
      break;

    default:
      return null;
  }

  builtinCache.set(id, lut);
  return lut;
}

export function resolveLutForStyle(lutId?: string, customCubeText?: string): ParsedCubeLut | null {
  if (customCubeText && customCubeText.trim().length > 0) {
    const key = `${lutId || 'custom'}:${customCubeText.length}:${customCubeText.slice(0, 64)}`;
    let parsed = customCache.get(key);
    if (!parsed) {
      try {
        parsed = parseCubeLut(customCubeText);
        if (customCache.size > 16) customCache.clear();
        customCache.set(key, parsed);
      } catch {
        return null;
      }
    }
    return parsed;
  }
  if (!lutId || lutId === 'none') return null;
  return getBuiltinLut(lutId);
}
