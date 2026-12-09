import { CancellationError, LocalAPIError } from "../errors.js";
import { Py } from "./LocalSupport.js";
import { LessonScene, LessonText, SceneLibrary } from "./Scene.js";
import { SRS, SRSCardKey } from "./SRS.js";
import { LocalStore } from "./Store.js";
import { ChunkStat, ChunkTier, Learner, Pacing } from "./Pacing.js";
import { LangLex } from "./LangLex.js";
import { ClipStore } from "./Clips.js";
import { VoiceBank } from "./VoiceBank.js";
import { Preview } from "./Preview.js";
import { memoryFiles, openFiles } from "./Files.js";

// The Python server's routes, on the device. Speech recognition goes to the recogniser hub, the
// drill judge and the roleplay router to the cloud service; FSRS, the feed, the progress store and
// the clip log run here. Paths, fields and response shapes are app/server.py's.
//
// Recogniser hub (`hub`): activeKey · status() · switchTo(key) · await transcribe(pcm, options) ·
// await transcribePartial(pcm, options), where `pcm` is a Float32Array of 16 kHz mono samples and
// `options` has the fields of `ASROptions` below.
// Cloud service (`cloud`): await post(path, body) → plain JSON object (see device/Cloud.js).

/**
 * Recogniser options, the same fields `/api/transcribe` took on the Python server.
 * `homophonePairs`: pairs of spellings that sound alike, e.g. [["haya", "halla"]].
 * `margin`: the user-facing dial (0 = off, 6 = balanced, 20 = very lenient); null = the engine default.
 * `lang`: "es" | "en" | null.
 */
export function ASROptions() {
  return {
    expected: null,
    confusables: null,
    boostPhrases: null,
    homophonePairs: null,
    margin: null,
    lead: 0,
    enableBoost: true,
    lang: null,
  };
}

const has = (o, k) => o != null && Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined;
/** `dict[k] ?? d` on loose JSON: only a missing key takes the default (a stored null stays null). */
const orDefault = (v, d) => (v === undefined ? d : v);
const isStr = (v) => typeof v === "string";
const asStr = (v) => (typeof v === "string" ? v : null);
const errorText = (e) => (e && typeof e.message === "string" ? e.message : String(e));

// Cards and chunk stats are keyed by (node, trace).
function cardAt(cards, node, trace) {
  const k = new SRSCardKey(node, trace);
  return (cards instanceof Map ? cards.get(k) : cards[String(k)]) ?? null;
}

// Chunk tiers are ordered: untouched < active < familiar < solid < automatic (ChunkTier.rawValue).
const rank = (t) => ChunkTier.rawValue(t);
function lowestTier(tiers) {
  let best = null;
  for (const t of tiers) if (best === null || rank(t) < rank(best)) best = t;
  return best;
}

function shortDevice() {
  const ua = typeof navigator !== "undefined" && typeof navigator.userAgent === "string" ? navigator.userAgent : "";
  if (/iPhone|iPad|iPod|Android|Mobile/i.test(ua)) return "phone";
  if (/Macintosh/i.test(ua)) return "mac";
  return "desktop";
}

/** Debug switch: also explain every feed plan (?feed_debug=1 in the address, or HABLA_FEED_DEBUG under Node). */
const FEED_DEBUG = (() => {
  try {
    if (typeof process !== "undefined" && process.env && process.env.HABLA_FEED_DEBUG !== undefined) return true;
    if (typeof location !== "undefined" && location.search) return new URLSearchParams(location.search).has("feed_debug");
  } catch {}
  return false;
})();

/** Local midnight of the day `now` (Unix seconds) falls in. */
function startOfDay(now) {
  const d = new Date(now * 1000);
  d.setHours(0, 0, 0, 0);
  return d.getTime() / 1000;
}

export class LocalAPI {
  static judgeModel = "typesafe/jev-1.13";
  static get fallbackLine() {
    return { text_es: "Perdón, ¿me puedes repetir eso?", english_gloss: "Sorry, can you repeat that?" };
  }
  static expiredMessage = "This conversation expired. Start it again.";

  /**
   * Everything already built: `scenes` is the SceneLibrary, `voices` the VoiceBank, `files` where
   * recordings are kept. `sessionLog` (session replay): null records nothing and asks the planner
   * and the judge for no debug details (the command-line tools leave it null).
   * `clock` returns "now" as a Unix timestamp (injectable for tests).
   */
  constructor({ hub, cloud, store, files, scenes, voices, sessionLog = null, clock = () => Date.now() / 1000, lexicon = LangLex.shared, storeErrors = [] }) {
    this.hub = hub;
    this.cloud = cloud;
    this.store = store;
    this.files = files;
    this.clock = clock;
    this.lexicon = lexicon;
    this.libraryStorage = scenes;
    this.clips = new ClipStore(files, "clips/", clock);
    this.voices = voices;
    this.sessionLog = sessionLog;
    this.storeErrors = storeErrors;
    /** What the device remembers about a live conversation (the cloud holds the dialogue state). */
    this.conversations = {};
    this.pacingReady = false;
    this.metasStorage = null;
    this.framesStorage = null;
    this.drillableStorage = null;
  }

  /**
   * Loads what the constructor takes: the scenes from `contentURL`, the progress store, the files
   * (unless given) and the bundled voice.
   */
  static async create({ hub, cloud, contentURL = "assets/content/", voiceURL = "assets/voice/", storeName = "habla", files, clock, lexicon = LangLex.shared } = {}) {
    // The scene files listed in SceneLibrary.sceneDefs (at contentURL, or in a Content/ folder under it)
    const scenes = await SceneLibrary.load(contentURL, lexicon);
    let store;
    const storeErrors = [];
    try {
      store = await LocalStore.open(storeName, clock);
    } catch (e) {
      storeErrors.push(errorText(e));
      store = await LocalStore.open(null, clock);
    }
    const api = new LocalAPI({
      hub, cloud, store, files: files ?? (await openFiles()), scenes, voices: new VoiceBank(voiceURL),
      clock, lexicon, storeErrors,
    });
    return api;
  }

  /** Problems met while opening the store or reading the content (the API still answers). */
  get startupErrors() {
    return [...this.storeErrors, ...(this.libraryStorage?.errors ?? [])];
  }

  /**
   * A second backend over a copy of this one's progress: the same scenes, recogniser, cloud and
   * voice, but whatever it records stays in the copy (recordings in memory). The test lesson runs
   * on one, so trying a question type never touches the learner's real schedule.
   */
  scratchCopy() {
    const settings = this.store.getSettings();
    const copy = new LocalAPI({
      hub: this.hub, cloud: this.cloud, store: this.store.scratchCopy(), files: memoryFiles(), scenes: this.library,
      voices: this.voices, clock: this.clock, lexicon: this.lexicon,
    });
    // If the copy could not be made or read, it starts empty: carry at least the settings over
    copy.store.updateSettings(settings);
    // A test lesson is still written to the session log (marked as a test), in the real one
    copy.sessionLog = this.sessionLog;
    return copy;
  }

  /** The scenes (the lesson words were registered with the language lock when they were built). */
  get library() {
    return this.libraryStorage;
  }

  scene(key) {
    if (isStr(key)) {
      const sc = this.library.scenes[key];
      if (sc) return sc;
    }
    throw new LocalAPIError(400, `missing or unknown: ${LocalAPI.repr(key)}`);
  }

  static repr(v) {
    if (v === null || v === undefined) return "None";
    if (typeof v === "string") return Py.repr(v);
    if (typeof v === "boolean") return v ? "True" : "False";
    if (typeof v === "number") return Py.isFloatNumber(v) ? Py.floatRepr(v) : String(v);
    try {
      return JSON.stringify(v);
    } catch {
      return String(v);
    }
  }

  // MARK: the backend

  /** Bundled voice for a line (an ArrayBuffer), null when the line was never rendered. `voice`: null = the default. */
  async voice(text, voice = null) {
    return this.voices.voice(text, voice ?? VoiceBank.defaultVoice);
  }

