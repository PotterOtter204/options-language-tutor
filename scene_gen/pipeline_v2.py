#!/usr/bin/env python3
"""
Scene Content Generation Pipeline — V2 (Bottom-Up Per-Interaction + Global Consolidation)

Fixes discovered in V1:
  1. Playable state machine: prohibits unanswered NPC questions on non-branching beats,
     prohibits consecutive NPC->NPC beats without a learner turn, enforces single semantic
     context per NPC beat (e.g. separate milk out-of-stock vs pastry, card vs cash payment
     confirmation, and greeting-agnostic order prompt).
  2. Parallel per-interaction Stage 2 (faster wall-clock + tighter beat coherence + strict
     dialect accuracy per region).
  3. Bottom-up per-interaction Stage 3a chunk extraction & utterance tagging with a HARD
     100% chunk coverage invariant (zero utterances with empty chunk_ids!), decomposing
     sentences into reusable 2-5 word compositional chunks instead of 7+ word whole-sentence
     wrappers, and keeping M: semantics clean (e.g. M:POLITE separate from M:REQ_ITEM).
  4. Global consolidation Stage 3b: deduplicates & merges M: codes and F: chunks across
     interactions via deterministic ID remapping (0 orphan IDs, 0 unused chunks), audits
     atomic slots (determiner+noun bundling, clean milk slot typing), and builds explicit
     Pimsleur-style overlapping `buildup_sequences` for learner production beats.
"""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_llm, DEFAULT_LLM_MODEL
from pipeline_v1 import SCENARIO_BRIEF

STAGE1_SYSTEM = """You are an expert applied linguist and interactive language-learning game designer.
Design the structural skeleton for a playable spoken roleplay scene in JSON.

CRITICAL PLAYABILITY & ARCHITECTURE RULES:
1. Break the scene into 3 to 4 chronological INTERACTIONS (e.g., Greeting & Initial Order, Drink Clarifications & Complication, Dining Mode & Add-ons, Payment & Closing).
2. Inside each interaction, define STORY BEATS for both speakers ("npc" = barista, "learner" = customer), each tagged with frequency:
   - "always": happens in virtually every playthrough
   - "usually": happens in most playthroughs unless preempted by a compound learner turn
   - "sometimes": optional branch or complication
3. STRICT TURN-TAKING & COHERENCE INVARIANTS:
   - NEVER have an NPC beat whose next_beat_candidates contains ONLY other NPC beats. Every NPC beat MUST be followed by one or more learner beats (unless it is the final farewell beat of the entire scene, which has `next_beat_candidates: []`).
   - NEVER overload one NPC beat across incompatible contexts! For example:
     * Scope the out-of-stock complication specifically to milk (e.g. `npc_out_of_stock_milk`), NOT a mixed milk+pastry beat.
     * Split or keep payment confirmation strictly coherent: either have `npc_confirm_payment_and_handover` be payment-method-agnostic OR split into `npc_confirm_card_and_handover` (precondition `payment_method_set: "card"`) and `npc_confirm_cash_and_handover` (precondition `payment_method_set: "cash"`).
     * NEVER allow an NPC beat to ask an open question (like "Do you want a receipt?") unless `next_beat_candidates` includes learner beats that answer that question!
4. Include a `beat_coherence_rule` field on every NPC beat explicitly stating what variants MUST stay consistent on (and what they must NOT mention).
5. Keep total learner beats tight and cleanly disjoint (~10-14 beats) so a semantic router (Jev) has zero collisions.
6. Maintain a deterministic BLACKBOARD of scene state slots with preconditions and state_effects.

Return ONLY valid JSON."""

