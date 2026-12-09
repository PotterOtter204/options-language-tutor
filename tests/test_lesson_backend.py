"""Lessons, mini-roleplays, comprehension questions, winnable goals and mission cards.

    .venv/bin/python -m unittest tests/test_lesson_backend.py -v

No network: every Jev call is mocked (`oc.call_jev`), and progress goes to a throwaway SQLite file.
"""
from __future__ import annotations

import copy
import importlib.util
import json
import os
import random
import shutil
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
_TMP = tempfile.mkdtemp(prefix="habla-test-")
# Before the app modules load: they open their SQLite store at import time
os.environ["HABLA_DB"] = os.path.join(_TMP, "habla-test.db")
sys.path.insert(0, os.path.join(ROOT, "app"))
sys.path.insert(0, os.path.join(ROOT, "scene_gen"))

import lang_lex  # noqa: E402
import server  # noqa: E402

_spec = importlib.util.spec_from_file_location("habla_cloud_main", os.path.join(ROOT, "cloud", "main.py"))
cloud = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(cloud)


def tearDownModule() -> None:
    shutil.rmtree(_TMP, ignore_errors=True)


# ---------------------------------------------------------------- fixtures

UNSAID_DECLINE = ["F:no_nada_mas", "F:asi_esta_bien", "F:solo_la_bebida"]

LESSON_FIELDS = {
    "lessons": [{
        "id": "L1", "number": 1, "title": "Ordering a pastry", "summary": "Add a pastry, then close the order.",
        "target_chunks": ["F:si_tambien_quisiera_item", "F:un_croissant"], "comp_chunks": [],
        "item_ids": [], "comprehension_ids": ["conv1"], "mini_roleplay_ids": ["rail1"], "capstone": False,
    }],
    "mini_roleplays": [{
        "id": "rail1", "lesson_id": "L1", "title": "Pastry please", "brief": "Add a croissant.",
        "goal_summary": "Order a croissant and finish.",
        "turns": [
            {
                "id": "rail1:t1", "turn_id": "t1",
                "npc_es": "¿Algo más? Zorblaxio.", "npc_en": "Anything else?", "npc_chunks": [],
                "prompt_en": "Say you would also like a croissant, please.",
                "target_es": "Sí, también quisiera un croissant, por favor.",
                "accepted_es": ["Sí, también quisiera un croissant, por favor.", "También quisiera un croissant."],
                "chunk_ids": ["F:si_tambien_quisiera_item", "F:un_croissant", "F:por_favor"],
                "meaning_codes": ["M:REQ_ITEM", "M:POLITE_PLEASE", "M:NOT_A_REAL_CODE"],
                "hint_en": "también quisiera…",
            },
            {
                "id": "rail1:t2", "turn_id": "t2",
                "npc_es": "¿Algo más?", "npc_en": "Anything else?", "npc_chunks": [],
                "prompt_en": "Say no, nothing else.", "target_es": "No, nada más.",
                "chunk_ids": ["F:no_nada_mas"], "meaning_codes": ["M:DECLINE_MORE"], "hint_en": "nada más",
            },
        ],
        "closing_es": "Perfecto, ya se lo traigo.", "closing_en": "Perfect, I'll bring it.",
    }],
    "comprehension_conversations": [{
        "id": "conv1", "lesson_id": "L1", "title": "At the counter", "setting": "A busy café",
        "lines": [
            {"speaker": "Barista", "role": "npc", "text_es": "¿Algo más?", "english_gloss": "Anything else?", "chunk_ids": []},
            {"speaker": "Cliente", "role": "customer", "text_es": "Sí, un croissant, por favor.",
             "english_gloss": "Yes, a croissant, please.", "chunk_ids": ["F:un_croissant", "F:por_favor"]},
        ],
        "questions": [{
            "id": "conv1:q1", "prompt_en": "What extra item did the customer order?",
            "answer_en": "A croissant.", "accepted_en": ["A croissant.", "They ordered a croissant.", "Quuxberry croissant"],
            "chunk_ids": ["F:un_croissant"], "meaning_codes": ["M:REQ_ITEM"], "evidence_line": 1,
        }],
    }],
    "missions": [{
        "id": "m_pay", "lesson_id": "L1", "title": "Pay by card", "brief": "Get your coffee and pay by card.",
        "goal_hints": ["pay by card"], "complication": "never", "focus_slots": ["payment_method"],
    }],
}


def build_lesson_scene() -> server.Scene:
    """The real café scene with lessons, mini-roleplays, comprehension and missions added."""
    with open(os.path.join(server.CONTENT_DIR, "cafe.json"), encoding="utf-8") as f:
        raw = json.load(f)
    raw = copy.deepcopy(raw)
    raw["curriculum"].update(copy.deepcopy(LESSON_FIELDS))
    content_dir = tempfile.mkdtemp(dir=_TMP)
    with open(os.path.join(content_dir, "cafe_lessons.json"), "w", encoding="utf-8") as f:
        json.dump(raw, f, ensure_ascii=False)
    with mock.patch.object(server, "CONTENT_DIR", content_dir):
        return server.Scene("cafe", "cafe_lessons.json", "v3_carbon_patched", "☕")


def jev_answers(noul: float = 0.95, lang: float = 0.95, grammar: float = 2.0):
    """A stand-in for `oc.call_jev` that answers every question with fixed scores."""
    calls: list[tuple[dict, dict]] = []

    def call_jev(state, questions, **_kw):
        calls.append((state, questions))
        answers = {}
        for k, q in questions.items():
            if q["type"] == "score":
                answers[k] = {"score": grammar}
            else:
                answers[k] = {"noul": lang if k == "right_lang" else noul}
        return answers, 123, 0.4, 0.0001

    return call_jev, calls


def no_jev(*_a, **_kw):
    raise AssertionError("Jev must not be called")


class _Isolated(unittest.TestCase):
    """Each test starts from an empty grade cache, so a mocked verdict is never served stale."""

    def setUp(self) -> None:
        store = server.STORE
        with store._lock, store._conn:
            store._conn.execute("DELETE FROM grade_cache")


# ---------------------------------------------------------------- 1. registration

