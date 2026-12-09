#!/usr/bin/env python3
"""
Stage 4: Scene-Agnostic Adversarial Coverage & Live-Jev Verification Loop.

Works out-of-the-box on ANY generated `scene_complete.json` (café, restaurant, hotel, taxi, etc.):
  - Auto-generates 6 scene-appropriate blind A1-A2 learner personas + 3 off-tree controls
    for any non-café scene (or uses the standard café benchmark personas for `cafe_counter_a1a2`
    so before/after runs are apples-to-apples comparable!).
  - Dynamically derives blackboard snapshots from each NPC beat's declared preconditions.
  - Supports `--verify-personas-only` to quickly re-run the exact same 6 live personas on a
    patched scene and compare before/after completion & stall rates!
"""
import argparse
import concurrent.futures
import json
import os
import statistics
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_jev, call_llm
from roleplay_engine import DEFAULT_SCENE, RoleplaySession

RED_TEAM_MODEL = "google/gemini-4-hydrogen"
JUDGE_MODEL = "google/gemini-4-carbon"

CAFE_PERSONAS = [
    {
        "id": "hesitant_beginner",
        "name": "Hesitant A1 Beginner",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "brief": (
            "You are a polite but slightly nervous A1 Spanish beginner walking into a neighborhood café. "
            "At first, just greet the barista back and ask for a moment to look at the menu or ask how much a cappuccino costs before deciding. "
            "At one point during the conversation, pretend the barista spoke too fast and ask them to repeat or speak more slowly. "
            "Then finish ordering a simple coffee, pay, and leave politely."
        ),
    },
    {
        "id": "dietary_customizer",
        "name": "Dietary / Picky Customizer",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "brief": (
            "You are an A2 Spanish learner with dietary preferences. Before or while ordering, ask about an allergen or gluten-free option "
            "(e.g., whether a pastry has nuts or if they have something gluten-free). Order an iced or decaf coffee with a specific tweak "
            "(like no sugar or oat milk), and if you order food, ask if they can warm it up. Finish paying and say goodbye."
        ),
    },
    {
        "id": "pastry_only_and_mind_changer",
        "name": "Pastry-Only / Mind-Changing Customer",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "brief": (
            "You walk into the café ONLY wanting a croissant to go (no coffee or drink). "
            "Try to complete your purchase and pay with cash, and ask for a receipt. "
            "If the barista seems confused or doesn't understand, adapt naturally as a real customer would."
        ),
    },
    {
        "id": "practical_commuter",
        "name": "Practical Commuter in a Hurry",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "brief": (
            "You are an A2 Spanish speaker in a mild hurry. Order a coffee with size, milk, and takeaway in one go if you can. "
            "Also ask a practical café question during the visit — such as where the restroom is, the Wi-Fi password, or where to wait for your order. "
            "Pay by card and say goodbye."
        ),
    },
    {
        "id": "non_coffee_and_second_item",
        "name": "Tea Drinker Who Changes Mind / Adds Item",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "brief": (
            "You don't drink coffee or milk. Order a green tea or juice. When asked about options, clarify naturally "
            "(you can also ask what options they have, or change your mind once about your drink or size). "
            "When asked if you want anything else, add a bottle of water or snack. Finish paying and leave."
        ),
    },
    {
        "id": "out_of_stock_and_extras",
        "name": "Out-of-Stock Complication + Counter Extras",
        "config": {"trigger_out_of_stock": True, "ask_size": True},
        "brief": (
            "Ask the barista for a recommendation first, then order a coffee and a croissant. "
            "React naturally if anything is out of stock. Around payment or pickup, ask for a small extra like napkins, sugar, or a glass of tap water. "
            "Wrap up politely."
        ),
    },
]

CAFE_OFF_TREE = [
    ("¡Hola, buenos días! ¿Qué le puedo servir hoy?", "¿A qué hora sale el tren al aeropuerto?"),
    ("¡Hola, buenos días! ¿Qué le puedo servir hoy?", "Mi perro se llama Max y tiene tres años."),
    ("Listo, ya quedó el pago. En un momento sale su pedido.", "¿Me puede recomendar un buen hotel barato cerca de aquí?"),
]

