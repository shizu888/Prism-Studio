/**
 * Prism Studio · 渲染进程 MCP 工具执行桥（Phase E / Task D5）
 *
 * 接收 Electron 主进程内置 MCP Server 转发的 8 个原子工具调用，
 * 直接驱动 prismStore、WebGL2 光学显影、本地智能引擎与离屏对比图截取，
 * 全程严守「预览不入 Git，调用 prism_present_preview 后由人工点击落实/退回」纪律。
 */

import type {
  PrismApplyLayerInput,
  PrismApplyLayerOutput,
  PrismCaptureCompareInput,
  PrismCaptureCompareOutput,
  PrismCreateMaskInput,
  PrismCreateMaskOutput,
  PrismGetTelemetryInput,
  PrismGetTelemetryOutput,
  PrismManageLayerInput,
  PrismManageLayerOutput,
  PrismMcpToolName,
  PrismNormBBox,
  PrismPresentPreviewInput,
  PrismPresentPreviewOutput,
  PrismRunCudaOpInput,
  PrismRunCudaOpOutput,
  PrismSetViewInput,
  PrismSetViewOutput
} from '@shared/mcpContract';
import { PRISM_MCP_TOOLS } from '@shared/mcpContract';
import {
  LAYER_META,
  type CurvePoint,
  type HslChannel,
  type LayerCategory,
  type LocalAiOpType,
  type MaskBufferData,
  type WorkspaceGroup,
  type WorkspaceSubTab
} from '@shared/types';
import { sectionForLayer, usePrismStore } from '../store/prismStore';
import { aiVirtualCursor } from './aiVirtualCursor';
import {
  computeMaskBbox,
  maskAlphaToPngBytes,
  pngBytesToMaskAlpha,
  pngBytesToRgba,
  rgbaToDataUrl,
  rgbaToPngBytes
} from './imageUtils';
import { workerClient } from './workerClient';
import {
  getCleanupRegionSummary,
  mergeRegionsToMask
} from './cleanupRecognition';

const OP_LABELS: Record<LocalAiOpType, string> = {
  inpaint: '局部消除',
  watermark: '局部去印',
  skin_retouch: '局部磨皮',
  super_res: '高清超分'
};

