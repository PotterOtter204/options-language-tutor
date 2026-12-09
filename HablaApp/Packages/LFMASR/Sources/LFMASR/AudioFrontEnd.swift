// Audio helpers ported from app/asr_lfm.py (`_decode_wav_b64`, `_speech_activity`) and
// mlx_vlm/models/lfm3_audio/audio.py (`log_mel`, `extract_features`). All on the CPU in
// float64, as numpy does in the reference.

import Accelerate
import Foundation

enum AudioError: Error, CustomStringConvertible {
    case badWav(String)
    var description: String {
        switch self {
        case .badWav(let s): return "Invalid WAV: \(s)"
        }
    }
}

enum AudioFrontEnd {
    static let sampleRate = 16000
    static let nFFT = 400
    static let hop = 160
    static let numMelBins = 128
    static let logFloor = -12.0

    // MARK: WAV

    /// 16 kHz mono float32 samples (and duration in seconds) from WAV bytes. Port of
    /// `_decode_wav_b64` without the base64 step: 16- or 32-bit integer PCM, channels
    /// averaged, linear resampling to `targetSR` when the file rate differs.
    static func decodeWav(_ data: Data, targetSR: Int = 16000) throws -> ([Float], Double) {
        let bytes = [UInt8](data)
        func u32(_ o: Int) -> UInt32 {
            UInt32(bytes[o]) | UInt32(bytes[o + 1]) << 8 | UInt32(bytes[o + 2]) << 16 | UInt32(bytes[o + 3]) << 24
        }
        func u16(_ o: Int) -> UInt16 { UInt16(bytes[o]) | UInt16(bytes[o + 1]) << 8 }
        guard bytes.count >= 12, bytes[0..<4] == [0x52, 0x49, 0x46, 0x46], bytes[8..<12] == [0x57, 0x41, 0x56, 0x45]
        else { throw AudioError.badWav("not a RIFF/WAVE file") }
        var pos = 12
        var sr = 0, nch = 0, width = 0
        var dataRange: Range<Int>? = nil
        while pos + 8 <= bytes.count {
            let id = String(bytes: bytes[pos..<pos + 4], encoding: .ascii) ?? ""
            let size = Int(u32(pos + 4))
            let body = pos + 8
            if id == "fmt " {
                guard body + 16 <= bytes.count else { throw AudioError.badWav("short fmt chunk") }
                let format = u16(body)
                nch = Int(u16(body + 2))
                sr = Int(u32(body + 4))
                width = Int(u16(body + 14)) / 8
                if format != 1 && format != 0xFFFE { throw AudioError.badWav("unsupported format \(format)") }
            } else if id == "data" {
                let end = min(bytes.count, body + size)
                dataRange = body..<end
                break
            }
            pos = body + size + (size & 1)
        }
        guard let range = dataRange, sr > 0, nch > 0 else { throw AudioError.badWav("missing fmt/data chunk") }
        let frameBytes = width * nch
        let nFrames = frameBytes > 0 ? range.count / frameBytes : 0
        var pcm = [Float](repeating: 0, count: nFrames * nch)
        switch width {
        case 2:
            for i in 0..<(nFrames * nch) {
                let o = range.lowerBound + 2 * i
                pcm[i] = Float(Int16(bitPattern: u16(o))) / 32768.0
            }
        case 4:
            for i in 0..<(nFrames * nch) {
                let o = range.lowerBound + 4 * i
                pcm[i] = Float(Int32(bitPattern: u32(o))) / 2147483648.0
            }
        default:
            throw AudioError.badWav("Unsupported WAV sample width: \(width) bytes")
        }
        if nch > 1 {
            var mono = [Float](repeating: 0, count: nFrames)
            for f in 0..<nFrames {
                var s: Float = 0
                for c in 0..<nch { s += pcm[f * nch + c] }
                mono[f] = s / Float(nch)
            }
            pcm = mono
        }
        if sr != targetSR && !pcm.isEmpty {
            let nOut = max(1, Int((Double(pcm.count) * Double(targetSR) / Double(sr)).rounded(.toNearestOrEven)))
            var out = [Float](repeating: 0, count: nOut)
            let n = pcm.count
            for i in 0..<nOut {
                // np.interp(linspace(0,1,nOut,endpoint=False), linspace(0,1,n,endpoint=False), pcm)
                let x = Double(i) / Double(nOut)
                let p = x * Double(n)
                let j = Int(p.rounded(.down))
                if j >= n - 1 {
                    out[i] = pcm[n - 1]
                } else {
                    let t = p - Double(j)
                    out[i] = Float(Double(pcm[j]) * (1 - t) + Double(pcm[j + 1]) * t)
                }
            }
            pcm = out
        }
        return (pcm, Double(pcm.count) / Double(targetSR))
    }

