// The steering engine: a line-by-line port of `LfmASR` / `_Tree` in app/asr_lfm.py.
// Not thread-safe: every call runs on the MLX worker thread owned by `LFMSteeredASR`.

import Foundation
import MLX
import MLXFast
import MLXNN
import Tokenizers

enum LFMASRError: Error, CustomStringConvertible {
    case badConfig(String)
    case missingFile(String)
    case notLoaded
    case tokenizer(String)

    var description: String {
        switch self {
        case .badConfig(let s): return "Bad LFM3 config: \(s)"
        case .missingFile(let s): return "Missing model file: \(s)"
        case .notLoaded: return "Model is not loaded"
        case .tokenizer(let s): return "Tokenizer: \(s)"
        }
    }
}

// Constants of asr_lfm.py (env overrides not ported; defaults only).
enum Steering {
    static let defaultMargin = 6.0
    static let marginScale = 1.25
    static let partialMarginFraction = 0.5
    static let guardEnabled = true
    static let guardBase = 9.0
    static let guardPerToken = 0.75
    static let guardFreeFactor = 1.5
    static let vadEnabled = true
    static let vadNeedsVoicing = true
    static let minLengthRatio = 0.5
    static let maxTreeNodes = 600
    /// The tree pass is evaluated every `treeEvalEvery` layers (trees of at least
    /// `treeEvalMinNodes` nodes): peak memory 2.24 GB instead of 2.67 GB on the parity suite,
    /// no measurable latency cost on an M-series Mac. Env overrides for experiments.
    static let treeEvalMinNodes: Int = Int(ProcessInfo.processInfo.environment["LFM_TREE_EVAL_MIN_NODES"] ?? "") ?? 0
    static let treeEvalEvery: Int = Int(ProcessInfo.processInfo.environment["LFM_TREE_EVAL_EVERY"] ?? "") ?? 1
    /// Trie nodes per vocabulary-projection chunk (bounds memory: ~1.3 MB of logits per node).
    /// The reference uses 192; iOS uses 64 to keep the scoring transient near 100 MB.
    static let headChunk: Int = {
        if let s = ProcessInfo.processInfo.environment["LFM_HEAD_CHUNK"], let n = Int(s), n > 0 { return n }
        #if os(iOS)
        return 64
        #else
        return 192
        #endif
    }()
    /// MLX free-buffer cache limit. The reference uses 768 MB (env LFM_MLX_CACHE_MB, honoured
    /// here too); on iOS the default is 256 MB, on top of ~2.07 GB of resident weights.
    static var cacheLimitBytes: Int {
        if let s = ProcessInfo.processInfo.environment["LFM_MLX_CACHE_MB"], let mb = Int(s) { return mb * 1024 * 1024 }
        #if os(iOS)
        return 256 * 1024 * 1024
        #else
        return 768 * 1024 * 1024
        #endif
    }
    static let systemPrompts: [String: String] = [
        "es": "Perform ASR in Spanish.", "en": "Perform ASR in English.", "": "Perform ASR.",
    ]
    static let otherLang = ["es": "en", "en": "es"]

    static func system(_ lang: String?) -> String { systemPrompts[lang ?? ""] ?? "Perform ASR." }
    static func guardBar(_ nTokens: Int, _ factor: Double = 1.0) -> Double {
        factor * (guardBase + guardPerToken * Double(nTokens))
    }
}

/// log(sum(exp(xs)))
func logAddExpReduce(_ xs: [Double]) -> Double {
    guard let m = xs.max() else { return -.infinity }
    if m == -.infinity { return -.infinity }
    return m + log(xs.reduce(0) { $0 + exp($1 - m) })
}

/// Python round(x, n) for reporting.
func pyRound(_ x: Double, _ n: Int) -> Double {
    let p = pow(10.0, Double(n))
    return (x * p).rounded(.toNearestOrEven) / p
}

/// Per-layer prompt state: last conv inputs [K-1, H] or attention keys/values [1, kvH, P, D].
enum LayerSnap {
    case conv(MLXArray)
    case attn(keys: MLXArray, values: MLXArray, sliding: Bool)
}

final class PromptState {
    let snap: [LayerSnap]
    let lp0: [Double]
    let t0: Int
    let P: Int
    init(snap: [LayerSnap], lp0: [Double], t0: Int, P: Int) {
        self.snap = snap
        self.lp0 = lp0
        self.t0 = t0
        self.P = P
    }
}

private struct NodeTok: Hashable {
    let node: Int
    let tok: Int
}

// MARK: - Prefix tree

/// Token trie over candidate continuations of one prefilled prompt, scored in one pass.
final class Tree {
    unowned let eng: LFMEngine
    let st: PromptState
    var tok: [Int] = []
    var parent: [Int] = []
    var depth: [Int] = []
    private var children: [NodeTok: Int] = [:]
    private var pairIndex: [NodeTok: Int] = [:]
    var pairNode: [Int] = []
    var pairTok: [Int] = []
    var pairLP: [Double] = []
    var argmax: [Int] = []
    var maxlp: [Double] = []
    var seqs: [[Int]] = []

    init(_ eng: LFMEngine, _ st: PromptState) {
        self.eng = eng
        self.st = st
    }

    func path(_ tokens: ArraySlice<Int>) -> [Int] {
        var p = -1
        var out: [Int] = []
        for (d, t) in tokens.enumerated() {
            let key = NodeTok(node: p, tok: t)
            var n = children[key]
            if n == nil {
                n = tok.count
                children[key] = n
                tok.append(t)
                parent.append(p)
                depth.append(d)
            }
            out.append(n!)
            p = n!
        }
        return out
    }

