import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentStatusEvent, AgentTimelineBlock } from '../shared/types';

export interface OpenCodeAgentInvokeOptions {
  prompt: string;
  assetId?: string | null;
  assetName?: string;
  imageSize?: string;
  resetSession?: boolean;
}

export interface OpenCodeAgentInvokeResult {
  ok: boolean;
  text?: string;
  sessionId?: string;
  error?: string;
  cancelled?: boolean;
}

type StatusEmitter = (ev: AgentStatusEvent) => void;

const FIRST_ACTIVITY_TIMEOUT_MS = 90_000;
const TOTAL_RUN_TIMEOUT_MS = 420_000;

// 可通过环境变量 PRISM_AGENT_MODEL 覆盖，格式形如 "provider/model" 或 "provider/model#variant"
const PRISM_AGENT_MODEL = process.env.PRISM_AGENT_MODEL || 'magpie/workbuddy/deepseek-v4.1-flash#high';

const TOOL_LABELS: Record<string, string> = {
  prism_get_telemetry: '读取画面体检',
  prism_create_mask: '创建选区',
  prism_apply_layer: '调整图层',
  prism_run_cuda_op: '局部处理',
  prism_capture_compare: '截取前后对比',
  prism_present_preview: '准备预览',
  prism_manage_layer: '管理图层',
  prism_set_view: '切换视图',
  read: '读取文件',
  glob: '查找文件',
  grep: '搜索文件',
  bash: '执行命令'
};

function friendlyToolLabel(rawTool: string): string {
  const clean = rawTool.replace(/^mcp__[^_]+__/, '');
  const canonical =
    Object.keys(TOOL_LABELS).find((k) => clean === k || clean.endsWith(`_${k}`)) ?? clean;
  return TOOL_LABELS[canonical] || canonical;
}

function oneLine(raw: unknown, max = 180): string {
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const line = raw.replace(/\s+/g, ' ').trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

function summarizeStderr(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('INFO') && !l.startsWith('DEBUG'));
  if (lines.length === 0) return '';
  return oneLine(lines.slice(-2).join(' / '), 180);
}

function findOnPath(names: string[]): string | null {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32' ? ['', '.exe', '.cmd', '.bat'] : [''];
  for (const dir of dirs) {
    for (const name of names) {
      for (const ext of exts) {
        const p = path.join(dir, `${name}${ext}`);
        try {
          if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
        } catch {
          // continue
        }
      }
    }
  }
  return null;
}

function resolveOpencodeCli(): string | null {
  const envCandidates = [process.env.PRISM_OPENCODE_CLI, process.env.OPENCODE_CLI].filter(
    (v): v is string => Boolean(v && v.trim())
  );
  for (const p of envCandidates) {
    try {
      if (fs.existsSync(p)) return p;
    } catch {
      // continue
    }
  }

  // Rune / OpenCode Desktop 自带 CLI 的常见安装位置
  const appData = process.env.APPDATA;
  if (appData) {
    const cliRoot = path.join(appData, 'rune-opencode.stable', 'cli');
    try {
      if (fs.existsSync(cliRoot)) {
        const dirs = fs
          .readdirSync(cliRoot)
          .sort()
          .reverse();
        for (const dir of dirs) {
          for (const exe of ['opencode-cli.exe', 'opencode.exe']) {
            const p = path.join(cliRoot, dir, exe);
            if (fs.existsSync(p)) return p;
          }
        }
      }
    } catch {
      // continue
    }
  }

  const onPath = findOnPath(['opencode', 'opencode-cli']);
  if (onPath) return onPath;

  const localPrograms = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop')
    : null;
  if (localPrograms) {
    for (const exe of ['opencode-cli.exe', 'opencode.exe']) {
      const p = path.join(localPrograms, exe);
      try {
        if (fs.existsSync(p)) return p;
      } catch {
        // continue
      }
    }
  }
  return null;
}

function newSessionId(): string {
  return `ses_prism_${crypto.randomBytes(12).toString('hex')}`;
}

