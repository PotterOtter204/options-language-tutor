// The web app is a port of the SwiftUI app in ../../HablaApp/Habla, file for file. This module holds
// no code: it is the agreement the modules are written against, so each can be read (and was
// written) next to its Swift original without the others.
//
//   ui/* ── engine (Engine.js) ── API.get/post("/api/…") ──▶ LocalAPI (local/)   FSRS, pacing, lessons, store
//                │                                             ├─▶ ASRHub (device/)  Cohere Transcribe 2 Nano, in the browser
//                ├─▶ Recorder · Speaker · Ambience (Audio.js)  └─▶ CloudClient ─▶ POST /v1/… (habla-api, same origin)
//                └─▶ Stage (Stage.js): the character, an iframe on stage/*.html
//
// ───────────────────────────────────────────────────────────────────────────────────────────────
// 1. One module per Swift file, same names
// ───────────────────────────────────────────────────────────────────────────────────────────────
//
//   Swift file                      module                      exports (the Swift type names)
//   API.swift                       js/API.js                   API, plain
//   Engine.swift                    js/Engine.js                Engine, engine (the one instance), Activity, Cast,
//                                                               StateCard, StateTag, IntroCard, DrillCard, … every type
//   Audio.swift                     js/Audio.js                 AudioSession, Recorder, Speaker, Ambience
//   Stage.swift                     js/Stage.js                 Stage, StageView
//   Theme.swift                     js/ui/Theme.js              Papel, serif, mono, MonoLabel, Rule, TextLink, StampMark, Grain, Presence
//   HablaApp.swift                  js/ui/App.js + js/main.js   RootView, ConnectionPage, ModelBanner (from Backend.swift)
//   Views/Layouts.swift             js/ui/Layouts.js            PhoneLayout, SpreadLayout, Sidebar, PlatePage
//   Views/Pages.swift               js/ui/Pages.js              HomePage, TickBar, AlmanacPage, SettingsPage
//   Views/FeedViews.swift           js/ui/FeedViews.js          FeedPage, PageHeader, FeedHeader, … Dock, MicButton, FlowRow
//   Views/ReplayViews.swift         js/ui/ReplayViews.js        ReplayPage (and its model types)
//   Device/ASRHub.swift             js/device/ASRHub.js         ASRHub, ModelActivity   (model code in js/device/cohere/)
//   Device/Backend.swift            js/device/Backend.js        Backend
//   Device/Cloud.swift (+Secrets)   js/device/Cloud.js          CloudClient
//   Local/<Name>.swift              js/local/<Name>.js          the same type and function names
//   (new)                           js/local/Files.js           Files, openFiles, memoryFiles
//   (new)                           js/reactive.js, json.js, errors.js, wav.js, ui/useReactive.js
//
// Translation rules, so that a caller can be written from the Swift alone:
//
//   • Names. Types, methods, properties and JSON keys keep their Swift spelling.
//   • Parameters are positional, in the Swift declaration order; argument labels are dropped.
//     A parameter with a default stays optional (pass undefined to skip one in the middle).
//     Two Swift overloads that differ only by labels become one function with the union of the
//     parameters, or two clearly named functions listed in a comment at the top of the module.
//   • Sync stays sync and async stays async, except at the seams in section 3.
//   • Structs and classes become classes with the same fields and computed properties (getters).
//     Swift structs are values: where the Swift relies on a copy (`var b = a; b.x = 1`), copy.
//     A type the views read is declared `static observable = true` (see reactive.js) and has no
//     #private fields.
//   • An enum without payloads is the case name as a string: mic = "hidden" | "busy" | "listening".
//     An enum with payloads is an object { kind, … }: one unlabelled payload is `value`, labelled
//     payloads keep their labels.   Card: { kind: "loading" } · { kind: "failed", value: "…" } ·
//     { kind: "intro", value: IntroCard } · { kind: "roleDone", title, phrases } · { kind: "fin" }
//   • JSON payloads ([String: Any]) are plain objects and arrays. NSNull is null. A missing key is
//     undefined. Code treats null and undefined alike (`== null`).
//     The Swift `JSON` wrapper does not exist here: read plain JSON with the helpers in json.js
//     (`j["x"].string ?? ""` → `str(j?.x) ?? ""`, `.int`, `.double` → num, `.bool`, `.array` → arr,
//     `.strings` → strs, `.dict`, `.exists`).
//   • Errors: APIError, LocalAPIError(status, message), CancellationError from errors.js.
//   • Time: Date().timeIntervalSince1970 → Date.now() / 1000 (seconds, as in Swift).
//     CACurrentMediaTime() / host time → performance.now() / 1000 (seconds).
//   • Numbers: Swift Int division and Int(double) truncate (Math.trunc). Where Swift sorts before
//     iterating a dictionary or set, sort the same way; do not rely on insertion order to match.
//   • Strings: `count`, `prefix`, indices are in characters ([...s]), not UTF-16 units, wherever
//     the text can hold accents or emoji. Case and accent folding: see `plain` in API.js.
//   • UserDefaults key "k" → localStorage "habla.k".
//   • Debug environment variables → URL query parameters, read once at start:
//     HABLA_AUTO=right|wrong → ?auto=right|wrong · HABLA_TALK=1 → ?talk=1 ·
//     HABLA_TEST=a,b → ?test=a,b · HABLA_CHOOSE=1 → ?choose=1 · HABLA_SCENE → ?scene= ·
//     HABLA_REPLAY → ?replay= · HABLA_FEED_DEBUG → ?feed_debug · (stage study) ?stage=v2|sculpt|ink|fluid ·
//     (speech backend) ?asr=webgpu|wasm
//   • Comments: keep the Swift doc comments that explain why. Say nothing about the port itself.
//
// ───────────────────────────────────────────────────────────────────────────────────────────────
// 2. Observation
// ───────────────────────────────────────────────────────────────────────────────────────────────
//
// `@Observable` objects are reactive proxies (reactive.js): `engine` (Engine.js), `Stage.shared`,
// `ModelActivity.shared`. State is mutated exactly as the Swift mutates it; any change at any depth
// re-renders the page (ui/useReactive.js is called once, in RootView). A view's own `@State` is
// useState. Nothing else needs wiring.
//
// ───────────────────────────────────────────────────────────────────────────────────────────────
// 3. The seams that are not a straight translation
// ───────────────────────────────────────────────────────────────────────────────────────────────
//
// 3.1 Recorded audio is a Float32Array of 16 kHz mono samples in -1…1 (never base64, never WAV)
//     everywhere in memory: `Recorder.snapshot()`, `Recorder.stop().wav`, the `audio` field of
//     "/api/transcribe" and "/api/transcribe/partial", and the first argument of
//     `ASRHub.transcribe` / `transcribePartial`. It is encoded (wav.js `encodeWav`) only when it is
//     written to a file (clips, session replay).
//     `await Recorder.snapshot()` and `await Recorder.stop()` are async here (the microphone runs at
//     the device's own rate and is resampled to 16 kHz when read); the rest of Recorder is sync.
//
// 3.2 Files. There is no file system: recordings and session logs go through a `Files` object
//     (local/Files.js; async, path-keyed, IndexedDB). A Swift `URL` to a file becomes its path
//     string. Writes that were synchronous in Swift are started and not awaited (Files applies
//     them in order); reads are async.
//       ClipStore(files, "clips/")            save(…) returns the clip id at once
//       ClipStore.url(for:) → path(clipId)    string | null; read it with files.read(path)
//       SessionLog(files, "sessions/")        begin(meta), append(event, fields, commits, clipPath)
//       SessionLog.folders(in:) → async folders(files, root) → ["sessions/<name>/", …] oldest first
//       Backend.files is the Files object; Backend.sessionsDirectory is "sessions/"
//
// 3.3 The progress store. `LocalStore` keeps its tables in memory and has the same synchronous
//     methods as the Swift class. It is opened with `await LocalStore.open(name)` (loads what an
//     earlier visit saved to IndexedDB; in Node, or with name null, it starts empty and saves
//     nowhere) and saves itself shortly after each change and when the page is hidden.
//     `scratchCopy` is an in-memory copy that saves nowhere.
//
// 3.4 Start-up is async, once:
//       await Backend.start()   opens the store and the files, fetches assets/content/*.json,
//                               builds Backend.shared (the LocalAPI), restores the speech-model
//                               choice and starts loading the model in the background
//       await engine.boot()
//     `new LocalAPI({ hub, cloud, store, files, scenes, voices, sessionLog })` takes what the
//     Swift initialiser built from directories already built; `await LocalAPI.create({ hub, cloud,
//     contentURL, voiceURL, storeName, files })` does the loading. Under Node the tools pass
//     scenes read from disk, `LocalStore.open(null)` and `memoryFiles()`.
//
// 3.5 The voice. `VoiceBank.voice(text, voice)` and `API.voice(text, voice)` are async and resolve
//     to an ArrayBuffer (the .m4a bytes fetched from assets/voice/<key>.m4a) or null / a thrown
//     APIError when the line was never rendered. Keys are the same SHA-1 keys.
//
// 3.6 The cloud. `CloudClient.post(path, body)` posts JSON to `CloudClient.baseURL + path` with
//     `Authorization: Bearer <app key>`. The base URL defaults to "" (the page's own origin: the
//     page is served by the same service, or by web/serve.py which forwards /v1/*). The app key is
//     not in the code: it is read from localStorage "habla.appKey", and a key given once as
//     `#key=…` in the address is saved there and removed from the address. A 401 is thrown as
//     LocalAPIError(401, …) so the connection page can ask for the key.
//
// 3.7 Speech recognition (device/ASRHub.js). One engine, key "cohere" (Cohere Transcribe 2 Nano,
//     onnxruntime-web, WebGPU with a wasm fallback), behind the same hub interface:
//       ASRHub.shared: activeKey · status() · switchTo(key) · preload() · restoreChoice(saved)
//       await transcribe(pcm, options) · await transcribePartial(pcm, options)
//     `options` has the `ASROptions` fields (Contracts.swift): expected, confusables, boostPhrases,
//     homophonePairs, margin, lead, enableBoost, lang. Results carry the keys the Swift engines
//     return (text, free_text, steered, matched_kind, gap, margin, ms, audio_s, onset_ms, words,
//     model, engine, …). `ModelActivity.shared` is reactive { label, phase, progress, error } with
//     phase idle | downloading | loading | ready | error.
//
// 3.8 Sound out (Audio.js). `Speaker.speak(text, rate, lips, voice)` is async and resolves when
//     the line has been said (or stopped). A line with no recording, or one this browser cannot
//     decode, falls back to speechSynthesis in Spanish, and to a silent wait of about the line's
//     length when there is no synthesiser either: the flow never stalls on sound. Browsers only
//     start audio after a tap, so `AudioSession.activate()` is called from the first tap's handler
//     and is safe to call again. Host times given to a VoiceFollower are performance.now() / 1000.
//
// 3.9 The stage (Stage.js). `Stage.shared` drives one iframe that lives for the whole visit and is
//     never re-parented (moving an iframe reloads it): `StageView` is a placeholder the iframe is
//     positioned over. Methods and observable fields are the Swift ones (ready, problem,
//     characterKey, light, variant, variants; setVariant, preview, setCharacter, setDuo, turn,
//     endDuo, set, speak, setLight, stopSpeech, lips, setActive).
//
// ───────────────────────────────────────────────────────────────────────────────────────────────
// 4. The page
// ───────────────────────────────────────────────────────────────────────────────────────────────
//
// Preact with htm, no build step: `import { html, render, useState, useEffect, useRef, useMemo,
// useCallback, useLayoutEffect, createContext, useContext } from "../../vendor/preact-htm.js"`.
// A SwiftUI view is a function component of the same name; its stored properties are its props.
// Views import `engine` from Engine.js (the Swift `@Environment(Engine.self)`).
//
// Styling is CSS (css/theme.css for the Papel tokens and shared marks, css/pages.css,
// css/feed.css, css/replay.css; class names prefixed by the file's subject). Sizes, spacing,
// colours, type and timings are the SwiftUI values, in CSS pixels. The wide layout starts at
// 900 px of width, as in RootView.
//
// ui/Theme.js:
//   Papel                { paper, paperDeep, ink, verm, teal, mute, faint, hairline }  CSS colour strings
//                        (also CSS variables --paper, --paper-deep, --ink, --verm, --teal, --mute, --faint, --hairline)
//   serif(size, { italic, weight, display })  → style object for Fraunces (opsz as Font.serif sets it)
//   mono(size, weight)                        → style object for IBM Plex Mono; weight "regular" | "medium" | "semibold"
//   MonoLabel({ text, color, size })   Rule({ color })   TextLink({ title, color, action })
//   StampMark({ text, color, angle })  Grain()
//   Presence({ show, enter, exit, ms, children })
//       Renders children while `show`; on appearing adds CSS class `enter`, on `show` going false keeps
//       them mounted with class `exit` for `ms` milliseconds, then removes them. This is how a SwiftUI
//       `.transition` is written.

export {};
