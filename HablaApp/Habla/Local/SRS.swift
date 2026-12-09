import Foundation

// Port of app/srs.py: FSRS-6 (21 default weights, power-law forgetting curve, same-day stability
// update, target retention 0.90) on independent production ("p") / comprehension ("c") traces per
// global node, task-load weighting, the onset-latency automaticity cap and the guided session plan.
// The activity feed is no longer srs.py's: see Pacing.swift. Items stay dict-shaped ([String: Any])
// because they flow straight to the views.

struct SRSCardKey: Hashable {
    let node: String
    let trace: String
    init(_ node: String, _ trace: String) {
        self.node = node
        self.trace = trace
    }
}

/// One FSRS card (a row of `fsrs_cards`).
struct SRSCard {
    var nodeId: String
    var trace: String
    var stability: Double = 0.0
    var difficulty: Double = 5.0
    var reps: Int = 0
    var lapses: Int = 0
    var lastReview: Double = 0.0
    var due: Double = 0.0
    var state: String = "new"
    var medianOnsetMs: Int? = nil
    var onsetSamples: [Int] = []
    var lastRating: Int? = nil

    init(nodeId: String, trace: String) {
        self.nodeId = nodeId
        self.trace = trace
    }

    var dict: [String: Any] {
        [
            "node_id": nodeId, "trace": trace, "stability": stability, "difficulty": difficulty, "reps": reps,
            "lapses": lapses, "last_review": lastReview, "due": due, "state": state,
            "median_onset_ms": medianOnsetMs.map { $0 as Any } ?? NSNull(), "onset_samples": onsetSamples,
            "last_rating": lastRating.map { $0 as Any } ?? NSNull(),
        ]
    }
}

typealias SRSCards = [SRSCardKey: SRSCard]

enum SRS {
    // Official open-spaced-repetition FSRS-6 default parameters (w0..w20)
    static let W: [Double] = [
        0.212, 1.2931, 2.3065, 8.2956,
        6.4133, 0.8334, 3.0194, 0.001,
        1.8722, 0.1666, 0.796, 1.4835,
        0.0614, 0.2629, 1.6483, 0.6014,
        1.8729, 0.5425, 0.0912, 0.0658,
        0.1542,
    ]
    static let desiredRetention = 0.90
    static let decay = -W[20]
    static let factor = pow(0.9, 1.0 / decay) - 1.0  // R(t=S, S) == 0.90
    static let secondsPerDay = 86400.0

    static let again = 1, hard = 2, good = 3, easy = 4

    /// Task-load weights: complexity 1/2/3, roleplay ("mini"/"full").
    static func loadWeight(complexity: Int) -> Double? {
        switch complexity {
        case 1: return 0.6
        case 2: return 0.85
        case 3: return 1.0
        default: return nil
        }
    }
    static let roleplayLoadWeight = 1.3

    /// Automaticity onset thresholds (ms) by complexity.
    static func onsetThresholdMs(complexity: Int) -> Int? {
        switch complexity {
        case 1: return 2000
        case 2: return 2500
        case 3: return 3000
        default: return nil
        }
    }
    static let roleplayOnsetThresholdMs = 3000

    static let dailyReviewCap = 20

    static func clamp(_ v: Double, _ lo: Double, _ hi: Double) -> Double { max(lo, min(hi, v)) }

    static func retrievability(_ elapsedDays: Double, _ stability: Double) -> Double {
        if stability <= 0.0 { return 0.0 }
        if elapsedDays <= 0.0 { return 1.0 }
        return pow(1.0 + factor * elapsedDays / stability, decay)
    }

    static func nextIntervalDays(_ stability: Double, _ desired: Double = desiredRetention) -> Double {
        if stability <= 0.0 { return 0.0 }
        let raw = (stability / factor) * (pow(desired, 1.0 / decay) - 1.0)
        return max(0.05, min(3650.0, raw))
    }

