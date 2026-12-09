#!/usr/bin/env python3
"""Re-cut Habla scene content so every drill lists the chunks that cover every word it uses.

Deterministic and idempotent: no LLM calls, no randomness. Everything that needs human-quality
text (explainer notes for filler chunks, new chunks, splits, prompt wording) is hand-authored in
`scene_gen/recut_patches.json` next to this file.

    .venv/bin/python scene_gen/recut_chunks.py                  # re-cut both scenes, then lint
    .venv/bin/python scene_gen/recut_chunks.py --check          # lint the files on disk only
    .venv/bin/python scene_gen/recut_chunks.py --voice-lines lines.json   # every speakable line
    .venv/bin/python scene_gen/recut_chunks.py --report         # dry run with a verbose report

The pristine input is kept in `scene_gen/runs/pre_recut/<scene>.json` (written once, never
overwritten). Every run re-derives the output from that backup, so running twice is a no-op.
Output goes to both `app/content/<scene>.json` and `HablaApp/Habla/Resources/Content/<scene>.json`.
NOTE: because of that, hand edits to the two output files are overwritten by the next run. Change
the source content in the backup, or (better) through `recut_patches.json`.

Rules worth knowing (they are stricter than "a word of the chunk appears in the text"):
  * a drill lists a chunk only if the chunk's text occurs contiguously in the drill's text
    (a frame: with one of its slot's values). Ids an item listed before that do not occur are
    dropped; a seed whose words all sit inside a longer listed chunk is dropped too.
  * a frame with no words of its own (`{DRINK_SIZE}`) is never listed; its filler is.
  * annotated utterances keep such loose ids (they share at least one word), drills never do.
  * chunk drills are generated for every chunk used by an item, a variant or a listen_pool entry
    (plus, for comp_only chunks, any NPC annotated utterance), so nothing is used unintroduced.

What the re-cut does (see `recut_scene`):
  1. apply authored patches: english fixes, track promotions, chunk splits, new chunks
  2. add one filler chunk per slot value (reusing an existing chunk with the same text)
  3. tag every chunk with kind / cognate / complexity
  4. recompute chunk_ids for every curriculum item and slot variant so they cover every word
  5. recompute annotated_utterances[*].chunk_ids
  6. generate curriculum.listen_pool (fully covered NPC lines) and curriculum.chunk_drills
     (6b: copy authored lessons / mini_roleplays / comprehension_conversations / missions into
     curriculum; every lesson target chunk gets a drill, every chunk they let the learner hear a
     listening drill if it is comp_only)
  7. write meta.recut, then lint (`lint_lessons`: refs exist, targets are speakable and <= 5 words,
     and every mini-roleplay turn is winnable with the target chunks of lessons 1..k)
"""
from __future__ import annotations

import argparse
import copy
import difflib
import itertools
import json
import os
import re
import sys
import unicodedata
from collections import Counter
from typing import Any

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SCENES = ["cafe", "restaurant"]
OUT_DIRS = [
    os.path.join(ROOT, "app", "content"),
    os.path.join(ROOT, "HablaApp", "Habla", "Resources", "Content"),
]
BACKUP_DIR = os.path.join(ROOT, "scene_gen", "runs", "pre_recut")
PATCH_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "recut_patches.json")
RECUT_VERSION = 1
MAX_SAID_WORDS = 5          # a non-frame chunk the learner has to say may not be longer
MAX_HEARD_WORDS = 10        # a comp_only chunk may not be longer
REPAIR_LINE = "Perdón, ¿me puedes repetir eso?"
VOICE_MAX_CHARS = 400       # app/tts.py MAX_CHARS
SLOT_RE = re.compile(r"\{(\w+)\}")
DIALECT_LABEL = {
    "mexico": "Mexican Spanish", "spain": "Spain", "argentina": "Argentina", "colombia": "Colombia",
}
# hand-authored lesson structure, copied verbatim from recut_patches.json scenes.<scene> into curriculum
CURRICULUM_EXTRAS = ("lessons", "mini_roleplays", "comprehension_conversations", "missions")
MISSION_COMPLICATIONS = {"never", "sometimes", "always"}
CONV_LINES = (4, 6)         # a comprehension conversation has 4-6 lines
QUESTION_STARTS = {
    "could", "can", "do", "does", "did", "is", "are", "would", "will", "what", "where", "how",
    "which", "who", "when", "shall", "may", "should", "have", "has",
}


# ------------------------------------------------------------------ text helpers

def norm(text: str) -> str:
    """Same normalisation as app/server.py norm(): lowercase, strip accents and punctuation."""
    text = unicodedata.normalize("NFD", (text or "").lower())
    text = "".join(c for c in text if unicodedata.category(c) != "Mn")
    return " ".join(re.findall(r"[a-z0-9]+", text))


def toks(text: str) -> list[str]:
    return norm(text).split()


def slug(text: str) -> str:
    return "_".join(toks(text))


def find_all(sub: list[str], seq: list[str]) -> list[int]:
    n = len(sub)
    if not n:
        return []
    return [i for i in range(len(seq) - n + 1) if seq[i:i + n] == sub]


def cap_first(text: str) -> str:
    """Capitalise the first letter, skipping leading punctuation such as ¿ or ¡."""
    for i, ch in enumerate(text):
        if ch.isalpha():
            return text[:i] + ch.upper() + text[i + 1:]
    return text


def close_marks(text: str) -> str:
    """Balance Spanish question / exclamation marks that the chunk text left open on one side."""
    text = text.strip()
    if text.count("¿") > text.count("?"):
        text = text.rstrip(".,;: ") + "?"
    if text.count("¡") > text.count("!"):
        text = text.rstrip(".,;: ") + "!"
    if text.count("?") > text.count("¿"):
        text = "¿" + text
    if text.count("!") > text.count("¡"):
        text = "¡" + text
    return text


def sentence_es(text: str) -> str:
    """Chunk text as a stand-alone line: capitalised, ¿? closed, final period if nothing else."""
    text = close_marks(text.strip().rstrip(",;:"))
    if text and text[-1] not in ".?!…":
        text += "."
    return cap_first(text)


def sentence_en(text: str, question: bool = False, tag: str = "") -> str:
    """English prompt: capitalised, closed with . or ?, with an optional '(Mexican Spanish)' tag."""
    text = text.strip().rstrip(",;:")
    if text and text[-1] not in ".?!…":
        first = (re.findall(r"[a-z']+", text.lower()) or [""])[0]
        text += "?" if (question or first in QUESTION_STARTS) else "."
    if tag:
        text = f"{text[:-1]} ({tag}){text[-1]}"
    return cap_first(text)


def voice_text(text: str) -> str:
    return " ".join((text or "").split())[:VOICE_MAX_CHARS]


def dedupe(seq):
    out = []
    for x in seq:
        if x not in out:
            out.append(x)
    return out


# ------------------------------------------------------------------ chunk index

