# Task 3: Switch TTS to OpenRouter `google/gemini-3.8-flash-tts`

## Goal
Switch Spanish TTS from Pocket TTS to OpenRouter's `google/gemini-3.8-flash-tts` (`POST https://openrouter.ai/api/v1/audio/speech`) in `app/tts.py`, `scene_gen/render_voice.py`, and `HablaApp/Habla/Local/VoiceBank.swift`. Do NOT batch-render the full café unit yet (that will run after Task 1 finishes updating `cafe.json`), but verify the engine and renderer end-to-end on a 2-line smoke test.

## Shared Contract
Read `.claude-tasks/CONTRACT.md` FIRST and follow Section 5 strictly.

## Relevant Files
- `.claude-tasks/CONTRACT.md` — exact endpoint, payload, voice defaults, and SHA-1 cache key formula
- `app/tts.py` — replace/upgrade `PocketTTS` with `OpenRouterTTS` (using `google/gemini-3.8-flash-tts`, keeping `ENGINE`, `CACHE_DIR`, `MAX_CHARS`, `status()`, `preload_async()`, `speak(text, voice=None)` compatible with `app/server.py`!)
- `scene_gen/render_voice.py` — upgrade to collect all Spanish lines from a scene JSON (including `form_chunks`, `curriculum.items`, `chunk_drills`, `listen_pool`, `utterances`, `mini_roleplays`, `comprehension_conversations`, `tap_items` + `step2`, `micro_exchanges`, and `FALLBACK_LINE`), render via `google/gemini-3.8-flash-tts` concurrently with retry/backoff, trim/normalize WAV, and `afconvert` to 48kbps mono `.m4a` in `HablaApp/Habla/Resources/Voice/`
- `HablaApp/Habla/Local/VoiceBank.swift` — update `VoiceBank.key(for:voice:)` and `voice(_:voice:)` to check `gemini-3.8-flash-tts|es|<voice>|<t>` first, falling back to legacy `spanish|lola|<t>` so un-rerendered scenes (`restaurant.json`) still work seamlessly!
- `scene_gen/openrouter_client.py` — read for `OPENROUTER_KEY` loading and `SSL_CONTEXT` conventions (do NOT edit `openrouter_client.py`).

