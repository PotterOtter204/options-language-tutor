#!/usr/bin/env python3
"""
Habla — Spoken Language Practice App Server.

  .venv/bin/python app/server.py      ->  http://localhost:8790

Architecture (see language_tutor_architecture_handoff.md & steering_method.txt):
  - Local ASR: NVIDIA Parakeet TDT 0.6B v3 via `parakeet-mlx` with exact TDT
    forward-algorithm likelihood steering, confusable decoy guarding, optional
    keyword-boosted beam proposals, and native word-level timestamps.
  - Grading & Routing: `typesafe/jev-1.13` via OpenRouter Decisions API (Stage A
    single batched call + Stage B roleplay router) + $0 deterministic number guardrail
    + gated local F: regex scan with 1-char Levenshtein fallback.
  - Spaced Repetition: Global cross-scene FSRS-6 across 4 independent traces
    (M-prod, M-comp, F-prod, F-comp), task-load weighting, onset-latency automaticity
    cap, composite-first due review scheduling, and SQLite persistence.
"""
from __future__ import annotations

import copy
import json
import math
import os
import random
import re
import socket
import sys
import threading
import time
import unicodedata
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import parse_qs, urlparse

APP_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(APP_DIR)
STATIC_DIR = os.path.join(APP_DIR, "static")
CONTENT_DIR = os.path.join(APP_DIR, "content")
sys.path.insert(0, APP_DIR)
sys.path.insert(0, os.path.join(ROOT, "scene_gen"))

import openrouter_client as oc  # noqa: E402
from asr import MANAGER as ASR_ENGINE, ENGINES as ASR_ENGINES  # noqa: E402
import clips  # noqa: E402
from tts import ENGINE as TTS_ENGINE  # noqa: E402
import lang_lex  # noqa: E402
from roleplay_engine import RoleplaySession, _parse_slot_value  # noqa: E402
from srs import (  # noqa: E402
    AGAIN,
    DAILY_REVIEW_CAP,
    GOOD,
    HARD,
    LOAD_WEIGHTS,
    ONSET_THRESHOLD_MS,
    build_feed,
    build_session_plan,
    card_mastery,
    rating_from_grade,
)
from storage import STORE  # noqa: E402

PORT = int(os.environ.get("PORT", "8790"))

SCENE_DEFS = [
    ("cafe", "cafe.json", "v3_carbon_patched", "☕"),
    ("restaurant", "restaurant.json", "v4_restaurant", "🍽️"),
]
CLAY_DIR = os.path.join(ROOT, "clay-talking-heads")
GRADE_CACHE_VERSION = "v3"
# Meaning check: clear pass, or a borderline score backed by every per-code check passing
SAME_SOFT_AT = 0.30
CODE_STRONG_AT = 0.80

PASS_AT = 0.50
LANG_AT = 0.70
YELLOW_BELOW = 0.75
MINI_GOAL_INTERACTIONS = 2
FALLBACK_LINE = {
    "text_es": "Perdón, ¿me puedes repetir eso?",
    "english_gloss": "Sorry, can you repeat that?",
}

# The prompt of a drill is often an instruction ("Say 'excuse me' to get the barista's
# attention"), so the judge compares the answer with known-correct answers, not with the prompt.
MEANING_INSTRUCTIONS_PROD = (
    "reference_answers are correct answers to the task. Would learner_answer also be a correct answer, "
    "i.e. does it communicate the same thing as one of the reference_answers? "
    "Judge meaning only. Ignore grammar mistakes, spelling, punctuation, synonyms, word order and "
    "politeness level, and accept extra greetings or courtesy words. "
    "Say no if key information is missing, changed or contradicted "
    "(for example a different object, person, number, time, tense or a dropped negation)."
)
MEANING_INSTRUCTIONS_COMP = (
    "reference_answers are correct English renderings of what the learner heard (the prompt). "
    "Does learner_answer show the learner understood it, i.e. does it convey the same meaning as one of "
    "the reference_answers? Judge meaning only; accept paraphrases, reported speech and loose wording. "
    "Say no if a key part of the meaning is missing, changed or contradicted."
)
COMP_Q_MEANING_INSTRUCTIONS = (
    "Does learner_answer accurately answer question based on spanish_conversation, matching the factual "
    "meaning of reference_answers? Be forgiving of phrasing, extra polite details, or slight ASR typos, "
    "as long as the key facts are right and nothing is contradicted."
)
COMP_Q_LANG_INSTRUCTIONS = (
    "Is learner_answer spoken in English? Ignore Spanish loanwords, food/drink names, and proper nouns."
)
# Coupled (Rung 2) items: did the answer address what the character said?
STIMULUS_CHOICE_AT = 0.55
STIMULUS_SAME_FALLBACK_AT = 0.80
STIMULUS_NOUL_AT = 0.50
ADDRESSED_CHOICE_INSTRUCTIONS = (
    "The character said npc_said (stimulus_summary describes it). The learner answered with learner_answer, "
    "guided by their plan in learner_state. Which category best matches how learner_answer responded to "
    "npc_said? Judge by meaning; the learner is an A1-A2 beginner, so ignore grammar mistakes and minor "
    "ASR typos."
)
ADDRESSED_NOUL_INSTRUCTIONS = (
    "The character said npc_said (stimulus_summary describes it). Does learner_answer appropriately address "
    "npc_said, consistent with the learner's plan in learner_state? Judge by meaning; ignore grammar mistakes."
)
GRAMMAR_CRITERIA = [
    "Broken: clear grammar errors a native speaker would notice immediately",
    "Understandable: minor errors or slightly unnatural phrasing",
    "Natural: correct and natural",
]


# ---------------------------------------------------------------- text & fuzzy helpers

FILLERS = {"um", "uh", "eh", "em", "mmm", "mm", "hmm"}
NUMBER_WORDS = {
    "dos": 2, "tres": 3, "cuatro": 4, "cinco": 5, "seis": 6, "siete": 7, "ocho": 8,
    "nueve": 9, "diez": 10, "once": 11, "doce": 12,
    "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
}


def norm(text: str) -> str:
    """Lowercase, strip accents, punctuation and fillers."""
    text = unicodedata.normalize("NFD", (text or "").lower())
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")
    words = re.findall(r"[a-z0-9]+", text)
    return " ".join(w for w in words if w not in FILLERS)


def numbers_in(normalized: str) -> list[int]:
    """Quantities 2..12 as a sorted list ('un/una' is skipped: it is also the article)."""
    found = []
    for w in normalized.split():
        if w in NUMBER_WORDS:
            found.append(NUMBER_WORDS[w])
        elif w.isdigit() and 2 <= int(w) <= 99:
            found.append(int(w))
    return sorted(found)


def _levenshtein_le1(a: str, b: str) -> bool:
    """True if edit distance between `a` and `b` is <= 1 (1-char ASR typo tolerance)."""
    if a == b:
        return True
    la, lb = len(a), len(b)
    if abs(la - lb) > 1:
        return False
    if la == lb:
        return sum(x != y for x, y in zip(a, b)) <= 1
    short, long_ = (a, b) if la < lb else (b, a)
    i = j = diffs = 0
    while i < len(short) and j < len(long_):
        if short[i] == long_[j]:
            i += 1
            j += 1
        else:
            diffs += 1
            if diffs > 1:
                return False
            j += 1
    return True


def _fuzzy_phrase_present(phrase_norm: str, text_norm: str) -> bool:
    """Check if every word of `phrase_norm` appears consecutively in `text_norm` within edit distance 1."""
    pw = phrase_norm.split()
    tw = text_norm.split()
    if not pw or len(pw) > len(tw):
        return False
    # Only apply 1-char typo tolerance to words of length >= 4 so short function words don't false-match
    for start in range(len(tw) - len(pw) + 1):
        ok = True
        for p_tok, t_tok in zip(pw, tw[start : start + len(pw)]):
            if p_tok == t_tok:
                continue
            if len(p_tok) >= 4 and len(t_tok) >= 4 and _levenshtein_le1(p_tok, t_tok):
                continue
            ok = False
            break
        if ok:
            return True
    return False


# ---------------------------------------------------------------- scenes