AUTO_PERSONA_SYSTEM = """You are designing 6 realistic, diverse A1-A2 Spanish learner personas to stress-test a spoken roleplay scene, PLUS 3 true out-of-domain off-tree test utterances.

How your output is used:
Each persona will play a LIVE multi-turn conversation (up to 8 turns) against our semantic router & state machine, completely blind to the scene's beat list, to uncover natural things a real learner would say that aren't handled or get misrouted.

Design 6 distinct personas tailored to the given scenario:
1. Hesitant A1 beginner (needs a moment, asks to repeat/speak slower, asks a basic price/menu question)
2. Dietary / preference customizer (allergens/vegetarian/special prep or modification)
3. Non-standard / partial transaction (e.g., no reservation / just drinks / skips a typical step / changes mind)
4. Practical / logistical questioner (asks restroom, Wi-Fi, seating preference, bill split, or receipt)
5. Proactive compound speaker (bundles multiple goals into one breath)
6. Inquisitive / recommendation-seeking learner (asks recommendations, adds a small extra like water/napkins, wraps up politely)

Also output 3 completely out-of-domain Spanish utterances (unrelated to this setting) for off-tree rejection checks.

Return ONLY valid JSON:
{
  "personas": [
    {
      "id": "snake_case_id",
      "name": "Short title",
      "brief": "2-3 sentence first-person/second-person persona instruction for the roleplaying learner"
    }
  ],
  "off_tree_controls": [
    {"npc_said": "short opening greeting", "learner_said": "unrelated Spanish sentence"}
  ]
}"""


def get_personas_and_controls(scene, force_auto=False):
    scene_id = scene["skeleton"].get("scene_id", "")
    if scene_id == "cafe_counter_a1a2" and not force_auto:
        return CAFE_PERSONAS, CAFE_OFF_TREE, 0.0

    brief = scene["meta"].get("scenario_brief") or {"title": scene["skeleton"].get("title")}
    res = call_llm(
        AUTO_PERSONA_SYSTEM,
        f"Generate 6 blind test personas and 3 off-tree controls for this scenario:\n{json.dumps(brief, indent=2, ensure_ascii=False)}",
        model=RED_TEAM_MODEL,
        temperature=0.7,
        max_tokens=4000,
        reasoning_effort="low",
    )
    parsed = res["parsed"]
    personas = [
        {"id": p["id"], "name": p["name"], "config": {}, "brief": p["brief"]}
        for p in parsed.get("personas", [])[:6]
    ]
    off_tree = [
        (c.get("npc_said", "¡Hola, buenos días!"), c["learner_said"])
        for c in parsed.get("off_tree_controls", [])[:3]
    ]
    return personas, off_tree, res["usage"]["cost"]


RED_TEAM_SYSTEM = """You are roleplaying as a realistic A1-A2 Spanish learner in an everyday spoken conversation scenario.
You are testing a spoken language-learning app by acting like a genuine human customer—NOT a textbook robot.

How your output is used:
Each turn, you see the conversation transcript so far and produce ONE natural Spanish utterance that your persona would actually speak aloud right now.
Your utterance is immediately sent to the app's real semantic router and state machine, which chooses the NPC's next scripted line (or a "sorry, I didn't catch that" fallback if the app couldn't handle what you said).

Guidelines:
- Stay in character for your persona, speaking natural A1-A2 Latin American Spanish (short to medium spoken turns, 1-2 sentences max).
- If the NPC responds with a fallback ("no entendí") or something nonsensical, react as a real customer would (rephrase once or move on to complete your visit—do not repeat the exact same phrase endlessly).
- Set "done": true ONLY after you have said your final thank-you/goodbye OR if the conversation is completely deadlocked after 2 failed attempts to finish.
- Output strict JSON:
  {
    "text_es": "<your spoken Spanish line>",
    "intent_en": "<brief 5-12 word English description of what you are trying to do on this turn>",
    "done": false
  }
"""


