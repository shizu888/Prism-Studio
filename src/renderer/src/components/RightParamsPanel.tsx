import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Eraser,
  Expand,
  FlipHorizontal2,
  FlipVertical2,
  Lasso,
  Paintbrush,
  RotateCcw,
  Sparkles,
  Stamp
} from 'lucide-react';
import { motion } from 'motion/react';
import {
  LAYER_META,
  type AdjustParams,
  type ColorSpaceParams,
  type FilterParams,
  type GeometryParams,
  type LayerCategory,
  type LayerMaskRef,
  type LayerNode,
  type LocalAiOpType,
  type LocalAiParams,
  type MergeParams,
  type MorphologyParams,
  type SelectionTool,
  type StyleParams,
  type ThresholdParams,
  type WorkspaceGroup
} from '@shared/types';
import {
  layerMatchesSubTab,
  usePrismStore,
  WORKSPACE_GROUP_SUBTABS
} from '../store/prismStore';
import { workerClient } from '../engine/workerClient';
import { BUILTIN_LUTS } from '../worker/lut3d';
import {
  isMaskNonEmpty,
  maskAlphaToPngBytes,
  pngBytesToRgba,
  rgbaToDataUrl,
  rgbaToPngBytes
} from '../engine/imageUtils';
import { HslCurveControls } from './HslCurveControls';
import {
  PILL_SPRING,
  projectVelocity,
  rubberband,
  ScalarSpring,
  VelocityTracker
} from '../utils/motionPhysics';

const PANEL_WIDTH = 276;
const GROUP_TITLES: Record<WorkspaceGroup, string> = {
  color: '调色',
  retouch: '精修',
  style: '风格',
  compose: '构图',
  process: '处理'
};

interface SliderItemProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  defaultVal?: number;
  suffix?: string;
  targetKey?: string;
  onChange: (v: number) => void;
  onCommit: () => void;
}

const ParamSlider: React.FC<SliderItemProps> = ({
  label,
  value,
  min,
  max,
  step = 1,
  defaultVal = 0,
  suffix = '',
  targetKey,
  onChange,
  onCommit
}) => {
  const aiActiveSliderKey = usePrismStore((s) => s.aiActiveSliderKey);
  const [dragging, setDragging] = useState(false);
  const [snapFlash, setSnapFlash] = useState(false);
  const hitRef = useRef<HTMLDivElement | null>(null);
  const wasZeroRef = useRef(value === 0);
  const resetSpringRef = useRef<ScalarSpring | null>(null);

  const isBidir = min < 0 && max > 0;
  const isAiDriving = Boolean(targetKey && aiActiveSliderKey === targetKey);
  const isActive = dragging || isAiDriving;

  const pct = Math.max(0, Math.min(100, ((value - min) / Math.max(1e-6, max - min)) * 100));
  const zeroPct = isBidir ? ((0 - min) / (max - min)) * 100 : 0;
  const fillLeft = isBidir ? Math.min(zeroPct, pct) : 0;
  const fillWidth = isBidir ? Math.abs(pct - zeroPct) : pct;
  const display = step < 1 ? value.toFixed(1) : String(Math.round(value));

  const updateFromClientX = (clientX: number) => {
    const el = hitRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    let raw = min + ratio * (max - min);
    // 双向滑块过 0 点轻磁吸与微光提示
    if (isBidir && Math.abs(raw) < (max - min) * 0.022) {
      raw = 0;
      if (!wasZeroRef.current) {
        setSnapFlash(true);
        window.setTimeout(() => setSnapFlash(false), 220);
      }
      wasZeroRef.current = true;
    } else {
      wasZeroRef.current = false;
    }
    const snapped =
      step < 1 ? Number((Math.round(raw / step) * step).toFixed(2)) : Math.round(raw);
    onChange(snapped);
  };

  const handleDoubleClick = () => {
    setDragging(true);
    const sp = new ScalarSpring(value, { damping: 1.0, response: 0.28, precision: 0.01 });
    resetSpringRef.current = sp;
    sp.onUpdate = (v) => {
      const snapped =
        step < 1 ? Number((Math.round(v / step) * step).toFixed(2)) : Math.round(v);
      onChange(snapped);
    };
    sp.onRest = () => {
      onChange(defaultVal);
      onCommit();
      setDragging(false);
    };
    sp.to(defaultVal);
  };

  return (
    <div
      className={`bslider ${isActive ? 'active' : ''}`}
      data-prism-target={targetKey}
    >
      <div className="bslider-head">
        <span className="bslider-label">{label}</span>
        <span className="bslider-val tnum">
          {display}
          {suffix}
        </span>
      </div>
      <div
        ref={hitRef}
        className="bslider-track-hit"
        title="拖动调节，双击平滑归零"
        onDoubleClick={handleDoubleClick}
        onPointerDown={(e) => {
          if (e.button !== 0) return;
          if (resetSpringRef.current) resetSpringRef.current.active = false;
          e.currentTarget.setPointerCapture(e.pointerId);
          setDragging(true);
          updateFromClientX(e.clientX);
        }}
        onPointerMove={(e) => {
          if (!dragging) return;
          updateFromClientX(e.clientX);
        }}
        onPointerUp={() => {
          if (!dragging) return;
          setDragging(false);
          onCommit();
        }}
        onPointerCancel={() => setDragging(false)}
      >
        <div className="bslider-rail">
          {isBidir && (
            <span className={`bslider-zero-dot ${snapFlash ? 'snap-flash' : ''}`} />
          )}
          <div
            className="bslider-fill"
            style={{ left: `${fillLeft}%`, width: `${fillWidth}%` }}
          />
          <div
            className="bslider-thumb"
            data-prism-thumb={targetKey}
            style={{ left: `${pct}%` }}
          />
          <div className="bslider-bubble tnum" style={{ left: `${pct}%` }}>
            {display}
            {suffix}
          </div>
        </div>
      </div>
    </div>
  );
};

/** 形态学结构元素可视化小点阵 */
const KernelMatrixPreview: React.FC<{ shape: MorphologyParams['shape']; ksize: number }> = ({
  shape,
  ksize
}) => {
  const n = Math.min(9, Math.max(3, ksize | 1));
  const half = (n - 1) / 2;
  const cells: boolean[] = [];
  for (let y = 0; y < n; y++) {
    for (let x = 0; x < n; x++) {
      if (shape === 'rect') cells.push(true);
      else if (shape === 'cross') cells.push(x === half || y === half);
      else {
        const dx = (x - half) / (half + 0.35);
        const dy = (y - half) / (half + 0.35);
        cells.push(dx * dx + dy * dy <= 1);
      }
    }
  }
  return (
    <div
      style={{
        display: 'grid',
        gridTemplateColumns: `repeat(${n}, 1fr)`,
        gap: 2,
        width: 72,
        height: 72,
        padding: 6,
        borderRadius: 10,
        background: 'rgba(255,255,255,0.45)',
        border: '1px solid rgba(40,56,82,0.1)',
        margin: '0 auto'
      }}
    >
      {cells.map((on, i) => (
        <span
          key={i}
          style={{
            borderRadius: 2,
            background: on ? 'var(--accent)' : 'rgba(40,56,82,0.1)'
          }}
        />
      ))}
    </div>
  );
};

