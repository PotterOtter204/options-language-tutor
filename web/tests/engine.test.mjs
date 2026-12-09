// The engine against stand-ins for the backend, the audio and the stage (engine-hooks.mjs):
//   node --test web/tests/engine.test.mjs
// Waits run ten times faster than on the page.

import { test } from "node:test";
import assert from "node:assert/strict";
import { register } from "node:module";

register("./engine-hooks.mjs", import.meta.url, { data: { real: [] } });

const realSetTimeout = globalThis.setTimeout;
const SCALE = 0.1;
globalThis.setTimeout = (fn, ms = 0, ...rest) => realSetTimeout(fn, ms * SCALE, ...rest);

const { engine, debug, Activity, StateCard, Listening, Cast, LessonInfo } = await import("../js/Engine.js");
const { API, calls } = await import("./engine-fakes.mjs");
const { subscribe, raw } = await import("../js/reactive.js");
const { APIError } = await import("../js/errors.js");

const nap = (ms) => new Promise((r) => realSetTimeout(r, ms));
async function until(what, pred, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await nap(2);
  }
  throw new Error(`timed out waiting for ${what}; card = ${JSON.stringify(raw(engine.card))}`);
}
const apiCalls = (from = 0) => calls.slice(from).filter((c) => c.mod === "API" && (c.name === "get" || c.name === "post"));
const posted = (path, from = 0) => apiCalls(from).filter((c) => c.args[0] === path).map((c) => c.args[1]);

// The card kinds the page went through, in order (each change seen once)
const seen = [];
subscribe(() => {
  const c = raw(engine.card);
  const tag = c.kind === "drill" ? `drill:${c.value.stamp ?? "-"}` : c.kind === "intro" ? `intro:${c.value.status}` : c.kind;
  if (seen[seen.length - 1] !== tag) seen.push(tag);
});

// MARK: the scripted backend

const lessons = [
  { id: "l1", number: 1, title: "Ordering", summary: "Ask for a drink", status: "current", chunks_total: 4 },
  { id: "l2", number: 2, title: "Paying", summary: "Ask for the bill", status: "locked", chunks_total: 3 },
];
const activeLesson = { id: "l1", number: 1, title: "Ordering", summary: "Ask for a drink", total_lessons: 2, chunks_total: 4 };
const lesson = {
  title: "At the café",
  due_total: 2,
  chunks: {
    c1: { text_es: "un {drink}", english: "a {drink}", explainer_note: "Ask for one." },
    c2: { text_es: "la cuenta", english: "the bill" },
  },
  slots: { drink: ["café con leche"] },
  lessons,
  active_lesson: activeLesson,
  stage_completions: {},
  micro_drills: [],
};
const status = { settings: { scene: "cafe", asr_margin: 6 }, reviews_today: 3 };

const intro = { type: "intro", chunk_ids: ["c1"] };
const t1 = { type: "translate", item: { id: "cafe:t1", kind: "prod", prompt_en: "A coffee, please.", target_es: "un café, por favor" } };
const t2 = { type: "translate", item: { id: "cafe:t2", kind: "prod", prompt_en: "The bill, please.", target_es: "la cuenta, por favor", meaning_codes: ["bill"] } };
const repair = { type: "translate", aid: "repair", item: { id: "cafe:t2r", kind: "prod", prompt_en: "The bill", target_es: "la cuenta" } };
const mini = {
  type: "mini_roleplay",
  lesson_id: "l1",
  mini_roleplay: {
    id: "r1",
    title: "Order a coffee",
    brief: "Marta is behind the counter.",
    goal_summary: ["Order", "Finish"],
    turns: [
      { id: "cafe:rail:r1:t1", npc_es: "¡Hola! ¿Qué te pongo?", npc_en: "Hi! What can I get you?", prompt_en: "Ask for a coffee", target_es: "un café, por favor" },
      { id: "cafe:rail:r1:t2", npc_es: "¿Algo más?", npc_en: "Anything else?", prompt_en: "Say no, thanks", target_es: "no, gracias" },
    ],
    closing_es: "¡Perfecto!",
  },
};