def run_single_persona(scene, persona, max_turns=9):
    sess = RoleplaySession(scene, **(persona.get("config") or {}))
    opening = sess.start()
    scene_title = scene["skeleton"].get("title", "Everyday Spanish roleplay")

    chat_log = [f"NPC: {opening['text_es']}"]
    turns_trace = []
    llm_cost = 0.0
    llm_calls = 0

    for turn_idx in range(1, max_turns + 1):
        if sess.finished:
            break

        user_prompt = (
            f"Scenario: {scene_title}\n"
            f"Persona: {persona['name']}\n"
            f"Instructions: {persona['brief']}\n"
            f"Turn {turn_idx} of max {max_turns}.\n\n"
            f"Conversation so far:\n" + "\n".join(chat_log) + "\n\n"
            "Produce your next single spoken customer turn as JSON."
        )
        res = call_llm(
            RED_TEAM_SYSTEM,
            user_prompt,
            model=RED_TEAM_MODEL,
            temperature=0.75,
            max_tokens=1200,
            reasoning_effort="low",
        )
        llm_cost += res["usage"]["cost"]
        llm_calls += 1
        parsed = res["parsed"]
        text_es = (parsed.get("text_es") or "").strip()
        intent_en = (parsed.get("intent_en") or "").strip()
        wants_done = bool(parsed.get("done", False))
        if not text_es:
            break

        npc_before = sess.last_npc_text
        rec = sess.step(text_es)
        chat_log.append(f"Customer (you): {text_es}")

        if rec["npc_reply"]:
            npc_after = rec["npc_reply"]["text_es"]
            npc_beat_after = rec["npc_reply"]["beat_id"]
            chat_log.append(f"NPC: {npc_after}")
        elif sess.finished:
            npc_after = "[SCENE CLOSED CLEANLY]"
            npc_beat_after = "END"
        elif rec["status"] in ("NONE_FIT", "LOW_CONFIDENCE"):
            npc_after = "Disculpe, no entendí bien. ¿Me puede repetir eso, por favor?"
            npc_beat_after = "FALLBACK_UNHANDLED"
            chat_log.append(f"NPC: {npc_after}")
        else:
            npc_after = "[DEADLOCK: NO ELIGIBLE NPC REPLY]"
            npc_beat_after = "DEADLOCK"
            chat_log.append("NPC: [no response]")

        turns_trace.append({
            "turn": turn_idx,
            "barista_prev": npc_before,
            "learner_said": text_es,
            "learner_intent_en": intent_en,
            "jev_status": rec["status"],
            "picked": rec["picked"],
            "confidence": rec["confidence"],
            "triggered_bundles": rec["triggered_bundles"],
            "triggered_sides": rec.get("triggered_sides", []),
            "flags": rec["flags"],
            "npc_reply_beat": npc_beat_after,
            "npc_reply_text": npc_after,
            "latency_s": rec["latency_s"],
        })

        if wants_done and turn_idx >= 3:
            break

    return {
        "persona_id": persona["id"],
        "persona_name": persona["name"],
        "opening_npc": {"beat_id": opening["beat_id"], "text_es": opening["text_es"]},
        "finished_cleanly": sess.finished,
        "final_blackboard": sess.blackboard,
        "turns": turns_trace,
        "llm_calls": llm_calls,
        "llm_cost_usd": round(llm_cost, 6),
        "jev_calls": len(sess.jev_latencies),
        "jev_cost_usd": round(sess.total_jev_cost, 6),
    }


PROBE_GEN_SYSTEM = """You are an experienced Spanish language teacher and UX researcher stress-testing a spoken roleplay scene for A1-A2 learners.

How your output is used:
For each NPC prompt below, we will send the customer responses you generate straight into our live semantic router (which maps customer speech to pre-authored conversation beats).
We want to discover realistic, everyday things a real customer or A1-A2 learner would naturally say in reply to each NPC line that the app might NOT currently handle—or might misroute into the wrong reply.

Guidelines:
- You are intentionally NOT shown the app's existing learner beat list so you don't anchor on it.
- For each NPC prompt, propose 3–4 genuinely distinct, realistic A1-A2 Spanish customer utterances (mix of ordinary moves, clarifications, practical side questions, mid-scene tweaks, and beginner survival phrases). Keep every probe something a real person could plausibly say in this setting.
- Output strict JSON:
  {
    "probes": [
      {
        "npc_beat_id": "<id from input>",
        "barista_said": "<exact NPC line>",
        "learner_said": "<natural Spanish utterance>",
        "intent_en": "<brief English description of customer intent>"
      }
    ]
  }
"""


def _snapshot_for_npc_beat(scene, npc_beat):
    """Dynamically construct a valid blackboard snapshot from slot initials + NPC beat's preconditions & effects."""
    bb = {}
    for s in scene["skeleton"].get("blackboard_slots", []):
        raw = s.get("initial")
        if s.get("type") == "boolean":
            bb[s["name"]] = raw if isinstance(raw, bool) else str(raw).strip().lower() == "true"
        else:
            bb[s["name"]] = raw
    for k, v in (npc_beat.get("preconditions") or {}).items():
        if k in bb and v not in ("any", None):
            bb[k] = v
    for k, v in (npc_beat.get("state_effects") or {}).items():
        if k in bb:
            bb[k] = v
    return bb


