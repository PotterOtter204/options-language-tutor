//
//  Qwen3ASRModel.swift
//  QwenASR
//
//  Vendored from mlx-audio-swift (MLXAudioSTT/Models/Qwen3ASR/Qwen3ASR.swift, created by
//  Prince Canuma on 06/02/2026), MIT License, Copyright (c) 2025 Prince Canuma. See NOTICE.
//
//  Changes: the module tree is public (the steering engine drives the decoder directly);
//  the audio encoder follows the Python mlx-audio 0.6.8 implementation step by step
//  (chunk padding to the longest chunk, one block-diagonal attention mask over all windows,
//  query pre-scaling); the decoder uses `QwenKVCache` with the Python mask rules
//  ("causal" for multi-token steps, none for one token) and the `_rope_safe` workaround;
//  generation / streaming / chunking code is removed.
//

import Foundation
import MLX
import MLXFast
import MLXNN

// MARK: - Helpers

private func floorDiv(_ a: Int, _ b: Int) -> Int {
    Int((Double(a) / Double(b)).rounded(.down))
}

/// `_get_feat_extract_output_lengths` (Python semantics, floor division).
func qwenFeatExtractOutputLength(_ inputLength: Int) -> Int {
    let leave = inputLength % 100
    let featLengths = floorDiv(leave - 1, 2) + 1
    return floorDiv(floorDiv(featLengths - 1, 2) + 1 - 1, 2) + 1 + (inputLength / 100) * 13
}

// MARK: - Sinusoidal Position Embedding

final class Qwen3ASRSinusoidalPE: Module {
    let _positionalEmbedding: MLXArray

    init(length: Int, channels: Int, maxTimescale: Float = 10000.0) {
        precondition(channels % 2 == 0, "SinusoidalPE channels must be even")
        let logTimescaleIncrement = log(maxTimescale) / Float(channels / 2 - 1)
        let invTimescales = MLX.exp(-logTimescaleIncrement * MLXArray(0..<(channels / 2)).asType(.float32))
        let positions = MLXArray(0..<length).asType(.float32).reshaped(-1, 1)
        let scaledTime = positions * invTimescales.reshaped(1, -1)
        self._positionalEmbedding = MLX.concatenated([MLX.sin(scaledTime), MLX.cos(scaledTime)], axis: 1)
        super.init()
    }

    func callAsFunction(_ seqLen: Int) -> MLXArray {
        _positionalEmbedding[0..<seqLen]
    }
}

// MARK: - Audio Encoder

final class Qwen3ASRAttention: Module {
    let embedDim: Int
    let numHeads: Int
    let headDim: Int
    let scaling: Float

    @ModuleInfo(key: "q_proj") var qProj: Linear
    @ModuleInfo(key: "k_proj") var kProj: Linear
    @ModuleInfo(key: "v_proj") var vProj: Linear
    @ModuleInfo(key: "out_proj") var outProj: Linear

    init(_ config: Qwen3AudioEncoderConfig) {
        embedDim = config.dModel
        numHeads = config.encoderAttentionHeads
        headDim = embedDim / numHeads
        scaling = pow(Float(headDim), -0.5)
        _qProj.wrappedValue = Linear(embedDim, embedDim, bias: true)
        _kProj.wrappedValue = Linear(embedDim, embedDim, bias: true)
        _vProj.wrappedValue = Linear(embedDim, embedDim, bias: true)
        _outProj.wrappedValue = Linear(embedDim, embedDim, bias: true)
    }

    func callAsFunction(_ x: MLXArray, mask: MLXArray?) -> MLXArray {
        let B = x.dim(0), L = x.dim(1)
        let q = (qProj(x) * scaling).reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
        let k = kProj(x).reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
        let v = vProj(x).reshaped(B, L, numHeads, headDim).transposed(0, 2, 1, 3)
        let o = MLXFast.scaledDotProductAttention(
            queries: q, keys: k, values: v, scale: 1.0, mask: mask.map { .array($0) } ?? .none)
        return outProj(o.transposed(0, 2, 1, 3).reshaped(B, L, embedDim))
    }
}

