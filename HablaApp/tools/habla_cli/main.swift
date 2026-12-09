import Foundation

// Habla without the microphone: a practice session against the app's own local backend (LocalAPI:
// the feed, pacing, lessons, FSRS and the SQLite store), with typed answers where the app would
// transcribe speech. The session loop is the one in Engine.runFeed: intro cards, drills, the
// missed phrase straight back on its own, a missed card again two cards later, scripted exchanges
// and listening conversations.
//
// Not the app: speech recognition (the typed or scripted text is the transcript), the voice, and
// the cloud. An answer that is word for word an authored one is graded as on the phone; anything
// else is graded by LocalAPI.localGrade instead of the cloud judge, and an open conversation
// (which the cloud runs) is marked played without being played.
//
//   tools/habla_cli/run.sh [scene] [options]
//     --play              answer yourself (type the answer; empty = no answer, "?" = show it and miss)
//     --activities N      stop after N activities (default 80; 0 = until the unit is finished)
//     --accuracy P        scripted learner: chance of a right answer (default 0.9)
//     --seed N            scripted learner: random seed (default 1)
//     --per-day N         a new day starts every N activities (default 60; 0 = one long day, which
//                         stops new phrases at the app's daily limit)
//     --intro before|after   the "New phrases first" setting (default before = on)
//     --pace gentle|steady|quick, --challenge gentle|steady|stretch
//     --data DIR          keep progress in DIR (default: a fresh learner, thrown away afterwards)
//     --quiet             only the summary
//
// Every activity is audited: each phrase it asks the learner to say or understand must have been
// shown to them first (its own intro card, or named on the card of the frame it fills), unless they
// have shown they know it already by saying it unprompted in an answer. Language in a conversation
// (the listening conversation, a role-play) is allowed to be new and is only reported. The exit
// status is 1 if any drill used a phrase that had not been introduced.

var argv = Array(CommandLine.arguments.dropFirst())
let content = URL(fileURLWithPath: argv.removeFirst())
func flag(_ name: String) -> Bool { if let i = argv.firstIndex(of: name) { argv.remove(at: i); return true }; return false }
func option(_ name: String) -> String? {
    guard let i = argv.firstIndex(of: name), i + 1 < argv.count else { return nil }
    let v = argv[i + 1]
    argv.removeSubrange(i...(i + 1))
    return v
}
let play = flag("--play")
let quiet = flag("--quiet")
let limit = Int(option("--activities") ?? "80") ?? 80
let accuracy = Double(option("--accuracy") ?? "0.9") ?? 0.9
let perDay = Int(option("--per-day") ?? "60") ?? 60
let seed = UInt64(option("--seed") ?? "1") ?? 1
let introSetting = option("--intro") ?? "before"
let pace = option("--pace")
let challenge = option("--challenge")
let dataArg = option("--data")
let sceneKey = argv.first ?? "cafe"

struct LCG { var s: UInt64; mutating func next() -> Double { s = s &* 6364136223846793005 &+ 1442695040888963407; return Double(s >> 11) / Double(1 << 53) } }
var gen = LCG(s: seed &+ 42)

final class NoRecognizer: RecognizerHub, @unchecked Sendable {
    var activeKey = "qwen"
    func status() -> [String: Any] { ["key": "qwen", "status": "ready", "available": [["key": "qwen", "label": "none", "installed": true]]] }
    func switchTo(_ key: String) throws {}
    func preload() {}
    func transcribe(_ wav: Data, _ o: ASROptions) async throws -> [String: Any] { [:] }
    func transcribePartial(_ wav: Data, _ o: ASROptions) async throws -> [String: Any] { [:] }
}

struct Offline: Error {}
/// No cloud: answers that are not word for word are graded on the device.
final class OfflineCloud: CloudService, @unchecked Sendable {
    var lib: SceneLibrary!
    func post(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        guard path == "/v1/grade", let sc = lib.scenes[(body["scene"] as? String) ?? ""], let id = body["item"] as? String else { throw Offline() }
        return LocalAPI.localGrade(sc, try sc.getItemVariant(id, body["variant_id"] as? String), body["transcript"] as? String)
    }
}

let temporary = dataArg == nil
let dataDir = dataArg.map { URL(fileURLWithPath: $0) } ?? FileManager.default.temporaryDirectory.appendingPathComponent("habla-cli-\(UUID().uuidString)")
var now = Date().timeIntervalSince1970
let cloud = OfflineCloud()
let api = LocalAPI(hub: NoRecognizer(), cloud: cloud, dataDirectory: dataDir, contentDirectory: content, voiceDirectory: nil,
                   clock: { now }, lexicon: LangLex(), loadContentInBackground: false)
