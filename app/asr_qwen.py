"""Qwen3-ASR 0.6B local ASR engine (MLX) with likelihood steering tailored to the model.

Qwen3-ASR is an audio encoder + causal LLM decoder, so this ports the teacher-forcing method
of `steering_method.txt` (not Parakeet's TDT lattice). Drop-in peer of `asr_parakeet.ParakeetASR`.

One request:

1. Encode the audio ONCE (Whisper-style mel -> audio tower -> ~13 embeddings per second).
2. Run `system + audio + "<|im_start|>assistant\nlanguage"` through the decoder ONCE and keep
   the KV cache. The model's next token is its own language verdict, which gives the posterior
   over Spanish / English / None. `None` dominant = silence or noise -> empty result instead
   of a hallucinated word.
3. Language lock at the source: the tag ` Spanish<asr_text>` / ` English<asr_text>` is FORCED
   (two more tokens on a copy of the cache), so accented learner Spanish is decoded as Spanish
   instead of as English nonsense. With `lang=None` the more likely of the two is used.
4. Greedy free transcript from that cache.
5. Steering: the free transcript's own ids and the surface forms of every expected line /
   decoy are teacher-forced in ONE batch that starts from a broadcast copy of the same KV
   cache, EOS included, so only the ~10 tokens of each form are processed. Expected lines are
   never in the prompt. Two stages keep it fast: one form per line first, then the comma /
   ending / as-authored variants only for the lines still in the race. A form's variant
   without its final punctuation mark costs nothing (EOS read at the previous position).
   gap = logp(best line) - logp(free). Steer when gap >= -margin and no decoy fits better.
6. Translation guard. Qwen3-ASR translates: under a forced Spanish tag, English "Thank you"
   still transcribes as "Thank you." but "Gracias." is only ~2.6 nats behind (a false accept),
   and under a forced English tag native Spanish comes out as its English translation.
   Under the OTHER language's tag there is no such pull, so before a line (or proposal) is
   accepted it is re-scored from the other tag's cache: a translation collapses there
   (-16..-58 nats measured) while accented speech holds up (0..-17). The allowed shortfall
   shrinks when the model is confident of its other-language reading. Skipped when the model
   itself rules the other language out. When English is expected but the model hears Spanish,
   the English tag is not forced at all (the transcript stays honest Spanish).
7. Context biasing: Qwen3-ASR takes hot-words in the system prompt. Measured: it repairs many
   accented transcripts, but it also parrots the list on short / silent clips and translates
   English speech into the listed Spanish. So scene vocabulary is used ONLY to decode one
   alternative proposal ("boosted"), which is then scored under the context-free cache (and
   the translation guard) like any other line. Scores never see the context.

`transcribe_partial` scores every token prefix of each expected line: cumulative teacher-forced
log-probs (no EOS) plus log P(the model would end the transcript there), against the free
transcript, with half the margin and the same translation guard.

Zero ffmpeg dependency: decodes 16 kHz mono 16-bit WAV directly from base64 bytes.
"""

from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import base64
import gc
import io
import math
import os
import re
import threading
import time
import wave
from typing import Any

import numpy as np

from lang_lex import foreign_words

DEFAULT_QWEN_MODEL = os.environ.get("QWEN_ASR_MODEL", "mlx-community/Qwen3-ASR-0.6B-8bit")

# User-facing dial (shared with Parakeet): 0 = off, 6 = balanced, 20 = very lenient.
DEFAULT_MARGIN = float(os.environ.get("ASR_STEERING_MARGIN", "6.0"))
# What the balanced setting (6.0) means in Qwen nats: eff = margin / 6 * QWEN_BALANCED_NATS.
# Calibrated on synthetic learner clips: correct accented lines sit at +5..-9 nats, the
# nearest wrong ones at -6.7 (doce/dos), -9.5 (buenas tardes/buenos días), then -15 and below.
QWEN_BALANCED_NATS = float(os.environ.get("QWEN_ASR_BALANCED_NATS", "6.0"))
# Optional lexicon guard (lang_lex): each other-language word of the free transcript / boosted
# proposal costs this many nats (capped). Off by default: with the tag forced the free
# transcript is already in-language, and penalising a genuinely English transcript would only
# push the engine towards accepting a translation. `foreign_words` is still reported.
LANG_WORD_PENALTY = float(os.environ.get("QWEN_ASR_LANG_WORD_PENALTY", "0.0"))
LANG_PENALTY_CAP_WORDS = 4
# log P("None") above this -> no speech
NO_SPEECH_LP = math.log(0.5)
# Live steering uses this fraction of the margin (mid-utterance evidence is thin).
PARTIAL_MARGIN_FACTOR = 0.5
# Translation guard: a steered line must stay within `base + slope * |E|` (at most `cap`) nats
# of the free transcript when the model is told the audio is in the OTHER language, where E is
# the log-prob of that other-language free transcript: the surer the model is of an English
# reading, the less a Spanish line may trail it. Keyed by the expected language.
GUARD = {"es": (12.0, 4.0, 22.0), "en": (6.0, 0.0, 6.0)}
# ...skipped when the model gives the other language less than this log-probability
GUARD_SKIP_LP = -6.0
# Steering allowance when English is expected but the model hears Spanish (identity only)
OFF_LANGUAGE_NATS = 1.0
# Stage-2 variants are scored for lines within this many nats of the best stage-1 line
REFINE_NATS = 8.0
MAX_AUDIO_S = 30.0