  async get(path, query = {}) {
    query = query ?? {};
    // parse_qs drops blank values, so a blank parameter reads as absent
    const q = (k) => {
      const v = query[k];
      if (v === null || v === undefined) return null;
      const s = String(v);
      return s.length === 0 ? null : s;
    };
    const int = (s) => {
      const v = Py.parseInt(s);
      if (v === null || v === undefined) throw new LocalAPIError(500, `invalid literal for int() with base 10: ${Py.repr(s)}`);
      return v;
    };
    const now = this.clock();

    switch (path) {
      case "/api/status":
        return {
          asr: this.hub.status(),
          tts: { engine: "bundled", status: "ready" },
          judge_model: LocalAPI.judgeModel,
          reviews_today: this.store.reviewsToday(),
          daily_review_cap: SRS.dailyReviewCap,
          settings: this.store.getSettings(),
        };

      case "/api/scenes": {
        const cards = this.store.getAllCards();
        const passes = this.store.itemPasses();
        const L = this.learner();
        const done = this.store.getStageCompletions();
        return this.library.all.map((s) => {
          const focus = Pacing.lessonFocus(s, done, null);
          const prodIds = s.prodChunks.map((c) => c.chunk_id).filter(isStr);
          const practised = prodIds.filter((cid) => (cardAt(cards, cid, "p")?.reps ?? 0) > 0).length;
          const due = prodIds.filter((cid) => {
            const c = cardAt(cards, cid, "p");
            return c ? c.reps > 0 && now >= c.due : false;
          }).length;
          return {
            key: s.key,
            icon: s.icon,
            title: s.brief.title ?? null,
            level: s.brief.learner_level ?? null,
            setting: s.brief.setting ?? null,
            goals: s.brief.learner_goals ?? null,
            items_total: s.curriculumItems.length,
            items_passed: s.curriculumItems.filter((it) => (passes[SRS.id(it)] ?? 0) > 0).length,
            practised_chunks: practised,
            total_chunks: prodIds.length,
            due_count: due,
            micro_drill_count: this.store.getMicroDrills(s.key).length,
            // The lesson roadmap ([] for a scene without lessons)
            lessons: Pacing.lessonRoadmap(s, L, done, focus.lesson?.id ?? null),
            active_lesson: Pacing.activeLessonSummary(s, L, focus) ?? null,
          };
        });
      }

      case "/api/lesson": {
        const sc = this.library.scenes[q("scene") ?? "cafe"];
        if (!sc) throw new LocalAPIError(404, "unknown scene");
        const payload = sc.lessonPayload(this.store.getAllCards(), this.library.sharedChunks, this.store, now);
        const L = this.learner();
        const settings = this.store.getSettings();
        const chunks0 = Py.dict(payload.chunks);
        if (chunks0) {
          const chunks = { ...chunks0 };
          for (const [cid, v] of Object.entries(chunks0)) {
            const c0 = Py.dict(v);
            const m = L.metas[cid];
            if (!c0 || !m) continue;
            const c = { ...c0 };
            c.tier_p = m.speakable ? ChunkTier.label(L.tier(cid, "p")) : null;
            c.tier_c = ChunkTier.label(L.tier(cid, "c"));
            c.tier = ChunkTier.label(L.tier(cid, m.primaryTrace));
            c.complexity = m.complexity;
            c.kind = m.kind;
            chunks[cid] = c;
          }
          payload.chunks = chunks;
        }
        payload.pacing = Pacing.summary(
          sc, L, Pacing.budget(settings, "p"), Pacing.budget(settings, "c"), Pacing.cap(settings.pace));
        // The lesson roadmap: [{"id","number","title","summary","status": completed|current|locked,
        // "chunks_known","chunks_settled","chunks_total","comprehension_done","capstone_done","capstone"}]
        const done = this.store.getStageCompletions();
        const focus = Pacing.lessonFocus(sc, done, q("lesson"));
        payload.lessons = Pacing.lessonRoadmap(sc, L, done, focus.lesson?.id ?? null);
        payload.active_lesson = Pacing.activeLessonSummary(sc, L, focus) ?? null;
        payload.missions = sc.missions;
        return payload;
      }

      case "/api/session/plan": {
        const key = q("scene") ?? "cafe";
        const sc = this.library.scenes[key];
        if (!sc) throw new LocalAPIError(404, "unknown scene");
        const mode = q("mode") ?? "guided";
        const t = q("tier");
        const tier = t !== null && Py.isDigits(t) ? parseInt(t, 10) : null;
        const maxItems = int(q("max_items") ?? "12");
        return SRS.buildSessionPlan(
          sc.curriculumItems, this.store.getAllCards(), this.store.getMicroDrills(key),
          mode, tier, this.store.reviewsToday(), maxItems, now);
      }

      case "/api/feed": {
        const key = q("scene") ?? "cafe";
        const sc = this.library.scenes[key];
        if (!sc) throw new LocalAPIError(404, "unknown scene");
        const settings = this.store.getSettings();
        const input = new Pacing.FeedInput(sc, this.learner());
        input.encountered = this.store.getEncountered();
        input.microDrills = this.store.getMicroDrills(key);
        input.stageDone = this.store.getStageCompletions();
        input.budgetP = Pacing.budget(settings, "p");
        input.budgetC = Pacing.budget(settings, "c");
        input.cap = Pacing.cap(settings.pace);
        input.introNew = settings.explainer_new === "before";
        input.introducedToday = this.store.introducedSince(startOfDay(now));
        input.exclude = new Set((q("exclude") ?? "").split(",").filter((s) => s.length > 0));
        input.batch = int(q("batch") ?? "0");
        input.n = Math.max(1, Math.min(12, int(q("n") ?? "6")));
        // Lessons: the one asked for (else the first not completed), and the mission rotation
        input.lessonId = q("lesson");
        const last = asStr(settings.last_mission_id);
        input.lastMissionId = last && last.length > 0 ? last : null;
        input.stageTimes = this.store.getStageCompletionTimes();
        const logging = this.recording(settings);
        input.debug = logging || FEED_DEBUG;
        const planned = Pacing.buildFeed(input);
        // With intro cards switched off a new chunk's first drill is its introduction; a phrase
        // only ever heard is always introduced that way
        if (planned.introducedNow.length > 0) this.introduce(planned.introducedNow);
        const feed = planned.feed;
        const passes = this.store.itemPasses();
        feed.items_passed = sc.curriculumItems.filter((it) => (passes[SRS.id(it)] ?? 0) > 0).length;
        feed.reviews_today = this.store.reviewsToday();
        const debug0 = logging ? Py.dict(feed.debug) : null;
        if (debug0) {
          const debug = { ...debug0 };
          // What the planner cannot see for itself: the settings behind its inputs
          debug.settings = Object.fromEntries(
            ["pace", "challenge", "solo_practice", "explainer_new", "listening", "quiet"].map((k) => [k, settings[k] ?? null]));
          debug.recent_accuracy = this.store.recentAccuracy(Pacing.accuracyWindow) ?? null;
          debug.accuracy_window = Pacing.accuracyWindow;
          debug.two_solo_drills_below = Pacing.strugglingBelow;
          debug.reviews_today = feed.reviews_today ?? null;
          feed.debug = debug;
          this.sessionLog?.append("feed", {
            query: { ...query }, debug,
            activities: Py.array(feed.activities).map((a) => Py.dict(a)).filter((a) => a).map((a) => ({
              aid: a.aid ?? null, type: a.type ?? null, reason: a.reason ?? null,
              item: Py.dict(a.item)?.id ?? null,
            })),
          }, false);
        }
        return feed;
      }

      case "/api/preview": {
        const key = q("scene") ?? "cafe";
        const sc = this.library.scenes[key];
        if (!sc) throw new LocalAPIError(404, "unknown scene");
        const wanted = (q("types") ?? "").split(",").filter((s) => s.length > 0);
        return {
          available: Preview.kinds.filter((k) => Preview.sample(k.key, sc) !== null)
            .map((k) => ({ key: k.key, label: k.label, note: k.note })),
          activities: wanted.map((k) => Preview.sample(k, sc)).filter((a) => a !== null),
        };
      }

      default:
        throw new LocalAPIError(404, "not found");
    }
  }

