// Habla without the microphone: a practice session against the app's own local backend (LocalAPI:
// the feed, pacing, lessons, FSRS and the progress store), with typed answers where the app would
// transcribe speech. The session loop is the one in Engine.runFeed: intro cards, drills, the
// missed phrase straight back on its own, a missed card again two cards later, scripted exchanges
// and listening conversations.
//
// Not the app: speech recognition (the typed or scripted text is the transcript), the voice, and
// the cloud. An answer that is word for word an authored one is graded as on the phone; anything
// else is graded by LocalAPI.localGrade instead of the cloud judge, and an open conversation
// (which the cloud runs) is marked played without being played.
//
//   node web/tools/habla_cli.mjs [scene] [options]
//     --play              answer yourself (type the answer; empty = no answer, "?" = show it and miss)
//     --activities N      stop after N activities (default 80; 0 = until the unit is finished)
//     --accuracy P        scripted learner: chance of a right answer (default 0.9)
//     --seed N            scripted learner: random seed (default 1)
//     --per-day N         a new day starts every N activities (default 60; 0 = one long day, which
//                         stops new phrases at the app's daily limit)
//     --intro before|after   the "New phrases first" setting (default before = on)
//     --pace gentle|steady|quick, --challenge gentle|steady|stretch
//     --data DIR          keep progress in DIR/habla-progress.json (default: a fresh learner, thrown
//                         away afterwards)
//     --quiet             only the summary
//
// The scripted learner's random numbers come from a 64-bit linear congruential generator (Knuth's
// MMIX constants) seeded with seed + 42, the top 53 bits as a fraction: one seed, one session.
//
// Every activity is audited: each phrase it asks the learner to say or understand must have been
// shown to them first (its own intro card, or named on the card of the frame it fills), unless they
// have shown they know it already by saying it unprompted in an answer. Language in a conversation
// (the listening conversation, a role-play) is allowed to be new and is only reported. The exit
// status is 1 if any drill used a phrase that had not been introduced.

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import { LocalAPI } from "../js/local/LocalAPI.js";
import { SceneLibrary, LessonScene, LessonText } from "../js/local/Scene.js";
import { LocalStore } from "../js/local/Store.js";
import { memoryFiles } from "../js/local/Files.js";
import { VoiceBank } from "../js/local/VoiceBank.js";
import { SRS } from "../js/local/SRS.js";
import { LangLex } from "../js/local/LangLex.js";

const contentDir = fileURLToPath(new URL("../assets/content/", import.meta.url));
const argv = process.argv.slice(2);
function flag(name) { const i = argv.indexOf(name); if (i >= 0) { argv.splice(i, 1); return true; } return false; }
function option(name) {
  const i = argv.indexOf(name);
  if (i < 0 || i + 1 >= argv.length) return null;
  const v = argv[i + 1];
  argv.splice(i, 2);
  return v;
}
/** `Int("…")`: a whole number written in full, else null. */
const toInt = (s) => (s != null && /^[+-]?\d+$/.test(s) ? parseInt(s, 10) : null);
const toDouble = (s) => (s != null && s.trim() !== "" && Number.isFinite(Number(s)) ? Number(s) : null);
const play = flag("--play");
const quiet = flag("--quiet");
const limit = toInt(option("--activities") ?? "80") ?? 80;
const accuracy = toDouble(option("--accuracy") ?? "0.9") ?? 0.9;
const perDay = toInt(option("--per-day") ?? "60") ?? 60;
const seedText = option("--seed") ?? "1";
const seed = /^\+?\d+$/.test(seedText) ? BigInt(seedText) : 1n;
const introSetting = option("--intro") ?? "before";
const pace = option("--pace");
const challenge = option("--challenge");
const dataArg = option("--data");
const sceneKey = argv[0] ?? "cafe";

const MASK = (1n << 64n) - 1n;
let state = (seed + 42n) & MASK;
function next() {
  state = (state * 6364136223846793005n + 1442695040888963407n) & MASK;
  return Number(state >> 11n) / 2 ** 53;
}

const hub = {
  activeKey: "qwen",
  status() { return { key: "qwen", status: "ready", available: [{ key: "qwen", label: "none", installed: true }] }; },
  switchTo() {},
  preload() {},
  async transcribe() { return {}; },
  async transcribePartial() { return {}; },
};

