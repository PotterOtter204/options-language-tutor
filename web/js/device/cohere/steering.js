// The two request paths of the recogniser: a final transcript with likelihood steering towards the
// expected lines, and a live partial. `model` is a loaded CohereModel (or anything with the same
// encodeAudio / promptState / greedy / scoreIds / tokenizer); the caller runs one request at a time.

import { SAMPLE_RATE, onsetMs } from "./features.js";
import { disposeCache } from "./model.js";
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
    const freeLp = (await model.scoreIds(enc, st, free)).lp;
    res.free_logp = pyRound(freeLp, 3);
    let nScored = 1;
    // Forms shared by several lines (homophone spellings, a confusable written like an answer)
    // are scored once
    const scored = new Map();
    const scoreLine = async (line) => {
      let best = null;
      for (const f of formsOf(line, o.homophonePairs)) {
        let sc = scored.get(f);
        if (!sc) {
          const ids = tk.encode(f);
          sc = { ...(await model.scoreIds(enc, st, ids)), ids };
          scored.set(f, sc);
          nScored++;
        }
        if (!best || sc.lp > best.lp) best = { lp: sc.lp, text: f, ids: sc.ids };
        if (sc.bare !== null && sc.bare > best.lp) best = { lp: sc.bare, text: f.slice(0, -1), ids: sc.ids.slice(0, -1) };
      }
      return best;
    };
    const cand = [];
    for (const [kind, lines] of [["expected", expected], ["decoy", decoys]]) {
      for (const line of lines) {
        const best = await scoreLine(line);
        if (best) cand.push({ kind, line, ...best });
      }
    }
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
