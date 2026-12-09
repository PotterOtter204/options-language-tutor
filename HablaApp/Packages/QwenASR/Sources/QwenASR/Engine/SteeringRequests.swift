//
//  SteeringRequests.swift
//  QwenASR
//
//  `_transcribe_on_worker` and `_partial_on_worker` of app/asr_qwen.py. Result dictionaries
//  carry the same keys and meanings as the Python `res` dicts (Foundation types only).
//

import Foundation
import MLX

private func nsOr(_ v: Any?) -> Any { v ?? NSNull() }

private func cleanList(_ xs: [String]?, limit: Int, minLength: Int = 1) -> [String] {
    Array(uniqued((xs ?? []).map { $0.pyStrip }.filter { $0.count >= minLength }).prefix(limit))
}

private func logAddExp(_ xs: [Double]) -> Double {
    guard let m = xs.max(), m > -.infinity else { return -.infinity }
    return m + log(xs.reduce(0) { $0 + exp($1 - m) })
}

private final class Candidate {
    let kind: String
    let line: String
    let primary: [String]
    let extra: [String]
    var lp = -Double.infinity
    init(kind: String, line: String, primary: [String], extra: [String]) {
        self.kind = kind
        self.line = line
        self.primary = primary
        self.extra = extra
    }
}

extension SteeringEngine {
    // MARK: - Final transcript