class Scene:
    def __init__(self, key: str, content_file: str, fallback_run: str, icon: str):
        enriched_path = os.path.join(CONTENT_DIR, content_file)
        fallback_path = os.path.join(ROOT, "scene_gen", "runs", fallback_run, "scene_complete.json")
        self.source_path = enriched_path if os.path.isfile(enriched_path) else fallback_path
        with open(self.source_path, encoding="utf-8") as f:
            self.raw = json.load(f)

        self.key = key
        self.icon = icon
        self.brief = self.raw["meta"]["scenario_brief"]
        ab = self.raw["abstraction"]
        self.chunks = {c["chunk_id"]: c for c in ab["form_chunks"]}
        self.meaning = {m["code"]: m for m in ab["meaning_codes"]}
        self.slots = {s["slot_id"]: s for s in ab["atomic_slots"]}
        self.annotated = {a["utt_id"]: a for a in ab["annotated_utterances"]}
        self.prod_chunks = [c for c in ab["form_chunks"] if c["track"] == "prod_and_comp"]
        self.patterns = {c["chunk_id"]: self._pattern(c) for c in self.prod_chunks}
        self.fixed_norms = {c["chunk_id"]: self._fixed_norm(c) for c in self.prod_chunks}

        self.interactions = self.raw["skeleton"]["interactions"]
        self.beats: dict[str, dict[str, Any]] = {}
        self.beat_ix: dict[str, int] = {}
        for i, ix in enumerate(self.interactions):
            for b in ix["beats"]:
                self.beats[b["beat_id"]] = b
                self.beat_ix[b["beat_id"]] = i
        self.utts = {bu["beat_id"]: bu["utterances"] for bu in self.raw["utterances"]["beat_utterances"]}

        # ASR steering metadata (enriched by Claude or synthesized fallback)
        self.beat_asr_steering: dict[str, dict[str, Any]] = self.raw.get("beat_asr_steering") or {}
        self.scene_asr_steering: dict[str, Any] = self.raw.get("scene_asr_steering") or {}
        self.homophone_pairs: list[tuple[str, str]] = [
            (p[0], p[1]) for p in self.scene_asr_steering.get("homophone_pairs", []) if len(p) == 2
        ]
        self.scene_boost_phrases: list[str] = list(self.scene_asr_steering.get("boost_phrases") or [])

        # Curriculum (enriched simple->complex tiers, or synthesized fallback)
        curr = self.raw.get("curriculum")
        if curr and curr.get("items"):
            self.tiers = curr.get("tiers") or []
            self.curriculum_items = curr["items"]
        else:
            self.tiers, self.curriculum_items = self._synthesize_curriculum(ab["buildup_sequences"])

        self.items: dict[str, dict[str, Any]] = {it["id"]: it for it in self.curriculum_items}
        # Generated practice (one chunk on its own, or a line from the conversation): gradable like
        # lesson items, but not part of the lesson. The phone's scheduler decides when they come up.
        for extra in ("chunk_drills", "listen_pool"):
            for it in (curr or {}).get(extra) or []:
                self.items.setdefault(it["id"], it)

        # Lessons and what they carry (all optional: a scene without them works as before).
        # Mini-roleplay turns and comprehension questions are gradable like drills, so they are
        # registered in `items`, but not in `curriculum_items`: they are not tier items.
        curr = curr or {}
        self.lessons: list[dict[str, Any]] = list(curr.get("lessons") or [])
        self.mini_roleplays: list[dict[str, Any]] = list(curr.get("mini_roleplays") or [])
        self.comprehension_conversations: list[dict[str, Any]] = list(curr.get("comprehension_conversations") or [])
        self.missions: list[dict[str, Any]] = list(curr.get("missions") or [])
        self.lessons_by_id = {l["id"]: l for l in self.lessons if l.get("id")}
        self.mini_roleplays_by_id = {r["id"]: r for r in self.mini_roleplays if r.get("id")}
        self.comprehension_by_id = {c["id"]: c for c in self.comprehension_conversations if c.get("id")}
        self.missions_by_id = {m["id"]: m for m in self.missions if m.get("id")}
        # Scripted exchanges played as everyday practice: the same shape as a mini-roleplay
        self.exchanges: list[dict[str, Any]] = [x for x in curr.get("exchanges") or [] if isinstance(x, dict)]
        for rail in self.mini_roleplays + self.exchanges:
            for turn in rail.get("turns") or []:
                if turn.get("id"):
                    self.items.setdefault(turn["id"], self._mini_roleplay_item(rail, turn))
        # Full lines to say (several phrases at once), some as the answer to a line of the character's
        self.line_cues: dict[str, dict[str, Any]] = {}
        for raw_line in curr.get("lines") or []:
            if not isinstance(raw_line, dict) or not raw_line.get("id"):
                continue
            line = self._tap_item({**raw_line, "kind": raw_line.get("kind") or "prod"})
            self.items.setdefault(line["id"], line)
            if isinstance(raw_line.get("cue"), dict):
                self.line_cues[line["id"]] = raw_line["cue"]
        for conv in self.comprehension_conversations:
            lines = conv.get("lines") or []
            dialogue_es = "\n".join(f"{l.get('speaker', '')}: {l.get('text_es', '')}" for l in lines)
            dialogue_en = "\n".join(f"{l.get('speaker', '')}: {l.get('english_gloss', '')}" for l in lines)
            for q in conv.get("questions") or []:
                self.items.setdefault(q["id"], self._comprehension_item(conv, q, dialogue_es, dialogue_en))

        # TAP question slate (hear_check, assemble, pivot + step2, coupled Rung 2 items) and
        # Rung 3 micro-exchanges. Gradable like drills, but not tier items.
        self.tap_items: list[dict[str, Any]] = []
        for raw_tap in curr.get("tap_items") or []:
            if not isinstance(raw_tap, dict) or not raw_tap.get("id"):
                continue
            tap = self._tap_item(raw_tap)
            self.tap_items.append(tap)
            self.items.setdefault(tap["id"], tap)
            step2 = tap.get("step2")
            if isinstance(step2, dict) and step2.get("id"):
                self.items.setdefault(step2["id"], step2)
            # More questions about the same clip, each graded on its own
            for q in raw_tap.get("followups") or []:
                if isinstance(q, dict) and q.get("id"):
                    follow = self._tap_item({**q, "kind": "comp_q", "text_es": q.get("text_es") or raw_tap.get("text_es", "")}, parent=tap)
                    self.items.setdefault(follow["id"], follow)
        self.tap_items_by_id = {t["id"]: t for t in self.tap_items}
        self.micro_exchanges: list[dict[str, Any]] = [
            m for m in curr.get("micro_exchanges") or [] if isinstance(m, dict)
        ]
        self.micro_exchanges_by_id = {m["id"]: m for m in self.micro_exchanges if m.get("id")}
        self.reply_cues = self._build_reply_cues()
        for item_id, cue in self.line_cues.items():
            self.reply_cues.setdefault(item_id, cue)

    def _tap_item(self, raw: dict[str, Any], parent: dict[str, Any] | None = None) -> dict[str, Any]:
        """A TAP item made gradable: defaults filled in, unknown meaning codes dropped."""
        it = dict(raw)
        kind = it.get("kind") or ("comp_q" if it.get("tap_type") == "hear_check" else "prod")
        it["kind"] = kind
        for k in ("lesson_id", "group", "complexity"):
            if parent and k not in it and k in parent:
                it[k] = parent[k]
        it.setdefault("tier", 0)
        it["complexity"] = int(it.get("complexity") or 1)
        it.setdefault("prerequisites", [])
        it["chunk_ids"] = list(it.get("chunk_ids") or [])
        it["meaning_codes"] = self._known_codes(it.get("meaning_codes"))
        if "cue_codes" in it:
            it["cue_codes"] = self._known_codes(it.get("cue_codes"))
        steer = dict(it.get("asr_steering") or {})
        if kind == "comp_q":
            it["dialogue_es"] = it.get("dialogue_es") or it.get("text_es") or ""
            it.setdefault("english_gloss", (it.get("accepted_en") or [""])[0])
            steer.setdefault("expected", it.get("accepted_en") or [it["english_gloss"]])
        else:
            it.setdefault("prompt_en", it.get("hint_en") or "")
            steer.setdefault("expected", it.get("accepted_es") or [it.get("target_es", "")])
        steer.setdefault("boost_phrases", [])
        steer.setdefault("confusables", [])
        it["asr_steering"] = steer
        if parent is None and isinstance(raw.get("step2"), dict) and raw["step2"].get("id"):
            it["step2"] = self._tap_item(raw["step2"], parent=it)
        return it

    def _known_codes(self, codes: list[str] | None) -> list[str]:
        """Meaning codes this scene defines (an unknown code cannot be graded or described)."""
        return [c for c in codes or [] if c in self.meaning]

    def _mini_roleplay_item(self, rail: dict[str, Any], turn: dict[str, Any]) -> dict[str, Any]:
        chunk_ids = turn.get("chunk_ids") or []
        return {
            "id": turn["id"],
            "tier": 0,
            "complexity": min(3, max(1, len(chunk_ids))),
            "kind": "prod",
            "group": f"Mini-roleplay: {rail.get('title', '')}",
            "prompt_en": turn["prompt_en"],
            "target_es": turn["target_es"],
            "chunk_ids": chunk_ids,
            "meaning_codes": self._known_codes(turn.get("meaning_codes")),
            "prerequisites": [],
            "slot_variants": [],
            "asr_steering": {
                "expected": turn.get("accepted_es") or [turn["target_es"]],
                "boost_phrases": [],
                "confusables": [],
            },
        }

    def _comprehension_item(
        self, conv: dict[str, Any], q: dict[str, Any], dialogue_es: str, dialogue_en: str,
    ) -> dict[str, Any]:
        return {
            "id": q["id"],
            "tier": 0,
            "complexity": 2,
            "kind": "comp_q",
            "group": f"Comprehension: {conv.get('title', '')}",
            "question_en": q["prompt_en"],
            "dialogue_es": dialogue_es,
            "dialogue_en": dialogue_en,
            "english_gloss": q["answer_en"],
            "chunk_ids": q.get("chunk_ids") or [],
            "meaning_codes": self._known_codes(q.get("meaning_codes")),
            "prerequisites": [],
            "asr_steering": {
                "expected": q.get("accepted_en") or [q["answer_en"]],
                "boost_phrases": [],
                "confusables": [],
            },
        }

    def _build_reply_cues(self) -> dict[str, dict[str, Any]]:
        """prod item id -> the NPC line (a listening item) it is a natural answer to.

        A listening item is tied to its NPC beat; a prod item answers it when its target is one of
        the expected lines of a learner beat that can follow. The most specific cue wins.
        """
        utt_beat = {norm(u["text_es"]): bid for bid, us in self.utts.items() for u in us}
        replies: dict[str, list[str]] = {}
        for comp in self.curriculum_items:
            if comp["kind"] != "comp":
                continue
            beat = self.beats.get(utt_beat.get(norm(comp["text_es"]), ""))
            if not beat:
                continue
            accepted: set[str] = set()
            for lb in beat.get("next_beat_candidates") or []:
                if self.beats.get(lb, {}).get("speaker") != "learner":
                    continue
                accepted |= {norm(x) for x in (self.beat_asr_steering.get(lb) or {}).get("expected_es", [])}
                accepted |= {norm(u["text_es"]) for u in self.utts.get(lb, [])}
            replies[comp["id"]] = [
                p["id"] for p in self.curriculum_items
                if p["kind"] == "prod" and norm(p.get("target_es", "")) in accepted
            ]
        cues: dict[str, dict[str, Any]] = {}
        for comp_id, prod_ids in sorted(replies.items(), key=lambda kv: len(kv[1])):
            comp = self.items[comp_id]
            for pid in prod_ids:
                cues.setdefault(pid, {
                    "item_id": comp_id,
                    "text_es": comp["text_es"],
                    "english_gloss": comp["english_gloss"],
                    "chunk_ids": comp.get("chunk_ids", []),
                })
        return cues

    def accepted_answers(self, item: dict[str, Any]) -> list[str]:
        """Authored correct answers for an item (target first), in the answer language."""
        out = [_target(item)]
        # TAP items list their accepted answers apart from the ASR steering lines
        accepted = item.get("accepted_es" if item["kind"] == "prod" else "accepted_en") or []
        for line in list(accepted) + list((item.get("asr_steering") or {}).get("expected") or []):
            if line and line not in out:
                out.append(line)
        return out

    def is_side(self, beat_id: str) -> bool:
        return self.beats[beat_id].get("beat_type") == "non_advancing_side_beat"

    def _fixed_norm(self, chunk: dict[str, Any]) -> str | None:
        """Normalized literal text for chunks without slot placeholders (used for gated Levenshtein)."""
        if "{" in chunk["text_es"]:
            return None
        return norm(chunk["text_es"])

    def _pattern(self, chunk: dict[str, Any]) -> re.Pattern:
        parts = re.split(r"\{(\w+)\}", chunk["text_es"])
        fixed = norm("".join(parts[0::2]))
        out = []
        for i, part in enumerate(parts):
            if i % 2 == 0:
                if norm(part):
                    out.append(re.escape(norm(part)))
            else:
                values = [
                    re.escape(norm(v["es"]))
                    for v in self.slots.get(part, {}).get("values", [])
                    if norm(v["es"])
                ]
                generic = [r"\w+(?: \w+){0,3}?"] if len(fixed) >= 5 else []
                out.append("(?:" + "|".join(values + generic) + ")" if values or generic else r"\w+")
        return re.compile(r"(?<!\w)" + " ".join(out) + r"(?!\w)")

    def match_chunks(self, transcript: str, only_codes: set[str] | None = None, *, allow_fuzzy: bool = True) -> list[str]:
        """F: chunks matching transcript via compiled regex + optional gated 1-char Levenshtein fallback."""
        text = norm(transcript)
        hits = []
        for c in self.prod_chunks:
            if only_codes is not None and not (set(c["meaning_codes"]) & only_codes):
                continue
            cid = c["chunk_id"]
            if self.patterns[cid].search(text):
                hits.append(cid)
            elif allow_fuzzy:
                fn = self.fixed_norms.get(cid)
                if fn and len(fn) >= 4 and _fuzzy_phrase_present(fn, text):
                    hits.append(cid)
        return hits

    def codes_for(self, chunk_ids: list[str]) -> list[str]:
        codes = []
        for cid in chunk_ids:
            for m in self.chunks.get(cid, {}).get("meaning_codes", []):
                if m not in codes:
                    codes.append(m)
        return codes

    def _synthesize_curriculum(self, sequences: list[dict[str, Any]]) -> tuple[list[dict], list[dict]]:
        tiers = [
            {"tier": 1, "id": "core_chunks", "title": "Core Building Blocks", "description": "Short high-frequency phrases.", "target_complexity": 1},
            {"tier": 2, "id": "overlapping_buildup", "title": "Details & Follow-Ups", "description": "Combining chunks cleanly.", "target_complexity": 2},
            {"tier": 3, "id": "slot_assembly", "title": "Full Sentences", "description": "Complete multi-chunk utterances.", "target_complexity": 3},
            {"tier": 4, "id": "repairs_and_complications", "title": "Complications & Side Questions", "description": "Handling surprises.", "target_complexity": 3},
        ]
        items = []
        for idx, seq in enumerate(sequences):
            for st in seq["steps"]:
                last = st is seq["steps"][-1]
                tier = 3 if last else (1 if idx < 4 else 2)
                cids = st["chunk_ids"]
                items.append({
                    "id": f"{self.key}:{seq['sequence_id']}:{st['step']}",
                    "tier": tier,
                    "complexity": 3 if last else (1 if len(cids) <= 1 else 2),
                    "kind": "prod",
                    "group": seq["title"],
                    "prompt_en": st["prompt_en"],
                    "target_es": st["target_es"],
                    "chunk_ids": cids,
                    "meaning_codes": self.codes_for(cids),
                    "prerequisites": [],
                    "slot_variants": [],
                    "asr_steering": {"expected": [st["target_es"]], "boost_phrases": [], "confusables": []},
                })
        for bid, b in self.beats.items():
            if b["speaker"] != "npc" or self.is_side(bid) or not self.utts.get(bid):
                continue
            u = self.utts[bid][0]
            ann = self.annotated.get(u["utt_id"], {})
            items.append({
                "id": f"{self.key}:comp:{u['utt_id']}",
                "tier": min(3, self.beat_ix[bid] + 1),
                "complexity": 1,
                "kind": "comp",
                "group": "Listen: " + self.interactions[self.beat_ix[bid]]["title"],
                "text_es": u["text_es"],
                "english_gloss": u["english_gloss"],
                "chunk_ids": ann.get("chunk_ids", []),
                "meaning_codes": ann.get("meaning_codes", []),
                "prerequisites": [],
                "asr_steering": {"expected": [u["english_gloss"]], "boost_phrases": [], "confusables": []},
            })
        return tiers, items

    def get_item_variant(self, item_id: str, variant_id: str | None = None) -> dict[str, Any]:
        base = self.items[item_id]
        if not variant_id or base["kind"] != "prod":
            return base
        for v in base.get("slot_variants") or []:
            if v.get("variant_id") == variant_id:
                merged = dict(base)
                merged["active_variant_id"] = variant_id
                merged["prompt_en"] = v["prompt_en"]
                merged["target_es"] = v["target_es"]
                merged["slot_values"] = v.get("slot_values", {})
                if v.get("chunk_ids"):
                    merged["chunk_ids"] = v["chunk_ids"]
                base_steer = dict(base.get("asr_steering") or {})
                merged["asr_steering"] = {
                    "expected": v.get("expected_es") or base_steer.get("expected") or [v["target_es"]],
                    "boost_phrases": base_steer.get("boost_phrases") or [],
                    "confusables": v.get("confusables") or base_steer.get("confusables") or [],
                }
                return merged
        return base

    def steering_for_item(self, item_id: str, variant_id: str | None = None) -> dict[str, Any]:
        it = self.get_item_variant(item_id, variant_id)
        steer = it.get("asr_steering") or {}
        expected = list(steer.get("expected") or [])
        if it["kind"] == "prod" and it.get("target_es") and it["target_es"] not in expected:
            expected.insert(0, it["target_es"])
        elif it["kind"] in ("comp", "comp_q") and it.get("english_gloss") and it["english_gloss"] not in expected:
            expected.insert(0, it["english_gloss"])
        boost = list(steer.get("boost_phrases") or [])
        if it["kind"] == "prod":
            # Add top scene boost phrases gently behind item-specific boost phrases
            for p in self.scene_boost_phrases[:25]:
                if p not in boost:
                    boost.append(p)
        return {
            "expected": expected,
            "confusables": list(steer.get("confusables") or []),
            "boost_phrases": boost,
            "homophone_pairs": self.homophone_pairs if it["kind"] == "prod" else [],
        }

    def lesson_payload(self, all_cards: dict[tuple[str, str], dict[str, Any]], shared_chunks: set[str]) -> dict[str, Any]:
        now = time.time()
        used = {cid for it in self.curriculum_items for cid in it.get("chunk_ids", [])}
        used |= {c["chunk_id"] for c in self.prod_chunks}
        chunks = {}
        for cid in used:
            if cid not in self.chunks:
                continue
            c = self.chunks[cid]
            p_m = card_mastery(all_cards.get((cid, "p")), now=now, onset_threshold_ms=2000)
            c_m = card_mastery(all_cards.get((cid, "c")), now=now, onset_threshold_ms=2500)
            chunks[cid] = {
                "text_es": c["text_es"],
                "english": c["english"],
                "meaning_codes": c["meaning_codes"],
                "track": c["track"],
                "explainer_note": c["explainer_note"],
                "shared_cross_scene": cid in shared_chunks,
                "fsrs_p": p_m,
                "fsrs_c": c_m,
            }

        meaning_out = {}
        for code, m in self.meaning.items():
            meaning_out[code] = {
                "description": m["description"],
                "cross_scene": bool(m.get("cross_scene")),
                "fsrs_p": card_mastery(all_cards.get((code, "p")), now=now, onset_threshold_ms=2500),
                "fsrs_c": card_mastery(all_cards.get((code, "c")), now=now, onset_threshold_ms=2500),
            }

        # Tier progress summary
        tier_progress = []
        for t in self.tiers:
            t_items = [it for it in self.curriculum_items if it.get("tier") == t["tier"]]
            t_chunks = {cid for it in t_items if it["kind"] == "prod" for cid in it.get("chunk_ids", [])}
            practised = sum(1 for cid in t_chunks if all_cards.get((cid, "p"), {}).get("reps", 0) > 0)
            mastered = sum(1 for cid in t_chunks if card_mastery(all_cards.get((cid, "p")), now=now)["score"] >= 70)
            due = sum(
                1 for cid in t_chunks
                if all_cards.get((cid, "p"), {}).get("reps", 0) > 0 and now >= float(all_cards[(cid, "p")].get("due", 0.0))
            )
            tier_progress.append({
                **t,
                "item_count": len(t_items),
                "chunk_count": len(t_chunks),
                "practised": practised,
                "mastered": mastered,
                "due": due,
            })

        mini = self.interactions[:MINI_GOAL_INTERACTIONS]
        micro_drills = STORE.get_micro_drills(self.key)
        due_total = sum(1 for cid in used if chunks.get(cid, {}).get("fsrs_p", {}).get("due") or chunks.get(cid, {}).get("fsrs_c", {}).get("due"))
        transferred_known = sum(
            1 for cid in shared_chunks
            if cid in self.chunks and (all_cards.get((cid, "p"), {}).get("reps", 0) > 0 or all_cards.get((cid, "c"), {}).get("reps", 0) > 0)
        )

        return {
            "key": self.key,
            "icon": self.icon,
            "title": self.brief["title"],
            "setting": self.brief["setting"],
            "level": self.brief["learner_level"],
            "dialect": self.brief["production_dialect"],
            "goals": self.brief["learner_goals"],
            "mini_goal": {
                "title": " → ".join(ix["title"] for ix in mini),
                "detail": [ix["summary"] for ix in mini],
            },
            "tiers": tier_progress,
            "items": self.curriculum_items,
            "chunks": chunks,
            "meaning": meaning_out,
            "slots": {k: [v["es"] for v in s["values"][:5]] for k, s in self.slots.items()},
            "micro_drills": micro_drills,
            "due_total": due_total,
            "transferred_known": transferred_known,
            "shared_chunk_count": len(shared_chunks & set(self.chunks.keys())),
            "stage_completions": STORE.get_stage_completions(),
            "settings": STORE.get_settings(),
        }


