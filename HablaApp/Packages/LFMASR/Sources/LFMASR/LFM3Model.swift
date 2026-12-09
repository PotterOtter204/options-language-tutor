// LFM3-Omni text + audio path, ported from mlx-vlm 0.8.0:
//   models/lfm3/language.py      (LFM3 hybrid backbone: short-conv + gated GQA attention,
//                                 full and sliding-window layers, partial RoPE, sandwich norms)
//   models/lfm3_audio/audio.py   (downsampler, LFM2 trunk, projector)
//   models/lfm2/language.py      (LFM2 decoder layers used by the audio trunk)
// Only what ASR needs: no vision tower, depth decoder, codebook embedding or codec.

import Foundation
import MLX
import MLXFast
import MLXNN

// MARK: - Config

struct LFM3Config {
    struct Text {
        var hiddenSize = 2048
        var numHeads = 16
        var numKVHeads = 4
        var headDim = 128
        var intermediateSize = 7680
        var normEps: Float = 1e-5
        var convLCache = 7
        var convBias = false
        var layerTypes: [String] = []
        var slidingWindow = 256
        var useSandwichNorm = true
        var tieWordEmbeddings = true
        var vocabSize = 128000
        var ropeTheta: [String: Double] = ["full_attention": 1e6, "sliding_attention": 1e4]
        var ropePartial: [String: Double] = ["full_attention": 0.5, "sliding_attention": 1.0]
    }
    struct Audio {
        var convChannels = 256
        var hiddenSize = 768
        var numMelBins = 128
        var slidingWindow = 32
        // LFM2 trunk
        var trunkHidden = 768
        var trunkHeads = 8
        var trunkKVHeads = 4
        var trunkLayerTypes: [String] = []
        var trunkConvLCache = 3
        var trunkNormEps: Float = 1e-5
        var trunkRopeTheta: Double = 1e6
        var trunkFFDim = 1792
    }
    var text = Text()
    var audio = Audio()
    var audioTokenID = 125031
    var audioOutTokenID = 125032
    var imageTokenID = 125030
    var videoTokenID = 125029
    var eosTokenIDs: [Int] = [124900, 125014]
    var quantGroupSize = 64
    var quantBits = 8

    static func load(_ url: URL) throws -> LFM3Config {
        let data = try Data(contentsOf: url)
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw LFMASRError.badConfig("config.json is not an object")
        }
        var c = LFM3Config()
        func int(_ d: [String: Any], _ k: String) -> Int? { (d[k] as? NSNumber)?.intValue }
        func dbl(_ d: [String: Any], _ k: String) -> Double? { (d[k] as? NSNumber)?.doubleValue }
        guard let t = root["text_config"] as? [String: Any] else { throw LFMASRError.badConfig("no text_config") }
        c.text.hiddenSize = int(t, "hidden_size") ?? c.text.hiddenSize
        c.text.numHeads = int(t, "num_attention_heads") ?? c.text.numHeads
        c.text.numKVHeads = int(t, "num_key_value_heads") ?? c.text.numKVHeads
        c.text.headDim = int(t, "head_dim") ?? (c.text.hiddenSize / c.text.numHeads)
        c.text.intermediateSize = int(t, "intermediate_size") ?? c.text.intermediateSize
        c.text.normEps = Float(dbl(t, "norm_eps") ?? 1e-5)
        c.text.convLCache = int(t, "conv_L_cache") ?? 7
        c.text.convBias = (t["conv_bias"] as? Bool) ?? false
        c.text.layerTypes = (t["layer_types"] as? [String]) ?? []
        c.text.slidingWindow = int(t, "sliding_window") ?? 256
        c.text.useSandwichNorm = (t["use_sandwich_norm"] as? Bool) ?? true
        c.text.tieWordEmbeddings = (t["tie_word_embeddings"] as? Bool) ?? true
        c.text.vocabSize = int(t, "vocab_size") ?? 128000
        if let rp = t["rope_parameters"] as? [String: Any] {
            for (k, v) in rp {
                guard let d = v as? [String: Any] else { continue }
                if let th = dbl(d, "rope_theta") { c.text.ropeTheta[k] = th }
                c.text.ropePartial[k] = dbl(d, "partial_rotary_factor") ?? 1.0
            }
        }
        if c.text.layerTypes.isEmpty { throw LFMASRError.badConfig("LFM3 requires layer_types") }

