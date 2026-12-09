// FSRS-6 (21 default weights, power-law forgetting curve, same-day stability update, target
// retention 0.90) on independent production ("p") / comprehension ("c") traces per global node,
// task-load weighting, the onset-latency automaticity cap and the guided session plan.
// The activity feed lives in Pacing.js. Items stay plain objects because they flow straight to
// the views.

import { Py } from "./LocalSupport.js";

/** A card's key: one node on one trace. Compared by value (see `SRSCards`). */
export class SRSCardKey {
  constructor(node, trace) {
    this.node = node;
    this.trace = trace;
  }

  /** The value the key is compared by. */
  toString() {
    return `${this.node}\u0000${this.trace}`;
  }

  static from(s) {
    const i = s.lastIndexOf("\u0000");
    return new SRSCardKey(s.slice(0, i), s.slice(i + 1));
  }
}

const keyString = (k) => (typeof k === "string" ? k : `${k.node}\u0000${k.trace}`);

/** A Map keyed by `SRSCardKey` that compares keys by value: `get(new SRSCardKey(n, t))` finds the
 *  entry set under any equal key. Iteration yields `[SRSCardKey, value]`. */
export class SRSKeyMap extends Map {
  get(k) { return super.get(keyString(k)); }
  set(k, v) { return super.set(keyString(k), v); }
  has(k) { return super.has(keyString(k)); }
  delete(k) { return super.delete(keyString(k)); }
  *keys() { for (const k of super.keys()) yield SRSCardKey.from(k); }
  *entries() { for (const [k, v] of super.entries()) yield [SRSCardKey.from(k), v]; }
  [Symbol.iterator]() { return this.entries(); }
  forEach(fn, thisArg) { for (const [k, v] of this.entries()) fn.call(thisArg, v, k, this); }
}

/** `[SRSCardKey: SRSCard]`: every card, by node and trace. */
export class SRSCards extends SRSKeyMap {}

/** One FSRS card (a row of `fsrs_cards`). A value: copy it before changing a shared one. */
export class SRSCard {
  constructor(nodeId, trace) {
    this.nodeId = nodeId;
    this.trace = trace;
    this.stability = 0.0;
    this.difficulty = 5.0;
    this.reps = 0;
    this.lapses = 0;
    this.lastReview = 0.0;
    this.due = 0.0;
    this.state = "new";
    this.medianOnsetMs = null;
    this.onsetSamples = [];
    this.lastRating = null;
  }

  /** An independent copy (a Swift struct assignment). */
  copy() {
    const c = Object.assign(new SRSCard(this.nodeId, this.trace), this);
    c.onsetSamples = [...this.onsetSamples];
    return c;
  }

  get dict() {
    return {
      node_id: this.nodeId, trace: this.trace, stability: this.stability, difficulty: this.difficulty, reps: this.reps,
      lapses: this.lapses, last_review: this.lastReview, due: this.due, state: this.state,
      median_onset_ms: this.medianOnsetMs ?? null, onset_samples: [...this.onsetSamples],
      last_rating: this.lastRating ?? null,
    };
  }
}

// Lexicographic order of two Int lists.
function lexLess(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] < b[i];
  return a.length < b.length;
}

export class SRS {
  /** Task-load weights: complexity 1/2/3, roleplay ("mini"/"full"). */
  static loadWeight(complexity) {
    switch (complexity) {
      case 1: return 0.6;
      case 2: return 0.85;
      case 3: return 1.0;
      default: return null;
    }
  }

  /** Automaticity onset thresholds (ms) by complexity. */
  static onsetThresholdMs(complexity) {
    switch (complexity) {
      case 1: return 2000;
      case 2: return 2500;
      case 3: return 3000;
      default: return null;
    }
  }

  static clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

  static retrievability(elapsedDays, stability) {
    if (stability <= 0.0) return 0.0;
    if (elapsedDays <= 0.0) return 1.0;
    return Math.pow(1.0 + SRS.factor * elapsedDays / stability, SRS.decay);
  }

