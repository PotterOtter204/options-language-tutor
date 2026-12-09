#!/usr/bin/env python3
"""
Scene Content Generation Pipeline — V4 (Hybrid Carbon/Hydrogen + Side Beats + Cross-Scene Reuse + Guardrails)

Upgrades over V3 based on live-Jev & Stage 4 adversarial findings:
  1. Hybrid model split:
       - Stage 1 (Skeleton & Blackboard): google/gemini-4-carbon (superior flow & state-machine reasoning)
       - Stage 2 (Regional Utterances):   google/gemini-4-carbon (richest regional dialect authenticity)
       - Stage 3a (Per-Ix Chunking):      google/gemini-4-hydrogen (fast + crisp 2-6 word chunks, 0 bloat)
       - Stage 3b (Diff Consolidation):   google/gemini-4-carbon (high-precision dedup & Pimsleur buildups)
  2. Built-in `non_advancing_side_beat` architecture from Stage 1 (repeat/slower, moment to look,
     dietary/allergen safe-deflection, practical amenities/receipt) + decoupled blackboard preconditions.
  3. 3 explicit Stage 3a guardrails: 100% utterance chunk coverage, 2-6 word chunk length cap, no bare `{SLOT}` chunks.
  4. Cross-scene ontology reuse (`--reuse-from`): passes existing global `M:` codes and `F:` chunks from
     prior scenes (e.g. Café -> Restaurant) so global mastery transfers automatically across scenes.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_llm
from pipeline_v3 import ARCHITECTURE_CONTEXT, apply_diff_consolidation

CARBON_MODEL = "google/gemini-4-carbon"
HYDROGEN_MODEL = "google/gemini-4-hydrogen"

RESTAURANT_BRIEF = {
    "scene_id": "restaurant_table_a1a2",
    "title": "Arriving & Ordering at a Neighborhood Restaurant",
    "setting": (
        "The learner arrives at a friendly neighborhood restaurant, asks for a table for their party "
        "(or mentions a reservation), gets seated, handles drink/menu questions, orders their main meal "
        "(plus an optional simple follow-up like a side or item out of stock), asks for the bill, pays, and leaves politely."
    ),
    "target_language": "Spanish",
    "learner_level": "A1-A2 (upper beginner)",
    "production_dialect": "Neutral Latin American Spanish (polite everyday register)",
    "comprehension_dialects": [
        "neutral_latam",
        "mexico",
        "spain",
        "colombia",
        "argentina",
    ],
    "learner_goals": [
        "Arrive at the restaurant and either request a table (e.g., for two) or mention an existing reservation.",
        "Order drinks, ask a simple question about the menu or recommendations, and order a main dish.",
        "Respond to natural waiter follow-ups (anything else, side/drink choice, or a dish being unavailable).",
        "Ask for the bill, choose a payment method (card/cash), and wrap up politely.",
    ],
}

STAGE1_V4_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 1 (V4): SCENE SKELETON & SIDE-BEAT ARCHITECTURE ===
Design the interaction flow, story beats, and blackboard state machine for this scenario.

Key runtime design principles (learned from live Jev testing):
1. **Chronological Core Interactions (4 interactions):**
   Break the main transaction into 4 natural chronological interactions (e.g., Arrival & Seating → Drinks & Menu Questions → Ordering the Meal & Follow-ups → Bill, Payment & Farewell).
2. **Dedicated Non-Advancing Side-Beats Interaction (Interaction 5):**
   Include a 5th interaction (`int_5_side_questions_and_repairs`) containing 5–6 essential `non_advancing_side_beat` pairs (learner beat + paired `npc_reply_*` beat) that learners naturally use at ANY point without derailing the transaction:
   - Asking the waiter to repeat or speak more slowly (`lrn_ask_repeat_or_speak_slowly`)
   - Asking for a moment to look at the menu (`lrn_ask_moment_to_decide`)
   - Asking a dietary/allergen safety question (`lrn_ask_allergens_or_dietary`, safe deflection — never guarantee allergen-free!)
   - Asking an item's price or menu details before ordering (`lrn_ask_item_price_or_details`)
   - Asking practical restaurant logistics: restroom / Wi-Fi / napkins / water (`lrn_ask_restroom_or_wifi` and/or `lrn_request_table_extras`)
   - Asking for a receipt or whether card/contactless is accepted (`lrn_ask_receipt_or_payment_accepted`)
   Mark BOTH the learner beat and its paired NPC reply beat with `"beat_type": "non_advancing_side_beat"`, `"state_effects": {}`, and minimal preconditions (e.g. `{"greeted": true}`).
3. **Deadlock-Free Blackboard Preconditions:**
   - Never make downstream progression depend strictly on a single optional item (e.g., use `order_started` or `seated` so ordering just a drink OR just food never deadlocks payment/bill!).
   - Never have a modifier/preference beat prematurely close `order_complete: true` when bundled early.
   - Distinguish WH-questions ("What do you recommend?") from yes/no availability checks, and distinguish asking if card is accepted from committing to pay now.
   - Keep learner beat `intent_label`s razor-sharp and non-overlapping (used directly by Jev `choice`).

Return ONLY valid JSON matching the requested schema."""
)