    func transcribe(
        wav: Data, expected: [String]?, confusables: [String]?, boostPhrases: [String]?,
        homophonePairs: [[String]]?, margin: Double?, lead: Double, enableBoost: Bool, lang langIn: String?
    ) throws -> [String: Any] {
        let lang = langIn.flatMap { K.langNames[$0] != nil ? $0 : nil }
        let dial = margin.map { max(0.0, $0) } ?? K.defaultMargin
        let scale = K.balancedNats / 6.0  // Qwen nats per dial unit
        var eff = dial * scale
        let t0 = Date()

        let (pcmAll, durationS) = try WAV.decode(wav)
        var res: [String: Any] = [
            "text": "", "free_text": "", "steered": false, "matched_kind": "empty",
            "decoy_blocked": false, "best_decoy": NSNull(), "translation_blocked": false,
            "gap": NSNull(), "gap_nats": NSNull(), "guard_gap_nats": NSNull(), "free_logp": NSNull(),
            "best_expected": NSNull(), "best_expected_gap": NSNull(), "candidates_scored": 0,
            "lang": nsOr(lang), "lang_tag": NSNull(), "lang_logp": NSNull(), "lang_penalty": 0.0,
            "foreign_words": [Any](), "margin": dial, "margin_nats": pyRound(eff, 3), "ms": 0,
            "audio_s": pyRound(durationS, 2), "onset_ms": NSNull(), "words": [Any](),
            "model": modelID, "cost": 0.0,
        ]
        func done() -> [String: Any] {
            res["ms"] = Int((Date().timeIntervalSince(t0) * 1000).rounded(.toNearestOrEven))
            return res
        }
        if pcmAll.count < 1600 { return done() }  // < 0.1 s
        defer { Memory.clearCache() }
        let pcm = Array(pcmAll.prefix(Int(K.maxAudioS * 16000)))
        let maxTokens = min(128, 16 + Int(Double(pcm.count) / 16000 * 10))

        let af = encodeAudio(pcm)
        let base = prefill(af, context: "")
        res["lang_logp"] = base.langLP.mapValues { pyRound($0, 2) }
        if base.noSpeech { return done() }
        let (tag, locked) = primaryTag(base, lang)
        res["lang_tag"] = tag
        let ps = branch(base, tag)
        let freeIds = greedy(ps, maxTokens)
        let freeText = decodeText(freeIds)
        res["text"] = freeText
        res["free_text"] = freeText
        if freeText.isEmpty { return done() }
        res["matched_kind"] = "free"
        res["gap"] = 0.0
        res["gap_nats"] = 0.0
        res["onset_ms"] = nsOr(WAV.onsetMs(pcm))
        res["foreign_words"] = lang.map { foreignWords(freeText, $0) } ?? []

        func langCost(_ text: String) -> Double {
            guard let lang, locked, K.langWordPenalty > 0 else { return 0.0 }
            return K.langWordPenalty * Double(min(K.langPenaltyCapWords, foreignWords(text, lang).count))
        }

        let expectedClean = cleanList(expected, limit: 30)
        let decoyClean = cleanList(confusables, limit: 12)
        let phrases = cleanList(boostPhrases, limit: 60, minLength: 2)
        let wantProposal = enableBoost && !phrases.isEmpty
        if eff <= 0.0 || (expectedClean.isEmpty && !wantProposal) { return done() }
        if !locked {
            // expected English, but the model hears Spanish: only an (almost) identical
            // transcript may be steered, never a translation
            eff = min(eff, K.offLanguageNats)
            res["margin_nats"] = pyRound(eff, 3)
        }

        // ---- stage 1: free ids + the primary form of every line, one batch from the cache
        var cand: [Candidate] = []
        for (kind, lines) in [("expected", expectedClean), ("decoy", decoyClean)] {
            for line in lines {
                let (primary, extra) = LineForms.lineForms(line, homophonePairs)
                if !primary.isEmpty { cand.append(Candidate(kind: kind, line: line, primary: primary, extra: extra)) }
            }
        }
        let forms = cand.flatMap { c in c.primary.map { (c, $0) } }
        let (fScores, raw) = scoreForms(ps, forms.map { $0.1 }, [freeIds])
        var nScored = forms.count + 1
        for ((c, _), s) in zip(forms, fScores) { c.lp = max(c.lp, s) }
        let freePenalty = langCost(freeText)
        let freeLP = raw[0] - freePenalty
        res["free_logp"] = pyRound(freeLP, 3)
        res["lang_penalty"] = pyRound(freePenalty, 2)

        // ---- stage 2: comma / ending / authored variants, only for lines still in the race
        func refine(_ kind: String, _ keep: Int) {
            let pool = cand.filter { $0.kind == kind }.stableSorted { $0.lp > $1.lp }
            guard let top = pool.first?.lp else { return }
            let chosen = pool.prefix(keep).filter { $0.lp >= top - K.refineNats && !$0.extra.isEmpty }
            let forms2 = chosen.flatMap { c in c.extra.prefix(5).map { (c, $0) } }
            if forms2.isEmpty { return }
            let (s2, _) = scoreForms(ps, forms2.map { $0.1 })
            nScored += forms2.count
            for ((c, _), s) in zip(forms2, s2) { c.lp = max(c.lp, s) }
        }
        refine("expected", 4)
        refine("decoy", 2)
        let expectedScored = cand.filter { $0.kind == "expected" }.stableSorted { $0.lp > $1.lp }
        let decoyScored = cand.filter { $0.kind == "decoy" }.stableSorted { $0.lp > $1.lp }
        let bestDecoyLP = decoyScored.first?.lp ?? -.infinity

        var guardPass: (PassState, [Int])? = nil
        /// log P(hyp) - log P(best free transcript) under the OTHER language's tag, and the
        /// allowed shortfall (see asr_qwen.py `guard_gap`).
        func guardGap(_ forms: [String], _ hypIds: [Int]? = nil) -> (Double, Double)? {
            guard let other = guardNeeded(base, lang, tag) else { return nil }
            if guardPass == nil {
                let gps = branch(base, other)
                guardPass = (gps, greedy(gps, maxTokens))
            }
            let (gps, gFree) = guardPass!
            var extraRows = [gFree, freeIds]
            if let hypIds, !hypIds.isEmpty { extraRows.append(hypIds) }
            let (fs, rs) = scoreForms(gps, forms, extraRows)
            let hyp = (fs + rs.dropFirst(2)).max()!
            let top = max(rs[0], rs[1])
            return (hyp - top, guardLimit(lang!, top))
        }

        var matched = false
        if let best = expectedScored.first {
            let bestLP = best.lp
            let runnerUp = expectedScored.count > 1 ? expectedScored[1].lp : -.infinity
            let gap = bestLP - freeLP
            res["best_expected"] = best.line
            res["best_expected_gap"] = pyRound(gap / scale, 3)
            res["gap"] = pyRound(gap / scale, 3)
            res["gap_nats"] = pyRound(gap, 3)
            if bestDecoyLP > bestLP + 0.25 {
                // the audio fits a semantic-contrast decoy better than any expected line
                res["decoy_blocked"] = true
                res["best_decoy"] = decoyScored[0].line
            } else if gap >= -eff && (lead <= 0.0 || (bestLP - runnerUp) >= lead * scale) {
                let same = best.line.pyStrip.lowercased() == freeText.pyStrip.lowercased()
                let g = (same && lang != "en") ? nil : guardGap(best.primary + Array(best.extra.prefix(5)))
                if let g {
                    res["guard_gap_nats"] = pyRound(g.0, 3)
                    res["guard_limit_nats"] = pyRound(-g.1, 3)
                }
                if let g, g.0 < -g.1 {
                    res["translation_blocked"] = true
                    // report a gap that is consistent with "steer iff gap >= -margin"
                    res["gap"] = pyRound(min(gap, g.0 + g.1 - eff - 0.001) / scale, 3)
                } else {
                    matched = true
                    res["text"] = best.line
                    res["steered"] = !same
                    res["matched_kind"] = "expected"
                }
            }
        }

        // ---- open-slot proposal: decode once more with the scene vocabulary as context,
        // then score that transcript under the context-free cache like any other line.
        if !matched && !(res["decoy_blocked"] as? Bool ?? false) && wantProposal && locked {
            let cps = branch(prefill(af, context: phrases.joined(separator: ", ")), tag)
            let propIds = greedy(cps, min(maxTokens, 2 * freeIds.count + 6))
            let propText = propIds.isEmpty ? "" : decodeText(propIds)
            if !propText.isEmpty && propIds != freeIds {
                let (_, rawP) = scoreForms(ps, [], [propIds])
                nScored += 1
                let pLP = rawP[0] - langCost(propText)
                let pGap = pLP - freeLP
                res["boost_proposal"] = propText
                res["boost_gap"] = pyRound(pGap / scale, 3)
                if pGap >= -(eff * 0.75) && pLP >= bestDecoyLP {
                    let g = guardGap([], propIds)
                    if let g, g.0 < -g.1 {
                        res["translation_blocked"] = true
                    } else {
                        res["text"] = propText
                        res["steered"] = propText.pyStrip.lowercased() != freeText.pyStrip.lowercased()
                        res["matched_kind"] = "boosted"
                        res["gap"] = pyRound(pGap / scale, 3)
                        res["gap_nats"] = pyRound(pGap, 3)
                    }
                }
            }
        }
        res["candidates_scored"] = nScored
        return done()
    }

