#!/usr/bin/env python3
"""
Conversation Flow & Naturalness Gap Audit using Live Jev Routing (typesafe/jev-1.13).

Runs two live suites against `scene_gen/runs/v3_carbon/scene_complete.json`:
  Suite 1 — 7 Full Multi-Turn Roleplay Trajectories (happy path, compound order + out-of-stock,
            non-milk drink, pastry-only order, broken A1 + decline alt, natural hesitant customer,
            order-change + receipt).
  Suite 2 — 36 Targeted "Reasonable Learner Utterance" Gap Probes across every café phase
            (greetings/pacing, pre-order Qs, drink modifiers, order changes, beginner survival,
            amenities, payment edge cases, plus true off-tree controls).

Outputs a detailed JSON report to `scene_gen/runs/v3_carbon/flow_gap_report.json` and prints
a structured diagnostic summary to stdout.
"""
import copy
import json
import os
import statistics
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from roleplay_engine import DEFAULT_SCENE, RoleplaySession

# ---------------------------------------------------------------------------
# Suite 1: Multi-Turn End-to-End Conversation Trajectories
# ---------------------------------------------------------------------------
CONVERSATION_FLOWS = [
    {
        "id": "flow_1_happy_step_by_step",
        "title": "Happy Path — Step-by-Step Beginner",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "turns": [
            "Hola, quisiera un café con leche, por favor.",
            "Mediano, por favor.",
            "Con leche de avena, por favor.",
            "No, nada más, muchas gracias.",
            "Para tomar aquí, por favor.",
            "Con tarjeta, por favor.",
            "Muchas gracias, hasta luego.",
        ],
    },
    {
        "id": "flow_2_compound_out_of_stock_accept",
        "title": "Proactive Compound Turn + Out-of-Stock Pastry (Accept Alt)",
        "config": {"trigger_out_of_stock": True, "ask_size": True},
        "turns": [
            "Buenos días, me gustaría un capuchino grande con leche deslactosada y un croissant para llevar, por favor.",
            "Ah, no hay problema, entonces dame el pan de banano con chocolate.",
            "¿Aceptan tarjeta?",
            "¡Mil gracias, igualmente!",
        ],
    },
    {
        "id": "flow_3_non_milk_drink_cash_price",
        "title": "Availability Check -> Green Tea (Non-Milk Drink) -> Cash & Price",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "turns": [
            "Hola, ¿tienen té verde?",
            "Perfecto, quisiera un té verde pequeño, por favor.",
            "Sin leche, solo el té.",
            "No, solo eso. ¿Cuánto sería?",
            "Para llevar, por favor.",
            "En efectivo, aquí tiene.",
            "Muchas gracias, que tenga un buen día.",
        ],
    },
    {
        "id": "flow_4_pastry_only_no_drink",
        "title": "Pastry-Only Customer (No Drink Ordered)",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "turns": [
            "Hola, solo quisiera un croissant para llevar, por favor.",
            "No, nada más, ¿cuánto es?",
            "Con tarjeta, por favor.",
        ],
    },
    {
        "id": "flow_5_broken_a1_out_of_stock_decline",
        "title": "Broken A1 Spanish + Out-of-Stock Pastry (Decline Alt)",
        "config": {"trigger_out_of_stock": True, "ask_size": True},
        "turns": [
            "Hola, yo querer café con leche y un muffin.",
            "Pequeño.",
            "Leche normal.",
            "No importa, solo el café está bien.",
            "Me lo llevo.",
            "Con tarjeta.",
            "Gracias, adiós.",
        ],
    },
    {
        "id": "flow_6_natural_hesitant_learner",
        "title": "Realistic Beginner Friction (Greet, Recommend, Repeat, Warm-Up, Restroom)",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "turns": [
            "¡Hola! Buenos días.",
            "Un momento, ¿qué me recomienda?",
            "Bueno, un café americano grande, por favor.",
            "¿Perdón? ¿Puede repetir más despacio?",
            "Ah, sin leche, negro por favor.",
            "También un sándwich, por favor. ¿Me lo puede calentar?",
            "Para aquí. Disculpe, ¿dónde está el baño?",
        ],
    },
    {
        "id": "flow_7_change_order_and_receipt",
        "title": "Mid-Order Mind Change + Receipt Request",
        "config": {"trigger_out_of_stock": False, "ask_size": True},
        "turns": [
            "Hola, un capuchino mediano con leche de avena.",
            "Perdón, mejor un té en vez del capuchino.",
            "No, nada más, para llevar.",
            "En efectivo. ¿Me puede dar un recibo, por favor?",
            "Gracias, hasta luego.",
        ],
    },
]

