// A stand-in for js/Engine.js in the feed harness (tests/feed.html): the fields and getters the feed
// views read, the controls they call (recorded in `calls`), and the card model types.
import { reactive } from "../js/reactive.js";

export class StateTag {
  static observable = true;
  constructor(id, slot, label, icon, changed) { Object.assign(this, { id, slot, label, icon, changed }); }
}

export class StateCard {
  static observable = true;
  /** null for a missing card, or one with nothing in it (as the Swift init?). */
  static from(j, changed = []) {
    if (!j || typeof j !== "object") return null;
    const slots = new Set([...(j.changed_slots ?? []), ...changed]);
    const tags = (bucket) => (j[bucket] ?? []).flatMap((t, i) => {
      const label = t.label ?? "";
      if (!label) return [];
      const slot = t.slot ?? "";
      const icon = t.icon ? t.icon : null;
      return [new StateTag(`${bucket}:${slot}:${i}`, slot, label, icon, slot !== "" && slots.has(slot))];
    });
    const c = new StateCard();
    c.title = j.title ?? "";
    c.facts = tags("facts");
    c.stances = tags("stances");
    c.agenda = tags("agenda");
    c.changedSlots = slots;
    return c.isEmpty ? null : c;
  }
  get isEmpty() { return this.facts.length === 0 && this.stances.length === 0 && this.agenda.length === 0; }
}

export class IntroCard {
  static observable = true;
  constructor(o) { Object.assign(this, { phrase: "", english: "", note: "", status: "hearing", listenOnly: false }, o); }
}

export class DrillCard {
  static observable = true;
  constructor(o) {
    Object.assign(this, {
      type: "translate", prompt: "", header: null, stateCard: null, instruction: "", cueEs: null, cueEn: null,
      coupled: false, hintLead: "", understood: false, misheard: false, stamp: null, title: null, said: "",
      answer: null, gloss: null, hints: [], speaker: null, conditions: null,
    }, o);
  }
  get onStage() { return !["translate", "assemble", "pivot"].includes(this.type); }
}

export class Goal { static observable = true; constructor(id, label, done) { Object.assign(this, { id, label, done }); } }
let hintIds = 0;
export class HintLine { static observable = true; constructor(kind, text) { this.id = `h${++hintIds}`; this.kind = kind; this.text = text; } }

export class RoleCard {
  static observable = true;
  constructor(o) { Object.assign(this, { goals: [], hint: [], rung: 0, missionTitle: "", missionBrief: "", missionKind: "Mission", stateCard: null }, o); }
}

export class OfferCard {
  static observable = true;
  constructor(o) { Object.assign(this, { kindLabel: "", title: "", brief: "", goals: [], primaryLabel: "Start", secondaryLabel: "Not now", stateCard: null }, o); }
}

export class MiniRoleplayCard {
  static observable = true;
  constructor(o) {
    Object.assign(this, {
      title: "", turnIndex: 0, turnTotal: 0, goals: [], npcEs: "", npcEn: "", showNpcText: false, promptEn: "",
      hintEn: "", hints: [], stamp: null, said: "", answer: null, note: null, attempt: 0, closing: null, closingEn: null,
    }, o);
  }
}

export class DialogueLine {
  static observable = true;
  constructor(id, speaker, role, textEs, englishGloss) { Object.assign(this, { id, speaker, role, textEs, englishGloss }); }
  get isNPC() { return this.role === "npc"; }
}

export class ComprehensionCard {
  static observable = true;
  constructor(o) {
    Object.assign(this, {
      phase: "listening", title: "", setting: "", lines: [], conditions: null, activeLineIndex: null, showTranscript: false,
      playbackDone: false, questionIndex: 0, questionTotal: 0, questionPrompt: "", evidenceLine: null, hints: [], stamp: null,
      said: "", answer: null, evidenceGloss: null, note: null, correct: 0,
    }, o);
  }
  get evidence() { return this.evidenceLine != null && this.evidenceLine >= 0 && this.evidenceLine < this.lines.length ? this.lines[this.evidenceLine] : null; }
}

export class LessonDoneCard { static observable = true; constructor(o) { Object.assign(this, o); } }
export class NeededPhrase { static observable = true; constructor(id, es, en, isNew) { Object.assign(this, { id, es, en, isNew }); } }