export const RightParamsPanel: React.FC = () => {
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const assetOrder = usePrismStore((s) => s.assetOrder);
  const renderedFrame = usePrismStore((s) => s.renderedFrame);
  const histogram = usePrismStore((s) => s.histogram);
  const telemetry = usePrismStore((s) => s.telemetry);
  const computedThreshold = usePrismStore((s) => s.computedThreshold);
  const paramsCollapsed = usePrismStore((s) => s.paramsCollapsed);
  const workspaceGroup = usePrismStore((s) => s.workspaceGroup);
  const workspaceSubTab = usePrismStore((s) => s.workspaceSubTab);
  const setWorkspaceSubTab = usePrismStore((s) => s.setWorkspaceSubTab);
  const setWorkspaceSection = usePrismStore((s) => s.setWorkspaceSection);
  const activeMaskId = usePrismStore((s) => s.activeMaskId);
  const selectionTool = usePrismStore((s) => s.selectionTool);
  const setSelectionTool = usePrismStore((s) => s.setSelectionTool);
  const brushMode = usePrismStore((s) => s.brushMode);
  const setBrushMode = usePrismStore((s) => s.setBrushMode);
  const brushSize = usePrismStore((s) => s.brushSize);
  const setBrushSize = usePrismStore((s) => s.setBrushSize);
  const maskFeather = usePrismStore((s) => s.maskFeather);
  const setMaskFeather = usePrismStore((s) => s.setMaskFeather);
  const invertActiveMask = usePrismStore((s) => s.invertActiveMask);
  const clearActiveMask = usePrismStore((s) => s.clearActiveMask);
  const bindActiveMaskToLayer = usePrismStore((s) => s.bindActiveMaskToLayer);
  const updateLayerMaskRef = usePrismStore((s) => s.updateLayerMaskRef);
  const localOpRunning = usePrismStore((s) => s.localOpRunning);
  const setLocalOpRunning = usePrismStore((s) => s.setLocalOpRunning);
  const localBrushHighlightSeq = usePrismStore((s) => s.localBrushHighlightSeq);
  const pulseLocalBrushGuide = usePrismStore((s) => s.pulseLocalBrushGuide);
  const setOpticalReveal = usePrismStore((s) => s.setOpticalReveal);
  const clearOpticalReveal = usePrismStore((s) => s.clearOpticalReveal);
  const startAiBranch = usePrismStore((s) => s.startAiBranch);
  const finishAiBranch = usePrismStore((s) => s.finishAiBranch);
  const applyLocalAiPatchPreview = usePrismStore((s) => s.applyLocalAiPatchPreview);
  const ensureLayer = usePrismStore((s) => s.ensureLayer);
  const updateLayerParams = usePrismStore((s) => s.updateLayerParams);
  const resetLayerParams = usePrismStore((s) => s.resetLayerParams);
  const showToast = usePrismStore((s) => s.showToast);

  const [styleThumbs, setStyleThumbs] = useState<Record<string, string>>({});
  const [isDraggingPanel, setIsDraggingPanel] = useState(false);
  const [brushGuideActive, setBrushGuideActive] = useState(false);
  const [userLuts, setUserLuts] = useState<Array<{ id: string; label: string; text: string }>>([]);
  const [activeLocalOp, setActiveLocalOp] = useState<LocalAiOpType | null>(null);
  const [superResScale, setSuperResScale] = useState<2 | 4>(2);

  const panelRef = useRef<HTMLDivElement | null>(null);
  const histCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const dockedRef = useRef(true);
  const posXSpringRef = useRef(new ScalarSpring(0, { damping: 0.84, response: 0.4, precision: 0.2 }));
  const posYSpringRef = useRef(new ScalarSpring(0, { damping: 0.84, response: 0.4, precision: 0.2 }));
  const dragVelRef = useRef(new VelocityTracker());

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;
  const selectedLayer = activeAsset?.layers.find((l) => l.id === activeAsset.selectedLayerId) ?? null;

  // 当前子标签绑定的活跃图层（优先选中层，其次栈顶匹配层；没有则处于纯浏览态）
  const activeSubLayer = useMemo(() => {
    if (!activeAsset) return null;
    if (selectedLayer && layerMatchesSubTab(selectedLayer, workspaceSubTab)) return selectedLayer;
    for (let i = activeAsset.layers.length - 1; i >= 0; i--) {
      if (layerMatchesSubTab(activeAsset.layers[i], workspaceSubTab)) {
        return activeAsset.layers[i];
      }
    }
    return null;
  }, [activeAsset?.layers, selectedLayer, workspaceSubTab]);

  // 加载 %LOCALAPPDATA%\PrismStudioLuts\ 下的用户自定义 .cube 滤镜
  useEffect(() => {
    if (workspaceSubTab !== 'lut') return;
    const api = (window as any).prismAPI;
    if (!api?.listUserLuts) return;
    let alive = true;
    api
      .listUserLuts()
      .then((list: Array<{ id: string; label: string; text: string }>) => {
        if (alive && Array.isArray(list)) setUserLuts(list);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [workspaceSubTab]);

  const activeMask = activeAsset && activeMaskId ? activeAsset.masks[activeMaskId] ?? null : null;
  const hasNonEmptyMask = isMaskNonEmpty(activeMask);

  useEffect(() => {
    if (localBrushHighlightSeq === 0) return;
    setBrushGuideActive(true);
    const t = window.setTimeout(() => setBrushGuideActive(false), 1100);
    return () => window.clearTimeout(t);
  }, [localBrushHighlightSeq]);

  const targetWidth = PANEL_WIDTH;

  const getDockPos = (w = targetWidth) => {
    const h = panelRef.current?.offsetHeight || 520;
    return {
      x: Math.max(82, window.innerWidth - w - 22),
      y: Math.max(70, Math.round((window.innerHeight - h) / 2))
    };
  };

  // 将物理弹簧坐标直接写到 transform（零 React 重绘开销）
  useEffect(() => {
    const sx = posXSpringRef.current;
    const sy = posYSpringRef.current;
    const apply = () => {
      if (!panelRef.current) return;
      panelRef.current.style.transform = `translate3d(${sx.value.toFixed(1)}px, ${sy.value.toFixed(1)}px, 0)`;
    };
    sx.onUpdate = apply;
    sy.onUpdate = apply;

    const d = getDockPos(PANEL_WIDTH);
    sx.jump(d.x);
    sy.jump(d.y);

    const onResize = () => {
      if (dockedRef.current) {
        const nd = getDockPos(PANEL_WIDTH);
        sx.jump(nd.x);
        sy.jump(nd.y);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  // 切换面板内容或重新展开时，若处于停靠态则平滑贴合右缘并居中
  useEffect(() => {
    if (paramsCollapsed) return;
    const timer = window.setTimeout(() => {
      if (dockedRef.current) {
        const d = getDockPos(PANEL_WIDTH);
        posXSpringRef.current.setConfig(1.0, 0.34);
        posYSpringRef.current.setConfig(1.0, 0.34);
        posXSpringRef.current.to(d.x);
        posYSpringRef.current.to(d.y);
      }
    }, 24);
    return () => window.clearTimeout(timer);
  }, [paramsCollapsed, workspaceGroup, workspaceSubTab]);

  // 仅当进入「风格 → 特效」时异步生成 6 张真实小缩略图
  useEffect(() => {
    if (!activeAsset || workspaceSubTab !== 'effect') return;
    const scale = Math.min(1, 140 / Math.max(activeAsset.previewWidth, activeAsset.previewHeight));
    const tw = Math.max(16, Math.round(activeAsset.previewWidth * scale));
    const th = Math.max(16, Math.round(activeAsset.previewHeight * scale));
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    const srcC = document.createElement('canvas');
    srcC.width = activeAsset.previewWidth;
    srcC.height = activeAsset.previewHeight;
    srcC
      .getContext('2d')!
      .putImageData(
        new ImageData(
          new Uint8ClampedArray(activeAsset.previewRgba),
          activeAsset.previewWidth,
          activeAsset.previewHeight
        ),
        0,
        0
      );
    c.getContext('2d')!.drawImage(srcC, 0, 0, tw, th);
    const smallRgba = c.getContext('2d')!.getImageData(0, 0, tw, th).data;

    let cancelled = false;
    workerClient
      .generateStyleThumbnails(tw, th, smallRgba)
      .then((res) => {
        if (cancelled) return;
        const urls: Record<string, string> = {};
        for (const [k, rgba] of Object.entries(res.thumbs)) {
          urls[k] = rgbaToDataUrl(rgba, res.width, res.height, 140);
        }
        setStyleThumbs(urls);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeAsset?.id, workspaceSubTab]);

  // 绘制实时发光柔和渐变 RGB + 亮度直方图
  useEffect(() => {
    const canvas = histCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const W = canvas.width;
    const H = canvas.height;
    ctx.clearRect(0, 0, W, H);

    if (!histogram) {
      ctx.beginPath();
      ctx.moveTo(0, H - 2);
      ctx.bezierCurveTo(W * 0.12, H - 4, W * 0.16, 10, W * 0.24, 14);
      ctx.bezierCurveTo(W * 0.34, 24, W * 0.45, H * 0.68, W, H * 0.88);
      ctx.strokeStyle = 'rgba(55, 74, 104, 0.42)';
      ctx.lineWidth = 1.4;
      ctx.stroke();
      return;
    }

    const max = Math.max(1, histogram.maxCount);
    const drawCurve = (arr: Uint32Array, fillTop: string, fillBot: string, stroke: string) => {
      const grad = ctx.createLinearGradient(0, 4, 0, H);
      grad.addColorStop(0, fillTop);
      grad.addColorStop(1, fillBot);
      ctx.beginPath();
      ctx.moveTo(0, H);
      // 降采样到 64 档用二次平滑曲线，观感更丝滑通透
      for (let i = 0; i < 64; i++) {
        const sum =
          arr[i * 4] + arr[i * 4 + 1] + arr[i * 4 + 2] + arr[i * 4 + 3];
        const v = Math.min(1, sum / 4 / (max * 0.92));
        const x = (i / 63) * W;
        const y = H - v * (H - 7);
        if (i === 0) ctx.lineTo(x, y);
        else {
          const prevSum =
            arr[(i - 1) * 4] +
            arr[(i - 1) * 4 + 1] +
            arr[(i - 1) * 4 + 2] +
            arr[(i - 1) * 4 + 3];
          const pv = Math.min(1, prevSum / 4 / (max * 0.92));
          const px = ((i - 1) / 63) * W;
          const py = H - pv * (H - 7);
          ctx.quadraticCurveTo(px, py, (px + x) / 2, (py + y) / 2);
        }
      }
      ctx.lineTo(W, H);
      ctx.closePath();
      ctx.fillStyle = grad;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.15;
      ctx.stroke();
    };

    drawCurve(histogram.r, 'rgba(240, 100, 112, 0.34)', 'rgba(240, 100, 112, 0.03)', 'rgba(232, 86, 98, 0.72)');
    drawCurve(histogram.g, 'rgba(80, 198, 152, 0.32)', 'rgba(80, 198, 152, 0.03)', 'rgba(62, 184, 138, 0.72)');
    drawCurve(histogram.b, 'rgba(84, 144, 245, 0.34)', 'rgba(84, 144, 245, 0.03)', 'rgba(72, 128, 232, 0.76)');
    drawCurve(histogram.luma, 'rgba(42, 56, 82, 0.10)', 'rgba(42, 56, 82, 0.01)', 'rgba(42, 56, 82, 0.38)');

    if (workspaceSubTab === 'threshold') {
      const tp =
        (activeSubLayer?.params as ThresholdParams | undefined) ??
        (LAYER_META.threshold.defaultParams as ThresholdParams);
      const thrVal =
        tp.mode === 'manual' ? tp.value : (computedThreshold ?? tp.value ?? 128);
      const tx = (thrVal / 255) * W;
      ctx.beginPath();
      ctx.moveTo(tx, 0);
      ctx.lineTo(tx, H);
      ctx.strokeStyle = '#4c82e8';
      ctx.lineWidth = 2;
      ctx.shadowColor = 'rgba(76, 130, 232, 0.75)';
      ctx.shadowBlur = 8;
      ctx.stroke();
      ctx.shadowBlur = 0;
    }
  }, [histogram, workspaceSubTab, activeSubLayer?.params, computedThreshold]);

  // 参数台自由拖拽 + 速度惯性预测 + 橡皮筋边界 + 磁吸右缘回弹
  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if ((e.target as HTMLElement).closest('button') || e.button !== 0) return;
    const header = e.currentTarget;
    header.setPointerCapture(e.pointerId);
    setIsDraggingPanel(true);

    const sx = posXSpringRef.current;
    const sy = posYSpringRef.current;
    const grabOffsetX = e.clientX - sx.value;
    const grabOffsetY = e.clientY - sy.value;
    sx.active = false;
    sy.active = false;

    const vel = dragVelRef.current;
    vel.reset();
    vel.add(e.clientX, e.clientY);

    const panelW = panelRef.current?.offsetWidth || targetWidth;
    const panelH = panelRef.current?.offsetHeight || 460;
    const minX = 82;
    const maxX = window.innerWidth - panelW - 18;
    const minY = 66;
    const maxY = window.innerHeight - panelH - 18;

    const onMove = (ev: PointerEvent) => {
      vel.add(ev.clientX, ev.clientY);
      let rawX = ev.clientX - grabOffsetX;
      let rawY = ev.clientY - grabOffsetY;
      if (rawX < minX) rawX = minX - rubberband(minX - rawX, 180);
      else if (rawX > maxX) rawX = maxX + rubberband(rawX - maxX, 180);
      if (rawY < minY) rawY = minY - rubberband(minY - rawY, 160);
      else if (rawY > maxY) rawY = maxY + rubberband(rawY - maxY, 160);
      sx.jump(rawX);
      sy.jump(rawY);
      dockedRef.current = false;
    };

    const onUp = () => {
      header.removeEventListener('pointermove', onMove);
      header.removeEventListener('pointerup', onUp);
      setIsDraggingPanel(false);
      const { vx, vy } = vel.getVelocity();
      const projX = sx.value + projectVelocity(vx, 0.996);
      const projY = sy.value + projectVelocity(vy, 0.996);
      const dock = getDockPos(panelW);

      if (dock.x - projX < 140) {
        dockedRef.current = true;
        sx.setConfig(0.84, 0.4);
        sy.setConfig(0.84, 0.4);
        sx.to(dock.x, vx * 0.45);
        sy.to(dock.y, vy * 0.45);
      } else {
        sx.setConfig(0.86, 0.44);
        sy.setConfig(0.86, 0.44);
        sx.to(Math.max(minX, Math.min(maxX, projX)), vx * 0.55);
        sy.to(Math.max(minY, Math.min(maxY, projY)), vy * 0.55);
      }
    };

    header.addEventListener('pointermove', onMove);
    header.addEventListener('pointerup', onUp);
  };

  const dockBackSmooth = () => {
    dockedRef.current = true;
    const d = getDockPos(targetWidth);
    posXSpringRef.current.setConfig(0.84, 0.4);
    posYSpringRef.current.setConfig(0.84, 0.4);
    posXSpringRef.current.to(d.x);
    posYSpringRef.current.to(d.y);
  };

  const channelLabels = useMemo(() => {
    const sp =
      workspaceSubTab === 'color_space'
        ? ((activeSubLayer?.params as ColorSpaceParams | undefined)?.space ??
          (LAYER_META.color_space.defaultParams as ColorSpaceParams).space)
        : undefined;
    switch (sp) {
      case 'Lab': return ['明度', '红绿', '黄蓝'];
      case 'YCbCr': return ['亮度', '蓝差', '红差'];
      case 'HSI': return ['色相', '饱和', '亮度'];
      case 'HSV': return ['色相', '饱和', '明度'];
      case 'XYZ': return ['X轴', 'Y轴', 'Z轴'];
      default: return ['灰度', '通道2', '通道3'];
    }
  }, [workspaceSubTab, activeSubLayer?.params]);

  // 浏览不改图、交互即懒建层：首次操作自动创建或复用当前子标签匹配层
  const mutateSubLayer = (
    category: LayerCategory,
    patch: Record<string, any>,
    commit = false,
    initialParams?: Record<string, any>
  ) => {
    if (!activeAsset) {
      showToast('请先拖入或选择一张照片');
      return;
    }
    const id =
      activeSubLayer && activeSubLayer.category === category
        ? activeSubLayer.id
        : ensureLayer(category, {
            select: true,
            skipHistory: !commit,
            initialParams,
            matchSubTab: workspaceSubTab
          });
    if (!id) return;
    updateLayerParams(id, patch, commit);
  };

  const commitSubLayer = () => {
    if (!activeSubLayer) return;
    updateLayerParams(activeSubLayer.id, {}, true);
  };

  const handleHistPointer = (e: React.PointerEvent<HTMLCanvasElement>, commit: boolean) => {
    if (workspaceSubTab !== 'threshold') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
    const v = Math.round(ratio * 255);
    mutateSubLayer('threshold', { mode: 'manual', value: v }, commit);
  };

  const pillCls = (active: boolean) => `param-pill-btn pressable ${active ? 'active' : ''}`;

  // 局部 2×2 显卡重算子执行流（消除 / 去印 / 磨皮 / 超分）：原地光学虚化消融 → 顶部「落实 / 退回」→ 落实再入 Git
  const runLocalSidecarAction = async (
    op: LocalAiOpType,
    extra?: { scaleFactor?: 2 | 4; texturePreserve?: number; targetLayerId?: string }
  ) => {
    if (!activeAsset) {
      showToast('请先拖入一张照片');
      return;
    }
    if (localOpRunning) {
      showToast('正在处理中，请稍候');
      return;
    }

    const opLabels: Record<LocalAiOpType, string> = {
      inpaint: '消除',
      watermark: '去印',
      skin_retouch: '磨皮',
      super_res: '超分'
    };
    const label = opLabels[op];

    if ((op === 'inpaint' || op === 'watermark') && !hasNonEmptyMask) {
      pulseLocalBrushGuide();
      showToast(`请先涂抹或点选需要${label}的区域`);
      return;
    }

    const api = (window as any).prismAPI;
    if (!api?.sidecarRunOp) {
      showToast('请在桌面客户端中使用本地智能局部处理');
      return;
    }

    const dominantColors: [string, string, string] =
      telemetry?.dominantColors ?? ['#d8b998', '#607a94', '#2e3a48'];

    const isFullFrameOp = op === 'super_res';
    const useMask = !isFullFrameOp && hasNonEmptyMask && Boolean(activeMask);

    setLocalOpRunning(true);
    setActiveLocalOp(op);
    startAiBranch(`局部 · ${label}`, useMask ? 'local' : 'global', label);

    if (useMask && activeMask) {
      setOpticalReveal({
        mode: 'local',
        blur: 18,
        maskId: activeMask.id,
        dominantColors,
        active: true
      });
    } else {
      setOpticalReveal({
        mode: 'global',
        blur: 14,
        dominantColors,
        active: true
      });
    }

    try {
      let srcFrame = renderedFrame ?? {
        width: activeAsset.previewWidth,
        height: activeAsset.previewHeight,
        rgba: activeAsset.previewRgba
      };
      // 切换 2×/4× 或微调磨皮质感时，排除当前被替换层重新取底图，避免 2× 上叠加 4× 变成 8×；
      // 超分且原图未超上限时优先喂入 fullRgba 高清底图，避免先被预览降采样损失高频细节
      const sf = extra?.scaleFactor ?? 2;
      const useFullForSr =
        op === 'super_res' &&
        Boolean(activeAsset.fullRgba) &&
        activeAsset.width > activeAsset.previewWidth &&
        Math.max(activeAsset.width, activeAsset.height) <= (sf >= 4 ? 1440 : 2048);

      if (extra?.targetLayerId || useFullForSr) {
        try {
          const baseLayers = extra?.targetLayerId
            ? activeAsset.layers.filter((l) => l.id !== extra.targetLayerId)
            : activeAsset.layers;
          const baseRes = await workerClient.renderHighResExport({
            baseKey: `${activeAsset.id}_${useFullForSr ? 'full_sr' : 'prev_retune'}`,
            width: useFullForSr ? activeAsset.width : activeAsset.previewWidth,
            height: useFullForSr ? activeAsset.height : activeAsset.previewHeight,
            rgba: (useFullForSr && activeAsset.fullRgba) ? activeAsset.fullRgba : activeAsset.previewRgba,
            layers: baseLayers,
            maskBuffers: activeAsset.masks,
            patchBuffers: activeAsset.patches
          });
          srcFrame = { width: baseRes.width, height: baseRes.height, rgba: baseRes.rgba };
        } catch {
          // 降级使用当前渲染帧
        }
      }

      const imagePng = await rgbaToPngBytes(srcFrame.rgba, srcFrame.width, srcFrame.height);
      const maskPng =
        useMask && activeMask
          ? await maskAlphaToPngBytes(activeMask.alpha, activeMask.width, activeMask.height)
          : undefined;

      const res = await api.sidecarRunOp({
        op,
        imagePng,
        maskPng,
        scaleFactor: op === 'super_res' ? (extra?.scaleFactor ?? 2) : undefined,
        texturePreserve: op === 'skin_retouch' ? (extra?.texturePreserve ?? 55) : undefined,
        strength: op === 'skin_retouch' ? 70 : undefined
      });

      if (!res?.ok || !res.resultPng) {
        clearOpticalReveal();
        finishAiBranch();
        showToast(res?.error || '本地智能引擎仍在准备中，请稍后重试');
        return;
      }

      const decoded = await pngBytesToRgba(new Uint8Array(res.resultPng));
      const patchId = `patch_${crypto.randomUUID().slice(0, 8)}`;
      const maskRef: LayerMaskRef | undefined =
        useMask && activeMask
          ? {
              id: activeMask.id,
              // AI 修补补丁本身已按蒙版羽化回填；合成层不再二次内羽化，避免原人物边缘被混回形成半透明虚影
              feather: 0,
              invert: false,
              bbox: [...activeMask.bbox]
            }
          : undefined;

      applyLocalAiPatchPreview({
        op,
        label,
        patch: {
          id: patchId,
          width: decoded.width,
          height: decoded.height,
          rgba: decoded.rgba
        },
        maskRef,
        scaleFactor: op === 'super_res' ? (extra?.scaleFactor ?? 2) : undefined,
        texturePreserve: op === 'skin_retouch' ? (extra?.texturePreserve ?? 55) : undefined,
        replaceLayerId: extra?.targetLayerId
      });

      // 消除/去印完成后自动收起临时画笔选区（图层自身仍保留无损蒙版引用），
      // 既让修复区域清晰无蓝膜遮挡，也防止残余小选区误伤后续超分或磨皮
      if (op === 'inpaint' || op === 'watermark') {
        clearActiveMask();
      }

      // 平滑收束光学虚化与冰蓝轮廓至 0，切入顶部「已调参 · 落实 / 退回」
      setOpticalReveal({ blur: 0, active: false });
      const thumb = rgbaToDataUrl(decoded.rgba, decoded.width, decoded.height, 140);
      finishAiBranch(thumb);
      if (op === 'super_res') {
        const sf = extra?.scaleFactor ?? 2;
        showToast(
          `超分完成（${srcFrame.width}×${srcFrame.height} → ${decoded.width}×${decoded.height} · ${sf}×）：可滚轮放大看细节，顶部点「落实 / 退回」`
        );
      } else {
        showToast(`${label}预览完成：可微调强度或在顶部点「落实 / 退回」`);
      }
    } catch {
      clearOpticalReveal();
      finishAiBranch();
      showToast('本次局部处理未完成，请稍后重试');
    } finally {
      setLocalOpRunning(false);
      setActiveLocalOp(null);
    }
  };

  // 可复用的轻量「局部蒙版绑定」微条（用于 基础 / 精调 / 色彩 / 风格 / 滤波）
  const renderLayerMaskStrip = (
    layer: LayerNode | null,
    fallbackCategory: LayerCategory = 'adjust',
    fallbackInitialParams?: Record<string, any>
  ) => {
    if (!activeAsset || (!hasNonEmptyMask && !layer?.mask)) return null;
    const hasBound = Boolean(layer?.mask);
    return (
      <div className="mask-bind-strip">
        <div className="mask-bind-head">
          <span className="mask-bind-title">{hasBound ? '局部蒙版已绑定' : '检测到活跃选区'}</span>
          <div style={{ display: 'flex', gap: 4 }}>
            {hasBound && layer ? (
              <>
                <button
                  className={pillCls(Boolean(layer.mask?.invert))}
                  style={{ padding: '2px 8px', fontSize: 11 }}
                  onClick={() =>
                    updateLayerMaskRef(layer.id, { invert: !layer.mask?.invert }, true)
                  }
                >
                  反选
                </button>
                <button
                  className={pillCls(false)}
                  style={{ padding: '2px 8px', fontSize: 11 }}
                  onClick={() => bindActiveMaskToLayer(layer.id, true)}
                >
                  解除
                </button>
              </>
            ) : (
              <button
                className={pillCls(true)}
                style={{ padding: '2px 9px', fontSize: 11 }}
                onClick={() => {
                  const targetId =
                    layer?.id ??
                    ensureLayer(fallbackCategory, {
                      select: true,
                      initialParams: fallbackInitialParams,
                      matchSubTab: workspaceSubTab
                    });
                  if (targetId && bindActiveMaskToLayer(targetId, false)) {
                    showToast('已将当前选区绑定至本图层，调节仅作用于局部');
                  }
                }}
              >
                仅作用于选区
              </button>
            )}
          </div>
        </div>
        {hasBound && layer?.mask && (
          <ParamSlider
            label="羽化"
            value={layer.mask.feather}
            min={0}
            max={60}
            defaultVal={10}
            onChange={(v) => updateLayerMaskRef(layer.id, { feather: v }, false)}
            onCommit={() => updateLayerMaskRef(layer.id, {}, true)}
          />
        )}
      </div>
    );
  };

  const subTabs = WORKSPACE_GROUP_SUBTABS[workspaceGroup];

  const localToolOptions: Array<[SelectionTool, string, React.ReactNode]> = [
    ['brush', '涂抹（按住 Alt 临时擦除）', <Paintbrush key="b" size={16} strokeWidth={1.7} />],
    ['lasso', '圈选（拖出闭合区域）', <Lasso key="l" size={16} strokeWidth={1.7} />],
    ['smart_click', '点选（左键加选，右键减选）', <Crosshair key="s" size={16} strokeWidth={1.7} />]
  ];

  const headerTitle = GROUP_TITLES[workspaceGroup];
  const canResetActive = Boolean(activeSubLayer && activeSubLayer.category !== 'local_ai');

  return (
    <div className="right-params-stage">
    <aside
      ref={panelRef}
      className={`right-params-card glass-panel no-drag ${isDraggingPanel ? 'dragging' : ''}`}
      style={{
        left: 0,
        top: 0,
        width: PANEL_WIDTH,
        maxHeight: 'calc(100vh - 124px)',
        padding: '14px 16px 12px',
        gap: 11,
        opacity: paramsCollapsed ? 0 : 1,
        pointerEvents: paramsCollapsed ? 'none' : 'auto',
        transition: 'opacity 240ms ease'
      }}
    >
      {/* 顶栏（按住可自由拖动并惯性甩动，靠近右边自动磁吸，双击归位；固定 276px） */}
      <div
        onPointerDown={handleHeaderPointerDown}
        onDoubleClick={dockBackSmooth}
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          cursor: isDraggingPanel ? 'grabbing' : 'grab',
          touchAction: 'none'
        }}
        title="按住拖动移动参数台，松手可顺势滑行，双击贴回右侧"
      >
        <span style={{ fontSize: 14, fontWeight: 600, color: '#212c3f', letterSpacing: '-0.015em' }}>
          {headerTitle}
        </span>
        <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
          {canResetActive && activeSubLayer && (
            <button
              className="mini-icon-btn pressable"
              onClick={() => resetLayerParams(activeSubLayer.id)}
              title="复位本层参数"
            >
              <RotateCcw size={12} />
            </button>
          )}
        </div>
      </div>

      {/* 顶部实时发光 RGB 直方图 */}
      <div
        style={{
          height: 78,
          borderRadius: 13,
          border: '1px solid rgba(40,58,88,0.09)',
          background: 'rgba(255,255,255,0.44)',
          padding: 5,
          overflow: 'hidden',
          flexShrink: 0
        }}
      >
        <canvas
          ref={histCanvasRef}
          width={260}
          height={68}
          style={{
            width: '100%',
            height: '100%',
            display: 'block',
            cursor: workspaceSubTab === 'threshold' ? 'ew-resize' : 'default'
          }}
          onPointerDown={(e) => handleHistPointer(e, false)}
          onPointerMove={(e) => {
            if (e.buttons === 1) handleHistPointer(e, false);
          }}
          onPointerUp={(e) => handleHistPointer(e, true)}
        />
      </div>

      {/* 统一子标签胶囊（始终可见，随左侧 5 大分类切换） */}
      <div className="right-tab-seg">
        {subTabs.map(({ id, label }) => (
          <button
            key={id}
            type="button"
            data-prism-target={`subtab:${id}`}
            className={`right-tab-btn pressable ${workspaceSubTab === id ? 'active' : ''}`}
            onClick={() => setWorkspaceSubTab(id)}
          >
            {workspaceSubTab === id && (
              <motion.span
                layoutId="rightTabPill"
                className="right-tab-pill"
                transition={PILL_SPRING}
              />
            )}
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* 动态参数区（含左右防裁切内边距，取消所有“更多”折叠，分组平铺自然滚动） */}
      <div className="params-scroll-body">
        {/* 1. 调色 · 基础 */}
        {workspaceSubTab === 'basic' && (() => {
          const p = (activeSubLayer?.params as AdjustParams | undefined) ?? (LAYER_META.adjust.defaultParams as AdjustParams);
          return (
            <>
              <div className="param-section-label">基础光影</div>
              <ParamSlider targetKey="slider:adjust.brightness" label="亮度" value={p.brightness} min={-100} max={100} onChange={(v) => mutateSubLayer('adjust', { brightness: v })} onCommit={commitSubLayer} />
              <ParamSlider targetKey="slider:adjust.contrast" label="对比" value={p.contrast} min={-100} max={100} onChange={(v) => mutateSubLayer('adjust', { contrast: v })} onCommit={commitSubLayer} />
              <ParamSlider targetKey="slider:adjust.exposure" label="曝光" value={p.exposure} min={-2} max={2} step={0.1} onChange={(v) => mutateSubLayer('adjust', { exposure: v })} onCommit={commitSubLayer} />
              <ParamSlider targetKey="slider:adjust.saturation" label="饱和" value={p.saturation} min={-100} max={100} onChange={(v) => mutateSubLayer('adjust', { saturation: v })} onCommit={commitSubLayer} />
              <ParamSlider targetKey="slider:adjust.temperature" label="色温" value={p.temperature} min={-100} max={100} onChange={(v) => mutateSubLayer('adjust', { temperature: v })} onCommit={commitSubLayer} />

              <div className="param-section-label">进阶影调</div>
              <ParamSlider targetKey="slider:adjust.highlights" label="高光" value={p.highlights} min={-100} max={100} onChange={(v) => mutateSubLayer('adjust', { highlights: v })} onCommit={commitSubLayer} />
              <ParamSlider targetKey="slider:adjust.shadows" label="阴影" value={p.shadows} min={-100} max={100} onChange={(v) => mutateSubLayer('adjust', { shadows: v })} onCommit={commitSubLayer} />
              <ParamSlider targetKey="slider:adjust.gamma" label="明暗" value={p.gamma} min={0.2} max={3} step={0.1} defaultVal={1} onChange={(v) => mutateSubLayer('adjust', { gamma: v })} onCommit={commitSubLayer} />

              <div className="param-section-label">一键增强</div>
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {(
                  [
                    ['none', '关闭'],
                    ['equalize', '均衡'],
                    ['clahe', '局部']
                  ] as const
                ).map(([k, lbl]) => (
                  <button key={k} className={pillCls(p.autoEnhance === k)} onClick={() => mutateSubLayer('adjust', { autoEnhance: k }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>
              {p.autoEnhance === 'clahe' && (
                <ParamSlider label="强度" value={p.claheClip} min={1} max={8} step={0.5} defaultVal={2.5} onChange={(v) => mutateSubLayer('adjust', { claheClip: v })} onCommit={commitSubLayer} />
              )}

              {renderLayerMaskStrip(activeSubLayer, 'adjust')}
            </>
          );
        })()}

        {/* 2. 调色 · 精调（HSL 8 色珠 + 4×4 RGB 曲线） */}
        {workspaceSubTab === 'refine' && (
          <>
            <HslCurveControls />
            {renderLayerMaskStrip(activeSubLayer, 'hsl')}
          </>
        )}

        {/* 3. 精修 · 局部（涂抹/圈选/点选 + 笔径/羽化 + 消除/去印/磨皮 3 卡） */}
        {workspaceSubTab === 'local' && (
          <div className="local-panel-stack">
            <div className="param-section-label">选区工具</div>
            <div className={`local-tool-seg ${brushGuideActive ? 'guide-pulse' : ''}`}>
              {localToolOptions.map(([tool, tip, icon]) => (
                <button
                  key={tool}
                  type="button"
                  className={`local-tool-btn pressable ${selectionTool === tool ? 'active' : ''}`}
                  onClick={() => setSelectionTool(tool)}
                  title={tip}
                >
                  {selectionTool === tool && (
                    <motion.span
                      layoutId="localToolPill"
                      className="local-tool-pill"
                      transition={PILL_SPRING}
                    />
                  )}
                  {icon}
                </button>
              ))}
            </div>

            <ParamSlider
              label="笔径"
              value={brushSize}
              min={6}
              max={120}
              defaultVal={28}
              onChange={(v) => setBrushSize(v)}
              onCommit={() => {}}
            />
            <ParamSlider
              label="羽化"
              value={maskFeather}
              min={0}
              max={60}
              defaultVal={10}
              onChange={(v) => setMaskFeather(v)}
              onCommit={() => {}}
            />

            <div className="local-mask-ops">
              <button
                type="button"
                className={pillCls(brushMode === 'erase')}
                onClick={() => setBrushMode(brushMode === 'add' ? 'erase' : 'add')}
                title="切换加选与擦除（画笔时按住 Alt 也可临时擦除）"
              >
                {brushMode === 'erase' ? '擦除中' : '加选'}
              </button>
              <button
                type="button"
                className={pillCls(false)}
                disabled={!hasNonEmptyMask}
                onClick={invertActiveMask}
                style={{ opacity: hasNonEmptyMask ? 1 : 0.45 }}
              >
                反选
              </button>
              <button
                type="button"
                className={pillCls(false)}
                disabled={!hasNonEmptyMask}
                onClick={clearActiveMask}
                style={{ opacity: hasNonEmptyMask ? 1 : 0.45 }}
              >
                清空
              </button>
              <button
                type="button"
                className={pillCls(hasNonEmptyMask)}
                disabled={!hasNonEmptyMask}
                style={{ opacity: hasNonEmptyMask ? 1 : 0.45, marginLeft: 'auto' }}
                onClick={() => {
                  const id = ensureLayer('adjust', { select: true });
                  if (id && bindActiveMaskToLayer(id, false)) {
                    setWorkspaceSection('color', 'basic');
                    showToast('已用当前选区开启局部调色');
                  }
                }}
              >
                选区调色
              </button>
            </div>

            <div className="param-section-label">智能局部</div>
            <div className="local-action-grid">
              {(
                [
                  ['inpaint', '消除', <Eraser key="e" size={19} strokeWidth={1.65} />],
                  ['watermark', '去印', <Stamp key="w" size={19} strokeWidth={1.65} />],
                  ['skin_retouch', '磨皮', <Sparkles key="r" size={19} strokeWidth={1.65} />]
                ] as Array<[LocalAiOpType, string, React.ReactNode]>
              ).map(([op, lbl, icon]) => (
                <button
                  key={op}
                  type="button"
                  data-prism-target={`cuda:${op}`}
                  disabled={localOpRunning}
                  className={`local-action-card pressable ${activeLocalOp === op ? 'running' : ''}`}
                  onClick={() => void runLocalSidecarAction(op)}
                >
                  <span className="local-action-icon">{icon}</span>
                  <span className="local-action-label">
                    {activeLocalOp === op ? '处理中' : lbl}
                  </span>
                </button>
              ))}
            </div>

            {/* 选中局部 AI 图层时的强度/羽化/质感无损微调 */}
            {activeSubLayer?.category === 'local_ai' && (() => {
              const lp = activeSubLayer.params as LocalAiParams;
              if (lp.op === 'super_res') return null;
              return (
                <div className="local-layer-tune">
                  <div className="mask-bind-head">
                    <span className="mask-bind-title">{activeSubLayer.label} · 无损微调</span>
                  </div>
                  <ParamSlider
                    label="强度"
                    value={lp.opacity ?? 100}
                    min={0}
                    max={100}
                    suffix="%"
                    defaultVal={100}
                    onChange={(v) => updateLayerParams(activeSubLayer.id, { opacity: v }, false)}
                    onCommit={commitSubLayer}
                  />
                  <ParamSlider
                    label="羽化"
                    value={lp.feather ?? 8}
                    min={0}
                    max={40}
                    defaultVal={8}
                    onChange={(v) => updateLayerParams(activeSubLayer.id, { feather: v }, false)}
                    onCommit={commitSubLayer}
                  />
                  {lp.op === 'skin_retouch' && (
                    <ParamSlider
                      label="质感"
                      value={lp.texturePreserve ?? 55}
                      min={0}
                      max={100}
                      suffix="%"
                      defaultVal={55}
                      onChange={(v) =>
                        updateLayerParams(activeSubLayer.id, { texturePreserve: v }, false)
                      }
                      onCommit={() => {
                        void runLocalSidecarAction('skin_retouch', {
                          texturePreserve: lp.texturePreserve ?? 55,
                          targetLayerId: activeSubLayer.id
                        });
                      }}
                    />
                  )}
                </div>
              );
            })()}
          </div>
        )}

        {/* 4. 精修 · 超分（独立全图超清面板，不受局部选区干扰） */}
        {workspaceSubTab === 'super_res' && (() => {
          const srLayer = activeSubLayer?.category === 'local_ai' ? activeSubLayer : null;
          const lp = srLayer ? (srLayer.params as LocalAiParams) : null;
          const chosenScale: 2 | 4 = lp?.scaleFactor ?? superResScale;
          const baseW = activeAsset?.previewWidth ?? 0;
          const baseH = activeAsset?.previewHeight ?? 0;
          const outW = baseW * chosenScale;
          const outH = baseH * chosenScale;

          return (
            <div className="local-panel-stack">
              <div className="param-section-label">全图高清超分</div>
              <div className="superres-card">
                {activeAsset && (
                  <>
                    <div className="superres-meta-row">
                      <span>当前画幅</span>
                      <span className="tnum" style={{ color: 'var(--ink)', fontWeight: 600 }}>
                        {baseW} × {baseH}
                      </span>
                    </div>
                    <div className="superres-meta-row">
                      <span>目标画幅</span>
                      <span className="tnum" style={{ color: 'var(--accent)', fontWeight: 600 }}>
                        {outW} × {outH}
                      </span>
                    </div>
                  </>
                )}

                <div style={{ display: 'flex', gap: 6 }}>
                  {([2, 4] as const).map((sf) => (
                    <button
                      key={sf}
                      type="button"
                      data-prism-target={`cuda:super_res_scale_${sf}`}
                      disabled={localOpRunning}
                      className={pillCls(chosenScale === sf)}
                      style={{ flex: 1 }}
                      onClick={() => {
                        setSuperResScale(sf);
                        if (srLayer) {
                          void runLocalSidecarAction('super_res', {
                            scaleFactor: sf,
                            targetLayerId: srLayer.id
                          });
                        }
                      }}
                    >
                      {sf === 2 ? '2× 超清' : '4× 极清'}
                    </button>
                  ))}
                </div>

                <button
                  type="button"
                  data-prism-target="cuda:super_res"
                  disabled={localOpRunning}
                  className="superres-cta pressable"
                  onClick={() =>
                    void runLocalSidecarAction('super_res', {
                      scaleFactor: chosenScale,
                      targetLayerId: srLayer?.id
                    })
                  }
                >
                  <Expand size={15} strokeWidth={1.85} />
                  <span>{activeLocalOp === 'super_res' ? '超分重建中…' : '一键高清超分'}</span>
                </button>
              </div>

              {srLayer && lp && (
                <div className="local-layer-tune">
                  <div className="mask-bind-head">
                    <span className="mask-bind-title">超分 · 无损微调</span>
                  </div>
                  <ParamSlider
                    label="强度"
                    value={lp.opacity ?? 100}
                    min={0}
                    max={100}
                    suffix="%"
                    defaultVal={100}
                    onChange={(v) => updateLayerParams(srLayer.id, { opacity: v }, false)}
                    onCommit={commitSubLayer}
                  />
                </div>
              )}
            </div>
          );
        })()}

        {/* 5. 调色 · 色彩（颜色空间） */}
        {workspaceSubTab === 'color_space' && (() => {
          const p = (activeSubLayer?.params as ColorSpaceParams | undefined) ?? (LAYER_META.color_space.defaultParams as ColorSpaceParams);
          return (
            <>
              <div className="param-section-label">色彩模型</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(['Lab', 'YCbCr', 'HSI', 'HSV', 'GRAY', 'XYZ'] as const).map((sp) => (
                  <button key={sp} className={pillCls(Boolean(activeSubLayer) && p.space === sp)} onClick={() => mutateSubLayer('color_space', { space: sp }, true)}>
                    {sp === 'GRAY' ? '灰度' : sp}
                  </button>
                ))}
              </div>

              <div className="param-section-label">输出语义</div>
              <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap' }}>
                {(
                  [
                    ['analyze', '分析'],
                    ['adjust_back', '调回'],
                    ['extract_channel', '抽单']
                  ] as const
                ).map(([m, lbl]) => (
                  <button key={m} className={pillCls(p.mode === m)} onClick={() => mutateSubLayer('color_space', { mode: m }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              {p.mode === 'analyze' && p.space !== 'GRAY' && (
                <div style={{ display: 'flex', gap: 5 }}>
                  <button className={pillCls(p.viewLayout === 'composite')} onClick={() => mutateSubLayer('color_space', { viewLayout: 'composite' }, true)}>
                    合成
                  </button>
                  <button className={pillCls(p.viewLayout === 'split_channels')} onClick={() => mutateSubLayer('color_space', { viewLayout: 'split_channels' }, true)}>
                    分看
                  </button>
                </div>
              )}

              {p.mode === 'extract_channel' && p.space !== 'GRAY' && (
                <div style={{ display: 'flex', gap: 5 }}>
                  {([0, 1, 2] as const).map((idx) => (
                    <button key={idx} className={pillCls(p.channelIndex === idx)} onClick={() => mutateSubLayer('color_space', { channelIndex: idx }, true)}>
                      {channelLabels[idx]}
                    </button>
                  ))}
                </div>
              )}

              <div className="param-section-label">通道微调</div>
              <ParamSlider targetKey="slider:color_space.c0" label={channelLabels[0]} value={p.c0} min={-100} max={100} onChange={(v) => mutateSubLayer('color_space', { c0: v })} onCommit={commitSubLayer} />
              {p.space !== 'GRAY' && (
                <>
                  <ParamSlider targetKey="slider:color_space.c1" label={channelLabels[1]} value={p.c1} min={-100} max={100} onChange={(v) => mutateSubLayer('color_space', { c1: v })} onCommit={commitSubLayer} />
                  <ParamSlider targetKey="slider:color_space.c2" label={channelLabels[2]} value={p.c2} min={-100} max={100} onChange={(v) => mutateSubLayer('color_space', { c2: v })} onCommit={commitSubLayer} />
                </>
              )}
              {renderLayerMaskStrip(activeSubLayer, 'color_space')}
            </>
          );
        })()}

        {/* 6. 处理 · 分割（黑白二值化） */}
        {workspaceSubTab === 'threshold' && (() => {
          const p = (activeSubLayer?.params as ThresholdParams | undefined) ?? (LAYER_META.threshold.defaultParams as ThresholdParams);
          const isAdaptive = p.mode === 'adaptive_mean' || p.mode === 'adaptive_gaussian';
          return (
            <>
              <div className="param-section-label">二值化模式</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(
                  [
                    ['manual', '手动'],
                    ['otsu', '自动'],
                    ['triangle', '三角'],
                    ['adaptive_mean', '局部'],
                    ['adaptive_gaussian', '柔局']
                  ] as const
                ).map(([m, lbl]) => (
                  <button key={m} className={pillCls(Boolean(activeSubLayer) && p.mode === m)} onClick={() => mutateSubLayer('threshold', { mode: m }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="param-section-label">阈值参数</div>
              {!isAdaptive && (
                <ParamSlider
                  targetKey="slider:threshold.value"
                  label="分界"
                  value={p.mode === 'manual' ? p.value : (computedThreshold ?? p.value)}
                  min={0}
                  max={255}
                  defaultVal={128}
                  onChange={(v) => mutateSubLayer('threshold', { mode: 'manual', value: v })}
                  onCommit={commitSubLayer}
                />
              )}

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5 }}>反色</span>
                <button className={pillCls(p.invert)} onClick={() => mutateSubLayer('threshold', { invert: !p.invert }, true)}>
                  {p.invert ? '已开' : '关闭'}
                </button>
              </div>

              {isAdaptive && (
                <>
                  <ParamSlider label="区域" value={p.blockSize} min={3} max={51} step={2} defaultVal={15} onChange={(v) => mutateSubLayer('threshold', { blockSize: v })} onCommit={commitSubLayer} />
                  <ParamSlider label="偏移" value={p.cOffset} min={-30} max={30} defaultVal={4} onChange={(v) => mutateSubLayer('threshold', { cOffset: v })} onCommit={commitSubLayer} />
                </>
              )}
            </>
          );
        })()}

        {/* 7. 处理 · 形态（全运算 + 结构核平铺） */}
        {workspaceSubTab === 'morphology' && (() => {
          const p = (activeSubLayer?.params as MorphologyParams | undefined) ?? (LAYER_META.morphology.defaultParams as MorphologyParams);
          return (
            <>
              <div className="param-section-label">形态运算</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(
                  [
                    ['erode', '腐蚀'],
                    ['dilate', '膨胀'],
                    ['open', '去杂'],
                    ['close', '补洞'],
                    ['gradient', '轮廓'],
                    ['tophat', '顶帽'],
                    ['blackhat', '黑帽']
                  ] as const
                ).map(([op, lbl]) => (
                  <button key={op} className={pillCls(Boolean(activeSubLayer) && p.op === op)} onClick={() => mutateSubLayer('morphology', { op }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="param-section-label">结构核</div>
              <KernelMatrixPreview shape={p.shape} ksize={p.ksize} />
              <div style={{ display: 'flex', gap: 5, justifyContent: 'center' }}>
                {(
                  [
                    ['rect', '方形'],
                    ['ellipse', '圆形'],
                    ['cross', '十字']
                  ] as const
                ).map(([sh, lbl]) => (
                  <button key={sh} className={pillCls(p.shape === sh)} onClick={() => mutateSubLayer('morphology', { shape: sh }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              <ParamSlider targetKey="slider:morphology.ksize" label="大小" value={p.ksize} min={3} max={31} step={2} defaultVal={5} onChange={(v) => mutateSubLayer('morphology', { ksize: v })} onCommit={commitSubLayer} />
              <ParamSlider label="次数" value={p.iterations} min={1} max={10} defaultVal={1} onChange={(v) => mutateSubLayer('morphology', { iterations: v })} onCommit={commitSubLayer} />
            </>
          );
        })()}

        {/* 8. 处理 · 滤波（平滑锐化 / 边缘检测 / 添加噪声 全部平铺） */}
        {workspaceSubTab === 'filter' && (() => {
          const p = (activeSubLayer?.params as FilterParams | undefined) ?? (LAYER_META.filter.defaultParams as FilterParams);
          const isNoise = p.mode === 'noise_gaussian' || p.mode === 'noise_salt';
          return (
            <>
              <div className="param-section-label">平滑与锐化</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(
                  [
                    ['gaussian', '柔化'],
                    ['mean', '均匀'],
                    ['median', '去噪'],
                    ['bilateral', '保边'],
                    ['usm', '清晰'],
                    ['laplacian', '锐化']
                  ] as const
                ).map(([m, lbl]) => (
                  <button key={m} className={pillCls(Boolean(activeSubLayer) && p.mode === m)} onClick={() => mutateSubLayer('filter', { mode: m }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="param-section-label">边缘检测</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(
                  [
                    ['sobel', '边缘'],
                    ['canny', '线稿']
                  ] as const
                ).map(([m, lbl]) => (
                  <button key={m} className={pillCls(Boolean(activeSubLayer) && p.mode === m)} onClick={() => mutateSubLayer('filter', { mode: m }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              <div className="param-section-label">添加噪声</div>
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(
                  [
                    ['noise_gaussian', '柔噪'],
                    ['noise_salt', '颗粒']
                  ] as const
                ).map(([m, lbl]) => (
                  <button key={m} className={pillCls(Boolean(activeSubLayer) && p.mode === m)} onClick={() => mutateSubLayer('filter', { mode: m }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              {!isNoise && p.mode !== 'canny' && p.mode !== 'sobel' && (
                <ParamSlider targetKey="slider:filter.strength" label="强度" value={p.strength} min={1} max={31} step={2} defaultVal={5} onChange={(v) => mutateSubLayer('filter', { strength: v })} onCommit={commitSubLayer} />
              )}

              {p.mode === 'canny' && (
                <>
                  <ParamSlider label="低阈" value={p.cannyLow} min={10} max={200} defaultVal={60} onChange={(v) => mutateSubLayer('filter', { cannyLow: v })} onCommit={commitSubLayer} />
                  <ParamSlider label="高阈" value={p.cannyHigh} min={50} max={300} defaultVal={150} onChange={(v) => mutateSubLayer('filter', { cannyHigh: v })} onCommit={commitSubLayer} />
                </>
              )}

              {isNoise && (
                <ParamSlider label="密度" value={p.noiseAmount} min={1} max={100} defaultVal={20} onChange={(v) => mutateSubLayer('filter', { noiseAmount: v })} onCommit={commitSubLayer} />
              )}

              {renderLayerMaskStrip(activeSubLayer, 'filter')}
            </>
          );
        })()}

        {/* 9. 风格 · 色调（标准 .cube 3D LUT 电影色调） */}
        {workspaceSubTab === 'lut' && (() => {
          const p = (activeSubLayer?.params as StyleParams | undefined) ?? {
            ...(LAYER_META.style.defaultParams as StyleParams),
            styleMode: 'lut' as const,
            lutId: 'film',
            intensity: 52
          };
          const handleImportCube = async () => {
            const api = (window as any).prismAPI;
            if (!api?.importCubeLut) {
              showToast('请在桌面版导入自定义 .cube 滤镜');
              return;
            }
            const res = await api.importCubeLut();
            if (res?.canceled || !res?.text) return;
            setUserLuts((prev) => [
              ...prev.filter((x) => x.id !== res.id),
              { id: res.id, label: res.label, text: res.text }
            ]);
            mutateSubLayer(
              'style',
              { styleMode: 'lut', lutId: res.id, customCubeText: res.text, intensity: 70 },
              true,
              { styleMode: 'lut', lutId: res.id, customCubeText: res.text, intensity: 70 }
            );
            showToast(`已导入滤镜：${res.label}`);
          };
          return (
            <>
              <div className="param-section-label">电影色调</div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, 1fr)', gap: 6 }}>
                  {BUILTIN_LUTS.map((lut) => {
                    const active = Boolean(activeSubLayer) && p.lutId === lut.id && !p.customCubeText;
                    return (
                      <button
                        key={lut.id}
                        className="style-card pressable"
                        onClick={() =>
                          mutateSubLayer(
                            'style',
                            { styleMode: 'lut', lutId: lut.id, customCubeText: undefined, intensity: p.intensity ?? 52 },
                            true,
                            { styleMode: 'lut', lutId: lut.id, intensity: 52 }
                          )
                        }
                        style={{
                          border: active
                            ? '1.6px solid var(--accent)'
                            : '1px solid rgba(255,255,255,0.82)',
                          borderRadius: 10,
                          padding: '5px 3px',
                          background: active ? 'rgba(255,255,255,0.88)' : 'rgba(255,255,255,0.48)',
                          cursor: 'pointer',
                          display: 'flex',
                          flexDirection: 'column',
                          alignItems: 'center',
                          gap: 4
                        }}
                      >
                        <span
                          style={{
                            width: 24,
                            height: 16,
                            borderRadius: 6,
                            background: `linear-gradient(135deg, ${lut.swatch[0]}, ${lut.swatch[1]})`,
                            boxShadow: 'inset 0 1px 0 rgba(255,255,255,0.65)'
                          }}
                        />
                        <span
                          style={{
                            fontSize: 11,
                            fontWeight: active ? 600 : 400,
                            color: active ? 'var(--accent)' : '#253146'
                          }}
                        >
                          {lut.label}
                        </span>
                      </button>
                    );
                  })}
                  <button
                    className="style-card pressable"
                    onClick={handleImportCube}
                    style={{
                      border: '1px dashed rgba(76,130,232,0.48)',
                      borderRadius: 10,
                      padding: '5px 3px',
                      background: 'rgba(255,255,255,0.42)',
                      cursor: 'pointer',
                      display: 'flex',
                      flexDirection: 'column',
                      alignItems: 'center',
                      justifyContent: 'center',
                      gap: 2,
                      color: 'var(--accent)',
                      fontSize: 11
                    }}
                  >
                    <span style={{ fontSize: 14, lineHeight: 1 }}>+</span>
                    <span>导入</span>
                  </button>
                </div>
                {userLuts.length > 0 && (
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {userLuts.map((u) => (
                      <button
                        key={u.id}
                        className={pillCls(Boolean(activeSubLayer) && p.lutId === u.id)}
                        onClick={() =>
                          mutateSubLayer(
                            'style',
                            { styleMode: 'lut', lutId: u.id, customCubeText: u.text },
                            true,
                            { styleMode: 'lut', lutId: u.id, customCubeText: u.text, intensity: 52 }
                          )
                        }
                      >
                        {u.label.slice(0, 6)}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <ParamSlider
                targetKey="slider:style.intensity"
                label="强度"
                value={p.intensity}
                min={0}
                max={100}
                suffix="%"
                defaultVal={52}
                onChange={(v) =>
                  mutateSubLayer('style', { styleMode: 'lut', intensity: v }, false, {
                    styleMode: 'lut',
                    lutId: p.lutId && p.lutId !== 'none' ? p.lutId : 'film',
                    intensity: v
                  })
                }
                onCommit={commitSubLayer}
              />
              {renderLayerMaskStrip(activeSubLayer, 'style', { styleMode: 'lut', lutId: 'film', intensity: 52 })}
            </>
          );
        })()}

        {/* 10. 风格 · 特效（6 大实时缩略图风格滤镜） */}
        {workspaceSubTab === 'effect' && (() => {
          const p = (activeSubLayer?.params as StyleParams | undefined) ?? (LAYER_META.style.defaultParams as StyleParams);
          const items: Array<[StyleParams['preset'], string]> = [
            ['sketch', '素描'],
            ['oil', '油画'],
            ['cartoon', '卡通'],
            ['vintage', '胶片'],
            ['emboss', '浮雕'],
            ['tilt_shift', '移轴']
          ];
          return (
            <>
              <div className="param-section-label">风格滤镜</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, 1fr)', gap: 8 }}>
                {items.map(([key, lbl]) => {
                  const active = Boolean(activeSubLayer) && p.preset === key;
                  return (
                    <button
                      key={key}
                      className="style-card pressable"
                      onClick={() =>
                        mutateSubLayer(
                          'style',
                          { styleMode: 'effect', preset: key },
                          true,
                          { styleMode: 'effect', preset: key, intensity: 85 }
                        )
                      }
                      style={{
                        border: active
                          ? '1.8px solid var(--accent)'
                          : '1px solid rgba(255,255,255,0.82)',
                        borderRadius: 12,
                        padding: 4,
                        background: active ? 'rgba(255,255,255,0.86)' : 'rgba(255,255,255,0.52)',
                        cursor: 'pointer',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 4,
                        alignItems: 'center'
                      }}
                    >
                      <div
                        style={{
                          width: '100%',
                          aspectRatio: '16 / 10',
                          borderRadius: 8,
                          overflow: 'hidden',
                          background: 'rgba(212,224,240,0.6)'
                        }}
                      >
                        {styleThumbs[key] && (
                          <img
                            src={styleThumbs[key]}
                            alt=""
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        )}
                      </div>
                      <span
                        style={{
                          fontSize: 11.5,
                          fontWeight: active ? 600 : 400,
                          color: active ? 'var(--accent)' : '#253146'
                        }}
                      >
                        {lbl}
                      </span>
                    </button>
                  );
                })}
              </div>
              <ParamSlider
                targetKey="slider:style.intensity"
                label="强度"
                value={p.intensity}
                min={0}
                max={100}
                suffix="%"
                defaultVal={85}
                onChange={(v) =>
                  mutateSubLayer('style', { styleMode: 'effect', intensity: v }, false, {
                    styleMode: 'effect',
                    preset: p.preset,
                    intensity: v
                  })
                }
                onCommit={commitSubLayer}
              />
              {renderLayerMaskStrip(activeSubLayer, 'style', { styleMode: 'effect', preset: p.preset, intensity: 85 })}
            </>
          );
        })()}

        {/* 11. 构图 · 合并（双图叠加与混合模式） */}
        {workspaceSubTab === 'merge' && (() => {
          const p = (activeSubLayer?.params as MergeParams | undefined) ?? (LAYER_META.merge.defaultParams as MergeParams);
          const others = assetOrder.filter((id) => id !== activeAssetId);
          return (
            <>
              <div className="param-section-label">叠加素材</div>
              {others.length === 0 ? (
                <span style={{ fontSize: 11.5, color: 'var(--ink-soft)' }}>
                  请先在素材箱导入第二张照片即可叠加
                </span>
              ) : (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                  {others.map((id) => (
                    <button
                      key={id}
                      className={pillCls(Boolean(activeSubLayer) && p.overlayAssetId === id)}
                      onClick={() => mutateSubLayer('merge', { overlayAssetId: id }, true)}
                    >
                      {assets[id].name.slice(0, 8)}
                    </button>
                  ))}
                </div>
              )}

              <div className="param-section-label">混合参数</div>
              <ParamSlider targetKey="slider:merge.opacity" label="透明" value={p.opacity} min={0} max={100} suffix="%" defaultVal={60} onChange={(v) => mutateSubLayer('merge', { opacity: v })} onCommit={commitSubLayer} />
              <ParamSlider label="大小" value={p.scale} min={0.1} max={3} step={0.05} defaultVal={1} onChange={(v) => mutateSubLayer('merge', { scale: v })} onCommit={commitSubLayer} />

              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                {(
                  [
                    ['normal', '正常'],
                    ['multiply', '叠底'],
                    ['screen', '滤色'],
                    ['overlay', '叠加'],
                    ['difference', '差值']
                  ] as const
                ).map(([m, lbl]) => (
                  <button key={m} className={pillCls(p.blendMode === m)} onClick={() => mutateSubLayer('merge', { blendMode: m }, true)}>
                    {lbl}
                  </button>
                ))}
              </div>

              <button
                className={pillCls(false)}
                onClick={() => mutateSubLayer('merge', { offsetX: 0, offsetY: 0, scale: 1 }, true)}
              >
                居中复位
              </button>
            </>
          );
        })()}

        {/* 12. 构图 · 变形（旋转/翻转/裁剪 + 分辨率直接平铺） */}
        {workspaceSubTab === 'geometry' && (() => {
          const baseDefault = LAYER_META.geometry.defaultParams as GeometryParams;
          const p: GeometryParams = (activeSubLayer?.params as GeometryParams | undefined) ?? {
            ...baseDefault,
            resizeWidth: activeAsset?.width ?? baseDefault.resizeWidth,
            resizeHeight: activeAsset?.height ?? baseDefault.resizeHeight
          };
          return (
            <>
              <div className="param-section-label">旋转与翻转</div>
              <ParamSlider targetKey="slider:geometry.rotateDeg" label="旋转" value={p.rotateDeg} min={-180} max={180} step={0.5} suffix="°" onChange={(v) => mutateSubLayer('geometry', { rotateDeg: v })} onCommit={commitSubLayer} />

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5 }}>扩画布</span>
                <button className={pillCls(p.expandCanvas)} onClick={() => mutateSubLayer('geometry', { expandCanvas: !p.expandCanvas }, true)}>
                  {p.expandCanvas ? '扩展' : '保尺寸'}
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <span style={{ fontSize: 12.5 }}>翻转</span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <button
                    className={pillCls(p.flipH)}
                    onClick={() => mutateSubLayer('geometry', { flipH: !p.flipH }, true)}
                    title="左右翻转"
                  >
                    <FlipHorizontal2 size={14} />
                  </button>
                  <button
                    className={pillCls(p.flipV)}
                    onClick={() => mutateSubLayer('geometry', { flipV: !p.flipV }, true)}
                    title="上下翻转"
                  >
                    <FlipVertical2 size={14} />
                  </button>
                </div>
              </div>

              <button
                className={pillCls(false)}
                onClick={() =>
                  mutateSubLayer('geometry', { aspectPreset: 'free', crop: { x: 0, y: 0, w: 1, h: 1 } }, true)
                }
              >
                还原裁剪框
              </button>

              {activeAsset && (
                <>
                  <div className="param-section-label">分辨率</div>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                    <span style={{ fontSize: 12 }}>改分辨率</span>
                    <button className={pillCls(p.resizeEnabled)} onClick={() => mutateSubLayer('geometry', { resizeEnabled: !p.resizeEnabled }, true)}>
                      {p.resizeEnabled ? '已开' : '关闭'}
                    </button>
                  </div>
                  <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
                    <label style={{ fontSize: 11, color: 'var(--ink-soft)' }}>
                      宽
                      <input
                        type="number"
                        value={p.resizeWidth}
                        onChange={(e) => {
                          const w = Math.max(16, Number(e.target.value) || 16);
                          const h = p.lockAspect
                            ? Math.max(16, Math.round((w * activeAsset.height) / activeAsset.width))
                            : p.resizeHeight;
                          mutateSubLayer('geometry', { resizeEnabled: true, resizeWidth: w, resizeHeight: h }, true);
                        }}
                        style={{
                          width: '100%',
                          marginTop: 3,
                          padding: '4px 7px',
                          borderRadius: 8,
                          border: '1px solid rgba(40,56,82,0.16)',
                          background: 'rgba(255,255,255,0.72)',
                          fontSize: 12
                        }}
                      />
                    </label>
                    <label style={{ fontSize: 11, color: 'var(--ink-soft)' }}>
                      高
                      <input
                        type="number"
                        value={p.resizeHeight}
                        onChange={(e) => {
                          const h = Math.max(16, Number(e.target.value) || 16);
                          const w = p.lockAspect
                            ? Math.max(16, Math.round((h * activeAsset.width) / activeAsset.height))
                            : p.resizeWidth;
                          mutateSubLayer('geometry', { resizeEnabled: true, resizeWidth: w, resizeHeight: h }, true);
                        }}
                        style={{
                          width: '100%',
                          marginTop: 3,
                          padding: '4px 7px',
                          borderRadius: 8,
                          border: '1px solid rgba(40,56,82,0.16)',
                          background: 'rgba(255,255,255,0.72)',
                          fontSize: 12
                        }}
                      />
                    </label>
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5 }}>
                    {(
                      [
                        ['nearest', '临近'],
                        ['linear', '线性'],
                        ['cubic', '双三次'],
                        ['lanczos', '超清']
                      ] as const
                    ).map(([ip, lbl]) => (
                      <button key={ip} className={pillCls(p.interp === ip)} onClick={() => mutateSubLayer('geometry', { interp: ip }, true)}>
                        {lbl}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </>
          );
        })()}
      </div>

      {/* 底部精致磨砂短横条（对齐 07/08 标杆） */}
      <div className="panel-bottom-handle" />
    </aside>
    </div>
  );
};
