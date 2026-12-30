// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OfflineCore",
    platforms: [.macOS(.v14), .tvOS(.v17), .iOS(.v17)],
    products: [.library(name: "OfflineCore", targets: ["OfflineCore", "OfflineEngine"])],
    targets: [
        .target(name: "OfflineCore", resources: [.process("Resources")]),
        .target(name: "OfflineEngine", dependencies: ["OfflineCore"]),
        .testTarget(name: "OfflineCoreTests", dependencies: ["OfflineCore"]),
        .testTarget(name: "OfflineEngineTests", dependencies: ["OfflineCore", "OfflineEngine"]),
        .testTarget(name: "LiveTests", dependencies: ["OfflineCore", "OfflineEngine"]),
    ]
)
