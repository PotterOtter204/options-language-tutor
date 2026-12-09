import Foundation
import SQLite3

// Port of app/storage.py: global FSRS-6 cards, micro-drill queue, review log, grade cache, settings,
// introductions and stage completions in SQLite at <dataDirectory>/habla.db (same schema).
// Thread-safe: one connection behind a lock.

private let SQLITE_TRANSIENT_ = unsafeBitCast(-1, to: sqlite3_destructor_type.self)

final class LocalStore: @unchecked Sendable {
    let dbPath: String
    private var db: OpaquePointer?
    private let lock = NSLock()
    private let clock: () -> Double

    static let schema = """
        CREATE TABLE IF NOT EXISTS fsrs_cards (
            node_id TEXT NOT NULL,
            trace TEXT NOT NULL,
            stability REAL NOT NULL DEFAULT 0.0,
            difficulty REAL NOT NULL DEFAULT 5.0,
            reps INTEGER NOT NULL DEFAULT 0,
            lapses INTEGER NOT NULL DEFAULT 0,
            last_review REAL NOT NULL DEFAULT 0.0,
            due REAL NOT NULL DEFAULT 0.0,
            state TEXT NOT NULL DEFAULT 'new',
            median_onset_ms INTEGER,
            onset_samples TEXT NOT NULL DEFAULT '[]',
            last_rating INTEGER,
            PRIMARY KEY (node_id, trace)
        );

        CREATE TABLE IF NOT EXISTS micro_drills (
            scene_key TEXT NOT NULL,
            chunk_id TEXT NOT NULL,
            rung INTEGER NOT NULL DEFAULT 2,
            added_at REAL NOT NULL,
            PRIMARY KEY (scene_key, chunk_id)
        );

        CREATE TABLE IF NOT EXISTS review_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts REAL NOT NULL,
            scene_key TEXT NOT NULL,
            item_id TEXT NOT NULL,
            kind TEXT NOT NULL,
            verdict TEXT NOT NULL,
            onset_ms INTEGER,
            asr_steered INTEGER NOT NULL DEFAULT 0,
            asr_gap REAL,
            day_key TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS grade_cache (
            cache_key TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            created_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS introduced (
            node_id TEXT PRIMARY KEY,
            introduced_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS stage_completions (
            scene_key TEXT NOT NULL,
            stage_key TEXT NOT NULL,
            completed_at REAL NOT NULL,
            PRIMARY KEY (scene_key, stage_key)
        );

        CREATE TABLE IF NOT EXISTS chunk_stats (
            node_id TEXT NOT NULL,
            trace TEXT NOT NULL,
            tier INTEGER NOT NULL DEFAULT 0,
            successes REAL NOT NULL DEFAULT 0,
            success_days INTEGER NOT NULL DEFAULT 0,
            last_success_day TEXT NOT NULL DEFAULT '',
            streak INTEGER NOT NULL DEFAULT 0,
            in_sentence INTEGER NOT NULL DEFAULT 0,
            in_conversation INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0,
            updated_at REAL NOT NULL DEFAULT 0,
            PRIMARY KEY (node_id, trace)
        );

        CREATE TABLE IF NOT EXISTS encountered (
            node_id TEXT PRIMARY KEY,
            met_at REAL NOT NULL
        );

        CREATE TABLE IF NOT EXISTS load_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ts REAL NOT NULL,
            scene_key TEXT NOT NULL,
            item_id TEXT NOT NULL,
            task TEXT NOT NULL,
            load REAL NOT NULL,
            budget REAL NOT NULL,
            outcome TEXT NOT NULL
        );
        """

    /// Same defaults as storage.py except the recogniser: Qwen3-ASR is the on-device default.
    static var defaultSettings: [String: Any] {
        [
            "quiet": false,
            "explainer_new": "before",
            "explainer_review": "after",
            "scene": "cafe",
            "asr_margin": 6.0,
            "asr_lang_lock": true,
            "asr_engine": "qwen",
            "debug_info": false,
            // Keep a replay log of each practice session on this device (SessionLog.swift)
            "session_replay": true,
            "show_asr_debug": true,
            "node_explainer": [String: Any](),
            // Pacing: how hard an activity may be per skill, and what the learner asked for
            "budget_p": Pacing.defaultBudget,
            "budget_c": Pacing.defaultBudget,
            "challenge": "steady",
            // Drills alone before a new phrase goes into full lines: "auto" (one, two while
            // recent answers are under ~90% right) · "one" · "two"
            "solo_practice": "auto",
            "pace": "steady",
            // Listening conditions (voice speed, background sound): adaptive · clear
            "listening": "adaptive",
            // Lessons: the open-roleplay mission played last (never served twice in a row)
            "last_mission_id": "",
        ]
    }

