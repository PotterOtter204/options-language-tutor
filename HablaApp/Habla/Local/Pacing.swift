import Foundation

// Pacing: what the learner practises next, and how hard it is allowed to be.
//
// Every chunk (a phrase, a frame with a slot, or a slot filler) has its own intro card (one that is
// only ever heard gets a card to read and hear, never to say), its own FSRS cards and a tier per skill (speaking "p", listening "c"). A chunk costs its complexity times
// its tier's multiplier; an activity's load is the sum of its chunks' costs plus a joining cost
// per extra chunk, all times a task factor. Each activity is the practice sentence closest to the
// learner's budget from below, so sentences grow as their parts are mastered. The budget follows
// the learner's success rate (`adjust`), and a cap on chunks still being learned paces new material.
// FSRS (SRS.swift) still decides when a chunk is due; this file decides what it is practised with.

enum ChunkTier: Int, Comparable, CaseIterable {
    case untouched = 0, active, familiar, solid, automatic

    static func < (a: ChunkTier, b: ChunkTier) -> Bool { a.rawValue < b.rawValue }

    var label: String { ["Untouched", "Active", "Familiar", "Solid", "Automatic"][rawValue] }

    /// The share of its complexity a chunk still costs. Untouched chunks never appear in a drill;
    /// in a conversation they are charged extra, so they stay possible but unlikely.
    var multiplier: Double { [1.5, 1.0, 0.6, 0.3, 0.1][rawValue] }

    var lower: ChunkTier { ChunkTier(rawValue: max(ChunkTier.active.rawValue, rawValue - 1)) ?? .active }
}

/// What the learner has shown with one chunk in one skill (a row of `chunk_stats`).
struct ChunkStat {
    var nodeId: String
    var trace: String
    var tier: ChunkTier = .untouched
    /// Unaided successes (a nudge or a "nearly" counts half).
    var successes: Double = 0
    var successDays: Int = 0
    var lastSuccessDay: String = ""
    /// Clean successes since the last miss.
    var streak: Int = 0
    var inSentence: Int = 0
    var inConversation: Int = 0
    var attempts: Int = 0
    var updatedAt: Double = 0

    init(nodeId: String, trace: String) {
        self.nodeId = nodeId
        self.trace = trace
    }
}

typealias ChunkStats = [SRSCardKey: ChunkStat]

/// The fixed facts about a chunk, from the content.
struct ChunkMeta {
    let id: String
    let text: String
    let english: String
    let complexity: Int
    /// frame · filler · phrase
    let kind: String
    let cognate: Bool
    /// The learner is asked to say it (track `prod_and_comp`); otherwise it is only ever heard.
    let speakable: Bool
    /// Slots named in the text.
    let slots: [String]
    /// Slots this chunk can fill.
    let fills: [String]
    /// The meanings it expresses (dialect variants of one phrasing share them).
    let codes: [String]

    var primaryTrace: String { speakable ? "p" : "c" }
    /// A filler an English speaker already recognises needs no intro card.
    var startsFamiliar: Bool { kind == "filler" && cognate }

    init(id: String, raw: [String: Any]) {
        self.id = id
        text = (raw["text_es"] as? String) ?? ""
        english = (raw["english"] as? String) ?? ""
        let parts = LessonText.splitSlots(text)
        slots = parts.enumerated().filter { $0.offset % 2 == 1 }.map(\.element)
        fills = Py.strings(raw["slot_ids"])
        codes = Py.strings(raw["meaning_codes"])
        kind = (raw["kind"] as? String) ?? (slots.isEmpty ? "phrase" : "frame")
        cognate = Py.truthy(raw["cognate"])
        speakable = (raw["track"] as? String) == "prod_and_comp"
        if let c = Py.int(raw["complexity"]) {
            complexity = max(1, min(5, c))
        } else {
            // Content that has not been re-cut: the same formula the content tool uses
            let fixed = parts.enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined(separator: " ")
            let words = LessonText.norm(fixed).split(separator: " ").count
            let base = words <= 2 ? 1 : words <= 4 ? 2 : words <= 6 ? 3 : words <= 9 ? 4 : 5
            complexity = max(1, min(5, base + (slots.isEmpty ? 0 : 1)))
        }
    }
}

/// One thing that can be practised: a curriculum item, or one slot variant of it.
struct Recipe {
    let index: Int
    let itemId: String
    let variantId: String?
    let speak: Bool
    /// Every chunk the line uses, in order.
    let chunks: [String]
    let text: String
    /// 0 authored lesson item · 1 generated chunk drill · 2 a line from the conversation
    let source: Int

    var trace: String { speak ? "p" : "c" }
}

/// The learner's state, read-only, for costing and choosing.
struct Learner {
    let metas: [String: ChunkMeta]
    /// The frame chunks that take each slot.
    let frames: [String: [String]]
    /// Chunks that some drill, in any scene, practises.
    let drillable: Set<String>
    let cards: SRSCards
    let stats: ChunkStats
    var introduced: Set<String>
    let now: Double
    /// How many times a new phrase to say is practised on its own before it goes into full lines:
    /// one, or two for a learner who is finding it hard (`Pacing.soloNeed`).
    var soloNeed = 1

    static func frames(_ metas: [String: ChunkMeta]) -> [String: [String]] {
        var out: [String: [String]] = [:]
        for m in metas.values { for slot in m.slots { out[slot, default: []].append(m.id) } }
        return out
    }

    private func recorded(_ cid: String, _ trace: String) -> ChunkTier {
        var t = stats[SRSCardKey(cid, trace)]?.tier ?? .untouched
        if t == .untouched {
            if (cards[SRSCardKey(cid, trace)]?.reps ?? 0) > 0 { t = .active }
            if introduced.contains(cid), trace == "c" || (metas[cid]?.speakable ?? true) { t = .active }
        }
        return t
    }

    private func stored(_ cid: String, _ trace: String) -> ChunkTier {
        let t = recorded(cid, trace)
        guard t < .familiar, let m = metas[cid], m.startsFamiliar else { return t }
        // A word the learner already recognises counts as Familiar, but only once it has been
        // mentioned: on the intro card of a frame that takes it
        let mentioned = t >= .active || m.fills.contains { slot in
            (frames[slot] ?? []).contains { recorded($0, trace) >= .active || (trace == "c" && recorded($0, "p") >= .active) }
        }
        return mentioned ? .familiar : t
    }

    /// The chunk's tier in a skill, for eligibility: being able to say a chunk includes
    /// understanding it, so a chunk the learner can say is safe for a character to say.
    func tier(_ cid: String, _ trace: String) -> ChunkTier {
        trace == "c" ? max(stored(cid, "c"), stored(cid, "p")) : stored(cid, "p")
    }

    /// The tier the skill has earned on its own: "c" only rises with real listening passes.
    func ownTier(_ cid: String, _ trace: String) -> ChunkTier { stored(cid, trace) }

    func known(_ cid: String, _ trace: String) -> Bool { tier(cid, trace) >= .active }

    /// A phrase the learner can say, past its first drills, whose listening has not kept up: it has
    /// never been understood on its own, or its own "c" tier is below its "p" tier.
    func compLag(_ cid: String) -> Bool {
        guard let m = metas[cid], m.speakable, known(cid, "p"), !fresh(cid, "p") else { return false }
        if (stats[SRSCardKey(cid, "c")]?.successes ?? 0) <= 0 { return true }
        return ownTier(cid, "c") < ownTier(cid, "p")
    }

    /// The learner can follow `cid` when a character says it: something to say must be known; a
    /// phrase only ever heard may also be a variant of one they know (a meaning they already follow).
    func hearable(_ cid: String) -> Bool {
        guard let m = metas[cid] else { return true }
        if known(cid, "c") { return true }
        if m.speakable || m.codes.isEmpty { return false }
        return metas.values.contains { o in
            o.id != cid && !o.codes.isEmpty && !Set(o.codes).isDisjoint(with: m.codes) && known(o.id, "c")
        }
    }

    func successes(_ cid: String, _ trace: String) -> Double {
        let own = stats[SRSCardKey(cid, trace)]?.successes ?? 0
        return trace == "c" ? own + (stats[SRSCardKey(cid, "p")]?.successes ?? 0) : own
    }

    /// Drills on its own a new chunk gets first: `soloNeed` for something to say, one for something only heard.
    func solos(_ cid: String) -> Int { (metas[cid]?.speakable ?? true) ? soloNeed : 1 }

    /// Just introduced: still to be practised on its own (a "nearly" on the last one is enough).
    func fresh(_ cid: String, _ trace: String) -> Bool {
        tier(cid, trace) == .active && successes(cid, trace) < Double(solos(cid)) - 0.5
    }

    /// How close to the real thing a phrase the learner says may be practised:
    /// 0 on its own (just introduced) · 1 in a full line · 2 as a reply to the character ·
    /// 3 in a scripted exchange. One clean answer moves it up a rung; a miss sends it back to 1
    /// (a Familiar phrase drops a tier on a miss, so it comes back to the streak as well).
    func rung(_ cid: String) -> Int {
        guard metas[cid] != nil else { return 3 }
        guard known(cid, "p") else { return -1 }
        if fresh(cid, "p") { return 0 }
        if tier(cid, "p") >= .familiar { return 3 }
        let streak = stats[SRSCardKey(cid, "p")]?.streak ?? 0
        return min(3, max(1, streak - (soloNeed - 1)))
    }

    /// The rung a line can be practised at: that of its least practised phrase.
    func rung(of chunks: [String]) -> Int { chunks.map(rung).min() ?? 3 }

    /// Past its first drills and practised enough to be used in a scripted conversation: two
    /// unaided successes, or Familiar already.
    func settled(_ cid: String, _ trace: String) -> Bool {
        known(cid, trace) && !fresh(cid, trace) && (successes(cid, trace) >= 2 || tier(cid, trace) >= .familiar)
    }

    func due(_ cid: String, _ trace: String) -> Bool {
        guard let c = cards[SRSCardKey(cid, trace)] else { return false }
        return c.reps > 0 && now >= c.due
    }

    func retrievability(_ cid: String, _ trace: String) -> Double {
        guard let c = cards[SRSCardKey(cid, trace)], c.reps > 0 else { return 0 }
        return SRS.retrievability(max(0, (now - c.lastReview) / SRS.secondsPerDay), c.stability)
    }

    /// The tier a chunk is charged at: one lower while it is badly overdue.
    func costTier(_ cid: String, _ trace: String) -> ChunkTier {
        let t = tier(cid, trace)
        guard t > .active else { return t }
        let source = trace == "c" && stored(cid, "p") > stored(cid, "c") ? "p" : trace
        guard let c = cards[SRSCardKey(cid, source)], c.reps > 0 else { return t }
        return retrievability(cid, source) < Pacing.overdueBelow ? t.lower : t
    }

    /// What the chunk costs this learner in this skill.
    func cost(_ cid: String, _ trace: String) -> Double {
        guard let m = metas[cid] else { return 0 }
        let t = costTier(cid, trace)
        var c = Double(m.complexity) * t.multiplier
        if t != .untouched, let card = cards[SRSCardKey(cid, trace)], card.reps > 0 {
            // A chunk that keeps being missed costs more than its base
            c *= min(1.4, 1.0 + 0.08 * max(0.0, card.difficulty - 4.5))
        }
        return c
    }

    func load(_ chunks: [String], _ trace: String, factor: Double) -> Double {
        let real = chunks.filter { metas[$0] != nil }
        return factor * (real.reduce(0.0) { $0 + cost($1, trace) } + Pacing.join * Double(max(0, real.count - 1)))
    }
}

enum Pacing {
    // Task factors and the cost of joining chunks into one line
    static let listen = 0.6, translate = 1.0, reply = 1.2, talk = 1.4
    static let join = 0.5