class TestRegistration(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_lesson_scene()

    def test_lists_and_indexes(self):
        sc = self.scene
        self.assertEqual([l["id"] for l in sc.lessons], ["L1"])
        self.assertIn("rail1", sc.mini_roleplays_by_id)
        self.assertIn("conv1", sc.comprehension_by_id)
        self.assertIn("m_pay", sc.missions_by_id)
        self.assertIn("L1", sc.lessons_by_id)

    def test_mini_roleplay_turns_are_prod_items(self):
        it = self.scene.items["rail1:t1"]
        self.assertEqual(it["kind"], "prod")
        self.assertEqual(it["tier"], 0)
        self.assertEqual(it["complexity"], 3)
        self.assertEqual(it["group"], "Mini-roleplay: Pastry please")
        self.assertEqual(it["target_es"], "Sí, también quisiera un croissant, por favor.")
        self.assertEqual(it["asr_steering"]["expected"][1], "También quisiera un croissant.")
        # A code the scene does not define cannot be graded, so it is left out
        self.assertEqual(it["meaning_codes"], ["M:REQ_ITEM", "M:POLITE_PLEASE"])
        t2 = self.scene.items["rail1:t2"]
        self.assertEqual(t2["complexity"], 1)
        self.assertEqual(t2["asr_steering"]["expected"], ["No, nada más."])
        self.assertEqual(self.scene.get_item_variant("rail1:t1"), it)

    def test_comprehension_questions_are_comp_q_items(self):
        it = self.scene.items["conv1:q1"]
        self.assertEqual(it["kind"], "comp_q")
        self.assertEqual(it["complexity"], 2)
        self.assertEqual(it["group"], "Comprehension: At the counter")
        self.assertEqual(it["question_en"], "What extra item did the customer order?")
        self.assertEqual(it["dialogue_es"], "Barista: ¿Algo más?\nCliente: Sí, un croissant, por favor.")
        self.assertEqual(it["dialogue_en"], "Barista: Anything else?\nCliente: Yes, a croissant, please.")
        self.assertEqual(it["english_gloss"], "A croissant.")
        self.assertEqual(server._target(it), "A croissant.")
        accepted = self.scene.accepted_answers(it)
        self.assertEqual(accepted[0], "A croissant.")
        self.assertIn("They ordered a croissant.", accepted)
        steer = self.scene.steering_for_item("conv1:q1")
        self.assertEqual(steer["expected"][0], "A croissant.")
        self.assertEqual(steer["homophone_pairs"], [])

    def test_not_tier_items(self):
        ids = {it["id"] for it in self.scene.curriculum_items}
        for synthetic in ("rail1:t1", "rail1:t2", "conv1:q1"):
            self.assertNotIn(synthetic, ids)
        self.assertEqual(len(self.scene.curriculum_items), len(server.SCENES["cafe"].curriculum_items))

    def test_scene_without_lessons_loads_cleanly(self):
        for key in ("restaurant", "cafe"):
            sc = server.SCENES[key]
            curr = sc.raw.get("curriculum") or {}
            if curr.get("lessons"):
                continue  # this scene now has lessons; covered by test_real_content_registers
            self.assertEqual(sc.lessons, [])
            self.assertEqual(sc.mini_roleplays, [])
            self.assertEqual(sc.comprehension_conversations, [])
            self.assertEqual(sc.missions, [])
            expected = {it["id"] for it in sc.curriculum_items}
            for extra in ("chunk_drills", "listen_pool"):
                expected |= {it["id"] for it in curr.get(extra) or []}
            self.assertEqual(set(sc.items), expected)
            self.assertFalse(any(it["kind"] == "comp_q" for it in sc.items.values()))

    def test_real_content_registers(self):
        """Whatever lessons the shipped content has, every turn and question is gradable."""
        for sc in server.SCENES.values():
            for rail in sc.mini_roleplays:
                for turn in rail.get("turns") or []:
                    self.assertEqual(sc.items[turn["id"]]["kind"], "prod", turn["id"])
            for conv in sc.comprehension_conversations:
                for q in conv.get("questions") or []:
                    self.assertEqual(sc.items[q["id"]]["kind"], "comp_q", q["id"])

    def test_lexicons_learn_lesson_words(self):
        with mock.patch.object(server, "SCENES", {"cafe": self.scene}):
            server._register_lexicons()
        self.assertIn("zorblaxio", lang_lex.LEX["es"])  # npc_es
        self.assertIn("quuxberry", lang_lex.LEX["en"])  # accepted_en


# ---------------------------------------------------------------- 2. grading comp_q

class TestGradeComprehensionQuestion(_Isolated):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_lesson_scene()

    def test_exact_match_is_free(self):
        with mock.patch.object(server.oc, "call_jev", no_jev):
            g = server.grade_drill(self.scene, "conv1:q1", "they ordered a croissant", commit_srs=False)
        self.assertEqual(g["verdict"], "green")
        self.assertTrue(g["exact"])
        self.assertEqual((g["cost"], g["ms"]), (0.0, 0))
        self.assertEqual(g["target"], "A croissant.")

    def test_semantic_pass(self):
        fake, calls = jev_answers(noul=0.9, lang=0.95)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "conv1:q1", "the customer wanted a croissant too", commit_srs=False)
        self.assertEqual(g["verdict"], "green")
        self.assertIsNone(g["reason"])
        self.assertFalse(g["exact"])
        self.assertIsNone(g["grammar"])
        state, questions = calls[0]
        self.assertEqual(set(questions), {"same_meaning", "right_lang"})
        self.assertEqual(questions["same_meaning"]["instructions"], server.COMP_Q_MEANING_INSTRUCTIONS)
        self.assertEqual(questions["right_lang"]["instructions"], server.COMP_Q_LANG_INSTRUCTIONS)
        self.assertEqual(state["spanish_conversation"], self.scene.items["conv1:q1"]["dialogue_es"])
        self.assertEqual(state["question"], "What extra item did the customer order?")
        self.assertEqual(state["reference_answers"][0], "A croissant.")
        self.assertEqual(state["learner_answer"], "the customer wanted a croissant too")
        self.assertIn("comprehension question", state["task"])

    def test_wrong_language(self):
        fake, _ = jev_answers(noul=0.9, lang=0.2)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "conv1:q1", "un cruasan por favor", commit_srs=False)
        self.assertEqual((g["verdict"], g["reason"]), ("red", "wrong_language"))

    def test_wrong_meaning(self):
        fake, _ = jev_answers(noul=0.1, lang=0.95)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "conv1:q1", "a large coffee with oat milk", commit_srs=False)
        self.assertEqual((g["verdict"], g["reason"]), ("red", "meaning"))

    def test_pass_credits_comprehension_traces(self):
        fake, _ = jev_answers(noul=0.9, lang=0.95)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "conv1:q1", "it was a croissant they added", commit_srs=True)
        credited = {(u["node_id"], u["trace"]) for u in g["fsrs_updates"]}
        self.assertIn(("M:REQ_ITEM", "c"), credited)
        self.assertIn(("F:un_croissant", "c"), credited)
        self.assertFalse(any(t == "p" for _n, t in credited))

    def test_red_credits_nothing(self):
        fake, _ = jev_answers(noul=0.1, lang=0.95)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "conv1:q1", "a bicycle", commit_srs=True)
        self.assertEqual(g["fsrs_updates"], [])

    def test_cloud_grade_endpoint(self):
        with mock.patch.dict(cloud.core.SCENES, {"cafe": self.scene}), mock.patch.object(server.oc, "call_jev", no_jev):
            g = cloud.grade({"scene": "cafe", "item": "conv1:q1", "transcript": "A croissant"})
        self.assertEqual(g["verdict"], "green")
        self.assertNotIn("fsrs_updates", g)


