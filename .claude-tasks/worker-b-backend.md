# Task: Python Backend & Cloud Service Support for Lessons, Mini-Roleplays, Comprehension Questions & Winnable Roleplay Goals

## Goal
Update `app/server.py` and `cloud/main.py` so the Python grading & roleplay engine supports:
1. Loading `curriculum.lessons`, `curriculum.mini_roleplays`, `curriculum.comprehension_conversations`, and `curriculum.missions` (optional/default empty so `restaurant.json` remains 100% backwards-compatible).
2. Registering every mini-roleplay turn (`kind: "prod"`) and every comprehension question (`kind: "comp_q"`) into `Scene.items`, and grading `kind == "comp_q"` cleanly in `grade_drill()` (exact match + Jev semantic meaning check in English against the conversation dialogue).
3. Fixing `TutorSession._plan_goals()` so **unwinnable roleplay goals are impossible** (never add a goal slot unless the learner has been taught a beat that actually settles that goal slot to one of its goal values—specifically fixing `npc_ask_anything_else` / `order_closed` when the learner can add a pastry but cannot say "nothing else").
4. Supporting an optional `mission` object in `TutorSession` and `cloud/main.py` `/v1/roleplay/start` (controlling `complication`: `"always" | "never" | "auto"`, optional `mission_id` / `title` / `brief`, and optional `focus_slots`) so open roleplays vary meaningfully and never repeat identical goals 3 times in a row.

## Relevant Files
- `app/server.py` — `Scene`, `grade_drill`, `TutorSession`, `_register_lexicons`.
- `cloud/main.py` — `/v1/grade`, `/v1/roleplay/start`, `/v1/roleplay/step`, `_pack`, `_unpack`.
- `tests/test_lesson_backend.py` — Create this new unit test file to thoroughly test all new behavior (without making live OpenRouter API calls—mock `oc.call_jev`).

## Exact Schema & Contracts

### 1. New `curriculum` Fields in `Scene` (`app/server.py`)
Inside `raw["curriculum"]` (all optional; default `[]` when absent, e.g., `restaurant.json`):
- `lessons`: list of lesson dicts (`id`, `number`, `title`, `summary`, `target_chunks`, `comp_chunks`, `item_ids`, `comprehension_ids`, `mini_roleplay_ids`, `capstone`).
- `mini_roleplays`: list of mini-roleplay dicts (`id`, `lesson_id`, `title`, `brief`, `goal_summary`, `turns`: list of `{id, turn_id, npc_es, npc_en, npc_chunks, prompt_en, target_es, accepted_es, chunk_ids, meaning_codes, hint_en}`, `closing_es`, `closing_en`).
- `comprehension_conversations`: list of conversation dicts (`id`, `lesson_id`, `title`, `setting`, `lines`: list of `{speaker, role, text_es, english_gloss, chunk_ids}`, `questions`: list of `{id, prompt_en, answer_en, accepted_en, chunk_ids, meaning_codes, evidence_line}`).
- `missions`: list of mission dicts (`id`, `lesson_id`, `title`, `brief`, `goal_hints`, `complication`: `"always"|"never"|"auto"`, `focus_slots`).

In `Scene.__init__`:
- Store `self.lessons`, `self.mini_roleplays` (list + dict by id), `self.comprehension_conversations` (list + dict by id), `self.missions` (list + dict by id).
- **Register mini-roleplay turns into `self.items`**: For each `rail` in `mini_roleplays`, for each `turn` in `rail["turns"]`, register `self.items[turn["id"]]` as a synthetic item dict:
  ```python
  {
      "id": turn["id"],
      "tier": 0,
      "complexity": min(3, max(1, len(turn.get("chunk_ids") or []))),
      "kind": "prod",
      "group": f"Mini-roleplay: {rail.get('title', '')}",
      "prompt_en": turn["prompt_en"],
      "target_es": turn["target_es"],
      "chunk_ids": turn.get("chunk_ids") or [],
      "meaning_codes": turn.get("meaning_codes") or [],
      "prerequisites": [],
      "slot_variants": [],
      "asr_steering": {
          "expected": turn.get("accepted_es") or [turn["target_es"]],
          "boost_phrases": [],
          "confusables": [],
      },
  }
  ```
- **Register comprehension questions into `self.items`**: For each `conv` in `comprehension_conversations`, build a concise `dialogue_es` string (`"\n".join(f"{l['speaker']}: {l['text_es']}" for l in conv["lines"])`) and `dialogue_en` string, and for each `q` in `conv["questions"]`, register `self.items[q["id"]]` as:
  ```python
  {
      "id": q["id"],
      "tier": 0,
      "complexity": 2,
      "kind": "comp_q",
      "group": f"Comprehension: {conv.get('title', '')}",
      "question_en": q["prompt_en"],
      "dialogue_es": dialogue_es,
      "dialogue_en": dialogue_en,
      "english_gloss": q["answer_en"],
      "chunk_ids": q.get("chunk_ids") or [],
      "meaning_codes": q.get("meaning_codes") or [],
      "prerequisites": [],
      "asr_steering": {
          "expected": q.get("accepted_en") or [q["answer_en"]],
          "boost_phrases": [],
          "confusables": [],
      },
  }
  ```
- Note: Do NOT append these synthetic items to `self.curriculum_items` (so existing item counts and tier progress stay clean); only register them in `self.items` so `get_item_variant`, `grade_drill`, and `/v1/grade` work seamlessly!
- Also make sure `Scene.accepted_answers` handles `kind == "comp_q"` (returns `english_gloss` + `asr_steering.expected`), `_target(item)` returns `item["english_gloss"]` for `"comp_q"`, and `_register_lexicons()` indexes English words from `accepted_en`/`answer_en`/`prompt_en` and Spanish words from `npc_es`/`target_es`/`accepted_es`/`closing_es`.