  async post(path, body = {}) {
    body = body ?? {};
    switch (path) {
      case "/api/transcribe":
      case "/api/transcribe/partial":
        return this.transcribe(body, path === "/api/transcribe/partial");

      case "/api/replay/start":
        // A way into a feed: a new session in the log. in: {"scene", "lesson"?, "kind": "feed"|"test"}
        if (this.recording(this.store.getSettings())) {
          const meta = Object.fromEntries(Object.entries(body).filter(([, v]) => v !== null && v !== undefined));
          meta.device = shortDevice();
          meta.asr_engine = this.hub.activeKey;
          this.sessionLog?.begin(meta);
        }
        return { ok: true };

      case "/api/replay/record":
        // One answered question, as the app saw it (see SessionLog.js for the fields). The
        // learner's recording is linked into the session's folder.
        if (this.recording(this.store.getSettings())) {
          const clip = this.clips.path(Py.dict(body.answer)?.clip_id ?? null);
          this.sessionLog?.append("answer", body, true, clip);
        }
        return { ok: true };

      case "/api/clip/outcome":
        this.clips.outcome(LocalAPI.get(body, "clip_id"),
          ["task", "passed", "expected", "heard"].filter((k) => k in body).map((k) => [k, body[k] ?? null]));
        return { ok: true };

      case "/api/grade":
        return this.grade(body);

      case "/api/srs/penalty": {
        const sceneKey = LocalAPI.require(body, "scene");
        const itemId = LocalAPI.get(body, "item", "");
        const trace = asStr(LocalAPI.get(body, "trace", "p")) ?? "p";
        const codes = Py.strings(LocalAPI.get(body, "codes"));
        const loadW = Py.number(LocalAPI.get(body, "load_weight", 1.0)) ?? 1.0;
        const reason = asStr(LocalAPI.get(body, "reason"));
        const sc = this.library.scenes[LocalAPI.text(sceneKey)] ?? null;
        let item = null;
        if (isStr(itemId) && sc) {
          try {
            item = sc.getItemVariant(itemId, asStr(LocalAPI.get(body, "variant_id")));
          } catch {
            item = null;
          }
        }
        // A coupled item missed for not understanding the character: the listening is at
        // fault, not the speaking ("p" is left alone)
        const compMiss = reason === "comprehension_mismatch" && item !== null && SRS.kind(item) === "prod" && LessonScene.isCoupled(item);
        const rec = this.recording(this.store.getSettings()) && item !== null ? this.replayState(sc, item) : null;
        const updates = compMiss
          ? this.store.applyReview(Py.strings(item?.cue_codes), "c", SRS.again, loadW)
          : this.store.applyReview(codes, trace, SRS.again, loadW);
        this.store.logAttempt(LocalAPI.text(sceneKey), LocalAPI.text(itemId), compMiss || trace !== "p" ? "comp" : "prod", "red");
        const out = { updated: updates.length };
        if (sc && item) {
          const transcript = asStr(LocalAPI.get(body, "transcript"));
          const task = asStr(LocalAPI.get(body, "task"));
          out.repair = (compMiss
            ? this.missedComprehension(sc, item, task, loadW)
            : this.missed(sc, item, trace, transcript, task, loadW)) ?? null;
          if (compMiss) out.trace = "c";
        }
        if (rec && item) {
          const after = this.replayState(sc, item);
          out.replay = {
            budget_before: rec.budget ?? null, budget_after: after.budget ?? null,
            chunks_before: rec.chunks ?? null, chunks_after: after.chunks ?? null,
            fsrs_again: updates.map((u) => ({ node_id: u.nodeId, trace: u.trace, stability: u.stability, state: u.state })),
          };
        }
        return out;
      }

      case "/api/roleplay/start":
        return this.roleplayStart(body);

      case "/api/roleplay/abandon":
        return this.roleplayAbandon(body);

      case "/api/roleplay/step": {
        const r = await this.roleplayStep(body);
        this.clips.outcome(LocalAPI.get(body, "clip_id"), [
          ["task", "conversation"], ["session", body.session ?? null],
          ["transcript", LocalAPI.get(body, "transcript", "") ?? null],
          ["status", r.status ?? null],
          ["picked", Py.dict(r.debug)?.picked ?? null],
        ]);
        return r;
      }

      case "/api/settings":
        if ("asr_engine" in body) {
          const wanted = body.asr_engine;
          if (!isStr(wanted) || !this.knownEngines().includes(wanted)) {
            throw new LocalAPIError(400, "unknown speech model");
          }
          try {
            this.hub.switchTo(wanted); // unloads the current model before the new one starts loading
          } catch (e) {
            throw new LocalAPIError(502, errorText(e));
          }
        }
        return this.store.updateSettings(body);

      case "/api/intro/seen":
        this.introduce(Py.strings(LocalAPI.get(body, "chunks")));
        return { ok: true };

      case "/api/stage/done": {
        const sc = LocalAPI.require(body, "scene");
        const st = LocalAPI.require(body, "stage");
        this.store.markStageDone(LocalAPI.text(sc), LocalAPI.text(st));
        this.stageCompleted(LocalAPI.text(sc), LocalAPI.text(st));
        return { ok: true };
      }

      case "/api/progress/reset":
        this.store.resetProgress();
        return { ok: true };

      default:
        throw new LocalAPIError(404, "not found");
    }
  }

  // MARK: body helpers (Python dict semantics: .get → null for absent or null, [] → KeyError)

  static get(body, k, d = null) {
    if (!(k in body)) return d;
    const v = body[k];
    return v === null || v === undefined ? null : v;
  }

  static require(body, k) {
    if (!(k in body)) throw new LocalAPIError(400, `missing or unknown: ${Py.repr(k)}`);
    return body[k] ?? null;
  }

  static text(v) {
    return isStr(v) ? v : LocalAPI.repr(v);
  }

  /** Session replay is on: there is a log to write to and the learner has not switched it off. */
  recording(settings) {
    return this.sessionLog != null && Py.truthy(orDefault(settings.session_replay, true));
  }

  /** Session replay: the budgets and the state of every phrase of `item` (said and heard), now. */
  replayState(sc, item) {
    const settings = this.store.getSettings();
    const L = this.learner();
    const ids = [];
    for (const cid of [...SRS.chunkIds(item), ...Py.strings(item.cue_chunks), ...Py.strings(item.heard_chunks), ...LessonScene.compChunks(item)]) {
      if (L.metas[cid] != null && !ids.includes(cid)) ids.push(cid);
    }
    return {
      budget: { p: Pacing.budget(settings, "p"), c: Pacing.budget(settings, "c") },
      chunks: ids.map((cid) => Pacing.chunkDebug(L, cid)),
    };
  }

  knownEngines() {
    const keys = Py.array(this.hub.status().available).map((a) => Py.dict(a)?.key).filter(isStr);
    return keys.length === 0 ? ["qwen", "lfm"] : keys;
  }

  /** The recording: 16 kHz mono samples, as the recorder took them. */
  static decodeAudio(v) {
    if (!(v instanceof Float32Array)) throw new LocalAPIError(502, "The recording could not be decoded.");
    return v;
  }

  // MARK: speech

  async transcribe(body, partial) {
    const settings = this.store.getSettings();
    const marginRaw = "margin" in body ? LocalAPI.get(body, "margin") : orDefault(settings.asr_margin, 6.0);
    const ex = LocalAPI.get(body, "expected");
    let expected = ex === null ? null : Py.strings(ex);
    const cf = LocalAPI.get(body, "confusables");
    let confusables = cf === null ? null : Py.strings(cf);
    const bp = LocalAPI.get(body, "boost_phrases");
    let boost = bp === null ? null : Py.strings(bp);
    let homophones = null;
    const lead = Py.number(LocalAPI.get(body, "lead", 0.0)) ?? 0.0;
    const lg = asStr(LocalAPI.get(body, "lang"));
    let lang = lg !== null && ["es", "en"].includes(lg) ? lg : null;

    const sid = asStr(LocalAPI.get(body, "session"));
    const convSteering = sid !== null && sid.length > 0 ? this.conversation(sid)?.steering ?? null : null;
    if (Py.truthy(LocalAPI.get(body, "scene")) && Py.truthy(LocalAPI.get(body, "item_id"))) {
      const sc = this.scene(body.scene);
      const itemId = body.item_id;
      if (!isStr(itemId)) throw new LocalAPIError(400, `missing or unknown: ${LocalAPI.repr(itemId)}`);
      const variant = asStr(LocalAPI.get(body, "variant_id"));
      const ctx = sc.steeringForItem(itemId, variant);
      lang = SRS.kind(sc.getItemVariant(itemId, variant)) === "prod" ? "es" : "en";
      expected = Py.strings(ctx.expected);
      confusables = Py.strings(ctx.confusables);
      boost = Py.strings(ctx.boost_phrases);
      const hp = ctx.homophone_pairs;
      homophones = Array.isArray(hp) && hp.every((p) => Array.isArray(p) && p.every(isStr)) ? hp : null;
    } else if (convSteering) {
      const ctx = convSteering;
      lang = "es";
      expected = Py.strings(ctx.expected);
      confusables = Py.strings(ctx.confusables);
      boost = Py.strings(ctx.boost_phrases);
      homophones = Py.array(ctx.homophone_pairs).map((p) => Py.strings(p));
    }
    if (!Py.truthy(orDefault(settings.asr_lang_lock, true))) lang = null;

    const audioField = LocalAPI.require(body, "audio");
    const pcm = LocalAPI.decodeAudio(audioField);

    if (partial) {
      const opts = ASROptions();
      opts.lang = lang;
      opts.expected = expected;
      opts.homophonePairs = homophones;
      opts.margin = Py.number(marginRaw) ?? null;
      return this.hub.transcribePartial(pcm, opts);
    }

    const opts = ASROptions();
    opts.expected = expected;
    opts.confusables = confusables;
    opts.boostPhrases = boost;
    opts.homophonePairs = homophones;
    opts.margin = Py.number(marginRaw) ?? null;
    opts.lead = lead;
    opts.enableBoost = Py.truthy("enable_boost" in body ? body.enable_boost : true);
    opts.lang = lang;
    const res = await this.hub.transcribe(pcm, opts);

    // Keep every recording (with what was expected and what was heard) for later evals
    const task = ["scene", "item_id", "variant_id", "session", "intro_chunk"]
      .filter((k) => Py.truthy(body[k])).map((k) => [k, body[k]]);
    const engine = has(res, "engine") ? LocalAPI.text(res.engine) : this.hub.activeKey;
    const clipId = this.clips.save(
      pcm, engine, body.kind === "settle" ? "settle" : "final", lang, task, expected, res);
    res.clip_id = clipId ?? null;
    return res;
  }

  // MARK: drill grading (Stage A)

  noSpeechResult(item) {
    return {
      verdict: "red", reason: "no_speech", partial: false, failed: [], meaning: {},
      expected_chunks: [], alternate_chunks: [], target: LessonScene.target(item),
      fsrs_updates: [], cached: false, ms: 0, cost: 0.0,
    };
  }

