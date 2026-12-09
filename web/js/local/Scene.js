// The content side of the app: text & fuzzy helpers, `LessonScene` (one scene's lessons, built from
// its parsed JSON), the scene library with the cross-scene shared chunks, and the walk that teaches
// the ASR language lock every word of the lessons.
//
// Two functions here stand for one name with two argument labels:
//   LessonScene.lessonCompleted(byRail, byMission)   (pass one of them; also lessonCompletedByRail(railId)
//                                                    and lessonCompletedByMission(missionId))

import { Py, missing } from "./LocalSupport.js";
import { SRS, SRSCardKey } from "./SRS.js";
import { LangLex } from "./LangLex.js";
import * as P from "./Pacing.js";

const has = (o, k) => o != null && Object.hasOwn(o, k);
const get = (o, k) => (has(o, k) ? o[k] : undefined);
const asString = (v) => (typeof v === "string" ? v : null);
const asDicts = (v) => Py.array(v).filter((x) => Py.dict(x) != null);
const evenParts = (parts) => parts.filter((_, i) => i % 2 === 0);

// Characters a regular-expression \w matches (letters, marks, digits, connector punctuation).
const SLOT_RE = /\{([\p{Alphabetic}\p{M}\p{Nd}\p{Pc}‌‍]+)\}/gu;

const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");

/** How a JSON value prints when interpolated into text. */
function describe(v) {
  if (v === null) return "<null>";
  if (typeof v === "string") return v;
  if (typeof v === "boolean") return v ? "1" : "0";
  if (typeof v === "number") return Py.isFloatNumber(v) ? Py.floatRepr(v) : String(v);
  return JSON.stringify(v);
}

export class LessonText {
  /** Lowercase, strip accents, punctuation and fillers. */
  static norm(text) {
    const decomposed = (typeof text === "string" ? text : "").toLowerCase().normalize("NFD");
    const words = [];
    let cur = "";
    const flush = () => {
      if (cur) {
        if (!LessonText.fillers.has(cur)) words.push(cur);
        cur = "";
      }
    };
    for (const ch of decomposed) {
      if (/\p{Mn}/u.test(ch)) continue;
      if ((ch >= "a" && ch <= "z") || (ch >= "0" && ch <= "9")) {
        cur += ch;
      } else {
        flush();
      }
    }
    flush();
    return words.join(" ");
  }

  /** Quantities 2..99 as a sorted list ("un/una" is skipped: it is also the article). */
  static numbersIn(normalized) {
    const found = [];
    for (const w of normalized.split(" ").filter((x) => x !== "")) {
      if (has(LessonText.numberWords, w)) {
        found.push(LessonText.numberWords[w]);
      } else if (Py.isDigits(w)) {
        const digits = w.replace(/^0+/, "");
        if (digits.length <= 2) {
          const v = parseInt(digits === "" ? "0" : digits, 10);
          if (v >= 2 && v <= 99) found.push(v);
        }
      }
    }
    return found.sort((a, b) => a - b);
  }

  /** Edit distance between `a` and `b` (arrays of code points) is <= 1. */
  static levenshteinLE1(a, b) {
    const la = a.length, lb = b.length;
    if (la === lb && a.every((x, i) => x === b[i])) return true;
    if (Math.abs(la - lb) > 1) return false;
    if (la === lb) return a.filter((x, i) => x !== b[i]).length <= 1;
    const [short, long] = la < lb ? [a, b] : [b, a];
    let i = 0, j = 0, diffs = 0;
    while (i < short.length && j < long.length) {
      if (short[i] === long[j]) {
        i += 1;
        j += 1;
      } else {
        diffs += 1;
        if (diffs > 1) return false;
        j += 1;
      }
    }
    return true;
  }

  /** Every word of `phraseNorm` appears consecutively in `textNorm` within edit distance 1 (words of length >= 4). */
  static fuzzyPhrasePresent(phraseNorm, textNorm) {
    const cps = (w) => [...w].map((c) => c.codePointAt(0));
    const pw = phraseNorm.split(" ").filter((x) => x !== "").map(cps);
    const tw = textNorm.split(" ").filter((x) => x !== "").map(cps);
    if (pw.length === 0 || pw.length > tw.length) return false;
    for (let start = 0; start <= tw.length - pw.length; start++) {
      let ok = true;
      for (let k = 0; k < pw.length; k++) {
        const p = pw[k], t = tw[start + k];
        if (p.length === t.length && p.every((x, i) => x === t[i])) continue;
        if (p.length >= 4 && t.length >= 4 && LessonText.levenshteinLE1(p, t)) continue;
        ok = false;
        break;
      }
      if (ok) return true;
    }
    return false;
  }

  /** re.split(r"\{(\w+)\}", text): literal parts at even indexes, slot names at odd ones. */
  static splitSlots(text) {
    const out = [];
    let last = 0;
    for (const m of text.matchAll(SLOT_RE)) {
      out.push(text.slice(last, m.index));
      out.push(m[1]);
      last = m.index + m[0].length;
    }
    out.push(text.slice(last));
    return out;
  }
}

LessonText.fillers = new Set(["um", "uh", "eh", "em", "mmm", "mm", "hmm"]);
LessonText.numberWords = {
  dos: 2, tres: 3, cuatro: 4, cinco: 5, seis: 6, siete: 7, ocho: 8,
  nueve: 9, diez: 10, once: 11, doce: 12,
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8,
};

/** One lesson of a scene's unit (`curriculum.lessons`): the chunks it teaches to say, the ones it
 *  only teaches to follow, its comprehension conversations and its capstone. */
export class Lesson {
  /** `known(chunkId)` → whether the scene has the chunk. */
  constructor(raw, index, known) {
    this.id = asString(raw.id) ?? `lesson${index + 1}`;
    this.number = Py.int(raw.number) ?? (index + 1);
    this.title = asString(raw.title) ?? "";
    this.summary = asString(raw.summary) ?? "";
    /** Speakable chunks the lesson teaches (each gets an intro card). */
    this.targetChunks = Py.strings(raw.target_chunks).filter(known);
    /** Chunks the lesson only teaches to follow (never an intro card). */
    this.compChunks = Py.strings(raw.comp_chunks).filter(known);
    this.itemIds = Py.strings(raw.item_ids);
    this.comprehensionIds = Py.strings(raw.comprehension_ids);
    this.miniRoleplayIds = Py.strings(raw.mini_roleplay_ids);
    /** {"type": "mini_roleplay"|"roleplay", "id"?, "mode"?, "mission_ids"?} */
    this.capstone = Py.dict(raw.capstone) ?? {};
  }

