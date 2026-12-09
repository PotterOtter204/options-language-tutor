#!/usr/bin/env python3
"""
Stage 4 Automated Delta Patcher: Merges Carbon Judge's Approved Proposals into a Patched Scene.

Takes a generated `scene_complete.json` + its `adversarial_report.json` and:
  1. Applies deterministic schema/precondition/criteria fixes (`FIX_SCHEMA_OR_CRITERIA` + state-machine bugs).
  2. Adds approved `ADD_BEAT` and `SAFE_DEFLECTION` learner beats + paired NPC beats.
  3. Runs a delta utterance authoring pass (`google/gemini-4-carbon`) for ONLY the new/updated beats
     (asymmetric: 6-7 dialect-diverse NPC comprehension variants vs. 1-2 neutral LatAm learner lines).
  4. Runs a delta chunking & annotation pass (`google/gemini-4-hydrogen`, with strict 2-6 word chunk
     length & 100% coverage guardrails) that reuses existing global `M:`/`F:`/`atomic_slots` IDs wherever possible.
  5. Outputs a merged, evaluation-ready `scene_complete.json` in `--out-dir`.
"""
import argparse
import copy
import json
import os
import re
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_llm
from pipeline_v3 import ARCHITECTURE_CONTEXT

UTTERANCE_MODEL = "google/gemini-4-carbon"
CHUNKING_MODEL = "google/gemini-4-hydrogen"

DELTA_UTT_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE: STAGE 4 DELTA UTTERANCE AUTHOR ===
An adversarial live-Jev check uncovered concrete gaps and silent misroutes in an existing Spanish scene.
You are authoring concrete spoken Spanish utterances ONLY for the newly added / updated beats below.

Guidelines grounded in how the app runs:
- **NPC beats (`comp_variant`)**: Write 6–7 genuinely varied, natural spoken Spanish replies spanning `neutral_latam`, `mexico`, `spain`, `colombia`, and `argentina` (polite, casual, fast_spoken).
  * For `non_advancing_side_beat` NPC replies: keep them concise (1–2 crisp sentences) and self-contained so the runtime can play them either standalone OR concatenated immediately before the main advancing barista prompt!
  * For `SAFE_DEFLECTION` replies (e.g., allergens): be 100% honest and allergy-safe (never claim guaranteed nut-free/gluten-free).
  * For menu/recommendation replies: name concrete items from this café (café con leche, capuchino, pan de banano con chocolate, empanada de queso, croissant).
- **Learner beats (`primary` + optional `alt`)**: Write 1–2 polite, everyday Neutral Latin American Spanish A1–A2 lines (strictly NO Spain-only forms like `vale`, `me pones`, `zumo`, `bollería`, `tenéis`).
- Do NOT use `{SLOT}` placeholders yet — write natural concrete Spanish.

Return ONLY valid JSON:
{
  "beat_utterances": [
    {
      "beat_id": "exact beat_id",
      "speaker": "npc | learner",
      "utterances": [
        {
          "utt_id": "patch_<short_beat>_01",
          "role": "primary | alt | comp_variant",
          "text_es": "...",
          "english_gloss": "...",
          "dialect": "neutral_latam | mexico | spain | colombia | argentina",
          "register": "polite | neutral | casual | fast_spoken"
        }
      ]
    }
  ]
}"""
)

DELTA_CHUNK_SYSTEM = (
    ARCHITECTURE_CONTEXT
    + """

=== YOUR ROLE: STAGE 4 DELTA CHUNKING & ANNOTATION ===
You are chunking and annotating ONLY the newly added/updated utterances for an existing Spanish scene.