final class Qwen3ASRAudioEncoderLayer: Module {
    @ModuleInfo(key: "self_attn") var selfAttn: Qwen3ASRAttention
    @ModuleInfo(key: "self_attn_layer_norm") var selfAttnLayerNorm: LayerNorm
    @ModuleInfo(key: "fc1") var fc1: Linear
    @ModuleInfo(key: "fc2") var fc2: Linear
    @ModuleInfo(key: "final_layer_norm") var finalLayerNorm: LayerNorm

    init(_ config: Qwen3AudioEncoderConfig) {
        _selfAttn.wrappedValue = Qwen3ASRAttention(config)
        _selfAttnLayerNorm.wrappedValue = LayerNorm(dimensions: config.dModel)
        _fc1.wrappedValue = Linear(config.dModel, config.encoderFfnDim)
        _fc2.wrappedValue = Linear(config.encoderFfnDim, config.dModel)
        _finalLayerNorm.wrappedValue = LayerNorm(dimensions: config.dModel)
    }

    func callAsFunction(_ x: MLXArray, mask: MLXArray?) -> MLXArray {
        var h = x + selfAttn(selfAttnLayerNorm(x), mask: mask)
        h = h + fc2(gelu(fc1(finalLayerNorm(h))))
        return h
    }
}

public final class Qwen3ASRAudioEncoder: Module {
    let config: Qwen3AudioEncoderConfig

    @ModuleInfo(key: "conv2d1") var conv2d1: Conv2d
    @ModuleInfo(key: "conv2d2") var conv2d2: Conv2d
    @ModuleInfo(key: "conv2d3") var conv2d3: Conv2d
    @ModuleInfo(key: "conv_out") var convOut: Linear
    @ModuleInfo(key: "layers") var layers: [Qwen3ASRAudioEncoderLayer]
    @ModuleInfo(key: "ln_post") var lnPost: LayerNorm
    @ModuleInfo(key: "proj1") var proj1: Linear
    @ModuleInfo(key: "proj2") var proj2: Linear

    let positionalEmbedding: Qwen3ASRSinusoidalPE

    init(_ config: Qwen3AudioEncoderConfig) {
        self.config = config
        let d = config.downsampleHiddenSize
        _conv2d1.wrappedValue = Conv2d(inputChannels: 1, outputChannels: d, kernelSize: 3, stride: 2, padding: 1)
        _conv2d2.wrappedValue = Conv2d(inputChannels: d, outputChannels: d, kernelSize: 3, stride: 2, padding: 1)
        _conv2d3.wrappedValue = Conv2d(inputChannels: d, outputChannels: d, kernelSize: 3, stride: 2, padding: 1)
        let freqAfterConv = ((((config.numMelBins + 1) / 2) + 1) / 2 + 1) / 2
        _convOut.wrappedValue = Linear(d * freqAfterConv, config.dModel, bias: false)
        positionalEmbedding = Qwen3ASRSinusoidalPE(length: config.maxSourcePositions, channels: config.dModel)
        _layers.wrappedValue = (0..<config.encoderLayers).map { _ in Qwen3ASRAudioEncoderLayer(config) }
        _lnPost.wrappedValue = LayerNorm(dimensions: config.dModel)
        _proj1.wrappedValue = Linear(config.dModel, config.dModel)
        _proj2.wrappedValue = Linear(config.dModel, config.outputDim)
    }

