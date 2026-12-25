import { usePrismStore } from '../store/prismStore';
import { DEMO_CONTENT, loadDemoImageAsset, type DemoFeatureSpec } from './demoTypes';

export interface ChoreoPointerFrame {
  x: number;
  y: number;
  visible: boolean;
  ripple?: boolean;
}

export interface AutoChoreoOptions {
  signal: AbortSignal;
  isPaused: () => boolean;
  onStepChange: (stepIndex: number, feature: DemoFeatureSpec) => void;
  onPointerFrame: (frame: ChoreoPointerFrame) => void;
}

function easeInOutCubic(t: number): number {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function queryCenter(selector: string): { x: number; y: number } | null {
  const el = document.querySelector(selector);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 && r.height === 0) return null;
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/**
 * 10 项核心功能全自动演播剧本（可随时空格定格、随时被滚轮打断并干净落位）
 * - 驱动真实 prismStore 图层与参数台，绝非录屏假播；
 * - 依次完成：调色直方图、色彩空间、自动/手动二值化、形态学点阵、滤波锐化边缘、
 *   双图透明度合并、弧形刻度尺旋转裁剪翻转、6 大风格滤镜、非破坏式图层开关、灵动岛导出。
 */
export async function runAutoFeatureShowcase(opts: AutoChoreoOptions): Promise<boolean> {
  const { signal, isPaused, onStepChange, onPointerFrame } = opts;
  const features = DEMO_CONTENT.showcase.features;

  const isAborted = () => signal.aborted;

  // 支持 Space 原地冻结的等待器（暂停期间时间不流逝，打断立刻返回）
  const waitMs = (ms: number): Promise<void> =>
    new Promise((resolve) => {
      if (isAborted()) return resolve();
      let elapsed = 0;
      let lastTs = performance.now();
      let raf = 0;

      const onAbort = () => {
        cancelAnimationFrame(raf);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const tick = (now: number) => {
        if (isAborted()) {
          signal.removeEventListener('abort', onAbort);
          return resolve();
        }
        const dt = Math.min(80, Math.max(0, now - lastTs));
        lastTs = now;
        if (!isPaused()) {
          elapsed += dt;
        }
        if (elapsed >= ms) {
          signal.removeEventListener('abort', onAbort);
          return resolve();
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });

  // 支持 Space 暂停与随时打断的平滑插值引擎
  const animateValue = (
    from: number,
    to: number,
    durMs: number,
    onTick: (v: number, progress: number) => void
  ): Promise<void> =>
    new Promise((resolve) => {
      if (isAborted()) return resolve();
      let elapsed = 0;
      let lastTs = performance.now();
      let raf = 0;

      const onAbort = () => {
        cancelAnimationFrame(raf);
        resolve();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const tick = (now: number) => {
        if (isAborted()) {
          signal.removeEventListener('abort', onAbort);
          return resolve();
        }
        const dt = Math.min(60, Math.max(0, now - lastTs));
        lastTs = now;
        if (!isPaused()) {
          elapsed += dt;
          const p = Math.min(1, elapsed / Math.max(1, durMs));
          const e = easeInOutCubic(p);
          onTick(from + (to - from) * e, p);
          if (p >= 1) {
            signal.removeEventListener('abort', onAbort);
            return resolve();
          }
        }
        raf = requestAnimationFrame(tick);
      };
      raf = requestAnimationFrame(tick);
    });

  let curPt = { x: window.innerWidth * 0.5, y: 82 };

  const glideTo = async (
    dest: { x: number; y: number } | null,
    durMs = 460,
    rippleOnArrive = true
  ): Promise<void> => {
    if (isAborted() || !dest) return;
    const from = { ...curPt };
    const ctrlX = (from.x + dest.x) / 2 + (dest.y - from.y) * 0.14;
    const ctrlY = (from.y + dest.y) / 2 - Math.abs(dest.x - from.x) * 0.08;

    await animateValue(0, 1, durMs, (e) => {
      const x = (1 - e) * (1 - e) * from.x + 2 * (1 - e) * e * ctrlX + e * e * dest.x;
      const y = (1 - e) * (1 - e) * from.y + 2 * (1 - e) * e * ctrlY + e * e * dest.y;
      curPt = { x, y };
      onPointerFrame({ x, y, visible: true });
    });

    if (!isAborted()) {
      curPt = { ...dest };
      onPointerFrame({ x: dest.x, y: dest.y, visible: true, ripple: rippleOnArrive });
    }
  };

  const glideToSelector = async (
    selector: string,
    durMs = 460,
    rippleOnArrive = true
  ): Promise<boolean> => {
    const pt = queryCenter(selector);
    if (!pt) return false;
    await glideTo(pt, durMs, rippleOnArrive);
    return true;
  };

  const dragThumb = async (
    targetKey: string,
    fromVal: number,
    toVal: number,
    durMs: number,
    onApply: (v: number) => void
  ): Promise<void> => {
    if (isAborted()) return;
    const store = usePrismStore.getState();
    await glideToSelector(`[data-prism-thumb="${targetKey}"]`, 380, true);
    if (isAborted()) return;

    store.setAiActiveSliderKey(targetKey);
    await animateValue(fromVal, toVal, durMs, (val) => {
      onApply(val);
      const pt = queryCenter(`[data-prism-thumb="${targetKey}"]`);
      if (pt) {
        curPt = pt;
        onPointerFrame({ x: pt.x, y: pt.y, visible: true });
      }
    });
    if (!isAborted()) {
      onApply(toVal);
    }
    usePrismStore.getState().setAiActiveSliderKey(null);
  };

  const cleanupTransientUi = () => {
    const s = usePrismStore.getState();
    s.setAiActiveSliderKey(null);
    s.setLeftDrawer('none');
    s.setIslandPanel('idle');
    s.setSpotlightOpen(false);
    s.setViewMode('result');
    onPointerFrame({ x: curPt.x, y: curPt.y, visible: false });
  };

  try {
    // 预载入专用双图素材（主图 + 棱镜叠加副图），避免提前暴露海滨待修原图
    const [mainAsset, overlayAsset] = await Promise.all([
      loadDemoImageAsset(DEMO_CONTENT.showcase.mainAsset, '湖畔晨光_演示主图.jpg', 'demo_showcase_main'),
      loadDemoImageAsset(DEMO_CONTENT.showcase.overlayAsset, '棱镜光效_叠加素材.jpg', 'demo_showcase_overlay')
    ]);
    if (isAborted() || !mainAsset) {
      cleanupTransientUi();
      return false;
    }

    const s0 = usePrismStore.getState();
    const assetsToLoad = overlayAsset ? [mainAsset, overlayAsset] : [mainAsset];
    s0.loadProjectAssets(assetsToLoad, mainAsset.id);
    s0.setParamsCollapsed(false);
    s0.setLeftDrawer('none');
    s0.setIslandPanel('idle');
    s0.setViewMode('result');
    s0.setRightTab('basic');

    // 从顶部灵动岛下方起飞
    const islandPt = queryCenter('[data-prism-island="true"]');
    if (islandPt) curPt = { x: islandPt.x, y: islandPt.y + 28 };
    onPointerFrame({ x: curPt.x, y: curPt.y, visible: true });
    await waitMs(520);
    if (isAborted()) return false;

    const setLayerVisible = (layerId: string | null, visible: boolean) => {
      if (!layerId) return;
      const st = usePrismStore.getState();
      const a = st.activeAssetId ? st.assets[st.activeAssetId] : null;
      const target = a?.layers.find((l) => l.id === layerId);
      if (target && target.visible !== visible) {
        st.toggleLayerVisible(layerId);
      }
    };

    /* ============ 1 / 10 · 调色与实时直方图 ============ */
    onStepChange(0, features[0]);
    await glideToSelector('[data-prism-target="tool:adjust"]', 480, true);
    if (isAborted()) return false;
    const adjustId = usePrismStore.getState().addOrSelectLayer('adjust');
    usePrismStore.getState().setRightTab('basic');
    await waitMs(220);
    if (adjustId && !isAborted()) {
      await dragThumb('slider:adjust.brightness', 0, 16, 860, (v) =>
        usePrismStore.getState().updateLayerParams(adjustId, { brightness: Math.round(v) }, false)
      );
      await dragThumb('slider:adjust.contrast', 0, 22, 860, (v) =>
        usePrismStore.getState().updateLayerParams(adjustId, { contrast: Math.round(v) }, false)
      );
      await dragThumb('slider:adjust.saturation', 0, 18, 760, (v) =>
        usePrismStore.getState().updateLayerParams(adjustId, { saturation: Math.round(v) }, false)
      );
      if (!isAborted()) {
        usePrismStore.getState().updateLayerParams(adjustId, { autoEnhance: 'clahe', claheClip: 2.8 }, false);
        await waitMs(1100);
        usePrismStore.getState().updateLayerParams(
          adjustId,
          { brightness: 10, contrast: 16, saturation: 12, autoEnhance: 'none' },
          true
        );
      }
    }
    await waitMs(650);
    if (isAborted()) return false;

    /* ============ 2 / 10 · 多色彩空间转换 ============ */
    onStepChange(1, features[1]);
    await glideToSelector('[data-prism-target="tool:color_space"]', 500, true);
    if (isAborted()) return false;
    const colorId = usePrismStore.getState().addNewLayer('color_space', {
      space: 'Lab',
      mode: 'analyze',
      viewLayout: 'split_channels'
    });
    await waitMs(1300);
    if (colorId && !isAborted()) {
      usePrismStore.getState().updateLayerParams(
        colorId,
        { space: 'HSV', mode: 'analyze', viewLayout: 'composite' },
        false
      );
      await waitMs(1050);
      usePrismStore.getState().updateLayerParams(
        colorId,
        { space: 'YCbCr', mode: 'adjust_back', c0: 8, c1: -10, c2: 18 },
        false
      );
      await dragThumb('slider:color_space.c2', 0, 26, 760, (v) =>
        usePrismStore.getState().updateLayerParams(colorId, { c2: Math.round(v) }, false)
      );
      await waitMs(750);
      // 保留该层在操作栈里并先隐藏，留待第 9 步展示非破坏式开关
      setLayerVisible(colorId, false);
    }
    await waitMs(380);
    if (isAborted()) return false;

    /* ============ 3 / 10 · 自动 / 手动二值化分割 ============ */
    onStepChange(2, features[2]);
    await glideToSelector('[data-prism-target="tool:threshold"]', 480, true);
    if (isAborted()) return false;
    const thresholdId = usePrismStore.getState().addNewLayer('threshold', { mode: 'otsu', value: 128 });
    await waitMs(1250);
    if (thresholdId && !isAborted()) {
      usePrismStore.getState().updateLayerParams(thresholdId, { mode: 'manual', value: 96 }, false);
      await waitMs(220);
      await dragThumb('slider:threshold.value', 96, 172, 1150, (v) =>
        usePrismStore.getState().updateLayerParams(thresholdId, { mode: 'manual', value: Math.round(v) }, false)
      );
      await dragThumb('slider:threshold.value', 172, 134, 720, (v) =>
        usePrismStore.getState().updateLayerParams(thresholdId, { mode: 'manual', value: Math.round(v) }, false)
      );
    }
    await waitMs(520);
    if (isAborted()) return false;

    /* ============ 4 / 10 · 数学形态学点阵修整 ============ */
    onStepChange(3, features[3]);
    await glideToSelector('[data-prism-target="tool:morphology"]', 480, true);
    if (isAborted()) return false;
    const morphId = usePrismStore.getState().addNewLayer('morphology', {
      op: 'erode',
      shape: 'ellipse',
      ksize: 5,
      iterations: 1
    });
    await waitMs(950);
    if (morphId && !isAborted()) {
      usePrismStore.getState().updateLayerParams(morphId, { op: 'dilate', shape: 'cross' }, false);
      await dragThumb('slider:morphology.ksize', 5, 11, 900, (v) => {
        const odd = Math.max(3, Math.round(v) | 1);
        usePrismStore.getState().updateLayerParams(morphId, { ksize: odd }, false);
      });
      await waitMs(600);
      usePrismStore.getState().updateLayerParams(morphId, { op: 'gradient', shape: 'ellipse', ksize: 7 }, false);
      await waitMs(1150);
      setLayerVisible(morphId, false);
      setLayerVisible(thresholdId, false);
    }
    await waitMs(380);
    if (isAborted()) return false;

    /* ============ 5 / 10 · 空域滤波、锐化与边缘 ============ */
    onStepChange(4, features[4]);
    await glideToSelector('[data-prism-target="tool:filter"]', 480, true);
    if (isAborted()) return false;
    const filterId = usePrismStore.getState().addNewLayer('filter', { mode: 'bilateral', strength: 9 });
    await waitMs(1000);
    if (filterId && !isAborted()) {
      usePrismStore.getState().updateLayerParams(filterId, { mode: 'usm', strength: 7 }, false);
      await dragThumb('slider:filter.strength', 7, 17, 820, (v) => {
        const odd = Math.max(1, Math.round(v) | 1);
        usePrismStore.getState().updateLayerParams(filterId, { strength: odd }, false);
      });
      await waitMs(650);
      usePrismStore.getState().updateLayerParams(filterId, { mode: 'sobel' }, false);
      await waitMs(1050);
      usePrismStore.getState().updateLayerParams(filterId, { mode: 'canny', cannyLow: 55, cannyHigh: 145 }, false);
      await waitMs(1050);
      // 落回温和锐化保持画质通透
      usePrismStore.getState().updateLayerParams(filterId, { mode: 'usm', strength: 9 }, true);
    }
    await waitMs(480);
    if (isAborted()) return false;

    /* ============ 6 / 10 · 双图透明度合并 ============ */
    onStepChange(5, features[5]);
    await glideToSelector('[data-prism-target="tool:merge"]', 480, true);
    if (isAborted()) return false;
    const mergeId = usePrismStore.getState().addNewLayer('merge', {
      overlayAssetId: overlayAsset?.id ?? null,
      opacity: 12,
      blendMode: 'screen',
      scale: 1.04
    });
    await waitMs(280);
    if (mergeId && !isAborted()) {
      await dragThumb('slider:merge.opacity', 12, 64, 1150, (v) =>
        usePrismStore.getState().updateLayerParams(mergeId, { opacity: Math.round(v) }, false)
      );
      await waitMs(850);
      usePrismStore.getState().updateLayerParams(mergeId, { blendMode: 'overlay', opacity: 42 }, false);
      await waitMs(950);
      setLayerVisible(mergeId, false);
    }
    await waitMs(380);
    if (isAborted()) return false;

    /* ============ 7 / 10 · 弧形刻度尺旋转、裁剪与翻转 ============ */
    onStepChange(6, features[6]);
    await glideToSelector('[data-prism-target="tool:geometry"]', 480, true);
    if (isAborted()) return false;
    const geomId = usePrismStore.getState().addNewLayer('geometry', { rotateDeg: 0 });
    await waitMs(320);
    if (geomId && !isAborted()) {
      await dragThumb('slider:geometry.rotateDeg', 0, -11, 900, (v) =>
        usePrismStore.getState().updateLayerParams(geomId, { rotateDeg: Number(v.toFixed(1)) }, false)
      );
      await dragThumb('slider:geometry.rotateDeg', -11, 9, 980, (v) =>
        usePrismStore.getState().updateLayerParams(geomId, { rotateDeg: Number(v.toFixed(1)) }, false)
      );
      await dragThumb('slider:geometry.rotateDeg', 9, 0, 620, (v) =>
        usePrismStore.getState().updateLayerParams(geomId, { rotateDeg: Number(v.toFixed(1)) }, false)
      );
      if (!isAborted()) {
        usePrismStore.getState().updateLayerParams(
          geomId,
          { aspectPreset: '16:9', crop: { x: 0.06, y: 0.12, w: 0.88, h: 0.76 } },
          false
        );
        await waitMs(920);
        usePrismStore.getState().updateLayerParams(
          geomId,
          { aspectPreset: 'free', crop: { x: 0, y: 0, w: 1, h: 1 }, flipH: true },
          false
        );
        await waitMs(880);
        usePrismStore.getState().updateLayerParams(geomId, { flipH: false }, true);
      }
    }
    await waitMs(420);
    if (isAborted()) return false;

    /* ============ 8 / 10 · 6 大风格滤镜与 3D LUT ============ */
    onStepChange(7, features[7]);
    await glideToSelector('[data-prism-target="tool:style"]', 480, true);
    if (isAborted()) return false;
    const styleId = usePrismStore.getState().addNewLayer('style', {
      styleMode: 'effect',
      preset: 'sketch',
      intensity: 85
    });
    const styleTour: Array<{ preset: 'sketch' | 'oil' | 'cartoon' | 'vintage' | 'emboss' | 'tilt_shift'; ms: number }> = [
      { preset: 'sketch', ms: 900 },
      { preset: 'oil', ms: 950 },
      { preset: 'cartoon', ms: 950 },
      { preset: 'vintage', ms: 900 },
      { preset: 'emboss', ms: 850 },
      { preset: 'tilt_shift', ms: 950 }
    ];
    if (styleId) {
      for (const st of styleTour) {
        if (isAborted()) return false;
        usePrismStore.getState().updateLayerParams(styleId, { styleMode: 'effect', preset: st.preset }, false);
        await waitMs(st.ms);
      }
      if (!isAborted()) {
        usePrismStore.getState().updateLayerParams(
          styleId,
          { styleMode: 'lut', lutId: 'cinema', intensity: 58 },
          true
        );
        await dragThumb('slider:style.intensity', 58, 74, 720, (v) =>
          usePrismStore.getState().updateLayerParams(styleId, { intensity: Math.round(v) }, false)
        );
      }
    }
    await waitMs(520);
    if (isAborted()) return false;

    /* ============ 9 / 10 · 非破坏式图层自由开关 ============ */
    onStepChange(8, features[8]);
    await glideToSelector('[data-prism-target="drawer:stack"]', 500, true);
    if (isAborted()) return false;
    usePrismStore.getState().setLeftDrawer('stack');
    await waitMs(850);
    if (!isAborted()) {
      // 演示非破坏式开关：瞬时开启再关闭合并层、风格层，原图毫发无损
      if (mergeId) {
        setLayerVisible(mergeId, true);
        await waitMs(900);
        setLayerVisible(mergeId, false);
        await waitMs(550);
      }
      if (styleId) {
        setLayerVisible(styleId, false);
        await waitMs(750);
        setLayerVisible(styleId, true);
        await waitMs(750);
      }
      // 展开滑线对比看完整修图前后差异
      usePrismStore.getState().setLeftDrawer('none');
      usePrismStore.getState().setViewMode('split_slider');
      await animateValue(0.22, 0.82, 950, (r) => usePrismStore.getState().setSliderRatio(r));
      await animateValue(0.82, 0.5, 580, (r) => usePrismStore.getState().setSliderRatio(r));
      await waitMs(520);
      usePrismStore.getState().setViewMode('result');
    }
    if (isAborted()) return false;

    /* ============ 10 / 10 · 墨玉灵动岛无损导出 ============ */
    onStepChange(9, features[9]);
    await glideToSelector('[data-prism-island="true"]', 520, true);
    if (isAborted()) return false;
    usePrismStore.getState().setIslandPanel('export');
    await waitMs(1550);
    if (isAborted()) return false;

    // 不触发系统文件保存弹窗，平稳收起导出卡并交棒给下一幕「AI 实机语音」
    usePrismStore.getState().setIslandPanel('idle');
    await waitMs(480);
    cleanupTransientUi();
    return true;
  } finally {
    cleanupTransientUi();
  }
}
