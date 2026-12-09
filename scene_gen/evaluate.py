#!/usr/bin/env python3
"""
Automated Evaluator & Jev Linter for Generated Scene Content.

Checks:
  1. Structural & referential integrity (orphan IDs, coverage of beats/utterances, slot usage)
  2. Pedagogical & linguistic heuristics (asymmetry, dialect leakage in learner prod,
     atomic determiner bundling in noun slots, chunk word-length distribution, buildup chains, chunk reuse)
  3. Blackboard state-machine sanity (reachability, referenced slots)
  4. Live Jev (typesafe/jev-1.13) routing & collision lint on all generated learner beats
     + off-tree detection + spot-check of generated M: grading_prompts.
"""
import argparse
import collections
import json
import os
import re
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_jev

SPAIN_LEAK_PATTERNS = [
    r"\bme pones\b",
    r"\bponme\b",
    r"\bvale\b",
    r"\bzumo\b",
    r"\bcamarer[oa]\b",
    r"\bvosotr[oa]s\b",
    r"\btenéis\b",
    r"\bqueréis\b",
    r"\bpodéis\b",
    r"\bcoger\b",
]

DETERMINER_PREFIX_RE = re.compile(
    r"^(un|una|unos|unas|el|la|los|las|dos|tres|cuatro|medio|media|otro|otra|mi|tu|su|algún|alguna|de|con|sin)\b",
    re.IGNORECASE,
)

OFF_TREE_UTTERANCES = [
    "¿Dónde queda la estación de tren?",
    "Necesito un taxi al aeropuerto, por favor.",
    "Me duele mucho la cabeza, ¿tienen aspirina?",
]


def word_count(text):
    cleaned = re.sub(r"\{[A-Z0-9_]+\}", "SLOT", text)
    tokens = re.findall(r"[A-Za-zÁÉÍÓÚÜÑáéíóúüñ0-9_]+", cleaned)
    return len(tokens)