def load_scenes() -> tuple[dict[str, Scene], set[str]]:
    scenes = {key: Scene(key, cfile, run, icon) for key, cfile, run, icon in SCENE_DEFS}
    chunk_scene_counts: dict[str, int] = {}
    for sc in scenes.values():
        for cid in sc.chunks:
            chunk_scene_counts[cid] = chunk_scene_counts.get(cid, 0) + 1
    shared = {cid for cid, n in chunk_scene_counts.items() if n > 1}
    return scenes, shared


SCENES, SHARED_CHUNKS = load_scenes()


# ---------------------------------------------------------------- Stage A grading

def grade_drill(
    scene: Scene,
    item_id: str,
    transcript: str,
    *,
    variant_id: str | None = None,
    onset_ms: int | None = None,
    quiet: bool = False,
    asr_steered: bool = False,
    asr_gap: float | None = None,
    commit_srs: bool = True,
    used_replay: bool = False,
    hinted: int = 0,
    debug: bool = False,
) -> dict[str, Any]:
    """`debug` (off by default; changes nothing else) adds "judge_debug" to the result: which path
    graded the answer ("no_speech" | "exact" | "cache" | "judge") and, when the judge was asked,
    the exact request sent (model, state, questions) and its raw reply. Never keys or headers."""
    item = scene.get_item_variant(item_id, variant_id)
    normalized = norm(transcript)
    coupled = is_coupled(item)
    # Filled by the judge call when `debug` is on
    judge_trace: dict[str, Any] | None = {} if debug else None
    judge_path = "no_speech"
    if not normalized:
        if coupled:
            # Silence says nothing about whether the cue was understood: no comprehension verdict
            comp_chunks, comp_codes = coupled_comp_targets(scene, item)
            extra = {
                "coupled": True,
                "addressed_stimulus": None,
                "comp_verdict": None,
                "prod_verdict": None,
                "comp_chunks": comp_chunks,
                "comp_codes": comp_codes,
            }
        else:
            extra = {}
        return {
            **extra,
            "verdict": "red",
            "reason": "no_speech",
            "partial": False,
            "failed": [],
            "meaning": {},
            "expected_chunks": [],
            "alternate_chunks": [],
            "target": _target(item),
            "fsrs_updates": [],
            "cached": False,
            "ms": 0,
            "cost": 0.0,
            **({"judge_debug": {"path": "no_speech", "called": False}} if debug else {}),
        }

    cache_key = f"{GRADE_CACHE_VERSION}|{scene.key}|{item_id}|{variant_id or ''}|{normalized}"
    prod = item["kind"] == "prod"
    accepted = scene.accepted_answers(item)
    exact = normalized in {norm(a) for a in accepted}
    cached_payload = None if exact else STORE.get_grade_cache(cache_key)

    if exact:
        judge_path = "exact"
        # Word-for-word an authored correct answer: no judge call needed.
        codes = item["meaning_codes"] if prod else []
        expected, alternate = [], []
        if prod:
            for cid in scene.match_chunks(transcript, set(codes), allow_fuzzy=False):
                (expected if cid in item["chunk_ids"] else alternate).append(cid)
            # An accepted shorter alternative ("Mediano" for "Mediano, por favor") only earns
            # credit for the meanings it actually contains.
            said = set(scene.codes_for(expected + alternate))
            if normalized != norm(item["target_es"]) and said:
                codes = [c for c in codes if c in said]
        result = {
            "verdict": "green",
            "reason": None,
            "partial": False,
            "exact": True,
            "same_meaning": 1.0,
            "right_lang": 1.0,
            "grammar": 2.0 if prod else None,
            "meaning": {
                c: {"p": 1.0, "pass": True, "description": scene.meaning[c]["description"]} for c in codes
            },
            "failed": [],
            "expected_chunks": expected,
            "alternate_chunks": alternate,
            "target": _target(item),
            "ms": 0,
            "cost": 0.0,
            "cached": False,
        }
        if coupled:
            # An authored answer to the cue addresses it by construction
            slot = _stimulus_cfg(item).get("expected_slot") or "addressed"
            comp_chunks, comp_codes = coupled_comp_targets(scene, item)
            result.update({
                "coupled": True,
                "addressed_stimulus": {"pass": True, "choice": slot, "p": 1.0, "expected": slot},
                "comp_verdict": "green",
                "prod_verdict": "green",
                "comp_chunks": comp_chunks,
                "comp_codes": comp_codes,
            })
    elif cached_payload is not None:
        judge_path = "cache"
        result = {**cached_payload, "cached": True, "ms": 0, "cost": 0.0}
    elif item["kind"] == "comp_q":
        judge_path = "judge"
        result = _grade_comprehension_question(item, transcript, accepted, trace=judge_trace)
        STORE.set_grade_cache(cache_key, result)
    else:
        judge_path = "judge"
        answer_lang = "Spanish" if prod else "English"
        state = {
            "task": (
                "The learner was asked to respond to the prompt in Spanish."
                if prod
                else "The learner heard the prompt in Spanish and was asked to say what it means in English."
            ),
            "prompt": item["prompt_en"] if prod else item["text_es"],
            "reference_answers": accepted[:6],
            "learner_answer": transcript,
        }
        sc_cfg = _stimulus_cfg(item)
        slot_choices = {
            str(k): str(v) for k, v in (sc_cfg.get("slot_choices") or {}).items()
        } if isinstance(sc_cfg.get("slot_choices"), dict) else {}
        expected_slot = sc_cfg.get("expected_slot") or ""
        if coupled:
            state["task"] = (
                "The character said npc_said. The learner replied in Spanish, answering from their plan "
                "(learner_state)."
            )
            state["npc_said"] = item.get("cue_es", "")
            state["stimulus_summary"] = sc_cfg.get("stimulus_summary", "")
            state["learner_state"] = format_learner_state(item.get("state_card"))
        questions: dict[str, Any] = {
            "same_meaning": {
                "type": "noul",
                "instructions": MEANING_INSTRUCTIONS_PROD if prod else MEANING_INSTRUCTIONS_COMP,
            },
            "right_lang": {
                "type": "noul",
                "instructions": f"Is learner_answer spoken in {answer_lang}? Ignore proper names and loanwords.",
            },
        }
        if prod:
            questions["grammar"] = {
                "type": "score",
                "instructions": "Rate the grammar and naturalness of learner_answer as Spanish. Ignore punctuation and capitalisation.",
                "criteria": GRAMMAR_CRITERIA,
            }
            for i, code in enumerate(item["meaning_codes"]):
                questions[f"m{i}"] = {
                    "type": "noul",
                    "instructions": scene.meaning[code]["grading_prompt"]
                    + " Judge learner_answer only, by meaning; ignore grammar mistakes.",
                }
        if coupled:
            # Same batched call: no extra round-trip for the comprehension half
            if slot_choices:
                questions["addressed_stimulus"] = {
                    "type": "choice",
                    "instructions": ADDRESSED_CHOICE_INSTRUCTIONS,
                    "criteria": slot_choices,
                }
            else:
                questions["addressed_stimulus"] = {"type": "noul", "instructions": ADDRESSED_NOUL_INSTRUCTIONS}

        answers, _tokens, seconds, cost = oc.call_jev(state, questions, trace=judge_trace)

        same = float(answers["same_meaning"]["noul"])
        lang = float(answers["right_lang"]["noul"])
        grammar = float(answers["grammar"]["score"]) if prod else None
        meaning = {}
        if prod:
            for i, code in enumerate(item["meaning_codes"]):
                p = float(answers[f"m{i}"]["noul"])
                meaning[code] = {
                    "p": round(p, 2),
                    "pass": p >= PASS_AT,
                    "description": scene.meaning[code]["description"],
                }
        failed = [c for c, v in meaning.items() if not v["pass"]]

        # $0 deterministic number guardrail
        number_ok = True
        if prod and numbers_in(norm(item["target_es"])):
            number_ok = numbers_in(norm(item["target_es"])) == numbers_in(normalized)

        # Meaning passes outright, or on a borderline score when every meaning code of the item
        # was independently confirmed (the codes alone are too coarse to carry specifics).
        codes_confirm = bool(meaning) and all(v["p"] >= CODE_STRONG_AT for v in meaning.values())
        same_ok = same >= PASS_AT or (same >= SAME_SOFT_AT and codes_confirm)

        reason = None
        if lang < LANG_AT:
            reason = "wrong_language"
        elif not number_ok:
            reason = "number"
        elif not same_ok:
            reason = "meaning"
        passed = reason is None
        partial = passed and bool(failed)
        verdict = "red" if not passed else ("yellow" if partial or (prod and grammar is not None and grammar < YELLOW_BELOW) else "green")

        coupled_fields: dict[str, Any] = {}
        if coupled:
            addressed = _addressed_stimulus(answers.get("addressed_stimulus") or {}, slot_choices, expected_slot, same)
            comp_chunks, comp_codes = coupled_comp_targets(scene, item)
            # 2x2: comprehension (did the answer address the cue?) x production (was it said right?)
            if lang < LANG_AT:
                comp_verdict = "green" if addressed["pass"] else "red"
                prod_verdict = "red"
            elif not addressed["pass"]:
                reason, verdict, partial = "comprehension_mismatch", "red", False
                comp_verdict = "red"
                prod_verdict = "green" if (same_ok and number_ok) else "red"
            else:
                comp_verdict = "green"
                prod_verdict = verdict
            passed = reason is None
            coupled_fields = {
                "coupled": True,
                "addressed_stimulus": addressed,
                "comp_verdict": comp_verdict,
                "prod_verdict": prod_verdict,
                "comp_chunks": comp_chunks,
                "comp_codes": comp_codes,
            }

        # Gated local F: scan (regex + 1-char Levenshtein fallback ONLY after Jev confirms M:)
        expected, alternate = [], []
        if passed and prod:
            passed_codes = {c for c, v in meaning.items() if v["pass"]}
            for cid in scene.match_chunks(transcript, passed_codes, allow_fuzzy=True):
                (expected if cid in item["chunk_ids"] else alternate).append(cid)

        result = {
            "verdict": verdict,
            "reason": reason,
            "partial": partial,
            "exact": False,
            "same_meaning": round(same, 2),
            "right_lang": round(lang, 2),
            "grammar": None if grammar is None else round(grammar, 2),
            "meaning": meaning,
            "failed": failed,
            "expected_chunks": expected,
            "alternate_chunks": alternate,
            "target": _target(item),
            "ms": round(seconds * 1000),
            "cost": cost,
            "cached": False,
            **coupled_fields,
        }
        STORE.set_grade_cache(cache_key, result)

    judge_debug: dict[str, Any] | None = None
    if debug:
        # Kept out of `result` until the end, so it is never cached with the verdict. The trace of
        # a judge call is kept beside the cached verdict, so a later cache hit can still show the
        # call that produced it.
        trace_key = "debug|" + cache_key
        if judge_path == "judge" and judge_trace:
            STORE.set_grade_cache(trace_key, judge_trace)
        elif judge_path == "cache":
            judge_trace = STORE.get_grade_cache(trace_key) or {}
        judge_debug = {
            "path": judge_path,
            "called": judge_path == "judge",
            **({"earlier_call": True} if judge_path == "cache" and judge_trace else {}),
            **(judge_trace or {}),
            "thresholds": {
                "pass_at": PASS_AT, "lang_at": LANG_AT, "same_soft_at": SAME_SOFT_AT,
                "code_strong_at": CODE_STRONG_AT, "yellow_below": YELLOW_BELOW,
            },
        }

    # Apply Stage A Credit Matrix into FSRS-6 ONLY on green/yellow (red defers until learner
    # confirms mistake vs "Misheard me — retry" so ASR errors never penalize FSRS!)
    fsrs_updates: list[dict[str, Any]] = []
    complexity = int(item.get("complexity", 1))
    load_w = LOAD_WEIGHTS.get(complexity, 1.0) * (0.5 if quiet else 1.0)
    thresh_ms = ONSET_THRESHOLD_MS.get(complexity, 2500)

    if commit_srs and result.get("coupled") and result.get("comp_verdict") == "green":
        # They understood the cue: credit "c" even when the production half is red, unless the
        # cue was replayed or a hint was shown (then the understanding is not their own).
        if not used_replay and int(hinted or 0) == 0:
            rating_c = rating_from_grade("green", onset_ms=onset_ms, threshold_ms=thresh_ms)
            fsrs_updates += STORE.apply_review(result.get("comp_codes") or [], "c", rating_c, load_weight=load_w)
            fsrs_updates += STORE.apply_review(result.get("comp_chunks") or [], "c", rating_c, load_weight=load_w)

    if commit_srs and result["verdict"] != "red":
        rating = rating_from_grade(result["verdict"], onset_ms=onset_ms, threshold_ms=thresh_ms, partial=result["partial"])

        if prod:
            passed_m = [c for c, v in result["meaning"].items() if v["pass"]]
            # Credit passed M: codes
            fsrs_updates += STORE.apply_review(passed_m, "p", rating, load_weight=load_w, onset_ms=onset_ms)
            # Credit matched expected + alternate F: chunks (leave unmatched expected F: untouched!)
            matched_f = list(result["expected_chunks"]) + list(result["alternate_chunks"])
            fsrs_updates += STORE.apply_review(matched_f, "p", rating, load_weight=load_w, onset_ms=onset_ms)
            # Partial failure: penalize ONLY the specific failed M: codes
            if result["failed"]:
                fsrs_updates += STORE.apply_review(result["failed"], "p", AGAIN, load_weight=load_w)
            # Clear passed chunks from post-roleplay micro-drill queue
            if matched_f:
                STORE.clear_micro_drills(scene.key, matched_f)
        else:
            fsrs_updates += STORE.apply_review(item.get("meaning_codes", []), "c", rating, load_weight=load_w)
            fsrs_updates += STORE.apply_review(item.get("chunk_ids", []), "c", rating, load_weight=load_w)

        STORE.log_attempt(
            scene.key,
            item_id,
            item["kind"],
            result["verdict"],
            onset_ms=onset_ms,
            asr_steered=asr_steered,
            asr_gap=asr_gap,
        )

    return {
        **result,
        "fsrs_updates": [
            {
                "node_id": u["node_id"],
                "trace": u["trace"],
                "stability": u["stability"],
                "state": u["state"],
                "mastery": card_mastery(u)["score"],
                "automaticity_capped": card_mastery(u)["automaticity_capped"],
            }
            for u in fsrs_updates
        ],
        **({"judge_debug": judge_debug} if judge_debug is not None else {}),
    }


