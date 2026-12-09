import Foundation

// Port of app/clips.py: every learner recording the phone recognises is kept for later evals.
//
// Layout under <dataDirectory>/clips/:
//   YYYY-MM-DD/HHMMSS_<id>.wav   exactly the WAV the recogniser received
//   clips.jsonl                  append-only, one JSON object per line:
//       {"event": "clip", "id", "ts", "file", "engine", "kind", "lang", "task": {...},
//        "expected": [...], "result": {text, free_text, steered, gap, ...}}
//       {"event": "outcome", "id", "ts", ...}   what the app did with that clip (grade, routing)

final class ClipStore: @unchecked Sendable {
    let directory: URL
    private let clock: () -> Double
    private let lock = NSLock()
    /// Where each clip saved since launch is (clip id → path under `directory`).
    private var saved: [String: String] = [:]

    static let resultKeys = [
        "text", "free_text", "steered", "matched_kind", "gap", "margin", "best_expected", "best_expected_gap",
        "decoy_blocked", "best_decoy", "lang_penalty", "foreign_words", "ms", "audio_s", "onset_ms", "model",
    ]

    init(directory: URL, clock: @escaping () -> Double = { Date().timeIntervalSince1970 }) {
        self.directory = directory
        self.clock = clock
    }

    var logURL: URL { directory.appendingPathComponent("clips.jsonl") }

    private func append(_ obj: PyOrdered) throws {
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let line = Data((Py.dumps(obj) + "\n").utf8)
        lock.lock()
        defer { lock.unlock() }
        if !FileManager.default.fileExists(atPath: logURL.path) {
            FileManager.default.createFile(atPath: logURL.path, contents: nil)
        }
        let h = try FileHandle(forWritingTo: logURL)
        defer { try? h.close() }
        try h.seekToEnd()
        try h.write(contentsOf: line)
    }

    /// Store one recording and its recognition result. Returns the clip id (nil if saving failed).
    /// `task` is ordered like the Python dict comprehension that built it.
    func save(
        wav: Data, engine: String, kind: String, lang: String?, task: [(String, Any)],
        expected: [String]?, result: [String: Any]
    ) -> String? {
        do {
            let now = clock()
            let clipId = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(12))
            let day = Py.localTime("%Y-%m-%d", now)
            let rel = "\(day)/\(Py.localTime("%H%M%S", now))_\(clipId).wav"
            let dayDir = directory.appendingPathComponent(day)
            try FileManager.default.createDirectory(at: dayDir, withIntermediateDirectories: true)
            try wav.write(to: directory.appendingPathComponent(rel))
            let res = ClipStore.resultKeys.compactMap { k in result.keys.contains(k) ? (k, result[k] as Any) : nil }
            try append(PyOrdered([
                ("event", "clip"), ("id", clipId), ("ts", Py.round(now, 3)), ("file", rel), ("engine", engine),
                ("kind", kind), ("lang", lang as Any? ?? NSNull()), ("task", PyOrdered(task)),
                ("expected", Array((expected ?? []).prefix(40))), ("result", PyOrdered(res)),
            ]))
            lock.lock()
            saved[clipId] = rel
            lock.unlock()
            return clipId
        } catch {
            return nil
        }
    }

    /// The recording saved as `clipId` (session replay keeps its own link to it); nil if it is gone.
    func url(for clipId: Any?) -> URL? {
        guard let id = clipId as? String, !id.isEmpty else { return nil }
        lock.lock()
        let rel = saved[id]
        lock.unlock()
        let fm = FileManager.default
        if let rel {
            let u = directory.appendingPathComponent(rel)
            return fm.fileExists(atPath: u.path) ? u : nil
        }
        // Saved before this launch: look for it by name, newest day first
        let days = ((try? fm.contentsOfDirectory(atPath: directory.path)) ?? []).sorted(by: >)
        for day in days.prefix(3) {
            let dir = directory.appendingPathComponent(day)
            if let name = ((try? fm.contentsOfDirectory(atPath: dir.path)) ?? []).first(where: { $0.hasSuffix("_\(id).wav") }) {
                return dir.appendingPathComponent(name)
            }
        }
        return nil
    }

    /// Record what happened to a clip downstream (grade verdict, conversation routing, intro pass).
    func outcome(_ clipId: Any?, _ fields: [(String, Any)]) {
        guard let id = clipId as? String, !id.isEmpty else { return }
        try? append(PyOrdered([("event", "outcome"), ("id", Py.prefix(id, 32)), ("ts", Py.round(clock(), 3))] + fields))
    }
}
