# Task: SwiftUI Engine & Papel Views for 5-Lesson Roadmap, On-Rails Mini-Roleplays, Comprehension Conversations & Mission Cards

## Goal
Implement the SwiftUI app engine and UI in `HablaApp/Habla/` for the newly built on-device lesson system:
1. **Lesson Roadmap & Switching** (on `HomePage`, `Sidebar`, and `FeedPage` header) for scenes with `lessons` (currently `cafe`), while preserving the existing UI seamlessly for scenes without `lessons` (like `restaurant`).
2. **On-Rails Mini-Roleplays** (`type == "mini_roleplay"` in `/api/feed`): interactive multi-turn scripted exchange with Marta on stage, turn progress (`Turn 1 of 3`), goal checklist tags, English turn prompt, 2-step hints + audio replay, spoken Spanish grading via `/api/grade`, closing line, and `/api/stage/done` (`stage: "rail:<id>"`).
3. **Conversations with Comprehension Questions** (`type == "comprehension"` in `/api/feed`): two-phase experience—first listen to a multi-turn Spanish conversation between Marta and a customer (with speaker indicators, optional "Show transcript" toggle, and replay), then answer 2–3 spoken English comprehension questions graded via `/api/grade` (with "Replay line" on the evidence line and hints), marking `/api/stage/done` (`stage: "conv:<id>"`).
4. **Mission-Aware Open Roleplay & Lesson Completion**: show mission title/brief/goal hints on `OfferView` and `RoleView`, pass `mission` into `/api/roleplay/start`, and show a clean Papel `LessonDoneView` when a lesson completes (`Next lesson →` / `Continue`).

## Relevant Files
- `HablaApp/Habla/Engine.swift` — Feed runner, card models, activity runners (`runFeed`, `runIntro`, `runDrill`, `runOffer`, `runRoleplay`, new `runMiniRoleplay`, `runComprehension`).
- `HablaApp/Habla/Views/FeedViews.swift` — Feed card views (`FeedPage`, `OfferView`, `RoleView`, plus new `MiniRoleplayView`, `ComprehensionView`, `LessonDoneView`).
- `HablaApp/Habla/Views/Pages.swift` — `HomePage` (add compact lesson roadmap for scenes with lessons), `AlmanacPage`, `SettingsPage`.
- `HablaApp/Habla/Views/Layouts.swift` — `PhoneLayout`, `SpreadLayout`, `Sidebar` (show active lesson progress / clickable lesson list under the active scene).
- Read (do NOT modify) `HablaApp/Habla/Local/LocalAPI.swift`, `HablaApp/Habla/Local/Pacing.swift`, `HablaApp/Habla/Theme.swift`, `HablaApp/Habla/API.swift` to verify exact JSON keys and Papel styling helpers.

## Exact Payloads Produced by `LocalAPI` (Already Implemented)

### `/api/scenes`
Each scene object now includes:
- `"lessons"`: array of lesson summary dicts (`[]` for `restaurant`):
  `{"id": "cafe:l1", "number": 1, "title": "...", "summary": "...", "status": "completed"|"current"|"locked", "chunks_known": Int, "chunks_settled": Int, "chunks_total": Int, "comprehension_done": Bool, "capstone_done": Bool, "capstone": {...}}`
- `"active_lesson"`: `{"id": "cafe:l1", "number": 1, "title": "...", "summary": "...", "total_lessons": 5, "chunks_settled": Int, "chunks_total": Int, "all_done": Bool}` (or `null` when scene has no lessons).

### `/api/feed?scene=cafe&n=6&batch=0&exclude=...&lesson=<optional>`
Top-level keys include:
- `"activities"`: array of activity dicts. In addition to `intro`, `translate`, `listen`, `reply`, `roleplay`, new types are:
  1. `"type": "comprehension"`:
     - `"conversation"`: `{"id", "lesson_id", "title", "setting", "lines": [{"speaker", "role", "text_es", "english_gloss", "chunk_ids"}], "questions": [{"id", "prompt_en", "answer_en", "accepted_en", "chunk_ids", "meaning_codes", "evidence_line"}]}`
     - `"lesson_id"`: String
     - `"reason"`: String
  2. `"type": "mini_roleplay"`:
     - `"mini_roleplay"`: `{"id", "lesson_id", "title", "brief", "goal_summary": [String], "turns": [{"id", "turn_id", "npc_es", "npc_en", "npc_chunks", "prompt_en", "target_es", "accepted_es", "chunk_ids", "meaning_codes", "hint_en"}], "closing_es", "closing_en"}`
     - `"lesson_id"`: String
     - `"is_capstone"`: Bool
     - `"reason"`: String
  3. `"type": "roleplay"`:
     - `"mode"`: `"full"` | `"mini"`
     - `"lesson_id"`?: String
     - `"is_capstone"`?: Bool
     - `"mission"`?: `{"id", "lesson_id", "title", "brief", "goal_hints": [String], "complication", "focus_slots": [String]}`
