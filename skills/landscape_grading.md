---
name: landscape_grading
title: Prism Studio 自然风景层次渲染
version: 1.0.0
weight: high
applies_to: 风光、山水、城市天际线、航拍等自然风景的层次渲染与定调
tools: prism_get_telemetry, prism_create_mask, prism_apply_layer, prism_run_cuda_op, prism_capture_compare, prism_present_preview
contract: src/shared/mcpContract.ts
---

# Prism Studio Skill · 自然风景层次渲染

## 0. 核心哲学（不可违背）

**数据主控定参数 → 分级显影预览（0.12 → 0.35 → 1.0）→ 三步出片公式（客观纠偏 → 3D LUT/分色定调 → 局部收尾）→ 对比图视觉排雷复核 → 收雾交卷等待人工点落实。**

派生纪律：

1. 未调用 `prism_get_telemetry` 之前，禁止写入任何图层参数。
2. 层次优先于色彩：先修曝光与动态范围，再谈色相与风格。
3. `prism_apply_layer` 永不写入 Git；预览分支只在人工点击「落实」后入库。
4. `prism_present_preview` 必须是整条调用链的最后一步，之后禁止继续调参。

## 1. 工具契约（唯一合法调用面）

| 工具 | 关键入参 | 关键出参 |
| --- | --- | --- |
| `prism_get_telemetry` | `includeMaskBbox?` | `width, height, dominantColors[3], highlightClipRatio, shadowClipRatio, lumaPercentiles{p05,p25,p50,p75,p95}, layers[], activeMaskBbox` |
| `prism_create_mask` | `points[{x,y,label}]` / `bbox[x,y,w,h]` / `semantic: 'sky'\|'face'\|'person'\|'watermark'` | `maskId, bbox` |
| `prism_apply_layer` | `category, layerId?, params, mask?{id,feather,invert,bbox}, animate?, previewScale` | `layerId, ok` |
| `prism_run_cuda_op` | `op: 'inpaint'\|'watermark'\|'skin_retouch'\|'super_res', maskId?, scaleFactor?: 2\|4, texturePreserve?: 0..100` | `layerId, patchId, ok` |
| `prism_capture_compare` | `maxEdge?`（256..2048，默认 1024） | `width, height, jpegBase64` |
| `prism_present_preview` | `mode: 'global'\|'local', summary?` | `awaitingConfirm: true` |

图层类别取值：`adjust | hsl | curve | style | filter | local_ai | color_space | threshold | morphology | merge | geometry`。

`previewScale` 仅允许三档：`0.12`（大关系）、`0.35`（分色与蒙版边缘）、`1.0`（收尾校验）。

## 2. 参数红线总表（硬上限，越线即违规）

| 参数 | 允许区间 | 说明 |
| --- | --- | --- |
| `adjust.exposure` | -0.40 .. +0.40 | 超出改用天空/地面局部蒙版 |
| `adjust.brightness` | -12 .. +12 | 风景优先 exposure/shadows |
| `adjust.contrast` | -15 .. +22 | 超过 22 暗部死黑、高光断层 |
| `adjust.saturation` | -15 .. +18 | 超过 18 天空与植被溢色 |
| `adjust.temperature` | -15 .. +15 | 超出即视为改季节/改时段 |
| `adjust.highlights` | -45 .. +15 | 提亮高光上限 15，防云层白斑 |
| `adjust.shadows` | -15 .. +45 | 压暗阴影下限 -15 |
| `adjust.gamma` | 0.90 .. 1.15 | 禁止用 gamma 代替曝光 |
| `hsl.*.h` | -12 .. +12 | 分色通道另见 §4 |
| `hsl.*.s` | -18 .. +14 | 分色通道另见 §4 |
| `hsl.*.l` | -10 .. +8 | 分色通道另见 §4 |
| `curve` 控制点 | ≤ 5 个，x 严格递增，端点 x 固定 0 / 255 | 见 §5 |
| `style` LUT `intensity` | 50 .. 75 | 见 §6 |
| 天空 `mask.feather` | 24 .. 40 | 见 §7 |
| `super_res.scaleFactor` | 2（默认）\| 4（长边 < 960） | 见 §8 |