export class LessonInfo {
  static observable = true;
  constructor(j) {
    this.id = j.id ?? ""; this.number = j.number ?? 0; this.title = j.title ?? ""; this.summary = j.summary ?? "";
    this.status = j.status ?? "locked";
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

export const calls = [];
if (typeof window !== "undefined") window.feedCalls = calls;

class FakeEngine {
  static observable = true;
  constructor() {
    this.sceneKey = "cafe";
    this.lesson = { title: "Café", due_total: 12 };
    this.screen = "feed";
    this.selectedLessonId = null;
    this.lessons = [];
    this.activeLesson = null;
    this.card = { kind: "loading" };
    this.number = 14;
    this.stageVisible = false;
    this.previewing = false;
    this.mic = "hidden";
    this.liveText = "";
    this.liveSettled = false;
    this.canReplay = false;
    this.hintLevel = 0;
    // Not observed, as in the app: the level is read by the mic ring on its own clock
    this.recorder = Object.freeze({ get level() { return fakeLevel(); } });
  }
  get cast() { return { cafe: { key: "marta", name: "Marta" }, restaurant: { key: "carmen", name: "Carmen" } }[this.sceneKey] ?? { key: "julio", name: "Julio" }; }
  get sceneName() { return { cafe: "Café", restaurant: "Restaurant", market: "Market", hotel: "Hotel" }[this.sceneKey] ?? (this.lesson.title ?? ""); }
  get lessonBadge() {
    const a = this.activeLesson;
    if (this.lessons.length === 0 || !a) return "";
    return a.allDone ? "Review" : `Lesson ${a.number}/${a.totalLessons}`;
  }
  get feedTitle() { return this.previewing ? "Test lesson" : this.sceneName + (this.lessonBadge === "" ? "" : " · " + this.lessonBadge); }
  get dueCount() { return this.lesson.due_total ?? 0; }
  get showsDock() {
    switch (this.card.kind) {
      case "intro": case "drill": case "role": case "miniRoleplay": return true;
      case "comprehension": return this.card.value.phase === "question";
      default: return false;
    }
  }
  get currentHints() {
    const c = this.card;
    switch (c.kind) {
      case "drill": return c.value.hints;
      case "miniRoleplay": return c.value.answer == null ? c.value.hints : [];
      case "comprehension": return c.value.phase === "question" && c.value.answer == null ? c.value.hints : [];
      default: return [];
    }
  }
  show(s) { calls.push(["show", s]); }
  enter(k) { calls.push(["enter", k]); }
  selectLesson(id) { calls.push(["selectLesson", id]); }
  hintTapped() {
    calls.push(["hintTapped"]);
    if (this.mic !== "listening" || this.hintLevel >= 2 || this.currentHints.length === 0) return;
    this.hintLevel += 1;
    if (this.card.kind === "miniRoleplay") this.card.value.showNpcText = true;
  }
  toggleTranscript() { calls.push(["toggleTranscript"]); if (this.card.kind === "comprehension") this.card.value.showTranscript = !this.card.value.showTranscript; }
  replayDialogueTapped() { calls.push(["replayDialogueTapped"]); }
  skipTurnTapped() { calls.push(["skipTurnTapped"]); }
  leaveTapped() { calls.push(["leaveTapped"]); }
  micTapped() { calls.push(["micTapped"]); }
  choose(n) { calls.push(["choose", n]); }
  resetTapped() { calls.push(["resetTapped"]); if (this.mic === "listening") { this.liveText = ""; this.liveSettled = false; } }
  replayTapped() { calls.push(["replayTapped"]); }
  ladderTapped(i) {
    calls.push(["ladderTapped", i]);
    if (this.card.kind !== "role" || i > this.card.value.rung || this.mic !== "listening") return;
    if (i === this.card.value.rung) this.card.value.rung = i + 1;
  }
  giveUpTapped() { calls.push(["giveUpTapped"]); }
}

let levelSource = () => 0;
function fakeLevel() { return levelSource(); }
/** The microphone level the mic ring reads (a function of time, for the harness). */
export function setLevelSource(f) { levelSource = f; }

export const engine = reactive(new FakeEngine());
export const Engine = FakeEngine;
