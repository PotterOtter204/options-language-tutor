// Simulated learner driving LocalAPI: checks that nothing unintroduced is ever drilled and shows
// how intros, tiers, loads, the budget and conversation readiness evolve over days.
// usage: node web/tools/pacing_sim.mjs <scene> <days> <activitiesPerDay> <skill 0..1> [challenge] [pace]
// SIM_VERBOSE=1 prints every activity.
//
// The random numbers come from a 64-bit linear congruential generator (Knuth's MMIX constants,
// seed 42), the top 53 bits as a fraction, so a run is the same every time.

import { fileURLToPath } from "node:url";

import { LocalAPI } from "../js/local/LocalAPI.js";
import { SceneLibrary, LessonScene } from "../js/local/Scene.js";
import { LocalStore } from "../js/local/Store.js";
import { memoryFiles } from "../js/local/Files.js";
import { VoiceBank } from "../js/local/VoiceBank.js";
import { SRS, SRSCardKey } from "../js/local/SRS.js";
import { ChunkTier, Pacing } from "../js/local/Pacing.js";
import { LangLex } from "../js/local/LangLex.js";

const contentDir = fileURLToPath(new URL("../assets/content/", import.meta.url));
const args = process.argv.slice(2);
const sceneKey = args.length > 0 ? args[0] : "cafe";
const days = args.length > 1 ? parseInt(args[1], 10) : 10;
const perDay = args.length > 2 ? parseInt(args[2], 10) : 60;
const skill = args.length > 3 ? Number(args[3]) : 0.6;
const challenge = args.length > 4 ? args[4] : "steady";
const pace = args.length > 5 ? args[5] : "steady";
const verbose = process.env.SIM_VERBOSE !== undefined;

let now = 1_800_000_000; // fixed start
const MASK = (1n << 64n) - 1n;
let state = 42n;
function rnd() {
  state = (state * 6364136223846793005n + 1442695040888963407n) & MASK;
  return Number(state >> 11n) / 2 ** 53;
}

// printf-style helpers
const padL = (s, n) => String(s).padStart(n);
const padR = (s, n) => String(s).padEnd(n);
const f = (x, w, d) => padL(Number(x).toFixed(d), w);
const d = (x, w) => padL(String(Math.trunc(x)), w);
/** A Swift array of strings as it prints: ["a", "b"]. */
const show = (v) => (Array.isArray(v) ? "[" + v.map((x) => JSON.stringify(x)).join(", ") + "]" : String(v ?? ""));
const chars = (s) => [...s];
const tag = (cid, tier) => chars(cid).slice(2).join("") + ":" + chars(ChunkTier.label(tier)).slice(0, 2).join("");

const hub = {
  activeKey: "qwen",
  status() { return { key: "qwen", status: "ready", available: [{ key: "qwen", label: "Q", installed: true }] }; },
  switchTo() {},
  preload() {},
  async transcribe() { return {}; },
  async transcribePartial() { return {}; },
};

/** Grades by what the harness decided: the transcript is the target (pass) or "no" (fail). */
const cloud = {
  lib: null,
  async post(path, body) {
    if (path === "/v1/grade") {
      const sc = this.lib.scenes[body.scene];
      const item = sc.getItemVariant(body.item, typeof body.variant_id === "string" ? body.variant_id : null);
      const said = typeof body.transcript === "string" ? body.transcript : "";
      const ok = said !== "no" && said !== "no-comp";
      const prod = SRS.kind(item) === "prod";
      const out = {
        verdict: ok ? "green" : "red", reason: ok ? null : "meaning", partial: false, exact: ok,
        meaning: {}, failed: [], expected_chunks: [], alternate_chunks: [],
        target: prod ? (item.target_es ?? "") : (item.english_gloss ?? ""),
      };
      // A coupled item: "no-comp" did not understand the character, "no" understood but could not answer
      if (prod && LessonScene.isCoupled(item)) {
        const understood = said !== "no-comp";
        if (!understood) out.reason = "comprehension_mismatch";
        LocalAPI.coupledFields(out, sc, item, understood, null, ok ? "green" : "red");
      }
      return out;
    }
    return {};
  },
};