    static let defaultBudget = 4.0, minBudget = 3.0, maxBudget = 14.0
    /// How far one success raises the budget; a miss lowers it by step * p / (1 - p), which settles
    /// the success rate on near-budget activities at p.
    static let step = 0.12
    /// A chunk's first drill is on its own; a learner whose recent answers fall under this share
    /// right gets two (setting `solo_practice`: auto · one · two).
    static let strugglingBelow = 0.9
    static let accuracyWindow = 20
    static func soloNeed(_ setting: Any?, recentAccuracy: Double?) -> Int {
        switch (setting as? String) ?? "auto" {
        case "one": return 1
        case "two": return 2
        default: return (recentAccuracy ?? 1) < strugglingBelow ? 2 : 1
        }
    }
    /// Scripted exchanges per batch, and how many of the batch's places each takes.
    static let exchangesPerBatch = 2
    static let exchangePlaces = 2
    /// Questions asked about one clip.
    static let clipQuestionsMax = 4
    /// Clean successes in a row after which a chunk stops taking one of the learner's active places.
    static func settledStreak(_ trace: String) -> Int { trace == "p" ? 3 : 2 }
    /// How many phrases to listen for may be unsettled before another is introduced.
    static let listeningPipeline = 2
    static let overdueBelow = 0.75
    static let introsPerBatch = 2
    /// New phrases to follow (never to say) per batch; they are introduced by their first listening drill.
    static let newToHearPerBatch = 1
    /// Longer phrases to follow are only introduced when a lesson sets out to teach them.
    static let maxHeardWords = 6
    /// Inside a lesson, drills with nothing from the lesson in them (reviews of earlier lessons)
    /// per batch, unless the batch would otherwise come up short.
    static let reviewsPerLessonBatch = 2
    /// A lesson's comprehension conversation is offered once this share of its phrases can be said.
    static let comprehensionShare = 0.6
    /// After a miss the next activity stays under this share of the budget.
    static let afterMiss = 0.6
    /// In a conversation a turn may run this far over the budget: the learner can have the line
    /// repeated, shown or translated and can ask for a suggestion, which a drill does not allow.
    static let talkAllowance = 1.5

    static func cap(_ pace: Any?) -> Double { ["gentle": 4.0, "steady": 6.0, "quick": 8.0][(pace as? String) ?? ""] ?? 6.0 }
    static func targetRate(_ challenge: Any?) -> Double { ["gentle": 0.90, "steady": 0.82, "stretch": 0.75][(challenge as? String) ?? ""] ?? 0.82 }
    static func budget(_ settings: [String: Any], _ trace: String) -> Double {
        let v = Py.number(settings[trace == "p" ? "budget_p" : "budget_c"]) ?? defaultBudget
        return max(minBudget, min(maxBudget, v))
    }

    static func factor(_ task: String) -> Double {
        switch task {
        case "listen", "comprehension": return listen
        case "reply", "mini_roleplay": return reply
        case "roleplay": return talk
        case "hear_check": return 0.6
        case "assemble": return 1.0
        case "pivot", "pivot_step2": return 1.05
        case "state_reply": return 1.2
        case "stance_react", "answer_and_steer": return 1.3
        case "micro_exchange": return 1.4
        default: return translate
        }
    }

    // MARK: the TAP slate

    /// Rung 2: the learner answers a line the character said.
    static let coupledTypes: Set<String> = ["state_reply", "stance_react", "answer_and_steer"]
    static let rung1Types: Set<String> = ["assemble", "pivot"]
    /// How far over budget a combination may run before a chunk is drilled on its own again.
    static let comboAllowance = 1.15

    static func tapType(_ it: [String: Any]) -> String { (it["tap_type"] as? String) ?? "" }

    /// Whether a TAP item can be served to this learner now. `allowed` is the lesson scope and `new`
    /// the chunks whose intro card comes later in this batch: neither may ever be practised.
    static func tapEligible(_ it: [String: Any], _ L: Learner, allowed: (String) -> Bool, new: Set<String> = []) -> Bool {
        let type = tapType(it)
        let metas = L.metas
        // Correcting the character's read-back is no longer a practice type
        if type == "fact_check" { return false }
        if type == "hear_check" {
            let ids = SRS.chunkIds(it).filter { metas[$0] != nil }
            // Every phrase in the clip has been introduced, not only the one it asks about
            let carrier = LessonScene.tapCarrierChunks(it).filter { metas[$0] != nil }
            guard carrier.allSatisfy({ L.known($0, "c") && allowed($0) && !new.contains($0) }) else { return false }
            return !ids.isEmpty && ids.allSatisfy { !L.fresh($0, "c") }
        }
        guard SRS.kind(it) == "prod" else { return false }
        let coupled = coupledTypes.contains(type) || LessonScene.isCoupled(it)
        let say = LessonScene.tapProdChunks(it).filter { metas[$0] != nil }
        if say.isEmpty { return false }
        for cid in say {
            guard L.known(cid, "p"), allowed(cid), !new.contains(cid), !L.fresh(cid, "p") else { return false }
            // A reply is for phrases already said cleanly in a line
            if coupled && L.rung(cid) < 2 { return false }
        }
        if coupled {
            // Nothing the character says may be new: every phrase of the line has had its card
            for cid in LessonScene.tapHeardChunks(it) where metas[cid] != nil {
                guard !new.contains(cid), L.known(cid, "c"), allowed(cid) else { return false }
            }
        }
        return true
    }

    /// A TAP item's loads: what it asks the learner to say ("p") and to understand ("c").
    static func tapLoads(_ it: [String: Any], _ L: Learner) -> (p: Double, c: Double) {
        let type = tapType(it)
        if type == "hear_check" { return (0, L.load(LessonScene.tapHeardChunks(it), "c", factor: factor("hear_check"))) }
        let p = L.load(SRS.chunkIds(it), "p", factor: factor(type))
        let heard = LessonScene.tapHeardChunks(it)
        return (p, heard.isEmpty ? 0 : L.load(heard, "c", factor: listen))
    }

    /// A micro-exchange the learner can play: everything to say settled, everything heard followable.
    static func microExchangeReady(_ mx: [String: Any], _ L: Learner, allowed: (String) -> Bool) -> Bool {
        let say = Py.strings(mx["required_chunks"]).filter { L.metas[$0] != nil }
        let hear = Py.strings(mx["cue_chunks"]).filter { L.metas[$0] != nil }
        return say.allSatisfy { L.known($0, "p") && allowed($0) && L.settled($0, "p") }
            && hear.allSatisfy { L.hearable($0) && (L.metas[$0]?.speakable != true || allowed($0)) }
    }

    // MARK: tiers

    private static func promote(_ s: inout ChunkStat, _ card: SRSCard?) {
        let stability = card?.stability ?? 0
        while true {
            switch s.tier {
            case .active where s.successes >= 3 && s.successDays >= 2 && s.streak >= 1:
                s.tier = .familiar
            case .familiar where stability >= 10 && s.successDays >= 3 && s.inSentence >= 1 && s.streak >= 2:
                s.tier = .solid
            case .solid where stability >= 30 && s.successDays >= 5 && s.streak >= 2 && (s.trace == "c" || (s.inConversation >= 1 && (card?.medianOnsetMs ?? 9999) <= 2500)):
                s.tier = .automatic
            default:
                return
            }
        }
    }

    /// The learner used the chunk correctly. `weight` is 1 unaided, 0.5 with a nudge or a "nearly".
    static func success(_ s: inout ChunkStat, card: SRSCard?, weight: Double, sentence: Bool, conversation: Bool, now: Double) {
        s.attempts += 1
        s.successes += weight
        if weight >= 1 { s.streak += 1 }
        let day = Py.dayKey(now)
        if day != s.lastSuccessDay {
            s.successDays += 1
            s.lastSuccessDay = day
        }
        if sentence { s.inSentence += 1 }
        if conversation { s.inConversation += 1 }
        if s.tier == .untouched { s.tier = .active }
        s.updatedAt = now
        promote(&s, card)
    }

    /// A miss drops the chunk one tier (never below Active).
    static func miss(_ s: inout ChunkStat, now: Double) {
        s.attempts += 1
        s.streak = 0
        if s.tier > .active { s.tier = s.tier.lower }
        s.updatedAt = now
    }

    /// Rows for a learner who practised before tiers existed, from their FSRS cards and passed items.
    static func bootstrap(cards: SRSCards, introduced: Set<String>, passedChunks: [String: Int], metas: [String: ChunkMeta]) -> [ChunkStat] {
        var out: [SRSCardKey: ChunkStat] = [:]
        func row(_ cid: String, _ trace: String) -> ChunkStat { out[SRSCardKey(cid, trace)] ?? ChunkStat(nodeId: cid, trace: trace) }
        for (key, card) in cards where metas[key.node] != nil && card.reps > 0 {
            var s = row(key.node, key.trace)
            let good = Double(max(0, card.reps - card.lapses))
            s.tier = .active
            s.attempts = card.reps
            s.successes = good
            // Days are not recorded on a card; a memory this stable took at least this many
            s.successDays = card.stability >= 30 ? 5 : card.stability >= 10 ? 3 : card.stability >= 2 ? 2 : (good > 0 ? 1 : 0)
            s.lastSuccessDay = good > 0 ? Py.dayKey(card.lastReview) : ""
            s.streak = (card.lastRating ?? 1) >= SRS.hard ? min(Int(good), settledStreak(key.trace)) : 0
            s.inSentence = good >= 3 ? 1 : 0
            s.updatedAt = card.lastReview
            promote(&s, card)
            out[key] = s
        }
        // Chunks of items the learner has passed (slot fillers had no record of their own)
        for (cid, passes) in passedChunks {
            guard let m = metas[cid], m.speakable else { continue }
            var s = row(cid, "p")
            if s.tier == .untouched { s.tier = .active }
            s.successes = max(s.successes, Double(min(passes, 3)))
            s.streak = max(s.streak, min(passes, settledStreak("p")))
            if s.successDays == 0 { s.successDays = 1 }
            out[SRSCardKey(cid, "p")] = s
        }
        for cid in introduced {
            guard let m = metas[cid] else { continue }
            for trace in m.speakable ? ["p", "c"] : ["c"] {
                var s = row(cid, trace)
                if s.tier == .untouched { s.tier = .active }
                out[SRSCardKey(cid, trace)] = s
            }
        }
        return Array(out.values)
    }

    /// How many of the learner's active places are taken: chunks in Active that are not yet settled.
    /// Only chunks some drill can settle count (`drillable`); one picked up in a conversation that
    /// no drill uses would otherwise hold its place for good.
    static func activeWeight(_ stats: ChunkStats, drillable: Set<String>) -> Double {
        var byNode: [String: [ChunkStat]] = [:]
        for s in stats.values where drillable.contains(s.nodeId) { byNode[s.nodeId, default: []].append(s) }
        var total = 0.0
        for rows in byNode.values {
            let p = rows.first { $0.trace == "p" && $0.tier >= .active }
            guard let primary = p ?? rows.first(where: { $0.trace == "c" }) else { continue }
            if primary.tier == .active && primary.streak < settledStreak(primary.trace) { total += primary.trace == "p" ? 1.0 : 0.5 }
        }
        return total
    }

    // MARK: the budget

    enum Outcome { case clean, slow, nearly, missed }

    /// The budget after one graded activity of `load`.
    static func adjust(_ budget: Double, load: Double, outcome: Outcome, challenge: Any?) -> Double {
        let p = targetRate(challenge)
        let down = step * p / (1.0 - p)
        // Only activities near the budget say anything about it: nothing under half, everything from 80%
        let weight = max(0.0, min(1.0, (load / budget - 0.5) / 0.3))
        var b = budget
        switch outcome {
        case .clean: b += step * weight
        case .slow: break
        case .nearly: b -= down / 2 * weight
        case .missed: b -= down * weight
        }
        return Py.round(max(minBudget, min(maxBudget, b)), 3)
    }

    // MARK: the feed

    struct FeedInput {
        var scene: LessonScene
        var learner: Learner
        /// Chunks met in a conversation before they were introduced, most recent first.
        var encountered: [String] = []
        var microDrills: [String] = []
        var stageDone: [String: Bool] = [:]
        var budgetP = defaultBudget
        var budgetC = defaultBudget
        var cap = 6.0
        var introNew = true
        var introducedToday = 0
        /// Items practised a moment ago.
        var exclude: Set<String> = []
        var batch = 0
        var n = 6
        /// The lesson asked for (`/api/feed?lesson=`); nil = the first one not yet completed.
        var lessonId: String? = nil
        /// The mission played last, never served twice in a row.
        var lastMissionId: String? = nil
        /// When each stage was completed ("scene:stage" → Unix time), for least-recently-played missions.
        var stageTimes: [String: Double] = [:]
        /// Session replay: also say why each activity was chosen ("debug" on each activity and on
        /// the feed). Only reads what the planner already worked out: the plan is the same either way.
        var debug = false
    }

    struct Planned {
        let recipe: Recipe
        let task: String
        let load: Double
        let reason: String
        /// A TAP item (CONTRACT §2.1) planned in place of a recipe. Its `recipe` is a stand-in: what
        /// the learner says ("p"), or for a hear check what they hear ("c").
        var tap: [String: Any]? = nil
        /// What the character says in a coupled TAP item, covered on "c".
        var heard: [String] = []
        var loadC: Double = 0
        /// Why it was chosen (only with `FeedInput.debug`).
        var why: [String: Any]? = nil
    }

