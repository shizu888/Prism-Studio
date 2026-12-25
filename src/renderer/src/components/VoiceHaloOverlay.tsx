import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AnimatePresence, motion } from 'motion/react';
import { usePrismStore } from '../store/prismStore';
import { demoAudio } from '../demo/demoAudio';
import { runLiveCudaShowcase } from '../engine/liveDemoPipeline';
import { PrismVoiceRecorder } from '../engine/voiceRecorder';

const DEFAULT_DEMO_PROMPT =
  '把这幅海滨人像调成暮光电影感，去掉左侧路人和角落水印，并做高清重塑';

/**
 * 鼠标侧键类 Siri 离线语音闭环（SenseVoice ONNX → DSH headless MCP）+ 演示暗门（Shift+F9）
 *
 * - 按住 2.4G 鼠标侧键（button === 3 || 4）：纯原生录制 16kHz PCM 并以实时音量包络驱动棱镜呼吸光环；
 * - 松手瞬间：走本地侧车离线 SenseVoice 转写为精准中文，直接交给真实 DSH 多轮控图；
 *   若未听清或引擎不可用，明确提示重试，绝不偷换写死脚本；
 * - 键盘 Shift+F9 保留为独立离线真 CUDA 演示暗门；F9 走真实 DSH 演示提示词。
 */
