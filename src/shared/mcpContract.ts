/**
 * Prism Studio · MCP 原子工具契约（Task D1 §2.2）
 *
 * 本文件同时被 Electron 主进程 / Preload / 渲染进程引用，因此仅使用相对导入
 * （`./types`），禁止使用 `@shared/types` 之类依赖打包器别名的路径。
 *
 * 8 个原子工具构成「数据主控 → 分级显影 → 图层管理 → 对比排雷 → 收雾交卷」闭环：
 *   1. prism_get_telemetry    —— 读取体检数据与当前图层栈
 *   2. prism_create_mask      —— 创建局部蒙版
 *   3. prism_apply_layer      —— 施加/更新一个非 AI 图层
 *   4. prism_run_cuda_op      —— 触发本地 GPU 侧车的局部 AI 算子
 *   5. prism_capture_compare  —— 截取当前对比图（base64 JPEG）
 *   6. prism_present_preview  —— 收雾交卷，等待人工确认
 *   7. prism_manage_layer     —— 图层显隐/删除/复位/清空/排序与撤销重做
 *   8. prism_set_view         —— 切换对比视图、清空选区与导航面板
 */

import type {
  ImageTelemetrySummary,
  LayerCategory,
  LayerMaskRef,
  LayerNode,
  LocalAiOpType,
  ViewMode,
  WorkspaceGroup,
  WorkspaceSubTab
} from './types';

/** 8 个原子 MCP 工具名称常量 */
export const PRISM_MCP_TOOLS = {
  getTelemetry: 'prism_get_telemetry',
  createMask: 'prism_create_mask',
  applyLayer: 'prism_apply_layer',
  runCudaOp: 'prism_run_cuda_op',
  captureCompare: 'prism_capture_compare',
  presentPreview: 'prism_present_preview',
  manageLayer: 'prism_manage_layer',
  setView: 'prism_set_view'
} as const;

export type PrismMcpToolName = (typeof PRISM_MCP_TOOLS)[keyof typeof PRISM_MCP_TOOLS];

/** 归一化包围盒 `[x, y, w, h]`，取值范围 0..1 */
export type PrismNormBBox = [number, number, number, number];

/** 语义分割提示类别 */
export type PrismMaskSemantic = 'sky' | 'face' | 'person' | 'watermark';

/* ------------------------------------------------------------------ */
/* 1. prism_get_telemetry                                              */
/* ------------------------------------------------------------------ */

export interface PrismGetTelemetryInput {
  includeMaskBbox?: boolean;
}

export type PrismGetTelemetryOutput = ImageTelemetrySummary & {
  layers: LayerNode[];
  activeMaskBbox: PrismNormBBox | null;
  /** 清理识别区块（导入后后台静默识别；可用于合并多个区块创建准确蒙版） */
  cleanupBlocks?: Array<{
    id: string;
    label: string;
    score: number;
    bbox: PrismNormBBox;
    area: number;
  }>;
};

/* ------------------------------------------------------------------ */
/* 2. prism_create_mask                                                */
/* ------------------------------------------------------------------ */

export interface PrismCreateMaskInput {
  points?: Array<{ x: number; y: number; label: 0 | 1 }>;
  bbox?: PrismNormBBox;
  semantic?: PrismMaskSemantic;
  /** 清理识别区块 ID 列表；跨多个区块时自动合并为一个蒙版 */
  blockIds?: string[];
}

export interface PrismCreateMaskOutput {
  maskId: string;
  bbox: PrismNormBBox;
}

/* ------------------------------------------------------------------ */
/* 3. prism_apply_layer                                                */
/* ------------------------------------------------------------------ */

export interface PrismApplyLayerInput {
  category: LayerCategory;
  layerId?: string;
  params: Record<string, any>;
  mask?: LayerMaskRef;
  animate?: boolean;
  previewScale?: number;
}

export interface PrismApplyLayerOutput {
  layerId: string;
  ok: boolean;
}

/* ------------------------------------------------------------------ */
/* 4. prism_run_cuda_op                                                */
/* ------------------------------------------------------------------ */

export interface PrismRunCudaOpInput {
  op: LocalAiOpType;
  maskId?: string;
  scaleFactor?: 2 | 4;
  texturePreserve?: number;
}

export interface PrismRunCudaOpOutput {
  layerId: string;
  patchId: string;
  ok: boolean;
}