/** No cloud: answers that are not word for word are graded on the device. */
const cloud = {
  lib: null,
  async post(p, body) {
    const sc = typeof body?.scene === "string" ? this.lib.scenes[body.scene] : null;
    if (p !== "/v1/grade" || sc == null || typeof body.item !== "string") throw new Error("offline");
    return LocalAPI.localGrade(sc, sc.getItemVariant(body.item, typeof body.variant_id === "string" ? body.variant_id : null),
      typeof body.transcript === "string" ? body.transcript : null);
  },
};

// ── The progress kept with --data (the store's tables as JSON)

const dataFile = dataArg == null ? null : path.join(dataArg, "habla-progress.json");
const pk = (...parts) => parts.join("\u0000");
function dumpTables(t) {
  return {
    version: 1,
    fsrs_cards: [...t.fsrs_cards.values()],
    micro_drills: [...t.micro_drills.values()],
    review_log: t.review_log,
    grade_cache: [...t.grade_cache.values()],
    settings: [...t.settings.entries()].map(([key, value]) => ({ key, value })),
    introduced: [...t.introduced.values()],
    stage_completions: [...t.stage_completions.values()],
    chunk_stats: [...t.chunk_stats.values()],
    encountered: [...t.encountered.values()],
    load_log: t.load_log,
    seq: t.seq,
  };
}
function loadTables(t, s) {
  const rows = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === "object") : []);
  for (const r of rows(s.fsrs_cards)) t.fsrs_cards.set(pk(r.node_id, r.trace), r);
  for (const r of rows(s.micro_drills)) t.micro_drills.set(pk(r.scene_key, r.chunk_id), r);
  t.review_log = rows(s.review_log);
  for (const r of rows(s.grade_cache)) t.grade_cache.set(r.cache_key, r);
  for (const r of rows(s.settings)) t.settings.set(r.key, r.value);
  for (const r of rows(s.introduced)) t.introduced.set(r.node_id, r);
  for (const r of rows(s.stage_completions)) t.stage_completions.set(pk(r.scene_key, r.stage_key), r);
  for (const r of rows(s.chunk_stats)) t.chunk_stats.set(pk(r.node_id, r.trace), r);
  for (const r of rows(s.encountered)) t.encountered.set(r.node_id, r);
  t.load_log = rows(s.load_log);
  t.seq = {
    review_log: Math.max(Number(s.seq?.review_log) || 0, ...t.review_log.map((r) => r.id ?? 0)),
    load_log: Math.max(Number(s.seq?.load_log) || 0, ...t.load_log.map((r) => r.id ?? 0)),
  };
}

let now = Date.now() / 1000;
const clock = () => now;
const store = await LocalStore.open(null, clock);
if (dataFile != null && fs.existsSync(dataFile)) loadTables(store.tables, JSON.parse(fs.readFileSync(dataFile, "utf8")));
function save() {
  if (dataFile == null) return;
  fs.mkdirSync(dataArg, { recursive: true });
  fs.writeFileSync(dataFile, JSON.stringify(dumpTables(store.tables)));
}
function exit(code) {
  save();
  process.exit(code);
}

const scenes = await SceneLibrary.load(contentDir, new LangLex());
const api = new LocalAPI({ hub, cloud, store, files: memoryFiles(), scenes, voices: new VoiceBank(null), sessionLog: null, clock, lexicon: new LangLex() });
cloud.lib = api.library;
const sc = api.library.scenes[sceneKey];
if (sc == null) { console.log(`unknown scene ${sceneKey}`); process.exit(2); }

const say = (s) => { if (!quiet) console.log(s); };
const name = (cid) => `“${sc.metas[cid]?.text ?? cid}”`;
const dict = (v) => (v != null && typeof v === "object" && !Array.isArray(v) ? v : {});
const strings = (v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : []);
const dicts = (v) => (Array.isArray(v) && v.every((x) => x != null && typeof x === "object" && !Array.isArray(x)) ? v : []);
const str = (v) => (typeof v === "string" ? v : null);
const text = (v) => (v == null ? "" : String(v));
const chars = (s) => [...s];

// ── The audit

/** Chunks the learner has been shown: on a card of their own, or named on a frame's card. */
const shown = new Set();
/** kind → lines. "question" kinds fail the run; "passing" ones (lines of a scripted scene the
 * learner only hears while doing something else) are reported. */
