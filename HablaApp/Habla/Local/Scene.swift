import Foundation

// Port of the content side of app/server.py: text & fuzzy helpers, `Scene` (here `LessonScene`, so it
// does not shadow SwiftUI.Scene), `load_scenes` with the cross-scene shared chunks, and the walk that
// teaches the ASR language lock every word of the lessons.

enum LessonText {
    static let fillers: Set<String> = ["um", "uh", "eh", "em", "mmm", "mm", "hmm"]
    static let numberWords: [String: Int] = [
        "dos": 2, "tres": 3, "cuatro": 4, "cinco": 5, "seis": 6, "siete": 7, "ocho": 8,
        "nueve": 9, "diez": 10, "once": 11, "doce": 12,
        "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8,
    ]

    /// Lowercase, strip accents, punctuation and fillers.
    static func norm(_ text: String?) -> String {
        let decomposed = (text ?? "").lowercased().decomposedStringWithCanonicalMapping
        var words: [String] = []
        var cur = String.UnicodeScalarView()
        func flush() {
            if !cur.isEmpty {
                let w = String(cur)
                if !fillers.contains(w) { words.append(w) }
                cur = String.UnicodeScalarView()
            }
        }
        for u in decomposed.unicodeScalars {
            if u.properties.generalCategory == .nonspacingMark { continue }
            if ("a"..."z").contains(u) || ("0"..."9").contains(u) {
                cur.append(u)
            } else {
                flush()
            }
        }
        flush()
        return words.joined(separator: " ")
    }

    /// Quantities 2..99 as a sorted list ("un/una" is skipped: it is also the article).
    static func numbersIn(_ normalized: String) -> [Int] {
        var found: [Int] = []
        for w in normalized.split(separator: " ").map(String.init) {
            if let n = numberWords[w] {
                found.append(n)
            } else if Py.isDigits(w) {
                let digits = w.drop(while: { $0 == "0" })
                if digits.count <= 2, let v = Int(digits.isEmpty ? "0" : String(digits)), (2...99).contains(v) { found.append(v) }
            }
        }
        return found.sorted()
    }

    /// Edit distance between `a` and `b` is <= 1.
    static func levenshteinLE1(_ a: [UInt32], _ b: [UInt32]) -> Bool {
        if a == b { return true }
        let la = a.count, lb = b.count
        if abs(la - lb) > 1 { return false }
        if la == lb { return zip(a, b).filter { $0 != $1 }.count <= 1 }
        let (short, long) = la < lb ? (a, b) : (b, a)
        var i = 0, j = 0, diffs = 0
        while i < short.count && j < long.count {
            if short[i] == long[j] {
                i += 1
                j += 1
            } else {
                diffs += 1
                if diffs > 1 { return false }
                j += 1
            }
        }
        return true
    }

    /// Every word of `phraseNorm` appears consecutively in `textNorm` within edit distance 1 (words of length >= 4).
    static func fuzzyPhrasePresent(_ phraseNorm: String, _ textNorm: String) -> Bool {
        let pw = phraseNorm.split(separator: " ").map { Array(String($0).unicodeScalars.map(\.value)) }
        let tw = textNorm.split(separator: " ").map { Array(String($0).unicodeScalars.map(\.value)) }
        if pw.isEmpty || pw.count > tw.count { return false }
        for start in 0...(tw.count - pw.count) {
            var ok = true
            for (p, t) in zip(pw, tw[start..<(start + pw.count)]) {
                if p == t { continue }
                if p.count >= 4 && t.count >= 4 && levenshteinLE1(p, t) { continue }
                ok = false
                break
            }
            if ok { return true }
        }
        return false
    }

    /// re.split(r"\{(\w+)\}", text): literal parts at even indexes, slot names at odd ones.
    static func splitSlots(_ text: String) -> [String] {
        let ns = text as NSString
        var out: [String] = []
        var last = 0
        for m in slotRegex.matches(in: text, range: NSRange(location: 0, length: ns.length)) {
            out.append(ns.substring(with: NSRange(location: last, length: m.range.location - last)))
            out.append(ns.substring(with: m.range(at: 1)))
            last = m.range.location + m.range.length
        }
        out.append(ns.substring(from: last))
        return out
    }

    private static let slotRegex = try! NSRegularExpression(pattern: #"\{(\w+)\}"#)
}

/// One lesson of a scene's unit (`curriculum.lessons`): the chunks it teaches to say, the ones it
/// only teaches to follow, its comprehension conversations and its capstone.
struct Lesson {
    let id: String
    let number: Int
    let title: String
    let summary: String
    /// Speakable chunks the lesson teaches (each gets an intro card).
    let targetChunks: [String]
    /// Chunks the lesson only teaches to follow (never an intro card).
    let compChunks: [String]
    let itemIds: [String]
    let comprehensionIds: [String]
    let miniRoleplayIds: [String]
    /// {"type": "mini_roleplay"|"roleplay", "id"?, "mode"?, "mission_ids"?}
    let capstone: [String: Any]

    init(raw: [String: Any], index: Int, known: (String) -> Bool) {
        id = (raw["id"] as? String) ?? "lesson\(index + 1)"
        number = Py.int(raw["number"]) ?? (index + 1)
        title = (raw["title"] as? String) ?? ""
        summary = (raw["summary"] as? String) ?? ""
        targetChunks = Py.strings(raw["target_chunks"]).filter(known)
        compChunks = Py.strings(raw["comp_chunks"]).filter(known)
        itemIds = Py.strings(raw["item_ids"])
        comprehensionIds = Py.strings(raw["comprehension_ids"])
        miniRoleplayIds = Py.strings(raw["mini_roleplay_ids"])
        capstone = Py.dict(raw["capstone"]) ?? [:]
    }

    var capstoneType: String { (capstone["type"] as? String) ?? (miniRoleplayIds.isEmpty ? "roleplay" : "mini_roleplay") }
    /// The scripted roleplay that completes the lesson (mini-roleplay capstones only).
    var capstoneId: String? { capstoneType == "mini_roleplay" ? ((capstone["id"] as? String) ?? miniRoleplayIds.first) : nil }
    /// The lesson's mini-roleplays, capstone first, each once.
    var railOrder: [String] {
        var out: [String] = []
        for id in [capstoneId].compactMap({ $0 }) + miniRoleplayIds where !out.contains(id) { out.append(id) }
        return out
    }
    var allChunks: [String] { targetChunks + compChunks }