_LANG_NAMES = {"es": "Spanish", "en": "English"}
_NAME_CODES = {v: k for k, v in _LANG_NAMES.items()}


def _decode_wav_b64(wav_b64: str, target_sr: int = 16000) -> tuple[np.ndarray, float]:
    """Decode base64 WAV bytes into float32 mono numpy array at `target_sr` Hz."""
    raw = base64.b64decode(wav_b64)
    with wave.open(io.BytesIO(raw), "rb") as wf:
        sr = wf.getframerate()
        nch = wf.getnchannels()
        sampwidth = wf.getsampwidth()
        frames = wf.readframes(wf.getnframes())

    if sampwidth == 2:
        pcm = np.frombuffer(frames, dtype=np.int16).astype(np.float32) / 32768.0
    elif sampwidth == 4:
        pcm = np.frombuffer(frames, dtype=np.int32).astype(np.float32) / 2147483648.0
    else:
        raise ValueError(f"Unsupported WAV sample width: {sampwidth} bytes")

    if nch > 1:
        pcm = pcm.reshape(-1, nch).mean(axis=1)

    if sr != target_sr and len(pcm) > 0:
        n_out = max(1, int(round(len(pcm) * target_sr / sr)))
        x_old = np.linspace(0.0, 1.0, len(pcm), endpoint=False)
        x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
        pcm = np.interp(x_new, x_old, pcm).astype(np.float32)

    duration_s = len(pcm) / float(target_sr)
    return pcm, duration_s


def _onset_ms(pcm: np.ndarray, sr: int = 16000) -> int | None:
    """First speech, from frame energy (Qwen3-ASR gives no word timestamps)."""
    hop = sr // 100
    n = len(pcm) // hop
    if n < 3:
        return None
    rms = np.sqrt((pcm[: n * hop].reshape(n, hop) ** 2).mean(axis=1) + 1e-12)
    peak = float(rms.max())
    if peak < 1e-3:
        return None
    floor = float(np.percentile(rms, 10))
    hot = rms > max(floor * 3.0, peak * 0.1)
    run = hot[:-2] & hot[1:-1] & hot[2:]  # 30 ms of sustained energy
    idx = np.flatnonzero(run)
    return int(idx[0]) * 10 if len(idx) else None


def _guard_limit(lang: str, other_free_lp: float) -> float:
    base, slope, cap = GUARD[lang]
    return min(cap, base + slope * max(0.0, -other_free_lp))


def _cap(s: str) -> str:
    for i, ch in enumerate(s):
        if ch.isalpha():
            return s[:i] + ch.upper() + s[i + 1 :]
    return s


def _homophone_forms(cleaned: str, homophone_pairs) -> list[str]:
    forms = [cleaned]
    low = cleaned.lower()
    for pair in homophone_pairs or []:
        try:
            a, b = pair[0], pair[1]
        except Exception:
            continue
        if not a or not b:
            continue
        if a.lower() in low:
            forms.append(re.sub(re.escape(a), b, cleaned, flags=re.IGNORECASE))
        elif b.lower() in low:
            forms.append(re.sub(re.escape(b), a, cleaned, flags=re.IGNORECASE))
    return list(dict.fromkeys(forms))[:3]


def _line_forms(line: str, homophone_pairs=None) -> tuple[list[str], list[str]]:
    """Surface forms of a line in Qwen3-ASR's own output style: (primary, extra).

    The model writes sentence case with a final period or question mark, drops ¿/¡, often
    drops the comma before "por favor", and sometimes makes a greeting its own sentence.
    `primary` has one form per spelling (homophones); `extra` the comma / ending variants and
    the line exactly as authored. Every form ends in punctuation: the same words without the
    final mark are scored for free from the same decoder row (see `_plan`).
    """
    cleaned = re.sub(r"\s+", " ", (line or "").strip())
    if not cleaned:
        return [], []
    primary: list[str] = []
    extra: list[str] = []
    for form in _homophone_forms(cleaned, homophone_pairs):
        plain = re.sub(r"[¿¡]", "", form).strip()
        m = re.search(r"[.?!…]+$", plain)
        end = m.group(0)[0] if m else "."
        if end == "…":
            end = "."
        core = _cap(re.sub(r"[\s.?!…,;:]+$", "", plain))
        if not core:
            continue
        no_comma = re.sub(r"\s*,\s*", " ", core)
        split = re.sub(r",\s+(\S)", lambda mm: ". " + mm.group(1).upper(), core)
        primary.append(core + end)
        extra += [no_comma + end, split + end]
        if end != ".":
            extra += [core + ".", no_comma + "."]
        authored = _cap(form)
        extra.append(authored if re.search(r"[.?!]$", authored) else authored + ".")
    primary = list(dict.fromkeys(primary))
    extra = [f for f in dict.fromkeys(extra) if f not in primary]
    return primary, extra


def _surface_variants(line: str, homophone_pairs=None, max_variants: int = 8) -> list[str]:
    primary, extra = _line_forms(line, homophone_pairs)
    return (primary + extra)[:max_variants]


