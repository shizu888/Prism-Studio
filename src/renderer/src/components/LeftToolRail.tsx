import React from 'react';
import {
  Copy,
  Crop,
  Eye,
  EyeOff,
  GripVertical,
  History,
  Images,
  Layers,
  Plus,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Trash2,
  Wand2,
  X
} from 'lucide-react';
import { AnimatePresence, motion, Reorder } from 'motion/react';
import type { LayerCategory, LayerNode, WorkspaceGroup } from '@shared/types';
import { sectionForLayer, usePrismStore } from '../store/prismStore';
import { rgbaToDataUrl } from '../engine/imageUtils';
import { PILL_SPRING, SILK_SPRING } from '../utils/motionPhysics';

interface Props {
  onPickImages: () => void;
}

const GROUP_ITEMS: Array<{ id: WorkspaceGroup; label: string; icon: React.ReactNode }> = [
  { id: 'color', label: '调色', icon: <Sun size={17} strokeWidth={1.7} /> },
  { id: 'retouch', label: '精修', icon: <Wand2 size={17} strokeWidth={1.7} /> },
  { id: 'style', label: '风格', icon: <Sparkles size={17} strokeWidth={1.7} /> },
  { id: 'compose', label: '构图', icon: <Crop size={17} strokeWidth={1.7} /> },
  { id: 'process', label: '处理', icon: <SlidersHorizontal size={17} strokeWidth={1.7} /> }
];

const QUICK_ADD_LAYERS: Array<{ cat: LayerCategory; label: string }> = [
  { cat: 'adjust', label: '调色' },
  { cat: 'hsl', label: 'HSL' },
  { cat: 'curve', label: '曲线' },
  { cat: 'color_space', label: '色彩' },
  { cat: 'style', label: '风格' },
  { cat: 'filter', label: '滤波' },
  { cat: 'threshold', label: '分割' },
  { cat: 'morphology', label: '形态' },
  { cat: 'merge', label: '合并' },
  { cat: 'geometry', label: '变形' }
];

const CAT_COLOR: Record<LayerCategory, string> = {
  adjust: '#4c82e8',
  hsl: '#e85d75',
  curve: '#4e9af7',
  color_space: '#7b68ee',
  local_ai: '#38b6c9',
  style: '#e69b49',
  filter: '#3996d8',
  threshold: '#455a78',
  morphology: '#3ea89b',
  merge: '#d46a84',
  geometry: '#5b76a8'
};

