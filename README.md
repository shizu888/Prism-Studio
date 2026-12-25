# Prism Studio · 棱镜工作室

> 现代、非破坏式数字图像处理桌面工作室 —— 让图像处理，回归直觉。

> **下载 Windows 版**：前往 [Releases](https://github.com/shizu888/Prism-Studio/releases) 下载 `PrismStudio-v1.0.0-win-x64.zip`，解压后双击 `Prism Studio.exe` 即可运行，普通用户无需安装 Node.js。
>
> 源码下载：仓库页面点击 **Code → Download ZIP**，或 `git clone https://github.com/shizu888/Prism-Studio.git`。

Prism Studio 是一个基于 **Electron + React + TypeScript + OpenCV.js / WebGL** 的跨平台桌面图像处理应用（当前打包脚本以 Windows 为主）。它把调色、色彩空间、二值化、形态学、滤镜、风格化、图像合并、几何变换与端侧 AI 修图统一到一套「非破坏式图层栈」里：每一步操作都是可调参数、可开关、可排序、可撤销的图层，实时预览，随时回退。

项目同时内置标准 **MCP Server**，可让本地 AI Agent（OpenCode CLI / DeepSeek Harness 等）通过工具调用直接操作当前画面，并支持离线语音输入。

---

## 宣传片与演示动画

| 内容 | 位置 |
|---|---|
| 60 秒品牌宣传片（1080p60 · H.264 + AAC） | [`media/promo/PrismStudio_Promo_60s_1080p60.mp4`](media/promo/PrismStudio_Promo_60s_1080p60.mp4) |
| 宣传片主视觉封面 | [`media/promo/PrismStudio_Promo_Poster.png`](media/promo/PrismStudio_Promo_Poster.png) |
| 开机动画 | [`public/media/01_opening.mp4`](public/media/01_opening.mp4) |
| 首页待机呼吸循环 | [`public/media/02_home_idle.mp4`](public/media/02_home_idle.mp4) |
| 进入工作台融化过渡 | [`public/media/03_melt.mp4`](public/media/03_melt.mp4) |
| 工作台云海背景循环 | [`public/media/04_bg_loop.mp4`](public/media/04_bg_loop.mp4) |
| 独立音轨与素材替换说明 | [`public/media/替换视频与声音说明.txt`](public/media/替换视频与声音说明.txt) |

> 开源版本中的宣传片已重新渲染，片尾与海报仅保留品牌信息，不包含个人姓名、学号或班级信息。

### 界面预览

![Prism Studio 工作台](media/screenshots/ui_workbench_base.png)

![Prism Studio 调色工作台](media/screenshots/ui_workbench_grade.png)

![Prism Studio 对比视图](media/screenshots/ui_compare_split.jpg)

---

## 功能特性

### 非破坏式图层工作流

- 每项处理是一个独立图层：可实时调参、开关、拖动排序、删除、撤销 / 重做，原始图像始终保留。
- 支持前后对比（并排 / 滑动对比 / 仅结果 / 查看原图）、缩放平移、像素吸管与直方图联动。
- 工程文件 `.ilab` 保存 / 打开，支持导出常见图片格式与批量导出。

### 图像处理能力（11 类图层）

- **基础调色 Adjust**：亮度、对比度、曝光、饱和度、色温、高光阴影、Gamma 等。
- **HSL / 曲线 Curve**：分通道与亮度曲线、HSL 曲线控制。
- **色彩空间 Color Space**：Lab / YCbCr / HSI / HSV / XYZ / 灰度转换与通道查看。
- **二值化 Threshold**：手动阈值、Otsu、三角法、自适应阈值，实时直方图可拖拽阈值线。
- **形态学 Morphology**：腐蚀 / 膨胀 / 开 / 闭 / 梯度 / 顶帽 / 黑帽，支持核形状、大小与迭代次数。
- **滤波 Filter**：高斯 / 中值 / 均值 / 双边滤波、锐化、Sobel / Canny、噪声添加等。
- **风格化 Style**：素描、卡通、胶片、浮雕、移轴等滤镜，并支持标准 `.cube` 3D LUT。
- **图像合并 Merge**：透明度、混合模式与第二张图的位置 / 缩放。
- **几何变换 Geometry**：旋转、裁剪、分辨率调整、翻转。
- **局部 AI Local AI**：对选区执行修补、去水印、磨皮、超分。
- **对比与蒙版**：可视化选区蒙版、局部处理边界与前后对比。

### 端侧 AI 能力（可选 Python 侧车）

侧车服务仅监听 `127.0.0.1`，按需启动，组件缺失时会自动降级为常规修图模式：

| 能力 | 引擎 | 说明 |
|---|---|---|
| 清理识别 | YOLO11n-seg（CPU） | 导入图片后后台识别可清理区块（人 / 车 / 动物 / 常见物体），可合并为准确蒙版 |
| 智能分割 | SAM 2.1 | 通过正 / 负点或矩形框生成精确蒙版 |
| 局部修补 / 去水印 | LaMa | ROI 裁剪推理，严格只回填蒙版内部像素 |
| 人像磨皮 | 频域保边磨皮 | 保留五官细节与皮肤质感 |
| 超分辨率 | Real-ESRGAN x4 | 支持 2× / 4× 放大 |
| 离线语音输入 | SenseVoice ONNX（可选） | 本机 CPU 语音识别，用于语音修图指令 |

模型权重**不随仓库分发**，由 [`scripts/setup-sidecar.py`](scripts/setup-sidecar.py) 按 [`sidecar/models.json`](sidecar/models.json) 中的官方上游地址下载，并遵循各自上游许可。

### AI Agent 与 MCP

- 主进程内置标准 **Streamable HTTP MCP Server**（仅 `127.0.0.1`），暴露 8 个原子修图工具与 2 套专业修图 Skill（人像精修、风光调色）。
- 端点信息自动写入 `%LOCALAPPDATA%\PrismStudioModels\mcp_endpoint.json`，外部 MCP 客户端可自动发现。
- 提供 [`scripts/mcp-stdio-proxy.mjs`](scripts/mcp-stdio-proxy.mjs) 作为 stdio → HTTP 代理，供仅支持 stdio 的客户端使用。
- 可选接入 **OpenCode CLI**：自动发现本机 CLI（或用 `PRISM_OPENCODE_CLI` 指定），以会话方式驱动修图，并在灵动岛时间线中实时展示思考、工具调用与结果。
- 兼容 **DeepSeek Harness (DSH)** 无头调度（可选，未安装时不影响其他功能）。

### 交互与体验

- 无边框全屏工作台、打开 / 保存 / 拖放 / 粘贴导入。
- 电影级开屏动画、首页流体光场、工作台浅雾云海背景与独立音轨（Web Audio API 平滑交叉淡化）。
- 命令面板 `Ctrl+K`、丰富快捷键、明暗主题切换。
- 实机演示模式：`npm run dev:demo` 或启动参数 `--demo`（`PRISM_DEMO=1`）。

---

## 快速开始

### 环境要求

- **Node.js**：20+（推荐 22）
- **npm**：10+
- **系统**：Windows 10 / 11（打包与一键启动脚本以 Windows 为主；开发模式可在其他桌面系统运行）
- **可选**：Python 3.10+ 与 PyTorch（仅本地 AI 侧车与语音识别需要，建议 NVIDIA GPU）

### 安装与运行

```bash
npm install

# 开发模式
npm run dev

# 演示模式（自动播放内置演示流程）
npm run dev:demo

# 类型检查 / 构建
npm run typecheck
npm run build
```

Windows 下完成首次 `npm run build` 后，也可直接双击 `一键启动_Prism_Studio.bat` 启动。

### 打包与部署（Windows）

```bash
# 构建并部署到 %LOCALAPPDATA%\Programs\Prism Studio
npm run pack:app

# 将最新构建增量同步到已部署版本
npm run sync:app
```

### 安装本地 AI 侧车（可选）

```bash
python scripts/setup-sidecar.py
python sidecar/server.py --check
```

- 侧车 Python 解释器按以下顺序查找：`PRISM_SIDECAR_PYTHON` → `PRISM_PYTHON` → `sidecar/models.json` 的 `pythonPath` → 系统 `PATH` 中的 `python` / `python3`。
- 模型目录：`PRISM_MODELS_DIR` → `%LOCALAPPDATA%\PrismStudioModels`。
- 侧车依赖：`fastapi`、`uvicorn`、`python-multipart`、`numpy`、`opencv-python`、`pillow`、`torch`、`ultralytics` 等；语音识别按需安装 `sherpa-onnx` / `onnxruntime` 并准备 SenseVoice 模型。

### 常用环境变量

| 变量 | 作用 |
|---|---|
| `PRISM_DEMO=1` | 以演示模式启动 |
| `PRISM_SIDECAR_PYTHON` / `PRISM_PYTHON` | 指定侧车 Python 解释器 |
| `PRISM_MODELS_DIR` | 指定模型权重目录 |
| `PRISM_OPENCODE_CLI` / `OPENCODE_CLI` | 指定 OpenCode CLI 路径 |
| `PRISM_AGENT_MODEL` | 覆盖 Agent 使用的模型标识（`provider/model`） |

---

## 安全与隐私设计

- **纯本地运行**：应用不上传图片、不收集遥测数据、不包含任何 API Key 或密钥。
- **仅回环监听**：内置 MCP Server 与 Python 侧车只监听 `127.0.0.1`。
- **随机鉴权令牌**：侧车每次启动生成 32 字节随机 Token，通过 `X-Prism-Token` 请求头校验。
- **Electron 安全默认值**：`contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`，通过 preload 暴露最小 IPC 接口。
- **路径白名单**：读取演示素材 / 音轨 / OpenCV 时校验文件名白名单，禁止路径穿越。
- **模型按需下载**：仅从配置中的官方上游地址下载权重；不内置任何模型权重或凭据。

更多说明见 [`SECURITY.md`](SECURITY.md)。

---

## 项目结构

```text
Prism_Studio_OpenSource/
├─ src/
│  ├─ main/          # Electron 主进程：窗口、IPC、MCP Server、侧车与 Agent 桥接
│  ├─ preload/       # 预加载脚本：最小化安全桥
│  ├─ renderer/      # React 界面、状态管理、演示模式与业务组件
│  │  ├─ src/engine/ # 渲染引擎、Web Worker 客户端、MCP 工具桥
│  │  ├─ src/worker/# 图像算法 Worker：OpenCV.js、像素算子、3D LUT
│  │  └─ src/demo/  # 内置演示脚本与素材
│  └─ shared/        # 主进程 / 渲染进程共享类型与契约
├─ sidecar/          # FastAPI 本地 AI 侧车（分割 / 修补 / 超分 / 磨皮 / 识别 / 语音）
├─ skills/           # MCP 修图 Skill 规范（人像精修、风光调色）
├─ public/           # 演示素材、动画视频、音频与内置 OpenCV.js
├─ resources/        # 应用图标
├─ scripts/          # 侧车安装、MCP stdio 代理、打包与同步脚本
├─ media/            # 宣传片、海报与界面截图（开源展示用）
└─ electron-builder.yml
```

---

## 许可与致谢

- 本项目源码以 **MIT License** 发布，详见 [`LICENSE`](LICENSE)。
- **OpenCV.js**：Apache-2.0。
- **字体**：Noto Sans SC / Noto Serif SC / Inter，SIL Open Font License 1.1。
- **模型权重**（不随仓库分发）：YOLO11、SAM 2.1、LaMa、Real-ESRGAN、SenseVoice 等均遵循各自上游许可，使用前请阅读对应仓库的许可条款。
- 宣传片全部画面与原创配乐由代码生成，未使用外部采样音乐或商业素材库。

欢迎提交 Issue 与 Pull Request，一起把 Prism Studio 打磨得更好。

---

**Prism Studio · 棱镜工作室** —— 让每一像素，恰如其分。
