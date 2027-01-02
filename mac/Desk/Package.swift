// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OfflineMac",
    platforms: [.macOS("14.4")],
    products: [.library(name: "OfflineMac", targets: ["OfflineMac"])],
    targets: [
        .target(name: "OfflineMac"),
        .testTarget(name: "OfflineMacTests", dependencies: ["OfflineMac"]),
    ]
)
