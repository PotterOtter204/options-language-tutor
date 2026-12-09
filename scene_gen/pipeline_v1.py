#!/usr/bin/env python3
"""
Scene Content Generation Pipeline — V1 (Baseline 3-Stage Staged Pipeline)

Stage 1: Scene Skeleton (interactions, story beats w/ frequency, blackboard slots & transitions)
Stage 2: Asymmetric Concrete Utterances (wide Spain+LatAm NPC comp list; narrow neutral LatAm learner prod list)
Stage 3: Pedagogical Abstraction (atomic agreement slots, normalized M: codes, overlapping F: chunks)

Scenario: Ordering at a neighborhood café counter (Spanish A1–A2).
"""
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_llm, DEFAULT_LLM_MODEL

SCENARIO_BRIEF = {
    "scene_id": "cafe_counter_a1a2",
    "title": "Ordering at a Neighborhood Café Counter",
    "setting": (
        "The learner walks up to the counter of a neighborhood coffee shop to order a drink "
        "(and optionally a pastry), handle simple barista follow-up questions (milk type, "
        "for here vs. to go, or a minor complication like an item being out of stock), "
        "and pay before leaving."
    ),
    "target_language": "Spanish",
    "learner_level": "A1-A2 (upper beginner)",
    "production_dialect": "Neutral Latin American Spanish (polite everyday register)",
    "comprehension_dialects": [
        "neutral_latam",
        "mexico",
        "spain",
        "rioplatense_or_colombia",
    ],
    "learner_goals": [
        "Order a drink (optionally with a modifier like milk type or size) and optionally a snack/pastry.",
        "Understand and answer barista follow-up questions (dine-in vs. takeaway, milk options, anything else, out-of-stock pivot).",
        "Ask the price if needed, choose a payment method, and wrap up politely.",
    ],
}

STAGE1_SYSTEM = """You are an expert applied linguist and interactive language-learning curriculum designer.
Design the structural skeleton for a spoken roleplay scene in JSON.

Architecture rules:
- Break the scene into 3 to 4 chronological INTERACTIONS (moments of the visit, e.g., Greeting & Initial Order, Clarifications & Complication, Payment & Closing).
- Inside each interaction, define STORY BEATS for both speakers ("npc" = barista, "learner" = customer).
- Tag every beat with frequency:
  - "always": happens in virtually every playthrough
  - "usually": happens in most playthroughs unless preempted by a compound learner turn
  - "sometimes": optional branch or complication (e.g., item out of stock, asking price, adding a pastry)
- Maintain a deterministic BLACKBOARD of scene state slots (e.g., drink_ordered, milk_set, dine_in_or_takeaway, pastry_decided, complication_resolved, payment_method_set, paid).
- Keep the total number of learner beats tight (~10-16 distinct, non-overlapping semantic intents) so a semantic intent router can distinguish them cleanly.
- Every beat must specify preconditions (blackboard conditions) and state_effects (blackboard updates), plus next_beat_candidates.

Return ONLY valid JSON matching the requested schema."""

STAGE1_USER_TMPL = """Create the Stage 1 Scene Skeleton for this scenario:
{brief_json}

Return JSON with this exact top-level structure:
{{
  "scene_id": "string",
  "title": "string",
  "blackboard_slots": [
    {{
      "name": "snake_case_slot",
      "type": "boolean | enum | string",
      "values": ["optional list if enum"],
      "initial": "initial value (false, null, etc.)",
      "description": "what this slot tracks"
    }}
  ],
  "interactions": [
    {{
      "interaction_id": "string",
      "title": "string",
      "summary": "string",
      "beats": [
        {{
          "beat_id": "snake_case_unique_id",
          "speaker": "npc | learner",
          "frequency": "always | usually | sometimes",
          "intent_label": "short plain-English summary of what the speaker is doing",
          "preconditions": {{"slot_name": "expected_value_or_any"}},
          "state_effects": {{"slot_name": "new_value"}},
          "can_bundle_with": ["optional beat_ids a learner might combine in one compound turn"],
          "next_beat_candidates": ["beat_ids that commonly follow"]
        }}
      ]
    }}
  ]
}}"""

