import { Py } from "./LocalSupport.js";
import { LessonScene } from "./Scene.js";
import { Pacing } from "./Pacing.js";

/** One element of `xs` at random, or null for an empty list. */
function randomElement(xs) {
  return xs.length === 0 ? null : xs[Math.floor(Math.random() * xs.length)];
}

function itemVariant(sc, itemId, variantId = null) {
  try {
    return sc.getItemVariant(itemId, variantId);
  } catch {
    return null;
  }
}

/**
 * The test lesson: one entry of a chosen question type, lifted straight from a scene's content and
 * shaped the way the feed would send it, with none of the feed's planning (what is due, what has
 * been introduced, what fits the budget). `/api/preview` serves these; the app plays them against a
 * scratch copy of the learner's progress (`LocalAPI.scratchCopy`).
 */
export const Preview = {
  /** Every question type the feed has, in the order a lesson meets them: { key, label, note }. */
  kinds: [
    { key: "intro", label: "New phrase", note: "See, hear, say" },
    { key: "intro_listen", label: "New phrase · to recognise", note: "See and hear" },
    { key: "translate", label: "Recall", note: "Say it in Spanish" },
    { key: "listen", label: "Listen", note: "Say what it means" },
    { key: "reply", label: "Reply", note: "Answer in Spanish" },
    { key: "hear_check", label: "Listening clip", note: "One clip · several questions in English" },
    { key: "assemble", label: "Assemble", note: "Rung 1 · say your plan" },
    { key: "pivot", label: "Pivot", note: "Rung 1 · two beats, one detail flips" },
    { key: "state_reply", label: "State reply", note: "Rung 2 · answer from your plan" },
    { key: "stance_react", label: "Stance react", note: "Rung 2 · react to a complication" },
    { key: "answer_and_steer", label: "Answer and steer", note: "Rung 2 · answer, then ask" },
    { key: "comprehension", label: "Listening conversation", note: "Two characters talk" },
    { key: "exchange", label: "Exchange", note: "Rung 3 · a few scripted turns, as practice" },
    { key: "mini_roleplay", label: "Mini role-play", note: "Scripted · lesson capstone" },
    { key: "micro_exchange", label: "Micro-exchange", note: "Rung 3 · 2–3 turns · needs cloud" },
    { key: "roleplay", label: "Role-play", note: "Open · needs cloud" },
    { key: "mission", label: "Mission", note: "With a brief · needs cloud" },
  ],

  /**
   * One activity of type `key` from `sc`, a different one each time where the scene has several;
   * null if the scene has nothing of that type.
   */
  sample(key, sc) {
    switch (key) {
      case "intro":
      case "intro_listen": {
        const speak = key === "intro";
        const pool = sc.recipeChunks.map((cid) => sc.metas[cid]).filter((m) => m != null && m.speakable === speak && !m.startsFamiliar);
        // A phrase with nothing to fill in shows the card as it usually looks
        const m = randomElement(pool.filter((x) => x.slots.length === 0)) ?? randomElement(pool);
        if (!m) return null;
        const act = { type: "intro", chunk_ids: [m.id], reason: "Test lesson" };
        if (m.slots.length > 0) {
          let phrase = m.text, english = m.english;
          for (const slot of m.slots) {
            const first = sc.slotFirst[slot];
            phrase = phrase.split(`{${slot}}`).join(first?.es ?? "…");
            english = english.split(`{${slot}}`).join(first?.en ?? "…");
          }
          act.phrase = phrase;
          act.english = english;
        }
        if (!speak) act.listen_only = true;
        return act;
      }

      case "translate":
      case "listen": {
        const speak = key === "translate";
        const pool = sc.recipes.filter((r) => r.speak === speak);
        // A whole line rather than a single word, when the scene has one
        const r = randomElement(pool.filter((x) => x.chunks.length >= 2)) ?? randomElement(pool);
        if (!r) return null;
        const found = itemVariant(sc, r.itemId, r.variantId);
        if (!found) return null;
        const item = { ...found, schedule_reason: "Test lesson" };
        return { type: key, item, reason: "Test lesson" };
      }

      case "reply": {
        const entry = randomElement(Object.entries(sc.replyCues));
        if (!entry) return null;
        const [itemId, cue] = entry;
        const found = itemVariant(sc, itemId);
        if (!found) return null;
        const item = { ...found, schedule_reason: "Test lesson" };
        return { type: "reply", item, cue, reason: "Test lesson" };
      }

      case "hear_check":
      case "assemble":
      case "pivot":
      case "state_reply":
      case "stance_react":
      case "answer_and_steer": {
        const ofType = sc.tapItems.filter((it) => Pacing.tapType(it) === key);
        // A clip with several questions about it, where the scene has one
        const several = ofType.filter((it) => Py.array(it.followups).length > 0);
        const found = randomElement(several.length === 0 ? ofType : several);
        if (!found) return null;
        const item = { ...found, schedule_reason: "Test lesson" };
        const act = { type: key, item, reason: "Test lesson" };
        if (LessonScene.isCoupled(item)) {
          act.load_c = 0;
          act.budget_c = Pacing.defaultBudget;
        }
        return act;
      }

      case "micro_exchange": {
        const id = randomElement(sc.microExchangeOrder);
        const mx = id === null ? null : sc.microExchanges[id];
        if (!mx) return null;
        return { type: "micro_exchange", micro_exchange: mx, lesson_id: mx.lesson_id ?? null, reason: "Test lesson" };
      }

      case "comprehension": {
        const id = randomElement(sc.comprehensionOrder);
        const conv = id === null ? null : sc.comprehension[id];
        if (!conv) return null;
        return { type: "comprehension", conversation: conv, reason: "Test lesson" };
      }

      case "exchange": {
        const id = randomElement(sc.exchangeOrder);
        const rail = id === null ? null : sc.exchanges[id];
        if (!rail) return null;
        return { type: "mini_roleplay", mini_roleplay: rail, practice: true, reason: "Test lesson" };
      }

      case "mini_roleplay": {
        const id = randomElement(sc.miniRoleplayOrder);
        const rail = id === null ? null : sc.miniRoleplays[id];
        if (!rail) return null;
        return { type: "mini_roleplay", mini_roleplay: rail, reason: "Test lesson" };
      }

      case "roleplay":
        return { type: "roleplay", mode: "full", reason: "Test lesson" };

      case "mission": {
        const mission = randomElement(sc.missions);
        if (!mission) return null;
        return { type: "roleplay", mode: "full", mission, reason: "Test lesson" };
      }

      default:
        return null;
    }
  },
};
