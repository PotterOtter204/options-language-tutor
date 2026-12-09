// The learner's progress: global FSRS-6 cards, micro-drill queue, review log, grade cache, settings,
// introductions, stage completions, chunk tiers and the load log. The tables are kept in memory
// with the results (ordering, limits, defaults, upserts) the SQL schema below gives; the whole
// snapshot is saved to IndexedDB shortly after each change and when the page is hidden.

import { Py } from "./LocalSupport.js";
import { SRS, SRSCard, SRSCards, SRSKeyMap } from "./SRS.js";
import * as P from "./Pacing.js";
import { LocalAPIError } from "../errors.js";

const SAVE_DELAY_MS = 300;
const IDB_STORE = "store";
const IDB_KEY = "snapshot";

const pk = (...parts) => parts.join("\u0000");

function emptyTables() {
  return {
    fsrs_cards: new Map(),
    micro_drills: new Map(),
    review_log: [],
    grade_cache: new Map(),
    settings: new Map(),
    introduced: new Map(),
    stage_completions: new Map(),
    chunk_stats: new Map(),
    encountered: new Map(),
    load_log: [],
    seq: { review_log: 0, load_log: 0 },
  };
}

// The tables as plain JSON-able data, and back.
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

function loadTables(s) {
  const t = emptyTables();
  if (!s || typeof s !== "object") return t;
  const rows = (x) => (Array.isArray(x) ? x.filter((r) => r && typeof r === "object").map((r) => ({ ...r })) : []);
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
  // The largest id ever handed out (a loop: the logs can be too long to spread into Math.max)
  const top = (saved, list) => {
    let m = Number(saved) || 0;
    for (const r of list) if (r.id > m) m = r.id;
    return m;
  };
  t.seq = { review_log: top(s.seq?.review_log, t.review_log), load_log: top(s.seq?.load_log, t.load_log) };
  return t;
}

// The databases opened in this page, by name: every LocalStore opened on one name shares its
// tables (as connections to one database file see each other's writes), so one never saves over
// what another wrote.
const opened = new Map();

// The next rowid of a table without AUTOINCREMENT: one more than the largest in use.
function nextRowid(map) {
  let max = 0;
  for (const r of map.values()) if (r.rowid > max) max = r.rowid;
  return max + 1;
}

function idbOpen(name) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(name, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(IDB_STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function idbRun(db, mode, body) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(IDB_STORE, mode);
    const req = body(tx.objectStore(IDB_STORE));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  });
}

export class LocalStore {
  /** An empty store kept in memory only. Use `await LocalStore.open(name)` for the saved one. */
  constructor(clock = () => Date.now() / 1000) {
    this.dbPath = ":memory:";
    this.clock = clock;
    this.tables = emptyTables();
    this.idb = null;
    this.saveTimer = null;
    this.saving = Promise.resolve();
    this.onHide = null;
  }

  /** Opens (creating if needed) the store saved in the IndexedDB database `name`. With `name`
   *  null, or without IndexedDB, it starts empty and is saved nowhere. */
  static async open(name, clock = () => Date.now() / 1000) {
    const store = new LocalStore(clock);
    if (name == null || typeof indexedDB === "undefined") return store;
    let shared = opened.get(name);
    if (shared == null) {
      shared = (async () => {
        const db = await idbOpen(name);
        const saved = await idbRun(db, "readonly", (s) => s.get(IDB_KEY));
        return { db, tables: loadTables(typeof saved === "string" ? Py.decodeFragment(saved) : saved) };
      })();
      opened.set(name, shared);
      shared.catch(() => opened.delete(name));
    }
    let db, tables;
    try {
      ({ db, tables } = await shared);
    } catch (e) {
      throw new LocalAPIError(500, `Could not open the progress database: ${e?.message ?? e ?? "cannot open database"}`);
    }
    store.tables = tables;
    store.idb = db;
    store.dbPath = name;
    store.listenForHide();
    return store;
  }

  listenForHide() {
    if (typeof addEventListener !== "function") return;
    this.onHide = (ev) => {
      if (ev.type === "pagehide" || (typeof document !== "undefined" && document.visibilityState === "hidden")) {
        this.persist();
      }
    };
    addEventListener("pagehide", this.onHide);
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", this.onHide);
  }

