// A stand-in engine for the shell harness (tests/shell.html): the fields and methods the views read,
// with payloads shaped like the real /api/scenes, /api/status and /api/lesson answers.
import { reactive } from "../../js/reactive.js";

export class LessonInfo {
  static observable = true;
  constructor(j) {
    this.id = j.id ?? "";
    this.number = j.number ?? 0;
    this.title = j.title ?? "";
    this.summary = j.summary ?? "";
    this.status = j.status ?? "locked";
    this.chunksKnown = j.chunks_known ?? 0;
    this.chunksSettled = j.chunks_settled ?? 0;
    this.chunksTotal = j.chunks_total ?? 0;
    this.comprehensionDone = j.comprehension_done ?? false;
    this.capstoneDone = j.capstone_done ?? false;
  }
  get isCompleted() { return this.status === "completed"; }
  get isCurrent() { return this.status === "current"; }
  static openIDs(lessons) {
    const ids = new Set(lessons.filter((l) => l.status !== "locked").map((l) => l.id));
    const frontier = lessons.find((l) => !l.isCompleted);
    if (frontier) ids.add(frontier.id);
    return ids;
  }
}

export class ActiveLesson {
  static observable = true;
  constructor(j) {
    this.id = j.id;
    this.number = j.number ?? 0;
    this.title = j.title ?? "";
    this.summary = j.summary ?? "";
    this.totalLessons = j.total_lessons ?? 0;
    this.chunksSettled = j.chunks_settled ?? 0;
    this.chunksTotal = j.chunks_total ?? 0;
    this.allDone = j.all_done ?? false;
  }
}

export const Cast = {
  character(scene) {
    switch (scene) {
      case "cafe": return { key: "marta", name: "Marta" };
      case "restaurant": return { key: "carmen", name: "Carmen" };
      default: return { key: "julio", name: "Julio" };
    }
  },
  sceneName(key, fallback) {
    return { cafe: "Café", restaurant: "Restaurant", market: "Market", hotel: "Hotel", directions: "Directions" }[key]
      ?? fallback.split(" ").slice(0, 2).join(" ");
  },
};

export class SceneInfo {
  static observable = true;
  constructor(o) { Object.assign(this, o); }
  get id() { return this.key; }
  get name() { return Cast.sceneName(this.key, this.title); }
}

const cafeLessons = [
  { id: "cafe:l1", number: 1, title: "Greeting & Ordering a Drink", summary: "Greet the barista, order a coffee or tea politely, and say goodbye.", status: "completed", chunks_known: 6, chunks_settled: 6, chunks_total: 6, comprehension_done: true, capstone_done: true },
  { id: "cafe:l2", number: 2, title: "Customizing Size & Milk", summary: "Ask what they have, then choose the size and the milk for your drink.", status: "current", chunks_known: 4, chunks_settled: 3, chunks_total: 7 },
  { id: "cafe:l3", number: 3, title: "Pastries & Saying \"Nothing Else\"", summary: "", status: "locked", chunks_known: 1, chunks_settled: 0, chunks_total: 6 },
  { id: "cafe:l4", number: 4, title: "For Here, To Go & Paying", summary: "", status: "locked", chunks_known: 0, chunks_settled: 0, chunks_total: 8 },
  { id: "cafe:l5", number: 5, title: "Surprises, Side Questions & Full Café", summary: "", status: "locked", chunks_known: 0, chunks_settled: 0, chunks_total: 9 },
];

