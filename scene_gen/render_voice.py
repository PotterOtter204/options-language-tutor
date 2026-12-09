"""Render every Spanish line of a scene to bundled .m4a voice files via OpenRouter
`google/gemini-3.8-flash-tts`.

    .venv/bin/python scene_gen/render_voice.py --scene cafe [--out HablaApp/Habla/Resources/Voice]
        [--workers 6] [--force] [--dry-run] [--limit N]

`--scene` takes a scene name (looked up as app/content/<name>.json) or a path to a scene JSON.
Files are named `<key>.m4a` with key = sha1("<model>|es|<voice>|<t>"), t = " ".join(text.split())[:400]
— the same key app/tts.py and HablaApp/Habla/Local/VoiceBank.swift use.

Legacy positional form (a JSON list of lines, a WAV scratch dir, an output dir) still works:
    .venv/bin/python scene_gen/render_voice.py lines.json /tmp/wav HablaApp/Habla/Resources/Voice
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import tempfile
import threading
import time
from concurrent.futures import ThreadPoolExecutor, as_completed

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "app"))

from tts import CACHE_DIR, MAX_CHARS, OpenRouterTTS, TTS_VOICE  # noqa: E402

DEFAULT_VOICE = TTS_VOICE  # "Aoede"
# Each character's own voice, so whoever is on the plate is the one heard. Keep in step with
# Cast.voices in HablaApp/Habla/Engine.swift.
CAST_VOICES = {"marta": "Aoede", "carmen": "Kore", "julio": "Puck"}
SCENE_HOST = {"cafe": "marta", "restaurant": "carmen"}  # Cast.character(_:); others: julio
FALLBACK_LINE = "Perdón, ¿me puedes repetir eso?"  # app/server.py FALLBACK_LINE
DEFAULT_OUT = os.path.join(ROOT, "HablaApp", "Habla", "Resources", "Voice")
SLOT_RE = re.compile(r"\{(\w+)\}")


def norm(text: str) -> str:
    return " ".join((text or "").split())[:MAX_CHARS]


def scene_key(scene: dict, path: str = "") -> str:
    base = os.path.splitext(os.path.basename(path))[0] if path else ""
    return base if base in SCENE_HOST else (scene.get("meta") or {}).get("scene_key", base)


def guest_for(conv: dict, host: str) -> str:
    """Cast.guest(_:conversation:): the conversation's named customer, else a cast member other than the host."""
    g = conv.get("guest")
    if g in CAST_VOICES and g != host:
        return g
    return "carmen" if host == "julio" else "julio"


def collect_scene_lines(scene: dict, key: str = "") -> list[tuple[str, str]]:
    """Unique (text, voice) pairs for every line the app can speak in `scene` (scene key `key`):
    the scene's character's lines in their voice, a customer's in the customer's."""
    out: list[tuple[str, str]] = []
    seen: set[tuple[str, str]] = set()
    host = SCENE_HOST.get(key, "julio")
    host_voice = CAST_VOICES[host]

    def add(text, voice: str = "") -> None:
        voice = voice or host_voice
        if not isinstance(text, str):
            return
        t = norm(text)
        if not t or "{" in t:
            return
        k = (t, voice)
        if k not in seen:
            seen.add(k)
            out.append(k)

    def add_with_variants(it: dict, *fields: str) -> None:
        for f in fields:
            add(it.get(f))
        for v in it.get("slot_variants") or []:
            if isinstance(v, dict):
                add(v.get("target_es"))
                add(v.get("text_es"))

    abstraction = scene.get("abstraction") or {}
    curriculum = scene.get("curriculum") or {}

    # Slot values, as Engine.sayable fills them: the first value of each slot
    first_value: dict[str, str] = {}
    for s in abstraction.get("atomic_slots") or []:
        vals = s.get("values") or []
        if s.get("slot_id") and vals and isinstance(vals[0], dict) and vals[0].get("es"):
            first_value[s["slot_id"]] = vals[0]["es"]

    # Phrase cards (intro / help ladder)
    for fc in abstraction.get("form_chunks") or []:
        t = fc.get("text_es") or ""
        if "{" in t:
            slots = SLOT_RE.findall(t)
            if slots and all(s in first_value for s in slots):
                t = SLOT_RE.sub(lambda m: first_value[m.group(1)], t)
        add(t)

    for it in curriculum.get("items") or []:
        add_with_variants(it, "target_es", "text_es")
    for it in curriculum.get("chunk_drills") or []:
        add_with_variants(it, "target_es", "text_es")
    for it in curriculum.get("listen_pool") or []:
        add_with_variants(it, "text_es")

    for bu in (scene.get("utterances") or {}).get("beat_utterances") or []:
        for u in bu.get("utterances") or []:
            add(u.get("text_es"))

    # Full lines to say (the model answer is read back), and the character's line some answer
    for it in curriculum.get("lines") or []:
        add(it.get("target_es"))
        add((it.get("cue") or {}).get("text_es"))

    for mr in (curriculum.get("mini_roleplays") or []) + (curriculum.get("exchanges") or []):
        for turn in mr.get("turns") or []:
            add(turn.get("npc_es"))
            add(turn.get("target_es"))
        add(mr.get("closing_es"))

    # Engine.runComprehension: the host's lines in the host's voice, the customer's in theirs
    for conv in curriculum.get("comprehension_conversations") or []:
        guest_voice = CAST_VOICES[guest_for(conv, host)]
        for line in conv.get("lines") or []:
            add(line.get("text_es"), host_voice if line.get("role") == "npc" else guest_voice)

    # A tap item's line is said by its `speaker` (a customer in a hear check), else the host
    for it in curriculum.get("tap_items") or []:
        speaker = it.get("speaker")
        spoken_voice = CAST_VOICES.get(speaker) if speaker in CAST_VOICES and speaker != host else None
        if not spoken_voice and it.get("voice") and it.get("voice") != host_voice:
            spoken_voice = it["voice"]  # content from before lines named their speaker
        for f in ("text_es", "cue_es"):
            add(it.get(f), spoken_voice or host_voice)
        add(it.get("target_es"))
        step2 = it.get("step2") or {}
        if isinstance(step2, dict):
            add(step2.get("target_es"))
            add(step2.get("cue_es"))

    for mx in curriculum.get("micro_exchanges") or []:
        for f in ("opening_es", "cue_es", "closing_es"):
            add(mx.get(f))

    add(FALLBACK_LINE)
    return out


