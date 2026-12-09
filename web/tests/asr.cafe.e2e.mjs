// End-to-end check of the speech recogniser on real lines, in Chromium: a dozen practice lines from the
// café unit (the bundled voice files the test page app/static/asr-test.html lists), each recognised
// free, steered towards itself (must be accepted) and steered towards another card's line (must not
// be); one English answer under lang "en"; a live partial, and a partial overtaken by a final. It also
// counts the decoder calls a drill and a conversation turn cost, with and without skipping the forms
// that cannot change the outcome, and checks on the real model that the bound used to skip them
// never falls below a form's score.
//
//   node web/tests/asr.cafe.e2e.mjs [--asr=wasm|webgpu]
//
// Needs huggingface.co and cdn.jsdelivr.net. The browser profile (with the model in its storage) is
// kept in $TMPDIR/habla-asr-e2e-profile, so later runs skip the download.
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");

const WEB = dirname(dirname(fileURLToPath(import.meta.url)));
const PORT = 8806;
const asrArg = process.argv.find((a) => a.startsWith("--asr="))?.slice(6);
// A LibriSpeech sentence, as used in the transformers documentation
const ENGLISH_URL = "https://huggingface.co/datasets/Narsil/asr_dummy/resolve/main/1.flac";
const ENGLISH = "He hoped there would be stew for dinner, turnips and carrots and bruised potatoes and fat mutton pieces to be ladled out in thick peppered flour fattened sauce.";

// The practice cards, from the test page's own list
const page0 = readFileSync(join(WEB, "../app/static/asr-test.html"), "utf8");
const CARDS = [...page0.matchAll(/\{ level: \d, es: "([^"]+)", en: "[^"]*",(?: alts: (\[[^\]]*\]),)? a: "([0-9a-f]{40})" \}/g)]
  .map((m) => ({ es: m[1], alts: m[2] ? JSON.parse(m[2]) : [], a: m[3] }));
const PICK = [
  "Hola.", "Gracias.", "Por favor.", "Hasta luego.", "Un café con leche.", "Un capuchino.", "Un té caliente.",
  "Quisiera un café con leche, por favor.", "Disculpe, ¿tienen leche de avena?", "Para llevar.", "¿Cuánto es en total?", "Con tarjeta.",
];
const lines = PICK.map((es) => CARDS.find((c) => c.es === es));
assert.equal(lines.filter(Boolean).length, 12, "the practice cards are on the test page");

