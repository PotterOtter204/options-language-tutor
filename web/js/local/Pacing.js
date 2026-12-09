// Pacing: what the learner practises next, and how hard it is allowed to be.
//
// Every chunk (a phrase, a frame with a slot, or a slot filler) has its own intro card (one that is
// only ever heard gets a card to read and hear, never to say), its own FSRS cards and a tier per skill (speaking "p", listening "c"). A chunk costs its complexity times
// its tier's multiplier; an activity's load is the sum of its chunks' costs plus a joining cost
// per extra chunk, all times a task factor. Each activity is the practice sentence closest to the
// learner's budget from below, so sentences grow as their parts are mastered. The budget follows
// the learner's success rate (`adjust`), and a cap on chunks still being learned paces new material.
// FSRS (SRS.js) still decides when a chunk is due; this file decides what it is practised with.
//
// Exports: ChunkTier, ChunkStat, ChunkStats, ChunkMeta, Recipe, Learner, Pacing (with Pacing.FeedInput,
// Pacing.Planned, Pacing.Outcome).
//
// A tier is its case name ("untouched" | "active" | "familiar" | "solid" | "automatic"). Tiers are
// ordered: compare them with ChunkTier.rawValue(t) (or ChunkTier.lt / ChunkTier.min), never with
// `<` on the strings. ChunkTier.label(t), .multiplier(t), .lower(t) are the per-case properties,
// ChunkTier.fromRawValue(n) the initialiser from the stored number.
//
// Overloads: Learner.rung(cid) and Learner.rung(of: chunks) are `rung(cidOrChunks)` (an array is
// a line) and also `rungOf(chunks)`.
//
// Collections keyed by a chunk and a skill (SRSCards, ChunkStats) are SRSKeyMaps (SRS.js), read
// with `get(new SRSCardKey(node, trace))` (see `at` below).

import { Py } from "./LocalSupport.js";
import { SRS, SRSCardKey, SRSKeyMap } from "./SRS.js";
import { LessonText, LessonScene } from "./Scene.js";

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Small helpers

/** The entry of a chunk-and-skill keyed collection (SRSCards / ChunkStats), or undefined. */
function at(dict, node, trace) {
  if (dict == null) return undefined;
  const key = new SRSCardKey(node, trace);
  if (dict instanceof Map) return dict.get(key);
  return get(dict, String(key));
}

/** Every [key, value] of a chunk-and-skill keyed collection, key as { node, trace }. */
function entries(dict) {
  if (dict == null) return [];
  const raw = dict instanceof Map ? [...dict.entries()] : Object.entries(dict);
  return raw.map(([k, v]) => {
    if (k != null && typeof k === "object") return [{ node: k.node, trace: k.trace }, v];
    // A value that knows its own chunk and skill (SRSCard, ChunkStat) names the key best
    if (v != null && typeof v === "object" && typeof v.nodeId === "string" && typeof v.trace === "string") {
      return [{ node: v.nodeId, trace: v.trace }, v];
    }
    const key = SRSCardKey.from(String(k));
    return [{ node: key.node, trace: key.trace }, v];
  });
}

/** A chunk and a skill as one string, for this file's own sets and maps. */
const kk = (node, trace) => node + "\u0000" + trace;

/** Swift's `min(by:)`: the first of the smallest. */
function minBy(xs, less) {
  let result;
  let first = true;
  for (const e of xs) {
    if (first) { result = e; first = false; continue; }
    if (less(e, result)) result = e;
  }
  return first ? undefined : result;
}

/** Swift's `max(by:)`: the first of the largest. */
function maxBy(xs, less) {
  let result;
  let first = true;
  for (const e of xs) {
    if (first) { result = e; first = false; continue; }
    if (less(result, e)) result = e;
  }
  return first ? undefined : result;
}

/** Python's list.sort(key=...) is stable; so is Array.prototype.sort. */
function stableSorted(xs, less) {
  return [...xs].sort((a, b) => (less(a, b) ? -1 : less(b, a) ? 1 : 0));
}

const isStr = (v) => typeof v === "string";
const has = (obj, k) => obj != null && Object.prototype.hasOwnProperty.call(obj, k);
/** `dict[k]` for a [String: T] held as a plain object (undefined when absent). */
const get = (obj, k) => (has(obj, k) ? obj[k] : undefined);
const disjoint = (a, b) => { for (const x of a) if (b.has(x)) return false; return true; };
const replaceAll = (s, find, by) => s.split(find).join(by);
/** A Double as it reads in text ("2.0", "0.5"). */
function dtext(x) {
  return Number.isInteger(x) ? x.toFixed(1) : String(x);
}
/** Words of a normalised text, as `split(separator: " ")` gives them (no empty ones). */
const splitWords = (s) => s.split(" ").filter((w) => w.length > 0);
/** The literal parts of a text with slots ("en tamaño {SIZE}" → "en tamaño "). */
const fixedPart = (text) => LessonText.splitSlots(text).filter((_, i) => i % 2 === 0).join(" ");

// ───────────────────────────────────────────────────────────────────────────────────────────────
// ChunkTier

const TIERS = ["untouched", "active", "familiar", "solid", "automatic"];
const LABELS = ["Untouched", "Active", "Familiar", "Solid", "Automatic"];
/** The share of its complexity a chunk still costs. Untouched chunks never appear in a drill;
 * in a conversation they are charged extra, so they stay possible but unlikely. */
const MULTIPLIERS = [1.5, 1.0, 0.6, 0.3, 0.1];

export const ChunkTier = Object.freeze({
  untouched: "untouched",
  active: "active",
  familiar: "familiar",
  solid: "solid",
  automatic: "automatic",
  allCases: Object.freeze([...TIERS]),
  rawValue: (t) => TIERS.indexOf(t),
  /** `ChunkTier(rawValue:)`: null when out of range. */
  fromRawValue: (n) => (Number.isInteger(n) && n >= 0 && n < TIERS.length ? TIERS[n] : null),
  label: (t) => LABELS[TIERS.indexOf(t)],
  multiplier: (t) => MULTIPLIERS[TIERS.indexOf(t)],
  lower: (t) => TIERS[Math.max(1, TIERS.indexOf(t) - 1)] ?? "active",
  lt: (a, b) => TIERS.indexOf(a) < TIERS.indexOf(b),
  max: (a, b) => (TIERS.indexOf(a) >= TIERS.indexOf(b) ? a : b),
  /** The lowest of some tiers (undefined for none). */
  min: (ts) => minBy(ts, (a, b) => TIERS.indexOf(a) < TIERS.indexOf(b)),
});

const R = (t) => TIERS.indexOf(t);

// ───────────────────────────────────────────────────────────────────────────────────────────────
// ChunkStat

/** What the learner has shown with one chunk in one skill (a row of `chunk_stats`). */
export class ChunkStat {
  constructor(nodeId, trace) {
    this.nodeId = nodeId;
    this.trace = trace;
    this.tier = "untouched";
    /** Unaided successes (a nudge or a "nearly" counts half). */
    this.successes = 0;
    this.successDays = 0;
    this.lastSuccessDay = "";
    /** Clean successes since the last miss. */
    this.streak = 0;
    this.inSentence = 0;
    this.inConversation = 0;
    this.attempts = 0;
    this.updatedAt = 0;
  }

  copy() {
    return Object.assign(new ChunkStat(this.nodeId, this.trace), this);
  }
}

/** `[SRSCardKey: ChunkStat]`: the learner's rows, by chunk and skill. */
export class ChunkStats extends SRSKeyMap {}

// ───────────────────────────────────────────────────────────────────────────────────────────────
// ChunkMeta

/** The fixed facts about a chunk, from the content. */
export class ChunkMeta {
  constructor(id, raw) {
    this.id = id;
    this.text = isStr(raw?.text_es) ? raw.text_es : "";
    this.english = isStr(raw?.english) ? raw.english : "";
    const parts = LessonText.splitSlots(this.text);
    /** Slots named in the text. */
    this.slots = parts.filter((_, i) => i % 2 === 1);
    /** Slots this chunk can fill. */
    this.fills = Py.strings(raw?.slot_ids);
    /** The meanings it expresses (dialect variants of one phrasing share them). */
    this.codes = Py.strings(raw?.meaning_codes);
    /** frame · filler · phrase */
    this.kind = isStr(raw?.kind) ? raw.kind : this.slots.length === 0 ? "phrase" : "frame";
    this.cognate = Py.truthy(raw?.cognate);
    /** The learner is asked to say it (track `prod_and_comp`); otherwise it is only ever heard. */
    this.speakable = raw?.track === "prod_and_comp";
    const c = Py.int(raw?.complexity);
    if (c != null) {
      this.complexity = Math.max(1, Math.min(5, c));
    } else {
      // Content that has not been re-cut: the same formula the content tool uses
      const fixed = parts.filter((_, i) => i % 2 === 0).join(" ");
      const words = splitWords(LessonText.norm(fixed)).length;
      const base = words <= 2 ? 1 : words <= 4 ? 2 : words <= 6 ? 3 : words <= 9 ? 4 : 5;
      this.complexity = Math.max(1, Math.min(5, base + (this.slots.length === 0 ? 0 : 1)));
    }
  }

  get primaryTrace() { return this.speakable ? "p" : "c"; }
  /** A filler an English speaker already recognises needs no intro card. */
  get startsFamiliar() { return this.kind === "filler" && this.cognate; }
}

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Recipe

/** One thing that can be practised: a curriculum item, or one slot variant of it. */
export class Recipe {
  /**
   * @param {number} index
   * @param {string} itemId
   * @param {string|null} variantId
   * @param {boolean} speak
   * @param {string[]} chunks  every chunk the line uses, in order
   * @param {string} text
   * @param {number} source  0 authored lesson item · 1 generated chunk drill · 2 a line from the conversation
   */
  constructor(index, itemId, variantId, speak, chunks, text, source) {
    this.index = index;
    this.itemId = itemId;
    this.variantId = variantId ?? null;
    this.speak = speak;
    this.chunks = chunks;
    this.text = text;
    this.source = source;
  }

  get trace() { return this.speak ? "p" : "c"; }
}

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Learner

/** The learner's state, read-only, for costing and choosing. */
export class Learner {
  /**
   * @param {Object<string, ChunkMeta>} metas
   * @param {Object<string, string[]>} frames  the frame chunks that take each slot
   * @param {Set<string>} drillable  chunks that some drill, in any scene, practises
   * @param cards  SRSCards
   * @param stats  ChunkStats
   * @param {Set<string>} introduced
   * @param {number} now
   * @param {number} [soloNeed]
   */
  constructor(metas, frames, drillable, cards, stats, introduced, now, soloNeed = 1) {
    this.metas = metas;
    this.frames = frames;
    this.drillable = drillable;
    this.cards = cards;
    this.stats = stats;
    this.introduced = introduced;
    this.now = now;
    /** How many times a new phrase to say is practised on its own before it goes into full lines:
     * one, or two for a learner who is finding it hard (`Pacing.soloNeed`). */
    this.soloNeed = soloNeed;
  }

  /** A copy with its own `introduced` set (the rest is read-only). */
  copy() {
    return new Learner(this.metas, this.frames, this.drillable, this.cards, this.stats, new Set(this.introduced), this.now, this.soloNeed);
  }

  static frames(metas) {
    const out = {};
    for (const id of Object.keys(metas).sort()) {
      const m = metas[id];
      for (const slot of m.slots) (has(out, slot) ? out[slot] : (out[slot] = [])).push(m.id);
    }
    return out;
  }

  /** @private */
  recorded(cid, trace) {
    let t = at(this.stats, cid, trace)?.tier ?? "untouched";
    if (t === "untouched") {
      if ((at(this.cards, cid, trace)?.reps ?? 0) > 0) t = "active";
      if (this.introduced.has(cid) && (trace === "c" || (get(this.metas, cid)?.speakable ?? true))) t = "active";
    }
    return t;
  }

  /** @private */
  stored(cid, trace) {
    const t = this.recorded(cid, trace);
    const m = get(this.metas, cid);
    if (!(R(t) < R("familiar")) || m == null || !m.startsFamiliar) return t;
    // A word the learner already recognises counts as Familiar, but only once it has been
    // mentioned: on the intro card of a frame that takes it
    const mentioned = R(t) >= R("active") || m.fills.some((slot) =>
      (get(this.frames, slot) ?? []).some((f) => R(this.recorded(f, trace)) >= R("active") || (trace === "c" && R(this.recorded(f, "p")) >= R("active"))));
    return mentioned ? "familiar" : t;
  }

  /** The chunk's tier in a skill, for eligibility: being able to say a chunk includes
   * understanding it, so a chunk the learner can say is safe for a character to say. */
  tier(cid, trace) {
    return trace === "c" ? ChunkTier.max(this.stored(cid, "c"), this.stored(cid, "p")) : this.stored(cid, "p");
  }

  /** The tier the skill has earned on its own: "c" only rises with real listening passes. */
  ownTier(cid, trace) { return this.stored(cid, trace); }

  known(cid, trace) { return R(this.tier(cid, trace)) >= R("active"); }

  /** A phrase the learner can say, past its first drills, whose listening has not kept up: it has
   * never been understood on its own, or its own "c" tier is below its "p" tier. */
  compLag(cid) {
    const m = get(this.metas, cid);
    if (m == null || !m.speakable || !this.known(cid, "p") || this.fresh(cid, "p")) return false;
    if ((at(this.stats, cid, "c")?.successes ?? 0) <= 0) return true;
    return R(this.ownTier(cid, "c")) < R(this.ownTier(cid, "p"));
  }

