import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { LocalAiOpType, SidecarStatus } from '../shared/types';

/**
 * 本地智能引擎（Python 侧车）守护。
 *
 * 设计红线：
 * 1. 开屏静默拉起：startAndWarmup() 永不阻塞窗口启动、永不抛异常、永不弹窗。
 * 2. 随机端口 + 随机 32 字节 Token 鉴权，仅监听 127.0.0.1。
 * 3. 任何缺失 / 崩溃均静默降级为 'unavailable'，前端只看到温和中文提示。
 */

const MAX_RESTART = 1; // 意外崩溃后的有界重试次数
const WARMUP_TIMEOUT_MS = 180_000;
const HEALTH_TIMEOUT_MS = 5_000;
const OP_TIMEOUT_MS = 240_000;

const ALLOWED_OPS: LocalAiOpType[] = ['inpaint', 'watermark', 'skin_retouch', 'super_res'];

export interface SidecarStatusSnapshot {
  status: SidecarStatus;
  gpuName?: string;
  slots?: Record<string, boolean>;
  message?: string;
}

export interface SidecarScanBlock {
  id: string;
  label: string;
  score: number;
  bbox: [number, number, number, number];
  area: number;
  polygon: Array<[number, number]>;
}

export interface SidecarScanResult {
  ok: boolean;
  width?: number;
  height?: number;
  blocks?: SidecarScanBlock[];
  elapsedMs?: number;
  error?: string;
}

export interface SidecarSegmentOptions {
  imagePng: Uint8Array;
  points: Array<{ x: number; y: number; label: 0 | 1 }>;
  bbox?: [number, number, number, number];
}

export interface SidecarSegmentResult {
  ok: boolean;
  maskPng?: Uint8Array;
  bbox?: [number, number, number, number];
  error?: string;
}

export interface SidecarRunOpOptions {
  op: LocalAiOpType;
  imagePng: Uint8Array;
  maskPng?: Uint8Array;
  scaleFactor?: 2 | 4;
  texturePreserve?: number;
  strength?: number;
}

export interface SidecarRunOpResult {
  ok: boolean;
  resultPng?: Uint8Array;
  width?: number;
  height?: number;
  elapsedMs?: number;
  error?: string;
}

export interface SidecarTranscribeResult {
  ok: boolean;
  text?: string;
  elapsedMs?: number;
  error?: string;
}

type StatusListener = (status: SidecarStatus) => void;

/** 规避 DOM lib 与 @types/node 对 fetch 声明差异的最小化本地类型 */
interface MinimalResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

type FetchLike = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
  }
) => Promise<MinimalResponse>;

const fetchImpl = globalThis.fetch as unknown as FetchLike;

const MESSAGES: Record<SidecarStatus, string> = {
  starting: '本地智能引擎正在后台预热，可先进行常规调整',
  ready: '本地智能引擎已就绪',
  busy: '本地智能引擎正在处理，请稍候',
  unavailable: '本地智能引擎暂不可用，已自动切换为常规修图模式'
};

const ERR_NOT_READY = '本地智能引擎尚未就绪，请稍后重试';
const ERR_FAILED = '本地智能引擎处理失败，请稍后重试';
const ERR_TIMEOUT = '本次处理耗时较长已超时，请稍后重试';
const ERR_UNAUTHORIZED = '本地智能引擎鉴权未通过，请重启软件后重试';

function toBytes(src: Uint8Array): Uint8Array {
  if (src instanceof Uint8Array) return src;
  return new Uint8Array(src ?? []);
}