        guard let a = root["audio_encoder_config"] as? [String: Any],
              let at = a["text_config"] as? [String: Any]
        else { throw LFMASRError.badConfig("no audio_encoder_config") }
        c.audio.convChannels = int(a, "conv_channels") ?? 256
        c.audio.hiddenSize = int(a, "hidden_size") ?? 768
        c.audio.numMelBins = int(a, "num_mel_bins") ?? 128
        c.audio.slidingWindow = int(a, "sliding_window") ?? 32
        c.audio.trunkHidden = int(at, "hidden_size") ?? 768
        c.audio.trunkHeads = int(at, "num_attention_heads") ?? 8
        c.audio.trunkKVHeads = int(at, "num_key_value_heads") ?? c.audio.trunkHeads
        c.audio.trunkLayerTypes = (at["layer_types"] as? [String]) ?? []
        c.audio.trunkConvLCache = int(at, "conv_L_cache") ?? 3
        c.audio.trunkNormEps = Float(dbl(at, "norm_eps") ?? 1e-5)
        if let rp = at["rope_parameters"] as? [String: Any], let th = dbl(rp, "rope_theta") {
            c.audio.trunkRopeTheta = th
        } else if let th = dbl(at, "rope_theta") {
            c.audio.trunkRopeTheta = th
        }
        // LFM2 MLP width (block_auto_adjust_ff_dim)
        var ff = int(at, "block_ff_dim") ?? int(at, "intermediate_size") ?? 2560
        if (at["block_auto_adjust_ff_dim"] as? Bool) ?? true {
            ff = Int(Double(2 * ff) / 3.0)
            if let m = dbl(at, "block_ffn_dim_multiplier") { ff = Int(m * Double(ff)) }
            let mult = int(at, "block_multiple_of") ?? 256
            ff = mult * ((ff + mult - 1) / mult)
        }
        c.audio.trunkFFDim = ff

        c.audioTokenID = int(root, "audio_token_id") ?? c.audioTokenID
        c.audioOutTokenID = int(root, "audio_out_token_id") ?? c.audioOutTokenID
        c.imageTokenID = int(root, "image_token_id") ?? c.imageTokenID
        c.videoTokenID = int(root, "video_token_id") ?? c.videoTokenID
        if let e = root["eos_token_id"] as? [NSNumber] {
            c.eosTokenIDs = e.map { $0.intValue }
        } else if let e = root["eos_token_id"] as? NSNumber {
            c.eosTokenIDs = [e.intValue]
        }
        if let q = (root["quantization"] ?? root["quantization_config"]) as? [String: Any] {
            c.quantGroupSize = int(q, "group_size") ?? 64
            c.quantBits = int(q, "bits") ?? 8
        }
        return c
    }
}

// MARK: - LFM3 backbone

/// Per-layer state continuing from a prefix: conv inputs or attention keys/values.
/// Arrays are never mutated in place, so a cache built from a snapshot shares its arrays.
final class LayerCache {
    var conv: MLXArray?  // [B, K-1, H]
    var keys: MLXArray?  // [B, kvH, T, D]
    var values: MLXArray?
    var offset = 0

    init() {}
    init(conv: MLXArray?, keys: MLXArray?, values: MLXArray?, offset: Int) {
        self.conv = conv
        self.keys = keys
        self.values = values
        self.offset = offset
    }
}

/// LFM3 rotary embedding: rotates matching coordinates of both head halves; the trailing
/// (NoPE) pairs of a partial-rotary layer keep frequency 0.
struct LFM3Rope {
    let dim: Int
    let invFreq: MLXArray  // [dim/2] float32