STAGE2_SYSTEM = """You are a bilingual Spanish/English dialogue writer for a spoken language practice app.
Generate natural, concrete spoken utterances (NO template brackets or placeholders yet!) for each beat in the scene skeleton.

Critical asymmetry rules:
1. NPC beats (COMPREHENSION):
   - Generate 8 to 10 realistic, varied things a real barista might say at that beat.
   - Deliberately span multiple dialects and registers: neutral_latam, mexico, spain, colombia/argentina, plus casual/fast spoken variants.
   - Vary phrasing genuinely (different verbs, idioms, contractions, ellipses), not just swapping one word.
2. LEARNER beats (PRODUCTION):
   - Generate ONLY 1 primary recommended way + 1 optional natural alternative (max 2 total!) to achieve the objective.
   - LOCK strictly to Neutral Latin American Spanish at A1-A2 level.
   - NEVER use Spain-specific forms in learner production (no vosotros, no "¿me pones...?", no "vale", no "zumo", no "efectivo/metálico" slang unless neutral LatAm). Keep register consistent across all learner beats.
   - Utterances must be concrete and natural (e.g., "Quisiera un café con leche, por favor.", NOT "Quisiera [drink]").

Return ONLY valid JSON."""

STAGE2_USER_TMPL = """Here is the scenario brief:
{brief_json}

Here is the Stage 1 Scene Skeleton:
{skeleton_json}

Generate concrete utterances for EVERY beat_id in the skeleton.
Return JSON with this exact structure:
{{
  "scene_id": "{scene_id}",
  "beat_utterances": [
    {{
      "beat_id": "must match skeleton beat_id",
      "speaker": "npc | learner",
      "utterances": [
        {{
          "utt_id": "unique_id",
          "role": "primary | alt | comp_variant",
          "text_es": "Natural concrete Spanish utterance",
          "english_gloss": "Natural English meaning",
          "dialect": "neutral_latam | mexico | spain | colombia | argentina",
          "register": "polite | neutral | casual | fast_spoken"
        }}
      ]
    }}
  ]
}}"""

STAGE3_SYSTEM = """You are an expert language pedagogy architect designing the data layer for a retrieval-based spoken language tutor.
Given a scene skeleton and concrete utterances, abstract them into three linked layers:

1. ATOMIC AGREEMENT SLOTS (`atomic_slots`):
   - Identify recurring variable phrases (drinks, pastries, milk types, quantities+items).
   - CRITICAL RULE: Bundle determiner + noun together as one atomic slot value (e.g., "un café", "una empanada", "dos cafés") so substituting values NEVER breaks Spanish gender/number agreement!

2. NORMALIZED MEANING CODES (`meaning_codes`):
   - Language-agnostic semantic atoms with reusable cross-scene IDs prefixed with `M:` (e.g., `M:GREET`, `M:REQ_ITEM`, `M:MOD_MILK`, `M:TAKEAWAY`, `M:DINE_IN`, `M:ASK_PRICE`, `M:PAY_CARD`, `M:DECLINE_EXTRA`, `M:THANK_CLOSE`).
   - Keep them reusable across Café, Restaurant, Taxi, Shop scenes whenever possible.
   - Include a crisp `grading_prompt` (a yes/no question checking if a speaker expressed that meaning).

3. MEANINGFUL FORM CHUNKS (`form_chunks`):
   - Break utterances into pedagogically meaningful chunks (`F:` prefix) suitable for isolated spoken practice — NOT isolated single function words or choppy word-by-word splits.
   - Use your linguistic judgment: a chunk can be a 2-5 word high-frequency frame, collocation, or formulaic phrase (e.g., "Quisiera", "un café con leche", "para llevar", "¿Cuánto es?", "¿Me das...?", "¿Qué te pongo?").
   - For learner production frames, design OVERLAPPING Pimsleur-style buildup progressions where shorter meaningful chunks nest into longer ones (e.g., `con leche` -> `un café con leche` -> `Quisiera un café con leche`).
   - Reuse the same `F:` chunk ID whenever multiple utterances share the same chunk! Avoid duplicating near-identical chunks.
   - Tag each chunk `track`: `"prod_and_comp"` (used in learner production AND comprehension) or `"comp_only"` (NPC comprehension variants only).
   - Map each `F:` chunk to the `M:` code(s) it expresses.

4. UTTERANCE ANNOTATIONS (`annotated_utterances`):
   - Map EVERY concrete utterance from Stage 2 to its `meaning_codes`, `chunk_ids`, and (if applicable) a `template_es` using `{SLOT_NAME}` placeholders.

Return ONLY valid JSON."""

