//
//  KVCache.swift
//  QwenASR
//
//  Port of mlx_audio.lm.models.cache.KVCache (Python mlx-audio 0.6.8): a step-allocated
//  key/value buffer whose `state` can be read out and used to seed new caches, which is how
//  the steering engine forks one prompt+audio prefill into many hypotheses.
//

import Foundation
import MLX

public final class QwenKVCache {
    public private(set) var keys: MLXArray?
    public private(set) var values: MLXArray?
    public private(set) var offset = 0
    let step = 256

    public init() {}

    /// A cache that starts from (keys, values) [B, kvHeads, T, headDim] (Python `c.state = (k, v)`).
    public init(keys: MLXArray, values: MLXArray) {
        self.keys = keys
        self.values = values
        self.offset = keys.dim(2)
    }

    public func update(keys newK: MLXArray, values newV: MLXArray) -> (MLXArray, MLXArray) {
        let prev = offset
        if keys == nil || prev + newK.dim(2) > keys!.dim(2) {
            let B = newK.dim(0), H = newK.dim(1)
            let nSteps = (step + newK.dim(2) - 1) / step
            let zk = MLXArray.zeros([B, H, nSteps * step, newK.dim(3)], dtype: newK.dtype)
            let zv = MLXArray.zeros([B, H, nSteps * step, newV.dim(3)], dtype: newV.dtype)
            if var k = keys, var v = values {
                if prev % step != 0 {
                    k = k[.ellipsis, ..<prev, 0...]
                    v = v[.ellipsis, ..<prev, 0...]
                }
                keys = concatenated([k, zk], axis: 2)
                values = concatenated([v, zv], axis: 2)
            } else {
                keys = zk
                values = zv
            }
        }
        offset += newK.dim(2)
        keys![.ellipsis, prev ..< offset, 0...] = newK
        values![.ellipsis, prev ..< offset, 0...] = newV
        return (keys![.ellipsis, ..<offset, 0...], values![.ellipsis, ..<offset, 0...])
    }

    /// (keys, values) up to `offset` (Python `_state_of`).
    public var state: (MLXArray, MLXArray) {
        (keys![.ellipsis, ..<offset, 0...], values![.ellipsis, ..<offset, 0...])
    }
}
