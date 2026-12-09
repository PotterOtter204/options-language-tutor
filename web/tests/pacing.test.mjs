// The feed planner (local/Pacing.js): arithmetic on hand-computed cases, tier transitions, and a
// simulated learner on the café scene who must never be drilled on a phrase before its intro card.
//   node --test web/tests/pacing.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";

import { Pacing, Learner, ChunkMeta, ChunkStat, ChunkStats, ChunkTier } from "../js/local/Pacing.js";
import { SRS, SRSCard, SRSCards, SRSCardKey } from "../js/local/SRS.js";
import { LessonScene } from "../js/local/Scene.js";
import { LocalStore } from "../js/local/Store.js";
import { Py } from "../js/local/LocalSupport.js";

const close = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) < eps, `${a} ≉ ${b}`);
const DAY = 86400;
const T0 = 1_800_000_000; // a fixed "now"

// ─── synthetic learners ─────────────────────────────────────────────────────────────────────────

function metasOf(raws) {
  const out = {};
  for (const [id, raw] of Object.entries(raws)) out[id] = new ChunkMeta(id, raw);
  return out;
}

const RAW = {
  a: { text_es: "un café con leche", complexity: 3, track: "prod_and_comp", kind: "phrase" },
  b: { text_es: "por favor", complexity: 1, track: "prod_and_comp", kind: "phrase" },
  h: { text_es: "¿Algo más?", complexity: 2, track: "comp_only", kind: "phrase" },
  f: { text_es: "Quisiera {DRINK}", complexity: 2, track: "prod_and_comp", kind: "frame" },
  cog: { text_es: "un capuchino", complexity: 1, track: "prod_and_comp", kind: "filler", cognate: true, slot_ids: ["DRINK"] },
};

function learner({ stats = [], cards = [], introduced = [], now = T0, soloNeed = 1 } = {}) {
  const metas = metasOf(RAW);
  const st = new ChunkStats();
  for (const s of stats) st.set(new SRSCardKey(s.nodeId, s.trace), s);
  const cs = new SRSCards();
  for (const c of cards) cs.set(new SRSCardKey(c.nodeId, c.trace), c);
  return new Learner(metas, Learner.frames(metas), new Set(Object.keys(metas)), cs, st, new Set(introduced), now, soloNeed);
}

function stat(node, trace, fields) { return Object.assign(new ChunkStat(node, trace), fields); }
function card(node, trace, fields) { return Object.assign(new SRSCard(node, trace), fields); }

// ─── constants and the budget ───────────────────────────────────────────────────────────────────

test("settings: budget clamps, pace caps, challenge rates, task factors, solo drills", () => {
  assert.equal(Pacing.budget({}, "p"), 4.0);
  assert.equal(Pacing.budget({ budget_p: 20 }, "p"), 14.0);
  assert.equal(Pacing.budget({ budget_c: 1.5 }, "c"), 3.0);
  assert.equal(Pacing.budget({ budget_p: 7.25, budget_c: 9 }, "c"), 9);
  assert.equal(Pacing.budget({ budget_p: "8" }, "p"), 4.0);
  assert.equal(Pacing.cap("gentle"), 4.0);
  assert.equal(Pacing.cap("quick"), 8.0);
  assert.equal(Pacing.cap("constructor"), 6.0);
  assert.equal(Pacing.cap(undefined), 6.0);
  assert.equal(Pacing.targetRate("stretch"), 0.75);
  assert.equal(Pacing.targetRate(null), 0.82);
  const factors = { listen: 0.6, comprehension: 0.6, reply: 1.2, mini_roleplay: 1.2, roleplay: 1.4, hear_check: 0.6,
    assemble: 1.0, pivot: 1.05, pivot_step2: 1.05, state_reply: 1.2, stance_react: 1.3, answer_and_steer: 1.3,
    micro_exchange: 1.4, translate: 1.0, anything: 1.0 };
  for (const [task, f] of Object.entries(factors)) assert.equal(Pacing.factor(task), f, task);
  assert.equal(Pacing.soloNeed("two", 1), 2);
  assert.equal(Pacing.soloNeed("one", 0.1), 1);
  assert.equal(Pacing.soloNeed("auto", 0.85), 2);
  assert.equal(Pacing.soloNeed(undefined, 0.9), 1);
  assert.equal(Pacing.soloNeed(undefined, null), 1);
});