class Index:
    """Chunks + slots of one scene, with the matching used for coverage."""

    def __init__(self, form_chunks: list[dict], atomic_slots: list[dict], glue: set[str]):
        self.chunks = {c["chunk_id"]: c for c in form_chunks}
        self.slots = {s["slot_id"]: s for s in atomic_slots}
        self.glue = glue
        self.filler_of: dict[tuple[str, str], str] = {}
        for cid, c in self.chunks.items():
            for sid in c.get("slot_ids") or []:
                self.filler_of[(sid, norm(c["text_es"]))] = cid
        self._exp: dict[str, list] = {}

    def slot_ids(self, c: dict) -> list[str]:
        return SLOT_RE.findall(c["text_es"])

    def fixed(self, c: dict) -> list[str]:
        return toks(SLOT_RE.sub(" ", c["text_es"]))

    def expansions(self, cid: str) -> list[tuple[list[str], list[tuple[int, int, str, str]]]]:
        """Every concrete token sequence of a chunk: (tokens, [(offset, length, filler_id, slot_id)])."""
        if cid in self._exp:
            return self._exp[cid]
        c = self.chunks[cid]
        parts = SLOT_RE.split(c["text_es"])
        outs: list[tuple[list[str], list]] = [([], [])]
        for i, part in enumerate(parts):
            if i % 2 == 0:
                outs = [(t + toks(part), f) for t, f in outs]
            else:
                nxt = []
                for t, f in outs:
                    for v in self.slots.get(part, {}).get("values", []):
                        vt = toks(v["es"])
                        fid = self.filler_of.get((part, norm(v["es"])))
                        if vt and fid:
                            nxt.append((t + vt, f + [(len(t), len(vt), fid, part)]))
                outs = nxt
        self._exp[cid] = outs
        return outs

    def matches(self, cid: str, seq: list[str], slot_values: dict[str, str] | None = None) -> list[dict]:
        """Contiguous occurrences of a chunk in seq. For a frame, one match per start position:
        the variant's own slot value if given, otherwise the longest slot value that fits."""
        want = {s: norm(v) for s, v in (slot_values or {}).items()}
        best: dict[int, tuple] = {}
        for tokens, fillers in self.expansions(cid):
            for start in find_all(tokens, seq):
                wanted = sum(
                    1 for off, ln, fid, sid in fillers
                    if want.get(sid) == " ".join(tokens[off:off + ln])
                )
                key = (wanted, len(tokens))
                if start not in best or key > best[start][0]:
                    best[start] = (key, tokens, fillers)
        out = []
        for start in sorted(best):
            _, tokens, fillers = best[start]
            out.append({
                "cid": cid, "start": start, "end": start + len(tokens),
                "fillers": [(start + off, ln, fid) for off, ln, fid, _ in fillers],
            })
        return out

    # -------------------------------------------------------------- coverage

    def cover(self, text: str, seeds: list[str], *, said: bool,
              slot_values: dict[str, str] | None = None, keep_loose: bool = False) -> dict:
        """chunk ids covering `text`.

        Start from `seeds` (kept only when they really occur in the text), add the filler of every
        frame, then greedily add other chunks, longest match first, for words still uncovered.
        `said`: the learner speaks this text, so prod_and_comp chunks win over comp_only ones.
        `keep_loose`: keep a seed that does not occur contiguously but shares a word with the text
        (used for annotated utterances only; such a seed covers nothing).
        """
        seq = toks(text)
        cov = [False] * len(seq)
        listed: dict[str, tuple[int, int]] = {}
        dropped: list[str] = []
        overlaps: list[str] = []
        added: list[str] = []

        def apply(m: dict) -> None:
            for i in range(m["start"], m["end"]):
                cov[i] = True
            listed.setdefault(m["cid"], (m["start"], -(m["end"] - m["start"])))
            for fstart, ln, fid in m["fillers"]:
                listed.setdefault(fid, (fstart, -ln))

        def gains(m: dict) -> bool:
            return any(not cov[i] and seq[i] not in self.glue for i in range(m["start"], m["end"]))

        def any_gain(m: dict) -> bool:
            return any(not cov[i] for i in range(m["start"], m["end"]))

        seed_matches = []
        for cid in seeds:
            c = self.chunks.get(cid)
            if c is None or (self.slot_ids(c) and not self.fixed(c)):
                dropped.append(cid)          # unknown id, or a frame with no words of its own
                continue
            ms = self.matches(cid, seq, slot_values)
            if ms:
                seed_matches += [(-(m["end"] - m["start"]), m["start"], seeds.index(cid), m) for m in ms]
            elif keep_loose and (set(self.fixed(c)) & set(seq)):
                first = min(i for i, w in enumerate(seq) if w in set(self.fixed(c)))
                listed.setdefault(cid, (first, 0))
            else:
                dropped.append(cid)
        for _, _, _, m in sorted(seed_matches, key=lambda x: x[:3]):   # longest first
            if keep_loose or any_gain(m):
                apply(m)
        # a seed whose words are all inside longer seeds adds nothing: one word, one chunk
        dropped += [cid for cid in seeds if cid not in listed and cid not in dropped]

        for sid, val in (slot_values or {}).items():
            fid = self.filler_of.get((sid, norm(val)))
            if fid and fid not in listed:
                for m in self.matches(fid, seq):
                    if gains(m):
                        apply(m)
                        added.append(fid)

        cands = []
        for cid, c in self.chunks.items():
            if cid in listed or not self.fixed(c):
                continue
            rank = 1 if (said and c["track"] != "prod_and_comp") else 0
            for m in self.matches(cid, seq, slot_values):
                cands.append((rank, -(m["end"] - m["start"]), m["start"], cid, m))
        cands.sort(key=lambda x: x[:4])
        for allow_overlap in (False, True):
            for _, _, _, cid, m in cands:
                if not gains(m):
                    continue
                if any(cov[i] for i in range(m["start"], m["end"])):
                    if not allow_overlap:
                        continue
                    overlaps.append(cid)
                apply(m)
                added.append(cid)

        order = sorted(listed, key=lambda k: (listed[k], seeds.index(k) if k in seeds else 10**6, k))
        uncovered = [seq[i] for i in range(len(seq)) if not cov[i] and seq[i] not in self.glue]
        return {"chunk_ids": order, "uncovered": uncovered, "dropped": dropped,
                "added": dedupe(added), "overlaps": overlaps}

    def check(self, text: str, chunk_ids: list[str]) -> tuple[list[str], list[str]]:
        """Lint view of one line: (uncovered non-glue words, listed chunks that do not occur)."""
        seq = toks(text)
        cov = [False] * len(seq)
        idle = []
        for cid in chunk_ids:
            if cid not in self.chunks:
                continue
            ms = self.matches(cid, seq)
            if not ms:
                idle.append(cid)
            for m in ms:
                # a frame covers only its own words: the slot must be covered by a listed filler
                slot = {i for fstart, ln, _ in m["fillers"] for i in range(fstart, fstart + ln)}
                for i in range(m["start"], m["end"]):
                    if i not in slot:
                        cov[i] = True
        return [seq[i] for i in range(len(seq)) if not cov[i] and seq[i] not in self.glue], idle


# ------------------------------------------------------------------ chunk tagging

def word_count(c: dict) -> int:
    return len(toks(SLOT_RE.sub(" ", c["text_es"])))


def is_cognate(c: dict, glue: set[str], force_true: set[str], force_false: set[str]) -> bool:
    """Transparent to an English speaker: every content word has a near-identical English word
    in the chunk's own gloss. Errs toward False; `cognate_true/false` in the patch file override."""
    cid = c["chunk_id"]
    if cid in force_true:
        return True
    if cid in force_false or SLOT_RE.search(c["text_es"]):
        return False
    es = [w for w in toks(c["text_es"]) if w not in glue]
    en = toks(c["english"].replace("-", ""))
    if not es:
        return False
    for w in es:
        ok = False
        for e in en:
            if w == e:
                ok = True
            elif len(w) >= 5 and len(e) >= 5 and difflib.SequenceMatcher(None, w, e).ratio() >= 0.8:
                ok = True
        if not ok:
            return False
    return True


def complexity_of(c: dict) -> int:
    n = word_count(c)
    base = 1 if n <= 2 else 2 if n <= 4 else 3 if n <= 6 else 4 if n <= 9 else 5
    if SLOT_RE.search(c["text_es"]):
        base += 1
    if c.get("cognate"):
        base -= 1
    return max(1, min(5, base))


# ------------------------------------------------------------------ source / backup

