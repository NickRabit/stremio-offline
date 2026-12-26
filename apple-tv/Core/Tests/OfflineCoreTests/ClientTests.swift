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

    func testKnowsWhetherItIsAwayFromHome() async throws {
        let server = FakeServer()
        server.on("GET /api/settings", [:], headers: ["x-network": "away"])
        let one = client(server)
        XCTAssertFalse(one.away)
        _ = try await one.settings()
        XCTAssertTrue(one.away)
    }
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
