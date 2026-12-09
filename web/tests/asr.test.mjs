// Speech recogniser, the parts that need no model: features, tokenizer, line forms, allowance,
// onset, the steering decisions (with a stand-in model) and the hub's queue.
//   node --test web/tests/asr.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { logMel, melFilters, onsetMs, SAMPLE_RATE } from "../js/device/cohere/features.js";
import { makeTokenizer, makeEncoder } from "../js/device/cohere/tokenizer.js";
import {
  lineForms, wordsOf, exactMatch, homophoneForms, formsOf, cleanList, allowedFor, natsPerUnit, capFirst,
  HELP_NATS_PER_WORD, GUARD_DROP, GUARD_MAX_WORDS,
} from "../js/device/cohere/lineforms.js";
import { steeredTranscribe, partialTranscribe, pyRound, upperBound } from "../js/device/cohere/steering.js";
import { allPositions, CohereModel } from "../js/device/cohere/model.js";
import { ASRHub, ModelActivity } from "../js/device/ASRHub.js";
import { APIError } from "../js/errors.js";

// ── the test page's own functions, taken from its source text ──────────────────────────────────
const page = readFileSync(fileURLToPath(new URL("../../app/static/asr-test.html", import.meta.url)), "utf8");
const between = (a, b) => {
  const i = page.indexOf(a), j = page.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `test page section ${a}`);
  return page.slice(i, j);
};
const P = new Function(`
  const SAMPLE_RATE = 16000;
  ${between("const N_FFT = 512", "// ------------------------------------------------------------------ tokenizer")}
  ${between("function makeTokenizer(json)", "// ---- BEGIN shared")}
  ${between("// ---- BEGIN shared", "// ---- END shared ----")}
  const HELP_NATS_PER_WORD = 0.2, GUARD_DROP = 8.0, GUARD_MAX_WORDS = 4;
  ${between("const allowedFor =", "async function steerCard")}
  return { logMel, melFilters, makeTokenizer, makeEncoder, lineForms, wordsOf, exactMatch, CARDS, allowedFor, HELP_NATS_PER_WORD, GUARD_DROP, GUARD_MAX_WORDS };
`)();

function noise(n, seed = 1) {
  let s = seed >>> 0;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) { s = (s * 1664525 + 1013904223) >>> 0; out[i] = (s / 2 ** 32 - 0.5) * 0.2; }
  return out;
}

test("log-mel is the test page's, value for value", () => {
  const clips = [noise(16000), noise(16000 * 2.3 | 0, 7), Float32Array.from({ length: 12345 }, (_, i) => 0.3 * Math.sin(i * 0.07) + 0.01 * Math.cos(i * 1.3))];
  for (const a of clips) {
    const mine = logMel(a), theirs = P.logMel(a);
    assert.equal(mine.frames, theirs.frames);
    assert.equal(mine.frames, Math.floor(a.length / 160));
    assert.deepEqual(mine.data, theirs.data);
  }
  const fb = melFilters(), fb2 = P.melFilters();
  assert.equal(fb.length, 128);
  fb.forEach((r, i) => { assert.equal(r.lo, fb2[i].lo); assert.deepEqual(r.w, fb2[i].w); });
  assert.throws(() => logMel(new Float32Array(300)), /too short/);
});

test("log-mel: per-bin normalisation gives zero mean and unit (unbiased) variance", () => {
  const { data, frames } = logMel(noise(32000, 3));
  for (const m of [0, 40, 127]) {
    let s = 0, q = 0;
    for (let f = 0; f < frames; f++) s += data[f * 128 + m];
    const mean = s / frames;
    for (let f = 0; f < frames; f++) q += (data[f * 128 + m] - mean) ** 2;
    assert.ok(Math.abs(mean) < 1e-5);
    assert.ok(Math.abs(Math.sqrt(q / (frames - 1)) - 1) < 1e-3);
  }
});

