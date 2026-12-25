import type {
  FilterParams,
  GeometryParams,
  MorphologyParams,
  StyleParams,
  ThresholdParams
} from '@shared/types';
import { runWithMatScope } from './matScope';
import { applyNoiseFast } from './fastPixelOps';
import type { FrameBuffer } from './pipelineCache';

const matToFrame = (mat: { cols: number; rows: number; data: Uint8Array }): FrameBuffer => ({
  width: mat.cols,
  height: mat.rows,
  rgba: new Uint8ClampedArray(mat.data)
});

/** ③ 黑白分割（手动 / Otsu / 三角法 / 自适应 + 反色） */
export function applyThresholdCV(
  cv: any,
  frame: FrameBuffer,
  p: ThresholdParams
): { frame: FrameBuffer; computedThreshold?: number } {
  if (!cv) {
    // 无 OpenCV 时的快速手动/Otsu 兜底
    const out = new Uint8ClampedArray(frame.rgba.length);
    const thr = p.value ?? 128;
    for (let i = 0; i < frame.rgba.length; i += 4) {
      const g = (frame.rgba[i] * 54 + frame.rgba[i + 1] * 183 + frame.rgba[i + 2] * 19) >> 8;
      let v = g >= thr ? 255 : 0;
      if (p.invert) v = 255 - v;
      out[i] = out[i + 1] = out[i + 2] = v;
      out[i + 3] = frame.rgba[i + 3];
    }
    return { frame: { width: frame.width, height: frame.height, rgba: out }, computedThreshold: thr };
  }

  return runWithMatScope((s) => {
    const src = s.fromRGBA(cv, frame.rgba, frame.width, frame.height);
    const gray = s.mat(cv);
    const bin = s.mat(cv);
    const dst = s.mat(cv);
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);

    const baseType = p.invert ? cv.THRESH_BINARY_INV : cv.THRESH_BINARY;
    let computedThreshold = p.value;

    if (p.mode === 'manual') {
      cv.threshold(gray, bin, p.value, 255, baseType);
    } else if (p.mode === 'otsu') {
      computedThreshold = Math.round(cv.threshold(gray, bin, 0, 255, baseType | cv.THRESH_OTSU));
    } else if (p.mode === 'triangle') {
      computedThreshold = Math.round(cv.threshold(gray, bin, 0, 255, baseType | cv.THRESH_TRIANGLE));
    } else {
      const k = Math.max(3, (Math.round(p.blockSize || 15) | 1));
      const method =
        p.mode === 'adaptive_mean' ? cv.ADAPTIVE_THRESH_MEAN_C : cv.ADAPTIVE_THRESH_GAUSSIAN_C;
      cv.adaptiveThreshold(gray, bin, 255, method, baseType, k, p.cOffset ?? 4);
    }

    cv.cvtColor(bin, dst, cv.COLOR_GRAY2RGBA);
    return { frame: matToFrame(dst), computedThreshold };
  });
}

