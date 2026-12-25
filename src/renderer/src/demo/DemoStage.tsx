import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { usePrismStore } from '../store/prismStore';
import { rgbaToDataUrl } from '../engine/imageUtils';
import { demoAudio } from './demoAudio';
import {
  DEMO_CONTENT,
  DEMO_NODES,
  loadDemoImageAsset,
  type DemoFeatureSpec,
  type DemoNodeId
} from './demoTypes';
import { runAutoFeatureShowcase, type ChoreoPointerFrame } from './AutoFeatureChoreographer';
import { DemoCreditsView } from './DemoCreditsView';
import { DemoCourseRiver } from './DemoCourseRiver';
import './demo.css';

interface Props {
  onExitToWorkbench: () => void;
}

const WHEEL_THRESHOLD_NORMAL = 100;
const WHEEL_THRESHOLD_HANDOFF = 180;
const WHEEL_IDLE_RESET_MS = 280;
const SWITCH_COOLDOWN_NORMAL_MS = 520;
const SWITCH_COOLDOWN_HANDOFF_MS = 720;

/**
 * Prism Studio · 滚轮驱动无 PPT 全链路空间演示总控
 * - 彻底禁止鼠标左键切幕（左键 100% 归还给真实软件操作）；
 * - 统一滚轮阻尼状态机 + AbortController 随时可打断演播 + Space 原地暂停；
 * - 覆盖 10 个有序节点（8 次主滚轮）：序幕 → 10 项功能自动剧场 → 端侧 AI 语音实机 →
 *   退镜大作业分工 → 三位同学平时实验错位汇报（含两次防滑过换人待命） → 终幕静谧收尾。
 */