cloud.lib = api.library
guard let sc = api.library.scenes[sceneKey] else { print("unknown scene \(sceneKey)"); exit(2) }

func say(_ s: String) { if !quiet { print(s) } }
func name(_ cid: String) -> String { "“\(sc.metas[cid]?.text ?? cid)”" }
func dict(_ v: Any?) -> [String: Any] { (v as? [String: Any]) ?? [:] }
func strings(_ v: Any?) -> [String] { (v as? [String]) ?? [] }

// MARK: the audit

/// Chunks the learner has been shown: on a card of their own, or named on a frame's card.
var shown = Set<String>()
/// kind → lines. "question" kinds fail the run; "passing" ones (lines of a scripted scene the
/// learner only hears while doing something else) are reported.
var problems: [(hard: Bool, kind: String, line: String)] = []
var position = ""

func audit(_ what: String, _ chunks: [String], _ trace: String, hard: Bool = true) {
    let L = api.learner()
    for cid in chunks {
        guard let m = sc.metas[cid] else { continue }
        if shown.contains(cid) { continue }
        let why = m.startsFamiliar ? "a cognate never named on a card" : !m.speakable ? "only ever heard, never shown" : "never introduced"
        let planner = L.known(cid, trace) ? "the planner counts it as known" : "the planner knows it is new"
        let kind = (hard ? "" : "in passing: ") + why
        let line = "\(position) \(what) uses \(name(cid)) [\(cid)] — \(why); \(planner)"
        problems.append((hard, kind, line))
        say("      ⚠︎ \(hard ? "NOT INTRODUCED" : "heard in passing"): \(name(cid)) \(cid) (\(why))")
    }
}

let byText: [String: String] = Dictionary(sc.metas.values.map { (LessonText.norm($0.text), $0.id) }, uniquingKeysWith: { a, _ in a })

// MARK: answering

func ask(_ prompt: String, answer: String) -> (text: String, gaveUp: Bool) {
    if play {
        print("      \(prompt)\n      > ", terminator: "")
        let typed = (readLine() ?? "").trimmingCharacters(in: .whitespaces)
        if typed == "?" { print("      answer: \(answer)"); return ("", true) }
        return (typed, false)
    }
    return (gen.next() < accuracy ? answer : "no sé", false)
}

func grade(_ itemId: String, variant: Any?, _ transcript: String, task: String) async throws -> [String: Any] {
    let before = api.learner()
    let g = dict(try await api.post("/api/grade", [
        "scene": sceneKey, "item": itemId, "variant_id": variant ?? NSNull(), "transcript": transcript,
        "onset_ms": 1500, "quiet": false, "task": task,
    ]))
    // A phrase the answer showed the learner knows already: credited, and never needs a card
    let after = api.learner()
    // (said unprompted, or understood in a conversation before it had a card)
    for cid in sc.metas.keys.sorted() where !shown.contains(cid) && after.known(cid, "c") && !before.known(cid, "c") {
        shown.insert(cid)
        demonstrated.append(cid)
        say("      ✎ shown to be known already, no card needed: \(name(cid))")
    }
    return g
}
var demonstrated: [String] = []

var counts: [String: Int] = [:]
var graded = 0, right = 0
var introsSeen: [String] = []
var lessonsDone: [String] = []

// MARK: the activities (Engine.runIntro / runDrill / playRail / runComprehension)

func runIntro(_ a: [String: Any]) async throws {
    let ids = strings(a["chunk_ids"])
    guard let cid = ids.first, let m = sc.metas[cid] else { return }
    let phrase = (a["phrase"] as? String) ?? m.text
    let also = strings(a["also"])
    let hearOnly = (a["listen_only"] as? Bool) ?? false
    say("  \(position) NEW \(hearOnly ? "to recognise" : "to say")   \(phrase)  =  \((a["english"] as? String) ?? m.english)" + (also.isEmpty ? "" : "   (also: \(also.joined(separator: ", ")))"))
    if play, !hearOnly { _ = ask("say it:", answer: phrase) }
    // A frame and its first filler share a card
    let onCard = ids.filter { sc.metas[$0] != nil }
    _ = try await api.post("/api/intro/seen", ["chunks": onCard])
    for c in onCard { shown.insert(c); introsSeen.append(c) }
    // What the card named besides its own phrase: the example in the slot and the "also works with" words
    let whole = " " + LessonText.norm(phrase) + " "
    for slot in m.slots {
        for f in sc.fillers[slot] ?? [] {
            guard let fm = sc.metas[f] else { continue }
            if whole.contains(" " + LessonText.norm(fm.text) + " ") { shown.insert(f) }
        }
    }
    for t in also { if let f = byText[LessonText.norm(t)] { shown.insert(f) } }
}