function pauseMs(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

function formatLayerParam(category: LayerCategory, key: string, raw: number): number {
  if (key === 'exposure' || key === 'rotateDeg') return Number(raw.toFixed(1));
  if (key === 'gamma' || key === 'scale' || key === 'claheClip') return Number(raw.toFixed(2));
  if (category === 'morphology' && key === 'ksize') return Math.max(3, Math.round(raw) | 1);
  if (category === 'filter' && key === 'strength') return Math.max(1, Math.round(raw) | 1);
  return Math.round(raw);
}

async function navigateWithCursor(
  group: WorkspaceGroup,
  subTab?: WorkspaceSubTab,
  animate = true
): Promise<void> {
  const s0 = usePrismStore.getState();
  s0.setParamsCollapsed(false);
  if (!animate) {
    s0.setWorkspaceSection(group, subTab);
    return;
  }
  let switched = false;
  if (s0.workspaceGroup !== group) {
    await aiVirtualCursor.glideToSelector(`[data-prism-target="group:${group}"]`, 190, true);
    usePrismStore.getState().setWorkspaceGroup(group);
    switched = true;
  }
  if (subTab && usePrismStore.getState().workspaceSubTab !== subTab) {
    await aiVirtualCursor.glideToSelector(`[data-prism-target="subtab:${subTab}"]`, 165, true);
    usePrismStore.getState().setWorkspaceSubTab(subTab);
    switched = true;
  }
  if (switched) {
    await pauseMs(45);
  }
}

function buildBboxMask(
  id: string,
  width: number,
  height: number,
  bbox: PrismNormBBox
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

function semanticToSeed(
  semantic: NonNullable<PrismCreateMaskInput['semantic']>
): { points: Array<{ x: number; y: number; label: 0 | 1 }>; fallbackBbox: PrismNormBBox } {
  switch (semantic) {
    case 'sky':
      return {
        points: [
          { x: 0.5, y: 0.14, label: 1 },
          { x: 0.22, y: 0.16, label: 1 },
          { x: 0.5, y: 0.84, label: 0 }
        ],
        fallbackBbox: [0, 0, 1, 0.42]
      };
    case 'face':
      return {
        points: [{ x: 0.5, y: 0.3, label: 1 }],
        fallbackBbox: [0.3, 0.12, 0.4, 0.38]
      };
    case 'person':
      return {
        points: [
          { x: 0.5, y: 0.35, label: 1 },
          { x: 0.5, y: 0.65, label: 1 }
        ],
        fallbackBbox: [0.22, 0.1, 0.56, 0.85]
      };
    case 'watermark':
      return {
        points: [{ x: 0.88, y: 0.9, label: 1 }],
        fallbackBbox: [0.72, 0.82, 0.26, 0.16]
      };
  }
}

async function handleGetTelemetry(input: PrismGetTelemetryInput): Promise<PrismGetTelemetryOutput> {
  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    throw new Error('当前工作台尚未载入图片，请先导入或选择一张素材');
  }
  aiVirtualCursor.wake();
  await aiVirtualCursor.glideToSelector('[data-prism-target="canvas:stage"]', 180, false);
  aiVirtualCursor.enterIdleHover();
  const tel = store.telemetry ?? {
    width: asset.previewWidth,
    height: asset.previewHeight,
    dominantColors: ['#c8b7a6', '#7289a6', '#334155'] as [string, string, string],
    highlightClipRatio: 0,
    shadowClipRatio: 0,
    lumaPercentiles: { p05: 18, p25: 68, p50: 128, p75: 186, p95: 238 }
  };
  const includeMask = input.includeMaskBbox !== false;
  const activeMask = store.activeMaskId ? asset.masks[store.activeMaskId] : undefined;
  return {
    ...tel,
    layers: asset.layers,
    activeMaskBbox: includeMask && activeMask ? activeMask.bbox : null,
    cleanupBlocks: getCleanupRegionSummary(asset.id)
  };
}

async function handleCreateMask(input: PrismCreateMaskInput): Promise<PrismCreateMaskOutput> {
  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    throw new Error('当前工作台尚未载入图片');
  }

  const maskId = `mask_mcp_${Date.now().toString(36)}`;
  const hasBlockIds = Boolean(input.blockIds && input.blockIds.length > 0);
  if (
    input.semantic === 'watermark' &&
    !hasBlockIds &&
    !(input.points && input.points.length > 0) &&
    !input.bbox
  ) {
    throw new Error(
      '水印定位缺少依据：请先根据画面给出准确 bbox 或点选坐标，禁止默认右下角猜测以免误伤其他区域'
    );
  }
  const seed = input.semantic && input.semantic !== 'watermark' ? semanticToSeed(input.semantic) : null;
  const points = input.points && input.points.length > 0 ? input.points : seed?.points ?? [];
  const bboxHint = input.bbox ?? seed?.fallbackBbox;

  aiVirtualCursor.wake();
  await navigateWithCursor('retouch', 'local', true);
  await aiVirtualCursor.traceCanvasMask(
    points.length > 0 ? points : undefined,
    bboxHint
  );

  const api = (window as any).prismAPI;
  const latestStore = usePrismStore.getState();
  const latestAsset = latestStore.activeAssetId ? latestStore.assets[latestStore.activeAssetId] : asset;
  const baseFrame = latestStore.renderedFrame ?? {
    width: latestAsset.previewWidth,
    height: latestAsset.previewHeight,
    rgba: latestAsset.previewRgba
  };

  if (hasBlockIds && input.blockIds) {
    const merged = mergeRegionsToMask(
      asset.id,
      input.blockIds,
      baseFrame.width,
      baseFrame.height
    );
    if (!merged) {
      throw new Error('未找到指定清理识别区块（识别可能仍在后台进行，请稍后重试或改用 bbox/points）');
    }
    usePrismStore.getState().upsertActiveMask(merged);
    aiVirtualCursor.enterIdleHover();
    return { maskId: merged.id, bbox: merged.bbox };
  }

  if (api?.sidecarSegment && (points.length > 0 || input.bbox)) {
    try {
      const imagePng = await rgbaToPngBytes(baseFrame.rgba, baseFrame.width, baseFrame.height);
      const res = await api.sidecarSegment({
        imagePng,
        points,
        bbox: input.bbox
      });
      if (res?.ok && res.maskPng) {
        const decoded = await pngBytesToMaskAlpha(res.maskPng);
        const bbox: PrismNormBBox = res.bbox ?? decoded.bbox;
        usePrismStore.getState().upsertActiveMask({
          id: maskId,
          width: decoded.width,
          height: decoded.height,
          alpha: decoded.alpha,
          bbox
        });
        aiVirtualCursor.enterIdleHover();
        return { maskId, bbox };
      }
    } catch {
      // 侧车未就绪时优雅回退至几何包围盒蒙版
    }
  }

  const fallbackBbox: PrismNormBBox | undefined = bboxHint;
  if (input.semantic === 'watermark' && !fallbackBbox) {
    throw new Error('水印蒙版创建失败：请提供水印所在区域的 bbox 后重试');
  }
  const rectMask = buildBboxMask(
    maskId,
    latestAsset.previewWidth,
    latestAsset.previewHeight,
    fallbackBbox ?? [0.2, 0.2, 0.6, 0.6]
  );
  usePrismStore.getState().upsertActiveMask(rectMask);
  aiVirtualCursor.enterIdleHover();
  return { maskId, bbox: fallbackBbox ?? [0.2, 0.2, 0.6, 0.6] };
}