STAGE1_V4_USER_TMPL = """Design the Stage 1 Scene Skeleton (V4) for this scenario:
{brief_json}

Return JSON with this exact structure:
{{
  "scene_id": "{scene_id}",
  "title": "{title}",
  "blackboard_slots": [
    {{
      "name": "snake_case_slot",
      "type": "boolean | enum | string",
      "values": ["optional list if enum"],
      "initial": "false | undecided | etc.",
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
          "beat_type": "advancing | non_advancing_side_beat",
          "frequency": "always | usually | sometimes",
          "intent_label": "crisp, unambiguous plain-English Jev routing description",
          "runtime_notes": "brief runtime scope/coherence note for Stage 2 dialogue",
          "preconditions": {{"slot_name": "expected_value"}},
          "state_effects": {{"slot_name": "new_value"}},
          "can_bundle_with": ["optional learner beat_ids combinable in one compound turn"],
          "next_beat_candidates": ["beat_ids that can follow (or [] if terminal/side-reply)"]
        }}
      ]
    }}
  ]
}}"""

STAGE2_V4_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 2 (V4): CONCRETE SPOKEN UTTERANCES (ONE INTERACTION) ===
Write authentic, concrete spoken Spanish utterances (no `{SLOT}` placeholders yet) for every beat in the given interaction.

Guidelines:
- **NPC beats (`comp_variant`)**:
  * For `advancing` NPC beats: Write 7–8 varied, authentic native lines spanning `neutral_latam`, `mexico`, `spain`, `colombia`, and `argentina` (polite, casual, fast_spoken). Keep concrete details (like dish recommendations or prices) coherent across variants and safe regardless of exact items ordered.
  * For `non_advancing_side_beat` NPC beats: Write 6 varied, concise (1–2 sentence) self-contained replies across dialects so the engine can play them standalone OR concatenated right before the next advancing waiter prompt. For dietary/allergen questions, ALWAYS answer truthfully/cautiously (never claim guaranteed allergen-free).
- **Learner beats (`primary` + optional `alt`)**:
  * Write 1 primary + 1 optional natural alternative (max 2 total), strictly in polite everyday Neutral Latin American Spanish at A1–A2 level (zero Spain-only forms like `vale`, `me pones`, `zumo`, `camarero`, `tenéis`, `vosotros`).

Return ONLY valid JSON."""
)

STAGE2_V4_USER_TMPL = """Scenario brief:
{brief_json}

Full scene beat overview (for conversational continuity):
{beat_overview_json}

Generate concrete utterances for this interaction ({interaction_id}):
{interaction_json}