  get capstoneType() {
    return asString(this.capstone.type) ?? (this.miniRoleplayIds.length === 0 ? "roleplay" : "mini_roleplay");
  }

  /** The scripted roleplay that completes the lesson (mini-roleplay capstones only). */
  get capstoneId() {
    return this.capstoneType === "mini_roleplay" ? (asString(this.capstone.id) ?? this.miniRoleplayIds[0] ?? null) : null;
  }

  /** The lesson's mini-roleplays, capstone first, each once. */
  get railOrder() {
    const out = [];
    for (const id of [this.capstoneId].filter((x) => x != null).concat(this.miniRoleplayIds)) if (!out.includes(id)) out.push(id);
    return out;
  }

  get allChunks() { return [...this.targetChunks, ...this.compChunks]; }

  /** The compact form the app shows on the lesson roadmap. */
  get capstoneSummary() {
    const out = { type: this.capstoneType };
    const id = this.capstoneId;
    if (id != null) out.id = id;
    if (has(this.capstone, "mode")) out.mode = this.capstone.mode;
    if (has(this.capstone, "mission_ids")) out.mission_ids = this.capstone.mission_ids;
    return out;
  }
}

export class LessonScene {
  constructor(key, raw, icon) {
    this.key = key;
    this.icon = icon;
    this.raw = raw;
    const meta = Py.dict(raw.meta) ?? {};
    this.brief = Py.dict(meta.scenario_brief) ?? {};
    const ab = Py.dict(raw.abstraction) ?? {};
    const formChunks = asDicts(ab.form_chunks);
    const byKey = (list, k) => {
      const out = {};
      for (const d of asDicts(list)) {
        const id = asString(d[k]);
        if (id != null) out[id] = d;
      }
      return out;
    };
    this.chunks = byKey(ab.form_chunks, "chunk_id");
    this.meaning = byKey(ab.meaning_codes, "code");
    this.slots = byKey(ab.atomic_slots, "slot_id");
    this.annotated = byKey(ab.annotated_utterances, "utt_id");
    this.prodChunks = formChunks.filter((c) => c.track === "prod_and_comp");
    this.patterns = {};
    this.fixedNorms = {};
    this.beats = {};
    this.beatOrder = [];
    this.beatIx = {};
    this.utts = {};
    this.uttsOrder = [];
    this.tiers = [];
    this.curriculumItems = [];
    this.items = {};
    this.replyCues = {};

    // Pacing (see Pacing.js)
    /** The content has been re-cut: chunks carry a complexity, and slot fillers are chunks. */
    this.recut = false;
    this.metas = {};
    /** Generated drills of one chunk (or one frame with a filler), and lines from the conversation
     *  to practise listening on. Both can be graded like lesson items but are not part of the lesson. */
    this.drillItems = [];
    this.listenPool = [];
    /** Everything that can be practised: lesson items first (in authored order), then the generated ones. */
    this.recipes = [];
    this.recipesByChunk = {};
    /** Every chunk some recipe uses, in the order the lesson meets them. */
    this.recipeChunks = [];
    /** Filler chunks per slot, in the slot's own order. */
    this.fillers = {};
    /** slot → {es, en} of its first value. */
    this.slotFirst = {};
    /** The chunks of each line a beat can be said with (the character's lines, or the learner's options). */
    this.beatLines = {};
    /** The learner beats that actually settle what a character's beat is asking for (see `settlingAnswers`). */
    this.settling = {};

    // The unit (all optional: a scene without `curriculum.lessons` keeps the free-form feed)
    this.lessons = [];
    /** Scripted 2–4 turn roleplays, by id (and in content order). */
    this.miniRoleplays = {};
    this.miniRoleplayOrder = [];
    /** Short listening conversations with English questions, by id. */
    this.comprehension = {};
    this.comprehensionOrder = [];
    /** Open-roleplay mission cards, in content order. */
    this.missions = [];
    /** Items made from mini-roleplay turns and comprehension questions: graded like any item, but
     *  never drilled and unknown to a cloud service that predates them. */
    this.syntheticItemIds = new Set();

    // The TAP question slate (`curriculum.tap_items`, CONTRACT §2.1) and the Rung 3 micro-exchanges
    // (`curriculum.micro_exchanges`, §2.2). TAP items are planned by Pacing next to the recipes, never
    // as recipes: they are graded like any item (each pivot beat on its own) but are not drills.
    /** Every TAP item (pivot beat 2 stays nested in its parent's `step2`), in content order. */
    this.tapItems = [];
    this.tapItemsById = {};
    /** TAP item ids per lesson id, in content order. */
    this.tapItemsByLesson = {};
    /** TAP item ids per chunk the item uses: what the learner says (both pivot beats), what a hear
     *  check tests, and what a coupled item's character says. */
    this.tapItemsByChunk = {};
    this.microExchanges = {};
    this.microExchangeOrder = [];
    /** Scripted 2–4 turn exchanges for everyday practice (`curriculum.exchanges`, the shape of a
     *  mini-roleplay): the lesson's own capstones stay in `miniRoleplays`. */
    this.exchanges = {};
    this.exchangeOrder = [];
    /** Full lines to say (`curriculum.lines`): several phrases in one answer. */
    this.lineItems = [];

    const skeleton = Py.dict(raw.skeleton) ?? {};
    this.interactions = asDicts(skeleton.interactions);
    this.beatAsrSteering = Py.dict(raw.beat_asr_steering) ?? {};
    this.sceneAsrSteering = Py.dict(raw.scene_asr_steering) ?? {};
    this.homophonePairs = [];
    for (const p of Py.array(this.sceneAsrSteering.homophone_pairs)) {
      const a = Py.array(p);
      if (a.length === 2 && typeof a[0] === "string" && typeof a[1] === "string") this.homophonePairs.push([a[0], a[1]]);
    }
    this.sceneBoostPhrases = Py.strings(this.sceneAsrSteering.boost_phrases);

    for (const c of this.prodChunks) {
      const cid = asString(c.chunk_id);
      if (cid == null) continue;
      this.patterns[cid] = this.pattern(c);
      const fn = this.fixedNorm(c);
      if (fn != null) this.fixedNorms[cid] = fn;
    }
    this.interactions.forEach((ix, i) => {
      for (const b of asDicts(ix.beats)) {
        const bid = asString(b.beat_id);
        if (bid == null) continue;
        if (!has(this.beats, bid)) this.beatOrder.push(bid);
        this.beats[bid] = b;
        this.beatIx[bid] = i;
      }
    });
    const utterances = Py.dict(raw.utterances) ?? {};
    for (const bu of asDicts(utterances.beat_utterances)) {
      const bid = asString(bu.beat_id);
      if (bid == null) continue;
      if (!has(this.utts, bid)) this.uttsOrder.push(bid);
      this.utts[bid] = asDicts(bu.utterances);
    }

    const curr = Py.dict(raw.curriculum);
    if (curr != null && Py.truthy(curr.items)) {
      this.tiers = asDicts(curr.tiers);
      this.curriculumItems = asDicts(curr.items);
    } else {
      [this.tiers, this.curriculumItems] = this.synthesizeCurriculum(asDicts(ab.buildup_sequences));
    }
    for (const it of this.curriculumItems) this.items[SRS.id(it)] = it;
    this.replyCues = this.buildReplyCues();
    this.buildPacing(Py.dict(raw.curriculum) ?? {});
    this.buildSettling(skeleton);
    this.buildUnit(Py.dict(raw.curriculum) ?? {});
  }

