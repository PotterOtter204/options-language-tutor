"""Switchable ASR engines. Exactly one is loaded at a time: switching unloads the current
model (freeing its memory) before the next one starts loading.

Every engine module exposes a singleton `ENGINE` with the same interface:
status(), preload_async(), unload(), transcribe(...), transcribe_partial(...).
"""

from __future__ import annotations

import importlib
import importlib.util
import threading
from typing import Any

ENGINES: dict[str, dict[str, str]] = {
    "parakeet": {"label": "Parakeet TDT 0.6B", "module": "asr_parakeet"},
    "qwen": {"label": "Qwen3-ASR 0.6B", "module": "asr_qwen"},
    "lfm": {"label": "LFM3-Omni 2B", "module": "asr_lfm"},
}
DEFAULT_ENGINE = "parakeet"


class AsrManager:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._key = DEFAULT_ENGINE
        self._loaded: dict[str, Any] = {}

    @property
    def key(self) -> str:
        return self._key

    def _engine(self, key: str):
        eng = self._loaded.get(key)
        if eng is None:
            eng = importlib.import_module(ENGINES[key]["module"]).ENGINE
            self._loaded[key] = eng
        return eng

    @property
    def engine(self):
        return self._engine(self._key)

    @property
    def model_id(self) -> str:
        return self.engine.status().get("model", self._key)

    def available(self) -> list[dict[str, Any]]:
        return [
            {"key": k, "label": v["label"], "installed": importlib.util.find_spec(v["module"]) is not None}
            for k, v in ENGINES.items()
        ]

    def switch(self, key: str) -> dict[str, Any]:
        """Make `key` the active engine: unload the old model first, then start loading the new one."""
        if key not in ENGINES:
            raise KeyError(key)
        with self._lock:
            if key != self._key:
                new = self._engine(key)  # import first, so a broken engine leaves the old one active
                old = self._loaded.get(self._key)
                self._key = key
                if old is not None:
                    try:
                        old.unload()
                    except Exception:
                        pass
                new.preload_async()
            else:
                self.engine.preload_async()
        return self.status()

    def preload_async(self) -> None:
        self.engine.preload_async()

    def status(self) -> dict[str, Any]:
        st = dict(self.engine.status())
        st.update({"key": self._key, "label": ENGINES[self._key]["label"], "available": self.available()})
        return st

    def transcribe(self, wav_b64: str, **kw) -> dict[str, Any]:
        key = self._key
        res = self._engine(key).transcribe(wav_b64, **kw)
        res["engine"] = key
        return res

    def transcribe_partial(self, wav_b64: str, **kw) -> dict[str, Any]:
        return self.engine.transcribe_partial(wav_b64, **kw)


MANAGER = AsrManager()
