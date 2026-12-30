import Foundation
import OfflineCore
import XCTest
@testable import OfflinePhone

@MainActor
final class PocketLaterTests: XCTestCase {
    private final class Carrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        var handed: [(id: String, request: URLRequest)] = []
        var running: [String: Bool] = [:]

        func carry(_ id: String, _ request: URLRequest, resume: Bool) {
            handed.append((id, request))
            running[id] = request.allowsCellularAccess
        }

        func stop(_ id: String) { running[id] = nil }
        func carried() async -> [String: Bool] { running }
    }

    private var root: URL!

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func store(_ account: String = "ada") -> PocketStore {
        let store = PocketStore(root, server: "http://tv.test:8090", account: account)
        store.write("account", ["username": .string(account)])
        store.write("libraries", [["id": "lib_films", "name": "Films", "type": "movie"]])
        return store
    }

    private func keeper(_ store: PocketStore, _ server: FakeServer, _ carrier: Carrier,
                        room: (() -> Int)? = nil) -> PocketKeeper {
        PocketKeeper(makeClient(server), store, carrier: carrier, look: { _ in
            PocketLook(playable: true, duration: 100, texts: [])
        }, room: room ?? { PocketKeeper.spare + 10_000 })
    }

    private func later() -> JSON {
        ["kind": "catalogue", "type": "movie", "id": "tt1", "videoId": "tt1", "title": "Film", "year": "2026", "later": true]
    }

    private func allowServer(_ server: FakeServer, libraryPath: String? = nil, status: Int = 200,
                             key: String = "") {
        server.on("GET /api/auth/me", ["id": "ada-1", "username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [["id": "lib_films", "name": "Films", "type": "movie"]])
        server.on("GET /api/languages", [])
        server.on("GET /api/views", [])
        server.on("GET /api/meta/movie/tt1", ["id": "tt1", "type": "movie", "name": "Film", "year": "2026"])
        server.on("GET /api/subtitles/movie/tt1", [])
        if status != 200 {
            server.on("POST /api/device-source", ["error": "refused", "messageKey": .string(key)], status: status)
        } else if let libraryPath {
            server.on("POST /api/device-source", ["kind": "library", "path": .string(libraryPath)])
        } else {
            server.on("POST /api/device-source", [
                "kind": "stream",
                "stream": ["sourceId": "picked", "name": "Film", "playable": true, "behaviorHints": ["filename": "Film.mp4"]],
                "subtitles": [],
            ])
        }
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "Film.mp4", "converted": false, "size": 100, "duration": 100, "texts": [],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "video": "h264", "audio": "aac",
                         "hardware": false, "acceleration": false, "audioTracks": .array([["index": 0]]),
                         "subtitleTracks": [], "audioTrack": 0, "subtitleTrack": .null, "quality": .null],
        ], status: 201)
    }

    func testDeferredEpisodeRequiresAnExactCachedMatchAndSurvivesRestart() async {
        let disk = store()
        disk.rememberEpisodes(["type": "series", "id": "tt9", "videos": [
            ["season": 0, "episode": 3, "id": "special-3", "url": "private"],
            ["season": 1, "episode": 1, "id": "first"],
            ["season": 1, "episode": 1, "id": "other"],
            ["season": 1, "episode": 2, "id": "future", "released": "2099-01-01"],
            ["season": 1, "episode": 3],
        ]], of: "tt9", at: "2026-01-01")
        let part: JSON = ["season": 0, "episode": 3, "videoId": "special-3"]
        XCTAssertEqual(store().episodeChoices("tt9"), [part])
        XCTAssertTrue(store("bob").episodeChoices("tt9").isEmpty)
        let request: JSON = ["kind": "catalogue", "type": "series", "id": "tt9", "videoId": "special-3",
                             "title": "Show", "season": 0, "episode": 3, "later": true]
        let meta: JSON = ["type": "series", "id": "tt9", "videos": [["season": 0, "episode": 3, "id": "special-3"]]]
        let away = FakeServer()
        away.on("GET /api/meta/series/tt9", meta)
        away.fail("POST /api/device-source")
        let first = keeper(disk, away, Carrier())
        first.keep([request.with("season", .null), request.with("episode", 1), request.with("videoId", "other")])
        XCTAssertTrue(first.titles.isEmpty)
        first.keep([request, request])
        await until("one attempt") { away.lines.contains("POST /api/device-source") }
        XCTAssertEqual(disk.titles.count, 1)
        first.retire()

        let server = FakeServer(), carrier = Carrier()
        allowServer(server)
        server.on("GET /api/meta/series/tt9", meta)
        let restarted = keeper(store(), server, carrier)
        await restarted.resume()
        await until("one episode") { carrier.handed.count == 1 }
        XCTAssertEqual(server.bodies("POST /api/device-source").map { $0["videoId"] }, ["special-3"])
        XCTAssertEqual(restarted.titles.first?.season, 0)
        XCTAssertEqual(restarted.titles.first?.episode, 3)
    }

    func testRenumberedEpisodeNeverChoosesASource() async {
        let disk = store(), server = FakeServer()
        let old: JSON = ["season": 2, "episode": 3, "id": "original"]
        let meta: JSON = ["type": "series", "id": "tt9", "videos": [old]]
        disk.rememberEpisodes(meta, of: "tt9", at: "2026-01-01")
        server.on("GET /api/meta/series/tt9", meta.with("videos", [old.with("episode", 4)]))
        let phone = keeper(disk, server, Carrier())
        phone.keep([["kind": "catalogue", "type": "series", "id": "tt9", "videoId": "original",
                     "title": "Show", "season": 2, "episode": 3, "later": true]])
        await until("stale choice refused") { phone.titles.first?.state == .failed }
        XCTAssertTrue(server.bodies("POST /api/device-source").isEmpty)
        XCTAssertTrue(server.bodies("POST /api/device-download").isEmpty)
    }

    func testALaterWishStaysWaitingAndItsStoreSurvivesANewKeeper() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        server.fail("POST /api/device-source")
        let keeper = keeper(store, server, carrier)

        keeper.keep([later()])
        await until("the source was attempted") { server.lines.contains("POST /api/device-source") }

        XCTAssertEqual(keeper.titles.count, 1)
        XCTAssertEqual(keeper.titles.first?.state, .waiting)
        XCTAssertEqual(store.titles.first?["wish"]["later"], true)
        XCTAssertEqual(self.keeper(store, server, Carrier()).titles.map(\.id), keeper.titles.map(\.id))
        keeper.retire()
    }

    func testMeetingBringsTheTitleOnceWithTheDefaultRules() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server)
        let keeper = keeper(store, server, carrier)
        keeper.keep([later()])

        await keeper.meet()
        await until("the film is handed over") { !carrier.handed.isEmpty }

        XCTAssertEqual(server.bodies("POST /api/device-source").count, 1)
        XCTAssertEqual(server.bodies("POST /api/device-source").first?["profile"], .null)
        XCTAssertEqual(server.bodies("POST /api/device-download").count, 1)
        XCTAssertEqual(carrier.handed.count, 1)

        await keeper.meet()
        async let first: Bool = keeper.meet()
        async let second: Bool = keeper.meet()
        _ = await (first, second)
        XCTAssertEqual(carrier.handed.count, 1)

        let next = self.keeper(store, server, carrier)
        await next.resume()
        XCTAssertEqual(carrier.handed.count, 1)
        XCTAssertEqual(server.bodies("POST /api/device-download").count, 1)
        next.retire()
        keeper.retire()
    }

    func testAWishWhoseAppEndedBeforeTheHandoverComesOnceWithANewTicket() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server)
        var title = PocketTitle(path: "Films/Film (2026)/Film (2026).mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["wish"] = later()
        title["ticket"] = ["url": "/saved-ticket", "filename": "Film.mp4"]
        title["extension"] = "mp4"
        title["size"] = 100
        title.state = .loading
        store.put(title)

        let keeper = keeper(store, server, carrier)
        await keeper.resume()

        XCTAssertEqual(carrier.handed.count, 1)
        XCTAssertEqual(carrier.handed.first?.request.url?.path, "/ticket", "the old one may have run out meanwhile")
        XCTAssertEqual(server.bodies("POST /api/device-download").count, 1)
        XCTAssertEqual(store.titles.count, 1)
        keeper.retire()
    }

    func testALaterWishLeavesARuleOwnedCopyAloneWhenKeepAndPreparedMeetIt() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server, libraryPath: "Films/Film.mp4")
        var ruled = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        ruled["trail"] = [["kind": "file", "path": "Films/Film.mp4", "label": "Film"]]
        ruled["rule"] = ["id": "list:one", "parts": [], "film": "tt1"]
        ruled.state = .ready
        store.put(ruled)

        let keeper = keeper(store, server, carrier)
        keeper.keep([later()])
        await until("the source is compared") { store.titles.count == 1 }

        XCTAssertEqual(store.titles.count, 1)
        XCTAssertEqual(store.titles.first?.id, ruled.id)
        XCTAssertNotNil(store.titles.first?.rule)
        XCTAssertTrue(carrier.handed.isEmpty)
        keeper.retire()
    }

    func testALaterWishKeepsTheRuleWhenRetryingItsFailedCopy() async {
        let server = FakeServer(), store = store()
        allowServer(server)
        server.fail("POST /api/device-source")
        let first = keeper(store, server, Carrier())
        first.keep([later()])
        await until("the failed copy is stored") { server.lines.contains("POST /api/device-source") }
        var failed = store.titles[0]
        failed.state = .failed
        failed.reason = "err.noMatchingSource"
        failed["rule"] = ["id": "list:one", "parts": [], "film": "tt1"]
        store.put(failed)
        first.retire()

        let next = keeper(store, server, Carrier())
        next.keep([later()])
        await until("the copy is tried again") { store.titles.first?.state == .waiting }

        XCTAssertEqual(store.titles.count, 1)
        XCTAssertEqual(store.titles.first?["rule"]["id"], "list:one")
        next.retire()
    }

    func testAnOnlineManualWishStillTakesARuleOwnedCopy() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server, libraryPath: "Films/Film.mp4")
        var ruled = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        ruled["trail"] = [["kind": "file", "path": "Films/Film.mp4", "label": "Film"]]
        ruled["rule"] = ["id": "list:one", "parts": [], "film": "tt1"]
        ruled.state = .ready
        store.put(ruled)

        let keeper = keeper(store, server, carrier)
        keeper.keep([later().with("later", .null).with("profile", ["profileId": "best", "revision": 1])])
        await until("the source is compared") { store.titles.count == 1 }

        XCTAssertEqual(store.titles.count, 1)
        XCTAssertNil(store.titles.first?.rule)
        XCTAssertTrue(carrier.handed.isEmpty)
        keeper.retire()
    }

    func testTheSameFilmFromTheLibraryACatalogueWishAndAListIsOneTitle() async throws {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server)
        server.on("GET /api/device-list/one", [
            "id": "one", "name": "Watchlist", "partial": false,
            "titles": [["type": "movie", "id": "tt1", "title": "Film", "wanted": true, "watched": false]],
        ])
        var library = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        library["trail"] = [["kind": "file", "path": "Films/Film.mp4", "label": "Film"]]
        library["identity"] = ["match": "matched", "bound": ["type": "movie", "id": "tt1"]]
        library.state = .ready
        _ = try store.prepare(library.id)
        try Data(count: 100).write(to: store.file(library))
        store.put(library)
        let keeper = keeper(store, server, carrier)

        keeper.keepList(["id": "one", "title": "Watchlist", "count": 3, "profile": "best"])
        await keeper.tend()
        keeper.keep([later()])
        await keeper.pump()

        XCTAssertEqual(store.titles.map(\.id), [library.id])
        XCTAssertTrue(carrier.handed.isEmpty)
        keeper.retire()
    }

    func testCancellingBeforeTheServerIsBackAsksForNoSource() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server)
        server.hold("GET /api/auth/me")
        let keeper = keeper(store, server, carrier)
        keeper.keep([later()])
        await until("the keeper asks who owns the session") { server.lines.contains("GET /api/auth/me") }
        keeper.remove(keeper.titles[0].id)

        server.release("GET /api/auth/me")
        await keeper.pump()

        XCTAssertTrue(store.titles.isEmpty)
        XCTAssertTrue(server.bodies("POST /api/device-source").isEmpty)
        keeper.retire()
    }

    func testAnotherAccountNeverSeesTheWish() {
        let server = FakeServer(), store = store()
        let keeper = keeper(store, server, Carrier())
        keeper.keep([later()])

        let other = self.keeper(self.store("bob"), server, Carrier())
        XCTAssertTrue(other.titles.isEmpty)
        keeper.retire()
    }

    func testPermanentRefusalsEndFailedAndDoNotKeepAskingByThemselves() async {
        for (status, key) in [(404, "err.noMatchingSource"), (403, "err.forbidden"), (404, "err.libraryFileMissing")] {
            let server = FakeServer(), store = store()
            allowServer(server, status: status, key: key)
            let keeper = keeper(store, server, Carrier())
            keeper.keep([later()])
            await until("\(key) fails") { store.titles.first?.state == .failed }

            let asked = server.bodies("POST /api/device-source").count
            XCTAssertGreaterThan(asked, 0)
            XCTAssertLessThanOrEqual(asked, 3)
            XCTAssertNotNil(store.titles.first?.reason)
            if key == "err.noMatchingSource" { XCTAssertEqual(store.titles.first?.reason, key) }
            await keeper.pump()
            XCTAssertEqual(server.bodies("POST /api/device-source").count, asked)
            keeper.retire()
        }
    }

    func testALaterWishUsesTheSameMobileDataAndRoomRulesAsAnyOtherWish() async {
        let server = FakeServer(), store = store(), mobileCarrier = Carrier()
        allowServer(server)
        let mobile = keeper(store, server, mobileCarrier)
        mobile.moved(onMobile: true)
        mobile.keep([later()])
        await until("the film is handed to the system") { mobileCarrier.handed.count == 1 }
        XCTAssertFalse(mobileCarrier.handed[0].request.allowsCellularAccess)
        mobile.retire()

        let noRoom = self.store("bob")
        let carrier = Carrier()
        let keeper = keeper(noRoom, server, carrier, room: { PocketKeeper.spare + 50 })
        keeper.keep([later()])
        await until("there is no room") { noRoom.titles.first?.state == .failed }
        XCTAssertEqual(noRoom.titles.first?.reason, "err.noSpace")
        XCTAssertTrue(carrier.handed.isEmpty)
        keeper.retire()
    }

    func testAWishThatMeetsAFailedFileLeavesOneTitleOfIt() async {
        let server = FakeServer(), store = store()
        allowServer(server, libraryPath: "Films/Film.mp4")
        server.fail("GET /api/library/browse")
        var failed = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        failed["wish"] = ["kind": "library", "path": "Films/Film.mp4"]
        failed["rule"] = ["id": "list:one", "parts": [], "film": "tt1"]
        failed.state = .failed
        failed.reason = "err.downloadIncomplete"
        store.put(failed)
        let keeper = keeper(store, server, Carrier())

        keeper.keep([later()])
        await until("the wish becomes the file") { store.titles.contains { $0.id != failed.id && $0.path == "Films/Film.mp4" } }

        XCTAssertEqual(store.titles.count, 1)
        XCTAssertEqual(store.titles.first?["rule"]["id"], "list:one", "the rule keeps its film")
        keeper.retire()
    }

    func testAFilmThatArrivedWhileItIsAskedForAgainIsNotTransferredTwice() async throws {
        let server = FakeServer(), carrier = Carrier(), store = store()
        allowServer(server)
        var title = PocketTitle(path: "Films/Film (2026)/Film (2026).mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["wish"] = later()
        title["ticket"] = ["url": "/saved-ticket", "filename": "Film.mp4"]
        title["extension"] = "mp4"
        title["size"] = 100
        title["duration"] = 100
        title.state = .loading
        store.put(title)
        _ = try store.prepare(title.id)
        server.hold("POST /api/device-source")
        let keeper = keeper(store, server, carrier)
        let resuming = Task { await keeper.resume() }
        await until("the source is asked for again") { server.lines.contains("POST /api/device-source") }

        let file = root.appending(path: "came.mp4")
        try Data(count: 100).write(to: file)
        carrier.told?(title.id, .arrived(file, status: 200, length: 100))
        await until("the film is ready") { store.title(title.id)?.isReady == true }
        server.release("POST /api/device-source")
        await resuming.value

        XCTAssertTrue(carrier.handed.isEmpty)
        XCTAssertEqual(store.title(title.id)?.isReady, true)
        keeper.retire()
    }

    func testCancellingAFolderAlsoStopsTheFilesItBecame() async {
        let server = FakeServer(), store = store()
        allowServer(server)
        server.on("GET /api/library/browse", ["total": 1, "items": [["kind": "file", "path": "Films/Film/Film.mp4", "label": "Film"]]])
        server.fail("GET /api/library/source")
        let keeper = keeper(store, server, Carrier())
        keeper.keep([["kind": "library", "path": "Films/Film"]])
        let folder = keeper.titles[0].id
        await until("the folder becomes its file") { store.titles.first?.path == "Films/Film/Film.mp4" }

        keeper.drop([folder], unfinished: true)

        XCTAssertTrue(store.titles.isEmpty)
        keeper.retire()
    }
}
