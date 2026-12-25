import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { PrismMcpToolName } from '../shared/mcpContract';
import { DemoAgentBridge } from './demoAgentBridge';
import { OpenCodeAgentBridge } from './openCodeAgentBridge';
import { PrismMcpServer } from './mcpServer';
import { SidecarManager } from './sidecarManager';
import type { SidecarRunOpOptions, SidecarSegmentOptions } from './sidecarManager';

const IS_DEMO_MODE = process.argv.includes('--demo') || process.env.PRISM_DEMO === '1';

let mainWin: BrowserWindow | null = null;

const pendingMcpCalls = new Map<
  string,
  {
    resolve: (val: unknown) => void;
    reject: (err: Error) => void;
    timer: NodeJS.Timeout;
  }
>();

function invokeRendererMcpTool(
  tool: PrismMcpToolName,
  input: Record<string, unknown>
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    if (!mainWin || mainWin.isDestroyed()) {
      reject(new Error('Prism Studio 窗口尚未就绪'));
      return;
    }
    const callId = crypto.randomUUID();
    const timer = setTimeout(() => {
      pendingMcpCalls.delete(callId);
      reject(new Error(`工具执行超时：${tool}`));
    }, 60_000);
    pendingMcpCalls.set(callId, { resolve, reject, timer });
    dshAgentBridge.notifyMcpToolHit(tool);
    demoAgentBridge.notifyMcpToolHit(tool);
    mainWin.webContents.send('mcp:invoke-tool', { callId, tool, input });
  });
}

// 内置标准 MCP Server（Streamable HTTP，仅监听 127.0.0.1，暴露 8 个原子修图工具与 Skill 资源）
const mcpServer = new PrismMcpServer(invokeRendererMcpTool);

// OpenCode 接入 Prism：Prism 暴露 MCP 工具端点，OpenCode 会话事件回流到灵动岛时间线
const dshAgentBridge = new OpenCodeAgentBridge(() => mcpServer.getStatus().url);
dshAgentBridge.setStatusListener((ev) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  mainWin.webContents.send('agent:status', ev);
});

// 实机演示双保险 Agent 桥接器
const demoAgentBridge = new DemoAgentBridge();
demoAgentBridge.setStatusListener((ev) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  mainWin.webContents.send('demo:agent-status', ev);
});

function getUserLutsDir(): string {
  const localAppData = process.env.LOCALAPPDATA;
  return localAppData
    ? path.join(localAppData, 'PrismStudioLuts')
    : path.join(process.cwd(), '.prism_luts');
}

// 本地智能引擎守护：开屏静默拉起 + 预热，状态变化广播到渲染进程
const sidecarManager = new SidecarManager();
sidecarManager.setStatusListener((status) => {
  if (!mainWin || mainWin.isDestroyed()) return;
  mainWin.webContents.send('sidecar:status-changed', status);
});

// Windows 任务栏与快捷方式分组标识
if (process.platform === 'win32') {
  app.setAppUserModelId('com.prism.studio');
}

// 单实例防双开：重复双击图标时唤醒并置顶已有窗口
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWin) return;
    if (mainWin.isMinimized()) mainWin.restore();
    if (!mainWin.isVisible()) mainWin.show();
    mainWin.focus();
  });
}