def load_source(scene: str) -> tuple[dict, bool]:
    """Pristine pre-recut content: the backup if there is one, else the live file (backed up now)."""
    backup = os.path.join(BACKUP_DIR, f"{scene}.json")
    if not os.path.isfile(backup):
        live = os.path.join(OUT_DIRS[0], f"{scene}.json")
        with open(live, "rb") as f:
            raw = f.read()
        if "recut" in (json.loads(raw.decode("utf-8")).get("meta") or {}):
            sys.exit(f"{live} is already re-cut and {backup} is missing: cannot recover the original.")
        os.makedirs(BACKUP_DIR, exist_ok=True)
        with open(backup, "xb") as f:      # never overwrites
            f.write(raw)
        print(f"[{scene}] saved original to {os.path.relpath(backup, ROOT)}")
    with open(backup, encoding="utf-8") as f:
        text = f.read()
    return json.loads(text), text.endswith("\n")


def dump(data: dict, trailing_newline: bool) -> str:
    return json.dumps(data, ensure_ascii=False, indent=2) + ("\n" if trailing_newline else "")


def load_patches() -> dict:
    with open(PATCH_PATH, encoding="utf-8") as f:
        return json.load(f)


# ------------------------------------------------------------------ the re-cut

def recut_scene(scene: str, src: dict, patches: dict, all_ids: dict[str, str]) -> tuple[dict, dict]:
    """Returns (new content, report). `all_ids`: chunk_id -> normalised text across all scenes,
    so that one id never means two different texts."""
    data = copy.deepcopy(src)
    sp = (patches.get("scenes") or {}).get(scene) or {}
    glue = set(patches["glue_words"])
    ab = data["abstraction"]
    cur = data["curriculum"]
    chunks: list[dict] = ab["form_chunks"]
    by_id = {c["chunk_id"]: c for c in chunks}
    by_text = {norm(c["text_es"]): c["chunk_id"] for c in chunks if not SLOT_RE.search(c["text_es"])}
    report: dict[str, Any] = {"errors": [], "notes": []}
    err = report["errors"].append

    def new_id(text_es: str, wanted: str | None = None) -> str:
        base = wanted or "F:" + slug(text_es)
        cid, n = base, 1
        key = norm(text_es)
        while (cid in by_id) or (cid in all_ids and all_ids[cid] != key):
            n += 1
            cid = f"{base}_{n}"
        all_ids[cid] = key
        return cid

    def make_chunk(spec: dict, defaults: dict) -> dict:
        return {
            "chunk_id": spec["chunk_id"],
            "text_es": spec["text_es"],
            "english": spec["english"],
            "meaning_codes": list(spec.get("meaning_codes", defaults.get("meaning_codes", []))),
            "track": spec.get("track", defaults.get("track", "comp_only")),
            "dialect": spec.get("dialect", defaults.get("dialect", "pan_hispanic")),
            "buildup_from": [],
            "explainer_note": spec["explainer_note"],
        }

    # 1a. english fixes and track promotions on existing chunks
    for cid, english in (sp.get("english_overrides") or {}).items():
        if cid in by_id:
            by_id[cid]["english"] = english
        else:
            err(f"english_overrides: unknown chunk {cid}")
    for cid in sp.get("promote_to_prod") or []:
        if cid in by_id:
            by_id[cid]["track"] = "prod_and_comp"
        else:
            err(f"promote_to_prod: unknown chunk {cid}")

    # 1b. splits: replace one long chunk by 2-3 shorter ones everywhere
    split_map: dict[str, list[str]] = {}
    for old, parts in (sp.get("splits") or {}).items():
        if old not in by_id:
            err(f"splits: unknown chunk {old}")
            continue
        orig = by_id[old]
        if toks(" ".join(p["text_es"] for p in parts)) != toks(orig["text_es"]):
            err(f"splits: parts of {old} do not add up to its text")
        new_ids, new_chunks = [], []
        for p in parts:
            existing = by_text.get(norm(p["text_es"]))
            if existing and existing != old:
                new_ids.append(existing)
                continue
            cid = new_id(p["text_es"], p.get("chunk_id"))
            c = make_chunk({**p, "chunk_id": cid}, orig)
            new_chunks.append(c)
            new_ids.append(cid)
        pos = chunks.index(orig)
        chunks[pos:pos + 1] = new_chunks
        del by_id[old]
        by_text.pop(norm(orig["text_es"]), None)
        for c in new_chunks:
            by_id[c["chunk_id"]] = c
            by_text[norm(c["text_es"])] = c["chunk_id"]
        split_map[old] = new_ids

    def remap(ids: list[str]) -> list[str]:
        return dedupe([n for i in ids for n in split_map.get(i, [i])])

    for c in chunks:
        c["buildup_from"] = [i for i in remap(c.get("buildup_from") or []) if i != c["chunk_id"]]
    for seq in ab.get("buildup_sequences") or []:
        for step in seq.get("steps") or []:
            step["chunk_ids"] = remap(step.get("chunk_ids") or [])

    # 1c. authored new chunks
    authored_ids = []
    for spec in sp.get("new_chunks") or []:
        key = norm(spec["text_es"])
        if not SLOT_RE.search(spec["text_es"]) and key in by_text:
            err(f"new_chunks: '{spec['text_es']}' already exists as {by_text[key]}")
            continue
        cid = new_id(spec["text_es"], spec.get("chunk_id"))
        c = make_chunk({**spec, "chunk_id": cid}, {})
        chunks.append(c)
        by_id[cid] = c
        if not SLOT_RE.search(c["text_es"]):
            by_text[key] = cid
        authored_ids.append(cid)

    # 2. filler chunks: one per value of every slot a frame (or an item variant) uses
    slots = {s["slot_id"]: s for s in ab["atomic_slots"]}
    for sid, extra in (sp.get("slot_value_additions") or {}).items():
        have = {norm(v["es"]) for v in slots[sid]["values"]}
        slots[sid]["values"].extend(v for v in extra if norm(v["es"]) not in have)
    frames_of: dict[str, list[dict]] = {}
    for c in chunks:
        for sid in SLOT_RE.findall(c["text_es"]):
            frames_of.setdefault(sid, []).append(c)
    variant_slots: set[str] = set()
    for it in cur["items"]:
        for v in it.get("slot_variants") or []:
            for sid, val in (v.get("slot_values") or {}).items():
                variant_slots.add(sid)
                if sid not in slots:
                    err(f"{it['id']}: unknown slot {sid}")
                elif norm(val) not in {norm(x["es"]) for x in slots[sid]["values"]}:
                    err(f"{it['id']} {v['variant_id']}: slot value '{val}' missing from {sid}; "
                        f"add it under slot_value_additions")
    said_slots = {
        sid for it in cur["items"] if it["kind"] == "prod"
        for v in it.get("slot_variants") or [] for sid in (v.get("slot_values") or {})
    }
    notes = patches.get("filler_notes") or {}
    new_fillers = []
    for s in ab["atomic_slots"]:
        sid = s["slot_id"]
        if sid not in frames_of and sid not in variant_slots:
            continue
        frames = frames_of.get(sid, [])
        codes = sorted({m for f in frames for m in f["meaning_codes"]})
        prod = any(f["track"] == "prod_and_comp" for f in frames) or sid in said_slots
        for v in s["values"]:
            key = norm(v["es"])
            cid = by_text.get(key)
            if cid:
                c = by_id[cid]
                if "slot_ids" not in c:
                    c["slot_ids"] = []
                if cid in new_fillers:         # a filler shared by several slots
                    c["meaning_codes"] = sorted(set(c["meaning_codes"]) | set(codes))
                if prod and c["track"] != "prod_and_comp":
                    if cid not in new_fillers:
                        report["notes"].append(f"{cid} promoted to prod_and_comp: it fills said slot {sid}")
                    c["track"] = "prod_and_comp"
                c["slot_ids"].append(sid)
                continue
            note = notes.get(v["es"])
            if not note:
                err(f"filler_notes: no authored explainer note for '{v['es']}'")
                note = "TODO"
            cid = new_id(v["es"])
            c = make_chunk(
                {"chunk_id": cid, "text_es": v["es"], "english": v["en"], "explainer_note": note},
                {"meaning_codes": codes, "track": "prod_and_comp" if prod else "comp_only",
                 "dialect": v.get("dialect", "pan_hispanic")},
            )
            c["kind"] = "filler"
            c["slot_ids"] = [sid]
            chunks.append(c)
            by_id[cid] = c
            by_text[key] = cid
            new_fillers.append(cid)

    # 3. kind / cognate / complexity on every chunk
    cog_true, cog_false = set(patches.get("cognate_true") or []), set(patches.get("cognate_false") or [])
    for c in chunks:
        slot_ids = c.pop("slot_ids", None)
        if SLOT_RE.search(c["text_es"]):
            c["kind"] = "frame"
        elif c["chunk_id"] in new_fillers:
            c["kind"] = "filler"
        else:
            c["kind"] = "phrase"
        if slot_ids is not None:
            c["slot_ids"] = slot_ids
        c["cognate"] = is_cognate(c, glue, cog_true, cog_false)
        c["complexity"] = complexity_of(c)

    ix = Index(chunks, ab["atomic_slots"], glue)

    # 4. coverage of curriculum items and their variants
    fixed_items = 0
    item_log = []
    for it in cur["items"]:
        said = it["kind"] == "prod"
        text = it["target_es"] if said else it["text_es"]
        seeds = remap(it["chunk_ids"])
        res = ix.cover(text, seeds, said=said)
        if res["chunk_ids"] != it["chunk_ids"]:
            fixed_items += 1
        item_log.append((it["id"], text, it["chunk_ids"], res))
        it["chunk_ids"] = res["chunk_ids"]
        for v in it.get("slot_variants") or []:
            vres = ix.cover(v["target_es"], seeds, said=said, slot_values=v.get("slot_values"))
            item_log.append((f"{it['id']}#{v['variant_id']}", v["target_es"], None, vres))
            rebuilt = {}
            for k, val in v.items():
                if k == "chunk_ids":
                    continue
                rebuilt[k] = val
                if k == "slot_values":
                    rebuilt["chunk_ids"] = vres["chunk_ids"]
            rebuilt.setdefault("chunk_ids", vres["chunk_ids"])
            v.clear()
            v.update(rebuilt)
    report["item_log"] = item_log

    # 5. annotated utterances (all speakers), 6. listen pool (fully covered NPC lines)
    utts = {}
    for bu in data["utterances"]["beat_utterances"]:
        for u in bu["utterances"]:
            utts[u["utt_id"]] = (bu["speaker"], bu["beat_id"], u)
    authored_comp = {norm(it["text_es"]) for it in cur["items"] if it["kind"] == "comp"}
    pool, pool_seen = [], set(authored_comp)
    pool_stats = Counter()
    ann_stats = Counter()
    pool_fail = []
    for an in ab["annotated_utterances"]:
        speaker, beat_id, u = utts[an["utt_id"]]
        seeds = remap(an["chunk_ids"])
        res = ix.cover(u["text_es"], seeds, said=speaker == "learner", keep_loose=True)
        ann_stats[f"{speaker}_{'covered' if not res['uncovered'] else 'incomplete'}"] += 1
        if res["chunk_ids"] != an["chunk_ids"]:
            ann_stats["changed"] += 1
        an["chunk_ids"] = res["chunk_ids"]
        if speaker != "npc":
            continue
        key = norm(u["text_es"])
        if key in authored_comp:
            pool_stats["skipped_authored_comp_item"] += 1
            continue
        if key in pool_seen:
            pool_stats["skipped_duplicate_text"] += 1
            continue
        strict = ix.cover(u["text_es"], seeds, said=False)
        if strict["uncovered"]:
            pool_stats["skipped_uncovered"] += 1
            pool_fail.append((an["utt_id"], u["text_es"], strict["uncovered"]))
            continue
        pool_seen.add(key)
        pool_stats["kept"] += 1
        pool.append({
            "id": f"{scene}:u:{an['utt_id']}", "tier": 0, "complexity": 2, "kind": "comp",
            "group": "Listen", "text_es": u["text_es"], "english_gloss": u["english_gloss"],
            "utt_id": an["utt_id"], "beat_id": beat_id, "chunk_ids": strict["chunk_ids"],
            "meaning_codes": list(an.get("meaning_codes") or []), "prerequisites": [],
            "slot_variants": [],
            "asr_steering": {"expected": [u["english_gloss"]], "boost_phrases": [], "confusables": []},
        })
    report["pool_fail"] = pool_fail

    # 6b. lessons / mini-roleplays / comprehension conversations / missions (authored, linted later)
    for key in CURRICULUM_EXTRAS:
        if sp.get(key) is not None:
            cur[key] = copy.deepcopy(sp[key])
    extra = lesson_chunk_refs(cur)
    for cid in extra["target"] + extra["heard"]:
        if cid not in by_id:
            err(f"lessons: unknown chunk {cid}")

    # 7. chunk drills
    def slot_values(sid: str) -> list[dict]:
        return slots[sid]["values"]

    def region_tag(sid: str, v: dict) -> str:
        """'Mexican Spanish' etc. when a sibling slot value has the same English, else ''."""
        twins = [x for x in slot_values(sid) if x["en"] == v["en"]]
        return DIALECT_LABEL.get(v.get("dialect"), "") if len(twins) > 1 else ""

    def fill(c: dict, picks: dict[str, dict]) -> tuple[str, str, str]:
        es = SLOT_RE.sub(lambda m: picks[m.group(1)]["es"], c["text_es"])
        en = SLOT_RE.sub(lambda m: picks[m.group(1)]["en"], c["english"])
        tags = dedupe([t for sid, v in picks.items() for t in [region_tag(sid, v)] if t])
        return es, en, ", ".join(tags)

    def filler_id(sid: str, v: dict) -> str:
        return ix.filler_of[(sid, norm(v["es"]))]

    used: list[str] = []
    for it in cur["items"]:
        used += it["chunk_ids"]
        for v in it.get("slot_variants") or []:
            used += v["chunk_ids"]
    for p in pool:
        used += p["chunk_ids"]
    used += [cid for cid in extra["target"] if cid in by_id]     # every lesson target gets a drill
    used = dedupe(used)
    heard = dedupe(used + [
        cid for an in ab["annotated_utterances"] if utts[an["utt_id"]][0] == "npc" for cid in an["chunk_ids"]
    ] + [cid for cid in extra["heard"] if cid in by_id])
    prompt_over = sp.get("prompt_overrides") or {}
    drills: list[dict] = []
    drill_stats = Counter()

    # 7b. one frame drill per said frame, a variant per slot value
    frame_fillers: list[str] = []
    for cid in [c["chunk_id"] for c in chunks]:
        c = by_id[cid]
        if not (c["kind"] == "frame" and c["track"] == "prod_and_comp" and cid in used):
            continue
        sids = SLOT_RE.findall(c["text_es"])
        firsts = {sid: slot_values(sid)[0] for sid in sids}
        question = "¿" in c["text_es"]
        variants = []
        for v in slot_values(sids[0]):
            picks = {**firsts, sids[0]: v}
            es, en, tag = fill(c, picks)
            variants.append({
                "variant_id": f"v{len(variants) + 1}",
                "prompt_en": sentence_en(en, question, tag), "target_es": sentence_es(es),
                "slot_values": {sid: picks[sid]["es"] for sid in sids},
                "chunk_ids": [cid] + [filler_id(sid, picks[sid]) for sid in sids],
            })
        for v in variants:
            v["expected_es"] = [v["target_es"]]
            v["confusables"] = [o["target_es"] for o in variants if o is not v][:3]
            frame_fillers += v["chunk_ids"][1:]
        first = variants[0]
        fixed_parts = [p.strip(" ,¿?¡!.") for p in SLOT_RE.split(c["text_es"])[0::2]]
        drills.append({
            "id": f"{scene}:f:{cid[2:]}", "tier": 0, "complexity": 1, "kind": "prod", "solo": False,
            "minimal": True, "group": "Phrases", "prompt_en": first["prompt_en"],
            "target_es": first["target_es"], "chunk_ids": list(first["chunk_ids"]),
            "meaning_codes": list(c["meaning_codes"]), "prerequisites": [], "slot_variants": variants,
            "asr_steering": {
                "expected": [first["target_es"]],
                "boost_phrases": dedupe([p for p in fixed_parts if p] + [v["es"] for v in slot_values(sids[0])]),
                "confusables": [],
            },
        })
        drill_stats["frame"] += 1

    # 7c. one listening drill per heard comp_only chunk (a frame is filled with its first value)
    listen_drills = []
    queue = [cid for cid in heard if cid in by_id and by_id[cid]["track"] == "comp_only"]
    done: set[str] = set()
    comp_fillers: list[str] = []
    while queue:
        cid = queue.pop(0)
        if cid in done:
            continue
        done.add(cid)
        c = by_id[cid]
        ids = [cid]
        es, en = c["text_es"], c["english"]
        if c["kind"] == "frame":
            sids = SLOT_RE.findall(c["text_es"])
            picks = {sid: slot_values(sid)[0] for sid in sids}
            es, en, _ = fill(c, picks)
            ids += [filler_id(sid, picks[sid]) for sid in sids]
            for fid in ids[1:]:
                if by_id[fid]["track"] == "comp_only":
                    queue.append(fid)
                else:
                    comp_fillers.append(fid)
        gloss = cap_first(en.strip())
        listen_drills.append((cid, {
            "id": f"{scene}:c:{cid[2:]}", "tier": 0, "complexity": 1, "kind": "comp", "solo": True,
            "group": "Listen", "text_es": cap_first(close_marks(es)), "english_gloss": gloss,
            "chunk_ids": ids, "meaning_codes": [], "prerequisites": [], "slot_variants": [],
            "asr_steering": {"expected": [gloss], "boost_phrases": [], "confusables": []},
        }))
    order = {c["chunk_id"]: i for i, c in enumerate(chunks)}
    listen_drills.sort(key=lambda x: order[x[0]])

    # 7a. one solo speaking drill per said phrase / filler that has no solo item yet
    solo_items = {it["chunk_ids"][0] for it in cur["items"] if it["kind"] == "prod" and len(it["chunk_ids"]) == 1}
    say = dedupe(used + frame_fillers + comp_fillers)
    solo_drills = []
    for cid in sorted(say, key=lambda k: order[k]):
        c = by_id[cid]
        if c["track"] != "prod_and_comp" or c["kind"] == "frame":
            continue
        if cid in solo_items:
            drill_stats["solo_say_skipped_existing_item"] += 1
            continue
        siblings = []
        prompt, tag = c["english"], ""
        for sid in c.get("slot_ids") or []:
            for v in slot_values(sid):
                if norm(v["es"]) == norm(c["text_es"]):
                    prompt, tag = v["en"], tag or region_tag(sid, v)
                else:
                    siblings.append(sentence_es(v["es"]))
        prompt = prompt_over.get(cid) or sentence_en(prompt, "¿" in c["text_es"], tag)
        target = sentence_es(c["text_es"])
        solo_drills.append({
            "id": f"{scene}:c:{cid[2:]}", "tier": 0, "complexity": 1, "kind": "prod", "solo": True,
            "group": "Phrases", "prompt_en": prompt, "target_es": target, "chunk_ids": [cid],
            "meaning_codes": [], "prerequisites": [], "slot_variants": [],
            "asr_steering": {"expected": [target], "boost_phrases": [c["text_es"]],
                             "confusables": [s for s in dedupe(siblings) if s != target][:3]},
        })
        drill_stats["solo_say"] += 1
    for cid in prompt_over:
        if cid not in by_id:
            err(f"prompt_overrides: unknown chunk {cid}")
    drill_stats["solo_listen"] = len(listen_drills)
    cur["chunk_drills"] = solo_drills + drills + [d for _, d in listen_drills]
    cur["listen_pool"] = pool

    # 8. meta.recut
    kinds = Counter(c["kind"] for c in chunks)
    stats = {
        "chunks": len(chunks),
        "chunks_by_kind": {k: kinds[k] for k in ("phrase", "frame", "filler")},
        "cognate_chunks": sum(1 for c in chunks if c["cognate"]),
        "new_filler_chunks": len(new_fillers),
        "reused_as_filler": sum(1 for c in chunks if c.get("slot_ids") and c["kind"] != "filler"),
        "new_authored_chunks": len(authored_ids),
        "split_chunks": len(split_map),
        "promoted_to_prod": len(sp.get("promote_to_prod") or []),
        "items": len(cur["items"]),
        "items_fixed": fixed_items,
        "chunk_drills": {"solo_say": drill_stats["solo_say"], "frame": drill_stats["frame"],
                         "solo_listen": drill_stats["solo_listen"]},
        "listen_pool": {"kept": pool_stats["kept"],
                        "skipped_uncovered": pool_stats["skipped_uncovered"],
                        "skipped_authored_comp_item": pool_stats["skipped_authored_comp_item"],
                        "skipped_duplicate_text": pool_stats["skipped_duplicate_text"]},
        "annotated_utterances": {"total": len(ab["annotated_utterances"]),
                                 "changed": ann_stats["changed"],
                                 "npc_covered": ann_stats["npc_covered"],
                                 "npc_incomplete": ann_stats["npc_incomplete"],
                                 "learner_covered": ann_stats["learner_covered"],
                                 "learner_incomplete": ann_stats["learner_incomplete"]},
    }
    data["meta"]["recut"] = {"version": RECUT_VERSION, "glue_words": list(patches["glue_words"]), "stats": stats}
    report.update({
        "authored_ids": authored_ids, "split_map": split_map, "new_fillers": new_fillers,
        "cognates": [c["chunk_id"] for c in chunks if c["cognate"]],
    })
    return data, report