  async grade(body) {
    const sc = this.scene(LocalAPI.require(body, "scene"));
    const itemField = LocalAPI.require(body, "item");
    if (!isStr(itemField)) throw new LocalAPIError(400, `missing or unknown: ${LocalAPI.repr(itemField)}`);
    const itemId = itemField;
    const variantId = asStr(LocalAPI.get(body, "variant_id"));
    const transcriptAny = LocalAPI.get(body, "transcript", "");
    const transcript = asStr(transcriptAny);
    const onsetMs = Py.number(LocalAPI.get(body, "onset_ms")) ?? null;
    const quiet = Py.truthy(LocalAPI.get(body, "quiet", false));
    const asrSteered = Py.truthy(LocalAPI.get(body, "asr_steered", false));
    const asrGap = Py.number(LocalAPI.get(body, "asr_gap")) ?? null;
    const commit = Py.truthy("commit_srs" in body ? body.commit_srs : true);
    const usedReplay = Py.truthy(LocalAPI.get(body, "used_replay", false));
    const hinted = Py.int(LocalAPI.get(body, "hinted", 0)) ?? 0;

    const item = sc.getItemVariant(itemId, variantId);
    // Session replay: how the answer was judged, and what the grade did to the schedule
    const logging = this.recording(this.store.getSettings());
    const before = logging ? this.replayState(sc, item) : null;
    let judge = {};
    let g;
    if (LessonText.norm(transcript).length === 0) {
      g = this.noSpeechResult(item);
      judge = { called: false, path: "no_speech", note: "Nothing was heard: not graded, nothing sent to the judge." };
    } else {
      const req = { scene: sc.key, item: itemId, transcript: transcript ?? "" };
      if (variantId !== null) req.variant_id = variantId;
      if (usedReplay) req.used_replay = true;
      if (hinted > 0) req.hinted = hinted;
      let result;
      const exact = LocalAPI.exactGrade(sc, item, transcript);
      if (exact) {
        // Word for word an authored answer: no judge needed (instant, and works offline)
        result = exact;
        judge = {
          called: false, path: "exact_on_device",
          note: "The transcript matched an authored answer word for word: graded on the device, nothing sent to the cloud judge.",
        };
      } else {
        // The cloud is asked for the exact judge request and its raw reply ("judge_debug")
        if (logging) req.debug = true;
        try {
          result = { ...(await this.cloud.post("/v1/grade", req)) };
          const sent = result.judge_debug;
          delete result.judge_debug;
          judge = { called: true, path: "cloud", request_to_cloud: req, model: LocalAPI.judgeModel };
          const sentDict = Py.dict(sent);
          if (sentDict) {
            judge.cloud = sentDict;
            // The cloud may answer from its own cache, or match an authored answer itself
            const called = Py.bool(sentDict.called);
            if (called !== null && called !== undefined) judge.called = called;
          } else if (logging) {
            judge.note = "The cloud service did not return the judge's prompt (it predates the debug field).";
          }
        } catch (e) {
          if (e instanceof CancellationError) throw new CancellationError();
          // A cloud that predates mini-roleplays and comprehension questions does not know
          // their items: grade those here rather than fail the activity
          if (!sc.syntheticItemIds.has(itemId)) throw new LocalAPIError(502, errorText(e));
          result = LocalAPI.localGrade(sc, item, transcript);
          judge = {
            called: false, path: "on_device_fallback", request_to_cloud: req,
            note: `The cloud could not grade this (${errorText(e)}): graded on the device by matching phrases, without the judge.`,
          };
        }
      }
      g = this.commitGrade(
        sc, itemId, item, result, onsetMs, quiet, asrSteered, asrGap, commit,
        asStr(LocalAPI.get(body, "task")), transcript, usedReplay, hinted);
    }
    this.clips.outcome(LocalAPI.get(body, "clip_id"), [
      ["task", "drill"], ["scene", body.scene ?? null], ["item", itemField],
      ["transcript", transcriptAny ?? null], ["verdict", g.verdict ?? null], ["reason", g.reason ?? null],
      ["exact", g.exact ?? null], ["target", g.target ?? null],
    ]);
    if (logging && before) {
      const after = this.replayState(sc, item);
      g.replay = {
        judge, committed: commit,
        budget_before: before.budget ?? null, budget_after: after.budget ?? null,
        chunks_before: before.chunks ?? null, chunks_after: after.chunks ?? null,
      };
    }
    return g;
  }

  /**
   * grade_drill's word-for-word path (app/server.py): a transcript that is one of the item's
   * authored answers is green without asking the judge. Null when it is not an exact match.
   */
  static exactGrade(sc, item, transcript) {
    const normalized = LessonText.norm(transcript);
    if (normalized.length === 0 || !sc.acceptedAnswers(item).some((a) => LessonText.norm(a) === normalized)) return null;
    const prod = SRS.kind(item) === "prod";
    let codes = prod ? SRS.meaningCodes(item) : [];
    const expected = [];
    const alternate = [];
    if (prod) {
      const own = SRS.chunkIds(item);
      for (const cid of sc.matchChunks(transcript, new Set(codes), false)) {
        if (own.includes(cid)) expected.push(cid);
        else alternate.push(cid);
      }
      // A shorter accepted answer ("Mediano" for "Mediano, por favor") only earns the meanings it contains
      const said = new Set(sc.codesFor([...expected, ...alternate]));
      if (normalized !== LessonText.norm(asStr(item.target_es)) && said.size > 0) codes = codes.filter((c) => said.has(c));
    }
    const meaning = {};
    for (const c of codes) meaning[c] = { p: 1.0, pass: true, description: sc.meaning[c]?.description ?? null };
    const out = {
      verdict: "green", reason: null, partial: false, exact: true, same_meaning: 1.0, right_lang: 1.0,
      grammar: prod ? 2.0 : null, meaning, failed: [], expected_chunks: expected,
      alternate_chunks: alternate, target: LessonScene.target(item), ms: 0, cost: 0.0, cached: false,
    };
    // An authored answer to a coupled item addresses what the character said
    if (prod && LessonScene.isCoupled(item)) {
      LocalAPI.coupledFields(out, sc, item, true, null, "green");
    }
    return out;
  }

  /** The slot a coupled item's answer should address (CONTRACT §2.1 `stimulus_check.expected_slot`). */
  static expectedSlot(item) {
    const check = Py.dict(item.stimulus_check) ?? {};
    const s = check.expected_slot;
    if (isStr(s) && s.length > 0) return s;
    const m = Py.bool(check.is_match ?? item.is_match);
    if (m !== null && m !== undefined) return m ? "confirmed" : "correct_mismatch";
    return "addressed";
  }

  /** Adds the coupled-item fields of CONTRACT §3.1 to a grade (`g` is changed in place). */
  static coupledFields(g, sc, item, addressed, choice, prodVerdict) {
    const expected = LocalAPI.expectedSlot(item);
    g.coupled = true;
    g.addressed_stimulus = {
      pass: addressed, choice: choice ?? (addressed ? expected : "off_topic"), p: addressed ? 1.0 : 0.0, expected,
    };
    g.comp_verdict = addressed ? "green" : "red";
    g.prod_verdict = prodVerdict;
    g.comp_chunks = LessonScene.compChunks(item).filter((cid) => sc.chunks[cid] != null);
    g.comp_codes = Py.strings(item.cue_codes);
  }

  static answerStopWords = new Set([
    "a", "an", "the", "they", "he", "she", "it", "i", "you", "is", "was", "are", "were", "to", "of", "and", "for",
    "with", "some", "his", "her", "their", "that", "this", "just", "please",
  ]);

  /**
   * A judge-free grade for a mini-roleplay turn or a comprehension question, used only when the
   * cloud cannot grade it. A turn passes when it contains an accepted answer or every phrase of
   * it (most of them: "nearly"); an answer to a question when it has most of the key words of
   * an accepted answer.
   */
  static localGrade(sc, item, transcript) {
    const text = LessonText.norm(transcript);
    const prod = SRS.kind(item) === "prod";
    const accepted = sc.acceptedAnswers(item).map((a) => LessonText.norm(a)).filter((a) => a.length > 0);
    let verdict = "red";
    let expected = [];
    const meaning = {};
    const failed = [];
    const fixedOf = (cid) => LessonText.norm(
      LessonText.splitSlots(sc.metas[cid]?.text ?? "").filter((_, i) => i % 2 === 0).join(" "));
    if (prod) {
      const ids = SRS.chunkIds(item).filter((cid) => sc.chunks[cid] != null);
      const found = new Set(sc.matchChunks(transcript, undefined, true));
      expected = ids.filter((cid) => {
        if (found.has(cid)) return true;
        const fixed = fixedOf(cid);
        return fixed.length > 0 && LessonText.fuzzyPhrasePresent(fixed, text);
      });
      if (accepted.some((a) => LessonText.fuzzyPhrasePresent(a, text)) || (ids.length > 0 && expected.length === ids.length)) {
        verdict = "green";
        expected = ids;
      } else if (ids.length > 0 && expected.length >= 0.5 * ids.length) {
        verdict = "yellow";
      }
      const said = new Set(sc.codesFor(expected));
      for (const c of SRS.meaningCodes(item)) {
        const pass = verdict === "green" || said.has(c);
        meaning[c] = { p: pass ? 1.0 : 0.0, pass, description: sc.meaning[c]?.description ?? null };
        if (!pass && verdict === "yellow") failed.push(c);
      }
    } else {
      const wordsOf = (s) => new Set(s.split(" ").filter((w) => w.length > 0 && !LocalAPI.answerStopWords.has(w)));
      const words = wordsOf(text);
      let overlap = 0;
      for (const a of accepted) {
        const key = wordsOf(a);
        let n = 0;
        for (const w of key) if (words.has(w)) n++;
        const o = key.size === 0 ? 0 : n / key.size;
        if (o > overlap) overlap = o;
      }
      verdict = overlap >= 0.6 ? "green" : "red";
    }
    const out = {
      verdict, reason: verdict === "red" ? "meaning" : null, partial: verdict === "yellow",
      exact: false, meaning, failed, expected_chunks: expected, alternate_chunks: [],
      target: LessonScene.target(item), ms: 0, cost: 0.0, cached: false, local: true,
    };
    if (prod && LessonScene.isCoupled(item)) {
      // Without the judge: an answer that uses none of the item's phrases did not address
      // what the character said; one that uses some of them did, however well it was said.
      // A fact check turns on its mismatch: the expected detail must be there, the misheard
      // one must not be accepted.
      const check = Py.dict(item.stimulus_check);
      const mismatch = Py.strings(check?.mismatch_chunks ?? item.mismatch_chunks);
      const found = new Set(sc.matchChunks(transcript, undefined, true));
      let addressed = verdict !== "red" || expected.length > 0;
      if (mismatch.length === 2 && sc.chunks[mismatch[1]] != null) {
        const saysExpected = found.has(mismatch[1]) || expected.includes(mismatch[1]);
        const saysHeard = found.has(mismatch[0]) && !saysExpected;
        if (saysHeard || (verdict === "red" && !saysExpected)) addressed = false;
      }
      if (!addressed) {
        out.verdict = "red";
        out.reason = "comprehension_mismatch";
        out.partial = false;
      }
      LocalAPI.coupledFields(out, sc, item, addressed, null, addressed ? verdict : "red");
    }
    return out;
  }

