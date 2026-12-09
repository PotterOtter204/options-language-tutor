//
//  WAV.swift
//  QwenASR
//
//  Port of `_decode_wav_b64` (minus base64) and `_onset_ms` of app/asr_qwen.py.
//

import Foundation

enum WAV {
    /// RIFF/WAVE PCM (16- or 32-bit integer, any channel count / rate) -> float32 mono at
    /// `targetSR` (linear interpolation, as np.interp on endpoint-free linspaces).
    static func decode(_ raw: Data, targetSR: Int = 16000) throws -> (pcm: [Float], duration: Double) {
        let bytes = [UInt8](raw)
        func u16(_ o: Int) -> Int { Int(bytes[o]) | Int(bytes[o + 1]) << 8 }
        func u32(_ o: Int) -> Int { u16(o) | u16(o + 2) << 16 }
        guard bytes.count >= 12, String(bytes: bytes[0..<4], encoding: .ascii) == "RIFF",
              String(bytes: bytes[8..<12], encoding: .ascii) == "WAVE" else {
            throw QwenASRError.badAudio("not a RIFF/WAVE file")
        }
        var pos = 12
        var fmt: (format: Int, nch: Int, sr: Int, width: Int)? = nil
        var dataRange: Range<Int>? = nil
        while pos + 8 <= bytes.count {
            let id = String(bytes: bytes[pos..<(pos + 4)], encoding: .ascii) ?? ""
            let size = u32(pos + 4)
            let body = pos + 8
            if id == "fmt " && body + 16 <= bytes.count {
                var format = u16(body)
                if format == 0xFFFE && size >= 26 && body + 26 <= bytes.count { format = u16(body + 24) }  // extensible
                fmt = (format, u16(body + 2), u32(body + 4), u16(body + 14) / 8)
            } else if id == "data" {
                dataRange = body..<min(bytes.count, body + size)
                if fmt != nil { break }
            }
            pos = body + size + (size & 1)
        }
        guard let f = fmt else { throw QwenASRError.badAudio("missing fmt chunk") }
        guard let dr = dataRange else { throw QwenASRError.badAudio("missing data chunk") }
        guard f.format == 1 else { throw QwenASRError.badAudio("unsupported WAV format \(f.format)") }
        guard f.width == 2 || f.width == 4 else { throw QwenASRError.badAudio("Unsupported WAV sample width: \(f.width) bytes") }
        let nch = max(1, f.nch)
        let frameBytes = nch * f.width
        let nFrames = dr.count / frameBytes

        var pcm = [Float](repeating: 0, count: nFrames)
        bytes.withUnsafeBufferPointer { buf in
            let base = buf.baseAddress! + dr.lowerBound
            for i in 0..<nFrames {
                var acc: Float = 0
                for c in 0..<nch {
                    let p = base + i * frameBytes + c * f.width
                    if f.width == 2 {
                        let v = Int16(bitPattern: UInt16(p[0]) | UInt16(p[1]) << 8)
                        acc += Float(v) / 32768.0
                    } else {
                        let u = UInt32(p[0]) | UInt32(p[1]) << 8 | UInt32(p[2]) << 16 | UInt32(p[3]) << 24
                        acc += Float(Int32(bitPattern: u)) / 2147483648.0
                    }
                }
                pcm[i] = nch > 1 ? acc / Float(nch) : acc
            }
        }

        if f.sr != targetSR && !pcm.isEmpty {
            let n = pcm.count
            let nOut = max(1, Int((Double(n) * Double(targetSR) / Double(f.sr)).rounded(.toNearestOrEven)))
            var out = [Float](repeating: 0, count: nOut)
            for j in 0..<nOut {
                let x = Double(j) / Double(nOut)  // x_new
                let p = x * Double(n)  // position on the x_old grid (i / n)
                let i = Int(p.rounded(.down))
                if i >= n - 1 {
                    out[j] = pcm[n - 1]
                } else {
                    let x0 = Double(i) / Double(n), x1 = Double(i + 1) / Double(n)
                    let t = (x - x0) / (x1 - x0)
                    out[j] = Float(Double(pcm[i]) + (Double(pcm[i + 1]) - Double(pcm[i])) * t)
                }
            }
            pcm = out
        }
        return (pcm, Double(pcm.count) / Double(targetSR))
    }

    /// First speech, from frame energy (Qwen3-ASR gives no word timestamps).
    static func onsetMs(_ pcm: [Float], sr: Int = 16000) -> Int? {
        let hop = sr / 100
        let n = pcm.count / hop
        if n < 3 { return nil }
        var rms = [Double](repeating: 0, count: n)
        for f in 0..<n {
            var s: Float = 0
            for k in 0..<hop { let v = pcm[f * hop + k]; s += v * v }
            rms[f] = Double((s / Float(hop) + 1e-12).squareRoot())
        }
        let peak = rms.max()!
        if peak < 1e-3 { return nil }
        let sorted = rms.sorted()
        let q = 0.1 * Double(n - 1)
        let lo = Int(q.rounded(.down)), hi = min(n - 1, lo + 1)
        let floor = sorted[lo] + (sorted[hi] - sorted[lo]) * (q - Double(lo))
        let thr = max(floor * 3.0, peak * 0.1)
        let hot = rms.map { $0 > thr }
        for i in 0..<(n - 2) where hot[i] && hot[i + 1] && hot[i + 2] {
            return i * 10
        }
        return nil
    }
}