const problems = [];
let position = "";

function audit(what, chunks, trace, hard = true) {
  const L = api.learner();
  for (const cid of chunks) {
    const m = sc.metas[cid];
    if (m == null) continue;
    if (shown.has(cid)) continue;
    const why = m.startsFamiliar ? "a cognate never named on a card" : !m.speakable ? "only ever heard, never shown" : "never introduced";
    const planner = L.known(cid, trace) ? "the planner counts it as known" : "the planner knows it is new";
    const kind = (hard ? "" : "in passing: ") + why;
    const line = `${position} ${what} uses ${name(cid)} [${cid}] — ${why}; ${planner}`;
    problems.push({ hard, kind, line });
    say(`      ⚠︎ ${hard ? "NOT INTRODUCED" : "heard in passing"}: ${name(cid)} ${cid} (${why})`);
  }
}

const byText = {};
for (const id of Object.keys(sc.metas).sort()) {
  const k = LessonText.norm(sc.metas[id].text);
  if (!(k in byText)) byText[k] = id;
}

// ── Answering

let lines = null;
async function readLine() {
  if (lines == null) lines = readline.createInterface({ input: process.stdin, terminal: false })[Symbol.asyncIterator]();
  const r = await lines.next();
  return r.done ? "" : r.value;
}

async function ask(prompt, answer) {
  if (play) {
    process.stdout.write(`      ${prompt}\n      > `);
    const typed = (await readLine()).replace(/^[ \t]+|[ \t]+$/g, "");
    if (typed === "?") { console.log(`      answer: ${answer}`); return { text: "", gaveUp: true }; }
    return { text: typed, gaveUp: false };
  }
  return { text: next() < accuracy ? answer : "no sé", gaveUp: false };
}

const demonstrated = [];
async function grade(itemId, variant, transcript, task) {
  const before = api.learner();
  const g = dict(await api.post("/api/grade", {
    scene: sceneKey, item: itemId, variant_id: variant ?? null, transcript,
    onset_ms: 1500, quiet: false, task,
  }));
  // A phrase the answer showed the learner knows already: credited, and never needs a card
  const after = api.learner();
  // (said unprompted, or understood in a conversation before it had a card)
  for (const cid of Object.keys(sc.metas).sort()) {
    if (shown.has(cid) || !after.known(cid, "c") || before.known(cid, "c")) continue;
    shown.add(cid);
    demonstrated.push(cid);
    say(`      ✎ shown to be known already, no card needed: ${name(cid)}`);
  }
  return g;
}

const counts = new Map();
let graded = 0, right = 0;
const introsSeen = [];
let lessonsDone = [];

// ── The activities (Engine.runIntro / runDrill / playRail / runComprehension)

async function runIntro(a) {
  const ids = strings(a.chunk_ids);
  const cid = ids[0];
  const m = cid == null ? null : sc.metas[cid];
  if (m == null) return;
  const phrase = str(a.phrase) ?? m.text;
  const also = strings(a.also);
  const hearOnly = a.listen_only === true;
  say(`  ${position} NEW ${hearOnly ? "to recognise" : "to say"}   ${phrase}  =  ${str(a.english) ?? m.english}` + (also.length === 0 ? "" : `   (also: ${also.join(", ")})`));
  if (play && !hearOnly) await ask("say it:", phrase);
  // A frame and its first filler share a card
  const onCard = ids.filter((c) => sc.metas[c] != null);
  await api.post("/api/intro/seen", { chunks: onCard });
  for (const c of onCard) { shown.add(c); introsSeen.push(c); }
  // What the card named besides its own phrase: the example in the slot and the "also works with" words
  const whole = " " + LessonText.norm(phrase) + " ";
  for (const slot of m.slots) {
    for (const f of sc.fillers[slot] ?? []) {
      const fm = sc.metas[f];
      if (fm == null) continue;
      if (whole.includes(" " + LessonText.norm(fm.text) + " ")) shown.add(f);
    }
  }
  for (const t of also) { const f = byText[LessonText.norm(t)]; if (f != null) shown.add(f); }
}

/** What a character says in a drill (a clip, a cue, a scripted exchange): every phrase of it must
 * have been shown. Only listening conversations and open role-plays may carry new language. */