  static nextIntervalDays(stability, desired = SRS.desiredRetention) {
    if (stability <= 0.0) return 0.0;
    const raw = (stability / SRS.factor) * (Math.pow(desired, 1.0 / SRS.decay) - 1.0);
    return Math.max(0.05, Math.min(3650.0, raw));
  }

  static initialDifficulty(rating) {
    return SRS.clamp(SRS.W[4] - Math.exp(SRS.W[5] * (rating - 1)) + 1.0, 1.0, 10.0);
  }

  static initialStability(rating) { return Math.max(0.1, SRS.W[rating - 1]); }

  static newCard(nodeId, trace) { return new SRSCard(nodeId, trace); }

  /** One FSRS-6 review with task-load weighting and onset tracking. Returns a new card. */
  static reviewCard(card, rating, now, loadWeight = 1.0, onsetMs = null) {
    const w = SRS.W;
    rating = Math.trunc(SRS.clamp(rating, SRS.again, SRS.easy));
    const out = card.copy();
    const reps = card.reps;
    let lapses = card.lapses;
    const sOld = card.stability;
    const dOld = card.difficulty;
    const lastRev = card.lastReview;
    let dNew, sNew, state;

    if (reps === 0 || sOld <= 0.0) {
      dNew = SRS.initialDifficulty(rating);
      const sBase = SRS.initialStability(rating);
      sNew = Math.max(0.1, sBase * SRS.clamp(loadWeight, 0.3, 1.5));
      if (rating === SRS.again) {
        lapses += 1;
        state = "learning";
      } else {
        state = rating >= SRS.good ? "review" : "learning";
      }
    } else {
      const elapsedDays = Math.max(0.0, (now - lastRev) / SRS.secondsPerDay);
      const r = SRS.retrievability(elapsedDays, sOld);

      const deltaD = -w[6] * (rating - 3);
      const dLin = dOld + deltaD * ((10.0 - dOld) / 9.0);
      const d0Easy = SRS.initialDifficulty(SRS.easy);
      dNew = SRS.clamp(w[7] * d0Easy + (1.0 - w[7]) * dLin, 1.0, 10.0);

      if (elapsedDays < 1.0) {
        const sRaw = sOld * Math.exp(w[17] * ((rating - 3) + w[18])) * Math.pow(sOld, -w[19]);
        if (rating === SRS.again) {
          lapses += 1;
          sNew = Math.max(0.1, Math.min(sOld * 0.65, sRaw));
          state = "relearning";
        } else {
          const gain = Math.max(0.0, sRaw - sOld) * SRS.clamp(loadWeight, 0.3, 1.5);
          sNew = sRaw >= sOld ? Math.max(0.1, sOld + gain) : Math.max(0.1, sRaw);
          state = "review";
        }
      } else if (rating === SRS.again) {
        lapses += 1;
        const sForget = w[11] * Math.pow(dNew, -w[12]) * (Math.pow(sOld + 1.0, w[13]) - 1.0) * Math.exp(w[14] * (1.0 - r));
        sNew = Math.max(0.1, Math.min(sOld, sForget));
        state = "relearning";
      } else {
        const hardPen = rating === SRS.hard ? w[15] : 1.0;
        const easyBon = rating === SRS.easy ? w[16] : 1.0;
        const sInc = Math.exp(w[8]) * (11.0 - dNew) * Math.pow(sOld, -w[9]) * (Math.exp(w[10] * (1.0 - r)) - 1.0) * hardPen * easyBon;
        sNew = Math.max(0.1, sOld * (1.0 + sInc * SRS.clamp(loadWeight, 0.3, 1.5)));
        state = "review";
      }
    }

    let intervalS;
    if (rating === SRS.again) {
      intervalS = 600.0;
    } else if (rating === SRS.hard && reps === 0) {
      intervalS = 1800.0;
    } else {
      intervalS = SRS.nextIntervalDays(sNew) * SRS.secondsPerDay;
    }

    let samples = [...card.onsetSamples];
    if (onsetMs != null && onsetMs >= 0 && rating >= SRS.hard) {
      samples.push(Math.trunc(onsetMs));
      samples = samples.slice(-5);
    }
    const medOnset = samples.length === 0 ? card.medianOnsetMs : [...samples].sort((a, b) => a - b)[Math.trunc(samples.length / 2)];

    out.stability = Py.round(sNew, 4);
    out.difficulty = Py.round(dNew, 4);
    out.reps = reps + 1;
    out.lapses = lapses;
    out.lastReview = now;
    out.due = now + intervalS;
    out.state = state;
    out.onsetSamples = samples;
    out.medianOnsetMs = medOnset;
    out.lastRating = rating;
    return out;
  }