async function handleApplyLayer(input: PrismApplyLayerInput): Promise<PrismApplyLayerOutput> {
  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    throw new Error('当前工作台尚未载入图片');
  }

  const shouldAnimate = input.animate !== false;

  if (!store.aiBranch) {
    store.startAiBranch('AI · 精调', 'global');
  }

  // 清晰实时调参：拖动滑块期间保持画面清晰实时变化，不施加全图光学模糊
  store.setPreviewScale(1.0);
  store.setOpticalReveal({ blur: 0, active: false });

  if (shouldAnimate) {
    aiVirtualCursor.wake();
  }

  // 右侧工作台大类与子标签同步跟随当前图层（支持全部 5 大类 × 12 子标签）
  const targetSec = sectionForLayer({ category: input.category, params: input.params || {} });
  await navigateWithCursor(targetSec.group, targetSec.subTab, shouldAnimate);

  const curStore = usePrismStore.getState();
  const curAsset = curStore.activeAssetId ? curStore.assets[curStore.activeAssetId] : null;
  if (!curAsset) {
    throw new Error('当前工作台尚未载入图片');
  }

  let targetLayerId = input.layerId;
  const existing = targetLayerId
    ? curAsset.layers.find((l) => l.id === targetLayerId)
    : undefined;

  if (!existing) {
    const ensured = curStore.ensureLayer(input.category, {
      select: true,
      skipHistory: true,
      initialParams: shouldAnimate ? undefined : input.params,
      matchSubTab: targetSec.subTab
    });
    if (!ensured) throw new Error(`无法创建图层：${input.category}`);
    targetLayerId = ensured;
  } else {
    curStore.selectLayer(existing.id);
  }

  if (input.mask && targetLayerId) {
    usePrismStore.getState().updateLayerMaskRef(targetLayerId, input.mask, false);
  }

  const params = input.params;
  if (targetLayerId && params && typeof params === 'object') {
    if (!shouldAnimate) {
      usePrismStore.getState().updateLayerParams(targetLayerId, params, false);
    } else {
      const readLayerParams = (): Record<string, any> => {
        const s = usePrismStore.getState();
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        return (a?.layers.find((l) => l.id === targetLayerId)?.params ?? {}) as Record<string, any>;
      };

      if (input.category === 'hsl' && Array.isArray(params.channels)) {
        const defaultChannels = LAYER_META.hsl.defaultParams.channels as HslChannel[];
        const prevRaw = readLayerParams().channels;
        const working: HslChannel[] = (Array.isArray(prevRaw) ? prevRaw : defaultChannels).map(
          (c: HslChannel) => ({ ...c })
        );
        const targetChannels = params.channels as HslChannel[];
        let movedAny = false;
        for (let idx = 0; idx < Math.min(working.length, targetChannels.length); idx++) {
          const curCh = working[idx];
          const nextCh = targetChannels[idx];
          if (!nextCh) continue;
          const fields = (['h', 's', 'l'] as const).filter(
            (f) => typeof nextCh[f] === 'number' && Number(nextCh[f]) !== Number(curCh[f] ?? 0)
          );
          if (fields.length === 0) continue;
          movedAny = true;
          await aiVirtualCursor.glideToSelector(`[data-prism-thumb="hsl:hue.${idx}"]`, 180, true);
          usePrismStore.getState().updateLayerParams(
            targetLayerId,
            { activeHue: idx, channels: working.map((c) => ({ ...c })) },
            false
          );
          await pauseMs(35);
          for (const f of fields) {
            const oldV = Number(curCh[f] ?? 0);
            const newV = Number(nextCh[f]);
            await aiVirtualCursor.dragSlider(`slider:hsl.${f}`, oldV, newV, 210, (raw) => {
              working[idx] = { ...working[idx], [f]: Math.round(raw) };
              usePrismStore.getState().updateLayerParams(
                targetLayerId!,
                { activeHue: idx, channels: working.map((c) => ({ ...c })) },
                false
              );
            });
          }
        }
        if (!movedAny) {
          await aiVirtualCursor.glideToSelector(
            `[data-prism-target="subtab:${targetSec.subTab}"]`,
            165,
            true
          );
        }
        usePrismStore.getState().updateLayerParams(targetLayerId, params, false);
      } else if (input.category === 'curve') {
        const channelsToAnimate = (['rgb', 'r', 'g', 'b'] as const).filter((ch) =>
          Array.isArray(params[ch])
        );
        const startChannel = (
          typeof params.activeChannel === 'string' &&
          ['rgb', 'r', 'g', 'b'].includes(params.activeChannel)
            ? params.activeChannel
            : channelsToAnimate[0] ?? 'rgb'
        ) as 'rgb' | 'r' | 'g' | 'b';

        if (channelsToAnimate.length === 0) {
          await aiVirtualCursor.glideToSelector(
            `[data-prism-target="curve:ch.${startChannel}"]`,
            165,
            true
          );
        } else {
          const ordered = channelsToAnimate.includes(startChannel)
            ? [startChannel, ...channelsToAnimate.filter((c) => c !== startChannel)]
            : channelsToAnimate;
          for (const ch of ordered) {
            const prevRaw = readLayerParams()[ch];
            const prevPts: CurvePoint[] = Array.isArray(prevRaw)
              ? prevRaw.map((p: CurvePoint) => ({ ...p }))
              : (LAYER_META.curve.defaultParams[ch] as CurvePoint[]).map((p) => ({ ...p }));
            const nextPts = (params[ch] as CurvePoint[]).map((p) => ({ ...p }));
            await aiVirtualCursor.glideToSelector(`[data-prism-target="curve:ch.${ch}"]`, 165, true);
            usePrismStore.getState().updateLayerParams(targetLayerId, { activeChannel: ch }, false);
            await pauseMs(35);
            await aiVirtualCursor.animateCurve(ch, prevPts, nextPts, 280, (interpPts) => {
              usePrismStore.getState().updateLayerParams(
                targetLayerId!,
                { activeChannel: ch, [ch]: interpPts },
                false
              );
            });
          }
        }
        usePrismStore.getState().updateLayerParams(targetLayerId, params, false);
      } else {
        const defaultParams = (LAYER_META[input.category]?.defaultParams ?? {}) as Record<string, any>;
        const nonNumericPatch: Record<string, any> = {};
        const numericTargets: Array<[string, number, number]> = [];
        const currentParams = readLayerParams();

        for (const [k, v] of Object.entries(params)) {
          if (typeof v === 'number' && Number.isFinite(v)) {
            const startVal = Number(currentParams[k] ?? defaultParams[k] ?? 0);
            if (Math.abs(v - startVal) > 1e-4) {
              numericTargets.push([k, startVal, v]);
            }
          } else {
            nonNumericPatch[k] = v;
          }
        }

        if (Object.keys(nonNumericPatch).length > 0) {
          usePrismStore.getState().updateLayerParams(targetLayerId, nonNumericPatch, false);
          await pauseMs(40);
        }

        if (numericTargets.length > 0) {
          const dragMs = numericTargets.length > 5 ? 165 : 220;
          for (const [k, startVal, targetVal] of numericTargets) {
            const thumbKey = `slider:${input.category}.${k}`;
            await aiVirtualCursor.dragSlider(thumbKey, startVal, targetVal, dragMs, (raw) => {
              usePrismStore.getState().updateLayerParams(
                targetLayerId!,
                { [k]: formatLayerParam(input.category, k, raw) },
                false
              );
            });
          }
        } else {
          await aiVirtualCursor.glideToSelector(
            `[data-prism-target="subtab:${targetSec.subTab}"]`,
            165,
            true
          );
        }

        // 确保最终落点精确无浮点/取整偏差
        usePrismStore.getState().updateLayerParams(targetLayerId, params, false);
      }

      aiVirtualCursor.enterIdleHover();
    }
  } else if (shouldAnimate) {
    aiVirtualCursor.enterIdleHover();
  }

  return { layerId: targetLayerId!, ok: true };
}

