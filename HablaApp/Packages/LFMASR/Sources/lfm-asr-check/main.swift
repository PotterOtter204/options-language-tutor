// lfm-asr-check: load LFM3-Omni from a directory and run LFMSteeredASR on WAV files.
//
//   lfm-asr-check <model-dir> cases.json [out.jsonl]
//       cases.json: [{"id": ..., "wav": path, "mode": "final"|"partial", "expected": [...],
//                     "confusables": [...], "homophone_pairs": [[a,b]], "margin": x, "lead": x,
//                     "lang": "es"|"en"|null}]
//       Prints one JSON object per case ({"id", "mode", "result"}), plus load info first.
//   lfm-asr-check <model-dir> --tokens "text" ...      token ids of each text
//   lfm-asr-check <model-dir> --dump file.wav out-dir  features / audio embeddings / lp0 (raw f32)

import Foundation
import LFMASR

func jsonLine(_ obj: Any) -> String {
    func clean(_ v: Any) -> Any {
        switch v {
        case let d as Double: return d.isFinite ? d : NSNull()
        case let d as [String: Any]: return d.mapValues(clean)
        case let a as [Any]: return a.map(clean)
        default: return v
        }
    }
    let data = try! JSONSerialization.data(withJSONObject: clean(obj), options: [.sortedKeys, .withoutEscapingSlashes])
    return String(data: data, encoding: .utf8)!
}

let args = CommandLine.arguments
guard args.count >= 3 else {
    FileHandle.standardError.write("usage: lfm-asr-check <model-dir> cases.json [out.jsonl] | --tokens ... | --dump wav dir\n".data(using: .utf8)!)
    exit(2)
}
let modelDir = URL(fileURLWithPath: args[1])

let sema = DispatchSemaphore(value: 0)
Task {
    defer { sema.signal() }
    do {
        if args[2] == "--tokens" {
            let ids = try await LFMDebug.tokenize(modelDirectory: modelDir, texts: Array(args[3...]))
            for (t, i) in zip(args[3...], ids) { print(jsonLine(["text": t, "ids": i])) }
            return
        }
        if args[2] == "--profile" {
            let info = try await LFMDebug.profile(modelDirectory: modelDir, wav: URL(fileURLWithPath: args[3]),
                                                  expected: Array(args[4...]))
            print(jsonLine(info))
            return
        }
        if args[2] == "--dump" {
            let info = try await LFMDebug.dump(modelDirectory: modelDir, wav: URL(fileURLWithPath: args[3]),
                                               outDir: URL(fileURLWithPath: args[4]))
            print(jsonLine(info))
            return
        }
        let cases = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: args[2]))) as! [[String: Any]]
        let out: FileHandle? = args.count > 3 ? {
            FileManager.default.createFile(atPath: args[3], contents: nil)
            return FileHandle(forWritingAtPath: args[3])
        }() : nil
        let asr = LFMSteeredASR(modelDirectory: modelDir, foreignWords: { _, _ in [] })
        let tLoad = Date()
        try await asr.load()
        try await asr.load()  // idempotent
        let loadInfo: [String: Any] = [
            "event": "load", "load_s": asr.loadSeconds ?? -1, "wall_s": Date().timeIntervalSince(tLoad),
            "self_check": asr.selfCheckReport, "memory": LFMSteeredASR.memoryStats(),
        ]
        print(jsonLine(loadInfo))
        out?.write((jsonLine(loadInfo) + "\n").data(using: .utf8)!)
        for c in cases {
            let wav = try Data(contentsOf: URL(fileURLWithPath: c["wav"] as! String))
            let mode = (c["mode"] as? String) ?? "final"
            let lang = c["lang"] as? String
            let expected = c["expected"] as? [String]
            let pairs = c["homophone_pairs"] as? [[String]]
            let margin = (c["margin"] as? NSNumber)?.doubleValue
            let t = Date()
            let result: [String: Any]
            if mode == "partial" {
                result = try await asr.transcribePartial(wav: wav, lang: lang, expected: expected,
                                                         homophonePairs: pairs, margin: margin)
            } else {
                result = try await asr.transcribe(
                    wav: wav, expected: expected, confusables: c["confusables"] as? [String],
                    boostPhrases: c["boost_phrases"] as? [String], homophonePairs: pairs, margin: margin,
                    lead: (c["lead"] as? NSNumber)?.doubleValue ?? 0.0, enableBoost: true, lang: lang)
            }
            let line = jsonLine(["id": c["id"] ?? "", "mode": mode, "wall_ms": Date().timeIntervalSince(t) * 1000, "peak_mb": Double(LFMSteeredASR.memoryStats()["peak"]!) / 1e6,
                                 "result": result])
            print(line)
            out?.write((line + "\n").data(using: .utf8)!)
        }
        let end: [String: Any] = ["event": "end", "memory": LFMSteeredASR.memoryStats()]
        print(jsonLine(end))
        out?.write((jsonLine(end) + "\n").data(using: .utf8)!)
        await asr.unload()
    } catch {
        FileHandle.standardError.write("error: \(error)\n".data(using: .utf8)!)
        exit(1)
    }
}
sema.wait()