    init(dim: Int, base: Double, partial: Double) {
        self.dim = dim
        let angles = Int(Double(dim) * partial) / 2
        let exps = -MLXArray(0..<Int32(angles)).asType(.float32) * 2 / Float(dim)
        var f = MLX.pow(MLXArray(Float(base)), exps)
        if angles < dim / 2 {
            f = concatenated([f, MLXArray.zeros([dim / 2 - angles], dtype: .float32)])
        }
        self.invFreq = f
    }

    /// x [B, H, L, D]; positions [L] (any integer/float dtype)
    func callAsFunction(_ x: MLXArray, positions: MLXArray) -> MLXArray {
        var ang = positions.asType(.float32).expandedDimensions(axis: -1) * invFreq
        ang = concatenated([ang, ang], axis: -1)
        let c = MLX.cos(ang).asType(x.dtype), s = MLX.sin(ang).asType(x.dtype)
        let parts = x.split(parts: 2, axis: -1)
        return x * c + concatenated([-parts[1], parts[0]], axis: -1) * s
    }
}

final class LFM3Attention: Module {
    let nHeads: Int, nKV: Int, headDim: Int
    let scale: Float
    let rope: LFM3Rope

    @ModuleInfo(key: "q_proj") var qProj: Linear
    @ModuleInfo(key: "k_proj") var kProj: Linear
    @ModuleInfo(key: "v_proj") var vProj: Linear
    @ModuleInfo(key: "o_proj") var oProj: Linear
    @ModuleInfo(key: "q_norm") var qNorm: RMSNorm
    @ModuleInfo(key: "k_norm") var kNorm: RMSNorm
    @ModuleInfo(key: "gate_proj") var gateProj: Linear

    init(_ c: LFM3Config.Text, layerType: String) {
        nHeads = c.numHeads
        nKV = c.numKVHeads
        headDim = c.headDim
        scale = pow(Float(c.headDim), -0.5)
        rope = LFM3Rope(dim: c.headDim, base: c.ropeTheta[layerType] ?? 1e6, partial: c.ropePartial[layerType] ?? 1.0)
        _qProj.wrappedValue = Linear(c.hiddenSize, nHeads * headDim, bias: false)
        _kProj.wrappedValue = Linear(c.hiddenSize, nKV * headDim, bias: false)
        _vProj.wrappedValue = Linear(c.hiddenSize, nKV * headDim, bias: false)
        _oProj.wrappedValue = Linear(nHeads * headDim, c.hiddenSize, bias: false)
        _qNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: c.normEps)
        _kNorm.wrappedValue = RMSNorm(dimensions: headDim, eps: c.normEps)
        _gateProj.wrappedValue = Linear(c.hiddenSize, nHeads, bias: false)
    }

    /// Projections + rope. Returns q [B,H,L,D], k [B,kvH,L,D], v [B,kvH,L,D].
    func qkv(_ x: MLXArray, positions: MLXArray) -> (MLXArray, MLXArray, MLXArray) {
        let B = x.dim(0), L = x.dim(1)
        let q = qNorm(qProj(x).reshaped(B, L, nHeads, headDim))
        let k = kNorm(kProj(x).reshaped(B, L, nKV, headDim))
        let v = vProj(x).reshaped(B, L, nKV, headDim).transposed(0, 2, 1, 3)
        return (rope(q.transposed(0, 2, 1, 3), positions: positions),
                rope(k.transposed(0, 2, 1, 3), positions: positions), v)
    }

    func output(_ x: MLXArray, q: MLXArray, k: MLXArray, v: MLXArray,
                mask: MLXFast.ScaledDotProductAttentionMaskMode) -> MLXArray {
        let B = x.dim(0), L = x.dim(1)
        var out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: mask)
        out = out.transposed(0, 2, 1, 3)
        out = out * sigmoid(gateProj(x)).expandedDimensions(axis: -1)
        return oProj(out.reshaped(B, L, -1))
    }
}