STAGE1_USER_TMPL = """Create the Stage 1 Scene Skeleton for this scenario:
{brief_json}

Return JSON with this exact structure:
{{
  "scene_id": "string",
  "title": "string",
  "blackboard_slots": [
    {{
      "name": "snake_case_slot",
      "type": "boolean | enum | string",
      "values": ["optional list if enum"],
      "initial": "false | null | etc.",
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
          "intent_label": "crisp, disjoint plain-English description of the speaker's intent (suitable for a semantic router)",
          "beat_coherence_rule": "For NPC beats: exact scope/constraints all variants must obey (e.g. 'Only refer to almond milk being out of stock; do not mention pastries; do not ask about receipts'). For learner beats: register/scope note.",
          "preconditions": {{"slot_name": "expected_value"}},
          "state_effects": {{"slot_name": "new_value"}},
          "can_bundle_with": ["optional learner beat_ids that can be combined in one compound turn"],
          "next_beat_candidates": ["beat_ids that can follow; for NPC beats must contain learner beat(s) or be [] if terminal"]
        }}
      ]
    }}
  ]
}}"""

STAGE2_SYSTEM = """You are a meticulous bilingual Spanish/English dialogue writer and dialectologist for a spoken language tutor.
Generate natural, concrete spoken utterances (NO template brackets or placeholders yet!) for the beats in ONE interaction of a café scene.

CRITICAL RULES:
1. NPC beats (COMPREHENSION):
   - Generate 8 to 9 genuinely varied things a real barista might say at that beat.
   - Span dialects accurately: neutral_latam, mexico, spain, colombia, argentina (include polite, neutral, casual, and fast_spoken registers).
   - STRICT DIALECT ACCURACY: never mix regional markers! (e.g., do NOT use "ahorita" in Argentina—use "enseguida" or "en un ratito"; use voseo "vos/querés/abonás/tenés" in Argentina; use "tú/¿qué te pongo?/en metálico/semidesnatada" in Spain; use "usted/¿qué se le antoja?/panecito" in Mexico; use "usted/a la orden/qué pena/devueltas" in Colombia.)
   - STRICT COHERENCE RULE COMPLIANCE: obey each beat's `beat_coherence_rule` to the letter!
     * Do NOT ask extra unanswered questions (e.g. do NOT ask "¿Necesita su recibo?" if the beat is a handover/farewell beat!).
     * Do NOT mention items/payment methods outside the beat's precondition (e.g., card beats must not mention change/vuelto; cash beats must not mention card approval).
     * Keep prices realistic and clearly paired with dialect currency (e.g. USD for neutral_latam, MXN for mexico, EUR for spain, COP for colombia, ARS for argentina).
2. LEARNER beats (PRODUCTION):
   - Generate ONLY 1 primary recommended way + 1 optional natural alternative (max 2 total!).
   - LOCK strictly to Neutral Latin American Spanish at A1-A2 level (consistent polite `usted` / neutral LatAm).
   - NEVER use Spain-specific forms in learner production (no vosotros, no "¿me pones...?", no "vale", no "zumo", no "ponme").
   - Utterances must be concrete and natural (no `{SLOT}` placeholders yet).

Return ONLY valid JSON."""

STAGE2_USER_TMPL = """Scenario brief:
{brief_json}

Full scene beat overview (for conversational context):
{beat_overview_json}

Now generate concrete utterances ONLY for this interaction ({interaction_id}):
{interaction_json}

Return JSON with this exact structure:
{{
  "interaction_id": "{interaction_id}",
  "beat_utterances": [
    {{
      "beat_id": "exact beat_id from this interaction",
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

STAGE3A_SYSTEM = """You are an expert language pedagogy architect breaking ONE interaction's concrete Spanish utterances into meaningful practice chunks (`F:`), normalized meaning codes (`M:`), and atomic slots.

CRITICAL PEDAGOGICAL INVARIANTS (MUST OBEY ALL):
1. **100% UTTERANCE CHUNK COVERAGE:** EVERY SINGLE utterance (100% of NPC comprehension variants AND 100% of learner production utterances) MUST be mapped to at least 1 meaningful `F:` chunk (`chunk_ids` MUST NEVER be empty!).
   - The whole point of generating 8+ regional NPC variants is so learners can practice those real native comprehension chunks in isolation (`¿Qué te pongo?`, `¿Cómo andás?`, `¿Qué se le antoja?`, `se nos ha acabado`, `nos quedamos sin`, `¿Abonás con tarjeta?`, `a la orden`, etc.)!
