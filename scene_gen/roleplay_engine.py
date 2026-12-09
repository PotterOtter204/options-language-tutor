#!/usr/bin/env python3
"""
Scene-Agnostic Jev-Powered Roleplay Router & Blackboard State Machine.

Supports:
  - Any generated scene_complete.json (café, restaurant, hotel, taxi, etc.).
  - Deterministic blackboard tracking all declared scene slots.
  - Single batched call to `typesafe/jev-1.13` per learner turn:
      * `primary_beat` (`choice` over all learner beats + `none_fit`)
      * Dynamic compound-turn `noul` detectors for currently unfilled bundleable beats
      * Lightweight `noul` detectors for `non_advancing_side_beat`s so compound
        "main move + side question" turns (e.g. "Con tarjeta. ¿Y me da servilletas?")
        concatenate BOTH pre-cached NPC replies seamlessly!
  - Precondition verification, compound-turn confidence rescue, and `can_bundle_with` gating.
  - Interactive CLI mode (`--interactive`).
"""
import argparse
import copy
import json
import os
import random
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from openrouter_client import call_jev

DEFAULT_SCENE = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "runs",
    "v3_carbon",
    "scene_complete.json",
)

ROUTE_THRESHOLD = 0.70
BUNDLE_THRESHOLD = 0.65
SIDE_NOUL_THRESHOLD = 0.75

# Optional hand-tuned noul prompts for common café beats; any beat not listed here
# automatically uses its own `intent_label` so the engine works for any scene!
DEFAULT_BUNDLE_PROMPTS = {
    "lrn_order_drink": "Did the customer explicitly order (not merely ask about availability of) a coffee or beverage in learner_said?",
    "lrn_order_non_milk_drink_or_water": "Did the customer explicitly order a plain non-milk drink (tea, black americano, juice, or water) in learner_said?",
    "lrn_specify_size": "Did the customer specify a drink size (small/pequeño/chico, medium/mediano, or large/grande) in learner_said?",
    "lrn_specify_milk": (
        "Did the customer select a milk preference (whole/entera/normal, skim/descremada, "
        "lactose-free/sin lactosa/deslactosada, oat/avena, almond/almendra) OR explicitly say "
        "no milk / black coffee (sin leche, solo, negro) in learner_said? Say NO if they only asked a question about milk."
    ),
    "lrn_add_pastry": "Did the customer order or ask for a food item, pastry, croissant, muffin, bread, or snack in learner_said?",
    "lrn_choose_for_here": "Did the customer indicate the order is for here / dine-in (para aquí, para tomar aquí, aquí mismo) in learner_said?",
    "lrn_choose_to_go": "Did the customer indicate the order is to go / takeaway (para llevar, me lo llevo) in learner_said?",
    "lrn_decline_more_items": "Did the customer say they want nothing else / that is all (nada más, solo eso, eso es todo) in learner_said?",
    "lrn_ask_total_price": "Did the customer ask how much the final total / bill costs (cuánto es en total, cuánto sería, cuánto te debo) in learner_said?",
    "lrn_pay_by_card": "Did the customer commit to paying now by card/contactless (NOT merely asking if Apple Pay/cards are accepted) in learner_said?",
    "lrn_pay_with_cash": "Did the customer commit to paying now with cash (efectivo) or hand over cash in learner_said?",
}

MUTUALLY_EXCLUSIVE_BUNDLES = [
    ("lrn_choose_for_here", "lrn_choose_to_go"),
    ("lrn_pay_by_card", "lrn_pay_with_cash"),
]


def _parse_slot_value(raw, slot_type):
    if slot_type == "boolean":
        if isinstance(raw, bool):
            return raw
        return str(raw).strip().lower() == "true"
    return raw