    // MARK: Log-mel features

    static func numFrames(_ numSamples: Int) -> Int {
        // 1 + max(0, ceil((N - 400) / 160))
        let d = numSamples - nFFT
        let c = d >= 0 ? (d + hop - 1) / hop : -((-d) / hop)
        return 1 + max(0, c)
    }

    /// Slaney mel filterbank, built in float64 then rounded to float32 (as
    /// `mel_filters(..., precise=True)` returns), shape [128][201].
    static let melFilters: [[Double]] = {
        let nFreqs = nFFT / 2 + 1
        let nMels = numMelBins
        func hzToMel(_ f: Double) -> Double {
            let fSp = 200.0 / 3
            var mels = f / fSp
            let minLogHz = 1000.0, minLogMel = minLogHz / fSp, logstep = log(6.4) / 27.0
            if f >= minLogHz { mels = minLogMel + log(f / minLogHz) / logstep }
            return mels
        }
        func melToHz(_ m: Double) -> Double {
            let fSp = 200.0 / 3
            let minLogHz = 1000.0, minLogMel = minLogHz / fSp, logstep = log(6.4) / 27.0
            return m >= minLogMel ? minLogHz * exp(logstep * (m - minLogMel)) : fSp * m
        }
        func linspace(_ a: Double, _ b: Double, _ n: Int) -> [Double] {
            // mx.linspace: start + i * (stop - start) / (n - 1)
            let step = (b - a) / Double(n - 1)
            return (0..<n).map { a + Double($0) * step }
        }
        let allFreqs = linspace(0, Double(sampleRate / 2), nFreqs)
        let mMin = hzToMel(0), mMax = hzToMel(Double(sampleRate) / 2)
        let fPts = linspace(mMin, mMax, nMels + 2).map(melToHz)
        var fb = [[Double]](repeating: [Double](repeating: 0, count: nFreqs), count: nMels)
        for m in 0..<nMels {
            let dLo = fPts[m + 1] - fPts[m], dHi = fPts[m + 2] - fPts[m + 1]
            let enorm = 2.0 / (fPts[m + 2] - fPts[m])
            for k in 0..<nFreqs {
                let down = -(fPts[m] - allFreqs[k]) / dLo
                let up = (fPts[m + 2] - allFreqs[k]) / dHi
                let v = max(0, min(down, up)) * enorm
                fb[m][k] = Double(Float(v))
            }
        }
        return fb
    }()

    private static let melFiltersFlat: [Double] = melFilters.flatMap { $0 }

    /// Real DFT basis for 400-point frames: cos and -sin, stored [400][201] (sample-major).
    private static let dftBasis: (re: [Double], im: [Double]) = {
        let nFreqs = nFFT / 2 + 1
        var re = [Double](repeating: 0, count: nFreqs * nFFT)
        var im = [Double](repeating: 0, count: nFreqs * nFFT)
        for k in 0..<nFreqs {
            for n in 0..<nFFT {
                let a = 2.0 * Double.pi * Double((k * n) % nFFT) / Double(nFFT)
                re[n * nFreqs + k] = cos(a)
                im[n * nFreqs + k] = -sin(a)
            }
        }
        return (re, im)
    }()