    /// One utterance: features [nMels, frames] -> audio embeddings [N, outputDim].
    /// Mirrors `AudioEncoder.__call__` of mlx-audio (batch of one, full attention mask).
    public func callAsFunction(_ features: MLXArray) -> MLXArray {
        let featLen = features.dim(1)
        let chunkSize = config.nWindow * 2
        let numChunks = Int((Double(featLen) / Double(chunkSize)).rounded(.up))
        var chunkLengths: [Int] = []
        var chunks: [MLXArray] = []
        var pos = 0
        for j in 0..<numChunks {
            let rem = featLen % chunkSize
            let clen = j == numChunks - 1 ? (rem == 0 ? chunkSize : rem) : chunkSize
            chunks.append(features[0..., pos..<(pos + clen)])
            chunkLengths.append(clen)
            pos += clen
        }
        let maxChunkLen = chunkLengths.max() ?? chunkSize
        let padded = zip(chunks, chunkLengths).map { chunk, clen in
            clen < maxChunkLen ? MLX.padded(chunk, widths: [IntOrPair((0, 0)), IntOrPair((0, maxChunkLen - clen))]) : chunk
        }
        let lensAfterCnn = chunkLengths.map(qwenFeatExtractOutputLength)
        let maxLenAfterCnn = lensAfterCnn.max() ?? 0

        var x = MLX.stacked(padded, axis: 0).expandedDimensions(axis: -1)  // [b, mels, t, 1]
        x = gelu(conv2d1(x))
        x = gelu(conv2d2(x))
        x = gelu(conv2d3(x))
        let b = x.dim(0), f = x.dim(1), t = x.dim(2), c = x.dim(3)
        x = convOut(x.transposed(0, 2, 3, 1).reshaped(b, t, c * f))
        x = x + positionalEmbedding(x.dim(1)).expandedDimensions(axis: 0)

        var hidden = MLX.concatenated((0..<b).map { x[$0, 0..<lensAfterCnn[$0]] }, axis: 0)

        // block-diagonal attention over windows of n_window_infer frames
        let afterCnnTotal = qwenFeatExtractOutputLength(featLen)
        let windowAfterCnn = maxLenAfterCnn * (config.nWindowInfer / chunkSize)
        var cu = [0]
        for _ in 0..<(afterCnnTotal / windowAfterCnn) { cu.append(cu.last! + windowAfterCnn) }
        if afterCnnTotal % windowAfterCnn != 0 { cu.append(cu.last! + afterCnnTotal % windowAfterCnn) }
        let seqLen = hidden.dim(0)
        var maskValues = [Float](repeating: -1e9, count: seqLen * seqLen)
        for i in 0..<(cu.count - 1) {
            let s = min(cu[i], seqLen), e = min(cu[i + 1], seqLen)
            guard s < e else { continue }
            for r in s..<e { for cc in s..<e { maskValues[r * seqLen + cc] = 0 } }
        }
        let mask = MLXArray(maskValues).reshaped(1, 1, seqLen, seqLen).asType(hidden.dtype)

        hidden = hidden.expandedDimensions(axis: 0)
        for layer in layers { hidden = layer(hidden, mask: mask) }
        hidden = hidden[0]
        hidden = lnPost(hidden)
        hidden = gelu(proj1(hidden))
        return proj2(hidden)
    }
}

// MARK: - Text Decoder

/// mx.fast.rope corrupts batch rows > 0 for B > 1, L == 1 (see mlx-audio `_rope_safe`).
private func ropeSafe(_ rope: RoPE, _ x: MLXArray, offset: Int) -> MLXArray {
    if x.ndim == 4 && x.dim(0) > 1 && x.dim(2) == 1 {
        let y = rope(MLX.concatenated([x, MLX.zeros(like: x)], axis: 2), offset: offset)
        return y[0..., 0..., 0..<1, 0...]
    }
    return rope(x, offset: offset)
}

final class Qwen3ASRTextAttention: Module {
    let numHeads: Int
    let numKvHeads: Int
    let headDim: Int
    let scale: Float

    @ModuleInfo(key: "q_proj") var qProj: Linear
    @ModuleInfo(key: "k_proj") var kProj: Linear
    @ModuleInfo(key: "v_proj") var vProj: Linear
    @ModuleInfo(key: "o_proj") var oProj: Linear
    @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
    @ModuleInfo(key: "k_norm") var kNorm: RMSNorm

    let rope: RoPE

