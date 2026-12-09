// Surface forms of expected lines in Cohere's own output style, word-for-word matching, and the
// steering allowance. Pure functions: they run in the browser and in Node.

// The surface forms a line is scored in, in the model's own output style: the same words with
// different punctuation are different token sequences, so the score must not depend on commas.
// Cohere writes sentence case, often keeps ¿ ¡, and sometimes drops or adds commas. The form
// without its final mark is scored for free from the same decoder call (see scoreIds).
export function capFirst(s) {
  const i = s.search(/\p{L}/u);
  return i < 0 ? s : s.slice(0, i) + s[i].toUpperCase() + s.slice(i + 1);
}
export function lineForms(line, alts = []) {
  const out = [];
  for (const raw of [line, ...alts]) {
    const c = raw.trim().replace(/\s+/g, " ");
    const m = c.match(/[.?!…]+$/);
    const end = m ? (m[0][0] === "…" ? "." : m[0][0]) : ".";
    const core = capFirst(c.replace(/[\s.?!…,;:]+$/, ""));
    const plain = capFirst(core.replace(/[¿¡]/g, "").replace(/\s+/g, " ").trim());
    const noComma = (x) => x.replace(/\s*,\s*/g, " ");
    const split = (x) => x.replace(/,\s+([¿¡]?)(\p{L})/gu, (_, mark, ch) => ". " + mark + ch.toUpperCase());
    const short = plain.split(" ").length <= 3;
    const ends = [...new Set([end, ".", ...(short ? ["!"] : [])])];
    for (const body of [core, noComma(core), split(core), plain, noComma(plain), split(plain)])
      for (const e of ends) out.push(body + e);
    if (short && end !== "?") out.push("¡" + plain + "!");
  }
  return [...new Set(out)];
}

// Words only, for telling "heard exactly right" from "accepted by steering"
export const wordsOf = (t) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** The first of `lines` the transcript is, word for word (or null). */
export const exactMatch = (lines, heard) => lines.find((l) => wordsOf(l) === wordsOf(heard)) ?? null;

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");

/** Python `list(dict.fromkeys(xs))`. */
export const uniqued = (xs) => [...new Set(xs)];

/**
 * The line and its homophone spellings (at most three forms in all). Words that sound identical
 * but are spelled differently split the probability between them, so both spellings are scored.
 * `cleaned` is the line trimmed, with runs of whitespace made one space.
 */
export function homophoneForms(cleaned, pairs) {
  const forms = [cleaned];
  const low = cleaned.toLowerCase();
  for (const pair of pairs ?? []) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const a = pair[0], b = pair[1];
    if (!a || !b) continue;
    const swap = (from, to) => cleaned.replace(new RegExp(escapeRegExp(from), "giu"), () => to);
    if (low.includes(a.toLowerCase())) forms.push(swap(a, b));
    else if (low.includes(b.toLowerCase())) forms.push(swap(b, a));
  }
  return uniqued(forms).slice(0, 3);
}

/** Every surface form of an expected line: its own and those of its homophone spellings. */
export function formsOf(line, pairs) {
  const cleaned = line.trim().replace(/\s+/g, " ");
  if (!cleaned) return [];
  return lineForms(cleaned, homophoneForms(cleaned, pairs).slice(1));
}

/** Stripped, non-empty (at least `minLength` characters), de-duplicated, at most `limit`. */
export function cleanList(xs, limit, minLength = 1) {
  return uniqued((xs ?? []).filter((x) => typeof x === "string").map((x) => x.trim()).filter((x) => [...x].length >= minLength)).slice(0, limit);
}

// Likelihood steering (steering_method.txt), with Cohere's language tag as the language lock:
// 1. free transcript: greedy under the language tag, from the prompt state
// 2. the free transcript's own ids and every surface form of each expected line are teacher-forced
//    from copies of that same state, end-of-text included (a line that is only the start of what
//    was said must not score as well as the whole utterance)
// 3. gap = log P(best form) - log P(free transcript). Accept the line when gap >= -allowed.
//    The allowance grows with the line's length: accent errors add up word by word, while one
//    wrong word costs about the same in any sentence. Calibration (180 synthetic clips, 30 cards:
//    two native voices, English- and German-accented voices, a one-word near miss, the English
//    gloss): at 1.25 nats/word, 82% of the accented clips were accepted and 10% of the near
//    misses; a flat 6 nats accepted 65% / 10%.
// 4. translation guard: before accepting a short line the model did not itself write, the line
//    is re-scored under <|en|> against the model's own <|en|> transcript. English speech has an
//    English reading the line cannot match there (gap 8.6-24.7 nats worse); accented Spanish
//    mostly does not. Only short lines need it: an English sentence of 5+ words was 30-120 nats
//    behind its Spanish line, far outside any allowance, while the guard costs accented clips.
//    Same calibration, help 6: native 98%, accented 78%, near misses 10%, English 0% accepted;
//    English stays at 0% up to help 15 (3% at 20).
export const HELP_NATS_PER_WORD = 0.2; // allowed gap = help x this x words (at least 2): help 6 = 1.2 nats per word
export const GUARD_DROP = 8.0;         // reject when the gap gets this much worse under <|en|>
export const GUARD_MAX_WORDS = 4;      // lines longer than this skip the guard
export const wordCount = (line) => line.trim().split(/\s+/).length;
/** Nats the dial is worth for this line: one dial unit = HELP_NATS_PER_WORD per word (at least 2). */
export const natsPerUnit = (line) => HELP_NATS_PER_WORD * Math.max(2, wordCount(line));
export const allowedFor = (help, line) => help * HELP_NATS_PER_WORD * Math.max(2, line.trim().split(/\s+/).length);