2. **MEANINGFUL COMPOSITIONAL CHUNKS (NOT 1-WORD FRAGMENTS, NOT 8-WORD WHOLE SENTENCES):**
   - Ideal chunk length is 2 to 5 words (a reusable conversational frame, collocation, or formulaic phrase).
   - Do NOT create single-word chunks unless it is a genuinely standalone discourse word (prefer 2+ words like `por favor`, `con gusto`, `nada más`, `aquí tienes`).
   - Do NOT create 7+ word whole-sentence chunks! Instead, decompose long sentences into 2–3 reusable constituent chunks so the learner can recombine them (e.g., decompose `"Está bien, con leche de avena entonces, por favor."` into `F:esta_bien`, `F:con_leche_slot`, `F:entonces_por_favor`!).
   - Reuse the SAME `F:` chunk ID whenever multiple utterances share the same phrase!
3. **CLEAN SEMANTIC `M:` CODES:**
   - Prefix with `M:UPPER_SNAKE` using cross-scene reusable names (e.g., `M:GREET`, `M:INVITE_ORDER`, `M:REQ_ITEM`, `M:ASK_MODIFIER`, `M:SPECIFY_MODIFIER`, `M:OUT_OF_STOCK`, `M:SUGGEST_ALT`, `M:ACCEPT_ALT`, `M:CHANGE_ORDER`, `M:ASK_ANYTHING_ELSE`, `M:DECLINE_EXTRA`, `M:ASK_DINING_MODE`, `M:DINE_IN`, `M:TAKEAWAY`, `M:ASK_PRICE`, `M:STATE_TOTAL`, `M:ASK_PAYMENT_METHOD`, `M:PAY_CARD`, `M:PAY_CASH`, `M:CONFIRM_PAYMENT`, `M:HANDOVER_ORDER`, `M:THANK_CLOSE`, `M:POLITE`).
   - IMPORTANT: Tag politeness markers like `"por favor"` with `M:POLITE` — NEVER tag `"por favor"` with `M:REQ_ITEM`!
4. **ATOMIC AGREEMENT SLOTS:**
   - Bundle determiner + noun as one atomic value (`un café con leche`, `una galleta de chocolate`, `dos cafés`).
   - For milk modifiers, keep the slot grammatically clean: include `leche` inside the atomic slot (`leche entera`, `leche deslactosada`, `leche de almendras`, `leche de avena`, `leche de soya`) OR keep it strictly for `con {MILK_PHRASE}` so every value substitutes grammatically!
5. Every `chunk_id` you define in `form_chunks` MUST be used by at least one utterance in `annotated_utterances`.

Return ONLY valid JSON."""

STAGE3A_USER_TMPL = """Interaction: {interaction_id} — {interaction_title}

Beats and concrete utterances for this interaction:
{interaction_utterances_json}

Extract the slots, M: codes, F: chunks (covering 100% of utterances — both NPC and learner!), and utterance annotations for this interaction.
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
      "description": "Plain English meaning",
      "cross_scene": true,
      "grading_prompt": "Did the speaker ...?"
    }}
  ],
  "form_chunks": [
    {{
      "chunk_id": "F:lower_snake",
      "text_es": "2-5 word meaningful Spanish chunk (may include {{SLOT_ID}})",
      "english": "Natural English meaning",
      "meaning_codes": ["M:..."],
      "track": "prod_and_comp | comp_only",
      "dialect": "pan_hispanic | neutral_latam | mexico | spain | colombia | argentina",
      "explainer_note": "1-sentence beginner-friendly note"
    }}
  ],
  "annotated_utterances": [
    {{
      "utt_id": "exact utt_id",
      "beat_id": "exact beat_id",
      "template_es": "Utterance with {{SLOT_ID}} if variable, else exact text_es",
      "meaning_codes": ["M:..."],
      "chunk_ids": ["F:... (MUST BE NON-EMPTY for every utterance!)"]
    }}
  ]
}}"""

STAGE3B_CONSOLIDATE_SYSTEM = """You are a senior curriculum architect consolidating per-interaction abstractions from 4 interactions of ONE café scene into a single clean, deduplicated scene ontology.

