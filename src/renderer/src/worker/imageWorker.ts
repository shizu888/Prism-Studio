import type {
  AdjustParams,
  ColorSpaceParams,
  CurveParams,
  FilterParams,
  GeometryParams,
  HslParams,
  ImageTelemetrySummary,
  LayerNode,
  LocalAiParams,
  MaskBufferData,
  MergeParams,
  MorphologyParams,
  PatchBufferData,
  StyleParams,
  ThresholdParams
} from '@shared/types';
import { computeHistogram, computeLayerKey, LayerPipelineCache, type FrameBuffer } from './pipelineCache';
import {
  applyAdjustFast,
  applyColorSpaceFast,
  applyCurveFast,
  applyHslFast,
  applyLocalPatchFast,
  applyMergeFast,
  blendWithMask,
  downsampleFrameFast,
  extractDominantColorsAndTelemetry
} from './fastPixelOps';
import {
  applyFilterCV,
  applyGeometryCV,
  applyMorphologyCV,
  applyStyleFilterCV,
  applyThresholdCV
} from './cvOperators';
import { applyLut3DTetrahedral, resolveLutForStyle } from './lut3d';

const cache = new LayerPipelineCache(24);
let cvInstance: any = null;
let cvReadyPromise: Promise<boolean> | null = null;
let cvInitSettled = false;

export interface RenderJob {
  kind: 'render' | 'style_thumbs';
  jobId: number;
  baseKey: string;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  layers: LayerNode[];
  activeGeometryLayerId?: string | null;
  qualityTag: 'preview' | 'full';
  isExport?: boolean;
  overlayBuffers?: Record<string, { width: number; height: number; rgba: Uint8ClampedArray }>;
  /** 预览降采样比例（0.1..1.0，默认 1.0）；导出任务忽略 */
  previewScale?: number;
  maskBuffers?: Record<string, MaskBufferData>;
  patchBuffers?: Record<string, PatchBufferData>;
}

let pendingPreviewJob: RenderJob | null = null;
const immediateQueue: RenderJob[] = [];
let isRunning = false;

function stripOwnThenable(obj: any): ((cb: (inst?: any) => void) => any) | null {
  if (!obj || (typeof obj !== 'object' && typeof obj !== 'function')) return null;
  if (!Object.prototype.hasOwnProperty.call(obj, 'then')) return null;
  const ownThen = typeof obj.then === 'function' ? obj.then : null;
  try {
    delete obj.then;
  } catch {
    try {
      obj.then = undefined;
    } catch {
      // ignore non-configurable
    }
  }
  return ownThen;
}

async function initOpenCV(scriptText?: string, scriptUrl?: string): Promise<void> {
  if (cvInstance || cvInitSettled) return;
  if (cvReadyPromise) {
    await cvReadyPromise;
    return;
  }

  cvReadyPromise = (async (): Promise<boolean> => {
    try {
      let code = scriptText;
      if (!code && scriptUrl) {
        const res = await fetch(scriptUrl);
        code = await res.text();
      }
      if (!code) {
        cvInitSettled = true;
        (self as unknown as Worker).postMessage({
          type: 'cv_ready',
          ok: false,
          error: '未读取到 OpenCV 脚本内容'
        });
        return false;
      }

      let runtimeInitialized = false;
      let resolveReady: (() => void) | null = null;
      const runtimeReady = new Promise<void>((resolve) => {
        resolveReady = () => {
          if (runtimeInitialized) return;
          runtimeInitialized = true;
          resolve();
        };
      });

      // 在 Worker 全局执行自包含 UMD 版 OpenCV.js
      (self as any).Module = {
        onRuntimeInitialized() {
          resolveReady?.();
        }
      };
      (0, eval)(code);

      let rawCv = (self as any).cv;
      if (typeof rawCv === 'function') {
        rawCv = rawCv((self as any).Module);
      }

      if (rawCv instanceof Promise) {
        const resolved = await Promise.race([
          rawCv,
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000))
        ]);
        stripOwnThenable(resolved);
        if (resolved?.Mat) cvInstance = resolved;
      } else if (rawCv) {
        // 关键修复（#022）：Emscripten UMD 版 OpenCV.js 在 Module 上定义了永不自删的
        // Module["then"]，直接 await rawCv 或 async 返回 rawCv 会触发 JS Promise 无限微任务死循环，
        // 锁死整个 Worker 渲染队列。先剥离非标准 .then，再通过回调安全等待 WASM 就绪。
        const ownThen = stripOwnThenable(rawCv);
        if (!runtimeInitialized && !rawCv.calledRun && !rawCv.Mat) {
          if (ownThen) {
            ownThen.call(rawCv, () => resolveReady?.());
          } else {
            const prev = rawCv.onRuntimeInitialized;
            rawCv.onRuntimeInitialized = () => {
              if (typeof prev === 'function') prev();
              resolveReady?.();
            };
          }
          await Promise.race([
            runtimeReady,
            new Promise<void>((resolve) => setTimeout(resolve, 8000))
          ]);
        }
        stripOwnThenable(rawCv);
        if (rawCv.Mat) {
          cvInstance = rawCv;
        }
      }

      cvInitSettled = true;
      if (cvInstance) {
        cache.clear();
      }
      (self as unknown as Worker).postMessage({
        type: 'cv_ready',
        ok: Boolean(cvInstance),
        error: cvInstance ? undefined : 'OpenCV 运行时初始化超时'
      });
      return Boolean(cvInstance);
    } catch (err) {
      cvInitSettled = true;
      (self as unknown as Worker).postMessage({
        type: 'cv_ready',
        ok: false,
        error: (err as Error).message
      });
      return false;
    }
  })();

  await cvReadyPromise;
}

