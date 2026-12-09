// The two request paths of the recogniser: a final transcript with likelihood steering towards the
// expected lines, and a live partial. `model` is a loaded CohereModel (or anything with the same
// encodeAudio / promptState / greedy / scoreIds / tokenizer); the caller runs one request at a time.

import { SAMPLE_RATE, onsetMs } from "./features.js";
import { disposeCache, EOS, VOCAB } from "./model.js";
import {
  formsOf, wordsOf, exactMatch, cleanList, natsPerUnit, wordCount, GUARD_DROP, GUARD_MAX_WORDS,
} from "./lineforms.js";

export const DEFAULT_MARGIN = 6.0;
/** Shorter recordings are not transcribed (the model makes up words on a fraction of a word). */
export const MIN_AUDIO_S = 0.3;
export const MAX_AUDIO_S = 30;
/** A confusable that beats the best expected line by more than this blocks steering. */
export const DECOY_LEAD_NATS = 0.25;
export const EXPECTED_LIMIT = 30, CONFUSABLE_LIMIT = 12, PARTIAL_EXPECTED_LIMIT = 10;

/** Python `round(x, n)` (halves to even). */
export function pyRound(x, n) {
  const p = 10 ** n, y = x * p, f = Math.floor(y);
  const v = y - f === 0.5 ? (f % 2 === 0 ? f : f + 1) : Math.round(y);
  return v / p;
}
const msSince = (t0) => pyRound(performance.now() - t0, 0);

/** "es" | "en" | null, as the caller may pass anything. */
export const cleanLang = (lang) => (lang === "es" || lang === "en" ? lang : null);

/** Stable sort, best score first. */
/** Allowance for the bound being read from another decoder call than the score (they agree to about 1e-4). */
const BOUND_SLACK = 0.1;

/**
 * An upper bound on what `scoreIds` gives for `ids` (its `lp` and its `bare`), with no decoder call.
 * Every term of a score is a log-probability (at most 0); as long as `ids` follows the free
 * transcript, its terms are the free transcript's own, read from the free transcript's scoring
 * (`rows`), and so is the first term where it departs from it. The sum up to there bounds the
 * whole. Without the rows (a model that does not keep them) nothing is bounded.
 */
export function upperBound(st, free, rows, tokenizer) {
  if (!rows || !st?.last) return () => Infinity;
  const norm = new Map(); // row → log of its normaliser
  const lpAt = (k, id) => {
    // token k is predicted by the prompt state's last row (k = 0), or by row k - 1 of the free scoring
    const logits = k === 0 ? st.last : rows, o = k === 0 ? 0 : (k - 1) * VOCAB;
    let z = norm.get(k);
    if (z === undefined) {
      let mx = -Infinity;
      for (let i = 0; i < VOCAB; i++) if (logits[o + i] > mx) mx = logits[o + i];
      let sum = 0;
      for (let i = 0; i < VOCAB; i++) sum += Math.exp(logits[o + i] - mx);
      z = mx + Math.log(sum);
      norm.set(k, z);
    }
    return logits[o + id] - z;
  };
  // log P(seq, then end-of-text) is at most this
  const along = (seq) => {
    let sum = 0;
    for (let k = 0; k <= seq.length && k <= free.length; k++) {
      const id = k < seq.length ? seq[k] : EOS;
      sum += lpAt(k, id);
      if (k === seq.length || k === free.length || id !== free[k]) break;
    }
    return sum;
  };
  const marks = new Set([".", "?", "!"]);
  return (ids) => {
    if (!ids.length) return Infinity;
    let ub = along(ids);
    if (ids.length >= 2 && marks.has(tokenizer.decode([ids[ids.length - 1]]))) ub = Math.max(ub, along(ids.slice(0, -1)));
    return ub;
  };
}

const byScore = (xs) => xs.map((x, i) => [x, i]).sort((a, b) => b[0].lp - a[0].lp || a[1] - b[1]).map((p) => p[0]);

/**
 * Final transcript. `o` has the ASROptions fields. The free transcript is decoded under the
 * language tag (`lang`, Spanish when none is given); with expected lines and a margin above 0,
 * the best surface form of the expected lines is accepted when its log-probability is within the
 * allowance of the free transcript's, unless a confusable fits the audio better or (short
 * Spanish lines) the translation guard rejects it.
 */