# ---------------------------------------------------------------- 3. grading a mini-roleplay turn

class TestGradeMiniRoleplayTurn(_Isolated):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_lesson_scene()

    def test_exact_match(self):
        with mock.patch.object(server.oc, "call_jev", no_jev):
            g = server.grade_drill(self.scene, "rail1:t1", "Sí, también quisiera un croissant, por favor", commit_srs=False)
        self.assertEqual(g["verdict"], "green")
        self.assertTrue(g["exact"])
        self.assertEqual(set(g["meaning"]), {"M:REQ_ITEM", "M:POLITE_PLEASE"})
        self.assertIn("F:un_croissant", g["expected_chunks"])

    def test_jev_pass_and_credit(self):
        fake, calls = jev_answers(noul=0.95, lang=0.95, grammar=2.0)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "rail1:t1", "también quiero un croissant por favor", commit_srs=True)
        self.assertEqual(g["verdict"], "green")
        state, questions = calls[0]
        self.assertEqual(state["prompt"], "Say you would also like a croissant, please.")
        self.assertIn("grammar", questions)
        self.assertEqual({k for k in questions if k.startswith("m")} - {"same_meaning"}, {"m0", "m1"})
        credited = {(u["node_id"], u["trace"]) for u in g["fsrs_updates"]}
        self.assertIn(("M:REQ_ITEM", "p"), credited)

    def test_jev_wrong_meaning(self):
        fake, _ = jev_answers(noul=0.1, lang=0.95)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "rail1:t2", "Sí, un café grande", commit_srs=False)
        self.assertEqual((g["verdict"], g["reason"]), ("red", "meaning"))


# ---------------------------------------------------------------- 4. winnable goals

def _slots(sess: server.TutorSession) -> list[str]:
    return [g["slot"] for g in sess.goals]


def _after_milk(sess: server.TutorSession) -> str | None:
    """The character's next question once a drink, its size and milk are settled."""
    sess.blackboard.update({
        "greeted": True, "drink_ordered": True, "item_ordered": True, "size_decided": True, "milk_decided": True,
    })
    return sess._select_next_npc_beat("lrn_specify_milk", [])


class TestWinnableGoals(unittest.TestCase):
    scene = server.SCENES["cafe"]

    def session(self, pacing=None, mode="full", mission=None):
        with mock.patch.object(server.random, "random", return_value=0.99):  # no complication
            return server.TutorSession(self.scene, mode, {}, pacing, mission=mission)

    def test_without_pacing_unchanged(self):
        self.assertEqual(
            _slots(self.session()),
            ["drink_ordered", "size_decided", "milk_decided", "order_complete", "dining_mode", "payment_method"],
        )
        self.assertNotIn("npc_ask_anything_else", self.session().fired_npc_beats)

    def test_cannot_close_order_means_no_order_goal(self):
        # The learner can add a croissant ("Sí, también quisiera un croissant") but has no way
        # to say "nothing else": the order can never be closed by answering "anything else?"
        pacing = {"unsaid": UNSAID_DECLINE}
        sess = self.session(pacing)
        self.assertTrue(sess._can_say(["lrn_add_pastry"]))
        self.assertFalse(sess._can_say(["lrn_decline_more_items"]))
        self.assertNotIn("order_complete", _slots(sess))
        self.assertIn("npc_ask_anything_else", sess.fired_npc_beats)
        self.assertNotEqual(_after_milk(sess), "npc_ask_anything_else")
        # Every goal left has an answer the learner can say
        self.assertTrue(sess.goals)
        for g in sess.goals:
            setters = [
                b["beat_id"] for b in sess.learner_beats
                if (b.get("state_effects") or {}).get(g["slot"]) in g["values"]
            ]
            self.assertTrue(sess._can_say(setters), g["slot"])

    def test_once_nothing_else_is_taught_the_goal_returns(self):
        pacing = {"unsaid": ["F:asi_esta_bien", "F:solo_la_bebida"]}  # F:no_nada_mas now known
        sess = self.session(pacing)
        self.assertIn("order_complete", _slots(sess))
        self.assertNotIn("npc_ask_anything_else", sess.fired_npc_beats)
        self.assertEqual(_after_milk(sess), "npc_ask_anything_else")

    def test_never_empty(self):
        everything = sorted(self.scene.chunks)
        sess = self.session({"unsaid": everything})
        self.assertEqual(len(sess.goals), 1)
        for mode in ("mini", "testout"):
            self.assertTrue(self.session({"unsaid": everything}, mode=mode).goals)

    def test_mini_mode_keeps_first_interactions(self):
        sess = self.session({"unsaid": UNSAID_DECLINE}, mode="mini")
        self.assertTrue(sess.goals)
        self.assertNotIn("order_complete", _slots(sess))


# ---------------------------------------------------------------- 5. missions

