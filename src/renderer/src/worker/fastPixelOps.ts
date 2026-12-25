import type {
  AdjustParams,
  ColorSpaceParams,
  CurveParams,
  CurvePoint,
  HistogramData,
  HslParams,
  ImageTelemetrySummary,
  LayerMaskRef,
  LocalAiParams,
  MaskBufferData,
  MergeParams,
  PatchBufferData
} from '@shared/types';
import type { FrameBuffer } from './pipelineCache';

const clamp255 = (v: number): number => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
const clamp01 = (v: number): number => (v < 0 ? 0 : v > 1 ? 1 : v);

/** ① 基础调色（纯 TypedArray + LUT，2–5ms 极速实时） */
export function applyAdjustFast(frame: FrameBuffer, p: AdjustParams): FrameBuffer {
  const src = frame.rgba;
  const out = new Uint8ClampedArray(src.length);
  const expMul = Math.pow(2, p.exposure || 0);
  const contrastFactor = ((p.contrast || 0) + 100) / 100;
  const c2 = contrastFactor * contrastFactor;
  const brightAdd = (p.brightness || 0) * 2.55;
  const invGamma = 1 / Math.max(0.15, p.gamma || 1.0);
  const sat = 1 + (p.saturation || 0) / 100;
  const temp = (p.temperature || 0) * 0.65;
  const hi = (p.highlights || 0) * 0.6;
  const sh = (p.shadows || 0) * 0.6;

  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let v = i * expMul + brightAdd;
    v = (v - 128) * c2 + 128;
    v = Math.max(0, Math.min(255, v));
    v = Math.pow(v / 255, invGamma) * 255;
    lut[i] = clamp255(v);
  }

  for (let i = 0; i < src.length; i += 4) {
    let r = lut[src[i]] + temp;
    let g = lut[src[i + 1]];
    let b = lut[src[i + 2]] - temp;

    if (hi !== 0 || sh !== 0) {
      const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const t = clamp01(luma / 255);
      const delta = hi * t * t + sh * (1 - t) * (1 - t);
      r += delta;
      g += delta;
      b += delta;
    }

    if (sat !== 1) {
      const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = l + (r - l) * sat;
      g = l + (g - l) * sat;
      b = l + (b - l) * sat;
    }

    out[i] = clamp255(r);
    out[i + 1] = clamp255(g);
    out[i + 2] = clamp255(b);
    out[i + 3] = src[i + 3];
  }

  // 一键亮度均衡化（YCbCr 亮度通道均衡，保持自然色彩不偏色）
  if (p.autoEnhance === 'equalize') {
    const hist = new Uint32Array(256);
    const total = frame.width * frame.height;
    for (let i = 0; i < out.length; i += 4) {
      const y = clamp255(0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2]);
      hist[y]++;
    }
    const cdf = new Uint8Array(256);
    let acc = 0;
    let minCdf = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      if (minCdf === 0 && acc > 0) minCdf = acc;
      cdf[i] = total > minCdf ? clamp255(((acc - minCdf) / (total - minCdf)) * 255) : i;
    }
    for (let i = 0; i < out.length; i += 4) {
      const r = out[i], g = out[i + 1], b = out[i + 2];
      const y = 0.299 * r + 0.587 * g + 0.114 * b;
      const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
      const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
      const ny = cdf[clamp255(y)];
      out[i] = clamp255(ny + 1.402 * cr);
      out[i + 1] = clamp255(ny - 0.344136 * cb - 0.714136 * cr);
      out[i + 2] = clamp255(ny + 1.772 * cb);
    }
  } else if (p.autoEnhance === 'clahe') {
    // 轻量 CLAHE 局部亮度对比增强（8x8 网格 + 双线性插值，零依赖极速）
    const tiles = 8;
    const clipLimit = Math.max(1, p.claheClip || 2.5);
    const w = frame.width, h = frame.height;
    const tw = Math.max(1, Math.ceil(w / tiles));
    const th = Math.max(1, Math.ceil(h / tiles));
    const luts: Uint8Array[] = new Array(tiles * tiles);
    const lumaBuf = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < out.length; i += 4, j++) {
      lumaBuf[j] = clamp255(0.299 * out[i] + 0.587 * out[i + 1] + 0.114 * out[i + 2]);
    }
    for (let ty = 0; ty < tiles; ty++) {
      for (let tx = 0; tx < tiles; tx++) {
        const hist = new Float32Array(256);
        const x0 = tx * tw, y0 = ty * th;
        const x1 = Math.min(w, x0 + tw), y1 = Math.min(h, y0 + th);
        const count = Math.max(1, (x1 - x0) * (y1 - y0));
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) hist[lumaBuf[row + x]]++;
        }
        const limit = (clipLimit * count) / 256;
        let excess = 0;
        for (let i = 0; i < 256; i++) {
          if (hist[i] > limit) {
            excess += hist[i] - limit;
            hist[i] = limit;
          }
        }
        const add = excess / 256;
        const lutTile = new Uint8Array(256);
        let acc = 0;
        for (let i = 0; i < 256; i++) {
          acc += hist[i] + add;
          lutTile[i] = clamp255((acc / count) * 255);
        }
        luts[ty * tiles + tx] = lutTile;
      }
    }
    for (let y = 0; y < h; y++) {
      const fy = (y + 0.5) / th - 0.5;
      const ty0 = Math.max(0, Math.min(tiles - 1, Math.floor(fy)));
      const ty1 = Math.min(tiles - 1, ty0 + 1);
      const wy = clamp01(fy - ty0);
      for (let x = 0; x < w; x++) {
        const fx = (x + 0.5) / tw - 0.5;
        const tx0 = Math.max(0, Math.min(tiles - 1, Math.floor(fx)));
        const tx1 = Math.min(tiles - 1, tx0 + 1);
        const wx = clamp01(fx - tx0);
        const idx = y * w + x;
        const yv = lumaBuf[idx];
        const v00 = luts[ty0 * tiles + tx0][yv];
        const v10 = luts[ty0 * tiles + tx1][yv];
        const v01 = luts[ty1 * tiles + tx0][yv];
        const v11 = luts[ty1 * tiles + tx1][yv];
        const ny = (v00 * (1 - wx) + v10 * wx) * (1 - wy) + (v01 * (1 - wx) + v11 * wx) * wy;
        const bi = idx * 4;
        const r = out[bi], g = out[bi + 1], b = out[bi + 2];
        const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
        out[bi] = clamp255(ny + 1.402 * cr);
        out[bi + 1] = clamp255(ny - 0.344136 * cb - 0.714136 * cr);
        out[bi + 2] = clamp255(ny + 1.772 * cb);
      }
    }
  }

  return { width: frame.width, height: frame.height, rgba: out };
}

