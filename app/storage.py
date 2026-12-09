"""SQLite persistence for Habla: global FSRS-6 cards, micro-drill queue, grade cache, settings."""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from typing import Any

from srs import new_card, review_card

DEFAULT_DB_PATH = os.environ.get("HABLA_DB") or os.path.join(os.path.dirname(os.path.abspath(__file__)), "data", "habla.db")


class Store:
    def __init__(self, db_path: str = DEFAULT_DB_PATH):
        self.db_path = db_path
        os.makedirs(os.path.dirname(db_path), exist_ok=True)
        self._lock = threading.Lock()
        self._conn = sqlite3.connect(db_path, check_same_thread=False)
        self._conn.row_factory = sqlite3.Row
        self._init_schema()

    def _init_schema(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS fsrs_cards (
                    node_id TEXT NOT NULL,
                    trace TEXT NOT NULL,
                    stability REAL NOT NULL DEFAULT 0.0,
                    difficulty REAL NOT NULL DEFAULT 5.0,
                    reps INTEGER NOT NULL DEFAULT 0,
                    lapses INTEGER NOT NULL DEFAULT 0,
                    last_review REAL NOT NULL DEFAULT 0.0,
                    due REAL NOT NULL DEFAULT 0.0,
                    state TEXT NOT NULL DEFAULT 'new',
                    median_onset_ms INTEGER,
                    onset_samples TEXT NOT NULL DEFAULT '[]',
                    last_rating INTEGER,
                    PRIMARY KEY (node_id, trace)
                );

                CREATE TABLE IF NOT EXISTS micro_drills (
                    scene_key TEXT NOT NULL,
                    chunk_id TEXT NOT NULL,
                    rung INTEGER NOT NULL DEFAULT 2,
                    added_at REAL NOT NULL,
                    PRIMARY KEY (scene_key, chunk_id)
                );

                CREATE TABLE IF NOT EXISTS review_log (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    ts REAL NOT NULL,
                    scene_key TEXT NOT NULL,
                    item_id TEXT NOT NULL,
                    kind TEXT NOT NULL,
                    verdict TEXT NOT NULL,
                    onset_ms INTEGER,
                    asr_steered INTEGER NOT NULL DEFAULT 0,
                    asr_gap REAL,
                    day_key TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS grade_cache (
                    cache_key TEXT PRIMARY KEY,
                    payload TEXT NOT NULL,
                    created_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS settings (
                    key TEXT PRIMARY KEY,
                    value TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS introduced (
                    node_id TEXT PRIMARY KEY,
                    introduced_at REAL NOT NULL
                );

                CREATE TABLE IF NOT EXISTS stage_completions (
                    scene_key TEXT NOT NULL,
                    stage_key TEXT NOT NULL,
                    completed_at REAL NOT NULL,
                    PRIMARY KEY (scene_key, stage_key)
                );
                """
            )

    def _row_to_card(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "node_id": row["node_id"],
            "trace": row["trace"],
            "stability": row["stability"],
            "difficulty": row["difficulty"],
            "reps": row["reps"],
            "lapses": row["lapses"],
            "last_review": row["last_review"],
            "due": row["due"],
            "state": row["state"],
            "median_onset_ms": row["median_onset_ms"],
            "onset_samples": json.loads(row["onset_samples"] or "[]"),
            "last_rating": row["last_rating"],
        }

    def get_all_cards(self) -> dict[tuple[str, str], dict[str, Any]]:
        with self._lock:
            rows = self._conn.execute("SELECT * FROM fsrs_cards").fetchall()
        return {(r["node_id"], r["trace"]): self._row_to_card(r) for r in rows}

    def get_card(self, node_id: str, trace: str) -> dict[str, Any]:
        with self._lock:
            row = self._conn.execute(
                "SELECT * FROM fsrs_cards WHERE node_id = ? AND trace = ?",
                (node_id, trace),
            ).fetchone()
        return self._row_to_card(row) if row else new_card(node_id, trace)

    def save_card(self, card: dict[str, Any]) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO fsrs_cards (
                    node_id, trace, stability, difficulty, reps, lapses,
                    last_review, due, state, median_onset_ms, onset_samples, last_rating
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(node_id, trace) DO UPDATE SET
                    stability=excluded.stability,
                    difficulty=excluded.difficulty,
                    reps=excluded.reps,
                    lapses=excluded.lapses,
                    last_review=excluded.last_review,
                    due=excluded.due,
                    state=excluded.state,
                    median_onset_ms=excluded.median_onset_ms,
                    onset_samples=excluded.onset_samples,
                    last_rating=excluded.last_rating
                """,
                (
                    card["node_id"],
                    card["trace"],
                    card["stability"],
                    card["difficulty"],
                    card["reps"],
                    card["lapses"],
                    card["last_review"],
                    card["due"],
                    card["state"],
                    card["median_onset_ms"],
                    json.dumps(card.get("onset_samples") or []),
                    card.get("last_rating"),
                ),
            )

    def apply_review(
        self,
        node_ids: list[str],
        trace: str,
        rating: int,
        *,
        load_weight: float = 1.0,
        onset_ms: int | None = None,
        now: float | None = None,
    ) -> list[dict[str, Any]]:
        """Update FSRS-6 cards for a batch of global node IDs on `trace` ('p' or 'c')."""
        updated = []
        seen = set()
        for nid in node_ids:
            if not nid or nid in seen:
                continue
            seen.add(nid)
            card = self.get_card(nid, trace)
            after = review_card(card, rating, now=now, load_weight=load_weight, onset_ms=onset_ms)
            self.save_card(after)
            updated.append(after)
        return updated

    # ---- micro-drills from roleplay stuck-state ladder ----

    def enqueue_micro_drills(self, scene_key: str, chunk_ids: list[str], rung: int) -> None:
        now = time.time()
        with self._lock, self._conn:
            for cid in set(chunk_ids):
                self._conn.execute(
                    """
                    INSERT INTO micro_drills (scene_key, chunk_id, rung, added_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(scene_key, chunk_id) DO UPDATE SET
                        rung=MAX(micro_drills.rung, excluded.rung),
                        added_at=excluded.added_at
                    """,
                    (scene_key, cid, int(rung), now),
                )

    def get_micro_drills(self, scene_key: str) -> list[str]:
        with self._lock:
            rows = self._conn.execute(
                "SELECT chunk_id FROM micro_drills WHERE scene_key = ? ORDER BY rung DESC, added_at DESC",
                (scene_key,),
            ).fetchall()
        return [r["chunk_id"] for r in rows]

    def clear_micro_drills(self, scene_key: str, chunk_ids: list[str]) -> None:
        if not chunk_ids:
            return
        with self._lock, self._conn:
            for cid in chunk_ids:
                self._conn.execute(
                    "DELETE FROM micro_drills WHERE scene_key = ? AND chunk_id = ?",
                    (scene_key, cid),
                )

    # ---- review log & daily stats ----

    def log_attempt(
        self,
        scene_key: str,
        item_id: str,
        kind: str,
        verdict: str,
        *,
        onset_ms: int | None = None,
        asr_steered: bool = False,
        asr_gap: float | None = None,
    ) -> None:
        now = time.time()
        day_key = time.strftime("%Y-%m-%d", time.localtime(now))
        with self._lock, self._conn:
            self._conn.execute(
                """
                INSERT INTO review_log (ts, scene_key, item_id, kind, verdict, onset_ms, asr_steered, asr_gap, day_key)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (now, scene_key, item_id, kind, verdict, onset_ms, 1 if asr_steered else 0, asr_gap, day_key),
            )

    def reviews_today(self) -> int:
        day_key = time.strftime("%Y-%m-%d", time.localtime())
        with self._lock:
            row = self._conn.execute(
                "SELECT COUNT(*) AS n FROM review_log WHERE day_key = ?",
                (day_key,),
            ).fetchone()
        return int(row["n"]) if row else 0

    def item_passes(self) -> dict[str, int]:
        """Number of non-red graded attempts per curriculum item (drives feed progression)."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT item_id, COUNT(*) AS n FROM review_log WHERE verdict != 'red' GROUP BY item_id"
            ).fetchall()
        return {r["item_id"]: int(r["n"]) for r in rows}

    # ---- phrases the learner has been shown an introduction for ----

    def get_introduced(self) -> set[str]:
        with self._lock:
            rows = self._conn.execute("SELECT node_id FROM introduced").fetchall()
        return {r["node_id"] for r in rows}

    def recent_introduced(self, k: int = 1) -> list[str]:
        """The `k` most recently introduced node ids, newest first."""
        with self._lock:
            rows = self._conn.execute(
                "SELECT node_id FROM introduced ORDER BY introduced_at DESC, rowid DESC LIMIT ?", (k,)
            ).fetchall()
        return [r[0] for r in rows]

    def mark_introduced(self, node_ids: list[str]) -> None:
        now = time.time()
        with self._lock, self._conn:
            for nid in set(node_ids):
                self._conn.execute(
                    "INSERT OR IGNORE INTO introduced (node_id, introduced_at) VALUES (?, ?)", (nid, now)
                )

    # ---- persistent grade cache ----

    def get_grade_cache(self, cache_key: str) -> dict[str, Any] | None:
        with self._lock:
            row = self._conn.execute(
                "SELECT payload FROM grade_cache WHERE cache_key = ?",
                (cache_key,),
            ).fetchone()
        return json.loads(row["payload"]) if row else None

    def set_grade_cache(self, cache_key: str, payload: dict[str, Any]) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO grade_cache (cache_key, payload, created_at) VALUES (?, ?, ?)",
                (cache_key, json.dumps(payload, ensure_ascii=False), time.time()),
            )

    # ---- settings & completions ----

    def get_settings(self) -> dict[str, Any]:
        defaults = {
            "quiet": False,
            "explainer_new": "before",
            "explainer_review": "after",
            "scene": "cafe",
            "asr_margin": 6.0,
            "asr_lang_lock": True,
            "asr_engine": "parakeet",
            "debug_info": False,
            "show_asr_debug": True,
            "node_explainer": {},
        }
        with self._lock:
            rows = self._conn.execute("SELECT key, value FROM settings").fetchall()
        for r in rows:
            try:
                defaults[r["key"]] = json.loads(r["value"])
            except json.JSONDecodeError:
                pass
        return defaults

    def update_settings(self, patch: dict[str, Any]) -> dict[str, Any]:
        with self._lock, self._conn:
            for k, v in patch.items():
                self._conn.execute(
                    "INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)",
                    (k, json.dumps(v, ensure_ascii=False)),
                )
        return self.get_settings()

    def mark_stage_done(self, scene_key: str, stage_key: str) -> None:
        with self._lock, self._conn:
            self._conn.execute(
                "INSERT OR REPLACE INTO stage_completions (scene_key, stage_key, completed_at) VALUES (?, ?, ?)",
                (scene_key, stage_key, time.time()),
            )

    def get_stage_completions(self) -> dict[str, bool]:
        with self._lock:
            rows = self._conn.execute("SELECT scene_key, stage_key FROM stage_completions").fetchall()
        return {f"{r['scene_key']}:{r['stage_key']}": True for r in rows}

    def reset_progress(self) -> None:
        with self._lock, self._conn:
            self._conn.executescript(
                """
                DELETE FROM fsrs_cards;
                DELETE FROM micro_drills;
                DELETE FROM review_log;
                DELETE FROM stage_completions;
                DELETE FROM introduced;
                """
            )


STORE = Store()