  /** grade_drill's credit matrix: FSRS-6 only on green/yellow (red waits for the learner to confirm). */
  commitGrade(sc, itemId, item, cloudResult, onsetMs, quiet, asrSteered, asrGap, commit,
    task = null, transcript = null, usedReplay = false, hinted = 0) {
    const result = { ...cloudResult };
    delete result.fsrs_updates;
    const verdict = asStr(result.verdict) ?? "red";
    let updates = [];

    // A coupled item (CONTRACT §3.1) is two skills at once: understanding the character's line
    // ("c") and answering it ("p"). A cloud that predates them sends neither verdict: a pass
    // understood the line, a "comprehension_mismatch" did not, any other miss says nothing.
    const coupled = SRS.kind(item) === "prod" && LessonScene.isCoupled(item);
    let compVerdict = null;
    if (coupled) {
      const reason = asStr(result.reason);
      compVerdict = asStr(result.comp_verdict)
        ?? (verdict !== "red" ? "green" : (reason === "comprehension_mismatch" ? "red" : null));
      result.coupled = true;
      if (!has(result, "comp_verdict")) result.comp_verdict = compVerdict ?? null;
      if (!has(result, "prod_verdict")) result.prod_verdict = compVerdict === "red" ? null : verdict;
      if (!has(result, "comp_chunks")) result.comp_chunks = LessonScene.compChunks(item).filter((cid) => sc.chunks[cid] != null);
      if (!has(result, "comp_codes")) result.comp_codes = Py.strings(item.cue_codes);
    }
    const beforeAll = this.learner();

    if (commit && coupled && compVerdict === "green" && !usedReplay && hinted <= 0) {
      // Understood on the first, unaided listen: "c" credit for the line, even when the
      // answer itself missed. Only phrases already met are credited (as in a conversation):
      // a variant followed through a meaning the learner knows is not introduced by it.
      const heard = Py.strings(result.comp_chunks).filter((cid) => sc.chunks[cid] != null);
      const known = heard.filter((cid) => beforeAll.known(cid, "c"));
      const codes = Py.strings(result.comp_codes);
      const complexity = Math.min(3, Math.max(1, heard.length));
      const loadW = (SRS.loadWeight(complexity) ?? 1.0) * (quiet ? 0.5 : 1.0);
      updates = updates.concat(this.store.applyReview(codes, "c", SRS.good, loadW));
      updates = updates.concat(this.store.applyReview(known, "c", SRS.good, loadW));
      this.creditChunks(known, "c", quiet ? 0.5 : 1.0, known.length >= 2, false);
      const cue = Py.strings(item.cue_chunks).filter((cid) => sc.chunks[cid] != null);
      const loadC = beforeAll.load(cue, "c", Pacing.listen);
      const settlingC = cue.some((cid) => beforeAll.fresh(cid, "c"));
      const budgetC = settlingC
        ? Pacing.budget(this.store.getSettings(), "c")
        : this.retune("c", loadC, quiet ? "slow" : "clean", sc.key, itemId, "listen");
      result.pacing_c = { load: Py.round(loadC, 2), budget: budgetC };
    }

    if (commit && verdict !== "red") {
      const prod = SRS.kind(item) === "prod";
      const trace = prod ? "p" : "c";
      const chunkIds = SRS.chunkIds(item).filter((cid) => sc.chunks[cid] != null);
      const taskName = task ?? (prod ? "translate" : "listen");
      // The activity's load as the learner met it, before this answer changes anything
      const before = this.learner();
      const load = before.load(chunkIds, trace, Pacing.factor(taskName));
      // A new chunk's first drills are outside the budget, so they do not move it
      const settling = chunkIds.some((cid) => before.fresh(cid, trace));
      // Lesson items carry their authored complexity; generated drills are weighed by their chunks
      const complexity = SRS.tierOrNil(item) === 0 ? Math.min(3, Math.max(1, chunkIds.length)) : SRS.complexity(item);
      const loadW = (SRS.loadWeight(complexity) ?? 1.0) * (quiet ? 0.5 : 1.0);
      const thresh = SRS.onsetThresholdMs(complexity) ?? 2500;
      const rating = SRS.ratingFromGrade(verdict, onsetMs, thresh, Py.truthy(result.partial));
      let credited = [];
      if (SRS.kind(item) === "prod") {
        // Meaning codes in the order grade_drill built them (the item's own order)
        const meaning = Py.dict(result.meaning) ?? {};
        const own = SRS.meaningCodes(item);
        const order = [...own.filter((c) => meaning[c] !== undefined), ...Object.keys(meaning).filter((c) => !own.includes(c)).sort()];
        const passedM = order.filter((c) => Py.truthy(Py.dict(meaning[c])?.pass));
        updates = updates.concat(this.store.applyReview(passedM, "p", rating, loadW, onsetMs));
        // The chunks the judge matched, plus the item's own chunks the learner can be heard saying
        const matchedF = [...Py.strings(result.expected_chunks), ...Py.strings(result.alternate_chunks)];
        const said = this.saidChunks(sc, chunkIds, transcript, LessonScene.target(item));
        for (const cid of chunkIds) {
          if (!matchedF.includes(cid) && (said.has(cid) || chunkIds.length === 1)) matchedF.push(cid);
        }
        // (a phrase the learner comes out with before it was introduced is credited like any
        // other: they have shown they know it, so it gets no intro card)
        updates = updates.concat(this.store.applyReview(matchedF, "p", rating, loadW, onsetMs));
        const failed = Py.strings(result.failed);
        if (failed.length > 0) updates = updates.concat(this.store.applyReview(failed, "p", SRS.again, loadW));
        if (matchedF.length > 0) this.store.clearMicroDrills(sc.key, matchedF);
        credited = matchedF.filter((cid) => sc.chunks[cid] != null);
      } else {
        updates = updates.concat(this.store.applyReview(SRS.meaningCodes(item), "c", rating, loadW));
        updates = updates.concat(this.store.applyReview(SRS.chunkIds(item), "c", rating, loadW));
        credited = chunkIds;
      }
      this.store.logAttempt(sc.key, itemId, SRS.kind(item), verdict, onsetMs, asrSteered, asrGap);

      // Tiers and the budget
      const weight = (verdict === "green" ? 1.0 : 0.5) * (quiet ? 0.5 : 1.0);
      // A turn of a scripted roleplay is said in a conversation
      this.creditChunks(credited, trace, weight, chunkIds.length >= 2, taskName === "mini_roleplay");
      // What the character said to get this answer (a reply's cue, an exchange turn's line)
      // was followed well enough to answer it: a half credit for hearing each phrase already met
      if (prod && !coupled) {
        let heard = Py.strings(item.heard_chunks);
        const cue = taskName === "reply" ? sc.replyCues[itemId] : undefined;
        if (cue) heard = heard.concat(Py.strings(cue.chunk_ids));
        const met = heard.filter((cid) => sc.chunks[cid] != null && before.known(cid, "c") && !credited.includes(cid));
        this.creditChunks(met, "c", 0.5 * weight, true, taskName === "mini_roleplay");
      }
      const outcome = verdict !== "green" ? "nearly" : (quiet || rating === SRS.hard ? "slow" : "clean");
      const budget = settling
        ? Pacing.budget(this.store.getSettings(), trace)
        : this.retune(trace, load, outcome, sc.key, itemId, taskName);
      result.pacing = { load: Py.round(load, 2), budget };
    }
    const now = this.clock();
    result.fsrs_updates = updates.map((u) => {
      const m = SRS.cardMastery(u, now);
      return {
        node_id: u.nodeId, trace: u.trace, stability: u.stability, state: u.state,
        mastery: m.score ?? 0, automaticity_capped: m.automaticity_capped ?? false,
      };
    });
    return result;
  }

  // MARK: pacing (tiers and the budget; see Pacing.js)

  get allDrillable() {
    if (this.drillableStorage) return this.drillableStorage;
    const d = new Set();
    for (const sc of this.library.all) for (const cid of sc.recipeChunks) d.add(cid);
    this.drillableStorage = d;
    return d;
  }

  get allFrames() {
    if (this.framesStorage) return this.framesStorage;
    this.framesStorage = Learner.frames(this.allMetas);
    return this.framesStorage;
  }

