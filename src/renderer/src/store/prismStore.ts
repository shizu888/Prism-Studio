import { create } from 'zustand';
import { immer } from 'zustand/middleware/immer';
import {
  LAYER_META,
  type AgentTimelineBlock,
  type AgentTimelineLayout,
  type AiBranchState,
  type AiDemoPresetKey,
  type AssetItem,
  type HistogramData,
  type HistoryCommit,
  type ImageTelemetrySummary,
  type IslandPanelMode,
  type LayerCategory,
  type LayerMaskRef,
  type LayerNode,
  type LeftDrawerMode,
  type LocalAiOpType,
  type MaskBufferData,
  type PatchBufferData,
  type RightPanelTab,
  type SelectionTool,
  type SidecarStatus,
  type ViewMode,
  type WorkspaceGroup,
  type WorkspaceSubTab
} from '@shared/types';
import { computeMaskBbox } from '../engine/imageUtils';

const cloneLayers = (layers: LayerNode[]): LayerNode[] =>
  JSON.parse(JSON.stringify(layers)) as LayerNode[];

export interface ToastNotice {
  id: number;
  text: string;
}

/** 光学揭示（磨砂揭幕）状态：全局 / 局部两种揭幕方式 */
export interface OpticalRevealState {
  mode: 'none' | 'global' | 'local';
  blur: number; // 0..32 目标模糊半径
  maskId?: string;
  dominantColors: [string, string, string];
  active: boolean;
}

/** 智能点选（SAM 提示点） */
export interface SmartClickPoint {
  x: number;
  y: number;
  label: 0 | 1;
}

const DEFAULT_DOMINANT_COLORS: [string, string, string] = ['#d8b998', '#607a94', '#2e3a48'];

const idleOpticalReveal = (): OpticalRevealState => ({
  mode: 'none',
  blur: 0,
  maskId: undefined,
  dominantColors: [...DEFAULT_DOMINANT_COLORS] as [string, string, string],
  active: false
});

const clamp = (v: number, min: number, max: number): number =>
  Math.max(min, Math.min(max, Number.isFinite(v) ? v : min));

export const WORKSPACE_GROUP_SUBTABS: Record<
  WorkspaceGroup,
  Array<{ id: WorkspaceSubTab; label: string }>
> = {
  color: [
    { id: 'basic', label: '基础' },
    { id: 'refine', label: '精调' },
    { id: 'color_space', label: '色彩' }
  ],
  retouch: [
    { id: 'local', label: '局部' },
    { id: 'super_res', label: '超分' }
  ],
  style: [
    { id: 'lut', label: '色调' },
    { id: 'effect', label: '特效' }
  ],
  compose: [
    { id: 'geometry', label: '变形' },
    { id: 'merge', label: '合并' }
  ],
  process: [
    { id: 'filter', label: '滤波' },
    { id: 'threshold', label: '分割' },
    { id: 'morphology', label: '形态' }
  ]
};

export const groupForSubTab = (sub: WorkspaceSubTab): WorkspaceGroup => {
  for (const [g, list] of Object.entries(WORKSPACE_GROUP_SUBTABS) as Array<
    [WorkspaceGroup, Array<{ id: WorkspaceSubTab; label: string }>]
  >) {
    if (list.some((item) => item.id === sub)) return g;
  }
  return 'color';
};

export const sectionForLayer = (
  layer: Pick<LayerNode, 'category' | 'params'>
): { group: WorkspaceGroup; subTab: WorkspaceSubTab } => {
  switch (layer.category) {
    case 'adjust':
      return { group: 'color', subTab: 'basic' };
    case 'hsl':
    case 'curve':
      return { group: 'color', subTab: 'refine' };
    case 'color_space':
      return { group: 'color', subTab: 'color_space' };
    case 'local_ai':
      return layer.params?.op === 'super_res'
        ? { group: 'retouch', subTab: 'super_res' }
        : { group: 'retouch', subTab: 'local' };
    case 'style':
      return layer.params?.styleMode === 'lut'
        ? { group: 'style', subTab: 'lut' }
        : { group: 'style', subTab: 'effect' };
    case 'geometry':
      return { group: 'compose', subTab: 'geometry' };
    case 'merge':
      return { group: 'compose', subTab: 'merge' };
    case 'filter':
      return { group: 'process', subTab: 'filter' };
    case 'threshold':
      return { group: 'process', subTab: 'threshold' };
    case 'morphology':
      return { group: 'process', subTab: 'morphology' };
  }
};

export const layerMatchesSubTab = (
  layer: Pick<LayerNode, 'category' | 'params'>,
  sub: WorkspaceSubTab
): boolean => {
  const sec = sectionForLayer(layer);
  return sec.subTab === sub;
};

/** 兼容旧三段分页字段（供 AI 演出 / MCP 桥接同步读取） */
const rightTabForSubTab = (sub: WorkspaceSubTab): RightPanelTab => {
  if (sub === 'refine') return 'refine';
  if (sub === 'local') return 'local';
  return 'basic';
};

/** 仅依赖提交所需字段，兼容 Immer 草稿（Draft<AssetItem>）传入 */
type CommitHost = {
  layers: LayerNode[];
  commits: HistoryCommit[];
  commitCursor: number;
};

const pushCommit = (
  a: CommitHost,
  summary: string,
  source: 'user' | 'ai' = 'user',
  thumbUrl?: string
): void => {
  a.commits = a.commits.slice(0, a.commitCursor + 1);
  a.commits.push({
    id: crypto.randomUUID(),
    timestamp: Date.now(),
    source,
    summary,
    thumbnailDataUrl: thumbUrl,
    layersSnapshot: cloneLayers(a.layers)
  });
  if (a.commits.length > 50) a.commits.shift();
  a.commitCursor = a.commits.length - 1;
};

