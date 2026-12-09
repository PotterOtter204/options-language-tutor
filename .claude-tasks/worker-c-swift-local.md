# Task: Swift On-Device Lesson Structure, On-Rails Mini-Roleplays, Comprehension Conversations, Mission Rotation & Pacing Fixes

## Goal
Update the Swift on-device backend (`HablaApp/Habla/Local/`) and pacing simulator (`HablaApp/tools/pacing_sim/main.swift`) so that:
1. `LessonScene` loads optional `curriculum.lessons`, `curriculum.mini_roleplays`, `curriculum.comprehension_conversations`, and `curriculum.missions` (keeping scenes without `lessons`, like `restaurant.json`, 100% backwards-compatible), and registers mini-roleplay turns (`kind: "prod"`) and comprehension questions (`kind: "comp_q"`) in `scene.items` + lexicons.
2. `Pacing.swift` implements **Lesson-Driven Pacing** when a scene has `lessons`:
   - New speaking intros are strictly scoped to the active lesson's `target_chunks` (never `comp_only` chunks, never chunks from later lessons).
   - **Global fix (even for non-lesson scenes):** `comp_only` chunks (`!m.speakable`) NEVER receive a speak-verbatim `intro` card! Instead, they can enter directly as `listen` drills once eligible (or mark themselves `.active` on `"c"` when first scheduled in a `listen` drill), and `roleplayAbandon` filters newly encountered chunks through `Pacing.learnableWhenMet` so long sentences from roleplays are NEVER dumped into intro cards.
   - Inside an active lesson: gradual progression from solo drills → multi-chunk buildup & reply drills (weaving in due FSRS review chunks from *earlier* lessons `1..<K` and shared chunks!) → lesson's **Conversation with Comprehension Questions** (once target chunks are introduced) → lesson's **Capstone** (**on-rails mini-roleplay** for Lessons 1–4, or rotating **Mission Card** open roleplay for Lesson 5) once all target chunks of the lesson are settled!
   - **Global winnability fix in `conversationFit()`**: For any NPC beat whose learner candidates include both advancing/closing beats and looping beats (like `npc_ask_anything_else` where `lrn_add_pastry` loops vs `lrn_decline_more_items` closes), require that the learner knows an answer that actually settles the beat's goal slot (not just a looping answer).
   - **Mission Rotation**: Never serve the same open-roleplay mission twice in a row; pick the next uncompleted mission (or least-recently-played mission if all completed, excluding `last_mission_id`).
