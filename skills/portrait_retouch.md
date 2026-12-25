---
name: portrait_retouch
title: Prism Studio 人像质感精修
version: 1.0.0
weight: high
applies_to: 单人/多人人像、棚拍与自然光人像的质感精修（保留肤质与五官）
tools: prism_get_telemetry, prism_create_mask, prism_apply_layer, prism_run_cuda_op, prism_capture_compare, prism_present_preview
contract: src/shared/mcpContract.ts
---

# Prism Studio Skill · 人像质感精修

## 0. 核心哲学（不可违背）

**数据主控定参数 → 分级显影预览（0.12 → 0.35 → 1.0）→ 三步出片公式（客观纠偏 → 3D LUT/分色定调 → 局部收尾）→ 对比图视觉排雷复核 → 收雾交卷等待人工点落实。**

派生纪律：

1. 未调用 `prism_get_telemetry` 之前，禁止写入任何图层参数。
2. 任何参数都必须由遥测数值推导，禁止凭感觉给值。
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

`previewScale` 仅允许三档：`0.12`（大关系）、`0.35`（肤色与边缘）、`1.0`（收尾校验）。

## 2. 参数红线总表（硬上限，越线即违规）

| 参数 | 允许区间 | 说明 |
| --- | --- | --- |
| `adjust.exposure` | -0.35 .. +0.35 | 超出必须改用曲线或局部蒙版 |
| `adjust.brightness` | -10 .. +10 | 人像几乎不动亮度，优先 exposure/gamma |
| `adjust.contrast` | -18 .. +18 | 超过 18 肤质断层 |
| `adjust.saturation` | -14 .. +14 | 超过 14 肤色溢色 |
| `adjust.temperature` | -12 .. +12 | 人像色温极敏感 |
| `adjust.highlights` | -60 .. +20 | 提亮高光上限 20，防额头白斑 |
| `adjust.shadows` | -20 .. +55 | 压暗阴影下限 -20 |
| `adjust.gamma` | 0.90 .. 1.15 | 禁止用 gamma 代替曝光 |
| `hsl.*.h` | -14 .. +14 | 肤色通道另见 §4 |
| `hsl.*.s` | -16 .. +16 | 肤色通道另见 §4 |
| `hsl.*.l` | -10 .. +10 | 肤色通道另见 §4 |
| `curve` 控制点 | ≤ 5 个，x 严格递增，端点 x 固定 0 / 255 | 见 §6 |
| `style` LUT `intensity` | 45 .. 68 | 见 §7 |
| `skin_retouch.texturePreserve` | ≥ 45（推荐 55..70） | 见 §5 |
| 局部 `mask.feather` | 12 .. 24（face） | 羽化按预览尺度像素计 |

## 3. 遥测决策表

### 3.1 高光裁切（`highlightClipRatio`，luma > 250）

| 区间 | 判定 | 动作 |
| --- | --- | --- |
| ≤ 0.005 | 安全 | 不动 highlights |
| 0.005 .. 0.02 | 轻微 | `highlights: -10 .. -20` |
| 0.02 .. 0.06 | 偏高 | `highlights: -25 .. -40` 且 `exposure: -0.10 .. -0.20` |
| > 0.06 | 过曝 | `highlights: -45 .. -60` 且 `exposure: -0.20 .. -0.35`，收尾必须复查额头/鼻梁/颧骨 |

收尾目标：`highlightClipRatio ≤ 0.008`。若单人脸高光仍高于该值，改用 face 蒙版局部压高光，禁止继续抬全局。

### 3.2 暗部裁切（`shadowClipRatio`，luma < 6）

| 区间 | 判定 | 动作 |
| --- | --- | --- |
| ≤ 0.02 | 安全 | 不动 shadows |
| 0.02 .. 0.06 | 偏暗 | `shadows: +15 .. +30` |
| 0.06 .. 0.12 | 死黑 | `shadows: +30 .. +45` 且 `gamma: 1.05 .. 1.10` |
| > 0.12 | 严重 | `shadows: +45 .. +55` 且 `gamma: 1.10 .. 1.15`，并检查发丝/背景是否需 person 蒙版局部提亮 |

收尾目标：`shadowClipRatio ≤ 0.03`。人像暗部禁止压成纯黑，发丝必须留细节。

### 3.3 亮度百分位（`lumaPercentiles`）

| 指标 | 目标区间 | 偏离动作 |
| --- | --- | --- |
| `p50` | 110 .. 135 | 低于 110 抬 exposure（≤ +0.35），高于 135 压 exposure |
| `p95` | ≤ 245 | 高于 245 走 §3.1 |
| `p05` | ≥ 12 | 低于 12 走 §3.2 |
| `p75 - p25` | 95 .. 125 | 过宽降 `contrast` 4..10，过窄升 `contrast` 4..10 |

调参顺序固定：先 `exposure` → 再 `gamma` → 最后 `contrast`。禁止跳序。