  /** Every chunk of every scene (chunk ids are shared across scenes). */
  get allMetas() {
    if (this.metasStorage) return this.metasStorage;
    const m = {};
    for (const sc of this.library.all) {
      for (const [k, v] of Object.entries(sc.metas)) if (!(k in m)) m[k] = v;
    }
    this.metasStorage = m;
    return m;
  }

  /** A learner who practised before tiers existed gets them from their cards, once. */
  ensurePacing() {
    const metas = this.allMetas;
    if (this.pacingReady) return;
    this.pacingReady = true;
    if ((Py.int(this.store.getSettings().pacing_v) ?? 0) >= 1) return;
    const cards = this.store.getAllCards();
    const introduced = this.store.getIntroduced();
    const cardCount = cards instanceof Map ? cards.size : Object.keys(cards).length;
    const stats = this.store.getChunkStats();
    const statCount = stats instanceof Map ? stats.size : Object.keys(stats).length;
    if (statCount === 0 && (cardCount > 0 || introduced.size > 0)) {
      const passed = {};
      const passes = this.store.itemPasses();
      for (const sc of this.library.all) {
        for (const [id, n] of Object.entries(passes)) {
          const it = sc.items[id];
          if (!it) continue;
          for (const cid of SRS.chunkIds(it)) passed[cid] = Math.max(passed[cid] ?? 0, n);
        }
      }
      this.store.saveChunkStats(Pacing.bootstrap(cards, introduced, passed, metas));
    }
    this.store.updateSettings({ pacing_v: 1 });
  }

  learner() {
    this.ensurePacing();
    const metas = this.allMetas;
    const L = new Learner(
      metas, this.allFrames, this.allDrillable, this.store.getAllCards(), this.store.getChunkStats(),
      this.store.getIntroduced(), this.clock());
    // One drill alone before a new phrase goes into full lines; two when the learner is finding
    // it hard (recent answers under ~90% right) or has asked for two
    L.soloNeed = Pacing.soloNeed(this.store.getSettings().solo_practice, this.store.recentAccuracy(Pacing.accuracyWindow));
    return L;
  }

  /** The learner has seen the intro card: the chunk becomes Active. */
  introduce(ids) {
    this.ensurePacing();
    this.store.markIntroduced(ids);
    const stats = this.store.getChunkStats();
    const metas = this.allMetas;
    const now = this.clock();
    const rows = [];
    for (const cid of ids) {
      const m = metas[cid];
      if (!m) continue;
      for (const trace of m.speakable ? ["p", "c"] : ["c"]) {
        const s = copyStat(cardAt(stats, cid, trace)) ?? new ChunkStat(cid, trace);
        if (s.tier === ChunkTier.untouched) {
          s.tier = ChunkTier.active;
          s.updatedAt = now;
          rows.push(s);
        }
      }
    }
    this.store.saveChunkStats(rows);
    this.store.clearEncountered(ids);
  }

  /** Record a correct use of each chunk (after its FSRS review, so promotion sees the new stability). */
  creditChunks(ids, trace, weight, sentence, conversation) {
    this.ensurePacing();
    const metas = this.allMetas;
    const real = ids.filter((cid) => metas[cid] != null);
    if (real.length === 0 || weight <= 0) return;
    const cards = this.store.getAllCards();
    const stats = this.store.getChunkStats();
    const now = this.clock();
    const rows = [];
    const seen = new Set();
    for (const cid of real) {
      if (seen.has(cid)) continue;
      seen.add(cid);
      const s = copyStat(cardAt(stats, cid, trace)) ?? new ChunkStat(cid, trace);
      Pacing.success(s, cardAt(cards, cid, trace), weight, sentence, conversation, now);
      rows.push(s);
    }
    this.store.saveChunkStats(rows);
  }

  drop(ids, trace) {
    this.ensurePacing();
    const stats = this.store.getChunkStats();
    const now = this.clock();
    const rows = [];
    const seen = new Set();
    for (const cid of ids) {
      if (seen.has(cid)) continue;
      seen.add(cid);
      const s = copyStat(cardAt(stats, cid, trace)) ?? new ChunkStat(cid, trace);
      Pacing.miss(s, now);
      rows.push(s);
    }
    this.store.saveChunkStats(rows);
  }

  /** Move the skill's budget after one graded activity; returns the new budget. */
  retune(trace, load, outcome, scene, item, task) {
    const settings = this.store.getSettings();
    const before = Pacing.budget(settings, trace);
    const after = Pacing.adjust(before, load, outcome, settings.challenge);
    if (after !== before) this.store.updateSettings({ [trace === "p" ? "budget_p" : "budget_c"]: after });
    this.store.logLoad(scene, item, task, load, before, String(outcome));
    return after;
  }

  /** Which of `chunkIds` can be heard in what the learner said. */
  saidChunks(sc, chunkIds, transcript, whole) {
    const text = LessonText.norm(transcript);
    if (text.length === 0) return new Set();
    if (text === LessonText.norm(whole)) return new Set(chunkIds);
    const out = new Set(sc.matchChunks(transcript, undefined, true).filter((cid) => chunkIds.includes(cid)));
    for (const cid of chunkIds) {
      if (out.has(cid) || sc.patterns[cid] != null) continue;
      const fixed = LessonText.norm(LessonText.splitSlots(sc.metas[cid]?.text ?? "").filter((_, i) => i % 2 === 0).join(" "));
      if (fixed.length > 0 && LessonText.fuzzyPhrasePresent(fixed, text)) out.add(cid);
    }
    return out;
  }

  /**
   * A confirmed miss: the chunks at fault drop a tier, the budget comes down, and the weakest
   * of them comes straight back on its own (the returned activity), if it can.
   */
  missed(sc, item, trace, transcript, task, loadWeight) {
    const chunkIds = SRS.chunkIds(item).filter((cid) => sc.chunks[cid] != null);
    if (chunkIds.length === 0) return null;
    const L = this.learner();
    const taskName = task ?? (trace === "p" ? "translate" : "listen");
    const load = L.load(chunkIds, trace, Pacing.factor(taskName));
    let blamed = [];
    if (trace === "p") {
      const said = this.saidChunks(sc, chunkIds, transcript, LessonScene.target(item));
      blamed = chunkIds.filter((cid) => !said.has(cid));
    }
    if (blamed.length === 0) {
      const lowest = lowestTier(chunkIds.map((cid) => L.tier(cid, trace)));
      // Nothing points at one chunk: the least practised ones are the likeliest culprits
      if (lowest !== null) blamed = chunkIds.filter((cid) => rank(L.tier(cid, trace)) === rank(lowest));
    }
    const settling = chunkIds.some((cid) => L.fresh(cid, trace));
    this.store.applyReview(blamed, trace, SRS.again, loadWeight);
    this.drop(blamed, trace);
    const budget = settling
      ? Pacing.budget(this.store.getSettings(), trace)
      : this.retune(trace, load, "missed", sc.key, SRS.id(item), taskName);
    const plain = L.load(chunkIds, trace, trace === "p" ? Pacing.translate : Pacing.listen);
    return Pacing.repair(sc, this.learner(), blamed, trace, budget, SRS.id(item), plain);
  }

  /**
   * A confirmed comprehension miss on a coupled item: the phrases the learner had to follow
   * (a fact check's mismatch pair, else the character's line) take the miss on "c", the
   * listening budget comes down, and a hear check of one of them comes straight back.
   */
  missedComprehension(sc, item, task, loadWeight) {
    const L = this.learner();
    const mismatch = Py.strings(Py.dict(item.stimulus_check)?.mismatch_chunks ?? item.mismatch_chunks);
    const cue = Py.strings(item.cue_chunks).filter((cid) => sc.chunks[cid] != null);
    const pool = (mismatch.length === 0 ? cue : mismatch).filter((cid) => sc.chunks[cid] != null);
    const blamed = pool.filter((cid) => L.known(cid, "c"));
    if (blamed.length === 0 && cue.length === 0) return null;
    const load = L.load(cue, "c", Pacing.listen);
    const settling = cue.some((cid) => L.fresh(cid, "c"));
    this.store.applyReview(blamed, "c", SRS.again, loadWeight);
    this.drop(blamed, "c");
    const budget = settling
      ? Pacing.budget(this.store.getSettings(), "c")
      : this.retune("c", load, "missed", sc.key, SRS.id(item), "listen");
    return Pacing.comprehensionRepair(sc, this.learner(), blamed, budget, SRS.id(item), load + 0.02);
  }

  /** The learner needed help with a line: the least practised known chunks in it drop a tier. */
  dropWeakest(ids, trace) {
    const L = this.learner();
    const known = ids.filter((cid) => L.metas[cid] != null && L.known(cid, trace));
    const lowest = lowestTier(known.map((cid) => L.tier(cid, trace)));
    if (lowest === null) return;
    this.drop(known.filter((cid) => rank(L.tier(cid, trace)) === rank(lowest)), trace);
  }