test("adjust: one success, a near miss and a miss move the budget by the hand-computed step", () => {
  // At the budget: weight 1. Steady: down = 0.12 * 0.82 / 0.18 = 0.54667
  assert.equal(Pacing.adjust(4, 4, "clean", "steady"), 4.12);
  assert.equal(Pacing.adjust(4, 4, "missed", "steady"), 3.453);
  assert.equal(Pacing.adjust(4, 4, "nearly", "steady"), 3.727);
  assert.equal(Pacing.adjust(4, 4, "slow", "steady"), 4);
  // Under half the budget says nothing; at 65% it counts half
  assert.equal(Pacing.adjust(4, 2, "clean", "steady"), 4);
  assert.equal(Pacing.adjust(4, 2.6, "clean", "steady"), 4.06);
  // Gentle: down = 0.12 * 0.9 / 0.1 = 1.08, clamped at the floor
  assert.equal(Pacing.adjust(4, 5, "missed", "gentle"), 3.0);
  assert.equal(Pacing.adjust(13.95, 20, "clean", "stretch"), 14.0);
  // Stretch: down = 0.12 * 0.75 / 0.25 = 0.36
  assert.equal(Pacing.adjust(6, 6, "missed", "stretch"), 5.64);
});

// ─── tiers ──────────────────────────────────────────────────────────────────────────────────────

test("ChunkTier: order, labels, multipliers, lower", () => {
  assert.deepEqual(ChunkTier.allCases, ["untouched", "active", "familiar", "solid", "automatic"]);
  assert.equal(ChunkTier.rawValue("solid"), 3);
  assert.equal(ChunkTier.fromRawValue(2), "familiar");
  assert.equal(ChunkTier.fromRawValue(9), null);
  assert.equal(ChunkTier.label("automatic"), "Automatic");
  assert.deepEqual(ChunkTier.allCases.map(ChunkTier.multiplier), [1.5, 1.0, 0.6, 0.3, 0.1]);
  assert.deepEqual(ChunkTier.allCases.map(ChunkTier.lower), ["active", "active", "active", "familiar", "solid"]);
  assert.equal(ChunkTier.min(["solid", "active", "familiar"]), "active");
  assert.ok(ChunkTier.lt("familiar", "solid"));
});

test("success/miss: Active → Familiar after 3 successes on 2 days; a miss drops one tier", () => {
  const s = new ChunkStat("a", "p");
  Pacing.success(s, null, 1, false, false, T0);
  assert.equal(s.tier, "active");
  Pacing.success(s, null, 0.5, false, false, T0 + 60); // a nudge: half a success, no streak
  Pacing.success(s, null, 1, true, false, T0 + 120);
  assert.equal(s.successes, 2.5);
  assert.equal(s.streak, 2);
  assert.equal(s.tier, "active", "one day only");
  Pacing.success(s, null, 1, false, false, T0 + DAY);
  assert.equal(s.successDays, 2);
  assert.equal(s.tier, "familiar");
  assert.equal(s.attempts, 4);
  Pacing.miss(s, T0 + DAY + 1);
  assert.equal(s.tier, "active");
  assert.equal(s.streak, 0);
  Pacing.miss(s, T0 + DAY + 2);
  assert.equal(s.tier, "active", "never below Active");

  // Familiar → Solid needs a stable memory, three days, a sentence and a streak of two
  const f = stat("a", "p", { tier: "familiar", successes: 5, successDays: 2, inSentence: 1, streak: 1, lastSuccessDay: "x" });
  Pacing.success(f, card("a", "p", { stability: 10 }), 1, false, false, T0);
  assert.equal(f.tier, "solid");
  // Solid → Automatic on "p" needs a conversation and a quick start; on "c" it does not
  const sp = stat("a", "p", { tier: "solid", successDays: 4, streak: 1, inConversation: 0 });
  Pacing.success(sp, card("a", "p", { stability: 30, medianOnsetMs: 2400 }), 1, false, false, T0);
  assert.equal(sp.tier, "solid");
  Pacing.success(sp, card("a", "p", { stability: 30, medianOnsetMs: 2400 }), 1, false, true, T0 + DAY);
  assert.equal(sp.tier, "automatic");
  const sc = stat("a", "c", { tier: "solid", successDays: 4, streak: 1 });
  Pacing.success(sc, card("a", "c", { stability: 30 }), 1, false, false, T0);
  assert.equal(sc.tier, "automatic");
});

