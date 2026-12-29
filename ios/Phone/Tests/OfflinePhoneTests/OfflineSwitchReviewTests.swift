import Foundation
import OfflineCore
@testable import OfflinePhone
import XCTest

@MainActor final class OfflineSwitchReviewTests: XCTestCase {
    private let base = "http://tv.test:8090"
    private let server = FakeServer()
    private let store = MemoryStore()
    private var roots: [URL] = []

    override func setUp() {
        super.setUp()
        Words.use()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
    }

    override func tearDown() {
        for root in roots { try? FileManager.default.removeItem(at: root) }
        roots = []
        super.tearDown()
    }

    func testADoubtedReturnCannotArriveAfterMakeServerSession() async throws {
        let (made, pocket) = try await handDevice()
        server.forgetLog()
        server.hold("GET /api/settings")
        let leaving = Task { await made.leavePocket() }
        await until("server preferences asked") {
            self.server.lines.contains("GET /api/settings")
        }
        pocket.doubted()
        server.release("GET /api/settings")
        await leaving.value
        XCTAssertNil(made.arriving)
        guard case .inside(let shown) = made.place else { return XCTFail("lost the pocket") }
        XCTAssertTrue(shown === pocket)
    }

    func testARenewedCookieOfTheComingPageDoesNotDropIt() async throws {
        let (made, _) = try await handDevice()
        await made.leavePocket()
        guard let coming = made.arriving else { return XCTFail("no arrival") }
        coming.take(webCookies: [HTTPCookie(properties: [
            .name: Client.sessionCookie, .value: "renewed", .domain: "tv.test", .path: "/",
        ])!])
        XCTAssertTrue(made.arriving === coming)
        XCTAssertTrue(coming.inDoubt)
        await coming.webSaid(coming.account.name, id: "1")
        XCTAssertFalse(coming.inDoubt)
        made.arrived(coming)
        guard case .inside(let shown) = made.place else { return XCTFail("lost the page") }
        XCTAssertTrue(shown === coming)
    }

    func testAComingPageWithAnUnconfirmedCookieIsNotShown() async throws {
        let (made, device) = try await handDevice()
        await made.leavePocket()
        guard let coming = made.arriving else { return XCTFail("no arrival") }
        coming.take(webCookies: [HTTPCookie(properties: [
            .name: Client.sessionCookie, .value: "whose", .domain: "tv.test", .path: "/",
        ])!])
        made.arrived(coming)
        guard case .inside(let shown) = made.place else { return XCTFail("lost the page") }
        XCTAssertTrue(shown === device)
        XCTAssertNil(made.arriving)
    }

    func testACookieChangeDuringMakeServerSessionCancelsTheReturn() async throws {
        let (made, pocket) = try await handDevice()
        server.forgetLog()
        server.hold("GET /api/settings")
        let leaving = Task { await made.leavePocket() }
        await until("server preferences asked") {
            self.server.lines.contains("GET /api/settings")
        }
        let replacement = HTTPCookie(properties: [
            .name: Client.sessionCookie, .value: "other", .domain: "tv.test", .path: "/",
        ])!
        pocket.client.adopt(webCookies: [replacement])
        server.release("GET /api/settings")
        await leaving.value
        XCTAssertNil(made.arriving)
    }

    func testSignOutDuringMakeServerSessionCancelsTheReturn() async throws {
        let (made, _) = try await handDevice()
        server.forgetLog()
        server.hold("GET /api/settings")
        let leaving = Task { await made.leavePocket() }
        await until("server preferences asked") {
            self.server.lines.contains("GET /api/settings")
        }
        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        await made.signOut()
        server.release("GET /api/settings")
        await leaving.value
        XCTAssertNil(made.arriving)
        if case .inside = made.place { XCTFail("signing out kept a session") }
    }