def _bodies(line: str, homophone_pairs=None, max_bodies: int = 2) -> list[str]:
    """Punctuation-free-ending forms for live prefix scoring (with and without commas)."""
    out: list[str] = []
    for form in _surface_variants(line, homophone_pairs):
        body = re.sub(r"[\s.?!…]+$", "", form)
        if body and "¿" not in body and "¡" not in body and body not in out:
            out.append(body)
    return out[:max_bodies]


class _Base:
    """Decoder state after `system + audio + <|im_start|>assistant\\nlanguage`."""

    __slots__ = ("state", "lang_lp", "no_speech")

    def __init__(self, state, lang_lp: dict[str, float]):
        self.state = state  # list[(keys, values)], one per layer, batch 1
        self.lang_lp = lang_lp  # log P of " Spanish" / " English" / " None" as the language
        self.no_speech = lang_lp["none"] > NO_SPEECH_LP


class _Pass:
    """`_Base` + ` <Language><asr_text>`: the KV cache every transcript hypothesis starts from."""

    __slots__ = ("state", "first_lp", "tag")

    def __init__(self, state, first_lp, tag: str):
        self.state = state
        self.first_lp = first_lp  # mx [V] float32 log-probs of the first transcript token
        self.tag = tag  # "es" | "en"


class QwenASR:
    """Thread-safe local Qwen3-ASR 0.6B (MLX) ASR + likelihood steering engine.

    All MLX work (load, inference, unload) is pinned to one dedicated worker thread because
    MLX streams are thread-local; HTTP handler threads only submit to it.
    """

    def __init__(self, model_id: str = DEFAULT_QWEN_MODEL):
        self.model_id = model_id
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="qwen-asr-mlx")
        self._worker_tid: int | None = None
        self._model = None
        self._tok = None
        self._status = "unloaded"  # unloaded | loading | ready | error
        self._error: str | None = None
        self._load_s: float | None = None
        self._ids: dict[str, Any] = {}
        self._enc_cache: dict[str, list[int]] = {}

    # ------------------------------------------------------------------ lifecycle

    def status(self) -> dict[str, Any]:
        return {
            "engine": "qwen3_asr",
            "model": self.model_id,
            "status": self._status,
            "error": self._error,
            "load_s": self._load_s,
            "default_margin": DEFAULT_MARGIN,
        }

    def preload_async(self) -> None:
        if self._status in ("loading", "ready"):
            return
        self._status = "loading"
        self._worker.submit(self._ensure_loaded_safe)

    def _ensure_loaded_safe(self) -> None:
        try:
            self._ensure_loaded_on_worker()
        except Exception:
            pass

    def _ensure_loaded_on_worker(self):
        self._worker_tid = threading.get_ident()
        if self._model is not None:
            return self._model
        self._status = "loading"
        self._error = None
        t0 = time.perf_counter()
        try:
            import mlx.core as mx
            from mlx_audio.stt import load

            path = self.model_id
            if not os.path.isdir(path):
                try:  # already downloaded -> no network round trip
                    from huggingface_hub import snapshot_download

                    path = snapshot_download(self.model_id, local_files_only=True)
                except Exception:
                    path = self.model_id
            model = load(path)
            tok = model._tokenizer
            self._tok = tok
            self._enc_cache = {}

            def one(text: str) -> int:
                ids = tok.encode(text, add_special_tokens=False)
                if len(ids) != 1:
                    raise RuntimeError(f"expected a single token for {text!r}, got {ids}")
                return int(ids[0])

            im_end = one("<|im_end|>")
            eos_all = {int(i) for i in model._eos_token_ids()} | {im_end}
            stop = set(eos_all)
            for p in (".", "?", "!", "...", "…"):
                ids = tok.encode(p, add_special_tokens=False)
                if len(ids) == 1:
                    stop.add(int(ids[0]))
            self._ids = {
                "language": one("language"),
                "asr_text": one("<asr_text>"),
                "eos": im_end,
                "eos_all": eos_all,
                "stop": sorted(stop),
                "es": one(" Spanish"),
                "en": one(" English"),
                "none": one(" None"),
                "post": [int(i) for i in tok.encode("<|audio_end|><|im_end|>\n<|im_start|>assistant\n", add_special_tokens=False)],
            }
            self._model = model
            try:  # warm the kernels so the first real request is not slow
                warm = (np.random.default_rng(0).standard_normal(16000) * 0.05).astype(np.float32)
                base = self._prefill(self._encode_audio(warm), "")
                ps = self._branch(base, "es")
                self._greedy(ps, 4)
                hola = self._encode_text("Hola.")
                self._score([(ps, hola)], [(0, j, t) for j, t in enumerate(hola)])
                del base, ps
                mx.clear_cache()
            except Exception:
                pass
            self._load_s = round(time.perf_counter() - t0, 2)
            self._status = "ready"
            return model
        except Exception as exc:
            self._model = None
            self._tok = None
            self._status = "error"
            self._error = str(exc)
            raise

    def ensure_loaded(self):
        if self._model is not None and threading.get_ident() == self._worker_tid:
            return self._model
        return self._worker.submit(self._ensure_loaded_on_worker).result()

    def unload(self) -> None:
        """Free the model (on the worker thread, where its arrays live). Blocks until done."""
        self._worker.submit(self._unload_on_worker).result()

    def _unload_on_worker(self) -> None:
        self._model = None
        self._tok = None
        self._ids = {}
        self._enc_cache = {}
        gc.collect()
        try:
            import mlx.core as mx

            mx.clear_cache()
        except Exception:
            pass
        gc.collect()
        self._load_s = None
        self._error = None
        self._status = "unloaded"

    # ------------------------------------------------------------------ model primitives

    def _encode_text(self, text: str) -> list[int]:
        ids = self._enc_cache.get(text)
        if ids is None:
            ids = [int(i) for i in self._tok.encode(text, add_special_tokens=False)]
            if len(self._enc_cache) > 8192:
                self._enc_cache.clear()
            self._enc_cache[text] = ids
        return list(ids)

    def _decode(self, ids: list[int]) -> str:
        return self._tok.decode(ids, skip_special_tokens=True).strip()

    def _encode_audio(self, pcm: np.ndarray):
        import mlx.core as mx

        feats, mask, _ = self._model._preprocess_audio(pcm)
        af = self._model.get_audio_features(feats, mask)  # [N, D], ~13 per second
        mx.eval(af)
        return af

    def _logits(self, hidden):
        import mlx.core as mx

        model = self._model
        if model.lm_head is not None:
            return model.lm_head(hidden).astype(mx.float32)
        return model.model.embed_tokens.as_linear(hidden).astype(mx.float32)

    @staticmethod
    def _cache_from(state):
        from mlx_audio.lm.models.cache import KVCache

        caches = []
        for k, v in state:
            c = KVCache()
            c.state = (k, v)
            caches.append(c)
        return caches

    @staticmethod
    def _state_of(cache):
        return [(c.keys[..., : c.offset, :], c.values[..., : c.offset, :]) for c in cache]

    def _prefill(self, af, context: str) -> _Base:
        """Prompt + audio through the decoder once; read the model's language posterior."""
        import mlx.core as mx
        import mlx.nn as nn

        model, ids = self._model, self._ids
        embed = model.model.embed_tokens
        pre = self._encode_text(f"<|im_start|>system\n{context}<|im_end|>\n<|im_start|>user\n<|audio_start|>")
        # the assistant turn always opens with the token `language`, so it joins the prefill
        post = ids["post"] + [ids["language"]]
        e_pre = embed(mx.array(pre))
        emb = mx.concatenate([e_pre, af.astype(e_pre.dtype), embed(mx.array(post))], axis=0)[None]
        cache = model.make_cache()
        hidden = model.model(inputs_embeds=emb, cache=cache)
        lp = nn.log_softmax(self._logits(hidden[:, -1])[0], axis=-1)[mx.array([ids["es"], ids["en"], ids["none"]])]
        state = self._state_of(cache)
        mx.eval(lp, *[a for kv in state for a in kv])
        lp_es, lp_en, lp_none = (float(x) for x in lp.tolist())
        return _Base(state, {"es": lp_es, "en": lp_en, "none": lp_none})

    def _branch(self, base: _Base, tag: str) -> _Pass:
        """Force the language tag: feed ` Spanish<asr_text>` / ` English<asr_text>`."""
        import mlx.core as mx
        import mlx.nn as nn

        cache = self._cache_from(base.state)
        hidden = self._model.model(input_ids=mx.array([[self._ids[tag], self._ids["asr_text"]]]), cache=cache)
        first_lp = nn.log_softmax(self._logits(hidden[:, -1])[0], axis=-1)
        state = self._state_of(cache)
        mx.eval(first_lp, *[a for kv in state for a in kv])
        return _Pass(state, first_lp, tag)

    def _greedy(self, ps: _Pass, max_tokens: int) -> list[int]:
        import mlx.core as mx

        eos_all = self._ids["eos_all"]
        cache = self._cache_from(ps.state)
        out: list[int] = []
        tok = int(mx.argmax(ps.first_lp).item())
        while tok not in eos_all and len(out) < max_tokens:
            out.append(tok)
            hidden = self._model.model(input_ids=mx.array([[tok]]), cache=cache)
            tok = int(mx.argmax(self._logits(hidden[:, -1])[0]).item())
        return out

    def _score(self, rows: list[tuple[_Pass, list[int]]], queries: list[tuple[int, int, int]], pos_chunk: int = 256) -> np.ndarray:
        """Teacher-forced log-probs, all rows in ONE batch that starts from the KV cache.

        rows:    (pass, ids) - the tokens fed after that pass's prompt+audio+tag cache
        queries: (row, pos, token) - log P(token | cache, ids[:pos]) with 0 <= pos <= len(ids)
        Only positions that are queried are projected onto the vocabulary (float32).
        """
        import mlx.core as mx

        out = np.zeros(len(queries), dtype=np.float64)
        if not queries:
            return out
        eos = self._ids["eos"]
        passes: list[_Pass] = []
        for ps, _ in rows:
            if not any(ps is p for p in passes):
                passes.append(ps)
        row_pass = [next(i for i, p in enumerate(passes) if p is ps) for ps, _ in rows]

        # pos 0: straight from each pass's first-token distribution
        q0 = [(n, r, t) for n, (r, pos, t) in enumerate(queries) if pos == 0]
        if q0:
            first = mx.stack([p.first_lp for p in passes])[
                mx.array([row_pass[r] for _, r, _ in q0]), mx.array([t for _, _, t in q0])
            ]
            mx.eval(first)
            out[[n for n, _, _ in q0]] = np.array(first, dtype=np.float64)

        rest = [(n, r, pos, t) for n, (r, pos, t) in enumerate(queries) if pos > 0]
        if not rest:
            return out
        B = len(rows)
        width = max(pos for _, _, pos, _ in rest)
        pad = np.full((B, width), eos, dtype=np.int32)
        for i, (_, ids) in enumerate(rows):
            n = min(len(ids), width)
            pad[i, :n] = ids[:n]

        if len(passes) == 1:
            state = [
                (mx.broadcast_to(k, (B, *k.shape[1:])), mx.broadcast_to(v, (B, *v.shape[1:]))) for k, v in passes[0].state
            ]
        else:
            sel = mx.array(row_pass)
            state = [
                (mx.concatenate([p.state[l][0] for p in passes], axis=0)[sel], mx.concatenate([p.state[l][1] for p in passes], axis=0)[sel])
                for l in range(len(passes[0].state))
            ]
        hidden = self._model.model(input_ids=mx.array(pad), cache=self._cache_from(state))  # [B, width, H]
        flat = hidden.reshape(B * width, hidden.shape[-1])

        slots: dict[int, int] = {}
        for _, r, pos, _ in rest:
            slots.setdefault(r * width + pos - 1, len(slots))
        order = list(slots)
        for start in range(0, len(order), pos_chunk):
            logits = self._logits(flat[mx.array(order[start : start + pos_chunk])])  # [m, V]
            lse = mx.logsumexp(logits, axis=-1)
            mine = [(n, slots[r * width + pos - 1] - start, t) for n, r, pos, t in rest if start <= slots[r * width + pos - 1] < start + pos_chunk]
            li = mx.array([i for _, i, _ in mine])
            got = logits[li, mx.array([t for _, _, t in mine])] - lse[li]
            mx.eval(got)
            out[[n for n, _, _ in mine]] = np.array(got, dtype=np.float64)
        return out

    def _plan(self, text: str) -> tuple[list[int], int | None]:
        """Token ids of a surface form, and where its final punctuation mark starts (if that
        mark is a token of its own): the mark-less variant is then scored from the same row."""
        ids = self._encode_text(text)
        body = re.sub(r"[.?!]$", "", text)
        if body != text:
            b = self._encode_text(body)
            if len(ids) == len(b) + 1 and ids[: len(b)] == b:
                return ids, len(b)
        return ids, None

    def _score_forms(self, ps: _Pass, forms: list[str], extra_rows: list[list[int]] | None = None):
        """Total log-prob (EOS included) of each surface form and of each raw id sequence."""
        eos = self._ids["eos"]
        rows, queries, spans = [], [], []
        for text in forms:
            ids, alt = self._plan(text)
            r = len(rows)
            rows.append((ps, ids))
            q0 = len(queries)
            queries += [(r, j, t) for j, t in enumerate(ids)] + [(r, len(ids), eos)]
            if alt is not None:
                queries.append((r, alt, eos))
            spans.append((q0, len(ids), alt))
        raw_spans = []
        for ids in extra_rows or []:
            r = len(rows)
            rows.append((ps, ids))
            raw_spans.append((len(queries), len(ids)))
            queries += [(r, j, t) for j, t in enumerate(ids)] + [(r, len(ids), eos)]
        lp = self._score(rows, queries)
        form_scores = []
        for q0, n, alt in spans:
            full = float(lp[q0 : q0 + n + 1].sum())
            if alt is not None:
                full = max(full, float(lp[q0 : q0 + alt].sum() + lp[q0 + n + 1]))
            form_scores.append(full)
        raw_scores = [float(lp[q0 : q0 + n + 1].sum()) for q0, n in raw_spans]
        return form_scores, raw_scores

    def _primary_tag(self, base: _Base, lang: str | None) -> tuple[str, bool]:
        """Which language tag to force, and whether it is the expected language."""
        detected = "es" if base.lang_lp["es"] >= base.lang_lp["en"] else "en"
        if lang == "es":
            return "es", True
        if lang == "en":
            # a forced English tag makes the model TRANSLATE speech it hears as Spanish
            return detected, detected == "en"
        return detected, True

    def _guard_needed(self, base: _Base, lang: str | None, tag: str) -> str | None:
        """The other language's tag, when the model finds that language plausible for this audio."""
        if lang not in _LANG_NAMES or tag != lang:
            return None
        other = "en" if lang == "es" else "es"
        return other if base.lang_lp[other] > GUARD_SKIP_LP else None

    # ------------------------------------------------------------------ live partials

    def transcribe_partial(
        self,
        wav_b64: str,
        *,
        lang: str | None = None,
        expected_lines: list[str] | None = None,
        homophone_pairs: list[tuple[str, str]] | None = None,
        margin: float | None = None,
    ) -> dict[str, Any]:
        """Fast live transcript of the audio so far, steered and kept in the expected language."""
        return self._worker.submit(
            self._partial_on_worker, wav_b64, lang, expected_lines, homophone_pairs, margin
        ).result()

    def _prefix_rows(self, ps: _Pass, cands: list[list[int]], free_ids: list[int]):
        """For each candidate, score[u-1] = log P(first u tokens, then the transcript ends);
        plus the free transcript's total log-prob (EOS included)."""
        eos, stop = self._ids["eos"], self._ids["stop"]
        rows = [(ps, free_ids)] + [(ps, ids) for ids in cands]
        queries = [(0, j, t) for j, t in enumerate(free_ids)] + [(0, len(free_ids), eos)]
        n_free = len(queries)
        for r, ids in enumerate(cands, start=1):
            queries += [(r, j, t) for j, t in enumerate(ids)]
            queries += [(r, u, s) for u in range(1, len(ids) + 1) for s in stop]
        lp = self._score(rows, queries)
        free_lp = float(lp[:n_free].sum())
        out, q = [], n_free
        for ids in cands:
            n = len(ids)
            cum = np.cumsum(lp[q : q + n])
            st = lp[q + n : q + n + n * len(stop)].reshape(n, len(stop))
            out.append(cum + np.logaddexp.reduce(st, axis=1))
            q += n + n * len(stop)
        return out, free_lp

    def _partial_on_worker(self, wav_b64, lang, expected_lines, homophone_pairs, margin) -> dict[str, Any]:
        import mlx.core as mx

        self._ensure_loaded_on_worker()
        lang = lang if lang in _LANG_NAMES else None
        dial = DEFAULT_MARGIN if margin is None else max(0.0, float(margin))
        eff = dial / 6.0 * QWEN_BALANCED_NATS * PARTIAL_MARGIN_FACTOR
        t0 = time.perf_counter()

        def done(text: str, free: str, steered: bool) -> dict[str, Any]:
            return {"text": text, "free_text": free, "steered": steered, "ms": round((time.perf_counter() - t0) * 1000)}

        pcm, _ = _decode_wav_b64(wav_b64)
        if len(pcm) < 3200:  # < 0.2 s
            return {"text": "", "free_text": "", "steered": False, "ms": 0}
        pcm = pcm[: int(MAX_AUDIO_S * 16000)]
        try:
            base = self._prefill(self._encode_audio(pcm), "")
            if base.no_speech:
                return done("", "", False)
            tag, locked = self._primary_tag(base, lang)
            ps = self._branch(base, tag)
            max_tokens = min(96, 16 + int(len(pcm) / 16000 * 10))
            free_ids = self._greedy(ps, max_tokens)
            free_text = self._decode(free_ids)
            if not free_text:
                return done("", "", False)
            if not locked:
                eff = min(eff, OFF_LANGUAGE_NATS)

            cands: list[tuple[str, list[int]]] = []
            if eff > 0:
                lines = list(dict.fromkeys(x.strip() for x in (expected_lines or []) if x and x.strip()))[:10]
                for line in lines:
                    for body in _bodies(line, homophone_pairs):
                        ids = self._encode_text(body)
                        if ids:
                            cands.append((line, ids, len(ids)))
                # the audio so far cannot hold many more tokens than the model heard in it
                horizon = len(free_ids) + 4
                cands = [(line, ids[:horizon], n) for line, ids, n in cands]
            if not cands:
                return done(free_text, free_text, False)

            scores, base_lp = self._prefix_rows(ps, [ids for _, ids, _ in cands], free_ids)
            best = None  # (score, line, ids, u, full length)
            for (line, ids, n_full), row in zip(cands, scores):
                u = int(np.argmax(row)) + 1
                # take the whole line as soon as it explains the audio about as well as its best prefix
                if len(ids) == n_full and row[-1] >= row[u - 1] - 1.0:
                    u = n_full
                if best is None or row[u - 1] > best[0]:
                    best = (float(row[u - 1]), line, ids, u, n_full)

            text, steered = free_text, False
            if best is not None and best[0] >= base_lp - eff:
                _, line, ids, u, n_full = best
                if u >= n_full:
                    shown = line
                else:
                    part = self._tok.decode(ids[:u], skip_special_tokens=True)
                    nxt = self._tok.decode(ids[u : u + 1], skip_special_tokens=True)
                    n_words = len(part.split())
                    if nxt and not nxt[0].isspace() and nxt[0] not in ",.;:?!":
                        n_words -= 1  # the last word is still being spoken
                    # a one-word fragment of a longer line is too little evidence to show
                    shown = " ".join(line.split()[:n_words]).rstrip(" ,;:") if n_words >= 2 else ""
                if shown and shown.strip().lower() != free_text.strip().lower():
                    # translation guard: the same prefix must also be plausible when the model
                    # is told the audio is in the other language (see _transcribe_on_worker)
                    other = self._guard_needed(base, lang, tag)
                    if other is not None:
                        gps = self._branch(base, other)
                        g_free = self._greedy(gps, max_tokens)
                        g_rows, g_base = self._prefix_rows(gps, [ids[:u], free_ids], g_free)
                        g_base = max(g_base, float(g_rows[1][-1]))
                        if float(g_rows[0][-1]) < g_base - _guard_limit(lang, g_base):
                            shown = ""
                    if shown:
                        text, steered = shown, True
                elif shown:
                    text = shown
            return done(text, free_text, steered)
        finally:
            mx.clear_cache()

    # ------------------------------------------------------------------ final transcript

    def transcribe(
        self,
        wav_b64: str,
        *,
        expected_lines: list[str] | None = None,
        confusables: list[str] | None = None,
        boost_phrases: list[str] | None = None,
        homophone_pairs: list[tuple[str, str]] | None = None,
        margin: float | None = None,
        lead: float = 0.0,
        enable_boost_proposal: bool = True,
        lang: str | None = None,
    ) -> dict[str, Any]:
        """Transcribe base64 WAV with optional likelihood steering (pinned to the MLX worker thread)."""
        return self._worker.submit(
            self._transcribe_on_worker,
            wav_b64,
            expected_lines=expected_lines,
            confusables=confusables,
            boost_phrases=boost_phrases,
            homophone_pairs=homophone_pairs,
            margin=margin,
            lead=lead,
            enable_boost_proposal=enable_boost_proposal,
            lang=lang,
        ).result()

    def _transcribe_on_worker(
        self,
        wav_b64: str,
        *,
        expected_lines=None,
        confusables=None,
        boost_phrases=None,
        homophone_pairs=None,
        margin=None,
        lead: float = 0.0,
        enable_boost_proposal: bool = True,
        lang=None,
    ) -> dict[str, Any]:
        import mlx.core as mx

        self._ensure_loaded_on_worker()
        lang = lang if lang in _LANG_NAMES else None
        dial = DEFAULT_MARGIN if margin is None else max(0.0, float(margin))
        scale = QWEN_BALANCED_NATS / 6.0  # Qwen nats per dial unit
        eff = dial * scale
        t0 = time.perf_counter()

        pcm, duration_s = _decode_wav_b64(wav_b64)
        res: dict[str, Any] = {
            "text": "",
            "free_text": "",
            "steered": False,
            "matched_kind": "empty",
            "decoy_blocked": False,
            "best_decoy": None,
            "translation_blocked": False,
            "gap": None,
            "gap_nats": None,
            "guard_gap_nats": None,
            "free_logp": None,
            "best_expected": None,
            "best_expected_gap": None,
            "candidates_scored": 0,
            "lang": lang,
            "lang_tag": None,
            "lang_logp": None,
            "lang_penalty": 0.0,
            "foreign_words": [],
            "margin": dial,
            "margin_nats": round(eff, 3),
            "ms": 0,
            "audio_s": round(duration_s, 2),
            "onset_ms": None,
            "words": [],
            "model": self.model_id,
            "cost": 0.0,
        }

        def done() -> dict[str, Any]:
            res["ms"] = round((time.perf_counter() - t0) * 1000)
            return res

        if len(pcm) < 1600:  # < 0.1 s
            return done()
        pcm = pcm[: int(MAX_AUDIO_S * 16000)]
        max_tokens = min(128, 16 + int(len(pcm) / 16000 * 10))

        try:
            af = self._encode_audio(pcm)
            base = self._prefill(af, "")
            res["lang_logp"] = {k: round(v, 2) for k, v in base.lang_lp.items()}
            if base.no_speech:
                return done()
            tag, locked = self._primary_tag(base, lang)
            res["lang_tag"] = tag
            ps = self._branch(base, tag)
            free_ids = self._greedy(ps, max_tokens)
            free_text = self._decode(free_ids)
            res["text"] = res["free_text"] = free_text
            if not free_text:
                return done()
            res["matched_kind"] = "free"
            res["gap"] = res["gap_nats"] = 0.0
            res["onset_ms"] = _onset_ms(pcm)
            res["foreign_words"] = foreign_words(free_text, lang) if lang else []

            def lang_cost(text: str) -> float:
                if not lang or not locked or LANG_WORD_PENALTY <= 0:
                    return 0.0
                return LANG_WORD_PENALTY * min(LANG_PENALTY_CAP_WORDS, len(foreign_words(text, lang)))

            expected_clean = list(dict.fromkeys(s.strip() for s in (expected_lines or []) if s and s.strip()))[:30]
            decoy_clean = list(dict.fromkeys(s.strip() for s in (confusables or []) if s and s.strip()))[:12]
            phrases = list(dict.fromkeys(p.strip() for p in (boost_phrases or []) if p and len(p.strip()) >= 2))[:60]
            want_proposal = bool(enable_boost_proposal and phrases)
            if eff <= 0.0 or (not expected_clean and not want_proposal):
                return done()
            if not locked:
                # expected English, but the model hears Spanish: only an (almost) identical
                # transcript may be steered, never a translation
                eff = min(eff, OFF_LANGUAGE_NATS)
                res["margin_nats"] = round(eff, 3)

            # ---- stage 1: free ids + the primary form of every line, one batch from the cache
            cand: list[dict[str, Any]] = []
            for kind, lines in (("expected", expected_clean), ("decoy", decoy_clean)):
                for line in lines:
                    primary, extra = _line_forms(line, homophone_pairs)
                    if primary:
                        cand.append({"kind": kind, "line": line, "primary": primary, "extra": extra, "lp": -math.inf})
            forms = [(c, f) for c in cand for f in c["primary"]]
            f_scores, raw = self._score_forms(ps, [f for _, f in forms], [free_ids])
            n_scored = len(forms) + 1
            for (c, _), s in zip(forms, f_scores):
                c["lp"] = max(c["lp"], s)
            free_penalty = lang_cost(free_text)
            free_lp = raw[0] - free_penalty
            res["free_logp"] = round(free_lp, 3)
            res["lang_penalty"] = round(free_penalty, 2)

            # ---- stage 2: comma / ending / authored variants, only for lines still in the race
            def refine(kind: str, keep: int) -> None:
                pool = sorted((c for c in cand if c["kind"] == kind), key=lambda c: -c["lp"])
                if not pool:
                    return
                top = pool[0]["lp"]
                chosen = [c for c in pool[:keep] if c["lp"] >= top - REFINE_NATS and c["extra"]]
                forms2 = [(c, f) for c in chosen for f in c["extra"][:5]]
                if not forms2:
                    return
                s2, _ = self._score_forms(ps, [f for _, f in forms2])
                nonlocal n_scored
                n_scored += len(forms2)
                for (c, _), s in zip(forms2, s2):
                    c["lp"] = max(c["lp"], s)

            refine("expected", 4)
            refine("decoy", 2)
            expected_scored = sorted(((c["lp"], c["line"], c) for c in cand if c["kind"] == "expected"), key=lambda x: -x[0])
            decoy_scored = sorted(((c["lp"], c["line"]) for c in cand if c["kind"] == "decoy"), key=lambda x: -x[0])
            best_decoy_lp = decoy_scored[0][0] if decoy_scored else -math.inf

            guard_pass: list[Any] = []  # lazily: [_Pass, guard free ids]

            def guard_gap(forms_: list[str], ids_: list[int] | None = None) -> tuple[float, float] | None:
                """How the hypothesis fares when the model is told the audio is in the OTHER
                language: log P(hyp) - log P(best free transcript), under that tag. Under its own
                tag the model happily writes a translation of what was said; under the other
                tag it does not, so a translation collapses here while accented speech holds up.
                Returns (gap, allowed shortfall)."""
                other = self._guard_needed(base, lang, tag)
                if other is None:
                    return None
                if not guard_pass:
                    gps = self._branch(base, other)
                    guard_pass.extend([gps, self._greedy(gps, max_tokens)])
                gps, g_free = guard_pass
                fs, rs = self._score_forms(gps, forms_, [g_free, free_ids] + ([ids_] if ids_ else []))
                hyp = max(fs + rs[2:])
                top = max(rs[0], rs[1])
                return hyp - top, _guard_limit(lang, top)

            matched = False
            if expected_scored:
                best_lp, best_line, best_c = expected_scored[0]
                runner_up = expected_scored[1][0] if len(expected_scored) > 1 else -math.inf
                gap = best_lp - free_lp
                res["best_expected"] = best_line
                res["best_expected_gap"] = round(gap / scale, 3)
                res["gap"] = round(gap / scale, 3)
                res["gap_nats"] = round(gap, 3)
                if best_decoy_lp > best_lp + 0.25:
                    # the audio fits a semantic-contrast decoy better than any expected line
                    res["decoy_blocked"] = True
                    res["best_decoy"] = decoy_scored[0][1]
                elif gap >= -eff and (lead <= 0.0 or (best_lp - runner_up) >= lead * scale):
                    same = best_line.strip().lower() == free_text.strip().lower()
                    g = None if same and lang != "en" else guard_gap(best_c["primary"] + best_c["extra"][:5])
                    if g is not None:
                        res["guard_gap_nats"] = round(g[0], 3)
                        res["guard_limit_nats"] = round(-g[1], 3)
                    if g is not None and g[0] < -g[1]:
                        res["translation_blocked"] = True
                        # report a gap that is consistent with "steer iff gap >= -margin"
                        res["gap"] = round(min(gap, g[0] + g[1] - eff - 0.001) / scale, 3)
                    else:
                        matched = True
                        res["text"] = best_line
                        res["steered"] = not same
                        res["matched_kind"] = "expected"

            # ---- open-slot proposal: decode once more with the scene vocabulary as context,
            # then score that transcript under the context-free cache like any other line.
            if not matched and not res["decoy_blocked"] and want_proposal and locked:
                try:
                    cps = self._branch(self._prefill(af, ", ".join(phrases)), tag)
                    prop_ids = self._greedy(cps, min(max_tokens, 2 * len(free_ids) + 6))
                    del cps
                    prop_text = self._decode(prop_ids) if prop_ids else ""
                    if prop_text and prop_ids != free_ids:
                        _, raw_p = self._score_forms(ps, [], [prop_ids])
                        n_scored += 1
                        p_lp = raw_p[0] - lang_cost(prop_text)
                        p_gap = p_lp - free_lp
                        res["boost_proposal"] = prop_text
                        res["boost_gap"] = round(p_gap / scale, 3)
                        if p_gap >= -(eff * 0.75) and p_lp >= best_decoy_lp:
                            g = guard_gap([], prop_ids)
                            if g is not None and g[0] < -g[1]:
                                res["translation_blocked"] = True
                            else:
                                res["text"] = prop_text
                                res["steered"] = prop_text.strip().lower() != free_text.strip().lower()
                                res["matched_kind"] = "boosted"
                                res["gap"] = round(p_gap / scale, 3)
                                res["gap_nats"] = round(p_gap, 3)
                except Exception:
                    pass  # never fail transcription because the proposal errored
            res["candidates_scored"] = n_scored
            return done()
        finally:
            mx.clear_cache()


# Singleton engine shared across HTTP handler threads
ENGINE = QwenASR()