  /** The learner can follow `cid` when a character says it: something to say must be known; a
   * phrase only ever heard may also be a variant of one they know (a meaning they already follow). */
  hearable(cid) {
    const m = get(this.metas, cid);
    if (m == null) return true;
    if (this.known(cid, "c")) return true;
    if (m.speakable || m.codes.length === 0) return false;
    const codes = new Set(m.codes);
    return Object.values(this.metas).some((o) =>
      o.id !== cid && o.codes.length > 0 && !disjoint(new Set(o.codes), codes) && this.known(o.id, "c"));
  }

  successes(cid, trace) {
    const own = at(this.stats, cid, trace)?.successes ?? 0;
    return trace === "c" ? own + (at(this.stats, cid, "p")?.successes ?? 0) : own;
  }

  /** Drills on its own a new chunk gets first: `soloNeed` for something to say, one for something only heard. */
  solos(cid) { return (get(this.metas, cid)?.speakable ?? true) ? this.soloNeed : 1; }

  /** Just introduced: still to be practised on its own (a "nearly" on the last one is enough). */
  fresh(cid, trace) {
    return this.tier(cid, trace) === "active" && this.successes(cid, trace) < this.solos(cid) - 0.5;
  }

  /** How close to the real thing a phrase the learner says may be practised:
   * 0 on its own (just introduced) · 1 in a full line · 2 as a reply to the character ·
   * 3 in a scripted exchange. One clean answer moves it up a rung; a miss sends it back to 1
   * (a Familiar phrase drops a tier on a miss, so it comes back to the streak as well).
   * Given an array of chunks: the rung a line can be practised at, that of its least practised phrase. */
  rung(cid) {
    if (Array.isArray(cid)) return this.rungOf(cid);
    if (get(this.metas, cid) == null) return 3;
    if (!this.known(cid, "p")) return -1;
    if (this.fresh(cid, "p")) return 0;
    if (R(this.tier(cid, "p")) >= R("familiar")) return 3;
    const streak = at(this.stats, cid, "p")?.streak ?? 0;
    return Math.min(3, Math.max(1, streak - (this.soloNeed - 1)));
  }

  /** The rung a line can be practised at: that of its least practised phrase. */
  rungOf(chunks) {
    if (chunks.length === 0) return 3;
    return Math.min(...chunks.map((c) => this.rung(c)));
  }

  /** Past its first drills and practised enough to be used in a scripted conversation: two
   * unaided successes, or Familiar already. */
  settled(cid, trace) {
    return this.known(cid, trace) && !this.fresh(cid, trace) && (this.successes(cid, trace) >= 2 || R(this.tier(cid, trace)) >= R("familiar"));
  }

  due(cid, trace) {
    const c = at(this.cards, cid, trace);
    if (c == null) return false;
    return c.reps > 0 && this.now >= c.due;
  }

  retrievability(cid, trace) {
    const c = at(this.cards, cid, trace);
    if (c == null || !(c.reps > 0)) return 0;
    return SRS.retrievability(Math.max(0, (this.now - c.lastReview) / SRS.secondsPerDay), c.stability);
  }

  /** The tier a chunk is charged at: one lower while it is badly overdue. */
  costTier(cid, trace) {
    const t = this.tier(cid, trace);
    if (!(R(t) > R("active"))) return t;
    const source = trace === "c" && R(this.stored(cid, "p")) > R(this.stored(cid, "c")) ? "p" : trace;
    const c = at(this.cards, cid, source);
    if (c == null || !(c.reps > 0)) return t;
    return this.retrievability(cid, source) < Pacing.overdueBelow ? ChunkTier.lower(t) : t;
  }

  /** What the chunk costs this learner in this skill. */
  cost(cid, trace) {
    const m = get(this.metas, cid);
    if (m == null) return 0;
    const t = this.costTier(cid, trace);
    let c = m.complexity * ChunkTier.multiplier(t);
    const card = at(this.cards, cid, trace);
    if (t !== "untouched" && card != null && card.reps > 0) {
      // A chunk that keeps being missed costs more than its base
      c *= Math.min(1.4, 1.0 + 0.08 * Math.max(0.0, card.difficulty - 4.5));
    }
    return c;
  }

  load(chunks, trace, factor) {
    const real = chunks.filter((c) => get(this.metas, c) != null);
    return factor * (real.reduce((s, c) => s + this.cost(c, trace), 0.0) + Pacing.join * Math.max(0, real.length - 1));
  }
}

// ───────────────────────────────────────────────────────────────────────────────────────────────
// Pacing

class FeedInput {
  /**
   * @param {LessonScene} scene
   * @param {Learner} learner
   */
  constructor(scene, learner, encountered = [], microDrills = [], stageDone = {}, budgetP = Pacing.defaultBudget,
    budgetC = Pacing.defaultBudget, cap = 6.0, introNew = true, introducedToday = 0, exclude = new Set(), batch = 0, n = 6,
    lessonId = null, lastMissionId = null, stageTimes = {}, debug = false) {
    this.scene = scene;
    this.learner = learner;
    /** Chunks met in a conversation before they were introduced, most recent first. */
    this.encountered = encountered;
    this.microDrills = microDrills;
    this.stageDone = stageDone;
    this.budgetP = budgetP;
    this.budgetC = budgetC;
    this.cap = cap;
    this.introNew = introNew;
    this.introducedToday = introducedToday;
    /** Items practised a moment ago. */
    this.exclude = exclude;
    this.batch = batch;
    this.n = n;
    /** The lesson asked for (`/api/feed?lesson=`); null = the first one not yet completed. */
    this.lessonId = lessonId;
    /** The mission played last, never served twice in a row. */
    this.lastMissionId = lastMissionId;
    /** When each stage was completed ("scene:stage" → Unix time), for least-recently-played missions. */
    this.stageTimes = stageTimes;
    /** Session replay: also say why each activity was chosen ("debug" on each activity and on
     * the feed). Only reads what the planner already worked out: the plan is the same either way. */
    this.debug = debug;
  }
}

class Planned {
  /**
   * @param {Recipe} recipe
   * @param {string} task
   * @param {number} load
   * @param {string} reason
   * @param {object|null} [tap]  A TAP item (CONTRACT §2.1) planned in place of a recipe. Its `recipe` is a stand-in: what
   *   the learner says ("p"), or for a hear check what they hear ("c").
   * @param {string[]} [heard]  What the character says in a coupled TAP item, covered on "c".
   * @param {number} [loadC]
   * @param {object|null} [why]  Why it was chosen (only with `FeedInput.debug`).
   */
  constructor(recipe, task, load, reason, tap = null, heard = [], loadC = 0, why = null) {
    this.recipe = recipe;
    this.task = task;
    this.load = load;
    this.reason = reason;
    this.tap = tap;
    this.heard = heard;
    this.loadC = loadC;
    this.why = why;
  }

  copy() {
    return new Planned(this.recipe, this.task, this.load, this.reason, this.tap, this.heard, this.loadC, this.why);
  }
}

const CAPS = { gentle: 4.0, steady: 6.0, quick: 8.0 };
const RATES = { gentle: 0.90, steady: 0.82, stretch: 0.75 };

export class Pacing {
  // Task factors and the cost of joining chunks into one line
  static listen = 0.6;
  static translate = 1.0;
  static reply = 1.2;
  static talk = 1.4;
  static join = 0.5;

  static defaultBudget = 4.0;
  static minBudget = 3.0;
  static maxBudget = 14.0;
  /** How far one success raises the budget; a miss lowers it by step * p / (1 - p), which settles
   * the success rate on near-budget activities at p. */
  static step = 0.12;
  /** A chunk's first drill is on its own; a learner whose recent answers fall under this share
   * right gets two (setting `solo_practice`: auto · one · two). */
  static strugglingBelow = 0.9;
  static accuracyWindow = 20;
  static soloNeed(setting, recentAccuracy) {
    switch (isStr(setting) ? setting : "auto") {
      case "one": return 1;
      case "two": return 2;
      default: return (recentAccuracy ?? 1) < Pacing.strugglingBelow ? 2 : 1;
    }
  }
  /** Scripted exchanges per batch, and how many of the batch's places each takes. */
  static exchangesPerBatch = 2;
  static exchangePlaces = 2;
  /** Questions asked about one clip. */
  static clipQuestionsMax = 4;
  /** Clean successes in a row after which a chunk stops taking one of the learner's active places. */
  static settledStreak(trace) { return trace === "p" ? 3 : 2; }
  /** How many phrases to listen for may be unsettled before another is introduced. */
  static listeningPipeline = 2;
  static overdueBelow = 0.75;
  static introsPerBatch = 2;
  /** New phrases to follow (never to say) per batch; they are introduced by their first listening drill. */
  static newToHearPerBatch = 1;
  /** Longer phrases to follow are only introduced when a lesson sets out to teach them. */
  static maxHeardWords = 6;
  /** Inside a lesson, drills with nothing from the lesson in them (reviews of earlier lessons)
   * per batch, unless the batch would otherwise come up short. */
  static reviewsPerLessonBatch = 2;
  /** A lesson's comprehension conversation is offered once this share of its phrases can be said. */
  static comprehensionShare = 0.6;
  /** After a miss the next activity stays under this share of the budget. */
  static afterMiss = 0.6;
  /** In a conversation a turn may run this far over the budget: the learner can have the line
   * repeated, shown or translated and can ask for a suggestion, which a drill does not allow. */
  static talkAllowance = 1.5;

  static cap(pace) {
    const k = isStr(pace) ? pace : "";
    return has(CAPS, k) ? CAPS[k] : 6.0;
  }
  static targetRate(challenge) {
    const k = isStr(challenge) ? challenge : "";
    return has(RATES, k) ? RATES[k] : 0.82;
  }
  static budget(settings, trace) {
    const v = Py.number(settings?.[trace === "p" ? "budget_p" : "budget_c"]) ?? Pacing.defaultBudget;
    return Math.max(Pacing.minBudget, Math.min(Pacing.maxBudget, v));
  }

  static factor(task) {
    switch (task) {
      case "listen": case "comprehension": return Pacing.listen;
      case "reply": case "mini_roleplay": return Pacing.reply;
      case "roleplay": return Pacing.talk;
      case "hear_check": return 0.6;
      case "assemble": return 1.0;
      case "pivot": case "pivot_step2": return 1.05;
      case "state_reply": return 1.2;
      case "stance_react": case "answer_and_steer": return 1.3;
      case "micro_exchange": return 1.4;
      default: return Pacing.translate;
    }
  }

  // MARK: the TAP slate

  /** Rung 2: the learner answers a line the character said. */
  static coupledTypes = new Set(["state_reply", "stance_react", "answer_and_steer"]);
  static rung1Types = new Set(["assemble", "pivot"]);
  /** How far over budget a combination may run before a chunk is drilled on its own again. */
  static comboAllowance = 1.15;

  static tapType(it) { return isStr(it?.tap_type) ? it.tap_type : ""; }

  /** Whether a TAP item can be served to this learner now. `allowed` is the lesson scope and `new`
   * the chunks whose intro card comes later in this batch: neither may ever be practised. */
  static tapEligible(it, L, allowed, newChunks = new Set()) {
    const type = Pacing.tapType(it);
    const metas = L.metas;
    // Correcting the character's read-back is no longer a practice type
    if (type === "fact_check") return false;
    if (type === "hear_check") {
      const ids = SRS.chunkIds(it).filter((c) => get(metas, c) != null);
      // Every phrase in the clip has been introduced, not only the one it asks about
      const carrier = LessonScene.tapCarrierChunks(it).filter((c) => get(metas, c) != null);
      if (!carrier.every((c) => L.known(c, "c") && allowed(c) && !newChunks.has(c))) return false;
      return ids.length > 0 && ids.every((c) => !L.fresh(c, "c"));
    }
    if (SRS.kind(it) !== "prod") return false;
    const coupled = Pacing.coupledTypes.has(type) || LessonScene.isCoupled(it);
    const say = LessonScene.tapProdChunks(it).filter((c) => get(metas, c) != null);
    if (say.length === 0) return false;
    for (const cid of say) {
      if (!(L.known(cid, "p") && allowed(cid) && !newChunks.has(cid) && !L.fresh(cid, "p"))) return false;
      // A reply is for phrases already said cleanly in a line
      if (coupled && L.rung(cid) < 2) return false;
    }
    if (coupled) {
      // Nothing the character says may be new: every phrase of the line has had its card
      for (const cid of LessonScene.tapHeardChunks(it)) {
        if (get(metas, cid) == null) continue;
        if (!(!newChunks.has(cid) && L.known(cid, "c") && allowed(cid))) return false;
      }
    }
    return true;
  }

  /** A TAP item's loads: what it asks the learner to say ("p") and to understand ("c"). */
  static tapLoads(it, L) {
    const type = Pacing.tapType(it);
    if (type === "hear_check") return { p: 0, c: L.load(LessonScene.tapHeardChunks(it), "c", Pacing.factor("hear_check")) };
    const p = L.load(SRS.chunkIds(it), "p", Pacing.factor(type));
    const heard = LessonScene.tapHeardChunks(it);
    return { p, c: heard.length === 0 ? 0 : L.load(heard, "c", Pacing.listen) };
  }

