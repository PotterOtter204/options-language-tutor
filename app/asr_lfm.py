"""LiquidAI LFM3-Omni 2B local ASR engine (MLX, via mlx-vlm) with likelihood steering.

Implements `steering_method.txt` in its optimised form, tailored to this model:

1. LANGUAGE LOCK AT THE SOURCE. The system prompt is the model's native switch:
   "Perform ASR in Spanish." / "Perform ASR in English." (plain "Perform ASR." when no language
   is expected). Expected lines and scene vocabulary never enter a prompt, so the model can only
   report how well the sound fits a line it was never shown.

2. ONE AUDIO ENCODE, ONE PROMPT PASS. The clip is encoded once; prompt + audio run through the
   language model once and that KV / conv cache is kept (`_prefill`).

3. PREFIX-TREE SCORING. All surface variants of all candidate lines (plus the free transcript)
   are merged into a token trie and scored in ONE forward pass that continues from the prompt
   cache: every trie node is processed once, attending to the prompt and to its own ancestors
   only (`_Tree`). Cost is ~20 ms + ~1 ms per trie node instead of ~1 ms per token of every
   variant. Lines whose first token already rules them out are pruned exactly (a sequence can
   never score above its first token).

4. FREE TRANSCRIPT FROM THE SAME CACHE. Greedy decoding continues from the prompt cache. When
   the greedy path runs along an expected line it is read straight off the tree (no sequential
   decoding at all); otherwise it is finished token by token.

5. DECISION. gap = logp(best line) - logp(free transcript), `<|im_end|>` included on both sides,
   both from the tree pass. Accept when gap >= -margin (and decoys / lead allow it). A line with
   under half the letters of the free transcript is not considered: stock phrases ("Gracias.",
   "Thank you.") carry a high prior and would otherwise undercut a long, uncertain transcript.

6. TRANSLATION GUARD. Naming a language in the prompt also makes the model willing to
   *translate*: English "Excuse me" scores "Disculpe." within 1-2 nats of the verbatim text, and
   on short or clipped audio the free transcript itself can come out translated. So whenever a
   language is locked, the audio is also scored under the OTHER language's prompt (same audio
   encoding, second prompt pass). A line is only accepted if, there too, it is not hopelessly
   worse than that prompt's own transcript; and a free transcript that only exists under the
   locked prompt is replaced by the verbatim one.

7. NO-SPEECH GATE. On silence, noise, taps or coughs the model "hears" its stock phrase
   ("Gracias." / "Thank you."), so clips without speech-like energy swings and voiced (pitched)
   sound return an empty transcript without running the model.

Not used on purpose: `boost_phrases` (hinting scene vocabulary in the prompt mostly reproduced
what the expected lines already give, and could make the model recite the list or translate),
and the `lang_lex` word penalty on scores (it lifts every line equally, wrong ones included;
the prompt plus the guard do that job here). `foreign_words` is still reported.

All MLX work is pinned to one worker thread (MLX streams are thread-local); HTTP handler threads
only submit to it. Zero ffmpeg / temp files: 16 kHz mono WAV is decoded from base64 in memory.
"""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import base64
import gc
import io
import math
import os
import re
import sys
import time
import wave
from typing import Any

import numpy as np

from lang_lex import foreign_words

DEFAULT_LFM_MODEL = os.environ.get("LFM_ASR_MODEL", "LiquidAI/LFM3-Omni-2B-MLX-8bit")
DEFAULT_MARGIN = float(os.environ.get("ASR_STEERING_MARGIN", "6.0"))
# The user-facing dial (0-20, 6 = balanced) times this is the margin in this model's nats.
MARGIN_SCALE = float(os.environ.get("LFM_MARGIN_SCALE", "1.25"))
# Live partials use this fraction of the final margin (mid-utterance evidence is thin).
PARTIAL_MARGIN_FRACTION = 0.5
# Translation guard: under the other language's prompt a line of n tokens may be at most
# GUARD_BASE + GUARD_PER_TOKEN * n nats below that prompt's own transcript.
GUARD_ENABLED = os.environ.get("LFM_TRANSLATION_GUARD", "1") != "0"
GUARD_BASE = float(os.environ.get("LFM_GUARD_BASE", "9.0"))
GUARD_PER_TOKEN = float(os.environ.get("LFM_GUARD_PER_TOKEN", "0.75"))
GUARD_FREE_FACTOR = 1.5  # stricter bar before the free transcript itself is called a translation
VAD_ENABLED = os.environ.get("LFM_VAD", "1") != "0"
VAD_NEEDS_VOICING = os.environ.get("LFM_VAD_VOICING", "1") != "0"
# A line must account for the whole utterance: it is not considered when it has fewer than this
# fraction of the free transcript's letters. (Stock phrases such as "Thank you." / "Gracias."
# carry a high prior and otherwise undercut a long, uncertain free transcript.)
MIN_LENGTH_RATIO = 0.5
MAX_TREE_NODES = 600  # above this the variant set is thinned
HEAD_CHUNK = 192  # trie nodes per vocabulary-projection chunk (bounds memory)
CACHE_LIMIT_BYTES = int(os.environ.get("LFM_MLX_CACHE_MB", "768")) * 1024 * 1024

SYSTEM_PROMPTS = {"es": "Perform ASR in Spanish.", "en": "Perform ASR in English.", None: "Perform ASR."}
OTHER_LANG = {"es": "en", "en": "es"}

_HF_PATTERNS = ["*.json", "*.jsonl", "*.safetensors", "*.py", "*.model", "*.tiktoken", "*.txt", "*.jinja"]


# --------------------------------------------------------------------------------------------
# Audio helpers
# --------------------------------------------------------------------------------------------


def _decode_wav_b64(wav_b64: str, target_sr: int = 16000) -> tuple[np.ndarray, float]:
    """Decode base64 WAV bytes into a float32 mono numpy array at `target_sr` Hz."""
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

    return pcm, len(pcm) / float(target_sr)