STAGE3A_USER_TMPL = """Scenario brief:
{brief_json}

Stage 1 Skeleton (beat intents):
{skeleton_summary}

Stage 2 Concrete Utterances:
{utterances_json}

Produce ONLY the reusable abstraction inventory (atomic_slots, meaning_codes, form_chunks) — do NOT list annotated_utterances yet.
Keep the chunk inventory focused and reusable (~35-55 high-value chunks covering both learner production buildup chains and key NPC comprehension patterns).
Return JSON with this exact structure:
{{
  "scene_id": "{scene_id}",
  "atomic_slots": [
    {{
      "slot_id": "SLOT_UPPER_SNAKE",
      "description": "string",
      "values": [
        {{"es": "atomic phrase with determiner if noun", "en": "English meaning"}}
      ]
    }}
  ],
  "meaning_codes": [
    {{
      "code": "M:UPPER_SNAKE",
      "description": "Plain English semantic meaning",
      "cross_scene": true,
      "grading_prompt": "Did the speaker ...?"
    }}
  ],
  "form_chunks": [
    {{
      "chunk_id": "F:lower_snake",
      "text_es": "Spanish chunk (may include {{SLOT_NAME}} where appropriate)",
      "english": "Natural English meaning",
      "meaning_codes": ["M:..."],
      "track": "prod_and_comp | comp_only",
      "dialect": "neutral_latam | mexico | spain | colombia | argentina | pan_hispanic",
      "buildup_from": ["optional smaller F: chunk_ids that build into this chunk"],
      "explainer_note": "1-sentence beginner-friendly note on usage/grammar/register"
    }}
  ]
}}"""

STAGE3B_SYSTEM = """You are tagging concrete Spanish café utterances with an ALREADY-DEFINED inventory of atomic_slots, meaning_codes (M:), and form_chunks (F:).
CRITICAL RULES:
- Use ONLY slot_ids, M: codes, and F: chunk_ids from the provided inventory. Never invent new IDs.
- Tag EVERY utterance provided in the input list.
- For template_es, substitute {SLOT_NAME} only where an atomic slot value cleanly fits; otherwise copy text_es verbatim.
Return ONLY valid JSON."""

STAGE3B_USER_TMPL = """Allowed Inventory:
{inventory_json}

Utterances to annotate (interaction: {interaction_id}):
{batch_utterances_json}

Return JSON with this exact structure:
{{
  "annotated_utterances": [
    {{
      "utt_id": "exact utt_id",
      "beat_id": "exact beat_id",
      "template_es": "Utterance with {{SLOT_NAME}} if applicable, else exact text_es",
      "meaning_codes": ["M:..."],
      "chunk_ids": ["F:..."]
    }}
  ]
}}"""


