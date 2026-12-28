import XCTest
@testable import OfflineCore

final class ClientTests: XCTestCase {
    func testKeepsTheSessionAndSendsItBack() async throws {
        let server = FakeServer(), store = MemoryStore()
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=abc; Path=/; HttpOnly", "stremio_offline_device=d1; Path=/"])
        server.on("GET /api/auth/me") { request in
            XCTAssertEqual(request.value(forHTTPHeaderField: "Cookie"), "stremio_offline_device=d1; stremio_offline_session=abc")
            XCTAssertEqual(request.value(forHTTPHeaderField: "X-Device-Name"), "Ob%C3%BDv%C3%A1k")
            return Reply(body: Data("{}".utf8))
        }
        let one = client(server, store: store, device: DeviceChoices(read: { $0 == "deviceName" ? "Obývák" : nil }))
        _ = try await one.signIn("me", "secret")
        _ = try await one.me()
        XCTAssertTrue(client(server, store: store).signedIn)
        one.forgetSession()
        XCTAssertEqual(store.kept["http://tv.test:8090"], ["stremio_offline_device": "d1"])
    }

    /// An abandoned pairing changes nothing.
    func testAStagedSignInCountsOnlyWhenAdopted() async throws {
        let server = FakeServer(), store = MemoryStore()
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "old", "stremio_offline_device": "d1"]
        server.on("POST /api/auth/pair/poll", ["status": "approved"], cookies: ["stremio_offline_session=new"])
        let one = client(server, store: store), staged = one.staged()
        XCTAssertTrue(staged.signedIn, "ordinary sign-in checks the stored session before asking for a password")
        XCTAssertFalse(one.staged(includeSession: false).signedIn, "adding an account never reuses another account's session")
        _ = try await staged.pollPairing("t")
        XCTAssertEqual(store.kept["http://tv.test:8090"]?["stremio_offline_session"], "old")
        one.adopt(staged)
        XCTAssertEqual(store.kept["http://tv.test:8090"], ["stremio_offline_session": "new", "stremio_offline_device": "d1"])
    }

    func testAProfileSwitchNeedsOnlyItsSuccessfulHeaders() async throws {
        let transport = NoBodyTransport()
        let one = Client(Address("http://tv.test:8090")!, transport: transport)
        try await one.switchProfile("ben", [:])
        XCTAssertTrue(transport.didSkipBody)
        XCTAssertTrue(one.signedIn, "the new profile's cookie is kept even when its answer has no usable body")
    }

    func testTellsWhenTheSessionIsGone() async throws {
        let server = FakeServer(), left = expectation(description: "signed out")
        server.on("GET /api/home", ["messageKey": "err.signIn"], status: 401)
        let one = client(server)
        one.onSignedOut { left.fulfill() }
        do { _ = try await one.home([]); XCTFail("answered") } catch let error as ApiError { XCTAssertTrue(error.signedOut) }
        await fulfillment(of: [left], timeout: 1)
    }

    func testTheSignInPageOfAHotelEndsNoSession() async throws {
        let server = FakeServer(), left = expectation(description: "signed out")
        left.isInverted = true
        server.on("GET /api/home") { _ in Reply(status: 401, body: Data("<html>Welcome, sign in to our Wi-Fi</html>".utf8)) }
        let one = client(server)
        one.onSignedOut { left.fulfill() }
        do { _ = try await one.home([]); XCTFail("answered") } catch let error as ApiError { XCTAssertEqual(error, .notTheApp) }
        await fulfillment(of: [left], timeout: 0.2)
    }

    func testTheJournalSaysWhatFailedAndNamesNoFile() async throws {
        let server = FakeServer(), client = client(server)
        server.on("GET /api/progress/file:lib_1/Private film.mkv", ["error": "x"], status: 500)
        server.on("GET /api/status") { _ in Reply(status: 200, body: Data("<html>".utf8)) }
        server.on("GET /api/settings") { _ in throw ApiError(0, "redirect", message: "https://elsewhere.test/secret") }
        _ = try? await client.position("file:lib_1/Private film.mkv")
        _ = try? await client.json("/api/status")
        _ = try? await client.settings()
        let lines = client.journal.lines.map { $0["message"].words + " " + $0["context"]["key"].words }
        XCTAssertEqual(lines.count, 3)
        XCTAssertTrue(lines[0].hasPrefix("GET /api/progress/* "), lines[0])
        XCTAssertTrue(lines[1].contains("/api/status"), lines[1])
        XCTAssertTrue(lines[2].hasSuffix("redirect"), lines[2])
        XCTAssertFalse(lines.joined().contains("Private") || lines.joined().contains("secret"))
    }

    func testANewSessionTurnsAwayWhatWaitedUnderTheOldOne() async throws {
        let server = FakeServer()
        server.on("GET /api/settings", [:], cookies: ["stremio_offline_session=ann"])
        server.on("PATCH /api/settings", [:])
        let one = client(server)
        _ = try await one.settings()
        let ann = one.turn
        _ = try await one.settings()
        XCTAssertEqual(one.turn, ann, "the same session again changes nothing")
        server.on("GET /api/settings", [:], cookies: ["stremio_offline_session=ben"])
        _ = try await one.settings()
        do {
            _ = try await one.change(["autoplay": false], turn: ann)
            XCTFail("sent as somebody else")
        } catch is CancellationError {}
        XCTAssertFalse(server.lines.contains("PATCH /api/settings"))
    }

    func testTheJournalKeepsOnlyTheWordsOfOurOwnPaths() {
        XCTAssertEqual(Client.route("/api/remote-libraries/family/items/family-holiday/state"), "/api/remote-libraries/*/items/*/state")
        XCTAssertEqual(Client.route("/api/playback/p1/subtitle-sync?a=b"), "/api/playback/*/subtitle-sync")
    }

    func testKnowsWhetherItIsAwayFromHome() async throws {
        let server = FakeServer()
        server.on("GET /api/settings", [:], headers: ["x-network": "away"])
        let one = client(server)
        XCTAssertFalse(one.away)
        _ = try await one.settings()
        XCTAssertTrue(one.away)
    }

    func testTheWizardCallsKeepTheirPathsAndBodies() async throws {
        let server = FakeServer()
        server.on("GET /api/status", ["status": "ok", "version": "1", "restricted": true])
        server.on("POST /api/auth/setup", ["username": "ada"])
        server.on("PATCH /api/auth/password", ["username": "ada"])
        server.on("POST /api/auth/two-factor/setup", ["secret": "ABCD"])
        server.on("POST /api/auth/two-factor/enable", ["recoveryCodes": ["ONE"]])
        let one = client(server)
        let info = try await one.serverInfo()
        XCTAssertEqual(info["restricted"], true)
        _ = try await one.setup("ada", "long-secret", "cs")
        _ = try await one.changeCredentials(currentPassword: "old", newPassword: "new", code: "123456")
        _ = try await one.twoFactorSetup("old")
        _ = try await one.twoFactorEnable("123456", name: "App 1")
        XCTAssertEqual(server.bodies("POST /api/auth/setup").last, ["username": "ada", "password": "long-secret", "language": "cs"])
        XCTAssertEqual(server.bodies("PATCH /api/auth/password").last, ["currentPassword": "old", "newPassword": "new", "code": "123456"])
        XCTAssertEqual(server.bodies("POST /api/auth/two-factor/setup").last, ["currentPassword": "old"])
        XCTAssertEqual(server.bodies("POST /api/auth/two-factor/enable").last, ["code": "123456", "name": "App 1"])
        XCTAssertEqual(Client.route("/api/auth/two-factor/enable"), "/api/auth/two-factor/enable")
        XCTAssertEqual(Client.route("/api/auth/password"), "/api/auth/password")
    }

    func testPageCookiesChangeTheEpochOnlyForThisHost() throws {
        let server = FakeServer(), one = client(server)
        XCTAssertFalse(one.adopt(webCookies: [HTTPCookie(properties: [.name: "stremio_offline_session", .value: "other", .domain: "elsewhere.test", .path: "/"])!]))
        XCTAssertFalse(one.signedIn)
        XCTAssertTrue(one.adopt(webCookies: [HTTPCookie(properties: [.name: "stremio_offline_session", .value: "page", .domain: "tv.test", .path: "/"])!]))
        XCTAssertTrue(one.signedIn)
        XCTAssertEqual(one.turn, 1)
        XCTAssertFalse(one.adopt(webCookies: [HTTPCookie(properties: [.name: "stremio_offline_session", .value: "page", .domain: "tv.test", .path: "/"])!]))
        XCTAssertEqual(one.turn, 1)

        XCTAssertTrue(one.adopt(webCookies: [HTTPCookie(properties: [.name: Client.sessionCookie, .value: "parent", .domain: "test", .path: "/"])!]))
        XCTAssertEqual(one.playerCookies.first { $0.name == Client.sessionCookie }?.value, "parent")
    }

    func testAnAnswerThatChangesOurCookiesTellsTheOwnerButTakingDoesNot() async throws {
        let server = FakeServer(), one = client(server), changes = Counter()
        one.onCookiesChanged { changes.add() }
        _ = one.adopt(webCookies: [HTTPCookie(properties: [.name: Client.sessionCookie, .value: "page", .domain: "tv.test", .path: "/"])!])
        XCTAssertEqual(changes.value, 0)
        server.on("GET /api/settings", [:], cookies: ["stremio_offline_session=ours", "stremio_offline_device=d2"])
        _ = try await one.settings()
        XCTAssertEqual(changes.value, 1)
        one.forgetSession()
        XCTAssertEqual(changes.value, 1)
    }
}

private final class Counter: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    var value: Int { lock.withLock { count } }
    func add() { lock.withLock { count += 1 } }
}

private final class NoBodyTransport: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var skipped = false
    var didSkipBody: Bool { lock.withLock { skipped } }

    func send(_ request: URLRequest) async throws -> Reply {
        Reply(status: 200, body: Data("{broken".utf8))
    }

    func send(_ request: URLRequest, readingBody: Bool) async throws -> Reply {
        lock.withLock { skipped = !readingBody }
        return Reply(status: 204, cookies: ["stremio_offline_session=ben"])
    }
}