# ------------------------------------------------------------------ lessons

def lesson_chunk_refs(cur: dict) -> dict[str, list[str]]:
    """Chunk ids the lesson structure refers to: `target` (lesson target_chunks, must be drilled)
    and `heard` (comp chunks, NPC lines, conversation lines, question evidence)."""
    target, heard = [], []
    for les in cur.get("lessons") or []:
        target += les.get("target_chunks") or []
        heard += les.get("comp_chunks") or []
    for rail in cur.get("mini_roleplays") or []:
        for t in rail.get("turns") or []:
            heard += (t.get("npc_chunks") or []) + (t.get("chunk_ids") or [])
    for conv in cur.get("comprehension_conversations") or []:
        for ln in conv.get("lines") or []:
            heard += ln.get("chunk_ids") or []
        for q in conv.get("questions") or []:
            heard += q.get("chunk_ids") or []
    return {"target": dedupe(target), "heard": dedupe(heard)}


def lint_lessons(data: dict, ix: Index) -> list[str]:
    """Static checks on curriculum.lessons / mini_roleplays / comprehension_conversations / missions.

    The point is that no lesson can set an unwinnable goal: every chunk a mini-roleplay turn asks the
    learner to say is a speakable chunk taught (as a target chunk) in that lesson or an earlier one."""
    errors: list[str] = []
    add = errors.append
    ab, cur = data["abstraction"], data["curriculum"]
    lessons = cur.get("lessons") or []
    rails = cur.get("mini_roleplays") or []
    convs = cur.get("comprehension_conversations") or []
    missions = cur.get("missions") or []
    if not (lessons or rails or convs or missions):
        return errors
    codes = {m["code"] if isinstance(m, dict) else m for m in ab.get("meaning_codes") or []}
    slot_names = {s["name"] if isinstance(s, dict) else s
                  for s in (data.get("skeleton") or {}).get("blackboard_slots") or []}
    item_ids = {it["id"] for it in cur.get("items") or []}
    introduced = {it["chunk_ids"][0] for it in cur.get("items") or []
                  if it["kind"] == "prod" and len(it.get("chunk_ids") or []) == 1}
    introduced |= {d["chunk_ids"][0] for d in cur.get("chunk_drills") or [] if d.get("chunk_ids")}

    ids: Counter = Counter()
    for coll in (lessons, rails, convs, missions):
        for x in coll:
            ids[x.get("id")] += 1
    for x in rails:
        for t in x.get("turns") or []:
            ids[t.get("id")] += 1
    for x in convs:
        for q in x.get("questions") or []:
            ids[q.get("id")] += 1
    for i, n in ids.items():
        if not i:
            add("lesson structure: an entry has no id")
        elif n > 1:
            add(f"lesson structure: duplicate id {i}")

    def chunks_exist(where: str, cids: list[str]) -> list[str]:
        for cid in cids:
            if cid not in ix.chunks:
                add(f"{where}: unknown chunk {cid}")
        return [cid for cid in cids if cid in ix.chunks]

    def codes_exist(where: str, mcs: list[str]) -> None:
        for mc in mcs:
            if mc not in codes:
                add(f"{where}: unknown meaning code {mc}")

    def occurs(where: str, text: str, cids: list[str]) -> None:
        _, idle = ix.check(text, cids)
        if idle:
            add(f"{where}: lists {idle} which do not occur in '{text}'")

    # lessons
    by_lesson = {les.get("id"): les for les in lessons}
    rail_by_id = {r.get("id"): r for r in rails}
    conv_by_id = {c.get("id"): c for c in convs}
    mission_ids = {m.get("id") for m in missions}
    taught_by: dict[int, set[str]] = {}       # lesson number -> cumulative target chunks 1..k
    cumulative: set[str] = set()
    for pos, les in enumerate(lessons, 1):
        lid = les.get("id")
        where = f"lesson {lid}"
        if les.get("number") != pos:
            add(f"{where}: number {les.get('number')!r} should be {pos} (lessons are ordered)")
        for k in ("title", "summary"):
            if not les.get(k):
                add(f"{where}: no {k}")
        targets = chunks_exist(f"{where} target_chunks", les.get("target_chunks") or [])
        if not targets:
            add(f"{where}: no target_chunks")
        for cid in targets:
            c = ix.chunks[cid]
            if c["track"] != "prod_and_comp":
                add(f"{where}: target chunk {cid} is not prod_and_comp")
            if word_count(c) > MAX_SAID_WORDS:
                add(f"{where}: target chunk {cid} is over {MAX_SAID_WORDS} words")
            if cid not in introduced:
                add(f"{where}: target chunk {cid} has no solo drill (item or chunk_drill)")
        chunks_exist(f"{where} comp_chunks", les.get("comp_chunks") or [])
        for iid in les.get("item_ids") or []:
            if iid not in item_ids:
                add(f"{where}: unknown item {iid}")
        for cid in les.get("comprehension_ids") or []:
            if cid not in conv_by_id:
                add(f"{where}: unknown comprehension conversation {cid}")
            elif conv_by_id[cid].get("lesson_id") != lid:
                add(f"{where}: comprehension conversation {cid} belongs to {conv_by_id[cid].get('lesson_id')}")
        for rid in les.get("mini_roleplay_ids") or []:
            if rid not in rail_by_id:
                add(f"{where}: unknown mini_roleplay {rid}")
            elif rail_by_id[rid].get("lesson_id") != lid:
                add(f"{where}: mini_roleplay {rid} belongs to {rail_by_id[rid].get('lesson_id')}")
        cap = les.get("capstone") or {}
        if cap.get("type") == "mini_roleplay":
            if cap.get("id") not in (les.get("mini_roleplay_ids") or []):
                add(f"{where}: capstone {cap.get('id')} is not one of the lesson's mini_roleplay_ids")
        elif cap.get("type") == "roleplay":
            mids = cap.get("mission_ids") or []
            for mid in mids:
                if mid not in mission_ids:
                    add(f"{where}: capstone uses unknown mission {mid}")
            if len(set(mids)) < 2:
                add(f"{where}: an open-roleplay capstone needs at least 2 distinct missions")
        else:
            add(f"{where}: capstone type {cap.get('type')!r} is not mini_roleplay / roleplay")
        cumulative |= set(targets)
        taught_by[pos] = set(cumulative)

    # mini-roleplays: on-rails turns, winnable with lessons 1..k
    for rail in rails:
        rid = rail.get("id")
        where = f"mini_roleplay {rid}"
        les = by_lesson.get(rail.get("lesson_id"))
        if les is None:
            add(f"{where}: unknown lesson {rail.get('lesson_id')}")
            taught: set[str] = set()
        else:
            taught = taught_by.get(lessons.index(les) + 1, set())
            if rid not in (les.get("mini_roleplay_ids") or []):
                add(f"{where}: not listed in {les.get('id')} mini_roleplay_ids")
        turns = rail.get("turns") or []
        if not turns:
            add(f"{where}: no turns")
        for t in turns:
            tw = f"{where} turn {t.get('id')}"
            if t.get("id") != f"{rid}:{t.get('turn_id')}":
                add(f"{tw}: id must be '{rid}:{t.get('turn_id')}'")
            for k in ("npc_es", "npc_en", "prompt_en", "target_es"):
                if not t.get(k):
                    add(f"{tw}: no {k}")
            occurs(f"{tw} npc_es", t.get("npc_es") or "", chunks_exist(f"{tw} npc_chunks", t.get("npc_chunks") or []))
            said = chunks_exist(f"{tw} chunk_ids", t.get("chunk_ids") or [])
            if not said:
                add(f"{tw}: no chunk_ids")
            uncovered, idle = ix.check(t.get("target_es") or "", said)
            if uncovered:
                add(f"{tw}: uncovered {uncovered} in target '{t.get('target_es')}'")
            if idle:
                add(f"{tw}: lists {idle} which do not occur in target '{t.get('target_es')}'")
            for cid in said:
                c = ix.chunks[cid]
                if c["track"] != "prod_and_comp":
                    add(f"{tw}: learner has to say comp_only chunk {cid}")
                if word_count(c) > MAX_SAID_WORDS:
                    add(f"{tw}: said chunk {cid} is over {MAX_SAID_WORDS} words")
                if cid not in taught and not (c.get("kind") == "filler" and c.get("cognate")):
                    add(f"{tw}: unwinnable, {cid} is not a target chunk of lessons 1..{rail.get('lesson_id')}")
            acc = t.get("accepted_es") or []
            if t.get("target_es") and norm(t["target_es"]) not in {norm(a) for a in acc}:
                add(f"{tw}: accepted_es does not include target_es")
            codes_exist(tw, t.get("meaning_codes") or [])
        if not rail.get("closing_es"):
            add(f"{where}: no closing_es")

    # comprehension conversations
    for conv in convs:
        cid_ = conv.get("id")
        where = f"comprehension {cid_}"
        les = by_lesson.get(conv.get("lesson_id"))
        if les is None:
            add(f"{where}: unknown lesson {conv.get('lesson_id')}")
        elif cid_ not in (les.get("comprehension_ids") or []):
            add(f"{where}: not listed in {les.get('id')} comprehension_ids")
        lines = conv.get("lines") or []
        if not CONV_LINES[0] <= len(lines) <= CONV_LINES[1]:
            add(f"{where}: {len(lines)} lines, want {CONV_LINES[0]}-{CONV_LINES[1]}")
        for i, ln in enumerate(lines):
            lw = f"{where} line {i}"
            if not ln.get("text_es") or not ln.get("english_gloss"):
                add(f"{lw}: no text_es / english_gloss")
            if ln.get("role") not in ("npc", "customer"):
                add(f"{lw}: role {ln.get('role')!r} is not npc / customer")
            occurs(lw, ln.get("text_es") or "", chunks_exist(lw, ln.get("chunk_ids") or []))
        qs = conv.get("questions") or []
        if not qs:
            add(f"{where}: no questions")
        for n, q in enumerate(qs, 1):
            qw = f"{where} question {q.get('id')}"
            if q.get("id") != f"{cid_}:q{n}":
                add(f"{qw}: id must be '{cid_}:q{n}'")
            if not q.get("prompt_en") or not q.get("answer_en"):
                add(f"{qw}: no prompt_en / answer_en")
            if q.get("answer_en") and q["answer_en"] not in (q.get("accepted_en") or []):
                add(f"{qw}: accepted_en does not include answer_en")
            qc = chunks_exist(qw, q.get("chunk_ids") or [])
            codes_exist(qw, q.get("meaning_codes") or [])
            ev = q.get("evidence_line")
            if not isinstance(ev, int) or isinstance(ev, bool) or not 0 <= ev < len(lines):
                add(f"{qw}: evidence_line {ev!r} is not an index into lines")
            else:
                occurs(f"{qw} evidence", lines[ev].get("text_es") or "", qc)

    # missions
    for m in missions:
        where = f"mission {m.get('id')}"
        if m.get("lesson_id") not in by_lesson:
            add(f"{where}: unknown lesson {m.get('lesson_id')}")
        for k in ("title", "brief"):
            if not m.get(k):
                add(f"{where}: no {k}")
        if m.get("complication") not in MISSION_COMPLICATIONS:
            add(f"{where}: complication {m.get('complication')!r} not in {sorted(MISSION_COMPLICATIONS)}")
        if not m.get("focus_slots"):
            add(f"{where}: no focus_slots")
        for s in m.get("focus_slots") or []:
            if s not in slot_names:
                add(f"{where}: focus slot {s} is not a skeleton.blackboard_slots name")
    return errors