function ensureAgentWorkspace(mcpUrl: string): string {
  const base = process.env.LOCALAPPDATA || os.tmpdir();
  const workspace = path.join(base, 'PrismStudioModels', 'agent_workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const config = {
    $schema: 'https://opencode.ai/config.json',
    model: PRISM_AGENT_MODEL,
    mcp: {
      servers: {
        prism_studio: {
          type: 'remote',
          url: mcpUrl
        }
      }
    }
  };
  fs.writeFileSync(path.join(workspace, 'opencode.json'), JSON.stringify(config, null, 2), 'utf8');
  const instructions = [
    '# Prism Studio 修图助手',
    '',
    '- 只通过 Prism Studio MCP 工具（prism_get_telemetry / prism_create_mask / prism_apply_layer / prism_run_cuda_op / prism_capture_compare / prism_present_preview / prism_manage_layer / prism_set_view）操作当前图片。',
    '- 不读写任何文件，不执行命令，不做与修图无关的操作。',
    '- 流程：先 prism_get_telemetry 读取画面与 cleanupBlocks；再按需 prism_apply_layer 或 prism_create_mask + prism_run_cuda_op；有画面改动时先 prism_capture_compare 自检，最后 prism_present_preview 交给用户确认（落实/退回）。',
    '- 目标跨多个清理识别区块时，把对应 blockIds 一起传给 prism_create_mask 合并为一个准确蒙版，再执行一次局部处理，禁止逐块重复推理。',
    '- 去水印必须在画面中定位水印的准确 bbox（或精确点选坐标）后再创建蒙版，禁止猜测右下角；蒙版过大时先收紧。',
    '- 思考与步骤描述保持极简，只写结论/动作/结果，不写“我现在将为您…”之类冗余说明；最终只回复 1~2 句结论。',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(workspace, 'AGENTS.md'), instructions, 'utf8');
  return workspace;
}

/**
 * OpenCode 接入 Prism：
 * - Prism 暴露 MCP 工具端点；
 * - 这里通过 OpenCode CLI（`opencode run --format json --thinking`）把用户指令送入 OpenCode 会话；
 * - 解析 OpenCode 的 NDJSON 事件块（reasoning / tool_use / text）作为灵动岛时间线数据；
 * - 不修改 OpenCode 本体，不使用其 TUI。
 */
export class OpenCodeAgentBridge {
  private child: ChildProcess | null = null;
  private emitStatus: StatusEmitter | null = null;
  private activeRunId: string | null = null;
  private activeResolve: ((res: OpenCodeAgentInvokeResult) => void) | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private cancelledFlag = false;
  private activeSessionId: string | null = null;
  private hasSeenMcpHit = false;
  private sessionByAsset = new Map<string, string>();
  private readonly getMcpUrl: () => string | undefined;

  constructor(getMcpUrl: () => string | undefined) {
    this.getMcpUrl = getMcpUrl;
  }

  setStatusListener(listener: StatusEmitter): void {
    this.emitStatus = listener;
  }

  /** 主进程收到任意 Prism MCP 工具回调时刷新总超时 */
  notifyMcpToolHit(toolName: string): void {
    if (!this.activeRunId) return;
    if (!this.hasSeenMcpHit) {
      this.hasSeenMcpHit = true;
      this.armTimeout(TOTAL_RUN_TIMEOUT_MS, '处理耗时较长已超时，请重试');
    }
    this.emitStatus?.({
      runId: this.activeRunId,
      phase: 'tool_call',
      tool: toolName,
      detail: friendlyToolLabel(toolName)
    });
  }

  resetSession(assetId?: string | null): void {
    if (assetId) this.sessionByAsset.delete(assetId);
    else this.sessionByAsset.clear();
  }

  private emitBlock(runId: string, block: AgentTimelineBlock, sessionId?: string): void {
    this.emitStatus?.({
      runId,
      phase: 'block',
      detail: '',
      sessionId,
      block
    });
  }

  private armTimeout(ms: number, message: string): void {
    if (this.timeoutTimer) clearTimeout(this.timeoutTimer);
    this.timeoutTimer = setTimeout(() => {
      const cb = this.activeResolve;
      const runId = this.activeRunId;
      const sid = this.activeSessionId;
      this.activeResolve = null;
      this.activeRunId = null;
      this.activeSessionId = null;
      this.interruptSession(sid);
      this.killChild();
      if (runId) {
        this.emitStatus?.({ runId, phase: 'error', detail: message });
      }
      cb?.({ ok: false, error: message, sessionId: sid ?? undefined });
    }, ms);
  }

