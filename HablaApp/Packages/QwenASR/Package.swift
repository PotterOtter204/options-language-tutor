// swift-tools-version:5.10
//
// QwenASR: on-device Qwen3-ASR 0.6B (MLX Swift) with likelihood prompt steering.
// A port of app/asr_qwen.py. Model code vendored from mlx-audio-swift (MIT), see NOTICE.
//
// mlx-swift and swift-transformers are pinned to the exact versions that mlx-audio-swift
// c7755e2504181a771941bb6f9f26ea79b3cdfce3 resolves (Package.resolved there), so this package
// links into one app next to packages built against that mlx-audio-swift revision.

import PackageDescription

let package = Package(
    name: "QwenASR",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "QwenASR", targets: ["QwenASR"]),
        .executable(name: "qwen-asr-check", targets: ["qwen-asr-check"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ml-explore/mlx-swift.git", exact: "0.33.0"),
        .package(url: "https://github.com/huggingface/swift-transformers.git", exact: "1.4.0"),
    ],
    targets: [
        .target(
            name: "QwenASR",
            dependencies: [
                .product(name: "MLX", package: "mlx-swift"),
                .product(name: "MLXNN", package: "mlx-swift"),
                .product(name: "MLXFast", package: "mlx-swift"),
                .product(name: "MLXFFT", package: "mlx-swift"),
                .product(name: "Tokenizers", package: "swift-transformers"),
            ],
            path: "Sources/QwenASR"
        ),
        .executableTarget(
            name: "qwen-asr-check",
            dependencies: ["QwenASR"],
            path: "Sources/qwen-asr-check"
        ),
    ]
)
