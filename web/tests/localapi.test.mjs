// The on-device "server" under Node: a first session driven through the calls the app makes,
// with a fake recogniser and a fake cloud. Run: node --test web/tests/
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { LocalAPI, ASROptions } from "../js/local/LocalAPI.js";
import { Preview } from "../js/local/Preview.js";
import { SceneLibrary } from "../js/local/Scene.js";
import { LocalStore } from "../js/local/Store.js";
import { memoryFiles } from "../js/local/Files.js";
import { VoiceBank } from "../js/local/VoiceBank.js";
import { API, plain } from "../js/API.js";
import { Backend } from "../js/device/Backend.js";
import { APIError, LocalAPIError } from "../js/errors.js";
import { SessionLog } from "../js/local/SessionLog.js";

const contentDir = fileURLToPath(new URL("../assets/content/", import.meta.url));

function fakeHub() {
  return {
    activeKey: "cohere",
    calls: [],
    switched: [],
    status() {
      return {
        engine: "cohere", model: "m", status: "ready", error: null, load_s: null, default_margin: 6.0, key: this.activeKey,
        label: "Cohere", on_device: true, available: [{ key: "cohere", label: "Cohere", installed: true, downloaded: true }],
      };
    },
    switchTo(key) {
      if (key !== "cohere") throw new APIError("unknown speech model");
      this.switched.push(key);
    },
    preload() {},
    async transcribe(pcm, options) {
      this.calls.push({ kind: "final", pcm, options });
      return { text: "hola", free_text: "hola", steered: false, ms: 12, audio_s: pcm.length / 16000, engine: "cohere" };
    },
    async transcribePartial(pcm, options) {
      this.calls.push({ kind: "partial", pcm, options });
      return { text: "ho", free_text: "ho", steered: false, ms: 3 };
    },
  };
}

function fakeCloud() {
  return {
    posts: [],
    replies: {},
    async post(path, body) {
      this.posts.push({ path, body });
      const r = this.replies[path];
      if (!r) throw new APIError("Could not reach the Habla service. Check the internet connection.");
      return typeof r === "function" ? r(body) : structuredClone(r);
    },
  };
}

async function build() {
  const scenes = await SceneLibrary.load(contentDir);
  assert.deepEqual(scenes.errors, []);
  const hub = fakeHub();
  const cloud = fakeCloud();
  const files = memoryFiles();
  const store = await LocalStore.open(null);
  const api = new LocalAPI({ hub, cloud, store, files, scenes, voices: new VoiceBank(null), sessionLog: null });
  return { api, hub, cloud, files, store };
}

const keys = (o) => Object.keys(o).sort();

