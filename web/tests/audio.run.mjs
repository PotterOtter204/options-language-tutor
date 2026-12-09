// Checks js/Audio.js in Chromium with a fake microphone that plays a bundled voice line.
//
//   node web/tests/audio.run.mjs        (starts web/serve.py on 8805; needs ffmpeg and Playwright)
//
// The microphone file is 1.5 s of silence, the line (~2.1 s of voice), 3 s of silence, looped by
// Chromium. API.voice is replaced by a stand-in that serves the line as WAV (this Chromium cannot
// decode AAC); ambience files are served as WAV the same way.

import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const web = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8805, BASE = `http://localhost:${PORT}`;
const VOICE = join(web, "assets/voice/011cf88cc4929f83433cbf33b8fa7d8436aeb06a.m4a");
const tmp = mkdtempSync(join(tmpdir(), "habla-audio-"));
const ff = (...a) => execFileSync("ffmpeg", ["-v", "error", "-y", ...a]);
ff("-i", VOICE, "-ac", "1", "-ar", "24000", join(tmp, "line.wav"));
ff("-f", "lavfi", "-t", "1.5", "-i", "anullsrc=r=48000:cl=mono", "-i", VOICE, "-f", "lavfi", "-t", "3", "-i", "anullsrc=r=48000:cl=mono",
  "-filter_complex", "[1:a]aresample=48000,aformat=channel_layouts=mono,volume=2[v];[0:a][v][2:a]concat=n=3:v=0:a=1", "-ar", "48000", "-ac", "1", join(tmp, "mic.wav"));
ff("-f", "lavfi", "-t", "4", "-i", "anoisesrc=r=44100:a=0.2", "-ac", "1", join(tmp, "room.wav"));
const LINE = readFileSync(join(tmp, "line.wav"));
const ROOM = readFileSync(join(tmp, "room.wav"));
const LINE_S = (LINE.length - 44) / 2 / 24000;

const STAND_IN = `
import { APIError } from "./errors.js";
export const API = {
  async voice(text, voice) {
    window.__voiceCalls = (window.__voiceCalls || 0) + 1;
    if (text.startsWith("missing")) throw new APIError("No recorded voice for this line.");
    const r = await fetch(text.startsWith("bad") ? "/__bad" : "/__line.wav");
    return r.arrayBuffer();
  },
};`;

const server = spawn("python3", [join(web, "serve.py"), String(PORT)], { stdio: "ignore" });
const results = [];
const check = (name, fn) => { try { fn(); results.push(`ok   ${name}`); } catch (e) { results.push(`FAIL ${name}: ${e.message}`); process.exitCode = 1; } };

