//
//  MLXWorker.swift
//  QwenASR
//
//  One dedicated thread that runs every MLX operation of the engine (load, inference,
//  unload) in submission order, with its own default GPU stream. Equivalent of the Python
//  engine's ThreadPoolExecutor(max_workers=1): concurrent calls queue up, never overlap, and
//  all arrays are created and evaluated on the same thread/stream.
//

import Foundation
import MLX

final class MLXWorker: @unchecked Sendable {
    /// Process-wide: every QwenSteeredASR instance shares the one MLX thread.
    static let shared = MLXWorker(name: "qwen-asr-mlx")

    private let cond = NSCondition()
    private var jobs: [() -> Void] = []
    private var thread: Thread?

    init(name: String) {
        let t = Thread { self.run() }  // the worker lives for the process
        t.name = name
        t.qualityOfService = .userInitiated
        t.stackSize = 16 << 20
        thread = t
        t.start()
    }

    private func run() {
        Stream.withNewDefaultStream(device: .gpu) {
            while true {
                cond.lock()
                while jobs.isEmpty { cond.wait() }
                let job = jobs.removeFirst()
                cond.unlock()
                autoreleasepool { job() }
            }
        }
    }

    private func enqueue(_ job: @escaping () -> Void) {
        cond.lock()
        jobs.append(job)
        cond.signal()
        cond.unlock()
    }

    /// Run `body` on the worker thread and await its result.
    func submit<T>(_ body: @escaping () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<UncheckedBox<T>, Error>) in
            enqueue {
                do { cont.resume(returning: UncheckedBox(try body())) } catch { cont.resume(throwing: error) }
            }
        }.value
    }
}

struct UncheckedBox<T>: @unchecked Sendable {
    let value: T
    init(_ value: T) { self.value = value }
}