// sRGB <-> Linear helpers for Lab & XYZ
const srgbToLin = (c: number) => (c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
const linToSrgb = (c: number) =>
  c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(Math.max(0, c), 1 / 2.4) - 0.055;
const labF = (t: number) => (t > 0.008856 ? Math.cbrt(t) : 7.787 * t + 16 / 116);
const labInvF = (t: number) => (t > 0.206893 ? t * t * t : (t - 16 / 116) / 7.787);

function rgbToSpace(r: number, g: number, b: number, space: ColorSpaceParams['space']): [number, number, number] {
  const rn = r / 255, gn = g / 255, bn = b / 255;
  if (space === 'GRAY') {
    const y = 0.2126 * rn + 0.7152 * gn + 0.0722 * bn;
    return [y, y, y];
  }
  if (space === 'YCbCr') {
    const y = 0.299 * rn + 0.587 * gn + 0.114 * bn;
    const cb = 0.5 - 0.168736 * rn - 0.331264 * gn + 0.5 * bn;
    const cr = 0.5 + 0.5 * rn - 0.418688 * gn - 0.081312 * bn;
    return [y, cb, cr];
  }
  if (space === 'HSV') {
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    const d = max - min;
    let h = 0;
    if (d > 1e-6) {
      if (max === rn) h = ((gn - bn) / d) % 6;
      else if (max === gn) h = (bn - rn) / d + 2;
      else h = (rn - gn) / d + 4;
      h /= 6;
      if (h < 0) h += 1;
    }
    const s = max > 1e-6 ? d / max : 0;
    return [h, s, max];
  }
  if (space === 'HSI') {
    const I = (rn + gn + bn) / 3;
    const minVal = Math.min(rn, gn, bn);
    const S = I > 1e-6 ? 1 - minVal / I : 0;
    const num = 0.5 * ((rn - gn) + (rn - bn));
    const den = Math.sqrt((rn - gn) * (rn - gn) + (rn - bn) * (gn - bn)) + 1e-6;
    let H = Math.acos(Math.max(-1, Math.min(1, num / den)));
    if (bn > gn) H = Math.PI * 2 - H;
    return [H / (Math.PI * 2), S, I];
  }
  // XYZ / Lab
  const lr = srgbToLin(rn), lg = srgbToLin(gn), lb = srgbToLin(bn);
  const X = lr * 0.4124564 + lg * 0.3575761 + lb * 0.1804375;
  const Y = lr * 0.2126729 + lg * 0.7151522 + lb * 0.0721750;
  const Z = lr * 0.0193339 + lg * 0.1191920 + lb * 0.9503041;
  if (space === 'XYZ') {
    return [clamp01(X / 0.95047), clamp01(Y), clamp01(Z / 1.08883)];
  }
  // Lab normalized to [0..1]
  const fx = labF(X / 0.95047), fy = labF(Y), fz = labF(Z / 1.08883);
  const L = (116 * fy - 16) / 100;
  const A = (500 * (fx - fy) + 128) / 255;
  const B = (200 * (fy - fz) + 128) / 255;
  return [clamp01(L), clamp01(A), clamp01(B)];
}

function spaceToRgb(c0: number, c1: number, c2: number, space: ColorSpaceParams['space']): [number, number, number] {
  if (space === 'GRAY') {
    const v = clamp255(c0 * 255);
    return [v, v, v];
  }
  if (space === 'YCbCr') {
    const y = c0, cb = c1 - 0.5, cr = c2 - 0.5;
    return [
      clamp255((y + 1.402 * cr) * 255),
      clamp255((y - 0.344136 * cb - 0.714136 * cr) * 255),
      clamp255((y + 1.772 * cb) * 255)
    ];
  }
  if (space === 'HSV') {
    const h = ((c0 % 1) + 1) % 1;
    const s = clamp01(c1), v = clamp01(c2);
    const i = Math.floor(h * 6);
    const f = h * 6 - i;
    const p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    let r = 0, g = 0, b = 0;
    switch (i % 6) {
      case 0: r = v; g = t; b = p; break;
      case 1: r = q; g = v; b = p; break;
      case 2: r = p; g = v; b = t; break;
      case 3: r = p; g = q; b = v; break;
      case 4: r = t; g = p; b = v; break;
      case 5: r = v; g = p; b = q; break;
    }
    return [clamp255(r * 255), clamp255(g * 255), clamp255(b * 255)];
  }
  if (space === 'HSI') {
    const TWO_PI = Math.PI * 2;
    const PI_2_3 = (2 * Math.PI) / 3;
    const PI_4_3 = (4 * Math.PI) / 3;
    const nH = (((c0 % 1) + 1) % 1) * TWO_PI;
    const nS = clamp01(c1), nI = clamp01(c2);
    let nr = 0, ng = 0, nb = 0;
    if (nH < PI_2_3) {
      nb = nI * (1 - nS);
      nr = nI * (1 + (nS * Math.cos(nH)) / (Math.cos(Math.PI / 3 - nH) + 1e-6));
      ng = 3 * nI - (nr + nb);
    } else if (nH < PI_4_3) {
      const h2 = nH - PI_2_3;
      nr = nI * (1 - nS);
      ng = nI * (1 + (nS * Math.cos(h2)) / (Math.cos(Math.PI / 3 - h2) + 1e-6));
      nb = 3 * nI - (nr + ng);
    } else {
      const h3 = nH - PI_4_3;
      ng = nI * (1 - nS);
      nb = nI * (1 + (nS * Math.cos(h3)) / (Math.cos(Math.PI / 3 - h3) + 1e-6));
      nr = 3 * nI - (ng + nb);
    }
    return [clamp255(nr * 255), clamp255(ng * 255), clamp255(nb * 255)];
  }
  let X = 0, Y = 0, Z = 0;
  if (space === 'XYZ') {
    X = c0 * 0.95047;
    Y = c1;
    Z = c2 * 1.08883;
  } else {
    const L = c0 * 100;
    const A = c1 * 255 - 128;
    const B = c2 * 255 - 128;
    const fy = (L + 16) / 116;
    const fx = fy + A / 500;
    const fz = fy - B / 200;
    X = 0.95047 * labInvF(fx);
    Y = labInvF(fy);
    Z = 1.08883 * labInvF(fz);
  }
  const lr = X * 3.2404542 - Y * 1.5371385 - Z * 0.4985314;
  const lg = -X * 0.9692660 + Y * 1.8760108 + Z * 0.0415560;
  const lb = X * 0.0556434 - Y * 0.2040259 + Z * 1.0572252;
  return [
    clamp255(linToSrgb(lr) * 255),
    clamp255(linToSrgb(lg) * 255),
    clamp255(linToSrgb(lb) * 255)
  ];
}

/** ② 颜色空间全 6 种（Lab/YCbCr/HSI/HSV/GRAY/XYZ）+ 三模式 + 合成/三通道分看 */
export function applyColorSpaceFast(frame: FrameBuffer, p: ColorSpaceParams): FrameBuffer {
  const { width: w, height: h, rgba: src } = frame;
  const d0 = (p.c0 || 0) / 200;
  const d1 = (p.c1 || 0) / 200;
  const d2 = (p.c2 || 0) / 200;

  // 三通道并排分看模式（展示三张灰度分通道图）
  if (p.mode === 'analyze' && p.viewLayout === 'split_channels' && p.space !== 'GRAY') {
    const out = new Uint8ClampedArray(src.length);
    const thirdW = Math.max(1, Math.floor(w / 3));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const panel = Math.min(2, Math.floor(x / thirdW));
        const sx = Math.min(w - 1, Math.floor(((x - panel * thirdW) / thirdW) * w));
        const si = (y * w + sx) * 4;
        const [a, b, c] = rgbToSpace(src[si], src[si + 1], src[si + 2], p.space);
        const vals = [clamp01(a + d0), clamp01(b + d1), clamp01(c + d2)];
        const v = clamp255(vals[panel] * 255);
        const di = (y * w + x) * 4;
        out[di] = out[di + 1] = out[di + 2] = v;
        out[di + 3] = 255;
      }
    }
    return { width: w, height: h, rgba: out };
  }

  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const [a, b, c] = rgbToSpace(src[i], src[i + 1], src[i + 2], p.space);
    const n0 = p.space === 'HSV' || p.space === 'HSI' ? ((a + d0) % 1 + 1) % 1 : clamp01(a + d0);
    const n1 = clamp01(b + d1);
    const n2 = clamp01(c + d2);

    if (p.mode === 'extract_channel') {
      const picked = p.channelIndex === 0 ? n0 : p.channelIndex === 1 ? n1 : n2;
      const g = clamp255(picked * 255);
      out[i] = out[i + 1] = out[i + 2] = g;
      out[i + 3] = src[i + 3];
    } else if (p.mode === 'analyze') {
      out[i] = clamp255(n0 * 255);
      out[i + 1] = clamp255(n1 * 255);
      out[i + 2] = clamp255(n2 * 255);
      out[i + 3] = src[i + 3];
    } else {
      const [nr, ng, nb] = spaceToRgb(n0, n1, n2, p.space);
      out[i] = nr;
      out[i + 1] = ng;
      out[i + 2] = nb;
      out[i + 3] = src[i + 3];
    }
  }
  return { width: w, height: h, rgba: out };
}