    /// The compact form the app shows on the lesson roadmap.
    var capstoneSummary: [String: Any] {
        var out: [String: Any] = ["type": capstoneType]
        if let id = capstoneId { out["id"] = id }
        if let mode = capstone["mode"] { out["mode"] = mode }
        if let ids = capstone["mission_ids"] { out["mission_ids"] = ids }
        return out
    }
}

final class LessonScene: @unchecked Sendable {
    static let miniGoalInteractions = 2

    let key: String
    let icon: String
    let raw: [String: Any]
    let brief: [String: Any]
    let chunks: [String: [String: Any]]
    let meaning: [String: [String: Any]]
    let slots: [String: [String: Any]]
    let annotated: [String: [String: Any]]
    let prodChunks: [[String: Any]]
    private(set) var patterns: [String: NSRegularExpression] = [:]
    private(set) var fixedNorms: [String: String] = [:]
    let interactions: [[String: Any]]
    private(set) var beats: [String: [String: Any]] = [:]
    private(set) var beatOrder: [String] = []
    private(set) var beatIx: [String: Int] = [:]
    private(set) var utts: [String: [[String: Any]]] = [:]
    private(set) var uttsOrder: [String] = []
    let beatAsrSteering: [String: Any]
    let sceneAsrSteering: [String: Any]
    let homophonePairs: [[String]]
    let sceneBoostPhrases: [String]
    private(set) var tiers: [[String: Any]] = []
    private(set) var curriculumItems: [[String: Any]] = []
    private(set) var items: [String: [String: Any]] = [:]
    private(set) var replyCues: [String: [String: Any]] = [:]

    // Pacing (see Pacing.swift)
    /// The content has been re-cut: chunks carry a complexity, and slot fillers are chunks.
    private(set) var recut = false
    private(set) var metas: [String: ChunkMeta] = [:]
    /// Generated drills of one chunk (or one frame with a filler), and lines from the conversation
    /// to practise listening on. Both can be graded like lesson items but are not part of the lesson.
    private(set) var drillItems: [[String: Any]] = []
    private(set) var listenPool: [[String: Any]] = []
    /// Everything that can be practised: lesson items first (in authored order), then the generated ones.
    private(set) var recipes: [Recipe] = []
    private(set) var recipesByChunk: [String: [Int]] = [:]
    /// Every chunk some recipe uses, in the order the lesson meets them.
    private(set) var recipeChunks: [String] = []
    /// Filler chunks per slot, in the slot's own order.
    private(set) var fillers: [String: [String]] = [:]
    private(set) var slotFirst: [String: (es: String, en: String)] = [:]
    /// The chunks of each line a beat can be said with (the character's lines, or the learner's options).
    private(set) var beatLines: [String: [[String]]] = [:]
    /// The learner beats that actually settle what a character's beat is asking for (see `settlingAnswers`).
    private(set) var settling: [String: [String]] = [:]

    // The unit (all optional: a scene without `curriculum.lessons` keeps the free-form feed)
    private(set) var lessons: [Lesson] = []
    /// Scripted 2–4 turn roleplays, by id (and in content order).
    private(set) var miniRoleplays: [String: [String: Any]] = [:]
    private(set) var miniRoleplayOrder: [String] = []
    /// Short listening conversations with English questions, by id.
    private(set) var comprehension: [String: [String: Any]] = [:]
    private(set) var comprehensionOrder: [String] = []
    /// Open-roleplay mission cards, in content order.
    private(set) var missions: [[String: Any]] = []
    /// Items made from mini-roleplay turns and comprehension questions: graded like any item, but
    /// never drilled and unknown to a cloud service that predates them.
    private(set) var syntheticItemIds: Set<String> = []

    // The TAP question slate (`curriculum.tap_items`, CONTRACT §2.1) and the Rung 3 micro-exchanges
    // (`curriculum.micro_exchanges`, §2.2). TAP items are planned by Pacing next to the recipes, never
    // as recipes: they are graded like any item (each pivot beat on its own) but are not drills.
    /// Every TAP item (pivot beat 2 stays nested in its parent's `step2`), in content order.
    private(set) var tapItems: [[String: Any]] = []
    private(set) var tapItemsById: [String: [String: Any]] = [:]
    /// TAP item ids per lesson id, in content order.
    private(set) var tapItemsByLesson: [String: [String]] = [:]
    /// TAP item ids per chunk the item uses: what the learner says (both pivot beats), what a hear
    /// check tests, and what a coupled item's character says.
    private(set) var tapItemsByChunk: [String: [String]] = [:]
    private(set) var microExchanges: [String: [String: Any]] = [:]
    private(set) var microExchangeOrder: [String] = []
    /// Scripted 2–4 turn exchanges for everyday practice (`curriculum.exchanges`, the shape of a
    /// mini-roleplay): the lesson's own capstones stay in `miniRoleplays`.
    private(set) var exchanges: [String: [String: Any]] = [:]
    private(set) var exchangeOrder: [String] = []
    /// Full lines to say (`curriculum.lines`): several phrases in one answer.
    private(set) var lineItems: [[String: Any]] = []

    init(key: String, raw: [String: Any], icon: String) {
        self.key = key
        self.icon = icon
        self.raw = raw
        let meta = Py.dict(raw["meta"]) ?? [:]
        brief = Py.dict(meta["scenario_brief"]) ?? [:]
        let ab = Py.dict(raw["abstraction"]) ?? [:]
        let formChunks = Py.array(ab["form_chunks"]).compactMap { $0 as? [String: Any] }
        func byKey(_ list: Any?, _ k: String) -> [String: [String: Any]] {
            var out: [String: [String: Any]] = [:]
            for x in Py.array(list) { if let d = x as? [String: Any], let id = d[k] as? String { out[id] = d } }
            return out
        }
        chunks = byKey(ab["form_chunks"], "chunk_id")
        meaning = byKey(ab["meaning_codes"], "code")
        slots = byKey(ab["atomic_slots"], "slot_id")
        annotated = byKey(ab["annotated_utterances"], "utt_id")
        prodChunks = formChunks.filter { ($0["track"] as? String) == "prod_and_comp" }

        let skeleton = Py.dict(raw["skeleton"]) ?? [:]
        interactions = Py.array(skeleton["interactions"]).compactMap { $0 as? [String: Any] }
        beatAsrSteering = Py.dict(raw["beat_asr_steering"]) ?? [:]
        sceneAsrSteering = Py.dict(raw["scene_asr_steering"]) ?? [:]
        homophonePairs = Py.array(sceneAsrSteering["homophone_pairs"]).compactMap { p -> [String]? in
            let a = Py.array(p)
            guard a.count == 2, let x = a[0] as? String, let y = a[1] as? String else { return nil }
            return [x, y]
        }
        sceneBoostPhrases = Py.strings(sceneAsrSteering["boost_phrases"])

        for c in prodChunks {
            guard let cid = c["chunk_id"] as? String else { continue }
            patterns[cid] = pattern(c)
            if let fn = fixedNorm(c) { fixedNorms[cid] = fn }
        }
        for (i, ix) in interactions.enumerated() {
            for b in Py.array(ix["beats"]).compactMap({ $0 as? [String: Any] }) {
                guard let bid = b["beat_id"] as? String else { continue }
                if beats[bid] == nil { beatOrder.append(bid) }
                beats[bid] = b
                beatIx[bid] = i
            }
        }
        let utterances = Py.dict(raw["utterances"]) ?? [:]
        for bu in Py.array(utterances["beat_utterances"]).compactMap({ $0 as? [String: Any] }) {
            guard let bid = bu["beat_id"] as? String else { continue }
            if utts[bid] == nil { uttsOrder.append(bid) }
            utts[bid] = Py.array(bu["utterances"]).compactMap { $0 as? [String: Any] }
        }

        if let curr = Py.dict(raw["curriculum"]), Py.truthy(curr["items"]) {
            tiers = Py.array(curr["tiers"]).compactMap { $0 as? [String: Any] }
            curriculumItems = Py.array(curr["items"]).compactMap { $0 as? [String: Any] }
        } else {
            (tiers, curriculumItems) = synthesizeCurriculum(Py.array(ab["buildup_sequences"]).compactMap { $0 as? [String: Any] })
        }
        for it in curriculumItems { items[SRS.id(it)] = it }
        replyCues = buildReplyCues()
        buildPacing(curriculum: Py.dict(raw["curriculum"]) ?? [:])
        buildSettling(skeleton: skeleton)
        buildUnit(curriculum: Py.dict(raw["curriculum"]) ?? [:])
    }