    func want(_ node: Int, _ token: Int) -> Int {
        let key = NodeTok(node: node, tok: token)
        if let i = pairIndex[key] { return i }
        let i = pairNode.count
        pairIndex[key] = i
        pairNode.append(node)
        pairTok.append(token)
        return i
    }

    /// Register a complete sequence (its last token is predicted, never fed).
    func addSeq(_ seq: [Int]) -> Int {
        let nodes = [-1] + path(seq.dropLast())
        seqs.append((0..<seq.count).map { want(nodes[$0], seq[$0]) })
        return seqs.count - 1
    }

    /// Every prefix of `body` plus, after each prefix, each way of stopping there.
    func addBody(_ body: [Int], _ endTokens: [Int]) -> ([Int], [[Int]]) {
        let nodes = [-1] + path(body[...])
        let step = (0..<body.count).map { want(nodes[$0], body[$0]) }
        let ends = (0..<body.count).map { j in endTokens.map { want(nodes[j + 1], $0) } }
        return (step, ends)
    }

    func total(_ seqIndex: Int) -> Double {
        seqs[seqIndex].reduce(0.0) { $0 + pairLP[$1] }
    }

    func child(_ node: Int, _ t: Int) -> Int? { children[NodeTok(node: node, tok: t)] }

    // ---- forward ----

    @discardableResult
    func run() -> Tree {
        let N = tok.count
        let Pn = pairNode.count
        var out = [Double](repeating: 0, count: Pn)
        for i in 0..<Pn where pairNode[i] < 0 { out[i] = st.lp0[pairTok[i]] }
        argmax = [Int](repeating: 0, count: N)
        maxlp = [Double](repeating: 0, count: N)
        if N > 0 {
            let hid = eng.treeOK ? hiddenTree() : hiddenFlat()
            // pairs grouped by node chunk
            var byChunk = [[Int]](repeating: [], count: (N + Steering.headChunk - 1) / Steering.headChunk)
            for i in 0..<Pn where pairNode[i] >= 0 { byChunk[pairNode[i] / Steering.headChunk].append(i) }
            let V = eng.vocab
            for (ci, a) in stride(from: 0, to: N, by: Steering.headChunk).enumerated() {
                let b = min(N, a + Steering.headChunk)
                let logits = eng.logits(hid[a..<b])  // [n, V] float32
                let lse = logits.logSumExp(axis: -1)
                let am = logits.argMax(axis: -1)
                let mv = logits.max(axis: -1) - lse
                let sel = byChunk[ci]
                if !sel.isEmpty {
                    let rows = sel.map { Int32(pairNode[$0] - a) }
                    let flat = MLXArray(sel.map { Int32(pairNode[$0] - a) * Int32(V) + Int32(pairTok[$0]) })
                    let got = take(logits.reshaped([-1]), flat) - take(lse, MLXArray(rows))
                    eval(am, mv, got)
                    let g = got.asArray(Float.self)
                    for (k, i) in sel.enumerated() { out[i] = Double(g[k]) }
                } else {
                    eval(am, mv)
                }
                let amv = am.asType(.int32).asArray(Int32.self)
                let mvv = mv.asArray(Float.self)
                for j in 0..<(b - a) {
                    argmax[a + j] = Int(amv[j])
                    maxlp[a + j] = Double(mvv[j])
                }
            }
        }
        pairLP = out
        return self
    }

    /// All nodes in one batch row: each attends to the prompt cache and its ancestors.
    func hiddenTree() -> MLXArray {
        let bb = eng.model.backbone
        let N = tok.count, P = st.P
        let K = eng.convK
        var anc = [Bool](repeating: false, count: N * N)
        var win = [Int32](repeating: 0, count: N * K)
        for i in 0..<N {
            let p = parent[i]
            if p >= 0 {
                for j in 0..<N where anc[p * N + j] { anc[i * N + j] = true }
                for k in 0..<(K - 1) { win[i * K + k] = win[p * K + k + 1] }
            } else {
                for k in 0..<(K - 1) { win[i * K + k] = Int32(k) }
            }
            anc[i * N + i] = true
            win[i * K + K - 1] = Int32(K - 1 + i)
        }
        var mask = [Bool](repeating: true, count: N * (P + N))
        for i in 0..<N {
            for j in 0..<N { mask[i * (P + N) + P + j] = anc[i * N + j] }
        }
        let pos = depth.map { P + $0 }
        let fullMask = MLXArray(mask, [N, P + N])
        var slideMask = fullMask
        let window = eng.window
        if window > 0, let mx = pos.max(), mx >= window {
            var sm = mask
            for i in 0..<N {
                for j in 0..<(P + N) {
                    let kp = j < P ? j : pos[j - P]
                    if pos[i] - kp >= window { sm[i * (P + N) + j] = false }
                }
            }
            slideMask = MLXArray(sm, [N, P + N])
        }
        let posMX = MLXArray(pos.map { Int32($0) })
        let winMX = MLXArray(win, [N, K])

        var x = bb.embedTokens(MLXArray(tok.map { Int32($0) }).expandedDimensions(axis: 0))
        let evalEvery = N >= Steering.treeEvalMinNodes ? Steering.treeEvalEvery : 0
        for (li, (layer, item)) in zip(bb.layers, st.snap).enumerated() {
            let h0 = layer.operatorNorm(x)
            var h: MLXArray
            switch item {
            case .attn(let pk, let pv, let sliding):
                let attn = layer.selfAttn!
                let (q, k, v) = attn.qkv(h0, positions: posMX)
                let keys = concatenated([pk, k], axis: 2)
                let values = concatenated([pv, v], axis: 2)
                h = attn.output(h0, q: q, k: keys, v: values, mask: .array(sliding ? slideMask : fullMask))
            case .conv(let state):
                let sc = layer.conv!
                let parts = sc.inProj(h0).split(parts: 3, axis: -1)
                let bx = parts[0] * parts[2]
                let seq = concatenated([state.asType(bx.dtype), bx[0]], axis: 0)
                let conv = sc.conv(take(seq, winMX, axis: 0))  // [N, 1, H]: one causal window per node
                h = sc.outProj(parts[1] * conv.reshaped(1, N, -1))
            }
            x = layer.finish(x, h)
            // One lazy graph over all 24 layers held up to ~500 MB more than one layer's
            // activations; evaluating layer by layer bounds that (same ops, same numbers).
            if evalEvery > 0 && (li + 1) % evalEvery == 0 { eval(x) }
        }
        return bb.embeddingNorm(x)[0]
    }

