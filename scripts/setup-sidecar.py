#!/usr/bin/env python3
"""Prism Studio sidecar bootstrap: deps, model weights, CUDA check.

Run with the sidecar interpreter, e.g.
    python scripts/setup-sidecar.py

Never touches torch / torchvision / ultralytics / cv2 / PIL.
"""
from __future__ import annotations

import importlib.util
import json
import os
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CONFIG = ROOT / "sidecar" / "models.json"
MIN_BYTES = 1_000_000
UA = "PrismStudio-Setup/1.0 (+https://localhost)"
TIMEOUT = 60
PROGRESS_STEP = 10 * 1024 * 1024

# import name -> pip requirement
RUNTIME_DEPS = {
    "fastapi": "fastapi",
    "uvicorn": "uvicorn",
    "multipart": "python-multipart",
}


def log(msg: str) -> None:
    print(f"[setup] {msg}", flush=True)


def importable(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def ensure_deps() -> list[str]:
    missing = [pkg for mod, pkg in RUNTIME_DEPS.items() if not importable(mod)]
    if not missing:
        log("runtime deps present: fastapi, uvicorn, multipart")
        return []
    log(f"installing missing deps: {', '.join(missing)}")
    cmd = [sys.executable, "-m", "pip", "install",
           "--upgrade-strategy", "only-if-needed", *missing]
    import subprocess
    subprocess.run(cmd, check=True)
    still = [m for m in RUNTIME_DEPS if not importable(m)]
    if still:
        raise RuntimeError(f"deps still missing after install: {still}")
    return missing


def resolve_models_dir(cfg: dict) -> Path:
    raw = os.environ.get(cfg["modelsDirEnv"])
    if raw:
        base = Path(raw)
    elif os.environ.get("LOCALAPPDATA"):
        base = Path(os.environ["LOCALAPPDATA"]) / cfg["defaultModelsDirName"]
    else:
        base = Path.home() / ".prism_studio_models"
    base.mkdir(parents=True, exist_ok=True)
    return base


def valid(path: Path) -> bool:
    try:
        return path.is_file() and path.stat().st_size > MIN_BYTES
    except OSError:
        return False


def download(url: str, dest: Path) -> int:
    """Stream url -> dest (a .part file). Returns bytes written."""
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    written = 0
    next_log = PROGRESS_STEP
    with urllib.request.urlopen(req, timeout=TIMEOUT) as resp, open(dest, "wb") as fh:
        while True:
            chunk = resp.read(1024 * 256)
            if not chunk:
                break
            fh.write(chunk)
            written += len(chunk)
            if written >= next_log:
                log(f"  {dest.name}: {written / 1048576:.0f} MB")
                next_log += PROGRESS_STEP
    return written


def fetch_weight(filename: str, urls: list[str], models_dir: Path) -> str:
    """Returns 'ok' | 'cached' | 'failed'."""
    final = models_dir / filename
    if valid(final):
        log(f"{filename}: present ({final.stat().st_size / 1048576:.1f} MB)")
        return "cached"
    part = models_dir / (filename + ".part")
    for attempt, url in enumerate(urls, 1):
        log(f"{filename}: downloading ({attempt}/{len(urls)}) {url}")
        try:
            size = download(url, part)
            if size <= MIN_BYTES:
                raise RuntimeError(f"file too small ({size} bytes)")
            os.replace(part, final)  # atomic publish
            log(f"{filename}: done ({size / 1048576:.1f} MB)")
            return "ok"
        except (urllib.error.URLError, OSError, RuntimeError) as exc:
            log(f"{filename}: attempt failed -> {exc}")
            part.unlink(missing_ok=True)
            time.sleep(2)
    log(f"{filename}: FAILED (all {len(urls)} url(s))")
    return "failed"


def check_cuda() -> dict:
    import torch

    ok = bool(torch.cuda.is_available())
    info = {
        "torch": torch.__version__,
        "cuda_available": ok,
        "gpu": torch.cuda.get_device_name(0) if ok else None,
    }
    if not ok:
        raise RuntimeError(f"CUDA unavailable (torch {info['torch']})")
    log(f"CUDA ok: {info['gpu']} / torch {info['torch']}")
    return info


def main() -> int:
    cfg = json.loads(CONFIG.read_text(encoding="utf-8"))
    log(f"python: {sys.executable}")
    if not importable("torch"):
        log("WARNING: torch not importable in this interpreter")
    else:
        import torch
        if not torch.cuda.is_available():
            log("WARNING: CUDA unavailable before starting; weights will still be fetched")

    installed = ensure_deps()
    models_dir = resolve_models_dir(cfg)
    log(f"models dir: {models_dir}")

    weights: dict[str, str] = {}
    for slot, scfg in cfg.get("slots", {}).items():
        filename, urls = scfg.get("filename"), scfg.get("urls")
        if not filename or not urls:
            continue
        weights[slot] = fetch_weight(filename, urls, models_dir)

    failed = [s for s, st in weights.items() if st == "failed"]
    cuda = None
    cuda_error = None
    try:
        cuda = check_cuda()
    except Exception as exc:  # noqa: BLE001 - reported in summary
        cuda_error = str(exc)
        log(f"ERROR: {cuda_error}")

    summary = {
        "ready": not failed and cuda is not None,
        "python": sys.executable,
        "models_dir": str(models_dir),
        "installed_deps": installed,
        "weights": weights,
        "failed_weights": failed,
        "cuda": cuda,
        "cuda_error": cuda_error,
    }
    print(json.dumps(summary, indent=2, ensure_ascii=False))
    return 0 if summary["ready"] else 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:  # noqa: BLE001
        log(f"FATAL: {exc}")
        sys.exit(1)
