import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Cloud,
  Download,
  FolderOpen,
  FolderOutput,
  Maximize2,
  Mic,
  RotateCcw,
  Save,
  Send,
  Sparkles,
  Square,
  Sun,
  Wand2,
  X
} from 'lucide-react';
import { motion } from 'motion/react';
import { encodeIlabProject, decodeIlabProject, ILAB_SCHEMA_VERSION } from '@shared/ilabCodec';
import type { AgentStatusEvent, AiDemoPresetKey } from '@shared/types';
import AgentTimeline from './AgentTimeline';
import { usePrismStore } from '../store/prismStore';
import {
  ensureFullRgba,
  restoreAssetFromIlab,
  rgbaToDataUrl,
  rgbaToEncodedBytes,
  serializeAssetsForIlab
} from '../engine/imageUtils';
import { workerClient } from '../engine/workerClient';
import { PrismVoiceRecorder } from '../engine/voiceRecorder';
import { PILL_SPRING, ScalarSpring } from '../utils/motionPhysics';

const FishtailOrb: React.FC<{ active?: boolean; size?: number }> = ({
  active = false,
  size = 26
}) => (
  <div
    style={{
      position: 'relative',
      width: size,
      height: size,
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      flexShrink: 0
    }}
  >
    <span className={`island-orb-glow ${active ? 'active' : ''}`} />
    <svg
      className={`island-orb-svg ${active ? 'active' : ''}`}
      width={size}
      height={size}
      viewBox="0 0 32 32"
    >
      <defs>
        <linearGradient id="prismOrbGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#86baff" />
          <stop offset="52%" stopColor="#f5b864" />
          <stop offset="100%" stopColor="#86baff" stopOpacity="0.18" />
        </linearGradient>
      </defs>
      <path
        d="M16 4 C22.8 4 28 9.2 28 16 C28 21.6 24.1 26.2 19 27.6 C22.2 24.4 23.2 19.6 21.2 15.8 C19.4 12.4 15.4 10.6 11.4 11.4 C12.4 7.1 14 4 16 4 Z"
        fill="url(#prismOrbGrad)"
      />
      <circle
        cx="16"
        cy="16"
        r="11.5"
        fill="none"
        stroke="rgba(255,255,255,0.22)"
        strokeWidth="1.15"
      />
    </svg>
  </div>
);

