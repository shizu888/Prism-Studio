export type LayerCategory =
  | 'adjust'
  | 'hsl'
  | 'curve'
  | 'local_ai'
  | 'color_space'
  | 'threshold'
  | 'morphology'
  | 'filter'
  | 'style'
  | 'merge'
  | 'geometry';

export type ViewMode = 'result' | 'split_side' | 'split_slider';
export type LeftDrawerMode = 'none' | 'assets' | 'stack' | 'history';
export type RightPanelTab = 'basic' | 'refine' | 'local';
export type WorkspaceGroup = 'color' | 'retouch' | 'style' | 'compose' | 'process';
export type WorkspaceSubTab =
  | 'basic'
  | 'refine'
  | 'color_space'
  | 'local'
  | 'super_res'
  | 'lut'
  | 'effect'
  | 'geometry'
  | 'merge'
  | 'filter'
  | 'threshold'
  | 'morphology';
export type SelectionTool = 'brush' | 'lasso' | 'smart_click';
export type IslandPanelMode = 'idle' | 'export' | 'chat' | 'ai_tuning' | 'voice_listen';
export type AiDemoPresetKey = 'clear' | 'film' | 'portrait';
export type SidecarStatus = 'starting' | 'ready' | 'busy' | 'unavailable';

/** Agent 时间线块（Gemini 客户端式简洁流程，不显示 agent 名字） */
export interface AgentTimelineBlock {
  id: string;
  kind: 'user' | 'reasoning' | 'tool' | 'text' | 'error';
  text?: string;
  tool?: string;
  status?: 'running' | 'done' | 'error';
  detail?: string;
  startedAt?: number;
  durationMs?: number;
}

export type AgentTimelineLayout = 'island' | 'below';

export interface AgentStatusEvent {
  runId: string;
  phase:
    | 'starting'
    | 'thinking'
    | 'tool_call'
    | 'tool_result'
    | 'block'
    | 'done'
    | 'error'
    | 'cancelled';
  detail: string;
  tool?: string;
  sessionId?: string;
  text?: string;
  block?: AgentTimelineBlock;
}

export interface LayerMaskRef {
  id: string;
  feather: number; // 0..60 (px at preview scale)
  invert: boolean;
  bbox: [number, number, number, number]; // normalized [x, y, w, h] in 0..1
}

export interface MaskBufferData {
  id: string;
  width: number;
  height: number;
  alpha: Uint8Array; // single-channel 0..255
  bbox: [number, number, number, number];
}

