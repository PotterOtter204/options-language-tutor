#!/usr/bin/env python3
"""
Scene Content Generation Pipeline — V3 (Purpose- & Runtime-Explained Prompting + Diff-Based Consolidation)

Key hypotheses tested vs V1/V2:
  1. Purpose-driven prompting: Instead of prescriptive "DO NOT" checklists, explain *how the
     downstream runtime engine and learner progression loop actually consume this JSON*
     (blackboard state machine, Jev semantic intent router, mastery-weighted NPC variant
     sampling, pre-cached audio, atomic slot substitution, isolated chunk drills & Pimsleur
     buildups, and M: semantic credit assignment). Let the model reason from first principles.
  2. Fast, lossless Stage 3b consolidation: Rather than having the model re-emit 150+ chunks
     verbatim (which bottlenecked V2 at >3 min), Stage 3b outputs ONLY canonical atomic_slots,
     canonical meaning_codes, `f_merges` / `f_edits` diffs, and `buildup_sequences`, then
     Python deterministically merges & remaps everything in <10ms.
  3. Model-agnostic CLI (`--model`) so we can compare `google/gemini-4-hydrogen` vs
     `google/gemini-4-carbon` on the exact same pipeline.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_llm, DEFAULT_LLM_MODEL
from pipeline_v1 import SCENARIO_BRIEF

ARCHITECTURE_CONTEXT = """=== HOW THIS CONTENT IS USED IN THE LANGUAGE APP ===
You are authoring structured scene content for a spoken-only Spanish practice app built on Transfer-Appropriate Processing (no multiple choice, no fill-in-the-blank). Every piece of data you create feeds a real 4-stage learning loop and runtime engine:

1. STAGE 1 — ISOLATED CHUNK PRACTICE:
   Learners practice spoken retrieval (EN <-> ES) of individual meaningful `F:` chunks in isolation before entering roleplay. A chunk should feel like a natural acoustic and semantic unit worth building into muscle memory — NOT single isolated function words, and NOT stiff 8-word whole sentences that cannot be recombined.

2. STAGE 2 — MULTI-CHUNK ASSEMBLY & OVERLAPPING BUILDUPS:
   Learners assemble longer turns via Pimsleur-style overlapping buildups (e.g., "para llevar" -> "un café con leche para llevar" -> "Quisiera un café con leche para llevar, por favor") and templated sentences with `{ATOMIC_SLOT}` substitution. When the app substitutes any value from an atomic slot into a template, the resulting Spanish sentence MUST remain 100% grammatical (gender/number agreement and prepositions must hold cleanly without custom grammar code).

3. STAGE 3 & 4 — ROLEPLAY ENGINE & MASTERY-WEIGHTED NPC SELECTION:
   - A deterministic Blackboard tracks scene state slots (e.g. whether a drink is ordered, milk chosen, dine-in vs takeaway decided, paid). Compound learner turns can fill multiple slots at once so the barista skips redundant follow-up questions.
   - On each learner turn, a lightweight semantic router (`typesafe/jev-1.13`) routes what the learner said to one of the scene's learner beats (or `none_fit`). Learner beat boundaries therefore need to be semantically clear and non-overlapping.
   - On each NPC turn, the engine chooses an eligible NPC beat and selects ONE concrete utterance variant from that beat, weighted inversely by the learner's comprehension mastery of the `F:` chunks tagged on that variant (`weight = (100 - mastery) + 15`), and plays pre-cached audio.
   - Think through the runtime consequences of this:
     * Every variant inside an NPC beat must make complete conversational sense whenever that beat's preconditions hold and must fit the beats that can follow it.
     * Because the engine weights NPC variant selection by `F:` chunk mastery and trains weak chunks in Stage 1, every utterance needs its meaningful `F:` chunks tagged so the mastery graph can see what idioms and regional phrasings the learner heard.
     * Production vs. Comprehension asymmetry: A beginner learner only needs 1–2 reliable, consistent Neutral Latin American phrasings to accomplish each objective, whereas NPC comprehension needs a wide, authentic spread of native Spanish (Neutral LatAm, Mexico, Spain, Colombia, Argentina; polite, casual, fast spoken) so learners can understand real people anywhere.