Your jobs:
1. **Merge & deduplicate `atomic_slots`:** Unify slot names across interactions (e.g., `DRINK_ITEM`, `PASTRY_ITEM`, `MILK_PHRASE`, `PRICE_AMOUNT`), verify 100% atomic agreement (determiner+noun bundled for items; clean `leche ...` phrases for milk), and emit a `slot_remap` dict (`old_slot_id -> canonical_slot_id`) for any renamed slots.
2. **Merge & deduplicate `meaning_codes`:** Unify synonyms into one clean canonical set of cross-scene `M:` codes (~18–24 codes), ensure every `grading_prompt` is crisp, unambiguous, and testable by a semantic grader, and emit an `m_remap` dict (`old_code -> canonical_code`) for any merged/renamed codes.
3. **Merge & deduplicate `form_chunks`:** Merge identical or near-duplicate chunks across interactions (keeping track `"prod_and_comp"` if ANY occurrence is used in learner production, else `"comp_only"`), and emit an `f_remap` dict (`old_chunk_id -> canonical_chunk_id`) for any merged chunks. Keep ALL unique regional comprehension chunks so NPC coverage stays at 100%!
4. **Create `buildup_sequences`:** For the 6 to 8 most important learner production beats, design overlapping Pimsleur-style progressive spoken drill sequences (3–4 steps from shortest meaningful chunk up to full natural beat sentence), linking each step to the `F:` chunks it exercises!

CRITICAL: Every old ID present in the input interactions MUST either remain verbatim in your canonical list OR appear as a key in `slot_remap` / `m_remap` / `f_remap` mapping to a valid canonical ID!

Return ONLY valid JSON."""

STAGE3B_CONSOLIDATE_USER_TMPL = """Here are the per-interaction slots, M: codes, and F: chunks extracted from the 4 interactions, plus the learner production utterances for designing buildup sequences:

Per-interaction inventories:
{per_ix_inventories_json}

Learner production utterances:
{learner_utterances_json}