## Requirements
1. **`app/tts.py`:**
   - Implement `OpenRouterTTS` (and alias `PocketTTS = OpenRouterTTS` if anything imports it, or export both `OpenRouterTTS` and `ENGINE = OpenRouterTTS()`).
   - Model: `TTS_MODEL = os.environ.get("OPENROUTER_TTS_MODEL", "google/gemini-3.8-flash-tts")`
   - Default voice: `TTS_VOICE = os.environ.get("OPENROUTER_TTS_VOICE", "Aoede")`
   - Language tag: `"es"`
   - Instructions: `"Speak naturally in warm, clear neutral Latin American Spanish at a natural conversational pace. Speak only the provided Spanish text."`
   - Endpoint: `https://openrouter.ai/api/v1/audio/speech` with `Authorization: Bearer <OPENROUTER_KEY>` (load `.env` from repo root if `OPENROUTER_KEY` not already in env, just like `scene_gen/openrouter_client.py`, and use `certifi` / `/etc/ssl/cert.pem` SSL context).
   - Send `{"model": self.model, "input": text, "voice": voice, "response_format": "wav", "instructions": self.instructions}`.
   - Handle BOTH `audio/wav` (RIFF header) AND `audio/pcm` fallback (wrap raw 24kHz 16-bit mono PCM into WAV if OpenRouter ever returns raw PCM).
   - Trim excessive leading/trailing silence & normalize peak gently (preserving a 0.04s lead and 0.16s tail so Spanish final consonants/vowels aren't clipped, using `numpy` + `wave` stdlib — no heavy torch dependency!).
   - Retry transient HTTP errors (`429, 500, 502, 503, 504, 529`) and network timeouts with exponential backoff (up to 4 attempts).
   - Cache key: `sha1(f"{self.model}|es|{voice}|{t}".encode("utf-8")).hexdigest()` where `t = " ".join(text.split())[:MAX_CHARS]`.
   - `speak(text: str, voice: str | None = None) -> bytes` returns cached WAV bytes or synthesizes and writes atomically to `app/data/tts/<key>.wav`.
   - `status()` returns `{"engine": "openrouter_tts", "model": self.model, "language": "es", "voice": self.voice, "status": "ready" if key_present else "error", ...}`.
   - `preload_async()` is a clean no-op (marks ready immediately if `OPENROUTER_KEY` is present).
2. **`scene_gen/render_voice.py`:**
   - Support CLI usage:
     - `.venv/bin/python scene_gen/render_voice.py --scene cafe [--out HablaApp/Habla/Resources/Voice] [--workers 6] [--force] [--dry-run] [--limit N]`
     - Also keep backwards-compatible positional invocation if needed, or clean `argparse`.
   - Write a thorough `collect_scene_lines(scene_json) -> list[tuple[str, str]]` returning unique `(text, voice)` pairs:
     - Default voice `"Aoede"` for:
       - `abstraction.form_chunks[*].text_es` (skipping entries with `{SLOT}` placeholders, or filling with first slot value only where appropriate — definitely collect all literal chunks without `{`),
       - `curriculum.items[*].target_es`, `text_es`, and `slot_variants[*].target_es`,
       - `curriculum.chunk_drills[*].target_es`, `text_es`, and `slot_variants[*].target_es`,
       - `curriculum.listen_pool[*].text_es`,
       - `utterances.beat_utterances[*].utterances[*].text_es`,
       - `curriculum.mini_roleplays[*].turns[*].npc_es`, `target_es`, `closing_es`,
       - `curriculum.comprehension_conversations[*].lines[*].text_es` (use `"Aoede"` for `role == "npc"` and `"Puck"` for `role != "npc"` — AND also render `"Aoede"` if the Swift app looks up without voice override, wait: check `VoiceBank.swift`! Let's render default `"Aoede"` for lines played via `say(text)`, and if an item specifies `voice` like `"Puck"`, render that `(text, voice)` pair too! For `comprehension_conversations`, check how `Engine.swift` plays dialogue lines — read `Engine.swift` around `runComprehension` to be 100% sure!).
       - `curriculum.tap_items[*]`: `text_es`, `cue_es`, `target_es`, and `step2.target_es` (using `item.get("voice") or "Aoede"` for `text_es` / `cue_es`, and `"Aoede"` for `target_es`).
       - Static fallback line `"Perdón, ¿me puedes repetir eso?"` with `"Aoede"`.
     - Deduplicate by `(normalized_text, voice)` where `normalized_text = " ".join(text.split())[:400]`.
   - Use `ThreadPoolExecutor(max_workers=args.workers)` (default 6) for fast concurrent OpenRouter rendering, skipping existing `.m4a` unless `--force`, converting WAV → `.m4a` via `afconvert -f m4af -d aac -b 48000 -c 1`, printing clear progress and summary (`total`, `rendered`, `reused`, `skipped`, `failed`, `elapsed_s`).
3. **`HablaApp/Habla/Local/VoiceBank.swift`:**
   - Add:
     - `static let model = "google/gemini-3.8-flash-tts"`
     - `static let defaultVoice = "Aoede"`
     - `static func key(for text: String, voice: String = defaultVoice) -> String?` → `LocalSHA1.hex(Data("\(model)|es|\(voice)|\(t)".utf8))`
     - `static func legacyKey(for text: String) -> String?` → `LocalSHA1.hex(Data("spanish|lola|\(t)".utf8))`
     - `func voice(_ text: String, voice speakerVoice: String = VoiceBank.defaultVoice) -> Data?` → checks primary key first (`VoiceBank.key(for: text, voice: speakerVoice)`), then default-voice primary key (if `speakerVoice != defaultVoice`), then `VoiceBank.legacyKey(for: text)`!
   - Keep `func voice(_ text: String) -> Data?` (or default param) 100% source-compatible with existing `LocalAPI.swift` calls (`voices.voice(text)`).
   - Double-check in Swift that `VoiceBank.key(for: "Hola, buenos días.")` produces the **exact same 40-char hex SHA-1** as `app/tts.py`!

## Non-Goals / Constraints
- Do NOT edit `app/server.py`, `app/content/cafe.json`, `HablaApp/Habla/Local/LocalAPI.swift`, `Pacing.swift`, `Engine.swift`, or `FeedViews.swift`.
- Do NOT run the full café batch render yet (only `--dry-run` and a `--limit 2` smoke test to a temp dir!).
- Do NOT run `git commit` or `git push`.

## Verification
1. Verify SHA-1 key parity between `app/tts.py` and `VoiceBank.swift` (print key in Python and verify in a tiny Swift snippet compiled with `swiftc -module-cache-path /tmp/swift-mod-cache`).
2. Run `.venv/bin/python scene_gen/render_voice.py --scene cafe --dry-run` and confirm it reports the collected line count cleanly.
3. Run a 2-line live smoke test: `.venv/bin/python scene_gen/render_voice.py --scene cafe --out /tmp/habla-tts-smoke --limit 2` and verify 2 valid non-empty `.m4a` files are produced via `google/gemini-3.8-flash-tts`.
4. Confirm `swiftc -swift-version 5 -O -module-cache-path /tmp/swift-mod-cache -o /tmp/habla-pacing-sim HablaApp/Habla/Local/*.swift HablaApp/tools/pacing_sim/main.swift` still compiles cleanly!
