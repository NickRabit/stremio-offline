// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OfflineCore",
    platforms: [.macOS(.v14), .tvOS(.v17)],
    products: [.library(name: "OfflineCore", targets: ["OfflineCore"])],
    targets: [
        .target(name: "OfflineCore", resources: [.process("Resources")]),
        .testTarget(name: "OfflineCoreTests", dependencies: ["OfflineCore"]),
    ]
)