## 3. 遥测决策表

### 3.1 高光裁切（`highlightClipRatio`，luma > 250）

| 区间 | 判定 | 动作 |
| --- | --- | --- |
| ≤ 0.005 | 安全 | 不动 highlights |
| 0.005 .. 0.03 | 轻微 | 全局 `highlights: -10 .. -20` |
| 0.03 .. 0.08 | 偏高 | 全局 `highlights: -20 .. -35`，并对天空蒙版局部 `highlights: -25 .. -40` |
| > 0.08 | 过曝 | 全局 `highlights: -35 .. -45` + `exposure: -0.15 .. -0.30`，天空局部 `exposure: -0.20 .. -0.35` |

收尾目标：`highlightClipRatio ≤ 0.012`，且云层/水面反光保留层次。

### 3.2 暗部裁切（`shadowClipRatio`，luma < 6）

| 区间 | 判定 | 动作 |
| --- | --- | --- |
| ≤ 0.03 | 安全 | 不动 shadows |
| 0.03 .. 0.08 | 偏暗 | `shadows: +15 .. +30` |
| 0.08 .. 0.15 | 死黑 | `shadows: +30 .. +42` 且 `gamma: 1.05 .. 1.12` |
| > 0.15 | 严重 | `shadows: +42 .. +45` 且 `gamma: 1.12 .. 1.15`，前景需局部提亮复核 |

收尾目标：`shadowClipRatio ≤ 0.04`，前景阴影不得压成纯黑。

### 3.3 亮度百分位（`lumaPercentiles`）

| 指标 | 目标区间 | 偏离动作 |
| --- | --- | --- |
| `p50` | 95 .. 130 | 低于 95 抬 exposure（≤ +0.40），高于 130 压 exposure |
| `p95` | ≤ 248 | 高于 248 走 §3.1 |
| `p05` | ≥ 10 | 低于 10 走 §3.2 |
| `p75 - p25` | 100 .. 140 | 过宽降 `contrast` 4..10，过窄升 `contrast` 4..10 |

调参顺序固定：先 `exposure` → 再 `highlights`/`shadows` → 再 `gamma` → 最后 `contrast`。禁止跳序。

### 3.4 主色判读（`dominantColors`）

- 蓝色分量占优且 `highlightClipRatio` 偏高 → 天空过曝，走 §7 天空局部恢复。
- 绿色分量占优且饱和度异常 → 植被荧光绿风险，走 §4 idx3 分支。
- 三色均为低饱和灰 → 雾气/阴天，优先提 `contrast` 与 `shadows`，禁止靠 `saturation` 硬拉。

## 4. 分色 HSL 安全区（防荧光绿 / 防天空青色断层）

`hsl.channels` 长度固定为 8，索引语义：0 红、1 橙、2 黄、3 绿、4 青、5 蓝、6 紫、7 品。
色相方向：`h` 正值沿「红 → 黄 → 绿 → 青 → 蓝 → 紫 → 品」偏移，负值反向；`h = ±100` 对应 ±30°。

| 通道 | h | s | l | 用途与禁令 |
| --- | --- | --- | --- | --- |
| idx 5 蓝（天空/冷调） | -6 .. +8 | -12 .. +14 | -10 .. +4 | `l` 低于 -10 会压出灰霾；`s` 高于 +14 会触发色带 |
| idx 4 青 | -10 .. +4 | -18 .. 0 | -6 .. +6 | **`s` 禁止为正**，防青色断层与 banding |
| idx 3 绿（植被） | -12 .. +4 | -16 .. +6 | -10 .. +6 | **`h` 禁止 > +4**（正值即荧光绿），负 h 向暖黄靠拢 |
| idx 2 黄（暖调植被/沙地） | -10 .. +6 | -12 .. +8 | -6 .. +8 | 与 idx3 联动，负 h 去绿 |
| idx 0 红 / idx 7 品 | -6 .. +6 | -10 .. +10 | -6 .. +6 | 晚霞溢色保护，超 +10 立即回退 |

