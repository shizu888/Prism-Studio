import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Blend,
  Contrast,
  Crop,
  Download,
  Droplet,
  Expand,
  Grid3x3,
  History,
  Maximize2,
  Palette,
  Search,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Undo2,
  Wand2
} from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { AiDemoPresetKey } from '@shared/types';
import { usePrismStore } from '../store/prismStore';
import { PILL_SPRING, SILK_SPRING } from '../utils/motionPhysics';

interface CommandItem {
  id: string;
  label: string;
  hint: string;
  keywords: string;
  icon: React.ReactNode;
  run: () => void;
}

export const SpotlightModal: React.FC = () => {
  const open = usePrismStore((s) => s.spotlightOpen);
  const setOpen = usePrismStore((s) => s.setSpotlightOpen);
  const activeAssetId = usePrismStore((s) => s.activeAssetId);
  const assets = usePrismStore((s) => s.assets);
  const setViewMode = usePrismStore((s) => s.setViewMode);
  const setRenderQuality = usePrismStore((s) => s.setRenderQuality);
  const renderQuality = usePrismStore((s) => s.renderQuality);
  const setIslandPanel = usePrismStore((s) => s.setIslandPanel);
  const setLeftDrawer = usePrismStore((s) => s.setLeftDrawer);
  const requestAiDemo = usePrismStore((s) => s.requestAiDemo);
  const setWorkspaceSection = usePrismStore((s) => s.setWorkspaceSection);
  const undo = usePrismStore((s) => s.undo);
  const showToast = usePrismStore((s) => s.showToast);

  const [query, setQuery] = useState('');
  const [selectedIdx, setSelectedIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const commands = useMemo<CommandItem[]>(() => {
    const needImg = (fn: () => void) => () => {
      if (!activeAssetId) {
        showToast('请先拖入一张照片');
        return;
      }
      fn();
    };
    return [
      {
        id: 'ai_clear',
        label: '智能一键通透演出',
        hint: '发光指针演示',
        keywords: 'ai zhineng tongtou 智能 通透 演示 自动 调参',
        icon: <Sparkles size={15} />,
        run: needImg(() => requestAiDemo('clear'))
      },
      {
        id: 'hsl_refine',
        label: 'HSL 八色精调',
        hint: '调色 · 精调',
        keywords: 'hsl jingtiao fense sexiang 精调 分色 色相 饱和 明度',
        icon: <SlidersHorizontal size={15} />,
        run: needImg(() => setWorkspaceSection('color', 'refine'))
      },
      {
        id: 'rgb_curve',
        label: 'RGB 光学曲线',
        hint: '调色 · 精调',
        keywords: 'curve quxian rgb 曲线 影调 对比',
        icon: <Activity size={15} />,
        run: needImg(() => setWorkspaceSection('color', 'refine'))
      },
      {
        id: 'local_refine',
        label: '局部精修（消除 / 去印 / 磨皮）',
        hint: '精修 · 局部',
        keywords: 'jubu xiaochu quyin mopi mengban 局部 消除 去印 去水印 磨皮 选区 蒙版',
        icon: <Wand2 size={15} />,
        run: needImg(() => setWorkspaceSection('retouch', 'local'))
      },
      {
        id: 'super_res',
        label: '全图高清超分（2× / 4×）',
        hint: '精修 · 超分',
        keywords: 'chaofen chaoqing 2x 4x super 超分 超清 放大 细节',
        icon: <Expand size={15} />,
        run: needImg(() => setWorkspaceSection('retouch', 'super_res'))
      },
      {
        id: 'adjust',
        label: '基础调色（亮度/对比/曝光/饱和/高光）',
        hint: '调色 · 基础',
        keywords: 'tiaose liangdu duibi baoguang gaoguang 调色 亮度 对比 曝光 饱和 高光 阴影',
        icon: <Sun size={15} />,
        run: needImg(() => setWorkspaceSection('color', 'basic'))
      },
      {
        id: 'lut_grade',
        label: '电影色调 3D LUT / 导入 .cube',
        hint: '风格 · 色调',
        keywords: 'lut cube sediao dianying 色调 电影 胶片 滤镜',
        icon: <Sparkles size={15} />,
        run: needImg(() => setWorkspaceSection('style', 'lut'))
      },
      {
        id: 'vintage',
        label: '风格特效（素描/油画/卡通/胶片/浮雕/移轴）',
        hint: '风格 · 特效',
        keywords: 'jiaopian fengge texiao 怀旧 胶片 滤镜 素描 油画 卡通 移轴',
        icon: <Sparkles size={15} />,
        run: needImg(() => setWorkspaceSection('style', 'effect'))
      },
      {
        id: 'color_space',
        label: '颜色空间转换（Lab / YCbCr / HSI / HSV）',
        hint: '调色 · 色彩',
        keywords: 'yanse secai lab ycbcr hsi hsv 颜色 色彩 灰度',
        icon: <Palette size={15} />,
        run: needImg(() => setWorkspaceSection('color', 'color_space'))
      },
      {
        id: 'gaussian',
        label: '滤波与边缘（柔化 / 锐化 / Sobel / Canny / 加噪）',
        hint: '处理 · 滤波',
        keywords: 'gaosi rouhua ruihua lvbo sobel canny 高斯 柔化 模糊 锐化 滤波 边缘 线稿 加噪',
        icon: <Droplet size={15} />,
        run: needImg(() => setWorkspaceSection('process', 'filter'))
      },
      {
        id: 'threshold',
        label: '智能黑白分割（手动 / Otsu / 自适应）',
        hint: '处理 · 分割',
        keywords: 'fenge erzhihua otsu 分割 黑白 二值化 阈值',
        icon: <Contrast size={15} />,
        run: needImg(() => setWorkspaceSection('process', 'threshold'))
      },
      {
        id: 'morphology',
        label: '形态修整（腐蚀 / 膨胀 / 开闭 / 顶帽 / 黑帽）',
        hint: '处理 · 形态',
        keywords: 'xingtai fushi pengzhang dingmao heimao 修整 腐蚀 膨胀 形态学 顶帽 黑帽',
        icon: <Grid3x3 size={15} />,
        run: needImg(() => setWorkspaceSection('process', 'morphology'))
      },
      {
        id: 'merge',
        label: '图像合并（双图叠加与混合模式）',
        hint: '构图 · 合并',
        keywords: 'hebing diejia 合并 叠加 透明度',
        icon: <Blend size={15} />,
        run: needImg(() => setWorkspaceSection('compose', 'merge'))
      },
      {
        id: 'geometry',
        label: '无损裁剪、弧形旋转与分辨率',
        hint: '构图 · 变形',
        keywords: 'caijian xuanzhuan fanzhuan fenbianlv 裁剪 旋转 翻转 变形 分辨率',
        icon: <Crop size={15} />,
        run: needImg(() => setWorkspaceSection('compose', 'geometry'))
      },
      {
        id: 'slider',
        label: '发光滑线对比视图',
        hint: '滑线',
        keywords: 'huaxian duibi 滑线 对比',
        icon: <Maximize2 size={15} />,
        run: () => setViewMode('split_slider')
      },
      {
        id: 'split_side',
        label: '左右并列原图对比视图',
        hint: '并列',
        keywords: 'binglie duibi 并列 左右 对比',
        icon: <Grid3x3 size={15} />,
        run: () => setViewMode('split_side')
      },
      {
        id: 'fullres',
        label: renderQuality === 'full' ? '切回高清流畅预览' : '开启全尺寸原图精算',
        hint: '清晰度',
        keywords: 'quanchicun yuantu 全尺寸 原图 清晰度',
        icon: <Maximize2 size={15} />,
        run: () => setRenderQuality(renderQuality === 'full' ? 'preview' : 'full')
      },
      {
        id: 'history',
        label: '打开历史回退与实验分支',
        hint: '历史',
        keywords: 'lishi huitui 历史 回退 快照 分支',
        icon: <History size={15} />,
        run: () => setLeftDrawer('history')
      },
      {
        id: 'export',
        label: '导出图像 / 保存与打开工程',
        hint: 'Ctrl+S',
        keywords: 'daochu baocun gongcheng 导出 保存 工程 ilab',
        icon: <Download size={15} />,
        run: () => setIslandPanel('export')
      },
      {
        id: 'undo',
        label: '撤销上一步',
        hint: 'Ctrl+Z',
        keywords: 'chexiao undo 撤销',
        icon: <Undo2 size={15} />,
        run: () => undo()
      }
    ];
  }, [activeAssetId, renderQuality]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands.slice(0, 7);
    return commands
      .filter((c) => c.label.toLowerCase().includes(q) || c.keywords.toLowerCase().includes(q))
      .slice(0, 8);
  }, [commands, query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setSelectedIdx(0);
      window.setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open]);

  const exec = (item: CommandItem) => {
    setOpen(false);
    item.run();
  };

  const dispatchNaturalAi = (raw: string) => {
    if (!activeAssetId) {
      showToast('请先拖入一张照片');
      return;
    }
    const api = (window as any).prismAPI;
    setOpen(false);
    if (api?.invokeDshAgent) {
      const store = usePrismStore.getState();
      if (store.dshAgent.running) {
        showToast('正在处理上一条指令，请稍候');
        return;
      }
      const asset = store.assets[activeAssetId];
      setIslandPanel('chat');
      store.upsertAgentBlock({
        id: `user_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        kind: 'user',
        text: raw.trim()
      });
      store.setDshAgentState({
        running: true,
        detail: '正在连接…',
        hasSession: store.dshAgent.hasSession
      });
      void api.invokeDshAgent({
        prompt: raw,
        assetId: activeAssetId,
        assetName: asset?.name,
        imageSize: asset ? `${asset.width}×${asset.height}` : undefined
      });
      return;
    }
    let preset: AiDemoPresetKey = 'clear';
    if (/胶片|暖|复古/.test(raw)) preset = 'film';
    else if (/柔|人|磨皮|肤/.test(raw)) preset = 'portrait';
    requestAiDemo(preset, `AI · ${raw.slice(0, 8)}`, raw);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div
          key="spot-backdrop"
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.2 }}
          onClick={() => setOpen(false)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 75,
            background: 'rgba(20, 28, 42, 0.08)',
            display: 'flex',
            justifyContent: 'center',
            alignItems: 'flex-start',
            paddingTop: 68 /* 对齐 14 标杆：紧贴灵动岛下方 10px */
          }}
        >
          <motion.div
            key="spot-card"
            className="obsidian-surface spotlight-card no-drag"
            initial={{ opacity: 0, scale: 0.94, y: -10 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.95, y: -8 }}
            transition={SILK_SPRING}
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 'min(436px, 86vw)',
              borderRadius: 20,
              overflow: 'hidden',
              padding: 10,
              transformOrigin: 'top center'
            }}
          >
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                padding: '7px 10px 10px',
                borderBottom: '1px solid rgba(255,255,255,0.1)'
              }}
            >
              <Search size={16} style={{ color: 'rgba(255,255,255,0.68)' }} />
              <input
                ref={inputRef}
                type="text"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setSelectedIdx(0);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Escape') setOpen(false);
                  else if (e.key === 'ArrowDown') {
                    e.preventDefault();
                    setSelectedIdx((i) => Math.min(filtered.length - 1, i + 1));
                  } else if (e.key === 'ArrowUp') {
                    e.preventDefault();
                    setSelectedIdx((i) => Math.max(0, i - 1));
                  } else if (e.key === 'Enter') {
                    if (filtered[selectedIdx]) exec(filtered[selectedIdx]);
                    else if (query.trim()) dispatchNaturalAi(query.trim());
                  }
                }}
                placeholder="搜索功能，或直接输入修图指令回车…"
                style={{
                  flex: 1,
                  border: 'none',
                  background: 'transparent',
                  color: '#fff',
                  fontSize: 14,
                  outline: 'none'
                }}
              />
              <span style={{ display: 'inline-flex', gap: 4, fontSize: 10.5, color: 'rgba(255,255,255,0.62)' }}>
                <kbd
                  style={{
                    fontFamily: 'inherit',
                    padding: '2px 6px',
                    borderRadius: 6,
                    background: 'rgba(255,255,255,0.08)',
                    border: '1px solid rgba(255,255,255,0.16)'
                  }}
                >
                  Ctrl
                </kbd>
                <kbd
                  style={{
                    fontFamily: 'inherit',
                    padding: '2px 6px',
                    borderRadius: 6,
                    background: 'rgba(255,255,255,0.08)',
                    border: '1px solid rgba(255,255,255,0.16)'
                  }}
                >
                  K
                </kbd>
              </span>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 7 }}>
              {filtered.length === 0 && !query.trim() && (
                <div style={{ padding: 16, textAlign: 'center', fontSize: 12.5, opacity: 0.55 }}>
                  没有找到匹配的功能
                </div>
              )}
              {filtered.length === 0 && query.trim().length > 0 && (
                <button
                  className="spot-item pressable"
                  onClick={() => dispatchNaturalAi(query.trim())}
                  style={{
                    position: 'relative',
                    width: '100%',
                    border: 'none',
                    borderRadius: 11,
                    padding: '9px 12px',
                    background: 'rgba(76, 130, 232, 0.18)',
                    borderLeft: '2px solid rgba(120, 170, 255, 0.85)',
                    color: '#fff',
                    fontSize: 13.5,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    textAlign: 'left'
                  }}
                >
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 11 }}>
                    <span style={{ opacity: 0.85, display: 'grid', placeItems: 'center' }}>
                      <Sparkles size={15} />
                    </span>
                    <span>智能执行：「{query.trim()}」</span>
                  </span>
                  <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.6)', whiteSpace: 'nowrap' }}>
                    回车发送
                  </span>
                </button>
              )}
              {filtered.map((item, idx) => (
                <button
                  key={item.id}
                  className="spot-item pressable"
                  onMouseEnter={() => setSelectedIdx(idx)}
                  onClick={() => exec(item)}
                  style={{
                    position: 'relative',
                    width: '100%',
                    border: 'none',
                    borderRadius: 11,
                    padding: '9px 12px',
                    background: 'transparent',
                    color: '#fff',
                    fontSize: 13.5,
                    cursor: 'pointer',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 12,
                    textAlign: 'left',
                    zIndex: 1
                  }}
                >
                  {idx === selectedIdx && (
                    <motion.span
                      layoutId="spotActiveRow"
                      transition={PILL_SPRING}
                      style={{
                        position: 'absolute',
                        inset: 0,
                        borderRadius: 11,
                        background: 'rgba(255,255,255,0.14)',
                        border: '1px solid rgba(255,255,255,0.10)',
                        zIndex: -1,
                        pointerEvents: 'none'
                      }}
                    />
                  )}
                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 11 }}>
                    <span style={{ opacity: 0.85, display: 'grid', placeItems: 'center' }}>
                      {item.icon}
                    </span>
                    <span>{item.label}</span>
                  </span>
                  <span style={{ fontSize: 11, color: 'rgba(255,255,255,0.44)', whiteSpace: 'nowrap' }}>
                    {item.hint}
                  </span>
                </button>
              ))}
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
};