- `"active_lesson"`?: same dict as above
- `"lessons"`?: same roadmap array as above

### `/api/lesson?scene=cafe&lesson=<optional>`
Also returns `"lessons"`, `"active_lesson"`, `"missions"`.

### `/api/stage/done`
- `{"scene": sceneKey, "stage": "conv:<conv_id>"}` marks a comprehension conversation completed.
- `{"scene": sceneKey, "stage": "rail:<rail_id>"}` marks a mini-roleplay completed (and `LocalAPI` automatically marks `"lesson:<lesson_id>"` done once all scripts of that lesson are finished!).
- Completing a roleplay started with `"mission"` automatically marks `"mission:<mission_id>"` and `"lesson:<lesson_id>"` done inside `LocalAPI.roleplayStep` (and `/api/stage/done` with `"mission:<id>"` also works).

## Design & UX Requirements (Match Papel Aesthetic Strictly!)

Keep everything consistent with `Theme.swift` (`Papel.paper`, `Papel.ink`, `Papel.verm`, `Papel.teal`, `Papel.mute`, `Papel.faint`, `Papel.hairline`, `.font(.serif(...))`, `.font(.mono(...))`, `MonoLabel`, `Rule()`, `TextLink`, `StampMark`, `FlowRow`, `Dock`).

### 1. Models & State in `Engine.swift`
- Add `LessonInfo: Identifiable` struct (`id`, `number`, `title`, `summary`, `status`, `chunksKnown`, `chunksSettled`, `chunksTotal`, `comprehensionDone`, `capstoneDone`).
- Add `ActiveLesson` struct (`id`, `number`, `title`, `summary`, `totalLessons`, `chunksSettled`, `chunksTotal`, `allDone`).
- Extend `SceneInfo` with `lessons: [LessonInfo]` and `activeLesson: ActiveLesson?`.
- Add `@Observable` state on `Engine`:
  - `var selectedLessonId: String? = nil` (when the user explicitly picks a lesson; cleared when advancing to next lesson or switching scenes; passed as `"lesson": selectedLessonId` to `/api/feed` and `/api/lesson` when non-nil!).
  - `var lessons: [LessonInfo] = []`
  - `var activeLesson: ActiveLesson? = nil`
  - Computed `var lessonBadge: String` (e.g. `"Lesson 2/5"` or `"Review"` when `allDone`, or `""` for scenes without lessons).
- Update `Activity` to also store:
  - `let miniRoleplay: JSON`
  - `let conversation: JSON`
  - `let mission: JSON`
  - `let lessonId: String?`
  - `let isCapstone: Bool`
- Add new `Card` cases:
  - `case offer(OfferCard)` (replaces plain `.offer` — carries `kindLabel`, `title`, `brief`, `goals: [String]`, `primaryLabel`, `secondaryLabel` so it works cleanly for standard roleplays, mission roleplays, mini-roleplays, AND comprehension conversations!)
  - `case miniRoleplay(MiniRoleplayCard)`
  - `case comprehension(ComprehensionCard)`
  - `case lessonDone(LessonDoneCard)`
- Update `showsDock`: return `true` for `.intro`, `.drill`, `.role`, `.miniRoleplay`, and `.comprehension(let c)` when `c.phase == .question`!
- Add `func enter(_ key: String, lesson: String? = nil)` so clicking a specific lesson enters the scene focused on that lesson!
- Add `func selectLesson(_ lessonId: String?)` to switch lessons cleanly from the feed/sidebar.
- Add `func toggleTranscript()` for `ComprehensionCard` (`showTranscript.toggle()`).
- Add `func miniRoleplayHintTapped()` (or reuse `hintTapped()` across `.drill`, `.miniRoleplay`, and `.comprehension` cleanly!).
- Add `func replayDialogueTapped()` to replay the full comprehension conversation in listening phase, and `replayTapped()` in question phase replays the question's `evidence_line`!