// A small tokenizer.json in Cohere's layout: SentencePiece vocabulary with "▁", BPE merges,
// byte fallback pieces and special added tokens.
function tinyTokenizerJson() {
  const pieces = ["<unk>", "<pad>", "<|endoftext|>", "<|eos|>", "▁", "h", "o", "l", "a", ".", "ho", "la", "▁ho", "▁hola", "¿", "q", "u", "é", "▁q", "▁qu", "▁qué", "?", "e", "s", "▁es"];
  const vocab = Object.fromEntries(pieces.map((p, i) => [p, i]));
  for (let b = 0; b < 256; b++) vocab[`<0x${b.toString(16).toUpperCase().padStart(2, "0")}>`] = 100 + b;
  return {
    model: {
      vocab,
      merges: ["h o", "l a", "▁ ho", "▁ho la", "▁ q", "▁q u", "▁qu é", "▁ e", "▁e s"],
    },
    added_tokens: [
      { id: 3, content: "<|eos|>", special: true },
      { id: 400, content: "<|startoftranscript|>", special: true },
      { id: 401, content: "<|es|>", special: true },
    ],
  };
}

test("tokenizer encodes and decodes as the test page does", () => {
  const json = tinyTokenizerJson();
  const tk = makeTokenizer(json), theirs = P.makeTokenizer(json);
  for (const s of ["hola.", "hola qué", "¿qué es?", "holaz", "ñ", "hola  hola"]) {
    assert.deepEqual(tk.encode(s), theirs.encode(s), s);
    assert.deepEqual(makeEncoder(json)(s), P.makeEncoder(json)(s), s);
    assert.equal(tk.decode(tk.encode(s)), theirs.decode(theirs.encode(s)), s);
  }
  const v = json.model.vocab;
  assert.deepEqual(tk.encode("hola."), [v["▁hola"], v["."]]);
  assert.deepEqual(tk.encode("qué es"), [v["▁qué"], v["▁es"]]);
  // byte fallback: "z" and "ñ" (two UTF-8 bytes) are not in the vocabulary
  assert.deepEqual(tk.encode("ñ"), [v["▁"], 100 + 0xc3, 100 + 0xb1]);
  assert.equal(tk.decode(tk.encode("hola ñz")), "hola ñz");
  // special tokens are skipped, the leading space is dropped
  assert.equal(tk.decode([400, 401, v["▁hola"], v["."], 3]), "hola.");
  assert.equal(tk.id("<|es|>"), 401);
  assert.throws(() => tk.id("<|xx|>"), /unknown token/);
});

test("line forms are the test page's, for every practice card", () => {
  for (const c of P.CARDS) assert.deepEqual(lineForms(c.es, c.alts), P.lineForms(c.es, c.alts), c.es);
  assert.deepEqual(lineForms("hola"), ["Hola.", "Hola!", "¡Hola!"]);
  const f = lineForms("Disculpe, ¿tienen leche de avena?");
  assert.ok(f.includes("Disculpe, ¿tienen leche de avena?"));
  assert.ok(f.includes("Disculpe. ¿Tienen leche de avena?"));
  assert.ok(f.includes("Disculpe tienen leche de avena."));
  assert.equal(capFirst("¿qué?"), "¿Qué?");
});

test("words-only matching", () => {
  for (const [a, b] of [["¿Cuánto es?", "cuanto es"], ["Hola, buenos días.", "hola buenos dias"]]) assert.equal(wordsOf(a), P.wordsOf(b));
  assert.equal(exactMatch(["Un capuchino.", "Un cappuccino."], "un cappuccino"), "Un cappuccino.");
  assert.equal(exactMatch(["Un capuchino."], "un café"), null);
  assert.equal(P.exactMatch({ es: "Hola.", alts: [] }, "¡hola!"), exactMatch(["Hola."], "¡hola!") !== null);
});

test("homophone spellings become further forms of the line", () => {
  assert.deepEqual(homophoneForms("Ojalá que haya café.", [["haya", "halla"]]), ["Ojalá que haya café.", "Ojalá que halla café."]);
  assert.deepEqual(homophoneForms("Lo halla", [["haya", "halla"]]), ["Lo halla", "Lo haya"]);
  assert.deepEqual(homophoneForms("HAYA", [["haya", "halla"]]), ["HAYA", "halla"]);
  assert.deepEqual(homophoneForms("Nada", [["haya", "halla"], [], ["x"], ["", "y"]]), ["Nada"]);
  // at most three forms
  assert.equal(homophoneForms("a b c", [["a", "x"], ["b", "y"], ["c", "z"]]).length, 3);
  // regular-expression characters are literal
  assert.deepEqual(homophoneForms("¿Va (o no)?", [["(o no)", "(o sí)"]]), ["¿Va (o no)?", "¿Va (o sí)?"]);
  const forms = formsOf("  Ojalá que   haya café. ", [["haya", "halla"]]);
  assert.deepEqual(forms, P.lineForms("Ojalá que haya café.", ["Ojalá que halla café."]));
  assert.deepEqual(formsOf("   ", null), []);
});