# ------------------------------------------------------------------ lint

def entries(data: dict):
    """Every drillable entry: (list name, entry)."""
    cur = data["curriculum"]
    for name in ("items", "chunk_drills", "listen_pool"):
        for e in cur.get(name) or []:
            yield name, e


def lint_scene(scene: str, data: dict) -> list[str]:
    errors: list[str] = []
    recut = (data.get("meta") or {}).get("recut")
    if not recut:
        return [f"[{scene}] meta.recut missing: the file has not been re-cut"]
    ab, cur = data["abstraction"], data["curriculum"]
    chunks = ab["form_chunks"]
    ids = [c["chunk_id"] for c in chunks]
    for cid, n in Counter(ids).items():
        if n > 1:
            errors.append(f"duplicate chunk id {cid}")
    ix = Index(chunks, ab["atomic_slots"], set(recut["glue_words"]))
    for c in chunks:
        for k in ("kind", "complexity", "cognate"):
            if k not in c:
                errors.append(f"chunk {c['chunk_id']} has no {k}")
        is_frame = bool(SLOT_RE.search(c["text_es"]))
        if c.get("kind") not in ("frame", "filler", "phrase") or (c.get("kind") == "frame") != is_frame:
            errors.append(f"chunk {c['chunk_id']} has wrong kind {c.get('kind')!r}")
        if c.get("kind") == "filler" and not c.get("slot_ids"):
            errors.append(f"filler {c['chunk_id']} has no slot_ids")
        if c.get("explainer_note") in (None, "", "TODO") or not c.get("english"):
            errors.append(f"chunk {c['chunk_id']} lacks english / explainer_note")
        if set(SLOT_RE.findall(c["english"])) - set(SLOT_RE.findall(c["text_es"])):
            errors.append(f"chunk {c['chunk_id']} english has a slot its text_es lacks")
        for sid in SLOT_RE.findall(c["text_es"]):
            if sid not in ix.slots:
                errors.append(f"chunk {c['chunk_id']} uses unknown slot {sid}")
        if c["track"] == "comp_only" and not is_frame and word_count(c) > MAX_HEARD_WORDS:
            errors.append(f"comp_only chunk {c['chunk_id']} is over {MAX_HEARD_WORDS} words")
        for b in c.get("buildup_from") or []:
            if b not in ix.chunks:
                errors.append(f"chunk {c['chunk_id']} buildup_from unknown {b}")

    def refs_ok(where: str, cids: list[str]) -> None:
        for cid in cids:
            if cid not in ix.chunks:
                errors.append(f"{where}: unknown chunk {cid}")

    seen: Counter = Counter()
    introduced: set[str] = set()     # chunks that have a drill of their own
    referenced: set[str] = set()

    def line(where: str, text: str, cids: list[str] | None, said: bool) -> None:
        if cids is None:
            errors.append(f"{where}: no chunk_ids")
            return
        refs_ok(where, cids)
        uncovered, idle = ix.check(text, cids)
        if uncovered:
            errors.append(f"{where}: uncovered {uncovered} in '{text}'")
        if idle:
            errors.append(f"{where}: lists {idle} which do not occur in '{text}'")
        referenced.update(cids)
        for cid in cids:
            c = ix.chunks.get(cid)
            if not c or not said:
                continue
            if c["track"] != "prod_and_comp":
                errors.append(f"{where}: learner has to say comp_only chunk {cid}")
            if c.get("kind") != "frame" and word_count(c) > MAX_SAID_WORDS:
                errors.append(f"{where}: said chunk {cid} is over {MAX_SAID_WORDS} words")

    for name, e in entries(data):
        seen[e["id"]] += 1
        said = e["kind"] == "prod"
        where = f"{name} {e['id']}"
        line(where, e["target_es"] if said else e["text_es"], e.get("chunk_ids"), said)
        for v in e.get("slot_variants") or []:
            line(f"{where}#{v.get('variant_id')}", v["target_es"], v.get("chunk_ids"), said)
        cids = e.get("chunk_ids") or []
        if len(cids) == 1 and (said or name == "chunk_drills"):
            introduced.add(cids[0])
        if name == "chunk_drills" and cids:
            introduced.add(cids[0])
    for eid, n in seen.items():
        if n > 1:
            errors.append(f"duplicate item id {eid}")
    for cid in sorted(referenced - introduced):
        if cid in ix.chunks:
            errors.append(f"chunk {cid} is used by a drill but nothing introduces it")
    for an in ab["annotated_utterances"]:
        refs_ok(f"annotated {an['utt_id']}", an.get("chunk_ids") or [])
    for seq in ab.get("buildup_sequences") or []:
        for step in seq.get("steps") or []:
            refs_ok(f"buildup {seq.get('sequence_id')}", step.get("chunk_ids") or [])
    errors += lint_lessons(data, ix)
    return [f"[{scene}] {e}" for e in errors]