### 3.4 主色判读（`dominantColors`）

若 `dominantColors[0]` 为暖色且 G 通道明显逼近 R（差值 < 25），判定为黄疸倾向，必须执行 §4 去黄分支；若 B 通道偏高且整体偏灰，判定为苍白倾向，走 §4 防苍白分支。

## 4. 肤色 HSL 安全区（防黄疸 / 防苍白）

`hsl.channels` 长度固定为 8，索引语义：0 红、1 橙（肤色主通道）、2 黄（肤色去黄/去绿）、3 绿、4 青、5 蓝、6 紫、7 品。
色相方向：`h` 正值沿「红 → 黄 → 绿 → 青 → 蓝 → 紫 → 品」偏移，负值反向；`h = ±100` 对应 ±30°。

| 通道 | h | s | l | 用途 |
| --- | --- | --- | --- | --- |
| idx 1 橙 | -8 .. +4 | -8 .. +12 | -6 .. +8 | 肤色主通道，负 h 去黄、正 s 提气色 |
| idx 2 黄 | -14 .. -2 | -14 .. +4 | -4 .. +6 | 只允许向橙红方向，禁止正值（正值即偏绿） |
| idx 0 红 | -6 .. +6 | -10 .. +12 | -6 .. +6 | 唇/鼻翼，超 +12 立即回退 |
| idx 7 品 | -6 .. +6 | -10 .. +10 | -6 .. +6 | 唇色溢色保护 |

防黄疸（anti-jaundice）：仅允许 `idx2.h ≤ -4` 且 `idx1.h ≤ 0`，`idx1.s ≤ +8`；执行后肤色需满足 R > G > B 且 R-G 差值增大。

防苍白（anti-pale）：禁止 `idx1.l < -6` 或 `idx1.s < -8`。一旦对比图出现苍白/蜡灰，立即回退到上一 `previewScale` 重做该图层。

## 5. 磨皮（`skin_retouch`）铁律

1. 必须先 `prism_create_mask({ semantic: 'face' })` 取得 `maskId`，绑定 `mask.feather ∈ [12, 24]`、`invert: false`。
2. `texturePreserve ≥ 45` 为硬下限，推荐 55..70。低于 45 视为违规，必须重发。
3. 同一分支最多执行 1 次 `skin_retouch`；再次执行需人工确认。
4. 眼睛、眉毛、睫毛、嘴唇、发丝、毛孔必须保留。若对比图中五官边缘被抹平或出现塑料感：`texturePreserve +10` 重跑，或整层退回。
5. 严禁对 `semantic: 'person'` 蒙版执行 `skin_retouch`（衣物与头发会被一并抹平）。
6. 磨皮后若肤质对比度塌陷，允许补一层 `filter`（`mode: 'usm'`, `strength ≤ 8`）恢复毛孔，不得用 `adjust.contrast` 硬拉。

## 6. 曲线安全区

- 控制点 ≤ 5 个，`x` 严格递增，端点固定为 `(0, y0)` 与 `(255, y1)`。
- 黑场抬升 `y0 ∈ [0, 10]`（人像禁止纯黑）；白场 `y1 ∈ [246, 255]`（保留高光滚降）。
- 相邻段割线斜率必须落在 `[0.6, 1.6]`，禁止负斜率与平台段。
- 人像推荐锚点：`(0,4) (64,58) (128,128) (192,198) (255,252)`。
- 单通道（`activeChannel: 'r'|'g'|'b'`）偏移 `|y - x| ≤ 12`；肤色偏红只允许在 `b` 通道 `y ∈ [120, 134]` 微调。

## 7. 3D LUT 定调（`style` + `styleMode: 'lut'`）

| lutId | 适用 | intensity |
| --- | --- | --- |
| `clear` | 肤质优先、几乎不改色 | 45 .. 60 |
| `film` | 影调层次、胶片感 | 50 .. 68 |
| `japanese` | 低饱和清透 | 45 .. 62 |

- `lutId` 仅允许 `clear` / `film` / `japanese`；`mono`、`cool_night`、`cinema`、`warm_sun` 不得用于人像。
- LUT 图层不带 `mask`（整图定调）；`intensity > 68` 视为风格压过人像质感。
- 同一分支最多 1 个 `style` LUT 图层。
- 图层顺序：LUT 必须在 `adjust` / `curve` 之后、局部收尾（mask + `skin_retouch`）之前。

## 8. 分级显影（每个图层的三档推进）

1. `previewScale: 0.12` —— 只判大关系（曝光、色温、整体色偏）。
2. `previewScale: 0.35` —— 判肤色、边缘、蒙版过渡。
3. `previewScale: 1.0` —— 收尾前仅执行一次，随后立即 `prism_capture_compare`。

任一档发现问题，就地修正后从 0.12 重新推进，禁止跨档直接跳到 1.0。

