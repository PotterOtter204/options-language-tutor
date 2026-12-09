//
//  QwenSteeredASR.swift
//  QwenASR
//
//  On-device port of app/asr_qwen.py: Qwen3-ASR 0.6B (MLX, 8-bit) with likelihood prompt
//  steering. Language posterior from the prefill, forced language tag, greedy free
//  transcript, teacher-forced scoring of expected lines / decoys from one broadcast KV cache
//  (two-stage refine), translation guard under the other language's tag, no-speech gate,
//  context-biased "boosted" proposal scored context-free, and live prefix scoring.
//

import Foundation
import MLX

public final class QwenSteeredASR: @unchecked Sendable {
    public static let modelID: String = "mlx-community/Qwen3-ASR-0.6B-8bit"

    /// Repo-relative files to fetch from https://huggingface.co/<modelID>/resolve/main/<file>.
    /// (The repo has no tokenizer.json; it is built in memory from vocab.json + merges.txt.)
    public static let requiredFiles: [String] = [
        "config.json",
        "model.safetensors",
        "tokenizer_config.json",
        "vocab.json",
        "merges.txt",
    ]

    /// User-facing dial (shared with Parakeet): 0 = off, 6 = balanced, 20 = very lenient.
    public static let defaultMargin: Double = 6.0

    /// MLX buffer-cache limit applied at load (the cache is also cleared after every request).
    #if os(iOS)
    public static let mlxCacheLimitBytes = 256 * 1024 * 1024
    #else
    public static let mlxCacheLimitBytes = 1024 * 1024 * 1024
    #endif

    private let modelDirectory: URL
    private let foreignWords: @Sendable (_ text: String, _ lang: String) -> [String]
    private let worker = MLXWorker.shared

    private let lock = NSLock()
    private var _loaded = false
    private var _loadSeconds: Double?

    /// Worker-thread confined.
    private var engine: SteeringEngine?

    public init(modelDirectory: URL, foreignWords: @escaping @Sendable (_ text: String, _ lang: String) -> [String]) {
        self.modelDirectory = modelDirectory
        self.foreignWords = foreignWords
    }

    public var isLoaded: Bool { lock.lock(); defer { lock.unlock() }; return _loaded }
    public var loadSeconds: Double? { lock.lock(); defer { lock.unlock() }; return _loadSeconds }

    /// Loads weights + tokenizer and warms the kernels. Idempotent.
    public func load() async throws {
        _ = try await worker.submit { [self] in try ensureLoaded() }
    }

    /// Frees the weights and the MLX buffer cache.
    public func unload() async {
        _ = try? await worker.submit { [self] in
            engine = nil
            Memory.clearCache()
            lock.lock(); _loaded = false; _loadSeconds = nil; lock.unlock()
        }
    }

    public func transcribe(
        wav: Data, expected: [String]?, confusables: [String]?, boostPhrases: [String]?,
        homophonePairs: [[String]]?, margin: Double?, lead: Double, enableBoost: Bool, lang: String?
    ) async throws -> [String: Any] {
        try await worker.submit { [self] in
            try ensureLoaded().transcribe(
                wav: wav, expected: expected, confusables: confusables, boostPhrases: boostPhrases,
                homophonePairs: homophonePairs, margin: margin, lead: lead, enableBoost: enableBoost, lang: lang)
        }
    }

    public func transcribePartial(
        wav: Data, lang: String?, expected: [String]?, homophonePairs: [[String]]?, margin: Double?
    ) async throws -> [String: Any] {
        try await worker.submit { [self] in
            try ensureLoaded().transcribePartial(
                wav: wav, lang: lang, expected: expected, homophonePairs: homophonePairs, margin: margin)
        }
    }

    /// First speech onset in ms from frame energy (`_onset_ms`), for 16 kHz mono float audio.
    public static func onsetMs(pcm: [Float], sampleRate: Int = 16000) -> Int? {
        WAV.onsetMs(pcm, sr: sampleRate)
    }

    /// 16 kHz mono float32 samples of WAV bytes (`_decode_wav_b64` minus base64).
    public static func decodeWAV(_ wav: Data) throws -> (pcm: [Float], durationSeconds: Double) {
        let r = try WAV.decode(wav)
        return (r.pcm, r.duration)
    }

    // MARK: - Worker side

    private func ensureLoaded() throws -> SteeringEngine {
        if let engine { return engine }
        let t0 = Date()
        Memory.cacheLimit = Self.mlxCacheLimitBytes
        let e = try SteeringEngine(directory: modelDirectory, modelID: Self.modelID, foreignWords: foreignWords)
        e.warmUp()
        engine = e
        let secs = pyRound(Date().timeIntervalSince(t0), 2)
        lock.lock(); _loaded = true; _loadSeconds = secs; lock.unlock()
        return e
    }
}

// MARK: - Debug (parity tooling only)

extension QwenSteeredASR {
    /// Writes the decoded audio, log-mel features and audio embeddings of a clip to a
    /// safetensors file and returns the prompt ids and the language posterior.
    @_spi(Debug) public func debugDump(wav: Data, to url: URL) async throws -> [String: Any] {
        try await worker.submit { [self] in
            let e = try ensureLoaded()
            defer { Memory.clearCache() }
            let (pcm, _) = try WAV.decode(wav)
            let mel = WhisperFeatures.logMel(pcm, nMels: e.model.config.audioConfig.numMelBins)
            let af = e.model.audioTower(mel)
            let base = e.prefill(af, context: "")
            try MLX.save(arrays: ["pcm": MLXArray(pcm), "mel": mel, "af": af.asType(.float32)], url: url)
            return [
                "pre": e.tok.encode("<|im_start|>system\n<|im_end|>\n<|im_start|>user\n<|audio_start|>"),
                "post": e.ids.post, "lang_lp": base.langLP, "stop": e.ids.stop, "eos_all": Array(e.ids.eosAll).sorted(),
            ]
        }
    }

    /// Token ids (`encode(add_special_tokens=False)`), decoded text and the steering surface
    /// forms / bodies of each string, for tokenizer parity checks.
    @_spi(Debug) public func debugTokenize(_ texts: [String], homophonePairs: [[String]]? = nil) async throws -> [[String: Any]] {
        try await worker.submit { [self] in
            let e = try ensureLoaded()
            return texts.map { t in
                let ids = e.tok.encode(t)
                let (p, x) = LineForms.lineForms(t, homophonePairs)
                return ["ids": ids, "decoded": e.tok.decode(ids), "primary": p, "extra": x, "bodies": LineForms.bodies(t, homophonePairs)]
            }
        }
    }
}