test("a first session, through the calls the app makes", async () => {
  const { api, hub, cloud } = await build();

  // status
  const status = await api.get("/api/status", {});
  assert.deepEqual(keys(status), ["asr", "daily_review_cap", "judge_model", "reviews_today", "settings", "tts"]);
  assert.deepEqual(status.tts, { engine: "bundled", status: "ready" });
  assert.equal(status.judge_model, "typesafe/jev-1.13");
  assert.equal(status.reviews_today, 0);
  assert.equal(typeof status.daily_review_cap, "number");
  assert.equal(status.asr.key, "cohere");

  // scenes
  const scenes = await api.get("/api/scenes", {});
  assert.equal(scenes.length, 2);
  assert.deepEqual(scenes.map((s) => s.key), ["cafe", "restaurant"]);
  assert.deepEqual(keys(scenes[0]), [
    "active_lesson", "due_count", "goals", "icon", "items_passed", "items_total", "key", "lessons", "level",
    "micro_drill_count", "practised_chunks", "setting", "title", "total_chunks",
  ]);
  assert.equal(scenes[0].icon, "☕");
  assert.equal(scenes[0].items_passed, 0);
  assert.equal(scenes[0].practised_chunks, 0);
  assert.ok(Array.isArray(scenes[0].lessons));

  // the preview list (test lesson menu)
  const preview = await api.get("/api/preview", { scene: "cafe" });
  assert.ok(preview.available.length > 0);
  for (const k of preview.available) assert.deepEqual(keys(k), ["key", "label", "note"]);
  assert.deepEqual(preview.activities, []);

  // settings (the scene the learner picked) and the replay session start
  const settings = await api.post("/api/settings", { scene: "cafe" });
  assert.equal(settings.scene, "cafe");
  assert.deepEqual(await api.post("/api/replay/start", { scene: "cafe", lesson: null, kind: "feed" }), { ok: true });

  // lesson
  const lesson = await api.get("/api/lesson", { scene: "cafe" });
  for (const k of ["chunks", "items", "pacing", "lessons", "active_lesson", "missions", "settings", "stage_completions"]) {
    assert.ok(k in lesson, `lesson payload has ${k}`);
  }
  const someChunk = Object.values(lesson.chunks)[0];
  for (const k of ["tier_c", "tier", "complexity", "kind"]) assert.ok(k in someChunk, `chunk has ${k}`);
  assert.equal(someChunk.tier_c, "Untouched");
  await assert.rejects(api.get("/api/lesson", { scene: "nowhere" }), (e) => e instanceof LocalAPIError && e.status === 404);

  // feed
  const feed = await api.get("/api/feed", { scene: "cafe", batch: "0" });
  assert.ok(Array.isArray(feed.activities) && feed.activities.length > 0);
  assert.equal(feed.items_passed, 0);
  assert.equal(feed.reviews_today, 0);
  const intro = feed.activities.find((a) => a.type === "intro");
  assert.ok(intro, "the first batch introduces a phrase");

  // the intro card was seen: the chunk becomes Active
  assert.deepEqual(await api.post("/api/intro/seen", { chunks: intro.chunk_ids }), { ok: true });
  const L = api.learner();
  assert.equal(L.tier(intro.chunk_ids[0], "c"), "active");

  // a recording: the samples go to the recogniser as they are, the clip is kept
  const pcm = new Float32Array(1600).fill(0.1);
  const drill = feed.activities.find((a) => a.type === "translate" && a.item);
  assert.ok(drill, "the first batch has a recall drill");
  const asr = await api.post("/api/transcribe", { audio: pcm, scene: "cafe", item_id: drill.item.id, variant_id: drill.item.variant_id ?? null });
  assert.equal(hub.calls.at(-1).pcm, pcm);
  const opts = hub.calls.at(-1).options;
  assert.deepEqual(keys(opts), keys(ASROptions()));
  assert.equal(opts.lang, "es");
  assert.equal(opts.margin, 6);
  assert.ok(opts.expected.length > 0);
  assert.equal(typeof asr.clip_id, "string");
  assert.equal(api.clips.path(asr.clip_id).startsWith("clips/"), true);
  const partial = await api.post("/api/transcribe/partial", { audio: pcm, lang: "en" });
  assert.equal(partial.text, "ho");
  assert.equal(hub.calls.at(-1).options.lang, "en");
  await assert.rejects(api.post("/api/transcribe", { audio: "AAAA" }), (e) => e.status === 502 && e.message === "The recording could not be decoded.");
  await assert.rejects(api.post("/api/transcribe", {}), (e) => e.status === 400 && e.message === "missing or unknown: 'audio'");

  // grade with the authored answer: green on the device, no cloud call
  const before = cloud.posts.length;
  const g = await api.post("/api/grade", {
    scene: "cafe", item: drill.item.id, variant_id: drill.item.variant_id ?? null, transcript: drill.item.target_es,
    onset_ms: 900, clip_id: asr.clip_id, task: "translate",
  });
  assert.equal(cloud.posts.length, before);
  assert.equal(g.verdict, "green");
  assert.equal(g.exact, true);
  assert.equal(g.reason, null);
  for (const k of ["partial", "same_meaning", "right_lang", "grammar", "meaning", "failed", "expected_chunks",
    "alternate_chunks", "target", "ms", "cost", "cached", "fsrs_updates", "pacing"]) {
    assert.ok(k in g, `grade has ${k}`);
  }
  assert.ok(g.fsrs_updates.length > 0);
  assert.deepEqual(keys(g.fsrs_updates[0]), ["automaticity_capped", "mastery", "node_id", "stability", "state", "trace"]);
  assert.deepEqual(keys(g.pacing), ["budget", "load"]);
  assert.equal("replay" in g, false, "no session log: no replay details");

  // nothing said: red, not graded
  const silent = await api.post("/api/grade", { scene: "cafe", item: drill.item.id, transcript: "  " });
  assert.equal(silent.reason, "no_speech");
  assert.deepEqual(silent.fsrs_updates, []);

  // a wrong answer goes to the cloud judge; an unreachable cloud is a 502 for a lesson item
  await assert.rejects(api.post("/api/grade", { scene: "cafe", item: drill.item.id, transcript: "no sé" }),
    (e) => e instanceof LocalAPIError && e.status === 502);
  assert.equal(cloud.posts.at(-1).path, "/v1/grade");
  assert.deepEqual(keys(cloud.posts.at(-1).body), ["item", "scene", "transcript"].concat(drill.item.variant_id ? ["variant_id"] : []).sort());

  // progress counts it
  const after = await api.get("/api/status", {});
  assert.equal(after.reviews_today, 1);
  const scenes2 = await api.get("/api/scenes", {});
  assert.ok(scenes2[0].practised_chunks > 0);

  // the penalty after a confirmed miss
  const pen = await api.post("/api/srs/penalty", { scene: "cafe", item: drill.item.id, codes: [], trace: "p", transcript: "no sé" });
  assert.equal(typeof pen.updated, "number");
  assert.ok("repair" in pen);

  // a speech model that does not exist; one that does
  await assert.rejects(api.post("/api/settings", { asr_engine: "nope" }), (e) => e.status === 400 && e.message === "unknown speech model");
  const s2 = await api.post("/api/settings", { asr_engine: "cohere", pace: "quick" });
  assert.equal(s2.pace, "quick");
  assert.deepEqual(hub.switched, ["cohere"]);

  // stage completion and reset
  assert.deepEqual(await api.post("/api/stage/done", { scene: "cafe", stage: "full" }), { ok: true });
  assert.equal((await api.get("/api/lesson", { scene: "cafe" })).stage_completions["cafe:full"], true);
  assert.deepEqual(await api.post("/api/progress/reset", {}), { ok: true });
  const reset = await api.get("/api/status", {});
  assert.equal(reset.reviews_today, 0);
  assert.equal((await api.get("/api/scenes", {}))[0].practised_chunks, 0);

  // unknown routes
  await assert.rejects(api.get("/api/nothing", {}), (e) => e.status === 404 && e.message === "not found");
  await assert.rejects(api.post("/api/nothing", {}), (e) => e.status === 404);
});

