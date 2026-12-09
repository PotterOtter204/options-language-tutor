import Foundation

/// Lets a cloud client's error report its HTTP status (LocalAPI also finds an Int `status`/`statusCode`
/// property or enum payload by reflection, or an NSError code in 400...599).
protocol CloudHTTPStatusError: Error {
    var httpStatus: Int { get }
}

/// The Python server's routes, on the phone. Speech recognition goes to the `RecognizerHub`, the
/// drill judge and the roleplay router to the `CloudService`; FSRS, the feed, the progress store and
/// the clip log run here. Paths, fields and response shapes are app/server.py's.
final class LocalAPI: LocalBackend, @unchecked Sendable {
    static let judgeModel = "typesafe/jev-1.13"
    static var fallbackLine: [String: Any] {
        ["text_es": "Perdón, ¿me puedes repetir eso?", "english_gloss": "Sorry, can you repeat that?"]
    }
    static let expiredMessage = "This conversation expired. Start it again."

    let hub: RecognizerHub
    let cloud: CloudService
    let store: LocalStore
    let clips: ClipStore
    let voices: VoiceBank
    let lexicon: LangLex
    let contentDirectory: URL
    /// Session replay (see SessionLog.swift): set by the app; nil records nothing and asks the
    /// planner and the judge for no debug details (the command-line tools leave it nil).
    var sessionLog: SessionLog?
    /// Problems met while opening the store or reading the content (the API still answers).
    var startupErrors: [String] {
        libraryLock.lock()
        defer { libraryLock.unlock() }
        return storeErrors + (libraryStorage?.errors ?? [])
    }
    private let storeErrors: [String]
    private let clock: () -> Double

    private let libraryLock = NSLock()
    private var libraryStorage: SceneLibrary?

    /// What the phone remembers about a live conversation (the cloud holds the dialogue state).
    private struct Conversation {
        var scene: String
        var mode: String
        var steering: [String: Any]?
        var suggestions: [Any]
        var goalChecks: [Any]
        var routed: Int
        /// The character's last beat (for what the rest of the conversation needs).
        var beat: String? = nil
        /// Chunks queued for practice because the learner needed help with them.
        var stuck: [String] = []
        /// The mission card being played, if any.
        var missionId: String? = nil
        /// The micro-exchange being played, if any.
        var microExchangeId: String? = nil
    }
    private var conversations: [String: Conversation] = [:]
    private let conversationsLock = NSLock()

    convenience init(hub: RecognizerHub, cloud: CloudService, dataDirectory: URL, contentDirectory: URL, voiceDirectory: URL?) {
        self.init(hub: hub, cloud: cloud, dataDirectory: dataDirectory, contentDirectory: contentDirectory,
                  voiceDirectory: voiceDirectory, clock: { Date().timeIntervalSince1970 })
    }

    /// `clock` returns "now" as a Unix timestamp (injectable for tests).
    init(
        hub: RecognizerHub, cloud: CloudService, dataDirectory: URL, contentDirectory: URL, voiceDirectory: URL?,
        clock: @escaping () -> Double, lexicon: LangLex = .shared, loadContentInBackground: Bool = true,
        library: SceneLibrary? = nil
    ) {
        libraryStorage = library
        self.hub = hub
        self.cloud = cloud
        self.clock = clock
        self.lexicon = lexicon
        self.contentDirectory = contentDirectory
        var errors: [String] = []
        let opened: LocalStore
        do {
            opened = try LocalStore(directory: dataDirectory, clock: clock)
        } catch {
            errors.append(error.localizedDescription)
            opened = try! LocalStore(path: ":memory:", clock: clock)
        }
        store = opened
        clips = ClipStore(directory: dataDirectory.appendingPathComponent("clips"), clock: clock)
        voices = VoiceBank(directory: voiceDirectory)
        storeErrors = errors
        if loadContentInBackground {
            DispatchQueue.global(qos: .userInitiated).async { [self] in _ = library }
        }
    }

    /// A second backend over a copy of this one's progress, kept in `directory`: the same scenes,
    /// recogniser, cloud and voice, but whatever it records stays in the copy. The test lesson runs
    /// on one, so trying a question type never touches the learner's real schedule.
    func scratchCopy(in directory: URL) -> LocalAPI {
        let fm = FileManager.default
        try? fm.removeItem(at: directory)
        try? fm.createDirectory(at: directory, withIntermediateDirectories: true)
        let settings = store.getSettings()
        store.snapshot(to: directory.appendingPathComponent("habla.db"))
        let copy = LocalAPI(
            hub: hub, cloud: cloud, dataDirectory: directory, contentDirectory: contentDirectory,
            voiceDirectory: voices.directory, clock: clock, lexicon: lexicon, loadContentInBackground: false,
            library: library)
        // If the copy could not be made or read, it starts empty: carry at least the settings over
        _ = copy.store.updateSettings(settings)
        // A test lesson is still written to the session log (marked as a test), in the real one
        copy.sessionLog = sessionLog
        return copy
    }

    /// The scenes (loaded once; also registers the lesson words with the language lock).
    var library: SceneLibrary {
        libraryLock.lock()
        defer { libraryLock.unlock() }
        if let lib = libraryStorage { return lib }
        let lib = SceneLibrary(contentDirectory: contentDirectory, lexicon: lexicon)
        libraryStorage = lib
        return lib
    }

    private func scene(_ key: Any?) throws -> LessonScene {
        if let k = key as? String, let sc = library.scenes[k] { return sc }
        throw LocalAPIError(400, "missing or unknown: \(LocalAPI.repr(key))")
    }

    static func repr(_ v: Any?) -> String {
        guard let v, !(v is NSNull) else { return "None" }
        if let s = v as? String { return Py.repr(s) }
        if let b = Py.bool(v) { return b ? "True" : "False" }
        if let n = v as? NSNumber { return Py.isFloatNumber(n) ? "\(n.doubleValue)" : "\(n.int64Value)" }
        return "\(v)"
    }

    // MARK: LocalBackend

    func voice(_ text: String) -> Data? { voices.voice(text) }

    func voice(_ text: String, voice: String?) -> Data? { voices.voice(text, voice: voice ?? VoiceBank.defaultVoice) }