async function handleRunCudaOp(input: PrismRunCudaOpInput): Promise<PrismRunCudaOpOutput> {
  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    throw new Error('当前工作台尚未载入图片');
  }

  const api = (window as any).prismAPI;
  if (!api?.sidecarRunOp) {
    throw new Error('本地显卡引擎通道不可用');
  }

  const isSuperRes = input.op === 'super_res';
  const needsMask = input.op === 'inpaint' || input.op === 'watermark';
  if (needsMask && !input.maskId) {
    throw new Error('缺少选区：请先调用 prism_create_mask 创建准确蒙版，并传入 maskId');
  }
  const resolvedMaskId = isSuperRes ? undefined : input.maskId;
  const maskData = resolvedMaskId ? asset.masks[resolvedMaskId] : undefined;
  if (needsMask) {
    if (!maskData) throw new Error('指定蒙版不存在，请重新创建选区');
    let activeCount = 0;
    for (let i = 0; i < maskData.alpha.length; i++) {
      if (maskData.alpha[i] > 16) activeCount++;
    }
    const ratio = activeCount / Math.max(1, maskData.width * maskData.height);
    if (activeCount === 0) throw new Error('蒙版为空，请重新选择目标区域');
    if (input.op === 'watermark' && ratio > 0.15) {
      throw new Error(`水印蒙版过大（${(ratio * 100).toFixed(1)}%），请收紧到水印本体，避免误伤其他区域`);
    }
    if (input.op === 'inpaint' && ratio > 0.55) {
      throw new Error(`消除蒙版过大（${(ratio * 100).toFixed(1)}%），请缩小选区后重试`);
    }
  }
  const opLabel = OP_LABELS[input.op] ?? '局部精修';
  const existingSuperRes = isSuperRes
    ? [...asset.layers].reverse().find((l) => l.category === 'local_ai' && l.params?.op === 'super_res')
    : undefined;

  aiVirtualCursor.wake();
  await navigateWithCursor('retouch', isSuperRes ? 'super_res' : 'local', true);

  if (isSuperRes) {
    if (input.scaleFactor === 2 || input.scaleFactor === 4) {
      await aiVirtualCursor.glideToSelector(
        `[data-prism-target="cuda:super_res_scale_${input.scaleFactor}"]`,
        150,
        true
      );
    }
    await aiVirtualCursor.glideToSelector('[data-prism-target="cuda:super_res"]', 180, true);
  } else {
    await aiVirtualCursor.glideToSelector(`[data-prism-target="cuda:${input.op}"]`, 180, true);
  }

  const sNow = usePrismStore.getState();
  sNow.setLocalOpRunning(true);
  if (!sNow.aiBranch) {
    sNow.startAiBranch(`AI · ${opLabel}`, isSuperRes || !maskData ? 'global' : 'local', opLabel);
  }
  sNow.setOpticalReveal({
    mode: isSuperRes || !maskData ? 'global' : 'local',
    blur: isSuperRes ? 14 : 18,
    dominantColors: sNow.telemetry?.dominantColors ?? ['#c8b7a6', '#7289a6', '#334155'],
    maskId: isSuperRes ? undefined : maskData?.id,
    active: true
  });

  await aiVirtualCursor.glideToSelector('[data-prism-target="canvas:stage"]', 180, false);
  aiVirtualCursor.enterIdleHover();

  try {
    const curStore = usePrismStore.getState();
    const curAsset = curStore.activeAssetId ? curStore.assets[curStore.activeAssetId] : asset;
    const sf = input.scaleFactor ?? 2;
    let srcFrame = curStore.renderedFrame ?? {
      width: curAsset.previewWidth,
      height: curAsset.previewHeight,
      rgba: curAsset.previewRgba
    };
    // 超分优先喂入原图高清底图，避免只对最长边 1600 的预览图放大后丢失细节
    if (
      isSuperRes &&
      curAsset.fullRgba &&
      curAsset.width > curAsset.previewWidth &&
      Math.max(curAsset.width, curAsset.height) <= (sf >= 4 ? 1440 : 2048)
    ) {
      try {
        const baseLayers = curAsset.layers.filter((l) => l.id !== existingSuperRes?.id);
        const baseRes = await workerClient.renderHighResExport({
          baseKey: `${curAsset.id}_agent_full_sr`,
          width: curAsset.width,
          height: curAsset.height,
          rgba: curAsset.fullRgba,
          layers: baseLayers,
          maskBuffers: curAsset.masks,
          patchBuffers: curAsset.patches
        });
        srcFrame = { width: baseRes.width, height: baseRes.height, rgba: baseRes.rgba };
      } catch {
        // 保留当前渲染帧降级
      }
    }
    const imagePng = await rgbaToPngBytes(srcFrame.rgba, srcFrame.width, srcFrame.height);
    const maskPng = maskData
      ? await maskAlphaToPngBytes(maskData.alpha, maskData.width, maskData.height)
      : undefined;

    const res = await api.sidecarRunOp({
      op: input.op,
      imagePng,
      maskPng,
      scaleFactor: isSuperRes ? sf : input.scaleFactor,
      texturePreserve: input.texturePreserve
    });

    if (!res?.ok || !res.resultPng) {
      throw new Error(res?.error || `${opLabel}执行失败`);
    }

    const decoded = await pngBytesToRgba(res.resultPng);
    const patchId = `patch_mcp_${Date.now().toString(36)}`;
    const latestAfterOp = usePrismStore.getState();
    const maskRef = maskData
      ? {
          id: maskData.id,
          // AI 修补补丁已在侧车严格按蒙版回填；图层合成不再二次内羽化，防止原目标轮廓残留成虚影
          feather: 0,
          invert: false,
          bbox: maskData.bbox
        }
      : undefined;

    const layerId = latestAfterOp.applyLocalAiPatchPreview({
      op: input.op,
      label: opLabel,
      patch: {
        id: patchId,
        width: decoded.width,
        height: decoded.height,
        rgba: decoded.rgba
      },
      maskRef,
      scaleFactor: isSuperRes ? sf : input.scaleFactor,
      texturePreserve: input.texturePreserve,
      replaceLayerId: existingSuperRes?.id
    });

    if (!layerId) {
      throw new Error('应用局部修补预览失败');
    }

    if (input.op === 'inpaint' || input.op === 'watermark') {
      usePrismStore.getState().clearActiveMask();
    }

    usePrismStore.getState().setOpticalReveal({ blur: 0, active: false });
    return { layerId, patchId, ok: true };
  } catch (err) {
    const st = usePrismStore.getState();
    st.setOpticalReveal({ blur: 0, active: false, mode: 'none' });
    if (st.aiBranch?.running) st.finishAiBranch();
    throw err;
  } finally {
    usePrismStore.getState().setLocalOpRunning(false);
    aiVirtualCursor.enterIdleHover();
  }
}