  /** A micro-exchange the learner can play: everything to say settled, everything heard followable. */
  static microExchangeReady(mx, L, allowed) {
    const say = Py.strings(mx?.required_chunks).filter((c) => get(L.metas, c) != null);
    const hear = Py.strings(mx?.cue_chunks).filter((c) => get(L.metas, c) != null);
    return say.every((c) => L.known(c, "p") && allowed(c) && L.settled(c, "p"))
      && hear.every((c) => L.hearable(c) && (get(L.metas, c)?.speakable !== true || allowed(c)));
  }

  // MARK: tiers

  /** @private */
  static promote(s, card) {
    const stability = card?.stability ?? 0;
    for (;;) {
      if (s.tier === "active" && s.successes >= 3 && s.successDays >= 2 && s.streak >= 1) {
        s.tier = "familiar";
      } else if (s.tier === "familiar" && stability >= 10 && s.successDays >= 3 && s.inSentence >= 1 && s.streak >= 2) {
        s.tier = "solid";
      } else if (s.tier === "solid" && stability >= 30 && s.successDays >= 5 && s.streak >= 2
        && (s.trace === "c" || (s.inConversation >= 1 && (card?.medianOnsetMs ?? 9999) <= 2500))) {
        s.tier = "automatic";
      } else {
        return;
      }
    }
  }

  /** The learner used the chunk correctly. `weight` is 1 unaided, 0.5 with a nudge or a "nearly".
   * Updates `s` in place. */
  static success(s, card, weight, sentence, conversation, now) {
    s.attempts += 1;
    s.successes += weight;
    if (weight >= 1) s.streak += 1;
    const day = Py.dayKey(now);
    if (day !== s.lastSuccessDay) {
      s.successDays += 1;
      s.lastSuccessDay = day;
    }
    if (sentence) s.inSentence += 1;
    if (conversation) s.inConversation += 1;
    if (s.tier === "untouched") s.tier = "active";
    s.updatedAt = now;
    Pacing.promote(s, card);
  }

  /** A miss drops the chunk one tier (never below Active). Updates `s` in place. */
  static miss(s, now) {
    s.attempts += 1;
    s.streak = 0;
    if (R(s.tier) > R("active")) s.tier = ChunkTier.lower(s.tier);
    s.updatedAt = now;
  }

  /** Rows for a learner who practised before tiers existed, from their FSRS cards and passed items. */
  static bootstrap(cards, introduced, passedChunks, metas) {
    const out = new Map();
    const row = (cid, trace) => out.get(kk(cid, trace)) ?? new ChunkStat(cid, trace);
    const cardEntries = entries(cards).sort((a, b) => cmpKey(a[0], b[0]));
    for (const [key, card] of cardEntries) {
      if (get(metas, key.node) == null || !(card.reps > 0)) continue;
      const s = row(key.node, key.trace);
      const good = Math.max(0, card.reps - card.lapses);
      s.tier = "active";
      s.attempts = card.reps;
      s.successes = good;
      // Days are not recorded on a card; a memory this stable took at least this many
      s.successDays = card.stability >= 30 ? 5 : card.stability >= 10 ? 3 : card.stability >= 2 ? 2 : (good > 0 ? 1 : 0);
      s.lastSuccessDay = good > 0 ? Py.dayKey(card.lastReview) : "";
      s.streak = (card.lastRating ?? 1) >= SRS.hard ? Math.min(Math.trunc(good), Pacing.settledStreak(key.trace)) : 0;
      s.inSentence = good >= 3 ? 1 : 0;
      s.updatedAt = card.lastReview;
      Pacing.promote(s, card);
      out.set(kk(key.node, key.trace), s);
    }
    // Chunks of items the learner has passed (slot fillers had no record of their own)
    const passed = passedChunks instanceof Map ? [...passedChunks.entries()] : Object.entries(passedChunks ?? {});
    passed.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    for (const [cid, passes] of passed) {
      const m = get(metas, cid);
      if (m == null || !m.speakable) continue;
      const s = row(cid, "p");
      if (s.tier === "untouched") s.tier = "active";
      s.successes = Math.max(s.successes, Math.min(passes, 3));
      s.streak = Math.max(s.streak, Math.min(passes, Pacing.settledStreak("p")));
      if (s.successDays === 0) s.successDays = 1;
      out.set(kk(cid, "p"), s);
    }
    for (const cid of [...introduced].sort()) {
      const m = get(metas, cid);
      if (m == null) continue;
      for (const trace of m.speakable ? ["p", "c"] : ["c"]) {
        const s = row(cid, trace);
        if (s.tier === "untouched") s.tier = "active";
        out.set(kk(cid, trace), s);
      }
    }
    return [...out.values()];
  }

  /** How many of the learner's active places are taken: chunks in Active that are not yet settled.
   * Only chunks some drill can settle count (`drillable`); one picked up in a conversation that
   * no drill uses would otherwise hold its place for good. */
  static activeWeight(stats, drillable) {
    const byNode = new Map();
    for (const [, s] of entries(stats)) {
      if (!drillable.has(s.nodeId)) continue;
      if (!byNode.has(s.nodeId)) byNode.set(s.nodeId, []);
      byNode.get(s.nodeId).push(s);
    }
    let total = 0.0;
    for (const node of [...byNode.keys()].sort()) {
      const rows = byNode.get(node);
      const p = rows.find((r) => r.trace === "p" && R(r.tier) >= R("active"));
      const primary = p ?? rows.find((r) => r.trace === "c");
      if (primary == null) continue;
      if (primary.tier === "active" && primary.streak < Pacing.settledStreak(primary.trace)) total += primary.trace === "p" ? 1.0 : 0.5;
    }
    return total;
  }

  // MARK: the budget

  static Outcome = Object.freeze({ clean: "clean", slow: "slow", nearly: "nearly", missed: "missed" });

  /** The budget after one graded activity of `load`. */
  static adjust(budget, load, outcome, challenge) {
    const p = Pacing.targetRate(challenge);
    const down = Pacing.step * p / (1.0 - p);
    // Only activities near the budget say anything about it: nothing under half, everything from 80%
    const weight = Math.max(0.0, Math.min(1.0, (load / budget - 0.5) / 0.3));
    let b = budget;
    switch (outcome) {
      case "clean": b += Pacing.step * weight; break;
      case "slow": break;
      case "nearly": b -= down / 2 * weight; break;
      case "missed": b -= down * weight; break;
    }
    return Py.round(Math.max(Pacing.minBudget, Math.min(Pacing.maxBudget, b)), 3);
  }

  // MARK: the feed

  static FeedInput = FeedInput;
  static Planned = Planned;

  /** Session replay: what the planner knows about one chunk (tier, successes, streak, rung, fresh,
   * due, retrievability and cost per skill). */
  static chunkDebug(L, cid) {
    const m = get(L.metas, cid);
    if (m == null) return { id: cid, in_scene: false };
    const out = {
      id: cid, text: m.text, english: m.english, kind: m.kind, complexity: m.complexity,
      speakable: m.speakable, starts_familiar: m.startsFamiliar, rung: L.rung(cid),
      introduced: L.introduced.has(cid),
    };
    for (const trace of m.speakable ? ["p", "c"] : ["c"]) {
      const st = at(L.stats, cid, trace);
      const t = {
        tier: ChunkTier.label(L.tier(cid, trace)), own_tier: ChunkTier.label(L.ownTier(cid, trace)),
        successes: L.successes(cid, trace), streak: st?.streak ?? 0,
        attempts: st?.attempts ?? 0, fresh: L.fresh(cid, trace), settled: L.settled(cid, trace),
        due: L.due(cid, trace), retrievability: Py.round(L.retrievability(cid, trace), 3),
        cost: Py.round(L.cost(cid, trace), 2),
      };
      const c = at(L.cards, cid, trace);
      if (c != null && c.reps > 0) {
        t.reps = c.reps;
        t.lapses = c.lapses;
        t.stability_days = Py.round(c.stability, 2);
        t.difficulty = Py.round(c.difficulty, 2);
        t.due_in_days = Py.round((c.due - L.now) / SRS.secondsPerDay, 2);
        if (c.medianOnsetMs != null) t.median_onset_ms = c.medianOnsetMs;
      }
      if (trace === "c" && m.speakable) t.listening_lags = L.compLag(cid);
      out[trace] = t;
    }
    return out;
  }