    func get(_ path: String, _ query: [String: String]) async throws -> Any {
        // parse_qs drops blank values, so a blank parameter reads as absent
        func q(_ k: String) -> String? {
            guard let v = query[k], !v.isEmpty else { return nil }
            return v
        }
        func int(_ s: String) throws -> Int {
            guard let v = Py.parseInt(s) else { throw LocalAPIError(500, "invalid literal for int() with base 10: \(Py.repr(s))") }
            return v
        }
        let now = clock()

        switch path {
        case "/api/status":
            return [
                "asr": hub.status(),
                "tts": ["engine": "bundled", "status": "ready"],
                "judge_model": LocalAPI.judgeModel,
                "reviews_today": store.reviewsToday(),
                "daily_review_cap": SRS.dailyReviewCap,
                "settings": store.getSettings(),
            ] as [String: Any]

        case "/api/scenes":
            let cards = store.getAllCards()
            let passes = store.itemPasses()
            let L = learner()
            let done = store.getStageCompletions()
            return library.all.map { s -> [String: Any] in
                let focus = Pacing.lessonFocus(s, stageDone: done, requested: nil)
                let prodIds = s.prodChunks.compactMap { $0["chunk_id"] as? String }
                let practised = prodIds.filter { (cards[SRSCardKey($0, "p")]?.reps ?? 0) > 0 }.count
                let due = prodIds.filter { cid in cards[SRSCardKey(cid, "p")].map { $0.reps > 0 && now >= $0.due } ?? false }.count
                return [
                    "key": s.key,
                    "icon": s.icon,
                    "title": s.brief["title"] ?? NSNull(),
                    "level": s.brief["learner_level"] ?? NSNull(),
                    "setting": s.brief["setting"] ?? NSNull(),
                    "goals": s.brief["learner_goals"] ?? NSNull(),
                    "items_total": s.curriculumItems.count,
                    "items_passed": s.curriculumItems.filter { (passes[SRS.id($0)] ?? 0) > 0 }.count,
                    "practised_chunks": practised,
                    "total_chunks": prodIds.count,
                    "due_count": due,
                    "micro_drill_count": store.getMicroDrills(s.key).count,
                    // The lesson roadmap ([] for a scene without lessons)
                    "lessons": Pacing.lessonRoadmap(s, L, stageDone: done, current: focus.lesson?.id),
                    "active_lesson": Pacing.activeLessonSummary(s, L, focus: focus) ?? NSNull(),
                ]
            }

        case "/api/lesson":
            guard let sc = library.scenes[q("scene") ?? "cafe"] else { throw LocalAPIError(404, "unknown scene") }
            var payload = sc.lessonPayload(store.getAllCards(), library.sharedChunks, store: store, now: now)
            let L = learner()
            let settings = store.getSettings()
            if var chunks = payload["chunks"] as? [String: Any] {
                for (cid, v) in chunks {
                    guard var c = v as? [String: Any], let m = L.metas[cid] else { continue }
                    c["tier_p"] = m.speakable ? L.tier(cid, "p").label : NSNull()
                    c["tier_c"] = L.tier(cid, "c").label
                    c["tier"] = L.tier(cid, m.primaryTrace).label
                    c["complexity"] = m.complexity
                    c["kind"] = m.kind
                    chunks[cid] = c
                }
                payload["chunks"] = chunks
            }
            payload["pacing"] = Pacing.summary(
                sc, L, budgetP: Pacing.budget(settings, "p"), budgetC: Pacing.budget(settings, "c"), cap: Pacing.cap(settings["pace"]))
            // The lesson roadmap: [{"id","number","title","summary","status": completed|current|locked,
            // "chunks_known","chunks_settled","chunks_total","comprehension_done","capstone_done","capstone"}]
            let done = store.getStageCompletions()
            let focus = Pacing.lessonFocus(sc, stageDone: done, requested: q("lesson"))
            payload["lessons"] = Pacing.lessonRoadmap(sc, L, stageDone: done, current: focus.lesson?.id)
            payload["active_lesson"] = Pacing.activeLessonSummary(sc, L, focus: focus) ?? NSNull()
            payload["missions"] = sc.missions
            return payload

        case "/api/session/plan":
            let key = q("scene") ?? "cafe"
            guard let sc = library.scenes[key] else { throw LocalAPIError(404, "unknown scene") }
            let mode = q("mode") ?? "guided"
            let tier = q("tier").flatMap { Py.isDigits($0) ? Int($0) : nil }
            let maxItems = try int(q("max_items") ?? "12")
            return SRS.buildSessionPlan(
                sc.curriculumItems, store.getAllCards(), store.getMicroDrills(key),
                mode: mode, tierFilter: tier, reviewsDoneToday: store.reviewsToday(), maxItems: maxItems, now: now)

        case "/api/feed":
            let key = q("scene") ?? "cafe"
            guard let sc = library.scenes[key] else { throw LocalAPIError(404, "unknown scene") }
            let settings = store.getSettings()
            var input = Pacing.FeedInput(scene: sc, learner: learner())
            input.encountered = store.getEncountered()
            input.microDrills = store.getMicroDrills(key)
            input.stageDone = store.getStageCompletions()
            input.budgetP = Pacing.budget(settings, "p")
            input.budgetC = Pacing.budget(settings, "c")
            input.cap = Pacing.cap(settings["pace"])
            input.introNew = (settings["explainer_new"] as? String) == "before"
            input.introducedToday = store.introducedSince(Calendar.current.startOfDay(for: Date(timeIntervalSince1970: now)).timeIntervalSince1970)
            input.exclude = Set((q("exclude") ?? "").split(separator: ",", omittingEmptySubsequences: true).map(String.init))
            input.batch = try int(q("batch") ?? "0")
            input.n = max(1, min(12, try int(q("n") ?? "6")))
            // Lessons: the one asked for (else the first not completed), and the mission rotation
            input.lessonId = q("lesson")
            input.lastMissionId = (settings["last_mission_id"] as? String).flatMap { $0.isEmpty ? nil : $0 }
            input.stageTimes = store.getStageCompletionTimes()
            let logging = recording(settings)
            input.debug = logging || ProcessInfo.processInfo.environment["HABLA_FEED_DEBUG"] != nil
            let planned = Pacing.buildFeed(input)
            // With intro cards switched off a new chunk's first drill is its introduction; a phrase
            // only ever heard is always introduced that way
            if !planned.introducedNow.isEmpty { introduce(planned.introducedNow) }
            var feed = planned.feed
            let passes = store.itemPasses()
            feed["items_passed"] = sc.curriculumItems.filter { (passes[SRS.id($0)] ?? 0) > 0 }.count
            feed["reviews_today"] = store.reviewsToday()
            if logging, var debug = Py.dict(feed["debug"]) {
                // What the planner cannot see for itself: the settings behind its inputs
                debug["settings"] = Dictionary(uniqueKeysWithValues: ["pace", "challenge", "solo_practice", "explainer_new", "listening", "quiet"].map { ($0, settings[$0] ?? NSNull()) })
                debug["recent_accuracy"] = store.recentAccuracy(Pacing.accuracyWindow) ?? NSNull()
                debug["accuracy_window"] = Pacing.accuracyWindow
                debug["two_solo_drills_below"] = Pacing.strugglingBelow
                debug["reviews_today"] = feed["reviews_today"] ?? NSNull()
                feed["debug"] = debug
                sessionLog?.append("feed", [
                    "query": query, "debug": debug,
                    "activities": Py.array(feed["activities"]).compactMap { Py.dict($0) }.map { a -> [String: Any] in
                        ["aid": a["aid"] ?? NSNull(), "type": a["type"] ?? NSNull(), "reason": a["reason"] ?? NSNull(),
                         "item": Py.dict(a["item"])?["id"] ?? NSNull()]
                    },
                ], commits: false)
            }
            return feed

        case "/api/preview":
            let key = q("scene") ?? "cafe"
            guard let sc = library.scenes[key] else { throw LocalAPIError(404, "unknown scene") }
            let wanted = (q("types") ?? "").split(separator: ",", omittingEmptySubsequences: true).map(String.init)
            return [
                "available": Preview.kinds.filter { Preview.sample($0.key, sc) != nil }
                    .map { ["key": $0.key, "label": $0.label, "note": $0.note] },
                "activities": wanted.compactMap { Preview.sample($0, sc) },
            ]

        default:
            throw LocalAPIError(404, "not found")
        }
    }

    func post(_ path: String, _ body: [String: Any]) async throws -> Any {
        switch path {
        case "/api/transcribe", "/api/transcribe/partial":
            return try await transcribe(body, partial: path == "/api/transcribe/partial")

        case "/api/replay/start":
            // A way into a feed: a new session in the log. in: {"scene", "lesson"?, "kind": "feed"|"test"}
            if recording(store.getSettings()) {
                var meta = body.filter { !($0.value is NSNull) }
                #if os(macOS)
                meta["device"] = "mac"
                #else
                meta["device"] = "phone"
                #endif
                meta["asr_engine"] = hub.activeKey
                sessionLog?.begin(meta)
            }
            return ["ok": true]

        case "/api/replay/record":
            // One answered question, as the app saw it (see SessionLog.swift for the fields). The
            // learner's recording is linked into the session's folder.
            if recording(store.getSettings()) {
                let clip = clips.url(for: Py.dict(body["answer"])?["clip_id"])
                sessionLog?.append("answer", body, clip: clip)
            }
            return ["ok": true]

        case "/api/clip/outcome":
            clips.outcome(LocalAPI.get(body, "clip_id"), ["task", "passed", "expected", "heard"].compactMap { k in
                body.keys.contains(k) ? (k, body[k] as Any) : nil
            })
            return ["ok": true]

        case "/api/grade":
            return try await grade(body)

        case "/api/srs/penalty":
            let sceneKey = try LocalAPI.require(body, "scene")
            let itemId = LocalAPI.get(body, "item", default: "")
            let trace = (LocalAPI.get(body, "trace", default: "p") as? String) ?? "p"
            let codes = Py.strings(LocalAPI.get(body, "codes"))
            let loadW = Py.number(LocalAPI.get(body, "load_weight", default: 1.0)) ?? 1.0
            let reason = LocalAPI.get(body, "reason") as? String
            let sc = library.scenes[LocalAPI.text(sceneKey)]
            let item = (itemId as? String).flatMap { id in try? sc?.getItemVariant(id, LocalAPI.get(body, "variant_id") as? String) }
            // A coupled item missed for not understanding the character: the listening is at
            // fault, not the speaking ("p" is left alone)
            let compMiss = reason == "comprehension_mismatch" && item.map { SRS.kind($0) == "prod" && LessonScene.isCoupled($0) } == true
            let rec = recording(store.getSettings()) ? item.map { replayState(sc, $0) } : nil
            let updates = compMiss
                ? store.applyReview(Py.strings(item?["cue_codes"]), "c", SRS.again, loadWeight: loadW)
                : store.applyReview(codes, trace, SRS.again, loadWeight: loadW)
            store.logAttempt(LocalAPI.text(sceneKey), LocalAPI.text(itemId), compMiss || trace != "p" ? "comp" : "prod", "red")
            var out: [String: Any] = ["updated": updates.count]
            if let sc, let item {
                let transcript = LocalAPI.get(body, "transcript") as? String
                let task = LocalAPI.get(body, "task") as? String
                out["repair"] = (compMiss
                    ? missedComprehension(sc, item, task: task, loadWeight: loadW)
                    : missed(sc, item, trace: trace, transcript: transcript, task: task, loadWeight: loadW)) ?? NSNull()
                if compMiss { out["trace"] = "c" }
            }
            if let rec, let item {
                let after = replayState(sc, item)
                out["replay"] = [
                    "budget_before": rec["budget"] ?? NSNull(), "budget_after": after["budget"] ?? NSNull(),
                    "chunks_before": rec["chunks"] ?? NSNull(), "chunks_after": after["chunks"] ?? NSNull(),
                    "fsrs_again": updates.map { ["node_id": $0.nodeId, "trace": $0.trace, "stability": $0.stability, "state": $0.state] as [String: Any] },
                ] as [String: Any]
            }
            return out

        case "/api/roleplay/start":
            return try await roleplayStart(body)

        case "/api/roleplay/abandon":
            return try roleplayAbandon(body)

        case "/api/roleplay/step":
            let r = try await roleplayStep(body)
            clips.outcome(LocalAPI.get(body, "clip_id"), [
                ("task", "conversation"), ("session", body["session"] ?? NSNull()),
                ("transcript", LocalAPI.get(body, "transcript", default: "") ?? NSNull()),
                ("status", r["status"] ?? NSNull()),
                ("picked", Py.dict(r["debug"])?["picked"] ?? NSNull()),
            ])
            return r

        case "/api/settings":
            if body.keys.contains("asr_engine") {
                let wanted = body["asr_engine"]
                guard let key = wanted as? String, knownEngines().contains(key) else {
                    throw LocalAPIError(400, "unknown speech model")
                }
                do {
                    try hub.switchTo(key)  // unloads the current model before the new one starts loading
                } catch {
                    throw LocalAPIError(502, error.localizedDescription)
                }
            }
            return store.updateSettings(body)

        case "/api/intro/seen":
            introduce(Py.strings(LocalAPI.get(body, "chunks")))
            return ["ok": true]

        case "/api/stage/done":
            let sc = try LocalAPI.require(body, "scene")
            let st = try LocalAPI.require(body, "stage")
            store.markStageDone(LocalAPI.text(sc), LocalAPI.text(st))
            stageCompleted(LocalAPI.text(sc), LocalAPI.text(st))
            return ["ok": true]

        case "/api/progress/reset":
            store.resetProgress()
            return ["ok": true]

        default:
            throw LocalAPIError(404, "not found")
        }
    }