def _grade_comprehension_question(
    item: dict[str, Any], transcript: str, accepted: list[str], trace: dict[str, Any] | None = None
) -> dict[str, Any]:
    """Jev check of an English answer to a question about a Spanish conversation the learner heard."""
    state = {
        "task": "The learner listened to a short Spanish conversation and answered a comprehension question about it in English.",
        "spanish_conversation": item.get("dialogue_es") or item.get("text_es") or "",
        "question": item["question_en"],
        "reference_answers": accepted[:6],
        "learner_answer": transcript,
    }
    questions = {
        "same_meaning": {"type": "noul", "instructions": COMP_Q_MEANING_INSTRUCTIONS},
        "right_lang": {"type": "noul", "instructions": COMP_Q_LANG_INSTRUCTIONS},
    }
    answers, _tokens, seconds, cost = oc.call_jev(state, questions, trace=trace)
    same = float(answers["same_meaning"]["noul"])
    lang = float(answers["right_lang"]["noul"])
    reason = "wrong_language" if lang < LANG_AT else "meaning" if same < PASS_AT else None
    return {
        "verdict": "red" if reason else "green",
        "reason": reason,
        "partial": False,
        "exact": False,
        "same_meaning": round(same, 2),
        "right_lang": round(lang, 2),
        "grammar": None,
        "meaning": {},
        "failed": [],
        "expected_chunks": [],
        "alternate_chunks": [],
        "target": _target(item),
        "ms": round(seconds * 1000),
        "cost": cost,
        "cached": False,
    }


def _target(item: dict[str, Any]) -> str:
    if item["kind"] == "prod":
        return item["target_es"]
    # "comp" (say what a line means) and "comp_q" (answer a question about a conversation)
    return item["english_gloss"]


# ---------------------------------------------------------------- coupled (Rung 2) items

def is_coupled(item: dict[str, Any]) -> bool:
    """A production item answered to a character's cue: graded on comprehension and production."""
    return item.get("kind") == "prod" and bool(item.get("coupled") or item.get("stimulus_check"))


