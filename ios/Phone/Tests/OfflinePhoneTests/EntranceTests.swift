import Foundation
import Observation
import XCTest
@testable import OfflinePhone
@testable import OfflineCore

@MainActor final class EntranceTests: XCTestCase {
    private let base = "http://tv.test:8090"
    private let server = FakeServer()
    private let store = MemoryStore()

    override func setUp() {
        super.setUp()
        Words.use()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
    }

    private func entrance(_ language: String = "en", server savedServer: String? = nil) -> (Entrance, MemoryChoices) {
        let choices = MemoryChoices(savedServer.map { ["server": $0] } ?? [:])
        let made = Entrance(store: store, choices: choices, language: language) { [self] address in
            Client(address, transport: self.server, store: store)
        }
        return (made, choices)
    }

    private func saved(_ session: String, device: String = "d1") {
        store.kept[base] = [Client.sessionCookie: session, Client.deviceCookie: device]
    }

    private func answerAccount(_ name: String, _ more: JSON = [:]) -> JSON {
        .object(["username": .string(name), "role": "admin"].merging(more.fields ?? [:]) { $1 })
    }

    private func prepareInside(_ made: Entrance) async throws -> Session {
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let session) = made.place else {
            XCTFail("not signed in")
            throw CancellationError()
        }
        return session
    }

    func testAnOfflineStartCanBeTriedAgainAndReadsTheAccountLanguage() async {
        saved("a")
        server.fail("GET /api/status")
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .offline(let address) = made.place else { return XCTFail("not offline") }
        XCTAssertEqual(address, base)

        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", ["uiLanguage": "cs"])
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("did not recover") }
        XCTAssertEqual(session.account.name, "Ada")
        XCTAssertEqual(session.texts.language, "cs")
        XCTAssertEqual(made.texts.language, "cs")
        let settings = try! XCTUnwrap(server.lines.firstIndex(of: "GET /api/settings"))
        XCTAssertGreaterThan(settings, 0)
    }

    func testChangingTheServerInsideKeepsTheOldSessionUntilTheNewSignInFinishes() async throws {
        let (made, choices) = entrance(server: base)
        let session = try await prepareInside(made)
        made.changeServer()
        guard case .signIn(let model) = made.place else { return XCTFail("did not ask for an address") }
        XCTAssertEqual(model.server, base)
        XCTAssertEqual(session.client.address.base, base)
        XCTAssertEqual(choices["server"], base)
        XCTAssertTrue(session.client.signedIn)
    }

    func testLookingAtAnotherServerChangesNothingAndBackReturns() async throws {
        let (made, choices) = entrance(server: base)
        let session = try await prepareInside(made)
        choices["offline-by-hand"] = "1"
        made.changeServer()
        guard case .signIn(let model) = made.place else { return XCTFail("did not ask for an address") }
        XCTAssertTrue(model.changesServer)
        server.on("GET /api/status", ["status": "ok", "version": "7.4"])
        server.on("GET /api/auth/me", ["messageKey": "err.signInRequired"], status: 401)
        model.server = "http://cabin.test:8090"
        await model.look()
        XCTAssertEqual(model.check, .found("7.4"))
        XCTAssertEqual(choices["offline-by-hand"], "1")
        XCTAssertEqual(choices["server"], base)

        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.forgetLog()
        model.leave?()
        guard case .inside(let back) = made.place else { return XCTFail("did not return") }
        XCTAssertTrue(back === session)
        await until("asked what the account may do now") { self.server.lines.contains("GET /api/auth/me") }
        XCTAssertFalse(server.lines.contains("POST /api/auth/logout"))
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "a")
    }

    func testAnotherServerTakesOverAndTheFirstKeepsItsSession() async throws {
        let (made, choices) = entrance(server: base)
        _ = try await prepareInside(made)
        made.changeServer()
        guard case .signIn(let model) = made.place else { return XCTFail("did not ask for an address") }
        server.on("GET /api/status", ["status": "ok", "version": "7.4"])
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben"))
        model.server = "http://cabin.test:8090"
        (model.username, model.password) = ("Ben", "secret")
        await model.signIn()
        await until("Ben inside") { if case .inside(let now) = made.place { return now.account.name == "Ben" } else { return false } }
        XCTAssertEqual(choices["server"], "http://cabin.test:8090")
        XCTAssertEqual(store.kept["http://cabin.test:8090"]?[Client.sessionCookie], "b")
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "a")
        XCTAssertFalse(server.lines.contains("POST /api/auth/logout"))
    }

    func testASignInNotToBeRememberedDoesNotOutliveAnotherServer() async throws {
        let (made, choices) = entrance(server: base)
        _ = try await prepareInside(made)
        choices["forget"] = "1"
        made.changeServer()
        guard case .signIn(let model) = made.place else { return XCTFail("did not ask for an address") }
        server.on("GET /api/status", ["status": "ok", "version": "7.4"])
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben"))
        model.server = "http://cabin.test:8090"
        (model.username, model.password) = ("Ben", "secret")
        await model.signIn()
        await until("Ben inside") { if case .inside(let now) = made.place { return now.account.name == "Ben" } else { return false } }
        XCTAssertNil(store.kept[base]?[Client.sessionCookie])
        XCTAssertNil(choices["forget"])
    }

    private func emptyServer(from made: Entrance) async throws -> FirstRun {
        made.changeServer()
        guard case .signIn(let model) = made.place else { throw CancellationError() }
        server.on("GET /api/status", ["status": "ok", "version": "7.4"])
        server.on("GET /api/auth/me", ["setup": true])
        model.server = "http://cabin.test:8090"
        await model.look()
        await until("a first run") { if case .firstRun = made.place { return true } else { return false } }
        guard case .firstRun(let first) = made.place else { throw CancellationError() }
        return first
    }

    func testAnEmptyServerSetUpBySomebodyElseDoesNotTakeOver() async throws {
        let (made, choices) = entrance(server: base)
        let session = try await prepareInside(made)
        let first = try await emptyServer(from: made)
        (first.username, first.password, first.repeatedPassword) = ("Ada", "a-long-password", "a-long-password")
        server.on("POST /api/auth/setup", ["messageKey": "err.setupDone"], status: 400)
        server.on("GET /api/auth/me", ["messageKey": "err.signInRequired"], status: 401)
        await first.submit()
        await until("sign in") { if case .signIn(let page) = made.place { return page.server == "http://cabin.test:8090" } else { return false } }
        XCTAssertEqual(choices["server"], base)
        guard case .signIn(let page) = made.place else { return XCTFail("no sign-in") }
        XCTAssertTrue(page.changesServer)
        page.leave?()
        guard case .inside(let back) = made.place else { return XCTFail("did not return") }
        XCTAssertTrue(back === session)
    }

    func testLeavingAnEmptyServerStillRefusesTheOneInUse() async throws {
        let (made, _) = entrance(server: base)
        _ = try await prepareInside(made)
        let first = try await emptyServer(from: made)
        first.changeServer()
        guard case .signIn(let page) = made.place else { return XCTFail("did not ask for an address") }
        XCTAssertFalse(page.knowsServer)
        page.server = base
        await page.look()
        XCTAssertEqual(page.check, .same)
        XCTAssertNotNil(page.leave)
    }

    func testAChildIsNotLetToAnotherServer() async throws {
        saved("a")
        server.on("GET /api/status", ["status": "ok", "version": "7.4"])
        server.on("GET /api/auth/me", answerAccount("Kid", ["child": true]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("not inside") }
        XCTAssertTrue(session.account.isChild)
        made.changeServer()
        guard case .inside = made.place else { return XCTFail("a child left") }
    }

    func testEntranceHandsTheStatusToTheFirstSession() async throws {
        saved("a")
        server.on("GET /api/status", ["status": "ok", "version": "7.4", "restricted": true, "searchEverywhere": true, "internet": "offline"])
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("not signed in") }
        XCTAssertEqual(session.server.version, "7.4")
        XCTAssertTrue(session.server.restricted)
        XCTAssertTrue(session.server.searchesEverywhere)
        XCTAssertFalse(session.server.internet)
        XCTAssertFalse(session.server.away)
    }

    func testTheSignInPageOfAHotelDoesNotSignOut() async {
        saved("a")
        server.on("GET /api/status") { _ in Reply(status: 401, body: Data("<html>Welcome</html>".utf8)) }
        server.on("GET /api/auth/me") { _ in Reply(status: 401, body: Data("<html>Welcome</html>".utf8)) }
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .offline = made.place else { return XCTFail("not the offline page") }
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "a", "back at home the session goes on")
    }

    func testAnExpiredSessionOffersRememberedAccountsOrTheSignedOutNotice() async {
        saved("expired")
        server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401)
        server.on("GET /api/profiles", ["profiles": [["id": "a", "username": "Ada"]], "canAdd": true, "canSignOut": true, "canRemove": true])
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .chooser(let chooser) = made.place else { return XCTFail("no chooser") }
        XCTAssertEqual(chooser.profiles.map(\.name), ["Ada"])
        XCTAssertNil(store.kept[base]?[Client.sessionCookie])
        XCTAssertEqual(store.kept[base]?[Client.deviceCookie], "d1")

        saved("expired")
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        let (without, _) = entrance(server: base)
        await without.open()
        guard case .signIn(let page) = without.place else { return XCTFail("no sign-in") }
        XCTAssertEqual(page.error, phoneTexts()("auth_signed_out_remotely"))
    }

    func testAServerWithoutAnAccountOpensFirstRun() async {
        server.on("GET /api/auth/me", ["setup": true])
        server.on("POST /api/auth/setup", ["username": "Ada"], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        let (made, choices) = entrance(server: base)
        await made.open()
        guard case .firstRun(let first) = made.place else { return XCTFail("no first run") }
        XCTAssertFalse(first.restricted)

        first.username = "Ada"
        first.password = "a-long-password"
        first.repeatedPassword = "a-long-password"
        server.on("GET /api/auth/me", answerAccount("Ada"))
        await first.submit()
        await first.skip()
        await until("inside") { if case .inside = made.place { return true } else { return false } }
        XCTAssertEqual(choices["server"], base)
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "a")
    }

    func testASuccessfulSignInUsesTheServersLanguageAndAFailedReadKeepsTheApps() async throws {
        let (made, choices) = entrance("cs")
        await made.open()
        guard case .signIn(let page) = made.place else { return XCTFail("no sign in") }
        page.server = base
        (page.username, page.password) = ("Ada", "secret")
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", ["uiLanguage": "de"])
        await page.signIn()
        await until("inside") { if case .inside = made.place { return true } else { return false } }
        guard case .inside(let session) = made.place else { return }
        XCTAssertEqual(session.texts.language, "de")
        XCTAssertEqual(made.texts.language, "de")
        XCTAssertEqual(session.preferences.language, "de")
        XCTAssertEqual(choices["server"], base)

        store.kept = [:]
        let (failed, _) = entrance("cs", server: base)
        await failed.open()
        guard case .signIn(let retry) = failed.place else { return XCTFail("no retry sign in") }
        (retry.username, retry.password) = ("Ada", "secret")
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", [:], status: 500)
        await retry.signIn()
        await until("reread") { if case .inside = failed.place { return true } else { return false } }
        XCTAssertEqual(failed.texts.language, "cs")
    }

    func testRememberFalseAndTheRecoveryCodeCountReachThePhoneSession() async throws {
        let (made, choices) = entrance(server: base)
        await made.open()
        guard case .signIn(let page) = made.place else { return XCTFail("no sign in") }
        page.remember = false
        (page.username, page.password) = ("Ada", "secret")
        server.on("POST /api/auth/login", ["messageKey": "err.secondFactorRequired", "challenge": "c"], status: 401)
        server.on("POST /api/auth/login/code", ["recoveryCodesLeft": 2], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", answerAccount("Ada", ["deviceCredential": false]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await page.signIn()
        page.code = "123456"
        await page.sendCode()
        await until("inside") { if case .inside = made.place { return true } else { return false } }
        guard case .inside(let session) = made.place else { return }
        XCTAssertEqual(server.bodies("POST /api/auth/login").first?["remember"], false)
        XCTAssertEqual(session.recoveryLeft, 2)
        XCTAssertFalse(server.lines.contains("POST /api/auth/device"))
        XCTAssertEqual(choices["forget"], "1")
        await made.open()
        guard case .inside = made.place else { return XCTFail("the same Entrance dropped its session") }
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "a")

        server.forgetLog()
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        let next = Entrance(store: store, choices: choices, language: "en") { [self] address in
            Client(address, transport: server, store: store)
        }
        await next.open()
        guard case .signIn = next.place else { return XCTFail("the forgotten session was kept") }
        XCTAssertNil(store.kept[base]?[Client.sessionCookie])
        XCTAssertFalse(server.lines.contains("GET /api/status") || server.lines.contains("GET /api/auth/me"))
    }

    func testRememberOnAndAProfileSwitchClearTheForgetMarker() async throws {
        let (switching, choices) = entrance(server: base)
        choices["forget"] = "1"
        server.on("GET /api/profiles", ["profiles": [["id": "b", "username": "Ben", "unlock": "none"]], "canAdd": true, "canSignOut": true, "canRemove": true])
        await switching.open()
        guard case .chooser(let chooser) = switching.place else { return XCTFail("no chooser") }
        server.on("POST /api/profiles/switch", [:], status: 204, cookies: ["stremio_offline_session=b"])
        chooser.choose(chooser.profiles[0])
        await until("switch accepted") { choices["forget"] == nil }

        choices["forget"] = "1"
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        let signing = Entrance(store: store, choices: choices, language: "en") { [self] address in
            Client(address, transport: server, store: store)
        }
        await signing.open()
        guard case .signIn(let page) = signing.place else { return XCTFail("no sign in") }
        page.remember = true
        (page.username, page.password) = ("Ada", "secret")
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await page.signIn()
        await until("remembered") { choices["forget"] == nil }
    }

    func testLookingUpASetupServerKeepsTheRestrictionWhenOpeningFirstRun() async {
        server.on("GET /api/status", ["status": "ok", "version": "1", "restricted": true])
        server.on("GET /api/auth/me", ["setup": true])
        let (made, _) = entrance()
        await made.open()
        guard case .signIn(let page) = made.place else { return XCTFail("no sign in") }
        page.server = base
        await page.look()
        await until("first run") { if case .firstRun = made.place { return true } else { return false } }
        guard case .firstRun(let first) = made.place else { return }
        XCTAssertTrue(first.restricted)
        XCTAssertFalse(first.step == .tmdb)
    }

    func testAnUnfinishedSignInOpensItsRequiredFormAndFinishesIntoSession() async throws {
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .signIn(let page) = made.place else { return XCTFail("no sign in") }
        (page.username, page.password) = ("Ada", "secret")
        server.on("POST /api/auth/login", ["mustChangePassword": true], cookies: ["stremio_offline_session=a"])
        server.on("GET /api/auth/me", answerAccount("Ada", ["mustChangePassword": true]))
        await page.signIn()
        await until("password") { if case .password = made.place { return true } else { return false } }
        guard case .password(let change) = made.place else { return }
        XCTAssertTrue(change.needsCode == false)
        (change.currentPassword, change.newPassword, change.repeatedPassword) = ("old", "a-new-password", "a-new-password")
        server.on("PATCH /api/auth/password", answerAccount("Ada", ["mustChangePassword": false]))
        server.on("GET /api/auth/me", answerAccount("Ada"))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await change.submit()
        await until("inside") { if case .inside = made.place { return true } else { return false } }
    }

    func testSigningOutKeepsRememberedAccountsAndSigningOutTheDeviceDoesNot() async throws {
        let (made, _) = entrance(server: base)
        let session = try await prepareInside(made)
        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [["id": "a", "username": "Ada"], ["id": "b", "username": "Ben"]], "canAdd": true, "canSignOut": true, "canRemove": true])
        await made.signOut()
        guard case .chooser = made.place else { return XCTFail("no chooser") }
        XCTAssertFalse(session.client.signedIn)
        XCTAssertNotNil(store.kept[base]?[Client.deviceCookie])

        server.on("POST /api/auth/logout", ["remaining": 0])
        await made.signOutDevice()
        guard case .signIn = made.place else { return XCTFail("no sign in") }
        XCTAssertTrue(store.kept[base]?.isEmpty ?? true)
    }

    func testASignOutThatDidNotReachTheServerIsFinishedBeforeAnybodyGetsInAgain() async throws {
        let (made, choices) = entrance(server: base)
        _ = try await prepareInside(made)
        server.fail("POST /api/auth/logout")
        await made.signOut()
        guard case .offline(base) = made.place else { return XCTFail("the sign-out was not reported as waiting") }

        let later = Entrance(store: store, choices: choices, language: "en") { [self] address in
            Client(address, transport: server, store: store)
        }
        await later.open()
        guard case .offline = later.place else { return XCTFail("let in while the server was away") }

        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [["id": "b", "username": "Ben"]], "canAdd": true, "canSignOut": true, "canRemove": true])
        server.forgetLog()
        await later.open()
        guard case .chooser = later.place else { return XCTFail("no chooser") }
        XCTAssertEqual(server.lines.first, "POST /api/auth/logout")
        XCTAssertNil(choices["leaving"])
        XCTAssertNil(store.kept[base]?[Client.sessionCookie])
        XCTAssertEqual(store.kept[base]?[Client.deviceCookie], "d1")
    }

    func testASignOutWhosePageWentBeforeTheServerAnsweredIsFinishedOnTheNextStart() async throws {
        let (made, choices) = entrance(server: base)
        _ = try await prepareInside(made)
        XCTAssertFalse(made.nobodyHere)
        server.on("POST /api/auth/logout", ["remaining": 1])
        server.hold("POST /api/auth/logout")

        let leaving = Task { await made.signOut() }
        await until("the server is told") { self.server.lines.contains("POST /api/auth/logout") }
        made.abandon()
        server.release("POST /api/auth/logout")
        await leaving.value

        server.on("GET /api/auth/profiles", ["profiles": []])
        let next = Entrance(store: store, choices: choices, language: "en") { [self] in Client($0, transport: server, store: store) }
        await next.open()

        if case .inside = next.place { XCTFail("the account that signed out is back") }
        XCTAssertNil(choices["leaving"])
        XCTAssertNil(store.kept[base]?[Client.sessionCookie])
        XCTAssertTrue(next.nobodyHere)
    }

    func testNobodyIsHereOnceTheSessionEndedAlsoWhenTheServerGoesAwayRightAfter() async throws {
        let (made, _) = entrance(server: base)
        let session = try await prepareInside(made)
        server.on("GET /api/auth/me", ["messageKey": "err.signInRequired"], status: 401)
        server.fail("GET /api/auth/profiles")
        server.fail("GET /api/profiles")

        await session.readAccount()
        await until("the server is away") { if case .offline = made.place { true } else { false } }

        XCTAssertTrue(made.nobodyHere)
    }

    func testAnUnfinishedAccountLeftWhileTheServerIsAwayIsSignedOutLater() async throws {
        let (made, choices) = entrance()
        await made.open()
        guard case .signIn(let page) = made.place else { return XCTFail("no sign in") }
        page.server = base
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben", ["mustChangePassword": true]))
        (page.username, page.password) = ("Ben", "secret")
        await page.signIn()
        await until("password form") { if case .password = made.place { return true } else { return false } }
        server.fail("POST /api/auth/logout")
        await made.signOut()
        guard case .offline = made.place else { return XCTFail("the sign-out was not reported as waiting") }

        server.on("POST /api/auth/logout", ["remaining": 0])
        server.forgetLog()
        await made.open()
        XCTAssertEqual(server.lines.first, "POST /api/auth/logout")
        XCTAssertEqual(server.request("POST /api/auth/logout")?.value(forHTTPHeaderField: "Cookie"), "stremio_offline_session=b")
        guard case .signIn = made.place else { return XCTFail("no sign in") }
        XCTAssertNil(choices["leaving"])
        XCTAssertTrue(store.kept[base]?.isEmpty ?? true)
    }

    func testLeavingAnUnfinishedAccountOffersTheChooserWhenTheServerEndedTheOriginalSession() async throws {
        let (made, _) = entrance(server: base)
        _ = try await prepareInside(made)
        made.addAccount()
        guard case .signIn(let adding) = made.place else { return XCTFail("no add sign in") }
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        let ben = answerAccount("Ben", ["mustChangePassword": true])
        server.on("GET /api/auth/me") { request in
            request.value(forHTTPHeaderField: "Cookie")?.contains("stremio_offline_session=b") == true
                ? Reply(body: ben.data) : Reply(status: 401, body: Data(#"{"messageKey":"err.notSignedIn"}"#.utf8))
        }
        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [["id": "a", "username": "Ada"]], "canAdd": true, "canSignOut": true, "canRemove": true])
        (adding.username, adding.password) = ("Ben", "secret")
        await adding.signIn()
        await until("password form") { if case .password = made.place { return true } else { return false } }
        guard case .password(let change) = made.place else { return }
        change.back()
        await until("chooser") { if case .chooser = made.place { return true } else { return false } }
        XCTAssertNil(store.kept[base]?[Client.sessionCookie])
    }

    func testAFirstRunCanBeLeftForAnotherServerOrForTheAccountSomebodyElseMade() async throws {
        server.on("GET /api/auth/me", ["setup": true])
        let (made, _) = entrance(server: base)
        await made.open()
        guard case .firstRun(let first) = made.place else { return XCTFail("no first run") }
        first.changeServer()
        guard case .signIn(let address) = made.place else { return XCTFail("no way to another server") }
        XCTAssertFalse(address.knowsServer)

        await made.open()
        guard case .firstRun(let second) = made.place else { return XCTFail("no first run") }
        (second.username, second.password, second.repeatedPassword) = ("Ada", "a-long-password", "a-long-password")
        server.on("POST /api/auth/setup", ["messageKey": "err.setupDone"], status: 400)
        server.on("GET /api/auth/me", ["messageKey": "err.signInRequired"], status: 401)
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": false, "canRemove": false])
        await second.submit()
        await until("sign in") { if case .signIn(let page) = made.place { return page.server == self.base } else { return false } }
    }

    func testTheOldPageNeverHearsOfTheNewAccountsSession() async throws {
        let (made, _) = entrance(server: base)
        let session = try await prepareInside(made)
        var told = 0
        session.cookiesChanged = { told += 1 }
        server.on("GET /api/profiles", ["profiles": [["id": "b", "username": "Ben", "unlock": "none"]]])
        server.on("POST /api/profiles/switch", [:], status: 204, cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben"))
        let model = ProfilesModel(session.client, phoneTexts(), switched: { made.switched() })
        await model.load()
        model.choose(model.profiles[0])
        XCTAssertTrue(model.isBusy)
        await until("Ben inside") { if case .inside(let now) = made.place { return now.account.name == "Ben" } else { return false } }
        XCTAssertEqual(told, 0)
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "b")
    }

    /// The app can be closed right after the new session is stored.
    func testFilmsOfTheAccountBeforeAreNobodysBeforeANewSessionIsStored() async throws {
        let (made, choices) = entrance(server: base)
        let session = try await prepareInside(made)
        choices["pocket"] = "ada-1"
        server.on("GET /api/profiles", ["profiles": [["id": "b", "username": "Ben", "unlock": "none"]]])
        server.on("POST /api/profiles/switch", [:], status: 204, cookies: ["stremio_offline_session=b"])
        var arrived = false
        let model = ProfilesModel(session.client, phoneTexts(), leaving: { [store, base] in
            XCTAssertNotEqual(store.kept[base]?[Client.sessionCookie], "b")
            made.leaving()
        }, switched: { arrived = true })
        await model.load()
        model.choose(model.profiles[0])
        await until("the session is stored") { arrived }
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "b")
        XCTAssertNil(choices["pocket"])
    }

    func testALateSignInCompletionCannotCoverTheRestoredAccount() async throws {
        let (made, _) = entrance(server: base)
        let original = try await prepareInside(made)
        server.forgetLog()
        made.addAccount()
        guard case .signIn(let adding) = made.place else { return XCTFail("no add sign in") }
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben"))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.hold("GET /api/auth/me")
        (adding.username, adding.password) = ("Ben", "secret")
        let sending = Task { await adding.signIn() }
        await until("finishing") { self.server.lines.contains("GET /api/auth/me") && adding.busy }

        withObservationTracking {
            _ = adding.busy
        } onChange: {
            MainActor.assumeIsolated { adding.goBack?() }
        }
        server.release("GET /api/auth/me")
        await sending.value
        await until("restored") { if case .inside(let now) = made.place { return now === original } else { return false } }
        XCTAssertTrue(original.client.signedIn)
    }

    func testFilmsOfTheDeviceBelongToNobodyUntilANewSessionIsNamed() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let choices = MemoryChoices(["server": base])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account), carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("not signed in") }
        XCTAssertEqual(choices["pocket"], "1")

        let cookie = { (value: String) in HTTPCookie(properties: [.name: Client.sessionCookie, .value: value, .domain: "tv.test", .path: "/"])! }
        session.take(webCookies: [cookie("renewed")])
        XCTAssertNil(choices["pocket"])
        await session.readAccount()
        XCTAssertEqual(choices["pocket"], "1", "the same account goes on")

        session.take(webCookies: [cookie("bens")])
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "2"]))
        server.hold("GET /api/auth/me")
        let reading = Task { await session.webSaid("Ada", id: "2") }
        await until("the server is asked") { self.server.lines.last == "GET /api/auth/me" }
        XCTAssertNil(choices["pocket"], "closed now, the app opens nobody's films")
        server.release("GET /api/auth/me")
        await reading.value
        await until("the other account is in") { choices["pocket"] == "2" }
    }

    func testSavedFilmsOpenWhileTheServerRunsAndTheServerComesBack() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let choices = MemoryChoices(["server": base])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account), carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let first) = made.place, let keeper = first.keeper else { return XCTFail("not signed in") }
        await made.openPocket()
        guard case .inside(let same) = made.place, same === first else { return XCTFail("nothing is saved, so nothing opens") }

        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try keeper.store.prepare(title.id)
        try Data(count: 10).write(to: keeper.store.file(title))
        keeper.store.put(title)
        await made.openPocket()
        guard case .inside(let old) = made.place, old === first, let pocket = made.arriving, pocket.pocket else {
            return XCTFail("the new session is not arriving")
        }
        XCTAssertFalse(pocket.serverIsBack, "the server has not been verified")
        made.arrived(pocket)
        guard case .inside(let shownPocket) = made.place, shownPocket === pocket else { return XCTFail("not in the device") }
        await made.leavePocket()
        guard case .inside(let still) = made.place, still === pocket, let back = made.arriving else { return XCTFail("return is not arriving") }
        made.arrived(back)
        guard case .inside(let returned) = made.place, returned === back else { return XCTFail("not back") }
        XCTAssertFalse(returned.pocket)
        XCTAssertTrue(returned.keeper === keeper)
    }

    func testAStartWaitsLongerForASlowServerThanForASilentOne() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let kept = PocketStore(folder, server: base, account: "1")
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try kept.prepare(title.id)
        try Data(count: 10).write(to: kept.file(title))
        kept.put(title)
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        for (held, back) in [("GET /api/status", false), ("GET /api/auth/me", true)] {
            let made = Entrance(store: store, choices: MemoryChoices(["server": base, "pocket": "1"]), language: "en", pockets: { client, account in
                PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account), carrier: Idle(), look: { _ in nil }, room: { 0 })
            }) { [self] address in Client(address, transport: server, store: store) }
            made.patience = (.milliseconds(20), .seconds(1))
            server.hold(held)
            let opening = Task { await made.open() }
            try await Task.sleep(for: .milliseconds(200))
            if back { guard case .opening = made.place else { return XCTFail("a slow server is waited for") } }
            await until("the device's films are open") { if case .inside(let session) = made.place { session.pocket } else { false } }
            guard case .inside(let session) = made.place else { return }
            XCTAssertFalse(session.serverIsBack, "an account answer is needed before the way back is offered")
            server.release(held)
            await opening.value
            await until("the server session arrives") {
                if let arriving = made.arriving, !arriving.pocket { return true }
                return false
            }
            guard let back = made.arriving else { return XCTFail("no return") }
            made.arrived(back)
            guard case .inside(let returned) = made.place else { return XCTFail("did not return") }
            XCTAssertFalse(returned.pocket)
        }
    }

    func testLeavingAddAccountAtEveryStepRestoresAWorkingSession() async throws {
        let (made, _) = entrance(server: base)
        let original = try await prepareInside(made)
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("POST /api/auth/logout", ["remaining": 1], cookies: ["stremio_offline_session=; Max-Age=0"])

        made.addAccount()
        guard case .signIn(let signIn) = made.place else { return XCTFail("no add sign in") }
        signIn.leave?()
        await until("restored") { if case .inside = made.place { return true } else { return false } }
        try await assertRestored(made, original)

        made.addAccount()
        guard case .signIn(let adding) = made.place else { return XCTFail("no add sign in") }
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben", ["mustChangePassword": true]))
        (adding.username, adding.password) = ("Ben", "secret")
        await adding.signIn()
        await until("password form") { if case .password = made.place { return true } else { return false } }
        guard case .password(let change) = made.place else { return }
        change.back()
        await until("staged password account signed out") { self.server.lines.contains("POST /api/auth/logout") }
        XCTAssertTrue(server.request("POST /api/auth/logout")?.value(forHTTPHeaderField: "Cookie")?.contains("stremio_offline_session=b") ?? false)
        await until("restored") { if case .inside = made.place { return true } else { return false } }
        try await assertRestored(made, original)

        made.addAccount()
        guard case .signIn(let codePage) = made.place else { return XCTFail("no add sign in") }
        server.on("POST /api/auth/login", ["messageKey": "err.secondFactorRequired", "challenge": "c"], status: 401)
        (codePage.username, codePage.password) = ("Ben", "secret")
        await codePage.signIn()
        XCTAssertTrue(codePage.asksCode)
        codePage.leave?()
        await until("restored") { if case .inside = made.place { return true } else { return false } }
        try await assertRestored(made, original)

        made.addAccount()
        guard case .signIn(let factorPage) = made.place else { return XCTFail("no add sign in") }
        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben", ["twoFactorSetupRequired": true]))
        (factorPage.username, factorPage.password) = ("Ben", "secret")
        await factorPage.signIn()
        await until("factor") { if case .secondFactor = made.place { return true } else { return false } }
        guard case .secondFactor(let factor) = made.place else { return }
        server.on("POST /api/auth/two-factor/setup", ["secret": "ABCD", "otpauthUri": "otpauth://totp/x"])
        factor.password = "secret"
        await factor.submit()
        XCTAssertEqual(factor.step, .scan)
        factor.back()
        await until("staged second factor account signed out") { self.server.lines.filter { $0 == "POST /api/auth/logout" }.count == 2 }
        await until("restored") { if case .inside = made.place { return true } else { return false } }
        try await assertRestored(made, original)

        made.addAccount()
        guard case .signIn(let recoveryPage) = made.place else { return XCTFail("no add sign in") }
        (recoveryPage.username, recoveryPage.password) = ("Ben", "secret")
        await recoveryPage.signIn()
        await until("factor again") { if case .secondFactor = made.place { return true } else { return false } }
        guard case .secondFactor(let recovery) = made.place else { return }
        server.on("POST /api/auth/two-factor/enable", ["recoveryCodes": ["ONE"]])
        recovery.password = "secret"
        await recovery.submit()
        recovery.code = "123456"
        await recovery.submit()
        XCTAssertEqual(recovery.step, .recovery)
        recovery.back()
        XCTAssertEqual(recovery.step, .recovery, "unsaved codes cannot be discarded")
        recovery.saved = true
        recovery.back()
        await until("saved staged account signed out") { self.server.lines.filter { $0 == "POST /api/auth/logout" }.count == 3 }
        await until("restored") { if case .inside = made.place { return true } else { return false } }
        try await assertRestored(made, original)
    }

    private func assertRestored(_ made: Entrance, _ original: Session) async throws {
        guard case .inside(let restored) = made.place else { return XCTFail("did not restore") }
        XCTAssertTrue(restored === original)
        XCTAssertTrue(restored.client.signedIn)
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "a")
        server.on("GET /api/settings", ["uiLanguage": "en"])
        _ = try await restored.client.settings()
    }

    func testThreeAccountsLeaveNoOldStateAndALateAnswerChangesNothing() async throws {
        let (made, _) = entrance(server: base)
        let first = try await prepareInside(made)
        XCTAssertEqual(first.account.name, "Ada")
        let oldPageCookie = first.cookiesForWeb().first { $0.name == Client.sessionCookie }
        server.on("GET /api/progress") { _ in
            Thread.sleep(forTimeInterval: 0.15)
            return Reply(cookies: ["stremio_offline_session=late-a"], body: Data("{}".utf8))
        }
        let late = Task { try? await first.client.json("/api/progress") }
        await until("late request") { self.server.lines.contains("GET /api/progress") }

        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=b"])
        server.on("GET /api/auth/me", answerAccount("Ben"))
        server.on("GET /api/settings", ["uiLanguage": "cs"])
        made.addAccount()
        guard case .signIn(let b) = made.place else { return XCTFail("no B") }
        (b.username, b.password) = ("Ben", "secret")
        await b.signIn()
        await until("Ben") { if case .inside(let one) = made.place { return one.account.name == "Ben" } else { return false } }
        guard case .inside(let second) = made.place else { return }

        server.on("POST /api/auth/login", ["ok": true], cookies: ["stremio_offline_session=c"])
        server.on("GET /api/auth/me", answerAccount("Cid"))
        server.on("GET /api/settings", ["uiLanguage": "de"])
        made.addAccount()
        guard case .signIn(let c) = made.place else { return XCTFail("no C") }
        (c.username, c.password) = ("Cid", "secret")
        await c.signIn()
        await until("Cid") { if case .inside(let one) = made.place { return one.account.name == "Cid" } else { return false } }
        guard case .inside(let third) = made.place else { return }
        _ = await late.value

        XCTAssertTrue(third !== second && second !== first)
        XCTAssertEqual(third.account.name, "Cid")
        XCTAssertEqual(third.texts.language, "de")
        XCTAssertEqual(third.preferences.language, "de")
        XCTAssertEqual(made.texts.language, "de")
        XCTAssertEqual(store.kept[base]?[Client.sessionCookie], "c")
        XCTAssertEqual(third.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "c")
        if let oldPageCookie {
            third.take(webCookies: [oldPageCookie])
            XCTAssertEqual(third.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "c")
        }
        XCTAssertEqual(server.bodies("POST /api/auth/login").map { $0["username"].words }, ["Ben", "Cid"])
        if case .password(let empty) = made.place {
            XCTAssertTrue(empty.currentPassword.isEmpty && empty.newPassword.isEmpty)
        }
    }

    func testWhatThePageSaysStartsOverFromTheServersAccount() async throws {
        let (made, _) = entrance(server: base)
        let first = try await prepareInside(made)
        server.on("GET /api/auth/me", answerAccount("Ben"))
        server.on("GET /api/settings", ["uiLanguage": "de"])
        await first.webSaid("Ben")
        await until("Ben inside") { if case .inside(let one) = made.place { return one.account.name == "Ben" } else { return false } }
        guard case .inside(let second) = made.place else { return }
        XCTAssertTrue(second !== first)
        XCTAssertEqual(second.texts.language, "de")

        server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401)
        await second.webSaid(nil)
        await until("signed out") { if case .signIn = made.place { return true } else { return false } }
        guard case .signIn(let page) = made.place else { return }
        XCTAssertEqual(page.error, second.texts("auth_signed_out_remotely"))
    }

    func testAChoiceOfTheDeviceSurvivesARestartWithoutAskingTheServer() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let choices = MemoryChoices(["server": base])
        let make: ((Client, String) -> PocketKeeper) = { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }
        let made = Entrance(store: store, choices: choices, language: "en", pockets: make) { [self] address in
            Client(address, transport: server, store: store)
        }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let serverSession) = made.place, let keeper = serverSession.keeper else {
            return XCTFail("not signed in")
        }
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try keeper.store.prepare(title.id)
        try Data([1]).write(to: keeper.store.file(title))
        keeper.store.put(title)

        await made.openPocket()
        guard let arriving = made.arriving else { return XCTFail("no arriving device page") }
        made.arrived(arriving)
        XCTAssertNotNil(choices["offline-by-hand"])
        await until("server verified") { arriving.serverIsBack }

        // The first run may still be asking.
        let asked = FakeServer()
        let restarted = Entrance(store: store, choices: choices, language: "en", pockets: make) { [self] address in
            Client(address, transport: asked, store: store)
        }
        await restarted.open()
        guard case .inside(let pocket) = restarted.place else { return XCTFail("did not reopen the device") }
        XCTAssertTrue(pocket.pocket)
        XCTAssertTrue(asked.lines.isEmpty, "a restart with a hand choice asks no server")
    }

    func testAFailedReturnKeepsThePocketUntilThePersonReturnsAgain() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let choices = MemoryChoices(["server": base])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let serverSession) = made.place, let keeper = serverSession.keeper else {
            return XCTFail("not signed in")
        }
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try keeper.store.prepare(title.id)
        try Data([1]).write(to: keeper.store.file(title))
        keeper.store.put(title)
        await made.openPocket()
        guard let pocket = made.arriving else { return XCTFail("no device session") }
        made.arrived(pocket)

        await made.leavePocket()
        guard let failed = made.arriving else { return XCTFail("no server session") }
        made.failed(failed)
        guard case .inside(let still) = made.place else { return XCTFail("lost the pocket") }
        XCTAssertTrue(still === pocket)
        XCTAssertNotNil(choices["offline-by-hand"])

        await made.leavePocket()
        guard let returned = made.arriving, returned !== failed else { return XCTFail("no second server session") }
        made.arrived(returned)
        guard case .inside(let now) = made.place else { return XCTFail("did not return") }
        XCTAssertTrue(now === returned && !now.pocket)
        XCTAssertNil(choices["offline-by-hand"])
    }

    func testAnArrivalWithoutAWordAndOneHeldMeanwhileKeepTheOldPage() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let made = Entrance(store: store, choices: MemoryChoices(["server": base]), language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let original) = made.place, let keeper = original.keeper else { return XCTFail("not signed in") }
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try keeper.store.prepare(title.id)
        try Data([1]).write(to: keeper.store.file(title))
        keeper.store.put(title)

        made.arrivalPatience = .milliseconds(20)
        await made.openPocket()
        await until("the silent arrival fails") { made.arriving == nil }
        guard case .inside(let afterTimeout) = made.place else { return XCTFail("lost the page") }
        XCTAssertTrue(afterTimeout === original)

        await made.openPocket()
        XCTAssertNotNil(made.arriving)
        made.held(true)
        XCTAssertNil(made.arriving)
        guard case .inside(let afterHold) = made.place else { return XCTFail("lost the held page") }
        XCTAssertTrue(afterHold === original)
    }

    func testWithoutAPathTheStartOpensTheDeviceWithoutAskingAndReturnsWhenPathIsBack() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = PocketStore(folder, server: base, account: "1")
        store.write("account", ["id": "1", "username": "Ada"])
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try store.prepare(title.id)
        try Data([1]).write(to: store.file(title))
        store.put(title)
        let made = Entrance(store: self.store, choices: MemoryChoices(["server": base, "pocket": "1"]), language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: self.store) }
        saved("a")

        made.network(isThere: false)
        await made.open()
        guard case .inside(let pocket) = made.place else { return XCTFail("did not open the device") }
        XCTAssertTrue(pocket.pocket)
        XCTAssertTrue(server.lines.isEmpty)

        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        made.network(isThere: true)
        await until("the server session arrives") {
            if let arriving = made.arriving, !arriving.pocket { return true }
            return false
        }
    }

    func testAnEntranceLeftBehindDoesNotSayWhoseFilmsOpenHere() async {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let choices = MemoryChoices(["server": base, "pocket": "2"])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: self.store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.hold("GET /api/settings")

        let opening = Task { await made.open() }
        await until("the settings are asked for") { self.server.lines.contains("GET /api/settings") }
        made.abandon()
        server.release("GET /api/settings")
        await opening.value

        XCTAssertEqual(choices["pocket"], "2")
        if case .inside = made.place { XCTFail("went in although nobody is there") }
    }

    func testAFilmThatCameWhileTheAppWasClosedJoinsTheOthersWithoutTheServer() async throws {
        final class Finished: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            var came = ""
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] {
                let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
                try? Data(count: 10).write(to: file)
                Task { @MainActor in told?(came, .arrived(file, status: 200, length: 10)) }
                return [:]
            }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let store = PocketStore(folder, server: base, account: "1"), carrier = Finished()
        store.write("account", ["id": "1", "username": "Ada"])
        var here = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        here.state = .ready
        _ = try store.prepare(here.id)
        try Data([1]).write(to: store.file(here))
        store.put(here)
        var coming = PocketTitle(path: "Films/Spring.mp4", addedAt: "2026-01-02T00:00:00.000Z")
        coming.state = .loading
        store.put(coming)
        carrier.came = coming.id
        let made = Entrance(store: self.store, choices: MemoryChoices(["server": base, "pocket": "1"]), language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: carrier, look: { _ in PocketLook(playable: true, duration: 100, texts: []) }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: self.store) }
        saved("a")

        made.network(isThere: false)
        await made.open()
        guard case .inside(let pocket) = made.place else { return XCTFail("did not open the device") }
        await until("the film is ready") { pocket.keeper?.store.title(coming.id)?.state == .ready }
    }

    func testTheFirstArrivedPlaceIsNotAMovementAndThePersonsMovementWinsOnReturn() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let made = Entrance(store: store, choices: MemoryChoices(["server": base]), language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let serverSession) = made.place, let keeper = serverSession.keeper else {
            return XCTFail("not signed in")
        }
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [
            ["kind": "folder", "path": "Films"],
            ["kind": "file", "path": "Films/Sintel.mp4", "titleType": "movie", "titleId": "tt1"],
        ]
        title.state = .ready
        _ = try keeper.store.prepare(title.id)
        try Data([1]).write(to: keeper.store.file(title))
        keeper.store.put(title)

        let left = PagePlace(view: .favorites, title: .init(type: "movie", id: "tt1"))
        made.moved(to: left)
        await made.openPocket()
        XCTAssertEqual(made.arrivingQuery, "?open=title&type=movie&id=tt1&under=favorites")
        guard let pocket = made.arriving else { return XCTFail("no device session") }
        made.arrived(pocket)
        made.moved(to: PagePlace(view: .home))
        made.moved(to: PagePlace(view: .home, title: .init(type: "movie", id: "tt1")))

        await made.leavePocket()
        XCTAssertEqual(made.arrivingQuery, "?open=title&type=movie&id=tt1&under=home",
                       "the first place reports where it was opened and a later movement wins")
        guard let failed = made.arriving else { return XCTFail("no server session") }
        made.failed(failed)

        let moved = PagePlace(view: .home)
        made.moved(to: moved)
        await made.leavePocket()
        XCTAssertEqual(made.arrivingQuery, WebAddress.query(moved))
    }

    func testAnotherChangeAndSignOutDropAnArrivingSession() async throws {
        final class Idle: PocketCarrier {
            var told: ((String, PocketNews) -> Void)?
            func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
            func stop(_ id: String) {}
            func carried() async -> [String: Bool] { [:] }
        }
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let choices = MemoryChoices(["server": base])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(folder, server: client.address.base, account: account),
                         carrier: Idle(), look: { _ in nil }, room: { 0 })
        }) { [self] address in Client(address, transport: server, store: store) }
        saved("a")
        server.on("GET /api/auth/me", answerAccount("Ada", ["id": "1"]))
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let original) = made.place, let keeper = original.keeper else { return XCTFail("not signed in") }
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try keeper.store.prepare(title.id)
        try Data([1]).write(to: keeper.store.file(title))
        keeper.store.put(title)

        await made.openPocket()
        guard let first = made.arriving else { return XCTFail("no first arrival") }
        await made.openPocket()
        guard let second = made.arriving, second !== first else { return XCTFail("no second arrival") }
        XCTAssertTrue(first !== second)
        guard case .inside(let shown) = made.place else { return XCTFail("lost the shown page") }
        XCTAssertTrue(shown === original)

        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        await made.signOut()
        XCTAssertNil(made.arriving)
        XCTAssertNil(choices["offline-by-hand"])
        if case .inside = made.place { XCTFail("signing out kept a session") }
    }
}