    // MARK: body helpers (Python dict semantics: .get → nil for absent or null, [] → KeyError)

    static func get(_ body: [String: Any], _ k: String, default d: Any? = nil) -> Any? {
        guard let v = body[k] else { return d }
        return v is NSNull ? nil : v
    }

    static func require(_ body: [String: Any], _ k: String) throws -> Any {
        guard let v = body[k] else { throw LocalAPIError.missing(k) }
        return v
    }

    static func text(_ v: Any?) -> String {
        if let s = v as? String { return s }
        return repr(v)
    }

    /// Session replay is on: there is a log to write to and the learner has not switched it off.
    private func recording(_ settings: [String: Any]) -> Bool {
        sessionLog != nil && Py.truthy(settings["session_replay"] ?? true)
    }

    /// Session replay: the budgets and the state of every phrase of `item` (said and heard), now.
    private func replayState(_ sc: LessonScene?, _ item: [String: Any]) -> [String: Any] {
        let settings = store.getSettings()
        let L = learner()
        var ids: [String] = []
        for cid in SRS.chunkIds(item) + Py.strings(item["cue_chunks"]) + Py.strings(item["heard_chunks"]) + LessonScene.compChunks(item)
        where L.metas[cid] != nil && !ids.contains(cid) { ids.append(cid) }
        return [
            "budget": ["p": Pacing.budget(settings, "p"), "c": Pacing.budget(settings, "c")] as [String: Any],
            "chunks": ids.map { Pacing.chunkDebug(L, $0) },
        ]
    }

    private func knownEngines() -> [String] {
        let keys = Py.array(hub.status()["available"]).compactMap { Py.dict($0)?["key"] as? String }
        return keys.isEmpty ? ["qwen", "lfm"] : keys
    }

    private static func decodeAudio(_ v: Any) throws -> Data {
        guard let s = v as? String, let data = Data(base64Encoded: s, options: .ignoreUnknownCharacters) else {
            throw LocalAPIError(502, "The recording could not be decoded.")
        }
        return data
    }

    // MARK: speech

    private func transcribe(_ body: [String: Any], partial: Bool) async throws -> [String: Any] {
        let settings = store.getSettings()
        let marginRaw: Any? = body.keys.contains("margin") ? LocalAPI.get(body, "margin") : (settings["asr_margin"] ?? 6.0)
        var expected: [String]? = LocalAPI.get(body, "expected").map { Py.strings($0) }
        var confusables: [String]? = LocalAPI.get(body, "confusables").map { Py.strings($0) }
        var boost: [String]? = LocalAPI.get(body, "boost_phrases").map { Py.strings($0) }
        var homophones: [[String]]? = nil
        let lead = Py.number(LocalAPI.get(body, "lead", default: 0.0)) ?? 0.0
        var lang: String? = (LocalAPI.get(body, "lang") as? String).flatMap { ["es", "en"].contains($0) ? $0 : nil }

        if Py.truthy(LocalAPI.get(body, "scene")) && Py.truthy(LocalAPI.get(body, "item_id")) {
            let sc = try scene(body["scene"])
            guard let itemId = body["item_id"] as? String else { throw LocalAPIError(400, "missing or unknown: \(LocalAPI.repr(body["item_id"]))") }
            let variant = LocalAPI.get(body, "variant_id") as? String
            let ctx = try sc.steeringForItem(itemId, variant)
            lang = SRS.kind(try sc.getItemVariant(itemId, variant)) == "prod" ? "es" : "en"
            expected = Py.strings(ctx["expected"])
            confusables = Py.strings(ctx["confusables"])
            boost = Py.strings(ctx["boost_phrases"])
            homophones = ctx["homophone_pairs"] as? [[String]]
        } else if let sid = LocalAPI.get(body, "session") as? String, !sid.isEmpty, let ctx = conversation(sid)?.steering {
            lang = "es"
            expected = Py.strings(ctx["expected"])
            confusables = Py.strings(ctx["confusables"])
            boost = Py.strings(ctx["boost_phrases"])
            homophones = Py.array(ctx["homophone_pairs"]).map { Py.strings($0) }
        }
        if !Py.truthy(settings["asr_lang_lock"] ?? true) { lang = nil }

        let audioField = try LocalAPI.require(body, "audio")
        let wav = try LocalAPI.decodeAudio(audioField)

        if partial {
            var opts = ASROptions()
            opts.lang = lang
            opts.expected = expected
            opts.homophonePairs = homophones
            opts.margin = Py.number(marginRaw)
            return try await hub.transcribePartial(wav, opts)
        }

        var opts = ASROptions()
        opts.expected = expected
        opts.confusables = confusables
        opts.boostPhrases = boost
        opts.homophonePairs = homophones
        opts.margin = Py.number(marginRaw)
        opts.lead = lead
        opts.enableBoost = Py.truthy(body.keys.contains("enable_boost") ? body["enable_boost"] : true)
        opts.lang = lang
        var res = try await hub.transcribe(wav, opts)

        // Keep every recording (with what was expected and what was heard) for later evals
        let task: [(String, Any)] = ["scene", "item_id", "variant_id", "session", "intro_chunk"].compactMap { k in
            Py.truthy(body[k]) ? (k, body[k]!) : nil
        }
        let engine = res.keys.contains("engine") ? LocalAPI.text(res["engine"]) : hub.activeKey
        let clipId = clips.save(
            wav: wav, engine: engine, kind: (body["kind"] as? String) == "settle" ? "settle" : "final",
            lang: lang, task: task, expected: expected, result: res)
        res["clip_id"] = clipId ?? NSNull()
        return res
    }

    // MARK: drill grading (Stage A)

    private func noSpeechResult(_ item: [String: Any]) -> [String: Any] {
        [
            "verdict": "red", "reason": "no_speech", "partial": false, "failed": [Any](), "meaning": [String: Any](),
            "expected_chunks": [Any](), "alternate_chunks": [Any](), "target": LessonScene.target(item),
            "fsrs_updates": [Any](), "cached": false, "ms": 0, "cost": 0.0,
        ]
    }

    private func grade(_ body: [String: Any]) async throws -> [String: Any] {
        let sc = try scene(try LocalAPI.require(body, "scene"))
        let itemField = try LocalAPI.require(body, "item")
        guard let itemId = itemField as? String else { throw LocalAPIError(400, "missing or unknown: \(LocalAPI.repr(itemField))") }
        let variantId = LocalAPI.get(body, "variant_id") as? String
        let transcriptAny = LocalAPI.get(body, "transcript", default: "")
        let transcript = transcriptAny as? String
        let onsetMs = Py.number(LocalAPI.get(body, "onset_ms"))
        let quiet = Py.truthy(LocalAPI.get(body, "quiet", default: false))
        let asrSteered = Py.truthy(LocalAPI.get(body, "asr_steered", default: false))
        let asrGap = Py.number(LocalAPI.get(body, "asr_gap"))
        let commit = Py.truthy(body.keys.contains("commit_srs") ? body["commit_srs"] : true)
        let usedReplay = Py.truthy(LocalAPI.get(body, "used_replay", default: false))
        let hinted = Py.int(LocalAPI.get(body, "hinted", default: 0)) ?? 0

        let item = try sc.getItemVariant(itemId, variantId)
        // Session replay: how the answer was judged, and what the grade did to the schedule
        let logging = recording(store.getSettings())
        let before = logging ? replayState(sc, item) : nil
        var judge: [String: Any] = [:]
        var g: [String: Any]
        if LessonText.norm(transcript).isEmpty {
            g = noSpeechResult(item)
            judge = ["called": false, "path": "no_speech", "note": "Nothing was heard: not graded, nothing sent to the judge."]
        } else {
            var req: [String: Any] = ["scene": sc.key, "item": itemId, "transcript": transcript ?? ""]
            if let variantId { req["variant_id"] = variantId }
            if usedReplay { req["used_replay"] = true }
            if hinted > 0 { req["hinted"] = hinted }
            var result: [String: Any]
            if let exact = LocalAPI.exactGrade(sc, item, transcript) {
                // Word for word an authored answer: no judge needed (instant, and works offline)
                result = exact
                judge = [
                    "called": false, "path": "exact_on_device",
                    "note": "The transcript matched an authored answer word for word: graded on the device, nothing sent to the cloud judge.",
                ]
            } else {
                // The cloud is asked for the exact judge request and its raw reply ("judge_debug")
                if logging { req["debug"] = true }
                do {
                    result = try await cloud.post("/v1/grade", req)
                    let sent = result.removeValue(forKey: "judge_debug")
                    judge = ["called": true, "path": "cloud", "request_to_cloud": req, "model": LocalAPI.judgeModel]
                    if let sent = Py.dict(sent) {
                        judge["cloud"] = sent
                        // The cloud may answer from its own cache, or match an authored answer itself
                        if let called = Py.bool(sent["called"]) { judge["called"] = called }
                    } else if logging {
                        judge["note"] = "The cloud service did not return the judge's prompt (it predates the debug field)."
                    }
                } catch is CancellationError {
                    throw CancellationError()
                } catch {
                    // A cloud that predates mini-roleplays and comprehension questions does not know
                    // their items: grade those here rather than fail the activity
                    guard sc.syntheticItemIds.contains(itemId) else { throw LocalAPIError(502, error.localizedDescription) }
                    result = LocalAPI.localGrade(sc, item, transcript)
                    judge = [
                        "called": false, "path": "on_device_fallback", "request_to_cloud": req,
                        "note": "The cloud could not grade this (\(error.localizedDescription)): graded on the device by matching phrases, without the judge.",
                    ]
                }
            }
            g = commitGrade(
                sc, itemId, item, result, onsetMs: onsetMs, quiet: quiet, asrSteered: asrSteered, asrGap: asrGap, commit: commit,
                task: LocalAPI.get(body, "task") as? String, transcript: transcript, usedReplay: usedReplay, hinted: hinted)
        }
        clips.outcome(LocalAPI.get(body, "clip_id"), [
            ("task", "drill"), ("scene", body["scene"] ?? NSNull()), ("item", itemField),
            ("transcript", transcriptAny ?? NSNull()), ("verdict", g["verdict"] ?? NSNull()), ("reason", g["reason"] ?? NSNull()),
            ("exact", g["exact"] ?? NSNull()), ("target", g["target"] ?? NSNull()),
        ])
        if logging, let before {
            let after = replayState(sc, item)
            g["replay"] = [
                "judge": judge, "committed": commit,
                "budget_before": before["budget"] ?? NSNull(), "budget_after": after["budget"] ?? NSNull(),
                "chunks_before": before["chunks"] ?? NSNull(), "chunks_after": after["chunks"] ?? NSNull(),
            ] as [String: Any]
        }
        return g
    }

