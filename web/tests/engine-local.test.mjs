// The engine against the real on-device backend (API.js → LocalAPI over the bundled scenes, an
// in-memory store), with stand-ins for the recogniser, the cloud, the audio and the stage:
//   node --test web/tests/engine-local.test.mjs
// Turns are answered by the ?auto hook, right mostly and wrong every third drill; invitations are
// taken except those that need the cloud. Waits run twenty times faster than on the page.

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";
import { fileURLToPath } from "node:url";

register("./engine-hooks.mjs", import.meta.url, { data: { real: ["/web/js/API.js"] } });

const realSetTimeout = globalThis.setTimeout;
const SCALE = 0.05;
globalThis.setTimeout = (fn, ms = 0, ...rest) => realSetTimeout(fn, ms * SCALE, ...rest);

const { engine, debug } = await import("../js/Engine.js");
const { calls, ASRHub } = await import("./engine-fakes.mjs");
const { Backend } = await import("../js/device/Backend.js");
const { LocalAPI } = await import("../js/local/LocalAPI.js");
const { SceneLibrary } = await import("../js/local/Scene.js");
const { LocalStore } = await import("../js/local/Store.js");
const { memoryFiles } = await import("../js/local/Files.js");
const { VoiceBank } = await import("../js/local/VoiceBank.js");
const { SessionLog } = await import("../js/local/SessionLog.js");
const { LocalAPIError } = await import("../js/errors.js");
const { raw } = await import("../js/reactive.js");

const nap = (ms) => new Promise((r) => realSetTimeout(r, ms));

const cloudCalls = [];
const cloud = {
  async post(path, body) {
    cloudCalls.push([path, body]);
    if (path === "/v1/grade") return { verdict: "red", reason: "meaning", failed: [] };
    throw new LocalAPIError(503, "The cloud is not reachable in this test.");
  },
};

test("a session against the local backend", async () => {
  const files = memoryFiles();
  const content = fileURLToPath(new URL("../assets/content/", import.meta.url));
  const scenes = await SceneLibrary.load(content);
  const store = await LocalStore.open(null);
  const api = new LocalAPI({ hub: ASRHub.shared, cloud, store, files, scenes, voices: new VoiceBank("assets/voice/") });
  api.sessionLog = new SessionLog(files, "sessions/");
  Backend.shared = api;

  await engine.boot();
  assert.equal(engine.connectionError, null, engine.connectionError ?? "");
  assert.ok(engine.scenes.length > 0);
  const log = [];
  const say = (s) => { log.push(s); };
  say(`scenes: ${engine.scenes.map((s) => `${s.key} (${s.lessons.length} lessons)`).join(", ")}; test kinds: ${engine.testKinds.length}`);

  debug.auto = "right";
  engine.enter("cafe");
  let drills = 0;
  let last = "";
  let failed = null;
  const stamps = { right: 0, almost: 0, missed: 0 };
  const end = Date.now() + 90000;
  let entries = 0;
  while (Date.now() < end && entries < 90) {
    const c = raw(engine.card);
    const v = c.value ?? {};
    const tag = [c.kind, engine.number, v.stamp, v.status, v.phase, v.turnIndex, v.prompt ?? v.phrase ?? v.title ?? c.title].join("|");
    if (tag !== last) {
      last = tag;
      if (c.kind === "drill" && c.value.stamp == null) {
        drills += 1;
        entries += 1;
        debug.auto = drills % 3 === 0 ? "wrong" : "right";
        say(`#${engine.number} drill ${c.value.type} “${c.value.prompt || c.value.instruction}” (${debug.auto})`);
      } else if (c.kind === "drill") {
        stamps[c.value.stamp] += 1;
        say(`   → ${c.value.stamp}${c.value.title ? " · " + c.value.title : ""}; said “${c.value.said}”, answer “${c.value.answer ?? ""}”`);
      } else if (c.kind === "intro" && c.value.status === "hearing") {
        entries += 1;
        debug.auto = "right";
        say(`#${engine.number} intro “${c.value.phrase}” = “${c.value.english}”${c.value.listenOnly ? " (listen only)" : ""}`);
      } else if (c.kind === "intro" && (c.value.status === "right" || c.value.status === "again")) {
        say(`   → ${c.value.status}`);
      } else if (c.kind === "miniRoleplay" && c.value.stamp != null) {
        say(`   turn ${c.value.turnIndex + 1}/${c.value.turnTotal} → ${c.value.stamp}`);
      } else if (c.kind === "failed") {
        failed = c.value;
        say(`FAILED: ${c.value}`);
        break;
      } else if (c.kind !== "miniRoleplay" && c.kind !== "comprehension" && c.kind !== "loading") {
        say(`#${engine.number} ${c.kind}${c.value?.kindLabel ? " · " + c.value.kindLabel + " · " + c.value.title : ""}${c.title ? " · " + c.title : ""}`);
      }
    }
    // The learner's choices
    if (c.kind === "offer") {
      entries += 1;
      const needsCloud = /^(Role-play|Mission|Micro-exchange)/.test(c.value.kindLabel);
      engine.choose(needsCloud ? 2 : 1);
    } else if (c.kind === "comprehension" && c.value.phase === "listening" && c.value.playbackDone) engine.choose(1);
    else if (c.kind === "comprehension" && c.value.phase === "done") engine.choose(0);
    else if (["roleDone", "lessonDone", "practiseFirst"].includes(c.kind)) engine.choose(1);
    else if (c.kind === "fin") break;
    await nap(3);
  }
  engine.show("home");
  say(`stamps: ${JSON.stringify(stamps)}; cloud calls: ${cloudCalls.map((c) => c[0]).join(", ") || "none"}`);
  say(`session log files: ${(await files.list?.("sessions/"))?.length ?? "?"}`);
  console.log(log.join("\n"));
  assert.equal(failed, null);
  assert.ok(drills > 0);
});
