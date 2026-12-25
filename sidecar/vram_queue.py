# -*- coding: utf-8 -*-
"""
Prism Studio sidecar · 显存串行队列 (VRAM serialization queue)

设计目标（RTX 5060 8GB 防爆显存硬红线）：
  * 单一 ``asyncio.Lock`` 串行化 **全部** GPU 推理；
  * ``segment``（SAM 2 tiny）常驻；``inpaint``(LaMa) 与 ``super_res``(Real-ESRGAN)
    为互斥重模型，切槽时强制卸载另一方并 ``gc.collect() + torch.cuda.empty_cache()``；
  * ``skin_retouch`` 为纯 CPU 轻算子，但仍走同一把锁以保证调度可观测；
  * 任何一次推理结束（含异常）都在 ``finally:`` 中强制释放显存缓存。
"""

from __future__ import annotations

import asyncio
import gc
import json
import os
import threading
from pathlib import Path
from typing import Any, Callable, Dict, Optional

import torch

SIDECAR_DIR = Path(__file__).resolve().parent
MODELS_CONFIG_PATH = SIDECAR_DIR / "models.json"

#: 互斥重模型插槽（同一时刻只允许其中一个载入显存）
HEAVY_SLOTS = ("inpaint", "super_res")

#: 常驻轻模型插槽
RESIDENT_SLOTS = ("segment",)


# ---------------------------------------------------------------------------
# 配置 / 路径工具
# ---------------------------------------------------------------------------
def load_models_config(config_path: Optional[Path] = None) -> Dict[str, Any]:
    """读取 ``sidecar/models.json``（UTF-8）。"""
    path = Path(config_path) if config_path else MODELS_CONFIG_PATH
    with open(path, "r", encoding="utf-8") as fh:
        return json.load(fh)


def resolve_models_dir(config: Optional[Dict[str, Any]] = None) -> Path:
    """解析纯英文权重目录：``PRISM_MODELS_DIR`` > ``%LOCALAPPDATA%/PrismStudioModels``。

    绝不返回含中文的工程路径，避免 Windows 本地库中文路径读取失败。
    """
    cfg = config if config is not None else load_models_config()
    env_key = cfg.get("modelsDirEnv") or "PRISM_MODELS_DIR"
    override = os.environ.get(env_key, "").strip()
    if override:
        return Path(override).expanduser()

    default_name = cfg.get("defaultModelsDirName") or "PrismStudioModels"
    local_app_data = os.environ.get("LOCALAPPDATA", "").strip()
    if local_app_data:
        return Path(local_app_data) / default_name

    # 极端兜底：仍然保持纯英文目录
    return Path.home() / "AppData" / "Local" / default_name


def _release_vram() -> None:
    """强制回收 Python 引用并归还 CUDA 缓存。"""
    gc.collect()
    try:
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:  # pragma: no cover - 驱动异常时静默降级
        pass


def _safe_unload(slot: Any) -> None:
    try:
        if slot is not None and hasattr(slot, "unload"):
            slot.unload()
    except Exception:  # pragma: no cover - 卸载失败不应中断推理链
        pass


def vram_snapshot_mb() -> Dict[str, Optional[float]]:
    """返回 ``allocated / reserved`` 显存（MB）；无 CUDA 时为 ``None``。"""
    if not torch.cuda.is_available():
        return {"vram_allocated_mb": None, "vram_reserved_mb": None}
    try:
        return {
            "vram_allocated_mb": round(torch.cuda.memory_allocated() / (1024 ** 2), 2),
            "vram_reserved_mb": round(torch.cuda.memory_reserved() / (1024 ** 2), 2),
        }
    except Exception:  # pragma: no cover
        return {"vram_allocated_mb": None, "vram_reserved_mb": None}