test("a conversation: the cloud's token stays behind the session id, credit is applied here", async () => {
  const { api, cloud } = await build();
  cloud.replies["/v1/roleplay/start"] = {
    session: "sess-1", mode: "full", finished: false,
    npc: { text_es: "Hola, ¿qué te pongo?", english_gloss: "Hi, what can I get you?", beat_id: "b1", chunk_ids: ["F:hola"] },
    suggestions: [{ text_es: "Quisiera un capuchino.", chunk_ids: ["F:quisiera_drink"] }], goal_checks: [],
    steering: { expected: ["Quisiera un capuchino."], confusables: [], boost_phrases: [], homophone_pairs: [["haya", "halla"]] },
  };
  const start = await api.post("/api/roleplay/start", { scene: "cafe", mode: "full" });
  assert.equal(start.session, "sess-1");
  assert.equal("steering" in start, false);
  assert.ok(Array.isArray(start.npc.new_chunks));
  const req = cloud.posts.at(-1).body;
  assert.deepEqual(keys(req), ["comp_mastery", "mode", "pacing", "scene"]);

  // the conversation's steering is used for its recordings
  const pcm = new Float32Array(160);
  await api.post("/api/transcribe", { audio: pcm, session: "sess-1" });
  const hub = api.hub;
  assert.equal(hub.calls.at(-1).options.lang, "es");
  assert.deepEqual(hub.calls.at(-1).options.homophonePairs, [["haya", "halla"]]);

  // nothing said: the character asks again, the cloud is not called
  const n = cloud.posts.length;
  const ns = await api.post("/api/roleplay/step", { session: "sess-1", transcript: "", rung: 0 });
  assert.equal(ns.status, "NO_SPEECH");
  assert.equal(ns.npc.beat_id, "fallback");
  assert.equal(cloud.posts.length, n);

  cloud.replies["/v1/roleplay/step"] = {
    status: "ROUTED", session: "sess-1", finished: false, fallback: false,
    npc: { text_es: "¿Para tomar aquí?", beat_id: "b2", chunk_ids: [] }, suggestions: [], goal_checks: [],
    debug: { picked: "b2" },
    credit: { routed: true, picked: "b2", scene: "cafe", mode: "full", learner_chunks: ["F:quisiera_drink"], learner_codes: [],
      prev_npc_chunks: ["F:hola"], prev_npc_codes: [], prev_tip_chunks: [], finished: false },
  };
  const step = await api.post("/api/roleplay/step", { session: "sess-1", transcript: "Quisiera un capuchino", rung: 0 });
  assert.deepEqual(keys(step), ["debug", "fallback", "finished", "goal_checks", "learner_chunks", "micro_drills_added",
    "npc", "status", "suggestions", "testout_unlocked"]);
  assert.deepEqual(step.learner_chunks, ["F:quisiera_drink"]);
  assert.equal(api.learner().tier("F:quisiera_drink", "p") !== "untouched", true);

  // an expired conversation
  cloud.replies["/v1/roleplay/step"] = () => { throw new LocalAPIError(410, "gone"); };
  await assert.rejects(api.post("/api/roleplay/step", { session: "sess-1", transcript: "hola", rung: 0 }),
    (e) => e.status === 410 && e.message === "This conversation expired. Start it again.");
  assert.equal(api.conversation("sess-1"), null);

  // giving up
  const ab = await api.post("/api/roleplay/abandon", { scene: "cafe", mode: "mini" });
  assert.deepEqual(keys(ab), ["mode", "ok", "practise", "scene"]);
  for (const p of ab.practise) assert.deepEqual(keys(p), ["english", "id", "new", "text_es"]);
});