  /** The next batch: intro cards for new chunks, each followed by drills of that chunk alone, and
   * drills that are each as heavy as the budget allows. Also returns the chunks to mark introduced
   * when intro cards are switched off (with them on, nothing is: the app reports each card seen).
   * @returns {{feed: object, introducedNow: string[]}} */
  static buildFeed(x) {
    const scene = x.scene;
    const L = x.learner.copy();
    const metas = L.metas;
    const meta = (cid) => get(metas, cid);
    const budget = (trace) => (trace === "p" ? x.budgetP : x.budgetC);
    const recipesOf = (cid) => get(scene.recipesByChunk, cid) ?? [];

    // The unit. With lessons, new material comes only from the active lesson (plus anything an
    // earlier lesson left untaught), and the lesson's comprehension conversation and capstone
    // take the place of the free-form conversations. Once every lesson is done: review, with
    // the open-roleplay missions in rotation.
    const unit = Pacing.lessonFocus(scene, x.stageDone, x.lessonId);
    const cur = unit.lesson;
    let lessonChunks = new Set();
    const priorChunks = new Set();
    if (cur != null) {
      lessonChunks = new Set(cur.allChunks);
      for (const l of scene.lessons) if (l.number < cur.number) for (const c of l.allChunks) priorChunks.add(c);
    }
    const curTargets = new Set(cur?.targetChunks ?? []);
    const authoredComp = new Set(scene.lessons.flatMap((l) => l.compChunks));
    /** What a drill inside a lesson may use: this lesson's and earlier lessons' chunks, free
     * cognates, and whatever the learner already knew (from another scene, say). */
    const allowed = (cid) => {
      const m = meta(cid);
      if (cur == null || m == null) return true;
      return lessonChunks.has(cid) || priorChunks.has(cid) || m.startsFamiliar || x.learner.known(cid, "c");
    };

    const eligible = (r) => r.chunks.every((c) => meta(c) == null || (L.known(c, r.trace) && allowed(c)));
    const freshIn = (r) => r.chunks.filter((c) => meta(c) != null && L.fresh(c, r.trace));
    const baseLoad = (r) => L.load(r.chunks, r.trace, r.speak ? Pacing.translate : Pacing.listen);

    const usedItems = new Set();
    const covered = new Set();

    /** Chunks getting their intro card in this batch. */
    const newChunks = [];

    /** The first drill of `cid`: the lightest line with nothing else new in it. A slot filler is
     * practised inside a frame ("Quisiera un té caliente"), never as a bare word, when a line
     * allows it. `partner` are chunks that may be new alongside it: the ones on the same intro
     * card, or on a card earlier in this batch. */
    const soloRecipe = (cid, trace, avoid = new Set(), prefer = new Set(), partner = new Set(), pair = null) => {
      const filler = meta(cid)?.kind === "filler" && trace === "p";
      const pool = recipesOf(cid).map((i) => scene.recipes[i]).filter((r) =>
        // Never a chunk whose intro card comes later in this batch
        r.trace === trace && eligible(r) && !r.chunks.some((c) => c !== cid && !partner.has(c) && newChunks.includes(c)));
      const others = (r) => freshIn(r).filter((c) => c !== cid && !partner.has(c)).length;
      const both = pair != null ? new Set([cid, pair]) : new Set();
      const key = (r) => {
        let shape = 0.0;
        if (filler) shape = r.chunks.length === 1 ? 1 : 0;
        // A frame introduced with a filler: the line of exactly the two
        if (pair != null) {
          const rs = new Set(r.chunks);
          const same = rs.size === both.size && [...rs].every((c) => both.has(c));
          shape = same ? 0 : (r.chunks.length === 1 ? 2 : 1);
        }
        return [others(r), shape, r.chunks.length, avoid.has(r.itemId + "|" + (r.variantId ?? "")) ? 1 : 0,
          r.chunks.some((c) => prefer.has(c)) ? 0 : 1, baseLoad(r)];
      };
      const best = minBy(pool, (a, b) => {
        const ka = key(a), kb = key(b);
        for (let i = 0; i < Math.min(ka.length, kb.length); i++) if (ka[i] !== kb[i]) return ka[i] < kb[i];
        return a.index < b.index;
      });
      // Re-cut content always has a clean solo line. Older content may not: the least crowded will do.
      if (best != null && scene.recut && others(best) > 0 && pool.some((r) => others(r) === 0)) return null;
      return best ?? null;
    };

    /** The line a reply answers is one the learner can follow: every phrase of it known, and
     * none whose intro card comes later in this batch. */
    const cueKnown = (cue) =>
      Py.strings(cue?.chunk_ids).every((c) => meta(c) == null || (L.known(c, "c") && allowed(c) && !newChunks.includes(c)));

    // TAP items (CONTRACT §2.1): eligible ones, planned as stand-in recipes
    const tapEligibleCache = new Map();
    const tapOK = (it) => {
      const id = SRS.id(it);
      if (tapEligibleCache.has(id)) return tapEligibleCache.get(id);
      // Judged on the learner as the batch starts: a chunk known only through an intro card
      // later in this batch (a cognate named on its frame's card, say) is not yet usable
      const v = Pacing.tapEligible(it, x.learner, allowed, new Set(newChunks));
      tapEligibleCache.set(id, v);
      return v;
    };
    const tapPlan = (whole, reason) => {
      let it = whole;
      const id = SRS.id(it);
      if (usedItems.has(id) || !tapOK(it)) return null;
      const type = Pacing.tapType(it);
      const hear = type === "hear_check";
      // A clip is asked about as many of its details as the listening budget takes: two at least
      const more = Py.array(it.followups).filter((q) => q != null && typeof q === "object" && !Array.isArray(q));
      if (hear && more.length > 0) {
        const keep = [];
        let ids = SRS.chunkIds(it);
        for (const q of more.slice(0, Math.max(0, Pacing.clipQuestionsMax - 1))) {
          const next = ids.concat(SRS.chunkIds(q));
          if (keep.length > 0 && L.load(next, "c", Pacing.factor("hear_check")) > x.budgetC * Pacing.comboAllowance) break;
          keep.push(q);
          ids = next;
        }
        it = { ...it, followups: keep };
      }
      const loads = Pacing.tapLoads(it, L);
      if (hear) {
        if (loads.c > x.budgetC * Pacing.comboAllowance) return null;
      } else {
        if (loads.p > x.budgetP * Pacing.comboAllowance) return null;
        if (LessonScene.isCoupled(it) && loads.c > x.budgetC * Pacing.comboAllowance) return null;
      }
      const chunks = (hear ? LessonScene.tapHeardChunks(it) : LessonScene.tapProdChunks(it)).filter((c) => meta(c) != null);
      const pos = scene.tapItems.findIndex((t) => SRS.id(t) === id);
      const r = new Recipe(scene.recipes.length + (pos >= 0 ? pos : 0), id, null, !hear, chunks, LessonScene.target(it), 3);
      const heard = hear || !LessonScene.isCoupled(it) ? [] : LessonScene.tapHeardChunks(it).filter((c) => meta(c) != null);
      return new Planned(r, type, hear ? loads.c : loads.p, reason, it, heard, loads.c);
    };
    /** TAP items that practise `cid` in `trace`. */
    const tapPool = (cid, trace) =>
      (get(scene.tapItemsByChunk, cid) ?? []).map((id) => get(scene.tapItemsById, id)).filter((it) => it != null).filter((it) =>
        trace === "p"
          ? SRS.kind(it) === "prod" && LessonScene.tapProdChunks(it).includes(cid)
          : (Pacing.tapType(it) === "hear_check" || LessonScene.isCoupled(it) ? LessonScene.tapHeardChunks(it) : []).includes(cid));
    /** Past its first drills, a chunk is no longer drilled on its own when something combines it
     * with other phrases (a longer line, or a TAP item). */
    const retiredCache = new Map();
    const retired = (cid, trace) => {
      const k = kk(cid, trace);
      if (retiredCache.has(k)) return retiredCache.get(k);
      let v = false;
      if (meta(cid) != null && L.known(cid, trace) && !L.fresh(cid, trace)) {
        v = recipesOf(cid).some((i) => {
          const r = scene.recipes[i];
          return r.trace === trace && r.chunks.length > 1 && eligible(r) && freshIn(r).length === 0
            && !r.chunks.some((c) => c !== cid && newChunks.includes(c));
        }) || tapPool(cid, trace).some(tapOK);
      }
      retiredCache.set(k, v);
      return v;
    };

    /** The heaviest line with `cid` that fits the budget (or the lightest, if none fits).
     * A retired chunk is only ever practised in combination with others. A line whose every
     * phrase has been said cleanly in a line becomes a reply to the character, when it answers
     * something the character asks. */
    const bestRecipe = (cid, trace, pending, limit = null) => {
      const b = limit ?? budget(trace);
      const all = recipesOf(cid).map((i) => scene.recipes[i]).filter((r) =>
        r.trace === trace && !usedItems.has(r.itemId) && eligible(r) && freshIn(r).length === 0);
      if (all.length === 0) return null;
      let pool = all;
      if (retired(cid, trace)) {
        const combos = all.filter((r) => r.chunks.length > 1);
        if (combos.length > 0) pool = combos;
      }
      const plan = (r) => {
        const plain = baseLoad(r);
        const cue = get(scene.replyCues, r.itemId);
        if (r.speak && cue != null && cueKnown(cue) && L.rungOf(r.chunks) >= 2) {
          const asReply = L.load(r.chunks, "p", Pacing.reply);
          if (asReply <= b * Pacing.comboAllowance) return new Planned(r, "reply", asReply, "");
        }
        return new Planned(r, r.speak ? "translate" : "listen", plain, "");
      };
      const plans = pool.map(plan);
      const score = (p) => {
        const extra = p.recipe.chunks.filter((c) => c !== cid && pending.has(kk(c, trace))).length;
        return p.load + 0.75 * extra - (x.exclude.has(p.recipe.itemId) ? 2.0 : 0.0);
      };
      const fits = plans.filter((p) => p.load <= b);
      const best = maxBy(fits, (a, c) => (score(a) !== score(c) ? score(a) < score(c) : a.recipe.index > c.recipe.index));
      if (best != null) return best;
      return minBy(plans, (a, c) => (a.load !== c.load ? a.load < c.load : a.recipe.index < c.recipe.index)) ?? null;
    };

    // 1. New chunks, while the learner has active places free
    const needsIntro = (cid) => {
      const m = meta(cid);
      if (m == null || m.startsFamiliar) return false;
      return L.tier(cid, m.primaryTrace) === "untouched";
    };
    /** A frame is introduced with a filler the learner can already say. */
    const exampleFiller = (m, slot) => {
      const trace = m.primaryTrace;
      const options = get(scene.fillers, slot) ?? [];
      const ready = options.map((id) => meta(id)).filter((f) => f != null)
        .filter((f) => f.startsFamiliar || (L.known(f.id, trace) && !L.fresh(f.id, trace)));
      // Show the frame with a phrase that had its own card, if there is one
      return ready.find((f) => !f.startsFamiliar) ?? ready[0] ?? null;
    };
    const introReady = (cid) => {
      const m = meta(cid);
      if (m == null) return false;
      if (scene.recut) {
        for (const slot of m.slots) {
          if ((get(scene.fillers, slot) ?? []).length > 0 && exampleFiller(m, slot) == null) return false;
        }
      }
      return true;
    };

    const queue = [];
    const enqueue = (cid) => { if (needsIntro(cid) && !queue.includes(cid)) queue.push(cid); };
    const enqueueLine = (line) => {
      // A lesson's own order is deliberate (a frame comes with its first filler, see below).
      // Elsewhere, within one line: fillers and fixed phrases before the frames that carry them
      if (scene.lessons.length === 0) for (const cid of line) if (meta(cid)?.kind !== "frame") enqueue(cid);
      for (const cid of line) enqueue(cid);
    };
    /** A frame with words of its own ("en tamaño {DRINK_SIZE}", not a bare slot). */
    const wordedFrame = (cid) => {
      const m = meta(cid);
      if (m == null || m.slots.length === 0 || !m.speakable) return false;
      return LessonText.norm(fixedPart(m.text)) !== "";
    };
    // A whole sentence met in a conversation is too much to learn as one new chunk
    const learnable = (cid) => { const m = meta(cid); return m != null ? Pacing.learnableWhenMet(m) : false; };
    const inLessonScope = (cid) => cur == null || lessonChunks.has(cid) || priorChunks.has(cid);
    for (const cid of x.encountered) if (learnable(cid) && inLessonScope(cid)) enqueue(cid);
    for (const cid of x.microDrills) if (learnable(cid) && inLessonScope(cid)) enqueue(cid);
    if (cur != null) {
      // Anything an earlier lesson left untaught, then this lesson's phrases in order, then
      // what the lessons so far teach to follow
      for (const l of scene.lessons) if (l.number < cur.number) enqueueLine(l.targetChunks);
      enqueueLine(cur.targetChunks);
      for (const l of scene.lessons) if (l.number <= cur.number) for (const cid of l.compChunks) enqueue(cid);
    } else if (unit.allDone) {
      for (const l of scene.lessons) enqueueLine(l.targetChunks);
      for (const l of scene.lessons) for (const cid of l.compChunks) enqueue(cid);
    }
    // The lesson in authored order, with what the conversations need slotted in: the short
    // one's phrases after the first tier, the full one's after the second
    let stage = 0;
    const conversationNeeds = (tier) => {
      if (stage < 1 && tier >= 2) {
        stage = 1;
        for (const line of Pacing.conversationLines(scene, "mini", L)) enqueueLine(line);
      }
      if (stage < 2 && tier >= 3) {
        stage = 2;
        for (const line of Pacing.conversationLines(scene, "full", L)) enqueueLine(line);
      }
    };
    if (scene.lessons.length === 0) {
      for (const r of scene.recipes) {
        conversationNeeds(r.source === 0 ? SRS.tier(get(scene.items, r.itemId) ?? {}) : 9);
        enqueueLine(r.chunks);
      }
      conversationNeeds(9);
    }

    let room = x.cap - Pacing.activeWeight(L.stats, L.drillable);
    let daily = Math.trunc(3 * x.cap) - x.introducedToday;
    // Listening keeps to a share of the batch, so speaking stays the main work; and a new
    // phrase to listen for waits until the last one has settled
    const listenQuota = Math.max(2, Math.trunc(x.n / 3));
    let listenCount = 0;
    let listeningUnsettled = scene.recipeChunks.filter((cid) => {
      const m = meta(cid);
      if (m == null || m.speakable || L.tier(cid, "c") !== "active") return false;
      return (at(L.stats, cid, "c")?.streak ?? 0) < Pacing.settledStreak("c");
    }).length;
    // Something only ever heard gets no card to repeat. With "New phrases first" it gets a card
    // to read and hear (never to say) before its first listening drill; without, it is
    // introduced by that drill (`silent`, marked introduced when the feed is served). One a
    // batch, and a long one only when a lesson sets out to teach it.
    let speakingNew = 0;
    const silent = [];
    /** A frame and the filler introduced on the same card, each way round. */
    const partnerOf = new Map();
    // Session replay: why each phrase waiting for its card did or did not get one (debug only)
    const introNotes = [];
    const note = (cid, outcome) => {
      if (x.debug && introNotes.length < 40) introNotes.push({ chunk: cid, text: meta(cid)?.text ?? "", outcome });
    };
    const roomAtStart = room, dailyAtStart = daily, listeningUnsettledAtStart = listeningUnsettled;
    for (const cid of [...queue]) {
      if ((speakingNew >= Pacing.introsPerBatch && silent.length >= Pacing.newToHearPerBatch) || daily <= 0) {
        note(cid, daily <= 0 ? "stopped here: today's limit on new phrases is used up" : "stopped here: this batch has its new phrases");
        break;
      }
      if (newChunks.includes(cid)) continue;
      const m = meta(cid);
      if (m == null) continue;
      // Slot fillers are practised inside their frame. A frame none of whose fillers is known
      // yet is introduced together with the first one waiting, on one card ("En tamaño
      // pequeño"); a filler whose frame is still waiting waits for it.
      let partner = null;
      if (scene.recut && m.speakable) {
        if (wordedFrame(cid)) {
          const slot = m.slots.find((s) => (get(scene.fillers, s) ?? []).length > 0 && exampleFiller(m, s) == null);
          if (slot !== undefined) {
            partner = queue.find((q) => {
              const f = meta(q);
              if (f == null || f.kind !== "filler" || !f.speakable || !f.fills.includes(slot)) return false;
              return !newChunks.includes(q) && needsIntro(q);
            }) ?? null;
            if (partner == null) {
              note(cid, "waits: a frame with no filler ready to show it with");
              continue;
            }
          }
        } else if (m.kind === "filler") {
          const frames = m.fills.flatMap((s) => get(L.frames, s) ?? []).filter(wordedFrame);
          if (!frames.some((f) => L.known(f, "p")) && frames.some((f) => queue.includes(f) && needsIntro(f))) {
            note(cid, "waits: a filler whose frame has not been introduced yet");
            continue;
          }
        }
      }
      if (!(partner != null || introReady(cid))) {
        note(cid, "waits: no known filler to show it with");
        continue;
      }
      if (m.speakable ? speakingNew >= Pacing.introsPerBatch : silent.length >= Pacing.newToHearPerBatch) {
        note(cid, m.speakable ? `waits: this batch already has ${Pacing.introsPerBatch} new phrases to say` : "waits: this batch already has its new phrase to follow");
        continue;
      }
      if (!m.speakable && Pacing.words(m) > Pacing.maxHeardWords && !authoredComp.has(cid)) {
        note(cid, "skipped: too long to learn by ear unless a lesson teaches it");
        continue;
      }
      const weight = (m.speakable ? 1.0 : 0.5) + (partner == null ? 0 : 1.0);
      if (room < weight) {
        note(cid, `waits: no active place free (room ${dtext(Py.round(room, 2))} < ${dtext(weight)})`);
        continue;
      }
      const solos = L.solos(cid);
      if (!m.speakable) {
        if (listeningUnsettled >= Pacing.listeningPipeline || listenCount + solos > listenQuota) {
          note(cid, listeningUnsettled >= Pacing.listeningPipeline ? `waits: ${listeningUnsettled} phrases to follow are still unsettled` : "waits: the batch's listening share is used");
          continue;
        }
        listenCount += solos;
        listeningUnsettled += 1;
      }
      // Only introduce what can then be practised on its own
      L.introduced.add(cid);
      if (partner != null) L.introduced.add(partner);
      // (a phrase to follow that no drill uses at all is introduced by its card alone)
      const cardOnly = x.introNew && !m.speakable && recipesOf(cid).length === 0;
      const withSet = new Set(newChunks);
      if (partner != null) withSet.add(partner);
      if (!cardOnly && soloRecipe(cid, m.primaryTrace, undefined, undefined, withSet, partner) == null) {
        L.introduced.delete(cid);
        if (partner != null) L.introduced.delete(partner);
        if (!m.speakable) {
          listenCount -= solos;
          listeningUnsettled -= 1;
        }
        note(cid, "waits: no line to practise it on its own yet");
        continue;
      }
      note(cid, partner != null ? `introduced, on one card with ${partner}` : "introduced");
      room -= weight;
      daily -= partner == null ? 1 : 2;
      newChunks.push(cid);
      if (partner != null) {
        newChunks.push(partner);
        partnerOf.set(cid, partner);
        partnerOf.set(partner, cid);
      }
      if (m.speakable) speakingNew += 1; else silent.push(cid);
    }

    const introPlans = [];
    newChunks.forEach((cid, ni) => {
      const m = meta(cid);
      if (m == null) return;
      // A filler introduced on its frame's card has no card or drill of its own
      const partner = partnerOf.get(cid) ?? null;
      if (partner != null && m.slots.length === 0) return;
      const act = { type: "intro", chunk_ids: partner != null ? [cid, partner] : [cid] };
      const shown = new Set();
      // What its first drill may use besides itself: its partner, and anything whose card
      // comes earlier in this batch
      const alongside = new Set(newChunks.slice(0, ni));
      if (partner != null) alongside.add(partner);
      if (m.slots.length > 0) {
        let phrase = m.text, english = m.english;
        let also = [];
        for (const slot of m.slots) {
          let ex = null;
          if (partner != null) {
            const pm = meta(partner);
            ex = pm != null && pm.fills.includes(slot) ? pm : null;
          }
          if (ex == null) ex = exampleFiller(m, slot);
          if (ex != null) shown.add(ex.id);
          const first = get(scene.slotFirst, slot);
          phrase = replaceAll(phrase, `{${slot}}`, ex?.text ?? first?.es ?? "…");
          english = replaceAll(english, `{${slot}}`, ex?.english ?? first?.en ?? "…");
          also = also.concat((get(scene.fillers, slot) ?? []).map((id) => meta(id)).filter((f) => f != null)
            .filter((f) => f.startsFamiliar && f.id !== ex?.id).map((f) => f.text));
        }
        act.phrase = phrase;
        act.english = english;
        if (also.length > 0) act.also = also.slice(0, 3);
      }
      const drills = [];
      const seen = new Set();
      for (let i = 0; i < L.solos(cid); i++) {
        // The first drill is the line the card showed; the next varies it
        const r = soloRecipe(cid, m.primaryTrace, seen, seen.size === 0 ? shown : new Set(), alongside, partner);
        if (r == null) break;
        seen.add(r.itemId + "|" + (r.variantId ?? ""));
        const drill = new Planned(r, r.speak ? "translate" : "listen", baseLoad(r), "New");
        if (x.debug) {
          drill.why = {
            step: "new phrase", how: "the lightest line with nothing else new in it (first drill of a phrase introduced in this batch)",
            target: { chunk: cid, trace: m.primaryTrace, reason: "New" },
            solo_drill: drills.length + 1, solo_drills_needed: L.solos(cid),
            may_be_new_alongside: [...alongside].sort(),
          };
        }
        drills.push(drill);
        usedItems.add(r.itemId);
      }
      // A phrase only ever heard: the card shows and plays it, and asks for nothing
      if (!m.speakable) act.listen_only = true;
      if (x.debug) {
        act.debug = {
          step: "new phrase", how: "next in the intro queue with an active place free",
          target: { chunk: cid, trace: m.primaryTrace, reason: "New" },
          queue_position: queue.indexOf(cid), partner: partner ?? null,
          solo_drills_needed: L.solos(cid),
          chunks: (partner != null ? [cid, partner] : [cid]).map((c) => Pacing.chunkDebug(x.learner, c)),
        };
      }
      introPlans.push({ intro: x.introNew ? act : null, drills });
    });

    // 2. Everything else, most pressing first, each as heavy as the budget allows
    let slots = Math.max(0, x.n - introPlans.reduce((s, p) => s + p.drills.length, 0));
    const others = [];
    const chunkIds = scene.recipeChunks;

    const targets = []; // { key: { node, trace }, reason, solo }: chunk + skill, reason, drill it alone
    const listed = new Set();
    const target = (cid, trace, reason, solo = false) => {
      const k = kk(cid, trace);
      if (meta(cid) == null || listed.has(k) || newChunks.includes(cid)) return;
      if (trace === "p" && meta(cid)?.speakable !== true) return;
      listed.add(k);
      targets.push({ key: { node: cid, trace }, reason, solo });
    };
    // Chunks introduced earlier that still owe a drill on their own
    for (const cid of chunkIds) {
      const m = meta(cid);
      if (m == null) continue;
      if (L.fresh(cid, m.primaryTrace)) target(cid, m.primaryTrace, "New", true);
    }
    for (const cid of x.microDrills) if (L.known(cid, "p")) target(cid, "p", "Conversation repair");
    const due = [];
    for (const cid of chunkIds) {
      for (const trace of ["p", "c"]) if (L.due(cid, trace) && L.known(cid, trace)) due.push([cid, trace, L.retrievability(cid, trace)]);
    }
    for (const d of stableSorted(due, (a, b) => a[2] < b[2])) target(d[0], d[1], "Review");
    // Listening that has not kept up with speaking gets its own checks ("c" rises only on real
    // listening passes, never on the back of "p")
    for (const cid of chunkIds) if (L.compLag(cid)) target(cid, "c", "Listening check");
    const learning = [];
    for (const cid of chunkIds) {
      const m = meta(cid);
      if (m == null) continue;
      const trace = m.primaryTrace;
      if (L.tier(cid, trace) === "active" && (at(L.stats, cid, trace)?.streak ?? 0) < Pacing.settledStreak(trace)) {
        learning.push([cid, trace, at(L.stats, cid, trace)?.successes ?? 0]);
      }
    }
    for (const a of stableSorted(learning, (p, q) => p[2] < q[2])) target(a[0], a[1], "Practice");
    const pending = new Set(targets.map((t) => kk(t.key.node, t.key.trace)));
    // Inside a lesson, earlier lessons keep coming back as review, a couple of drills a batch
    let outside = 0;
    const outOfLesson = (r) => cur != null && !r.chunks.some((c) => lessonChunks.has(c));
    const lessonLine = (r) => {
      if (cur == null) return false;
      return cur.itemIds.includes(r.itemId) || r.chunks.some((c) => curTargets.has(c));
    };
    const take = (planned) => {
      usedItems.add(planned.recipe.itemId);
      const s2 = Py.dict(planned.tap?.step2);
      if (s2 != null) usedItems.add(SRS.id(s2));
      for (const q of Py.array(planned.tap?.followups)) {
        if (q != null && typeof q === "object" && !Array.isArray(q)) usedItems.add(SRS.id(q));
      }
      if (!planned.recipe.speak) listenCount += 1;
      if (outOfLesson(planned.recipe)) outside += 1;
      for (const cid of planned.recipe.chunks) {
        covered.add(kk(cid, planned.recipe.trace));
        pending.delete(kk(cid, planned.recipe.trace));
      }
      // A coupled item also checks the listening of what the character says
      for (const cid of planned.heard) {
        covered.add(kk(cid, "c"));
        pending.delete(kk(cid, "c"));
      }
      others.push(planned);
    };
    /** Value of a TAP item for target (`cid`, `trace`), across both skills (set cover). */
    const tapValue = (p, cid, trace) => {
      const it = p.tap;
      if (it == null) return 0;
      const type = Pacing.tapType(it);
      const coupled = LessonScene.isCoupled(it);
      const said = p.recipe.speak ? p.recipe.chunks : [];
      const heard = p.recipe.speak ? p.heard : p.recipe.chunks;
      const coverP = said.filter((c) => (c === cid && trace === "p") || pending.has(kk(c, "p"))).length;
      const coverC = heard.filter((c) => (c === cid && trace === "c") || pending.has(kk(c, "c")) || L.compLag(c)).length;
      let s = coverP + 0.8 * coverC;
      if (coupled && coverP > 0 && coverC > 0) s += 1.2;
      if (trace === "p") {
        // The highest rung the phrases allow wins (eligibility has already checked they do)
        s += Pacing.coupledTypes.has(type) ? 1.0 : 0.3;
      } else if (type === "hear_check" && (L.compLag(cid) || L.due(cid, "c"))) {
        s += 1.0;
      }
      if (type === "pivot" && said.some((c) => (at(L.cards, c, "p")?.medianOnsetMs ?? 0) > 2500)) s += 0.8;
      s += 0.5 * Math.min(1.0, p.load / Math.max(0.1, budget(p.recipe.trace)));
      if (x.exclude.has(p.recipe.itemId)) s -= 2.0;
      return s;
    };
    const bestTap = (cid, trace, reason) => {
      let best = null;
      for (const it of tapPool(cid, trace)) {
        const p = tapPlan(it, reason);
        if (p == null) continue;
        const v = tapValue(p, cid, trace);
        if (best == null || v > best[1]) best = [p, v];
      }
      return best;
    };
    /** The same measure for a recipe, so the two compete on one scale. */
    const recipeValue = (p, cid, trace) => {
      const cover = p.recipe.chunks.filter((c) => c === cid || pending.has(kk(c, trace))).length;
      let s = cover * (trace === "c" ? 0.8 : 1.0);
      if (p.task === "reply") s += 1.0;
      if (p.recipe.chunks.length === 1 && retired(cid, trace)) s -= 1.5;
      s += 0.5 * Math.min(1.0, p.load / Math.max(0.1, budget(trace)));
      if (x.exclude.has(p.recipe.itemId)) s -= 2.0;
      return s;
    };
    // Scripted exchanges (the top rung): several turns with the character, each a full line.
    // One is ready once every phrase it needs said has been said cleanly in a line and as a
    // reply, and every phrase the character says has been introduced. They come first: what
    // an exchange covers is not drilled again in this batch.
    const chosenExchanges = [];
    const exchangeWhy = [];
    /** Session replay: what became of each target (debug only). */
    const targetNotes = new Map();
    const exchangeTurns = (rail) => Py.array(rail?.turns).filter((t) => t != null && typeof t === "object" && !Array.isArray(t));
    const exchangeSaid = (rail) => {
      const out = [];
      for (const t of exchangeTurns(rail)) for (const cid of Py.strings(t.chunk_ids)) if (meta(cid) != null && !out.includes(cid)) out.push(cid);
      return out;
    };
    const exchangeReady = (id, rail) => {
      if (cur != null && isStr(rail.lesson_id)) {
        const l = scene.lesson(rail.lesson_id);
        if (l != null && l.number > cur.number) return false;
      }
      // Not one played a few minutes ago
      const last = get(x.stageTimes, `${scene.key}:xch:${id}`);
      if (last != null && L.now - last < 600) return false;
      const turns = exchangeTurns(rail);
      if (turns.length === 0) return false;
      for (const t of turns) {
        const say = Py.strings(t.chunk_ids).filter((c) => meta(c) != null);
        if (!say.every((c) => x.learner.known(c, "p") && allowed(c) && !newChunks.includes(c) && x.learner.rung(c) >= 3)) return false;
        if (L.load(say, "p", Pacing.reply) > x.budgetP * Pacing.talkAllowance) return false;
      }
      return LessonScene.railHeardChunks(rail).every((c) => meta(c) == null || (x.learner.known(c, "c") && allowed(c) && !newChunks.includes(c)));
    };
    const unsettledP = (cid) =>
      L.due(cid, "p") || (L.tier(cid, "p") === "active" && (at(L.stats, cid, "p")?.streak ?? 0) < Pacing.settledStreak("p"));
    if (x.n >= 4) {
      const ready = [];
      for (const id of scene.exchangeOrder) {
        const rail = get(scene.exchanges, id);
        if (rail != null && exchangeReady(id, rail)) ready.push([id, rail]);
      }
      let reviewOnly = 0;
      const value = (e) => {
        const said = exchangeSaid(e[1]);
        let v = 0.0;
        for (const cid of said) {
          if (covered.has(kk(cid, "p"))) continue;
          v += unsettledP(cid) || pending.has(kk(cid, "p")) ? 1.0 : 0.25;
        }
        if (said.some((c) => curTargets.has(c))) v += 0.5;
        // Never played before: a little ahead of one that has been
        if (get(x.stageTimes, `${scene.key}:xch:${e[0]}`) == null) v += 0.3;
        return v;
      };
      while (chosenExchanges.length < Pacing.exchangesPerBatch && ready.length > 0) {
        const bestIx = maxBy(ready.map((_, i) => i), (a, b) => value(ready[a]) < value(ready[b]));
        if (bestIx == null) break;
        const best = ready[bestIx];
        const said = exchangeSaid(best[1]);
        const inLesson = cur == null || said.some((c) => lessonChunks.has(c));
        // Something in it still needs practice; and inside a lesson at most one is pure review
        if (value(best) < 1.0 || (!inLesson && reviewOnly >= 1)) {
          ready.splice(bestIx, 1);
          continue;
        }
        if (!inLesson) reviewOnly += 1;
        if (x.debug) {
          const key = `${scene.key}:xch:${best[0]}`;
          exchangeWhy.push({
            step: "exchange", how: "the ready scripted exchange worth most: 1 per phrase still needing practice, 0.25 per other phrase not yet covered in this batch, +0.5 if it has one of the lesson's phrases, +0.3 if never played",
            exchange: best[0], value: Py.round(value(best), 2), needs_at_least: 1.0,
            ready_exchanges: ready.map((e) => ({ id: e[0], value: Py.round(value(e), 2) })),
            phrases_said: said.map((cid) => ({
              chunk: cid, covered_already: covered.has(kk(cid, "p")),
              needs_practice: unsettledP(cid) || pending.has(kk(cid, "p")),
            })),
            has_lesson_phrase: said.some((c) => curTargets.has(c)), in_lesson: inLesson,
            played_before: get(x.stageTimes, key) != null,
            chunks: said.concat(LessonScene.railHeardChunks(best[1]).filter((c) => meta(c) != null && !said.includes(c))).map((c) => Pacing.chunkDebug(L, c)),
          });
        }
        chosenExchanges.push(best[1]);
        for (const cid of said) {
          covered.add(kk(cid, "p"));
          pending.delete(kk(cid, "p"));
        }
        for (const cid of LessonScene.railHeardChunks(best[1])) {
          if (meta(cid) == null) continue;
          covered.add(kk(cid, "c"));
          pending.delete(kk(cid, "c"));
        }
        for (const t of exchangeTurns(best[1])) usedItems.add(SRS.id(t));
        ready.splice(bestIx, 1);
      }
      slots = Math.max(0, slots - Pacing.exchangePlaces * chosenExchanges.length);
    }

    // Three passes: the second lets listening past its share if the batch would otherwise be
    // short; the third, only when the batch would otherwise be empty, lets a phrase past its
    // first drills be practised on its own. Otherwise it never is: it comes back inside a line.
    for (let pass = 0; pass < 3; pass++) {
      const relaxed = pass >= 1;
      const alone = pass === 2;
      if (alone && !(others.length === 0 && introPlans.length === 0 && chosenExchanges.length === 0)) break;
      for (let ti = 0; ti < targets.length; ti++) {
        const { key, reason, solo } = targets[ti];
        const kkey = kk(key.node, key.trace);
        if (others.length >= slots) break;
        if (covered.has(kkey)) {
          if (x.debug && !targetNotes.has(kkey)) targetNotes.set(kkey, "covered by an activity chosen for another target");
          continue;
        }
        if (key.trace === "c" && !relaxed && listenCount >= listenQuota) {
          if (x.debug) targetNotes.set(kkey, `left: the batch's listening share (${listenQuota}) was used`);
          continue;
        }
        let planned = null;
        let why = {};
        if (solo) {
          const r = soloRecipe(key.node, key.trace);
          if (r != null && !usedItems.has(r.itemId)) {
            planned = new Planned(r, r.speak ? "translate" : "listen", baseLoad(r), reason);
            if (x.debug) why = { picked: "solo", how: "still owes a drill on its own: the lightest line with nothing else new in it" };
          }
        } else {
          // A recipe and a TAP item compete on what they cover in both skills
          const br = bestRecipe(key.node, key.trace, pending);
          const rec = br != null ? new Planned(br.recipe, br.task, br.load, reason) : null;
          const tapReason = key.trace === "c" && reason === "Practice" ? "Listening check" : reason;
          const tap = bestTap(key.node, key.trace, tapReason);
          if (rec != null && tap != null) {
            const rv = recipeValue(rec, key.node, key.trace);
            planned = tap[1] >= rv ? tap[0] : rec;
            if (x.debug) {
              why = {
                picked: tap[1] >= rv ? "tap" : "recipe",
                how: "the best TAP item and the best plain line for this phrase compete on value; the TAP item wins a tie",
                tap_value: Py.round(tap[1], 3), recipe_value: Py.round(rv, 3),
                tap_candidate: { item: tap[0].recipe.itemId, type: tap[0].task, load: Py.round(tap[0].load, 2) },
                recipe_candidate: { item: rec.recipe.itemId, type: rec.task, load: Py.round(rec.load, 2), text: rec.recipe.text },
              };
            }
          } else {
            planned = tap?.[0] ?? rec;
            if (x.debug && planned != null) {
              why = tap != null
                ? { picked: "tap", how: "the best TAP item for this phrase (no plain line was available)", tap_value: Py.round(tap[1], 3) }
                : { picked: "recipe", how: "the heaviest plain line with this phrase that fits the budget (no TAP item was available)" };
            }
          }
        }
        if (planned != null) {
          if (!relaxed && outOfLesson(planned.recipe) && outside >= Pacing.reviewsPerLessonBatch) {
            if (x.debug) targetNotes.set(kkey, `left: the batch already has ${Pacing.reviewsPerLessonBatch} drills from outside the lesson`);
            continue;
          }
          if (!solo && !alone && planned.tap == null && planned.recipe.chunks.length === 1) {
            if (x.debug) targetNotes.set(kkey, "left: past its first drills, it is not drilled on its own (only a one-phrase line was available)");
            continue;
          }
          if (x.debug) {
            const p = planned.copy();
            why.step = "target";
            why.pass = pass;
            why.target = { chunk: key.node, trace: key.trace, reason, solo, position: ti, of: targets.length };
            why.also_covers_pending = p.recipe.chunks.filter((c) => c !== key.node && pending.has(kk(c, p.recipe.trace)))
              .concat(p.heard.filter((c) => pending.has(kk(c, "c"))));
            why.allowance = p.tap != null || p.task === "reply" ? Pacing.comboAllowance : 1.0;
            p.why = why;
            targetNotes.set(kkey, `taken (pass ${pass}): ${p.task} ${p.recipe.itemId}`);
            take(p);
          } else {
            take(planned);
          }
        } else if (x.debug) {
          targetNotes.set(kkey, "left: nothing eligible to practise it with");
        }
      }
      // Places still free go to whatever comes closest to the budget from below
      while (others.length < slots) {
        let best = null;
        // Session replay (debug only): how the winner scored, and what came second
        let bestParts = {};
        let runnerUp = null;
        let fillCandidates = 0;
        // TAP items first, on the same measure plus a lean towards them
        for (const it of scene.tapItems) {
          const p = tapPlan(it, "Practice");
          if (p == null) continue;
          const r = p.recipe;
          if (!r.speak && !relaxed && listenCount >= listenQuota) continue;
          if (!relaxed && outOfLesson(r) && outside >= Pacing.reviewsPerLessonBatch) continue;
          const b = budget(r.trace);
          if (p.load > b * Pacing.comboAllowance) continue;
          const dueIn = r.chunks.filter((c) => L.due(c, r.trace)).length + p.heard.filter((c) => L.due(c, "c")).length;
          const fresh = r.chunks.filter((c) => !covered.has(kk(c, r.trace))).length
            + p.heard.filter((c) => !covered.has(kk(c, "c"))).length;
          if (fresh === 0 && !relaxed) continue;
          const score = Math.min(1.0, p.load / b) + 0.15 * dueIn + 0.3 - (x.exclude.has(r.itemId) ? 0.5 : 0.0) + (lessonLine(r) ? 0.2 : 0.0);
          if (x.debug) fillCandidates += 1;
          if (best == null || score > best[1]) {
            if (x.debug) {
              if (best != null) runnerUp = { item: best[0].recipe.itemId, type: best[0].task, score: Py.round(best[1], 3) };
              bestParts = {
                load_over_budget: Py.round(Math.min(1.0, p.load / b), 3), due_phrases: dueIn, due_bonus: Py.round(0.15 * dueIn, 3),
                tap_lean: 0.3, just_done_penalty: x.exclude.has(r.itemId) ? -0.5 : 0.0,
                lesson_line_bonus: lessonLine(r) ? 0.2 : 0.0, not_yet_covered: fresh,
              };
            }
            best = [p, score];
          } else if (x.debug && (runnerUp == null || score > (Py.number(runnerUp?.score) ?? -1))) {
            runnerUp = { item: r.itemId, type: p.task, score: Py.round(score, 3) };
          }
        }
        for (const r of scene.recipes) {
          if (!(!usedItems.has(r.itemId) && eligible(r) && freshIn(r).length === 0)) continue;
          if (!r.speak && !relaxed && listenCount >= listenQuota) continue;
          if (!relaxed && outOfLesson(r) && outside >= Pacing.reviewsPerLessonBatch) continue;
          // A chunk past its first drills is not drilled alone
          if (r.chunks.length === 1 && (!alone || retired(r.chunks[0], r.trace))) continue;
          const b = budget(r.trace);
          let p = new Planned(r, r.speak ? "translate" : "listen", baseLoad(r), "Practice");
          const cue = get(scene.replyCues, r.itemId);
          if (r.speak && cue != null && cueKnown(cue) && L.rungOf(r.chunks) >= 2) {
            const asReply = L.load(r.chunks, "p", Pacing.reply);
            if (asReply <= b * Pacing.comboAllowance) p = new Planned(r, "reply", asReply, "Practice");
          }
          if (p.load > b * (p.task === "reply" ? Pacing.comboAllowance : 1)) continue;
          // Nearest the budget, leaning to lines with something due and away from ones just done
          const dueIn = r.chunks.filter((c) => L.due(c, r.trace)).length;
          const fresh = r.chunks.filter((c) => !covered.has(kk(c, r.trace))).length;
          if (fresh === 0 && !relaxed) continue;
          const score = Math.min(1.0, p.load / b) + 0.15 * dueIn - (x.exclude.has(r.itemId) ? 0.5 : 0.0) + (lessonLine(r) ? 0.2 : 0.0)
            + (p.task === "reply" ? 0.3 : 0.0);
          if (x.debug) fillCandidates += 1;
          if (best == null || score > best[1]) {
            if (x.debug) {
              if (best != null) runnerUp = { item: best[0].recipe.itemId, type: best[0].task, score: Py.round(best[1], 3) };
              bestParts = {
                load_over_budget: Py.round(Math.min(1.0, p.load / b), 3), due_phrases: dueIn, due_bonus: Py.round(0.15 * dueIn, 3),
                reply_bonus: p.task === "reply" ? 0.3 : 0.0, just_done_penalty: x.exclude.has(r.itemId) ? -0.5 : 0.0,
                lesson_line_bonus: lessonLine(r) ? 0.2 : 0.0, not_yet_covered: fresh,
              };
            }
            best = [p, score];
          } else if (x.debug && (runnerUp == null || score > (Py.number(runnerUp?.score) ?? -1))) {
            runnerUp = { item: r.itemId, type: p.task, score: Py.round(score, 3) };
          }
        }
        if (best == null) break;
        const [p, bestScore] = best;
        if (x.debug) {
          const q = p.copy();
          q.why = {
            step: "fill", pass,
            how: "a place was still free after the targets: of everything eligible, the one closest to the budget from below (plus the bonuses shown)",
            score: Py.round(bestScore, 3), score_parts: bestParts, candidates: fillCandidates,
            runner_up: runnerUp ?? null, allowance: p.tap != null || p.task === "reply" ? Pacing.comboAllowance : 1.0,
          };
          take(q);
        } else {
          take(p);
        }
      }
      if (others.length >= slots) break;
    }

    // 3. Lay the batch out: a warm-up, then each new chunk with its first drill, then the second drills
    /** Session replay: the planner's reasons for `p`, with the state of every phrase in it. */
    const debugInfo = (p) => {
      const d = { ...(p.why ?? {}) };
      const trace = p.recipe.trace;
      d.item = p.recipe.itemId;
      d.variant = p.recipe.variantId ?? null;
      d.line = p.recipe.text;
      d.source = ["authored lesson item", "generated chunk drill", "line from the conversation", "TAP item"][Math.min(3, Math.max(0, p.recipe.source))];
      d.task = p.task;
      d.task_factor = Pacing.factor(p.task);
      d.skill = trace;
      d.load = Py.round(p.load, 2);
      d.budget = Py.round(budget(trace), 2);
      d.load_over_budget = Py.round(p.load / Math.max(0.1, budget(trace)), 3);
      if (p.heard.length > 0 || p.loadC > 0) {
        d.load_c = Py.round(p.loadC, 2);
        d.budget_c = Py.round(x.budgetC, 2);
      }
      d.rung_of_line = p.recipe.speak ? L.rungOf(p.recipe.chunks) : null;
      d.outside_lesson = outOfLesson(p.recipe);
      d.just_done = x.exclude.has(p.recipe.itemId);
      d.chunks = p.recipe.chunks.map((c) => Pacing.chunkDebug(L, c));
      if (p.heard.length > 0) d.heard_chunks = p.heard.map((c) => Pacing.chunkDebug(L, c));
      return d;
    };
    const activity = (p) => {
      if (p.tap != null) {
        const item = { ...p.tap, schedule_reason: p.reason };
        const act = {
          type: p.task, item, reason: p.reason,
          load: Py.round(p.load, 2), budget: Py.round(budget(p.recipe.trace), 2),
        };
        if (LessonScene.isCoupled(item)) {
          act.load_c = Py.round(p.loadC, 2);
          act.budget_c = Py.round(x.budgetC, 2);
        }
        if (x.debug) act.debug = debugInfo(p);
        return act;
      }
      let base;
      try { base = scene.getItemVariant(p.recipe.itemId, p.recipe.variantId); } catch { base = null; }
      const item = { ...(base ?? {}), schedule_reason: p.reason };
      const act = {
        type: p.task, item, reason: p.reason,
        load: Py.round(p.load, 2), budget: Py.round(budget(p.recipe.trace), 2),
      };
      const cue = get(scene.replyCues, p.recipe.itemId);
      if (p.task === "reply" && cue != null) act.cue = cue;
      if (x.debug) act.debug = debugInfo(p);
      return act;
    };
    const activities = [];
    const queueOthers = [...others];
    const nextOther = () => { if (queueOthers.length > 0) activities.push(activity(queueOthers.shift())); };
    if (introPlans.length > 0) nextOther();
    for (const plan of introPlans) {
      if (plan.intro != null) activities.push(plan.intro);
      if (plan.drills.length > 0) activities.push(activity(plan.drills[0]));
      nextOther();
    }
    for (const plan of introPlans) {
      for (const d of plan.drills.slice(1)) activities.push(activity(d));
    }
    while (queueOthers.length > 0) nextOther();
    chosenExchanges.forEach((rail, ri) => {
      const act = {
        type: "mini_roleplay", mini_roleplay: rail, practice: true, reason: "Exchange",
        lesson_id: rail.lesson_id ?? cur?.id ?? null,
      };
      if (x.debug && ri < exchangeWhy.length) act.debug = exchangeWhy[ri];
      activities.push(act);
    });

    // 4. A conversation, once every turn of it fits the budget
    const mini = Pacing.conversationFit(scene, "mini", L, x.budgetP, x.budgetC);
    const full = Pacing.conversationFit(scene, "full", L, x.budgetP, x.budgetC);
    const miniDone = get(x.stageDone, `${scene.key}:mini`) ?? false;
    const fullDone = get(x.stageDone, `${scene.key}:full`) ?? false;
    const b3 = ((x.batch % 3) + 3) % 3;
    let heardNow = [];
    if (cur != null) {
      // 4a. Inside a lesson: its comprehension conversation, then its capstone (at most one a batch)
      const scope = new Set([...lessonChunks, ...priorChunks]);
      const finale = Pacing.lessonFinale(scene, cur, L, x.learner, x, scope, b3);
      const act = finale.activity;
      if (act != null) {
        if (x.debug) {
          const targets = Pacing.lessonTargets(scene, cur);
          const tr = (cid) => meta(cid)?.primaryTrace ?? "c";
          act.debug = {
            step: "lesson finale",
            how: `the lesson's listening conversation once ${Math.trunc(Pacing.comprehensionShare * 100)}% of its phrases are known, its capstone once all are settled (the capstone waits for a waiting conversation except every third batch)`,
            lesson: cur.id, batch_mod_3: b3,
            lesson_phrases: targets.length,
            known: targets.filter((c) => L.known(c, tr(c))).length,
            settled: targets.filter((c) => L.settled(c, tr(c))).length,
            not_settled: targets.filter((c) => !L.settled(c, tr(c))),
            new_phrases_heard_in_it: finale.heard,
          };
        }
        activities.push(act);
      }
      heardNow = finale.heard;
    } else if (unit.allDone) {
      // 4b. The unit is done: review, and every third batch an open roleplay on the next mission
      if (b3 === 2 && activities.length > 0) {
        const act = { type: "roleplay", mode: "full" };
        const last = scene.lessons[scene.lessons.length - 1];
        if (last != null) act.lesson_id = last.id;
        const m = Pacing.nextMission(scene.missions, scene, x.stageDone, x.stageTimes, x.lastMissionId);
        if (m != null) act.mission = m;
        if (x.debug) {
          act.debug = {
            step: "open role-play", how: "the unit is done: every third batch (batch mod 3 = 2) ends with an open role-play on the next mission",
            batch_mod_3: b3, last_mission: x.lastMissionId ?? null,
          };
        }
        activities.push(act);
      }
    } else {
      let roleplay = null;
      if (full.ready && miniDone && (!fullDone || b3 === 2)) {
        roleplay = "full";
      } else if (mini.ready && (!miniDone || (!full.ready && b3 === 2))) {
        roleplay = "mini";
      }
      if (roleplay != null && activities.length > 0) {
        const act = { type: "roleplay", mode: roleplay };
        if (x.debug) {
          act.debug = {
            step: "conversation", how: "offered once every turn of it fits the budgets (the full one after the short one; again every third batch)",
            mini_ready: mini.ready, full_ready: full.ready, mini_done: miniDone, full_done: fullDone, batch_mod_3: b3,
          };
        }
        activities.push(act);
      }
    }
    // 4c. A micro-exchange (Rung 3): a 2–3 turn slice of the conversation, once everything it
    // needs said is settled. Inside a lesson the lesson's own (else an earlier one still
    // unplayed); with the unit done, every third batch, the one played longest ago.
    if (activities.length > 0 && scene.microExchangeOrder.length > 0) {
      const done = (id) => Pacing.stageDone(scene, "mx", id, x.stageDone);
      const ready = (mx) => Pacing.microExchangeReady(mx, x.learner, allowed);
      const all = [];
      for (const id of scene.microExchangeOrder) {
        const mx = get(scene.microExchanges, id);
        if (mx != null) all.push([id, mx]);
      }
      let pick = null;
      if (cur != null) {
        const earlier = new Set(scene.lessons.filter((l) => l.number <= cur.number).map((l) => l.id));
        const open = all.filter((e) => !done(e[0]) && earlier.has(isStr(e[1].lesson_id) ? e[1].lesson_id : "") && ready(e[1]));
        pick = open.find((e) => e[1].lesson_id === cur.id) ?? (b3 === 1 ? open[0] ?? null : null);
      } else if (unit.allDone && b3 === 1) {
        pick = minBy(all.filter((e) => ready(e[1])), (a, b) => {
          const ta = get(x.stageTimes, `${scene.key}:mx:${a[0]}`) ?? 0, tb = get(x.stageTimes, `${scene.key}:mx:${b[0]}`) ?? 0;
          return ta < tb;
        }) ?? null;
      }
      if (pick != null) {
        const [mxId, mx] = pick;
        const act = {
          type: "micro_exchange", micro_exchange: mx, reason: "Micro-exchange",
          lesson_id: mx.lesson_id ?? cur?.id ?? null,
        };
        if (x.debug) {
          act.debug = {
            step: "micro-exchange", how: "a 2–3 turn slice of the conversation, once everything it needs said is settled (the lesson's own first; an earlier lesson's on batch mod 3 = 1)",
            micro_exchange: mxId, batch_mod_3: b3, ready: all.filter((e) => ready(e[1])).map((e) => e[0]), played: all.filter((e) => done(e[0])).map((e) => e[0]),
          };
        }
        activities.push(act);
      }
    }
    activities.forEach((a, i) => { a.aid = `${x.batch}:${i}`; });

    let dueCount = 0;
    for (const cid of chunkIds) if (L.due(cid, meta(cid)?.primaryTrace ?? "c")) dueCount += 1;
    const feed = {
      activities,
      due_count: dueCount,
      items_total: scene.curriculumItems.length,
      ready_for_mini_goal: mini.ready,
      ready_for_roleplay: full.ready,
      pacing: Pacing.summary(scene, L, x.budgetP, x.budgetC, x.cap),
    };
    if (scene.lessons.length > 0) {
      feed.active_lesson = Pacing.activeLessonSummary(scene, x.learner, unit) ?? null;
      feed.lessons = Pacing.lessonRoadmap(scene, x.learner, x.stageDone, cur?.id ?? null);
    }
    // With intro cards a chunk is introduced when its card has been seen (`/api/intro/seen`);
    // without them, as the batch that first uses it is served
    let now = [];
    if (!x.introNew) {
      now = silent.concat(heardNow.filter((c) => !silent.includes(c)));
      now = now.concat(newChunks.filter((c) => !now.includes(c)));
    }
    if (x.debug) {
      // Batch-level facts, once per feed (session replay)
      feed.debug = {
        scene: scene.key, batch: x.batch, batch_mod_3: b3, n: x.n,
        lesson: cur?.id ?? null, lesson_requested: x.lessonId ?? null, unit_done: unit.allDone,
        budget_p: x.budgetP, budget_c: x.budgetC, combo_allowance: Pacing.comboAllowance, talk_allowance: Pacing.talkAllowance,
        cap: x.cap, active_weight: Py.round(Pacing.activeWeight(x.learner.stats, x.learner.drillable), 2),
        room_for_new: Py.round(roomAtStart, 2), new_left_today: dailyAtStart, introduced_today: x.introducedToday,
        intro_cards: x.introNew, solo_need: x.learner.soloNeed,
        listen_quota: listenQuota, listen_count: listenCount, listening_unsettled: listeningUnsettledAtStart,
        just_done: [...x.exclude].sort(),
        met_in_conversation: x.encountered, conversation_repairs: x.microDrills,
        intro_queue: queue.slice(0, 30), intro_queue_length: queue.length, intro_decisions: introNotes,
        new_this_batch: newChunks,
        drill_places: { asked: x.n, after_new_phrase_drills: Math.max(0, x.n - introPlans.reduce((s, p) => s + p.drills.length, 0)), after_exchanges: slots, filled: others.length },
        targets: targets.slice(0, 60).map((t) => {
          const k = kk(t.key.node, t.key.trace);
          return {
            chunk: t.key.node, text: meta(t.key.node)?.text ?? "", trace: t.key.trace, reason: t.reason, solo: t.solo,
            outcome: targetNotes.get(k) ?? (covered.has(k) ? "covered by another activity" : "not reached: the batch was full"),
          };
        }),
        targets_total: targets.length,
        mini_ready: mini.ready, full_ready: full.ready,
      };
    }
    return { feed, introducedNow: now };
  }