def run_blind_probes(scene):
    utt_by_beat = {bu["beat_id"]: bu["utterances"] for bu in scene["utterances"]["beat_utterances"]}
    npc_lines = []
    npc_beat_map = {}
    for ix in scene["skeleton"]["interactions"]:
        for b in ix["beats"]:
            if b["speaker"] == "npc" and b.get("beat_type") != "non_advancing_side_beat":
                utts = utt_by_beat.get(b["beat_id"], [])
                if utts:
                    npc_beat_map[b["beat_id"]] = b
                    npc_lines.append({
                        "npc_beat_id": b["beat_id"],
                        "moment": ix["title"],
                        "npc_said": utts[0]["text_es"],
                    })

    # Cap at 10 advancing NPC prompts so probe count stays around 32-36
    npc_lines = npc_lines[:10]
    user_prompt = (
        f"Scenario: {scene['skeleton'].get('title')}\n"
        f"Generate 3–4 realistic, varied A1-A2 customer utterances for each of these {len(npc_lines)} NPC prompts:\n\n"
        + json.dumps(npc_lines, indent=2, ensure_ascii=False)
    )
    res = call_llm(
        PROBE_GEN_SYSTEM,
        user_prompt,
        model=RED_TEAM_MODEL,
        temperature=0.8,
        max_tokens=8000,
        reasoning_effort="low",
    )
    probes = res["parsed"].get("probes", [])

    sess = RoleplaySession(scene, enable_compound_nouls=False, enable_side_nouls=False)
    evaluated = []
    for p in probes:
        nb = npc_beat_map.get(p["npc_beat_id"], {})
        bb = _snapshot_for_npc_beat(scene, nb)
        r = sess.route_utterance(p["learner_said"], npc_said=p["barista_said"], blackboard_override=bb)
        picked = r["picked"]
        conf = r["confidence"]
        precond_ok = True
        sample_npc_reply = ""
        if picked != "none_fit" and picked in sess.beats:
            precond_ok = sess.preconditions_met(sess.beats[picked], bb=bb)
            nxts = [n for n in (sess.beats[picked].get("next_beat_candidates") or []) if n in sess.beats and sess.beats[n]["speaker"] == "npc"]
            if nxts and utt_by_beat.get(nxts[0]):
                sample_npc_reply = f"[{nxts[0]}] {utt_by_beat[nxts[0]][0]['text_es']}"
            elif not (sess.beats[picked].get("next_beat_candidates") or []):
                sample_npc_reply = "[SCENE CLOSED CLEANLY]"

        evaluated.append({
            "npc_beat_id": p["npc_beat_id"],
            "barista_said": p["barista_said"],
            "learner_said": p["learner_said"],
            "intent_en": p["intent_en"],
            "picked": picked,
            "confidence": conf,
            "precond_ok": precond_ok,
            "would_trigger_npc": sample_npc_reply,
            "routed_clean": picked != "none_fit" and conf >= 0.70,
        })

    return {
        "probes": evaluated,
        "llm_cost_usd": round(res["usage"]["cost"], 6),
        "jev_calls": len(sess.jev_latencies),
        "jev_cost_usd": round(sess.total_jev_cost, 6),
    }