def summary(scene: str, data: dict) -> str:
    s = data["meta"]["recut"]["stats"]
    k, d, p, a = s["chunks_by_kind"], s["chunk_drills"], s["listen_pool"], s["annotated_utterances"]
    return (
        f"[{scene}] chunks {s['chunks']} (phrase {k['phrase']}, frame {k['frame']}, filler {k['filler']}; "
        f"cognate {s['cognate_chunks']}) | new fillers {s['new_filler_chunks']} "
        f"(+{s['reused_as_filler']} existing reused) | authored {s['new_authored_chunks']} | "
        f"split {s['split_chunks']} | promoted {s['promoted_to_prod']}\n"
        f"[{scene}] items fixed {s['items_fixed']}/{s['items']} | chunk_drills: solo say {d['solo_say']}, "
        f"frame {d['frame']}, solo listen {d['solo_listen']} | listen_pool kept {p['kept']}, "
        f"skipped {p['skipped_uncovered']} uncovered + {p['skipped_authored_comp_item']} already items "
        f"+ {p['skipped_duplicate_text']} duplicates | annotations changed {a['changed']}/{a['total']} "
        f"(npc incomplete {a['npc_incomplete']}, learner incomplete {a['learner_incomplete']})"
    )


def check_files() -> int:
    errors: list[str] = []
    loaded = {}
    for scene in SCENES:
        blobs = []
        for d in OUT_DIRS:
            with open(os.path.join(d, f"{scene}.json"), "rb") as f:
                blobs.append(f.read())
        if len(set(blobs)) != 1:
            errors.append(f"[{scene}] the output copies differ: " + " vs ".join(
                os.path.relpath(os.path.join(d, f"{scene}.json"), ROOT) for d in OUT_DIRS))
        data = json.loads(blobs[0].decode("utf-8"))
        loaded[scene] = data
        errors += lint_scene(scene, data)
    texts: dict[str, tuple[str, str]] = {}
    for scene, data in loaded.items():       # one id must mean one text across scenes (new ids only)
        for c in data["abstraction"]["form_chunks"]:
            prev = texts.setdefault(c["chunk_id"], (scene, norm(c["text_es"])))
            if prev[1] != norm(c["text_es"]):
                print(f"warning: {c['chunk_id']} differs between {prev[0]} and {scene}")
    for scene, data in loaded.items():
        if "recut" in data.get("meta", {}):
            print(summary(scene, data))
    for e in errors:
        print("LINT", e)
    print(f"lint: {'FAILED, ' + str(len(errors)) + ' problem(s)' if errors else 'ok'}")
    return 1 if errors else 0