/** ⑦ 图像合并（透明度 + 5 种混合模式 + 拖拽缩放自动对齐） */
export function applyMergeFast(
  base: FrameBuffer,
  over: FrameBuffer,
  p: MergeParams
): FrameBuffer {
  const { width: bw, height: bh } = base;
  const { width: ow, height: oh } = over;
  const out = new Uint8ClampedArray(base.rgba);
  const alpha = clamp01((p.opacity ?? 60) / 100);
  if (alpha <= 0) return { width: bw, height: bh, rgba: out };

  const scale = Math.max(0.08, p.scale || 1);
  const fit = Math.min(bw / ow, bh / oh) * scale;
  const dw = ow * fit;
  const dh = oh * fit;
  const startX = (bw - dw) * 0.5 + (p.offsetX || 0) * bw;
  const startY = (bh - dh) * 0.5 + (p.offsetY || 0) * bh;

  const x0 = Math.max(0, Math.floor(startX));
  const y0 = Math.max(0, Math.floor(startY));
  const x1 = Math.min(bw, Math.ceil(startX + dw));
  const y1 = Math.min(bh, Math.ceil(startY + dh));

  const blendChannel = (a: number, b: number, mode: MergeParams['blendMode']): number => {
    switch (mode) {
      case 'multiply': return (a * b) / 255;
      case 'screen': return 255 - ((255 - a) * (255 - b)) / 255;
      case 'overlay': return a < 128 ? (2 * a * b) / 255 : 255 - (2 * (255 - a) * (255 - b)) / 255;
      case 'difference': return Math.abs(a - b);
      default: return b;
    }
  };

  for (let y = y0; y < y1; y++) {
    const sy = Math.min(oh - 1, Math.max(0, Math.floor(((y - startY) / dh) * oh)));
    for (let x = x0; x < x1; x++) {
      const sx = Math.min(ow - 1, Math.max(0, Math.floor(((x - startX) / dw) * ow)));
      const bi = (y * bw + x) * 4;
      const oi = (sy * ow + sx) * 4;
      const oa = (over.rgba[oi + 3] / 255) * alpha;
      if (oa <= 0) continue;

      for (let c = 0; c < 3; c++) {
        const blended = blendChannel(base.rgba[bi + c], over.rgba[oi + c], p.blendMode);
        out[bi + c] = clamp255(base.rgba[bi + c] * (1 - oa) + blended * oa);
      }
    }
  }
  return { width: bw, height: bh, rgba: out };
}