if (typeof self !== 'undefined') {
  self.onmessage = (e: MessageEvent) => {
    const msg = e.data;
    if (msg?.type === 'init_cv') {
      initOpenCV(msg.scriptText, msg.scriptUrl);
      return;
    }
    if (msg?.type === 'clear_cache') {
      cache.clear();
      return;
    }

    const job = msg as RenderJob;
    if (job.isExport || job.kind === 'style_thumbs') {
      immediateQueue.push(job);
    } else {
      // Latest-only：连续拖动滑块直接覆盖未执行的旧预览任务
      pendingPreviewJob = job;
    }
    if (!isRunning) drainQueue();
  };
}

async function drainQueue(): Promise<void> {
  isRunning = true;
  while (immediateQueue.length > 0 || pendingPreviewJob) {
    const job = immediateQueue.length > 0 ? immediateQueue.shift()! : pendingPreviewJob!;
    if (job === pendingPreviewJob) pendingPreviewJob = null;

    try {
      if (cvReadyPromise && !cvInitSettled) {
        await cvReadyPromise;
      }

      if (job.kind === 'style_thumbs') {
        const presets: StyleParams['preset'][] = [
          'sketch',
          'oil',
          'cartoon',
          'vintage',
          'emboss',
          'tilt_shift'
        ];
        const base: FrameBuffer = {
          width: job.width,
          height: job.height,
          rgba: new Uint8ClampedArray(job.rgba)
        };
        const results: Record<string, Uint8ClampedArray> = {};
        const transfers: ArrayBuffer[] = [];
        for (const preset of presets) {
          const out = applyStyleFilterCV(cvInstance, base, {
            preset,
            intensity: 90,
            highQuality: false
          });
          results[preset] = out.rgba;
          transfers.push(out.rgba.buffer as ArrayBuffer);
        }
        (self as unknown as Worker).postMessage(
          {
            type: 'style_thumbs_result',
            jobId: job.jobId,
            width: job.width,
            height: job.height,
            thumbs: results
          },
          transfers
        );
        continue;
      }

      const result = executePipeline(job);
      if (!job.isExport && pendingPreviewJob) continue;

      const outRgba = new Uint8ClampedArray(result.frame.rgba);
      (self as unknown as Worker).postMessage(
        {
          type: 'render_result',
          jobId: job.jobId,
          width: result.frame.width,
          height: result.frame.height,
          rgba: outRgba,
          histogram: result.histogram,
          telemetry: result.telemetry,
          computedThreshold: result.computedThreshold
        },
        [outRgba.buffer]
      );
    } catch (err) {
      (self as unknown as Worker).postMessage({
        type: 'render_error',
        jobId: job.jobId,
        error: (err as Error).message
      });
    }
  }
  isRunning = false;
}

export function clearPipelineCache(): void {
  cache.clear();
}

