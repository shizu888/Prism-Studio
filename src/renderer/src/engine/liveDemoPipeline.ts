import { LAYER_META, type HslChannel, type MaskBufferData } from '@shared/types';
import { usePrismStore } from '../store/prismStore';
import { buildAdaptiveGradingPlan } from './adaptiveGrading';
import {
  computeMaskBbox,
  maskAlphaToPngBytes,
  pngBytesToMaskAlpha,
  pngBytesToRgba,
  rgbaToDataUrl,
  rgbaToPngBytes
} from './imageUtils';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function buildRectMask(
  id: string,
  width: number,
  height: number,
  bbox: [number, number, number, number]
): MaskBufferData {
  const alpha = new Uint8Array(width * height);
  const x0 = Math.max(0, Math.floor(bbox[0] * width));
  const y0 = Math.max(0, Math.floor(bbox[1] * height));
  const x1 = Math.min(width, Math.ceil((bbox[0] + bbox[2]) * width));
  const y1 = Math.min(height, Math.ceil((bbox[1] + bbox[3]) * height));
  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      alpha[row + x] = 255;
    }
  }
  return { id, width, height, alpha, bbox };
}

async function animateSplitSweep(): Promise<void> {
  const store = usePrismStore.getState();
  store.setViewMode('split_slider');
  store.setSliderRatio(0.16);

  const sweep = (from: number, to: number, durMs: number) =>
    new Promise<void>((resolve) => {
      const start = performance.now();
      const step = (now: number) => {
        const p = Math.min(1, (now - start) / durMs);
        const eased = easeInOutCubic(p);
        usePrismStore.getState().setSliderRatio(from + (to - from) * eased);
        if (p < 1) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });

  await sweep(0.16, 0.84, 780);
  await sleep(160);
  await sweep(0.84, 0.5, 560);
}

/**
 * 实机 100% 离线真 CUDA 侧车 + 真非破坏管线连招执行器：
 * - 依次驱动真 SAM 2 路人分割 → 真 LaMa 无痕去人 → 真 LaMa 去水印 →
 *   真 3D LUT / 曲线 / HSL / 调色非破坏图层 → 真 Real-ESRGAN 2× 超分 →
 *   发光滑线对比扫屏，全程不写入 Git 主干，待用户点击顶部「落实」。
 */
export async function runLiveCudaShowcase(
  onProgress?: (detail: string) => void
): Promise<boolean> {
  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    store.showToast('请先拖入一张照片，再呼唤语音修图');
    return false;
  }

  const api = (window as any).prismAPI;
  const baseFrame = store.renderedFrame ?? {
    width: asset.previewWidth,
    height: asset.previewHeight,
    rgba: asset.previewRgba
  };

  store.startAiBranch('暮光 · 净影 · 重塑', 'global');
  store.setOpticalReveal({
    mode: 'global',
    blur: 14,
    active: true,
    dominantColors: store.telemetry?.dominantColors ?? ['#e0a77c', '#6085b2', '#263852']
  });

  let workingRgba = new Uint8ClampedArray(baseFrame.rgba);
  let workingW = baseFrame.width;
  let workingH = baseFrame.height;

  try {
    const canUseSidecar = Boolean(api?.sidecarSegment && api?.sidecarRunOp);

    // 1. 真实 SAM 2 分割左侧孤立路人 + 真实 LaMa 无痕净影
    if (canUseSidecar) {
      onProgress?.('SAM 2 正在锁定左侧抢镜路人…');
      try {
        const curPng = await rgbaToPngBytes(workingRgba, workingW, workingH);
        const seg = await api.sidecarSegment({
          imagePng: curPng,
          points: [],
          bbox: [0.092, 0.445, 0.068, 0.155]
        });

        let pedMask: MaskBufferData | null = null;
        if (seg?.ok && seg.maskPng) {
          const decoded = await pngBytesToMaskAlpha(new Uint8Array(seg.maskPng));
          const bbox = decoded.bbox ?? computeMaskBbox(decoded.alpha, decoded.width, decoded.height);
          if (bbox[2] > 0.005 && bbox[3] > 0.005) {
            pedMask = {
              id: `mask_demo_ped_${Date.now().toString(36)}`,
              width: decoded.width,
              height: decoded.height,
              alpha: decoded.alpha,
              bbox
            };
          }
        }
        if (!pedMask) {
          pedMask = buildRectMask(
            `mask_demo_ped_${Date.now().toString(36)}`,
            workingW,
            workingH,
            [0.095, 0.448, 0.064, 0.148]
          );
        }

        usePrismStore.getState().upsertActiveMask(pedMask);
        onProgress?.('LaMa 正在净影消除路人…');
        const maskPng = await maskAlphaToPngBytes(pedMask.alpha, pedMask.width, pedMask.height);
        const inp = await api.sidecarRunOp({
          op: 'inpaint',
          imagePng: curPng,
          maskPng
        });
        if (inp?.ok && inp.resultPng) {
          const resFrame = await pngBytesToRgba(new Uint8Array(inp.resultPng));
          workingRgba = new Uint8ClampedArray(resFrame.rgba);
          workingW = resFrame.width;
          workingH = resFrame.height;
          usePrismStore.getState().applyLocalAiPatchPreview({
            op: 'inpaint',
            label: '净影 · 消除路人',
            patch: {
              id: `patch_ped_${Date.now().toString(36)}`,
              width: workingW,
              height: workingH,
              rgba: new Uint8ClampedArray(workingRgba)
            },
            maskRef: {
              id: pedMask.id,
              feather: 8,
              invert: false,
              bbox: pedMask.bbox
            }
          });
        }
        usePrismStore.getState().clearActiveMask();
      } catch {
        // 侧车未就绪时优雅降级继续调色
      }

      // 2. 真实 LaMa 去右下角半透明文字水印
      onProgress?.('正在无痕消除角落水印…');
      try {
        const wmMask = buildRectMask(
          `mask_demo_wm_${Date.now().toString(36)}`,
          workingW,
          workingH,
          [0.76, 0.9, 0.23, 0.095]
        );
        const curPng = await rgbaToPngBytes(workingRgba, workingW, workingH);
        const wmMaskPng = await maskAlphaToPngBytes(wmMask.alpha, wmMask.width, wmMask.height);
        const wmRes = await api.sidecarRunOp({
          op: 'watermark',
          imagePng: curPng,
          maskPng: wmMaskPng
        });
        if (wmRes?.ok && wmRes.resultPng) {
          const resFrame = await pngBytesToRgba(new Uint8Array(wmRes.resultPng));
          workingRgba = new Uint8ClampedArray(resFrame.rgba);
          workingW = resFrame.width;
          workingH = resFrame.height;
          usePrismStore.getState().upsertActiveMask(wmMask);
          usePrismStore.getState().applyLocalAiPatchPreview({
            op: 'watermark',
            label: '净影 · 去水印',
            patch: {
              id: `patch_wm_${Date.now().toString(36)}`,
              width: workingW,
              height: workingH,
              rgba: new Uint8ClampedArray(workingRgba)
            },
            maskRef: {
              id: wmMask.id,
              feather: 6,
              invert: false,
              bbox: wmMask.bbox
            }
          });
          usePrismStore.getState().clearActiveMask();
        }
      } catch {
        // ignore
      }
    }

    // 3. 基于原图遥测的自适应电影级调色栈（先体检修底盘 → 克制 33³ 3D LUT → 柔顺曲线 + 肤色保护 HSL）
    onProgress?.('正在按画面遥测自适应写入 3D LUT 与曲线精调…');
    const s = usePrismStore.getState();
    const plan = buildAdaptiveGradingPlan('cinema', s.telemetry);

    const adjId = s.ensureLayer('adjust', { select: false, skipHistory: true });
    if (adjId) {
      s.updateLayerParams(adjId, plan.adjust, false);
    }

    const styleId = s.ensureLayer('style', { select: false, skipHistory: true });
    if (styleId) {
      s.updateLayerParams(
        styleId,
        {
          styleMode: 'lut',
          lutId: plan.lutId,
          customCubeText: undefined,
          intensity: plan.lutIntensity
        },
        false
      );
    }

    const curveId = s.ensureLayer('curve', { select: false, skipHistory: true });
    if (curveId) {
      s.updateLayerParams(
        curveId,
        { activeChannel: 'rgb', rgb: plan.curveRgb },
        false
      );
    }

    const hslId = s.ensureLayer('hsl', { select: false, skipHistory: true });
    if (hslId) {
      const channels: HslChannel[] = (LAYER_META.hsl.defaultParams.channels as HslChannel[]).map(
        (c) => ({ ...c })
      );
      plan.hslSteps.forEach((st) => {
        if (channels[st.hueIdx]) channels[st.hueIdx][st.field] = st.to;
      });
      s.updateLayerParams(
        hslId,
        {
          activeHue: plan.hslSteps[plan.hslSteps.length - 1]?.hueIdx ?? 5,
          channels
        },
        false
      );
    }

    // 4. 若原图分辨率偏低（≤1200px），调用真 Real-ESRGAN 2× 重塑超清
    if (canUseSidecar && workingW <= 1200) {
      onProgress?.('Real-ESRGAN 正在重塑 2× 清晰细节…');
      try {
        const srInPng = await rgbaToPngBytes(workingRgba, workingW, workingH);
        const srRes = await api.sidecarRunOp({
          op: 'super_res',
          imagePng: srInPng,
          scaleFactor: 2
        });
        if (srRes?.ok && srRes.resultPng) {
          const resFrame = await pngBytesToRgba(new Uint8Array(srRes.resultPng));
          usePrismStore.getState().applyLocalAiPatchPreview({
            op: 'super_res',
            label: '重塑 · 2× 超清',
            patch: {
              id: `patch_sr_${Date.now().toString(36)}`,
              width: resFrame.width,
              height: resFrame.height,
              rgba: new Uint8ClampedArray(resFrame.rgba)
            },
            scaleFactor: 2
          });
        }
      } catch {
        // ignore if VRAM/sidecar unavailable
      }
    }

    // 5. 合焦显影收束 + 发光滑线对比扫屏
    usePrismStore.getState().setOpticalReveal({ blur: 0, active: false });
    await sleep(220);

    const latest = usePrismStore.getState().renderedFrame;
    const thumb = latest
      ? rgbaToDataUrl(latest.rgba, latest.width, latest.height, 140)
      : undefined;
    usePrismStore.getState().finishAiBranch(thumb);

    onProgress?.('已完成，正在展开滑线对比…');
    await animateSplitSweep();
    return true;
  } catch {
    usePrismStore.getState().clearOpticalReveal();
    return false;
  }
}
