import Foundation
import OfflineCore
@testable import OfflinePhone
import XCTest

final class PocketSnapshotTests: XCTestCase {
    private var root: URL!
    private var store: PocketStore!
    private var server: PocketServer!
    private let clock = Clock()

    final class Clock: @unchecked Sendable {
        private let lock = NSLock()
        private var value = Date(timeIntervalSince1970: 1_800_000_000)

        var now: Date {
            get { lock.withLock { value } }
            set { lock.withLock { value = newValue } }
        }

        func tick(_ seconds: TimeInterval = 60) {
            lock.withLock { value += seconds }
        }
    }

    final class Tally: @unchecked Sendable {
        private let lock = NSLock()
        private var value = 0

        var next: Int { lock.withLock { value += 1; return value } }
        var count: Int { lock.withLock { value } }
        var current: Int {
            get { lock.withLock { value } }
            set { lock.withLock { value = newValue } }
        }
    }

    override func setUp() {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        store = PocketStore(root, server: "http://home.test:8080", account: "ada")
        store.write("account", ["id": "user_ada", "username": "ada", "child": false])
        server = PocketServer(store, version: "1", now: { [clock] in clock.now })
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    func testOfflineChangesSurviveRestartAndServerWinsOnConflict() async throws {
        let version = JSON.string(String(repeating: "a", count: 64))
        let newer = JSON.string(String(repeating: "b", count: 64))
        let film = favorite("tt9", "Film")
        store.write("copy-favorites", ["at": "now", "revision": version, "items": [film]])
        store.write("copy-lists", ["at": "now", "lists": [listSummary("lst_1", "List")],
                                   "items": ["lst_1": ["at": "now", "revision": version, "items": []]]])
        let remove: JSON = ["id": "favorites", "revision": version, "before": true, "wanted": false]
        let add: JSON = ["id": "lst_1", "revision": version, "before": false, "wanted": true]
        let edits = PocketMembership(store: store)
        XCTAssertEqual(edits.answer(film.with("changes", [remove, add])).status, 200)
        XCTAssertEqual(read("/api/favorites")["total"], 0)
        XCTAssertEqual(read("/api/lists/lst_1")["items"].items.first?["id"], "tt9")
        let reopened = PocketStore(root, server: "http://home.test:8080", account: "ada")
        XCTAssertEqual(PocketMembership(store: reopened).pending.count, 2)
        XCTAssertEqual(edits.answer(film.with("changes", [remove])).status, 404)
        let remote = FakeServer(), snapshots = PocketSnapshots(reopened)
        remote.on("POST /api/watchlist/offline", [:], status: 503)
        remote.on("POST /api/lists/lst_1/offline", ["applied": true])
        await snapshots.refresh(makeClient(remote))
        XCTAssertEqual(PocketMembership(store: reopened).pending.count, 2)
        remote.on("POST /api/watchlist/offline", ["applied": false])
        remote.on("GET /api/favorites", ["items": [film], "total": 1, "membershipRevision": newer])
        remote.on("GET /api/lists", ["available": true, "lists": [listSummary("lst_1", "List")]])
        remote.on("GET /api/lists/lst_1", [:], status: 503)
        await snapshots.refresh(makeClient(remote))
        let waiting = PocketMembership(store: reopened)
        XCTAssertEqual(Set(waiting.pending.keys), ["lst_1"])
        XCTAssertEqual(waiting.rows("lst_1")["items"].items.first?["id"], "tt9")
        remote.on("POST /api/lists/lst_1/offline", ["applied": false])
        remote.on("GET /api/lists/lst_1", ["list": listSummary("lst_1", "List"), "items": [listItem("movie", "tt9", "Film")],
                                          "total": 1, "membershipRevision": newer])
        await snapshots.refresh(makeClient(remote))
        XCTAssertTrue(PocketMembership(store: reopened).pending.isEmpty)
        XCTAssertEqual(reopened.read("copy-favorites")["items"].items.count, 1)
        XCTAssertTrue(reopened.read("membership-conflict").isTrue)
        XCTAssertEqual(remote.bodies("POST /api/watchlist/offline").last?["edits"].items.count, 1)
    }

    func testOfflineEditUndoCancelsTheWriteAndChildCannotQueue() {
        let version = JSON.string(String(repeating: "a", count: 64))
        let edits = PocketMembership(store: store), film = favorite("tt9", "Film")
        let change: JSON = ["id": "favorites", "revision": version, "before": false, "wanted": true]
        let add = film.with("changes", [change])
        XCTAssertEqual(edits.answer(add).status, 404)
        store.write("copy-favorites", ["at": "now", "revision": version, "items": []])
        XCTAssertTrue(store.beginMembershipSync())
        XCTAssertEqual(edits.answer(add).status, 409)
        XCTAssertTrue(edits.pending.isEmpty)
        store.finishMembershipSync()
        XCTAssertEqual(edits.answer(add).status, 200)
        XCTAssertEqual(edits.answer(film.with("changes", [change.with("before", true).with("wanted", false)])).status, 200)
        XCTAssertTrue(edits.pending.isEmpty)
        store.write("account", ["child": true])
        XCTAssertEqual(edits.answer(add).status, 404)
        XCTAssertTrue(edits.pending.isEmpty)
    }

    func testFavoritesAreCopiedAcrossPagesAndWrittenOnlyAfterTheLastPage() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let rows = (0..<121).map { favorite("tt\($0)", "Title \($0)") }
        server.on("GET /api/favorites") { request in
            let skip = self.query(request, "skip") ?? 0
            let limit = self.query(request, "limit") ?? 60
            let page = Array(rows.dropFirst(skip).prefix(limit))
            return self.reply(["items": .array(page), "total": .number(Double(rows.count)), "pending": false])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })

        await snapshots.refresh(client, force: true)

        let copy = store.read("copy-favorites")
        XCTAssertEqual(copy["at"].string, PocketServer.stamp(clock.now))
        XCTAssertEqual(copy["items"].items.count, 121)
        let skips = server.lines.filter { $0.hasPrefix("GET /api/favorites") }.compactMap { line -> Int? in
            let path = String(line.dropFirst("GET ".count))
            return URLComponents(string: "http://home.test" + path)?.queryItems?.first { $0.name == "skip" }.flatMap { Int($0.value ?? "") }
        }
        XCTAssertEqual(skips, [0, 120])
    }

    func testAFailureOnTheSecondPageLeavesTheOldFavoritesCopy() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let rows = (0..<121).map { favorite("tt\($0)", "Title \($0)") }
        server.on("GET /api/favorites") { request in
            let skip = self.query(request, "skip") ?? 0
            let limit = self.query(request, "limit") ?? 60
            return self.reply(["items": .array(Array(rows.dropFirst(skip).prefix(limit))), "total": 121, "pending": false])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        await snapshots.refresh(client, force: true)
        let before = store.read("copy-favorites")
        XCTAssertEqual(before["items"].items.count, 121)

        clock.tick()
        server.on("GET /api/favorites") { request in
            if (self.query(request, "skip") ?? 0) > 0 { return Reply(status: 500, body: Data(#"{"error":"no"}"#.utf8)) }
            return self.reply(["items": .array(Array(rows.prefix(120))), "total": 121, "pending": false])
        }
        await snapshots.refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites"), before)
    }

    func testACompleteEmptyAnswerClearsTheCopyButAPendingEmptyOneDoesNot() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let calls = Tally()
        server.on("GET /api/favorites") { _ in
            if calls.next == 1 {
                return self.reply(["items": [self.favorite("tt1", "One")], "total": 1, "pending": false])
            }
            if calls.count == 2 {
                return self.reply(["items": [], "total": 0, "pending": true])
            }
            return self.reply(["items": [], "total": 0, "pending": false])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        await snapshots.refresh(client, force: true)
        let before = store.read("copy-favorites")

        clock.tick()
        await snapshots.refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites"), before)

        clock.tick()
        await snapshots.refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites")["items"], [])
        XCTAssertEqual(store.read("copy-favorites")["at"].string, PocketServer.stamp(clock.now))
    }

    func testChangingTotalRestartsOnceAndOnlyTheSecondChangeGivesUp() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let rows = (0..<120).map { favorite("tt\($0)", "Title \($0)") }
        let round = Tally()
        server.on("GET /api/favorites") { request in
            let skip = self.query(request, "skip") ?? 0
            let current = round.next
            if skip == 0 {
                let total = current <= 2 ? 121 : 122
                return self.reply(["items": .array(rows), "total": .number(Double(total)), "pending": false])
            }
            let total = current <= 2 ? 122 : 123
            return self.reply(["items": [self.favorite("last", "Last")], "total": .number(Double(total)), "pending": false])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })

        await snapshots.refresh(client, force: true)

        XCTAssertTrue(store.read("copy-favorites").isNull, "a second change during the restart gives up without replacing the copy")
    }

    func testListsKeepFormerItemsForOneFailedListAndDropListsNoLongerSummary() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let lists = Tally()
        let first = listSummary("lst_1", "First")
        let second = listSummary("lst_2", "Second")
        let item1 = listItem("movie", "tt1", "One")
        let item2 = listItem("series", "tt2", "Two")
        server.on("GET /api/lists") { _ in
            let current = lists.next
            let names = current == 1 ? ["First", "Second"] : current == 2 ? ["First again", "Second again"] : ["Only"]
            let ids = current == 3 ? ["lst_1"] : ["lst_1", "lst_2"]
            return self.reply(["lists": .array(zip(ids, names).map { self.listSummary($0, $1) }),
                               "available": true, "mdblist": false, "tmdb": false])
        }
        let many = (0..<200).map { listItem("movie", "new\($0)", "New \($0)") }
        server.on("GET /api/lists/lst_1") { request in
            if lists.count > 1 {
                return self.reply(["list": self.listSummary("lst_1", "First again"),
                                   "items": [self.listItem("movie", "changed", "Changed")], "total": 1])
            }
            return self.reply(["list": first, "items": [item1], "total": 1])
        }
        server.on("GET /api/lists/lst_2") { request in
            if lists.count > 1 {
                let offset = self.query(request, "offset") ?? 0
                if offset > 0 { return Reply(status: 500, body: Data(#"{"error":"no"}"#.utf8)) }
                return self.reply(["list": self.listSummary("lst_2", "Second again"), "items": .array(many), "total": 201])
            }
            return self.reply(["list": second, "items": [item2], "total": 1])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        await snapshots.refresh(client, force: true)
        let oldSecond = store.read("copy-lists")["items"]["lst_2"]
        XCTAssertEqual(oldSecond["items"].items, [item2])

        clock.tick()
        await snapshots.refresh(client, force: true)
        let copy = store.read("copy-lists")
        XCTAssertEqual(copy["lists"].items.map { $0["name"].string }, ["First again", "Second again"])
        XCTAssertEqual(copy["items"]["lst_1"]["items"].items, [listItem("movie", "changed", "Changed")])
        XCTAssertEqual(copy["items"]["lst_2"], oldSecond)

        clock.tick()
        await snapshots.refresh(client, force: true)
        XCTAssertNil(store.read("copy-lists")["items"].fields?["lst_2"])
    }

    func testAListsTotalChangingTwiceKeepsItsFormerItems() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let summary = listSummary("lst_1", "List")
        let old = listItem("movie", "old", "Old")
        server.on("GET /api/lists") { _ in
            self.reply(["lists": [summary], "available": true, "mdblist": false, "tmdb": false])
        }
        server.on("GET /api/lists/lst_1") { _ in self.reply(["list": summary, "items": [old], "total": 1]) }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        await snapshots.refresh(client, force: true)
        let before = store.read("copy-lists")["items"]["lst_1"]

        let calls = Tally()
        let page = (0..<200).map { listItem("movie", "new\($0)", "New \($0)") }
        server.on("GET /api/lists/lst_1") { request in
            let offset = self.query(request, "offset") ?? 0
            let call = calls.next
            if offset == 0 {
                return self.reply(["list": summary, "items": .array(page), "total": .number(Double(call <= 3 ? 201 : 202))])
            }
            let extra = call == 2 ? [self.listItem("movie", "a", "A")] : [self.listItem("movie", "a", "A"), self.listItem("movie", "b", "B")]
            return self.reply(["list": summary, "items": .array(extra), "total": .number(Double(call == 2 ? 202 : 203))])
        }
        clock.tick()
        await snapshots.refresh(client, force: true)

        XCTAssertEqual(store.read("copy-lists")["items"]["lst_1"], before)
    }

    func test403RemovesListsWhile401And500KeepBothCopies() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let answer = Tally()
        server.on("GET /api/favorites") { _ in
            if answer.current == 401 { return Reply(status: 401, body: Data(#"{"error":"no"}"#.utf8)) }
            if answer.current == 500 { return Reply(status: 500, body: Data(#"{"error":"no"}"#.utf8)) }
            return self.reply(["items": [self.favorite("tt1", "One")], "total": 1, "pending": false])
        }
        server.on("GET /api/lists") { _ in
            if answer.current == 401 { return Reply(status: 401, body: Data(#"{"error":"no"}"#.utf8)) }
            if answer.current == 500 { return Reply(status: 500, body: Data(#"{"error":"no"}"#.utf8)) }
            if answer.current == 403 { return Reply(status: 403, body: Data(#"{"error":"no"}"#.utf8)) }
            return self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        answer.current = 200
        await snapshots.refresh(client, force: true)
        XCTAssertFalse(store.read("copy-favorites").isNull)
        XCTAssertFalse(store.read("copy-lists").isNull)
        let oldFavorites = store.read("copy-favorites")

        answer.current = 401
        clock.tick()
        await snapshots.refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites"), oldFavorites)

        answer.current = 500
        clock.tick()
        await snapshots.refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites"), oldFavorites)

        answer.current = 403
        clock.tick()
        await snapshots.refresh(client, force: true)
        XCTAssertTrue(store.read("copy-lists").isNull)
    }

    func testA401OnListsLeavesTheNewFavoritesUnwritten() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in
            self.reply(["items": [self.favorite("old", "Old")], "total": 1, "pending": false])
        }
        server.on("GET /api/lists") { _ in self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false]) }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        await snapshots.refresh(client, force: true)
        let oldFavorites = store.read("copy-favorites")
        let oldLists = store.read("copy-lists")

        server.on("GET /api/favorites") { _ in
            self.reply(["items": [self.favorite("new", "New")], "total": 1, "pending": false])
        }
        server.on("GET /api/lists") { _ in Reply(status: 401, body: Data(#"{"error":"no"}"#.utf8)) }
        clock.tick()
        await snapshots.refresh(client, force: true)

        XCTAssertEqual(store.read("copy-favorites"), oldFavorites)
        XCTAssertEqual(store.read("copy-lists"), oldLists)
    }

    func testAChangedAccountWhileAPageIsOnItsWayWritesNothing() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in
            self.reply(["items": [self.favorite("tt1", "One")], "total": 1, "pending": false])
        }
        server.hold("GET /api/favorites")
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        let work = Task { await snapshots.refresh(client, force: true) }
        await until("favorites request started") { server.lines.contains { $0.hasPrefix("GET /api/favorites") } }
        client.forgetSession()
        server.release("GET /api/favorites")
        _ = await work.value
        XCTAssertTrue(store.read("copy-favorites").isNull)
    }

    func testCancellingTheSessionWhileAPageIsOnItsWayWritesNothing() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in
            self.reply(["items": [self.favorite("tt1", "One")], "total": 1, "pending": false])
        }
        server.hold("GET /api/favorites")
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        let work = Task { await snapshots.refresh(client, force: true) }
        await until("favorites request started") { server.lines.contains { $0.hasPrefix("GET /api/favorites") } }
        snapshots.cancel()
        server.release("GET /api/favorites")
        _ = await work.value
        XCTAssertTrue(store.read("copy-favorites").isNull)

        await snapshots.refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites")["items"].items.count, 1, "a later session can refresh with the same store")
    }

    func testOnlyKnownFieldsAndPicturesTheDeviceHasAreWritten() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let kept = try keep("Films/Kept.mp4", type: "movie", id: "tt1")
        try Data([1]).write(to: store.folder(of: kept.id).appending(path: "picture-0"))
        let picture = PocketServer.pictureAddress(kept.id, 0)
        server.on("GET /api/favorites") { _ in
            let row = self.favorite("tt1", "One").with("url", "https://source.test/?token=secret").with("token", "secret")
                .with("headers", ["Authorization": "secret"]).with("poster", .string(picture)).with("wide", "https://image.test/a.jpg")
            return self.reply(["items": [row], "total": 1, "pending": false, "headers": ["X-Test": "secret"]])
        }
        let summary = listSummary("lst_1", "List")
            .with("source", ["kind": "trakt", "url": "https://source.test/list", "token": "secret"])
            .with("headers", ["Authorization": "secret"])
        let row = listItem("movie", "tt1", "One").with("poster", "https://image.test/a.jpg")
            .with("url", "https://source.test").with("token", "secret")
        server.on("GET /api/lists") { _ in self.reply(["lists": [summary], "available": true, "mdblist": false, "tmdb": false]) }
        server.on("GET /api/lists/lst_1") { _ in self.reply(["list": summary, "items": [row], "total": 1]) }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })

        await snapshots.refresh(client, force: true)

        XCTAssertEqual(store.read("copy-favorites")["items"].items[0]["poster"].string, picture)
        XCTAssertNil(store.read("copy-favorites")["items"].items[0].fields?["wide"])
        let raw = [
            store.folder.appending(path: "copy-favorites.json"),
            store.folder.appending(path: "copy-lists.json"),
        ].compactMap { try? String(contentsOf: $0, encoding: .utf8) }.joined()
        for forbidden in ["token", "headers", "source.test", "image.test", "\"url\""] {
            XCTAssertFalse(raw.contains(forbidden), forbidden)
        }
        XCTAssertEqual(store.read("copy-lists")["items"]["lst_1"]["items"].items[0]["name"].string, "One")
    }

    func testAChildCopiesOnlyFavoritesAndNeverAsksForLists() async throws {
        store.write("account", ["id": "user_kid", "username": "kid", "child": true])
        store.write("copy-lists", ["at": "old", "lists": [], "items": [:]])
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in
            self.reply(["items": [self.favorite("tt1", "Allowed")], "total": 1, "pending": false])
        }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })

        await snapshots.refresh(client, force: true)

        XCTAssertEqual(store.read("copy-favorites")["items"].items.map { $0["id"].string }, ["tt1"])
        XCTAssertTrue(server.lines.filter { $0.hasPrefix("GET /api/lists") }.isEmpty)
        XCTAssertTrue(store.read("copy-lists").isNull)
    }

    func testRefreshWaitsFifteenMinutesUnlessForced() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let calls = Tally()
        server.on("GET /api/favorites") { _ in
            _ = calls.next
            return self.reply(["items": [], "total": 0, "pending": false])
        }
        server.on("GET /api/lists") { _ in self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false]) }
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })

        await snapshots.refresh(client, force: true)
        await snapshots.refresh(client)
        XCTAssertEqual(calls.count, 1)
        clock.tick(15 * 60)
        await snapshots.refresh(client)
        XCTAssertEqual(calls.count, 2)
        await snapshots.refresh(client, force: true)
        XCTAssertEqual(calls.count, 3)
    }

    func testTwoRefreshesDoNotRunAtOnce() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in
            self.reply(["items": [], "total": 0, "pending": false])
        }
        server.on("GET /api/lists") { _ in self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false]) }
        server.hold("GET /api/favorites")
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        let first = Task { await snapshots.refresh(client, force: true) }
        await until("first refresh started") { server.lines.contains { $0.hasPrefix("GET /api/favorites") } }
        let second = Task { await snapshots.refresh(client, force: true) }
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/favorites") }.count, 1)
        server.release("GET /api/favorites")
        _ = await first.value
        _ = await second.value
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/favorites") }.count, 2)
    }

    func testAPageThatBringsNothingBeforeTheEndKeepsTheOldCopies() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        store.write("copy-favorites", ["at": "2020-01-01T00:00:00.000Z", "items": [favorite("old", "Old")]])
        store.write("copy-lists", ["at": "2020-01-01T00:00:00.000Z", "lists": [listSummary("lst_1", "List")],
                                   "items": ["lst_1": ["at": "2020-01-01T00:00:00.000Z", "items": [listItem("movie", "old", "Old")]]]])
        server.on("GET /api/favorites") { request in
            self.reply(["items": (self.query(request, "skip") ?? 0) == 0 ? [self.favorite("tt1", "One")] : [], "total": 2, "pending": false])
        }
        server.on("GET /api/lists") { _ in self.reply(["lists": [self.listSummary("lst_1", "List")], "available": true, "mdblist": false, "tmdb": false]) }
        server.on("GET /api/lists/lst_1") { _ in
            self.reply(["list": self.listSummary("lst_1", "List"), "items": [self.listItem("movie", "tt1", "One")], "total": 2])
        }
        await PocketSnapshots(store, now: { [clock] in clock.now }).refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites")["items"].items.map { $0["id"] }, ["old"])
        XCTAssertEqual(store.read("copy-lists")["items"]["lst_1"]["items"].items.map { $0["id"] }, ["old"])
    }

    func testACopyThatWaitedForAnotherNeverServesTheNextAccount() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in self.reply(["items": [self.favorite("theirs", "Theirs")], "total": 1, "pending": false]) }
        server.on("GET /api/lists") { _ in self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false]) }
        server.hold("GET /api/favorites")
        let snapshots = PocketSnapshots(store, now: { [clock] in clock.now })
        let asked = (0..<3).map { _ in Task { await snapshots.refresh(client, force: true) } }
        await until("the first copy started") { !server.lines.isEmpty }
        try await Task.sleep(for: .milliseconds(30))
        client.forgetSession()
        snapshots.cancel()
        server.release("GET /api/favorites")
        for one in asked { _ = await one.value }
        XCTAssertTrue(store.read("copy-favorites").isNull)
        XCTAssertEqual(server.lines.count, 1)
    }

    @MainActor
    func testASessionOfAReplacedAccountNeverCopiesTheNextOne() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/auth/me", ["id": "user_bob", "username": "bob"])
        let keeper = PocketKeeper(client, store, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "user_ada", "username": "ada"]), phoneTexts(), keeper: keeper)
        await session.readAccount()
        await session.readAccount()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(server.lines.filter { $0.hasPrefix("GET /api/favorites") }.isEmpty)
    }

    func testPagesThatOverlapAreReadOnceMore() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        let tally = Tally()
        server.on("GET /api/favorites") { request in
            let ids: [String]
            switch (self.query(request, "skip") ?? 0, tally.next) {
            case (0, _): ids = ["a", "b"]
            case (_, 2): ids = ["b", "c"]
            default: ids = ["c", "d"]
            }
            return self.reply(["items": .array(ids.map { self.favorite($0, $0) }), "total": 4, "pending": false])
        }
        let rounds = Tally()
        server.on("GET /api/lists") { _ in self.reply(["lists": [self.listSummary("lst_1", "List")], "available": true, "mdblist": false, "tmdb": false]) }
        server.on("GET /api/lists/lst_1") { request in
            let round = rounds.next, second = (self.query(request, "offset") ?? 0) > 0
            let ids = second ? ["c", "d"] : round == 1 ? ["b", "a"] : ["a", "b"]
            return self.reply(["list": self.listSummary("lst_1", "List").with("updatedAt", round == 1 ? "old" : "new"),
                               "items": .array(ids.map { self.listItem("movie", $0, $0) }), "total": 4])
        }
        await PocketSnapshots(store, now: { [clock] in clock.now }).refresh(client, force: true)
        XCTAssertEqual(store.read("copy-favorites")["items"].items.map { $0["id"] }, ["a", "b", "c", "d"])
        XCTAssertEqual(store.read("copy-lists")["items"]["lst_1"]["items"].items.map { $0["id"] }, ["a", "b", "c", "d"],
                       "a list changed between two pages is one list again")
    }

    func testASharedListWithoutItsOwnerStillHasAName() {
        let row = listSummary("lst_1", "List").with("own", false).with("owner", .null)
        XCTAssertEqual(PocketSnapshots.listSummary(row, store: store)?["owner"]["name"], "")
    }

    func testDataDeletedDuringTheCopyingStayDeleted() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/favorites") { _ in
            self.store.removeAll()
            return self.reply(["items": [self.favorite("tt1", "One")], "total": 1, "pending": false])
        }
        server.on("GET /api/lists") { _ in self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false]) }
        await PocketSnapshots(store, now: { [clock] in clock.now }).refresh(client, force: true)
        XCTAssertTrue(store.read("copy-favorites").isNull)
        XCTAssertTrue(store.read("copy-lists").isNull)
    }

    func testAStarredFolderOpensTheFilmInItOrTheFolderItself() throws {
        for name in ["Sintel (2010)/Sintel", "Trips/One", "Trips/Two"] {
            var title = PocketTitle(path: name + ".mp4", addedAt: "2026-01-01T00:00:00.000Z")
            title["trail"] = [["kind": "folder", "path": .string(String(name.split(separator: "/")[0]))], ["kind": "file", "path": .string(name + ".mp4")]]
            title.state = .ready
            _ = try store.prepare(title.id)
            try Data([1]).write(to: store.file(title))
            store.put(title)
        }
        let star = { (path: JSON) -> JSON in ["kind": "library", "itemKind": "folder", "path": path, "label": path] }
        store.write("copy-favorites", ["at": "now", "items": [star("Sintel (2010)").with("title", ["type": "movie", "id": "tt1"]), star("Trips"), star("Trip")]])
        XCTAssertEqual(read("/api/favorites")["items"].items.map { $0["here"] },
                       [["path": "Sintel (2010)/Sintel.mp4", "folder": false], ["path": "Trips", "folder": true], .null])
        _ = try keep("Bonus/A bonus.mp4", type: "movie", id: "tt8")
        _ = try keep("Bonus/Film.mp4", type: "movie", id: "tt7")
        store.write("copy-favorites", ["at": "now", "items": [star("Bonus").with("title", ["type": "movie", "id": "tt7"]),
                                                              star("Trips").with("title", ["type": "movie", "id": "tt6"])]])
        XCTAssertEqual(read("/api/favorites")["items"].items.map { $0["here"] },
                       [["path": "Bonus/Film.mp4", "folder": false], ["path": "Trips", "folder": true]])
    }

    func testASavedTitleHasTheDevicesOwnPicture() throws {
        var film = try keep("Films/Film.mp4", type: "movie", id: "tt1")
        var show = try keep("Shows/Show/S1E1.mp4", type: "series", id: "tt9", season: 1, episode: 1)
        let pictures = [film, show].map { PocketServer.pictureAddress($0.id, 0) }
        film["trail"] = .array(film.trail.map { $0["kind"].string == "file" ? $0.with("poster", .string(pictures[0])) : $0 })
        show["trail"] = .array(show.trail.map { $0["kind"].string == "folder" ? $0.with("poster", .string(pictures[1])) : $0 })
        store.put([film, show])
        store.write("copy-favorites", ["at": "now", "items": [favorite("tt1", "Film"), favorite("missing", "Missing")]])
        store.write("copy-lists", ["at": "now", "lists": [listSummary("lst_1", "List")],
                                   "items": ["lst_1": ["at": "now", "items": [listItem("series", "tt9", "Show"), listItem("movie", "missing", "Missing")]]]])
        XCTAssertEqual(read("/api/favorites")["items"].items.map { $0["poster"] }, [.string(pictures[0]), .null])
        XCTAssertEqual(read("/api/lists/lst_1")["items"].items.map { $0["poster"] }, [.string(pictures[1]), .null])
        XCTAssertEqual(read("/api/lists")["lists"].items[0]["posters"], [.string(pictures[1])])
        XCTAssertEqual(read("/api/lists")["lists"].items[0]["own"], true, "an own list is not one somebody shared")
        XCTAssertEqual(read("/api/lists")["lists"].items[0]["editable"], false)
    }

    func testRemovingTheAccountsDataRemovesItsCopies() {
        store.write("copy-favorites", ["at": "now", "items": []])
        store.write("copy-lists", ["at": "now", "lists": [], "items": [:]])
        store.removeAll()
        let reopened = PocketStore(root, server: "http://home.test:8080", account: "ada")
        XCTAssertTrue(reopened.read("copy-favorites").isNull)
        XCTAssertTrue(reopened.read("copy-lists").isNull)
    }

    @MainActor
    func testAConfirmedSessionStartsTheCopyButAPocketSessionDoesNot() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/auth/me", ["id": "user_ada", "username": "ada"])
        server.on("GET /api/favorites") { _ in
            self.reply(["items": [self.favorite("tt1", "One")], "total": 1, "pending": false])
        }
        server.on("GET /api/lists") { _ in self.reply(["lists": [], "available": true, "mdblist": false, "tmdb": false]) }
        let account = Account(["id": "user_ada", "username": "ada"])
        let keeper = PocketKeeper(client, store, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, account, phoneTexts(), keeper: keeper)

        await session.readAccount()
        await until("the confirmed session copies its pages") { !self.store.read("copy-lists").isNull }
        XCTAssertFalse(server.lines.filter { $0.hasPrefix("GET /api/favorites") }.isEmpty)

        server.forgetLog()
        let pocket = Session(client, account, phoneTexts(), keeper: keeper, pocket: true)
        pocket.copyFavoritesAndLists()
        try await Task.sleep(for: .milliseconds(30))
        XCTAssertTrue(server.lines.filter { $0.hasPrefix("GET /api/favorites") }.isEmpty)
    }

    @MainActor
    func testAnAccountThatBecomesAChildsLosesTheCopyOfItsLists() async throws {
        let server = FakeServer()
        let client = makeClient(server)
        server.on("GET /api/auth/me", ["id": "user_ada", "username": "ada", "child": true])
        store.write("copy-favorites", ["at": "now", "items": []])
        store.write("copy-lists", ["at": "now", "lists": [listSummary("lst_1", "List")], "items": [:]])
        let keeper = PocketKeeper(client, store, carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        let session = Session(client, Account(["id": "user_ada", "username": "ada"]), phoneTexts(), keeper: keeper)

        await session.readAccount()

        XCTAssertTrue(store.read("copy-lists").isNull)
        XCTAssertFalse(store.read("copy-favorites").isNull)
    }

    func testFavoritesFilterRunsBeforePagingAndHereMatchesEveryKindOfKeptTitle() throws {
        let film = try keep("Films/Film.mp4", type: "movie", id: "tt1")
        _ = try keep("Shows/Show/S1E1.mp4", type: "series", id: "tt9", season: 1, episode: 1)
        _ = try keep("Shows/Show/S1E2.mp4", type: "series", id: "tt9", season: 1, episode: 2)
        let remote = try keep("Remote/Movie.mp4", type: "movie", id: "tt2",
                              remote: ["libraryId": "plex", "itemId": "remote-movie"])
        let rows: [JSON] = [
            ["kind": "library", "path": .string(film.path), "label": "Film", "itemKind": "file", "title": ["type": "movie", "id": "tt1"]],
            ["kind": "library", "path": "Missing/Path.mkv", "label": "By identity", "itemKind": "file", "title": ["type": "movie", "id": "tt1"]],
            ["kind": "catalog", "type": "series", "id": "tt9", "name": "Show"],
            ["kind": "remote", "libraryId": "plex", "itemId": "remote-movie", "title": "Remote", "provider": "plex",
             "libraryName": "Movies", "itemType": "movie"],
            ["kind": "catalog", "type": "movie", "id": "missing", "name": "Missing"],
        ]
        store.write("copy-favorites", ["at": "now", "items": .array(rows)])
        store.rememberEpisodes(["type": "series", "id": "tt9", "videos": [["id": "next", "season": 1, "episode": 3]]],
                               of: "tt9", at: "2026-01-01")
        let all = read("/api/favorites?limit=120")
        XCTAssertEqual(all["items"].items[2]["episodeChoices"], [["season": 1, "episode": 3, "videoId": "next"]])
        XCTAssertEqual(all["items"].items.compactMap { $0["here"]["path"].string },
                       [film.path, film.path, "Shows/Show", remote.path])
        XCTAssertEqual(all["items"].items[2]["here"]["folder"], true)
        XCTAssertEqual(all["items"].items[2]["here"]["episodes"], 2)
        XCTAssertTrue(all["items"].items.last?["here"].isNull ?? false)

        let movies = read("/api/favorites?filter=movies&skip=1&limit=1")
        XCTAssertEqual(movies["total"], 4)
        XCTAssertEqual(movies["items"].items.map { $0["label"].string ?? $0["title"].string ?? $0["name"].string }, ["By identity"])

        let series = listItem("series", "tt9", "Show")
        store.write("copy-lists", [
            "at": "now",
            "lists": [listSummary("lst_1", "List")],
            "items": ["lst_1": ["at": "now", "items": [series]]],
        ])
        let detail = read("/api/lists/lst_1")
        XCTAssertEqual(detail["items"].items[0]["episodeChoices"], all["items"].items[2]["episodeChoices"])
        XCTAssertEqual(detail["items"].items[0]["here"], ["path": "Shows/Show", "folder": true, "episodes": 2])
    }

    private func keep(_ path: String, type: String, id: String, season: Int? = nil, episode: Int? = nil,
                      remote: JSON = .null) throws -> PocketTitle {
        var title = PocketTitle(path: path, addedAt: "2026-01-01T00:00:00.000Z")
        let folder = path.split(separator: "/").dropLast().joined(separator: "/")
        var trail: [JSON] = []
        if !folder.isEmpty {
            trail.append(["kind": "folder", "path": .string(folder), "name": .string(folder.split(separator: "/").last.map(String.init) ?? folder),
                          "titleType": type == "series" ? "series" : .null, "titleId": type == "series" ? .string(id) : .null])
        }
        trail.append(["kind": "file", "path": .string(path), "label": .string(path),
                      "titleType": .string(type), "titleId": .string(id),
                      "season": season.map { .number(Double($0)) } ?? .null,
                      "episode": episode.map { .number(Double($0)) } ?? .null])
        title["trail"] = .array(trail)
        title["wish"] = ["kind": "library", "remote": remote]
        title.state = .ready
        _ = try store.prepare(title.id)
        try Data([1]).write(to: store.file(title))
        store.put(title)
        return title
    }

    private func favorite(_ id: String, _ name: String) -> JSON {
        ["kind": "catalog", "type": "movie", "id": .string(id), "name": .string(name)]
    }

    private func listSummary(_ id: String, _ name: String) -> JSON {
        ["id": .string(id), "name": .string(name), "sort": "manual", "own": true, "editable": true,
         "owner": ["id": "user_ada", "name": "Ada"], "pinned": false, "count": 1, "posters": [], "updatedAt": "2026-01-01"]
    }

    private func listItem(_ type: String, _ id: String, _ name: String) -> JSON {
        ["type": .string(type), "id": .string(id), "name": .string(name), "addedAt": "2026-01-01", "available": ["local"]]
    }

    private func reply(_ value: JSON, status: Int = 200) -> Reply {
        Reply(status: status, body: value.data)
    }

    private func query(_ request: URLRequest, _ name: String) -> Int? {
        URLComponents(url: request.url!, resolvingAgainstBaseURL: false)?.queryItems?.first { $0.name == name }.flatMap { Int($0.value ?? "") }
    }

    private func read(_ path: String) -> JSON {
        let answer = server.answer(PocketRequest("GET", URL(string: "pocket://phone" + path)!))
        if case .json(let value) = answer.body { return value }
        return .null
    }

    @MainActor
    private final class IdleCarrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
        func stop(_ id: String) {}
        func carried() async -> [String: Bool] { [:] }
    }
}
