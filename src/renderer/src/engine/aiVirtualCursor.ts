import type { CurvePoint } from '@shared/types';
import { usePrismStore } from '../store/prismStore';

interface Point {
  x: number;
  y: number;
}

interface TrailPoint extends Point {
  t: number;
}

interface CursorEls {
  layer: HTMLDivElement;
  canvas: HTMLCanvasElement;
  pointer: HTMLDivElement;
}

const TRAIL_LIFETIME_MS = 420;
const IDLE_HIDE_TIMEOUT_MS = 12_000;

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function getElementCenter(el: Element | null): Point | null {
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width <= 0 && r.height <= 0) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

function isReducedMotionPreferred(): boolean {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
}

/**
 * 统一 AI 虚拟发光指针控制器（服务全部 8 个 DSH MCP 工具）
 * - 复用 AiChoreographyOverlay 中的冰蓝渐变箭头 + 蓝金拖尾 Canvas + 点击涟漪
 * - 模型思考间隔保持原位/轻微呼吸悬浮（不刷拖尾），空闲 12s 自动淡出
 * - 与旧预设演出（preset demo）互斥，避免争抢同一个 DOM 指针
 */
class AiVirtualCursorController {
  private els: CursorEls | null = null;
  private visible = false;
  private busy = false;
  private hovering = false;
  private hoverStartMs = 0;
  private curPt: Point = { x: 0, y: 0 };
  private hoverAnchor: Point = { x: 0, y: 0 };
  private trailPoints: TrailPoint[] = [];
  private rafId = 0;
  private idleTimer: number | null = null;
  private stepEpoch = 0;
  private presetDemoActive = false;

  mount(els: CursorEls): void {
    this.els = els;
    this.resizeCanvas();
    window.addEventListener('resize', this.handleResize);
  }

  unmount(): void {
    window.removeEventListener('resize', this.handleResize);
    this.clearIdleTimer();
    this.stopRaf();
    this.visible = false;
    this.busy = false;
    this.hovering = false;
    this.trailPoints = [];
    this.els = null;
  }

  private handleResize = (): void => {
    this.resizeCanvas();
  };