防荧光绿（anti-neon green）：`idx3.h ≤ +4` 且 `idx3.s ≤ +6`；若仍偏艳，先降 `idx3.s` 4..8，再降全局 `saturation` 4..6。

防天空青色断层（anti-cyan-banding）：`idx4.s ≤ 0` 且 `idx5.s ≤ +14`；出现色带时先把 `idx5.s` 下调 4..6，并确保天空局部 `contrast` 不为正。

## 5. 电影感 S 曲线安全点

- 控制点 ≤ 5 个，`x` 严格递增，端点固定为 `(0, y0)`、`(255, y1)`。
- 黑场 `y0 ∈ [0, 8]`；白场 `y1 ∈ [250, 255]`（保留高光滚降，禁止把白场压到 245 以下）。
- 相邻段割线斜率必须落在 `[0.55, 1.75]`，禁止负斜率与平台段。
- 推荐锚点：`(0,6) (48,44) (128,130) (208,218) (255,253)`。
- 单通道（`activeChannel: 'r'|'g'|'b'`）偏移 `|y - x| ≤ 14`；暖调只动 `r`/`b` 通道，禁止三通道同时偏移。

## 6. 3D LUT 定调（`style` + `styleMode: 'lut'`）

| lutId | 适用场景 | intensity |
| --- | --- | --- |
| `clear` | 通透自然、保留原色 | 50 .. 68 |
| `cinema` | 电影感层次、压暗部 | 55 .. 75 |
| `warm_sun` | 黄昏/逆光暖调 | 50 .. 70 |
| `cool_night` | 蓝调时刻、夜景（仅 `p50 < 70`） | 50 .. 72 |

- LUT 图层默认不带 `mask`（整图定调）；`intensity > 75` 视为风格压过自然色彩。
- 同一分支最多 1 个 `style` LUT 图层，禁止叠加。
- `warm_sun` 与 `cool_night` 互斥，且必须与 §3.4 主色判读结论一致。
- 图层顺序：LUT 必须在 `adjust` / `curve` 之后、局部收尾（天空蒙版、消除、超分）之前。

## 7. 天空局部恢复（`semantic: 'sky'`）

1. `prism_create_mask({ semantic: 'sky' })` 取 `maskId` 与 `bbox`；若 `bbox` 面积占比 < 8%，判定为误分割，改用 `points` 手动补点重建。
2. 绑定 `mask.feather ∈ [24, 40]`、`invert: false`（星野/夜景需要反选时必须在 `summary` 中说明理由）。
3. 允许的局部 `adjust` 参数：`exposure: -0.10 .. -0.35`、`highlights: -25 .. -55`、`saturation: +4 .. +12`；`brightness`、`temperature`、`contrast` 保持 0。
4. 光晕（halo）判定：树梢、屋檐、山脊线与天空交界处不得出现亮边或暗边。出现光晕时先把 `feather` 上调 8，仍存在则把局部强度下调 30%，禁止靠降低全局曝光解决。
5. 天空局部调整后必须复测 `highlightClipRatio`，确保不再反弹。

## 8. 可选算子流程

### 8.1 路人 / 杂物消除（`inpaint`）

- 先用 `prism_get_telemetry` 读取 `cleanupBlocks`；目标跨多个区块时把对应 `blockIds` 一起传给 `prism_create_mask` 合并成一个准确蒙版；否则用 `prism_create_mask({ semantic: 'person' })`；蒙版面积占比 ≤ 55%，过大则收紧选区。
- `prism_run_cuda_op({ op: 'inpaint', maskId })`，一次只处理一个蒙版，必须显式传 `maskId`。
- 消除后必须通过 §9 第 7 条检查（边缘残留虚影、涂抹痕迹、重复纹理）。