test("bootstrap and activeWeight", () => {
  const metas = metasOf(RAW);
  const cards = new SRSCards();
  cards.set(new SRSCardKey("a", "p"), card("a", "p", { reps: 4, lapses: 1, stability: 12, lastRating: 3, lastReview: T0 }));
  cards.set(new SRSCardKey("zz", "p"), card("zz", "p", { reps: 2 })); // not a chunk
  const rows = Pacing.bootstrap(cards, new Set(["h"]), { b: 5 }, metas);
  const by = Object.fromEntries(rows.map((r) => [r.nodeId + "/" + r.trace, r]));
  assert.deepEqual(Object.keys(by).sort(), ["a/p", "b/p", "h/c"]);
  // 3 good reps, stability 12 → 3 days, streak min(3, 3), one sentence: Familiar (not Solid: stability 12 but streak... ok)
  assert.equal(by["a/p"].successes, 3);
  assert.equal(by["a/p"].successDays, 3);
  assert.equal(by["a/p"].streak, 3);
  assert.equal(by["a/p"].tier, "solid");
  assert.equal(by["b/p"].tier, "active");
  assert.equal(by["b/p"].successes, 3);
  assert.equal(by["b/p"].streak, 3);
  assert.equal(by["h/c"].tier, "active");

  const stats = new ChunkStats();
  for (const r of rows) stats.set(new SRSCardKey(r.nodeId, r.trace), r);
  stats.set(new SRSCardKey("f", "p"), stat("f", "p", { tier: "active", streak: 2 }));
  // b settled (streak 3), a solid, h active on "c" with streak 0 (half a place), f active unsettled
  close(Pacing.activeWeight(stats, new Set(["a", "b", "h", "f"])), 1.5);
  close(Pacing.activeWeight(stats, new Set(["a", "b", "h"])), 0.5);
});

// ─── cost and load ──────────────────────────────────────────────────────────────────────────────

test("cost and load follow complexity × tier multiplier, the join cost and the task factor", () => {
  let L = learner();
  close(L.cost("a", "p"), 4.5); // untouched: 3 × 1.5
  assert.equal(L.known("a", "p"), false);
  L = learner({ introduced: ["a", "b"] });
  close(L.cost("a", "p"), 3); // active
  close(L.cost("b", "p"), 1);
  // (3 + 1 + 0.5 join) × 1.2 reply; unknown ids cost nothing and add no join
  close(L.load(["a", "b", "nope"], "p", Pacing.reply), 5.4);
  close(L.load(["a"], "c", Pacing.listen), 1.8);
  // Familiar with a hard card: 3 × 0.6 × (1 + 0.08 × 2.5)
  L = learner({
    stats: [stat("a", "p", { tier: "familiar" })],
    cards: [card("a", "p", { reps: 3, difficulty: 7, stability: 10, lastReview: T0, due: T0 + 10 * DAY })],
  });
  close(L.cost("a", "p"), 3 * 0.6 * 1.2);
  // Listening inherits the speaking tier for eligibility and cost
  assert.equal(L.tier("a", "c"), "familiar");
  assert.equal(L.ownTier("a", "c"), "untouched");
  // Solid but badly overdue: charged one tier lower (Familiar)
  L = learner({
    stats: [stat("a", "p", { tier: "solid" })],
    cards: [card("a", "p", { reps: 5, difficulty: 4, stability: 2, lastReview: T0 - 30 * DAY, due: T0 - 20 * DAY })],
  });
  assert.ok(L.retrievability("a", "p") < Pacing.overdueBelow);
  assert.equal(L.costTier("a", "p"), "familiar");
  close(L.cost("a", "p"), 1.8);
  assert.equal(L.due("a", "p"), true);
});