# ---------------------------------------------------------------------------
# 队列管理器
# ---------------------------------------------------------------------------
class VramQueueManager:
    """串行 GPU 推理调度器。

    插槽实例由外部（``server.py``）注入，``VramQueueManager`` 只负责
    「加锁 → 互斥切换 → 执行 → 强制回收」这条铁律。
    """

    def __init__(
        self,
        slots: Optional[Dict[str, Any]] = None,
        config: Optional[Dict[str, Any]] = None,
    ) -> None:
        self._lock: Optional[asyncio.Lock] = None
        self._lock_loop: Any = None
        # 跨线程 / 跨事件循环的兜底串行闸门（asyncio.Lock 只在同一 loop 内有效）
        self._gate = threading.Lock()
        self._slots: Dict[str, Any] = dict(slots or {})
        self._config: Dict[str, Any] = config if config is not None else load_models_config()
        self._warmed_up = False
        self._busy_slot: Optional[str] = None

    # -- 锁 ---------------------------------------------------------------
    def _lock_for_current_loop(self) -> asyncio.Lock:
        """返回绑定到当前运行事件循环的单一 ``asyncio.Lock``。

        ``--check`` 每次调用 ``asyncio.run`` 都会新建 loop，因此这里在 loop 变化时
        重建锁实例，避免 ``is bound to a different event loop`` 报错；
        跨 loop 的互斥由 ``self._gate`` 兜底。
        """
        try:
            loop: Any = asyncio.get_running_loop()
        except RuntimeError:
            loop = None
        if self._lock is None or self._lock_loop is not loop:
            self._lock = asyncio.Lock()
            self._lock_loop = loop
        return self._lock

    # -- 插槽注册 ---------------------------------------------------------
    def register(self, name: str, slot: Any) -> None:
        self._slots[name] = slot

    def get_slot(self, name: str) -> Any:
        if name not in self._slots:
            raise KeyError(f"unknown slot: {name}")
        return self._slots[name]

    @property
    def warmed_up(self) -> bool:
        return self._warmed_up

    def mark_warmed_up(self, value: bool = True) -> None:
        self._warmed_up = bool(value)

    # -- 互斥切换 ---------------------------------------------------------
    def _evict_conflicting(self, slot_name: str) -> None:
        """载入重模型前卸载与之互斥的另一重模型。"""
        if slot_name not in HEAVY_SLOTS:
            return
        for other in HEAVY_SLOTS:
            if other == slot_name:
                continue
            other_slot = self._slots.get(other)
            if other_slot is None:
                continue
            if getattr(other_slot, "is_loaded", False):
                _safe_unload(other_slot)
                _release_vram()

    def ensure_slot_loaded(self, slot_name: str) -> Any:
        slot = self.get_slot(slot_name)
        self._evict_conflicting(slot_name)
        if not getattr(slot, "is_loaded", False):
            slot.load()
            if slot_name in HEAVY_SLOTS:
                _release_vram()
        return slot

    # -- 异步入口 ---------------------------------------------------------
    async def run_serialized(self, slot_name: str, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """串行执行一次推理：加锁 → 互斥切换 → 线程内临界区 → ``finally`` 回收。

        ``self._gate`` 的获取与释放整体放在工作线程的 ``with`` 语句内，
        因此即使等待中的协程被取消，也绝不会出现「已 acquire 却永不 release」
        的死锁；``self._busy_slot`` 与显存回收仍在 ``finally:`` 中无条件执行。
        """
        async with self._lock_for_current_loop():
            self._busy_slot = slot_name
            try:
                def _critical() -> Any:
                    with self._gate:
                        slot = self.ensure_slot_loaded(slot_name)
                        target = fn if fn is not None else slot
                        return target(*args, **kwargs)

                return await asyncio.to_thread(_critical)
            finally:
                self._busy_slot = None
                _release_vram()

    async def warmup(self, slot_name: str = "segment") -> Dict[str, Any]:
        """预热常驻轻模型（默认 SAM 2），返回耗时信息。"""
        import time

        t0 = time.perf_counter()
        slot = self._slots.get(slot_name)
        async with self._lock_for_current_loop():
            self._busy_slot = slot_name
            try:
                def _critical() -> None:
                    with self._gate:
                        if slot is None:
                            return
                        if not getattr(slot, "is_loaded", False):
                            slot.load()
                        warm = getattr(slot, "warmup", None)
                        if callable(warm):
                            warm()

                await asyncio.to_thread(_critical)
            finally:
                self._busy_slot = None
                _release_vram()
        self._warmed_up = True
        return {
            "ok": True,
            "warmed_slot": slot_name,
            "elapsed_ms": int(round((time.perf_counter() - t0) * 1000)),
        }

    # -- 同步入口（``--check`` 使用，仍走同一把锁语义） ----------------------
    def run_serialized_sync(self, slot_name: str, fn: Callable[..., Any], *args: Any, **kwargs: Any) -> Any:
        """同步串行入口。

        * 当前线程没有运行中的事件循环：直接 ``asyncio.run`` 驱动同一把 ``asyncio.Lock``；
        * 当前线程已有运行中的事件循环：在独立线程里 ``asyncio.run``，避免阻塞/死锁，
          跨 loop 的互斥由 ``self._gate`` 保证。

        无论哪条路径都严格经过 ``run_serialized``，因此必然执行
        ``finally: gc.collect(); torch.cuda.empty_cache()``。
        """
        try:
            asyncio.get_running_loop()
            in_loop = True
        except RuntimeError:
            in_loop = False

        if not in_loop:
            return asyncio.run(self.run_serialized(slot_name, fn, *args, **kwargs))

        box: Dict[str, Any] = {}

        def _worker() -> None:
            try:
                box["result"] = asyncio.run(self.run_serialized(slot_name, fn, *args, **kwargs))
            except BaseException as exc:  # noqa: BLE001
                box["error"] = exc

        th = threading.Thread(target=_worker, daemon=True)
        th.start()
        th.join()
        if "error" in box:
            raise box["error"]
        return box.get("result")

    # -- 健康信息 ---------------------------------------------------------
    def get_health_info(self) -> Dict[str, Any]:
        cuda = bool(torch.cuda.is_available())
        gpu_name: Optional[str] = None
        vram_total_mb: Optional[float] = None
        if cuda:
            try:
                gpu_name = torch.cuda.get_device_name(0)
                vram_total_mb = round(
                    torch.cuda.get_device_properties(0).total_memory / (1024 ** 2), 2
                )
            except Exception:  # pragma: no cover
                gpu_name = None
                vram_total_mb = None

        snap = vram_snapshot_mb()

        def loaded(name: str) -> bool:
            slot = self._slots.get(name)
            return bool(getattr(slot, "is_loaded", False)) if slot is not None else False

        def available(name: str) -> bool:
            slot = self._slots.get(name)
            if slot is None:
                return False
            wp = getattr(slot, "weight_path", None)
            if wp is not None:
                return Path(wp).is_file()
            return True

        optional_slots: Dict[str, Any] = {}
        opt_cfg = self._config.get("optional_slots") or {}
        for key, meta in opt_cfg.items():
            if isinstance(meta, dict):
                optional_slots[key] = {
                    "engine": meta.get("engine"),
                    "enabled": bool(meta.get("enabled", False)),
                    "filename": meta.get("filename"),
                    "loaded": loaded(key),
                }

        # ProPainter 也镜像在 inpaint.alternate_slot 中，保持两处一致
        if "propainter" not in optional_slots:
            alt = ((self._config.get("slots") or {}).get("inpaint") or {}).get("alternate_slot")
            if isinstance(alt, dict):
                optional_slots["propainter"] = {
                    "engine": alt.get("engine"),
                    "enabled": bool(alt.get("enabled", False)),
                    "filename": alt.get("filename"),
                    "loaded": loaded("propainter"),
                }

        return {
            "ok": True,
            "cuda": cuda,
            "gpu_name": gpu_name,
            "vram_total_mb": vram_total_mb,
            "vram_allocated_mb": snap.get("vram_allocated_mb"),
            "vram_reserved_mb": snap.get("vram_reserved_mb"),
            "busy_slot": self._busy_slot,
            "slots": {
                "scan": available("scan"),
                "segment": available("segment"),
                "inpaint": available("inpaint"),
                # watermark 与 inpaint 共用 LaMa 权重
                "watermark": available("inpaint"),
                "skin_retouch": available("skin_retouch"),
                "super_res": available("super_res"),
            },
            "loaded_slots": {
                "scan": loaded("scan"),
                "segment": loaded("segment"),
                "inpaint": loaded("inpaint"),
                "watermark": loaded("inpaint"),
                "skin_retouch": loaded("skin_retouch"),
                "super_res": loaded("super_res"),
            },
            "optional_slots": optional_slots,
            "warmed_up": self._warmed_up,
        }


__all__ = [
    "SIDECAR_DIR",
    "MODELS_CONFIG_PATH",
    "HEAVY_SLOTS",
    "RESIDENT_SLOTS",
    "VramQueueManager",
    "load_models_config",
    "resolve_models_dir",
    "vram_snapshot_mb",
]
