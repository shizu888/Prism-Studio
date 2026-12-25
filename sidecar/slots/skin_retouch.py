# -*- coding: utf-8 -*-
"""Prism Studio sidecar · 避五官磨皮插槽（高低频分离 + 五官保护）。

纯 CPU / numpy / OpenCV 实现，不占用 GPU 显存，但仍经由 ``VramQueueManager``
统一串行调度，保证算子顺序可观测。
"""

from __future__ import annotations

import gc
from pathlib import Path
from typing import List, Optional, Tuple

import cv2
import numpy as np


def _clamp01(v: float) -> float:
    return float(min(100.0, max(0.0, v)))


class SkinRetouchSlot:
    """高低频分离磨皮。

    * 低频底图：保边 ``cv2.bilateralFilter``（半径 / sigma 随 ``strength`` 与图像尺寸缩放）；
    * 高频细节：``orig - GaussianBlur(orig)``；
    * 重组：``smoothed_low + detail * (texture_preserve / 100)``；
    * 仅在皮肤权重图内按 ``strength / 100`` 与原图混合；
    * 眼 / 眉 / 唇 / 鼻孔等强边缘、暗部、饱和唇色区域被保护，不参与磨皮。
    """

    engine = "face_freq_retouch"

    def __init__(self, weight_path: Optional[Path] = None, device: str = "cpu") -> None:
        self.weight_path = Path(weight_path) if weight_path else None
        self.device = device
        self._loaded = False

    # -- 生命周期（轻量，无权重） -------------------------------------------
    @property
    def is_loaded(self) -> bool:
        return self._loaded

    def load(self) -> None:
        self._loaded = True

    def unload(self) -> None:
        self._loaded = False
        gc.collect()

    def warmup(self) -> None:  # pragma: no cover - 无 GPU 资源需要预热
        self._loaded = True

    # -- 主入口 -----------------------------------------------------------
    def retouch(
        self,
        image_rgba: np.ndarray,
        mask_gray: Optional[np.ndarray] = None,
        texture_preserve: float = 55.0,
        strength: float = 70.0,
    ) -> Tuple[np.ndarray, Optional[List[float]]]:
        texture_preserve = _clamp01(texture_preserve)
        strength = _clamp01(strength)

        img = np.asarray(image_rgba)
        if img.ndim == 2:
            img = cv2.cvtColor(img, cv2.COLOR_GRAY2RGBA)
        elif img.shape[2] == 3:
            img = np.dstack([img, np.full(img.shape[:2], 255, dtype=np.uint8)])
        img = np.ascontiguousarray(img.astype(np.uint8))
        h, w = img.shape[:2]

        rgb = np.ascontiguousarray(img[:, :, :3])
        alpha = img[:, :, 3].copy()

        auto_bbox: Optional[List[float]] = None
        if mask_gray is not None:
            weight = self._mask_to_weight(mask_gray, h, w)
        else:
            weight, auto_bbox = self._auto_skin_weight(rgb)

        out_rgb = self._frequency_separation(rgb, weight, texture_preserve, strength)
        out_rgb = np.clip(out_rgb + 0.5, 0, 255).astype(np.uint8)
        return np.ascontiguousarray(np.dstack([out_rgb, alpha])), auto_bbox

    # -- 权重图 -----------------------------------------------------------
    @staticmethod
    def _mask_to_weight(mask_gray: np.ndarray, h: int, w: int) -> np.ndarray:
        m = np.asarray(mask_gray)
        if m.ndim == 3:
            m = m[:, :, 0] if m.shape[2] == 1 else cv2.cvtColor(m[:, :, :3], cv2.COLOR_RGB2GRAY)
        if m.shape != (h, w):
            m = cv2.resize(m.astype(np.uint8), (w, h), interpolation=cv2.INTER_LINEAR)
        m = np.nan_to_num(m.astype(np.float32), nan=0.0)
        m = np.clip(m / 255.0, 0.0, 1.0)
        sigma = max(1.0, min(h, w) / 180.0)
        m = cv2.GaussianBlur(m, (0, 0), sigmaX=sigma)
        return np.clip(m, 0.0, 1.0)

    def _auto_skin_weight(self, rgb: np.ndarray) -> Tuple[np.ndarray, Optional[List[float]]]:
        h, w = rgb.shape[:2]

        ycrcb = cv2.cvtColor(rgb, cv2.COLOR_RGB2YCrCb)
        y_ch, cr, cb = cv2.split(ycrcb)
        hsv = cv2.cvtColor(rgb, cv2.COLOR_RGB2HSV)
        h_ch, s_ch, v_ch = cv2.split(hsv)

        base = (
            (cr >= 133) & (cr <= 173) & (cb >= 77) & (cb <= 127) & (y_ch >= 40)
        )
        base |= ((h_ch <= 25) | (h_ch >= 160)) & (s_ch >= 15) & (s_ch <= 200) & (v_ch >= 40)
        skin = base.astype(np.float32)

        # 自适应：围绕候选像素的 Cr/Cb 中位数放宽范围
        if int(skin.sum()) > 64:
            sel = skin > 0.5
            cr_med = float(np.median(cr[sel]))
            cb_med = float(np.median(cb[sel]))
            cr_std = float(np.std(cr[sel])) + 1e-3
            cb_std = float(np.std(cb[sel])) + 1e-3
            adaptive = (
                (np.abs(cr.astype(np.float32) - cr_med) <= 2.6 * cr_std)
                & (np.abs(cb.astype(np.float32) - cb_med) <= 2.6 * cb_std)
                & (y_ch >= 35)
            )
            skin = np.maximum(skin, adaptive.astype(np.float32))

        # 若检测到正脸，把皮肤范围收敛到脸 + 适度扩展的颈部/下颌
        face_rect = self._detect_face(rgb)
        if face_rect is not None:
            fx, fy, fw, fh = face_rect
            region = np.zeros((h, w), dtype=np.float32)
            x0 = int(max(0, fx - fw * 0.35))
            x1 = int(min(w, fx + fw * 1.35))
            y0 = int(max(0, fy - fh * 0.15))
            y1 = int(min(h, fy + fh * 1.60))
            region[y0:y1, x0:x1] = 1.0
            # 未检出皮肤时退化到整脸区域，保证有可磨皮面积
            skin = skin * region
            if float(skin.sum()) < 0.02 * h * w:
                skin = region.copy()
        else:
            # 无正脸：退化为整幅皮肤色域蒙版（仍受五官保护约束）
            if float(skin.sum()) < 0.01 * h * w:
                skin = np.ones((h, w), dtype=np.float32)

        skin = self._protect_features(rgb, skin, y_ch, cr, cb, v_ch)

        # 形态学平滑 + 高斯羽化
        k = max(3, int(min(h, w) / 90) | 1)
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
        skin = cv2.morphologyEx(skin, cv2.MORPH_CLOSE, kernel)
        skin = cv2.morphologyEx(skin, cv2.MORPH_OPEN, kernel)
        skin = cv2.GaussianBlur(skin, (0, 0), sigmaX=max(1.5, min(h, w) / 120.0))
        weight = np.clip(skin, 0.0, 1.0)

        bbox = self._tight_bbox(weight)
        return weight, bbox

    @staticmethod
    def _detect_face(rgb: np.ndarray) -> Optional[Tuple[int, int, int, int]]:
        data = getattr(getattr(cv2, "data", None), "haarcascades", None)
        if not data:
            return None
        cascade_path = str(Path(data) / "haarcascade_frontalface_default.xml")
        if not Path(cascade_path).exists():
            return None
        try:
            cascade = cv2.CascadeClassifier(cascade_path)
            if cascade.empty():
                return None
            gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
            faces = cascade.detectMultiScale(
                gray,
                scaleFactor=1.15,
                minNeighbors=5,
                minSize=(max(24, rgb.shape[1] // 16), max(24, rgb.shape[0] // 16)),
            )
            if faces is None or len(faces) == 0:
                return None
            fx, fy, fw, fh = max(faces, key=lambda f: int(f[2]) * int(f[3]))
            return int(fx), int(fy), int(fw), int(fh)
        except Exception:  # pragma: no cover - cascade 不可用时静默降级
            return None

    @staticmethod
    def _protect_features(
        rgb: np.ndarray,
        skin: np.ndarray,
        y_ch: np.ndarray,
        cr: np.ndarray,
        cb: np.ndarray,
        v_ch: np.ndarray,
    ) -> np.ndarray:
        """抑制眼 / 眉 / 唇 / 鼻孔等不应被磨皮的区域。"""
        h, w = skin.shape[:2]
        gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY).astype(np.float32)

        # 1) 强边缘（Sobel）
        gx = cv2.Sobel(gray, cv2.CV_32F, 1, 0, ksize=3)
        gy = cv2.Sobel(gray, cv2.CV_32F, 0, 1, ksize=3)
        mag = cv2.magnitude(gx, gy)
        thr = max(float(np.percentile(mag, 92)), 30.0)
        edges = (mag > thr).astype(np.float32)

        # 2) 暗部（眼窝 / 眉毛 / 鼻孔）
        sel = skin > 0.5
        v_med = float(np.median(v_ch[sel])) if int(sel.sum()) > 64 else float(np.median(v_ch))
        dark = (v_ch.astype(np.float32) < v_med * 0.66).astype(np.float32)

        # 3) 饱和唇色（Cr 显著偏高且偏红）
        cr_med = float(np.median(cr[sel])) if int(sel.sum()) > 64 else float(np.median(cr))
        cb_med = float(np.median(cb[sel])) if int(sel.sum()) > 64 else float(np.median(cb))
        lips = (
            (cr.astype(np.float32) > cr_med + 10.0)
            & (cb.astype(np.float32) < cb_med - 4.0)
        ).astype(np.float32)

        protect = np.maximum(np.maximum(edges, dark), lips)
        k = max(3, int(min(h, w) / 120) | 1)
        kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (k, k))
        protect = cv2.dilate(protect, kernel, iterations=1)
        protect = cv2.GaussianBlur(protect, (0, 0), sigmaX=max(1.2, min(h, w) / 150.0))
        protect = np.clip(protect * 1.25, 0.0, 1.0)

        return np.clip(skin * (1.0 - protect), 0.0, 1.0)

    @staticmethod
    def _tight_bbox(weight: np.ndarray) -> Optional[List[float]]:
        ys, xs = np.where(weight > 0.35)
        if xs.size == 0 or ys.size == 0:
            return None
        h, w = weight.shape[:2]
        x0, x1 = int(xs.min()), int(xs.max())
        y0, y1 = int(ys.min()), int(ys.max())
        return [
            round(x0 / w, 6),
            round(y0 / h, 6),
            round((x1 - x0 + 1) / w, 6),
            round((y1 - y0 + 1) / h, 6),
        ]

    # -- 高低频分离 -------------------------------------------------------
    @staticmethod
    def _frequency_separation(
        rgb: np.ndarray,
        weight: np.ndarray,
        texture_preserve: float,
        strength: float,
    ) -> np.ndarray:
        h, w = rgb.shape[:2]
        orig = rgb.astype(np.float32)
        s = strength / 100.0
        t = texture_preserve / 100.0

        short = float(min(h, w))
        radius = int(round(max(3.0, min(15.0, (short / 100.0) * (0.45 + s)))))
        if radius % 2 == 0:
            radius += 1
        sigma_color = 18.0 + 62.0 * s
        sigma_space = max(2.0, radius * 1.5)

        try:
            low = cv2.bilateralFilter(orig, radius, sigma_color, sigma_space)
        except Exception:  # pragma: no cover - 极端尺寸降级
            low = cv2.GaussianBlur(orig, (0, 0), sigmaX=max(1.5, radius / 2.0))

        detail = orig - cv2.GaussianBlur(orig, (0, 0), sigmaX=max(0.8, radius / 3.0))
        recombined = low + detail * t

        blend = (weight * s)[..., None]
        blended = orig * (1.0 - blend) + recombined * blend
        return np.clip(blended, 0.0, 255.0)


__all__ = ["SkinRetouchSlot"]
