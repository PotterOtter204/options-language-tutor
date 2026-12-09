# Task 2: Python Backend & Cloud Grading / Micro-Exchange Support

## Goal
Update `app/server.py`, `cloud/main.py`, and `tests/test_lesson_backend.py` to register and grade all new TAP item types (`hear_check`, `assemble`, `pivot` + `step2`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`) with 2×2 dual attribution (`addressed_stimulus` + `M:`/`F:`), and support `micro_exchange` (`initial_blackboard` + `state_card`) in `TutorSession` / `/v1/roleplay/start`.

## Shared Contract
Read `.claude-tasks/CONTRACT.md` FIRST and follow Sections 2, 3, and 4 strictly.

## Relevant Files
- `.claude-tasks/CONTRACT.md` — exact request/response schemas and grading rules
- `app/server.py` — `Scene.__init__`, `grade_drill`, `_grade_comprehension_question`, `normalize_mission`, `TutorSession`, `/api/grade`, `/api/roleplay/start`
- `cloud/main.py` — `grade`, `roleplay_start`, `_pack`, `_unpack`
- `tests/test_lesson_backend.py` — add comprehensive unit tests (mocking `oc.call_jev`, no network)

## Requirements
1. **`Scene.__init__` in `app/server.py`:**
   - Load `self.tap_items = list(curr.get("tap_items") or [])` and `self.micro_exchanges = list(curr.get("micro_exchanges") or [])` with `self.tap_items_by_id` and `self.micro_exchanges_by_id`.
   - Register every `tap_item` in `self.items` (and if it has a `step2` dict with an `id`, register `step2` in `self.items` too!). Do NOT add them to `self.curriculum_items` (so existing tier counts stay clean).
   - Keep graceful handling when a scene (like `restaurant.json`) has no `tap_items` or `micro_exchanges`.
   - Teach `lang_lex` any words from `tap_items` just like `mini_roleplays` and `comprehension_conversations` (check where `lang_lex` walks scene content in `app/server.py`!).
   - Keep `self._known_codes(...)` filtering for `meaning_codes` and `cue_codes` so unknown codes never crash Jev grading.
2. **2×2 Dual Attribution in `grade_drill` (`app/server.py`):**
   - Bump `GRADE_CACHE_VERSION` from `"v2"` to `"v3"` (so cached responses include new fields cleanly).
   - Handle `kind == "comp_q"` (already works for `hear_check` if `dialogue_es` / `text_es` is present; ensure fallback `item.get("dialogue_es") or item.get("text_es") or ""`).
   - Handle coupled items (`item.get("coupled")` or `item.get("stimulus_check")`):
     - On **exact match** with an accepted answer: return `coupled: True`, `addressed_stimulus: {"pass": True, "choice": expected_slot, "p": 1.0, "expected": expected_slot}`, `comp_verdict: "green"`, `prod_verdict: "green"`, `comp_chunks`, `comp_codes`.
     - On **Jev call** (single batched call, no extra round-trip!):
       - Include `npc_said: item.get("cue_es", "")`, `stimulus_summary: sc_cfg.get("stimulus_summary", "")`, and compact `learner_state` (formatted from `item.get("state_card")`) in Jev `state`.
       - Add `"addressed_stimulus"` question to the SAME Jev `questions` dict:
         - If `slot_choices` is non-empty: `type: "choice"`, `criteria: slot_choices`, instructions asking which category best matches how `learner_answer` responded to `npc_said`. Pass iff `choice == expected_slot` and `confidence >= 0.55` (or fallback if `same_meaning >= 0.80` and `choice == expected_slot`).
         - Otherwise: `type: "noul"`, instructions asking whether `learner_answer` appropriately addressed `npc_said`. Pass iff `noul >= 0.50`.
       - Compute `comp_chunks` = deduplicated `cue_chunks` + `mismatch_chunks` (only those present in `scene.chunks`), `comp_codes` = `cue_codes` (only those present in `scene.meaning`).
       - Implement the exact 2×2 verdict matrix from `.claude-tasks/CONTRACT.md` §3.1 (`wrong_language`, `comprehension_mismatch`, `comp_verdict`, `prod_verdict`).
       - When `commit_srs=True`:
         - Credit `comp_chunks` and `comp_codes` on `"c"` whenever `comp_verdict == "green"` and `not used_replay` and `hinted == 0` (EVEN if `prod_verdict == "red"`!).
         - Credit `"p"` on passed `M:`/`F:` only when `comp_verdict == "green"` and `prod_verdict != "red"`.
     - Accept optional `used_replay: bool = False` and `hinted: int = 0` in `grade_drill` and `/api/grade`.
3. **Micro-Exchange Support in `TutorSession` (`app/server.py`) & `cloud/main.py`:**
   - Support optional `initial_blackboard: dict[str, Any] | None = None` in `TutorSession.__init__`, `roleplay_start` (`app/server.py`), and `cloud/main.py` (`roleplay_start`, `_pack`, `_unpack`).
   - Also support `micro_exchange` / `micro_exchange_id` in `roleplay_start` (normalizing it via `normalize_mission` or a helper `normalize_micro_exchange`, applying `focus_slots`, `complication`, and `initial_blackboard` before `_plan_goals()` and `start()`).
   - Verify that when `initial_blackboard` is set (e.g. `{"greeted": True, "item_ordered": True, "drink_ordered": "un_capuchino"}`), `TutorSession.start()` skips already-satisfied beats (like `npc_greet_and_prompt_order`) and opens directly on the first eligible NPC beat whose preconditions match `initial_blackboard`!
   - Preserve `state_card` if present on `mission` or `micro_exchange` in the returned payload.
4. **Unit Tests (`tests/test_lesson_backend.py`):**
   - Keep all 31 existing tests passing.
   - Add tests for:
     - Registration of `tap_items` (including `pivot` + `step2`) and `micro_exchanges`.
     - `hear_check` grading (exact match + Jev pass + credits `"c"` trace on `prod_and_comp` chunks).
     - Coupled item 2×2 matrix:
       1. Comp pass + Prod pass → both `"c"` and `"p"` credited.
       2. Comp pass + Prod fail → `"c"` still credited, `"p"` NOT credited.
       3. Comp fail (`comprehension_mismatch`) → `verdict == "red"`, `reason == "comprehension_mismatch"`, `comp_verdict == "red"`, neither `"p"` nor `"c"` credited on pass path.
       4. `used_replay=True` or `hinted > 0` → `"p"` credited, `"c"` withheld.
       5. Exact match shortcut on coupled item → free ($0), both `comp_verdict` and `prod_verdict` green.
     - `TutorSession` & `cloud.roleplay_start` with `initial_blackboard` and `micro_exchange` → starts cleanly mid-scene and survives `_pack`/`_unpack` round-trip!

## Non-Goals / Constraints
- Do NOT edit `app/content/cafe.json`, `app/tts.py`, `scene_gen/render_voice.py`, or any files under `HablaApp/`.
- Do NOT run `git commit` or `git push`.

## Verification
- Run `.venv/bin/python -m unittest tests/test_lesson_backend.py -v` and confirm all tests pass with 0 errors.
