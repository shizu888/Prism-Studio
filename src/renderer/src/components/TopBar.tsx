import React, { useEffect, useState } from 'react';
import {
  Copy,
  Minus,
  PanelRight,
  Redo2,
  Search,
  Square,
  Undo2,
  Volume2,
  VolumeX,
  X
} from 'lucide-react';
import { usePrismStore } from '../store/prismStore';

interface Props {
  wsVisible: boolean;
  onReturnHome: () => void;
}

export const TopBar: React.FC<Props> = ({ wsVisible, onReturnHome }) => {
  const appStage = usePrismStore((s) => s.appStage);
  const audioMuted = usePrismStore((s) => s.audioMuted);
  const toggleAudioMuted = usePrismStore((s) => s.toggleAudioMuted);
  const paramsCollapsed = usePrismStore((s) => s.paramsCollapsed);
  const setParamsCollapsed = usePrismStore((s) => s.setParamsCollapsed);
  const setSpotlightOpen = usePrismStore((s) => s.setSpotlightOpen);
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const undo = usePrismStore((s) => s.undo);
  const redo = usePrismStore((s) => s.redo);

  const [maximized, setMaximized] = useState(false);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;
  const canUndo = Boolean(activeAsset && activeAsset.commitCursor > 0);
  const canRedo = Boolean(
    activeAsset && activeAsset.commitCursor < activeAsset.commits.length - 1
  );

  useEffect(() => {
    const api = (window as any).prismAPI;
    if (!api) return;
    api.isMaximized?.().then((v: boolean) => setMaximized(v));
    const off = api.onMaximizeChange?.((v: boolean) => setMaximized(v));
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'F11') {
        e.preventDefault();
        api.maximize?.();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      if (typeof off === 'function') off();
    };
  }, []);

  const inEditor = appStage === 'workspace' || appStage === 'melting';

  return (
    <>
      {/* 顶边窗口拖拽条 */}
      <div className="window-drag-strip" />

      {/* 左上角轻纱品牌徽标 + 工作台常驻撤销/重做胶囊 */}
      <div className="top-left-bar no-drag">
        <div
          className="brand-pill pressable"
          onClick={() => {
            if (inEditor) onReturnHome();
          }}
          title={inEditor ? '返回首页' : 'Prism Studio'}
        >
          <img src="./assets/prism_studio_icon.png" alt="Prism" />
          <span className="b-title">Prism</span>
          <span className="b-sub">STUDIO</span>
        </div>

        <div className={`top-history-pill ${wsVisible ? 'visible' : ''}`}>
          <button
            className="top-hist-btn pressable"
            data-prism-target="topbar:undo"
            onClick={undo}
            disabled={!canUndo}
            title="撤销 (Ctrl+Z)"
          >
            <Undo2 size={14} strokeWidth={1.75} />
          </button>
          <button
            className="top-hist-btn pressable"
            data-prism-target="topbar:redo"
            onClick={redo}
            disabled={!canRedo}
            title="重做 (Ctrl+Y)"
          >
            <Redo2 size={14} strokeWidth={1.75} />
          </button>
        </div>
      </div>

      {/* 右上角极简工具与 Windows 三键（专注浅雾银蓝单主题，不放无用占位开关） */}
      <div className="top-right-bar no-drag">
        <div className={`top-editor-tools ${wsVisible ? 'visible' : ''}`}>
          <button
            className="top-icon-btn pressable"
            onClick={() => setSpotlightOpen(true)}
            title="快捷搜索 (Ctrl+K)"
          >
            <Search size={15} strokeWidth={1.7} />
          </button>

          <button
            className={`top-icon-btn pressable ${!paramsCollapsed ? 'active' : ''}`}
            onClick={() => setParamsCollapsed(!paramsCollapsed)}
            title={paramsCollapsed ? '展开参数台' : '收起参数台'}
          >
            <PanelRight size={15} strokeWidth={1.7} />
          </button>
        </div>

        <button
          className="top-icon-btn pressable"
          onClick={toggleAudioMuted}
          title={audioMuted ? '开启声音' : '静音'}
        >
          {audioMuted ? (
            <VolumeX size={15} strokeWidth={1.7} />
          ) : (
            <Volume2 size={15} strokeWidth={1.7} />
          )}
        </button>

        <button
          className="top-icon-btn pressable"
          onClick={() => (window as any).prismAPI?.minimize?.()}
          title="最小化"
        >
          <Minus size={15} strokeWidth={1.7} />
        </button>
        <button
          className="top-icon-btn pressable"
          onClick={() => (window as any).prismAPI?.maximize?.()}
          title={maximized ? '退出全屏 (F11)' : '进入全屏 (F11)'}
        >
          {maximized ? <Copy size={13} strokeWidth={1.7} /> : <Square size={13} strokeWidth={1.7} />}
        </button>
        <button
          className="top-icon-btn pressable close-btn"
          onClick={() => (window as any).prismAPI?.close?.()}
          title="关闭"
        >
          <X size={15} strokeWidth={1.7} />
        </button>
      </div>
    </>
  );
};
