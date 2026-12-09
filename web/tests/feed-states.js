// The feed harness's states: each one sets the stand-in engine as the app would at that point, from
// the real café content (assets/content/cafe.json), so the text lengths are real.
import { engine } from "../js/Engine.js";
import {
  StateCard, IntroCard, DrillCard, Goal, HintLine, RoleCard, OfferCard, MiniRoleplayCard,
  DialogueLine, ComprehensionCard, LessonDoneCard, NeededPhrase, LessonInfo,
} from "./feed-engine.js";

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : s);
function initials(text) {
  let out = "";
  let inWord = false;
  for (const ch of text) {
    if (/[\p{L}\p{N}]/u.test(ch)) { out += inWord ? "_" : ch; inWord = true; } else { out += ch; inWord = false; }
  }
  return out;
}

export async function loadStates() {
  const content = await (await fetch("../assets/content/cafe.json")).json();
  const cur = content.curriculum;
  const chunk = (id) => content.abstraction.form_chunks.find((c) => c.chunk_id === id);
  const item = (id) => [...cur.items, ...cur.tap_items, ...cur.chunk_drills, ...cur.listen_pool].find((i) => i.id === id);
  const tap = (type, n = 0) => cur.tap_items.filter((t) => t.tap_type === type)[n];

  const lessons = cur.lessons.map((l, i) => new LessonInfo({ id: l.id, number: l.number, title: l.title, status: i === 0 ? "completed" : i === 1 ? "current" : "locked" }));
  const active = { id: cur.lessons[1].id, number: 2, title: cur.lessons[1].title, totalLessons: cur.lessons.length, allDone: false };

  // ─── intro
  const greet = chunk("F:hola_buenos_dias");
  const intro = (status, o = {}) => new IntroCard({ phrase: cap(greet.text_es), english: greet.english, note: greet.explainer_note, status, ...o });
  const listenChunk = chunk("F:que_le_puedo_servir") ?? chunk("F:que_te_pongo");

  // ─── recall (translate)
  const tr = item("cafe:t1:quisiera_coffee") ?? cur.items.find((i) => i.kind === "prod" && i.target_es.length > 30);
  const recall = (o = {}) => new DrillCard({ type: "translate", prompt: tr.prompt_en, hints: [initials(tr.target_es), tr.target_es], ...o });

  // ─── pivot
  const piv = tap("pivot");
  const pivot1 = (o = {}) => new DrillCard({
    type: "pivot", prompt: piv.prompt_en, header: "Say · 1 of 2", stateCard: StateCard.from(piv.state_card),
    instruction: piv.prompt_en, hints: [initials(piv.target_es), piv.target_es], ...o,
  });
  const s2 = piv.step2;
  const pivot2 = (o = {}) => new DrillCard({
    type: "pivot", prompt: s2.prompt_en, header: "Switch · 2 of 2", stateCard: StateCard.from(s2.state_card, s2.changed_slots ?? []),
    instruction: s2.prompt_en, hints: [initials(s2.target_es), s2.target_es], ...o,
  });

  // ─── with the character: listen (comp) and Rung 2 (state_reply)
  const comp = cur.listen_pool.find((l) => l.text_es.length > 25) ?? cur.listen_pool[0];
  const listen = (o = {}) => new DrillCard({
    type: "listen", prompt: "What did Marta say?", hints: [comp.text_es, comp.english_gloss], conditions: "Busy café · quicker", ...o,
  });
  const sr = tap("state_reply");
  const coupled = (o = {}) => new DrillCard({
    type: "state_reply", prompt: "", header: "Reply · in Spanish", stateCard: StateCard.from(sr.state_card), coupled: true,
    instruction: sr.instruction_en ?? "Marta says something. Answer from your plan.", hintLead: sr.hint_en ?? "",
    hints: [initials(sr.target_es), sr.target_es], conditions: "Sounds of the café", ...o,
  });
  const hear = tap("hear_check");

  // ─── offer
  const mission = cur.missions[0];
  const mx = cur.micro_exchanges[0];

  // ─── mini-roleplay
  const rail = cur.mini_roleplays[0];
  const t1 = rail.turns[0];
  const goals = (reached) => rail.goal_summary.map((g, i) => new Goal(String(i), g, i < reached));
  const mini = (o = {}) => new MiniRoleplayCard({
    title: rail.title, turnIndex: 0, turnTotal: rail.turns.length, goals: goals(0), npcEs: t1.npc_es, npcEn: t1.npc_en,
    promptEn: t1.prompt_en, hintEn: t1.hint_en ?? "", hints: [initials(t1.target_es), t1.target_es], ...o,
  });

  // ─── listening conversation
  const conv = cur.comprehension_conversations[0];
  const lines = conv.lines.map((l, i) => new DialogueLine(i, l.speaker, l.role, l.text_es, l.english_gloss));
  const q = conv.questions;
  const compCard = (o = {}) => new ComprehensionCard({ title: conv.title, setting: conv.setting, lines, conditions: "Sounds of the café", ...o });
  const qCard = (o = {}) => compCard({
    phase: "question", playbackDone: true, questionIndex: 0, questionTotal: q.length, questionPrompt: q[0].prompt_en,
    hints: [conv.lines[q[0].evidence_line].text_es, q[0].answer_en], ...o,
  });

  const base = {
    sceneKey: "cafe", lessons, activeLesson: active, selectedLessonId: null, previewing: false, number: 14,
    mic: "hidden", liveText: "", liveSettled: false, canReplay: false, hintLevel: 0, stageVisible: false,
  };
  const S = {};
  const def = (name, card, o = {}) => { S[name] = () => Object.assign(engine, base, { card }, o); };
  const L = (o = {}) => ({ mic: "listening", ...o });

  def("loading", { kind: "loading" });
  def("loading-plain", { kind: "loading" }, { lessons: [], activeLesson: null });
  def("preview", { kind: "loading" }, { previewing: true });
  def("failed", { kind: "failed", value: "The network connection was lost." });

  def("intro-hearing", { kind: "intro", value: intro("hearing") });
  def("intro-saying", { kind: "intro", value: intro("saying") }, L({ liveText: "hola buenos" }));
  def("intro-saying-empty", { kind: "intro", value: intro("saying") }, L());
  def("intro-right", { kind: "intro", value: intro("right") }, { liveText: "Hola, buenos días", liveSettled: true });
  def("intro-again", { kind: "intro", value: intro("again") }, { liveText: "hola bueno" });
  def("intro-listen", { kind: "intro", value: intro("hearing", { phrase: cap(listenChunk.text_es), english: listenChunk.english, note: listenChunk.explainer_note, listenOnly: true }) });

  def("recall", { kind: "drill", value: recall() }, L({ liveText: "quisiera un", canReplay: false }));
  def("recall-hint1", { kind: "drill", value: recall() }, L({ hintLevel: 1, liveText: "quisiera" }));
  def("recall-hint2", { kind: "drill", value: recall() }, L({ hintLevel: 2 }));
  def("recall-right", { kind: "drill", value: recall({ stamp: "right", said: tr.target_es.toLowerCase(), answer: tr.target_es }) },
    { liveText: tr.target_es, liveSettled: true });
  def("recall-almost", { kind: "drill", value: recall({ stamp: "almost", title: "A more natural way", said: "Quiero un café con la leche por favor", answer: tr.target_es }) });
  def("recall-missed", { kind: "drill", value: recall({ stamp: "missed", said: "Tengo una cerveza grande por favor", answer: tr.target_es }) });
  def("recall-nocatch", { kind: "drill", value: recall({ stamp: "missed", title: "Didn’t catch that" }) });

  def("pivot1", { kind: "drill", value: pivot1() }, L());
  def("pivot2", { kind: "drill", value: pivot2() }, L({ liveText: "me da un" }));
  def("pivot2-hint2", { kind: "drill", value: pivot2() }, L({ hintLevel: 2 }));
  def("pivot2-right", { kind: "drill", value: pivot2({ stamp: "right", said: s2.target_es, answer: s2.target_es }) }, { liveText: s2.target_es, liveSettled: true });

  def("listen", { kind: "drill", value: listen() }, L({ canReplay: true, stageVisible: true }));
  def("listen-hint2", { kind: "drill", value: listen() }, L({ canReplay: true, hintLevel: 2, liveText: "what are you" }));
  def("listen-right", { kind: "drill", value: listen({ stamp: "right", said: "what are you having today", answer: comp.text_es, gloss: comp.english_gloss }) });
  def("hear-check", { kind: "drill", value: new DrillCard({ type: "hear_check", prompt: hear.question_en ?? "What did you hear?", header: "Listen · in English", speaker: "Customer", hints: [hear.text_es, hear.english_gloss ?? ""], conditions: "Busy café · quicker" }) }, L({ canReplay: true }));
  def("coupled", { kind: "drill", value: coupled() }, L({ canReplay: true }));
  def("coupled-hint1", { kind: "drill", value: coupled() }, L({ canReplay: true, hintLevel: 1 }));
  def("coupled-hint2", { kind: "drill", value: coupled() }, L({ canReplay: true, hintLevel: 2, liveText: "hola quisiera un café" }));
  def("coupled-misheard", { kind: "drill", value: coupled({ stamp: "missed", misheard: true, said: "Hola, un té por favor", answer: sr.target_es, cueEs: sr.cue_es, cueEn: sr.cue_en }) });
  def("coupled-understood", { kind: "drill", value: coupled({ stamp: "almost", title: "A more natural way", understood: true, said: "Hola, quiero un americano", answer: sr.target_es, cueEs: sr.cue_es, cueEn: sr.cue_en }) });
  def("coupled-right", { kind: "drill", value: coupled({ stamp: "right", understood: true, said: sr.target_es, answer: sr.target_es, cueEs: sr.cue_es, cueEn: sr.cue_en }) });

  def("offer", { kind: "offer", value: new OfferCard({ kindLabel: "Role-play", title: "Ready to talk to Marta?" }) });
  def("offer-mission", { kind: "offer", value: new OfferCard({ kindLabel: "Mission · lesson capstone", title: mission.title, brief: mission.brief, goals: mission.goal_hints, stateCard: StateCard.from(mission.state_card) }) });
  def("offer-mx", { kind: "offer", value: new OfferCard({ kindLabel: "Micro-exchange", title: mx.title, brief: mx.brief, stateCard: StateCard.from(mx.state_card) }) });
  def("offer-mini", { kind: "offer", value: new OfferCard({ kindLabel: "Mini role-play", title: rail.title, brief: rail.brief, goals: rail.goal_summary }) });

  const roleGoals = [new Goal("greeted", "Greet Marta", true), new Goal("drink", "Order a drink", false), new Goal("size", "Choose a size", false), new Goal("pay", "Pay", false)];
  def("role", { kind: "role", value: new RoleCard({ goals: roleGoals, rung: 2, hint: [new HintLine("line", "¿De qué tamaño lo quiere?"), new HintLine("gloss", "What size would you like?"), new HintLine("tip", "You could say: “A medium, please”")] }) },
    L({ liveText: "mediano por", canReplay: true, stageVisible: true }));
  def("role-mission", { kind: "role", value: new RoleCard({ goals: roleGoals, rung: 0, missionTitle: mission.title, missionBrief: mission.brief, stateCard: StateCard.from(mission.state_card) }) },
    L({ stageVisible: true }));
  def("role-busy", { kind: "role", value: new RoleCard({ goals: roleGoals, rung: 1, hint: [new HintLine("line", "¿De qué tamaño lo quiere?")] }) }, { mic: "busy", liveText: "mediano por favor" });
  def("roleDone", { kind: "roleDone", title: "Nicely done", phrases: ["Quisiera un café con leche", "Para llevar", "¿Cuánto es?"] });

  def("mini", { kind: "miniRoleplay", value: mini() }, L({ canReplay: true, stageVisible: true }));
  def("mini-hint1", { kind: "miniRoleplay", value: mini({ showNpcText: true, attempt: 1, note: "Try again" }) }, L({ canReplay: true, hintLevel: 1, liveText: "hola buenos días" }));
  def("mini-answer", { kind: "miniRoleplay", value: mini({ showNpcText: true, stamp: "almost", note: "Almost", said: "Hola buenos días quiero café con leche", answer: t1.target_es }) });
  def("mini-right", { kind: "miniRoleplay", value: mini({ turnIndex: 1, goals: goals(1), showNpcText: true, stamp: "right", said: t1.target_es, answer: t1.target_es }) });
  def("mini-closing", { kind: "miniRoleplay", value: mini({ turnIndex: rail.turns.length, goals: goals(rail.turns.length), closing: rail.closing_es ?? "¡Que tenga un buen día!", closingEn: rail.closing_en ?? "Have a nice day!" }) });

  def("comp-listening", { kind: "comprehension", value: compCard({ activeLineIndex: 1 }) }, { stageVisible: true });
  def("comp-transcript", { kind: "comprehension", value: compCard({ activeLineIndex: 2, showTranscript: true }) }, { stageVisible: true });
  def("comp-played", { kind: "comprehension", value: compCard({ showTranscript: true, playbackDone: true }) }, { stageVisible: true });
  def("comp-question", { kind: "comprehension", value: qCard() }, L({ canReplay: true, liveText: "a cap" }));
  def("comp-question-hint2", { kind: "comprehension", value: qCard({ note: "Didn’t catch that" }) }, L({ canReplay: true, hintLevel: 2 }));
  def("comp-question-answer", { kind: "comprehension", value: qCard({ stamp: "missed", said: "a coffee with milk", answer: q[0].answer_en, evidenceLine: q[0].evidence_line, evidenceGloss: conv.lines[q[0].evidence_line].english_gloss, note: "Not quite" }) });
  def("comp-done", { kind: "comprehension", value: compCard({ phase: "done", questionTotal: q.length, correct: q.length - 1, playbackDone: true }) });

  def("lessonDone", { kind: "lessonDone", value: new LessonDoneCard({ number: 2, title: cur.lessons[1].title, nextTitle: cur.lessons[2].title, unitDone: false, primaryLabel: "Next lesson →", secondaryLabel: "Keep practising" }) });
  def("lessonDone-unit", { kind: "lessonDone", value: new LessonDoneCard({ number: 5, title: cur.lessons[4].title, nextTitle: null, unitDone: true, primaryLabel: "Continue", secondaryLabel: "" }) });
  def("practiseFirst", { kind: "practiseFirst", value: [
    new NeededPhrase("F:quisiera_drink", "Quisiera un café", "I would like a coffee", false),
    new NeededPhrase("F:de_que_tamano", "¿De qué tamaño?", "What size?", true),
    new NeededPhrase("F:para_llevar", "Para llevar", "To go", false),
  ] });
  def("testDone", { kind: "testDone" }, { previewing: true });
  def("fin", { kind: "fin" });

  // the mic, on an ordinary recall card
  def("mic-hidden", { kind: "drill", value: recall() }, { mic: "hidden" });
  def("mic-busy", { kind: "drill", value: recall() }, { mic: "busy", liveText: "quisiera un café con leche" });
  def("mic-unsettled", { kind: "drill", value: recall() }, L({ liveText: "quisiera un café con", canReplay: true }));
  def("mic-settled", { kind: "drill", value: recall() }, L({ liveText: "quisiera un café con leche por favor", liveSettled: true, canReplay: true }));

  return S;
}