4. MEANING GRADING (`M:` CODES) VS. FORM TRACKING (`F:` CHUNKS):
   - `M:` codes represent language-agnostic, cross-scene semantic atoms (e.g. `M:REQ_ITEM`, `M:TAKEAWAY`, `M:ASK_PRICE`). At runtime, `typesafe/jev-1.13` evaluates each expected `M:` code via its `grading_prompt` (a yes/no meaning check) to credit learners even when they paraphrase or partially succeed.
   - `F:` chunks represent the surface Spanish expressions that realize those meanings (marked `prod_and_comp` if learners produce them, or `comp_only` if only NPCs say them)."""

STAGE1_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 1: SCENE SKELETON ===
Design the interaction flow, story beats, and blackboard state machine for this scenario.
Reason carefully through how a real playthrough unfolds turn by turn:
- Break the scene into 3–4 natural chronological interactions.
- Tag each beat with frequency (`always`, `usually`, `sometimes`).
- Ensure every NPC beat has clean preconditions and a coherent scope so any variant generated for it will make sense at runtime and transition smoothly to the learner's next turn (or cleanly end the scene).
- Keep learner beats semantically distinct (~10–14 beats) so Jev routes them without ambiguity, and note which learner beats can be bundled into compound turns.

Return ONLY valid JSON matching the requested schema."""
)

STAGE1_USER_TMPL = """Design the Stage 1 Scene Skeleton for this scenario:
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
          "intent_label": "crisp, distinct plain-English description of the speaker's intent (used directly as the Jev routing label for learner beats)",
          "runtime_notes": "brief note on conversational context/scope so Stage 2 dialogue stays 100% playable at runtime",
          "preconditions": {{"slot_name": "expected_value"}},
          "state_effects": {{"slot_name": "new_value"}},
          "can_bundle_with": ["optional learner beat_ids combinable in one compound turn"],
          "next_beat_candidates": ["beat_ids that can follow (or [] if terminal)"]
        }}
      ]
    }}
  ]
}}"""

STAGE2_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 2: CONCRETE SPOKEN UTTERANCES (ONE INTERACTION) ===
Write authentic, concrete spoken Spanish utterances (no `{SLOT}` placeholders yet — abstraction happens in Stage 3) for every beat in the given interaction.

Think through how these lines will be experienced by the learner:
- For **NPC beats (comprehension)**: Write 8–9 genuinely varied, natural things a real barista would say, spanning Neutral LatAm, Mexico, Spain, Colombia, and Argentina across polite, casual, and fast-spoken registers. Keep regional vocabulary authentic to each tagged dialect, and make sure EVERY variant fits the beat's exact runtime context and next-turn flow so the engine can sample any variant safely.
- For **Learner beats (production)**: Write 1 primary recommended phrasing + 1 optional natural alternative (max 2 total), locked to consistent, polite everyday Neutral Latin American Spanish at A1–A2 level.

Return ONLY valid JSON."""
)

STAGE2_USER_TMPL = """Scenario brief:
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

STAGE3A_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 3A: PEDAGOGICAL CHUNKING & ANNOTATION (ONE INTERACTION) ===
Segment this interaction's concrete utterances into reusable `F:` form chunks, `M:` normalized meaning codes, and `{ATOMIC_SLOT}` templates.

Use your linguistic and pedagogical judgment guided by how the app uses this data:
- Learners practice `F:` chunks in isolation before roleplay, and the roleplay engine selects NPC lines based on `F-comp` mastery — so **every utterance (both NPC and learner)** should be linked to the meaningful `F:` chunks it contains, and chunks should be reusable, natural spoken units rather than single isolated words or overly rigid full-sentence blocks.
- Reuse the same `F:` chunk ID whenever multiple utterances share a phrase.
- Keep `M:` meaning codes semantically clean and cross-scene reusable (e.g. a politeness marker like `por favor` carries politeness, not item-ordering meaning).
- Ensure every `{ATOMIC_SLOT}` substitutes cleanly into every `template_es` where you use it without breaking Spanish gender/number agreement or prepositions.

