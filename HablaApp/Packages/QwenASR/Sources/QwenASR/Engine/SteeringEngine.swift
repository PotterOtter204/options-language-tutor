//
//  SteeringEngine.swift
//  QwenASR
//
//  The model primitives and the two request paths of app/asr_qwen.py (`QwenASR`), ported
//  one function at a time. Everything here runs on the MLX worker thread only.
//

import Foundation
import MLX
import MLXNN

// MARK: - Constants (asr_qwen.py)

enum K {
    static let defaultMargin = 6.0
    static let balancedNats = 6.0          // QWEN_BALANCED_NATS
    static let langWordPenalty = 0.0       // QWEN_ASR_LANG_WORD_PENALTY
    static let langPenaltyCapWords = 4
    static let noSpeechLP = log(0.5)
    static let partialMarginFactor = 0.5
    static let guardParams: [String: (base: Double, slope: Double, cap: Double)] = [
        "es": (12.0, 4.0, 22.0), "en": (6.0, 0.0, 6.0),
    ]
    static let guardSkipLP = -6.0
    static let offLanguageNats = 1.0
    static let refineNats = 8.0
    static let maxAudioS = 30.0
    static let langNames = ["es": "Spanish", "en": "English"]
}

func guardLimit(_ lang: String, _ otherFreeLP: Double) -> Double {
    let g = K.guardParams[lang]!
    return min(g.cap, g.base + g.slope * max(0.0, -otherFreeLP))
}

/// Python `round(x, n)`.
func pyRound(_ x: Double, _ n: Int) -> Double {
    let p = pow(10.0, Double(n))
    return (x * p).rounded(.toNearestOrEven) / p
}

/// Decoder state after `system + audio + <|im_start|>assistant\nlanguage`.
final class BaseState {
    let state: [(MLXArray, MLXArray)]
    let langLP: [String: Double]
    var noSpeech: Bool { langLP["none"]! > K.noSpeechLP }
    init(state: [(MLXArray, MLXArray)], langLP: [String: Double]) {
        self.state = state
        self.langLP = langLP
    }
}

/// `BaseState` + ` <Language><asr_text>`: the KV cache every transcript hypothesis starts from.
final class PassState {
    let state: [(MLXArray, MLXArray)]
    let firstLP: MLXArray  // [V] float32 log-probs of the first transcript token
    let tag: String
    init(state: [(MLXArray, MLXArray)], firstLP: MLXArray, tag: String) {
        self.state = state
        self.firstLP = firstLP
        self.tag = tag
    }
}

struct TokenIds {
    let language: Int
    let asrText: Int
    let eos: Int
    let eosAll: Set<Int>
    let stop: [Int]
    let es: Int
    let en: Int
    let none: Int
    let post: [Int]

    func tag(_ lang: String) -> Int { lang == "es" ? es : en }
}

final class SteeringEngine {
    let model: Qwen3ASRModel
    let tok: QwenTokenizer
    let ids: TokenIds
    let modelID: String
    let foreignWords: @Sendable (String, String) -> [String]

    init(directory: URL, modelID: String, foreignWords: @escaping @Sendable (String, String) -> [String]) throws {
        self.modelID = modelID
        self.foreignWords = foreignWords
        tok = try QwenTokenizer(directory: directory)
        model = try Qwen3ASRModel.load(directory: directory)
        let t = tok
        let imEnd = try t.singleToken("<|im_end|>")
        var eosAll: Set<Int> = [imEnd]
        for s in ["<|im_end|>", "<|endoftext|>"] { if let id = t.tokenizer.convertTokenToId(s) { eosAll.insert(id) } }
        var stop = eosAll
        for p in [".", "?", "!", "...", "…"] {
            let e = t.tokenizer.encode(text: p, addSpecialTokens: false)
            if e.count == 1 { stop.insert(e[0]) }
        }
        ids = TokenIds(
            language: try t.singleToken("language"),
            asrText: try t.singleToken("<asr_text>"),
            eos: imEnd,
            eosAll: eosAll,
            stop: stop.sorted(),
            es: try t.singleToken(" Spanish"),
            en: try t.singleToken(" English"),
            none: try t.singleToken(" None"),
            post: t.tokenizer.encode(text: "<|audio_end|><|im_end|>\n<|im_start|>assistant\n", addSpecialTokens: false)
        )
    }

    /// Warm the kernels so the first real request is not slow.
    func warmUp() {
        var rng = SplitMix64(seed: 0)
        let warm: [Float] = (0..<16000).map { _ in Float(rng.nextGaussian() * 0.05) }
        let base = prefill(encodeAudio(warm), context: "")
        let ps = branch(base, "es")
        _ = greedy(ps, 4)
        let hola = tok.encode("Hola.")
        _ = score([(ps, hola)], hola.enumerated().map { (0, $0.offset, $0.element) })
        Memory.clearCache()
    }

    // MARK: - Model primitives

    func decodeText(_ ids: [Int]) -> String { tok.decode(ids).pyStrip }