  /**
   * Chunks in the character's line the learner has never been introduced to: they are queued for
   * an intro card, and returned so the app can show what they mean.
   */
  noteNew(sc, npc, queue = true) {
    const line0 = Py.dict(npc);
    if (!line0) return npc;
    const line = { ...line0 };
    const L = this.learner();
    const fresh = Py.strings(line.chunk_ids).filter((cid) => sc.metas[cid] != null && !L.known(cid, "c"));
    // Only short phrases go to practice, and no more than two from one line: a whole sentence
    // met once is too much to learn as a chunk. The rest are explained and left to the lesson.
    if (queue) {
      this.store.addEncountered(fresh.filter((cid) => (sc.metas[cid] ? Pacing.learnableWhenMet(sc.metas[cid]) : false)).slice(0, 2));
    }
    line.new_chunks = fresh.map((cid) => {
      const m = sc.metas[cid];
      if (!m || m.slots.length > 0) return null;
      return { id: cid, text_es: m.text, english: m.english };
    }).filter((x) => x !== null);
    return line;
  }

  // MARK: roleplay (Stage B)

  conversation(sid) {
    return this.conversations[sid] ?? null;
  }

  setConversation(sid, c) {
    if (c != null && this.conversations[sid] === undefined && Object.keys(this.conversations).length > 200) this.conversations = {};
    if (c == null) delete this.conversations[sid];
    else this.conversations[sid] = c;
  }

  async cloudPost(path, body) {
    try {
      return await this.cloud.post(path, body);
    } catch (e) {
      if (e instanceof CancellationError) throw new CancellationError();
      if (LocalAPI.httpStatus(e) === 410) throw new LocalAPIError(410, LocalAPI.expiredMessage);
      throw new LocalAPIError(502, errorText(e));
    }
  }

  /** Best effort: the HTTP status a cloud error carries. */
  static httpStatus(error) {
    if (error == null || typeof error !== "object") return null;
    if (Number.isInteger(error.httpStatus)) return error.httpStatus;
    const names = new Set(["status", "statuscode", "httpstatus", "code", "httpcode"]);
    for (const k of Object.keys(error)) {
      if (names.has(k.toLowerCase()) && Number.isInteger(error[k])) return error[k];
    }
    if (error instanceof LocalAPIError) return error.status;
    return null;
  }

  async roleplayStart(body) {
    const sc = this.scene(LocalAPI.require(body, "scene"));
    const mode = LocalAPI.get(body, "mode", "full");
    const cards = this.store.getAllCards();
    const now = this.clock();
    const comp = {};
    for (const cid of Object.keys(sc.chunks)) comp[cid] = SRS.masteryScore(cardAt(cards, cid, "c"), now);
    const settings = this.store.getSettings();
    const L = this.learner();
    const budgetP = Pacing.budget(settings, "p"), budgetC = Pacing.budget(settings, "c");
    const fit = Pacing.conversationFit(sc, "full", L, budgetP, budgetC);
    // A mission card: the one sent (filled in from the scene's copy), or the one named by "mission_id"
    let mission = null;
    const sentMission = Py.dict(LocalAPI.get(body, "mission"));
    if (sentMission) {
      mission = { ...(sc.mission(asStr(sentMission.id)) ?? {}), ...sentMission };
    } else if (isStr(LocalAPI.get(body, "mission_id"))) {
      mission = sc.mission(LocalAPI.get(body, "mission_id")) ?? null;
    }
    // A micro-exchange (Rung 3): the one sent (filled in from the scene's copy), or the one named
    let mx = null;
    const sentMx = Py.dict(LocalAPI.get(body, "micro_exchange"));
    if (sentMx) {
      mx = { ...(sc.microExchange(asStr(sentMx.id)) ?? {}), ...sentMx };
    } else if (isStr(LocalAPI.get(body, "micro_exchange_id"))) {
      mx = sc.microExchange(LocalAPI.get(body, "micro_exchange_id")) ?? null;
    }
    const req = {
      scene: sc.key, mode: mode ?? null, comp_mastery: comp,
      pacing: Pacing.conversationPacing(sc, L, budgetP, budgetC, fit.complication),
    };
    if (mission) req.mission = mission;
    if (mx) {
      req.micro_exchange = mx;
      if (mx.id !== undefined) req.micro_exchange_id = mx.id;
    }
    // Where the conversation starts: the micro-exchange's, with anything sent on top
    const blackboard = { ...(Py.dict(mx?.initial_blackboard) ?? {}) };
    const sentBoard = Py.dict(LocalAPI.get(body, "initial_blackboard"));
    if (sentBoard) Object.assign(blackboard, sentBoard);
    if (Object.keys(blackboard).length > 0) req.initial_blackboard = blackboard;
    const res = { ...(await this.cloudPost("/v1/roleplay/start", req)) };
    const steering = Py.dict(res.steering) ?? null;
    delete res.steering;
    delete res.credit;
    res.npc = this.noteNew(sc, res.npc) ?? null;
    if (mission && !has(res, "mission")) res.mission = mission;
    if (mx && !has(res, "micro_exchange")) res.micro_exchange = mx;
    if (isStr(res.session)) {
      this.setConversation(res.session, {
        scene: sc.key, mode: asStr(res.mode) ?? asStr(mode) ?? "full", steering,
        suggestions: Py.array(res.suggestions), goalChecks: Py.array(res.goal_checks), routed: 0,
        /** The character's last beat (for what the rest of the conversation needs). */
        beat: LocalAPI.beat(res.npc),
        /** Chunks queued for practice because the learner needed help with them. */
        stuck: [],
        /** The mission card being played, if any. */
        missionId: asStr(mission?.id),
        /** The micro-exchange being played, if any. */
        microExchangeId: asStr(mx?.id),
      });
    }
    return res;
  }

  /**
   * What finishing a stage also completes: a mission is remembered as the last one played (so
   * the next open roleplay is a different one) and completes the lesson it is the capstone of;
   * a scripted roleplay completes its lesson once every one of the lesson's scripts is done.
   */
  stageCompleted(sceneKey, stage) {
    const sc = this.library.scenes[sceneKey];
    if (!sc) return;
    if (stage.startsWith("mission:")) {
      const mid = stage.slice("mission:".length);
      this.store.updateSettings({ last_mission_id: mid });
      const l = sc.lessonCompletedByMission(mid);
      if (l) this.store.markStageDone(sceneKey, `lesson:${l.id}`);
    } else if (stage.startsWith("rail:")) {
      const rid = stage.slice("rail:".length);
      const l = sc.lessonCompletedByRail(rid);
      if (!l) return;
      const done = this.store.getStageCompletions();
      const rails = l.railOrder.filter((r) => sc.miniRoleplays[r] != null);
      if (rails.every((r) => done[`${sceneKey}:rail:${r}`] ?? false)) this.store.markStageDone(sceneKey, `lesson:${l.id}`);
    }
  }