async function handleCaptureCompare(
  input: PrismCaptureCompareInput
): Promise<PrismCaptureCompareOutput> {
  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    throw new Error('当前工作台尚未载入图片');
  }
  aiVirtualCursor.wake();
  aiVirtualCursor.enterIdleHover();

  const after = store.renderedFrame ?? {
    width: asset.previewWidth,
    height: asset.previewHeight,
    rgba: asset.previewRgba
  };

  const maxEdge = Math.max(256, Math.min(2048, Math.round(input.maxEdge ?? 1024)));
  const gap = 8;
  const rawW = asset.previewWidth + after.width + gap;
  const rawH = Math.max(asset.previewHeight, after.height);
  const scale = Math.min(1, maxEdge / Math.max(rawW, rawH));
  const outW = Math.max(2, Math.round(rawW * scale));
  const outH = Math.max(2, Math.round(rawH * scale));

  const leftCanvas = document.createElement('canvas');
  leftCanvas.width = asset.previewWidth;
  leftCanvas.height = asset.previewHeight;
  leftCanvas
    .getContext('2d')!
    .putImageData(
      new ImageData(new Uint8ClampedArray(asset.previewRgba), asset.previewWidth, asset.previewHeight),
      0,
      0
    );

  const rightCanvas = document.createElement('canvas');
  rightCanvas.width = after.width;
  rightCanvas.height = after.height;
  rightCanvas
    .getContext('2d')!
    .putImageData(
      new ImageData(new Uint8ClampedArray(after.rgba), after.width, after.height),
      0,
      0
    );

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const ctx = outCanvas.getContext('2d')!;
  ctx.fillStyle = '#e5edf7';
  ctx.fillRect(0, 0, outW, outH);

  const lw = Math.round(asset.previewWidth * scale);
  const lh = Math.round(asset.previewHeight * scale);
  const rw = Math.round(after.width * scale);
  const rh = Math.round(after.height * scale);
  ctx.drawImage(leftCanvas, 0, Math.round((outH - lh) / 2), lw, lh);
  ctx.drawImage(rightCanvas, lw + Math.round(gap * scale), Math.round((outH - rh) / 2), rw, rh);

  const dataUrl = outCanvas.toDataURL('image/jpeg', 0.86);
  const comma = dataUrl.indexOf(',');
  const jpegBase64 = comma >= 0 ? dataUrl.slice(comma + 1) : dataUrl;
  return { width: outW, height: outH, jpegBase64 };
}