# ------------------------------------------------------------------ voice lines

def voice_lines() -> list[str]:
    """Every Spanish line the app can speak, from the re-cut files on disk."""
    lines: list[str] = [REPAIR_LINE]
    for scene in SCENES:
        with open(os.path.join(OUT_DIRS[0], f"{scene}.json"), encoding="utf-8") as f:
            data = json.load(f)
        ab = data["abstraction"]
        slots = {s["slot_id"]: s["values"] for s in ab["atomic_slots"]}
        for c in ab["form_chunks"]:
            sids = SLOT_RE.findall(c["text_es"])
            if not sids:
                lines.append(c["text_es"])
                continue
            firsts = {sid: slots[sid][0]["es"] for sid in sids}
            combos = [firsts] + [{**firsts, sid: v["es"]} for sid in sids for v in slots[sid]]
            for picks in combos:
                lines.append(SLOT_RE.sub(lambda m: picks[m.group(1)], c["text_es"]))
        for _, e in entries(data):
            lines.append(e.get("target_es") or e.get("text_es"))
            for v in e.get("slot_variants") or []:
                lines.append(v["target_es"])
        for bu in data["utterances"]["beat_utterances"]:
            for u in bu["utterances"]:
                lines.append(u["text_es"])
        cur = data["curriculum"]
        for rail in cur.get("mini_roleplays") or []:
            for t in rail.get("turns") or []:
                lines += [t.get("npc_es"), t.get("target_es")]
            lines.append(rail.get("closing_es"))
        for conv in cur.get("comprehension_conversations") or []:
            lines += [ln.get("text_es") for ln in conv.get("lines") or []]
    return dedupe([voice_text(x) for x in lines if x and voice_text(x)])