/** 噪声添加（高斯噪声 / 椒盐噪声） */
export function applyNoiseFast(
  frame: FrameBuffer,
  kind: 'noise_gaussian' | 'noise_salt',
  amount: number
): FrameBuffer {
  const src = frame.rgba;
  const out = new Uint8ClampedArray(src.length);
  const strength = Math.max(1, Math.min(100, amount || 20));

  if (kind === 'noise_salt') {
    const prob = (strength / 100) * 0.25;
    for (let i = 0; i < src.length; i += 4) {
      const r = Math.random();
      if (r < prob * 0.5) {
        out[i] = out[i + 1] = out[i + 2] = 0;
      } else if (r < prob) {
        out[i] = out[i + 1] = out[i + 2] = 255;
      } else {
        out[i] = src[i];
        out[i + 1] = src[i + 1];
        out[i + 2] = src[i + 2];
      }
      out[i + 3] = src[i + 3];
    }
  } else {
    const sigma = strength * 0.9;
    for (let i = 0; i < src.length; i += 4) {
      const u1 = Math.max(1e-6, Math.random());
      const u2 = Math.random();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2) * sigma;
      out[i] = clamp255(src[i] + z);
      out[i + 1] = clamp255(src[i + 1] + z);
      out[i + 2] = clamp255(src[i + 2] + z);
      out[i + 3] = src[i + 3];
    }
  }
  return { width: frame.width, height: frame.height, rgba: out };
}

/* ───────────────────────── ⑧ HSL 分离调色（8 段色相余弦插值） ───────────────────────── */

const HSL_CENTERS = [0, 30, 60, 120, 180, 225, 275, 325] as const;
const HSL_SPANS = [30, 30, 60, 60, 45, 50, 50, 35] as const;

