// Parity helpers for the lfm-asr-check tool (not used by the app).

import Foundation
import MLX
import Tokenizers

public enum LFMDebug {
    public static func tokenize(modelDirectory: URL, texts: [String]) async throws -> [[Int]] {
        let tok = try await AutoTokenizer.from(modelFolder: modelDirectory)
        return texts.map { tok.encode(text: $0, addSpecialTokens: false) }
    }

    /// Writes features.f32 [128, T], aud.f32 [A, H], lp0.f32 [V] for `wav` and returns
    /// prompt ids, the greedy transcript under the Spanish prompt, and VAD output.
    public static func dump(modelDirectory: URL, wav: URL, outDir: URL) async throws -> [String: Any] {
        let tok = try await AutoTokenizer.from(modelFolder: modelDirectory)
        let worker = MLXWorker(name: "lfm-debug")
        return try await worker.run {
            let model = try LFM3OmniASRModel.load(directory: modelDirectory)
            let eng = try LFMEngine(model: model, tokenizer: tok, modelID: LFMSteeredASR.modelID, foreignWords: { _, _ in [] })
            try FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
            func write(_ a: [Float], _ name: String) throws {
                try a.withUnsafeBufferPointer { Data(buffer: $0) }.write(to: outDir.appendingPathComponent(name))
            }
            let (pcm, _) = try AudioFrontEnd.decodeWav(Data(contentsOf: wav))
            let (feats, T) = AudioFrontEnd.logMel(pcm)
            try write(feats, "features.f32")
            var aud = eng.encodeAudio(pcm)
            do {  // audio tower stages: downsampler output and trunk output
                let x = MLXArray(feats, [1, AudioFrontEnd.numMelBins, T])
                let d = model.audioTower.downsample(x)
                try write(d.asType(.float32).asArray(Float.self), "s_down.f32")
                let tr = model.audioTower.lfm(d, window: model.config.audio.slidingWindow)
                try write(tr.asType(.float32).asArray(Float.self), "s_trunk.f32")
            }
            if let alt = ProcessInfo.processInfo.environment["LFM_DEBUG_AUD"] {
                // raw float32 [A, H] from the reference, to separate tower and backbone drift
                let d = try Data(contentsOf: URL(fileURLWithPath: alt))
                let fl = d.withUnsafeBytes { Array($0.bindMemory(to: Float.self)) }
                aud = MLXArray(fl, [aud.dim(0), aud.dim(1)]).asType(aud.dtype)
            }
            try write(aud.asType(.float32).asArray(Float.self), "aud.f32")
            let st = try eng.prefill(aud, system: Steering.system("es"))
            try write(st.lp0.map { Float($0) }, "lp0.f32")
            let (ids, lp) = eng.greedy(st, 40)
            var prompts: [String: Any] = [:]
            for l in ["es", "en", ""] {
                let (pre, suf) = try eng.prompt(Steering.system(l.isEmpty ? nil : l))
                prompts[l.isEmpty ? "None" : l] = ["pre": pre, "suf": suf]
            }
            let (sp, onset) = AudioFrontEnd.speechActivity(pcm)
            let (tt, ft) = try eng.selfCheck()
            return ["T": T, "A": aud.dim(0), "P": st.P, "greedy": ids, "greedy_lp": lp, "text": eng.decode(ids),
                    "prompts": prompts, "stop": Array(eng.stop).sorted(), "end_tokens": eng.endTokens,
                    "speech": sp, "onset_ms": onset as Any? ?? NSNull(), "tree_ok": eng.treeOK,
                    "tree_totals": tt, "flat_totals": ft, "peak_mb": Double(Memory.peakMemory) / 1e6]
        }
    }

    /// Peak-memory profile of one steered scoring pass (prefill, tree forward, head).
    public static func profile(modelDirectory: URL, wav: URL, expected: [String]) async throws -> [String: Any] {
        let tok = try await AutoTokenizer.from(modelFolder: modelDirectory)
        let worker = MLXWorker(name: "lfm-debug")
        return try await worker.run {
            let model = try LFM3OmniASRModel.load(directory: modelDirectory)
            let eng = try LFMEngine(model: model, tokenizer: tok, modelID: LFMSteeredASR.modelID, foreignWords: { _, _ in [] })
            Memory.cacheLimit = 0
            func mb(_ x: Int) -> Double { Double(x) / 1e6 }
            var out: [String: Any] = ["active_after_load": mb(Memory.activeMemory)]
            let (pcm, _) = try AudioFrontEnd.decodeWav(Data(contentsOf: wav))
            Memory.peakMemory = 0
            let aud = eng.encodeAudio(pcm)
            out["peak_audio"] = mb(Memory.peakMemory)
            Memory.peakMemory = 0
            let st = try eng.prefill(aud, system: Steering.system("es"))
            out["peak_prefill"] = mb(Memory.peakMemory)
            let tree = Tree(eng, st)
            _ = eng.addWithinBudget(tree, eng.candidates(expected, kind: "expected", homophonePairs: nil))
            out["nodes"] = tree.tok.count
            Memory.peakMemory = 0
            let h = tree.hiddenTree()
            eval(h)
            out["peak_tree_forward"] = mb(Memory.peakMemory)
            Memory.peakMemory = 0
            tree.run()
            out["peak_tree_run"] = mb(Memory.peakMemory)
            return out
        }
    }
}