    /// Session replay: what the planner knows about one chunk (tier, successes, streak, rung, fresh,
    /// due, retrievability and cost per skill).
    static func chunkDebug(_ L: Learner, _ cid: String) -> [String: Any] {
        guard let m = L.metas[cid] else { return ["id": cid, "in_scene": false] }
        var out: [String: Any] = [
            "id": cid, "text": m.text, "english": m.english, "kind": m.kind, "complexity": m.complexity,
            "speakable": m.speakable, "starts_familiar": m.startsFamiliar, "rung": L.rung(cid),
            "introduced": L.introduced.contains(cid),
        ]
        for trace in m.speakable ? ["p", "c"] : ["c"] {
            let k = SRSCardKey(cid, trace)
            var t: [String: Any] = [
                "tier": L.tier(cid, trace).label, "own_tier": L.ownTier(cid, trace).label,
                "successes": L.successes(cid, trace), "streak": L.stats[k]?.streak ?? 0,
                "attempts": L.stats[k]?.attempts ?? 0, "fresh": L.fresh(cid, trace), "settled": L.settled(cid, trace),
                "due": L.due(cid, trace), "retrievability": Py.round(L.retrievability(cid, trace), 3),
                "cost": Py.round(L.cost(cid, trace), 2),
            ]
            if let c = L.cards[k], c.reps > 0 {
                t["reps"] = c.reps
                t["lapses"] = c.lapses
                t["stability_days"] = Py.round(c.stability, 2)
                t["difficulty"] = Py.round(c.difficulty, 2)
                t["due_in_days"] = Py.round((c.due - L.now) / SRS.secondsPerDay, 2)
                if let ms = c.medianOnsetMs { t["median_onset_ms"] = ms }
            }
            if trace == "c" && m.speakable { t["listening_lags"] = L.compLag(cid) }
            out[trace] = t
        }
        return out
    }