    /// Fallback: every root-to-leaf path is a plain batch row through the stock forward.
    func hiddenFlat() -> MLXArray {
        let bb = eng.model.backbone
        let N = tok.count
        var hasChild = [Bool](repeating: false, count: N)
        for p in parent where p >= 0 { hasChild[p] = true }
        var rows: [[Int]] = []
        for leaf in 0..<N where !hasChild[leaf] {
            var chain: [Int] = []
            var n = leaf
            while n >= 0 {
                chain.append(n)
                n = parent[n]
            }
            rows.append(chain.reversed())
        }
        var whereRow = [Int](repeating: -1, count: N), whereCol = [Int](repeating: -1, count: N)
        let longest = rows.map { $0.count }.max() ?? 1
        var parts: [MLXArray] = []
        for start in stride(from: 0, to: rows.count, by: 12) {
            let chunk = rows[start..<min(rows.count, start + 12)]
            var ids = [Int32](repeating: Int32(eng.imEnd), count: chunk.count * longest)
            for (i, r) in chunk.enumerated() {
                for (j, n) in r.enumerated() {
                    ids[i * longest + j] = Int32(tok[n])
                    if whereRow[n] < 0 {
                        whereRow[n] = start + i
                        whereCol[n] = j
                    }
                }
            }
            let emb = bb.embedTokens(MLXArray(ids, [chunk.count, longest]))
            let h = bb(embeddings: emb, cache: eng.fork(st, batch: chunk.count))
            eval(h)
            parts.append(h)
        }
        let allh = concatenated(parts, axis: 0)
        let H = allh.dim(2)
        let flat = MLXArray((0..<N).map { Int32(whereRow[$0] * longest + whereCol[$0]) })
        return take(allh.reshaped(-1, H), flat, axis: 0)
    }

    /// Follow the greedy path through the tree: (tokens, finished, logp).
    func walk(_ stop: Set<Int>) -> ([Int], Bool, Double) {
        var t = st.t0
        var ids = [t]
        var lp = st.lp0[t]
        var node = -1
        while !stop.contains(t) {
            guard let n = child(node, t) else { return (ids, false, lp) }
            node = n
            t = argmax[node]
            ids.append(t)
            lp += maxlp[node]
        }
        return (ids, true, lp)
    }
}

// MARK: - Engine

final class Candidate {
    let kind: String
    let line: Int
    let rank: Int
    let ids: [Int]
    var lp: Double?
    var bound: Double = 0
    init(kind: String, line: Int, rank: Int, ids: [Int]) {
        self.kind = kind
        self.line = line
        self.rank = rank
        self.ids = ids
    }
}

final class LFMEngine {
    let model: LFM3OmniASRModel
    let tokenizer: Tokenizer
    let modelID: String
    let foreignWords: (String, String) -> [String]

    var treeOK = true
    let vocab: Int
    let audioID: Int
    let imEnd: Int
    let stop: Set<Int>
    let window: Int
    let convK: Int
    let endTokens: [Int]
    private let placeholderMask: MLXArray  // [V] float32: -inf at speech/image placeholders
    private var promptParts: [String: ([Int], [Int])] = [:]
    private var tokCache: [String: [Int]] = [:]
    private var pieceSpace: [Int: Bool] = [:]

    init(model: LFM3OmniASRModel, tokenizer: Tokenizer, modelID: String,
         foreignWords: @escaping (String, String) -> [String]) throws {
        self.model = model
        self.tokenizer = tokenizer
        self.modelID = modelID
        self.foreignWords = foreignWords
        let cfg = model.config
        vocab = cfg.text.vocabSize
        audioID = cfg.audioTokenID
        guard let ie = tokenizer.convertTokenToId("<|im_end|>") else { throw LFMASRError.tokenizer("no <|im_end|>") }
        imEnd = ie
        var stop = Set(cfg.eosTokenIDs)
        for t in ["<|audio_start|>", "<|mixed_start|>"] {
            if let id = tokenizer.convertTokenToId(t) { stop.insert(id) }
        }
        stop.insert(ie)
        self.stop = stop
        window = cfg.text.slidingWindow
        convK = cfg.text.convLCache
        var ends = [ie]
        for p in [".", "?", "!"] {
            let ids = tokenizer.encode(text: p, addSpecialTokens: false)
            if ids.count == 1 { ends.append(ids[0]) }
        }
        endTokens = ends
        var pm = [Float](repeating: 0, count: cfg.text.vocabSize)
        for t in [cfg.audioTokenID, cfg.audioOutTokenID, cfg.imageTokenID, cfg.videoTokenID] where t < pm.count {
            pm[t] = -.infinity
        }
        placeholderMask = MLXArray(pm)
    }