class TestMissions(unittest.TestCase):
    scene = server.SCENES["cafe"]

    def session(self, mission, rnd: float, mode="full", pacing=None):
        with mock.patch.object(server.random, "random", return_value=rnd):
            return server.TutorSession(self.scene, mode, {}, pacing, mission=mission)

    def test_complication_always(self):
        sess = self.session({"complication": "always"}, rnd=0.99)  # the dice say no
        self.assertTrue(sess.trigger_out_of_stock)
        self.assertNotIn("npc_pastry_out_of_stock_offer_alt", sess.fired_npc_beats)
        self.assertFalse(self.session({"complication": "always"}, rnd=0.0, mode="mini").trigger_out_of_stock)

    def test_complication_never(self):
        sess = self.session({"complication": "never"}, rnd=0.0)  # the dice say yes
        self.assertFalse(sess.trigger_out_of_stock)
        self.assertIn("npc_pastry_out_of_stock_offer_alt", sess.fired_npc_beats)

    def test_complication_auto(self):
        self.assertTrue(self.session({"complication": "auto"}, rnd=0.0).trigger_out_of_stock)
        self.assertFalse(self.session({"complication": "auto"}, rnd=0.99).trigger_out_of_stock)
        self.assertTrue(self.session(None, rnd=0.0).trigger_out_of_stock)
        self.assertFalse(self.session({"complication": "bogus"}, rnd=0.99).trigger_out_of_stock)

    def test_focus_slots(self):
        sess = self.session({"focus_slots": ["payment_method", "dining_mode"]}, rnd=0.99)
        self.assertEqual(_slots(sess), ["dining_mode", "payment_method"])
        # Nothing planned matches: the planned goals stay
        sess = self.session({"focus_slots": ["no_such_slot"]}, rnd=0.99)
        self.assertEqual(len(sess.goals), 6)
        # A focus slot the learner cannot settle is not kept
        sess = self.session({"focus_slots": ["order_complete"]}, rnd=0.99, pacing={"unsaid": UNSAID_DECLINE})
        self.assertNotIn("order_complete", _slots(sess))
        self.assertTrue(sess.goals)

    def test_mission_by_id_uses_authored_card(self):
        scene = build_lesson_scene()
        m = server.normalize_mission(scene, "m_pay")
        self.assertEqual(m["mission_id"], "m_pay")
        self.assertEqual(m["title"], "Pay by card")
        self.assertEqual(m["complication"], "never")
        self.assertEqual(m["focus_slots"], ["payment_method"])
        # Fields the caller sends win over the authored ones
        m = server.normalize_mission(scene, {"mission_id": "m_pay", "complication": "always"})
        self.assertEqual(m["complication"], "always")
        self.assertIsNone(server.normalize_mission(scene, None))

    # ---- cloud

    def start(self, body, rnd: float):
        with mock.patch.object(server.random, "random", return_value=rnd):
            return cloud.roleplay_start({"scene": "cafe", "mode": "full", **body})

    def test_cloud_round_trip_always(self):
        mission = {"mission_id": "m1", "title": "Coffee to go", "brief": "Order and pay.",
                   "complication": "always", "focus_slots": ["payment_method"]}
        out = self.start({"mission": mission}, rnd=0.99)
        self.assertEqual(out["mission"]["mission_id"], "m1")
        self.assertEqual(out["mission"]["title"], "Coffee to go")
        self.assertEqual(out["mission"]["brief"], "Order and pay.")
        self.assertEqual([g["slot"] for g in out["goal_checks"]], ["payment_method"])
        sess = cloud._unpack(out["session"])
        self.assertEqual(sess.mission["complication"], "always")
        self.assertEqual(sess.mission["focus_slots"], ["payment_method"])
        self.assertTrue(sess.trigger_out_of_stock)
        self.assertEqual(_slots(sess), ["payment_method"])
        # ...and again after another pack
        again = cloud._unpack(cloud._pack(sess))
        self.assertEqual(again.mission, sess.mission)
        self.assertTrue(again.trigger_out_of_stock)

    def test_cloud_round_trip_never(self):
        out = self.start({"mission": {"complication": "never"}}, rnd=0.0)
        sess = cloud._unpack(out["session"])
        self.assertFalse(sess.trigger_out_of_stock)
        self.assertIn("npc_pastry_out_of_stock_offer_alt", sess.fired_npc_beats)
        self.assertEqual(sess.mission["complication"], "never")

    def test_cloud_without_mission_unchanged(self):
        out = self.start({}, rnd=0.99)
        self.assertNotIn("mission", out)
        self.assertEqual(len(out["goal_checks"]), 6)
        sess = cloud._unpack(out["session"])
        self.assertIsNone(sess.mission)
        self.assertEqual(len(sess.goals), 6)

    def test_cloud_with_pacing_and_mission(self):
        out = self.start({"pacing": {"unsaid": UNSAID_DECLINE}, "mission": {"complication": "never"}}, rnd=0.0)
        sess = cloud._unpack(out["session"])
        self.assertNotIn("order_complete", _slots(sess))
        self.assertIn("npc_ask_anything_else", sess.fired_npc_beats)


# ---------------------------------------------------------------- 6. TAP slate & micro-exchanges

MILK_CHOICES = {
    "milk": "Answered about milk preference (e.g. oat, almond, whole, lactose-free)",
    "size": "Answered about drink size (small, medium, large)",
    "dining": "Answered about for here or to go",
    "off_topic": "None of the above / off-topic or wrong",
}