    /// The next batch: intro cards for new chunks, each followed by drills of that chunk alone, and
    /// drills that are each as heavy as the budget allows. Also returns the chunks to mark introduced
    /// when intro cards are switched off (with them on, nothing is: the app reports each card seen).
    static func buildFeed(_ x: FeedInput) -> (feed: [String: Any], introducedNow: [String]) {
        let scene = x.scene
        var L = x.learner
        let metas = L.metas
        func budget(_ trace: String) -> Double { trace == "p" ? x.budgetP : x.budgetC }

        // The unit. With lessons, new material comes only from the active lesson (plus anything an
        // earlier lesson left untaught), and the lesson's comprehension conversation and capstone
        // take the place of the free-form conversations. Once every lesson is done: review, with
        // the open-roleplay missions in rotation.
        let unit = lessonFocus(scene, stageDone: x.stageDone, requested: x.lessonId)
        let cur = unit.lesson
        var lessonChunks = Set<String>()
        var priorChunks = Set<String>()
        if let cur {
            lessonChunks = Set(cur.allChunks)
            for l in scene.lessons where l.number < cur.number { priorChunks.formUnion(l.allChunks) }
        }
        let curTargets = Set(cur?.targetChunks ?? [])
        let authoredComp = Set(scene.lessons.flatMap(\.compChunks))
        /// What a drill inside a lesson may use: this lesson's and earlier lessons' chunks, free
        /// cognates, and whatever the learner already knew (from another scene, say).
        func allowed(_ cid: String) -> Bool {
            guard cur != nil, let m = metas[cid] else { return true }
            return lessonChunks.contains(cid) || priorChunks.contains(cid) || m.startsFamiliar || x.learner.known(cid, "c")
        }

        func eligible(_ r: Recipe) -> Bool { r.chunks.allSatisfy { metas[$0] == nil || (L.known($0, r.trace) && allowed($0)) } }
        func freshIn(_ r: Recipe) -> [String] { r.chunks.filter { metas[$0] != nil && L.fresh($0, r.trace) } }
        func baseLoad(_ r: Recipe) -> Double { L.load(r.chunks, r.trace, factor: r.speak ? translate : listen) }

        var usedItems = Set<String>()
        var covered = Set<SRSCardKey>()

        /// Chunks getting their intro card in this batch.
        var newChunks: [String] = []

        /// The first drill of `cid`: the lightest line with nothing else new in it. A slot filler is
        /// practised inside a frame ("Quisiera un té caliente"), never as a bare word, when a line
        /// allows it. `with` are chunks that may be new alongside it: the ones on the same intro
        /// card, or on a card earlier in this batch.
        func soloRecipe(_ cid: String, _ trace: String, avoid: Set<String> = [], prefer: Set<String> = [], with partner: Set<String> = [], pair: String? = nil) -> Recipe? {
            let filler = metas[cid]?.kind == "filler" && trace == "p"
            let pool = (scene.recipesByChunk[cid] ?? []).map { scene.recipes[$0] }.filter { r in
                // Never a chunk whose intro card comes later in this batch
                r.trace == trace && eligible(r) && !r.chunks.contains { $0 != cid && !partner.contains($0) && newChunks.contains($0) }
            }
            func others(_ r: Recipe) -> Int { freshIn(r).filter { $0 != cid && !partner.contains($0) }.count }
            let both: Set<String> = pair.map { [cid, $0] } ?? []
            func key(_ r: Recipe) -> [Double] {
                var shape = 0.0
                if filler { shape = r.chunks.count == 1 ? 1 : 0 }
                // A frame introduced with a filler: the line of exactly the two
                if pair != nil { shape = Set(r.chunks) == both ? 0 : (r.chunks.count == 1 ? 2 : 1) }
                return [Double(others(r)), shape, Double(r.chunks.count), avoid.contains(r.itemId + "|" + (r.variantId ?? "")) ? 1 : 0,
                        r.chunks.contains(where: prefer.contains) ? 0 : 1, baseLoad(r)]
            }
            let best = pool.min { a, b in
                for (p, q) in zip(key(a), key(b)) where p != q { return p < q }
                return a.index < b.index
            }
            // Re-cut content always has a clean solo line. Older content may not: the least crowded will do.
            if let best, scene.recut, others(best) > 0, pool.contains(where: { others($0) == 0 }) { return nil }
            return best
        }

        /// The line a reply answers is one the learner can follow: every phrase of it known, and
        /// none whose intro card comes later in this batch.
        func cueKnown(_ cue: [String: Any]) -> Bool {
            Py.strings(cue["chunk_ids"]).allSatisfy { metas[$0] == nil || (L.known($0, "c") && allowed($0) && !newChunks.contains($0)) }
        }

        // TAP items (CONTRACT §2.1): eligible ones, planned as stand-in recipes
        var tapEligibleCache: [String: Bool] = [:]
        func tapOK(_ it: [String: Any]) -> Bool {
            let id = SRS.id(it)
            if let v = tapEligibleCache[id] { return v }
            // Judged on the learner as the batch starts: a chunk known only through an intro card
            // later in this batch (a cognate named on its frame's card, say) is not yet usable
            let v = tapEligible(it, x.learner, allowed: allowed, new: Set(newChunks))
            tapEligibleCache[id] = v
            return v
        }
        func tapPlan(_ whole: [String: Any], reason: String) -> Planned? {
            var it = whole
            let id = SRS.id(it)
            guard !usedItems.contains(id), tapOK(it) else { return nil }
            let type = tapType(it)
            let hear = type == "hear_check"
            // A clip is asked about as many of its details as the listening budget takes: two at least
            let more = Py.array(it["followups"]).compactMap { $0 as? [String: Any] }
            if hear, !more.isEmpty {
                var keep: [[String: Any]] = []
                var ids = SRS.chunkIds(it)
                for q in more.prefix(clipQuestionsMax - 1) {
                    let next = ids + SRS.chunkIds(q)
                    if !keep.isEmpty && L.load(next, "c", factor: factor("hear_check")) > x.budgetC * comboAllowance { break }
                    keep.append(q)
                    ids = next
                }
                it["followups"] = keep
            }
            let loads = tapLoads(it, L)
            if hear {
                if loads.c > x.budgetC * comboAllowance { return nil }
            } else {
                if loads.p > x.budgetP * comboAllowance { return nil }
                if LessonScene.isCoupled(it) && loads.c > x.budgetC * comboAllowance { return nil }
            }
            let chunks = (hear ? LessonScene.tapHeardChunks(it) : LessonScene.tapProdChunks(it)).filter { metas[$0] != nil }
            let r = Recipe(index: scene.recipes.count + (scene.tapItems.firstIndex { SRS.id($0) == id } ?? 0), itemId: id, variantId: nil,
                           speak: !hear, chunks: chunks, text: LessonScene.target(it), source: 3)
            let heard = hear || !LessonScene.isCoupled(it) ? [] : LessonScene.tapHeardChunks(it).filter { metas[$0] != nil }
            return Planned(recipe: r, task: type, load: hear ? loads.c : loads.p, reason: reason, tap: it, heard: heard, loadC: loads.c)
        }
        /// TAP items that practise `cid` in `trace`.
        func tapPool(_ cid: String, _ trace: String) -> [[String: Any]] {
            (scene.tapItemsByChunk[cid] ?? []).compactMap { scene.tapItemsById[$0] }.filter { it in
                trace == "p" ? SRS.kind(it) == "prod" && LessonScene.tapProdChunks(it).contains(cid)
                    : (tapType(it) == "hear_check" || LessonScene.isCoupled(it) ? LessonScene.tapHeardChunks(it) : []).contains(cid)
            }
        }
        /// Past its first drills, a chunk is no longer drilled on its own when something combines it
        /// with other phrases (a longer line, or a TAP item).
        var retiredCache: [SRSCardKey: Bool] = [:]
        func retired(_ cid: String, _ trace: String) -> Bool {
            let k = SRSCardKey(cid, trace)
            if let v = retiredCache[k] { return v }
            var v = false
            if metas[cid] != nil, L.known(cid, trace), !L.fresh(cid, trace) {
                v = (scene.recipesByChunk[cid] ?? []).contains { i in
                    let r = scene.recipes[i]
                    return r.trace == trace && r.chunks.count > 1 && eligible(r) && freshIn(r).isEmpty
                        && !r.chunks.contains { $0 != cid && newChunks.contains($0) }
                } || tapPool(cid, trace).contains(where: tapOK)
            }
            retiredCache[k] = v
            return v
        }

        /// The heaviest line with `cid` that fits the budget (or the lightest, if none fits).
        /// A retired chunk is only ever practised in combination with others. A line whose every
        /// phrase has been said cleanly in a line becomes a reply to the character, when it answers
        /// something the character asks.
        func bestRecipe(_ cid: String, _ trace: String, pending: Set<SRSCardKey>, limit: Double? = nil) -> Planned? {
            let b = limit ?? budget(trace)
            let all = (scene.recipesByChunk[cid] ?? []).map { scene.recipes[$0] }.filter {
                $0.trace == trace && !usedItems.contains($0.itemId) && eligible($0) && freshIn($0).isEmpty
            }
            if all.isEmpty { return nil }
            var pool = all
            if retired(cid, trace) {
                let combos = all.filter { $0.chunks.count > 1 }
                if !combos.isEmpty { pool = combos }
            }
            func plan(_ r: Recipe) -> Planned {
                let plain = baseLoad(r)
                if r.speak, let cue = scene.replyCues[r.itemId], cueKnown(cue), L.rung(of: r.chunks) >= 2 {
                    let asReply = L.load(r.chunks, "p", factor: reply)
                    if asReply <= b * comboAllowance { return Planned(recipe: r, task: "reply", load: asReply, reason: "") }
                }
                return Planned(recipe: r, task: r.speak ? "translate" : "listen", load: plain, reason: "")
            }
            let plans = pool.map(plan)
            func score(_ p: Planned) -> Double {
                let extra = p.recipe.chunks.filter { $0 != cid && pending.contains(SRSCardKey($0, trace)) }.count
                return p.load + 0.75 * Double(extra) - (x.exclude.contains(p.recipe.itemId) ? 2.0 : 0.0)
            }
            let fits = plans.filter { $0.load <= b }
            if let best = fits.max(by: { a, c in score(a) != score(c) ? score(a) < score(c) : a.recipe.index > c.recipe.index }) { return best }
            return plans.min { a, c in a.load != c.load ? a.load < c.load : a.recipe.index < c.recipe.index }
        }

        // 1. New chunks, while the learner has active places free
        func needsIntro(_ cid: String) -> Bool {
            guard let m = metas[cid], !m.startsFamiliar else { return false }
            return L.tier(cid, m.primaryTrace) == .untouched
        }
        /// A frame is introduced with a filler the learner can already say.
        func exampleFiller(_ m: ChunkMeta, _ slot: String) -> ChunkMeta? {
            let trace = m.primaryTrace
            let options = scene.fillers[slot] ?? []
            let ready = options.compactMap { metas[$0] }.filter { $0.startsFamiliar || (L.known($0.id, trace) && !L.fresh($0.id, trace)) }
            // Show the frame with a phrase that had its own card, if there is one
            return ready.first { !$0.startsFamiliar } ?? ready.first
        }
        func introReady(_ cid: String) -> Bool {
            guard let m = metas[cid] else { return false }
            if scene.recut {
                for slot in m.slots where !(scene.fillers[slot] ?? []).isEmpty && exampleFiller(m, slot) == nil { return false }
            }
            return true
        }

        var queue: [String] = []
        func enqueue(_ cid: String) { if needsIntro(cid) && !queue.contains(cid) { queue.append(cid) } }
        func enqueue(line: [String]) {
            // A lesson's own order is deliberate (a frame comes with its first filler, see below).
            // Elsewhere, within one line: fillers and fixed phrases before the frames that carry them
            if scene.lessons.isEmpty { for cid in line where metas[cid]?.kind != "frame" { enqueue(cid) } }
            for cid in line { enqueue(cid) }
        }
        /// A frame with words of its own ("en tamaño {DRINK_SIZE}", not a bare slot).
        func wordedFrame(_ cid: String) -> Bool {
            guard let m = metas[cid], !m.slots.isEmpty, m.speakable else { return false }
            let fixed = LessonText.splitSlots(m.text).enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined(separator: " ")
            return !LessonText.norm(fixed).isEmpty
        }
        // A whole sentence met in a conversation is too much to learn as one new chunk
        func learnable(_ cid: String) -> Bool { metas[cid].map(learnableWhenMet) ?? false }
        func inLessonScope(_ cid: String) -> Bool { cur == nil || lessonChunks.contains(cid) || priorChunks.contains(cid) }
        for cid in x.encountered where learnable(cid) && inLessonScope(cid) { enqueue(cid) }
        for cid in x.microDrills where learnable(cid) && inLessonScope(cid) { enqueue(cid) }
        if let cur {
            // Anything an earlier lesson left untaught, then this lesson's phrases in order, then
            // what the lessons so far teach to follow
            for l in scene.lessons where l.number < cur.number { enqueue(line: l.targetChunks) }
            enqueue(line: cur.targetChunks)
            for l in scene.lessons where l.number <= cur.number { for cid in l.compChunks { enqueue(cid) } }
        } else if unit.allDone {
            for l in scene.lessons { enqueue(line: l.targetChunks) }
            for l in scene.lessons { for cid in l.compChunks { enqueue(cid) } }
        }
        // The lesson in authored order, with what the conversations need slotted in: the short
        // one's phrases after the first tier, the full one's after the second
        var stage = 0
        func conversationNeeds(upTo tier: Int) {
            if stage < 1 && tier >= 2 {
                stage = 1
                for line in conversationLines(scene, mode: "mini", L) { enqueue(line: line) }
            }
            if stage < 2 && tier >= 3 {
                stage = 2
                for line in conversationLines(scene, mode: "full", L) { enqueue(line: line) }
            }
        }
        if scene.lessons.isEmpty {
            for r in scene.recipes {
                conversationNeeds(upTo: r.source == 0 ? SRS.tier(scene.items[r.itemId] ?? [:]) : 9)
                enqueue(line: r.chunks)
            }
            conversationNeeds(upTo: 9)
        }

        var room = x.cap - activeWeight(L.stats, drillable: L.drillable)
        var daily = Int(3 * x.cap) - x.introducedToday
        // Listening keeps to a share of the batch, so speaking stays the main work; and a new
        // phrase to listen for waits until the last one has settled
        let listenQuota = max(2, x.n / 3)
        var listenCount = 0
        var listeningUnsettled = scene.recipeChunks.filter { cid in
            guard let m = metas[cid], !m.speakable, L.tier(cid, "c") == .active else { return false }
            return (L.stats[SRSCardKey(cid, "c")]?.streak ?? 0) < settledStreak("c")
        }.count
        // Something only ever heard gets no card to repeat. With "New phrases first" it gets a card
        // to read and hear (never to say) before its first listening drill; without, it is
        // introduced by that drill (`silent`, marked introduced when the feed is served). One a
        // batch, and a long one only when a lesson sets out to teach it.
        var speakingNew = 0
        var silent: [String] = []
        /// A frame and the filler introduced on the same card, each way round.
        var partnerOf: [String: String] = [:]
        // Session replay: why each phrase waiting for its card did or did not get one (debug only)
        var introNotes: [[String: Any]] = []
        func note(_ cid: String, _ outcome: String) {
            if x.debug && introNotes.count < 40 { introNotes.append(["chunk": cid, "text": metas[cid]?.text ?? "", "outcome": outcome]) }
        }
        let roomAtStart = room, dailyAtStart = daily, listeningUnsettledAtStart = listeningUnsettled
        for cid in queue {
            if (speakingNew >= introsPerBatch && silent.count >= newToHearPerBatch) || daily <= 0 {
                note(cid, daily <= 0 ? "stopped here: today's limit on new phrases is used up" : "stopped here: this batch has its new phrases")
                break
            }
            if newChunks.contains(cid) { continue }
            guard let m = metas[cid] else { continue }
            // Slot fillers are practised inside their frame. A frame none of whose fillers is known
            // yet is introduced together with the first one waiting, on one card ("En tamaño
            // pequeño"); a filler whose frame is still waiting waits for it.
            var partner: String?
            if scene.recut, m.speakable {
                if wordedFrame(cid) {
                    if let slot = m.slots.first(where: { !(scene.fillers[$0] ?? []).isEmpty && exampleFiller(m, $0) == nil }) {
                        partner = queue.first { q in
                            guard let f = metas[q], f.kind == "filler", f.speakable, f.fills.contains(slot) else { return false }
                            return !newChunks.contains(q) && needsIntro(q)
                        }
                        if partner == nil {
                            note(cid, "waits: a frame with no filler ready to show it with")
                            continue
                        }
                    }
                } else if m.kind == "filler" {
                    let frames = m.fills.flatMap { L.frames[$0] ?? [] }.filter(wordedFrame)
                    if !frames.contains(where: { L.known($0, "p") }) && frames.contains(where: { queue.contains($0) && needsIntro($0) }) {
                        note(cid, "waits: a filler whose frame has not been introduced yet")
                        continue
                    }
                }
            }
            guard partner != nil || introReady(cid) else {
                note(cid, "waits: no known filler to show it with")
                continue
            }
            if (m.speakable ? speakingNew >= introsPerBatch : silent.count >= newToHearPerBatch) {
                note(cid, m.speakable ? "waits: this batch already has \(introsPerBatch) new phrases to say" : "waits: this batch already has its new phrase to follow")
                continue
            }
            if !m.speakable && words(m) > maxHeardWords && !authoredComp.contains(cid) {
                note(cid, "skipped: too long to learn by ear unless a lesson teaches it")
                continue
            }
            let weight = (m.speakable ? 1.0 : 0.5) + (partner == nil ? 0 : 1.0)
            if room < weight {
                note(cid, "waits: no active place free (room \(Py.round(room, 2)) < \(weight))")
                continue
            }
            let solos = L.solos(cid)
            if !m.speakable {
                if listeningUnsettled >= listeningPipeline || listenCount + solos > listenQuota {
                    note(cid, listeningUnsettled >= listeningPipeline ? "waits: \(listeningUnsettled) phrases to follow are still unsettled" : "waits: the batch's listening share is used")
                    continue
                }
                listenCount += solos
                listeningUnsettled += 1
            }
            // Only introduce what can then be practised on its own
            L.introduced.insert(cid)
            if let partner { L.introduced.insert(partner) }
            // (a phrase to follow that no drill uses at all is introduced by its card alone)
            let cardOnly = x.introNew && !m.speakable && (scene.recipesByChunk[cid] ?? []).isEmpty
            if !cardOnly && soloRecipe(cid, m.primaryTrace, with: Set(newChunks).union(partner.map { [$0] } ?? []), pair: partner) == nil {
                L.introduced.remove(cid)
                if let partner { L.introduced.remove(partner) }
                if !m.speakable {
                    listenCount -= solos
                    listeningUnsettled -= 1
                }
                note(cid, "waits: no line to practise it on its own yet")
                continue
            }
            note(cid, partner.map { "introduced, on one card with \($0)" } ?? "introduced")
            room -= weight
            daily -= partner == nil ? 1 : 2
            newChunks.append(cid)
            if let partner {
                newChunks.append(partner)
                partnerOf[cid] = partner
                partnerOf[partner] = cid
            }
            if m.speakable { speakingNew += 1 } else { silent.append(cid) }
        }

        struct IntroPlan {
            var intro: [String: Any]?
            var drills: [Planned]
        }
        var introPlans: [IntroPlan] = []
        for (ni, cid) in newChunks.enumerated() {
            guard let m = metas[cid] else { continue }
            // A filler introduced on its frame's card has no card or drill of its own
            let partner = partnerOf[cid]
            if partner != nil && m.slots.isEmpty { continue }
            var act: [String: Any] = ["type": "intro", "chunk_ids": partner.map { [cid, $0] } ?? [cid]]
            var shown = Set<String>()
            // What its first drill may use besides itself: its partner, and anything whose card
            // comes earlier in this batch
            let alongside = Set(newChunks.prefix(ni)).union(partner.map { [$0] } ?? [])
            if !m.slots.isEmpty {
                var phrase = m.text, english = m.english
                var also: [String] = []
                for slot in m.slots {
                    let ex = partner.flatMap { p in metas[p].flatMap { $0.fills.contains(slot) ? $0 : nil } } ?? exampleFiller(m, slot)
                    if let ex { shown.insert(ex.id) }
                    let first = scene.slotFirst[slot]
                    phrase = phrase.replacingOccurrences(of: "{\(slot)}", with: ex?.text ?? first?.es ?? "…")
                    english = english.replacingOccurrences(of: "{\(slot)}", with: ex?.english ?? first?.en ?? "…")
                    also += (scene.fillers[slot] ?? []).compactMap { metas[$0] }.filter { $0.startsFamiliar && $0.id != ex?.id }.map(\.text)
                }
                act["phrase"] = phrase
                act["english"] = english
                if !also.isEmpty { act["also"] = Array(also.prefix(3)) }
            }
            var drills: [Planned] = []
            var seen = Set<String>()
            for _ in 0..<L.solos(cid) {
                // The first drill is the line the card showed; the next varies it
                guard let r = soloRecipe(cid, m.primaryTrace, avoid: seen, prefer: seen.isEmpty ? shown : [], with: alongside, pair: partner) else { break }
                seen.insert(r.itemId + "|" + (r.variantId ?? ""))
                var drill = Planned(recipe: r, task: r.speak ? "translate" : "listen", load: baseLoad(r), reason: "New")
                if x.debug {
                    drill.why = [
                        "step": "new phrase", "how": "the lightest line with nothing else new in it (first drill of a phrase introduced in this batch)",
                        "target": ["chunk": cid, "trace": m.primaryTrace, "reason": "New"] as [String: Any],
                        "solo_drill": drills.count + 1, "solo_drills_needed": L.solos(cid),
                        "may_be_new_alongside": Array(alongside).sorted(),
                    ]
                }
                drills.append(drill)
                usedItems.insert(r.itemId)
            }
            // A phrase only ever heard: the card shows and plays it, and asks for nothing
            if !m.speakable { act["listen_only"] = true }
            if x.debug {
                act["debug"] = [
                    "step": "new phrase", "how": "next in the intro queue with an active place free",
                    "target": ["chunk": cid, "trace": m.primaryTrace, "reason": "New"] as [String: Any],
                    "queue_position": queue.firstIndex(of: cid) ?? -1, "partner": partner ?? NSNull(),
                    "solo_drills_needed": L.solos(cid),
                    "chunks": (partner.map { [cid, $0] } ?? [cid]).map { chunkDebug(x.learner, $0) },
                ] as [String: Any]
            }
            introPlans.append(IntroPlan(intro: x.introNew ? act : nil, drills: drills))
        }

        // 2. Everything else, most pressing first, each as heavy as the budget allows
        var slots = max(0, x.n - introPlans.reduce(0) { $0 + $1.drills.count })
        var others: [Planned] = []
        let chunkIds = scene.recipeChunks

        var targets: [(SRSCardKey, String, Bool)] = []  // chunk + skill, reason, drill it alone
        var listed = Set<SRSCardKey>()
        func target(_ cid: String, _ trace: String, _ reason: String, solo: Bool = false) {
            let k = SRSCardKey(cid, trace)
            if metas[cid] == nil || listed.contains(k) || newChunks.contains(cid) { return }
            if trace == "p" && metas[cid]?.speakable != true { return }
            listed.insert(k)
            targets.append((k, reason, solo))
        }
        // Chunks introduced earlier that still owe a drill on their own
        for cid in chunkIds {
            guard let m = metas[cid] else { continue }
            if L.fresh(cid, m.primaryTrace) { target(cid, m.primaryTrace, "New", solo: true) }
        }
        for cid in x.microDrills where L.known(cid, "p") { target(cid, "p", "Conversation repair") }
        var due: [(String, String, Double)] = []
        for cid in chunkIds {
            for trace in ["p", "c"] where L.due(cid, trace) && L.known(cid, trace) { due.append((cid, trace, L.retrievability(cid, trace))) }
        }
        for d in SRS.stableSorted(due, by: { $0.2 < $1.2 }) { target(d.0, d.1, "Review") }
        // Listening that has not kept up with speaking gets its own checks ("c" rises only on real
        // listening passes, never on the back of "p")
        for cid in chunkIds where L.compLag(cid) { target(cid, "c", "Listening check") }
        var learning: [(String, String, Double)] = []
        for cid in chunkIds {
            guard let m = metas[cid] else { continue }
            let trace = m.primaryTrace
            if L.tier(cid, trace) == .active, (L.stats[SRSCardKey(cid, trace)]?.streak ?? 0) < settledStreak(trace) {
                learning.append((cid, trace, L.stats[SRSCardKey(cid, trace)]?.successes ?? 0))
            }
        }
        for a in SRS.stableSorted(learning, by: { $0.2 < $1.2 }) { target(a.0, a.1, "Practice") }
        var pending = Set(targets.map(\.0))
        // Inside a lesson, earlier lessons keep coming back as review, a couple of drills a batch
        var outside = 0
        func outOfLesson(_ r: Recipe) -> Bool { cur != nil && !r.chunks.contains(where: lessonChunks.contains) }
        func lessonLine(_ r: Recipe) -> Bool {
            guard let cur else { return false }
            return cur.itemIds.contains(r.itemId) || r.chunks.contains(where: curTargets.contains)
        }
        func take(_ planned: Planned) {
            usedItems.insert(planned.recipe.itemId)
            if let s2 = Py.dict(planned.tap?["step2"]) { usedItems.insert(SRS.id(s2)) }
            for q in Py.array(planned.tap?["followups"]).compactMap({ $0 as? [String: Any] }) { usedItems.insert(SRS.id(q)) }
            if !planned.recipe.speak { listenCount += 1 }
            if outOfLesson(planned.recipe) { outside += 1 }
            for cid in planned.recipe.chunks {
                covered.insert(SRSCardKey(cid, planned.recipe.trace))
                pending.remove(SRSCardKey(cid, planned.recipe.trace))
            }
            // A coupled item also checks the listening of what the character says
            for cid in planned.heard {
                covered.insert(SRSCardKey(cid, "c"))
                pending.remove(SRSCardKey(cid, "c"))
            }
            others.append(planned)
        }
        /// Value of a TAP item for target (`cid`, `trace`), across both skills (set cover).
        func tapValue(_ p: Planned, _ cid: String, _ trace: String) -> Double {
            guard let it = p.tap else { return 0 }
            let type = tapType(it)
            let coupled = LessonScene.isCoupled(it)
            let said = p.recipe.speak ? p.recipe.chunks : []
            let heard = p.recipe.speak ? p.heard : p.recipe.chunks
            let coverP = said.filter { ($0 == cid && trace == "p") || pending.contains(SRSCardKey($0, "p")) }.count
            let coverC = heard.filter { ($0 == cid && trace == "c") || pending.contains(SRSCardKey($0, "c")) || L.compLag($0) }.count
            var s = Double(coverP) + 0.8 * Double(coverC)
            if coupled && coverP > 0 && coverC > 0 { s += 1.2 }
            if trace == "p" {
                // The highest rung the phrases allow wins (eligibility has already checked they do)
                s += coupledTypes.contains(type) ? 1.0 : 0.3
            } else if type == "hear_check" && (L.compLag(cid) || L.due(cid, "c")) {
                s += 1.0
            }
            if type == "pivot" && said.contains(where: { Double(L.cards[SRSCardKey($0, "p")]?.medianOnsetMs ?? 0) > 2500 }) { s += 0.8 }
            s += 0.5 * min(1.0, p.load / max(0.1, budget(p.recipe.trace)))
            if x.exclude.contains(p.recipe.itemId) { s -= 2.0 }
            return s
        }
        func bestTap(_ cid: String, _ trace: String, reason: String) -> (Planned, Double)? {
            var best: (Planned, Double)?
            for it in tapPool(cid, trace) {
                guard let p = tapPlan(it, reason: reason) else { continue }
                let v = tapValue(p, cid, trace)
                if best == nil || v > best!.1 { best = (p, v) }
            }
            return best
        }
        /// The same measure for a recipe, so the two compete on one scale.
        func recipeValue(_ p: Planned, _ cid: String, _ trace: String) -> Double {
            let cover = p.recipe.chunks.filter { $0 == cid || pending.contains(SRSCardKey($0, trace)) }.count
            var s = Double(cover) * (trace == "c" ? 0.8 : 1.0)
            if p.task == "reply" { s += 1.0 }
            if p.recipe.chunks.count == 1 && retired(cid, trace) { s -= 1.5 }
            s += 0.5 * min(1.0, p.load / max(0.1, budget(trace)))
            if x.exclude.contains(p.recipe.itemId) { s -= 2.0 }
            return s
        }
        // Scripted exchanges (the top rung): several turns with the character, each a full line.
        // One is ready once every phrase it needs said has been said cleanly in a line and as a
        // reply, and every phrase the character says has been introduced. They come first: what
        // an exchange covers is not drilled again in this batch.
        var chosenExchanges: [[String: Any]] = []
        var exchangeWhy: [[String: Any]] = []
        /// Session replay: what became of each target (debug only).
        var targetNotes: [SRSCardKey: String] = [:]
        func exchangeTurns(_ rail: [String: Any]) -> [[String: Any]] { Py.array(rail["turns"]).compactMap { $0 as? [String: Any] } }
        func exchangeSaid(_ rail: [String: Any]) -> [String] {
            var out: [String] = []
            for t in exchangeTurns(rail) { for cid in Py.strings(t["chunk_ids"]) where metas[cid] != nil && !out.contains(cid) { out.append(cid) } }
            return out
        }
        func exchangeReady(_ id: String, _ rail: [String: Any]) -> Bool {
            if let cur, let lid = rail["lesson_id"] as? String, let l = scene.lesson(lid), l.number > cur.number { return false }
            // Not one played a few minutes ago
            if let last = x.stageTimes["\(scene.key):xch:\(id)"], L.now - last < 600 { return false }
            let turns = exchangeTurns(rail)
            if turns.isEmpty { return false }
            for t in turns {
                let say = Py.strings(t["chunk_ids"]).filter { metas[$0] != nil }
                if !say.allSatisfy({ x.learner.known($0, "p") && allowed($0) && !newChunks.contains($0) && x.learner.rung($0) >= 3 }) { return false }
                if L.load(say, "p", factor: reply) > x.budgetP * talkAllowance { return false }
            }
            return LessonScene.railHeardChunks(rail).allSatisfy { metas[$0] == nil || (x.learner.known($0, "c") && allowed($0) && !newChunks.contains($0)) }
        }
        func unsettledP(_ cid: String) -> Bool {
            L.due(cid, "p") || (L.tier(cid, "p") == .active && (L.stats[SRSCardKey(cid, "p")]?.streak ?? 0) < settledStreak("p"))
        }
        if x.n >= 4 {
            var ready = scene.exchangeOrder.compactMap { id in scene.exchanges[id].flatMap { exchangeReady(id, $0) ? (id, $0) : nil } }
            var reviewOnly = 0
            while chosenExchanges.count < exchangesPerBatch, !ready.isEmpty {
                func value(_ e: (String, [String: Any])) -> Double {
                    let said = exchangeSaid(e.1)
                    var v = 0.0
                    for cid in said where !covered.contains(SRSCardKey(cid, "p")) { v += unsettledP(cid) || pending.contains(SRSCardKey(cid, "p")) ? 1.0 : 0.25 }
                    if said.contains(where: curTargets.contains) { v += 0.5 }
                    // Never played before: a little ahead of one that has been
                    if x.stageTimes["\(scene.key):xch:\(e.0)"] == nil { v += 0.3 }
                    return v
                }
                guard let best = ready.enumerated().max(by: { a, b in value(a.element) < value(b.element) }) else { break }
                let said = exchangeSaid(best.element.1)
                let inLesson = cur == nil || said.contains(where: lessonChunks.contains)
                // Something in it still needs practice; and inside a lesson at most one is pure review
                if value(best.element) < 1.0 || (!inLesson && reviewOnly >= 1) {
                    ready.remove(at: best.offset)
                    continue
                }
                if !inLesson { reviewOnly += 1 }
                if x.debug {
                    let key = "\(scene.key):xch:\(best.element.0)"
                    exchangeWhy.append([
                        "step": "exchange", "how": "the ready scripted exchange worth most: 1 per phrase still needing practice, 0.25 per other phrase not yet covered in this batch, +0.5 if it has one of the lesson's phrases, +0.3 if never played",
                        "exchange": best.element.0, "value": Py.round(value(best.element), 2), "needs_at_least": 1.0,
                        "ready_exchanges": ready.map { ["id": $0.0, "value": Py.round(value($0), 2)] as [String: Any] },
                        "phrases_said": said.map { cid -> [String: Any] in
                            ["chunk": cid, "covered_already": covered.contains(SRSCardKey(cid, "p")),
                             "needs_practice": unsettledP(cid) || pending.contains(SRSCardKey(cid, "p"))]
                        },
                        "has_lesson_phrase": said.contains(where: curTargets.contains), "in_lesson": inLesson,
                        "played_before": x.stageTimes[key] != nil,
                        "chunks": (said + LessonScene.railHeardChunks(best.element.1).filter { metas[$0] != nil && !said.contains($0) }).map { chunkDebug(L, $0) },
                    ])
                }
                chosenExchanges.append(best.element.1)
                for cid in said {
                    covered.insert(SRSCardKey(cid, "p"))
                    pending.remove(SRSCardKey(cid, "p"))
                }
                for cid in LessonScene.railHeardChunks(best.element.1) where metas[cid] != nil {
                    covered.insert(SRSCardKey(cid, "c"))
                    pending.remove(SRSCardKey(cid, "c"))
                }
                for t in exchangeTurns(best.element.1) { usedItems.insert(SRS.id(t)) }
                ready.remove(at: best.offset)
            }
            slots = max(0, slots - exchangePlaces * chosenExchanges.count)
        }

        // Three passes: the second lets listening past its share if the batch would otherwise be
        // short; the third, only when the batch would otherwise be empty, lets a phrase past its
        // first drills be practised on its own. Otherwise it never is: it comes back inside a line.
        for pass in 0..<3 {
            let relaxed = pass >= 1
            let alone = pass == 2
            if alone && !(others.isEmpty && introPlans.isEmpty && chosenExchanges.isEmpty) { break }
            for (ti, (key, reason, solo)) in targets.enumerated() {
                if others.count >= slots { break }
                if covered.contains(key) {
                    if x.debug && targetNotes[key] == nil { targetNotes[key] = "covered by an activity chosen for another target" }
                    continue
                }
                if key.trace == "c" && !relaxed && listenCount >= listenQuota {
                    if x.debug { targetNotes[key] = "left: the batch's listening share (\(listenQuota)) was used" }
                    continue
                }
                var planned: Planned?
                var why: [String: Any] = [:]
                if solo {
                    if let r = soloRecipe(key.node, key.trace), !usedItems.contains(r.itemId) {
                        planned = Planned(recipe: r, task: r.speak ? "translate" : "listen", load: baseLoad(r), reason: reason)
                        if x.debug { why = ["picked": "solo", "how": "still owes a drill on its own: the lightest line with nothing else new in it"] }
                    }
                } else {
                    // A recipe and a TAP item compete on what they cover in both skills
                    let rec = bestRecipe(key.node, key.trace, pending: pending)
                        .map { Planned(recipe: $0.recipe, task: $0.task, load: $0.load, reason: reason) }
                    let tapReason = key.trace == "c" && reason == "Practice" ? "Listening check" : reason
                    let tap = bestTap(key.node, key.trace, reason: tapReason)
                    if let rec, let tap {
                        let rv = recipeValue(rec, key.node, key.trace)
                        planned = tap.1 >= rv ? tap.0 : rec
                        if x.debug {
                            why = [
                                "picked": tap.1 >= rv ? "tap" : "recipe",
                                "how": "the best TAP item and the best plain line for this phrase compete on value; the TAP item wins a tie",
                                "tap_value": Py.round(tap.1, 3), "recipe_value": Py.round(rv, 3),
                                "tap_candidate": ["item": tap.0.recipe.itemId, "type": tap.0.task, "load": Py.round(tap.0.load, 2)] as [String: Any],
                                "recipe_candidate": ["item": rec.recipe.itemId, "type": rec.task, "load": Py.round(rec.load, 2), "text": rec.recipe.text] as [String: Any],
                            ]
                        }
                    } else {
                        planned = tap?.0 ?? rec
                        if x.debug, planned != nil {
                            why = tap != nil
                                ? ["picked": "tap", "how": "the best TAP item for this phrase (no plain line was available)", "tap_value": Py.round(tap!.1, 3)]
                                : ["picked": "recipe", "how": "the heaviest plain line with this phrase that fits the budget (no TAP item was available)"]
                        }
                    }
                }
                if let planned {
                    if !relaxed && outOfLesson(planned.recipe) && outside >= reviewsPerLessonBatch {
                        if x.debug { targetNotes[key] = "left: the batch already has \(reviewsPerLessonBatch) drills from outside the lesson" }
                        continue
                    }
                    if !solo && !alone && planned.tap == nil && planned.recipe.chunks.count == 1 {
                        if x.debug { targetNotes[key] = "left: past its first drills, it is not drilled on its own (only a one-phrase line was available)" }
                        continue
                    }
                    if x.debug {
                        var p = planned
                        why["step"] = "target"
                        why["pass"] = pass
                        why["target"] = ["chunk": key.node, "trace": key.trace, "reason": reason, "solo": solo, "position": ti, "of": targets.count] as [String: Any]
                        why["also_covers_pending"] = (p.recipe.chunks.filter { $0 != key.node && pending.contains(SRSCardKey($0, p.recipe.trace)) }
                            + p.heard.filter { pending.contains(SRSCardKey($0, "c")) })
                        why["allowance"] = p.tap != nil || p.task == "reply" ? comboAllowance : 1.0
                        p.why = why
                        targetNotes[key] = "taken (pass \(pass)): \(p.task) \(p.recipe.itemId)"
                        take(p)
                    } else {
                        take(planned)
                    }
                } else if x.debug {
                    targetNotes[key] = "left: nothing eligible to practise it with"
                }
            }
            // Places still free go to whatever comes closest to the budget from below
            while others.count < slots {
                var best: (Planned, Double)?
                // Session replay (debug only): how the winner scored, and what came second
                var bestParts: [String: Any] = [:]
                var runnerUp: [String: Any]?
                var fillCandidates = 0
                // TAP items first, on the same measure plus a lean towards them
                for it in scene.tapItems {
                    guard let p = tapPlan(it, reason: "Practice") else { continue }
                    let r = p.recipe
                    if !r.speak && !relaxed && listenCount >= listenQuota { continue }
                    if !relaxed && outOfLesson(r) && outside >= reviewsPerLessonBatch { continue }
                    let b = budget(r.trace)
                    if p.load > b * comboAllowance { continue }
                    let dueIn = r.chunks.filter { L.due($0, r.trace) }.count + p.heard.filter { L.due($0, "c") }.count
                    let fresh = r.chunks.filter { !covered.contains(SRSCardKey($0, r.trace)) }.count
                        + p.heard.filter { !covered.contains(SRSCardKey($0, "c")) }.count
                    if fresh == 0 && !relaxed { continue }
                    let score = min(1.0, p.load / b) + 0.15 * Double(dueIn) + 0.3 - (x.exclude.contains(r.itemId) ? 0.5 : 0.0) + (lessonLine(r) ? 0.2 : 0.0)
                    if x.debug { fillCandidates += 1 }
                    if best == nil || score > best!.1 {
                        if x.debug {
                            if let b0 = best { runnerUp = ["item": b0.0.recipe.itemId, "type": b0.0.task, "score": Py.round(b0.1, 3)] }
                            bestParts = [
                                "load_over_budget": Py.round(min(1.0, p.load / b), 3), "due_phrases": dueIn, "due_bonus": Py.round(0.15 * Double(dueIn), 3),
                                "tap_lean": 0.3, "just_done_penalty": x.exclude.contains(r.itemId) ? -0.5 : 0.0,
                                "lesson_line_bonus": lessonLine(r) ? 0.2 : 0.0, "not_yet_covered": fresh,
                            ]
                        }
                        best = (p, score)
                    } else if x.debug, runnerUp == nil || score > (Py.number(runnerUp?["score"]) ?? -1) {
                        runnerUp = ["item": r.itemId, "type": p.task, "score": Py.round(score, 3)]
                    }
                }
                for r in scene.recipes where !usedItems.contains(r.itemId) && eligible(r) && freshIn(r).isEmpty {
                    if !r.speak && !relaxed && listenCount >= listenQuota { continue }
                    if !relaxed && outOfLesson(r) && outside >= reviewsPerLessonBatch { continue }
                    // A chunk past its first drills is not drilled alone
                    if r.chunks.count == 1 && (!alone || retired(r.chunks[0], r.trace)) { continue }
                    let b = budget(r.trace)
                    var p = Planned(recipe: r, task: r.speak ? "translate" : "listen", load: baseLoad(r), reason: "Practice")
                    if r.speak, let cue = scene.replyCues[r.itemId], cueKnown(cue), L.rung(of: r.chunks) >= 2 {
                        let asReply = L.load(r.chunks, "p", factor: reply)
                        if asReply <= b * comboAllowance { p = Planned(recipe: r, task: "reply", load: asReply, reason: "Practice") }
                    }
                    if p.load > b * (p.task == "reply" ? comboAllowance : 1) { continue }
                    // Nearest the budget, leaning to lines with something due and away from ones just done
                    let dueIn = r.chunks.filter { L.due($0, r.trace) }.count
                    let fresh = r.chunks.filter { !covered.contains(SRSCardKey($0, r.trace)) }.count
                    if fresh == 0 && !relaxed { continue }
                    let score = min(1.0, p.load / b) + 0.15 * Double(dueIn) - (x.exclude.contains(r.itemId) ? 0.5 : 0.0) + (lessonLine(r) ? 0.2 : 0.0)
                        + (p.task == "reply" ? 0.3 : 0.0)
                    if x.debug { fillCandidates += 1 }
                    if best == nil || score > best!.1 {
                        if x.debug {
                            if let b0 = best { runnerUp = ["item": b0.0.recipe.itemId, "type": b0.0.task, "score": Py.round(b0.1, 3)] }
                            bestParts = [
                                "load_over_budget": Py.round(min(1.0, p.load / b), 3), "due_phrases": dueIn, "due_bonus": Py.round(0.15 * Double(dueIn), 3),
                                "reply_bonus": p.task == "reply" ? 0.3 : 0.0, "just_done_penalty": x.exclude.contains(r.itemId) ? -0.5 : 0.0,
                                "lesson_line_bonus": lessonLine(r) ? 0.2 : 0.0, "not_yet_covered": fresh,
                            ]
                        }
                        best = (p, score)
                    } else if x.debug, runnerUp == nil || score > (Py.number(runnerUp?["score"]) ?? -1) {
                        runnerUp = ["item": r.itemId, "type": p.task, "score": Py.round(score, 3)]
                    }
                }
                guard let (p, bestScore) = best else { break }
                if x.debug {
                    var q = p
                    q.why = [
                        "step": "fill", "pass": pass,
                        "how": "a place was still free after the targets: of everything eligible, the one closest to the budget from below (plus the bonuses shown)",
                        "score": Py.round(bestScore, 3), "score_parts": bestParts, "candidates": fillCandidates,
                        "runner_up": runnerUp ?? NSNull(), "allowance": p.tap != nil || p.task == "reply" ? comboAllowance : 1.0,
                    ]
                    take(q)
                } else {
                    take(p)
                }
            }
            if others.count >= slots { break }
        }

        // 3. Lay the batch out: a warm-up, then each new chunk with its first drill, then the second drills
        /// Session replay: the planner's reasons for `p`, with the state of every phrase in it.
        func debugInfo(_ p: Planned) -> [String: Any] {
            var d = p.why ?? [:]
            let trace = p.recipe.trace
            d["item"] = p.recipe.itemId
            d["variant"] = p.recipe.variantId ?? NSNull()
            d["line"] = p.recipe.text
            d["source"] = ["authored lesson item", "generated chunk drill", "line from the conversation", "TAP item"][min(3, max(0, p.recipe.source))]
            d["task"] = p.task
            d["task_factor"] = factor(p.task)
            d["skill"] = trace
            d["load"] = Py.round(p.load, 2)
            d["budget"] = Py.round(budget(trace), 2)
            d["load_over_budget"] = Py.round(p.load / max(0.1, budget(trace)), 3)
            if !p.heard.isEmpty || p.loadC > 0 {
                d["load_c"] = Py.round(p.loadC, 2)
                d["budget_c"] = Py.round(x.budgetC, 2)
            }
            d["rung_of_line"] = p.recipe.speak ? L.rung(of: p.recipe.chunks) : NSNull()
            d["outside_lesson"] = outOfLesson(p.recipe)
            d["just_done"] = x.exclude.contains(p.recipe.itemId)
            d["chunks"] = p.recipe.chunks.map { chunkDebug(L, $0) }
            if !p.heard.isEmpty { d["heard_chunks"] = p.heard.map { chunkDebug(L, $0) } }
            return d
        }
        func activity(_ p: Planned) -> [String: Any] {
            if var item = p.tap {
                item["schedule_reason"] = p.reason
                var act: [String: Any] = [
                    "type": p.task, "item": item, "reason": p.reason,
                    "load": Py.round(p.load, 2), "budget": Py.round(budget(p.recipe.trace), 2),
                ]
                if LessonScene.isCoupled(item) {
                    act["load_c"] = Py.round(p.loadC, 2)
                    act["budget_c"] = Py.round(x.budgetC, 2)
                }
                if x.debug { act["debug"] = debugInfo(p) }
                return act
            }
            var item = (try? scene.getItemVariant(p.recipe.itemId, p.recipe.variantId)) ?? [:]
            item["schedule_reason"] = p.reason
            var act: [String: Any] = [
                "type": p.task, "item": item, "reason": p.reason,
                "load": Py.round(p.load, 2), "budget": Py.round(budget(p.recipe.trace), 2),
            ]
            if p.task == "reply", let cue = scene.replyCues[p.recipe.itemId] { act["cue"] = cue }
            if x.debug { act["debug"] = debugInfo(p) }
            return act
        }
        var activities: [[String: Any]] = []
        var queueOthers = others
        func nextOther() { if !queueOthers.isEmpty { activities.append(activity(queueOthers.removeFirst())) } }
        if !introPlans.isEmpty { nextOther() }
        for plan in introPlans {
            if let intro = plan.intro { activities.append(intro) }
            if let first = plan.drills.first { activities.append(activity(first)) }
            nextOther()
        }
        for plan in introPlans {
            for d in plan.drills.dropFirst() { activities.append(activity(d)) }
        }
        while !queueOthers.isEmpty { nextOther() }
        for (ri, rail) in chosenExchanges.enumerated() {
            var act: [String: Any] = [
                "type": "mini_roleplay", "mini_roleplay": rail, "practice": true, "reason": "Exchange",
                "lesson_id": rail["lesson_id"] ?? cur?.id ?? NSNull(),
            ]
            if x.debug, exchangeWhy.indices.contains(ri) { act["debug"] = exchangeWhy[ri] }
            activities.append(act)
        }

        // 4. A conversation, once every turn of it fits the budget
        let mini = conversationFit(scene, mode: "mini", L, budgetP: x.budgetP, budgetC: x.budgetC)
        let full = conversationFit(scene, mode: "full", L, budgetP: x.budgetP, budgetC: x.budgetC)
        let miniDone = x.stageDone["\(scene.key):mini"] ?? false
        let fullDone = x.stageDone["\(scene.key):full"] ?? false
        let b3 = ((x.batch % 3) + 3) % 3
        var heardNow: [String] = []
        if let cur {
            // 4a. Inside a lesson: its comprehension conversation, then its capstone (at most one a batch)
            let finale = lessonFinale(scene, cur, L, x.learner, x: x, scope: lessonChunks.union(priorChunks), b3: b3)
            if var act = finale.activity {
                if x.debug {
                    let targets = lessonTargets(scene, cur)
                    func tr(_ cid: String) -> String { metas[cid]?.primaryTrace ?? "c" }
                    act["debug"] = [
                        "step": "lesson finale",
                        "how": "the lesson's listening conversation once \(Int(comprehensionShare * 100))% of its phrases are known, its capstone once all are settled (the capstone waits for a waiting conversation except every third batch)",
                        "lesson": cur.id, "batch_mod_3": b3,
                        "lesson_phrases": targets.count,
                        "known": targets.filter { L.known($0, tr($0)) }.count,
                        "settled": targets.filter { L.settled($0, tr($0)) }.count,
                        "not_settled": targets.filter { !L.settled($0, tr($0)) },
                        "new_phrases_heard_in_it": finale.heard,
                    ] as [String: Any]
                }
                activities.append(act)
            }
            heardNow = finale.heard
        } else if unit.allDone {
            // 4b. The unit is done: review, and every third batch an open roleplay on the next mission
            if b3 == 2 && !activities.isEmpty {
                var act: [String: Any] = ["type": "roleplay", "mode": "full"]
                if let last = scene.lessons.last { act["lesson_id"] = last.id }
                if let m = nextMission(scene.missions, scene: scene, stageDone: x.stageDone, stageTimes: x.stageTimes, last: x.lastMissionId) {
                    act["mission"] = m
                }
                if x.debug {
                    act["debug"] = [
                        "step": "open role-play", "how": "the unit is done: every third batch (batch mod 3 = 2) ends with an open role-play on the next mission",
                        "batch_mod_3": b3, "last_mission": x.lastMissionId ?? NSNull(),
                    ] as [String: Any]
                }
                activities.append(act)
            }
        } else {
            var roleplay: String?
            if full.ready && miniDone && (!fullDone || b3 == 2) {
                roleplay = "full"
            } else if mini.ready && (!miniDone || (!full.ready && b3 == 2)) {
                roleplay = "mini"
            }
            if let roleplay, !activities.isEmpty {
                var act: [String: Any] = ["type": "roleplay", "mode": roleplay]
                if x.debug {
                    act["debug"] = [
                        "step": "conversation", "how": "offered once every turn of it fits the budgets (the full one after the short one; again every third batch)",
                        "mini_ready": mini.ready, "full_ready": full.ready, "mini_done": miniDone, "full_done": fullDone, "batch_mod_3": b3,
                    ] as [String: Any]
                }
                activities.append(act)
            }
        }
        // 4c. A micro-exchange (Rung 3): a 2–3 turn slice of the conversation, once everything it
        // needs said is settled. Inside a lesson the lesson's own (else an earlier one still
        // unplayed); with the unit done, every third batch, the one played longest ago.
        if !activities.isEmpty, !scene.microExchangeOrder.isEmpty {
            func done(_ id: String) -> Bool { stageDone(scene, "mx", id, x.stageDone) }
            func ready(_ mx: [String: Any]) -> Bool { microExchangeReady(mx, x.learner, allowed: allowed) }
            let all = scene.microExchangeOrder.compactMap { id in scene.microExchanges[id].map { (id, $0) } }
            var pick: (String, [String: Any])?
            if let cur {
                let earlier = Set(scene.lessons.filter { $0.number <= cur.number }.map(\.id))
                let open = all.filter { !done($0.0) && earlier.contains(($0.1["lesson_id"] as? String) ?? "") && ready($0.1) }
                pick = open.first { ($0.1["lesson_id"] as? String) == cur.id } ?? (b3 == 1 ? open.first : nil)
            } else if unit.allDone && b3 == 1 {
                pick = all.filter { ready($0.1) }.min { a, b in
                    let ta = x.stageTimes["\(scene.key):mx:\(a.0)"] ?? 0, tb = x.stageTimes["\(scene.key):mx:\(b.0)"] ?? 0
                    return ta < tb
                }
            }
            if let (mxId, mx) = pick {
                var act: [String: Any] = [
                    "type": "micro_exchange", "micro_exchange": mx, "reason": "Micro-exchange",
                    "lesson_id": mx["lesson_id"] ?? cur?.id ?? NSNull(),
                ]
                if x.debug {
                    act["debug"] = [
                        "step": "micro-exchange", "how": "a 2–3 turn slice of the conversation, once everything it needs said is settled (the lesson's own first; an earlier lesson's on batch mod 3 = 1)",
                        "micro_exchange": mxId, "batch_mod_3": b3, "ready": all.filter { ready($0.1) }.map(\.0), "played": all.filter { done($0.0) }.map(\.0),
                    ] as [String: Any]
                }
                activities.append(act)
            }
        }
        for i in activities.indices { activities[i]["aid"] = "\(x.batch):\(i)" }

        var dueCount = 0
        for cid in chunkIds where L.due(cid, metas[cid]?.primaryTrace ?? "c") { dueCount += 1 }
        var feed: [String: Any] = [
            "activities": activities,
            "due_count": dueCount,
            "items_total": scene.curriculumItems.count,
            "ready_for_mini_goal": mini.ready,
            "ready_for_roleplay": full.ready,
            "pacing": summary(scene, L, budgetP: x.budgetP, budgetC: x.budgetC, cap: x.cap),
        ]
        if !scene.lessons.isEmpty {
            feed["active_lesson"] = activeLessonSummary(scene, x.learner, focus: unit) ?? NSNull()
            feed["lessons"] = lessonRoadmap(scene, x.learner, stageDone: x.stageDone, current: cur?.id)
        }
        // With intro cards a chunk is introduced when its card has been seen (`/api/intro/seen`);
        // without them, as the batch that first uses it is served
        var now: [String] = []
        if !x.introNew {
            now = silent + heardNow.filter { !silent.contains($0) }
            now += newChunks.filter { !now.contains($0) }
        }
        if x.debug {
            // Batch-level facts, once per feed (session replay)
            let listenQuotaNow = listenQuota, listenCountNow = listenCount
            feed["debug"] = [
                "scene": scene.key, "batch": x.batch, "batch_mod_3": b3, "n": x.n,
                "lesson": cur?.id ?? NSNull(), "lesson_requested": x.lessonId ?? NSNull(), "unit_done": unit.allDone,
                "budget_p": x.budgetP, "budget_c": x.budgetC, "combo_allowance": comboAllowance, "talk_allowance": talkAllowance,
                "cap": x.cap, "active_weight": Py.round(activeWeight(x.learner.stats, drillable: x.learner.drillable), 2),
                "room_for_new": Py.round(roomAtStart, 2), "new_left_today": dailyAtStart, "introduced_today": x.introducedToday,
                "intro_cards": x.introNew, "solo_need": x.learner.soloNeed,
                "listen_quota": listenQuotaNow, "listen_count": listenCountNow, "listening_unsettled": listeningUnsettledAtStart,
                "just_done": Array(x.exclude).sorted(),
                "met_in_conversation": x.encountered, "conversation_repairs": x.microDrills,
                "intro_queue": Array(queue.prefix(30)), "intro_queue_length": queue.count, "intro_decisions": introNotes,
                "new_this_batch": newChunks,
                "drill_places": ["asked": x.n, "after_new_phrase_drills": max(0, x.n - introPlans.reduce(0) { $0 + $1.drills.count }), "after_exchanges": slots, "filled": others.count] as [String: Any],
                "targets": targets.prefix(60).map { t -> [String: Any] in
                    ["chunk": t.0.node, "text": metas[t.0.node]?.text ?? "", "trace": t.0.trace, "reason": t.1, "solo": t.2,
                     "outcome": targetNotes[t.0] ?? (covered.contains(t.0) ? "covered by another activity" : "not reached: the batch was full")]
                },
                "targets_total": targets.count,
                "mini_ready": mini.ready, "full_ready": full.ready,
            ] as [String: Any]
        }
        return (feed, now)
    }

