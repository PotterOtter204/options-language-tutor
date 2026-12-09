// Public API: LFM3-Omni 2B (MLX 8-bit) speech recogniser with likelihood steering.
// Swift port of app/asr_lfm.py (`LfmASR`). See Engine.swift for the method.

import Foundation
import MLX
import Tokenizers

/// Runs closures one at a time on a single dedicated thread (MLX streams / command
/// encoders are per thread, so all MLX work stays on this one).
final class MLXWorker: @unchecked Sendable {
    private let cond = NSCondition()
    private var jobs: [() -> Void] = []
    private var thread: Thread!

    init(name: String) {
        thread = Thread { [unowned self] in self.loop() }
        thread.name = name
        thread.stackSize = 16 << 20
        thread.qualityOfService = .userInitiated
        thread.start()
    }

    private func loop() {
        while true {
            cond.lock()
            while jobs.isEmpty { cond.wait() }
            let job = jobs.removeFirst()
            cond.unlock()
            autoreleasepool { job() }
        }
    }

    func submit(_ job: @escaping () -> Void) {
        cond.lock()
        jobs.append(job)
        cond.signal()
        cond.unlock()
    }

    func run<T>(_ body: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<T, Error>) in
            submit {
                do { cont.resume(returning: try body()) } catch { cont.resume(throwing: error) }
            }
        }
    }
}

public final class LFMSteeredASR: @unchecked Sendable {
    public static let modelID = "LiquidAI/LFM3-Omni-2B-MLX-8bit"
    /// Repo-relative files `load()` reads (huggingface.co/<modelID>/resolve/main/<file>).
    public static let requiredFiles = ["config.json", "tokenizer.json", "tokenizer_config.json", "model.safetensors"]
    public static let defaultMargin: Double = Steering.defaultMargin

    private let modelDirectory: URL
    private let foreignWords: @Sendable (String, String) -> [String]
    private let worker = MLXWorker(name: "lfm-mlx")
    private let lock = NSLock()
    private var engine: LFMEngine?  // worker thread only
    private var _loadSeconds: Double?
    private var _loaded = false
    private var prevCacheLimit: Int?
    private var _selfCheck: [String: Any] = [:]

    public init(modelDirectory: URL, foreignWords: @escaping @Sendable (_ text: String, _ lang: String) -> [String]) {
        self.modelDirectory = modelDirectory
        self.foreignWords = foreignWords
    }

    public var isLoaded: Bool { lock.withLock { _loaded } }
    public var loadSeconds: Double? { lock.withLock { _loadSeconds } }

    /// Tree-vs-flat self-check of the last load: ["tree_ok", "tree_totals", "flat_totals"].
    public var selfCheckReport: [String: Any] { lock.withLock { _selfCheck } }

    /// MLX memory counters in bytes (active, cache, peak).
    public static func memoryStats() -> [String: Int] {
        ["active": Memory.activeMemory, "cache": Memory.cacheMemory, "peak": Memory.peakMemory]
    }

    /// Loads tokenizer + weights (text and audio path only), sets the MLX cache limit and
    /// runs the tree self-check / warm-up. Idempotent.
    public func load() async throws {
        if isLoaded { return }
        let t0 = Date()
        for f in Self.requiredFiles where f != "model.safetensors" {
            if !FileManager.default.fileExists(atPath: modelDirectory.appendingPathComponent(f).path) {
                throw LFMASRError.missingFile(f)
            }
        }
        let tokenizer = try await AutoTokenizer.from(modelFolder: modelDirectory)
        let dir = modelDirectory
        let words = foreignWords
        try await worker.run { [self] in
            if engine != nil { return }
            if prevCacheLimit == nil {
                prevCacheLimit = Memory.cacheLimit
                Memory.cacheLimit = Steering.cacheLimitBytes
            }
            let model = try LFM3OmniASRModel.load(directory: dir)
            let eng = try LFMEngine(model: model, tokenizer: tokenizer, modelID: Self.modelID,
                                    foreignWords: { words($0, $1) })
            let (tree, flat) = try eng.selfCheck()
            engine = eng
            lock.withLock {
                _selfCheck = ["tree_ok": eng.treeOK, "tree_totals": tree, "flat_totals": flat]
                _loadSeconds = pyRound(Date().timeIntervalSince(t0), 2)
                _loaded = true
            }
        }
    }

    /// Frees the model and restores the MLX cache limit. Safe when nothing is loaded.
    public func unload() async {
        _ = try? await worker.run { [self] in
            let had = engine != nil
            engine = nil
            if had || prevCacheLimit != nil {
                Memory.clearCache()
                if let p = prevCacheLimit { Memory.cacheLimit = p }
            }
            prevCacheLimit = nil
            lock.withLock {
                _loaded = false
                _loadSeconds = nil
            }
        }
    }

    private func requireEngine() throws -> LFMEngine {
        guard let e = engine else { throw LFMASRError.notLoaded }
        return e
    }

    /// Final transcript of a 16 kHz mono 16-bit PCM WAV with optional likelihood steering.
    /// Same keys / meanings as `LfmASR.transcribe` (None -> NSNull). `boostPhrases` and
    /// `enableBoost` are accepted and deliberately unused, as in the reference.
    public func transcribe(wav: Data, expected: [String]?, confusables: [String]?, boostPhrases: [String]?,
                           homophonePairs: [[String]]?, margin: Double?, lead: Double, enableBoost: Bool,
                           lang: String?) async throws -> [String: Any] {
        if !isLoaded { try await load() }
        let (pcm, dur) = try AudioFrontEnd.decodeWav(wav)
        return try await worker.run { [self] in
            try requireEngine().transcribe(pcm: pcm, duration: dur, expectedLines: expected, confusables: confusables,
                                           homophonePairs: homophonePairs, margin: margin, lead: lead, lang: lang)
        }
    }

    /// Fast live transcript of the audio so far, steered towards prefixes of expected lines.
    /// Keys: text, free_text, steered, ms.
    public func transcribePartial(wav: Data, lang: String?, expected: [String]?, homophonePairs: [[String]]?,
                                  margin: Double?) async throws -> [String: Any] {
        if !isLoaded { try await load() }
        let (pcm, dur) = try AudioFrontEnd.decodeWav(wav)
        return try await worker.run { [self] in
            try requireEngine().transcribePartial(pcm: pcm, duration: dur, lang: lang, expectedLines: expected,
                                                  homophonePairs: homophonePairs, margin: margin)
        }
    }
}
