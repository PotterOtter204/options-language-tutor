# Task 5: SwiftUI Engine & Papel Pocket State Card UI

## Goal
Wire all new TAP question types (`hear_check`, `assemble`, `pivot`, `state_reply`, `fact_check`, `stance_react`, `answer_and_steer`, `micro_exchange`, plus `state_card` on `mission`) into `HablaApp/Habla/Engine.swift`, `HablaApp/Habla/Views/FeedViews.swift`, `HablaApp/Habla/Audio.swift`, and `HablaApp/Habla/API.swift` using Habla's Papel editorial aesthetic.

## Shared Contract
Read `.claude-tasks/CONTRACT.md` FIRST and follow Sections 1, 2, 3, 4, and 5 strictly.

## Relevant Files
- `.claude-tasks/CONTRACT.md` — exact JSON shapes for `state_card`, `tap_items`, `micro_exchanges`, `/api/grade`, `/api/roleplay/start`
- `HablaApp/Habla/Engine.swift` — activity models (`Activity`, `DrillCard`, `RoleCard`, `StateCard`, `StateTag`), feed dispatch (`runActivity` / `runDrill` / `runPivot` / `runRoleplay` / `runOffer`), passing `used_replay` + `hinted` to `/api/grade`, passing `reason` to `/api/srs/penalty`, and passing optional `voice` override to `say(...)`
- `HablaApp/Habla/Views/FeedViews.swift` — Papel-styled `StateCardView` (`Facts` / `Stances` / `Agenda` tags, highlighting `changed_slots` on `pivot` Beat 2), updated `RecallView` / `CharacterDrillView` / `RoleView` / `OfferView` to show `StateCardView` cleanly without printing `prompt_en` on Rung 2 coupled tasks!
- `HablaApp/Habla/Audio.swift` — add optional `voice: String? = nil` parameter to `Speaker.speak(_:rate:lips:voice:)` forwarding to `API.voice(text, voice: voice)`
- `HablaApp/Habla/API.swift` — add optional `voice: String? = nil` parameter to `API.voice(_:voice:)` (calling `backend.voice(text, voice: voice)` or `VoiceBank`)
- `HablaApp/Habla/Theme.swift` — read for Papel colors (`Papel.ink`, `Papel.verm`, `Papel.teal`, `Papel.mute`, `Papel.faint`, `Papel.hairline`, `Papel.paper`), fonts (`.serif`, `.mono`), `MonoLabel`, `Rule`, `StampMark` (do NOT edit `Theme.swift`).

## Requirements
1. **Domain-General `StateCard` Model & Papel `StateCardView`:**
   - Define `StateTag: Identifiable, Equatable` (`slot`, `label`, `icon`, `changed: Bool`) and `StateCard: Equatable` (`title`, `facts`, `stances`, `agenda`, `changedSlots: Set<String>`) parsed from JSON `state_card` (handling missing/empty buckets cleanly).
   - Create `StateCardView(stateCard: StateCard, compact: Bool = false)` in `FeedViews.swift` styled in Habla's Papel editorial look (using `FlowRow`, hairline borders, `MonoLabel` micro-headers only when multiple buckets are present, e.g., `YOUR PLAN` / `STANCE` / `ALSO`, and vermilion border/accent on tags in `changedSlots` for `pivot` Beat 2!).
   - Keep it crisp and scannable on both iPhone (`wide == false`) and Mac (`wide == true`) layouts!