    // ---- model plumbing ----

    func encode(_ text: String) -> [Int] {
        if let ids = tokCache[text] { return ids }
        let ids = tokenizer.encode(text: text, addSpecialTokens: false)
        if tokCache.count < 20000 { tokCache[text] = ids }
        return ids
    }

    func startsWord(_ token: Int) -> Bool {
        if let f = pieceSpace[token] { return f }
        let piece = tokenizer.decode(tokens: [token], skipSpecialTokens: false)
        let flag = piece.hasPrefix(" ") || !piece.contains { $0.isLetter || $0.isNumber }
        pieceSpace[token] = flag
        return flag
    }

    func decode(_ ids: [Int]) -> String {
        TextVariants.strip(tokenizer.decode(tokens: ids.filter { !stop.contains($0) }, skipSpecialTokens: true))
    }

    /// The chat-templated prompt around the audio placeholder, as `_prompt` renders it with
    /// mlx-vlm's apply_chat_template + wrap_media (token ids verified against Python).
    func prompt(_ system: String) throws -> ([Int], [Int]) {
        if let p = promptParts[system] { return p }
        let text = "<|startoftext|><|im_start|>system\n\(system)<|im_end|>\n<|im_start|>user\n"
            + "<|vision_start|><|audio|><|vision_end|><|im_end|>\n<|im_start|>assistant\n<think></think>"
        let ids = tokenizer.encode(text: text, addSpecialTokens: false)
        guard let k = ids.firstIndex(of: audioID), ids.filter({ $0 == audioID }).count == 1 else {
            throw LFMASRError.tokenizer("prompt does not contain exactly one <|audio|>")
        }
        let parts = (Array(ids[..<k]), Array(ids[(k + 1)...]))
        promptParts[system] = parts
        return parts
    }

    /// Audio tower + projector, once per clip: one backbone embedding per 80 ms. [A, H]
    func encodeAudio(_ pcm: [Float]) -> MLXArray {
        let (feats, T) = AudioFrontEnd.logMel(pcm)
        let x = MLXArray(feats, [1, AudioFrontEnd.numMelBins, T])
        let aud = model.audioProjector(model.audioTower(x))
        eval(aud)
        return aud
    }

    func logits(_ hidden: MLXArray) -> MLXArray {
        model.backbone.embedTokens.asLinear(hidden).asType(.float32) + placeholderMask
    }

    func prefill(_ aud: MLXArray, system: String) throws -> PromptState {
        let (pre, suf) = try prompt(system)
        let bb = model.backbone
        let ePre = bb.embedTokens(MLXArray(pre.map { Int32($0) }).expandedDimensions(axis: 0))
        let eSuf = bb.embedTokens(MLXArray(suf.map { Int32($0) }).expandedDimensions(axis: 0))
        let emb = concatenated([ePre, aud.asType(ePre.dtype).expandedDimensions(axis: 0), eSuf], axis: 1)
        let cache = bb.makeCache()
        let hidden = bb(embeddings: emb, cache: cache)[0..., -1, 0...]
        let lg = logits(hidden)[0]
        let lp0 = lg - lg.logSumExp(axis: -1)
        var snap: [LayerSnap] = []
        var toEval: [MLXArray] = [lp0]
        for (layer, c) in zip(bb.layers, cache) {
            if layer.isAttention {
                snap.append(.attn(keys: c.keys!, values: c.values!, sliding: layer.layerType == "sliding_attention"))
                toEval += [c.keys!, c.values!]
            } else {
                let s = c.conv![0]
                snap.append(.conv(s))
                toEval.append(s)
            }
        }
        eval(toEval)
        let lp = lp0.asArray(Float.self).map { Double($0) }
        var t0 = 0
        var best = -Double.infinity
        for (i, v) in lp.enumerated() where v > best {
            best = v
            t0 = i
        }
        return PromptState(snap: snap, lp0: lp, t0: t0, P: pre.count + aud.dim(0) + suf.count)
    }

    /// A fresh cache continuing from the prompt snapshot, for `batch` rows.
    func fork(_ st: PromptState, batch: Int = 1) -> [LayerCache] {
        func rep(_ a: MLXArray) -> MLXArray { batch > 1 ? repeated(a, count: batch, axis: 0) : a }
        return st.snap.map { item in
            switch item {
            case .conv(let s):
                return LayerCache(conv: rep(s.expandedDimensions(axis: 0)), keys: nil, values: nil, offset: st.P)
            case .attn(let k, let v, _):
                return LayerCache(conv: nil, keys: rep(k), values: rep(v), offset: st.P)
            }
        }
    }

