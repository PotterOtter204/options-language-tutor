import Foundation

// Session replay: a record of each practice session, kept on the device, for stepping back through
// it on the Mac (Views/ReplayViews.swift). Nothing here is sent anywhere.
//
// Layout under <dataDirectory>/sessions/:
//   YYYY-MM-DD_HHMMSS_<id>/session.jsonl   append-only, one JSON object per line:
//       {"event": "session", "id", "ts", "scene", "lesson", "kind": "feed"|"test", "device", "v": 1}
//       {"event": "feed", "seq", "ts", "query": {...}, "debug": {...batch-level planner facts...},
//        "activities": [{"aid","type","reason","item"}]}
//       {"event": "answer", "seq", "ts", "kind": "intro"|"drill"|"exchange_turn"|"question"|"roleplay_turn",
//        "n", "label", "activity": {...the feed entry as served, with its planner "debug"...},
//        "item"?: {...the beat asked, when it is not the entry's own item...}, "shown": {...},
//        "answer": {"transcript","onset_ms","hinted","used_replay","skipped","error","asr": {...},
//                   "clip_id","audio": "audio/<clip>.wav"},
//        "grade_request"?, "grade"?: {..., "replay": {"judge": {...}, "budget_before", "budget_after",
//                                              "chunks_before", "chunks_after"}},
//        "penalty_request"?, "penalty"?: {...}}
//   YYYY-MM-DD_HHMMSS_<id>/audio/<clip>.wav   the learner's recording for an answer: a hard link to
//       the clip store's file (a copy if linking fails), so it stays for as long as the session does
//
// A session's folder is self-contained (copy it to another machine and it opens there). Only the
// newest `keep` sessions are kept; an older one goes with its audio.

final class SessionLog: @unchecked Sendable {
    static let keep = 30
    static let fileName = "session.jsonl"

    let directory: URL
    private let clock: () -> Double
    private let lock = NSLock()

    private struct Open {
        var folder: URL
        var header: [String: Any]
        /// Lines waiting for the first answer: a session with no answers leaves nothing behind.
        var waiting: [[String: Any]] = []
        var started = false
        var seq = 0
    }
    private var open: Open?

    init(directory: URL, clock: @escaping () -> Double = { Date().timeIntervalSince1970 }) {
        self.directory = directory
        self.clock = clock
    }

    /// A new session starts: every later line goes to it. `meta`: scene, lesson, kind, device.
    func begin(_ meta: [String: Any]) {
        lock.lock()
        defer { lock.unlock() }
        beginLocked(meta)
    }

    private func beginLocked(_ meta: [String: Any]) {
        let now = clock()
        let id = String(UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased().prefix(6))
        let name = "\(Py.localTime("%Y-%m-%d_%H%M%S", now))_\(id)"
        var header = meta
        header["event"] = "session"
        header["id"] = name
        header["ts"] = Py.round(now, 3)
        header["v"] = 1
        open = Open(folder: directory.appendingPathComponent(name, isDirectory: true), header: header)
    }

    /// Add a line. `commits`: this line is worth keeping a session for (an answer); lines that are
    /// not wait in memory until one is. `clip`: the recording that goes with it, kept in the
    /// session's own folder and named in the line as answer.audio.
    func append(_ event: String, _ fields: [String: Any], commits: Bool = true, clip: URL? = nil) {
        lock.lock()
        defer { lock.unlock() }
        if open == nil { beginLocked([:]) }
        guard var s = open else { return }
        s.seq += 1
        var line = fields
        line["event"] = event
        line["seq"] = s.seq
        line["ts"] = Py.round(clock(), 3)
        if !s.started && !commits {
            if s.waiting.count < 40 { s.waiting.append(line) }
            open = s
            return
        }
        let fm = FileManager.default
        if !s.started {
            do {
                try fm.createDirectory(at: s.folder, withIntermediateDirectories: true)
            } catch {
                open = s
                return
            }
            s.started = true
            write(s.header, to: s.folder)
            for w in s.waiting { write(w, to: s.folder) }
            s.waiting = []
            prune(keeping: s.folder)
        }
        if let clip, fm.fileExists(atPath: clip.path) {
            let audio = s.folder.appendingPathComponent("audio", isDirectory: true)
            try? fm.createDirectory(at: audio, withIntermediateDirectories: true)
            let dest = audio.appendingPathComponent(clip.lastPathComponent)
            if !fm.fileExists(atPath: dest.path) {
                // A hard link costs no space and outlives the clip store's own copy
                if (try? fm.linkItem(at: clip, to: dest)) == nil { try? fm.copyItem(at: clip, to: dest) }
            }
            if fm.fileExists(atPath: dest.path) {
                var answer = (line["answer"] as? [String: Any]) ?? [:]
                answer["audio"] = "audio/" + dest.lastPathComponent
                line["answer"] = answer
            }
        }
        write(line, to: s.folder)
        open = s
    }

    private func write(_ line: [String: Any], to folder: URL) {
        let clean = SessionLog.clean(line)
        guard JSONSerialization.isValidJSONObject(clean),
              var data = try? JSONSerialization.data(withJSONObject: clean, options: [.sortedKeys, .withoutEscapingSlashes])
        else { return }
        data.append(0x0A)
        let url = folder.appendingPathComponent(SessionLog.fileName)
        if !FileManager.default.fileExists(atPath: url.path) { FileManager.default.createFile(atPath: url.path, contents: nil) }
        guard let h = try? FileHandle(forWritingTo: url) else { return }
        defer { try? h.close() }
        _ = try? h.seekToEnd()
        try? h.write(contentsOf: data)
    }

    /// Only the newest `keep` sessions stay (their names sort by start time).
    private func prune(keeping current: URL) {
        let fm = FileManager.default
        let all = SessionLog.folders(in: directory)
        guard all.count > SessionLog.keep else { return }
        for old in all.dropLast(SessionLog.keep) where old.lastPathComponent != current.lastPathComponent {
            try? fm.removeItem(at: old)
        }
    }

    /// The session folders under `root`, oldest first.
    static func folders(in root: URL) -> [URL] {
        let fm = FileManager.default
        let entries = (try? fm.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        return entries
            .filter { fm.fileExists(atPath: $0.appendingPathComponent(fileName).path) }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
    }

    /// Anything JSON cannot carry (a non-finite number, a value of some other type) becomes text.
    static func clean(_ v: Any) -> Any {
        switch v {
        case is NSNull: return v
        case let s as String: return s
        case let n as NSNumber:
            if CFGetTypeID(n) != CFBooleanGetTypeID(), !n.doubleValue.isFinite { return "\(n.doubleValue)" }
            return n
        case let d as [String: Any]: return d.mapValues(clean)
        case let a as [Any]: return a.map(clean)
        case let o as PyOrdered: return Dictionary(o.pairs.map { ($0.0, clean($0.1)) }) { a, _ in a }
        default: return "\(v)"
        }
    }
}