  // MARK: the unit (lessons, mini-roleplays, comprehension conversations, missions)

  buildUnit(curriculum) {
    const chunks = this.chunks;
    this.lessons = asDicts(curriculum.lessons)
      .map((raw, index) => new Lesson(raw, index, (cid) => has(chunks, cid)))
      .sort((a, b) => a.number - b.number);
    this.missions = asDicts(curriculum.missions).filter((m) => typeof m.id === "string");

    const capstones = asDicts(curriculum.mini_roleplays);
    const practice = asDicts(curriculum.exchanges);
    [...capstones, ...practice].forEach((rail, ri) => {
      const rid = asString(rail.id);
      if (rid == null) return;
      if (ri < capstones.length) {
        if (!has(this.miniRoleplays, rid)) this.miniRoleplayOrder.push(rid);
        this.miniRoleplays[rid] = rail;
      } else {
        if (!has(this.exchanges, rid)) this.exchangeOrder.push(rid);
        this.exchanges[rid] = rail;
      }
      for (const turn of asDicts(rail.turns)) {
        const tid = asString(turn.id);
        if (tid == null || has(this.items, tid)) continue;
        const cids = Py.strings(turn.chunk_ids);
        const target = asString(turn.target_es) ?? "";
        const accepted = Py.strings(turn.accepted_es);
        this.items[tid] = {
          id: tid,
          tier: 0,
          complexity: Math.min(3, Math.max(1, cids.length)),
          kind: "prod",
          group: (ri < capstones.length ? "Mini-roleplay: " : "Exchange: ") + (asString(rail.title) ?? ""),
          // What the character says before this turn: answering it shows it was followed
          heard_chunks: Py.strings(turn.npc_chunks),
          prompt_en: turn.prompt_en ?? null,
          target_es: target,
          chunk_ids: cids,
          meaning_codes: Py.strings(turn.meaning_codes),
          prerequisites: [],
          slot_variants: [],
          asr_steering: { expected: accepted.length === 0 ? [target] : accepted, boost_phrases: [], confusables: [] },
        };
        this.syntheticItemIds.add(tid);
      }
    });

    for (const conv of asDicts(curriculum.comprehension_conversations)) {
      const cid = asString(conv.id);
      if (cid == null) continue;
      if (!has(this.comprehension, cid)) this.comprehensionOrder.push(cid);
      this.comprehension[cid] = conv;
      const lines = asDicts(conv.lines);
      const dialogueEs = lines.map((l) => `${asString(l.speaker) ?? ""}: ${asString(l.text_es) ?? ""}`).join("\n");
      const dialogueEn = lines.map((l) => `${asString(l.speaker) ?? ""}: ${asString(l.english_gloss) ?? ""}`).join("\n");
      for (const q of asDicts(conv.questions)) {
        const qid = asString(q.id);
        if (qid == null || has(this.items, qid)) continue;
        const answer = asString(q.answer_en) ?? "";
        const accepted = Py.strings(q.accepted_en);
        this.items[qid] = {
          id: qid,
          tier: 0,
          complexity: 2,
          kind: "comp_q",
          group: "Comprehension: " + (asString(conv.title) ?? ""),
          question_en: q.prompt_en ?? null,
          dialogue_es: dialogueEs,
          dialogue_en: dialogueEn,
          english_gloss: answer,
          chunk_ids: Py.strings(q.chunk_ids),
          meaning_codes: Py.strings(q.meaning_codes),
          prerequisites: [],
          asr_steering: { expected: accepted.length === 0 ? [answer] : accepted, boost_phrases: [], confusables: [] },
        };
        this.syntheticItemIds.add(qid);
      }
    }

    this.buildTap(curriculum);
  }

  /** The TAP slate and micro-exchanges. Every item (and every pivot's `step2`) is registered in
   *  `items` and `syntheticItemIds`, so `/api/grade` grades each beat on its own and a cloud that
   *  predates them falls back to `LocalAPI.localGrade`. */
  buildTap(curriculum) {
    const register = (raw) => {
      const id = asString(raw.id);
      if (id == null || id === "") return null;
      const it = { ...raw };
      if (it.kind === undefined) it.kind = asString(it.tap_type) === "hear_check" ? "comp_q" : "prod";
      if (it.tier === undefined) it.tier = 0;
      if (it.prerequisites === undefined) it.prerequisites = [];
      if (SRS.kind(it) === "comp_q") {
        // A hear check is graded like a comprehension question about its own clip
        if (it.dialogue_es === undefined) it.dialogue_es = it.text_es ?? null;
      } else if (it.slot_variants === undefined) {
        it.slot_variants = [];
      }
      // The authored answers are what the recogniser listens for
      const steer = { ...(Py.dict(it.asr_steering) ?? {}) };
      const expected = Py.strings(steer.expected);
      const answers = SRS.kind(it) === "comp_q"
        ? [asString(it.english_gloss)].filter((x) => x != null).concat(Py.strings(it.accepted_en))
        : [asString(it.target_es)].filter((x) => x != null).concat(Py.strings(it.accepted_es));
      for (const a of answers) if (a !== "" && !expected.includes(a)) expected.push(a);
      steer.expected = expected;
      if (steer.boost_phrases === undefined) steer.boost_phrases = [];
      if (steer.confusables === undefined) steer.confusables = [];
      it.asr_steering = steer;
      if (!has(this.items, id) || this.syntheticItemIds.has(id)) {
        this.items[id] = it;
        this.syntheticItemIds.add(id);
      }
      return it;
    };
    for (const raw of asDicts(curriculum.tap_items)) {
      const registered = register(raw);
      if (registered == null) continue;
      const id = asString(registered.id);
      if (id == null || has(this.tapItemsById, id)) continue;
      let it = registered;
      const s2raw = Py.dict(it.step2);
      if (s2raw != null) {
        const s2 = register(s2raw);
        if (s2 != null) {
          it = { ...it, step2: s2 };
          this.items[id] = it;
        }
      }
      // A clip's further questions are items of their own, like a pivot's second beat
      const more = asDicts(it.followups).map(register).filter((x) => x != null);
      if (more.length > 0) {
        it = { ...it, followups: more };
        this.items[id] = it;
      }
      this.tapItems.push(it);
      this.tapItemsById[id] = it;
      const lid = asString(it.lesson_id);
      if (lid != null) (this.tapItemsByLesson[lid] ??= []).push(id);
      const used = [];
      for (const cid of [...LessonScene.tapProdChunks(it), ...LessonScene.tapHeardChunks(it)]) {
        if (!has(this.chunks, cid) || used.includes(cid)) continue;
        used.push(cid);
        (this.tapItemsByChunk[cid] ??= []).push(id);
      }
    }
    for (const mx of asDicts(curriculum.micro_exchanges)) {
      const id = asString(mx.id);
      if (id == null || id === "") continue;
      if (!has(this.microExchanges, id)) this.microExchangeOrder.push(id);
      this.microExchanges[id] = mx;
    }
  }