### 8.2 水印去除（`watermark`）

- 必须先根据画面定位水印的准确 `bbox`（或精确点选坐标），再调用 `prism_create_mask({ bbox })`；**禁止**使用 `semantic: 'watermark'` 猜右下角。
- `prism_run_cuda_op({ op: 'watermark', maskId })`；蒙版面积超过 15% 会被拒绝，需收紧到水印本体；文字边缘残留时允许补一次 `inpaint`，禁止第三次。

### 8.3 超分（`super_res`）

- 仅在长边 < 2400 时执行；`scaleFactor: 2` 为默认，长边 < 960 才允许 `4`。
- 超分会改变画幅，**必须在全部调色图层之前执行**，执行后重新调用 `prism_get_telemetry` 取得新尺寸。
- 同一分支禁止重复超分；已超分图像不得再次 `super_res`。
- 超分不得替代锐化；如需补锐度，另加 `filter`（`mode: 'usm'`, `strength ≤ 8`）。

## 9. 视觉排雷清单（`capture_compare` 后逐条判定）

1. 天空是否出现色带或断层（banding）。
2. 天空与树梢/屋檐/山脊交界是否出现亮边或暗边（halo）。
3. 植被是否荧光绿、发黄或发灰。
4. 高光是否溢出：云层、水面反光是否还有层次。
5. 暗部是否死黑，前景阴影是否还有细节。
6. 对比图左右色温差是否可辨（可辨即判定失败）。
7. 消除区域是否留下涂抹痕迹、重复纹理或结构错位。
8. 超分后是否出现伪影、边缘锯齿或过度锐化。
9. LUT 是否压过自然色彩（饱和度、对比度是否溢出）。

任一条不通过：回到对应图层下调 20%..30% 或整层退回，禁止带病交卷。

## 10. 交卷

最后一步必须是：

```
prism_present_preview({ mode: 'global' | 'local', summary: '<一句话说明本次改动与数值依据>' })
```

- `mode`：使用了天空/人物蒙版或任何 AI 算子时取 `local`，纯全局调色取 `global`。
- 调用后进入「已调参 · 落实 / 退回」等待态，禁止追加任何工具调用。

## 11. 完整调用链示例

遥测输入（节选）：`width = 4032`，`height = 3024`，`highlightClipRatio = 0.074`，`shadowClipRatio = 0.041`，`lumaPercentiles = { p05: 14, p25: 58, p50: 104, p75: 168, p95: 249 }`，`dominantColors = ['#6f8fb5', '#3f6b3a', '#c9b48a']`。
推导：§3.1 偏高 → 全局 `highlights -28` + `exposure -0.12`；§3.2 偏暗 → `shadows +22`；§3.4 蓝色占优且高光偏高 → 走 §7 天空局部恢复；长边 4032 ≥ 2400 → 不执行 `super_res`。