/** ④ 形态修整（腐蚀/膨胀/开/闭/梯度/顶帽/黑帽） */
export function applyMorphologyCV(cv: any, frame: FrameBuffer, p: MorphologyParams): FrameBuffer {
  if (!cv) {
    const w = frame.width;
    const h = frame.height;
    const src = frame.rgba;
    const out = new Uint8ClampedArray(src.length);
    const isDilate = p.op === 'dilate' || p.op === 'close';
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let rr = isDilate ? 0 : 255;
        let gg = isDilate ? 0 : 255;
        let bb = isDilate ? 0 : 255;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.max(0, Math.min(h - 1, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.max(0, Math.min(w - 1, x + dx));
            const idx = (yy * w + xx) * 4;
            if (isDilate) {
              if (src[idx] > rr) rr = src[idx];
              if (src[idx + 1] > gg) gg = src[idx + 1];
              if (src[idx + 2] > bb) bb = src[idx + 2];
            } else {
              if (src[idx] < rr) rr = src[idx];
              if (src[idx + 1] < gg) gg = src[idx + 1];
              if (src[idx + 2] < bb) bb = src[idx + 2];
            }
          }
        }
        const o = (y * w + x) * 4;
        out[o] = rr;
        out[o + 1] = gg;
        out[o + 2] = bb;
        out[o + 3] = src[o + 3];
      }
    }
    return { width: w, height: h, rgba: out };
  }
  return runWithMatScope((s) => {
    const src = s.fromRGBA(cv, frame.rgba, frame.width, frame.height);
    const rgb = s.mat(cv);
    const morphed = s.mat(cv);
    const dst = s.mat(cv);
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);

    const k = Math.max(3, Math.min(31, Math.round(p.ksize || 5) | 1));
    const shapeEnum =
      p.shape === 'ellipse'
        ? cv.MORPH_ELLIPSE
        : p.shape === 'cross'
          ? cv.MORPH_CROSS
          : cv.MORPH_RECT;
    const kernel = s.track(cv.getStructuringElement(shapeEnum, new cv.Size(k, k)));

    const opMap: Record<MorphologyParams['op'], number> = {
      erode: cv.MORPH_ERODE,
      dilate: cv.MORPH_DILATE,
      open: cv.MORPH_OPEN,
      close: cv.MORPH_CLOSE,
      gradient: cv.MORPH_GRADIENT,
      tophat: cv.MORPH_TOPHAT,
      blackhat: cv.MORPH_BLACKHAT
    };

    cv.morphologyEx(
      rgb,
      morphed,
      opMap[p.op] ?? cv.MORPH_ERODE,
      kernel,
      new cv.Point(-1, -1),
      Math.max(1, Math.min(10, Math.round(p.iterations || 1)))
    );
    cv.cvtColor(morphed, dst, cv.COLOR_RGB2RGBA);
    return matToFrame(dst);
  });
}

/** ⑤ 滤波、锐化、边缘与噪声 */
export function applyFilterCV(cv: any, frame: FrameBuffer, p: FilterParams): FrameBuffer {
  if (p.mode === 'noise_gaussian' || p.mode === 'noise_salt') {
    return applyNoiseFast(frame, p.mode, p.noiseAmount ?? 20);
  }
  if (!cv) {
    const w = frame.width;
    const h = frame.height;
    const src = frame.rgba;
    const out = new Uint8ClampedArray(src.length);
    const r = Math.max(1, Math.min(4, Math.floor((p.strength || 5) / 4)));
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let sr = 0, sg = 0, sb = 0, cnt = 0;
        for (let dy = -r; dy <= r; dy++) {
          const yy = Math.max(0, Math.min(h - 1, y + dy));
          for (let dx = -r; dx <= r; dx++) {
            const xx = Math.max(0, Math.min(w - 1, x + dx));
            const idx = (yy * w + xx) * 4;
            sr += src[idx]; sg += src[idx + 1]; sb += src[idx + 2]; cnt++;
          }
        }
        const o = (y * w + x) * 4;
        const br = sr / cnt, bg = sg / cnt, bb = sb / cnt;
        if (p.mode === 'usm' || p.mode === 'laplacian') {
          out[o] = Math.max(0, Math.min(255, Math.round(src[o] + (src[o] - br) * 0.9)));
          out[o + 1] = Math.max(0, Math.min(255, Math.round(src[o + 1] + (src[o + 1] - bg) * 0.9)));
          out[o + 2] = Math.max(0, Math.min(255, Math.round(src[o + 2] + (src[o + 2] - bb) * 0.9)));
        } else {
          out[o] = Math.round(br);
          out[o + 1] = Math.round(bg);
          out[o + 2] = Math.round(bb);
        }
        out[o + 3] = src[o + 3];
      }
    }
    return { width: w, height: h, rgba: out };
  }

  return runWithMatScope((s) => {
    const src = s.fromRGBA(cv, frame.rgba, frame.width, frame.height);
    const rgb = s.mat(cv);
    const out = s.mat(cv);
    const dst = s.mat(cv);
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);

    const k = Math.max(3, Math.min(31, Math.round(p.strength || 5) | 1));
    switch (p.mode) {
      case 'gaussian':
        cv.GaussianBlur(rgb, out, new cv.Size(k, k), 0);
        break;
      case 'mean':
        cv.blur(rgb, out, new cv.Size(k, k));
        break;
      case 'median':
        cv.medianBlur(rgb, out, Math.min(25, k));
        break;
      case 'bilateral':
        cv.bilateralFilter(rgb, out, Math.min(13, k), 75, 75);
        break;
      case 'usm': {
        const blurred = s.mat(cv);
        cv.GaussianBlur(rgb, blurred, new cv.Size(k, k), 0);
        const amt = 0.6 + (p.strength || 5) * 0.14;
        cv.addWeighted(rgb, 1 + amt, blurred, -amt, 0, out);
        break;
      }
      case 'laplacian': {
        const lap = s.mat(cv);
        cv.Laplacian(rgb, lap, cv.CV_16S, 3);
        const absLap = s.mat(cv);
        cv.convertScaleAbs(lap, absLap);
        const w = Math.min(1.5, 0.25 + (p.strength || 5) * 0.06);
        cv.addWeighted(rgb, 1, absLap, w, 0, out);
        break;
      }
      case 'sobel': {
        const gray = s.mat(cv);
        const gx = s.mat(cv);
        const gy = s.mat(cv);
        const ax = s.mat(cv);
        const ay = s.mat(cv);
        const mag = s.mat(cv);
        cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
        cv.Sobel(gray, gx, cv.CV_16S, 1, 0, 3);
        cv.Sobel(gray, gy, cv.CV_16S, 0, 1, 3);
        cv.convertScaleAbs(gx, ax);
        cv.convertScaleAbs(gy, ay);
        cv.addWeighted(ax, 0.5, ay, 0.5, 0, mag);
        cv.cvtColor(mag, out, cv.COLOR_GRAY2RGB);
        break;
      }
      case 'canny': {
        const gray = s.mat(cv);
        const edges = s.mat(cv);
        cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
        cv.Canny(gray, edges, p.cannyLow ?? 60, p.cannyHigh ?? 150);
        cv.cvtColor(edges, out, cv.COLOR_GRAY2RGB);
        break;
      }
      default:
        rgb.copyTo(out);
    }

    cv.cvtColor(out, dst, cv.COLOR_RGB2RGBA);
    return matToFrame(dst);
  });
}

