import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, Pipette, Plus } from 'lucide-react';
import { motion } from 'motion/react';
import {
  LAYER_META,
  type GeometryParams,
  type MaskBufferData,
  type MergeParams,
  type ViewMode
} from '@shared/types';
import { usePrismStore } from '../store/prismStore';
import { OpticalBlurRenderer, type OpticalSourceFrame } from '../engine/opticalBlurRenderer';
import { MaskCanvasOverlay } from './MaskCanvasOverlay';
import {
  PILL_SPRING,
  projectVelocity,
  rubberband,
  ScalarSpring,
  SILK_SPRING,
  VelocityTracker
} from '../utils/motionPhysics';

/**
 * 屏幕空间 WebGL2 光学高斯失焦 / 局部原地虚化消融覆盖层
 * - 由 ScalarSpring 驱动模糊半径与冰蓝光边平滑收束至 0（严禁假烟雾贴图）
 */
const OpticalBlurCanvas: React.FC<{
  mode: 'global' | 'local';
  source: OpticalSourceFrame | null;
  mask: MaskBufferData | null;
  targetBlur: number;
  active: boolean;
  dominantColors: [string, string, string];
  style?: React.CSSProperties;
}> = ({ mode, source, mask, targetBlur, active, dominantColors, style }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rendererRef = useRef<OpticalBlurRenderer | null>(null);
  const blurSpringRef = useRef(new ScalarSpring(0, { damping: 1.0, response: 0.42, precision: 0.05 }));
  const glowSpringRef = useRef(new ScalarSpring(0, { damping: 1.0, response: 0.36, precision: 0.01 }));
  const propsRef = useRef({ mode, source, mask, dominantColors, active });
  propsRef.current = { mode, source, mask, dominantColors, active };

  useEffect(() => {
    const c = canvasRef.current;
    if (!c) return;
    const renderer = new OpticalBlurRenderer(c);
    rendererRef.current = renderer;
    return () => {
      renderer.dispose();
      rendererRef.current = null;
    };
  }, []);

  useEffect(() => {
    blurSpringRef.current.to(active ? targetBlur : 0);
    glowSpringRef.current.to(active ? 1 : 0);
  }, [active, targetBlur]);

  useEffect(() => {
    let raf = 0;
    const startTs = performance.now();

    const tick = (now: number) => {
      const r = rendererRef.current;
      const cur = propsRef.current;
      const blur = blurSpringRef.current.value;
      const glow = glowSpringRef.current.value;

      if (r && cur.source) {
        if (cur.mode === 'global') {
          if (cur.active || blur > 0.12) {
            r.renderGlobal(cur.source, {
              blurRadius: blur,
              dominantColors: cur.dominantColors,
              tintStrength: 0.16
            });
          } else {
            r.clear();
          }
        } else if (cur.mode === 'local' && cur.mask) {
          if (cur.active || blur > 0.12 || glow > 0.02) {
            r.renderLocal(cur.source, cur.mask, {
              blurRadius: blur,
              dominantColors: cur.dominantColors,
              contourGlow: glow,
              timeSec: (now - startTs) / 1000
            });
          } else {
            r.clear();
          }
        } else {
          r.clear();
        }
      }

      const keepRunning =
        cur.active ||
        blurSpringRef.current.active ||
        glowSpringRef.current.active ||
        blur > 0.12 ||
        (cur.mode === 'local' && glow > 0.02);

      if (keepRunning) {
        raf = requestAnimationFrame(tick);
      }
    };

    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [mode, source, mask, active, targetBlur, dominantColors]);

  const show = active || targetBlur > 0.1;

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'absolute',
        inset: 0,
        width: '100%',
        height: '100%',
        borderRadius: 16,
        pointerEvents: 'none',
        opacity: show ? 1 : 0,
        transition: 'opacity 220ms ease',
        ...style
      }}
    />
  );
};

interface Props {
  onPickImages: () => void;
}

function drawFrameToCanvas(
  canvas: HTMLCanvasElement | null,
  rgba: Uint8ClampedArray,
  width: number,
  height: number
) {
  if (!canvas) return;
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  ctx.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
}

/** 半圆弧形旋转刻度盘放射刻度预计算（对齐 12 标杆） */
const ARC_TICKS = (() => {
  const arr: Array<{ x1: number; y1: number; x2: number; y2: number; major: boolean }> = [];
  for (let deg = -80; deg <= 80; deg += 2.5) {
    const rad = ((deg - 90) * Math.PI) / 180;
    const major = Math.abs(deg % 15) < 0.01;
    const mid = Math.abs(deg % 5) < 0.01;
    const rOuter = 77;
    const rInner = major ? 64 : mid ? 68 : 71;
    arr.push({
      x1: 88 + Math.cos(rad) * rInner,
      y1: 86 + Math.sin(rad) * rInner,
      x2: 88 + Math.cos(rad) * rOuter,
      y2: 86 + Math.sin(rad) * rOuter,
      major
    });
  }
  return arr;
})();