export const DemoStage: React.FC<Props> = ({ onExitToWorkbench }) => {
  const audioMuted = usePrismStore((s) => s.audioMuted);
  const toggleAudioMuted = usePrismStore((s) => s.toggleAudioMuted);
  const cvReady = usePrismStore((s) => s.cvReady);
  const sidecarStatus = usePrismStore((s) => s.sidecarStatus);
  const aiCommitSeq = usePrismStore((s) => s.aiCommitSeq);
  const islandPanel = usePrismStore((s) => s.islandPanel);
  const setDemoNodeId = usePrismStore((s) => s.setDemoNodeId);
  const showToast = usePrismStore((s) => s.showToast);

  const [nodeIdx, setNodeIdx] = useState(0);
  const [melting, setMelting] = useState(false);
  const [openingCrossfaded, setOpeningCrossfaded] = useState(false);
  const [paused, setPaused] = useState(false);
  const [featureStepIdx, setFeatureStepIdx] = useState(0);
  const [activeFeature, setActiveFeature] = useState<DemoFeatureSpec>(
    DEMO_CONTENT.showcase.features[0]
  );
  const [liveAiUnlocked, setLiveAiUnlocked] = useState(false);
  const [portraitSrc, setPortraitSrc] = useState<string>(DEMO_CONTENT.showcase.beachFinalUrl);

  const vidOpeningRef = useRef<HTMLVideoElement | null>(null);
  const vidIdleRef = useRef<HTMLVideoElement | null>(null);
  const vidMeltRef = useRef<HTMLVideoElement | null>(null);
  const vidBgRef = useRef<HTMLVideoElement | null>(null);

  const pointerLayerRef = useRef<HTMLDivElement | null>(null);
  const pointerElRef = useRef<HTMLDivElement | null>(null);
  const trailCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const trailPointsRef = useRef<Array<{ x: number; y: number; t: number }>>([]);
  const trailActiveRef = useRef(false);
  const trailRafRef = useRef(0);

  const openingDoneRef = useRef(false);
  const meltTimerRef = useRef<number | null>(null);
  const choreoAbortRef = useRef<AbortController | null>(null);
  const pausedRef = useRef(false);
  pausedRef.current = paused;

  const nodeIdxRef = useRef(nodeIdx);
  nodeIdxRef.current = nodeIdx;
  const meltingRef = useRef(melting);
  meltingRef.current = melting;
  const liveAiBaselineCommitRef = useRef(0);
  const liveAiUnlockedRef = useRef(liveAiUnlocked);
  liveAiUnlockedRef.current = liveAiUnlocked;

  const wheelStateRef = useRef({
    accum: 0,
    dir: 0,
    lastTs: 0,
    cooldownUntil: 0
  });

  const currentNode = DEMO_NODES[nodeIdx] ?? DEMO_NODES[0];
  const currentId: DemoNodeId = currentNode.id;

  // 同步当前节点给全局 store（让 VoiceHaloOverlay / CanvasViewport 精准配合）
  useEffect(() => {
    setDemoNodeId(currentId);
  }, [currentId, setDemoNodeId]);

  useEffect(() => {
    return () => {
      setDemoNodeId(null);
    };
  }, [setDemoNodeId]);

  useEffect(() => {
    demoAudio.setMuted(audioMuted);
  }, [audioMuted]);

  // 预载入演示音频与平时实验图片，防止切幕闪烁
  useEffect(() => {
    void demoAudio.preload();
    const preloadUrls: string[] = [DEMO_CONTENT.showcase.beachFinalUrl];
    DEMO_CONTENT.members.forEach((m) => {
      m.labPairs.forEach((p) => {
        preloadUrls.push(p.beforeSrc, p.afterSrc);
      });
    });
    preloadUrls.forEach((src) => {
      const img = new Image();
      img.src = src;
    });

    return () => {
      if (meltTimerRef.current !== null) window.clearTimeout(meltTimerRef.current);
      choreoAbortRef.current?.abort();
      cancelAnimationFrame(trailRafRef.current);
      demoAudio.stopBeds(0.12);
    };
  }, []);

  // 捕获当前实机修图成果（若已在 AI 实机中精修并落实，优先展示真实精修成片；否则优雅回落高清成片）
  const snapshotLivePortrait = useCallback(() => {
    const st = usePrismStore.getState();
    const a = st.activeAssetId ? st.assets[st.activeAssetId] : null;
    if (a && a.id === 'demo_beach_raw' && a.layers.length > 0 && st.renderedFrame) {
      try {
        const dataUrl = rgbaToDataUrl(
          st.renderedFrame.rgba,
          st.renderedFrame.width,
          st.renderedFrame.height,
          1600,
          'image/jpeg',
          0.92
        );
        if (dataUrl) {
          setPortraitSrc(dataUrl);
          return;
        }
      } catch {
        // fallback below
      }
    }
    setPortraitSrc(DEMO_CONTENT.showcase.beachFinalUrl);
  }, []);

  // 发光星芒虚拟指针与柔和流光拖尾绘制器（仅供 10 项功能自动剧场使用）
  const renderTrailTick = useCallback(() => {
    const canvas = trailCanvasRef.current;
    const ctx = canvas?.getContext('2d');
    const pts = trailPointsRef.current;
    const now = performance.now();

    if (canvas && ctx) {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const needW = Math.round(window.innerWidth * dpr);
      const needH = Math.round(window.innerHeight * dpr);
      if (canvas.width !== needW || canvas.height !== needH) {
        canvas.width = needW;
        canvas.height = needH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);

      while (pts.length && now - pts[0].t > 380) pts.shift();
      for (let i = 1; i < pts.length; i++) {
        const p0 = pts[i - 1];
        const p1 = pts[i];
        const age = 1 - (now - p1.t) / 380;
        const alpha = Math.max(0, age * age * 0.68);
        ctx.beginPath();
        ctx.moveTo(p0.x, p0.y);
        ctx.lineTo(p1.x, p1.y);
        const grad = ctx.createLinearGradient(p0.x, p0.y, p1.x, p1.y);
        grad.addColorStop(0, `rgba(116, 184, 255, ${alpha})`);
        grad.addColorStop(1, `rgba(246, 188, 102, ${alpha})`);
        ctx.strokeStyle = grad;
        ctx.lineWidth = 2.2 + age * 3.8;
        ctx.lineCap = 'round';
        ctx.stroke();
      }
    }

    if (trailActiveRef.current || pts.length > 0) {
      trailRafRef.current = requestAnimationFrame(renderTrailTick);
    } else {
      trailRafRef.current = 0;
    }
  }, []);

  const handleChoreoPointer = useCallback(
    (frame: ChoreoPointerFrame) => {
      const el = pointerElRef.current;
      if (el) {
        el.style.opacity = frame.visible ? '1' : '0';
        el.style.transform = `translate3d(${(frame.x - 4).toFixed(1)}px, ${(frame.y - 4).toFixed(1)}px, 0)`;
      }
      trailActiveRef.current = frame.visible;
      if (frame.visible) {
        trailPointsRef.current.push({ x: frame.x, y: frame.y, t: performance.now() });
        if (!trailRafRef.current) {
          trailRafRef.current = requestAnimationFrame(renderTrailTick);
        }
      }
      if (frame.ripple && pointerLayerRef.current) {
        const rip = document.createElement('div');
        rip.className = 'ai-ripple';
        rip.style.left = `${frame.x}px`;
        rip.style.top = `${frame.y}px`;
        pointerLayerRef.current.appendChild(rip);
        window.setTimeout(() => rip.remove(), 540);
      }
    },
    [renderTrailTick]
  );

  // 切入指定节点的统一切换函数（自动执行打断、重置阻尼、清理残留状态）
  const goToNode = useCallback(
    (targetIdx: number, opts?: { skipMelt?: boolean }) => {
      const clamped = Math.max(0, Math.min(DEMO_NODES.length - 1, targetIdx));
      const fromNode = DEMO_NODES[nodeIdxRef.current];
      const toNode = DEMO_NODES[clamped];

      // 立刻中止可能进行中的 10 项自动演播或融冰计时器
      if (meltTimerRef.current !== null) {
        window.clearTimeout(meltTimerRef.current);
        meltTimerRef.current = null;
      }
      if (choreoAbortRef.current) {
        choreoAbortRef.current.abort();
        choreoAbortRef.current = null;
      }
      setMelting(false);
      setPaused(false);
      trailActiveRef.current = false;
      if (pointerElRef.current) pointerElRef.current.style.opacity = '0';

      // 从 AI 实机退镜时采集真软件成片
      if (fromNode?.id === 'live_ai' && toNode.id !== 'opening' && toNode.id !== 'choreo_10') {
        snapshotLivePortrait();
      }

      // 每次切幕强制清空滚轮累积量；进入换人待命态时适当加长冷却，防顺手滑过
      const now = performance.now();
      wheelStateRef.current.accum = 0;
      wheelStateRef.current.dir = 0;
      wheelStateRef.current.cooldownUntil =
        now + (toNode.isHandoff ? SWITCH_COOLDOWN_HANDOFF_MS : SWITCH_COOLDOWN_NORMAL_MS);

      // 特殊运镜：序幕 -> 10 项功能，播放 03_melt.mp4 融冰露出真工作台
      if (fromNode?.id === 'opening' && toNode.id === 'choreo_10' && !opts?.skipMelt) {
        setMelting(true);
        const vMelt = vidMeltRef.current;
        if (vMelt) {
          try {
            vMelt.currentTime = 0;
          } catch {}
          vMelt.play().catch(() => {});
        }
        void demoAudio.playBed('melt', { fadeInSec: 0.16, fadeOutPrevSec: 0.45 });
        meltTimerRef.current = window.setTimeout(() => {
          meltTimerRef.current = null;
          setMelting(false);
          demoAudio.stopBeds(0.8);
          setNodeIdx(clamped);
        }, 2300);
        return;
      }

      setNodeIdx(clamped);
    },
    [snapshotLivePortrait]
  );

  const stepNext = useCallback(() => {
    // 若正在融冰中再向下滚，直接结束融冰进入 10 项演播
    if (meltingRef.current) {
      goToNode(1, { skipMelt: true });
      return;
    }
    const cur = nodeIdxRef.current;
    if (cur < DEMO_NODES.length - 1) {
      goToNode(cur + 1);
    }
  }, [goToNode]);

  const stepPrev = useCallback(() => {
    if (meltingRef.current) {
      goToNode(0, { skipMelt: true });
      return;
    }
    const cur = nodeIdxRef.current;
    if (cur > 0) {
      goToNode(cur - 1, { skipMelt: true });
    }
  }, [goToNode]);

  // 退出到完整真软件（按 Esc，随时回应老师现场提问）
  const exitToRealWorkbench = useCallback(() => {
    if (meltTimerRef.current !== null) {
      window.clearTimeout(meltTimerRef.current);
      meltTimerRef.current = null;
    }
    choreoAbortRef.current?.abort();
    choreoAbortRef.current = null;
    demoAudio.stopBeds(0.35);

    const st = usePrismStore.getState();
    st.setAiActiveSliderKey(null);
    st.setLeftDrawer('none');
    st.setIslandPanel('idle');
    st.setParamsCollapsed(false);
    st.setDemoNodeId(null);

    // 若画布还没导入照片，自动兜底载入海滨待修原图，切出即用
    if (!st.activeAssetId) {
      void loadDemoImageAsset(
        DEMO_CONTENT.showcase.beachRawAsset,
        '海滨人像_待修原图.jpg',
        'demo_beach_raw'
      ).then((asset) => {
        if (asset) usePrismStore.getState().loadProjectAssets([asset], asset.id);
      });
    }

    onExitToWorkbench();
  }, [onExitToWorkbench]);

  // 监测 AI 实机环节「落实」按钮点击：点完立即解锁普通滚轮推进至退镜分工
  useEffect(() => {
    if (currentId !== 'live_ai') return;
    if (aiCommitSeq > liveAiBaselineCommitRef.current && !liveAiUnlockedRef.current) {
      setLiveAiUnlocked(true);
      snapshotLivePortrait();
      showToast('已落实修改：可继续查看细节，向下滚轮进入团队分工');
    }
  }, [aiCommitSeq, currentId, showToast, snapshotLivePortrait]);

  // 各节点生命周期调度（视频、音轨、10 项演播启动、海滨原图加载）
  useEffect(() => {
    const vOpen = vidOpeningRef.current;
    const vIdle = vidIdleRef.current;
    const vMelt = vidMeltRef.current;
    const vBg = vidBgRef.current;

    const pauseReset = (v: HTMLVideoElement | null) => {
      if (!v) return;
      v.pause();
      try {
        v.currentTime = 0;
      } catch {}
    };

    if (currentId === 'opening') {
      openingDoneRef.current = false;
      setOpeningCrossfaded(false);
      pauseReset(vMelt);
      pauseReset(vBg);
      pauseReset(vIdle);
      if (vOpen) {
        try {
          vOpen.currentTime = 0;
        } catch {}
        vOpen.play().catch(() => {});
      }
      void demoAudio.playBed('opening', { fadeInSec: 0.05, fadeOutPrevSec: 0.15 });
      return;
    }

    pauseReset(vOpen);
    pauseReset(vIdle);
    pauseReset(vMelt);

    if (currentId === 'choreo_10') {
      pauseReset(vBg);
      demoAudio.stopBeds(0.45);
      setFeatureStepIdx(0);
      setActiveFeature(DEMO_CONTENT.showcase.features[0]);
      setPaused(false);

      const ctrl = new AbortController();
      choreoAbortRef.current = ctrl;

      void runAutoFeatureShowcase({
        signal: ctrl.signal,
        isPaused: () => pausedRef.current,
        onStepChange: (idx, feat) => {
          if (ctrl.signal.aborted) return;
          setFeatureStepIdx(idx);
          setActiveFeature(feat);
        },
        onPointerFrame: handleChoreoPointer
      }).then((completedNormally) => {
        if (completedNormally && !ctrl.signal.aborted && nodeIdxRef.current === 1) {
          goToNode(2, { skipMelt: true });
        }
      });

      return () => {
        ctrl.abort();
        if (choreoAbortRef.current === ctrl) choreoAbortRef.current = null;
      };
    }

    if (currentId === 'live_ai') {
      pauseReset(vBg);
      demoAudio.stopBeds(0.25);
      liveAiBaselineCommitRef.current = usePrismStore.getState().aiCommitSeq;
      setLiveAiUnlocked(false);

      let cancelled = false;
      void loadDemoImageAsset(
        DEMO_CONTENT.showcase.beachRawAsset,
        '海滨人像_待修原图.jpg',
        'demo_beach_raw'
      ).then((beach) => {
        if (cancelled || !beach) return;
        const st = usePrismStore.getState();
        st.loadProjectAssets([beach], beach.id);
        st.setParamsCollapsed(false);
        st.setLeftDrawer('none');
        st.setIslandPanel('idle');
        st.setViewMode('result');
        st.setRightTab('basic');
      });

      return () => {
        cancelled = true;
      };
    }

    // 后半段空间镜头（退镜分工 / 个人平时实验汇报 / 换人待命 / 终幕）：流动云海全屏常驻
    demoAudio.stopBeds(0.45);
    if (vBg && vBg.paused) {
      vBg.play().catch(() => {});
    }
    return undefined;
  }, [currentId, goToNode, handleChoreoPointer]);

  // 序幕开屏视频自动无缝衔接至待机循环背景
  useEffect(() => {
    if (currentId !== 'opening') return;
    let raf = 0;
    const tick = () => {
      const vOpen = vidOpeningRef.current;
      const vIdle = vidIdleRef.current;
      if (vOpen && vIdle && vOpen.duration && isFinite(vOpen.duration)) {
        const rem = vOpen.duration - vOpen.currentTime;
        if (!openingDoneRef.current && rem <= 0.45) {
          openingDoneRef.current = true;
          setOpeningCrossfaded(true);
          try {
            vIdle.currentTime = 0;
          } catch {}
          vIdle.play().catch(() => {});
          void demoAudio.playBed('idle', { fadeInSec: 1.4, fadeOutPrevSec: 0.85 });
        }
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [currentId]);

  // 全局滚轮阻尼状态机（彻底接管全片节奏，彻底禁左键切幕）
  useEffect(() => {
    const onWheel = (e: WheelEvent) => {
      const node = DEMO_NODES[nodeIdxRef.current];
      if (!node) return;

      // 在「AI 实机环节」未点击「落实」前，不按 Shift 时把滚轮 100% 留给画布原生缩放
      if (node.id === 'live_ai' && !liveAiUnlockedRef.current && !e.shiftKey) {
        return;
      }

      // 忽略极微小的漂移噪点
      if (Math.abs(e.deltaY) < 2) return;

      e.preventDefault();
      e.stopPropagation();

      const now = performance.now();
      const ws = wheelStateRef.current;
      if (now < ws.cooldownUntil) {
        ws.accum = 0;
        return;
      }

      const dir = e.deltaY > 0 ? 1 : -1;
      if (dir !== ws.dir || now - ws.lastTs > WHEEL_IDLE_RESET_MS) {
        ws.accum = 0;
        ws.dir = dir;
      }
      ws.lastTs = now;
      ws.accum += Math.abs(e.deltaY);

      const threshold =
        node.isHandoff && dir > 0 ? WHEEL_THRESHOLD_HANDOFF : WHEEL_THRESHOLD_NORMAL;

      if (ws.accum >= threshold) {
        ws.accum = 0;
        if (dir > 0) stepNext();
        else stepPrev();
      }
    };

    window.addEventListener('wheel', onWheel, { passive: false, capture: true });
    return () => window.removeEventListener('wheel', onWheel, true);
  }, [stepNext, stepPrev]);

  // 全局兜底快捷键（1-9 / 0 跳节点、←/→、Space 原地暂停、M 静音、Esc 秒返真软件）
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA') return;

      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        exitToRealWorkbench();
        return;
      }

      if (e.key === 'F8') {
        e.preventDefault();
        e.stopPropagation();
        exitToRealWorkbench();
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        e.stopPropagation();
        toggleAudioMuted();
        return;
      }

      if (e.code === 'Space') {
        const id = DEMO_NODES[nodeIdxRef.current]?.id;
        if (
          id === 'choreo_10' ||
          id === 'member_1' ||
          id === 'member_2' ||
          id === 'member_3'
        ) {
          e.preventDefault();
          e.stopPropagation();
          setPaused((prev) => !prev);
          return;
        }
        if (id === 'opening') {
          e.preventDefault();
          e.stopPropagation();
          stepNext();
          return;
        }
      }

      if (e.key === 'ArrowRight' || e.key === 'PageDown') {
        e.preventDefault();
        e.stopPropagation();
        stepNext();
        return;
      }

      if (e.key === 'ArrowLeft' || e.key === 'PageUp') {
        e.preventDefault();
        e.stopPropagation();
        stepPrev();
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey && /^[0-9]$/.test(e.key)) {
        const targetIdx = e.key === '0' ? 9 : Number(e.key) - 1;
        if (targetIdx >= 0 && targetIdx < DEMO_NODES.length) {
          e.preventDefault();
          e.stopPropagation();
          goToNode(targetIdx, { skipMelt: true });
        }
      }
    };

    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [exitToRealWorkbench, goToNode, stepNext, stepPrev, toggleAudioMuted]);

  const showFullscreenBackdrop = !currentNode.usesLiveWorkbench || melting;
  const showOpeningLayer = currentId === 'opening' || melting;
  const showCloudLoop = !currentNode.usesLiveWorkbench && currentId !== 'opening';

  const currentMember = currentNode.memberId
    ? DEMO_CONTENT.members.find((m) => m.id === currentNode.memberId) ?? DEMO_CONTENT.members[0]
    : DEMO_CONTENT.members[0];

  const memberNamesJoined = DEMO_CONTENT.members.map((m) => m.name).join('  ·  ');

  return (
    <div
      className={`demo-stage-root ${showFullscreenBackdrop ? 'opaque-stage' : 'passthrough-stage'}`}
      onContextMenu={(e) => {
        if (showFullscreenBackdrop) {
          e.preventDefault();
        }
      }}
    >
      {/* ① 全屏空间视频底板（常驻 DOM 不反复拆装，杜绝视频重载抢占图片带宽） */}
      <div
        className="demo-backdrop-stack"
        style={{
          opacity: showFullscreenBackdrop ? 1 : 0,
          visibility: showFullscreenBackdrop ? 'visible' : 'hidden'
        }}
      >
        <img
          src="./assets/bg_workspace.jpg"
          alt=""
          className="demo-stage-video"
          style={{ zIndex: 1, opacity: 1 }}
        />
        <video
          ref={vidBgRef}
          className="demo-stage-video"
          style={{ zIndex: 2, opacity: showCloudLoop ? 1 : 0 }}
          muted
          loop
          playsInline
          preload="metadata"
          src="./media/04_bg_loop.mp4"
        />
        <video
          ref={vidIdleRef}
          className="demo-stage-video"
          style={{ zIndex: 3, opacity: showOpeningLayer && !melting ? 1 : 0 }}
          muted
          loop
          playsInline
          preload="metadata"
          src="./media/02_home_idle.mp4"
        />
        <video
          ref={vidOpeningRef}
          className="demo-stage-video"
          style={{
            zIndex: 4,
            opacity: showOpeningLayer && !openingCrossfaded && !melting ? 1 : 0
          }}
          muted
          playsInline
          preload="auto"
          src="./media/01_opening.mp4"
        />
        <video
          ref={vidMeltRef}
          className="demo-stage-video"
          style={{ zIndex: 5, opacity: melting ? 1 : 0 }}
          muted
          playsInline
          preload="metadata"
          src="./media/03_melt.mp4"
        />
      </div>

      {/* ② 序幕 · 丝绸入境：底部轻浮课题名与三人真名 */}
      <AnimatePresence>
        {currentId === 'opening' && !melting && (
          <motion.div
            key="opening-overlay"
            className="demo-opening-overlay"
            initial={{ opacity: 0, y: 24 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 18, filter: 'blur(6px)' }}
            transition={{ type: 'spring', bounce: 0, duration: 0.78 }}
          >
            <div className="demo-opening-course">{DEMO_CONTENT.project.course}</div>
            <div className="demo-opening-task">{DEMO_CONTENT.project.taskLabel}</div>
            <div className="demo-opening-names">{memberNamesJoined}</div>
            <div className="demo-opening-scroll-cue">
              <span className="demo-scroll-wheel-icon" />
              <span>向下滚动鼠标滚轮，融冰进入真软件工作台</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ③ 一(1) · 10 项功能连续剧场 HUD（顶部 10 颗微光点 + 发光星芒虚拟光标） */}
      <AnimatePresence>
        {currentId === 'choreo_10' && !melting && (
          <motion.div
            key="choreo-hud"
            className={`demo-choreo-hud ${islandPanel === 'export' ? 'below-expanded-island' : ''}`}
            initial={{ opacity: 0, y: -12 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.36, ease: [0.22, 1, 0.36, 1] }}
          >
            <div className="demo-choreo-pill">
              <div className="demo-choreo-dots">
                {DEMO_CONTENT.showcase.features.map((f, idx) => (
                  <span
                    key={f.key}
                    className={`demo-choreo-dot ${
                      idx < featureStepIdx ? 'done' : idx === featureStepIdx ? 'active' : ''
                    }`}
                    title={f.title}
                  />
                ))}
              </div>
              <span className="demo-choreo-sep" />
              <span className="demo-choreo-title">
                {activeFeature.index}/10 · {activeFeature.title}
              </span>
              {paused && <span className="demo-pause-badge">已定格 · Space 继续</span>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 发光星芒虚拟光标与流光拖尾画布（仅在 10 项演播时显示，永不拦截点击） */}
      <div ref={pointerLayerRef} className="demo-choreo-pointer-layer">
        <canvas ref={trailCanvasRef} className="demo-choreo-trail-canvas" />
        <div ref={pointerElRef} className="demo-choreo-pointer">
          <svg width="24" height="24" viewBox="0 0 28 28">
            <defs>
              <linearGradient id="demoStarPtrGrad" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stopColor="#e6f5ff" />
                <stop offset="52%" stopColor="#7bc4ff" />
                <stop offset="100%" stopColor="#4f92ff" />
              </linearGradient>
            </defs>
            <path
              d="M5 3.5 L22.5 11.2 L14.6 14.3 L11.5 22.2 Z"
              fill="url(#demoStarPtrGrad)"
              stroke="#ffffff"
              strokeWidth="1.6"
              strokeLinejoin="round"
            />
          </svg>
        </div>
      </div>

      {/* ④ 一(2) · 端侧 AI 语音高潮轻量状态条（居中悬于灵动岛下方，不遮画布底部视图条） */}
      <AnimatePresence>
        {currentId === 'live_ai' && (
          <motion.div
            key="live-ai-pill"
            className={`demo-liveai-cue-wrap ${islandPanel !== 'idle' ? 'below-expanded-island' : ''}`}
            initial={{ opacity: 0, y: -10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -8 }}
            transition={{ duration: 0.34 }}
          >
            <div className="demo-liveai-cue">
              <span className={`demo-liveai-dot ${liveAiUnlocked ? 'unlocked' : ''}`} />
              <span>
                {liveAiUnlocked
                  ? '已落实精修 · 向下滚轮进入团队分工'
                  : '实机操作态 · 按住侧键说话（F9 本地兜底）· 滚轮缩放已锁，点「落实」或 Shift+滚轮进入分工'}
              </span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ⑤ 后半段统一顶部墨玉灵动岛页眉（退镜分工 / 课程汇报 / 换人待命 / 终幕） */}
      <AnimatePresence>
        {showCloudLoop && (
          <motion.div
            key="spatial-island"
            className="demo-spatial-island-wrap"
            initial={{ opacity: 0, y: -14, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -10, scale: 0.96 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.45 }}
          >
            <div className="demo-spatial-island">
              <span className="demo-spatial-orb" />
              <span className="demo-spatial-island-text">{currentNode.islandLabel}</span>
              {paused &&
                (currentId === 'member_1' ||
                  currentId === 'member_2' ||
                  currentId === 'member_3') && (
                  <span className="demo-pause-badge">已定格</span>
                )}
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* ⑥ 后半段主体空间页面切换 */}
      <AnimatePresence mode="wait">
        {currentId === 'credits' && (
          <motion.div
            key="view-credits"
            className="demo-spatial-layer"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.34 }}
          >
            <DemoCreditsView portraitSrc={portraitSrc} />
          </motion.div>
        )}

        {(currentId === 'member_1' ||
          currentId === 'handoff_2' ||
          currentId === 'member_2' ||
          currentId === 'handoff_3' ||
          currentId === 'member_3') && (
          <motion.div
            key={`view-river-${currentId}`}
            className="demo-spatial-layer"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.3 }}
          >
            <DemoCourseRiver
              mode={currentNode.isHandoff ? 'handoff' : 'member'}
              member={currentMember}
              paused={paused}
            />
          </motion.div>
        )}

        {currentId === 'finale' && (
          <motion.div
            key="view-finale"
            className="demo-spatial-layer demo-finale-shell"
            initial={{ opacity: 0, scale: 0.96 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.72 }}
          >
            <div className="demo-finale-photo-frame">
              <img src={portraitSrc} alt="海滨人像高清成片" className="demo-finale-photo" />
            </div>
            <motion.div
              className="demo-finale-quote"
              initial={{ opacity: 0, y: 16 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.2, duration: 0.56 }}
            >
              {DEMO_CONTENT.project.closingQuote}
            </motion.div>
            <motion.div
              className="demo-finale-sub"
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: 0.34, duration: 0.5 }}
            >
              <span>{DEMO_CONTENT.project.name}</span>
              <span className="demo-soft-dot" />
              <span>{memberNamesJoined}</span>
              <span className="demo-soft-dot" />
              <span>按 Esc 随时切回真软件自由体验</span>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 右下角隐形排练提示（平时完全透明，仅鼠标移至右下角轻显） */}
      <div
        className="demo-hud-hint"
        title="滚轮推进/回退 · Space 暂停 · 1-9/0 跳幕 · F9 AI 兜底 · M 静音 · Esc 回真软件"
      >
        <span>
          {nodeIdx + 1}/{DEMO_NODES.length} · {currentNode.title}
        </span>
        <span>
          {cvReady ? 'CV✓' : 'CV…'} {sidecarStatus === 'ready' ? 'CUDA✓' : 'CUDA…'}
        </span>
        {audioMuted && <span style={{ color: '#fca5a5' }}>静音</span>}
      </div>
    </div>
  );
};