const auditHeard = (what, chunks) => audit(what, chunks, "c");

// What the session was made of
let spoken = 0, spokenMulti = 0, soloFirst = 0, soloRepair = 0;
const soloLate = [];
const solosPer = new Map();
let heardChecks = 0, heardQuestions = 0;
let multiTurn = 0, exchangeTurns = 0;

/** A pivot: both beats, one after the other (Engine plays beat 2 straight after beat 1). */
async function runPivot(a) {
  const [missed1, repair1] = await runDrill(a);
  const s2 = a.item != null ? dict(a.item).step2 : undefined;
  if (s2 == null || typeof s2 !== "object" || Array.isArray(s2)) return [missed1, repair1];
  const b2 = { ...a, item: s2, type: "pivot" };
  const [missed2, repair2] = await runDrill(b2, 2);
  return [missed1 || missed2, repair1 ?? repair2];
}

async function runDrill(a, beat = 1) {
  const item = dict(a.item);
  const type = str(a.type) ?? "";
  const prod = SRS.kind(item) === "prod";
  const trace = prod ? "p" : "c";
  const id = SRS.id(item);
  const chunks = SRS.chunkIds(item).filter((c) => sc.chunks[c] != null);
  const cue = dict(a.cue);
  const coupled = prod && LessonScene.isCoupled(item);
  const heard = type === "reply" ? str(cue.text_es) : coupled ? str(item.cue_es) : (prod ? null : str(item.text_es));
  const key = str(prod ? item.target_es : item.english_gloss) ?? "";
  const prompt = type === "listen" ? "What did they say?" : (str(item.question_en !== undefined ? item.question_en : item.prompt_en) ?? "");
  const tag = a.aid === "repair" ? "again, alone" : (str(a.reason) ?? "");
  const label = beat > 1 ? `  …beat ${beat}` : type;
  say(`  ${position} ${chars(label).slice(0, 9).join("").padEnd(9)} ${heard != null ? `🔊 ${heard}  ` : ""}${prod ? `→ ${key}` : `= ${key}`}   [${tag}]`);
  audit(type, chunks, trace);
  if (type === "reply") audit("reply cue", strings(cue.chunk_ids), "c");
  if (coupled) auditHeard(`${type} cue`, LessonScene.tapHeardChunks(item).filter((c) => sc.chunks[c] != null));
  if (type === "hear_check") auditHeard("clip", LessonScene.tapCarrierChunks(item).filter((c) => sc.chunks[c] != null));
  if (prod) {
    spoken += 1;
    if (chunks.length >= 2) spokenMulti += 1;
    else if (chunks.length > 0) {
      const c = chunks[0];
      if (a.aid === "repair") soloRepair += 1;
      else if (api.learner().fresh(c, "p")) { soloFirst += 1; solosPer.set(c, (solosPer.get(c) ?? 0) + 1); }
      else { soloLate.push(`${position} ${type} ${name(c)}`); solosPer.set(c, (solosPer.get(c) ?? 0) + 1); }
    }
  } else if (type === "hear_check" && beat === 1) { heardChecks += 1; heardQuestions += 1; }

  const { text: answered, gaveUp } = await ask(prompt + (heard != null ? `  🔊 ${heard}` : ""), key);
  const g = gaveUp ? { verdict: "red" } : await grade(id, item.active_variant_id, answered, type);
  const verdict = str(g.verdict) ?? "red";
  graded += 1;
  if (verdict !== "red") {
    right += 1;
    if (play) console.log(`      ✓ ${verdict === "green" ? "right" : "almost"}: ${key}`);
    // More questions about the same clip (Engine asks them without playing it again)
    if (type === "hear_check" && beat === 1) {
      for (const q of dicts(item.followups)) {
        heardQuestions += 1;
        const qid = SRS.id(q), answer = str(q.english_gloss) ?? "";
        say(`        ? ${text(q.question_en)}  = ${answer}`);
        audit("clip question", SRS.chunkIds(q).filter((c) => sc.chunks[c] != null), "c");
        const { text: t, gaveUp: gave } = await ask(text(q.question_en), answer);
        const gq = gave ? { verdict: "red" } : await grade(qid, null, t, "hear_check");
        graded += 1;
        if (str(gq.verdict) !== "red") right += 1;
        else {
          say(`        ✗ missed (answered “${t}”)`);
          await api.post("/api/srs/penalty", { scene: sceneKey, item: qid, trace: "c", codes: strings(q.meaning_codes), load_weight: 1.0, task: "hear_check" });
        }
      }
    }
    return [false, null];
  }
  say(`      ✗ missed (answered “${answered}”)` + (play ? `  answer: ${key}` : ""));
  if (g.reason === "no_speech") return [true, null];
  const failed = strings(g.failed);
  const r = dict(await api.post("/api/srs/penalty", {
    scene: sceneKey, item: id, variant_id: item.active_variant_id ?? null, trace,
    codes: failed.length === 0 ? strings(item.meaning_codes) : failed,
    load_weight: item.complexity === 1 ? 0.6 : 1.0, transcript: answered, task: type,
    reason: g.reason ?? null,
  }));
  if (g.reason === "comprehension_mismatch") say("      ✗ (did not follow what was said: listening takes the miss)");
  const repair = r.repair != null && typeof r.repair === "object" && !Array.isArray(r.repair) ? r.repair : null;
  return [true, repair?.type != null ? repair : null];
}