export interface PatchBufferData {
  id: string;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

export interface HslChannel {
  h: number; // -100..100 (maps to -30deg..+30deg)
  s: number; // -100..100
  l: number; // -100..100
}

export interface HslParams {
  activeHue: number; // 0..7 (red/orange/yellow/green/cyan/blue/purple/magenta)
  channels: HslChannel[]; // length 8
}

export interface CurvePoint {
  x: number; // 0..255
  y: number; // 0..255
}

export interface CurveParams {
  activeChannel: 'rgb' | 'r' | 'g' | 'b';
  rgb: CurvePoint[];
  r: CurvePoint[];
  g: CurvePoint[];
  b: CurvePoint[];
}

export type LocalAiOpType = 'inpaint' | 'watermark' | 'skin_retouch' | 'super_res';

export interface LocalAiParams {
  op: LocalAiOpType;
  patchId: string;
  opacity: number; // 0..100
  feather: number; // 0..40
  scaleFactor?: 2 | 4; // super_res only
  texturePreserve?: number; // 0..100, skin_retouch only
}

export interface ImageTelemetrySummary {
  width: number;
  height: number;
  dominantColors: [string, string, string]; // HEX e.g. ['#d8b998', '#607a94', '#2e3a48']
  highlightClipRatio: number; // 0..1 (luma > 250)
  shadowClipRatio: number; // 0..1 (luma < 6)
  lumaPercentiles: { p05: number; p25: number; p50: number; p75: number; p95: number };
}

export interface AiBranchState {
  assetId: string;
  baseCursor: number;
  name: string;
  mode: 'global' | 'local';
  localOpLabel?: string;
  preLayersSnapshot: LayerNode[];
  thumbnailDataUrl?: string;
  running: boolean;
}

export interface AdjustParams {
  brightness: number;  // -100..100
  contrast: number;    // -100..100
  exposure: number;    // -2..2
  saturation: number;  // -100..100
  temperature: number; // -100..100
  highlights: number;  // -100..100
  shadows: number;     // -100..100
  gamma: number;       // 0.2..3.0
  autoEnhance: 'none' | 'equalize' | 'clahe';
  claheClip: number;   // 1..8
}

export interface ColorSpaceParams {
  space: 'Lab' | 'YCbCr' | 'HSI' | 'HSV' | 'GRAY' | 'XYZ';
  mode: 'analyze' | 'adjust_back' | 'extract_channel';
  viewLayout: 'composite' | 'split_channels';
  channelIndex: 0 | 1 | 2;
  c0: number; // -100..100
  c1: number; // -100..100
  c2: number; // -100..100
}

export interface ThresholdParams {
  mode: 'manual' | 'otsu' | 'triangle' | 'adaptive_mean' | 'adaptive_gaussian';
  value: number;     // 0..255
  blockSize: number; // odd 3..51
  cOffset: number;   // -30..30
  invert: boolean;
}

export interface MorphologyParams {
  op: 'erode' | 'dilate' | 'open' | 'close' | 'gradient' | 'tophat' | 'blackhat';
  shape: 'rect' | 'ellipse' | 'cross';
  ksize: number;      // odd 3..31
  iterations: number; // 1..10
}

export interface FilterParams {
  mode:
    | 'gaussian'
    | 'mean'
    | 'median'
    | 'bilateral'
    | 'usm'
    | 'laplacian'
    | 'sobel'
    | 'canny'
    | 'noise_gaussian'
    | 'noise_salt';
  strength: number;   // 1..31 or intensity
  cannyLow: number;   // 10..200
  cannyHigh: number;  // 50..300
  noiseAmount: number;// 1..100
}

export interface StyleParams {
  preset: 'sketch' | 'oil' | 'cartoon' | 'vintage' | 'emboss' | 'tilt_shift';
  intensity: number; // 0..100
  /** 'effect' 为 CS3231 6 大风格特效，'lut' 为标准 .cube 3D LUT 四面体插值调色 */
  styleMode?: 'effect' | 'lut';
  /** 内置 LUT 标识（clear/film/japanese/cinema/warm_sun/cool_night/mono）或用户 .cube 名称 */
  lutId?: string;
  /** 用户导入的 .cube 文本内嵌存储，天然随 .ilab 工程无损持久化 */
  customCubeText?: string;
}

export interface MergeParams {
  overlayAssetId: string | null;
  opacity: number; // 0..100
  blendMode: 'normal' | 'multiply' | 'screen' | 'overlay' | 'difference';
  offsetX: number; // -1..1
  offsetY: number; // -1..1
  scale: number;   // 0.1..4
}

export interface GeometryParams {
  rotateDeg: number; // -180..180
  expandCanvas: boolean;
  flipH: boolean;
  flipV: boolean;
  aspectPreset: 'free' | '1:1' | '4:3' | '16:9';
  crop: { x: number; y: number; w: number; h: number };
  resizeEnabled: boolean;
  resizeWidth: number;
  resizeHeight: number;
  lockAspect: boolean;
  interp: 'nearest' | 'linear' | 'cubic' | 'lanczos';
}

export interface LayerNode {
  id: string;
  category: LayerCategory;
  label: string;
  visible: boolean;
  params: Record<string, any>;
  mask?: LayerMaskRef;
}

export interface HistoryCommit {
  id: string;
  timestamp: number;
  source: 'user' | 'ai';
  summary: string;
  thumbnailDataUrl?: string;
  layersSnapshot: LayerNode[];
}

export interface VersionSnapshot {
  id: string;
  name: string;
  createdAt: number;
  thumbnailDataUrl?: string;
  layersSnapshot: LayerNode[];
}

export interface AssetItem {
  id: string;
  name: string;
  mimeType: string;
  ext: string;
  width: number;
  height: number;
  originalBlobUrl: string;
  originalBytes: Uint8Array;
  previewWidth: number;
  previewHeight: number;
  previewRgba: Uint8ClampedArray;
  fullRgba?: Uint8ClampedArray;
  layers: LayerNode[];
  selectedLayerId: string | null;
  commits: HistoryCommit[];
  commitCursor: number;
  snapshots: VersionSnapshot[];
  masks: Record<string, MaskBufferData>;
  patches: Record<string, PatchBufferData>;
}

export interface HistogramData {
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  maxCount: number;
}

export const LAYER_META: Record<
  LayerCategory,
  { label: string; shortName: string; defaultParams: Record<string, any> }
> = {
  adjust: {
    label: '调色',
    shortName: '调色',
    defaultParams: {
      brightness: 0,
      contrast: 0,
      exposure: 0,
      saturation: 0,
      temperature: 0,
      highlights: 0,
      shadows: 0,
      gamma: 1.0,
      autoEnhance: 'none',
      claheClip: 2.5
    } satisfies AdjustParams
  },
  hsl: {
    label: '精调',
    shortName: '精调',
    defaultParams: {
      activeHue: 0,
      channels: [
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 },
        { h: 0, s: 0, l: 0 }
      ]
    } satisfies HslParams
  },
  curve: {
    label: '曲线',
    shortName: '曲线',
    defaultParams: {
      activeChannel: 'rgb',
      rgb: [
        { x: 0, y: 0 },
        { x: 255, y: 255 }
      ],
      r: [
        { x: 0, y: 0 },
        { x: 255, y: 255 }
      ],
      g: [
        { x: 0, y: 0 },
        { x: 255, y: 255 }
      ],
      b: [
        { x: 0, y: 0 },
        { x: 255, y: 255 }
      ]
    } satisfies CurveParams
  },
  local_ai: {
    label: '局部',
    shortName: '局部',
    defaultParams: {
      op: 'inpaint',
      patchId: '',
      opacity: 100,
      feather: 0
    } satisfies LocalAiParams
  },
  color_space: {
    label: '色彩',
    shortName: '色彩',
    defaultParams: {
      space: 'Lab',
      mode: 'adjust_back',
      viewLayout: 'composite',
      channelIndex: 0,
      c0: 0,
      c1: 0,
      c2: 0
    } satisfies ColorSpaceParams
  },
  threshold: {
    label: '分割',
    shortName: '分割',
    defaultParams: {
      mode: 'manual',
      value: 128,
      blockSize: 15,
      cOffset: 4,
      invert: false
    } satisfies ThresholdParams
  },
  morphology: {
    label: '修整',
    shortName: '修整',
    defaultParams: {
      op: 'erode',
      shape: 'rect',
      ksize: 5,
      iterations: 1
    } satisfies MorphologyParams
  },
  filter: {
    label: '清晰',
    shortName: '清晰',
    defaultParams: {
      mode: 'gaussian',
      strength: 5,
      cannyLow: 60,
      cannyHigh: 150,
      noiseAmount: 20
    } satisfies FilterParams
  },
  style: {
    label: '风格',
    shortName: '风格',
    defaultParams: {
      preset: 'vintage',
      intensity: 85
    } satisfies StyleParams
  },
  merge: {
    label: '合并',
    shortName: '合并',
    defaultParams: {
      overlayAssetId: null,
      opacity: 60,
      blendMode: 'normal',
      offsetX: 0,
      offsetY: 0,
      scale: 1.0
    } satisfies MergeParams
  },
  geometry: {
    label: '变形',
    shortName: '变形',
    defaultParams: {
      rotateDeg: 0,
      expandCanvas: false,
      flipH: false,
      flipV: false,
      aspectPreset: 'free',
      crop: { x: 0, y: 0, w: 1, h: 1 },
      resizeEnabled: false,
      resizeWidth: 1920,
      resizeHeight: 1080,
      lockAspect: true,
      interp: 'cubic'
    } satisfies GeometryParams
  }
};