export async function steeredTranscribe(model, pcmAll, o = {}, { foreignWords = () => [], modelId = "" } = {}) {
  const t0 = performance.now();
  const lang = cleanLang(o.lang);
  const tag = lang ?? "es";
  const dial = o.margin == null || !Number.isFinite(Number(o.margin)) ? DEFAULT_MARGIN : Math.max(0, Number(o.margin));
  const lead = Number(o.lead) || 0;
  const res = {
    text: "", free_text: "", steered: false, matched_kind: "empty",
    decoy_blocked: false, best_decoy: null, translation_blocked: false,
    gap: null, gap_nats: null, guard_gap_nats: null, free_logp: null,
    best_expected: null, best_expected_gap: null, candidates_scored: 0,
    lang, lang_tag: null, lang_logp: null, lang_penalty: 0.0,
    foreign_words: [], margin: dial, margin_nats: null, ms: 0,
    audio_s: pyRound(pcmAll.length / SAMPLE_RATE, 2), onset_ms: null, words: [],
    model: modelId, cost: 0.0,
  };
  const timings = {};
  const done = () => {
    res.ms = msSince(t0);
    res.timings = Object.fromEntries(Object.entries(timings).map(([k, v]) => [k, Math.round(v)]));
    return res;
  };
  if (pcmAll.length < SAMPLE_RATE * MIN_AUDIO_S) return done();
  const pcm = pcmAll.length > MAX_AUDIO_S * SAMPLE_RATE ? pcmAll.subarray(0, MAX_AUDIO_S * SAMPLE_RATE) : pcmAll;
  const tk = model.tokenizer;

  const enc = await model.encodeAudio(pcm);
  timings.encoder = enc.mel + enc.encoder;
  let st = null, stEn = null;
  try {
    let t = performance.now();
    st = await model.promptState(enc, tag);
    res.lang_tag = tag;
    const free = await model.greedy(enc, st);
    timings.transcript = performance.now() - t;
    const heard = tk.decode(free).trim();
    if (!free.length || !wordsOf(heard)) return done(); // no speech heard
    res.text = heard;
    res.free_text = heard;
    res.matched_kind = "free";
    res.gap = 0.0;
    res.gap_nats = 0.0;
    res.onset_ms = onsetMs(pcm);
    res.foreign_words = lang ? foreignWords(heard, lang) : [];

    const expected = cleanList(o.expected, EXPECTED_LIMIT);
    const decoys = cleanList(o.confusables, CONFUSABLE_LIMIT);
    if (dial <= 0 || !expected.length) return done();

    t = performance.now();
    const freeSc = await model.scoreIds(enc, st, free, true);
    const freeLp = freeSc.lp;
    res.free_logp = pyRound(freeLp, 3);
    let nScored = 1;
    const bound = upperBound(st, free, freeSc.rows, tk);

    // Every surface form of every line, with a bound on its score that costs no decoder call. A form
    // is scored only if its score could still change the outcome: the best expected line and its
    // score (and the runner-up's, when a lead is asked for), and whether a confusable beats it.
    // Forms shared by several lines (homophone spellings, a confusable written like an answer) are
    // scored once.
    const scored = new Map();
    const lines = [];
    for (const [kind, list] of [["expected", expected], ["decoy", decoys]]) {
      for (const line of list) {
        const forms = formsOf(line, o.homophonePairs).map((f) => {
          const ids = tk.encode(f);
          return { f, ids, ub: bound(ids) };
        });
        lines.push({ kind, line, forms, best: null });
      }
    }
    const take = (L, f, sc) => {
      if (!L.best || sc.lp > L.best.lp) L.best = { lp: sc.lp, text: f.f, ids: f.ids };
      if (sc.bare !== null && sc.bare > L.best.lp) L.best = { lp: sc.bare, text: f.f.slice(0, -1), ids: f.ids.slice(0, -1) };
    };
    const lb = (L) => L.best?.lp ?? -Infinity;
    // the k-th best score among `pool` other than `L` so far (lower bounds of the final scores)
    const kthOther = (pool, L, k) => {
      const xs = pool.filter((x) => x !== L).map(lb).sort((a, b) => b - a);
      return xs.length >= k ? xs[k - 1] : -Infinity;
    };
    const run = async (pool, hopeless) => {
      const order = pool.flatMap((L) => L.forms.map((f) => ({ L, f })));
      order.sort((a, b) => (b.f.ub > a.f.ub) - (b.f.ub < a.f.ub)); // stable: the written order among equals
      for (const { L, f } of order) {
        let sc = scored.get(f.f);
        if (!sc) {
          if (f.ub + BOUND_SLACK <= lb(L) || hopeless(L, f.ub + BOUND_SLACK)) continue;
          sc = await model.scoreIds(enc, st, f.ids);
          scored.set(f.f, sc);
          nScored++;
        }
        take(L, f, sc);
      }
    };
    const expectedLines = lines.filter((L) => L.kind === "expected");
    const decoyLines = lines.filter((L) => L.kind === "decoy");
    const keep = lead > 0 ? 2 : 1;
    await run(expectedLines, (L, ub) => ub < kthOther(expectedLines, L, keep));
    const topExpected = Math.max(...expectedLines.map(lb));
    await run(decoyLines, (L, ub) => ub <= topExpected + DECOY_LEAD_NATS || ub < kthOther(decoyLines, L, 1));
    const cand = lines.filter((L) => L.best).map((L) => ({ kind: L.kind, line: L.line, ...L.best }));
    const expectedScored = byScore(cand.filter((c) => c.kind === "expected"));
    const decoyScored = byScore(cand.filter((c) => c.kind === "decoy"));
    const bestDecoyLp = decoyScored[0]?.lp ?? -Infinity;
    res.candidates_scored = nScored;

    const best = expectedScored[0];
    if (best) {
      const scale = natsPerUnit(best.line); // nats per unit of the dial, for this line
      const allowed = dial * scale;
      const runnerUp = expectedScored.length > 1 ? expectedScored[1].lp : -Infinity;
      const gap = best.lp - freeLp;
      res.best_expected = best.line;
      res.best_expected_gap = pyRound(gap / scale, 3);
      res.best_form = best.text;
      res.best_logp = pyRound(best.lp, 3);
      res.gap = pyRound(gap / scale, 3);
      res.gap_nats = pyRound(gap, 3);
      res.margin_nats = pyRound(allowed, 3);
      const exact = exactMatch(expected, heard);
      if (bestDecoyLp > best.lp + DECOY_LEAD_NATS) {
        // the audio fits a line that must not be accepted better than any expected line
        res.decoy_blocked = true;
        res.best_decoy = decoyScored[0].line;
      } else if (exact) {
        // heard exactly right: the line as the caller wrote it
        res.text = exact;
        res.steered = false;
        res.matched_kind = "expected";
      } else if (gap >= -allowed && (lead <= 0 || best.lp - runnerUp >= lead * scale)) {
        let blocked = false;
        if (lang === "es" && wordCount(best.line) <= GUARD_MAX_WORDS) {
          stEn = await model.promptState(enc, "en");
          const freeEn = await model.greedy(enc, stEn);
          const gEn = (await model.scoreIds(enc, stEn, best.ids)).lp - (await model.scoreIds(enc, stEn, freeEn)).lp;
          res.guard_free_text = tk.decode(freeEn).trim();
          res.guard_gap_nats = pyRound(gEn, 3);
          res.guard_limit_nats = pyRound(gap - GUARD_DROP, 3);
          if (gEn < gap - GUARD_DROP) {
            blocked = true;
            res.translation_blocked = true;
            // report a gap that is consistent with "steer iff gap >= -margin"
            res.gap = pyRound(Math.min(gap, gEn - (gap - GUARD_DROP) - allowed - 0.001) / scale, 3);
          }
        }
        if (!blocked) {
          res.text = best.line;
          res.steered = best.line.trim().toLowerCase() !== heard.trim().toLowerCase();
          res.matched_kind = "expected";
        }
      }
    }
    timings.scoring = performance.now() - t;
    return done();
  } finally {
    if (st) disposeCache(st.cache);
    if (stEn) disposeCache(stEn.cache);
    enc.dispose();
  }
}