    func testAnotherAccountWhileMakeServerSessionCannotReceiveTheOldReturn() async throws {
        let (made, _) = try await handDevice()
        server.forgetLog()
        server.hold("GET /api/settings")
        let leaving = Task { await made.leavePocket() }
        await until("server preferences asked") {
            self.server.lines.contains("GET /api/settings")
        }
        made.switched()
        server.release("GET /api/settings")
        await leaving.value
        await until("the replacement account opened") {
            if case .inside(let now) = made.place { return !now.pocket }
            return false
        }
        guard case .inside(let now) = made.place else { return XCTFail("no replacement session") }
        XCTAssertFalse(now.pocket)
        XCTAssertNil(made.arriving)
    }

    func testASecondTapOnlyCreatesOneReturn() async throws {
        let (made, _) = try await handDevice()
        server.forgetLog()
        server.hold("GET /api/settings")
        let first = Task { await made.leavePocket() }
        await until("first server page prepared") {
            self.server.lines.filter { $0 == "GET /api/settings" }.count == 1
        }
        let second = Task { await made.leavePocket() }
        try await Task.sleep(for: .milliseconds(20))
        server.release("GET /api/settings")
        await first.value
        await second.value
        XCTAssertNotNil(made.arriving, "\(server.lines)")
        XCTAssertFalse(made.arriving?.pocket ?? true)
    }

    func testASecondTapDuringTheProbeDoesNotStartAnotherProbe() async throws {
        let (made, _) = try await handDevice()
        server.forgetLog()
        server.hold("GET /api/auth/me")
        let first = Task { await made.leavePocket() }
        await until("probe under way") { self.server.lines.contains("GET /api/auth/me") }
        let before = server.lines.filter { $0 == "GET /api/auth/me" }.count
        await made.leavePocket()
        XCTAssertEqual(server.lines.filter { $0 == "GET /api/auth/me" }.count, before)
        server.release("GET /api/auth/me")
        await first.value
        XCTAssertNotNil(made.arriving)
    }

    func testLeavingOrChangingServerDuringAProbeCancelsItsReturn() async throws {
        for serverChange in [false, true] {
            let (made, _) = try await handDevice()
            server.forgetLog()
            server.hold("GET /api/auth/me")
            let leaving = Task { await made.leavePocket() }
            await until("probe under way") {
                self.server.lines.contains("GET /api/auth/me")
            }
            if serverChange { made.changeServer() } else { made.leaving() }
            server.release("GET /api/auth/me")
            await leaving.value
            XCTAssertNil(made.arriving)
        }
    }

    func testANewStepClearsARestartWaitingForAHeldPage() async throws {
        let (made, choices, original, _) = try await serverDevice()
        made.held(true)
        original.againNeedsPage = true
        original.again(false)
        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        await made.signOut()
        server.forgetLog()
        made.held(false)
        try await Task.sleep(for: .milliseconds(30))
        if case .inside = made.place { XCTFail("a signed-out restart was resumed") }
        XCTAssertFalse(server.lines.contains("GET /api/settings"))
        XCTAssertNil(choices["pocket"])
    }

    func testAVerifiedAnswerClearsARefusalWaitingForAHeldPage() async throws {
        let (made, _, original, _) = try await serverDevice()
        made.held(true)
        original.probed(.refused(ServerInfo(version: "1")))
        original.probed(.verified(ServerInfo(version: "1"), original.account))
        server.forgetLog()
        made.held(false)
        try await Task.sleep(for: .milliseconds(30))
        guard case .inside(let shown) = made.place else { return XCTFail("left the page") }
        XCTAssertTrue(shown === original)
        XCTAssertFalse(server.lines.contains("GET /api/status"))
    }

    func testSignOutClearsARefusalWaitingForAHeldPage() async throws {
        let (made, _, original, _) = try await serverDevice()
        made.held(true)
        original.probed(.refused(ServerInfo(version: "1")))
        server.on("POST /api/auth/logout", ["remaining": 1])
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        await made.signOut()
        server.forgetLog()
        made.held(false)
        try await Task.sleep(for: .milliseconds(30))
        if case .inside = made.place { XCTFail("a signed-out refusal opened a session") }
        XCTAssertFalse(server.lines.contains("GET /api/status"))
    }