let feeds = [];
let failFeed = null;
function handler(method, path, payload) {
  switch (path) {
    case "/api/status": return structuredClone(status);
    case "/api/scenes":
      return [{ key: "cafe", title: "At the café", items_passed: 1, items_total: 9, lessons, active_lesson: activeLesson, goals: ["Order"] }];
    case "/api/preview": return { available: [{ key: "intro", label: "New phrase", note: "See, hear, say" }] };
    case "/api/lesson": return structuredClone(lesson);
    case "/api/feed":
      if (failFeed) throw failFeed;
      return { activities: structuredClone(feeds.shift() ?? []), lessons, active_lesson: activeLesson };
    case "/api/grade": {
      if (payload.item === "cafe:t2") return { verdict: "red", reason: "meaning", failed: ["bill"], target: "la cuenta, por favor" };
      return { verdict: "green", reason: "exact", target: payload.transcript };
    }
    case "/api/srs/penalty": return { ok: true, repair: structuredClone(repair) };
    case "/api/transcribe":
      return { text: payload.kind === "settle" ? "un café, por favor" : "la cuenta, por favor", steered: true, gap: 3, onset_ms: 380, clip_id: "clip-1" };
    case "/api/transcribe/partial": return { text: "un café" };
    default: return { ok: true };
  }
}
API.handler = async (method, path, payload) => handler(method, path, payload);

// MARK: the run

test("boot reads status, scenes and the test kinds", async () => {
  await engine.boot();
  assert.equal(engine.connecting, false);
  assert.equal(engine.connectionError, null);
  assert.equal(engine.screen, "home");
  assert.equal(engine.number, 3);
  assert.equal(engine.sceneKey, "cafe");
  assert.equal(engine.scenes.length, 1);
  assert.equal(engine.scenes[0].name, "Café");
  assert.equal(engine.scenes[0].lessons[1].title, "Paying");
  assert.equal(engine.scenes[0].activeLesson.totalLessons, 2);
  assert.equal(engine.testScene, "cafe");
  assert.deepEqual(engine.testKinds.map((k) => [k.id, k.label]), [["intro", "New phrase"]]);
});

