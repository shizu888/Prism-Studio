# -*- coding: utf-8 -*-
"""Prism Studio 本地 GPU 侧车服务（FastAPI · 仅监听 127.0.0.1）。

用法：
  正常启动： ``python sidecar/server.py --host 127.0.0.1 --port <port>``
  自检模式： ``python sidecar/server.py --check``
"""

import argparse
import asyncio
import hmac
import io
import json
import os
import socket
import sys
import time
import traceback
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SIDECAR_DIR = Path(__file__).resolve().parent
PROJECT_ROOT = SIDECAR_DIR.parent
for _p in (str(SIDECAR_DIR), str(PROJECT_ROOT)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

import numpy as np  # noqa: E402
from PIL import Image  # noqa: E402

from vram_queue import (  # noqa: E402
    VramQueueManager,
    load_models_config,
    resolve_models_dir,
    vram_snapshot_mb,
)
from slots import (  # noqa: E402
    CleanupScanSlot,
    LamaInpaintSlot,
    Sam2SegmentSlot,
    SenseVoiceSttSlot,
    SkinRetouchSlot,
    SuperResSlot,
)

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}


# ---------------------------------------------------------------------------
# 插槽工厂
# ---------------------------------------------------------------------------
def build_slots(cfg: Dict[str, Any], models_dir: Path) -> Dict[str, Any]:
    slots_cfg = cfg.get("slots") or {}

    seg_cfg = slots_cfg.get("segment") or {}
    inp_cfg = slots_cfg.get("inpaint") or {}
    skin_cfg = slots_cfg.get("skin_retouch") or {}
    sr_cfg = slots_cfg.get("super_res") or {}
    scan_cfg = slots_cfg.get("scan") or {}

    def weight(cfg_item: Dict[str, Any]) -> Optional[Path]:
        fn = cfg_item.get("filename")
        return (models_dir / str(fn)) if fn else None

    slots: Dict[str, Any] = {
        "scan": CleanupScanSlot(
            weight(scan_cfg) or (models_dir / "yolo11n-seg.pt"),
            device=str(scan_cfg.get("device") or "cpu"),
        ),
        "segment": Sam2SegmentSlot(weight(seg_cfg) or (models_dir / "sam2.1_t.pt")),
        "inpaint": LamaInpaintSlot(weight(inp_cfg) or (models_dir / "big-lama.pt")),
        "skin_retouch": SkinRetouchSlot(weight(skin_cfg)),
        "super_res": SuperResSlot(
            weight(sr_cfg) or (models_dir / "RealESRGAN_x4plus.pth"),
            tile=int(sr_cfg.get("tile", 384) or 384),
            tile_pad=int(sr_cfg.get("tile_pad", 32) if sr_cfg.get("tile_pad") is not None else 32),
            download_urls=sr_cfg.get("urls"),
        ),
    }
    # 轻算子立即就绪（无权重）
    slots["skin_retouch"].load()
    return slots


def build_manager() -> Tuple[VramQueueManager, Dict[str, Any], Path]:
    cfg = load_models_config()
    models_dir = resolve_models_dir(cfg)
    slots = build_slots(cfg, models_dir)
    manager = VramQueueManager(slots=slots, config=cfg)
    return manager, cfg, models_dir


# ---------------------------------------------------------------------------
# 图像编解码工具
# ---------------------------------------------------------------------------
def decode_rgba(raw: bytes) -> np.ndarray:
    with Image.open(io.BytesIO(raw)) as im:
        return np.ascontiguousarray(np.asarray(im.convert("RGBA"), dtype=np.uint8))