test("the test lesson: a scratch copy that leaves the learner's progress alone", async () => {
  const { api } = await build();
  Backend.shared = api;
  API.beginPreview();
  const feed = await API.get("/api/feed", { scene: "cafe" });
  const intro = feed.activities.find((a) => a.type === "intro");
  await API.post("/api/intro/seen", { chunks: intro.chunk_ids });
  const prev = await API.get("/api/preview", { scene: "cafe", types: "intro,translate,reply,roleplay,nothing" });
  assert.deepEqual(prev.activities.map((a) => a.type), ["intro", "translate", "reply", "roleplay"]);
  assert.equal(prev.activities[1].item.schedule_reason, "Test lesson");
  API.endPreview();
  assert.deepEqual([...api.store.getIntroduced()], []);
  await assert.rejects(API.voice("Hola."), (e) => e instanceof APIError && e.message === "No recorded voice for this line.");
  Backend.shared = null;
});

test("every preview kind the cafe has comes back as a feed entry", async () => {
  const { api } = await build();
  const sc = api.library.scenes.cafe;
  for (const k of Preview.kinds) {
    const a = Preview.sample(k.key, sc);
    if (a === null) continue;
    assert.equal(typeof a.type, "string");
    assert.equal(a.reason, "Test lesson");
  }
  // the content's own items are never changed by a sample
  const r = Preview.sample("translate", sc);
  assert.equal(sc.getItemVariant(r.item.id, r.item.variant_id ?? null).schedule_reason, undefined);
});

test("session replay: the feed, the answer, its grade and recording go to the session log", async () => {
  const { api, files } = await build();
  api.sessionLog = new SessionLog(files, "sessions/");
  await api.post("/api/replay/start", { scene: "cafe", lesson: null, kind: "feed" });
  const feed = await api.get("/api/feed", { scene: "cafe" });
  assert.ok(feed.debug && feed.debug.settings && "accuracy_window" in feed.debug);
  const drill = feed.activities.find((a) => a.type === "translate" && a.item);
  const asr = await api.post("/api/transcribe", { audio: new Float32Array(800), scene: "cafe", item_id: drill.item.id });
  const g = await api.post("/api/grade", { scene: "cafe", item: drill.item.id, transcript: drill.item.target_es });
  assert.deepEqual(keys(g.replay), ["budget_after", "budget_before", "chunks_after", "chunks_before", "committed", "judge"]);
  assert.equal(g.replay.judge.path, "exact_on_device");
  await api.post("/api/replay/record", { kind: "drill", activity: drill, answer: { transcript: drill.item.target_es, clip_id: asr.clip_id }, grade: g });
  await api.sessionLog.flush();
  await files.list("");
  const logs = (await files.list("sessions/")).filter((p) => p.endsWith("session.jsonl"));
  assert.equal(logs.length, 1);
  const lines = (await files.readText(logs[0])).trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.event), ["session", "feed", "answer"]);
  assert.equal(lines[0].scene, "cafe");
  assert.equal(lines[0].asr_engine, "cohere");
  assert.equal("lesson" in lines[0], false, "null fields are left out of the header");
  assert.equal(lines[2].answer.audio, `audio/${api.clips.path(asr.clip_id).split("/").pop()}`);
  // settings can switch it off
  await api.post("/api/settings", { session_replay: false });
  const g2 = await api.post("/api/grade", { scene: "cafe", item: drill.item.id, transcript: drill.item.target_es });
  assert.equal("replay" in g2, false);
});