TAP_FIELDS = {
    "tap_items": [
        {
            "id": "cafe:tap:hear:l1:llevar", "tap_type": "hear_check", "kind": "comp_q", "lesson_id": "cafe:l1",
            "tier": 0, "complexity": 1, "group": "Hear check · Lesson 1",
            "text_es": "Un capuchino para llevar, por favor.", "dialogue_es": "Un capuchino para llevar, por favor.",
            "english_gloss": "To go.", "question_en": "For here or to go?",
            "accepted_en": ["To go.", "To go", "Takeaway"], "voice": "Puck",
            "chunk_ids": ["F:para_llevar"], "meaning_codes": ["M:TAKEAWAY"], "prerequisites": [],
            "asr_steering": {"expected": ["To go.", "Takeaway"], "boost_phrases": [], "confusables": []},
        },
        {
            "id": "cafe:tap:asm:l2:med_oat", "tap_type": "assemble", "kind": "prod", "lesson_id": "cafe:l2",
            "tier": 0, "complexity": 3, "group": "Assemble · Lesson 2",
            "state_card": {"title": "Your plan", "facts": [
                {"slot": "drink", "label": "Cappuccino", "icon": "☕"},
                {"slot": "size", "label": "Medium", "icon": "📏"},
                {"slot": "milk", "label": "Oat milk", "icon": "🌾"},
            ]},
            "prompt_en": "Order a medium cappuccino with oat milk.",
            "target_es": "Un capuchino mediano con leche de avena, por favor.",
            "accepted_es": ["Un capuchino mediano con leche de avena, por favor.", "Un capuchino mediano con leche de avena."],
            "chunk_ids": ["F:un_capuchino", "F:mediano", "F:leche_de_avena"],
            "meaning_codes": ["M:REQ_ITEM", "M:SPECIFY_SIZE", "M:SPECIFY_MILK", "M:BOGUS"], "prerequisites": [],
            "asr_steering": {"expected": ["Un capuchino mediano con leche de avena, por favor."], "boost_phrases": [], "confusables": []},
        },
        {
            "id": "cafe:tap:piv:l2:milk_swap", "tap_type": "pivot", "kind": "prod", "lesson_id": "cafe:l2",
            "tier": 0, "complexity": 2, "group": "Pivot · Lesson 2",
            "state_card": {"facts": [{"slot": "milk", "label": "Oat milk"}]},
            "prompt_en": "Ask for oat milk.", "target_es": "Con leche de avena.", "accepted_es": ["Con leche de avena."],
            "chunk_ids": ["F:leche_de_avena"], "meaning_codes": ["M:SPECIFY_MILK"], "prerequisites": [],
            "asr_steering": {"expected": ["Con leche de avena."], "boost_phrases": [], "confusables": []},
            "step2": {
                "id": "cafe:tap:piv:l2:milk_swap:b2", "kind": "prod", "tap_type": "pivot_step2",
                "state_card": {"facts": [{"slot": "milk", "label": "Almond milk"}], "changed_slots": ["milk"]},
                "prompt_en": "Now ask for almond milk.", "target_es": "Con leche de almendra.",
                "accepted_es": ["Con leche de almendra."],
                "chunk_ids": ["F:leche_de_almendra"], "meaning_codes": ["M:SPECIFY_MILK"],
                "asr_steering": {"expected": ["Con leche de almendra."], "boost_phrases": [], "confusables": []},
            },
        },
        {
            "id": "cafe:tap:sr:l2:ask_milk", "tap_type": "state_reply", "kind": "prod", "lesson_id": "cafe:l2",
            "tier": 0, "complexity": 2, "group": "State reply · Lesson 2", "coupled": True,
            "state_card": {"facts": [
                {"slot": "drink", "label": "Cappuccino"}, {"slot": "size", "label": "Medium"},
                {"slot": "milk", "label": "Oat milk"},
            ]},
            "cue_es": "¿Con qué tipo de leche lo prefiere? Zumbifar.", "cue_en": "What kind of milk would you like?",
            "cue_chunks": ["F:con_que_tipo_de_leche_lo_prefiere", "F:NOT_A_CHUNK"],
            "cue_codes": ["M:ASK_ORDER_DETAIL", "M:NOPE"],
            "stimulus_check": {
                "expected_slot": "milk",
                "stimulus_summary": "The barista asked which type of milk the customer wants.",
                "slot_choices": MILK_CHOICES,
            },
            "prompt_en": "Say oat milk, please.", "hint_en": "Which milk is on your plan?",
            "target_es": "Con leche de avena, por favor.",
            "accepted_es": ["Con leche de avena, por favor.", "Leche de avena."],
            "chunk_ids": ["F:leche_de_avena"], "meaning_codes": ["M:SPECIFY_MILK"], "prerequisites": [],
            "asr_steering": {"expected": ["Con leche de avena, por favor."], "boost_phrases": [], "confusables": []},
        },
        {
            "id": "cafe:tap:fc:l2:oat_mismatch", "tap_type": "fact_check", "kind": "prod", "lesson_id": "cafe:l2",
            "tier": 0, "complexity": 2, "group": "Fact check · Lesson 2", "coupled": True,
            "state_card": {"facts": [{"slot": "milk", "label": "Oat milk"}]},
            "cue_es": "Entonces, con leche de almendra, ¿verdad?", "cue_en": "So, with almond milk, right?",
            "cue_chunks": [], "cue_codes": [],
            "stimulus_check": {
                "expected_slot": "correct_mismatch", "is_match": False,
                "mismatch_chunks": ["F:leche_de_almendra", "F:leche_de_avena"],
                "stimulus_summary": "The barista read back almond milk; the plan says oat milk.",
                "slot_choices": {
                    "correct_mismatch": "Politely corrected the mistaken detail (oat milk instead of almond)",
                    "confirmed": "Confirmed/agreed without correcting",
                    "off_topic": "Off-topic or addressed a different detail",
                },
            },
            "prompt_en": "Correct it: oat milk.", "target_es": "No, con leche de avena, por favor.",
            "accepted_es": ["No, con leche de avena, por favor."],
            "chunk_ids": ["F:leche_de_avena"], "meaning_codes": ["M:SPECIFY_MILK"], "prerequisites": [],
            "asr_steering": {"expected": ["No, con leche de avena, por favor."], "boost_phrases": [], "confusables": []},
        },
        {
            "id": "cafe:tap:as:l4:to_go", "tap_type": "answer_and_steer", "kind": "prod", "lesson_id": "cafe:l4",
            "tier": 0, "complexity": 2, "group": "Answer and steer · Lesson 4", "coupled": True,
            "state_card": {"facts": [{"slot": "dining", "label": "To go"}],
                           "agenda": [{"slot": "side_question", "label": "Ask about Wi-Fi"}]},
            "cue_es": "¿Para aquí o para llevar?", "cue_en": "For here or to go?",
            "cue_chunks": ["F:para_llevar"], "cue_codes": ["M:TAKEAWAY"],
            "stimulus_check": {"expected_slot": "dining", "stimulus_summary": "The barista asked for here or to go."},
            "prompt_en": "Say to go.", "target_es": "Para llevar, por favor.", "accepted_es": ["Para llevar, por favor."],
            "chunk_ids": ["F:para_llevar"], "meaning_codes": ["M:TAKEAWAY"], "prerequisites": [],
            "asr_steering": {"expected": ["Para llevar, por favor."], "boost_phrases": [], "confusables": []},
        },
    ],
    "micro_exchanges": [{
        "id": "cafe:mx:l2_customize", "lesson_id": "cafe:l2", "title": "Customize your drink",
        "brief": "Marta asks how you want your coffee. Answer from your plan.",
        "state_card": {"title": "Your plan", "facts": [
            {"slot": "size", "label": "Medium", "icon": "📏"}, {"slot": "milk", "label": "Oat milk", "icon": "🌾"},
        ]},
        "complication": "never",
        "focus_slots": ["size_decided", "milk_decided"],
        "initial_blackboard": {"greeted": True, "item_ordered": True, "drink_ordered": "un_capuchino"},
        "required_chunks": ["F:mediano", "F:leche_de_avena"],
        "cue_chunks": ["F:de_que_tamano_lo_quiere", "F:con_que_tipo_de_leche_lo_prefiere"],
    }],
}

MID_ORDER = {"greeted": True, "item_ordered": True, "drink_ordered": "un_capuchino"}


def build_tap_scene() -> server.Scene:
    """The real café scene with lessons plus the TAP slate and a micro-exchange added."""
    with open(os.path.join(server.CONTENT_DIR, "cafe.json"), encoding="utf-8") as f:
        raw = copy.deepcopy(json.load(f))
    raw["curriculum"].update(copy.deepcopy(LESSON_FIELDS))
    raw["curriculum"].update(copy.deepcopy(TAP_FIELDS))
    content_dir = tempfile.mkdtemp(dir=_TMP)
    with open(os.path.join(content_dir, "cafe_tap.json"), "w", encoding="utf-8") as f:
        json.dump(raw, f, ensure_ascii=False)
    with mock.patch.object(server, "CONTENT_DIR", content_dir):
        return server.Scene("cafe", "cafe_tap.json", "v3_carbon_patched", "☕")


def coupled_jev(noul=0.95, lang=0.95, grammar=2.0, choice="milk", confidence=0.9, addressed=None):
    """`oc.call_jev` stand-in that also answers the `addressed_stimulus` question."""
    calls: list[tuple[dict, dict]] = []

    def call_jev(state, questions, **_kw):
        calls.append((state, questions))
        answers = {}
        for k, q in questions.items():
            if q["type"] == "score":
                answers[k] = {"score": grammar}
            elif q["type"] == "choice":
                answers[k] = {"choice": choice, "confidence": confidence}
            elif k == "addressed_stimulus":
                answers[k] = {"noul": noul if addressed is None else addressed}
            else:
                answers[k] = {"noul": lang if k == "right_lang" else noul}
        return answers, 123, 0.4, 0.0001

    return call_jev, calls


def _credited(g) -> set[tuple[str, str]]:
    return {(u["node_id"], u["trace"]) for u in g["fsrs_updates"]}