3. `LocalAPI.swift` & `Store.swift`:
   - Expose lesson roadmap & per-lesson progress in `/api/lesson` and `/api/scenes` (`lessons` array with `id`, `number`, `title`, `summary`, `status`: `"completed"|"current"|"locked"`, `chunks_known`, `chunks_total`, `comprehension_done`, `capstone_done`, `capstone`).
   - Support optional `?lesson=<lesson_id>` query param on `/api/feed` (defaults to the first uncompleted lesson; if all lessons are done, runs unit review + rotating missions). Also return `"active_lesson"` metadata in `/api/feed`.
   - Support local exact-match fast-path + graceful fallback in `LocalAPI.grade()` for `kind == "comp_q"` and mini-roleplay turns (so the app works cleanly even if Cloud Run hasn't been redeployed yet, while using Cloud Run `/v1/grade` whenever available!). Credit `"c"` trace in FSRS & `ChunkStats` when grading `"comp_q"`.
   - Support `/api/stage/done` for `"lesson:<id>"`, `"rail:<id>"`, `"conv:<id>"`, `"mission:<id>"` (when a mission completes, also save `last_mission_id` in settings).
   - Pass optional `"mission"` object from `/api/roleplay/start` body through to Cloud `/v1/roleplay/start` (and look up mission by `mission_id` from `sc.missions` if only `mission_id` is passed).
4. Update `HablaApp/tools/pacing_sim/main.swift` to exercise all activity types (`intro`, `translate`, `listen`, `reply`, `comprehension`, `mini_roleplay`, `roleplay`) across all 5 Café lessons AND regression-test `restaurant`, confirming 0 unintroduced-chunk violations!

## Relevant Files
- `HablaApp/Habla/Local/Scene.swift`
- `HablaApp/Habla/Local/Pacing.swift`
- `HablaApp/Habla/Local/LocalAPI.swift`
- `HablaApp/Habla/Local/Store.swift`
- `HablaApp/Habla/Local/Contracts.swift`
- `HablaApp/tools/pacing_sim/main.swift`

## Exact Schema & API Contracts (Coordinate with Content & UI)

### Content JSON Shape (inside `raw["curriculum"]`, optional for `restaurant`)
- `lessons`: `[{"id": "cafe:l1", "number": 1, "title": "...", "summary": "...", "target_chunks": [String], "comp_chunks": [String], "item_ids": [String], "comprehension_ids": [String], "mini_roleplay_ids": [String], "capstone": {"type": "mini_roleplay"|"roleplay", "id"?: String, "mode"?: String, "mission_ids"?: [String]}}]`
- `mini_roleplays`: `[{"id": "cafe:rail:l1", "lesson_id": "cafe:l1", "title": "...", "brief": "...", "goal_summary": [String], "turns": [{"id": "cafe:rail:l1:t1", "turn_id": "t1", "npc_es": "...", "npc_en": "...", "npc_chunks": [String], "prompt_en": "...", "target_es": "...", "accepted_es": [String], "chunk_ids": [String], "meaning_codes": [String], "hint_en": "..."}], "closing_es": "...", "closing_en": "..."}]`
- `comprehension_conversations`: `[{"id": "cafe:conv:l1", "lesson_id": "cafe:l1", "title": "...", "setting": "...", "lines": [{"speaker": "Marta", "role": "npc"|"customer", "text_es": "...", "english_gloss": "...", "chunk_ids": [String]}], "questions": [{"id": "cafe:conv:l1:q1", "prompt_en": "...", "answer_en": "...", "accepted_en": [String], "chunk_ids": [String], "meaning_codes": [String], "evidence_line": Int}]}]`
- `missions`: `[{"id": "cafe:mission:1", "lesson_id": "cafe:l5", "title": "...", "brief": "...", "goal_hints": [String], "complication": "always"|"never"|"auto", "focus_slots": [String]}]`

### Feed Activity Payloads Returned by `/api/feed`
Keep all existing activity types (`intro`, `translate`, `listen`, `reply`, `roleplay`) intact, AND add:
1. **`comprehension` activity**:
   ```json
   {
     "type": "comprehension",
     "conversation": { /* full conversation object from curriculum.comprehension_conversations */ },
     "lesson_id": "cafe:l1",
     "reason": "Listening conversation",
     "aid": "0:5"
   }
   ```
2. **`mini_roleplay` activity**:
   ```json
   {
     "type": "mini_roleplay",
     "mini_roleplay": { /* full mini_roleplay object from curriculum.mini_roleplays */ },
     "lesson_id": "cafe:l1",
     "is_capstone": true,
     "reason": "Lesson capstone",
     "aid": "0:6"
   }
   ```
3. **`roleplay` activity (enhanced with optional `mission` & `lesson_id`)**:
   ```json
   {
     "type": "roleplay",
     "mode": "full",
     "lesson_id": "cafe:l5",
     "mission": { /* mission object from curriculum.missions, when available */ },
     "aid": "0:6"
   }
   ```
4. **Top-level `/api/feed` additions**:
   - `"active_lesson"`: `{"id": "cafe:l1", "number": 1, "title": "...", "summary": "...", "total_lessons": 5, "chunks_settled": Int, "chunks_total": Int, "all_done": Bool}` (omitted / null when scene has no lessons).
   - `"lessons"`: same compact lesson summary list as `/api/lesson` so the UI stays in sync without extra fetches.

### Lesson-Driven Feed Logic Details (`Pacing.swift`)
When `!scene.lessons.isEmpty`:
1. Determine `activeLesson`:
   - If `x.lessonId` is provided and matches a lesson in `scene.lessons`, use it.
   - Otherwise pick the first lesson whose `stageDone["\(scene.key):lesson:\(lesson.id)"]` is not `true`.
   - If all lessons are done (`allDone = true`), run review mode across the full scene + rotate unplayed/least-recent open-roleplay `missions` every 3rd batch (`b3 == 2`), never picking `x.lastMissionId` back-to-back!
2. Inside an active lesson `L_cur` (number `k`):
   - **Allowed chunks for drills/recipes**:
     - `lessonChunks` = `L_cur.targetChunks` + `L_cur.compChunks`
     - `priorChunks` = union of `targetChunks` + `compChunks` from lessons `1..<k` (plus cognate fillers)
     - `allowedChunks` = `lessonChunks ∪ priorChunks` (and any chunks already `known` from cross-scene transfer!)
   - **New intros**:
     - Enqueue ONLY speakable (`m.speakable == true`) untouched chunks from `L_cur.targetChunks` (fillers/phrases before frames, respecting `introReady` and `room` / `introsPerBatch`).
     - **Do NOT create `intro` cards for `comp_only` (`!m.speakable`) chunks!** Instead, for `L_cur.compChunks` (and in general for `!m.speakable` chunks in `listen` drills), allow `listen` recipes whose chunks are all either known or `comp_only` within `allowedChunks` (auto-marking newly heard `comp_only` chunks as introduced on `"c"` via `introducedNow` when scheduled in a `listen` drill, OR letting `eligible` accept `comp_only` chunks from `allowedChunks` on `listen` recipes and marking them active upon grading!). Be super careful that `pacing_sim`'s check (`for cid in chunks where !L.known(cid, trace)`) stays at **0 violations** — the cleanest way is: when `buildFeed` schedules a `listen` drill containing an untouched `comp_only` chunk (capped at ≤1–2 new comp chunks per batch, length ≤6 words unless it's an authored lesson comp item), add that `comp_only` chunk to `introducedNow` so `LocalAPI` calls `introduce(introducedNow)` before returning the feed! That way `L.known(cid, "c")` is true before the drill runs, zero speak-verbatim intro cards ever appear for `comp_only`, AND `pacing_sim` has 0 violations!
   - **Drills & Complexity Ramp inside the lesson**:
     - Filter candidate recipes to those whose chunks are a subset of `allowedChunks` (preferring items in `L_cur.itemIds` and recipes containing `L_cur.targetChunks`, while allowing up to 2 due FSRS review drills from `priorChunks` per batch so earlier lessons are continuously reinforced!).
     - Keep the existing solo → multi-chunk budget progression so complexity rises naturally as the lesson's chunks settle.
   - **Lesson Comprehension Conversation**:
     - For each `convId` in `L_cur.comprehensionIds` where `!(x.stageDone["\(scene.key):conv:\(convId)"] ?? false)`:
     - Once at least 60% of `L_cur.targetChunks` are `known("p")` (and not all `fresh`), append `{"type": "comprehension", "conversation": conv, "lesson_id": L_cur.id}` at the end of the batch (at most 1 comprehension or capstone per batch!).
   - **Lesson Capstone (On-Rails Mini-Roleplay or Lesson 5 Mission Roleplay)**:
     - Check lesson readiness: EVERY chunk in `L_cur.targetChunks` is `known("p")` AND NOT `fresh("p")` AND has `successes >= 2` (or `tier >= .familiar`).
     - Also verify every speakable chunk required by the mini-roleplay is `known("p")`.
     - If ready (and no comprehension conversation was just appended in this same batch, OR all comprehension conversations for `L_cur` are done):
       - For `capstone.type == "mini_roleplay"`: pick the first uncompleted mini-roleplay in `L_cur.miniRoleplayIds` (starting with `capstone.id` or in order — if `L_cur` has 2 mini-roleplays like L3, serve `cafe:rail:l3_decline` first, and if already done, `cafe:rail:l3_pastry` or capstone done!). Actually: make it crystal clear — for Lesson 3, if `mini_roleplay_ids` has 2 scripts, serving the first uncompleted one as a practice mini-roleplay and marking the lesson done once `capstone.id` is completed (or serving `capstone.id` as the capstone!) guarantees the learner practices closing the order!
       - For `capstone.type == "roleplay"`: select the next uncompleted mission from `capstone.missionIds` (avoiding `x.lastMissionId`), and append `{"type": "roleplay", "mode": "full", "lesson_id": L_cur.id, "mission": mission}`.