def evaluate_structure(scene):
    skeleton = scene["skeleton"]
    utterances_block = scene["utterances"]
    abstraction = scene["abstraction"]

    issues = []
    warnings = []

    # 1. Collect beats
    beats = {}
    beat_order = []
    for ix in skeleton.get("interactions", []):
        for b in ix.get("beats", []):
            bid = b["beat_id"]
            if bid in beats:
                issues.append(f"Duplicate beat_id: {bid}")
            beats[bid] = b
            beat_order.append(bid)

    npc_beats = [b for b in beats.values() if b["speaker"] == "npc"]
    learner_beats = [b for b in beats.values() if b["speaker"] == "learner"]

    # 2. Blackboard slots
    bb_slots = {s["name"]: s for s in skeleton.get("blackboard_slots", [])}
    used_bb_slots = set()
    for b in beats.values():
        for d in (b.get("preconditions") or {}, b.get("state_effects") or {}):
            if isinstance(d, dict):
                for k in d.keys():
                    used_bb_slots.add(k)
                    if k not in bb_slots:
                        issues.append(f"Beat {b['beat_id']} references undeclared blackboard slot '{k}'")
        for nxt in b.get("next_beat_candidates") or []:
            if nxt not in beats and nxt not in ("END", "end", None):
                warnings.append(f"Beat {b['beat_id']} next_beat_candidates references unknown beat '{nxt}'")
    unused_bb = sorted(set(bb_slots) - used_bb_slots)
    if unused_bb:
        warnings.append(f"Declared blackboard slots never referenced in beats: {unused_bb}")

    # 3. Utterance coverage & asymmetry
    utt_by_id = {}
    utt_by_beat = {}
    for bu in utterances_block.get("beat_utterances", []):
        bid = bu["beat_id"]
        if bid not in beats:
            issues.append(f"Stage 2 beat_id '{bid}' not found in skeleton")
        utt_by_beat[bid] = bu.get("utterances", [])
        for u in bu.get("utterances", []):
            uid = u["utt_id"]
            if uid in utt_by_id:
                issues.append(f"Duplicate utt_id: {uid}")
            utt_by_id[uid] = {**u, "beat_id": bid, "speaker": bu.get("speaker", beats.get(bid, {}).get("speaker"))}

    missing_beats_s2 = sorted(set(beats) - set(utt_by_beat))
    if missing_beats_s2:
        issues.append(f"Beats missing from Stage 2 utterances: {missing_beats_s2}")

    npc_counts = [len(utt_by_beat.get(b["beat_id"], [])) for b in npc_beats]
    learner_counts = [len(utt_by_beat.get(b["beat_id"], [])) for b in learner_beats]
    avg_npc = round(sum(npc_counts) / max(len(npc_counts), 1), 2)
    avg_learner = round(sum(learner_counts) / max(len(learner_counts), 1), 2)

    npc_dialects = collections.Counter()
    learner_dialects = collections.Counter()
    dialect_leaks = []
    for u in utt_by_id.values():
        if u["speaker"] == "npc":
            npc_dialects[u.get("dialect", "unknown")] += 1
        else:
            learner_dialects[u.get("dialect", "unknown")] += 1
            if u.get("dialect") not in ("neutral_latam", None):
                dialect_leaks.append((u["utt_id"], u["dialect"], u["text_es"]))
            for pat in SPAIN_LEAK_PATTERNS:
                if re.search(pat, u["text_es"], re.IGNORECASE):
                    dialect_leaks.append((u["utt_id"], f"regex:{pat}", u["text_es"]))

    # 4. Stage 3 abstraction integrity
    slots = {s["slot_id"]: s for s in abstraction.get("atomic_slots", [])}
    m_codes = {m["code"]: m for m in abstraction.get("meaning_codes", [])}
    f_chunks = {c["chunk_id"]: c for c in abstraction.get("form_chunks", [])}
    ann_by_utt = {}
    for a in abstraction.get("annotated_utterances", []):
        ann_by_utt[a["utt_id"]] = a

    missing_ann = sorted(set(utt_by_id) - set(ann_by_utt))
    if missing_ann:
        issues.append(f"{len(missing_ann)}/{len(utt_by_id)} utterances missing from Stage 3 annotated_utterances")

    orphan_m_in_chunks = []
    orphan_buildup = []
    for cid, c in f_chunks.items():
        for mc in c.get("meaning_codes", []):
            if mc not in m_codes:
                orphan_m_in_chunks.append((cid, mc))
        for bp in c.get("buildup_from") or []:
            if bp not in f_chunks:
                orphan_buildup.append((cid, bp))
    if orphan_m_in_chunks:
        issues.append(f"Form chunks reference unknown M: codes: {orphan_m_in_chunks[:5]} (total {len(orphan_m_in_chunks)})")
    if orphan_buildup:
        warnings.append(f"Form chunks reference unknown buildup_from IDs: {orphan_buildup[:5]} (total {len(orphan_buildup)})")

    orphan_m_in_ann = 0
    orphan_f_in_ann = 0
    chunk_usage = collections.Counter()
    m_usage = collections.Counter()
    slot_usage = collections.Counter()
    for uid, a in ann_by_utt.items():
        for mc in a.get("meaning_codes", []):
            m_usage[mc] += 1
            if mc not in m_codes:
                orphan_m_in_ann += 1
        for fc in a.get("chunk_ids", []):
            chunk_usage[fc] += 1
            if fc not in f_chunks:
                orphan_f_in_ann += 1
        for sm in re.findall(r"\{([A-Z0-9_]+)\}", a.get("template_es", "")):
            slot_usage[sm] += 1
            if sm not in slots:
                issues.append(f"Annotated utterance {uid} uses undeclared slot {{{sm}}}")
    if orphan_m_in_ann:
        issues.append(f"Annotated utterances contain {orphan_m_in_ann} unknown M: code references")
    if orphan_f_in_ann:
        issues.append(f"Annotated utterances contain {orphan_f_in_ann} unknown F: chunk references")

    unused_chunks = sorted(set(f_chunks) - set(chunk_usage))
    unused_m = sorted(set(m_codes) - set(m_usage))
    if unused_chunks:
        warnings.append(f"{len(unused_chunks)}/{len(f_chunks)} F: chunks never referenced by any annotated utterance")
    if unused_m:
        warnings.append(f"{len(unused_m)}/{len(m_codes)} M: codes never referenced by any annotated utterance")

    # 5. Pedagogical chunk metrics
    wc_dist = collections.Counter()
    single_word_chunks = []
    very_long_chunks = []
    buildup_chains = 0
    track_counts = collections.Counter()
    for cid, c in f_chunks.items():
        wc = word_count(c.get("text_es", ""))
        wc_dist[wc] += 1
        track_counts[c.get("track", "unknown")] += 1
        if wc <= 1:
            single_word_chunks.append((cid, c.get("text_es")))
        if wc >= 7:
            very_long_chunks.append((cid, c.get("text_es")))
        if c.get("buildup_from"):
            buildup_chains += 1

    # 6. Atomic slot determiner check (for slots that look like items/nouns)
    slot_agreement_audit = {}
    for sid, s in slots.items():
        vals = [v["es"] for v in s.get("values", [])]
        with_det = sum(1 for v in vals if DETERMINER_PREFIX_RE.match(v.strip()))
        slot_agreement_audit[sid] = {
            "count": len(vals),
            "starts_with_det_or_prep": with_det,
            "samples": vals[:5],
        }

    # Check chunk coverage per speaker & chunk reuse ratio
    npc_utts_total = npc_utts_chunked = 0
    learner_utts_total = learner_utts_chunked = 0
    for uid, u in utt_by_id.items():
        has_chunks = bool(ann_by_utt.get(uid, {}).get("chunk_ids"))
        if u["speaker"] == "npc":
            npc_utts_total += 1
            if has_chunks:
                npc_utts_chunked += 1
        else:
            learner_utts_total += 1
            if has_chunks:
                learner_utts_chunked += 1

    # Check for consecutive NPC-only beats and NPC questions without learner follow-ups
    npc_to_npc_only = []
    unanswered_npc_questions = []
    for b in npc_beats:
        nxts = [n for n in (b.get("next_beat_candidates") or []) if n in beats]
        if nxts and all(beats[n]["speaker"] == "npc" for n in nxts):
            npc_to_npc_only.append((b["beat_id"], nxts))
            q_utts = [u["utt_id"] for u in utt_by_beat.get(b["beat_id"], []) if "?" in u.get("text_es", "")]
            if q_utts:
                unanswered_npc_questions.append((b["beat_id"], q_utts))
        elif not nxts:
            q_utts = [u["utt_id"] for u in utt_by_beat.get(b["beat_id"], []) if "?" in u.get("text_es", "")]
            if q_utts:
                unanswered_npc_questions.append((b["beat_id"], q_utts))

    if npc_to_npc_only:
        warnings.append(f"NPC beats transitioning ONLY to another NPC beat (no learner turn): {npc_to_npc_only}")
    if unanswered_npc_questions:
        issues.append(f"NPC beats ask questions (?) but have no learner follow-up beat: {unanswered_npc_questions}")

    # Check chunk reuse ratio
    reused_chunks = sum(1 for c, cnt in chunk_usage.items() if cnt >= 2)
    avg_chunk_uses = round(sum(chunk_usage.values()) / max(len(chunk_usage), 1), 2)

    return {
        "counts": {
            "interactions": len(skeleton.get("interactions", [])),
            "beats_total": len(beats),
            "npc_beats": len(npc_beats),
            "learner_beats": len(learner_beats),
            "blackboard_slots": len(bb_slots),
            "utterances_total": len(utt_by_id),
            "npc_utterances": sum(npc_counts),
            "learner_utterances": sum(learner_counts),
            "avg_npc_utts_per_beat": avg_npc,
            "avg_learner_utts_per_beat": avg_learner,
            "asymmetry_ratio": round(avg_npc / max(avg_learner, 0.01), 2),
            "atomic_slots": len(slots),
            "meaning_codes": len(m_codes),
            "form_chunks": len(f_chunks),
            "annotated_utterances": len(ann_by_utt),
            "buildup_sequences": len(abstraction.get("buildup_sequences", [])),
        },
        "dialects": {
            "npc": dict(npc_dialects),
            "learner": dict(learner_dialects),
            "learner_dialect_leaks": dialect_leaks,
        },
        "chunk_pedagogy": {
            "npc_utt_chunk_coverage_pct": round(100 * npc_utts_chunked / max(npc_utts_total, 1), 1),
            "learner_utt_chunk_coverage_pct": round(100 * learner_utts_chunked / max(learner_utts_total, 1), 1),
            "npc_utts_empty_chunks": npc_utts_total - npc_utts_chunked,
            "learner_utts_empty_chunks": learner_utts_total - learner_utts_chunked,
            "track_counts": dict(track_counts),
            "word_count_distribution": dict(sorted(wc_dist.items())),
            "single_word_chunk_count": len(single_word_chunks),
            "single_word_chunks_sample": single_word_chunks[:10],
            "very_long_chunks_7plus": very_long_chunks[:10],
            "chunks_with_buildup_from": buildup_chains,
            "unused_chunk_count": len(unused_chunks),
            "reused_chunks_2plus_utts": reused_chunks,
            "avg_utterances_per_used_chunk": avg_chunk_uses,
        },
        "flow_coherence": {
            "npc_to_npc_only_beats": npc_to_npc_only,
            "unanswered_npc_questions": unanswered_npc_questions,
        },
        "atomic_slot_audit": slot_agreement_audit,
        "issues": issues,
        "warnings": warnings,
    }