test("a feed: intro, a drill answered right, one answered wrong, a mini role-play, then leaving", async () => {
  debug.auto = "right";
  feeds = [[intro, t1, t2, mini]];
  const from = calls.length;
  engine.enter("cafe");
  assert.equal(engine.screen, "feed");
  assert.equal(engine.entered, true);
  assert.equal(engine.feedTitle, "Café · Lesson 1/2");

  // intro
  await until("intro card", () => engine.card.kind === "intro");
  assert.equal(engine.card.value.phrase, "Un café con leche");
  assert.equal(engine.card.value.english, "a …");
  assert.equal(engine.card.value.note, "Ask for one.");
  await until("intro passed", () => engine.card.kind === "intro" && engine.card.value.status === "right");
  assert.equal(engine.liveText, "un café con leche");
  await until("first drill", () => engine.card.kind === "drill");
  assert.deepEqual(posted("/api/intro/seen", from), [{ chunks: ["c1"] }]);
  const introRecord = posted("/api/replay/record", from)[0];
  assert.equal(introRecord.kind, "intro");
  assert.equal(introRecord.passed, true);
  assert.equal(introRecord.answer.transcript, "un café con leche");

  // translate, right
  const d1 = engine.card.value;
  assert.equal(d1.prompt, "A coffee, please.");
  assert.deepEqual([...d1.hints], ["u_ c___, p__ f____", "un café, por favor"]);
  assert.equal(engine.showsDock, true);
  await until("right stamp", () => engine.card.kind === "drill" && engine.card.value.stamp === "right");
  const g1 = posted("/api/grade", from)[0];
  assert.equal(g1.item, "cafe:t1");
  assert.equal(g1.transcript, "un café, por favor");
  assert.equal(g1.onset_ms, 900);
  assert.equal(g1.task, "translate");
  assert.equal(g1.commit_srs, true);
  assert.equal(g1.variant_id, null);
  assert.equal(engine.card.value.said, "un café, por favor");

  // translate, wrong: penalty, the repair straight after, the card carried to the next batch
  await until("second drill", () => engine.card.kind === "drill" && engine.card.value.prompt === "The bill, please.");
  await until("missed stamp", () => engine.card.kind === "drill" && engine.card.value.stamp === "missed");
  const pen = posted("/api/srs/penalty", from);
  assert.equal(pen.length, 1);
  assert.equal(pen[0].item, "cafe:t2");
  assert.equal(pen[0].trace, "p");
  assert.deepEqual(pen[0].codes, ["bill"]);
  assert.equal(pen[0].load_weight, 1.0);
  const missRecord = posted("/api/replay/record", from).find((r) => r.grade?.verdict === "red");
  assert.equal(missRecord.penalty_request.item, "cafe:t2");
  assert.equal(missRecord.penalty.ok, true);
  assert.ok(calls.some((c) => c.mod === "Speaker" && c.name === "speak" && c.args[0] === "la cuenta, por favor"));
  await until("repair drill", () => engine.card.kind === "drill" && engine.card.value.prompt === "The bill");
  await until("repair right", () => engine.card.value?.stamp === "right");
  assert.equal(raw(engine.carry).length, 1);
  assert.equal(raw(engine.carry)[0].item.id, "cafe:t2");
  assert.equal(raw(engine.carry)[0].tries, 1);

  // the mini role-play: invitation, first turn answered, then leave during the second
  await until("offer", () => engine.card.kind === "offer");
  assert.equal(engine.card.value.kindLabel, "Mini role-play");
  assert.equal(engine.card.value.title, "Order a coffee");
  engine.choose(1);
  await until("turn 1", () => engine.card.kind === "miniRoleplay" && engine.card.value.turnIndex === 0);
  assert.equal(engine.card.value.showNpcText, false);
  assert.equal(engine.card.value.goals.length, 2);
  await until("turn 1 right", () => engine.card.value?.stamp === "right");
  assert.equal(engine.caption, "¡Hola! ¿Qué te pongo?");
  await until("turn 2 listening", () => engine.card.value?.turnIndex === 1 && engine.mic === "listening" && engine.liveText !== "");
  assert.equal(engine.card.value.goals[0].done, true);

  const left = calls.length;
  engine.show("home");
  assert.equal(engine.screen, "home");
  assert.equal(engine.card.kind, "loading");
  assert.equal(engine.mic, "hidden");
  assert.equal(engine.liveText, "");
  const snap = () => JSON.stringify([raw(engine.card), engine.mic, engine.liveText, engine.caption, engine.number, engine.stageVisible, engine.hintLevel, engine.speakerName]);
  const before = snap();
  let changes = 0;
  const off = subscribe(() => { if (snap() !== before) changes++; });
  await nap(600); // 6 seconds of page time
  off();
  assert.equal(snap(), before);
  assert.equal(changes, 0);
  // Only the home page's own reload of the scenes reaches the backend
  assert.deepEqual(apiCalls(left).map((c) => c.args[0]).sort(), ["/api/preview", "/api/scenes"]);
  assert.equal(raw(engine.flow), null);
  assert.equal(raw(engine.live), null);
  assert.equal(raw(engine.pending), null);
  assert.ok(seen.includes("intro:right") && seen.includes("drill:missed") && seen.includes("miniRoleplay"));
});

test("the microphone path: a settled transcript sends itself, a tap sends the recording", async () => {
  debug.auto = null;
  feeds = [[t1, t2]];
  const from = calls.length;
  engine.enter("cafe");
  await until("drill listening", () => engine.card.kind === "drill" && engine.mic === "listening");
  // The learner has spoken and gone quiet: the live loop settles it, it matches, the turn sends itself
  engine.recorder.voiceAt = performance.now() / 1000 - 1;
  await until("right stamp", () => engine.card.value?.stamp === "right");
  const settle = posted("/api/transcribe", from);
  assert.equal(settle.length, 1);
  assert.equal(settle[0].kind, "settle");
  assert.equal(settle[0].lang, "es");
  assert.equal(settle[0].margin, 6);
  assert.equal(settle[0].item_id, "cafe:t1");
  assert.ok(settle[0].audio instanceof Float32Array);
  const g = posted("/api/grade", from)[0];
  assert.equal(g.transcript, "un café, por favor");
  assert.equal(g.asr_steered, true);
  assert.equal(g.asr_gap, 3);
  assert.equal(g.clip_id, "clip-1");
  assert.equal(g.onset_ms, 420);

  await until("second drill listening", () => engine.card.value?.prompt === "The bill, please." && engine.mic === "listening");
  engine.recorder.voiceAt = 0;
  const tap = calls.length;
  engine.micTapped();
  await until("graded", () => posted("/api/grade", tap).length === 1);
  const full = posted("/api/transcribe", tap);
  assert.equal(full.length, 1);
  assert.equal("kind" in full[0], false);
  assert.ok(full[0].audio instanceof Float32Array);
  assert.equal(posted("/api/grade", tap)[0].transcript, "la cuenta, por favor");
  engine.show("home");
});