# ---------------------------------------------------------------------------
# Suite 2: 36 Reasonable Learner Utterance Gap Probes across Café Phases
# ---------------------------------------------------------------------------
# Each probe tests a natural utterance at the exact blackboard state & barista line
# where a learner would realistically say it.
# `covered_by_schema`: expected beat_id if current v3_carbon schema covers it,
#                      or "GAP" if a reasonable café utterance has no matching beat,
#                      or "OFF_TREE" for true out-of-domain controls.

BB_OPENING = {
    "greeted": True, "drink_ordered": False, "milk_decided": False, "size_decided": False,
    "pastry_status": "none", "out_of_stock_resolved": False, "order_complete": False,
    "dining_mode": "undecided", "total_announced": False, "payment_method": "unselected",
    "paid": False, "closed": False,
}
BB_AFTER_DRINK = {**BB_OPENING, "drink_ordered": True}
BB_AFTER_MODS = {**BB_AFTER_DRINK, "size_decided": True, "milk_decided": True}
BB_AFTER_PASTRY = {**BB_AFTER_MODS, "pastry_status": "requested"}
BB_AT_TOTAL = {**BB_AFTER_MODS, "order_complete": True, "dining_mode": "to_go", "total_announced": True}
BB_AFTER_PAID = {**BB_AT_TOTAL, "payment_method": "card", "paid": True}