/// What a character says in a drill (a clip, a cue, a scripted exchange): every phrase of it must
/// have been shown. Only listening conversations and open role-plays may carry new language.
func auditHeard(_ what: String, _ chunks: [String]) { audit(what, chunks, "c") }

// What the session was made of
var spoken = 0, spokenMulti = 0, soloFirst = 0, soloRepair = 0
var soloLate: [String] = []
var solosPer: [String: Int] = [:]
var heardChecks = 0, heardQuestions = 0
var multiTurn = 0, exchangeTurns = 0

/// A pivot: both beats, one after the other (Engine plays beat 2 straight after beat 1).
func runPivot(_ a: [String: Any]) async throws -> (Bool, [String: Any]?) {
    let (missed1, repair1) = try await runDrill(a)
    guard let s2 = a["item"].flatMap({ dict($0)["step2"] as? [String: Any] }) else { return (missed1, repair1) }
    var b2 = a
    b2["item"] = s2
    b2["type"] = "pivot"
    let (missed2, repair2) = try await runDrill(b2, beat: 2)
    return (missed1 || missed2, repair1 ?? repair2)
}

func runDrill(_ a: [String: Any], beat: Int = 1) async throws -> (Bool, [String: Any]?) {
    let item = dict(a["item"])
    let type = (a["type"] as? String) ?? ""
    let prod = SRS.kind(item) == "prod"
    let trace = prod ? "p" : "c"
    let id = SRS.id(item)
    let chunks = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
    let cue = dict(a["cue"])
    let coupled = prod && LessonScene.isCoupled(item)
    let heard = type == "reply" ? cue["text_es"] as? String : coupled ? item["cue_es"] as? String : (prod ? nil : item["text_es"] as? String)
    let key = ((prod ? item["target_es"] : item["english_gloss"]) as? String) ?? ""
    let prompt = type == "listen" ? "What did they say?" : ((item["question_en"] ?? item["prompt_en"]) as? String ?? "")
    let tag = (a["aid"] as? String) == "repair" ? "again, alone" : ((a["reason"] as? String) ?? "")
    let label = beat > 1 ? "  …beat \(beat)" : type
    say("  \(position) \(label.padding(toLength: 9, withPad: " ", startingAt: 0)) \(heard.map { "🔊 \($0)  " } ?? "")\(prod ? "→ \(key)" : "= \(key)")   [\(tag)]")
    audit(type, chunks, trace)
    if type == "reply" { audit("reply cue", strings(cue["chunk_ids"]), "c") }
    if coupled { auditHeard("\(type) cue", LessonScene.tapHeardChunks(item).filter { sc.chunks[$0] != nil }) }
    if type == "hear_check" { auditHeard("clip", LessonScene.tapCarrierChunks(item).filter { sc.chunks[$0] != nil }) }
    if prod {
        spoken += 1
        if chunks.count >= 2 { spokenMulti += 1 } else if let c = chunks.first {
            if (a["aid"] as? String) == "repair" { soloRepair += 1 }
            else if api.learner().fresh(c, "p") { soloFirst += 1; solosPer[c, default: 0] += 1 }
            else { soloLate.append("\(position) \(type) \(name(c))"); solosPer[c, default: 0] += 1 }
        }
    } else if type == "hear_check" && beat == 1 { heardChecks += 1; heardQuestions += 1 }

    let (text, gaveUp) = ask(prompt + (heard.map { "  🔊 \($0)" } ?? ""), answer: key)
    let g = gaveUp ? ["verdict": "red"] : try await grade(id, variant: item["active_variant_id"], text, task: type)
    let verdict = (g["verdict"] as? String) ?? "red"
    graded += 1
    if verdict != "red" {
        right += 1
        if play { print("      ✓ \(verdict == "green" ? "right" : "almost"): \(key)") }
        // More questions about the same clip (Engine asks them without playing it again)
        if type == "hear_check" && beat == 1 {
            for q in (item["followups"] as? [[String: Any]]) ?? [] {
                heardQuestions += 1
                let qid = SRS.id(q), answer = (q["english_gloss"] as? String) ?? ""
                say("        ? \(q["question_en"] ?? "")  = \(answer)")
                audit("clip question", SRS.chunkIds(q).filter { sc.chunks[$0] != nil }, "c")
                let (t, gave) = ask("\(q["question_en"] ?? "")", answer: answer)
                let gq = gave ? ["verdict": "red"] : try await grade(qid, variant: nil, t, task: "hear_check")
                graded += 1
                if (gq["verdict"] as? String) != "red" { right += 1 } else {
                    say("        ✗ missed (answered “\(t)”)")
                    _ = try await api.post("/api/srs/penalty", ["scene": sceneKey, "item": qid, "trace": "c", "codes": strings(q["meaning_codes"]), "load_weight": 1.0, "task": "hear_check"])
                }
            }
        }
        return (false, nil)
    }
    say("      ✗ missed (answered “\(text)”)" + (play ? "  answer: \(key)" : ""))
    if (g["reason"] as? String) == "no_speech" { return (true, nil) }
    let failed = strings(g["failed"])
    let r = dict(try await api.post("/api/srs/penalty", [
        "scene": sceneKey, "item": id, "variant_id": item["active_variant_id"] ?? NSNull(), "trace": trace,
        "codes": failed.isEmpty ? strings(item["meaning_codes"]) : failed,
        "load_weight": (item["complexity"] as? Int) == 1 ? 0.6 : 1.0, "transcript": text, "task": type,
        "reason": g["reason"] ?? NSNull(),
    ]))
    if (g["reason"] as? String) == "comprehension_mismatch" { say("      ✗ (did not follow what was said: listening takes the miss)") }
    let repair = r["repair"] as? [String: Any]
    return (true, repair?["type"] != nil ? repair : nil)
}

