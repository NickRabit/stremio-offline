import XCTest
@testable import OfflineCore

@MainActor final class SignInTests: XCTestCase {
    private let server = FakeServer()
    private var entered: [String] = []
    private func page(_ pause: @escaping @Sendable (Duration) async throws -> Void = { _ in try await Task.sleep(for: .milliseconds(1)) }) -> SignInModel {
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("GET /api/auth/me", ["username": "probe", "role": "admin"])
        let server = server
        return SignInModel(server: "http://tv.test:8090", english, make: { Client($0, transport: server) }, pause: pause) { [weak self] in self?.entered.append($1.name) }
    }

    func testSignsInWithANameAndAPassword() async {
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=a"])
        let page = page()
        await page.signIn()
        XCTAssertEqual(page.missing, .username)
        (page.username, page.password) = ("probe", "x")
        await page.signIn()
        XCTAssertEqual(entered, ["probe"])
        XCTAssertEqual(page.check, .found("0.9.2"))
        XCTAssertEqual(server.bodies("POST /api/auth/login").first?["remember"], true)
    }

    func testSaysWhatWentWrong() async {
        server.on("POST /api/auth/login", ["messageKey": "err.badCredentials"], status: 401)
        let page = page()
        (page.username, page.password) = ("probe", "x")
        await page.signIn()
        XCTAssertEqual(page.error, english("tv_err_bad_credentials"))
        XCTAssertFalse(page.busy)
        page.server = "films example"
        await page.look()
        XCTAssertEqual(page.check, .failed(english("tv_err_unreachable")))
    }

    func testAsksForTheSecondFactor() async {
        server.on("POST /api/auth/login", ["messageKey": "err.secondFactorRequired", "challenge": "c1"], status: 401)
        server.on("POST /api/auth/login/code", ["ok": true], cookies: ["stremio_offline_session=a"])
        let page = page()
        (page.username, page.password) = ("probe", "x")
        await page.signIn()
        XCTAssertTrue(page.asksCode)
        page.code = "123 456"
        await page.sendCode()
        XCTAssertEqual(server.bodies("POST /api/auth/login/code").first?["code"], "123456")
        XCTAssertEqual(entered, ["probe"])
    }

    func testOnlyAWrongOrExpiredSecondFactorClearsTheCode() async {
        server.on("POST /api/auth/login", ["messageKey": "err.secondFactorRequired", "challenge": "c1"], status: 401)
        let page = page()
        (page.username, page.password) = ("probe", "x")
        await page.signIn()
        XCTAssertTrue(page.asksCode)

        page.code = "123456"
        server.on("POST /api/auth/login/code") { _ in throw ApiError.unreachable }
        await page.sendCode()
        XCTAssertEqual(page.code, "123456")
        XCTAssertTrue(page.asksCode)

        server.on("POST /api/auth/login/code", ["messageKey": "err.tooManyAttempts", "vars": ["seconds": 10]], status: 429, headers: ["retry-after": "10"])
        await page.sendCode()
        XCTAssertEqual(page.code, "123456")
        XCTAssertTrue(page.asksCode)

        server.on("POST /api/auth/login/code", ["messageKey": "err.badCode"], status: 401)
        await page.sendCode()
        XCTAssertEqual(page.code, "")
        XCTAssertTrue(page.asksCode)

        page.code = "654321"
        server.on("POST /api/auth/login/code", ["messageKey": "err.challengeExpired"], status: 410)
        await page.sendCode()
        XCTAssertEqual(page.code, "")
        XCTAssertFalse(page.asksCode)
    }

    func testPairsWithAPhone() async {
        server.on("POST /api/auth/pair/start", ["code": "ABCD2345", "pollToken": "t", "expiresIn": 300, "interval": 2])
        server.on("POST /api/auth/pair/poll", ["status": "pending"])
        let page = page()
        page.startPairing()
        await until("code") { if case .waiting(let code, let link, _, _) = page.pairing { return code == "ABCD 2345" && link == "http://tv.test:8090/?pair=ABCD2345" } else { return false } }
        await until("polled") { self.server.lines.contains("POST /api/auth/pair/poll") }
        server.on("POST /api/auth/pair/poll", ["status": "approved"], cookies: ["stremio_offline_session=a"])
        await until("signed in") { self.entered == ["probe"] }
    }