export const DynamicIsland: React.FC<{ visible?: boolean }> = ({ visible = true }) => {
  const islandPanel = usePrismStore((s) => s.islandPanel);
  const setIslandPanel = usePrismStore((s) => s.setIslandPanel);
  const renderQuality = usePrismStore((s) => s.renderQuality);
  const setRenderQuality = usePrismStore((s) => s.setRenderQuality);
  const cloudMotion = usePrismStore((s) => s.cloudMotion);
  const toggleCloudMotion = usePrismStore((s) => s.toggleCloudMotion);
  const isRendering = usePrismStore((s) => s.isRendering);
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const assetOrder = usePrismStore((s) => s.assetOrder);
  const renderedFrame = usePrismStore((s) => s.renderedFrame);
  const loadProjectAssets = usePrismStore((s) => s.loadProjectAssets);
  const aiBranch = usePrismStore((s) => s.aiBranch);
  const requestAiDemo = usePrismStore((s) => s.requestAiDemo);
  const acceptAiBranch = usePrismStore((s) => s.acceptAiBranch);
  const discardAiBranch = usePrismStore((s) => s.discardAiBranch);
  const interruptAiChoreography = usePrismStore((s) => s.interruptAiChoreography);
  const dshAgent = usePrismStore((s) => s.dshAgent);
  const setDshAgentState = usePrismStore((s) => s.setDshAgentState);
  const agentBlocks = usePrismStore((s) => s.agentBlocks);
  const upsertAgentBlock = usePrismStore((s) => s.upsertAgentBlock);
  const clearAgentBlocks = usePrismStore((s) => s.clearAgentBlocks);
  const showToast = usePrismStore((s) => s.showToast);

  const [hovered, setHovered] = useState(false);
  const hoverTimerRef = useRef<number | null>(null);
  const longPressTimerRef = useRef<number | null>(null);
  const longPressFiredRef = useRef(false);
  const chatRecorderRef = useRef<PrismVoiceRecorder | null>(null);
  const listenRecorderRef = useRef<PrismVoiceRecorder | null>(null);
  const shellRef = useRef<HTMLDivElement | null>(null);
  const idleRowRef = useRef<HTMLDivElement | null>(null);
  const idleCoreRef = useRef<HTMLDivElement | null>(null);
  const panelContentRef = useRef<HTMLDivElement | null>(null);
  const initializedRef = useRef(false);

  // 三路临界阻尼物理弹簧直接驱动壳体真实像素尺寸与纯圆角，杜绝 FLIP scaleX 椭圆畸变与重排卡顿
  const widthSRef = useRef(new ScalarSpring(188, { damping: 1.0, response: 0.34, precision: 0.2 }));
  const heightSRef = useRef(new ScalarSpring(44, { damping: 1.0, response: 0.34, precision: 0.2 }));
  const radiusSRef = useRef(new ScalarSpring(22, { damping: 1.0, response: 0.34, precision: 0.1 }));

  // 导出设置
  const [format, setFormat] = useState<'png' | 'jpg' | 'webp'>('jpg');
  const [quality, setQuality] = useState(92);
  const [estSizeText, setEstSizeText] = useState('~1.2 MB');
  const [exporting, setExporting] = useState(false);
  const [batchProgress, setBatchProgress] = useState<string | null>(null);

  // 聊天与离线语音输入
  const [chatDraft, setChatDraft] = useState('');
  const [chatRecording, setChatRecording] = useState(false);
  const [chatTranscribing, setChatTranscribing] = useState(false);
  const [voiceDraft, setVoiceDraft] = useState('');
  const [voiceActive, setVoiceActive] = useState(false);
  const [voiceTranscribing, setVoiceTranscribing] = useState(false);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;

  useEffect(() => {
    if (islandPanel !== 'export' || !activeAsset) return;
    const pixels = activeAsset.width * activeAsset.height;
    let estBytes = 0;
    if (format === 'png') {
      estBytes = pixels * 1.45;
    } else if (format === 'jpg') {
      estBytes = pixels * (0.09 + (quality / 100) * 0.42);
    } else {
      estBytes = pixels * (0.06 + (quality / 100) * 0.28);
    }
    if (estBytes >= 1024 * 1024) {
      setEstSizeText(`~${(estBytes / (1024 * 1024)).toFixed(1)} MB`);
    } else {
      setEstSizeText(`~${Math.max(12, Math.round(estBytes / 1024))} KB`);
    }
  }, [islandPanel, format, quality, activeAsset]);

  const onEnterHover = () => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => setHovered(true), 65);
  };
  const onLeaveHover = () => {
    if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current);
    hoverTimerRef.current = window.setTimeout(() => setHovered(false), 115);
  };

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) window.clearTimeout(hoverTimerRef.current);
      if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
      chatRecorderRef.current?.cancel();
      listenRecorderRef.current?.cancel();
    };
  }, []);

  // 全局订阅主进程会话事件（覆盖灵动岛 / 鼠标侧键 / Spotlight 全部入口）
  useEffect(() => {
    const api = (window as any).prismAPI;
    if (!api?.onDshAgentStatus) return;
    return api.onDshAgentStatus((ev: AgentStatusEvent) => {
      const store = usePrismStore.getState();
      if (ev.phase === 'starting' || ev.phase === 'thinking' || ev.phase === 'tool_call') {
        store.setDshAgentState({
          running: true,
          detail: ev.detail || '处理中…',
          hasSession: Boolean(ev.sessionId) || store.dshAgent.hasSession
        });
        return;
      }
      if (ev.phase === 'tool_result') {
        store.setDshAgentState({
          running: true,
          detail: ev.detail || store.dshAgent.detail || '处理中…',
          hasSession: Boolean(ev.sessionId) || store.dshAgent.hasSession
        });
        return;
      }
      if (ev.phase === 'block' && ev.block) {
        store.upsertAgentBlock(ev.block);
        return;
      }
      if (ev.phase === 'done') {
        const reply = (ev.text || ev.detail || '已完成').trim();
        const latest = usePrismStore.getState();
        const tail = latest.agentBlocks.slice(-3);
        if (!tail.some((b) => b.kind === 'text' && b.text === reply)) {
          latest.upsertAgentBlock({
            id: `final_${ev.runId}`,
            kind: 'text',
            text: reply,
            status: 'done'
          });
        }
        latest.setDshAgentState({
          running: false,
          detail: '',
          lastReply: reply,
          hasSession: Boolean(ev.sessionId) || latest.dshAgent.hasSession
        });
        return;
      }
      if (ev.phase === 'cancelled') {
        store.setDshAgentState({ running: false, detail: '' });
        showToast('已停止');
        return;
      }
      if (ev.phase === 'error') {
        const errMsg = ev.detail || '执行失败，请重试';
        const latest = usePrismStore.getState();
        latest.upsertAgentBlock({
          id: `err_${ev.runId}_${Date.now()}`,
          kind: 'error',
          text: errMsg,
          status: 'error'
        });
        latest.setDshAgentState({ running: false, detail: '', lastReply: null });
      }
    });
  }, [showToast]);

  // 进入 voice_listen 态时拉起纯原生离线录音器（经本地 SenseVoice ONNX 转写；无麦克风时可直打文字）
  useEffect(() => {
    if (islandPanel !== 'voice_listen') {
      setVoiceActive(false);
      setVoiceTranscribing(false);
      listenRecorderRef.current?.cancel();
      listenRecorderRef.current = null;
      return;
    }
    setVoiceDraft('');
    const rec = new PrismVoiceRecorder();
    listenRecorderRef.current = rec;
    let alive = true;
    rec
      .start()
      .then(() => {
        if (alive) setVoiceActive(true);
      })
      .catch(() => {
        if (alive) {
          setVoiceActive(false);
          listenRecorderRef.current = null;
        }
      });
    return () => {
      alive = false;
      rec.cancel();
    };
  }, [islandPanel]);

  const handleIdleCorePointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0) return;
    longPressFiredRef.current = false;
    if (longPressTimerRef.current) window.clearTimeout(longPressTimerRef.current);
    longPressTimerRef.current = window.setTimeout(() => {
      longPressFiredRef.current = true;
      setHovered(false);
      setIslandPanel('voice_listen');
    }, 400);
  };

  const cancelLongPress = () => {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current);
      longPressTimerRef.current = null;
    }
  };

  const collectOverlayBuffers = async (layers: { category: string; params: Record<string, any> }[]) => {
    const out: Record<string, { width: number; height: number; rgba: Uint8ClampedArray }> = {};
    for (const l of layers) {
      if (l.category === 'merge' && l.params.overlayAssetId) {
        const ov = assets[l.params.overlayAssetId];
        if (ov && !out[ov.id]) {
          const full = await ensureFullRgba(ov);
          out[ov.id] = { width: ov.width, height: ov.height, rgba: full };
        }
      }
    }
    return out;
  };

  const handleExportSingle = async () => {
    if (!activeAsset) {
      showToast('请先拖入一张照片');
      return;
    }
    setExporting(true);
    try {
      const fullRgba = await ensureFullRgba(activeAsset);
      const overlayBuffers = await collectOverlayBuffers(activeAsset.layers);
      const res = await workerClient.renderHighResExport({
        baseKey: `${activeAsset.id}_full`,
        width: activeAsset.width,
        height: activeAsset.height,
        rgba: fullRgba,
        layers: activeAsset.layers,
        maskBuffers: activeAsset.masks,
        patchBuffers: activeAsset.patches,
        overlayBuffers
      });
      const bytes = await rgbaToEncodedBytes(res.rgba, res.width, res.height, format, quality);
      const baseName = activeAsset.name.replace(/\.[^.]+$/, '');
      const defaultName = `${baseName}_prism.${format}`;

      const api = (window as any).prismAPI;
      if (api?.saveBinary) {
        const saved = await api.saveBinary({
          title: '导出处理后的图像',
          defaultName,
          filters: [{ name: `${format.toUpperCase()} 图像`, extensions: [format] }],
          bytes
        });
        if (!saved.canceled) {
          showToast(`已按原图清晰度保存：${defaultName}`);
          setIslandPanel('idle');
        }
      } else {
        const blob = new Blob([bytes.buffer as ArrayBuffer], {
          type: format === 'png' ? 'image/png' : format === 'webp' ? 'image/webp' : 'image/jpeg'
        });
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = defaultName;
        a.click();
        showToast(`已导出：${defaultName}`);
      }
    } catch (e) {
      showToast(`导出失败：${(e as Error).message}`);
    } finally {
      setExporting(false);
    }
  };

  const handleBatchExport = async () => {
    if (assetOrder.length === 0) {
      showToast('素材箱里还没有照片');
      return;
    }
    const api = (window as any).prismAPI;
    if (!api?.selectFolder) {
      showToast('请在桌面应用中使用批量导出');
      return;
    }
    const pick = await api.selectFolder();
    if (pick.canceled || !pick.folderPath) return;

    setExporting(true);
    try {
      for (let i = 0; i < assetOrder.length; i++) {
        setBatchProgress(`${i + 1} / ${assetOrder.length}`);
        const item = assets[assetOrder[i]];
        const fullRgba = await ensureFullRgba(item);
        const overlayBuffers = await collectOverlayBuffers(item.layers);
        const res = await workerClient.renderHighResExport({
          baseKey: `${item.id}_full`,
          width: item.width,
          height: item.height,
          rgba: fullRgba,
          layers: item.layers,
          maskBuffers: item.masks,
          patchBuffers: item.patches,
          overlayBuffers
        });
        const bytes = await rgbaToEncodedBytes(res.rgba, res.width, res.height, format, quality);
        const baseName = item.name.replace(/\.[^.]+$/, '');
        await api.writeFileInDir({
          dir: pick.folderPath,
          fileName: `${baseName}_prism.${format}`,
          bytes
        });
      }
      showToast(`批量导出完成（共 ${assetOrder.length} 张）`);
      await api.openPath(pick.folderPath);
      setIslandPanel('idle');
    } catch (e) {
      showToast(`批量导出出错：${(e as Error).message}`);
    } finally {
      setExporting(false);
      setBatchProgress(null);
    }
  };

  const handleSaveProject = async () => {
    if (assetOrder.length === 0) {
      showToast('还没有可保存的素材');
      return;
    }
    try {
      const { assets: serialized, binaries, maskBinaries, patchBinaries } =
        serializeAssetsForIlab(assets, assetOrder);
      const bytes = await encodeIlabProject({
        manifest: {
          schemaVersion: ILAB_SCHEMA_VERSION,
          app: 'Prism Studio',
          savedAt: new Date().toISOString(),
          activeAssetId
        },
        assets: serialized,
        binaries,
        maskBinaries,
        patchBinaries
      });
      const api = (window as any).prismAPI;
      if (api?.saveBinary) {
        const saved = await api.saveBinary({
          title: '保存 Prism Studio 工程',
          defaultName: 'prism_project.ilab',
          filters: [{ name: 'Prism Studio 工程 (.ilab)', extensions: ['ilab'] }],
          bytes
        });
        if (!saved.canceled) {
          showToast('工程文件已保存（原图、图层与蒙版补丁已完整内嵌）');
          setIslandPanel('idle');
        }
      }
    } catch (e) {
      showToast(`保存工程失败：${(e as Error).message}`);
    }
  };

  const handleOpenProject = async () => {
    const api = (window as any).prismAPI;
    if (!api?.openIlab) return;
    try {
      const res = await api.openIlab();
      if (res.canceled || !res.bytes) return;
      const decoded = await decodeIlabProject(new Uint8Array(res.bytes));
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
        showToast(`已恢复工程（${rebuilt.length} 张素材）`);
      }
    } catch (e) {
      showToast((e as Error).message);
    }
  };

  const triggerPreset = (preset: AiDemoPresetKey, label?: string, customPrompt?: string) => {
    if (!activeAsset) {
      showToast('请先拖入一张照片，再体验智能调参演出');
      return;
    }
    requestAiDemo(preset, label, customPrompt);
  };

  const submitNaturalPrompt = (rawText: string) => {
    const q = rawText.trim();
    if (!q) return;
    if (!activeAsset) {
      showToast('请先拖入一张照片');
      return;
    }
    const api = (window as any).prismAPI;
    if (api?.invokeDshAgent) {
      if (dshAgent.running) {
        showToast('正在处理上一条指令，可点击「停止」后再试');
        return;
      }
      const store = usePrismStore.getState();
      store.upsertAgentBlock({
        id: `user_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'user',
        text: q
      });
      setDshAgentState({
        running: true,
        detail: dshAgent.hasSession ? '正在延续当前对话…' : '正在连接…'
      });
      void api.invokeDshAgent({
        prompt: q,
        assetId: activeAsset.id,
        assetName: activeAsset.name,
        imageSize: `${activeAsset.width}×${activeAsset.height}`
      });
      return;
    }
    // 非桌面环境（纯浏览器预览）保留预设回退
    const preset: AiDemoPresetKey =
      q.includes('胶片') || q.includes('暖') || q.includes('复古')
        ? 'film'
        : q.includes('柔') || q.includes('人') || q.includes('肤')
          ? 'portrait'
          : 'clear';
    triggerPreset(preset, `AI · ${q.slice(0, 8)}`, q);
  };

  const handleToggleChatMic = async () => {
    if (chatTranscribing) return;
    const api = (window as any).prismAPI;
    if (!api?.sidecarTranscribe) {
      showToast('请在桌面客户端中使用离线语音输入');
      return;
    }
    if (chatRecording && chatRecorderRef.current) {
      setChatRecording(false);
      setChatTranscribing(true);
      try {
        const { wavBytes, durationMs } = await chatRecorderRef.current.stop();
        chatRecorderRef.current = null;
        if (durationMs < 200) {
          showToast('录音时间过短，请再说一次');
          return;
        }
        const res = await api.sidecarTranscribe(wavBytes);
        if (!res?.ok) {
          showToast(res?.error || '离线语音识别失败，请直接输入文字');
          return;
        }
        const text = (res.text || '').trim();
        if (!text) {
          showToast('未识别到清晰语音，请再试一次');
          return;
        }
        setChatDraft('');
        submitNaturalPrompt(text);
      } catch (e) {
        showToast((e as Error).message || '语音转写失败');
      } finally {
        setChatTranscribing(false);
      }
      return;
    }
    try {
      const rec = new PrismVoiceRecorder();
      await rec.start();
      chatRecorderRef.current = rec;
      setChatRecording(true);
    } catch (e) {
      showToast((e as Error).message || '未能开启麦克风');
      setChatRecording(false);
    }
  };

  const handleSubmitVoiceListen = async () => {
    if (voiceTranscribing) return;
    const typed = voiceDraft.trim();
    const rec = listenRecorderRef.current;
    if (typed) {
      rec?.cancel();
      listenRecorderRef.current = null;
      setVoiceActive(false);
      setVoiceDraft('');
      setIslandPanel('chat');
      submitNaturalPrompt(typed);
      return;
    }
    if (!rec) {
      showToast('请输入或说出修图指令');
      return;
    }
    const api = (window as any).prismAPI;
    if (!api?.sidecarTranscribe) {
      rec.cancel();
      listenRecorderRef.current = null;
      setVoiceActive(false);
      showToast('请在桌面客户端中使用离线语音输入');
      return;
    }
    setVoiceActive(false);
    setVoiceTranscribing(true);
    try {
      const { wavBytes, durationMs } = await rec.stop();
      listenRecorderRef.current = null;
      if (durationMs < 200) {
        showToast('录音时间过短，请重试');
        setIslandPanel('chat');
        return;
      }
      const res = await api.sidecarTranscribe(wavBytes);
      if (!res?.ok) {
        showToast(res?.error || '离线语音转写失败');
        setIslandPanel('chat');
        return;
      }
      const text = (res.text || '').trim();
      if (!text) {
        showToast('未听清语音内容，请重试或直接打字');
        setIslandPanel('chat');
        return;
      }
      setIslandPanel('chat');
      submitNaturalPrompt(text);
    } catch (e) {
      showToast((e as Error).message || '语音转写失败');
      setIslandPanel('chat');
    } finally {
      setVoiceTranscribing(false);
    }
  };

  const handleResetDshChat = () => {
    const api = (window as any).prismAPI;
    api?.resetDshSession?.(activeAssetId);
    setDshAgentState({ hasSession: false, lastReply: null, detail: '' });
    clearAgentBlocks();
    showToast('已开启新对话');
  };

  const handleAcceptAi = async () => {
    if (aiBranch?.running) interruptAiChoreography();
    let thumb = renderedFrame
      ? rgbaToDataUrl(renderedFrame.rgba, renderedFrame.width, renderedFrame.height, 140)
      : undefined;
    // 落实前触发一次全分辨率校验渲染（保障最终 Git 提交质量）
    if (activeAsset) {
      try {
        const fullRgba = await ensureFullRgba(activeAsset);
        const overlayBuffers = await collectOverlayBuffers(activeAsset.layers);
        const fullRes = await workerClient.renderHighResExport({
          baseKey: `${activeAsset.id}_full`,
          width: activeAsset.width,
          height: activeAsset.height,
          rgba: fullRgba,
          layers: activeAsset.layers,
          maskBuffers: activeAsset.masks,
          patchBuffers: activeAsset.patches,
          overlayBuffers
        });
        thumb = rgbaToDataUrl(fullRes.rgba, fullRes.width, fullRes.height, 140);
      } catch {
        // 降级使用当前预览缩略图
      }
    }
    acceptAiBranch(thumb);
    showToast('已落实本次修改并提交至历史主干');
  };

  const handleDiscardAi = () => {
    if (aiBranch?.running) interruptAiChoreography();
    discardAiBranch();
    showToast('已退回修改，画面无痕恢复至原主干');
  };

  const statusLabel = batchProgress
    ? `批量导出 ${batchProgress}`
    : dshAgent.running
      ? dshAgent.detail || '处理中…'
      : isRendering
        ? '计算中…'
        : activeAsset
          ? renderQuality === 'full'
            ? `全尺寸 · ${renderedFrame?.width ?? activeAsset.width}×${renderedFrame?.height ?? activeAsset.height}`
            : '就绪'
          : '就绪';

  const isExpandedCard = islandPanel === 'export' || islandPanel === 'chat';

  // 挂载外框物理弹簧：直接写入 width / height / borderRadius，每帧保证严格圆角（≤ min(w,h)/2）
  useEffect(() => {
    const ws = widthSRef.current;
    const hs = heightSRef.current;
    const rs = radiusSRef.current;
    const applyShell = () => {
      const el = shellRef.current;
      if (!el) return;
      const w = Math.max(44, ws.value);
      const h = Math.max(40, hs.value);
      const r = Math.min(rs.value, h / 2, w / 2);
      el.style.width = `${w.toFixed(1)}px`;
      el.style.height = `${h.toFixed(1)}px`;
      el.style.borderRadius = `${r.toFixed(1)}px`;
    };
    ws.onUpdate = applyShell;
    hs.onUpdate = applyShell;
    rs.onUpdate = applyShell;
    return () => {
      ws.active = false;
      hs.active = false;
      rs.active = false;
      ws.onUpdate = null;
      hs.onUpdate = null;
      rs.onUpdate = null;
    };
  }, []);

  const syncShellTarget = useCallback(
    (instant = false) => {
      let innerW = 0;
      let innerH = 0;
      if (islandPanel === 'idle') {
        const refEl = hovered ? idleRowRef.current : idleCoreRef.current;
        if (!refEl) return;
        // 使用 offsetWidth/offsetHeight（变换前真实布局尺寸），避免 .backplate-pressed 缩放导致误测抖动
        innerW = refEl.offsetWidth;
        innerH = refEl.offsetHeight;
      } else {
        const refEl = panelContentRef.current;
        if (!refEl) return;
        innerW = refEl.offsetWidth;
        innerH = refEl.offsetHeight;
      }
      if (innerW <= 0 || innerH <= 0) return;

      // 外壳为 border-box 且含 1px 描边（左右/上下各 +2px）
      const targetW = innerW + 2;
      const targetH = innerH + 2;
      // 胶囊态用精确半高圆角（h/2），展开卡片态用 22px 舒展纯圆角，过渡全程圆角平滑连续无棱角
      const targetR = isExpandedCard ? 22 : targetH / 2;

      const ws = widthSRef.current;
      const hs = heightSRef.current;
      const rs = radiusSRef.current;
      if (instant || !initializedRef.current) {
        initializedRef.current = true;
        ws.jump(targetW);
        hs.jump(targetH);
        rs.jump(targetR);
      } else {
        ws.to(targetW);
        hs.to(targetH);
        rs.to(targetR);
      }
    },
    [islandPanel, hovered, isExpandedCard]
  );

  useLayoutEffect(() => {
    syncShellTarget(!initializedRef.current);
  }, [
    syncShellTarget,
    statusLabel,
    aiBranch?.running,
    aiBranch?.mode,
    batchProgress,
    format,
    exporting,
    voiceDraft,
    dshAgent.running,
    dshAgent.detail,
    dshAgent.lastReply,
    agentBlocks.length,
    chatRecording,
    chatTranscribing,
    voiceTranscribing
  ]);

  useEffect(() => {
    const targets = [idleCoreRef.current, idleRowRef.current, panelContentRef.current].filter(
      (el): el is HTMLDivElement => Boolean(el)
    );
    if (targets.length === 0 || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => syncShellTarget(false));
    targets.forEach((t) => ro.observe(t));
    return () => ro.disconnect();
  }, [syncShellTarget, islandPanel]);

  return (
    <div
      className={`dynamic-island-wrap no-drag ${visible ? 'visible' : ''}`}
      onMouseEnter={onEnterHover}
      onMouseLeave={onLeaveHover}
    >
      {/* 单一共享墨玉容器：物理弹簧实测变形，全程纯圆角、零卡顿、可随时打断 */}
      <div
        ref={shellRef}
        className={`dynamic-island ${islandPanel !== 'idle' ? 'island-centered' : ''}`}
        data-prism-island="true"
      >
        {/* ① 静息 / 悬停快捷态：常显 AI 状态与导出，悬停平滑展露全尺寸/云海 */}
        {islandPanel === 'idle' && (
          <div key="idle" ref={idleRowRef} className="island-idle-row island-panel-fade">
            <div ref={idleCoreRef} className="island-idle-core">
              <button
                className="pressable"
                onPointerDown={handleIdleCorePointerDown}
                onPointerUp={cancelLongPress}
                onPointerLeave={cancelLongPress}
                onPointerCancel={cancelLongPress}
                onClick={() => {
                  if (longPressFiredRef.current) {
                    longPressFiredRef.current = false;
                    return;
                  }
                  setIslandPanel('chat');
                }}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 9,
                  border: 'none',
                  background: 'transparent',
                  color: 'inherit',
                  cursor: 'pointer',
                  padding: '2px 0',
                  borderRadius: 999
                }}
                title="单击打开智能修图，长按进入发光倾听态"
              >
                <FishtailOrb active={isRendering || dshAgent.running} size={26} />
                <span style={{ fontSize: 13.5, fontWeight: 500, letterSpacing: 0.3, whiteSpace: 'nowrap', maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis' }}>
                  {statusLabel}
                </span>
              </button>

              {dshAgent.running && (
                <button
                  className="island-chip pressable"
                  onClick={() => (window as any).prismAPI?.cancelDshAgent?.()}
                  title="停止"
                  style={{ marginLeft: 4 }}
                >
                  <Square size={10} fill="currentColor" />
                  <span>停止</span>
                </button>
              )}

              <span className="island-core-sep" />

              <button
                className="island-chip solid pressable"
                onClick={() => setIslandPanel('export')}
                title="展开导出与工程卡 (Ctrl+S)"
              >
                <Download size={12} />
                <span>导出</span>
              </button>
            </div>

            <div className={`island-quick-bar ${hovered ? 'open' : ''}`}>
              <button
                className={`island-chip pressable ${renderQuality === 'full' ? 'solid' : ''}`}
                onClick={() => {
                  const next = renderQuality === 'preview' ? 'full' : 'preview';
                  setRenderQuality(next);
                  showToast(next === 'full' ? '已切换至 100% 原图全尺寸精算' : '已切回高清流畅预览');
                }}
                title="切换高清流畅预览 / 原图全尺寸精算"
              >
                <Maximize2 size={12} />
                <span>全尺寸</span>
              </button>

              <button
                className={`island-chip pressable ${cloudMotion ? 'on' : ''}`}
                onClick={() => {
                  toggleCloudMotion();
                  showToast(cloudMotion ? '云海背景已定格为高清静图' : '云海背景已恢复轻柔流动');
                }}
                title={cloudMotion ? '定格静态云海（省电）' : '恢复云海动态流动'}
              >
                <Cloud size={13} />
              </button>
            </div>
          </div>
        )}

        {/* ② 超紧凑双排墨玉导出岛（对齐 09 标杆） */}
        {islandPanel === 'export' && (
          <div
            key="export"
            ref={panelContentRef}
            className="island-panel-fade"
            style={{
              width: 'min(528px, 86vw)',
              flexShrink: 0,
              padding: '12px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: 11
            }}
          >
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <FishtailOrb active={exporting} size={24} />
                <span style={{ fontSize: 14, fontWeight: 500, whiteSpace: 'nowrap' }}>导出</span>

                <div
                  className="fmt-seg"
                  style={{
                    display: 'inline-flex',
                    background: 'rgba(255,255,255,0.1)',
                    borderRadius: 999,
                    padding: 2,
                    position: 'relative'
                  }}
                >
                  {(['png', 'jpg', 'webp'] as const).map((fmt) => (
                    <button
                      key={fmt}
                      className="pressable"
                      onClick={() => setFormat(fmt)}
                      style={{
                        position: 'relative',
                        zIndex: 1,
                        border: 'none',
                        borderRadius: 999,
                        padding: '4px 11px',
                        fontSize: 11.5,
                        cursor: 'pointer',
                        background: 'transparent',
                        color: format === fmt ? '#141a24' : 'rgba(255,255,255,0.74)',
                        fontWeight: format === fmt ? 600 : 450
                      }}
                    >
                      {format === fmt && (
                        <motion.span
                          layoutId="exportFmtPill"
                          transition={PILL_SPRING}
                          style={{
                            position: 'absolute',
                            inset: 0,
                            borderRadius: 999,
                            background: '#ffffff',
                            boxShadow: '0 2px 8px rgba(0,0,0,0.24)',
                            zIndex: -1
                          }}
                        />
                      )}
                      {fmt.toUpperCase()}
                    </button>
                  ))}
                </div>

                <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 8, minWidth: 110 }}>
                  <span style={{ fontSize: 11.5, color: 'rgba(255,255,255,0.68)', whiteSpace: 'nowrap' }}>
                    画质
                  </span>
                  <input
                    type="range"
                    className="dark-slider"
                    min={10}
                    max={100}
                    disabled={format === 'png'}
                    value={format === 'png' ? 100 : quality}
                    onChange={(e) => setQuality(Number(e.target.value))}
                    style={{ opacity: format === 'png' ? 0.45 : 1 }}
                  />
                  <div className="tnum" style={{ textAlign: 'right', minWidth: 52, lineHeight: 1.15 }}>
                    <div style={{ fontSize: 11.5 }}>{format === 'png' ? '无损' : `${quality}%`}</div>
                    <div style={{ fontSize: 10, color: 'rgba(255,255,255,0.52)' }}>{estSizeText}</div>
                  </div>
                </div>

                <button
                  className="pressable"
                  onClick={() => setIslandPanel(aiBranch ? 'ai_tuning' : 'idle')}
                  style={{
                    border: 'none',
                    background: 'rgba(255,255,255,0.10)',
                    color: 'rgba(255,255,255,0.78)',
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    display: 'grid',
                    placeItems: 'center',
                    cursor: 'pointer'
                  }}
                >
                  <X size={13} />
                </button>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <button className="island-secondary-btn pressable" onClick={handleSaveProject}>
                  <Save size={13} />
                  <span>保存工程</span>
                </button>
                <button className="island-secondary-btn pressable" onClick={handleOpenProject}>
                  <FolderOpen size={13} />
                  <span>打开</span>
                </button>
                <button className="island-secondary-btn pressable" onClick={handleBatchExport} disabled={exporting}>
                  <FolderOutput size={13} />
                  <span>{batchProgress ? `导出 ${batchProgress}` : '批量导出'}</span>
                </button>
                <button
                  className="island-primary-btn pressable"
                  onClick={handleExportSingle}
                  disabled={exporting}
                  style={{ cursor: exporting ? 'wait' : 'pointer' }}
                >
                  {exporting ? '高清渲染中…' : '导出图像'}
                </button>
              </div>
            </div>
          )}

        {/* ③ 智能修图对话与一键发光指针演示面板 */}
        {islandPanel === 'chat' && (
          <div
            key="chat"
            ref={panelContentRef}
            className="island-panel-fade"
            style={{
              width: 'min(462px, 84vw)',
              flexShrink: 0,
              padding: '13px 16px',
              display: 'flex',
              flexDirection: 'column',
              gap: 10
            }}
          >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 9 }}>
                  <FishtailOrb active={dshAgent.running || chatRecording || chatTranscribing} size={24} />
                  <span style={{ fontSize: 13.5, fontWeight: 500 }}>智能修图</span>
                  {dshAgent.running && (
                    <button
                      type="button"
                      className="island-chip pressable"
                      onClick={() => (window as any).prismAPI?.cancelDshAgent?.()}
                      style={{ height: 22, padding: '0 8px', fontSize: 11 }}
                      title="停止"
                    >
                      <Square size={9} fill="currentColor" />
                      <span>停止</span>
                    </button>
                  )}
                </div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {dshAgent.hasSession && !dshAgent.running && (
                    <button
                      className="pressable"
                      onClick={handleResetDshChat}
                      title="重置对话上下文"
                      style={{
                        border: 'none',
                        background: 'rgba(255,255,255,0.10)',
                        color: 'rgba(255,255,255,0.78)',
                        width: 24,
                        height: 24,
                        borderRadius: '50%',
                        display: 'grid',
                        placeItems: 'center',
                        cursor: 'pointer'
                      }}
                    >
                      <RotateCcw size={12} />
                    </button>
                  )}
                  <button
                    className="pressable"
                    onClick={() => setIslandPanel(aiBranch ? 'ai_tuning' : 'idle')}
                    style={{
                      border: 'none',
                      background: 'rgba(255,255,255,0.10)',
                      color: 'rgba(255,255,255,0.78)',
                      width: 24,
                      height: 24,
                      borderRadius: '50%',
                      display: 'grid',
                      placeItems: 'center',
                      cursor: 'pointer'
                    }}
                  >
                    <X size={13} />
                  </button>
                </div>
              </div>

              {!dshAgent.running && agentBlocks.length > 0 && (
                <AgentTimeline variant="island" />
              )}

              {!dshAgent.running && aiBranch && !aiBranch.running && (
                <div className="agent-tl-confirm">
                  <span className="agent-tl-confirm-label">符合预期？</span>
                  <button
                    type="button"
                    className="island-action-pill revert pressable"
                    onClick={handleDiscardAi}
                  >
                    退回
                  </button>
                  <button
                    type="button"
                    className="island-action-pill commit pressable"
                    onClick={() => void handleAcceptAi()}
                  >
                    落实
                  </button>
                </div>
              )}

              <div style={{ display: 'flex', alignItems: 'center', gap: 7, flexWrap: 'wrap' }}>
                <button className="ai-preset-chip pressable" onClick={() => triggerPreset('clear')}>
                  <Sparkles size={12} style={{ color: '#9ec7ff' }} />
                  <span>一键通透</span>
                </button>
                <button className="ai-preset-chip pressable" onClick={() => triggerPreset('film')}>
                  <Sun size={12} style={{ color: '#f5be70' }} />
                  <span>暖调胶片</span>
                </button>
                <button className="ai-preset-chip pressable" onClick={() => triggerPreset('portrait')}>
                  <Wand2 size={12} style={{ color: '#b5d3ff' }} />
                  <span>柔和人像</span>
                </button>
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const q = chatDraft;
                  setChatDraft('');
                  submitNaturalPrompt(q);
                }}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: 6,
                  background: 'rgba(255,255,255,0.09)',
                  borderRadius: 999,
                  padding: '4px 5px 4px 14px',
                  border: '1px solid rgba(255,255,255,0.15)'
                }}
              >
                <input
                  type="text"
                  value={chatDraft}
                  onChange={(e) => setChatDraft(e.target.value)}
                  placeholder={
                    chatRecording
                      ? '正在录音…再点麦克风转写发送'
                      : chatTranscribing
                        ? '正在离线转写语音…'
                        : '输入修图指令…'
                  }
                  style={{
                    flex: 1,
                    border: 'none',
                    background: 'transparent',
                    color: '#fff',
                    fontSize: 12.5,
                    outline: 'none'
                  }}
                />
                <button
                  type="button"
                  className="pressable"
                  onClick={() => void handleToggleChatMic()}
                  title={chatRecording ? '停止录音并发送' : '离线语音输入'}
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: '50%',
                    border: chatRecording ? '1px solid rgba(114, 174, 255, 0.8)' : 'none',
                    background: chatRecording ? 'rgba(93, 160, 255, 0.34)' : 'rgba(255,255,255,0.12)',
                    color: '#fff',
                    display: 'grid',
                    placeItems: 'center',
                    cursor: chatTranscribing ? 'wait' : 'pointer'
                  }}
                >
                  {chatRecording ? <Square size={11} fill="currentColor" /> : <Mic size={13} />}
                </button>
                <button
                  type="submit"
                  className="pressable"
                  style={{
                    width: 28,
                    height: 28,
                    borderRadius: '50%',
                    border: 'none',
                    background: '#ffffff',
                    color: '#141a24',
                    display: 'grid',
                    placeItems: 'center',
                    cursor: 'pointer'
                  }}
                >
                  <Send size={13} />
                </button>
              </form>
            </div>
          )}

        {/* ④ 长按发光倾听态（≥400ms 触发，支持语音或直敲指令发送） */}
        {islandPanel === 'voice_listen' && (
          <div
            key="voice_listen"
            ref={panelContentRef}
            className="island-panel-fade island-voice-pill"
            style={{
              width: 'min(378px, 82vw)',
              flexShrink: 0,
              padding: '7px 10px 7px 10px',
              display: 'flex',
              alignItems: 'center',
              gap: 9,
              minHeight: 44
            }}
          >
            <FishtailOrb active size={26} />
            <div className={`island-voice-waves ${voiceActive ? 'live' : ''}`} aria-hidden="true">
              <span />
              <span />
              <span />
              <span />
            </div>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleSubmitVoiceListen();
              }}
              style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}
            >
              <input
                type="text"
                autoFocus
                value={voiceDraft}
                onChange={(e) => setVoiceDraft(e.target.value)}
                placeholder={
                  voiceTranscribing
                    ? '正在离线转写语音…'
                    : voiceActive
                      ? '正在倾听…点「执行」发送'
                      : '输入修图想法，回车发送…'
                }
                style={{
                  flex: 1,
                  minWidth: 0,
                  border: 'none',
                  background: 'transparent',
                  color: '#fff',
                  fontSize: 12.5,
                  outline: 'none'
                }}
              />
              <button
                type="submit"
                disabled={voiceTranscribing}
                className="island-action-pill commit pressable"
                style={{ padding: '4px 11px', display: 'inline-flex', alignItems: 'center', gap: 4 }}
                title="转写并发送"
              >
                <Mic size={11} />
                <span>{voiceTranscribing ? '转写中' : '执行'}</span>
              </button>
            </form>
            <button
              className="pressable"
              onClick={() => setIslandPanel(aiBranch ? 'ai_tuning' : 'idle')}
              style={{
                border: 'none',
                background: 'rgba(255,255,255,0.10)',
                color: 'rgba(255,255,255,0.78)',
                width: 24,
                height: 24,
                borderRadius: '50%',
                display: 'grid',
                placeItems: 'center',
                cursor: 'pointer',
                flexShrink: 0
              }}
              title="退出倾听"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {/* ⑤ AI 调参态 / 局部处理态（1:1 对齐参考图 01 / 02 / 03） */}
        {islandPanel === 'ai_tuning' && (
          <div
            key="ai_tuning"
            ref={panelContentRef}
            className="island-panel-fade"
            style={{
              width: 'max-content',
              flexShrink: 0,
              padding: dshAgent.running
                ? '7px 10px 7px 10px'
                : aiBranch?.running
                  ? '7px 18px 7px 10px'
                  : '7px 10px 7px 10px',
              display: 'flex',
              alignItems: 'center',
              gap: 10,
              minHeight: 44,
              whiteSpace: 'nowrap'
            }}
          >
            {dshAgent.running ? (
              <>
                <FishtailOrb active size={26} />
                <span
                  style={{
                    fontSize: 13.5,
                    fontWeight: 500,
                    letterSpacing: '0.02em',
                    maxWidth: 220,
                    overflow: 'hidden',
                    textOverflow: 'ellipsis'
                  }}
                >
                  {dshAgent.detail || '处理中…'}
                </span>
                <button
                  className="island-chip pressable"
                  onClick={() => (window as any).prismAPI?.cancelDshAgent?.()}
                  title="停止"
                >
                  <Square size={10} fill="currentColor" />
                  <span>停止</span>
                </button>
              </>
            ) : (
              <>
                <FishtailOrb active={Boolean(aiBranch?.running)} size={26} />
                <span style={{ fontSize: 13.5, fontWeight: 500, letterSpacing: '0.02em' }}>
                  {aiBranch?.running
                    ? aiBranch.mode === 'local'
                      ? '局部处理中'
                      : '调参中'
                    : '已调参'}
                </span>
                {!aiBranch?.running && (
                  <>
                    <button
                      className="island-chip pressable"
                      onClick={() => setIslandPanel('chat')}
                      title="继续对话追问微调"
                    >
                      <span>追问</span>
                    </button>
                    <button className="island-action-pill commit pressable" onClick={() => void handleAcceptAi()}>
                      落实
                    </button>
                    <button className="island-action-pill revert pressable" onClick={handleDiscardAi}>
                      退回
                    </button>
                  </>
                )}
              </>
            )}
          </div>
        )}
      </div>
      {agentBlocks.length > 0 &&
        dshAgent.running &&
        (islandPanel === 'chat' || islandPanel === 'ai_tuning') && (
          <div className="agent-timeline-dock no-drag">
            <AgentTimeline variant="below" />
          </div>
        )}
    </div>
  );
};