## 9. 视觉排雷清单（`capture_compare` 后逐条判定）

1. 肤色是否发黄、发绿或发灰。
2. 额头、鼻梁、颧骨是否过曝或出现白斑。
3. 眼睛、眉毛、睫毛是否被抹平，是否出现塑料感。
4. 唇色是否溢色或发紫。
5. 发丝与背景交界是否出现亮边/暗边（蒙版光晕）。
6. 暗部是否死黑，发丝细节是否丢失。
7. 对比图左右色温差是否可辨（可辨即判定失败）。
8. 锐化是否产生白边或噪点放大。

任一条不通过：回到对应图层下调 20%..30% 或整层退回，禁止带病交卷。

## 10. 交卷

最后一步必须是：

```
prism_present_preview({ mode: 'global' | 'local', summary: '<一句话说明本次改动与数值依据>' })
```

- `mode`：存在局部蒙版或 AI 算子时取 `local`，纯全局调色取 `global`。
- 调用后进入「已调参 · 落实 / 退回」等待态，禁止追加任何工具调用。

## 11. 完整调用链示例

遥测输入（节选）：`highlightClipRatio = 0.031`，`shadowClipRatio = 0.058`，`lumaPercentiles = { p05: 9, p25: 62, p50: 118, p75: 171, p95: 246 }`，`dominantColors = ['#d9b99b', '#6a7a8c', '#2b2f38']`。
推导：§3.1 偏高 → `highlights -32` + `exposure -0.15`；§3.2 偏暗 → `shadows +28`；§3.4 暖黄倾向 → 走 §4 去黄分支。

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
        "contrast": 6,
        "exposure": -0.15,
        "saturation": 4,
        "temperature": 3,
        "highlights": -32,
        "shadows": 28,
        "gamma": 1.04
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
          { "x": 0, "y": 4 },
          { "x": 64, "y": 58 },
          { "x": 128, "y": 128 },
          { "x": 192, "y": 198 },
          { "x": 255, "y": 252 }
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
        "activeHue": 2,
        "channels": [
          { "h": 0, "s": 0, "l": 0 },
          { "h": -5, "s": 6, "l": 3 },
          { "h": -9, "s": -8, "l": 2 },
          { "h": 0, "s": 0, "l": 0 },
          { "h": 0, "s": 0, "l": 0 },
          { "h": 0, "s": 0, "l": 0 },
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
      "params": { "styleMode": "lut", "lutId": "film", "intensity": 56 },
      "previewScale": 0.35
    }
  },
  {
    "step": 6,
    "tool": "prism_create_mask",
    "input": { "semantic": "face" }
  },
  {
    "step": 7,
    "tool": "prism_run_cuda_op",
    "input": { "op": "skin_retouch", "maskId": "mask_face_01", "texturePreserve": 62 }
  },
  {
    "step": 8,
    "tool": "prism_apply_layer",
    "input": {
      "category": "adjust",
      "params": { "brightness": 0, "contrast": 0, "exposure": -0.08, "saturation": 0, "temperature": 0, "highlights": -18, "shadows": 8, "gamma": 1.0 },
      "mask": { "id": "mask_face_01", "feather": 18, "invert": false, "bbox": [0.32, 0.14, 0.34, 0.42] },
      "previewScale": 0.35
    }
  },
  {
    "step": 9,
    "tool": "prism_apply_layer",
    "input": {
      "category": "filter",
      "layerId": "<step 8 返回的 layerId>",
      "params": { "mode": "usm", "strength": 6 },
      "previewScale": 1.0
    }
  },
  {
    "step": 10,
    "tool": "prism_capture_compare",
    "input": { "maxEdge": 1024 }
  },
  {
    "step": 11,
    "tool": "prism_get_telemetry",
    "input": { "includeMaskBbox": false }
  },
  {
    "step": 12,
    "tool": "prism_present_preview",
    "input": {
      "mode": "local",
      "summary": "客观纠偏（exposure -0.15 / highlights -32 / shadows +28）→ film LUT 56% + 橙黄去黄分色 → face 蒙版 skin_retouch(texturePreserve 62) 局部收尾；复测 highlightClipRatio 与 shadowClipRatio 均已回到红线内。"
    }
  }
]
```

Step 10 之后必须逐条走完 §9 清单；Step 11 的复测数值用于确认收尾目标达成。

## 12. 失败处置

- `ok: false`：读取返回的 `error`，把该图层参数回退到上一 `previewScale` 的取值；同一参数组合最多重试 2 次，第 3 次必须换策略或上报人工。
- 侧车不可用导致 `skin_retouch` 失败：降级为 face 蒙版 + `filter`（`mode: 'bilateral'`, `strength ≤ 9`），并在 `summary` 中标注降级。
- 任何越红线参数：先下调到红线内再执行，禁止先执行后修正。
- 人工点「退回」后：全部预览分支作废，从 Step 1 重新开始。