async function runMiniRoleplay(a) {
  const rail = dict(a.mini_roleplay);
  const rid = str(rail.id) ?? "";
  const practice = a.practice === true;
  multiTurn += 1;
  say(`  ${position} ${practice ? "EXCHANGE" : "MINI ROLE-PLAY"}${a.is_capstone === true ? " (lesson capstone)" : ""}  ${text(rail.title)}`);
  for (const t of dicts(rail.turns)) {
    const tid = str(t.id) ?? "";
    const target = str(t.target_es) ?? "";
    const item = sc.getItemVariant(tid);
    say(`      🔊 ${text(t.npc_es)}   ${text(t.prompt_en)}  → ${target}`);
    audit("exchange line to follow", strings(t.npc_chunks), "c");
    const said = SRS.chunkIds(item).filter((c) => sc.chunks[c] != null);
    audit("exchange answer", said, "p");
    exchangeTurns += 1;
    spoken += 1;
    if (said.length >= 2) spokenMulti += 1; else if (said.length > 0) soloLate.push(`${position} exchange turn ${name(said[0])}`);
    for (let attempt = 0; attempt < 3; attempt++) {
      const { text: answered, gaveUp } = await ask(text(t.prompt_en), target);
      const g = gaveUp ? { verdict: "red" } : await grade(tid, null, answered, "mini_roleplay");
      graded += 1;
      if (str(g.verdict) !== "red") { right += 1; break; }
      say(`      ✗ missed (answered “${answered}”)${attempt === 2 ? ", moving on" : ", again"}`);
    }
  }
  const closing = str(rail.closing_es);
  if (closing != null) {
    say(`      🔊 ${closing}`);
    audit("exchange closing line", strings(rail.closing_chunks), "c");
  }
  await api.post("/api/stage/done", { scene: sceneKey, stage: `${practice ? "xch" : "rail"}:${rid}` });
}

async function runComprehension(a) {
  const conv = dict(a.conversation);
  const cid = str(conv.id) ?? "";
  multiTurn += 1;
  say(`  ${position} LISTENING CONVERSATION  ${text(conv.title)}`);
  for (const l of dicts(conv.lines)) {
    say(`      🔊 ${text(l.speaker)}: ${text(l.text_es)}`);
    audit("listening conversation line", strings(l.chunk_ids), "c", false);
  }
  for (const q of dicts(conv.questions)) {
    const qid = str(q.id) ?? "";
    const answer = str(q.answer_en) ?? "";
    say(`      ? ${text(q.prompt_en)}  = ${answer}`);
    audit("listening question", strings(q.chunk_ids), "c", false);
    const { text: answered, gaveUp } = await ask(text(q.prompt_en), answer);
    const g = gaveUp ? { verdict: "red" } : await grade(qid, null, answered, "comprehension");
    graded += 1;
    if (str(g.verdict) !== "red") right += 1; else say(`      ✗ missed (answered “${answered}”)`);
  }
  await api.post("/api/stage/done", { scene: sceneKey, stage: `conv:${cid}` });
}