/** ⑥ 6 大风格滤镜（素描 / 油画水彩 / 卡通化 / 怀旧胶片 / 浮雕 / 移轴摄影） */
export function applyStyleFilterCV(
  cv: any,
  frame: FrameBuffer,
  p: StyleParams & { highQuality: boolean }
): FrameBuffer {
  if (!cv) {
    const out = new Uint8ClampedArray(frame.rgba.length);
    const a = Math.max(0, Math.min(1, (p.intensity ?? 85) / 100));
    const src = frame.rgba;
    for (let i = 0; i < src.length; i += 4) {
      const r = src[i], g = src[i + 1], b = src[i + 2];
      let tr = r, tg = g, tb = b;
      if (p.preset === 'vintage') {
        tr = Math.min(255, 0.393 * r + 0.769 * g + 0.189 * b);
        tg = Math.min(255, 0.349 * r + 0.686 * g + 0.168 * b);
        tb = Math.min(255, 0.272 * r + 0.534 * g + 0.131 * b);
      } else if (p.preset === 'sketch') {
        const y = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
        tr = tg = tb = Math.min(255, Math.round(y * 1.15 + 24));
      } else {
        tr = Math.min(255, r * 1.05);
        tg = Math.min(255, g * 1.02);
        tb = Math.min(255, b * 0.96);
      }
      out[i] = Math.round(r * (1 - a) + tr * a);
      out[i + 1] = Math.round(g * (1 - a) + tg * a);
      out[i + 2] = Math.round(b * (1 - a) + tb * a);
      out[i + 3] = src[i + 3];
    }
    return { width: frame.width, height: frame.height, rgba: out };
  }
  return runWithMatScope((s) => {
    const src = s.fromRGBA(cv, frame.rgba, frame.width, frame.height);
    const rgb = s.mat(cv);
    const styled = s.mat(cv);
    const blended = s.mat(cv);
    const dst = s.mat(cv);
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB);

    if (p.preset === 'sketch') {
      const gray = s.mat(cv);
      const inv = s.mat(cv);
      const blur = s.mat(cv);
      const dodge = s.mat(cv);
      cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
      cv.bitwise_not(gray, inv);
      cv.GaussianBlur(inv, blur, new cv.Size(21, 21), 0);
      cv.bitwise_not(blur, blur);
      cv.divide(gray, blur, dodge, 256.0);
      cv.cvtColor(dodge, styled, cv.COLOR_GRAY2RGB);
    } else if (p.preset === 'oil') {
      const rounds = p.highQuality ? 4 : 2;
      let cur = s.track(rgb.clone());
      for (let i = 0; i < rounds; i++) {
        const next = s.mat(cv);
        cv.bilateralFilter(cur, next, 9, 65, 65);
        cur = next;
      }
      cur.copyTo(styled);
    } else if (p.preset === 'cartoon') {
      const smooth = s.mat(cv);
      const gray = s.mat(cv);
      const edges = s.mat(cv);
      const edgesRgb = s.mat(cv);
      cv.bilateralFilter(rgb, smooth, p.highQuality ? 11 : 7, 80, 80);
      cv.cvtColor(rgb, gray, cv.COLOR_RGB2GRAY);
      cv.medianBlur(gray, gray, 5);
      cv.adaptiveThreshold(gray, edges, 255, cv.ADAPTIVE_THRESH_MEAN_C, cv.THRESH_BINARY, 9, 6);
      cv.cvtColor(edges, edgesRgb, cv.COLOR_GRAY2RGB);
      cv.bitwise_and(smooth, edgesRgb, styled);
    } else if (p.preset === 'vintage') {
      const kernel = s.track(
        cv.matFromArray(3, 3, cv.CV_32F, [
          0.393, 0.769, 0.189,
          0.349, 0.686, 0.168,
          0.272, 0.534, 0.131
        ])
      );
      cv.transform(rgb, styled, kernel);
    } else if (p.preset === 'emboss') {
      const kernel = s.track(
        cv.matFromArray(3, 3, cv.CV_32F, [
          -2, -1, 0,
          -1, 1, 1,
          0, 1, 2
        ])
      );
      cv.filter2D(rgb, styled, -1, kernel, new cv.Point(-1, -1), 128);
    } else {
      // 移轴摄影：上下高斯虚化 + 中央清晰微缩带
      const blurred = s.mat(cv);
      cv.GaussianBlur(rgb, blurred, new cv.Size(21, 21), 0);
      rgb.copyTo(styled);
      const rows = rgb.rows;
      const cols = rgb.cols;
      for (let y = 0; y < rows; y++) {
        const dist = Math.abs(y / rows - 0.5) * 2;
        const w = Math.max(0, Math.min(1, (dist - 0.24) / 0.48));
        if (w <= 0) continue;
        const rowOff = y * cols * 3;
        for (let i = 0; i < cols * 3; i++) {
          styled.data[rowOff + i] = rgb.data[rowOff + i] * (1 - w) + blurred.data[rowOff + i] * w;
        }
      }
    }

    const a = Math.max(0, Math.min(1, (p.intensity ?? 85) / 100));
    cv.addWeighted(styled, a, rgb, 1 - a, 0, blended);
    cv.cvtColor(blended, dst, cv.COLOR_RGB2RGBA);
    return matToFrame(dst);
  });
}