test("allowance arithmetic is the test page's", () => {
  assert.equal(HELP_NATS_PER_WORD, P.HELP_NATS_PER_WORD);
  assert.equal(GUARD_DROP, P.GUARD_DROP);
  assert.equal(GUARD_MAX_WORDS, P.GUARD_MAX_WORDS);
  for (const [help, line] of [[6, "Hola."], [6, "Quisiera un café con leche, por favor."], [0, "Grande."], [20, " a  b c "], [6, "Para llevar."]])
    assert.equal(allowedFor(help, line), P.allowedFor(help, line));
  assert.ok(Math.abs(allowedFor(6, "Hola.") - 2.4) < 1e-12);
  assert.ok(Math.abs(allowedFor(6, "Quisiera un café con leche, por favor.") - 8.4) < 1e-12);
  assert.ok(Math.abs(natsPerUnit("Un té caliente.") * 6 - allowedFor(6, "Un té caliente.")) < 1e-12);
});

test("cleanList strips, drops empties and repeats, and keeps the limit", () => {
  assert.deepEqual(cleanList([" a ", "a", "", "b", null, 3, "c"], 2), ["a", "b"]);
  assert.deepEqual(cleanList(null, 5), []);
  assert.deepEqual(cleanList(["x", "yy"], 5, 2), ["yy"]);
});

test("onset from frame energy", () => {
  const sr = SAMPLE_RATE;
  const pcm = new Float32Array(sr);
  for (let i = 0; i < pcm.length; i++) pcm[i] = 0.0005 * Math.sin(i * 0.3);
  for (let i = Math.round(0.42 * sr); i < pcm.length; i++) pcm[i] = 0.3 * Math.sin(i * 0.05);
  assert.equal(onsetMs(pcm), 420);
  assert.equal(onsetMs(new Float32Array(sr)), null); // silence
  assert.equal(onsetMs(new Float32Array(400)), null); // under three frames
  // speech from the first sample
  const early = Float32Array.from({ length: sr }, (_, i) => (i < sr / 2 ? 0.5 * Math.sin(i * 0.05) : 0));
  assert.equal(onsetMs(early), 0);
  // a steady level has no onset above its own floor
  assert.equal(onsetMs(Float32Array.from({ length: sr / 2 }, (_, i) => 0.5 * Math.sin(i * 0.05))), null);
});

test("the decoder patch rewrites both constants in place", () => {
  const enc = new TextEncoder();
  const field = (name, n) => [...enc.encode(name), 0x4a, n * 8, ...new Array(n * 8).fill(0x11)];
  const g = Uint8Array.from([1, 2, 3, ...field("last.start", 1), 9, 9, ...field("logits.shape", 2), 7]);
  const out = allPositions(g);
  assert.equal(out.length, g.length);
  const dv = new DataView(out.buffer);
  const at1 = 3 + "last.start".length + 2;
  assert.equal(dv.getBigInt64(at1, true), 0n);
  const at2 = at1 + 8 + 2 + "logits.shape".length + 2;
  assert.equal(dv.getBigInt64(at2, true), -1n);
  assert.equal(dv.getBigInt64(at2 + 8, true), 16384n);
  assert.equal(g[at1], 0x11); // the input is left alone
  assert.throws(() => allPositions(Uint8Array.from([1, 2, 3])), /not found/);
});