  /** Something changed: save the snapshot shortly. */
  changed() {
    if (this.idb == null) return;
    if (this.saveTimer != null) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.persist();
    }, SAVE_DELAY_MS);
  }

  /** Save the whole snapshot now (no-op for a store kept in memory). Resolves when written. */
  persist() {
    if (this.idb == null) return Promise.resolve();
    if (this.saveTimer != null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    // The write is started now, not after the previous one: the snapshot is copied at `put`, and
    // IndexedDB runs write transactions in the order they were started. A save made as the page
    // is hidden is then already handed over when the page goes.
    const tables = this.tables;
    const done = idbRun(this.idb, "readwrite", (s) => s.put(dumpTables(tables), IDB_KEY)).catch((e) => {
      console.warn("Could not save progress.", e);
    });
    this.saving = Promise.all([this.saving, done]).then(() => {});
    return this.saving;
  }

  /** An independent copy of this store, in memory, that is never saved (the test lesson runs on one,
   *  so trying a question type never touches the learner's real schedule). */
  scratchCopy() {
    const copy = new LocalStore(this.clock);
    copy.tables = loadTables(JSON.parse(JSON.stringify(dumpTables(this.tables))));
    return copy;
  }

  /** Every write is atomic: JS runs one at a time, so a body is never interleaved with another. */
  transaction(body) {
    body();
    this.changed();
  }

  static card(r) {
    const c = new SRSCard(r.node_id ?? "", r.trace ?? "");
    c.stability = Number(r.stability) || 0;
    c.difficulty = Number(r.difficulty) || 0;
    c.reps = Math.trunc(Number(r.reps) || 0);
    c.lapses = Math.trunc(Number(r.lapses) || 0);
    c.lastReview = Number(r.last_review) || 0;
    c.due = Number(r.due) || 0;
    c.state = r.state ?? "new";
    c.medianOnsetMs = r.median_onset_ms == null ? null : Math.trunc(r.median_onset_ms);
    c.onsetSamples = Py.array(Py.decodeFragment(r.onset_samples ?? "[]")).map((x) => Py.int(x)).filter((x) => x != null);
    c.lastRating = r.last_rating == null ? null : Math.trunc(r.last_rating);
    return c;
  }

  // MARK: cards

  getAllCards() {
    const out = new SRSCards();
    for (const r of this.tables.fsrs_cards.values()) {
      const c = LocalStore.card(r);
      out.set(`${c.nodeId}\u0000${c.trace}`, c);
    }
    return out;
  }

  getCardLocked(nodeId, trace) {
    const r = this.tables.fsrs_cards.get(pk(nodeId, trace));
    return r ? LocalStore.card(r) : SRS.newCard(nodeId, trace);
  }

  getCard(nodeId, trace) { return this.getCardLocked(nodeId, trace); }

  saveCardLocked(c) {
    this.tables.fsrs_cards.set(pk(c.nodeId, c.trace), {
      node_id: c.nodeId, trace: c.trace, stability: c.stability, difficulty: c.difficulty, reps: c.reps, lapses: c.lapses,
      last_review: c.lastReview, due: c.due, state: c.state, median_onset_ms: c.medianOnsetMs ?? null,
      onset_samples: Py.dumps(c.onsetSamples), last_rating: c.lastRating ?? null,
    });
  }

  saveCard(c) { this.transaction(() => this.saveCardLocked(c)); }

  /** Update FSRS-6 cards for a batch of global node ids on `trace` ("p" or "c"). */
  applyReview(nodeIds, trace, rating, loadWeight = 1.0, onsetMs = null, now = null) {
    const t = now ?? this.clock();
    const updated = [];
    const seen = new Set();
    this.transaction(() => {
      for (const nid of nodeIds) {
        if (nid === "" || seen.has(nid)) continue;
        seen.add(nid);
        const after = SRS.reviewCard(this.getCardLocked(nid, trace), rating, t, loadWeight, onsetMs);
        this.saveCardLocked(after);
        updated.push(after);
      }
    });
    return updated;
  }

  // MARK: micro-drills from the roleplay stuck-state ladder

  enqueueMicroDrills(sceneKey, chunkIds, rung) {
    const now = this.clock();
    const seen = new Set();
    this.transaction(() => {
      for (const cid of chunkIds) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        const k = pk(sceneKey, cid);
        const old = this.tables.micro_drills.get(k);
        if (old) {
          old.rung = Math.max(old.rung, rung);
          old.added_at = now;
        } else {
          this.tables.micro_drills.set(k, { scene_key: sceneKey, chunk_id: cid, rung, added_at: now });
        }
      }
    });
  }

  getMicroDrills(sceneKey) {
    // ORDER BY rung DESC, added_at DESC; ties in primary-key order (chunk_id)
    return [...this.tables.micro_drills.values()]
      .filter((r) => r.scene_key === sceneKey)
      .sort((a, b) => b.rung - a.rung || b.added_at - a.added_at || (a.chunk_id < b.chunk_id ? -1 : a.chunk_id > b.chunk_id ? 1 : 0))
      .map((r) => r.chunk_id ?? "");
  }

  clearMicroDrills(sceneKey, chunkIds) {
    if (chunkIds.length === 0) return;
    this.transaction(() => {
      for (const cid of chunkIds) this.tables.micro_drills.delete(pk(sceneKey, cid));
    });
  }

  // MARK: review log & daily stats

  logAttempt(sceneKey, itemId, kind, verdict, onsetMs = null, asrSteered = false, asrGap = null) {
    const now = this.clock();
    const day = Py.dayKey(now);
    this.transaction(() => {
      const id = ++this.tables.seq.review_log;
      this.tables.review_log.push({
        id, ts: now, scene_key: sceneKey, item_id: itemId, kind, verdict, onset_ms: onsetMs ?? null,
        asr_steered: asrSteered ? 1 : 0, asr_gap: asrGap ?? null, day_key: day,
      });
    });
  }

  /** The share of the last `n` graded drills that were not missed; null until there are enough to say. */
  recentAccuracy(n) {
    const graded = this.tables.review_log.filter((r) => r.kind === "prod" || r.kind === "comp").sort((a, b) => b.id - a.id);
    const rows = n < 0 ? graded : graded.slice(0, n);
    let total = 0, ok = 0;
    for (const r of rows) {
      total += 1;
      if (r.verdict !== "red") ok += 1;
    }
    return total >= 8 ? ok / total : null;
  }

  reviewsToday() {
    const day = Py.dayKey(this.clock());
    return this.tables.review_log.filter((r) => r.day_key === day).length;
  }

  /** Non-red graded attempts per curriculum item (drives feed progression). */
  itemPasses() {
    const out = {};
    for (const r of this.tables.review_log) {
      if (r.verdict === "red") continue;
      const k = r.item_id ?? "";
      out[k] = (out[k] ?? 0) + 1;
    }
    return out;
  }

  // MARK: introductions

  getIntroduced() {
    return new Set([...this.tables.introduced.values()].map((r) => r.node_id ?? ""));
  }

  /** The `k` most recently introduced node ids, newest first. */
  recentIntroduced(k = 1) {
    const rows = [...this.tables.introduced.values()].sort((a, b) => b.introduced_at - a.introduced_at || b.rowid - a.rowid);
    return (k < 0 ? rows : rows.slice(0, k)).map((r) => r.node_id ?? "");
  }

  markIntroduced(nodeIds) {
    const now = this.clock();
    const seen = new Set();
    this.transaction(() => {
      for (const nid of nodeIds) {
        if (seen.has(nid)) continue;
        seen.add(nid);
        // INSERT OR IGNORE
        if (this.tables.introduced.has(nid)) continue;
        this.tables.introduced.set(nid, { node_id: nid, introduced_at: now, rowid: nextRowid(this.tables.introduced) });
      }
    });
  }

  /** How many chunks were introduced since `since` (a Unix time). */
  introducedSince(since) {
    let n = 0;
    for (const r of this.tables.introduced.values()) if (r.introduced_at >= since) n += 1;
    return n;
  }

  // MARK: chunk tiers (Pacing.js)

  getChunkStats() {
    const out = typeof P.ChunkStats === "function" ? new P.ChunkStats() : new SRSKeyMap();
    for (const r of this.tables.chunk_stats.values()) {
      const s = new P.ChunkStat(r.node_id ?? "", r.trace ?? "");
      // ChunkTier(rawValue:) ?? .untouched
      if (typeof r.tier === "number" && typeof P.ChunkTier?.fromRawValue === "function") {
        s.tier = P.ChunkTier.fromRawValue(r.tier) ?? P.ChunkTier.untouched;
      } else if (r.tier != null) {
        s.tier = r.tier;
      }
      s.successes = Number(r.successes) || 0;
      s.successDays = Math.trunc(Number(r.success_days) || 0);
      s.lastSuccessDay = r.last_success_day ?? "";
      s.streak = Math.trunc(Number(r.streak) || 0);
      s.inSentence = Math.trunc(Number(r.in_sentence) || 0);
      s.inConversation = Math.trunc(Number(r.in_conversation) || 0);
      s.attempts = Math.trunc(Number(r.attempts) || 0);
      s.updatedAt = Number(r.updated_at) || 0;
      out.set(`${s.nodeId}\u0000${s.trace}`, s);
    }
    return out;
  }

  saveChunkStats(rows) {
    if (rows.length === 0) return;
    this.transaction(() => {
      for (const s of rows) {
        // INSERT OR REPLACE
        this.tables.chunk_stats.set(pk(s.nodeId, s.trace), {
          node_id: s.nodeId, trace: s.trace,
          tier: typeof P.ChunkTier?.rawValue === "function" ? P.ChunkTier.rawValue(s.tier) : s.tier, successes: s.successes, success_days: s.successDays,
          last_success_day: s.lastSuccessDay, streak: s.streak, in_sentence: s.inSentence, in_conversation: s.inConversation,
          attempts: s.attempts, updated_at: s.updatedAt,
        });
      }
    });
  }

  /** Chunks the learner met in a conversation before they were introduced, most recent first. */
  getEncountered() {
    return [...this.tables.encountered.values()].sort((a, b) => b.met_at - a.met_at || b.rowid - a.rowid).map((r) => r.node_id ?? "");
  }

  addEncountered(nodeIds) {
    if (nodeIds.length === 0) return;
    const now = this.clock();
    this.transaction(() => {
      for (const nid of nodeIds) {
        // INSERT OR REPLACE: the row gets a new rowid, chosen before the old one is removed
        const rowid = nextRowid(this.tables.encountered);
        this.tables.encountered.delete(nid);
        this.tables.encountered.set(nid, { node_id: nid, met_at: now, rowid });
      }
    });
  }

  clearEncountered(nodeIds) {
    if (nodeIds.length === 0) return;
    this.transaction(() => {
      for (const nid of nodeIds) this.tables.encountered.delete(nid);
    });
  }

  logLoad(sceneKey, itemId, task, load, budget, outcome) {
    const now = this.clock();
    this.transaction(() => {
      const id = ++this.tables.seq.load_log;
      this.tables.load_log.push({ id, ts: now, scene_key: sceneKey, item_id: itemId, task, load, budget, outcome });
    });
  }

  // MARK: grade cache

  getGradeCache(key) {
    const r = this.tables.grade_cache.get(key);
    if (!r) return null;
    return Py.dict(Py.decodeFragment(r.payload ?? ""));
  }

  setGradeCache(key, payload) {
    const now = this.clock();
    this.transaction(() => {
      this.tables.grade_cache.set(key, { cache_key: key, payload: Py.dumps(payload), created_at: now });
    });
  }

  // MARK: settings & completions

  getSettings() {
    const out = LocalStore.defaultSettings;
    for (const [k, raw] of this.tables.settings) {
      if (typeof k !== "string" || typeof raw !== "string") continue;
      // A value that does not parse is skipped; a stored null is kept
      let v;
      try {
        v = JSON.parse(raw);
      } catch {
        continue;
      }
      out[k] = v;
    }
    return out;
  }

  updateSettings(patch) {
    this.transaction(() => {
      for (const [k, v] of Object.entries(patch)) this.tables.settings.set(k, Py.dumps(v));
    });
    return this.getSettings();
  }

  markStageDone(sceneKey, stageKey) {
    const now = this.clock();
    this.transaction(() => {
      this.tables.stage_completions.set(pk(sceneKey, stageKey), { scene_key: sceneKey, stage_key: stageKey, completed_at: now });
    });
  }

  getStageCompletions() {
    const out = {};
    for (const r of this.tables.stage_completions.values()) out[`${r.scene_key ?? ""}:${r.stage_key ?? ""}`] = true;
    return out;
  }

  /** When each stage was completed, keyed like `getStageCompletions` ("scene:stage" → Unix time).
   *  Stage keys include "mini", "full", "lesson:<id>", "rail:<id>", "conv:<id>" and "mission:<id>". */
  getStageCompletionTimes() {
    const out = {};
    for (const r of this.tables.stage_completions.values()) out[`${r.scene_key ?? ""}:${r.stage_key ?? ""}`] = r.completed_at;
    return out;
  }

  resetProgress() {
    const t = this.tables;
    t.fsrs_cards.clear();
    t.micro_drills.clear();
    t.review_log = [];
    t.stage_completions.clear();
    t.introduced.clear();
    t.chunk_stats.clear();
    t.encountered.clear();
    t.load_log = [];
    for (const k of ["budget_p", "budget_c", "last_mission_id"]) t.settings.delete(k);
    this.changed();
  }

  /** Same defaults as the Python server except the recogniser. */
  static get defaultSettings() {
    return {
      quiet: false,
      explainer_new: "before",
      explainer_review: "after",
      scene: "cafe",
      asr_margin: 6.0,
      asr_lang_lock: true,
      asr_engine: "cohere",
      debug_info: false,
      // Keep a replay log of each practice session on this device (SessionLog.js)
      session_replay: true,
      show_asr_debug: true,
      node_explainer: {},
      // Pacing: how hard an activity may be per skill, and what the learner asked for
      budget_p: P.Pacing.defaultBudget,
      budget_c: P.Pacing.defaultBudget,
      challenge: "steady",
      // Drills alone before a new phrase goes into full lines: "auto" (one, two while
      // recent answers are under ~90% right) · "one" · "two"
      solo_practice: "auto",
      pace: "steady",
      // Listening conditions (voice speed, background sound): adaptive · clear
      listening: "adaptive",
      // Lessons: the open-roleplay mission played last (never served twice in a row)
      last_mission_id: "",
    };
  }
}

