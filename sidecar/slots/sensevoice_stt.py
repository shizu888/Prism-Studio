# -*- coding: utf-8 -*-
"""Prism Studio 本地离线语音识别插槽（复用本机 SenseVoice ONNX · CPU int8 · 0 VRAM）。

模型目录查找顺序：
  1. 环境变量 ``PRISM_SENSEVOICE_DIR``
  2. ``~/.dsh/speech-to-text/sensevoice/models/sensevoice-onnx/``
"""

from __future__ import annotations

import io
import os
import re
import threading
import time
import wave
from pathlib import Path
from typing import Any, Dict, Optional, Tuple

import numpy as np

_TAG_RE = re.compile(r"<\|[^|]*\|>")
_TARGET_SR = 16000


def resolve_sensevoice_dir() -> Optional[Path]:
    env_dir = os.environ.get("PRISM_SENSEVOICE_DIR", "").strip()
    candidates = []
    if env_dir:
        candidates.append(Path(env_dir))
    candidates.append(
        Path.home() / ".dsh" / "speech-to-text" / "sensevoice" / "models" / "sensevoice-onnx"
    )
    for d in candidates:
        if (d / "tokens.txt").is_file() and (
            (d / "model.int8.onnx").is_file() or (d / "model.onnx").is_file()
        ):
            return d
    return None


def _decode_wav_to_16k_mono_float32(wav_bytes: bytes) -> Tuple[np.ndarray, int]:
    """用 Python 标准库 wave 解析 PCM WAV（零 ffmpeg 依赖），自动混音至单声道并重采样至 16kHz。"""
    with wave.open(io.BytesIO(wav_bytes), "rb") as wf:
        channels = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        framerate = wf.getframerate()
        nframes = wf.getnframes()
        raw = wf.readframes(nframes)

    if nframes <= 0 or not raw:
        return np.zeros((0,), dtype=np.float32), _TARGET_SR

    if sampwidth == 2:
        data = np.frombuffer(raw, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        data = np.frombuffer(raw, dtype=np.int32).astype(np.float32) / 2147483648.0
    elif sampwidth == 1:
        data = (np.frombuffer(raw, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
    else:
        raise ValueError(f"unsupported WAV sample width: {sampwidth} bytes")

    if channels > 1:
        data = data.reshape(-1, channels).mean(axis=1)

    if framerate != _TARGET_SR and data.size > 1:
        new_len = max(1, int(round(data.size * (_TARGET_SR / float(framerate)))))
        src_x = np.linspace(0.0, data.size - 1, num=data.size, dtype=np.float64)
        dst_x = np.linspace(0.0, data.size - 1, num=new_len, dtype=np.float64)
        data = np.interp(dst_x, src_x, data).astype(np.float32)

    return np.ascontiguousarray(data, dtype=np.float32), _TARGET_SR


class SenseVoiceSttSlot:
    """线程安全懒加载 SenseVoice 离线语音转写（纯 CPU int8，不占 GPU 显存）。"""

    def __init__(self, model_dir: Optional[Path] = None, num_threads: int = 4) -> None:
        self._explicit_dir = Path(model_dir) if model_dir else None
        self._num_threads = max(1, int(num_threads))
        self._lock = threading.Lock()
        self._recognizer: Any = None
        self._loaded_dir: Optional[Path] = None

    def _find_files(self) -> Optional[Tuple[Path, Path]]:
        d = self._explicit_dir if self._explicit_dir else resolve_sensevoice_dir()
        if d is None or not d.is_dir():
            return None
        tokens = d / "tokens.txt"
        model_int8 = d / "model.int8.onnx"
        model_fp32 = d / "model.onnx"
        model = model_int8 if model_int8.is_file() else (model_fp32 if model_fp32.is_file() else None)
        if model is None or not tokens.is_file():
            return None
        return model, tokens

    def is_available(self) -> bool:
        if self._find_files() is None:
            return False
        try:
            import sherpa_onnx  # noqa: F401
        except Exception:
            return False
        return True

    def load(self) -> None:
        if self._recognizer is not None:
            return
        with self._lock:
            if self._recognizer is not None:
                return
            files = self._find_files()
            if files is None:
                raise FileNotFoundError("未找到本机 SenseVoice 离线语音模型目录")
            model_path, tokens_path = files
            import sherpa_onnx

            self._recognizer = sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(model_path),
                tokens=str(tokens_path),
                num_threads=self._num_threads,
                use_itn=True,
                language="auto",
                provider="cpu",
            )
            self._loaded_dir = model_path.parent

    def transcribe_wav_bytes(self, wav_bytes: bytes) -> Dict[str, Any]:
        t0 = time.perf_counter()
        if not wav_bytes:
            return {"ok": True, "text": "", "elapsedMs": 0}
        samples, sr = _decode_wav_to_16k_mono_float32(wav_bytes)
        if samples.size < 800:  # <50ms 视为无效短促按键
            return {"ok": True, "text": "", "elapsedMs": 0}
        self.load()
        with self._lock:
            stream = self._recognizer.create_stream()
            stream.accept_waveform(sr, samples)
            self._recognizer.decode_stream(stream)
            raw_text = str(getattr(stream.result, "text", "") or "")
        clean = _TAG_RE.sub("", raw_text).strip()
        elapsed_ms = int(round((time.perf_counter() - t0) * 1000))
        return {"ok": True, "text": clean, "elapsedMs": elapsed_ms}