export const CanvasViewport: React.FC<Props> = ({ onPickImages }) => {
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const assetOrder = usePrismStore((s) => s.assetOrder);
  const renderedFrame = usePrismStore((s) => s.renderedFrame);
  const viewMode = usePrismStore((s) => s.viewMode);
  const setViewMode = usePrismStore((s) => s.setViewMode);
  const sliderRatio = usePrismStore((s) => s.sliderRatio);
  const setSliderRatio = usePrismStore((s) => s.setSliderRatio);
  const eyedropperActive = usePrismStore((s) => s.eyedropperActive);
  const toggleEyedropper = usePrismStore((s) => s.toggleEyedropper);
  const paramsCollapsed = usePrismStore((s) => s.paramsCollapsed);
  const workspaceGroup = usePrismStore((s) => s.workspaceGroup);
  const workspaceSubTab = usePrismStore((s) => s.workspaceSubTab);
  const activeMaskId = usePrismStore((s) => s.activeMaskId);
  const opticalReveal = usePrismStore((s) => s.opticalReveal);
  const updateLayerParams = usePrismStore((s) => s.updateLayerParams);
  const ensureLayer = usePrismStore((s) => s.ensureLayer);
  const addNewLayer = usePrismStore((s) => s.addNewLayer);
  const aiBranch = usePrismStore((s) => s.aiBranch);
  const demoNodeId = usePrismStore((s) => s.demoNodeId);
  const interruptAiChoreography = usePrismStore((s) => s.interruptAiChoreography);
  const showToast = usePrismStore((s) => s.showToast);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;
  const selectedLayer = activeAsset?.layers.find((l) => l.id === activeAsset.selectedLayerId);
  const geometryLayer = useMemo(() => {
    if (!activeAsset) return null;
    if (selectedLayer?.category === 'geometry') return selectedLayer;
    for (let i = activeAsset.layers.length - 1; i >= 0; i--) {
      if (activeAsset.layers[i].category === 'geometry') return activeAsset.layers[i];
    }
    return null;
  }, [activeAsset?.layers, selectedLayer]);
  const mergeLayer = useMemo(() => {
    if (!activeAsset) return null;
    if (selectedLayer?.category === 'merge') return selectedLayer;
    for (let i = activeAsset.layers.length - 1; i >= 0; i--) {
      if (activeAsset.layers[i].category === 'merge') return activeAsset.layers[i];
    }
    return null;
  }, [activeAsset?.layers, selectedLayer]);
  const isAiGlowing = Boolean(aiBranch && aiBranch.assetId === activeAssetId);
  const currentDisplayFrame: OpticalSourceFrame | null = activeAsset
    ? renderedFrame ?? {
        width: activeAsset.previewWidth,
        height: activeAsset.previewHeight,
        rgba: activeAsset.previewRgba
      }
    : null;
  const localRevealMask =
    activeAsset && opticalReveal.maskId
      ? activeAsset.masks[opticalReveal.maskId] ?? null
      : activeAsset && activeMaskId
        ? activeAsset.masks[activeMaskId] ?? null
        : null;

  const [zoomPct, setZoomPct] = useState(100);
  const [spacePeek, setSpacePeek] = useState(false);
  const [sliderDragging, setSliderDragging] = useState(false);
  const [pickerInfo, setPickerInfo] = useState<{
    x: number;
    y: number;
    r: number;
    g: number;
    b: number;
    hex: string;
  } | null>(null);

  const containerRef = useRef<HTMLDivElement | null>(null);
  const photoTransformRef = useRef<HTMLDivElement | null>(null);
  const resultCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const origCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sideOrigCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const sideResCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // 物理弹簧：缩放 / 平移 / 滑线惯性 / 弧形旋转尺惯性
  const zoomS = useRef(new ScalarSpring(1, { damping: 1.0, response: 0.28, precision: 0.001 }));
  const panXS = useRef(new ScalarSpring(0, { damping: 0.86, response: 0.4, precision: 0.2 }));
  const panYS = useRef(new ScalarSpring(0, { damping: 0.86, response: 0.4, precision: 0.2 }));
  const splitS = useRef(new ScalarSpring(sliderRatio, { damping: 0.86, response: 0.34, precision: 0.001 }));
  const dialS = useRef(new ScalarSpring(0, { damping: 0.88, response: 0.3, precision: 0.02 }));
  const panVel = useRef(new VelocityTracker());
  const splitVel = useRef(new VelocityTracker());
  const dialVel = useRef(new VelocityTracker());

  const dragStateRef = useRef<{
    kind: 'pan' | 'slider' | 'merge' | 'crop_move' | 'crop_nw' | 'crop_ne' | 'crop_sw' | 'crop_se' | 'dial';
    startX: number;
    startY: number;
    initPan: { x: number; y: number };
    initOffset?: { x: number; y: number };
    initCrop?: { x: number; y: number; w: number; h: number };
    initDeg?: number;
    boxRect?: DOMRect;
  } | null>(null);

  // 驱动画布缩放和平移（直接改 transform 零 React 重绘抖动）
  useEffect(() => {
    const apply = () => {
      const el = photoTransformRef.current;
      if (el) {
        el.style.transform = `translate3d(${panXS.current.value.toFixed(1)}px, ${panYS.current.value.toFixed(1)}px, 0) scale(${zoomS.current.value.toFixed(4)})`;
      }
      const nextPct = Math.round(zoomS.current.value * 100);
      setZoomPct((prev) => (prev === nextPct ? prev : nextPct));
    };
    zoomS.current.onUpdate = apply;
    panXS.current.onUpdate = apply;
    panYS.current.onUpdate = apply;

    splitS.current.onUpdate = (r) => {
      setSliderRatio(Math.max(0.02, Math.min(0.98, r)));
    };
  }, [setSliderRatio]);

  // 同步滑线外部改动
  useEffect(() => {
    if (!splitS.current.active) {
      splitS.current.setSilent(sliderRatio);
    }
  }, [sliderRatio]);

  const resetZoomSmooth = () => {
    zoomS.current.to(1);
    panXS.current.setConfig(1.0, 0.36);
    panYS.current.setConfig(1.0, 0.36);
    panXS.current.to(0);
    panYS.current.to(0);
  };

  // 切换主图时自动居中复位缩放
  useEffect(() => {
    zoomS.current.jump(1);
    panXS.current.jump(0);
    panYS.current.jump(0);
  }, [activeAssetId]);

  // 按住 Space 瞬间查看原图（自动演播与个人实验汇报阶段让位给演示暂停）
  useEffect(() => {
    const demoOwnsSpace =
      demoNodeId === 'choreo_10' ||
      demoNodeId === 'member_1' ||
      demoNodeId === 'member_2' ||
      demoNodeId === 'member_3' ||
      demoNodeId === 'opening';
    if (demoOwnsSpace) {
      setSpacePeek(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (
        e.code === 'Space' &&
        !e.repeat &&
        document.activeElement?.tagName !== 'INPUT' &&
        document.activeElement?.tagName !== 'TEXTAREA'
      ) {
        e.preventDefault();
        setSpacePeek(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpacePeek(false);
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [demoNodeId]);

  // 绘制实时渲染结果到画布
  useEffect(() => {
    if (!activeAsset) return;
    const frame = renderedFrame ?? {
      width: activeAsset.previewWidth,
      height: activeAsset.previewHeight,
      rgba: activeAsset.previewRgba
    };
    drawFrameToCanvas(resultCanvasRef.current, frame.rgba, frame.width, frame.height);
    drawFrameToCanvas(sideResCanvasRef.current, frame.rgba, frame.width, frame.height);

    drawFrameToCanvas(
      origCanvasRef.current,
      activeAsset.previewRgba,
      activeAsset.previewWidth,
      activeAsset.previewHeight
    );
    drawFrameToCanvas(
      sideOrigCanvasRef.current,
      activeAsset.previewRgba,
      activeAsset.previewWidth,
      activeAsset.previewHeight
    );
  }, [activeAsset, renderedFrame, viewMode]);

  // 弧形旋转尺弹簧更新回写当前几何层（无递归）
  useEffect(() => {
    dialS.current.onUpdate = (deg) => {
      const id = geometryLayer?.id;
      if (id) {
        const clamped = Math.max(-180, Math.min(180, Number(deg.toFixed(1))));
        updateLayerParams(id, { rotateDeg: clamped }, false);
      }
    };
    dialS.current.onRest = () => {
      const id = geometryLayer?.id;
      if (id) {
        updateLayerParams(id, {}, true);
      }
    };
  }, [geometryLayer?.id, updateLayerParams]);

  // 光标中心平滑滚轮缩放（合并模式下按住 Shift 滚轮可缩放叠加图）
  const wheelHandlerRef = useRef<(e: WheelEvent) => void>(() => {});
  wheelHandlerRef.current = (e: WheelEvent) => {
    if (!activeAsset) return;
    e.preventDefault();
    if (workspaceSubTab === 'merge' && mergeLayer && e.shiftKey) {
      const mp = mergeLayer.params as MergeParams;
      const nextScale = Math.max(0.1, Math.min(4, (mp.scale || 1) * (e.deltaY < 0 ? 1.07 : 0.93)));
      updateLayerParams(mergeLayer.id, { scale: Number(nextScale.toFixed(2)) }, false);
      return;
    }
    if (viewMode !== 'result' && viewMode !== 'split_slider') return;

    const oldZ = zoomS.current.target;
    const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
    const nextZ = Math.max(0.25, Math.min(10, oldZ * factor));
    const el = photoTransformRef.current;
    if (el) {
      const rect = el.getBoundingClientRect();
      const cx = rect.left + rect.width / 2;
      const cy = rect.top + rect.height / 2;
      const dx = e.clientX - cx;
      const dy = e.clientY - cy;
      const scaleChange = nextZ / oldZ;
      panXS.current.setConfig(1.0, 0.28);
      panYS.current.setConfig(1.0, 0.28);
      panXS.current.to(panXS.current.target - dx * (scaleChange - 1));
      panYS.current.to(panYS.current.target - dy * (scaleChange - 1));
    }
    zoomS.current.to(nextZ);
  };

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => wheelHandlerRef.current(e);
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // 全局指针拖拽逻辑（惯性平移 / 发光滑线惯性 / 合并移位 / 无损裁剪框 / 半圆弧旋转尺）
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragStateRef.current;
      if (!d) return;

      if (d.kind === 'pan') {
        panVel.current.add(e.clientX, e.clientY);
        const boundX = Math.max(140, 280 * zoomS.current.value);
        const boundY = Math.max(120, 240 * zoomS.current.value);
        let nx = d.initPan.x + (e.clientX - d.startX);
        let ny = d.initPan.y + (e.clientY - d.startY);
        if (Math.abs(nx) > boundX) {
          nx = Math.sign(nx) * (boundX + rubberband(Math.abs(nx) - boundX, 240));
        }
        if (Math.abs(ny) > boundY) {
          ny = Math.sign(ny) * (boundY + rubberband(Math.abs(ny) - boundY, 220));
        }
        panXS.current.jump(nx);
        panYS.current.jump(ny);
      } else if (d.kind === 'slider' && d.boxRect) {
        splitVel.current.add(e.clientX, 0);
        const r = Math.max(0.02, Math.min(0.98, (e.clientX - d.boxRect.left) / Math.max(1, d.boxRect.width)));
        splitS.current.setSilent(r);
        setSliderRatio(r);
      } else if (d.kind === 'merge' && mergeLayer && d.initOffset && d.boxRect) {
        const dx = (e.clientX - d.startX) / Math.max(1, d.boxRect.width);
        const dy = (e.clientY - d.startY) / Math.max(1, d.boxRect.height);
        updateLayerParams(
          mergeLayer.id,
          {
            offsetX: Math.max(-1, Math.min(1, Number((d.initOffset.x + dx).toFixed(3)))),
            offsetY: Math.max(-1, Math.min(1, Number((d.initOffset.y + dy).toFixed(3))))
          },
          false
        );
      } else if (d.kind === 'dial' && typeof d.initDeg === 'number') {
        const gid = geometryLayer?.id ?? ensureLayer('geometry', { select: true, skipHistory: true });
        if (!gid) return;
        dialVel.current.add(e.clientX, 0);
        let deg = Math.max(-180, Math.min(180, d.initDeg + (e.clientX - d.startX) * 0.25));
        // 0° / ±45° / ±90° 轻磁吸
        for (const snap of [-90, -45, 0, 45, 90]) {
          if (Math.abs(deg - snap) < 1.1) {
            deg = snap;
            break;
          }
        }
        const rounded = Number(deg.toFixed(1));
        dialS.current.setSilent(rounded);
        updateLayerParams(gid, { rotateDeg: rounded }, false);
      } else if (d.kind.startsWith('crop_') && d.initCrop && d.boxRect) {
        const gid = geometryLayer?.id ?? ensureLayer('geometry', { select: true, skipHistory: true });
        if (!gid) return;
        const dx = (e.clientX - d.startX) / Math.max(1, d.boxRect.width);
        const dy = (e.clientY - d.startY) / Math.max(1, d.boxRect.height);
        let { x, y, w, h } = d.initCrop;
        const minSize = 0.08;
        if (d.kind === 'crop_move') {
          x = Math.max(0, Math.min(1 - w, x + dx));
          y = Math.max(0, Math.min(1 - h, y + dy));
        } else if (d.kind === 'crop_se') {
          w = Math.max(minSize, Math.min(1 - x, w + dx));
          h = Math.max(minSize, Math.min(1 - y, h + dy));
        } else if (d.kind === 'crop_nw') {
          const nx = Math.max(0, Math.min(x + w - minSize, x + dx));
          const ny = Math.max(0, Math.min(y + h - minSize, y + dy));
          w = w + (x - nx);
          h = h + (y - ny);
          x = nx;
          y = ny;
        } else if (d.kind === 'crop_ne') {
          const ny = Math.max(0, Math.min(y + h - minSize, y + dy));
          w = Math.max(minSize, Math.min(1 - x, w + dx));
          h = h + (y - ny);
          y = ny;
        } else if (d.kind === 'crop_sw') {
          const nx = Math.max(0, Math.min(x + w - minSize, x + dx));
          w = w + (x - nx);
          x = nx;
          h = Math.max(minSize, Math.min(1 - y, h + dy));
        }
        updateLayerParams(
          gid,
          { crop: { x: Number(x.toFixed(4)), y: Number(y.toFixed(4)), w: Number(w.toFixed(4)), h: Number(h.toFixed(4)) } },
          false
        );
      }
    };

    const onUp = () => {
      const d = dragStateRef.current;
      dragStateRef.current = null;
      if (!d) return;

      if (d.kind === 'pan') {
        const { vx, vy } = panVel.current.getVelocity();
        const boundX = Math.max(140, 280 * zoomS.current.value);
        const boundY = Math.max(120, 240 * zoomS.current.value);
        const projX = panXS.current.value + projectVelocity(vx, 0.994);
        const projY = panYS.current.value + projectVelocity(vy, 0.994);
        panXS.current.setConfig(0.85, 0.42);
        panYS.current.setConfig(0.85, 0.42);
        panXS.current.to(Math.max(-boundX, Math.min(boundX, projX)), vx * 0.45);
        panYS.current.to(Math.max(-boundY, Math.min(boundY, projY)), vy * 0.45);
      } else if (d.kind === 'slider' && d.boxRect) {
        setSliderDragging(false);
        const { vx } = splitVel.current.getVelocity();
        const rv = vx / Math.max(1, d.boxRect.width);
        const target = Math.max(0.03, Math.min(0.97, splitS.current.value + projectVelocity(rv, 0.99)));
        splitS.current.to(target, rv * 0.4);
      } else if (d.kind === 'dial' && geometryLayer) {
        const { vx } = dialVel.current.getVelocity();
        const degVel = vx * 0.25;
        let proj = Math.max(-180, Math.min(180, dialS.current.value + projectVelocity(degVel, 0.99)));
        for (const snap of [-90, -45, 0, 45, 90]) {
          if (Math.abs(proj - snap) < 1.3) {
            proj = snap;
            break;
          }
        }
        dialS.current.to(proj, degVel * 0.35);
      } else if (d.kind === 'merge' && mergeLayer) {
        updateLayerParams(mergeLayer.id, {}, true);
      } else if (d.kind.startsWith('crop_') && geometryLayer) {
        updateLayerParams(geometryLayer.id, {}, true);
      }
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
    };
  }, [geometryLayer, mergeLayer, ensureLayer, setSliderRatio, updateLayerParams]);

  // 圆形 9×9 像素网格放大镜实时采样
  const handleCanvasPointerMove = (e: React.PointerEvent) => {
    if (!eyedropperActive || !resultCanvasRef.current) {
      if (pickerInfo) setPickerInfo(null);
      return;
    }
    const canvas = resultCanvasRef.current;
    const rect = canvas.getBoundingClientRect();
    if (
      e.clientX < rect.left ||
      e.clientX > rect.right ||
      e.clientY < rect.top ||
      e.clientY > rect.bottom
    ) {
      setPickerInfo(null);
      return;
    }
    const px = Math.min(
      canvas.width - 1,
      Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * canvas.width))
    );
    const py = Math.min(
      canvas.height - 1,
      Math.max(0, Math.floor(((e.clientY - rect.top) / rect.height) * canvas.height))
    );
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const N = 9;
    const half = 4;
    const sx = Math.max(0, px - half);
    const sy = Math.max(0, py - half);
    const sw = Math.min(canvas.width - sx, N);
    const sh = Math.min(canvas.height - sy, N);
    const patch = ctx.getImageData(sx, sy, sw, sh).data;

    const centerIdx = ((py - sy) * sw + (px - sx)) * 4;
    const r = patch[centerIdx] ?? 0;
    const g = patch[centerIdx + 1] ?? 0;
    const b = patch[centerIdx + 2] ?? 0;
    const hex = `#${[r, g, b]
      .map((v) => v.toString(16).padStart(2, '0'))
      .join('')
      .toUpperCase()}`;

    setPickerInfo({ x: e.clientX, y: e.clientY, r, g, b, hex });

    // 绘制 9×9 圆形像素放大镜
    requestAnimationFrame(() => {
      const lc = loupeCanvasRef.current;
      if (!lc) return;
      const lctx = lc.getContext('2d');
      if (!lctx) return;
      const cell = 112 / N;
      lctx.clearRect(0, 0, 112, 112);
      for (let dy = -half; dy <= half; dy++) {
        for (let dx = -half; dx <= half; dx++) {
          const tx = Math.min(canvas.width - 1, Math.max(0, px + dx));
          const ty = Math.min(canvas.height - 1, Math.max(0, py + dy));
          const idx = ((ty - sy) * sw + (tx - sx)) * 4;
          const pr = patch[idx] ?? r;
          const pg = patch[idx + 1] ?? g;
          const pb = patch[idx + 2] ?? b;
          lctx.fillStyle = `rgb(${pr},${pg},${pb})`;
          lctx.fillRect((dx + half) * cell, (dy + half) * cell, Math.ceil(cell), Math.ceil(cell));
        }
      }
      lctx.strokeStyle = 'rgba(255,255,255,0.28)';
      lctx.lineWidth = 0.8;
      for (let k = 1; k < N; k++) {
        const pos = Math.round(k * cell) + 0.5;
        lctx.beginPath();
        lctx.moveTo(pos, 0);
        lctx.lineTo(pos, 112);
        lctx.stroke();
        lctx.beginPath();
        lctx.moveTo(0, pos);
        lctx.lineTo(112, pos);
        lctx.stroke();
      }
      lctx.strokeStyle = '#ffffff';
      lctx.lineWidth = 2;
      lctx.strokeRect(half * cell + 1, half * cell + 1, cell - 2, cell - 2);
      lctx.strokeStyle = '#4c82e8';
      lctx.lineWidth = 1;
      lctx.strokeRect(half * cell + 2.5, half * cell + 2.5, cell - 5, cell - 5);
    });
  };

  // 从素材箱拖拽图片到画布 -> 自动建「图像合并」层
  const handleDropAssetOnCanvas = (e: React.DragEvent) => {
    const draggedAssetId = e.dataTransfer.getData('application/x-prism-asset-id');
    if (draggedAssetId && activeAsset && draggedAssetId !== activeAsset.id) {
      e.preventDefault();
      e.stopPropagation();
      addNewLayer('merge', { overlayAssetId: draggedAssetId, opacity: 65 });
      showToast('已将素材叠加为合并图层，可直接在画布拖移位置');
    }
  };

  // 右侧参数台固定 276px，主画布留白严格对齐（绝不压暗、绝不虚化）
  const rightPadding = paramsCollapsed ? 44 : 314;

  const isGeometryEdit = Boolean(
    activeAsset &&
      viewMode === 'result' &&
      workspaceGroup === 'compose' &&
      workspaceSubTab === 'geometry'
  );
  const geomParams: GeometryParams | null = isGeometryEdit
    ? ((geometryLayer?.params as GeometryParams | undefined) ??
        (LAYER_META.geometry.defaultParams as GeometryParams))
    : null;
  const isLocalSelectionActive = Boolean(
    activeAsset &&
      viewMode === 'result' &&
      workspaceGroup === 'retouch' &&
      workspaceSubTab === 'local' &&
      !eyedropperActive &&
      !spacePeek
  );

  const setAspectRatio = (preset: GeometryParams['aspectPreset']) => {
    if (!activeAsset) return;
    const gid = geometryLayer?.id ?? ensureLayer('geometry', { select: true, skipHistory: true });
    if (!gid) return;
    if (preset === 'free') {
      updateLayerParams(gid, { aspectPreset: 'free' }, true);
      return;
    }
    const ratioMap = { '1:1': 1, '4:3': 4 / 3, '16:9': 16 / 9 };
    const targetRatio = ratioMap[preset];
    const imgRatio = activeAsset.previewWidth / Math.max(1, activeAsset.previewHeight);
    let w = 0.85;
    let h = (w * imgRatio) / targetRatio;
    if (h > 0.85) {
      h = 0.85;
      w = (h * targetRatio) / imgRatio;
    }
    const x = (1 - w) / 2;
    const y = (1 - h) / 2;
    updateLayerParams(
      gid,
      {
        aspectPreset: preset,
        crop: {
          x: Number(x.toFixed(4)),
          y: Number(y.toFixed(4)),
          w: Number(w.toFixed(4)),
          h: Number(h.toFixed(4))
        }
      },
      true
    );
  };

  const viewOptions = useMemo<Array<[ViewMode, string]>>(
    () => [
      ['result', '单图'],
      ['split_side', '并列'],
      ['split_slider', '滑线']
    ],
    []
  );

  return (
    <div
      ref={containerRef}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('application/x-prism-asset-id')) {
          e.preventDefault();
        }
      }}
      onDrop={handleDropAssetOnCanvas}
      onPointerMove={handleCanvasPointerMove}
      onPointerLeave={() => setPickerInfo(null)}
      style={{
        position: 'fixed',
        inset: 0,
        paddingLeft: 98,
        paddingRight: rightPadding,
        paddingTop: 76,
        paddingBottom: 64,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        transition: 'padding-right 0.36s var(--spring)',
        cursor: eyedropperActive ? 'crosshair' : activeAsset ? 'grab' : 'default'
      }}
      onPointerDown={(e) => {
        if (aiBranch?.running) interruptAiChoreography();
        if (!activeAsset || eyedropperActive) return;
        if ((e.target as HTMLElement).closest('.no-pan')) return;
        if (workspaceSubTab === 'merge' && mergeLayer && viewMode === 'result' && resultCanvasRef.current) {
          const mp = mergeLayer.params as MergeParams;
          dragStateRef.current = {
            kind: 'merge',
            startX: e.clientX,
            startY: e.clientY,
            initPan: { x: panXS.current.value, y: panYS.current.value },
            initOffset: { x: mp.offsetX || 0, y: mp.offsetY || 0 },
            boxRect: resultCanvasRef.current.getBoundingClientRect()
          };
          return;
        }
        panXS.current.active = false;
        panYS.current.active = false;
        panVel.current.reset();
        panVel.current.add(e.clientX, e.clientY);
        dragStateRef.current = {
          kind: 'pan',
          startX: e.clientX,
          startY: e.clientY,
          initPan: { x: panXS.current.value, y: panYS.current.value }
        };
      }}
      onDoubleClick={resetZoomSmooth}
    >
      <div className="canvas-center-enter">
      {/* ① 空白待导入状态（对齐 07 标杆图中央方形卡片） */}
      {!activeAsset && (
        <button
          onClick={onPickImages}
          className="glass-panel empty-import-card pressable no-drag"
          style={{
            width: 174,
            height: 174,
            borderRadius: 28,
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            gap: 12,
            color: 'rgba(34, 46, 66, 0.72)',
            fontSize: 14.5,
            cursor: 'pointer'
          }}
        >
          <Plus size={28} strokeWidth={1.6} />
          <span>拖入图像</span>
        </button>
      )}

      {/* ② 单图 / 滑线对比视图（含 AI 双色呼吸光晕） */}
      {activeAsset && (viewMode === 'result' || viewMode === 'split_slider') && (
        <div
          ref={photoTransformRef}
          className={isAiGlowing ? 'ai-glowing' : ''}
          style={{
            position: 'relative',
            transformOrigin: 'center center',
            borderRadius: 16,
            boxShadow: '0 24px 62px rgba(24, 38, 66, 0.22)',
            lineHeight: 0,
            maxWidth: '100%',
            maxHeight: '100%',
            willChange: 'transform'
          }}
        >
          {/* AI 双色呼吸光晕（左冰蓝 + 右暖金，对齐 08 标杆） */}
          <div className="ai-aura-ring" />

          {/* 结果图画布 */}
          <canvas
            ref={resultCanvasRef}
            data-prism-target="canvas:stage"
            style={{
              maxWidth: 'calc(100vw - 420px)',
              maxHeight: 'calc(100vh - 190px)',
              width: 'auto',
              height: 'auto',
              borderRadius: 16,
              display: 'block',
              opacity: spacePeek ? 0 : 1
            }}
          />

          {/* 原图叠加层（按住空格或滑线模式显示） */}
          <canvas
            ref={origCanvasRef}
            style={{
              position: 'absolute',
              inset: 0,
              width: '100%',
              height: '100%',
              borderRadius: 16,
              pointerEvents: 'none',
              opacity: spacePeek || viewMode === 'split_slider' ? 1 : 0,
              clipPath:
                viewMode === 'split_slider' && !spacePeek
                  ? `inset(0 ${(1 - sliderRatio) * 100}% 0 0)`
                  : 'none'
            }}
          />

          {/* 局部 PS 级选区画布层（涂抹 / 套索 / 智能点选 + 冰蓝发光轮廓） */}
          {currentDisplayFrame && viewMode === 'result' && !spacePeek && (
            <MaskCanvasOverlay
              width={currentDisplayFrame.width}
              height={currentDisplayFrame.height}
              active={isLocalSelectionActive}
              hideOutline={opticalReveal.mode === 'local' && opticalReveal.active}
            />
          )}

          {/* 单图模式光学虚化消融层（同时支持全局超分/磨皮失焦合焦与局部选区原地虚化消融） */}
          {viewMode === 'result' && !spacePeek && (
            <OpticalBlurCanvas
              mode={opticalReveal.mode === 'global' ? 'global' : 'local'}
              source={currentDisplayFrame}
              mask={opticalReveal.mode === 'global' ? null : localRevealMask}
              targetBlur={opticalReveal.mode !== 'none' ? opticalReveal.blur : 0}
              active={opticalReveal.mode !== 'none' && opticalReveal.active}
              dominantColors={opticalReveal.dominantColors}
            />
          )}

          {/* 发光玻璃蒙版滑线对比控件（对齐 11 标杆图） */}
          {viewMode === 'split_slider' && !spacePeek && (
            <>
              <span
                style={{
                  position: 'absolute',
                  top: 12,
                  left: 12,
                  padding: '3px 11px',
                  borderRadius: 999,
                  background: 'rgba(246, 250, 255, 0.80)',
                  border: '1px solid rgba(255,255,255,0.94)',
                  backdropFilter: 'blur(12px)',
                  fontSize: 11.5,
                  fontWeight: 500,
                  color: '#1c2636',
                  lineHeight: 1.45,
                  pointerEvents: 'none'
                }}
              >
                原图
              </span>
              <span
                style={{
                  position: 'absolute',
                  top: 12,
                  right: 12,
                  padding: '3px 11px',
                  borderRadius: 999,
                  background: 'rgba(26, 32, 43, 0.68)',
                  border: '1px solid rgba(255,255,255,0.2)',
                  backdropFilter: 'blur(12px)',
                  fontSize: 11.5,
                  fontWeight: 500,
                  color: '#fff',
                  lineHeight: 1.45,
                  pointerEvents: 'none'
                }}
              >
                结果
              </span>

              <div
                className="no-pan"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (!resultCanvasRef.current) return;
                  setSliderDragging(true);
                  splitS.current.active = false;
                  splitVel.current.reset();
                  splitVel.current.add(e.clientX, 0);
                  dragStateRef.current = {
                    kind: 'slider',
                    startX: e.clientX,
                    startY: e.clientY,
                    initPan: { x: panXS.current.value, y: panYS.current.value },
                    boxRect: resultCanvasRef.current.getBoundingClientRect()
                  };
                }}
                style={{
                  position: 'absolute',
                  top: 0,
                  bottom: 0,
                  left: `${sliderRatio * 100}%`,
                  width: 24,
                  transform: 'translateX(-50%)',
                  display: 'flex',
                  justifyContent: 'center',
                  cursor: 'ew-resize'
                }}
              >
                <div
                  style={{
                    width: 2,
                    height: '100%',
                    background: 'rgba(255, 255, 255, 0.95)',
                    boxShadow: '0 0 12px rgba(255, 255, 255, 0.95), 0 0 24px rgba(175, 212, 255, 0.65)'
                  }}
                />
                <div
                  style={{
                    position: 'absolute',
                    top: '50%',
                    left: '50%',
                    transform: `translate(-50%, -50%) scale(${sliderDragging ? 1.16 : 1})`,
                    width: 36,
                    height: 36,
                    borderRadius: '50%',
                    background: 'rgba(244, 248, 255, 0.80)',
                    border: '1.5px solid rgba(255,255,255,0.96)',
                    backdropFilter: 'blur(14px)',
                    boxShadow: sliderDragging
                      ? '0 0 0 6px rgba(255, 255, 255, 0.28), 0 8px 24px rgba(22, 36, 62, 0.32)'
                      : '0 6px 20px rgba(22, 36, 62, 0.26)',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    color: '#1e293b',
                    transition: 'transform 160ms var(--spring), box-shadow 180ms ease'
                  }}
                >
                  <ChevronLeft size={13} />
                  <ChevronRight size={13} style={{ marginLeft: -4 }} />
                </div>
              </div>
            </>
          )}

          {/* 类 Lightroom 暗边无损裁剪框（对齐 12 标杆图） */}
          {isGeometryEdit && geomParams && (
            <div style={{ position: 'absolute', inset: 0, borderRadius: 16, overflow: 'hidden' }}>
              <div
                className="no-pan"
                onPointerDown={(e) => {
                  e.stopPropagation();
                  if (!resultCanvasRef.current) return;
                  dragStateRef.current = {
                    kind: 'crop_move',
                    startX: e.clientX,
                    startY: e.clientY,
                    initPan: { x: panXS.current.value, y: panYS.current.value },
                    initCrop: { ...geomParams.crop },
                    boxRect: resultCanvasRef.current.getBoundingClientRect()
                  };
                }}
                style={{
                  position: 'absolute',
                  left: `${geomParams.crop.x * 100}%`,
                  top: `${geomParams.crop.y * 100}%`,
                  width: `${geomParams.crop.w * 100}%`,
                  height: `${geomParams.crop.h * 100}%`,
                  boxShadow: '0 0 0 9999px rgba(14, 20, 30, 0.56)',
                  border: '1.5px solid rgba(255, 255, 255, 0.94)',
                  cursor: 'move'
                }}
              >
                <div style={{ position: 'absolute', left: '33.33%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.38)' }} />
                <div style={{ position: 'absolute', left: '66.66%', top: 0, bottom: 0, width: 1, background: 'rgba(255,255,255,0.38)' }} />
                <div style={{ position: 'absolute', top: '33.33%', left: 0, right: 0, height: 1, background: 'rgba(255,255,255,0.38)' }} />
                <div style={{ position: 'absolute', top: '66.66%', left: 0, right: 0, height: 1, background: 'rgba(255,255,255,0.38)' }} />

                {(
                  [
                    ['crop_nw', { top: -3, left: -3, borderTop: '3.5px solid #fff', borderLeft: '3.5px solid #fff', cursor: 'nwse-resize' }],
                    ['crop_ne', { top: -3, right: -3, borderTop: '3.5px solid #fff', borderRight: '3.5px solid #fff', cursor: 'nesw-resize' }],
                    ['crop_sw', { bottom: -3, left: -3, borderBottom: '3.5px solid #fff', borderLeft: '3.5px solid #fff', cursor: 'nesw-resize' }],
                    ['crop_se', { bottom: -3, right: -3, borderBottom: '3.5px solid #fff', borderRight: '3.5px solid #fff', cursor: 'nwse-resize' }]
                  ] as const
                ).map(([kind, st]) => (
                  <div
                    key={kind}
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      if (!resultCanvasRef.current) return;
                      dragStateRef.current = {
                        kind,
                        startX: e.clientX,
                        startY: e.clientY,
                        initPan: { x: panXS.current.value, y: panYS.current.value },
                        initCrop: { ...geomParams.crop },
                        boxRect: resultCanvasRef.current.getBoundingClientRect()
                      };
                    }}
                    style={{
                      position: 'absolute',
                      width: 20,
                      height: 20,
                      ...st
                    }}
                  />
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* ③ 并排对比视图（左原图平滑左移 · 右侧光学合焦显影，对齐参考图 02） */}
      {activeAsset && viewMode === 'split_side' && (
        <div
          className="optical-side-stage"
          style={{
            display: 'grid',
            gridTemplateColumns: '1fr 1fr',
            gap: 16,
            maxWidth: '100%',
            maxHeight: '100%'
          }}
        >
          <motion.div
            initial={opticalReveal.mode === 'global' ? { x: 42, opacity: 0.85 } : false}
            animate={{ x: 0, opacity: 1 }}
            transition={SILK_SPRING}
            style={{ position: 'relative', borderRadius: 16, overflow: 'hidden', boxShadow: '0 18px 46px rgba(24,38,66,0.18)' }}
          >
            <canvas
              ref={sideOrigCanvasRef}
              style={{
                maxWidth: 'calc((100vw - 448px) / 2)',
                maxHeight: 'calc(100vh - 195px)',
                width: 'auto',
                height: 'auto',
                display: 'block'
              }}
            />
            <span
              style={{
                position: 'absolute',
                top: 10,
                left: 10,
                padding: '3px 10px',
                borderRadius: 999,
                background: 'rgba(246,250,255,0.84)',
                fontSize: 11.5,
                fontWeight: 500
              }}
            >
              原图
            </span>
          </motion.div>
          <motion.div
            initial={opticalReveal.mode === 'global' ? { x: -24, opacity: 0.72 } : false}
            animate={{ x: 0, opacity: 1 }}
            transition={SILK_SPRING}
            style={{ position: 'relative', borderRadius: 16, overflow: 'hidden', boxShadow: '0 18px 46px rgba(24,38,66,0.18)' }}
          >
            <canvas
              ref={sideResCanvasRef}
              data-prism-target="canvas:stage"
              style={{
                maxWidth: 'calc((100vw - 448px) / 2)',
                maxHeight: 'calc(100vh - 195px)',
                width: 'auto',
                height: 'auto',
                display: 'block'
              }}
            />
            <OpticalBlurCanvas
              mode="global"
              source={currentDisplayFrame}
              mask={null}
              targetBlur={opticalReveal.mode === 'global' ? opticalReveal.blur : 0}
              active={opticalReveal.mode === 'global' && opticalReveal.active}
              dominantColors={opticalReveal.dominantColors}
              style={{ borderRadius: 16 }}
            />
            <span
              style={{
                position: 'absolute',
                top: 10,
                left: 10,
                padding: '3px 10px',
                borderRadius: 999,
                background: 'rgba(24,30,42,0.78)',
                color: '#fff',
                fontSize: 11.5,
                fontWeight: 500
              }}
            >
              {opticalReveal.mode === 'global' && opticalReveal.active ? '显影中' : '当前结果'}
            </span>
          </motion.div>
        </div>
      )}

      </div>

      {/* 几何模式底部真正的半圆弧形旋转刻度尺 + 比例胶囊（对齐 12 标杆图） */}
      {isGeometryEdit && geomParams && (
        <div
          className="canvas-bottom-bar no-pan no-drag"
          style={{ zIndex: 44, flexDirection: 'column' }}
        >
          <div
            onPointerDown={(e) => {
              e.stopPropagation();
              dialS.current.active = false;
              dialS.current.setSilent(geomParams.rotateDeg || 0);
              dialVel.current.reset();
              dialVel.current.add(e.clientX, 0);
              dragStateRef.current = {
                kind: 'dial',
                startX: e.clientX,
                startY: e.clientY,
                initPan: { x: panXS.current.value, y: panYS.current.value },
                initDeg: geomParams.rotateDeg || 0
              };
            }}
            onDoubleClick={(e) => {
              e.stopPropagation();
              dialS.current.to(0);
            }}
            style={{
              position: 'relative',
              width: 176,
              height: 76,
              cursor: 'ew-resize',
              touchAction: 'none',
              filter: 'drop-shadow(0 10px 24px rgba(34, 54, 88, 0.16))'
            }}
            title="左右拖动微调旋转角度（0°/45°/90° 轻磁吸，双击归零）"
          >
            <svg viewBox="0 0 176 76" width="176" height="76">
              <defs>
                <linearGradient id="prismArcGlass" x1="0" y1="0" x2="0" y2="1">
                  <stop offset="0%" stopColor="rgba(250,253,255,0.84)" />
                  <stop offset="100%" stopColor="rgba(222,233,248,0.66)" />
                </linearGradient>
                <clipPath id="prismArcClip">
                  <path d="M 8 74 A 80 80 0 0 1 168 74 L 168 76 L 8 76 Z" />
                </clipPath>
              </defs>
              <path
                d="M 8 74 A 80 80 0 0 1 168 74 Q 168 75 162 75 L 14 75 Q 8 75 8 74 Z"
                fill="url(#prismArcGlass)"
                stroke="rgba(255,255,255,0.94)"
                strokeWidth="1.3"
              />
              <g clipPath="url(#prismArcClip)">
                <g transform={`rotate(${(-(geomParams.rotateDeg || 0) * 1.4).toFixed(2)} 88 86)`}>
                  {ARC_TICKS.map((t, i) => (
                    <line
                      key={i}
                      x1={t.x1.toFixed(1)}
                      y1={t.y1.toFixed(1)}
                      x2={t.x2.toFixed(1)}
                      y2={t.y2.toFixed(1)}
                      stroke={t.major ? 'rgba(28,40,62,0.72)' : 'rgba(28,40,62,0.34)'}
                      strokeWidth={t.major ? 1.4 : 1}
                      strokeLinecap="round"
                    />
                  ))}
                </g>
              </g>
              <line x1="88" y1="4" x2="88" y2="19" stroke="#4c82e8" strokeWidth="2.2" strokeLinecap="round" />
            </svg>
            <div
              className="tnum"
              style={{
                position: 'absolute',
                left: '50%',
                bottom: 12,
                transform: 'translateX(-50%)',
                fontSize: 15.5,
                fontWeight: 500,
                letterSpacing: '-0.02em',
                color: '#1c2636',
                pointerEvents: 'none'
              }}
            >
              {(geomParams.rotateDeg || 0).toFixed(1)}°
            </div>
          </div>

          <div className="compare-capsule">
            {(['free', '1:1', '4:3', '16:9'] as const).map((preset) => (
              <button
                key={preset}
                className={`compare-btn ${geomParams.aspectPreset === preset ? 'active' : ''}`}
                onClick={() => setAspectRatio(preset)}
              >
                {geomParams.aspectPreset === preset && (
                  <motion.span
                    layoutId="aspectPresetPill"
                    className="compare-btn-bg"
                    transition={PILL_SPRING}
                  />
                )}
                {preset === 'free' ? '自由' : preset}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* 画布正下方 32px 超薄磨砂对比胶囊（像素级对齐滑动底片，对齐 08 / 11 / 13 标杆图） */}
      {activeAsset && !isGeometryEdit && (
        <div className="canvas-bottom-bar no-pan no-drag">
          <div className="compare-capsule">
            {viewOptions.map(([m, label]) => (
              <button
                key={m}
                data-prism-target={`view:${m}`}
                className={`compare-btn ${viewMode === m ? 'active' : ''}`}
                onClick={() => setViewMode(m)}
              >
                {viewMode === m && (
                  <motion.span
                    layoutId="viewModePill"
                    className="compare-btn-bg"
                    transition={PILL_SPRING}
                  />
                )}
                {label}
              </button>
            ))}
          </div>

          <button
            className="zoom-pill tnum pressable"
            onClick={resetZoomSmooth}
            title="点击或双击画布平滑复位 100%"
          >
            {zoomPct}%
          </button>

          <button
            className={`loupe-toggle-btn pressable ${eyedropperActive ? 'active' : ''}`}
            onClick={toggleEyedropper}
            title="圆形 9×9 像素放大镜吸管"
          >
            <Pipette size={14} strokeWidth={1.75} />
          </button>
        </div>
      )}

      {/* 真正的圆形 9×9 像素网格放大镜浮标 */}
      {eyedropperActive && pickerInfo && (
        <div
          style={{
            position: 'fixed',
            left: Math.min(window.innerWidth - 140, pickerInfo.x + 22),
            top: Math.max(20, pickerInfo.y - 126),
            zIndex: 75,
            pointerEvents: 'none',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            gap: 7
          }}
        >
          <div
            style={{
              width: 112,
              height: 112,
              borderRadius: '50%',
              overflow: 'hidden',
              border: '3px solid rgba(255,255,255,0.94)',
              boxShadow:
                '0 14px 36px rgba(18,30,52,0.30), 0 0 0 1px rgba(34,54,88,0.14), inset 0 0 12px rgba(0,0,0,0.18)',
              background: '#fff'
            }}
          >
            <canvas
              ref={loupeCanvasRef}
              width={112}
              height={112}
              style={{ width: '100%', height: '100%', display: 'block', imageRendering: 'pixelated' }}
            />
          </div>
          <div
            className="tnum"
            style={{
              padding: '4px 10px',
              borderRadius: 999,
              background: 'rgba(22, 27, 36, 0.90)',
              border: '1px solid rgba(255,255,255,0.18)',
              color: '#fff',
              display: 'inline-flex',
              alignItems: 'center',
              gap: 7,
              fontSize: 11,
              boxShadow: '0 8px 20px rgba(12,18,30,0.28)',
              whiteSpace: 'nowrap'
            }}
          >
            <span
              style={{
                width: 12,
                height: 12,
                borderRadius: '50%',
                background: pickerInfo.hex,
                border: '1.5px solid #fff'
              }}
            />
            <span>{pickerInfo.hex}</span>
            <span style={{ opacity: 0.65 }}>
              {pickerInfo.r},{pickerInfo.g},{pickerInfo.b}
            </span>
          </div>
        </div>
      )}
    </div>
  );
};