final class ShortConv: Module {
    let lCache: Int
    @ModuleInfo(key: "conv") var conv: Conv1d
    @ModuleInfo(key: "in_proj") var inProj: Linear
    @ModuleInfo(key: "out_proj") var outProj: Linear

    init(hidden: Int, lCache: Int, bias: Bool) {
        self.lCache = lCache
        _conv.wrappedValue = Conv1d(inputChannels: hidden, outputChannels: hidden, kernelSize: lCache,
                                    groups: hidden, bias: bias)
        _inProj.wrappedValue = Linear(hidden, 3 * hidden, bias: bias)
        _outProj.wrappedValue = Linear(hidden, hidden, bias: bias)
    }

    /// Causal short conv. With a cache: continues from its state and updates it.
    func callAsFunction(_ x: MLXArray, cache: LayerCache?) -> MLXArray {
        let parts = inProj(x).split(parts: 3, axis: -1)
        let bx = parts[0] * parts[2]
        var seq: MLXArray
        if let cache {
            let state = cache.conv ?? MLXArray.zeros([bx.dim(0), lCache - 1, bx.dim(2)], dtype: bx.dtype)
            seq = concatenated([state.asType(bx.dtype), bx], axis: 1)
            let n = seq.dim(1)
            cache.conv = seq[0..., (n - (lCache - 1))..., 0...]
            cache.offset += x.dim(1)
        } else {
            seq = padded(bx, widths: [.init((0, 0)), .init((lCache - 1, 0)), .init((0, 0))])
        }
        return outProj(parts[1] * conv(seq))
    }
}

final class SwiGLUMLP: Module {
    @ModuleInfo(key: "w1") var w1: Linear
    @ModuleInfo(key: "w2") var w2: Linear
    @ModuleInfo(key: "w3") var w3: Linear

    init(dim: Int, ffDim: Int) {
        _w1.wrappedValue = Linear(dim, ffDim, bias: false)
        _w2.wrappedValue = Linear(ffDim, dim, bias: false)
        _w3.wrappedValue = Linear(dim, ffDim, bias: false)
    }

    func callAsFunction(_ x: MLXArray) -> MLXArray { w2(silu(w1(x)) * w3(x)) }
}

final class LFM3DecoderLayer: Module {
    let layerType: String
    let isAttention: Bool
    let sandwich: Bool

    @ModuleInfo(key: "self_attn") var selfAttn: LFM3Attention?
    @ModuleInfo(key: "conv") var conv: ShortConv?
    @ModuleInfo(key: "feed_forward") var feedForward: SwiGLUMLP
    @ModuleInfo(key: "operator_norm") var operatorNorm: RMSNorm
    @ModuleInfo(key: "ffn_norm") var ffnNorm: RMSNorm
    @ModuleInfo(key: "post_operator_norm") var postOperatorNorm: RMSNorm?
    @ModuleInfo(key: "post_ffn_norm") var postFfnNorm: RMSNorm?

    init(_ c: LFM3Config.Text, index: Int) {
        layerType = c.layerTypes[index]
        isAttention = layerType != "conv"
        sandwich = c.useSandwichNorm
        if isAttention {
            _selfAttn.wrappedValue = LFM3Attention(c, layerType: layerType)
        } else {
            _conv.wrappedValue = ShortConv(hidden: c.hiddenSize, lCache: c.convLCache, bias: c.convBias)
        }
        _feedForward.wrappedValue = SwiGLUMLP(dim: c.hiddenSize, ffDim: c.intermediateSize)
        _operatorNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.normEps)
        _ffnNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.normEps)
        if sandwich {
            _postOperatorNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.normEps)
            _postFfnNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.normEps)
        }
    }

    func finish(_ x: MLXArray, _ h: MLXArray) -> MLXArray {
        let x2 = x + (sandwich ? postOperatorNorm!(h) : h)
        let f = feedForward(ffnNorm(x2))
        return x2 + (sandwich ? postFfnNorm!(f) : f)
    }
}