/** ⑧ HSL 分离调色（8 色相通道余弦插值，中性灰严格保持不变，零 NaN） */
export function applyHslFast(frame: FrameBuffer, p: HslParams): FrameBuffer {
  const src = frame.rgba;
  const channels = p?.channels;
  const copy = (): FrameBuffer => ({
    width: frame.width,
    height: frame.height,
    rgba: new Uint8ClampedArray(src)
  });

  if (!channels || !channels.length) return copy();
  let anyActive = false;
  for (let k = 0; k < channels.length; k++) {
    const c = channels[k];
    if (c && (c.h !== 0 || c.s !== 0 || c.l !== 0)) {
      anyActive = true;
      break;
    }
  }
  if (!anyActive) return copy();

  const n = channels.length;
  const chH = new Float64Array(n);
  const chS = new Float64Array(n);
  const chL = new Float64Array(n);
  for (let k = 0; k < n; k++) {
    const c = channels[k] || { h: 0, s: 0, l: 0 };
    chH[k] = c.h || 0;
    chS[k] = c.s || 0;
    chL[k] = c.l || 0;
  }

  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    const r8 = src[i], g8 = src[i + 1], b8 = src[i + 2];
    const rn = r8 / 255, gn = g8 / 255, bn = b8 / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    const d = max - min;
    const l = (max + min) * 0.5;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));

    // 无彩色（灰/黑/白）：严格保留原值，避免色相滑块污染中性灰或产生 NaN
    if (s < 1e-4) {
      out[i] = r8;
      out[i + 1] = g8;
      out[i + 2] = b8;
      out[i + 3] = src[i + 3];
      continue;
    }

    let h: number;
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
    if (h >= 360) h -= 360;

    // 定位色相区间 [C[k], C[next]]（末段 325°→360°，span=35°，next 回绕到 0）
    let k = 0;
    while (k < 7 && h >= HSL_CENTERS[k + 1]) k++;
    const next = (k + 1) % 8;
    const t = clamp01((h - HSL_CENTERS[k]) / HSL_SPANS[k]);
    const w1 = 0.5 * (1 - Math.cos(Math.PI * t));
    const w0 = 1 - w1;

    const dh = w0 * chH[k % n] + w1 * chH[next % n];
    const ds = w0 * chS[k % n] + w1 * chS[next % n];
    const dl = w0 * chL[k % n] + w1 * chL[next % n];

    // 当前像素所在色相区权重全为 0：直接无损保留原像素，杜绝浮点往返 ±1 漂移
    if (Math.abs(dh) < 1e-6 && Math.abs(ds) < 1e-6 && Math.abs(dl) < 1e-6) {
      out[i] = r8;
      out[i + 1] = g8;
      out[i + 2] = b8;
      out[i + 3] = src[i + 3];
      continue;
    }

    let h2 = h + dh * 0.3;
    h2 = ((h2 % 360) + 360) % 360;
    const s2 = clamp01(s * (1 + ds / 100));
    const l2 = clamp01(
      dl >= 0 ? l + (1 - l) * (dl / 100) * 0.5 : l * (1 + (dl / 100) * 0.5)
    );

    // HSL → RGB
    const c = (1 - Math.abs(2 * l2 - 1)) * s2;
    const hp = h2 / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r1 = 0, g1 = 0, b1 = 0;
    if (hp < 1) { r1 = c; g1 = x; }
    else if (hp < 2) { r1 = x; g1 = c; }
    else if (hp < 3) { g1 = c; b1 = x; }
    else if (hp < 4) { g1 = x; b1 = c; }
    else if (hp < 5) { r1 = x; b1 = c; }
    else { r1 = c; b1 = x; }
    const m = l2 - c * 0.5;

    out[i] = clamp255(Math.round((r1 + m) * 255));
    out[i + 1] = clamp255(Math.round((g1 + m) * 255));
    out[i + 2] = clamp255(Math.round((b1 + m) * 255));
    out[i + 3] = src[i + 3];
  }
  return { width: frame.width, height: frame.height, rgba: out };
}

/* ───────────────────────── ⑨ 曲线（Fritsch-Carlson 单调三次 Hermite） ───────────────────────── */

/** 由控制点生成 256 字节单调曲线 LUT（Fritsch-Carlson 单调三次 Hermite 插值） */
export function buildMonotoneCurveLut(points: CurvePoint[]): Uint8Array {
  const lut = new Uint8Array(256);
  for (let i = 0; i < 256; i++) lut[i] = i;
  if (!points || !points.length) return lut;

  // 清洗：夹取到 [0,255]，按 x 升序，同 x 去重（保留最后一个）
  const cleaned: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < points.length; i++) {
    const pt = points[i];
    if (!pt) continue;
    cleaned.push({ x: clamp255(pt.x), y: clamp255(pt.y) });
  }
  cleaned.sort((a, b) => a.x - b.x);
  const pts: Array<{ x: number; y: number }> = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (pts.length && pts[pts.length - 1].x === cleaned[i].x) pts[pts.length - 1] = cleaned[i];
    else pts.push(cleaned[i]);
  }

  const n = pts.length;
  if (n < 2) return lut;

  // 割线斜率
  const delta = new Float64Array(n - 1);
  for (let k = 0; k < n - 1; k++) {
    const dx = pts[k + 1].x - pts[k].x;
    delta[k] = dx > 0 ? (pts[k + 1].y - pts[k].y) / dx : 0;
  }

  // 切线
  const m = new Float64Array(n);
  m[0] = delta[0];
  m[n - 1] = delta[n - 2];
  for (let k = 1; k < n - 1; k++) {
    m[k] = delta[k - 1] * delta[k] <= 0 ? 0 : 0.5 * (delta[k - 1] + delta[k]);
  }

  // Fritsch-Carlson 单调性约束
  for (let k = 0; k < n - 1; k++) {
    const dk = delta[k];
    if (dk === 0) {
      m[k] = 0;
      m[k + 1] = 0;
      continue;
    }
    const alpha = m[k] / dk;
    const beta = m[k + 1] / dk;
    if (alpha * alpha + beta * beta > 9) {
      const tau = 3 / Math.hypot(alpha, beta);
      m[k] = tau * alpha * dk;
      m[k + 1] = tau * beta * dk;
    }
  }

  let seg = 0;
  for (let x = 0; x < 256; x++) {
    if (x <= pts[0].x) {
      lut[x] = clamp255(Math.round(pts[0].y));
      continue;
    }
    if (x >= pts[n - 1].x) {
      lut[x] = clamp255(Math.round(pts[n - 1].y));
      continue;
    }
    while (seg < n - 2 && x >= pts[seg + 1].x) seg++;
    const x0 = pts[seg].x, y0 = pts[seg].y;
    const x1 = pts[seg + 1].x, y1 = pts[seg + 1].y;
    const hh = x1 - x0;
    if (hh <= 0) {
      lut[x] = clamp255(Math.round(y1));
      continue;
    }
    const t = (x - x0) / hh;
    const t2 = t * t, t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    const val = h00 * y0 + h10 * hh * m[seg] + h01 * y1 + h11 * hh * m[seg + 1];
    lut[x] = clamp255(Math.round(val));
  }
  return lut;
}

const isIdentityCurve = (pts?: CurvePoint[]): boolean => {
  if (!pts || pts.length < 2) return true;
  let minX = 255;
  let maxX = 0;
  for (let i = 0; i < pts.length; i++) {
    const pt = pts[i];
    if (!pt) continue;
    if (Math.abs(pt.x - pt.y) >= 1e-3) return false;
    if (pt.x < minX) minX = pt.x;
    if (pt.x > maxX) maxX = pt.x;
  }
  return minX <= 1e-3 && maxX >= 255 - 1e-3;
};