# ------------------------------------------------------------------ main

def print_report(scene: str, rep: dict, verbose: bool) -> None:
    for cid_list, label in ((rep["authored_ids"], "authored chunks"), (rep["cognates"], "cognate chunks")):
        print(f"[{scene}] {label} ({len(cid_list)}): {', '.join(cid_list)}")
    print(f"[{scene}] splits: " + "; ".join(f"{k} -> {' + '.join(v)}" for k, v in rep["split_map"].items()))
    for iid, text, before, res in rep["item_log"]:
        flags = []
        if res["uncovered"]:
            flags.append(f"UNCOVERED {res['uncovered']}")
        if before is not None and res["dropped"]:
            flags.append(f"dropped {res['dropped']}")
        if res["overlaps"]:
            flags.append(f"overlap {res['overlaps']}")
        if flags or verbose:
            print(f"  {iid} | {text} | {res['chunk_ids']} {' '.join(flags)}")
    if verbose:
        miss = Counter(w for _, _, unc in rep["pool_fail"] for w in unc)
        print(f"[{scene}] listen_pool skipped lines: {len(rep['pool_fail'])}; most common uncovered words: "
              + ", ".join(f"{w}×{n}" for w, n in miss.most_common(40)))
        for utt_id, text, unc in rep["pool_fail"]:
            print(f"  skip {utt_id} | {text} | {unc}")
    for n in rep["notes"]:
        print(f"[{scene}] note: {n}")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--check", action="store_true", help="lint the files on disk and exit")
    ap.add_argument("--voice-lines", metavar="OUT.json", help="write every speakable Spanish line")
    ap.add_argument("--report", action="store_true",
                    help="dry run: verbose report, content files are not written")
    args = ap.parse_args()

    if args.check:
        return check_files()
    if args.voice_lines and not args.report:
        rc = 0
        if not all("recut" in json.load(open(os.path.join(OUT_DIRS[0], f"{s}.json"), encoding="utf-8"))["meta"]
                   for s in SCENES):
            rc = run(False)
        lines = voice_lines()
        with open(args.voice_lines, "w", encoding="utf-8") as f:
            json.dump(lines, f, ensure_ascii=False, indent=1)
        print(f"wrote {len(lines)} voice lines to {args.voice_lines}")
        return rc
    return run(args.report)


def run(dry: bool) -> int:
    patches = load_patches()
    sources = {scene: load_source(scene) for scene in SCENES}
    all_ids: dict[str, str] = {}
    for scene in SCENES:
        for c in sources[scene][0]["abstraction"]["form_chunks"]:
            all_ids.setdefault(c["chunk_id"], norm(c["text_es"]))
    failed = False
    outputs = {}
    for scene in SCENES:
        src, newline = sources[scene]
        data, rep = recut_scene(scene, src, patches, all_ids)
        print_report(scene, rep, dry)
        for e in rep["errors"]:
            failed = True
            print(f"PATCH [{scene}] {e}")
        outputs[scene] = dump(data, newline)
    for cid in (patches.get("cognate_true") or []) + (patches.get("cognate_false") or []):
        if cid not in all_ids:
            failed = True
            print(f"PATCH cognate override for unknown chunk {cid}")
    if dry:
        for scene in SCENES:
            data = json.loads(outputs[scene])
            print(summary(scene, data))
            for e in lint_scene(scene, data):
                print("LINT", e)
        return 1 if failed else 0
    for scene in SCENES:
        for d in OUT_DIRS:
            path = os.path.join(d, f"{scene}.json")
            tmp = path + ".tmp"
            with open(tmp, "w", encoding="utf-8", newline="") as f:
                f.write(outputs[scene])
            os.replace(tmp, path)
    rc = check_files()
    return 1 if (failed or rc) else 0


if __name__ == "__main__":
    sys.exit(main())
