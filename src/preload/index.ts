import { contextBridge, ipcRenderer } from 'electron';
import type { PrismMcpToolName } from '../shared/mcpContract';
import type { AgentStatusEvent, LocalAiOpType, SidecarStatus } from '../shared/types';

export interface PrismDesktopAPI {
  minimize: () => void;
  maximize: () => void;
  close: () => void;
  isMaximized: () => Promise<boolean>;
  onMaximizeChange: (cb: (maximized: boolean) => void) => () => void;
  saveBinary: (opts: {
    title: string;
    defaultName: string;
    filters: Array<{ name: string; extensions: string[] }>;
    bytes: Uint8Array;
  }) => Promise<{ canceled: boolean; filePath?: string }>;
  openIlab: () => Promise<{ canceled: boolean; filePath?: string; bytes?: Uint8Array }>;
  selectFolder: () => Promise<{ canceled: boolean; folderPath?: string }>;
  writeFileInDir: (opts: {
    dir: string;
    fileName: string;
    bytes: Uint8Array;
  }) => Promise<{ ok: boolean; filePath: string }>;
  openPath: (targetPath: string) => Promise<{ ok: boolean }>;
  getLiveChatStatus: () => Promise<{
    status: string;
    url?: string;
    port?: number;
    tools?: string[];
    skills?: string[];
    skillsDir?: string;
    endpointFile?: string;
    message: string;
  }>;
  onMcpInvoke: (
    cb: (req: { callId: string; tool: PrismMcpToolName; input: Record<string, unknown> }) => void
  ) => () => void;
  replyMcpInvoke: (payload: {
    callId: string;
    ok: boolean;
    result?: unknown;
    error?: string;
  }) => void;
  listUserLuts: () => Promise<Array<{ id: string; label: string; text: string }>>;
  importCubeLut: () => Promise<{
    canceled: boolean;
    id?: string;
    label?: string;
    text?: string;
  }>;
  readOpenCvScript: () => Promise<string | null>;
  readStageAudio: (fileName: string) => Promise<Uint8Array | null>;
  readDemoAsset: (fileName: string) => Promise<Uint8Array | null>;
  isDemoMode: () => Promise<boolean>;
  invokeDemoAgent: (opts: {
    prompt: string;
    forceOffline?: boolean;
  }) => Promise<{ ok: boolean; mode: 'agent' | 'fallback'; message: string }>;
  cancelDemoAgent: () => void;
  onDemoAgentStatus: (cb: (ev: { phase: string; detail: string }) => void) => () => void;
  invokeDshAgent: (opts: {
    prompt: string;
    assetId?: string | null;
    assetName?: string;
    imageSize?: string;
    resetSession?: boolean;
  }) => Promise<{
    ok: boolean;
    text?: string;
    sessionId?: string;
    error?: string;
    cancelled?: boolean;
  }>;
  cancelDshAgent: () => void;
  resetDshSession: (assetId?: string | null) => void;
  onDshAgentStatus: (cb: (ev: AgentStatusEvent) => void) => () => void;
  sidecarTranscribe: (wavBytes: Uint8Array) => Promise<{
    ok: boolean;
    text?: string;
    elapsedMs?: number;
    error?: string;
  }>;
  sidecarStatus: () => Promise<{
    status: SidecarStatus;
    gpuName?: string;
    slots?: Record<string, boolean>;
    message?: string;
  }>;
  onSidecarStatusChange: (cb: (status: SidecarStatus) => void) => () => void;
  sidecarScan: (opts: { imagePng: Uint8Array }) => Promise<{
    ok: boolean;
    width?: number;
    height?: number;
    blocks?: Array<{
      id: string;
      label: string;
      score: number;
      bbox: [number, number, number, number];
      area: number;
      polygon: Array<[number, number]>;
    }>;
    elapsedMs?: number;
    error?: string;
  }>;
  sidecarSegment: (opts: {
    imagePng: Uint8Array;
    points: Array<{ x: number; y: number; label: 0 | 1 }>;
    bbox?: [number, number, number, number];
  }) => Promise<{
    ok: boolean;
    maskPng?: Uint8Array;
    bbox?: [number, number, number, number];
    error?: string;
  }>;
  sidecarRunOp: (opts: {
    op: LocalAiOpType;
    imagePng: Uint8Array;
    maskPng?: Uint8Array;
    scaleFactor?: 2 | 4;
    texturePreserve?: number;
    strength?: number;
  }) => Promise<{
    ok: boolean;
    resultPng?: Uint8Array;
    width?: number;
    height?: number;
    elapsedMs?: number;
    error?: string;
  }>;
}