  /** 0..100 mastery score, retrievability, due state and the automaticity cap. */
  static cardMastery(card, now, onsetThresholdMs = 2500) {
    if (card == null || card.reps === 0 || !(card.stability > 0.0)) {
      return {
        score: 0, retrievability: 0.0, stability_days: 0.0, difficulty: 5.0, due: false,
        overdue_days: 0.0, state: "new", reps: 0, lapses: 0, median_onset_ms: null,
        automaticity_capped: false,
      };
    }
    const s = card.stability;
    const elapsedDays = Math.max(0.0, (now - card.lastReview) / SRS.secondsPerDay);
    const r = SRS.retrievability(elapsedDays, s);
    const dueTs = card.due;
    const isDue = now >= dueTs;
    const overdueDays = isDue ? Math.max(0.0, (now - dueTs) / SRS.secondsPerDay) : 0.0;

    const stabFactor = 1.0 - Math.exp(-s / 10.0);
    let rawScore = 100.0 * stabFactor * (0.35 + 0.65 * r);
    if (card.reps > 0 && (card.lastRating ?? 1) >= SRS.hard) {
      rawScore = Math.max(rawScore, 18.0 * r);
    }
    let capped = false;
    if (card.trace === "p" && card.medianOnsetMs != null && card.medianOnsetMs > onsetThresholdMs && rawScore > 80.0) {
      rawScore = 80.0;
      capped = true;
    }
    return {
      score: Py.roundInt(SRS.clamp(rawScore, 0.0, 100.0)),
      retrievability: Py.round(r, 3),
      stability_days: Py.round(s, 2),
      difficulty: Py.round(card.difficulty, 2),
      due: isDue,
      overdue_days: Py.round(overdueDays, 2),
      state: card.state,
      reps: card.reps,
      lapses: card.lapses,
      median_onset_ms: card.medianOnsetMs ?? null,
      automaticity_capped: capped,
    };
  }

  static masteryScore(card, now, onsetThresholdMs = 2500) {
    const s = SRS.cardMastery(card, now, onsetThresholdMs).score;
    return typeof s === "number" ? s : 0;
  }

  /** Drill verdict + speech-onset latency → FSRS rating (1..4). */
  static ratingFromGrade(verdict, onsetMs, thresholdMs, partial = false) {
    if (verdict === "red") return SRS.again;
    if (verdict === "yellow" || partial) return SRS.hard;
    if (onsetMs != null && onsetMs <= Math.trunc(thresholdMs * 0.65)) return SRS.easy;
    if (onsetMs != null && onsetMs > Math.trunc(thresholdMs * 1.4)) return SRS.hard;
    return SRS.good;
  }

  // MARK: item accessors (plain-object curriculum items)

  static id(it) { return typeof it?.id === "string" ? it.id : ""; }
  static kind(it) { return typeof it?.kind === "string" ? it.kind : ""; }
  static chunkIds(it) { return Py.strings(it?.chunk_ids); }
  static meaningCodes(it) { return Py.strings(it?.meaning_codes); }
  static prerequisites(it) { return Py.strings(it?.prerequisites); }
  /** it.get("tier", 1) */
  static tier(it) { return Py.int(it?.tier) ?? 1; }
  /** it.get("tier") (null when absent) */
  static tierOrNil(it) { return Py.int(it?.tier); }
  static complexity(it) { return Py.int(it?.complexity) ?? 1; }

  static trace(it) { return SRS.kind(it) === "prod" ? "p" : "c"; }