const scratch = mkdtempSync(join(tmpdir(), "asr-cafe-"));
const clips = {};
for (const [i, c] of lines.entries()) {
  const out = join(scratch, `${i}.wav`);
  execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", join(WEB, `assets/voice/${c.a}.m4a`), "-ar", "16000", "-ac", "1", out]);
  clips[`/tests/cafe/${i}.wav`] = out;
}
let english = null;
try {
  const r = await fetch(ENGLISH_URL);
  if (r.ok) {
    const dir = mkdtempSync(join(tmpdir(), "asr-en-"));
    const flac = join(dir, "en.flac");
    (await import("node:fs")).writeFileSync(flac, Buffer.from(await r.arrayBuffer()));
    english = join(scratch, "en.wav");
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", flac, "-ar", "16000", "-ac", "1", english]);
    clips["/tests/cafe/en.wav"] = english;
  }
} catch (e) { console.log("English clip not available:", e.message); }

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/tests/asr.html`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("dev server did not start");
}

const server = spawn("python3", [join(WEB, "serve.py"), String(PORT)], { stdio: "ignore" });
let context;
let failed = false;
const checks = [];
const check = (name, fn) => { try { fn(); checks.push(`ok   ${name}`); } catch (e) { checks.push(`FAIL ${name}: ${e.message}`); failed = true; } };
try {
  await waitForServer();
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  context = await chromium.launchPersistentContext(join(tmpdir(), "habla-asr-e2e-profile"),
    proxy ? { proxy: { server: proxy, bypass: "localhost,127.0.0.1" } } : {});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  page.on("console", (m) => { if (m.text().startsWith("[asr]")) console.log("  " + m.text()); });
  await page.route("**/tests/cafe/*.wav", (r) => {
    const file = clips[new URL(r.request().url()).pathname];
    return file ? r.fulfill({ body: readFileSync(file), contentType: "audio/wav" }) : r.fulfill({ status: 404, body: "" });
  });
  await page.goto(`http://127.0.0.1:${PORT}/tests/asr.html${asrArg ? "?asr=" + asrArg : ""}`);
  await page.waitForFunction(() => window.asrTest);
  console.log("loading the model…");
  await page.waitForFunction(() => ["ready", "error"].includes(window.asrTest.hub.status().status), undefined, { timeout: 0, polling: 500 });
  const status = await page.evaluate(() => window.asrTest.hub.status());
  console.log("status:", JSON.stringify(status));
  assert.equal(status.status, "ready");

  // Page-side helpers
  await page.evaluate(() => {
    window.cafe = {
      async pcm(url) {
        const { decodeWav } = await import("/js/wav.js");
        const { samples, rate } = decodeWav(new Uint8Array(await (await fetch(url)).arrayBuffer()));
        if (rate !== 16000) throw new Error(`clip is ${rate} Hz`);
        return samples;
      },
      async run(url, options) {
        const hub = window.asrTest.hub;
        const before = hub.engine.decoderCalls;
        const t0 = performance.now();
        const r = await hub.transcribe(await window.cafe.pcm(url), options);
        return { ...r, calls: hub.engine.decoderCalls - before, wall: Math.round(performance.now() - t0) };
      },
      /** The same request with and without skipping: decoder calls and the outcome of each. */
      async cost(url, options) {
        const hub = window.asrTest.hub;
        const { steeredTranscribe } = await import("/js/device/cohere/steering.js");
        const pcm = await window.cafe.pcm(url);
        const model = hub.engine;
        const unpruned = Object.create(model);
        unpruned.scoreIds = async (enc, st, ids) => { const r = await model.scoreIds.call(unpruned, enc, st, ids); delete r.rows; return r; };
        const one = async (m) => hub.enqueue(async () => {
          const before = m.decoderCalls, t0 = performance.now();
          const r = await steeredTranscribe(m, pcm, options, { modelId: "x" });
          return { r, calls: m.decoderCalls - before, ms: Math.round(performance.now() - t0) };
        });
        const a = await one(unpruned), b = await one(model);
        const pick = (x) => ({ text: x.r.text, steered: x.r.steered, matched_kind: x.r.matched_kind, gap: x.r.gap, best: x.r.best_expected,
          decoy: x.r.decoy_blocked, guard: x.r.translation_blocked, forms: x.r.candidates_scored, calls: x.calls, ms: x.ms, timings: x.r.timings });
        return { full: pick(a), pruned: pick(b) };
      },
      /** Every form of `lines`, its score and the bound read from the free transcript's scoring. */
      async bounds(url, lines) {
        const hub = window.asrTest.hub;
        const { upperBound } = await import("/js/device/cohere/steering.js");
        const { formsOf } = await import("/js/device/cohere/lineforms.js");
        const { disposeCache } = await import("/js/device/cohere/model.js");
        const pcm = await window.cafe.pcm(url);
        return hub.enqueue(async () => {
          const m = hub.engine, tk = m.tokenizer;
          const enc = await m.encodeAudio(pcm);
          const st = await m.promptState(enc, "es");
          try {
            const free = await m.greedy(enc, st);
            const { rows } = await m.scoreIds(enc, st, free, true);
            const bound = upperBound(st, free, rows, tk);
            const out = [];
            for (const line of lines) for (const f of formsOf(line)) {
              const ids = tk.encode(f);
              const sc = await m.scoreIds(enc, st, ids);
              out.push({ f, lp: sc.lp, bare: sc.bare, ub: bound(ids) });
            }
            return { free: tk.decode(free), out };
          } finally { disposeCache(st.cache); enc.dispose(); }
        });
      },
    };
  });

  const words = (t) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  const table = [];
  for (const [i, c] of lines.entries()) {
    const url = `/tests/cafe/${i}.wav`;
    const other = lines[(i + 6) % lines.length].es;
    const free = await page.evaluate(([u]) => window.cafe.run(u, { lang: "es" }), [url]);
    // the card's line and its other accepted spellings, as a drill passes them
    const self = await page.evaluate(([u, l]) => window.cafe.run(u, { lang: "es", expected: l }), [url, [c.es, ...c.alts]]);
    const wrong = await page.evaluate(([u, l]) => window.cafe.run(u, { lang: "es", expected: [l] }), [url, other]);
    table.push({ line: c.es, free: free.text, self: `${self.text} (${self.matched_kind}${self.steered ? ", steered" : ""}, gap ${self.gap}, ${self.calls} calls, ${self.wall} ms)`,
      other, wrong: `${wrong.text} (${wrong.matched_kind}, gap ${wrong.gap}${wrong.translation_blocked ? ", guard" : ""}, ${wrong.calls} calls)` });
    check(`"${c.es}" free is a transcript`, () => assert.ok(free.text.length > 0 && free.matched_kind === "free", JSON.stringify(free.text)));
    check(`"${c.es}" steered to itself is accepted`, () => { assert.ok([c.es, ...c.alts].includes(self.text), self.text); assert.equal(self.matched_kind, "expected"); });
    check(`"${c.es}" steered to "${other}" is not accepted`, () => { assert.notEqual(wrong.text, other); assert.equal(wrong.matched_kind, "free"); assert.equal(words(wrong.text), words(free.text)); });
  }
  console.table(table);

  if (english) {
    const en = await page.evaluate(([u, l]) => window.cafe.run(u, { lang: "en", expected: [l] }), ["/tests/cafe/en.wav", ENGLISH]);
    const enOther = await page.evaluate(([u]) => window.cafe.run(u, { lang: "en", expected: ["I would like a coffee with milk, please."] }), ["/tests/cafe/en.wav"]);
    const enAsEs = await page.evaluate(([u]) => window.cafe.run(u, { lang: "es", expected: ["Un café con leche."] }), ["/tests/cafe/en.wav"]);
    console.log("English:", { en: [en.text, en.matched_kind, en.steered, en.gap, en.lang_tag], other: [enOther.text, enOther.matched_kind, enOther.gap], asSpanish: [enAsEs.text, enAsEs.matched_kind, enAsEs.gap] });
    check("English answer under lang en is accepted", () => { assert.equal(en.text, ENGLISH); assert.equal(en.matched_kind, "expected"); assert.equal(en.lang_tag, "en"); });
    check("English answer is not taken for another English line", () => assert.equal(enOther.matched_kind, "free"));
    check("English speech is not taken for a Spanish line", () => assert.equal(enAsEs.matched_kind, "free"));
  } else checks.push("skip English answer (the clip could not be fetched)");

  // Live partials
  const partial = await page.evaluate(async () => {
    const hub = window.asrTest.hub, pcm = await window.cafe.pcm("/tests/cafe/7.wav");
    const out = {};
    out.whole = await hub.transcribePartial(pcm, { lang: "es", expected: ["Quisiera un café con leche, por favor."] });
    out.half = await hub.transcribePartial(pcm.subarray(0, Math.round(pcm.length * 0.55)), { lang: "es", expected: ["Quisiera un café con leche, por favor."] });
    // a partial in flight gives way to the final recognition that arrives after it
    const p = hub.transcribePartial(pcm, { lang: "es" });
    await new Promise((r) => setTimeout(r, 1500));
    const t0 = performance.now();
    const f = hub.transcribe(pcm, { lang: "es", expected: ["Quisiera un café con leche, por favor."] });
    out.raced = await p;
    out.racedAfter = Math.round(performance.now() - t0);
    out.final = await f;
    // and a second final straight after works on a clean state
    out.again = await hub.transcribe(pcm, { lang: "es" });
    return out;
  });
  console.log("partials:", JSON.stringify({ whole: partial.whole, half: partial.half, raced: partial.raced, racedAfter: partial.racedAfter, final: partial.final.text, again: partial.again.text }));
  check("partial of the whole line is the line", () => assert.equal(partial.whole.text, "Quisiera un café con leche, por favor."));
  check("partial of half the line is its start", () => assert.ok(words(partial.half.text).startsWith("quisiera"), partial.half.text));
  check("a partial overtaken by the final gives way at once", () => { assert.equal(partial.raced.superseded, true); assert.ok(partial.racedAfter < 2000, partial.racedAfter); });
  check("the final after a raced partial is whole", () => { assert.equal(partial.final.text, "Quisiera un café con leche, por favor."); assert.equal(partial.final.matched_kind, "expected"); });
  check("the next final is whole", () => assert.equal(words(partial.again.text), words("Quisiera un café con leche, por favor.")));

  // The bound, on the real model
  for (const [url, ls] of [["/tests/cafe/4.wav", ["Un café con leche.", "Un capuchino.", "Quisiera un café con leche, por favor.", "Disculpe, ¿tienen leche de avena?"]],
    ["/tests/cafe/9.wav", ["Para llevar.", "Para tomar aquí, por favor.", "Por favor.", "¿Cuánto es?"]]]) {
    const b = await page.evaluate(([u, l]) => window.cafe.bounds(u, l), [url, ls]);
    const worst = Math.max(...b.out.map((x) => Math.max(x.lp, x.bare ?? -Infinity) - x.ub));
    console.log(`bound on ${url} (heard "${b.free}"): ${b.out.length} forms, worst score - bound = ${worst.toExponential(2)}`);
    check(`bound holds on ${url}`, () => assert.ok(worst < 0.01, worst));
  }

  // What scoring costs
  const drill = { lang: "es", expected: ["Un capuchino.", "Un cappuccino.", "Me da un capuchino.", "Un capuchino, por favor."], confusables: ["Un café con leche."] };
  const conversation = { lang: "es", expected: CARDS.map((c) => c.es).slice(0, 30), confusables: ["Un café sin leche.", "Dos cafés.", "Té frío."] };
  for (const [name, url, o] of [["drill", "/tests/cafe/5.wav", drill], ["conversation turn", "/tests/cafe/7.wav", conversation], ["conversation turn, off-script answer", "/tests/cafe/11.wav", { ...conversation, expected: conversation.expected.filter((l) => l !== "Con tarjeta.") }]]) {
    const c = await page.evaluate(([u, x]) => window.cafe.cost(u, x), [url, o]);
    console.log(`${name}: ${o.expected.length} expected + ${o.confusables.length} confusables`);
    console.log("   every form:", JSON.stringify(c.full));
    console.log("   skipping  :", JSON.stringify(c.pruned));
    check(`${name}: same outcome when skipping`, () => {
      for (const k of ["text", "steered", "matched_kind", "gap", "best", "decoy", "guard"]) assert.deepEqual(c.pruned[k], c.full[k], k);
    });
  }

  const real = errors.filter((e) => !/Failed to load resource|net::ERR_|status of 403/.test(e));
  check("no script errors", () => assert.deepEqual(real, []));
} catch (e) {
  failed = true;
  console.error("FAIL:", e);
} finally {
  console.log(checks.join("\n"));
  await context?.close();
  server.kill();
}
console.log(failed ? "FAIL" : "PASS");
process.exit(failed ? 1 : 0);
