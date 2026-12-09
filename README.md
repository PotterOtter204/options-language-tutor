# Habla — options language tutor

| Path | What it is |
|---|---|
| `HablaApp/` | SwiftUI app for iPhone and Mac (see `HablaApp/README.md`) |
| `app/` | Python dev server (`server.py`), web client (`static/`), content JSON, ASR/TTS backends; `static/asr-test.html` is the in-browser ASR test |
| `web/` | The app in the browser: the same feed, pacing, characters and voice, with speech recognition (Cohere Transcribe 2 Nano) running on the device. `python3 web/serve.py`, or served by `habla-api` at `/` |
| `cloud/` | Cloud Run service `habla-api` (`deploy.sh`); also serves `web/` |
| `scene_gen/` | Content and voice generation pipeline (writes into both `app/content` and `HablaApp/Habla/Resources`) |
| `mockups/` | Design mockups (Papel, characters) |
| `tests/` | Backend tests |

## Setup

```
python3.13 -m venv .venv && .venv/bin/pip install -r requirements.txt
cp .env.example .env   # add OPENROUTER_KEY
.venv/bin/python app/server.py
```

`requirements.txt` includes mlx packages, which need macOS on Apple silicon.

Not in the repo: `.env`, `.venv/`, `HablaApp/build/`, `app/data/` (recorded clips, TTS cache, progress DB),
`voice_retired/`, and `clay-talking-heads/` (the `/clay/` route in `server.py` returns 404 without it).