### 2. Grading `kind == "comp_q"` in `grade_drill()` (`app/server.py`)
When `item["kind"] == "comp_q"`:
- Answer language is `"English"`.
- Exact match against normalized `accepted` returns green immediately ($0, 0ms).
- On cache miss, build a Jev `state`:
  ```python
  state = {
      "task": "The learner listened to a short Spanish conversation and answered a comprehension question about it in English.",
      "spanish_conversation": item["dialogue_es"],
      "question": item["question_en"],
      "reference_answers": accepted[:6],
      "learner_answer": transcript,
  }
  ```
  with two Jev `noul` questions:
  - `same_meaning`: `"Does learner_answer accurately answer question based on spanish_conversation, matching the factual meaning of reference_answers? Be forgiving of phrasing, extra polite details, or slight ASR typos, as long as the key facts are right and nothing is contradicted."`
  - `right_lang`: `"Is learner_answer spoken in English? Ignore Spanish loanwords, food/drink names, and proper nouns."`
- `verdict = "red"` if `lang < LANG_AT` or `same < PASS_AT` else `"green"`.
- On commit_srs (`verdict != "red"`): credit `item["meaning_codes"]` and `item["chunk_ids"]` on `"c"` trace (just like `"comp"`).
- Also bump `GRADE_CACHE_VERSION` (or keep cache key scoped by `item_id`) cleanly if needed.

### 3. Fixing Unwinnable Roleplay Goals in `TutorSession._plan_goals()` (`app/server.py`)
Inspect lines 790–875 of `app/server.py` carefully!
The bug today:
- `optional = b.get("frequency", "always") != "always"` skips `_can_say(answers)` whenever `frequency == "always"`.
- Even when `_can_say(answers)` runs, it returns `True` if *any* answer in `answers` is sayable—for `npc_ask_anything_else`, `answers` includes BOTH `lrn_add_pastry` (which does NOT close the order!) and `lrn_decline_more_items` (which sets `anything_else_resolved` / closes the order). So if the learner can add a pastry but cannot say "nothing else", the goal is still added and can never be completed!

Fix `_plan_goals()` cleanly:
1. For every candidate goal slot `g` produced by an NPC beat `bid`:
   - Find the subset of advancing learner beats that actually **set `g` to one of its goal values**: `slot_setters = [a for a in answers if (self.beats[a].get("state_effects") or {}).get(g) in values.get(g, [])]` (or across `setters[g]` in the scene if reachable).
   - When `self.pacing` has `"unsaid"`, check `self._can_say(slot_setters)`!
   - If the learner CANNOT say any beat that actually settles `g`:
     - Do **NOT** include `g` in `self.goals`!
     - If `bid` is optional OR if skipping `bid` doesn't leave the conversation with zero goals (e.g. `npc_ask_anything_else` when the learner has no way to close it), mark `bid` in `self.fired_npc_beats` so the NPC doesn't ask a question the learner literally cannot satisfy!
2. Keep the fallback safe: if filtering would ever empty `self.goals` completely, keep the first goal that has at least one sayable beat (or fallback to the first beat's goal) so a conversation is never empty.

### 4. Mission Card Support in `TutorSession` & `cloud/main.py`
- Add optional `mission: dict[str, Any] | None = None` to `TutorSession.__init__` and accept optional `"mission"` in `cloud/main.py` `roleplay_start(body)` (also persist `mission` in `_pack` / `_unpack`!).
- If `mission` is provided:
  - `complication` field: `"always"` forces `trigger_out_of_stock = True` (overriding the 45% RNG, as long as `mode == "full"`), `"never"` forces `False`, `"auto"` / omitted uses existing logic.
  - `mission_id` / `title` / `brief`: echo `"mission"` back in `roleplay_start` response if provided.
  - `focus_slots`: if provided and non-empty, keep only goals whose slot is in `focus_slots` (intersected with what's sayable by `_plan_goals`), falling back to standard planned goals if the intersection is empty.
- Preserve 100% backwards compatibility when `"mission"` is omitted (existing Swift/web callers keep working identically).

## Non-Goals / Constraints
- Do NOT edit Swift files, `scene_gen/recut_chunks.py`, `scene_gen/recut_patches.json`, or `app/content/*.json`.
- Do NOT make live network/OpenRouter calls in tests.
- Do NOT run `git commit` or `git push`.

## Verification
- Write comprehensive unit tests in `tests/test_lesson_backend.py` covering:
  1. Synthetic item registration from mock/real `lessons`, `mini_roleplays`, `comprehension_conversations` (and verifying `restaurant.json` without `lessons` loads cleanly).
  2. `grade_drill` for `kind == "comp_q"` (exact match, mocked Jev semantic pass, mocked Jev wrong language, mocked Jev wrong meaning).
  3. `grade_drill` for a mini-roleplay turn (`kind == "prod"`).
  4. `TutorSession._plan_goals()` verifying that when `F:no_nada_mas`, `F:asi_esta_bien`, `F:solo_la_bebida` are in `pacing["unsaid"]` (even if `F:si_tambien_quisiera_item` + `F:un_croissant` are known!), the `order_closed` / `anything_else` goal is NOT added and `npc_ask_anything_else` is suppressed — and once `F:no_nada_mas` IS known, it IS added!
  5. `TutorSession` + `cloud/main.py` `_pack`/`_unpack` round-trip with `mission` (`complication: "always"` vs `"never"`, `focus_slots`).
- Run `python3 -m pytest tests/test_lesson_backend.py -v` (or `python3 -m unittest tests/test_lesson_backend.py`) and confirm all tests pass.
