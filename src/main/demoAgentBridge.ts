import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export interface DemoAgentStatusEvent {
  phase: 'starting' | 'tool_call' | 'done' | 'fallback' | 'error';
  detail: string;
}

export interface DemoAgentInvokeOptions {
  prompt: string;
  forceOffline?: boolean;
  mcpUrl?: string;
}

export interface DemoAgentInvokeResult {
  ok: boolean;
  mode: 'agent' | 'fallback';
  message: string;
}

type StatusEmitter = (ev: DemoAgentStatusEvent) => void;

/**
 * 实机演示双保险 Agent 桥接器：
 * - 优先尝试调起本机真实外部 Agent CLI（如 dsh）经本机 MCP 自主操盘；
 * - 若未安装 / 强制离线 / 教室断网 / 8 秒内未见真实 MCP 工具回调，则平滑返回 fallback，
 *   由渲染进程立即无痕接管执行 100% 真 CUDA 侧车管线（SAM 2 + LaMa + LUT + Real-ESRGAN）。
 */
export class DemoAgentBridge {
  private child: ChildProcess | null = null;
  private emitStatus: StatusEmitter | null = null;
  private mcpActivitySeen = false;
  private activeResolve: ((res: DemoAgentInvokeResult) => void) | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;

  setStatusListener(listener: StatusEmitter): void {
    this.emitStatus = listener;
  }

  /** 主进程收到任意 MCP 工具调用时通知桥接器，解除首次响应看门狗 */
  notifyMcpToolHit(toolName: string): void {
    this.mcpActivitySeen = true;
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.emitStatus?.({ phase: 'tool_call', detail: `外部 Agent 正在调用 ${toolName}` });
  }

  private resolveDshCommand(): string | null {
    const appData = process.env.APPDATA;
    const candidates = [
      appData ? path.join(appData, 'npm', 'dsh.cmd') : null,
      appData ? path.join(appData, 'npm', 'dsh.ps1') : null
    ].filter((x): x is string => Boolean(x));

    for (const p of candidates) {
      if (fs.existsSync(p)) return p;
    }
    return null;
  }

  async invoke(opts: DemoAgentInvokeOptions): Promise<DemoAgentInvokeResult> {
    this.cancel();

    if (opts.forceOffline) {
      this.emitStatus?.({ phase: 'fallback', detail: '已切换本地真 CUDA 侧车直连管线' });
      return { ok: true, mode: 'fallback', message: '本地真 CUDA 管线接管' };
    }

    const dshCmd = this.resolveDshCommand();
    if (!dshCmd || !opts.mcpUrl) {
      this.emitStatus?.({ phase: 'fallback', detail: '外部 Agent 未配置，自动启用本地真 CUDA 管线' });
      return { ok: true, mode: 'fallback', message: '本地真 CUDA 管线接管' };
    }

    this.mcpActivitySeen = false;
    this.emitStatus?.({ phase: 'starting', detail: '正在连线本地 Agent 经 MCP 操盘…' });

    const systemPrompt = [
      `Prism Studio 内置 MCP 端点已就绪：${opts.mcpUrl}。`,
      '请严格通过 Prism Studio 的 MCP 工具完成以下修图任务：',
      '1) 调用 prism_get_telemetry 读取当前画面状态；',
      '2) 若画面存在抢镜路人或角落水印，调用 prism_create_mask + prism_run_cuda_op(inpaint/watermark) 消除；',
      '3) 调用 prism_apply_layer 添加暮光风格 3D LUT、细腻 S 曲线与 HSL；',
      '4) 若分辨率偏低，调用 prism_run_cuda_op(super_res, scaleFactor=2)；',
      '5) 最后务必调用 prism_present_preview 进入对比态等待用户确认。',
      `用户需求：${opts.prompt}`
    ].join('\n');

    return new Promise<DemoAgentInvokeResult>((resolve) => {
      this.activeResolve = resolve;

      const finish = (res: DemoAgentInvokeResult) => {
        if (this.watchdogTimer) {
          clearTimeout(this.watchdogTimer);
          this.watchdogTimer = null;
        }
        const cb = this.activeResolve;
        this.activeResolve = null;
        if (cb) cb(res);
      };

      try {
        const isPs1 = dshCmd.toLowerCase().endsWith('.ps1');
        const child = isPs1
          ? spawn(
              'powershell.exe',
              ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', dshCmd, '-p', systemPrompt],
              { stdio: 'ignore', windowsHide: true }
            )
          : spawn(dshCmd, ['-p', systemPrompt], {
              stdio: 'ignore',
              windowsHide: true,
              shell: true
            });

        this.child = child;

        // 8 秒首次 MCP 回调看门狗：若断网、鉴权失效或外部 Agent 未配置 prism MCP，无痕降级到本地真 CUDA
        this.watchdogTimer = setTimeout(() => {
          if (!this.mcpActivitySeen) {
            this.killChild();
            this.emitStatus?.({
              phase: 'fallback',
              detail: '自动切换本地真 CUDA 管线确保现场零等待'
            });
            finish({ ok: true, mode: 'fallback', message: '自动降级至本地真 CUDA 管线' });
          }
        }, 8_500);

        child.once('error', () => {
          this.child = null;
          this.emitStatus?.({ phase: 'fallback', detail: '外部 Agent 启动受限，已无缝切至本地真 CUDA' });
          finish({ ok: true, mode: 'fallback', message: '本地真 CUDA 管线接管' });
        });

        child.once('exit', (code) => {
          this.child = null;
          if (this.mcpActivitySeen && code === 0) {
            this.emitStatus?.({ phase: 'done', detail: '外部 Agent 已完成全部 MCP 修图步骤' });
            finish({ ok: true, mode: 'agent', message: '外部 Agent 已完成 MCP 连招' });
          } else if (this.mcpActivitySeen) {
            this.emitStatus?.({ phase: 'done', detail: '外部 Agent 执行结束' });
            finish({ ok: true, mode: 'agent', message: '外部 Agent 执行结束' });
          } else {
            this.emitStatus?.({ phase: 'fallback', detail: '已无缝切至本地真 CUDA 管线' });
            finish({ ok: true, mode: 'fallback', message: '本地真 CUDA 管线接管' });
          }
        });
      } catch {
        this.killChild();
        finish({ ok: true, mode: 'fallback', message: '本地真 CUDA 管线接管' });
      }
    });
  }

  private killChild(): void {
    const c = this.child;
    this.child = null;
    if (!c) return;
    try {
      if (process.platform === 'win32' && c.pid) {
        spawn('taskkill', ['/PID', String(c.pid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true
        });
      } else {
        c.kill('SIGTERM');
      }
    } catch {
      // ignore
    }
  }

  cancel(): void {
    if (this.watchdogTimer) {
      clearTimeout(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    this.killChild();
    if (this.activeResolve) {
      const cb = this.activeResolve;
      this.activeResolve = null;
      cb({ ok: false, mode: 'fallback', message: '已取消' });
    }
  }

  dispose(): void {
    this.cancel();
  }
}