/* ------------------------------------------------------------------ */
/* 5. prism_capture_compare                                            */
/* ------------------------------------------------------------------ */

export interface PrismCaptureCompareInput {
  maxEdge?: number;
}

export interface PrismCaptureCompareOutput {
  width: number;
  height: number;
  jpegBase64: string;
}

/* ------------------------------------------------------------------ */
/* 6. prism_present_preview                                            */
/* ------------------------------------------------------------------ */

export interface PrismPresentPreviewInput {
  mode: 'global' | 'local';
  summary?: string;
}

export interface PrismPresentPreviewOutput {
  awaitingConfirm: true;
}

/* ------------------------------------------------------------------ */
/* 7. prism_manage_layer                                               */
/* ------------------------------------------------------------------ */

export type PrismManageLayerAction =
  | 'toggle'
  | 'remove'
  | 'reset'
  | 'clear'
  | 'reorder'
  | 'undo'
  | 'redo';

export interface PrismManageLayerInput {
  action: PrismManageLayerAction;
  layerId?: string;
  visible?: boolean;
  toIndex?: number;
}

export interface PrismManageLayerOutput {
  ok: boolean;
  layersCount: number;
  message: string;
}

/* ------------------------------------------------------------------ */
/* 8. prism_set_view                                                   */
/* ------------------------------------------------------------------ */

export interface PrismSetViewInput {
  viewMode?: ViewMode;
  clearMask?: boolean;
  group?: WorkspaceGroup;
  subTab?: WorkspaceSubTab;
}

export interface PrismSetViewOutput {
  ok: boolean;
  viewMode: ViewMode;
  group: WorkspaceGroup;
  subTab: WorkspaceSubTab;
}

/* ------------------------------------------------------------------ */
/* 契约映射与辅助联合类型                                              */
/* ------------------------------------------------------------------ */

export interface PrismMcpToolContractMap {
  prism_get_telemetry: {
    input: PrismGetTelemetryInput;
    output: PrismGetTelemetryOutput;
  };
  prism_create_mask: {
    input: PrismCreateMaskInput;
    output: PrismCreateMaskOutput;
  };
  prism_apply_layer: {
    input: PrismApplyLayerInput;
    output: PrismApplyLayerOutput;
  };
  prism_run_cuda_op: {
    input: PrismRunCudaOpInput;
    output: PrismRunCudaOpOutput;
  };
  prism_capture_compare: {
    input: PrismCaptureCompareInput;
    output: PrismCaptureCompareOutput;
  };
  prism_present_preview: {
    input: PrismPresentPreviewInput;
    output: PrismPresentPreviewOutput;
  };
  prism_manage_layer: {
    input: PrismManageLayerInput;
    output: PrismManageLayerOutput;
  };
  prism_set_view: {
    input: PrismSetViewInput;
    output: PrismSetViewOutput;
  };
}

/** 按工具名索引的输入类型 */
export type PrismMcpToolInput<T extends PrismMcpToolName> = PrismMcpToolContractMap[T]['input'];

/** 按工具名索引的输出类型 */
export type PrismMcpToolOutput<T extends PrismMcpToolName> = PrismMcpToolContractMap[T]['output'];

/** 任意工具输入联合类型 */
export type PrismMcpAnyInput = PrismMcpToolInput<PrismMcpToolName>;

/** 任意工具输出联合类型 */
export type PrismMcpAnyOutput = PrismMcpToolOutput<PrismMcpToolName>;

/** 统一调用信封（主进程 ↔ 渲染进程 IPC / MCP Server 桥接使用） */
export type PrismMcpInvoke<T extends PrismMcpToolName = PrismMcpToolName> = {
  [K in T]: { tool: K; input: PrismMcpToolInput<K> };
}[T];

export const PRISM_MCP_TOOL_NAMES: readonly PrismMcpToolName[] = [
  PRISM_MCP_TOOLS.getTelemetry,
  PRISM_MCP_TOOLS.createMask,
  PRISM_MCP_TOOLS.applyLayer,
  PRISM_MCP_TOOLS.runCudaOp,
  PRISM_MCP_TOOLS.captureCompare,
  PRISM_MCP_TOOLS.presentPreview,
  PRISM_MCP_TOOLS.manageLayer,
  PRISM_MCP_TOOLS.setView
] as const;
