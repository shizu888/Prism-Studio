import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DshAgentStatusEvent {
  runId: string;
  phase: 'starting' | 'thinking' | 'tool_call' | 'tool_result' | 'done' | 'error' | 'cancelled';
  detail: string;
  tool?: string;
  sessionId?: string;
  text?: string;
}

export interface DshAgentInvokeOptions {
  prompt: string;
  assetId?: string | null;
  assetName?: string;
  imageSize?: string;
  resetSession?: boolean;
}

export interface DshAgentInvokeResult {
  ok: boolean;
  text?: string;
  sessionId?: string;
  error?: string;
  cancelled?: boolean;
}

type StatusEmitter = (ev: DshAgentStatusEvent) => void;

const FIRST_ACTIVITY_TIMEOUT_MS = 45_000;
const TOTAL_RUN_TIMEOUT_MS = 180_000;

const TOOL_LABELS: Record<string, string> = {
  skill: '加载修图规范',
  prism_get_telemetry: '读取画面体检',
  prism_create_mask: '生成选区蒙版',
  prism_apply_layer: '调整图层参数',
  prism_run_cuda_op: '执行局部高清精修',
  prism_capture_compare: '截取前后对比自检',
  prism_present_preview: '准备预览确认',
  prism_manage_layer: '管理修图图层',
  prism_set_view: '切换对比视图'
};

function friendlyToolLabel(rawToolName: string): string {
  const clean = rawToolName.replace(/^mcp__prism_studio__/, '');
  return TOOL_LABELS[clean] || clean;
}

function summarizeStderr(raw: string): string {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('dsh: reasoning:'));
  if (lines.length === 0) return '';
  const tail = lines.slice(-3).join(' / ');
  return tail.length > 180 ? `${tail.slice(0, 180)}…` : tail;
}

