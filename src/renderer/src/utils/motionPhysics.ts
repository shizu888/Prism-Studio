/**
 * Apple Fluid Interfaces 统一物理弹簧预设、手势速度交接、动量预测、橡皮筋阻尼与全局按压背板反馈引擎
 */

/** 丝绸临界阻尼：常规切换（灵动岛变形、抽屉开合、Spotlight、宽屏让位）零多余抖动 */
export const SILK_SPRING = {
  type: 'spring' as const,
  bounce: 0,
  duration: 0.36
};

/** 轻盈快速临界阻尼：工具底片、标签切换、微提示 */
export const PILL_SPRING = {
  type: 'spring' as const,
  stiffness: 430,
  damping: 32,
  mass: 0.8
};

/** 动量手势弹簧：仅用于甩动参数台、画布惯性松手、滑线拨动、旋转尺惯性等带真实速度的交互 */
export const MOMENTUM_SPRING = {
  type: 'spring' as const,
  bounce: 0.18,
  duration: 0.42
};

/** Apple WWDC 指数衰减动量落点预测：project(v, d) */
export function projectVelocity(velocityPxPerSec: number, decel = 0.998): number {
  return ((velocityPxPerSec / 1000) * decel) / (1 - decel);
}

/** Apple 软边界渐进橡皮筋阻尼 */
export function rubberband(overshoot: number, dimension: number, constant = 0.55): number {
  return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
}

/** 短时间窗指针速度采样器（用于手势松手速度交接） */
export class VelocityTracker {
  private samples: Array<{ x: number; y: number; t: number }> = [];

  add(x: number, y: number): void {
    const t = performance.now();
    this.samples.push({ x, y, t });
    while (
      this.samples.length > 8 ||
      (this.samples.length > 2 && t - this.samples[0].t > 90)
    ) {
      this.samples.shift();
    }
  }

  getVelocity(): { vx: number; vy: number } {
    if (this.samples.length < 2) return { vx: 0, vy: 0 };
    const first = this.samples[0];
    const last = this.samples[this.samples.length - 1];
    const dt = Math.max(0.008, (last.t - first.t) / 1000);
    return {
      vx: (last.x - first.x) / dt,
      vy: (last.y - first.y) / dt
    };
  }

  reset(): void {
    this.samples = [];
  }
}

/** 单自由度数值物理弹簧（用于画布缩放/平移、旋转刻度盘与拖拽参数台的高精度 60~165Hz 动画） */
export class ScalarSpring {
  value: number;
  target: number;
  velocity = 0;
  damping: number;
  response: number;
  precision: number;
  active = false;
  onUpdate: ((v: number) => void) | null = null;
  onRest: (() => void) | null = null;

  constructor(
    initial: number,
    opts: { damping?: number; response?: number; precision?: number } = {}
  ) {
    this.value = initial;
    this.target = initial;
    this.damping = opts.damping ?? 1.0;
    this.response = opts.response ?? 0.35;
    this.precision = opts.precision ?? 0.002;
  }

  setConfig(damping: number, response: number): void {
    this.damping = damping;
    this.response = response;
  }

  /** 静默同步数值，不触发 onUpdate（避免滑块与刻度尺双向联动递归） */
  setSilent(val: number): void {
    this.value = val;
    this.target = val;
    this.velocity = 0;
    this.active = false;
  }

  jump(val: number): void {
    this.setSilent(val);
    this.onUpdate?.(this.value);
  }

  to(target: number, initialVelocity?: number): void {
    this.target = target;
    if (typeof initialVelocity === 'number') this.velocity = initialVelocity;
    const reduced =
      typeof window !== 'undefined' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) {
      this.jump(target);
      this.onRest?.();
      return;
    }
    this.active = true;
    springScheduler.add(this);
  }

  step(dt: number): boolean {
    const subSteps = dt > 0.02 ? 2 : 1;
    const h = dt / subSteps;
    const omega = (2 * Math.PI) / Math.max(0.05, this.response);
    const k = omega * omega;
    const c = 2 * this.damping * omega;
    for (let i = 0; i < subSteps; i++) {
      const disp = this.value - this.target;
      const acc = -k * disp - c * this.velocity;
      this.velocity += acc * h;
      this.value += this.velocity * h;
    }
    if (
      Math.abs(this.value - this.target) < this.precision &&
      Math.abs(this.velocity) < this.precision * 12
    ) {
      this.value = this.target;
      this.velocity = 0;
      this.active = false;
      this.onUpdate?.(this.value);
      this.onRest?.();
      return false;
    }
    this.onUpdate?.(this.value);
    return true;
  }
}

class SpringScheduler {
  private pool = new Set<ScalarSpring>();
  private raf = 0;
  private last = 0;

