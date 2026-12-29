import Foundation
import OfflineCore
import XCTest
@testable import OfflinePhone

@MainActor
final class PocketSyncTests: XCTestCase {
    private final class Box<Value>: @unchecked Sendable {
        var value: Value
        init(_ value: Value) { self.value = value }
    }

    private final class Carrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
        func stop(_ id: String) {}
        func carried() async -> [String: Bool] { [:] }
    }

    private final class Clock: @unchecked Sendable {
        var now = Date(timeIntervalSince1970: 1_800_000_000)
    }

    private var root: URL!

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func store() -> PocketStore {
        let store = PocketStore(root, server: "http://tv.test:8090", account: "ada-1")
        store.write("account", ["id": "ada-1", "username": "ada"])
        store.write("settings", ["uiLanguage": "en"])
        store.write("libraries", [])
        return store
    }

    private func keeper(_ store: PocketStore, _ server: FakeServer, clock: Clock) -> PocketKeeper {
        PocketKeeper(makeClient(server), store, carrier: Carrier(), look: { _ in nil }, room: { PocketKeeper.spare + 10_000 },
                     now: { clock.now })
    }

    private func allowComparison(_ server: FakeServer, account: JSON = ["id": "ada-1", "username": "ada"]) {
        server.on("GET /api/auth/me", account)
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("GET /api/languages", [])
        server.on("GET /api/views", [])
        server.on("POST /api/progress/offline", ["results": []])
    }

    func testACompletedComparisonRecordsItsTimeAndSurvivesANewKeeper() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        let keeper = keeper(store, server, clock: clock)

        XCTAssertEqual(keeper.network["synced"], .null)
        let met = await keeper.meet()
        XCTAssertTrue(met)

        let at = PocketServer.stamp(clock.now)
        XCTAssertEqual(store.read("synced"), ["at": .string(at)])
        XCTAssertEqual(keeper.network["synced"], .string(at))
        XCTAssertEqual(self.keeper(store, server, clock: clock).network["synced"], .string(at))
        keeper.retire()
    }

    func testAnAwayAnswerHalfwayLeavesTheFormerTime() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        server.fail("GET /api/languages")
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()

        XCTAssertEqual(store.read("synced")["at"], "former")
        XCTAssertEqual(keeper.network["synced"], "former")
        keeper.retire()
    }

    func testAServerThatBreaksHalfwayLeavesTheFormerTime() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        server.on("GET /api/languages", ["error": "busy"], status: 503)
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()

        XCTAssertEqual(store.read("synced")["at"], "former")
        keeper.retire()
    }

    private func ready(_ store: PocketStore) throws {
        var title = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "Films/Film.mp4", "label": "Film"]]
        title.state = .ready
        _ = try store.prepare(title.id)
        try Data(count: 1).write(to: store.file(title))
        store.put(title)
    }

    func testASessionThatEndsHalfwayLeavesTheFormerTime() async throws {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        try ready(store)
        server.on("GET /api/progress/file:Films/Film.mp4", ["error": "expired", "messageKey": "err.sessionExpired"], status: 401)
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()

        XCTAssertTrue(server.lines.contains { $0.hasPrefix("GET /api/progress/") })
        XCTAssertEqual(store.read("synced")["at"], "former")
        keeper.retire()
    }

    func testAFilmWithoutASourceDoesNotStandInTheWayOfTheComparison() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        server.on("POST /api/device-source", ["error": "busy"], status: 503)
        let keeper = keeper(store, server, clock: clock)
        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt1", "videoId": "tt1", "title": "Film", "later": true]])

        _ = await keeper.meet()

        XCTAssertTrue(server.lines.contains("POST /api/device-source"))
        XCTAssertEqual(store.read("synced")["at"], .string(PocketServer.stamp(clock.now)))
        keeper.retire()
    }

    func testAFilmMatchedOnTheServerAfterItWasSavedIsKnownHereToo() async throws {
        let server = FakeServer(), store = store(), clock = Clock(), key = "file:Films/Film.mp4"
        allowComparison(server)
        try ready(store)
        var saved = store.titles[0]
        saved["about"] = [:]
        saved["identity"] = ["path": "Films/Film.mp4", "match": "none", "bound": .null]
        store.put(saved)
        let place: JSON = ["key": .string(key), "position": 40, "duration": 100, "updatedAt": "2026-01-02T00:00:00.000Z"]
        store.write("progress", .object([key: place]))
        server.on("GET /api/library/identity", ["path": "Films/Film.mp4", "match": "none", "bound": .null])
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()
        XCTAssertNil(store.titles.first?.subject)
        let asked = { server.lines.filter { $0.hasPrefix("GET /api/library/identity") }.count }
        XCTAssertEqual(asked(), 1)
        _ = await keeper.meet()
        XCTAssertEqual(asked(), 1, "not at every comparison")

        server.on("GET /api/library/identity", ["path": "Films/Film.mp4", "match": "matched", "bound": ["type": "movie", "id": "tt1"]])
        clock.now += 3600
        _ = await keeper.meet()

        XCTAssertEqual(store.titles.first?.subject?.id, "tt1")
        XCTAssertEqual(keeper.listed.items.first?["titleId"], "tt1", "the pages learn it")
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 40)
        clock.now += 3600
        _ = await keeper.meet()
        XCTAssertEqual(asked(), 2, "a film that is known is not asked for again")
        keeper.retire()
    }

    func testAFilmMatchedLaterKeepsTheNewerOfTwoPlaces() async throws {
        for (at, kept) in [("2026-01-03T00:00:00.000Z", 40.0), ("2026-01-01T00:00:00.000Z", 10.0)] {
            let server = FakeServer(), store = store()
            allowComparison(server)
            try ready(store)
            var saved = store.titles[0]
            saved["about"] = [:]
            saved["identity"] = ["path": "Films/Film.mp4", "match": "none", "bound": .null]
            store.put(saved)
            store.write("progress", ["file:Films/Film.mp4": ["position": 40, "duration": 100, "updatedAt": .string(at)],
                                     "movie:tt1": ["position": 10, "duration": 100, "updatedAt": "2026-01-02T00:00:00.000Z"]])
            server.on("GET /api/library/identity", ["path": "Films/Film.mp4", "match": "matched", "bound": ["type": "movie", "id": "tt1"]])
            let keeper = keeper(store, server, clock: Clock())

            _ = await keeper.meet()

            XCTAssertEqual(store.read("progress")["movie:tt1"]["position"].double, kept)
            XCTAssertTrue(store.read("progress")["file:Films/Film.mp4"].isNull)
            keeper.retire()
        }
    }

    func testAFilmTheServerCannotTellAboutIsNotAskedForAtEveryComparison() async throws {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        try ready(store)
        var saved = store.titles[0]
        saved["about"] = [:]
        saved["identity"] = ["path": "Films/Film.mp4", "match": "none", "bound": .null]
        store.put(saved)
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()
        _ = await keeper.meet()

        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/library/identity") }.count, 1)
        keeper.retire()
    }

    func testWhoWatchesTheNetworkHearsOfANewComparison() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        let keeper = keeper(store, server, clock: clock)
        let heard = Box(0)
        withObservationTracking { _ = keeper.synced } onChange: { heard.value += 1 }

        _ = await keeper.meet()

        XCTAssertEqual(heard.value, 1)
        XCTAssertEqual(keeper.network["synced"], keeper.synced)
        keeper.retire()
    }

    func testARefusedSessionWritesNoComparison() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        server.on("GET /api/auth/me", ["error": "expired", "messageKey": "err.sessionExpired"], status: 401)
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()

        XCTAssertEqual(store.read("synced")["at"], "former")
        keeper.retire()
    }

    func testAForeignAccountWritesNoComparison() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        server.on("GET /api/auth/me", ["id": "bob-1", "username": "bob"])
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()

        XCTAssertEqual(store.read("synced")["at"], "former")
        keeper.retire()
    }

    func testEventsStillWaitingBlockTheComparison() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        store.write("events", [["id": "event-1", "kind": "progress", "key": "movie:tt1",
                                "at": "2026-01-01T00:00:00.000Z", "body": [:]]])
        server.on("POST /api/progress/offline", ["error": "missing", "messageKey": "err.notFound"], status: 404)
        let keeper = keeper(store, server, clock: clock)

        _ = await keeper.meet()

        XCTAssertEqual(store.read("events").items.map { $0["id"] }, ["event-1"])
        XCTAssertEqual(store.read("synced")["at"], "former")
        keeper.retire()
    }

    func testAnEventArrivingAfterTheSendStillBlocksTheComparison() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])
        var title = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "Films/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        title.state = .ready
        store.put(title)
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("GET /api/progress/file:Films/Film.mp4", .null)
        server.hold("GET /api/progress/movie:tt1")
        let waitingAtMarks = Box(0)
        server.on("GET /api/watched/title/movie/tt1") { _ in
            waitingAtMarks.value = store.read("events").items.count
            return Reply(status: 404, body: Data(#"{"error":"missing","messageKey":"err.notFound"}"#.utf8))
        }
        let keeper = keeper(store, server, clock: clock)
        let meeting = Task { await keeper.meet() }
        await until("the place is being read") { server.lines.contains("GET /api/progress/movie:tt1") }
        store.write("events", [["id": "late", "kind": "progress", "key": "movie:tt1",
                                "at": "2026-01-02T00:00:00.000Z", "body": [:]]])
        server.release("GET /api/progress/movie:tt1")
        _ = await meeting.value

        XCTAssertEqual(store.read("events").items.map { $0["id"] }, ["late"])
        XCTAssertEqual(waitingAtMarks.value, 1)
        XCTAssertEqual(store.read("synced")["at"], "former")
        keeper.retire()
    }

    func testRemovingEverythingRemovesTheComparisonTime() async {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        store.write("synced", ["at": "former"])

        store.removeAll()

        XCTAssertTrue(store.read("synced").isNull)
        XCTAssertEqual(keeper(store, server, clock: clock).network["synced"], .null)
    }
}