def evaluate_jev_routing(scene, route_threshold=0.70):
    """Test every generated learner utterance + off-tree probes through typesafe/jev-1.13."""
    skeleton = scene["skeleton"]
    utterances_block = scene["utterances"]

    all_beats = {}
    learner_beats = []
    for ix in skeleton.get("interactions", []):
        for b in ix.get("beats", []):
            all_beats[b["beat_id"]] = (ix["title"], b)
            if b["speaker"] == "learner":
                learner_beats.append((ix["title"], b))

    utt_by_beat = {bu["beat_id"]: bu["utterances"] for bu in utterances_block.get("beat_utterances", [])}

    # Find a realistic preceding NPC line for each learner beat (if any NPC beat points to it)
    predecessor_npc = {}
    for ix in skeleton.get("interactions", []):
        prev_npc_text = ""
        for b in ix.get("beats", []):
            if b["speaker"] == "npc":
                npc_utts = utt_by_beat.get(b["beat_id"], [])
                if npc_utts:
                    prev_npc_text = npc_utts[0]["text_es"]
                for nxt in b.get("next_beat_candidates") or []:
                    if nxt not in predecessor_npc and npc_utts:
                        predecessor_npc[nxt] = npc_utts[0]["text_es"]
            elif b["speaker"] == "learner":
                predecessor_npc.setdefault(b["beat_id"], prev_npc_text)

    # Build Jev choice criteria from learner beats
    criteria = {}
    for ix_title, b in learner_beats:
        criteria[b["beat_id"]] = f"[{ix_title}] {b['intent_label']}"
    criteria["none_fit"] = "None of the other options match what the learner said."

    route_instructions = (
        "The learner is a customer in a neighborhood café and has just spoken to the barista. "
        "Which conversation beat best matches what the learner said? "
        "Judge by meaning, not exact words. The learner is a beginner and may make grammar mistakes. "
        "Choose none_fit if no option matches."
    )
    question = {"node": {"type": "choice", "instructions": route_instructions, "criteria": criteria}}

    results = []
    collisions = []
    total_cost = 0.0
    total_tokens = 0
    latencies = []

    for ix_title, b in learner_beats:
        bid = b["beat_id"]
        barista_line = predecessor_npc.get(bid, "Hola, ¿en qué le puedo ayudar?")
        for u in utt_by_beat.get(bid, []):
            state = {
                "scene": skeleton.get("title", "Ordering at a neighborhood café"),
                "barista_said": barista_line,
                "learner_said": u["text_es"],
            }
            ans, toks, sec, cost = call_jev(state, question)
            total_cost += cost
            total_tokens += toks
            latencies.append(sec)
            r = ans["node"]
            picked = r["choice"]
            conf = float(r.get("confidence", 0.0))

            ok = picked == bid
            confident = conf >= route_threshold
            rec = {
                "expected_beat": bid,
                "barista_said": barista_line,
                "utt_id": u["utt_id"],
                "text_es": u["text_es"],
                "picked": picked,
                "confidence": round(conf, 3),
                "correct": ok,
                "above_threshold": confident,
            }
            results.append(rec)
            if not ok or not confident:
                collisions.append(rec)

    # Off-tree checks
    off_tree_results = []
    for text in OFF_TREE_UTTERANCES:
        state = {
            "scene": skeleton.get("title", "Ordering at a neighborhood café"),
            "barista_said": "Hola, ¿qué va a llevar?",
            "learner_said": text,
        }
        ans, toks, sec, cost = call_jev(state, question)
        total_cost += cost
        total_tokens += toks
        latencies.append(sec)
        r = ans["node"]
        picked = r["choice"]
        conf = float(r.get("confidence", 0.0))
        off_tree_results.append({
            "text_es": text,
            "picked": picked,
            "confidence": round(conf, 3),
            "correct": picked == "none_fit",
        })

    n = len(results)
    n_correct = sum(1 for r in results if r["correct"])
    n_conf_correct = sum(1 for r in results if r["correct"] and r["above_threshold"])
    off_ok = sum(1 for r in off_tree_results if r["correct"])

    return {
        "num_options_incl_none": len(criteria),
        "learner_utts_tested": n,
        "self_route_accuracy": round(n_correct / max(n, 1), 4),
        "confident_self_route_accuracy": round(n_conf_correct / max(n, 1), 4),
        "off_tree_accuracy": round(off_ok / max(len(off_tree_results), 1), 4),
        "collisions_or_low_conf": collisions,
        "off_tree_results": off_tree_results,
        "jev_cost_usd": round(total_cost, 6),
        "jev_total_input_tokens": total_tokens,
        "jev_median_latency_s": round(sorted(latencies)[len(latencies) // 2], 3) if latencies else 0,
    }


def evaluate_jev_m_codes(scene):
    """Spot-check generated M: grading_prompts on learner utterances (positive + negative)."""
    m_codes = {m["code"]: m for m in scene["abstraction"].get("meaning_codes", [])}
    ann_by_utt = {a["utt_id"]: a for a in scene["abstraction"].get("annotated_utterances", [])}
    learner_utts = []
    for bu in scene["utterances"].get("beat_utterances", []):
        if bu.get("speaker") == "learner":
            for u in bu["utterances"]:
                if u["utt_id"] in ann_by_utt:
                    learner_utts.append(u)

    # Pick up to 10 diverse learner utterances across different beats
    seen_beats = set()
    sample = []
    for u in learner_utts:
        bid = ann_by_utt[u["utt_id"]].get("beat_id")
        if bid not in seen_beats:
            seen_beats.add(bid)
            sample.append(u)
        if len(sample) >= 10:
            break

    all_m_list = list(m_codes.keys())
    tp = fp = tn = fn = 0
    failures = []
    cost = 0.0

    for u in sample:
        claimed = [mc for mc in ann_by_utt[u["utt_id"]].get("meaning_codes", []) if mc in m_codes]
        negatives = [mc for mc in all_m_list if mc not in claimed][:2]
        if not claimed:
            continue
        questions = {}
        expected = {}
        for mc in claimed:
            qid = re.sub(r"[^A-Za-z0-9_]", "_", mc)
            questions[qid] = {
                "type": "noul",
                "instructions": f"{m_codes[mc]['grading_prompt']} Judge by meaning of learner_said in Spanish.",
            }
            expected[qid] = (mc, True)
        for mc in negatives:
            qid = re.sub(r"[^A-Za-z0-9_]", "_", mc)
            questions[qid] = {
                "type": "noul",
                "instructions": f"{m_codes[mc]['grading_prompt']} Judge by meaning of learner_said in Spanish.",
            }
            expected[qid] = (mc, False)

        state = {
            "scene": "Customer ordering at a café in Spanish.",
            "learner_said": u["text_es"],
        }
        ans, _, _, c = call_jev(state, questions)
        cost += c
        for qid, (mc, exp) in expected.items():
            p = float(ans[qid]["noul"])
            pred = p >= 0.5
            if exp and pred:
                tp += 1
            elif exp and not pred:
                fn += 1
                failures.append({"utt": u["text_es"], "m_code": mc, "prompt": m_codes[mc]["grading_prompt"], "expected": True, "prob": round(p, 3)})
            elif not exp and pred:
                fp += 1
                failures.append({"utt": u["text_es"], "m_code": mc, "prompt": m_codes[mc]["grading_prompt"], "expected": False, "prob": round(p, 3)})
            else:
                tn += 1

    total = tp + tn + fp + fn
    return {
        "utterances_spot_checked": len(sample),
        "m_checks_total": total,
        "accuracy": round((tp + tn) / max(total, 1), 4),
        "tp": tp,
        "tn": tn,
        "fp": fp,
        "fn": fn,
        "failures": failures,
        "jev_cost_usd": round(cost, 6),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("scene_json", help="Path to scene_complete.json")
    ap.add_argument("--no-jev", action="store_true", help="Skip live Jev API checks")
    args = ap.parse_args()

    with open(args.scene_json) as f:
        scene = json.load(f)

    report = {
        "file": args.scene_json,
        "version": scene.get("meta", {}).get("version"),
        "structure": evaluate_structure(scene),
    }
    if not args.no_jev:
        report["jev_routing"] = evaluate_jev_routing(scene)
        report["jev_m_code_spotcheck"] = evaluate_jev_m_codes(scene)

    out_path = os.path.join(os.path.dirname(args.scene_json), "eval_report.json")
    with open(out_path, "w") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)

    print(json.dumps(report, indent=2, ensure_ascii=False))
    print(f"\nSaved eval report to {out_path}")


if __name__ == "__main__":
    main()
