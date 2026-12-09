import Foundation
import Observation
import QwenASR
import LFMASR

/// What the speech model is doing, for the banner on screen.
@MainActor
@Observable
final class ModelActivity {
    static let shared = ModelActivity()
    var label = ""
    /// downloading · loading · ready · error · idle
    var phase = "idle"
    var progress: Double = 0
    var error: String?
}

/// The two on-device recognisers behind one switch. Exactly one model is in memory at a time;
/// a model that is not on the phone yet is downloaded from Hugging Face first.
final class ASRHub: RecognizerHub, @unchecked Sendable {
    static let shared = ASRHub()

    struct Spec {
        let key: String
        let label: String
        let repo: String
        let files: [String]
    }

    static let specs: [Spec] = [
        Spec(key: "qwen", label: "Qwen3-ASR 0.6B", repo: QwenSteeredASR.modelID, files: QwenSteeredASR.requiredFiles),
        Spec(key: "lfm", label: "LFM3-Omni 2B", repo: LFMSteeredASR.modelID, files: LFMSteeredASR.requiredFiles),
    ]

    /// One loaded engine of either kind.
    private enum Loaded {
        case qwen(QwenSteeredASR)
        case lfm(LFMSteeredASR)
    }

    private let lock = NSLock()
    private var key = "qwen"
    private var engine: Loaded?
    private var phase = "unloaded"  // unloaded | downloading | loading | ready | error
    private var progress: Double = 0
    private var error: String?
    private var loadSeconds: Double?
    private var job: Task<Void, Never>?
    private var generation = 0

    var activeKey: String { lock.withLock { key } }

    private func spec(_ key: String) -> Spec? { Self.specs.first { $0.key == key } }

    func status() -> [String: Any] {
        lock.withLock {
            let s = spec(key)!
            var out: [String: Any] = [
                "engine": key == "qwen" ? "qwen3_asr" : "lfm3_omni",
                "model": s.repo,
                "status": phase,
                "error": error ?? NSNull(),
                "load_s": loadSeconds ?? NSNull(),
                "default_margin": 6.0,
                "key": key,
                "label": s.label,
                "on_device": true,
                "available": Self.specs.map { ["key": $0.key, "label": $0.label, "installed": true, "downloaded": ModelFiles.isComplete($0)] },
            ]
            if phase == "downloading" { out["progress"] = progress }
            return out
        }
    }

    func switchTo(_ newKey: String) throws {
        guard spec(newKey) != nil else { throw APIError(message: "unknown speech model") }
        let changed: Bool = lock.withLock {
            guard newKey != key else { return false }
            key = newKey
            return true
        }
        if changed {
            UserDefaults.standard.set(newKey, forKey: "asrEngine")
            restart()
        } else {
            preload()
        }
    }

    func preload() {
        let busy = lock.withLock { job != nil || phase == "ready" }
        if !busy { restart() }
    }

    /// Drop whatever is loaded and bring up the active engine.
    private func restart() {
        let (old, gen, wanted): (Loaded?, Int, Spec) = lock.withLock {
            job?.cancel()
            generation += 1
            let old = engine
            engine = nil
            phase = "loading"
            error = nil
            loadSeconds = nil
            return (old, generation, spec(key)!)
        }
        publish(wanted.label, "loading", 0, nil)
        let task = Task.detached(priority: .userInitiated) { [self] in
            switch old {
            case .qwen(let e): await e.unload()
            case .lfm(let e): await e.unload()
            case nil: break
            }
            do {
                if !ModelFiles.isComplete(wanted) {
                    set(gen) { $0.phase = "downloading"; $0.progress = 0 }
                    publish(wanted.label, "downloading", 0, nil)
                    try await ModelFiles.download(wanted) { [self] p in
                        set(gen) { $0.progress = p }
                        publish(wanted.label, "downloading", p, nil)
                    }
                }
                try Task.checkCancellation()
                set(gen) { $0.phase = "loading" }
                publish(wanted.label, "loading", 1, nil)
                let dir = ModelFiles.directory(wanted)
                let foreign: @Sendable (String, String) -> [String] = { text, lang in LangLex.shared.foreignWords(text, lang) }
                let t0 = Date()
                let loaded: Loaded
                if wanted.key == "qwen" {
                    let e = QwenSteeredASR(modelDirectory: dir, foreignWords: foreign)
                    try await e.load()
                    loaded = .qwen(e)
                } else {
                    let e = LFMSteeredASR(modelDirectory: dir, foreignWords: foreign)
                    try await e.load()
                    loaded = .lfm(e)
                }
                let secs = Date().timeIntervalSince(t0)
                let kept = lock.withLock { () -> Bool in
                    guard gen == generation else { return false }
                    engine = loaded
                    phase = "ready"
                    loadSeconds = (secs * 100).rounded() / 100
                    job = nil
                    return true
                }
                if kept {
                    publish(wanted.label, "ready", 1, nil)
                } else {
                    switch loaded {
                    case .qwen(let e): await e.unload()
                    case .lfm(let e): await e.unload()
                    }
                }
            } catch {
                let message = (error as? LocalizedError)?.errorDescription ?? error.localizedDescription
                if error is CancellationError { return }
                set(gen) { $0.phase = "error"; $0.error = message; $0.job = nil }
                publish(wanted.label, "error", 0, message)
            }
        }
        lock.withLock { if gen == generation { job = task } }
    }

    private func set(_ gen: Int, _ change: (ASRHub) -> Void) {
        lock.withLock { if gen == generation { change(self) } }
    }

    private func publish(_ label: String, _ phase: String, _ progress: Double, _ error: String?) {
        Task { @MainActor in
            let m = ModelActivity.shared
            m.label = label
            m.phase = phase
            m.progress = progress
            m.error = error
        }
    }

