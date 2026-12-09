// The progress store and the clip store. Orderings were checked against SQLite running the same
// statements (ties in ORDER BY come back in primary-key order; INSERT OR REPLACE gives a new rowid).
import { test } from "node:test";
import assert from "node:assert/strict";
import { LocalStore } from "../js/local/Store.js";
import { SRSCard, SRSCardKey } from "../js/local/SRS.js";
import { ChunkStat } from "../js/local/Pacing.js";
import { ClipStore } from "../js/local/Clips.js";
import { memoryFiles } from "../js/local/Files.js";
import { decodeWav, encodeWav } from "../js/wav.js";
import { Py } from "../js/local/LocalSupport.js";

function clock(start = 1700000000) {
  const c = () => c.t;
  c.t = start;
  return c;
}

test("micro-drills: upsert keeps the higher rung, newest first, ties by chunk id", async () => {
  const t = clock();
  const s = await LocalStore.open(null, t);
  t.t = 100;
  s.enqueueMicroDrills("cafe", ["zeta", "alpha", "mid", "alpha"], 2);
  t.t = 50;
  s.enqueueMicroDrills("cafe", ["b", "a"], 3);
  t.t = 200;
  s.enqueueMicroDrills("cafe", ["zeta"], 1);
  s.enqueueMicroDrills("restaurant", ["x"], 5);
  assert.deepEqual(s.getMicroDrills("cafe"), ["a", "b", "zeta", "alpha", "mid"]);
  s.clearMicroDrills("cafe", ["a", "nope"]);
  assert.deepEqual(s.getMicroDrills("cafe"), ["b", "zeta", "alpha", "mid"]);
});

test("introduced and encountered keep SQLite's row order", async () => {
  const t = clock(1);
  const s = await LocalStore.open(null, t);
  s.markIntroduced(["x", "a", "m", "x"]);
  t.t = 2;
  s.markIntroduced(["x"]); // ignored: already there
  assert.deepEqual(s.recentIntroduced(5), ["m", "a", "x"]);
  assert.deepEqual(s.recentIntroduced(), ["m"]);
  assert.deepEqual([...s.getIntroduced()].sort(), ["a", "m", "x"]);
  assert.equal(s.introducedSince(1), 3);
  assert.equal(s.introducedSince(1.5), 0);

  t.t = 1;
  s.addEncountered(["x", "a", "m"]);
  s.addEncountered(["m"]);
  s.addEncountered(["x"]);
  assert.deepEqual(s.getEncountered(), ["x", "m", "a"]);
  s.clearEncountered(["x"]);
  s.addEncountered(["q"]);
  assert.deepEqual(s.getEncountered(), ["q", "m", "a"]);
});

test("cards: applyReview updates each node once and reads back equal", async () => {
  const s = await LocalStore.open(null, clock());
  const out = s.applyReview(["F:hola", "", "F:hola", "F:cafe"], "p", 3, 0.85, 1200.6, 1700000000);
  assert.equal(out.length, 2);
  const back = s.getCard("F:hola", "p");
  assert.deepEqual(back.dict, out[0].dict);
  assert.deepEqual(back.onsetSamples, [1200]);
  const fresh = s.getCard("F:none", "c");
  assert.equal(fresh.reps, 0);
  assert.equal(fresh.state, "new");
  const all = s.getAllCards();
  assert.equal(all.size, 2);
  assert.equal(all.get(new SRSCardKey("F:cafe", "p")).reps, 1);
  // Values: changing a read card changes nothing stored
  all.get(new SRSCardKey("F:cafe", "p")).reps = 99;
  assert.equal(s.getCard("F:cafe", "p").reps, 1);
  const c = new SRSCard("M:x", "c");
  c.reps = 2;
  c.medianOnsetMs = 900;
  s.saveCard(c);
  assert.equal(s.getCard("M:x", "c").medianOnsetMs, 900);
});

test("review log: accuracy, passes, today", async () => {
  const t = clock();
  const s = await LocalStore.open(null, t);
  for (let i = 0; i < 7; i++) s.logAttempt("cafe", `i${i % 3}`, "prod", i === 0 ? "red" : "green", 1000, true, 0.5);
  assert.equal(s.recentAccuracy(20), null);
  s.logAttempt("cafe", "i9", "comp", "yellow");
  s.logAttempt("cafe", "i9", "roleplay", "red");
  assert.equal(s.recentAccuracy(20), 7 / 8);
  assert.equal(s.recentAccuracy(5), null);
  assert.deepEqual(s.itemPasses(), { i0: 2, i1: 2, i2: 2, i9: 1 });
  assert.equal(s.reviewsToday(), 9);
  t.t += 86400 * 2;
  assert.equal(s.reviewsToday(), 0);
});