    // MARK: the unit (lessons, mini-roleplays, comprehension conversations, missions)

    private func buildUnit(curriculum: [String: Any]) {
        lessons = Py.array(curriculum["lessons"]).compactMap { $0 as? [String: Any] }.enumerated()
            .map { Lesson(raw: $0.element, index: $0.offset, known: { [chunks] in chunks[$0] != nil }) }
            .sorted { $0.number < $1.number }
        missions = Py.array(curriculum["missions"]).compactMap { $0 as? [String: Any] }.filter { $0["id"] is String }

        let capstones = Py.array(curriculum["mini_roleplays"]).compactMap({ $0 as? [String: Any] })
        let practice = Py.array(curriculum["exchanges"]).compactMap({ $0 as? [String: Any] })
        for (ri, rail) in (capstones + practice).enumerated() {
            guard let rid = rail["id"] as? String else { continue }
            if ri < capstones.count {
                if miniRoleplays[rid] == nil { miniRoleplayOrder.append(rid) }
                miniRoleplays[rid] = rail
            } else {
                if exchanges[rid] == nil { exchangeOrder.append(rid) }
                exchanges[rid] = rail
            }
            for turn in Py.array(rail["turns"]).compactMap({ $0 as? [String: Any] }) {
                guard let tid = turn["id"] as? String, items[tid] == nil else { continue }
                let cids = Py.strings(turn["chunk_ids"])
                let target = (turn["target_es"] as? String) ?? ""
                let accepted = Py.strings(turn["accepted_es"])
                items[tid] = [
                    "id": tid,
                    "tier": 0,
                    "complexity": min(3, max(1, cids.count)),
                    "kind": "prod",
                    "group": (ri < capstones.count ? "Mini-roleplay: " : "Exchange: ") + ((rail["title"] as? String) ?? ""),
                    // What the character says before this turn: answering it shows it was followed
                    "heard_chunks": Py.strings(turn["npc_chunks"]),
                    "prompt_en": turn["prompt_en"] ?? NSNull(),
                    "target_es": target,
                    "chunk_ids": cids,
                    "meaning_codes": Py.strings(turn["meaning_codes"]),
                    "prerequisites": [Any](),
                    "slot_variants": [Any](),
                    "asr_steering": ["expected": accepted.isEmpty ? [target] : accepted, "boost_phrases": [Any](), "confusables": [Any]()],
                ]
                syntheticItemIds.insert(tid)
            }
        }

        for conv in Py.array(curriculum["comprehension_conversations"]).compactMap({ $0 as? [String: Any] }) {
            guard let cid = conv["id"] as? String else { continue }
            if comprehension[cid] == nil { comprehensionOrder.append(cid) }
            comprehension[cid] = conv
            let lines = Py.array(conv["lines"]).compactMap { $0 as? [String: Any] }
            let dialogueEs = lines.map { "\(($0["speaker"] as? String) ?? ""): \(($0["text_es"] as? String) ?? "")" }.joined(separator: "\n")
            let dialogueEn = lines.map { "\(($0["speaker"] as? String) ?? ""): \(($0["english_gloss"] as? String) ?? "")" }.joined(separator: "\n")
            for q in Py.array(conv["questions"]).compactMap({ $0 as? [String: Any] }) {
                guard let qid = q["id"] as? String, items[qid] == nil else { continue }
                let answer = (q["answer_en"] as? String) ?? ""
                let accepted = Py.strings(q["accepted_en"])
                items[qid] = [
                    "id": qid,
                    "tier": 0,
                    "complexity": 2,
                    "kind": "comp_q",
                    "group": "Comprehension: " + ((conv["title"] as? String) ?? ""),
                    "question_en": q["prompt_en"] ?? NSNull(),
                    "dialogue_es": dialogueEs,
                    "dialogue_en": dialogueEn,
                    "english_gloss": answer,
                    "chunk_ids": Py.strings(q["chunk_ids"]),
                    "meaning_codes": Py.strings(q["meaning_codes"]),
                    "prerequisites": [Any](),
                    "asr_steering": ["expected": accepted.isEmpty ? [answer] : accepted, "boost_phrases": [Any](), "confusables": [Any]()],
                ]
                syntheticItemIds.insert(qid)
            }
        }

        buildTap(curriculum: curriculum)
    }