// ── steering, with a stand-in model ────────────────────────────────────────────────────────────
// Character tokenizer; greedy gives `heard[lang]`; a line's log-probability is `lp[lang](text)`.
function fakeModel({ heard, lp, tokenDelay = 0 }) {
  const calls = { scored: [], prompts: [], running: 0, maxRunning: 0 };
  const tokenizer = {
    encode: (t) => [...t].map((c) => c.codePointAt(0)),
    decode: (ids) => String.fromCodePoint(...ids),
  };
  const enter = () => { calls.running++; calls.maxRunning = Math.max(calls.maxRunning, calls.running); };
  const leave = () => { calls.running--; };
  return {
    calls, tokenizer,
    async encodeAudio() { enter(); await null; leave(); return { mel: 1, encoder: 2, dispose() {} }; },
    async promptState(enc, lang) { calls.prompts.push(lang); return { cache: {}, lang }; },
    async greedy(enc, st, alive = null) {
      const ids = [];
      for (const id of tokenizer.encode(heard[st.lang] ?? "")) {
        if (alive && !alive()) break;
        enter();
        await new Promise((r) => setTimeout(r, tokenDelay));
        leave();
        ids.push(id);
      }
      return ids;
    },
    async scoreIds(enc, st, ids) {
      const text = tokenizer.decode(ids);
      calls.scored.push([st.lang, text]);
      const f = lp[st.lang] ?? (() => -100);
      return { lp: f(text), bare: /[.?!]$/.test(text) ? f(text.slice(0, -1)) : null };
    },
  };
}
const table = (t, dflt = -100) => (text) => (text in t ? t[text] : dflt);
const second = new Float32Array(SAMPLE_RATE);
for (let i = 4000; i < SAMPLE_RATE; i++) second[i] = 0.3 * Math.sin(i * 0.05);

test("steering: exact transcript returns the expected line as written, unsteered", async () => {
  const m = fakeModel({ heard: { es: "Hola." }, lp: { es: table({ "Hola.": -1, "Hola": -1.5 }) } });
  const r = await steeredTranscribe(m, second, { expected: ["¡hola!"], lang: "es" }, { modelId: "m" });
  assert.equal(r.text, "¡hola!");
  assert.equal(r.free_text, "Hola.");
  assert.equal(r.steered, false);
  assert.equal(r.matched_kind, "expected");
  assert.equal(r.audio_s, 1);
  assert.equal(r.onset_ms, 250);
  assert.deepEqual(r.words, []);
  assert.equal(r.model, "m");
  assert.equal(r.margin, 6);
  assert.ok(typeof r.ms === "number");
  assert.deepEqual(m.calls.prompts, ["es"]); // no guard for a line heard exactly
});

test("steering: a line within the allowance is accepted; one beyond it is not", async () => {
  const heard = { es: "Un capuchina.", en: "A cappuccino." };
  // "Un capuchino." scores 2.0 nats below the free transcript; allowance at help 6 for 2 words: 2.4
  const lp = { es: table({ "Un capuchina.": -3, "Un capuchino.": -5 }), en: table({ "A cappuccino.": -4, "Un capuchino.": -9 }) };
  let m = fakeModel({ heard, lp });
  let r = await steeredTranscribe(m, second, { expected: ["Un capuchino."], lang: "es" });
  assert.equal(r.text, "Un capuchino.");
  assert.equal(r.steered, true);
  assert.equal(r.matched_kind, "expected");
  assert.equal(r.gap_nats, -2);
  assert.equal(r.margin_nats, 2.4);
  assert.equal(r.gap, pyRound(-2 / 0.4, 3)); // in dial units
  assert.equal(r.best_expected, "Un capuchino.");
  assert.equal(r.guard_gap_nats, -5); // short Spanish line: checked under <|en|>, and passed
  assert.equal(r.guard_free_text, "A cappuccino.");
  assert.equal(r.translation_blocked, false);
  assert.deepEqual(m.calls.prompts, ["es", "en"]);
  // help 4: 1.6 nats allowed
  m = fakeModel({ heard, lp });
  r = await steeredTranscribe(m, second, { expected: ["Un capuchino."], lang: "es", margin: 4 });
  assert.equal(r.text, "Un capuchina.");
  assert.equal(r.steered, false);
  assert.equal(r.matched_kind, "free");
  assert.deepEqual(m.calls.prompts, ["es"]);
});

