# Habla — Mac and iPhone app

A SwiftUI app (one target, macOS 14+ and iOS 17+) in the Papel design, with the Tinta 3D v2
characters. Everything about the learner runs on the device: speech recognition, the voice,
scheduling (FSRS-6 and the feed) and progress. Only the two calls that need the OpenRouter key
go to the cloud: grading a drill answer (Jev judge) and routing a conversation turn.

```
Engine ── API.get/post("/api/…") ──▶ LocalAPI (Habla/Local)       FSRS, pacing, lessons, SQLite, clips
                                       ├─▶ ASRHub (Habla/Device)   Qwen3-ASR 0.6B (default) · LFM3-Omni 2B
                                       │                           with their likelihood steering, on device
                                       └─▶ CloudClient ──HTTPS──▶  habla-api on Cloud Run (../cloud)
```

The paths and payloads are the ones the Python server (`../app/server.py`) used, so the views
did not change. The Python server still runs the web client for development.

## Run

Open `Habla.xcodeproj` and run the `Habla` scheme on **My Mac** or an iPhone. On first launch
the app downloads the chosen speech model from Hugging Face into Application Support (Qwen3-ASR
≈ 1 GB; LFM3-Omni ≈ 2.7 GB when you switch to it in Settings → Speech recognition). A banner
shows the progress.

Signing uses the personal team (`5RW48P3699`): an app installed this way stops opening after
seven days; run it from Xcode again to renew it.

## What gets practised (pacing)

`Habla/Local/Pacing.swift` plans the feed. FSRS still decides when a phrase is due; pacing decides
what it is practised with.

- **Chunks.** Every teachable unit is a chunk with its own intro card: a fixed phrase ("por favor"),
  a frame with a slot ("Quisiera ___") or a slot filler ("un café con leche"). Each has a
  complexity of 1–5 in the content.
- **Tiers**, kept per skill (speaking and listening) in the `chunk_stats` table:
  Untouched → Active (intro card seen) → Familiar (3 unaided successes over 2 days) → Solid
  (memory stable ~10 days, used in a sentence) → Automatic (~30 days, quick, used in a conversation).
  A miss drops a chunk one tier. A chunk costs its complexity × 1.0 / 0.6 / 0.3 / 0.1 by tier.
- **Load and budget.** An activity's load is (the sum of its chunks' costs + 0.5 per extra chunk)
  × a task factor (listen 0.6, translate 1.0, reply 1.2, conversation 1.4). Each activity is the
  line closest to the budget from below, so sentences grow as their parts are mastered. An
  Untouched chunk is never drilled, and a new chunk's first drills are on its own (two for a
  phrase to say, one for a phrase only heard). After a miss the missed phrase comes straight
  back alone.
- **Introduced first.** With "New phrases first" on (the default) nothing is practised before the
  learner has been shown it. A phrase to say gets a card to see, hear and say; a phrase only ever
  heard gets a card to see and hear ("New phrase · to recognise", `listen_only` on the activity),
  then its first listening entry. A chunk becomes known only when the app reports its card seen
  (`/api/intro/seen`), with one exception: a phrase the learner comes out with unprompted in an
  answer is credited and counts as known, so it gets no card. Conversations (the listening
  conversation, scripted and open role-plays) may carry language the learner has not met; hearing
  it there is not its introduction, and it still gets its card before any drill uses it.
  `tools/habla_cli/run.sh cafe` plays a session without the microphone (typed or scripted
  answers; `--play` to answer yourself) and fails if any practice question used a phrase that
  had not been introduced.
- **Tuning.** The budget (one per skill, in settings as `budget_p` / `budget_c`) rises a little on
  each success and falls further on a miss, which settles the success rate at the Challenge
  setting (Gentle 90%, Steady 82%, Stretch 75%). "New material" caps how many chunks are being
  learned at once (4 / 6 / 8); a new intro card appears when one settles.