  /** What the learner is asked to say in a TAP item: its chunks (and its pivot's second beat's).
   *  Empty for a hear check, which is answered in English. */
  static tapProdChunks(it) {
    if (SRS.kind(it) !== "prod") return [];
    const out = SRS.chunkIds(it);
    for (const cid of SRS.chunkIds(Py.dict(it.step2) ?? {})) if (!out.includes(cid)) out.push(cid);
    return out;
  }

  /** What the learner must understand in a TAP item: a hear check's chunks, or what the character
   *  says in a coupled item (its `cue_chunks`, plus the distractor of a fact check's mismatch). */
  static tapHeardChunks(it) {
    if (SRS.kind(it) === "comp_q") {
      // A clip: what each of its questions asks about
      const out = SRS.chunkIds(it);
      for (const q of asDicts(it.followups)) {
        for (const cid of SRS.chunkIds(q)) if (!out.includes(cid)) out.push(cid);
      }
      return out;
    }
    const out = Py.strings(it.cue_chunks);
    const first = Py.strings(LessonScene.mismatchChunks(it))[0];
    if (first != null && !out.includes(first)) out.push(first);
    return out;
  }

  // stimulus_check.mismatch_chunks, else the item's own mismatch_chunks
  static mismatchChunks(it) {
    const sc = Py.dict(it.stimulus_check);
    const v = sc != null ? get(sc, "mismatch_chunks") : undefined;
    return v !== undefined ? v : it.mismatch_chunks;
  }

  /** Every phrase in the line a hear check plays (not only the ones it asks about): all of them
   *  must have been introduced before the clip is used. */
  static tapCarrierChunks(it) {
    const carrier = Py.strings(it.carrier_chunks);
    return carrier.length === 0 ? LessonScene.tapHeardChunks(it) : carrier;
  }

  /** Every phrase the character says in a scripted exchange, closing line included. */
  static railHeardChunks(rail) {
    const out = [];
    for (const turn of asDicts(rail.turns)) {
      for (const cid of Py.strings(turn.npc_chunks)) if (!out.includes(cid)) out.push(cid);
    }
    for (const cid of Py.strings(rail.closing_chunks)) if (!out.includes(cid)) out.push(cid);
    return out;
  }

  /** A coupled (Rung 2) item: the learner answers something the character said. */
  static isCoupled(it) { return Py.truthy(it.coupled) || it.stimulus_check !== undefined; }

  /** The chunks a coupled item credits or penalises on "c": the mismatch pair first (a fact check
   *  turns on it), then the character's line. */
  static compChunks(it) {
    const out = Py.strings(LessonScene.mismatchChunks(it));
    for (const cid of Py.strings(it.cue_chunks)) if (!out.includes(cid)) out.push(cid);
    return out;
  }

  lesson(id) { return id == null ? null : (this.lessons.find((l) => l.id === id) ?? null); }

  mission(id) { return id == null ? null : (this.missions.find((m) => asString(m.id) === id) ?? null); }

  microExchange(id) { return id == null ? null : (get(this.microExchanges, id) ?? null); }

  /** The missions a roleplay capstone rotates through: its own list, else the lesson's, else all. */
  missionPool(lesson) {
    if (lesson != null) {
      const own = Py.strings(lesson.capstone.mission_ids).map((m) => this.mission(m)).filter((x) => x != null);
      if (own.length > 0) return own;
      const tagged = this.missions.filter((m) => asString(m.lesson_id) === lesson.id);
      if (tagged.length > 0) return tagged;
    }
    return this.missions;
  }

  /** The lesson (if any) whose capstone a scripted roleplay (`byRail`) or a mission (`byMission`) is. */
  lessonCompleted(byRail, byMission) {
    return byRail != null ? this.lessonCompletedByRail(byRail) : this.lessonCompletedByMission(byMission);
  }

  lessonCompletedByRail(railId) {
    return this.lessons.find((l) => l.railOrder.includes(railId)) ?? null;
  }

  lessonCompletedByMission(missionId) {
    return this.lessons.find((l) => l.capstoneType === "roleplay" && this.missionPool(l).some((m) => asString(m.id) === missionId)) ?? null;
  }

  // MARK: which answers settle a question

  /** A slot value as text, so JSON booleans, "true" and true compare equal. */
  static slotValue(v) {
    const b = Py.bool(v);
    if (b != null) return b ? "true" : "false";
    if (typeof v === "string") return v.toLowerCase();
    const n = Py.number(v);
    if (n != null) return Py.floatRepr(n);
    return "";
  }

