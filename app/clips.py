"""Every learner recording the server recognises is kept for later evals.

Layout under app/data/clips/:
  YYYY-MM-DD/HHMMSS_<id>.wav   16 kHz mono 16-bit, exactly what the recogniser received
  clips.jsonl                  append-only log, one JSON object per line:
      {"event": "clip", "id", "ts", "file", "engine", "kind", "lang", "task": {...},
       "expected": [...], "result": {text, free_text, steered, gap, ...}}
      {"event": "outcome", "id", "ts", ...}   what the app did with that clip (grade, routing)
Join outcome lines to clip lines on "id".
"""

from __future__ import annotations

import base64
import json
import os
import threading
import time
import uuid
from typing import Any

CLIP_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "clips")
LOG_PATH = os.path.join(CLIP_DIR, "clips.jsonl")
_lock = threading.Lock()

_RESULT_KEYS = (
    "text", "free_text", "steered", "matched_kind", "gap", "margin", "best_expected", "best_expected_gap",
    "decoy_blocked", "best_decoy", "lang_penalty", "foreign_words", "ms", "audio_s", "onset_ms", "model",
)


def _append(obj: dict[str, Any]) -> None:
    os.makedirs(CLIP_DIR, exist_ok=True)
    with _lock, open(LOG_PATH, "a", encoding="utf-8") as f:
        f.write(json.dumps(obj, ensure_ascii=False) + "\n")


def save(wav_b64: str, *, engine: str, kind: str, lang: str | None, task: dict[str, Any],
         expected: list[str] | None, result: dict[str, Any]) -> str | None:
    """Store one recording and its recognition result. Returns the clip id (None if saving failed)."""
    try:
        now = time.time()
        clip_id = uuid.uuid4().hex[:12]
        day = time.strftime("%Y-%m-%d", time.localtime(now))
        rel = os.path.join(day, f"{time.strftime('%H%M%S', time.localtime(now))}_{clip_id}.wav")
        os.makedirs(os.path.join(CLIP_DIR, day), exist_ok=True)
        with open(os.path.join(CLIP_DIR, rel), "wb") as f:
            f.write(base64.b64decode(wav_b64))
        _append({
            "event": "clip", "id": clip_id, "ts": round(now, 3), "file": rel, "engine": engine, "kind": kind,
            "lang": lang, "task": task, "expected": list(expected or [])[:40],
            "result": {k: result.get(k) for k in _RESULT_KEYS if k in result},
        })
        return clip_id
    except Exception:
        return None


def outcome(clip_id: str | None, **fields: Any) -> None:
    """Record what happened to a clip downstream (grade verdict, conversation routing, intro pass)."""
    if not clip_id or not isinstance(clip_id, str):
        return
    try:
        _append({"event": "outcome", "id": clip_id[:32], "ts": round(time.time(), 3), **fields})
    except Exception:
        pass