  // MARK: lessons

  /** The lesson to work on: the one asked for, else the first not completed. Null with `allDone`
   * once every lesson is completed (and null, not done, for a scene without lessons).
   * @returns {{lesson: object|null, allDone: boolean}} */
  static lessonFocus(scene, stageDone, requested) {
    if (scene.lessons.length === 0) return { lesson: null, allDone: false };
    const asked = scene.lesson(requested ?? null);
    if (asked != null) return { lesson: asked, allDone: false };
    const l = scene.lessons.find((l) => !Pacing.lessonDone(scene, l, stageDone));
    if (l != null) return { lesson: l, allDone: false };
    return { lesson: null, allDone: true };
  }

  static lessonDone(scene, l, stageDone) {
    return get(stageDone, `${scene.key}:lesson:${l.id}`) ?? false;
  }

  static stageDone(scene, kind, id, stageDone) {
    return get(stageDone, `${scene.key}:${kind}:${id}`) ?? false;
  }

  /** The lesson's phrases that a drill can practise (one no drill uses could never be settled). */
  static lessonTargets(scene, l) {
    return l.targetChunks.filter((c) => get(scene.metas, c) != null && (get(scene.recipesByChunk, c) ?? []).length > 0);
  }

  static trace(L, cid) { return get(L.metas, cid)?.primaryTrace ?? "c"; }

