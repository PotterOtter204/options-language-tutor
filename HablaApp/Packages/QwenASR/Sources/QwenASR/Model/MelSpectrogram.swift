//
//  MelSpectrogram.swift
//  QwenASR
//
//  Adapted from mlx-audio-swift (MLXAudioCore/DSP.swift, created by Prince Canuma on
//  04/01/2026), MIT License, Copyright (c) 2025 Prince Canuma. See NOTICE.
//  Specialised to the WhisperFeatureExtractor front-end of Qwen3-ASR (periodic Hann window,
//  reflect-padded centred STFT, Slaney mel filters computed in double precision exactly like
//  transformers' `mel_filter_bank`, last frame dropped, log10 / max-8 / (x+4)/4).
//

import Foundation
import MLX
import MLXFFT

enum WhisperFeatures {
    static let nFft = 400
    static let hop = 160
    static let sampleRate = 16000

    private static let filterCache = NSCache<NSNumber, MLXArrayBox>()

    final class MLXArrayBox { let a: MLXArray; init(_ a: MLXArray) { self.a = a } }

    /// Periodic Hann window (torch.hann_window default).
    static func hann(_ n: Int) -> MLXArray {
        var w = [Float](repeating: 0, count: n)
        for i in 0..<n { w[i] = Float(0.5 - 0.5 * cos(2.0 * Double.pi * Double(i) / Double(n))) }
        return MLXArray(w)
    }

    /// Slaney mel filter bank [nFreqs, nMels], as transformers.audio_utils.mel_filter_bank
    /// (min 0 Hz, max sr/2, norm "slaney", mel_scale "slaney"), computed in Double.
    static func melFilters(nMels: Int) -> MLXArray {
        let nFreqs = nFft / 2 + 1
        let minLogHz = 1000.0, minLogMel = 15.0, logstep = 27.0 / log(6.4)
        func hzToMel(_ f: Double) -> Double { f >= minLogHz ? minLogMel + log(f / minLogHz) * logstep : 3.0 * f / 200.0 }
        func melToHz(_ m: Double) -> Double { m >= minLogMel ? minLogHz * exp((m - minLogMel) / logstep) : 200.0 * m / 3.0 }
        let melMin = hzToMel(0), melMax = hzToMel(Double(sampleRate) / 2)
        let filterFreqs: [Double] = (0..<(nMels + 2)).map { i in
            melToHz(melMin + (melMax - melMin) * Double(i) / Double(nMels + 1))
        }
        let fftFreqs: [Double] = (0..<nFreqs).map { Double(sampleRate / 2) * Double($0) / Double(nFreqs - 1) }
        var out = [Float](repeating: 0, count: nFreqs * nMels)
        for i in 0..<nFreqs {
            for j in 0..<nMels {
                let down = -(filterFreqs[j] - fftFreqs[i]) / (filterFreqs[j + 1] - filterFreqs[j])
                let up = (filterFreqs[j + 2] - fftFreqs[i]) / (filterFreqs[j + 2] - filterFreqs[j + 1])
                let enorm = 2.0 / (filterFreqs[j + 2] - filterFreqs[j])
                out[i * nMels + j] = Float(max(0.0, min(down, up)) * enorm)
            }
        }
        return MLXArray(out).reshaped([nFreqs, nMels])
    }

    static func filters(nMels: Int) -> MLXArray {
        if let hit = filterCache.object(forKey: NSNumber(value: nMels)) { return hit.a }
        let f = melFilters(nMels: nMels)
        filterCache.setObject(MLXArrayBox(f), forKey: NSNumber(value: nMels))
        return f
    }

    /// Log-mel features [nMels, frames] (frames = samples / 160) of 16 kHz mono float audio.
    static func logMel(_ pcm: [Float], nMels: Int) -> MLXArray {
        let n = pcm.count
        let pad = nFft / 2
        // reflect padding (torch.stft center=True, pad_mode="reflect")
        var padded = [Float](repeating: 0, count: n + 2 * pad)
        for i in 0..<pad { padded[i] = pcm[min(n - 1, pad - i)] }
        for i in 0..<n { padded[pad + i] = pcm[i] }
        for i in 0..<pad { padded[pad + n + i] = pcm[max(0, n - 2 - i)] }
        let x = MLXArray(padded)
        let numFrames = 1 + (padded.count - nFft) / hop
        let frames = asStrided(x, [numFrames, nFft], strides: [hop, 1], offset: 0)
        let spec = MLXFFT.rfft(frames * hann(nFft), axis: 1)  // [frames, 201]
        let kept = numFrames > 1 ? spec[0..<(numFrames - 1)] : spec
        let power = MLX.abs(kept).square()
        var mel = MLX.matmul(power, filters(nMels: nMels))  // [frames, nMels]
        mel = MLX.log10(MLX.maximum(mel, MLXArray(Float(1e-10))))
        mel = MLX.maximum(mel, mel.max() - MLXArray(Float(8.0)))
        mel = (mel + MLXArray(Float(4.0))) / MLXArray(Float(4.0))
        return mel.transposed(1, 0)
    }
}
