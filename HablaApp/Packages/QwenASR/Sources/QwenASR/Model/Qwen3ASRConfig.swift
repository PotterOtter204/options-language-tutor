//
//  Qwen3ASRConfig.swift
//  QwenASR
//
//  Vendored from mlx-audio-swift (MLXAudioSTT/Models/Qwen3ASR/Qwen3ASRConfig.swift,
//  created by Prince Canuma on 06/02/2026), MIT License, Copyright (c) 2025 Prince Canuma.
//  See NOTICE. Trimmed to Qwen3-ASR (no forced aligner) and made independent of MLXAudioCore.
//

import Foundation

public struct Qwen3AudioEncoderConfig: Codable, Sendable {
    public var numMelBins: Int
    public var encoderLayers: Int
    public var encoderAttentionHeads: Int
    public var encoderFfnDim: Int
    public var dModel: Int
    public var scaleEmbedding: Bool
    public var maxSourcePositions: Int
    public var nWindow: Int
    public var outputDim: Int
    public var nWindowInfer: Int
    public var convChunksize: Int
    public var downsampleHiddenSize: Int

    enum CodingKeys: String, CodingKey {
        case numMelBins = "num_mel_bins"
        case encoderLayers = "encoder_layers"
        case encoderAttentionHeads = "encoder_attention_heads"
        case encoderFfnDim = "encoder_ffn_dim"
        case dModel = "d_model"
        case scaleEmbedding = "scale_embedding"
        case maxSourcePositions = "max_source_positions"
        case nWindow = "n_window"
        case outputDim = "output_dim"
        case nWindowInfer = "n_window_infer"
        case convChunksize = "conv_chunksize"
        case downsampleHiddenSize = "downsample_hidden_size"
    }

    public init(from decoder: Swift.Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        numMelBins = try c.decodeIfPresent(Int.self, forKey: .numMelBins) ?? 128
        encoderLayers = try c.decodeIfPresent(Int.self, forKey: .encoderLayers) ?? 24
        encoderAttentionHeads = try c.decodeIfPresent(Int.self, forKey: .encoderAttentionHeads) ?? 16
        encoderFfnDim = try c.decodeIfPresent(Int.self, forKey: .encoderFfnDim) ?? 4096
        dModel = try c.decodeIfPresent(Int.self, forKey: .dModel) ?? 1024
        scaleEmbedding = try c.decodeIfPresent(Bool.self, forKey: .scaleEmbedding) ?? false
        maxSourcePositions = try c.decodeIfPresent(Int.self, forKey: .maxSourcePositions) ?? 1500
        nWindow = try c.decodeIfPresent(Int.self, forKey: .nWindow) ?? 50
        outputDim = try c.decodeIfPresent(Int.self, forKey: .outputDim) ?? 2048
        nWindowInfer = try c.decodeIfPresent(Int.self, forKey: .nWindowInfer) ?? 800
        convChunksize = try c.decodeIfPresent(Int.self, forKey: .convChunksize) ?? 500
        downsampleHiddenSize = try c.decodeIfPresent(Int.self, forKey: .downsampleHiddenSize) ?? 480
    }
}

public struct Qwen3TextConfig: Codable, Sendable {
    public var vocabSize: Int
    public var hiddenSize: Int
    public var intermediateSize: Int
    public var numHiddenLayers: Int
    public var numAttentionHeads: Int
    public var numKeyValueHeads: Int
    public var headDim: Int
    public var rmsNormEps: Float
    public var tieWordEmbeddings: Bool
    public var ropeTheta: Float

    enum CodingKeys: String, CodingKey {
        case vocabSize = "vocab_size"
        case hiddenSize = "hidden_size"
        case intermediateSize = "intermediate_size"
        case numHiddenLayers = "num_hidden_layers"
        case numAttentionHeads = "num_attention_heads"
        case numKeyValueHeads = "num_key_value_heads"
        case headDim = "head_dim"
        case rmsNormEps = "rms_norm_eps"
        case tieWordEmbeddings = "tie_word_embeddings"
        case ropeTheta = "rope_theta"
    }