async function runMicroExchange(a) {
  const mx = dict(a.micro_exchange);
  const mid = str(mx.id) ?? "";
  multiTurn += 1;
  say(`  ${position} MICRO-EXCHANGE  ${text(mx.title)} — needs the cloud: checked, marked played, not played`);
  // What it asks the learner to say must have been taught; what the character says may be new
  audit("micro-exchange answer", strings(mx.required_chunks).filter((c) => sc.chunks[c] != null), "p");
  audit("micro-exchange line to follow", strings(mx.cue_chunks).filter((c) => sc.chunks[c] != null), "c", false);
  await api.post("/api/stage/done", { scene: sceneKey, stage: `mx:${mid}` });
}

async function runRoleplay(a) {
  const mode = str(a.mode) ?? "mini";
  const mission = a.mission != null && typeof a.mission === "object" ? a.mission : null;
  multiTurn += 1;
  say(`  ${position} CONVERSATION (${mode})${mission != null ? ` mission: ${text(mission.title)}` : ""} — needs the cloud: marked played, not played`);
  await api.post("/api/stage/done", { scene: sceneKey, stage: mode });
  const mid = str(mission?.id);
  if (mid != null) await api.post("/api/stage/done", { scene: sceneKey, stage: `mission:${mid}` });
}

// ── The session (Engine.runFeed)

