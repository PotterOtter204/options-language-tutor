// The voice and the mouth together, in Chromium: tests/stage.html says a real line through the real
// Speaker with the character's lips (Stage.lips), and the runner watches the stage page's calls and its
// picture while the line plays.
//
//   node web/tests/audio.stage.run.mjs      (starts web/serve.py on 8829; needs ffmpeg and Playwright)
//
// js/API.js is served by a stand-in whose voice() answers with the line as WAV (this Chromium cannot
// decode AAC). The plate is screenshotted every few frames; the picture changes much more while the
// voice sounds than while the character is at rest.

import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8829, BASE = `http://localhost:${PORT}`;
const TEXT = "Quisiera un café con leche, por favor.";
const VOICE = join(web, "assets/voice/be86ef82e31de4357eb276937bb68141181439d7.m4a"); // TEXT, Aoede
const tmp = mkdtempSync(join(tmpdir(), "habla-stage-voice-"));
execFileSync("ffmpeg", ["-v", "error", "-y", "-i", VOICE, "-ac", "1", "-ar", "24000", join(tmp, "line.wav")]);
const LINE = readFileSync(join(tmp, "line.wav"));

const STAND_IN = `
import { APIError } from "./errors.js";
export const API = {
  async voice(text, voice) {
    if (text.startsWith("missing")) throw new APIError("No recorded voice for this line.");
    return (await fetch("/__line.wav")).arrayBuffer();
  },
};`;

/** Grey pixels of the region { x, y, w, h } of a JPEG, through ffmpeg. */
function grey(jpeg, r) {
  const f = join(tmp, "f.jpg");
  writeFileSync(f, jpeg);
  return execFileSync("ffmpeg", ["-v", "error", "-i", f, "-vf", `crop=${r.w}:${r.h}:${r.x}:${r.y}`, "-f", "rawvideo", "-pix_fmt", "gray", "-"]);
}