Return JSON with this exact structure:
{{
  "interaction_id": "{interaction_id}",
  "beat_utterances": [
    {{
      "beat_id": "exact beat_id",
      "speaker": "npc | learner",
      "utterances": [
        {{
          "utt_id": "{interaction_id}_<short_beat>_01",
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

STAGE3A_V4_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 3A (V4): PEDAGOGICAL CHUNKING & ANNOTATION (ONE INTERACTION) ===
Segment this interaction's concrete utterances into reusable `F:` form chunks, `M:` normalized meaning codes, and `{ATOMIC_SLOT}` templates.

Hard pedagogical & runtime guardrails (MUST follow):
1. **100% utterance coverage**: EVERY utterance (both NPC and learner) MUST appear in `annotated_utterances` with at least 1 meaningful `F:` chunk ID in `chunk_ids`.
2. **Strict 2–6 word chunk length**: Keep every `F:` chunk between **2 and 6 words** (natural spoken prosodic units worth practicing in isolation). Do NOT output 7+ word whole-sentence chunks! Avoid 1-word chunks unless it's a high-value standalone discourse marker (e.g., `¡Claro!`, `Gracias`).
3. **No bare `{SLOT}` chunks**: Never create an `F:` chunk whose text is only `{SLOT_NAME}` without a Spanish frame around it.
4. **Cross-scene reuse**: You are given a compact library of existing global `M:` codes and `F:` chunks from earlier scenes (like Café). REUSE exact existing `M:` and `F:` IDs whenever the meaning or Spanish phrase matches!
5. **100% grammatical atomic slots**: Only insert `{SLOT_ID}` into `template_es` when EVERY value in that slot substitutes grammatically (determiner + noun bundled atomically).

Return ONLY valid JSON."""
)

STAGE3A_V4_USER_TMPL = """Interaction: {interaction_id} — {interaction_title}

Existing global cross-scene M: codes & F: chunks (REUSE exact IDs when matching!):
{reuse_library_json}

Beats and concrete utterances:
{interaction_utterances_json}

Return JSON with this exact structure:
{{
  "interaction_id": "{interaction_id}",
  "atomic_slots": [
    {{
      "slot_id": "SLOT_UPPER_SNAKE",
      "description": "string",
      "values": [{{"es": "atomic phrase", "en": "English", "dialect": "pan_hispanic | neutral_latam | mexico | spain | colombia | argentina"}}]
    }}
  ],
  "meaning_codes": [
    {{
      "code": "M:UPPER_SNAKE",
      "description": "Plain English semantic meaning",
      "cross_scene": true,
      "grading_prompt": "Crisp yes/no question for Jev: Did the speaker ...?"
    }}
  ],
  "form_chunks": [
    {{
      "chunk_id": "F:lower_snake",
      "text_es": "2-6 word Spanish chunk (may include {{SLOT_ID}})",
      "english": "Natural English meaning",
      "meaning_codes": ["M:..."],
      "track": "prod_and_comp | comp_only",
      "dialect": "pan_hispanic | neutral_latam | mexico | spain | colombia | argentina",
      "explainer_note": "1-sentence beginner-friendly usage note"
    }}
  ],
  "annotated_utterances": [
    {{
      "utt_id": "exact utt_id",
      "beat_id": "exact beat_id",
      "template_es": "Utterance with {{SLOT_ID}} where an atomic slot cleanly substitutes, else exact text_es",
      "meaning_codes": ["M:..."],
      "chunk_ids": ["F:..."]
    }}
  ]
}}"""

STAGE3B_V4_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 3B (V4): GLOBAL CONSOLIDATION & PIMSLEUR BUILDUPS (DIFF MODE) ===
Parallel workers extracted slots, `M:` codes, and `F:` chunks for all interactions of this scene.
Unify them cleanly without re-typing every unique `F:` chunk verbatim:
1. `atomic_slots` + `slot_remap`: Verify every slot value substitutes 100% grammatically into scene templates.
2. `meaning_codes` + `m_remap`: Unify into crisp, non-overlapping cross-scene `M:` codes (reusing exact global IDs from the provided cross-scene library when identical!). Ensure `M:FAREWELL` does NOT falsely fire on `"Hola, buenos días"` (require explicit parting/goodbye context!).
3. `f_merges`: Merge duplicate/synonymous `F:` chunk IDs (`old_id -> canonical_id`), preferring canonical IDs from the cross-scene reuse library where exact matches exist.
4. `f_overrides`: Refine ONLY chunks that need fixes (e.g., splitting/shortening any accidental 7+ word chunk down to 2–6 words, fixing a track to `prod_and_comp`, or adding `buildup_from`).
5. `buildup_sequences`: 7–8 overlapping Pimsleur-style progressive spoken drill sequences for the core learner production beats.

Return ONLY valid JSON."""
)

STAGE3B_V4_USER_TMPL = """Cross-scene global M: & F: library (preserve matching IDs!):
{reuse_library_json}

Per-interaction slots, M: codes, and F: chunks (compact):
{per_ix_compact_json}

Learner production utterances (for designing buildup_sequences):
{learner_utterances_json}

Return JSON with this exact structure:
{{
  "scene_id": "{scene_id}",
  "slot_remap": {{"OLD_SLOT": "CANONICAL_SLOT"}},
  "m_remap": {{"M:OLD": "M:CANONICAL"}},
  "f_merges": {{"F:duplicate_id": "F:canonical_id"}},
  "f_overrides": {{
    "F:optional_chunk_to_refine": {{
      "text_es": "optional refined 2-6 word text",
      "meaning_codes": ["optional refined M: codes"],
      "track": "prod_and_comp | comp_only",
      "buildup_from": ["optional smaller F: chunk_ids"]
    }}
  }},
  "atomic_slots": [
    {{
      "slot_id": "CANONICAL_SLOT",
      "description": "string",
      "values": [{{"es": "atomic phrase", "en": "English", "dialect": "pan_hispanic | neutral_latam | mexico | spain | colombia | argentina"}}]
    }}
  ],
  "meaning_codes": [
    {{
      "code": "M:CANONICAL",
      "description": "Plain English meaning",
      "cross_scene": true,
      "grading_prompt": "Did the speaker ...?"
    }}
  ],
  "buildup_sequences": [
    {{
      "sequence_id": "buildup_...",
      "beat_id": "learner beat_id",
      "title": "Short English title",
      "steps": [
        {{
          "step": 1,
          "prompt_en": "English spoken cue",
          "target_es": "Spanish target chunk or buildup",
          "chunk_ids": ["F:..."]
        }}
      ]
    }}
  ]
}}"""


def load_reuse_library(path):
    if not path or not os.path.exists(path):
        return {"meaning_codes": [], "form_chunks": []}
    with open(path) as f:
        prior = json.load(f)
    m_codes = [
        {"code": m["code"], "description": m["description"]}
        for m in prior["abstraction"].get("meaning_codes", [])
        if m.get("cross_scene", True)
    ]
    # Keep high-reuse / prod_and_comp / short chunks (<=6 words) for compact cross-scene reuse context
    f_chunks = []
    for c in prior["abstraction"].get("form_chunks", []):
        wc = len(re.findall(r"[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+", re.sub(r"\{[A-Z0-9_]+\}", "SLOT", c.get("text_es", ""))))
        if wc <= 6 and (c.get("track") == "prod_and_comp" or wc <= 4):
            f_chunks.append({
                "chunk_id": c["chunk_id"],
                "text_es": c["text_es"],
                "meaning_codes": c.get("meaning_codes", []),
            })
    return {"meaning_codes": m_codes, "form_chunks": f_chunks[:120]}


def run_v4(out_dir, brief=None, reuse_from=None, version_tag="v4_restaurant", resume=True):
    brief = brief or RESTAURANT_BRIEF
    os.makedirs(out_dir, exist_ok=True)
    brief_json = json.dumps(brief, indent=2, ensure_ascii=False)
    reuse_lib = load_reuse_library(reuse_from)
    reuse_json = json.dumps(reuse_lib, ensure_ascii=False)

    metrics = {
        "version": version_tag,
        "model": f"hybrid ({CARBON_MODEL} S1/S2/S3b + {HYDROGEN_MODEL} S3a)",
        "reuse_from": reuse_from,
        "stages": {},
    }
    t_start = time.perf_counter()

    # Stage 1: Carbon Skeleton + Side Beats
    s1_path = os.path.join(out_dir, "stage1_skeleton.json")
    if resume and os.path.exists(s1_path):
        print(f"[{version_tag}] Stage 1: Resuming from {s1_path}", flush=True)
        with open(s1_path) as f:
            skeleton = json.load(f)
    else:
        print(f"[{version_tag}] Stage 1: Generating V4 skeleton with {CARBON_MODEL}...", flush=True)
        s1 = call_llm(
            STAGE1_V4_SYSTEM,
            STAGE1_V4_USER_TMPL.format(
                brief_json=brief_json,
                scene_id=brief["scene_id"],
                title=brief["title"],
            ),
            model=CARBON_MODEL,
            temperature=0.4,
            max_tokens=24000,
            reasoning_effort="medium",
        )
        skeleton = s1["parsed"]
        metrics["stages"]["stage1"] = {"elapsed_s": s1["elapsed_s"], "usage": s1["usage"], "finish_reason": s1["finish_reason"]}
        with open(s1_path, "w") as f:
            json.dump(skeleton, f, indent=2, ensure_ascii=False)
        n_beats = sum(len(ix["beats"]) for ix in skeleton.get("interactions", []))
        print(f"  -> {len(skeleton.get('interactions', []))} interactions, {n_beats} beats ({s1['elapsed_s']}s, ${s1['usage']['cost']:.5f})", flush=True)

    interactions = skeleton.get("interactions", [])
    beat_overview = [
        {
            "interaction_id": ix["interaction_id"],
            "beats": [
                {
                    "beat_id": b["beat_id"],
                    "speaker": b["speaker"],
                    "beat_type": b.get("beat_type", "advancing"),
                    "intent_label": b["intent_label"],
                }
                for b in ix["beats"]
            ],
        }
        for ix in interactions
    ]
    beat_overview_json = json.dumps(beat_overview, indent=2, ensure_ascii=False)

    # Stage 2: Parallel Carbon Utterances
    s2_path = os.path.join(out_dir, "stage2_utterances.json")
    if resume and os.path.exists(s2_path):
        print(f"[{version_tag}] Stage 2: Resuming from {s2_path}", flush=True)
        with open(s2_path) as f:
            utterances = json.load(f)
    else:
        print(f"[{version_tag}] Stage 2: Generating utterances in parallel with {CARBON_MODEL} ({len(interactions)} interactions)...", flush=True)
        t2 = time.perf_counter()

        def gen_ix_utts(ix):
            res = call_llm(
                STAGE2_V4_SYSTEM,
                STAGE2_V4_USER_TMPL.format(
                    brief_json=brief_json,
                    beat_overview_json=beat_overview_json,
                    interaction_id=ix["interaction_id"],
                    interaction_json=json.dumps(ix, indent=2, ensure_ascii=False),
                ),
                model=CARBON_MODEL,
                temperature=0.75,
                max_tokens=24000,
                reasoning_effort="low",
            )
            return ix["interaction_id"], res

        all_beat_utts = []
        s2_cost = 0.0
        s2_tokens = 0
        with ThreadPoolExecutor(max_workers=5) as ex:
            for ix_id, res in ex.map(gen_ix_utts, interactions):
                bu = res["parsed"].get("beat_utterances", [])
                all_beat_utts.extend(bu)
                s2_cost += res["usage"]["cost"]
                s2_tokens += res["usage"]["total_tokens"]
                n_u = sum(len(x.get("utterances", [])) for x in bu)
                print(f"  -> {ix_id}: {n_u} utterances ({res['elapsed_s']}s, ${res['usage']['cost']:.5f})", flush=True)

        utterances = {"scene_id": brief["scene_id"], "beat_utterances": all_beat_utts}
        metrics["stages"]["stage2"] = {"elapsed_s": round(time.perf_counter() - t2, 2), "usage": {"cost": round(s2_cost, 6), "total_tokens": s2_tokens}}
        with open(s2_path, "w") as f:
            json.dump(utterances, f, indent=2, ensure_ascii=False)

    # Stage 3a: Parallel Hydrogen Chunking & Annotation (fast + strict 2-6 word guardrails!)
    s3a_path = os.path.join(out_dir, "stage3a_per_interaction.json")
    utt_by_beat = {bu["beat_id"]: bu for bu in utterances.get("beat_utterances", [])}
    if resume and os.path.exists(s3a_path):
        print(f"[{version_tag}] Stage 3a: Resuming from {s3a_path}", flush=True)
        with open(s3a_path) as f:
            per_ix_results = json.load(f)
    else:
        print(f"[{version_tag}] Stage 3a: Chunking & annotating in parallel with {HYDROGEN_MODEL}...", flush=True)
        t3a = time.perf_counter()

        # Split large interactions (>22 utterances) into smaller beat batches so Hydrogen never truncates!
        work_items = []
        for ix in interactions:
            cur_beats = []
            cur_utts = 0
            part = 1
            for b in ix["beats"]:
                b_utts = utt_by_beat.get(b["beat_id"], {}).get("utterances", [])
                if cur_beats and cur_utts + len(b_utts) > 22:
                    work_items.append((f"{ix['interaction_id']}_p{part}", ix["title"], cur_beats))
                    cur_beats = []
                    cur_utts = 0
                    part += 1
                cur_beats.append({
                    "beat_id": b["beat_id"],
                    "speaker": b["speaker"],
                    "intent_label": b["intent_label"],
                    "utterances": b_utts,
                })
                cur_utts += len(b_utts)
            if cur_beats:
                label = ix["interaction_id"] if part == 1 else f"{ix['interaction_id']}_p{part}"
                work_items.append((label, ix["title"], cur_beats))

        print(f"  -> {len(work_items)} chunking batches (<=22 utts each)", flush=True)

        def chunk_batch(item):
            batch_id, ix_title, ix_payload = item
            res = call_llm(
                STAGE3A_V4_SYSTEM,
                STAGE3A_V4_USER_TMPL.format(
                    interaction_id=batch_id,
                    interaction_title=ix_title,
                    reuse_library_json=reuse_json,
                    interaction_utterances_json=json.dumps(ix_payload, indent=2, ensure_ascii=False),
                ),
                model=HYDROGEN_MODEL,
                temperature=0.2,
                max_tokens=28000,
                reasoning_effort="low",
            )
            return batch_id, res

        per_ix_results = []
        s3a_cost = 0.0
        s3a_tokens = 0
        with ThreadPoolExecutor(max_workers=6) as ex:
            for batch_id, res in ex.map(chunk_batch, work_items):
                parsed = res["parsed"]
                per_ix_results.append(parsed)
                s3a_cost += res["usage"]["cost"]
                s3a_tokens += res["usage"]["total_tokens"]
                n_f = len(parsed.get("form_chunks", []))
                n_a = len(parsed.get("annotated_utterances", []))
                n_empty = sum(1 for a in parsed.get("annotated_utterances", []) if not a.get("chunk_ids"))
                print(f"  -> {batch_id}: {n_f} F: chunks, {n_a} annotated ({n_empty} empty) ({res['elapsed_s']}s, ${res['usage']['cost']:.5f})", flush=True)

        metrics["stages"]["stage3a"] = {"elapsed_s": round(time.perf_counter() - t3a, 2), "usage": {"cost": round(s3a_cost, 6), "total_tokens": s3a_tokens}}
        with open(s3a_path, "w") as f:
            json.dump(per_ix_results, f, indent=2, ensure_ascii=False)

    # Stage 3b: Carbon Diff Consolidation + Buildups
    print(f"[{version_tag}] Stage 3b: Diff-based consolidation & buildups with {CARBON_MODEL}...", flush=True)
    per_ix_compact = [
        {
            "interaction_id": r.get("interaction_id"),
            "atomic_slots": r.get("atomic_slots", []),
            "meaning_codes": r.get("meaning_codes", []),
            "form_chunks": [
                {
                    "chunk_id": c["chunk_id"],
                    "text_es": c["text_es"],
                    "meaning_codes": c.get("meaning_codes", []),
                    "track": c.get("track"),
                    "dialect": c.get("dialect"),
                }
                for c in r.get("form_chunks", [])
            ],
        }
        for r in per_ix_results
    ]
    learner_utts = [
        {"beat_id": bu["beat_id"], "utterances": bu["utterances"]}
        for bu in utterances.get("beat_utterances", [])
        if bu.get("speaker") == "learner"
    ]
    s3b = call_llm(
        STAGE3B_V4_SYSTEM,
        STAGE3B_V4_USER_TMPL.format(
            reuse_library_json=reuse_json,
            per_ix_compact_json=json.dumps(per_ix_compact, indent=2, ensure_ascii=False),
            learner_utterances_json=json.dumps(learner_utts, indent=2, ensure_ascii=False),
            scene_id=brief["scene_id"],
        ),
        model=CARBON_MODEL,
        temperature=0.2,
        max_tokens=28000,
        reasoning_effort="medium",
    )
    diff = s3b["parsed"]
    metrics["stages"]["stage3b"] = {"elapsed_s": s3b["elapsed_s"], "usage": s3b["usage"], "finish_reason": s3b["finish_reason"]}
    with open(os.path.join(out_dir, "stage3b_diff_raw.json"), "w") as f:
        json.dump(diff, f, indent=2, ensure_ascii=False)

    abstraction = apply_diff_consolidation(per_ix_results, diff)
    # Seed any cross-scene reused F: chunks from prior scene referenced by Stage 3a annotated_utterances
    if reuse_from and os.path.exists(reuse_from):
        prior_scene = json.load(open(reuse_from))
        prior_f_map = {c["chunk_id"]: c for c in prior_scene["abstraction"].get("form_chunks", [])}
        valid_f = {c["chunk_id"] for c in abstraction["form_chunks"]}
        valid_m = {m["code"] for m in abstraction["meaning_codes"]}
        m_remap = diff.get("m_remap") or {}
        f_merges = diff.get("f_merges") or {}
        raw_ann_by_utt = {
            a["utt_id"]: a
            for r in per_ix_results
            for a in r.get("annotated_utterances", [])
        }
        for a in abstraction["annotated_utterances"]:
            raw_a = raw_ann_by_utt.get(a["utt_id"], {})
            for fc in raw_a.get("chunk_ids", []):
                mapped = f_merges.get(fc, fc)
                if mapped not in valid_f and mapped in prior_f_map:
                    c_copy = dict(prior_f_map[mapped])
                    c_copy["meaning_codes"] = [m_remap.get(mc, mc) for mc in c_copy.get("meaning_codes", []) if m_remap.get(mc, mc) in valid_m]
                    c_copy["buildup_from"] = []
                    abstraction["form_chunks"].append(c_copy)
                    valid_f.add(mapped)
                if mapped in valid_f and mapped not in a["chunk_ids"]:
                    a["chunk_ids"].append(mapped)

    abstraction["scene_id"] = brief["scene_id"]
    with open(os.path.join(out_dir, "stage3_abstraction.json"), "w") as f:
        json.dump(abstraction, f, indent=2, ensure_ascii=False)

    # Measure cross-scene reuse stats
    prior_m = {m["code"] for m in reuse_lib["meaning_codes"]}
    prior_f = {c["chunk_id"] for c in reuse_lib["form_chunks"]}
    reused_m = sorted({m["code"] for m in abstraction["meaning_codes"]} & prior_m)
    reused_f = sorted({c["chunk_id"] for c in abstraction["form_chunks"]} & prior_f)
    metrics["cross_scene_reuse"] = {
        "reused_m_count": len(reused_m),
        "reused_f_count": len(reused_f),
        "reused_m_sample": reused_m[:15],
        "reused_f_sample": reused_f[:15],
    }

    print(
        f"  -> Consolidated: {len(abstraction['atomic_slots'])} slots, "
        f"{len(abstraction['meaning_codes'])} M: codes ({len(reused_m)} reused), "
        f"{len(abstraction['form_chunks'])} F: chunks ({len(reused_f)} reused, {len(diff.get('f_merges') or {})} merged), "
        f"{len(abstraction['buildup_sequences'])} buildups ({s3b['elapsed_s']}s, ${s3b['usage']['cost']:.5f})",
        flush=True,
    )

    total_cost = sum(st["usage"]["cost"] for st in metrics["stages"].values())
    total_wall = round(time.perf_counter() - t_start, 2)
    metrics["total_cost_usd"] = round(total_cost, 6)
    metrics["total_elapsed_s"] = total_wall

    combined = {
        "meta": {
            "version": version_tag,
            "model": metrics["model"],
            "scenario_brief": brief,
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

    print(f"[{version_tag}] Done! Wall time: {total_wall}s, Total cost: ${total_cost:.5f}. Saved to {out_path}", flush=True)
    return combined


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--tag", default="v4_restaurant")
    ap.add_argument("--reuse-from", default="scene_gen/runs/v3_carbon_patched/scene_complete.json")
    ap.add_argument("--no-resume", action="store_true")
    args = ap.parse_args()

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs", args.tag)
    run_v4(out, reuse_from=args.reuse_from, version_tag=args.tag, resume=not args.no_resume)