def _stimulus_cfg(item: dict[str, Any]) -> dict[str, Any]:
    cfg = item.get("stimulus_check")
    return cfg if isinstance(cfg, dict) else {}


def coupled_comp_targets(scene: Scene, item: dict[str, Any]) -> tuple[list[str], list[str]]:
    """What a coupled item credits (or penalises) on the "c" trace: the cue's chunks plus any
    readback-mismatch chunks, and the cue's meaning codes, limited to what the scene defines."""
    cfg = _stimulus_cfg(item)
    chunks: list[str] = []
    for cid in list(item.get("cue_chunks") or []) + list(item.get("mismatch_chunks") or cfg.get("mismatch_chunks") or []):
        if cid in scene.chunks and cid not in chunks:
            chunks.append(cid)
    codes: list[str] = []
    for c in scene._known_codes(item.get("cue_codes")):
        if c not in codes:
            codes.append(c)
    return chunks, codes


def format_learner_state(card: Any) -> str:
    """A compact one-line rendering of a Pocket State Card for the judge."""
    if not isinstance(card, dict):
        return ""
    parts = []
    for bucket in ("facts", "stances", "agenda"):
        tags = [
            f"{t.get('slot', '?')}={t.get('label', '')}" for t in card.get(bucket) or [] if isinstance(t, dict)
        ]
        if tags:
            parts.append(f"{bucket}: " + ", ".join(tags))
    return "; ".join(parts)


def _addressed_stimulus(
    answer: dict[str, Any], slot_choices: dict[str, str], expected_slot: str, same: float,
) -> dict[str, Any]:
    if slot_choices:
        choice = str(answer.get("choice") or "")
        p = float(answer.get("confidence", 0.0) or 0.0)
        ok = bool(expected_slot) and choice == expected_slot and (
            p >= STIMULUS_CHOICE_AT or same >= STIMULUS_SAME_FALLBACK_AT
        )
        return {"pass": ok, "choice": choice, "p": round(p, 2), "expected": expected_slot}
    p = float(answer.get("noul", 0.0) or 0.0)
    ok = p >= STIMULUS_NOUL_AT
    slot = expected_slot or "addressed"
    return {"pass": ok, "choice": slot if ok else "not_addressed", "p": round(p, 2), "expected": slot}


def penalty_repair(scene: Scene, item_id: str, trace: str) -> dict[str, Any] | None:
    """After a confirmed miss on a coupled item, what to practise next.

    "c" (they did not follow the cue): a hear_check on the missed cue chunk when one exists,
    else a listen on the cue chunks. "p" (they followed it but could not say it): the item's chunks.
    """
    item = scene.items.get(item_id)
    if not item or not is_coupled(item):
        return None
    if trace == "c":
        comp_chunks, _codes = coupled_comp_targets(scene, item)
        for tap in scene.tap_items:
            if tap.get("tap_type") == "hear_check" and set(tap.get("chunk_ids") or []) & set(comp_chunks):
                return {"type": "hear_check", "item_id": tap["id"], "chunk_ids": comp_chunks}
        return {"type": "listen", "chunk_ids": comp_chunks}
    return {"type": "production", "item_id": item_id, "chunk_ids": list(item.get("chunk_ids") or [])}


# ---------------------------------------------------------------- Stage B roleplay

MISSION_COMPLICATIONS = ("always", "never", "auto")


def normalize_mission(scene: Scene, mission: Any) -> dict[str, Any] | None:
    """A mission card for an open roleplay, or None.

    Accepts a mission id (string) or a dict with `mission_id`/`id`, `title`, `brief`,
    `complication` ("always" | "never" | "auto") and `focus_slots`. Fields the caller leaves out
    are taken from the scene's authored mission of that id, when there is one.
    """
    if isinstance(mission, str):
        mission = {"mission_id": mission}
    if not isinstance(mission, dict):
        return None
    mid = mission.get("mission_id") or mission.get("id")
    authored = scene.missions_by_id.get(mid, {}) if mid else {}
    merged = {**authored, **{k: v for k, v in mission.items() if v is not None}}
    complication = merged.get("complication") or "auto"
    focus = merged.get("focus_slots") or []
    out: dict[str, Any] = {
        "complication": complication if complication in MISSION_COMPLICATIONS else "auto",
        "focus_slots": [s for s in focus if isinstance(s, str)] if isinstance(focus, list) else [],
    }
    if mid:
        out["mission_id"] = mid
    for k in ("title", "brief", "lesson_id"):
        if merged.get(k):
            out[k] = merged[k]
    if isinstance(merged.get("state_card"), dict):
        out["state_card"] = merged["state_card"]
    if isinstance(merged.get("initial_blackboard"), dict) and merged["initial_blackboard"]:
        out["initial_blackboard"] = dict(merged["initial_blackboard"])
    return out


def normalize_micro_exchange(scene: Scene, mx: Any) -> dict[str, Any] | None:
    """A Rung 3 micro-exchange card (a 2-3 turn slice of the roleplay), or None.

    Accepts an id (string) or a dict with `micro_exchange_id`/`id`; fields left out are taken from
    the scene's authored micro-exchange. Shaped like a mission card (complication, focus_slots,
    title, brief, state_card) plus `micro_exchange_id` and `initial_blackboard`, the slots already
    settled when the slice opens.
    """
    if isinstance(mx, str):
        mx = {"micro_exchange_id": mx}
    if not isinstance(mx, dict):
        return None
    xid = mx.get("micro_exchange_id") or mx.get("id")
    authored = scene.micro_exchanges_by_id.get(xid, {}) if xid else {}
    merged = {**authored, **{k: v for k, v in mx.items() if v is not None}}
    # A micro-exchange is a short practice slice: no surprise complication unless it asks for one
    merged.setdefault("complication", "never")
    card = normalize_mission(scene, {k: v for k, v in merged.items() if k not in ("id", "mission_id")})
    if card is None:
        return None
    if xid:
        card["micro_exchange_id"] = xid
    for k in ("required_chunks", "cue_chunks"):
        if isinstance(merged.get(k), list):
            card[k] = [c for c in merged[k] if isinstance(c, str)]
    return card


def _coerce_blackboard(skeleton: dict[str, Any], bb: dict[str, Any] | None) -> dict[str, Any]:
    """Blackboard values typed like the scene's slots ("drink_ordered": "un_capuchino" on a
    boolean slot means the drink is ordered)."""
    types = {s["name"]: s.get("type", "string") for s in skeleton.get("blackboard_slots", [])}
    out: dict[str, Any] = {}
    for k, v in (bb or {}).items():
        if types.get(k) == "boolean" and not isinstance(v, bool):
            v = not (v is None or str(v).strip().lower() in ("", "false", "0", "no", "none"))
        out[k] = v
    return out


