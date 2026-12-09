// swift-tools-version:5.10
// LFMASR: LiquidAI LFM3-Omni 2B (MLX 8-bit) as a likelihood-steered ASR, ported from
// app/asr_lfm.py (mlx-vlm 0.8.0 model code). Pins match mlx-audio-swift @ c7755e25
// (mlx-swift 0.33.0, swift-transformers 1.4.0) so it links next to Packages/QwenASR.
import PackageDescription

let package = Package(
    name: "LFMASR",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [
        .library(name: "LFMASR", targets: ["LFMASR"]),
        .executable(name: "lfm-asr-check", targets: ["lfm-asr-check"]),
    ],
    dependencies: [
        .package(url: "https://github.com/ml-explore/mlx-swift.git", exact: "0.33.0"),
        .package(url: "https://github.com/huggingface/swift-transformers.git", exact: "1.4.0"),
    ],
    targets: [
        .target(
            name: "LFMASR",
            dependencies: [
                .product(name: "MLX", package: "mlx-swift"),
                .product(name: "MLXNN", package: "mlx-swift"),
                .product(name: "MLXFast", package: "mlx-swift"),
                .product(name: "Tokenizers", package: "swift-transformers"),
            ]
        ),
        .executableTarget(
            name: "lfm-asr-check",
            dependencies: ["LFMASR"]
        ),
    ]
)