- **Conversations** are offered once, at every turn all conversations have, the learner can
  follow a line and answer with phrases they know, within 1.5× the budget (help is a tap away). The phone sends each chunk's cost with `/v1/roleplay/start`; the cloud then
  prefers lines that fit, suggests the easiest answer, and skips the out-of-stock turn if it does
  not fit. The phone also sends which phrases the learner has never met (`untouched`) and never
  been taught to say (`unsaid`). The character keeps to lines without the first whenever it has
  one, and an optional question (size, milk, for here or to go) is only asked when the learner
  can follow it and answer it. The goals shown are what the remaining questions ask for, and the
  conversation ends when they are all met, on the character's reply if that is a closing line
  (`TutorSession._plan_goals` in `../app/server.py`). A phrase that still comes up unintroduced
  is explained on the spot; it is queued for an intro card only if it is short
  (`Pacing.metInConversationWords`, at most two from one line), never a whole sentence. "Give up · practise first" leaves a conversation at any point without a penalty
  (`/api/roleplay/abandon`): the answer it wanted, the phrases the learner got stuck on and the
  cheapest answers to the turns still ahead are queued (new ones for intro cards, weak ones as
  repair drills), and the conversation is not offered again until they have had their practice.

The content has to list every word of a drill under some chunk. `../scene_gen/recut_chunks.py`
re-cuts the scene files into that shape (slot fillers as chunks, generated one-chunk drills,
listening lines from the conversations) and `--check` fails if anything is uncovered.

`tools/pacing_sim/` is a simulated learner for tuning the constants: it drives `LocalAPI` through
days of practice, prints intros, tiers, budgets and when conversations unlock, and counts any
drill that uses a chunk before its intro (there must be none). `tools/pacing_sim/run.sh cafe 10 60 0.6`.

## Cloud service

`../cloud/main.py`, deployed with `../cloud/deploy.sh` to Cloud Run service `habla-api` in
project `parlonto-prod` (us-central1). It is stateless: a conversation travels as a signed token.
Calls need `Authorization: Bearer <app key>`; the key is in Secret Manager (`habla-app-key`) and
in `Habla/Device/CloudSecrets.swift`. The contract is in `Habla/Local/Contracts.swift`.

## Layout

| Path | What it is |
| --- | --- |
| `Habla/Engine.swift` | The feed: a port of `app/static/app.js` (new phrase, recall, listen, reply, role-play). |
| `Habla/API.swift` | Entry point the views call, and loose JSON. |
| `Habla/Local/` | On-device port of the server: scenes, FSRS-6, SQLite store, clips, bundled voice lookup; and the pacing that plans the feed. |
| `Habla/Device/` | Speech-model switch and download (`ASRHub`), cloud client, wiring (`Backend`). |
| `Packages/QwenASR`, `Packages/LFMASR` | MLX Swift ports of `app/asr_qwen.py` and `app/asr_lfm.py`. |
| `Habla/Resources/Voice/` | Every Spanish line the app speaks, pre-rendered with Pocket TTS (voice "lola"). |
| `Habla/Resources/Content/` | The scene content (`cafe.json`, `restaurant.json`). |
| `Habla/Audio.swift` | Microphone capture to 16 kHz WAV, speech onset, playback of the voice. |
| `Habla/Stage.swift` | The character plate: one web view running `Resources/Stage/stage.html`. |
| `Habla/Theme.swift` | Papel colours, Fraunces and IBM Plex Mono, stamp, paper grain. |
| `Habla/Views/` | Phone and open-book layouts, feed entries, scenes, almanac, settings. |
| `tools/build_stage.py` | Regenerates `stage.html` from `mockups/papel-characters/tinta3d-v2`. |

The stage's three.js is bundled as `.jsres` files so Xcode copies them as resources; the web view
serves them as `.js`. After changing scene content, run `../scene_gen/recut_chunks.py`, re-render
the voice lines (`../scene_gen/render_voice.py`; lines without a recording fall back to the system
voice) and redeploy the cloud service, which grades from the same content files.

## Debug aids (Debug builds only)

- `HABLA_AUTO=right|wrong` answers every turn without the microphone. It writes real reviews to
  the device's progress database.
- `HABLA_TALK=1` starts in a conversation.
- `HABLA_TEST=comprehension,listen` starts in a test lesson of those question types (the keys in
  `Habla/Local/Preview.swift`); `HABLA_CHOOSE=1` takes that choice on every card that waits for one.
- `HABLA_SHOTS=/path/prefix:5,10` (Mac) writes window snapshots at those seconds; `HABLA_SIZE=400x860`
  sizes the window first (under 900 wide is the phone layout).
- `tools/stage_preview.py` serves the character stage to a browser: `?duo=marta,carmen&demo=1` shows
  two characters in one scene taking turns to talk.