    static func initialDifficulty(_ rating: Int) -> Double {
        clamp(W[4] - exp(W[5] * Double(rating - 1)) + 1.0, 1.0, 10.0)
    }

    static func initialStability(_ rating: Int) -> Double { max(0.1, W[rating - 1]) }

    static func newCard(_ nodeId: String, _ trace: String) -> SRSCard { SRSCard(nodeId: nodeId, trace: trace) }

    /// One FSRS-6 review with task-load weighting and onset tracking.
    static func reviewCard(_ card: SRSCard, _ rating: Int, now: Double, loadWeight: Double = 1.0, onsetMs: Double? = nil) -> SRSCard {
        let w = W
        let rating = Int(clamp(Double(rating), Double(again), Double(easy)))
        var out = card
        let reps = card.reps
        var lapses = card.lapses
        let sOld = card.stability
        let dOld = card.difficulty
        let lastRev = card.lastReview
        var dNew: Double
        var sNew: Double
        var state: String

        if reps == 0 || sOld <= 0.0 {
            dNew = initialDifficulty(rating)
            let sBase = initialStability(rating)
            sNew = max(0.1, sBase * clamp(loadWeight, 0.3, 1.5))
            if rating == again {
                lapses += 1
                state = "learning"
            } else {
                state = rating >= good ? "review" : "learning"
            }
        } else {
            let elapsedDays = max(0.0, (now - lastRev) / secondsPerDay)
            let r = retrievability(elapsedDays, sOld)

            let deltaD = -w[6] * Double(rating - 3)
            let dLin = dOld + deltaD * ((10.0 - dOld) / 9.0)
            let d0Easy = initialDifficulty(easy)
            dNew = clamp(w[7] * d0Easy + (1.0 - w[7]) * dLin, 1.0, 10.0)

            if elapsedDays < 1.0 {
                let sRaw = sOld * exp(w[17] * (Double(rating - 3) + w[18])) * pow(sOld, -w[19])
                if rating == again {
                    lapses += 1
                    sNew = max(0.1, min(sOld * 0.65, sRaw))
                    state = "relearning"
                } else {
                    let gain = max(0.0, sRaw - sOld) * clamp(loadWeight, 0.3, 1.5)
                    sNew = sRaw >= sOld ? max(0.1, sOld + gain) : max(0.1, sRaw)
                    state = "review"
                }
            } else if rating == again {
                lapses += 1
                let sForget = w[11] * pow(dNew, -w[12]) * (pow(sOld + 1.0, w[13]) - 1.0) * exp(w[14] * (1.0 - r))
                sNew = max(0.1, min(sOld, sForget))
                state = "relearning"
            } else {
                let hardPen = rating == hard ? w[15] : 1.0
                let easyBon = rating == easy ? w[16] : 1.0
                let sInc = exp(w[8]) * (11.0 - dNew) * pow(sOld, -w[9]) * (exp(w[10] * (1.0 - r)) - 1.0) * hardPen * easyBon
                sNew = max(0.1, sOld * (1.0 + sInc * clamp(loadWeight, 0.3, 1.5)))
                state = "review"
            }
        }

        let intervalS: Double
        if rating == again {
            intervalS = 600.0
        } else if rating == hard && reps == 0 {
            intervalS = 1800.0
        } else {
            intervalS = nextIntervalDays(sNew) * secondsPerDay
        }

        var samples = card.onsetSamples
        if let onsetMs, onsetMs >= 0, rating >= hard {
            samples.append(Int(onsetMs.rounded(.towardZero)))
            samples = Array(samples.suffix(5))
        }
        let medOnset = samples.isEmpty ? card.medianOnsetMs : samples.sorted()[samples.count / 2]

        out.stability = Py.round(sNew, 4)
        out.difficulty = Py.round(dNew, 4)
        out.reps = reps + 1
        out.lapses = lapses
        out.lastReview = now
        out.due = now + intervalS
        out.state = state
        out.onsetSamples = samples
        out.medianOnsetMs = medOnset
        out.lastRating = rating
        return out
    }

