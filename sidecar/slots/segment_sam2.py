# -*- coding: utf-8 -*-
"""Prism Studio sidecar · SAM 2 分割插槽（``ultralytics.SAM``）。"""

from __future__ import annotations

import gc
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np
import torch


class Sam2SegmentSlot:
    """``sam2.1_t.pt`` 提示分割（点 / 框 → 单通道灰度 Mask）。

    常驻轻模型：由 ``VramQueueManager`` 在 ``/warmup`` 阶段预热并保持在显存中。
    """

    engine = "sam2"

    def __init__(self, weight_path: Path, device: Optional[str] = None) -> None:
        self.weight_path = Path(weight_path)
        self.device = device or ("cuda" if torch.cuda.is_available() else "cpu")
        self._model: Any = None

    # -- 生命周期 ---------------------------------------------------------
    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        if self._model is not None:
            return
        if not self.weight_path.exists():
            raise FileNotFoundError(f"SAM 2 权重缺失: {self.weight_path}")
        from ultralytics import SAM  # 延迟导入，避免 --check 之外的启动开销

        self._model = SAM(str(self.weight_path))
        try:
            self._model.to(self.device)
        except Exception:  # pragma: no cover - 设备回退到 CPU
            pass

    def unload(self) -> None:
        if self._model is None:
            return
        try:
            # Ultralytics Predictor 内部持有 CUDA 张量，显式释放
            predictor = getattr(self._model, "predictor", None)
            if predictor is not None:
                try:
                    predictor.model = None
                except Exception:  # pragma: no cover
                    pass
                try:
                    setattr(self._model, "predictor", None)
                except Exception:  # pragma: no cover
                    pass
        except Exception:  # pragma: no cover
            pass
        self._model = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    # -- 预热 -------------------------------------------------------------
    def warmup(self) -> None:
        """跑一次 256×256 合成图，把 CUDA kernel / 权重页提前载入。"""
        if self._model is None:
            self.load()
        dummy = np.zeros((256, 256, 3), dtype=np.uint8)
        dummy[96:160, 96:160] = 255
        try:
            self._model.predict(
                source=dummy,
                points=[[128.0, 128.0]],
                labels=[1],
                verbose=False,
            )
        except Exception:  # pragma: no cover - 预热失败不应阻塞启动
            pass

    # -- 推理 -------------------------------------------------------------
    def predict(
        self,
        image_rgb: np.ndarray,
        points: Optional[Sequence[Dict[str, Any]]] = None,
        bbox: Optional[Sequence[float]] = None,
    ) -> Tuple[np.ndarray, List[float]]:
        """返回 ``(mask_uint8[H, W], normalized_bbox[x, y, w, h])``。"""
        if self._model is None:
            self.load()

        img = np.asarray(image_rgb)
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
        if img.shape[2] == 4:
            img = cv2.cvtColor(img, cv2.COLOR_RGBA2RGB)
        img = np.ascontiguousarray(img)
        h, w = img.shape[:2]

        px_points: List[List[float]] = []
        px_labels: List[int] = []
        if points:
            for p in points:
                if not isinstance(p, dict):
                    continue
                x = float(p.get("x", 0.5)) * w
                y = float(p.get("y", 0.5)) * h
                label = int(p.get("label", 1))
                px_points.append([x, y])
                px_labels.append(1 if label >= 1 else 0)

        px_bbox: Optional[List[List[float]]] = None
        if bbox is not None and len(bbox) >= 4:
            bx, by, bw, bh = [float(v) for v in list(bbox)[:4]]
            if bw > 0 and bh > 0:
                px_bbox = [[bx * w, by * h, (bx + bw) * w, (by + bh) * h]]

        # 缺省：中心正点
        if not px_points and px_bbox is None:
            px_points = [[w * 0.5, h * 0.5]]
            px_labels = [1]

        kwargs: Dict[str, Any] = {"source": img, "verbose": False}
        if px_points:
            kwargs["points"] = px_points
            kwargs["labels"] = px_labels
        if px_bbox is not None:
            kwargs["bboxes"] = px_bbox

        results = self._model.predict(**kwargs)

        mask = self._extract_best_mask(results, h, w)
        return mask, self._tight_bbox(mask)

    # -- 内部工具 ---------------------------------------------------------
    @staticmethod
    def _extract_best_mask(results: Any, h: int, w: int) -> np.ndarray:
        empty = np.zeros((h, w), dtype=np.uint8)
        try:
            if not results:
                return empty
            res = results[0]
            masks_obj = getattr(res, "masks", None)
            if masks_obj is None or getattr(masks_obj, "data", None) is None:
                return empty
            data = masks_obj.data
            arr = data.detach().float().cpu().numpy() if hasattr(data, "detach") else np.asarray(data)
            if arr.ndim == 2:
                arr = arr[None, ...]
            if arr.size == 0:
                return empty

            # 选取最高置信度（若无 boxes.conf 则取第 0 个）
            best_idx = 0
            confs = getattr(getattr(res, "boxes", None), "conf", None)
            if confs is not None:
                try:
                    c = confs.detach().float().cpu().numpy() if hasattr(confs, "detach") else np.asarray(confs)
                    c = np.asarray(c).reshape(-1)
                    if c.size == arr.shape[0] and c.size > 0:
                        best_idx = int(np.argmax(c))
                except Exception:  # pragma: no cover
                    best_idx = 0

            m = arr[best_idx]
            m = np.nan_to_num(m, nan=0.0, posinf=1.0, neginf=0.0)
            m = np.clip(m, 0.0, 1.0)
            if m.shape != (h, w):
                m = cv2.resize(m.astype(np.float32), (w, h), interpolation=cv2.INTER_LINEAR)
            out = np.clip(m * 255.0 + 0.5, 0, 255).astype(np.uint8)
            if out.shape != (h, w):  # pragma: no cover - 防御
                out = cv2.resize(out, (w, h), interpolation=cv2.INTER_NEAREST)
            return np.ascontiguousarray(out)
        except Exception:  # pragma: no cover
            return empty

    @staticmethod
    def _tight_bbox(mask: np.ndarray) -> List[float]:
        ys, xs = np.where(mask > 127)
        if xs.size == 0 or ys.size == 0:
            return [0.0, 0.0, 0.0, 0.0]
        h, w = mask.shape[:2]
        x0, x1 = int(xs.min()), int(xs.max())
        y0, y1 = int(ys.min()), int(ys.max())
        return [
            round(x0 / w, 6),
            round(y0 / h, 6),
            round((x1 - x0 + 1) / w, 6),
            round((y1 - y0 + 1) / h, 6),
        ]


__all__ = ["Sam2SegmentSlot"]