    /// grade_drill's word-for-word path (app/server.py): a transcript that is one of the item's
    /// authored answers is green without asking the judge. Nil when it is not an exact match.
    static func exactGrade(_ sc: LessonScene, _ item: [String: Any], _ transcript: String?) -> [String: Any]? {
        let normalized = LessonText.norm(transcript)
        guard !normalized.isEmpty, sc.acceptedAnswers(item).contains(where: { LessonText.norm($0) == normalized }) else { return nil }
        let prod = SRS.kind(item) == "prod"
        var codes = prod ? SRS.meaningCodes(item) : []
        var expected: [String] = []
        var alternate: [String] = []
        if prod {
            let own = SRS.chunkIds(item)
            for cid in sc.matchChunks(transcript, onlyCodes: Set(codes), allowFuzzy: false) {
                if own.contains(cid) { expected.append(cid) } else { alternate.append(cid) }
            }
            // A shorter accepted answer ("Mediano" for "Mediano, por favor") only earns the meanings it contains
            let said = Set(sc.codesFor(expected + alternate))
            if normalized != LessonText.norm(item["target_es"] as? String) && !said.isEmpty { codes = codes.filter(said.contains) }
        }
        var meaning: [String: Any] = [:]
        for c in codes { meaning[c] = ["p": 1.0, "pass": true, "description": sc.meaning[c]?["description"] ?? NSNull()] as [String: Any] }
        var out: [String: Any] = [
            "verdict": "green", "reason": NSNull(), "partial": false, "exact": true, "same_meaning": 1.0, "right_lang": 1.0,
            "grammar": prod ? 2.0 as Any : NSNull(), "meaning": meaning, "failed": [Any](), "expected_chunks": expected,
            "alternate_chunks": alternate, "target": LessonScene.target(item), "ms": 0, "cost": 0.0, "cached": false,
        ]
        // An authored answer to a coupled item addresses what the character said
        if prod && LessonScene.isCoupled(item) {
            coupledFields(&out, sc, item, addressed: true, choice: nil, prodVerdict: "green")
        }
        return out
    }

    /// The slot a coupled item's answer should address (CONTRACT §2.1 `stimulus_check.expected_slot`).
    static func expectedSlot(_ item: [String: Any]) -> String {
        let check = Py.dict(item["stimulus_check"]) ?? [:]
        if let s = check["expected_slot"] as? String, !s.isEmpty { return s }
        if let m = Py.bool(check["is_match"] ?? item["is_match"]) { return m ? "confirmed" : "correct_mismatch" }
        return "addressed"
    }

    /// Adds the coupled-item fields of CONTRACT §3.1 to a grade.
    static func coupledFields(_ g: inout [String: Any], _ sc: LessonScene, _ item: [String: Any], addressed: Bool, choice: String?, prodVerdict: String) {
        let expected = expectedSlot(item)
        g["coupled"] = true
        g["addressed_stimulus"] = [
            "pass": addressed, "choice": choice ?? (addressed ? expected : "off_topic"), "p": addressed ? 1.0 : 0.0, "expected": expected,
        ] as [String: Any]
        g["comp_verdict"] = addressed ? "green" : "red"
        g["prod_verdict"] = prodVerdict
        g["comp_chunks"] = LessonScene.compChunks(item).filter { sc.chunks[$0] != nil }
        g["comp_codes"] = Py.strings(item["cue_codes"])
    }

    private static let answerStopWords: Set<String> = [
        "a", "an", "the", "they", "he", "she", "it", "i", "you", "is", "was", "are", "were", "to", "of", "and", "for",
        "with", "some", "his", "her", "their", "that", "this", "just", "please",
    ]

    /// A judge-free grade for a mini-roleplay turn or a comprehension question, used only when the
    /// cloud cannot grade it. A turn passes when it contains an accepted answer or every phrase of
    /// it (most of them: "nearly"); an answer to a question when it has most of the key words of
    /// an accepted answer.
    static func localGrade(_ sc: LessonScene, _ item: [String: Any], _ transcript: String?) -> [String: Any] {
        let text = LessonText.norm(transcript)
        let prod = SRS.kind(item) == "prod"
        let accepted = sc.acceptedAnswers(item).map { LessonText.norm($0) }.filter { !$0.isEmpty }
        var verdict = "red"
        var expected: [String] = []
        var meaning: [String: Any] = [:]
        var failed: [String] = []
        if prod {
            let ids = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
            let found = Set(sc.matchChunks(transcript, allowFuzzy: true))
            expected = ids.filter { cid in
                if found.contains(cid) { return true }
                let fixed = LessonText.norm(LessonText.splitSlots(sc.metas[cid]?.text ?? "").enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined(separator: " "))
                return !fixed.isEmpty && LessonText.fuzzyPhrasePresent(fixed, text)
            }
            if accepted.contains(where: { LessonText.fuzzyPhrasePresent($0, text) }) || (!ids.isEmpty && expected.count == ids.count) {
                verdict = "green"
                expected = ids
            } else if !ids.isEmpty && Double(expected.count) >= 0.5 * Double(ids.count) {
                verdict = "yellow"
            }
            let said = Set(sc.codesFor(expected))
            for c in SRS.meaningCodes(item) {
                let pass = verdict == "green" || said.contains(c)
                meaning[c] = ["p": pass ? 1.0 : 0.0, "pass": pass, "description": sc.meaning[c]?["description"] ?? NSNull()] as [String: Any]
                if !pass && verdict == "yellow" { failed.append(c) }
            }
        } else {
            let words = Set(text.split(separator: " ").map(String.init)).subtracting(answerStopWords)
            let overlap = accepted.map { a -> Double in
                let key = Set(a.split(separator: " ").map(String.init)).subtracting(answerStopWords)
                return key.isEmpty ? 0 : Double(key.intersection(words).count) / Double(key.count)
            }.max() ?? 0
            verdict = overlap >= 0.6 ? "green" : "red"
        }
        var out: [String: Any] = [
            "verdict": verdict, "reason": verdict == "red" ? "meaning" as Any : NSNull(), "partial": verdict == "yellow",
            "exact": false, "meaning": meaning, "failed": failed, "expected_chunks": expected, "alternate_chunks": [Any](),
            "target": LessonScene.target(item), "ms": 0, "cost": 0.0, "cached": false, "local": true,
        ]
        if prod && LessonScene.isCoupled(item) {
            // Without the judge: an answer that uses none of the item's phrases did not address
            // what the character said; one that uses some of them did, however well it was said.
            // A fact check turns on its mismatch: the expected detail must be there, the misheard
            // one must not be accepted.
            let mismatch = Py.strings(Py.dict(item["stimulus_check"])?["mismatch_chunks"] ?? item["mismatch_chunks"])
            let found = Set(sc.matchChunks(transcript, allowFuzzy: true))
            var addressed = verdict != "red" || !expected.isEmpty
            if mismatch.count == 2 && sc.chunks[mismatch[1]] != nil {
                let saysExpected = found.contains(mismatch[1]) || expected.contains(mismatch[1])
                let saysHeard = found.contains(mismatch[0]) && !saysExpected
                if saysHeard || (verdict == "red" && !saysExpected) { addressed = false }
            }
            if !addressed {
                out["verdict"] = "red"
                out["reason"] = "comprehension_mismatch"
                out["partial"] = false
            }
            coupledFields(&out, sc, item, addressed: addressed, choice: nil, prodVerdict: addressed ? verdict : "red")
        }
        return out
    }