    /// Opens (creating if needed) `<directory>/habla.db`.
    convenience init(directory: URL, clock: @escaping () -> Double = { Date().timeIntervalSince1970 }) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try self.init(path: directory.appendingPathComponent("habla.db").path, clock: clock)
    }

    /// `path` may be ":memory:".
    init(path: String, clock: @escaping () -> Double = { Date().timeIntervalSince1970 }) throws {
        dbPath = path
        self.clock = clock
        var handle: OpaquePointer?
        let flags = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX
        guard sqlite3_open_v2(path, &handle, flags, nil) == SQLITE_OK, let handle else {
            let msg = handle.map { String(cString: sqlite3_errmsg($0)) } ?? "cannot open database"
            if let handle { sqlite3_close(handle) }
            throw LocalAPIError(500, "Could not open the progress database: \(msg)")
        }
        db = handle
        sqlite3_busy_timeout(handle, 5000)
        try exec(LocalStore.schema)
    }

    deinit {
        if let db { sqlite3_close(db) }
    }

    // MARK: SQLite plumbing (callers hold `lock`, except init)

    private enum Bind {
        case text(String)
        case real(Double)
        case int(Int)
        case null
    }

    private func exec(_ sql: String) throws {
        var err: UnsafeMutablePointer<CChar>?
        if sqlite3_exec(db, sql, nil, nil, &err) != SQLITE_OK {
            let msg = err.map { String(cString: $0) } ?? "sqlite error"
            sqlite3_free(err)
            throw LocalAPIError(500, msg)
        }
    }

    private struct Row {
        let stmt: OpaquePointer
        func text(_ i: Int32) -> String? {
            guard sqlite3_column_type(stmt, i) != SQLITE_NULL, let c = sqlite3_column_text(stmt, i) else { return nil }
            return String(cString: c)
        }
        func double(_ i: Int32) -> Double { sqlite3_column_double(stmt, i) }
        func int(_ i: Int32) -> Int { Int(sqlite3_column_int64(stmt, i)) }
        func intOrNil(_ i: Int32) -> Int? {
            switch sqlite3_column_type(stmt, i) {
            case SQLITE_NULL: return nil
            case SQLITE_FLOAT: return Int(sqlite3_column_double(stmt, i))
            default: return Int(sqlite3_column_int64(stmt, i))
            }
        }
    }

    @discardableResult
    private func run(_ sql: String, _ binds: [Bind] = [], _ each: ((Row) -> Void)? = nil) -> Bool {
        var stmt: OpaquePointer?
        guard sqlite3_prepare_v2(db, sql, -1, &stmt, nil) == SQLITE_OK, let stmt else { return false }
        defer { sqlite3_finalize(stmt) }
        for (i, b) in binds.enumerated() {
            let idx = Int32(i + 1)
            switch b {
            case .text(let s): sqlite3_bind_text(stmt, idx, s, -1, SQLITE_TRANSIENT_)
            case .real(let d): sqlite3_bind_double(stmt, idx, d)
            case .int(let n): sqlite3_bind_int64(stmt, idx, Int64(n))
            case .null: sqlite3_bind_null(stmt, idx)
            }
        }
        while true {
            let rc = sqlite3_step(stmt)
            if rc == SQLITE_ROW {
                each?(Row(stmt: stmt))
            } else {
                return rc == SQLITE_DONE
            }
        }
    }

    private func transaction(_ body: () -> Void) {
        lock.lock()
        defer { lock.unlock() }
        run("BEGIN")
        body()
        run("COMMIT")
    }

    /// Copy the database file to `url` between writes (nothing is copied for an in-memory store).
    func snapshot(to url: URL) {
        guard dbPath != ":memory:" else { return }
        locked { try? FileManager.default.copyItem(at: URL(fileURLWithPath: dbPath), to: url) }
    }

    private func locked<T>(_ body: () -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body()
    }

    private static let cardColumns =
        "node_id, trace, stability, difficulty, reps, lapses, last_review, due, state, median_onset_ms, onset_samples, last_rating"

    private static func card(from r: Row) -> SRSCard {
        var c = SRSCard(nodeId: r.text(0) ?? "", trace: r.text(1) ?? "")
        c.stability = r.double(2)
        c.difficulty = r.double(3)
        c.reps = r.int(4)
        c.lapses = r.int(5)
        c.lastReview = r.double(6)
        c.due = r.double(7)
        c.state = r.text(8) ?? "new"
        c.medianOnsetMs = r.intOrNil(9)
        c.onsetSamples = Py.array(Py.decodeFragment(r.text(10) ?? "[]")).compactMap { Py.int($0) }
        c.lastRating = r.intOrNil(11)
        return c
    }

    // MARK: cards

    func getAllCards() -> SRSCards {
        locked {
            var out = SRSCards()
            run("SELECT \(LocalStore.cardColumns) FROM fsrs_cards") { r in
                let c = LocalStore.card(from: r)
                out[SRSCardKey(c.nodeId, c.trace)] = c
            }
            return out
        }
    }

    private func getCardLocked(_ nodeId: String, _ trace: String) -> SRSCard {
        var found: SRSCard?
        run("SELECT \(LocalStore.cardColumns) FROM fsrs_cards WHERE node_id = ? AND trace = ?", [.text(nodeId), .text(trace)]) { r in
            found = LocalStore.card(from: r)
        }
        return found ?? SRS.newCard(nodeId, trace)
    }

    func getCard(_ nodeId: String, _ trace: String) -> SRSCard { locked { getCardLocked(nodeId, trace) } }

    private func saveCardLocked(_ c: SRSCard) {
        run(
            """
            INSERT INTO fsrs_cards (
                node_id, trace, stability, difficulty, reps, lapses,
                last_review, due, state, median_onset_ms, onset_samples, last_rating
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(node_id, trace) DO UPDATE SET
                stability=excluded.stability,
                difficulty=excluded.difficulty,
                reps=excluded.reps,
                lapses=excluded.lapses,
                last_review=excluded.last_review,
                due=excluded.due,
                state=excluded.state,
                median_onset_ms=excluded.median_onset_ms,
                onset_samples=excluded.onset_samples,
                last_rating=excluded.last_rating
            """,
            [
                .text(c.nodeId), .text(c.trace), .real(c.stability), .real(c.difficulty), .int(c.reps), .int(c.lapses),
                .real(c.lastReview), .real(c.due), .text(c.state), c.medianOnsetMs.map { .int($0) } ?? .null,
                .text(Py.dumps(c.onsetSamples)), c.lastRating.map { .int($0) } ?? .null,
            ])
    }

    func saveCard(_ c: SRSCard) { transaction { saveCardLocked(c) } }

    /// Update FSRS-6 cards for a batch of global node ids on `trace` ("p" or "c").
    @discardableResult
    func applyReview(_ nodeIds: [String], _ trace: String, _ rating: Int, loadWeight: Double = 1.0, onsetMs: Double? = nil, now: Double? = nil) -> [SRSCard] {
        let t = now ?? clock()
        var updated: [SRSCard] = []
        var seen = Set<String>()
        transaction {
            for nid in nodeIds where !nid.isEmpty && !seen.contains(nid) {
                seen.insert(nid)
                let after = SRS.reviewCard(getCardLocked(nid, trace), rating, now: t, loadWeight: loadWeight, onsetMs: onsetMs)
                saveCardLocked(after)
                updated.append(after)
            }
        }
        return updated
    }

    // MARK: micro-drills from the roleplay stuck-state ladder

    func enqueueMicroDrills(_ sceneKey: String, _ chunkIds: [String], rung: Int) {
        let now = clock()
        var seen = Set<String>()
        transaction {
            for cid in chunkIds where !seen.contains(cid) {
                seen.insert(cid)
                run(
                    """
                    INSERT INTO micro_drills (scene_key, chunk_id, rung, added_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(scene_key, chunk_id) DO UPDATE SET
                        rung=MAX(micro_drills.rung, excluded.rung),
                        added_at=excluded.added_at
                    """,
                    [.text(sceneKey), .text(cid), .int(rung), .real(now)])
            }
        }
    }

    func getMicroDrills(_ sceneKey: String) -> [String] {
        locked {
            var out: [String] = []
            run("SELECT chunk_id FROM micro_drills WHERE scene_key = ? ORDER BY rung DESC, added_at DESC", [.text(sceneKey)]) {
                out.append($0.text(0) ?? "")
            }
            return out
        }
    }

    func clearMicroDrills(_ sceneKey: String, _ chunkIds: [String]) {
        if chunkIds.isEmpty { return }
        transaction {
            for cid in chunkIds {
                run("DELETE FROM micro_drills WHERE scene_key = ? AND chunk_id = ?", [.text(sceneKey), .text(cid)])
            }
        }
    }

    // MARK: review log & daily stats

    func logAttempt(
        _ sceneKey: String, _ itemId: String, _ kind: String, _ verdict: String,
        onsetMs: Double? = nil, asrSteered: Bool = false, asrGap: Double? = nil
    ) {
        let now = clock()
        let day = Py.dayKey(now)
        let onset: Bind = onsetMs.map { $0 == $0.rounded(.towardZero) && abs($0) < 9e15 ? .int(Int($0)) : .real($0) } ?? .null
        transaction {
            run(
                """
                INSERT INTO review_log (ts, scene_key, item_id, kind, verdict, onset_ms, asr_steered, asr_gap, day_key)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                [.real(now), .text(sceneKey), .text(itemId), .text(kind), .text(verdict), onset, .int(asrSteered ? 1 : 0),
                 asrGap.map { .real($0) } ?? .null, .text(day)])
        }
    }

    /// The share of the last `n` graded drills that were not missed; nil until there are enough to say.
    func recentAccuracy(_ n: Int) -> Double? {
        locked {
            var total = 0, ok = 0
            run("SELECT verdict FROM review_log WHERE kind IN ('prod', 'comp') ORDER BY id DESC LIMIT ?", [.int(n)]) { r in
                total += 1
                if r.text(0) != "red" { ok += 1 }
            }
            return total >= 8 ? Double(ok) / Double(total) : nil
        }
    }

    func reviewsToday() -> Int {
        let day = Py.dayKey(clock())
        return locked {
            var n = 0
            run("SELECT COUNT(*) AS n FROM review_log WHERE day_key = ?", [.text(day)]) { n = $0.int(0) }
            return n
        }
    }

    /// Non-red graded attempts per curriculum item (drives feed progression).
    func itemPasses() -> [String: Int] {
        locked {
            var out: [String: Int] = [:]
            run("SELECT item_id, COUNT(*) AS n FROM review_log WHERE verdict != 'red' GROUP BY item_id") { r in
                out[r.text(0) ?? ""] = r.int(1)
            }
            return out
        }
    }

    // MARK: introductions

    func getIntroduced() -> Set<String> {
        locked {
            var out = Set<String>()
            run("SELECT node_id FROM introduced") { out.insert($0.text(0) ?? "") }
            return out
        }
    }

    /// The `k` most recently introduced node ids, newest first.
    func recentIntroduced(_ k: Int = 1) -> [String] {
        locked {
            var out: [String] = []
            run("SELECT node_id FROM introduced ORDER BY introduced_at DESC, rowid DESC LIMIT ?", [.int(k)]) { out.append($0.text(0) ?? "") }
            return out
        }
    }

    func markIntroduced(_ nodeIds: [String]) {
        let now = clock()
        var seen = Set<String>()
        transaction {
            for nid in nodeIds where !seen.contains(nid) {
                seen.insert(nid)
                run("INSERT OR IGNORE INTO introduced (node_id, introduced_at) VALUES (?, ?)", [.text(nid), .real(now)])
            }
        }
    }

    /// How many chunks were introduced since `since` (a Unix time).
    func introducedSince(_ since: Double) -> Int {
        locked {
            var n = 0
            run("SELECT COUNT(*) FROM introduced WHERE introduced_at >= ?", [.real(since)]) { n = $0.int(0) }
            return n
        }
    }

    // MARK: chunk tiers (Pacing.swift)

    func getChunkStats() -> ChunkStats {
        locked {
            var out = ChunkStats()
            run(
                """
                SELECT node_id, trace, tier, successes, success_days, last_success_day, streak,
                       in_sentence, in_conversation, attempts, updated_at FROM chunk_stats
                """
            ) { r in
                var s = ChunkStat(nodeId: r.text(0) ?? "", trace: r.text(1) ?? "")
                s.tier = ChunkTier(rawValue: r.int(2)) ?? .untouched
                s.successes = r.double(3)
                s.successDays = r.int(4)
                s.lastSuccessDay = r.text(5) ?? ""
                s.streak = r.int(6)
                s.inSentence = r.int(7)
                s.inConversation = r.int(8)
                s.attempts = r.int(9)
                s.updatedAt = r.double(10)
                out[SRSCardKey(s.nodeId, s.trace)] = s
            }
            return out
        }
    }

    func saveChunkStats(_ rows: [ChunkStat]) {
        if rows.isEmpty { return }
        transaction {
            for s in rows {
                run(
                    """
                    INSERT OR REPLACE INTO chunk_stats (
                        node_id, trace, tier, successes, success_days, last_success_day, streak,
                        in_sentence, in_conversation, attempts, updated_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    [
                        .text(s.nodeId), .text(s.trace), .int(s.tier.rawValue), .real(s.successes), .int(s.successDays),
                        .text(s.lastSuccessDay), .int(s.streak), .int(s.inSentence), .int(s.inConversation), .int(s.attempts),
                        .real(s.updatedAt),
                    ])
            }
        }
    }

    /// Chunks the learner met in a conversation before they were introduced, most recent first.
    func getEncountered() -> [String] {
        locked {
            var out: [String] = []
            run("SELECT node_id FROM encountered ORDER BY met_at DESC, rowid DESC") { out.append($0.text(0) ?? "") }
            return out
        }
    }

    func addEncountered(_ nodeIds: [String]) {
        if nodeIds.isEmpty { return }
        let now = clock()
        transaction {
            for nid in nodeIds { run("INSERT OR REPLACE INTO encountered (node_id, met_at) VALUES (?, ?)", [.text(nid), .real(now)]) }
        }
    }

    func clearEncountered(_ nodeIds: [String]) {
        if nodeIds.isEmpty { return }
        transaction {
            for nid in nodeIds { run("DELETE FROM encountered WHERE node_id = ?", [.text(nid)]) }
        }
    }

    func logLoad(_ sceneKey: String, _ itemId: String, task: String, load: Double, budget: Double, outcome: String) {
        let now = clock()
        transaction {
            run("INSERT INTO load_log (ts, scene_key, item_id, task, load, budget, outcome) VALUES (?, ?, ?, ?, ?, ?, ?)",
                [.real(now), .text(sceneKey), .text(itemId), .text(task), .real(load), .real(budget), .text(outcome)])
        }
    }

    // MARK: grade cache

    func getGradeCache(_ key: String) -> [String: Any]? {
        locked {
            var out: [String: Any]?
            run("SELECT payload FROM grade_cache WHERE cache_key = ?", [.text(key)]) { out = Py.decodeFragment($0.text(0) ?? "") as? [String: Any] }
            return out
        }
    }

    func setGradeCache(_ key: String, _ payload: [String: Any]) {
        let now = clock()
        transaction {
            run("INSERT OR REPLACE INTO grade_cache (cache_key, payload, created_at) VALUES (?, ?, ?)",
                [.text(key), .text(Py.dumps(payload)), .real(now)])
        }
    }

    // MARK: settings & completions

    func getSettings() -> [String: Any] {
        var out = LocalStore.defaultSettings
        _ = locked {
            run("SELECT key, value FROM settings") { r in
                guard let k = r.text(0), let raw = r.text(1), let v = Py.decodeFragment(raw) else { return }
                out[k] = v
            }
        }
        return out
    }

    func updateSettings(_ patch: [String: Any]) -> [String: Any] {
        transaction {
            for (k, v) in patch {
                run("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", [.text(k), .text(Py.dumps(v))])
            }
        }
        return getSettings()
    }

    func markStageDone(_ sceneKey: String, _ stageKey: String) {
        let now = clock()
        transaction {
            run("INSERT OR REPLACE INTO stage_completions (scene_key, stage_key, completed_at) VALUES (?, ?, ?)",
                [.text(sceneKey), .text(stageKey), .real(now)])
        }
    }

    func getStageCompletions() -> [String: Bool] {
        locked {
            var out: [String: Bool] = [:]
            run("SELECT scene_key, stage_key FROM stage_completions") { r in
                out["\(r.text(0) ?? ""):\(r.text(1) ?? "")"] = true
            }
            return out
        }
    }

    /// When each stage was completed, keyed like `getStageCompletions` ("scene:stage" → Unix time).
    /// Stage keys include "mini", "full", "lesson:<id>", "rail:<id>", "conv:<id>" and "mission:<id>".
    func getStageCompletionTimes() -> [String: Double] {
        locked {
            var out: [String: Double] = [:]
            run("SELECT scene_key, stage_key, completed_at FROM stage_completions") { r in
                out["\(r.text(0) ?? ""):\(r.text(1) ?? "")"] = r.double(2)
            }
            return out
        }
    }

    func resetProgress() {
        locked {
            try? exec(
                """
                BEGIN;
                DELETE FROM fsrs_cards;
                DELETE FROM micro_drills;
                DELETE FROM review_log;
                DELETE FROM stage_completions;
                DELETE FROM introduced;
                DELETE FROM chunk_stats;
                DELETE FROM encountered;
                DELETE FROM load_log;
                DELETE FROM settings WHERE key IN ('budget_p', 'budget_c', 'last_mission_id');
                COMMIT;
                """)
        }
    }
}
