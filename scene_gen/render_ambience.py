"""Render each scene's background sound (room tone under the voices) with OpenRouter
`bytedance-seed/seed-audio-1-0`, as looping bundled .m4a files.

    .venv/bin/python scene_gen/render_ambience.py [--scene cafe] [--force] [--out HablaApp/Habla/Resources/Ambience]

Each scene gets `ambience-<scene>.m4a`: a crowd-free, speech-free bed (an espresso machine, cups, chairs,
distant murmur that holds no words) the app plays under listening tasks. The app sets its volume
per task — it is the second difficulty lever, with the voice's speed (Engine.ListeningLoad) — so
the file itself is rendered at a steady, moderate level and faded at both ends to loop cleanly.
"""

from __future__ import annotations

import argparse
import io
import json
import os
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
import wave

import numpy as np

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "app"))

from tts import SSL_CONTEXT, to_wav  # noqa: E402  (loads .env as a side effect)

URL = "https://openrouter.ai/api/v1/audio/speech"
MODEL = "bytedance-seed/seed-audio-1-0"
DEFAULT_OUT = os.path.join(ROOT, "HablaApp", "Habla", "Resources", "Ambience")

# No intelligible speech in any of them: a word in the bed would compete with the line being tested.
PROMPTS = {
    "cafe": (
        "Ambient room tone recorded inside a small busy neighbourhood café in the morning, about 40 seconds. "
        "An espresso machine hissing and steaming milk now and then, the knock of a portafilter, cups and "
        "saucers clinking, a spoon stirring, chairs scraping softly, the door bell once, and a low, distant, "
        "indistinct murmur of customers in the background with no intelligible words. Steady level, no music, "
        "no voices close to the microphone, no speech."
    ),
    "restaurant": (
        "Ambient room tone inside a warm sit-down restaurant in the evening, about 40 seconds. Cutlery on "
        "plates, glasses touching, a cork, plates set down, kitchen clatter far away behind a door, and a soft, "
        "distant, indistinct murmur of diners with no intelligible words. Steady level, no music, no speech."
    ),
}


def request(prompt: str) -> tuple[bytes, str]:
    key = os.environ.get("OPENROUTER_KEY", "")
    if not key:
        raise SystemExit("OPENROUTER_KEY not set in environment or .env")
    body = json.dumps({"model": MODEL, "input": prompt, "response_format": "mp3"}).encode()
    req = urllib.request.Request(URL, data=body, method="POST", headers={
        "Authorization": f"Bearer {key}", "Content-Type": "application/json",
        "Accept": "audio/wav, audio/mpeg, audio/*"})
    try:
        with urllib.request.urlopen(req, timeout=240, context=SSL_CONTEXT) as resp:
            ctype = resp.headers.get("Content-Type", "") or ""
            data = resp.read()
    except urllib.error.HTTPError as exc:
        raise SystemExit(f"HTTP {exc.code}: {exc.read()[:400].decode('utf-8', 'replace')}") from exc
    if ctype.startswith("application/json"):
        raise SystemExit(f"returned JSON instead of audio: {data[:400]!r}")
    return data, ctype


def decode(data: bytes, ctype: str, scratch: str) -> tuple[np.ndarray, int]:
    """Mono float samples. WAV/PCM via app/tts.py; anything else (mp3…) through afconvert."""
    if "mpeg" in ctype or "mp3" in ctype or data[:3] == b"ID3" or data[:2] in (b"\xff\xfb", b"\xff\xf3"):
        src, dst = os.path.join(scratch, "in.mp3"), os.path.join(scratch, "in.wav")
        with open(src, "wb") as f:
            f.write(data)
        subprocess.run(["afconvert", "-f", "WAVE", "-d", "LEI16", src, dst], check=True, capture_output=True)
        data = open(dst, "rb").read()
    else:
        data = to_wav(data, ctype)
    with wave.open(io.BytesIO(data)) as w:
        sr, ch, n = w.getframerate(), w.getnchannels(), w.getnframes()
        x = np.frombuffer(w.readframes(n), dtype=np.int16).astype(np.float32) / 32768
    if ch > 1:
        x = x.reshape(-1, ch).mean(axis=1)
    return x, sr


def loopable(x: np.ndarray, sr: int, fade_s: float = 1.5) -> np.ndarray:
    """Even the level out (no swells), normalise to a moderate RMS, and crossfade the tail into the head."""
    x = x - x.mean()
    win = sr // 2
    if len(x) > 4 * win:
        rms = np.sqrt(np.convolve(x ** 2, np.ones(win) / win, mode="same") + 1e-9)
        target = np.median(rms)
        x = x * np.clip(target / rms, 0.5, 2.0)
    x = x * (0.08 / (np.sqrt(np.mean(x ** 2)) + 1e-9))  # about −22 dBFS RMS
    f = int(min(fade_s * sr, len(x) // 4))
    if f > 0:
        ramp = np.linspace(0, 1, f, dtype=np.float32)
        head = x[:f] * ramp + x[-f:] * (1 - ramp)
        x = np.concatenate([head, x[f:-f]])
    return np.clip(x, -0.98, 0.98)


def write_m4a(x: np.ndarray, sr: int, out: str, scratch: str) -> None:
    wav = os.path.join(scratch, "out.wav")
    with wave.open(wav, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(sr)
        w.writeframes((x * 32767).astype(np.int16).tobytes())
    tmp = out + ".part.m4a"
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "64000", "-c", "1", wav, tmp],
                   check=True, capture_output=True)
    os.replace(tmp, out)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--scene", action="append", help="scene(s) to render (default: all)")
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--keep-raw", help="also save the model's raw response here")
    args = ap.parse_args()
    os.makedirs(args.out, exist_ok=True)
    for scene in args.scene or list(PROMPTS):
        out = os.path.join(args.out, f"ambience-{scene}.m4a")
        if os.path.exists(out) and not args.force:
            print(f"skip {scene} (exists)")
            continue
        data, ctype = request(PROMPTS[scene])
        with tempfile.TemporaryDirectory(prefix="habla-amb-") as scratch:
            if args.keep_raw:
                with open(os.path.join(args.keep_raw, f"{scene}.raw"), "wb") as f:
                    f.write(data)
            x, sr = decode(data, ctype, scratch)
            y = loopable(x, sr)
            write_m4a(y, sr, out, scratch)
        print(json.dumps({"scene": scene, "content_type": ctype, "seconds": round(len(y) / sr, 1),
                          "sample_rate": sr, "out": os.path.relpath(out, ROOT)}))


if __name__ == "__main__":
    main()