  /** For each character beat, the learner answers that settle what it is waiting on: a slot its
   *  preconditions need still unset that the answer sets ("nothing else" closes the order, adding a
   *  pastry only loops back to "anything else?"). All answers when none or all of them do. */
  buildSettling(skeleton) {
    const initial = {};
    for (const s of asDicts(skeleton.blackboard_slots)) {
      const name = asString(s.name);
      if (name == null) continue;
      initial[name] = LessonScene.slotValue(s.initial);
    }
    const init = (k) => get(initial, k);
    const effects = (bid) => Py.dict(get(this.beats, bid)?.state_effects) ?? {};
    const sets = (a, k) => {
      const e = effects(a);
      return has(e, k) ? LessonScene.slotValue(e[k]) !== init(k) : false;
    };
    for (const bid of this.beatOrder) {
      const b = get(this.beats, bid);
      if (b == null || b.speaker !== "npc") continue;
      const answers = Py.strings(b.next_beat_candidates).filter((x) => get(this.beats, x)?.speaker === "learner" && !this.isSide(x));
      const pre = Py.dict(b.preconditions) ?? {};
      const asked = Object.keys(pre).filter((k) => LessonScene.slotValue(pre[k]) === init(k) && answers.some((a) => sets(a, k)));
      const setters = answers.filter((a) => asked.some((k) => sets(a, k)));
      this.settling[bid] = setters.length > 0 && setters.length < answers.length ? setters : answers;
    }
  }

  /** The learner beats that move a character's beat on (see `buildSettling`). */
  settlingAnswers(npcBeat) {
    return get(this.settling, npcBeat)
      ?? Py.strings(get(this.beats, npcBeat)?.next_beat_candidates).filter((x) => get(this.beats, x)?.speaker === "learner");
  }

  buildPacing(curriculum) {
    for (const [cid, c] of Object.entries(this.chunks)) this.metas[cid] = new P.ChunkMeta(cid, c);
    this.recut = Object.values(this.chunks).some((c) => c.complexity !== undefined);
    this.drillItems = asDicts(curriculum.chunk_drills);
    this.listenPool = asDicts(curriculum.listen_pool);
    this.lineItems = asDicts(curriculum.lines);
    for (const it of [...this.drillItems, ...this.listenPool, ...this.lineItems]) {
      if (!has(this.items, SRS.id(it))) this.items[SRS.id(it)] = it;
    }
    // A line that answers a question of the character's can be practised as a reply
    for (const it of this.lineItems) {
      const cue = Py.dict(it.cue);
      if (cue != null && !has(this.replyCues, SRS.id(it))) this.replyCues[SRS.id(it)] = cue;
      // (a cloud that predates lines grades them on the device)
      this.syntheticItemIds.add(SRS.id(it));
    }

    const metas = Object.values(this.metas);
    for (const [sid, slot] of Object.entries(this.slots)) {
      const values = Py.array(slot.values).map((v) => Py.dict(v)).filter((v) => v != null);
      if (values.length > 0) this.slotFirst[sid] = { es: asString(values[0].es) ?? "", en: asString(values[0].en) ?? "" };
      const byText = new Map();
      for (const m of metas) {
        if (!m.fills.includes(sid)) continue;
        const t = LessonText.norm(m.text);
        if (!byText.has(t)) byText.set(t, m.id);
      }
      const ordered = values.map((v) => byText.get(LessonText.norm(asString(v.es)))).filter((x) => x != null);
      ordered.push(...metas.filter((m) => m.fills.includes(sid) && !ordered.includes(m.id)).map((m) => m.id).sort());
      this.fillers[sid] = ordered;
    }

    const add = (it, source) => {
      const speak = SRS.kind(it) === "prod";
      const push = (variant) => {
        const vIds = variant != null ? get(variant, "chunk_ids") : undefined;
        const ids = Py.strings(vIds !== undefined ? vIds : it.chunk_ids).filter((c) => has(this.chunks, c));
        const unique = [];
        for (const cid of ids) if (!unique.includes(cid)) unique.push(cid);
        if (unique.length === 0) return;
        let textValue;
        if (speak) {
          const vt = variant != null ? get(variant, "target_es") : undefined;
          textValue = vt !== undefined ? vt : it.target_es;
        } else {
          textValue = it.text_es;
        }
        const text = asString(textValue) ?? "";
        const r = new P.Recipe(this.recipes.length, SRS.id(it), variant != null ? asString(variant.variant_id) : null,
          speak, unique, text, source);
        this.recipes.push(r);
        for (const cid of unique) (this.recipesByChunk[cid] ??= []).push(r.index);
      };
      const variants = speak ? asDicts(it.slot_variants) : [];
      if (variants.length === 0) {
        push(null);
      } else {
        // The item's own line is normally its first variant
        const base = LessonText.norm(asString(it.target_es));
        if (!variants.some((v) => LessonText.norm(asString(v.target_es)) === base)) push(null);
        for (const v of variants) push(v);
      }
    };
    for (const it of this.curriculumItems) add(it, 0);
    for (const it of this.drillItems) add(it, 1);
    for (const it of this.lineItems) add(it, 1);
    for (const it of this.listenPool) add(it, 2);
    const seen = new Set();
    for (const r of this.recipes) {
      for (const cid of r.chunks) {
        if (seen.has(cid)) continue;
        seen.add(cid);
        this.recipeChunks.push(cid);
      }
    }

    // What each beat can be said with, for judging whether a conversation fits the learner.
    // Lines whose words are not all accounted for by their chunks would look cheaper than they
    // are, so a beat is judged on its fully covered lines when it has any.
    const glue = new Set(Py.strings(Py.dict(Py.dict(this.raw.meta)?.recut)?.glue_words).map((g) => LessonText.norm(g)));
    const words = (s) => s.split(" ").filter((x) => x !== "");
    const coverage = (text, ids) => {
      const ws = words(LessonText.norm(text)).filter((w) => !glue.has(w));
      if (ws.length === 0) return 1;
      const haveSet = new Set();
      for (const cid of ids) {
        const fixed = evenParts(LessonText.splitSlots(get(this.metas, cid)?.text ?? "")).join(" ");
        for (const w of words(LessonText.norm(fixed))) haveSet.add(w);
      }
      return ws.filter((w) => haveSet.has(w)).length / ws.length;
    };
    for (const bid of this.beatOrder) {
      let lines = [];
      const learner = get(this.beats, bid)?.speaker === "learner";
      for (const u of get(this.utts, bid) ?? []) {
        let ids = Py.strings(get(this.annotated, asString(u.utt_id) ?? "")?.chunk_ids).filter((c) => has(this.chunks, c));
        if (learner) ids = ids.filter((c) => get(this.metas, c)?.speakable === true);
        if (ids.length === 0 && learner) ids = this.maximalChunks(asString(u.text_es));
        lines.push([ids, coverage(asString(u.text_es), ids)]);
      }
      if (learner) {
        for (const line of Py.strings(Py.dict(get(this.beatAsrSteering, bid))?.expected_es)) {
          const ids = this.maximalChunks(line);
          lines.push([ids, coverage(line, ids)]);
        }
      }
      lines = lines.filter((l) => l[0].length > 0);
      const best = lines.length ? Math.max(...lines.map((l) => l[1])) : 0;
      this.beatLines[bid] = lines.filter((l) => l[1] >= Math.min(best, 0.999)).map((l) => l[0]);
    }
  }

