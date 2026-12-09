import Foundation

// Simulated learner driving LocalAPI: checks that nothing unintroduced is ever drilled and shows
// how intros, tiers, loads, the budget and conversation readiness evolve over days.
// usage: sim <contentDir> <scene> <days> <activitiesPerDay> <skill 0..1> [challenge] [pace]

let args = CommandLine.arguments
let content = URL(fileURLWithPath: args[1])
let sceneKey = args.count > 2 ? args[2] : "cafe"
let days = args.count > 3 ? Int(args[3])! : 10
let perDay = args.count > 4 ? Int(args[4])! : 60
let skill = args.count > 5 ? Double(args[5])! : 0.6
let challenge = args.count > 6 ? args[6] : "steady"
let pace = args.count > 7 ? args[7] : "steady"
let verbose = ProcessInfo.processInfo.environment["SIM_VERBOSE"] != nil

var now: Double = 1_800_000_000  // fixed start
var rng = SystemRandomNumberGenerator()
struct LCG: RandomNumberGenerator { var s: UInt64; mutating func next() -> UInt64 { s = s &* 6364136223846793005 &+ 1442695040888963407; return s } }
var gen = LCG(s: 42)
func rnd() -> Double { Double(gen.next() >> 11) / Double(1 << 53) }

final class FakeHub: RecognizerHub, @unchecked Sendable {
    var activeKey = "qwen"
    func status() -> [String: Any] { ["key": "qwen", "status": "ready", "available": [["key": "qwen", "label": "Q", "installed": true]]] }
    func switchTo(_ key: String) throws {}
    func preload() {}
    func transcribe(_ wav: Data, _ o: ASROptions) async throws -> [String: Any] { [:] }
    func transcribePartial(_ wav: Data, _ o: ASROptions) async throws -> [String: Any] { [:] }
}

/// Grades by what the harness decided: the transcript is the target (pass) or "no" (fail).
final class SimCloud: CloudService, @unchecked Sendable {
    var lib: SceneLibrary!
    func post(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        if path == "/v1/grade" {
            let sc = lib.scenes[body["scene"] as! String]!
            let item = try sc.getItemVariant(body["item"] as! String, body["variant_id"] as? String)
            let said = (body["transcript"] as? String) ?? ""
            let ok = said != "no" && said != "no-comp"
            let prod = SRS.kind(item) == "prod"
            var out: [String: Any] = [
                "verdict": ok ? "green" : "red", "reason": ok ? NSNull() : "meaning" as Any, "partial": false, "exact": ok,
                "meaning": [String: Any](), "failed": [Any](), "expected_chunks": [Any](), "alternate_chunks": [Any](),
                "target": prod ? (item["target_es"] ?? "") : (item["english_gloss"] ?? ""),
            ]
            // A coupled item: "no-comp" did not understand the character, "no" understood but could not answer
            if prod && LessonScene.isCoupled(item) {
                let understood = said != "no-comp"
                if !understood { out["reason"] = "comprehension_mismatch" }
                LocalAPI.coupledFields(&out, sc, item, addressed: understood, choice: nil, prodVerdict: ok ? "green" : "red")
            }
            return out
        }
        return [:]
    }
}

let dir = FileManager.default.temporaryDirectory.appendingPathComponent("habla-sim-\(UUID().uuidString)")
let cloud = SimCloud()
let api = LocalAPI(hub: FakeHub(), cloud: cloud, dataDirectory: dir, contentDirectory: content, voiceDirectory: nil,
                   clock: { now }, lexicon: LangLex(), loadContentInBackground: false)
cloud.lib = api.library
let sc = api.library.scenes[sceneKey]!

// What the simulated learner really knows: successes and last time per chunk+skill
var mem: [String: (n: Double, last: Double)] = [:]
func pChunk(_ cid: String, _ trace: String) -> Double {
    let m = mem[cid + trace] ?? (0, now)
    let learned = 1 - exp(-(m.n + 1) / 2.0)               // rises with practice
    let daysAway = max(0, (now - m.last) / 86400)
    let hold = exp(-daysAway / (1.5 + 2.5 * m.n))            // forgetting slows with practice
    return min(0.985, (0.35 + 0.5 * skill) + (0.62 - 0.5 * skill) * learned * hold + 0.02)
}

