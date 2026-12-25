import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import { MotionConfig } from 'motion/react';
import { decodeIlabProject } from '@shared/ilabCodec';
import type { SidecarStatus } from '@shared/types';
import { usePrismStore } from './store/prismStore';
import { BackgroundStage, type BackgroundStageHandle } from './components/BackgroundStage';
import { TopBar } from './components/TopBar';
import { HomeOverlay } from './components/HomeOverlay';
import { DynamicIsland } from './components/DynamicIsland';
import { LeftToolRail } from './components/LeftToolRail';
import { CanvasViewport } from './components/CanvasViewport';
import { RightParamsPanel } from './components/RightParamsPanel';
import { SpotlightModal } from './components/SpotlightModal';
import { AiChoreographyOverlay } from './components/AiChoreographyOverlay';
import { VoiceHaloOverlay } from './components/VoiceHaloOverlay';
import { ClosingCreditsBar } from './components/ClosingCreditsBar';
import { DemoStage } from './demo/DemoStage';
import { demoAudio } from './demo/demoAudio';
import { decodeBytesToAsset, ensureFullRgba, restoreAssetFromIlab } from './engine/imageUtils';
import { installMcpRendererBridge } from './engine/mcpRendererBridge';
import { scheduleCleanupScan } from './engine/cleanupRecognition';
import { workerClient } from './engine/workerClient';
import { installGlobalTactileFeedback } from './utils/motionPhysics';

const INITIAL_DEMO_BOOT =
  typeof window !== 'undefined' &&
  new URLSearchParams(window.location.search).get('demo') === '1';