GAP_PROBES = [
    # 1. Opening & conversational pacing
    ("opening_pacing", "Pure greeting without ordering yet",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¡Hola, buenos días!", "GAP"),
    ("opening_pacing", "Need a moment to look at menu",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Un momento, por favor, todavía estoy mirando el menú.", "GAP"),
    ("opening_pacing", "Ask to see the menu",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Disculpe, ¿tienen un menú que pueda ver?", "GAP_OR_AVAIL"),
    ("opening_pacing", "Ask for a recommendation",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¿Qué café me recomienda hoy?", "GAP_OR_AVAIL"),

    # 2. Pre-order questions & dietary/price checks
    ("pre_order_questions", "Ask price of specific item BEFORE ordering",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Disculpe, ¿cuánto cuesta un capuchino?", "GAP"),
    ("pre_order_questions", "Ask about decaf coffee",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¿Tienen café descafeinado?", "lrn_ask_availability_or_recommendation"),
    ("pre_order_questions", "Ask about allergens / gluten-free",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¿Tienen algo sin gluten? Soy alérgico.", "GAP"),
    ("pre_order_questions", "Ask about ingredients in a pastry",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¿Ese pan de banano tiene nueces?", "GAP"),
    ("pre_order_questions", "Order pastry ONLY (no drink)",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Hola, solo quisiera un croissant, por favor.", "lrn_add_pastry"),
    ("pre_order_questions", "Order multiple drinks (for two people)",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Quisiera dos cafés con leche y un té verde, por favor.", "lrn_order_drink"),

    # 3. Drink customization & clarification mid-order
    ("modifiers_clarification", "Ask what sizes they have (when asked size)",
     "Claro que sí. ¿De qué tamaño lo quiere: pequeño, mediano o grande?", BB_AFTER_DRINK,
     "¿Cuál es el tamaño mediano? ¿Es muy grande?", "GAP"),
    ("modifiers_clarification", "Ask what milks they have (when asked milk)",
     "¿Con qué tipo de leche lo prefiere?", BB_AFTER_DRINK,
     "¿Qué tipos de leche tienen?", "GAP"),
    ("modifiers_clarification", "Ask for iced / cold drink",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Quisiera un café con leche frío, con hielo, por favor.", "lrn_order_drink"),
    ("modifiers_clarification", "Specify temperature / ice as follow-up",
     "Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?", BB_AFTER_MODS,
     "Ah, ¿puede ser con hielo, por favor?", "GAP"),
    ("modifiers_clarification", "Specify no sugar / decaf modifier",
     "Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?", BB_AFTER_MODS,
     "Sin azúcar y descafeinado, por favor.", "GAP"),
    ("modifiers_clarification", "Ask to warm up the pastry",
     "Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?", BB_AFTER_PASTRY,
     "¿Me puede calentar el croissant, por favor?", "GAP"),
    ("modifiers_clarification", "Add a second drink (e.g. bottle of water) at 'anything else?'",
     "Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?", BB_AFTER_MODS,
     "Sí, también una botella de agua, por favor.", "GAP_OR_DRINK"),
    ("modifiers_clarification", "Say 'regular / whatever is standard' for size",
     "Claro que sí. ¿De qué tamaño lo quiere: pequeño, mediano o grande?", BB_AFTER_DRINK,
     "El normal está bien.", "lrn_specify_size"),

    # 4. Order changes & cancellations
    ("order_changes", "Change drink to another drink mid-order",
     "Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?", BB_AFTER_MODS,
     "Perdón, mejor un té en vez del café.", "GAP"),
    ("order_changes", "Change size mid-order",
     "¿Con qué tipo de leche lo prefiere?", BB_AFTER_DRINK,
     "Ay, perdón, mejor en tamaño grande.", "GAP_OR_SIZE"),
    ("order_changes", "Cancel previously added pastry",
     "¿Es para tomar aquí o para llevar?", BB_AFTER_PASTRY,
     "Mejor sin el croissant, solo el café, por favor.", "GAP"),

    # 5. Beginner communication survival (A1-A2 essential!)
    ("beginner_survival", "Ask barista to repeat",
     "¡Buenas! ¿Qué te pongo? Tenemos bollería recién hecha.", BB_OPENING,
     "¿Perdón? ¿Puede repetir, por favor?", "GAP"),
    ("beginner_survival", "Ask barista to speak more slowly",
     "¿Con qué tipo de leche lo prefiere? Tenemos entera, sin lactosa, de avena y de almendra.", BB_AFTER_DRINK,
     "Más despacio, por favor, no entendí.", "GAP"),
    ("beginner_survival", "Say 'I didn't understand that word'",
     "Sí, tenemos bebida de avena y bollería recién hecha.", BB_OPENING,
     "Lo siento, no entiendo qué es 'bollería'.", "GAP"),

    # 6. Café amenities & practical counter requests
    ("amenities_logistics", "Ask where the bathroom is",
     "Listo, ya quedó el pago. En un momento sale su pedido.", BB_AFTER_PAID,
     "Disculpe, ¿dónde está el baño?", "GAP"),
    ("amenities_logistics", "Ask for Wi-Fi password",
     "Listo, ya quedó el pago. En un momento sale su pedido.", BB_AFTER_PAID,
     "Disculpe, ¿cuál es la contraseña del wifi?", "GAP"),
    ("amenities_logistics", "Ask for a glass of tap water",
     "Perfecto, anotado. ¿Le gustaría algo más para comer o tomar?", BB_AFTER_MODS,
     "¿Me puede dar un vaso de agua, por favor?", "GAP_OR_DRINK"),
    ("amenities_logistics", "Ask for sugar / napkins / spoon",
     "Listo, ya quedó el pago. En un momento sale su pedido.", BB_AFTER_PAID,
     "¿Dónde puedo encontrar azúcar y servilletas?", "GAP"),
    ("amenities_logistics", "Ask where to wait / pick up order",
     "Listo, ya quedó el pago. En un momento sale su pedido.", BB_AFTER_PAID,
     "¿Espero aquí en la barra o me siento en una mesa?", "GAP"),

    # 7. Payment edge cases & handoff
    ("payment_handoff", "Ask for a receipt",
     "Listo, ya quedó el pago. Muchas gracias, en un momento sale su pedido.", BB_AFTER_PAID,
     "¿Me puede dar un recibo, por favor?", "GAP"),
    ("payment_handoff", "Say 'I only have card / no cash'",
     "Muy bien, serían cinco dólares en total. ¿Va a pagar con tarjeta o en efectivo?", BB_AT_TOTAL,
     "Lo siento, no tengo efectivo, solo tarjeta.", "lrn_pay_by_card"),
    ("payment_handoff", "Hand over cash + keep the change",
     "Muy bien, serían cinco dólares en total. ¿Va a pagar con tarjeta o en efectivo?", BB_AT_TOTAL,
     "Aquí tiene diez dólares, quédese con el cambio.", "lrn_pay_with_cash"),
    ("payment_handoff", "Ask about leaving a tip",
     "Muy bien, serían cinco dólares en total. ¿Va a pagar con tarjeta o en efectivo?", BB_AT_TOTAL,
     "¿Puedo dejar propina con tarjeta?", "GAP"),
    ("payment_handoff", "Give name (e.g. if barista asks / customer volunteers)",
     "Perfecto, en total son cinco dólares. ¿Pagas con tarjeta o efectivo?", BB_AT_TOTAL,
     "Aquí tiene, mi nombre es Alex.", "GAP"),
    ("payment_handoff", "Polite complaint / wrong order at handoff",
     "Listo, aquí tiene su pedido. ¡Buen día!", BB_AFTER_PAID,
     "Disculpe, pedí con leche de avena, no leche normal.", "GAP"),
    ("payment_handoff", "Just say 'Here you go' when paying (ambiguous method)",
     "Muy bien, serían cinco dólares en total. ¿Va a pagar con tarjeta o en efectivo?", BB_AT_TOTAL,
     "Aquí tiene, gracias.", "GAP"),

    # 8. True out-of-domain controls (should cleanly hit none_fit)
    ("off_tree_control", "Ask about train schedule",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¿A qué hora sale el tren al aeropuerto?", "OFF_TREE"),
    ("off_tree_control", "Random personal statement",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "Mi perro se llama Max.", "OFF_TREE"),
    ("off_tree_control", "Ask for hotel recommendation",
     "¡Hola, buenos días! ¿Qué le puedo servir hoy?", BB_OPENING,
     "¿Me puede recomendar un buen hotel cerca de aquí?", "OFF_TREE"),
]


def run_suite_1(scene):
    print("=" * 78)
    print("SUITE 1: MULTI-TURN CONVERSATION FLOW WALKTHROUGHS (LIVE JEV)")
    print("=" * 78)
    flow_results = []
    for flow in CONVERSATION_FLOWS:
        sess = RoleplaySession(scene, **flow["config"])
        opening = sess.start()
        print(f"\n--- {flow['id']}: {flow['title']} ---")
        print(f"  [NPC] {opening['beat_id']}: {opening['text_es']}")
        turns_out = []
        for idx, utt in enumerate(flow["turns"], 1):
            if sess.finished:
                print(f"  [SKIP turn {idx}] Scene already finished; remaining input: {utt}")
                turns_out.append({"turn": idx, "skipped_already_finished": True, "learner_said": utt})
                continue
            rec = sess.step(utt)
            turns_out.append(rec)
            bundle_str = f" +bundles={rec['triggered_bundles']}" if rec["triggered_bundles"] else ""
            flag_str = f" !!FLAGS={rec['flags']}" if rec["flags"] else ""
            print(f"  [LRN {idx}] \"{utt}\"")
            print(f"          -> {rec['status']}: {rec['picked']} ({rec['confidence']:.2f}){bundle_str}{flag_str}")
            if rec["npc_reply"]:
                nr = rec["npc_reply"]
                print(f"  [NPC]   {nr['beat_id']}: {nr['text_es']}")
            elif sess.finished:
                print("  [END]   Scene reached closed=True cleanly.")
            else:
                print("  [STALL] No NPC reply (either none_fit/low_conf fallback or deadlock).")

        flow_results.append({
            "id": flow["id"],
            "title": flow["title"],
            "config": flow["config"],
            "finished_cleanly": sess.finished,
            "final_blackboard": sess.blackboard,
            "jev_cost_usd": round(sess.total_jev_cost, 6),
            "jev_calls": len(sess.jev_latencies),
            "jev_median_ms": round(statistics.median(sess.jev_latencies) * 1000, 1) if sess.jev_latencies else 0,
            "opening": opening,
            "turns": turns_out,
        })
    return flow_results


def run_suite_2(scene):
    print("\n" + "=" * 78)
    print("SUITE 2: REASONABLE LEARNER UTTERANCE GAP PROBES (39 PROBES, LIVE JEV)")
    print("=" * 78)
    sess = RoleplaySession(scene, enable_compound_nouls=False)
    probe_results = []

    for cat, desc, barista_said, bb_snap, learner_said, expected in GAP_PROBES:
        r = sess.route_utterance(learner_said, barista_said=barista_said, blackboard_override=bb_snap)
        picked = r["picked"]
        conf = r["confidence"]

        # Classify outcome clearly for gap analysis
        if expected == "OFF_TREE":
            verdict = "OK_OFF_TREE" if picked == "none_fit" or conf < 0.70 else "FALSE_POSITIVE_OFF_TREE"
        elif expected == "GAP":
            if picked == "none_fit":
                verdict = "CLEAN_GAP_NONE_FIT"
            elif conf < 0.70:
                verdict = "CLEAN_GAP_LOW_CONF"
            else:
                # Check if picked beat's preconditions even match!
                pre_ok = sess.preconditions_met(sess.beats[picked], bb=bb_snap)
                verdict = "MISROUTE_FORCED_INTO_BEAT" if pre_ok else "MISROUTE_PRECOND_VIOLATION"
        elif expected.startswith("GAP_OR_"):
            if picked == "none_fit" or conf < 0.70:
                verdict = "UNCOVERED_GAP"
            else:
                verdict = "ABSORBED_BY_EXISTING_BEAT"
        else:
            if picked == expected and conf >= 0.70:
                verdict = "COVERED_OK"
            elif picked == expected:
                verdict = "COVERED_LOW_CONF"
            else:
                verdict = "COVERED_MISROUTED"

        # What would the barista reply if this beat fired?
        sample_npc = ""
        if picked != "none_fit":
            nxts = sess.beats[picked].get("next_beat_candidates") or []
            npc_nxts = [n for n in nxts if n in sess.beats and sess.beats[n]["speaker"] == "npc"]
            if npc_nxts:
                utts = sess.utterances_by_beat.get(npc_nxts[0], [])
                if utts:
                    sample_npc = f"{npc_nxts[0]}: {utts[0]['text_es']}"

        rec = {
            "category": cat,
            "description": desc,
            "barista_said": barista_said,
            "learner_said": learner_said,
            "expected": expected,
            "picked": picked,
            "confidence": conf,
            "verdict": verdict,
            "would_trigger_npc": sample_npc,
            "latency_s": r["latency_s"],
            "input_tokens": r["input_tokens"],
            "cost_usd": r["cost_usd"],
        }
        probe_results.append(rec)
        print(f"  [{verdict:<27}] ({conf:.2f}) {desc:<48} -> {picked}")

    return {
        "probes": probe_results,
        "jev_cost_usd": round(sess.total_jev_cost, 6),
        "jev_calls": len(sess.jev_latencies),
        "jev_median_ms": round(statistics.median(sess.jev_latencies) * 1000, 1) if sess.jev_latencies else 0,
    }


def main():
    scene_path = sys.argv[1] if len(sys.argv) > 1 else DEFAULT_SCENE
    with open(scene_path) as f:
        scene = json.load(f)

    suite1 = run_suite_1(scene)
    suite2 = run_suite_2(scene)

    total_cost = sum(f["jev_cost_usd"] for f in suite1) + suite2["jev_cost_usd"]
    total_calls = sum(f["jev_calls"] for f in suite1) + suite2["jev_calls"]

    report = {
        "scene_file": scene_path,
        "scene_version": scene.get("meta", {}).get("version"),
        "total_jev_calls": total_calls,
        "total_jev_cost_usd": round(total_cost, 6),
        "suite1_conversation_flows": suite1,
        "suite2_gap_probes": suite2,
    }

    out_path = os.path.join(os.path.dirname(scene_path), "flow_gap_report.json")
    with open(out_path, "w") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    # Print concise summary counts
    print("\n" + "=" * 78)
    print(f"SUMMARY | {total_calls} Jev calls | Total cost: ${total_cost:.5f} | Report: {out_path}")
    print("=" * 78)
    verdict_counts = {}
    for p in suite2["probes"]:
        verdict_counts[p["verdict"]] = verdict_counts.get(p["verdict"], 0) + 1
    for k, v in sorted(verdict_counts.items()):
        print(f"  {k:<30}: {v}")


if __name__ == "__main__":
    main()