    /// Finish a greedy decode whose first tokens `ids` (logp `lp`) are already known.
    func continueGreedy(_ st: PromptState, _ ids0: [Int], _ lp0: Double, _ maxTokens: Int) -> ([Int], Double) {
        var ids = ids0, lp = lp0
        if stop.contains(ids.last!) || ids.count >= maxTokens { return (ids, lp) }
        let cache = fork(st)
        let bb = model.backbone
        var feed = ids
        while true {
            let emb = bb.embedTokens(MLXArray(feed.map { Int32($0) }).expandedDimensions(axis: 0))
            let h = bb(embeddings: emb, cache: cache)
            let lg = logits(h[0..., -1, 0...])[0]
            let am = lg.argMax()
            let mv = lg.max() - lg.logSumExp(axis: -1)
            eval(am, mv)
            let t = Int(am.item(Int32.self))
            ids.append(t)
            lp += Double(mv.item(Float.self))
            if stop.contains(t) || ids.count >= maxTokens { return (ids, lp) }
            feed = [t]
        }
    }

    func greedy(_ st: PromptState, _ maxTokens: Int) -> ([Int], Double) {
        continueGreedy(st, [st.t0], st.lp0[st.t0], maxTokens)
    }

    /// Warm up, and confirm the tree pass reproduces the stock forward pass. If it does not,
    /// scoring falls back to plain batches. Returns (tree totals, flat totals).
    @discardableResult
    func selfCheck() throws -> ([Double], [Double]) {
        // rng.standard_normal(12000) * 0.01: any low-level noise does for a warm-up / check
        var gen = SplitMix64(seed: 0)
        let pcm = (0..<12000).map { _ in Float(gen.nextGaussian() * 0.01) }
        let aud = encodeAudio(pcm)
        let st = try prefill(aud, system: Steering.system("es"))
        let seqs = ["Hola, buenos días.", "Hola, buenas tardes.", "Gracias."].map { encode($0) + [imEnd] }
        func totals() -> [Double] {
            let tree = Tree(self, st)
            let idx = seqs.map { tree.addSeq($0) }
            tree.run()
            return idx.map { tree.total($0) }
        }
        treeOK = true
        let treeTotals = totals()
        treeOK = false
        let flatTotals = totals()
        let maxDiff = zip(treeTotals, flatTotals).map { abs($0 - $1) }.max() ?? 0
        treeOK = treeTotals.allSatisfy { $0.isFinite } && maxDiff < 1.0
        // debugging knob (parity runs only): LFM_FLAT_SCORING=1 forces the batch fallback
        if ProcessInfo.processInfo.environment["LFM_FLAT_SCORING"] == "1" { treeOK = false }
        _ = greedy(st, 4)
        return (treeTotals, flatTotals)
    }

    // ---- candidates ----

    func candidates(_ lines: [String], kind: String, homophonePairs: [[String]]?) -> [Candidate] {
        var out: [Candidate] = []
        for (li, line) in lines.enumerated() {
            for (rank, v) in TextVariants.lineVariants(line, homophonePairs: homophonePairs).enumerated() {
                let ids = encode(v)
                if !ids.isEmpty { out.append(Candidate(kind: kind, line: li, rank: rank, ids: ids + [imEnd])) }
            }
        }
        return out
    }

    func addWithinBudget(_ tree: Tree, _ cands: [Candidate]) -> [(Candidate, Int)] {
        let sorted = cands.enumerated().sorted { ($0.element.rank, $0.offset) < ($1.element.rank, $1.offset) }.map { $0.element }
        var items: [(Candidate, Int)] = []
        for c in sorted {
            if tree.tok.count >= Steering.maxTreeNodes { break }
            items.append((c, tree.addSeq(c.ids)))
        }
        return items
    }

    struct Scored {
        var freeIDs: [Int]
        var freeLP: Double
        var nodes: Int
        var speculative: Bool
    }

    func scoreFinal(_ st: PromptState, _ cands: [Candidate], marginNats: Double, maxTokens: Int, prune: Bool) -> Scored {
        let lp0 = st.lp0, t0 = st.t0
        for c in cands { c.bound = lp0[c.ids[0]] }
        let slack = marginNats + 1.5
        var scored = 0
        func reachable(_ freeLP: Double, _ pending: [Candidate]) -> [Candidate] {
            pending.filter { !prune || $0.bound >= freeLP - slack }
        }
        func fill(_ tree: Tree, _ items: [(Candidate, Int)]) {
            for (c, i) in items { c.lp = tree.total(i) }
        }
        var ids: [Int]
        var freeLP: Double
        let speculative: Bool
        if !cands.isEmpty && cands.contains(where: { $0.ids[0] == t0 }) {
            let first = cands.filter { !prune || $0.bound >= lp0[t0] - slack }
            let tree = Tree(self, st)
            let items = addWithinBudget(tree, first)
            tree.run()
            scored += tree.tok.count
            fill(tree, items)
            var done: Bool
            (ids, done, freeLP) = tree.walk(stop)
            let tried = Set(first.map { ObjectIdentifier($0) })
            var rest = cands.filter { !tried.contains(ObjectIdentifier($0)) }
            if !done {
                let freeGuess: Double
                (ids, freeGuess) = continueGreedy(st, ids, freeLP, maxTokens)
                rest = reachable(freeGuess, rest)
                let tree2 = Tree(self, st)
                let iFree = tree2.addSeq(ids)
                let items2 = addWithinBudget(tree2, rest)
                tree2.run()
                scored += tree2.tok.count
                fill(tree2, items2)
                freeLP = tree2.total(iFree)
            } else {
                rest = reachable(freeLP, rest)
                if !rest.isEmpty {
                    let tree2 = Tree(self, st)
                    let items2 = addWithinBudget(tree2, rest)
                    tree2.run()
                    scored += tree2.tok.count
                    fill(tree2, items2)
                }
            }
            done = true
            speculative = true
        } else {
            let freeGuess: Double
            (ids, freeGuess) = greedy(st, maxTokens)
            freeLP = freeGuess
            let live = reachable(freeGuess, cands)
            if !live.isEmpty {
                let tree = Tree(self, st)
                let iFree = tree.addSeq(ids)
                let items = addWithinBudget(tree, live)
                tree.run()
                scored += tree.tok.count
                fill(tree, items)
                freeLP = tree.total(iFree)
            }
            speculative = false
        }
        return Scored(freeIDs: ids, freeLP: freeLP, nodes: scored, speculative: speculative)
    }

