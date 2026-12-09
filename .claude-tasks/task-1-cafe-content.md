# Task 1: Generate & Validate Café TAP Content (`cafe.json`)

## Goal
Author a deterministic Python builder `scene_gen/build_cafe_tap.py` that populates `curriculum.tap_items`, `curriculum.micro_exchanges`, and `state_card` on `curriculum.missions` in `app/content/cafe.json` (and syncs it identically to `HablaApp/Habla/Resources/Content/cafe.json`), covering all 5 lessons of the café unit with rich, natural, pedagogically sound Spanish items.

## Shared Contract
Read `.claude-tasks/CONTRACT.md` FIRST and follow Sections 1 and 2 strictly.

## Relevant Files
- `.claude-tasks/CONTRACT.md` — exact JSON schema to conform to
- `app/content/cafe.json` — read existing `abstraction` (`form_chunks`, `meaning_codes`, `atomic_slots`), `skeleton` (`blackboard_slots`, `interactions`, `beats`), `utterances`, and `curriculum` (`lessons`, `items`, `missions`)
- `HablaApp/Habla/Resources/Content/cafe.json` — copy updated `cafe.json` here so both copies are byte-identical
- `scene_gen/build_cafe_tap.py` — NEW standalone, idempotent script that reads `cafe.json`, builds `tap_items`, `micro_exchanges`, and mission `state_card`s, validates 100% referential integrity, and writes both `cafe.json` copies.

## Requirements
1. **Strict Referential Integrity:**
   - Every `chunk_id` in `chunk_ids`, `cue_chunks`, `mismatch_chunks`, and `required_chunks` MUST exist in `cafe.json`'s `abstraction.form_chunks`.
   - Every `meaning_code` in `meaning_codes` and `cue_codes` MUST exist in `cafe.json`'s `abstraction.meaning_codes`.
   - Every slot name in `micro_exchanges[*].initial_blackboard` and `focus_slots` MUST exist in `cafe.json`'s `skeleton.blackboard_slots` with matching value types (verify exact boolean/string values used by `beats[*].preconditions` and `state_effects`!).
   - Every `lesson_id` MUST match one of `cafe:l1` .. `cafe:l5`, and all chunks used in a lesson's TAP item should come from that lesson (`target_chunks` + `comp_chunks`) or earlier lessons (plus free cognate fillers).
