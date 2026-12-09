#!/usr/bin/env python3
"""
Side-by-side comparative analysis & unseen Jev stress test across scene generation runs.
"""
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_jev

# Unseen realistic learner utterances (paraphrases, broken A1 Spanish, compound turns, off-tree)
# Each item lists acceptable semantic intent keywords/categories so we can inspect routing across schemas
STRESS_PROBES = [
    ("Hola, ¿qué le puedo servir?", "Yo querer café con leche grande, por favor.", "order_drink (broken A1 grammar)"),
    ("¡Buenas! ¿Qué te pongo?", "Me gustaría un café con leche de avena para llevar.", "compound: order_drink + milk + takeaway"),
    ("¿Qué tipo de leche prefiere?", "Sin leche, negro nada más.", "specify_milk (no milk)"),
    ("¿Qué tipo de leche prefiere?", "Con avena, por favor.", "specify_milk (elliptical)"),
    ("¿Para tomar aquí o para llevar?", "Me lo llevo.", "takeaway (idiomatic paraphrase)"),
    ("¿Para tomar aquí o para llevar?", "Aquí mismo, gracias.", "dine_in (paraphrase)"),
    ("¿Algo más?", "No, solo eso, ¿cuánto te debo?", "compound: decline_more + ask_price"),
    ("Son cuatro dólares con cincuenta. ¿Tarjeta o efectivo?", "¿Aceptan tarjeta?", "pay_card (question paraphrase)"),
    ("Son cuatro dólares con cincuenta. ¿Tarjeta o efectivo?", "Toma, aquí tienes diez dólares.", "pay_cash (implicit)"),
    ("Aquí tiene su pedido, ¡buen día!", "Mil gracias, igualmente, chao.", "thank_farewell (paraphrase)"),
    ("Hola, ¿qué va a llevar?", "¿Cuál es la contraseña del wifi?", "off_tree (wifi — not in café counter beats)"),
]


def render_template_samples(scene, max_samples=15):
    """Plug concrete atomic slot values into templates to surface agreement/preposition bugs."""
    slots = {s["slot_id"]: s["values"] for s in scene["abstraction"].get("atomic_slots", [])}
    anns = scene["abstraction"].get("annotated_utterances", [])
    rendered = []
    seen_templates = set()
    for a in anns:
        tmpl = a.get("template_es", "")
        slot_names = re.findall(r"\{([A-Z0-9_]+)\}", tmpl)
        if not slot_names or tmpl in seen_templates:
            continue
        seen_templates.add(tmpl)
        # Render with 2 distinct slot values (first and last) to catch gender/preposition mismatches
        variants = []
        for idx in (0, -1):
            out = tmpl
            for sn in slot_names:
                vals = slots.get(sn, [])
                if vals:
                    out = out.replace("{" + sn + "}", vals[idx]["es"], 1)
            variants.append(out)
        rendered.append({"utt_id": a["utt_id"], "template": tmpl, "samples": variants})
        if len(rendered) >= max_samples:
            break
    return rendered


def check_chunk_dedup(scene):
    """Detect near-duplicate F: chunks (normalized lowercase text collisions)."""
    norm_map = {}
    for c in scene["abstraction"].get("form_chunks", []):
        key = re.sub(r"[^a-záéíóúüñ0-9{} ]", "", c["text_es"].lower()).strip()
        norm_map.setdefault(key, []).append(c["chunk_id"])
    dups = {k: v for k, v in norm_map.items() if len(v) > 1}
    return dups


def run_stress_test(scene):
    skeleton = scene["skeleton"]
    criteria = {}
    for ix in skeleton.get("interactions", []):
        for b in ix.get("beats", []):
            if b["speaker"] == "learner":
                criteria[b["beat_id"]] = f"[{ix['title']}] {b['intent_label']}"
    criteria["none_fit"] = "None of the other options match what the learner said."

    instructions = (
        "The learner is a customer in a neighborhood café and has just spoken to the barista. "
        "Which conversation beat best matches the primary intent of what the learner said? "
        "Judge by meaning, not exact words. The learner is a beginner and may make grammar mistakes. "
        "Choose none_fit if no option matches."
    )
    question = {"node": {"type": "choice", "instructions": instructions, "criteria": criteria}}

    rows = []
    cost = 0.0
    for barista_said, learner_said, desc in STRESS_PROBES:
        state = {
            "scene": skeleton.get("title", "Ordering at a neighborhood café"),
            "barista_said": barista_said,
            "learner_said": learner_said,
        }
        ans, _, _, c = call_jev(state, question)
        cost += c
        r = ans["node"]
        rows.append({
            "case": desc,
            "learner_said": learner_said,
            "picked": r["choice"],
            "confidence": round(float(r.get("confidence", 0)), 3),
        })
    return {"cost_usd": round(cost, 6), "results": rows}


def main():
    runs_dir = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runs")
    tags = [t for t in ["v1", "v2", "v3_hydrogen", "v3_carbon"] if os.path.exists(os.path.join(runs_dir, t, "scene_complete.json"))]

    summary = {}
    for tag in tags:
        scene_path = os.path.join(runs_dir, tag, "scene_complete.json")
        eval_path = os.path.join(runs_dir, tag, "eval_report.json")
        with open(scene_path) as f:
            scene = json.load(f)
        ev = json.load(open(eval_path)) if os.path.exists(eval_path) else {}
        dups = check_chunk_dedup(scene)
        templates = render_template_samples(scene, max_samples=12)
        stress = run_stress_test(scene)
        summary[tag] = {
            "model": scene["meta"].get("model"),
            "metrics": scene["meta"].get("metrics", {}),
            "eval_counts": ev.get("structure", {}).get("counts", {}),
            "chunk_pedagogy": ev.get("structure", {}).get("chunk_pedagogy", {}),
            "flow_coherence": ev.get("structure", {}).get("flow_coherence", {}),
            "jev_routing": ev.get("jev_routing", {}),
            "jev_m_code_spotcheck": ev.get("jev_m_code_spotcheck", {}),
            "normalized_chunk_duplicates": dups,
            "template_render_samples": templates,
            "jev_stress_test": stress,
        }

    out_path = os.path.join(runs_dir, "comparison_summary.json")
    with open(out_path, "w") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)
    print(f"Wrote comparison summary for {tags} to {out_path}")
    for tag, d in summary.items():
        st = d["jev_stress_test"]["results"]
        print(f"\n=== {tag} ({d['model']}) | dup_chunks={len(d['normalized_chunk_duplicates'])} ===")
        for r in st:
            print(f"  [{r['confidence']:.2f}] {r['case']:<42} -> {r['picked']}")


if __name__ == "__main__":
    main()