test("steering: the translation guard rejects a line English speech only fits in Spanish", async () => {
  const heard = { es: "Gracia.", en: "Grace, yeah." };
  const lp = { es: table({ "Gracia.": -2, "Gracias.": -3 }), en: table({ "Grace, yeah.": -1, "Gracias.": -20 }) };
  const r = await steeredTranscribe(fakeModel({ heard, lp }), second, { expected: ["Gracias."], lang: "es" });
  assert.equal(r.translation_blocked, true);
  assert.equal(r.text, "Gracia.");
  assert.equal(r.steered, false);
  assert.equal(r.guard_gap_nats, -19);
  assert.equal(r.guard_limit_nats, -9);
  assert.ok(r.gap < -r.margin, "reported gap agrees with the margin");
  assert.equal(r.gap_nats, -1);
});

test("steering: English answers are scored under <|en|> with no guard; lines over four words skip it", async () => {
  let m = fakeModel({ heard: { en: "A coffee with milk." }, lp: { en: table({ "A coffee with milk.": -2, "A coffee with milk please.": -3 }) } });
  let r = await steeredTranscribe(m, second, { expected: ["A coffee with milk please"], lang: "en" });
  assert.equal(r.text, "A coffee with milk please");
  assert.equal(r.steered, true);
  assert.equal(r.lang_tag, "en");
  assert.deepEqual(m.calls.prompts, ["en"]);
  m = fakeModel({ heard: { es: "Quisiera un cafe con lecha." }, lp: { es: table({ "Quisiera un cafe con lecha.": -5, "Quisiera un café con leche.": -6 }) } });
  r = await steeredTranscribe(m, second, { expected: ["Quisiera un café con leche."], lang: "es" });
  assert.equal(r.text, "Quisiera un café con leche.");
  assert.deepEqual(m.calls.prompts, ["es"]);
  // no language: Spanish tag, no guard
  m = fakeModel({ heard: { es: "Gracia." }, lp: { es: table({ "Gracia.": -2, "Gracias.": -3 }) } });
  r = await steeredTranscribe(m, second, { expected: ["Gracias."], lang: null });
  assert.equal(r.text, "Gracias.");
  assert.equal(r.lang, null);
  assert.deepEqual(m.calls.prompts, ["es"]);
});

test("steering: a confusable that fits better blocks steering", async () => {
  const lp = { es: table({ "Con lecha.": -2, "Con leche.": -3, "Sin leche.": -2.5 }), en: table({}, -1) };
  const r = await steeredTranscribe(fakeModel({ heard: { es: "Con lecha.", en: "x" }, lp }), second, { expected: ["Con leche."], confusables: ["Sin leche."], lang: "es" });
  assert.equal(r.decoy_blocked, true);
  assert.equal(r.best_decoy, "Sin leche.");
  assert.equal(r.text, "Con lecha.");
  assert.equal(r.matched_kind, "free");
  assert.equal(r.steered, false);
});

test("steering: the best line of several, its best form, homophones, lead", async () => {
  const lp = {
    es: table({ "Ojala que halla cafe.": -4, "Ojalá que halla café.": -4.5, "Ojalá que haya café.": -7, "Otra cosa.": -6 }),
  };
  const heard = { es: "Ojala que halla cafe." };
  let r = await steeredTranscribe(fakeModel({ heard, lp }), second, {
    expected: ["Otra cosa.", "Ojalá que haya café."], homophonePairs: [["haya", "halla"]], lang: "es",
  });
  assert.equal(r.text, "Ojalá que haya café."); // the line as written, not the homophone form
  assert.equal(r.best_form, "Ojalá que halla café.");
  assert.equal(r.steered, true);
  // lead: the best line must beat the runner-up by lead x (nats per dial unit) = 2 x 0.8
  r = await steeredTranscribe(fakeModel({ heard, lp }), second, {
    expected: ["Otra cosa.", "Ojalá que haya café."], homophonePairs: [["haya", "halla"]], lang: "es", lead: 2,
  });
  assert.equal(r.steered, false);
  assert.equal(r.text, "Ojala que halla cafe.");
});