    // MARK: - Live partials

    /// For each candidate, score[u-1] = log P(first u tokens, then the transcript ends);
    /// plus the free transcript's total log-prob (EOS included).
    func prefixRows(_ ps: PassState, _ cands: [[Int]], _ freeIds: [Int]) -> ([[Double]], Double) {
        let eos = ids.eos, stop = ids.stop
        let rows: [(PassState, [Int])] = [(ps, freeIds)] + cands.map { (ps, $0) }
        var queries: [(Int, Int, Int)] = freeIds.enumerated().map { (0, $0.offset, $0.element) } + [(0, freeIds.count, eos)]
        let nFree = queries.count
        for (k, cid) in cands.enumerated() {
            let r = k + 1
            queries += cid.enumerated().map { (r, $0.offset, $0.element) }
            for u in stride(from: 1, through: cid.count, by: 1) { for s in stop { queries.append((r, u, s)) } }
        }
        let lp = score(rows, queries)
        let freeLP = lp[0..<nFree].reduce(0, +)
        var out: [[Double]] = []
        var q = nFree
        for cid in cands {
            let n = cid.count, S = stop.count
            var cum = 0.0
            var row: [Double] = []
            for u in 0..<n {
                cum += lp[q + u]
                let st = Array(lp[(q + n + u * S)..<(q + n + (u + 1) * S)])
                row.append(cum + logAddExp(st))
            }
            out.append(row)
            q += n + n * S
        }
        return (out, freeLP)
    }