    func testAFailedStartOpensTheDeviceWithoutWaitingForTheTimer() async throws {
        let (made, _, _) = try savedDevice()
        server.fail("GET /api/status")
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("waited instead of opening") }
        XCTAssertTrue(session.pocket)
    }

    func testAFailedAccountReadAlsoOpensTheDeviceAtOnce() async throws {
        let (made, _, _) = try savedDevice()
        made.patience = (.seconds(30), .seconds(30))
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.fail("GET /api/auth/me")
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("waited for the slow-server timer") }
        XCTAssertTrue(session.pocket)
    }

    func testAStartWithoutAPathAndWithoutFilmsEndsOnTheOfflinePage() async throws {
        store.kept[base] = [Client.sessionCookie: "a"]
        let made = Entrance(store: store, choices: MemoryChoices(["server": base]), language: "en") { [self] address in
            Client(address, transport: server, store: store)
        }
        server.fail("GET /api/status")
        server.hold("GET /api/status")
        server.on("GET /api/status") { _ in Thread.sleep(forTimeInterval: 0.05); throw ApiError.unreachable }
        let opening = Task { await made.open() }
        await until("the server was asked") { self.server.lines.contains("GET /api/status") }
        made.network(isThere: false)
        server.release("GET /api/status")
        await opening.value
        await until("the offline page") { if case .offline = made.place { true } else { false } }
    }

    func testTheFirstWordOfThePathDoesNotStartTheStartAgain() async throws {
        let (made, _, _) = try savedDevice()
        made.patience = (.milliseconds(150), .seconds(30))
        server.hold("GET /api/status")
        let opening = Task { await made.open() }
        await until("the server was asked") { self.server.lines.contains("GET /api/status") }
        made.network(isThere: true)
        await until("the device's films are open") { if case .inside(let session) = made.place { session.pocket } else { false } }
        XCTAssertLessThanOrEqual(server.lines.filter { $0 == "GET /api/auth/me" }.count, 0)
        XCTAssertLessThanOrEqual(server.lines.filter { $0 == "GET /api/status" }.count, 2, "one for the start, one for the way back")
        server.release("GET /api/status")
        await opening.value
    }

    func testARenewedCookieDoesNotStopTheStartFromOpeningTheDevice() async throws {
        let (made, _, _) = try savedDevice()
        made.patience = (.seconds(30), .seconds(30))
        server.on("GET /api/status", ["status": "ok", "version": "1"], cookies: ["\(Client.sessionCookie)=renewed; Path=/"])
        server.fail("GET /api/auth/me")
        await made.open()
        guard case .inside(let session) = made.place else { return XCTFail("stayed at the start") }
        XCTAssertTrue(session.pocket)
    }

    func testARestartWaitsForTheWholeTimeThePageIsHeld() async throws {
        let (made, _, original, _) = try await serverDevice()
        made.held(true)
        original.againNeedsPage = true
        original.again(false)
        made.held(true)
        made.network(isThere: false)
        made.network(isThere: true)
        made.held(false)
        await until("the pages started over") {
            if case .inside(let now) = made.place { return now !== original && !now.pocket }
            return false
        }
    }

    func testAnotherAccountsCookieWhileThePagesStartOverIsNotTakenForTheOldAccount() async throws {
        let (made, choices, original, _) = try await serverDevice()
        server.forgetLog()
        server.hold("GET /api/settings")
        original.againNeedsPage = true
        original.again(false)
        await until("the settings were asked") { self.server.lines.contains("GET /api/settings") }
        original.client.adopt(webCookies: [HTTPCookie(properties: [
            .name: Client.sessionCookie, .value: "other", .domain: "tv.test", .path: "/",
        ])!])
        server.on("GET /api/auth/me", ["id": "2", "username": "Bob"])
        server.release("GET /api/settings")
        await until("somebody is in") { if case .inside = made.place { true } else { false } }
        guard case .inside(let now) = made.place else { return }
        XCTAssertEqual(now.account.name, "Bob")
        XCTAssertEqual(choices["pocket"], "2")
    }

    func testAMissingPathSaidAgainAfterTheBackgroundGoesOffline() async throws {
        let (made, _, _, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.network(isThere: false)
        made.active(false)
        made.active(true)
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertNil(made.arriving, "nothing was observed since the app is back")
        made.network(isThere: false)
        await until("the device's page") { made.arriving?.pocket == true }
    }

    func testAnEverydayProbeEndsAfterItsLimit() async throws {
        let (_, _, original, _) = try await serverDevice()
        original.probeWait = .milliseconds(30)
        server.hold("GET /api/status")
        let answer = await original.readServer()
        XCTAssertEqual(answer, .failed)
        server.release("GET /api/status")
    }

    func testAMovementWhileTheNewPageComesWins() async throws {
        let (made, _, original, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.moved(to: PagePlace(view: .home), in: original)
        await made.openPocket()
        guard let first = made.arriving else { return XCTFail("no arrival") }
        made.moved(to: PagePlace(view: .home), in: original)
        XCTAssertTrue(made.arriving === first, "the same place is no movement")
        made.moved(to: PagePlace(view: .library), in: original)
        await until("another arrival") { made.arriving != nil && made.arriving !== first }
        XCTAssertEqual(made.arrivingQuery, "?open=library")
    }

    func testAPlaceSaidBeforeTheArrivalIsNoMovement() async throws {
        let (made, _, original, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        let left = PagePlace(view: .favorites, filter: "series")
        made.moved(to: left, in: original)
        await made.openPocket()
        guard let device = made.arriving else { return XCTFail("no arrival") }
        made.moved(to: PagePlace(view: .home), in: device)
        made.arrived(device)
        made.network(isThere: true)
        await until("the way back is offered") { device.serverIsBack }
        await made.leavePocket()
        XCTAssertEqual(made.arrivingQuery, WebAddress.query(left))
    }

    func testAMovementWhileTheReturnIsBeingPreparedIsKept() async throws {
        let (made, _, original, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.moved(to: PagePlace(view: .favorites), in: original)
        await made.openPocket()
        guard let device = made.arriving else { return XCTFail("no arrival") }
        made.moved(to: PagePlace(view: .home), in: device)
        made.arrived(device)
        made.network(isThere: true)
        await until("the way back is offered") { device.serverIsBack }
        server.forgetLog()
        server.hold("GET /api/settings")
        let leaving = Task { await made.leavePocket() }
        await until("the server's page is being prepared") { self.server.lines.contains("GET /api/settings") }
        made.moved(to: PagePlace(view: .library), in: device)
        server.release("GET /api/settings")
        await leaving.value
        XCTAssertEqual(made.arrivingQuery, "?open=library")
    }

    func testARefusalHeardDuringAFilmOutlivesAFailedQuestion() async throws {
        let (made, device, _) = try await automaticDevice()
        made.held(true)
        made.network(isThere: true)
        server.on("GET /api/auth/me", ["id": "2", "username": "Eve"])
        _ = await device.readServer()
        server.fail("GET /api/status")
        _ = await device.readServer()
        made.held(false)
        await until("the device's pages closed") {
            if case .inside(let shown) = made.place { return shown !== device && !shown.pocket }
            return true
        }
        try? await Task.sleep(for: .milliseconds(50))
        if case .inside(let shown) = made.place { XCTAssertFalse(shown.pocket) }
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
    }

    func testAnAccountTheServerKnowsAgainKeepsItsFilms() async throws {
        let (made, choices, original, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.held(true)
        original.doubted()
        server.fail("GET /api/status")
        _ = await original.readServer()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "2", "username": "Eve"])
        _ = await original.readServer()
        XCTAssertNil(choices["pocket"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.fail("GET /api/status")
        _ = await original.readServer()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        _ = await original.readServer()
        XCTAssertEqual(choices["pocket"], "1")
    }

    func testTheLastRemovedFilmDoesNotShutTheWayBack() async throws {
        let (made, device) = try await handDevice()
        device.keeper?.store.removeAll()
        await made.leavePocket()
        XCTAssertNotNil(made.arriving)
    }

    func testAChangeIsNotFinishedWhileTheAppSleeps() async throws {
        let (made, device) = try await handDevice()
        await made.leavePocket()
        guard let coming = made.arriving else { return XCTFail("no arrival") }
        made.active(false)
        made.arrived(coming)
        guard case .inside(let shown) = made.place else { return XCTFail("lost the page") }
        XCTAssertTrue(shown === device)
        made.active(true)
        await until("the return starts anew") { made.arriving != nil }
    }

    func testAFailedDevicePageIsTriedAgainWithoutANetwork() async throws {
        let (made, _, _, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.retryPatience = .milliseconds(80)
        made.network(isThere: false)
        await until("the device's page comes", 4) { made.arriving != nil }
        guard let first = made.arriving else { return }
        made.failed(first)
        XCTAssertNil(made.arriving)
        await until("it comes again") { made.arriving != nil }
    }

    func testAShownServerPageKeepsHearingOfCookiesAfterAGivenUpChange() async throws {
        let (made, _, original, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        var heard = 0
        original.cookiesChanged = { heard += 1 }
        await made.openPocket()
        XCTAssertNotNil(made.arriving)
        made.held(true)
        XCTAssertNil(made.arriving)
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"], cookies: ["\(Client.sessionCookie)=renewed; Path=/"])
        _ = try await original.client.me()
        await until("the page hears of the cookie") { heard == 1 }
    }

    func testAPatientStartAlsoFallsBackToTheDeviceOnFailure() async throws {
        let (made, _, _) = try savedDevice()
        server.fail("GET /api/status")
        await made.open(patient: true)
        guard case .inside(let session) = made.place else { return XCTFail("ended on the offline page") }
        XCTAssertTrue(session.pocket)
    }

    func testGoingOfflineByHandUsesTheLastPlaceAfterAReturn() async throws {
        let (made, _, original, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore, identity: "tt1")
        let before = PagePlace(view: .favorites, title: .init(type: "movie", id: "tt1"))
        made.moved(to: before)
        await made.openPocket()
        guard let pocket = made.arriving else { return XCTFail("no pocket") }
        made.arrived(pocket)
        await made.leavePocket()
        guard let returned = made.arriving else { return XCTFail("no return") }
        made.arrived(returned)

        let first = PagePlace(view: .home)
        made.moved(to: first)
        await made.openPocket()
        guard let again = made.arriving else { return XCTFail("no second pocket") }
        made.arrived(again)
        await made.leavePocket()
        XCTAssertEqual(made.arrivingQuery, WebAddress.query(first))
        XCTAssertTrue(original.client.signedIn)
    }

    func testAnArrivalSaysWhetherItWasTheAppsOwnChoice() async throws {
        let (automatic, _, _) = try await automaticDevice()
        XCTAssertTrue(automatic.arrivedByItself)

        let (made, _, _, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        await made.openPocket()
        guard let arriving = made.arriving else { return XCTFail("no device arrival") }
        made.arrived(arriving)
        XCTAssertFalse(made.arrivedByItself)
    }

    func testTheSameMissingPathNotificationDoesNotDropAnArrival() async throws {
        let (made, _, _, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.network(isThere: false)
        await made.openPocket()
        guard let arriving = made.arriving else { return XCTFail("no device arrival") }
        made.network(isThere: false)
        XCTAssertTrue(made.arriving === arriving)
    }

    func testARepeatedPathNotificationInvalidatesTheOldProbeAndAsksAgain() async throws {
        let (made, pocket) = try await handDevice()
        server.forgetLog()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        server.hold("GET /api/auth/me")
        made.network(isThere: true)
        await until("old probe held") { self.server.lines.contains("GET /api/auth/me") }
        server.on("GET /api/auth/me", ["id": "2", "username": "Ben"])
        made.network(isThere: true)
        server.release("GET /api/auth/me")
        await until("the other account replaces the old answer") {
            if case .inside(let now) = made.place { return !now.pocket && now.account.raw["id"].text == "2" }
            return false
        }
        XCTAssertNotEqual(pocket.account.raw["id"].text, "2")
        XCTAssertGreaterThanOrEqual(server.lines.filter { $0 == "GET /api/auth/me" }.count, 2)
    }

    func testOfflineChoiceForAnotherOwnerOrServerIsNotUsed() async throws {
        let (made, choices, _) = try savedDevice()
        let savedChoice: JSON = ["server": .string(base), "owner": "1"]
        choices["offline-by-hand"] = String(decoding: savedChoice.data, as: UTF8.self)
        choices["pocket"] = "2"
        server.on("GET /api/auth/me", ["id": "2", "username": "Ben"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
        await made.open()
        guard case .inside(let session) = made.place else {
            return XCTFail("did not sign in the actual owner")
        }
        XCTAssertFalse(session.pocket)

        let otherRoot = newRoot()
        let otherStore = PocketStore(otherRoot, server: "http://other:8090", account: "1")
        otherStore.write("account", ["id": "1", "username": "Ada"])
        try addFilm(to: otherStore)
        let otherChoices = MemoryChoices(["server": "http://other:8090", "pocket": "1"])
        otherChoices["offline-by-hand"] = String(decoding: savedChoice.data, as: UTF8.self)
        let other = Entrance(store: store, choices: otherChoices, language: "en", pockets: pocketFactory(otherRoot)) { [self] address in
            Client(address, transport: server, store: store)
        }
        store.kept["http://other:8090"] = [Client.sessionCookie: "other"]
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        await other.open()
        guard case .inside(let session) = other.place else { return XCTFail("other server did not open") }
        XCTAssertFalse(session.pocket)
    }

    func testRefusalsThroughTheEntranceWorkForAutomaticAndHandChanges() async throws {
        enum Outcome { case signedOut, another, child, unfinished }
        for automatic in [true, false] {
            for outcome in [Outcome.signedOut, .another, .child, .unfinished] {
                let shown: Entrance
                if automatic { (shown, _, _) = try await automaticDevice() }
                else { (shown, _) = try await handDevice() }
                server.on("GET /api/settings", ["uiLanguage": "en"])
                server.on("GET /api/profiles", ["profiles": [], "canAdd": true, "canSignOut": true, "canRemove": true])
                switch outcome {
                case .signedOut:
                    server.on("GET /api/auth/me", ["messageKey": "err.notSignedIn"], status: 401,
                              cookies: ["stremio_offline_session=; Max-Age=0"])
                case .another:
                    server.on("GET /api/auth/me", ["id": "2", "username": "Ben"])
                case .child:
                    server.on("GET /api/auth/me", ["id": "1", "username": "Ada", "child": true])
                case .unfinished:
                    server.on("GET /api/auth/me", ["id": "1", "username": "Ada", "mustChangePassword": true])
                }
                shown.network(isThere: true)
                switch outcome {
                case .signedOut:
                    await until("signed in page, automatic \(automatic)") { if case .signIn = shown.place { return true } else { return false } }
                case .another:
                    await until("other account, automatic \(automatic)") {
                        if case .inside(let now) = shown.place { return !now.pocket && now.account.raw["id"].text == "2" }
                        return false
                    }
                case .child:
                    await until("child account, automatic \(automatic)") {
                        if case .inside(let now) = shown.place { return !now.pocket && now.account.isChild }
                        return false
                    }
                case .unfinished:
                    await until("unfinished account, automatic \(automatic)") { if case .password = shown.place { return true } else { return false } }
                }
            }
        }
    }

    func testHotelAndFailedAccountReadsLeaveTheDevicePageUntouched() async throws {
        for automatic in [true, false] {
            for hotel in [true, false] {
                let made: Entrance
                let original: Session
                if automatic {
                    let setup = try await automaticDevice()
                    (made, original, _) = setup
                } else {
                    (made, original) = try await handDevice()
                }
                server.forgetLog()
                server.on("GET /api/status", ["status": "ok", "version": "1"])
                if hotel {
                    server.on("GET /api/status") { _ in Reply(body: Data("<html>Welcome</html>".utf8)) }
                } else {
                    server.on("GET /api/auth/me") { _ in throw ApiError.unreachable }
                }
                made.network(isThere: true)
                await until("probe answered") { !self.server.lines.isEmpty }
                try await Task.sleep(for: .milliseconds(30))
                guard case .inside(let shown) = made.place else { return XCTFail("left the page") }
                XCTAssertTrue(shown === original)
            }
        }
    }

    private func serverDevice() async throws -> (Entrance, MemoryChoices, Session, PocketStore) {
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        let (made, choices, original, pocketStore) = try await openedDevice(withServer: true)
        return (made, choices, original, pocketStore)
    }

    private func handDevice() async throws -> (Entrance, Session) {
        server.on("GET /api/status", ["status": "ok", "version": "1"])
        let (made, _, _, pocketStore) = try await serverDevice()
        try addFilm(to: pocketStore)
        made.network(isThere: false)
        await made.openPocket()
        guard let arriving = made.arriving else {
            XCTFail("no device arrival")
            throw ReviewError.missing
        }
        made.arrived(arriving)
        made.network(isThere: true)
        await until("device page verified") { arriving.serverIsBack }
        _ = await arriving.keeper?.meet()
        try? await Task.sleep(for: .milliseconds(20))
        return (made, arriving)
    }

    private func automaticDevice() async throws -> (Entrance, Session, PocketStore) {
        let (made, _, pocketStore) = try savedDevice()
        saved("a")
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        made.network(isThere: false)
        let opening = Task { await made.open() }
        await until("device opened") { if case .inside = made.place { return true } else { return false } }
        await opening.value
        guard case .inside(let session) = made.place else {
            XCTFail("not in the device")
            throw ReviewError.missing
        }
        return (made, session, pocketStore)
    }

    private func savedDevice() throws -> (Entrance, MemoryChoices, PocketStore) {
        let root = newRoot()
        let pocketStore = PocketStore(root, server: base, account: "1")
        pocketStore.write("account", ["id": "1", "username": "Ada"])
        try addFilm(to: pocketStore)
        let choices = MemoryChoices(["server": base, "pocket": "1"])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: pocketFactory(root)) { [self] address in
            Client(address, transport: server, store: store)
        }
        saved("a")
        return (made, choices, pocketStore)
    }

    private func openedDevice(withServer: Bool) async throws -> (Entrance, MemoryChoices, Session, PocketStore) {
        let root = newRoot()
        var madeKeeper: PocketKeeper?
        let choices = MemoryChoices(["server": base])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            let keeper = PocketKeeper(client, PocketStore(root, server: client.address.base, account: account),
                                      carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
            madeKeeper = keeper
            return keeper
        }, make: { [self] address in
            Client(address, transport: server, store: store)
        })
        if withServer {
            saved("a")
            server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
            server.on("GET /api/settings", ["uiLanguage": "en"])
            await made.open()
        }
        guard case .inside(let original) = made.place, let keeper = madeKeeper else {
            XCTFail("not signed in")
            throw ReviewError.missing
        }
        return (made, choices, original, keeper.store)
    }

    private func pocketFactory(_ root: URL) -> ((Client, String) -> PocketKeeper) {
        { client, account in
            PocketKeeper(client, PocketStore(root, server: client.address.base, account: account),
                         carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        }
    }

    private func addFilm(to pocketStore: PocketStore, identity: String? = nil) throws {
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [
            ["kind": "folder", "path": "Films"],
            ["kind": "file", "path": "Films/Sintel.mp4", "titleType": identity == nil ? .null : "movie",
             "titleId": identity.map(JSON.string) ?? .null],
        ]
        title.state = .ready
        _ = try pocketStore.prepare(title.id)
        try Data([1]).write(to: pocketStore.file(title))
        pocketStore.put(title)
    }

    private func saved(_ session: String, device: String = "d1") {
        store.kept[base] = [Client.sessionCookie: session, Client.deviceCookie: device]
    }

    private func newRoot() -> URL {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        roots.append(root)
        return root
    }

    private enum ReviewError: Error { case missing }

    private final class IdleCarrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
        func stop(_ id: String) {}
        func carried() async -> [String: Bool] { [:] }
    }
}
