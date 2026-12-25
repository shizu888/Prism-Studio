import React, { useEffect, useMemo, useRef, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { motion } from 'motion/react';
import {
  LAYER_META,
  type CurveParams,
  type CurvePoint,
  type HslChannel,
  type HslParams
} from '@shared/types';
import { usePrismStore } from '../store/prismStore';
import { buildMonotoneCurveLut } from '../worker/fastPixelOps';
import { PILL_SPRING, ScalarSpring } from '../utils/motionPhysics';

const HUE_BEADS: Array<{ name: string; color: string; glow: string }> = [
  { name: '红', color: '#f04c4c', glow: 'rgba(240, 76, 76, 0.55)' },
  { name: '橙', color: '#f58c2a', glow: 'rgba(245, 140, 42, 0.55)' },
  { name: '黄', color: '#f4d336', glow: 'rgba(244, 211, 54, 0.55)' },
  { name: '绿', color: '#4ecc5a', glow: 'rgba(78, 204, 90, 0.55)' },
  { name: '青', color: '#38d3c5', glow: 'rgba(56, 211, 197, 0.55)' },
  { name: '蓝', color: '#3d84f7', glow: 'rgba(61, 132, 247, 0.55)' },
  { name: '紫', color: '#8f4ef6', glow: 'rgba(143, 78, 246, 0.55)' },
  { name: '品', color: '#dc3ef0', glow: 'rgba(220, 62, 240, 0.55)' }
];

const CURVE_CHANNELS: Array<{
  key: CurveParams['activeChannel'];
  label: string;
  stroke: string;
  glow: string;
}> = [
  { key: 'rgb', label: 'RGB', stroke: '#ffffff', glow: 'rgba(130, 210, 255, 0.72)' },
  { key: 'r', label: '红', stroke: '#ff7b7b', glow: 'rgba(255, 110, 110, 0.65)' },
  { key: 'g', label: '绿', stroke: '#5cd98e', glow: 'rgba(92, 217, 142, 0.65)' },
  { key: 'b', label: '蓝', stroke: '#6ab0ff', glow: 'rgba(106, 176, 255, 0.72)' }
];

const DEFAULT_CURVE_POINTS: CurvePoint[] = [
  { x: 0, y: 0 },
  { x: 255, y: 255 }
];

interface HslSliderProps {
  label: string;
  value: number;
  targetKey: string;
  variant: 'hue' | 'sat' | 'lum';
  accentColor: string;
  onChange: (v: number) => void;
  onCommit: () => void;
}

const HslFineSlider: React.FC<HslSliderProps> = ({
  label,
  value,
  targetKey,
  variant,
  accentColor,
  onChange,
  onCommit
}) => {
  const aiActiveSliderKey = usePrismStore((s) => s.aiActiveSliderKey);
  const [dragging, setDragging] = useState(false);
  const [snapFlash, setSnapFlash] = useState(false);
  const hitRef = useRef<HTMLDivElement | null>(null);
  const wasZeroRef = useRef(value === 0);
  const resetSpringRef = useRef<ScalarSpring | null>(null);

  const isAiDriving = aiActiveSliderKey === targetKey;
  const isActive = dragging || isAiDriving;
  const pct = Math.max(0, Math.min(100, ((value + 100) / 200) * 100));
  const fillLeft = Math.min(50, pct);
  const fillWidth = Math.abs(pct - 50);

  const updateFromClientX = (clientX: number) => {
    const el = hitRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / Math.max(1, rect.width)));
    let raw = -100 + ratio * 200;
    if (Math.abs(raw) < 4.2) {
      raw = 0;
      if (!wasZeroRef.current) {
        setSnapFlash(true);
        window.setTimeout(() => setSnapFlash(false), 220);
      }
      wasZeroRef.current = true;
    } else {
      wasZeroRef.current = false;
    }
    onChange(Math.round(raw));
  };

  const handleDoubleClick = () => {
    setDragging(true);
    const sp = new ScalarSpring(value, { damping: 1.0, response: 0.26, precision: 0.05 });
    resetSpringRef.current = sp;
    sp.onUpdate = (v) => onChange(Math.round(v));
    sp.onRest = () => {
      onChange(0);
      onCommit();
      setDragging(false);
    };
    sp.to(0);
  };

  const railStyle: React.CSSProperties | undefined =
    variant === 'hue'
      ? {
          background:
            'linear-gradient(90deg, #f04c4c 0%, #f59c2a 16%, #e7d93a 33%, #46cc68 50%, #37c6d8 66%, #4a7cf5 83%, #df42ef 100%)'
        }
      : variant === 'lum'
        ? {
            background:
              'linear-gradient(90deg, rgba(24, 34, 52, 0.72) 0%, rgba(160, 178, 204, 0.42) 50%, rgba(255, 255, 255, 0.94) 100%)'
          }
        : undefined;

  return (
    <div className={`bslider hsl-fine-slider ${isActive ? 'active' : ''}`} data-prism-target={targetKey}>
      <div className="bslider-head">
        <span className="bslider-label">{label}</span>
        <span className="bslider-val tnum">{value > 0 ? `+${value}` : `${value}`}</span>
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
        <div className="bslider-rail" style={railStyle}>
          {variant !== 'hue' && (
            <span className={`bslider-zero-dot ${snapFlash ? 'snap-flash' : ''}`} />
          )}
          {variant === 'sat' && (
            <div
              className="bslider-fill"
              style={{
                left: `${fillLeft}%`,
                width: `${fillWidth}%`,
                background: `linear-gradient(90deg, rgba(145,165,195,0.45), ${accentColor})`
              }}
            />
          )}
          <div
            className="bslider-thumb"
            data-prism-thumb={targetKey}
            style={{
              left: `${pct}%`,
              borderColor: isActive ? '#63b3ff' : 'rgba(62, 92, 140, 0.34)'
            }}
          />
          <div className="bslider-bubble tnum" style={{ left: `${pct}%` }}>
            {value > 0 ? `+${value}` : `${value}`}
          </div>
        </div>
      </div>
    </div>
  );
};