/** ⑨ 曲线调色（单通道曲线 + RGB 主曲线，单调三次插值，Alpha 原样保留） */
export function applyCurveFast(frame: FrameBuffer, p: CurveParams): FrameBuffer {
  const src = frame.rgba;
  if (!p || (isIdentityCurve(p.rgb) && isIdentityCurve(p.r) && isIdentityCurve(p.g) && isIdentityCurve(p.b))) {
    return { width: frame.width, height: frame.height, rgba: new Uint8ClampedArray(src) };
  }

  const rgbLut = buildMonotoneCurveLut(p.rgb);
  const rLut = buildMonotoneCurveLut(p.r);
  const gLut = buildMonotoneCurveLut(p.g);
  const bLut = buildMonotoneCurveLut(p.b);

  // 先单通道曲线，后 RGB 主曲线
  const finalR = new Uint8Array(256);
  const finalG = new Uint8Array(256);
  const finalB = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    finalR[i] = rgbLut[rLut[i]];
    finalG[i] = rgbLut[gLut[i]];
    finalB[i] = rgbLut[bLut[i]];
  }

  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < src.length; i += 4) {
    out[i] = finalR[src[i]];
    out[i + 1] = finalG[src[i + 1]];
    out[i + 2] = finalB[src[i + 2]];
    out[i + 3] = src[i + 3];
  }
  return { width: frame.width, height: frame.height, rgba: out };
}

/* ───────────────────────── 预览降采样 / 蒙版合成（极速路径） ───────────────────────── */

/** 预览降采样（双线性重采样，零 NaN，Alpha 一并插值） */
export function downsampleFrameFast(frame: FrameBuffer, scale: number): FrameBuffer {
  const w = frame.width, h = frame.height;
  const s = Math.min(1, Math.max(0.05, Number.isFinite(scale) ? scale : 1));
  if (s >= 0.999) return { width: w, height: h, rgba: new Uint8ClampedArray(frame.rgba) };

  const dw = Math.max(1, Math.round(w * s)), dh = Math.max(1, Math.round(h * s));
  const src = frame.rgba;
  const out = new Uint8ClampedArray(dw * dh * 4);
  for (let y = 0; y < dh; y++) {
    let sy = ((y + 0.5) / dh) * h - 0.5;
    sy = sy < 0 ? 0 : sy > h - 1 ? h - 1 : sy;
    const y0 = Math.floor(sy), y1 = Math.min(h - 1, y0 + 1), wy = sy - y0;
    for (let x = 0; x < dw; x++) {
      let sx = ((x + 0.5) / dw) * w - 0.5;
      sx = sx < 0 ? 0 : sx > w - 1 ? w - 1 : sx;
      const x0 = Math.floor(sx), x1 = Math.min(w - 1, x0 + 1), wx = sx - x0;
      const i00 = (y0 * w + x0) * 4, i10 = (y0 * w + x1) * 4;
      const i01 = (y1 * w + x0) * 4, i11 = (y1 * w + x1) * 4;
      const o = (y * dw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const t = src[i00 + c] * (1 - wx) + src[i10 + c] * wx;
        const b = src[i01 + c] * (1 - wx) + src[i11 + c] * wx;
        out[o + c] = clamp255(Math.round(t * (1 - wy) + b * wy));
      }
    }
  }
  return { width: dw, height: dh, rgba: out };
}

/** 蒙版合成（可分离盒式羽化 2 遍 + 反相 + 双线性蒙版采样，零 NaN） */
export function blendWithMask(
  base: FrameBuffer,
  top: FrameBuffer,
  mask: MaskBufferData,
  ref: LayerMaskRef
): FrameBuffer {
  const mw = mask.width, mh = mask.height, n = Math.max(0, mw * mh);
  const alphaBuf = new Float32Array(n);
  const ma = mask.alpha;
  for (let i = 0; i < n; i++) alphaBuf[i] = (i < ma.length ? ma[i] : 0) / 255;

  if (ref.feather > 0 && mw > 0 && mh > 0) {
    const r = Math.min(Math.max(1, Math.round(ref.feather)), Math.max(mw, mh));
    const win = 2 * r + 1;
    const tmp = new Float32Array(n);
    for (let pass = 0; pass < 2; pass++) {
      for (let y = 0; y < mh; y++) {
        const row = y * mw;
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += alphaBuf[row + (k < 0 ? 0 : k >= mw ? mw - 1 : k)];
        for (let x = 0; x < mw; x++) {
          tmp[row + x] = sum / win;
          const add = x + r + 1, sub = x - r;
          sum += alphaBuf[row + (add >= mw ? mw - 1 : add)] - alphaBuf[row + (sub < 0 ? 0 : sub)];
        }
      }
      for (let x = 0; x < mw; x++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += tmp[(k < 0 ? 0 : k >= mh ? mh - 1 : k) * mw + x];
        for (let y = 0; y < mh; y++) {
          alphaBuf[y * mw + x] = sum / win;
          const add = y + r + 1, sub = y - r;
          sum += tmp[(add >= mh ? mh - 1 : add) * mw + x] - tmp[(sub < 0 ? 0 : sub) * mw + x];
        }
      }
    }
  }

  if (ref.invert) for (let i = 0; i < n; i++) alphaBuf[i] = 1 - alphaBuf[i];

  const bw = base.width, bh = base.height, bsrc = base.rgba, tsrc = top.rgba;
  const out = new Uint8ClampedArray(bsrc.length);
  const sameTop = top.width === bw && top.height === bh;
  const direct = mw === bw && mh === bh;
  for (let y = 0; y < bh; y++) {
    for (let x = 0; x < bw; x++) {
      let a = 0;
      if (direct) {
        a = alphaBuf[y * mw + x];
      } else if (mw > 0 && mh > 0) {
        let u = ((x + 0.5) / bw) * mw - 0.5;
        let v = ((y + 0.5) / bh) * mh - 0.5;
        u = u < 0 ? 0 : u > mw - 1 ? mw - 1 : u;
        v = v < 0 ? 0 : v > mh - 1 ? mh - 1 : v;
        const x0 = Math.floor(u), x1 = Math.min(mw - 1, x0 + 1), wx = u - x0;
        const y0 = Math.floor(v), y1 = Math.min(mh - 1, y0 + 1), wy = v - y0;
        a =
          (alphaBuf[y0 * mw + x0] * (1 - wx) + alphaBuf[y0 * mw + x1] * wx) * (1 - wy) +
          (alphaBuf[y1 * mw + x0] * (1 - wx) + alphaBuf[y1 * mw + x1] * wx) * wy;
      }
      a = a > 0 ? (a < 1 ? a : 1) : 0; // NaN → 0
      const bi = (y * bw + x) * 4;
      const ti = sameTop
        ? bi
        : (Math.min(top.height - 1, Math.max(0, y)) * top.width + Math.min(top.width - 1, Math.max(0, x))) * 4;
      for (let c = 0; c < 4; c++) out[bi + c] = clamp255(Math.round(bsrc[bi + c] * (1 - a) + tsrc[ti + c] * a));
    }
  }
  return { width: bw, height: bh, rgba: out };
}

