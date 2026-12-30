// swift-tools-version: 6.1
import PackageDescription

// An experiment on its own. Nothing of the shipping apps depends on it.
let package = Package(
    name: "MkvTrial",
    platforms: [.macOS("14.4"), .tvOS("17.4")],
    products: [.library(name: "MkvTrial", targets: ["MkvTrial", "AetherCandidate"])],
    dependencies: [
        .package(path: "../../apple-core"),
        .package(url: "https://github.com/superuser404notfound/AetherEngine", exact: "7.87.0"),
    ],
    targets: [
        // The routing knows no decoder.
        .target(name: "MkvTrial", dependencies: [.product(name: "OfflineCore", package: "apple-core")]),
        .target(name: "AetherCandidate", dependencies: ["MkvTrial", .product(name: "AetherEngine", package: "AetherEngine")]),
        .executableTarget(name: "bench", dependencies: ["MkvTrial", "AetherCandidate", .product(name: "OfflineCore", package: "apple-core")]),
        .testTarget(name: "MkvTrialTests", dependencies: ["MkvTrial"]),
    ],
    swiftLanguageModes: [.v5]
)