  add(s: ScalarSpring): void {
    this.pool.add(s);
    if (!this.raf) {
      this.last = 0;
      this.raf = requestAnimationFrame(this.loop);
    }
  }

  private loop = (now: number) => {
    const dt = this.last ? Math.min(0.05, (now - this.last) / 1000) : 1 / 60;
    this.last = now;
    for (const s of Array.from(this.pool)) {
      if (!s.step(dt)) this.pool.delete(s);
    }
    if (this.pool.size > 0) {
      this.raf = requestAnimationFrame(this.loop);
    } else {
      this.raf = 0;
      this.last = 0;
    }
  };
}

const springScheduler = new SpringScheduler();

/**
 * 全局液态玻璃按压下沉 + 背板受光联动 + 确认微光系统
 * 保证哪怕极快的轻点也有清晰的物理下沉帧（≥95ms）、内凹阴影翻转、背板联动和松手确认光圈
 */
const TACTILE_SELECTOR = [
  '.pressable',
  '.rail-btn',
  '.compare-btn',
  '.top-icon-btn',
  '.mini-icon-btn',
  '.brand-pill',
  '.enter-studio-btn',
  '.home-silk-card',
  '.empty-import-card',
  '.island-chip',
  '.island-action-pill',
  '.island-primary-btn',
  '.island-secondary-btn',
  '.ai-preset-chip',
  '.spot-item',
  '.hist-pill-btn',
  '.hist-node',
  '.style-card',
  '.param-pill-btn',
  '.zoom-pill'
].join(',');

const BACKPLATE_SELECTOR =
  '.compare-capsule, .fmt-seg, .rail-seg, .dynamic-island, .spotlight-card, .glass-panel, .obsidian-surface';

export function installGlobalTactileFeedback(): () => void {
  let activeCtx: {
    btn: HTMLElement;
    backplate: HTMLElement | null;
    downTime: number;
  } | null = null;

  const release = (emitConfirm: boolean) => {
    if (!activeCtx) return;
    const ctx = activeCtx;
    activeCtx = null;

    const elapsed = performance.now() - ctx.downTime;
    const wait = Math.max(0, 95 - elapsed);
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

    window.setTimeout(() => {
      ctx.btn.classList.remove('is-pressed');
      ctx.backplate?.classList.remove('backplate-pressed');

      if (emitConfirm && !reduced && ctx.btn.isConnected) {
        ctx.btn.classList.add('is-confirmed');
        const ringHost = ctx.btn.classList.contains('hist-node')
          ? ((ctx.btn.querySelector('.hist-thumb-box') as HTMLElement) || ctx.btn)
          : ctx.btn;
        if (getComputedStyle(ringHost).position === 'static') {
          ringHost.style.position = 'relative';
        }
        const ring = document.createElement('span');
        ring.className = 'tactile-confirm-ring';
        ringHost.appendChild(ring);
        window.setTimeout(() => {
          ring.remove();
          ctx.btn.classList.remove('is-confirmed');
        }, 350);
      }
    }, wait);
  };

  const onDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    const btn = target?.closest(TACTILE_SELECTOR) as HTMLElement | null;
    if (!btn || (btn as HTMLButtonElement).disabled) return;

    if (getComputedStyle(btn).position === 'static') {
      btn.style.position = 'relative';
    }
    btn.classList.add('tactile-host');
    const r = btn.getBoundingClientRect();
    btn.style.setProperty('--px', `${(((e.clientX - r.left) / Math.max(1, r.width)) * 100).toFixed(1)}%`);
    btn.style.setProperty('--py', `${(((e.clientY - r.top) / Math.max(1, r.height)) * 100).toFixed(1)}%`);
    btn.classList.add('is-pressed');

    const backplate = (btn.parentElement?.closest(BACKPLATE_SELECTOR) as HTMLElement | null) ?? null;
    if (backplate) {
      const br = backplate.getBoundingClientRect();
      backplate.style.setProperty('--gx', `${(e.clientX - br.left).toFixed(1)}px`);
      backplate.style.setProperty('--gy', `${(e.clientY - br.top).toFixed(1)}px`);
      backplate.classList.add('backplate-pressed');
    }

    activeCtx = { btn, backplate, downTime: performance.now() };
  };

  const onUp = () => release(true);
  const onCancel = () => release(false);

  document.addEventListener('pointerdown', onDown, true);
  window.addEventListener('pointerup', onUp, true);
  window.addEventListener('pointercancel', onCancel, true);
  window.addEventListener('blur', onCancel);

  return () => {
    document.removeEventListener('pointerdown', onDown, true);
    window.removeEventListener('pointerup', onUp, true);
    window.removeEventListener('pointercancel', onCancel, true);
    window.removeEventListener('blur', onCancel);
  };
}
