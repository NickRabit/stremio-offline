import Foundation
import XCTest
@testable import OfflinePhone
@testable import OfflineCore

@MainActor final class SessionTests: XCTestCase {
    private let server = FakeServer()
    private let store = MemoryStore()

    override func setUp() {
        super.setUp()
        Words.use()
    }

    func testWebCookiesProtectTheSessionCookieAndAnEmptyJarDoesNotSignOut() {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a", "stremio_offline_device": "d"]
        let session = Session(makeClient(server, store: store), Account(["username": "ada"]), phoneTexts())
        let sessionCookie = session.cookiesForWeb().first { $0.name == Client.sessionCookie }
        XCTAssertEqual(sessionCookie?.value, "a")
        XCTAssertEqual(sessionCookie?.isHTTPOnly, true)
        XCTAssertEqual(sessionCookie?.isSecure, false)
        XCTAssertEqual(sessionCookie?.path, "/")
        let deviceCookie = session.cookiesForWeb().first { $0.name == Client.deviceCookie }
        XCTAssertEqual(deviceCookie?.value, "d")
        XCTAssertEqual(deviceCookie?.isHTTPOnly, true)
        XCTAssertEqual(deviceCookie?.path, "/api")
        XCTAssertEqual(deviceCookie?.sameSitePolicy, .sameSiteStrict)
        session.take(webCookies: [])
        XCTAssertTrue(session.client.signedIn)
        XCTAssertEqual(store.kept["http://tv.test:8090"]?["stremio_offline_session"], "a")

        store.kept["https://tv.test:8090"] = ["stremio_offline_session": "b", "stremio_offline_device": "d"]
        let secure = Session(makeClient(server, store: store, address: Address("https://tv.test:8090")), Account(["username": "ada"]), phoneTexts())
        XCTAssertTrue(secure.cookiesForWeb().allSatisfy(\.isSecure))
    }

    func testAccountCapabilitiesComeFromTheSessionAndAccount() {
        let restricted = Session(makeClient(server, store: store),
                                 Account(["username": "ada", "child": true, "canSwitch": true]),
                                 phoneTexts(), restricted: true)
        XCTAssertFalse(restricted.canJoinParty)
        XCTAssertFalse(restricted.canChangeAvatar)
        XCTAssertFalse(restricted.signsOutWithoutProfiles)
        XCTAssertFalse(restricted.account.opensSettings)

        let adult = Session(makeClient(server, store: store),
                            Account(["username": "ada"]), phoneTexts())
        XCTAssertTrue(adult.canJoinParty)
        XCTAssertTrue(adult.canChangeAvatar)
        XCTAssertTrue(adult.signsOutWithoutProfiles)
        XCTAssertTrue(adult.account.opensSettings)
    }

