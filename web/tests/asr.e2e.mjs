// End-to-end check of the speech recogniser in Chromium: serves web/, opens tests/asr.html, lets the
// hub download and load Cohere Transcribe 2 Nano, and transcribes the bundled "Hola." line with and
// without expected lines.
//
//   node web/tests/asr.e2e.mjs [--asr=wasm|webgpu]
//
// Needs huggingface.co and cdn.jsdelivr.net. When they cannot be reached it still checks that the
// page loads, that the hub reaches the "downloading"/"error" state with no script errors, and that
// transcribe() then fails with a learner-readable APIError. Set ORT_DIR to a folder holding
// node_modules/onnxruntime-web@1.31.1 to serve onnxruntime-web locally when the CDN is closed.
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
const PORT = 8804;
const ORT_PREFIX = "https://cdn.jsdelivr.net/npm/onnxruntime-web@1.31.1/dist/";
const VOICE = join(WEB, "assets/voice/7e2559e2a349a94bcc84efeeca360b68476e6032.m4a"); // "Hola."
const asrArg = process.argv.find((a) => a.startsWith("--asr="))?.slice(6);

function reachable(url) {
  try {
    const head = execFileSync("curl", ["-sI", "--max-time", "15", url], { encoding: "utf8" });
    return /^HTTP\/\S+ [23]\d\d/m.test(head) && !/agent proxy/i.test(head.split("\n")[0]);
  } catch { return false; }
}

function ortDir() {
  for (const base of [process.env.ORT_DIR, process.cwd()].filter(Boolean)) {
    const dir = join(base, "node_modules", "onnxruntime-web");
    if (existsSync(join(dir, "dist", "ort.webgpu.min.mjs"))) return dir;
  }
  return null;
}

async function waitForServer() {
  for (let i = 0; i < 50; i++) {
    try { if ((await fetch(`http://127.0.0.1:${PORT}/tests/asr.html`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("dev server did not start");
}

const scratch = mkdtempSync(join(tmpdir(), "asr-e2e-"));
const clipPath = join(scratch, "clip.wav");
execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-i", VOICE, "-ar", "16000", "-ac", "1", clipPath]);

const online = { hf: reachable("https://huggingface.co"), cdn: reachable(ORT_PREFIX + "ort.webgpu.min.mjs") };
console.log("network:", online);

const server = spawn("python3", [join(WEB, "serve.py"), String(PORT)], { stdio: "ignore" });
let browser;
let failed = false;
try {
  await waitForServer();
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy;
  browser = await chromium.launch(proxy ? { proxy: { server: proxy, bypass: "localhost,127.0.0.1" } } : {});
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push("pageerror: " + e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push("console: " + m.text()); });
  page.on("console", (m) => { if (m.text().startsWith("[asr]")) console.log("  " + m.text()); });

  await page.route("**/tests/clip.wav", (r) => r.fulfill({ body: readFileSync(clipPath), contentType: "audio/wav" }));
  if (!online.cdn) {
    const dir = ortDir();
    if (dir) {
      console.log("onnxruntime-web from", dir);
      await page.route(ORT_PREFIX + "**", (r) => {
        const file = join(dir, "dist", new URL(r.request().url()).pathname.split("/dist/")[1]);
        if (!existsSync(file)) return r.fulfill({ status: 404, body: "not found" });
        const type = file.endsWith(".wasm") ? "application/wasm" : "text/javascript";
        return r.fulfill({ body: readFileSync(file), contentType: type });
      });
    } else console.log("onnxruntime-web: CDN closed and no local copy (set ORT_DIR)");
  }

  await page.goto(`http://127.0.0.1:${PORT}/tests/asr.html${asrArg ? "?asr=" + asrArg : ""}`);
  await page.waitForFunction(() => window.asrTest);

  if (online.hf && online.cdn) {
    console.log("downloading and loading the model (this can take minutes the first time)…");
    const t0 = Date.now();
    const out = await page.evaluate(() => window.asrTest.run("/tests/clip.wav"), undefined, { timeout: 0 });
    console.log(`done in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    console.log(JSON.stringify(out, null, 2));
    const words = (t) => t.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    assert.equal(words(out.free.text), "hola");
    assert.equal(out.free.matched_kind, "free");
    assert.equal(out.free.engine, "cohere");
    assert.equal(out.steered.text, "Hola.");
    assert.equal(out.steered.matched_kind, "expected");
    assert.equal(out.variant.text, "Hola.");
    assert.notEqual(out.other.text, "Gracias.");
    assert.equal(out.other.steered, false);
    assert.equal(out.partial.text, "Hola.");
    assert.equal(out.partial.steered, true);
    assert.equal(out.racedFinal.text, "Hola.");
    assert.ok(typeof out.free.onset_ms === "number");
    assert.equal(out.status.status, "ready");
    assert.ok(["webgpu", "wasm"].includes(out.status.backend));
    const phases = await page.evaluate(() => window.asrTest.phases);
    console.log("phases:", phases.join(" → "));
    assert.equal(phases.at(-1), "ready");
  } else {
    console.log("huggingface.co or the CDN is closed: recognition itself is NOT run; checking the failure path");
    await page.waitForFunction(() => ["downloading", "error"].includes(window.asrTest.activity().phase), undefined, { timeout: 120000 });
    await page.waitForFunction(() => window.asrTest.activity().phase === "error", undefined, { timeout: 120000 });
    const activity = await page.evaluate(() => window.asrTest.activity());
    const status = await page.evaluate(() => window.asrTest.hub.status());
    const phases = await page.evaluate(() => window.asrTest.phases);
    console.log("activity:", activity);
    console.log("status:", status);
    console.log("phases:", phases.join(" → "));
    assert.equal(activity.label, "Cohere Transcribe 2 Nano");
    assert.equal(status.status, "error");
    const err = await page.evaluate(() => window.asrTest.run("/tests/clip.wav").then(() => null, (e) => ({ name: e.name, message: e.message })));
    console.log("transcribe:", err);
    assert.equal(err?.name, "APIError");
    assert.match(err.message, /^The speech model could not load: /);
    await page.screenshot({ path: join(scratch, "asr-harness.png") });
    console.log("screenshot:", join(scratch, "asr-harness.png"));
  }
  // Failed downloads log a console error of their own (the blocked request); anything else is a fault
  const real = errors.filter((e) => !/Failed to load resource|net::ERR_|status of 403/.test(e));
  if (real.length) console.log("script errors:\n  " + real.join("\n  "));
  assert.deepEqual(real, []);
  console.log("PASS");
} catch (e) {
  failed = true;
  console.error("FAIL:", e);
} finally {
  await browser?.close();
  server.kill();
}
process.exit(failed ? 1 : 0);
