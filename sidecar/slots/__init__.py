# -*- coding: utf-8 -*-
"""Prism Studio sidecar · 4 个模型插槽统一导出。"""

from __future__ import annotations

from .segment_sam2 import Sam2SegmentSlot
from .inpaint_lama import LamaInpaintSlot
from .skin_retouch import SkinRetouchSlot
from .super_res import SuperResSlot, SRVGGNetCompact
from .sensevoice_stt import SenseVoiceSttSlot
from .cleanup_scan import CleanupScanSlot

__all__ = [
    "Sam2SegmentSlot",
    "LamaInpaintSlot",
    "SkinRetouchSlot",
    "SuperResSlot",
    "SRVGGNetCompact",
    "SenseVoiceSttSlot",
    "CleanupScanSlot",
]