  /** The lesson's closing activity for this batch: its comprehension conversation once most of its
   * phrases can be said, its capstone (the scripted roleplay, or a mission) once all of them are
   * settled. `heard` are phrases to follow the conversation's questions ask about, to mark
   * introduced as it is served when intro cards are off. With them on they stay new: hearing one
   * in a conversation is not its introduction, and it still gets its card before any drill.
   * @returns {{activity: object|null, heard: string[]}} */
  static lessonFinale(scene, cur, L, start, x, scope, b3) {
    const tr = (cid) => Pacing.trace(L, cid);
    const targets = Pacing.lessonTargets(scene, cur);
    const knownTargets = targets.filter((c) => L.known(c, tr(c)));

    let comprehension = null;
    const compReady = targets.length === 0
      || (knownTargets.length >= Pacing.comprehensionShare * targets.length && knownTargets.some((c) => !L.fresh(c, tr(c))));
    if (compReady) {
      for (const convId of cur.comprehensionIds) {
        if (Pacing.stageDone(scene, "conv", convId, x.stageDone)) continue;
        const conv = get(scene.comprehension, convId);
        if (conv == null) continue;
        const heard = [];
        let ok = true;
        for (const q of Py.array(conv.questions)) {
          if (q == null || typeof q !== "object" || Array.isArray(q)) continue;
          for (const cid of Py.strings(q.chunk_ids)) {
            if (get(L.metas, cid) == null || L.known(cid, "c")) continue;
            // Something to say must have been taught; something only heard is met right
            // here (a conversation is meant to carry some language the learner has not met)
            if (get(L.metas, cid)?.speakable === true || !scope.has(cid)) ok = false;
            else if (!heard.includes(cid)) heard.push(cid);
          }
        }
        if (ok) {
          comprehension = [{
            type: "comprehension", conversation: conv, lesson_id: cur.id, reason: "Listening conversation",
          }, heard];
          break;
        }
      }
    }

    // The capstone: every phrase of the lesson settled, and every phrase the script needs said
    // already taught. It waits for a waiting comprehension conversation, except every third batch.
    let capstone = null;
    if (targets.every((c) => L.settled(c, tr(c))) && (comprehension == null || b3 === 2)) {
      if (cur.capstoneType === "roleplay") {
        const act = {
          type: "roleplay", mode: isStr(cur.capstone?.mode) ? cur.capstone.mode : "full", lesson_id: cur.id,
          is_capstone: true, reason: "Lesson capstone",
        };
        const m = Pacing.nextMission(scene.missionPool(cur), scene, x.stageDone, x.stageTimes, x.lastMissionId);
        if (m != null) act.mission = m;
        capstone = act;
      } else {
        for (const rid of cur.railOrder) {
          if (Pacing.stageDone(scene, "rail", rid, x.stageDone)) continue;
          const rail = get(scene.miniRoleplays, rid);
          if (rail == null) continue;
          const sayable = Py.array(rail.turns).filter((t) => t != null && typeof t === "object" && !Array.isArray(t)).every((turn) =>
            Py.strings(turn.chunk_ids).every((cid) => {
              const m = get(start.metas, cid);
              if (m == null) return true;
              return m.speakable ? start.known(cid, "p") : start.known(cid, "c");
            }));
          // A scripted exchange carries nothing new: what the character says has had its card too
          const followable = LessonScene.railHeardChunks(rail).every((c) => get(start.metas, c) == null || start.known(c, "c"));
          if (!sayable || !followable) continue;
          capstone = {
            type: "mini_roleplay", mini_roleplay: rail, lesson_id: cur.id, is_capstone: rid === cur.capstoneId,
            reason: rid === cur.capstoneId ? "Lesson capstone" : "Mini-roleplay",
          };
          break;
        }
      }
    }
    if (capstone != null) return { activity: capstone, heard: [] };
    if (comprehension != null) return { activity: comprehension[0], heard: comprehension[1] };
    return { activity: null, heard: [] };
  }