  /** The speakable chunks in a line, without the ones that are only part of a longer match. */
  maximalChunks(line) {
    const hits = this.matchChunks(line, null, false);
    const fixed = (cid) => LessonText.norm(evenParts(LessonText.splitSlots(asString(get(this.chunks, cid)?.text_es) ?? "")).join(" "));
    return hits.filter((a) => {
      const fa = fixed(a);
      if (get(this.metas, a)?.kind === "frame") return true;
      return !hits.some((b) => {
        if (b === a || get(this.metas, b)?.kind === "frame") return false;
        const fb = fixed(b);
        return [...fb].length > [...fa].length && (" " + fb + " ").includes(" " + fa + " ");
      });
    });
  }

  beat(id) { return get(this.beats, id) ?? null; }

  buildReplyCues() {
    const uttBeat = {};
    for (const bid of this.uttsOrder) for (const u of get(this.utts, bid) ?? []) uttBeat[LessonText.norm(asString(u.text_es))] = bid;
    const replies = [];
    for (const comp of this.curriculumItems) {
      if (SRS.kind(comp) !== "comp") continue;
      const b = get(this.beats, get(uttBeat, LessonText.norm(asString(comp.text_es))) ?? "");
      if (b == null) continue;
      const accepted = new Set();
      for (const lb of Py.strings(b.next_beat_candidates)) {
        if (get(this.beats, lb)?.speaker !== "learner") continue;
        for (const s of Py.strings(Py.dict(get(this.beatAsrSteering, lb))?.expected_es)) accepted.add(LessonText.norm(s));
        for (const u of get(this.utts, lb) ?? []) accepted.add(LessonText.norm(asString(u.text_es)));
      }
      const ids = this.curriculumItems.filter((it) => SRS.kind(it) === "prod" && accepted.has(LessonText.norm(asString(it.target_es) ?? "")))
        .map((it) => SRS.id(it));
      const cid = SRS.id(comp);
      const i = replies.findIndex((r) => r[0] === cid);
      if (i >= 0) replies[i][1] = ids;
      else replies.push([cid, ids]);
    }
    const cues = {};
    for (const [compId, prodIds] of SRS.stableSorted(replies, (a, b) => a[1].length < b[1].length)) {
      const comp = get(this.items, compId);
      if (comp == null) continue;
      for (const pid of prodIds) {
        if (has(cues, pid)) continue;
        cues[pid] = {
          item_id: compId,
          text_es: comp.text_es ?? null,
          english_gloss: comp.english_gloss ?? null,
          chunk_ids: comp.chunk_ids ?? [],
        };
      }
    }
    return cues;
  }

  static target(item) {
    return asString(SRS.kind(item) === "prod" ? item.target_es : item.english_gloss) ?? "";
  }

  /** Authored correct answers for an item (target first), in the answer language. */
  acceptedAnswers(item) {
    const out = [LessonScene.target(item)];
    for (const line of Py.strings(Py.dict(item.asr_steering)?.expected)) {
      if (line !== "" && !out.includes(line)) out.push(line);
    }
    return out;
  }

  isSide(beatId) { return get(this.beats, beatId)?.beat_type === "non_advancing_side_beat"; }

  fixedNorm(chunk) {
    const t = asString(chunk.text_es) ?? "";
    if (t.includes("{")) return null;
    return LessonText.norm(t);
  }

  pattern(chunk) {
    const parts = LessonText.splitSlots(asString(chunk.text_es) ?? "");
    const fixed = LessonText.norm(evenParts(parts).join(""));
    const out = [];
    parts.forEach((part, i) => {
      if (i % 2 === 0) {
        const n = LessonText.norm(part);
        if (n !== "") out.push(escapeRegExp(n));
      } else {
        const values = [];
        for (const v of Py.array(get(this.slots, part)?.values)) {
          const n = LessonText.norm(asString(Py.dict(v)?.es));
          if (n !== "") values.push(escapeRegExp(n));
        }
        const generic = [...fixed].length >= 5 ? ["\\w+(?: \\w+){0,3}?"] : [];
        const alts = [...values, ...generic];
        out.push(alts.length === 0 ? "\\w+" : "(?:" + alts.join("|") + ")");
      }
    });
    return new RegExp("(?<!\\w)" + out.join(" ") + "(?!\\w)");
  }

  /** F: chunks in a transcript: compiled regex, plus a gated 1-char Levenshtein fallback.
   *  `onlyCodes`: a Set of meaning codes, or null. */
  matchChunks(transcript, onlyCodes = null, allowFuzzy = true) {
    const text = LessonText.norm(transcript);
    const hits = [];
    for (const c of this.prodChunks) {
      if (onlyCodes != null && !Py.strings(c.meaning_codes).some((m) => onlyCodes.has(m))) continue;
      const cid = asString(c.chunk_id);
      if (cid == null) continue;
      const p = get(this.patterns, cid);
      const fn = get(this.fixedNorms, cid);
      if (p != null && p.test(text)) {
        hits.push(cid);
      } else if (allowFuzzy && fn != null && [...fn].length >= 4 && LessonText.fuzzyPhrasePresent(fn, text)) {
        hits.push(cid);
      }
    }
    return hits;
  }

  codesFor(chunkIds) {
    const codes = [];
    for (const cid of chunkIds) {
      for (const m of Py.strings(get(this.chunks, cid)?.meaning_codes)) if (!codes.includes(m)) codes.push(m);
    }
    return codes;
  }

