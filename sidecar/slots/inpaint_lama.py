# -*- coding: utf-8 -*-
"""Prism Studio sidecar · LaMa 修补插槽（纯 ``torch.jit.load``，零 basicsr/simple-lama 依赖）。"""

from __future__ import annotations

import gc
from pathlib import Path
from typing import Optional

import cv2
import numpy as np
import torch


class LamaInpaintSlot:
    """``big-lama.pt``（TorchScript）局部修补。

    与 ``super_res`` 互斥：由 ``VramQueueManager`` 在载入前卸载另一重模型。
    """

    engine = "lama"

    def __init__(self, weight_path: Path, device: Optional[str] = None) -> None:
        self.weight_path = Path(weight_path)
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self._model: Optional[torch.jit.ScriptModule] = None

    # -- 生命周期 ---------------------------------------------------------
    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        if self._model is not None:
            return
        if not self.weight_path.exists():
            raise FileNotFoundError(f"LaMa 权重缺失: {self.weight_path}")
        model = torch.jit.load(str(self.weight_path), map_location=self.device)
        model.eval()
        try:
            model.to(self.device)
        except Exception:  # pragma: no cover
            pass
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

    # -- 推理 -------------------------------------------------------------
    def inpaint(
        self,
        image_rgba: np.ndarray,
        mask_gray: np.ndarray,
        dilate_px: int = 0,
    ) -> np.ndarray:
        """返回 ``(H, W, 4)`` uint8 RGBA。``dilate_px>0`` 用于 ``/watermark`` 消除灰边。"""
        if self._model is None:
            self.load()
        assert self._model is not None

        img = np.asarray(image_rgba)
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGBA)
        elif img.shape[2] == 3:
            img = np.dstack([img, np.full(img.shape[:2], 255, dtype=np.uint8)])
        img = np.ascontiguousarray(img.astype(np.uint8))
        h, w = img.shape[:2]

        rgb = np.ascontiguousarray(img[:, :, :3])
        alpha = img[:, :, 3].copy()

        mask = self._prepare_mask(mask_gray, h, w, dilate_px)

        ys, xs = np.where(mask > 0.5)
        if ys.size == 0:
            return np.ascontiguousarray(np.dstack([rgb, alpha]))

        # 轻量 ROI 裁剪：只对目标外扩一圈上下文做局部推理，降低显存/计算量并保留原图其余像素
        bx0, bx1 = int(xs.min()), int(xs.max()) + 1
        by0, by1 = int(ys.min()), int(ys.max()) + 1
        bw, bh = bx1 - bx0, by1 - by0
        min_side = 112
        mx = max(24, int(bw * 0.35), int((min_side - bw + 1) / 2))
        my = max(24, int(bh * 0.35), int((min_side - bh + 1) / 2))
        cx0, cx1 = max(0, bx0 - mx), min(w, bx1 + mx)
        cy0, cy1 = max(0, by0 - my), min(h, by1 + my)
        cw, ch = cx1 - cx0, cy1 - cy0

        crop_rgb = rgb[cy0:cy1, cx0:cx1]
        crop_mask = mask[cy0:cy1, cx0:cx1]

        pad_h = (8 - ch % 8) % 8
        pad_w = (8 - cw % 8) % 8

        img_t = torch.from_numpy(crop_rgb.astype(np.float32) / 255.0).permute(2, 0, 1).unsqueeze(0)
        msk_t = torch.from_numpy(crop_mask.astype(np.float32)).unsqueeze(0).unsqueeze(0)

        if pad_h or pad_w:
            pad_mode = "reflect" if ch > pad_h and cw > pad_w else "replicate"
            img_t = torch.nn.functional.pad(img_t, (0, pad_w, 0, pad_h), mode=pad_mode)
            msk_t = torch.nn.functional.pad(msk_t, (0, pad_w, 0, pad_h), mode="replicate")
            msk_t = (msk_t > 0.5).float()

        img_t = img_t.to(self.device)
        msk_t = msk_t.to(self.device)

        with torch.inference_mode():
            out = self._model(img_t, msk_t)

        if isinstance(out, (tuple, list)):  # pragma: no cover - 兼容多输出
            out = out[0]

        out_t = torch.nan_to_num(out, nan=0.0, posinf=1.0, neginf=0.0)
        out_t = out_t[:, :, :ch, :cw]
        max_v = float(out_t.max().item()) if out_t.numel() else 0.0
        if max_v > 2.0:
            out_t = out_t / 255.0 if max_v > 255.0 else out_t
        else:
            out_t = out_t * 255.0
        out_t = torch.clamp(out_t, 0.0, 255.0)

        out_np = out_t.squeeze(0).permute(1, 2, 0).detach().float().cpu().numpy()
        out_np = np.clip(np.nan_to_num(out_np, nan=0.0, posinf=255.0, neginf=0.0), 0, 255).astype(np.uint8)
        if out_np.shape != (ch, cw, 3):  # pragma: no cover
            out_np = cv2.resize(out_np, (cw, ch), interpolation=cv2.INTER_LINEAR)

        # 严格只替换 ROI 内蒙版像素，蒙版外与 ROI 外逐像素保持原图
        merged = rgb.copy()
        region = merged[cy0:cy1, cx0:cx1]
        cm = crop_mask > 0.5
        region[cm] = out_np[cm]
        merged[cy0:cy1, cx0:cx1] = region

        return np.ascontiguousarray(np.dstack([merged, alpha]))

    # -- 内部工具 ---------------------------------------------------------
    @staticmethod
    def _prepare_mask(mask_gray: np.ndarray, h: int, w: int, dilate_px: int) -> np.ndarray:
        m = np.asarray(mask_gray)
        if m.ndim == 3:
            m = m[:, :, 0] if m.shape[2] == 1 else cv2.cvtColor(m[:, :, :3], cv2.COLOR_RGB2GRAY)
        if m.ndim != 2:  # pragma: no cover
            raise ValueError(f"mask 维度非法: {m.shape}")
        if m.shape != (h, w):
            m = cv2.resize(m.astype(np.uint8), (w, h), interpolation=cv2.INTER_LINEAR)
        m = np.nan_to_num(m.astype(np.float32), nan=0.0)
        binary = (m > 127).astype(np.uint8)
        if dilate_px and dilate_px > 0:
            k = int(dilate_px) * 2 + 1
            kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
            binary = cv2.dilate(binary, kernel, iterations=1)
        return binary.astype(np.float32)


__all__ = ["LamaInpaintSlot"]