test("plain folds case and accents and keeps letters and digits", () => {
  assert.equal(plain("¿Qué tal, Señor?"), "que tal senor");
  assert.equal(plain("  Año 2024 — ¡Olé!  "), "ano 2024 ole");
  assert.equal(plain("Pingüino"), "pinguino");
  assert.equal(plain(""), "");
});

test("a coupled item: the line understood earns 'c' credit, only on an unaided first listen", async () => {
  const { api, cloud, store } = await build();
  const item = "cafe:tap:sr:l2:ask_milk";
  const cue = "F:con_que_tipo_de_leche_lo_prefiere";
  await api.post("/api/intro/seen", { chunks: ["F:con_milk_modifier", "F:leche_de_avena", "F:por_favor", cue] });
  // The judge's answer for "Leche de avena, gracias" (the shape the cloud returns for a coupled item)
  cloud.replies["/v1/grade"] = {
    verdict: "yellow", reason: null, partial: true, exact: false, same_meaning: 0.98, right_lang: 0.99, grammar: 1.89,
    meaning: { "M:SPECIFY_MILK": { p: 0.98, pass: true, description: "" }, "M:POLITE_PLEASE": { p: 0.15, pass: false, description: "" } },
    failed: ["M:POLITE_PLEASE"], expected_chunks: ["F:leche_de_avena"], alternate_chunks: [], target: "Con leche de avena, por favor.",
    ms: 221, cost: 0.00004, cached: false, coupled: true,
    addressed_stimulus: { pass: true, choice: "milk", p: 1.0, expected: "milk" },
    comp_verdict: "green", prod_verdict: "yellow", comp_chunks: [cue], comp_codes: ["M:ASK_ORDER_DETAIL"],
  };
  const body = { scene: "cafe", item, transcript: "Leche de avena, gracias", onset_ms: 1400, task: "state_reply" };
  const replayed = await api.post("/api/grade", { ...body, used_replay: true });
  assert.equal(cloud.posts.at(-1).body.used_replay, true);
  assert.equal("pacing_c" in replayed, false, "heard twice: no listening credit");
  assert.deepEqual(replayed.fsrs_updates.filter((u) => u.trace === "c"), []);
  const g = await api.post("/api/grade", body);
  assert.equal(g.coupled, true);
  assert.deepEqual(keys(g.pacing_c), ["budget", "load"]);
  assert.deepEqual(g.fsrs_updates.filter((u) => u.trace === "c").map((u) => u.node_id), ["M:ASK_ORDER_DETAIL", cue]);
  // the answer: the passed meaning and the said phrase at Hard, the failed meaning Again
  const p = g.fsrs_updates.filter((u) => u.trace === "p").map((u) => u.node_id);
  assert.deepEqual(p, ["M:SPECIFY_MILK", "F:leche_de_avena", "M:POLITE_PLEASE"]);
  assert.equal(store.getCard("M:POLITE_PLEASE", "p").lastRating, 1);
  assert.equal(store.getCard("F:leche_de_avena", "p").lastRating, 2);

  // a confirmed miss for not following the character: "c" takes it, "p" is left alone
  const pBefore = store.getCard("F:leche_de_avena", "p").reps;
  const pen = await api.post("/api/srs/penalty", {
    scene: "cafe", item, trace: "p", codes: ["M:SPECIFY_MILK"], reason: "comprehension_mismatch", transcript: "Grande", task: "state_reply",
  });
  assert.equal(pen.trace, "c");
  assert.equal(store.getCard("M:ASK_ORDER_DETAIL", "c").lastRating, 1);
  assert.equal(store.getCard("F:leche_de_avena", "p").reps, pBefore);
  assert.equal(store.tables.review_log.at(-1).kind, "comp");
});

test("a comprehension question the cloud cannot grade is graded on the device; a lesson item is not", async () => {
  const { api, cloud } = await build();
  const g = await api.post("/api/grade", { scene: "cafe", item: "cafe:conv:l1:q1", transcript: "she ordered a cappuccino I think" });
  assert.equal(cloud.posts.at(-1).path, "/v1/grade");
  assert.equal(g.local, true);
  assert.equal(g.verdict, "green");
  assert.equal(LocalAPI.repr(1e-5), "1e-05");
  await assert.rejects(api.post("/api/grade", { scene: "cafe", item: "cafe:t1:thanks", transcript: "buenas noches" }),
    (e) => e instanceof LocalAPIError && e.status === 502);
  await assert.rejects(api.post("/api/grade", { scene: "cafe", item: 3 }), (e) => e.status === 400 && e.message === "missing or unknown: 3");
});