interface PrismStore {
  // 场景与外壳状态
  appStage: 'opening' | 'home' | 'melting' | 'workspace';
  renderQuality: 'preview' | 'full';
  cloudMotion: boolean;
  audioMuted: boolean;
  viewMode: ViewMode;
  sliderRatio: number;
  eyedropperActive: boolean;
  leftDrawer: LeftDrawerMode;
  islandPanel: IslandPanelMode;
  paramsCollapsed: boolean;
  rightTab: RightPanelTab;
  workspaceGroup: WorkspaceGroup;
  workspaceSubTab: WorkspaceSubTab;
  spotlightOpen: boolean;
  toast: ToastNotice | null;
  demoOverlayActive: boolean;
  demoNodeId: string | null;
  aiCommitSeq: number;
  closingCreditsVisible: boolean;
  voiceLoopState: 'idle' | 'listening' | 'processing' | 'done';
  voiceEnergy: number;

  // 素材与操作栈
  assets: Record<string, AssetItem>;
  assetOrder: string[];
  activeAssetId: string | null;

  // 实时渲染输出（不存 Immer 代理中避免大数组拷贝开销，直接浅替换）
  renderedFrame: { width: number; height: number; rgba: Uint8ClampedArray } | null;
  histogram: HistogramData | null;
  computedThreshold: number | null;
  telemetry: ImageTelemetrySummary | null;
  isRendering: boolean;
  cvReady: boolean;
  previewScale: number;

  // 选区蒙版与局部 AI 状态
  activeMaskId: string | null;
  maskVersion: number;
  selectionTool: SelectionTool;
  brushMode: 'add' | 'erase';
  brushSize: number;
  maskFeather: number;
  smartClickPoints: SmartClickPoint[];
  localOpRunning: boolean;
  localBrushHighlightSeq: number;
  opticalReveal: OpticalRevealState;

  // 本地智能引擎（sidecar）状态
  sidecarStatus: SidecarStatus;
  sidecarMessage: string;
  sidecarSlots: Record<string, boolean>;

  // 真实多轮控图状态（Agent 名称不出现在界面）
  dshAgent: {
    running: boolean;
    detail: string;
    lastReply: string | null;
    hasSession: boolean;
  };
  agentBlocks: AgentTimelineBlock[];
  agentTimelineLayout: AgentTimelineLayout;

  // AI 演出与实验分支状态
  aiBranch: AiBranchState | null;
  aiDemoRequest: {
    seq: number;
    preset: AiDemoPresetKey;
    label?: string;
    customPrompt?: string;
  } | null;
  aiInterruptSeq: number;
  aiActiveSliderKey: string | null;
  preBranchViewMode: ViewMode | null;

  // 动作
  setAppStage: (stage: PrismStore['appStage']) => void;
  setRenderQuality: (q: 'preview' | 'full') => void;
  toggleCloudMotion: () => void;
  toggleAudioMuted: () => void;
  setViewMode: (mode: ViewMode) => void;
  setSliderRatio: (r: number) => void;
  toggleEyedropper: () => void;
  setLeftDrawer: (drawer: LeftDrawerMode) => void;
  setIslandPanel: (panel: IslandPanelMode) => void;
  setParamsCollapsed: (v: boolean) => void;
  setRightTab: (tab: RightPanelTab) => void;
  setWorkspaceGroup: (group: WorkspaceGroup) => void;
  setWorkspaceSubTab: (subTab: WorkspaceSubTab) => void;
  setWorkspaceSection: (group: WorkspaceGroup, subTab?: WorkspaceSubTab) => void;
  setSpotlightOpen: (v: boolean) => void;
  showToast: (text: string) => void;
  setDemoOverlayActive: (v: boolean) => void;
  setDemoNodeId: (id: string | null) => void;
  setClosingCreditsVisible: (v: boolean) => void;
  setVoiceLoopState: (state: 'idle' | 'listening' | 'processing' | 'done') => void;
  setVoiceEnergy: (v: number) => void;

  // 素材管理
  addAssets: (items: AssetItem[], activateFirst?: boolean) => void;
  setActiveAsset: (id: string) => void;
  removeAsset: (id: string) => void;
  loadProjectAssets: (items: AssetItem[], activeId: string | null) => void;

  // 非破坏式操作栈
  addOrSelectLayer: (category: LayerCategory, extraParams?: Record<string, any>) => string | null;
  addNewLayer: (category: LayerCategory, extraParams?: Record<string, any>) => string | null;
  ensureLayer: (
    category: LayerCategory,
    opts?: {
      select?: boolean;
      skipHistory?: boolean;
      initialParams?: Record<string, any>;
      matchSubTab?: WorkspaceSubTab;
    }
  ) => string | null;
  selectLayer: (layerId: string | null) => void;
  updateLayerParams: (layerId: string, patch: Record<string, any>, commitHistory?: boolean) => void;
  commitHistorySnapshot: (summary: string, thumbUrl?: string) => void;
  resetLayerParams: (layerId: string) => void;
  toggleLayerVisible: (layerId: string) => void;
  reorderLayer: (fromIdx: number, toIdx: number) => void;
  setLayersOrder: (orderedLayers: LayerNode[]) => void;
  removeLayer: (layerId: string) => void;
  clearLayers: () => void;
  copyRecipeToAllAssets: () => number;