class TestTapRegistration(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_tap_scene()

    def test_tap_items_registered(self):
        sc = self.scene
        for t in TAP_FIELDS["tap_items"]:
            self.assertIn(t["id"], sc.items)
            self.assertIn(t["id"], sc.tap_items_by_id)
        self.assertEqual(len(sc.tap_items), len(TAP_FIELDS["tap_items"]))

    def test_pivot_step2_registered(self):
        sc = self.scene
        b2 = sc.items["cafe:tap:piv:l2:milk_swap:b2"]
        self.assertEqual(b2["kind"], "prod")
        self.assertEqual(b2["tap_type"], "pivot_step2")
        self.assertEqual(b2["lesson_id"], "cafe:l2")  # inherited from Beat 1
        self.assertEqual(b2["state_card"]["changed_slots"], ["milk"])
        self.assertEqual(sc.items["cafe:tap:piv:l2:milk_swap"]["step2"]["id"], b2["id"])
        self.assertEqual(sc.accepted_answers(b2)[0], "Con leche de almendra.")

    def test_not_tier_items(self):
        ids = {it["id"] for it in self.scene.curriculum_items}
        for t in TAP_FIELDS["tap_items"]:
            self.assertNotIn(t["id"], ids)
        self.assertNotIn("cafe:tap:piv:l2:milk_swap:b2", ids)
        self.assertEqual(len(self.scene.curriculum_items), len(server.SCENES["cafe"].curriculum_items))

    def test_unknown_codes_dropped(self):
        asm = self.scene.items["cafe:tap:asm:l2:med_oat"]
        self.assertEqual(asm["meaning_codes"], ["M:REQ_ITEM", "M:SPECIFY_SIZE", "M:SPECIFY_MILK"])
        sr = self.scene.items["cafe:tap:sr:l2:ask_milk"]
        self.assertEqual(sr["cue_codes"], ["M:ASK_ORDER_DETAIL"])

    def test_hear_check_is_comp_q(self):
        hc = self.scene.items["cafe:tap:hear:l1:llevar"]
        self.assertEqual(hc["kind"], "comp_q")
        self.assertEqual(hc["dialogue_es"], hc["text_es"])
        self.assertEqual(self.scene.steering_for_item(hc["id"])["expected"][0], "To go.")

    def test_micro_exchanges_registered(self):
        self.assertIn("cafe:mx:l2_customize", self.scene.micro_exchanges_by_id)
        self.assertEqual(len(self.scene.micro_exchanges), 1)

    def test_scene_without_tap_items(self):
        sc = server.SCENES["restaurant"]
        self.assertEqual(sc.tap_items, [])
        self.assertEqual(sc.micro_exchanges, [])
        self.assertEqual(sc.tap_items_by_id, {})
        self.assertEqual(sc.micro_exchanges_by_id, {})

    def test_lexicons_learn_tap_words(self):
        with mock.patch.object(server, "SCENES", {"cafe": self.scene}):
            server._register_lexicons()
        self.assertIn("zumbifar", lang_lex.LEX["es"])  # cue_es
        self.assertIn("takeaway", lang_lex.LEX["en"])  # hear_check accepted_en


class TestGradeHearCheck(_Isolated):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_tap_scene()

    def test_exact_match_credits_c(self):
        with mock.patch.object(server.oc, "call_jev", no_jev):
            g = server.grade_drill(self.scene, "cafe:tap:hear:l1:llevar", "to go", commit_srs=True)
        self.assertEqual(g["verdict"], "green")
        self.assertTrue(g["exact"])
        self.assertEqual(g["cost"], 0.0)
        self.assertNotIn("coupled", g)
        credited = _credited(g)
        self.assertIn(("F:para_llevar", "c"), credited)
        self.assertIn(("M:TAKEAWAY", "c"), credited)
        self.assertFalse(any(t == "p" for _n, t in credited))

    def test_jev_pass_credits_c(self):
        fake, calls = jev_answers(noul=0.9, lang=0.95)
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "cafe:tap:hear:l1:llevar", "they want it to take away", commit_srs=True)
        self.assertEqual(g["verdict"], "green")
        state, questions = calls[0]
        self.assertEqual(state["spanish_conversation"], "Un capuchino para llevar, por favor.")
        self.assertEqual(state["question"], "For here or to go?")
        self.assertEqual(set(questions), {"same_meaning", "right_lang"})
        credited = _credited(g)
        self.assertIn(("F:para_llevar", "c"), credited)
        self.assertIn(("M:TAKEAWAY", "c"), credited)

    def test_text_es_fallback(self):
        item = {"kind": "comp_q", "text_es": "Para llevar.", "question_en": "Q?", "english_gloss": "To go."}
        fake, calls = jev_answers()
        with mock.patch.object(server.oc, "call_jev", fake):
            server._grade_comprehension_question(item, "to go", ["To go."])
        self.assertEqual(calls[0][0]["spanish_conversation"], "Para llevar.")