    /// 0..100 mastery score, retrievability, due state and the automaticity cap.
    static func cardMastery(_ card: SRSCard?, now: Double, onsetThresholdMs: Int = 2500) -> [String: Any] {
        guard let card, card.reps != 0, card.stability > 0.0 else {
            return [
                "score": 0, "retrievability": 0.0, "stability_days": 0.0, "difficulty": 5.0, "due": false,
                "overdue_days": 0.0, "state": "new", "reps": 0, "lapses": 0, "median_onset_ms": NSNull(),
                "automaticity_capped": false,
            ]
        }
        let s = card.stability
        let elapsedDays = max(0.0, (now - card.lastReview) / secondsPerDay)
        let r = retrievability(elapsedDays, s)
        let dueTs = card.due
        let isDue = now >= dueTs
        let overdueDays = isDue ? max(0.0, (now - dueTs) / secondsPerDay) : 0.0

        let stabFactor = 1.0 - exp(-s / 10.0)
        var rawScore = 100.0 * stabFactor * (0.35 + 0.65 * r)
        if card.reps > 0 && (card.lastRating ?? 1) >= hard {
            rawScore = max(rawScore, 18.0 * r)
        }
        var capped = false
        if card.trace == "p", let med = card.medianOnsetMs, med > onsetThresholdMs, rawScore > 80.0 {
            rawScore = 80.0
            capped = true
        }
        return [
            "score": Py.roundInt(clamp(rawScore, 0.0, 100.0)),
            "retrievability": Py.round(r, 3),
            "stability_days": Py.round(s, 2),
            "difficulty": Py.round(card.difficulty, 2),
            "due": isDue,
            "overdue_days": Py.round(overdueDays, 2),
            "state": card.state,
            "reps": card.reps,
            "lapses": card.lapses,
            "median_onset_ms": card.medianOnsetMs.map { $0 as Any } ?? NSNull(),
            "automaticity_capped": capped,
        ]
    }

    static func masteryScore(_ card: SRSCard?, now: Double, onsetThresholdMs: Int = 2500) -> Int {
        (cardMastery(card, now: now, onsetThresholdMs: onsetThresholdMs)["score"] as? Int) ?? 0
    }

    /// Drill verdict + speech-onset latency → FSRS rating (1..4).
    static func ratingFromGrade(_ verdict: String, onsetMs: Double?, thresholdMs: Int, partial: Bool = false) -> Int {
        if verdict == "red" { return again }
        if verdict == "yellow" || partial { return hard }
        if let o = onsetMs, o <= Double(Int((Double(thresholdMs) * 0.65).rounded(.towardZero))) { return easy }
        if let o = onsetMs, o > Double(Int((Double(thresholdMs) * 1.4).rounded(.towardZero))) { return hard }
        return good
    }

    // MARK: item accessors (dict-shaped curriculum items)

    static func id(_ it: [String: Any]) -> String { (it["id"] as? String) ?? "" }
    static func kind(_ it: [String: Any]) -> String { (it["kind"] as? String) ?? "" }
    static func chunkIds(_ it: [String: Any]) -> [String] { Py.strings(it["chunk_ids"]) }
    static func meaningCodes(_ it: [String: Any]) -> [String] { Py.strings(it["meaning_codes"]) }
    static func prerequisites(_ it: [String: Any]) -> [String] { Py.strings(it["prerequisites"]) }
    /// it.get("tier", 1)
    static func tier(_ it: [String: Any]) -> Int { Py.int(it["tier"]) ?? 1 }
    /// it.get("tier") (nil when absent)
    static func tierOrNil(_ it: [String: Any]) -> Int? { Py.int(it["tier"]) }
    static func complexity(_ it: [String: Any]) -> Int { Py.int(it["complexity"]) ?? 1 }