Return ONLY valid JSON."""
)

STAGE3A_USER_TMPL = """Interaction: {interaction_id} — {interaction_title}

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
      "grading_prompt": "Crisp yes/no question for semantic grader: Did the speaker ...?"
    }}
  ],
  "form_chunks": [
    {{
      "chunk_id": "F:lower_snake",
      "text_es": "Meaningful Spanish chunk (may include {{SLOT_ID}})",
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

STAGE3B_DIFF_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE IN STAGE 3B: GLOBAL CONSOLIDATION & BUILDUP DESIGN (DIFF MODE) ===
Four parallel workers extracted slots, `M:` codes, and `F:` chunks for the 4 interactions of this café scene.
Your job is to unify them into a single clean, coherent scene ontology WITHOUT needing to re-type every unique `F:` chunk verbatim!

Produce:
1. `atomic_slots` + `slot_remap`: Clean unified atomic slots (verify that every value substitutes grammatically into templates across the scene!).
2. `meaning_codes` + `m_remap`: Clean unified cross-scene `M:` codes (~16–24 codes) with sharp, unambiguous `grading_prompt`s for Jev.
3. `f_merges`: A dict mapping duplicate/synonymous `F:` chunk IDs (`old_id -> canonical_id`) so duplicates across interactions merge cleanly. (Chunks NOT in `f_merges` are automatically kept by Python!)
4. `f_overrides`: Optional dict of `chunk_id -> updated_fields` ONLY for chunks whose `text_es`, `meaning_codes`, `track`, or `buildup_from` you want to refine/fix (for instance, promoting a chunk to `prod_and_comp`, fixing an `M:` tag, or shortening an overly long chunk).
5. `buildup_sequences`: 6–8 overlapping Pimsleur-style progressive spoken drill sequences for the core learner production beats, showing how shorter chunks build smoothly into full natural counter turns.

Return ONLY valid JSON."""
)

STAGE3B_DIFF_USER_TMPL = """Per-interaction slots, M: codes, and F: chunks (compact):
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
      "text_es": "optional refined text",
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
      "sequence_id": "buildup_order_drink",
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


def apply_diff_consolidation(per_ix_results, diff):
    """Deterministically apply slot_remap, m_remap, f_merges, and f_overrides in Python."""
    slot_remap = diff.get("slot_remap") or {}
    m_remap = diff.get("m_remap") or {}
    f_merges = diff.get("f_merges") or {}
    f_overrides = diff.get("f_overrides") or {}

    # Resolve transitive f_merges safely
    def resolve_f(fid):
        seen = set()
        cur = fid
        while cur in f_merges and cur not in seen:
            seen.add(cur)
            cur = f_merges[cur]
        return cur

    # Canonical slots and M: codes
    atomic_slots = list(diff.get("atomic_slots", []))
    valid_slots = {s["slot_id"] for s in atomic_slots}
    fallback_slots = {s["slot_id"]: s for r in per_ix_results for s in r.get("atomic_slots", [])}

    meaning_codes = list(diff.get("meaning_codes", []))
    valid_m = {m["code"] for m in meaning_codes}
    fallback_m = {m["code"]: m for r in per_ix_results for m in r.get("meaning_codes", [])}

    # Merge all form_chunks from interactions deterministically
    merged_chunks = {}
    for r in per_ix_results:
        for c in r.get("form_chunks", []):
            cid = resolve_f(c["chunk_id"])
            if cid not in merged_chunks:
                merged_chunks[cid] = {
                    "chunk_id": cid,
                    "text_es": c.get("text_es", ""),
                    "english": c.get("english", ""),
                    "meaning_codes": list(c.get("meaning_codes", [])),
                    "track": c.get("track", "comp_only"),
                    "dialect": c.get("dialect", "pan_hispanic"),
                    "buildup_from": list(c.get("buildup_from") or []),
                    "explainer_note": c.get("explainer_note", ""),
                }
            else:
                # Promote track to prod_and_comp if any occurrence is prod_and_comp
                if c.get("track") == "prod_and_comp":
                    merged_chunks[cid]["track"] = "prod_and_comp"
                for mc in c.get("meaning_codes", []):
                    if mc not in merged_chunks[cid]["meaning_codes"]:
                        merged_chunks[cid]["meaning_codes"].append(mc)

    # Apply f_overrides
    for cid, patch in f_overrides.items():
        rcid = resolve_f(cid)
        if rcid in merged_chunks and isinstance(patch, dict):
            for k, v in patch.items():
                if v is not None:
                    merged_chunks[rcid][k] = v

    # Remap slots, M: codes, and buildup_from inside chunks
    for c in merged_chunks.values():
        txt = c["text_es"]
        for old_s, new_s in slot_remap.items():
            txt = txt.replace("{" + old_s + "}", "{" + new_s + "}")
        c["text_es"] = txt

        clean_ms = []
        for mc in c["meaning_codes"]:
            mapped = m_remap.get(mc, mc)
            if mapped not in valid_m and mc in fallback_m:
                meaning_codes.append(fallback_m[mc])
                valid_m.add(mc)
                mapped = mc
            if mapped in valid_m and mapped not in clean_ms:
                clean_ms.append(mapped)
        c["meaning_codes"] = clean_ms
        c["buildup_from"] = [resolve_f(x) for x in c.get("buildup_from", []) if resolve_f(x) in merged_chunks and resolve_f(x) != c["chunk_id"]]

    # Remap all annotated_utterances
    annotated_all = []
    used_f = set()
    for r in per_ix_results:
        for a in r.get("annotated_utterances", []):
            tmpl = a.get("template_es", "")
            for old_s, new_s in slot_remap.items():
                tmpl = tmpl.replace("{" + old_s + "}", "{" + new_s + "}")
            for sm in re.findall(r"\{([A-Z0-9_]+)\}", tmpl):
                if sm not in valid_slots and sm in fallback_slots:
                    atomic_slots.append(fallback_slots[sm])
                    valid_slots.add(sm)

            clean_ms = []
            for mc in a.get("meaning_codes", []):
                mapped = m_remap.get(mc, mc)
                if mapped not in valid_m and mc in fallback_m:
                    meaning_codes.append(fallback_m[mc])
                    valid_m.add(mc)
                    mapped = mc
                if mapped in valid_m and mapped not in clean_ms:
                    clean_ms.append(mapped)

            clean_fs = []
            for fc in a.get("chunk_ids", []):
                mapped = resolve_f(fc)
                if mapped in merged_chunks and mapped not in clean_fs:
                    clean_fs.append(mapped)
                    used_f.add(mapped)

            annotated_all.append({
                "utt_id": a["utt_id"],
                "beat_id": a["beat_id"],
                "template_es": tmpl,
                "meaning_codes": clean_ms,
                "chunk_ids": clean_fs,
            })

    # Remap buildup_sequences
    buildup_sequences = diff.get("buildup_sequences", [])
    for seq in buildup_sequences:
        for st in seq.get("steps", []):
            st["chunk_ids"] = [resolve_f(fc) for fc in st.get("chunk_ids", []) if resolve_f(fc) in merged_chunks]
            used_f.update(st["chunk_ids"])

    # Keep only chunks referenced by utterances or buildup_sequences (or their buildup_from parents)
    changed = True
    while changed:
        changed = False
        for fid in list(used_f):
            for parent in merged_chunks.get(fid, {}).get("buildup_from", []):
                if parent not in used_f and parent in merged_chunks:
                    used_f.add(parent)
                    changed = True

    final_chunks = [c for cid, c in merged_chunks.items() if cid in used_f]
    return {
        "scene_id": SCENARIO_BRIEF["scene_id"],
        "atomic_slots": atomic_slots,
        "meaning_codes": meaning_codes,
        "form_chunks": final_chunks,
        "buildup_sequences": buildup_sequences,
        "annotated_utterances": annotated_all,
    }


def run_v3(out_dir, model=DEFAULT_LLM_MODEL, version_tag="v3", resume=True):
    os.makedirs(out_dir, exist_ok=True)
    brief_json = json.dumps(SCENARIO_BRIEF, indent=2, ensure_ascii=False)
    metrics = {"version": version_tag, "model": model, "stages": {}}
    t_start = time.perf_counter()

    # Stage 1: Purpose-driven Skeleton
    s1_path = os.path.join(out_dir, "stage1_skeleton.json")
    if resume and os.path.exists(s1_path):
        print(f"[{version_tag}] Stage 1: Resuming from {s1_path}", flush=True)
        with open(s1_path) as f:
            skeleton = json.load(f)
    else:
        print(f"[{version_tag}] Stage 1: Generating scene skeleton with {model}...", flush=True)
        s1 = call_llm(
            STAGE1_SYSTEM,
            STAGE1_USER_TMPL.format(brief_json=brief_json),
            model=model,
            temperature=0.4,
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

    # Stage 2: Parallel Per-Interaction Utterances
    s2_path = os.path.join(out_dir, "stage2_utterances.json")
    if resume and os.path.exists(s2_path):
        print(f"[{version_tag}] Stage 2: Resuming from {s2_path}", flush=True)
        with open(s2_path) as f:
            utterances = json.load(f)
    else:
        print(f"[{version_tag}] Stage 2: Generating asymmetric utterances in parallel ({len(interactions)} interactions)...", flush=True)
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

    # Stage 3a: Parallel Per-Interaction Chunking & Annotation
    s3a_path = os.path.join(out_dir, "stage3a_per_interaction.json")
    utt_by_beat = {bu["beat_id"]: bu for bu in utterances.get("beat_utterances", [])}
    if resume and os.path.exists(s3a_path):
        print(f"[{version_tag}] Stage 3a: Resuming from {s3a_path}", flush=True)
        with open(s3a_path) as f:
            per_ix_results = json.load(f)
    else:
        print(f"[{version_tag}] Stage 3a: Bottom-up chunking & annotation in parallel ({len(interactions)} interactions)...", flush=True)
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

    # Stage 3b: Fast Diff-Based Global Consolidation + Buildup Sequences
    print(f"[{version_tag}] Stage 3b: Diff-based global consolidation & Pimsleur buildup design...", flush=True)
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
            "version": version_tag,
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

    print(f"[{version_tag}] Done! Wall time: {total_wall}s, Total cost: ${total_cost:.5f}. Saved to {out_path}", flush=True)
    return combined


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", default=DEFAULT_LLM_MODEL)
    ap.add_argument("--tag", default="v3_hydrogen")
    ap.add_argument("--no-resume", action="store_true")
    args = ap.parse_args()

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs", args.tag)
    run_v3(out, model=args.model, version_tag=args.tag, resume=not args.no_resume)
