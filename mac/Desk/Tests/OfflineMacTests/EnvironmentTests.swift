import Foundation
import XCTest
@testable import OfflineMac

@MainActor
final class EnvironmentTests: XCTestCase {
    func testEnvironmentKeepsInheritedValuesButRemovesNodeLoaders() {
        let settings = LocalSettings(
            allowPrivateAddons: true,
            publish: false,
            publishPort: 8091,
            downloadDir: "/Users/someone/Movies",
            useSystemFfmpeg: true
        )
        let tools = MediaTools(ffmpeg: "/app/ffmpeg", ffprobe: "/app/ffprobe")
        let environment = LocalServer.localBackendEnv(
            parentEnvironment: [
                "PATH": "/opt/homebrew/bin/:/usr/bin",
                "NODE_OPTIONS": "--require bad",
                "NODE_PATH": "/bad",
                "ELECTRON_RUN_AS_NODE": "1",
                "ALLOW_PRIVATE_ADDONS": "1",
                "FFMPEG_PATH": "/user/ffmpeg",
            ],
            userData: URL(fileURLWithPath: "/data"),
            port: 8090,
            settings: settings,
            tools: tools,
            directoryExists: { _ in true }
        )
        XCTAssertEqual(environment["HOST"], "127.0.0.1")
        XCTAssertEqual(environment["HOST_CHECK"], "loopback")
        XCTAssertEqual(environment["PORT"], "8090")
        XCTAssertEqual(environment["DATA_DIR"], "/data/instance")
        XCTAssertEqual(environment["DOWNLOAD_DIR"], "/Users/someone/Movies")
        XCTAssertEqual(environment["MEDIA_SERVER_KEY_FILE"], "/data/media-server.key")
        XCTAssertEqual(environment["ALLOW_PRIVATE_ADDONS"], "1")
        XCTAssertEqual(environment["PATH"], "/opt/homebrew/bin/:/usr/bin:/usr/local/bin")
        XCTAssertEqual(environment["FFMPEG_PATH"], "/user/ffmpeg")
        XCTAssertEqual(environment["FFPROBE_PATH"], "/app/ffprobe")
        XCTAssertNil(environment["NODE_OPTIONS"])
        XCTAssertNil(environment["NODE_PATH"])
        XCTAssertNil(environment["ELECTRON_RUN_AS_NODE"])
        XCTAssertNil(environment["HOST_NAMES"])
    }

    func testPublishedEnvironmentAndNames() {
        let names = LocalServer.localHostNames(hostname: "192.168.1.41.isp.example", announced: "Ondrej-Mac")
        XCTAssertEqual(names, ["ondrej-mac.local", "192.168.1.41.isp.example.local"])
        XCTAssertEqual(LocalServer.localHostNames(hostname: "Mac.local", announced: nil), ["mac.local"])
        XCTAssertEqual(LocalServer.localHostNames(hostname: "", announced: nil), [])
        let environment = LocalServer.localBackendEnv(
            parentEnvironment: [:],
            userData: URL(fileURLWithPath: "/data"),
            port: 8091,
            settings: LocalSettings(publish: true, publishPort: 8091),
            directoryExists: { _ in false }
        )
        XCTAssertEqual(environment["HOST"], "0.0.0.0")
        XCTAssertEqual(environment["HOST_CHECK"], "published")
        XCTAssertNotNil(environment["HOST_NAMES"])
        XCTAssertEqual(environment["PATH"], "/usr/bin:/bin:/usr/sbin:/sbin")
    }

    func testLANAddressesAreIPv4ThenNamesWithoutDuplicates() {
        let interfaces: [String: [LANInterface]] = [
            "lo0": [LANInterface(address: "127.0.0.1", isIPv4: true, isLoopback: true)],
            "en0": [
                LANInterface(address: "192.168.1.41", isIPv4: true, isLoopback: false),
                LANInterface(address: "fe80::1", isIPv4: false, isLoopback: false),
            ],
            "en1": [LANInterface(address: "192.168.1.41", isIPv4: true, isLoopback: false)],
        ]
        XCTAssertEqual(
            LocalServer.lanAddresses(interfaces: interfaces, port: 8091, names: ["mac.local", "mac.local"]),
            ["http://192.168.1.41:8091", "http://mac.local:8091"]
        )
    }

    func testATelevisionIsGivenTheAddressOfTheHomeNetwork() {
        let found = [("utun4", "10.8.0.2"), ("bridge100", "192.168.64.1"), ("en10", "192.168.1.50"), ("en5", "169.254.9.9"), ("en1", "192.168.1.41")]
        XCTAssertEqual(LocalServer.homeAddress(interfaces: found.map { (name: $0.0, address: $0.1) }, port: 8091), "http://192.168.1.41:8091")
        XCTAssertNil(LocalServer.homeAddress(interfaces: [(name: "utun4", address: "10.8.0.2")], port: 8091))
    }

    func testRememberedPortAndLoopbackProbe() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        XCTAssertNil(LocalServer.readRememberedPort(directory))
        try LocalServer.writeRememberedPort(51234, in: directory)
        XCTAssertEqual(LocalServer.readRememberedPort(directory), 51234)
        try Data(#"{"port":70000}"#.utf8).write(to: directory.appendingPathComponent("local-backend.json"))
        XCTAssertNil(LocalServer.readRememberedPort(directory))
        let unusedPortAnswers = await LocalServer.loopbackAnswers(port: 0)
        XCTAssertFalse(unusedPortAnswers)
    }
}