    // MARK: lessons

    /// The lesson to work on: the one asked for, else the first not completed. Nil with `allDone`
    /// once every lesson is completed (and nil, not done, for a scene without lessons).
    static func lessonFocus(_ scene: LessonScene, stageDone: [String: Bool], requested: String?) -> (lesson: Lesson?, allDone: Bool) {
        if scene.lessons.isEmpty { return (nil, false) }
        if let l = scene.lesson(requested) { return (l, false) }
        if let l = scene.lessons.first(where: { !lessonDone(scene, $0, stageDone) }) { return (l, false) }
        return (nil, true)
    }

    static func lessonDone(_ scene: LessonScene, _ l: Lesson, _ stageDone: [String: Bool]) -> Bool {
        stageDone["\(scene.key):lesson:\(l.id)"] ?? false
    }

    static func stageDone(_ scene: LessonScene, _ kind: String, _ id: String, _ stageDone: [String: Bool]) -> Bool {
        stageDone["\(scene.key):\(kind):\(id)"] ?? false
    }

    /// The lesson's phrases that a drill can practise (one no drill uses could never be settled).
    static func lessonTargets(_ scene: LessonScene, _ l: Lesson) -> [String] {
        l.targetChunks.filter { scene.metas[$0] != nil && !(scene.recipesByChunk[$0] ?? []).isEmpty }
    }