    func testAnAbandonedPairingIsTakenBack() async {
        server.on("POST /api/auth/pair/start", ["code": "ABCD2345", "pollToken": "t"])
        server.on("POST /api/auth/pair/cancel", ["ok": true])
        let page = page { _ in try await Task.sleep(for: .seconds(60)) }
        page.startPairing()
        await until("code") { if case .waiting = page.pairing { return true } else { return false } }
        page.cancelPairing()
        await until("cancelled") { self.server.lines.contains("POST /api/auth/pair/cancel") }
        XCTAssertEqual(page.pairing, .idle)
        XCTAssertEqual(entered, [])
    }

    func testAnOlderServerCannotPair() async {
        let page = page()
        page.startPairing()
        await until("failed") { page.pairing == .failed(english("pair_unsupported")) }
    }

    func testApprovedPairingThatNeedsTwoFactorSetupFailsWithRetry() async {
        server.on("POST /api/auth/pair/start", ["code": "ABCD2345", "pollToken": "t"])
        server.on("POST /api/auth/pair/poll", ["status": "approved"], cookies: ["stremio_offline_session=a"])
        let page = page()
        server.on("GET /api/auth/me", ["username": "probe", "twoFactorSetupRequired": true])
        page.startPairing()
        await until("failed") { page.pairing == .failed(english("tv_err_two_factor_setup")) }
        XCTAssertEqual(entered, [])
    }

