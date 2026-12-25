# -*- coding: utf-8 -*-
"""Prism Studio sidecar · 轻量清理识别插槽（YOLO11n-seg，CPU 常驻，不占显存）。

导入后在后台静默识别画面中的主要区块（人、动物、车辆、物品等），
返回归一化 bbox 与多边形轮廓；模型可把跨多个区块的目标合并成一个蒙版，
随后只对合并后的 ROI 裁剪推理重模型。
"""

from __future__ import annotations

import gc
from pathlib import Path
from typing import Any, Dict, List, Optional

import cv2
import numpy as np
import torch


class CleanupScanSlot:
    engine = "yolo11n_seg"

    def __init__(self, weight_path: Path, device: str = "cpu") -> None:
        self.weight_path = Path(weight_path)
        self.device = device or "cpu"
        self._model: Any = None

    @property
    def is_loaded(self) -> bool:
        return self._model is not None

    def load(self) -> None:
        if self._model is not None:
            return
        if not self.weight_path.exists():
            raise FileNotFoundError(f"清理识别权重缺失: {self.weight_path}")
        from ultralytics import YOLO

        model = YOLO(str(self.weight_path))
        try:
            model.to(self.device)
        except Exception:  # pragma: no cover
            pass
        self._model = model

    def unload(self) -> None:
        if self._model is None:
            return
        self._model = None
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    def warmup(self) -> None:
        if self._model is None:
            self.load()
        dummy = np.zeros((256, 256, 3), dtype=np.uint8)
        try:
            self._model.predict(source=dummy, verbose=False, device=self.device)
        except Exception:  # pragma: no cover
            pass

    def scan(self, image_rgb: np.ndarray, conf: float = 0.25) -> Dict[str, Any]:
        if self._model is None:
            self.load()

        img = np.asarray(image_rgb)
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGB)
        elif img.shape[2] == 4:
            img = cv2.cvtColor(img, cv2.COLOR_RGBA2RGB)
        img = np.ascontiguousarray(img.astype(np.uint8))
        h, w = img.shape[:2]

        blocks: List[Dict[str, Any]] = []
        try:
            results = self._model.predict(
                source=img,
                conf=float(conf),
                verbose=False,
                device=self.device,
            )
            if not results:
                return {"width": w, "height": h, "blocks": blocks}
            res = results[0]
            names = getattr(res, "names", {}) or {}
            boxes = getattr(res, "boxes", None)
            masks = getattr(res, "masks", None)
            if boxes is None or masks is None:
                return {"width": w, "height": h, "blocks": blocks}

            xyxy = boxes.xyxy.detach().float().cpu().numpy()
            cls = boxes.cls.detach().float().cpu().numpy().astype(int)
            confs = boxes.conf.detach().float().cpu().numpy()
            polys = getattr(masks, "xy", None) or []

            for i in range(min(len(xyxy), 48)):
                x0, y0, x1, y1 = [float(v) for v in xyxy[i][:4]]
                x0 = max(0.0, min(float(w), x0))
                x1 = max(0.0, min(float(w), x1))
                y0 = max(0.0, min(float(h), y0))
                y1 = max(0.0, min(float(h), y1))
                if x1 - x0 < 2 or y1 - y0 < 2:
                    continue

                poly_norm: List[List[float]] = []
                if i < len(polys):
                    contour = np.asarray(polys[i], dtype=np.float32).reshape(-1, 1, 2)
                    if contour.shape[0] >= 3:
                        eps = max(1.0, 0.002 * (w + h))
                        approx = cv2.approxPolyDP(contour, eps, True)
                        pts = approx.reshape(-1, 2)
                        if len(pts) > 72:
                            step = max(1, len(pts) // 72)
                            pts = pts[::step]
                        poly_norm = [
                            [round(float(px) / w, 5), round(float(py) / h, 5)]
                            for px, py in pts
                        ]

                label = names.get(int(cls[i]), str(int(cls[i]))) if isinstance(names, dict) else str(int(cls[i]))
                blocks.append(
                    {
                        "id": f"blk_{i}",
                        "label": str(label),
                        "score": round(float(confs[i]), 4),
                        "bbox": [
                            round(x0 / w, 5),
                            round(y0 / h, 5),
                            round((x1 - x0) / w, 5),
                            round((y1 - y0) / h, 5),
                        ],
                        "area": round(((x1 - x0) * (y1 - y0)) / float(w * h), 5),
                        "polygon": poly_norm,
                    }
                )
        except Exception:
            # 扫描失败不阻塞导入/修图
            return {"width": w, "height": h, "blocks": []}

        return {"width": w, "height": h, "blocks": blocks}


__all__ = ["CleanupScanSlot"]