  /** The mission to play next: never the one played last (unless it is the only one), the first
   * not yet completed, else the one completed longest ago. */
  static nextMission(pool, scene, stageDone, stageTimes, last) {
    const id = (m) => (isStr(m?.id) ? m.id : "");
    let options = pool.filter((m) => id(m) !== (last ?? ""));
    if (options.length === 0) options = pool;
    const unplayed = options.find((m) => !Pacing.stageDone(scene, "mission", id(m), stageDone));
    if (unplayed != null) return unplayed;
    const when = (m) => get(stageTimes, `${scene.key}:mission:${id(m)}`) ?? 0;
    const best = minBy(options.map((m, i) => [m, i]), (a, b) => (when(a[0]) !== when(b[0]) ? when(a[0]) < when(b[0]) : a[1] < b[1]));
    return best != null ? best[0] : null;
  }

  /** The lesson roadmap: each lesson's status and progress. */
  static lessonRoadmap(scene, L, stageDone, current) {
    const tr = (cid) => Pacing.trace(L, cid);
    return scene.lessons.map((l) => {
      const targets = Pacing.lessonTargets(scene, l);
      const done = Pacing.lessonDone(scene, l, stageDone);
      let capstoneDone;
      if (l.capstoneType === "roleplay") {
        capstoneDone = done || scene.missionPool(l).some((m) => Pacing.stageDone(scene, "mission", isStr(m?.id) ? m.id : "", stageDone));
      } else {
        capstoneDone = done || (l.capstoneId != null ? Pacing.stageDone(scene, "rail", l.capstoneId, stageDone) : false);
      }
      return {
        id: l.id, number: l.number, title: l.title, summary: l.summary,
        status: done ? "completed" : (l.id === current ? "current" : "locked"),
        chunks_known: targets.filter((c) => L.known(c, tr(c))).length,
        chunks_settled: targets.filter((c) => L.settled(c, tr(c))).length,
        chunks_total: targets.length,
        comprehension_done: l.comprehensionIds.every((c) => Pacing.stageDone(scene, "conv", c, stageDone)),
        capstone_done: capstoneDone,
        capstone: l.capstoneSummary,
      };
    });
  }

