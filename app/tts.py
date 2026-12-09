"""Spanish speech via OpenRouter's `google/gemini-3.8-flash-tts`, cached on disk as 16-bit WAV.

Each distinct (voice, line) is synthesised once through `POST /api/v1/audio/speech` and then
served from `app/data/tts/<key>.wav`, where

    t   = " ".join(text.split())[:400]
    key = sha1(f"{model}|es|{voice}|{t}")

The same key is used by `scene_gen/render_voice.py` (bundled .m4a files) and by
`HablaApp/Habla/Local/VoiceBank.swift`, so the three stay interchangeable.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import socket
import ssl
import threading
import time
import urllib.error
import urllib.request
import wave
from typing import Any

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def _load_env(path: str = os.path.join(ROOT, ".env")) -> None:
    """Same convention as scene_gen/openrouter_client.py: fill unset vars from the repo .env."""
    try:
        with open(path) as f:
            for line in f:
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    os.environ.setdefault(k.strip(), v.strip().strip("\"'"))
    except FileNotFoundError:
        pass


if not os.environ.get("OPENROUTER_KEY"):
    _load_env()


def _ssl_context() -> ssl.SSLContext:
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except ImportError:
        pass
    if os.path.exists("/etc/ssl/cert.pem"):
        return ssl.create_default_context(cafile="/etc/ssl/cert.pem")
    return ssl.create_default_context()


SSL_CONTEXT = _ssl_context()

TTS_URL = "https://openrouter.ai/api/v1/audio/speech"
TTS_MODEL = os.environ.get("OPENROUTER_TTS_MODEL", "google/gemini-3.8-flash-tts")
TTS_VOICE = os.environ.get("OPENROUTER_TTS_VOICE", "Aoede")
TTS_LANGUAGE = "es"
TTS_INSTRUCTIONS = (
    "Speak naturally in warm, clear neutral Latin American Spanish at a natural conversational pace. "
    "Speak only the provided Spanish text."
)
CACHE_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "tts")
MAX_CHARS = 400

PCM_RATE = 24000  # raw PCM fallback: 24 kHz, 16-bit, mono
RETRY_STATUS = {429, 500, 502, 503, 504, 529}
MAX_ATTEMPTS = 4
TIMEOUT_S = 60
LEAD_S = 0.04
TAIL_S = 0.16


def normalize_text(text: str) -> str:
    return " ".join((text or "").split())[:MAX_CHARS]


def cache_key(text: str, voice: str = TTS_VOICE, model: str = TTS_MODEL) -> str:
    t = normalize_text(text)
    return hashlib.sha1(f"{model}|{TTS_LANGUAGE}|{voice}|{t}".encode("utf-8")).hexdigest()


def _read_pcm(data: bytes, content_type: str = "") -> tuple[np.ndarray, int]:
    """Float32 mono samples and rate from a WAV (RIFF) body, or from raw 16-bit PCM."""
    if data[:4] == b"RIFF" and data[8:12] == b"WAVE":
        with wave.open(io.BytesIO(data), "rb") as w:
            rate, channels, width = w.getframerate(), w.getnchannels(), w.getsampwidth()
            frames = w.readframes(w.getnframes())
        if width == 2:
            pcm = np.frombuffer(frames, dtype="<i2").astype(np.float32) / 32768.0
        elif width == 4:
            pcm = np.frombuffer(frames, dtype="<i4").astype(np.float32) / 2147483648.0
        elif width == 1:
            pcm = (np.frombuffer(frames, dtype=np.uint8).astype(np.float32) - 128.0) / 128.0
        else:
            raise ValueError(f"unsupported WAV sample width {width}")
        if channels > 1:
            pcm = pcm.reshape(-1, channels).mean(axis=1)
        return pcm, rate
    # audio/pcm (or unlabeled raw audio): 24 kHz signed 16-bit little-endian mono
    rate = PCM_RATE
    if "rate=" in content_type:
        try:
            rate = int(content_type.split("rate=", 1)[1].split(";")[0].strip())
        except ValueError:
            pass
    usable = len(data) - (len(data) % 2)
    return np.frombuffer(data[:usable], dtype="<i2").astype(np.float32) / 32768.0, rate


def to_wav(data: bytes, content_type: str = "") -> bytes:
    """Trim long leading/trailing silence (keeping a short lead and tail), gently normalise the
    peak, and write 16-bit mono WAV."""
    pcm, rate = _read_pcm(data, content_type)
    if pcm.size == 0:
        raise ValueError("empty audio")
    peak = float(np.abs(pcm).max())
    if peak > 0:
        loud = np.flatnonzero(np.abs(pcm) > peak * 0.02)
        start = max(0, int(loud[0]) - int(rate * LEAD_S))
        end = min(len(pcm), int(loud[-1]) + int(rate * TAIL_S))
        pcm = pcm[start:end] * min(4.0, 0.89 / peak)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        w.writeframes((np.clip(pcm, -1.0, 1.0) * 32767).astype("<i2").tobytes())
    return buf.getvalue()


class OpenRouterTTS:
    def __init__(
        self,
        model: str = TTS_MODEL,
        voice: str = TTS_VOICE,
        instructions: str = TTS_INSTRUCTIONS,
    ):
        self.model = model
        self.voice = voice
        self.language = TTS_LANGUAGE
        self.instructions = instructions
        self._error: str | None = None
        self._last_s: float | None = None

    # -- server.py compatibility -------------------------------------------------------------
    @staticmethod
    def _key_present() -> bool:
        return bool(os.environ.get("OPENROUTER_KEY"))

    def status(self) -> dict[str, Any]:
        ready = self._key_present()
        return {
            "engine": "openrouter_tts",
            "model": self.model,
            "language": self.language,
            "voice": self.voice,
            "status": "ready" if ready else "error",
            "error": self._error if ready else "OPENROUTER_KEY not set in environment or .env",
            "last_s": self._last_s,
        }

    def preload_async(self) -> None:
        """Nothing to load: the model is remote."""
        return None

    # -- synthesis ------------------------------------------------------------------------------
    def cache_key(self, text: str, voice: str | None = None) -> str:
        return cache_key(text, voice or self.voice, self.model)

    def _cache_path(self, text: str, voice: str | None = None) -> str:
        return os.path.join(CACHE_DIR, self.cache_key(text, voice) + ".wav")

    def _request(self, text: str, voice: str) -> tuple[bytes, str]:
        key = os.environ.get("OPENROUTER_KEY", "")
        if not key:
            raise RuntimeError("OPENROUTER_KEY not set in environment or .env")
        body = json.dumps({
            "model": self.model,
            "input": text,
            "voice": voice,
            "response_format": "wav",
            "instructions": self.instructions,
        }).encode("utf-8")
        last: Exception | None = None
        for attempt in range(MAX_ATTEMPTS):
            req = urllib.request.Request(TTS_URL, data=body, method="POST", headers={
                "Authorization": f"Bearer {key}",
                "Content-Type": "application/json",
                "Accept": "audio/wav, audio/pcm, audio/*",
            })
            try:
                with urllib.request.urlopen(req, timeout=TIMEOUT_S, context=SSL_CONTEXT) as resp:
                    ctype = resp.headers.get("Content-Type", "") or ""
                    data = resp.read()
                if ctype.startswith("application/json"):
                    raise RuntimeError(f"TTS returned JSON instead of audio: {data[:300]!r}")
                if not data:
                    raise RuntimeError("TTS returned an empty body")
                return data, ctype
            except urllib.error.HTTPError as exc:
                detail = exc.read()[:300].decode("utf-8", "replace") if exc.fp else ""
                last = RuntimeError(f"HTTP {exc.code}: {detail}")
                if exc.code not in RETRY_STATUS:
                    raise last from exc
            except (urllib.error.URLError, socket.timeout, TimeoutError, ConnectionError) as exc:
                last = exc
            if attempt < MAX_ATTEMPTS - 1:
                time.sleep(min(16.0, 1.5 * 2 ** attempt))
        raise RuntimeError(f"TTS failed after {MAX_ATTEMPTS} attempts: {last}")

    def synth(self, text: str, voice: str | None = None) -> bytes:
        """Fresh WAV bytes for `text` (no cache)."""
        text = normalize_text(text)
        if not text:
            raise ValueError("no text")
        t0 = time.perf_counter()
        try:
            data, ctype = self._request(text, voice or self.voice)
            wav = to_wav(data, ctype)
        except Exception as exc:
            self._error = str(exc)
            raise
        self._error = None
        self._last_s = round(time.perf_counter() - t0, 2)
        return wav

    def speak(self, text: str, voice: str | None = None) -> bytes:
        """WAV bytes for `text` (cached under app/data/tts/)."""
        text = normalize_text(text)
        if not text:
            raise ValueError("no text")
        voice = voice or self.voice
        path = self._cache_path(text, voice)
        if os.path.isfile(path):
            with open(path, "rb") as f:
                return f.read()
        data = self.synth(text, voice)
        os.makedirs(CACHE_DIR, exist_ok=True)
        tmp = f"{path}.{os.getpid()}.{threading.get_ident()}.tmp"
        with open(tmp, "wb") as f:
            f.write(data)
        os.replace(tmp, path)
        return data


PocketTTS = OpenRouterTTS  # older imports
ENGINE = OpenRouterTTS()