test("settings: defaults, patches, a stored null, and reset", async () => {
  const s = await LocalStore.open(null, clock());
  const d = s.getSettings();
  assert.equal(d.asr_engine, "cohere");
  assert.equal(d.budget_p, 4.0);
  assert.deepEqual(d.node_explainer, {});
  const after = s.updateSettings({ quiet: true, budget_p: 6.5, last_mission_id: "m1", scene: null, extra: [1, { a: "ñ" }] });
  assert.equal(after.quiet, true);
  assert.equal(after.scene, null);
  assert.deepEqual(after.extra, [1, { a: "ñ" }]);
  s.markStageDone("cafe", "mini");
  s.markStageDone("cafe", "lesson:l1");
  assert.deepEqual(s.getStageCompletions(), { "cafe:mini": true, "cafe:lesson:l1": true });
  assert.equal(s.getStageCompletionTimes()["cafe:mini"], 1700000000);
  s.setGradeCache("k", { verdict: "green", n: 1.5 });
  assert.deepEqual(s.getGradeCache("k"), { verdict: "green", n: 1.5 });
  assert.equal(s.getGradeCache("nope"), null);
  s.applyReview(["F:a"], "p", 3);
  s.logAttempt("cafe", "i", "prod", "green");
  s.resetProgress();
  const r = s.getSettings();
  assert.equal(r.quiet, true);
  assert.equal(r.budget_p, 4.0);
  assert.equal(r.last_mission_id, "");
  assert.equal(s.getAllCards().size, 0);
  assert.deepEqual(s.getStageCompletions(), {});
  assert.equal(s.reviewsToday(), 0);
  assert.deepEqual(s.getGradeCache("k"), { verdict: "green", n: 1.5 }, "the grade cache survives a reset");
});

test("chunk stats round-trip as ChunkStat rows", async () => {
  const s = await LocalStore.open(null, clock());
  const a = new ChunkStat("F:hola", "p");
  a.tier = "familiar";
  a.successes = 2.5;
  a.streak = 3;
  a.lastSuccessDay = "2026-01-01";
  s.saveChunkStats([a, new ChunkStat("F:hola", "c")]);
  const stats = s.getChunkStats();
  const back = stats.get(new SRSCardKey("F:hola", "p"));
  assert.ok(back instanceof ChunkStat);
  assert.equal(back.tier, "familiar");
  assert.equal(back.successes, 2.5);
  assert.equal(back.streak, 3);
  assert.equal(back.lastSuccessDay, "2026-01-01");
  assert.equal(stats.get(new SRSCardKey("F:hola", "c")).tier, "untouched");
});

test("scratchCopy is independent and never saved", async () => {
  const s = await LocalStore.open(null, clock());
  s.applyReview(["F:a"], "p", 3);
  s.updateSettings({ quiet: true });
  const copy = s.scratchCopy();
  assert.equal(copy.getCard("F:a", "p").reps, 1);
  assert.equal(copy.getSettings().quiet, true);
  copy.applyReview(["F:a", "F:b"], "p", 3);
  assert.equal(s.getCard("F:a", "p").reps, 1);
  assert.equal(s.getAllCards().size, 1);
  assert.equal(copy.idb, null);
});