class TutorSession(RoleplaySession):
    """RoleplaySession with FSRS mastery-weighted NPC selection, live goal tracking, and active-beat ASR steering."""

    def __init__(
        self,
        scene: Scene,
        mode: str,
        comp_mastery: dict[str, int],
        pacing: dict[str, Any] | None = None,
        mission: dict[str, Any] | None = None,
        initial_blackboard: dict[str, Any] | None = None,
        micro_exchange: Any = None,
    ):
        self.scene_obj = scene
        self.mode = mode  # "mini" | "full" | "testout"
        self.mastery = comp_mastery or {}
        # What each chunk costs this learner to hear ("listen") and to say ("speak"), with the
        # budgets a line should stay under. Sent by the phone; None keeps the older mastery weighting.
        self.pacing = pacing or None
        # Optional mission card: what this conversation is about (see `normalize_mission`), or a
        # micro-exchange card (a short slice entered mid-scene, see `normalize_micro_exchange`)
        if micro_exchange is not None:
            self.mission = normalize_micro_exchange(scene, micro_exchange)
        else:
            self.mission = normalize_mission(scene, mission)
        # Slots already settled when the conversation opens (the card's, overridden by the caller's)
        bb = {**((self.mission or {}).get("initial_blackboard") or {}), **(initial_blackboard or {})}
        self.initial_blackboard = _coerce_blackboard(scene.raw["skeleton"], bb)
        self.picked_utts: list[dict[str, Any]] = []
        self.last_npc_chunks: list[str] = []
        self.last_npc_codes: list[str] = []
        self.routed_beats: list[str] = []
        wanted = (self.mission or {}).get("complication", "auto")
        if wanted == "always":
            complication = mode == "full"
        elif wanted == "never":
            complication = False
        else:
            fits = bool(self.pacing.get("complication_ok", True)) if self.pacing else True
            complication = (mode == "full") and fits and (random.random() < 0.45)
        super().__init__(scene.raw, trigger_out_of_stock=complication, seed=None)
        if not complication:
            self.fired_npc_beats += [b for b in self.beats if "out_of_stock" in b or "unavailable" in b]
        if self.initial_blackboard:
            self.blackboard.update(self.initial_blackboard)
        self.goals: list[dict[str, Any]] = []
        self._plan_goals()
        self._focus_goals()
        if self.initial_blackboard:
            # What the slice opens with already settled is not a goal of it
            open_goals = [g for g in self.goals if self.blackboard.get(g["slot"]) not in g["values"]]
            if open_goals:
                self.goals = open_goals

    def start(self):
        """Open on the first character beat that fits the blackboard and is still to be asked.

        Without an initial blackboard this is the scene's greeting, as before; a micro-exchange
        entering mid-scene opens on the first question its settled slots lead to (never one this
        conversation decided to skip)."""
        if self.initial_blackboard:
            for b in self.npc_beats:
                bid = b["beat_id"]
                if self.is_side_beat(bid) or b.get("beat_type") == "non_advancing_side_beat":
                    continue
                if bid in self.fired_npc_beats or not self.preconditions_met(b):
                    continue
                if bid == "npc_ask_size" and not self.ask_size:
                    continue
                self.apply_effects(bid)
                utt = self._pick_npc_utterance(bid)
                self.last_npc_beat_id = bid
                self.last_npc_text = utt["text_es"]
                self.fired_npc_beats.append(bid)
                entry = {
                    "turn": 0,
                    "speaker": "npc",
                    "beat_id": bid,
                    "text_es": utt["text_es"],
                    "english_gloss": utt.get("english_gloss", ""),
                    "dialect": utt.get("dialect", ""),
                    "blackboard_after": copy.deepcopy(self.blackboard),
                }
                self.history.append(entry)
                return entry
        return super().start()

    def _focus_goals(self) -> None:
        """A mission that names the slots it is about keeps only those goals (when any are planned)."""
        focus = (self.mission or {}).get("focus_slots") or []
        if not focus:
            return
        kept = [g for g in self.goals if g["slot"] in focus]
        if kept:
            self.goals = kept

    # ---- what this conversation asks of this learner

    @staticmethod
    def _complication(bid: str) -> bool:
        return "out_of_stock" in bid or "unavailable" in bid

    def _line_chunks(self, utt: dict[str, Any]) -> list[str]:
        return self.scene_obj.annotated.get(utt.get("utt_id"), {}).get("chunk_ids", [])

    def _answers_to(self, npc_beat_id: str) -> list[str]:
        """The advancing learner beats that answer a character's beat."""
        return [
            b for b in (self.beats.get(npc_beat_id, {}).get("next_beat_candidates") or [])
            if b in self.beats and self.beats[b]["speaker"] == "learner" and not self.is_side_beat(b)
        ]

    def _can_follow(self, npc_beat_id: str) -> bool:
        """The character has a way of saying this made only of phrases the learner has met."""
        if not self.pacing:
            return True
        unheard = set(self.pacing.get("untouched") or [])
        utts = self.utterances_by_beat.get(npc_beat_id) or []
        return not utts or any(not (set(self._line_chunks(u)) & unheard) for u in utts)

    def _can_say(self, learner_beat_ids: list[str]) -> bool:
        """One of these beats has a line made only of phrases the learner has been taught to say."""
        if not self.pacing or "unsaid" not in self.pacing:
            return True
        unsaid = set(self.pacing.get("unsaid") or [])
        utts = [u for b in learner_beat_ids for u in (self.utterances_by_beat.get(b) or [])]
        return not utts or any(not (set(self._line_chunks(u)) & unsaid) for u in utts)

    def _asks_for(self, npc_beat_id: str) -> list[str]:
        """The blackboard slots a character's question is asking the learner to settle."""
        beat = self.beats[npc_beat_id]
        answers = self._answers_to(npc_beat_id)
        # The last exchange (thanks and goodbye) is not a goal
        if not answers or all(not self.beats[a].get("next_beat_candidates") for a in answers):
            return []
        initial = self._initial
        sets = [
            {k for k, v in (self.beats[a].get("state_effects") or {}).items() if v != initial.get(k)}
            for a in answers
        ]
        # Not what the character settles by asking ("bill presented")
        own = {
            k for k, v in (beat.get("state_effects") or {}).items()
            if any((self.beats[a].get("state_effects") or {}).get(k) == v for a in answers)
        }
        every = set().union(*sets) - own
        # What the question itself is waiting on ("size not decided yet")
        asked = [k for k, v in (beat.get("preconditions") or {}).items() if k in every and v == initial.get(k)]
        if not asked:
            # Otherwise what any answer to it settles ("something ordered")
            common = set.intersection(*sets) - own
            asked = [s["name"] for s in self.skeleton.get("blackboard_slots", []) if s["name"] in common]
        return asked

    def _plan_goals(self) -> None:
        """Fit the conversation to what the learner knows.

        A question the character could ask but does not have to (size, milk, for here or to go) is
        only asked when the learner has met a way of asking it and has been taught an answer;
        otherwise the character skips it. The goals are then what the remaining questions ask for,
        so nothing is listed that the learner has no words for, and the conversation is over once
        they are all settled.
        """
        self._initial = {
            s["name"]: _parse_slot_value(s.get("initial"), s.get("type", "string"))
            for s in self.skeleton.get("blackboard_slots", [])
        }
        setters: dict[str, set[str]] = {}
        values: dict[str, list[Any]] = {}
        for b in self.learner_beats:
            if self.is_side_beat(b["beat_id"]):
                continue
            for k, v in (b.get("state_effects") or {}).items():
                if v != self._initial.get(k):
                    setters.setdefault(k, set()).add(b["beat_id"])
                    if v not in values.setdefault(k, []):
                        values[k].append(v)

        def effects(beat_id: str) -> dict[str, Any]:
            return self.beats[beat_id].get("state_effects") or {}

        def settlers(slot: str, answers: list[str]) -> list[str]:
            """The answers that settle `slot` to a goal value ("nothing else" closes the order;
            "a croissant too" does not), else any learner beat in the scene that does."""
            own = [a for a in answers if effects(a).get(slot) in values.get(slot, [])]
            return own or sorted(setters.get(slot, set()))

        # Slots the learner has no taught line to settle and no character line settles either:
        # a question that waits on one ("for here or to go?" once the order is complete) cannot come up.
        npc_settles = {
            k for nb in self.npc_beats for k, v in (nb.get("state_effects") or {}).items()
            if v != self._initial.get(k)
        }
        stuck = {k for k in setters if k not in npc_settles and not self._can_say(sorted(setters[k]))}

        def reachable(beat_id: str) -> bool:
            pre = self.beats[beat_id].get("preconditions") or {}
            return not any(k in stuck and v not in ("any", None) and v != self._initial.get(k) for k, v in pre.items())

        goals: list[str] = []
        unsettled: list[tuple[str, str]] = []  # (required question, slot) the learner cannot settle
        for bid in self.beat_order:
            b = self.beats[bid]
            if b["speaker"] != "npc" or self.is_side_beat(bid) or self._complication(bid):
                continue
            if self.mode != "full" and self.scene_obj.beat_ix[bid] >= MINI_GOAL_INTERACTIONS:
                continue
            if not reachable(bid):
                continue
            answers = self._answers_to(bid)
            optional = b.get("frequency", "always") != "always"
            asked = self._asks_for(bid)
            sayable = [g for g in asked if self._can_say(settlers(g, answers))]
            can_answer = bool(sayable) if asked else self._can_say(answers)
            if optional and answers and not (self._can_follow(bid) and can_answer):
                if bid not in self.fired_npc_beats:
                    self.fired_npc_beats.append(bid)  # never asked in this conversation
                continue
            if asked and not sayable:
                # A question that has to come up, but nothing the learner can say settles it
                unsettled.append((bid, asked[0]))
                continue
            goals += [s for s in sayable if s not in goals]

        if goals:
            # Skip those questions: the character never asks what the learner cannot answer
            for bid, _slot in unsettled:
                if bid not in self.fired_npc_beats:
                    self.fired_npc_beats.append(bid)
        elif unsettled:
            # Never an empty conversation: keep one goal, preferring a slot some taught line settles
            bid, slot = next(
                ((q, s) for q, s in unsettled if self._can_say(sorted(setters.get(s, set())))), unsettled[0],
            )
            goals = [slot]
            for q, _s in unsettled:
                if q != bid and q not in self.fired_npc_beats:
                    self.fired_npc_beats.append(q)
        # A slot that another goal always settles on the way ("item ordered" once a drink is) is not listed twice
        kept = [
            g for i, g in enumerate(goals)
            if not any(
                h != g and setters.get(h) and setters[h] <= setters.get(g, set())
                and (setters[h] != setters.get(g) or j < i)
                for j, h in enumerate(goals)
            )
        ]
        self.goals = [{"slot": g, "values": values.get(g, [])} for g in kept]

    def goals_met(self) -> bool:
        return bool(self.goals) and all(self.blackboard.get(g["slot"]) in g["values"] for g in self.goals)

    def is_closing(self, npc_beat_id: str) -> bool:
        """A line that asks nothing more of the learner than a goodbye, so it can end the conversation."""
        bid = (npc_beat_id or "").split("+")[-1]
        if bid not in self.beats or self.is_side_beat(bid):
            return False
        return all(not self.beats[a].get("next_beat_candidates") for a in self._answers_to(bid))

    def _line_load(self, chunk_ids: list[str], skill: str) -> float | None:
        """Load of a line for this learner (None when none of its chunks are priced)."""
        p = self.pacing or {}
        costs = p.get(skill) or {}
        known = [c for c in chunk_ids if c in costs]
        if not known:
            return None
        factor = float(p.get("listen_factor", 0.6) if skill == "listen" else p.get("talk_factor", 1.4))
        return factor * (sum(float(costs[c]) for c in known) + float(p.get("join", 0.5)) * (len(known) - 1))

    def _pick_npc_utterance(self, beat_id: str) -> dict[str, Any]:
        utts = self.utterances_by_beat.get(beat_id, [])
        if not utts:
            return super()._pick_npc_utterance(beat_id)
        budget = float((self.pacing or {}).get("budget_listen") or 0)
        untouched = set((self.pacing or {}).get("untouched") or [])

        def chunks(u: dict[str, Any]) -> list[str]:
            return self.scene_obj.annotated.get(u["utt_id"], {}).get("chunk_ids", [])

        if untouched:
            # Keep to the ways of saying this that use the fewest phrases the learner has never
            # met: none at all whenever the character has such a line.
            fewest = min(len(set(chunks(u)) & untouched) for u in utts)
            utts = [u for u in utts if len(set(chunks(u)) & untouched) == fewest]
        if budget > 0:
            # ...and, among those, to the ones within the learner's listening budget
            within = [u for u in utts if (self._line_load(chunks(u), "listen") or 0) <= budget]
            utts = within or [min(utts, key=lambda u: self._line_load(chunks(u), "listen") or 0)]
        weights = []
        for u in utts:
            cids = chunks(u)
            load = self._line_load(cids, "listen") if budget > 0 else None
            if load is not None:
                # The fullest line the learner can follow is the likeliest
                weights.append(0.5 + load / budget)
                continue
            if budget > 0:
                weights.append(0.5)
                continue
            m = sum(self.mastery.get(c, 0) for c in cids) / len(cids) if cids else 0
            weights.append((100 - max(0, min(100, m))) + 15)
        u = self.rng.choices(utts, weights=weights)[0]
        self.picked_utts.append(u)
        return u

    def _select_next_npc_beat(self, primary_beat_id: str, triggered_bundles: list[str]):
        b = self.beats.get(primary_beat_id, {})
        if b and not self.is_side_beat(primary_beat_id) and not b.get("next_beat_candidates"):
            self.finished = True
            return None
        return super()._select_next_npc_beat(primary_beat_id, triggered_bundles)

    def npc_payload(self, reply: dict[str, Any]) -> dict[str, Any]:
        cids, codes = [], []
        for u in self.picked_utts:
            ann = self.scene_obj.annotated.get(u["utt_id"], {})
            cids += [c for c in ann.get("chunk_ids", []) if c not in cids]
            codes += [c for c in ann.get("meaning_codes", []) if c not in codes]
        self.last_npc_chunks = cids
        self.last_npc_codes = codes
        return {
            "beat_id": reply["beat_id"],
            "text_es": reply["text_es"],
            "english_gloss": reply.get("english_gloss", ""),
            "chunk_ids": cids,
            "meaning_codes": codes,
        }

    def active_learner_beats(self) -> list[str]:
        """Return currently eligible advancing learner beats + active side beats (for dynamic ASR steering)."""
        def open_advancing(bid: str) -> bool:
            b = self.beats.get(bid)
            if not b or b["speaker"] != "learner" or self.is_side_beat(bid) or not self.preconditions_met(b):
                return False
            eff = b.get("state_effects") or {}
            return not (eff and all(self.blackboard.get(k) == v for k, v in eff.items()))

        last = self.beats.get((self.last_npc_beat_id or "").split("+")[-1], {})
        primary = [b for b in (last.get("next_beat_candidates") or []) if open_advancing(b)]
        others = [b for b in self.beat_order if open_advancing(b) and b not in primary]
        # Include top eligible advancing beats + core repair side beats
        active = primary + others[:4]
        for sb in self.side_beat_ids:
            if "repeat" in sb or "moment" in sb or sb in (last.get("next_beat_candidates") or []):
                if sb not in active:
                    active.append(sb)
        return active

    def steering_context(self) -> dict[str, Any]:
        """Build dynamic Parakeet ASR steering context strictly from currently eligible scene beats."""
        active = self.active_learner_beats()
        expected: list[str] = []
        boost: list[str] = []
        for bid in active:
            meta = self.scene_obj.beat_asr_steering.get(bid) or {}
            for line in (meta.get("expected_es") or [])[:5]:
                if line not in expected:
                    expected.append(line)
            for bp in meta.get("boost_phrases") or []:
                if bp not in boost:
                    boost.append(bp)
            if not meta.get("expected_es"):
                for u in (self.utterances_by_beat.get(bid) or [])[:2]:
                    if u["text_es"] not in expected:
                        expected.append(u["text_es"])
        for bp in self.scene_obj.scene_boost_phrases[:35]:
            if bp not in boost:
                boost.append(bp)
        return {
            "expected": expected[:28],
            "confusables": [],
            "boost_phrases": boost[:55],
            "homophone_pairs": self.scene_obj.homophone_pairs,
        }

    def suggestions(self) -> list[dict[str, Any]]:
        active = [b for b in self.active_learner_beats() if not self.is_side_beat(b)]
        if getattr(self, "goals", None):
            # Of the answers to the character's last line, suggest first one that settles a goal
            # still open, and one the learner has been taught to say
            last = self.beats.get((self.last_npc_beat_id or "").split("+")[-1], {})
            answers = [b for b in active if b in (last.get("next_beat_candidates") or [])]
            open_goals = {g["slot"]: g["values"] for g in self.goals if self.blackboard.get(g["slot"]) not in g["values"]}

            def rank(bid: str) -> tuple[int, int]:
                eff = self.beats[bid].get("state_effects") or {}
                settles = any(k in open_goals and v in open_goals[k] for k, v in eff.items())
                return (0 if settles else 1, 0 if self._can_say([bid]) else 1)

            answers.sort(key=rank)
            active = answers + [b for b in active if b not in answers]
        out = []
        for bid in active[:2]:
            utts = self.utterances_by_beat.get(bid) or []
            if utts:
                tip = utts[0]
                if self.pacing:
                    # Suggest the line that is easiest for this learner to say
                    unsaid = set(self.pacing.get("unsaid") or [])

                    def cost(u: dict[str, Any]) -> float:
                        cids = self.scene_obj.annotated.get(u["utt_id"], {}).get("chunk_ids", [])
                        load = self._line_load(cids, "speak")
                        # A line with a phrase the learner was never taught to say comes last
                        return (99.0 if load is None else load) + 100.0 * len(set(cids) & unsaid)

                    tip = min(utts, key=cost)
                ann = self.scene_obj.annotated.get(tip["utt_id"], {})
                out.append({
                    "beat_id": bid,
                    "text_es": tip["text_es"],
                    "english_gloss": tip["english_gloss"],
                    "chunk_ids": ann.get("chunk_ids", []),
                })
        return out

    def goal_checks(self) -> list[dict[str, Any]]:
        """Compact blackboard progress indicators for the live UI."""
        checks = []
        if getattr(self, "goals", None):
            # Only what this conversation asks of this learner; it ends when all are done
            for g in self.goals:
                val = self.blackboard.get(g["slot"])
                checks.append({
                    "slot": g["slot"], "label": g["slot"].replace("_", " "), "value": val,
                    "done": val in g["values"], "goal": True,
                })
            return checks
        for slot in self.skeleton.get("blackboard_slots", []):
            name = slot["name"]
            val = self.blackboard.get(name)
            init = slot.get("initial")
            done = val not in (False, None, "none", "undecided", "unselected", "unset", init)
            checks.append({
                "slot": name,
                "label": name.replace("_", " "),
                "value": val,
                "done": done,
            })
        return checks

    def mini_goal_reached(self, npc_beat_id: str) -> bool:
        bid = npc_beat_id.split("+")[-1]
        return bid in self.beats and not self.is_side_beat(bid) and self.scene_obj.beat_ix[bid] >= MINI_GOAL_INTERACTIONS