func runMiniRoleplay(_ a: [String: Any]) async throws {
    let rail = dict(a["mini_roleplay"])
    let rid = (rail["id"] as? String) ?? ""
    let practice = (a["practice"] as? Bool) == true
    multiTurn += 1
    say("  \(position) \(practice ? "EXCHANGE" : "MINI ROLE-PLAY")\((a["is_capstone"] as? Bool) == true ? " (lesson capstone)" : "")  \(rail["title"] ?? "")")
    for t in (rail["turns"] as? [[String: Any]]) ?? [] {
        let tid = (t["id"] as? String) ?? ""
        let target = (t["target_es"] as? String) ?? ""
        let item = try sc.getItemVariant(tid)
        say("      🔊 \(t["npc_es"] ?? "")   \(t["prompt_en"] ?? "")  → \(target)")
        audit("exchange line to follow", strings(t["npc_chunks"]), "c")
        let said = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
        audit("exchange answer", said, "p")
        exchangeTurns += 1
        spoken += 1
        if said.count >= 2 { spokenMulti += 1 } else if let c = said.first { soloLate.append("\(position) exchange turn \(name(c))") }
        for attempt in 0..<3 {
            let (text, gaveUp) = ask("\(t["prompt_en"] ?? "")", answer: target)
            let g = gaveUp ? ["verdict": "red"] : try await grade(tid, variant: nil, text, task: "mini_roleplay")
            graded += 1
            if (g["verdict"] as? String) != "red" { right += 1; break }
            say("      ✗ missed (answered “\(text)”)\(attempt == 2 ? ", moving on" : ", again")")
        }
    }
    if let closing = rail["closing_es"] as? String {
        say("      🔊 \(closing)")
        audit("exchange closing line", strings(rail["closing_chunks"]), "c")
    }
    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "\(practice ? "xch" : "rail"):\(rid)"])
}

func runComprehension(_ a: [String: Any]) async throws {
    let conv = dict(a["conversation"])
    let cid = (conv["id"] as? String) ?? ""
    multiTurn += 1
    say("  \(position) LISTENING CONVERSATION  \(conv["title"] ?? "")")
    let lines = (conv["lines"] as? [[String: Any]]) ?? []
    for l in lines {
        say("      🔊 \(l["speaker"] ?? ""): \(l["text_es"] ?? "")")
        audit("listening conversation line", strings(l["chunk_ids"]), "c", hard: false)
    }
    for q in (conv["questions"] as? [[String: Any]]) ?? [] {
        let qid = (q["id"] as? String) ?? ""
        let answer = (q["answer_en"] as? String) ?? ""
        say("      ? \(q["prompt_en"] ?? "")  = \(answer)")
        audit("listening question", strings(q["chunk_ids"]), "c", hard: false)
        let (text, gaveUp) = ask("\(q["prompt_en"] ?? "")", answer: answer)
        let g = gaveUp ? ["verdict": "red"] : try await grade(qid, variant: nil, text, task: "comprehension")
        graded += 1
        if (g["verdict"] as? String) != "red" { right += 1 } else { say("      ✗ missed (answered “\(text)”)") }
    }
    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "conv:\(cid)"])
}