  static reps(cards, node, tr) { return cards.get(new SRSCardKey(node, tr))?.reps ?? 0; }

  static lexLess(a, b) { return lexLess(a, b); }

  // MARK: session plan

  static buildSessionPlan(sceneItems, cards, microDrillChunks, mode = "guided", tierFilter = null,
    reviewsDoneToday = 0, maxItems = 12, now) {
    const K = (node, tr) => `${node}\u0000${tr}`;
    const cardAt = (k) => cards.get(k);
    const nodeKeys = (it) => {
      const tr = SRS.trace(it);
      return [...SRS.chunkIds(it).map((c) => K(c, tr)), ...SRS.meaningCodes(it).map((c) => K(c, tr))];
    };
    const isChunkKnown = (cid) => {
      const c = cardAt(K(cid, "p"));
      if (!c) return false;
      return c.reps > 0 && (c.lastRating ?? 1) >= SRS.hard;
    };
    const isDue = (k) => {
      const c = cardAt(k);
      if (!c) return false;
      return c.reps > 0 && now >= c.due;
    };
    const isUnseen = (it) => {
      const tr = SRS.trace(it);
      const cids = SRS.chunkIds(it);
      if (cids.length === 0) return true;
      return cids.some((c) => { const card = cardAt(K(c, tr)); return card == null || card.reps === 0; });
    };
    const prereqsMet = (it, introduced) => {
      for (const pre of SRS.prerequisites(it)) if (!isChunkKnown(pre) && !introduced.has(pre)) return false;
      return true;
    };
    const common = (items) => ({
      mode,
      items,
      due_count: SRS.countDueNodes(sceneItems, cards, now),
      review_cap_remaining: Math.max(0, SRS.dailyReviewCap - reviewsDoneToday),
      micro_drill_count: microDrillChunks.length,
      ready_for_mini_goal: SRS.checkMiniGoalReady(sceneItems, cards),
      ready_for_roleplay: SRS.checkRoleplayReady(sceneItems, cards),
    });

    if (mode === "tier" && tierFilter != null) {
      const tf = tierFilter;
      const chosen = sceneItems.filter((it) => SRS.tierOrNil(it) === tf).map((it) => SRS.selectVariant(it, cards, `Tier ${tf}`));
      const out = common(chosen);
      out.tier = tf;
      return out;
    }

    if (mode === "comp_burst") {
      const pool = sceneItems.filter((it) => SRS.kind(it) === "comp");
      const keyed = pool.map((it) => {
        const k0 = nodeKeys(it).some(isDue) ? 0 : (isUnseen(it) ? 1 : 2);
        return [[k0, SRS.tier(it)], it];
      });
      const sorted = SRS.stableSorted(keyed, (a, b) => lexLess(a[0], b[0])).map((x) => x[1]);
      return common(sorted.slice(0, 8).map((it) => SRS.selectVariant(it, cards, "Comprehension burst")));
    }

    // Guided: micro-drills, composite-first due reviews, new items simple -> complex, comp pacing
    const selectedProd = [];
    const selectedComp = [];
    const usedIds = new Set();
    const introducedChunks = new Set();
    const budgetReviews = Math.max(0, SRS.dailyReviewCap - reviewsDoneToday);

    const prodPool = sceneItems.filter((it) => SRS.kind(it) === "prod");
    const compPool = sceneItems.filter((it) => SRS.kind(it) === "comp");

    const microSet = new Set(microDrillChunks);
    if (microSet.size > 0) {
      const cands = prodPool.filter((it) => SRS.chunkIds(it).some((c) => microSet.has(c)));
      const keyed = cands.map((it) => [[SRS.complexity(it), -new Set(SRS.chunkIds(it).filter((c) => microSet.has(c))).size], it]);
      for (const it of SRS.stableSorted(keyed, (a, b) => lexLess(a[0], b[0])).slice(0, 3).map((x) => x[1])) {
        if (usedIds.has(SRS.id(it))) continue;
        usedIds.add(SRS.id(it));
        for (const c of SRS.chunkIds(it)) introducedChunks.add(c);
        selectedProd.push(SRS.selectVariant(it, cards, "Post-roleplay micro-drill"));
      }
    }

    const dueProdNodes = new Set();
    for (const it of prodPool) for (const k of nodeKeys(it)) if (isDue(k)) dueProdNodes.add(k);
    const coveredDue = new Set();
    let reviewsPicked = 0;
    const maxReviews = Math.min(budgetReviews, 5);
    const remainingDue = () => new Set([...dueProdNodes].filter((k) => !coveredDue.has(k)));

    while (remainingDue().size > 0 && reviewsPicked < maxReviews) {
      const remaining = remainingDue();
      let bestIt = null;
      let bestScore = [0, 0, 0];
      for (const it of prodPool) {
        if (usedIds.has(SRS.id(it))) continue;
        const hit = new Set(nodeKeys(it).filter((k) => remaining.has(k)));
        if (hit.size === 0) continue;
        const compositeBonus = SRS.chunkIds(it).length >= 2 ? 1 : 0;
        const cand = [hit.size, compositeBonus, -SRS.tier(it)];
        if (lexLess(bestScore, cand)) {
          bestScore = cand;
          bestIt = it;
        }
      }
      if (bestIt == null) break;
      const best = bestIt;
      usedIds.add(SRS.id(best));
      for (const k of nodeKeys(best)) if (remaining.has(k)) coveredDue.add(k);
      for (const c of SRS.chunkIds(best)) introducedChunks.add(c);
      const n = bestScore[0];
      const label = n > 1 ? `FSRS review · refreshes ${n} due` : "FSRS due review";
      selectedProd.push(SRS.selectVariant(best, cards, label));
      reviewsPicked += 1;
    }

    const targetProd = Math.max(6, maxItems - 3);
    const orderedProd = SRS.stableSorted(prodPool.map((it) => [[SRS.tier(it), SRS.complexity(it)], it]), (a, b) => lexLess(a[0], b[0])).map((x) => x[1]);
    for (let pass = 0; pass < 2; pass++) {
      for (const it of orderedProd) {
        if (selectedProd.length >= targetProd) break;
        if (usedIds.has(SRS.id(it))) continue;
        if (pass === 0 && !isUnseen(it)) continue;
        if (!prereqsMet(it, introducedChunks)) continue;
        usedIds.add(SRS.id(it));
        for (const c of SRS.chunkIds(it)) introducedChunks.add(c);
        const t = SRS.tier(it);
        const reason = isUnseen(it) ? `New · Tier ${t}` : `Reinforce · Tier ${t}`;
        selectedProd.push(SRS.selectVariant(it, cards, reason));
      }
    }

    const activeMaxTier = selectedProd.length ? Math.max(...selectedProd.map((it) => SRS.tier(it))) : 1;
    const compRanked = SRS.stableSorted(compPool.map((it) => [
      [
        nodeKeys(it).some(isDue) ? 0 : 1,
        SRS.tier(it) <= activeMaxTier ? 0 : 1,
        isUnseen(it) ? 0 : 1,
        SRS.tier(it),
      ],
      it,
    ]), (a, b) => lexLess(a[0], b[0])).map((x) => x[1]);
    const targetComp = Math.min(compRanked.length, Math.max(2, Math.trunc(selectedProd.length / 3)));
    for (const it of compRanked.slice(0, targetComp)) {
      const dueC = nodeKeys(it).some(isDue);
      selectedComp.push(SRS.selectVariant(it, cards, dueC ? "FSRS listening review" : "Fast listening win"));
    }

    const interleaved = [];
    let cIdx = 0;
    selectedProd.forEach((p, pIdx) => {
      interleaved.push(p);
      if ((pIdx + 1) % 3 === 0 && cIdx < selectedComp.length) {
        interleaved.push(selectedComp[cIdx]);
        cIdx += 1;
      }
    });
    while (cIdx < selectedComp.length && interleaved.length < maxItems) {
      interleaved.push(selectedComp[cIdx]);
      cIdx += 1;
    }
    return common(Py.head(interleaved, maxItems));
  }