final class LFM3Backbone: Module {
    let config: LFM3Config.Text
    @ModuleInfo(key: "embed_tokens") var embedTokens: Embedding
    @ModuleInfo(key: "layers") var layers: [LFM3DecoderLayer]
    @ModuleInfo(key: "embedding_norm") var embeddingNorm: RMSNorm

    init(_ c: LFM3Config.Text) {
        config = c
        _embedTokens.wrappedValue = Embedding(embeddingCount: c.vocabSize, dimensions: c.hiddenSize)
        _layers.wrappedValue = (0..<c.layerTypes.count).map { LFM3DecoderLayer(c, index: $0) }
        _embeddingNorm.wrappedValue = RMSNorm(dimensions: c.hiddenSize, eps: c.normEps)
    }

    func makeCache() -> [LayerCache] { layers.map { _ in LayerCache() } }

    /// Stock forward (prefill / batched continuation / decode). `h` [B, L, H] embeddings.
    /// Sliding layers see keys in (pos - window, pos], exactly what mlx-vlm's RotatingKVCache
    /// plus its masks give; the full key history is kept (ASR prompts are short).
    func callAsFunction(embeddings: MLXArray, cache: [LayerCache]) -> MLXArray {
        var h = embeddings
        let L = h.dim(1)
        for (layer, c) in zip(layers, cache) {
            let n = layer.operatorNorm(h)
            let r: MLXArray
            if let attn = layer.selfAttn {
                let offset = c.offset
                let positions = MLXArray(Int32(offset)..<Int32(offset + L))
                var (q, k, v) = attn.qkv(n, positions: positions)
                if let pk = c.keys, let pv = c.values {
                    k = concatenated([pk, k], axis: 2)
                    v = concatenated([pv, v], axis: 2)
                }
                c.keys = k
                c.values = v
                c.offset = offset + L
                let K = offset + L
                var mask: MLXFast.ScaledDotProductAttentionMaskMode = L > 1 ? .causal : .none
                if layer.layerType == "sliding_attention" && K > config.slidingWindow {
                    let w = config.slidingWindow
                    if L == 1 {
                        k = k[0..., 0..., (K - w)..., 0...]
                        v = v[0..., 0..., (K - w)..., 0...]
                        mask = .none
                    } else {
                        let qpos = MLXArray(Int32(offset)..<Int32(K)).expandedDimensions(axis: 1)
                        let kpos = MLXArray(Int32(0)..<Int32(K)).expandedDimensions(axis: 0)
                        mask = .array((qpos .>= kpos) .&& (qpos .< (kpos + Int32(w))))
                    }
                }
                r = attn.output(n, q: q, k: k, v: v, mask: mask)
            } else {
                r = layer.conv!(n, cache: c)
            }
            h = layer.finish(h, r)
        }
        return embeddingNorm(h)
    }
}

// MARK: - Audio encoder (LFM2 trunk) and projector

final class LFM2Attention: Module {
    let nHeads: Int, nKV: Int, headDim: Int
    let scale: Float
    let rope: RoPE
    @ModuleInfo(key: "q_proj") var qProj: Linear
    @ModuleInfo(key: "k_proj") var kProj: Linear
    @ModuleInfo(key: "v_proj") var vProj: Linear
    @ModuleInfo(key: "out_proj") var outProj: Linear
    @ModuleInfo(key: "q_layernorm") var qLayernorm: RMSNorm
    @ModuleInfo(key: "k_layernorm") var kLayernorm: RMSNorm