class TestGradeCoupled(_Isolated):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_tap_scene()

    ITEM = "cafe:tap:sr:l2:ask_milk"
    CUE_C = {("F:con_que_tipo_de_leche_lo_prefiere", "c"), ("M:ASK_ORDER_DETAIL", "c")}

    def grade(self, transcript, fake, **kw):
        with mock.patch.object(server.oc, "call_jev", fake):
            return server.grade_drill(self.scene, kw.pop("item", self.ITEM), transcript, **kw)

    def test_single_batched_call(self):
        fake, calls = coupled_jev()
        g = self.grade("quiero leche de avena", fake, commit_srs=False)
        self.assertEqual(len(calls), 1)
        state, questions = calls[0]
        self.assertEqual(state["npc_said"], "¿Con qué tipo de leche lo prefiere? Zumbifar.")
        self.assertEqual(state["stimulus_summary"], "The barista asked which type of milk the customer wants.")
        self.assertIn("milk=Oat milk", state["learner_state"])
        self.assertEqual(questions["addressed_stimulus"]["type"], "choice")
        self.assertEqual(questions["addressed_stimulus"]["criteria"], MILK_CHOICES)
        self.assertIn("same_meaning", questions)
        self.assertTrue(g["coupled"])
        self.assertEqual(g["comp_chunks"], ["F:con_que_tipo_de_leche_lo_prefiere"])
        self.assertEqual(g["comp_codes"], ["M:ASK_ORDER_DETAIL"])
        self.assertEqual(g["addressed_stimulus"], {"pass": True, "choice": "milk", "p": 0.9, "expected": "milk"})

    def test_comp_pass_prod_pass(self):
        fake, _ = coupled_jev()
        g = self.grade("quiero leche de avena por favor", fake, commit_srs=True)
        self.assertEqual((g["verdict"], g["comp_verdict"], g["prod_verdict"]), ("green", "green", "green"))
        credited = _credited(g)
        self.assertTrue(self.CUE_C <= credited)
        self.assertIn(("M:SPECIFY_MILK", "p"), credited)

    def test_comp_pass_prod_fail(self):
        fake, _ = coupled_jev(noul=0.1)  # meaning wrong, but the answer was about milk
        g = self.grade("leche de vaca grande", fake, commit_srs=True)
        self.assertEqual((g["verdict"], g["reason"]), ("red", "meaning"))
        self.assertEqual((g["comp_verdict"], g["prod_verdict"]), ("green", "red"))
        credited = _credited(g)
        self.assertTrue(self.CUE_C <= credited)
        self.assertFalse(any(t == "p" for _n, t in credited))

    def test_comp_fail(self):
        fake, _ = coupled_jev(choice="size")
        g = self.grade("un capuchino mediano", fake, commit_srs=True)
        self.assertEqual((g["verdict"], g["reason"]), ("red", "comprehension_mismatch"))
        self.assertEqual(g["comp_verdict"], "red")
        self.assertEqual(g["prod_verdict"], "green")  # well said, just not an answer to the cue
        self.assertFalse(g["addressed_stimulus"]["pass"])
        self.assertEqual(g["fsrs_updates"], [])

    def test_comp_fail_prod_fail(self):
        fake, _ = coupled_jev(noul=0.1, choice="off_topic")
        g = self.grade("hola buenos dias", fake, commit_srs=True)
        self.assertEqual((g["reason"], g["comp_verdict"], g["prod_verdict"]), ("comprehension_mismatch", "red", "red"))
        self.assertEqual(g["fsrs_updates"], [])

    def test_low_confidence_choice_fails_unless_meaning_strong(self):
        fake, _ = coupled_jev(noul=0.6, confidence=0.4)
        g = self.grade("pues de avena", fake, commit_srs=False)
        self.assertEqual(g["reason"], "comprehension_mismatch")
        self.setUp()
        fake, _ = coupled_jev(noul=0.85, confidence=0.4)
        g = self.grade("pues de avena", fake, commit_srs=False)
        self.assertTrue(g["addressed_stimulus"]["pass"])

    def test_wrong_language(self):
        fake, _ = coupled_jev(lang=0.1)
        g = self.grade("oat milk please", fake, commit_srs=False)
        self.assertEqual((g["verdict"], g["reason"]), ("red", "wrong_language"))
        self.assertEqual(g["prod_verdict"], "red")

    def test_replay_or_hint_withholds_c(self):
        for kw in ({"used_replay": True}, {"hinted": 1}):
            self.setUp()
            fake, _ = coupled_jev()
            g = self.grade("quiero leche de avena por favor", fake, commit_srs=True, **kw)
            self.assertEqual(g["verdict"], "green", kw)
            credited = _credited(g)
            self.assertIn(("M:SPECIFY_MILK", "p"), credited, kw)
            self.assertFalse(any(t == "c" for _n, t in credited), kw)

    def test_exact_match_shortcut(self):
        with mock.patch.object(server.oc, "call_jev", no_jev):
            g = server.grade_drill(self.scene, self.ITEM, "Leche de avena", commit_srs=True)
        self.assertTrue(g["exact"])
        self.assertEqual((g["cost"], g["ms"]), (0.0, 0))
        self.assertEqual((g["verdict"], g["comp_verdict"], g["prod_verdict"]), ("green", "green", "green"))
        self.assertEqual(g["addressed_stimulus"], {"pass": True, "choice": "milk", "p": 1.0, "expected": "milk"})
        credited = _credited(g)
        self.assertTrue(self.CUE_C <= credited)
        self.assertIn(("M:SPECIFY_MILK", "p"), credited)

    def test_fact_check_mismatch_chunks(self):
        fake, calls = coupled_jev(choice="correct_mismatch")
        g = self.grade("no de avena por favor", fake, item="cafe:tap:fc:l2:oat_mismatch", commit_srs=False)
        self.assertEqual(g["comp_verdict"], "green")
        self.assertEqual(g["comp_chunks"], ["F:leche_de_almendra", "F:leche_de_avena"])
        self.assertEqual(g["comp_codes"], [])
        self.assertIn("correct_mismatch", calls[0][1]["addressed_stimulus"]["criteria"])
        self.setUp()
        fake, _ = coupled_jev(choice="confirmed")
        g = self.grade("sí, de almendra", fake, item="cafe:tap:fc:l2:oat_mismatch", commit_srs=False)
        self.assertEqual(g["reason"], "comprehension_mismatch")

    def test_noul_addressed_without_slot_choices(self):
        item = "cafe:tap:as:l4:to_go"
        fake, calls = coupled_jev(addressed=0.8)
        g = self.grade("para llevar gracias", fake, item=item, commit_srs=False)
        self.assertEqual(calls[0][1]["addressed_stimulus"]["type"], "noul")
        self.assertTrue(g["addressed_stimulus"]["pass"])
        self.assertEqual(g["addressed_stimulus"]["expected"], "dining")
        self.setUp()
        fake, _ = coupled_jev(addressed=0.2)
        g = self.grade("para llevar gracias", fake, item=item, commit_srs=False)
        self.assertEqual(g["reason"], "comprehension_mismatch")

    def test_legacy_items_have_no_coupled_fields(self):
        fake, _ = jev_answers()
        with mock.patch.object(server.oc, "call_jev", fake):
            g = server.grade_drill(self.scene, "rail1:t1", "también quiero un croissant por favor", commit_srs=False)
        for k in ("coupled", "comp_verdict", "prod_verdict", "addressed_stimulus"):
            self.assertNotIn(k, g)

    def test_cached_grade_keeps_coupled_fields(self):
        fake, _ = coupled_jev(choice="size")
        self.grade("un capuchino mediano", fake, commit_srs=False)
        with mock.patch.object(server.oc, "call_jev", no_jev):
            g = server.grade_drill(self.scene, self.ITEM, "un capuchino mediano", commit_srs=True)
        self.assertTrue(g["cached"])
        self.assertEqual(g["reason"], "comprehension_mismatch")
        self.assertEqual(g["fsrs_updates"], [])

    def test_no_speech(self):
        g = server.grade_drill(self.scene, self.ITEM, "  ", commit_srs=True)
        self.assertEqual(g["reason"], "no_speech")
        self.assertTrue(g["coupled"])
        self.assertIsNone(g["comp_verdict"])

    def test_penalty_repair(self):
        rep = server.penalty_repair(self.scene, self.ITEM, "c")
        self.assertEqual(rep, {"type": "listen", "chunk_ids": ["F:con_que_tipo_de_leche_lo_prefiere"]})
        rep = server.penalty_repair(self.scene, "cafe:tap:as:l4:to_go", "c")
        self.assertEqual(rep["type"], "hear_check")
        self.assertEqual(rep["item_id"], "cafe:tap:hear:l1:llevar")
        rep = server.penalty_repair(self.scene, self.ITEM, "p")
        self.assertEqual(rep["type"], "production")
        self.assertIsNone(server.penalty_repair(self.scene, "rail1:t1", "p"))

    def test_cloud_grade_coupled(self):
        fake, _ = coupled_jev()
        with mock.patch.dict(cloud.core.SCENES, {"cafe": self.scene}), mock.patch.object(server.oc, "call_jev", fake):
            g = cloud.grade({"scene": "cafe", "item": self.ITEM, "transcript": "de avena por favor",
                             "used_replay": True, "hinted": 0})
        self.assertEqual(g["comp_verdict"], "green")
        self.assertNotIn("fsrs_updates", g)