  /** Python's list.sort(key=...) is stable. `less(a, b)` → Bool. */
  static stableSorted(xs, less) {
    return xs.map((element, offset) => ({ element, offset })).sort((a, b) => {
      if (less(a.element, b.element)) return -1;
      if (less(b.element, a.element)) return 1;
      return a.offset - b.offset;
    }).map((x) => x.element);
  }

  /** Rotate the slot variant of a templated prod item by total reps so reviews stay fresh. */
  static selectVariant(item, cards, reason) {
    const out = { ...item };
    out.schedule_reason = reason;
    const variants = Py.array(item.slot_variants).filter((v) => Py.dict(v) != null);
    if (variants.length > 0 && SRS.kind(item) === "prod") {
      const totalReps = SRS.chunkIds(item).reduce((acc, c) => acc + SRS.reps(cards, c, "p"), 0);
      const chosen = variants[totalReps % variants.length];
      out.active_variant_id = chosen.variant_id ?? null;
      out.prompt_en = chosen.prompt_en ?? null;
      out.target_es = chosen.target_es ?? null;
      out.slot_values = chosen.slot_values ?? {};
      const baseSteer = Py.dict(item.asr_steering) ?? {};
      out.asr_steering = SRS.variantSteering(chosen, baseSteer);
    }
    return out;
  }