    init(_ a: LFM3Config.Audio) {
        nHeads = a.trunkHeads
        nKV = a.trunkKVHeads
        headDim = a.trunkHidden / a.trunkHeads
        scale = pow(Float(headDim), -0.5)
        rope = RoPE(dimensions: headDim, traditional: false, base: Float(a.trunkRopeTheta))
        _qProj.wrappedValue = Linear(a.trunkHidden, nHeads * headDim, bias: false)
        _kProj.wrappedValue = Linear(a.trunkHidden, nKV * headDim, bias: false)
        _vProj.wrappedValue = Linear(a.trunkHidden, nKV * headDim, bias: false)
        _outProj.wrappedValue = Linear(nHeads * headDim, a.trunkHidden, bias: false)
        _qLayernorm.wrappedValue = RMSNorm(dimensions: headDim, eps: a.trunkNormEps)
        _kLayernorm.wrappedValue = RMSNorm(dimensions: headDim, eps: a.trunkNormEps)
    }

    func callAsFunction(_ x: MLXArray, mask: MLXArray) -> MLXArray {
        let B = x.dim(0), L = x.dim(1)
        let q = rope(qLayernorm(qProj(x).reshaped(B, L, nHeads, headDim)).transposed(0, 2, 1, 3))
        let k = rope(kLayernorm(kProj(x).reshaped(B, L, nKV, headDim)).transposed(0, 2, 1, 3))
        let v = vProj(x).reshaped(B, L, nKV, headDim).transposed(0, 2, 1, 3)
        let out = MLXFast.scaledDotProductAttention(queries: q, keys: k, values: v, scale: scale, mask: .array(mask))
        return outProj(out.transposed(0, 2, 1, 3).reshaped(B, L, -1))
    }
}

final class LFM2DecoderLayer: Module {
    @ModuleInfo(key: "self_attn") var selfAttn: LFM2Attention?
    @ModuleInfo(key: "conv") var conv: ShortConv?
    @ModuleInfo(key: "feed_forward") var feedForward: SwiGLUMLP
    @ModuleInfo(key: "operator_norm") var operatorNorm: RMSNorm
    @ModuleInfo(key: "ffn_norm") var ffnNorm: RMSNorm

    init(_ a: LFM3Config.Audio, index: Int) {
        if a.trunkLayerTypes[index] == "full_attention" {
            _selfAttn.wrappedValue = LFM2Attention(a)
        } else {
            _conv.wrappedValue = ShortConv(hidden: a.trunkHidden, lCache: a.trunkConvLCache, bias: false)
        }
        _feedForward.wrappedValue = SwiGLUMLP(dim: a.trunkHidden, ffDim: a.trunkFFDim)
        _operatorNorm.wrappedValue = RMSNorm(dimensions: a.trunkHidden, eps: a.trunkNormEps)
        _ffnNorm.wrappedValue = RMSNorm(dimensions: a.trunkHidden, eps: a.trunkNormEps)
    }

    func callAsFunction(_ x: MLXArray, mask: MLXArray) -> MLXArray {
        let n = operatorNorm(x)
        let r = selfAttn != nil ? selfAttn!(n, mask: mask) : conv!(n, cache: nil)
        let h = x + r
        return h + feedForward(ffnNorm(h))
    }
}

final class AudioTrunk: Module {
    @ModuleInfo(key: "layers") var layers: [LFM2DecoderLayer]
    @ModuleInfo(key: "embedding_norm") var embeddingNorm: RMSNorm

    init(_ a: LFM3Config.Audio) {
        _layers.wrappedValue = (0..<a.trunkLayerTypes.count).map { LFM2DecoderLayer(a, index: $0) }
        _embeddingNorm.wrappedValue = RMSNorm(dimensions: a.trunkHidden, eps: a.trunkNormEps)
    }

    func callAsFunction(_ x: MLXArray, window: Int) -> MLXArray {
        let N = x.dim(1)
        let l = MLXArray(Int32(0)..<Int32(N)).expandedDimensions(axis: 1)
        let r = MLXArray(Int32(0)..<Int32(N)).expandedDimensions(axis: 0)
        let mask = (l .>= r) .&& (l .< (r + Int32(window)))
        var h = x
        for layer in layers { h = layer(h, mask: mask) }
        return embeddingNorm(h)
    }
}