try {
  for (let i = 0; i < 50; i++) { try { await fetch(BASE + "/tests/audio.html"); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const browser = await chromium.launch({
    args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream", `--use-file-for-fake-audio-capture=${join(tmp, "mic.wav")}`],
  });
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.log("pageerror:", e.message));
  await page.route("**/js/API.js", (r) => r.fulfill({ body: STAND_IN, contentType: "text/javascript" }));
  await page.route("**/__line.wav", (r) => r.fulfill({ body: LINE, contentType: "audio/wav" }));
  await page.route("**/__bad", (r) => r.fulfill({ body: Buffer.from("not audio at all, just some bytes ".repeat(40)), contentType: "audio/mp4" }));
  await page.route("**/assets/ambience/ambience-cafe.m4a", (r) => r.fulfill({ body: ROOM, contentType: "audio/wav" }));
  await page.route("**/assets/ambience/ambience-nowhere.m4a", (r) => r.fulfill({ status: 404, body: "no" }));
  await page.goto(BASE + "/tests/audio.html");
  await page.waitForFunction(() => window.ready);

  // ── Recorder ──────────────────────────────────────────────────────────────────────────────
  const rec = await page.evaluate(async () => {
    const r = new A.Recorder();
    const t = () => performance.now() / 1000;
    const wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const out = { before: { active: r.isActive, voiceAt: r.voiceAt, epoch: r.epoch } };
    await r.start();
    out.afterStart = { active: r.isActive, epoch: r.epoch, tracks: window.__liveTracks() };
    // Wait for the line to go by once, then re-arm just after it ends: the next one comes ~4.4 s later
    let peak = 0;
    while (!(r.voiceAt > 0 && t() - r.voiceAt > 0.15)) { peak = Math.max(peak, r.level); await wait(10); }
    out.peakLevel = peak;
    r.rearm();
    const armed = t();
    out.rearmed = { epoch: r.epoch, voiceAt: r.voiceAt };
    await wait(1000);
    out.silentSnapshot = await r.snapshot();
    out.quietLevel = r.level;
    // When the level first rises
    let loudAt = 0;
    while (!loudAt) { if (r.level > 0.025) loudAt = t(); await wait(5); }
    out.loudMs = (loudAt - armed) * 1000;
    await wait(1200);
    const snap = await r.snapshot();
    out.snapshot = { length: snap?.length, isF32: snap instanceof Float32Array };
    await wait(1200);
    out.voiceAtFromArm = r.voiceAt - armed;
    out.voiceAtToNow = t() - r.voiceAt;
    // Paused: nothing is taken in, and the paused time does not count
    r.pause();
    out.paused = { isPaused: r.isPaused, level: r.level };
    await wait(500);
    r.resume();
    out.resumed = r.isPaused;
    await wait(300);
    const s = await r.stop();
    out.stopped = { seconds: s.seconds, onsetMs: s.onsetMs, wav: s.wav?.length, isF32: s.wav instanceof Float32Array, active: r.isActive,
      max: s.wav ? Math.max(...s.wav.map(Math.abs)) : 0, elapsed: t() - armed };
    out.afterStop = { tracks: window.__liveTracks(), snapshot: await r.snapshot(), again: await r.stop() };
    // A second take keeps the same microphone open
    await r.start();
    out.second = { streams: window.__streams(), tracks: window.__liveTracks(), epoch: r.epoch };
    await wait(300);
    r.cancel();
    out.cancelled = { active: r.isActive, stop: await r.stop() };
    r.release();
    await wait(300);
    out.released = { tracks: window.__liveTracks(), level: r.level };
    // Errors come out as APIError with a learner-readable message
    const errs = {};
    for (const name of ["NotAllowedError", "NotFoundError", "NotReadableError"]) {
      window.__failMic = name;
      const r2 = new A.Recorder();
      try { await r2.start(); errs[name] = "no error"; } catch (e) { errs[name] = `${e.name}: ${e.message}`; }
    }
    window.__failMic = null;
    out.errors = errs;
    out.tracksAtEnd = window.__liveTracks();
    return out;
  });
  console.log(JSON.stringify(rec, null, 1));
  check("recorder idle before start", () => assert.deepEqual(rec.before, { active: false, voiceAt: 0, epoch: 0 }));
  check("start opens the microphone", () => { assert.equal(rec.afterStart.active, true); assert.equal(rec.afterStart.epoch, 1); assert.ok(rec.afterStart.tracks >= 1); });
  check("level rises with speech", () => assert.ok(rec.peakLevel > 0.05, rec.peakLevel));
  check("rearm bumps epoch, clears voiceAt", () => assert.deepEqual(rec.rearmed, { epoch: 2, voiceAt: 0 }));
  check("silence snapshot is null", () => assert.equal(rec.silentSnapshot, null));
  check("quiet level", () => assert.ok(rec.quietLevel < 0.01, rec.quietLevel));
  // The line comes back ~4.37 s after it ended (+0.15 s of the wait loop)
  check("speech returns where expected", () => assert.ok(rec.loudMs > 3800 && rec.loudMs < 5000, rec.loudMs));
  check("snapshot is 16 kHz Float32", () => { assert.ok(rec.snapshot.isF32); assert.ok(rec.snapshot.length > 16000 * 1.0 && rec.snapshot.length < 16000 * 1.8, rec.snapshot.length); });
  check("onset near where speech starts", () => assert.ok(Math.abs(rec.stopped.onsetMs - (rec.loudMs - 90)) < 150, `${rec.stopped.onsetMs} vs ${rec.loudMs}`));
  check("voiceAt near the end of the line", () => { assert.ok(Math.abs(rec.voiceAtFromArm * 1000 - (rec.loudMs + 2050)) < 350, rec.voiceAtFromArm); });
  check("pause/resume", () => { assert.deepEqual(rec.paused, { isPaused: true, level: 0 }); assert.equal(rec.resumed, false); });
  check("stop: seconds excludes the pause", () => assert.ok(Math.abs(rec.stopped.seconds - (rec.stopped.elapsed - 0.5)) < 0.25, `${rec.stopped.seconds} vs ${rec.stopped.elapsed}`));
  // Trimmed: the line's voice (~2.05 s) with 0.25 s either side
  check("stop: trimmed 16 kHz line", () => { assert.ok(rec.stopped.isF32); assert.ok(Math.abs(rec.stopped.wav / 16000 - 2.55) < 0.3, rec.stopped.wav / 16000); assert.ok(rec.stopped.max <= 1); });
  check("stop ends the take, keeps the microphone", () => { assert.equal(rec.stopped.active, false); assert.ok(rec.afterStop.tracks >= 1); assert.equal(rec.afterStop.snapshot, null); assert.deepEqual(rec.afterStop.again, { wav: null, onsetMs: null, seconds: 0 }); });
  check("second take reuses the stream", () => { assert.equal(rec.second.streams, 1); assert.equal(rec.second.epoch, 3); });
  check("cancel", () => { assert.equal(rec.cancelled.active, false); assert.equal(rec.cancelled.stop.wav, null); });
  check("release lets go of the microphone", () => { assert.equal(rec.released.tracks, 0); assert.equal(rec.released.level, 0); });
  check("errors are APIError", () => {
    assert.equal(rec.errors.NotAllowedError, "APIError: Habla needs the microphone. Allow it for this page, then try again.");
    assert.equal(rec.errors.NotFoundError, "APIError: No microphone was found.");
    assert.match(rec.errors.NotReadableError, /^APIError: /);
  });
  check("no microphone left open", () => assert.equal(rec.tracksAtEnd, 0));

  // Paused speech is not recorded: pause through a whole line, then stop
  const paused = await page.evaluate(async () => {
    const r = new A.Recorder();
    const t = () => performance.now() / 1000, wait = (ms) => new Promise((res) => setTimeout(res, ms));
    await r.start();
    while (!(r.voiceAt > 0 && t() - r.voiceAt > 0.15)) await wait(10);
    r.rearm();
    r.pause();
    await wait(6800);  // a whole loop goes by, line included
    r.resume();
    await wait(200);
    const snap = await r.snapshot();
    const s = await r.stop();
    r.release();
    return { snap, seconds: s.seconds, wav: s.wav, onsetMs: s.onsetMs, voiceAt: r.voiceAt };
  });
  check("paused speech is not taken in", () => { assert.equal(paused.snap, null); assert.equal(paused.wav, null); assert.equal(paused.onsetMs, null); assert.equal(paused.voiceAt, 0); assert.ok(paused.seconds < 0.5, paused.seconds); });

  // ── Speaker ───────────────────────────────────────────────────────────────────────────────
  await page.click("#go");
  const sp = await page.evaluate(async (LINE_S) => {
    const t = () => performance.now() / 1000, wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const s = new A.Speaker();
    const out = { ctx: A.AudioSession.output().state };
    // Normal speed, with lips
    let f = follower();
    let t0 = t();
    await s.speak("hola, ¿qué tal?", 1, f);
    out.normal = { took: t() - t0, log: f.log, t0 };
    // Cached second time
    const calls = window.__voiceCalls;
    t0 = t();
    await s.speak("hola, ¿qué tal?", 1, null);
    out.cached = { took: t() - t0, calls: window.__voiceCalls - calls };
    // Slower, with lips: the media element, pitch kept
    f = follower();
    t0 = t();
    await s.speak("hola, ¿qué tal?", 0.8, f);
    out.slow = { took: t() - t0, log: f.log, t0, preservesPitch: A.AudioSession.media().preservesPitch, rate: A.AudioSession.media().playbackRate };
    // Lips not ready: the voice goes on alone
    f = follower(false);
    t0 = t();
    await s.speak("hola, ¿qué tal?", 1, f);
    out.notReady = { took: t() - t0, log: f.log.map((x) => x.call) };
    // Stopped mid-line
    f = follower();
    t0 = t();
    const p = s.speak("hola, ¿qué tal?", 1, f);
    await wait(700);
    s.stop();
    await p;
    out.stopped = { took: t() - t0, log: f.log.map((x) => x.call) };
    // A newer line ends the current one
    f = follower();
    t0 = t();
    const first = s.speak("hola, ¿qué tal?", 1, f).then(() => t() - t0);
    await wait(600);
    const second = s.speak("hola, ¿qué tal?", 1, null).then(() => t() - t0);
    out.newer = { first: await first, second: await second, log: f.log.map((x) => x.call) };
    // Undecodable bytes and no recording: the system voice, or a silent wait as long as the line
    out.voices = speechSynthesis.getVoices().length;
    f = follower();
    t0 = t();
    await s.speak("bad line, twenty chars", 1, f);
    out.bad = { took: t() - t0, log: f.log };
    t0 = t();
    await s.speak("missing", 1, null);
    out.missing = { took: t() - t0 };
    // Empty text: nothing
    t0 = t();
    await s.speak("", 1, null);
    out.empty = t() - t0;
    out.runs = A.Speaker.voicedRuns(await A.AudioSession.output().decodeAudioData(await (await fetch("/__line.wav")).arrayBuffer()));
    return out;
  }, LINE_S);
  console.log(JSON.stringify(sp, (k, v) => (typeof v === "number" ? Math.round(v * 1000) / 1000 : v), 1));
  check("output context runs after the tap", () => assert.equal(sp.ctx, "running"));
  check("speak resolves after the line (+lead)", () => assert.ok(Math.abs(sp.normal.took - LINE_S - 0.1) < 0.25, sp.normal.took));
  check("follower: prepare then start", () => assert.deepEqual(sp.normal.log.map((x) => x.call), ["prepare", "start"]));
  check("prepare: seconds and runs from the first sound", () => {
    const [p] = sp.normal.log;
    assert.ok(p.seconds > 1.5 && p.seconds < LINE_S, p.seconds);
    assert.equal(p.runs[0].from, 0);
    assert.ok(Math.abs(p.runs.at(-1).to - p.seconds) < 1e-9);
    assert.ok(Math.abs(sp.runs.at(-1).to - sp.runs[0].from - p.seconds) < 1e-9);
  });
  check("start: lead + onset after prepare", () => {
    const [p, s] = sp.normal.log;
    assert.ok(Math.abs(s.at - (s.t + 0.1 + sp.runs[0].from)) < 0.06, `${s.at - s.t}`);
  });
  check("cached line is not fetched again, resolves without lead", () => { assert.equal(sp.cached.calls, 0); assert.ok(Math.abs(sp.cached.took - LINE_S) < 0.2, sp.cached.took); });
  check("rate 0.8 takes duration / rate", () => assert.ok(Math.abs(sp.slow.took - LINE_S / 0.8) < 0.3, sp.slow.took));
  check("rate 0.8 keeps the pitch", () => { assert.equal(sp.slow.preservesPitch, true); assert.equal(sp.slow.rate, 0.8); });
  check("rate 0.8 follower is scaled", () => {
    const [p, s] = sp.slow.log;
    assert.ok(Math.abs(p.seconds - sp.normal.log[0].seconds / 0.8) < 1e-9);
    assert.equal(s.call, "start");
    assert.ok(Math.abs(s.at - s.t - sp.runs[0].from / 0.8) < 0.08, `${s.at - s.t}`);
  });
  check("lips not ready: voice alone", () => { assert.deepEqual(sp.notReady.log, ["prepare"]); assert.ok(Math.abs(sp.notReady.took - LINE_S) < 0.2); });
  check("stop() mid-line", () => { assert.ok(sp.stopped.took < 0.85, sp.stopped.took); assert.deepEqual(sp.stopped.log, ["prepare", "start", "cancel"]); });
  check("newer speak ends the current line", () => { assert.ok(sp.newer.first < 0.75, sp.newer.first); assert.ok(Math.abs(sp.newer.second - 0.6 - LINE_S) < 0.25, sp.newer.second); assert.deepEqual(sp.newer.log, ["prepare", "start", "cancel"]); });
  // 22 characters × 0.075 s = 1.65 s, with the synthesiser or without one
  check("undecodable → fallback with the line's length", () => {
    assert.ok(sp.bad.took > 1.5 && sp.bad.took < (sp.voices ? 6 : 2.4), sp.bad.took);
    assert.equal(sp.bad.log[0].call, "prepare");
    assert.ok(Math.abs(sp.bad.log[0].seconds - 1.65) < 1e-9);
    assert.deepEqual(sp.bad.log[0].runs, []);
    assert.equal(sp.bad.log[1].call, "start");
  });
  check("no recording → fallback, at least 1 s", () => assert.ok(sp.missing.took > 0.95 && sp.missing.took < (sp.voices ? 6 : 1.7), sp.missing.took));
  check("empty text returns at once", () => assert.ok(sp.empty < 0.05));

  // ── Ambience ──────────────────────────────────────────────────────────────────────────────
  const amb = await page.evaluate(async () => {
    const t = () => performance.now() / 1000, wait = (ms) => new Promise((res) => setTimeout(res, ms));
    const a = new A.Ambience();
    const out = {};
    window.__ramps = [];
    a.start("cafe", 0.4);
    await wait(500);
    out.playing = a.isPlaying;
    out.upRamp = window.__ramps.at(-1);
    out.upNow = A.AudioSession.output().currentTime;
    window.__ramps = [];
    let t0 = t();
    await a.stop();
    out.stop = { took: t() - t0, playing: a.isPlaying, ramp: window.__ramps.at(-1) };
    a.start("cafe", 0.3, 0.2);
    await wait(100);
    out.again = a.isPlaying;
    // start during a fade-out cancels it, and the stop() waiting returns
    const st = a.stop(1).then(() => t() - t0);
    t0 = t();
    await wait(100);
    a.start("cafe", 0.3);
    out.cancelledFade = { stopReturned: await st, playing: a.isPlaying };
    await wait(1300);
    out.stillPlaying = a.isPlaying;
    a.stopNow();
    out.stopNow = a.isPlaying;
    a.start("cafe", 0);
    out.zero = a.isPlaying;
    a.start("nowhere", 0.5);
    await wait(300);
    out.nowhere = a.isPlaying;
    t0 = t();
    await a.stop();
    out.nowhereStop = t() - t0;
    a.start("cafe", 0.5);
    await wait(300);
    out.backToCafe = a.isPlaying;
    a.stopNow();
    return out;
  });
  console.log(JSON.stringify(amb, null, 1));
  check("ambience plays, fading up to the volume", () => { assert.equal(amb.playing, true); assert.ok(Math.abs(amb.upRamp.v - 0.4) < 1e-6); });
  check("ambience stop fades and waits", () => { assert.ok(Math.abs(amb.stop.took - 0.35) < 0.1, amb.stop.took); assert.equal(amb.stop.playing, false); assert.equal(amb.stop.ramp.v, 0); });
  check("start again", () => assert.equal(amb.again, true));
  check("start cancels a fade-out", () => { assert.ok(amb.cancelledFade.stopReturned < 0.3); assert.equal(amb.cancelledFade.playing, true); assert.equal(amb.stillPlaying, true); });
  check("stopNow / zero volume", () => { assert.equal(amb.stopNow, false); assert.equal(amb.zero, false); });
  check("missing scene is silently quiet", () => { assert.equal(amb.nowhere, false); assert.ok(amb.nowhereStop < 0.05); assert.equal(amb.backToCafe, true); });

  await browser.close();
} finally {
  server.kill();
  console.log(results.join("\n"));
}
