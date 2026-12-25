import React, { useEffect, useRef, useState } from 'react';
import type { MaskBufferData } from '@shared/types';
import { usePrismStore } from '../store/prismStore';
import {
  computeMaskBbox,
  pngBytesToMaskAlpha,
  rgbaToPngBytes
} from '../engine/imageUtils';

interface Props {
  width: number;
  height: number;
  active: boolean;
  hideOutline?: boolean;
}

/**
 * 画布 PS 级局部选区交互层（涂抹 / 套索 / 智能点选三合一）
 * - 挂载于 photoTransformRef 内部，自动随 CSS 缩放平移 100% 像素坐标对齐
 * - Alt 键临时切换擦除；套索闭合自动填充；点选左加右减调用本地智能分割
 * - 渲染柔和冰蓝遮罩与极细冰蓝发光轮廓边（对齐参考图 03）
 */
export const MaskCanvasOverlay: React.FC<Props> = ({
  width,
  height,
  active,
  hideOutline = false
}) => {
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const renderedFrame = usePrismStore((s) => s.renderedFrame);
  const activeMaskId = usePrismStore((s) => s.activeMaskId);
  const maskVersion = usePrismStore((s) => s.maskVersion);
  const selectionTool = usePrismStore((s) => s.selectionTool);
  const brushMode = usePrismStore((s) => s.brushMode);
  const brushSize = usePrismStore((s) => s.brushSize);
  const smartClickPoints = usePrismStore((s) => s.smartClickPoints);
  const localOpRunning = usePrismStore((s) => s.localOpRunning);
  const upsertActiveMask = usePrismStore((s) => s.upsertActiveMask);
  const addSmartClickPoint = usePrismStore((s) => s.addSmartClickPoint);
  const setLocalOpRunning = usePrismStore((s) => s.setLocalOpRunning);
  const showToast = usePrismStore((s) => s.showToast);

  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const workCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef(false);
  const eraseSessionRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);
  const lassoPtsRef = useRef<Array<{ x: number; y: number }>>([]);
  const [lassoPreview, setLassoPreview] = useState<Array<{ x: number; y: number }>>([]);
  const [hoverCursor, setHoverCursor] = useState<{
    x: number;
    y: number;
    radiusPx: number;
    erasing: boolean;
  } | null>(null);
  const [altHeld, setAltHeld] = useState(false);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;
  const activeMask: MaskBufferData | null =
    activeAsset && activeMaskId ? activeAsset.masks[activeMaskId] ?? null : null;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltHeld(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') setAltHeld(false);
    };
    const onBlur = () => setAltHeld(false);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, []);

  // 同步外部 activeMask 到工作离屏画布，并渲染冰蓝半透明遮罩 + 极细冰蓝轮廓线
  const paintOverlayFromAlpha = (alpha: Uint8Array | null, w: number, h: number) => {
    const canvas = displayCanvasRef.current;
    if (!canvas) return;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);
    if (!alpha || hideOutline) return;

    const img = ctx.createImageData(w, h);
    const out = img.data;
    const thr = 28;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const idx = row + x;
        const a = alpha[idx];
        if (a <= thr) continue;
        // 4 邻域 + 2px 边界检测绘制极细发光冰蓝轮廓（#7fd3ff）
        const isEdge =
          x === 0 ||
          x === w - 1 ||
          y === 0 ||
          y === h - 1 ||
          alpha[idx - 1] <= thr ||
          alpha[idx + 1] <= thr ||
          alpha[idx - w] <= thr ||
          alpha[idx + w] <= thr;
        const isHalo =
          !isEdge &&
          x > 1 &&
          x < w - 2 &&
          y > 1 &&
          y < h - 2 &&
          (alpha[idx - 2] <= thr ||
            alpha[idx + 2] <= thr ||
            alpha[idx - w * 2] <= thr ||
            alpha[idx + w * 2] <= thr);

        const o = idx * 4;
        if (isEdge) {
          out[o] = 186;
          out[o + 1] = 236;
          out[o + 2] = 255;
          out[o + 3] = 242;
        } else if (isHalo) {
          out[o] = 110;
          out[o + 1] = 204;
          out[o + 2] = 255;
          out[o + 3] = 165;
        } else {
          out[o] = 96;
          out[o + 1] = 180;
          out[o + 2] = 255;
          out[o + 3] = Math.round((a / 255) * 56);
        }
      }
    }
    ctx.putImageData(img, 0, 0);
  };

  useEffect(() => {
    const w = Math.max(1, width);
    const h = Math.max(1, height);
    if (!workCanvasRef.current) {
      workCanvasRef.current = document.createElement('canvas');
    }
    const work = workCanvasRef.current;
    if (work.width !== w || work.height !== h) {
      work.width = w;
      work.height = h;
    }
    const wctx = work.getContext('2d', { willReadFrequently: true })!;
    wctx.clearRect(0, 0, w, h);

    if (activeMask && activeMask.alpha.length === activeMask.width * activeMask.height) {
      // 若掩码与画布尺寸一致直接填充，否则高质缩放对齐
      if (activeMask.width === w && activeMask.height === h) {
        const img = wctx.createImageData(w, h);
        for (let i = 0; i < activeMask.alpha.length; i++) {
          const v = activeMask.alpha[i];
          const o = i * 4;
          img.data[o] = 255;
          img.data[o + 1] = 255;
          img.data[o + 2] = 255;
          img.data[o + 3] = v;
        }
        wctx.putImageData(img, 0, 0);
        paintOverlayFromAlpha(activeMask.alpha, w, h);
      } else {
        const tmp = document.createElement('canvas');
        tmp.width = activeMask.width;
        tmp.height = activeMask.height;
        const tctx = tmp.getContext('2d')!;
        const img = tctx.createImageData(activeMask.width, activeMask.height);
        for (let i = 0; i < activeMask.alpha.length; i++) {
          const v = activeMask.alpha[i];
          const o = i * 4;
          img.data[o] = 255;
          img.data[o + 1] = 255;
          img.data[o + 2] = 255;
          img.data[o + 3] = v;
        }
        tctx.putImageData(img, 0, 0);
        wctx.drawImage(tmp, 0, 0, w, h);
        const scaled = wctx.getImageData(0, 0, w, h).data;
        const alpha = new Uint8Array(w * h);
        for (let i = 0; i < alpha.length; i++) alpha[i] = scaled[i * 4 + 3];
        paintOverlayFromAlpha(alpha, w, h);
      }
    } else {
      paintOverlayFromAlpha(null, w, h);
    }
  }, [activeMask, maskVersion, width, height, hideOutline]);

  const extractWorkAlpha = (): Uint8Array => {
    const work = workCanvasRef.current!;
    const wctx = work.getContext('2d', { willReadFrequently: true })!;
    const data = wctx.getImageData(0, 0, work.width, work.height).data;
    const alpha = new Uint8Array(work.width * work.height);
    for (let i = 0; i < alpha.length; i++) alpha[i] = data[i * 4 + 3];
    return alpha;
  };

  const commitWorkCanvasToStore = () => {
    const work = workCanvasRef.current;
    if (!work) return;
    const alpha = extractWorkAlpha();
    const bbox = computeMaskBbox(alpha, work.width, work.height);
    const id = activeMaskId || `mask_${crypto.randomUUID().slice(0, 8)}`;
    upsertActiveMask({
      id,
      width: work.width,
      height: work.height,
      alpha,
      bbox
    });
  };

  const getImageCoord = (e: React.PointerEvent<HTMLDivElement>) => {
    const canvas = displayCanvasRef.current;
    if (!canvas) return { ix: 0, iy: 0, nx: 0, ny: 0, rx: 0, ry: 0, scaleToCss: 1 };
    const rect = canvas.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    return {
      ix: nx * width,
      iy: ny * height,
      nx,
      ny,
      rx: e.clientX - rect.left,
      ry: e.clientY - rect.top,
      scaleToCss: rect.width / Math.max(1, width)
    };
  };

  // 拖拽涂抹期间走纯 GPU Canvas2D 零分配实时刷色（1600px+ 稳锁 120fps），松手后绘制精确冰蓝轮廓边
  const paintFastDragPreview = () => {
    const canvas = displayCanvasRef.current;
    const work = workCanvasRef.current;
    if (!canvas || !work) return;
    if (canvas.width !== work.width || canvas.height !== work.height) {
      canvas.width = work.width;
      canvas.height = work.height;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.save();
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.globalAlpha = 0.34;
    ctx.drawImage(work, 0, 0);
    ctx.globalCompositeOperation = 'source-in';
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#6ec2ff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.restore();
  };

  const paintBrushStroke = (
    from: { x: number; y: number },
    to: { x: number; y: number },
    erasing: boolean
  ) => {
    const work = workCanvasRef.current;
    if (!work) return;
    const wctx = work.getContext('2d', { willReadFrequently: true })!;
    const radius = Math.max(3, (brushSize / 2) * (Math.max(width, height) / 900));
    wctx.save();
    wctx.globalCompositeOperation = erasing ? 'destination-out' : 'source-over';
    wctx.strokeStyle = 'rgba(255,255,255,1)';
    wctx.fillStyle = 'rgba(255,255,255,1)';
    wctx.lineCap = 'round';
    wctx.lineJoin = 'round';
    wctx.lineWidth = radius * 2;
    wctx.beginPath();
    wctx.moveTo(from.x, from.y);
    wctx.lineTo(to.x, to.y);
    wctx.stroke();
    wctx.beginPath();
    wctx.arc(to.x, to.y, radius, 0, Math.PI * 2);
    wctx.fill();
    wctx.restore();

    paintFastDragPreview();
  };

  const triggerSmartSegment = async (nx: number, ny: number, label: 0 | 1) => {
    if (!activeAsset || localOpRunning) return;
    const api = (window as any).prismAPI;
    if (!api?.sidecarSegment) {
      showToast('请在桌面客户端中使用智能点选，或先用涂抹/圈选');
      return;
    }
    const nextPoints = [...smartClickPoints, { x: nx, y: ny, label }];
    addSmartClickPoint({ x: nx, y: ny, label });
    setLocalOpRunning(true);
    try {
      const frame = renderedFrame ?? {
        width: activeAsset.previewWidth,
        height: activeAsset.previewHeight,
        rgba: activeAsset.previewRgba
      };
      const imagePng = await rgbaToPngBytes(frame.rgba, frame.width, frame.height);
      const res = await api.sidecarSegment({ imagePng, points: nextPoints });
      if (!res?.ok || !res.maskPng) {
        showToast(res?.error || '智能点选引擎仍在准备中，可先用涂抹或圈选');
        return;
      }
      const decoded = await pngBytesToMaskAlpha(new Uint8Array(res.maskPng));
      const id = activeMaskId || `mask_${crypto.randomUUID().slice(0, 8)}`;
      upsertActiveMask({
        id,
        width: decoded.width,
        height: decoded.height,
        alpha: decoded.alpha,
        bbox: res.bbox ?? decoded.bbox
      });
    } catch {
      showToast('智能点选暂不可用，已保持涂抹与圈选可用');
    } finally {
      setLocalOpRunning(false);
    }
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active || !activeAsset) return;
    // 允许中键或 Space 拖拽继续平移画布
    if (e.button === 1) return;

    if (selectionTool === 'smart_click') {
      if (e.button !== 0 && e.button !== 2) return;
      e.preventDefault();
      e.stopPropagation();
      const pt = getImageCoord(e);
      void triggerSmartSegment(pt.nx, pt.ny, e.button === 2 ? 0 : 1);
      return;
    }

    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);

    const pt = getImageCoord(e);
    const erasing = brushMode === 'erase' || e.altKey;
    eraseSessionRef.current = erasing;
    drawingRef.current = true;

    if (selectionTool === 'brush') {
      lastPtRef.current = { x: pt.ix, y: pt.iy };
      paintBrushStroke({ x: pt.ix, y: pt.iy }, { x: pt.ix, y: pt.iy }, erasing);
    } else if (selectionTool === 'lasso') {
      lassoPtsRef.current = [{ x: pt.ix, y: pt.iy }];
      setLassoPreview([{ x: pt.nx * 100, y: pt.ny * 100 }]);
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!active) return;
    const pt = getImageCoord(e);
    if (selectionTool === 'brush') {
      const imgRadius = Math.max(3, (brushSize / 2) * (Math.max(width, height) / 900));
      setHoverCursor({
        x: pt.rx,
        y: pt.ry,
        radiusPx: Math.max(4, imgRadius * pt.scaleToCss),
        erasing: brushMode === 'erase' || e.altKey || altHeld
      });
    } else if (hoverCursor) {
      setHoverCursor(null);
    }

    if (!drawingRef.current) return;
    e.stopPropagation();

    if (selectionTool === 'brush' && lastPtRef.current) {
      paintBrushStroke(lastPtRef.current, { x: pt.ix, y: pt.iy }, eraseSessionRef.current);
      lastPtRef.current = { x: pt.ix, y: pt.iy };
    } else if (selectionTool === 'lasso') {
      const arr = lassoPtsRef.current;
      const prev = arr[arr.length - 1];
      if (!prev || Math.hypot(pt.ix - prev.x, pt.iy - prev.y) >= 3) {
        arr.push({ x: pt.ix, y: pt.iy });
        setLassoPreview((old) => [...old, { x: pt.nx * 100, y: pt.ny * 100 }]);
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!drawingRef.current) return;
    e.stopPropagation();
    drawingRef.current = false;
    lastPtRef.current = null;

    if (selectionTool === 'lasso') {
      const pts = lassoPtsRef.current;
      lassoPtsRef.current = [];
      setLassoPreview([]);
      const work = workCanvasRef.current;
      if (work && pts.length >= 3) {
        const wctx = work.getContext('2d', { willReadFrequently: true })!;
        wctx.save();
        wctx.globalCompositeOperation = eraseSessionRef.current ? 'destination-out' : 'source-over';
        wctx.fillStyle = 'rgba(255,255,255,1)';
        wctx.beginPath();
        wctx.moveTo(pts[0].x, pts[0].y);
        for (let i = 1; i < pts.length; i++) wctx.lineTo(pts[i].x, pts[i].y);
        wctx.closePath();
        wctx.fill();
        wctx.restore();
        paintOverlayFromAlpha(extractWorkAlpha(), work.width, work.height);
        commitWorkCanvasToStore();
      }
      return;
    }

    if (selectionTool === 'brush') {
      commitWorkCanvasToStore();
    }
  };

  const lassoPathD =
    lassoPreview.length >= 2
      ? lassoPreview
          .map((p, i) => `${i === 0 ? 'M' : 'L'} ${p.x.toFixed(2)} ${p.y.toFixed(2)}`)
          .join(' ') + ' Z'
      : '';

  return (
    <div
      className={active ? 'mask-overlay-layer no-pan' : 'mask-overlay-layer'}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onPointerLeave={() => setHoverCursor(null)}
      onContextMenu={(e) => {
        if (active && selectionTool === 'smart_click') e.preventDefault();
      }}
      style={{
        position: 'absolute',
        inset: 0,
        borderRadius: 16,
        overflow: 'hidden',
        pointerEvents: active ? 'auto' : 'none',
        cursor: !active
          ? 'default'
          : selectionTool === 'brush'
            ? 'none'
            : selectionTool === 'smart_click'
              ? 'crosshair'
              : 'crosshair'
      }}
    >
      <canvas
        ref={displayCanvasRef}
        style={{
          width: '100%',
          height: '100%',
          display: 'block',
          pointerEvents: 'none'
        }}
      />

      {/* 实时闭合套索发光路径 */}
      {lassoPathD && (
        <svg
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', pointerEvents: 'none' }}
        >
          <path
            d={lassoPathD}
            fill="rgba(110, 196, 255, 0.16)"
            stroke="#9ee2ff"
            strokeWidth="0.45"
            strokeDasharray="1.8 1.2"
          />
        </svg>
      )}

      {/* 智能点选正/负提示标记 */}
      {active && selectionTool === 'smart_click' && smartClickPoints.length > 0 && (
        <div style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}>
          {smartClickPoints.map((pt, i) => (
            <span
              key={i}
              className={`sam-point-pin ${pt.label === 1 ? 'pos' : 'neg'}`}
              style={{ left: `${pt.x * 100}%`, top: `${pt.y * 100}%` }}
            >
              {pt.label === 1 ? '+' : '−'}
            </span>
          ))}
        </div>
      )}

      {/* 涂抹画笔实时圆环光标（Alt 切擦除变暖红虚线） */}
      {active && selectionTool === 'brush' && hoverCursor && (
        <div
          style={{
            position: 'absolute',
            left: hoverCursor.x,
            top: hoverCursor.y,
            width: hoverCursor.radiusPx * 2,
            height: hoverCursor.radiusPx * 2,
            transform: 'translate(-50%, -50%)',
            borderRadius: '50%',
            border: hoverCursor.erasing
              ? '1.5px dashed rgba(255, 128, 128, 0.95)'
              : '1.5px solid rgba(154, 224, 255, 0.96)',
            boxShadow: hoverCursor.erasing
              ? '0 0 10px rgba(255, 118, 118, 0.45)'
              : '0 0 10px rgba(118, 200, 255, 0.55)',
            pointerEvents: 'none'
          }}
        />
      )}
    </div>
  );
};