2. **Coverage Across All 5 Café Lessons:**
   Generate a thorough, high-quality slate (roughly 65–85 total `tap_items` + 5 `micro_exchanges` + `state_card` on all 3 existing `missions`):
   - **`hear_check` (~16–20 items across L1–L5):** Specifically targets `prod_and_comp` chunks (drinks, sizes, milk types, pastries, `para_aqui`/`para_llevar`, `con_tarjeta`/`en_efectivo`, `no_nada_mas`, `cuanto_es`, `tienen_wifi`, `donde_esta_el_bano`, etc.) embedded inside natural Spanish lines spoken in voice `"Puck"` (alternate speaker!), with crisp 1-second English factual micro-questions (`"What drink did they order?"`, `"What size?"`, `"Which milk?"`, `"For here or to go?"`, `"Cash or card?"`, etc.) and generous `accepted_en`.
   - **`assemble` (~10–12 items across L1–L5):** Multi-chunk (2–4 chunks) production items driven by terse `state_card` tags (`facts`, `stances`, `agenda`), no English prose translation needed by UI.
   - **`pivot` (~8–10 items across L1–L5):** 2-beat contrastive slot flips (`step2` nested with `changed_slots`), covering drink swap, size swap (`mediano` → `grande`), milk swap (`leche_de_avena` → `leche_de_almendra` / `sin_lactosa`), pastry swap (`croissant` → `empanada_de_queso`), dining mode flip (`para_aqui` → `para_llevar`), payment flip (`con_tarjeta` → `en_efectivo`), polite confirmation → decline (`si_tambien_quisiera_item` → `no_nada_mas`).
   - **`state_reply` (~15–18 items across L1–L5):** Coupled C+P! Each has a multi-tag `state_card` (3–5 tags!) and an unpredictable NPC Spanish cue (`cue_es` using real café `utterances` / `comp_chunks` across varied phrasings) + `stimulus_check` with realistic `slot_choices` matching the other tags on the card! Covers greeting/order, size, milk, pastry/anything else, for here/to go, total/payment, and side questions.
   - **`fact_check` (~12–15 items across L1–L5):** Coupled C+P! Each has a multi-tag `state_card` and an NPC readback/assumption (`cue_es`) — roughly 2/3 subtle **single-slot mismatches** (`is_match: false`, e.g., almond instead of oat, small instead of large, for here instead of to go, cash instead of card, cappuccino instead of americano, croissant instead of empanada, with accurate `mismatch_chunks`) and 1/3 **matches** (`is_match: true`, where learner confirms *"Sí, perfecto"* / *"Sí, exacto"*).
   - **`stance_react` (~6–8 items across L3–L5):** Coupled C+P! `state_card` carries `stances` (e.g., `Backup: cheese empanada`, `No extra food`, `Prefer oat / backup lactose-free`, `In a hurry / keep it simple`), NPC delivers a declarative statement or out-of-stock complication (`cue_es`), learner reacts appropriately in Spanish.
   - **`answer_and_steer` (~6–8 items across L3–L5):** Coupled C+P! `state_card` carries `facts` + an `agenda` item (`Ask for Wi-Fi`, `Ask where restroom is`, `Ask for receipt`, `Ask how much total`, `Ask if they take card`, `Ask to speak slower`). NPC delivers a prompt (`cue_es`), learner answers the prompt AND appends their agenda move in one compound Spanish turn!
   - **`micro_exchanges` (5 items, one per lesson L1–L5):** Dynamic 2–3 turn slices of the café blackboard with accurate `initial_blackboard` states that immediately trigger a valid NPC opening beat in `RoleplaySession` (verify programmatically by instantiating `RoleplaySession` or `TutorSession` in Python!).
   - **`missions`:** Add clean `state_card` dicts to each of the 3 existing missions in `curriculum.missions` without breaking any existing mission fields.
3. **ASR Steering & Accepted Answers:**
   - Provide natural, realistic `accepted_es` (3–6 variants per prod item covering polite/casual phrasing and optional `por favor` / `sí` / `no`) and populate `asr_steering.expected`.
   - For `fact_check` mismatches, accept both brief repairs (`"No, con leche de avena."`, `"No, para llevar."`) and full polite repairs (`"No, quisiera con leche de avena, por favor."`).
4. **Preserve All Existing Content:**
   - Do NOT remove or break existing `curriculum.items`, `chunk_drills`, `listen_pool`, `lessons`, `mini_roleplays`, `comprehension_conversations`, or `missions`.

## Non-Goals / Constraints
- Do NOT edit `app/server.py`, `cloud/main.py`, `app/tts.py`, or any files under `HablaApp/Habla/`.
- Do NOT run `git commit` or `git push`.

## Verification
- Run `.venv/bin/python scene_gen/build_cafe_tap.py --check` (implement `--check` inside `build_cafe_tap.py` to validate:
  1. Every `chunk_id`, `meaning_code`, `lesson_id`, and `blackboard_slot` exists in `cafe.json`.
  2. Every `tap_item` has unique `id` (including `step2.id`), non-empty `chunk_ids`, valid `tap_type`, valid `stimulus_check` on coupled items.
  3. Every `micro_exchange` starts cleanly on `RoleplaySession` with its `initial_blackboard` and produces a valid non-fallback opening NPC beat.
  4. `app/content/cafe.json` and `HablaApp/Habla/Resources/Content/cafe.json` are byte-identical.)
- Run `.venv/bin/python -m unittest tests/test_lesson_backend.py -v` and confirm all existing 31 tests still pass.