    /// The loaded engine, waiting for a download/load in progress. Errors if loading failed.
    private func ready() async throws -> Loaded {
        if lock.withLock({ job == nil && engine == nil && phase != "error" }) { preload() }
        while true {
            let (e, p, err) = lock.withLock { (engine, phase, error) }
            if let e { return e }
            if p == "error" { throw APIError(message: "The speech model could not load: \(err ?? "unknown error")") }
            try await Task.sleep(for: .milliseconds(150))
        }
    }

    func transcribe(_ wav: Data, _ o: ASROptions) async throws -> [String: Any] {
        var out: [String: Any]
        switch try await ready() {
        case .qwen(let e):
            out = try await e.transcribe(
                wav: wav, expected: o.expected, confusables: o.confusables, boostPhrases: o.boostPhrases,
                homophonePairs: o.homophonePairs, margin: o.margin, lead: o.lead, enableBoost: o.enableBoost, lang: o.lang)
        case .lfm(let e):
            out = try await e.transcribe(
                wav: wav, expected: o.expected, confusables: o.confusables, boostPhrases: o.boostPhrases,
                homophonePairs: o.homophonePairs, margin: o.margin, lead: o.lead, enableBoost: o.enableBoost, lang: o.lang)
        }
        out["engine"] = activeKey
        return out
    }

    func transcribePartial(_ wav: Data, _ o: ASROptions) async throws -> [String: Any] {
        // Live partials never wait for a model that is still arriving
        guard let e = lock.withLock({ engine }) else { return ["text": "", "free_text": "", "steered": false, "ms": 0] }
        switch e {
        case .qwen(let e):
            return try await e.transcribePartial(wav: wav, lang: o.lang, expected: o.expected, homophonePairs: o.homophonePairs, margin: o.margin)
        case .lfm(let e):
            return try await e.transcribePartial(wav: wav, lang: o.lang, expected: o.expected, homophonePairs: o.homophonePairs, margin: o.margin)
        }
    }

    /// Start with the engine the learner picked last time.
    func restoreChoice(_ saved: String?) {
        if let saved, spec(saved) != nil { lock.withLock { key = saved } }
    }
}

/// Model files under Application Support/Models/<repo>, fetched from huggingface.co.
enum ModelFiles {
    static var root: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("Models", isDirectory: true)
    }

    static func directory(_ spec: ASRHub.Spec) -> URL {
        root.appendingPathComponent(spec.repo.replacingOccurrences(of: "/", with: "--"), isDirectory: true)
    }

    private static func marker(_ spec: ASRHub.Spec) -> URL { directory(spec).appendingPathComponent(".complete") }

    static func isComplete(_ spec: ASRHub.Spec) -> Bool {
        FileManager.default.fileExists(atPath: marker(spec).path)
    }

    /// Download every file of the model (resuming file by file), reporting 0...1.
    static func download(_ spec: ASRHub.Spec, progress: @escaping @Sendable (Double) -> Void) async throws {
        let fm = FileManager.default
        let dir = directory(spec)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        var excluded = dir
        var values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? excluded.setResourceValues(values)

        // Sizes first, so progress is by bytes
        var sizes: [String: Int64] = [:]
        for f in spec.files { sizes[f] = (try? await remoteSize(spec.repo, f)) ?? 1 }
        let total = max(1, sizes.values.reduce(0, +))
        var done: Int64 = 0
        for f in spec.files {
            let dest = dir.appendingPathComponent(f)
            let want = sizes[f] ?? 0
            if let have = try? fm.attributesOfItem(atPath: dest.path)[.size] as? Int64, have > 0, want <= 1 || have == want {
                done += have
                progress(Double(done) / Double(total))
                continue
            }
            try fm.createDirectory(at: dest.deletingLastPathComponent(), withIntermediateDirectories: true)
            let url = URL(string: "https://huggingface.co/\(spec.repo)/resolve/main/\(f)")!
            let base = done
            let watcher = ProgressWatcher { got in progress(Double(base + got) / Double(total)) }
            let (tmp, response) = try await URLSession.shared.download(for: URLRequest(url: url), delegate: watcher)
            if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                throw APIError(message: "Download of \(f) failed (HTTP \(http.statusCode)).")
            }
            try? fm.removeItem(at: dest)
            try fm.moveItem(at: tmp, to: dest)
            done += (try? fm.attributesOfItem(atPath: dest.path)[.size] as? Int64) ?? want
            progress(Double(done) / Double(total))
        }
        fm.createFile(atPath: marker(spec).path, contents: Data())
    }

    private static func remoteSize(_ repo: String, _ file: String) async throws -> Int64 {
        var r = URLRequest(url: URL(string: "https://huggingface.co/\(repo)/resolve/main/\(file)")!)
        r.httpMethod = "HEAD"
        let (_, response) = try await URLSession.shared.data(for: r)
        guard let http = response as? HTTPURLResponse else { return 1 }
        // Large files redirect to a CDN; the size of the blob is in X-Linked-Size
        if let s = http.value(forHTTPHeaderField: "X-Linked-Size"), let n = Int64(s) { return n }
        return max(1, http.expectedContentLength)
    }
}

private final class ProgressWatcher: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let report: @Sendable (Int64) -> Void
    private var observation: NSKeyValueObservation?

    init(_ report: @escaping @Sendable (Int64) -> Void) { self.report = report }

    func urlSession(_ session: URLSession, didCreateTask task: URLSessionTask) {
        observation = task.progress.observe(\.completedUnitCount) { [report] p, _ in report(p.completedUnitCount) }
    }
}