    private static func trace(_ it: [String: Any]) -> String { kind(it) == "prod" ? "p" : "c" }

    private static func reps(_ cards: SRSCards, _ node: String, _ tr: String) -> Int { cards[SRSCardKey(node, tr)]?.reps ?? 0 }

    private static func lexLess(_ a: [Int], _ b: [Int]) -> Bool {
        for (x, y) in zip(a, b) where x != y { return x < y }
        return a.count < b.count
    }

    // MARK: session plan

    static func buildSessionPlan(
        _ sceneItems: [[String: Any]],
        _ cards: SRSCards,
        _ microDrillChunks: [String],
        mode: String = "guided",
        tierFilter: Int? = nil,
        reviewsDoneToday: Int = 0,
        maxItems: Int = 12,
        now: Double
    ) -> [String: Any] {
        func nodeKeys(_ it: [String: Any]) -> [SRSCardKey] {
            let tr = trace(it)
            return chunkIds(it).map { SRSCardKey($0, tr) } + meaningCodes(it).map { SRSCardKey($0, tr) }
        }
        func isChunkKnown(_ cid: String) -> Bool {
            guard let c = cards[SRSCardKey(cid, "p")] else { return false }
            return c.reps > 0 && (c.lastRating ?? 1) >= hard
        }
        func isDue(_ k: SRSCardKey) -> Bool {
            guard let c = cards[k] else { return false }
            return c.reps > 0 && now >= c.due
        }
        func isUnseen(_ it: [String: Any]) -> Bool {
            let tr = trace(it)
            let cids = chunkIds(it)
            if cids.isEmpty { return true }
            return cids.contains { cards[SRSCardKey($0, tr)] == nil || cards[SRSCardKey($0, tr)]!.reps == 0 }
        }
        func prereqsMet(_ it: [String: Any], _ introduced: Set<String>) -> Bool {
            for pre in prerequisites(it) where !isChunkKnown(pre) && !introduced.contains(pre) { return false }
            return true
        }
        func common(_ items: [[String: Any]]) -> [String: Any] {
            [
                "mode": mode,
                "items": items,
                "due_count": countDueNodes(sceneItems, cards, now),
                "review_cap_remaining": max(0, dailyReviewCap - reviewsDoneToday),
                "micro_drill_count": microDrillChunks.count,
                "ready_for_mini_goal": checkMiniGoalReady(sceneItems, cards),
                "ready_for_roleplay": checkRoleplayReady(sceneItems, cards),
            ]
        }

        if mode == "tier", let tf = tierFilter {
            let chosen = sceneItems.filter { tierOrNil($0) == tf }.map { selectVariant($0, cards, reason: "Tier \(tf)") }
            var out = common(chosen)
            out["tier"] = tf
            return out
        }

        if mode == "comp_burst" {
            let pool = sceneItems.filter { kind($0) == "comp" }
            let keyed = pool.map { it -> ([Int], [String: Any]) in
                let k0 = nodeKeys(it).contains(where: isDue) ? 0 : (isUnseen(it) ? 1 : 2)
                return ([k0, tier(it)], it)
            }
            let sorted = stableSorted(keyed) { lexLess($0.0, $1.0) }.map { $0.1 }
            return common(sorted.prefix(8).map { selectVariant($0, cards, reason: "Comprehension burst") })
        }

        // Guided: micro-drills, composite-first due reviews, new items simple -> complex, comp pacing
        var selectedProd: [[String: Any]] = []
        var selectedComp: [[String: Any]] = []
        var usedIds = Set<String>()
        var introducedChunks = Set<String>()
        let budgetReviews = max(0, dailyReviewCap - reviewsDoneToday)

        let prodPool = sceneItems.filter { kind($0) == "prod" }
        let compPool = sceneItems.filter { kind($0) == "comp" }

        let microSet = Set(microDrillChunks)
        if !microSet.isEmpty {
            let cands = prodPool.filter { !Set(chunkIds($0)).isDisjoint(with: microSet) }
            let keyed = cands.map { it in ([complexity(it), -Set(chunkIds(it)).intersection(microSet).count], it) }
            for it in stableSorted(keyed, by: { lexLess($0.0, $1.0) }).prefix(3).map({ $0.1 }) where !usedIds.contains(id(it)) {
                usedIds.insert(id(it))
                introducedChunks.formUnion(chunkIds(it))
                selectedProd.append(selectVariant(it, cards, reason: "Post-roleplay micro-drill"))
            }
        }

        var dueProdNodes = Set<SRSCardKey>()
        for it in prodPool { for k in nodeKeys(it) where isDue(k) { dueProdNodes.insert(k) } }
        var coveredDue = Set<SRSCardKey>()
        var reviewsPicked = 0
        let maxReviews = min(budgetReviews, 5)

        while !dueProdNodes.subtracting(coveredDue).isEmpty && reviewsPicked < maxReviews {
            let remaining = dueProdNodes.subtracting(coveredDue)
            var bestIt: [String: Any]? = nil
            var bestScore = [0, 0, 0]
            for it in prodPool {
                if usedIds.contains(id(it)) { continue }
                let hit = Set(nodeKeys(it)).intersection(remaining)
                if hit.isEmpty { continue }
                let compositeBonus = chunkIds(it).count >= 2 ? 1 : 0
                let cand = [hit.count, compositeBonus, -tier(it)]
                if lexLess(bestScore, cand) {
                    bestScore = cand
                    bestIt = it
                }
            }
            guard let best = bestIt else { break }
            usedIds.insert(id(best))
            coveredDue.formUnion(Set(nodeKeys(best)).intersection(remaining))
            introducedChunks.formUnion(chunkIds(best))
            let n = bestScore[0]
            let label = n > 1 ? "FSRS review · refreshes \(n) due" : "FSRS due review"
            selectedProd.append(selectVariant(best, cards, reason: label))
            reviewsPicked += 1
        }

        let targetProd = max(6, maxItems - 3)
        let orderedProd = stableSorted(prodPool.map { ([tier($0), complexity($0)], $0) }, by: { lexLess($0.0, $1.0) }).map { $0.1 }
        for pass in 0..<2 {
            for it in orderedProd {
                if selectedProd.count >= targetProd { break }
                if usedIds.contains(id(it)) { continue }
                if pass == 0 && !isUnseen(it) { continue }
                if !prereqsMet(it, introducedChunks) { continue }
                usedIds.insert(id(it))
                introducedChunks.formUnion(chunkIds(it))
                let t = tier(it)
                let reason = isUnseen(it) ? "New · Tier \(t)" : "Reinforce · Tier \(t)"
                selectedProd.append(selectVariant(it, cards, reason: reason))
            }
        }

        let activeMaxTier = selectedProd.map { tier($0) }.max() ?? 1
        let compRanked = stableSorted(compPool.map { it -> ([Int], [String: Any]) in
            (
                [
                    nodeKeys(it).contains(where: isDue) ? 0 : 1,
                    tier(it) <= activeMaxTier ? 0 : 1,
                    isUnseen(it) ? 0 : 1,
                    tier(it),
                ],
                it
            )
        }, by: { lexLess($0.0, $1.0) }).map { $0.1 }
        let targetComp = min(compRanked.count, max(2, selectedProd.count / 3))
        for it in compRanked.prefix(targetComp) {
            let dueC = nodeKeys(it).contains(where: isDue)
            selectedComp.append(selectVariant(it, cards, reason: dueC ? "FSRS listening review" : "Fast listening win"))
        }

        var interleaved: [[String: Any]] = []
        var cIdx = 0
        for (pIdx, p) in selectedProd.enumerated() {
            interleaved.append(p)
            if (pIdx + 1) % 3 == 0 && cIdx < selectedComp.count {
                interleaved.append(selectedComp[cIdx])
                cIdx += 1
            }
        }
        while cIdx < selectedComp.count && interleaved.count < maxItems {
            interleaved.append(selectedComp[cIdx])
            cIdx += 1
        }
        return common(Py.head(interleaved, maxItems))
    }