def decode_gray(raw: bytes) -> np.ndarray:
    with Image.open(io.BytesIO(raw)) as im:
        arr = np.asarray(im)
        if arr.ndim == 3:
            if arr.shape[2] == 4:
                alpha = arr[:, :, 3]
                rgb_luma = np.asarray(im.convert("RGB").convert("L"))
                # 前端 Canvas 导出的灰度蒙版 PNG 为 R=G=B=mask、A=255；
                # 若直接取 arr[:, :, 3] 会误得到全白 255 整图蒙版，导致 LaMa 失去全部上下文。
                if int(alpha.min()) < 250 and int(rgb_luma.min()) == int(rgb_luma.max()):
                    arr = alpha
                elif int(alpha.min()) < 250:
                    arr = np.round(
                        rgb_luma.astype(np.float32) * (alpha.astype(np.float32) / 255.0)
                    ).astype(np.uint8)
                else:
                    arr = rgb_luma
            else:
                arr = np.asarray(im.convert("L"))
        return np.ascontiguousarray(arr.astype(np.uint8))


def encode_png(arr: np.ndarray) -> bytes:
    """uint8 数组 → PNG 字节（``Image.fromarray`` 自动推断 L / RGB / RGBA 模式）。"""
    buf = io.BytesIO()
    a = np.ascontiguousarray(np.asarray(arr, dtype=np.uint8))
    if a.ndim == 3 and a.shape[2] == 1:
        a = a[:, :, 0]
    Image.fromarray(a).save(buf, format="PNG")
    return buf.getvalue()


def parse_points(points_json: str) -> List[Dict[str, Any]]:
    if not points_json:
        return []
    try:
        data = json.loads(points_json)
    except Exception:
        return []
    if isinstance(data, dict):
        data = [data]
    if not isinstance(data, list):
        return []
    out: List[Dict[str, Any]] = []
    for p in data:
        if not isinstance(p, dict):
            continue
        try:
            out.append(
                {
                    "x": float(p.get("x", 0.5)),
                    "y": float(p.get("y", 0.5)),
                    "label": int(p.get("label", 1)),
                }
            )
        except Exception:
            continue
    return out


def parse_bbox(bbox_json: Optional[str]) -> Optional[List[float]]:
    if not bbox_json:
        return None
    try:
        data = json.loads(bbox_json)
    except Exception:
        return None
    if not isinstance(data, (list, tuple)) or len(data) < 4:
        return None
    try:
        return [float(v) for v in list(data)[:4]]
    except Exception:
        return None