function scenesPayload() {
  return [
    {
      key: "cafe", title: "Ordering at a Neighborhood Café Counter", items_passed: 14, items_total: 52,
      practised_chunks: 11, total_chunks: 36, due_count: 4,
      goals: ["Order a drink (optionally with a modifier like milk type or size) and optionally a snack/pastry.",
        "Understand and answer barista follow-up questions (dine-in vs. takeaway, milk options, anything else, out-of-stock pivot).",
        "Ask the price if needed, choose a payment method, and wrap up politely."],
      lessons: cafeLessons,
      active_lesson: { id: "cafe:l2", number: 2, title: "Customizing Size & Milk", summary: "", total_lessons: 5, chunks_settled: 3, chunks_total: 7, all_done: false },
    },
    {
      key: "restaurant", title: "Arriving & Ordering at a Neighborhood Restaurant", items_passed: 0, items_total: 40,
      practised_chunks: 0, total_chunks: 31, due_count: 0,
      goals: ["Arrive at the restaurant and either request a table (e.g., for two) or mention an existing reservation.",
        "Order drinks, ask a simple question about the menu or recommendations, and order a main dish.",
        "Respond to natural waiter follow-ups (anything else, side/drink choice, or a dish being unavailable).",
        "Ask for the bill, choose a payment method (card/cash), and wrap up politely."],
      lessons: [], active_lesson: null,
    },
  ].map((s) => new SceneInfo({
    key: s.key, title: s.title, passed: s.items_passed, total: s.items_total,
    knownPhrases: s.practised_chunks, totalPhrases: s.total_chunks, due: s.due_count, goals: s.goals,
    lessons: s.lessons.map((l) => new LessonInfo(l)), activeLesson: s.active_lesson ? new ActiveLesson(s.active_lesson) : null,
  }));
}

const kinds = [
  ["intro", "New phrase", "See, hear, say"], ["intro_listen", "New phrase · to recognise", "See and hear"],
  ["translate", "Recall", "Say it in Spanish"], ["listen", "Listen", "Say what it means"], ["reply", "Reply", "Answer in Spanish"],
  ["hear_check", "Listening clip", "One clip · several questions in English"], ["assemble", "Assemble", "Rung 1 · say your plan"],
  ["pivot", "Pivot", "Rung 1 · two beats, one detail flips"], ["state_reply", "State reply", "Rung 2 · answer from your plan"],
  ["comprehension", "Listening conversation", "Two characters talk"], ["mini_roleplay", "Mini role-play", "Scripted · lesson capstone"],
  ["micro_exchange", "Micro-exchange", "Rung 3 · 2–3 turns · needs cloud"],
].map(([key, label, note]) => ({ key, label, note }));

const settings = {
  scene: "cafe", challenge: "steady", pace: "steady", solo_practice: "auto", listening: "adaptive", explainer_new: "before",
  asr_engine: "cohere", asr_margin: 6.0, asr_lang_lock: true, session_replay: true, budget_p: 4.6, budget_c: 6.2,
};

const lesson = {
  title: "Ordering at a Neighborhood Café Counter",
  due_total: 4,
  slots: { drink: ["un café con leche", "un té"], size: ["grande"] },
  chunks: {
    c1: { text_es: "Hola, buenos días.", track: "prod_and_comp", tier: "core", fsrs_p: { score: 92, due: false, reps: 5 }, fsrs_c: { score: 88, reps: 3 } },
    c2: { text_es: "Quería {drink}, por favor.", track: "prod_and_comp", tier: "core", fsrs_p: { score: 74, due: true, reps: 4 }, fsrs_c: { score: 70, reps: 2 } },
    c3: { text_es: "¿Para aquí o para llevar?", track: "prod_and_comp", tier: "", fsrs_p: { score: 41, due: true, reps: 2 }, fsrs_c: { score: 55, reps: 2 } },
    c4: { text_es: "Con leche de avena.", track: "prod_and_comp", tier: "stretch", fsrs_p: { score: 28, reps: 1 }, fsrs_c: { score: 0, reps: 0 } },
    c5: { text_es: "Nada más, gracias.", track: "comp_only", fsrs_p: { score: 90, reps: 3 } },
    c6: { text_es: "Un {size} con {drink}.", track: "prod_and_comp", tier: "core", fsrs_p: { score: 0, reps: 0 }, fsrs_c: { score: 0, reps: 0 } },
  },
};