    /// The TAP slate and micro-exchanges. Every item (and every pivot's `step2`) is registered in
    /// `items` and `syntheticItemIds`, so `/api/grade` grades each beat on its own and a cloud that
    /// predates them falls back to `LocalAPI.localGrade`.
    private func buildTap(curriculum: [String: Any]) {
        func register(_ raw: [String: Any]) -> [String: Any]? {
            guard let id = raw["id"] as? String, !id.isEmpty else { return nil }
            var it = raw
            if it["kind"] == nil { it["kind"] = (it["tap_type"] as? String) == "hear_check" ? "comp_q" : "prod" }
            if it["tier"] == nil { it["tier"] = 0 }
            if it["prerequisites"] == nil { it["prerequisites"] = [Any]() }
            if SRS.kind(it) == "comp_q" {
                // A hear check is graded like a comprehension question about its own clip
                if it["dialogue_es"] == nil { it["dialogue_es"] = it["text_es"] ?? NSNull() }
            } else if it["slot_variants"] == nil {
                it["slot_variants"] = [Any]()
            }
            // The authored answers are what the recogniser listens for
            var steer = Py.dict(it["asr_steering"]) ?? [:]
            var expected = Py.strings(steer["expected"])
            let answers = SRS.kind(it) == "comp_q"
                ? [it["english_gloss"] as? String].compactMap { $0 } + Py.strings(it["accepted_en"])
                : [it["target_es"] as? String].compactMap { $0 } + Py.strings(it["accepted_es"])
            for a in answers where !a.isEmpty && !expected.contains(a) { expected.append(a) }
            steer["expected"] = expected
            if steer["boost_phrases"] == nil { steer["boost_phrases"] = [Any]() }
            if steer["confusables"] == nil { steer["confusables"] = [Any]() }
            it["asr_steering"] = steer
            if items[id] == nil || syntheticItemIds.contains(id) {
                items[id] = it
                syntheticItemIds.insert(id)
            }
            return it
        }
        for raw in Py.array(curriculum["tap_items"]).compactMap({ $0 as? [String: Any] }) {
            guard var it = register(raw), let id = it["id"] as? String, tapItemsById[id] == nil else { continue }
            if let s2raw = Py.dict(it["step2"]), let s2 = register(s2raw) {
                it["step2"] = s2
                items[id] = it
            }
            // A clip's further questions are items of their own, like a pivot's second beat
            let more = Py.array(it["followups"]).compactMap { $0 as? [String: Any] }.compactMap(register)
            if !more.isEmpty {
                it["followups"] = more
                items[id] = it
            }
            tapItems.append(it)
            tapItemsById[id] = it
            if let lid = it["lesson_id"] as? String { tapItemsByLesson[lid, default: []].append(id) }
            var used: [String] = []
            for cid in LessonScene.tapProdChunks(it) + LessonScene.tapHeardChunks(it) where chunks[cid] != nil && !used.contains(cid) {
                used.append(cid)
                tapItemsByChunk[cid, default: []].append(id)
            }
        }
        for mx in Py.array(curriculum["micro_exchanges"]).compactMap({ $0 as? [String: Any] }) {
            guard let id = mx["id"] as? String, !id.isEmpty else { continue }
            if microExchanges[id] == nil { microExchangeOrder.append(id) }
            microExchanges[id] = mx
        }
    }

    /// What the learner is asked to say in a TAP item: its chunks (and its pivot's second beat's).
    /// Empty for a hear check, which is answered in English.
    static func tapProdChunks(_ it: [String: Any]) -> [String] {
        guard SRS.kind(it) == "prod" else { return [] }
        var out = SRS.chunkIds(it)
        for cid in SRS.chunkIds(Py.dict(it["step2"]) ?? [:]) where !out.contains(cid) { out.append(cid) }
        return out
    }

    /// What the learner must understand in a TAP item: a hear check's chunks, or what the character
    /// says in a coupled item (its `cue_chunks`, plus the distractor of a fact check's mismatch).
    static func tapHeardChunks(_ it: [String: Any]) -> [String] {
        if SRS.kind(it) == "comp_q" {
            // A clip: what each of its questions asks about
            var out = SRS.chunkIds(it)
            for q in Py.array(it["followups"]).compactMap({ $0 as? [String: Any] }) {
                for cid in SRS.chunkIds(q) where !out.contains(cid) { out.append(cid) }
            }
            return out
        }
        var out = Py.strings(it["cue_chunks"])
        if let first = Py.strings(Py.dict(it["stimulus_check"])?["mismatch_chunks"] ?? it["mismatch_chunks"]).first, !out.contains(first) {
            out.append(first)
        }
        return out
    }

    /// Every phrase in the line a hear check plays (not only the ones it asks about): all of them
    /// must have been introduced before the clip is used.
    static func tapCarrierChunks(_ it: [String: Any]) -> [String] {
        let carrier = Py.strings(it["carrier_chunks"])
        return carrier.isEmpty ? tapHeardChunks(it) : carrier
    }

    /// Every phrase the character says in a scripted exchange, closing line included.
    static func railHeardChunks(_ rail: [String: Any]) -> [String] {
        var out: [String] = []
        for turn in Py.array(rail["turns"]).compactMap({ $0 as? [String: Any] }) {
            for cid in Py.strings(turn["npc_chunks"]) where !out.contains(cid) { out.append(cid) }
        }
        for cid in Py.strings(rail["closing_chunks"]) where !out.contains(cid) { out.append(cid) }
        return out
    }

    /// A coupled (Rung 2) item: the learner answers something the character said.
    static func isCoupled(_ it: [String: Any]) -> Bool { Py.truthy(it["coupled"]) || it["stimulus_check"] != nil }

    /// The chunks a coupled item credits or penalises on "c": the mismatch pair first (a fact check
    /// turns on it), then the character's line.
    static func compChunks(_ it: [String: Any]) -> [String] {
        var out = Py.strings(Py.dict(it["stimulus_check"])?["mismatch_chunks"] ?? it["mismatch_chunks"])
        for cid in Py.strings(it["cue_chunks"]) where !out.contains(cid) { out.append(cid) }
        return out
    }

    func lesson(_ id: String?) -> Lesson? { id.flatMap { lid in lessons.first { $0.id == lid } } }

    func mission(_ id: String?) -> [String: Any]? { id.flatMap { mid in missions.first { ($0["id"] as? String) == mid } } }

    func microExchange(_ id: String?) -> [String: Any]? { id.flatMap { microExchanges[$0] } }

    /// The missions a roleplay capstone rotates through: its own list, else the lesson's, else all.
    func missionPool(for lesson: Lesson?) -> [[String: Any]] {
        if let lesson {
            let own = Py.strings(lesson.capstone["mission_ids"]).compactMap { mission($0) }
            if !own.isEmpty { return own }
            let tagged = missions.filter { ($0["lesson_id"] as? String) == lesson.id }
            if !tagged.isEmpty { return tagged }
        }
        return missions
    }

    /// The lesson (if any) whose capstone a scripted roleplay or a mission is.
    func lessonCompleted(byRail railId: String) -> Lesson? {
        lessons.first { $0.railOrder.contains(railId) }
    }

    func lessonCompleted(byMission missionId: String) -> Lesson? {
        lessons.first { $0.capstoneType == "roleplay" && missionPool(for: $0).contains { ($0["id"] as? String) == missionId } }
    }