function parseNumberHeader(raw: string | null): number | undefined {
  if (raw == null) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

function parseBboxHeader(raw: string | null): [number, number, number, number] | undefined {
  if (!raw) return undefined;
  const parts = raw.split(',').map((v) => Number(v));
  if (parts.length !== 4 || parts.some((v) => !Number.isFinite(v))) return undefined;
  return [parts[0], parts[1], parts[2], parts[3]];
}

export class SidecarManager {
  private child: ChildProcess | null = null;
  private status: SidecarStatus = 'unavailable';
  private message: string = MESSAGES.unavailable;
  private gpuName?: string;
  private slots?: Record<string, boolean>;
  private port = 0;
  private token = '';
  private stdoutBuf = '';
  private listeningSeen = false;
  private listener: StatusListener | null = null;
  private starting = false;
  private disposing = false;
  private restarts = 0;

  public setStatusListener(cb: (status: SidecarStatus) => void): void {
    this.listener = cb;
  }

  /** 在窗口 ready-to-show 时调用：零阻塞、永不抛异常 */
  public startAndWarmup(): void {
    if (this.disposing) return;
    if (this.starting || this.child) return;
    this.starting = true;
    setImmediate(() => {
      this.boot();
    });
  }

  public async getStatus(): Promise<SidecarStatusSnapshot> {
    try {
      if (this.status === 'ready' || this.status === 'busy') {
        await this.refreshHealth(HEALTH_TIMEOUT_MS);
      }
    } catch {
      // 静默：沿用缓存状态
    }
    return {
      status: this.status,
      gpuName: this.gpuName,
      slots: this.slots,
      message: this.message || MESSAGES[this.status]
    };
  }

  public async scan(opts: { imagePng: Uint8Array }): Promise<SidecarScanResult> {
    if (!this.isReady()) return { ok: false, error: ERR_NOT_READY };
    try {
      const form = new FormData();
      form.append('image', this.makeBlob(opts.imagePng), 'image.png');
      const res = await this.runBusy(() => this.request('/scan', form, OP_TIMEOUT_MS));
      if (!res.ok) return { ok: false, error: this.describeHttpError(res.status) };
      const data = JSON.parse(await res.text()) as {
        width?: number;
        height?: number;
        blocks?: SidecarScanBlock[];
        elapsedMs?: number;
      };
      return {
        ok: true,
        width: data.width,
        height: data.height,
        blocks: Array.isArray(data.blocks) ? data.blocks : [],
        elapsedMs: data.elapsedMs
      };
    } catch (err) {
      return { ok: false, error: this.describeException(err) };
    }
  }

  public async segment(opts: SidecarSegmentOptions): Promise<SidecarSegmentResult> {
    if (!this.isReady()) return { ok: false, error: ERR_NOT_READY };
    try {
      const form = new FormData();
      form.append('image', this.makeBlob(opts.imagePng), 'image.png');
      form.append('points_json', JSON.stringify(opts.points ?? []));
      if (opts.bbox) form.append('bbox_json', JSON.stringify(opts.bbox));

      const res = await this.runBusy(() => this.request('/segment', form, OP_TIMEOUT_MS));
      if (!res.ok) return { ok: false, error: this.describeHttpError(res.status) };

      const buf = await res.arrayBuffer();
      return {
        ok: true,
        maskPng: new Uint8Array(buf),
        bbox: parseBboxHeader(res.headers.get('X-Prism-Bbox'))
      };
    } catch (err) {
      return { ok: false, error: this.describeException(err) };
    }
  }

  public async runOp(opts: SidecarRunOpOptions): Promise<SidecarRunOpResult> {
    if (!ALLOWED_OPS.includes(opts.op)) return { ok: false, error: ERR_FAILED };
    if (!this.isReady()) return { ok: false, error: ERR_NOT_READY };
    try {
      const form = new FormData();
      form.append('image', this.makeBlob(opts.imagePng), 'image.png');
      if (opts.maskPng) form.append('mask', this.makeBlob(opts.maskPng), 'mask.png');
      if (opts.scaleFactor) form.append('scale', String(opts.scaleFactor));
      if (typeof opts.texturePreserve === 'number') {
        form.append('texture_preserve', String(opts.texturePreserve));
      }
      if (typeof opts.strength === 'number') form.append('strength', String(opts.strength));

      const res = await this.runBusy(() => this.request(`/${opts.op}`, form, OP_TIMEOUT_MS));
      if (!res.ok) return { ok: false, error: this.describeHttpError(res.status) };

      const buf = await res.arrayBuffer();
      return {
        ok: true,
        resultPng: new Uint8Array(buf),
        width: parseNumberHeader(res.headers.get('X-Prism-Out-Width')),
        height: parseNumberHeader(res.headers.get('X-Prism-Out-Height')),
        elapsedMs: parseNumberHeader(res.headers.get('X-Prism-Elapsed-Ms'))
      };
    } catch (err) {
      return { ok: false, error: this.describeException(err) };
    }
  }

  public async transcribe(wavBytes: Uint8Array): Promise<SidecarTranscribeResult> {
    if (!this.isReady()) return { ok: false, error: '离线语音引擎尚未就绪，请稍后重试' };
    try {
      const form = new FormData();
      const raw = toBytes(wavBytes);
      const copy = new Uint8Array(raw.byteLength);
      copy.set(raw);
      form.append('audio', new Blob([copy], { type: 'audio/wav' }), 'speech.wav');

      // 走独立 CPU 推理，不占用 runBusy() GPU 忙状态
      const res = await this.request('/transcribe', form, 30_000, 'POST');
      if (!res.ok) {
        if (res.status === 503) {
          return { ok: false, error: '离线语音识别组件未就绪，请直接输入文字指令' };
        }
        return { ok: false, error: this.describeHttpError(res.status) };
      }
      const data = JSON.parse(await res.text()) as {
        ok?: boolean;
        text?: string;
        elapsedMs?: number;
        detail?: string;
      };
      return {
        ok: Boolean(data?.ok),
        text: typeof data?.text === 'string' ? data.text : '',
        elapsedMs: typeof data?.elapsedMs === 'number' ? data.elapsedMs : undefined,
        error: typeof data?.detail === 'string' ? data.detail : undefined
      };
    } catch (err) {
      return { ok: false, error: this.describeException(err) };
    }
  }

  /** Electron before-quit：同步兜底清理，杜绝残留僵尸 Python 进程 */
  public dispose(): void {
    this.disposing = true;
    this.starting = false;
    const child = this.child;
    this.child = null;
    this.port = 0;
    this.token = '';
    if (child && typeof child.pid === 'number') {
      if (process.platform === 'win32') {
        try {
          spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore'
          });
        } catch {
          // ignore
        }
      }
      try {
        child.kill();
      } catch {
        // ignore
      }
    }
    this.status = 'unavailable';
    this.message = MESSAGES.unavailable;
  }

  // ---------------------------------------------------------------------
  // 内部实现
  // ---------------------------------------------------------------------

  private isReady(): boolean {
    return !this.disposing && this.child !== null && this.port > 0 && this.token !== '';
  }

  private boot(): void {
    try {
      const script = this.resolveServerScript();
      if (!script) {
        this.fail('未检测到本地智能引擎组件，已自动切换为常规修图模式');
        return;
      }
      const python = this.resolvePython(path.dirname(script));
      if (!python) {
        this.fail('未检测到本地智能引擎运行环境，已自动切换为常规修图模式');
        return;
      }

      this.setStatus('starting');
      this.pickFreePort((port) => {
        if (this.disposing) return;
        if (port <= 0) {
          this.fail('本地智能引擎端口分配失败，已自动切换为常规修图模式');
          return;
        }
        this.spawnProcess(python, script, port);
      });
    } catch {
      this.fail('本地智能引擎启动异常，已自动切换为常规修图模式');
    }
  }

  private fail(message: string): void {
    this.starting = false;
    this.message = message;
    this.setStatus('unavailable', message);
  }

  private resolveServerScript(): string | null {
    const candidates = [
      path.join(__dirname, '../../sidecar/server.py'),
      path.join(process.cwd(), 'sidecar', 'server.py')
    ];
    for (const p of candidates) {
      try {
        if (fs.existsSync(p)) return p;
      } catch {
        // try next
      }
    }
    return null;
  }

  private resolvePython(scriptDir: string): string | null {
    const exists = (p: unknown): p is string => {
      if (typeof p !== 'string' || p.trim() === '') return false;
      try {
        return fs.existsSync(p);
      } catch {
        return false;
      }
    };

    for (const key of ['PRISM_SIDECAR_PYTHON', 'PRISM_PYTHON']) {
      const fromEnv = process.env[key];
      if (exists(fromEnv)) return fromEnv;
    }

    try {
      const cfgPath = path.join(scriptDir, 'models.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as { pythonPath?: string };
        if (exists(cfg?.pythonPath)) return cfg.pythonPath as string;
      }
    } catch {
      // 配置文件损坏时静默回退
    }

    // 回退：在 PATH 中寻找常见 Python 可执行文件
    const pathEnv = process.env.PATH || '';
    const names = process.platform === 'win32' ? ['python.exe', 'python3.exe'] : ['python3', 'python'];
    for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
      for (const name of names) {
        const candidate = path.join(dir, name);
        if (exists(candidate)) return candidate;
      }
    }
    return null;
  }

  private pickFreePort(cb: (port: number) => void): void {
    const server = net.createServer();
    let settled = false;
    const finish = (port: number): void => {
      if (settled) return;
      settled = true;
      try {
        server.close();
      } catch {
        // ignore
      }
      cb(port);
    };
    try {
      server.unref();
      server.once('error', () => finish(0));
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        const port = addr && typeof addr === 'object' ? addr.port : 0;
        finish(port);
      });
    } catch {
      finish(0);
    }
  }

  private spawnProcess(python: string, script: string, port: number): void {
    try {
      this.token = crypto.randomBytes(32).toString('hex');
      this.port = port;
      this.stdoutBuf = '';
      this.listeningSeen = false;

      const child = spawn(python, [script, '--host', '127.0.0.1', '--port', String(port)], {
        env: { ...process.env, PRISM_SIDECAR_TOKEN: this.token, PYTHONUTF8: '1' },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      this.child = child;

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string | Buffer) => this.onStdout(String(chunk)));
      // stderr 仅排空，避免管道写满导致子进程阻塞；内容绝不外泄到前端
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', () => {});

      child.once('error', () => this.handleChildDown(child));
      child.once('exit', () => this.handleChildDown(child));
    } catch {
      this.child = null;
      this.port = 0;
      this.token = '';
      this.fail('本地智能引擎启动异常，已自动切换为常规修图模式');
    }
  }

  private handleChildDown(child: ChildProcess): void {
    if (this.child !== child) return;
    this.child = null;
    this.port = 0;
    this.token = '';
    this.starting = false;

    if (this.disposing) {
      this.status = 'unavailable';
      this.message = MESSAGES.unavailable;
      return;
    }

    if (this.restarts < MAX_RESTART) {
      this.restarts += 1;
      this.setStatus('starting', '本地智能引擎正在重新连接，请稍候');
      this.startAndWarmup();
      return;
    }

    this.setStatus('unavailable', MESSAGES.unavailable);
  }

  private onStdout(chunk: string): void {
    this.stdoutBuf += chunk;
    let idx = this.stdoutBuf.indexOf('\n');
    while (idx >= 0) {
      const line = this.stdoutBuf.slice(0, idx).trim();
      this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
      if (line) this.onStdoutLine(line);
      idx = this.stdoutBuf.indexOf('\n');
    }
    if (this.stdoutBuf.length > 64 * 1024) this.stdoutBuf = '';
  }

  private onStdoutLine(line: string): void {
    if (this.listeningSeen) return;
    if (!line.startsWith('{')) return;
    let payload: { event?: string; port?: number } | null = null;
    try {
      payload = JSON.parse(line) as { event?: string; port?: number };
    } catch {
      return;
    }
    if (!payload || payload.event !== 'listening') return;
    this.listeningSeen = true;
    const port = typeof payload.port === 'number' && payload.port > 0 ? payload.port : this.port;
    void this.onListening(port);
  }

  private async onListening(port: number): Promise<void> {
    if (this.disposing) return;
    this.port = port;
    try {
      try {
        await this.request('/warmup', undefined, WARMUP_TIMEOUT_MS, 'POST');
      } catch {
        // 预热失败不致命：仍尝试读取健康信息
      }
      await this.refreshHealth(HEALTH_TIMEOUT_MS);
      this.starting = false;
      this.setStatus('ready');
    } catch {
      this.starting = false;
      this.setStatus('unavailable', MESSAGES.unavailable);
    }
  }

  private async refreshHealth(timeoutMs: number): Promise<void> {
    if (!this.port) throw new Error('no-port');
    const res = await this.request('/health', undefined, timeoutMs, 'GET');
    if (!res.ok) throw new Error(`health-${res.status}`);
    const raw = await res.text();
    const data = JSON.parse(raw) as {
      gpu_name?: string | null;
      slots?: Record<string, unknown>;
    };
    if (typeof data?.gpu_name === 'string' && data.gpu_name) this.gpuName = data.gpu_name;
    if (data?.slots && typeof data.slots === 'object') {
      const slots: Record<string, boolean> = {};
      for (const [k, v] of Object.entries(data.slots)) slots[k] = Boolean(v);
      this.slots = slots;
    }
  }

  private makeBlob(bytes: Uint8Array): Blob {
    const raw = toBytes(bytes);
    const copy = new Uint8Array(raw.byteLength);
    copy.set(raw);
    return new Blob([copy], { type: 'image/png' });
  }

  private async request(
    routePath: string,
    body: FormData | undefined,
    timeoutMs: number,
    method: 'GET' | 'POST' = 'POST'
  ): Promise<MinimalResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { 'X-Prism-Token': this.token };
      return await fetchImpl(`http://127.0.0.1:${this.port}${routePath}`, {
        method,
        headers,
        body,
        signal: controller.signal
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private async runBusy<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.status;
    this.setStatus('busy');
    try {
      return await fn();
    } finally {
      if (!this.disposing && this.child) {
        this.setStatus(prev === 'busy' ? 'ready' : prev);
      }
    }
  }

  private describeHttpError(status: number): string {
    if (status === 401 || status === 403) return ERR_UNAUTHORIZED;
    return ERR_FAILED;
  }

  private describeException(err: unknown): string {
    const name = (err as { name?: string } | null)?.name;
    if (name === 'AbortError' || name === 'TimeoutError') return ERR_TIMEOUT;
    return ERR_FAILED;
  }

  private setStatus(status: SidecarStatus, message?: string): void {
    const nextMessage = message ?? MESSAGES[status];
    const changed = this.status !== status || this.message !== nextMessage;
    this.status = status;
    this.message = nextMessage;
    if (!changed) return;
    try {
      this.listener?.(status);
    } catch {
      // 监听器异常绝不影响主进程
    }
  }
}

export default SidecarManager;
