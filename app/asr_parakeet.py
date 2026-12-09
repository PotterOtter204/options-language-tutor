"""NVIDIA Parakeet TDT 0.6B v3 local ASR engine with exact TDT likelihood steering.

Adapts the likelihood-steering method from `steering_method.txt` (originally written for
LFM3-Omni) directly to NVIDIA Parakeet's FastConformer-TDT architecture via `parakeet-mlx`:

1. Encode audio ONCE into acoustic frames `features` (`[1, T, D_enc]`, 80 ms/frame).
2. Decode free transcript (`free_tokens`, `free_text`, word-level timestamps + onset).
3. If steering is active (`margin > 0`) and expected lines / boost phrases are supplied:
   - Expand expected lines (+ optional homophone pairs) and semantic-contrast `confusables`
     (decoys) into surface variants (casing, commas, Spanish ¿/¡ and terminal punctuation).
   - Optionally generate one gently keyword-boosted beam candidate via `parakeet_mlx.boost`
     so valid open-slot Spanish phrasings not in the fixed expected list are also proposed.
   - Run ONE vectorized pass of `model.decoder` + `model.joint` and exact float32 TDT
     Forward DP (`log P(y | features)`) over `[free_tokens, *expected_variants,
     *decoy_variants, boosted_proposal]`, scoring `free_tokens` with identical numerics.
   - Decoy guard: if any semantic-contrast decoy beats the best expected line, do NOT
     steer into the expected line (prevents flipping e.g. "tres" into "dos" or
     "para aquí" into "para llevar").
   - Gap decision: let `gap = logp(best) - logp(free_tokens)`.
     If `gap >= -margin` (and optional runner-up `lead` is satisfied): output steered text;
     otherwise output the honest free transcript.

Zero ffmpeg dependency: decodes 16 kHz mono 16-bit WAV directly from base64 bytes.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import base64
import io
import math
import os
import re
import threading
import time
import unicodedata
import wave
from typing import Any

import numpy as np

from lang_lex import foreign_words, penalty_words

# Language lock: each word of a hypothesis that belongs only to the other language costs this
# many nats (capped), and such words are down-weighted inside the alternate beam decode.
LANG_WORD_PENALTY = float(os.environ.get("ASR_LANG_WORD_PENALTY", "5.0"))
LANG_PENALTY_CAP_WORDS = 4
LANG_BEAM_WEIGHT = -4.0

DEFAULT_PARAKEET_MODEL = os.environ.get("PARAKEET_MODEL", "mlx-community/parakeet-tdt-0.6b-v3")
DEFAULT_MARGIN = float(os.environ.get("ASR_STEERING_MARGIN", "6.0"))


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
        # Linear resampling fallback if a client sends non-16kHz audio
        n_out = max(1, int(round(len(pcm) * target_sr / sr)))
        x_old = np.linspace(0.0, 1.0, len(pcm), endpoint=False)
        x_new = np.linspace(0.0, 1.0, n_out, endpoint=False)
        pcm = np.interp(x_new, x_old, pcm).astype(np.float32)

    duration_s = len(pcm) / float(target_sr)
    return pcm, duration_s


def _surface_variants(line: str, homophone_pairs: list[tuple[str, str]] | None = None, max_variants: int = 8) -> list[str]:
    """Generate punctuation / casing / comma surface variants (cf. steering_method.txt).

    Parakeet TDT v3 is cased and punctuated and includes ¿/¡ in its vocabulary, so the same
    spoken utterance can split probability across punctuation/casing variants.
    """
    cleaned = re.sub(r"\s+", " ", (line or "").strip())
    if not cleaned:
        return []

    base_forms = [cleaned]
    if homophone_pairs:
        low = cleaned.lower()
        for a, b in homophone_pairs:
            if a.lower() in low:
                base_forms.append(re.sub(re.escape(a), b, cleaned, flags=re.IGNORECASE))
            elif b.lower() in low:
                base_forms.append(re.sub(re.escape(b), a, cleaned, flags=re.IGNORECASE))

    out: list[str] = []
    seen: set[str] = set()

    def add(s: str):
        s = re.sub(r"\s+", " ", s).strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)

    for form in base_forms[:3]:
        add(form)
        is_q = form.endswith("?") or "¿" in form
        is_ex = form.endswith("!") or "¡" in form
        core = re.sub(r"^[¿¡\s]+", "", form)
        core = re.sub(r"\s*[.?!…]+\s*$", "", core).strip()
        if not core:
            continue
        no_comma = re.sub(r"\s*,\s*", " ", core)
        bodies = list(dict.fromkeys([core, no_comma]))
        # Priority surface forms covering punctuated, unpunctuated, and lowercase
        if is_q:
            for b in bodies:
                add(f"¿{b}?")
                add(f"{b}?")
                add(b)
                add(b.lower())
        elif is_ex:
            for b in bodies:
                add(f"¡{b}!")
                add(f"{b}!")
                add(f"{b}.")
                add(b)
        else:
            for b in bodies:
                add(f"{b}.")
                add(b)
                add(b.lower())
        if len(out) >= max_variants:
            break

    return out[:max_variants]


class VocabEncoder:
    """Fast deterministic SentencePiece encoder directly over Parakeet's 8192-token vocabulary."""

    def __init__(self, vocabulary: list[str]):
        self.vocab = vocabulary
        self.piece_to_id: dict[str, int] = {}
        self.max_len = 1
        for idx, tok in enumerate(vocabulary):
            if not tok or (tok.startswith("<") and tok.endswith(">")):
                continue
            self.piece_to_id[tok] = idx
            if len(tok) > self.max_len:
                self.max_len = len(tok)
        self._cache: dict[str, list[int]] = {}

    def encode(self, text: str) -> list[int]:
        """Segment text into Parakeet token IDs using exact SentencePiece BPE merge-order.

        In Parakeet TDT v3's 8192-token BPE vocabulary, token indices reflect BPE merge priority
        (lower index = higher priority merge). Starting from characters on the SentencePiece
        `▁`-prefixed string and repeatedly merging the adjacent pair with the lowest vocab ID
        reproduces Parakeet's native training tokenization identically.
        """
        cached = self._cache.get(text)
        if cached is not None:
            return list(cached)

        s = re.sub(r"\s+", " ", text.strip())
        if not s:
            return []
        sp = "▁" + s.replace(" ", "▁")
        piece_to_id = self.piece_to_id

        syms = list(sp)
        while len(syms) > 1:
            best_rank: int | None = None
            best_idx = -1
            for i in range(len(syms) - 1):
                rank = piece_to_id.get(syms[i] + syms[i + 1])
                if rank is not None and (best_rank is None or rank < best_rank):
                    best_rank = rank
                    best_idx = i
            if best_idx == -1:
                break
            syms[best_idx : best_idx + 2] = [syms[best_idx] + syms[best_idx + 1]]

        ids: list[int] = []
        for sym in syms:
            tid = piece_to_id.get(sym)
            if tid is None:
                tid = piece_to_id.get(sym.lower())
            if tid is None:
                ac = unicodedata.normalize("NFD", sym)[0]
                tid = piece_to_id.get(ac) or piece_to_id.get(ac.lower())
            if tid is not None:
                ids.append(tid)

        if len(self._cache) < 4096:
            self._cache[text] = ids
        return list(ids)