test("steering: the mark-less form counts (bare scoring)", async () => {
  const lp = { es: table({ "Mediana.": -1, "Mediano": -2 }), en: table({}, -1) };
  const r = await steeredTranscribe(fakeModel({ heard: { es: "Mediana.", en: "Median." }, lp }), second, { expected: ["Mediano."], lang: "es" });
  assert.equal(r.best_form, "Mediano");
  assert.equal(r.gap_nats, -1);
});

test("steering: margin 0, no expected lines, silence and short audio", async () => {
  const lp = { es: table({ "Gracia.": -2, "Gracias.": -2.1 }) };
  let m = fakeModel({ heard: { es: "Gracia." }, lp });
  let r = await steeredTranscribe(m, second, { expected: ["Gracias."], margin: 0, lang: "es" });
  assert.equal(r.text, "Gracia.");
  assert.equal(r.matched_kind, "free");
  assert.equal(m.calls.scored.length, 0);
  r = await steeredTranscribe(fakeModel({ heard: { es: "Gracia." }, lp }), second, { lang: "es" });
  assert.equal(r.text, "Gracia.");
  assert.equal(r.matched_kind, "free");
  r = await steeredTranscribe(fakeModel({ heard: { es: "" }, lp }), second, { expected: ["Gracias."] });
  assert.equal(r.text, "");
  assert.equal(r.matched_kind, "empty");
  r = await steeredTranscribe(fakeModel({ heard: { es: "..." }, lp }), second, { expected: ["Gracias."] });
  assert.equal(r.text, "");
  m = fakeModel({ heard: { es: "Hola." }, lp });
  r = await steeredTranscribe(m, new Float32Array(3000), { expected: ["Hola."] });
  assert.equal(r.text, "");
  assert.equal(r.matched_kind, "empty");
  assert.equal(r.audio_s, 0.19);
  assert.deepEqual(m.calls.prompts, []);
});

test("partial: word-for-word an expected line gives that line, steered", async () => {
  let r = await partialTranscribe(fakeModel({ heard: { es: "hola buenos dias" } }), second, { expected: ["Hola, buenos días."], lang: "es" });
  assert.deepEqual(Object.keys(r).sort(), ["free_text", "ms", "steered", "text"]);
  assert.equal(r.text, "Hola, buenos días.");
  assert.equal(r.free_text, "hola buenos dias");
  assert.equal(r.steered, true);
  r = await partialTranscribe(fakeModel({ heard: { es: "hola buenos" } }), second, { expected: ["Hola, buenos días."], lang: "es" });
  assert.equal(r.text, "hola buenos");
  assert.equal(r.steered, false);
  r = await partialTranscribe(fakeModel({ heard: { en: "hello" } }), second, { lang: "en" });
  assert.equal(r.text, "hello");
  r = await partialTranscribe(fakeModel({ heard: { es: "hola" } }), new Float32Array(1000), {});
  assert.deepEqual(r, { text: "", free_text: "", steered: false, ms: 0 });
});

// ── the hub ────────────────────────────────────────────────────────────────────────────────────

function readyHub(model) {
  const hub = new ASRHub();
  hub.engine = model;
  hub.phase = "ready";
  return hub;
}

test("hub: status shape, switching, choice", () => {
  const hub = new ASRHub();
  const s = hub.status();
  assert.equal(s.engine, "cohere_transcribe");
  assert.equal(s.model, "rjwittams/cohere-transcribe-2-nano-onnx-q4");
  assert.equal(s.status, "unloaded");
  assert.equal(s.error, null);
  assert.equal(s.load_s, null);
  assert.equal(s.default_margin, 6.0);
  assert.equal(s.key, "cohere");
  assert.equal(s.label, "Cohere Transcribe 2 Nano");
  assert.equal(s.on_device, true);
  assert.deepEqual(s.available, [{ key: "cohere", label: "Cohere Transcribe 2 Nano", installed: true, downloaded: false }]);
  assert.equal("progress" in s, false);
  hub.phase = "downloading";
  hub.progress = 0.25;
  assert.equal(hub.status().progress, 0.25);
  assert.throws(() => hub.switchTo("qwen"), (e) => e instanceof APIError && e.message === "unknown speech model");
  hub.restoreChoice("qwen");
  hub.restoreChoice(null);
  assert.equal(hub.activeKey, "cohere");
  assert.ok(ASRHub.shared instanceof ASRHub);
  assert.deepEqual({ ...ModelActivity.shared }, { label: "", phase: "idle", progress: 0, error: null });
});

