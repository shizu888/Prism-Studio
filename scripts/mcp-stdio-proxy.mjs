#!/usr/bin/env node
/**
 * Prism Studio · 离线容错 stdio → Streamable HTTP MCP 代理脚本
 *
 * 供 DSH（desktop / headless）及任意 stdio MCP Client 直连正在运行的 Prism Studio：
 * - 动态读取 `%LOCALAPPDATA%\PrismStudioModels\mcp_endpoint.json`（支持回退端口）
 * - 兼容 JSON 与 SSE（`data:` 帧）响应解析
 * - Prism Studio 未启动时，本地直接合法响应 initialize / tools/list（8 工具静态定义）
 *   / resources/list，避免 DSH 启动报红；tools/call 时返回清晰中文提示。
 */

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const FALLBACK_TOOLS = [
  {
    name: 'prism_get_telemetry',
    description:
      '读取当前主图的客观像素体检数据（宽高、3 主色调、高光/暗部裁切率、亮度百分位 p05..p95）、当前图层栈及活跃选区包围盒。修图第一步必调，杜绝盲调参数。',
    inputSchema: {
      type: 'object',
      properties: {
        includeMaskBbox: {
          type: 'boolean',
          description: '是否返回当前活跃选区的归一化包围盒，默认 true'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'prism_create_mask',
    description:
      '通过正/负点坐标、归一化矩形框或语义词（sky/face/person/watermark）创建统一局部蒙版，返回 maskId 与紧致 bbox。',
    inputSchema: {
      type: 'object',
      properties: {
        points: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
              label: { type: 'integer', enum: [0, 1] }
            },
            required: ['x', 'y', 'label']
          }
        },
        bbox: {
          type: 'array',
          items: { type: 'number', minimum: 0, maximum: 1 },
          minItems: 4,
          maxItems: 4
        },
        semantic: { type: 'string', enum: ['sky', 'face', 'person', 'watermark'] }
      },
      additionalProperties: false
    }
  },
  {
    name: 'prism_apply_layer',
    description:
      '在临时预览分支中新增或修改任意图层（adjust/hsl/curve/style 含 .cube 3D LUT/filter/color_space/threshold/morphology/merge/geometry 等，可选绑定 mask），支持设置 previewScale（0.12→0.35→1.0）与触发发光指针演出；本工具绝不写入 Git 历史。',
    inputSchema: {
      type: 'object',
      properties: {
        category: {
          type: 'string',
          enum: [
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
          ]
        },
        layerId: { type: 'string' },
        params: { type: 'object', additionalProperties: true },
        mask: {
          type: 'object',
          properties: {
            id: { type: 'string', minLength: 1 },
            feather: { type: 'number', minimum: 0, maximum: 60 },
            invert: { type: 'boolean' },
            bbox: {
              type: 'array',
              items: { type: 'number', minimum: 0, maximum: 1 },
              minItems: 4,
              maxItems: 4
            }
          },
          required: ['id', 'feather', 'invert', 'bbox']
        },
        animate: { type: 'boolean' },
        previewScale: { type: 'number', minimum: 0.1, maximum: 1 }
      },
      required: ['category', 'params'],
      additionalProperties: false
    }
  },
  {
    name: 'prism_run_cuda_op',
    description:
      '调用本地 RTX 显卡侧车执行重型局部算子（inpaint 消除 / watermark 去印 / skin_retouch 避五官质感磨皮 / super_res 2x/4x 高清超分），自动触发画布原地光学虚化消融并落地为可调透明度/羽化的无损预览图层。',
    inputSchema: {
      type: 'object',
      properties: {
        op: { type: 'string', enum: ['inpaint', 'watermark', 'skin_retouch', 'super_res'] },
        maskId: { type: 'string' },
        scaleFactor: { type: 'integer', enum: [2, 4] },
        texturePreserve: { type: 'number', minimum: 0, maximum: 100 }
      },
      required: ['op'],
      additionalProperties: false
    }
  },
  {
    name: 'prism_capture_compare',
    description:
      '截取压缩后的「原图 vs 当前预览」左右拼接 JPEG 对比图（同时返回 base64 与原生 image 块），供多模态模型执行视觉排雷复查。',
    inputSchema: {
      type: 'object',
      properties: {
        maxEdge: {
          type: 'integer',
          minimum: 256,
          maximum: 2048,
          description: '输出最长边像素，默认 1024'
        }
      },
      additionalProperties: false
    }
  },
  {
    name: 'prism_present_preview',
    description:
      '结束光学失焦等待态并恢复 100% 预览清晰度，顶部灵动岛切换为「已调参 · 落实 / 退回」，等待用户最终确认入 Git 历史。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['global', 'local'] },
        summary: { type: 'string' }
      },
      required: ['mode'],
      additionalProperties: false
    }
  },
  {
    name: 'prism_manage_layer',
    description:
      '管理操作栈与历史：开关显隐（toggle）、删除图层（remove）、复位参数（reset）、清空全部图层（clear）、调整顺序（reorder）、撤销（undo）与重做（redo）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['toggle', 'remove', 'reset', 'clear', 'reorder', 'undo', 'redo']
        },
        layerId: {
          type: 'string',
          description: '目标图层 ID；toggle/remove/reset 省略时默认当前选中层或栈顶层'
        },
        visible: {
          type: 'boolean',
          description: '仅 toggle 使用：指定显隐目标状态'
        },
        toIndex: {
          type: 'integer',
          minimum: 0,
          description: '仅 reorder 使用：目标索引（从 0 开始）'
        }
      },
      required: ['action'],
      additionalProperties: false
    }
  },
  {
    name: 'prism_set_view',
    description:
      '切换画布对比视图（result 单图 / split_side 并列 / split_slider 滑线）、可选清空当前活跃选区，并可导航至指定工作台大类/子标签。',
    inputSchema: {
      type: 'object',
      properties: {
        viewMode: { type: 'string', enum: ['result', 'split_side', 'split_slider'] },
        clearMask: { type: 'boolean' },
        group: { type: 'string', enum: ['color', 'retouch', 'style', 'compose', 'process'] },
        subTab: {
          type: 'string',
          enum: [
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
          ]
        }
      },
      additionalProperties: false
    }
  }
];