  // 选区蒙版与局部 AI
  setSelectionTool: (tool: SelectionTool) => void;
  setBrushMode: (mode: 'add' | 'erase') => void;
  setBrushSize: (size: number) => void;
  setMaskFeather: (feather: number) => void;
  setSmartClickPoints: (points: SmartClickPoint[]) => void;
  addSmartClickPoint: (point: SmartClickPoint) => void;
  clearSmartClickPoints: () => void;
  upsertActiveMask: (mask: MaskBufferData) => void;
  invertActiveMask: () => void;
  clearActiveMask: () => void;
  bindActiveMaskToLayer: (layerId: string, unbind?: boolean) => boolean;
  updateLayerMaskRef: (
    layerId: string,
    patch: Partial<LayerMaskRef>,
    commitHistory?: boolean
  ) => void;
  applyLocalAiPatchPreview: (opts: {
    op: LocalAiOpType;
    label: string;
    patch: PatchBufferData;
    maskRef?: LayerMaskRef;
    scaleFactor?: 2 | 4;
    texturePreserve?: number;
    replaceLayerId?: string;
  }) => string | null;
  setLocalOpRunning: (v: boolean) => void;
  pulseLocalBrushGuide: () => void;

  // 光学揭示
  setOpticalReveal: (patch: Partial<OpticalRevealState>) => void;
  clearOpticalReveal: () => void;

  // 预览与本地引擎
  setPreviewScale: (scale: number) => void;
  setSidecarInfo: (info: {
    status: SidecarStatus;
    message?: string;
    slots?: Record<string, boolean>;
  }) => void;
  setDshAgentState: (
    patch: Partial<{
      running: boolean;
      detail: string;
      lastReply: string | null;
      hasSession: boolean;
    }>
  ) => void;
  upsertAgentBlock: (block: AgentTimelineBlock) => void;
  patchAgentBlock: (id: string, patch: Partial<AgentTimelineBlock>) => void;
  clearAgentBlocks: () => void;
  setAgentTimelineLayout: (layout: AgentTimelineLayout) => void;

  // 撤销、重做、时光回退与版本快照
  undo: () => void;
  redo: () => void;
  checkoutCommit: (commitId: string) => void;
  saveVersionSnapshot: (name: string, thumbUrl?: string) => void;
  restoreVersionSnapshot: (snapshotId: string) => void;
  deleteVersionSnapshot: (snapshotId: string) => void;

  // AI 实验分支与演出控制
  requestAiDemo: (preset: AiDemoPresetKey, label?: string, customPrompt?: string) => void;
  clearAiDemoRequest: () => void;
  interruptAiChoreography: () => void;
  startAiBranch: (
    name: string,
    mode?: 'global' | 'local',
    localOpLabel?: string
  ) => void;
  finishAiBranch: (thumbUrl?: string) => void;
  acceptAiBranch: (thumbUrl?: string) => void;
  discardAiBranch: () => void;
  setAiActiveSliderKey: (key: string | null) => void;

  // 渲染结果更新
  setRenderedOutput: (
    frame: { width: number; height: number; rgba: Uint8ClampedArray } | null,
    histogram: HistogramData | null,
    computedThreshold?: number,
    telemetry?: ImageTelemetrySummary
  ) => void;
  setIsRendering: (v: boolean) => void;
  setCvReady: (v: boolean) => void;
}

let toastSeq = 1;