```json
[
  {
    "step": 1,
    "tool": "prism_get_telemetry",
    "input": { "includeMaskBbox": true }
  },
  {
    "step": 2,
    "tool": "prism_apply_layer",
    "input": {
      "category": "adjust",
      "params": {
        "brightness": 0,
        "contrast": 12,
        "exposure": -0.12,
        "saturation": 8,
        "temperature": 4,
        "highlights": -28,
        "shadows": 22,
        "gamma": 1.03
      },
      "previewScale": 0.12
    }
  },
  {
    "step": 3,
    "tool": "prism_apply_layer",
    "input": {
      "category": "curve",
      "params": {
        "activeChannel": "rgb",
        "rgb": [
          { "x": 0, "y": 6 },
          { "x": 48, "y": 44 },
          { "x": 128, "y": 130 },
          { "x": 208, "y": 218 },
          { "x": 255, "y": 253 }
        ],
        "r": [{ "x": 0, "y": 0 }, { "x": 255, "y": 255 }],
        "g": [{ "x": 0, "y": 0 }, { "x": 255, "y": 255 }],
        "b": [{ "x": 0, "y": 0 }, { "x": 255, "y": 255 }]
      },
      "previewScale": 0.35
    }
  },
  {
    "step": 4,
    "tool": "prism_apply_layer",
    "input": {
      "category": "hsl",
      "params": {
        "activeHue": 5,
        "channels": [
          { "h": 0, "s": 0, "l": 0 },
          { "h": 0, "s": 0, "l": 0 },
          { "h": -4, "s": 4, "l": 2 },
          { "h": -6, "s": -6, "l": -3 },
          { "h": -6, "s": -10, "l": 0 },
          { "h": 4, "s": 8, "l": -4 },
          { "h": 0, "s": 0, "l": 0 },
          { "h": 0, "s": 0, "l": 0 }
        ]
      },
      "previewScale": 0.35
    }
  },
  {
    "step": 5,
    "tool": "prism_apply_layer",
    "input": {
      "category": "style",
      "params": { "styleMode": "lut", "lutId": "cinema", "intensity": 62 },
      "previewScale": 0.35
    }
  },
  {
    "step": 6,
    "tool": "prism_create_mask",
    "input": { "semantic": "sky" }
  },
  {
    "step": 7,
    "tool": "prism_apply_layer",
    "input": {
      "category": "adjust",
      "params": { "brightness": 0, "contrast": 0, "exposure": -0.22, "saturation": 8, "temperature": 0, "highlights": -38, "shadows": 0, "gamma": 1.0 },
      "mask": { "id": "mask_sky_01", "feather": 32, "invert": false, "bbox": [0.0, 0.0, 1.0, 0.46] },
      "previewScale": 0.35
    }
  },
  {
    "step": 8,
    "tool": "prism_create_mask",
    "input": { "semantic": "person" }
  },
  {
    "step": 9,
    "tool": "prism_run_cuda_op",
    "input": { "op": "inpaint", "maskId": "mask_person_01" }
  },
  {
    "step": 10,
    "tool": "prism_apply_layer",
    "input": {
      "category": "filter",
      "params": { "mode": "usm", "strength": 5 },
      "previewScale": 1.0
    }
  },
  {
    "step": 11,
    "tool": "prism_capture_compare",
    "input": { "maxEdge": 1024 }
  },
  {
    "step": 12,
    "tool": "prism_get_telemetry",
    "input": { "includeMaskBbox": false }
  },
  {
    "step": 13,
    "tool": "prism_present_preview",
    "input": {
      "mode": "local",
      "summary": "客观纠偏（exposure -0.12 / highlights -28 / shadows +22 / contrast +12）→ cinema LUT 62% + 蓝青绿分色定调 → 天空蒙版（feather 32）局部压高光 exposure -0.22 / highlights -38，并 inpaint 消除路人；复测 highlightClipRatio 与 shadowClipRatio 均已回到红线内。"
    }
  }
]
```

Step 9 的路人 `bbox` 面积占比必须在 6% 以内，否则按 §8.1 降级为标注或人工确认；Step 11 之后必须逐条走完 §9 清单。

## 12. 失败处置

- `ok: false`：读取返回的 `error`，把该图层参数回退到上一 `previewScale` 的取值；同一参数组合最多重试 2 次，第 3 次必须换策略或上报人工。
- 侧车不可用导致 `inpaint` / `watermark` / `super_res` 失败：跳过该算子并在 `summary` 中标注「未执行」，禁止用 `filter` 伪造消除效果。
- 天空蒙版误分割（bbox 面积 < 8% 或包含地面）：丢弃该蒙版，改用 `points` 手动补点重建。
- 任何越红线参数：先下调到红线内再执行，禁止先执行后修正。
- 人工点「退回」后：全部预览分支作废，从 Step 1 重新开始。