JUDGE_SYSTEM = """You are the Pragmatic Judge & Curriculum Gatekeeper for an A1-A2 spoken Spanish language-learning app.

How the runtime works:
- Every learner turn hits a fast semantic classifier (`typesafe/jev-1.13`) that chooses one learner `beat_id` from the scene's beat list (or `none_fit`, confidence cutoff 0.70), plus updates a deterministic blackboard and plays a pre-cached NPC audio line for the next eligible NPC beat.
- Frequent responses are cached at $0, so growing a scene up to ~25–50 learner beats is totally fine IF each beat represents a distinct, natural intent that improves realism without colliding semantically with existing beats!
- Beats come in two architectural flavors:
  1. `advancing`: Moves the core transaction forward.
  2. `non_advancing_side_beat`: Answers a realistic side-question or repair move (repeat/slower, browsing, item prices, dietary/allergen safe-deflection, restroom/Wi-Fi, receipt, prep tweak) and returns cleanly to the current blackboard state.

Audit the live execution transcripts and probes and return strict JSON:
{
  "overall_assessment": "<3-5 sentence verdict>",
  "silent_misroutes": [
    {
      "source": "<persona_id turn N or probe>",
      "learner_said": "...",
      "routed_to": "...",
      "confidence": 0.95,
      "barista_reply": "...",
      "why_broken": "..."
    }
  ],
  "state_machine_bugs": [
    {
      "bug_id": "...",
      "evidence": "...",
      "root_cause": "...",
      "recommended_fix": "..."
    }
  ],
  "triaged_proposals": [
    {
      "proposal_id": "...",
      "verdict": "ADD_BEAT | SAFE_DEFLECTION | FIX_SCHEMA_OR_CRITERIA | REJECT",
      "priority": "high | medium | low",
      "beat_type": "advancing | non_advancing_side_beat | n/a",
      "proposed_beat_id": "<snake_case lrn_... or target_beat_id or null>",
      "interaction_title": "<Interaction title prefix>",
      "intent_label": "<crisp, unambiguous Jev routing criterion>",
      "preconditions": {},
      "state_effects": {},
      "sample_npc_reply_es": "<natural Spanish NPC reply or null>",
      "evidence_utterances": [
        {"barista_said": "...", "learner_said": "..."}
      ],
      "rationale": "..."
    }
  ]
}"""


def run_judge(scene, persona_runs, probe_run):
    utt_by_beat = {bu["beat_id"]: bu["utterances"] for bu in scene["utterances"]["beat_utterances"]}
    compact_beats = []
    for ix in scene["skeleton"]["interactions"]:
        for b in ix["beats"]:
            utts = utt_by_beat.get(b["beat_id"], [])
            compact_beats.append({
                "interaction": ix["title"],
                "beat_id": b["beat_id"],
                "speaker": b["speaker"],
                "beat_type": b.get("beat_type", "advancing"),
                "intent_label": b["intent_label"],
                "preconditions": b.get("preconditions"),
                "state_effects": b.get("state_effects"),
                "sample_text_es": utts[0]["text_es"] if utts else "",
            })

    payload = {
        "scene_title": scene["skeleton"]["title"],
        "blackboard_slots": [s["name"] for s in scene["skeleton"]["blackboard_slots"]],
        "current_beats": compact_beats,
        "live_persona_transcripts": [
            {
                "persona_id": p["persona_id"],
                "persona_name": p["persona_name"],
                "finished_cleanly": p["finished_cleanly"],
                "turns": [
                    {
                        "turn": t["turn"],
                        "npc_prev": t["barista_prev"],
                        "learner_said": t["learner_said"],
                        "intent_en": t["learner_intent_en"],
                        "status": t["jev_status"],
                        "picked": t["picked"],
                        "conf": t["confidence"],
                        "bundles": t["triggered_bundles"],
                        "sides": t.get("triggered_sides", []),
                        "flags": t["flags"],
                        "npc_reply": f"[{t['npc_reply_beat']}] {t['npc_reply_text']}",
                    }
                    for t in p["turns"]
                ],
            }
            for p in persona_runs
        ],
        "live_probe_results": probe_run["probes"],
    }

    res = call_llm(
        JUDGE_SYSTEM,
        "Audit these live Jev execution results against the current scene:\n\n"
        + json.dumps(payload, indent=2, ensure_ascii=False),
        model=JUDGE_MODEL,
        temperature=0.3,
        max_tokens=20000,
        reasoning_effort="medium",
    )
    return {
        "judgment": res["parsed"],
        "elapsed_s": res["elapsed_s"],
        "usage": res["usage"],
    }