SESSIONS: dict[str, TutorSession] = {}


def _register_lexicons() -> None:
    """Teach the ASR language lock every word the lessons use, per language."""
    es_keys = {"text_es", "target_es", "expected_es", "boost_phrases", "npc_es", "accepted_es", "closing_es", "cue_es"}
    en_keys = {
        "english_gloss", "english", "prompt_en", "accepted_en", "answer_en", "npc_en", "closing_en",
        "cue_en", "question_en",
    }

    def walk(node: Any) -> None:
        if isinstance(node, dict):
            for k, v in node.items():
                lang = "es" if k in es_keys else "en" if k in en_keys else None
                if lang:
                    lang_lex.register(lang, [v] if isinstance(v, str) else [x for x in (v or []) if isinstance(x, str)])
                else:
                    walk(v)
        elif isinstance(node, list):
            for v in node:
                walk(v)

    for sc in SCENES.values():
        walk(sc.raw)
        for vals in (sc.raw.get("slots") or {}).values():
            if isinstance(vals, list):
                lang_lex.register("es", [v for v in vals if isinstance(v, str)])
        taps = list(sc.tap_items) + [t["step2"] for t in sc.tap_items if isinstance(t.get("step2"), dict)]
        for it in list(sc.curriculum_items) + taps:
            expected = (it.get("asr_steering") or {}).get("expected") or []
            lang_lex.register("es" if it["kind"] == "prod" else "en", expected)


_register_lexicons()
SESSIONS_LOCK = threading.Lock()


def roleplay_start(
    scene: Scene,
    mode: str,
    *,
    mission: Any = None,
    micro_exchange: Any = None,
    initial_blackboard: dict[str, Any] | None = None,
) -> dict[str, Any]:
    all_cards = STORE.get_all_cards()
    now = time.time()
    comp_mastery = {
        cid: card_mastery(all_cards.get((cid, "c")), now=now)["score"]
        for cid in scene.chunks
    }
    sess = TutorSession(
        scene, mode, comp_mastery, mission=mission, micro_exchange=micro_exchange,
        initial_blackboard=initial_blackboard if isinstance(initial_blackboard, dict) else None,
    )
    opening = sess.start()
    sid = uuid.uuid4().hex
    with SESSIONS_LOCK:
        if len(SESSIONS) > 200:
            SESSIONS.clear()
        SESSIONS[sid] = sess
    extra: dict[str, Any] = {}
    if sess.mission:
        extra["mission"] = sess.mission
        if sess.mission.get("micro_exchange_id"):
            extra["micro_exchange"] = sess.mission
        if sess.mission.get("state_card"):
            extra["state_card"] = sess.mission["state_card"]
    return {
        **extra,
        "session": sid,
        "mode": mode,
        "npc": sess.npc_payload(opening),
        "suggestions": sess.suggestions(),
        "goal_checks": sess.goal_checks(),
        "active_expected_count": len(sess.steering_context()["expected"]),
        "finished": False,
    }


def roleplay_step(
    sid: str,
    transcript: str,
    *,
    onset_ms: int | None = None,
    rung: int = 0,
    quiet: bool = False,
) -> dict[str, Any]:
    sess = SESSIONS[sid]
    prev_npc_chunks = list(sess.last_npc_chunks)
    prev_npc_codes = list(sess.last_npc_codes)
    prev_suggestions = sess.suggestions()

    if not norm(transcript):
        return {
            "status": "NO_SPEECH",
            "npc": {**FALLBACK_LINE, "beat_id": "fallback", "chunk_ids": [], "meaning_codes": []},
            "fallback": True,
            "finished": False,
            "suggestions": prev_suggestions,
            "goal_checks": sess.goal_checks(),
            "learner_chunks": [],
            "micro_drills_added": [],
            "debug": {},
        }

    sess.picked_utts = []
    rec = sess.step(transcript)
    routed = rec["status"] == "ROUTED"
    reply = rec["npc_reply"]
    finished = sess.finished

    if reply and sess.mode in ("mini", "testout") and routed and sess.mini_goal_reached(reply["beat_id"]):
        finished, reply = True, None
    if routed and not finished and sess.goals_met():
        # Everything the conversation asked for is settled: it ends here, on the character's
        # reply if that is a closing line and not another question
        finished = True
        if reply and not sess.is_closing(reply["beat_id"]):
            reply = None

    fallback = not finished and reply is None
    npc = None
    if reply:
        npc = sess.npc_payload(reply)
    elif fallback:
        npc = {**FALLBACK_LINE, "beat_id": "fallback", "chunk_ids": [], "meaning_codes": []}

    # FSRS-6 credit + stuck-ladder micro-drill logging (handoff §4 Stage B, §5, §6)
    load_w = LOAD_WEIGHTS.get("full", 1.3) * (0.5 if quiet else 1.0)
    learner_chunks = sess.scene_obj.match_chunks(transcript, allow_fuzzy=True) if routed else []
    micro_added: list[str] = []

    if routed:
        sess.routed_beats.append(rec["picked"])
        prod_rating = HARD if rung >= 3 else (GOOD if (onset_ms is None or onset_ms <= 3000) else HARD)
        if learner_chunks:
            STORE.apply_review(learner_chunks, "p", prod_rating, load_weight=load_w, onset_ms=onset_ms)
            STORE.apply_review(sess.scene_obj.codes_for(learner_chunks), "p", prod_rating, load_weight=load_w, onset_ms=onset_ms)
            STORE.clear_micro_drills(sess.scene_obj.key, learner_chunks)
        # Implicit comprehension credit when learner responds appropriately with rung == 0
        if rung == 0:
            STORE.apply_review(prev_npc_chunks, "c", GOOD, load_weight=load_w)
            STORE.apply_review(prev_npc_codes, "c", GOOD, load_weight=load_w)
        STORE.log_attempt(sess.scene_obj.key, f"rp:{rec['picked']}", "roleplay", "green", onset_ms=onset_ms)
    else:
        STORE.log_attempt(sess.scene_obj.key, f"rp:{rec['picked']}", "roleplay", "red", onset_ms=onset_ms)

    # Stuck-state ladder rung >= 2 schedules post-scene micro-drills (handoff §5)
    if rung >= 2 and prev_npc_chunks:
        STORE.enqueue_micro_drills(sess.scene_obj.key, prev_npc_chunks, rung)
        micro_added += prev_npc_chunks
    if rung >= 4 and prev_suggestions:
        tip_chunks = prev_suggestions[0].get("chunk_ids") or []
        if tip_chunks:
            STORE.enqueue_micro_drills(sess.scene_obj.key, tip_chunks, rung)
            micro_added += [c for c in tip_chunks if c not in micro_added]

    # Mark completion & Challenge-First Test-Out bonus credit
    testout_unlocked = 0
    if finished:
        stage_key = "mini" if sess.mode in ("mini", "testout") else "full"
        STORE.mark_stage_done(sess.scene_obj.key, stage_key)
        if sess.mode == "testout" and len(sess.routed_beats) >= 2:
            # Non-beginner tested out cleanly: grant GOOD FSRS baseline to Tier 1 chunks so scheduler jumps ahead!
            t1_chunks = list({
                cid
                for it in sess.scene_obj.curriculum_items
                if it["kind"] == "prod" and it.get("tier") == 1
                for cid in it.get("chunk_ids", [])
            })
            STORE.apply_review(t1_chunks, "p", GOOD, load_weight=1.0)
            STORE.apply_review(sess.scene_obj.codes_for(t1_chunks), "p", GOOD, load_weight=1.0)
            STORE.mark_stage_done(sess.scene_obj.key, "tier1")
            testout_unlocked = len(t1_chunks)

    return {
        "status": rec["status"],
        "npc": npc,
        "fallback": fallback,
        "finished": finished,
        "suggestions": [] if finished else sess.suggestions(),
        "goal_checks": sess.goal_checks(),
        "learner_chunks": learner_chunks,
        "micro_drills_added": micro_added,
        "testout_unlocked": testout_unlocked,
        "debug": {
            "picked": rec["picked"],
            "confidence": rec["confidence"],
            "bundles": rec["triggered_bundles"],
            "sides": rec["triggered_sides"],
            "flags": rec["flags"],
            "effects": rec["effects_applied"],
            "ms": round(rec["latency_s"] * 1000),
            "cost": rec["cost_usd"],
            "session_cost": sess.total_jev_cost,
        },
    }


# ---------------------------------------------------------------- HTTP Server

MIME = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".svg": "image/svg+xml",
    ".json": "application/json; charset=utf-8",
    ".glb": "model/gltf-binary",
    ".m4a": "audio/mp4",
}


def _prefer_ipv4() -> None:
    original = socket.getaddrinfo

    def ordered(*args, **kwargs):
        infos = original(*args, **kwargs)
        return sorted(infos, key=lambda info: info[0] != socket.AF_INET)

    socket.getaddrinfo = ordered