    // MARK: which answers settle a question

    /// A slot value as text, so JSON booleans, "true" and true compare equal.
    private static func slotValue(_ v: Any?) -> String {
        if let b = Py.bool(v) { return b ? "true" : "false" }
        if let s = v as? String { return s.lowercased() }
        if let n = Py.number(v) { return "\(n)" }
        return ""
    }

    /// For each character beat, the learner answers that settle what it is waiting on: a slot its
    /// preconditions need still unset that the answer sets ("nothing else" closes the order, adding a
    /// pastry only loops back to "anything else?"). All answers when none or all of them do.
    private func buildSettling(skeleton: [String: Any]) {
        var initial: [String: String] = [:]
        for s in Py.array(skeleton["blackboard_slots"]).compactMap({ $0 as? [String: Any] }) {
            guard let name = s["name"] as? String else { continue }
            initial[name] = LessonScene.slotValue(s["initial"])
        }
        func effects(_ bid: String) -> [String: Any] { Py.dict(beats[bid]?["state_effects"]) ?? [:] }
        for bid in beatOrder {
            guard let b = beats[bid], (b["speaker"] as? String) == "npc" else { continue }
            let answers = Py.strings(b["next_beat_candidates"]).filter { (beats[$0]?["speaker"] as? String) == "learner" && !isSide($0) }
            let pre = Py.dict(b["preconditions"]) ?? [:]
            let asked = pre.keys.filter { k in
                LessonScene.slotValue(pre[k]) == initial[k] && answers.contains { a in
                    effects(a)[k].map { LessonScene.slotValue($0) != initial[k] } ?? false
                }
            }
            let setters = answers.filter { a in asked.contains { k in effects(a)[k].map { LessonScene.slotValue($0) != initial[k] } ?? false } }
            settling[bid] = !setters.isEmpty && setters.count < answers.count ? setters : answers
        }
    }

    /// The learner beats that move a character's beat on (see `buildSettling`).
    func settlingAnswers(_ npcBeat: String) -> [String] {
        settling[npcBeat] ?? Py.strings(beats[npcBeat]?["next_beat_candidates"]).filter { (beats[$0]?["speaker"] as? String) == "learner" }
    }

    private func buildPacing(curriculum: [String: Any]) {
        for (cid, c) in chunks { metas[cid] = ChunkMeta(id: cid, raw: c) }
        recut = chunks.values.contains { $0["complexity"] != nil }
        drillItems = Py.array(curriculum["chunk_drills"]).compactMap { $0 as? [String: Any] }
        listenPool = Py.array(curriculum["listen_pool"]).compactMap { $0 as? [String: Any] }
        lineItems = Py.array(curriculum["lines"]).compactMap { $0 as? [String: Any] }
        for it in drillItems + listenPool + lineItems where items[SRS.id(it)] == nil { items[SRS.id(it)] = it }
        // A line that answers a question of the character's can be practised as a reply
        for it in lineItems {
            if let cue = Py.dict(it["cue"]), replyCues[SRS.id(it)] == nil { replyCues[SRS.id(it)] = cue }
            // (a cloud that predates lines grades them on the device)
            syntheticItemIds.insert(SRS.id(it))
        }

        for (sid, slot) in slots {
            let values = Py.array(slot["values"]).compactMap { Py.dict($0) }
            if let v = values.first { slotFirst[sid] = ((v["es"] as? String) ?? "", (v["en"] as? String) ?? "") }
            let byText = Dictionary(metas.values.filter { $0.fills.contains(sid) }.map { (LessonText.norm($0.text), $0.id) }, uniquingKeysWith: { a, _ in a })
            var ordered = values.compactMap { byText[LessonText.norm($0["es"] as? String)] }
            ordered += metas.values.filter { $0.fills.contains(sid) && !ordered.contains($0.id) }.map(\.id).sorted()
            fillers[sid] = ordered
        }

        func add(_ it: [String: Any], _ source: Int) {
            let speak = SRS.kind(it) == "prod"
            func push(_ variant: [String: Any]?) {
                let ids = Py.strings((variant?["chunk_ids"]) ?? it["chunk_ids"]).filter { chunks[$0] != nil }
                var unique: [String] = []
                for cid in ids where !unique.contains(cid) { unique.append(cid) }
                if unique.isEmpty { return }
                let text = ((speak ? (variant?["target_es"] ?? it["target_es"]) : it["text_es"]) as? String) ?? ""
                let r = Recipe(index: recipes.count, itemId: SRS.id(it), variantId: variant?["variant_id"] as? String,
                               speak: speak, chunks: unique, text: text, source: source)
                recipes.append(r)
                for cid in unique { recipesByChunk[cid, default: []].append(r.index) }
            }
            let variants = speak ? Py.array(it["slot_variants"]).compactMap { $0 as? [String: Any] } : []
            if variants.isEmpty {
                push(nil)
            } else {
                // The item's own line is normally its first variant
                let base = LessonText.norm(it["target_es"] as? String)
                if !variants.contains(where: { LessonText.norm($0["target_es"] as? String) == base }) { push(nil) }
                for v in variants { push(v) }
            }
        }
        for it in curriculumItems { add(it, 0) }
        for it in drillItems { add(it, 1) }
        for it in lineItems { add(it, 1) }
        for it in listenPool { add(it, 2) }
        var seen = Set<String>()
        for r in recipes { for cid in r.chunks where seen.insert(cid).inserted { recipeChunks.append(cid) } }

        // What each beat can be said with, for judging whether a conversation fits the learner.
        // Lines whose words are not all accounted for by their chunks would look cheaper than they
        // are, so a beat is judged on its fully covered lines when it has any.
        let glue = Set(Py.strings(Py.dict(Py.dict(raw["meta"])?["recut"])?["glue_words"]).map { LessonText.norm($0) })
        func coverage(_ text: String?, _ ids: [String]) -> Double {
            let words = LessonText.norm(text).split(separator: " ").map(String.init).filter { !glue.contains($0) }
            if words.isEmpty { return 1 }
            var have = Set<String>()
            for cid in ids {
                let fixed = LessonText.splitSlots(metas[cid]?.text ?? "").enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined(separator: " ")
                have.formUnion(LessonText.norm(fixed).split(separator: " ").map(String.init))
            }
            return Double(words.filter { have.contains($0) }.count) / Double(words.count)
        }
        for bid in beatOrder {
            var lines: [([String], Double)] = []
            let learner = (beats[bid]?["speaker"] as? String) == "learner"
            for u in utts[bid] ?? [] {
                var ids = Py.strings(annotated[(u["utt_id"] as? String) ?? ""]?["chunk_ids"]).filter { chunks[$0] != nil }
                if learner { ids = ids.filter { metas[$0]?.speakable == true } }
                if ids.isEmpty && learner { ids = maximalChunks(u["text_es"] as? String) }
                lines.append((ids, coverage(u["text_es"] as? String, ids)))
            }
            if learner {
                for line in Py.strings(Py.dict(beatAsrSteering[bid])?["expected_es"]) {
                    let ids = maximalChunks(line)
                    lines.append((ids, coverage(line, ids)))
                }
            }
            lines = lines.filter { !$0.0.isEmpty }
            let best = lines.map(\.1).max() ?? 0
            beatLines[bid] = lines.filter { $0.1 >= min(best, 0.999) }.map(\.0)
        }
    }