    /// Python's list.sort(key=...) is stable; Swift's sort is not guaranteed to be.
    static func stableSorted<T>(_ xs: [T], by less: (T, T) -> Bool) -> [T] {
        xs.enumerated().sorted { a, b in
            if less(a.element, b.element) { return true }
            if less(b.element, a.element) { return false }
            return a.offset < b.offset
        }.map { $0.element }
    }

    /// Rotate the slot variant of a templated prod item by total reps so reviews stay fresh.
    static func selectVariant(_ item: [String: Any], _ cards: SRSCards, reason: String) -> [String: Any] {
        var out = item
        out["schedule_reason"] = reason
        let variants = Py.array(item["slot_variants"]).compactMap { $0 as? [String: Any] }
        if !variants.isEmpty && kind(item) == "prod" {
            let totalReps = chunkIds(item).reduce(0) { $0 + reps(cards, $1, "p") }
            let chosen = variants[totalReps % variants.count]
            out["active_variant_id"] = chosen["variant_id"] ?? NSNull()
            out["prompt_en"] = chosen["prompt_en"] ?? NSNull()
            out["target_es"] = chosen["target_es"] ?? NSNull()
            out["slot_values"] = chosen["slot_values"] ?? [String: Any]()
            let baseSteer = (item["asr_steering"] as? [String: Any]) ?? [:]
            out["asr_steering"] = variantSteering(chosen, baseSteer)
        }
        return out
    }