    func transcribePartial(wav: Data, lang langIn: String?, expected: [String]?, homophonePairs: [[String]]?, margin: Double?) throws -> [String: Any] {
        let lang = langIn.flatMap { K.langNames[$0] != nil ? $0 : nil }
        let dial = margin.map { max(0.0, $0) } ?? K.defaultMargin
        var eff = dial / 6.0 * K.balancedNats * K.partialMarginFactor
        let t0 = Date()
        func done(_ text: String, _ free: String, _ steered: Bool) -> [String: Any] {
            ["text": text, "free_text": free, "steered": steered,
             "ms": Int((Date().timeIntervalSince(t0) * 1000).rounded(.toNearestOrEven))]
        }
        let (pcmAll, _) = try WAV.decode(wav)
        if pcmAll.count < 3200 { return ["text": "", "free_text": "", "steered": false, "ms": 0] }  // < 0.2 s
        defer { Memory.clearCache() }
        let pcm = Array(pcmAll.prefix(Int(K.maxAudioS * 16000)))

        let base = prefill(encodeAudio(pcm), context: "")
        if base.noSpeech { return done("", "", false) }
        let (tag, locked) = primaryTag(base, lang)
        let ps = branch(base, tag)
        let maxTokens = min(96, 16 + Int(Double(pcm.count) / 16000 * 10))
        let freeIds = greedy(ps, maxTokens)
        let freeText = decodeText(freeIds)
        if freeText.isEmpty { return done("", "", false) }
        if !locked { eff = min(eff, K.offLanguageNats) }

        var cands: [(line: String, ids: [Int], n: Int)] = []
        if eff > 0 {
            let lines = Array(uniqued((expected ?? []).map { $0.pyStrip }.filter { !$0.isEmpty }).prefix(10))
            for line in lines {
                for body in LineForms.bodies(line, homophonePairs) {
                    let bids = tok.encode(body)
                    if !bids.isEmpty { cands.append((line, bids, bids.count)) }
                }
            }
            // the audio so far cannot hold many more tokens than the model heard in it
            let horizon = freeIds.count + 4
            cands = cands.map { ($0.line, Array($0.ids.prefix(horizon)), $0.n) }
        }
        if cands.isEmpty { return done(freeText, freeText, false) }

        let (scores, baseLP) = prefixRows(ps, cands.map { $0.ids }, freeIds)
        var best: (score: Double, line: String, ids: [Int], u: Int, nFull: Int)? = nil
        for (c, row) in zip(cands, scores) {
            var am = 0  // np.argmax: first index of the maximum
            for i in row.indices where row[i] > row[am] { am = i }
            var u = am + 1
            // take the whole line as soon as it explains the audio about as well as its best prefix
            if c.ids.count == c.n && row[row.count - 1] >= row[u - 1] - 1.0 { u = c.n }
            if best == nil || row[u - 1] > best!.score { best = (row[u - 1], c.line, c.ids, u, c.n) }
        }

        var text = freeText, steered = false
        if let b = best, b.score >= baseLP - eff {
            var shown: String
            if b.u >= b.nFull {
                shown = b.line
            } else {
                let part = tok.decode(Array(b.ids.prefix(b.u)))
                let nxt = tok.decode(Array(b.ids.dropFirst(b.u).prefix(1)))
                var nWords = part.pySplit.count
                if let f = nxt.first, !f.isWhitespace, !",.;:?!".contains(f) {
                    nWords -= 1  // the last word is still being spoken
                }
                // a one-word fragment of a longer line is too little evidence to show
                if nWords >= 2 {
                    var s = b.line.pySplit.prefix(nWords).joined(separator: " ")
                    while let l = s.last, " ,;:".contains(l) { s.removeLast() }
                    shown = s
                } else {
                    shown = ""
                }
            }
            if !shown.isEmpty && shown.pyStrip.lowercased() != freeText.pyStrip.lowercased() {
                // translation guard: the same prefix must also be plausible when the model is
                // told the audio is in the other language
                if let other = guardNeeded(base, lang, tag) {
                    let gps = branch(base, other)
                    let gFree = greedy(gps, maxTokens)
                    let (gRows, gBase0) = prefixRows(gps, [Array(b.ids.prefix(b.u)), freeIds], gFree)
                    let gBase = max(gBase0, gRows[1].last!)
                    if gRows[0].last! < gBase - guardLimit(lang!, gBase) { shown = "" }
                }
                if !shown.isEmpty { text = shown; steered = true }
            } else if !shown.isEmpty {
                text = shown
            }
        }
        return done(text, freeText, steered)
    }
}

extension Array {
    /// Python `sorted(key=...)` is stable; Swift's `sorted` is not guaranteed to be.
    func stableSorted(by areInIncreasingOrder: (Element, Element) -> Bool) -> [Element] {
        enumerated().sorted { a, b in
            if areInIncreasingOrder(a.element, b.element) { return true }
            if areInIncreasingOrder(b.element, a.element) { return false }
            return a.offset < b.offset
        }.map { $0.element }
    }
}