const server = spawn("python3", [join(web, "serve.py"), String(PORT)], { stdio: "ignore" });
const results = [];
const check = (name, fn) => { try { fn(); results.push(`ok   ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); process.exitCode = 1; } };
let browser;
try {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + "/tests/stage.html"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--autoplay-policy=no-user-gesture-required"] });
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route("**/js/API.js", (r) => r.fulfill({ body: STAND_IN, contentType: "text/javascript" }));
  await page.route("**/__line.wav", (r) => r.fulfill({ body: LINE, contentType: "audio/wav" }));
  await page.goto(BASE + "/tests/stage.html?stage=sculpt");
  await page.waitForFunction(() => window.stage?.ready, undefined, { timeout: 60000 });
  await page.click("text=sound");
  await page.waitForTimeout(1500);

  // Log every call the stage page gets, on its own clock
  await page.evaluate(() => {
    const win = window.stage.quiet.frame.contentWindow, H = win.Habla;
    window.calls = [];
    for (const m of ["prepareSpeech", "startSpeech", "speechAt", "stopSpeech", "setState"]) {
      const f = H[m];
      H[m] = function (...a) {
        const r = f.apply(this, a);
        window.calls.push({ m, a: JSON.parse(JSON.stringify(a)), r, page: win.performance.now() / 1000, host: performance.now() / 1000 });
        return r;
      };
    }
  });

  const slot = await page.$("#slot");
  const box = await slot.boundingBox();
  // The mouth, on the plate as it is laid out at 390 × 420
  const MOUTH = { x: Math.round(box.x + 160), y: Math.round(box.y + 190), w: 72, h: 44 };
  // Frames as the page draws them, with their times
  const cdp = await page.context().newCDPSession(page);
  const frames = [];
  let recording = false;
  cdp.on("Page.screencastFrame", async (f) => {
    cdp.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
    if (recording) frames.push({ wall: f.metadata.timestamp, jpeg: Buffer.from(f.data, "base64") });
  });
  await cdp.send("Page.startScreencast", { format: "jpeg", quality: 90, everyNthFrame: 1 });
  const wallMinusHost = await page.evaluate(() => Date.now() / 1000 - performance.now() / 1000);
  async function watch(rate, label) {
    await page.evaluate(() => { window.calls.length = 0; window.done = null; });
    await page.evaluate(([t, r]) => { window.done = window.realLine(t, r); }, [TEXT, rate]);
    frames.length = 0;
    recording = true;
    const said = await page.evaluate(() => window.done);
    await page.waitForTimeout(1500);
    recording = false;
    // How dark the mouth is (an open mouth shows its inside), frame by frame
    const shots = frames.map((f) => {
      const px = grey(f.jpeg, MOUTH);
      let dark = 0;
      for (const v of px) if (v < 110) dark++;
      return { t: f.wall - wallMinusHost, dark: dark / px.length };
    });
    const calls = await page.evaluate(() => window.calls);
    const runs = await page.evaluate(async () => {
      const { Speaker, AudioSession } = await import("../js/Audio.js");
      const b = await AudioSession.output().decodeAudioData(await (await fetch("/__line.wav")).arrayBuffer());
      return Speaker.voicedRuns(b);
    });
    const prep = calls.find((c) => c.m === "prepareSpeech"), start = calls.find((c) => c.m === "startSpeech");
    // Host time at which the first sound is heard
    const heard = start ? start.a[1] - (start.page - start.host) : NaN;
    const onset = runs[0].from;
    const voiced = (t) => runs.some((r) => t >= heard + (r.from - onset) / rate + 0.12 && t <= heard + (r.to - onset) / rate - 0.05);
    const quiet = (t) => t < heard - 0.25 || t > heard + (runs.at(-1).to - onset) / rate + 0.6;
    const diffs = [];
    for (let i = 1; i < shots.length; i++) diffs.push({ t: (shots[i].t + shots[i - 1].t) / 2, d: 100 * Math.abs(shots[i].dark - shots[i - 1].dark), dark: shots[i].dark });
    const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN);
    const talking = mean(diffs.filter((x) => voiced(x.t)).map((x) => x.d));
    const resting = mean(diffs.filter((x) => quiet(x.t)).map((x) => x.d));
    console.log(`\n${label}: line said in ${(said.t1 - said.t0).toFixed(2)} s, ${shots.length} pictures`);
    console.log("  calls:", calls.map((c) => `${c.m}(${c.a.map((x) => (typeof x === "string" ? JSON.stringify(x.slice(0, 12)) : JSON.stringify(x))).join(",")})@${c.page.toFixed(3)}${c.r !== undefined ? "=" + JSON.stringify(c.r) : ""}`).join("  "));
    console.log("  runs (s):", runs.map((r) => `${r.from.toFixed(2)}–${r.to.toFixed(2)}`).join(" "), " first sound heard at host", heard.toFixed(3));
    console.log("  mouth change per frame (% of its pixels): while the voice sounds", talking.toFixed(3), " at rest", resting.toFixed(3));
    console.log("  timeline (s from the first sound, * voice, _ rest: % dark):", diffs.map((x) => `${(x.t - heard).toFixed(2)}${voiced(x.t) ? "*" : quiet(x.t) ? "_" : " "}${(100 * x.dark).toFixed(0)}`).join(" "));
    return { said, calls, prep, start, runs, heard, talking, resting, onset };
  }

  const one = await watch(1, "rate 1");
  check("prepare, then start the same cue", () => {
    assert.ok(one.prep && one.start);
    assert.equal(one.start.a[0], one.prep.a[0]);
    assert.equal(typeof one.prep.r, "number");
    assert.equal(one.start.r, true, "the page held the cue");
  });
  check("the page gets the runs as [[from, to]] from the first sound", () => {
    const runs = one.prep.a[3];
    assert.ok(Array.isArray(runs) && runs.length >= 1, JSON.stringify(runs));
    assert.ok(runs.every((r) => Array.isArray(r) && r.length === 2));
    assert.equal(runs[0][0], 0);
    assert.ok(Math.abs(one.prep.a[2] - runs.at(-1)[1]) < 1e-9);
  });
  check("start is a moment ahead, on the page's clock", () => {
    const ahead = one.start.a[1] - one.start.page;
    assert.ok(ahead > 0.05 && ahead < 0.25 + one.onset, ahead);
  });
  check("the line ends when the recording does", () => {
    const end = one.heard - one.onset + (LINE.length - 44) / 2 / 24000;
    assert.ok(Math.abs(one.said.t1 - end) < 0.3, `${one.said.t1} vs ${end}`);
  });
  check("the mouth moves with the voice, and rests after it", () => assert.ok(one.talking > 1.5 * one.resting, `${one.talking} vs ${one.resting}`));

  const slow = await watch(0.8, "rate 0.8");
  check("rate 0.8: runs and length are stretched", () => {
    assert.ok(Math.abs(slow.prep.a[2] - one.prep.a[2] / 0.8) < 1e-6);
    assert.ok(Math.abs(slow.prep.a[3].at(-1)[1] - one.prep.a[3].at(-1)[1] / 0.8) < 1e-6);
    assert.equal(slow.start?.r, true);
  });
  check("rate 0.8: the mouth moves with the voice", () => assert.ok(slow.talking > 1.5 * slow.resting, `${slow.talking} vs ${slow.resting}`));

  // Stopped mid-line: the mouth is stopped with it
  const stopped = await page.evaluate(async (t) => {
    window.calls.length = 0;
    const p = window.realLine(t, 1);
    await new Promise((r) => setTimeout(r, 900));
    window.speaker.stop();
    const t0 = performance.now();
    await p;
    return { took: performance.now() - t0, calls: window.calls.map((c) => c.m) };
  }, TEXT);
  console.log("\nstopped:", stopped);
  check("stop() ends the line at once and stops the mouth", () => { assert.ok(stopped.took < 50, stopped.took); assert.ok(stopped.calls.includes("stopSpeech")); });

  // No recording, no synthesiser voice: the silent wait still moves the mouth
  const silent = await page.evaluate(async () => {
    window.calls.length = 0;
    const t0 = performance.now() / 1000;
    await window.realLine("missing line, about two seconds", 1);
    return { took: performance.now() / 1000 - t0, calls: window.calls.map((c) => ({ m: c.m, a: c.a })) };
  });
  console.log("silent:", JSON.stringify(silent));
  check("fallback line: prepare (no runs), then start", () => {
    assert.deepEqual(silent.calls.slice(0, 2).map((c) => c.m), ["prepareSpeech", "startSpeech"]);
    assert.deepEqual(silent.calls[0].a[3], []);
  });

  await page.screenshot({ path: join(tmp, "stage.png") });
  console.log("\nscreenshot:", join(tmp, "stage.png"));
  check("no page errors", () => assert.deepEqual(errors, []));
} finally {
  await browser?.close();
  server.kill();
  console.log(results.join("\n"));
}