    struct Verdict {
        var text: String?
        var freeIsTranslation: Bool
        var lineGap: Double?
        var lineBlocked: Bool
        var nodes: Int
    }

    /// Second opinion under the OTHER language's prompt (same audio encoding).
    func verify(_ aud: MLXArray, lang: String, freeIDs: [Int], maxTokens: Int,
                seqs: [[Int]]? = nil, body: [Int]? = nil, lineBar: Double = 0.0) throws -> Verdict {
        let st = try prefill(aud, system: Steering.system(Steering.otherLang[lang]))
        let tree = Tree(self, st)
        let iFree = tree.addSeq(freeIDs)
        let idx = (seqs ?? []).map { tree.addSeq($0) }
        var handles: ([Int], [[Int]])? = nil
        if let body, !body.isEmpty { handles = tree.addBody(body, endTokens) }
        tree.run()
        let freeLP = tree.total(iFree)
        var lineLP: Double? = idx.map { tree.total($0) }.max()
        if let (step, ends) = handles {
            lineLP = step.reduce(0.0) { $0 + tree.pairLP[$1] } + logAddExpReduce(ends.last!.map { tree.pairLP[$0] })
        }
        let freeBar = Steering.guardBar(freeIDs.count, Steering.guardFreeFactor)
        var (ids, done, lp) = tree.walk(stop)
        if !done && (freeLP - lp < -freeBar || (lineLP != nil && lineLP! - lp < -lineBar)) {
            (ids, lp) = continueGreedy(st, ids, lp, maxTokens)
            done = true
        }
        return Verdict(
            text: done ? decode(ids) : nil,
            freeIsTranslation: freeLP - lp < -freeBar,
            lineGap: lineLP.map { $0 - lp },
            lineBlocked: lineLP != nil && lineLP! - lp < -lineBar,
            nodes: tree.tok.count)
    }

    // ---- public entry points (worker thread) ----