/** The tables, as the SQL schema they follow. */
LocalStore.schema = `
    CREATE TABLE IF NOT EXISTS fsrs_cards (
        node_id TEXT NOT NULL,
        trace TEXT NOT NULL,
        stability REAL NOT NULL DEFAULT 0.0,
        difficulty REAL NOT NULL DEFAULT 5.0,
        reps INTEGER NOT NULL DEFAULT 0,
        lapses INTEGER NOT NULL DEFAULT 0,
        last_review REAL NOT NULL DEFAULT 0.0,
        due REAL NOT NULL DEFAULT 0.0,
        state TEXT NOT NULL DEFAULT 'new',
        median_onset_ms INTEGER,
        onset_samples TEXT NOT NULL DEFAULT '[]',
        last_rating INTEGER,
        PRIMARY KEY (node_id, trace)
    );

    CREATE TABLE IF NOT EXISTS micro_drills (
        scene_key TEXT NOT NULL,
        chunk_id TEXT NOT NULL,
        rung INTEGER NOT NULL DEFAULT 2,
        added_at REAL NOT NULL,
        PRIMARY KEY (scene_key, chunk_id)
    );

    CREATE TABLE IF NOT EXISTS review_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts REAL NOT NULL,
        scene_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        verdict TEXT NOT NULL,
        onset_ms INTEGER,
        asr_steered INTEGER NOT NULL DEFAULT 0,
        asr_gap REAL,
        day_key TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS grade_cache (
        cache_key TEXT PRIMARY KEY,
        payload TEXT NOT NULL,
        created_at REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS introduced (
        node_id TEXT PRIMARY KEY,
        introduced_at REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS stage_completions (
        scene_key TEXT NOT NULL,
        stage_key TEXT NOT NULL,
        completed_at REAL NOT NULL,
        PRIMARY KEY (scene_key, stage_key)
    );

    CREATE TABLE IF NOT EXISTS chunk_stats (
        node_id TEXT NOT NULL,
        trace TEXT NOT NULL,
        tier INTEGER NOT NULL DEFAULT 0,
        successes REAL NOT NULL DEFAULT 0,
        success_days INTEGER NOT NULL DEFAULT 0,
        last_success_day TEXT NOT NULL DEFAULT '',
        streak INTEGER NOT NULL DEFAULT 0,
        in_sentence INTEGER NOT NULL DEFAULT 0,
        in_conversation INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        updated_at REAL NOT NULL DEFAULT 0,
        PRIMARY KEY (node_id, trace)
    );

    CREATE TABLE IF NOT EXISTS encountered (
        node_id TEXT PRIMARY KEY,
        met_at REAL NOT NULL
    );

    CREATE TABLE IF NOT EXISTS load_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ts REAL NOT NULL,
        scene_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        task TEXT NOT NULL,
        load REAL NOT NULL,
        budget REAL NOT NULL,
        outcome TEXT NOT NULL
    );
`;
