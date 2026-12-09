//
//  QwenTokenizer.swift
//  QwenASR
//
//  The Qwen3-ASR checkpoints ship vocab.json + merges.txt + tokenizer_config.json but no
//  tokenizer.json. mlx-audio-swift writes a generated tokenizer.json next to the weights;
//  here the same Qwen2 byte-level BPE description is built in memory (the model directory is
//  never written to) and handed to swift-transformers.
//  Tokenizer JSON layout adapted from mlx-audio-swift `generateTokenizerJSONIfMissing`
//  (MIT License, Copyright (c) 2025 Prince Canuma, see NOTICE).
//

import Foundation
import Hub
import Tokenizers

final class QwenTokenizer {
    let tokenizer: Tokenizer
    private var encodeCache: [String: [Int]] = [:]

    init(directory: URL) throws {
        let fm = FileManager.default
        let tokenizerJSON = directory.appendingPathComponent("tokenizer.json")
        let configURL = directory.appendingPathComponent("tokenizer_config.json")
        let configObj = (try? JSONSerialization.jsonObject(with: Data(contentsOf: configURL))) as? [String: Any] ?? [:]

        let data: [String: Any]
        if fm.fileExists(atPath: tokenizerJSON.path),
           let obj = try JSONSerialization.jsonObject(with: Data(contentsOf: tokenizerJSON)) as? [String: Any] {
            data = obj
        } else {
            data = try Self.buildTokenizerData(directory: directory, tokenizerConfig: configObj)
        }
        tokenizer = try AutoTokenizer.from(
            tokenizerConfig: Config(configObj as [NSString: Any]),
            tokenizerData: Config(data as [NSString: Any]))
    }

    private static func buildTokenizerData(directory: URL, tokenizerConfig: [String: Any]) throws -> [String: Any] {
        let vocabURL = directory.appendingPathComponent("vocab.json")
        let mergesURL = directory.appendingPathComponent("merges.txt")
        guard let vocab = try JSONSerialization.jsonObject(with: Data(contentsOf: vocabURL)) as? [String: Any] else {
            throw QwenASRError.badModel("vocab.json is not an object")
        }
        let merges = try String(contentsOf: mergesURL, encoding: .utf8)
            .components(separatedBy: "\n")
            .filter { !$0.hasPrefix("#") && !$0.isEmpty }

        var added: [(Int, [String: Any])] = []
        if let dec = tokenizerConfig["added_tokens_decoder"] as? [String: Any] {
            for (idStr, value) in dec {
                guard let id = Int(idStr), let t = value as? [String: Any] else { continue }
                added.append((id, [
                    "id": id,
                    "content": t["content"] ?? "",
                    "single_word": t["single_word"] ?? false,
                    "lstrip": t["lstrip"] ?? false,
                    "rstrip": t["rstrip"] ?? false,
                    "normalized": t["normalized"] ?? false,
                    "special": t["special"] ?? false,
                ]))
            }
        }
        added.sort { $0.0 < $1.0 }

        let pattern = #"(?i:'s|'t|'re|'ve|'m|'ll|'d)|[^\r\n\p{L}\p{N}]?\p{L}+|\p{N}| ?[^\s\p{L}\p{N}]+[\r\n]*|\s*[\r\n]+|\s+(?!\S)|\s+"#
        return [
            "version": "1.0",
            "added_tokens": added.map { $0.1 },
            "normalizer": ["type": "NFC"],
            "pre_tokenizer": [
                "type": "Sequence",
                "pretokenizers": [
                    ["type": "Split", "pattern": ["Regex": pattern], "behavior": "Isolated", "invert": false],
                    ["type": "ByteLevel", "add_prefix_space": false, "trim_offsets": false, "use_regex": false],
                ],
            ],
            "decoder": ["type": "ByteLevel", "add_prefix_space": false, "trim_offsets": false, "use_regex": false],
            "model": [
                "type": "BPE",
                "unk_token": NSNull(),
                "continuing_subword_prefix": "",
                "end_of_word_suffix": "",
                "fuse_unk": false,
                "byte_fallback": false,
                "vocab": vocab,
                "merges": merges,
            ],
        ]
    }

    /// `tok.encode(text, add_special_tokens=False)`, memoised like `_encode_text`.
    func encode(_ text: String) -> [Int] {
        if let hit = encodeCache[text] { return hit }
        let ids = tokenizer.encode(text: text, addSpecialTokens: false)
        if encodeCache.count > 8192 { encodeCache.removeAll() }
        encodeCache[text] = ids
        return ids
    }

    /// `tok.decode(ids, skip_special_tokens=True)` (not stripped).
    func decode(_ ids: [Int]) -> String {
        tokenizer.decode(tokens: ids, skipSpecialTokens: true)
    }

    func singleToken(_ text: String) throws -> Int {
        let ids = tokenizer.encode(text: text, addSpecialTokens: false)
        guard ids.count == 1 else { throw QwenASRError.badModel("expected a single token for \(text), got \(ids)") }
        return ids[0]
    }
}