async function handlePresentPreview(
  input: PrismPresentPreviewInput
): Promise<PrismPresentPreviewOutput> {
  const store = usePrismStore.getState();
  store.setPreviewScale(1.0);
  store.setOpticalReveal({ blur: 0, active: false });

  if (!store.aiBranch) {
    store.startAiBranch(input.summary || 'AI · 智能修图', input.mode);
  }
  if (input.mode === 'global' && usePrismStore.getState().viewMode === 'result') {
    usePrismStore.getState().setViewMode('split_side');
  }
  const latest = usePrismStore.getState();
  const frame = latest.renderedFrame;
  const thumb = frame ? rgbaToDataUrl(frame.rgba, frame.width, frame.height, 140) : undefined;
  latest.finishAiBranch(thumb);
  if (input.summary) {
    latest.showToast(input.summary);
  }
  await aiVirtualCursor.parkAtIslandAndHide();
  return { awaitingConfirm: true };
}

async function handleManageLayer(
  input: PrismManageLayerInput
): Promise<PrismManageLayerOutput> {
  const initialStore = usePrismStore.getState();
  const initialAsset = initialStore.activeAssetId
    ? initialStore.assets[initialStore.activeAssetId]
    : null;
  if (!initialAsset) {
    throw new Error('当前工作台尚未载入图片');
  }

  aiVirtualCursor.wake();
  if (input.action === 'undo') {
    await aiVirtualCursor.glideToSelector('[data-prism-target="topbar:undo"]', 190, true);
  } else if (input.action === 'redo') {
    await aiVirtualCursor.glideToSelector('[data-prism-target="topbar:redo"]', 190, true);
  } else {
    await aiVirtualCursor.glideToSelector('[data-prism-target="drawer:stack"]', 190, true);
  }

  const store = usePrismStore.getState();
  const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
  if (!asset) {
    aiVirtualCursor.enterIdleHover();
    throw new Error('当前工作台尚未载入图片');
  }

  const pickTargetLayer = () => {
    if (input.layerId) return asset.layers.find((l) => l.id === input.layerId) ?? null;
    if (asset.selectedLayerId) {
      const sel = asset.layers.find((l) => l.id === asset.selectedLayerId);
      if (sel) return sel;
    }
    return asset.layers[asset.layers.length - 1] ?? null;
  };

  let message = '已完成图层操作';
  switch (input.action) {
    case 'undo':
      if (
        store.aiBranch &&
        store.aiBranch.assetId === asset.id &&
        asset.commitCursor <= store.aiBranch.baseCursor
      ) {
        store.discardAiBranch();
        message = '已撤销本次 AI 预览修改';
      } else {
        store.undo();
        message = '已撤销上一步';
      }
      break;
    case 'redo':
      store.redo();
      message = '已重做';
      break;
    case 'clear':
      store.clearLayers();
      message = '已清空全部图层';
      break;
    case 'toggle': {
      const target = pickTargetLayer();
      if (!target) throw new Error('未找到可操作的图层');
      if (typeof input.visible !== 'boolean' || target.visible !== input.visible) {
        store.toggleLayerVisible(target.id);
      }
      const nextVis = typeof input.visible === 'boolean' ? input.visible : !target.visible;
      message = `${nextVis ? '已显示' : '已隐藏'}「${target.label}」`;
      break;
    }
    case 'remove': {
      const target = pickTargetLayer();
      if (!target) throw new Error('未找到可删除的图层');
      store.removeLayer(target.id);
      message = `已删除「${target.label}」`;
      break;
    }
    case 'reset': {
      const target = pickTargetLayer();
      if (!target) throw new Error('未找到可复位的图层');
      store.resetLayerParams(target.id);
      message = `已复位「${target.label}」参数`;
      break;
    }
    case 'reorder': {
      const target = pickTargetLayer();
      if (!target) throw new Error('未找到可排序的图层');
      const fromIdx = asset.layers.findIndex((l) => l.id === target.id);
      const rawTo = typeof input.toIndex === 'number' ? input.toIndex : asset.layers.length - 1;
      const toIdx = Math.max(0, Math.min(asset.layers.length - 1, Math.round(rawTo)));
      if (fromIdx >= 0 && fromIdx !== toIdx) {
        store.reorderLayer(fromIdx, toIdx);
      }
      message = `已调整「${target.label}」至位置 ${toIdx}`;
      break;
    }
    default:
      throw new Error(`不支持的图层操作：${String(input.action)}`);
  }

  const nextAsset = store.activeAssetId ? usePrismStore.getState().assets[store.activeAssetId] : null;
  aiVirtualCursor.enterIdleHover();
  return {
    ok: true,
    layersCount: nextAsset?.layers.length ?? 0,
    message
  };
}