    /// grade_drill's credit matrix: FSRS-6 only on green/yellow (red waits for the learner to confirm).
    func commitGrade(
        _ sc: LessonScene, _ itemId: String, _ item: [String: Any], _ cloudResult: [String: Any],
        onsetMs: Double?, quiet: Bool, asrSteered: Bool, asrGap: Double?, commit: Bool,
        task: String? = nil, transcript: String? = nil, usedReplay: Bool = false, hinted: Int = 0
    ) -> [String: Any] {
        var result = cloudResult
        result.removeValue(forKey: "fsrs_updates")
        let verdict = (result["verdict"] as? String) ?? "red"
        var updates: [SRSCard] = []

        // A coupled item (CONTRACT §3.1) is two skills at once: understanding the character's line
        // ("c") and answering it ("p"). A cloud that predates them sends neither verdict: a pass
        // understood the line, a "comprehension_mismatch" did not, any other miss says nothing.
        let coupled = SRS.kind(item) == "prod" && LessonScene.isCoupled(item)
        var compVerdict: String?
        if coupled {
            let reason = result["reason"] as? String
            compVerdict = (result["comp_verdict"] as? String)
                ?? (verdict != "red" ? "green" : (reason == "comprehension_mismatch" ? "red" : nil))
            result["coupled"] = true
            if result["comp_verdict"] == nil { result["comp_verdict"] = compVerdict ?? NSNull() }
            if result["prod_verdict"] == nil { result["prod_verdict"] = compVerdict == "red" ? NSNull() : verdict }
            if result["comp_chunks"] == nil { result["comp_chunks"] = LessonScene.compChunks(item).filter { sc.chunks[$0] != nil } }
            if result["comp_codes"] == nil { result["comp_codes"] = Py.strings(item["cue_codes"]) }
        }
        let beforeAll = learner()

        if commit && coupled && compVerdict == "green" && !usedReplay && hinted <= 0 {
            // Understood on the first, unaided listen: "c" credit for the line, even when the
            // answer itself missed. Only phrases already met are credited (as in a conversation):
            // a variant followed through a meaning the learner knows is not introduced by it.
            let heard = Py.strings(result["comp_chunks"]).filter { sc.chunks[$0] != nil }
            let known = heard.filter { beforeAll.known($0, "c") }
            let codes = Py.strings(result["comp_codes"])
            let complexity = min(3, max(1, heard.count))
            let loadW = (SRS.loadWeight(complexity: complexity) ?? 1.0) * (quiet ? 0.5 : 1.0)
            updates += store.applyReview(codes, "c", SRS.good, loadWeight: loadW)
            updates += store.applyReview(known, "c", SRS.good, loadWeight: loadW)
            creditChunks(known, "c", weight: quiet ? 0.5 : 1.0, sentence: known.count >= 2, conversation: false)
            let cue = Py.strings(item["cue_chunks"]).filter { sc.chunks[$0] != nil }
            let loadC = beforeAll.load(cue, "c", factor: Pacing.listen)
            let settlingC = cue.contains { beforeAll.fresh($0, "c") }
            let budgetC = settlingC
                ? Pacing.budget(store.getSettings(), "c")
                : retune("c", load: loadC, outcome: quiet ? .slow : .clean, scene: sc.key, item: itemId, task: "listen")
            result["pacing_c"] = ["load": Py.round(loadC, 2), "budget": budgetC] as [String: Any]
        }

        if commit && verdict != "red" {
            let prod = SRS.kind(item) == "prod"
            let trace = prod ? "p" : "c"
            let chunkIds = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
            let taskName = task ?? (prod ? "translate" : "listen")
            // The activity's load as the learner met it, before this answer changes anything
            let before = learner()
            let load = before.load(chunkIds, trace, factor: Pacing.factor(taskName))
            // A new chunk's first drills are outside the budget, so they do not move it
            let settling = chunkIds.contains { before.fresh($0, trace) }
            // Lesson items carry their authored complexity; generated drills are weighed by their chunks
            let complexity = SRS.tierOrNil(item) == 0 ? min(3, max(1, chunkIds.count)) : SRS.complexity(item)
            let loadW = (SRS.loadWeight(complexity: complexity) ?? 1.0) * (quiet ? 0.5 : 1.0)
            let thresh = SRS.onsetThresholdMs(complexity: complexity) ?? 2500
            let rating = SRS.ratingFromGrade(verdict, onsetMs: onsetMs, thresholdMs: thresh, partial: Py.truthy(result["partial"]))
            var credited: [String] = []
            if SRS.kind(item) == "prod" {
                // Meaning codes in the order grade_drill built them (the item's own order)
                let meaning = Py.dict(result["meaning"]) ?? [:]
                let own = SRS.meaningCodes(item)
                let order = own.filter { meaning[$0] != nil } + meaning.keys.filter { !own.contains($0) }.sorted()
                let passedM = order.filter { Py.truthy(Py.dict(meaning[$0])?["pass"]) }
                updates += store.applyReview(passedM, "p", rating, loadWeight: loadW, onsetMs: onsetMs)
                // The chunks the judge matched, plus the item's own chunks the learner can be heard saying
                var matchedF = Py.strings(result["expected_chunks"]) + Py.strings(result["alternate_chunks"])
                let said = saidChunks(sc, chunkIds, transcript, whole: LessonScene.target(item))
                for cid in chunkIds where !matchedF.contains(cid) && (said.contains(cid) || chunkIds.count == 1) { matchedF.append(cid) }
                // (a phrase the learner comes out with before it was introduced is credited like any
                // other: they have shown they know it, so it gets no intro card)
                updates += store.applyReview(matchedF, "p", rating, loadWeight: loadW, onsetMs: onsetMs)
                let failed = Py.strings(result["failed"])
                if !failed.isEmpty { updates += store.applyReview(failed, "p", SRS.again, loadWeight: loadW) }
                if !matchedF.isEmpty { store.clearMicroDrills(sc.key, matchedF) }
                credited = matchedF.filter { sc.chunks[$0] != nil }
            } else {
                updates += store.applyReview(SRS.meaningCodes(item), "c", rating, loadWeight: loadW)
                updates += store.applyReview(SRS.chunkIds(item), "c", rating, loadWeight: loadW)
                credited = chunkIds
            }
            store.logAttempt(sc.key, itemId, SRS.kind(item), verdict, onsetMs: onsetMs, asrSteered: asrSteered, asrGap: asrGap)

            // Tiers and the budget
            let weight = (verdict == "green" ? 1.0 : 0.5) * (quiet ? 0.5 : 1.0)
            // A turn of a scripted roleplay is said in a conversation
            creditChunks(credited, trace, weight: weight, sentence: chunkIds.count >= 2, conversation: taskName == "mini_roleplay")
            // What the character said to get this answer (a reply's cue, an exchange turn's line)
            // was followed well enough to answer it: a half credit for hearing each phrase already met
            if prod && !coupled {
                var heard = Py.strings(item["heard_chunks"])
                if taskName == "reply", let cue = sc.replyCues[itemId] { heard += Py.strings(cue["chunk_ids"]) }
                let met = heard.filter { sc.chunks[$0] != nil && before.known($0, "c") && !credited.contains($0) }
                creditChunks(met, "c", weight: 0.5 * weight, sentence: true, conversation: taskName == "mini_roleplay")
            }
            let outcome: Pacing.Outcome = verdict != "green" ? .nearly : (quiet || rating == SRS.hard ? .slow : .clean)
            let budget = settling
                ? Pacing.budget(store.getSettings(), trace)
                : retune(trace, load: load, outcome: outcome, scene: sc.key, item: itemId, task: taskName)
            result["pacing"] = ["load": Py.round(load, 2), "budget": budget] as [String: Any]
        }
        let now = clock()
        result["fsrs_updates"] = updates.map { u -> [String: Any] in
            let m = SRS.cardMastery(u, now: now)
            return [
                "node_id": u.nodeId, "trace": u.trace, "stability": u.stability, "state": u.state,
                "mastery": m["score"] ?? 0, "automaticity_capped": m["automaticity_capped"] ?? false,
            ]
        }
        return result
    }

    // MARK: pacing (tiers and the budget; see Pacing.swift)

    private let pacingLock = NSLock()
    private var pacingReady = false
    private var metasStorage: [String: ChunkMeta]?
    private var framesStorage: [String: [String]]?
    private var drillableStorage: Set<String>?

    private var allDrillable: Set<String> {
        let scenes = library.all
        pacingLock.lock()
        defer { pacingLock.unlock() }
        if let d = drillableStorage { return d }
        var d = Set<String>()
        for sc in scenes { d.formUnion(sc.recipeChunks) }
        drillableStorage = d
        return d
    }

    private var allFrames: [String: [String]] {
        let metas = allMetas
        pacingLock.lock()
        defer { pacingLock.unlock() }
        if let f = framesStorage { return f }
        let f = Learner.frames(metas)
        framesStorage = f
        return f
    }

    /// Every chunk of every scene (chunk ids are shared across scenes).
    var allMetas: [String: ChunkMeta] {
        pacingLock.lock()
        defer { pacingLock.unlock() }
        if let m = metasStorage { return m }
        var m: [String: ChunkMeta] = [:]
        for sc in library.all { m.merge(sc.metas) { a, _ in a } }
        metasStorage = m
        return m
    }