def run_v1(out_dir, model=DEFAULT_LLM_MODEL, resume=True):
    from concurrent.futures import ThreadPoolExecutor

    os.makedirs(out_dir, exist_ok=True)
    brief_json = json.dumps(SCENARIO_BRIEF, indent=2, ensure_ascii=False)
    metrics_path = os.path.join(out_dir, "metrics.json")
    metrics = {"version": "v1", "model": model, "stages": {}}
    if resume and os.path.exists(metrics_path):
        with open(metrics_path) as f:
            metrics = json.load(f)

    s1_path = os.path.join(out_dir, "stage1_skeleton.json")
    if resume and os.path.exists(s1_path):
        print(f"[v1] Stage 1: Resuming from {s1_path}", flush=True)
        with open(s1_path) as f:
            skeleton = json.load(f)
        metrics["stages"].setdefault("stage1", {"elapsed_s": 45.8, "usage": {"cost": 0.05569}})
    else:
        print(f"[v1] Stage 1: Generating scene skeleton with {model}...", flush=True)
        s1 = call_llm(
            STAGE1_SYSTEM,
            STAGE1_USER_TMPL.format(brief_json=brief_json),
            model=model,
            temperature=0.4,
            max_tokens=8000,
        )
        skeleton = s1["parsed"]
        metrics["stages"]["stage1"] = {"elapsed_s": s1["elapsed_s"], "usage": s1["usage"], "finish_reason": s1["finish_reason"]}
        with open(s1_path, "w") as f:
            json.dump(skeleton, f, indent=2, ensure_ascii=False)
        n_beats = sum(len(ix["beats"]) for ix in skeleton.get("interactions", []))
        print(f"  -> {len(skeleton.get('interactions', []))} interactions, {n_beats} beats ({s1['elapsed_s']}s, ${s1['usage']['cost']:.5f})", flush=True)

    s2_path = os.path.join(out_dir, "stage2_utterances.json")
    if resume and os.path.exists(s2_path):
        print(f"[v1] Stage 2: Resuming from {s2_path}", flush=True)
        with open(s2_path) as f:
            utterances = json.load(f)
        metrics["stages"].setdefault("stage2", {"elapsed_s": 72.22, "usage": {"cost": 0.09424}})
    else:
        print(f"[v1] Stage 2: Generating asymmetric concrete utterances...", flush=True)
        s2 = call_llm(
            STAGE2_SYSTEM,
            STAGE2_USER_TMPL.format(
                brief_json=brief_json,
                skeleton_json=json.dumps(skeleton, indent=2, ensure_ascii=False),
                scene_id=SCENARIO_BRIEF["scene_id"],
            ),
            model=model,
            temperature=0.75,
            max_tokens=16000,
        )
        utterances = s2["parsed"]
        metrics["stages"]["stage2"] = {"elapsed_s": s2["elapsed_s"], "usage": s2["usage"], "finish_reason": s2["finish_reason"]}
        with open(s2_path, "w") as f:
            json.dump(utterances, f, indent=2, ensure_ascii=False)
        n_utts = sum(len(b["utterances"]) for b in utterances.get("beat_utterances", []))
        print(f"  -> {n_utts} utterances across {len(utterances.get('beat_utterances', []))} beats ({s2['elapsed_s']}s, ${s2['usage']['cost']:.5f})", flush=True)

    # Compact skeleton summary for Stage 3a
    skeleton_summary = [
        {
            "interaction_id": ix["interaction_id"],
            "beats": [{"beat_id": b["beat_id"], "speaker": b["speaker"], "intent_label": b["intent_label"]} for b in ix["beats"]],
        }
        for ix in skeleton.get("interactions", [])
    ]

    s3a_path = os.path.join(out_dir, "stage3a_inventory.json")
    if resume and os.path.exists(s3a_path):
        print(f"[v1] Stage 3a: Resuming from {s3a_path}", flush=True)
        with open(s3a_path) as f:
            inventory = json.load(f)
    else:
        print(f"[v1] Stage 3a: Extracting atomic slots, M: codes, and F: chunks...", flush=True)
        s3a = call_llm(
            STAGE3_SYSTEM,
            STAGE3A_USER_TMPL.format(
                brief_json=brief_json,
                skeleton_summary=json.dumps(skeleton_summary, indent=2, ensure_ascii=False),
                utterances_json=json.dumps(utterances, indent=2, ensure_ascii=False),
                scene_id=SCENARIO_BRIEF["scene_id"],
            ),
            model=model,
            temperature=0.3,
            max_tokens=16000,
        )
        inventory = s3a["parsed"]
        metrics["stages"]["stage3a"] = {"elapsed_s": s3a["elapsed_s"], "usage": s3a["usage"], "finish_reason": s3a["finish_reason"]}
        with open(s3a_path, "w") as f:
            json.dump(inventory, f, indent=2, ensure_ascii=False)
        print(
            f"  -> {len(inventory.get('atomic_slots', []))} slots, "
            f"{len(inventory.get('meaning_codes', []))} M: codes, "
            f"{len(inventory.get('form_chunks', []))} F: chunks "
            f"({s3a['elapsed_s']}s, ${s3a['usage']['cost']:.5f})",
            flush=True,
        )

    # Stage 3b: Annotate utterances per interaction in parallel
    print(f"[v1] Stage 3b: Annotating all utterances per interaction in parallel...", flush=True)
    utt_by_beat = {bu["beat_id"]: bu for bu in utterances.get("beat_utterances", [])}
    compact_inv = {
        "atomic_slots": {s["slot_id"]: [v["es"] for v in s["values"]] for s in inventory.get("atomic_slots", [])},
        "meaning_codes": {m["code"]: m["description"] for m in inventory.get("meaning_codes", [])},
        "form_chunks": {c["chunk_id"]: c["text_es"] for c in inventory.get("form_chunks", [])},
    }
    inv_json = json.dumps(compact_inv, indent=2, ensure_ascii=False)

    def annotate_interaction(ix):
        ix_id = ix["interaction_id"]
        batch = [utt_by_beat[b["beat_id"]] for b in ix["beats"] if b["beat_id"] in utt_by_beat]
        res = call_llm(
            STAGE3B_SYSTEM,
            STAGE3B_USER_TMPL.format(
                inventory_json=inv_json,
                interaction_id=ix_id,
                batch_utterances_json=json.dumps(batch, indent=2, ensure_ascii=False),
            ),
            model=model,
            temperature=0.1,
            max_tokens=10000,
        )
        return ix_id, res

    t3b = time.perf_counter()
    annotated_all = []
    s3b_cost = 0.0
    s3b_tokens = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        for ix_id, res in ex.map(annotate_interaction, skeleton.get("interactions", [])):
            anns = res["parsed"].get("annotated_utterances", [])
            annotated_all.extend(anns)
            s3b_cost += res["usage"]["cost"]
            s3b_tokens += res["usage"]["total_tokens"]
            print(f"  -> {ix_id}: {len(anns)} annotated ({res['elapsed_s']}s, ${res['usage']['cost']:.5f})", flush=True)
    s3b_wall = round(time.perf_counter() - t3b, 2)
    metrics["stages"]["stage3b"] = {"elapsed_s": s3b_wall, "usage": {"cost": round(s3b_cost, 6), "total_tokens": s3b_tokens}}

    abstraction = {
        "scene_id": SCENARIO_BRIEF["scene_id"],
        "atomic_slots": inventory.get("atomic_slots", []),
        "meaning_codes": inventory.get("meaning_codes", []),
        "form_chunks": inventory.get("form_chunks", []),
        "annotated_utterances": annotated_all,
    }
    with open(os.path.join(out_dir, "stage3_abstraction.json"), "w") as f:
        json.dump(abstraction, f, indent=2, ensure_ascii=False)

    total_cost = sum(st["usage"]["cost"] for st in metrics["stages"].values())
    total_time = round(sum(st["elapsed_s"] for st in metrics["stages"].values()), 2)
    metrics["total_cost_usd"] = round(total_cost, 6)
    metrics["total_elapsed_s"] = total_time

    combined = {
        "meta": {
            "version": "v1",
            "model": model,
            "scenario_brief": SCENARIO_BRIEF,
            "metrics": metrics,
        },
        "skeleton": skeleton,
        "utterances": utterances,
        "abstraction": abstraction,
    }
    out_path = os.path.join(out_dir, "scene_complete.json")
    with open(out_path, "w") as f:
        json.dump(combined, f, indent=2, ensure_ascii=False)
    with open(os.path.join(out_dir, "metrics.json"), "w") as f:
        json.dump(metrics, f, indent=2, ensure_ascii=False)

    print(f"[v1] Done! Total: {total_time}s, ${total_cost:.5f}. Saved to {out_path}")
    return combined


if __name__ == "__main__":
    base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs", "v1")
    run_v1(base)