# ---------------------------------------------------------------------------
# FastAPI 应用
# ---------------------------------------------------------------------------
def create_app(manager: Optional[VramQueueManager] = None) -> Any:
    from fastapi import Depends, FastAPI, File, Form, HTTPException, Request, Response, UploadFile

    if manager is None:
        manager, _cfg, _models_dir = build_manager()

    app = FastAPI(title="Prism Studio Sidecar", version="1.0.0")
    app.state.manager = manager
    stt_slot = SenseVoiceSttSlot()
    app.state.stt_slot = stt_slot

    async def require_token(request: Request) -> None:
        """强制 Token 鉴权：``PRISM_SIDECAR_TOKEN`` 未设置时同样一律拒绝。

        绝不因为环境变量缺失而放行，避免任何本机进程越权调用 GPU 推理接口。
        （``--check`` 自检模式直接驱动 manager，不经过 HTTP，因此不受影响。）
        """
        expected = os.environ.get("PRISM_SIDECAR_TOKEN", "") or ""
        got = request.headers.get("X-Prism-Token", "") or ""
        if not expected or not hmac.compare_digest(
            got.encode("utf-8", "replace"), expected.encode("utf-8", "replace")
        ):
            raise HTTPException(status_code=401, detail="invalid or missing X-Prism-Token")

    @app.get("/health")
    async def health() -> Dict[str, Any]:
        info = dict(manager.get_health_info())
        slots_map = dict(info.get("slots") or {})
        slots_map["stt"] = stt_slot.is_available()
        info["slots"] = slots_map
        return info

    @app.post("/transcribe", dependencies=[Depends(require_token)])
    async def transcribe(audio: UploadFile = File(...)) -> Dict[str, Any]:
        if not stt_slot.is_available():
            raise HTTPException(
                status_code=503,
                detail="offline SenseVoice STT not available",
            )
        raw = await audio.read()
        try:
            # 独立 CPU 线程池推理，绝不抢占 GPU 显存串行锁
            return await asyncio.to_thread(stt_slot.transcribe_wav_bytes, raw)
        except Exception as exc:
            raise HTTPException(status_code=400, detail=f"transcribe failed: {exc}") from exc

    @app.post("/warmup", dependencies=[Depends(require_token)])
    async def warmup() -> Dict[str, Any]:
        return await manager.warmup("segment")

    @app.post("/scan", dependencies=[Depends(require_token)])
    async def scan(image: UploadFile = File(...)) -> Dict[str, Any]:
        t0 = time.perf_counter()
        rgba = decode_rgba(await image.read())
        rgb = np.ascontiguousarray(rgba[:, :, :3])
        cfg = manager._config or {}
        conf = float(((cfg.get("slots") or {}).get("scan") or {}).get("conf", 0.25) or 0.25)
        slot = manager.get_slot("scan")
        result = await manager.run_serialized("scan", slot.scan, rgb, conf)
        result["elapsedMs"] = int(round((time.perf_counter() - t0) * 1000))
        return result

    @app.post("/segment", dependencies=[Depends(require_token)])
    async def segment(
        image: UploadFile = File(...),
        points_json: str = Form("[]"),
        bbox_json: Optional[str] = Form(None),
    ) -> Response:
        t0 = time.perf_counter()
        rgb_rgba = decode_rgba(await image.read())
        rgb = np.ascontiguousarray(rgb_rgba[:, :, :3])
        points = parse_points(points_json)
        bbox = parse_bbox(bbox_json)

        slot = manager.get_slot("segment")
        mask, norm_bbox = await manager.run_serialized(
            "segment", slot.predict, rgb, points, bbox
        )
        elapsed = int(round((time.perf_counter() - t0) * 1000))
        return Response(
            content=encode_png(mask),
            media_type="image/png",
            headers={
                "X-Prism-Bbox": ",".join(f"{v:.6f}" for v in norm_bbox),
                "X-Prism-Elapsed-Ms": str(elapsed),
            },
        )

    @app.post("/inpaint", dependencies=[Depends(require_token)])
    async def inpaint(image: UploadFile = File(...), mask: UploadFile = File(...)) -> Response:
        t0 = time.perf_counter()
        rgba = decode_rgba(await image.read())
        m = decode_gray(await mask.read())
        slot = manager.get_slot("inpaint")
        out = await manager.run_serialized("inpaint", slot.inpaint, rgba, m, 6)
        elapsed = int(round((time.perf_counter() - t0) * 1000))
        return Response(
            content=encode_png(out),
            media_type="image/png",
            headers={"X-Prism-Elapsed-Ms": str(elapsed)},
        )

    @app.post("/watermark", dependencies=[Depends(require_token)])
    async def watermark(image: UploadFile = File(...), mask: UploadFile = File(...)) -> Response:
        t0 = time.perf_counter()
        rgba = decode_rgba(await image.read())
        m = decode_gray(await mask.read())
        cfg = manager._config or {}
        dilate_px = int(((cfg.get("slots") or {}).get("inpaint") or {}).get("watermark_dilate_px", 3) or 3)
        slot = manager.get_slot("inpaint")
        out = await manager.run_serialized("inpaint", slot.inpaint, rgba, m, dilate_px)
        elapsed = int(round((time.perf_counter() - t0) * 1000))
        return Response(
            content=encode_png(out),
            media_type="image/png",
            headers={"X-Prism-Elapsed-Ms": str(elapsed)},
        )

    @app.post("/skin_retouch", dependencies=[Depends(require_token)])
    async def skin_retouch(
        image: UploadFile = File(...),
        mask: Optional[UploadFile] = File(None),
        texture_preserve: float = Form(55.0),
        strength: float = Form(70.0),
    ) -> Response:
        t0 = time.perf_counter()
        rgba = decode_rgba(await image.read())
        m = decode_gray(await mask.read()) if mask is not None else None
        slot = manager.get_slot("skin_retouch")
        out, auto_bbox = await manager.run_serialized(
            "skin_retouch", slot.retouch, rgba, m, float(texture_preserve), float(strength)
        )
        elapsed = int(round((time.perf_counter() - t0) * 1000))
        headers = {"X-Prism-Elapsed-Ms": str(elapsed)}
        if auto_bbox:
            headers["X-Prism-Auto-Mask-Bbox"] = ",".join(f"{v:.6f}" for v in auto_bbox)
        return Response(content=encode_png(out), media_type="image/png", headers=headers)

    @app.post("/super_res", dependencies=[Depends(require_token)])
    async def super_res(
        image: UploadFile = File(...),
        scale: int = Form(2),
        mask: Optional[UploadFile] = File(None),
    ) -> Response:
        t0 = time.perf_counter()
        rgba = decode_rgba(await image.read())
        m = decode_gray(await mask.read()) if mask is not None else None
        scale = 4 if int(scale) >= 4 else 2
        slot = manager.get_slot("super_res")
        out = await manager.run_serialized("super_res", slot.upscale, rgba, scale, m)
        elapsed = int(round((time.perf_counter() - t0) * 1000))
        out_h, out_w = out.shape[:2]
        return Response(
            content=encode_png(out),
            media_type="image/png",
            headers={
                "X-Prism-Out-Width": str(out_w),
                "X-Prism-Out-Height": str(out_h),
                "X-Prism-Elapsed-Ms": str(elapsed),
            },
        )

    return app