    /// A learner who practised before tiers existed gets them from their cards, once.
    private func ensurePacing() {
        let metas = allMetas
        pacingLock.lock()
        defer { pacingLock.unlock() }
        if pacingReady { return }
        pacingReady = true
        if (Py.int(store.getSettings()["pacing_v"]) ?? 0) >= 1 { return }
        let cards = store.getAllCards()
        let introduced = store.getIntroduced()
        if store.getChunkStats().isEmpty && (!cards.isEmpty || !introduced.isEmpty) {
            var passed: [String: Int] = [:]
            let passes = store.itemPasses()
            for sc in library.all {
                for (id, n) in passes {
                    guard let it = sc.items[id] else { continue }
                    for cid in SRS.chunkIds(it) { passed[cid] = max(passed[cid] ?? 0, n) }
                }
            }
            store.saveChunkStats(Pacing.bootstrap(cards: cards, introduced: introduced, passedChunks: passed, metas: metas))
        }
        _ = store.updateSettings(["pacing_v": 1])
    }

    func learner() -> Learner {
        ensurePacing()
        let metas = allMetas
        var L = Learner(
            metas: metas, frames: allFrames, drillable: allDrillable, cards: store.getAllCards(), stats: store.getChunkStats(),
            introduced: store.getIntroduced(), now: clock())
        // One drill alone before a new phrase goes into full lines; two when the learner is finding
        // it hard (recent answers under ~90% right) or has asked for two
        L.soloNeed = Pacing.soloNeed(store.getSettings()["solo_practice"], recentAccuracy: store.recentAccuracy(Pacing.accuracyWindow))
        return L
    }

    /// The learner has seen the intro card: the chunk becomes Active.
    private func introduce(_ ids: [String]) {
        ensurePacing()
        store.markIntroduced(ids)
        let stats = store.getChunkStats()
        let metas = allMetas
        let now = clock()
        var rows: [ChunkStat] = []
        for cid in ids {
            guard let m = metas[cid] else { continue }
            for trace in m.speakable ? ["p", "c"] : ["c"] {
                var s = stats[SRSCardKey(cid, trace)] ?? ChunkStat(nodeId: cid, trace: trace)
                if s.tier == .untouched {
                    s.tier = .active
                    s.updatedAt = now
                    rows.append(s)
                }
            }
        }
        store.saveChunkStats(rows)
        store.clearEncountered(ids)
    }

    /// Record a correct use of each chunk (after its FSRS review, so promotion sees the new stability).
    private func creditChunks(_ ids: [String], _ trace: String, weight: Double, sentence: Bool, conversation: Bool) {
        ensurePacing()
        let metas = allMetas
        let real = ids.filter { metas[$0] != nil }
        if real.isEmpty || weight <= 0 { return }
        let cards = store.getAllCards()
        let stats = store.getChunkStats()
        let now = clock()
        var rows: [ChunkStat] = []
        var seen = Set<String>()
        for cid in real where seen.insert(cid).inserted {
            var s = stats[SRSCardKey(cid, trace)] ?? ChunkStat(nodeId: cid, trace: trace)
            Pacing.success(&s, card: cards[SRSCardKey(cid, trace)], weight: weight, sentence: sentence, conversation: conversation, now: now)
            rows.append(s)
        }
        store.saveChunkStats(rows)
    }

    private func drop(_ ids: [String], _ trace: String) {
        ensurePacing()
        let stats = store.getChunkStats()
        let now = clock()
        var rows: [ChunkStat] = []
        var seen = Set<String>()
        for cid in ids where seen.insert(cid).inserted {
            var s = stats[SRSCardKey(cid, trace)] ?? ChunkStat(nodeId: cid, trace: trace)
            Pacing.miss(&s, now: now)
            rows.append(s)
        }
        store.saveChunkStats(rows)
    }

    /// Move the skill's budget after one graded activity; returns the new budget.
    @discardableResult
    private func retune(_ trace: String, load: Double, outcome: Pacing.Outcome, scene: String, item: String, task: String) -> Double {
        let settings = store.getSettings()
        let before = Pacing.budget(settings, trace)
        let after = Pacing.adjust(before, load: load, outcome: outcome, challenge: settings["challenge"])
        if after != before { _ = store.updateSettings([trace == "p" ? "budget_p" : "budget_c": after]) }
        store.logLoad(scene, item, task: task, load: load, budget: before, outcome: "\(outcome)")
        return after
    }

    /// Which of `chunkIds` can be heard in what the learner said.
    private func saidChunks(_ sc: LessonScene, _ chunkIds: [String], _ transcript: String?, whole: String) -> Set<String> {
        let text = LessonText.norm(transcript)
        if text.isEmpty { return [] }
        if text == LessonText.norm(whole) { return Set(chunkIds) }
        var out = Set(sc.matchChunks(transcript, allowFuzzy: true)).intersection(chunkIds)
        for cid in chunkIds where !out.contains(cid) && sc.patterns[cid] == nil {
            let fixed = LessonText.norm(LessonText.splitSlots(sc.metas[cid]?.text ?? "").enumerated().filter { $0.offset % 2 == 0 }.map(\.element).joined(separator: " "))
            if !fixed.isEmpty && LessonText.fuzzyPhrasePresent(fixed, text) { out.insert(cid) }
        }
        return out
    }

    /// A confirmed miss: the chunks at fault drop a tier, the budget comes down, and the weakest
    /// of them comes straight back on its own (the returned activity), if it can.
    private func missed(_ sc: LessonScene, _ item: [String: Any], trace: String, transcript: String?, task: String?, loadWeight: Double) -> [String: Any]? {
        let chunkIds = SRS.chunkIds(item).filter { sc.chunks[$0] != nil }
        if chunkIds.isEmpty { return nil }
        let L = learner()
        let taskName = task ?? (trace == "p" ? "translate" : "listen")
        let load = L.load(chunkIds, trace, factor: Pacing.factor(taskName))
        var blamed: [String] = []
        if trace == "p" {
            let said = saidChunks(sc, chunkIds, transcript, whole: LessonScene.target(item))
            blamed = chunkIds.filter { !said.contains($0) }
        }
        if blamed.isEmpty, let lowest = chunkIds.map({ L.tier($0, trace) }).min() {
            // Nothing points at one chunk: the least practised ones are the likeliest culprits
            blamed = chunkIds.filter { L.tier($0, trace) == lowest }
        }
        let settling = chunkIds.contains { L.fresh($0, trace) }
        store.applyReview(blamed, trace, SRS.again, loadWeight: loadWeight)
        drop(blamed, trace)
        let budget = settling
            ? Pacing.budget(store.getSettings(), trace)
            : retune(trace, load: load, outcome: .missed, scene: sc.key, item: SRS.id(item), task: taskName)
        let plain = L.load(chunkIds, trace, factor: trace == "p" ? Pacing.translate : Pacing.listen)
        return Pacing.repair(sc, learner(), missed: blamed, trace: trace, budget: budget, notItem: SRS.id(item), under: plain)
    }

    /// A confirmed comprehension miss on a coupled item: the phrases the learner had to follow
    /// (a fact check's mismatch pair, else the character's line) take the miss on "c", the
    /// listening budget comes down, and a hear check of one of them comes straight back.
    private func missedComprehension(_ sc: LessonScene, _ item: [String: Any], task: String?, loadWeight: Double) -> [String: Any]? {
        let L = learner()
        let mismatch = Py.strings(Py.dict(item["stimulus_check"])?["mismatch_chunks"] ?? item["mismatch_chunks"])
        let cue = Py.strings(item["cue_chunks"]).filter { sc.chunks[$0] != nil }
        let pool = (mismatch.isEmpty ? cue : mismatch).filter { sc.chunks[$0] != nil }
        let blamed = pool.filter { L.known($0, "c") }
        if blamed.isEmpty && cue.isEmpty { return nil }
        let load = L.load(cue, "c", factor: Pacing.listen)
        let settling = cue.contains { L.fresh($0, "c") }
        store.applyReview(blamed, "c", SRS.again, loadWeight: loadWeight)
        drop(blamed, "c")
        let budget = settling
            ? Pacing.budget(store.getSettings(), "c")
            : retune("c", load: load, outcome: .missed, scene: sc.key, item: SRS.id(item), task: "listen")
        return Pacing.comprehensionRepair(sc, learner(), missed: blamed, budget: budget, notItem: SRS.id(item), under: load + 0.02)
    }

    /// The learner needed help with a line: the least practised known chunks in it drop a tier.
    private func dropWeakest(_ ids: [String], _ trace: String) {
        let L = learner()
        let known = ids.filter { L.metas[$0] != nil && L.known($0, trace) }
        guard let lowest = known.map({ L.tier($0, trace) }).min() else { return }
        drop(known.filter { L.tier($0, trace) == lowest }, trace)
    }

    /// Chunks in the character's line the learner has never been introduced to: they are queued for
    /// an intro card, and returned so the app can show what they mean.
    private func noteNew(_ sc: LessonScene, _ npc: Any?, queue: Bool = true) -> Any? {
        guard var line = npc as? [String: Any] else { return npc }
        let L = learner()
        let fresh = Py.strings(line["chunk_ids"]).filter { sc.metas[$0] != nil && !L.known($0, "c") }
        // Only short phrases go to practice, and no more than two from one line: a whole sentence
        // met once is too much to learn as a chunk. The rest are explained and left to the lesson.
        if queue { store.addEncountered(Array(fresh.filter { sc.metas[$0].map(Pacing.learnableWhenMet) ?? false }.prefix(2))) }
        line["new_chunks"] = fresh.compactMap { cid -> [String: Any]? in
            guard let m = sc.metas[cid], m.slots.isEmpty else { return nil }
            return ["id": cid, "text_es": m.text, "english": m.english]
        }
        return line
    }