async function handleSetView(input: PrismSetViewInput): Promise<PrismSetViewOutput> {
  aiVirtualCursor.wake();
  if (input.viewMode) {
    await aiVirtualCursor.glideToSelector(`[data-prism-target="view:${input.viewMode}"]`, 190, true);
    usePrismStore.getState().setViewMode(input.viewMode);
  }
  if (input.group || input.subTab) {
    const cur = usePrismStore.getState();
    await navigateWithCursor(input.group ?? cur.workspaceGroup, input.subTab, true);
  }
  if (input.clearMask) {
    await aiVirtualCursor.glideToSelector('[data-prism-target="canvas:stage"]', 170, true);
    usePrismStore.getState().clearActiveMask();
  }
  aiVirtualCursor.enterIdleHover();
  const latest = usePrismStore.getState();
  return {
    ok: true,
    viewMode: latest.viewMode,
    group: latest.workspaceGroup,
    subTab: latest.workspaceSubTab
  };
}

export async function dispatchMcpToolInRenderer(
  tool: PrismMcpToolName,
  input: Record<string, unknown>
): Promise<unknown> {
  switch (tool) {
    case PRISM_MCP_TOOLS.getTelemetry:
      return handleGetTelemetry(input as PrismGetTelemetryInput);
    case PRISM_MCP_TOOLS.createMask:
      return handleCreateMask(input as PrismCreateMaskInput);
    case PRISM_MCP_TOOLS.applyLayer:
      return handleApplyLayer(input as unknown as PrismApplyLayerInput);
    case PRISM_MCP_TOOLS.runCudaOp:
      return handleRunCudaOp(input as unknown as PrismRunCudaOpInput);
    case PRISM_MCP_TOOLS.captureCompare:
      return handleCaptureCompare(input as PrismCaptureCompareInput);
    case PRISM_MCP_TOOLS.presentPreview:
      return handlePresentPreview(input as unknown as PrismPresentPreviewInput);
    case PRISM_MCP_TOOLS.manageLayer:
      return handleManageLayer(input as unknown as PrismManageLayerInput);
    case PRISM_MCP_TOOLS.setView:
      return handleSetView(input as unknown as PrismSetViewInput);
    default:
      throw new Error(`未知工具：${String(tool)}`);
  }
}

/** 在 App 启动时安装主进程 ↔ 渲染进程 MCP 调用监听 */
export function installMcpRendererBridge(): () => void {
  const api = (window as any).prismAPI;
  if (!api?.onMcpInvoke || !api?.replyMcpInvoke) {
    return () => {};
  }
  return api.onMcpInvoke(
    async (req: { callId: string; tool: PrismMcpToolName; input: Record<string, unknown> }) => {
      try {
        const result = await dispatchMcpToolInRenderer(req.tool, req.input || {});
        api.replyMcpInvoke({ callId: req.callId, ok: true, result });
      } catch (err) {
        api.replyMcpInvoke({
          callId: req.callId,
          ok: false,
          error: err instanceof Error ? err.message : String(err)
        });
      }
    }
  );
}
