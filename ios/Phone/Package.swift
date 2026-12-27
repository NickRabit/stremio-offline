// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "OfflinePhone",
    platforms: [.macOS(.v14), .iOS(.v17)],
    products: [.library(name: "OfflinePhone", targets: ["OfflinePhone"])],
    dependencies: [.package(path: "../../apple-core")],
    targets: [
        .target(
            name: "OfflinePhone",
            dependencies: [.product(name: "OfflineCore", package: "apple-core")],
            resources: [.process("Resources")]
        ),
        .testTarget(
            name: "OfflinePhoneTests",
            dependencies: ["OfflinePhone", .product(name: "OfflineCore", package: "apple-core")]
        ),
    ]
)