/**
 * Live partial: a greedy pass under the language tag. When the transcript is word for word one
 * of the expected lines, the text is that line. `alive()` turns false when a newer call arrives:
 * the pass then stops at its next token and answers with what it has (or `previous`, the last
 * partial's answer, when it has nothing).
 */
export async function partialTranscribe(model, pcmAll, o = {}, alive = () => true, previous = null) {
  const t0 = performance.now();
  const lang = cleanLang(o.lang);
  const tag = lang ?? "es";
  const dial = o.margin == null || !Number.isFinite(Number(o.margin)) ? DEFAULT_MARGIN : Math.max(0, Number(o.margin));
  const out = (text, free, steered, extra = {}) => ({ text, free_text: free, steered, ms: msSince(t0), ...extra });
  const gaveWay = () => out(previous?.text ?? "", previous?.free_text ?? "", previous?.steered ?? false, { superseded: true });
  if (pcmAll.length < SAMPLE_RATE * MIN_AUDIO_S) return { text: "", free_text: "", steered: false, ms: 0 };
  if (!alive()) return gaveWay();
  const pcm = pcmAll.length > MAX_AUDIO_S * SAMPLE_RATE ? pcmAll.subarray(0, MAX_AUDIO_S * SAMPLE_RATE) : pcmAll;

  const enc = await model.encodeAudio(pcm);
  let st = null;
  try {
    if (!alive()) return gaveWay();
    st = await model.promptState(enc, tag);
    const ids = await model.greedy(enc, st, alive);
    const heard = ids.length ? model.tokenizer.decode(ids).trim() : "";
    const text = wordsOf(heard) ? heard : "";
    if (!alive()) return text ? out(text, text, false, { superseded: true }) : gaveWay();
    if (!text) return out("", "", false);
    const exact = dial > 0 ? exactMatch(cleanList(o.expected, PARTIAL_EXPECTED_LIMIT), text) : null;
    return exact ? out(exact, text, true) : out(text, text, false);
  } finally {
    if (st) disposeCache(st.cache);
    enc.dispose();
  }
}