  async roleplayStep(body) {
    const sidAny = LocalAPI.require(body, "session");
    const sid = LocalAPI.text(sidAny);
    const transcript = asStr(LocalAPI.get(body, "transcript", ""));
    const onsetMs = Py.number(LocalAPI.get(body, "onset_ms")) ?? null;
    const rungAny = LocalAPI.get(body, "rung", 0);
    const rung = Py.int(rungAny) ?? (isStr(rungAny) ? Py.parseInt(rungAny) : null) ?? null;
    if (rung === null) {
      throw new LocalAPIError(502, "int() argument must be a string, a bytes-like object or a real number, not 'NoneType'");
    }
    const quiet = Py.truthy(LocalAPI.get(body, "quiet", false));
    const known = this.conversation(sid);

    if (LessonText.norm(transcript).length === 0 && known) {
      return {
        status: "NO_SPEECH",
        npc: LocalAPI.fallbackNPC,
        fallback: true,
        finished: false,
        suggestions: known.suggestions,
        goal_checks: known.goalChecks,
        learner_chunks: [],
        micro_drills_added: [],
        debug: {},
      };
    }

    let res;
    try {
      res = await this.cloudPost("/v1/roleplay/step", { session: sid, transcript: transcript ?? "", rung });
    } catch (e) {
      if (e instanceof LocalAPIError && e.status === 410) this.setConversation(sid, null);
      throw e;
    }
    const status = asStr(res.status);
    const out = { ...res };
    delete out.steering;
    delete out.credit;
    if (status === "NO_SPEECH") return out;

    const credit = Py.dict(res.credit) ?? {};
    const routed = "routed" in credit ? Py.truthy(credit.routed) : status === "ROUTED";
    const picked = "picked" in credit ? credit.picked : Py.dict(res.debug)?.picked;
    const sceneKey = asStr(credit.scene) ?? known?.scene ?? "";
    const sc = this.library.scenes[sceneKey] ?? null;
    const mode = known?.mode ?? asStr(credit.mode) ?? "full";
    const finished = Py.truthy("finished" in credit ? credit.finished : res.finished);
    const prevChunks = Py.strings(credit.prev_npc_chunks);
    const prevCodes = Py.strings(credit.prev_npc_codes);
    const tipChunks = "prev_tip_chunks" in credit
      ? Py.strings(credit.prev_tip_chunks)
      : Py.strings(Py.dict(known?.suggestions[0])?.chunk_ids);

    // FSRS-6 credit + stuck-ladder micro-drill logging (roleplay_step)
    const loadW = SRS.roleplayLoadWeight * (quiet ? 0.5 : 1.0);
    let learnerChunks = [];
    if (routed) {
      learnerChunks = "learner_chunks" in credit ? Py.strings(credit.learner_chunks) : (sc?.matchChunks(transcript, undefined, true) ?? []);
    }
    const microAdded = [];
    const item = `rp:${picked === null || picked === undefined ? "None" : LocalAPI.text(picked)}`;
    if (routed) {
      const prodRating = rung >= 3 ? SRS.hard : ((onsetMs === null || onsetMs <= SRS.roleplayOnsetThresholdMs) ? SRS.good : SRS.hard);
      if (learnerChunks.length > 0) {
        const codes = "learner_codes" in credit ? Py.strings(credit.learner_codes) : (sc?.codesFor(learnerChunks) ?? []);
        this.store.applyReview(learnerChunks, "p", prodRating, loadW, onsetMs);
        this.store.applyReview(codes, "p", prodRating, loadW, onsetMs);
        this.store.clearMicroDrills(sceneKey, learnerChunks);
        // Shown the answer (rung 3+) is not the learner's own success
        this.creditChunks(learnerChunks, "p", rung === 0 ? 1.0 : (rung < 3 ? 0.5 : 0.0), learnerChunks.length >= 2, true);
      }
      // Implicit comprehension credit when the learner answers appropriately unaided: only for
      // phrases they have been introduced to. One they have never met stays untouched (it may
      // have been carried by the rest of the line) and gets its intro card next.
      if (rung === 0) {
        const L = this.learner();
        const heard = prevChunks.filter((cid) => L.metas[cid] == null || L.known(cid, "c"));
        this.store.applyReview(heard, "c", SRS.good, loadW);
        this.store.applyReview(prevCodes, "c", SRS.good, loadW);
        this.creditChunks(heard, "c", 1.0, heard.length >= 2, true);
      }
      this.store.logAttempt(sceneKey, item, "roleplay", "green", onsetMs);
    } else {
      this.store.logAttempt(sceneKey, item, "roleplay", "red", onsetMs);
    }

    // Stuck-state ladder rung >= 2 schedules post-scene micro-drills: the phrases of the line
    // the learner already knows, and of the ones they have never met only those short enough
    // to learn as a chunk (not the whole sentence)
    if (rung >= 2 && prevChunks.length > 0) {
      const L = this.learner();
      const practise = prevChunks.filter((cid) => {
        const m = L.metas[cid];
        if (!m) return true;
        return L.known(cid, "c") || Pacing.learnableWhenMet(m);
      });
      this.store.enqueueMicroDrills(sceneKey, practise, rung);
      microAdded.push(...practise);
      this.dropWeakest(prevChunks, "c");
    }
    if (rung >= 4 && tipChunks.length > 0) {
      this.store.enqueueMicroDrills(sceneKey, tipChunks, rung);
      microAdded.push(...tipChunks.filter((cid) => !microAdded.includes(cid)));
      this.dropWeakest(tipChunks, "p");
    }

    const routedSoFar = (known?.routed ?? 0) + (routed ? 1 : 0);
    let testoutUnlocked = 0;
    if (finished) {
      this.store.markStageDone(sceneKey, ["mini", "testout"].includes(mode) ? "mini" : "full");
      if (known?.missionId != null) {
        this.store.markStageDone(sceneKey, `mission:${known.missionId}`);
        this.stageCompleted(sceneKey, `mission:${known.missionId}`);
      }
      if (known?.microExchangeId != null) this.store.markStageDone(sceneKey, `mx:${known.microExchangeId}`);
      const cleared = known ? routedSoFar >= 2 : Py.strings(credit.testout_chunks).length > 0;
      if (mode === "testout" && cleared) {
        let t1 = [];
        if (sc) {
          for (const it of sc.curriculumItems) {
            if (!(SRS.kind(it) === "prod" && SRS.tierOrNil(it) === 1)) continue;
            for (const cid of SRS.chunkIds(it)) if (!t1.includes(cid)) t1.push(cid);
          }
        } else {
          t1 = Py.strings(credit.testout_chunks);
        }
        const codes = sc ? sc.codesFor(t1) : Py.strings(credit.testout_codes);
        // Testing out is the introduction
        this.introduce(t1);
        this.store.applyReview(t1, "p", SRS.good, 1.0);
        this.store.applyReview(codes, "p", SRS.good, 1.0);
        this.store.markStageDone(sceneKey, "tier1");
        testoutUnlocked = t1.length;
      }
    }

    const suggestions = finished ? [] : Py.array(res.suggestions);
    if (known) {
      const c = { ...known, stuck: [...known.stuck] };
      const s = Py.dict(res.steering);
      if (s) c.steering = s;
      c.suggestions = suggestions;
      c.goalChecks = Py.array(res.goal_checks);
      c.routed = routedSoFar;
      c.beat = LocalAPI.beat(res.npc) ?? c.beat;
      c.stuck.push(...microAdded.filter((cid) => !c.stuck.includes(cid)));
      this.setConversation(sid, c);
    }

    return {
      status: res.status ?? null,
      // A closing line is only heard: nothing in it is queued for practice
      npc: (sc ? this.noteNew(sc, res.npc, !finished) : res.npc) ?? null,
      fallback: orDefault(res.fallback, false),
      finished,
      suggestions,
      goal_checks: orDefault(res.goal_checks, []),
      learner_chunks: learnerChunks,
      micro_drills_added: microAdded,
      testout_unlocked: testoutUnlocked,
      debug: orDefault(res.debug, {}),
    };
  }

  /** The beat a character's line was said for; null for the "say that again?" fallback. */
  static beat(npc) {
    const b = Py.dict(npc)?.beat_id;
    if (!isStr(b) || b.length === 0 || b === "fallback") return null;
    return b;
  }

  /**
   * The learner gave up on a conversation to practise first. Nothing counts against them (no
   * tier drops, no budget change, the stage stays open, so the conversation is offered again as
   * before). What it needed is queued instead: the answer wanted right now, the phrases they got
   * stuck on, and the cheapest answer (and any new phrase in the line to follow) at each turn
   * still ahead. A phrase they have never met is queued for its intro card, in the order the
   * conversation needs it; one they know but not yet well comes back as a drill
   * ("Conversation repair") until they get it right.
   * in:  {"session"?, "scene", "mode"?, "stuck"?: [chunk_id]}
   * out: {"ok", "scene", "mode", "practise": [{"id","text_es","english","new"}]}
   */
  roleplayAbandon(body) {
    const sAny = LocalAPI.get(body, "session");
    const sText = sAny === null ? null : LocalAPI.text(sAny);
    const sid = sText !== null && sText.length > 0 ? sText : null;
    const known = sid !== null ? this.conversation(sid) : null;
    if (sid !== null) this.setConversation(sid, null);
    const sc = this.scene(known?.scene ?? asStr(LocalAPI.get(body, "scene")));
    const mode = known?.mode ?? asStr(LocalAPI.get(body, "mode")) ?? "mini";
    const L = this.learner();
    const real = (cid) => (sc.metas[cid] ? !sc.metas[cid].startsFamiliar : false);

    const say = []; // to say, in the order the conversation needs them
    // New phrases to follow, starting with any in a line they needed help with
    let hear = (known?.stuck ?? []).filter((cid) => real(cid) && sc.metas[cid]?.speakable !== true && !L.known(cid, "c"));
    const addSay = (ids, below) => {
      for (const cid of ids) {
        if (real(cid) && sc.metas[cid]?.speakable === true && !say.includes(cid) && rank(L.tier(cid, "p")) < rank(below)) {
          say.push(cid);
        }
      }
    };
    const stuck = [...(known?.stuck ?? []), ...Py.strings(LocalAPI.get(body, "stuck"))];
    addSay(stuck, ChunkTier.automatic);
    // The answer wanted at the turn they gave up on
    addSay(Py.strings(Py.dict(known?.suggestions?.[0])?.chunk_ids), ChunkTier.automatic);
    for (const turn of Pacing.conversationTurns(sc, mode, L, known?.beat ?? null)) {
      if (say.length >= 8) break;
      addSay(turn.say ?? [], ChunkTier.solid);
      for (const cid of turn.hear ?? []) {
        if (real(cid) && !L.known(cid, "c") && !hear.includes(cid)) hear.push(cid);
      }
    }
    hear = hear.filter((cid) => !say.includes(cid));
    const fresh = [...say, ...hear].filter((cid) => !L.known(cid, sc.metas[cid]?.primaryTrace ?? "c"));
    // Most recently met comes first in the intro queue, so the first one needed goes in last.
    // A whole sentence is too much to learn as one new chunk: it is explained, not queued.
    this.store.addEncountered(fresh.filter((cid) => (sc.metas[cid] ? Pacing.learnableWhenMet(sc.metas[cid]) : false)).reverse());
    this.store.enqueueMicroDrills(sc.key, say, 1);
    this.store.logAttempt(sc.key, "rp:abandon", "roleplay", "red");

    const stuckSet = new Set(stuck);
    const order = [...say.filter((cid) => stuckSet.has(cid)), ...say.filter((cid) => !stuckSet.has(cid)), ...hear];
    return {
      ok: true, scene: sc.key, mode,
      practise: order.map((cid) => {
        const m = sc.metas[cid];
        if (!m) return null;
        return { id: cid, text_es: m.text, english: m.english, new: fresh.includes(cid) };
      }).filter((x) => x !== null),
    };
  }

  static get fallbackNPC() {
    const npc = LocalAPI.fallbackLine;
    npc.beat_id = "fallback";
    npc.chunk_ids = [];
    npc.meaning_codes = [];
    return npc;
  }
}

/** Chunk stats are values: change a copy, then save it. */
function copyStat(s) {
  if (!s) return null;
  const c = Object.create(Object.getPrototypeOf(s));
  return Object.assign(c, s);
}