Return JSON with this exact structure:
{{
  "scene_id": "{scene_id}",
  "slot_remap": {{"OLD_SLOT": "CANONICAL_SLOT"}},
  "m_remap": {{"M:OLD": "M:CANONICAL"}},
  "f_remap": {{"F:old": "F:canonical"}},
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
  "form_chunks": [
    {{
      "chunk_id": "F:canonical",
      "text_es": "Spanish chunk",
      "english": "Natural English meaning",
      "meaning_codes": ["M:..."],
      "track": "prod_and_comp | comp_only",
      "dialect": "pan_hispanic | neutral_latam | mexico | spain | colombia | argentina",
      "buildup_from": ["optional canonical F: chunk_ids that build into this chunk"],
      "explainer_note": "1-sentence beginner-friendly note"
    }}
  ],
  "buildup_sequences": [
    {{
      "sequence_id": "buildup_order_drink",
      "beat_id": "learner beat_id",
      "title": "Short English title",
      "steps": [
        {{
          "step": 1,
          "prompt_en": "English cue for spoken retrieval",
          "target_es": "Spanish target chunk or buildup",
          "chunk_ids": ["F:..."]
        }}
      ]
    }}
  ]
}}"""


def apply_remaps(per_ix_results, consolidated):
    """Deterministically apply slot/M/F remaps to all annotated_utterances and verify zero orphans."""
    slot_remap = consolidated.get("slot_remap") or {}
    m_remap = consolidated.get("m_remap") or {}
    f_remap = consolidated.get("f_remap") or {}

    valid_m = {m["code"] for m in consolidated.get("meaning_codes", [])}
    valid_f = {c["chunk_id"] for c in consolidated.get("form_chunks", [])}
    valid_slots = {s["slot_id"] for s in consolidated.get("atomic_slots", [])}

    # Build fallback maps from per-ix definitions in case consolidation forgot an ID
    fallback_m = {}
    fallback_f = {}
    fallback_s = {}
    for r in per_ix_results:
        for m in r.get("meaning_codes", []):
            fallback_m[m["code"]] = m
        for c in r.get("form_chunks", []):
            fallback_f[c["chunk_id"]] = c
        for s in r.get("atomic_slots", []):
            fallback_s[s["slot_id"]] = s

    annotated_all = []
    for r in per_ix_results:
        for a in r.get("annotated_utterances", []):
            tmpl = a.get("template_es", "")
            for old_s, new_s in slot_remap.items():
                tmpl = tmpl.replace("{" + old_s + "}", "{" + new_s + "}")

            new_ms = []
            for mc in a.get("meaning_codes", []):
                mapped = m_remap.get(mc, mc)
                if mapped not in valid_m and mc in fallback_m:
                    consolidated["meaning_codes"].append(fallback_m[mc])
                    valid_m.add(mc)
                    mapped = mc
                if mapped in valid_m and mapped not in new_ms:
                    new_ms.append(mapped)

            new_fs = []
            for fc in a.get("chunk_ids", []):
                mapped = f_remap.get(fc, fc)
                if mapped not in valid_f and fc in fallback_f:
                    c_copy = dict(fallback_f[fc])
                    c_copy["meaning_codes"] = [m_remap.get(x, x) for x in c_copy.get("meaning_codes", []) if m_remap.get(x, x) in valid_m]
                    consolidated["form_chunks"].append(c_copy)
                    valid_f.add(fc)
                    mapped = fc
                if mapped in valid_f and mapped not in new_fs:
                    new_fs.append(mapped)

            annotated_all.append({
                "utt_id": a["utt_id"],
                "beat_id": a["beat_id"],
                "template_es": tmpl,
                "meaning_codes": new_ms,
                "chunk_ids": new_fs,
            })

    # Also remap slots inside form_chunks text_es & prune any totally unused chunks
    used_f = {fc for a in annotated_all for fc in a["chunk_ids"]}
    for bseq in consolidated.get("buildup_sequences", []):
        for st in bseq.get("steps", []):
            st["chunk_ids"] = [f_remap.get(fc, fc) for fc in st.get("chunk_ids", []) if f_remap.get(fc, fc) in valid_f]
            used_f.update(st["chunk_ids"])

    for c in consolidated.get("form_chunks", []):
        for old_s, new_s in slot_remap.items():
            c["text_es"] = c["text_es"].replace("{" + old_s + "}", "{" + new_s + "}")
        c["meaning_codes"] = [m_remap.get(x, x) for x in c.get("meaning_codes", []) if m_remap.get(x, x) in valid_m]
        c["buildup_from"] = [f_remap.get(x, x) for x in (c.get("buildup_from") or []) if f_remap.get(x, x) in valid_f]

    # Prune chunks that are neither used in annotated_utterances nor in buildup_sequences
    pruned_chunks = [c for c in consolidated.get("form_chunks", []) if c["chunk_id"] in used_f]
    # Also ensure any buildup_from targets still exist
    kept_f = {c["chunk_id"] for c in pruned_chunks}
    for c in pruned_chunks:
        c["buildup_from"] = [x for x in c.get("buildup_from", []) if x in kept_f]

    # Verify any slot referenced in templates exists in atomic_slots
    import re
    for a in annotated_all:
        for sm in re.findall(r"\{([A-Z0-9_]+)\}", a["template_es"]):
            if sm not in valid_slots and sm in fallback_s:
                consolidated["atomic_slots"].append(fallback_s[sm])
                valid_slots.add(sm)

    return {
        "scene_id": SCENARIO_BRIEF["scene_id"],
        "atomic_slots": consolidated.get("atomic_slots", []),
        "meaning_codes": consolidated.get("meaning_codes", []),
        "form_chunks": pruned_chunks,
        "buildup_sequences": consolidated.get("buildup_sequences", []),
        "annotated_utterances": annotated_all,
    }


def run_v2(out_dir, model=DEFAULT_LLM_MODEL, resume=True):
    os.makedirs(out_dir, exist_ok=True)
    brief_json = json.dumps(SCENARIO_BRIEF, indent=2, ensure_ascii=False)
    metrics = {"version": "v2", "model": model, "stages": {}}
    t_start = time.perf_counter()

    # Stage 1: Playable Skeleton
    s1_path = os.path.join(out_dir, "stage1_skeleton.json")
    if resume and os.path.exists(s1_path):
        print(f"[v2] Stage 1: Resuming from {s1_path}", flush=True)
        with open(s1_path) as f:
            skeleton = json.load(f)
    else:
        print(f"[v2] Stage 1: Generating playable scene skeleton with {model}...", flush=True)
        s1 = call_llm(
            STAGE1_SYSTEM,
            STAGE1_USER_TMPL.format(brief_json=brief_json),
            model=model,
            temperature=0.35,
            max_tokens=20000,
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
            "beats": [{"beat_id": b["beat_id"], "speaker": b["speaker"], "intent_label": b["intent_label"]} for b in ix["beats"]],
        }
        for ix in interactions
    ]
    beat_overview_json = json.dumps(beat_overview, indent=2, ensure_ascii=False)

    # Stage 2: Parallel Per-Interaction Utterance Generation
    s2_path = os.path.join(out_dir, "stage2_utterances.json")
    if resume and os.path.exists(s2_path):
        print(f"[v2] Stage 2: Resuming from {s2_path}", flush=True)
        with open(s2_path) as f:
            utterances = json.load(f)
    else:
        print(f"[v2] Stage 2: Generating asymmetric utterances in parallel ({len(interactions)} interactions)...", flush=True)
        t2 = time.perf_counter()

        def gen_ix_utts(ix):
            res = call_llm(
                STAGE2_SYSTEM,
                STAGE2_USER_TMPL.format(
                    brief_json=brief_json,
                    beat_overview_json=beat_overview_json,
                    interaction_id=ix["interaction_id"],
                    interaction_json=json.dumps(ix, indent=2, ensure_ascii=False),
                ),
                model=model,
                temperature=0.75,
                max_tokens=20000,
                reasoning_effort="low",
            )
            return ix["interaction_id"], res

        all_beat_utts = []
        s2_cost = 0.0
        s2_tokens = 0
        with ThreadPoolExecutor(max_workers=4) as ex:
            for ix_id, res in ex.map(gen_ix_utts, interactions):
                bu = res["parsed"].get("beat_utterances", [])
                all_beat_utts.extend(bu)
                s2_cost += res["usage"]["cost"]
                s2_tokens += res["usage"]["total_tokens"]
                n_u = sum(len(x.get("utterances", [])) for x in bu)
                print(f"  -> {ix_id}: {n_u} utterances ({res['elapsed_s']}s, ${res['usage']['cost']:.5f})", flush=True)

        utterances = {"scene_id": SCENARIO_BRIEF["scene_id"], "beat_utterances": all_beat_utts}
        metrics["stages"]["stage2"] = {"elapsed_s": round(time.perf_counter() - t2, 2), "usage": {"cost": round(s2_cost, 6), "total_tokens": s2_tokens}}
        with open(s2_path, "w") as f:
            json.dump(utterances, f, indent=2, ensure_ascii=False)

    # Stage 3a: Parallel Per-Interaction Bottom-Up Chunk Extraction + Tagging
    s3a_path = os.path.join(out_dir, "stage3a_per_interaction.json")
    utt_by_beat = {bu["beat_id"]: bu for bu in utterances.get("beat_utterances", [])}
    if resume and os.path.exists(s3a_path):
        print(f"[v2] Stage 3a: Resuming from {s3a_path}", flush=True)
        with open(s3a_path) as f:
            per_ix_results = json.load(f)
    else:
        print(f"[v2] Stage 3a: Bottom-up chunking & annotation in parallel ({len(interactions)} interactions)...", flush=True)
        t3a = time.perf_counter()

        def chunk_ix(ix):
            ix_payload = [
                {
                    "beat_id": b["beat_id"],
                    "speaker": b["speaker"],
                    "intent_label": b["intent_label"],
                    "utterances": utt_by_beat.get(b["beat_id"], {}).get("utterances", []),
                }
                for b in ix["beats"]
            ]
            res = call_llm(
                STAGE3A_SYSTEM,
                STAGE3A_USER_TMPL.format(
                    interaction_id=ix["interaction_id"],
                    interaction_title=ix["title"],
                    interaction_utterances_json=json.dumps(ix_payload, indent=2, ensure_ascii=False),
                ),
                model=model,
                temperature=0.25,
                max_tokens=24000,
                reasoning_effort="medium",
            )
            return ix["interaction_id"], res

        per_ix_results = []
        s3a_cost = 0.0
        s3a_tokens = 0
        with ThreadPoolExecutor(max_workers=4) as ex:
            for ix_id, res in ex.map(chunk_ix, interactions):
                parsed = res["parsed"]
                per_ix_results.append(parsed)
                s3a_cost += res["usage"]["cost"]
                s3a_tokens += res["usage"]["total_tokens"]
                n_f = len(parsed.get("form_chunks", []))
                n_a = len(parsed.get("annotated_utterances", []))
                n_empty = sum(1 for a in parsed.get("annotated_utterances", []) if not a.get("chunk_ids"))
                print(f"  -> {ix_id}: {n_f} F: chunks, {n_a} annotated ({n_empty} empty) ({res['elapsed_s']}s, ${res['usage']['cost']:.5f})", flush=True)

        metrics["stages"]["stage3a"] = {"elapsed_s": round(time.perf_counter() - t3a, 2), "usage": {"cost": round(s3a_cost, 6), "total_tokens": s3a_tokens}}
        with open(s3a_path, "w") as f:
            json.dump(per_ix_results, f, indent=2, ensure_ascii=False)

    # Stage 3b: Diff-based Global Consolidation + Buildup Sequences + Deterministic Remapping
    # (Re-emitting 185+ chunks verbatim blew past 32k tokens; diff mode merges deterministically in Python)
    from pipeline_v3 import STAGE3B_DIFF_SYSTEM, STAGE3B_DIFF_USER_TMPL, apply_diff_consolidation
    print(f"[v2] Stage 3b: Diff-based global consolidation & buildup sequences...", flush=True)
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
        STAGE3B_DIFF_SYSTEM,
        STAGE3B_DIFF_USER_TMPL.format(
            per_ix_compact_json=json.dumps(per_ix_compact, indent=2, ensure_ascii=False),
            learner_utterances_json=json.dumps(learner_utts, indent=2, ensure_ascii=False),
            scene_id=SCENARIO_BRIEF["scene_id"],
        ),
        model=model,
        temperature=0.2,
        max_tokens=24000,
        reasoning_effort="medium",
    )
    diff = s3b["parsed"]
    metrics["stages"]["stage3b"] = {"elapsed_s": s3b["elapsed_s"], "usage": s3b["usage"], "finish_reason": s3b["finish_reason"]}
    with open(os.path.join(out_dir, "stage3b_diff_raw.json"), "w") as f:
        json.dump(diff, f, indent=2, ensure_ascii=False)

    abstraction = apply_diff_consolidation(per_ix_results, diff)
    with open(os.path.join(out_dir, "stage3_abstraction.json"), "w") as f:
        json.dump(abstraction, f, indent=2, ensure_ascii=False)

    print(
        f"  -> Consolidated: {len(abstraction['atomic_slots'])} slots, "
        f"{len(abstraction['meaning_codes'])} M: codes, "
        f"{len(abstraction['form_chunks'])} F: chunks ({len(diff.get('f_merges') or {})} merged), "
        f"{len(abstraction['buildup_sequences'])} buildup sequences "
        f"({s3b['elapsed_s']}s, ${s3b['usage']['cost']:.5f})",
        flush=True,
    )

    total_cost = sum(st["usage"]["cost"] for st in metrics["stages"].values())
    total_wall = round(time.perf_counter() - t_start, 2)
    metrics["total_cost_usd"] = round(total_cost, 6)
    metrics["total_elapsed_s"] = total_wall

    combined = {
        "meta": {
            "version": "v2",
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

    print(f"[v2] Done! Wall time: {total_wall}s, Total cost: ${total_cost:.5f}. Saved to {out_path}", flush=True)
    return combined


if __name__ == "__main__":
    base = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs", "v2")
    run_v2(base)