// A minimal IndexedDB: enough for LocalStore.open and its saves.
function fakeIndexedDB() {
  const dbs = new Map();
  const later = (f) => setTimeout(f, 0);
  return {
    dbs,
    open(name) {
      const req = {};
      later(() => {
        let data = dbs.get(name);
        const fresh = !data;
        if (fresh) dbs.set(name, (data = new Map()));
        const db = {
          createObjectStore() {},
          transaction() {
            const tx = {};
            tx.objectStore = () => ({
              get(k) { const r = {}; later(() => { r.result = structuredClone(data.get(k)); tx.oncomplete?.(); }); return r; },
              put(v, k) { const r = {}; data.set(k, structuredClone(v)); later(() => tx.oncomplete?.()); return r; },
            });
            return tx;
          },
        };
        req.result = db;
        if (fresh) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

test("a named store is saved shortly after a change and loads again", async () => {
  const idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  try {
    const t = clock(5);
    const s = await LocalStore.open("habla-test", t);
    assert.equal(s.dbPath, "habla-test");
    s.applyReview(["F:a"], "p", 4);
    s.markIntroduced(["F:a", "F:b"]);
    s.updateSettings({ pace: "fast" });
    s.logAttempt("cafe", "i", "prod", "green");
    s.addEncountered(["F:c"]);
    s.enqueueMicroDrills("cafe", ["F:a"], 2);
    assert.equal(idb.dbs.get("habla-test").get("snapshot"), undefined, "not saved at once");
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(idb.dbs.get("habla-test").get("snapshot"), "saved after the debounce");
    // A second open in the same page shares the tables; a reload (a fresh module) reads the save
    assert.equal((await LocalStore.open("habla-test", t)).tables, s.tables);
    const { LocalStore: Reloaded } = await import("../js/local/Store.js?reload");
    const again = await Reloaded.open("habla-test", t);
    assert.notEqual(again.tables, s.tables);
    assert.equal(again.getCard("F:a", "p").reps, 1);
    assert.deepEqual(again.recentIntroduced(2), ["F:b", "F:a"]);
    assert.equal(again.getSettings().pace, "fast");
    assert.equal(again.reviewsToday(), 0 + (Py.dayKey(5) === Py.dayKey(t()) ? 1 : 0));
    assert.deepEqual(again.getEncountered(), ["F:c"]);
    assert.deepEqual(again.getMicroDrills("cafe"), ["F:a"]);
    again.logAttempt("cafe", "j", "prod", "green");
    assert.equal(again.tables.review_log.at(-1).id, 2, "AUTOINCREMENT carries on");
    await again.persist();
  } finally {
    delete globalThis.indexedDB;
  }
});

test("two stores opened on one name never save over each other; a save starts at once", async () => {
  const idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  try {
    const t = clock(5);
    const a = await LocalStore.open("habla-two", t);
    const b = await LocalStore.open("habla-two", t);
    a.applyReview(["F:a"], "p", 3);
    b.updateSettings({ pace: "fast" });
    b.markIntroduced(["F:x"]);
    assert.equal(b.getCard("F:a", "p").reps, 1);
    assert.equal(a.getSettings().pace, "fast");
    a.persist();
    const saved = idb.dbs.get("habla-two").get("snapshot");
    assert.ok(saved, "handed to IndexedDB during the call");
    assert.equal(saved.fsrs_cards.length, 1);
    assert.equal(saved.settings.length, 1);
    assert.equal(saved.introduced.length, 1);
    await b.persist();
    const { LocalStore: Reloaded } = await import("../js/local/Store.js?two");
    const again = await Reloaded.open("habla-two", t);
    assert.equal(again.getCard("F:a", "p").reps, 1);
    assert.equal(again.getSettings().pace, "fast");
    assert.deepEqual([...again.getIntroduced()], ["F:x"]);
  } finally {
    delete globalThis.indexedDB;
  }
});

test("a long review log reloads with its AUTOINCREMENT counter", async () => {
  const idb = fakeIndexedDB();
  globalThis.indexedDB = idb;
  try {
    const s = await LocalStore.open("habla-long", clock(5));
    for (let i = 0; i < 200000; i++) s.logAttempt("cafe", "i", "prod", "green");
    s.tables.review_log.splice(-10, 10);
    await s.persist();
    const { LocalStore: Reloaded } = await import("../js/local/Store.js?long");
    const again = await Reloaded.open("habla-long", clock(5));
    again.logAttempt("cafe", "j", "prod", "green");
    assert.equal(again.tables.review_log.at(-1).id, 200001, "ids are never reused");
  } finally {
    delete globalThis.indexedDB;
  }
});

test("WAV samples are scaled by 32767 and truncated", () => {
  const v = new DataView(encodeWav(new Float32Array([1, -1, 0.5, -0.5, 0.99999, -2])).buffer);
  assert.deepEqual([0, 1, 2, 3, 4, 5].map((i) => v.getInt16(44 + i * 2, true)), [32767, -32767, 16383, -16383, 32766, -32767]);
});

test("ClipStore saves the WAV and the log line, and finds clips again", async () => {
  const files = memoryFiles();
  const t = clock(1700000000.12345);
  const clips = new ClipStore(files, "clips/", t);
  await clips.ready;
  const pcm = new Float32Array([0, 0.5, -0.5, 1]);
  const id = clips.save(pcm, "qwen", "final", "es", [["scene", "cafe"], ["item_id", "cafe:t1:x"]], ["Hola", "Buenas"],
    { text: "hola", steered: true, gap: 1.25, ignored: 1, ms: 120 });
  assert.match(id, /^[0-9a-f]{12}$/);
  const path = clips.path(id);
  assert.match(path, new RegExp(`^clips/\\d{4}-\\d{2}-\\d{2}/\\d{6}_${id}\\.wav$`));
  const wav = await files.read(path);
  assert.equal(decodeWav(wav).samples.length, 4);
  clips.outcome(id, [["verdict", "green"], ["routed", false]]);
  clips.outcome(null, [["x", 1]]);
  const log = (await files.readText("clips/clips.jsonl")).trim().split("\n");
  assert.equal(log.length, 2);
  const day = Py.localTime("%Y-%m-%d", t());
  const rel = path.slice("clips/".length);
  assert.equal(log[0], `{"event": "clip", "id": "${id}", "ts": 1700000000.123, "file": "${rel}", "engine": "qwen", "kind": "final", ` +
    `"lang": "es", "task": {"scene": "cafe", "item_id": "cafe:t1:x"}, "expected": ["Hola", "Buenas"], ` +
    `"result": {"text": "hola", "steered": true, "gap": 1.25, "ms": 120}}`);
  assert.equal(log[1], `{"event": "outcome", "id": "${id}", "ts": 1700000000.123, "verdict": "green", "routed": false}`);
  assert.ok(rel.startsWith(day));

  const later = new ClipStore(files, "clips/", t);
  assert.equal(later.path(id), null, "not known before the folder has been listed");
  await later.ready;
  assert.equal(later.path(id), path);
  assert.equal(later.path("ffffffffffff"), null);
  assert.equal(later.path(""), null);
});