export const VoiceHaloOverlay: React.FC = () => {
  const demoOverlayActive = usePrismStore((s) => s.demoOverlayActive);
  const demoNodeId = usePrismStore((s) => s.demoNodeId);
  const voiceLoopState = usePrismStore((s) => s.voiceLoopState);
  const voiceAllowed = !demoOverlayActive || demoNodeId === 'live_ai';
  const voiceEnergy = usePrismStore((s) => s.voiceEnergy);
  const dshAgent = usePrismStore((s) => s.dshAgent);
  const setVoiceLoopState = usePrismStore((s) => s.setVoiceLoopState);
  const setVoiceEnergy = usePrismStore((s) => s.setVoiceEnergy);
  const setDshAgentState = usePrismStore((s) => s.setDshAgentState);
  const showToast = usePrismStore((s) => s.showToast);

  const [statusDetail, setStatusDetail] = useState('');
  const [heardText, setHeardText] = useState('');

  const listeningRef = useRef(false);
  const busyRef = useRef(false);
  const recorderRef = useRef<PrismVoiceRecorder | null>(null);
  const clearTimerRef = useRef<number | null>(null);

  useEffect(() => {
    void demoAudio.preload(['ack_start', 'ack_done']);
    return () => {
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      recorderRef.current?.cancel();
    };
  }, []);

  // 同步展示 DSH 流式工具进度
  useEffect(() => {
    if (dshAgent.running && dshAgent.detail) {
      setStatusDetail(dshAgent.detail);
    }
  }, [dshAgent.running, dshAgent.detail]);

  const scheduleIdleReset = useCallback(
    (delayMs = 2200) => {
      if (clearTimerRef.current !== null) window.clearTimeout(clearTimerRef.current);
      clearTimerRef.current = window.setTimeout(() => {
        setVoiceLoopState('idle');
        setStatusDetail('');
        setHeardText('');
      }, delayMs);
    },
    [setVoiceLoopState]
  );

  const dispatchPromptToDsh = useCallback(
    async (promptText: string) => {
      const store = usePrismStore.getState();
      const asset = store.activeAssetId ? store.assets[store.activeAssetId] : null;
      if (!asset) {
        showToast('请先拖入待修照片，再触发语音修图');
        setVoiceLoopState('idle');
        return;
      }

      const api = (window as any).prismAPI;
      if (!api?.invokeDshAgent) {
        showToast('请在桌面客户端中使用 DSH 语音控图');
        setVoiceLoopState('idle');
        return;
      }

      busyRef.current = true;
      setVoiceLoopState('processing');
      setStatusDetail('收到，正在连线 DSH 控图…');
      setDshAgentState({ running: true, detail: 'DSH · 正在连接…' });
      void demoAudio.playOneShot('ack_start', 1.0);

      try {
        const res = await api.invokeDshAgent({
          prompt: promptText,
          assetId: asset.id,
          assetName: asset.name,
          imageSize: `${asset.width}×${asset.height}`
        });
        if (res?.ok) {
          setVoiceLoopState('done');
          setStatusDetail('已完成，需要落实吗？');
          void demoAudio.playOneShot('ack_done', 1.0);
          scheduleIdleReset(2400);
        } else if (res?.cancelled) {
          setVoiceLoopState('idle');
          setStatusDetail('');
          setHeardText('');
        } else {
          setVoiceLoopState('idle');
          setStatusDetail('');
          if (res?.error) showToast(res.error);
        }
      } catch (e) {
        setVoiceLoopState('idle');
        setStatusDetail('');
        showToast((e as Error).message || 'DSH 执行失败');
      } finally {
        busyRef.current = false;
      }
    },
    [scheduleIdleReset, setDshAgentState, setVoiceLoopState, showToast]
  );

  const executeOfflineDemoBackdoor = useCallback(async () => {
    if (busyRef.current) return;
    const store = usePrismStore.getState();
    if (!store.activeAssetId) {
      showToast('请先拖入待修照片');
      return;
    }
    busyRef.current = true;
    setVoiceLoopState('processing');
    setStatusDetail('正在调用本地真 CUDA 演示管线…');
    void demoAudio.playOneShot('ack_start', 1.0);
    try {
      await runLiveCudaShowcase((detail) => setStatusDetail(detail));
      setVoiceLoopState('done');
      setStatusDetail('已完成，需要落实吗？');
      void demoAudio.playOneShot('ack_done', 1.0);
      scheduleIdleReset(2600);
    } catch {
      setVoiceLoopState('idle');
      setStatusDetail('');
    } finally {
      busyRef.current = false;
    }
  }, [scheduleIdleReset, setVoiceLoopState, showToast]);

  const startListening = useCallback(() => {
    if (listeningRef.current || busyRef.current) return;
    const api = (window as any).prismAPI;
    if (!api?.sidecarTranscribe) {
      showToast('请在桌面客户端中使用离线语音控图');
      return;
    }
    listeningRef.current = true;
    setHeardText('');
    setStatusDetail('正在倾听…松开侧键立即执行');
    setVoiceLoopState('listening');

    const rec = new PrismVoiceRecorder();
    recorderRef.current = rec;
    rec
      .start((energy) => {
        if (listeningRef.current) setVoiceEnergy(energy);
      })
      .catch((err) => {
        listeningRef.current = false;
        recorderRef.current = null;
        setVoiceEnergy(0);
        setVoiceLoopState('idle');
        setStatusDetail('');
        showToast((err as Error).message || '未能开启麦克风');
      });
  }, [setVoiceEnergy, setVoiceLoopState, showToast]);

  const stopListeningAndRun = useCallback(async () => {
    if (!listeningRef.current) return;
    listeningRef.current = false;
    setVoiceEnergy(0);

    const rec = recorderRef.current;
    recorderRef.current = null;
    if (!rec) {
      setVoiceLoopState('idle');
      return;
    }

    setVoiceLoopState('processing');
    setStatusDetail('正在离线识别语音…');
    try {
      const { wavBytes, durationMs } = await rec.stop();
      if (durationMs < 200) {
        setVoiceLoopState('idle');
        setStatusDetail('');
        showToast('按住时间过短，请重试');
        return;
      }
      const api = (window as any).prismAPI;
      const stt = await api.sidecarTranscribe(wavBytes);
      if (!stt?.ok) {
        setVoiceLoopState('idle');
        setStatusDetail('');
        showToast(stt?.error || '离线语音识别失败');
        return;
      }
      const spoken = (stt.text || '').trim();
      if (!spoken) {
        setVoiceLoopState('idle');
        setStatusDetail('');
        showToast('未听清语音内容，请重试');
        return;
      }
      setHeardText(spoken);
      await dispatchPromptToDsh(spoken);
    } catch (e) {
      setVoiceLoopState('idle');
      setStatusDetail('');
      showToast((e as Error).message || '离线语音识别异常');
    }
  }, [dispatchPromptToDsh, setVoiceEnergy, setVoiceLoopState, showToast]);

  // 监听 2.4G 鼠标侧键（button 3/4）与键盘快捷键（F9 真 DSH / Shift+F9 离线演示暗门）
  useEffect(() => {
    if (!voiceAllowed) return;

    const onMouseDown = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
        startListening();
      }
    };

    const onMouseUp = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
        void stopListeningAndRun();
      }
    };

    const onAuxClick = (e: MouseEvent) => {
      if (e.button === 3 || e.button === 4) {
        e.preventDefault();
        e.stopPropagation();
      }
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F9') {
        e.preventDefault();
        e.stopPropagation();
        recorderRef.current?.cancel();
        recorderRef.current = null;
        listeningRef.current = false;
        if (e.shiftKey) {
          void executeOfflineDemoBackdoor();
        } else {
          void dispatchPromptToDsh(DEFAULT_DEMO_PROMPT);
        }
      }
    };

    window.addEventListener('mousedown', onMouseDown, true);
    window.addEventListener('mouseup', onMouseUp, true);
    window.addEventListener('auxclick', onAuxClick, true);
    window.addEventListener('keydown', onKeyDown, true);

    return () => {
      window.removeEventListener('mousedown', onMouseDown, true);
      window.removeEventListener('mouseup', onMouseUp, true);
      window.removeEventListener('auxclick', onAuxClick, true);
      window.removeEventListener('keydown', onKeyDown, true);
      recorderRef.current?.cancel();
      listeningRef.current = false;
    };
  }, [
    voiceAllowed,
    dispatchPromptToDsh,
    executeOfflineDemoBackdoor,
    startListening,
    stopListeningAndRun
  ]);

  if (!voiceAllowed) return null;

  const haloActive = voiceLoopState === 'listening' || voiceLoopState === 'processing';
  const edgeOpacity =
    voiceLoopState === 'listening'
      ? Math.min(1, 0.45 + voiceEnergy * 0.55)
      : voiceLoopState === 'processing'
        ? 0.58
        : 0;
  const edgeScale = voiceLoopState === 'listening' ? 1 + voiceEnergy * 0.014 : 1;

  return (
    <>
      <div
        className="demo-prism-halo"
        style={{
          opacity: haloActive ? edgeOpacity : 0,
          transform: `scale(${edgeScale.toFixed(4)})`
        }}
      >
        <div className="demo-prism-halo-edge" />
        <div className="demo-prism-halo-inner" />
      </div>

      <AnimatePresence>
        {(voiceLoopState === 'listening' ||
          voiceLoopState === 'processing' ||
          voiceLoopState === 'done') && (
          <motion.div
            key="voice-status"
            className="voice-loop-status-pill"
            initial={{ opacity: 0, y: -10, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -8, scale: 0.96 }}
            transition={{ type: 'spring', bounce: 0, duration: 0.36 }}
          >
            <span
              style={{
                width: 8,
                height: 8,
                borderRadius: '50%',
                background:
                  voiceLoopState === 'done'
                    ? '#4ade80'
                    : voiceLoopState === 'processing'
                      ? '#f5b864'
                      : '#60a5fa',
                boxShadow:
                  voiceLoopState === 'listening'
                    ? `0 0 ${Math.round(8 + voiceEnergy * 18)}px #60a5fa`
                    : '0 0 10px rgba(245,184,100,0.75)'
              }}
            />
            <span>
              {statusDetail && voiceLoopState === 'processing'
                ? heardText
                  ? `“${heardText}” · ${statusDetail}`
                  : statusDetail
                : heardText
                  ? `“${heardText}”`
                  : statusDetail}
            </span>
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