test("a failing call shows the failed card", async () => {
  debug.auto = "right";
  failFeed = new APIError("The feed could not be planned.");
  engine.enter("cafe");
  await until("failed card", () => engine.card.kind === "failed");
  assert.equal(engine.card.value, "The feed could not be planned.");
  assert.equal(engine.mic, "hidden");
  failFeed = null;
  engine.show("home");
});

test("a conversation given up on, a listening conversation, a lesson completed, a test lesson", async () => {
  debug.auto = "right";
  const conv = {
    type: "comprehension",
    conversation: {
      id: "cv1", title: "Two coffees", setting: "Morning rush", guest: "julio",
      lines: [
        { speaker: "Marta", role: "npc", text_es: "¿Qué le pongo?", english_gloss: "What can I get you?" },
        { speaker: "Customer", role: "customer", text_es: "Dos cafés.", english_gloss: "Two coffees." },
      ],
      questions: [{ id: "cafe:conv:cv1:q1", prompt_en: "How many coffees?", answer_en: "two", evidence_line: 1 }],
    },
  };
  let completed = false;
  const npc = (text) => ({ text_es: text, english_gloss: "…", beat_id: "b1", new_chunks: [{ text_es: "la cuenta", english: "the bill" }] });
  API.handler = async (method, path, payload) => {
    switch (path) {
      case "/api/roleplay/start":
        return { session: "s1", npc: npc("¡Hola! ¿Qué quieres?"), suggestions: [{ text_es: "un café", english_gloss: "a coffee" }],
          goal_checks: [{ slot: "greeted", label: "Greet" }, { slot: "order", label: "Order", goal: true }] };
      case "/api/roleplay/step":
        return { status: "ROUTED", finished: false, npc: npc("¿Algo más?"), suggestions: [{ text_es: "no, gracias" }],
          micro_drills_added: ["c2"], goal_checks: [{ slot: "order", label: "Order", goal: true, done: true }] };
      case "/api/roleplay/abandon": return { practise: [{ id: "c2", text_es: "la cuenta", english: "the bill", new: true }] };
      case "/api/stage/done":
        if (payload.stage === "rail:r1") completed = true;
        return { ok: true };
      case "/api/lesson": {
        const l = structuredClone(lesson);
        if (completed) l.lessons[0].status = "completed";
        return l;
      }
      case "/api/preview":
        if (payload.types) return { activities: [structuredClone(intro)] };
        return handler(method, path, payload);
      default: return handler(method, path, payload);
    }
  };

  feeds = [[{ type: "roleplay", mode: "full" }], [conv], [mini], []];
  const from = calls.length;
  engine.enter("cafe");

  // the open role-play, given up on during its second turn
  await until("offer", () => engine.card.kind === "offer");
  assert.equal(engine.card.value.title, "Ready to talk to Marta?");
  engine.choose(1);
  await until("role card", () => engine.card.kind === "role");
  assert.deepEqual(engine.card.value.goals.map((g) => g.label), ["Order"]);
  assert.equal(engine.card.value.hint[0].text, "New: “la cuenta” means “the bill”");
  await until("second line", () => posted("/api/roleplay/step", from).length === 1 && engine.mic === "listening");
  assert.equal(posted("/api/roleplay/step", from)[0].transcript, "un café");
  engine.ladderTapped(0);
  engine.ladderTapped(1);
  assert.equal(engine.card.value.rung, 2);
  assert.equal(engine.card.value.hint[0].text, "¿Algo más?");
  engine.giveUpTapped();
  await until("practise first", () => engine.card.kind === "practiseFirst");
  assert.deepEqual(posted("/api/roleplay/abandon", from)[0], { session: "s1", scene: "cafe", mode: "full", stuck: ["c2"] });
  assert.equal(engine.card.value[0].es, "La cuenta");
  assert.equal(engine.card.value[0].isNew, true);
  engine.choose(1);

  // the listening conversation
  await until("conversation offer", () => engine.card.kind === "offer" && engine.card.value.kindLabel === "Listening conversation");
  assert.deepEqual([...engine.card.value.goals], ["Listen to the exchange", "Answer 1 quick question"]);
  assert.equal(posted("/api/feed", from).at(-1).batch, "1");
  engine.choose(1);
  await until("played", () => engine.card.kind === "comprehension" && engine.card.value.playbackDone);
  assert.ok(calls.some((c) => c.mod === "Speaker" && c.args[0] === "Dos cafés." && c.args[3] === "Puck"));
  engine.toggleTranscript();
  assert.equal(engine.card.value.showTranscript, true);
  engine.choose(1);
  await until("question", () => engine.card.value?.phase === "question");
  assert.equal(engine.card.value.showTranscript, true);
  assert.deepEqual([...engine.currentHints], ["Dos cafés.", "two"]);
  await until("done", () => engine.card.value?.phase === "done");
  assert.equal(engine.card.value.correct, 1);
  assert.deepEqual(posted("/api/stage/done", from).at(-1), { scene: "cafe", stage: "conv:cv1" });
  engine.choose(0);

  // the mini role-play that completes the lesson
  await until("mini offer", () => engine.card.kind === "offer" && engine.card.value.kindLabel === "Mini role-play");
  engine.choose(1);
  await until("lesson done", () => engine.card.kind === "lessonDone");
  assert.equal(engine.card.value.title, "Ordering");
  assert.equal(engine.card.value.nextTitle, "Paying");
  assert.equal(engine.card.value.primaryLabel, "Next lesson →");
  const beforeNext = calls.length;
  engine.choose(1);
  await until("fin", () => engine.card.kind === "fin");
  assert.equal(posted("/api/feed", beforeNext)[0].batch, "0");

  // a test lesson, then home: the feed's scene and count come back
  const number = engine.number;
  engine.startTest(["intro"]);
  assert.equal(engine.previewing, true);
  assert.equal(engine.feedTitle, "Test lesson");
  await until("test done", () => engine.card.kind === "testDone");
  assert.equal(engine.number, 1);
  engine.choose(2);
  await until("home", () => engine.screen === "home");
  assert.equal(engine.previewing, false);
  assert.equal(engine.backFromTest, true);
  assert.equal(engine.number, number);
  assert.equal(engine.entered, false);
  API.handler = async (method, path, payload) => handler(method, path, payload);
});