function stripYamlValue(raw: string): string {
  const noComment = raw.replace(/\s+#.*$/, '').trim();
  if (
    (noComment.startsWith('"') && noComment.endsWith('"')) ||
    (noComment.startsWith("'") && noComment.endsWith("'"))
  ) {
    return noComment.slice(1, -1).trim();
  }
  return noComment;
}

function extractDefaultMagpieModel(yamlText: string): string | null {
  const lines = yamlText.split(/\r?\n/);
  let inBlock = false;
  let provider = '';
  let model = '';
  for (const line of lines) {
    if (!inBlock) {
      if (/^-\s+id:\s*agent-default-model(?:\s|$|#)/.test(line)) {
        inBlock = true;
      }
      continue;
    }
    if (/^-\s+(?:id|insert):/.test(line)) break;
    const pMatch = line.match(/^\s+provider:\s*(.+)$/);
    if (pMatch) provider = stripYamlValue(pMatch[1]);
    const mMatch = line.match(/^\s+model:\s*(.+)$/);
    if (mMatch) model = stripYamlValue(mMatch[1]);
  }
  return provider === 'magpie' && model ? model : null;
}

function extractConfiguredMagpieModels(yamlText: string): string[] {
  const lines = yamlText.split(/\r?\n/);
  let inLlmPiAi = false;
  let inMagpie = false;
  let magpieIndent = 0;
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const line of lines) {
    if (!inLlmPiAi) {
      if (/^-\s+id:\s*llm-pi-ai(?:\s|$|#)/.test(line)) {
        inLlmPiAi = true;
      }
      continue;
    }
    if (/^-\s+(?:id|insert):/.test(line)) break;
    if (!inMagpie) {
      const m = line.match(/^(\s+)magpie:\s*(?:#.*)?$/);
      if (m) {
        inMagpie = true;
        magpieIndent = m[1].length;
      }
      continue;
    }
    if (/^\s+streamIdleTimeoutMs:/.test(line)) break;
    const nonEmpty = line.match(/^(\s*)\S/);
    if (nonEmpty && nonEmpty[1].length <= magpieIndent) break;
    const idMatch = line.match(/^\s+-\s+id:\s*["']?([^\s"'#]+)["']?/);
    if (idMatch && !seen.has(idMatch[1])) {
      seen.add(idMatch[1]);
      ids.push(idMatch[1]);
    }
  }
  return ids;
}

/**
 * 若 headless profile 的默认 Magpie 模型已从模型列表中下线，
 * 自动生成临时 --patch 覆盖文件，避免 UNKNOWN_MODEL 中断应用内控图。
 */
function resolveMagpieModelPatch(): string | null {
  try {
    const profilesDir = path.join(os.homedir(), '.dsh', 'profiles');
    const headlessPath = path.join(profilesDir, 'headless', 'cordis.patch.yml');
    if (!fs.existsSync(headlessPath)) return null;
    const headlessYaml = fs.readFileSync(headlessPath, 'utf8');
    const defaultModel = extractDefaultMagpieModel(headlessYaml);
    const configuredIds = extractConfiguredMagpieModels(headlessYaml);
    if (!defaultModel || configuredIds.length === 0 || configuredIds.includes(defaultModel)) {
      return null;
    }

    let desktopModel: string | null = null;
    const desktopPath = path.join(profilesDir, 'desktop', 'cordis.patch.yml');
    if (fs.existsSync(desktopPath)) {
      desktopModel = extractDefaultMagpieModel(fs.readFileSync(desktopPath, 'utf8'));
    }

    const fallbackModel =
      (desktopModel && configuredIds.includes(desktopModel) ? desktopModel : null) ??
      configuredIds.find((id) => /deepseek/i.test(id)) ??
      configuredIds[0];

    const outDir = path.join(process.env.LOCALAPPDATA || os.tmpdir(), 'PrismStudioModels');
    fs.mkdirSync(outDir, { recursive: true });
    const patchPath = path.join(outDir, 'dsh_model_override.yml');
    const patchYaml = [
      '- id: agent-default-model',
      '  config:',
      '    provider: magpie',
      `    model: "${fallbackModel}"`,
      ''
    ].join('\n');
    fs.writeFileSync(patchPath, patchYaml, 'utf8');
    return patchPath;
  } catch {
    return null;
  }
}

/**
 * 生产级 DSH（DeepSeek Harness）多轮无头调度器：
 * - 严格通过 `dsh --profile headless --json --approval-policy never [--session-id <sid>] -`
 *   经 `stdin` UTF-8 传递任务（避开 Windows 引号/换行/中文转义问题）；
 * - 按 `assetId` 缓存 `sessionId` 支持连续追问；
 * - 实时解析 NDJSON 事件流并通过 `agent:status` 推送中文进度；
 * - 超时或报错直接返回明确原因，绝不偷换写死脚本。
 */
export class DshAgentBridge {
  private child: ChildProcess | null = null;
  private emitStatus: StatusEmitter | null = null;
  private activeRunId: string | null = null;
  private activeResolve: ((res: DshAgentInvokeResult) => void) | null = null;
  private timeoutTimer: NodeJS.Timeout | null = null;
  private cancelledFlag = false;
  private sessionByAsset = new Map<string, string>();
  private hasSeenMcpHit = false;
  private lastEmittedTool: string | null = null;

  setStatusListener(listener: StatusEmitter): void {
    this.emitStatus = listener;
  }

  /** 主进程收到任意 Prism MCP 工具回调时保活并刷新 180s 总超时 */
  notifyMcpToolHit(toolName: string): void {
    if (!this.activeRunId) return;
    if (!this.hasSeenMcpHit) {
      this.hasSeenMcpHit = true;
      this.armTimeout(TOTAL_RUN_TIMEOUT_MS, 'DSH 修图耗时较长已超时，请重试');
    }
    if (this.lastEmittedTool !== toolName) {
      this.lastEmittedTool = toolName;
      this.emitStatus?.({
        runId: this.activeRunId,
        phase: 'tool_call',
        tool: toolName,
        detail: `DSH · ${friendlyToolLabel(toolName)}…`
      });
    }
  }

  resetSession(assetId?: string | null): void {
    if (assetId) {
      this.sessionByAsset.delete(assetId);
    } else {
      this.sessionByAsset.clear();
    }
  }

  private resolveDshEntry(): { mode: 'node' | 'cmd'; file: string } | null {
    const appData = process.env.APPDATA;
    const binJs = appData
      ? path.join(appData, 'npm', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      : null;
    const cmd = appData ? path.join(appData, 'npm', 'dsh.cmd') : null;
    if (binJs && fs.existsSync(binJs)) return { mode: 'node', file: binJs };
    if (cmd && fs.existsSync(cmd)) return { mode: 'cmd', file: cmd };
    return null;
  }

  private buildPrompt(opts: DshAgentInvokeOptions, isResume: boolean): string {
    const imgMeta = [
      opts.assetName ? `当前照片：${opts.assetName}` : null,
      opts.imageSize ? `分辨率：${opts.imageSize}` : null
    ]
      .filter(Boolean)
      .join('，');

    if (isResume) {
      return [
        imgMeta ? `（${imgMeta}）` : null,
        `用户继续指令：${opts.prompt.trim()}`,
        '请直接通过 mcp__prism_studio__* 工具继续调整；如有画面改动，收尾请调用 prism_present_preview。最后用 1~2 句简洁中文回复。'
      ]
        .filter(Boolean)
        .join('\n');
    }

    return [
      '你是 Prism Studio 的修图助手。你已接入 mcp__prism_studio__* 的 8 个 MCP 工具。',
      imgMeta || null,
      '请严格按以下规范完成用户需求：',
      '1) 涉及调色或精修时，先调用 prism_get_telemetry 读取客观画面指标；',
      '2) 按需求调用 prism_create_mask / prism_apply_layer / prism_run_cuda_op / prism_manage_layer / prism_set_view；',
      '3) 超分（super_res）始终全图执行，不要先建局部选区；',
      '4) 若进行了实质性画面修改，收尾务必调用 prism_present_preview 让顶部灵动岛弹出「落实 / 退回」；',
      '5) 最后仅用 1~2 句通俗中文总结做了哪些修改，不要输出冗长 JSON。',
      `用户需求：${opts.prompt.trim()}`
    ]
      .filter(Boolean)
      .join('\n');
  }

  private armTimeout(ms: number, message: string): void {
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    this.timeoutTimer = setTimeout(() => {
      const cb = this.activeResolve;
      const runId = this.activeRunId;
      this.activeResolve = null;
      this.activeRunId = null;
      this.killChild();
      if (runId) {
        this.emitStatus?.({ runId, phase: 'error', detail: message });
      }
      cb?.({ ok: false, error: message });
    }, ms);
  }

  async invoke(opts: DshAgentInvokeOptions): Promise<DshAgentInvokeResult> {
    const promptText = (opts.prompt || '').trim();
    if (!promptText) {
      return { ok: false, error: '请输入修图指令' };
    }

    this.cancel();

    const entry = this.resolveDshEntry();
    if (!entry) {
      const msg = '未检测到本机 DSH CLI，请确认已安装 DeepSeek Harness';
      this.emitStatus?.({ runId: crypto.randomUUID(), phase: 'error', detail: msg });
      return { ok: false, error: msg };
    }

    const assetKey = opts.assetId || '__default__';
    if (opts.resetSession) {
      this.sessionByAsset.delete(assetKey);
    }
    const existingSessionId = this.sessionByAsset.get(assetKey) || null;

    const runId = crypto.randomUUID();
    this.activeRunId = runId;
    this.cancelledFlag = false;
    this.hasSeenMcpHit = false;
    this.lastEmittedTool = null;

    const modelPatchPath = resolveMagpieModelPatch();
    const cliArgs = ['--profile', 'headless'];
    if (modelPatchPath) {
      cliArgs.push('--patch', modelPatchPath);
    }
    cliArgs.push('--json', '--approval-policy', 'never');
    if (existingSessionId) {
      cliArgs.push('--session-id', existingSessionId);
    }
    cliArgs.push('-');

    const fullPrompt = this.buildPrompt(opts, Boolean(existingSessionId));
    this.emitStatus?.({
      runId,
      phase: 'starting',
      sessionId: existingSessionId ?? undefined,
      detail: existingSessionId ? 'DSH · 延续当前对话…' : 'DSH · 正在连接…'
    });

    return new Promise<DshAgentInvokeResult>((resolve) => {
      this.activeResolve = resolve;
      let stdoutBuf = '';
      let stderrBuf = '';
      let latestSessionId: string | undefined = existingSessionId ?? undefined;
      let latestText = '';
      let finalText = '';
      let finalError = '';
      let finalReceived = false;
      let upgradedTimeout = false;

      const finish = (res: DshAgentInvokeResult) => {
        if (this.timeoutTimer) {
          clearTimeout(this.timeoutTimer);
          this.timeoutTimer = null;
        }
        const cb = this.activeResolve;
        this.activeResolve = null;
        this.activeRunId = null;
        if (cb) cb(res);
      };

      this.armTimeout(FIRST_ACTIVITY_TIMEOUT_MS, 'DSH 响应超时，请检查本机模型网关是否已启动');

      try {
        const child =
          entry.mode === 'node'
            ? spawn('node', [entry.file, ...cliArgs], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true
              })
            : spawn('cmd.exe', ['/d', '/s', '/c', entry.file, ...cliArgs], {
                stdio: ['pipe', 'pipe', 'pipe'],
                windowsHide: true
              });

        this.child = child;

        const handleJsonLine = (rawLine: string) => {
          const line = rawLine.trim();
          if (!line) return;
          let ev: Record<string, any>;
          try {
            ev = JSON.parse(line);
          } catch {
            return;
          }

          if (!upgradedTimeout) {
            upgradedTimeout = true;
            this.armTimeout(TOTAL_RUN_TIMEOUT_MS, 'DSH 修图耗时较长已超时，请重试');
          }

          if (ev.type === 'session' && typeof ev.sessionId === 'string' && ev.sessionId) {
            latestSessionId = ev.sessionId;
            this.sessionByAsset.set(assetKey, ev.sessionId);
            this.emitStatus?.({
              runId,
              phase: 'thinking',
              sessionId: ev.sessionId,
              detail: 'DSH · 正在分析画面与需求…'
            });
            return;
          }

          if (ev.type === 'status') {
            if (ev.phase === 'turn_start' || ev.phase === 'step_start') {
              this.lastEmittedTool = null;
              this.emitStatus?.({
                runId,
                phase: 'thinking',
                sessionId: latestSessionId,
                detail: 'DSH · 正在思考下一步…'
              });
            }
            return;
          }

          if (ev.type === 'tool_call' && typeof ev.tool === 'string') {
            const cleanTool = ev.tool.replace(/^mcp__prism_studio__/, '');
            this.lastEmittedTool = cleanTool;
            this.emitStatus?.({
              runId,
              phase: 'tool_call',
              tool: ev.tool,
              sessionId: latestSessionId,
              detail: `DSH · ${friendlyToolLabel(ev.tool)}…`
            });
            return;
          }

          if (ev.type === 'tool_result') {
            this.lastEmittedTool = null;
            this.emitStatus?.({
              runId,
              phase: 'tool_result',
              sessionId: latestSessionId,
              detail: ev.status === 'error' ? 'DSH · 工具返回异常，正在调整…' : 'DSH · 步骤完成，继续处理…'
            });
            return;
          }

          if (ev.type === 'text' && typeof ev.text === 'string' && ev.text.trim()) {
            latestText = ev.text.trim();
            return;
          }

          if (ev.type === 'final') {
            finalReceived = true;
            if (typeof ev.sessionId === 'string' && ev.sessionId) {
              latestSessionId = ev.sessionId;
              this.sessionByAsset.set(assetKey, ev.sessionId);
            }
            if (typeof ev.text === 'string' && ev.text.trim()) {
              finalText = ev.text.trim();
            }
            if (ev.reason?.kind === 'error' && typeof ev.reason?.error?.message === 'string') {
              finalError = ev.reason.error.message.trim();
            }
          }
        };

        child.stdout?.on('data', (chunk: Buffer) => {
          stdoutBuf += chunk.toString('utf8');
          const lines = stdoutBuf.split(/\r?\n/);
          stdoutBuf = lines.pop() ?? '';
          for (const l of lines) handleJsonLine(l);
        });

        child.stderr?.on('data', (chunk: Buffer) => {
          stderrBuf += chunk.toString('utf8');
          if (stderrBuf.length > 8192) {
            stderrBuf = stderrBuf.slice(-8192);
          }
        });

        child.stdin?.on('error', () => {
          // 忽略子进程提前关闭 stdin 引发的 EPIPE
        });
        child.stdin?.end(fullPrompt, 'utf8');

        child.once('error', (err) => {
          this.child = null;
          if (this.cancelledFlag) return;
          const msg = `启动 DSH 失败：${err.message}`;
          this.emitStatus?.({ runId, phase: 'error', detail: msg });
          finish({ ok: false, error: msg, sessionId: latestSessionId });
        });

        child.once('exit', (code) => {
          if (stdoutBuf.trim()) handleJsonLine(stdoutBuf);
          this.child = null;
          if (this.cancelledFlag) {
            finish({ ok: false, cancelled: true, sessionId: latestSessionId });
            return;
          }
          const reply = (finalText || latestText).trim();
          if (code === 0 && !finalError && (finalReceived || reply)) {
            this.emitStatus?.({
              runId,
              phase: 'done',
              sessionId: latestSessionId,
              text: reply || '已完成处理',
              detail: reply || 'DSH 已完成处理'
            });
            finish({
              ok: true,
              text: reply || '已完成处理',
              sessionId: latestSessionId
            });
            return;
          }
          const errHint = finalError || summarizeStderr(stderrBuf);
          const msg = errHint
            ? `DSH 执行失败：${errHint}`
            : `DSH 执行异常退出（code ${code ?? -1}），请检查模型网关是否就绪`;
          this.emitStatus?.({
            runId,
            phase: 'error',
            sessionId: latestSessionId,
            detail: msg
          });
          finish({ ok: false, error: msg, sessionId: latestSessionId });
        });
      } catch (err) {
        this.killChild();
        const msg = `DSH 调度异常：${err instanceof Error ? err.message : String(err)}`;
        this.emitStatus?.({ runId, phase: 'error', detail: msg });
        finish({ ok: false, error: msg });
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
    const runId = this.activeRunId;
    const cb = this.activeResolve;
    if (this.timeoutTimer) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
    this.cancelledFlag = true;
    this.lastEmittedTool = null;
    this.activeResolve = null;
    this.activeRunId = null;
    this.killChild();
    if (runId) {
      this.emitStatus?.({ runId, phase: 'cancelled', detail: '已停止 DSH 执行' });
    }
    cb?.({ ok: false, cancelled: true });
  }

  dispose(): void {
    this.cancel();
  }
}