def _tdt_forward_logp(
    blank_lp: np.ndarray,
    emit_lp: np.ndarray,
    dur_lp: np.ndarray,
    blank_dur_lp: np.ndarray,
    lengths: list[int],
    durations: list[int],
    return_prefix: bool = False,
) -> np.ndarray:
    """Exact TDT forward-algorithm log-likelihood log P(y | enc) in float32.

    Shapes:
      blank_lp:     [B, T, U+1]
      emit_lp:      [B, T, U]
      dur_lp:       [B, T, U+1, D]        (log_softmax over all durations)
      blank_dur_lp: [B, T, U+1, D_pos]    (log_softmax over d > 0 durations)
      lengths:      list of length B with each sequence's U_b <= U
    Returns:
      scores:       [B] float64 log-likelihoods
    """
    B, T, U_plus_1 = blank_lp.shape
    U = U_plus_1 - 1
    alpha = np.full((B, T + 1, U_plus_1), -np.inf, dtype=np.float32)
    alpha[:, 0, 0] = 0.0

    d0_idx = durations.index(0) if 0 in durations else None
    pos_durs = [(idx, pos_i, d) for pos_i, (idx, d) in enumerate((i, dv) for i, dv in enumerate(durations) if dv > 0)]

    for t in range(T):
        # 1. Zero-duration label emissions at frame t (topological u = 0 .. U-1)
        if d0_idx is not None and U > 0:
            for u in range(U):
                cand = alpha[:, t, u] + emit_lp[:, t, u] + dur_lp[:, t, u, d0_idx]
                alpha[:, t, u + 1] = np.logaddexp(alpha[:, t, u + 1], cand)

        # 2. Positive-duration blank and label transitions (t -> min(t + d, T))
        for d_idx, pos_i, d in pos_durs:
            t_next = t + d if (t + d) < T else T
            # Blank: (t, u) -> (t_next, u)
            b_cand = alpha[:, t, :] + blank_lp[:, t, :] + blank_dur_lp[:, t, :, pos_i]
            alpha[:, t_next, :] = np.logaddexp(alpha[:, t_next, :], b_cand)
            # Label: (t, u) -> (t_next, u + 1)
            if U > 0:
                l_cand = alpha[:, t, :-1] + emit_lp[:, t, :] + dur_lp[:, t, :-1, d_idx]
                alpha[:, t_next, 1:] = np.logaddexp(alpha[:, t_next, 1:], l_cand)

    if return_prefix:
        # [B, U+1]: log P(first u tokens | all audio so far), for live prefix steering
        return alpha[:, T, :].astype(np.float64)
    scores = np.array([float(alpha[i, T, lengths[i]]) for i in range(B)], dtype=np.float64)
    return scores