    /// `v.get("expected_es") or base.get("expected") or [v["target_es"]]` etc.
    static func variantSteering(_ v: [String: Any], _ baseSteer: [String: Any]) -> [String: Any] {
        func orList(_ xs: Any?...) -> Any? {
            for x in xs where Py.truthy(x) { return x }
            return nil
        }
        return [
            "expected": orList(v["expected_es"], baseSteer["expected"]) ?? [v["target_es"] ?? NSNull()],
            "boost_phrases": orList(baseSteer["boost_phrases"]) ?? [Any](),
            "confusables": orList(v["confusables"], baseSteer["confusables"]) ?? [Any](),
        ]
    }

    static func countDueNodes(_ sceneItems: [[String: Any]], _ cards: SRSCards, _ now: Double) -> Int {
        var keys = Set<SRSCardKey>()
        for it in sceneItems {
            let tr = trace(it)
            for cid in chunkIds(it) { keys.insert(SRSCardKey(cid, tr)) }
        }
        return keys.filter { k in cards[k].map { $0.reps > 0 && now >= $0.due } ?? false }.count
    }

    static func checkMiniGoalReady(_ sceneItems: [[String: Any]], _ cards: SRSCards) -> Bool {
        var t1 = Set<String>()
        for it in sceneItems where kind(it) == "prod" && tierOrNil(it) == 1 { t1.formUnion(chunkIds(it)) }
        if t1.isEmpty { return true }
        let known = t1.filter { reps(cards, $0, "p") > 0 }.count
        return Double(known) / Double(t1.count) >= 0.70
    }

    static func checkRoleplayReady(_ sceneItems: [[String: Any]], _ cards: SRSCards) -> Bool {
        var core = Set<String>()
        for it in sceneItems where kind(it) == "prod" && tier(it) <= 2 { core.formUnion(chunkIds(it)) }
        if core.isEmpty { return true }
        let known = core.filter { reps(cards, $0, "p") > 0 }.count
        return Double(known) / Double(core.count) >= 0.65
    }
}