def resolve_scene(name: str) -> str:
    if os.path.isfile(name):
        return name
    path = os.path.join(ROOT, "app", "content", f"{name}.json")
    if not os.path.isfile(path):
        raise SystemExit(f"scene not found: {name} (looked for {path})")
    return path


def afconvert(wav: str, out: str) -> None:
    tmp = out + ".part.m4a"
    subprocess.run(["afconvert", "-f", "m4af", "-d", "aac", "-b", "48000", "-c", "1", wav, tmp],
                   check=True, capture_output=True)
    os.replace(tmp, out)


def render(lines: list[tuple[str, str]], out_dir: str, workers: int, force: bool) -> dict:
    eng = OpenRouterTTS()
    os.makedirs(out_dir, exist_ok=True)
    scratch = tempfile.mkdtemp(prefix="habla-tts-")
    counts = {"total": len(lines), "rendered": 0, "reused": 0, "skipped": 0, "failed": 0}
    failures: list[tuple[str, str, str]] = []
    lock = threading.Lock()
    done = 0
    t0 = time.time()

    def one(text: str, voice: str) -> str:
        key = eng.cache_key(text, voice)
        out = os.path.join(out_dir, key + ".m4a")
        if os.path.exists(out) and not force:
            return "skipped"
        cached = os.path.join(CACHE_DIR, key + ".wav")
        if os.path.exists(cached) and not force:
            afconvert(cached, out)
            return "reused"
        wav = os.path.join(scratch, key + ".wav")
        with open(wav, "wb") as f:
            f.write(eng.synth(text, voice))
        afconvert(wav, out)
        os.remove(wav)
        return "rendered"

    with ThreadPoolExecutor(max_workers=max(1, workers)) as pool:
        futs = {pool.submit(one, t, v): (t, v) for t, v in lines}
        for fut in as_completed(futs):
            t, v = futs[fut]
            try:
                result = fut.result()
            except Exception as exc:  # keep going; report at the end
                result = "failed"
                failures.append((v, t, str(exc)[:200]))
            with lock:
                counts[result] += 1
                done += 1
                if result in ("rendered", "failed") or done % 50 == 0 or done == len(lines):
                    print(f"[{done}/{len(lines)}] {result:8s} {v:6s} {t[:60]}", flush=True)

    try:
        os.rmdir(scratch)
    except OSError:
        pass
    counts["elapsed_s"] = round(time.time() - t0, 1)
    for v, t, err in failures:
        print(f"FAILED {v} {t!r}: {err}", file=sys.stderr)
    return counts


def legacy_main(lines_json: str, wav_dir: str, out_dir: str) -> None:
    """Old positional form: a JSON list of strings, all in the default voice."""
    del wav_dir  # scratch WAVs now live in a temp dir
    with open(lines_json) as f:
        lines = [(norm(t), DEFAULT_VOICE) for t in json.load(f) if norm(t)]
    lines = list(dict.fromkeys(lines))
    print(json.dumps(render(lines, out_dir, 6, False)))


def main(argv: list[str] | None = None) -> None:
    argv = sys.argv[1:] if argv is None else argv
    if len(argv) == 3 and not any(a.startswith("-") for a in argv):
        return legacy_main(*argv)

    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--scene", required=True, help="scene name (app/content/<name>.json) or path")
    ap.add_argument("--out", default=DEFAULT_OUT, help="output directory for .m4a files")
    ap.add_argument("--workers", type=int, default=6)
    ap.add_argument("--force", action="store_true", help="re-render even if the .m4a exists")
    ap.add_argument("--dry-run", action="store_true", help="only collect and count lines")
    ap.add_argument("--limit", type=int, default=0, help="render at most N lines")
    args = ap.parse_args(argv)

    path = resolve_scene(args.scene)
    with open(path) as f:
        scene = json.load(f)
    lines = collect_scene_lines(scene, scene_key(scene, path))
    by_voice: dict[str, int] = {}
    for _, v in lines:
        by_voice[v] = by_voice.get(v, 0) + 1
    eng = OpenRouterTTS()
    out_dir = os.path.abspath(args.out)
    existing = sum(os.path.exists(os.path.join(out_dir, eng.cache_key(t, v) + ".m4a")) for t, v in lines)
    print(f"scene={os.path.relpath(path, ROOT)} model={eng.model} lines={len(lines)} "
          f"by_voice={by_voice} already_in_out={existing} out={out_dir}", flush=True)

    if args.limit and args.limit > 0:
        lines = lines[: args.limit]
    if args.dry_run:
        for t, v in lines[:10]:
            print(f"  {v:6s} {eng.cache_key(t, v)}  {t}")
        if len(lines) > 10:
            print(f"  ... {len(lines) - 10} more")
        print(json.dumps({"total": len(lines), "dry_run": True}))
        return
    summary = render(lines, out_dir, args.workers, args.force)
    print(json.dumps(summary), flush=True)
    if summary["failed"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