    static func trace(_ L: Learner, _ cid: String) -> String { L.metas[cid]?.primaryTrace ?? "c" }

    /// The lesson's closing activity for this batch: its comprehension conversation once most of its
    /// phrases can be said, its capstone (the scripted roleplay, or a mission) once all of them are
    /// settled. `heard` are phrases to follow the conversation's questions ask about, to mark
    /// introduced as it is served when intro cards are off. With them on they stay new: hearing one
    /// in a conversation is not its introduction, and it still gets its card before any drill.
    static func lessonFinale(_ scene: LessonScene, _ cur: Lesson, _ L: Learner, _ start: Learner, x: FeedInput, scope: Set<String>, b3: Int)
        -> (activity: [String: Any]?, heard: [String])
    {
        let targets = lessonTargets(scene, cur)
        let knownTargets = targets.filter { L.known($0, trace(L, $0)) }

        var comprehension: ([String: Any], [String])?
        let compReady = targets.isEmpty
            || (Double(knownTargets.count) >= comprehensionShare * Double(targets.count) && knownTargets.contains { !L.fresh($0, trace(L, $0)) })
        if compReady {
            for convId in cur.comprehensionIds where !stageDone(scene, "conv", convId, x.stageDone) {
                guard let conv = scene.comprehension[convId] else { continue }
                var heard: [String] = []
                var ok = true
                for q in Py.array(conv["questions"]).compactMap({ $0 as? [String: Any] }) {
                    for cid in Py.strings(q["chunk_ids"]) where L.metas[cid] != nil && !L.known(cid, "c") {
                        // Something to say must have been taught; something only heard is met right
                        // here (a conversation is meant to carry some language the learner has not met)
                        if L.metas[cid]?.speakable == true || !scope.contains(cid) { ok = false } else if !heard.contains(cid) { heard.append(cid) }
                    }
                }
                if ok {
                    comprehension = ([
                        "type": "comprehension", "conversation": conv, "lesson_id": cur.id, "reason": "Listening conversation",
                    ], heard)
                    break
                }
            }
        }

        // The capstone: every phrase of the lesson settled, and every phrase the script needs said
        // already taught. It waits for a waiting comprehension conversation, except every third batch.
        var capstone: [String: Any]?
        if targets.allSatisfy({ L.settled($0, trace(L, $0)) }) && (comprehension == nil || b3 == 2) {
            if cur.capstoneType == "roleplay" {
                var act: [String: Any] = [
                    "type": "roleplay", "mode": (cur.capstone["mode"] as? String) ?? "full", "lesson_id": cur.id,
                    "is_capstone": true, "reason": "Lesson capstone",
                ]
                if let m = nextMission(scene.missionPool(for: cur), scene: scene, stageDone: x.stageDone, stageTimes: x.stageTimes, last: x.lastMissionId) {
                    act["mission"] = m
                }
                capstone = act
            } else {
                for rid in cur.railOrder where !stageDone(scene, "rail", rid, x.stageDone) {
                    guard let rail = scene.miniRoleplays[rid] else { continue }
                    let sayable = Py.array(rail["turns"]).compactMap { $0 as? [String: Any] }.allSatisfy { turn in
                        Py.strings(turn["chunk_ids"]).allSatisfy { cid in
                            guard let m = start.metas[cid] else { return true }
                            return m.speakable ? start.known(cid, "p") : start.known(cid, "c")
                        }
                    }
                    // A scripted exchange carries nothing new: what the character says has had its card too
                    let followable = LessonScene.railHeardChunks(rail).allSatisfy { start.metas[$0] == nil || start.known($0, "c") }
                    if !sayable || !followable { continue }
                    capstone = [
                        "type": "mini_roleplay", "mini_roleplay": rail, "lesson_id": cur.id, "is_capstone": rid == cur.capstoneId,
                        "reason": rid == cur.capstoneId ? "Lesson capstone" : "Mini-roleplay",
                    ]
                    break
                }
            }
        }
        if let capstone { return (capstone, []) }
        if let comprehension { return (comprehension.0, comprehension.1) }
        return (nil, [])
    }