test("hub: a failed load is a learner-readable error, and preload retries", async () => {
  const hub = new ASRHub();
  // Under Node there is no WebGPU, storage or network: the load fails
  await assert.rejects(hub.transcribe(second, {}), (e) => e instanceof APIError && e.message.startsWith("The speech model could not load: "));
  assert.equal(hub.status().status, "error");
  assert.equal(ModelActivity.shared.phase, "error");
  assert.equal(ModelActivity.shared.label, "Cohere Transcribe 2 Nano");
  assert.ok(ModelActivity.shared.error);
  assert.equal(hub.status().backend, "wasm");
  hub.preload();
  assert.equal(hub.status().status, "loading");
  await hub.job;
  assert.equal(hub.status().status, "error");
});

test("hub: one model run at a time; a partial gives way to the final recognition", async () => {
  const model = fakeModel({ heard: { es: "Quisiera un café con leche, por favor." }, lp: { es: table({}, -1) }, tokenDelay: 5 });
  const hub = readyHub(model);
  const first = hub.transcribePartial(second, { lang: "es" });
  await new Promise((r) => setTimeout(r, 30)); // a few tokens in
  const final = hub.transcribe(second, { lang: "es" });
  const p = await first;
  assert.equal(p.superseded, true);
  assert.ok(p.text.length > 0 && p.text.length < "Quisiera un café con leche, por favor.".length, p.text);
  const f = await final;
  assert.equal(f.text, "Quisiera un café con leche, por favor.");
  assert.equal(f.engine, "cohere");
  assert.equal(model.calls.maxRunning, 1);
});

test("hub: a queued partial overtaken before it starts answers with the previous partial", async () => {
  const model = fakeModel({ heard: { es: "hola" }, lp: {}, tokenDelay: 3 });
  const hub = readyHub(model);
  const a = await hub.transcribePartial(second, { lang: "es" });
  assert.equal(a.text, "hola");
  const longer = new Float32Array(SAMPLE_RATE * 2);
  longer.set(second);
  const b = hub.transcribePartial(longer, { lang: "es" });
  const c = hub.transcribePartial(longer, { lang: "es" });
  const rb = await b, rc = await c;
  assert.equal(rb.superseded, true);
  assert.equal(rb.text, "hola");
  assert.equal(rc.text, "hola");
  assert.equal(rc.superseded, undefined);
  assert.equal(model.calls.maxRunning, 1);
});

// ── scoring only what can change the outcome ───────────────────────────────────────────────────
// A stand-in decoder with real vocabulary-sized rows: it favours `target` (characters as tokens) and
// gives every other continuation a pseudo-random score. Its scoring is CohereModel's own scoreIds.
function lmModel(target, { keepRows = true } = {}) {
  const VOC = 16384, tgt = [...target].map((c) => c.codePointAt(0));
  const rowFor = (prefix) => {
    let h = 2166136261;
    for (const p of prefix) h = Math.imul(h ^ p, 16777619) >>> 0;
    const row = new Float32Array(VOC);
    for (let i = 0; i < VOC; i++) row[i] = (Math.imul(h ^ i, 2654435761) >>> 0) / 2 ** 32 * 3;
    const k = prefix.length;
    if (k <= tgt.length && prefix.every((p, j) => p === tgt[j])) row[k < tgt.length ? tgt[k] : 3] += 14;
    else { row[3] += 4; for (let j = 0; j < tgt.length; j++) row[tgt[j]] += 2; }
    return row;
  };
  const m = Object.create(CohereModel.prototype);
  m.decoderCalls = 0;
  m.tokenizer = { encode: (t) => [...t].map((c) => c.codePointAt(0)), decode: (ids) => String.fromCodePoint(...ids) };
  m.encodeAudio = async () => ({ mel: 0, encoder: 0, dispose() {} });
  m.promptState = async (enc, lang) => ({ cache: {}, past: 0, lang, last: lang === "es" ? rowFor([]) : rowFor([1]) });
  m.greedy = async (enc, st) => (st.lang === "es" ? tgt.slice() : [72, 105]);
  m.decodeStep = async (enc, cache, ids, past) => {
    m.decoderCalls++;
    const logits = new Float32Array(ids.length * VOC);
    for (let k = 0; k < ids.length; k++) logits.set(rowFor(ids.slice(0, k + 1)), k * VOC);
    return { logits, cache: {}, past: past + ids.length };
  };
  if (!keepRows) {
    const score = m.scoreIds;
    m.scoreIds = async (enc, st, ids) => { const r = await score.call(m, enc, st, ids); delete r.rows; return r; };
  }
  return m;
}