  /** `v.get("expected_es") or base.get("expected") or [v["target_es"]]` etc. */
  static variantSteering(v, baseSteer) {
    const orList = (...xs) => {
      for (const x of xs) if (Py.truthy(x)) return x;
      return null;
    };
    return {
      expected: orList(v.expected_es, baseSteer.expected) ?? [v.target_es ?? null],
      boost_phrases: orList(baseSteer.boost_phrases) ?? [],
      confusables: orList(v.confusables, baseSteer.confusables) ?? [],
    };
  }

  static countDueNodes(sceneItems, cards, now) {
    const keys = new Set();
    for (const it of sceneItems) {
      const tr = SRS.trace(it);
      for (const cid of SRS.chunkIds(it)) keys.add(`${cid}\u0000${tr}`);
    }
    let n = 0;
    for (const k of keys) {
      const c = cards.get(k);
      if (c && c.reps > 0 && now >= c.due) n += 1;
    }
    return n;
  }

  static checkMiniGoalReady(sceneItems, cards) {
    const t1 = new Set();
    for (const it of sceneItems) if (SRS.kind(it) === "prod" && SRS.tierOrNil(it) === 1) for (const c of SRS.chunkIds(it)) t1.add(c);
    if (t1.size === 0) return true;
    const known = [...t1].filter((c) => SRS.reps(cards, c, "p") > 0).length;
    return known / t1.size >= 0.70;
  }

  static checkRoleplayReady(sceneItems, cards) {
    const core = new Set();
    for (const it of sceneItems) if (SRS.kind(it) === "prod" && SRS.tier(it) <= 2) for (const c of SRS.chunkIds(it)) core.add(c);
    if (core.size === 0) return true;
    const known = [...core].filter((c) => SRS.reps(cards, c, "p") > 0).length;
    return known / core.size >= 0.65;
  }
}

// Official open-spaced-repetition FSRS-6 default parameters (w0..w20)
SRS.W = [
  0.212, 1.2931, 2.3065, 8.2956,
  6.4133, 0.8334, 3.0194, 0.001,
  1.8722, 0.1666, 0.796, 1.4835,
  0.0614, 0.2629, 1.6483, 0.6014,
  1.8729, 0.5425, 0.0912, 0.0658,
  0.1542,
];
SRS.desiredRetention = 0.90;
SRS.decay = -SRS.W[20];
SRS.factor = Math.pow(0.9, 1.0 / SRS.decay) - 1.0; // R(t=S, S) == 0.90
SRS.secondsPerDay = 86400.0;
SRS.again = 1;
SRS.hard = 2;
SRS.good = 3;
SRS.easy = 4;
SRS.roleplayLoadWeight = 1.3;
SRS.roleplayOnsetThresholdMs = 3000;
SRS.dailyReviewCap = 20;