    /// The mission to play next: never the one played last (unless it is the only one), the first
    /// not yet completed, else the one completed longest ago.
    static func nextMission(_ pool: [[String: Any]], scene: LessonScene, stageDone: [String: Bool], stageTimes: [String: Double], last: String?) -> [String: Any]? {
        func id(_ m: [String: Any]) -> String { (m["id"] as? String) ?? "" }
        var options = pool.filter { id($0) != (last ?? "") }
        if options.isEmpty { options = pool }
        if let unplayed = options.first(where: { !Pacing.stageDone(scene, "mission", id($0), stageDone) }) { return unplayed }
        func when(_ m: [String: Any]) -> Double { stageTimes["\(scene.key):mission:\(id(m))"] ?? 0 }
        return options.enumerated().min { a, b in
            when(a.element) != when(b.element) ? when(a.element) < when(b.element) : a.offset < b.offset
        }?.element
    }

    /// The lesson roadmap: each lesson's status and progress.
    static func lessonRoadmap(_ scene: LessonScene, _ L: Learner, stageDone: [String: Bool], current: String?) -> [[String: Any]] {
        scene.lessons.map { l -> [String: Any] in
            let targets = lessonTargets(scene, l)
            let done = lessonDone(scene, l, stageDone)
            let capstoneDone: Bool
            if l.capstoneType == "roleplay" {
                capstoneDone = done || scene.missionPool(for: l).contains { Pacing.stageDone(scene, "mission", ($0["id"] as? String) ?? "", stageDone) }
            } else {
                capstoneDone = done || (l.capstoneId.map { Pacing.stageDone(scene, "rail", $0, stageDone) } ?? false)
            }
            return [
                "id": l.id, "number": l.number, "title": l.title, "summary": l.summary,
                "status": done ? "completed" : (l.id == current ? "current" : "locked"),
                "chunks_known": targets.filter { L.known($0, trace(L, $0)) }.count,
                "chunks_settled": targets.filter { L.settled($0, trace(L, $0)) }.count,
                "chunks_total": targets.count,
                "comprehension_done": l.comprehensionIds.allSatisfy { Pacing.stageDone(scene, "conv", $0, stageDone) },
                "capstone_done": capstoneDone,
                "capstone": l.capstoneSummary,
            ] as [String: Any]
        }
    }