  /** Tiers and items made from the buildup sequences, for content without `curriculum.items`.
   *  Returns [tiers, items]. */
  synthesizeCurriculum(sequences) {
    const tiers = [
      { tier: 1, id: "core_chunks", title: "Core Building Blocks", description: "Short high-frequency phrases.", target_complexity: 1 },
      { tier: 2, id: "overlapping_buildup", title: "Details & Follow-Ups", description: "Combining chunks cleanly.", target_complexity: 2 },
      { tier: 3, id: "slot_assembly", title: "Full Sentences", description: "Complete multi-chunk utterances.", target_complexity: 3 },
      { tier: 4, id: "repairs_and_complications", title: "Complications & Side Questions", description: "Handling surprises.", target_complexity: 3 },
    ];
    const items = [];
    sequences.forEach((seq, idx) => {
      const steps = asDicts(seq.steps);
      steps.forEach((st, si) => {
        const last = si === steps.length - 1;
        const tier = last ? 3 : (idx < 4 ? 1 : 2);
        const cids = Py.strings(st.chunk_ids);
        const stepStr = st.step !== undefined ? describe(st.step) : "None";
        items.push({
          id: `${this.key}:${asString(seq.sequence_id) ?? ""}:${stepStr}`,
          tier,
          complexity: last ? 3 : (cids.length <= 1 ? 1 : 2),
          kind: "prod",
          group: seq.title ?? null,
          prompt_en: st.prompt_en ?? null,
          target_es: st.target_es ?? null,
          chunk_ids: cids,
          meaning_codes: this.codesFor(cids),
          prerequisites: [],
          slot_variants: [],
          asr_steering: { expected: [st.target_es ?? null], boost_phrases: [], confusables: [] },
        });
      });
    });
    for (const bid of this.beatOrder) {
      const b = get(this.beats, bid);
      if (b == null || b.speaker !== "npc" || this.isSide(bid)) continue;
      const us = get(this.utts, bid);
      if (us == null || us.length === 0) continue;
      const u = us[0];
      const ann = get(this.annotated, asString(u.utt_id) ?? "") ?? {};
      const ix = get(this.beatIx, bid) ?? 0;
      items.push({
        id: `${this.key}:comp:${asString(u.utt_id) ?? ""}`,
        tier: Math.min(3, ix + 1),
        complexity: 1,
        kind: "comp",
        group: "Listen: " + (asString(this.interactions[ix].title) ?? ""),
        text_es: u.text_es ?? null,
        english_gloss: u.english_gloss ?? null,
        chunk_ids: ann.chunk_ids ?? [],
        meaning_codes: ann.meaning_codes ?? [],
        prerequisites: [],
        asr_steering: { expected: [u.english_gloss ?? null], boost_phrases: [], confusables: [] },
      });
    }
    return [tiers, items];
  }

  /** The item (or its slot variant `variantId`). Throws the Python KeyError for an unknown item. */
  getItemVariant(itemId, variantId = null) {
    const base = get(this.items, itemId);
    if (base == null) throw missing(itemId);
    if (variantId == null || variantId === "" || SRS.kind(base) !== "prod") return base;
    for (const v of asDicts(base.slot_variants)) {
      if (asString(v.variant_id) !== variantId) continue;
      const merged = { ...base };
      merged.active_variant_id = variantId;
      merged.prompt_en = v.prompt_en ?? null;
      merged.target_es = v.target_es ?? null;
      merged.slot_values = v.slot_values ?? {};
      merged.asr_steering = SRS.variantSteering(v, Py.dict(base.asr_steering) ?? {});
      if (Array.isArray(v.chunk_ids) && v.chunk_ids.length > 0) merged.chunk_ids = v.chunk_ids;
      return merged;
    }
    return base;
  }

  /** {"expected","confusables","boost_phrases","homophone_pairs"} for a drill. */
  steeringForItem(itemId, variantId = null) {
    const it = this.getItemVariant(itemId, variantId);
    const steer = Py.dict(it.asr_steering) ?? {};
    const expected = Py.strings(steer.expected);
    const prod = SRS.kind(it) === "prod";
    const t = asString(it.target_es);
    const g = asString(it.english_gloss);
    if (prod && t != null && t !== "" && !expected.includes(t)) {
      expected.unshift(t);
    } else if (["comp", "comp_q"].includes(SRS.kind(it)) && g != null && g !== "" && !expected.includes(g)) {
      expected.unshift(g);
    }
    const boost = Py.strings(steer.boost_phrases);
    if (prod) {
      for (const p of this.sceneBoostPhrases.slice(0, 25)) if (!boost.includes(p)) boost.push(p);
    }
    return {
      expected,
      confusables: Py.strings(steer.confusables),
      boost_phrases: boost,
      homophone_pairs: prod ? this.homophonePairs : [],
    };
  }

  lessonPayload(allCards, sharedChunks, store, now) {
    const card = (cid, tr) => allCards.get(new SRSCardKey(cid, tr));
    const reps = (cid, tr) => card(cid, tr)?.reps ?? 0;
    const used = new Set();
    for (const it of this.curriculumItems) for (const c of SRS.chunkIds(it)) used.add(c);
    for (const c of this.prodChunks) if (typeof c.chunk_id === "string") used.add(c.chunk_id);
    for (const c of this.recipeChunks) used.add(c);

    const chunksOut = {};
    let dueTotal = 0;
    for (const cid of used) {
      const c = get(this.chunks, cid);
      if (c == null) continue;
      const pm = SRS.cardMastery(card(cid, "p"), now, 2000);
      const cm = SRS.cardMastery(card(cid, "c"), now, 2500);
      chunksOut[cid] = {
        text_es: c.text_es ?? null,
        english: c.english ?? null,
        meaning_codes: c.meaning_codes ?? null,
        track: c.track ?? null,
        explainer_note: c.explainer_note ?? null,
        shared_cross_scene: sharedChunks.has(cid),
        fsrs_p: pm,
        fsrs_c: cm,
      };
      if (pm.due === true || cm.due === true) dueTotal += 1;
    }

    const meaningOut = {};
    for (const [code, m] of Object.entries(this.meaning)) {
      meaningOut[code] = {
        description: m.description ?? null,
        cross_scene: Py.truthy(m.cross_scene),
        fsrs_p: SRS.cardMastery(card(code, "p"), now, 2500),
        fsrs_c: SRS.cardMastery(card(code, "c"), now, 2500),
      };
    }

    const tierProgress = [];
    for (const t of this.tiers) {
      const tierNo = Py.int(t.tier);
      const tItems = this.curriculumItems.filter((it) => tierNo != null && SRS.tierOrNil(it) === tierNo);
      const tChunks = new Set();
      for (const it of tItems) if (SRS.kind(it) === "prod") for (const c of SRS.chunkIds(it)) tChunks.add(c);
      const list = [...tChunks];
      const row = { ...t };
      row.item_count = tItems.length;
      row.chunk_count = tChunks.size;
      row.practised = list.filter((c) => reps(c, "p") > 0).length;
      row.mastered = list.filter((c) => SRS.masteryScore(card(c, "p"), now) >= 70).length;
      row.due = list.filter((c) => { const k = card(c, "p"); return k != null && k.reps > 0 && now >= k.due; }).length;
      tierProgress.push(row);
    }

    const mini = this.interactions.slice(0, LessonScene.miniGoalInteractions);
    const transferredKnown = [...sharedChunks].filter((c) => has(this.chunks, c) && (reps(c, "p") > 0 || reps(c, "c") > 0)).length;
    const slotsOut = {};
    for (const [k, s] of Object.entries(this.slots)) {
      slotsOut[k] = Py.array(s.values).slice(0, 5).map((v) => Py.dict(v)?.es ?? null);
    }

    return {
      key: this.key,
      icon: this.icon,
      title: this.brief.title ?? null,
      setting: this.brief.setting ?? null,
      level: this.brief.learner_level ?? null,
      dialect: this.brief.production_dialect ?? null,
      goals: this.brief.learner_goals ?? null,
      mini_goal: {
        title: mini.map((ix) => asString(ix.title) ?? "").join(" → "),
        detail: mini.map((ix) => ix.summary ?? null),
      },
      tiers: tierProgress,
      items: this.curriculumItems,
      chunks: chunksOut,
      meaning: meaningOut,
      slots: slotsOut,
      micro_drills: store.getMicroDrills(this.key),
      due_total: dueTotal,
      transferred_known: transferredKnown,
      shared_chunk_count: [...sharedChunks].filter((c) => has(this.chunks, c)).length,
      stage_completions: store.getStageCompletions(),
      settings: store.getSettings(),
    };
  }
}

