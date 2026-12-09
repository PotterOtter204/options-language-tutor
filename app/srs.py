"""FSRS-6 spaced repetition engine, 4-trace mastery model, and progressive session scheduler.

Implements the learning science architecture from `language_tutor_architecture_handoff.md`:
- FSRS-6 (21 default parameters, power-law forgetting curve, same-day review stability,
  target retention 0.90) tracked independently across 4 traces per global node:
    * `M:<code>:p` (Meaning production)
    * `M:<code>:c` (Meaning comprehension)
    * `F:<chunk>:p` (Form chunk production)
    * `F:<chunk>:c` (Form chunk comprehension)
- Task-load weighting: 0.6x isolated chunk -> 1.0x multi-chunk passage -> 1.3x roleplay
  (with 0.5x multiplier in Quiet Mode).
- Speech-onset latency as an automaticity metric: production mastery is capped at 80
  until rolling median onset latency drops below threshold (<2.0s isolated, <3.0s passage/roleplay).
- Composite-first review scheduling: selects passages/slot-swaps that refresh 3-5 due
  chunks at once, caps daily review debt, enforces simple->complex prerequisites,
  schedules post-scene micro-drills from roleplay stuck-ladder rungs, and interleaves
  fast comprehension wins every 2-3 production tasks to prevent vocal fatigue.
"""
from __future__ import annotations

import math
import time
from typing import Any

# Official open-spaced-repetition FSRS-6 default parameters (21 weights: w0..w20)
FSRS6_W = (
    0.212, 1.2931, 2.3065, 8.2956,
    6.4133, 0.8334, 3.0194, 0.001,
    1.8722, 0.1666, 0.796, 1.4835,
    0.0614, 0.2629, 1.6483, 0.6014,
    1.8729, 0.5425, 0.0912, 0.0658,
    0.1542,
)

DESIRED_RETENTION = 0.90
DECAY = -FSRS6_W[20]
FACTOR = (0.9 ** (1.0 / DECAY)) - 1.0  # Ensures R(t=S, S) == 0.90 exactly
SECONDS_PER_DAY = 86400.0

# FSRS ratings
AGAIN = 1
HARD = 2
GOOD = 3
EASY = 4

# Task-load weights (handoff §6)
LOAD_WEIGHTS = {
    1: 0.6,        # isolated chunk
    2: 0.85,       # overlapping 2-chunk buildup
    3: 1.0,        # full sentence / multi-chunk passage
    "mini": 1.3,   # mini-goal roleplay
    "full": 1.3,   # full roleplay
}

# Automaticity onset thresholds (ms)
ONSET_THRESHOLD_MS = {
    1: 2000,
    2: 2500,
    3: 3000,
    "mini": 3000,
    "full": 3000,
}

DAILY_REVIEW_CAP = 20


def clamp(val: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, val))


def retrievability(elapsed_days: float, stability: float) -> float:
    """FSRS-6 power-law forgetting curve R(t, S)."""
    if stability <= 0.0:
        return 0.0
    if elapsed_days <= 0.0:
        return 1.0
    return float((1.0 + FACTOR * elapsed_days / stability) ** DECAY)


def next_interval_days(stability: float, desired_retention: float = DESIRED_RETENTION) -> float:
    """Days until retrievability falls to `desired_retention`."""
    if stability <= 0.0:
        return 0.0
    raw = (stability / FACTOR) * ((desired_retention ** (1.0 / DECAY)) - 1.0)
    return max(0.05, min(3650.0, raw))


def _initial_difficulty(rating: int) -> float:
    w = FSRS6_W
    return clamp(w[4] - math.exp(w[5] * (rating - 1)) + 1.0, 1.0, 10.0)


def _initial_stability(rating: int) -> float:
    return max(0.1, FSRS6_W[rating - 1])


def new_card(node_id: str, trace: str) -> dict[str, Any]:
    return {
        "node_id": node_id,
        "trace": trace,          # "p" (production) or "c" (comprehension)
        "stability": 0.0,
        "difficulty": 5.0,
        "reps": 0,
        "lapses": 0,
        "last_review": 0.0,      # unix timestamp
        "due": 0.0,              # unix timestamp
        "state": "new",          # new | learning | review | relearning
        "median_onset_ms": None, # rolling onset latency for automaticity
        "onset_samples": [],     # last 5 onset ms measurements
        "last_rating": None,
    }