    func encodeAudio(_ pcm: [Float]) -> MLXArray {
        let af = model.encodeAudio(pcm)
        eval(af)
        return af
    }

    private func cacheFrom(_ state: [(MLXArray, MLXArray)]) -> [QwenKVCache] {
        state.map { QwenKVCache(keys: $0.0, values: $0.1) }
    }

    private func lastRow(_ hidden: MLXArray) -> MLXArray {
        hidden[0..., hidden.dim(1) - 1, 0...]
    }

    /// Prompt + audio through the decoder once; read the model's language posterior.
    func prefill(_ af: MLXArray, context: String) -> BaseState {
        let embed = model.model.embedTokens
        let pre = tok.encode("<|im_start|>system\n\(context)<|im_end|>\n<|im_start|>user\n<|audio_start|>")
        let post = ids.post + [ids.language]
        let ePre = embed(MLXArray(pre.map { Int32($0) }))
        let emb = MLX.concatenated([ePre, af.asType(ePre.dtype), embed(MLXArray(post.map { Int32($0) }))], axis: 0)
            .expandedDimensions(axis: 0)
        let cache = model.makeCache()
        let hidden = model.model(inputsEmbeds: emb, cache: cache)
        let lp = logSoftmax(model.logits(lastRow(hidden))[0], axis: -1)[MLXArray([Int32(ids.es), Int32(ids.en), Int32(ids.none)])]
        let state = cache.map { $0.state }
        eval([lp] + state.flatMap { [$0.0, $0.1] })
        let v = lp.asArray(Float.self).map(Double.init)
        return BaseState(state: state, langLP: ["es": v[0], "en": v[1], "none": v[2]])
    }

    /// Force the language tag: feed ` Spanish<asr_text>` / ` English<asr_text>`.
    func branch(_ base: BaseState, _ tag: String) -> PassState {
        let cache = cacheFrom(base.state)
        let hidden = model.model(inputIds: MLXArray([Int32(ids.tag(tag)), Int32(ids.asrText)]).reshaped(1, 2), cache: cache)
        let firstLP = logSoftmax(model.logits(lastRow(hidden))[0], axis: -1)
        let state = cache.map { $0.state }
        eval([firstLP] + state.flatMap { [$0.0, $0.1] })
        return PassState(state: state, firstLP: firstLP, tag: tag)
    }

    /// Greedy decode from the pass cache (one speculative step is queued ahead of the CPU).
    func greedy(_ ps: PassState, _ maxTokens: Int) -> [Int] {
        let cache = cacheFrom(ps.state)
        var out: [Int] = []
        var cur = argMax(ps.firstLP, axis: -1).asType(.int32)
        while true {
            let h = model.model(inputIds: cur.reshaped(1, 1), cache: cache)
            let next = argMax(model.logits(lastRow(h))[0], axis: -1).asType(.int32)
            asyncEval(next)
            let t = cur.item(Int.self)
            if ids.eosAll.contains(t) || out.count >= maxTokens { break }
            out.append(t)
            cur = next
        }
        return out
    }

    /// Teacher-forced log-probs, all rows in ONE batch that starts from the KV cache.
    /// rows: (pass, ids); queries: (row, pos, token) = log P(token | cache, ids[:pos]).
    func score(_ rows: [(PassState, [Int])], _ queries: [(Int, Int, Int)], posChunk: Int = 256) -> [Double] {
        var out = [Double](repeating: 0, count: queries.count)
        if queries.isEmpty { return out }
        let eos = ids.eos
        var passes: [PassState] = []
        for (ps, _) in rows where !passes.contains(where: { $0 === ps }) { passes.append(ps) }
        let rowPass = rows.map { r in passes.firstIndex(where: { $0 === r.0 })! }

        // pos 0: straight from each pass's first-token distribution
        let q0 = queries.enumerated().filter { $0.element.1 == 0 }
        if !q0.isEmpty {
            let V = passes[0].firstLP.dim(0)
            let first = MLX.stacked(passes.map { $0.firstLP }, axis: 0).reshaped(-1)
            let flatIdx = q0.map { Int32(rowPass[$0.element.0] * V + $0.element.2) }
            let got = first[MLXArray(flatIdx)]
            eval(got)
            let v = got.asArray(Float.self)
            for (k, q) in q0.enumerated() { out[q.offset] = Double(v[k]) }
        }

        let rest = queries.enumerated().filter { $0.element.1 > 0 }
        if rest.isEmpty { return out }
        let B = rows.count
        let width = rest.map { $0.element.1 }.max()!
        var pad = [Int32](repeating: Int32(eos), count: B * width)
        for (i, (_, rid)) in rows.enumerated() {
            for j in 0..<min(rid.count, width) { pad[i * width + j] = Int32(rid[j]) }
        }
        let state: [(MLXArray, MLXArray)]
        if passes.count == 1 {
            state = passes[0].state.map { k, v in
                (MLX.broadcast(k, to: [B] + Array(k.shape.dropFirst())), MLX.broadcast(v, to: [B] + Array(v.shape.dropFirst())))
            }
        } else {
            let sel = MLXArray(rowPass.map { Int32($0) })
            state = (0..<passes[0].state.count).map { l in
                (MLX.concatenated(passes.map { $0.state[l].0 }, axis: 0)[sel],
                 MLX.concatenated(passes.map { $0.state[l].1 }, axis: 0)[sel])
            }
        }
        let hidden = model.model(inputIds: MLXArray(pad, [B, width]), cache: cacheFrom(state))
        let flat = hidden.reshaped(B * width, hidden.dim(-1))

        var slots: [Int: Int] = [:]
        var order: [Int] = []
        for q in rest {
            let key = q.element.0 * width + q.element.1 - 1
            if slots[key] == nil { slots[key] = order.count; order.append(key) }
        }
        var start = 0
        while start < order.count {
            let end = min(start + posChunk, order.count)
            let logits = model.logits(flat[MLXArray(order[start..<end].map { Int32($0) })])  // [m, V]
            let V = logits.dim(-1)
            let lse = logSumExp(logits, axis: -1)
            var mine: [(n: Int, i: Int, t: Int)] = []
            for q in rest {
                let s = slots[q.element.0 * width + q.element.1 - 1]!
                if s >= start && s < end { mine.append((q.offset, s - start, q.element.2)) }
            }
            let li = MLXArray(mine.map { Int32($0.i) })
            let got = logits.reshaped(-1)[MLXArray(mine.map { Int32($0.i * V + $0.t) })] - lse[li]
            eval(got)
            let v = got.asArray(Float.self)
            for (k, m) in mine.enumerated() { out[m.n] = Double(v[k]) }
            start = end
        }
        return out
    }

