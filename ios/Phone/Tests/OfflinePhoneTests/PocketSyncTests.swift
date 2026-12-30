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

    private func twoFilms(_ store: PocketStore, _ server: FakeServer) {
        allowComparison(server)
        for id in ["tt1", "tt2"] {
            var title = PocketTitle(path: id + ".mp4", addedAt: "2026-01-01T00:00:00.000Z")
            title["trail"] = [["kind": "file", "titleType": "movie", "titleId": .string(id)]]
            title.state = .ready
            store.put(title)
        }
        server.on("POST /api/progress/batch", { request in
            let body = try! JSON(data: request.httpBody!)
            let items: [JSON] = body["keys"].items.map { ["key": $0, "progress": .null] }
            return Reply(body: JSON.object(["items": .array(items)]).data)
        })
    }

    func testArrivalReusesOnlyACompleteComparisonFromThisReturn() async {
        let server = FakeServer(), store = store()
        twoFilms(store, server)
        let phone = keeper(store, server, clock: Clock())
        let before = phone.completedComparisons
        server.on("POST /api/watched/batch", [:], status: 503)
        await phone.meet()
        XCTAssertEqual(phone.completedComparisons, before)
        server.on("POST /api/watched/batch", ["items": [
            ["type": "movie", "id": "tt1", "state": ["enabled": false]],
            ["type": "movie", "id": "tt2", "state": ["enabled": false]],
        ]])
        await phone.finishArrival(comparedBeforeProbe: before)
        XCTAssertEqual(phone.completedComparisons, before + 1)
        await phone.finishArrival(comparedBeforeProbe: before)
        XCTAssertEqual(server.bodies("POST /api/progress/batch").count, 2)
        XCTAssertEqual(server.bodies("POST /api/watched/batch").count, 2)
        await phone.finishArrival(comparedBeforeProbe: phone.completedComparisons)
        await phone.finishArrival(comparedBeforeProbe: nil)
        XCTAssertEqual(server.bodies("POST /api/watched/batch").count, 4)
    }

    func testPartialWatchedComparisonDoesNotAdvanceSyncOrEraseOldMarks() async {
        let server = FakeServer(), store = store()
        twoFilms(store, server)
        store.write("marks", ["movie:tt2": true])
        server.on("POST /api/watched/batch", ["items": [
            ["type": "movie", "id": "tt1", "state": ["enabled": true, "type": "movie", "id": "tt1", "watched": true]],
            ["type": "movie", "id": "tt2", "state": ["enabled": true, "type": "movie", "id": "tt3", "watched": false]],
        ]])
        let phone = keeper(store, server, clock: Clock())
        await phone.meet()
        XCTAssertEqual(store.read("marks"), ["movie:tt1": true, "movie:tt2": true])
        XCTAssertTrue(phone.network["synced"].isNull)
        server.on("POST /api/watched/batch", [:], status: 503)
        await phone.meet()
        XCTAssertEqual(server.bodies("POST /api/watched/batch").count, 2)
        XCTAssertFalse(server.lines.contains { $0.hasPrefix("GET /api/watched/title") })
        XCTAssertTrue(phone.network["synced"].isNull)
        XCTAssertEqual(store.titles.count, 2)
    }

    func testOldWatchedEndpointIsProbedOnceAndCleanupAlwaysChecksAgain() async {
        let server = FakeServer(), store = store()
        twoFilms(store, server)
        server.on("POST /api/watched/batch", [:], status: 404)
        for id in ["tt1", "tt2"] {
            server.on("GET /api/watched/title/movie/" + id, ["enabled": true, "watched": true])
        }
        let phone = keeper(store, server, clock: Clock())
        await phone.meet()
        await phone.meet()
        XCTAssertEqual(server.bodies("POST /api/watched/batch").count, 1)
        XCTAssertEqual(store.read("marks"), ["movie:tt1": true, "movie:tt2": true])
        server.on("GET /api/watched/title/movie/tt2", [:], status: 503)
        await phone.dropWatched(store.titles.map(\.id))
        XCTAssertEqual(store.titles.map(\.path), ["tt2.mp4"])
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
            store.write("asked", .null)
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

    private func readyUnknown(_ store: PocketStore) throws -> PocketTitle {
        try ready(store)
        var saved = store.titles[0]
        saved["about"] = [:]
        saved["identity"] = ["path": "Films/Film.mp4", "match": "none", "bound": .null]
        store.put(saved)
        return saved
    }

    private static let matched: JSON = ["path": "Films/Film.mp4", "match": "matched", "bound": ["type": "movie", "id": "tt1"]]

    func testAPlaceStaysReachableWhenTheRecordOfAMatchedFilmCannotBeWritten() async throws {
        let server = FakeServer(), store = store()
        allowComparison(server)
        let saved = try readyUnknown(store), folder = store.file(saved).deletingLastPathComponent().path(percentEncoded: false)
        store.write("progress", ["file:Films/Film.mp4": ["position": 40, "duration": 100, "updatedAt": "2026-01-02T00:00:00.000Z"]])
        server.on("GET /api/library/identity", Self.matched)
        try FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder)
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder) }
        let keeper = keeper(store, server, clock: Clock())

        _ = await keeper.meet()
        keeper.retire()

        for one in [store, PocketStore(root, server: "http://tv.test:8090", account: "ada-1")] {
            let key = try XCTUnwrap(one.titles.first).progressKey
            XCTAssertEqual(one.read("progress")[key]["position"], 40, key)
        }
    }

    func testAPlaceAskedForUnderTheFormerNameIsKeptUnderTheNewOne() async throws {
        let server = FakeServer(), store = store()
        allowComparison(server)
        var saved = try readyUnknown(store)
        let row: JSON = ["position": 40, "duration": 100, "updatedAt": "2026-01-02T00:00:00.000Z"], line = "GET /api/progress/file:Films/Film.mp4"
        server.on(line, row)
        server.on("GET /api/progress/movie:tt1", .null)
        server.hold(line)
        let keeper = keeper(store, server, clock: Clock())

        async let read: Void = keeper.refreshPlace("file:Films/Film.mp4")
        while !server.lines.contains(line) { await Task.yield() }
        saved["identity"] = Self.matched
        store.put(saved)
        server.release(line)
        await read

        XCTAssertEqual(store.read("progress").fields?.keys.sorted(), ["movie:tt1"])
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 40)
        keeper.retire()
    }

    func testAPlaceGoesAlongWhenOnlyTheLibraryTellsTheName() async throws {
        let server = FakeServer(), store = store()
        allowComparison(server)
        var saved = try readyUnknown(store)
        saved["about"] = .null
        store.put(saved)
        store.write("progress", ["file:Films/Film.mp4": ["position": 40, "duration": 100, "updatedAt": "2026-01-02T00:00:00.000Z"]])
        server.on("GET /api/library/browse") { request in
            let row: JSON = request.url!.absoluteString.contains("path=")
                ? ["kind": "file", "path": "Films/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"] : ["kind": "folder", "path": "Films", "name": "Films"]
            return Reply(status: 200, body: JSON.object(["items": [row], "total": 1]).data)
        }
        let keeper = keeper(store, server, clock: Clock())

        _ = await keeper.meet()

        XCTAssertEqual(store.titles.first?.progressKey, "movie:tt1")
        XCTAssertEqual(store.read("progress").fields?.keys.sorted(), ["movie:tt1"])
        keeper.retire()
    }

    func testEveryUnknownFilmHasItsTurnAlsoAfterTheAppStartsAgain() async throws {
        let server = FakeServer(), store = store(), clock = Clock()
        allowComparison(server)
        for number in 0..<25 {
            var title = PocketTitle(path: "Films/\(number).mp4", addedAt: "2026-01-01T00:00:\(10 + number).000Z")
            title["trail"] = [["kind": "file", "path": .string(title.path), "label": "Film"]]
            title["about"] = [:]
            title.state = .ready
            _ = try store.prepare(title.id)
            try Data(count: 1).write(to: store.file(title))
            store.put(title)
        }
        let asked = Box<Set<String>>([])
        server.on("GET /api/library/identity") { request in
            asked.value.insert(request.url!.absoluteString)
            return Reply(status: 200, body: JSON.object(["match": "none", "bound": .null]).data)
        }
        for _ in 0..<2 {
            let keeper = keeper(store, server, clock: clock)
            _ = await keeper.meet()
            keeper.retire()
            clock.now += 3600
        }
        XCTAssertEqual(asked.value.count, 25)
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