### 2. `runMiniRoleplay(_ act: Activity)` in `Engine.swift`
1. Show `.offer(OfferCard(kindLabel: "Mini role-play", title: title, brief: brief, goals: goalSummary, primaryLabel: "Start", secondaryLabel: "Not now"))` with `showStage(true)`. If learner chooses `2` ("Not now"), return cleanly so the feed continues.
2. Loop over `turns` (`0..<turns.count`):
   - Build `MiniRoleplayCard` with `title`, `turnIndex`, `turnTotal`, `goals: [Goal]` (marking earlier turns done), `npcEs`, `npcEn`, `showNpcText` (false initially, revealed when hint 1 tapped or after answer), `promptEn`, `hints` (e.g., `[hintEn + initials(targetEs), targetEs]` or `[npcEs, hintEn, targetEs]`), `stamp: nil`, `said: ""`, `answer: nil`.
   - `showStage(true)`, `stage.set("idle")`, `hintLevel = 0`, `caption = ""`.
   - Play `npc_es` aloud (`await say(npcEs)`).
   - `stage.set("listen")`, capture learner Spanish (`lang: "es"`, `context: ["scene": sceneKey, "item_id": turnId]`, `replay: { await say(npcEs, rate: 0.85) }`, `expect: targetEs`, `accept: acceptedSet`).
   - Grade via `POST /api/grade` (`scene`, `item: turnId`, `transcript`, `onset_ms`, `quiet: hinted == 1`, `commit_srs: hinted < 2`, `task: "reply"`).
   - Handle verdicts:
     - `green`: `stage.set("right")`, `stamp = .right`, show `targetEs`, pause `1.0s`, advance to next turn!
     - `yellow`: `stage.set("idle")`, `stamp = .almost`, show `targetEs`, speak model (`await say(targetEs, rate: 0.9, lips: false)`), pause `1.2s`, advance to next turn!
     - `red`: `stage.set("missed")`, show `targetEs` + `"Try again"`, play model at `0.85x`, pause `1.4s`. Allow retrying the same turn up to 2 times (and provide a `"Skip turn"` or auto-advance after 2 failed retries so a learner can never get permanently trapped!). On confirmed red miss (`hinted < 2` and not `no_speech`/`error`), call `/api/srs/penalty` cleanly.
   - Allow leaving early via `"Leave"` / `"Practise first"` button if needed (simply returns to feed without marking rail done).
3. After the last turn:
   - Play `closing_es` aloud (`await say(closingEs)`), show closing line briefly, pause `0.6s`.
   - Capture whether `lessonId` was already completed BEFORE marking done; then call `POST /api/stage/done` with `["scene": sceneKey, "stage": "rail:\(railId)"]`, then `try await refreshLesson()`.
   - Check if `lessonId` is now completed in `lessons`!
   - If the lesson just completed: show `.lessonDone(LessonDoneCard(...))` with `"Next lesson →"` (choice 1: clears `selectedLessonId`, `queue = []`, `batch = 0` so feed smoothly starts the next lesson!) and `"Keep practising"` (choice 2).
   - Otherwise show `.roleDone(title: "Nicely done", phrases: [])` with `"Continue"` (choice 1) and `"Again"` (choice 2: replays the mini-roleplay!).

### 3. `runComprehension(_ act: Activity)` in `Engine.swift`
1. Show `.offer(OfferCard(kindLabel: "Listening conversation", title: title, brief: setting, goals: ["Listen to the exchange", "Answer \(questions.count) quick questions"], primaryLabel: "Listen", secondaryLabel: "Not now"))` with `showStage(false)`. If learner chooses `2`, return cleanly.
2. **Listening Phase** (`phase = .listening`):
   - Populate `ComprehensionCard` with `title`, `setting`, `lines: [DialogueLine]` (`speaker`, `role`, `textEs`, `englishGloss`), `activeLineIndex: Int?`, `showTranscript: false`, `playbackDone: false`.
   - Play each line in order: set `activeLineIndex = i`, update `card`, `await say(line.textEs, rate: role == "npc" ? 1.0 : 0.96, lips: false)`, short `0.35s` pause between speakers.
   - Once all lines finish, set `activeLineIndex = nil`, `playbackDone = true`, update `card`.
   - Wait for learner choice:
     - Choice `1`: `"Answer questions →"` → proceed to Question Phase.
     - Choice `2`: `"Listen again"` → loop playback again!
   - Learner can also toggle `"Show transcript"` at any time (`engine.toggleTranscript()`) without breaking `wait()`.