/** ⑧ 几何变形（任意旋转 / 裁剪 / 分辨率缩放 / 上下左右翻转） */
export function applyGeometryCV(
  cv: any,
  frame: FrameBuffer,
  p: GeometryParams,
  opts?: { skipCrop?: boolean; isPreview?: boolean }
): FrameBuffer {
  if (!cv) {
    let w = frame.width;
    let h = frame.height;
    let rgba = new Uint8ClampedArray(frame.rgba);
    if (p.flipH || p.flipV) {
      const next = new Uint8ClampedArray(rgba.length);
      for (let y = 0; y < h; y++) {
        const sy = p.flipV ? h - 1 - y : y;
        for (let x = 0; x < w; x++) {
          const sx = p.flipH ? w - 1 - x : x;
          const di = (y * w + x) * 4;
          const si = (sy * w + sx) * 4;
          next[di] = rgba[si]; next[di + 1] = rgba[si + 1]; next[di + 2] = rgba[si + 2]; next[di + 3] = rgba[si + 3];
        }
      }
      rgba = next;
    }
    if (!opts?.skipCrop && p.crop && (p.crop.w < 0.999 || p.crop.h < 0.999 || p.crop.x > 0.001 || p.crop.y > 0.001)) {
      const rx = Math.max(0, Math.round(p.crop.x * w));
      const ry = Math.max(0, Math.round(p.crop.y * h));
      const rw = Math.max(1, Math.min(w - rx, Math.round(p.crop.w * w)));
      const rh = Math.max(1, Math.min(h - ry, Math.round(p.crop.h * h)));
      const cropped = new Uint8ClampedArray(rw * rh * 4);
      for (let y = 0; y < rh; y++) {
        const srcOff = ((ry + y) * w + rx) * 4;
        cropped.set(rgba.subarray(srcOff, srcOff + rw * 4), y * rw * 4);
      }
      w = rw; h = rh; rgba = cropped;
    }
    return { width: w, height: h, rgba };
  }
  return runWithMatScope((s) => {
    let cur = s.fromRGBA(cv, frame.rgba, frame.width, frame.height);

    if (p.flipH || p.flipV) {
      const next = s.mat(cv);
      const code = p.flipH && p.flipV ? -1 : p.flipH ? 1 : 0;
      cv.flip(cur, next, code);
      cur = next;
    }

    if (Math.abs(p.rotateDeg || 0) > 0.05) {
      const rad = (p.rotateDeg * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const newW = p.expandCanvas ? Math.round(cur.cols * cos + cur.rows * sin) : cur.cols;
      const newH = p.expandCanvas ? Math.round(cur.cols * sin + cur.rows * cos) : cur.rows;
      const center = new cv.Point(cur.cols / 2, cur.rows / 2);
      const M = s.track(cv.getRotationMatrix2D(center, -p.rotateDeg, 1.0));
      if (p.expandCanvas) {
        M.doublePtr(0, 2)[0] += (newW - cur.cols) / 2;
        M.doublePtr(1, 2)[0] += (newH - cur.rows) / 2;
      }
      const next = s.mat(cv);
      cv.warpAffine(
        cur,
        next,
        M,
        new cv.Size(newW, newH),
        cv.INTER_LINEAR,
        cv.BORDER_CONSTANT,
        new cv.Scalar(218, 228, 240, 0)
      );
      cur = next;
    }

    if (
      !opts?.skipCrop &&
      p.crop &&
      (p.crop.w < 0.999 || p.crop.h < 0.999 || p.crop.x > 0.001 || p.crop.y > 0.001)
    ) {
      const rx = Math.max(0, Math.round(p.crop.x * cur.cols));
      const ry = Math.max(0, Math.round(p.crop.y * cur.rows));
      const rw = Math.max(1, Math.min(cur.cols - rx, Math.round(p.crop.w * cur.cols)));
      const rh = Math.max(1, Math.min(cur.rows - ry, Math.round(p.crop.h * cur.rows)));
      const roi = s.track(cur.roi(new cv.Rect(rx, ry, rw, rh)));
      cur = s.track(roi.clone());
    }

    if (
      p.resizeEnabled &&
      !opts?.isPreview &&
      p.resizeWidth > 8 &&
      p.resizeHeight > 8 &&
      (p.resizeWidth !== cur.cols || p.resizeHeight !== cur.rows)
    ) {
      const next = s.mat(cv);
      const map: Record<GeometryParams['interp'], number> = {
        nearest: cv.INTER_NEAREST,
        linear: cv.INTER_LINEAR,
        cubic: cv.INTER_CUBIC,
        lanczos: cv.INTER_LANCZOS4
      };
      cv.resize(
        cur,
        next,
        new cv.Size(Math.round(p.resizeWidth), Math.round(p.resizeHeight)),
        0,
        0,
        map[p.interp] ?? cv.INTER_CUBIC
      );
      cur = next;
    }

    return matToFrame(cur);
  });
}