class RoleplaySession:
    """Stateful multi-turn roleplay runtime driven by Jev routing + deterministic blackboard."""

    def __init__(
        self,
        scene,
        *,
        route_threshold=ROUTE_THRESHOLD,
        bundle_threshold=BUNDLE_THRESHOLD,
        side_noul_threshold=SIDE_NOUL_THRESHOLD,
        enable_compound_nouls=True,
        enable_side_nouls=True,
        trigger_out_of_stock=False,
        ask_size=True,
        dialect_filter=None,
        seed=42,
    ):
        self.scene = scene
        self.skeleton = scene["skeleton"]
        self.route_threshold = route_threshold
        self.bundle_threshold = bundle_threshold
        self.side_noul_threshold = side_noul_threshold
        self.enable_compound_nouls = enable_compound_nouls
        self.enable_side_nouls = enable_side_nouls
        self.trigger_out_of_stock = trigger_out_of_stock
        self.ask_size = ask_size
        self.dialect_filter = dialect_filter
        self.rng = random.Random(seed)

        # Index interactions, beats, utterances
        self.beats = {}
        self.beat_order = []
        self.beat_to_ix = {}
        for ix in self.skeleton.get("interactions", []):
            for b in ix.get("beats", []):
                bid = b["beat_id"]
                self.beats[bid] = b
                self.beat_order.append(bid)
                self.beat_to_ix[bid] = ix

        self.utterances_by_beat = {
            bu["beat_id"]: bu.get("utterances", [])
            for bu in scene["utterances"].get("beat_utterances", [])
        }
        self.learner_beats = [self.beats[bid] for bid in self.beat_order if self.beats[bid]["speaker"] == "learner"]
        self.npc_beats = [self.beats[bid] for bid in self.beat_order if self.beats[bid]["speaker"] == "npc"]

        self.side_beat_ids = [
            b["beat_id"] for b in self.learner_beats
            if b.get("beat_type") == "non_advancing_side_beat"
        ]
        self.side_beat_set = set(self.side_beat_ids)

        # Build static choice criteria for all learner beats in this scene + none_fit
        self.choice_criteria = {}
        for b in self.learner_beats:
            ix_title = self.beat_to_ix[b["beat_id"]]["title"]
            self.choice_criteria[b["beat_id"]] = f"[{ix_title}] {b['intent_label']}"
        self.choice_criteria["none_fit"] = "None of the other options match what the learner said."

        # Identify all bundleable advancing learner beats
        self.bundleable_ids = []
        seen = set()
        for b in self.learner_beats:
            for bid in b.get("can_bundle_with") or []:
                if bid in self.beats and bid not in seen and bid not in self.side_beat_set:
                    seen.add(bid)
                    self.bundleable_ids.append(bid)

        self.reset()

    def reset(self):
        self.blackboard = {}
        for slot in self.skeleton.get("blackboard_slots", []):
            self.blackboard[slot["name"]] = _parse_slot_value(slot.get("initial"), slot.get("type", "string"))
        self.history = []
        self.last_npc_beat_id = None
        self.last_npc_text = ""
        self.fired_npc_beats = []
        self.total_jev_cost = 0.0
        self.total_jev_tokens = 0
        self.jev_latencies = []
        self.finished = False

    def is_side_beat(self, beat_id):
        return beat_id in self.side_beat_set

    def preconditions_met(self, beat, bb=None):
        bb = self.blackboard if bb is None else bb
        for k, expected in (beat.get("preconditions") or {}).items():
            if expected in ("any", None):
                continue
            if k not in bb:
                continue
            if bb.get(k) != expected:
                return False
        return True

    def apply_effects(self, beat_id, bb=None):
        bb = self.blackboard if bb is None else bb
        beat = self.beats[beat_id]
        changed = {}
        for k, val in (beat.get("state_effects") or {}).items():
            if bb.get(k) != val:
                changed[k] = (bb.get(k), val)
                bb[k] = val
        return changed

    def _pick_npc_utterance(self, beat_id):
        utts = self.utterances_by_beat.get(beat_id, [])
        if not utts:
            return {"utt_id": None, "text_es": f"[MISSING UTTERANCE FOR {beat_id}]", "english_gloss": "", "dialect": "unknown"}
        if self.dialect_filter:
            filtered = [u for u in utts if u.get("dialect") == self.dialect_filter]
            if filtered:
                utts = filtered
        return utts[0]

    def start(self):
        """Emit the opening NPC beat."""
        opening = None
        for b in self.npc_beats:
            if b.get("beat_type") == "non_advancing_side_beat":
                continue
            if self.preconditions_met(b):
                opening = b
                break
        if opening is None:
            opening = self.npc_beats[0]
        self.apply_effects(opening["beat_id"])
        utt = self._pick_npc_utterance(opening["beat_id"])
        self.last_npc_beat_id = opening["beat_id"]
        self.last_npc_text = utt["text_es"]
        self.fired_npc_beats.append(opening["beat_id"])
        entry = {
            "turn": 0,
            "speaker": "npc",
            "beat_id": opening["beat_id"],
            "text_es": utt["text_es"],
            "english_gloss": utt.get("english_gloss", ""),
            "dialect": utt.get("dialect", ""),
            "blackboard_after": copy.deepcopy(self.blackboard),
        }
        self.history.append(entry)
        return entry

    def _build_jev_questions(self):
        """Construct single batched Jev request: primary_beat choice + active bundle/side nouls."""
        scene_title = self.skeleton.get("title", "Everyday Spanish roleplay")
        route_instructions = (
            f"The learner is practicing a spoken Spanish roleplay: '{scene_title}'. "
            "Which conversation beat best matches the primary intent of what the learner just said? "
            "Judge by meaning, not exact words. The learner is an A1-A2 beginner and may make grammar mistakes. "
            "Choose none_fit if no option genuinely represents what the learner said."
        )
        questions = {
            "primary_beat": {
                "type": "choice",
                "instructions": route_instructions,
                "criteria": self.choice_criteria,
            }
        }

        if self.enable_compound_nouls:
            for bid in self.bundleable_ids:
                b = self.beats[bid]
                effs = b.get("state_effects") or {}
                if effs and all(self.blackboard.get(k) == v for k, v in effs.items()):
                    continue
                prompt = DEFAULT_BUNDLE_PROMPTS.get(
                    bid,
                    f"Did the customer express this intent in learner_said: {b['intent_label']}?",
                )
                questions[f"b__{bid}"] = {
                    "type": "noul",
                    "instructions": prompt + " Judge by meaning in Spanish; ignore minor beginner grammar mistakes.",
                }

        if self.enable_side_nouls and self.side_beat_ids:
            for sid in self.side_beat_ids:
                sb = self.beats[sid]
                questions[f"s__{sid}"] = {
                    "type": "noul",
                    "instructions": (
                        f"Did the customer ALSO ask or express this in learner_said: {sb['intent_label']}? "
                        "Judge strictly by meaning in Spanish."
                    ),
                }
        return questions

    def route_utterance(self, learner_text, *, npc_said=None, barista_said=None, blackboard_override=None):
        """Run one batched Jev routing call without mutating session state."""
        bb = self.blackboard if blackboard_override is None else blackboard_override
        npc_line = npc_said if npc_said is not None else (barista_said if barista_said is not None else self.last_npc_text)
        active_flags = [f"{k}={v}" for k, v in bb.items() if v not in (False, "none", "undecided", "unselected", None, "unset")]
        state = {
            "scene": self.skeleton.get("title", "Spanish roleplay"),
            "npc_said": npc_line,
            "learner_said": learner_text,
            "conversation_state": ", ".join(active_flags) if active_flags else "opening greeting",
        }
        saved_bb = self.blackboard
        self.blackboard = bb
        try:
            questions = self._build_jev_questions()
        finally:
            self.blackboard = saved_bb

        answers, toks, sec, cost = call_jev(state, questions)
        self.total_jev_cost += cost
        self.total_jev_tokens += toks
        self.jev_latencies.append(sec)

        pb = answers["primary_beat"]
        picked = pb["choice"]
        conf = float(pb.get("confidence", 0.0))

        raw_bundles = {}
        raw_sides = {}
        for qid, val in answers.items():
            if qid.startswith("b__"):
                raw_bundles[qid[3:]] = round(float(val["noul"]), 3)
            elif qid.startswith("s__"):
                raw_sides[qid[3:]] = round(float(val["noul"]), 3)

        triggered_bundles = [
            bid for bid, p in raw_bundles.items()
            if p >= self.bundle_threshold and bid != picked
        ]
        for a, b in MUTUALLY_EXCLUSIVE_BUNDLES:
            if a in triggered_bundles and b in triggered_bundles:
                loser = b if raw_bundles[a] >= raw_bundles[b] else a
                triggered_bundles.remove(loser)
            if picked == a and b in triggered_bundles:
                triggered_bundles.remove(b)
            if picked == b and a in triggered_bundles:
                triggered_bundles.remove(a)

        triggered_sides = sorted(
            [sid for sid, p in raw_sides.items() if p >= self.side_noul_threshold and sid != picked],
            key=lambda s: raw_sides[s],
            reverse=True,
        )

        return {
            "picked": picked,
            "confidence": round(conf, 3),
            "triggered_bundles": triggered_bundles,
            "triggered_sides": triggered_sides,
            "bundle_scores": raw_bundles,
            "side_scores": raw_sides,
            "input_tokens": toks,
            "latency_s": sec,
            "cost_usd": cost,
        }

    def _select_side_npc_beat(self, side_learner_beat_id):
        b = self.beats.get(side_learner_beat_id, {})
        for nxt in b.get("next_beat_candidates") or []:
            if nxt in self.beats and self.beats[nxt]["speaker"] == "npc":
                return nxt
        return None

    def _select_next_npc_beat(self, primary_beat_id, triggered_bundles):
        """Pick the next eligible advancing NPC beat according to candidate edges + blackboard preconditions."""
        if self.blackboard.get("closed"):
            return None

        # Pure non-advancing side beat -> return its dedicated side NPC reply directly
        if self.is_side_beat(primary_beat_id) and not triggered_bundles:
            return self._select_side_npc_beat(primary_beat_id)

        candidates = []
        for bid in [primary_beat_id] + list(triggered_bundles):
            if bid in self.beats and not self.is_side_beat(bid):
                for nxt in self.beats[bid].get("next_beat_candidates") or []:
                    if (
                        nxt in self.beats
                        and self.beats[nxt]["speaker"] == "npc"
                        and self.beats[nxt].get("beat_type") != "non_advancing_side_beat"
                        and nxt not in candidates
                    ):
                        candidates.append(nxt)

        for b in self.npc_beats:
            if b.get("beat_type") == "non_advancing_side_beat":
                continue
            if b["beat_id"] not in candidates:
                candidates.append(b["beat_id"])

        eligible = []
        for nid in candidates:
            b = self.beats[nid]
            if not self.preconditions_met(b):
                continue
            if nid == "npc_pastry_out_of_stock_offer_alt" and not self.trigger_out_of_stock:
                continue
            if nid == "npc_ask_size" and not self.ask_size:
                continue
            if nid in self.fired_npc_beats and nid not in ("npc_confirm_availability_and_reprompt",):
                continue
            eligible.append(nid)

        if not eligible:
            return None

        if self.trigger_out_of_stock and "npc_pastry_out_of_stock_offer_alt" in eligible:
            return "npc_pastry_out_of_stock_offer_alt"

        eligible.sort(key=lambda nid: self.beat_order.index(nid))
        return eligible[0]

    def step(self, learner_text):
        """Process one learner turn through Jev, update blackboard, and produce NPC reply (or flag gap)."""
        turn_num = len(self.history)
        bb_before = copy.deepcopy(self.blackboard)
        barista_prev = self.last_npc_text
        route = self.route_utterance(learner_text)
        picked = route["picked"]
        conf = route["confidence"]

        flags = []
        effects_applied = {}
        npc_reply = None
        side_reply = None

        if picked == "none_fit":
            status = "NONE_FIT"
            flags.append("UNCOVERED_INTENT_NONE_FIT")
        else:
            p_is_side = self.is_side_beat(picked)
            allowed_bundles = set(self.beats[picked].get("can_bundle_with") or [])
            if p_is_side:
                # If learner combined a side-question + advancing move (e.g. "Mediano, ¿tienen sin gluten?"),
                # allow strongly-fired advancing bundles (>=0.80)!
                valid_bundles = [
                    b for b in route["triggered_bundles"]
                    if route["bundle_scores"].get(b, 0.0) >= 0.80
                ]
                suppressed_bundles = []
            else:
                valid_bundles = [b for b in route["triggered_bundles"] if b in allowed_bundles]
                suppressed_bundles = [b for b in route["triggered_bundles"] if b not in allowed_bundles]

            route["triggered_bundles"] = valid_bundles
            if suppressed_bundles:
                flags.append(f"SUPPRESSED_INVALID_BUNDLES({suppressed_bundles})")

            # Compound-turn confidence rescue:
            # 1) Main + Main bundle split (both nouls >= 0.85)
            # 2) Main + Side-question split (either primary noul >= 0.80 + strong side/bundle >= 0.80)
            p_noul = route["bundle_scores"].get(picked, route["side_scores"].get(picked, 0.0))
            strong_bundles = [b for b in valid_bundles if route["bundle_scores"].get(b, 0.0) >= 0.80]
            strong_sides = [s for s in route["triggered_sides"] if route["side_scores"].get(s, 0.0) >= 0.80]
            compound_rescued = (
                (conf < self.route_threshold)
                and (p_noul >= 0.80 or conf >= 0.50)
                and (
                    (p_noul >= 0.85 and bool(strong_bundles))
                    or (p_is_side and bool(strong_bundles))
                    or (not p_is_side and bool(strong_sides) and p_noul >= 0.80)
                )
            )

            if conf < self.route_threshold and not compound_rescued:
                status = "LOW_CONFIDENCE"
                flags.append(f"LOW_CONFIDENCE({conf:.2f}<{self.route_threshold:.2f})")
            else:
                status = "ROUTED"
                if compound_rescued:
                    flags.append(f"COMPOUND_CONF_RESCUED(choice={conf:.2f},noul={p_noul:.2f})")

                p_beat = self.beats[picked]
                if not p_is_side and not self.preconditions_met(p_beat):
                    flags.append(f"PRECONDITION_MISMATCH({picked}: needs {p_beat.get('preconditions')})")

                effects_applied.update(self.apply_effects(picked))
                for b_id in valid_bundles:
                    effects_applied.update(self.apply_effects(b_id))

                # Determine side-beat NPC reply (if primary is a side beat OR a secondary side beat fired)
                side_beat_to_answer = picked if p_is_side else (strong_sides[0] if strong_sides else None)
                if side_beat_to_answer:
                    side_npc_id = self._select_side_npc_beat(side_beat_to_answer)
                    if side_npc_id:
                        s_utt = self._pick_npc_utterance(side_npc_id)
                        side_reply = {
                            "beat_id": side_npc_id,
                            "text_es": s_utt["text_es"],
                            "english_gloss": s_utt.get("english_gloss", ""),
                            "dialect": s_utt.get("dialect", ""),
                        }

                if self.blackboard.get("closed"):
                    self.finished = True
                    if side_reply:
                        npc_reply = side_reply
                elif p_is_side and not valid_bundles:
                    # Pure non-advancing side beat: answer the side question & keep blackboard intact
                    if side_reply:
                        npc_reply = side_reply
                        self.last_npc_beat_id = side_reply["beat_id"]
                        self.last_npc_text = side_reply["text_es"]
                    else:
                        flags.append("DEADLOCK_NO_SIDE_NPC_BEAT")
                else:
                    # Advancing beat (possibly with a secondary side question answered first!)
                    next_npc_id = self._select_next_npc_beat(picked, valid_bundles)
                    if next_npc_id is None:
                        if side_reply:
                            npc_reply = side_reply
                        else:
                            flags.append("DEADLOCK_NO_ELIGIBLE_NPC_BEAT")
                    else:
                        self.apply_effects(next_npc_id)
                        utt = self._pick_npc_utterance(next_npc_id)
                        self.last_npc_beat_id = next_npc_id
                        self.fired_npc_beats.append(next_npc_id)
                        if side_reply and side_reply["beat_id"] != next_npc_id:
                            # Concatenate side-beat audio clip + advancing audio clip seamlessly!
                            combined_es = f"{side_reply['text_es']} {utt['text_es']}"
                            combined_en = f"{side_reply['english_gloss']} {utt.get('english_gloss', '')}".strip()
                            self.last_npc_text = combined_es
                            npc_reply = {
                                "beat_id": f"{side_reply['beat_id']}+{next_npc_id}",
                                "text_es": combined_es,
                                "english_gloss": combined_en,
                                "dialect": utt.get("dialect", ""),
                            }
                            flags.append(f"COMPOUND_SIDE_AND_MAIN({side_beat_to_answer})")
                        else:
                            self.last_npc_text = utt["text_es"]
                            npc_reply = {
                                "beat_id": next_npc_id,
                                "text_es": utt["text_es"],
                                "english_gloss": utt.get("english_gloss", ""),
                                "dialect": utt.get("dialect", ""),
                            }

        record = {
            "turn": turn_num,
            "learner_said": learner_text,
            "barista_prev": barista_prev,
            "status": status,
            "picked": picked,
            "confidence": conf,
            "triggered_bundles": route["triggered_bundles"],
            "triggered_sides": route["triggered_sides"],
            "bundle_scores": route["bundle_scores"],
            "side_scores": route["side_scores"],
            "effects_applied": {k: {"from": v[0], "to": v[1]} for k, v in effects_applied.items()},
            "flags": flags,
            "npc_reply": npc_reply,
            "blackboard_before": bb_before,
            "blackboard_after": copy.deepcopy(self.blackboard),
            "latency_s": route["latency_s"],
            "input_tokens": route["input_tokens"],
            "cost_usd": route["cost_usd"],
        }
        self.history.append(record)
        return record