  private resizeCanvas(): void {
    const c = this.els?.canvas;
    if (!c) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    c.width = window.innerWidth * dpr;
    c.height = window.innerHeight * dpr;
    const ctx = c.getContext('2d');
    ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      window.clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private stopRaf(): void {
    if (this.rafId !== 0) {
      cancelAnimationFrame(this.rafId);
      this.rafId = 0;
    }
  }

  private ensureRaf(): void {
    if (this.rafId !== 0 || !this.els) return;
    this.rafId = requestAnimationFrame(this.rafTick);
  }

  private applyPointerTransform(x: number, y: number): void {
    const ptr = this.els?.pointer;
    if (!ptr) return;
    ptr.style.transform = `translate3d(${(x - 4).toFixed(1)}px, ${(y - 4).toFixed(1)}px, 0)`;
  }

  private clearTrailCanvas(): void {
    const c = this.els?.canvas;
    const ctx = c?.getContext('2d');
    if (ctx) {
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    }
  }

  private drawTrail(now: number): void {
    const c = this.els?.canvas;
    const ctx = c?.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    while (this.trailPoints.length > 0 && now - this.trailPoints[0].t > TRAIL_LIFETIME_MS) {
      this.trailPoints.shift();
    }
    for (let i = 1; i < this.trailPoints.length; i++) {
      const p0 = this.trailPoints[i - 1];
      const p1 = this.trailPoints[i];
      const age = 1 - (now - p1.t) / TRAIL_LIFETIME_MS;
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

  private rafTick = (now: number): void => {
    this.rafId = 0;
    if (!this.els || this.presetDemoActive) return;

    this.drawTrail(now);

    if (this.visible && this.hovering && !this.busy) {
      const dt = now - this.hoverStartMs;
      const dx = Math.sin(dt * 0.0018) * 6;
      const dy = Math.sin(dt * 0.0029) * 4;
      this.curPt = { x: this.hoverAnchor.x + dx, y: this.hoverAnchor.y + dy };
      this.applyPointerTransform(this.curPt.x, this.curPt.y);
    }

    if (this.visible || this.busy || this.trailPoints.length > 0) {
      this.rafId = requestAnimationFrame(this.rafTick);
    }
  };

  private getIslandAnchor(): Point {
    const islandEl = document.querySelector('[data-prism-island="true"]');
    if (islandEl) {
      const r = islandEl.getBoundingClientRect();
      if (r.width > 0 || r.height > 0) {
        return { x: r.left + r.width / 2, y: r.bottom + 8 };
      }
    }
    return { x: window.innerWidth / 2, y: 66 };
  }

  private canAnimate(): boolean {
    return Boolean(this.els) && !this.presetDemoActive && !isReducedMotionPreferred();
  }

  isVisible(): boolean {
    return this.visible;
  }

  isActive(): boolean {
    return this.visible || this.busy || this.hovering;
  }

  setPresetDemoActive(active: boolean): void {
    this.presetDemoActive = active;
    if (active) {
      this.stepEpoch += 1;
      this.clearIdleTimer();
      this.stopRaf();
      this.visible = false;
      this.busy = false;
      this.hovering = false;
      this.trailPoints = [];
      usePrismStore.getState().setAiActiveSliderKey(null);
    }
  }

  wake(): void {
    if (!this.canAnimate() || !this.els) return;
    this.clearIdleTimer();
    this.resizeCanvas();
    if (!this.visible) {
      this.curPt = this.getIslandAnchor();
      this.hoverAnchor = { ...this.curPt };
      this.applyPointerTransform(this.curPt.x, this.curPt.y);
      this.els.pointer.style.opacity = '1';
      this.visible = true;
    } else if (this.els.pointer.style.opacity !== '1') {
      this.els.pointer.style.opacity = '1';
    }
    this.ensureRaf();
  }

  enterIdleHover(): void {
    if (!this.canAnimate() || !this.visible) return;
    this.busy = false;
    this.hovering = true;
    this.hoverAnchor = { ...this.curPt };
    this.hoverStartMs = performance.now();
    this.clearIdleTimer();
    this.idleTimer = window.setTimeout(() => {
      this.idleTimer = null;
      if (!usePrismStore.getState().dshAgent.running) {
        this.hideImmediately();
      } else {
        this.enterIdleHover();
      }
    }, IDLE_HIDE_TIMEOUT_MS);
    this.ensureRaf();
  }

  spawnRipple(x: number, y: number): void {
    const layer = this.els?.layer;
    if (!layer || this.presetDemoActive || isReducedMotionPreferred()) return;
    const el = document.createElement('div');
    el.className = 'ai-ripple';
    el.style.left = `${x}px`;
    el.style.top = `${y}px`;
    layer.appendChild(el);
    window.setTimeout(() => el.remove(), 560);
  }

  waitForSelector(selector: string, timeoutMs = 240): Promise<Element | null> {
    if (!this.canAnimate()) return Promise.resolve(document.querySelector(selector));
    const deadline = performance.now() + timeoutMs;
    return new Promise((resolve) => {
      const check = () => {
        const el = document.querySelector(selector);
        if (el) {
          const r = el.getBoundingClientRect();
          if (r.width > 0 || r.height > 0) {
            resolve(el);
            return;
          }
        }
        if (performance.now() >= deadline) {
          resolve(null);
          return;
        }
        requestAnimationFrame(check);
      };
      check();
    });
  }

  glideToPoint(dest: Point, durMs = 195, rippleOnArrive = true): Promise<void> {
    if (!this.canAnimate()) return Promise.resolve();
    this.wake();
    const myEpoch = this.stepEpoch;
    const from = { ...this.curPt };
    this.busy = true;
    this.hovering = false;
    const ctrlX = (from.x + dest.x) / 2 + (dest.y - from.y) * 0.16;
    const ctrlY = (from.y + dest.y) / 2 - Math.abs(dest.x - from.x) * 0.1;

    return new Promise((resolve) => {
      const start = performance.now();
      const step = (now: number) => {
        if (!this.canAnimate() || myEpoch !== this.stepEpoch) {
          this.busy = false;
          resolve();
          return;
        }
        const p = Math.min(1, (now - start) / Math.max(1, durMs));
        const e = easeInOutCubic(p);
        const x = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * ctrlX + e * e * dest.x;
        const y = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * ctrlY + e * e * dest.y;
        this.curPt = { x, y };
        this.applyPointerTransform(x, y);
        this.trailPoints.push({ x, y, t: now });
        this.ensureRaf();
        if (p < 1) {
          requestAnimationFrame(step);
        } else {
          this.busy = false;
          this.curPt = { ...dest };
          if (rippleOnArrive) {
            this.spawnRipple(dest.x, dest.y);
          }
          resolve();
        }
      };
      requestAnimationFrame(step);
    });
  }

  async glideToSelector(
    selector: string,
    durMs = 195,
    rippleOnArrive = true
  ): Promise<boolean> {
    if (!this.canAnimate()) return false;
    const el = await this.waitForSelector(selector);
    const center = getElementCenter(el);
    if (!center) return false;
    await this.glideToPoint(center, durMs, rippleOnArrive);
    return true;
  }

  async dragSlider(
    targetKey: string,
    fromVal: number,
    toVal: number,
    durMs = 225,
    onValue: (v: number) => void
  ): Promise<void> {
    if (!this.canAnimate()) {
      onValue(toVal);
      return;
    }

    const selector = `[data-prism-thumb="${targetKey}"]`;
    const thumb0 = await this.waitForSelector(selector);
    const center0 = getElementCenter(thumb0);
    if (!center0) {
      onValue(toVal);
      return;
    }

    const myEpoch = this.stepEpoch;
    await this.glideToPoint(center0, 180, true);
    if (!this.canAnimate() || myEpoch !== this.stepEpoch) {
      onValue(toVal);
      return;
    }

    this.busy = true;
    this.hovering = false;
    usePrismStore.getState().setAiActiveSliderKey(targetKey);
    try {
      await new Promise<void>((resolve) => {
        const start = performance.now();
        const tick = (now: number) => {
          if (!this.canAnimate() || myEpoch !== this.stepEpoch) {
            resolve();
            return;
          }
          const p = Math.min(1, (now - start) / Math.max(1, durMs));
          const e = easeInOutCubic(p);
          onValue(fromVal + (toVal - fromVal) * e);

          const liveCenter = getElementCenter(document.querySelector(selector));
          if (liveCenter) {
            this.curPt = liveCenter;
            this.applyPointerTransform(liveCenter.x, liveCenter.y);
            this.trailPoints.push({ x: liveCenter.x, y: liveCenter.y, t: now });
            this.ensureRaf();
          }

          if (p < 1) {
            requestAnimationFrame(tick);
          } else {
            resolve();
          }
        };
        requestAnimationFrame(tick);
      });
    } finally {
      onValue(toVal);
      this.busy = false;
      usePrismStore.getState().setAiActiveSliderKey(null);
    }
  }

  async animateCurve(
    channel: 'rgb' | 'r' | 'g' | 'b',
    fromPts: CurvePoint[],
    toPts: CurvePoint[],
    durMs = 280,
    onPoints: (pts: CurvePoint[]) => void
  ): Promise<void> {
    if (!this.canAnimate() || toPts.length === 0) {
      onPoints(toPts);
      return;
    }

    const box =
      (await this.waitForSelector(`[data-prism-target="curve:${channel}"]`)) ??
      (await this.waitForSelector('[data-prism-target^="curve:"]'));
    if (!box) {
      onPoints(toPts);
      return;
    }

    const boxRect = box.getBoundingClientRect();
    if (boxRect.width <= 0 || boxRect.height <= 0) {
      onPoints(toPts);
      return;
    }

    const sampleY = (pts: CurvePoint[], x: number): number => {
      if (pts.length === 0) return x;
      const sorted = [...pts].sort((a, b) => a.x - b.x);
      if (x <= sorted[0].x) return sorted[0].y;
      if (x >= sorted[sorted.length - 1].x) return sorted[sorted.length - 1].y;
      for (let i = 1; i < sorted.length; i++) {
        if (x <= sorted[i].x) {
          const a = sorted[i - 1];
          const b = sorted[i];
          const span = Math.max(1, b.x - a.x);
          const t = (x - a.x) / span;
          return a.y + (b.y - a.y) * t;
        }
      }
      return x;
    };

    // 找出变化最明显的控制点作为拖拽锚点
    let anchorPt: CurvePoint = { x: 166, y: 166 };
    let anchorStartY = 166;
    let bestDelta = -1;
    for (const pt of toPts) {
      const oldY = sampleY(fromPts, pt.x);
      const delta = Math.abs(pt.y - oldY);
      if (delta > bestDelta) {
        bestDelta = delta;
        anchorPt = pt;
        anchorStartY = oldY;
      }
    }
    const normX = Math.max(0.05, Math.min(0.95, anchorPt.x / 255));
    const startNormY = Math.max(0.05, Math.min(0.95, 1 - anchorStartY / 255));
    const endNormY = Math.max(0.05, Math.min(0.95, 1 - anchorPt.y / 255));

    const startPx: Point = {
      x: boxRect.left + boxRect.width * normX,
      y: boxRect.top + boxRect.height * startNormY
    };
    const endPx: Point = {
      x: boxRect.left + boxRect.width * normX,
      y: boxRect.top + boxRect.height * endNormY
    };

    const myEpoch = this.stepEpoch;
    await this.glideToPoint(startPx, 195, true);
    if (!this.canAnimate() || myEpoch !== this.stepEpoch) {
      onPoints(toPts);
      return;
    }

    this.busy = true;
    this.hovering = false;
    usePrismStore.getState().setAiActiveSliderKey(`curve:${channel}`);
    try {
      await new Promise<void>((resolve) => {
        const start = performance.now();
        const tick = (now: number) => {
          if (!this.canAnimate() || myEpoch !== this.stepEpoch) {
            resolve();
            return;
          }
          const p = Math.min(1, (now - start) / Math.max(1, durMs));
          const e = easeInOutCubic(p);
          const interp: CurvePoint[] = toPts.map((pt) => {
            const oldY = sampleY(fromPts, pt.x);
            return {
              x: pt.x,
              y: Math.round(oldY + (pt.y - oldY) * e)
            };
          });
          onPoints(interp);

          const cx = startPx.x + (endPx.x - startPx.x) * e;
          const cy = startPx.y + (endPx.y - startPx.y) * e;
          this.curPt = { x: cx, y: cy };
          this.applyPointerTransform(cx, cy);
          this.trailPoints.push({ x: cx, y: cy, t: now });
          this.ensureRaf();

          if (p < 1) {
            requestAnimationFrame(tick);
          } else {
            resolve();
          }
        };
        requestAnimationFrame(tick);
      });
    } finally {
      onPoints(toPts);
      this.busy = false;
      usePrismStore.getState().setAiActiveSliderKey(null);
    }
  }

  async traceCanvasMask(
    points?: Array<{ x: number; y: number }>,
    bbox?: [number, number, number, number]
  ): Promise<void> {
    if (!this.canAnimate()) return;
    const stage = await this.waitForSelector('[data-prism-target="canvas:stage"]');
    if (!stage) return;
    const r = stage.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;

    const myEpoch = this.stepEpoch;
    if (points && points.length > 0) {
      const capped = points.slice(0, 4);
      for (const p of capped) {
        if (!this.canAnimate() || myEpoch !== this.stepEpoch) break;
        const px = r.left + Math.max(0, Math.min(1, p.x)) * r.width;
        const py = r.top + Math.max(0, Math.min(1, p.y)) * r.height;
        await this.glideToPoint({ x: px, y: py }, 165, true);
      }
      return;
    }

    if (bbox) {
      const [bx, by, bw, bh] = bbox;
      const x0 = r.left + Math.max(0, Math.min(1, bx)) * r.width;
      const y0 = r.top + Math.max(0, Math.min(1, by)) * r.height;
      const x1 = r.left + Math.max(0, Math.min(1, bx + bw)) * r.width;
      const y1 = r.top + Math.max(0, Math.min(1, by + bh)) * r.height;
      const corners: Point[] = [
        { x: x0, y: y0 },
        { x: x1, y: y0 },
        { x: x1, y: y1 },
        { x: x0, y: y1 }
      ];
      for (let i = 0; i < corners.length; i++) {
        if (!this.canAnimate() || myEpoch !== this.stepEpoch) break;
        await this.glideToPoint(corners[i], 140, i === 0 || i === corners.length - 1);
      }
      return;
    }

    await this.glideToPoint({ x: r.left + r.width / 2, y: r.top + r.height / 2 }, 180, true);
  }

  async parkAtIslandAndHide(): Promise<void> {
    this.clearIdleTimer();
    if (!this.els) return;
    if (!this.visible) {
      this.hideImmediately();
      return;
    }
    if (this.canAnimate()) {
      const anchor = this.getIslandAnchor();
      await this.glideToPoint(anchor, 240, true);
    }
    this.hideImmediately();
  }

  hideImmediately(): void {
    this.stepEpoch += 1;
    this.clearIdleTimer();
    this.visible = false;
    this.busy = false;
    this.hovering = false;
    usePrismStore.getState().setAiActiveSliderKey(null);
    if (this.els && !this.presetDemoActive) {
      this.els.pointer.style.opacity = '0';
      if (this.trailPoints.length === 0) {
        this.clearTrailCanvas();
      }
    }
  }

  skipCurrentStep(): void {
    this.stepEpoch += 1;
    this.busy = false;
    usePrismStore.getState().setAiActiveSliderKey(null);
  }
}

export const aiVirtualCursor = new AiVirtualCursorController();