def run_shadow_verification(scene, judge_output, off_tree_controls):
    judgment = judge_output["judgment"]
    proposals = judgment.get("triaged_proposals") or []

    base_criteria = {}
    for ix in scene["skeleton"]["interactions"]:
        for b in ix["beats"]:
            if b["speaker"] == "learner":
                base_criteria[b["beat_id"]] = f"[{ix['title']}] {b['intent_label']}"
    base_criteria["none_fit"] = "None of the other options match what the learner said."

    shadow_criteria = dict(base_criteria)
    added_beats = []
    modified_beats = []
    evidence_cases = []

    for prop in proposals:
        verdict = prop.get("verdict")
        bid = prop.get("proposed_beat_id")
        label = prop.get("intent_label")
        ix_title = prop.get("interaction_title") or scene["skeleton"].get("title", "Scene")
        if verdict in ("ADD_BEAT", "SAFE_DEFLECTION") and bid and label:
            shadow_criteria[bid] = f"[{ix_title}] {label}"
            added_beats.append(bid)
            for ev in prop.get("evidence_utterances") or []:
                if ev.get("learner_said"):
                    evidence_cases.append({
                        "expected_beat": bid,
                        "verdict": verdict,
                        "npc_said": ev.get("barista_said") or ev.get("npc_said") or "¡Hola, buenos días!",
                        "learner_said": ev["learner_said"],
                    })
        elif verdict == "FIX_SCHEMA_OR_CRITERIA" and bid and label and bid in shadow_criteria:
            shadow_criteria[bid] = f"[{ix_title}] {label}"
            modified_beats.append(bid)
            for ev in prop.get("evidence_utterances") or []:
                if ev.get("learner_said"):
                    evidence_cases.append({
                        "expected_beat": bid,
                        "verdict": verdict,
                        "npc_said": ev.get("barista_said") or ev.get("npc_said") or "¡Hola, buenos días!",
                        "learner_said": ev["learner_said"],
                    })

    scene_title = scene["skeleton"].get("title", "Spanish roleplay")
    route_instructions = (
        f"The learner is practicing a spoken Spanish roleplay: '{scene_title}'. "
        "Which conversation beat best matches the primary intent of what the learner just said? "
        "Judge by meaning, not exact words. The learner is an A1-A2 beginner and may make grammar mistakes. "
        "Choose none_fit if no option matches."
    )
    question = {"node": {"type": "choice", "instructions": route_instructions, "criteria": shadow_criteria}}

    total_cost = 0.0
    latencies = []

    utt_by_beat = {bu["beat_id"]: bu["utterances"] for bu in scene["utterances"]["beat_utterances"]}
    predecessor_npc = {}
    for ix in scene["skeleton"]["interactions"]:
        prev_npc = "¡Hola, buenos días!"
        for b in ix["beats"]:
            if b["speaker"] == "npc" and utt_by_beat.get(b["beat_id"]):
                prev_npc = utt_by_beat[b["beat_id"]][0]["text_es"]
                for nxt in b.get("next_beat_candidates") or []:
                    predecessor_npc.setdefault(nxt, prev_npc)
            elif b["speaker"] == "learner":
                predecessor_npc.setdefault(b["beat_id"], prev_npc)

    orig_results = []
    for ix in scene["skeleton"]["interactions"]:
        for b in ix["beats"]:
            if b["speaker"] != "learner":
                continue
            bid = b["beat_id"]
            for u in utt_by_beat.get(bid, []):
                state = {
                    "scene": scene_title,
                    "npc_said": predecessor_npc.get(bid, ""),
                    "learner_said": u["text_es"],
                }
                ans, _, sec, cost = call_jev(state, question)
                total_cost += cost
                latencies.append(sec)
                r = ans["node"]
                picked = r["choice"]
                conf = round(float(r.get("confidence", 0.0)), 3)
                orig_results.append({
                    "expected": bid,
                    "learner_said": u["text_es"],
                    "picked": picked,
                    "confidence": conf,
                    "ok": picked == bid and conf >= 0.70,
                })

    seen_ev = set()
    gap_results = []
    for ev in evidence_cases:
        key = (ev["expected_beat"], ev["learner_said"])
        if key in seen_ev:
            continue
        seen_ev.add(key)
        state = {
            "scene": scene_title,
            "npc_said": ev["npc_said"],
            "learner_said": ev["learner_said"],
        }
        ans, _, sec, cost = call_jev(state, question)
        total_cost += cost
        latencies.append(sec)
        r = ans["node"]
        picked = r["choice"]
        conf = round(float(r.get("confidence", 0.0)), 3)
        gap_results.append({
            "expected": ev["expected_beat"],
            "verdict": ev["verdict"],
            "learner_said": ev["learner_said"],
            "picked": picked,
            "confidence": conf,
            "closed_cleanly": picked == ev["expected_beat"] and conf >= 0.70,
        })

    off_results = []
    for npc_said, learner_said in off_tree_controls:
        state = {"scene": scene_title, "npc_said": npc_said, "learner_said": learner_said}
        ans, _, sec, cost = call_jev(state, question)
        total_cost += cost
        latencies.append(sec)
        r = ans["node"]
        picked = r["choice"]
        conf = round(float(r.get("confidence", 0.0)), 3)
        off_results.append({
            "learner_said": learner_said,
            "picked": picked,
            "confidence": conf,
            "ok": picked == "none_fit" or conf < 0.70,
        })

    orig_ok = sum(1 for r in orig_results if r["ok"])
    gap_ok = sum(1 for r in gap_results if r["closed_cleanly"])
    off_ok = sum(1 for r in off_results if r["ok"])

    return {
        "baseline_node_count": len(base_criteria) - 1,
        "shadow_node_count": len(shadow_criteria) - 1,
        "added_beats": added_beats,
        "modified_beats": modified_beats,
        "original_regression": {
            "passed": orig_ok,
            "total": len(orig_results),
            "pct": round(100 * orig_ok / max(len(orig_results), 1), 1),
            "failures": [r for r in orig_results if not r["ok"]],
        },
        "gap_closure": {
            "closed": gap_ok,
            "total": len(gap_results),
            "pct": round(100 * gap_ok / max(len(gap_results), 1), 1),
            "results": gap_results,
        },
        "off_tree_controls": {
            "passed": off_ok,
            "total": len(off_results),
            "results": off_results,
        },
        "jev_calls": len(latencies),
        "jev_median_ms": round(statistics.median(latencies) * 1000, 1) if latencies else 0,
        "jev_cost_usd": round(total_cost, 6),
    }