    func transcribe(pcm: [Float], duration: Double, expectedLines: [String]?, confusables: [String]?,
                    homophonePairs: [[String]]?, margin: Double?, lead: Double, lang lang0: String?) throws -> [String: Any] {
        let lang: String? = (lang0 == "es" || lang0 == "en") ? lang0 : nil
        let effMargin = margin == nil ? Steering.defaultMargin : max(0.0, margin!)
        let marginNats = effMargin * Steering.marginScale
        let t0 = Date()
        let (hasSpeech, onsetMs) = Steering.vadEnabled
            ? AudioFrontEnd.speechActivity(pcm, needsVoicing: Steering.vadNeedsVoicing) : (pcm.count >= 1600, nil)

        func ms(_ since: Date) -> Int { Int((Date().timeIntervalSince(since) * 1000).rounded()) }
        var res: [String: Any] = [
            "text": "", "free_text": "", "steered": false, "matched_kind": "empty",
            "decoy_blocked": false, "best_decoy": NSNull(), "gap": NSNull(), "free_logp": NSNull(),
            "best_expected": NSNull(), "best_expected_gap": NSNull(), "candidates_scored": 0,
            "lang": lang as Any? ?? NSNull(), "lang_penalty": 0.0, "foreign_words": [String](),
            "guard_blocked": false, "guard_gap": NSNull(), "margin": effMargin,
            "margin_nats": pyRound(marginNats, 2), "ms": 0, "audio_s": pyRound(duration, 2),
            "onset_ms": onsetMs as Any? ?? NSNull(), "words": [Any](), "model": modelID, "cost": 0.0,
        ]
        if !hasSpeech {
            res["ms"] = ms(t0)
            return res
        }

        func uniq(_ xs: [String]?, _ cap: Int) -> [String] {
            var seen = Set<String>(), out: [String] = []
            for s in xs ?? [] {
                let t = TextVariants.strip(s)
                if !t.isEmpty && !seen.contains(t) {
                    seen.insert(t)
                    out.append(t)
                }
            }
            return Array(out.prefix(cap))
        }
        let expected = uniq(expectedLines, 30)
        let decoys = uniq(confusables, 12)
        let steering = marginNats > 0.0 && !expected.isEmpty
        let maxTokens = min(200, 24 + Int(12 * duration))

        var stages: [(String, Date)] = [("start", t0)]
        let aud = encodeAudio(pcm)
        stages.append(("audio", Date()))
        let st = try prefill(aud, system: Steering.system(lang))
        stages.append(("prompt", Date()))

        var cands: [Candidate] = []
        if steering {
            cands = candidates(expected, kind: "expected", homophonePairs: homophonePairs)
                + candidates(decoys, kind: "decoy", homophonePairs: homophonePairs)
        }
        var scored = scoreFinal(st, cands, marginNats: marginNats, maxTokens: maxTokens, prune: lead <= 0.0)
        stages.append(("decode_score", Date()))
        let freeIDs = scored.freeIDs, freeLP = scored.freeLP
        var freeText = decode(freeIDs)
        let freeLetters = Double(TextVariants.letters(freeText))

        // (logp or ceiling, line, exact?, tokens of the best variant), best first
        func bestPerLine(_ kind: String, _ lines: [String]) -> [(Double, String, Bool, Int)] {
            var order: [Int] = []
            var best: [Int: (Double, Bool, Int)] = [:]
            for c in cands where c.kind == kind {
                if Double(TextVariants.letters(lines[c.line])) < Steering.minLengthRatio * freeLetters { continue }
                let (val, exact) = c.lp != nil ? (c.lp!, true) : (c.bound, false)
                if let cur = best[c.line] {
                    if (exact && !cur.1) || (exact == cur.1 && val > cur.0) { best[c.line] = (val, exact, c.ids.count) }
                } else {
                    order.append(c.line)
                    best[c.line] = (val, exact, c.ids.count)
                }
            }
            let rows = order.map { li -> (Double, String, Bool, Int) in
                let b = best[li]!
                return (b.0, lines[li], b.1, b.2)
            }
            // sorted(key=(exact, value), reverse=True), stable
            return rows.enumerated().sorted { l, r in
                let a = l.element, b = r.element
                if a.2 != b.2 { return a.2 && !b.2 }
                if a.0 != b.0 { return a.0 > b.0 }
                return l.offset < r.offset
            }.map { $0.element }
        }

        let expScored = bestPerLine("expected", expected)
        let decoyScored = bestPerLine("decoy", decoys)

        var chosenText = freeText, matchedKind = "free", steered = false
        var chosenGap = 0.0
        var decoyBlocked = false
        var bestDecoy: String? = nil
        var accepted: (Double, String, Int)? = nil
        if let top = expScored.first {
            let (bestLP, bestLine, exact, bestN) = top
            res["best_expected"] = bestLine
            res["best_expected_gap"] = pyRound(bestLP - freeLP, 3)
            chosenGap = pyRound(bestLP - freeLP, 3)
            if exact {
                let exactDecoys = decoyScored.filter { $0.2 }
                let runnerUp = expScored.count > 1 ? expScored[1].0 : -Double.infinity
                if let d = exactDecoys.first, d.0 > bestLP + 0.25 {
                    decoyBlocked = true
                    bestDecoy = d.1
                } else if bestLP - freeLP >= -marginNats && (lead <= 0.0 || bestLP - runnerUp >= lead) {
                    accepted = (bestLP, bestLine, bestN)
                }
            }
        }

        if let lang, Steering.guardEnabled {
            var seqs: [[Int]]? = nil
            if let acc = accepted {
                let li = expected.firstIndex(of: acc.1)!
                let mine = cands.filter { $0.kind == "expected" && $0.line == li && $0.lp != nil }
                let sortedMine = mine.enumerated().sorted { l, r in
                    if l.element.lp! != r.element.lp! { return l.element.lp! > r.element.lp! }
                    return l.offset < r.offset
                }.map { $0.element }
                seqs = sortedMine.prefix(24).map { $0.ids }
            }
            let verdict = try verify(aud, lang: lang, freeIDs: freeIDs, maxTokens: maxTokens, seqs: seqs,
                                     lineBar: accepted != nil ? Steering.guardBar(accepted!.2) : 0.0)
            stages.append(("verify", Date()))
            scored.nodes += verdict.nodes
            let otherText = verdict.text
            var replaceFree = verdict.freeIsTranslation && !(otherText ?? "").isEmpty
                && TextVariants.normText(otherText) != TextVariants.normText(freeText)
            if let acc = accepted {
                res["guard_gap"] = pyRound(verdict.lineGap!, 3)
                if verdict.lineBlocked {
                    res["guard_blocked"] = true
                    if !(otherText ?? "").isEmpty && TextVariants.normText(freeText) == TextVariants.normText(acc.1) {
                        replaceFree = true
                    }
                    accepted = nil
                }
            }
            if replaceFree && accepted == nil { freeText = otherText! }
            res["other_prompt_text"] = otherText as Any? ?? NSNull()
        }

        if let acc = accepted {
            chosenText = acc.1
            matchedKind = "expected"
            steered = TextVariants.normText(acc.1) != TextVariants.normText(freeText)
        } else {
            chosenText = freeText
        }
        if chosenText.isEmpty { matchedKind = "empty" }

        var stagesMs: [String: Int] = [:]
        for i in 1..<stages.count {
            stagesMs[stages[i].0] = Int((stages[i].1.timeIntervalSince(stages[i - 1].1) * 1000).rounded())
        }
        res["text"] = chosenText
        res["free_text"] = freeText
        res["steered"] = steered
        res["matched_kind"] = matchedKind
        res["decoy_blocked"] = decoyBlocked
        res["best_decoy"] = bestDecoy as Any? ?? NSNull()
        res["gap"] = chosenGap
        res["free_logp"] = pyRound(freeLP, 3)
        res["candidates_scored"] = cands.filter { $0.lp != nil }.count + 1
        res["tree_nodes"] = scored.nodes
        res["scoring"] = treeOK ? "tree" : "flat"
        res["speculative"] = scored.speculative
        res["stages_ms"] = stagesMs
        res["foreign_words"] = lang != nil ? foreignWords(freeText, lang!) : [String]()
        res["ms"] = ms(t0)
        return res
    }