test("fresh, rung, settled and the cognate filler", () => {
  let L = learner({ introduced: ["a"] });
  assert.equal(L.fresh("a", "p"), true);
  assert.equal(L.rung("a"), 0);
  L = learner({ introduced: ["a"], stats: [stat("a", "p", { tier: "active", successes: 1, streak: 1 })] });
  assert.equal(L.fresh("a", "p"), false);
  assert.equal(L.rung("a"), 1);
  assert.equal(L.settled("a", "p"), false);
  L = learner({ introduced: ["a"], stats: [stat("a", "p", { tier: "active", successes: 2, streak: 2 })] });
  assert.equal(L.rung("a"), 2);
  assert.equal(L.settled("a", "p"), true);
  assert.equal(L.rung(["a", "nope"]), 2);
  assert.equal(L.rungOf([]), 3);
  // Two solo drills for a struggling learner: a "nearly" on the second is enough
  L = learner({ introduced: ["a"], soloNeed: 2, stats: [stat("a", "p", { tier: "active", successes: 1, streak: 1 })] });
  assert.equal(L.fresh("a", "p"), true);
  L = learner({ introduced: ["a"], soloNeed: 2, stats: [stat("a", "p", { tier: "active", successes: 1.5, streak: 1 })] });
  assert.equal(L.fresh("a", "p"), false);
  assert.equal(L.rung("a"), 1); // streak 1 − (2 − 1)
  // A cognate filler counts as Familiar once its frame has been introduced
  L = learner();
  assert.equal(L.tier("cog", "p"), "untouched");
  L = learner({ introduced: ["f"] });
  assert.equal(L.tier("cog", "p"), "familiar");
  assert.equal(L.tier("cog", "c"), "familiar");
  // Something only heard is never active on "p"
  L = learner({ introduced: ["h"] });
  assert.equal(L.known("h", "c"), true);
  assert.equal(L.known("h", "p"), false);
});

test("words and learnableWhenMet", () => {
  const m = new ChunkMeta("x", { text_es: "Quisiera {DRINK} , por favor" });
  assert.equal(Pacing.words(m), 4);
  assert.equal(m.slots.length, 1);
  assert.equal(m.kind, "frame");
  // Not re-cut: complexity from the fixed words, plus one for the slot
  assert.equal(m.complexity, 3);
  assert.equal(Pacing.learnableWhenMet(new ChunkMeta("y", { text_es: "uno dos tres cuatro cinco seis" })), false);
});

// ─── the café scene ─────────────────────────────────────────────────────────────────────────────

const here = fileURLToPath(new URL(".", import.meta.url));
const cafeRaw = JSON.parse(fs.readFileSync(here + "../assets/content/cafe.json", "utf8"));