LessonScene.miniGoalInteractions = 2;

const isNode = typeof process !== "undefined" && process.versions?.node != null && typeof window === "undefined";

/** The scenes the app ships, in order, with the chunks shared across scenes. */
export class SceneLibrary {
  /** `contents`: the parsed scene files, by file name ("cafe.json" → object; a missing or failed one
   *  may be absent or an Error). `lexicon` null registers nothing. */
  constructor(contents, lexicon = LangLex.shared) {
    const order = [];
    const scenes = {};
    const errors = [];
    for (const def of SceneLibrary.sceneDefs) {
      const raw = get(contents ?? {}, def.file) ?? get(contents ?? {}, def.key);
      if (raw === undefined || raw === null) {
        errors.push(`${def.file}: The file “${def.file}” couldn’t be opened because there is no such file.`);
        continue;
      }
      if (raw instanceof Error) {
        errors.push(`${def.file}: ${raw.message}`);
        continue;
      }
      if (Py.dict(raw) == null) {
        errors.push(`${def.file}: not a JSON object`);
        continue;
      }
      scenes[def.key] = new LessonScene(def.key, raw, def.icon);
      order.push(def.key);
    }
    const counts = {};
    for (const k of order) for (const cid of Object.keys(scenes[k].chunks)) counts[cid] = (get(counts, cid) ?? 0) + 1;
    this.order = order;
    this.scenes = scenes;
    this.sharedChunks = new Set(Object.keys(counts).filter((k) => counts[k] > 1));
    this.errors = errors;
    if (lexicon != null) this.registerLexicons(lexicon);
  }

  /** Read every scene file from `contentURL` (a URL ending in "/", or under Node a folder path),
   *  at its root or in a Content/ folder, and build the library. */
  static async load(contentURL, lexicon = LangLex.shared) {
    const contents = {};
    const base = contentURL.endsWith("/") ? contentURL : contentURL + "/";
    const useFetch = !isNode || /^https?:/i.test(base);
    for (const def of SceneLibrary.sceneDefs) {
      const candidates = [base + def.file, base + "Content/" + def.file];
      let lastError = null;
      for (const url of candidates) {
        try {
          let text;
          if (useFetch) {
            const res = await fetch(url);
            if (!res.ok) throw new Error(`The file “${def.file}” couldn’t be opened because there is no such file.`);
            text = await res.text();
          } else {
            const fs = await import("node:fs/promises");
            text = await fs.readFile(url.startsWith("file:") ? new URL(url) : url, "utf8");
          }
          try {
            contents[def.file] = JSON.parse(text);
          } catch (e) {
            contents[def.file] = new Error(`The data couldn’t be read because it isn’t in the correct format. (${e.message})`);
          }
          lastError = null;
          break;
        } catch (e) {
          lastError = e;
        }
      }
      if (lastError != null && contents[def.file] === undefined) contents[def.file] = lastError instanceof Error ? lastError : new Error(String(lastError));
    }
    return new SceneLibrary(contents, lexicon);
  }

  get all() { return this.order.map((k) => this.scenes[k]).filter((x) => x != null); }

  /** Teach the ASR language lock every word the lessons use, per language. */
  registerLexicons(lex) {
    const esKeys = new Set(["text_es", "target_es", "expected_es", "boost_phrases", "npc_es", "accepted_es", "closing_es", "cue_es", "dialogue_es"]);
    const enKeys = new Set(["english_gloss", "english", "prompt_en", "npc_en", "closing_en", "answer_en", "accepted_en", "hint_en",
      "cue_en", "question_en"]);
    const es = [];
    const en = [];

    const strings = (v) => {
      if (typeof v === "string") return [v];
      if (Array.isArray(v)) return v.filter((x) => typeof x === "string");
      if (Py.dict(v) != null) return Object.keys(v); // iterating a dict yields its keys
      return [];
    };
    const walk = (node) => {
      if (Py.dict(node) != null) {
        for (const [k, v] of Object.entries(node)) {
          if (esKeys.has(k)) es.push(...strings(v));
          else if (enKeys.has(k)) en.push(...strings(v));
          else walk(v);
        }
      } else if (Array.isArray(node)) {
        for (const v of node) walk(v);
      }
    };
    for (const sc of this.all) {
      walk(sc.raw);
      const slots = Py.dict(sc.raw.slots);
      if (slots != null) {
        for (const vals of Object.values(slots)) if (Array.isArray(vals)) es.push(...vals.filter((x) => typeof x === "string"));
      }
      for (const it of [...sc.curriculumItems, ...sc.tapItems, ...sc.tapItems.map((t) => Py.dict(t.step2)).filter((x) => x != null)]) {
        const expected = Py.strings(Py.dict(it.asr_steering)?.expected);
        if (SRS.kind(it) === "prod") es.push(...expected);
        else en.push(...expected);
      }
    }
    lex.register("es", es);
    lex.register("en", en);
  }
}

SceneLibrary.sceneDefs = [
  { key: "cafe", file: "cafe.json", icon: "☕" },
  { key: "restaurant", file: "restaurant.json", icon: "🍽️" },
];