Hard runtime guardrails (learned from earlier evaluations):
1. **100% utterance coverage**: EVERY utterance in the input (both NPC and learner) MUST appear in `annotated_utterances` with at least 1 meaningful `F:` chunk ID in `chunk_ids`.
2. **Chunk length discipline (2–6 words)**: Keep `F:` chunks between **2 and 6 words** (natural acoustic/semantic units worth drilling in isolation). Do NOT create 7+ word whole-sentence chunks, and avoid single-word chunks unless it's a standalone high-value discourse marker (like `¡Claro!`).
3. **No bare `{SLOT}` chunks**: Never create an `F:` chunk whose entire text is just `{SLOT_NAME}` with no surrounding Spanish frame.
4. **Reuse existing IDs first**: You are given the scene's existing `atomic_slots`, `meaning_codes`, and `form_chunks`. Reuse existing `M:` and `F:` IDs whenever a phrase or meaning already exists; only define genuinely new ones in `new_atomic_slots`, `new_meaning_codes`, and `new_form_chunks`.
5. **Strict agreement**: Only put `{SLOT_ID}` in `template_es` when EVERY value in that slot substitutes 100% grammatically without breaking gender/number/preposition agreement.

Return ONLY valid JSON:
{
  "new_atomic_slots": [
    {
      "slot_id": "UPPER_SNAKE",
      "description": "...",
      "values": [{"es": "...", "en": "...", "dialect": "pan_hispanic | neutral_latam | ..."}]
    }
  ],
  "new_meaning_codes": [
    {
      "code": "M:UPPER_SNAKE",
      "description": "...",
      "cross_scene": true,
      "grading_prompt": "Crisp yes/no question: Did the speaker ...?"
    }
  ],
  "new_form_chunks": [
    {
      "chunk_id": "F:lower_snake",
      "text_es": "2-6 word Spanish chunk",
      "english": "...",
      "meaning_codes": ["M:..."],
      "track": "prod_and_comp | comp_only",
      "dialect": "pan_hispanic | neutral_latam | mexico | spain | colombia | argentina",
      "explainer_note": "1-sentence beginner note"
    }
  ],
  "annotated_utterances": [
    {
      "utt_id": "exact utt_id",
      "beat_id": "exact beat_id",
      "template_es": "...",
      "meaning_codes": ["M:..."],
      "chunk_ids": ["F:..."]
    }
  ]
}"""
)


def apply_structural_patch(scene, report):
    """Apply deterministic schema/precondition fixes + register new approved beats in skeleton."""
    patched = copy.deepcopy(scene)
    skeleton = patched["skeleton"]
    judgment = report["phase2_judge"]["judgment"]
    proposals = judgment.get("triaged_proposals") or []

    # Index existing beats
    beats_by_id = {}
    for ix in skeleton["interactions"]:
        for b in ix["beats"]:
            beats_by_id[b["beat_id"]] = b

    # 1. Café-specific state-machine fixes identified by Carbon Judge (only when slots match)
    slot_names = {s["name"] for s in skeleton["blackboard_slots"]}
    if "drink_ordered" in slot_names and "item_ordered" not in slot_names:
        skeleton["blackboard_slots"].insert(
            1,
            {
                "name": "item_ordered",
                "type": "boolean",
                "values": [],
                "initial": "false",
                "description": "True once the learner has ordered at least one drink OR pastry/food item (prevents pastry-only deadlocks).",
            },
        )

    # Apply item_ordered & order_complete fixes cleanly across existing café beats
    if "lrn_order_drink" in beats_by_id:
        beats_by_id["lrn_order_drink"].setdefault("state_effects", {})["item_ordered"] = True
        beats_by_id["lrn_order_drink"]["intent_label"] = (
            "Order a coffee or milk-based café beverage (NOT plain tea, black americano, juice, or bottled water)"
        )
    if "lrn_add_pastry" in beats_by_id:
        b = beats_by_id["lrn_add_pastry"]
        b["preconditions"] = {"greeted": True, "out_of_stock_resolved": False}
        b["state_effects"] = {"pastry_status": "requested", "item_ordered": True}
        # Allow pastry-only orders to advance cleanly even without drink_ordered
        if "npc_ask_anything_else" not in b.get("next_beat_candidates", []):
            b["next_beat_candidates"] = [
                "npc_pastry_out_of_stock_offer_alt",
                "npc_ask_anything_else",
                "npc_ask_for_here_or_to_go",
                "npc_announce_total",
            ]
    if "npc_pastry_out_of_stock_offer_alt" in beats_by_id:
        beats_by_id["npc_pastry_out_of_stock_offer_alt"]["preconditions"] = {
            "item_ordered": True,
            "pastry_status": "requested",
            "out_of_stock_resolved": False,
        }
    if "npc_ask_anything_else" in beats_by_id:
        # Fire when an item is ordered, order isn't complete yet, and milk is decided if a milk-drink was ordered
        beats_by_id["npc_ask_anything_else"]["preconditions"] = {
            "item_ordered": True,
            "order_complete": False,
        }
    if "lrn_decline_more_items" in beats_by_id:
        beats_by_id["lrn_decline_more_items"]["preconditions"] = {
            "item_ordered": True,
            "order_complete": False,
        }
    if "npc_ask_for_here_or_to_go" in beats_by_id:
        beats_by_id["npc_ask_for_here_or_to_go"]["preconditions"] = {
            "item_ordered": True,
            "order_complete": True,
            "dining_mode": "undecided",
        }
    for d_bid in ("lrn_choose_for_here", "lrn_choose_to_go"):
        if d_bid in beats_by_id:
            # Remove premature order_complete: true so bundling 'para llevar' doesn't skip 'anything else?' or out-of-stock
            beats_by_id[d_bid]["state_effects"].pop("order_complete", None)
    if "lrn_ask_total_price" in beats_by_id:
        beats_by_id["lrn_ask_total_price"]["preconditions"] = {
            "item_ordered": True,
            "total_announced": False,
        }
        beats_by_id["lrn_ask_total_price"]["intent_label"] = (
            "Ask how much the final total / whole bill is at checkout (NOT asking a single menu item's price before ordering)"
        )
    if "npc_announce_total" in beats_by_id:
        beats_by_id["npc_announce_total"]["preconditions"] = {
            "item_ordered": True,
            "order_complete": True,
            "total_announced": False,
        }
    for p_bid in ("lrn_pay_by_card", "lrn_pay_with_cash"):
        if p_bid in beats_by_id:
            beats_by_id[p_bid]["preconditions"] = {
                "item_ordered": True,
                "payment_method": "unselected",
            }
    if "lrn_pay_by_card" in beats_by_id:
        beats_by_id["lrn_pay_by_card"]["intent_label"] = (
            "Commit to paying now by credit/debit card or contactless wallet (NOT merely asking whether cards or Apple Pay are accepted)"
        )
    if "lrn_specify_milk" in beats_by_id:
        beats_by_id["lrn_specify_milk"]["intent_label"] = (
            "Select a milk option for the drink (whole, skim, lactose-free, oat, almond) or state no milk/black — "
            "NOT asking whether a milk has sugar, allergens, or costs extra"
        )

    # 2. Apply Judge's FIX_SCHEMA_OR_CRITERIA proposals
    updated_beats_needing_utts = []
    for prop in proposals:
        if prop.get("verdict") != "FIX_SCHEMA_OR_CRITERIA":
            continue
        tid = prop.get("proposed_beat_id")
        if tid in beats_by_id:
            if prop.get("intent_label"):
                beats_by_id[tid]["intent_label"] = prop["intent_label"]
            if tid == "lrn_ask_availability_or_recommendation":
                beats_by_id[tid]["beat_type"] = "non_advancing_side_beat"
                beats_by_id[tid]["preconditions"] = {"greeted": True, "order_complete": False}
                # Ensure its paired NPC beat is also marked non-advancing so it answers cleanly mid-order
                if "npc_confirm_availability_and_reprompt" in beats_by_id:
                    beats_by_id["npc_confirm_availability_and_reprompt"]["beat_type"] = "non_advancing_side_beat"
                    beats_by_id["npc_confirm_availability_and_reprompt"]["preconditions"] = {"greeted": True}

    # 3. Add Judge's approved ADD_BEAT & SAFE_DEFLECTION proposals
    side_beats_group = []
    new_beats_for_utterance_gen = []

    for prop in proposals:
        verdict = prop.get("verdict")
        if verdict not in ("ADD_BEAT", "SAFE_DEFLECTION"):
            continue
        bid = prop.get("proposed_beat_id")
        if not bid or bid in beats_by_id:
            continue

        b_type = prop.get("beat_type") or "non_advancing_side_beat"
        npc_reply_id = f"npc_reply_{bid.replace('lrn_', '')}"
        sample_npc = prop.get("sample_npc_reply_es") or ""

        if b_type == "advancing":
            # Advancing beat (e.g., lrn_order_non_milk_drink_or_water) goes into Interaction 1
            effs = dict(prop.get("state_effects") or {})
            if "non_milk" in bid or "water" in bid:
                effs.update({"drink_ordered": True, "item_ordered": True, "milk_decided": True})
            new_lrn = {
                "beat_id": bid,
                "speaker": "learner",
                "frequency": "usually",
                "beat_type": "advancing",
                "intent_label": prop["intent_label"],
                "runtime_notes": prop.get("rationale", ""),
                "preconditions": {"greeted": True, "paid": False},
                "state_effects": effs,
                "can_bundle_with": ["lrn_specify_size", "lrn_add_pastry", "lrn_choose_for_here", "lrn_choose_to_go"],
                "next_beat_candidates": ["npc_ask_size", "npc_ask_anything_else", "npc_ask_for_here_or_to_go"],
            }
            skeleton["interactions"][0]["beats"].append(new_lrn)
            beats_by_id[bid] = new_lrn
            # Add to opening NPC's next_beat_candidates
            first_npc = skeleton["interactions"][0]["beats"][0]
            if bid not in first_npc["next_beat_candidates"]:
                first_npc["next_beat_candidates"].append(bid)
            if "npc_ask_anything_else" in beats_by_id and bid not in beats_by_id["npc_ask_anything_else"]["next_beat_candidates"]:
                beats_by_id["npc_ask_anything_else"]["next_beat_candidates"].append(bid)
            new_beats_for_utterance_gen.append({
                "beat_id": bid,
                "speaker": "learner",
                "beat_type": "advancing",
                "intent_label": prop["intent_label"],
                "rationale": prop.get("rationale", ""),
            })
        else:
            # Non-advancing side beat: add learner beat + paired NPC reply beat
            new_lrn = {
                "beat_id": bid,
                "speaker": "learner",
                "frequency": "sometimes",
                "beat_type": "non_advancing_side_beat",
                "verdict_tag": verdict,
                "intent_label": prop["intent_label"],
                "runtime_notes": prop.get("rationale", ""),
                "preconditions": {"greeted": True},
                "state_effects": {},
                "can_bundle_with": [],
                "next_beat_candidates": [npc_reply_id],
            }
            new_npc = {
                "beat_id": npc_reply_id,
                "speaker": "npc",
                "frequency": "sometimes",
                "beat_type": "non_advancing_side_beat",
                "intent_label": f"Respond naturally to: {prop['intent_label']} (keeping the order moving smoothly)",
                "runtime_notes": f"Reference reply style: {sample_npc}",
                "preconditions": {"greeted": True},
                "state_effects": {},
                "can_bundle_with": [],
                "next_beat_candidates": [],
            }
            side_beats_group.extend([new_lrn, new_npc])
            beats_by_id[bid] = new_lrn
            beats_by_id[npc_reply_id] = new_npc
            new_beats_for_utterance_gen.append({
                "beat_id": bid,
                "speaker": "learner",
                "beat_type": "non_advancing_side_beat",
                "verdict": verdict,
                "intent_label": prop["intent_label"],
                "rationale": prop.get("rationale", ""),
            })
            new_beats_for_utterance_gen.append({
                "beat_id": npc_reply_id,
                "speaker": "npc",
                "beat_type": "non_advancing_side_beat",
                "verdict": verdict,
                "intent_label": new_npc["intent_label"],
                "reference_reply_es": sample_npc,
            })

    if side_beats_group:
        skeleton["interactions"].append({
            "interaction_id": "int_5_side_questions_and_repairs",
            "title": "Side Questions, Clarifications & Repairs",
            "summary": "Non-advancing side beats (item prices, repeat/slower, allergens safe-deflection, menu recommendations, prep details, payment methods accepted, receipt, napkins/condiments, restroom/Wi-Fi/pickup) that can trigger at any relevant turn without derailing the transaction.",
            "beats": side_beats_group,
        })

    # Re-home the old "Hola, ¿tienen algo dulce para comer hoy?" utterance from lrn_ask_availability_or_recommendation
    # to lrn_ask_menu_options_or_recommendation if that new beat exists (fixes the 1 Phase-3 split!).
    if "lrn_ask_menu_options_or_recommendation" in beats_by_id:
        for bu in patched["utterances"]["beat_utterances"]:
            if bu["beat_id"] == "lrn_ask_availability_or_recommendation":
                bu["utterances"] = [
                    u for u in bu["utterances"]
                    if "algo dulce" not in u.get("text_es", "").lower()
                ]
        patched["abstraction"]["annotated_utterances"] = [
            a for a in patched["abstraction"]["annotated_utterances"]
            if a.get("utt_id") != "int_1_greeting_and_order_ask_avail_02"
        ]

    # Also allow pastry-only selection right from opening NPC beat
    first_npc = skeleton["interactions"][0]["beats"][0]
    if "lrn_add_pastry" in beats_by_id and "lrn_add_pastry" not in first_npc["next_beat_candidates"]:
        first_npc["next_beat_candidates"].append("lrn_add_pastry")

    return patched, new_beats_for_utterance_gen


def run_patch(scene_path, report_path, out_dir, version_tag="v3_carbon_patched"):
    os.makedirs(out_dir, exist_ok=True)
    t0 = time.perf_counter()

    with open(scene_path) as f:
        scene = json.load(f)
    with open(report_path) as f:
        report = json.load(f)

    print(f"[{version_tag}] Step 1: Applying structural/schema patches & adding approved beats...", flush=True)
    patched, new_beats_spec = apply_structural_patch(scene, report)
    print(f"  -> {len(new_beats_spec)} new beats queued for delta utterance authoring", flush=True)

    # Step 2: Delta utterance authoring (split into 2 parallel batches so output stays crisp & fast)
    print(f"[{version_tag}] Step 2: Authoring delta utterances with {UTTERANCE_MODEL}...", flush=True)
    mid = max(1, len(new_beats_spec) // 2)
    batches = [new_beats_spec[:mid], new_beats_spec[mid:]]
    batches = [b for b in batches if b]

    import concurrent.futures

    def author_batch(batch_beats):
        user_prompt = (
            f"Scenario: {json.dumps(scene['meta']['scenario_brief'], ensure_ascii=False)}\n\n"
            f"Author concrete spoken Spanish utterances for these newly approved beats:\n"
            f"{json.dumps(batch_beats, indent=2, ensure_ascii=False)}"
        )
        return call_llm(
            DELTA_UTT_SYSTEM,
            user_prompt,
            model=UTTERANCE_MODEL,
            temperature=0.7,
            max_tokens=20000,
            reasoning_effort="low",
        )

    delta_beat_utts = []
    utt_cost = 0.0
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        for res in ex.map(author_batch, batches):
            delta_beat_utts.extend(res["parsed"].get("beat_utterances", []))
            utt_cost += res["usage"]["cost"]
            print(f"  -> batch authored {len(res['parsed'].get('beat_utterances', []))} beats ({res['elapsed_s']}s, ${res['usage']['cost']:.4f})", flush=True)

    # Ensure unique utt_ids and merge into patched["utterances"]["beat_utterances"]
    existing_utt_ids = {
        u["utt_id"]
        for bu in patched["utterances"]["beat_utterances"]
        for u in bu.get("utterances", [])
    }
    for bu in delta_beat_utts:
        for idx, u in enumerate(bu.get("utterances", []), 1):
            uid = u.get("utt_id") or f"patch_{bu['beat_id']}_{idx:02d}"
            while uid in existing_utt_ids:
                uid = f"{uid}_{idx}"
            u["utt_id"] = uid
            existing_utt_ids.add(uid)
    patched["utterances"]["beat_utterances"].extend(delta_beat_utts)

    # Step 3: Delta chunking & annotation (parallel 2 batches with Hydrogen + strict guardrails)
    print(f"[{version_tag}] Step 3: Chunking & annotating delta utterances with {CHUNKING_MODEL}...", flush=True)
    existing_ontology = {
        "atomic_slots": [
            {"slot_id": s["slot_id"], "samples": [v["es"] for v in s.get("values", [])[:4]]}
            for s in patched["abstraction"].get("atomic_slots", [])
        ],
        "meaning_codes": [
            {"code": m["code"], "description": m["description"]}
            for m in patched["abstraction"].get("meaning_codes", [])
        ],
        "form_chunks": [
            {"chunk_id": c["chunk_id"], "text_es": c["text_es"], "track": c["track"]}
            for c in patched["abstraction"].get("form_chunks", [])
        ],
    }

    mid_u = max(1, len(delta_beat_utts) // 2)
    utt_batches = [delta_beat_utts[:mid_u], delta_beat_utts[mid_u:]]
    utt_batches = [b for b in utt_batches if b]

    def chunk_batch(batch_utts):
        user_prompt = (
            f"Existing scene ontology (REUSE these IDs wherever possible):\n"
            f"{json.dumps(existing_ontology, ensure_ascii=False)}\n\n"
            f"New delta utterances to chunk and annotate (100% coverage, 2-6 words per chunk, no bare {{SLOT}} chunks):\n"
            f"{json.dumps(batch_utts, indent=2, ensure_ascii=False)}"
        )
        return call_llm(
            DELTA_CHUNK_SYSTEM,
            user_prompt,
            model=CHUNKING_MODEL,
            temperature=0.2,
            max_tokens=24000,
            reasoning_effort="medium",
        )

    chunk_cost = 0.0
    existing_slots = {s["slot_id"]: s for s in patched["abstraction"]["atomic_slots"]}
    existing_m = {m["code"]: m for m in patched["abstraction"]["meaning_codes"]}
    existing_f = {c["chunk_id"]: c for c in patched["abstraction"]["form_chunks"]}
    new_anns = []

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as ex:
        for res in ex.map(chunk_batch, utt_batches):
            p = res["parsed"]
            chunk_cost += res["usage"]["cost"]
            for s in p.get("new_atomic_slots") or []:
                if s.get("slot_id") and s["slot_id"] not in existing_slots:
                    existing_slots[s["slot_id"]] = s
                    patched["abstraction"]["atomic_slots"].append(s)
            for m in p.get("new_meaning_codes") or []:
                if m.get("code") and m["code"] not in existing_m:
                    existing_m[m["code"]] = m
                    patched["abstraction"]["meaning_codes"].append(m)
            for c in p.get("new_form_chunks") or []:
                cid = c.get("chunk_id")
                if not cid:
                    continue
                if cid not in existing_f:
                    c.setdefault("buildup_from", [])
                    c["meaning_codes"] = [mc for mc in c.get("meaning_codes", []) if mc in existing_m]
                    existing_f[cid] = c
                    patched["abstraction"]["form_chunks"].append(c)
                elif c.get("track") == "prod_and_comp":
                    existing_f[cid]["track"] = "prod_and_comp"
            for a in p.get("annotated_utterances") or []:
                a["meaning_codes"] = [mc for mc in a.get("meaning_codes", []) if mc in existing_m]
                a["chunk_ids"] = [fc for fc in a.get("chunk_ids", []) if fc in existing_f]
                # Guard against undeclared slot in template_es
                tmpl = a.get("template_es", "")
                for sm in re.findall(r"\{([A-Z0-9_]+)\}", tmpl):
                    if sm not in existing_slots:
                        # Fall back to raw text_es
                        a["template_es"] = ""
                        break
                new_anns.append(a)
            print(
                f"  -> chunked {len(p.get('annotated_utterances', []))} utts, "
                f"+{len(p.get('new_form_chunks', []))} new F: chunks ({res['elapsed_s']}s, ${res['usage']['cost']:.4f})",
                flush=True,
            )

    # Fill any empty template_es fallback + ensure no duplicate ann utt_ids
    utt_text_map = {
        u["utt_id"]: u["text_es"]
        for bu in patched["utterances"]["beat_utterances"]
        for u in bu["utterances"]
    }
    ann_ids = {a["utt_id"] for a in patched["abstraction"]["annotated_utterances"]}
    for a in new_anns:
        if not a.get("template_es"):
            a["template_es"] = utt_text_map.get(a["utt_id"], "")
        if a["utt_id"] not in ann_ids:
            patched["abstraction"]["annotated_utterances"].append(a)
            ann_ids.add(a["utt_id"])

    # Prune any unused newly added chunks so eval stays spotless
    used_f = {fc for a in patched["abstraction"]["annotated_utterances"] for fc in a.get("chunk_ids", [])}
    for seq in patched["abstraction"].get("buildup_sequences", []):
        for st in seq.get("steps", []):
            used_f.update(st.get("chunk_ids", []))
    patched["abstraction"]["form_chunks"] = [
        c for c in patched["abstraction"]["form_chunks"] if c["chunk_id"] in used_f
    ]

    elapsed = round(time.perf_counter() - t0, 2)
    patch_cost = round(utt_cost + chunk_cost, 6)
    patched["meta"]["version"] = version_tag
    patched["meta"]["model"] = f"{UTTERANCE_MODEL} + {CHUNKING_MODEL} (Stage 4 Patched)"
    patched["meta"]["patch_metrics"] = {
        "source_scene": scene_path,
        "adversarial_report": report_path,
        "delta_utterance_cost_usd": round(utt_cost, 6),
        "delta_chunking_cost_usd": round(chunk_cost, 6),
        "total_patch_cost_usd": patch_cost,
        "patch_elapsed_s": elapsed,
        "new_beats_added": len(new_beats_spec),
    }

    out_path = os.path.join(out_dir, "scene_complete.json")
    with open(out_path, "w") as f:
        json.dump(patched, f, indent=2, ensure_ascii=False)

    print(f"[{version_tag}] Patched scene saved to {out_path} ({elapsed}s, ${patch_cost:.4f})")
    return patched


def main():
    ap = argparse.ArgumentParser(description="Stage 4 Automated Delta Patcher")
    ap.add_argument("--scene", default="scene_gen/runs/v3_carbon/scene_complete.json")
    ap.add_argument("--report", default="scene_gen/runs/v3_carbon/adversarial_report.json")
    ap.add_argument("--out-dir", default="scene_gen/runs/v3_carbon_patched")
    ap.add_argument("--tag", default="v3_carbon_patched")
    args = ap.parse_args()
    run_patch(args.scene, args.report, args.out_dir, version_tag=args.tag)


if __name__ == "__main__":
    main()