_prefer_ipv4()


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        sys.stderr.write("  %s\n" % (fmt % args))

    def _send(self, code: int, body: Any, ctype: str = "application/json; charset=utf-8", cache: str = "no-store"):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        url = urlparse(self.path)
        qs = parse_qs(url.query)

        if url.path == "/api/status":
            return self._send(200, {
                "asr": ASR_ENGINE.status(),
                "tts": TTS_ENGINE.status(),
                "judge_model": oc.DEFAULT_JEV_MODEL,
                "reviews_today": STORE.reviews_today(),
                "daily_review_cap": DAILY_REVIEW_CAP,
                "settings": STORE.get_settings(),
            })

        if url.path == "/api/tts":
            text = qs.get("text", [""])[0]
            try:
                return self._send(200, TTS_ENGINE.speak(text), "audio/wav", cache="private, max-age=86400")
            except Exception as e:
                return self._send(503, {"error": f"speech unavailable: {e}"})

        if url.path == "/api/scenes":
            all_cards = STORE.get_all_cards()
            now = time.time()
            STORE_PASSES = STORE.item_passes()
            out = []
            for s in SCENES.values():
                prod_ids = [c["chunk_id"] for c in s.prod_chunks]
                practised = sum(1 for cid in prod_ids if all_cards.get((cid, "p"), {}).get("reps", 0) > 0)
                due = sum(
                    1 for cid in prod_ids
                    if all_cards.get((cid, "p"), {}).get("reps", 0) > 0 and now >= float(all_cards[(cid, "p")].get("due", 0.0))
                )
                out.append({
                    "key": s.key,
                    "icon": s.icon,
                    "title": s.brief["title"],
                    "level": s.brief["learner_level"],
                    "setting": s.brief["setting"],
                    "goals": s.brief["learner_goals"],
                    "items_total": len(s.curriculum_items),
                    "items_passed": sum(1 for it in s.curriculum_items if STORE_PASSES.get(it["id"], 0) > 0),
                    "practised_chunks": practised,
                    "total_chunks": len(prod_ids),
                    "due_count": due,
                    "micro_drill_count": len(STORE.get_micro_drills(s.key)),
                })
            return self._send(200, out)

        if url.path == "/api/lesson":
            key = qs.get("scene", ["cafe"])[0]
            if key not in SCENES:
                return self._send(404, {"error": "unknown scene"})
            return self._send(200, SCENES[key].lesson_payload(STORE.get_all_cards(), SHARED_CHUNKS))

        if url.path == "/api/session/plan":
            key = qs.get("scene", ["cafe"])[0]
            if key not in SCENES:
                return self._send(404, {"error": "unknown scene"})
            mode = qs.get("mode", ["guided"])[0]
            tier = int(qs["tier"][0]) if "tier" in qs and qs["tier"][0].isdigit() else None
            max_items = int(qs.get("max_items", ["12"])[0])
            plan = build_session_plan(
                SCENES[key].curriculum_items,
                STORE.get_all_cards(),
                STORE.get_micro_drills(key),
                mode=mode,
                tier_filter=tier,
                reviews_done_today=STORE.reviews_today(),
                max_items=max_items,
            )
            return self._send(200, plan)

        if url.path == "/api/feed":
            key = qs.get("scene", ["cafe"])[0]
            if key not in SCENES:
                return self._send(404, {"error": "unknown scene"})
            sc = SCENES[key]
            exclude = {x for x in qs.get("exclude", [""])[0].split(",") if x}
            feed = build_feed(
                sc.curriculum_items,
                STORE.get_all_cards(),
                STORE.get_micro_drills(key),
                introduced=STORE.get_introduced(),
                item_passes=STORE.item_passes(),
                reply_cues=sc.reply_cues,
                stage_done=STORE.get_stage_completions(),
                scene_key=key,
                intro_new=STORE.get_settings().get("explainer_new", "before") == "before",
                exclude=exclude,
                batch=int(qs.get("batch", ["0"])[0] or 0),
                reviews_done_today=STORE.reviews_today(),
                n=max(1, min(12, int(qs.get("n", ["6"])[0] or 6))),
                recent_intro=set(STORE.recent_introduced(1)),
            )
            feed["reviews_today"] = STORE.reviews_today()
            return self._send(200, feed)

        # Animated character stage (clay-talking-heads build + assets), same-origin for the iframe
        if url.path.startswith("/clay/"):
            rel = url.path[len("/clay/"):]
            path = os.path.realpath(os.path.join(CLAY_DIR, rel))
            allowed = [os.path.realpath(os.path.join(CLAY_DIR, d)) + os.sep for d in ("dist", "assets")]
            if not any(path.startswith(a) for a in allowed) or not os.path.isfile(path):
                return self._send(404, {"error": "not found"})
            with open(path, "rb") as f:
                return self._send(
                    200,
                    f.read(),
                    MIME.get(os.path.splitext(path)[1], "application/octet-stream"),
                    cache="public, max-age=3600" if "/assets/" in url.path else "no-store",
                )

        rel = "index.html" if url.path == "/" else url.path.lstrip("/")
        path = os.path.realpath(os.path.join(STATIC_DIR, rel))
        if not path.startswith(os.path.realpath(STATIC_DIR) + os.sep) or not os.path.isfile(path):
            return self._send(404, {"error": "not found"})
        with open(path, "rb") as f:
            self._send(200, f.read(), MIME.get(os.path.splitext(path)[1], "application/octet-stream"))

    def do_POST(self):
        try:
            length = int(self.headers.get("Content-Length") or 0)
            if length > 16_000_000:
                return self._send(413, {"error": "request too large"})
            body = json.loads(self.rfile.read(length) or b"{}")
            path = urlparse(self.path).path

            if path in ("/api/transcribe", "/api/transcribe/partial"):
                settings = STORE.get_settings()
                margin = body.get("margin", settings.get("asr_margin", 6.0))
                expected = body.get("expected")
                confusables = body.get("confusables")
                boost_phrases = body.get("boost_phrases")
                homophones = None
                lead = float(body.get("lead", 0.0))
                lang = body.get("lang") if body.get("lang") in ("es", "en") else None

                if body.get("scene") and body.get("item_id"):
                    sc = SCENES[body["scene"]]
                    ctx = sc.steering_for_item(body["item_id"], body.get("variant_id"))
                    lang = "es" if sc.get_item_variant(body["item_id"], body.get("variant_id"))["kind"] == "prod" else "en"
                    expected = ctx["expected"]
                    confusables = ctx["confusables"]
                    boost_phrases = ctx["boost_phrases"]
                    homophones = ctx["homophone_pairs"]
                elif body.get("session") and body["session"] in SESSIONS:
                    ctx = SESSIONS[body["session"]].steering_context()
                    lang = "es"
                    expected = ctx["expected"]
                    confusables = ctx["confusables"]
                    boost_phrases = ctx["boost_phrases"]
                    homophones = ctx["homophone_pairs"]
                if not settings.get("asr_lang_lock", True):
                    lang = None

                if path == "/api/transcribe/partial":
                    return self._send(200, ASR_ENGINE.transcribe_partial(
                        body["audio"], lang=lang, expected_lines=expected, homophone_pairs=homophones, margin=margin,
                    ))

                res = ASR_ENGINE.transcribe(
                    body["audio"],
                    expected_lines=expected,
                    confusables=confusables,
                    boost_phrases=boost_phrases,
                    homophone_pairs=homophones,
                    margin=margin,
                    lead=lead,
                    enable_boost_proposal=bool(body.get("enable_boost", True)),
                    lang=lang,
                )
                # Keep every recording (with what was expected and what was heard) for later evals
                res["clip_id"] = clips.save(
                    body["audio"],
                    engine=res.get("engine", ASR_ENGINE.key),
                    kind="settle" if body.get("kind") == "settle" else "final",
                    lang=lang,
                    task={k: body.get(k) for k in ("scene", "item_id", "variant_id", "session", "intro_chunk") if body.get(k)},
                    expected=expected,
                    result=res,
                )
                return self._send(200, res)

            if path == "/api/clip/outcome":
                clips.outcome(body.get("clip_id"), **{k: body[k] for k in ("task", "passed", "expected", "heard") if k in body})
                return self._send(200, {"ok": True})

            if path == "/api/grade":
                g = grade_drill(
                    SCENES[body["scene"]],
                    body["item"],
                    body.get("transcript", ""),
                    variant_id=body.get("variant_id"),
                    onset_ms=body.get("onset_ms"),
                    quiet=bool(body.get("quiet", False)),
                    asr_steered=bool(body.get("asr_steered", False)),
                    asr_gap=body.get("asr_gap"),
                    commit_srs=bool(body.get("commit_srs", True)),
                    used_replay=bool(body.get("used_replay", False)),
                    hinted=int(body.get("hinted") or 0),
                )
                clips.outcome(
                    body.get("clip_id"), task="drill", scene=body["scene"], item=body["item"],
                    transcript=body.get("transcript", ""), verdict=g.get("verdict"), reason=g.get("reason"),
                    exact=g.get("exact"), target=g.get("target"),
                )
                return self._send(200, g)

            if path == "/api/srs/penalty":
                scene_key = body["scene"]
                item_id = body.get("item", "")
                trace = body.get("trace", "p")
                codes = list(body.get("codes") or [])
                load_w = float(body.get("load_weight", 1.0))
                updates = STORE.apply_review(codes, trace, AGAIN, load_weight=load_w)
                STORE.log_attempt(scene_key, item_id, "prod" if trace == "p" else "comp", "red")
                out: dict[str, Any] = {"updated": len(updates)}
                repair = penalty_repair(SCENES[scene_key], item_id, trace) if scene_key in SCENES else None
                if repair:
                    out["repair"] = repair
                return self._send(200, out)

            if path == "/api/roleplay/start":
                return self._send(200, roleplay_start(
                    SCENES[body["scene"]],
                    body.get("mode", "full"),
                    mission=body.get("mission"),
                    micro_exchange=body.get("micro_exchange") or body.get("micro_exchange_id"),
                    initial_blackboard=body.get("initial_blackboard"),
                ))

            if path == "/api/roleplay/step":
                r = roleplay_step(
                    body["session"],
                    body.get("transcript", ""),
                    onset_ms=body.get("onset_ms"),
                    rung=int(body.get("rung", 0)),
                    quiet=bool(body.get("quiet", False)),
                )
                clips.outcome(
                    body.get("clip_id"), task="conversation", session=body["session"],
                    transcript=body.get("transcript", ""), status=r.get("status"),
                    picked=(r.get("debug") or {}).get("picked"),
                )
                return self._send(200, r)

            if path == "/api/settings":
                if "asr_engine" in body:
                    if body["asr_engine"] not in ASR_ENGINES:
                        return self._send(400, {"error": "unknown speech model"})
                    # Unloads the current model before the new one starts loading
                    ASR_ENGINE.switch(body["asr_engine"])
                return self._send(200, STORE.update_settings(body))

            if path == "/api/intro/seen":
                STORE.mark_introduced([c for c in body.get("chunks") or [] if isinstance(c, str)])
                return self._send(200, {"ok": True})

            if path == "/api/stage/done":
                STORE.mark_stage_done(body["scene"], body["stage"])
                return self._send(200, {"ok": True})

            if path == "/api/progress/reset":
                STORE.reset_progress()
                return self._send(200, {"ok": True})

            return self._send(404, {"error": "not found"})
        except KeyError as e:
            self._send(400, {"error": f"missing or unknown: {e}"})
        except Exception as e:
            import traceback
            traceback.print_exc(file=sys.stderr)
            self._send(502, {"error": str(e)})


if __name__ == "__main__":
    oc._api_key()
    try:
        ASR_ENGINE.switch(STORE.get_settings().get("asr_engine", "parakeet"))
    except Exception as exc:  # a missing or broken engine falls back to Parakeet
        print(f"  speech model unavailable ({exc}); using Parakeet")
        STORE.update_settings({"asr_engine": "parakeet"})
        ASR_ENGINE.preload_async()
    TTS_ENGINE.preload_async()
    print(
        f"Habla server on http://localhost:{PORT}   "
        f"(ASR: {ASR_ENGINE.status()['label']} [loading], Judge: {oc.DEFAULT_JEV_MODEL})"
    )
    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()