/** A learner on one scene, built the way the backend builds it. */
class Sim {
  static async make() {
    const s = new Sim();
    s.scene = new LessonScene("cafe", cafeRaw, "cup");
    s.store = await LocalStore.open(null);
    s.now = T0;
    s.store.clock = () => s.now;
    s.metas = s.scene.metas;
    s.frames = Learner.frames(s.metas);
    s.drillable = new Set(s.scene.recipeChunks);
    return s;
  }
  learner() {
    return new Learner(this.metas, this.frames, this.drillable, this.store.getAllCards(), this.store.getChunkStats(),
      this.store.getIntroduced(), this.now);
  }
  feed(batch, opts = {}) {
    const x = new Pacing.FeedInput(this.scene, this.learner());
    const settings = this.store.getSettings();
    x.budgetP = Pacing.budget(settings, "p");
    x.budgetC = Pacing.budget(settings, "c");
    x.batch = batch;
    x.stageDone = this.store.getStageCompletions();
    Object.assign(x, opts);
    return Pacing.buildFeed(x);
  }
  introduce(ids) {
    this.store.markIntroduced(ids);
    const stats = this.store.getChunkStats();
    const rows = [];
    for (const cid of ids) {
      const m = this.metas[cid];
      if (m == null) continue;
      for (const trace of m.speakable ? ["p", "c"] : ["c"]) {
        const s = stats.get(new SRSCardKey(cid, trace)) ?? new ChunkStat(cid, trace);
        if (s.tier === "untouched") {
          s.tier = "active";
          s.updatedAt = this.now;
          rows.push(s);
        }
      }
    }
    this.store.saveChunkStats(rows);
  }
  /** A graded answer: the FSRS review, then the tier row. */
  answer(ids, trace, right, sentence = false) {
    const real = [...new Set(ids.filter((c) => this.metas[c] != null))];
    if (real.length === 0) return;
    this.store.applyReview(real, trace, right ? SRS.good : SRS.again, 1.0, null, this.now);
    const cards = this.store.getAllCards();
    const stats = this.store.getChunkStats();
    const rows = real.map((cid) => {
      const s = stats.get(new SRSCardKey(cid, trace)) ?? new ChunkStat(cid, trace);
      if (right) Pacing.success(s, cards.get(new SRSCardKey(cid, trace)), 1, sentence, false, this.now);
      else Pacing.miss(s, this.now);
      return s;
    });
    this.store.saveChunkStats(rows);
  }
}

const DRILLS = new Set(["translate", "listen", "reply", "hear_check", "assemble", "pivot", "state_reply", "stance_react", "answer_and_steer"]);

/** What a drill asks for: [chunks, trace], and the chunks the character says in a coupled item. */
function drillChunks(a, metas) {
  const it = a.item;
  const trace = SRS.kind(it) === "prod" ? "p" : "c";
  let ids = SRS.chunkIds(it);
  if (it.step2) ids = ids.concat(SRS.chunkIds(it.step2));
  if (trace === "c") ids = LessonScene.tapHeardChunks(it).length > 0 && a.type === "hear_check" ? LessonScene.tapHeardChunks(it) : ids;
  const heard = trace === "p" && LessonScene.isCoupled(it) ? LessonScene.tapHeardChunks(it) : [];
  return { ids: ids.filter((c) => metas[c] != null), trace, heard: heard.filter((c) => metas[c] != null) };
}