export class Engine {
  static observable = true;
  constructor() {
    this.connecting = true;
    this.connectionError = null;
    this.status = null;
    this.settings = null;
    this.scenes = [];
    this.lesson = null;
    this.sceneKey = "cafe";
    this.screen = "home";
    this.entered = false;
    this.replayOpen = false;
    this.selectedLessonId = null;
    this.lessons = [];
    this.activeLesson = null;
    this.card = { kind: "loading" };
    this.number = 0;
    this.queue = [];
    this.stageVisible = false;
    this.caption = "";
    this.speakerName = null;
    this.previewing = false;
    this.testKinds = [];
    this.testScene = "";
    this.backFromTest = false;
    this.mic = "hidden";
    this.liveText = "";
    this.liveSettled = false;
    this.canReplay = false;
    this.hintLevel = 0;
    this.calls = [];
    this.recorder = { level: 0, release() {} };
  }
  get cast() { return Cast.character(this.sceneKey); }
  get sceneName() { return Cast.sceneName(this.sceneKey, this.lesson?.title ?? ""); }
  get feedTitle() { return this.previewing ? "Test lesson" : this.sceneName + (this.lessonBadge === "" ? "" : " · " + this.lessonBadge); }
  get dueCount() { return this.lesson?.due_total ?? 0; }
  get showsDock() { return ["intro", "drill", "role", "miniRoleplay"].includes(this.card.kind); }
  get lessonBadge() {
    const a = this.activeLesson;
    if (this.lessons.length === 0 || !a) return "";
    return a.allDone ? "Review" : `Lesson ${a.number}/${a.totalLessons}`;
  }
  get currentHints() { return this.card.kind === "drill" ? this.card.value.hints : []; }

  log(name, ...args) { this.calls.push([name, ...args]); console.log("engine." + name, ...args); }

  async boot() {
    this.log("boot");
    this.connecting = true;
    this.connectionError = null;
    await new Promise((r) => setTimeout(r, 50));
    this.load();
    this.connecting = false;
    this.screen = "home";
  }
  load() {
    this.status = {
      reviews_today: 3, settings,
      asr: { key: "cohere", label: "Cohere Transcribe 2 Nano", status: "ready", available: [
        { key: "cohere", label: "Cohere Transcribe 2 Nano", installed: true },
        { key: "whisper", label: "Whisper Base", installed: false }] },
    };
    this.settings = settings;
    this.scenes = scenesPayload();
    this.lesson = lesson;
    this.testKinds = kinds;
    this.testScene = "cafe";
  }
  enter(key, lessonId) {
    this.log("enter", key, lessonId);
    const info = this.scenes.find((s) => s.key === key);
    this.lessons = info?.lessons ?? [];
    this.activeLesson = info?.activeLesson ?? null;
    this.sceneKey = key;
    this.screen = "feed";
    this.entered = true;
  }
  show(target) {
    this.log("show", target);
    if (target === this.screen) return;
    this.screen = target;
  }
  done() { this.show(this.entered ? "feed" : "home"); }
  selectLesson(id) { this.log("selectLesson", id); this.enter(this.sceneKey, id); }
  openReplay() { this.log("openReplay"); this.replayOpen = true; }
  startTest(types) { this.log("startTest", types); }
  startConversation() { this.log("startConversation"); }
  async saveSettings(patch) {
    this.log("saveSettings", patch);
    await new Promise((r) => setTimeout(r, 300));
    Object.assign(this.settings, patch);
  }
  async resetProgress() { this.log("resetProgress"); }
  micTapped() { this.log("micTapped"); }
  choose(i) { this.log("choose", i); }
  resetTapped() { this.log("resetTapped"); }
  replayTapped() { this.log("replayTapped"); }
  hintTapped() { this.log("hintTapped"); }
  ladderTapped(i) { this.log("ladderTapped", i); }
  giveUpTapped() {}
  leaveTapped() {}
  skipTurnTapped() {}
  toggleTranscript() {}
  replayDialogueTapped() {}
  miniRoleplayHintTapped() {}
  lessonOpen(l, list) { return LessonInfo.openIDs(list).has(l.id); }
}

export const engine = reactive(new Engine());