class TestMicroExchange(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        cls.scene = build_tap_scene()

    def session(self, **kw):
        with mock.patch.object(server.random, "random", return_value=0.99):
            return server.TutorSession(self.scene, "full", {}, None, **kw)

    def test_default_opening_unchanged(self):
        sess = self.session()
        self.assertEqual(sess.start()["beat_id"], "npc_greet_and_prompt_order")
        self.assertEqual(sess.initial_blackboard, {})

    def test_initial_blackboard_opens_mid_scene(self):
        sess = self.session(initial_blackboard=MID_ORDER)
        self.assertIs(sess.blackboard["drink_ordered"], True)  # coerced to the boolean slot
        opening = sess.start()
        self.assertEqual(opening["beat_id"], "npc_ask_size")
        self.assertNotIn("npc_greet_and_prompt_order", sess.fired_npc_beats)
        self.assertNotIn("drink_ordered", _slots(sess))
        self.assertTrue(sess.goals)

    def test_initial_blackboard_later_beat(self):
        bb = {**MID_ORDER, "size_decided": True, "milk_decided": True, "order_complete": True}
        self.assertEqual(self.session(initial_blackboard=bb).start()["beat_id"], "npc_ask_for_here_or_to_go")

    def test_micro_exchange_by_id(self):
        sess = self.session(micro_exchange="cafe:mx:l2_customize")
        self.assertEqual(sess.mission["micro_exchange_id"], "cafe:mx:l2_customize")
        self.assertEqual(sess.mission["complication"], "never")
        self.assertEqual(sess.mission["title"], "Customize your drink")
        self.assertEqual(sess.mission["state_card"]["facts"][0]["slot"], "size")
        self.assertFalse(sess.trigger_out_of_stock)
        self.assertEqual(_slots(sess), ["size_decided", "milk_decided"])
        self.assertEqual(sess.start()["beat_id"], "npc_ask_size")

    def test_caller_blackboard_wins(self):
        sess = self.session(micro_exchange="cafe:mx:l2_customize", initial_blackboard={"size_decided": True})
        self.assertEqual(sess.start()["beat_id"], "npc_ask_milk_type")
        self.assertEqual(_slots(sess), ["milk_decided"])

    def test_mission_keeps_state_card(self):
        card = {"facts": [{"slot": "payment", "label": "Card"}]}
        m = server.normalize_mission(self.scene, {"mission_id": "m_pay", "state_card": card})
        self.assertEqual(m["state_card"], card)

    def test_server_roleplay_start(self):
        with mock.patch.object(server.random, "random", return_value=0.99):
            out = server.roleplay_start(self.scene, "full", micro_exchange="cafe:mx:l2_customize")
        self.assertEqual(out["npc"]["beat_id"], "npc_ask_size")
        self.assertEqual(out["micro_exchange"]["micro_exchange_id"], "cafe:mx:l2_customize")
        self.assertEqual(out["state_card"]["title"], "Your plan")
        self.assertEqual([g["slot"] for g in out["goal_checks"]], ["size_decided", "milk_decided"])
        self.assertIn(out["session"], server.SESSIONS)
        plain = server.roleplay_start(self.scene, "full")
        self.assertEqual(plain["npc"]["beat_id"], "npc_greet_and_prompt_order")
        self.assertNotIn("mission", plain)

    # ---- cloud

    def start(self, body):
        with mock.patch.dict(cloud.core.SCENES, {"cafe": self.scene}), \
                mock.patch.object(server.random, "random", return_value=0.99):
            out = cloud.roleplay_start({"scene": "cafe", "mode": "full", **body})
            sess = cloud._unpack(out["session"])
            again = cloud._unpack(cloud._pack(sess))
        return out, sess, again

    def test_cloud_micro_exchange_round_trip(self):
        out, sess, again = self.start({"micro_exchange_id": "cafe:mx:l2_customize"})
        self.assertEqual(out["npc"]["beat_id"], "npc_ask_size")
        self.assertEqual(out["mission"]["micro_exchange_id"], "cafe:mx:l2_customize")
        self.assertEqual(out["state_card"]["facts"][1]["label"], "Oat milk")
        self.assertEqual([g["slot"] for g in out["goal_checks"]], ["size_decided", "milk_decided"])
        for s in (sess, again):
            self.assertEqual(s.last_npc_beat_id, "npc_ask_size")
            self.assertIs(s.blackboard["drink_ordered"], True)
            self.assertIs(s.blackboard["greeted"], True)
            self.assertEqual(s.initial_blackboard["drink_ordered"], True)
            self.assertEqual(s.mission["micro_exchange_id"], "cafe:mx:l2_customize")
            self.assertEqual(_slots(s), ["size_decided", "milk_decided"])
            self.assertFalse(s.trigger_out_of_stock)

    def test_cloud_micro_exchange_dict(self):
        out, sess, _ = self.start({"micro_exchange": {"id": "cafe:mx:l2_customize", "title": "Custom"}})
        self.assertEqual(out["mission"]["title"], "Custom")
        self.assertEqual(out["npc"]["beat_id"], "npc_ask_size")

    def test_cloud_initial_blackboard_only(self):
        out, sess, again = self.start({"initial_blackboard": MID_ORDER})
        self.assertEqual(out["npc"]["beat_id"], "npc_ask_size")
        self.assertNotIn("mission", out)
        self.assertEqual(again.initial_blackboard, {"greeted": True, "item_ordered": True, "drink_ordered": True})
        self.assertIn("npc_ask_size", again.fired_npc_beats)

    def test_cloud_step_after_mid_scene_start(self):
        out, sess, _ = self.start({"micro_exchange_id": "cafe:mx:l2_customize"})
        route = {"primary_beat": {"choice": "lrn_specify_size", "confidence": 0.95}}

        def fake_jev(state, questions, **_kw):
            ans = {k: {"noul": 0.0} for k in questions if k != "primary_beat"}
            ans.update(route)
            return ans, 10, 0.1, 0.0

        with mock.patch.dict(cloud.core.SCENES, {"cafe": self.scene}), \
                mock.patch("roleplay_engine.call_jev", fake_jev):
            step = cloud.roleplay_step({"session": out["session"], "transcript": "mediano", "rung": 0})
        self.assertEqual(step["status"], "ROUTED")
        self.assertEqual(step["npc"]["beat_id"], "npc_ask_milk_type")
        done = {c["slot"]: c["done"] for c in step["goal_checks"]}
        self.assertEqual(done, {"size_decided": True, "milk_decided": False})


if __name__ == "__main__":
    random.seed(0)
    unittest.main()