test("first session: intro cards come first, each followed by a drill of its phrase alone", async () => {
  const sim = await Sim.make();
  const { feed, introducedNow } = sim.feed(0, { debug: true });
  const acts = feed.activities;
  assert.deepEqual(introducedNow, []);
  const intros = acts.filter((a) => a.type === "intro");
  assert.ok(intros.length >= 1, "a new learner gets intro cards");
  assert.ok(intros.filter((a) => !a.listen_only).length <= Pacing.introsPerBatch);
  assert.ok(intros.filter((a) => a.listen_only).length <= Pacing.newToHearPerBatch);
  assert.equal(acts[0].type, "intro", "nothing to warm up with before the first card");
  const seen = new Set();
  for (const [i, a] of acts.entries()) {
    assert.equal(a.aid, `0:${i}`);
    if (a.type === "intro") {
      for (const c of a.chunk_ids) seen.add(c);
      // The very next activity drills what the card showed, and nothing else new
      const next = acts[i + 1];
      assert.ok(next && DRILLS.has(next.type), `a drill follows the card for ${a.chunk_ids}`);
      const d = drillChunks(next, sim.metas);
      assert.ok(d.ids.some((c) => a.chunk_ids.includes(c)), `${next.item.id} practises ${a.chunk_ids}`);
      assert.equal(next.reason, "New");
      if (a.listen_only) assert.equal(next.type, "listen");
    } else if (DRILLS.has(a.type)) {
      const d = drillChunks(a, sim.metas);
      for (const c of d.ids) {
        if (sim.metas[c].startsFamiliar) continue;
        assert.ok(seen.has(c), `${a.item.id} drills ${c} before its intro card`);
      }
      assert.ok(a.load <= a.budget * Pacing.comboAllowance + 1e-9);
    }
  }
  // The pacing summary counts every drillable chunk once
  const t = feed.pacing.tiers;
  assert.equal(t.untouched + t.active + t.familiar + t.solid + t.automatic, sim.scene.recipeChunks.length);
  assert.equal(feed.pacing.budget_p, 4);
  assert.equal(feed.pacing.cap, 6);
  // The lesson unit is reported
  assert.equal(feed.active_lesson.number, 1);
  assert.equal(feed.lessons[0].status, "current");
  assert.ok(Array.isArray(feed.debug.intro_decisions));
  // Planning does not touch the learner it was given
  assert.equal(sim.store.getIntroduced().size, 0);
});

test("with intro cards off, the chunks a batch first uses are returned to mark introduced", async () => {
  const sim = await Sim.make();
  const { feed, introducedNow } = sim.feed(0, { introNew: false });
  assert.equal(feed.activities.filter((a) => a.type === "intro").length, 0);
  assert.ok(introducedNow.length >= 1);
  const first = feed.activities[0];
  assert.ok(DRILLS.has(first.type));
  assert.ok(drillChunks(first, sim.metas).ids.some((c) => introducedNow.includes(c)));
});

test("a simulated learner: never drilled on a phrase before its card; tiers rise with successes and fall with a miss", async () => {
  const sim = await Sim.make();
  let drills = 0;
  for (let batch = 0; batch < 40; batch++) {
    const { feed } = sim.feed(batch);
    for (const a of feed.activities) {
      if (a.type === "intro") {
        sim.introduce(a.chunk_ids);
        continue;
      }
      if (!DRILLS.has(a.type)) continue;
      const L = sim.learner();
      const d = drillChunks(a, sim.metas);
      for (const c of d.ids) assert.ok(L.known(c, d.trace), `batch ${batch}: ${a.item.id} uses ${c} (${d.trace}) before its intro`);
      for (const c of d.heard) assert.ok(L.known(c, "c"), `batch ${batch}: ${a.item.id} has the character say ${c} before its intro`);
      sim.answer(d.ids, d.trace, true, d.ids.length >= 2);
      if (d.heard.length) sim.answer(d.heard, "c", true);
      drills += 1;
      sim.now += 90;
    }
    // A few sessions a day
    sim.now += batch % 4 === 3 ? DAY : 600;
  }
  assert.ok(drills > 100);
  const L = sim.learner();
  const tiers = sim.scene.recipeChunks.map((c) => L.tier(c, sim.metas[c].primaryTrace));
  const familiar = sim.scene.recipeChunks.filter((c, i) => ChunkTier.rawValue(tiers[i]) >= ChunkTier.rawValue("familiar") && !sim.metas[c].startsFamiliar);
  assert.ok(familiar.length >= 3, `chunks reached Familiar: ${familiar.length}`);
  assert.ok(L.introduced.size >= 6);

  const solid = familiar.filter((c) => L.tier(c, sim.metas[c].primaryTrace) === "solid");
  assert.ok(solid.length >= 1, "some phrase reached Solid");
  // A miss drops a phrase one tier (Familiar → Active, Solid → Familiar) and its streak to zero
  for (const cid of [familiar.find((c) => sim.metas[c].speakable && L.tier(c, "p") === "familiar"), solid.find((c) => sim.metas[c].speakable)]) {
    if (cid == null) continue;
    const before = sim.store.getChunkStats().get(new SRSCardKey(cid, "p"));
    sim.answer([cid], "p", false);
    const after = sim.store.getChunkStats().get(new SRSCardKey(cid, "p"));
    assert.equal(after.tier, ChunkTier.lower(before.tier));
    assert.equal(after.streak, 0);
    assert.equal(after.attempts, before.attempts + 1);
  }
  // ... and the repair after a miss is a lighter line with it, on its own if there is one
  const cid = familiar.find((c) => sim.metas[c].speakable);
  const L2 = sim.learner();
  const fix = Pacing.repair(sim.scene, L2, [cid], "p", 4, "nothing", 100);
  assert.ok(fix != null);
  assert.equal(fix.aid, "repair");
  assert.equal(fix.budget, Py.round(4 * Pacing.afterMiss, 2));
  assert.ok(SRS.chunkIds(fix.item).includes(cid));
  assert.ok(SRS.chunkIds(fix.item).length <= 2);
});

