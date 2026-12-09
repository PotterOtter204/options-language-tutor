import { API, plain } from "./API.js";
import { Recorder, Speaker, Ambience } from "./Audio.js";
import { Stage } from "./Stage.js";
import { Pacing } from "./local/Pacing.js";
import { VoiceBank } from "./local/VoiceBank.js";
import { reactive, raw } from "./reactive.js";
import { exists, str, num, int, bool, arr, strs, dict } from "./json.js";
import { APIError, CancellationError } from "./errors.js";
import { Task, sleep, nap } from "./task.js";

// Names that differ from a plain reading of the model types:
//   Cast.characterForVoice(voice)   the second `character` (by recorded voice)
//   Engine.sayAs(who, text, rate)    the second `say` (a line said by `who`)
//   StateCard.from(j, changed) and ActiveLesson.from(j)   the initialisers that can give nothing (null)
// The engine's flows take the task they run in as their first argument: work that belongs to a
// cancelled flow stops at its next check, and never touches the page again.

// MARK: - helpers

/** A value of a loose JSON payload by keys and indexes (`j["a"][0]["b"]`); undefined when missing. */
function at(j, ...path) {
  let v = j;
  for (const k of path) {
    if (typeof k === "number") {
      v = Array.isArray(v) && k >= 0 && k < v.length ? v[k] : undefined;
    } else {
      v = v !== null && typeof v === "object" && !Array.isArray(v) && Object.prototype.hasOwnProperty.call(v, k) ? v[k] : undefined;
    }
    if (v === undefined) return undefined;
  }
  return v;
}

/** `CACurrentMediaTime()`: seconds. */
const mediaTime = () => (typeof performance !== "undefined" ? performance.now() : Date.now()) / 1000;
/** A `ContinuousClock` instant: milliseconds. */
const clockNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