    func testOrdinarySignInResumesTheStoredSessionWithoutCredentials() async {
        let store = MemoryStore()
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "old", "stremio_offline_device": "d1"]
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("GET /api/auth/me", ["username": "probe", "role": "admin"])
        let page = SignInModel(server: "http://tv.test:8090", english, make: { Client($0, transport: self.server, store: store) }) { [weak self] in self?.entered.append($1.name) }
        await page.signIn()
        XCTAssertEqual(entered, ["probe"])
        XCTAssertNil(page.missing)
        XCTAssertTrue(server.lines.contains("GET /api/auth/me"))
        XCTAssertFalse(server.lines.contains("POST /api/auth/login"))
    }

    func testAddingAnAccountDoesNotReuseTheStoredSession() async {
        let store = MemoryStore()
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "old", "stremio_offline_device": "d1"]
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        let page = SignInModel(server: "http://tv.test:8090", english, leave: {}, make: { Client($0, transport: self.server, store: store) }) { [weak self] in self?.entered.append($1.name) }
        await page.signIn()
        XCTAssertEqual(page.missing, .username)
        XCTAssertEqual(entered, [])
        XCTAssertFalse(server.lines.contains("GET /api/auth/me"))
    }

    func testASessionKeptOnAnotherServerDoesNotOpenByItself() async {
        let store = MemoryStore()
        store.kept["http://cabin.test:8090"] = ["stremio_offline_session": "admins", "stremio_offline_device": "d1"]
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("GET /api/auth/me", ["username": "admin", "role": "admin"])
        let page = SignInModel(server: "http://tv.test:8090", english, make: { Client($0, transport: self.server, store: store) }) { [weak self] in self?.entered.append($1.name) }
        page.server = "http://cabin.test:8090"
        await page.signIn()
        XCTAssertEqual(page.missing, .username)
        XCTAssertEqual(entered, [])
        XCTAssertFalse(server.lines.contains("GET /api/auth/me"))
        XCTAssertEqual(store.kept["http://cabin.test:8090"]?["stremio_offline_session"], "admins")
    }

    func testATypedAddressNeverOpensAKeptSessionByItself() async {
        let store = MemoryStore()
        store.kept["http://cabin.test:8090"] = ["stremio_offline_session": "admins"]
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("GET /api/auth/me", ["username": "admin", "role": "admin"])
        let page = SignInModel(server: "", english, make: { Client($0, transport: self.server, store: store) }) { [weak self] in self?.entered.append($1.name) }
        page.server = "http://cabin.test:8090"
        await page.signIn()
        XCTAssertEqual(page.missing, .username)
        XCTAssertEqual(entered, [])
    }

    func testChangingTheServerAsksNothingOfTheOneBeingLeft() async {
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        let page = SignInModel(server: "http://tv.test:8090", english, leave: {}, leaving: Address("http://tv.test:8090"), make: { Client($0, transport: self.server) }) { [weak self] in self?.entered.append($1.name) }
        await page.look()
        XCTAssertEqual(page.check, .same)
        page.server = "TV.test:8090/"
        (page.username, page.password) = ("ben", "x")
        await page.signIn()
        page.startPairing()
        XCTAssertEqual(page.check, .same)
        XCTAssertEqual(page.pairing, .idle)
        XCTAssertEqual(server.lines, [])
        page.server = "http://cabin.test:8090"
        await page.look()
        XCTAssertEqual(page.check, .found("0.9.2"))
    }

    func testOnlyAWholeAddressCountsAsKnown() {
        func page(_ server: String) -> SignInModel { SignInModel(server: server, english, make: { Client($0, transport: self.server) }) { _, _ in } }
        XCTAssertFalse(page("").knowsServer)
        XCTAssertFalse(page("http://").knowsServer)
        XCTAssertTrue(page("http://tv.test:8090").knowsServer)
    }

    func testBackDoesNotUndoACodeThatIsOnItsWay() async {
        server.on("GET /api/status", ["version": "0.9.2"])
        server.on("POST /api/auth/login", ["messageKey": "err.twoFactor", "challenge": "c"], status: 401)
        let page = page()
        (page.username, page.password) = ("probe", "x")
        await page.signIn()
        guard page.asksCode else { return XCTFail("no code asked") }
        page.code = "123456"
        server.on("POST /api/auth/login/code", ["ok": true])
        server.hold("POST /api/auth/login/code")
        async let sent: Void = page.sendCode()
        await until("busy") { page.busy }
        page.leaveCode()
        XCTAssertTrue(page.asksCode)
        server.release("POST /api/auth/login/code")
        await sent
    }

    func testFinishesAnUnfinishedAccountOnlyWhenTheCallerAsks() async {
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("POST /api/auth/login", ["mustChangePassword": true], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", ["username": "ada", "mustChangePassword": true])
        var finished: Account?
        let page = SignInModel(server: "http://tv.test:8090", english, finishes: true, make: { Client($0, transport: self.server) }) { _, account in finished = account }
        (page.username, page.password) = ("ada", "secret")
        await page.signIn()
        XCTAssertEqual(finished?.unfinished, "password")
        XCTAssertEqual(page.password, "")
        XCTAssertFalse(server.lines.contains("POST /api/auth/logout"))

        server.forgetLog()
        finished = nil
        server.on("POST /api/auth/login", ["mustChangePassword": true], cookies: ["stremio_offline_session=a"])
        let television = SignInModel(server: "http://tv.test:8090", english, make: { Client($0, transport: self.server) }) { _, account in finished = account }
        (television.username, television.password) = ("ada", "secret")
        await television.signIn()
        XCTAssertNil(finished)
        XCTAssertEqual(television.error, english("tv_err_must_change_password"))
        XCTAssertEqual(television.password, "secret")
        XCTAssertTrue(server.lines.contains("POST /api/auth/logout"))
    }

    func testCallsEmptyForSetupWhenLookedUpOrWhenSigningIn() async {
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("GET /api/auth/me", ["setup": true])
        var emptied = 0
        let looked = SignInModel(server: "http://tv.test:8090", english, empty: { _ in emptied += 1 }, make: { Client($0, transport: self.server) }) { _, _ in }
        await looked.look()
        XCTAssertEqual(emptied, 1)

        server.on("GET /api/auth/me", [:], status: 503)
        let stillOurs = SignInModel(server: "http://tv.test:8090", english, empty: { _ in emptied += 1 }, make: { Client($0, transport: self.server) }) { _, _ in }
        await stillOurs.look()
        XCTAssertEqual(stillOurs.check, .found("0.9.2"), "a failed setup probe does not hide a server that answered")
        XCTAssertEqual(emptied, 1)

        server.on("POST /api/auth/login", ["messageKey": "err.noAccount"], status: 401)
        let signing = SignInModel(server: "http://tv.test:8090", english, empty: { _ in emptied += 1 }, make: { Client($0, transport: self.server) }) { _, _ in }
        signing.username = "ada"
        signing.password = "secret"
        await signing.signIn()
        XCTAssertEqual(emptied, 2)
        XCTAssertNil(signing.error)
    }

    func testLeavingEndsThePairing() async {
        server.on("POST /api/auth/pair/start", ["code": "ABCD2345", "pollToken": "t"])
        server.on("POST /api/auth/pair/poll", ["status": "pending"])
        server.on("POST /api/auth/pair/cancel", ["ok": true])
        var left = 0
        let page = SignInModel(server: "http://tv.test:8090", english, leave: { left += 1 }, make: { Client($0, transport: self.server) },
                               pause: { _ in try await Task.sleep(for: .milliseconds(1)) }) { [weak self] in self?.entered.append($1.name) }
        page.startPairing()
        await until("polled") { self.server.lines.contains("POST /api/auth/pair/poll") }
        page.leave?()
        XCTAssertEqual(left, 1)
        XCTAssertEqual(page.pairing, .idle)
        await until("taken back") { self.server.lines.contains("POST /api/auth/pair/cancel") }
        XCTAssertEqual(entered, [])
    }

    func testCallsEmptyForSetupWhilePairing() async {
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("POST /api/auth/pair/start", ["messageKey": "err.noAccount"], status: 404)
        var emptied = 0
        let page = SignInModel(server: "http://tv.test:8090", english, empty: { _ in emptied += 1 }, make: { Client($0, transport: self.server) }) { _, _ in }
        page.startPairing()
        await until("empty") { emptied == 1 }
        XCTAssertEqual(page.error, nil)

        server.on("GET /api/auth/me", ["setup": true])
        server.on("POST /api/auth/pair/start", ["code": "ABCD2345", "pollToken": "t"])
        server.on("POST /api/auth/pair/poll", ["status": "approved"], cookies: ["stremio_offline_session=a"])
        let approved = SignInModel(server: "http://tv.test:8090", english, finishes: true, empty: { _ in emptied += 1 },
                                   make: { Client($0, transport: self.server) }, pause: { _ in try await Task.sleep(for: .milliseconds(1)) }) { _, _ in }
        approved.startPairing()
        await until("approved setup") { emptied == 2 }
        XCTAssertNotEqual(approved.pairing, .failed(english("tv_err_needs_setup")))
    }

    func testRememberAndTheRecoveryCodeCount() async {
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("POST /api/auth/login", ["messageKey": "err.secondFactorRequired", "challenge": "c"], status: 401)
        server.on("POST /api/auth/login/code", ["recoveryCodesLeft": 2], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", ["username": "ada"])
        let page = SignInModel(server: "http://tv.test:8090", english, make: { Client($0, transport: self.server) }) { _, _ in }
        page.remember = false
        (page.username, page.password) = ("ada", "secret")
        await page.signIn()
        page.code = "123456"
        await page.sendCode()
        XCTAssertEqual(server.bodies("POST /api/auth/login").first?["remember"], false)
        XCTAssertEqual(page.recoveryLeft, 2)
    }

    func testANameIsNeverAnsweredWithTheAccountThatWasHereBefore() async {
        let store = MemoryStore()
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "old", "stremio_offline_device": "d1"]
        server.on("GET /api/status", ["status": "ok", "version": "0.9.2"])
        server.on("GET /api/auth/me", ["username": "probe", "role": "admin"])
        let page = SignInModel(server: "http://tv.test:8090", english, make: { Client($0, transport: self.server, store: store) }) { [weak self] in self?.entered.append($1.name) }
        page.username = "Dana"
        await page.signIn()
        XCTAssertEqual(page.missing, .password)
        XCTAssertEqual(entered, [])
    }
}