test("the budget settles near the target rate (simulated: 82% right at the budget)", () => {
  let b = 4;
  for (let i = 0; i < 2000; i++) b = Pacing.adjust(b, b, i % 50 < 41 ? "clean" : "missed", "steady");
  assert.ok(b > 3.0 && b < 14.0, `budget ${b}`);
  // 41 clean (+0.12) and 9 missed (−0.5467) per 50 nearly cancel: drift ≤ 0.2 per cycle
  let c = 6;
  for (let i = 0; i < 50; i++) c = Pacing.adjust(c, c, i < 41 ? "clean" : "missed", "steady");
  assert.ok(Math.abs(c - 6) < 0.2, `after one cycle ${c}`);
});

test("conversation fit and pacing payload on the café scene", async () => {
  const sim = await Sim.make();
  const L = sim.learner();
  const fit = Pacing.conversationFit(sim.scene, "mini", L, 4, 4);
  assert.equal(fit.ready, false, "a new learner cannot answer anything yet");
  const turns = Pacing.conversationTurns(sim.scene, "full", L);
  assert.ok(turns.length > 0);
  for (const t of turns) {
    assert.ok(t.hear === null || Array.isArray(t.hear));
    assert.ok(t.say === null || Array.isArray(t.say));
  }
  const lines = Pacing.conversationLines(sim.scene, "full", L);
  assert.equal(lines.length, turns.reduce((n, t) => n + (t.hear ? 1 : 0) + (t.say ? 1 : 0), 0));
  const pay = Pacing.conversationPacing(sim.scene, L, 4, 5, fit.complication);
  assert.equal(pay.budget_speak, 6);
  assert.equal(pay.budget_listen, 7.5);
  assert.deepEqual(pay.untouched, [...pay.untouched].sort());
  assert.equal(pay.untouched.length, Object.keys(sim.scene.chunks).length);
});

test("the command-line checks: no drill before its intro (pacing_sim, habla_cli)", async () => {
  const { execFileSync, spawnSync } = await import("node:child_process");
  const tool = (name) => fileURLToPath(new URL(`../tools/${name}`, import.meta.url));
  for (const scene of ["cafe", "restaurant"]) {
    const out = execFileSync(process.execPath, [tool("pacing_sim.mjs"), scene, "4", "60", "0.6"], { encoding: "utf8" });
    assert.match(out, /^violations: 0$/m, out);
    assert.doesNotMatch(out, /VIOLATION|ERROR/);
    for (const extra of [[], ["--seed", "3", "--accuracy", "0.6", "--activities", "200"]]) {
      const r = spawnSync(process.execPath, [tool("habla_cli.mjs"), scene, "--quiet", ...extra], { encoding: "utf8" });
      assert.equal(r.status, 0, r.stdout + r.stderr);
      assert.match(r.stdout, /PASS: every drill used only phrases already introduced\./);
    }
  }
});