export function executePipeline(job: RenderJob): {
  frame: FrameBuffer;
  histogram: ReturnType<typeof computeHistogram>;
  telemetry: ImageTelemetrySummary;
  computedThreshold?: number;
} {
  let cur: FrameBuffer = {
    width: job.width,
    height: job.height,
    rgba: new Uint8ClampedArray(job.rgba)
  };
  let hash = job.baseKey;
  let computedThreshold: number | undefined;
  let analyzeDisplayFrame: FrameBuffer | null = null;

  const effectiveScale =
    !job.isExport &&
    typeof job.previewScale === 'number' &&
    Number.isFinite(job.previewScale) &&
    job.previewScale > 0 &&
    job.previewScale < 0.99
      ? Math.max(0.05, Math.min(1, job.previewScale))
      : 1;

  if (effectiveScale < 0.99) {
    cur = downsampleFrameFast(cur, effectiveScale);
    hash = `${hash}|scale:${effectiveScale.toFixed(3)}`;
  }

  for (const layer of job.layers) {
    if (!layer.visible) continue;

    // 正在编辑某个几何层时，预览阶段跳过裁剪以实现暗边无损裁剪体验
    const skipCrop =
      !job.isExport &&
      layer.category === 'geometry' &&
      job.activeGeometryLayerId === layer.id;

    let cacheExtra = (skipCrop ? '|nocrop' : '') + (cvInstance ? '|cv1' : '|cv0');
    const layerMaskRef = layer.mask;
    const layerMaskBuf = layerMaskRef ? job.maskBuffers?.[layerMaskRef.id] : undefined;
    const lp = layer.category === 'local_ai' ? (layer.params as LocalAiParams) : undefined;
    const patchBuf = lp?.patchId ? job.patchBuffers?.[lp.patchId] : undefined;
    if (layerMaskBuf) {
      let sig = layerMaskBuf.alpha.length;
      const step = Math.max(1, (layerMaskBuf.alpha.length / 32) | 0);
      for (let k = 0; k < layerMaskBuf.alpha.length; k += step) {
        sig = (Math.imul(sig, 31) + layerMaskBuf.alpha[k]) >>> 0;
      }
      cacheExtra += `|mask:${layerMaskBuf.width}x${layerMaskBuf.height}:${sig}`;
    }
    if (patchBuf) cacheExtra += `|patch:${patchBuf.width}x${patchBuf.height}`;

    const nextHash = computeLayerKey(
      hash,
      layer.id,
      layer.category,
      layer.visible,
      layer.params,
      job.qualityTag + cacheExtra,
      layerMaskRef
    );

    const hit = cache.get(nextHash);
    if (hit && layer.category !== 'threshold') {
      if (layer.category === 'color_space' && layer.params.mode === 'analyze') {
        analyzeDisplayFrame = hit;
      } else {
        cur = hit;
        analyzeDisplayFrame = null;
      }
      hash = nextHash;
      continue;
    }

    let nextFrame = cur;
    switch (layer.category) {
      case 'adjust':
        nextFrame = applyAdjustFast(cur, layer.params as AdjustParams);
        break;
      case 'hsl':
        nextFrame = applyHslFast(cur, layer.params as HslParams);
        break;
      case 'curve':
        nextFrame = applyCurveFast(cur, layer.params as CurveParams);
        break;
      case 'local_ai':
        if (patchBuf && lp) {
          nextFrame = applyLocalPatchFast(
            cur,
            patchBuf,
            lp,
            layerMaskBuf && layerMaskRef ? { data: layerMaskBuf, ref: layerMaskRef } : undefined
          );
        }
        break;
      case 'color_space': {
        const csParams = layer.params as ColorSpaceParams;
        const csOut = applyColorSpaceFast(cur, csParams);
        if (csParams.mode === 'analyze') {
          // 分析视图不污染下游管线，仅在显示时呈现
          cache.set(nextHash, csOut);
          analyzeDisplayFrame = csOut;
          hash = nextHash;
          continue;
        }
        nextFrame = csOut;
        break;
      }
      case 'threshold': {
        const thrRes = applyThresholdCV(cvInstance, cur, layer.params as ThresholdParams);
        nextFrame = thrRes.frame;
        computedThreshold = thrRes.computedThreshold;
        break;
      }
      case 'morphology':
        nextFrame = applyMorphologyCV(cvInstance, cur, layer.params as MorphologyParams);
        break;
      case 'filter':
        nextFrame = applyFilterCV(cvInstance, cur, layer.params as FilterParams);
        break;
      case 'style': {
        const sp = layer.params as StyleParams;
        if (sp.styleMode === 'lut') {
          const lut = resolveLutForStyle(sp.lutId, sp.customCubeText);
          nextFrame = lut ? applyLut3DTetrahedral(cur, lut, sp.intensity ?? 70) : cur;
        } else {
          nextFrame = applyStyleFilterCV(cvInstance, cur, {
            ...sp,
            highQuality: job.qualityTag === 'full' || Boolean(job.isExport)
          });
        }
        break;
      }
      case 'merge': {
        const mp = layer.params as MergeParams;
        const ov = mp.overlayAssetId ? job.overlayBuffers?.[mp.overlayAssetId] : undefined;
        if (ov) {
          nextFrame = applyMergeFast(cur, ov, mp);
        }
        break;
      }
      case 'geometry':
        nextFrame = applyGeometryCV(cvInstance, cur, layer.params as GeometryParams, {
          skipCrop,
          isPreview: job.qualityTag === 'preview' && !job.isExport
        });
        break;
    }

    // 局部蒙版：仅在尺寸一致时把效果与原图按蒙版混合（local_ai 已内部处理蒙版）
    if (
      layer.category !== 'local_ai' &&
      layer.category !== 'geometry' &&
      layerMaskRef &&
      layerMaskBuf &&
      nextFrame.width === cur.width &&
      nextFrame.height === cur.height
    ) {
      nextFrame = blendWithMask(cur, nextFrame, layerMaskBuf, layerMaskRef);
    }

    cur = nextFrame;
    analyzeDisplayFrame = null;
    cache.set(nextHash, cur);
    hash = nextHash;
  }

  const finalFrame = analyzeDisplayFrame ?? cur;
  const histogram = computeHistogram(finalFrame.rgba);
  const telemetry = extractDominantColorsAndTelemetry(
    finalFrame.rgba,
    finalFrame.width,
    finalFrame.height,
    histogram
  );
  return { frame: finalFrame, histogram, telemetry, computedThreshold };
}
