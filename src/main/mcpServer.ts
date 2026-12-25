/**
 * Prism Studio · 内置标准 MCP Server（Phase E / Task D5）
 *
 * - 基于官方 `@modelcontextprotocol/sdk`（McpServer + StreamableHTTPServerTransport）
 * - 仅监听 127.0.0.1（默认尝试 47621，冲突时自动回退系统分配空闲端口）
 * - 完整实现 `src/shared/mcpContract.ts` 锁定的 8 个原子修图工具，并暴露本地 Skill 文档资源
 * - 启动后将端点信息写入 `%LOCALAPPDATA%\PrismStudioModels\mcp_endpoint.json` 供外部 Harness 自动发现
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import {
  PRISM_MCP_TOOL_NAMES,
  PRISM_MCP_TOOLS,
  type PrismCaptureCompareOutput,
  type PrismMcpToolName
} from '../shared/mcpContract';

export type PrismToolExecutor = (
  tool: PrismMcpToolName,
  input: Record<string, unknown>
) => Promise<unknown>;

export interface PrismMcpStatus {
  status: 'starting' | 'ready' | 'stopped' | 'error';
  url?: string;
  port?: number;
  tools: string[];
  skills: string[];
  skillsDir?: string;
  endpointFile?: string;
  message: string;
}

const DEFAULT_PORT = 47621;

const LayerCategorySchema = z.enum([
  'adjust',
  'hsl',
  'curve',
  'local_ai',
  'color_space',
  'threshold',
  'morphology',
  'filter',
  'style',
  'merge',
  'geometry'
]);

const NormBBoxSchema = z.tuple([
  z.number().min(0).max(1),
  z.number().min(0).max(1),
  z.number().min(0).max(1),
  z.number().min(0).max(1)
]);

const LayerMaskRefSchema = z.object({
  id: z.string().min(1),
  feather: z.number().min(0).max(60),
  invert: z.boolean(),
  bbox: NormBBoxSchema
});

function resolveSkillsDir(explicit?: string): string | null {
  const baseDir = typeof __dirname !== 'undefined' ? __dirname : process.cwd();
  const candidates = [
    explicit,
    path.join(baseDir, '../../skills'),
    path.join(process.cwd(), 'skills')
  ].filter((x): x is string => Boolean(x));

  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
        return dir;
      }
    } catch {
      // try next
    }
  }
  return null;
}

function listSkillFiles(skillsDir: string | null): string[] {
  if (!skillsDir) return [];
  try {
    return fs
      .readdirSync(skillsDir)
      .filter((f) => f.toLowerCase().endsWith('.md'))
      .sort();
  } catch {
    return [];
  }
}

function getEndpointMetadataPath(): string {
  const base =
    process.env.PRISM_MODELS_DIR ||
    (process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'PrismStudioModels')
      : path.join(process.cwd(), '.prism_runtime'));
  return path.join(base, 'mcp_endpoint.json');
}

function readRequestJson(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const limit = 16 * 1024 * 1024;
    req.on('data', (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) {
        reject(new Error('Request payload exceeds 16MB limit'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve(undefined);
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

export class PrismMcpServer {
  private readonly executor: PrismToolExecutor;
  private readonly preferredPort: number;
  private readonly explicitSkillsDir?: string;
  private readonly writeDiscoveryFile: boolean;

  private httpServer: http.Server | null = null;
  private port = 0;
  private status: PrismMcpStatus['status'] = 'stopped';
  private lastError = '';
  private endpointFile = '';

  constructor(
    executor: PrismToolExecutor,
    opts?: { preferredPort?: number; skillsDir?: string; writeDiscoveryFile?: boolean }
  ) {
    this.executor = executor;
    this.preferredPort = opts?.preferredPort ?? DEFAULT_PORT;
    this.explicitSkillsDir = opts?.skillsDir;
    this.writeDiscoveryFile = opts?.writeDiscoveryFile ?? true;
  }

  public getStatus(): PrismMcpStatus {
    const skillsDir = resolveSkillsDir(this.explicitSkillsDir);
    const skills = listSkillFiles(skillsDir);
    if (this.status === 'ready' && this.port > 0) {
      return {
        status: 'ready',
        url: `http://127.0.0.1:${this.port}/mcp`,
        port: this.port,
        tools: [...PRISM_MCP_TOOL_NAMES],
        skills,
        skillsDir: skillsDir ?? undefined,
        endpointFile: this.endpointFile || undefined,
        message: '实时智能控制通道已就绪'
      };
    }
    return {
      status: this.status,
      tools: [...PRISM_MCP_TOOL_NAMES],
      skills,
      skillsDir: skillsDir ?? undefined,
      message:
        this.status === 'error'
          ? `实时智能控制通道未就绪：${this.lastError || '启动异常'}`
          : '实时智能控制通道正在准备中'
    };
  }

  public async start(): Promise<PrismMcpStatus> {
    if (this.httpServer && this.status === 'ready') {
      return this.getStatus();
    }
    this.status = 'starting';
    this.lastError = '';

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    try {
      const boundPort = await this.listenWithFallback(server, this.preferredPort);
      this.httpServer = server;
      this.port = boundPort;
      this.status = 'ready';

      if (this.writeDiscoveryFile) {
        this.persistEndpointMetadata();
      }
      return this.getStatus();
    } catch (err) {
      this.status = 'error';
      this.lastError = err instanceof Error ? err.message : String(err);
      try {
        server.close();
      } catch {
        // ignore
      }
      return this.getStatus();
    }
  }

  public async dispose(): Promise<void> {
    const srv = this.httpServer;
    this.httpServer = null;
    this.port = 0;
    this.status = 'stopped';

    if (this.writeDiscoveryFile && this.endpointFile) {
      try {
        if (fs.existsSync(this.endpointFile)) {
          const raw = JSON.parse(fs.readFileSync(this.endpointFile, 'utf8')) as { pid?: number };
          if (raw?.pid === process.pid) {
            fs.unlinkSync(this.endpointFile);
          }
        }
      } catch {
        // ignore cleanup errors
      }
    }

    if (srv) {
      await new Promise<void>((resolve) => {
        srv.close(() => resolve());
      });
    }
  }

  private listenWithFallback(server: http.Server, port: number): Promise<number> {
    return new Promise((resolve, reject) => {
      const tryListen = (targetPort: number, allowFallback: boolean) => {
        const onError = (err: NodeJS.ErrnoException) => {
          server.removeListener('listening', onListening);
          if (allowFallback && targetPort !== 0 && err.code === 'EADDRINUSE') {
            tryListen(0, false);
            return;
          }
          reject(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          const addr = server.address();
          const actual = addr && typeof addr === 'object' ? addr.port : targetPort;
          resolve(actual);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(targetPort, '127.0.0.1');
      };
      tryListen(port, true);
    });
  }

  private persistEndpointMetadata(): void {
    try {
      const filePath = getEndpointMetadataPath();
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const skillsDir = resolveSkillsDir(this.explicitSkillsDir);
      const payload = {
        name: 'prism-studio-mcp',
        transport: 'streamable-http',
        url: `http://127.0.0.1:${this.port}/mcp`,
        healthUrl: `http://127.0.0.1:${this.port}/health`,
        port: this.port,
        tools: [...PRISM_MCP_TOOL_NAMES],
        skillsDir,
        skills: listSkillFiles(skillsDir),
        pid: process.pid,
        updatedAt: new Date().toISOString()
      };
      fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
      this.endpointFile = filePath;
    } catch {
      // 非致命：不影响本地服务提供能力
    }
  }

  /** 为每次无状态 Streamable HTTP 请求构造并绑定 8 原子工具与 Skill 资源 */
  private createProtocolServer(): McpServer {
    const mcp = new McpServer(
      { name: 'prism-studio', version: '1.0.0' },
      { capabilities: { tools: {}, resources: {} } }
    );

    const runTool = async (
      tool: PrismMcpToolName,
      args: Record<string, unknown>
    ): Promise<{ content: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>; isError?: boolean }> => {
      try {
        const result = await this.executor(tool, args);
        if (tool === PRISM_MCP_TOOLS.captureCompare && result && typeof result === 'object') {
          const cap = result as PrismCaptureCompareOutput;
          const metaText = JSON.stringify({
            width: cap.width,
            height: cap.height,
            jpegBase64Length: cap.jpegBase64?.length ?? 0,
            jpegBase64: cap.jpegBase64
          });
          return {
            content: [
              { type: 'text', text: metaText },
              ...(cap.jpegBase64
                ? [{ type: 'image' as const, data: cap.jpegBase64, mimeType: 'image/jpeg' }]
                : [])
            ]
          };
        }
        return {
          content: [{ type: 'text', text: JSON.stringify(result) }]
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, error: msg }) }]
        };
      }
    };

    // 1. prism_get_telemetry
    mcp.registerTool(
      PRISM_MCP_TOOLS.getTelemetry,
      {
        title: 'Get Image Telemetry & Layer Stack',
        description:
          '读取当前主图的客观像素体检数据（宽高、3 主色调、高光/暗部裁切率、亮度百分位 p05..p95）、当前图层栈、活跃选区包围盒及清理识别区块 cleanupBlocks（id/label/score/bbox/area）。修图第一步必调，杜绝盲调参数。',
        inputSchema: {
          includeMaskBbox: z.boolean().optional().describe('是否返回当前活跃选区的归一化包围盒，默认 true')
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.getTelemetry, args as Record<string, unknown>)
    );

    // 2. prism_create_mask
    mcp.registerTool(
      PRISM_MCP_TOOLS.createMask,
      {
        title: 'Create Local Selection Mask',
        description:
          '通过正/负点坐标、归一化矩形框、清理识别区块 blockIds（多个区块自动合并）或语义词（sky/face/person/watermark）创建统一局部蒙版，返回 maskId 与紧致 bbox。watermark 语义必须同时提供准确 bbox 或点选坐标，禁止默认猜测角落。',
        inputSchema: {
          points: z
            .array(
              z.object({
                x: z.number().min(0).max(1),
                y: z.number().min(0).max(1),
                label: z.union([z.literal(0), z.literal(1)])
              })
            )
            .optional(),
          bbox: NormBBoxSchema.optional(),
          semantic: z.enum(['sky', 'face', 'person', 'watermark']).optional(),
          blockIds: z
            .array(z.string())
            .optional()
            .describe('清理识别区块 ID 列表（来自 prism_get_telemetry.cleanupBlocks）；跨多个区块时自动合并为一个蒙版')
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.createMask, args as Record<string, unknown>)
    );

    // 3. prism_apply_layer
    mcp.registerTool(
      PRISM_MCP_TOOLS.applyLayer,
      {
        title: 'Apply or Update Non-Destructive Layer',
        description:
          '在临时预览分支中新增或修改任意图层（adjust/hsl/curve/style 含 .cube 3D LUT/filter 等，可选绑定 mask），支持设置 previewScale（0.12→0.35→1.0）与触发发光指针演出；本工具绝不写入 Git 历史。',
        inputSchema: {
          category: LayerCategorySchema,
          layerId: z.string().optional(),
          params: z.record(z.string(), z.any()),
          mask: LayerMaskRefSchema.optional(),
          animate: z.boolean().optional(),
          previewScale: z.number().min(0.1).max(1).optional()
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.applyLayer, args as Record<string, unknown>)
    );

    // 4. prism_run_cuda_op
    mcp.registerTool(
      PRISM_MCP_TOOLS.runCudaOp,
      {
        title: 'Run Local GPU Retouching Operator',
        description:
          '调用本地 RTX 显卡侧车执行重型局部算子（inpaint 消除 / watermark 去印 / skin_retouch 避五官质感磨皮 / super_res 2x/4x 高清超分），自动触发画布原地光学虚化消融并落地为可调透明度/羽化的无损预览图层。inpaint/watermark 必须传入对应 maskId。',
        inputSchema: {
          op: z.enum(['inpaint', 'watermark', 'skin_retouch', 'super_res']),
          maskId: z.string().optional(),
          scaleFactor: z.union([z.literal(2), z.literal(4)]).optional(),
          texturePreserve: z.number().min(0).max(100).optional()
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.runCudaOp, args as Record<string, unknown>)
    );

    // 5. prism_capture_compare
    mcp.registerTool(
      PRISM_MCP_TOOLS.captureCompare,
      {
        title: 'Capture Side-by-Side Before/After Compare',
        description:
          '截取压缩后的「原图 vs 当前预览」左右拼接 JPEG 对比图（同时返回 base64 与原生 image 块），供多模态模型执行视觉排雷复查。',
        inputSchema: {
          maxEdge: z.number().int().min(256).max(2048).optional().describe('输出最长边像素，默认 1024')
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.captureCompare, args as Record<string, unknown>)
    );

    // 6. prism_present_preview
    mcp.registerTool(
      PRISM_MCP_TOOLS.presentPreview,
      {
        title: 'Present Final Preview for Human Confirmation',
        description:
          '结束光学失焦等待态并恢复 100% 预览清晰度，顶部灵动岛切换为「已调参 · 落实 / 退回」，等待用户最终确认入 Git 历史。',
        inputSchema: {
          mode: z.enum(['global', 'local']),
          summary: z.string().optional()
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.presentPreview, args as Record<string, unknown>)
    );

    // 7. prism_manage_layer
    mcp.registerTool(
      PRISM_MCP_TOOLS.manageLayer,
      {
        title: 'Manage Layers & History (Toggle / Remove / Reset / Clear / Reorder / Undo / Redo)',
        description:
          '管理操作栈与历史：开关显隐（toggle）、删除图层（remove）、复位参数（reset）、清空全部图层（clear）、调整顺序（reorder）、撤销（undo）与重做（redo）。',
        inputSchema: {
          action: z.enum(['toggle', 'remove', 'reset', 'clear', 'reorder', 'undo', 'redo']),
          layerId: z.string().optional().describe('目标图层 ID；toggle/remove/reset 省略时默认当前选中层或栈顶层'),
          visible: z.boolean().optional().describe('仅 toggle 使用：指定显隐目标状态'),
          toIndex: z.number().int().min(0).optional().describe('仅 reorder 使用：目标索引（从 0 开始）')
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.manageLayer, args as Record<string, unknown>)
    );

    // 8. prism_set_view
    mcp.registerTool(
      PRISM_MCP_TOOLS.setView,
      {
        title: 'Set Canvas View Mode, Mask & Workspace Panel',
        description:
          '切换画布对比视图（result 单图 / split_side 并列 / split_slider 滑线）、可选清空当前活跃选区，并可导航至指定工作台大类/子标签。',
        inputSchema: {
          viewMode: z.enum(['result', 'split_side', 'split_slider']).optional(),
          clearMask: z.boolean().optional(),
          group: z.enum(['color', 'retouch', 'style', 'compose', 'process']).optional(),
          subTab: z
            .enum([
              'basic',
              'refine',
              'color_space',
              'local',
              'super_res',
              'lut',
              'effect',
              'geometry',
              'merge',
              'filter',
              'threshold',
              'morphology'
            ])
            .optional()
        }
      },
      async (args) => runTool(PRISM_MCP_TOOLS.setView, args as Record<string, unknown>)
    );

    // 注册本地修图 Skill 资源（portrait_retouch / landscape_grading 等）
    const skillsDir = resolveSkillsDir(this.explicitSkillsDir);
    for (const fileName of listSkillFiles(skillsDir)) {
      const slug = fileName.replace(/\.md$/i, '');
      const fullPath = path.join(skillsDir!, fileName);
      mcp.registerResource(
        `skill_${slug}`,
        `prism://skills/${slug}`,
        {
          title: `Prism Studio Skill: ${slug}`,
          description: `专业修图高权重流程与参数红线（${fileName}）`,
          mimeType: 'text/markdown'
        },
        async (uri) => ({
          contents: [
            {
              uri: uri.href,
              mimeType: 'text/markdown',
              text: fs.readFileSync(fullPath, 'utf8')
            }
          ]
        })
      );
    }

    return mcp;
  }

  private async handleHttpRequest(
    req: http.IncomingMessage,
    res: http.ServerResponse
  ): Promise<void> {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');

    if (reqUrl.pathname === '/health' && req.method === 'GET') {
      const status = this.getStatus();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: status.status === 'ready', ...status }));
      return;
    }

    if (reqUrl.pathname !== '/mcp') {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Not Found' }));
      return;
    }

    if (req.method !== 'POST') {
      // 无状态 Streamable HTTP 模式仅支持 POST JSON-RPC 往返
      res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8', Allow: 'POST' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed' }, id: null }));
      return;
    }

    const mcp = this.createProtocolServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true
    });

    res.on('close', () => {
      void transport.close().catch(() => {});
      void mcp.close().catch(() => {});
    });

    try {
      const body = await readRequestJson(req);
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
            id: null
          })
        );
      }
    }
  }
}