    /// One mono 16 kHz clip -> float32 features [128 * T] (row-major, mel-major) and T.
    static func logMel(_ audio: [Float]) -> ([Float], Int) {
        let T = numFrames(audio.count)
        let padded = nFFT + (T - 1) * hop
        var x = [Double](repeating: 0, count: max(padded, audio.count))
        for i in 0..<audio.count { x[i] = Double(audio[i]) }
        let window = (0..<nFFT).map { 0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(nFFT)) }
        // frames [T][400] windowed
        var frames = [Double](repeating: 0, count: T * nFFT)
        for t in 0..<T {
            let base = t * hop
            for n in 0..<nFFT { frames[t * nFFT + n] = x[base + n] * window[n] }
        }
        let nFreqs = nFFT / 2 + 1
        // re/im [T][201] = frames [T][400] x basis [400][201]
        var re = [Double](repeating: 0, count: T * nFreqs)
        var im = [Double](repeating: 0, count: T * nFreqs)
        vDSP_mmulD(frames, 1, dftBasis.re, 1, &re, 1, vDSP_Length(T), vDSP_Length(nFreqs), vDSP_Length(nFFT))
        vDSP_mmulD(frames, 1, dftBasis.im, 1, &im, 1, vDSP_Length(T), vDSP_Length(nFreqs), vDSP_Length(nFFT))
        // power^T [201][T]
        var powerT = [Double](repeating: 0, count: T * nFreqs)
        for t in 0..<T {
            for k in 0..<nFreqs {
                let i = t * nFreqs + k
                powerT[k * T + t] = re[i] * re[i] + im[i] * im[i]
            }
        }
        // mel [128][T] = filters [128][201] x power^T [201][T]
        var mel = [Double](repeating: 0, count: numMelBins * T)
        vDSP_mmulD(melFiltersFlat, 1, powerT, 1, &mel, 1, vDSP_Length(numMelBins), vDSP_Length(T), vDSP_Length(nFreqs))
        var feats = [Float](repeating: 0, count: numMelBins * T)
        for i in 0..<(numMelBins * T) {
            let v = mel[i] > 0 ? max(log10(mel[i]), logFloor) : logFloor
            feats[i] = Float((v + 4) / 4)
        }
        return (feats, T)
    }

    // MARK: No-speech gate

    private static func percentile(_ sorted: [Double], _ q: Double) -> Double {
        let n = sorted.count
        if n == 1 { return sorted[0] }
        let idx = q / 100 * Double(n - 1)
        let lo = Int(idx.rounded(.down)), hi = min(lo + 1, n - 1)
        let t = idx - Double(lo)
        return sorted[lo] + (sorted[hi] - sorted[lo]) * t
    }

    /// (hasSpeech, onsetMs): port of `_speech_activity` (frame energies + voicing).
    static func speechActivity(_ pcm: [Float], sr: Int = 16000, needsVoicing: Bool = true) -> (Bool, Int?) {
        let win = Int(0.025 * Double(sr)), hop = Int(0.010 * Double(sr))
        if pcm.count < 4 * win { return (false, nil) }
        let n = 1 + (pcm.count - win) / hop
        var db = [Double](repeating: 0, count: n)
        for f in 0..<n {
            let base = f * hop
            var mean = 0.0
            for i in 0..<win { mean += Double(pcm[base + i]) }
            mean /= Double(win)
            var e = 0.0
            for i in 0..<win {
                let v = Double(Float(Double(pcm[base + i]) - mean))
                e += v * v
            }
            e = Double(Float(e / Double(win)))
            db[f] = Double(Float(10.0 * log10(e + 1e-10)))
        }
        let sortedDb = db.sorted()
        let peak = percentile(sortedDb, 97)
        let floor = max(percentile(sortedDb, 10), -75.0)
        if peak < -55.0 || peak - floor < 9.0 { return (false, nil) }
        let thr = floor + max(6.0, 0.35 * (peak - floor))
        let loud = db.map { $0 > thr }
        if loud.filter({ $0 }).count < 12 { return (false, nil) }

        if needsVoicing {
            let vwin = Int(0.040 * Double(sr))
            var starts = loud.enumerated().compactMap { $0.element ? $0.offset * hop : nil }
            starts = starts.filter { $0 + vwin <= pcm.count }
            if starts.count > 400 {
                let stepN = Int((Double(starts.count) / 400).rounded(.up))
                starts = stride(from: 0, to: starts.count, by: stepN).map { starts[$0] }
            }
            if starts.isEmpty { return (false, nil) }
            let hann = (0..<vwin).map { 0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(vwin - 1)) }
            let lo = sr / 400, hi = min(sr / 60, vwin / 2 - 1)
            var voiced = 0
            var seg = [Double](repeating: 0, count: vwin)
            for s in starts {
                var mean = 0.0
                for i in 0..<vwin { mean += Double(pcm[s + i]) }
                mean /= Double(vwin)
                for i in 0..<vwin { seg[i] = (Double(pcm[s + i]) - mean) * hann[i] }
                // linear autocorrelation == irfft(|rfft(seg, 2*vwin)|^2)
                var ac0 = 0.0
                for i in 0..<vwin { ac0 += seg[i] * seg[i] }
                var best = -Double.infinity
                seg.withUnsafeBufferPointer { p in
                    for lag in lo..<hi {
                        var acc = 0.0
                        vDSP_dotprD(p.baseAddress!, 1, p.baseAddress! + lag, 1, &acc, vDSP_Length(vwin - lag))
                        if acc > best { best = acc }
                    }
                }
                let strength = best / max(ac0, 1e-12)
                if strength > 0.45 { voiced += 1 }
            }
            if voiced < 5 { return (false, nil) }
        }

        var run = 0
        for (i, flag) in loud.enumerated() {
            run = flag ? run + 1 : 0
            if run >= 3 {
                let ms = Double((i - 2) * hop * 1000) / Double(sr)
                return (true, Int(ms.rounded(.toNearestOrEven)))
            }
        }
        return (false, nil)
    }
}
