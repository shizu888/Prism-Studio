import type {
  HistogramData,
  ImageTelemetrySummary,
  LayerNode,
  MaskBufferData,
  PatchBufferData,
  StyleParams
} from '@shared/types';

export interface RenderOutput {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  histogram: HistogramData;
  computedThreshold?: number;
  telemetry: ImageTelemetrySummary;
}

class ImageWorkerClient {
  private worker: Worker;
  private nextJobId = 1;
  private cvReady = false;
  private cvFailed = false;
  private cvError: string | null = null;
  private cvListeners = new Set<(ready: boolean, error?: string | null) => void>();
  private previewHandler: ((res: RenderOutput) => void) | null = null;
  private previewErrorHandler: ((err: string) => void) | null = null;
  private latestPreviewJobId = 0;
  private pendingPromises = new Map<
    number,
    { resolve: (val: any) => void; reject: (err: Error) => void }
  >();

  constructor() {
    this.worker = new Worker(new URL('../worker/imageWorker.ts', import.meta.url), {
      type: 'module'
    });
    this.worker.onmessage = (e: MessageEvent) => {
      const msg = e.data;
      if (msg.type === 'cv_ready') {
        this.cvReady = Boolean(msg.ok);
        this.cvFailed = !this.cvReady;
        this.cvError = this.cvReady ? null : String(msg.error || '视觉引擎初始化失败');
        this.cvListeners.forEach((fn) => fn(this.cvReady, this.cvError));
        return;
      }
      if (msg.type === 'style_thumbs_result') {
        const p = this.pendingPromises.get(msg.jobId);
        if (p) {
          this.pendingPromises.delete(msg.jobId);
          p.resolve({ width: msg.width, height: msg.height, thumbs: msg.thumbs });
        }
        return;
      }
      if (msg.type === 'render_error') {
        const p = this.pendingPromises.get(msg.jobId);
        if (p) {
          this.pendingPromises.delete(msg.jobId);
          p.reject(new Error(msg.error));
        } else if (msg.jobId === this.latestPreviewJobId && this.previewErrorHandler) {
          this.previewErrorHandler(String(msg.error || '图像处理异常'));
        }
        return;
      }
      if (msg.type === 'render_result') {
        const out: RenderOutput = {
          width: msg.width,
          height: msg.height,
          rgba: msg.rgba,
          histogram: msg.histogram,
          computedThreshold: msg.computedThreshold,
          telemetry: msg.telemetry
        };
        const p = this.pendingPromises.get(msg.jobId);
        if (p) {
          this.pendingPromises.delete(msg.jobId);
          p.resolve(out);
          return;
        }
        if (msg.jobId === this.latestPreviewJobId && this.previewHandler) {
          this.previewHandler(out);
        }
      }
    };

    this.worker.onerror = (ev: ErrorEvent) => {
      const msg = ev.message || '后台渲染线程异常';
      this.cvFailed = true;
      this.cvError = msg;
      this.cvListeners.forEach((fn) => fn(false, msg));
      if (this.previewErrorHandler) this.previewErrorHandler(msg);
      this.pendingPromises.forEach((p) => p.reject(new Error(msg)));
      this.pendingPromises.clear();
    };

    this.bootOpenCV();
  }

  private async bootOpenCV(): Promise<void> {
    try {
      if (window.location.protocol === 'file:' && (window as any).prismAPI?.readOpenCvScript) {
        const scriptText = await (window as any).prismAPI.readOpenCvScript();
        if (scriptText) {
          this.worker.postMessage({ type: 'init_cv', scriptText });
          return;
        }
      }
      const url = new URL('./vendor/opencv/opencv.js', window.location.href).href;
      this.worker.postMessage({ type: 'init_cv', scriptUrl: url });
    } catch {
      // fallback handled by worker
    }
  }

  isCvReady(): boolean {
    return this.cvReady;
  }

  getCvError(): string | null {
    return this.cvError;
  }

  onCvReady(cb: (ready: boolean, error?: string | null) => void): () => void {
    this.cvListeners.add(cb);
    if (this.cvReady || this.cvFailed) cb(this.cvReady, this.cvError);
    return () => this.cvListeners.delete(cb);
  }

  setPreviewHandler(fn: (res: RenderOutput) => void): void {
    this.previewHandler = fn;
  }

  setPreviewErrorHandler(fn: (err: string) => void): void {
    this.previewErrorHandler = fn;
  }

  requestPreview(params: {
    baseKey: string;
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
    layers: LayerNode[];
    activeGeometryLayerId?: string | null;
    qualityTag: 'preview' | 'full';
    previewScale?: number;
    maskBuffers?: Record<string, MaskBufferData>;
    patchBuffers?: Record<string, PatchBufferData>;
    overlayBuffers?: Record<string, { width: number; height: number; rgba: Uint8ClampedArray }>;
  }): number {
    const jobId = this.nextJobId++;
    this.latestPreviewJobId = jobId;
    this.worker.postMessage({
      kind: 'render',
      jobId,
      isExport: false,
      ...params
    });
    return jobId;
  }

  renderHighResExport(params: {
    baseKey: string;
    width: number;
    height: number;
    rgba: Uint8ClampedArray;
    layers: LayerNode[];
    maskBuffers?: Record<string, MaskBufferData>;
    patchBuffers?: Record<string, PatchBufferData>;
    overlayBuffers?: Record<string, { width: number; height: number; rgba: Uint8ClampedArray }>;
  }): Promise<RenderOutput> {
    const jobId = this.nextJobId++;
    return new Promise((resolve, reject) => {
      this.pendingPromises.set(jobId, { resolve, reject });
      this.worker.postMessage({
        kind: 'render',
        jobId,
        qualityTag: 'full',
        isExport: true,
        ...params
      });
    });
  }

  generateStyleThumbnails(
    width: number,
    height: number,
    rgba: Uint8ClampedArray
  ): Promise<{ width: number; height: number; thumbs: Record<StyleParams['preset'], Uint8ClampedArray> }> {
    const jobId = this.nextJobId++;
    return new Promise((resolve, reject) => {
      this.pendingPromises.set(jobId, { resolve, reject });
      this.worker.postMessage({
        kind: 'style_thumbs',
        jobId,
        baseKey: 'thumbs',
        width,
        height,
        rgba,
        layers: [],
        qualityTag: 'preview'
      });
    });
  }
}

export const workerClient = new ImageWorkerClient();