def _speech_activity(pcm: np.ndarray, sr: int = 16000) -> tuple[bool, int | None]:
    """(has_speech, onset_ms) from frame energies and voicing.

    Speech has syllable-rate energy swings and voiced (pitched) stretches. Silence, hiss and
    hum are flat; clicks are short; taps, breaths and coughs have no pitch. The model would
    "transcribe" all of those as a stock phrase, so they are stopped here instead.
    (Whispered speech has no pitch either and is treated as no speech.)
    """
    win, hop = int(0.025 * sr), int(0.010 * sr)
    if len(pcm) < 4 * win:
        return False, None
    n = 1 + (len(pcm) - win) // hop
    idx = np.arange(win)[None, :] + hop * np.arange(n)[:, None]
    frames = pcm[idx]
    frames = frames - frames.mean(axis=1, keepdims=True)
    db = 10.0 * np.log10((frames**2).mean(axis=1) + 1e-10)  # dBFS, floor -100
    peak = float(np.percentile(db, 97))
    floor = max(float(np.percentile(db, 10)), -75.0)
    if peak < -55.0 or peak - floor < 9.0:
        return False, None
    thr = floor + max(6.0, 0.35 * (peak - floor))
    loud = db > thr
    if int(loud.sum()) < 12:  # under ~120 ms above the floor: a click, not a word
        return False, None

    if VAD_NEEDS_VOICING:
        # normalised autocorrelation peak at pitch lags (60-400 Hz) over 40 ms windows
        vwin = int(0.040 * sr)
        starts = np.flatnonzero(loud) * hop
        starts = starts[starts + vwin <= len(pcm)]
        if len(starts) > 400:
            starts = starts[:: int(np.ceil(len(starts) / 400))]
        if len(starts) == 0:
            return False, None
        seg = pcm[starts[:, None] + np.arange(vwin)[None, :]]
        seg = (seg - seg.mean(axis=1, keepdims=True)) * np.hanning(vwin)
        spec = np.abs(np.fft.rfft(seg, 2 * vwin, axis=1)) ** 2
        ac = np.fft.irfft(spec, axis=1)[:, : vwin // 2]
        lo, hi = sr // 400, min(sr // 60, vwin // 2 - 1)
        strength = ac[:, lo:hi].max(axis=1) / np.maximum(ac[:, 0], 1e-12)
        if int((strength > 0.45).sum()) < 5:
            return False, None

    run = 0
    for i, flag in enumerate(loud):
        run = run + 1 if flag else 0
        if run >= 3:
            return True, int(round((i - 2) * hop * 1000 / sr))
    return False, None


# --------------------------------------------------------------------------------------------
# Text helpers
# --------------------------------------------------------------------------------------------

_ACUTE = str.maketrans("áéíóúüÁÉÍÓÚÜ", "aeiouuAEIOUU")
_TRAIL = re.compile(r"\s*[.?!…]+\s*$")


def _norm_text(text: str) -> str:
    """Loose equality key: case, punctuation and spacing ignored (accents kept)."""
    return re.sub(r"\s+", " ", re.sub(r"[¿¡.,;:!?…\"«»()\-]+", " ", (text or "").casefold())).strip()


def _letters(text: str) -> int:
    return sum(ch.isalnum() for ch in text or "")


def _line_bodies(line: str, homophone_pairs: list[tuple[str, str]] | None = None) -> tuple[list[str], str]:
    """Spellings of `line` without its final punctuation, most canonical first, and its natural
    ending. The same words are different token sequences depending on commas, ¿¡ marks, written
    accents (té / te sound the same) and whether two short sentences are joined by a comma."""
    cleaned = re.sub(r"\s+", " ", (line or "").strip())
    if not cleaned:
        return [], "."
    forms = [cleaned]
    if homophone_pairs:
        low = cleaned.lower()
        for a, b in homophone_pairs:
            if not a or not b:
                continue
            if a.lower() in low:
                forms.append(re.sub(re.escape(a), b, cleaned, flags=re.IGNORECASE))
            elif b.lower() in low:
                forms.append(re.sub(re.escape(b), a, cleaned, flags=re.IGNORECASE))
    ending = "?" if cleaned.endswith("?") else "!" if cleaned.endswith("!") else "."

    out: list[str] = []
    seen: set[str] = set()

    def add(s: str) -> None:
        s = re.sub(r"\s+", " ", s).strip()
        if s and s not in seen:
            seen.add(s)
            out.append(s)

    primaries: list[str] = []
    for form in forms[:3]:
        core = _TRAIL.sub("", form).strip()
        if not core:
            continue
        bare = re.sub(r"[¿¡]", "", core).strip()
        joined = re.sub(r"\s*[.!?…]+\s+(\w)", lambda m: ", " + m.group(1).lower(), bare)
        for p in (core, bare, joined):
            if p and p not in primaries:
                primaries.append(p)
    for p in primaries:
        add(p)
    for p in primaries:
        add(re.sub(r"\s*,\s*", " ", p))
    for p in list(out):
        add(p.translate(_ACUTE))
    return out, ending


def _line_variants(line: str, homophone_pairs=None) -> list[str]:
    """Surface variants scored for one line (cf. VARIANTS in steering_method.txt), most
    canonical first: each spelling of the body with each plausible ending."""
    bodies, ending = _line_bodies(line, homophone_pairs)
    if ending == "?":
        endings = ["?", "", "."]
    elif ending == "!":
        endings = ["!", ".", ""]
    else:
        endings = [".", "", "?", "!"]
    pairs = sorted(((bi + ei, bi, b + e) for bi, b in enumerate(bodies[:12]) for ei, e in enumerate(endings)))
    return list(dict.fromkeys(v for _, _, v in pairs))


# --------------------------------------------------------------------------------------------
# Prefix-tree scoring
# --------------------------------------------------------------------------------------------


class _TreeKV:
    """Stand-in attention cache for the tree pass: the prompt's keys/values followed by this
    pass's node keys/values. The tree mask decides which of them each node may see."""

    def __init__(self, pk, pv, offset):
        self.pk, self.pv, self.offset = pk, pv, offset

    def update_and_fetch(self, k, v):
        import mlx.core as mx

        return mx.concatenate([self.pk, k], axis=2), mx.concatenate([self.pv, v], axis=2)


class _Tree:
    """Token trie over candidate continuations of one prefilled prompt, scored in one pass.

    Node i is "token tok[i] fed after its ancestors". `want(node, token)` asks for
    log P(token | prompt, audio, path to node); node -1 is the root (answered from the prompt
    pass). After `run()`, `argmax` / `maxlp` give the greedy next token at every node.
    """

    def __init__(self, eng: "LfmASR", st: dict):
        self.eng, self.st = eng, st
        self.tok: list[int] = []
        self.parent: list[int] = []
        self.depth: list[int] = []
        self.children: dict[tuple[int, int], int] = {}
        self.pair_index: dict[tuple[int, int], int] = {}
        self.pair_node: list[int] = []
        self.pair_tok: list[int] = []
        self.pair_lp: np.ndarray | None = None
        self.argmax: np.ndarray | None = None
        self.maxlp: np.ndarray | None = None
        self.seqs: list[list[int]] = []  # per scored sequence: its pair indices

    def path(self, tokens) -> list[int]:
        p, out = -1, []
        for d, t in enumerate(tokens):
            n = self.children.get((p, t))
            if n is None:
                n = len(self.tok)
                self.children[(p, t)] = n
                self.tok.append(int(t))
                self.parent.append(p)
                self.depth.append(d)
            out.append(n)
            p = n
        return out

    def want(self, node: int, token: int) -> int:
        key = (node, int(token))
        i = self.pair_index.get(key)
        if i is None:
            i = len(self.pair_node)
            self.pair_index[key] = i
            self.pair_node.append(node)
            self.pair_tok.append(int(token))
        return i

    def add_seq(self, seq: list[int]) -> int:
        """Register a complete sequence (its last token is predicted, never fed)."""
        nodes = [-1] + self.path(seq[:-1])
        self.seqs.append([self.want(nodes[j], seq[j]) for j in range(len(seq))])
        return len(self.seqs) - 1

    def add_body(self, body: list[int], end_tokens: list[int]) -> tuple[list[int], list[list[int]]]:
        """Register every prefix of `body` plus, after each prefix, each way of stopping there.
        Returns (pair index per body token, pair indices of `end_tokens` after each prefix)."""
        nodes = [-1] + self.path(body)
        step = [self.want(nodes[j], body[j]) for j in range(len(body))]
        ends = [[self.want(nodes[j + 1], e) for e in end_tokens] for j in range(len(body))]
        return step, ends

    def total(self, seq_index: int) -> float:
        return float(self.pair_lp[self.seqs[seq_index]].sum())

    # ---- forward ----------------------------------------------------------------------------

    def run(self) -> "_Tree":
        import mlx.core as mx

        eng, st = self.eng, self.st
        N = len(self.tok)
        P = len(self.pair_node)
        pair_node = np.asarray(self.pair_node, dtype=np.int64)
        pair_tok = np.asarray(self.pair_tok, dtype=np.int64)
        out = np.zeros(P, dtype=np.float64)
        root = pair_node < 0
        if root.any():
            out[root] = st["lp0"][pair_tok[root]]
        self.argmax = np.zeros(N, dtype=np.int64)
        self.maxlp = np.zeros(N, dtype=np.float64)
        if N:
            hid = self._hidden_tree() if eng._tree_ok else self._hidden_flat()
            order = np.argsort(pair_node, kind="stable")
            sorted_nodes = pair_node[order]
            for a in range(0, N, HEAD_CHUNK):
                b = min(N, a + HEAD_CHUNK)
                logits = eng._logits(hid[a:b])
                lse = mx.logsumexp(logits, axis=-1)
                am = mx.argmax(logits, axis=-1)
                mv = mx.max(logits, axis=-1) - lse
                lo, hi = np.searchsorted(sorted_nodes, [a, b])
                sel = order[lo:hi]
                if len(sel):
                    rows = mx.array((pair_node[sel] - a).astype(np.int32))
                    cols = mx.array(pair_tok[sel].astype(np.int32))
                    got = logits[rows, cols] - lse[rows]
                    mx.eval(am, mv, got)
                    out[sel] = np.array(got, dtype=np.float64)
                else:
                    mx.eval(am, mv)
                self.argmax[a:b] = np.array(am)
                self.maxlp[a:b] = np.array(mv, dtype=np.float64)
        self.pair_lp = out
        return self

    def _hidden_tree(self):
        """All nodes in one batch row: each attends to the prompt cache and its ancestors."""
        import mlx.core as mx

        eng, st = self.eng, self.st
        bb = eng._backbone
        N, P = len(self.tok), st["P"]
        K = eng._conv_k
        parent = np.asarray(self.parent, dtype=np.int64)
        depth = np.asarray(self.depth, dtype=np.int64)
        anc = np.zeros((N, N), dtype=bool)
        win = np.zeros((N, K), dtype=np.int64)  # conv window: indices into [prompt tail ; nodes]
        for i in range(N):  # parents always precede their children
            p = parent[i]
            if p >= 0:
                anc[i] = anc[p]
                win[i, :-1] = win[p, 1:]
            else:
                win[i, :-1] = np.arange(K - 1)
            anc[i, i] = True
            win[i, -1] = (K - 1) + i
        mask = np.concatenate([np.ones((N, P), dtype=bool), anc], axis=1)
        pos = P + depth
        full_mask = mx.array(mask)
        slide_mask = full_mask
        window = eng._window
        if window and int(pos.max()) >= window:
            kpos = np.concatenate([np.arange(P), pos])
            slide_mask = mx.array(mask & ((pos[:, None] - kpos[None, :]) < window))
        pos_mx = mx.array(pos.astype(np.int32))
        win_mx = mx.array(win.astype(np.int32))

        x = bb.embed_tokens(mx.array(np.asarray(self.tok, dtype=np.int32))[None])
        for layer, item in zip(bb.layers, st["snap"]):
            h = layer.operator_norm(x)
            if layer.is_attention_layer:
                m = slide_mask if item[0] == "r" else full_mask
                h = layer.self_attn(h, m, _TreeKV(item[1], item[2], P), pos_mx)
            else:
                sc = layer.conv
                b_gate, c_gate, xin = mx.split(sc.in_proj(h), 3, axis=-1)
                bx = b_gate * xin
                seq = mx.concatenate([item[1].astype(bx.dtype), bx[0]], axis=0)
                conv = sc.conv(seq[win_mx])  # [N, 1, H]: one causal window per node
                h = sc.out_proj(c_gate * conv.reshape(1, N, -1))
            x = x + (layer.post_operator_norm(h) if layer.use_sandwich_norm else h)
            h = layer.feed_forward(layer.ffn_norm(x))
            x = x + (layer.post_ffn_norm(h) if layer.use_sandwich_norm else h)
        return bb.embedding_norm(x)[0]

    def _hidden_flat(self):
        """Fallback when the tree pass disagrees with the library forward (e.g. after an
        mlx-vlm change): every root-to-leaf path is a plain batch row through the stock model."""
        import mlx.core as mx

        eng, st = self.eng, self.st
        N = len(self.tok)
        has_child = np.zeros(N, dtype=bool)
        for p in self.parent:
            if p >= 0:
                has_child[p] = True
        rows: list[list[int]] = []
        for leaf in np.flatnonzero(~has_child):
            chain, n = [], int(leaf)
            while n >= 0:
                chain.append(n)
                n = self.parent[n]
            rows.append(chain[::-1])
        where = np.full((N, 2), -1, dtype=np.int64)
        longest = max(len(r) for r in rows)
        parts = []
        for start in range(0, len(rows), 12):
            chunk = rows[start : start + 12]
            ids = np.full((len(chunk), longest), eng._im_end, dtype=np.int32)  # right-padded
            for i, r in enumerate(chunk):
                ids[i, : len(r)] = [self.tok[n] for n in r]
                for j, n in enumerate(r):
                    if where[n, 0] < 0:
                        where[n] = (start + i, j)
            h = eng._backbone(mx.array(ids), eng._fork(st["snap"], len(chunk)))
            mx.eval(h)
            parts.append(h)
        allh = mx.concatenate(parts, axis=0)
        return allh[mx.array(where[:, 0].astype(np.int32)), mx.array(where[:, 1].astype(np.int32))]

    # ---- greedy path --------------------------------------------------------------------------

    def walk(self, stop_ids: set[int]) -> tuple[list[int], bool, float]:
        """Follow the greedy path through the tree. Returns (tokens, finished, logp): the tokens
        include the first one that leaves the tree (or the stop token when `finished`)."""
        lp0 = self.st["lp0"]
        t = int(self.st["t0"])
        ids, lp, node = [t], float(lp0[t]), -1
        while t not in stop_ids:
            node = self.children.get((node, t))
            if node is None:
                return ids, False, lp
            t = int(self.argmax[node])
            ids.append(t)
            lp += float(self.maxlp[node])
        return ids, True, lp


# --------------------------------------------------------------------------------------------
# Engine
# --------------------------------------------------------------------------------------------


class LfmASR:
    """Thread-safe LFM3-Omni 2B ASR + likelihood steering. Drop-in peer of `ParakeetASR`."""

    def __init__(self, model_id: str = DEFAULT_LFM_MODEL):
        self.model_id = model_id
        self._worker = ThreadPoolExecutor(max_workers=1, thread_name_prefix="lfm-mlx")
        self._model = None
        self._processor = None
        self._tok = None
        self._backbone = None
        self._status = "unloaded"  # unloaded | loading | ready | error
        self._error: str | None = None
        self._load_s: float | None = None
        self._tree_ok = True
        self._prompt_parts: dict[str, tuple[list[int], list[int]]] = {}
        self._tok_cache: dict[str, list[int]] = {}
        self._piece_space: dict[int, bool] = {}
        self._prev_cache_limit: int | None = None

    # ---- lifecycle ----------------------------------------------------------------------------

    def status(self) -> dict[str, Any]:
        return {
            "engine": "lfm3_omni",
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
        self._error = None
        self._worker.submit(self._ensure_loaded_safe)

    def _ensure_loaded_safe(self) -> None:
        try:
            self._ensure_loaded_on_worker()
        except Exception:
            pass

    def unload(self) -> None:
        """Free the model. Blocks until done; safe when nothing is loaded."""
        self._worker.submit(self._unload_on_worker).result()

    def _unload_on_worker(self) -> None:
        had_model = self._model is not None
        self._model = self._processor = self._tok = self._backbone = None
        self._prompt_parts.clear()
        self._tok_cache.clear()
        self._piece_space.clear()
        gc.collect()
        mx = sys.modules.get("mlx.core")
        if mx is not None and (had_model or self._prev_cache_limit is not None):
            try:
                mx.clear_cache()
                if self._prev_cache_limit is not None:
                    mx.set_cache_limit(self._prev_cache_limit)
            except Exception:
                pass
        self._prev_cache_limit = None
        self._load_s = None
        self._error = None
        self._status = "unloaded"

    def _resolve_model_path(self) -> str:
        if os.path.isdir(self.model_id):
            return self.model_id
        from huggingface_hub import snapshot_download

        try:  # already on disk: no network round trip
            path = snapshot_download(self.model_id, allow_patterns=_HF_PATTERNS, local_files_only=True)
            if any(f.endswith(".safetensors") for f in os.listdir(path)) and os.path.exists(os.path.join(path, "config.json")):
                return path
        except Exception:
            pass
        return snapshot_download(self.model_id, allow_patterns=_HF_PATTERNS)

    def _ensure_loaded_on_worker(self):
        if self._model is not None:
            return self._model
        self._status = "loading"
        self._error = None
        t0 = time.perf_counter()
        try:
            import mlx.core as mx
            from mlx_vlm import load

            # lazy: only the modules used for transcription are ever read into memory
            model, processor = load(self._resolve_model_path(), lazy=True)
            for unused in ("vision_tower", "multi_modal_projector", "depth_decoder", "codebook_embedding"):
                model.pop(unused, None)
            mx.eval(model.parameters())
            tok = processor.tokenizer
            self._model, self._processor, self._tok = model, processor, tok
            self._backbone = model.language_model.model
            cfg = model.config
            self._audio_id = int(cfg.audio_token_id)
            self._im_end = int(tok.convert_tokens_to_ids("<|im_end|>"))
            eos = cfg.eos_token_id if isinstance(cfg.eos_token_id, (list, tuple)) else [cfg.eos_token_id]
            self._stop = {int(t) for t in eos} | {int(t) for t in getattr(processor, "additional_eos_token_ids", [])}
            self._stop.add(self._im_end)
            self._placeholders = mx.array([int(t) for t in model.placeholder_token_ids()])
            lm_cfg = model.language_model.config
            self._tied = bool(getattr(lm_cfg, "tie_word_embeddings", True))
            self._window = int(getattr(lm_cfg, "sliding_window", 0) or 0)
            self._conv_k = int(getattr(lm_cfg, "conv_L_cache", 7))
            self._end_tokens = [self._im_end] + [
                ids[0] for ids in (tok.encode(p, add_special_tokens=False) for p in (".", "?", "!")) if len(ids) == 1
            ]
            if self._prev_cache_limit is None:
                self._prev_cache_limit = mx.set_cache_limit(CACHE_LIMIT_BYTES)
            self._tree_ok = True
            self._self_check()
            self._load_s = round(time.perf_counter() - t0, 2)
            self._status = "ready"
            return model
        except Exception as exc:
            self._model = self._processor = self._tok = self._backbone = None
            self._status = "error"
            self._error = str(exc)
            raise

    def _self_check(self) -> None:
        """Warm up, and confirm the tree pass reproduces the stock model's own forward pass.
        If it does not (library internals changed), scoring falls back to plain batches."""
        rng = np.random.default_rng(0)
        pcm = (rng.standard_normal(12000) * 0.01).astype(np.float32)
        aud = self._encode_audio(pcm)
        st = self._prefill(aud, SYSTEM_PROMPTS["es"])
        seqs = [self._encode(t) + [self._im_end] for t in ("Hola, buenos días.", "Hola, buenas tardes.", "Gracias.")]

        def totals() -> np.ndarray:
            tree = _Tree(self, st)
            idx = [tree.add_seq(s) for s in seqs]
            tree.run()
            return np.array([tree.total(i) for i in idx])

        try:
            tree_totals = totals()
        except Exception:
            self._tree_ok = False
            return
        try:
            self._tree_ok = False
            flat_totals = totals()
            self._tree_ok = bool(np.all(np.isfinite(tree_totals)) and np.abs(tree_totals - flat_totals).max() < 1.0)
        except Exception:
            self._tree_ok = True  # no reference available; keep the tree pass
        self._greedy(st, 4)

    # ---- model plumbing (worker thread only) --------------------------------------------------

    def _encode(self, text: str) -> list[int]:
        ids = self._tok_cache.get(text)
        if ids is None:
            ids = [int(t) for t in self._tok.encode(text, add_special_tokens=False)]
            if len(self._tok_cache) < 20000:
                self._tok_cache[text] = ids
        return ids

    def _starts_word(self, token: int) -> bool:
        flag = self._piece_space.get(token)
        if flag is None:
            piece = self._tok.decode([token])
            # punctuation glued to the previous word also ends that word
            flag = piece.startswith(" ") or not any(ch.isalnum() for ch in piece)
            self._piece_space[token] = flag
        return flag

    def _decode(self, ids: list[int]) -> str:
        return self._tok.decode([t for t in ids if t not in self._stop], skip_special_tokens=True).strip()

    def _prompt(self, system: str) -> tuple[list[int], list[int]]:
        parts = self._prompt_parts.get(system)
        if parts is None:
            from mlx_vlm.prompt_utils import apply_chat_template

            messages = [{"role": "system", "content": system}, {"role": "user", "content": ""}]
            prompt = apply_chat_template(self._processor, self._model.config, messages, num_audios=1)
            prompt = self._processor.wrap_media(prompt) if hasattr(self._processor, "wrap_media") else prompt
            ids = [int(t) for t in self._tok.encode(prompt, add_special_tokens=False)]
            k = ids.index(self._audio_id)
            parts = (ids[:k], ids[k + 1 :])
            self._prompt_parts[system] = parts
        return parts

    def _encode_audio(self, pcm: np.ndarray):
        """Audio tower + projector, once per clip: one backbone embedding per 80 ms."""
        import mlx.core as mx
        from mlx_vlm.models.lfm3_audio.audio import extract_features

        feats, mask = extract_features([pcm])
        lengths = mx.array(mask).sum(-1)
        aud = self._model.audio_projector(self._model.audio_tower(mx.array(feats), lengths))
        mx.eval(aud)
        return aud

    def _logits(self, hidden):
        import mlx.core as mx

        lm = self._model.language_model
        raw = self._backbone.embed_tokens.as_linear(hidden) if self._tied else lm.lm_head(hidden)
        logits = raw.astype(mx.float32)
        logits[..., self._placeholders] = -mx.inf  # as LanguageModel.__call__ does
        return logits

    def _prefill(self, aud, system: str) -> dict:
        """Prompt + audio through the language model once; keep the cache and first-token logp."""
        import mlx.core as mx

        pre, suf = self._prompt(system)
        ids = np.asarray([pre + [self._audio_id] * int(aud.shape[0]) + suf], dtype=np.int32)
        emb = self._backbone.embed_tokens(mx.array(ids))
        emb = self._model._merge(emb, ids, aud, self._audio_id)
        cache = self._model.make_cache()
        hidden = self._backbone(None, cache, emb)[:, -1]
        logits = self._logits(hidden)[0]
        lp0 = logits - mx.logsumexp(logits, axis=-1)
        snap = self._snapshot(cache)
        mx.eval(lp0, [a for item in snap for a in item[1:3] if a is not None])
        lp0 = np.array(lp0, dtype=np.float64)
        return {"snap": snap, "lp0": lp0, "t0": int(lp0.argmax()), "P": int(ids.shape[1])}

    @staticmethod
    def _snapshot(cache) -> list[tuple]:
        """Per-layer prompt state as plain arrays, independent of later cache mutation."""
        from mlx_vlm.models.cache import ArraysCache, KVCache, RotatingKVCache

        snap = []
        for c in cache:
            if isinstance(c, ArraysCache):
                snap.append(("a", c[0][0], None))  # [K-1, H] last conv inputs of the prompt
            elif isinstance(c, RotatingKVCache):
                # after one multi-token pass the buffer holds all prompt positions in order
                n = c.offset
                snap.append(("r", c.keys[..., :n, :], c.values[..., :n, :], c.max_size, c.keep))
            elif isinstance(c, KVCache):
                keys, values = c.state
                snap.append(("k", keys[..., :, :], values[..., :, :]))
            else:
                raise TypeError(f"unsupported cache type {type(c).__name__}")
        return snap

    @staticmethod
    def _fork(snap, batch: int = 1) -> list:
        """A fresh library cache continuing from the prompt snapshot, for `batch` rows."""
        import mlx.core as mx
        from mlx_vlm.models.cache import ArraysCache, KVCache, RotatingKVCache

        def rep(a):
            return mx.repeat(a, batch, axis=0) if batch > 1 else a

        out = []
        for item in snap:
            if item[0] == "a":
                c = ArraysCache(1)
                c[0] = rep(item[1][None])
            elif item[0] == "r":
                c = RotatingKVCache(item[3], item[4])
                c.keys, c.values = rep(item[1]), rep(item[2])
                c.offset = c._idx = int(item[1].shape[2])
            else:
                c = KVCache()
                c.state = (rep(item[1]), rep(item[2]))
            out.append(c)
        return out

    def _continue(self, st: dict, ids: list[int], lp: float, max_tokens: int) -> tuple[list[int], float]:
        """Finish a greedy decode whose first tokens `ids` (logp `lp`) are already known."""
        import mlx.core as mx

        if ids[-1] in self._stop or len(ids) >= max_tokens:
            return ids, lp
        cache = self._fork(st["snap"])
        feed = mx.array([ids])
        while True:
            logits = self._logits(self._backbone(feed, cache)[:, -1])[0]
            am = mx.argmax(logits)
            mv = mx.max(logits) - mx.logsumexp(logits, axis=-1)
            mx.eval(am, mv)
            t = int(am.item())
            ids.append(t)
            lp += float(mv.item())
            if t in self._stop or len(ids) >= max_tokens:
                return ids, lp
            feed = mx.array([[t]])

    def _greedy(self, st: dict, max_tokens: int) -> tuple[list[int], float]:
        t0 = st["t0"]
        return self._continue(st, [t0], float(st["lp0"][t0]), max_tokens)

    # ---- candidates ---------------------------------------------------------------------------

    def _candidates(self, lines: list[str], kind: str, homophone_pairs) -> list[dict]:
        out = []
        for li, line in enumerate(lines):
            for rank, var in enumerate(_line_variants(line, homophone_pairs)):
                ids = self._encode(var)
                if ids:
                    out.append({"kind": kind, "line": li, "rank": rank, "ids": ids + [self._im_end], "lp": None})
        return out

    def _add_within_budget(self, tree: _Tree, cands: list[dict]) -> list[tuple[dict, int]]:
        """Add candidates to the tree, every line's most canonical variants first, until the
        tree is as large as one pass should be."""
        items = []
        for c in sorted(cands, key=lambda c: c["rank"]):
            if len(tree.tok) >= MAX_TREE_NODES:
                break
            items.append((c, tree.add_seq(c["ids"])))
        return items

    def _score_final(self, st: dict, cands: list[dict], margin_nats: float, max_tokens: int, prune: bool) -> dict:
        """Free transcript + candidate scores from the prompt cache. Fills cand['lp'] (None when
        the candidate's first token alone puts it out of reach; cand['bound'] is then its ceiling)."""
        lp0, t0 = st["lp0"], st["t0"]
        for c in cands:
            c["bound"] = float(lp0[c["ids"][0]])
        slack = margin_nats + 1.5
        scored = 0

        def reachable(free_lp: float, pending: list[dict]) -> list[dict]:
            return [c for c in pending if not prune or c["bound"] >= free_lp - slack]

        def fill(tree: _Tree, items: list[tuple[dict, int]]) -> None:
            for c, i in items:
                c["lp"] = tree.total(i)

        if cands and any(c["ids"][0] == t0 for c in cands):
            # The greedy path starts down an expected line: score the tree first and read the
            # free transcript off it for as long as it stays on a candidate.
            # (anything this first cut leaves out is re-checked below once the free logp is known)
            first = [c for c in cands if not prune or c["bound"] >= float(lp0[t0]) - slack]
            tree = _Tree(self, st)
            items = self._add_within_budget(tree, first)
            tree.run()
            scored += len(tree.tok)
            fill(tree, items)
            ids, done, free_lp = tree.walk(self._stop)
            tried = {id(c) for c in first}
            rest = [c for c in cands if id(c) not in tried]
            if not done:
                ids, free_guess = self._continue(st, ids, free_lp, max_tokens)
                rest = reachable(free_guess, rest)
                tree2 = _Tree(self, st)
                i_free = tree2.add_seq(ids)
                items = self._add_within_budget(tree2, rest)
                tree2.run()
                scored += len(tree2.tok)
                fill(tree2, items)
                free_lp = tree2.total(i_free)
            else:
                rest = reachable(free_lp, rest)
                if rest:
                    tree2 = _Tree(self, st)
                    items = self._add_within_budget(tree2, rest)
                    tree2.run()
                    scored += len(tree2.tok)
                    fill(tree2, items)
            speculative = True
        else:
            ids, free_guess = self._greedy(st, max_tokens)
            free_lp = free_guess
            live = reachable(free_guess, cands)
            if live:
                tree = _Tree(self, st)
                i_free = tree.add_seq(ids)
                items = self._add_within_budget(tree, live)
                tree.run()
                scored += len(tree.tok)
                fill(tree, items)
                free_lp = tree.total(i_free)
            speculative = False
        return {"free_ids": ids, "free_lp": free_lp, "nodes": scored, "speculative": speculative}

    def _verify(
        self,
        aud,
        lang: str,
        free_ids: list[int],
        max_tokens: int,
        seqs: list[list[int]] | None = None,
        body: list[int] | None = None,
        line_bar: float = 0.0,
    ) -> dict:
        """Second opinion under the OTHER language's prompt (same audio encoding, one more
        prompt pass). Scores the locked-prompt free transcript and the candidate line there and
        compares them with that prompt's own greedy transcript.

        The greedy transcript is read off the tree while it follows a scored path; it is only
        finished token by token when a verdict depends on it (a partial greedy logp is an upper
        bound of the final one, which is enough to clear most genuine speech)."""
        st = self._prefill(aud, SYSTEM_PROMPTS[OTHER_LANG[lang]])
        tree = _Tree(self, st)
        i_free = tree.add_seq(free_ids)
        idx = [tree.add_seq(s) for s in (seqs or [])]
        handles = tree.add_body(body, self._end_tokens) if body else None
        tree.run()
        free_lp = tree.total(i_free)
        line_lp = max((tree.total(i) for i in idx), default=None)
        if handles:
            step, ends = handles
            line_lp = float(tree.pair_lp[step].sum()) + float(np.logaddexp.reduce(tree.pair_lp[ends[-1]]))
        free_bar = self._guard_bar(len(free_ids), GUARD_FREE_FACTOR)
        ids, done, lp = tree.walk(self._stop)
        if not done and (free_lp - lp < -free_bar or (line_lp is not None and line_lp - lp < -line_bar)):
            ids, lp = self._continue(st, ids, lp, max_tokens)
            done = True
        return {
            "text": self._decode(ids) if done else None,
            "free_is_translation": free_lp - lp < -free_bar,
            "line_gap": None if line_lp is None else line_lp - lp,
            "line_blocked": line_lp is not None and line_lp - lp < -line_bar,
            "nodes": len(tree.tok),
        }

    @staticmethod
    def _guard_bar(n_tokens: int, factor: float = 1.0) -> float:
        return factor * (GUARD_BASE + GUARD_PER_TOKEN * n_tokens)

    # ---- public API ---------------------------------------------------------------------------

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
        """Transcribe a base64 WAV with optional likelihood steering (runs on the MLX worker)."""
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

    def transcribe_partial(
        self,
        wav_b64: str,
        *,
        lang: str | None = None,
        expected_lines: list[str] | None = None,
        homophone_pairs: list[tuple[str, str]] | None = None,
        margin: float | None = None,
    ) -> dict[str, Any]:
        """Fast live transcript of the audio so far, steered towards prefixes of expected lines."""
        return self._worker.submit(
            self._partial_on_worker, wav_b64, lang, expected_lines, homophone_pairs, margin
        ).result()

    def _transcribe_on_worker(
        self,
        wav_b64: str,
        *,
        expected_lines=None,
        confusables=None,
        boost_phrases=None,  # deliberately unused: see module docstring / report
        homophone_pairs=None,
        margin=None,
        lead: float = 0.0,
        enable_boost_proposal: bool = True,
        lang: str | None = None,
    ) -> dict[str, Any]:
        self._ensure_loaded_on_worker()
        lang = lang if lang in ("es", "en") else None
        eff_margin = DEFAULT_MARGIN if margin is None else max(0.0, float(margin))
        margin_nats = eff_margin * MARGIN_SCALE
        t0 = time.perf_counter()
        pcm, duration_s = _decode_wav_b64(wav_b64)
        has_speech, onset_ms = _speech_activity(pcm) if VAD_ENABLED else (len(pcm) >= 1600, None)

        res: dict[str, Any] = {
            "text": "",
            "free_text": "",
            "steered": False,
            "matched_kind": "empty",
            "decoy_blocked": False,
            "best_decoy": None,
            "gap": None,
            "free_logp": None,
            "best_expected": None,
            "best_expected_gap": None,
            "candidates_scored": 0,
            "lang": lang,
            "lang_penalty": 0.0,
            "foreign_words": [],
            "guard_blocked": False,
            "guard_gap": None,
            "margin": eff_margin,
            "margin_nats": round(margin_nats, 2),
            "ms": 0,
            "audio_s": round(duration_s, 2),
            "onset_ms": onset_ms,
            "words": [],
            "model": self.model_id,
            "cost": 0.0,
        }
        if not has_speech:
            res["ms"] = round((time.perf_counter() - t0) * 1000)
            return res

        expected = list(dict.fromkeys(s.strip() for s in (expected_lines or []) if s and s.strip()))[:30]
        decoys = list(dict.fromkeys(s.strip() for s in (confusables or []) if s and s.strip()))[:12]
        steering = margin_nats > 0.0 and bool(expected)
        max_tokens = min(200, 24 + int(12 * duration_s))

        stages = {"start": t0}
        aud = self._encode_audio(pcm)
        stages["audio"] = time.perf_counter()
        st = self._prefill(aud, SYSTEM_PROMPTS[lang])
        stages["prompt"] = time.perf_counter()

        cands: list[dict] = []
        if steering:
            cands = self._candidates(expected, "expected", homophone_pairs) + self._candidates(
                decoys, "decoy", homophone_pairs
            )
        scored = self._score_final(st, cands, margin_nats, max_tokens, prune=lead <= 0.0)
        stages["decode_score"] = time.perf_counter()
        free_ids, free_lp = scored["free_ids"], scored["free_lp"]
        free_text = self._decode(free_ids)

        free_letters = _letters(free_text)

        def best_per_line(kind: str, lines: list[str]) -> list[tuple[float, str, bool, int]]:
            """(logp or ceiling, line, exact?, tokens of the best variant), best first. Lines far
            too short to be the whole utterance are left out."""
            best: dict[int, tuple[float, bool, int]] = {}
            for c in cands:
                if c["kind"] != kind or _letters(lines[c["line"]]) < MIN_LENGTH_RATIO * free_letters:
                    continue
                val, exact = (c["lp"], True) if c["lp"] is not None else (c["bound"], False)
                cur = best.get(c["line"])
                if cur is None or (exact, val) > (cur[1], cur[0]):
                    best[c["line"]] = (val, exact, len(c["ids"]))
            return sorted(((v, lines[li], ex, n) for li, (v, ex, n) in best.items()), key=lambda x: (x[2], x[0]), reverse=True)

        exp_scored = best_per_line("expected", expected)
        decoy_scored = best_per_line("decoy", decoys)

        chosen_text, matched_kind, steered = free_text, "free", False
        chosen_gap = 0.0
        decoy_blocked = False
        best_decoy = None
        accepted: tuple[float, str, int] | None = None
        if exp_scored:
            best_lp, best_line, exact, best_n = exp_scored[0]
            res["best_expected"] = best_line
            res["best_expected_gap"] = round(best_lp - free_lp, 3)
            chosen_gap = round(best_lp - free_lp, 3)
            if exact:
                exact_decoys = [d for d in decoy_scored if d[2]]
                runner_up = exp_scored[1][0] if len(exp_scored) > 1 else -math.inf
                if exact_decoys and exact_decoys[0][0] > best_lp + 0.25:
                    # the audio fits a semantic-contrast decoy better than any expected line
                    decoy_blocked = True
                    best_decoy = exact_decoys[0][1]
                elif best_lp - free_lp >= -margin_nats and (lead <= 0.0 or best_lp - runner_up >= lead):
                    accepted = (best_lp, best_line, best_n)

        # Second opinion under the other language's prompt: catches translations.
        if lang and GUARD_ENABLED:
            seqs = None
            if accepted is not None:
                li = expected.index(accepted[1])
                mine = [c for c in cands if c["kind"] == "expected" and c["line"] == li and c["lp"] is not None]
                seqs = [c["ids"] for c in sorted(mine, key=lambda c: -c["lp"])[:24]]
            verdict = self._verify(
                aud, lang, free_ids, max_tokens, seqs=seqs, line_bar=self._guard_bar(accepted[2]) if accepted else 0.0
            )
            stages["verify"] = time.perf_counter()
            scored["nodes"] += verdict["nodes"]
            other_text = verdict["text"]
            replace_free = verdict["free_is_translation"] and bool(other_text) and _norm_text(other_text) != _norm_text(free_text)
            if accepted is not None:
                res["guard_gap"] = round(verdict["line_gap"], 3)
                if verdict["line_blocked"]:
                    res["guard_blocked"] = True
                    if other_text and _norm_text(free_text) == _norm_text(accepted[1]):
                        replace_free = True  # never hand the rejected line back as the "free" text
                    accepted = None
            if replace_free and accepted is None:
                free_text = other_text
            res["other_prompt_text"] = other_text

        if accepted is not None:
            chosen_text = accepted[1]
            matched_kind = "expected"
            steered = _norm_text(accepted[1]) != _norm_text(free_text)
        else:
            chosen_text = free_text
        if not chosen_text:
            matched_kind = "empty"

        res.update(
            {
                "text": chosen_text,
                "free_text": free_text,
                "steered": steered,
                "matched_kind": matched_kind,
                "decoy_blocked": decoy_blocked,
                "best_decoy": best_decoy,
                "gap": chosen_gap,
                "free_logp": round(free_lp, 3),
                "candidates_scored": len([c for c in cands if c["lp"] is not None]) + 1,
                "tree_nodes": scored["nodes"],
                "scoring": "tree" if self._tree_ok else "flat",
                "speculative": scored["speculative"],
                "stages_ms": {
                    k: round((v - prev) * 1000)
                    for (k, v), prev in zip(list(stages.items())[1:], list(stages.values()))
                },
                "foreign_words": foreign_words(free_text, lang) if lang else [],
                "ms": round((time.perf_counter() - t0) * 1000),
            }
        )
        return res

    def _partial_on_worker(self, wav_b64, lang, expected_lines, homophone_pairs, margin) -> dict[str, Any]:
        """Live steering: the audio so far is a PREFIX of the utterance, so every prefix of every
        expected line is scored as "this is all that has been said so far" (its cumulative
        teacher-forced logp plus the probability of stopping right there) against the free
        transcript of the same audio. Whole words only; half the final margin."""
        self._ensure_loaded_on_worker()
        lang = lang if lang in ("es", "en") else None
        eff_margin = DEFAULT_MARGIN if margin is None else max(0.0, float(margin))
        margin_nats = eff_margin * MARGIN_SCALE * PARTIAL_MARGIN_FRACTION
        t0 = time.perf_counter()

        def done(text: str, free_text: str, steered: bool) -> dict[str, Any]:
            return {"text": text, "free_text": free_text, "steered": steered, "ms": round((time.perf_counter() - t0) * 1000)}

        pcm, duration_s = _decode_wav_b64(wav_b64)
        if len(pcm) < 3200:
            return done("", "", False)
        has_speech, _ = _speech_activity(pcm) if VAD_ENABLED else (True, None)
        if not has_speech:
            return done("", "", False)

        max_tokens = min(64, 10 + int(10 * duration_s))
        aud = self._encode_audio(pcm)
        st = self._prefill(aud, SYSTEM_PROMPTS[lang])
        lp0, t0_tok = st["lp0"], st["t0"]

        lines = list(dict.fromkeys(x.strip() for x in (expected_lines or []) if x and x.strip()))[:30]
        bodies: list[tuple[float, int, list[int]]] = []  # (first-token logp, line index, tokens)
        if margin_nats > 0.0 and self._tree_ok:
            floor = float(lp0[t0_tok]) - margin_nats - 4.0
            for li, line in enumerate(lines):
                spellings = _line_bodies(line, homophone_pairs)[0][:6]
                # clipped audio often comes back without the sentence-initial capital
                spellings += [b[0].lower() + b[1:] for b in spellings[:2] if b[0].isupper()]
                for body in spellings:
                    ids = self._encode(body)
                    if ids and float(lp0[ids[0]]) >= floor:
                        bodies.append((float(lp0[ids[0]]), li, ids))
            bodies.sort(key=lambda b: -b[0])
            bodies = bodies[:16]

        if not bodies:
            ids, _ = self._greedy(st, max_tokens)
            text = self._decode(ids)
            return done(text, text, False)

        tree = _Tree(self, st)
        handles = [tree.add_body(ids, self._end_tokens) for _, _, ids in bodies]
        tree.run()
        ids, finished, free_lp = tree.walk(self._stop)
        if not finished:
            ids, free_lp = self._continue(st, ids, free_lp, max_tokens)
        free_text = self._decode(ids)

        best = None  # (score, line index, body tokens, prefix length)
        for (_, li, body), (step, ends) in zip(bodies, handles):
            cum = np.cumsum(tree.pair_lp[step])
            stop = np.array([np.logaddexp.reduce(tree.pair_lp[e]) for e in ends])
            score = cum + stop  # "exactly these u tokens, then nothing more"
            u = int(np.argmax(score))
            if score[-1] >= score[u] - 1.0:
                u = len(body) - 1  # the whole line explains the audio about as well
            if best is None or score[u] > best[0]:
                best = (float(score[u]), li, body, u + 1)

        text, steered = free_text, False
        if best is not None and best[0] >= free_lp - margin_nats:
            score, li, body, u = best
            line = lines[li]
            if u >= len(body):
                shown = line
            else:
                n_words = len(self._tok.decode(body[:u]).split())
                if not self._starts_word(body[u]):
                    n_words -= 1  # the last word is still being spoken
                # a one-word fragment of a longer line is too little evidence to show
                shown = " ".join(line.split()[:n_words]).rstrip(",;:") if n_words >= 2 else ""
            if shown and lang and GUARD_ENABLED:
                verdict = self._verify(aud, lang, ids, max_tokens, body=body[:u], line_bar=self._guard_bar(u + 1))
                if verdict["line_blocked"]:
                    shown = ""
                    if verdict["text"] and _norm_text(free_text) and _norm_text(line).startswith(_norm_text(free_text)):
                        text = free_text = verdict["text"]  # the free transcript was a translation too
            if shown:
                text, steered = shown, _norm_text(shown) != _norm_text(free_text)
        return done(text, free_text, steered)


# Singleton engine shared across HTTP handler threads
ENGINE = LfmASR()