    // MARK: roleplay (Stage B)

    private func conversation(_ sid: String) -> Conversation? {
        conversationsLock.lock()
        defer { conversationsLock.unlock() }
        return conversations[sid]
    }

    private func setConversation(_ sid: String, _ c: Conversation?) {
        conversationsLock.lock()
        defer { conversationsLock.unlock() }
        if c != nil && conversations[sid] == nil && conversations.count > 200 { conversations.removeAll() }
        conversations[sid] = c
    }

    private func cloudPost(_ path: String, _ body: [String: Any]) async throws -> [String: Any] {
        do {
            return try await cloud.post(path, body)
        } catch is CancellationError {
            throw CancellationError()
        } catch {
            if LocalAPI.httpStatus(error) == 410 { throw LocalAPIError(410, LocalAPI.expiredMessage) }
            throw LocalAPIError(502, error.localizedDescription)
        }
    }

    /// Best effort: the HTTP status a cloud error carries.
    static func httpStatus(_ error: Error) -> Int? {
        if let e = error as? CloudHTTPStatusError { return e.httpStatus }
        let names: Set<String> = ["status", "statuscode", "httpstatus", "code", "httpcode"]
        let m = Mirror(reflecting: error)
        for c in m.children {
            if let l = c.label?.lowercased(), names.contains(l), let v = c.value as? Int { return v }
        }
        for c in m.children {  // enum payloads, e.g. case http(Int, String)
            if let v = c.value as? Int, (400...599).contains(v) { return v }
            for cc in Mirror(reflecting: c.value).children {
                if let v = cc.value as? Int, (400...599).contains(v) { return v }
            }
        }
        if let e = error as? LocalAPIError { return e.status }
        let ns = error as NSError
        if ns.domain != NSCocoaErrorDomain && ns.domain != NSURLErrorDomain && (400...599).contains(ns.code) { return ns.code }
        return nil
    }

    private func roleplayStart(_ body: [String: Any]) async throws -> [String: Any] {
        let sc = try scene(try LocalAPI.require(body, "scene"))
        let mode = LocalAPI.get(body, "mode", default: "full")
        let cards = store.getAllCards()
        let now = clock()
        var comp: [String: Any] = [:]
        for cid in sc.chunks.keys { comp[cid] = SRS.masteryScore(cards[SRSCardKey(cid, "c")], now: now) }
        let settings = store.getSettings()
        let L = learner()
        let budgetP = Pacing.budget(settings, "p"), budgetC = Pacing.budget(settings, "c")
        let fit = Pacing.conversationFit(sc, mode: "full", L, budgetP: budgetP, budgetC: budgetC)
        // A mission card: the one sent (filled in from the scene's copy), or the one named by "mission_id"
        var mission: [String: Any]?
        if let sent = Py.dict(LocalAPI.get(body, "mission")) {
            var m = sc.mission(sent["id"] as? String) ?? [:]
            m.merge(sent) { _, new in new }
            mission = m
        } else if let mid = LocalAPI.get(body, "mission_id") as? String {
            mission = sc.mission(mid)
        }
        // A micro-exchange (Rung 3): the one sent (filled in from the scene's copy), or the one named
        var mx: [String: Any]?
        if let sent = Py.dict(LocalAPI.get(body, "micro_exchange")) {
            var m = sc.microExchange(sent["id"] as? String) ?? [:]
            m.merge(sent) { _, new in new }
            mx = m
        } else if let id = LocalAPI.get(body, "micro_exchange_id") as? String {
            mx = sc.microExchange(id)
        }
        var req: [String: Any] = [
            "scene": sc.key, "mode": mode ?? NSNull(), "comp_mastery": comp,
            "pacing": Pacing.conversationPacing(sc, L, budgetP: budgetP, budgetC: budgetC, complication: fit.complication),
        ]
        if let mission { req["mission"] = mission }
        if let mx {
            req["micro_exchange"] = mx
            if let id = mx["id"] { req["micro_exchange_id"] = id }
        }
        // Where the conversation starts: the micro-exchange's, with anything sent on top
        var blackboard = Py.dict(mx?["initial_blackboard"]) ?? [:]
        if let sent = Py.dict(LocalAPI.get(body, "initial_blackboard")) { blackboard.merge(sent) { _, new in new } }
        if !blackboard.isEmpty { req["initial_blackboard"] = blackboard }
        var res = try await cloudPost("/v1/roleplay/start", req)
        let steering = Py.dict(res.removeValue(forKey: "steering"))
        res.removeValue(forKey: "credit")
        res["npc"] = noteNew(sc, res["npc"]) ?? NSNull()
        if let mission, res["mission"] == nil { res["mission"] = mission }
        if let mx, res["micro_exchange"] == nil { res["micro_exchange"] = mx }
        if let sid = res["session"] as? String {
            setConversation(sid, Conversation(
                scene: sc.key, mode: (res["mode"] as? String) ?? (mode as? String) ?? "full", steering: steering,
                suggestions: Py.array(res["suggestions"]), goalChecks: Py.array(res["goal_checks"]), routed: 0,
                beat: LocalAPI.beat(res["npc"]), missionId: mission?["id"] as? String,
                microExchangeId: mx?["id"] as? String))
        }
        return res
    }

    /// What finishing a stage also completes: a mission is remembered as the last one played (so
    /// the next open roleplay is a different one) and completes the lesson it is the capstone of;
    /// a scripted roleplay completes its lesson once every one of the lesson's scripts is done.
    private func stageCompleted(_ sceneKey: String, _ stage: String) {
        guard let sc = library.scenes[sceneKey] else { return }
        if stage.hasPrefix("mission:") {
            let mid = String(stage.dropFirst("mission:".count))
            _ = store.updateSettings(["last_mission_id": mid])
            if let l = sc.lessonCompleted(byMission: mid) { store.markStageDone(sceneKey, "lesson:\(l.id)") }
        } else if stage.hasPrefix("rail:") {
            let rid = String(stage.dropFirst("rail:".count))
            guard let l = sc.lessonCompleted(byRail: rid) else { return }
            let done = store.getStageCompletions()
            let rails = l.railOrder.filter { sc.miniRoleplays[$0] != nil }
            if rails.allSatisfy({ done["\(sceneKey):rail:\($0)"] ?? false }) { store.markStageDone(sceneKey, "lesson:\(l.id)") }
        }
    }