    func testPageCookiesReplaceOnlyMatchingHostsAndOutdateAnAnswerAlreadyOnItsWay() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "old", "stremio_offline_device": "d"]
        let client = makeClient(server, store: store)
        let session = Session(client, Account(["username": "ada"]), phoneTexts())
        server.on("GET /api/settings", [:], cookies: ["stremio_offline_session=answer"])
        server.hold("GET /api/settings")
        let request = Task { try? await client.settings() }
        await until("sent") { self.server.lines.contains("GET /api/settings") }

        let foreign = HTTPCookie(properties: [.name: Client.sessionCookie, .value: "elsewhere", .domain: "elsewhere.test", .path: "/"])!
        let page = HTTPCookie(properties: [.name: Client.sessionCookie, .value: "page", .domain: "tv.test", .path: "/"])!
        let device = HTTPCookie(properties: [.name: Client.deviceCookie, .value: "page-device", .domain: "tv.test", .path: "/"])!
        let epoch = client.turn
        session.take(webCookies: [foreign, page, device])
        XCTAssertEqual(client.turn, epoch + 1)
        XCTAssertEqual(store.kept["http://tv.test:8090"]?[Client.sessionCookie], "page")
        XCTAssertEqual(store.kept["http://tv.test:8090"]?[Client.deviceCookie], "page-device")

        let same = connection("page")
        session.take(webCookies: [same])
        XCTAssertEqual(client.turn, epoch + 1, "the same value changes nothing")
        server.release("GET /api/settings")
        _ = await request.value
        XCTAssertEqual(store.kept["http://tv.test:8090"]?[Client.sessionCookie], "page")
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "page")
    }

    func testThePageSayingTheSameNameDoesNothingButAnotherNameStartsOverFromTheServer() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let client = makeClient(server, store: store)
        let session = Session(client, Account(["username": "ada"]), phoneTexts())
        server.on("GET /api/auth/me", ["username": "ada"])
        var restarted = 0, ended: Session.Ending?
        session.again = { _ in restarted += 1 }
        session.ended = { ended = $0 }
        await session.webSaid("ada")
        XCTAssertTrue(server.lines.isEmpty)

        await session.webSaid("ben")
        XCTAssertEqual(server.lines, ["GET /api/auth/me"])
        XCTAssertEqual(restarted, 1, "the server, not the page, decides who is signed in")
        XCTAssertEqual(session.account.name, "ada")

        server.on("GET /api/auth/me", ["username": "ben"])
        await session.webSaid("ben")
        XCTAssertEqual(session.account.name, "ben")
        XCTAssertEqual(restarted, 2)
        XCTAssertNil(ended)
    }

    func testAnotherAccountUnderTheSameNameStartsOver() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "ada", "id": "1"]), phoneTexts())
        var restarted = 0
        session.again = { _ in restarted += 1 }
        server.on("GET /api/auth/me", ["username": "ada", "id": "2"])
        await session.webSaid("ada", again: true)
        XCTAssertEqual(restarted, 1)
        XCTAssertEqual(session.account.raw["id"].string, "2")
    }

    func testANewPictureOrLanguageChosenOnThePageReachesTheBars() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "ada"]), phoneTexts())
        var restarted = 0
        session.again = { _ in restarted += 1 }
        server.on("GET /api/auth/me", ["username": "ada", "avatar": ["kind": "icon", "value": "tiger"]])
        await session.webSaid("ada", again: true)
        XCTAssertEqual(session.account.avatar["value"].string, "tiger")

        let spoken = session.texts.language, other = spoken == "de" ? "cs" : "de"
        await session.webSpeaks(spoken)
        XCTAssertEqual(server.lines, ["GET /api/auth/me"], "the same language asks nothing")
        server.on("GET /api/settings", ["uiLanguage": .string(other)])
        await session.webSpeaks(other)
        XCTAssertEqual(session.texts.language, other)
        XCTAssertEqual(restarted, 0, "the page stays as it is")
    }

    func testAPagesSwitchSaidDuringAReadIsNotLost() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada"]), phoneTexts())
        server.on("GET /api/auth/me", ["username": "Ada"])
        server.hold("GET /api/auth/me")
        let reading = Task { await session.readAccount() }
        await until("reading") { self.server.lines.contains("GET /api/auth/me") }
        server.on("GET /api/auth/me", ["username": "Ben"])
        let said = Task { await session.webSaid("Ben") }
        server.release("GET /api/auth/me")
        await reading.value
        await said.value
        await until("second read") { self.server.lines.filter { $0 == "GET /api/auth/me" }.count == 2 && session.account.name == "Ben" }
    }

    func testA401WithReplacedCookiesIsAskedAgainBeforeEndingTheSession() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada"]), phoneTexts())
        var ended: Session.Ending?
        session.ended = { ended = $0 }
        server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401)
        server.hold("GET /api/auth/me")
        let reading = Task { await session.readAccount() }
        await until("reading") { self.server.lines.contains("GET /api/auth/me") }
        let replacement = HTTPCookie(properties: [.name: Client.sessionCookie, .value: "new", .domain: "tv.test", .path: "/"])!
        session.take(webCookies: [replacement])
        server.on("GET /api/auth/me", ["username": "Ada"])
        server.release("GET /api/auth/me")
        await reading.value
        await until("asked again") { self.server.lines.filter { $0 == "GET /api/auth/me" }.count == 2 }
        XCTAssertNil(ended)
        XCTAssertEqual(session.account.name, "Ada")
    }

    func testThePageCannotBringBackAValueItWasAlreadyGivenOrSentUs() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a", "stremio_offline_device": "d1"]
        let client = makeClient(server, store: store)
        let session = Session(client, Account(["username": "Ada"]), phoneTexts())
        var changed = 0
        session.cookiesChanged = { changed += 1 }
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "a")

        server.on("GET /api/settings", [:], cookies: ["stremio_offline_session=b", "stremio_offline_device=d2"])
        _ = try? await client.settings()
        await until("our change told") { changed == 1 }
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "b")
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.deviceCookie }?.value, "d2")

        session.take(webCookies: [connection("a")])
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "b")
        XCTAssertEqual(changed, 1, "taking from the page does not call our change hook")

        let fromPage = connection("page")
        session.take(webCookies: [fromPage])
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "page")
        session.take(webCookies: [fromPage])
        XCTAssertEqual(changed, 1)

        server.on("GET /api/settings", [:], cookies: ["stremio_offline_session=after"])
        _ = try? await client.settings()
        await until("second own change") { changed == 2 }
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "after")
        session.take(webCookies: [fromPage])
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "after")

        let otherHost = HTTPCookie(properties: [.name: Client.sessionCookie, .value: "elsewhere", .domain: "elsewhere.test", .path: "/"])!
        session.take(webCookies: [otherHost])
        session.take(webCookies: [])
        XCTAssertEqual(session.cookiesForWeb().first { $0.name == Client.sessionCookie }?.value, "after")
        XCTAssertEqual(changed, 2)
    }

    func testTheOwnerIsInDoubtBeforeANewSessionIsWrittenDownAndSureOnceTheServerAnswers() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada", "id": "1"]), phoneTexts())
        var said: [String] = []
        session.doubted = { said.append("doubt " + (self.store.kept["http://tv.test:8090"]?["stremio_offline_session"] ?? "")) }
        session.confirmed = { said.append("sure " + $0.name) }
        server.on("GET /api/auth/me", ["username": "Ada", "id": "1"])
        session.take(webCookies: [connection("renewed")])
        XCTAssertEqual(said, ["doubt a"])
        await session.webSaid("Ada", id: "1")
        XCTAssertEqual(said, ["doubt a", "sure Ada"])
        let asked = server.lines.count
        await session.webSaid("Ada", id: "1")
        XCTAssertEqual(server.lines.count, asked, "nothing is left to ask")
    }

    func testAnAnswerAboutAReplacedSessionNamesNobody() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada", "id": "1"]), phoneTexts())
        var said: [String] = []
        session.confirmed = { said.append($0.name) }
        session.again = { _ in said.append("again as " + session.account.name) }
        session.take(webCookies: [connection("b")])
        server.on("GET /api/auth/me", ["username": "Ben", "id": "2"])
        server.hold("GET /api/auth/me")
        let reading = Task { await session.readAccount() }
        await until("asked about Ben") { self.server.lines.last == "GET /api/auth/me" }
        session.take(webCookies: [connection("c")])
        server.on("GET /api/auth/me", ["username": "Cyd", "id": "3"])
        server.release("GET /api/auth/me")
        await reading.value
        XCTAssertEqual(said, ["Cyd", "again as Cyd"])
    }

    func testAServerSettingDoesNotStartThePagesOverForAnAccountInDoubt() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada", "id": "1"]), phoneTexts())
        var said: [String] = []
        session.again = { _ in said.append(session.account.name) }
        server.on("GET /api/status", ["status": "ok", "version": "1", "restricted": true])
        server.fail("GET /api/auth/me")
        session.take(webCookies: [connection("b")])
        await session.readServer()
        XCTAssertEqual(said, [])
        server.on("GET /api/auth/me", ["username": "Ben", "id": "2"])
        await session.readServer()
        XCTAssertEqual(Set(said), ["Ben"])
    }

    func testTheAccountOfThePageIsKnownByItsIdAndNotByItsName() async {
        let session = Session(makeClient(server, store: store), Account(["username": "Ada", "id": "1"]), phoneTexts())
        XCTAssertTrue(session.shows("Ada Renamed", id: "1"))
        XCTAssertFalse(session.shows("Ada", id: "2"))
        XCTAssertTrue(session.shows("Ada", id: nil), "a page of an older server says only the name")
        var again: [Bool] = []
        session.again = { again.append($0) }
        server.on("GET /api/auth/me", ["username": "Ada", "id": "2"])
        await session.webSaid("Ada", id: "2")
        XCTAssertEqual(again.count, 1)
    }

    func testServerStateTurnsLikeTheTopbarAndARestrictionChangeStartsOver() async {
        XCTAssertEqual(Session.serverEvery, .seconds(30))
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada"]), phoneTexts())
        var restarted = 0
        session.again = { _ in restarted += 1 }
        server.on("GET /api/status", ["status": "ok", "version": "2", "restricted": false, "searchEverywhere": true, "internet": "offline"])
        await session.readServer()
        XCTAssertEqual(session.server.version, "2")
        XCTAssertFalse(session.server.restricted)
        XCTAssertTrue(session.server.searchesEverywhere)
        XCTAssertFalse(session.server.internet)
        XCTAssertFalse(session.server.away)
        XCTAssertEqual(session.server.reachability, .noInternet)

        server.on("GET /api/status", ["status": "ok", "version": "3", "restricted": true, "searchEverywhere": false, "internet": "online"])
        await session.readServer()
        XCTAssertEqual(session.server.version, "3")
        XCTAssertTrue(session.server.restricted)
        XCTAssertTrue(session.restricted)
        XCTAssertFalse(session.server.searchesEverywhere)
        XCTAssertTrue(session.server.internet)
        XCTAssertEqual(session.server.reachability, .online)
        XCTAssertEqual(restarted, 1)

        server.fail("GET /api/status")
        await session.readServer()
        XCTAssertFalse(session.server.away, "one lost request alone is no outage")
        await session.readServer()
        XCTAssertTrue(session.server.away)
        XCTAssertEqual(session.server.reachability, .offline)
        XCTAssertEqual(session.server.version, "3", "a miss keeps the last known server")
        XCTAssertTrue(session.server.internet)
    }

    func testAnOutageShowsSoonAndOneLostRequestDoesNot() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada"]), phoneTexts())
        server.on("GET /api/status", ["status": "ok", "version": "2", "restricted": false, "internet": "online"])
        await session.watchServer(again: .zero)
        XCTAssertFalse(session.server.away)
        server.fail("GET /api/status")
        await session.watchServer(again: .zero)
        XCTAssertTrue(session.server.away, "nobody waits for the next round")
    }

    func testAProxyWithoutTheServerAndAHotelPageAreNoServer() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        for reply in [Reply(status: 502, body: Data("<html>".utf8)), Reply(status: 200, body: Data("<html>".utf8))] {
            let session = Session(makeClient(server, store: store), Account(["username": "Ada"]), phoneTexts())
            server.on("GET /api/status") { _ in reply }
            await session.watchServer(again: .zero)
            XCTAssertTrue(session.server.away)
        }
    }

    func testAPageThatFindsNoServerHasItLookedForAtOnce() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "Ada"]), phoneTexts())
        server.on("GET /api/status", ["status": "ok", "version": "2", "restricted": false, "internet": "online"])
        await session.pageFoundNoServer(again: .zero)
        XCTAssertFalse(session.server.away, "one request that failed says nothing about the server")
        server.fail("GET /api/status")
        let first = Task { await session.pageFoundNoServer(again: .milliseconds(200)) }
        try? await Task.sleep(for: .milliseconds(80))
        await session.pageFoundNoServer(again: .zero)
        XCTAssertFalse(session.server.away, "ten failed requests at once are still one miss")
        await first.value
        XCTAssertTrue(session.server.away)
    }

    func testOnlyTheServersAnswerEndsASessionThePageSaysItSignedOut() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let session = Session(makeClient(server, store: store), Account(["username": "ada"]), phoneTexts())
        var ended: Session.Ending?
        session.ended = { ended = $0 }
        server.on("GET /api/auth/me", ["username": "ada"])
        await session.webSaid(nil)
        XCTAssertNil(ended)
        XCTAssertEqual(session.account.name, "ada")

        server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401)
        await session.webSaid(nil)
        XCTAssertEqual(ended, .expired)
    }

    func testAnUnfinishedAccountIsReportedWithItsNameAndRightsChangesStartOver() async {
        store.kept["http://tv.test:8090"] = ["stremio_offline_session": "a"]
        let client = makeClient(server, store: store)
        let session = Session(client, Account(["username": "ada"]), phoneTexts())
        var ended: Session.Ending?, restarted = 0
        session.ended = { ended = $0 }
        session.again = { _ in restarted += 1 }
        server.on("GET /api/auth/me", ["username": "ada", "mustChangePassword": true])
        await session.readAccount()
        XCTAssertEqual(ended, .unfinished("password"))
        XCTAssertEqual(session.account.unfinished, "password")

        ended = nil
        server.on("GET /api/auth/me", ["username": "ada", "child": true])
        await session.readAccount()
        XCTAssertNil(ended)
        XCTAssertTrue(session.account.isChild)
        XCTAssertEqual(restarted, 1)
    }

    func testAPocketProbeDoesNotSynchroniseBeforeTheAccountIsVerified() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pocketStore = PocketStore(folder, server: "http://tv.test:8090", account: "1")
        pocketStore.write("account", ["id": "1", "username": "Ada"])
        let client = makeClient(server)
        let keeper = PocketKeeper(client, pocketStore, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "1", "username": "Ada"]), phoneTexts(), keeper: keeper, pocket: true)
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.hold("GET /api/auth/me")

        let probe = Task { await session.readServer() }
        await until("account asked") { self.server.lines.contains("GET /api/auth/me") }
        XCTAssertFalse(server.lines.contains { $0.contains("/api/progress") || $0 == "GET /api/libraries" })
        XCTAssertFalse(session.serverIsBack)
        server.release("GET /api/auth/me")
        _ = await probe.value
        XCTAssertTrue(session.serverIsBack)
    }

    func testRefusedOrUnansweredAccountsNeverMakeTheServerBack() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pocketStore = PocketStore(folder, server: "http://tv.test:8090", account: "1")
        pocketStore.write("account", ["id": "1", "username": "Ada"])
        let client = makeClient(server)
        let keeper = PocketKeeper(client, pocketStore, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "1", "username": "Ada"]), phoneTexts(), keeper: keeper, pocket: true)
        server.on("GET /api/status", ["status": "ok", "version": "1"])

        let answers: [JSON?] = [
            nil,
            ["id": "2", "username": "Ada"],
            ["id": "1", "username": "Ada", "child": true],
            ["id": "1", "username": "Ada", "mustChangePassword": true],
        ]
        for account in answers {
            if let account { server.on("GET /api/auth/me", account) }
            else { server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401) }
            _ = await session.readServer()
            XCTAssertFalse(session.serverIsBack)
            XCTAssertFalse(server.lines.contains { $0.contains("/api/progress") || $0 == "GET /api/libraries" })
        }

        server.on("GET /api/auth/me") { _ in throw ApiError.unreachable }
        _ = await session.readServer()
        XCTAssertFalse(session.serverIsBack)
        server.on("GET /api/status") { _ in Reply(status: 200, body: Data("<html>Welcome</html>".utf8)) }
        _ = await session.readServer()
        XCTAssertFalse(session.serverIsBack)
    }

    func testAProbeThatTimesOutAtTheAccountChangesNothing() async {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pocketStore = PocketStore(folder, server: "http://tv.test:8090", account: "1")
        pocketStore.write("account", ["id": "1", "username": "Ada"])
        let client = makeClient(server)
        let keeper = PocketKeeper(client, pocketStore, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "1", "username": "Ada"]), phoneTexts(), keeper: keeper, pocket: true)
        session.probeWait = .milliseconds(20)
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.hold("GET /api/auth/me")
        _ = await session.readServer()
        XCTAssertFalse(session.serverIsBack)
        server.release("GET /api/auth/me")
    }

    func testAnAnswerAboutTheOldPathIsDropped() async {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pocketStore = PocketStore(folder, server: "http://tv.test:8090", account: "1")
        pocketStore.write("account", ["id": "1", "username": "Ada"])
        let client = makeClient(server)
        let keeper = PocketKeeper(client, pocketStore, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "1", "username": "Ada"]), phoneTexts(), keeper: keeper, pocket: true)
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.hold("GET /api/auth/me")
        let reading = Task { await session.readServer() }
        await until("account asked") { self.server.lines.contains("GET /api/auth/me") }
        session.pathChanged(false)
        server.release("GET /api/auth/me")
        _ = await reading.value
        XCTAssertFalse(session.serverIsBack)
    }

    func testAnotherProbeAskedDuringOneRunsOnceMoreAfterIt() async {
        let client = makeClient(server)
        let session = Session(client, Account(["id": "1", "username": "Ada"]), phoneTexts(), pocket: true)
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.hold("GET /api/auth/me")

        let first = Task { await session.readServer() }
        await until("the first account question") { self.server.lines.contains("GET /api/auth/me") }
        let second = Task { await session.readServer() }
        await Task.yield()
        await Task.yield()
        server.release("GET /api/auth/me")
        _ = await first.value
        _ = await second.value
        XCTAssertEqual(server.lines.filter { $0 == "GET /api/auth/me" }.count, 2)
    }

    func testACookieRenewedDuringVerificationKeepsTheVerifiedAnswer() async {
        store.kept["http://tv.test:8090"] = [Client.sessionCookie: "old"]
        let session = Session(makeClient(server, store: store), Account(["id": "1", "username": "Ada"]), phoneTexts(), pocket: true)
        server.on("GET /api/status", ["status": "ok", "version": "1"], cookies: ["stremio_offline_session=renewed"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        let answer = await session.readServer()
        guard case .verified(let info, let account) = answer else { return XCTFail("not verified: \(answer)") }
        XCTAssertEqual(info, ServerInfo(version: "1"))
        XCTAssertEqual(account, Account(["id": "1", "username": "Ada"]))
        XCTAssertTrue(session.serverIsBack)
    }

    func testA401ThatAlsoClearsTheCookieIsARefusal() async {
        store.kept["http://tv.test:8090"] = [Client.sessionCookie: "old"]
        let session = Session(makeClient(server, store: store), Account(["id": "1", "username": "Ada"]), phoneTexts(), pocket: true)
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401,
                  cookies: ["stremio_offline_session=; Max-Age=0"])
        let answer = await session.readServer()
        XCTAssertEqual(answer, .refused(ServerInfo(version: "1")))
        XCTAssertFalse(session.serverIsBack)
    }

    func testAProbeStopsAtItsLimitWhenTheStatusDoesNotAnswer() async {
        let session = Session(makeClient(server), Account(["id": "1", "username": "Ada"]), phoneTexts(), pocket: true)
        session.probeWait = .milliseconds(20)
        server.hold("GET /api/status")
        let answer = await session.readServer()
        XCTAssertEqual(answer, .failed)
        XCTAssertFalse(session.serverIsBack)
        server.release("GET /api/status")
    }

    func testTheFirstServerAnswerAfterAnOutageVerifiesTheAccountBeforeSync() async throws {
        let folder = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: folder) }
        let pocketStore = PocketStore(folder, server: "http://tv.test:8090", account: "1")
        var title = PocketTitle(path: "Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try pocketStore.prepare(title.id)
        try Data([1]).write(to: pocketStore.file(title))
        pocketStore.put(title)
        let client = makeClient(server)
        let keeper = PocketKeeper(client, pocketStore, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "1", "username": "Ada"]), phoneTexts(), keeper: keeper)
        await session.readServer()
        server.fail("GET /api/status")
        await session.readServer()
        await session.readServer()

        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.hold("GET /api/auth/me")
        server.forgetLog()
        let reading = Task { await session.readServer() }
        await until("account verified") { self.server.lines.contains("GET /api/auth/me") }
        XCTAssertFalse(server.lines.contains("GET /api/libraries"), "no sync before the account answers")
        server.release("GET /api/auth/me")
        _ = await reading.value
        await until("sync starts") { self.server.lines.contains("GET /api/libraries") }
        let me = server.lines.firstIndex(of: "GET /api/auth/me")
        let sync = server.lines.firstIndex(of: "GET /api/libraries")
        XCTAssertNotNil(me)
        XCTAssertNotNil(sync)
        if let me, let sync { XCTAssertLessThan(me, sync) }
    }

    private func connection(_ value: String) -> HTTPCookie {
        HTTPCookie(properties: [.name: Client.sessionCookie, .value: value, .domain: "tv.test", .path: "/"])!
    }

    private final class IdleCarrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
        func stop(_ id: String) {}
        func carried() async -> [String: Bool] { [:] }
    }
}