# ---------------------------------------------------------------------------
# 自检模式
# ---------------------------------------------------------------------------
def _emit(payload: Dict[str, Any]) -> None:
    print(json.dumps(payload, ensure_ascii=False), flush=True)


def _synthetic_image(size: int = 512) -> Tuple[np.ndarray, np.ndarray]:
    """生成 512×512 合成测试图（RGBA）与对应待修补蒙版。"""
    yy, xx = np.mgrid[0:size, 0:size].astype(np.float32)
    r = 150 + 60 * np.sin(xx / 37.0)
    g = 120 + 50 * np.cos(yy / 29.0)
    b = 110 + 40 * np.sin((xx + yy) / 53.0)
    rgb = np.dstack([r, g, b])
    # 一块高对比矩形，模拟可分割目标
    rgb[size // 4 : size // 2, size // 4 : size // 2] = (235.0, 90.0, 70.0)
    rng = np.random.default_rng(20250101)
    rgb = rgb + rng.normal(0.0, 4.0, rgb.shape).astype(np.float32)
    rgb = np.clip(rgb, 0, 255).astype(np.uint8)
    rgba = np.dstack([rgb, np.full((size, size), 255, dtype=np.uint8)])

    mask = np.zeros((size, size), dtype=np.uint8)
    mask[size // 2 + 40 : size // 2 + 120, size // 2 + 40 : size // 2 + 160] = 255
    return np.ascontiguousarray(rgba), mask


def _verify_array(name: str, arr: Any, expect_shape: Tuple[int, ...]) -> None:
    a = np.asarray(arr)
    if a.dtype != np.uint8:
        raise AssertionError(f"{name}: dtype 应为 uint8，实际 {a.dtype}")
    if tuple(a.shape) != tuple(expect_shape):
        raise AssertionError(f"{name}: shape 应为 {expect_shape}，实际 {a.shape}")
    if a.size == 0:
        raise AssertionError(f"{name}: 输出为空")
    if not np.isfinite(a.astype(np.float32)).all():
        raise AssertionError(f"{name}: 存在非有限像素")
    if int(a.max()) == 0:
        raise AssertionError(f"{name}: 输出全黑（无有效像素）")


def run_self_check() -> int:
    import torch

    steps: List[Dict[str, Any]] = []
    failures: List[str] = []

    def fail(msg: str) -> None:
        failures.append(msg)
        _emit({"event": "check_failed", "message": msg})

    try:
        cfg = load_models_config()
    except Exception as exc:
        _emit({"ok": False, "stage": "models.json", "error": str(exc)})
        return 1

    # 1) CUDA
    cuda_ok = bool(torch.cuda.is_available())
    gpu_name = torch.cuda.get_device_name(0) if cuda_ok else None
    if not cuda_ok:
        fail("torch.cuda.is_available() 为 False")
    _emit({"event": "cuda", "ok": cuda_ok, "gpu_name": gpu_name, "torch": torch.__version__})

    # 2) 配置与权重
    models_dir = resolve_models_dir(cfg)
    slots_cfg = cfg.get("slots") or {}
    required_cfg = ("segment", "inpaint", "skin_retouch", "super_res")
    for key in required_cfg:
        if key not in slots_cfg:
            fail(f"models.json 缺少插槽配置: {key}")

    if (slots_cfg.get("segment") or {}).get("engine") != "sam2":
        fail("segment 插槽 engine 应为 sam2")
    if (slots_cfg.get("inpaint") or {}).get("engine") != "lama":
        fail("inpaint 插槽 engine 应为 lama")
    if (slots_cfg.get("super_res") or {}).get("engine") not in (
        "realesrgan_x4plus_rrdb",
        "realesrgan_srvgg_x4v3",
    ):
        fail("super_res 插槽 engine 应为 realesrgan_x4plus_rrdb / realesrgan_srvgg_x4v3")

    propainter = (cfg.get("optional_slots") or {}).get("propainter")
    if not isinstance(propainter, dict):
        alt = (slots_cfg.get("inpaint") or {}).get("alternate_slot")
        propainter = alt if isinstance(alt, dict) else None
    if not isinstance(propainter, dict) or propainter.get("engine") != "propainter":
        fail("缺少 ProPainter 配置槽（optional_slots.propainter / inpaint.alternate_slot）")
    if not (slots_cfg.get("super_res") or {}).get("urls"):
        fail("super_res 缺少 Real-ESRGAN 权重下载 URL")

    weights_report: Dict[str, Any] = {}
    for key in ("segment", "inpaint", "super_res"):
        fn = (slots_cfg.get(key) or {}).get("filename")
        if not fn:
            fail(f"{key} 插槽缺少 filename")
            continue
        p = models_dir / str(fn)
        exists = p.exists()
        size = p.stat().st_size if exists else 0
        weights_report[key] = {"path": str(p), "exists": exists, "size_mb": round(size / (1024 ** 2), 2)}
        if not exists:
            fail(f"权重缺失: {p}")
        elif size < 1024 * 1024:
            fail(f"权重文件过小（疑似下载失败）: {p} ({size} bytes)")

    _emit({"event": "models", "models_dir": str(models_dir), "weights": weights_report})

    if failures:
        _emit({"ok": False, "stage": "precheck", "failures": failures})
        return 1

    # 3) 合成图跑通 4 个插槽
    try:
        manager, _cfg2, _dir2 = build_manager()
    except Exception as exc:
        _emit({"ok": False, "stage": "build_manager", "error": str(exc), "trace": traceback.format_exc()})
        return 1

    rgba, mask = _synthetic_image(512)
    h, w = rgba.shape[:2]

    def step(name: str, slot_name: str, fn: Any, *args: Any, expect: Tuple[int, ...], **kwargs: Any) -> Any:
        t0 = time.perf_counter()
        result = manager.run_serialized_sync(slot_name, fn, *args, **kwargs)
        elapsed = int(round((time.perf_counter() - t0) * 1000))
        snap = vram_snapshot_mb()
        payload = {
            "event": "step",
            "step": name,
            "slot": slot_name,
            "elapsed_ms": elapsed,
            "vram_allocated_mb": snap.get("vram_allocated_mb"),
            "vram_reserved_mb": snap.get("vram_reserved_mb"),
        }
        steps.append(payload)
        _emit(payload)
        arr = result[0] if isinstance(result, tuple) else result
        _verify_array(name, arr, expect)
        return result

    try:
        seg_slot = manager.get_slot("segment")
        # 指向合成图中高对比矩形（像素 128..256）的中心，确保有可分割前景
        seg = step(
            "segment",
            "segment",
            seg_slot.predict,
            np.ascontiguousarray(rgba[:, :, :3]),
            [{"x": 0.375, "y": 0.375, "label": 1}],
            None,
            expect=(h, w),
        )
        seg_bbox = seg[1] if isinstance(seg, tuple) else [0.0, 0.0, 0.0, 0.0]
        if len(seg_bbox) != 4:
            fail(f"segment bbox 长度非法: {seg_bbox}")
    except Exception as exc:
        fail(f"segment 失败: {exc}")
        _emit({"event": "trace", "step": "segment", "trace": traceback.format_exc()})

    try:
        inp_slot = manager.get_slot("inpaint")
        step("inpaint", "inpaint", inp_slot.inpaint, rgba, mask, 0, expect=(h, w, 4))
        step("watermark", "inpaint", inp_slot.inpaint, rgba, mask, 3, expect=(h, w, 4))
    except Exception as exc:
        fail(f"inpaint/watermark 失败: {exc}")
        _emit({"event": "trace", "step": "inpaint", "trace": traceback.format_exc()})

    try:
        skin_slot = manager.get_slot("skin_retouch")
        step(
            "skin_retouch",
            "skin_retouch",
            skin_slot.retouch,
            rgba,
            None,
            55.0,
            70.0,
            expect=(h, w, 4),
        )
    except Exception as exc:
        fail(f"skin_retouch 失败: {exc}")
        _emit({"event": "trace", "step": "skin_retouch", "trace": traceback.format_exc()})

    try:
        sr_slot = manager.get_slot("super_res")
        step("super_res", "super_res", sr_slot.upscale, rgba, 2, None, expect=(h * 2, w * 2, 4))
        # 互斥校验：super_res 载入后 LaMa 应已被卸载
        if getattr(manager.get_slot("inpaint"), "is_loaded", False):
            fail("互斥切换失败：super_res 载入后 inpaint 仍驻留显存")
    except Exception as exc:
        fail(f"super_res 失败: {exc}")
        _emit({"event": "trace", "step": "super_res", "trace": traceback.format_exc()})

    final_snap = vram_snapshot_mb()
    health = manager.get_health_info()
    ok = not failures
    _emit(
        {
            "ok": ok,
            "cuda": cuda_ok,
            "gpu_name": gpu_name,
            "models_dir": str(models_dir),
            "steps": steps,
            "post_vram_allocated_mb": final_snap.get("vram_allocated_mb"),
            "post_vram_reserved_mb": final_snap.get("vram_reserved_mb"),
            "slots": health.get("slots"),
            "optional_slots": health.get("optional_slots"),
            "failures": failures,
        }
    )
    return 0 if ok else 1


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------
def main(argv: Optional[List[str]] = None) -> int:
    parser = argparse.ArgumentParser(description="Prism Studio GPU sidecar")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8756)
    parser.add_argument("--check", action="store_true", help="运行端到端自检并退出")
    parser.add_argument("--log-level", default="warning")
    args = parser.parse_args(argv)

    if args.check:
        return run_self_check()

    import uvicorn

    host = args.host if args.host in LOOPBACK_HOSTS else "127.0.0.1"
    if host != args.host:
        print(
            json.dumps({"event": "warning", "message": f"host 已强制为 127.0.0.1（请求 {args.host}）"}),
            flush=True,
        )

    app = create_app()

    sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    sock.bind((host, int(args.port)))
    sock.listen(2048)
    bound_port = int(sock.getsockname()[1])

    print(json.dumps({"event": "listening", "port": bound_port}), flush=True)

    config = uvicorn.Config(app, host=host, port=bound_port, log_level=args.log_level, access_log=False)
    server = uvicorn.Server(config)
    try:
        server.run(sockets=[sock])
    except KeyboardInterrupt:  # pragma: no cover
        pass
    finally:
        try:
            sock.close()
        except Exception:  # pragma: no cover
            pass
    return 0


if __name__ == "__main__":
    sys.exit(main())