    private func roleplayStep(_ body: [String: Any]) async throws -> [String: Any] {
        let sidAny = try LocalAPI.require(body, "session")
        let sid = LocalAPI.text(sidAny)
        let transcript = LocalAPI.get(body, "transcript", default: "") as? String
        let onsetMs = Py.number(LocalAPI.get(body, "onset_ms"))
        let rungAny = LocalAPI.get(body, "rung", default: 0)
        guard let rung = Py.int(rungAny) ?? (rungAny as? String).flatMap(Py.parseInt) else {
            throw LocalAPIError(502, "int() argument must be a string, a bytes-like object or a real number, not 'NoneType'")
        }
        let quiet = Py.truthy(LocalAPI.get(body, "quiet", default: false))
        let known = conversation(sid)

        if LessonText.norm(transcript).isEmpty, let known {
            return [
                "status": "NO_SPEECH",
                "npc": LocalAPI.fallbackNPC,
                "fallback": true,
                "finished": false,
                "suggestions": known.suggestions,
                "goal_checks": known.goalChecks,
                "learner_chunks": [Any](),
                "micro_drills_added": [Any](),
                "debug": [String: Any](),
            ]
        }

        let res: [String: Any]
        do {
            res = try await cloudPost("/v1/roleplay/step", ["session": sid, "transcript": transcript ?? "", "rung": rung])
        } catch let e as LocalAPIError where e.status == 410 {
            setConversation(sid, nil)
            throw e
        }
        let status = res["status"] as? String
        var out = res
        out.removeValue(forKey: "steering")
        out.removeValue(forKey: "credit")
        if status == "NO_SPEECH" { return out }

        let credit = Py.dict(res["credit"]) ?? [:]
        let routed = credit["routed"].map { Py.truthy($0) } ?? (status == "ROUTED")
        let picked: Any? = credit.keys.contains("picked") ? credit["picked"] : Py.dict(res["debug"])?["picked"]
        let sceneKey = (credit["scene"] as? String) ?? known?.scene ?? ""
        let sc = library.scenes[sceneKey]
        let mode = known?.mode ?? (credit["mode"] as? String) ?? "full"
        let finished = Py.truthy(credit.keys.contains("finished") ? credit["finished"] : res["finished"])
        let prevChunks = Py.strings(credit["prev_npc_chunks"])
        let prevCodes = Py.strings(credit["prev_npc_codes"])
        let tipChunks: [String] = credit.keys.contains("prev_tip_chunks")
            ? Py.strings(credit["prev_tip_chunks"])
            : Py.strings(Py.dict(known?.suggestions.first)?["chunk_ids"])

        // FSRS-6 credit + stuck-ladder micro-drill logging (roleplay_step)
        let loadW = SRS.roleplayLoadWeight * (quiet ? 0.5 : 1.0)
        var learnerChunks: [String] = []
        if routed {
            learnerChunks = credit.keys.contains("learner_chunks") ? Py.strings(credit["learner_chunks"]) : (sc?.matchChunks(transcript, allowFuzzy: true) ?? [])
        }
        var microAdded: [String] = []
        let item = "rp:\(picked.flatMap { Py.isNull($0) ? nil : LocalAPI.text($0) } ?? "None")"
        if routed {
            let prodRating = rung >= 3 ? SRS.hard : ((onsetMs == nil || onsetMs! <= Double(SRS.roleplayOnsetThresholdMs)) ? SRS.good : SRS.hard)
            if !learnerChunks.isEmpty {
                let codes = credit.keys.contains("learner_codes") ? Py.strings(credit["learner_codes"]) : (sc?.codesFor(learnerChunks) ?? [])
                store.applyReview(learnerChunks, "p", prodRating, loadWeight: loadW, onsetMs: onsetMs)
                store.applyReview(codes, "p", prodRating, loadWeight: loadW, onsetMs: onsetMs)
                store.clearMicroDrills(sceneKey, learnerChunks)
                // Shown the answer (rung 3+) is not the learner's own success
                creditChunks(learnerChunks, "p", weight: rung == 0 ? 1.0 : (rung < 3 ? 0.5 : 0.0), sentence: learnerChunks.count >= 2, conversation: true)
            }
            // Implicit comprehension credit when the learner answers appropriately unaided: only for
            // phrases they have been introduced to. One they have never met stays untouched (it may
            // have been carried by the rest of the line) and gets its intro card next.
            if rung == 0 {
                let L = learner()
                let heard = prevChunks.filter { L.metas[$0] == nil || L.known($0, "c") }
                store.applyReview(heard, "c", SRS.good, loadWeight: loadW)
                store.applyReview(prevCodes, "c", SRS.good, loadWeight: loadW)
                creditChunks(heard, "c", weight: 1.0, sentence: heard.count >= 2, conversation: true)
            }
            store.logAttempt(sceneKey, item, "roleplay", "green", onsetMs: onsetMs)
        } else {
            store.logAttempt(sceneKey, item, "roleplay", "red", onsetMs: onsetMs)
        }

        // Stuck-state ladder rung >= 2 schedules post-scene micro-drills: the phrases of the line
        // the learner already knows, and of the ones they have never met only those short enough
        // to learn as a chunk (not the whole sentence)
        if rung >= 2 && !prevChunks.isEmpty {
            let L = learner()
            let practise = prevChunks.filter { cid in
                guard let m = L.metas[cid] else { return true }
                return L.known(cid, "c") || Pacing.learnableWhenMet(m)
            }
            store.enqueueMicroDrills(sceneKey, practise, rung: rung)
            microAdded += practise
            dropWeakest(prevChunks, "c")
        }
        if rung >= 4 && !tipChunks.isEmpty {
            store.enqueueMicroDrills(sceneKey, tipChunks, rung: rung)
            microAdded += tipChunks.filter { !microAdded.contains($0) }
            dropWeakest(tipChunks, "p")
        }

        let routedSoFar = (known?.routed ?? 0) + (routed ? 1 : 0)
        var testoutUnlocked = 0
        if finished {
            store.markStageDone(sceneKey, ["mini", "testout"].contains(mode) ? "mini" : "full")
            if let mid = known?.missionId {
                store.markStageDone(sceneKey, "mission:\(mid)")
                stageCompleted(sceneKey, "mission:\(mid)")
            }
            if let xid = known?.microExchangeId { store.markStageDone(sceneKey, "mx:\(xid)") }
            let cleared = known != nil ? routedSoFar >= 2 : !Py.strings(credit["testout_chunks"]).isEmpty
            if mode == "testout" && cleared {
                var t1: [String] = []
                if let sc {
                    for it in sc.curriculumItems where SRS.kind(it) == "prod" && SRS.tierOrNil(it) == 1 {
                        for cid in SRS.chunkIds(it) where !t1.contains(cid) { t1.append(cid) }
                    }
                } else {
                    t1 = Py.strings(credit["testout_chunks"])
                }
                let codes = sc?.codesFor(t1) ?? Py.strings(credit["testout_codes"])
                // Testing out is the introduction
                introduce(t1)
                store.applyReview(t1, "p", SRS.good, loadWeight: 1.0)
                store.applyReview(codes, "p", SRS.good, loadWeight: 1.0)
                store.markStageDone(sceneKey, "tier1")
                testoutUnlocked = t1.count
            }
        }

        let suggestions: [Any] = finished ? [] : Py.array(res["suggestions"])
        if var c = known {
            if let s = Py.dict(res["steering"]) { c.steering = s }
            c.suggestions = suggestions
            c.goalChecks = Py.array(res["goal_checks"])
            c.routed = routedSoFar
            c.beat = LocalAPI.beat(res["npc"]) ?? c.beat
            c.stuck += microAdded.filter { !c.stuck.contains($0) }
            setConversation(sid, c)
        }

        return [
            "status": res["status"] ?? NSNull(),
            // A closing line is only heard: nothing in it is queued for practice
            "npc": (sc.map { noteNew($0, res["npc"], queue: !finished) } ?? res["npc"]) ?? NSNull(),
            "fallback": res["fallback"] ?? false,
            "finished": finished,
            "suggestions": suggestions,
            "goal_checks": res["goal_checks"] ?? [Any](),
            "learner_chunks": learnerChunks,
            "micro_drills_added": microAdded,
            "testout_unlocked": testoutUnlocked,
            "debug": res["debug"] ?? [String: Any](),
        ]
    }

    /// The beat a character's line was said for; nil for the "say that again?" fallback.
    static func beat(_ npc: Any?) -> String? {
        guard let b = Py.dict(npc)?["beat_id"] as? String, !b.isEmpty, b != "fallback" else { return nil }
        return b
    }

    /// The learner gave up on a conversation to practise first. Nothing counts against them (no
    /// tier drops, no budget change, the stage stays open, so the conversation is offered again as
    /// before). What it needed is queued instead: the answer wanted right now, the phrases they got
    /// stuck on, and the cheapest answer (and any new phrase in the line to follow) at each turn
    /// still ahead. A phrase they have never met is queued for its intro card, in the order the
    /// conversation needs it; one they know but not yet well comes back as a drill
    /// ("Conversation repair") until they get it right.
    /// in:  {"session"?, "scene", "mode"?, "stuck"?: [chunk_id]}
    /// out: {"ok", "scene", "mode", "practise": [{"id","text_es","english","new"}]}
    private func roleplayAbandon(_ body: [String: Any]) throws -> [String: Any] {
        let sid = LocalAPI.get(body, "session").map { LocalAPI.text($0) }.flatMap { $0.isEmpty ? nil : $0 }
        let known = sid.flatMap { conversation($0) }
        if let sid { setConversation(sid, nil) }
        let sc = try scene(known?.scene ?? (LocalAPI.get(body, "scene") as? String))
        let mode = known?.mode ?? (LocalAPI.get(body, "mode") as? String) ?? "mini"
        let L = learner()
        func real(_ cid: String) -> Bool { sc.metas[cid].map { !$0.startsFamiliar } ?? false }

        var say: [String] = []  // to say, in the order the conversation needs them
        // New phrases to follow, starting with any in a line they needed help with
        var hear = (known?.stuck ?? []).filter { real($0) && sc.metas[$0]?.speakable != true && !L.known($0, "c") }
        func addSay(_ ids: [String], below: ChunkTier) {
            for cid in ids where real(cid) && sc.metas[cid]?.speakable == true && !say.contains(cid) && L.tier(cid, "p") < below {
                say.append(cid)
            }
        }
        let stuck = (known?.stuck ?? []) + Py.strings(LocalAPI.get(body, "stuck"))
        addSay(stuck, below: .automatic)
        // The answer wanted at the turn they gave up on
        addSay(Py.strings(Py.dict(known?.suggestions.first)?["chunk_ids"]), below: .automatic)
        for turn in Pacing.conversationTurns(sc, mode: mode, L, from: known?.beat) {
            if say.count >= 8 { break }
            addSay(turn.say ?? [], below: .solid)
            for cid in turn.hear ?? [] where real(cid) && !L.known(cid, "c") && !hear.contains(cid) { hear.append(cid) }
        }
        hear.removeAll { say.contains($0) }
        let fresh = (say + hear).filter { !L.known($0, sc.metas[$0]?.primaryTrace ?? "c") }
        // Most recently met comes first in the intro queue, so the first one needed goes in last.
        // A whole sentence is too much to learn as one new chunk: it is explained, not queued.
        store.addEncountered(Array(fresh.filter { sc.metas[$0].map(Pacing.learnableWhenMet) ?? false }.reversed()))
        store.enqueueMicroDrills(sc.key, say, rung: 1)
        store.logAttempt(sc.key, "rp:abandon", "roleplay", "red")

        let stuckSet = Set(stuck)
        let order = say.filter(stuckSet.contains) + say.filter { !stuckSet.contains($0) } + hear
        return [
            "ok": true, "scene": sc.key, "mode": mode,
            "practise": order.compactMap { cid -> [String: Any]? in
                guard let m = sc.metas[cid] else { return nil }
                return ["id": cid, "text_es": m.text, "english": m.english, "new": fresh.contains(cid)]
            },
        ]
    }

    static var fallbackNPC: [String: Any] {
        var npc = fallbackLine
        npc["beat_id"] = "fallback"
        npc["chunk_ids"] = [Any]()
        npc["meaning_codes"] = [Any]()
        return npc
    }
}