    /// Token ids of a surface form, and where its final punctuation mark starts (if that mark
    /// is a token of its own): the mark-less variant is then scored from the same row.
    func plan(_ text: String) -> ([Int], Int?) {
        let ids = tok.encode(text)
        let body = PyRegex.sub("[.?!]$", "", text)
        if body != text {
            let b = tok.encode(body)
            if ids.count == b.count + 1 && Array(ids.prefix(b.count)) == b { return (ids, b.count) }
        }
        return (ids, nil)
    }

    /// Total log-prob (EOS included) of each surface form and of each raw id sequence.
    func scoreForms(_ ps: PassState, _ forms: [String], _ extraRows: [[Int]] = []) -> ([Double], [Double]) {
        let eos = ids.eos
        var rows: [(PassState, [Int])] = []
        var queries: [(Int, Int, Int)] = []
        var spans: [(q0: Int, n: Int, alt: Int?)] = []
        for text in forms {
            let (fids, alt) = plan(text)
            let r = rows.count
            rows.append((ps, fids))
            let q0 = queries.count
            queries += fids.enumerated().map { (r, $0.offset, $0.element) } + [(r, fids.count, eos)]
            if let alt { queries.append((r, alt, eos)) }
            spans.append((q0, fids.count, alt))
        }
        var rawSpans: [(Int, Int)] = []
        for rid in extraRows {
            let r = rows.count
            rows.append((ps, rid))
            rawSpans.append((queries.count, rid.count))
            queries += rid.enumerated().map { (r, $0.offset, $0.element) } + [(r, rid.count, eos)]
        }
        let lp = score(rows, queries)
        func sum(_ a: Int, _ b: Int) -> Double { a < b ? lp[a..<b].reduce(0, +) : 0 }
        let formScores = spans.map { s -> Double in
            var full = sum(s.q0, s.q0 + s.n + 1)
            if let alt = s.alt { full = max(full, sum(s.q0, s.q0 + alt) + lp[s.q0 + s.n + 1]) }
            return full
        }
        let rawScores = rawSpans.map { sum($0.0, $0.0 + $0.1 + 1) }
        return (formScores, rawScores)
    }

    /// Which language tag to force, and whether it is the expected language.
    func primaryTag(_ base: BaseState, _ lang: String?) -> (String, Bool) {
        let detected = base.langLP["es"]! >= base.langLP["en"]! ? "es" : "en"
        if lang == "es" { return ("es", true) }
        if lang == "en" { return (detected, detected == "en") }
        return (detected, true)
    }

    /// The other language's tag, when the model finds that language plausible for this audio.
    func guardNeeded(_ base: BaseState, _ lang: String?, _ tag: String) -> String? {
        guard let lang, K.langNames[lang] != nil, tag == lang else { return nil }
        let other = lang == "es" ? "en" : "es"
        return base.langLP[other]! > K.guardSkipLP ? other : nil
    }
}

// MARK: - Deterministic noise for the warm-up

struct SplitMix64 {
    var state: UInt64
    init(seed: UInt64) { state = seed }
    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }
    mutating func nextUniform() -> Double { Double(next() >> 11) / Double(1 << 53) }
    mutating func nextGaussian() -> Double {
        let u1 = max(nextUniform(), 1e-300), u2 = nextUniform()
        return (-2 * log(u1)).squareRoot() * cos(2 * .pi * u2)
    }
}