const api: PrismDesktopAPI = {
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:is-maximized'),
  onMaximizeChange: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, maximized: boolean) => cb(maximized);
    ipcRenderer.on('win:maximized-changed', listener);
    return () => ipcRenderer.removeListener('win:maximized-changed', listener);
  },
  saveBinary: (opts) => ipcRenderer.invoke('dialog:save-binary', opts),
  openIlab: () => ipcRenderer.invoke('dialog:open-ilab'),
  selectFolder: () => ipcRenderer.invoke('dialog:select-folder'),
  writeFileInDir: (opts) => ipcRenderer.invoke('fs:write-file-in-dir', opts),
  openPath: (targetPath) => ipcRenderer.invoke('shell:open-path', targetPath),
  getLiveChatStatus: () => ipcRenderer.invoke('prism:live-chat-status'),
  onMcpInvoke: (cb) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      req: { callId: string; tool: PrismMcpToolName; input: Record<string, unknown> }
    ) => cb(req);
    ipcRenderer.on('mcp:invoke-tool', listener);
    return () => ipcRenderer.removeListener('mcp:invoke-tool', listener);
  },
  replyMcpInvoke: (payload) => ipcRenderer.send('mcp:tool-result', payload),
  listUserLuts: () => ipcRenderer.invoke('lut:list'),
  importCubeLut: () => ipcRenderer.invoke('lut:import'),
  readOpenCvScript: () => ipcRenderer.invoke('vendor:read-opencv'),
  readStageAudio: (fileName) => ipcRenderer.invoke('media:read-stage-audio', fileName),
  readDemoAsset: (fileName) => ipcRenderer.invoke('demo:read-asset', fileName),
  isDemoMode: () => ipcRenderer.invoke('demo:is-demo-mode'),
  invokeDemoAgent: (opts) => ipcRenderer.invoke('demo:invoke-agent', opts),
  cancelDemoAgent: () => ipcRenderer.send('demo:cancel-agent'),
  onDemoAgentStatus: (cb) => {
    const listener = (
      _e: Electron.IpcRendererEvent,
      ev: { phase: string; detail: string }
    ) => cb(ev);
    ipcRenderer.on('demo:agent-status', listener);
    return () => ipcRenderer.removeListener('demo:agent-status', listener);
  },
  sidecarStatus: () => ipcRenderer.invoke('sidecar:status'),
  onSidecarStatusChange: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, status: SidecarStatus) => cb(status);
    ipcRenderer.on('sidecar:status-changed', listener);
    return () => ipcRenderer.removeListener('sidecar:status-changed', listener);
  },
  sidecarScan: (opts) => ipcRenderer.invoke('sidecar:scan', opts),
  sidecarSegment: (opts) => ipcRenderer.invoke('sidecar:segment', opts),
  sidecarRunOp: (opts) => ipcRenderer.invoke('sidecar:run-op', opts),
  sidecarTranscribe: (wavBytes) => ipcRenderer.invoke('sidecar:transcribe', wavBytes),
  invokeDshAgent: (opts) => ipcRenderer.invoke('agent:invoke', opts),
  cancelDshAgent: () => ipcRenderer.send('agent:cancel'),
  resetDshSession: (assetId) => ipcRenderer.send('agent:reset-session', assetId),
  onDshAgentStatus: (cb) => {
    const listener = (_e: Electron.IpcRendererEvent, ev: AgentStatusEvent) => cb(ev);
    ipcRenderer.on('agent:status', listener);
    return () => ipcRenderer.removeListener('agent:status', listener);
  }
};

contextBridge.exposeInMainWorld('prismAPI', api);