export const usePrismStore = create<PrismStore>()(
  immer((set, get) => ({
    appStage: 'opening',
    renderQuality: 'preview',
    cloudMotion: true,
    audioMuted: false,
    viewMode: 'result',
    sliderRatio: 0.5,
    eyedropperActive: false,
    leftDrawer: 'none',
    islandPanel: 'idle',
    paramsCollapsed: false,
    rightTab: 'basic',
    workspaceGroup: 'color',
    workspaceSubTab: 'basic',
    spotlightOpen: false,
    toast: null,
    demoOverlayActive: false,
    demoNodeId: null,
    aiCommitSeq: 0,
    closingCreditsVisible: false,
    voiceLoopState: 'idle',
    voiceEnergy: 0,

    assets: {},
    assetOrder: [],
    activeAssetId: null,

    renderedFrame: null,
    histogram: null,
    computedThreshold: null,
    telemetry: null,
    isRendering: false,
    cvReady: false,
    previewScale: 1.0,

    activeMaskId: null,
    maskVersion: 0,
    selectionTool: 'brush',
    brushMode: 'add',
    brushSize: 28,
    maskFeather: 10,
    smartClickPoints: [],
    localOpRunning: false,
    localBrushHighlightSeq: 0,
    opticalReveal: idleOpticalReveal(),

    sidecarStatus: 'starting',
    sidecarMessage: '本地智能引擎正在后台预热',
    sidecarSlots: {},

    dshAgent: {
      running: false,
      detail: '',
      lastReply: null,
      hasSession: false
    },
    agentBlocks: [],
    agentTimelineLayout: (() => {
      try {
        const saved = localStorage.getItem('prism.agentTimelineLayout');
        return saved === 'below' ? 'below' : 'island';
      } catch {
        return 'island';
      }
    })(),

    aiBranch: null,
    aiDemoRequest: null,
    aiInterruptSeq: 0,
    aiActiveSliderKey: null,
    preBranchViewMode: null,

    setAppStage: (stage) => set((s) => { s.appStage = stage; }),
    setRenderQuality: (q) => set((s) => { s.renderQuality = q; }),
    toggleCloudMotion: () => set((s) => { s.cloudMotion = !s.cloudMotion; }),
    toggleAudioMuted: () => set((s) => { s.audioMuted = !s.audioMuted; }),
    setViewMode: (mode) => set((s) => { s.viewMode = mode; }),
    setSliderRatio: (r) => set((s) => { s.sliderRatio = Math.max(0.02, Math.min(0.98, r)); }),
    toggleEyedropper: () => set((s) => { s.eyedropperActive = !s.eyedropperActive; }),

    // 互斥浮岛：打开左侧大面板时收拢顶部弹卡（AI 调参态保留不被误关）
    setLeftDrawer: (drawer) =>
      set((s) => {
        s.leftDrawer = s.leftDrawer === drawer ? 'none' : drawer;
        if (s.leftDrawer !== 'none') {
          if (s.islandPanel !== 'ai_tuning') s.islandPanel = 'idle';
        }
      }),
    setIslandPanel: (panel) =>
      set((s) => {
        s.islandPanel = s.islandPanel === panel ? (s.aiBranch ? 'ai_tuning' : 'idle') : panel;
        if (s.islandPanel !== 'idle' && s.islandPanel !== 'ai_tuning') {
          s.leftDrawer = 'none';
        }
      }),
    setParamsCollapsed: (v) => set((s) => { s.paramsCollapsed = v; }),
    setRightTab: (tab) =>
      set((s) => {
        s.rightTab = tab;
        s.workspaceGroup = tab === 'local' ? 'retouch' : 'color';
        s.workspaceSubTab = tab;
        s.paramsCollapsed = false;
      }),
    setWorkspaceGroup: (group) =>
      set((s) => {
        s.workspaceGroup = group;
        const subs = WORKSPACE_GROUP_SUBTABS[group];
        if (!subs.some((x) => x.id === s.workspaceSubTab)) {
          s.workspaceSubTab = subs[0].id;
        }
        s.rightTab = rightTabForSubTab(s.workspaceSubTab);
        s.paramsCollapsed = false;
        // 浏览不改图：若当前照片已有匹配层则顺带选中，否则保持原样不建层
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (a) {
          const cur = a.layers.find((l) => l.id === a.selectedLayerId);
          if (!cur || !layerMatchesSubTab(cur, s.workspaceSubTab)) {
            for (let i = a.layers.length - 1; i >= 0; i--) {
              if (layerMatchesSubTab(a.layers[i], s.workspaceSubTab)) {
                a.selectedLayerId = a.layers[i].id;
                break;
              }
            }
          }
        }
      }),
    setWorkspaceSubTab: (subTab) =>
      set((s) => {
        s.workspaceGroup = groupForSubTab(subTab);
        s.workspaceSubTab = subTab;
        s.rightTab = rightTabForSubTab(subTab);
        s.paramsCollapsed = false;
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (a) {
          const cur = a.layers.find((l) => l.id === a.selectedLayerId);
          if (!cur || !layerMatchesSubTab(cur, subTab)) {
            for (let i = a.layers.length - 1; i >= 0; i--) {
              if (layerMatchesSubTab(a.layers[i], subTab)) {
                a.selectedLayerId = a.layers[i].id;
                break;
              }
            }
          }
        }
      }),
    setWorkspaceSection: (group, subTab) =>
      set((s) => {
        const targetSub = subTab ?? WORKSPACE_GROUP_SUBTABS[group][0].id;
        s.workspaceGroup = group;
        s.workspaceSubTab = targetSub;
        s.rightTab = rightTabForSubTab(targetSub);
        s.paramsCollapsed = false;
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (a) {
          const cur = a.layers.find((l) => l.id === a.selectedLayerId);
          if (!cur || !layerMatchesSubTab(cur, targetSub)) {
            for (let i = a.layers.length - 1; i >= 0; i--) {
              if (layerMatchesSubTab(a.layers[i], targetSub)) {
                a.selectedLayerId = a.layers[i].id;
                break;
              }
            }
          }
        }
      }),
    setSpotlightOpen: (v) => set((s) => { s.spotlightOpen = v; }),
    setDemoOverlayActive: (v) => set((s) => { s.demoOverlayActive = v; }),
    setDemoNodeId: (id) => set((s) => { s.demoNodeId = id; }),
    setClosingCreditsVisible: (v) => set((s) => { s.closingCreditsVisible = v; }),
    setVoiceLoopState: (state) => set((s) => { s.voiceLoopState = state; }),
    setVoiceEnergy: (v) => set((s) => { s.voiceEnergy = Math.max(0, Math.min(1, v)); }),

    showToast: (text) => {
      const id = toastSeq++;
      set((s) => { s.toast = { id, text }; });
      setTimeout(() => {
        set((s) => {
          if (s.toast?.id === id) s.toast = null;
        });
      }, 2400);
    },

    addAssets: (items, activateFirst = true) =>
      set((s) => {
        for (const item of items) {
          s.assets[item.id] = item;
          if (!s.assetOrder.includes(item.id)) {
            s.assetOrder.push(item.id);
          }
        }
        if (activateFirst && items.length > 0) {
          s.activeAssetId = items[0].id;
          s.activeMaskId = null;
          s.smartClickPoints = [];
          s.opticalReveal = idleOpticalReveal();
          s.previewScale = 1.0;
        }
      }),

    setActiveAsset: (id) =>
      set((s) => {
        if (s.assets[id]) {
          s.activeAssetId = id;
          s.activeMaskId = null;
          s.smartClickPoints = [];
          s.opticalReveal = idleOpticalReveal();
          s.previewScale = 1.0;
        }
      }),

    removeAsset: (id) =>
      set((s) => {
        const asset = s.assets[id];
        if (!asset) return;
        URL.revokeObjectURL(asset.originalBlobUrl);
        delete s.assets[id];
        s.assetOrder = s.assetOrder.filter((x) => x !== id);
        if (s.activeAssetId === id) {
          s.activeAssetId = s.assetOrder[0] ?? null;
          s.activeMaskId = null;
          s.smartClickPoints = [];
          s.opticalReveal = idleOpticalReveal();
          s.previewScale = 1.0;
          if (!s.activeAssetId) {
            s.renderedFrame = null;
            s.histogram = null;
            s.telemetry = null;
          }
        }
      }),

    loadProjectAssets: (items, activeId) =>
      set((s) => {
        Object.values(s.assets).forEach((a) => URL.revokeObjectURL(a.originalBlobUrl));
        s.assets = {};
        s.assetOrder = [];
        for (const item of items) {
          s.assets[item.id] = item;
          s.assetOrder.push(item.id);
        }
        s.activeAssetId = activeId && s.assets[activeId] ? activeId : s.assetOrder[0] ?? null;
        s.leftDrawer = 'none';
        s.islandPanel = 'idle';
        s.activeMaskId = null;
        s.smartClickPoints = [];
        s.opticalReveal = idleOpticalReveal();
        s.previewScale = 1.0;
      }),

    addOrSelectLayer: (category, extraParams) => {
      const state = get();
      const asset = state.activeAssetId ? state.assets[state.activeAssetId] : null;
      if (!asset) return null;
      // 若当前选中层就是同类，直接复用；否则新建一层在栈顶
      const existing = asset.layers.find((l) => l.id === asset.selectedLayerId && l.category === category);
      if (existing) {
        const sec = sectionForLayer(existing);
        set((s) => {
          s.paramsCollapsed = false;
          s.workspaceGroup = sec.group;
          s.workspaceSubTab = sec.subTab;
          s.rightTab = rightTabForSubTab(sec.subTab);
        });
        return existing.id;
      }
      return get().addNewLayer(category, extraParams);
    },

    addNewLayer: (category, extraParams) => {
      const state = get();
      const activeId = state.activeAssetId;
      if (!activeId || !state.assets[activeId]) return null;
      const meta = LAYER_META[category];
      const baseAsset = state.assets[activeId];
      const defaults = JSON.parse(JSON.stringify(meta.defaultParams));
      if (category === 'geometry') {
        defaults.resizeWidth = baseAsset.width;
        defaults.resizeHeight = baseAsset.height;
      }
      if (category === 'merge' && !extraParams?.overlayAssetId) {
        const otherId = state.assetOrder.find((id) => id !== activeId) ?? null;
        defaults.overlayAssetId = otherId;
      }
      const newLayer: LayerNode = {
        id: crypto.randomUUID(),
        category,
        label: meta.label,
        visible: true,
        params: { ...defaults, ...(extraParams || {}) }
      };

      const sec = sectionForLayer(newLayer);
      set((s) => {
        const a = s.assets[activeId];
        a.layers.push(newLayer);
        a.selectedLayerId = newLayer.id;
        pushCommit(a, meta.label, 'user');
        s.paramsCollapsed = false;
        s.workspaceGroup = sec.group;
        s.workspaceSubTab = sec.subTab;
        s.rightTab = rightTabForSubTab(sec.subTab);
      });
      return newLayer.id;
    },

    // 复用或创建指定类别的最顶层（用于懒建层与 AI 调参）
    ensureLayer: (category, opts) => {
      const state = get();
      const asset = state.activeAssetId ? state.assets[state.activeAssetId] : null;
      if (!asset) return null;

      const matches = (l: LayerNode) => {
        if (l.category !== category) return false;
        if (opts?.matchSubTab) return layerMatchesSubTab(l, opts.matchSubTab);
        return true;
      };

      // 优先复用当前已选中的匹配层，其次复用栈顶匹配层
      const selectedMatch = asset.layers.find(
        (l) => l.id === asset.selectedLayerId && matches(l)
      );
      let found: LayerNode | undefined = selectedMatch;
      if (!found) {
        for (let i = asset.layers.length - 1; i >= 0; i--) {
          if (matches(asset.layers[i])) {
            found = asset.layers[i];
            break;
          }
        }
      }
      if (found) {
        const foundId = found.id;
        if (opts?.select !== false) {
          const sec = sectionForLayer(found);
          set((s) => {
            const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
            if (!a) return;
            a.selectedLayerId = foundId;
            s.paramsCollapsed = false;
            s.workspaceGroup = sec.group;
            s.workspaceSubTab = sec.subTab;
            s.rightTab = rightTabForSubTab(sec.subTab);
          });
        }
        return foundId;
      }

      const id = crypto.randomUUID();
      const meta = LAYER_META[category];
      const defaults = JSON.parse(JSON.stringify(meta.defaultParams));
      if (category === 'geometry') {
        defaults.resizeWidth = asset.width;
        defaults.resizeHeight = asset.height;
      }
      if (category === 'merge' && !opts?.initialParams?.overlayAssetId) {
        const otherId = state.assetOrder.find((oid) => oid !== asset.id) ?? null;
        defaults.overlayAssetId = otherId;
      }
      const mergedParams = { ...defaults, ...(opts?.initialParams || {}) };
      const label =
        category === 'style' && mergedParams.styleMode === 'lut' ? '色调' : meta.label;
      const created: LayerNode = {
        id,
        category,
        label,
        visible: true,
        params: mergedParams
      };
      const sec = sectionForLayer(created);
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        a.layers.push(created);
        if (opts?.select !== false) {
          a.selectedLayerId = id;
          s.workspaceGroup = sec.group;
          s.workspaceSubTab = sec.subTab;
          s.rightTab = rightTabForSubTab(sec.subTab);
        }
        s.paramsCollapsed = false;
        if (!opts?.skipHistory && !s.aiBranch) {
          pushCommit(a, label, 'user');
        }
      });
      return id;
    },

    selectLayer: (layerId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        a.selectedLayerId = layerId;
        if (layerId) {
          s.paramsCollapsed = false;
          const layer = a.layers.find((l) => l.id === layerId);
          if (layer) {
            const sec = sectionForLayer(layer);
            s.workspaceGroup = sec.group;
            s.workspaceSubTab = sec.subTab;
            s.rightTab = rightTabForSubTab(sec.subTab);
          }
        }
      }),

    updateLayerParams: (layerId, patch, commitHistory = false) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const layer = a.layers.find((l) => l.id === layerId);
        if (!layer) return;
        Object.assign(layer.params, patch);
        if (commitHistory) {
          pushCommit(a, layer.label, 'user');
        }
      }),

    commitHistorySnapshot: (summary, thumbUrl) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        pushCommit(a, summary, 'user', thumbUrl);
      }),

    resetLayerParams: (layerId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const layer = a.layers.find((l) => l.id === layerId);
        if (!layer) return;
        const defaults = JSON.parse(JSON.stringify(LAYER_META[layer.category].defaultParams));
        if (layer.category === 'geometry') {
          defaults.resizeWidth = a.width;
          defaults.resizeHeight = a.height;
        }
        layer.params = defaults;
        pushCommit(a, `复位${layer.label}`, 'user');
      }),

    toggleLayerVisible: (layerId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const layer = a.layers.find((l) => l.id === layerId);
        if (!layer) return;
        layer.visible = !layer.visible;
        pushCommit(a, `${layer.visible ? '开启' : '隐藏'}${layer.label}`, 'user');
      }),

    reorderLayer: (fromIdx, toIdx) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        if (fromIdx < 0 || toIdx < 0 || fromIdx >= a.layers.length || toIdx >= a.layers.length) return;
        const [moved] = a.layers.splice(fromIdx, 1);
        a.layers.splice(toIdx, 0, moved);
        pushCommit(a, `移序${moved.label}`, 'user');
      }),

    setLayersOrder: (orderedLayers) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        a.layers = cloneLayers(orderedLayers);
      }),

    removeLayer: (layerId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const idx = a.layers.findIndex((l) => l.id === layerId);
        if (idx < 0) return;
        const [removed] = a.layers.splice(idx, 1);
        if (a.selectedLayerId === removed.id) {
          a.selectedLayerId = a.layers[a.layers.length - 1]?.id ?? null;
        }
        pushCommit(a, `删除${removed.label}`, 'user');
      }),

    clearLayers: () =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a || a.layers.length === 0) return;
        a.layers = [];
        a.selectedLayerId = null;
        pushCommit(a, '清空', 'user');
      }),

    copyRecipeToAllAssets: () => {
      const state = get();
      const src = state.activeAssetId ? state.assets[state.activeAssetId] : null;
      if (!src) return 0;
      const portable = src.layers.filter((l) => l.category !== 'merge');
      let count = 0;
      set((s) => {
        for (const id of s.assetOrder) {
          if (id === state.activeAssetId) continue;
          const dst = s.assets[id];
          dst.layers = cloneLayers(portable).map((l) => ({ ...l, id: crypto.randomUUID() }));
          dst.selectedLayerId = dst.layers[dst.layers.length - 1]?.id ?? null;
          dst.commits.push({
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            source: 'user',
            summary: '套用配方',
            layersSnapshot: cloneLayers(dst.layers)
          });
          dst.commitCursor = dst.commits.length - 1;
          count++;
        }
      });
      return count;
    },

    /* ---------------- 选区蒙版与局部 AI ---------------- */

    setSelectionTool: (tool) => set((s) => { s.selectionTool = tool; }),
    setBrushMode: (mode) => set((s) => { s.brushMode = mode; }),
    setBrushSize: (size) => set((s) => { s.brushSize = clamp(size, 6, 120); }),
    setMaskFeather: (feather) => set((s) => { s.maskFeather = clamp(feather, 0, 60); }),
    setSmartClickPoints: (points) =>
      set((s) => {
        s.smartClickPoints = points.map((p) => ({ x: p.x, y: p.y, label: p.label }));
      }),
    addSmartClickPoint: (point) =>
      set((s) => {
        s.smartClickPoints.push({ x: point.x, y: point.y, label: point.label });
      }),
    clearSmartClickPoints: () => set((s) => { s.smartClickPoints = []; }),

    upsertActiveMask: (mask) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const entry: MaskBufferData = {
          id: mask.id,
          width: mask.width,
          height: mask.height,
          alpha: mask.alpha,
          bbox: [mask.bbox[0], mask.bbox[1], mask.bbox[2], mask.bbox[3]]
        };
        a.masks[mask.id] = entry;
        s.activeMaskId = mask.id;
        s.maskVersion += 1;
      }),

    invertActiveMask: () =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        const id = s.activeMaskId;
        if (!a || !id) return;
        const mask = a.masks[id];
        if (!mask) return;
        const src = mask.alpha;
        const inverted = new Uint8Array(src.length);
        for (let i = 0; i < inverted.length; i++) {
          inverted[i] = 255 - src[i];
        }
        a.masks[id] = {
          id: mask.id,
          width: mask.width,
          height: mask.height,
          alpha: inverted,
          bbox: computeMaskBbox(inverted, mask.width, mask.height)
        };
        s.maskVersion += 1;
      }),

    clearActiveMask: () =>
      set((s) => {
        s.activeMaskId = null;
        s.smartClickPoints = [];
        s.maskVersion += 1;
      }),

    bindActiveMaskToLayer: (layerId, unbind) => {
      const state = get();
      const asset = state.activeAssetId ? state.assets[state.activeAssetId] : null;
      if (!asset) return false;
      if (!asset.layers.some((l) => l.id === layerId)) return false;

      if (unbind) {
        set((s) => {
          const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
          const layer = a?.layers.find((l) => l.id === layerId);
          if (!a || !layer) return;
          delete layer.mask;
          s.maskVersion += 1;
          if (!s.aiBranch) pushCommit(a, `解除选区：${layer.label}`, 'user');
        });
        return true;
      }

      const maskId = state.activeMaskId;
      if (!maskId) return false;
      const mask = asset.masks[maskId];
      if (!mask) return false;

      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        const layer = a?.layers.find((l) => l.id === layerId);
        const m = a?.masks[maskId];
        if (!a || !layer || !m) return;
        layer.mask = {
          id: m.id,
          feather: s.maskFeather,
          invert: false,
          bbox: [m.bbox[0], m.bbox[1], m.bbox[2], m.bbox[3]]
        };
        s.maskVersion += 1;
        if (!s.aiBranch) pushCommit(a, `绑定选区：${layer.label}`, 'user');
      });
      return true;
    },

    updateLayerMaskRef: (layerId, patch, commitHistory = false) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const layer = a.layers.find((l) => l.id === layerId);
        if (!layer) return;
        const cur = layer.mask;
        const refId = patch.id ?? cur?.id;
        if (!refId) return;
        const maskData = a.masks[refId];
        const bboxSource = patch.bbox ?? cur?.bbox ?? maskData?.bbox;
        if (!bboxSource) return;
        const next: LayerMaskRef = {
          id: refId,
          feather: clamp(patch.feather ?? cur?.feather ?? 0, 0, 60),
          invert: patch.invert ?? cur?.invert ?? false,
          bbox: [bboxSource[0], bboxSource[1], bboxSource[2], bboxSource[3]]
        };
        layer.mask = next;
        s.maskVersion += 1;
        if (commitHistory && !s.aiBranch) {
          pushCommit(a, `选区参数：${layer.label}`, 'user');
        }
      }),

    // 局部 AI 结果仅作为预览层进入操作栈，绝不写入 Git 历史
    applyLocalAiPatchPreview: ({
      op,
      label,
      patch,
      maskRef,
      scaleFactor,
      texturePreserve,
      replaceLayerId
    }) => {
      const state = get();
      const asset = state.activeAssetId ? state.assets[state.activeAssetId] : null;
      if (!asset) return null;

      const existing = replaceLayerId
        ? asset.layers.find((l) => l.id === replaceLayerId && l.category === 'local_ai')
        : undefined;
      const id = existing ? existing.id : crypto.randomUUID();
      const params: Record<string, any> = {
        op,
        patchId: patch.id,
        opacity: existing ? (existing.params.opacity ?? 100) : 100,
        feather: existing ? (existing.params.feather ?? 0) : 0
      };
      if (scaleFactor) params.scaleFactor = scaleFactor;
      if (typeof texturePreserve === 'number') params.texturePreserve = texturePreserve;

      const previewLayer: LayerNode = {
        id,
        category: 'local_ai',
        label: label || LAYER_META.local_ai.label,
        visible: true,
        params
      };
      if (maskRef) {
        previewLayer.mask = {
          id: maskRef.id,
          feather: maskRef.feather,
          invert: maskRef.invert,
          bbox: [maskRef.bbox[0], maskRef.bbox[1], maskRef.bbox[2], maskRef.bbox[3]]
        };
      }

      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const entry: PatchBufferData = {
          id: patch.id,
          width: patch.width,
          height: patch.height,
          rgba: patch.rgba
        };
        a.patches[patch.id] = entry;
        const idx = existing ? a.layers.findIndex((l) => l.id === existing.id) : -1;
        if (idx >= 0) {
          a.layers[idx] = previewLayer;
        } else {
          a.layers.push(previewLayer);
        }
        a.selectedLayerId = id;
        s.paramsCollapsed = false;
        s.workspaceGroup = 'retouch';
        s.workspaceSubTab = op === 'super_res' ? 'super_res' : 'local';
        s.rightTab = op === 'super_res' ? 'basic' : 'local';
      });
      return id;
    },

    setLocalOpRunning: (v) => set((s) => { s.localOpRunning = v; }),
    pulseLocalBrushGuide: () => set((s) => { s.localBrushHighlightSeq += 1; }),

    setOpticalReveal: (patch) =>
      set((s) => {
        const cur = s.opticalReveal;
        const next: OpticalRevealState = {
          mode: patch.mode ?? cur.mode,
          blur: clamp(patch.blur ?? cur.blur, 0, 32),
          maskId: 'maskId' in patch ? patch.maskId : cur.maskId,
          dominantColors: patch.dominantColors
            ? [
                patch.dominantColors[0],
                patch.dominantColors[1],
                patch.dominantColors[2]
              ]
            : [cur.dominantColors[0], cur.dominantColors[1], cur.dominantColors[2]],
          active: patch.active ?? cur.active
        };
        s.opticalReveal = next;
      }),
    clearOpticalReveal: () => set((s) => { s.opticalReveal = idleOpticalReveal(); }),

    setPreviewScale: (scale) => set((s) => { s.previewScale = clamp(scale, 0.05, 1.0); }),
    setSidecarInfo: ({ status, message, slots }) =>
      set((s) => {
        s.sidecarStatus = status;
        if (typeof message === 'string') s.sidecarMessage = message;
        if (slots) s.sidecarSlots = { ...slots };
      }),

    undo: () =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a || a.commitCursor <= 0) return;
        a.commitCursor -= 1;
        a.layers = cloneLayers(a.commits[a.commitCursor].layersSnapshot);
        a.selectedLayerId = a.layers[a.layers.length - 1]?.id ?? null;
      }),

    redo: () =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a || a.commitCursor >= a.commits.length - 1) return;
        a.commitCursor += 1;
        a.layers = cloneLayers(a.commits[a.commitCursor].layersSnapshot);
        a.selectedLayerId = a.layers[a.layers.length - 1]?.id ?? null;
      }),

    checkoutCommit: (commitId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const idx = a.commits.findIndex((c) => c.id === commitId);
        if (idx >= 0) {
          a.commitCursor = idx;
          a.layers = cloneLayers(a.commits[idx].layersSnapshot);
          a.selectedLayerId = a.layers[a.layers.length - 1]?.id ?? null;
        }
      }),

    saveVersionSnapshot: (name, thumbUrl) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        a.snapshots.push({
          id: crypto.randomUUID(),
          name,
          createdAt: Date.now(),
          thumbnailDataUrl: thumbUrl,
          layersSnapshot: cloneLayers(a.layers)
        });
      }),

    restoreVersionSnapshot: (snapshotId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        const snap = a?.snapshots.find((x) => x.id === snapshotId);
        if (!a || !snap) return;
        a.layers = cloneLayers(snap.layersSnapshot);
        a.selectedLayerId = a.layers[a.layers.length - 1]?.id ?? null;
        pushCommit(a, snap.name, 'user', snap.thumbnailDataUrl);
      }),

    deleteVersionSnapshot: (snapshotId) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        a.snapshots = a.snapshots.filter((x) => x.id !== snapshotId);
      }),

    requestAiDemo: (preset, label, customPrompt) =>
      set((s) => {
        s.aiDemoRequest = { seq: Date.now(), preset, label, customPrompt };
      }),

    clearAiDemoRequest: () =>
      set((s) => {
        s.aiDemoRequest = null;
      }),

    interruptAiChoreography: () =>
      set((s) => {
        s.aiInterruptSeq += 1;
      }),

    startAiBranch: (name, mode = 'global', localOpLabel) =>
      set((s) => {
        const a = s.activeAssetId ? s.assets[s.activeAssetId] : null;
        if (!a) return;
        const sameAsset = s.aiBranch?.assetId === a.id;
        const preSnapshot = sameAsset
          ? s.aiBranch!.preLayersSnapshot
          : cloneLayers(a.layers);
        const baseCursor = sameAsset ? s.aiBranch!.baseCursor : a.commitCursor;
        if (!sameAsset) {
          s.preBranchViewMode = s.viewMode;
        }
        s.aiBranch = {
          assetId: a.id,
          baseCursor,
          name,
          mode,
          localOpLabel,
          preLayersSnapshot: preSnapshot,
          running: true
        };
        s.islandPanel = s.islandPanel === 'chat' ? 'chat' : 'ai_tuning';
        s.paramsCollapsed = false;
      }),

    finishAiBranch: (thumbUrl) =>
      set((s) => {
        if (!s.aiBranch) return;
        s.aiBranch.running = false;
        if (thumbUrl) s.aiBranch.thumbnailDataUrl = thumbUrl;
      }),

    acceptAiBranch: (thumbUrl) =>
      set((s) => {
        const branch = s.aiBranch;
        if (!branch) return;
        const a = s.assets[branch.assetId];
        if (a) {
          a.commits = a.commits.slice(0, branch.baseCursor + 1);
          a.commits.push({
            id: crypto.randomUUID(),
            timestamp: Date.now(),
            source: 'ai',
            summary: branch.name.replace(/^AI · /, ''),
            thumbnailDataUrl: thumbUrl || branch.thumbnailDataUrl,
            layersSnapshot: cloneLayers(a.layers)
          });
          if (a.commits.length > 50) a.commits.shift();
          a.commitCursor = a.commits.length - 1;
        }
        s.aiBranch = null;
        s.aiActiveSliderKey = null;
        s.preBranchViewMode = null;
        s.previewScale = 1.0;
        s.opticalReveal = idleOpticalReveal();
        s.aiCommitSeq += 1;
        if (s.islandPanel === 'ai_tuning') s.islandPanel = 'idle';
      }),

    discardAiBranch: () =>
      set((s) => {
        const branch = s.aiBranch;
        if (!branch) return;
        const a = s.assets[branch.assetId];
        if (a) {
          a.layers = cloneLayers(branch.preLayersSnapshot);
          a.selectedLayerId = a.layers[a.layers.length - 1]?.id ?? null;
          a.commitCursor = Math.min(branch.baseCursor, Math.max(0, a.commits.length - 1));
        }
        s.aiBranch = null;
        s.aiActiveSliderKey = null;
        s.viewMode = s.preBranchViewMode ?? s.viewMode;
        s.preBranchViewMode = null;
        s.previewScale = 1.0;
        s.opticalReveal = idleOpticalReveal();
        if (s.islandPanel === 'ai_tuning') s.islandPanel = 'idle';
      }),

    setAiActiveSliderKey: (key) =>
      set((s) => {
        s.aiActiveSliderKey = key;
      }),

    // 渲染输出走浅替换路径：避免 Immer 对大数组建立代理与深冻结
    setRenderedOutput: (frame, histogram, computedThreshold, telemetry) => {
      const current = get().opticalReveal;
      const nextReveal: OpticalRevealState =
        telemetry?.dominantColors && current.active
          ? {
              ...current,
              dominantColors: [
                telemetry.dominantColors[0],
                telemetry.dominantColors[1],
                telemetry.dominantColors[2]
              ]
            }
          : current;
      set({
        renderedFrame: frame,
        histogram,
        computedThreshold: computedThreshold ?? null,
        telemetry: telemetry ?? null,
        isRendering: false,
        opticalReveal: nextReveal
      });
    },
    setIsRendering: (v) => set({ isRendering: v }),
    setCvReady: (v) => set({ cvReady: v }),
    setDshAgentState: (patch) =>
      set((s) => {
        Object.assign(s.dshAgent, patch);
      }),
    upsertAgentBlock: (block) =>
      set((s) => {
        const idx = s.agentBlocks.findIndex((b) => b.id === block.id);
        if (idx >= 0) {
          Object.assign(s.agentBlocks[idx], block);
        } else {
          s.agentBlocks.push(block);
        }
        if (s.agentBlocks.length > 80) {
          s.agentBlocks = s.agentBlocks.slice(-80);
        }
      }),
    patchAgentBlock: (id, patch) =>
      set((s) => {
        const block = s.agentBlocks.find((b) => b.id === id);
        if (block) Object.assign(block, patch);
      }),
    clearAgentBlocks: () =>
      set((s) => {
        s.agentBlocks = [];
      }),
    setAgentTimelineLayout: (layout) =>
      set((s) => {
        s.agentTimelineLayout = layout;
        try {
          localStorage.setItem('prism.agentTimelineLayout', layout);
        } catch {
          // ignore storage failures
        }
      })
  }))
);