def review_card(
    card: dict[str, Any],
    rating: int,
    *,
    now: float | None = None,
    load_weight: float = 1.0,
    onset_ms: int | None = None,
) -> dict[str, Any]:
    """Apply one FSRS-6 review update with task-load weighting and onset tracking."""
    now = time.time() if now is None else float(now)
    w = FSRS6_W
    rating = int(clamp(rating, AGAIN, EASY))
    out = dict(card)
    reps = int(out.get("reps", 0))
    lapses = int(out.get("lapses", 0))
    s_old = float(out.get("stability", 0.0))
    d_old = float(out.get("difficulty", 5.0))
    last_rev = float(out.get("last_review", 0.0))

    if reps == 0 or s_old <= 0.0:
        d_new = _initial_difficulty(rating)
        s_base = _initial_stability(rating)
        # Apply task-load scaling to initial stability gain above minimum
        s_new = max(0.1, s_base * clamp(load_weight, 0.3, 1.5))
        if rating == AGAIN:
            lapses += 1
            state = "learning"
        else:
            state = "review" if rating >= GOOD else "learning"
    else:
        elapsed_days = max(0.0, (now - last_rev) / SECONDS_PER_DAY)
        r = retrievability(elapsed_days, s_old)

        # Difficulty update with FSRS-6 linear damping and mean reversion toward D0(Easy)
        delta_d = -w[6] * (rating - 3)
        d_lin = d_old + delta_d * ((10.0 - d_old) / 9.0)
        d0_easy = _initial_difficulty(EASY)
        d_new = clamp(w[7] * d0_easy + (1.0 - w[7]) * d_lin, 1.0, 10.0)

        if elapsed_days < 1.0:
            # FSRS-6 same-day short-term stability update
            s_raw = s_old * math.exp(w[17] * (rating - 3 + w[18])) * (s_old ** (-w[19]))
            if rating == AGAIN:
                lapses += 1
                s_new = max(0.1, min(s_old * 0.65, s_raw))
                state = "relearning"
            else:
                gain = max(0.0, s_raw - s_old) * clamp(load_weight, 0.3, 1.5)
                s_new = max(0.1, s_old + gain) if s_raw >= s_old else max(0.1, s_raw)
                state = "review"
        elif rating == AGAIN:
            lapses += 1
            s_forget = (
                w[11]
                * (d_new ** (-w[12]))
                * (((s_old + 1.0) ** w[13]) - 1.0)
                * math.exp(w[14] * (1.0 - r))
            )
            s_new = max(0.1, min(s_old, s_forget))
            state = "relearning"
        else:
            hard_pen = w[15] if rating == HARD else 1.0
            easy_bon = w[16] if rating == EASY else 1.0
            s_inc = (
                math.exp(w[8])
                * (11.0 - d_new)
                * (s_old ** (-w[9]))
                * (math.exp(w[10] * (1.0 - r)) - 1.0)
                * hard_pen
                * easy_bon
            )
            # Weight the stability gain by task load (0.6x isolated -> 1.0x passage -> 1.3x roleplay)
            s_new = max(0.1, s_old * (1.0 + s_inc * clamp(load_weight, 0.3, 1.5)))
            state = "review"

    if rating == AGAIN:
        # Short relearning step (10 minutes) so failed items resurface quickly
        interval_s = 600.0
    elif rating == HARD and reps == 0:
        interval_s = 1800.0
    else:
        interval_s = next_interval_days(s_new) * SECONDS_PER_DAY

    # Update rolling speech-onset latency for automaticity tracking
    samples = list(out.get("onset_samples") or [])
    if onset_ms is not None and onset_ms >= 0 and rating >= HARD:
        samples.append(int(onset_ms))
        samples = samples[-5:]
    med_onset = sorted(samples)[len(samples) // 2] if samples else out.get("median_onset_ms")

    out.update(
        {
            "stability": round(s_new, 4),
            "difficulty": round(d_new, 4),
            "reps": reps + 1,
            "lapses": lapses,
            "last_review": now,
            "due": now + interval_s,
            "state": state,
            "onset_samples": samples,
            "median_onset_ms": med_onset,
            "last_rating": rating,
        }
    )
    return out


def card_mastery(card: dict[str, Any] | None, *, now: float | None = None, onset_threshold_ms: int = 2500) -> dict[str, Any]:
    """Compute intuitive 0..100 mastery score, current retrievability, due state, and automaticity cap."""
    now = time.time() if now is None else float(now)
    if not card or card.get("reps", 0) == 0 or card.get("stability", 0.0) <= 0.0:
        return {
            "score": 0,
            "retrievability": 0.0,
            "stability_days": 0.0,
            "difficulty": 5.0,
            "due": False,
            "overdue_days": 0.0,
            "state": "new",
            "reps": 0,
            "lapses": 0,
            "median_onset_ms": None,
            "automaticity_capped": False,
        }

    s = float(card["stability"])
    last_rev = float(card.get("last_review", 0.0))
    elapsed_days = max(0.0, (now - last_rev) / SECONDS_PER_DAY)
    r = retrievability(elapsed_days, s)
    due_ts = float(card.get("due", 0.0))
    is_due = now >= due_ts
    overdue_days = max(0.0, (now - due_ts) / SECONDS_PER_DAY) if is_due else 0.0

    # Smooth stability-to-mastery curve combined with live retrievability
    stab_factor = 1.0 - math.exp(-s / 10.0)
    raw_score = 100.0 * stab_factor * (0.35 + 0.65 * r)
    # Give newly passed cards immediate visible progress (at least 18 on first pass)
    if card.get("reps", 0) > 0 and card.get("last_rating", 1) >= HARD:
        raw_score = max(raw_score, 18.0 * r)

    med_onset = card.get("median_onset_ms")
    capped = False
    if card.get("trace") == "p" and med_onset is not None and med_onset > onset_threshold_ms and raw_score > 80.0:
        raw_score = 80.0
        capped = True

    return {
        "score": int(round(clamp(raw_score, 0.0, 100.0))),
        "retrievability": round(r, 3),
        "stability_days": round(s, 2),
        "difficulty": round(float(card.get("difficulty", 5.0)), 2),
        "due": is_due,
        "overdue_days": round(overdue_days, 2),
        "state": card.get("state", "review"),
        "reps": int(card.get("reps", 0)),
        "lapses": int(card.get("lapses", 0)),
        "median_onset_ms": med_onset,
        "automaticity_capped": capped,
    }


def rating_from_grade(verdict: str, *, onset_ms: int | None, threshold_ms: int, partial: bool = False) -> int:
    """Map Stage A drill verdict + speech-onset latency to an FSRS-6 rating (1..4)."""
    if verdict == "red":
        return AGAIN
    if verdict == "yellow" or partial:
        return HARD
    if onset_ms is not None and onset_ms <= int(threshold_ms * 0.65):
        return EASY
    if onset_ms is not None and onset_ms > int(threshold_ms * 1.4):
        return HARD
    return GOOD


def build_session_plan(
    scene_items: list[dict[str, Any]],
    cards: dict[tuple[str, str], dict[str, Any]],
    micro_drill_chunks: list[str],
    *,
    mode: str = "guided",
    tier_filter: int | None = None,
    reviews_done_today: int = 0,
    max_items: int = 12,
    now: float | None = None,
) -> dict[str, Any]:
    """Build a logically ordered, FSRS-driven, simple->complex practice queue.

    Scheduling priority in `guided` mode:
      1. Post-scene micro-drills for chunks flagged by stuck-ladder rungs >= 2 in roleplay.
      2. Composite-first FSRS due reviews (preferring multi-chunk Tier 2-3 passages that
         refresh 2-5 due nodes at once!), respecting `DAILY_REVIEW_CAP`.
      3. Next unlearned items in strict simple -> complex prerequisite order (Tier 1 -> 2 -> 3 -> 4).
      4. Vocal-fatigue pacing: interleave a fast comprehension (`comp`) win every 2-3
         production (`prod`) prompts.
    """
    now = time.time() if now is None else float(now)

    def _trace(item: dict[str, Any]) -> str:
        return "p" if item["kind"] == "prod" else "c"

    def _node_keys(item: dict[str, Any]) -> list[tuple[str, str]]:
        tr = _trace(item)
        keys = [(cid, tr) for cid in item.get("chunk_ids", [])]
        keys += [(mc, tr) for mc in item.get("meaning_codes", [])]
        return keys

    def _is_chunk_known(cid: str) -> bool:
        c = cards.get((cid, "p"))
        return bool(c and c.get("reps", 0) > 0 and c.get("last_rating", 1) >= HARD)

    def _is_due(key: tuple[str, str]) -> bool:
        c = cards.get(key)
        return bool(c and c.get("reps", 0) > 0 and now >= float(c.get("due", 0.0)))

    def _is_unseen_item(item: dict[str, Any]) -> bool:
        tr = _trace(item)
        cids = item.get("chunk_ids", [])
        if not cids:
            return True
        return any((cid, tr) not in cards or cards[(cid, tr)].get("reps", 0) == 0 for cid in cids)

    def _prereqs_met(item: dict[str, Any], introduced_in_session: set[str]) -> bool:
        for pre in item.get("prerequisites", []):
            if not _is_chunk_known(pre) and pre not in introduced_in_session:
                return False
        return True

    # Filter pool if focused on a specific tier or comprehension-only mode
    if mode == "tier" and tier_filter is not None:
        pool = [it for it in scene_items if it.get("tier") == tier_filter]
        chosen = []
        for it in pool:
            chosen.append(_select_variant(it, cards, reason=f"Tier {tier_filter}"))
        return {
            "mode": mode,
            "tier": tier_filter,
            "items": chosen,
            "due_count": _count_due_nodes(scene_items, cards, now),
            "review_cap_remaining": max(0, DAILY_REVIEW_CAP - reviews_done_today),
            "micro_drill_count": len(micro_drill_chunks),
            "ready_for_mini_goal": _check_mini_goal_ready(scene_items, cards),
            "ready_for_roleplay": _check_roleplay_ready(scene_items, cards),
        }

    if mode == "comp_burst":
        pool = [it for it in scene_items if it["kind"] == "comp"]
        # Prioritize unseen or due comprehension lines
        pool.sort(key=lambda it: (0 if any(_is_due(k) for k in _node_keys(it)) else (1 if _is_unseen_item(it) else 2), it.get("tier", 1)))
        chosen = [_select_variant(it, cards, reason="Comprehension burst") for it in pool[:8]]
        return {
            "mode": mode,
            "items": chosen,
            "due_count": _count_due_nodes(scene_items, cards, now),
            "review_cap_remaining": max(0, DAILY_REVIEW_CAP - reviews_done_today),
            "micro_drill_count": len(micro_drill_chunks),
            "ready_for_mini_goal": _check_mini_goal_ready(scene_items, cards),
            "ready_for_roleplay": _check_roleplay_ready(scene_items, cards),
        }

    # --- GUIDED MODE: Composite FSRS + Simple -> Complex Progression + Vocal-Fatigue Pacing ---
    selected_prod: list[dict[str, Any]] = []
    selected_comp: list[dict[str, Any]] = []
    used_ids: set[str] = set()
    introduced_chunks: set[str] = set()
    budget_reviews = max(0, DAILY_REVIEW_CAP - reviews_done_today)

    prod_pool = [it for it in scene_items if it["kind"] == "prod"]
    comp_pool = [it for it in scene_items if it["kind"] == "comp"]

    # 1. Post-scene micro-drills from roleplay stuck-ladder rungs (up to 3 items)
    micro_set = set(micro_drill_chunks)
    if micro_set:
        micro_cands = [it for it in prod_pool if set(it.get("chunk_ids", [])) & micro_set]
        micro_cands.sort(key=lambda it: (it.get("complexity", 1), -len(set(it.get("chunk_ids", [])) & micro_set)))
        for it in micro_cands[:3]:
            if it["id"] not in used_ids:
                used_ids.add(it["id"])
                introduced_chunks.update(it.get("chunk_ids", []))
                selected_prod.append(_select_variant(it, cards, reason="Post-roleplay micro-drill"))

    # 2. Composite-first FSRS due reviews (greedy set cover over due F:/M: nodes!)
    due_prod_nodes = {
        k for it in prod_pool for k in _node_keys(it) if _is_due(k)
    }
    covered_due: set[tuple[str, str]] = set()
    reviews_picked = 0
    max_reviews_this_session = min(budget_reviews, 5)

    while due_prod_nodes - covered_due and reviews_picked < max_reviews_this_session:
        remaining = due_prod_nodes - covered_due
        best_it = None
        best_score = (0, 0, 0)
        for it in prod_pool:
            if it["id"] in used_ids:
                continue
            hit = set(_node_keys(it)) & remaining
            if not hit:
                continue
            # Prefer composite sentences covering multiple due nodes at once (handoff §6)
            composite_bonus = 1 if len(it.get("chunk_ids", [])) >= 2 else 0
            cand_score = (len(hit), composite_bonus, -it.get("tier", 1))
            if cand_score > best_score:
                best_score = cand_score
                best_it = it
        if best_it is None:
            break
        used_ids.add(best_it["id"])
        covered_due.update(set(_node_keys(best_it)) & remaining)
        introduced_chunks.update(best_it.get("chunk_ids", []))
        n_refreshed = best_score[0]
        label = f"FSRS review · refreshes {n_refreshed} due" if n_refreshed > 1 else "FSRS due review"
        selected_prod.append(_select_variant(best_it, cards, reason=label))
        reviews_picked += 1

    # 3. New items in strict simple -> complex order (Tier 1 -> 2 -> 3 -> 4, respecting prereqs)
    target_prod = max(6, max_items - 3)
    ordered_prod = sorted(prod_pool, key=lambda it: (it.get("tier", 1), it.get("complexity", 1)))
    for _pass in range(2):
        for it in ordered_prod:
            if len(selected_prod) >= target_prod:
                break
            if it["id"] in used_ids:
                continue
            if _pass == 0 and not _is_unseen_item(it):
                continue
            if not _prereqs_met(it, introduced_chunks):
                continue
            used_ids.add(it["id"])
            introduced_chunks.update(it.get("chunk_ids", []))
            tier = it.get("tier", 1)
            reason = f"New · Tier {tier}" if _is_unseen_item(it) else f"Reinforce · Tier {tier}"
            selected_prod.append(_select_variant(it, cards, reason=reason))

    # 4. Select fast comprehension wins (due first, then matching active tiers) for vocal-fatigue pacing
    active_max_tier = max((it.get("tier", 1) for it in selected_prod), default=1)
    comp_ranked = sorted(
        comp_pool,
        key=lambda it: (
            0 if any(_is_due(k) for k in _node_keys(it)) else 1,
            0 if it.get("tier", 1) <= active_max_tier else 1,
            0 if _is_unseen_item(it) else 1,
            it.get("tier", 1),
        ),
    )
    target_comp = min(len(comp_ranked), max(2, len(selected_prod) // 3))
    for it in comp_ranked[:target_comp]:
        is_due_c = any(_is_due(k) for k in _node_keys(it))
        reason = "FSRS listening review" if is_due_c else "Fast listening win"
        selected_comp.append(_select_variant(it, cards, reason=reason))

    # 5. Interleave 1 fast comprehension win after every 2-3 production tasks (handoff §6)
    interleaved: list[dict[str, Any]] = []
    c_idx = 0
    for p_idx, p_item in enumerate(selected_prod):
        interleaved.append(p_item)
        if (p_idx + 1) % 3 == 0 and c_idx < len(selected_comp):
            interleaved.append(selected_comp[c_idx])
            c_idx += 1
    while c_idx < len(selected_comp) and len(interleaved) < max_items:
        interleaved.append(selected_comp[c_idx])
        c_idx += 1

    return {
        "mode": mode,
        "items": interleaved[:max_items],
        "due_count": _count_due_nodes(scene_items, cards, now),
        "review_cap_remaining": max(0, DAILY_REVIEW_CAP - reviews_done_today),
        "micro_drill_count": len(micro_drill_chunks),
        "ready_for_mini_goal": _check_mini_goal_ready(scene_items, cards),
        "ready_for_roleplay": _check_roleplay_ready(scene_items, cards),
    }


def _select_variant(item: dict[str, Any], cards: dict[tuple[str, str], dict[str, Any]], *, reason: str) -> dict[str, Any]:
    """Pick a rotating dynamic slot variant on templated items based on total reps so reviews stay fresh."""
    out = dict(item)
    out["schedule_reason"] = reason
    variants = item.get("slot_variants") or []
    if variants and item["kind"] == "prod":
        total_reps = sum(cards.get((cid, "p"), {}).get("reps", 0) for cid in item.get("chunk_ids", []))
        chosen = variants[total_reps % len(variants)]
        out["active_variant_id"] = chosen.get("variant_id")
        out["prompt_en"] = chosen["prompt_en"]
        out["target_es"] = chosen["target_es"]
        out["slot_values"] = chosen.get("slot_values", {})
        base_steer = dict(item.get("asr_steering") or {})
        out["asr_steering"] = {
            "expected": chosen.get("expected_es") or base_steer.get("expected") or [chosen["target_es"]],
            "boost_phrases": base_steer.get("boost_phrases") or [],
            "confusables": chosen.get("confusables") or base_steer.get("confusables") or [],
        }
    return out


def _count_due_nodes(scene_items: list[dict[str, Any]], cards: dict[tuple[str, str], dict[str, Any]], now: float) -> int:
    seen_keys: set[tuple[str, str]] = set()
    for it in scene_items:
        tr = "p" if it["kind"] == "prod" else "c"
        for cid in it.get("chunk_ids", []):
            seen_keys.add((cid, tr))
    return sum(1 for k in seen_keys if k in cards and cards[k].get("reps", 0) > 0 and now >= float(cards[k].get("due", 0.0)))


def _check_mini_goal_ready(scene_items: list[dict[str, Any]], cards: dict[tuple[str, str], dict[str, Any]]) -> bool:
    t1_chunks = {cid for it in scene_items if it["kind"] == "prod" and it.get("tier") == 1 for cid in it.get("chunk_ids", [])}
    if not t1_chunks:
        return True
    known = sum(1 for cid in t1_chunks if cards.get((cid, "p"), {}).get("reps", 0) > 0)
    return (known / len(t1_chunks)) >= 0.70


def _check_roleplay_ready(scene_items: list[dict[str, Any]], cards: dict[tuple[str, str], dict[str, Any]]) -> bool:
    core_chunks = {cid for it in scene_items if it["kind"] == "prod" and it.get("tier", 1) <= 2 for cid in it.get("chunk_ids", [])}
    if not core_chunks:
        return True
    known = sum(1 for cid in core_chunks if cards.get((cid, "p"), {}).get("reps", 0) > 0)
    return (known / len(core_chunks)) >= 0.65


# ---------------------------------------------------------------- activity feed

def build_feed(
    scene_items: list[dict[str, Any]],
    cards: dict[tuple[str, str], dict[str, Any]],
    micro_drill_chunks: list[str],
    *,
    introduced: set[str],
    item_passes: dict[str, int],
    reply_cues: dict[str, dict[str, Any]],
    stage_done: dict[str, bool] | None = None,
    scene_key: str = "",
    intro_new: bool = True,
    exclude: set[str] | None = None,
    batch: int = 0,
    reviews_done_today: int = 0,
    n: int = 6,
    now: float | None = None,
    recent_intro: set[str] | None = None,
    max_intros: int = 3,
) -> dict[str, Any]:
    """Next batch of feed activities: intro / translate / listen / reply, then roleplay.

    Nothing is practised before it has been introduced, and nothing is retrieved straight after
    its introduction: a new item whose chunks are unseen only contributes `intro` activities
    (see it, hear it, say it) to this batch, and becomes a retrieval task in a later batch.
    Intros are woven between the retrieval tasks, and the retrieval of whatever was introduced
    last is pushed to the end of the batch.
    Retrieval order: roleplay repair drills, due reviews, new items in curriculum order, then the
    weakest known items. Progression is tracked per item (a logged pass), so an item answered
    with an accepted alternative wording still counts as done.
    """
    now = time.time() if now is None else float(now)
    exclude = exclude or set()
    stage_done = stage_done or {}
    by_id = {it["id"]: it for it in scene_items}

    def trace(it: dict[str, Any]) -> str:
        return "p" if it["kind"] == "prod" else "c"

    def reps(node: str, tr: str) -> int:
        return int(cards.get((node, tr), {}).get("reps", 0))

    def nodes(it: dict[str, Any]) -> list[tuple[str, str]]:
        tr = trace(it)
        return [(x, tr) for x in list(it.get("chunk_ids", [])) + list(it.get("meaning_codes", []))]

    def is_due(key: tuple[str, str]) -> bool:
        c = cards.get(key)
        return bool(c and c.get("reps", 0) > 0 and now >= float(c.get("due", 0.0)))

    def passed(it: dict[str, Any]) -> bool:
        if item_passes.get(it["id"], 0) > 0:
            return True
        cids = it.get("chunk_ids", [])
        return bool(cids) and all(reps(c, trace(it)) > 0 for c in cids)

    practised_chunks = {c for it in scene_items if item_passes.get(it["id"], 0) > 0 for c in it.get("chunk_ids", [])}

    def chunk_seen(cid: str) -> bool:
        return cid in introduced or cid in practised_chunks or reps(cid, "p") > 0 or reps(cid, "c") > 0

    picked: list[tuple[dict[str, Any], str]] = []
    used: set[str] = set()
    batch_chunks: set[str] = set()

    def take(it: dict[str, Any], reason: str) -> None:
        used.add(it["id"])
        batch_chunks.update(it.get("chunk_ids", []))
        picked.append((it, reason))

    # 1. Repair drills for chunks the learner got stuck on in a conversation
    micro = set(micro_drill_chunks)
    if micro:
        cands = [it for it in scene_items if it["kind"] == "prod" and set(it.get("chunk_ids", [])) & micro]
        cands.sort(key=lambda it: (it.get("complexity", 1), -len(set(it.get("chunk_ids", [])) & micro)))
        for it in cands[:2]:
            take(it, "Conversation repair")

    # 2. Due reviews, preferring items that refresh several due nodes at once
    budget = min(3, max(0, DAILY_REVIEW_CAP - reviews_done_today))
    due_nodes = {k for it in scene_items if passed(it) for k in nodes(it) if is_due(k)}
    covered: set[tuple[str, str]] = set()
    while budget > 0 and due_nodes - covered and len(picked) < n:
        best, best_score = None, (0, 0)
        for it in scene_items:
            if it["id"] in used or not passed(it):
                continue
            hit = set(nodes(it)) & (due_nodes - covered)
            score = (len(hit), -int(it["id"] in exclude))
            if hit and score > best_score:
                best, best_score = it, score
        if best is None:
            break
        covered |= set(nodes(best))
        take(best, "Review")
        budget -= 1

    # 3. New items in authored simple -> complex order
    def prereqs_met(it: dict[str, Any]) -> bool:
        return all(
            reps(p, "p") > 0 or p in practised_chunks or p in batch_chunks
            for p in it.get("prerequisites", [])
        )

    recent_intro = recent_intro or set()
    intro_chunks: list[str] = []
    intro_ahead: set[str] = set()

    def prereqs_introduced(it: dict[str, Any]) -> bool:
        return all(
            chunk_seen(p) or p in batch_chunks or p in intro_ahead or reps(p, "p") > 0
            for p in it.get("prerequisites", [])
        )

    new_left = [it for it in scene_items if not passed(it)]
    for it in new_left:
        if len(picked) >= n:
            break
        if it["id"] in used:
            continue
        fresh = [c for c in it.get("chunk_ids", []) if not chunk_seen(c)]
        if fresh and intro_new:
            # Not seen yet: introduce now, retrieve in a later batch
            todo = [c for c in fresh if c not in intro_ahead]
            if prereqs_introduced(it) and len(intro_chunks) + len(todo) <= max(max_intros, len(todo) if not intro_chunks else 0):
                intro_chunks.extend(todo)
                intro_ahead.update(todo)
            continue
        if prereqs_met(it):
            take(it, "New")

    # 4. Top up with the weakest known items (never the ones just practised)
    if len(picked) < n:
        def strength(it: dict[str, Any]) -> float:
            vals = [float(cards.get(k, {}).get("stability", 0.0)) for k in nodes(it)]
            return min(vals) if vals else 0.0

        rest = [it for it in scene_items if it["id"] not in used and it["id"] not in exclude and passed(it)]
        rest.sort(key=lambda it: (strength(it), -it.get("complexity", 1)))
        for it in rest[: n - len(picked)]:
            take(it, "Practice")

    # Emit activities, with intros for anything not yet seen
    activities: list[dict[str, Any]] = []
    intro_done: set[str] = set()

    def add_intro(chunk_ids: list[str]) -> None:
        fresh = [c for c in chunk_ids if not chunk_seen(c) and c not in intro_done]
        if fresh and intro_new:
            intro_done.update(fresh)
            activities.append({"type": "intro", "chunk_ids": fresh})

    drills: list[dict[str, Any]] = []
    for it, reason in picked:
        item = _select_variant(it, cards, reason=reason)
        pre = len(activities)
        add_intro(it.get("chunk_ids", []))  # only reviews / repairs of never-shown chunks get here
        fronted = activities[pre:]
        del activities[pre:]
        if it["kind"] == "comp":
            act = {"type": "listen", "item": item, "reason": reason}
        else:
            cue = reply_cues.get(it["id"])
            cue_item = by_id.get(cue["item_id"]) if cue else None
            cue_ready = bool(cue_item) and (passed(cue_item) or cue_item["id"] in used)
            if cue and cue_ready and reason != "New" and passed(it):
                act = {"type": "reply", "item": item, "reason": reason, "cue": cue}
            else:
                act = {"type": "translate", "item": item, "reason": reason}
        act["_fresh"] = reason == "New" and bool(set(it.get("chunk_ids", [])) & recent_intro)
        if fronted:
            act["_pre"] = fronted
        drills.append(act)

    # Whatever was introduced last is retrieved last
    drills.sort(key=lambda a: a["_fresh"])
    intros = [{"type": "intro", "chunk_ids": [c]} for c in intro_chunks]
    lead_with_intro = bool(intros) and (not drills or drills[0]["_fresh"])
    while drills or intros:
        if intros and (lead_with_intro or not drills):
            activities.append(intros.pop(0))
            lead_with_intro = False
            continue
        act = drills.pop(0)
        activities.extend(act.pop("_pre", []))
        act.pop("_fresh", None)
        activities.append(act)
        lead_with_intro = True

    # A live conversation once enough of the basics are in place
    ready_mini = _check_mini_goal_ready(scene_items, cards)
    ready_full = _check_roleplay_ready(scene_items, cards)
    mini_done = bool(stage_done.get(f"{scene_key}:mini"))
    full_done = bool(stage_done.get(f"{scene_key}:full"))
    roleplay = None
    if ready_full and mini_done and (not full_done or batch % 3 == 2):
        roleplay = "full"
    elif ready_mini and (not mini_done or (not ready_full and batch % 3 == 2)):
        roleplay = "mini"
    if roleplay and activities:
        activities.append({"type": "roleplay", "mode": roleplay})

    for i, a in enumerate(activities):
        a["aid"] = f"{batch}:{i}"

    return {
        "activities": activities,
        "due_count": _count_due_nodes(scene_items, cards, now),
        "items_total": len(scene_items),
        "items_passed": sum(1 for it in scene_items if passed(it)),
        "ready_for_mini_goal": ready_mini,
        "ready_for_roleplay": ready_full,
    }