async function session() {
  const settings = { scene: sceneKey, explainer_new: introSetting };
  if (pace != null) settings.pace = pace;
  if (challenge != null) settings.challenge = challenge;
  await api.post("/api/settings", settings);

  // A learner with progress already: what they know counts as shown
  const start = api.learner();
  for (const cid of Object.keys(sc.metas)) if (start.known(cid, "c") && !(sc.metas[cid]?.startsFamiliar ?? false)) shown.add(cid);
  for (const cid of start.introduced) {
    const m = sc.metas[cid];
    if (m == null) continue;
    for (const slot of m.slots) for (const f of sc.fillers[slot] ?? []) if (sc.metas[f]?.startsFamiliar === true) shown.add(f);
  }
  console.log(`Habla · ${sceneKey} · ${play ? "you answer" : `scripted learner, ${Math.trunc(accuracy * 100)}% right, seed ${seed}`} · New phrases first: ${introSetting === "before" ? "on" : "off"}`
    + (shown.size === 0 ? " · new learner" : ` · ${shown.size} phrases already met`));

  let batch = 0, number = 0, day = 1;
  const recent = [];
  let carry = [];
  const tries = new Map();
  let lastLesson = "";
  const ident = (a) => (str(a.type) ?? "") + "|" + SRS.id(dict(a.item)) + strings(a.chunk_ids).join("");
  const multi = ["roleplay", "mini_roleplay", "comprehension", "micro_exchange"];

  feeds: for (;;) {
    const feed = dict(await api.get("/api/feed", { scene: sceneKey, n: "6", batch: String(batch), exclude: recent.slice(-6).join(",") }));
    const queue = Array.isArray(feed.activities) ? dicts(feed.activities).slice() : [];
    for (const c of carry) {
      for (let i = queue.length - 1; i >= 0; i--) if (ident(queue[i]) === ident(c)) queue.splice(i, 1);
      queue.splice(Math.min(2, queue.length), 0, c);
    }
    carry = [];
    const active = feed.active_lesson != null && typeof feed.active_lesson === "object" ? feed.active_lesson : null;
    const lessonLabel = active == null ? "" : active.all_done === true ? "Review (unit finished)" : `Lesson ${active.number ?? "?"}: ${active.title ?? ""}`;
    if (lessonLabel !== lastLesson) { say(`\n── ${lessonLabel} ──`); lastLesson = lessonLabel; }
    if (queue.length === 0) { say("  (nothing to practise)"); break; }
    if (active?.all_done === true && limit === 0) break;

    while (queue.length > 0) {
      if (limit > 0 && number >= limit) break feeds;
      const a = queue.shift();
      number += 1;
      now += 12;
      if (perDay > 0 && number % perDay === 0) {
        now += 86400 - perDay * 12;
        day += 1;
        say(`\n═══ day ${day} ═══`);
      }
      position = `${String(number).padStart(3)}.`;
      const type = str(a.type) ?? "";
      counts.set(type, (counts.get(type) ?? 0) + 1);
      let missed = false;
      switch (type) {
        case "intro": await runIntro(a); break;
        case "roleplay": await runRoleplay(a); break;
        case "mini_roleplay": await runMiniRoleplay(a); break;
        case "comprehension": await runComprehension(a); break;
        case "micro_exchange": await runMicroExchange(a); break;
        default: {
          if (type === "pivot") multiTurn += 1;
          const [m, repair] = type === "pivot" ? await runPivot(a) : await runDrill(a);
          missed = m;
          if (repair != null && a.aid !== "repair" && (tries.get(ident(a)) ?? 0) === 0) queue.unshift(repair);
        }
      }
      const id = SRS.id(dict(a.item));
      if (id !== "") recent.push(id);
      if (missed) {
        // No retry screen: the card comes back two cards later, twice at most
        tries.set(ident(a), (tries.get(ident(a)) ?? 0) + 1);
        if (tries.get(ident(a)) <= 2) {
          if (queue.filter((q) => !multi.includes(str(q.type) ?? "")).length >= 2) queue.splice(2, 0, a); else carry.push(a);
        }
      } else {
        tries.delete(ident(a));
      }
      // A lesson completed: the learner moves on, and the next lesson's feed starts afresh
      const lesson = dict(await api.get("/api/lesson", { scene: sceneKey }));
      const done = dicts(lesson.lessons).filter((l) => l.status === "completed").map((l) => str(l.id)).filter((x) => x != null);
      const fresh = done.find((l) => !lessonsDone.includes(l));
      if (fresh != null) {
        lessonsDone = done;
        say(`  ★ lesson completed: ${fresh}`);
        batch = -1;
        carry = [];
        break;
      }
    }
    batch += 1;
  }

  // ── Summary
  console.log("\n── Summary ──");
  console.log(`activities: ${number}  (` + [...counts.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => `${k} ${v}`).join(", ") + ")");
  console.log(`answers graded: ${graded}, right or nearly: ${right}`);
  console.log(`phrases introduced on a card: ${introsSeen.length}   lessons completed: ${lessonsDone.length === 0 ? "none" : lessonsDone.join(", ")}`);
  const pct = (a, b) => (b === 0 ? "–" : `${Math.round((a / b) * 100)}%`);
  const practised = number - (counts.get("intro") ?? 0);
  console.log("\nwhat the practice was made of:");
  console.log(`  spoken answers: ${spoken}, of which a full line (2+ phrases): ${spokenMulti} (${pct(spokenMulti, spoken)})`);
  console.log(`  one phrase on its own: first drill ${soloFirst}, straight after a miss ${soloRepair}, any other time ${soloLate.length}`);
  for (const l of soloLate.slice(0, 12)) console.log(`    ${l}`);
  console.log(`  most drills alone for one phrase: ${solosPer.size === 0 ? 0 : Math.max(...solosPer.values())}`);
  console.log(`  multi-turn activities: ${multiTurn} of ${practised} (${pct(multiTurn, practised)}), ${exchangeTurns} exchange turns spoken`);
  console.log(`  listening clips: ${heardChecks}, questions asked about them: ${heardQuestions}`);
  const hard = problems.filter((p) => p.hard), soft = problems.filter((p) => !p.hard);
  const report = (list) => {
    const seen = new Set();
    for (const kind of [...new Set(list.map((p) => p.kind))].sort()) {
      const ls = list.filter((p) => p.kind === kind).map((p) => p.line);
      console.log(`  ${kind}: ${ls.length}`);
      for (const l of ls) {
        const k = chars(l).slice(5).join("");
        if (seen.has(k)) continue;
        seen.add(k);
        console.log(`    ${l}`);
      }
    }
  };
  console.log(`phrases the learner showed they knew before any card (credited, no card needed): ${demonstrated.length}` + (demonstrated.length === 0 ? "" : "  " + demonstrated.map(name).join(", ")));
  console.log(`\ndrills using a phrase before it was introduced: ${hard.length}`);
  report(hard);
  console.log(`new language met in conversations (allowed): ${soft.length}`);
  report(soft);
  console.log(hard.length === 0 ? "\nPASS: every drill used only phrases already introduced." : `\nFAIL: ${hard.length} uses of a phrase that had not been introduced.`);
  exit(hard.length === 0 ? 0 : 1);
}

try {
  await session();
} catch (e) {
  console.log(`ERROR ${e?.stack ?? e}`);
  exit(2);
}