export const App: React.FC = () => {
  const stageRef = useRef<BackgroundStageHandle | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const [homeUiVis, setHomeUiVis] = useState<'hidden' | 'visible' | 'exiting'>('hidden');
  const [wsVisible, setWsVisible] = useState(INITIAL_DEMO_BOOT);
  const [isDraggingFiles, setIsDraggingFiles] = useState(false);

  const appStage = usePrismStore((s) => s.appStage);
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const renderQuality = usePrismStore((s) => s.renderQuality);
  const cvReady = usePrismStore((s) => s.cvReady);
  const previewScale = usePrismStore((s) => s.previewScale);
  const maskVersion = usePrismStore((s) => s.maskVersion);
  const toast = usePrismStore((s) => s.toast);
  const aiBranch = usePrismStore((s) => s.aiBranch);
  const audioMuted = usePrismStore((s) => s.audioMuted);
  const demoOverlayActive = usePrismStore((s) => s.demoOverlayActive);
  const demoNodeId = usePrismStore((s) => s.demoNodeId);
  const closingCreditsVisible = usePrismStore((s) => s.closingCreditsVisible);

  const addAssets = usePrismStore((s) => s.addAssets);
  const loadProjectAssets = usePrismStore((s) => s.loadProjectAssets);
  const setRenderedOutput = usePrismStore((s) => s.setRenderedOutput);
  const setIsRendering = usePrismStore((s) => s.setIsRendering);
  const setCvReady = usePrismStore((s) => s.setCvReady);
  const setSidecarInfo = usePrismStore((s) => s.setSidecarInfo);
  const setSpotlightOpen = usePrismStore((s) => s.setSpotlightOpen);
  const setIslandPanel = usePrismStore((s) => s.setIslandPanel);
  const setLeftDrawer = usePrismStore((s) => s.setLeftDrawer);
  const setParamsCollapsed = usePrismStore((s) => s.setParamsCollapsed);
  const setViewMode = usePrismStore((s) => s.setViewMode);
  const toggleAudioMuted = usePrismStore((s) => s.toggleAudioMuted);
  const setDemoOverlayActive = usePrismStore((s) => s.setDemoOverlayActive);
  const setClosingCreditsVisible = usePrismStore((s) => s.setClosingCreditsVisible);
  const interruptAiChoreography = usePrismStore((s) => s.interruptAiChoreography);
  const undo = usePrismStore((s) => s.undo);
  const redo = usePrismStore((s) => s.redo);
  const showToast = usePrismStore((s) => s.showToast);

  // 启动即同步启用 --demo 单窗演示层，并保持 demoAudio 静音状态一致
  useEffect(() => {
    if (INITIAL_DEMO_BOOT) {
      setDemoOverlayActive(true);
    }
  }, [setDemoOverlayActive]);

  useEffect(() => {
    demoAudio.setMuted(audioMuted);
  }, [audioMuted]);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;

  // 安装全局 Apple 液态玻璃按压下沉 + 背板联动受光反馈引擎
  useEffect(() => installGlobalTactileFeedback(), []);

  // 注册 Worker 预览回调、OpenCV 就绪/异常降级提示及内置 MCP 桥接
  useEffect(() => {
    let cvWarned = false;
    workerClient.setPreviewHandler((res) => {
      setRenderedOutput(
        { width: res.width, height: res.height, rgba: res.rgba },
        res.histogram,
        res.computedThreshold,
        res.telemetry
      );
    });
    workerClient.setPreviewErrorHandler((errMsg) => {
      setIsRendering(false);
      showToast(`画面计算出错：${errMsg}`);
    });
    const offCv = workerClient.onCvReady((ok, err) => {
      setCvReady(ok);
      if (!ok && err && !cvWarned) {
        cvWarned = true;
        showToast('高级视觉引擎加载受限，已自动启用轻量兼容模式');
      }
    });
    const offMcp = installMcpRendererBridge();
    return () => {
      offCv();
      offMcp();
    };
  }, []);

  // 本地智能引擎（sidecar）状态订阅：首次拉取 + 后续推送
  useEffect(() => {
    const api = (window as any).prismAPI;
    if (!api) return;

    let disposed = false;
    const pullStatus = async () => {
      try {
        const res = await api.sidecarStatus?.();
        if (disposed || !res) return;
        setSidecarInfo({
          status: res.status as SidecarStatus,
          message: res.message,
          slots: res.slots
        });
      } catch {
        // 引擎不可用时保持默认提示，不打断主流程
      }
    };

    pullStatus();
    const off = api.onSidecarStatusChange?.((status: SidecarStatus) => {
      setSidecarInfo({ status });
      pullStatus();
    });
    return () => {
      disposed = true;
      if (typeof off === 'function') off();
    };
  }, [setSidecarInfo]);

  // 核心驱动：只要当前照片、图层参数、蒙版/补丁、清晰度档位或 OpenCV 就绪状态变化，立刻派发后台计算
  useEffect(() => {
    if (!activeAsset) {
      setRenderedOutput(null, null);
      return;
    }

    let cancelled = false;
    (async () => {
      setIsRendering(true);
      const useFull = renderQuality === 'full';
      const srcRgba = useFull ? await ensureFullRgba(activeAsset) : activeAsset.previewRgba;
      const srcW = useFull ? activeAsset.width : activeAsset.previewWidth;
      const srcH = useFull ? activeAsset.height : activeAsset.previewHeight;
      if (cancelled) return;

      const overlayBuffers: Record<string, { width: number; height: number; rgba: Uint8ClampedArray }> = {};
      for (const l of activeAsset.layers) {
        if (l.category === 'merge' && l.params.overlayAssetId) {
          const ov = assets[l.params.overlayAssetId];
          if (ov) {
            const ovRgba = useFull ? await ensureFullRgba(ov) : ov.previewRgba;
            overlayBuffers[ov.id] = {
              width: useFull ? ov.width : ov.previewWidth,
              height: useFull ? ov.height : ov.previewHeight,
              rgba: ovRgba
            };
          }
        }
      }
      if (cancelled) return;

      const selectedLayer = activeAsset.layers.find((l) => l.id === activeAsset.selectedLayerId);
      const activeGeometryLayerId =
        selectedLayer?.category === 'geometry' ? selectedLayer.id : null;

      workerClient.requestPreview({
        baseKey: `${activeAsset.id}_${useFull ? 'full' : 'prev'}`,
        width: srcW,
        height: srcH,
        rgba: srcRgba,
        layers: activeAsset.layers,
        activeGeometryLayerId,
        qualityTag: useFull ? 'full' : 'preview',
        previewScale: useFull ? 1.0 : previewScale,
        maskBuffers: activeAsset.masks,
        patchBuffers: activeAsset.patches,
        overlayBuffers
      });
    })();

    return () => {
      cancelled = true;
    };
  }, [
    activeAssetId,
    activeAsset?.layers,
    activeAsset?.selectedLayerId,
    activeAsset?.masks,
    activeAsset?.patches,
    previewScale,
    maskVersion,
    renderQuality,
    cvReady
  ]);

  // 统一导入图片或 .ilab 工程文件
  const ingestFiles = useCallback(
    async (files: FileList | File[]) => {
      const arr = Array.from(files);
      if (arr.length === 0) return;

      const ilabFile = arr.find((f) => f.name.toLowerCase().endsWith('.ilab'));
      if (ilabFile) {
        try {
          const bytes = new Uint8Array(await ilabFile.arrayBuffer());
          const decoded = await decodeIlabProject(bytes);
          const rebuilt = [];
          for (const item of decoded.assets) {
            const asset = await restoreAssetFromIlab(
              item,
              decoded.binaries,
              decoded.maskBinaries,
              decoded.patchBinaries
            );
            if (asset) rebuilt.push(asset);
          }
          if (rebuilt.length > 0) {
            loadProjectAssets(rebuilt, decoded.manifest.activeAssetId);
            showToast(`已打开工程（共 ${rebuilt.length} 张素材）`);
            if (!wsVisible) stageRef.current?.triggerEnterWorkspace();
          }
        } catch (e) {
          showToast((e as Error).message);
        }
        return;
      }

      const imageFiles = arr.filter((f) => f.type.startsWith('image/'));
      if (imageFiles.length === 0) {
        showToast('仅支持导入常见图片或 .ilab 工程文件');
        return;
      }

      const loaded = [];
      for (const f of imageFiles) {
        try {
          const bytes = new Uint8Array(await f.arrayBuffer());
          const asset = await decodeBytesToAsset(bytes, f.name || '剪贴板图像.png', f.type || 'image/png');
          loaded.push(asset);
        } catch {
          // ignore unreadable file
        }
      }
      if (loaded.length > 0) {
        addAssets(loaded, true);
        for (const item of loaded) void scheduleCleanupScan(item);
        showToast(loaded.length > 1 ? `已导入 ${loaded.length} 张照片` : `已导入：${loaded[0].name}`);
        if (!wsVisible) stageRef.current?.triggerEnterWorkspace();
      }
    },
    [wsVisible]
  );

  // 全局快捷键、开场温柔唤出首页、AI 演出打断与 Ctrl+V 粘贴
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      const typing = document.activeElement?.tagName === 'INPUT';

      // F8 或 Ctrl+Shift+D：随时重新唤起/重置单窗全链路演示层（方便排练与复演）
      if ((!demoOverlayActive && e.key === 'F8') || (mod && e.shiftKey && e.key.toLowerCase() === 'd')) {
        e.preventDefault();
        setClosingCreditsVisible(false);
        stageRef.current?.enterSilentWorkspace();
        setDemoOverlayActive(true);
        return;
      }

      if (demoOverlayActive && demoNodeId !== 'live_ai') return;

      // F10：实机第 4 拍一键纯净收尾（折叠右侧参数台 + 单图纯净态 + 底部诗意落款条）
      if (e.key === 'F10') {
        e.preventDefault();
        const next = !closingCreditsVisible;
        if (next) {
          setParamsCollapsed(true);
          setLeftDrawer('none');
          setSpotlightOpen(false);
          setViewMode('result');
          setIslandPanel('idle');
        }
        setClosingCreditsVisible(next);
        return;
      }

      // M：全局防尴尬一键静音兜底
      if (!typing && !mod && !e.altKey && e.key.toLowerCase() === 'm') {
        e.preventDefault();
        toggleAudioMuted();
        showToast(usePrismStore.getState().audioMuted ? '已一键静音' : '已恢复声音');
        return;
      }

      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        if (wsVisible) setSpotlightOpen(true);
      } else if (mod && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (wsVisible) setIslandPanel('export');
      } else if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        undo();
      } else if (mod && (e.key.toLowerCase() === 'y' || (e.shiftKey && e.key.toLowerCase() === 'z'))) {
        e.preventDefault();
        redo();
      } else if (e.key === 'Escape') {
        if (aiBranch?.running) {
          interruptAiChoreography();
          showToast('已打断演出并直接落定最终结果');
        } else {
          setSpotlightOpen(false);
          setLeftDrawer('none');
          setIslandPanel(aiBranch ? 'ai_tuning' : 'idle');
        }
      } else if (!typing && (e.code === 'Space' || e.code === 'Enter') && appStage === 'opening') {
        e.preventDefault();
        stageRef.current?.revealHomeEarly();
      }
    };

    const onClickOpening = () => {
      if (appStage === 'opening' && homeUiVis === 'hidden') {
        stageRef.current?.revealHomeEarly();
      }
    };

    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const files: File[] = [];
      for (const it of Array.from(items)) {
        if (it.type.startsWith('image/')) {
          const f = it.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) ingestFiles(files);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('click', onClickOpening);
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('click', onClickOpening);
      window.removeEventListener('paste', onPaste);
    };
  }, [
    wsVisible,
    appStage,
    homeUiVis,
    aiBranch,
    ingestFiles,
    demoOverlayActive,
    demoNodeId,
    closingCreditsVisible,
    setClosingCreditsVisible,
    setDemoOverlayActive,
    setParamsCollapsed,
    setViewMode,
    toggleAudioMuted
  ]);

  // 全窗 AirDrop 式拖放导入监听
  useEffect(() => {
    let depth = 0;
    const isExternalFileDrag = (e: DragEvent) =>
      Array.from(e.dataTransfer?.types || []).includes('Files');

    const onDragEnter = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      depth++;
      setIsDraggingFiles(true);
    };
    const onDragOver = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
    };
    const onDragLeave = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) setIsDraggingFiles(false);
    };
    const onDrop = (e: DragEvent) => {
      if (!isExternalFileDrag(e)) return;
      e.preventDefault();
      depth = 0;
      setIsDraggingFiles(false);
      if (e.dataTransfer?.files?.length) {
        ingestFiles(e.dataTransfer.files);
      }
    };

    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', onDrop);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', onDrop);
    };
  }, [ingestFiles]);

  return (
    <MotionConfig reducedMotion="user">
      {/* 隐藏的多选文件选择器 */}
      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.ilab"
        multiple
        style={{ display: 'none' }}
        onChange={(e) => {
          if (e.target.files?.length) ingestFiles(e.target.files);
          e.target.value = '';
        }}
      />

      {/* 底层四段视频与独立声音交叠引擎（零破坏保留 #003 成果；--demo 时静默直达工作台云海态） */}
      <BackgroundStage
        ref={stageRef}
        silentWorkspaceBoot={INITIAL_DEMO_BOOT}
        onHomeUiVisibilityChange={setHomeUiVis}
        onWorkspaceVisibleChange={setWsVisible}
      />

      {/* 无边框顶部品牌与窗口控件 */}
      <TopBar wsVisible={wsVisible} onReturnHome={() => stageRef.current?.triggerReturnHome()} />

      {/* 顶部墨玉灵动岛（位于窗口拖拽条之上，确保全程可悬停与点击） */}
      <DynamicIsland visible={wsVisible} />

      {/* 首页 UI（4 张轻纱美学卡 + 慢速向下滑落退出） */}
      <HomeOverlay
        visibility={homeUiVis}
        onEnterWorkspace={() => stageRef.current?.triggerEnterWorkspace()}
      />

      {/* 浅雾银蓝工作台（从容缓慢入场） */}
      <div className={`workspace-shell ${wsVisible ? 'visible' : ''}`}>
        <LeftToolRail onPickImages={() => fileInputRef.current?.click()} />
        <CanvasViewport onPickImages={() => fileInputRef.current?.click()} />
        <RightParamsPanel />
      </div>

      {/* 下挂式 Ctrl+K 墨玉快捷搜索浮层 */}
      <SpotlightModal />

      {/* AI 专属发光虚拟光标与拖尾演出层 */}
      <AiChoreographyOverlay />

      {/* 实机鼠标侧键类 Siri 全屏棱镜声波光环与双保险闭环 */}
      <VoiceHaloOverlay />

      {/* 实机第 4 拍终幕落款条（F10 唤出） */}
      <ClosingCreditsBar />

      {/* 单窗滚轮驱动无 PPT 全链路空间演示总控 */}
      {demoOverlayActive && (
        <DemoStage
          onExitToWorkbench={() => {
            setDemoOverlayActive(false);
            stageRef.current?.enterSilentWorkspace();
          }}
        />
      )}

      {/* 全窗拖放吸附提示 */}
      {isDraggingFiles && (
        <div className="drop-overlay">
          <Upload size={34} strokeWidth={1.6} style={{ color: 'var(--accent)' }} />
          <span style={{ fontSize: 16, fontWeight: 500, color: '#1d283a' }}>
            松手即可导入图像或 .ilab 工程
          </span>
        </div>
      )}

      {/* 温和底部轻提示 */}
      {toast && <div className="toast-pill">{toast.text}</div>}
    </MotionConfig>
  );
};