    /// The speakable chunks in a line, without the ones that are only part of a longer match.
    func maximalChunks(_ line: String?) -> [String] {
        let hits = matchChunks(line, allowFuzzy: false)
        func fixed(_ cid: String) -> String {
            LessonText.norm(LessonText.splitSlots((chunks[cid]?["text_es"] as? String) ?? "").enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined(separator: " "))
        }
        return hits.filter { a in
            let fa = fixed(a)
            if metas[a]?.kind == "frame" { return true }
            return !hits.contains { b in
                b != a && metas[b]?.kind != "frame" && fixed(b).count > fa.count && (" " + fixed(b) + " ").contains(" " + fa + " ")
            }
        }
    }

    private func beat(_ id: String) -> [String: Any]? { beats[id] }

    private func buildReplyCues() -> [String: [String: Any]] {
        var uttBeat: [String: String] = [:]
        for bid in uttsOrder { for u in utts[bid] ?? [] { uttBeat[LessonText.norm(u["text_es"] as? String)] = bid } }
        var replies: [(String, [String])] = []
        for comp in curriculumItems where SRS.kind(comp) == "comp" {
            guard let b = beats[uttBeat[LessonText.norm(comp["text_es"] as? String)] ?? ""] else { continue }
            var accepted = Set<String>()
            for lb in Py.strings(b["next_beat_candidates"]) {
                if (beats[lb]?["speaker"] as? String) != "learner" { continue }
                accepted.formUnion(Py.strings(Py.dict(beatAsrSteering[lb])?["expected_es"]).map { LessonText.norm($0) })
                accepted.formUnion((utts[lb] ?? []).map { LessonText.norm($0["text_es"] as? String) })
            }
            let ids = curriculumItems.filter { SRS.kind($0) == "prod" && accepted.contains(LessonText.norm(($0["target_es"] as? String) ?? "")) }
                .map { SRS.id($0) }
            let cid = SRS.id(comp)
            if let i = replies.firstIndex(where: { $0.0 == cid }) { replies[i].1 = ids } else { replies.append((cid, ids)) }
        }
        var cues: [String: [String: Any]] = [:]
        for (compId, prodIds) in SRS.stableSorted(replies, by: { $0.1.count < $1.1.count }) {
            guard let comp = items[compId] else { continue }
            for pid in prodIds where cues[pid] == nil {
                cues[pid] = [
                    "item_id": compId,
                    "text_es": comp["text_es"] ?? NSNull(),
                    "english_gloss": comp["english_gloss"] ?? NSNull(),
                    "chunk_ids": comp["chunk_ids"] ?? [Any](),
                ]
            }
        }
        return cues
    }

    static func target(_ item: [String: Any]) -> String {
        ((SRS.kind(item) == "prod" ? item["target_es"] : item["english_gloss"]) as? String) ?? ""
    }

    /// Authored correct answers for an item (target first), in the answer language.
    func acceptedAnswers(_ item: [String: Any]) -> [String] {
        var out = [LessonScene.target(item)]
        for line in Py.strings(Py.dict(item["asr_steering"])?["expected"]) where !line.isEmpty && !out.contains(line) {
            out.append(line)
        }
        return out
    }

    func isSide(_ beatId: String) -> Bool { (beats[beatId]?["beat_type"] as? String) == "non_advancing_side_beat" }

    private func fixedNorm(_ chunk: [String: Any]) -> String? {
        let t = (chunk["text_es"] as? String) ?? ""
        if t.contains("{") { return nil }
        return LessonText.norm(t)
    }

