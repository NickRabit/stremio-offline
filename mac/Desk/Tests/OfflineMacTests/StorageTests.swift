import Foundation
import XCTest
@testable import OfflineMac

final class StorageTests: XCTestCase {
    func testProfilesRoundTripAndLegacyMigration() throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let store = ProfileStore(
            profiles: [ServerProfile(id: "a", name: "Living room", origin: "http://192.168.1.20:8090")],
            selectedProfileId: "a"
        )
        try store.write(directory)
        XCTAssertEqual(try ProfileStore.read(directory), store)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: directory.path), ["connection.json"])

        try Data(#"{"origin":"HTTP://192.168.1.20:8090/"}"#.utf8).write(
            to: directory.appendingPathComponent("connection.json")
        )
        let migrated = try ProfileStore.read(directory)
        XCTAssertEqual(migrated.profiles.count, 1)
        XCTAssertEqual(migrated.profiles.first?.name, "Server")
        XCTAssertEqual(migrated.profiles.first?.origin, "http://192.168.1.20:8090")
        XCTAssertEqual(migrated.selectedProfileId, migrated.profiles.first?.id)
    }

    func testProfilesValidateEditsAndDropBadEntries() throws {
        let store = ProfileStore()
        let created = try XCTUnwrap(store.adding(id: "a", name: " Old ", origin: "http://192.168.1.20:8090/"))
        XCTAssertEqual(created.selectedProfileId, "a")
        let edited = try XCTUnwrap(created.updating(id: "a", name: "New", origin: "https://nas.example"))
        XCTAssertEqual(edited.profiles, [ServerProfile(id: "a", name: "New", origin: "https://nas.example")])
        XCTAssertNil(edited.updating(id: "missing", name: "New", origin: "https://nas.example"))
        XCTAssertNil(edited.adding(id: "b", name: "", origin: "https://nas.example"))
        XCTAssertNil(edited.adding(id: "b", name: "Bad", origin: "http://8.8.8.8"))
        XCTAssertEqual(edited.removing("a"), ProfileStore())

        XCTAssertEqual(ServerProfiles.normalizeProfileName("  Living room  "), "Living room")
        XCTAssertNil(ServerProfiles.normalizeProfileName(String(repeating: "x", count: MAX_PROFILE_NAME + 1)))
        XCTAssertNil(ServerProfiles.normalizeProfileOrigin("http://user:pass@nas.example"))
        XCTAssertNil(ServerProfiles.normalizeProfileOrigin("http://nas.example"))

        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let body: [String: Any] = [
            "profiles": [
                ["id": "keep", "name": " Keep ", "origin": "https://nas.example/"],
                ["id": "dup", "name": "First", "origin": "https://first.example"],
                ["id": "dup", "name": "Second", "origin": "https://second.example"],
                ["id": "bad", "name": "Bad", "origin": "http://user:pass@nas.example"],
            ],
            "selectedProfileId": "bad",
        ]
        try JSONSerialization.data(withJSONObject: body).write(
            to: directory.appendingPathComponent("connection.json")
        )
        let read = try ProfileStore.read(directory)
        XCTAssertEqual(read.profiles.map(\.id), ["keep", "dup"])
        XCTAssertEqual(read.profiles.first?.origin, "https://nas.example")
        XCTAssertNil(read.selectedProfileId)

        let invalid = ProfileStore(
            profiles: [ServerProfile(id: "a", name: " ", origin: "https://example.com")],
            selectedProfileId: nil
        )
        XCTAssertThrowsError(try invalid.write(directory))
    }

    func testOriginsAndTransportRules() {
        XCTAssertNil(ServerAddress.parseServerOrigin("http://192.168.1.20:8090/library"))
        XCTAssertNil(ServerAddress.parseServerOrigin("http://user:pass@192.168.1.20:8090"))
        XCTAssertEqual(
            ServerAddress.parseServerOrigin("HTTP://NAS.local:8090"),
            ServerOrigin(origin: "http://nas.local:8090", transport: .http, host: "nas.local", port: "8090")
        )
        XCTAssertEqual(
            ServerAddress.parseServerOrigin("http://[::1]:8080/"),
            ServerOrigin(origin: "http://[::1]:8080", transport: .http, host: "[::1]", port: "8080")
        )
        for host in ["localhost", "LOCALHOST.", "[::1]", "[fe80::1]", "[fd00::1]", "[::ffff:192.168.1.5]"] {
            XCTAssertTrue(ServerAddress.httpAllowedHost(host), host)
        }
        for host in ["foo.localhost", "nas.local", "8.8.8.8", "0.0.0.0", "[2001:db8::1]", "[::ffff:8.8.8.8]"] {
            XCTAssertFalse(ServerAddress.httpAllowedHost(host), host)
        }
        XCTAssertTrue(ServerAddress.isAccessSignInUrl("https://team.cloudflareaccess.com/login"))
        XCTAssertFalse(ServerAddress.isAccessSignInUrl("http://team.cloudflareaccess.com/login"))
        XCTAssertFalse(ServerAddress.isAccessSignInUrl("https://team.cloudflareaccess.com.evil.test/"))
        XCTAssertEqual(
            ServerAddress.externalBrowserUrl("https://addon.example/configure"),
            "https://addon.example/configure"
        )
        XCTAssertNil(ServerAddress.externalBrowserUrl("javascript:alert(1)"))
        XCTAssertNil(ServerAddress.externalBrowserUrl("http://user:pass@nas.local/configure"))
    }

    func testStartupChoicesAndLatestRequest() throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        XCTAssertNil(Startup.read(directory))
        for target in [Target.local, .profile("p1")] {
            try Startup.write(target, to: directory)
            XCTAssertEqual(Startup.read(directory), target)
        }
        try Startup.write(nil, to: directory)
        XCTAssertNil(Startup.read(directory))
        XCTAssertEqual(
            try String(contentsOf: directory.appendingPathComponent("startup.json"), encoding: .utf8),
            "{\"target\":null}\n"
        )
        try Data(#"{"target":{"kind":"profile","id":""}}"#.utf8).write(
            to: directory.appendingPathComponent("startup.json")
        )
        XCTAssertNil(Startup.read(directory))

        let profile = ServerProfile(id: "p1", name: "One", origin: "https://example.com")
        XCTAssertEqual(Startup.launchPlan(nil, profiles: [profile]), .welcome)
        XCTAssertEqual(Startup.launchPlan(.local, profiles: []), .connect(.local))
        XCTAssertEqual(Startup.launchPlan(.profile("p1"), profiles: [profile]), .connect(.profile("p1")))
        XCTAssertEqual(Startup.launchPlan(.profile("gone"), profiles: [profile]), .welcome)
        XCTAssertTrue(Startup.fallbackApplies(.profile("p1"), reason: .unreachable))
        XCTAssertFalse(Startup.fallbackApplies(.profile("p1"), reason: .refusedForTest))
        XCTAssertFalse(Startup.fallbackApplies(.local, reason: .unreachable))
        XCTAssertTrue(Startup.sameTarget(.profile("p1"), .profile("p1")))
        XCTAssertFalse(Startup.sameTarget(.local, .profile("p1")))

        let requests = LatestRequest()
        let first = requests.next()
        XCTAssertTrue(requests.isCurrent(first))
        let unchanged = requests.unchanged()
        _ = requests.next()
        XCTAssertFalse(requests.isCurrent(first))
        XCTAssertFalse(unchanged())
    }

    func testLocalSettingsReadLenientlyAndParseStrictly() throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        XCTAssertEqual(LocalSettings.read(directory), .defaults)
        let file = directory.appendingPathComponent("local-settings.json")
        try Data(#"{"allowPrivateAddons":true,"publish":"yes","publishPort":80,"useSystemFfmpeg":true}"#.utf8).write(to: file)
        XCTAssertEqual(
            LocalSettings.read(directory),
            LocalSettings(allowPrivateAddons: true, publish: false, publishPort: 8091, downloadDir: nil, useSystemFfmpeg: true)
        )
        let longest = "/" + String(repeating: "a", count: 1023)
        let stored = LocalSettings(
            allowPrivateAddons: true,
            publish: true,
            publishPort: 8095,
            downloadDir: longest,
            useSystemFfmpeg: true
        )
        try stored.write(directory)
        XCTAssertEqual(LocalSettings.read(directory), stored)

        let valid: [String: Any] = [
            "allowPrivateAddons": true,
            "publish": false,
            "publishPort": 8091,
            "downloadDir": NSNull(),
            "useSystemFfmpeg": false,
        ]
        XCTAssertEqual(LocalSettings.parse(valid), LocalSettings(allowPrivateAddons: true))
        XCTAssertNil(LocalSettings.parse(["allowPrivateAddons": true]))
        XCTAssertNil(LocalSettings.parse(["publishPort": 1023]))
        XCTAssertNil(LocalSettings.parse(["publishPort": 8091.5]))
        XCTAssertNil(LocalSettings.parse(["useSystemFfmpeg": 1]))
        XCTAssertNil(LocalSettings.parse(["downloadDir": "relative/path"]))
    }

    func testShellPrefsPreserveUnknownFieldsAndPickLocale() throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        XCTAssertEqual(ShellPrefs.read(directory), ShellPrefs())
        let file = directory.appendingPathComponent("shell-prefs.json")
        try Data(#"{"locale":"cs","checkUpdates":false,"trayNoticeShown":true,"future":{"enabled":true}}"#.utf8)
            .write(to: file)
        var prefs = ShellPrefs.read(directory)
        XCTAssertEqual(prefs, ShellPrefs(locale: .cs, checkUpdates: false, trayNoticeShown: true))
        prefs.checkUpdates = true
        try prefs.write(directory)
        let body = try XCTUnwrap(
            JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any]
        )
        XCTAssertEqual(body["checkUpdates"] as? Bool, true)
        XCTAssertNotNil(body["future"] as? [String: Any])
        XCTAssertEqual(ShellPrefs.readSync(directory), prefs)

        XCTAssertEqual(ShellPrefs.effectiveLocale(choice: .en, systemLocale: "cs-CZ"), .en)
        XCTAssertEqual(ShellPrefs.effectiveLocale(choice: nil, systemLocale: "cs-CZ"), .cs)
        XCTAssertEqual(ShellPrefs.effectiveLocale(choice: nil, systemLocale: "pt"), .ptBR)
        XCTAssertEqual(ShellPrefs.effectiveLocale(choice: nil, systemLocale: ""), .en)
    }

    func testDownloadFolderOnMac() async throws {
        let places = DownloadPlaces(
            home: "/Users/someone",
            userData: "/Users/someone/Library/Application Support/Stremio Offline"
        )
        XCTAssertTrue(DownloadFolder.reserved("/", places: places))
        XCTAssertTrue(DownloadFolder.reserved(places.home, places: places))
        XCTAssertTrue(DownloadFolder.reserved(places.userData, places: places))
        XCTAssertFalse(DownloadFolder.reserved(places.userData + "/downloads", places: places))
        for directory in ["Movies", "Downloads", "Desktop"] {
            XCTAssertTrue(DownloadFolder.protected("/Users/someone/\(directory)", places: places))
        }
        XCTAssertTrue(DownloadFolder.protected("/Volumes/Films", places: places))
        XCTAssertFalse(DownloadFolder.protected("/Volumes/Films/Stremio", places: places))
        let moved = DownloadPlaces(
            home: places.home,
            userData: places.userData,
            knownFolders: ["/Users/someone/OneDrive/Videos"]
        )
        XCTAssertTrue(DownloadFolder.protected("/Users/someone/OneDrive", places: moved))
        XCTAssertFalse(DownloadFolder.protected("/Users/someone/OneDrive/Videos/Films", places: moved))
        XCTAssertEqual(
            DownloadFolder.suggested(home: "/Users/someone", videos: "/Users/someone/Movies"),
            "/Users/someone/Movies/Stremio Offline"
        )
        XCTAssertEqual(
            DownloadFolder.suggested(home: "/Users/someone", videos: "/Users/someone/Movies", app: "Another App"),
            "/Users/someone/Movies/Another App"
        )

        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let target = directory.appendingPathComponent("Movies/Stremio Offline").path
        let testPlaces = DownloadPlaces(
            home: directory.path + "-home",
            userData: directory.path + "-data"
        )
        let prepared = await DownloadFolder.prepare(target, places: testPlaces)
        XCTAssertEqual(prepared, .ok(dir: target, owned: true))
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: target), [])
        let file = directory.appendingPathComponent("file")
        try Data("x".utf8).write(to: file)
        let notFolder = await DownloadFolder.prepare(file.path, places: testPlaces)
        XCTAssertEqual(notFolder, .failure(.notFolder))
        let relative = await DownloadFolder.prepare("relative", places: testPlaces)
        XCTAssertEqual(relative, .failure(.notAbsolute))
        let tooLong = await DownloadFolder.prepare(
            "/" + String(repeating: "a", count: 1024),
            places: testPlaces
        )
        XCTAssertEqual(tooLong, .failure(.notAbsolute))

        let films = "/Users/someone/Movies/Stremio Offline"
        XCTAssertTrue(
            DownloadFolder.mayTrash(
                films,
                stored: films,
                ownership: DownloadOwnership(dir: films, owned: true),
                places: places
            )
        )
        XCTAssertFalse(
            DownloadFolder.mayTrash(
                films,
                stored: films,
                ownership: DownloadOwnership(dir: films, owned: false),
                places: places
            )
        )
        XCTAssertTrue(
            DownloadFolder.mayTrash(
                places.userData + "/downloads",
                stored: nil,
                ownership: nil,
                places: places
            )
        )

        XCTAssertNil(DownloadFolder.readOwnership(directory))
        let ownership = DownloadOwnership(dir: films, owned: true)
        try DownloadFolder.writeOwnership(ownership, to: directory)
        XCTAssertEqual(DownloadFolder.readOwnership(directory), ownership)
    }

    func testMediaKeyIsStableOwnerOnlyAndDeclinesBoundSecrets() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let intended = MediaKey.path(in: directory)
        XCTAssertEqual(MediaKey.prepare(userData: directory, parentEnvironment: [:]), intended)
        let first = try Data(contentsOf: URL(fileURLWithPath: intended))
        XCTAssertEqual(first.count, 32)
        let info = try FileManager.default.attributesOfItem(atPath: intended)
        let permissions = try XCTUnwrap(info[.posixPermissions] as? NSNumber).intValue
        XCTAssertEqual(permissions & 0o077, 0)
        XCTAssertEqual(MediaKey.prepare(userData: directory, parentEnvironment: [:]), intended)
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: intended)), first)

        let override = MediaKey.prepare(
            userData: directory,
            parentEnvironment: [MediaKey.fileEnvironment: "/run/secrets/key"]
        )
        XCTAssertEqual(override, "/run/secrets/key")

        let bound = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: bound) }
        let stateDirectory = bound.appendingPathComponent("instance")
        try FileManager.default.createDirectory(at: stateDirectory, withIntermediateDirectories: true)
        try Data(#"{"mediaConnections":[{"secretRef":"msecret_1"}]}"#.utf8).write(
            to: stateDirectory.appendingPathComponent("state.json")
        )
        XCTAssertEqual(MediaKey.prepare(userData: bound, parentEnvironment: [:]), MediaKey.path(in: bound))
        XCTAssertFalse(FileManager.default.fileExists(atPath: MediaKey.path(in: bound)))

        let concurrent = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: concurrent) }
        await withTaskGroup(of: String.self) { group in
            for _ in 0..<8 {
                group.addTask {
                    MediaKey.prepare(userData: concurrent, parentEnvironment: [:])
                }
            }
            for await result in group {
                XCTAssertEqual(result, MediaKey.path(in: concurrent))
            }
        }
        XCTAssertEqual(try Data(contentsOf: URL(fileURLWithPath: MediaKey.path(in: concurrent))).count, 32)
    }
}

private extension StatusProbe.Failure {
    static let refusedForTest: StatusProbe.Failure = .notStatus
}

func temporaryDirectory() throws -> URL {
    let directory = FileManager.default.temporaryDirectory
        .appendingPathComponent("offline-mac-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    return directory
}