  /** The lesson the feed is working on (the last one, with `all_done`, once the unit is done). */
  static activeLessonSummary(scene, L, focus) {
    const l = focus.lesson ?? scene.lessons[scene.lessons.length - 1];
    if (l == null) return null;
    const tr = (cid) => Pacing.trace(L, cid);
    const targets = Pacing.lessonTargets(scene, l);
    return {
      id: l.id, number: l.number, title: l.title, summary: l.summary,
      total_lessons: scene.lessons.length,
      chunks_settled: targets.filter((c) => L.settled(c, tr(c))).length,
      chunks_total: targets.length,
      all_done: focus.allDone,
    };
  }

  /** The lightest drill of the weakest chunk of a missed item, to do straight after the miss. */
  static repair(scene, L, missed, trace, budget, notItem, under) {
    const metas = L.metas;
    // (ties of tier and cost keep the order they were missed in)
    const order = stableSorted(missed.filter((c) => get(metas, c) != null && L.known(c, trace)), (a, b) =>
      L.tier(a, trace) !== L.tier(b, trace) ? R(L.tier(a, trace)) < R(L.tier(b, trace)) : L.cost(a, trace) > L.cost(b, trace));
    for (const cid of order) {
      const pool = (get(scene.recipesByChunk, cid) ?? []).map((i) => scene.recipes[i]).filter((r) =>
        r.trace === trace && r.itemId !== notItem && r.chunks.length <= 2
          && r.chunks.every((c) => get(metas, c) == null || (L.known(c, trace) && (c === cid || !L.fresh(c, trace)))));
      // Only something lighter than what was just missed is a step back
      const loaded = pool.map((r) => [r, L.load(r.chunks, trace, r.speak ? Pacing.translate : Pacing.listen)]).filter((e) => e[1] < under - 0.01);
      const best = minBy(loaded, (a, b) => (a[1] !== b[1] ? a[1] < b[1] : a[0].index < b[0].index));
      if (best == null) continue;
      let base;
      try { base = scene.getItemVariant(best[0].itemId, best[0].variantId); } catch { continue; }
      const item = { ...base, schedule_reason: "Again, on its own" };
      return {
        type: best[0].speak ? "translate" : "listen", item, reason: "Again, on its own",
        load: Py.round(best[1], 2), budget: Py.round(budget * Pacing.afterMiss, 2), aid: "repair",
      };
    }
    return null;
  }

  /** After a comprehension miss on a coupled item: a hear check (Rung 0) of one of the missed
   * phrases, else the lightest listening drill of it. */
  static comprehensionRepair(scene, L, missed, budget, notItem, under) {
    const order = missed.filter((c) => get(L.metas, c) != null && L.known(c, "c"));
    for (const cid of order) {
      for (const id of get(scene.tapItemsByChunk, cid) ?? []) {
        if (id === notItem) continue;
        const raw = get(scene.tapItemsById, id);
        if (raw == null || Pacing.tapType(raw) !== "hear_check") continue;
        const ids = SRS.chunkIds(raw).filter((c) => get(L.metas, c) != null);
        if (!(ids.includes(cid) && ids.every((c) => L.known(c, "c")))) continue;
        const item = { ...raw, schedule_reason: "Listen again" };
        return {
          type: "hear_check", item, reason: "Listen again",
          load: Py.round(L.load(ids, "c", Pacing.factor("hear_check")), 2),
          budget: Py.round(budget * Pacing.afterMiss, 2), aid: "repair",
        };
      }
    }
    return Pacing.repair(scene, L, order, "c", budget, notItem, under);
  }

  // MARK: conversations

  /** The longest phrase (in words) that is queued for practice because it came up in a
   * conversation. A longer one is explained on the spot and left to the lesson's own order:
   * most of a sentence is too much to take in as one new chunk. */
  static metInConversationWords = 5;

  static learnableWhenMet(m) { return Pacing.words(m) <= Pacing.metInConversationWords; }

  /** Words in a chunk's text (a slot counts as one). */
  static words(m) {
    return m.text.split(" ").filter((w) => w.length > 0 && /\p{Alphabetic}/u.test(w)).length;
  }

  /** A conversation is ready when, at every turn of its shortest path, the character has a line
   * the learner can follow and the learner has an answer they can give, each within budget
   * (times `talkAllowance`).
   * @returns {{ready: boolean, complication: boolean}} */
  static conversationFit(scene, mode, L, budgetP, budgetC) {
    const hears = (beat) => {
      const lines = (get(scene.beatLines, beat) ?? []).filter((l) => l.length > 0);
      return lines.length === 0 || lines.some((l) => L.load(l, "c", Pacing.listen) <= budgetC * Pacing.talkAllowance);
    };
    const answers = (beat) => {
      // Only an answer that settles what the character is asking counts: being able to add
      // a pastry does not end "anything else?", only being able to say "nothing else" does
      const replies = scene.settlingAnswers(beat);
      const lines = replies.flatMap((r) => get(scene.beatLines, r) ?? []).filter((l) => l.length > 0);
      // The learner can only answer with what they have been introduced to; an unfamiliar
      // phrase is tolerable in what they hear, never in what they must say
      return lines.length === 0 || lines.some((line) =>
        line.every((c) => get(L.metas, c) == null || L.known(c, "p")) && L.load(line, "p", Pacing.talk) <= budgetP * Pacing.talkAllowance);
    };
    let ready = true;
    let complication = true;
    for (const bid of scene.beatOrder) {
      const b = get(scene.beats, bid);
      if (b == null || b.speaker !== "npc" || scene.isSide(bid)) continue;
      if (bid.includes("out_of_stock") || bid.includes("unavailable")) {
        if (!(hears(bid) && answers(bid))) complication = false;
        continue;
      }
      if (mode !== "full" && (get(scene.beatIx, bid) ?? 0) >= LessonScene.miniGoalInteractions) continue;
      // Only the turns every conversation has. The usual-but-optional ones are taught next
      // (conversationLines) and, until then, the cloud keeps them light or explains them.
      if (isStr(b.frequency) && b.frequency !== "always") continue;
      if (!(hears(bid) && answers(bid))) ready = false;
    }
    return { ready, complication };
  }

  /** The cheapest line for the learner to follow, and the cheapest for them to answer with, at
   * each turn of the conversation's shortest path: what to teach to make the conversation fit. */
  static conversationLines(scene, mode, L) {
    return Pacing.conversationTurns(scene, mode, L).flatMap((t) => [t.hear, t.say].filter((l) => l != null));
  }

  /** `conversationLines`, turn by turn: the line to follow and the answer to give. With `from`
   * (the character's last beat) only the turns from that one on.
   * @returns {{hear: string[]|null, say: string[]|null}[]} */
  static conversationTurns(scene, mode, L, from = null) {
    // A beat id can name several beats joined by "+"; the conversation is at the last of them
    let start = 0;
    if (from != null) {
      const parts = from.split("+").filter((s) => s.length > 0);
      if (parts.length > 0) {
        const ix = scene.beatOrder.indexOf(parts[parts.length - 1]);
        if (ix >= 0) start = ix;
      }
    }
    const out = [];
    scene.beatOrder.forEach((bid, ix) => {
      if (ix < start) return;
      const b = get(scene.beats, bid);
      if (b == null || b.speaker !== "npc" || scene.isSide(bid)) return;
      if (bid.includes("out_of_stock") || bid.includes("unavailable")) return;
      if (mode !== "full" && (get(scene.beatIx, bid) ?? 0) >= LessonScene.miniGoalInteractions) return;
      if (b.frequency === "sometimes") return;
      const hear = minBy(get(scene.beatLines, bid) ?? [], (a, c) => L.load(a, "c", Pacing.listen) < L.load(c, "c", Pacing.listen)) ?? null;
      const lines = scene.settlingAnswers(bid).flatMap((r) => get(scene.beatLines, r) ?? []);
      // Prefer an answer the lesson can actually teach (every chunk has a drill)
      const teachable = lines.filter((l) => l.every((c) => (get(scene.recipesByChunk, c) ?? []).length > 0));
      const say = minBy(teachable.length === 0 ? lines : teachable, (a, c) => L.load(a, "p", Pacing.talk) < L.load(c, "p", Pacing.talk)) ?? null;
      out.push({ hear, say });
    });
    return out;
  }

  /** What the cloud needs to keep a conversation within the learner's budget. */
  static conversationPacing(scene, L, budgetP, budgetC, complication) {
    const hear = {};
    const say = {};
    const untouched = [];
    const unsaid = [];
    for (const cid of Object.keys(L.metas).sort()) {
      const m = L.metas[cid];
      if (get(scene.chunks, cid) == null) continue;
      hear[cid] = Py.round(L.cost(cid, "c"), 2);
      if (m.speakable) say[cid] = Py.round(L.cost(cid, "p"), 2);
      if (!L.known(cid, "c")) untouched.push(cid);
      if (!L.known(cid, "p")) unsaid.push(cid);
    }
    return {
      // Never met, and never taught to say: the cloud keeps the character to lines without the
      // first, and only asks (and lists as a goal) what can be answered without the second
      untouched: untouched.sort(), unsaid: unsaid.sort(),
      listen: hear, speak: say, budget_listen: Py.round(budgetC * Pacing.talkAllowance, 2), budget_speak: Py.round(budgetP * Pacing.talkAllowance, 2),
      complication_ok: complication, listen_factor: Pacing.listen, talk_factor: Pacing.talk, join: Pacing.join,
    };
  }

  // MARK: what the app shows

  static summary(scene, L, budgetP, budgetC, cap) {
    const counts = TIERS.map(() => 0);
    for (const cid of scene.recipeChunks) {
      const m = get(L.metas, cid);
      if (m == null) continue;
      counts[R(L.tier(cid, m.primaryTrace))] += 1;
    }
    const tiers = {};
    for (const t of TIERS) tiers[ChunkTier.label(t).toLowerCase()] = counts[R(t)];
    return {
      budget_p: Py.round(budgetP, 2), budget_c: Py.round(budgetC, 2),
      active: Py.round(Pacing.activeWeight(L.stats, L.drillable), 1), cap, tiers,
    };
  }
}

/** Order of two { node, trace } keys, for iterating a keyed collection the same way every time. */
function cmpKey(a, b) {
  if (a.node !== b.node) return a.node < b.node ? -1 : 1;
  return a.trace < b.trace ? -1 : a.trace > b.trace ? 1 : 0;
}