test("a Rung 2 comprehension miss, an almost, an unheard answer, a clip with a follow-up, a skipped exchange turn", async () => {
  const coupled = {
    type: "state_reply",
    item: {
      id: "cafe:sr1", kind: "prod", speaker: "julio", cue_es: "¿Para aquí o para llevar?", cue_en: "For here or to go?",
      target_es: "para llevar", state_card: { title: "Plan", facts: [{ slot: "where", label: "To go" }] },
      cue_chunks: ["c_llevar"], cue_codes: ["M:TOGO"], meaning_codes: ["M:ANSWER"],
    },
  };
  const almost = { type: "translate", item: { id: "cafe:al1", kind: "prod", prompt_en: "A tea.", target_es: "un té" } };
  const unheard = { type: "listen", item: { id: "cafe:ns1", kind: "comp", text_es: "Hola", english_gloss: "Hello" } };
  const clip = {
    type: "hear_check",
    item: {
      id: "cafe:hc1", kind: "comp", text_es: "Un café.", english_gloss: "A coffee", question_en: "What did he order?",
      followups: [{ id: "cafe:hc1:q2", kind: "comp", text_es: "Un café.", english_gloss: "One", question_en: "How many?" }],
    },
  };
  const practice = {
    type: "mini_roleplay", practice: true,
    mini_roleplay: { id: "x1", title: "Exchange", turns: [{ id: "cafe:xch:x1:t1", npc_es: "¿Algo más?", prompt_en: "Say no", target_es: "no, gracias" }] },
  };
  const graded = {};
  API.handler = async (method, path, payload) => {
    if (path === "/api/grade") {
      graded[payload.item] = (graded[payload.item] ?? 0) + 1;
      if (payload.item === "cafe:sr1") return { verdict: "red", reason: "comprehension_mismatch", comp_verdict: "red", target: "para llevar, por favor" };
      if (payload.item === "cafe:al1") return { verdict: "amber", partial: true, target: "un té, por favor" };
      if (payload.item === "cafe:ns1" && graded[payload.item] === 1) return { verdict: "red", reason: "no_speech" };
      return { verdict: "green", reason: "exact" };
    }
    if (path === "/api/srs/penalty") return { ok: true };
    return handler(method, path, payload);
  };
  // Every turn answered by the hook, except the exchange's, which goes through the microphone
  Object.defineProperty(debug, "auto", { get: () => (raw(engine.card).kind === "miniRoleplay" ? null : "right"), set() {}, configurable: true });
  // What the card showed when the misheard line was said again
  let stampWhenRepeated;
  const push = calls.push;
  calls.push = function (c) {
    if (c.mod === "Speaker" && c.args[1] === 0.85 && stampWhenRepeated === undefined) stampWhenRepeated = raw(engine.card).value?.stamp ?? null;
    return push.call(this, c);
  };
  feeds = [[coupled, almost, unheard, clip, practice], []];
  // Each drill as it ended: type and stamp (or title when there is none)
  const ended = [];
  const offEnded = subscribe(() => {
    const c = raw(engine.card);
    if (c.kind !== "drill" || (c.value.stamp == null && c.value.title == null)) return;
    const t = `${c.value.header ?? c.value.type}:${c.value.stamp ?? c.value.title}`;
    if (ended.at(-1) !== t) ended.push(t);
  });
  const from = calls.length;
  engine.enter("cafe");
  try {
    // Rung 2: the plan, the line in the customer's voice, a comprehension miss
    await until("coupled drill", () => engine.card.kind === "drill" && engine.card.value.type === "state_reply");
    assert.equal(engine.card.value.prompt, "");
    assert.equal(engine.card.value.header, "Reply · in Spanish");
    assert.equal(engine.card.value.instruction, "Marta says something. Answer from your plan.");
    assert.equal(engine.card.value.speaker, "Customer");
    assert.equal(engine.card.value.cueEs, null);
    await until("coupled miss", () => engine.card.value?.stamp === "missed");
    const d = engine.card.value;
    assert.equal(d.title, "Check what Marta asked");
    assert.equal(d.misheard, true);
    assert.equal(d.understood, false);
    assert.equal(d.cueEs, "¿Para aquí o para llevar?");
    assert.equal(d.answer, "para llevar, por favor");
    assert.equal(engine.caption, "¿Para aquí o para llevar?");
    const pen = posted("/api/srs/penalty", from)[0];
    assert.equal(pen.trace, "c");
    assert.deepEqual(pen.chunks, ["c_llevar"]);
    assert.deepEqual(pen.codes, ["M:TOGO"]);
    assert.equal(pen.reason, "comprehension_mismatch");
    // The line again, slower and in the customer's voice, after the stamp; then the answer it wanted
    await until("almost drill", () => engine.card.value?.prompt === "A tea.");
    const said = calls.slice(from).filter((c) => c.mod === "Speaker" && c.name === "speak").map((c) => [c.args[0], c.args[1], c.args[3]]);
    assert.deepEqual(said.slice(0, 3), [
      ["¿Para aquí o para llevar?", said[0][1], "Puck"],
      ["¿Para aquí o para llevar?", 0.85, "Puck"],
      ["para llevar, por favor", 0.9, "Aoede"],
    ]);
    assert.equal(stampWhenRepeated, "missed", "the stamp shows before the line is said again");
    assert.ok(calls.slice(from).some((c) => c.mod === "Stage" && c.name === "setDuo" && c.args[1] === "julio"));

    // An almost: no penalty, the better answer said
    await until("almost stamp", () => engine.card.value?.stamp === "almost");
    assert.equal(engine.card.value.title, "Almost");
    assert.equal(engine.card.value.answer, "un té, por favor");
    assert.equal(posted("/api/srs/penalty", from).length, 1);

    // Nothing heard: no stamp, no answer, no penalty
    await until("unheard", () => engine.card.value?.title === "Didn’t catch that");
    assert.equal(engine.card.value.stamp, null);
    assert.equal(engine.card.value.answer, null);
    assert.equal(posted("/api/srs/penalty", from).length, 1);

    // The exchange, straight in (no invitation), its turn skipped
    await until("exchange listening", () => engine.card.kind === "miniRoleplay" && engine.mic === "listening");
    assert.equal(seen.slice(-2).includes("offer"), false);
    engine.skipTurnTapped();
    await until("skipped", () => engine.card.value?.note === "Skipped");
    assert.equal(engine.card.value.answer, "no, gracias");
    assert.equal(engine.card.value.showNpcText, true);
    await until("fin", () => engine.card.kind === "fin");
    const rec = posted("/api/replay/record", from).find((r) => r.kind === "exchange_turn");
    assert.equal(rec.answer.skipped, true);
    assert.equal(rec.label, "Turn 1 of 1");
    assert.deepEqual(posted("/api/stage/done", from).at(-1), { scene: "cafe", stage: "xch:x1" });
    assert.equal(graded["cafe:xch:x1:t1"], undefined);

    // Missed cards came back two cards later (twice at most); the clip was played once for its two questions
    assert.deepEqual(ended, [
      "Reply · in Spanish:missed", "translate:almost", "listen:Didn’t catch that",
      "Reply · in Spanish:missed", "Listen · 1 of 2:right", "Listen · 2 of 2:right", "listen:right",
      "Reply · in Spanish:missed",
    ]);
    assert.equal(calls.slice(from).filter((c) => c.mod === "Speaker" && c.args[0] === "Un café.").length, 1);
    assert.equal(graded["cafe:sr1"], 3);
    assert.equal(raw(engine.carry).length, 0);
  } finally {
    offEnded();
    calls.push = push;
    Object.defineProperty(debug, "auto", { value: "right", writable: true, configurable: true, enumerable: true });
    engine.show("home");
    API.handler = async (method, path, payload) => handler(method, path, payload);
  }
});