    /// The lesson the feed is working on (the last one, with `all_done`, once the unit is done).
    static func activeLessonSummary(_ scene: LessonScene, _ L: Learner, focus: (lesson: Lesson?, allDone: Bool)) -> [String: Any]? {
        guard let l = focus.lesson ?? scene.lessons.last else { return nil }
        let targets = lessonTargets(scene, l)
        return [
            "id": l.id, "number": l.number, "title": l.title, "summary": l.summary,
            "total_lessons": scene.lessons.count,
            "chunks_settled": targets.filter { L.settled($0, trace(L, $0)) }.count,
            "chunks_total": targets.count,
            "all_done": focus.allDone,
        ]
    }

    /// The lightest drill of the weakest chunk of a missed item, to do straight after the miss.
    static func repair(_ scene: LessonScene, _ L: Learner, missed: [String], trace: String, budget: Double, notItem: String, under: Double) -> [String: Any]? {
        let metas = L.metas
        let order = missed.filter { metas[$0] != nil && L.known($0, trace) }.sorted { a, b in
            L.tier(a, trace) != L.tier(b, trace) ? L.tier(a, trace) < L.tier(b, trace) : L.cost(a, trace) > L.cost(b, trace)
        }
        for cid in order {
            let pool = (scene.recipesByChunk[cid] ?? []).map { scene.recipes[$0] }.filter { r in
                r.trace == trace && r.itemId != notItem && r.chunks.count <= 2
                    && r.chunks.allSatisfy { metas[$0] == nil || (L.known($0, trace) && ($0 == cid || !L.fresh($0, trace))) }
            }
            // Only something lighter than what was just missed is a step back
            let loaded = pool.map { ($0, L.load($0.chunks, trace, factor: $0.speak ? translate : listen)) }.filter { $0.1 < under - 0.01 }
            guard let best = loaded.min(by: { a, b in a.1 != b.1 ? a.1 < b.1 : a.0.index < b.0.index }) else { continue }
            guard var item = try? scene.getItemVariant(best.0.itemId, best.0.variantId) else { continue }
            item["schedule_reason"] = "Again, on its own"
            return [
                "type": best.0.speak ? "translate" : "listen", "item": item, "reason": "Again, on its own",
                "load": Py.round(best.1, 2), "budget": Py.round(budget * afterMiss, 2), "aid": "repair",
            ]
        }
        return nil
    }

    /// After a comprehension miss on a coupled item: a hear check (Rung 0) of one of the missed
    /// phrases, else the lightest listening drill of it.
    static func comprehensionRepair(_ scene: LessonScene, _ L: Learner, missed: [String], budget: Double, notItem: String, under: Double) -> [String: Any]? {
        let order = missed.filter { L.metas[$0] != nil && L.known($0, "c") }
        for cid in order {
            for id in scene.tapItemsByChunk[cid] ?? [] {
                guard id != notItem, var item = scene.tapItemsById[id], tapType(item) == "hear_check" else { continue }
                let ids = SRS.chunkIds(item).filter { L.metas[$0] != nil }
                guard ids.contains(cid), ids.allSatisfy({ L.known($0, "c") }) else { continue }
                item["schedule_reason"] = "Listen again"
                return [
                    "type": "hear_check", "item": item, "reason": "Listen again",
                    "load": Py.round(L.load(ids, "c", factor: factor("hear_check")), 2),
                    "budget": Py.round(budget * afterMiss, 2), "aid": "repair",
                ]
            }
        }
        return repair(scene, L, missed: order, trace: "c", budget: budget, notItem: notItem, under: under)
    }

    // MARK: conversations

    /// The longest phrase (in words) that is queued for practice because it came up in a
    /// conversation. A longer one is explained on the spot and left to the lesson's own order:
    /// most of a sentence is too much to take in as one new chunk.
    static let metInConversationWords = 5

    static func learnableWhenMet(_ m: ChunkMeta) -> Bool { words(m) <= metInConversationWords }

    /// Words in a chunk's text (a slot counts as one).
    static func words(_ m: ChunkMeta) -> Int {
        m.text.split(whereSeparator: { $0 == " " }).filter { $0.contains(where: \.isLetter) }.count
    }

    /// A conversation is ready when, at every turn of its shortest path, the character has a line
    /// the learner can follow and the learner has an answer they can give, each within budget
    /// (times `talkAllowance`).
    static func conversationFit(_ scene: LessonScene, mode: String, _ L: Learner, budgetP: Double, budgetC: Double) -> (ready: Bool, complication: Bool) {
        func hears(_ beat: String) -> Bool {
            let lines = (scene.beatLines[beat] ?? []).filter { !$0.isEmpty }
            return lines.isEmpty || lines.contains { L.load($0, "c", factor: listen) <= budgetC * talkAllowance }
        }
        func answers(_ beat: String) -> Bool {
            // Only an answer that settles what the character is asking counts: being able to add
            // a pastry does not end "anything else?", only being able to say "nothing else" does
            let replies = scene.settlingAnswers(beat)
            let lines = replies.flatMap { scene.beatLines[$0] ?? [] }.filter { !$0.isEmpty }
            // The learner can only answer with what they have been introduced to; an unfamiliar
            // phrase is tolerable in what they hear, never in what they must say
            return lines.isEmpty || lines.contains { line in
                line.allSatisfy { L.metas[$0] == nil || L.known($0, "p") } && L.load(line, "p", factor: talk) <= budgetP * talkAllowance
            }
        }
        var ready = true
        var complication = true
        for bid in scene.beatOrder {
            guard let b = scene.beats[bid], (b["speaker"] as? String) == "npc", !scene.isSide(bid) else { continue }
            if bid.contains("out_of_stock") || bid.contains("unavailable") {
                if !(hears(bid) && answers(bid)) { complication = false }
                continue
            }
            if mode != "full", (scene.beatIx[bid] ?? 0) >= LessonScene.miniGoalInteractions { continue }
            // Only the turns every conversation has. The usual-but-optional ones are taught next
            // (conversationLines) and, until then, the cloud keeps them light or explains them.
            if let f = b["frequency"] as? String, f != "always" { continue }
            if !(hears(bid) && answers(bid)) { ready = false }
        }
        return (ready, complication)
    }

    /// The cheapest line for the learner to follow, and the cheapest for them to answer with, at
    /// each turn of the conversation's shortest path: what to teach to make the conversation fit.
    static func conversationLines(_ scene: LessonScene, mode: String, _ L: Learner) -> [[String]] {
        conversationTurns(scene, mode: mode, L).flatMap { [$0.hear, $0.say].compactMap { $0 } }
    }

    /// `conversationLines`, turn by turn: the line to follow and the answer to give. With `from`
    /// (the character's last beat) only the turns from that one on.
    static func conversationTurns(_ scene: LessonScene, mode: String, _ L: Learner, from: String? = nil) -> [(hear: [String]?, say: [String]?)] {
        // A beat id can name several beats joined by "+"; the conversation is at the last of them
        let start = from.flatMap { $0.split(separator: "+").last }.flatMap { scene.beatOrder.firstIndex(of: String($0)) } ?? 0
        var out: [(hear: [String]?, say: [String]?)] = []
        for (ix, bid) in scene.beatOrder.enumerated() where ix >= start {
            guard let b = scene.beats[bid], (b["speaker"] as? String) == "npc", !scene.isSide(bid) else { continue }
            if bid.contains("out_of_stock") || bid.contains("unavailable") { continue }
            if mode != "full", (scene.beatIx[bid] ?? 0) >= LessonScene.miniGoalInteractions { continue }
            if (b["frequency"] as? String) == "sometimes" { continue }
            let hear = (scene.beatLines[bid] ?? []).min(by: { L.load($0, "c", factor: listen) < L.load($1, "c", factor: listen) })
            let lines = scene.settlingAnswers(bid).flatMap { scene.beatLines[$0] ?? [] }
            // Prefer an answer the lesson can actually teach (every chunk has a drill)
            let teachable = lines.filter { $0.allSatisfy { !(scene.recipesByChunk[$0] ?? []).isEmpty } }
            let say = (teachable.isEmpty ? lines : teachable).min(by: { L.load($0, "p", factor: talk) < L.load($1, "p", factor: talk) })
            out.append((hear, say))
        }
        return out
    }

    /// What the cloud needs to keep a conversation within the learner's budget.
    static func conversationPacing(_ scene: LessonScene, _ L: Learner, budgetP: Double, budgetC: Double, complication: Bool) -> [String: Any] {
        var hear: [String: Any] = [:]
        var say: [String: Any] = [:]
        var untouched: [String] = []
        var unsaid: [String] = []
        for (cid, m) in L.metas where scene.chunks[cid] != nil {
            hear[cid] = Py.round(L.cost(cid, "c"), 2)
            if m.speakable { say[cid] = Py.round(L.cost(cid, "p"), 2) }
            if !L.known(cid, "c") { untouched.append(cid) }
            if !L.known(cid, "p") { unsaid.append(cid) }
        }
        return [
            // Never met, and never taught to say: the cloud keeps the character to lines without the
            // first, and only asks (and lists as a goal) what can be answered without the second
            "untouched": untouched.sorted(), "unsaid": unsaid.sorted(),
            "listen": hear, "speak": say, "budget_listen": Py.round(budgetC * talkAllowance, 2), "budget_speak": Py.round(budgetP * talkAllowance, 2),
            "complication_ok": complication, "listen_factor": listen, "talk_factor": talk, "join": join,
        ]
    }

    // MARK: what the app shows

    static func summary(_ scene: LessonScene, _ L: Learner, budgetP: Double, budgetC: Double, cap: Double) -> [String: Any] {
        var counts = [Int](repeating: 0, count: ChunkTier.allCases.count)
        for cid in scene.recipeChunks {
            guard let m = L.metas[cid] else { continue }
            counts[L.tier(cid, m.primaryTrace).rawValue] += 1
        }
        var tiers: [String: Any] = [:]
        for t in ChunkTier.allCases { tiers[t.label.lowercased()] = counts[t.rawValue] }
        return [
            "budget_p": Py.round(budgetP, 2), "budget_c": Py.round(budgetC, 2),
            "active": Py.round(activeWeight(L.stats, drillable: L.drillable), 1), "cap": cap, "tiers": tiers,
        ]
    }
}