function uuid() {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  // Pages served over plain http on a local network have no randomUUID
  const b = new Uint8Array(16);
  if (c && typeof c.getRandomValues === "function") c.getRandomValues(b);
  else for (let i = 0; i < 16; i++) b[i] = Math.floor(Math.random() * 256);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`.toUpperCase();
}

/** A copy of a value on the page, so changing it changes nothing shown until it is put back. */
function copyValue(v) {
  v = raw(v);
  if (v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(copyValue);
  if (v instanceof Set) return new Set(v);
  const p = Object.getPrototypeOf(v);
  if (p === Object.prototype || p === null || v.constructor?.observable === true) {
    const out = Object.create(p);
    for (const k of Object.keys(v)) out[k] = copyValue(v[k]);
    return out;
  }
  return v;
}

/** A request body as the backend takes it: nothing reactive in it, and nil sent as null. */
function bare(v) {
  if (v === undefined) return null;
  if (v === null || typeof v !== "object") return v;
  const r = raw(v);
  if (r !== v) return r;
  if (Array.isArray(v)) return v.map(bare);
  if (Object.getPrototypeOf(v) === Object.prototype) {
    const o = {};
    for (const k of Object.keys(v)) o[k] = bare(v[k]);
    return o;
  }
  return v;
}

/** `API.get`, checking the flow's task before and after the call. */
async function get(t, path, query = {}) {
  t?.check();
  const out = await API.get(path, query);
  t?.check();
  return out;
}

/** `API.post`, checking the flow's task before and after the call. */
async function post(t, path, body) {
  t?.check();
  const out = await API.post(path, bare(body));
  t?.check();
  return out;
}

const message = (e) => (e && typeof e.message === "string" ? e.message : String(e));

function sameFields(a, b, keys) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  return keys.every((k) => a[k] === b[k]);
}

function setsEqual(a, b) {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

// Debug hooks, from the page address, read once.
//   ?auto=right|wrong  answers each turn without the microphone
//   ?talk=1            opens the scene's conversation at launch
//   ?test=a,b          opens a test lesson of those question types at launch
//   ?choose=N          takes choice N on every card that waits for one, after a moment
//   ?scene=key         opens that scene at launch
//   ?replay=1|N        opens the session replay page at launch, or after N seconds
function readDebug() {
  let q = null;
  try {
    if (typeof location !== "undefined" && typeof location.search === "string") q = new URLSearchParams(location.search);
  } catch {
    q = null;
  }
  const has = (k) => (q ? q.has(k) : false);
  const val = (k) => (q ? q.get(k) : null);
  const choose = val("choose");
  return {
    auto: has("auto") ? val("auto") : null,
    talk: has("talk"),
    test: has("test") ? val("test") : null,
    choose: choose != null && /^[+-]?\d+$/.test(choose) ? parseInt(choose, 10) : null,
    scene: has("scene") ? val("scene") : null,
    replay: has("replay") ? val("replay") : null,
  };
}

/** The debug hooks in effect (tests may change them before driving the engine). */
export const debug = readDebug();

// MARK: - what is on the page

/** One entry in the feed, as the server planned it. */
export class Activity {
  static observable = true;

  constructor(j) {
    this.id = uuid();
    /** The entry exactly as it was served (with the planner's reasons, when it sends them): what
     *  session replay stores. */
    this.raw = j ?? null;
    /** The entry's listening load and the learner's listening budget, as the feed planned it (for a
     *  coupled entry, its heard line); they set the listening conditions. */
    this.load = num(at(j, "load_c")) ?? num(at(j, "load")) ?? null;
    this.budget = num(at(j, "budget_c")) ?? num(at(j, "budget")) ?? null;
    /** intro · translate · listen · reply · roleplay */
    this.type = str(at(j, "type")) ?? "";
    this.item = at(j, "item") ?? null;
    this.chunkIDs = strs(at(j, "chunk_ids"));
    this.cue = at(j, "cue") ?? null;
    this.mode = str(at(j, "mode")) ?? "mini";
    /** An intro card for a frame: the frame filled with a phrase the learner already knows. */
    this.phrase = str(at(j, "phrase")) ?? null;
    this.english = str(at(j, "english")) ?? null;
    /** Familiar words the frame also takes (a one-line mention, no card of their own). */
    this.also = strs(at(j, "also"));
    /** An intro card for a phrase the learner only ever hears: read it and hear it, never say it. */
    this.listenOnly = bool(at(j, "listen_only")) ?? false;
    /** The missed phrase on its own, straight after a miss. */
    this.isRepair = str(at(j, "aid")) === "repair";
    /** A scripted exchange (`mini_roleplay`): title, brief, goal summary, turns and closing line. */
    this.miniRoleplay = at(j, "mini_roleplay") ?? null;
    /** A conversation to listen to, then questions about it (`comprehension`). */
    this.conversation = at(j, "conversation") ?? null;
    /** The mission card an open roleplay plays, if any. */
    this.mission = at(j, "mission") ?? null;
    /** A 2–3 turn slice of the roleplay (`micro_exchange`), entered mid-scene. */
    this.microExchange = at(j, "micro_exchange") ?? null;
    /** The lesson this activity belongs to (lesson scenes only). */
    this.lessonId = str(at(j, "lesson_id")) ?? null;
    /** The activity that completes its lesson. */
    this.isCapstone = bool(at(j, "is_capstone")) ?? false;
    /** A scripted exchange played as ordinary practice: no invitation before it, no card after. */
    this.isPractice = bool(at(j, "practice")) ?? false;
    this.tries = 0;
  }

  /** A whole scene rather than a single entry: never re-queued as a missed card. */
  get isScene() {
    return ["roleplay", "mini_roleplay", "comprehension", "micro_exchange"].includes(this.type);
  }

  /** Rung 2: the character says something unpredictable and the learner answers it from their
   *  plan (`state_reply`, `stance_react`, `answer_and_steer`). */
  static coupledTypes = new Set(["state_reply", "stance_react", "answer_and_steer"]);

  same(other) {
    if (this.type !== other.type) return false;
    if (exists(this.item) && exists(other.item)) return str(at(this.item, "id")) === str(at(other.item, "id"));
    return this.type === "intro" && this.chunkIDs[0] === other.chunkIDs[0];
  }
}

/** "right" | "almost" | "missed" */
export const Stamp = Object.freeze({ right: "right", almost: "almost", missed: "missed" });

/** One terse tag on the learner's pocket state card: "☕ Cappuccino", "Backup: cheese empanada". */
export class StateTag {
  static observable = true;

  constructor(id, slot, label, icon, changed) {
    this.id = id;
    this.slot = slot;
    this.label = label;
    this.icon = icon ?? null;
    /** The tag flipped since the last beat (a pivot's second beat): printed in vermilion. */
    this.changed = changed;
  }

  static equal(a, b) {
    return sameFields(a, b, ["id", "slot", "label", "icon", "changed"]);
  }
}

/** What the learner wants, thinks and still means to do, as tags rather than an English sentence
 *  to translate (CONTRACT §1). Shared by assemble, pivot, Rung 2 replies, micro-exchanges and missions. */
export class StateCard {
  static observable = true;

  constructor(j, changed = []) {
    const slots = new Set([...strs(at(j, "changed_slots")), ...changed]);
    const tags = (bucket) => {
      const out = [];
      arr(at(j, bucket)).forEach((t, i) => {
        const label = str(at(t, "label")) ?? "";
        if (label === "") return;
        const slot = str(at(t, "slot")) ?? "";
        const ic = str(at(t, "icon"));
        const icon = ic == null || ic === "" ? null : ic;
        out.push(new StateTag(`${bucket}:${slot}:${i}`, slot, label, icon, slot !== "" && slots.has(slot)));
      });
      return out;
    };
    this.title = str(at(j, "title")) ?? "";
    this.facts = tags("facts");
    this.stances = tags("stances");
    this.agenda = tags("agenda");
    this.changedSlots = slots;
  }

  /** null for a missing card, or one with nothing in it. `changed` adds slots to highlight on top of
   *  the card's own `changed_slots`. */
  static from(j, changed = []) {
    if (j === null || typeof j !== "object" || Array.isArray(j)) return null;
    const c = new StateCard(j, changed);
    return c.isEmpty ? null : c;
  }

  get isEmpty() {
    return this.facts.length === 0 && this.stances.length === 0 && this.agenda.length === 0;
  }

  /** Every tag's label, for timing how long the card takes to read. */
  get allLabels() {
    return [...this.facts, ...this.stances, ...this.agenda].map((t) => t.label).join(" ");
  }

  static equal(a, b) {
    if (a === b) return true;
    if (a == null || b == null) return false;
    const tagsEqual = (x, y) => x.length === y.length && x.every((t, i) => StateTag.equal(t, y[i]));
    return a.title === b.title && tagsEqual(a.facts, b.facts) && tagsEqual(a.stances, b.stances)
      && tagsEqual(a.agenda, b.agenda) && setsEqual(a.changedSlots, b.changedSlots);
  }
}

export class IntroCard {
  static observable = true;

  /** status: "hearing" | "saying" | "right" | "again" */
  constructor(phrase, english, note, status = "hearing", listenOnly = false) {
    this.phrase = phrase;
    this.english = english;
    this.note = note;
    this.status = status;
    /** A phrase to recognise, not to say: the card plays it and moves on. */
    this.listenOnly = listenOnly;
  }
}
IntroCard.Status = Object.freeze({ hearing: "hearing", saying: "saying", right: "right", again: "again" });

export class DrillCard {
  static observable = true;

  constructor(
    type, prompt, header = null, stateCard = null, instruction = "", cueEs = null, cueEn = null, coupled = false,
    hintLead = "", understood = false, misheard = false, stamp = null, title = null, said = "", answer = null,
    gloss = null, hints = [], speaker = null, conditions = null,
  ) {
    /** translate · listen · reply · hear_check · assemble · pivot · Rung 2 types */
    this.type = type;
    this.prompt = prompt;
    /** The entry's kind as its label reads ("Reply · in Spanish", "Switch · 2 of 2"); null: the default. */
    this.header = header;
    /** The learner's plan, in place of an English sentence to translate. */
    this.stateCard = stateCard;
    /** What to do with the plan, in a sentence, printed over it ("Marta asks you something.
     *  Answer from your plan."). Never the English of the answer on a Rung 2 entry. */
    this.instruction = instruction;
    /** Rung 2: the character's line, kept off the page until the answer (or a comprehension miss). */
    this.cueEs = cueEs;
    this.cueEn = cueEn;
    this.coupled = coupled;
    /** An English nudge shown with the first hint (Rung 2). */
    this.hintLead = hintLead;
    /** The character's line was understood though the Spanish went wrong. */
    this.understood = understood;
    /** The character's line was misunderstood (a comprehension miss). */
    this.misheard = misheard;
    this.stamp = stamp;
    this.title = title;
    this.said = said;
    /** The line this entry was about: the model answer, or what the character said. */
    this.answer = answer;
    this.gloss = gloss;
    /** Two levels of help, each giving away more than the last. */
    this.hints = hints;
    /** Who says the line when it isn't the scene's character (a customer in a hear check). */
    this.speaker = speaker;
    /** The listening conditions, when the line is heard in more than a quiet room ("Busy café · quicker"). */
    this.conditions = conditions;
  }

  get onStage() {
    return !["translate", "assemble", "pivot"].includes(this.type);
  }
}

export class Goal {
  static observable = true;

  constructor(id, label, done) {
    this.id = id;
    this.label = label;
    this.done = done;
  }
}

export class HintLine {
  static observable = true;

  /** kind: "line" | "gloss" | "tip" */
  constructor(kind, text) {
    this.id = uuid();
    this.kind = kind;
    this.text = text;
  }
}
HintLine.Kind = Object.freeze({ line: "line", gloss: "gloss", tip: "tip" });

export class RoleCard {
  static observable = true;

  constructor(goals = [], hint = [], rung = 0, missionTitle = "", missionBrief = "", missionKind = "Mission", stateCard = null) {
    this.goals = goals;
    this.hint = hint;
    this.rung = rung;
    /** The mission being played, shown above the goals (empty for an ordinary conversation). */
    this.missionTitle = missionTitle;
    this.missionBrief = missionBrief;
    /** "Mission" or "Micro-exchange", printed before the title. */
    this.missionKind = missionKind;
    /** The learner's plan for this conversation (Rungs 3 and 4). */
    this.stateCard = stateCard;
  }
}

/** The invitation before a conversation, a mission, a mini-roleplay or a listening conversation. */
export class OfferCard {
  static observable = true;

  constructor(kindLabel, title, brief = "", goals = [], primaryLabel = "Start", secondaryLabel = "Not now", stateCard = null) {
    this.kindLabel = kindLabel;
    this.title = title;
    this.brief = brief;
    this.goals = goals;
    this.primaryLabel = primaryLabel;
    this.secondaryLabel = secondaryLabel;
    /** The learner's plan for a micro-exchange or mission. */
    this.stateCard = stateCard;
  }
}

/** One turn of a scripted exchange with the character. */
export class MiniRoleplayCard {
  static observable = true;

  constructor(
    title, turnIndex, turnTotal, goals, npcEs, npcEn, showNpcText = false, promptEn = "", hintEn = "", hints = [],
    stamp = null, said = "", answer = null, note = null, attempt = 0, closing = null, closingEn = null,
  ) {
    this.title = title;
    this.turnIndex = turnIndex;
    this.turnTotal = turnTotal;
    this.goals = goals;
    this.npcEs = npcEs;
    this.npcEn = npcEn;
    /** The character's line stays unprinted until the first hint or the answer. */
    this.showNpcText = showNpcText;
    this.promptEn = promptEn;
    /** The nudge in English, shown with the first hint. */
    this.hintEn = hintEn;
    /** Two levels of help: the shape of the answer, then the answer. */
    this.hints = hints;
    this.stamp = stamp;
    this.said = said;
    this.answer = answer;
    /** A line about the result: "Try again", "Didn't catch that". */
    this.note = note;
    /** Earlier misses on this turn (the learner may skip after one). */
    this.attempt = attempt;
    /** The character's closing line, once every turn is done. */
    this.closing = closing;
    this.closingEn = closingEn;
  }
}

export class DialogueLine {
  static observable = true;

  constructor(id, speaker, role, textEs, englishGloss) {
    this.id = id;
    this.speaker = speaker;
    this.role = role;
    this.textEs = textEs;
    this.englishGloss = englishGloss;
  }

  get isNPC() {
    return this.role === "npc";
  }
}

/** A conversation to listen to, then questions about it answered in English. */
export class ComprehensionCard {
  static observable = true;

  /** phase: "listening" | "question" | "done" */
  constructor(
    phase = "listening", title, setting, lines, conditions = null, activeLineIndex = null, showTranscript = false,
    playbackDone = false, questionIndex = 0, questionTotal = 0, questionPrompt = "", evidenceLine = null, hints = [],
    stamp = null, said = "", answer = null, evidenceGloss = null, note = null, correct = 0,
  ) {
    this.phase = phase;
    this.title = title;
    this.setting = setting;
    this.lines = lines;
    /** The listening conditions it is heard in, when more than a quiet room ("Busy café · quicker"). */
    this.conditions = conditions;
    this.activeLineIndex = activeLineIndex;
    this.showTranscript = showTranscript;
    this.playbackDone = playbackDone;
    // question phase
    this.questionIndex = questionIndex;
    this.questionTotal = questionTotal;
    this.questionPrompt = questionPrompt;
    this.evidenceLine = evidenceLine;
    this.hints = hints;
    this.stamp = stamp;
    this.said = said;
    this.answer = answer;
    this.evidenceGloss = evidenceGloss;
    this.note = note;
    // done
    this.correct = correct;
  }

  get evidence() {
    const i = this.evidenceLine;
    return i != null && i >= 0 && i < this.lines.length ? this.lines[i] : null;
  }
}
ComprehensionCard.Phase = Object.freeze({ listening: "listening", question: "question", done: "done" });

/** A lesson just completed (or the whole unit). */
export class LessonDoneCard {
  static observable = true;

  constructor(number, title, nextTitle, unitDone, primaryLabel, secondaryLabel) {
    this.number = number;
    this.title = title;
    this.nextTitle = nextTitle ?? null;
    this.unitDone = unitDone;
    this.primaryLabel = primaryLabel;
    this.secondaryLabel = secondaryLabel;
  }
}

const LESSON_INFO_KEYS = [
  "id", "number", "title", "summary", "status", "chunksKnown", "chunksSettled", "chunksTotal", "comprehensionDone", "capstoneDone",
];

/** A lesson on the scene's roadmap. */
export class LessonInfo {
  static observable = true;

  constructor(j) {
    this.id = str(at(j, "id")) ?? "";
    this.number = int(at(j, "number")) ?? 0;
    this.title = str(at(j, "title")) ?? "";
    this.summary = str(at(j, "summary")) ?? "";
    /** completed · current · locked */
    this.status = str(at(j, "status")) ?? "locked";
    this.chunksKnown = int(at(j, "chunks_known")) ?? 0;
    this.chunksSettled = int(at(j, "chunks_settled")) ?? 0;
    this.chunksTotal = int(at(j, "chunks_total")) ?? 0;
    this.comprehensionDone = bool(at(j, "comprehension_done")) ?? false;
    this.capstoneDone = bool(at(j, "capstone_done")) ?? false;
  }

  get isCompleted() {
    return this.status === "completed";
  }

  get isCurrent() {
    return this.status === "current";
  }

  /** The lessons the learner may open: every one completed, the one being worked on, and the
   *  first not yet completed (which shows as locked while an earlier lesson is being revisited). */
  static openIDs(lessons) {
    const ids = new Set(lessons.filter((l) => l.status !== "locked").map((l) => l.id));
    const frontier = lessons.find((l) => !l.isCompleted);
    if (frontier) ids.add(frontier.id);
    return ids;
  }

  static equal(a, b) {
    return sameFields(a, b, LESSON_INFO_KEYS);
  }
}

const ACTIVE_LESSON_KEYS = ["id", "number", "title", "summary", "totalLessons", "chunksSettled", "chunksTotal", "allDone"];

/** The lesson the feed is working on. */
export class ActiveLesson {
  static observable = true;

  constructor(j) {
    this.id = str(at(j, "id")) ?? "";
    this.number = int(at(j, "number")) ?? 0;
    this.title = str(at(j, "title")) ?? "";
    this.summary = str(at(j, "summary")) ?? "";
    this.totalLessons = int(at(j, "total_lessons")) ?? 0;
    this.chunksSettled = int(at(j, "chunks_settled")) ?? 0;
    this.chunksTotal = int(at(j, "chunks_total")) ?? 0;
    this.allDone = bool(at(j, "all_done")) ?? false;
  }

  /** null when the payload names no lesson. */
  static from(j) {
    return str(at(j, "id")) == null ? null : new ActiveLesson(j);
  }

  static equal(a, b) {
    return sameFields(a, b, ACTIVE_LESSON_KEYS);
  }
}

/** A phrase a conversation needed, queued for practice after the learner gave up on it. */
export class NeededPhrase {
  static observable = true;

  constructor(id, es, en, isNew) {
    this.id = id;
    this.es = es;
    this.en = en;
    /** Never introduced: it gets its intro card first. */
    this.isNew = isNew;
  }
}

// Card:
//   { kind: "loading" } · { kind: "failed", value: String } · { kind: "intro", value: IntroCard }
//   { kind: "drill", value: DrillCard } · { kind: "offer", value: OfferCard } · { kind: "role", value: RoleCard }
//   { kind: "miniRoleplay", value: MiniRoleplayCard } · { kind: "comprehension", value: ComprehensionCard }
//   { kind: "lessonDone", value: LessonDoneCard } · { kind: "roleDone", title, phrases }
//   { kind: "practiseFirst", value: [NeededPhrase] }  the learner gave up on a conversation: what it
//                                                     needed, now queued in the feed
//   { kind: "testDone" }  the end of a test lesson: every question type picked has been shown
//   { kind: "fin" }
// Each card holds its own copy of its value: change a copy, then put it back.

/** A question type the test lesson can show on its own. */
export class TestKind {
  static observable = true;

  constructor(key, label, note) {
    this.key = key;
    this.label = label;
    this.note = note;
  }

  get id() {
    return this.key;
  }
}

/** "hidden" | "busy" | "listening" */
export const Mic = Object.freeze({ hidden: "hidden", busy: "busy", listening: "listening" });
/** "home" | "feed" | "almanac" | "settings" */
export const Screen = Object.freeze({ home: "home", feed: "feed", almanac: "almanac", settings: "settings" });

export class SceneInfo {
  static observable = true;

  constructor(key, title, passed, total, knownPhrases, totalPhrases, due, goals, lessons = [], activeLesson = null) {
    this.key = key;
    this.title = title;
    this.passed = passed;
    this.total = total;
    this.knownPhrases = knownPhrases;
    this.totalPhrases = totalPhrases;
    this.due = due;
    this.goals = goals;
    /** The lesson roadmap ([] for a scene without lessons). */
    this.lessons = lessons;
    this.activeLesson = activeLesson;
  }

  get id() {
    return this.key;
  }

  get name() {
    return Cast.sceneName(this.key, this.title);
  }
}

/** Who plays each scene. The stage has three characters so far; scenes without their own borrow one. */
export class Cast {
  /** { key, name } */
  static character(scene) {
    switch (scene) {
      case "cafe": return { key: "marta", name: "Marta" };
      case "restaurant": return { key: "carmen", name: "Carmen" };
      default: return { key: "julio", name: "Julio" };
    }
  }

  /** Each character's own recorded voice, so whoever is on the plate is the one heard. The same table
   *  is in scene_gen/render_voice.py (CAST_VOICES), which renders every line in its speaker's voice. */
  static voices = { marta: "Aoede", carmen: "Kore", julio: "Puck" };

  static voice(key) {
    return Object.prototype.hasOwnProperty.call(Cast.voices, key) ? Cast.voices[key] : VoiceBank.defaultVoice;
  }

  static isCast(key) {
    return Object.prototype.hasOwnProperty.call(Cast.voices, key);
  }

  /** The character a recorded voice belongs to (content written before lines named their speaker). */
  static characterForVoice(voice) {
    const hit = Object.entries(Cast.voices).find(([, v]) => v === voice);
    return hit ? hit[0] : null;
  }

  /** Who plays the customer in a listening conversation: the one the conversation names (picked to
   *  match how its questions speak of the customer, "he" or "she"), else a cast member other than the host. */
  static guest(scene, conversation = null) {
    const host = Cast.character(scene).key;
    const named = str(at(conversation, "guest"));
    if (named != null && Cast.isCast(named) && named !== host) return named;
    return host === "julio" ? "carmen" : "julio";
  }

  /** The room a scene is set in, for the listening conditions' label. */
  static place(scene) {
    const rooms = { cafe: "café", restaurant: "restaurant", market: "market", hotel: "lobby" };
    return Object.prototype.hasOwnProperty.call(rooms, scene) ? rooms[scene] : "room";
  }

  static sceneName(key, fallback) {
    const names = { cafe: "Café", restaurant: "Restaurant", market: "Market", hotel: "Hotel", directions: "Directions" };
    if (Object.prototype.hasOwnProperty.call(names, key)) return names[key];
    return fallback.split(" ").slice(0, 2).join(" ");
  }
}

/** The conditions a line is heard in: how fast it is spoken and how much of the room is heard under it.
 *  A second difficulty lever after the content itself. Pacing picks each entry so its load sits just under
 *  the learner's budget for that skill; the room left over is taken up here, so a line well within reach
 *  is heard quicker and in a busier room, while a stretch is heard slowly in a quiet one. A repair, a card
 *  coming back after a miss, and every replay are always clear. Challenge (Settings) shifts it a step;
 *  "Clear audio" turns it off. */
export class Listening {
  static observable = true;

  /** 0 clear and a little slow · 1 the room in the background · 2 a busy room, quicker · 3 a rush, fast */
  constructor(level) {
    this.level = level;
  }

  static rates = [0.92, 1.0, 1.07, 1.14];
  /** The room's volume under the voice (the voice plays at 1). */
  static volumes = [0, 0.14, 0.26, 0.4];

  get rate() {
    return Listening.rates[this.level];
  }

  get noise() {
    return Listening.volumes[this.level];
  }

  label(place) {
    switch (this.level) {
      case 1: return `Sounds of the ${place}`;
      case 2: return `Busy ${place} · quicker`;
      case 3: return "Rush hour · fast";
      default: return null;
    }
  }

  /** For an entry of `load` against the learner's `budget` (both from the feed). */
  static forEntry(load, budget, settings, fresh) {
    if (fresh || str(at(settings, "listening")) === "clear") return Listening.clear;
    if (load == null || budget == null || !(load > 0) || !(budget > 0)) return new Listening(1).shifted(settings);
    const r = load / budget;
    return new Listening(r >= 0.85 ? 0 : r >= 0.65 ? 1 : r >= 0.45 ? 2 : 3).shifted(settings);
  }

  /** For a whole conversation, which has no load of its own: by the learner's listening budget. */
  static forConversation(settings) {
    if (str(at(settings, "listening")) === "clear") return Listening.clear;
    const b = num(at(settings, "budget_c")) ?? Pacing.defaultBudget;
    return new Listening(b < 5 ? 0 : b < 7.5 ? 1 : b < 10 ? 2 : 3).shifted(settings);
  }

  shifted(settings) {
    const shifts = { gentle: -1, stretch: 1 };
    const c = str(at(settings, "challenge")) ?? "";
    const s = Object.prototype.hasOwnProperty.call(shifts, c) ? shifts[c] : 0;
    return new Listening(Math.max(0, Math.min(3, this.level + s)));
  }

  static equal(a, b) {
    return sameFields(a, b, ["level"]);
  }
}
Listening.clear = new Listening(0);

export class Turn {
  static observable = true;

  constructor(text = "", onsetMs = null, asr = null, error = false, skipped = false) {
    this.text = text;
    this.onsetMs = onsetMs ?? null;
    this.asr = asr ?? null;
    this.error = error;
    /** The learner skipped this turn of a scripted exchange. */
    this.skipped = skipped;
  }
}

/** What `wait()` returns when the learner skips a turn rather than answering it. */
const skipChoice = 9;

// MARK: - the engine

/** Runs the feed: one activity after another, each answered by speaking. The server decides what
 *  comes next and how it is graded. */
export class Engine {
  static observable = true;

  constructor() {
    // connection and content
    this.connecting = true;
    this.connectionError = null;
    this.status = null;
    this.settings = null;
    this.scenes = [];
    this.lesson = null;
    this.sceneKey = "cafe";
    this.screen = "home";
    /** A scene has been opened this session, so there is a feed to go back to. */
    this.entered = false;
    /** The session replay page is open (wide windows; see ReplayViews). */
    this.replayOpen = false;

    // lessons (scenes that have them)
    /** The lesson the learner picked; null follows the roadmap (the first lesson not completed). */
    this.selectedLessonId = null;
    this.lessons = [];
    this.activeLesson = null;

    // the page
    this.card = { kind: "loading" };
    this.number = 0;
    this.queue = [];
    this.stageVisible = false;
    /** the character's last line, shown under the plate on a wide window */
    this.caption = "";
    /** Who is speaking when two characters share the plate (a listening conversation); else null. */
    this.speakerName = null;

    // the test lesson
    /** A test lesson is showing: question types picked on the home page, played against a scratch
     *  copy of the learner's progress, so nothing in it is recorded. */
    this.previewing = false;
    this.testKinds = [];
    /** The scene the test lesson draws on: the first with a full unit. */
    this.testScene = "";
    /** The last thing open was a test lesson (the home page then opens at its list). */
    this.backFromTest = false;

    // the microphone
    this.mic = "hidden";
    this.liveText = "";
    this.liveSettled = false;
    this.canReplay = false;
    /** 0 none · 1 a nudge (counts at half weight) · 2 the answer (does not count) */
    this.hintLevel = 0;

    this.recorder = new Recorder();
    this.speaker = new Speaker();
    this.ambience = new Ambience();
    this.stage = Stage.shared;
    this.flow = null;
    this.live = null;
    this.side = null;
    this.pending = null;
    /** { stamp, epoch, asr } */
    this.settled = null;
    this.replay = null;
    /** The learner asked to hear the line again during this turn (a Rung 2 cue understood only on
     *  the replay is not credited as comprehension). */
    this.replayUsed = false;
    this.batch = 0;
    this.recent = [];
    this.carry = [];
    this.roleNPC = null;
    this.roleTip = null;
    /** The conversation under way, for giving up on it: null once it has ended. { session, mode, stuck } */
    this.roleLive = null;
    /** After giving up, the scene's conversation waits until the phrases it needed have had their
     *  practice (or a few batches have gone by). { scene, chunks: Set, batches } */
    this.offerHold = null;
    /** A lesson was just completed and the learner moved on: the next batch is planned afresh. */
    this.restartBatches = false;
    this.previewTypes = [];
    /** What the test lesson took over, put back when it ends. { scene, number } */
    this.beforePreview = null;
  }

  /** { key, name } */
  get cast() {
    return Cast.character(this.sceneKey);
  }

  get sceneName() {
    return Cast.sceneName(this.sceneKey, str(at(this.lesson, "title")) ?? "");
  }

  /** What the feed is called at the top of the page: the scene and lesson, or the test lesson. */
  get feedTitle() {
    return this.previewing ? "Test lesson" : this.sceneName + (this.lessonBadge === "" ? "" : " · " + this.lessonBadge);
  }

  get dueCount() {
    return int(at(this.lesson, "due_total")) ?? 0;
  }

  get showsDock() {
    const c = this.card;
    switch (c.kind) {
      case "intro": case "drill": case "role": case "miniRoleplay": return true;
      case "comprehension": return c.value.phase === "question";
      default: return false;
    }
  }

  /** "Lesson 2/5", "Review" once the unit is done, "" for a scene without lessons. */
  get lessonBadge() {
    const a = this.activeLesson;
    if (this.lessons.length === 0 || a == null) return "";
    return a.allDone ? "Review" : `Lesson ${a.number}/${a.totalLessons}`;
  }

  /** The help the current entry offers (a nudge, then the answer). */
  get currentHints() {
    const c = this.card;
    switch (c.kind) {
      case "drill": return c.value.hints;
      case "miniRoleplay": return c.value.answer == null ? c.value.hints : [];
      case "comprehension": return c.value.phase === "question" && c.value.answer == null ? c.value.hints : [];
      default: return [];
    }
  }

  lessonOpen(l, list) {
    return LessonInfo.openIDs(list).has(l.id);
  }

  // MARK: start-up and navigation

  async boot() {
    this.connecting = true;
    this.connectionError = null;
    this.stopTurn();
    this.endPreview();
    try {
      this.status = await API.get("/api/status", {});
      this.settings = at(this.status, "settings") ?? null;
      await this.loadScenes();
      this.connecting = false;
      this.number = int(at(this.status, "reviews_today")) ?? 0;
      const wanted = str(at(this.settings, "scene")) ?? "cafe";
      this.sceneKey = this.scenes.some((s) => s.key === wanted) ? wanted : (this.scenes[0]?.key ?? "cafe");
      this.stopTurn();
      this.entered = false;
      this.screen = "home";
      if (debug.scene != null) this.enter(debug.scene);
      // ?replay=1 opens the session replay page at launch; =N opens it after N seconds
      // (after a test lesson has been recorded, say)
      if (debug.replay != null) {
        const v = debug.replay.trim() === "" ? NaN : Number(debug.replay);
        const wait = Number.isFinite(v) && v > 1 ? v : 0;
        (async () => {
          await nap(null, wait);
          if (wait > 0) this.show("home");
          this.replayOpen = true;
        })();
      }
      if (debug.test != null) this.startTest(debug.test.split(",").filter((s) => s.length > 0));
      if (debug.talk) {
        this.enter(this.sceneKey);
        await this.refreshLesson(null);
        this.startConversation();
      }
    } catch (e) {
      this.connecting = false;
      this.connectionError = message(e);
    }
  }

  async loadScenes() {
    const list = arr(await API.get("/api/scenes", {}));
    this.scenes = list.map((s) => new SceneInfo(
      str(at(s, "key")) ?? "", str(at(s, "title")) ?? "",
      int(at(s, "items_passed")) ?? 0, int(at(s, "items_total")) ?? 0,
      int(at(s, "practised_chunks")) ?? 0, int(at(s, "total_chunks")) ?? 0,
      int(at(s, "due_count")) ?? 0, strs(at(s, "goals")),
      arr(at(s, "lessons")).map((l) => new LessonInfo(l)), ActiveLesson.from(at(s, "active_lesson")),
    ));
    this.testScene = (this.scenes.find((s) => s.lessons.length > 0) ?? this.scenes[0])?.key ?? "";
    let kinds = [];
    try {
      kinds = arr(at(await API.get("/api/preview", { scene: this.testScene }), "available"));
    } catch {
      kinds = [];
    }
    this.testKinds = kinds.flatMap((k) => {
      const key = str(at(k, "key"));
      return key == null ? [] : [new TestKind(key, str(at(k, "label")) ?? key, str(at(k, "note")) ?? "")];
    });
  }

  /** Open a scene and start its feed: on the lesson asked for, else where the roadmap has got to. */
  enter(key, lessonId = null) {
    lessonId = lessonId ?? null;
    this.stopTurn();
    this.endPreview();
    const known = key === this.sceneKey && this.lessons.length > 0
      ? this.lessons
      : (this.scenes.find((s) => s.key === key)?.lessons ?? []);
    // Asking for the lesson the roadmap is on anyway is following the roadmap
    const frontier = known.find((l) => !l.isCompleted)?.id ?? null;
    this.selectedLessonId = lessonId === frontier ? null : lessonId;
    if (key !== this.sceneKey || this.lessons.length === 0) {
      const info = this.scenes.find((s) => s.key === key);
      this.lessons = info?.lessons ?? [];
      this.activeLesson = info?.activeLesson ?? null;
    }
    const l = lessonId != null ? known.find((x) => x.id === lessonId) : undefined;
    const a = this.activeLesson;
    if (lessonId != null && l && a) {
      // The badge follows the choice at once, before the lesson has loaded
      this.activeLesson = ActiveLesson.from({
        id: l.id, number: l.number, title: l.title, summary: l.summary,
        total_lessons: a.totalLessons, chunks_settled: l.chunksSettled,
        chunks_total: l.chunksTotal, all_done: false,
      });
    }
    this.sceneKey = key;
    this.screen = "feed";
    this.entered = true;
    this.stage.setCharacter(this.cast.key);
    this.caption = "";
    this.batch = 0;
    this.recent = [];
    this.carry = [];
    this.queue = [];
    this.launch(async (t) => {
      this.card = { kind: "loading" };
      try { await post(t, "/api/settings", { scene: key }); } catch { /* as before */ }
      try { await post(t, "/api/replay/start", { scene: key, lesson: this.selectedLessonId, kind: "feed" }); } catch { /* as before */ }
      await this.refreshLesson(t);
      this.check(t);
      await this.runFeed(t);
    });
  }

  /** Open the session replay page: practice stops, as for any page that is not the feed. */
  openReplay() {
    if (this.screen === "feed") this.show(this.entered && !this.previewing ? "settings" : "home");
    this.replayOpen = true;
  }

  show(target) {
    if (target === this.screen) return;
    if (target === "feed") {
      this.screen = "feed";
      this.launch(async (t) => {
        this.card = { kind: "loading" };
        await this.refreshLesson(t);
        this.check(t);
        await this.runFeed(t);
      });
    } else {
      this.stopTurn();
      this.recorder.release();
      this.card = { kind: "loading" };
      this.screen = target;
      // Leaving a test lesson ends it: the pages are the learner's real progress again
      const wasTest = this.previewing;
      this.endPreview();
      (async () => {
        try { await this.loadScenes(); } catch { /* kept as it was */ }
        if (wasTest) {
          try { await this.refreshLesson(null); } catch { /* kept as it was */ }
        }
      })();
    }
  }

  // MARK: the test lesson

  /** Show one entry of each of `types` (see `testKinds`), in that order, without it counting. */
  startTest(types) {
    if (types.length === 0 || this.testScene === "") return;
    this.stopTurn();
    if (!this.previewing) {
      this.beforePreview = { scene: this.sceneKey, number: this.number };
      API.beginPreview();
      this.previewing = true;
    }
    this.previewTypes = [...types];
    this.sceneKey = this.testScene;
    this.selectedLessonId = null;
    this.lessons = [];
    this.activeLesson = null;
    this.screen = "feed";
    this.entered = true;
    this.stage.setCharacter(this.cast.key);
    this.caption = "";
    this.number = 0;
    this.queue = [];
    this.carry = [];
    this.recent = [];
    this.launch(async (t) => {
      this.card = { kind: "loading" };
      try { await post(t, "/api/replay/start", { scene: this.sceneKey, kind: "test", types: [...types] }); } catch { /* as before */ }
      await this.refreshLesson(t);
      this.check(t);
      await this.runTest(t);
    });
  }

  endPreview() {
    if (!this.previewing) {
      this.backFromTest = false;
      return;
    }
    this.backFromTest = true;
    this.previewing = false;
    API.endPreview();
    this.previewTypes = [];
    this.queue = [];
    const before = this.beforePreview;
    if (before) {
      this.sceneKey = before.scene;
      this.number = before.number;
    }
    this.beforePreview = null;
    // There is no feed to go back to: the next way in is the home page
    this.entered = false;
    const info = this.scenes.find((s) => s.key === this.sceneKey);
    this.lessons = info?.lessons ?? [];
    this.activeLesson = info?.activeLesson ?? null;
  }

  /** The entries of a test lesson, then its last card; "Again" there draws a fresh set. */
  async runTest(t, continuing = false) {
    let fresh = !continuing;
    while (true) {
      if (fresh) {
        const res = await get(t, "/api/preview", { scene: this.sceneKey, types: this.previewTypes.join(",") });
        this.check(t);
        this.queue = arr(at(res, "activities")).map((j) => new Activity(j));
        if (this.queue.length === 0) throw new APIError("There is nothing to show for those question types.");
        this.number = 0;
      }
      fresh = true;
      while (this.queue.length > 0) {
        const act = raw(this.queue.shift());
        this.number += 1;
        // A missed entry does not come back: each type is shown once
        await this.run(t, act);
        this.check(t);
      }
      this.showStage(false);
      this.mic = "hidden";
      this.card = { kind: "testDone" };
      if ((await this.wait(t)) === 2) {
        this.show("home");
        return;
      }
    }
  }

  /** Where a flow goes once a conversation is left part-way: on with the feed, or with the test lesson. */
  async resumeFeed(t) {
    if (this.previewing) await this.runTest(t, true);
    else await this.runFeed(t);
  }

  /** Leave the almanac or settings: back to the feed if one is open, else home. */
  done() {
    this.show(this.entered ? "feed" : "home");
  }

  /** Switch the feed to another lesson of this scene (null: back to where the roadmap has got to). */
  selectLesson(lessonId) {
    lessonId = lessonId ?? null;
    const frontier = this.lessons.find((l) => !l.isCompleted)?.id ?? null;
    const wanted = lessonId === frontier ? null : lessonId;
    // Already on it: nothing to restart
    if (this.screen === "feed" && this.entered && wanted === (this.selectedLessonId ?? null)) return;
    this.enter(this.sceneKey, lessonId);
  }

  /** The help ladder on a drill, a mini-roleplay turn or a comprehension question. */
  hintTapped() {
    if (!(this.mic === "listening" && this.hintLevel < 2 && this.currentHints.length > 0)) return;
    this.hintLevel += 1;
    const c = this.card;
    if (c.kind === "drill") {
      const d = c.value;
      if ((d.type === "listen" || d.type === "hear_check") && d.hints.length > 0) this.caption = d.hints[0];
    } else if (c.kind === "miniRoleplay") {
      const m = copyValue(c.value);
      // The first hint prints what the character said
      m.showNpcText = true;
      this.card = { kind: "miniRoleplay", value: m };
      this.caption = m.npcEs;
    }
  }

  miniRoleplayHintTapped() {
    this.hintTapped();
  }

  /** Print the conversation being listened to, or hide it again. */
  toggleTranscript() {
    if (this.card.kind !== "comprehension") return;
    const c = copyValue(this.card.value);
    c.showTranscript = !c.showTranscript;
    this.card = { kind: "comprehension", value: c };
  }

  /** Hear the whole conversation again (once it has finished playing). */
  replayDialogueTapped() {
    const card = this.card;
    if (card.kind !== "comprehension" || card.value.phase !== "listening" || !card.value.playbackDone) return;
    this.resolve(2);
  }

  /** Move on from a mini-roleplay turn the learner cannot get. */
  skipTurnTapped() {
    if (this.card.kind !== "miniRoleplay" || this.mic !== "listening") return;
    this.resolve(skipChoice);
  }

  /** Leave a mini-roleplay part-way: back to the feed, the exchange not marked done. */
  leaveTapped() {
    if (this.card.kind !== "miniRoleplay") return;
    this.launch(async (t) => {
      if (!this.previewing) {
        this.queue = [];
        this.batch += 1;
      }
      await this.resumeFeed(t);
    });
  }

  startConversation() {
    this.stopTurn();
    this.endPreview();
    this.screen = "feed";
    this.entered = true;
    const done = bool(at(this.lesson, "stage_completions", this.sceneKey + ":mini")) ?? false;
    this.launch(async (t) => {
      await this.runRoleplay(t, done ? "full" : "mini");
      await this.runFeed(t);
    });
  }

  async saveSettings(patch) {
    try {
      const s = await API.post("/api/settings", bare(patch));
      this.settings = s;
    } catch { /* kept as it was */ }
    try {
      const s = await API.get("/api/status", {});
      this.status = s;
    } catch { /* kept as it was */ }
  }

  async resetProgress() {
    try { await API.post("/api/progress/reset", {}); } catch { /* as before */ }
    try { await this.loadScenes(); } catch { /* as before */ }
    this.number = 0;
  }

  // MARK: controls the views call

  micTapped() {
    this.resolve(0);
  }

  choose(option) {
    this.resolve(option);
  }

  resetTapped() {
    if (this.mic !== "listening") return;
    this.recorder.rearm();
    this.settled = null;
    this.liveText = "";
    this.liveSettled = false;
  }

  replayTapped() {
    const replay = this.replay;
    if (this.mic !== "listening" || replay == null || this.side != null) return;
    this.replayUsed = true;
    this.runSide(replay);
  }

  /** The help ladder in a conversation: each rung gives away a little more. */
  ladderTapped(i) {
    if (this.card.kind !== "role") return;
    const r = copyValue(this.card.value);
    if (!(i <= r.rung && this.mic === "listening")) return;
    if (i === r.rung) r.rung = i + 1;
    const line = str(at(this.roleNPC, "text_es")) ?? "";
    const tip = this.roleTip;
    let audio = null;
    switch (i) {
      case 0:
        audio = async () => { await this.say(line, 0.8); };
        break;
      case 1:
        r.hint = [new HintLine("line", line)];
        break;
      case 2: {
        r.hint = [new HintLine("line", line), new HintLine("gloss", str(at(this.roleNPC, "english_gloss")) ?? "")];
        const g = str(at(tip, "english_gloss"));
        if (g != null) r.hint.push(new HintLine("tip", `You could say: “${g}”`));
        break;
      }
      default: {
        const tt = str(at(tip, "text_es"));
        if (tt == null) break;
        r.hint = [new HintLine("line", tt), new HintLine("gloss", str(at(tip, "english_gloss")) ?? "")];
        audio = async () => { await this.say(tt, 0.9, false); };
      }
    }
    this.card = { kind: "role", value: r };
    if (audio && this.side == null) this.runSide(audio);
  }

  /** A line played on request while the microphone is open: the recorder pauses while it plays. */
  runSide(audio) {
    const task = new Task();
    this.side = task;
    // Cancelling the side ends the line it is playing
    task.onCancel(() => this.speaker.stop());
    (async () => {
      this.recorder.pause();
      try {
        await audio();
      } catch (e) {
        if (!(e instanceof CancellationError)) console.error(e);
      }
      this.recorder.resume();
      if (this.side === task) this.side = null;
    })();
  }

  /** Give up on the conversation and practise what it needs first. Works at any point of a turn:
   *  `launch` stops the voice, the microphone and any request under way before the new flow starts. */
  giveUpTapped() {
    const rl = this.roleLive;
    if (this.card.kind !== "role" || rl == null) return;
    const live = { session: rl.session, mode: rl.mode, stuck: [...rl.stuck] };
    this.roleLive = null;
    this.launch(async (t) => {
      await this.practiseFirst(t, live.session, live.mode, live.stuck);
      await this.resumeFeed(t);
    });
  }

  // MARK: flow plumbing

  launch(op) {
    this.stopTurn();
    const t = new Task();
    this.flow = t;
    (async () => {
      try {
        await op(t);
      } catch (e) {
        if (e instanceof CancellationError) return;
        if (t.cancelled) return;
        this.mic = "hidden";
        this.card = { kind: "failed", value: message(e) };
      }
    })();
  }

  stopTurn() {
    this.flow?.cancel();
    this.flow = null;
    this.live?.cancel();
    this.live = null;
    this.side?.cancel();
    this.side = null;
    this.resolve(-1);
    this.recorder.cancel();
    this.speaker.stop();
    this.ambience.stopNow();
    this.stage.stopSpeech();
    this.stage.endDuo();
    this.stage.set("idle");
    this.speakerName = null;
    this.mic = "hidden";
    this.liveText = "";
    this.liveSettled = false;
    this.canReplay = false;
    this.hintLevel = 0;
    this.replay = null;
  }

  check(t) {
    if (t?.cancelled) throw new CancellationError();
  }

  pause(t, seconds) {
    return sleep(t, seconds);
  }

  resolve(value) {
    const p = this.pending;
    this.pending = null;
    p?.(value);
  }

  /** Wait for the learner: the mic (0) or one of the page's choices. -1 when the flow is cancelled. */
  async wait(t) {
    // Screenshot hook: ?choose=N takes that choice on every card that waits for one, after a moment
    if (debug.choose != null) {
      await this.pause(t, 2.5);
      return debug.choose;
    }
    let mine = null;
    let off = () => {};
    const v = await new Promise((res) => {
      if (t?.cancelled) {
        res(-1);
        return;
      }
      mine = res;
      this.pending = res;
      if (t) {
        off = t.onCancel(() => {
          if (this.pending === mine) this.resolve(-1);
        });
      }
    });
    off();
    this.check(t);
    return v;
  }

  async refreshLesson(t) {
    const query = { scene: this.sceneKey };
    if (this.selectedLessonId != null) query.lesson = this.selectedLessonId;
    const l = get(t, "/api/lesson", query);
    const s = get(t, "/api/status");
    s.catch(() => {});
    l.catch(() => {});
    this.lesson = await l;
    this.status = await s;
    this.settings = at(this.status, "settings") ?? null;
    this.applyLessons(this.lesson);
  }

  /** The roadmap and active lesson from a lesson or feed payload. */
  applyLessons(j) {
    // A test lesson belongs to no lesson: no roadmap, no badge, nothing to complete
    if (this.previewing || !(exists(at(j, "lessons")) || exists(at(j, "active_lesson")))) return;
    const roadmap = arr(at(j, "lessons")).map((l) => new LessonInfo(l));
    const same = roadmap.length === this.lessons.length && roadmap.every((l, i) => LessonInfo.equal(l, this.lessons[i]));
    if (!same) this.lessons = roadmap;
    const active = ActiveLesson.from(at(j, "active_lesson"));
    if (!ActiveLesson.equal(active, this.activeLesson)) this.activeLesson = active;
  }

  lessonCompleted(id) {
    if (id == null) return false;
    return this.lessons.find((l) => l.id === id)?.isCompleted ?? false;
  }

  /** Straight after a lesson is completed: the card saying so. Returns true if the learner moves
   *  on to the next lesson (the rest of this batch is dropped and the feed plans afresh). */
  async celebrateLesson(t, id) {
    const done = this.lessons.find((l) => l.id === id);
    const next = this.lessons.find((l) => !l.isCompleted);
    const unit = next == null;
    this.showStage(true);
    this.stage.set("right");
    this.mic = "hidden";
    this.caption = "";
    this.card = {
      kind: "lessonDone",
      value: new LessonDoneCard(
        done?.number ?? 0, done?.title ?? "", next?.title ?? null, unit,
        unit ? "Continue" : "Next lesson →", unit ? "" : "Keep practising"),
    };
    const pick = await this.wait(t);
    if (pick === 1) {
      this.selectedLessonId = null;
      this.queue = [];
      this.restartBatches = true;
      return true;
    }
    // Keep practising: the feed stays on the lesson just finished
    if (!unit && pick === 2) this.selectedLessonId = id;
    return false;
  }

  showStage(on) {
    this.stageVisible = on;
    if (!on) this.caption = "";
  }

  /** A beat between a card appearing and the voice starting, so nothing speaks the instant it
   *  arrives: a short base, a little more when the character has only just come on, and time to
   *  read what the card says (capped, to stay brisk). Time already spent since `shown`, loading
   *  for instance, counts towards it. */
  async leadIn(t, shown, reading = "", appeared = false) {
    const words = reading.split(/[ \n]/).filter((w) => w.length > 0).length;
    const want = 0.3 + (appeared ? 0.45 : 0) + Math.min(1.0, 0.14 * words);
    const spent = (clockNow() - shown) / 1000;
    const left = want - spent;
    if (left > 0.02) await this.pause(t, left);
    this.check(t);
  }

  /** Say a line aloud. With `lips`, the character's mouth follows it: the voice waits until the mouth
   *  is ready too (briefly; it goes on alone if the stage doesn't answer), then both start together.
   *  The voice is the scene's character's own unless `voice` names another. */
  async say(text, rate = 1, lips = true, voice = null) {
    try {
      await this.speaker.speak(text, rate, lips ? this.stage.lips(text) : null, voice ?? Cast.voice(this.cast.key));
    } catch (e) {
      console.error(e);
    }
  }

  /** A line said by `who` when two share the plate (their mouth moves, the host listens), then the
   *  host has the plate's attention again; null: the scene's character alone. */
  async sayAs(who, text, rate = 1) {
    if (who == null) return await this.say(text, rate);
    this.stage.turn(who);
    this.speakerName = "Customer";
    await this.say(text, rate, true, Cast.voice(who));
    this.speakerName = null;
    this.stage.turn(this.cast.key);
  }

  /** The room under the next line, at what `listening` asks for (nothing for a clear line). */
  roomUp(listening) {
    if (listening.noise > 0) this.ambience.start(this.sceneKey, listening.noise);
    else this.ambience.stopNow();
  }

  /** The room fades out before the microphone opens, so the recogniser never hears it. */
  async roomDown() {
    try {
      await this.ambience.stop();
    } catch (e) {
      console.error(e);
    }
  }

  /** Phrases are stored as fragments; on the page they are set as a line. */
  capitalised(text) {
    const chars = [...text];
    const i = chars.findIndex((ch) => /\p{L}/u.test(ch));
    if (i < 0) return text;
    chars[i] = chars[i].toUpperCase();
    return chars.join("");
  }

  /** "Hola, buenos días" → "H___, b_____ d___": the shape of the answer without the answer. */
  initials(text) {
    let out = "";
    let inWord = false;
    for (const ch of graphemes(text)) {
      if (/^[\p{L}\p{N}]/u.test(ch)) {
        out += inWord ? "_" : ch;
        inWord = true;
      } else {
        out += ch;
        inWord = false;
      }
    }
    return out;
  }

  sayable(text) {
    return this.fill(text, (k) => str(at(this.lesson, "slots", k, 0)) ?? "");
  }

  fill(text, value) {
    let out = text;
    const re = /\{[\p{Alphabetic}\p{M}\p{Nd}\p{Pc}‌‍]+\}/u;
    let m;
    while ((m = re.exec(out)) !== null) {
      out = out.slice(0, m.index) + value(m[0].slice(1, -1)) + out.slice(m.index + m[0].length);
    }
    return out;
  }

  // MARK: one learner turn

  /** Record until the learner taps the mic. While they speak the audio so far is re-recognised a
   *  few times a second; after a short silence the full steered recognition runs, so the text on
   *  the page is exactly what will be submitted. */
  async capture(t, lang, context, replay = null, expect = "", accept = new Set()) {
    this.liveText = "";
    this.liveSettled = false;
    this.settled = null;
    this.replayUsed = false;
    // Screenshot and test hook: ?auto=right|wrong answers each turn without the microphone
    if (debug.auto != null) {
      this.mic = "listening";
      this.canReplay = replay != null;
      const answer = debug.auto === "right" ? expect : (lang === "es" ? "no sé" : "I don't know");
      for (const word of answer.split(" ").filter((w) => w.length > 0)) {
        await this.pause(t, 0.25);
        this.liveText += (this.liveText === "" ? "" : " ") + word;
      }
      this.liveSettled = true;
      await this.pause(t, 0.8);
      this.canReplay = false;
      this.mic = "busy";
      return new Turn(answer, 900);
    }
    this.mic = "busy";
    await this.recorder.start();
    // A turn given up while the microphone was being granted must not leave it recording
    if (t?.cancelled) this.recorder.cancel();
    this.check(t);
    this.replay = replay;
    this.canReplay = replay != null;
    this.mic = "listening";

    const body = { ...context };
    body.lang = lang;
    body.margin = num(at(this.settings, "asr_margin")) ?? 6.0;
    this.startLive(body, accept);

    const choice = await this.wait(t);
    if (choice === skipChoice) {
      this.live?.cancel();
      this.live = null;
      this.side?.cancel();
      this.side = null;
      this.canReplay = false;
      this.mic = "hidden";
      await this.recorder.stop();
      this.check(t);
      return new Turn("", null, null, false, true);
    }
    const s = this.settled;
    const ready = s != null && s.epoch === this.recorder.epoch && s.stamp === this.recorder.voiceAt ? raw(s.asr) : null;
    this.live?.cancel();
    this.live = null;
    this.side?.cancel();
    this.side = null;
    this.canReplay = false;
    this.mic = "busy";
    const rec = await this.recorder.stop();
    this.check(t);

    if (ready != null) {
      return new Turn(str(at(ready, "text")) ?? "", rec.onsetMs ?? int(at(ready, "onset_ms")) ?? null, ready);
    }
    if (!(rec.seconds >= 0.2)) {
      throw new APIError("No sound reached the recorder. Check the microphone, then try again.");
    }
    if (rec.wav == null) return new Turn();
    body.audio = rec.wav;
    try {
      const asr = await post(t, "/api/transcribe", body);
      this.check(t);
      this.liveText = str(at(asr, "text")) ?? "";
      this.liveSettled = true;
      return new Turn(this.liveText, rec.onsetMs ?? int(at(asr, "onset_ms")) ?? null, asr);
    } catch (e) {
      if (e instanceof CancellationError) throw new CancellationError();
      return new Turn("", null, null, true);
    }
  }

  /** `accept` holds the expected answers (see `plain`). Once the settled transcript is exactly one
   *  of them there is nothing to wait for, so the turn sends itself. */
  startLive(body, accept) {
    this.live?.cancel();
    const task = new Task();
    this.live = task;
    const recorder = this.recorder;
    (async () => {
      let sentAt = 0;
      let settledFor = 0;
      while (!task.cancelled) {
        await nap(task, 0.22);
        if (task.cancelled) return;
        const stamp = recorder.voiceAt;
        if (!(recorder.isActive && !recorder.isPaused && stamp > 0)) continue;
        const epoch = recorder.epoch;
        const quiet = mediaTime() - stamp > 0.55;
        if (quiet ? settledFor === stamp : stamp <= sentAt) continue;
        sentAt = mediaTime();
        const wav = await recorder.snapshot();
        if (task.cancelled) return;
        if (wav == null || epoch !== recorder.epoch) continue;
        const b = { ...body };
        b.audio = wav;
        if (quiet) {
          settledFor = stamp;
          b.kind = "settle";
          let asr;
          try {
            asr = await post(task, "/api/transcribe", b);
          } catch {
            continue;
          }
          if (!task.cancelled && epoch === recorder.epoch && recorder.voiceAt === stamp) {
            this.settled = { stamp, epoch, asr };
            this.liveText = str(at(asr, "text")) ?? "";
            this.liveSettled = this.liveText !== "";
            if (accept.has(plain(this.liveText))) {
              this.resolve(0);
              return;
            }
          }
        } else {
          let r;
          try {
            r = await post(task, "/api/transcribe/partial", b);
          } catch {
            continue;
          }
          const text = str(at(r, "text"));
          if (!task.cancelled && epoch === recorder.epoch && text != null && text !== "") {
            this.liveText = text;
            this.liveSettled = false;
          }
        }
      }
    })().catch((e) => console.error(e));
  }

  // MARK: session replay

  /** One thing the learner did, written to the session log on this device (`SessionLog`): the
   *  entry as it was served, what was shown, what was heard, how it was graded and what followed. */
  async record(t, act, kind, {
    item = null, label = null, shown = {}, turn = null, hinted = 0, usedReplay = false, gradeRequest = null, grade = null,
    penaltyRequest = null, penalty = null, extra = {},
  } = {}) {
    const body = { kind, scene: this.sceneKey, n: this.number, test: this.previewing, label };
    body.shown = bare(shown);
    if (act) {
      body.activity = act.raw ?? null;
      body.tries = act.tries;
    }
    if (exists(item)) body.item = item;
    if (turn) {
      body.answer = {
        transcript: turn.text, onset_ms: turn.onsetMs ?? null, skipped: turn.skipped, error: turn.error,
        hinted, used_replay: usedReplay, asr: turn.asr ?? null, clip_id: str(at(turn.asr, "clip_id")) ?? null,
      };
    }
    if (gradeRequest) body.grade_request = bare(gradeRequest);
    if (exists(grade)) body.grade = grade;
    if (penaltyRequest) body.penalty_request = bare(penaltyRequest);
    if (penalty != null && exists(penalty)) body.penalty = penalty;
    for (const [k, v] of Object.entries(extra)) body[k] = v;
    try {
      await post(t, "/api/replay/record", body);
    } catch { /* the log is best effort */ }
  }

  // MARK: the feed

  async runFeed(t) {
    while (true) {
      const query = { scene: this.sceneKey, n: "6", batch: String(this.batch), exclude: this.recent.slice(-6).join(",") };
      if (this.selectedLessonId != null) query.lesson = this.selectedLessonId;
      const feed = await get(t, "/api/feed", query);
      this.check(t);
      this.applyLessons(feed);

      // Cards missed at the end of the last batch come back a couple of cards into this one
      let next = arr(at(feed, "activities")).map((j) => new Activity(j));
      for (const card of this.carry.map(raw)) {
        const dup = next.findIndex((a) => a.same(card));
        if (dup >= 0) next.splice(dup, 1);
        next.splice(Math.min(2, next.length), 0, card);
      }
      this.carry = [];
      if (this.offerHeld()) next = next.filter((a) => a.type !== "roleplay");

      if (next.length === 0) {
        this.queue = [];
        this.showStage(false);
        this.mic = "hidden";
        this.card = { kind: "fin" };
        const pick = await this.wait(t);
        if (pick === 1) await this.runRoleplay(t, "full");
        else return;
        continue;
      }

      this.queue = next;
      while (this.queue.length > 0) {
        const act = raw(this.queue.shift());
        this.number += 1;
        const retry = await this.run(t, act);
        this.check(t);
        const id = str(at(act.item, "id"));
        if (id != null) this.recent.push(id);
        if (retry) {
          // Missed: no retry screen. The card simply returns two cards later (twice at most).
          act.tries += 1;
          if (act.tries <= 2) {
            if (this.queue.filter((a) => !a.isScene).length >= 2) this.queue.splice(2, 0, act);
            else this.carry.push(act);
          }
        }
      }
      if (this.restartBatches) {
        // On to the next lesson: its feed starts from the beginning
        this.restartBatches = false;
        this.batch = 0;
        this.carry = [];
      } else {
        this.batch += 1;
      }
      await this.refreshLesson(t);
      this.check(t);
    }
  }

  /** One entry of the feed. Returns true if it was missed and should come back. */
  async run(t, act) {
    switch (act.type) {
      case "intro": return await this.runIntro(t, act);
      case "roleplay": await this.runOffer(t, act); break;
      case "mini_roleplay": await this.runMiniRoleplay(t, act); break;
      case "comprehension": await this.runComprehension(t, act); break;
      case "micro_exchange": await this.runMicroExchange(t, act); break;
      case "pivot": return await this.runPivot(t, act);
      case "hear_check": return await this.runClip(t, act);
      default: return await this.runDrill(t, act);
    }
    return false;
  }

  /** New phrase: see it, hear it, say it. If the recogniser hears the phrase, that is a pass.
   *  A phrase the learner only ever hears is seen and heard, twice, and not said. */
  async runIntro(t, act) {
    const id = act.chunkIDs.find((x) => exists(at(this.lesson, "chunks", x)));
    if (id == null) return false;
    const c = at(this.lesson, "chunks", id);
    // A frame and its first filler share a card ("En tamaño pequeño"): both are introduced by it
    const seen = act.chunkIDs.filter((x) => exists(at(this.lesson, "chunks", x)));
    const phrase = act.phrase ?? this.sayable(str(at(c, "text_es")) ?? "");
    let note = str(at(c, "explainer_note")) ?? "";
    if (act.also.length > 0) {
      // Words the learner will recognise get a mention here instead of a card of their own
      note += (note === "" ? "" : " ") + "Also works with " + act.also.join(", ") + ".";
    }
    const intro = new IntroCard(
      this.capitalised(phrase),
      act.english ?? this.fill(str(at(c, "english")) ?? "", () => "…"),
      note, undefined, act.listenOnly);
    this.showStage(false);
    this.mic = "hidden";
    this.liveText = "";
    this.card = { kind: "intro", value: copyValue(intro) };

    // Time to read the phrase and what it means before hearing it
    await this.leadIn(t, clockNow(), intro.phrase + " " + intro.english);
    await this.say(phrase, 0.9, false);
    this.check(t);

    if (act.listenOnly) {
      // Something the learner will only ever hear: once more, slower, and that is the
      // introduction. Its first listening entry follows.
      await this.pause(t, 0.7);
      await this.say(phrase, 0.8, false);
      this.check(t);
      await this.pause(t, 1.2);
      try { await post(t, "/api/intro/seen", { chunks: seen }); } catch { /* as before */ }
      await this.record(t, act, "intro", {
        label: "New phrase · to recognise",
        shown: { phrase: intro.phrase, english: intro.english, note: intro.note, listen_only: true },
      });
      return false;
    }

    intro.status = "saying";
    this.card = { kind: "intro", value: copyValue(intro) };
    const turn = await this.capture(
      t, "es",
      { expected: [phrase], enable_boost: false, intro_chunk: id },
      async () => { await this.say(phrase, 0.8, false); },
      phrase, new Set([plain(phrase)]));
    this.mic = "hidden";
    const ok = turn.text !== "" && plain(turn.text) === plain(phrase);
    const clip = str(at(turn.asr, "clip_id"));
    if (clip != null) {
      (async () => {
        try {
          await post(null, "/api/clip/outcome", { clip_id: clip, task: "intro", passed: ok, expected: phrase, heard: turn.text });
        } catch { /* best effort */ }
      })();
    }
    if (ok) {
      intro.status = "right";
      this.card = { kind: "intro", value: copyValue(intro) };
      await this.pause(t, 0.9);
    } else {
      intro.status = "again";
      this.card = { kind: "intro", value: copyValue(intro) };
      await this.say(phrase, 0.8, false);
      this.check(t);
      await this.pause(t, 0.4);
    }
    const lastTry = act.tries >= 2;
    if (ok || lastTry) {
      try { await post(t, "/api/intro/seen", { chunks: seen }); } catch { /* as before */ }
    }
    await this.record(t, act, "intro", {
      label: "New phrase",
      shown: { phrase: intro.phrase, english: intro.english, note: intro.note, expected: phrase },
      turn, usedReplay: this.replayUsed, extra: { passed: ok, marked_introduced: ok || lastTry },
    });
    return !(ok || lastTry);
  }

  /** translate: say an English prompt in Spanish.
   *  listen:    the character says a line; say what it means in English.
   *  reply:     the character says a line; answer it in Spanish.
   *  hear_check: the character (or a second voice) says a line; answer a short question in English.
   *  assemble:  say in Spanish what the learner's plan (a state card) asks for.
   *  Rung 2 (state_reply · stance_react · answer_and_steer): the character says
   *             something unpredictable; answer it from the plan. Graded twice over: was the line
   *             understood (comprehension), and was the Spanish right (production).
   *  One attempt per card; a missed card comes back two cards later. `beat` overrides the item
   *  (a pivot's second beat), `header` the entry label and `task` the grading task.
   *  `heard`: the line was played for an earlier question about it; it is not played again
   *  (the replay button still does). */
  async runDrill(t, act, beat = null, header = null, task = null, heard = false) {
    const item = beat ?? act.item;
    const prod = str(at(item, "kind")) === "prod";
    const itemID = str(at(item, "id")) ?? "";
    const hear = act.type === "hear_check";
    const coupled = Activity.coupledTypes.has(act.type) || (bool(at(item, "coupled")) ?? false) || exists(at(item, "stimulus_check"));
    let cueText;
    let cueGloss;
    if (act.type === "reply") {
      cueText = str(at(act.cue, "text_es")) ?? null;
      cueGloss = str(at(act.cue, "english_gloss")) ?? null;
    } else if (coupled) {
      const c = str(at(item, "cue_es"));
      cueText = c == null || c === "" ? null : c;
      cueGloss = str(at(item, "cue_en")) ?? null;
    } else {
      cueText = prod ? null : (str(at(item, "text_es")) ?? null);
      cueGloss = prod ? null : (str(at(item, "english_gloss")) ?? null);
    }
    // A second speaker for some lines (a customer heard in a hear check): they join the scene's
    // character on the plate and say the line in their own voice
    const voiceName = str(at(item, "voice"));
    const named = str(at(item, "speaker")) ?? (voiceName == null ? null : Cast.characterForVoice(voiceName));
    const guest = named != null && Cast.isCast(named) && named !== this.cast.key ? named : null;
    // How the line is heard: quicker and in a busier room the more room the learner's budget leaves
    const listening = cueText == null ? Listening.clear : Listening.forEntry(
      act.load, act.budget, this.settings, act.isRepair || act.tries > 0);
    const stateCard = StateCard.from(at(item, "state_card"), strs(at(item, "changed_slots")));

    let prompt;
    switch (act.type) {
      case "listen": prompt = `What did ${this.cast.name} say?`; break;
      case "hear_check": prompt = str(at(item, "question_en")) ?? "What did you hear?"; break;
      // Rung 2 never prints the English of the answer before it is given: the plan and the line are the prompt
      default: prompt = coupled ? "" : (str(at(item, "prompt_en")) ?? "");
    }
    const d = new DrillCard(act.type, prompt);
    d.header = header ?? Engine.drillHeader(act.type);
    d.stateCard = stateCard;
    d.coupled = coupled;
    if (stateCard != null) {
      d.instruction = coupled
        ? (str(at(item, "instruction_en")) ?? `${this.cast.name} says something. Answer from your plan.`)
        : (str(at(item, "prompt_en")) ?? "Say what your plan asks for.");
    }
    if (coupled) d.hintLead = str(at(item, "hint_en")) ?? "";
    // Help on request: first a nudge, then the answer itself
    const key = (prod ? str(at(item, "target_es")) : str(at(item, "english_gloss"))) ?? "";
    d.hints = prod ? [this.initials(key), key] : [cueText ?? "", key];
    d.speaker = guest != null ? "Customer" : null;
    d.conditions = listening.label(Cast.place(this.sceneKey));
    const accept = new Set([
      ...strs(at(item, "asr_steering", "expected")),
      ...(prod ? strs(at(item, "accepted_es")) : strs(at(item, "accepted_en"))),
    ].map(plain));
    accept.add(plain(key));
    accept.delete("");
    this.hintLevel = 0;
    this.mic = "hidden";
    this.liveText = "";
    const appeared = d.onStage && !this.stageVisible;
    if (guest != null && d.onStage) this.stage.setDuo(this.cast.key, guest);
    try {
      this.showStage(d.onStage);
      if (!d.onStage || coupled || hear) this.caption = "";
      this.card = { kind: "drill", value: copyValue(d) };

      if (cueText != null && heard) {
        this.stage.set("idle");
      } else if (cueText != null) {
        this.stage.set("idle");
        // The room comes up with the card; the prompt (or the plan) is read before anyone speaks
        this.roomUp(listening);
        const reading = coupled ? d.instruction + " " + (stateCard?.allLabels ?? "") : d.prompt;
        await this.leadIn(t, clockNow(), reading, appeared || guest != null);
        await this.sayAs(guest, cueText, listening.rate);
        await this.roomDown();
        this.check(t);
      } else if (stateCard != null) {
        // Time to take in the plan before the microphone opens
        await this.leadIn(t, clockNow(), d.instruction + " " + (stateCard?.allLabels ?? ""));
      }

      if (d.onStage) this.stage.set("listen");
      const line = cueText;
      const turn = await this.capture(
        t, prod ? "es" : "en",
        { scene: this.sceneKey, item_id: itemID, variant_id: str(at(item, "active_variant_id")) ?? null },
        line != null ? async () => { await this.sayAs(guest, line, 0.8); } : null,
        key, accept);
      const hinted = this.hintLevel;
      const usedReplay = this.replayUsed;
      const gradeTask = task ?? act.type;

      this.stage.set("think");
      let g = { verdict: "red", reason: "error" };
      const gradeBody = {
        scene: this.sceneKey, item: itemID, variant_id: str(at(item, "active_variant_id")) ?? null,
        transcript: turn.text, onset_ms: turn.onsetMs, quiet: hinted === 1,
        asr_steered: bool(at(turn.asr, "steered")) ?? false, asr_gap: num(at(turn.asr, "gap")) ?? null,
        clip_id: str(at(turn.asr, "clip_id")) ?? null, commit_srs: hinted < 2, task: gradeTask,
        used_replay: usedReplay, hinted,
      };
      if (!turn.error) {
        try {
          g = await post(t, "/api/grade", gradeBody);
        } catch (e) {
          if (e instanceof CancellationError) throw new CancellationError();
        }
      }
      this.check(t);
      this.mic = "hidden";

      const verdict = str(at(g, "verdict")) ?? "red";
      const reason = str(at(g, "reason")) ?? "";
      const target = str(at(g, "target")) ?? str(at(item, "target_es")) ?? "";
      // Session replay: this answer, with the miss that followed it if there was one
      const shown = {
        prompt: d.prompt, instruction: d.instruction, cue_es: cueText, cue_en: cueGloss, expected: key,
        conditions: d.conditions, task: gradeTask, speaker: guest, listening_rate: listening.rate,
        line_already_heard: heard,
      };
      const log = async (penaltyRequest = null, penalty = null) => {
        await this.record(t, act, "drill", {
          item: beat ?? null, label: d.header ?? act.type, shown, turn, hinted, usedReplay,
          gradeRequest: turn.error ? null : gradeBody, grade: g, penaltyRequest, penalty,
        });
      };
      const penalised = verdict === "red" && reason !== "no_speech" && reason !== "error" && hinted < 2;
      if (!penalised) {
        await log();
        this.check(t);
      }
      // Rung 2: was the character's line understood, apart from how the Spanish came out
      const compMiss = coupled && (reason === "comprehension_mismatch" || str(at(g, "comp_verdict")) === "red");
      d.said = turn.text;
      d.answer = prod ? target : cueText;
      d.gloss = prod ? null : cueGloss;
      if (coupled) {
        d.cueEs = cueText;
        d.cueEn = cueGloss;
        d.understood = !compMiss && str(at(g, "comp_verdict")) === "green";
      }
      if ((!prod || coupled) && cueText != null) this.caption = cueText;

      if (verdict === "green") {
        this.stage.set("right");
        d.stamp = "right";
        this.card = { kind: "drill", value: copyValue(d) };
        await this.pause(t, prod ? (coupled ? 1.5 : 1.0) : 1.8);
        return false;
      }

      if (verdict !== "red") {
        this.stage.set("idle");
        d.stamp = "almost";
        d.title = (bool(at(g, "partial")) ?? false) ? "Almost" : "A more natural way";
        this.card = { kind: "drill", value: copyValue(d) };
        if (prod) await this.say(target, 0.9, false);
        this.check(t);
        await this.pause(t, 1.2);
        return false;
      }

      this.stage.set("missed");
      if (reason === "no_speech" || reason === "error") {
        d.answer = null;
        d.gloss = null;
        d.cueEs = null;
        d.cueEn = null;
        d.understood = false;
        d.title = reason === "error" ? "Could not check that" : "Didn’t catch that";
        this.card = { kind: "drill", value: copyValue(d) };
        await this.pause(t, 1.4);
      } else {
        const failed = strs(at(g, "failed"));
        if (hinted < 2) {
          const body = {
            scene: this.sceneKey, item: itemID, variant_id: str(at(item, "active_variant_id")) ?? null,
            trace: prod && !compMiss ? "p" : "c",
            codes: failed.length === 0 ? strs(at(item, "meaning_codes")) : failed,
            load_weight: int(at(item, "complexity")) === 1 ? 0.6 : 1.0,
            transcript: turn.text, task: gradeTask, reason,
          };
          if (compMiss) {
            // The line was misunderstood: what was heard in it is penalised, not the Spanish
            const chunks = strs(at(g, "comp_chunks"));
            const codes = strs(at(g, "comp_codes"));
            body.chunks = chunks.length === 0 ? strs(at(item, "cue_chunks")) : chunks;
            body.codes = codes.length === 0 ? strs(at(item, "cue_codes")) : codes;
          }
          let missed = null;
          try {
            missed = await post(t, "/api/srs/penalty", body);
          } catch {
            missed = null;
          }
          await log(body, missed);
          this.check(t);
          // The phrase that went wrong comes straight back on its own, before the card itself returns
          const repair = at(missed, "repair");
          if (exists(repair) && str(at(repair, "type")) != null && !act.isRepair && act.tries === 0) {
            this.queue.splice(0, 0, new Activity(repair));
          }
        }
        d.stamp = "missed";
        if (reason === "wrong_language") {
          d.title = prod ? "In Spanish" : "In English";
        } else if (compMiss) {
          d.title = `Check what ${this.cast.name} asked`;
          d.misheard = true;
        }
        this.card = { kind: "drill", value: copyValue(d) };
        if (compMiss && cueText != null) {
          // The line that was misheard, again and slower; then the answer it wanted
          await this.sayAs(guest, cueText, 0.85);
          this.check(t);
          await this.pause(t, 0.4);
          await this.say(target, 0.9, false);
        } else if (prod) {
          await this.say(target, 0.9, false);
        } else if (cueText != null) {
          await this.sayAs(guest, cueText, 0.85);
        }
        this.check(t);
        await this.pause(t, 1.5);
      }
      return true;
    } finally {
      if (guest != null) this.stage.endDuo();
    }
  }

  /** hear_check: one clip, then every question the planner kept about it, one after another. The
   *  clip plays once; each question is graded (and scheduled) on its own. A missed first question
   *  brings the clip back later; a missed later one is only marked down. */
  async runClip(t, act) {
    const more = arr(at(act.item, "followups"));
    if (more.length === 0) return await this.runDrill(t, act);
    const total = more.length + 1;
    if (await this.runDrill(t, act, null, `Listen · 1 of ${total}`)) return true;
    for (const [i, q] of more.entries()) {
      this.check(t);
      await this.pause(t, 0.4);
      await this.runDrill(t, act, q, `Listen · ${i + 2} of ${total}`, null, true);
    }
    return false;
  }

  /** The label over a drill, by its type ("Reply · in Spanish"). */
  static drillHeader(type) {
    switch (type) {
      case "hear_check": return "Listen · in English";
      case "assemble": return "Assemble · in Spanish";
      case "pivot": return "Say · 1 of 2";
      case "state_reply": return "Reply · in Spanish";
      case "stance_react": return "React · in Spanish";
      case "answer_and_steer": return "Reply & ask · in Spanish";
      default: return null;
    }
  }

  /** pivot: say the plan, then the same plan with a tag or two switched. Each beat is graded (and
   *  scheduled) on its own; a missed first beat ends the entry there. */
  async runPivot(t, act) {
    const step2 = at(act.item, "step2");
    if (!exists(step2)) return await this.runDrill(t, act, null, "Assemble · in Spanish", "pivot");
    if (await this.runDrill(t, act, null, "Say · 1 of 2", "pivot")) return true;
    this.check(t);
    await this.pause(t, 0.6);
    return await this.runDrill(t, act, step2, "Switch · 2 of 2", "pivot");
  }

  // MARK: conversations

  async runOffer(t, act) {
    this.showStage(true);
    this.stage.set("right");
    this.mic = "hidden";
    const m = act.mission;
    if (exists(m)) {
      this.card = {
        kind: "offer",
        value: new OfferCard(
          act.isCapstone ? "Mission · lesson capstone" : "Mission",
          str(at(m, "title")) ?? `Talk to ${this.cast.name}`,
          str(at(m, "brief")) ?? "",
          strs(at(m, "goal_hints")),
          undefined, undefined,
          StateCard.from(at(m, "state_card"))),
      };
    } else {
      this.card = {
        kind: "offer",
        value: new OfferCard(act.isCapstone ? "Role-play · lesson capstone" : "Role-play", `Ready to talk to ${this.cast.name}?`),
      };
    }
    if ((await this.wait(t)) === 1) await this.runRoleplay(t, act.mode, m, null, act.lessonId);
  }

  async runRoleplay(t, mode, mission = null, microExchange = null, lessonId = null) {
    while (await this.roleplayOnce(t, mode, mission, microExchange, lessonId)) { /* again */ }
  }

  /** A micro-exchange: a 2–3 turn slice of the conversation, entered mid-scene and answered from
   *  the learner's plan. Done once played through. */
  async runMicroExchange(t, act) {
    const mx = act.microExchange;
    if (!exists(mx)) return;
    const mxId = str(at(mx, "id")) ?? "";
    this.showStage(true);
    this.stage.set("right");
    this.mic = "hidden";
    this.liveText = "";
    this.caption = "";
    this.card = {
      kind: "offer",
      value: new OfferCard(
        act.isCapstone ? "Micro-exchange · lesson capstone" : "Micro-exchange",
        str(at(mx, "title")) ?? `Talk to ${this.cast.name}`,
        str(at(mx, "brief")) ?? "",
        undefined, undefined, undefined,
        StateCard.from(at(mx, "state_card"))),
    };
    if ((await this.wait(t)) !== 1) return;
    await this.runRoleplay(t, "mini", null, mx, act.lessonId ?? str(at(mx, "lesson_id")) ?? null);
    if (mxId !== "") {
      try { await post(t, "/api/stage/done", { scene: this.sceneKey, stage: `mx:${mxId}` }); } catch { /* as before */ }
      this.check(t);
    }
  }

  /** One conversation. Returns true if the learner wants another go. */
  async roleplayOnce(t, mode, mission = null, microExchange = null, lessonId = null) {
    this.showStage(true);
    this.stage.set("idle");
    this.mic = "hidden";
    this.liveText = "";
    let r = new RoleCard();
    if (exists(mission)) {
      r.missionTitle = str(at(mission, "title")) ?? "";
      r.missionBrief = str(at(mission, "brief")) ?? "";
      r.stateCard = StateCard.from(at(mission, "state_card"));
    } else if (exists(microExchange)) {
      r.missionKind = "Micro-exchange";
      r.missionTitle = str(at(microExchange, "title")) ?? "";
      r.missionBrief = str(at(microExchange, "brief")) ?? "";
      r.stateCard = StateCard.from(at(microExchange, "state_card"));
    }
    this.roleLive = { session: null, mode, stuck: [] };
    this.card = { kind: "role", value: copyValue(r) };
    let opening = true;
    const lessonWasDone = this.lessonCompleted(lessonId);

    const body = { scene: this.sceneKey, mode };
    if (exists(mission)) body.mission = mission;
    if (exists(microExchange)) {
      // Merged onto the blackboard before the opening beat, so the slice starts mid-scene
      body.micro_exchange = microExchange;
      const id = str(at(microExchange, "id"));
      if (id != null) body.micro_exchange_id = id;
      if (exists(at(microExchange, "initial_blackboard"))) body.initial_blackboard = at(microExchange, "initial_blackboard");
    }
    let state = await post(t, "/api/roleplay/start", body);
    this.check(t);
    const session = str(at(state, "session")) ?? "";
    if (this.roleLive) this.roleLive.session = session;
    const stuck = [];

    const goals = (j) => {
      const all = arr(j);
      return all
        .filter((g) => !["closed", "greeted"].includes(str(at(g, "slot")) ?? ""))
        // The cloud lists only what this conversation asks for; an older one lists every slot
        .slice(0, all.some((g) => bool(at(g, "goal")) ?? false) ? 8 : 4)
        .map((g) => new Goal(str(at(g, "slot")) ?? "", str(at(g, "label")) ?? "", bool(at(g, "done")) ?? false));
    };

    while (true) {
      this.roleNPC = at(state, "npc") ?? null;
      this.roleTip = at(state, "suggestions", 0) ?? null;
      const line = str(at(this.roleNPC, "text_es")) ?? "";
      r.goals = goals(at(state, "goal_checks"));
      r.rung = 0;
      r.hint = (bool(at(state, "fallback")) ?? false) ? [new HintLine("line", line)] : [];
      // Phrases the learner has never been introduced to are explained as they come up
      for (const c of arr(at(this.roleNPC, "new_chunks")).slice(0, 2)) {
        const es = str(at(c, "text_es"));
        const en = str(at(c, "english"));
        if (es == null || en == null) continue;
        r.hint.push(new HintLine("tip", `New: “${es}” means “${en}”`));
      }
      this.card = { kind: "role", value: copyValue(r) };
      // The line stays unprinted until the learner asks to see it; only a repair line is shown
      this.caption = (bool(at(state, "fallback")) ?? false) ? line : "";

      // Opening line only: time to take in the character and the goals before they speak
      if (opening) {
        opening = false;
        await this.leadIn(t, clockNow(), r.goals.map((g) => g.label).join(" "), true);
      }
      await this.say(line);
      this.check(t);

      this.stage.set("listen");
      const turn = await this.capture(t, "es", { session }, null, str(at(this.roleTip, "text_es")) ?? "");
      if (this.card.kind === "role") r = copyValue(this.card.value);

      this.stage.set("think");
      const step = await post(t, "/api/roleplay/step", {
        session, transcript: turn.text, onset_ms: turn.onsetMs, rung: r.rung,
        quiet: false, clip_id: str(at(turn.asr, "clip_id")) ?? null,
      });
      await this.record(t, null, "roleplay_turn", {
        label: str(at(mission, "title")) ?? str(at(microExchange, "title")) ?? `Conversation · ${mode}`,
        shown: {
          cue_es: line, cue_en: str(at(this.roleNPC, "english_gloss")) ?? null, expected: str(at(this.roleTip, "text_es")) ?? null,
          task: "roleplay", mode, help_rung: r.rung, beat: str(at(this.roleNPC, "beat_id")) ?? null,
        },
        turn, extra: { step: step ?? null },
      });
      this.check(t);
      this.mic = "hidden";
      this.liveText = "";
      const added = strs(at(step, "micro_drills_added")).filter((x) => !stuck.includes(x));
      stuck.push(...added);
      if (this.roleLive) this.roleLive.stuck = [...stuck];
      r.goals = goals(at(step, "goal_checks"));
      this.card = { kind: "role", value: copyValue(r) };
      this.stage.set(str(at(step, "status")) === "ROUTED" ? "idle" : "missed");

      if (bool(at(step, "finished")) ?? false) {
        // Every goal is met: the character's last line closes the conversation
        const last = str(at(step, "npc", "text_es"));
        if (last != null && last !== "" && str(at(step, "npc", "beat_id")) !== "fallback") {
          this.roleNPC = at(step, "npc") ?? null;
          r.hint = [];
          r.rung = 0;
          this.card = { kind: "role", value: copyValue(r) };
          await this.say(last);
          this.check(t);
          await this.pause(t, 0.6);
        }
        break;
      }
      state = step;
    }
    this.roleLive = null;

    await this.refreshLesson(t);
    this.check(t);
    // Finishing a lesson's capstone mission completes the lesson
    if (lessonId != null && !lessonWasDone && this.lessonCompleted(lessonId)) {
      await this.celebrateLesson(t, lessonId);
      return false;
    }
    this.stage.set("right");
    this.caption = "";
    const phrases = stuck
      .flatMap((id) => {
        const s = str(at(this.lesson, "chunks", id, "text_es"));
        return s == null ? [] : [s];
      })
      .slice(0, 4)
      .map((s) => this.sayable(s));
    this.card = { kind: "roleDone", title: mode === "full" ? "Conversation complete" : "Nicely done", phrases };
    return (await this.wait(t)) === 2;
  }

  // MARK: scripted exchanges

  /** An on-rails exchange with the character: a few fixed turns, each prompted in English and
   *  answered in Spanish. Finishing it may complete the lesson. */
  async runMiniRoleplay(t, act) {
    const rail = act.miniRoleplay;
    const railId = str(at(rail, "id")) ?? "";
    const title = str(at(rail, "title")) ?? "Mini role-play";
    const turns = arr(at(rail, "turns"));
    if (railId === "" || turns.length === 0) return;
    const lessonId = act.lessonId ?? str(at(rail, "lesson_id")) ?? null;

    if (act.isPractice) {
      // An exchange as everyday practice: straight in, and on to the next card after it
      await this.playRail(t, rail, title, turns, act);
      try { await post(t, "/api/stage/done", { scene: this.sceneKey, stage: `xch:${railId}` }); } catch { /* as before */ }
      this.check(t);
      await this.pause(t, 0.6);
      return;
    }

    this.showStage(true);
    this.stage.set("right");
    this.mic = "hidden";
    this.liveText = "";
    this.card = {
      kind: "offer",
      value: new OfferCard(
        act.isCapstone ? "Mini role-play · lesson capstone" : "Mini role-play",
        title, str(at(rail, "brief")) ?? "", strs(at(rail, "goal_summary"))),
    };
    if ((await this.wait(t)) !== 1) return;

    while (true) {
      await this.playRail(t, rail, title, turns, act);

      // Whether this exchange finishes the lesson: checked before and after marking it done
      const lessonWasDone = this.lessonCompleted(lessonId);
      try { await post(t, "/api/stage/done", { scene: this.sceneKey, stage: `rail:${railId}` }); } catch { /* as before */ }
      this.check(t);
      await this.refreshLesson(t);
      this.check(t);
      if (lessonId != null && !lessonWasDone && this.lessonCompleted(lessonId)) {
        await this.celebrateLesson(t, lessonId);
        return;
      }

      this.showStage(true);
      this.stage.set("right");
      this.mic = "hidden";
      this.caption = "";
      this.card = { kind: "roleDone", title: "Nicely done", phrases: [] };
      if ((await this.wait(t)) !== 2) return;
    }
  }

  /** The turns of a scripted exchange, then the character's closing line. */
  async playRail(t, rail, title, turns, act = null) {
    const goalLabels = strs(at(rail, "goal_summary"));
    const goals = (done) => {
      // Goals and turns need not match one for one: a goal is done in proportion to the turns
      const reached = turns.length === 0 ? 0 : Math.floor(done / turns.length * goalLabels.length);
      return goalLabels.map((label, i) => new Goal(String(i), label, i < reached));
    };

    let opening = true;
    for (const [ti, turn] of turns.entries()) {
      const turnId = str(at(turn, "id")) ?? str(at(turn, "turn_id")) ?? "";
      const npcEs = str(at(turn, "npc_es")) ?? "";
      const target = str(at(turn, "target_es")) ?? "";
      const accept = new Set([...strs(at(turn, "accepted_es")), target].map(plain));
      accept.delete("");
      const hintEn = str(at(turn, "hint_en")) ?? "";
      let replayLine = null;
      if (npcEs !== "") replayLine = async () => { await this.say(npcEs, 0.85); };

      let attempt = 0;
      while (true) {
        let m = new MiniRoleplayCard(
          title, ti, turns.length, goals(ti),
          npcEs, str(at(turn, "npc_en")) ?? "", undefined, str(at(turn, "prompt_en")) ?? "",
          hintEn, [this.initials(target), target]);
        m.attempt = attempt;
        if (attempt > 0) {
          m.note = "Try again";
          m.showNpcText = true;
        }
        this.showStage(true);
        this.stage.set("idle");
        this.hintLevel = 0;
        this.mic = "hidden";
        this.liveText = "";
        this.caption = m.showNpcText ? npcEs : "";
        this.card = { kind: "miniRoleplay", value: copyValue(m) };

        if (opening) {
          opening = false;
          await this.leadIn(t, clockNow(), m.promptEn, true);
        }
        if (npcEs !== "" && attempt === 0) {
          await this.say(npcEs);
          this.check(t);
        }

        this.stage.set("listen");
        const turnResult = await this.capture(
          t, "es", { scene: this.sceneKey, item_id: turnId },
          replayLine,
          target, accept);
        const hinted = this.hintLevel;
        const usedReplay = this.replayUsed;
        // Session replay: one record per attempt at a turn
        const label = `Turn ${ti + 1} of ${turns.length}` + (attempt > 0 ? ` · try ${attempt + 1}` : "");
        const shown = {
          cue_es: npcEs, cue_en: str(at(turn, "npc_en")) ?? null, prompt: str(at(turn, "prompt_en")) ?? null, expected: target,
          hint: hintEn, task: "mini_roleplay", attempt,
        };
        // The first hint may have printed the character's line meanwhile
        if (this.card.kind === "miniRoleplay") m = copyValue(this.card.value);
        if (turnResult.skipped) {
          await this.record(t, act, "exchange_turn", { item: turn, label, shown, turn: turnResult, hinted, usedReplay });
          this.check(t);
          m.answer = target;
          m.note = "Skipped";
          m.showNpcText = true;
          this.card = { kind: "miniRoleplay", value: copyValue(m) };
          this.stage.set("idle");
          await this.say(target, 0.9, false);
          this.check(t);
          await this.pause(t, 0.8);
          break;
        }

        this.stage.set("think");
        let g = { verdict: "red", reason: "error" };
        const gradeBody = {
          scene: this.sceneKey, item: turnId, transcript: turnResult.text, onset_ms: turnResult.onsetMs,
          quiet: hinted === 1, asr_steered: bool(at(turnResult.asr, "steered")) ?? false,
          asr_gap: num(at(turnResult.asr, "gap")) ?? null, clip_id: str(at(turnResult.asr, "clip_id")) ?? null,
          commit_srs: hinted < 2, task: "mini_roleplay",
        };
        if (!turnResult.error) {
          try {
            g = await post(t, "/api/grade", gradeBody);
          } catch (e) {
            if (e instanceof CancellationError) throw new CancellationError();
          }
        }
        this.check(t);
        this.mic = "hidden";

        const verdict = str(at(g, "verdict")) ?? "red";
        let penaltyBody = null;
        let penaltyResult = null;
        if (verdict !== "red") {
          await this.record(t, act, "exchange_turn", {
            item: turn, label, shown, turn: turnResult, hinted, usedReplay, gradeRequest: gradeBody, grade: g,
          });
          this.check(t);
        }
        m.said = turnResult.text;
        m.answer = target;
        m.showNpcText = true;
        this.caption = npcEs;

        if (verdict === "green") {
          this.stage.set("right");
          m.stamp = "right";
          m.note = null;
          this.card = { kind: "miniRoleplay", value: copyValue(m) };
          await this.pause(t, 1.0);
          break;
        }
        if (verdict !== "red") {
          this.stage.set("idle");
          m.stamp = "almost";
          m.note = (bool(at(g, "partial")) ?? false) ? "Almost" : "A more natural way";
          this.card = { kind: "miniRoleplay", value: copyValue(m) };
          await this.say(target, 0.9, false);
          this.check(t);
          await this.pause(t, 1.2);
          break;
        }

        this.stage.set("missed");
        const reason = str(at(g, "reason")) ?? "";
        if (reason === "no_speech" || reason === "error") {
          m.answer = null;
          m.note = reason === "error" ? "Could not check that" : "Didn’t catch that";
        } else {
          m.stamp = "missed";
          m.note = reason === "wrong_language" ? "In Spanish" : "Try again";
          if (hinted < 2) {
            const failed = strs(at(g, "failed"));
            const body = {
              scene: this.sceneKey, item: turnId, trace: "p",
              codes: failed.length === 0 ? strs(at(turn, "meaning_codes")) : failed,
              load_weight: 1.0, transcript: turnResult.text, task: "mini_roleplay",
            };
            penaltyBody = body;
            try {
              penaltyResult = await post(t, "/api/srs/penalty", body);
            } catch {
              penaltyResult = null;
            }
            this.check(t);
          }
        }
        await this.record(t, act, "exchange_turn", {
          item: turn, label, shown, turn: turnResult, hinted, usedReplay,
          gradeRequest: turnResult.error ? null : gradeBody, grade: g,
          penaltyRequest: penaltyBody, penalty: penaltyResult,
        });
        this.check(t);
        this.card = { kind: "miniRoleplay", value: copyValue(m) };
        if (m.answer != null) await this.say(target, 0.85, false);
        this.check(t);
        await this.pause(t, 1.4);
        attempt += 1;
        // Two more tries at most, then the exchange moves on: nobody is stuck on a turn
        if (attempt > 2) break;
      }
    }

    // Every turn done: the character closes the exchange
    const closing = str(at(rail, "closing_es")) ?? "";
    if (closing === "") return;
    const m = new MiniRoleplayCard(
      title, turns.length, turns.length, goals(turns.length),
      closing, str(at(rail, "closing_en")) ?? "", true, "");
    m.closing = closing;
    m.closingEn = str(at(rail, "closing_en")) ?? null;
    this.showStage(true);
    this.stage.set("idle");
    this.mic = "hidden";
    this.liveText = "";
    this.caption = closing;
    this.card = { kind: "miniRoleplay", value: copyValue(m) };
    await this.say(closing);
    this.check(t);
    this.stage.set("right");
    await this.pause(t, 0.6);
  }

  // MARK: listening conversations

  /** A conversation between the character and a customer, listened to first (as often as the
   *  learner likes), then a few questions about it answered in English. The two are on the plate
   *  together while it plays: whoever has the line speaks it, and the other listens. */
  async runComprehension(t, act) {
    const conv = act.conversation;
    const convId = str(at(conv, "id")) ?? "";
    const questions = arr(at(conv, "questions"));
    const lines = arr(at(conv, "lines")).map((l, i) => new DialogueLine(
      i, str(at(l, "speaker")) ?? "", str(at(l, "role")) ?? "",
      str(at(l, "text_es")) ?? "", str(at(l, "english_gloss")) ?? ""));
    if (convId === "" || lines.length === 0) return;
    const title = str(at(conv, "title")) ?? "Listening conversation";
    const setting = str(at(conv, "setting")) ?? "";

    // The two who play it are there with the invitation
    const host = this.cast.key;
    const guest = Cast.guest(this.sceneKey, conv);
    const voiceOf = (line) => Cast.voice(line.isNPC ? host : guest);
    const listening = Listening.forConversation(this.settings);
    const appeared = !this.stageVisible;
    this.stage.setDuo(host, guest);
    this.showStage(true);
    this.mic = "hidden";
    this.liveText = "";
    this.card = {
      kind: "offer",
      value: new OfferCard(
        "Listening conversation", title, setting,
        ["Listen to the exchange", `Answer ${questions.length} quick question${questions.length === 1 ? "" : "s"}`],
        "Listen", "Not now"),
    };
    if ((await this.wait(t)) !== 1) {
      this.stage.endDuo();
      return;
    }

    /** Change the card the learner sees, keeping what they changed on it (the transcript toggle). */
    const update = (change) => {
      if (this.card.kind !== "comprehension") return;
      const c = copyValue(this.card.value);
      change(c);
      this.card = { kind: "comprehension", value: c };
    };

    // Listening: the whole conversation, again as often as the learner asks
    this.card = {
      kind: "comprehension",
      value: new ComprehensionCard(undefined, title, setting, copyValue(lines), listening.label(Cast.place(this.sceneKey))),
    };
    this.roomUp(listening);
    await this.leadIn(t, clockNow(), title + " " + setting, appeared);
    while (true) {
      this.roomUp(listening);
      update((c) => {
        c.playbackDone = false;
        c.activeLineIndex = null;
      });
      for (const [i, line] of lines.entries()) {
        update((c) => { c.activeLineIndex = i; });
        this.speakerName = line.speaker;
        this.stage.turn(line.isNPC ? host : guest);
        await this.say(line.textEs, listening.rate, true, voiceOf(line));
        this.check(t);
        if (i < lines.length - 1) await this.pause(t, 0.35);
      }
      await this.roomDown();
      this.check(t);
      this.stage.turn(null);
      this.speakerName = null;
      update((c) => {
        c.activeLineIndex = null;
        c.playbackDone = true;
      });
      if ((await this.wait(t)) !== 2) break;
    }
    // The questions are a page of their own: the two leave the plate
    this.stage.endDuo();
    this.showStage(false);
    if (questions.length === 0) {
      try { await post(t, "/api/stage/done", { scene: this.sceneKey, stage: `conv:${convId}` }); } catch { /* as before */ }
      await this.refreshLesson(t);
      return;
    }

    // Questions, answered aloud in English
    let correct = 0;
    for (const [qi, q] of questions.entries()) {
      const qId = str(at(q, "id")) ?? "";
      const answer = str(at(q, "answer_en")) ?? "";
      const ei = int(at(q, "evidence_line"));
      const evidenceIndex = ei != null && ei >= 0 && ei < lines.length ? ei : null;
      const evidence = evidenceIndex != null ? lines[evidenceIndex] : null;
      const shownHints = [evidence?.textEs ?? "", answer].filter((s) => s !== "");
      let noteAfterMiss = null;
      const accept = new Set([...strs(at(q, "accepted_en")), answer].map(plain));
      accept.delete("");

      let attempt = 0;
      while (true) {
        update((c) => {
          c.phase = "question";
          c.activeLineIndex = null;
          c.questionIndex = qi;
          c.questionTotal = questions.length;
          c.questionPrompt = str(at(q, "prompt_en")) ?? "";
          c.evidenceLine = evidenceIndex;
          c.hints = [...shownHints];
          c.stamp = null;
          c.said = "";
          c.answer = null;
          c.evidenceGloss = null;
          c.note = noteAfterMiss;
        });
        this.hintLevel = 0;
        this.liveText = "";
        this.mic = "hidden";

        const turn = await this.capture(
          t, "en", { scene: this.sceneKey, item_id: qId },
          evidence != null ? async () => { await this.say(evidence.textEs, 0.85, false, voiceOf(evidence)); } : null,
          answer, accept);
        const hinted = this.hintLevel;

        let g = { verdict: "red", reason: "error" };
        const gradeBody = {
          scene: this.sceneKey, item: qId, transcript: turn.text, onset_ms: turn.onsetMs,
          quiet: hinted === 1, asr_steered: bool(at(turn.asr, "steered")) ?? false,
          asr_gap: num(at(turn.asr, "gap")) ?? null, clip_id: str(at(turn.asr, "clip_id")) ?? null,
          commit_srs: hinted < 2, task: "comprehension",
        };
        if (!turn.error) {
          try {
            g = await post(t, "/api/grade", gradeBody);
          } catch (e) {
            if (e instanceof CancellationError) throw new CancellationError();
          }
        }
        await this.record(t, act, "question", {
          item: q,
          label: `Question ${qi + 1} of ${questions.length}` + (attempt > 0 ? ` · try ${attempt + 1}` : ""),
          shown: {
            prompt: str(at(q, "prompt_en")) ?? null, expected: answer, cue_es: evidence?.textEs ?? null,
            cue_en: evidence?.englishGloss ?? null, task: "comprehension", attempt,
          },
          turn, hinted, usedReplay: this.replayUsed, gradeRequest: turn.error ? null : gradeBody, grade: g,
        });
        this.check(t);
        this.mic = "hidden";

        const verdict = str(at(g, "verdict")) ?? "red";
        const reason = str(at(g, "reason")) ?? "";
        if (verdict !== "red") {
          correct += 1;
          update((c) => {
            c.stamp = "right";
            c.said = turn.text;
            c.answer = answer;
            c.evidenceGloss = evidence?.englishGloss ?? null;
            c.note = null;
          });
          await this.pause(t, 1.5);
          break;
        }

        const unheard = reason === "no_speech" || reason === "error";
        let missNote = null;
        if (reason === "error") {
          missNote = "Could not check that";
        } else if (reason === "no_speech") {
          missNote = "Didn’t catch that";
        } else if (reason === "wrong_language") {
          missNote = "In English";
        }
        const missStamp = unheard ? null : "missed";
        update((c) => {
          c.stamp = missStamp;
          c.said = turn.text;
          c.answer = answer;
          c.evidenceGloss = evidence?.englishGloss ?? null;
          c.note = missNote;
        });
        noteAfterMiss = "Try again";
        if (evidence != null) await this.say(evidence.textEs, 0.85, false, voiceOf(evidence));
        this.check(t);
        await this.pause(t, 1.6);
        attempt += 1;
        // One more try, then on to the next question
        if (attempt > 1) break;
      }
    }

    try { await post(t, "/api/stage/done", { scene: this.sceneKey, stage: `conv:${convId}` }); } catch { /* as before */ }
    this.check(t);
    await this.refreshLesson(t);
    this.check(t);
    this.hintLevel = 0;
    update((c) => {
      c.phase = "done";
      c.correct = correct;
      c.questionTotal = questions.length;
      c.stamp = null;
      c.note = null;
    });
    await this.wait(t);
  }

  /** After giving up: the conversation is recorded as left, what it needed is queued in the feed,
   *  and the learner sees those phrases before going to practise them. */
  async practiseFirst(t, session, mode, stuck) {
    this.showStage(true);
    this.stage.set("idle");
    this.mic = "hidden";
    this.liveText = "";
    // Local only, so it is quick; if it fails the phrases already queued while stuck still come up
    let res = null;
    try {
      res = await post(t, "/api/roleplay/abandon", { session: session ?? null, scene: this.sceneKey, mode, stuck });
    } catch {
      res = null;
    }
    this.check(t);
    await this.refreshLesson(t);
    this.check(t);

    let needed = arr(at(res, "practise")).flatMap((p) => {
      const id = str(at(p, "id"));
      const es = str(at(p, "text_es"));
      if (id == null || es == null) return [];
      return [new NeededPhrase(
        id, this.capitalised(this.sayable(es)), this.fill(str(at(p, "english")) ?? "", () => "…"),
        bool(at(p, "new")) ?? false)];
    });
    if (res == null) {
      needed = stuck.flatMap((id) => {
        const es = str(at(this.lesson, "chunks", id, "text_es"));
        if (es == null) return [];
        return [new NeededPhrase(
          id, this.capitalised(this.sayable(es)),
          this.fill(str(at(this.lesson, "chunks", id, "english")) ?? "", () => "…"), false)];
      });
    }
    this.offerHold = { scene: this.sceneKey, chunks: new Set(needed.map((n) => n.id)), batches: 0 };
    this.caption = "";
    this.card = { kind: "practiseFirst", value: needed.slice(0, 5) };
    await this.wait(t);
    // The rest of the batch the conversation was in is dropped: the next one is planned with the practice in it
    // (a test lesson has no batches: it goes on to the next type picked)
    if (this.previewing) return;
    this.queue = [];
    this.batch += 1;
  }

  /** Whether the scene's conversation is still waiting after the learner gave up on it. It comes
   *  back once none of the phrases it needed is still queued as a repair drill (at least one batch
   *  later), or after four batches whatever happens. */
  offerHeld() {
    const held = this.offerHold;
    if (held == null || held.scene !== this.sceneKey) return false;
    const hold = { scene: held.scene, chunks: raw(held.chunks), batches: held.batches + 1 };
    const pending = new Set(strs(at(this.lesson, "micro_drills")));
    const disjoint = [...hold.chunks].every((c) => !pending.has(c));
    if (hold.batches > 4 || (hold.batches > 1 && disjoint)) {
      this.offerHold = null;
      return false;
    }
    this.offerHold = hold;
    return true;
  }
}

/** Characters (grapheme clusters) of `text`, as the page shows them. */
function graphemes(text) {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    return [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)].map((s) => s.segment);
  }
  return [...text];
}

/** The one engine the page runs. */
export const engine = reactive(new Engine());