def main():
    ap = argparse.ArgumentParser(description="Stage 4 Adversarial Coverage & Live-Jev Verification")
    ap.add_argument("--scene", default=DEFAULT_SCENE, help="Path to scene_complete.json")
    ap.add_argument("--auto-personas", action="store_true", help="Force auto-generating personas even for café")
    ap.add_argument("--verify-personas-only", action="store_true", help="Only run Phase 1A personas to verify a patched scene")
    args = ap.parse_args()

    t0 = time.perf_counter()
    with open(args.scene) as f:
        scene = json.load(f)

    personas, off_tree_controls, persona_gen_cost = get_personas_and_controls(scene, force_auto=args.auto_personas)

    print("=" * 78)
    print(f"PHASE 1: BLIND RED-TEAMER ({RED_TEAM_MODEL}) LIVE AGAINST JEV + BLACKBOARD")
    print(f"Scene: {scene['skeleton'].get('title')} ({len(personas)} personas)")
    print("=" * 78, flush=True)

    with concurrent.futures.ThreadPoolExecutor(max_workers=7) as ex:
        persona_futs = {ex.submit(run_single_persona, scene, p): p["id"] for p in personas}
        probe_fut = None if args.verify_personas_only else ex.submit(run_blind_probes, scene)

        persona_runs = []
        for fut in concurrent.futures.as_completed(persona_futs):
            pr = fut.result()
            persona_runs.append(pr)
            stalls = sum(
                1 for t in pr["turns"]
                if t["jev_status"] != "ROUTED" or any("DEADLOCK" in fl or "PRECONDITION" in fl for fl in t["flags"])
            )
            compound_side_hits = sum(1 for t in pr["turns"] if any("COMPOUND_SIDE_AND_MAIN" in fl for fl in t["flags"]))
            print(
                f"  [Persona] {pr['persona_id']:<30} turns={len(pr['turns'])} "
                f"finished={str(pr['finished_cleanly']):<5} stalls/flags={stalls} compound_side={compound_side_hits} "
                f"(llm=${pr['llm_cost_usd']:.4f}, jev=${pr['jev_cost_usd']:.5f})",
                flush=True,
            )
        persona_runs.sort(key=lambda x: [p["id"] for p in personas].index(x["persona_id"]))
        probe_run = probe_fut.result() if probe_fut else None

    if args.verify_personas_only:
        total_elapsed = round(time.perf_counter() - t0, 2)
        total_cost = round(persona_gen_cost + sum(p["llm_cost_usd"] + p["jev_cost_usd"] for p in persona_runs), 5)
        out_path = os.path.join(os.path.dirname(args.scene), "persona_verify_report.json")
        with open(out_path, "w") as f:
            json.dump({"scene_file": args.scene, "elapsed_s": total_elapsed, "total_cost_usd": total_cost, "persona_runs": persona_runs}, f, indent=2, ensure_ascii=False)
        finished_cnt = sum(1 for p in persona_runs if p["finished_cleanly"])
        total_stalls = sum(
            1 for p in persona_runs for t in p["turns"]
            if t["jev_status"] != "ROUTED" or any("DEADLOCK" in fl or "PRECONDITION" in fl for fl in t["flags"])
        )
        print(f"\nVERIFY SUMMARY: {finished_cnt}/{len(persona_runs)} personas finished cleanly, {total_stalls} stalls/flags ({total_elapsed}s, ${total_cost:.4f}) -> {out_path}")
        return

    probe_stalls = sum(1 for p in probe_run["probes"] if not p["routed_clean"])
    print(
        f"  [Probes ] generated={len(probe_run['probes'])} none_fit/low_conf={probe_stalls} "
        f"(llm=${probe_run['llm_cost_usd']:.4f}, jev=${probe_run['jev_cost_usd']:.5f})",
        flush=True,
    )

    print("\n" + "=" * 78)
    print(f"PHASE 2: PRAGMATIC & PEDAGOGICAL JUDGE ({JUDGE_MODEL})")
    print("=" * 78, flush=True)
    judge_out = run_judge(scene, persona_runs, probe_run)
    j = judge_out["judgment"]
    print(f"  Judge finished in {judge_out['elapsed_s']}s (${judge_out['usage']['cost']:.4f})")
    print(f"  Silent misroutes flagged : {len(j.get('silent_misroutes', []))}")
    print(f"  State-machine bugs found : {len(j.get('state_machine_bugs', []))}")
    verdicts = {}
    for prop in j.get("triaged_proposals", []):
        v = prop.get("verdict", "UNKNOWN")
        verdicts[v] = verdicts.get(v, 0) + 1
    print(f"  Triaged proposals        : {verdicts}", flush=True)

    print("\n" + "=" * 78)
    print("PHASE 3: LIVE-JEV SHADOW VERIFICATION GATE (REGRESSION + GAP CLOSURE)")
    print("=" * 78, flush=True)
    shadow = run_shadow_verification(scene, judge_out, off_tree_controls)
    print(
        f"  Nodes: {shadow['baseline_node_count']} -> {shadow['shadow_node_count']} "
        f"(+{len(shadow['added_beats'])} added, {len(shadow['modified_beats'])} criteria refined)"
    )
    print(
        f"  Original regression : {shadow['original_regression']['passed']}/{shadow['original_regression']['total']} "
        f"({shadow['original_regression']['pct']}%)"
    )
    print(
        f"  Gap closure         : {shadow['gap_closure']['closed']}/{shadow['gap_closure']['total']} "
        f"({shadow['gap_closure']['pct']}%)"
    )
    print(f"  Off-tree controls   : {shadow['off_tree_controls']['passed']}/{shadow['off_tree_controls']['total']}")
    print(f"  Shadow Jev cost     : ${shadow['jev_cost_usd']:.5f} (median {shadow['jev_median_ms']} ms)", flush=True)

    total_elapsed = round(time.perf_counter() - t0, 2)
    total_cost = round(
        persona_gen_cost
        + sum(p["llm_cost_usd"] + p["jev_cost_usd"] for p in persona_runs)
        + probe_run["llm_cost_usd"]
        + probe_run["jev_cost_usd"]
        + judge_out["usage"]["cost"]
        + shadow["jev_cost_usd"],
        5,
    )

    report = {
        "scene_file": args.scene,
        "models": {"red_teamer": RED_TEAM_MODEL, "judge": JUDGE_MODEL, "router": "typesafe/jev-1.13"},
        "elapsed_s": total_elapsed,
        "total_cost_usd": total_cost,
        "phase1_persona_runs": persona_runs,
        "phase1_blind_probes": probe_run,
        "phase2_judge": judge_out,
        "phase3_shadow_verification": shadow,
    }
    out_path = os.path.join(os.path.dirname(args.scene), "adversarial_report.json")
    with open(out_path, "w") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print("\n" + "=" * 78)
    print(f"DONE in {total_elapsed}s | Total pipeline cost: ${total_cost:.4f} | Saved: {out_path}")
    print("=" * 78)


if __name__ == "__main__":
    main()