const clock = () => now;
const scenes = await SceneLibrary.load(contentDir, new LangLex());
const store = await LocalStore.open(null, clock);
const api = new LocalAPI({ hub, cloud, store, files: memoryFiles(), scenes, voices: new VoiceBank(null), sessionLog: null, clock, lexicon: new LangLex() });
cloud.lib = api.library;
const sc = api.library.scenes[sceneKey];
if (sc == null) {
  console.log(`unknown scene ${sceneKey}`);
  process.exit(2);
}

// What the simulated learner really knows: successes and last time per chunk+skill
const mem = new Map();
const memOf = (k) => mem.get(k) ?? { n: 0, last: now };
function pChunk(cid, trace) {
  const m = memOf(cid + trace);
  const learned = 1 - Math.exp(-(m.n + 1) / 2.0); // rises with practice
  const daysAway = Math.max(0, (now - m.last) / 86400);
  const hold = Math.exp(-daysAway / (1.5 + 2.5 * m.n)); // forgetting slows with practice
  return Math.min(0.985, (0.35 + 0.5 * skill) + (0.62 - 0.5 * skill) * learned * hold + 0.02);
}

/** Grade one answer the way the app does; returns whether the simulated learner got it right. */
async function answer(item, chunks, trace, task) {
  let p = 1.0;
  for (const cid of chunks) p *= pChunk(cid, trace);
  if (task === "reply" || task === "mini_roleplay") p *= 0.95;
  const pass = rnd() < p;
  const t = trace === "p" ? item.target_es : item.english_gloss;
  const target = typeof t === "string" ? t : "";
  await api.post("/api/grade", {
    scene: sceneKey, item: SRS.id(item), variant_id: item.active_variant_id ?? null,
    transcript: pass ? target : "no", onset_ms: 1500, quiet: false, task,
  });
  for (const cid of chunks) { const m = memOf(cid + trace); mem.set(cid + trace, { n: m.n + (pass ? 1 : 0.3), last: now }); }
  return pass;
}

const asDicts = (v) => (Array.isArray(v) && v.every((x) => x != null && typeof x === "object" && !Array.isArray(x)) ? v : []);
const asStrings = (v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? v : []);