2. **Activity Types in `Engine.swift` & `FeedViews.swift`:**
   - **`hear_check`:**
     - Character appears on stage (`onStage = true`).
     - Plays `item["text_es"]` aloud (using `item["voice"].string` if present, e.g. `"Puck"`!).
     - Shows `item["question_en"]` as the prompt (`EntryLabel` / header: `"Listen · in English"`), records in `"en"`, grades via `/api/grade` with `task: "hear_check"`.
     - Hints: `[text_es, english_gloss]`. On reveal/feedback, shows the English answer + Spanish line (`caption` / `gloss`).
   - **`assemble`:**
     - No stage character needed (`onStage = false`, like `translate`).
     - Displays `StateCardView` instead of a verbatim English translation sentence (falls back to `prompt_en` only if `state_card` is empty).
     - Header: `"Assemble · in Spanish"`. Records in `"es"`, grades with `task: "assemble"`.
   - **`pivot` (2-beat flow):**
     - Add `runPivot(_ act: Activity) async throws -> Bool` (or handle cleanly inside `runDrill`):
       - **Beat 1:** Shows Beat 1's `StateCardView` (header `"Say · 1 of 2"`), captures `"es"`, grades `item["id"]` with `task: "pivot"`. If Beat 1 misses, handle penalty/repair and return `true` (skip Beat 2).
       - **Beat 2:** Brief pause (~0.6s), updates `StateCardView` to `step2["state_card"]` with `changed_slots` highlighted in vermilion (header `"Switch · 2 of 2"`), captures `"es"`, grades `step2["id"]` with `task: "pivot"`.
       - Both beats update FSRS/Pacing independently!
   - **Coupled Rung 2 (`state_reply`, `fact_check`, `stance_react`, `answer_and_steer`):**
     - Character appears on stage (`onStage = true`).
     - Shows `StateCardView` — **NEVER prints `item["prompt_en"]` before answering!** (Only shows `item["hint_en"]` + `initials(target)` on Hint Level 1, and `target_es` on Hint Level 2.)
     - Header labels (clean & concise):
       - `state_reply`: `"Reply · in Spanish"`
       - `fact_check`: `"Check · in Spanish"`
       - `stance_react`: `"React · in Spanish"`
       - `answer_and_steer`: `"Reply & ask · in Spanish"`
     - Plays `item["cue_es"]` aloud with character lip-sync (`say(cueEs)`).
     - Track `var usedReplay = false` during `capture(...)` (set `true` inside the `replay` closure when the learner taps Replay!).
     - Send `"used_replay": usedReplay` and `"hinted": hinted` in the `/api/grade` body.
     - **2×2 Feedback UI:**
       - If `verdict == "green"`: Stamp `.right`, show `target_es` + subtle muted `cue_es` / `cue_en` confirmation.
       - If `reason == "comprehension_mismatch"`: Stamp `.missed`, show `title = "Check what \(cast.name) asked"`, reveal `cue_es` + `cue_en` (the line they misunderstood!) AND `target_es`, replay `cue_es` at `0.85` rate! Pass `"reason": "comprehension_mismatch"` in `/api/srs/penalty`!
       - If `verdict == "yellow"` or production miss (`reason == "meaning" | "number"`): show production feedback as usual (and if `comp_verdict == "green"`, optionally show a subtle `"Understood ✓"` note or standard `"Almost"` / `"Missed"` with `target_es` audio recast).
   - **`micro_exchange`:**
     - Treat as `isScene = true` (like `roleplay` / `mini_roleplay`).
     - Show `OfferCard` (`kindLabel: "Micro-exchange"`, `title`, `brief`, plus `StateCardView`!).
     - When started, call `runRoleplay(mode: "mini", ...)` passing `micro_exchange` (including `initial_blackboard`, `focus_slots`, `complication`, `state_card`) to `/api/roleplay/start`, and display `StateCardView` at the top of `RoleView` alongside `GoalTags`!
     - On finish, mark stage done via `/api/stage/done` (`stage: "mx:<id>"`).
   - **`mission` (`roleplay`):**
     - If `mission["state_card"]` exists, render `StateCardView` in `OfferView` and `RoleView` too so Rung 2 → Rung 3 → Rung 4 share one unified UI!
3. **Voice Override (`Audio.swift` & `API.swift`):**
   - Check `API.swift` and `Audio.swift` for how `API.voice(text)` is called. Add an optional `voice: String? = nil` parameter (`API.voice(_ text: String, voice: String? = nil) -> Data?` and `Speaker.speak(_ text: String, rate: Float = 1, lips: ... = nil, voice: String? = nil)`).
   - Note: `LocalBackend.voice(_:)` in `Contracts.swift` is updated by Task 4; to guarantee zero compilation breakage whether `LocalAPI` exposes `voice(_:)` or `voice(_:voice:)`, check `LocalAPI.swift`'s `voices` property (`backend.voices.voice(text, voice: voice ?? VoiceBank.defaultVoice)` — `voices` is a `let` property on `LocalAPI`!). That way `API.swift` works cleanly with `VoiceBank.voice(_:voice:)` from Task 3!

## Non-Goals / Constraints
- Do NOT edit any files in `HablaApp/Habla/Local/`, `app/`, `cloud/`, or `scene_gen/`.
- Do NOT run `git commit` or `git push`.

## Verification
- Verify Swift compilation of `HablaApp` UI + Engine + Local sources! You can check syntax/type-checking via `swiftc -typecheck` (or `xcodebuild -project HablaApp/Habla.xcodeproj -scheme Habla -destination 'platform=macOS' -derivedDataPath /tmp/habla-dd build CODE_SIGNING_ALLOWED=NO` if packages are resolved, or `swiftc` with `-module-cache-path /tmp/swift-mod-cache` on the Swift files excluding MLX packages). Report exact compiler results and zero errors in all modified files.