### Local Grading Resilience (`LocalAPI.swift`)
In `LocalAPI.grade()`:
- Support `kind == "comp_q"` items registered in `sc.items`:
  - `let isProd = SRS.kind(item) == "prod"` (so both `"comp"` and `"comp_q"` use `trace = "c"` and `lang = "en"` in `transcribe`!).
  - Check local normalized exact match against `sc.acceptedAnswers(item)` FIRST? Keep normal Cloud Run `/v1/grade` call when available, OR if `cloud.post("/v1/grade", req)` throws an error for a synthetic item (`tier == 0`, i.e. mini-roleplay turn or `comp_q`, which an un-redeployed Cloud Run server wouldn't know yet), fall back to a clean local grader (normalized exact match against `acceptedAnswers` + fuzzy phrase/chunk match for `"prod"`, or token-overlap against `acceptedAnswers` for `"comp_q"`) so testing in the Swift app NEVER hits a 502 error before Cloud Run is redeployed!
  - Better yet: for exact match on `acceptedAnswers`, returning local green immediately (identical to `app/server.py` lines 555–585) ALSO makes exact matches 0ms and offline-capable! Keep Cloud Run `/v1/grade` for non-exact semantic evaluation (and gracefully fall back if Cloud returns 400/404/500 for an unknown synthetic item ID).

### Store & Contracts Updates (`Store.swift`, `Contracts.swift`)
- In `Store.swift`: add `"last_mission_id": ""` and `"active_lesson": [String: String]()` (map of `sceneKey -> lessonId`, optional) to `defaultSettings` if useful, or track `last_mission_id` via existing `updateSettings`. Existing `stage_completions` table already stores `(scene_key, stage_key)` — reuse it cleanly for `"lesson:<id>"`, `"rail:<id>"`, `"conv:<id>"`, `"mission:<id>"`!
- In `Contracts.swift`: document the optional `"mission"` field on `/v1/roleplay/start` and `"comp_q"` / mini-roleplay turn grading on `/v1/grade`.

## Non-Goals / Constraints
- Do NOT edit `HablaApp/Habla/Engine.swift` or `HablaApp/Habla/Views/*.swift` (Worker D will handle those in Wave 2).
- Do NOT edit Python files or `app/content/*.json` (Workers A and B own those).
- Keep `restaurant` (which has no `lessons`) working seamlessly with zero regressions!
- Do NOT run `git commit` or `git push`.

## Verification
- Run `CLANG_MODULE_CACHE_PATH=/tmp/clang-cache TMPDIR=/tmp bash HablaApp/tools/pacing_sim/run.sh cafe 15 50 0.7` (note: Worker A is updating `cafe.json` in parallel; once `cafe.json` has lessons, or even before it does, `pacing_sim` must compile cleanly and pass with **0 violations** on BOTH `cafe` and `restaurant`!).
- Verify `CLANG_MODULE_CACHE_PATH=/tmp/clang-cache TMPDIR=/tmp bash HablaApp/tools/pacing_sim/run.sh restaurant 5 40 0.7` passes with **0 violations**.