    public init(from decoder: Swift.Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        vocabSize = try c.decodeIfPresent(Int.self, forKey: .vocabSize) ?? 151936
        hiddenSize = try c.decodeIfPresent(Int.self, forKey: .hiddenSize) ?? 1024
        intermediateSize = try c.decodeIfPresent(Int.self, forKey: .intermediateSize) ?? 3072
        numHiddenLayers = try c.decodeIfPresent(Int.self, forKey: .numHiddenLayers) ?? 28
        numAttentionHeads = try c.decodeIfPresent(Int.self, forKey: .numAttentionHeads) ?? 16
        numKeyValueHeads = try c.decodeIfPresent(Int.self, forKey: .numKeyValueHeads) ?? 8
        headDim = try c.decodeIfPresent(Int.self, forKey: .headDim) ?? 128
        rmsNormEps = try c.decodeIfPresent(Float.self, forKey: .rmsNormEps) ?? 1e-6
        tieWordEmbeddings = try c.decodeIfPresent(Bool.self, forKey: .tieWordEmbeddings) ?? true
        ropeTheta = try c.decodeIfPresent(Float.self, forKey: .ropeTheta) ?? 1_000_000
    }
}

/// Affine quantization of the checkpoint (`"quantization": {"group_size", "bits", "mode"}`),
/// optionally with per-layer overrides (`"<path>": {...}` or `"<path>": false`).
public struct Qwen3Quantization: Sendable {
    public var groupSize: Int
    public var bits: Int
    public var mode: String
    public var perLayer: [String: (groupSize: Int, bits: Int)?]

    func forLayer(_ path: String) -> (groupSize: Int, bits: Int)? {
        if let entry = perLayer[path] { return entry }
        return (groupSize, bits)
    }
}

public struct Qwen3ASRConfig: Sendable {
    public var audioConfig: Qwen3AudioEncoderConfig
    public var textConfig: Qwen3TextConfig
    public var audioTokenId: Int
    public var supportLanguages: [String]
    public var quantization: Qwen3Quantization?

    public static func load(from url: URL) throws -> Qwen3ASRConfig {
        let data = try Data(contentsOf: url)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw QwenASRError.badModel("config.json is not an object")
        }
        let thinker = (root["thinker_config"] as? [String: Any]) ?? root
        func decode<T: Decodable>(_ type: T.Type, _ any: Any?) throws -> T {
            let obj = (any as? [String: Any]) ?? [:]
            return try JSONDecoder().decode(T.self, from: JSONSerialization.data(withJSONObject: obj))
        }
        let audio = try decode(Qwen3AudioEncoderConfig.self, thinker["audio_config"])
        let text = try decode(Qwen3TextConfig.self, thinker["text_config"])
        var quant: Qwen3Quantization? = nil
        if let q = (root["quantization"] as? [String: Any]) ?? (root["quantization_config"] as? [String: Any]) {
            var perLayer: [String: (groupSize: Int, bits: Int)?] = [:]
            let g = (q["group_size"] as? Int) ?? 64
            let b = (q["bits"] as? Int) ?? 8
            for (k, v) in q where !["group_size", "bits", "mode"].contains(k) {
                if let d = v as? [String: Any] {
                    perLayer[k] = ((d["group_size"] as? Int) ?? g, (d["bits"] as? Int) ?? b)
                } else if let flag = v as? Bool, flag == false {
                    perLayer[k] = .some(nil)
                }
            }
            quant = Qwen3Quantization(groupSize: g, bits: b, mode: (q["mode"] as? String) ?? "affine", perLayer: perLayer)
        }
        return Qwen3ASRConfig(
            audioConfig: audio,
            textConfig: text,
            audioTokenId: (thinker["audio_token_id"] as? Int) ?? 151676,
            supportLanguages: (root["support_languages"] as? [String]) ?? [],
            quantization: quant
        )
    }
}

public enum QwenASRError: Error, LocalizedError {
    case badModel(String)
    case badAudio(String)
    case notLoaded

    public var errorDescription: String? {
        switch self {
        case .badModel(let s): return "Qwen3-ASR model: \(s)"
        case .badAudio(let s): return "Audio: \(s)"
        case .notLoaded: return "Qwen3-ASR model is not loaded"
        }
    }
}