/// torch evaluates activations of bf16 inputs in fp32 and rounds once
@inline(__always) func fp32(_ act: (MLXArray) -> MLXArray, _ x: MLXArray) -> MLXArray {
    act(x.asType(.float32)).asType(x.dtype)
}

final class Downsampler: Module {
    @ModuleInfo(key: "conv_in") var convIn: Conv2d
    @ModuleInfo(key: "conv_mid") var convMid: Conv2d
    @ModuleInfo(key: "lin_mid") var linMid: Conv2d
    @ModuleInfo(key: "conv_end") var convEnd: Conv2d
    @ModuleInfo(key: "lin_end") var linEnd: Conv2d
    @ModuleInfo(key: "lin_out") var linOut: Linear

    init(_ a: LFM3Config.Audio) {
        let c = a.convChannels
        _convIn.wrappedValue = Conv2d(inputChannels: 1, outputChannels: c, kernelSize: 3, stride: 2, padding: 1)
        _convMid.wrappedValue = Conv2d(inputChannels: c, outputChannels: c, kernelSize: 3, stride: 2, padding: 1, groups: c)
        _linMid.wrappedValue = Conv2d(inputChannels: c, outputChannels: c, kernelSize: 1)
        _convEnd.wrappedValue = Conv2d(inputChannels: c, outputChannels: c, kernelSize: 3, stride: 2, padding: 1, groups: c)
        _linEnd.wrappedValue = Conv2d(inputChannels: c, outputChannels: c, kernelSize: 1)
        _linOut.wrappedValue = Linear(a.numMelBins * c / 8, a.hiddenSize)
    }

    /// Depthwise 3x3 / stride 2 / pad 1 conv computed the way the reference's MLX
    /// (mlx 0.32.5 Python wheel) Metal kernel does for bf16: each tap product rounded to the
    /// input dtype, the 9 products summed in fp32, rounded once, then the bias added.
    /// mlx-swift 0.33.0 bundles mlx core 0.32.4, whose depthwise kernel keeps the products in
    /// fp32; that alone moved a third of the audio features by one bf16 ulp and the prompt's
    /// log-probabilities by ~0.2 nats. Verified bit-exact against the reference.
    static func depthwise3x3s2(_ x: MLXArray, _ conv: Conv2d) -> MLXArray {
        let H = x.dim(1), W = x.dim(2)
        let H2 = (H - 1) / 2 + 1, W2 = (W - 1) / 2 + 1
        let xp = padded(x, widths: [.init((0, 0)), .init((1, 1)), .init((1, 1)), .init((0, 0))])
        let w = conv.weight  // [C, 3, 3, 1]
        var acc: MLXArray? = nil
        for i in 0..<3 {
            for j in 0..<3 {
                let tap = xp[0..., .stride(from: i, to: i + 2 * H2 - 1, by: 2),
                             .stride(from: j, to: j + 2 * W2 - 1, by: 2), 0...]
                let p = (tap * w[0..., i, j, 0]).asType(.float32)
                acc = acc == nil ? p : acc! + p
            }
        }
        var y = acc!.asType(x.dtype)
        if let b = conv.bias { y = y + b }
        return y
    }

    /// features [1, mel, T] float32 -> [1, ceil(T/8), hidden]. (Batch of one: the
    /// reference's length masks are all ones and change nothing.)
    func callAsFunction(_ feats: MLXArray) -> MLXArray {
        var x = feats.expandedDimensions(axis: -1).asType(convIn.weight.dtype)  // NHWC: (B, mel, time, 1)
        x = fp32(silu, convIn(x))
        x = fp32(silu, linMid(Self.depthwise3x3s2(x, convMid)))
        x = fp32(silu, linEnd(Self.depthwise3x3s2(x, convEnd)))
        let B = x.dim(0), F = x.dim(1), T = x.dim(2), C = x.dim(3)
        return linOut(x.transposed(0, 2, 3, 1).reshaped(B, T, C * F))
    }
}