test("steering: forms that cannot change the outcome are not scored, and the outcome is the same", async () => {
  const expected = [
    "Un café con leche.", "Un café con leche, por favor.", "Un capuchino.", "Un té caliente.", "Quisiera un café con leche.",
    "Me da un capuchino.", "Para llevar.", "¿Cuánto es?", "No, nada más.", "Con tarjeta.", "Disculpe, ¿tienen leche de avena?",
  ];
  const confusables = ["Un café sin leche.", "Dos cafés con leche.", "Un café con leche"];
  const strip = ({ candidates_scored, ms, timings, ...rest }) => rest;
  let saved = 0;
  for (const heard of ["Un café con leche.", "Un cafe con lecha.", "Para llevar.", "¿Cuánto es?", "Hola.", "Un capuchino, por favor."]) {
    for (const opts of [{}, { lead: 2 }, { margin: 20 }, { confusables }, { confusables, lead: 1, margin: 12 }, { homophonePairs: [["té", "te"]] }]) {
      const o = { expected, lang: "es", ...opts };
      const full = lmModel(heard, { keepRows: false }), pruned = lmModel(heard);
      const a = await steeredTranscribe(full, second, o), b = await steeredTranscribe(pruned, second, o);
      assert.deepEqual(strip(b), strip(a), `${heard} ${JSON.stringify(opts)}`);
      assert.ok(b.candidates_scored <= a.candidates_scored);
      assert.ok(pruned.decoderCalls <= full.decoderCalls);
      saved += a.candidates_scored - b.candidates_scored;
    }
  }
  assert.ok(saved > 100, `forms left unscored: ${saved}`);
  // one expected line: every form that could raise its score is scored (the test page's single card)
  const one = await steeredTranscribe(lmModel("Un cafe con lecha."), second, { expected: ["Un café con leche."], lang: "es" });
  const oneFull = await steeredTranscribe(lmModel("Un cafe con lecha.", { keepRows: false }), second, { expected: ["Un café con leche."], lang: "es" });
  assert.deepEqual(strip(one), strip(oneFull));
});

test("steering: the bound never falls below a form's score", async () => {
  const m = lmModel("Un cafe con lecha.");
  const st = await m.promptState(null, "es");
  const free = await m.greedy(null, st);
  const { rows } = await m.scoreIds(null, st, free, true);
  const bound = upperBound(st, free, rows, m.tokenizer);
  for (const line of ["Un café con leche.", "Un cafe con lecha.", "Un cafe con lecha", "Un cafe.", "Otra cosa?", "U", "Un cafe con lecha. Y mas."]) {
    const ids = m.tokenizer.encode(line);
    const sc = await m.scoreIds(null, st, ids);
    const ub = bound(ids);
    assert.ok(sc.lp <= ub + 1e-6, `${line}: ${sc.lp} > ${ub}`);
    if (sc.bare !== null) assert.ok(sc.bare <= ub + 1e-6, `${line} (bare)`);
  }
  // the free transcript's own bound is its score
  assert.ok(Math.abs(bound(free) - (await m.scoreIds(null, st, free)).lp) < 1e-6);
});

test("hub: a live partial does not wait for a model that is still arriving", async () => {
  const hub = new ASRHub();
  const t0 = Date.now();
  const r = await hub.transcribePartial(second, { lang: "es", expected: ["Hola."] });
  assert.deepEqual(r, { text: "", free_text: "", steered: false, ms: 0 });
  assert.ok(Date.now() - t0 < 100);
  assert.equal(hub.status().status, "unloaded"); // and does not start loading it either
});