test("model types", () => {
  const a = new Activity({ type: "translate", item: { id: "x" }, load_c: 2, budget: 4 });
  assert.equal(a.load, 2);
  assert.equal(a.budget, 4);
  assert.equal(a.mode, "mini");
  assert.ok(a.same(new Activity({ type: "translate", item: { id: "x" } })));
  assert.equal(StateCard.from({ facts: [{ label: "" }] }), null);
  const sc = StateCard.from({ title: "Plan", facts: [{ slot: "drink", label: "Coffee", icon: "" }], changed_slots: [] }, ["drink"]);
  assert.equal(sc.facts[0].id, "facts:drink:0");
  assert.equal(sc.facts[0].changed, true);
  assert.equal(sc.facts[0].icon, null);
  assert.equal(Listening.forEntry(4, 10, { challenge: "stretch" }, false).level, 3);
  assert.equal(Listening.forEntry(null, 10, {}, false).label("café"), "Sounds of the café");
  assert.equal(Listening.forConversation({ budget_c: 8 }).label("café"), "Busy café · quicker");
  assert.equal(Cast.sceneName("park", "A walk in the park"), "A walk");
  assert.equal(Cast.guest("cafe", { guest: "carmen" }), "carmen");
  assert.equal(Cast.characterForVoice("Puck"), "julio");
  assert.deepEqual([...LessonInfo.openIDs(lessons.map((l) => new LessonInfo(l)))].sort(), ["l1"]);
});