  async invoke(opts: OpenCodeAgentInvokeOptions): Promise<OpenCodeAgentInvokeResult> {
    const promptText = (opts.prompt || '').trim();
    if (!promptText) return { ok: false, error: '请输入修图指令' };

    this.cancel();

    const cli = resolveOpencodeCli();
    if (!cli) {
      const msg = '未检测到本机 OpenCode CLI，请安装 OpenCode 或设置 PRISM_OPENCODE_CLI';
      this.emitStatus?.({ runId: crypto.randomUUID(), phase: 'error', detail: msg });
      return { ok: false, error: msg };
    }

    const mcpUrl = this.getMcpUrl?.();
    if (!mcpUrl) {
      const msg = 'Prism 控制通道尚未就绪，请稍后重试';
      this.emitStatus?.({ runId: crypto.randomUUID(), phase: 'error', detail: msg });
      return { ok: false, error: msg };
    }

    let workspace: string;
    try {
      workspace = ensureAgentWorkspace(mcpUrl);
    } catch (err) {
      const msg = `初始化会话工作区失败：${err instanceof Error ? err.message : String(err)}`;
      this.emitStatus?.({ runId: crypto.randomUUID(), phase: 'error', detail: msg });
      return { ok: false, error: msg };
    }

    const assetKey = opts.assetId || '__default__';
    if (opts.resetSession) this.sessionByAsset.delete(assetKey);
    const existing = this.sessionByAsset.get(assetKey) || null;
    const sessionId = existing ?? newSessionId();
    this.sessionByAsset.set(assetKey, sessionId);

    const meta = [
      opts.assetName ? `当前照片：${opts.assetName}` : null,
      opts.imageSize ? `分辨率：${opts.imageSize}` : null
    ]
      .filter(Boolean)
      .join('，');
    const prompt = existing
      ? `${meta ? `（${meta}）` : ''}用户继续指令：${promptText}`
      : `用户需求：${promptText}`;

    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.activeSessionId = sessionId;
    this.cancelledFlag = false;
    this.hasSeenMcpHit = false;

    this.emitStatus?.({
      runId,
      phase: 'starting',
      sessionId,
      detail: existing ? '正在延续当前对话…' : '正在连接…'
    });

    const args = [
      'run',
      '--format',
      'json',
      '--thinking',
      '--model',
      PRISM_AGENT_MODEL,
      '--session',
      sessionId,
      prompt
    ];

    return new Promise<OpenCodeAgentInvokeResult>((resolve) => {
      this.activeResolve = resolve;
      let stdoutBuf = '';
      let stderrBuf = '';
      let latestText = '';
      let finalError = '';
      let gotAnyEvent = false;
      let finished = false;

      const finish = (res: OpenCodeAgentInvokeResult) => {
        if (finished) return;
        finished = true;
        if (this.timeoutTimer) {
          clearTimeout(this.timeoutTimer);
          this.timeoutTimer = null;
        }
        const cb = this.activeResolve;
        this.activeResolve = null;
        this.activeRunId = null;
        this.activeSessionId = null;
        cb?.(res);
      };

      this.armTimeout(FIRST_ACTIVITY_TIMEOUT_MS, '响应超时，请检查 OpenCode 服务是否就绪');

      const handleJsonLine = (rawLine: string) => {
        const line = rawLine.trim();
        if (!line) return;
        let ev: Record<string, any>;
        try {
          ev = JSON.parse(line);
        } catch {
          return;
        }
        gotAnyEvent = true;
        this.armTimeout(TOTAL_RUN_TIMEOUT_MS, '处理耗时较长已超时，请重试');
        const part = ev.part || {};
        const partId = String(part.id || part.partID || crypto.randomUUID());

        if (ev.type === 'reasoning') {
          const text = typeof part.text === 'string' ? part.text.trim() : '';
          if (!text) return;
          const t = part.time || {};
          const durationMs =
            typeof t.start === 'number' && typeof t.end === 'number' ? t.end - t.start : undefined;
          this.emitBlock(
            runId,
            { id: `rs_${partId}`, kind: 'reasoning', text, status: 'done', durationMs },
            sessionId
          );
          return;
        }

        if (ev.type === 'tool_use') {
          const rawTool = typeof part.tool === 'string' ? part.tool : 'tool';
          const state = part.state || {};
          const status = state.status === 'error' ? 'error' : 'done';
          const detailSource =
            status === 'error'
              ? state.error || state.output || ''
              : state.output || state.title || state.input || '';
          const rawDetail =
            typeof detailSource === 'string' ? detailSource : JSON.stringify(detailSource) ?? '';
          const detail = rawDetail.slice(0, 1200);
          const t = state.time || {};
          const durationMs =
            typeof t.start === 'number' && typeof t.end === 'number' ? t.end - t.start : undefined;
          this.emitBlock(
            runId,
            {
              id: `tool_${partId}`,
              kind: 'tool',
              tool: friendlyToolLabel(rawTool),
              status,
              detail,
              durationMs
            },
            sessionId
          );
          return;
        }

        if (ev.type === 'text') {
          const text = typeof part.text === 'string' ? part.text.trim() : '';
          if (!text) return;
          latestText = text;
          this.emitBlock(
            runId,
            { id: `text_${partId}`, kind: 'text', text, status: 'done' },
            sessionId
          );
          return;
        }

        if (ev.type === 'error') {
          const msg =
            typeof ev.error === 'string'
              ? ev.error
              : oneLine(ev.error?.message || ev.error?.error || ev.error, 220);
          finalError = msg || 'OpenCode 执行失败';
          this.emitStatus?.({ runId, phase: 'error', detail: finalError, sessionId });
        }
      };

      try {
        const child = spawn(cli, args, {
          cwd: workspace,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true
        });
        this.child = child;

        child.stdout?.setEncoding('utf8');
        child.stdout?.on('data', (chunk: string | Buffer) => {
          stdoutBuf += String(chunk);
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          for (const l of lines) handleJsonLine(l);
        });

        child.stderr?.setEncoding('utf8');
        child.stderr?.on('data', (chunk: string | Buffer) => {
          stderrBuf += String(chunk);
          if (stderrBuf.length > 8192) stderrBuf = stderrBuf.slice(-8192);
        });

        child.once('error', (err) => {
          this.child = null;
          if (this.cancelledFlag) return;
          const msg = `启动 OpenCode 失败：${err.message}`;
          this.emitStatus?.({ runId, phase: 'error', detail: msg, sessionId });
          finish({ ok: false, error: msg, sessionId });
        });

        child.once('exit', (code) => {
          if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
          this.child = null;
          if (this.cancelledFlag) {
            finish({ ok: false, cancelled: true, sessionId });
            return;
          }
          if (finalError) {
            const msg = `执行失败：${finalError}`;
            this.emitStatus?.({ runId, phase: 'error', detail: msg, sessionId });
            finish({ ok: false, error: msg, sessionId });
            return;
          }
          if (code === 0 && gotAnyEvent) {
            const reply = latestText || '已完成';
            this.emitStatus?.({
              runId,
              phase: 'done',
              sessionId,
              text: reply,
              detail: reply
            });
            finish({ ok: true, text: reply, sessionId });
            return;
          }
          const hint = summarizeStderr(stderrBuf);
          const msg = hint
            ? `执行失败：${hint}`
            : `执行异常退出（code ${code ?? -1}），请检查 OpenCode 服务是否就绪`;
          this.emitStatus?.({ runId, phase: 'error', detail: msg, sessionId });
          finish({ ok: false, error: msg, sessionId });
        });
      } catch (err) {
        const msg = `调度异常：${err instanceof Error ? err.message : String(err)}`;
        this.emitStatus?.({ runId, phase: 'error', detail: msg, sessionId });
        finish({ ok: false, error: msg, sessionId });
      }
    });
  }

  private interruptSession(sessionId: string | null): void {
    if (!sessionId) return;
    const cli = resolveOpencodeCli();
    if (!cli) return;
    try {
      const p = spawn(cli, ['api', 'post', `/api/session/${sessionId}/interrupt`], {
        stdio: 'ignore',
        windowsHide: true
      });
      p.on('error', () => {});
    } catch {
      // ignore
    }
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
    const runId = this.activeRunId;
    const cb = this.activeResolve;
    const sid = this.activeSessionId;
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    this.cancelledFlag = true;
    this.activeResolve = null;
    this.activeRunId = null;
    this.activeSessionId = null;
    this.interruptSession(sid);
    this.killChild();
    if (runId) {
      this.emitStatus?.({ runId, phase: 'cancelled', detail: '已停止' });
    }
    cb?.({ ok: false, cancelled: true });
  }

  dispose(): void {
    this.cancel();
  }
}