    init(_ config: Qwen3TextConfig) {
        numHeads = config.numAttentionHeads
        numKvHeads = config.numKeyValueHeads
        headDim = config.headDim
        scale = pow(Float(config.headDim), -0.5)
        _qProj.wrappedValue = Linear(config.hiddenSize, numHeads * headDim, bias: false)
        _kProj.wrappedValue = Linear(config.hiddenSize, numKvHeads * headDim, bias: false)
        _vProj.wrappedValue = Linear(config.hiddenSize, numKvHeads * headDim, bias: false)
        _oProj.wrappedValue = Linear(numHeads * headDim, config.hiddenSize, bias: false)
        _qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
        _kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: config.rmsNormEps)
        rope = RoPE(dimensions: headDim, traditional: false, base: config.ropeTheta)
    }

    func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: QwenKVCache?) -> MLXArray {
        let B = x.dim(0), L = x.dim(1)
        var q = qNorm(qProj(x).reshaped(B, L, numHeads, headDim)).transposed(0, 2, 1, 3)
        var k = kNorm(kProj(x).reshaped(B, L, numKvHeads, headDim)).transposed(0, 2, 1, 3)
        var v = vProj(x).reshaped(B, L, numKvHeads, headDim).transposed(0, 2, 1, 3)
        let offset = cache?.offset ?? 0
        q = ropeSafe(rope, q, offset: offset)
        k = ropeSafe(rope, k, offset: offset)
        if let cache { (k, v) = cache.update(keys: k, values: v) }
        let o = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: mask)
        return oProj(o.transposed(0, 2, 1, 3).reshaped(B, L, -1))
    }
}

final class Qwen3ASRTextMLP: Module {
    @ModuleInfo(key: "gate_proj") var gateProj: Linear
    @ModuleInfo(key: "up_proj") var upProj: Linear
    @ModuleInfo(key: "down_proj") var downProj: Linear

    init(_ config: Qwen3TextConfig) {
        _gateProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
        _upProj.wrappedValue = Linear(config.hiddenSize, config.intermediateSize, bias: false)
        _downProj.wrappedValue = Linear(config.intermediateSize, config.hiddenSize, bias: false)
    }

    func callAsFunction(_ x: MLXArray) -> MLXArray {
        downProj(silu(gateProj(x)) * upProj(x))
    }
}

final class Qwen3ASRTextDecoderLayer: Module {
    @ModuleInfo(key: "self_attn") var selfAttn: Qwen3ASRTextAttention
    @ModuleInfo(key: "mlp") var mlp: Qwen3ASRTextMLP
    @ModuleInfo(key: "input_layernorm") var inputLayernorm: RMSNorm
    @ModuleInfo(key: "post_attention_layernorm") var postAttentionLayernorm: RMSNorm

    init(_ config: Qwen3TextConfig) {
        _selfAttn.wrappedValue = Qwen3ASRTextAttention(config)
        _mlp.wrappedValue = Qwen3ASRTextMLP(config)
        _inputLayernorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
        _postAttentionLayernorm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    }

    func callAsFunction(_ x: MLXArray, mask: MLXFast.ScaledDotProductAttentionMaskMode, cache: QwenKVCache?) -> MLXArray {
        let h = x + selfAttn(inputLayernorm(x), mask: mask, cache: cache)
        return h + mlp(postAttentionLayernorm(h))
    }
}

public final class Qwen3ASRTextModel: Module {
    @ModuleInfo(key: "embed_tokens") public var embedTokens: Embedding
    @ModuleInfo(key: "layers") var layers: [Qwen3ASRTextDecoderLayer]
    @ModuleInfo(key: "norm") var norm: RMSNorm

    init(_ config: Qwen3TextConfig) {
        _embedTokens.wrappedValue = Embedding(embeddingCount: config.vocabSize, dimensions: config.hiddenSize)
        _layers.wrappedValue = (0..<config.numHiddenLayers).map { _ in Qwen3ASRTextDecoderLayer(config) }
        _norm.wrappedValue = RMSNorm(dimensions: config.hiddenSize, eps: config.rmsNormEps)
    }