final class AudioEncoder: Module {
    let window: Int
    @ModuleInfo(key: "downsample") var downsample: Downsampler
    @ModuleInfo(key: "lfm") var lfm: AudioTrunk

    init(_ a: LFM3Config.Audio) {
        window = a.slidingWindow
        _downsample.wrappedValue = Downsampler(a)
        _lfm.wrappedValue = AudioTrunk(a)
    }

    func callAsFunction(_ feats: MLXArray) -> MLXArray {
        lfm(downsample(feats), window: window)[0]
    }
}

final class AudioProjector: Module {
    @ModuleInfo(key: "layer_norm") var layerNorm: LayerNorm
    @ModuleInfo(key: "linear_1") var linear1: Linear
    @ModuleInfo(key: "linear_2") var linear2: Linear

    init(inFeatures: Int, outFeatures: Int) {
        _layerNorm.wrappedValue = LayerNorm(dimensions: inFeatures, eps: 1e-5)
        _linear1.wrappedValue = Linear(inFeatures, outFeatures)
        _linear2.wrappedValue = Linear(outFeatures, outFeatures)
    }

    func callAsFunction(_ x: MLXArray) -> MLXArray {
        linear2(fp32(gelu, linear1(layerNorm(x))))
    }
}

// MARK: - Top level (weights keyed exactly as the MLX checkpoint)

final class LanguageModelBox: Module {
    @ModuleInfo(key: "model") var model: LFM3Backbone
    init(_ c: LFM3Config.Text) { _model.wrappedValue = LFM3Backbone(c) }
}

final class LFM3OmniASRModel: Module {
    let config: LFM3Config
    @ModuleInfo(key: "language_model") var languageModel: LanguageModelBox
    @ModuleInfo(key: "audio_tower") var audioTower: AudioEncoder
    @ModuleInfo(key: "audio_projector") var audioProjector: AudioProjector

    var backbone: LFM3Backbone { languageModel.model }

    init(_ c: LFM3Config) {
        config = c
        _languageModel.wrappedValue = LanguageModelBox(c.text)
        _audioTower.wrappedValue = AudioEncoder(c.audio)
        _audioProjector.wrappedValue = AudioProjector(inFeatures: c.audio.hiddenSize, outFeatures: c.text.hiddenSize)
    }

    static let usedPrefixes = ["language_model.", "audio_tower.", "audio_projector."]

    /// Builds the model from `model.safetensors` in `directory`, reading only the tensors the
    /// text + audio path uses (vision / depth / codebook / codec tensors are never evaluated).
    static func load(directory: URL) throws -> LFM3OmniASRModel {
        let config = try LFM3Config.load(directory.appendingPathComponent("config.json"))
        let model = LFM3OmniASRModel(config)
        let fm = FileManager.default
        var files = [directory.appendingPathComponent("model.safetensors")]
        if !fm.fileExists(atPath: files[0].path) {
            files = try fm.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)
                .filter { $0.pathExtension == "safetensors" }
                .sorted { $0.lastPathComponent < $1.lastPathComponent }
        }
        guard !files.isEmpty else { throw LFMASRError.missingFile("model.safetensors") }
        var weights: [String: MLXArray] = [:]
        for f in files {
            for (k, v) in try MLX.loadArrays(url: f) where usedPrefixes.contains(where: { k.hasPrefix($0) }) {
                weights[k] = v
            }
        }
        // tied embeddings: an lm_head in the file would be unused
        weights.removeValue(forKey: "language_model.lm_head.weight")
        let gs = config.quantGroupSize, bits = config.quantBits
        quantize(model: model) { path, _ in
            weights["\(path).scales"] != nil ? (gs, bits, .affine) : nil
        }
        try model.update(parameters: ModuleParameters.unflattened(weights), verify: [.all])
        eval(model.parameters())
        return model
    }
}