function resolveEndpointUrl() {
  if (process.env.PRISM_MCP_URL) return process.env.PRISM_MCP_URL;
  const base =
    process.env.PRISM_MODELS_DIR ||
    (process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'PrismStudioModels')
      : path.join(process.cwd(), '.prism_runtime'));
  const file = path.join(base, 'mcp_endpoint.json');
  if (fs.existsSync(file)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cfg?.url) return cfg.url;
    } catch {
      // fall through
    }
  }
  return 'http://127.0.0.1:47621/mcp';
}

function writeJsonLine(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

/** 兼容纯 JSON 与 Streamable HTTP SSE（`data: {...}`）帧 */
function extractJsonRpcPayload(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    return trimmed;
  }
  const lines = trimmed.split(/\r?\n/);
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith('data:')) {
      const payload = line.slice(5).trim();
      if (payload && payload !== '[DONE]') dataLines.push(payload);
    }
  }
  if (dataLines.length > 0) {
    return dataLines[dataLines.length - 1];
  }
  return trimmed;
}

async function postToPrism(payload, timeoutMs) {
  const url = resolveEndpointUrl();
  const ctrl = new AbortController();
  const timer = timeoutMs > 0 ? setTimeout(() => ctrl.abort(), timeoutMs) : null;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream'
      },
      body: JSON.stringify(payload),
      signal: ctrl.signal
    });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function buildOfflineReply(parsed) {
  const id = parsed.id;
  const method = parsed.method;
  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: parsed.params?.protocolVersion || '2025-03-26',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: 'prism-studio', version: '1.0.0' },
        instructions:
          'Prism Studio 离线握手完成。请在打开 Prism Studio 并载入照片后调用工具执行真实修图。'
      }
    };
  }
  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }
  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: FALLBACK_TOOLS } };
  }
  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }
  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }
  if (method === 'tools/call') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'Prism Studio 当前未运行，请先打开 Prism Studio 并载入一张照片后重试。'
          }
        ]
      }
    };
  }
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code: -32001,
      message: 'Prism Studio 当前未运行，请先打开 Prism Studio 并载入一张照片后重试。'
    }
  };
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }

  const isNotification =
    parsed.id === undefined || parsed.id === null || String(parsed.method || '').startsWith('notifications/');
  const method = String(parsed.method || '');

  // 通知类消息：静默尝试转发，绝不回写 stdout
  if (isNotification) {
    try {
      await postToPrism(parsed, 1200);
    } catch {
      // Prism 未启动时静默忽略
    }
    return;
  }

  // 握手与列表探测用 1.5s 短超时，避免 Prism 未启动时卡住 DSH；tools/call / resources/read 遵循客户端长超时
  const isProbe =
    method === 'initialize' ||
    method === 'ping' ||
    method === 'tools/list' ||
    method === 'resources/list' ||
    method === 'prompts/list';
  const timeoutMs = isProbe ? 1500 : 175000;

  try {
    const res = await postToPrism(parsed, timeoutMs);
    const body = extractJsonRpcPayload(res.text);
    if (body && res.status >= 200 && res.status < 300) {
      process.stdout.write(`${body}\n`);
      return;
    }
    writeJsonLine(buildOfflineReply(parsed));
  } catch {
    writeJsonLine(buildOfflineReply(parsed));
  }
});