    public var layerCount: Int { layers.count }

    /// Final-norm hidden states [B, L, H] (Python `model.model(...)`).
    public func callAsFunction(inputIds: MLXArray? = nil, inputsEmbeds: MLXArray? = nil, cache: [QwenKVCache]?) -> MLXArray {
        var h = inputsEmbeds ?? embedTokens(inputIds!)
        let mask: MLXFast.ScaledDotProductAttentionMaskMode = h.dim(1) > 1 ? .causal : .none
        for (i, layer) in layers.enumerated() {
            h = layer(h, mask: mask, cache: cache?[i])
        }
        return norm(h)
    }
}

// MARK: - Model

public final class Qwen3ASRModel: Module {
    public let config: Qwen3ASRConfig

    @ModuleInfo(key: "audio_tower") public var audioTower: Qwen3ASRAudioEncoder
    @ModuleInfo(key: "model") public var model: Qwen3ASRTextModel
    @ModuleInfo(key: "lm_head") public var lmHead: Linear?

    public init(_ config: Qwen3ASRConfig) {
        self.config = config
        _audioTower.wrappedValue = Qwen3ASRAudioEncoder(config.audioConfig)
        _model.wrappedValue = Qwen3ASRTextModel(config.textConfig)
        _lmHead.wrappedValue = config.textConfig.tieWordEmbeddings
            ? nil : Linear(config.textConfig.hiddenSize, config.textConfig.vocabSize, bias: false)
    }

    /// float32 vocabulary logits of hidden states (Python `_logits`).
    public func logits(_ hidden: MLXArray) -> MLXArray {
        if let lmHead { return lmHead(hidden).asType(.float32) }
        return model.embedTokens.asLinear(hidden).asType(.float32)
    }

    public func makeCache() -> [QwenKVCache] {
        (0..<model.layerCount).map { _ in QwenKVCache() }
    }

    /// 16 kHz mono float audio -> audio embeddings [N, outputDim] (~13 per second).
    public func encodeAudio(_ pcm: [Float]) -> MLXArray {
        let feats = WhisperFeatures.logMel(pcm, nMels: config.audioConfig.numMelBins)
        return audioTower(feats)
    }

    // MARK: Loading

    static func sanitize(weights: [String: MLXArray], skipLmHead: Bool) -> [String: MLXArray] {
        var out: [String: MLXArray] = [:]
        let isFormatted = !weights.keys.contains { $0.hasPrefix("thinker.") }
        for (key, var value) in weights {
            var k = key
            if k.hasPrefix("thinker.") { k = String(k.dropFirst("thinker.".count)) }
            if skipLmHead && k == "lm_head.weight" { continue }
            if !isFormatted && k.contains("conv2d") && k.contains("weight") && value.ndim == 4 {
                value = value.transposed(0, 2, 3, 1)
            }
            out[k] = value
        }
        return out
    }

    public static func load(directory: URL) throws -> Qwen3ASRModel {
        let config = try Qwen3ASRConfig.load(from: directory.appendingPathComponent("config.json"))
        let model = Qwen3ASRModel(config)
        var weights: [String: MLXArray] = [:]
        let files = try FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
            .filter { $0.pathExtension == "safetensors" }
            .sorted { $0.lastPathComponent < $1.lastPathComponent }
        guard !files.isEmpty else { throw QwenASRError.badModel("no .safetensors in \(directory.path)") }
        for file in files {
            weights.merge(try MLX.loadArrays(url: file)) { _, new in new }
        }
        let sanitized = sanitize(weights: weights, skipLmHead: config.textConfig.tieWordEmbeddings)
        if let q = config.quantization {
            quantize(model: model) { path, _ in
                if path.hasPrefix("audio_tower") { return nil }
                guard sanitized["\(path).scales"] != nil, let gb = q.forLayer(path) else { return nil }
                return (gb.groupSize, gb.bits, .affine)
            }
        }
        try model.update(parameters: ModuleParameters.unflattened(sanitized), verify: .all)
        eval(model)
        return model
    }
}
