# -*- coding: utf-8 -*-
"""Prism Studio sidecar · Real-ESRGAN 高画质超清插槽。

零 ``basicsr`` 依赖，同时兼容两种官方架构（按权重 key 自动识别）：
  1. **RRDBNet（默认画质优先）**：与 ``RealESRGAN_x4plus.pth`` / ``4x-UltraSharp.pth``
     完全一致（23 组 Residual-in-Residual Dense Block），保留木纹、石材、毛发与织物高频纹理；
  2. **SRVGGNetCompact（轻量兜底）**：兼容旧版 ``realesr-general-x4v3.pth``。

RTX 5060 8GB 下启用 CUDA FP16 混合精度与分块推理（``tile=384, tile_pad=32``），
兼顾高细节还原与显存安全。
"""

from __future__ import annotations

import gc
import math
import urllib.request
from pathlib import Path
from typing import Dict, Optional, Sequence

import cv2
import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

DEFAULT_X4PLUS_URL = (
    "https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth"
)


# ---------------------------------------------------------------------------
# 架构 1：RRDBNet（RealESRGAN_x4plus / 4x-UltraSharp，画质优先）
# ---------------------------------------------------------------------------
class ResidualDenseBlock(nn.Module):
    def __init__(self, num_feat: int = 64, num_grow_ch: int = 32) -> None:
        super().__init__()
        self.conv1 = nn.Conv2d(num_feat, num_grow_ch, 3, 1, 1)
        self.conv2 = nn.Conv2d(num_feat + num_grow_ch, num_grow_ch, 3, 1, 1)
        self.conv3 = nn.Conv2d(num_feat + 2 * num_grow_ch, num_grow_ch, 3, 1, 1)
        self.conv4 = nn.Conv2d(num_feat + 3 * num_grow_ch, num_grow_ch, 3, 1, 1)
        self.conv5 = nn.Conv2d(num_feat + 4 * num_grow_ch, num_feat, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        x1 = self.lrelu(self.conv1(x))
        x2 = self.lrelu(self.conv2(torch.cat((x, x1), 1)))
        x3 = self.lrelu(self.conv3(torch.cat((x, x1, x2), 1)))
        x4 = self.lrelu(self.conv4(torch.cat((x, x1, x2, x3), 1)))
        x5 = self.conv5(torch.cat((x, x1, x2, x3, x4), 1))
        return x5 * 0.2 + x


class RRDB(nn.Module):
    def __init__(self, num_feat: int = 64, num_grow_ch: int = 32) -> None:
        super().__init__()
        self.rdb1 = ResidualDenseBlock(num_feat, num_grow_ch)
        self.rdb2 = ResidualDenseBlock(num_feat, num_grow_ch)
        self.rdb3 = ResidualDenseBlock(num_feat, num_grow_ch)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = self.rdb1(x)
        out = self.rdb2(out)
        out = self.rdb3(out)
        return out * 0.2 + x


class RRDBNet(nn.Module):
    """官方 ``RealESRGAN_x4plus.pth`` / ``4x-UltraSharp.pth`` 结构（23 块 RRDB）。"""

    def __init__(
        self,
        num_in_ch: int = 3,
        num_out_ch: int = 3,
        scale: int = 4,
        num_feat: int = 64,
        num_block: int = 23,
        num_grow_ch: int = 32,
    ) -> None:
        super().__init__()
        self.scale = scale
        self.conv_first = nn.Conv2d(num_in_ch, num_feat, 3, 1, 1)
        self.body = nn.Sequential(*[RRDB(num_feat, num_grow_ch) for _ in range(num_block)])
        self.conv_body = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_up1 = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_up2 = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_hr = nn.Conv2d(num_feat, num_feat, 3, 1, 1)
        self.conv_last = nn.Conv2d(num_feat, num_out_ch, 3, 1, 1)
        self.lrelu = nn.LeakyReLU(negative_slope=0.2, inplace=True)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        feat = self.conv_first(x)
        body_feat = self.conv_body(self.body(feat))
        feat = feat + body_feat
        feat = self.lrelu(self.conv_up1(F.interpolate(feat, scale_factor=2, mode="nearest")))
        feat = self.lrelu(self.conv_up2(F.interpolate(feat, scale_factor=2, mode="nearest")))
        out = self.conv_last(self.lrelu(self.conv_hr(feat)))
        return out


# ---------------------------------------------------------------------------
# 架构 2：SRVGGNetCompact（兼容旧版 realesr-general-x4v3.pth）
# ---------------------------------------------------------------------------
class SRVGGNetCompact(nn.Module):
    """官方 Real-ESRGAN ``SRVGGNetCompact``（realesr-general-x4v3）。"""

    def __init__(
        self,
        num_in_ch: int = 3,
        num_out_ch: int = 3,
        num_feat: int = 64,
        num_conv: int = 32,
        upscale: int = 4,
        act_type: str = "prelu",
    ) -> None:
        super().__init__()
        self.num_in_ch = num_in_ch
        self.num_out_ch = num_out_ch
        self.num_feat = num_feat
        self.num_conv = num_conv
        self.upscale = upscale
        self.act_type = act_type

        self.body = nn.ModuleList()
        self.body.append(nn.Conv2d(num_in_ch, num_feat, 3, 1, 1))
        if act_type == "prelu":
            self.body.append(nn.PReLU(num_parameters=num_feat))
        elif act_type == "relu":
            self.body.append(nn.ReLU(inplace=True))
        else:  # pragma: no cover
            raise ValueError(f"unsupported act_type: {act_type}")

        for _ in range(num_conv):
            self.body.append(nn.Conv2d(num_feat, num_feat, 3, 1, 1))
            if act_type == "prelu":
                self.body.append(nn.PReLU(num_parameters=num_feat))
            elif act_type == "relu":
                self.body.append(nn.ReLU(inplace=True))

        self.body.append(nn.Conv2d(num_feat, num_out_ch * upscale * upscale, 3, 1, 1))
        self.upsampler = nn.PixelShuffle(upscale)

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        out = x
        for layer in self.body:
            out = layer(out)
        out = self.upsampler(out)
        base = F.interpolate(x, scale_factor=self.upscale, mode="nearest")
        return out + base


def _convert_old_esrgan_state_dict(sd: Dict[str, torch.Tensor]) -> Dict[str, torch.Tensor]:
    """兼容 4x-UltraSharp 等旧版 ESRGAN 命名（model.0 -> conv_first 等）。"""
    if "conv_first.weight" in sd or "model.0.weight" not in sd:
        return sd
    mapped: Dict[str, torch.Tensor] = {}
    for k, v in sd.items():
        if k.startswith("model.0."):
            mapped[k.replace("model.0.", "conv_first.", 1)] = v
        elif k.startswith("model.1.sub.23."):
            mapped[k.replace("model.1.sub.23.", "conv_body.", 1)] = v
        elif k.startswith("model.1.sub."):
            rest = k[len("model.1.sub.") :]
            parts = rest.split(".", 1)
            blk_idx = parts[0]
            tail = parts[1].replace("RDB1.", "rdb1.").replace("RDB2.", "rdb2.").replace("RDB3.", "rdb3.")
            tail = tail.replace(".0.weight", ".weight").replace(".0.bias", ".bias")
            mapped[f"body.{blk_idx}.{tail}"] = v
        elif k.startswith("model.3."):
            mapped[k.replace("model.3.", "conv_up1.", 1)] = v
        elif k.startswith("model.6."):
            mapped[k.replace("model.6.", "conv_up2.", 1)] = v
        elif k.startswith("model.8."):
            mapped[k.replace("model.8.", "conv_hr.", 1)] = v
        elif k.startswith("model.10."):
            mapped[k.replace("model.10.", "conv_last.", 1)] = v
        else:
            mapped[k] = v
    return mapped


class SuperResSlot:
    """高画质 Real-ESRGAN 超清槽位（默认 ``RealESRGAN_x4plus.pth`` RRDBNet，自动兼容 x4v3）。"""

    engine = "realesrgan_x4plus_rrdb"
    NET_SCALE = 4

    def __init__(
        self,
        weight_path: Path,
        device: Optional[str] = None,
        tile: int = 384,
        tile_pad: int = 32,
        download_urls: Optional[Sequence[str]] = None,
    ) -> None:
        self.weight_path = Path(weight_path)
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self.tile = int(tile) if tile and tile > 0 else 384
        self.tile_pad = int(tile_pad) if tile_pad and tile_pad >= 0 else 32
        self.download_urls = list(download_urls) if download_urls else [DEFAULT_X4PLUS_URL]
        self._model: Optional[nn.Module] = None
        self._use_fp16: bool = str(self.device).startswith("cuda")

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def _ensure_weight_file(self) -> Path:
        if self.weight_path.exists() and self.weight_path.stat().st_size > 1_000_000:
            return self.weight_path

        # 若目标高画质权重尚未下载，先自动拉取一次（原子写入防半截文件）
        self.weight_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_path = self.weight_path.with_suffix(".tmp")
        for url in self.download_urls:
            try:
                req = urllib.request.Request(
                    url,
                    headers={"User-Agent": "PrismStudio/1.0"},
                )
                with urllib.request.urlopen(req, timeout=45) as resp, open(tmp_path, "wb") as out_f:
                    while True:
                        chunk = resp.read(1024 * 256)
                        if not chunk:
                            break
                        out_f.write(chunk)
                if tmp_path.exists() and tmp_path.stat().st_size > 1_000_000:
                    tmp_path.replace(self.weight_path)
                    return self.weight_path
            except Exception:
                try:
                    if tmp_path.exists():
                        tmp_path.unlink()
                except Exception:
                    pass

        # 断网或下载受限时，自动回退同目录已有的旧权重，保证绝不报错瘫痪
        fallback = self.weight_path.parent / "realesr-general-x4v3.pth"
        if fallback.exists() and fallback.stat().st_size > 500_000:
            return fallback

        raise FileNotFoundError(f"Real-ESRGAN 权重缺失且自动下载失败: {self.weight_path}")

    def load(self) -> None:
        if self._model is not None:
            return

        actual_path = self._ensure_weight_file()
        ckpt = torch.load(str(actual_path), map_location="cpu", weights_only=False)
        if isinstance(ckpt, dict):
            state_dict = ckpt.get("params_ema") or ckpt.get("params") or ckpt
        else:  # pragma: no cover
            state_dict = ckpt

        state_dict = _convert_old_esrgan_state_dict(state_dict)

        if "conv_first.weight" in state_dict:
            num_feat = int(state_dict["conv_first.weight"].shape[0])
            num_grow = int(state_dict["body.0.rdb1.conv1.weight"].shape[0])
            block_indices = {
                int(k.split(".")[1])
                for k in state_dict.keys()
                if k.startswith("body.") and k.split(".")[1].isdigit()
            }
            num_block = max(block_indices) + 1 if block_indices else 23
            model: nn.Module = RRDBNet(
                num_in_ch=3,
                num_out_ch=3,
                scale=4,
                num_feat=num_feat,
                num_block=num_block,
                num_grow_ch=num_grow,
            )
            self.engine = "realesrgan_x4plus_rrdb"
        else:
            model = SRVGGNetCompact(
                num_in_ch=3,
                num_out_ch=3,
                num_feat=64,
                num_conv=32,
                upscale=4,
                act_type="prelu",
            )
            self.engine = "realesrgan_srvgg_x4v3"

        model.load_state_dict(state_dict, strict=True)
        model.eval()
        model.to(self.device)
        self._model = model

    def unload(self) -> None:
        if self._model is None:
            return
        try:
            self._model.to("cpu")
        except Exception:  # pragma: no cover
            pass
        self._model = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    def upscale(
        self,
        image_rgba: np.ndarray,
        scale: int = 2,
        mask_gray: Optional[np.ndarray] = None,
    ) -> np.ndarray:
        """返回 ``(out_H, out_W, 4)`` uint8 RGBA。"""
        if self._model is None:
            self.load()
        assert self._model is not None

        scale = 4 if int(scale) >= 4 else 2
        net_scale = self.NET_SCALE

        img = np.asarray(image_rgba)
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGBA)
        elif img.shape[2] == 3:
            img = np.dstack([img, np.full(img.shape[:2], 255, dtype=np.uint8)])
        img = np.ascontiguousarray(img.astype(np.uint8))
        h, w = img.shape[:2]

        rgb = np.ascontiguousarray(img[:, :, :3])
        alpha = img[:, :, 3]

        sr = self._tiled_forward(rgb, net_scale)  # float32 [0,1], (h*4, w*4, 3)
        out_w, out_h = w * scale, h * scale
        if scale != net_scale:
            sr = cv2.resize(sr, (out_w, out_h), interpolation=cv2.INTER_AREA)
            # 极轻微无白边高频微锐化，补偿 4×→2× 下采样后的细腻质感
            blur = cv2.GaussianBlur(sr, (0, 0), sigmaX=0.85)
            sr = sr + (sr - blur) * 0.14
        sr = np.clip(np.nan_to_num(sr, nan=0.0, posinf=1.0, neginf=0.0), 0.0, 1.0)

        if mask_gray is not None:
            m = np.asarray(mask_gray)
            if m.ndim == 3:
                m = m[:, :, 0] if m.shape[2] == 1 else cv2.cvtColor(m[:, :, :3], cv2.COLOR_RGB2GRAY)
            if m.shape != (h, w):
                m = cv2.resize(m.astype(np.uint8), (w, h), interpolation=cv2.INTER_LINEAR)
            m = np.clip(np.nan_to_num(m.astype(np.float32), nan=0.0) / 255.0, 0.0, 1.0)
            m_up = cv2.resize(m, (out_w, out_h), interpolation=cv2.INTER_LINEAR)
            m_up = cv2.GaussianBlur(m_up, (0, 0), sigmaX=max(1.0, min(out_w, out_h) / 400.0))
            m_up = np.clip(m_up, 0.0, 1.0)[..., None]

            bicubic = cv2.resize(rgb, (out_w, out_h), interpolation=cv2.INTER_CUBIC)
            base = np.clip(bicubic.astype(np.float32) / 255.0, 0.0, 1.0)
            sr = base * (1.0 - m_up) + sr * m_up

        out_rgb = np.clip(sr * 255.0 + 0.5, 0, 255).astype(np.uint8)
        out_alpha = cv2.resize(alpha, (out_w, out_h), interpolation=cv2.INTER_LINEAR)
        out_alpha = np.clip(out_alpha, 0, 255).astype(np.uint8)
        return np.ascontiguousarray(np.dstack([out_rgb, out_alpha]))

    def enhance(
        self,
        image_rgba: np.ndarray,
        scale: int = 2,
        mask_gray: Optional[np.ndarray] = None,
    ) -> np.ndarray:
        return self.upscale(image_rgba, scale=scale, mask_gray=mask_gray)

    def _tiled_forward(self, rgb: np.ndarray, net_scale: int) -> np.ndarray:
        h, w = rgb.shape[:2]
        tile = self.tile
        pad = self.tile_pad

        src = rgb.astype(np.float32) / 255.0
        out = np.zeros((h * net_scale, w * net_scale, 3), dtype=np.float32)

        tiles_x = math.ceil(w / tile)
        tiles_y = math.ceil(h / tile)

        assert self._model is not None
        with torch.inference_mode():
            for ty in range(tiles_y):
                for tx in range(tiles_x):
                    x0 = tx * tile
                    y0 = ty * tile
                    x1 = min(x0 + tile, w)
                    y1 = min(y0 + tile, h)

                    px0 = max(x0 - pad, 0)
                    py0 = max(y0 - pad, 0)
                    px1 = min(x1 + pad, w)
                    py1 = min(y1 + pad, h)

                    patch = src[py0:py1, px0:px1, :]
                    tensor = (
                        torch.from_numpy(np.ascontiguousarray(patch.transpose(2, 0, 1)))
                        .unsqueeze(0)
                        .to(self.device, non_blocking=True)
                    )
                    if self._use_fp16:
                        with torch.amp.autocast("cuda", dtype=torch.float16):
                            pred = self._model(tensor)
                    else:
                        pred = self._model(tensor)

                    pred_np = pred.squeeze(0).float().clamp_(0.0, 1.0).cpu().numpy().transpose(1, 2, 0)

                    ox0 = (x0 - px0) * net_scale
                    oy0 = (y0 - py0) * net_scale
                    ox1 = ox0 + (x1 - x0) * net_scale
                    oy1 = oy0 + (y1 - y0) * net_scale

                    out[y0 * net_scale : y1 * net_scale, x0 * net_scale : x1 * net_scale, :] = pred_np[
                        oy0:oy1, ox0:ox1, :
                    ]

        return out