export const LeftToolRail: React.FC<Props> = ({ onPickImages }) => {
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const assetOrder = usePrismStore((s) => s.assetOrder);
  const leftDrawer = usePrismStore((s) => s.leftDrawer);
  const setLeftDrawer = usePrismStore((s) => s.setLeftDrawer);
  const workspaceGroup = usePrismStore((s) => s.workspaceGroup);
  const setWorkspaceGroup = usePrismStore((s) => s.setWorkspaceGroup);
  const addNewLayer = usePrismStore((s) => s.addNewLayer);
  const selectLayer = usePrismStore((s) => s.selectLayer);
  const toggleLayerVisible = usePrismStore((s) => s.toggleLayerVisible);
  const setLayersOrder = usePrismStore((s) => s.setLayersOrder);
  const removeLayer = usePrismStore((s) => s.removeLayer);
  const clearLayers = usePrismStore((s) => s.clearLayers);
  const setActiveAsset = usePrismStore((s) => s.setActiveAsset);
  const removeAsset = usePrismStore((s) => s.removeAsset);
  const copyRecipeToAllAssets = usePrismStore((s) => s.copyRecipeToAllAssets);
  const checkoutCommit = usePrismStore((s) => s.checkoutCommit);
  const saveVersionSnapshot = usePrismStore((s) => s.saveVersionSnapshot);
  const restoreVersionSnapshot = usePrismStore((s) => s.restoreVersionSnapshot);
  const deleteVersionSnapshot = usePrismStore((s) => s.deleteVersionSnapshot);
  const renderedFrame = usePrismStore((s) => s.renderedFrame);
  const aiBranch = usePrismStore((s) => s.aiBranch);
  const acceptAiBranch = usePrismStore((s) => s.acceptAiBranch);
  const discardAiBranch = usePrismStore((s) => s.discardAiBranch);
  const interruptAiChoreography = usePrismStore((s) => s.interruptAiChoreography);
  const requestAiDemo = usePrismStore((s) => s.requestAiDemo);
  const showToast = usePrismStore((s) => s.showToast);

  const activeAsset = activeAssetId ? assets[activeAssetId] : null;
  const activeAiBranch = aiBranch && aiBranch.assetId === activeAssetId ? aiBranch : null;

  const activeGroups = new Set<WorkspaceGroup>(
    (activeAsset?.layers ?? []).filter((l) => l.visible).map((l) => sectionForLayer(l).group)
  );

  const handleGroupClick = (group: WorkspaceGroup) => {
    setWorkspaceGroup(group);
  };

  const handleSaveSnapshot = () => {
    if (!activeAsset) return;
    const thumb = renderedFrame
      ? rgbaToDataUrl(renderedFrame.rgba, renderedFrame.width, renderedFrame.height, 140)
      : activeAsset.commits[0]?.thumbnailDataUrl;
    const name = `版本 ${activeAsset.snapshots.length + 1}`;
    saveVersionSnapshot(name, thumb);
    showToast(`已存为「${name}」快照，可在历史抽屉中随时切换对比`);
  };

  const handleMergeBranch = () => {
    if (activeAiBranch?.running) interruptAiChoreography();
    const thumb = renderedFrame
      ? rgbaToDataUrl(renderedFrame.rgba, renderedFrame.width, renderedFrame.height, 140)
      : activeAiBranch?.thumbnailDataUrl;
    acceptAiBranch(thumb);
    showToast('已落实 AI 实验分支并提交至主干历史');
  };

  const handleDiscardBranch = () => {
    if (activeAiBranch?.running) interruptAiChoreography();
    discardAiBranch();
    showToast('已退回 AI 实验分支，恢复主干画面');
  };

  // 计算底部历史时间轴与发光曲线分支坐标
  const commits = activeAsset?.commits ?? [];
  const stepX = commits.length > 1 ? Math.min(132, Math.max(88, 520 / (commits.length - 1))) : 110;
  const startX = 48;
  const mainY = activeAiBranch ? 128 : 54;
  const branchY = 44;
  const graphWidth = Math.max(580, startX * 2 + Math.max(commits.length - 1, 2) * stepX + (activeAiBranch ? 190 : 30));

  return (
    <>
      {/* 左侧 5+3 双段微分离带标签胶囊工具栏（上段 5 大一级分类 + 下段 3 项管理） */}
      <aside className="left-rail-stack no-drag">
        <div className="rail-seg glass-panel">
          {GROUP_ITEMS.map((item) => {
            const isActive = workspaceGroup === item.id;
            const hasLiveLayer = activeGroups.has(item.id);
            return (
              <button
                key={item.id}
                className={`rail-btn ${isActive ? 'active' : ''}`}
                data-prism-target={`group:${item.id}`}
                onClick={() => handleGroupClick(item.id)}
              >
                {isActive && (
                  <motion.span
                    layoutId="leftGroupPill"
                    className="rail-active-bg"
                    transition={PILL_SPRING}
                  />
                )}
                {item.icon}
                <span className="rail-label">{item.label}</span>
                {hasLiveLayer && <span className="rail-dot" />}
              </button>
            );
          })}
        </div>

        <div className="rail-seg glass-panel">
          <button
            className={`rail-btn ${leftDrawer === 'assets' ? 'active' : ''}`}
            onClick={() => setLeftDrawer('assets')}
          >
            {leftDrawer === 'assets' && (
              <motion.span
                layoutId="leftManagePill"
                className="rail-active-bg"
                transition={PILL_SPRING}
              />
            )}
            <Images size={17} strokeWidth={1.7} />
            <span className="rail-label">素材</span>
            {assetOrder.length > 0 && (
              <span
                className="tnum"
                style={{
                  position: 'absolute',
                  top: 3,
                  right: 3,
                  fontSize: 9,
                  fontWeight: 600,
                  minWidth: 14,
                  height: 14,
                  borderRadius: 999,
                  background: '#2a3548',
                  color: '#fff',
                  display: 'grid',
                  placeItems: 'center'
                }}
              >
                {assetOrder.length}
              </span>
            )}
          </button>

          <button
            className={`rail-btn ${leftDrawer === 'stack' ? 'active' : ''}`}
            data-prism-target="drawer:stack"
            onClick={() => setLeftDrawer('stack')}
          >
            {leftDrawer === 'stack' && (
              <motion.span
                layoutId="leftManagePill"
                className="rail-active-bg"
                transition={PILL_SPRING}
              />
            )}
            <Layers size={17} strokeWidth={1.7} />
            <span className="rail-label">图层</span>
            {activeAsset && activeAsset.layers.length > 0 && (
              <span
                className="tnum"
                style={{
                  position: 'absolute',
                  top: 3,
                  right: 3,
                  fontSize: 9,
                  fontWeight: 600,
                  minWidth: 14,
                  height: 14,
                  borderRadius: 999,
                  background: '#4c82e8',
                  color: '#fff',
                  display: 'grid',
                  placeItems: 'center'
                }}
              >
                {activeAsset.layers.length}
              </span>
            )}
          </button>

          <button
            className={`rail-btn ${leftDrawer === 'history' ? 'active' : ''}`}
            onClick={() => setLeftDrawer('history')}
          >
            {leftDrawer === 'history' && (
              <motion.span
                layoutId="leftManagePill"
                className="rail-active-bg"
                transition={PILL_SPRING}
              />
            )}
            <History size={17} strokeWidth={1.7} />
            <span className="rail-label">历史</span>
          </button>
        </div>
      </aside>

      <AnimatePresence>
        {/* 素材箱轻量浮出抽屉（同路径左锚点弹簧） */}
        {leftDrawer === 'assets' && (
          <motion.div
            key="drawer-assets"
            className="glass-panel no-drag"
            initial={{ opacity: 0, x: -18, scale: 0.94 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: -18, scale: 0.94 }}
            transition={SILK_SPRING}
            style={{
              position: 'fixed',
              left: 90,
              top: '50%',
              y: '-50%',
              transformOrigin: 'left center',
              zIndex: 41,
              width: 246,
              maxHeight: '72vh',
              borderRadius: 22,
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13.5, fontWeight: 600 }}>素材箱</span>
              <div style={{ display: 'flex', gap: 6 }}>
                <button className="hist-pill-btn pressable" onClick={onPickImages} style={{ padding: '3px 10px', fontSize: 11.5 }}>
                  <Plus size={12} />
                  导入
                </button>
                <button className="mini-icon-btn pressable" onClick={() => setLeftDrawer('none')}>
                  <X size={13} />
                </button>
              </div>
            </div>

            <div style={{ fontSize: 11, color: 'var(--ink-soft)' }}>
              点击切换主图；将素材拖进画布即可叠加合并
            </div>

            <div style={{ overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 8 }}>
              {assetOrder.length === 0 && (
                <div style={{ padding: '24px 10px', textAlign: 'center', fontSize: 12, color: 'var(--ink-soft)' }}>
                  还没有导入照片
                </div>
              )}
              {assetOrder.map((id) => {
                const item = assets[id];
                const isAct = id === activeAssetId;
                return (
                  <div
                    key={id}
                    draggable
                    className="pressable"
                    onDragStart={(e) => {
                      e.dataTransfer.setData('application/x-prism-asset-id', id);
                    }}
                    onClick={() => setActiveAsset(id)}
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      gap: 9,
                      padding: 7,
                      borderRadius: 13,
                      cursor: 'pointer',
                      background: isAct ? 'rgba(255,255,255,0.9)' : 'rgba(255,255,255,0.42)',
                      border: isAct
                        ? '1px solid rgba(76,130,232,0.52)'
                        : '1px solid rgba(255,255,255,0.68)'
                    }}
                  >
                    <img
                      src={item.commits[0]?.thumbnailDataUrl || item.originalBlobUrl}
                      alt=""
                      style={{
                        width: 38,
                        height: 38,
                        borderRadius: 8,
                        objectFit: 'cover',
                        flexShrink: 0
                      }}
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div
                        style={{
                          fontSize: 12,
                          fontWeight: 500,
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap'
                        }}
                      >
                        {item.name}
                      </div>
                      <div className="tnum" style={{ fontSize: 10.5, color: 'var(--ink-soft)' }}>
                        {item.width}×{item.height} · {item.layers.length} 层
                      </div>
                    </div>
                    <button
                      className="mini-icon-btn pressable"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeAsset(id);
                      }}
                      title="移除素材"
                      style={{ border: 'none', background: 'transparent' }}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}

        {/* 图层叠放抽屉（升级为物理跟手拖拽 Reorder 重排） */}
        {leftDrawer === 'stack' && (
          <motion.div
            key="drawer-stack"
            className="glass-panel no-drag"
            initial={{ opacity: 0, x: -18, scale: 0.94 }}
            animate={{ opacity: 1, x: 0, scale: 1 }}
            exit={{ opacity: 0, x: -18, scale: 0.94 }}
            transition={SILK_SPRING}
            style={{
              position: 'fixed',
              left: 90,
              top: '50%',
              y: '-50%',
              transformOrigin: 'left center',
              zIndex: 41,
              width: 252,
              maxHeight: '74vh',
              borderRadius: 22,
              padding: 14,
              display: 'flex',
              flexDirection: 'column',
              gap: 10
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <span style={{ fontSize: 13.5, fontWeight: 600 }}>修图图层</span>
              <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                <button
                  className="mini-icon-btn pressable"
                  onClick={() => {
                    const n = copyRecipeToAllAssets();
                    showToast(n > 0 ? `已将当前配方套用到其余 ${n} 张照片` : '没有其他素材可套用');
                  }}
                  title="一键复制配方到全部素材"
                >
                  <Copy size={13} />
                </button>
                <button
                  className="mini-icon-btn pressable"
                  onClick={() => {
                    if (!activeAsset || activeAsset.layers.length === 0) return;
                    clearLayers();
                    showToast('已清空当前照片的全部修图步骤');
                  }}
                  disabled={!activeAsset || activeAsset.layers.length === 0}
                  style={{ opacity: !activeAsset || activeAsset.layers.length === 0 ? 0.38 : 1 }}
                  title="清空全部图层"
                >
                  <Trash2 size={13} />
                </button>
                <button className="mini-icon-btn pressable" onClick={() => setLeftDrawer('none')}>
                  <X size={13} />
                </button>
              </div>
            </div>

            <div style={{ overflowY: 'auto', padding: '2px 0' }}>
              {(!activeAsset || activeAsset.layers.length === 0) ? (
                <div style={{ padding: '22px 10px', textAlign: 'center', fontSize: 12, color: 'var(--ink-soft)' }}>
                  调节右侧任意参数即自动叠加第一层效果
                </div>
              ) : (
                <Reorder.Group
                  axis="y"
                  values={activeAsset.layers}
                  onReorder={(next: LayerNode[]) => setLayersOrder(next)}
                  style={{ listStyle: 'none', display: 'flex', flexDirection: 'column', gap: 7 }}
                >
                  {activeAsset.layers.map((layer) => {
                    const isSel = layer.id === activeAsset.selectedLayerId;
                    return (
                      <Reorder.Item
                        key={layer.id}
                        value={layer}
                        whileDrag={{
                          scale: 1.03,
                          boxShadow: '0 16px 34px rgba(26, 44, 78, 0.20)',
                          zIndex: 20
                        }}
                        transition={SILK_SPRING}
                        onClick={() => selectLayer(layer.id)}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          gap: 8,
                          padding: '8px 10px',
                          borderRadius: 13,
                          cursor: 'grab',
                          opacity: layer.visible ? 1 : 0.48,
                          background: isSel ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.48)',
                          border: isSel
                            ? '1px solid rgba(76,130,232,0.52)'
                            : '1px solid rgba(255,255,255,0.74)'
                        }}
                      >
                        <GripVertical size={13} style={{ color: 'rgba(27,36,51,0.32)', flexShrink: 0 }} />
                        <span
                          style={{
                            width: 8,
                            height: 8,
                            borderRadius: '50%',
                            background: CAT_COLOR[layer.category] || '#4c82e8',
                            flexShrink: 0
                          }}
                        />
                        <span style={{ flex: 1, fontSize: 12.5, fontWeight: 500 }}>{layer.label}</span>
                        {layer.mask && (
                          <span
                            className="layer-mask-badge"
                            style={{
                              fontSize: 10,
                              padding: '1px 6px',
                              borderRadius: 999,
                              background: 'rgba(76, 130, 232, 0.14)',
                              color: '#2f65d6',
                              fontWeight: 600,
                              flexShrink: 0
                            }}
                          >
                            蒙版
                          </span>
                        )}
                        <button
                          className="pressable"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleLayerVisible(layer.id);
                          }}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            cursor: 'pointer',
                            color: 'var(--ink-soft)',
                            padding: 3,
                            borderRadius: 6
                          }}
                          title={layer.visible ? '隐藏该层' : '显示该层'}
                        >
                          {layer.visible ? <Eye size={13} /> : <EyeOff size={13} />}
                        </button>
                        <button
                          className="pressable"
                          onPointerDown={(e) => e.stopPropagation()}
                          onClick={(e) => {
                            e.stopPropagation();
                            removeLayer(layer.id);
                          }}
                          style={{
                            border: 'none',
                            background: 'transparent',
                            cursor: 'pointer',
                            color: 'var(--ink-soft)',
                            padding: 3,
                            borderRadius: 6
                          }}
                          title="删除该层"
                        >
                          <Trash2 size={13} />
                        </button>
                      </Reorder.Item>
                    );
                  })}
                </Reorder.Group>
              )}
            </div>

            {activeAsset && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 5, paddingTop: 4 }}>
                {QUICK_ADD_LAYERS.map((t) => (
                  <button
                    key={t.cat}
                    className="param-pill-btn pressable"
                    onClick={() => addNewLayer(t.cat)}
                    style={{ fontSize: 11, padding: '3px 8px' }}
                  >
                    + {t.label}
                  </button>
                ))}
              </div>
            )}
          </motion.div>
        )}

        {/* 底部时光回退轴与发光曲线 AI 实验分支（对齐 10 标杆图） */}
        {leftDrawer === 'history' && (
          <motion.div
            key="drawer-history"
            className="glass-panel no-drag"
            initial={{ opacity: 0, y: 26, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 26, scale: 0.95 }}
            transition={SILK_SPRING}
            style={{
              position: 'fixed',
              left: '50%',
              x: '-50%',
              bottom: 22,
              transformOrigin: 'bottom center',
              zIndex: 46,
              width: 'min(748px, 76vw)',
              borderRadius: 24,
              padding: '17px 22px 18px',
              display: 'flex',
              flexDirection: 'column',
              gap: 12
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                <span style={{ fontSize: 15.5, fontWeight: 600, letterSpacing: '-0.015em' }}>历史回退</span>
                <span style={{ fontSize: 11.5, color: 'var(--ink-soft)' }}>
                  点击节点即时时光倒流
                </span>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                {!activeAiBranch && activeAsset && (
                  <button
                    className="hist-pill-btn pressable"
                    onClick={() => {
                      setLeftDrawer('none');
                      requestAiDemo('clear');
                    }}
                  >
                    <Sparkles size={12} style={{ color: 'var(--accent)' }} />
                    试试 AI 分支
                  </button>
                )}
                <button
                  className="hist-pill-btn pressable"
                  onClick={handleSaveSnapshot}
                  disabled={!activeAsset}
                >
                  <Plus size={13} />
                  存快照
                </button>
                <button
                  className="mini-icon-btn pressable"
                  onClick={() => setLeftDrawer('none')}
                  style={{ borderRadius: '50%' }}
                >
                  <X size={13} />
                </button>
              </div>
            </div>

            {commits.length === 0 ? (
              <div style={{ fontSize: 12.5, color: 'var(--ink-soft)', padding: '16px 0' }}>
                导入照片后将自动记录每一步操作轨迹
              </div>
            ) : (
              <div style={{ overflowX: 'auto', paddingBottom: 4 }}>
                <div
                  style={{
                    position: 'relative',
                    width: graphWidth,
                    height: activeAiBranch ? 178 : 102
                  }}
                >
                  {/* 主干连线 + 10 标杆同款冰蓝琥珀发光 S 曲线分支 */}
                  <svg
                    width={graphWidth}
                    height={activeAiBranch ? 178 : 102}
                    style={{ position: 'absolute', inset: 0, pointerEvents: 'none', overflow: 'visible' }}
                  >
                    <defs>
                      <linearGradient id="prismBranchGrad" x1="0%" y1="100%" x2="100%" y2="0%">
                        <stop offset="0%" stopColor="#f2b262" />
                        <stop offset="52%" stopColor="#87bfff" />
                        <stop offset="100%" stopColor="#69abff" />
                      </linearGradient>
                      <filter id="prismBranchGlow" x="-30%" y="-30%" width="160%" height="160%">
                        <feGaussianBlur stdDeviation="3.5" result="b" />
                        <feMerge>
                          <feMergeNode in="b" />
                          <feMergeNode in="SourceGraphic" />
                        </feMerge>
                      </filter>
                    </defs>

                    {commits.length > 1 && (
                      <line
                        x1={startX}
                        y1={mainY}
                        x2={startX + (commits.length - 1) * stepX}
                        y2={mainY}
                        stroke="rgba(42, 60, 92, 0.24)"
                        strokeWidth={2}
                      />
                    )}

                    {activeAiBranch && (() => {
                      const baseIdx = Math.min(commits.length - 1, activeAiBranch.baseCursor);
                      const bx0 = startX + baseIdx * stepX;
                      const bx1 = bx0 + Math.max(118, stepX * 0.92);
                      const d = `M ${bx0 + 26} ${mainY} C ${bx0 + 74} ${mainY}, ${bx1 - 74} ${branchY}, ${bx1 - 28} ${branchY}`;
                      return (
                        <path
                          d={d}
                          fill="none"
                          stroke="url(#prismBranchGrad)"
                          strokeWidth={3}
                          strokeLinecap="round"
                          filter="url(#prismBranchGlow)"
                        />
                      );
                    })()}
                  </svg>

                  {/* 发光 AI 实验分支节点 + 合并 / 退回胶囊 */}
                  {activeAiBranch && (() => {
                    const baseIdx = Math.min(commits.length - 1, activeAiBranch.baseCursor);
                    const bx0 = startX + baseIdx * stepX;
                    const bx1 = bx0 + Math.max(118, stepX * 0.92);
                    const branchThumb =
                      activeAiBranch.thumbnailDataUrl ||
                      (renderedFrame
                        ? rgbaToDataUrl(renderedFrame.rgba, renderedFrame.width, renderedFrame.height, 140)
                        : activeAsset?.commits[0]?.thumbnailDataUrl);
                    return (
                      <>
                        <div
                          className="hist-node ai-branch"
                          style={{
                            position: 'absolute',
                            left: bx1,
                            top: branchY,
                            transform: 'translate(-50%, -50%)'
                          }}
                        >
                          <div className="hist-thumb-box">
                            <img
                              src={branchThumb}
                              alt=""
                              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                            />
                          </div>
                          <span style={{ fontSize: 11.5, fontWeight: 600, color: '#2458be', whiteSpace: 'nowrap' }}>
                            {activeAiBranch.name}
                          </span>
                        </div>

                        <div
                          style={{
                            position: 'absolute',
                            left: bx1 + 44,
                            top: branchY - 10,
                            transform: 'translateY(-50%)',
                            display: 'flex',
                            alignItems: 'center',
                            gap: 7
                          }}
                        >
                          <button className="hist-pill-btn primary pressable" onClick={handleMergeBranch}>
                            落实
                          </button>
                          <button className="hist-pill-btn pressable" onClick={handleDiscardBranch}>
                            退回
                          </button>
                        </div>
                      </>
                    );
                  })()}

                  {/* 主干缩略图节点 */}
                  {commits.map((c, idx) => {
                    const isCur = idx === activeAsset!.commitCursor && !activeAiBranch;
                    return (
                      <div
                        key={c.id}
                        className={`hist-node ${isCur ? 'active' : ''}`}
                        onClick={() => checkoutCommit(c.id)}
                        style={{
                          position: 'absolute',
                          left: startX + idx * stepX,
                          top: mainY,
                          transform: 'translate(-50%, -50%)',
                          opacity: idx > activeAsset!.commitCursor ? 0.52 : 1
                        }}
                      >
                        <div className="hist-thumb-box">
                          <img
                            src={c.thumbnailDataUrl || activeAsset!.commits[0]?.thumbnailDataUrl}
                            alt=""
                            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                          />
                        </div>
                        <span
                          style={{
                            fontSize: 11.5,
                            fontWeight: isCur ? 600 : 500,
                            color: isCur ? 'var(--accent)' : 'var(--ink)',
                            whiteSpace: 'nowrap'
                          }}
                        >
                          {c.summary}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* 已保存的版本快照列表 */}
            {activeAsset && activeAsset.snapshots.length > 0 && (
              <div
                style={{
                  borderTop: '1px solid rgba(40,56,82,0.1)',
                  paddingTop: 10,
                  display: 'flex',
                  alignItems: 'center',
                  gap: 10,
                  overflowX: 'auto'
                }}
              >
                <span style={{ fontSize: 11.5, color: 'var(--ink-soft)', whiteSpace: 'nowrap' }}>
                  版本快照
                </span>
                {activeAsset.snapshots.map((snap) => (
                  <div
                    key={snap.id}
                    className="hist-pill-btn pressable"
                    style={{ padding: '4px 10px 4px 5px', fontSize: 11.5 }}
                    onClick={() => {
                      restoreVersionSnapshot(snap.id);
                      showToast(`已切换至「${snap.name}」`);
                    }}
                  >
                    {snap.thumbnailDataUrl && (
                      <img
                        src={snap.thumbnailDataUrl}
                        alt=""
                        style={{ width: 20, height: 20, borderRadius: '50%', objectFit: 'cover' }}
                      />
                    )}
                    <span>{snap.name}</span>
                    <X
                      size={12}
                      style={{ opacity: 0.55 }}
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteVersionSnapshot(snap.id);
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </>
  );
};
