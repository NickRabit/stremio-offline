import Foundation
import OfflineCore
import XCTest
@testable import OfflinePhone

/// One server reached at two addresses, for example at home by its number and from outside by its name.
@MainActor
final class PocketAddressTests: XCTestCase {
    private static let home = "http://192.168.1.5:8090", away = "https://films.test"
    private var root: URL!

    private final class Carrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        var stopped: [String] = []
        var running: [String: Bool] = [:]
        func carry(_ id: String, _ request: URLRequest, resume: Bool) { running[id] = request.allowsCellularAccess }
        func stop(_ id: String) { stopped.append(id); running[id] = nil }
        func carried() async -> [String: Bool] { running }
    }

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func store(_ server: String, _ account: String = "usr_1") -> PocketStore { PocketStore(root, server: server, account: account) }

    private func server(_ id: JSON = "srv-1", account: String = "usr_1", name: String = "ada") -> FakeServer {
        let server = FakeServer()
        server.on("GET /api/auth/me", ["id": .string(account), "username": .string(name), "serverId": id])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        return server
    }

    @discardableResult
    private func save(_ path: String, in store: PocketStore, state: PocketTitle.State = .ready, _ fields: [String: JSON] = [:]) throws -> PocketTitle {
        var title = PocketTitle(path: path, addedAt: "2026-01-01T00:00:00.000Z")
        title.state = state
        for (name, value) in fields { title[name] = value }
        _ = try store.prepare(title.id)
        if state == .ready { try Data(path.utf8).write(to: store.file(title)) }
        store.put(title)
        return title
    }

    private func meet(_ base: String, _ store: PocketStore, _ server: FakeServer, _ carrier: Carrier? = nil) async -> PocketKeeper {
        let keeper = PocketKeeper(makeClient(server, address: Address(base)!), store, carrier: carrier ?? Carrier(), look: { _ in nil }, room: { 0 })
        await keeper.meet()
        return keeper
    }

    private func paths(_ store: PocketStore) -> Set<String> { Set(store.ready.map(\.path)) }

    func testFilmsSavedAtHomeAreThereUnderTheOutsideAddress() async throws {
        let home = store(Self.home)
        let film = try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()

        let away = store(Self.away)
        let keeper = await meet(Self.away, away, server())
        XCTAssertEqual(paths(away), ["Film.mp4"])
        XCTAssertEqual(keeper.titles.map(\.id), [film.id], "the page is told too")
        XCTAssertEqual(try String(contentsOf: away.file(film), encoding: .utf8), "Film.mp4")
        keeper.retire()
        // The next start knows it without asking anybody, at either address.
        XCTAssertEqual(paths(store(Self.away)), ["Film.mp4"])
        XCTAssertEqual(paths(store(Self.home)), ["Film.mp4"])
    }

    func testFilmsSavedUnderBothAddressesComeTogether() async throws {
        let home = store(Self.home), away = store(Self.away)
        try save("Home.mp4", in: home)
        try save("Away.mp4", in: away)
        await meet(Self.home, home, server()).retire()
        await meet(Self.away, away, server()).retire()
        XCTAssertEqual(paths(store(Self.home)), ["Home.mp4", "Away.mp4"])
        XCTAssertEqual(paths(store(Self.away)), ["Home.mp4", "Away.mp4"])
        // And it stays so, whichever address comes next.
        await meet(Self.home, store(Self.home), server()).retire()
        XCTAssertEqual(paths(store(Self.away)), ["Home.mp4", "Away.mp4"])
    }

    func testAThirdAddressBringsNobodyBackToAnEmptyPlace() async throws {
        let home = store(Self.home), third = "http://nas.local:8090"
        try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()
        await meet(Self.away, store(Self.away), server()).retire()
        await meet(third, store(third), server()).retire()
        for base in [Self.home, Self.away, third] { XCTAssertEqual(paths(store(base)), ["Film.mp4"], base) }
    }

    func testTheSameFilmSavedTwiceIsKeptOnceAndThePlayableOneWins() async throws {
        let home = store(Self.home), away = store(Self.away), carrier = Carrier()
        let whole = try save("Film.mp4", in: home)
        let coming = try save("Film.mp4", in: away, state: .loading)
        carrier.running = [coming.id: false]
        await meet(Self.home, home, server()).retire()
        let keeper = await meet(Self.away, away, server(), carrier)
        XCTAssertEqual(keeper.titles.map(\.id), [whole.id])
        XCTAssertEqual(carrier.stopped, [coming.id], "nobody waits for the second copy")
        keeper.retire()
    }

    func testAFilmOnItsWayGoesOnUnderTheOtherAddress() async throws {
        let home = store(Self.home), carrier = Carrier()
        let coming = try save("Film.mp4", in: home, state: .loading)
        carrier.running = [coming.id: false]
        await meet(Self.home, home, server(), carrier).retire()
        let keeper = await meet(Self.away, store(Self.away), server(), carrier)
        XCTAssertEqual(carrier.stopped, [])
        XCTAssertEqual(keeper.titles.first?.state, .loading)
        keeper.retire()
    }

    func testWhatWasWatchedAndTheRulesComeAlong() async throws {
        let home = store(Self.home), away = store(Self.away)
        try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()
        home.write("progress", ["file:Film.mp4": ["position": 50, "updatedAt": "2026-01-03T00:00:00.000Z"],
                                "file:Both.mp4": ["position": 10, "updatedAt": "2026-01-01T00:00:00.000Z"]])
        home.write("events", [["id": "e1", "kind": "progress", "key": "file:Film.mp4", "at": "2026-01-03T00:00:00.000Z", "body": [:]]])
        home.write("rules", [["id": "tt1", "count": 2], ["id": "tt2", "count": 3]])
        home.write("mobile", true)
        away.write("progress", ["file:Both.mp4": ["position": 20, "updatedAt": "2026-01-02T00:00:00.000Z"]])
        away.write("rules", [["id": "tt2", "count": 1]])

        let outside = server()
        outside.fail("POST /api/progress/offline")
        outside.fail("POST /api/device-places")
        let keeper = await meet(Self.away, away, outside)
        XCTAssertEqual(away.read("progress")["file:Film.mp4"]["position"], 50)
        XCTAssertEqual(away.read("progress")["file:Both.mp4"]["position"], 20, "the newer place wins")
        XCTAssertEqual(away.read("events").items.map { $0["id"].words }, ["e1"])
        XCTAssertEqual(outside.bodies("POST /api/progress/offline").first?["events"].items.count, 1, "it is sent from the new address")
        XCTAssertEqual(Dictionary(uniqueKeysWithValues: keeper.rules.map { ($0.id, $0.count) }), ["tt1": 2, "tt2": 1])
        XCTAssertTrue(keeper.mobileAllowed)
        keeper.retire()
    }

    func testAnotherServerAnotherAccountAndAnOldServerStayApart() async throws {
        let home = store(Self.home)
        try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()
        for (base, server, account) in [("http://other.test", server("srv-2"), "usr_1"),
                                        ("http://bob.test", server(account: "usr_2", name: "bob"), "usr_2"),
                                        ("http://old.test", server(.null), "usr_1")] {
            let its = store(base, account)
            await meet(base, its, server).retire()
            XCTAssertTrue(store(base, account).titles.isEmpty, base)
        }
        XCTAssertEqual(paths(store(Self.home)), ["Film.mp4"])
    }

    func testTheOldAndTheNewSessionShareOneStore() async throws {
        let home = PocketStore.shared(root, server: Self.home, account: "usr_1")
        try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()
        let away = PocketStore.shared(root, server: Self.away, account: "usr_1")
        XCTAssertFalse(away === home, "nobody has said yet that it is one server")
        await meet(Self.away, away, server()).retire()
        XCTAssertTrue(PocketStore.shared(root, server: Self.home, account: "usr_1") === away)
        XCTAssertTrue(PocketStore.shared(root, server: Self.away, account: "usr_1") === away)
    }

    /// A private address abroad can belong to anybody, and somebody there may have the same name.
    func testAStrangerAtTheHomeAddressDoesNotDeleteFilmsSharedWithAnotherAddress() async throws {
        let home = store(Self.home)
        try save("Film.mp4", in: home)
        await meet(Self.away, store(Self.away), server()).retire()
        await meet(Self.home, home, server()).retire()
        await meet(Self.home, store(Self.home, "usr_9"), server("srv-9", account: "usr_9")).retire()
        XCTAssertEqual(paths(store(Self.away)), ["Film.mp4"])
    }

    func testNothingIsDeletedWhenTheUnsentPlacesCannotBeWrittenDown() async throws {
        let home = store(Self.home), away = store(Self.away)
        try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()
        home.write("events", [["id": "e1", "kind": "progress", "key": "file:Film.mp4", "at": "2026-01-03T00:00:00.000Z", "body": [:]]])
        let blocked = away.folder.appending(path: "events.json")
        try FileManager.default.createDirectory(at: blocked, withIntermediateDirectories: true)
        await meet(Self.away, away, server()).retire()
        XCTAssertEqual(store(Self.home).read("events").items.count, 1, "the only copy stays")

        try FileManager.default.removeItem(at: blocked)
        let outside = server()
        outside.fail("POST /api/progress/offline")
        await meet(Self.away, store(Self.away), outside).retire()
        XCTAssertEqual(store(Self.away).read("events").items.count, 1, "the next meeting finishes it")
        XCTAssertEqual(paths(store(Self.home)), ["Film.mp4"])
    }

    func testASessionLeftBehindDoesNotStopTheTransfersOfTheNewOne() async throws {
        let home = store(Self.home), carrier = Carrier(), slow = server()
        let coming = try save("Film.mp4", in: home, state: .loading)
        carrier.running = [coming.id: false]
        await meet(Self.home, home, server(), carrier).retire()
        home.write("events", [["id": "e1", "kind": "progress", "key": "file:Film.mp4", "at": "2026-01-03T00:00:00.000Z", "body": [:]]])
        slow.on("POST /api/progress/offline", ["results": []])
        slow.hold("POST /api/progress/offline")
        let old = PocketKeeper(makeClient(slow, address: Address(Self.home)!), home, carrier: carrier, look: { _ in nil }, room: { 0 })
        let meeting = Task { await old.meet() }
        await until("the old session waits") { slow.lines.contains("POST /api/progress/offline") }
        old.retire()
        let keeper = await meet(Self.away, store(Self.away), server(), carrier)
        slow.release("POST /api/progress/offline")
        _ = await meeting.value
        XCTAssertEqual(carrier.stopped, [])
        XCTAssertEqual(carrier.running, [coming.id: false])
        keeper.retire()
    }

    func testFilmsOfAReplacedAccountGoOnceNoAddressLeadsToIt() async throws {
        let home = store(Self.home)
        try save("Film.mp4", in: home)
        await meet(Self.home, home, server()).retire()
        let old = store(Self.away)
        await meet(Self.away, old, server()).retire()
        for base in [Self.home, Self.away] {
            XCTAssertTrue(FileManager.default.fileExists(atPath: old.folder.path), base)
            await meet(base, store(base, "usr_9"), server("srv-9", account: "usr_9")).retire()
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.folder.path), "nobody can sign in to it any more")
    }

    func testAFilmSavedByHandStaysSoWhicheverCopyIsKept() async throws {
        let rule: [String: JSON] = ["rule": ["id": "list:1", "film": "tt1"], "seenAt": "2026-01-01T00:00:00.000Z"]
        for handAtHome in [true, false] {
            let home = PocketStore(root.appending(path: "\(handAtHome)"), server: Self.home, account: "usr_1")
            let away = PocketStore(home.root, server: Self.away, account: "usr_1")
            try save("Film.mp4", in: home, handAtHome ? [:] : rule)
            // The copy that plays is kept, here once from either side.
            try save("Film.mp4", in: away, state: handAtHome ? .ready : .waiting, handAtHome ? rule : [:])
            home.forgetReplaced(by: ["id": "usr_1", "username": "ada", "serverId": "srv-1"])
            XCTAssertTrue(away.join(["id": "usr_1", "username": "ada", "serverId": "srv-1"]))
            let kept = try XCTUnwrap(away.ready.first)
            XCTAssertEqual(away.titles.count, 1)
            XCTAssertTrue(kept["rule"].isNull && kept["seenAt"].isNull, "\(handAtHome)")
        }
    }

    func testUnsentStarsOfBothAddressesAreKept() async throws {
        let edit = { (id: String, wanted: Bool, at: String) -> JSON in
            ["type": "movie", "id": .string(id), "name": .string(id), "wanted": .bool(wanted), "at": .string(at)]
        }
        let home = store(Self.home), away = store(Self.away), account: JSON = ["id": "usr_1", "username": "ada", "serverId": "srv-1"]
        home.write("membership-edits", ["favorites": ["revision": "r1", "edits": [edit("tt1", true, "1"), edit("tt3", true, "3")]],
                                        "list": ["revision": "old", "edits": [edit("tt1", true, "1")]]])
        away.write("membership-edits", ["favorites": ["revision": "r1", "edits": [edit("tt2", true, "2"), edit("tt3", false, "2")]],
                                        "list": ["revision": "new", "edits": [edit("tt2", true, "1")]]])
        home.forgetReplaced(by: account)
        XCTAssertTrue(away.join(account))
        let stars = away.read("membership-edits")["favorites"]["edits"].items
        XCTAssertEqual(Set(stars.map { $0["id"].words + ($0["wanted"].isTrue ? "+" : "-") }), ["tt1+", "tt2+", "tt3+"], "the newer word about a film wins")
        XCTAssertEqual(away.read("membership-edits")["list"]["edits"].items.map { $0["id"].words }, ["tt2"])
        XCTAssertTrue(away.read("membership-conflict").isTrue, "the person hears that something did not get through")
    }

    /// The transfer was started from the home address, which cannot be reached from outside.
    func testATransferFromTheOtherAddressThatDoesNotMoveStartsAnew() async throws {
        for (moves, converted) in [(false, false), (true, false), (false, true)] {
            let place = root.appending(path: "\(moves) \(converted)"), carrier = Carrier(), outside = server()
            let home = PocketStore(place, server: Self.home, account: "usr_1"), away = PocketStore(place, server: Self.away, account: "usr_1")
            let coming = try save("Film.mp4", in: home, state: .loading, ["converted": .bool(converted)])
            carrier.running = [coming.id: false]
            await meet(Self.home, home, server(), carrier).retire()
            let keeper = PocketKeeper(makeClient(outside, address: Address(Self.away)!), away, carrier: carrier, look: { _ in nil }, room: { 0 })
            keeper.strandedStep = .milliseconds(5)
            await keeper.meet()
            XCTAssertEqual(carrier.stopped, [])
            if moves {
                let coming = Task { for bytes in 1...60 { carrier.told?(coming.id, .received(bytes, of: 100)); try? await Task.sleep(for: .milliseconds(8)) } }
                await coming.value
                XCTAssertEqual(carrier.stopped, [], "it goes on by itself")
            } else if converted {
                try await Task.sleep(for: .milliseconds(300))
                XCTAssertEqual(carrier.stopped, [], "a conversion is silent for longer")
            } else {
                outside.fail("GET /api/auth/me")
                try await Task.sleep(for: .milliseconds(400))
                XCTAssertEqual(carrier.stopped, [], "nobody answers here either, so what came is kept")
                outside.on("GET /api/auth/me", ["id": "usr_1", "username": "ada", "serverId": "srv-1"])
                await until("called off") { carrier.stopped.contains(coming.id) }
            }
            keeper.retire()
        }
    }
}