async function sim() {
  await api.post("/api/settings", { challenge, pace });
  let violations = 0;
  const violation = (s) => { violations += 1; console.log(`  VIOLATION: ${s}`); };
  /** Every chunk the learner is asked to use has been introduced (or is a free cognate) */
  const check = (what, chunks, trace) => {
    const L = api.learner();
    for (const cid of chunks) if (!L.known(cid, trace)) violation(`${what} uses ${cid} (${trace}) before it was introduced`);
  };
  /** What a character says: a phrase to say must be known; one only ever heard may be a variant
   * of a meaning the learner already follows */
  const checkHeard = (what, chunks) => {
    const L = api.learner();
    for (const cid of chunks) if (sc.metas[cid] != null && !L.hearable(cid)) violation(`${what} has the character say ${cid} before it was introduced`);
  };
  const tapTotals = new Map();
  const tapSum = () => [...tapTotals.values()].reduce((a, b) => a + b, 0);
  const bump = (m, k) => m.set(k, (m.get(k) ?? 0) + 1);
  let soloSettledTotal = 0, soloNewTotal = 0;
  /** Own "c" tiers of the phrases to say (A/F/S/Au), and how many have any real listening pass */
  const compProgress = () => {
    const L = api.learner();
    const n = [0, 0, 0, 0, 0];
    let passed = 0;
    for (const cid of sc.recipeChunks) {
      if (sc.metas[cid]?.speakable !== true || !L.known(cid, "p")) continue;
      n[ChunkTier.rawValue(L.ownTier(cid, "c"))] += 1;
      if ((L.stats.get(new SRSCardKey(cid, "c"))?.successes ?? 0) > 0) passed += 1;
    }
    return `${n[1]}/${n[2]}/${n[3]}/${n[4]} c+${passed}`;
  };
  let offeredMini = null, offeredFull = null;
  const recent = [];
  let batch = 0;
  const lessonDoneDay = new Map();
  const missionsPlayed = [];
  if (sc.lessons.length > 0) {
    console.log(`lessons: ${sc.lessons.length}, mini-roleplays: ${Object.keys(sc.miniRoleplays).length}, comprehension: ${Object.keys(sc.comprehension).length}, missions: ${sc.missions.length}`);
  }
  console.log("day L  intro  U/A/F/S/Au      budP budC  drills ok%  load/bud  speak/listen/reply  comp/rail/rp  maxChunks  mini full  solo1 tap  own c A/F/S/Au");
  for (let day = 0; day < days; day++) {
    let done = 0, ok = 0, intros = 0, sumRatio = 0.0, maxChunks = 0;
    const nTask = new Map();
    const soloBefore = soloSettledTotal, tapBefore = tapSum();
    let lessonNo = 0;
    while (done < perDay) {
      const feed = await api.get("/api/feed", { scene: sceneKey, n: "6", batch: String(batch), exclude: recent.slice(-6).join(",") });
      const acts = [...feed.activities];
      if (acts.length === 0) { console.log("  (empty feed)"); break; }
      if (feed.ready_for_mini_goal === true && offeredMini == null) offeredMini = day;
      if (feed.ready_for_roleplay === true && offeredFull == null) offeredFull = day;
      // Lessons: new material only from the active lesson and the ones before it
      const active = feed.active_lesson != null && typeof feed.active_lesson === "object" ? feed.active_lesson : null;
      const allDone = active?.all_done === true;
      const curNo = allDone ? Number.MAX_SAFE_INTEGER : (Number.isInteger(active?.number) ? active.number : 0);
      lessonNo = active == null ? 0 : (allDone ? sc.lessons.length + 1 : curNo);
      const scope = new Set();
      if (active != null) for (const l of sc.lessons) if (l.number <= curNo) for (const c of l.allChunks) scope.add(c);
      let i = 0;
      while (i < acts.length) {
        const a = acts[i]; i += 1;
        const type = a.type;
        now += 12;
        bump(nTask, type);
        if (type === "intro") {
          intros += 1;
          const ids = a.chunk_ids;
          if (verbose) console.log(`   intro ${show(ids)} ${a.phrase ?? sc.chunks[ids[0]]?.text_es ?? ""} ${show(a.also ?? "")}`);
          for (const cid of ids) {
            if (sc.metas[cid]?.speakable === false && a.listen_only !== true) violation(`intro card to say ${cid}, which is only ever heard`);
            if (active != null && !allDone && !scope.has(cid)) violation(`intro card for ${cid}, outside lessons 1...${curNo}`);
          }
          await api.post("/api/intro/seen", { chunks: ids });
          continue;
        }
        if (type === "roleplay") {
          await api.post("/api/stage/done", { scene: sceneKey, stage: typeof a.mode === "string" ? a.mode : "mini" });
          const m = a.mission;
          if (m != null && typeof m === "object" && typeof m.id === "string") {
            const mid = m.id;
            if (missionsPlayed[missionsPlayed.length - 1] === mid) violation(`mission ${mid} served twice in a row`);
            missionsPlayed.push(mid);
            await api.post("/api/stage/done", { scene: sceneKey, stage: `mission:${mid}` });
          }
          if (verbose) console.log(`   roleplay ${a.mode ?? ""} ${a.mission?.id ?? ""}`);
          continue;
        }
        if (type === "comprehension") {
          const conv = a.conversation;
          const cid = conv.id;
          let right = 0, asked = 0;
          for (const q of asDicts(conv.questions)) {
            const item = sc.getItemVariant(q.id);
            const chunks = SRS.chunkIds(item).filter((c) => sc.chunks[c] != null);
            // (a conversation may ask about a phrase to follow that has not had its card)
            check(`comprehension ${SRS.id(item)}`, chunks.filter((c) => sc.metas[c]?.speakable === true), "c");
            asked += 1;
            if (await answer(item, chunks, "c", "comprehension")) right += 1;
            done += 1;
          }
          if (verbose) console.log(`   comprehension ${cid} ${right}/${asked}`);
          await api.post("/api/stage/done", { scene: sceneKey, stage: `conv:${cid}` });
          continue;
        }
        if (type === "mini_roleplay") {
          const rail = a.mini_roleplay;
          const rid = rail.id;
          let right = 0, turns = 0;
          for (const t of asDicts(rail.turns)) {
            const item = sc.getItemVariant(t.id);
            const chunks = SRS.chunkIds(item).filter((c) => sc.chunks[c] != null);
            const speak = chunks.filter((c) => sc.metas[c]?.speakable === true);
            check(`mini-roleplay ${SRS.id(item)}`, speak, "p");
            check(`mini-roleplay ${SRS.id(item)}`, chunks.filter((c) => !speak.includes(c)), "c");
            turns += 1;
            // A missed turn is tried again, as the app's script does
            let passed = await answer(item, speak, "p", "mini_roleplay");
            if (!passed) passed = await answer(item, speak, "p", "mini_roleplay");
            if (passed) right += 1;
            done += 1;
          }
          if (verbose) console.log(`   mini_roleplay ${rid} ${right}/${turns}`);
          if (right === turns) await api.post("/api/stage/done", { scene: sceneKey, stage: `rail:${rid}` });
          continue;
        }
        if (type === "micro_exchange") {
          // Rung 3 needs the cloud: check what it asks for, then mark it played
          const mx = a.micro_exchange;
          const mid = mx.id;
          bump(tapTotals, type);
          check(`micro-exchange ${mid}`, asStrings(mx.required_chunks).filter((c) => sc.metas[c] != null), "p");
          checkHeard(`micro-exchange ${mid}`, asStrings(mx.cue_chunks));
          if (verbose) console.log(`   micro_exchange ${mid}`);
          await api.post("/api/stage/done", { scene: sceneKey, stage: `mx:${mid}` });
          continue;
        }
        const actItem = a.item;
        const tapType = Pacing.tapType(actItem);
        if (tapType !== "") bump(tapTotals, type);
        // A pivot is two beats, each graded on its own
        const beats = [actItem];
        if (type === "pivot" && actItem.step2 != null && typeof actItem.step2 === "object") beats.push(actItem.step2);
        let repairAt = i;
        for (const item of beats) {
          const prod = SRS.kind(item) === "prod";
          const trace = prod ? "p" : "c";
          const chunks = SRS.chunkIds(item).filter((c) => sc.chunks[c] != null);
          const coupled = prod && LessonScene.isCoupled(item);
          const heard = coupled ? LessonScene.tapHeardChunks(item).filter((c) => sc.chunks[c] != null) : [];
          // The check: every chunk of the drill has been introduced (or is a free cognate)
          check(SRS.id(item), chunks, trace);
          if (coupled) checkHeard(SRS.id(item), heard);
          const L = api.learner();
          if (type === "translate" && chunks.length === 1 && a.aid !== "repair") {
            if (L.fresh(chunks[0], "p")) soloNewTotal += 1; else soloSettledTotal += 1;
          }
          let p = 1.0;
          for (const cid of chunks) p *= pChunk(cid, trace);
          let pc = 1.0;
          for (const cid of heard) pc *= pChunk(cid, "c");
          if (type === "reply") p *= 0.95;
          const understood = rnd() < pc;
          const pass = understood && rnd() < p;
          const load = typeof a.load === "number" ? a.load : 0, bud = typeof a.budget === "number" ? a.budget : 1;
          if (verbose) {
            const line = item.target_es ?? item.text_es ?? "";
            console.log(`   ${pass ? "✓" : (understood ? "✗" : "✗c")} ${padR(type, 9)} load ${load.toFixed(1)}/${bud.toFixed(1)} p=${(p * pc).toFixed(2)} ${a.reason ?? ""}  ${line}  [${chunks.map((c) => tag(c, L.tier(c, trace))).join(" ")}]`);
          }
          const tg = prod ? item.target_es : item.english_gloss;
          const target = typeof tg === "string" ? tg : "";
          const g = await api.post("/api/grade", {
            scene: sceneKey, item: SRS.id(item), variant_id: item.active_variant_id ?? null,
            transcript: pass ? target : (understood ? "no" : "no-comp"), onset_ms: 1500, quiet: false, task: type,
          });
          done += 1;
          maxChunks = Math.max(maxChunks, chunks.length);
          if (a.aid !== "repair" && SRS.id(item) === SRS.id(actItem)) sumRatio += load / bud;
          recent.push(SRS.id(item));
          if (understood) for (const cid of heard) { const m = memOf(cid + "c"); mem.set(cid + "c", { n: m.n + 1, last: now }); }
          if (pass) {
            ok += 1;
            for (const cid of chunks) { const m = memOf(cid + trace); mem.set(cid + trace, { n: m.n + 1, last: now }); }
          } else {
            const r = await api.post("/api/srs/penalty", {
              scene: sceneKey, item: SRS.id(item), variant_id: item.active_variant_id ?? null, trace,
              codes: [], load_weight: 1.0, transcript: "no", task: type, reason: g.reason ?? null,
            });
            // seeing the answer teaches a little
            for (const cid of (understood ? chunks : heard)) {
              const k = cid + (understood ? trace : "c");
              const m = memOf(k);
              mem.set(k, { n: m.n + 0.3, last: now });
            }
            const rep = r.repair;
            if (rep != null && typeof rep === "object") { acts.splice(repairAt, 0, rep); repairAt += 1; }
          }
        }
      }
      batch += 1;
    }
    const lesson = await api.get("/api/lesson", { scene: sceneKey });
    const pc = lesson.pacing;
    const t = pc.tiers;
    const n = (k) => (Number.isInteger(t[k]) ? t[k] : 0);
    for (const l of asDicts(lesson.lessons)) {
      if (l.status !== "completed") continue;
      if (typeof l.id === "string" && !lessonDoneDay.has(l.id)) lessonDoneDay.set(l.id, day + 1);
    }
    const lessonCol = lessonNo === 0 ? "-" : lessonNo > sc.lessons.length ? "R" : String(lessonNo);
    const tc = (k) => nTask.get(k) ?? 0;
    console.log(
      `${d(day + 1, 3)} ${lessonCol}  ${d(intros, 5)}  ${d(n("untouched"), 3)}/${d(n("active"), 2)}/${d(n("familiar"), 2)}/${d(n("solid"), 2)}/${d(n("automatic"), 2)}`
      + `  ${f(pc.budget_p, 5, 2)} ${f(pc.budget_c, 5, 2)}  ${d(done, 5)} ${d(done > 0 ? (ok * 100) / done : 0, 3)}%  ${f(sumRatio / Math.max(1, done), 7, 2)}`
      + `   ${d(tc("translate"), 3)}/${d(tc("listen"), 3)}/${d(tc("reply"), 3)}       ${d(tc("comprehension"), 2)}/${d(tc("mini_roleplay"), 2)}/${d(tc("roleplay"), 2)}`
      + `     ${d(maxChunks, 6)}   ${offeredMini != null ? `d${offeredMini + 1}` : "-"} ${offeredFull != null ? `d${offeredFull + 1}` : "-"}`
      + `   ${d(soloSettledTotal - soloBefore, 4)} ${d(tapSum() - tapBefore, 3)}  ` + compProgress());
    now += 86400 - perDay * 12; // next day
  }
  if (sc.lessons.length > 0) {
    for (const l of sc.lessons) console.log(`  lesson ${l.number} ${l.id}: ` + (lessonDoneDay.has(l.id) ? `completed day ${lessonDoneDay.get(l.id)}` : "not completed"));
    console.log(`  missions played: ${missionsPlayed.length === 0 ? "-" : missionsPlayed.join(" → ")}`);
  }
  const tapKinds = ["hear_check", "assemble", "pivot", "state_reply", "stance_react", "answer_and_steer", "micro_exchange"];
  console.log("TAP activities: " + tapKinds.map((k) => `${k} ${tapTotals.get(k) ?? 0}`).join(", "));
  // A TAP type that never came up: what holds its items back at the end of the run
  const endL = api.learner();
  for (const kind of tapKinds) {
    if ((tapTotals.get(kind) ?? 0) > 2 || kind === "micro_exchange") continue;
    const why = new Map();
    for (const it of sc.tapItems) {
      if (Pacing.tapType(it) !== kind) continue;
      for (const cid of LessonScene.tapProdChunks(it)) if (sc.metas[cid] != null && !endL.settled(cid, "p")) bump(why, `say ${cid} not settled`);
      for (const cid of LessonScene.tapHeardChunks(it)) {
        if (sc.metas[cid] != null && !endL.hearable(cid)) bump(why, `hear ${cid} (${sc.metas[cid].speakable ? "to say" : "heard only"}) not met`);
      }
    }
    const top = [...why.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    console.log(`  ${kind} rarely served (${tapTotals.get(kind) ?? 0}); its items blocked at the end by: ` + top.map(([k, v]) => `${k} ×${v}`).join("; "));
  }
  console.log(`solo translate drills: ${soloNewTotal} of a new chunk, ${soloSettledTotal} of a settled one`);
  console.log(`own "c" tiers of phrases to say (Active/Familiar/Solid/Automatic, with a real listening pass): ${compProgress()}`);
  console.log(`violations: ${violations}`);
  // Why a conversation is or is not ready: the cheapest way to hear and to answer each turn
  const L = api.learner();
  const set = await api.get("/api/status", {});
  const st = set.settings;
  const bp = Pacing.budget(st, "p") * Pacing.talkAllowance, bc = Pacing.budget(st, "c") * Pacing.talkAllowance;
  for (const bid of sc.beatOrder) {
    const b = sc.beats[bid];
    if (b == null || b.speaker !== "npc" || sc.isSide(bid)) continue;
    let hears = null;
    for (const line of (sc.beatLines[bid] ?? []).filter((l) => l.length > 0)) {
      const l = L.load(line, "c", Pacing.listen);
      if (hears == null || l < hears[1]) hears = [line, l];
    }
    const hear = hears?.[1] ?? -1;
    const hearLine = (hears?.[0] ?? []).map((c) => tag(c, L.tier(c, "c"))).join(" ");
    const replies = sc.settlingAnswers(bid);
    let bestSay = -1.0, bestLine = [];
    for (const r of replies) {
      for (const line of sc.beatLines[r] ?? []) {
        if (line.length === 0) continue;
        const l = L.load(line, "p", Pacing.talk);
        if (bestSay < 0 || l < bestSay) { bestSay = l; bestLine = line; }
      }
    }
    console.log(`  ${hear <= bc && bestSay <= bp ? "ok " : "NO "} ix${sc.beatIx[bid] ?? 0} ${bid}  hear ${hear.toFixed(1)}/${bc.toFixed(1)}  say ${bestSay.toFixed(1)}/${bp.toFixed(1)} ${bestLine.map((c) => tag(c, L.tier(c, "p"))).join(" ")}`
      + " " + (typeof b.frequency === "string" ? b.frequency : "") + "  HEAR[" + hearLine + "]");
  }
}

try {
  await sim();
} catch (e) {
  console.log(`ERROR ${e?.stack ?? e}`);
}
