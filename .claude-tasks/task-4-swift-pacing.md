# Task 4: Swift On-Device Pacing, Dual Attribution, Preview & Simulator

## Goal
Implement the generalized TAP question slate (`hear_check`, `assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, `micro_exchange`), decoupled `"c"`/`"p"` mastery tracking, hard solo-retirement after `fresh`, dual `"c"`+`"p"` credit attribution, and targeted comp-vs-prod repair in `HablaApp/Habla/Local/` and verify via `pacing_sim` and `habla_cli`.

## Shared Contract
Read `.claude-tasks/CONTRACT.md` FIRST and follow Sections 1–5 strictly.

## Relevant Files
- `.claude-tasks/CONTRACT.md` — exact JSON schemas, grading response, and feed activity contracts
- `HablaApp/Habla/Local/Scene.swift` — load `curriculum.tap_items` (including `step2` sub-items) and `curriculum.micro_exchanges`, index them by lesson and chunk, register in `items` and `syntheticItemIds`, expose `tapItems`, `tapItemsById`, `microExchanges`, `microExchangeOrder`
- `HablaApp/Habla/Local/Pacing.swift` — decouple `"c"` and `"p"` promotion/scheduling, enforce solo-retirement gate after `fresh`, implement mastery-driven TAP selection (Rung 0 → Rung 4), dual-trace set-cover scoring, dual `budgetC`/`budgetP` checks, and `micro_exchange` scheduling
- `HablaApp/Habla/Local/LocalAPI.swift` — implement 2×2 dual attribution in `commitGrade` & `exactGrade` & `localGrade`, targeted comprehension vs. production repair in `missed()`, `initial_blackboard` / `micro_exchange` forwarding in `roleplayStart()`, and `voice(_:voice:)` pass-through if needed
- `HablaApp/Habla/Local/Contracts.swift` — document updated `/v1/grade` & `/v1/roleplay/start` fields + optional `func voice(_ text: String, voice: String?) -> Data?` (with default extension or compatible signature)
- `HablaApp/Habla/Local/Preview.swift` — register `hear_check`, `assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, `micro_exchange` in `Preview.kinds` and `Preview.sample`
- `HablaApp/tools/pacing_sim/main.swift` — handle all new TAP activity types (`hear_check`, `assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, `micro_exchange`), audit 0 unintroduced-chunk violations, and print TAP type counts + `"c"` mastery progress on `prod_and_comp` chunks!
- `HablaApp/tools/habla_cli/main.swift` — update switch/handling so `habla_cli` cleanly runs and audits all new TAP activity types without crashing or false violations.

## Requirements
1. **`Scene.swift`:**
   - Parse `curriculum["tap_items"]` into `tapItems: [[String: Any]]` and `tapItemsById: [String: [String: Any]]`, and register every item in `items[id]` and `syntheticItemIds`.
   - For `pivot` items containing `step2` dict, ALSO register `step2` in `items[step2Id]` and `syntheticItemIds`!
   - Parse `curriculum["micro_exchanges"]` into `microExchanges: [String: [String: Any]]` and `microExchangeOrder: [String]`.
   - Also keep `steeringForItem` working cleanly for `hear_check` (`kind == "comp_q"` → English) and all prod TAP items (`kind == "prod"` → Spanish, inserting `target_es` and `accepted_es`).
   - Add `lang_lex` registration for `tap_items` Spanish text if `SceneLibrary` walks scene text for `LangLex`.
2. **Decoupled `"c"` vs `"p"` Mastery (`Pacing.swift`):**
   - Keep `func tier(_ cid: String, _ trace: String) -> ChunkTier` using `max(stored(c), stored(p))` ONLY for **eligibility** (`known(cid, "c")` — i.e., if the learner can say a chunk, it is safe for an NPC to say it).
   - Add `func ownTier(_ cid: String, _ trace: String) -> ChunkTier { stored(cid, trace) }` and `func compLag(_ cid: String) -> Bool`: true for `speakable` chunks where `!fresh(cid, "p")` (settled on `"p"`) AND `ownTier(cid, "c") < ownTier(cid, "p")` (or `stats[SRSCardKey(cid, "c")] == nil` / 0 `"c"` successes)!
   - Promote `"c"` independently in `Pacing.success` (only real `"c"` passes advance `stored(cid, "c")` from `Active` → `Familiar` → `Solid` → `Automatic`).
   - Automatically push `(cid, "c")` with reason `"Listening check"` into `targets` in `buildFeed` whenever `L.compLag(cid)` is true!
3. **Hard Solo-Retirement Gate (`Pacing.swift`):**
   - Keep `solos(speakable: true) == 2` strictly for `fresh` chunks (and `repair` straight after a miss).
   - In `bestRecipe` and the fallback top-up loop: once `!L.fresh(cid, trace)` (chunk has settled past its first 2 solo reps), **exclude** single-chunk recipes (`r.chunks.count == 1`, or `solo == true`) whenever ANY eligible multi-chunk recipe or TAP item exists for `cid`! If multi-chunk recipes slightly exceed `budgetP`, allow a `1.15x` combo allowance before ever falling back to a 1-chunk drill.
   - For chunks at `.familiar` or higher on `"p"`, strongly prefer Rung 2 coupled TAP items (`state_reply`, `fact_check`, `stance_react`, `answer_and_steer`) or Rung 1 (`assemble`, `pivot`) over plain `translate` / `listen`.
4. **Mastery-Driven TAP Selection (`Pacing.swift`):**
   - Extend `Pacing.factor(_ task: String)`:
     - `"hear_check"`: `0.6`
     - `"assemble"`: `1.0`
     - `"pivot"`: `1.05`
     - `"state_reply"`: `1.2`
     - `"fact_check"`: `1.15`
     - `"stance_react"`: `1.3`
     - `"answer_and_steer"`: `1.3`
     - `"micro_exchange"`: `1.4`
   - Define `tapEligible(_ item, _ L, allowed:) -> Bool`:
     - Every chunk in `item["chunk_ids"]` (that exists in `metas`) must be `L.known(cid, trace)` and `allowed(cid)`, and none should be `newChunks` introduced later in this batch.
     - For coupled items (`cue_chunks` present): every `speakable` (`prod_and_comp`) chunk in `cue_chunks` must be `L.known(cid, "c")` and `allowed(cid)` and not in `newChunks`. For `comp_only` chunks in `cue_chunks`, allow them if EITHER `L.known(cid, "c")` OR the learner already knows another chunk with a shared `meaning_code` on `"c"` (so dialect variants in `state_reply`/`fact_check`/`stance_react` unlock naturally once the learner knows the core phrasing for that meaning—and credit/audit `comp_only` cue chunks safely without triggering false unintroduced-chunk violations in `pacing_sim`/`habla_cli`!).
     - For `pivot`: `step2`'s `chunk_ids` must also be `L.known(cid, "p")` and `allowed(cid)`.
     - Never use a `fresh` chunk inside a Rung 2 coupled item (`state_reply`, `fact_check`, `stance_react`, `answer_and_steer`) — reserve Rung 2 for settled/familiar/solid chunks!
   - **Dual-Trace Set-Cover Scoring + Dual Budget Check:**
     - For coupled Rung 2 TAP items, require BOTH `L.load(cueChunks, "c", factor: listen) <= budgetC * 1.15` AND `L.load(prodChunks, "p", factor: Pacing.factor(tapType)) <= budgetP * 1.15`.
     - Score candidates by total value across **both** traces: pending `"p"` targets covered + pending `"c"` targets covered (including `compLag` chunks!) + bonus for coupled C+P coverage (+1.2) + bonus for `pivot` on automaticity-capped chunks (`medianOnsetMs > 2500`) − recency penalty (`x.exclude`).
     - For `hear_check`: specifically prioritize when a `speakable` chunk has `compLag(cid)` or is due on `"c"`!
     - For `assemble` / `pivot`: prioritize for `Active (settled)` → `Familiar` production chunks.
     - For `state_reply` / `fact_check` / `stance_react` / `answer_and_steer`: prioritize once target chunks are settled/`Familiar`/`Solid` and cue chunks are known!
   - **`micro_exchange` scheduling:**
     - In `lessonFinale` (or periodic feed slot when target chunks of a lesson are settled/familiar and a `micro_exchange` for that lesson hasn't been completed yet, or in review rotation), offer `{"type": "micro_exchange", "micro_exchange": mx, "lesson_id": cur.id, "reason": "Micro-exchange"}`! Ensure every `required_chunks` is `known("p")` and `cue_chunks` is `known("c")`.
   - Never violate the core invariant: **no activity in the feed may ever drill an unintroduced chunk** (`pacing_sim` & `habla_cli` enforce `violations == 0`!).
5. **Dual Attribution & Targeted Repair (`LocalAPI.swift`):**
   - Update `exactGrade`: for coupled items (`Py.truthy(item["coupled"])` or `item["stimulus_check"] != nil`), populate `coupled: true`, `addressed_stimulus: ["pass": true, "choice": expected, "p": 1.0, "expected": expected]`, `comp_verdict: "green"`, `prod_verdict: "green"`, `comp_chunks`, `comp_codes`.
   - Update `localGrade`: handle `hear_check` (`kind == "comp_q"`, already handled by the non-prod branch!) and coupled items (compute `comp_verdict` & `prod_verdict`, setting `coupled: true`, `comp_chunks`, `comp_codes`).
   - Update `grade(_ body:)` & `commitGrade(...)`:
     - Pass `used_replay` (`Bool`, default `false`) and `hinted` (`Int`, default `0`) from request body.
     - For coupled items:
       - If `comp_verdict == "green"` and `!usedReplay` and `hinted == 0`: apply FSRS `"c"` review + `creditChunks(compChunks, "c", ...)` + retune `budget_c`! Do this EVEN IF `prod_verdict == "red"` (they understood the cue!).
       - If `comp_verdict == "green"` and `prod_verdict != "red"`: apply FSRS `"p"` review + `creditChunks(credited, "p", ...)` + retune `budget_p`!
   - Update `missed(...)` / `/api/srs/penalty`:
     - Accept optional `"reason": String` (e.g. `"comprehension_mismatch"`).
     - When `reason == "comprehension_mismatch"` on a coupled item: penalize `comp_chunks` (preferring `mismatch_chunks` if present, else `cue_chunks`) on trace `"c"`, do NOT penalize `"p"`, and return a comprehension repair (`hear_check` for one of those chunks if available, else `Pacing.repair(..., trace: "c", ...)`).
     - Otherwise, normal production penalty + 1-rung-down repair.
   - Update `roleplayStart`: forward optional `initial_blackboard` and `micro_exchange` / `micro_exchange_id` to `/v1/roleplay/start`, and mark `stage: "mx:<id>"` done on completion (just like `mission:<id>`).
6. **Preview (`Preview.swift`):**
   - Add all 8 new kinds (`hear_check`, `assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, `micro_exchange`) to `Preview.kinds` and `Preview.sample(_:_:)`.

## Non-Goals / Constraints
- Do NOT edit `HablaApp/Habla/Engine.swift`, `HablaApp/Habla/Views/FeedViews.swift`, `HablaApp/Habla/Audio.swift`, `HablaApp/Habla/API.swift`, `app/server.py`, or `app/content/cafe.json`.
- Do NOT run `git commit` or `git push`.

## Verification
1. Compile & run `pacing_sim` for 10 days on `cafe`:
   `swiftc -swift-version 5 -O -module-cache-path /tmp/swift-mod-cache -o /tmp/habla-pacing-sim HablaApp/Habla/Local/*.swift HablaApp/tools/pacing_sim/main.swift && /tmp/habla-pacing-sim HablaApp/Habla/Resources/Content cafe 10 40 0.7`
   Confirm:
   - **0 violations**
   - Solo `translate` drops dramatically as chunks settle, while `hear_check`, `assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, and `micro_exchange` appear in the feed!
   - Independent `"c"` tiers advance on `prod_and_comp` chunks!
2. Compile & run `habla_cli` on `cafe`:
   `swiftc -swift-version 5 -O -module-cache-path /tmp/swift-mod-cache -o /tmp/habla-cli HablaApp/Habla/Local/*.swift HablaApp/tools/habla_cli/main.swift && /tmp/habla-cli HablaApp/Habla/Resources/Content cafe --activities 100 --quiet`
   Confirm exit code 0 (zero unintroduced-chunk audit failures!).