    private func pattern(_ chunk: [String: Any]) -> NSRegularExpression {
        let parts = LessonText.splitSlots((chunk["text_es"] as? String) ?? "")
        let fixed = LessonText.norm(parts.enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined())
        var out: [String] = []
        for (i, part) in parts.enumerated() {
            if i % 2 == 0 {
                let n = LessonText.norm(part)
                if !n.isEmpty { out.append(NSRegularExpression.escapedPattern(for: n)) }
            } else {
                let values = Py.array(slots[part]?["values"]).compactMap { v -> String? in
                    let n = LessonText.norm(Py.dict(v)?["es"] as? String)
                    return n.isEmpty ? nil : NSRegularExpression.escapedPattern(for: n)
                }
                let generic = fixed.unicodeScalars.count >= 5 ? [#"\w+(?: \w+){0,3}?"#] : []
                let alts = values + generic
                out.append(alts.isEmpty ? #"\w+"# : "(?:" + alts.joined(separator: "|") + ")")
            }
        }
        return try! NSRegularExpression(pattern: #"(?<!\w)"# + out.joined(separator: " ") + #"(?!\w)"#)
    }

    /// F: chunks in a transcript: compiled regex, plus a gated 1-char Levenshtein fallback.
    func matchChunks(_ transcript: String?, onlyCodes: Set<String>? = nil, allowFuzzy: Bool = true) -> [String] {
        let text = LessonText.norm(transcript)
        let range = NSRange(location: 0, length: (text as NSString).length)
        var hits: [String] = []
        for c in prodChunks {
            if let only = onlyCodes, Set(Py.strings(c["meaning_codes"])).isDisjoint(with: only) { continue }
            guard let cid = c["chunk_id"] as? String else { continue }
            if let p = patterns[cid], p.firstMatch(in: text, range: range) != nil {
                hits.append(cid)
            } else if allowFuzzy, let fn = fixedNorms[cid], fn.unicodeScalars.count >= 4, LessonText.fuzzyPhrasePresent(fn, text) {
                hits.append(cid)
            }
        }
        return hits
    }

    func codesFor(_ chunkIds: [String]) -> [String] {
        var codes: [String] = []
        for cid in chunkIds {
            for m in Py.strings(chunks[cid]?["meaning_codes"]) where !codes.contains(m) { codes.append(m) }
        }
        return codes
    }

    func synthesizeCurriculum(_ sequences: [[String: Any]]) -> ([[String: Any]], [[String: Any]]) {
        let tiers: [[String: Any]] = [
            ["tier": 1, "id": "core_chunks", "title": "Core Building Blocks", "description": "Short high-frequency phrases.", "target_complexity": 1],
            ["tier": 2, "id": "overlapping_buildup", "title": "Details & Follow-Ups", "description": "Combining chunks cleanly.", "target_complexity": 2],
            ["tier": 3, "id": "slot_assembly", "title": "Full Sentences", "description": "Complete multi-chunk utterances.", "target_complexity": 3],
            ["tier": 4, "id": "repairs_and_complications", "title": "Complications & Side Questions", "description": "Handling surprises.", "target_complexity": 3],
        ]
        var items: [[String: Any]] = []
        for (idx, seq) in sequences.enumerated() {
            let steps = Py.array(seq["steps"]).compactMap { $0 as? [String: Any] }
            for (si, st) in steps.enumerated() {
                let last = si == steps.count - 1
                let tier = last ? 3 : (idx < 4 ? 1 : 2)
                let cids = Py.strings(st["chunk_ids"])
                let stepStr = st["step"].map { "\($0)" } ?? "None"
                items.append([
                    "id": "\(key):\((seq["sequence_id"] as? String) ?? ""):\(stepStr)",
                    "tier": tier,
                    "complexity": last ? 3 : (cids.count <= 1 ? 1 : 2),
                    "kind": "prod",
                    "group": seq["title"] ?? NSNull(),
                    "prompt_en": st["prompt_en"] ?? NSNull(),
                    "target_es": st["target_es"] ?? NSNull(),
                    "chunk_ids": cids,
                    "meaning_codes": codesFor(cids),
                    "prerequisites": [Any](),
                    "slot_variants": [Any](),
                    "asr_steering": ["expected": [st["target_es"] ?? NSNull()], "boost_phrases": [Any](), "confusables": [Any]()],
                ])
            }
        }
        for bid in beatOrder {
            guard let b = beats[bid], (b["speaker"] as? String) == "npc", !isSide(bid), let us = utts[bid], let u = us.first else { continue }
            let ann = annotated[(u["utt_id"] as? String) ?? ""] ?? [:]
            let ix = beatIx[bid] ?? 0
            items.append([
                "id": "\(key):comp:\((u["utt_id"] as? String) ?? "")",
                "tier": min(3, ix + 1),
                "complexity": 1,
                "kind": "comp",
                "group": "Listen: " + ((interactions[ix]["title"] as? String) ?? ""),
                "text_es": u["text_es"] ?? NSNull(),
                "english_gloss": u["english_gloss"] ?? NSNull(),
                "chunk_ids": ann["chunk_ids"] ?? [Any](),
                "meaning_codes": ann["meaning_codes"] ?? [Any](),
                "prerequisites": [Any](),
                "asr_steering": ["expected": [u["english_gloss"] ?? NSNull()], "boost_phrases": [Any](), "confusables": [Any]()],
            ])
        }
        return (tiers, items)
    }

    /// The item (or its slot variant `variantId`). Throws the Python KeyError for an unknown item.
    func getItemVariant(_ itemId: String, _ variantId: String? = nil) throws -> [String: Any] {
        guard let base = items[itemId] else { throw LocalAPIError.missing(itemId) }
        guard let variantId, !variantId.isEmpty, SRS.kind(base) == "prod" else { return base }
        for v in Py.array(base["slot_variants"]).compactMap({ $0 as? [String: Any] }) where (v["variant_id"] as? String) == variantId {
            var merged = base
            merged["active_variant_id"] = variantId
            merged["prompt_en"] = v["prompt_en"] ?? NSNull()
            merged["target_es"] = v["target_es"] ?? NSNull()
            merged["slot_values"] = v["slot_values"] ?? [String: Any]()
            merged["asr_steering"] = SRS.variantSteering(v, Py.dict(base["asr_steering"]) ?? [:])
            if let ids = v["chunk_ids"] as? [Any], !ids.isEmpty { merged["chunk_ids"] = ids }
            return merged
        }
        return base
    }

    /// {"expected","confusables","boost_phrases","homophone_pairs"} for a drill.
    func steeringForItem(_ itemId: String, _ variantId: String? = nil) throws -> [String: Any] {
        let it = try getItemVariant(itemId, variantId)
        let steer = Py.dict(it["asr_steering"]) ?? [:]
        var expected = Py.strings(steer["expected"])
        let prod = SRS.kind(it) == "prod"
        if prod, let t = it["target_es"] as? String, !t.isEmpty, !expected.contains(t) {
            expected.insert(t, at: 0)
        } else if ["comp", "comp_q"].contains(SRS.kind(it)), let g = it["english_gloss"] as? String, !g.isEmpty, !expected.contains(g) {
            expected.insert(g, at: 0)
        }
        var boost = Py.strings(steer["boost_phrases"])
        if prod {
            for p in sceneBoostPhrases.prefix(25) where !boost.contains(p) { boost.append(p) }
        }
        return [
            "expected": expected,
            "confusables": Py.strings(steer["confusables"]),
            "boost_phrases": boost,
            "homophone_pairs": prod ? homophonePairs : [[String]](),
        ]
    }

    func lessonPayload(_ allCards: SRSCards, _ sharedChunks: Set<String>, store: LocalStore, now: Double) -> [String: Any] {
        func reps(_ cid: String, _ tr: String) -> Int { allCards[SRSCardKey(cid, tr)]?.reps ?? 0 }
        var used = Set<String>()
        for it in curriculumItems { used.formUnion(SRS.chunkIds(it)) }
        for c in prodChunks { if let id = c["chunk_id"] as? String { used.insert(id) } }
        used.formUnion(recipeChunks)

        var chunksOut: [String: Any] = [:]
        var dueTotal = 0
        for cid in used {
            guard let c = chunks[cid] else { continue }
            let pm = SRS.cardMastery(allCards[SRSCardKey(cid, "p")], now: now, onsetThresholdMs: 2000)
            let cm = SRS.cardMastery(allCards[SRSCardKey(cid, "c")], now: now, onsetThresholdMs: 2500)
            chunksOut[cid] = [
                "text_es": c["text_es"] ?? NSNull(),
                "english": c["english"] ?? NSNull(),
                "meaning_codes": c["meaning_codes"] ?? NSNull(),
                "track": c["track"] ?? NSNull(),
                "explainer_note": c["explainer_note"] ?? NSNull(),
                "shared_cross_scene": sharedChunks.contains(cid),
                "fsrs_p": pm,
                "fsrs_c": cm,
            ]
            if (pm["due"] as? Bool) == true || (cm["due"] as? Bool) == true { dueTotal += 1 }
        }

        var meaningOut: [String: Any] = [:]
        for (code, m) in meaning {
            meaningOut[code] = [
                "description": m["description"] ?? NSNull(),
                "cross_scene": Py.truthy(m["cross_scene"]),
                "fsrs_p": SRS.cardMastery(allCards[SRSCardKey(code, "p")], now: now, onsetThresholdMs: 2500),
                "fsrs_c": SRS.cardMastery(allCards[SRSCardKey(code, "c")], now: now, onsetThresholdMs: 2500),
            ]
        }

        var tierProgress: [[String: Any]] = []
        for t in tiers {
            let tierNo = Py.int(t["tier"])
            let tItems = curriculumItems.filter { SRS.tierOrNil($0) == tierNo && tierNo != nil }
            var tChunks = Set<String>()
            for it in tItems where SRS.kind(it) == "prod" { tChunks.formUnion(SRS.chunkIds(it)) }
            var row = t
            row["item_count"] = tItems.count
            row["chunk_count"] = tChunks.count
            row["practised"] = tChunks.filter { reps($0, "p") > 0 }.count
            row["mastered"] = tChunks.filter { SRS.masteryScore(allCards[SRSCardKey($0, "p")], now: now) >= 70 }.count
            row["due"] = tChunks.filter { cid in allCards[SRSCardKey(cid, "p")].map { $0.reps > 0 && now >= $0.due } ?? false }.count
            tierProgress.append(row)
        }

        let mini = Array(interactions.prefix(LessonScene.miniGoalInteractions))
        let transferredKnown = sharedChunks.filter { chunks[$0] != nil && (reps($0, "p") > 0 || reps($0, "c") > 0) }.count
        var slotsOut: [String: Any] = [:]
        for (k, s) in slots {
            slotsOut[k] = Py.array(s["values"]).prefix(5).map { (Py.dict($0)?["es"]) ?? NSNull() }
        }

        return [
            "key": key,
            "icon": icon,
            "title": brief["title"] ?? NSNull(),
            "setting": brief["setting"] ?? NSNull(),
            "level": brief["learner_level"] ?? NSNull(),
            "dialect": brief["production_dialect"] ?? NSNull(),
            "goals": brief["learner_goals"] ?? NSNull(),
            "mini_goal": [
                "title": mini.map { ($0["title"] as? String) ?? "" }.joined(separator: " → "),
                "detail": mini.map { $0["summary"] ?? NSNull() },
            ],
            "tiers": tierProgress,
            "items": curriculumItems,
            "chunks": chunksOut,
            "meaning": meaningOut,
            "slots": slotsOut,
            "micro_drills": store.getMicroDrills(key),
            "due_total": dueTotal,
            "transferred_known": transferredKnown,
            "shared_chunk_count": sharedChunks.filter { chunks[$0] != nil }.count,
            "stage_completions": store.getStageCompletions(),
            "settings": store.getSettings(),
        ]
    }
}

/// The scenes the app ships (`load_scenes`), in order, with the chunks shared across scenes.
final class SceneLibrary: @unchecked Sendable {
    static let sceneDefs: [(key: String, file: String, icon: String)] = [
        ("cafe", "cafe.json", "☕"),
        ("restaurant", "restaurant.json", "🍽️"),
    ]

    let order: [String]
    let scenes: [String: LessonScene]
    let sharedChunks: Set<String>
    let errors: [String]

    init(contentDirectory: URL, lexicon: LangLex? = LangLex.shared) {
        var order: [String] = []
        var scenes: [String: LessonScene] = [:]
        var errors: [String] = []
        for def in SceneLibrary.sceneDefs {
            // The bundle may keep the files at its root or in a Content/ folder
            let candidates = [contentDirectory.appendingPathComponent(def.file),
                              contentDirectory.appendingPathComponent("Content").appendingPathComponent(def.file)]
            let url = candidates.first { FileManager.default.fileExists(atPath: $0.path) } ?? candidates[0]
            do {
                let data = try Data(contentsOf: url)
                guard let raw = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
                    errors.append("\(def.file): not a JSON object")
                    continue
                }
                scenes[def.key] = LessonScene(key: def.key, raw: raw, icon: def.icon)
                order.append(def.key)
            } catch {
                errors.append("\(def.file): \(error.localizedDescription)")
            }
        }
        var counts: [String: Int] = [:]
        for k in order { for cid in scenes[k]!.chunks.keys { counts[cid, default: 0] += 1 } }
        self.order = order
        self.scenes = scenes
        self.sharedChunks = Set(counts.filter { $0.value > 1 }.map(\.key))
        self.errors = errors
        if let lexicon { registerLexicons(lexicon) }
    }

    var all: [LessonScene] { order.compactMap { scenes[$0] } }

    /// Teach the ASR language lock every word the lessons use, per language.
    func registerLexicons(_ lex: LangLex) {
        let esKeys: Set<String> = ["text_es", "target_es", "expected_es", "boost_phrases", "npc_es", "accepted_es", "closing_es", "cue_es", "dialogue_es"]
        let enKeys: Set<String> = ["english_gloss", "english", "prompt_en", "npc_en", "closing_en", "answer_en", "accepted_en", "hint_en",
                                   "cue_en", "question_en"]
        var es: [String] = []
        var en: [String] = []

        func strings(_ v: Any) -> [String] {
            if let s = v as? String { return [s] }
            if let a = v as? [Any] { return a.compactMap { $0 as? String } }
            if let d = v as? [String: Any] { return Array(d.keys) }  // iterating a dict yields its keys
            return []
        }
        func walk(_ node: Any) {
            if let d = node as? [String: Any] {
                for (k, v) in d {
                    if esKeys.contains(k) {
                        es += strings(v)
                    } else if enKeys.contains(k) {
                        en += strings(v)
                    } else {
                        walk(v)
                    }
                }
            } else if let a = node as? [Any] {
                for v in a { walk(v) }
            }
        }
        for sc in all {
            walk(sc.raw)
            if let slots = Py.dict(sc.raw["slots"]) {
                for vals in slots.values { if let a = vals as? [Any] { es += a.compactMap { $0 as? String } } }
            }
            for it in sc.curriculumItems + sc.tapItems + sc.tapItems.compactMap({ Py.dict($0["step2"]) }) {
                let expected = Py.strings(Py.dict(it["asr_steering"])?["expected"])
                if SRS.kind(it) == "prod" { es += expected } else { en += expected }
            }
        }
        lex.register("es", es)
        lex.register("en", en)
    }
}