    func transcribePartial(pcm: [Float], duration: Double, lang lang0: String?, expectedLines: [String]?,
                           homophonePairs: [[String]]?, margin: Double?) throws -> [String: Any] {
        let lang: String? = (lang0 == "es" || lang0 == "en") ? lang0 : nil
        let effMargin = margin == nil ? Steering.defaultMargin : max(0.0, margin!)
        let marginNats = effMargin * Steering.marginScale * Steering.partialMarginFraction
        let t0 = Date()
        func done(_ text: String, _ free: String, _ steered: Bool) -> [String: Any] {
            ["text": text, "free_text": free, "steered": steered,
             "ms": Int((Date().timeIntervalSince(t0) * 1000).rounded())]
        }
        if pcm.count < 3200 { return done("", "", false) }
        let (hasSpeech, _) = Steering.vadEnabled
            ? AudioFrontEnd.speechActivity(pcm, needsVoicing: Steering.vadNeedsVoicing) : (true, nil)
        if !hasSpeech { return done("", "", false) }

        let maxTokens = min(64, 10 + Int(10 * duration))
        let aud = encodeAudio(pcm)
        let st = try prefill(aud, system: Steering.system(lang))
        let lp0 = st.lp0, t0Tok = st.t0

        var seen = Set<String>(), lines: [String] = []
        for x in expectedLines ?? [] {
            let t = TextVariants.strip(x)
            if !t.isEmpty && !seen.contains(t) {
                seen.insert(t)
                lines.append(t)
            }
        }
        lines = Array(lines.prefix(30))
        var bodies: [(Double, Int, [Int])] = []
        if marginNats > 0.0 && treeOK {
            let floor = lp0[t0Tok] - marginNats - 4.0
            for (li, line) in lines.enumerated() {
                var spellings = Array(TextVariants.lineBodies(line, homophonePairs: homophonePairs).0.prefix(6))
                // clipped audio often comes back without the sentence-initial capital
                for b in spellings.prefix(2) where b.first?.isUppercase == true {
                    spellings.append(b.prefix(1).lowercased() + b.dropFirst())
                }
                for body in spellings {
                    let ids = encode(body)
                    if !ids.isEmpty && lp0[ids[0]] >= floor { bodies.append((lp0[ids[0]], li, ids)) }
                }
            }
            bodies = bodies.enumerated().sorted { l, r in
                if l.element.0 != r.element.0 { return l.element.0 > r.element.0 }
                return l.offset < r.offset
            }.map { $0.element }
            bodies = Array(bodies.prefix(16))
        }

        if bodies.isEmpty {
            let (ids, _) = greedy(st, maxTokens)
            let text = decode(ids)
            return done(text, text, false)
        }

        let tree = Tree(self, st)
        let handles = bodies.map { tree.addBody($0.2, endTokens) }
        tree.run()
        var (ids, finished, freeLP) = tree.walk(stop)
        if !finished { (ids, freeLP) = continueGreedy(st, ids, freeLP, maxTokens) }
        var freeText = decode(ids)

        var best: (Double, Int, [Int], Int)? = nil
        for ((_, li, body), (step, ends)) in zip(bodies, handles) {
            var cum = 0.0
            var score: [Double] = []
            for (j, s) in step.enumerated() {
                cum += tree.pairLP[s]
                score.append(cum + logAddExpReduce(ends[j].map { tree.pairLP[$0] }))
            }
            var u = 0
            for j in 1..<score.count where score[j] > score[u] { u = j }
            if score.last! >= score[u] - 1.0 { u = body.count - 1 }
            if best == nil || score[u] > best!.0 { best = (score[u], li, body, u + 1) }
        }

        var text = freeText, steered = false
        if let b = best, b.0 >= freeLP - marginNats {
            let (_, li, body, u) = b
            let line = lines[li]
            var shown: String
            if u >= body.count {
                shown = line
            } else {
                var nWords = tokenizer.decode(tokens: Array(body[..<u]), skipSpecialTokens: false)
                    .split(whereSeparator: { $0.isWhitespace }).count
                if !startsWord(body[u]) { nWords -= 1 }
                if nWords >= 2 {
                    let words = line.split(whereSeparator: { $0.isWhitespace }).prefix(nWords).joined(separator: " ")
                    var w = Substring(words)
                    while let last = w.last, ",;:".contains(last) { w = w.dropLast() }
                    shown = String(w)
                } else {
                    shown = ""
                }
            }
            if !shown.isEmpty, let lang, Steering.guardEnabled {
                let verdict = try verify(aud, lang: lang, freeIDs: ids, maxTokens: maxTokens,
                                         body: Array(body[..<u]), lineBar: Steering.guardBar(u + 1))
                if verdict.lineBlocked {
                    shown = ""
                    if let vt = verdict.text, !vt.isEmpty, !TextVariants.normText(freeText).isEmpty,
                       TextVariants.normText(line).hasPrefix(TextVariants.normText(freeText)) {
                        freeText = vt
                        text = vt
                    }
                }
            }
            if !shown.isEmpty {
                text = shown
                steered = TextVariants.normText(shown) != TextVariants.normText(freeText)
            }
        }
        return done(text, freeText, steered)
    }
}

/// Deterministic Gaussian noise for the warm-up clip.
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
        return sqrt(-2 * log(u1)) * cos(2 * Double.pi * u2)
    }
}