function createWindow(): void {
  const iconPath = path.join(__dirname, '../../resources/prism_studio.ico');

  mainWin = new BrowserWindow({
    title: 'Prism Studio',
    width: 1480,
    height: 920,
    minWidth: 1080,
    minHeight: 680,
    frame: false,
    fullscreen: true,
    backgroundColor: '#dce6f2',
    show: false,
    icon: iconPath,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  });

  mainWin.once('ready-to-show', () => {
    // 默认全屏启动：答辩与修图演示均以整屏沉浸画面进场
    mainWin?.setFullScreen(true);
    mainWin?.show();
    // 零阻塞后台拉起本地智能引擎，绝不延误窗口显示
    sidecarManager.startAndWarmup();
  });

  // 屏蔽鼠标侧键默认的浏览器前进/后退指令，留给实机语音闭环使用
  mainWin.on('app-command', (evt, cmd) => {
    if (cmd === 'browser-backward' || cmd === 'browser-forward') {
      evt.preventDefault();
    }
  });

  mainWin.on('closed', () => {
    mainWin = null;
  });

  mainWin.on('maximize', () => {
    mainWin?.webContents.send('win:maximized-changed', true);
  });
  mainWin.on('unmaximize', () => {
    mainWin?.webContents.send('win:maximized-changed', false);
  });
  mainWin.on('enter-full-screen', () => {
    mainWin?.webContents.send('win:maximized-changed', true);
  });
  mainWin.on('leave-full-screen', () => {
    mainWin?.webContents.send('win:maximized-changed', false);
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    const devUrl = IS_DEMO_MODE
      ? `${process.env.ELECTRON_RENDERER_URL}${process.env.ELECTRON_RENDERER_URL.includes('?') ? '&' : '?'}demo=1`
      : process.env.ELECTRON_RENDERER_URL;
    mainWin.loadURL(devUrl);
  } else {
    mainWin.loadFile(
      path.join(__dirname, '../renderer/index.html'),
      IS_DEMO_MODE ? { query: { demo: '1' } } : undefined
    );
  }
}

app.whenReady().then(() => {
  if (!gotSingleInstanceLock) return;
  createWindow();

  ipcMain.on('win:minimize', () => mainWin?.minimize());
  ipcMain.on('win:maximize', () => {
    if (!mainWin) return;
    // 顶栏还原键在全屏/窗口之间切换；F11 同效，默认启动为全屏
    if (mainWin.isFullScreen()) mainWin.setFullScreen(false);
    else mainWin.setFullScreen(true);
  });
  ipcMain.on('win:close', () => mainWin?.close());
  ipcMain.handle('win:is-maximized', () => {
    if (!mainWin) return false;
    return mainWin.isFullScreen() || mainWin.isMaximized();
  });

  // 保存单张图片或 .ilab 工程文件
  ipcMain.handle(
    'dialog:save-binary',
    async (
      _evt,
      opts: {
        title: string;
        defaultName: string;
        filters: Array<{ name: string; extensions: string[] }>;
        bytes: Uint8Array;
      }
    ) => {
      if (!mainWin) return { canceled: true };
      const res = await dialog.showSaveDialog(mainWin, {
        title: opts.title,
        defaultPath: opts.defaultName,
        filters: opts.filters
      });
      if (res.canceled || !res.filePath) return { canceled: true };
      await fs.writeFile(res.filePath, Buffer.from(opts.bytes));
      return { canceled: false, filePath: res.filePath };
    }
  );

  // 打开 .ilab 工程文件
  ipcMain.handle('dialog:open-ilab', async () => {
    if (!mainWin) return { canceled: true };
    const res = await dialog.showOpenDialog(mainWin, {
      title: '打开 Prism Studio 工程文件',
      properties: ['openFile'],
      filters: [{ name: 'Prism Studio 工程 (.ilab)', extensions: ['ilab'] }]
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    const filePath = res.filePaths[0];
    const buf = await fs.readFile(filePath);
    return { canceled: false, filePath, bytes: new Uint8Array(buf) };
  });

  // 选择批量导出文件夹
  ipcMain.handle('dialog:select-folder', async () => {
    if (!mainWin) return { canceled: true };
    const res = await dialog.showOpenDialog(mainWin, {
      title: '选择批量导出目录',
      properties: ['openDirectory', 'createDirectory']
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    return { canceled: false, folderPath: res.filePaths[0] };
  });

  // 写入单个文件到指定目录（供批量导出使用）
  ipcMain.handle(
    'fs:write-file-in-dir',
    async (_evt, opts: { dir: string; fileName: string; bytes: Uint8Array }) => {
      const safeName = opts.fileName.replace(/[<>:"/\\|?*]/g, '_');
      const fullPath = path.join(opts.dir, safeName);
      await fs.writeFile(fullPath, Buffer.from(opts.bytes));
      return { ok: true, filePath: fullPath };
    }
  );

  ipcMain.handle('shell:open-path', async (_evt, targetPath: string) => {
    await shell.openPath(targetPath);
    return { ok: true };
  });

  // 本地智能引擎（Python 侧车）IPC 桥：通道名与 src/preload/index.ts 严格一致
  ipcMain.handle('sidecar:status', () => sidecarManager.getStatus());
  ipcMain.handle('sidecar:scan', (_evt, opts: { imagePng: Uint8Array }) => sidecarManager.scan(opts));
  ipcMain.handle('sidecar:segment', (_evt, opts: SidecarSegmentOptions) => sidecarManager.segment(opts));
  ipcMain.handle('sidecar:run-op', (_evt, opts: SidecarRunOpOptions) => sidecarManager.runOp(opts));
  ipcMain.handle('sidecar:transcribe', (_evt, wavBytes: Uint8Array) =>
    sidecarManager.transcribe(wavBytes)
  );

  // 真实 DSH 多轮控图 IPC 通道（独立于 demo:invoke-agent 演示暗门）
  ipcMain.handle(
    'agent:invoke',
    async (
      _evt,
      opts: {
        prompt: string;
        assetId?: string | null;
        assetName?: string;
        imageSize?: string;
        resetSession?: boolean;
      }
    ) => dshAgentBridge.invoke(opts)
  );
  ipcMain.on('agent:cancel', () => dshAgentBridge.cancel());
  ipcMain.on('agent:reset-session', (_evt, assetId?: string | null) =>
    dshAgentBridge.resetSession(assetId)
  );

  // 渲染进程 MCP 工具执行回包
  ipcMain.on(
    'mcp:tool-result',
    (_evt, payload: { callId: string; ok: boolean; result?: unknown; error?: string }) => {
      const pending = pendingMcpCalls.get(payload.callId);
      if (!pending) return;
      clearTimeout(pending.timer);
      pendingMcpCalls.delete(payload.callId);
      if (payload.ok) pending.resolve(payload.result);
      else pending.reject(new Error(payload.error || '工具执行失败'));
    }
  );

  // 静默拉起内置 MCP Server，并将原占位通道升级为真实 MCP 状态查询
  void mcpServer.start();
  ipcMain.handle('prism:live-chat-status', async () => mcpServer.getStatus());

  // 无 PPT 电影级演示模式查询与双保险 Agent 调度通道
  ipcMain.handle('demo:is-demo-mode', () => IS_DEMO_MODE);
  ipcMain.handle(
    'demo:invoke-agent',
    async (_evt, opts: { prompt: string; forceOffline?: boolean }) => {
      const mcpStatus = mcpServer.getStatus();
      return demoAgentBridge.invoke({
        prompt: opts?.prompt || '',
        forceOffline: Boolean(opts?.forceOffline),
        mcpUrl: mcpStatus.url
      });
    }
  );
  ipcMain.on('demo:cancel-agent', () => demoAgentBridge.cancel());

  // 标准 .cube 3D LUT 用户扩展目录（%LOCALAPPDATA%\PrismStudioLuts\，纯英文路径规避 #002）
  ipcMain.handle('lut:list', async () => {
    const dir = getUserLutsDir();
    try {
      await fs.mkdir(dir, { recursive: true });
      const entries = await fs.readdir(dir);
      const out: Array<{ id: string; label: string; text: string }> = [];
      for (const name of entries) {
        if (!name.toLowerCase().endsWith('.cube')) continue;
        try {
          const text = await fs.readFile(path.join(dir, name), 'utf8');
          const label = name.replace(/\.cube$/i, '');
          out.push({ id: `user:${name}`, label, text });
        } catch {
          // ignore unreadable .cube
        }
      }
      return out;
    } catch {
      return [];
    }
  });

  ipcMain.handle('lut:import', async () => {
    if (!mainWin) return { canceled: true };
    const res = await dialog.showOpenDialog(mainWin, {
      title: '导入标准 .cube 3D LUT 滤镜',
      properties: ['openFile'],
      filters: [{ name: '3D LUT (.cube)', extensions: ['cube'] }]
    });
    if (res.canceled || !res.filePaths[0]) return { canceled: true };
    const srcPath = res.filePaths[0];
    const baseName = path.basename(srcPath).replace(/[<>:"/\\|?*]/g, '_');
    const text = await fs.readFile(srcPath, 'utf8');
    const dir = getUserLutsDir();
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, baseName), text, 'utf8');
    return {
      canceled: false,
      id: `user:${baseName}`,
      label: baseName.replace(/\.cube$/i, ''),
      text
    };
  });

  // 读取舞台独立音轨（file:// 下渲染进程无法 fetch 本地文件，交给主进程读字节后由 Web Audio 解码，
  // 以获得样本级无缝循环与精确的等功率交叉淡化）；仅允许白名单文件名（含 demo/ 子目录），杜绝路径穿越
  ipcMain.handle('media:read-stage-audio', async (_evt, fileName: string) => {
    if (
      typeof fileName !== 'string' ||
      !/^(demo\/)?[0-9a-z_]+\.(wav|flac|ogg|m4a|mp3|mp4)$/i.test(fileName)
    ) {
      return null;
    }
    const rel = fileName.replace(/\//g, path.sep);
    const candidates = [
      path.join(__dirname, '../renderer/audio', rel),
      path.join(__dirname, '../../public/audio', rel)
    ];
    for (const p of candidates) {
      try {
        return new Uint8Array(await fs.readFile(p));
      } catch {
        // try next
      }
    }
    return null;
  });

  // 读取内置演示样图（file:// 下安全返回原始字节，避免画布跨域污染）
  ipcMain.handle('demo:read-asset', async (_evt, fileName: string) => {
    if (
      typeof fileName !== 'string' ||
      fileName.includes('..') ||
      !/^(labs\/)?[0-9a-z_-]+\.(jpg|jpeg|png|webp)$/i.test(fileName)
    ) {
      return null;
    }
    const rel = fileName.replace(/\//g, path.sep);
    const candidates = [
      path.join(__dirname, '../renderer/demo', rel),
      path.join(__dirname, '../../public/demo', rel)
    ];
    for (const p of candidates) {
      try {
        return new Uint8Array(await fs.readFile(p));
      } catch {
        // try next
      }
    }
    return null;
  });

  // 读取内置 OpenCV.js 供 Worker 在 file:// 环境下零阻碍初始化
  ipcMain.handle('vendor:read-opencv', async () => {
    const candidates = [
      path.join(__dirname, '../renderer/vendor/opencv/opencv.js'),
      path.join(__dirname, '../../public/vendor/opencv/opencv.js')
    ];
    for (const p of candidates) {
      try {
        return await fs.readFile(p, 'utf8');
      } catch {
        // try next
      }
    }
    return null;
  });
});

// 退出前强制清理 Python 侧车进程树、DSH / 演示 Agent 与内置 MCP Server，杜绝僵尸进程与残留端口
app.on('before-quit', () => {
  dshAgentBridge.dispose();
  demoAgentBridge.dispose();
  sidecarManager.dispose();
  void mcpServer.dispose();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
