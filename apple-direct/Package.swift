// swift-tools-version: 5.9
import PackageDescription

/// The engine that opens MKV on the device. It is apart from apple-core, whose tests need none of it.
let package = Package(
    name: "OfflineDirect",
    platforms: [.macOS("14.4"), .tvOS("17.4"), .iOS("17.4")],
    products: [.library(name: "OfflineDirect", targets: ["OfflineDirect"])],
    dependencies: [
        .package(path: "../apple-core"),
        .package(url: "https://github.com/superuser404notfound/AetherEngine", exact: "7.87.0"),
    ],
    targets: [.target(name: "OfflineDirect", dependencies: [
        .product(name: "OfflineCore", package: "apple-core"),
        .product(name: "AetherEngine", package: "AetherEngine"),
    ], resources: [.copy("Resources/licences.txt")])]
)