def run_interactive(scene_path, trigger_out_of_stock=False):
    with open(scene_path) as f:
        scene = json.load(f)
    sess = RoleplaySession(scene, trigger_out_of_stock=trigger_out_of_stock)
    opening = sess.start()
    print(f"\n=== Interactive Jev Roleplay: {scene['skeleton']['title']} ===")
    print("Type Spanish responses (or 'quit' to exit, 'state' to inspect blackboard).\n")
    print(f"NPC [{opening['beat_id']}]: {opening['text_es']}")
    print(f"    ({opening['english_gloss']})\n")

    while not sess.finished:
        try:
            user_in = input("You: ").strip()
        except (EOFError, KeyboardInterrupt):
            break
        if not user_in:
            continue
        if user_in.lower() in ("quit", "exit"):
            break
        if user_in.lower() == "state":
            print("  Blackboard:", json.dumps(sess.blackboard, indent=2))
            continue

        rec = sess.step(user_in)
        print(
            f"  [Jev] {rec['status']} -> {rec['picked']} ({rec['confidence']:.2f}) "
            f"| bundles={rec['triggered_bundles']} sides={rec['triggered_sides']} | {rec['latency_s']*1000:.0f}ms"
        )
        if rec["flags"]:
            print(f"  [Flags] {', '.join(rec['flags'])}")
        if rec["effects_applied"]:
            print(f"  [State] {rec['effects_applied']}")
        if rec["npc_reply"]:
            nr = rec["npc_reply"]
            print(f"\nNPC [{nr['beat_id']}]: {nr['text_es']}")
            print(f"    ({nr['english_gloss']})\n")
        elif sess.finished:
            print("\n=== Scene Completed Cleanly! ===")
        else:
            print("\nNPC [fallback]: Perdón, ¿me puedes repetir eso?\n")

    print(
        f"\nSession Jev summary: {len(sess.jev_latencies)} calls, "
        f"{sess.total_jev_tokens} input tokens, ${sess.total_jev_cost:.6f}"
    )


def main():
    ap = argparse.ArgumentParser(description="Jev Roleplay Router Engine")
    ap.add_argument("--scene", default=DEFAULT_SCENE, help="Path to scene_complete.json")
    ap.add_argument("--interactive", action="store_true", help="Run interactive terminal chat")
    ap.add_argument("--out-of-stock", action="store_true", help="Enable out-of-stock pastry complication")
    args = ap.parse_args()

    if args.interactive:
        run_interactive(args.scene, trigger_out_of_stock=args.out_of_stock)
    else:
        print("Use --interactive to chat live, or import RoleplaySession from roleplay_engine.py.")


if __name__ == "__main__":
    main()