/* ───────────────────────── 本地 AI 补丁合成 / 遥测摘要（极速路径） ───────────────────────── */

/** 双线性重采样（放大/缩小通用，坐标夹取，零 NaN，Alpha 一并插值） */
function bilinearResizeFrame(src: FrameBuffer, dw: number, dh: number): FrameBuffer {
  const sw = src.width, sh = src.height, s = src.rgba;
  const tw = Math.max(1, dw | 0), th = Math.max(1, dh | 0);
  const out = new Uint8ClampedArray(tw * th * 4);
  if (sw <= 0 || sh <= 0) return { width: tw, height: th, rgba: out };
  for (let y = 0; y < th; y++) {
    let sy = ((y + 0.5) / th) * sh - 0.5;
    sy = sy < 0 ? 0 : sy > sh - 1 ? sh - 1 : sy;
    const y0 = Math.floor(sy), y1 = Math.min(sh - 1, y0 + 1), wy = sy - y0;
    for (let x = 0; x < tw; x++) {
      let sx = ((x + 0.5) / tw) * sw - 0.5;
      sx = sx < 0 ? 0 : sx > sw - 1 ? sw - 1 : sx;
      const x0 = Math.floor(sx), x1 = Math.min(sw - 1, x0 + 1), wx = sx - x0;
      const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4, i11 = (y1 * sw + x1) * 4;
      const o = (y * tw + x) * 4;
      for (let c = 0; c < 4; c++) {
        const t = s[i00 + c] * (1 - wx) + s[i10 + c] * wx;
        const b = s[i01 + c] * (1 - wx) + s[i11 + c] * wx;
        out[o + c] = clamp255(Math.round(t * (1 - wy) + b * wy));
      }
    }
  }
  return { width: tw, height: th, rgba: out };
}

/** 本地 AI 补丁合成（超分放大 / 修复去水印磨皮，按不透明度与蒙版融合，零 NaN） */
export function applyLocalPatchFast(
  base: FrameBuffer,
  patch: PatchBufferData,
  p: LocalAiParams,
  mask?: { data: MaskBufferData; ref: LayerMaskRef }
): FrameBuffer {
  const opacity = clamp01((p.opacity ?? 100) / 100);
  if (!(opacity > 0)) {
    return { width: base.width, height: base.height, rgba: new Uint8ClampedArray(base.rgba) };
  }

  const patchFrame: FrameBuffer = { width: patch.width, height: patch.height, rgba: patch.rgba };
  let from: FrameBuffer;
  let target: FrameBuffer;

  if (p.op === 'super_res' && (patch.width > base.width || patch.height > base.height)) {
    // 超分：底图放大到补丁尺寸后再按蒙版合成
    from = bilinearResizeFrame(base, patch.width, patch.height);
    target = mask
      ? blendWithMask(from, patchFrame, mask.data, { ...mask.ref, feather: p.feather ?? mask.ref.feather })
      : patchFrame;
  } else {
    // 修复 / 去水印 / 磨皮 / 同尺寸超分：补丁对齐到底图尺寸
    const alignedPatch =
      patch.width === base.width && patch.height === base.height
        ? patchFrame
        : bilinearResizeFrame(patchFrame, base.width, base.height);
    from = base;
    target = mask
      ? blendWithMask(base, alignedPatch, mask.data, { ...mask.ref, feather: p.feather ?? mask.ref.feather })
      : alignedPatch;
  }

  if (opacity >= 0.999) {
    return { width: target.width, height: target.height, rgba: new Uint8ClampedArray(target.rgba) };
  }
  const a = from.rgba, b = target.rgba;
  const out = new Uint8ClampedArray(b.length);
  const inv = 1 - opacity;
  for (let i = 0; i < b.length; i++) out[i] = clamp255(Math.round(a[i] * inv + b[i] * opacity));
  return { width: target.width, height: target.height, rgba: out };
}