export const HslCurveControls: React.FC = () => {
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const histogram = usePrismStore((s) => s.histogram);
  const ensureLayer = usePrismStore((s) => s.ensureLayer);
  const updateLayerParams = usePrismStore((s) => s.updateLayerParams);
  const aiActiveSliderKey = usePrismStore((s) => s.aiActiveSliderKey);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;
  const hslLayer = useMemo(() => {
    if (!activeAsset) return null;
    for (let i = activeAsset.layers.length - 1; i >= 0; i--) {
      if (activeAsset.layers[i].category === 'hsl') return activeAsset.layers[i];
    }
    return null;
  }, [activeAsset?.layers]);

  const curveLayer = useMemo(() => {
    if (!activeAsset) return null;
    for (let i = activeAsset.layers.length - 1; i >= 0; i--) {
      if (activeAsset.layers[i].category === 'curve') return activeAsset.layers[i];
    }
    return null;
  }, [activeAsset?.layers]);

  const [localActiveHue, setLocalActiveHue] = useState(0);
  const [localCurveChannel, setLocalCurveChannel] = useState<CurveParams['activeChannel']>('rgb');
  const [dragPtIdx, setDragPtIdx] = useState<number | null>(null);
  const curveSvgRef = useRef<SVGSVGElement | null>(null);
  const dragLayerIdRef = useRef<string | null>(null);
  const dragPointsRef = useRef<CurvePoint[]>(DEFAULT_CURVE_POINTS);

  const hslParams: HslParams = (hslLayer?.params as HslParams) ?? (LAYER_META.hsl.defaultParams as HslParams);
  const curveParams: CurveParams =
    (curveLayer?.params as CurveParams) ?? (LAYER_META.curve.defaultParams as CurveParams);

  const activeHue = hslLayer ? (hslParams.activeHue ?? 0) : localActiveHue;
  const activeChannel = curveLayer ? (curveParams.activeChannel ?? 'rgb') : localCurveChannel;

  useEffect(() => {
    if (hslLayer && typeof hslParams.activeHue === 'number') {
      setLocalActiveHue(hslParams.activeHue);
    }
  }, [hslLayer?.id, hslParams.activeHue]);

  useEffect(() => {
    if (curveLayer && curveParams.activeChannel) {
      setLocalCurveChannel(curveParams.activeChannel);
    }
  }, [curveLayer?.id, curveParams.activeChannel]);

  const channels: HslChannel[] =
    hslParams.channels && hslParams.channels.length === 8
      ? hslParams.channels
      : (LAYER_META.hsl.defaultParams.channels as HslChannel[]);
  const curHueVal = channels[activeHue] ?? { h: 0, s: 0, l: 0 };

  const selectHue = (idx: number) => {
    setLocalActiveHue(idx);
    if (hslLayer) {
      updateLayerParams(hslLayer.id, { activeHue: idx }, false);
    }
  };

  const setHslValue = (field: keyof HslChannel, v: number, commit = false) => {
    if (!activeAsset) return;
    const id = hslLayer?.id ?? ensureLayer('hsl', { select: false, skipHistory: true });
    if (!id) return;
    const nextChannels = channels.map((c, idx) =>
      idx === activeHue ? { ...c, [field]: v } : { ...c }
    );
    updateLayerParams(id, { activeHue, channels: nextChannels }, commit);
  };

  const commitHsl = () => {
    if (!hslLayer) return;
    updateLayerParams(hslLayer.id, {}, true);
  };

  const resetActiveHue = () => {
    if (!hslLayer) return;
    const isCurZero = curHueVal.h === 0 && curHueVal.s === 0 && curHueVal.l === 0;
    const nextChannels = isCurZero
      ? channels.map(() => ({ h: 0, s: 0, l: 0 }))
      : channels.map((c, idx) => (idx === activeHue ? { h: 0, s: 0, l: 0 } : { ...c }));
    updateLayerParams(hslLayer.id, { activeHue, channels: nextChannels }, true);
  };

  // ================= RGB 曲线逻辑 =================
  const currentPoints: CurvePoint[] =
    (curveParams[activeChannel]?.length ? curveParams[activeChannel] : DEFAULT_CURVE_POINTS);

  const curveMeta = CURVE_CHANNELS.find((c) => c.key === activeChannel) ?? CURVE_CHANNELS[0];

  // 与 Worker 100% 同源的单调三次样条 LUT 采样 SVG 路径
  const curveSvgPath = useMemo(() => {
    const lut = buildMonotoneCurveLut(currentPoints);
    const parts: string[] = [];
    for (let x = 0; x <= 255; x += 3) {
      const sx = (x / 255) * 100;
      const sy = (1 - lut[x] / 255) * 100;
      parts.push(`${x === 0 ? 'M' : 'L'} ${sx.toFixed(2)} ${sy.toFixed(2)}`);
    }
    const lastY = (1 - lut[255] / 255) * 100;
    parts.push(`L 100.00 ${lastY.toFixed(2)}`);
    return parts.join(' ');
  }, [currentPoints]);

  // 背景暗纹直方图 SVG 面积路径
  const histSvgPath = useMemo(() => {
    if (!histogram) return '';
    const arr =
      activeChannel === 'r'
        ? histogram.r
        : activeChannel === 'g'
          ? histogram.g
          : activeChannel === 'b'
            ? histogram.b
            : histogram.luma;
    const max = Math.max(1, histogram.maxCount);
    const pts: string[] = ['M 0 100'];
    for (let i = 0; i < 64; i++) {
      const sum = arr[i * 4] + arr[i * 4 + 1] + arr[i * 4 + 2] + arr[i * 4 + 3];
      const v = Math.min(1, sum / 4 / (max * 0.95));
      const x = (i / 63) * 100;
      const y = 100 - v * 86;
      pts.push(`L ${x.toFixed(2)} ${y.toFixed(2)}`);
    }
    pts.push('L 100 100 Z');
    return pts.join(' ');
  }, [histogram, activeChannel]);

  const selectCurveChannel = (ch: CurveParams['activeChannel']) => {
    setLocalCurveChannel(ch);
    if (curveLayer) {
      updateLayerParams(curveLayer.id, { activeChannel: ch }, false);
    }
  };

  const resetActiveCurve = () => {
    if (!curveLayer) return;
    updateLayerParams(
      curveLayer.id,
      {
        activeChannel,
        [activeChannel]: [
          { x: 0, y: 0 },
          { x: 255, y: 255 }
        ]
      },
      true
    );
  };

  const clientToCurveCoord = (clientX: number, clientY: number) => {
    const svg = curveSvgRef.current;
    if (!svg) return { x: 128, y: 128, outDist: 0 };
    const rect = svg.getBoundingClientRect();
    const rx = (clientX - rect.left) / Math.max(1, rect.width);
    const ry = 1 - (clientY - rect.top) / Math.max(1, rect.height);
    const outX = rx < 0 ? -rx * rect.width : rx > 1 ? (rx - 1) * rect.width : 0;
    const outY = ry < 0 ? -ry * rect.height : ry > 1 ? (ry - 1) * rect.height : 0;
    return {
      x: Math.round(Math.max(0, Math.min(255, rx * 255))),
      y: Math.round(Math.max(0, Math.min(255, ry * 255))),
      outDist: Math.max(outX, outY)
    };
  };

  const handleCurvePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0 || !activeAsset) return;
    const svg = curveSvgRef.current;
    if (!svg) return;
    const rect = svg.getBoundingClientRect();
    const px = e.clientX - rect.left;
    const py = e.clientY - rect.top;

    const id = curveLayer?.id ?? ensureLayer('curve', { select: false, skipHistory: true });
    if (!id) return;
    dragLayerIdRef.current = id;

    // 检查是否命中已有控制点
    let hitIdx = -1;
    let bestDist = 14;
    currentPoints.forEach((pt, idx) => {
      const cx = (pt.x / 255) * rect.width;
      const cy = (1 - pt.y / 255) * rect.height;
      const dist = Math.hypot(px - cx, py - cy);
      if (dist < bestDist) {
        bestDist = dist;
        hitIdx = idx;
      }
    });

    svg.setPointerCapture(e.pointerId);

    if (hitIdx >= 0) {
      dragPointsRef.current = currentPoints.map((p) => ({ ...p }));
      setDragPtIdx(hitIdx);
      return;
    }

    // 未命中则添加新控制点并立即进入拖拽
    if (currentPoints.length >= 12) return;
    const coord = clientToCurveCoord(e.clientX, e.clientY);
    const next = [...currentPoints.map((p) => ({ ...p })), { x: coord.x, y: coord.y }].sort(
      (a, b) => a.x - b.x
    );
    const newIdx = next.findIndex((p) => p.x === coord.x && p.y === coord.y);
    dragPointsRef.current = next;
    setDragPtIdx(Math.max(0, newIdx));
    updateLayerParams(id, { activeChannel, [activeChannel]: next }, false);
  };

  const handleCurvePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (dragPtIdx === null || !dragLayerIdRef.current) return;
    const pts = dragPointsRef.current;
    if (dragPtIdx < 0 || dragPtIdx >= pts.length) return;
    const coord = clientToCurveCoord(e.clientX, e.clientY);

    // 中间点拖出曲线框 >28px 即删除
    if (dragPtIdx > 0 && dragPtIdx < pts.length - 1 && coord.outDist > 28) {
      const reduced = pts.filter((_, i) => i !== dragPtIdx);
      dragPointsRef.current = reduced;
      setDragPtIdx(null);
      updateLayerParams(dragLayerIdRef.current, { activeChannel, [activeChannel]: reduced }, true);
      return;
    }

    const next = pts.map((p) => ({ ...p }));
    const minX = dragPtIdx === 0 ? 0 : next[dragPtIdx - 1].x + 3;
    const maxX = dragPtIdx === next.length - 1 ? 255 : next[dragPtIdx + 1].x - 3;
    next[dragPtIdx] = {
      x: dragPtIdx === 0 ? Math.min(maxX, coord.x) : dragPtIdx === next.length - 1 ? Math.max(minX, coord.x) : Math.max(minX, Math.min(maxX, coord.x)),
      y: coord.y
    };
    dragPointsRef.current = next;
    updateLayerParams(dragLayerIdRef.current, { activeChannel, [activeChannel]: next }, false);
  };

  const handleCurvePointerUp = () => {
    if (dragPtIdx === null) return;
    setDragPtIdx(null);
    if (dragLayerIdRef.current) {
      updateLayerParams(dragLayerIdRef.current, {}, true);
    }
  };

  const handlePointDoubleClick = (idx: number, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!curveLayer || idx <= 0 || idx >= currentPoints.length - 1) return;
    const reduced = currentPoints.filter((_, i) => i !== idx);
    updateLayerParams(curveLayer.id, { activeChannel, [activeChannel]: reduced }, true);
  };

  const hasAnyHsl = channels.some((c) => c.h !== 0 || c.s !== 0 || c.l !== 0);
  const isDefaultCurve =
    currentPoints.length === 2 &&
    currentPoints[0].x === 0 &&
    currentPoints[0].y === 0 &&
    currentPoints[1].x === 255 &&
    currentPoints[1].y === 255;

  return (
    <div className="hsl-curve-wrap">
      {/* ① HSL 8 色相发光色珠（1:1 对齐参考图 01） */}
      <div className="hsl-header-row">
        <span className="hsl-title">HSL</span>
        <span className="hsl-active-name">{HUE_BEADS[activeHue].name}</span>
        {hasAnyHsl && (
          <button
            className="mini-icon-btn pressable"
            style={{ width: 22, height: 22, marginLeft: 'auto' }}
            onClick={resetActiveHue}
            title="复位当前色相（已归零时再点复位全部）"
          >
            <RotateCcw size={11} />
          </button>
        )}
      </div>

      <div className="hsl-beads-row">
        {HUE_BEADS.map((bead, idx) => {
          const ch = channels[idx] ?? { h: 0, s: 0, l: 0 };
          const modified = ch.h !== 0 || ch.s !== 0 || ch.l !== 0;
          const active = activeHue === idx;
          const aiHit = aiActiveSliderKey === `hsl:hue.${idx}`;
          return (
            <button
              key={bead.name}
              type="button"
              className={`hsl-bead pressable ${active ? 'active' : ''} ${aiHit ? 'ai-hit' : ''}`}
              data-prism-target={`hsl:hue.${idx}`}
              data-prism-thumb={`hsl:hue.${idx}`}
              onClick={() => selectHue(idx)}
              title={`${bead.name}色通道`}
              style={
                {
                  '--bead-color': bead.color,
                  '--bead-glow': bead.glow
                } as React.CSSProperties
              }
            >
              <span className="hsl-bead-dot" />
              {modified && <span className="hsl-bead-mod" />}
            </button>
          );
        })}
      </div>

      {/* ② 4×4 网格暗纹直方图液态玻璃 RGB 曲线框（1:1 对齐参考图 01） */}
      <div className="curve-channel-bar">
        <div className="curve-ch-seg">
          {CURVE_CHANNELS.map((ch) => (
            <button
              key={ch.key}
              type="button"
              data-prism-target={`curve:ch.${ch.key}`}
              className={`curve-ch-btn pressable ${activeChannel === ch.key ? 'active' : ''}`}
              onClick={() => selectCurveChannel(ch.key)}
            >
              {activeChannel === ch.key && (
                <motion.span
                  layoutId="curveChannelPill"
                  className="curve-ch-pill"
                  transition={PILL_SPRING}
                />
              )}
              <span>{ch.label}</span>
            </button>
          ))}
        </div>
        {!isDefaultCurve && (
          <button
            className="mini-icon-btn pressable"
            style={{ width: 22, height: 22 }}
            onClick={resetActiveCurve}
            title="复位当前通道曲线"
          >
            <RotateCcw size={11} />
          </button>
        )}
      </div>

      <div
        className={`curve-glass-box ${aiActiveSliderKey?.startsWith('curve:') ? 'ai-active' : ''}`}
        data-prism-target={`curve:${activeChannel}`}
      >
        <svg
          ref={curveSvgRef}
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
          className="curve-svg"
          onPointerDown={handleCurvePointerDown}
          onPointerMove={handleCurvePointerMove}
          onPointerUp={handleCurvePointerUp}
          onPointerCancel={handleCurvePointerUp}
        >
          <defs>
            <filter id="prismCurveGlow" x="-30%" y="-30%" width="160%" height="160%">
              <feGaussianBlur stdDeviation="1.4" result="b" />
              <feMerge>
                <feMergeNode in="b" />
                <feMergeNode in="SourceGraphic" />
              </feMerge>
            </filter>
          </defs>

          {/* 暗纹直方图底影 */}
          {histSvgPath && (
            <path
              d={histSvgPath}
              fill="rgba(78, 108, 152, 0.14)"
              stroke="none"
            />
          )}

          {/* 4×4 建筑细网格 */}
          {[25, 50, 75].map((g) => (
            <g key={g}>
              <line x1={g} y1={0} x2={g} y2={100} stroke="rgba(255,255,255,0.42)" strokeWidth="0.45" />
              <line x1={0} y1={g} x2={100} y2={g} stroke="rgba(255,255,255,0.42)" strokeWidth="0.45" />
            </g>
          ))}

          {/* 参考对角线 */}
          <line
            x1="0"
            y1="100"
            x2="100"
            y2="0"
            stroke="rgba(255,255,255,0.52)"
            strokeWidth="0.6"
          />

          {/* 单调三次样条发光曲线 */}
          <path
            d={curveSvgPath}
            fill="none"
            stroke={curveMeta.stroke}
            strokeWidth="1.5"
            strokeLinecap="round"
            filter="url(#prismCurveGlow)"
          />
        </svg>

        {/* DOM 发光控制点层（保证完美正圆不随 SVG preserveAspectRatio 拉伸，并挂载 data-prism-thumb） */}
        <div className="curve-points-overlay">
          {currentPoints.map((pt, idx) => {
            const leftPct = (pt.x / 255) * 100;
            const topPct = (1 - pt.y / 255) * 100;
            const isDraggingThis = dragPtIdx === idx;
            return (
              <span
                key={idx}
                className={`curve-pt-dot ${isDraggingThis ? 'dragging' : ''}`}
                data-prism-target={`curve:${activeChannel}.${idx}`}
                data-prism-thumb={`curve:${activeChannel}.${idx}`}
                onDoubleClick={(e) => handlePointDoubleClick(idx, e)}
                style={{
                  left: `${leftPct}%`,
                  top: `${topPct}%`,
                  boxShadow: isDraggingThis
                    ? `0 0 0 5px ${curveMeta.glow}, 0 0 12px ${curveMeta.glow}`
                    : `0 0 8px ${curveMeta.glow}`
                }}
              />
            );
          })}
        </div>
      </div>

      {/* ③ 色相 / 饱和 / 明度三条极简 2 字滑块 */}
      <div className="hsl-sliders-stack">
        <HslFineSlider
          label="色相"
          value={curHueVal.h}
          targetKey="slider:hsl.h"
          variant="hue"
          accentColor={HUE_BEADS[activeHue].color}
          onChange={(v) => setHslValue('h', v, false)}
          onCommit={commitHsl}
        />
        <HslFineSlider
          label="饱和"
          value={curHueVal.s}
          targetKey="slider:hsl.s"
          variant="sat"
          accentColor={HUE_BEADS[activeHue].color}
          onChange={(v) => setHslValue('s', v, false)}
          onCommit={commitHsl}
        />
        <HslFineSlider
          label="明度"
          value={curHueVal.l}
          targetKey="slider:hsl.l"
          variant="lum"
          accentColor={HUE_BEADS[activeHue].color}
          onChange={(v) => setHslValue('l', v, false)}
          onCommit={commitHsl}
        />
      </div>
    </div>
  );
};