/// Grade one answer the way the app does; returns whether the simulated learner got it right.
func answer(_ item: [String: Any], chunks: [String], trace: String, task: String) async throws -> Bool {
    var p = 1.0
    for cid in chunks { p *= pChunk(cid, trace) }
    if task == "reply" || task == "mini_roleplay" { p *= 0.95 }
    let pass = rnd() < p
    let target = (trace == "p" ? item["target_es"] : item["english_gloss"]) as? String ?? ""
    _ = try await api.post("/api/grade", [
        "scene": sceneKey, "item": SRS.id(item), "variant_id": item["active_variant_id"] ?? NSNull(),
        "transcript": pass ? target : "no", "onset_ms": 1500, "quiet": false, "task": task,
    ])
    for cid in chunks { let m = mem[cid + trace] ?? (0, now); mem[cid + trace] = (m.n + (pass ? 1 : 0.3), now) }
    return pass
}

func sem() async throws {
    _ = try await api.post("/api/settings", ["challenge": challenge, "pace": pace])
    var violations = 0
    func violation(_ s: String) { violations += 1; print("  VIOLATION: \(s)") }
    /// Every chunk the learner is asked to use has been introduced (or is a free cognate)
    func check(_ what: String, _ chunks: [String], _ trace: String) {
        let L = api.learner()
        for cid in chunks where !L.known(cid, trace) { violation("\(what) uses \(cid) (\(trace)) before it was introduced") }
    }
    /// What a character says: a phrase to say must be known; one only ever heard may be a variant
    /// of a meaning the learner already follows
    func checkHeard(_ what: String, _ chunks: [String]) {
        let L = api.learner()
        for cid in chunks where sc.metas[cid] != nil && !L.hearable(cid) { violation("\(what) has the character say \(cid) before it was introduced") }
    }
    var tapTotals: [String: Int] = [:]
    var soloSettledTotal = 0, soloNewTotal = 0
    /// Own "c" tiers of the phrases to say (A/F/S/Au), and how many have any real listening pass
    func compProgress() -> String {
        let L = api.learner()
        var n = [0, 0, 0, 0, 0], passed = 0
        for cid in sc.recipeChunks where sc.metas[cid]?.speakable == true && L.known(cid, "p") {
            n[L.ownTier(cid, "c").rawValue] += 1
            if (L.stats[SRSCardKey(cid, "c")]?.successes ?? 0) > 0 { passed += 1 }
        }
        return "\(n[1])/\(n[2])/\(n[3])/\(n[4]) c+\(passed)"
    }
    var offeredMini: Int? = nil, offeredFull: Int? = nil
    var recent: [String] = []
    var batch = 0
    var lessonDoneDay: [String: Int] = [:]
    var missionsPlayed: [String] = []
    if !sc.lessons.isEmpty { print("lessons: \(sc.lessons.count), mini-roleplays: \(sc.miniRoleplays.count), comprehension: \(sc.comprehension.count), missions: \(sc.missions.count)") }
    print("day L  intro  U/A/F/S/Au      budP budC  drills ok%  load/bud  speak/listen/reply  comp/rail/rp  maxChunks  mini full  solo1 tap  own c A/F/S/Au")
    for day in 0..<days {
        var done = 0, ok = 0, intros = 0, sumRatio = 0.0, nTask: [String: Int] = [:], maxChunks = 0
        let soloBefore = soloSettledTotal, tapBefore = tapTotals.values.reduce(0, +)
        var lessonNo = 0
        while done < perDay {
            let feed = try await api.get("/api/feed", ["scene": sceneKey, "n": "6", "batch": String(batch), "exclude": recent.suffix(6).joined(separator: ",")]) as! [String: Any]
            var acts = feed["activities"] as! [[String: Any]]
            if acts.isEmpty { print("  (empty feed)"); break }
            if let r = feed["ready_for_mini_goal"] as? Bool, r, offeredMini == nil { offeredMini = day }
            if let r = feed["ready_for_roleplay"] as? Bool, r, offeredFull == nil { offeredFull = day }
            // Lessons: new material only from the active lesson and the ones before it
            let active = feed["active_lesson"] as? [String: Any]
            let allDone = (active?["all_done"] as? Bool) ?? false
            let curNo = allDone ? Int.max : (active?["number"] as? Int ?? 0)
            lessonNo = active == nil ? 0 : (allDone ? sc.lessons.count + 1 : curNo)
            var scope = Set<String>()
            if active != nil { for l in sc.lessons where l.number <= curNo { scope.formUnion(l.allChunks) } }
            var i = 0
            while i < acts.count {
                let a = acts[i]; i += 1
                let type = a["type"] as! String
                now += 12
                nTask[type, default: 0] += 1
                if type == "intro" {
                    intros += 1
                    let ids = a["chunk_ids"] as! [String]
                    if verbose { print("   intro \(ids) \(a["phrase"] ?? sc.chunks[ids[0]]?["text_es"] ?? "") \(a["also"] ?? "")") }
                    for cid in ids {
                        if sc.metas[cid]?.speakable == false && (a["listen_only"] as? Bool) != true { violation("intro card to say \(cid), which is only ever heard") }
                        if active != nil && !allDone && !scope.contains(cid) { violation("intro card for \(cid), outside lessons 1...\(curNo)") }
                    }
                    _ = try await api.post("/api/intro/seen", ["chunks": ids])
                    continue
                }
                if type == "roleplay" {
                    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": (a["mode"] as? String) ?? "mini"])
                    if let m = a["mission"] as? [String: Any], let mid = m["id"] as? String {
                        if missionsPlayed.last == mid { violation("mission \(mid) served twice in a row") }
                        missionsPlayed.append(mid)
                        _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "mission:\(mid)"])
                    }
                    if verbose { print("   roleplay \(a["mode"] ?? "") \((a["mission"] as? [String: Any])?["id"] ?? "")") }
                    continue
                }
                if type == "comprehension" {
                    let conv = a["conversation"] as! [String: Any]
                    let cid = conv["id"] as! String
                    var right = 0, asked = 0
                    for q in (conv["questions"] as? [[String: Any]] ?? []) {
                        let item = try sc.getItemVariant(q["id"] as! String)
                        let chunks = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
                        // (a conversation may ask about a phrase to follow that has not had its card)
                        check("comprehension \(SRS.id(item))", chunks.filter { sc.metas[$0]?.speakable == true }, "c")
                        asked += 1
                        if try await answer(item, chunks: chunks, trace: "c", task: "comprehension") { right += 1 }
                        done += 1
                    }
                    if verbose { print("   comprehension \(cid) \(right)/\(asked)") }
                    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "conv:\(cid)"])
                    continue
                }
                if type == "mini_roleplay" {
                    let rail = a["mini_roleplay"] as! [String: Any]
                    let rid = rail["id"] as! String
                    var right = 0, turns = 0
                    for t in (rail["turns"] as? [[String: Any]] ?? []) {
                        let item = try sc.getItemVariant(t["id"] as! String)
                        let chunks = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
                        let speak = chunks.filter { sc.metas[$0]?.speakable == true }
                        check("mini-roleplay \(SRS.id(item))", speak, "p")
                        check("mini-roleplay \(SRS.id(item))", chunks.filter { !speak.contains($0) }, "c")
                        turns += 1
                        // A missed turn is tried again, as the app's script does
                        var passed = try await answer(item, chunks: speak, trace: "p", task: "mini_roleplay")
                        if !passed { passed = try await answer(item, chunks: speak, trace: "p", task: "mini_roleplay") }
                        if passed { right += 1 }
                        done += 1
                    }
                    if verbose { print("   mini_roleplay \(rid) \(right)/\(turns)") }
                    if right == turns { _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "rail:\(rid)"]) }
                    continue
                }
                if type == "micro_exchange" {
                    // Rung 3 needs the cloud: check what it asks for, then mark it played
                    let mx = a["micro_exchange"] as! [String: Any]
                    let mid = mx["id"] as! String
                    tapTotals[type, default: 0] += 1
                    check("micro-exchange \(mid)", (mx["required_chunks"] as? [String] ?? []).filter { sc.metas[$0] != nil }, "p")
                    checkHeard("micro-exchange \(mid)", mx["cue_chunks"] as? [String] ?? [])
                    if verbose { print("   micro_exchange \(mid)") }
                    _ = try await api.post("/api/stage/done", ["scene": sceneKey, "stage": "mx:\(mid)"])
                    continue
                }
                let actItem = a["item"] as! [String: Any]
                let tapType = Pacing.tapType(actItem)
                if !tapType.isEmpty { tapTotals[type, default: 0] += 1 }
                // A pivot is two beats, each graded on its own
                var beats = [actItem]
                if type == "pivot", let s2 = actItem["step2"] as? [String: Any] { beats.append(s2) }
                var repairAt = i
                for item in beats {
                    let prod = SRS.kind(item) == "prod"
                    let trace = prod ? "p" : "c"
                    let chunks = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
                    let coupled = prod && LessonScene.isCoupled(item)
                    let heard = coupled ? LessonScene.tapHeardChunks(item).filter { sc.chunks[$0] != nil } : []
                    // The check: every chunk of the drill has been introduced (or is a free cognate)
                    check(SRS.id(item), chunks, trace)
                    if coupled { checkHeard(SRS.id(item), heard) }
                    let L = api.learner()
                    if type == "translate" && chunks.count == 1 && a["aid"] as? String != "repair" {
                        if L.fresh(chunks[0], "p") { soloNewTotal += 1 } else { soloSettledTotal += 1 }
                    }
                    var p = 1.0
                    for cid in chunks { p *= pChunk(cid, trace) }
                    var pc = 1.0
                    for cid in heard { pc *= pChunk(cid, "c") }
                    if type == "reply" { p *= 0.95 }
                    let understood = rnd() < pc
                    let pass = understood && rnd() < p
                    let load = a["load"] as? Double ?? 0, bud = a["budget"] as? Double ?? 1
                    if verbose { print(String(format: "   %@ %-9@ load %.1f/%.1f p=%.2f %@  %@  [%@]", pass ? "✓" : (understood ? "✗" : "✗c"), type, load, bud, p * pc, a["reason"] as? String ?? "", (item["target_es"] ?? item["text_es"] ?? "") as! String, chunks.map { "\($0.dropFirst(2)):\(L.tier($0, trace).label.prefix(2))" }.joined(separator: " "))) }
                    let target = (prod ? item["target_es"] : item["english_gloss"]) as? String ?? ""
                    let g = try await api.post("/api/grade", [
                        "scene": sceneKey, "item": SRS.id(item), "variant_id": item["active_variant_id"] ?? NSNull(),
                        "transcript": pass ? target : (understood ? "no" : "no-comp"), "onset_ms": 1500, "quiet": false, "task": type,
                    ]) as! [String: Any]
                    done += 1
                    maxChunks = max(maxChunks, chunks.count)
                    if a["aid"] as? String != "repair" && SRS.id(item) == SRS.id(actItem) { sumRatio += load / bud }
                    recent.append(SRS.id(item))
                    if understood { for cid in heard { let m = mem[cid + "c"] ?? (0, now); mem[cid + "c"] = (m.n + 1, now) } }
                    if pass {
                        ok += 1
                        for cid in chunks { let m = mem[cid + trace] ?? (0, now); mem[cid + trace] = (m.n + 1, now) }
                    } else {
                        let r = try await api.post("/api/srs/penalty", [
                            "scene": sceneKey, "item": SRS.id(item), "variant_id": item["active_variant_id"] ?? NSNull(), "trace": trace,
                            "codes": [Any](), "load_weight": 1.0, "transcript": "no", "task": type, "reason": g["reason"] ?? NSNull(),
                        ]) as! [String: Any]
                        // seeing the answer teaches a little
                        for cid in (understood ? chunks : heard) { let k = cid + (understood ? trace : "c"); let m = mem[k] ?? (0, now); mem[k] = (m.n + 0.3, now) }
                        if let rep = r["repair"] as? [String: Any] { acts.insert(rep, at: repairAt); repairAt += 1 }
                    }
                }
            }
            batch += 1
        }
        let lesson = try await api.get("/api/lesson", ["scene": sceneKey]) as! [String: Any]
        let pc = lesson["pacing"] as! [String: Any]
        let t = pc["tiers"] as! [String: Any]
        func n(_ k: String) -> Int { t[k] as? Int ?? 0 }
        for l in (lesson["lessons"] as? [[String: Any]] ?? []) where (l["status"] as? String) == "completed" {
            if let id = l["id"] as? String, lessonDoneDay[id] == nil { lessonDoneDay[id] = day + 1 }
        }
        let lessonCol = lessonNo == 0 ? "-" : lessonNo > sc.lessons.count ? "R" : "\(lessonNo)"
        print(String(format: "%3d %@  %5d  %3d/%2d/%2d/%2d/%2d  %5.2f %5.2f  %5d %3d%%  %7.2f   %3d/%3d/%3d       %2d/%2d/%2d     %6d   %@ %@",
                     day + 1, lessonCol, intros, n("untouched"), n("active"), n("familiar"), n("solid"), n("automatic"),
                     pc["budget_p"] as! Double, pc["budget_c"] as! Double, done, done > 0 ? ok * 100 / done : 0, sumRatio / Double(max(1, done)),
                     (nTask["translate"] ?? 0), (nTask["listen"] ?? 0), (nTask["reply"] ?? 0),
                     (nTask["comprehension"] ?? 0), (nTask["mini_roleplay"] ?? 0), (nTask["roleplay"] ?? 0), maxChunks,
                     offeredMini.map { "d\($0 + 1)" } ?? "-", offeredFull.map { "d\($0 + 1)" } ?? "-")
              + String(format: "   %4d %3d  ", soloSettledTotal - soloBefore, tapTotals.values.reduce(0, +) - tapBefore) + compProgress())
        now += 86400 - Double(perDay) * 12  // next day
    }
    if !sc.lessons.isEmpty {
        for l in sc.lessons { print("  lesson \(l.number) \(l.id): " + (lessonDoneDay[l.id].map { "completed day \($0)" } ?? "not completed")) }
        print("  missions played: \(missionsPlayed.isEmpty ? "-" : missionsPlayed.joined(separator: " → "))")
    }
    let tapKinds = ["hear_check", "assemble", "pivot", "state_reply", "stance_react", "answer_and_steer", "micro_exchange"]
    print("TAP activities: " + tapKinds.map { "\($0) \(tapTotals[$0] ?? 0)" }.joined(separator: ", "))
    // A TAP type that never came up: what holds its items back at the end of the run
    let endL = api.learner()
    for kind in tapKinds where (tapTotals[kind] ?? 0) <= 2 && kind != "micro_exchange" {
        var why: [String: Int] = [:]
        for it in sc.tapItems where Pacing.tapType(it) == kind {
            for cid in LessonScene.tapProdChunks(it) where sc.metas[cid] != nil && !endL.settled(cid, "p") { why["say \(cid) not settled", default: 0] += 1 }
            for cid in LessonScene.tapHeardChunks(it) where sc.metas[cid] != nil && !endL.hearable(cid) {
                why["hear \(cid) (\(sc.metas[cid]!.speakable ? "to say" : "heard only")) not met", default: 0] += 1
            }
        }
        print("  \(kind) rarely served (\(tapTotals[kind] ?? 0)); its items blocked at the end by: " + why.sorted { $0.value > $1.value }.prefix(6).map { "\($0.key) ×\($0.value)" }.joined(separator: "; "))
    }
    print("solo translate drills: \(soloNewTotal) of a new chunk, \(soloSettledTotal) of a settled one")
    print("own \"c\" tiers of phrases to say (Active/Familiar/Solid/Automatic, with a real listening pass): \(compProgress())")
    print("violations: \(violations)")
    // Why a conversation is or is not ready: the cheapest way to hear and to answer each turn
    let L = api.learner()
    let set = try await api.get("/api/status", [:]) as! [String: Any]
    let st = set["settings"] as! [String: Any]
    let bp = Pacing.budget(st, "p") * Pacing.talkAllowance, bc = Pacing.budget(st, "c") * Pacing.talkAllowance
    for bid in sc.beatOrder {
        guard let b = sc.beats[bid], (b["speaker"] as? String) == "npc", !sc.isSide(bid) else { continue }
        let hears = (sc.beatLines[bid] ?? []).filter { !$0.isEmpty }.map { ($0, L.load($0, "c", factor: Pacing.listen)) }.min { $0.1 < $1.1 }
        let hear = hears?.1 ?? -1
        let hearLine = (hears?.0 ?? []).map { "\($0.dropFirst(2)):\(L.tier($0, "c").label.prefix(2))" }.joined(separator: " ")
        let replies = sc.settlingAnswers(bid)
        var bestSay = -1.0, bestLine: [String] = []
        for r in replies { for line in (sc.beatLines[r] ?? []) where !line.isEmpty { let l = L.load(line, "p", factor: Pacing.talk); if bestSay < 0 || l < bestSay { bestSay = l; bestLine = line } } }
        print(String(format: "  %@ ix%d %@  hear %.1f/%.1f  say %.1f/%.1f %@", (hear <= bc && bestSay <= bp) ? "ok " : "NO ", sc.beatIx[bid] ?? 0, bid, hear, bc, bestSay, bp, bestLine.map { "\($0.dropFirst(2)):\(L.tier($0, "p").label.prefix(2))" }.joined(separator: " ")) + " " + ((b["frequency"] as? String) ?? "") + "  HEAR[" + hearLine + "]")
    }
    try? FileManager.default.removeItem(at: dir)
}

let done = DispatchSemaphore(value: 0)
Task { do { try await sem() } catch { print("ERROR \(error)") }; done.signal() }
done.wait()