/** 主色提取（确定性 k-means++，k=3）+ 亮度裁切率与百分位遥测 */
export function extractDominantColorsAndTelemetry(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  hist: HistogramData
): ImageTelemetrySummary {
  const stepX = Math.max(1, Math.floor(width / 64));
  const stepY = Math.max(1, Math.floor(height / 64));
  const gridN = Math.ceil(width / stepX) * Math.ceil(height / stepY);
  const samples = new Uint8Array(gridN * 3);
  let n = 0;
  for (let y = 0; y < height; y += stepY) {
    for (let x = 0; x < width; x += stepX) {
      const i = (y * width + x) * 4;
      const r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
      const sum = r + g + b;
      if (sum < 30 || sum > 735) continue;
      samples[n * 3] = r; samples[n * 3 + 1] = g; samples[n * 3 + 2] = b;
      n++;
    }
  }
  if (n < 6) {
    // 纯黑 / 纯白帧：退回未过滤采样，保证仍能输出有效主色
    n = 0;
    for (let y = 0; y < height; y += stepY) {
      for (let x = 0; x < width; x += stepX) {
        const i = (y * width + x) * 4;
        samples[n * 3] = rgba[i]; samples[n * 3 + 1] = rgba[i + 1]; samples[n * 3 + 2] = rgba[i + 2];
        n++;
      }
    }
  }

  const centers = new Float32Array(9);
  const sums = new Float64Array(9);
  const counts = new Int32Array(3);
  const assign = new Int32Array(Math.max(1, n));

  const sqDist = (idx: number, c: number): number => {
    const dr = samples[idx * 3] - centers[c * 3];
    const dg = samples[idx * 3 + 1] - centers[c * 3 + 1];
    const db = samples[idx * 3 + 2] - centers[c * 3 + 2];
    return dr * dr + dg * dg + db * db;
  };

  if (n > 0) {
    // 确定性 k-means++ 初始化：中心 0 = 样本 0
    centers[0] = samples[0]; centers[1] = samples[1]; centers[2] = samples[2];
    let best = -1, bestD = -1;
    for (let i = 0; i < n; i++) {
      const d = sqDist(i, 0);
      if (d > bestD) { bestD = d; best = i; }
    }
    if (best >= 0) {
      centers[3] = samples[best * 3]; centers[4] = samples[best * 3 + 1]; centers[5] = samples[best * 3 + 2];
    }
    best = -1; bestD = -1;
    for (let i = 0; i < n; i++) {
      const d = Math.min(sqDist(i, 0), sqDist(i, 1));
      if (d > bestD) { bestD = d; best = i; }
    }
    if (best >= 0) {
      centers[6] = samples[best * 3]; centers[7] = samples[best * 3 + 1]; centers[8] = samples[best * 3 + 2];
    }

    for (let round = 0; round < 6; round++) {
      sums.fill(0); counts.fill(0);
      for (let i = 0; i < n; i++) {
        let k = 0, dmin = sqDist(i, 0);
        for (let c = 1; c < 3; c++) {
          const d = sqDist(i, c);
          if (d < dmin) { dmin = d; k = c; }
        }
        assign[i] = k;
        counts[k]++;
        sums[k * 3] += samples[i * 3]; sums[k * 3 + 1] += samples[i * 3 + 1]; sums[k * 3 + 2] += samples[i * 3 + 2];
      }
      for (let k = 0; k < 3; k++) {
        if (counts[k] === 0) continue; // 空簇：保持中心不变
        centers[k * 3] = sums[k * 3] / counts[k];
        centers[k * 3 + 1] = sums[k * 3 + 1] / counts[k];
        centers[k * 3 + 2] = sums[k * 3 + 2] / counts[k];
      }
    }
  }

  const order = [0, 1, 2].sort((a, b) => counts[b] - counts[a]);
  const hex = (v: number): string =>
    clamp255(Math.round(v)).toString(16).padStart(2, '0');
  const dominantColors: [string, string, string] = [
    `#${hex(centers[order[0] * 3])}${hex(centers[order[0] * 3 + 1])}${hex(centers[order[0] * 3 + 2])}`,
    `#${hex(centers[order[1] * 3])}${hex(centers[order[1] * 3 + 1])}${hex(centers[order[1] * 3 + 2])}`,
    `#${hex(centers[order[2] * 3])}${hex(centers[order[2] * 3 + 1])}${hex(centers[order[2] * 3 + 2])}`
  ];

  const luma = hist.luma;
  let total = 0;
  for (let i = 0; i < 256; i++) total += luma[i];
  total = Math.max(1, total);
  const highlightClipRatio =
    (luma[251] + luma[252] + luma[253] + luma[254] + luma[255]) / total;
  const shadowClipRatio = (luma[0] + luma[1] + luma[2] + luma[3] + luma[4] + luma[5]) / total;

  const targets = [0.05, 0.25, 0.5, 0.75, 0.95];
  const pct = [0, 0, 0, 0, 0];
  let acc = 0, ti = 0;
  for (let i = 0; i < 256 && ti < 5; i++) {
    acc += luma[i];
    while (ti < 5 && acc >= targets[ti] * total) { pct[ti] = i; ti++; }
  }
  while (ti < 5) { pct[ti] = 255; ti++; }

  return {
    width,
    height,
    dominantColors,
    highlightClipRatio,
    shadowClipRatio,
    lumaPercentiles: { p05: pct[0], p25: pct[1], p50: pct[2], p75: pct[3], p95: pct[4] }
  };
}