3. **Question Phase** (`phase = .question`):
   - For each question `(qi, q)` in `questions`:
     - Update `ComprehensionCard` with `questionIndex: qi`, `questionTotal: questions.count`, `questionPrompt: q.promptEn`, `evidenceLine: q.evidenceLine`, `hints: [evidenceLineTextEs, q.answerEn]`, `stamp: nil`, `said: ""`, `answer: nil`, `evidenceGloss: nil`.
     - `hintLevel = 0`, `liveText = ""`.
     - Capture spoken English (`lang: "en"`, `context: ["scene": sceneKey, "item_id": qId]`, `replay: { await say(evidenceTextEs, rate: 0.85, lips: false) }`, `expect: answerEn`, `accept: acceptedSet`).
     - Grade via `POST /api/grade` (`scene`, `item: qId`, `transcript`, `onset_ms`, `quiet: hinted == 1`, `commit_srs: hinted < 2`, `task: "listen"`).
     - Show feedback:
       - `green` / `yellow`: `stamp = .right`, show `answerEn` + `evidenceLineTextEs` + `evidenceGloss`, pause `1.5s`, next question!
       - `red`: `stamp = .missed`, show `answerEn` + `evidenceLineTextEs`, replay `evidenceTextEs` at `0.85x`, pause `1.6s`. Allow 1 retry on miss (or advance after 1 retry so it stays brisk!).
4. After final question:
   - Call `POST /api/stage/done` with `["scene": sceneKey, "stage": "conv:\(convId)"]` and `try await refreshLesson()`.
   - Show a brief done summary inside `ComprehensionCard` (`phase = .done`, score `correctCount / total`, `"Continue →"`) and wait for tap before continuing the feed.

### 4. Mission-Aware `runRoleplay` (`Engine.swift` & `FeedViews.swift`)
- Update `runOffer(_ act: Activity)` to pass `act.mission` into `OfferCard` (`title`, `brief`, `goal_hints`) and into `runRoleplay(mode: act.mode, mission: act.mission, lessonId: act.lessonId)`.
- In `roleplayOnce(mode:mission:lessonId:)`:
  - Include `"mission": mission.raw` in `/api/roleplay/start` body when `mission.exists`.
  - Store `missionTitle` and `missionBrief` on `RoleCard` and display them compactly at the top of `RoleView` when non-empty!
  - If finishing the roleplay completes `lessonId` (e.g. Lesson 5), show `.lessonDone(...)` (or `"Unit complete!"` when `allDone`) cleanly!

### 5. Views (`FeedViews.swift`, `Pages.swift`, `Layouts.swift`)
- `FeedViews.swift`:
  - Update `FeedPage` header to include `engine.lessonBadge` when non-empty (e.g. `Café · Lesson 1/5`).
  - Update `FeedPage` `switch engine.card` for `.offer(let o)`, `.miniRoleplay(let m)`, `.comprehension(let c)`, `.lessonDone(let d)`.
  - Extend the `"Hint"` / `"Show answer"` bar above `Dock` to work for `.drill`, `.miniRoleplay`, and `.comprehension` (in `.question` phase)!
  - Implement `OfferView(offer:)`, `MiniRoleplayView(mini:wide:)`, `ComprehensionView(comp:)`, and `LessonDoneView(done:)`.
- `Pages.swift`:
  - On `HomePage`: when `!scene.lessons.isEmpty`, render a clean Papel list of the scene's lessons under the scene header (number in italic vermilion serif, lesson title, chunk progress or `✓` checkmark in teal for completed, vermilion dot for current, muted/faint for locked). Tapping any non-locked lesson calls `engine.enter(scene.key, lesson: lesson.id)`; tapping the scene header / `"Continue →"` calls `engine.enter(scene.key)` (opens active lesson). Keep scenes with empty `lessons` (like `restaurant`) rendering their existing `scene.goals`!
- `Layouts.swift`:
  - In `Sidebar`: below the active scene row, if `!engine.lessons.isEmpty`, show a compact indented lesson list (`1 Greeting… ✓`, `2 Customizing…`) so Mac/iPad users can see where they are in the unit and jump to any unlocked lesson!

## Non-Goals / Constraints
- Do NOT modify Python files, `app/content/*.json`, or `HablaApp/Habla/Local/*.swift` (those are already complete and verified).
- Do NOT break iOS 17 / macOS 14 compatibility (single SwiftUI multiplatform target; avoid macOS-only or iOS-only APIs without `#if os(...)`).
- Do NOT run `git commit` or `git push`.

## Verification
- Build the macOS target cleanly using `xcodebuild`:
  `xcodebuild -project HablaApp/Habla.xcodeproj -scheme Habla -destination 'platform=macOS' -derivedDataPath /tmp/habla-build-check build CODE_SIGNING_ALLOWED=NO`
  (Check the exact scheme name if needed, and confirm exit code 0 with 0 compile errors!).
- Also verify `HablaApp/tools/pacing_sim/run.sh` still passes (since it compiles `Local/`).