func runMicroExchange(_ a: [String: Any]) async throws {
    let mx = dict(a["micro_exchange"])
    let mid = (mx["id"] as? String) ?? ""
    multiTurn += 1
    say("  \(position) MICRO-EXCHANGE  \(mx["title"] ?? "") — needs the cloud: checked, marked played, not played")
    // What it asks the learner to say must have been taught; what the character says may be new
    audit("micro-exchange answer", strings(mx["required_chunks"]).filter { sc.chunks[$0] != nil }, "p")
    audit("micro-exchange line to follow", strings(mx["cue_chunks"]).filter { sc.chunks[$0] != nil }, "c", hard: false)
    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "mx:\(mid)"])
}

func runRoleplay(_ a: [String: Any]) async throws {
    let mode = (a["mode"] as? String) ?? "mini"
    let mission = a["mission"] as? [String: Any]
    multiTurn += 1
    say("  \(position) CONVERSATION (\(mode))\(mission.map { " mission: \($0["title"] ?? "")" } ?? "") — needs the cloud: marked played, not played")
    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": mode])
    if let mid = mission?["id"] as? String { _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "mission:\(mid)"]) }
}

// MARK: the session (Engine.runFeed)

func session() async throws {
    var settings: [String: Any] = ["scene": sceneKey, "explainer_new": introSetting]
    if let pace { settings["pace"] = pace }
    if let challenge { settings["challenge"] = challenge }
    _ = try await api.post("/api/settings", settings)

    // A learner with progress already: what they know counts as shown
    let start = api.learner()
    for cid in sc.metas.keys where start.known(cid, "c") && !(sc.metas[cid]?.startsFamiliar ?? false) { shown.insert(cid) }
    for cid in start.introduced {
        guard let m = sc.metas[cid] else { continue }
        for slot in m.slots { for f in sc.fillers[slot] ?? [] where sc.metas[f]?.startsFamiliar == true { shown.insert(f) } }
    }
    print("Habla · \(sceneKey) · \(play ? "you answer" : "scripted learner, \(Int(accuracy * 100))% right, seed \(seed)") · New phrases first: \(introSetting == "before" ? "on" : "off")"
          + (shown.isEmpty ? " · new learner" : " · \(shown.count) phrases already met"))

    var batch = 0, number = 0, day = 1
    var recent: [String] = []
    var carry: [[String: Any]] = []
    var tries: [String: Int] = [:]
    var lastLesson = ""
    func ident(_ a: [String: Any]) -> String { ((a["type"] as? String) ?? "") + "|" + (SRS.id(dict(a["item"]))) + strings(a["chunk_ids"]).joined() }

    feeds: while true {
        let feed = dict(try await api.get("/api/feed", ["scene": sceneKey, "n": "6", "batch": String(batch), "exclude": recent.suffix(6).joined(separator: ",")]))
        var queue = (feed["activities"] as? [[String: Any]]) ?? []
        for c in carry {
            queue.removeAll { ident($0) == ident(c) }
            queue.insert(c, at: min(2, queue.count))
        }
        carry = []
        let active = feed["active_lesson"] as? [String: Any]
        let lessonLabel = active == nil ? "" : (active?["all_done"] as? Bool) == true ? "Review (unit finished)" : "Lesson \(active?["number"] ?? "?"): \(active?["title"] ?? "")"
        if lessonLabel != lastLesson { say("\n── \(lessonLabel) ──"); lastLesson = lessonLabel }
        if queue.isEmpty { say("  (nothing to practise)"); break }
        if (active?["all_done"] as? Bool) == true && limit == 0 { break }

        while !queue.isEmpty {
            if limit > 0 && number >= limit { break feeds }
            let a = queue.removeFirst()
            number += 1
            now += 12
            if perDay > 0 && number % perDay == 0 {
                now += 86400 - Double(perDay) * 12
                day += 1
                say("\n═══ day \(day) ═══")
            }
            position = String(format: "%3d.", number)
            let type = (a["type"] as? String) ?? ""
            counts[type, default: 0] += 1
            var missed = false
            switch type {
            case "intro": try await runIntro(a)
            case "roleplay": try await runRoleplay(a)
            case "mini_roleplay": try await runMiniRoleplay(a)
            case "comprehension": try await runComprehension(a)
            case "micro_exchange": try await runMicroExchange(a)
            default:
                if type == "pivot" { multiTurn += 1 }
                let (m, repair) = type == "pivot" ? try await runPivot(a) : try await runDrill(a)
                missed = m
                if let repair, (a["aid"] as? String) != "repair", (tries[ident(a)] ?? 0) == 0 { queue.insert(repair, at: 0) }
            }
            let id = SRS.id(dict(a["item"]))
            if !id.isEmpty { recent.append(id) }
            if missed {
                // No retry screen: the card comes back two cards later, twice at most
                tries[ident(a), default: 0] += 1
                if tries[ident(a)]! <= 2 {
                    if queue.filter({ !["roleplay", "mini_roleplay", "comprehension", "micro_exchange"].contains(($0["type"] as? String) ?? "") }).count >= 2 { queue.insert(a, at: 2) } else { carry.append(a) }
                }
            } else {
                tries[ident(a)] = nil
            }
            // A lesson completed: the learner moves on, and the next lesson's feed starts afresh
            let lesson = dict(try await api.get("/api/lesson", ["scene": sceneKey]))
            let done = ((lesson["lessons"] as? [[String: Any]]) ?? []).filter { ($0["status"] as? String) == "completed" }.compactMap { $0["id"] as? String }
            if let new = done.first(where: { !lessonsDone.contains($0) }) {
                lessonsDone = done
                say("  ★ lesson completed: \(new)")
                batch = -1
                carry = []
                break
            }
        }
        batch += 1
    }

    // MARK: summary
    print("\n── Summary ──")
    print("activities: \(number)  (" + counts.sorted { $0.key < $1.key }.map { "\($0.key) \($0.value)" }.joined(separator: ", ") + ")")
    print("answers graded: \(graded), right or nearly: \(right)")
    print("phrases introduced on a card: \(introsSeen.count)   lessons completed: \(lessonsDone.isEmpty ? "none" : lessonsDone.joined(separator: ", "))")
    func pct(_ a: Int, _ b: Int) -> String { b == 0 ? "–" : "\(Int((Double(a) / Double(b) * 100).rounded()))%" }
    let practised = number - (counts["intro"] ?? 0)
    print("\nwhat the practice was made of:")
    print("  spoken answers: \(spoken), of which a full line (2+ phrases): \(spokenMulti) (\(pct(spokenMulti, spoken)))")
    print("  one phrase on its own: first drill \(soloFirst), straight after a miss \(soloRepair), any other time \(soloLate.count)")
    for l in soloLate.prefix(12) { print("    \(l)") }
    print("  most drills alone for one phrase: \(solosPer.values.max() ?? 0)")
    print("  multi-turn activities: \(multiTurn) of \(practised) (\(pct(multiTurn, practised))), \(exchangeTurns) exchange turns spoken")
    print("  listening clips: \(heardChecks), questions asked about them: \(heardQuestions)")
    let hard = problems.filter(\.hard), soft = problems.filter { !$0.hard }
    func report(_ list: [(hard: Bool, kind: String, line: String)]) {
        var seen = Set<String>()
        for kind in Set(list.map(\.kind)).sorted() {
            let lines = list.filter { $0.kind == kind }.map(\.line)
            print("  \(kind): \(lines.count)")
            for l in lines where seen.insert(String(l.dropFirst(5))).inserted { print("    \(l)") }
        }
    }
    print("phrases the learner showed they knew before any card (credited, no card needed): \(demonstrated.count)" + (demonstrated.isEmpty ? "" : "  " + demonstrated.map(name).joined(separator: ", ")))
    print("\ndrills using a phrase before it was introduced: \(hard.count)")
    report(hard)
    print("new language met in conversations (allowed): \(soft.count)")
    report(soft)
    print(hard.isEmpty ? "\nPASS: every drill used only phrases already introduced." : "\nFAIL: \(hard.count) uses of a phrase that had not been introduced.")
    if temporary { try? FileManager.default.removeItem(at: dataDir) }
    exit(hard.isEmpty ? 0 : 1)
}

let finished = DispatchSemaphore(value: 0)
Task { do { try await session() } catch { print("ERROR \(error)"); exit(2) }; finished.signal() }
finished.wait()
