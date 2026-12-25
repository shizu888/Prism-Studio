import React, { useEffect, useRef } from 'react';
import {
  LAYER_META,
  type CurvePoint,
  type HslChannel,
  type HslParams
} from '@shared/types';
import { usePrismStore } from '../store/prismStore';
import { rgbaToDataUrl } from '../engine/imageUtils';
import { buildAdaptiveGradingPlan } from '../engine/adaptiveGrading';
import { aiVirtualCursor } from '../engine/aiVirtualCursor';

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => window.setTimeout(r, ms));
}

/**
 * AI 专属虚拟光标与光学合焦显影演出层（1:1 对齐参考图 01 / 02）
 * - pointer-events: none 永不劫持真实鼠标
 * - 支持基础（adjust）+ 精调（HSL 色珠/滑块 + RGB 曲线）跨页联动
 * - 同步驱动 previewScale（0.12 → 0.35 → 1.0）与 WebGL2 全局光学合焦显影
 * - 预览全程不写入 Git，演出完毕等待顶部「落实 / 退回」
 */
export const AiChoreographyOverlay: React.FC = () => {
  const aiDemoRequest = usePrismStore((s) => s.aiDemoRequest);
  const aiInterruptSeq = usePrismStore((s) => s.aiInterruptSeq);
  const dshAgentRunning = usePrismStore((s) => s.dshAgent.running);

  const layerRef = useRef<HTMLDivElement | null>(null);
  const trailCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const pointerRef = useRef<HTMLDivElement | null>(null);

  const lastProcessedSeqRef = useRef<number>(0);
  const trailRafRef = useRef<number>(0);
  const startTimerRef = useRef<number | null>(null);
  const prevDshRunningRef = useRef<boolean>(false);

  const runStateRef = useRef<{
    cancelled: boolean;
    running: boolean;
    styleLayerId: string | null;
    adjustLayerId: string | null;
    hslLayerId: string | null;
    curveLayerId: string | null;
    finalStyle: Record<string, any> | null;
    finalAdjust: Record<string, number> | null;
    finalHsl: HslParams | null;
    finalCurveRgb: CurvePoint[] | null;
  }>({
    cancelled: false,
    running: false,
    styleLayerId: null,
    adjustLayerId: null,
    hslLayerId: null,
    curveLayerId: null,
    finalStyle: null,
    finalAdjust: null,
    finalHsl: null,
    finalCurveRgb: null
  });

  const applyFinalValues = () => {
    const rs = runStateRef.current;
    const store = usePrismStore.getState();
    if (rs.styleLayerId && rs.finalStyle) {
      store.updateLayerParams(rs.styleLayerId, rs.finalStyle, false);
    }
    if (rs.adjustLayerId && rs.finalAdjust) {
      store.updateLayerParams(rs.adjustLayerId, rs.finalAdjust, false);
    }
    if (rs.hslLayerId && rs.finalHsl) {
      store.updateLayerParams(rs.hslLayerId, rs.finalHsl, false);
    }
    if (rs.curveLayerId && rs.finalCurveRgb) {
      store.updateLayerParams(
        rs.curveLayerId,
        { activeChannel: 'rgb', rgb: rs.finalCurveRgb },
        false
      );
    }
    store.setPreviewScale(1.0);
    store.setOpticalReveal({ blur: 0, active: false });
  };

  useEffect(() => {
    if (layerRef.current && trailCanvasRef.current && pointerRef.current) {
      aiVirtualCursor.mount({
        layer: layerRef.current,
        canvas: trailCanvasRef.current,
        pointer: pointerRef.current
      });
    }
    return () => {
      runStateRef.current.cancelled = true;
      runStateRef.current.running = false;
      aiVirtualCursor.setPresetDemoActive(false);
      aiVirtualCursor.unmount();
      if (startTimerRef.current !== null) window.clearTimeout(startTimerRef.current);
      cancelAnimationFrame(trailRafRef.current);
    };
  }, []);

  // 跟随真实 DSH 运行态：启动即飞出待命，结束/取消/报错平滑停靠灵动岛收起
  useEffect(() => {
    const wasRunning = prevDshRunningRef.current;
    prevDshRunningRef.current = dshAgentRunning;
    if (runStateRef.current.running) return;
    if (dshAgentRunning && !wasRunning) {
      aiVirtualCursor.wake();
      aiVirtualCursor.enterIdleHover();
    } else if (!dshAgentRunning && wasRunning && aiVirtualCursor.isVisible()) {
      void aiVirtualCursor.parkAtIslandAndHide();
    }
  }, [dshAgentRunning]);

  // 响应外部打断（点击画布 / 按 Esc / 点落实或退回）
  useEffect(() => {
    if (aiInterruptSeq === 0) return;
    const rs = runStateRef.current;
    if (!rs.running) {
      if (aiVirtualCursor.isActive()) {
        aiVirtualCursor.skipCurrentStep();
      }
      return;
    }
    rs.cancelled = true;
    rs.running = false;
    aiVirtualCursor.setPresetDemoActive(false);
    if (startTimerRef.current !== null) {
      window.clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }
    if (pointerRef.current) pointerRef.current.style.opacity = '0';

    const store = usePrismStore.getState();
    store.setAiActiveSliderKey(null);
    applyFinalValues();
    const frame = store.renderedFrame;
    const thumb = frame ? rgbaToDataUrl(frame.rgba, frame.width, frame.height, 140) : undefined;
    store.finishAiBranch(thumb);
  }, [aiInterruptSeq]);

  // 响应新的 AI 演示演出请求
  useEffect(() => {
    if (!aiDemoRequest || aiDemoRequest.seq === lastProcessedSeqRef.current) return;
    lastProcessedSeqRef.current = aiDemoRequest.seq;

    const store = usePrismStore.getState();
    store.clearAiDemoRequest();

    const activeId = store.activeAssetId;
    if (!activeId || !store.assets[activeId]) return;

    if (startTimerRef.current !== null) {
      window.clearTimeout(startTimerRef.current);
      startTimerRef.current = null;
    }
    cancelAnimationFrame(trailRafRef.current);

    const preset = buildAdaptiveGradingPlan(aiDemoRequest.preset || 'clear', store.telemetry);
    const branchName = aiDemoRequest.label || preset.title;
    const dominantColors: [string, string, string] =
      store.telemetry?.dominantColors ?? ['#d8b998', '#607a94', '#2e3a48'];

    aiVirtualCursor.setPresetDemoActive(true);
    store.startAiBranch(branchName, 'global');
    store.setViewMode('split_side');
    store.setPreviewScale(0.12);
    store.setOpticalReveal({
      mode: 'global',
      blur: 22,
      dominantColors,
      active: true
    });
    store.setRightTab('basic');

    // 预览阶段不入 Git：skipHistory = true
    const adjustLayerId = store.ensureLayer('adjust', { select: true, skipHistory: true });
    const styleLayerId = store.ensureLayer('style', { select: false, skipHistory: true });
    const hslLayerId = store.ensureLayer('hsl', { select: false, skipHistory: true });
    const curveLayerId = store.ensureLayer('curve', { select: false, skipHistory: true });
    if (!adjustLayerId) return;

    const finalStyle = {
      styleMode: 'lut' as const,
      lutId: preset.lutId,
      customCubeText: undefined,
      intensity: preset.lutIntensity
    };
    if (styleLayerId) {
      store.updateLayerParams(styleLayerId, finalStyle, false);
    }

    const finalAdjust: Record<string, number> = {};
    Object.entries(preset.adjust).forEach(([k, v]) => {
      if (typeof v === 'number') finalAdjust[k] = v;
    });
    // 重置基础调色残留值，避免上次预设的亮度/曝光叠加导致过曝
    store.updateLayerParams(
      adjustLayerId,
      {
        brightness: 0,
        exposure: 0,
        contrast: 0,
        highlights: 0,
        shadows: 0,
        temperature: 0,
        saturation: 0,
        gamma: 1
      },
      false
    );

    const baseChannels: HslChannel[] = (LAYER_META.hsl.defaultParams.channels as HslChannel[]).map(
      (c) => ({ ...c })
    );
    preset.hslSteps.forEach((st) => {
      if (baseChannels[st.hueIdx]) {
        baseChannels[st.hueIdx][st.field] = st.to;
      }
    });
    const lastHueIdx = preset.hslSteps[preset.hslSteps.length - 1]?.hueIdx ?? 0;
    const finalHsl: HslParams = { activeHue: lastHueIdx, channels: baseChannels };

    const rs = runStateRef.current;
    rs.cancelled = false;
    rs.running = true;
    rs.styleLayerId = styleLayerId;
    rs.adjustLayerId = adjustLayerId;
    rs.hslLayerId = hslLayerId;
    rs.curveLayerId = curveLayerId;
    rs.finalStyle = finalStyle;
    rs.finalAdjust = finalAdjust;
    rs.finalHsl = finalHsl;
    rs.finalCurveRgb = preset.curveRgb;

    const trailPoints: Array<{ x: number; y: number; t: number }> = [];

    const resizeCanvas = () => {
      const c = trailCanvasRef.current;
      if (!c) return;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      c.width = window.innerWidth * dpr;
      c.height = window.innerHeight * dpr;
      const ctx = c.getContext('2d');
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resizeCanvas();

    const drawTrail = () => {
      const c = trailCanvasRef.current;
      const ctx = c?.getContext('2d');
      const now = performance.now();
      if (ctx) {
        ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
        while (trailPoints.length && now - trailPoints[0].t > 420) trailPoints.shift();
        for (let i = 1; i < trailPoints.length; i++) {
          const p0 = trailPoints[i - 1];
          const p1 = trailPoints[i];
          const age = 1 - (now - p1.t) / 420;
          const alpha = Math.max(0, age * age * 0.72);
          ctx.beginPath();
          ctx.moveTo(p0.x, p0.y);
          ctx.lineTo(p1.x, p1.y);
          const grad = ctx.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
          grad.addColorStop(0, `rgba(126, 186, 255, ${alpha})`);
          grad.addColorStop(1, `rgba(246, 184, 98, ${alpha})`);
          ctx.strokeStyle = grad;
          ctx.lineWidth = 2.4 + age * 4.0;
          ctx.lineCap = 'round';
          ctx.stroke();
        }
      }
      if (rs.running || trailPoints.length > 0) {
        trailRafRef.current = requestAnimationFrame(drawTrail);
      }
    };

    const spawnRipple = (x: number, y: number) => {
      if (!layerRef.current) return;
      const el = document.createElement('div');
      el.className = 'ai-ripple';
      el.style.left = `${x}px`;
      el.style.top = `${y}px`;
      layerRef.current.appendChild(el);
      window.setTimeout(() => el.remove(), 560);
    };

    const moveCurve = (from: { x: number; y: number }, to: { x: number; y: number }, durMs: number) =>
      new Promise<void>((resolve) => {
        const start = performance.now();
        const ctrlX = (from.x + to.x) / 2 + (to.y - from.y) * 0.16;
        const ctrlY = (from.y + to.y) / 2 - Math.abs(to.x - from.x) * 0.1;
        const step = (now: number) => {
          if (rs.cancelled) return resolve();
          const p = Math.min(1, (now - start) / durMs);
          const e = easeInOutCubic(p);
          const x = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * ctrlX + e * e * to.x;
          const y = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * ctrlY + e * e * to.y;
          if (pointerRef.current) {
            pointerRef.current.style.transform = `translate3d(${(x - 4).toFixed(1)}px, ${(y - 4).toFixed(1)}px, 0)`;
          }
          trailPoints.push({ x, y, t: now });
          if (p < 1) requestAnimationFrame(step);
          else resolve();
        };
        requestAnimationFrame(step);
      });

    const dragSlider = (
      targetKey: string,
      fromVal: number,
      toVal: number,
      durMs: number,
      onValue: (v: number) => void
    ) =>
      new Promise<void>((resolve) => {
        const s0 = usePrismStore.getState();
        s0.setAiActiveSliderKey(targetKey);
        const thumb0 = document.querySelector(`[data-prism-thumb="${targetKey}"]`);
        if (thumb0) {
          const tr0 = thumb0.getBoundingClientRect();
          spawnRipple(tr0.left + tr0.width / 2, tr0.top + tr0.height / 2);
        }
        const start = performance.now();
        const tick = (now: number) => {
          if (rs.cancelled) return resolve();
          const p = Math.min(1, (now - start) / durMs);
          const e = easeInOutCubic(p);
          onValue(fromVal + (toVal - fromVal) * e);

          const thumb = document.querySelector(`[data-prism-thumb="${targetKey}"]`);
          if (thumb) {
            const tr = thumb.getBoundingClientRect();
            const cx = tr.left + tr.width / 2;
            const cy = tr.top + tr.height / 2;
            if (pointerRef.current) {
              pointerRef.current.style.transform = `translate3d(${(cx - 4).toFixed(1)}px, ${(cy - 4).toFixed(1)}px, 0)`;
            }
            trailPoints.push({ x: cx, y: cy, t: now });
          }

          if (p < 1) requestAnimationFrame(tick);
          else {
            onValue(toVal);
            usePrismStore.getState().setAiActiveSliderKey(null);
            resolve();
          }
        };
        requestAnimationFrame(tick);
      });

    startTimerRef.current = window.setTimeout(async () => {
      startTimerRef.current = null;
      if (rs.cancelled) return;
      const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (reduced) {
        applyFinalValues();
        rs.running = false;
        aiVirtualCursor.setPresetDemoActive(false);
        window.setTimeout(() => {
          const cur = usePrismStore.getState();
          const thumb = cur.renderedFrame
            ? rgbaToDataUrl(cur.renderedFrame.rgba, cur.renderedFrame.width, cur.renderedFrame.height, 140)
            : undefined;
          cur.finishAiBranch(thumb);
        }, 120);
        return;
      }

      const islandEl = document.querySelector('[data-prism-island="true"]');
      const ir = islandEl?.getBoundingClientRect();
      let curPt = {
        x: ir ? ir.left + ir.width / 2 : window.innerWidth / 2,
        y: ir ? ir.bottom + 8 : 66
      };

      if (pointerRef.current) {
        pointerRef.current.style.transform = `translate3d(${curPt.x}px, ${curPt.y}px, 0)`;
        pointerRef.current.style.opacity = '1';
      }
      trailRafRef.current = requestAnimationFrame(drawTrail);

      // 阶段一：基础调色（低清代理 0.12 → 0.35，光学模糊 22 → 12）
      for (let i = 0; i < preset.adjustSteps.length; i++) {
        if (rs.cancelled) break;
        const st = preset.adjustSteps[i];
        const curState = usePrismStore.getState();
        const layer = curState.assets[activeId]?.layers.find((l) => l.id === adjustLayerId);
        const startVal = Number(layer?.params?.[st.paramKey] ?? 0);
        const thumb = document.querySelector(`[data-prism-thumb="${st.targetKey}"]`);
        if (thumb) {
          const r = thumb.getBoundingClientRect();
          await moveCurve(curPt, { x: r.left + r.width / 2, y: r.top + r.height / 2 }, 220);
          if (rs.cancelled) break;
          await dragSlider(st.targetKey, startVal, st.to, 260, (raw) => {
            const v = st.paramKey === 'exposure' ? Number(raw.toFixed(1)) : Math.round(raw);
            usePrismStore.getState().updateLayerParams(adjustLayerId, { [st.paramKey]: v }, false);
          });
          const endR = thumb.getBoundingClientRect();
          curPt = { x: endR.left + endR.width / 2, y: endR.top + endR.height / 2 };
        } else {
          usePrismStore.getState().updateLayerParams(adjustLayerId, { [st.paramKey]: st.to }, false);
        }
        if (i === 1) {
          usePrismStore.getState().setPreviewScale(0.35);
          usePrismStore.getState().setOpticalReveal({ blur: 12 });
        }
      }

      // 阶段二：切入「精调」页联动 HSL 8 色珠 + RGB 曲线（对齐参考图 01，渐进合焦至 1.0 / blur=0）
      if (!rs.cancelled && hslLayerId && curveLayerId) {
        usePrismStore.getState().setRightTab('refine');
        await sleep(80);

        // RGB 曲线平滑拉出影调 S 曲线
        const curveBox = document.querySelector('[data-prism-target="curve:rgb"]');
        if (curveBox && !rs.cancelled) {
          const cr = curveBox.getBoundingClientRect();
          const cDest = { x: cr.left + cr.width * 0.68, y: cr.top + cr.height * 0.34 };
          await moveCurve(curPt, cDest, 220);
          spawnRipple(cDest.x, cDest.y);
          curPt = cDest;
          usePrismStore.getState().setAiActiveSliderKey('curve:rgb');
          const startC = performance.now();
          await new Promise<void>((resolve) => {
            const tickC = (now: number) => {
              if (rs.cancelled) return resolve();
              const p = Math.min(1, (now - startC) / 300);
              const e = easeInOutCubic(p);
              const interpPts: CurvePoint[] = preset.curveRgb.map((pt) => ({
                x: pt.x,
                y: Math.round(pt.x + (pt.y - pt.x) * e)
              }));
              usePrismStore
                .getState()
                .updateLayerParams(curveLayerId, { activeChannel: 'rgb', rgb: interpPts }, false);
              if (p < 1) requestAnimationFrame(tickC);
              else resolve();
            };
            requestAnimationFrame(tickC);
          });
          usePrismStore.getState().setAiActiveSliderKey(null);
          usePrismStore.getState().setOpticalReveal({ blur: 6 });
        }

        // HSL 色珠与滑块联动
        const workingChannels: HslChannel[] = (LAYER_META.hsl.defaultParams.channels as HslChannel[]).map(
          (c) => ({ ...c })
        );
        for (const hst of preset.hslSteps) {
          if (rs.cancelled) break;
          const beadEl = document.querySelector(`[data-prism-thumb="hsl:hue.${hst.hueIdx}"]`);
          if (beadEl) {
            const br = beadEl.getBoundingClientRect();
            const bPt = { x: br.left + br.width / 2, y: br.top + br.height / 2 };
            await moveCurve(curPt, bPt, 180);
            spawnRipple(bPt.x, bPt.y);
            curPt = bPt;
          }
          usePrismStore.getState().updateLayerParams(
            hslLayerId,
            { activeHue: hst.hueIdx, channels: workingChannels.map((c) => ({ ...c })) },
            false
          );
          await sleep(30);

          const sKey = `slider:hsl.${hst.field}`;
          const thumb = document.querySelector(`[data-prism-thumb="${sKey}"]`);
          const startV = workingChannels[hst.hueIdx][hst.field];
          if (thumb) {
            const tr = thumb.getBoundingClientRect();
            await moveCurve(curPt, { x: tr.left + tr.width / 2, y: tr.top + tr.height / 2 }, 190);
            if (rs.cancelled) break;
            await dragSlider(sKey, startV, hst.to, 240, (raw) => {
              workingChannels[hst.hueIdx][hst.field] = Math.round(raw);
              usePrismStore.getState().updateLayerParams(
                hslLayerId,
                { activeHue: hst.hueIdx, channels: workingChannels.map((c) => ({ ...c })) },
                false
              );
            });
            const endR = thumb.getBoundingClientRect();
            curPt = { x: endR.left + endR.width / 2, y: endR.top + endR.height / 2 };
          } else {
            workingChannels[hst.hueIdx][hst.field] = hst.to;
            usePrismStore.getState().updateLayerParams(
              hslLayerId,
              { activeHue: hst.hueIdx, channels: workingChannels.map((c) => ({ ...c })) },
              false
            );
          }
        }
      }

      // 收尾合焦：恢复 1.0 全预览清晰度、光学模糊平滑收束至 0
      usePrismStore.getState().setPreviewScale(1.0);
      usePrismStore.getState().setOpticalReveal({ blur: 0, active: false });
      rs.running = false;
      aiVirtualCursor.setPresetDemoActive(false);
      usePrismStore.getState().setAiActiveSliderKey(null);
      if (pointerRef.current) pointerRef.current.style.opacity = '0';

      if (!rs.cancelled) {
        window.setTimeout(() => {
          const cur = usePrismStore.getState();
          const thumb = cur.renderedFrame
            ? rgbaToDataUrl(cur.renderedFrame.rgba, cur.renderedFrame.width, cur.renderedFrame.height, 140)
            : undefined;
          cur.finishAiBranch(thumb);
          cur.showToast('光学合焦完成：请在顶部点击「落实」入库或「退回」还原');
        }, 180);
      }
    }, 90);
  }, [aiDemoRequest]);

  return (
    <div
      ref={layerRef}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 88,
        pointerEvents: 'none',
        overflow: 'hidden'
      }}
    >
      <canvas
        ref={trailCanvasRef}
        style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
      />
      <div
        ref={pointerRef}
        style={{
          position: 'fixed',
          left: 0,
          top: 0,
          width: 24,
          height: 24,
          opacity: 0,
          pointerEvents: 'none',
          willChange: 'transform, opacity',
          filter:
            'drop-shadow(0 0 9px rgba(124, 198, 255, 0.96)) drop-shadow(0 3px 10px rgba(96, 174, 255, 0.56))',
          transition: 'opacity 180ms ease'
        }}
      >
        <svg width="24" height="24" viewBox="0 0 28 28">
          <defs>
            <linearGradient id="prismAiPtrFill" x1="0%" y1="0%" x2="100%" y2="100%">
              <stop offset="0%" stopColor="#d8f0ff" />
              <stop offset="55%" stopColor="#7ec4ff" />
              <stop offset="100%" stopColor="#4f95ff" />
            </linearGradient>
          </defs>
          <path
            d="M5 3.5 L22.5 11.2 L14.6 14.3 L11.5 22.2 Z"
            fill="url(#prismAiPtrFill)"
            stroke="#ffffff"
            strokeWidth="1.6"
            strokeLinejoin="round"
          />
        </svg>
      </div>
    </div>
  );
};