class ParakeetASR:
    """Thread-safe local NVIDIA Parakeet TDT 0.6B v3 ASR + Likelihood Steering engine.

    All MLX operations (model loading and inference) are pinned to a single dedicated
    worker thread because MLX streams (e.g. Stream(cpu, 1) / Metal GPU stream) are
    thread-local and cannot be shared across ThreadingHTTPServer request threads.
    """

    def __init__(self, model_id: str = DEFAULT_PARAKEET_MODEL):
        self.model_id = model_id
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="parakeet-mlx")
        self._worker_tid: int | None = None
        self._model = None
        self._encoder: VocabEncoder | None = None
        self._status = "unloaded"  # unloaded | loading | ready | error
        self._error: str | None = None
        self._load_s: float | None = None
        self._machines: dict[tuple, Any] = {}

    def status(self) -> dict[str, Any]:
        return {
            "engine": "nvidia_parakeet_tdt",
            "model": self.model_id,
            "status": self._status,
            "error": self._error,
            "load_s": self._load_s,
            "default_margin": DEFAULT_MARGIN,
        }

    def preload_async(self) -> None:
        if self._status in ("loading", "ready"):
            return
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
            from parakeet_mlx import from_pretrained
            model = from_pretrained(self.model_id)
            self._model = model
            self._encoder = VocabEncoder(model.vocabulary)
            self._load_s = round(time.perf_counter() - t0, 2)
            self._status = "ready"
            return model
        except Exception as exc:
            self._status = "error"
            self._error = str(exc)
            raise

    def unload(self) -> None:
        """Free the model (blocks until done). The engine loads again on next use."""
        def drop():
            import gc
            self._model = None
            self._encoder = None
            self._machines.clear()
            self._status = "unloaded"
            gc.collect()
            try:
                import mlx.core as mx
                mx.clear_cache()
            except Exception:
                pass
        self._worker.submit(drop).result()

    def ensure_loaded(self):
        if self._model is not None and threading.get_ident() == self._worker_tid:
            return self._model
        return self._worker.submit(self._ensure_loaded_on_worker).result()

    def _score_batch(self, features, seqs: list[list[int]], batch_chunk: int = 24, prefix: bool = False) -> list:
        """Score a list of token-ID sequences against pre-encoded acoustic `features`."""
        import mlx.core as mx
        import mlx.nn as nn

        model = self._model
        vocab_size = len(model.vocabulary)
        durations = list(model.durations)
        pos_indices = [i for i, d in enumerate(durations) if d > 0]
        pred_hidden = model.decoder.pred_hidden
        embed = model.decoder.prediction["embed"]
        dec_rnn = model.decoder.prediction["dec_rnn"]

        all_scores: list[float] = []
        for start in range(0, len(seqs), batch_chunk):
            chunk = seqs[start : start + batch_chunk]
            B = len(chunk)
            lengths = [len(s) for s in chunk]
            U_max = max(lengths) if lengths else 0

            bos = mx.zeros((B, 1, pred_hidden), dtype=features.dtype)
            if U_max > 0:
                padded = np.zeros((B, U_max), dtype=np.int32)
                for i, s in enumerate(chunk):
                    if s:
                        padded[i, : len(s)] = s
                tok_mx = mx.array(padded)
                tok_emb = embed(tok_mx).astype(features.dtype)
                dec_in = mx.concatenate([bos, tok_emb], axis=1)  # [B, U_max + 1, pred_hidden]
            else:
                padded = np.zeros((B, 0), dtype=np.int32)
                dec_in = bos

            # Run prediction LSTM layers directly in batch-first [B, U_max + 1, D] layout
            # (mlx.nn.LSTM iterates over axis -2, so axis 0 is batch — avoids parakeet_mlx.rnnt.LSTM's
            # batch_first transpose which only works for B == 1).
            pred_out = dec_in
            for lstm_layer in dec_rnn.lstm:
                pred_out, _ = lstm_layer(pred_out)
            pred_out = pred_out.astype(features.dtype)

            enc_rep = mx.broadcast_to(features, (B, features.shape[1], features.shape[2]))
            joint_out = model.joint(enc_rep, pred_out)  # [B, T, U_max + 1, V + 1 + D]

            tok_logits = joint_out[..., : vocab_size + 1].astype(mx.float32)
            dur_logits = joint_out[..., vocab_size + 1 :].astype(mx.float32)

            tok_lp = nn.log_softmax(tok_logits, axis=-1)
            dur_lp = nn.log_softmax(dur_logits, axis=-1)
            pos_dur_logits = mx.stack([dur_logits[..., i] for i in pos_indices], axis=-1)
            blank_dur_lp = nn.log_softmax(pos_dur_logits, axis=-1)

            blank_lp = tok_lp[..., vocab_size]  # [B, T, U_max + 1]
            if U_max > 0:
                # Gather emitted token log-probs at each u = 0..U_max-1
                gather_idx = mx.broadcast_to(
                    mx.expand_dims(mx.expand_dims(tok_mx, axis=1), axis=-1),
                    (B, features.shape[1], U_max, 1),
                )
                emit_lp = mx.take_along_axis(tok_lp[:, :, :-1, :], gather_idx, axis=-1)[..., 0]
                mx.eval(blank_lp, emit_lp, dur_lp, blank_dur_lp)
                emit_np = np.array(emit_lp, dtype=np.float32)
            else:
                mx.eval(blank_lp, dur_lp, blank_dur_lp)
                emit_np = np.zeros((B, features.shape[1], 0), dtype=np.float32)

            blank_np = np.array(blank_lp, dtype=np.float32)
            dur_np = np.array(dur_lp, dtype=np.float32)
            bdur_np = np.array(blank_dur_lp, dtype=np.float32)

            chunk_scores = _tdt_forward_logp(blank_np, emit_np, dur_np, bdur_np, lengths, durations, return_prefix=prefix)
            if prefix:
                all_scores.extend(chunk_scores[i, : lengths[i] + 1] for i in range(B))
            else:
                all_scores.extend(chunk_scores.tolist())

        return all_scores

    def _machine(self, boost_phrases: list[str], weight: float, lang: str | None):
        """Booster state machine: scene phrases up, other-language words down. Cached, because the
        per-state token tables it builds are expensive and identical from turn to turn."""
        from parakeet_mlx import boost

        phrases = tuple(dict.fromkeys(p.strip().lower() for p in boost_phrases if p and len(p.strip()) >= 2))[:60]
        key = (phrases, weight, lang)
        machine = self._machines.get(key)
        if machine is None:
            weights: dict[str, float] = {}
            if lang:
                for w in penalty_words(lang):
                    weights[w] = LANG_BEAM_WEIGHT
            for p in phrases:
                weights[p] = weight
            if not weights:
                return None
            machine = boost.lift(boost.premap(str.lower, boost.words(weights)), self._model.vocabulary)
            if len(self._machines) > 24:
                self._machines.pop(next(iter(self._machines)))
            self._machines[key] = machine
        return machine

    def _boosted_beam_proposal(
        self, features, lengths, boost_phrases: list[str], weight: float = 1.6, lang: str | None = None
    ) -> tuple[str, list[int]] | None:
        """One beam hypothesis with scene keywords boosted and other-language words down-weighted."""
        from parakeet_mlx.parakeet import Beam, DecodingConfig

        machine = self._machine(boost_phrases, weight, lang)
        if machine is None:
            return None
        cfg = DecodingConfig(decoding=Beam(beam_size=4, duration_reward=0.7, booster=machine))
        toks_batch, _ = self._model.decode(features, lengths, config=cfg)
        toks = toks_batch[0] if toks_batch else []
        if not toks:
            return None
        from parakeet_mlx import tokenizer
        text = tokenizer.decode([t.id for t in toks], self._model.vocabulary).strip()
        return text, [int(t.id) for t in toks]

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

    def _partial_on_worker(
        self,
        wav_b64: str,
        lang: str | None,
        expected_lines: list[str] | None,
        homophone_pairs: list[tuple[str, str]] | None,
        margin: float | None,
    ) -> dict[str, Any]:
        """Live steering: the audio so far is a *prefix* of the utterance, so each expected line is
        scored at every prefix length (the forward lattice gives all of them at once). The best
        prefix of the best line replaces the free transcript when it is within the margin."""
        import mlx.core as mx
        from parakeet_mlx import tokenizer
        from parakeet_mlx.audio import get_logmel
        from parakeet_mlx.parakeet import DecodingConfig, Greedy

        model = self._ensure_loaded_on_worker()
        eff_margin = DEFAULT_MARGIN if margin is None else max(0.0, float(margin))
        t0 = time.perf_counter()
        pcm, _ = _decode_wav_b64(wav_b64, target_sr=model.preprocessor_config.sample_rate)
        if len(pcm) < model.preprocessor_config.hop_length * 20:
            return {"text": "", "ms": 0}
        mel = get_logmel(mx.array(pcm, dtype=mx.float32), model.preprocessor_config)
        features, feat_lengths = model.encoder(mel)
        mx.eval(features, feat_lengths)
        toks_batch, _ = model.decode(features, feat_lengths, config=DecodingConfig(decoding=Greedy()))
        toks = toks_batch[0] if toks_batch else []
        free_ids = [int(t.id) for t in toks]
        text = tokenizer.decode(free_ids, model.vocabulary).strip() if toks else ""
        free_text = text
        if not text:
            return {"text": "", "ms": round((time.perf_counter() - t0) * 1000)}

        def cost(t: str) -> float:
            return LANG_WORD_PENALTY * min(LANG_PENALTY_CAP_WORDS, len(foreign_words(t, lang))) if lang else 0.0

        seqs: list[list[int]] = [free_ids]

        cands: list[tuple[str, list[int]]] = []
        if eff_margin > 0:
            for line in list(dict.fromkeys(x.strip() for x in (expected_lines or []) if x and x.strip()))[:10]:
                for var in _surface_variants(line, homophone_pairs=homophone_pairs, max_variants=2):
                    ids = self._encoder.encode(var)
                    if ids:
                        cands.append((line, ids))
                        seqs.append(ids)

        try:
            rows = self._score_batch(features, seqs, prefix=True)
        except Exception:
            return {"text": text, "free_text": free_text, "steered": False, "ms": round((time.perf_counter() - t0) * 1000)}

        base_lp = float(rows[0][-1]) - cost(text)
        k = 1

        steered = False
        best = None  # (score, line, ids, u)
        for (line, ids), row in zip(cands, rows[k:]):
            u = int(np.argmax(row[1:])) + 1
            # Take the whole line as soon as it explains the audio about as well as its best prefix
            if row[-1] >= row[u] - 1.0:
                u = len(ids)
            if best is None or row[u] > best[0]:
                best = (float(row[u]), line, ids, u)
        # Mid-utterance evidence is thin, so live steering uses half the margin; the settled
        # pass after a pause (and the submitted result) use the full one.
        if best is not None and best[0] >= base_lp - eff_margin * 0.5:
            _, line, ids, u = best
            if u >= len(ids):
                shown = line
            else:
                part = tokenizer.decode(ids[:u], model.vocabulary).strip()
                n_words = len(part.split())
                if not model.vocabulary[ids[u]].startswith("▁"):
                    n_words -= 1  # the last word is still being spoken
                # A one-word fragment of a longer line is too little evidence to show
                shown = " ".join(line.split()[:n_words]) if n_words >= 2 else ""
            if shown:
                text, steered = shown, True

        return {
            "text": text,
            "free_text": free_text,
            "steered": steered,
            "ms": round((time.perf_counter() - t0) * 1000),
        }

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
        """Transcribe base64 WAV with optional exact TDT likelihood steering (pinned to MLX worker thread)."""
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
        expected_lines: list[str] | None = None,
        confusables: list[str] | None = None,
        boost_phrases: list[str] | None = None,
        homophone_pairs: list[tuple[str, str]] | None = None,
        margin: float | None = None,
        lead: float = 0.0,
        enable_boost_proposal: bool = True,
        lang: str | None = None,
    ) -> dict[str, Any]:
        import mlx.core as mx
        from parakeet_mlx.alignment import sentences_to_result, tokens_to_sentences
        from parakeet_mlx.audio import get_logmel
        from parakeet_mlx.parakeet import DecodingConfig, Greedy

        model = self._ensure_loaded_on_worker()
        eff_margin = DEFAULT_MARGIN if margin is None else max(0.0, float(margin))
        t0 = time.perf_counter()

        pcm, duration_s = _decode_wav_b64(wav_b64, target_sr=model.preprocessor_config.sample_rate)
        if len(pcm) < model.preprocessor_config.hop_length:
            return {
                "text": "",
                "free_text": "",
                "steered": False,
                "matched_kind": "empty",
                "gap": None,
                "margin": eff_margin,
                "ms": round((time.perf_counter() - t0) * 1000),
                "audio_s": round(duration_s, 2),
                "onset_ms": None,
                "words": [],
                "model": self.model_id,
                "cost": 0.0,
            }

        audio_mx = mx.array(pcm, dtype=mx.float32)
        mel = get_logmel(audio_mx, model.preprocessor_config)
        features, feat_lengths = model.encoder(mel)
        mx.eval(features, feat_lengths)

        # 1. Unbiased free greedy transcription + native word timestamps
        greedy_cfg = DecodingConfig(decoding=Greedy())
        free_toks_batch, _ = model.decode(features, feat_lengths, config=greedy_cfg)
        free_aligned = free_toks_batch[0] if free_toks_batch else []
        free_ids = [int(t.id) for t in free_aligned]
        aligned_res = sentences_to_result(tokens_to_sentences(free_aligned, greedy_cfg.sentence))
        free_text = aligned_res.text.strip()

        words = [
            {
                "text": t.text.strip(),
                "start": round(float(t.start), 3),
                "end": round(float(t.end), 3),
                "confidence": round(float(t.confidence), 3),
            }
            for t in free_aligned
            if t.text.strip()
        ]
        onset_ms = round(float(words[0]["start"]) * 1000) if words else None

        expected_clean = list(dict.fromkeys(s.strip() for s in (expected_lines or []) if s and s.strip()))
        confusable_clean = list(dict.fromkeys(s.strip() for s in (confusables or []) if s and s.strip()))

        # If steering disabled or no metadata, return free transcript immediately
        free_foreign = foreign_words(free_text, lang) if lang else []
        if (eff_margin <= 0.0 or (not expected_clean and not boost_phrases)) and not free_foreign:
            return {
                "text": free_text,
                "free_text": free_text,
                "steered": False,
                "matched_kind": "free",
                "gap": 0.0,
                "margin": eff_margin,
                "ms": round((time.perf_counter() - t0) * 1000),
                "audio_s": round(duration_s, 2),
                "onset_ms": onset_ms,
                "words": words,
                "model": self.model_id,
                "cost": 0.0,
            }

        # 2. Build sequences to score in one batched pass (sequence 0 = free_ids!)
        seqs: list[list[int]] = [free_ids]
        # Track (kind, canonical_line, seq_indices)
        groups: list[tuple[str, str, list[int]]] = []

        max_per_line = 6 if len(expected_clean) <= 12 else 3
        for line in expected_clean[:30]:
            v_indices = []
            for var in _surface_variants(line, homophone_pairs=homophone_pairs, max_variants=max_per_line):
                ids = self._encoder.encode(var)
                if ids:
                    v_indices.append(len(seqs))
                    seqs.append(ids)
            if v_indices:
                groups.append(("expected", line, v_indices))

        for dec in confusable_clean[:12]:
            v_indices = []
            for var in _surface_variants(dec, homophone_pairs=homophone_pairs, max_variants=3):
                ids = self._encoder.encode(var)
                if ids:
                    v_indices.append(len(seqs))
                    seqs.append(ids)
            if v_indices:
                groups.append(("decoy", dec, v_indices))

        # Alternate beam hypothesis: scene keywords boosted, other-language words down-weighted.
        # Always tried when the free transcript drifted into the wrong language.
        if (enable_boost_proposal and boost_phrases) or free_foreign:
            try:
                prop = self._boosted_beam_proposal(features, feat_lengths, boost_phrases or [], lang=lang)
                if prop is not None:
                    prop_text, prop_ids = prop
                    if prop_text and prop_ids and prop_ids != free_ids:
                        idx = len(seqs)
                        seqs.append(prop_ids)
                        groups.append(("boosted", prop_text, [idx]))
            except Exception:
                pass  # never fail transcription if boost proposal errors

        # 3. Score free_ids and all candidate variants under identical TDT forward numerics
        scores = self._score_batch(features, seqs)

        def lang_cost(text: str) -> float:
            if not lang:
                return 0.0
            return LANG_WORD_PENALTY * min(LANG_PENALTY_CAP_WORDS, len(foreign_words(text, lang)))

        # Language lock: the free transcript pays for every word in the wrong language, so
        # in-language candidates (expected lines, the alternate beam) win close calls.
        free_penalty = lang_cost(free_text)
        free_lp = scores[0] - free_penalty

        # 4. Reduce each candidate line to its best-scoring surface variant
        expected_scored: list[tuple[float, str]] = []
        decoy_scored: list[tuple[float, str]] = []
        boosted_scored: list[tuple[float, str]] = []

        for kind, line, idxs in groups:
            best_lp = max(scores[i] for i in idxs)
            if kind == "boosted":
                best_lp -= lang_cost(line)
            if kind == "expected":
                expected_scored.append((best_lp, line))
            elif kind == "decoy":
                decoy_scored.append((best_lp, line))
            elif kind == "boosted":
                boosted_scored.append((best_lp, line))

        expected_scored.sort(key=lambda x: x[0], reverse=True)
        decoy_scored.sort(key=lambda x: x[0], reverse=True)
        boosted_scored.sort(key=lambda x: x[0], reverse=True)

        best_decoy_lp = decoy_scored[0][0] if decoy_scored else -math.inf
        best_decoy_line = decoy_scored[0][1] if decoy_scored else None

        chosen_text = free_text
        steered = False
        matched_kind = "free"
        chosen_gap = 0.0
        decoy_blocked = False

        if expected_scored:
            best_lp, best_line = expected_scored[0]
            runner_up_lp = expected_scored[1][0] if len(expected_scored) > 1 else -math.inf
            gap = best_lp - free_lp
            chosen_gap = round(gap, 3)

            if best_decoy_lp > best_lp + 0.25:
                # Acoustic evidence fits a semantic-contrast decoy better than any expected line!
                decoy_blocked = True
                # If decoy itself is close to free transcript, leave honest free transcript
            elif gap >= -eff_margin and (lead <= 0.0 or (best_lp - runner_up_lp) >= lead):
                chosen_text = best_line
                steered = (best_line.strip().lower() != free_text.strip().lower())
                matched_kind = "expected"

        # If no expected line matched and no decoy blocked, check gently-boosted open-slot proposal
        if matched_kind == "free" and not decoy_blocked and boosted_scored:
            b_lp, b_line = boosted_scored[0]
            b_gap = b_lp - free_lp
            # Use a slightly tighter margin for open-slot boosted proposals
            if b_gap >= -(eff_margin * 0.75 if eff_margin > 0 else 0.0) and b_lp >= best_decoy_lp:
                chosen_text = b_line
                steered = (b_line.strip().lower() != free_text.strip().lower())
                matched_kind = "boosted"
                chosen_gap = round(b_gap, 3)

        return {
            "text": chosen_text,
            "free_text": free_text,
            "steered": steered,
            "matched_kind": matched_kind,
            "decoy_blocked": decoy_blocked,
            "best_decoy": best_decoy_line if decoy_blocked else None,
            "gap": chosen_gap,
            "free_logp": round(free_lp, 3),
            "best_expected": expected_scored[0][1] if expected_scored else None,
            "best_expected_gap": round(expected_scored[0][0] - free_lp, 3) if expected_scored else None,
            "candidates_scored": len(seqs),
            "lang": lang,
            "lang_penalty": round(free_penalty, 2),
            "foreign_words": free_foreign,
            "margin": eff_margin,
            "ms": round((time.perf_counter() - t0) * 1000),
            "audio_s": round(duration_s, 2),
            "onset_ms": onset_ms,
            "words": words,
            "model": self.model_id,
            "cost": 0.0,
        }


# Singleton engine shared across HTTP handler threads
ENGINE = ParakeetASR()
