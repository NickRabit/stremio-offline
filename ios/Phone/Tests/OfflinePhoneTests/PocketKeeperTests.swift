import Foundation
import OfflineCore
import XCTest
@testable import OfflinePhone

@MainActor
final class PocketKeeperTests: XCTestCase {
    private var root: URL!

    private final class Carrier: PocketCarrier {
        struct Hand {
            let id: String
            let request: URLRequest
            let resume: Bool
        }

        var told: ((String, PocketNews) -> Void)?
        var handed: [Hand] = []
        var stopped: [String] = []
        var running: [String: Bool] = [:]

        func carry(_ id: String, _ request: URLRequest, resume: Bool) {
            handed.append(Hand(id: id, request: request, resume: resume))
            running[id] = request.allowsCellularAccess
        }

        func stop(_ id: String) {
            stopped.append(id)
            running[id] = nil
        }

        var asked: (() -> Void)?
        func carried() async -> [String: Bool] { asked?(); return running }

        func arrive(_ id: String, _ bytes: Data, status: Int = 200, length: Int? = nil) {
            let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
            try! bytes.write(to: file)
            told?(id, .arrived(file, status: status, length: length))
        }
    }

    private final class Box<Value>: @unchecked Sendable {
        var value: Value
        init(_ value: Value) { self.value = value }
    }

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: root)
    }

    private func store(_ libraries: [[String: JSON]] = [["id": "lib_1", "name": "Films", "type": "movie"]]) -> PocketStore {
        let store = PocketStore(root, server: "http://tv.test:8090", account: "ada")
        store.write("account", ["username": "ada", "role": "admin", "language": "en"])
        store.write("settings", ["trackProgress": true, "uiLanguage": "en", "subtitleLanguage": "cs", "secondSubtitleLanguage": "en"])
        store.write("libraries", .array(libraries.map(JSON.object)))
        return store
    }

    private func keeper(_ store: PocketStore, _ server: FakeServer, _ carrier: Carrier,
                        room: (() -> Int)? = nil, now: @escaping () -> Date = { Date() },
                        look: @escaping (URL) async -> PocketLook? = { _ in PocketLook(playable: true, duration: 100, texts: []) }) -> PocketKeeper {
        PocketKeeper(makeClient(server), store, carrier: carrier, look: look, room: room ?? { PocketKeeper.spare + 10_000 }, now: now)
    }

    private func json(_ answer: PocketAnswer) -> JSON {
        guard case .json(let value) = answer.body else { return .null }
        return value
    }

    private func libraryVideo(_ path: String) -> JSON {
        ["kind": "file", "path": .string(path), "label": .string(String(path.split(separator: "/").last!.dropLast(4))),
         "size": 100, "modified": "2026-01-01T00:00:00.000Z", "season": .null, "episode": .null,
         "poster": "/api/image/poster", "wide": "/api/image/wide", "titleType": "movie", "titleId": "tt1"]
    }

    private func libraryFolder(_ path: String, count: Int = 1) -> JSON {
        ["kind": "folder", "path": .string(path), "name": .string(String(path.split(separator: "/").last!)),
         "fileCount": .number(Double(count)), "size": 100, "modified": "2026-01-01T00:00:00.000Z"]
    }

    private func libraryHandlers(_ server: FakeServer, rows: [String: JSON], sourceId: String = "lib-source",
                                 size: Int = 100, converted: Bool = false) {
        let table = Box(rows)
        let browse: FakeServer.Answer = { request in
            let url = request.url!
            let query = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let path = query.first { $0.name == "path" }?.value ?? ""
            let skip = Int(query.first { $0.name == "skip" }?.value ?? "") ?? 0
            let limit = Int(query.first { $0.name == "limit" }?.value ?? "") ?? 60
            let children = table.value.values.filter { row in
                let own = row["path"].words
                let parent = own.lastIndex(of: "/").map { String(own[..<$0]) } ?? ""
                return parent == path
            }.sorted { $0["path"].words < $1["path"].words }
            let picked = Array(children.dropFirst(skip).prefix(limit))
            return Reply(body: JSON.object(["path": .string(path), "items": .array(picked), "total": .number(Double(children.count)), "pending": false]).data)
        }
        server.on("GET /api/library/browse", browse)
        server.on("POST /api/library/source", ["sourceId": .string(sourceId), "subtitles": [], "behaviorHints": ["filename": "film.mp4"]])
        server.on("GET /api/library/identity", { _ in Reply(status: 404, body: Data(#"{"error":"missing","messageKey":"err.invalidPath"}"#.utf8)) })
        server.on("GET /api/library/gallery", ["images": []])
        server.on("GET /api/image/poster", { _ in Reply(body: Data([1, 2, 3])) })
        server.on("GET /api/image/wide", { _ in Reply(body: Data([4, 5, 6])) })
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "film.mp4", "converted": .bool(converted), "size": .number(Double(size)), "duration": 100,
            "texts": [], "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "video": "h264", "audio": "aac",
                                      "hardware": false, "acceleration": false, "audioTracks": [["index": 0]], "subtitleTracks": [],
                                      "audioTrack": 0, "subtitleTrack": .null, "quality": .null],
        ], status: 201)
    }

    private func loading(_ store: PocketStore) -> PocketTitle {
        var title = PocketTitle(path: "Films/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .loading
        store.put(title)
        return title
    }

    func testAFilmThatCameWhileTheAppWasClosedIsReadyBeforeItIsDecidedWhetherThereIsAnythingToOpen() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        let title = loading(store)
        let keeper = keeper(store, server, carrier)
        carrier.asked = { [unowned carrier] in Task { @MainActor in carrier.arrive(title.id, Data(count: 10)) } }
        XCTAssertFalse(store.opens)

        await keeper.takeIn()

        XCTAssertEqual(store.title(title.id)?.state, .ready)
        XCTAssertTrue(store.opens)
    }

    func testAFilmWhoseRecordTheDiskDoesNotTakeIsNotCalledReady() async throws {
        let server = FakeServer(), carrier = Carrier(), store = store()
        let title = loading(store), folder = store.folder(of: title.id).path
        defer { try? FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: folder) }
        let keeper = keeper(store, server, carrier, look: { _ in
            try? FileManager.default.setAttributes([.posixPermissions: 0o555], ofItemAtPath: folder)
            return PocketLook(playable: true, duration: 100, texts: [])
        })

        carrier.arrive(title.id, Data(count: 10))
        await until("the film is looked at") { ![.loading, .checking].contains(store.title(title.id)?.state) }

        XCTAssertEqual(store.title(title.id)?.state, .failed)
        XCTAssertEqual(store.title(title.id)?.reason, "err.noSpace")
        _ = keeper
    }

    func testAPermissionTakenBackReachesATransferFoundBeforeTheServerAnswered() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        store.write("mobile", true)
        var title = loading(store)
        title["mobile"] = true
        store.put(title)
        carrier.running = [title.id: true]
        let keeper = keeper(store, server, carrier)

        await keeper.takeIn()
        keeper.allowMobile(false)

        XCTAssertEqual(carrier.stopped, [title.id])
    }

    func testAFilmSomebodyElseFinishedLookingAtIsNotLookedAtAgain() async throws {
        let server = FakeServer(), store = store()
        var titles: [PocketTitle] = []
        for (number, name) in ["First", "Second"].enumerated() {
            var title = PocketTitle(path: "Films/\(name).mp4", addedAt: "2026-01-0\(number + 1)T00:00:00.000Z")
            title.state = .checking
            title["texts"] = [["lang": "cs"]]
            _ = try store.prepare(title.id)
            try Data(count: 10).write(to: store.file(title))
            store.put(title)
            titles.append(title)
        }
        let ids = titles.map(\.id), looked = Box<[String]>([]), waits = Box(true)
        let keeper = keeper(store, server, Carrier(), look: { file in
            let id = ids.first { file.path.hasPrefix(store.folder(of: $0).path) } ?? ""
            looked.value.append(id)
            while id == looked.value.first, waits.value { try? await Task.sleep(for: .milliseconds(5)) }
            return PocketLook(playable: true, duration: 100, texts: [[PocketCue(start: 0, end: 1, text: "Ahoj")]])
        })
        keeper.placePatience = 0.05

        let taking = Task { await keeper.takeIn() }
        await until("one is looked at") { !looked.value.isEmpty }
        let first = looked.value[0], second = ids.first { $0 != first } ?? ""
        await keeper.resume()
        await until("the other one is ready") { store.title(second)?.state == .ready }
        waits.value = false
        await taking.value

        XCTAssertEqual(looked.value.filter { $0 == second }.count, 1)
        XCTAssertEqual(store.title(second)?["subtitles"].items.count, 1)
        XCTAssertEqual(store.title(first)?.state, .ready)
    }

    func testSubtitlesOfAFilmThatIsBeingLookedAtAreNotSweptAway() throws {
        let store = store()
        var title = loading(store)
        title.state = .checking
        store.put(title)
        let words = try store.prepare(title.id).appending(path: "text-0.vtt")
        try Data(count: 5).write(to: words)

        XCTAssertEqual(store.sweep(), 0)
        XCTAssertTrue(FileManager.default.fileExists(atPath: words.path))

        title.state = .ready
        store.put(title)
        XCTAssertEqual(store.sweep(), 5)
    }

    func testAnAddressOfAnotherServerNeverGetsTheCookies() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Films": libraryFolder("Films"), "Films/Film.mp4": libraryVideo("Films/Film.mp4")])
        server.on("POST /api/device-download", [
            "url": "http://elsewhere.test/ticket", "filename": "film.mp4", "converted": false, "size": 100, "duration": 100, "texts": [],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "audioTracks": [], "subtitleTracks": [], "audioTrack": 0,
                         "subtitleTrack": .null, "quality": .null, "hardware": false, "acceleration": false],
        ], status: 201)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "library", "path": "Films/Film.mp4"]])
        await until("the ticket is asked for") { !server.bodies("POST /api/device-download").isEmpty }
        try? await Task.sleep(for: .milliseconds(200))

        XCTAssertTrue(carrier.handed.isEmpty)
    }

    func testKeepStoresEveryRequestWaitingAndRemembersItsWishBeforeThePumpRuns() {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        let keeper = keeper(store, server, carrier)
        let requests: [JSON] = [
            ["kind": "library", "path": "Film/Film.mp4"],
            ["kind": "catalogue", "type": "movie", "id": "tt1", "videoId": "tt1", "title": "Heat", "sourceId": "source-1"],
        ]

        keeper.keep(requests)

        XCTAssertEqual(keeper.titles.count, 2)
        XCTAssertTrue(keeper.titles.allSatisfy { $0.state == .waiting })
        for request in requests { XCTAssertTrue(keeper.titles.contains { $0["wish"] == request }) }
        XCTAssertTrue(carrier.handed.isEmpty)
    }

    func testAFolderWalkIsDeepPagesBy120AndSkipsWhatIsHereOrOnItsWayButRetriesFailures() async throws {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        let existing = PocketTitle(path: "Shows/old.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        var ready = existing
        ready.state = .ready
        store.put(ready)
        let failed = PocketTitle(path: "Shows/failed.mp4", addedAt: "2026-01-02T00:00:00.000Z")
        var failedRow = failed
        failedRow.state = .failed
        failedRow.reason = "err.downloadIncomplete"
        store.put(failedRow)

        var rows: [String: JSON] = [
            "Shows": libraryFolder("Shows", count: 124),
            "Shows/Season 1": libraryFolder("Shows/Season 1", count: 121),
            "Shows/old.mp4": libraryVideo("Shows/old.mp4"),
            "Shows/failed.mp4": libraryVideo("Shows/failed.mp4"),
            "Shows/Deep": libraryFolder("Shows/Deep"),
            "Shows/Deep/deep.mp4": libraryVideo("Shows/Deep/deep.mp4"),
        ]
        for number in 1...121 { rows["Shows/Season 1/e\(number).mp4"] = libraryVideo("Shows/Season 1/e\(number).mp4") }
        libraryHandlers(server, rows: rows)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "library", "path": "Shows"]])
        await until("all folder videos are known") {
            store.titles.filter { $0.path.hasSuffix(".mp4") && $0.path != "Shows/old.mp4" }.count == 123
                && carrier.handed.count == 30
        }

        XCTAssertEqual(store.title(existing.id)?.state, .ready)
        XCTAssertNotEqual(store.title(failed.id)?.state, .failed)
        XCTAssertEqual(store.titles.filter { $0.path == "Shows" }.count, 0)
        XCTAssertEqual(Set(store.titles.map(\.path)).count, 124)
        XCTAssertTrue(store.titles.allSatisfy { $0.path != "Shows" })
    }

    func testAWalkFailureStaysAsAFailedFolderAndARetryReplacesIt() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        let broken = Box(true)
        let episode = libraryVideo("Shows/episode.mp4")
        server.on("GET /api/library/browse") { _ in
            if broken.value { return Reply(status: 500, body: Data(#"{"error":"failed","messageKey":"err.libraryUnavailable"}"#.utf8)) }
            return Reply(body: JSON(["path": "Shows", "items": [episode], "total": 1, "pending": false]).data)
        }
        server.on("POST /api/library/source", ["sourceId": "source", "subtitles": []])
        server.on("GET /api/library/identity", { _ in Reply(status: 404, body: Data()) })
        server.on("GET /api/library/gallery", ["images": []])
        server.on("GET /api/image/poster", { _ in Reply(body: Data([1])) })
        server.on("GET /api/image/wide", { _ in Reply(body: Data([2])) })
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "episode.mp4", "converted": false, "size": 10, "duration": 10, "texts": [],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 10, "audioTracks": [], "subtitleTracks": [], "audioTrack": 0,
                         "subtitleTrack": .null, "quality": .null, "hardware": false, "acceleration": false],
        ], status: 201)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "library", "path": "Shows"]])
        await until("the folder failure is visible") { store.titles.contains { $0.path == "Shows" && $0.state == .failed } }

        let failed = store.titles.first { $0.path == "Shows" }!
        XCTAssertEqual(failed.reason, "err.libraryUnavailable")

        broken.value = false
        keeper.keep([["kind": "library", "path": "Shows"]])
        await until("the retry walks the folder") { store.titles.contains { $0.path == "Shows/episode.mp4" } }
        XCTAssertNil(store.title(failed.id))
        XCTAssertEqual(store.titles.filter { $0.path == "Shows" }.count, 0)
    }

    func testACatalogueTitleUsesTheAppleDownloadAndLooksLikeALibraryTitle() async throws {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store([
            ["id": "lib_series", "name": "Shows", "kind": "series"],
            ["id": "lib_films", "name": "Films", "kind": "movie"],
        ])
        server.on("GET /api/meta/movie/tt1", [
            "id": "tt1", "type": "movie", "name": "Heat", "year": "1995", "description": "A description.",
            "poster": "/api/image/poster", "background": "/api/image/wide",
        ])
        server.on("GET /api/subtitles/movie/tt1", [
            ["subtitleId": "sub-en", "lang": "en", "addonName": "English"], ["subtitleId": "sub-cs", "lang": "cs", "addonName": "Czech"],
            ["subtitleId": "sub-cs-2", "lang": "cs", "addonName": "Second Czech"],
        ])
        server.on("GET /api/subtitle/sub-cs", { _ in Reply(body: Data("1\n00:00:01,000 --> 00:00:02,000\nCzech".utf8)) })
        server.on("GET /api/subtitle/sub-en", { _ in Reply(body: Data("1\n00:00:01,000 --> 00:00:02,000\nEnglish".utf8)) })
        server.on("GET /api/image/poster", { _ in Reply(body: Data([1, 2, 3])) })
        server.on("GET /api/image/wide", { _ in Reply(body: Data([4, 5, 6])) })
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "Heat.mkv", "converted": false, "size": 123, "duration": 100,
            "texts": [["lang": "cs", "title": "Forced", "forced": true]],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "video": "h264", "audio": "aac",
                         "hardware": false, "acceleration": false, "audioTracks": [["index": 0]], "subtitleTracks": [],
                         "audioTrack": 0, "subtitleTrack": .null, "quality": .null],
        ], status: 201)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt1", "videoId": "tt1", "title": "Heat", "year": "1995", "sourceId": "chosen"]])
        await until("the film is handed over") { carrier.handed.count == 1 }
        guard carrier.handed.count == 1 else {
            XCTFail("no hand: \(String(describing: store.titles))")
            return
        }

        let title = store.titles.first { $0.path.hasSuffix(".mp4") }!
        XCTAssertEqual(title.path, "lib_films/Heat (1995)/Heat (1995).mp4")
        XCTAssertEqual(title.trail.map { $0["path"].words }, ["lib_films", "lib_films/Heat (1995)", title.path])
        XCTAssertEqual(title.trail[0]["kind"], "library", "with more libraries the first level lists them")
        XCTAssertEqual(title.trail[1]["titleType"], "movie")
        XCTAssertEqual(title.trail[1]["titleId"], "tt1")
        XCTAssertEqual(title.trail[1]["catalogName"], "Heat")
        XCTAssertEqual(title.trail[1]["description"], "A description.")
        XCTAssertTrue(title.trail[1]["poster"].words.hasPrefix("/api/library/thumb?kept="),
                      "\(title.record)\n\(server.lines)")
        XCTAssertEqual(title.trail[1]["knownCount"], 1)
        XCTAssertEqual(title["identity"]["match"], "matched")
        XCTAssertEqual(title["identity"]["bound"]["type"], "movie")
        XCTAssertEqual(title["identity"]["bound"]["id"], "tt1")
        XCTAssertEqual(title["download"]["size"], 123)
        XCTAssertEqual(title["extension"], "mkv")
        XCTAssertEqual(carrier.handed[0].request.url?.absoluteString, "http://tv.test:8090/ticket")
        let ticket = server.bodies("POST /api/device-download").last!
        XCTAssertEqual(ticket["sourceId"], "chosen")
        XCTAssertEqual(ticket["fit"], "apple")
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("POST /api/playback") }.count, 0)
        XCTAssertEqual(title["subtitles"].items.map { $0["lang"] }, ["cs", "en"])
        XCTAssertEqual(title["subtitles"].items.map { $0["file"] }, ["subtitle-0.vtt", "subtitle-1.vtt"])
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.folder(of: title.id).appending(path: "subtitle-0.vtt").path))

        server.on("GET /api/progress/movie:tt1", ["position": 70, "duration": 100, "updatedAt": "2028-01-01T00:00:00.000Z"])
        carrier.arrive(title.id, Data(count: 123), length: 123)
        await until("the film is here") { store.title(title.id)?.state == .ready }
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 70, "a film begun elsewhere goes on from there at once")
        let page = PocketServer(store, version: "1").answer(PocketRequest("GET", URL(string: "pocket://phone/api/local-streams/movie/tt1")!))
        XCTAssertEqual(json(page).items.map { $0["kind"] }, ["library"], "the catalogue takes only files of a library: \(json(page))")
    }

    func testAProfileIsResolvedOnlyWhenTheTitlesTurnComesAndItsSubtitleIsKept() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        let timeout = Box<TimeInterval>(0)
        server.on("POST /api/device-source") { request in
            timeout.value = request.timeoutInterval
            return Reply(body: JSON([
                "kind": "stream", "stream": ["sourceId": "picked", "name": "Film", "playable": true, "behaviorHints": ["filename": "Film.mp4"]],
                "subtitles": [["subtitleId": "profile-sub", "lang": "cs", "addonName": "Czech"]],
            ]).data)
        }
        server.on("GET /api/meta/movie/tt2", ["id": "tt2", "type": "movie", "name": "Film"])
        server.on("GET /api/subtitle/profile-sub", { _ in Reply(body: Data("WEBVTT\n".utf8)) })
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "Film.mp4", "converted": false, "size": 10, "duration": 10, "texts": [],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 10, "audioTracks": [], "subtitleTracks": [], "audioTrack": 0,
                         "subtitleTrack": .null, "quality": .null, "hardware": false, "acceleration": false],
        ], status: 201)
        let keeper = keeper(store, server, carrier)
        let profile: JSON = ["profileId": "profile-1", "revision": 7]

        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt2", "videoId": "tt2", "title": "Film", "profile": profile]])

        XCTAssertTrue(server.bodies("POST /api/device-source").isEmpty)
        await until("the profile is asked for") { carrier.handed.count == 1 }
        XCTAssertEqual(timeout.value, 100)
        XCTAssertEqual(server.bodies("POST /api/device-source").last!["profile"], profile)
        XCTAssertEqual(server.bodies("POST /api/device-download").last!["sourceId"], "picked")
        XCTAssertEqual(store.titles.first!["subtitles"].items.map { $0["lang"] }, ["cs"])
    }

    func testAProfileThatFindsALibraryFileBecomesThatLibraryTitleAndDropsADuplicate() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        let duplicate = await readyLibraryTitle(store, path: "Films/Film.mp4")
        server.on("POST /api/device-source", ["kind": "library", "path": "Films/Film.mp4"])
        libraryHandlers(server, rows: ["Films": libraryFolder("Films"), "Films/Film.mp4": libraryVideo("Films/Film.mp4")])
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt4", "videoId": "tt4", "title": "Film",
                      "profile": ["profileId": "p", "revision": 1]]])
        await until("the duplicate is dropped") { store.titles.count == 1 }

        XCTAssertEqual(store.titles.map(\.id), [duplicate.id])
        XCTAssertTrue(carrier.handed.isEmpty)
    }

    func testAnEpisodeGetsTheShowsFolderItsSeasonAndItsOwnStill() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store([
            ["id": "lib_series", "name": "Shows", "kind": "series"],
            ["id": "lib_films", "name": "Films", "kind": "movie"],
        ])
        let still = "/api/image/still"
        server.on("GET /api/meta/series/tt9", [
            "id": "tt9", "type": "series", "name": "Show", "description": "A show.", "year": "2020",
            "poster": "/api/image/poster", "background": "/api/image/wide",
            "videos": [["id": "tt9:2:3", "season": 2, "episode": 3, "title": "The Third", "thumbnail": .string(still)]],
        ])
        server.on("GET /api/subtitles/series/tt9:2:3", [])
        for name in ["poster", "wide", "still"] { server.on("GET /api/image/" + name, { _ in Reply(body: Data([1])) }) }
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "episode.mp4", "converted": false, "size": 20, "duration": 50, "texts": [], "playback": [:],
        ], status: 201)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "catalogue", "type": "series", "id": "tt9", "videoId": "tt9:2:3", "title": "Show",
                      "year": "2020", "season": 2, "episode": 3, "sourceId": "episode-source"]])
        await until("the episode is handed over") { carrier.handed.count == 1 }

        let title = store.titles.first!
        XCTAssertEqual(title.path, "lib_series/Show/Season 02/Show S02E03.mp4")
        XCTAssertEqual(title.trail.map { $0["path"].words }, ["lib_series", "lib_series/Show", "lib_series/Show/Season 02", title.path])
        XCTAssertEqual(title.trail.last?["catalogName"], "The Third")
        XCTAssertEqual(title.trail.last?["episodeName"], "The Third")
        XCTAssertEqual(title.trail.last?["poster"].words.hasPrefix("/api/library/thumb?kept="), true)
        XCTAssertEqual(title["identity"]["bound"], ["type": "series", "id": "tt9", "name": "Show", "season": 2, "episode": 3])
        XCTAssertEqual(title["identity"]["key"], "lib_series/Show")
    }

    func testAnEpisodeOfAMediaServerIsAskedForWhenItsTurnComes() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: [:])
        server.on("GET /api/remote-libraries/rlib_a/items/e 1/sources", ["streams": [
            ["sourceId": "closed", "playable": true, "capabilities": ["downloadToDevice": false]],
            ["sourceId": "own", "playable": true, "capabilities": ["downloadToDevice": true]],
        ]])
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "episode.mp4", "converted": false, "size": 20, "duration": 50, "texts": [], "playback": [:],
        ], status: 201)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "catalogue", "type": "series", "title": "Show", "season": 1, "episode": 1, "episodeTitle": "Pilot",
                      "remote": ["libraryId": "rlib_a", "itemId": "e 1", "seriesId": "show"]]])
        await until("the episode is handed over") { carrier.handed.count == 1 }

        XCTAssertEqual(server.bodies("POST /api/device-download").last?["sourceId"], "own")
        XCTAssertTrue(server.bodies("POST /api/device-source").isEmpty)
        XCTAssertEqual(keeper.listed.items.first?["remote"], "rlib_a/e 1")
        XCTAssertEqual(keeper.listed.items.first?["remoteShow"], "rlib_a/show")
        let title = store.titles.first!
        XCTAssertEqual(title.trail.map { $0["titleId"] }, title.trail.map { _ in .null }, "no catalogue knows it")
        XCTAssertEqual(title["identity"]["match"], "unmatched")
        XCTAssertEqual(keeper.listed.items.first?["show"], "Show")
        XCTAssertNil(title.subject)
        XCTAssertEqual(store.titles.first?.path.hasSuffix("Show S01E01.mp4"), true)
    }

    func testTwoFilmsAndTwoShowsOfTheSameNameFromTwoLibrariesDoNotShareAFolder() async {
        let server = FakeServer(), store = store()
        libraryHandlers(server, rows: [:])
        server.fail("GET /api/remote-libraries/a/items/1/sources")
        let keeper = keeper(store, server, Carrier())
        let film = { (library: String, item: String) -> JSON in
            ["kind": "catalogue", "type": "movie", "title": "Video", "remote": ["libraryId": .string(library), "itemId": .string(item)]]
        }
        let part = { (library: String, episode: Int) -> JSON in
            ["kind": "catalogue", "type": "series", "title": "Show", "season": 1, "episode": .number(Double(episode)),
             "remote": ["libraryId": .string(library), "itemId": .string("e\(episode)"), "seriesId": "s"]]
        }
        let paths = { Set(store.titles.map(\.path)) }
        keeper.keep([film("a", "1"), film("b", "1"), film("a", "1"), part("a", 1), part("b", 1), part("b", 2)])
        XCTAssertEqual(paths(), ["Video/Video.mp4", "Video [2]/Video [2].mp4", "Show/Season 01/Show S01E01.mp4",
                                 "Show [2]/Season 01/Show [2] S01E01.mp4", "Show [2]/Season 01/Show [2] S01E02.mp4"])
        XCTAssertEqual(Set(keeper.listed.items.compactMap { $0["remote"].text }), ["a/1", "b/1", "a/e1", "b/e1", "b/e2"])

        keeper.remove(store.titles.filter { $0["wish"]["remote"]["libraryId"].string == "a" }.map(\.id))
        keeper.keep([film("b", "1"), part("b", 3)])
        XCTAssertEqual(paths(), ["Video [2]/Video [2].mp4", "Show [2]/Season 01/Show [2] S01E01.mp4",
                                 "Show [2]/Season 01/Show [2] S01E02.mp4", "Show [2]/Season 01/Show [2] S01E03.mp4"])
    }

    func testTheNextEpisodeOfANamesakeGoesToItsOwnFolder() {
        let store = store(), keeper = keeper(store, FakeServer(), Carrier())
        let part = { (id: String, episode: Int, from: JSON) -> JSON in
            JSON.object(["kind": "catalogue", "type": "series", "id": .string(id), "title": "Show", "season": 1, "episode": .number(Double(episode))]
                .merging(from.fields ?? [:]) { $1 })
        }
        let profile: JSON = ["profile": ["profileId": "best", "revision": 1]]
        keeper.keep([part("tt1", 1, ["remote": ["libraryId": "a", "itemId": "x", "seriesId": "s"]]),
                     part("tt2", 1, ["remote": ["libraryId": "a", "itemId": "y", "seriesId": "z"]])])
        keeper.keep([part("tt2", 2, profile), part("tt1", 2, profile), part("tmdb:3", 3, profile)])
        XCTAssertEqual(Set(store.titles.map(\.path)), [
            "Show/Season 01/Show S01E01.mp4", "Show/Season 01/Show S01E02.mp4", "Show/Season 01/Show S01E03.mp4",
            "Show [2]/Season 01/Show [2] S01E01.mp4", "Show [2]/Season 01/Show [2] S01E02.mp4"])
    }

    func testNumbersOfTwoCataloguesAreOneShowUnlessSomethingSaysOtherwise() {
        let part = { (id: String, more: JSON) -> JSON in
            JSON.object(["kind": "catalogue", "type": "series", "id": .string(id), "title": "Show", "season": 1, "episode": 2, "sourceId": "s"]
                .merging(more.fields ?? [:]) { $1 })
        }
        let first = part("tt1", ["year": 2001, "episode": 1])
        let folder = { (asked: JSON) -> String? in
            let store = PocketStore(self.root.appending(path: UUID().uuidString), server: "http://tv.test:8090", account: "ada")
            let keeper = self.keeper(store, FakeServer(), Carrier())
            keeper.keep([first])
            keeper.keep([asked])
            return store.titles.first { $0.episode == 2 }?.path.split(separator: "/").first.map(String.init)
        }
        XCTAssertEqual(folder(part("tmdb:3", [:])), "Show")
        XCTAssertEqual(folder(part("tmdb:3", ["year": 2001])), "Show")
        XCTAssertEqual(folder(part("tmdb:3", ["year": 2015])), "Show [2]")
        XCTAssertEqual(folder(part("tmdb:3", ["ids": ["tmdb:3", "tt1"]])), "Show")
        XCTAssertEqual(folder(part("tmdb:3", ["ids": ["tmdb:3", "tt9"]])), "Show [2]", "the server knows it under another number")

        let store = store(), keeper = keeper(store, FakeServer(), Carrier())
        for one in [first, part("tmdb:3", ["episode": 3]), part("tt9", [:])] { keeper.keep([one]) }
        XCTAssertEqual(store.titles.first { $0.episode == 2 }?.path.hasPrefix("Show [2]/"), true, "the first show there still counts")
    }

    func testAMomentWithoutAWindowSendsNothingOfOneAccountInTheNameOfAnother() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        store.write("account", ["id": "ada-1", "username": "ada"])
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("GET /api/auth/me", ["id": "bob-1", "username": "bob"])
        var waiting = PocketTitle(path: "Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        waiting["wish"] = ["kind": "library", "path": "Film.mp4"]
        store.put(waiting)
        let other = keeper(store, server, carrier)
        await other.wake()
        XCTAssertTrue(server.lines.allSatisfy { $0.contains("/api/auth/me") }, "\(server.lines)")
        XCTAssertTrue(carrier.handed.isEmpty)
        XCTAssertEqual(store.titles.first?.state, .waiting)
        other.retire()

        server.on("GET /api/auth/me", ["id": "ada-1", "username": "ada"])
        let own = keeper(store, server, carrier)
        await own.wake()
        await until("the film is handed over") { carrier.handed.count == 1 }
    }

    func testTheSameTitleOfTwoLibrariesStaysOne() {
        let store = store(), keeper = keeper(store, FakeServer(), Carrier())
        for library in ["a", "b"] {
            keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt1", "title": "Film", "remote": ["libraryId": .string(library), "itemId": "1"]]])
        }
        XCTAssertEqual(store.titles.map(\.path), ["Film/Film.mp4"])
    }

    func testAChosenVersionOfAMediaServerIsKeptAndItsTitleMarked() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: [:])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "clip.mp4", "converted": false, "size": 20, "duration": 50, "texts": [], "playback": [:]], status: 201)
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "catalogue", "type": "movie", "title": "Clip", "sourceId": "chosen", "remote": ["libraryId": "a", "itemId": "1"]]])
        await until("the film is handed over") { carrier.handed.count == 1 }
        XCTAssertEqual(server.bodies("POST /api/device-download").last?["sourceId"], "chosen")
        XCTAssertFalse(server.lines.contains { $0.contains("remote-libraries") })
        XCTAssertEqual(keeper.listed.items.first?["remote"], "a/1")
    }

    func testAMediaServerDownloadKeepsTheStableProgressIdentityItWasGiven() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        let remote = "remote:" + String(repeating: "d", count: 64)
        server.on("GET /api/remote-libraries/rlib_a/items/1/sources", ["streams": [[
            "sourceId": "server-source", "name": "Remote film", "playable": true, "subtitles": [],
            "capabilities": ["downloadToDevice": true],
            "remoteItem": ["libraryId": "rlib_a", "itemId": "1", "mediaSourceId": "v1", "progressKey": .string(remote)],
        ]]])
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "remote.mp4", "converted": false, "size": 100, "duration": 100,
            "texts": [], "playback": [:],
        ], status: 201)
        let keeper = keeper(store, server, carrier)

        keeper.keep([["kind": "catalogue", "type": "movie", "title": "Remote film", "remote": ["libraryId": "rlib_a", "itemId": "1"]]])
        await until("the remote original is handed over") { carrier.handed.count == 1 }

        let saved = try! XCTUnwrap(store.titles.first)["offlineRemote"]
        XCTAssertEqual(saved["progressKey"].text, remote)
        XCTAssertEqual(saved["mediaSourceId"].text, "v1")
        XCTAssertEqual(saved["libraryId"].text, "rlib_a")
    }

    func testTheRoomLeftIsToldInStepsAndWithoutTheReserve() {
        let keeper = keeper(store(), FakeServer(), Carrier(), room: { PocketKeeper.spare + 1_234_567_890 })
        XCTAssertEqual(keeper.network["free"], 1_200_000_000)
    }

    func testAStoredWishGoesOnAfterTheAppStartsAgain() async {
        let firstServer = FakeServer()
        firstServer.fail("GET /api/library/browse")
        let firstCarrier = Carrier()
        let firstStore = store()
        let first = keeper(firstStore, firstServer, firstCarrier)
        first.keep([["kind": "library", "path": "Film/Film.mp4"]])
        await first.pump()
        let wish = firstStore.titles.first!["wish"]
        XCTAssertEqual(wish, ["kind": "library", "path": "Film/Film.mp4"])

        let server = FakeServer()
        let carrier = Carrier()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")])
        let store = PocketStore(root, server: "http://tv.test:8090", account: "ada")
        let restarted = keeper(store, server, carrier)

        await restarted.resume()

        XCTAssertEqual(carrier.handed.count, 1)
        XCTAssertEqual(store.titles.first?["wish"], wish)
    }

    func testCatalogueRefusalsKeepTheirReasonAndDoNotRetry() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        server.on("POST /api/device-source", ["error": "No source", "messageKey": "err.noMatchingSource"], status: 404)
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt404", "videoId": "tt404", "title": "Missing",
                      "profile": ["profileId": "p", "revision": 1]]])
        await until("no source is reported") { store.titles.first?.state == .failed }
        XCTAssertEqual(store.titles.first?.reason, "err.noMatchingSource")
        XCTAssertEqual(server.bodies("POST /api/device-source").count, 1)
        XCTAssertTrue(carrier.handed.isEmpty)
    }

    func testAnUnplayableCatalogueSourceFailsWithTheServersReason() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        server.on("POST /api/device-source", [
            "kind": "stream", "stream": ["sourceId": "source", "name": "Film", "playable": true],
            "subtitles": [],
        ])
        server.on("GET /api/meta/movie/tt409", ["id": "tt409", "type": "movie", "name": "Film"])
        server.on("POST /api/device-download", ["error": "Cannot play", "messageKey": "err.pocketUnplayable"], status: 409)
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tt409", "videoId": "tt409", "title": "Film",
                      "profile": ["profileId": "p", "revision": 1]]])
        await until("the source is refused") { store.titles.first?.state == .failed }
        XCTAssertEqual(store.titles.first?.reason, "err.pocketUnplayable")
        XCTAssertEqual(server.bodies("POST /api/device-download").count, 1)
    }

    func testATitleWaitsForRoomWhileAnotherIsOnItsWayAndFailsOnlyWhenItStillDoesNotFit() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        let clock = Box(Date(timeIntervalSince1970: 1_800_000_000))
        var small = PocketTitle(path: "A/Small.mp4", addedAt: PocketServer.stamp(clock.value))
        small["wish"] = ["kind": "library", "path": "A/Small.mp4"]
        clock.value.addTimeInterval(1)
        var large = PocketTitle(path: "B/Large.mp4", addedAt: PocketServer.stamp(clock.value))
        large["wish"] = ["kind": "library", "path": "B/Large.mp4"]
        libraryHandlers(server, rows: [
            "A": libraryFolder("A"), "A/Small.mp4": libraryVideo("A/Small.mp4").with("label", "Small"),
            "B": libraryFolder("B"), "B/Large.mp4": libraryVideo("B/Large.mp4").with("label", "Large"),
        ])
        let ticket = [
            "url": "/ticket", "filename": "film.mp4", "converted": false, "duration": 100, "texts": [],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "audioTracks": [], "subtitleTracks": [], "audioTrack": 0,
                         "subtitleTrack": .null, "quality": .null, "hardware": false, "acceleration": false],
        ] as [String: JSON]
        server.on("POST /api/device-download") { request in
            let title = (try? JSON(data: request.httpBody!))?["title"].words ?? ""
            return Reply(status: 201, body: JSON.object(ticket.merging(["size": .number(title == "Large" ? 60 : 20)]) { $1 }).data)
        }
        let keeper = keeper(store, server, carrier, room: { PocketKeeper.spare + 50 })
        store.put(small)
        store.put(large)

        await keeper.resume()
        await until("the fitting film is handed over") { carrier.handed.count == 1 }
        let asked = server.bodies("POST /api/device-download").count
        await until("the large one was asked about") { asked == 2 || server.bodies("POST /api/device-download").count == 2 }
        await keeper.pump()
        XCTAssertEqual(store.titles.first { $0.path == "A/Small.mp4" }?.state, .loading)
        XCTAssertEqual(store.titles.first { $0.path == "B/Large.mp4" }?.state, .waiting)
        XCTAssertEqual(carrier.handed.count, 1)

        keeper.remove(small.id)
        await until("the large one does not fit even alone") { store.titles.first?.state == .failed }
        XCTAssertEqual(store.titles.first?.reason, "err.noSpace")
    }

    func testAtMostThirtyFilesAreHandedOverAtOnce() async throws {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        var rows: [String: JSON] = ["Films": libraryFolder("Films", count: 31)]
        var requests: [JSON] = []
        for number in 1...31 {
            let path = "Films/\(number).mp4"
            rows[path] = libraryVideo(path)
            requests.append(["kind": "library", "path": .string(path)])
        }
        libraryHandlers(server, rows: rows, size: 10)
        let keeper = keeper(store, server, carrier)

        keeper.keep(requests)
        await until("the carrier has thirty files") { carrier.handed.count == 30 }
        guard carrier.handed.count == 30 else { return XCTFail("only \(carrier.handed.count) were handed over") }
        XCTAssertEqual(store.titles.filter { $0.state == .loading }.count, 30)
        XCTAssertEqual(store.titles.filter { $0.state == .waiting }.count, 1)

        carrier.arrive(carrier.handed[0].id, Data(count: 10), length: 10)
        await until("the waiting file takes the freed place") { carrier.handed.count == 31 }
    }

    func testOriginalSizeIsExactAndConvertedSizeIsOnlyAnEstimate() async {
        for converted in [false, true] {
            try? FileManager.default.removeItem(at: root)
            let server = FakeServer()
            let carrier = Carrier()
            let store = store()
            libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")],
                            size: 100, converted: converted)
            let keeper = keeper(store, server, carrier)
            var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
            title["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
            store.put(title)
            title["trail"] = [["kind": "folder", "path": "Film", "name": "Film"], ["kind": "file", "path": "Film/Film.mp4", "label": "Film"]]
            store.put(title)

            await keeper.pump()
            await until("the transfer starts") { carrier.handed.count == 1 }
            guard carrier.handed.count == 1 else { return XCTFail("the transfer did not start") }
            carrier.arrive(carrier.handed[0].id, Data(count: 90), length: nil)
            if !converted {
                for expected in 2...3 {
                    await until("automatic try \(expected) starts") { carrier.handed.count == expected }
                    guard carrier.handed.count == expected else { return XCTFail("automatic try \(expected) did not start") }
                    carrier.arrive(carrier.handed[expected - 1].id, Data(count: 90), length: nil)
                }
            }
            await until("the title settles") { store.title(title.id)?.state == .ready || store.title(title.id)?.state == .failed }

            XCTAssertEqual(store.title(title.id)?.state, converted ? .ready : .failed)
            if !converted { XCTAssertEqual(store.title(title.id)?.reason, "err.downloadIncomplete") }
        }
    }

    func testArrivalChecksPlayabilityAndWritesOnlyNonemptyTextTracksAsVTT() async throws {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")], size: 20)
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "film.mp4", "converted": false, "size": 20, "duration": 100, "texts": [["lang": "cs"], ["lang": "en"], ["lang": "de", "forced": true]],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "audioTracks": [], "subtitleTracks": [], "audioTrack": 0,
                         "subtitleTrack": .null, "quality": .null, "hardware": false, "acceleration": false],
        ], status: 201)
        let cues = [[PocketCue(start: 1, end: 2, text: "A & <B> --> C\n\nnext")], [], [PocketCue(start: 3661.234, end: 3662.5, text: "late")]]
        let keeper = keeper(store, server, carrier, look: { _ in PocketLook(playable: true, duration: 99, texts: cues) })
        var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
        title["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film"], ["kind": "file", "path": "Film/Film.mp4", "label": "Film"]]
        store.put(title)

        await keeper.pump()
        await until("the transfer starts") { carrier.handed.count == 1 }
        carrier.arrive(carrier.handed[0].id, Data(count: 20), length: 20)
        await until("the text tracks are written") { store.title(title.id)?.state == .ready }

        guard let ready = store.title(title.id), ready.state == .ready else { return XCTFail("the title did not become ready") }
        let folder = store.folder(of: ready.id)
        XCTAssertEqual(ready["subtitles"].items.map { $0["file"] }, ["text-0.vtt", "text-2.vtt"])
        XCTAssertEqual(ready["subtitles"].items.map { $0["lang"] }, ["cs", "de"])
        XCTAssertEqual(ready["subtitles"].items[1]["forced"], true)
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.appending(path: "text-1.vtt").path))
        let first = try String(contentsOf: folder.appending(path: "text-0.vtt"), encoding: .utf8)
        XCTAssertEqual(first, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nA &amp; &lt;B&gt; --&gt; C\nnext\n")
        let second = try String(contentsOf: folder.appending(path: "text-2.vtt"), encoding: .utf8)
        XCTAssertEqual(second, "WEBVTT\n\n01:01:01.234 --> 01:01:02.500\nlate\n")
    }

    func testAFileThatCannotBePlayedFailsAtOnceAndOneCutShortIsFetchedAgain() async {
        for playable in [true, false] {
            let server = FakeServer()
            let carrier = Carrier()
            let store = store()
            libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")], size: 20)
            let keeper = keeper(store, server, carrier, look: { _ in PocketLook(playable: playable, duration: 96, texts: []) })
            var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
            title["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
            title["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film"]]
            store.put(title)
            await keeper.pump()
            for turn in 1...(playable ? 3 : 1) {
                await until("transfer \(turn) starts") { carrier.handed.count == turn }
                carrier.arrive(title.id, Data(count: 20), length: 20)
            }
            await until("the invalid file fails") { store.title(title.id)?.state == .failed }
            XCTAssertEqual(store.title(title.id)?.reason, playable ? "err.downloadIncomplete" : "err.pocketUnplayable")
            XCTAssertFalse(FileManager.default.fileExists(atPath: store.file(title).path))
        }
    }

    private func film(_ source: String, title: String = "Heat") -> JSON {
        ["kind": "catalogue", "type": "movie", "id": "tt1", "videoId": "tt1", "title": .string(title), "year": "1995", "sourceId": .string(source)]
    }

    private func box(_ name: String, _ size: Int, body: Int? = nil) -> Data {
        var data = Data([UInt8(size >> 24 & 255), UInt8(size >> 16 & 255), UInt8(size >> 8 & 255), UInt8(size & 255)] + Array(name.utf8))
        data.append(Data(count: body ?? size - 8))
        return data
    }

    func testAFileCutOffOnItsWayIsNotWholeWhateverItSaysAboutItself() throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let file = root.appending(path: "film.mp4")
        func whole(_ data: Data) throws -> Bool { try data.write(to: file); return PocketFile.isWhole(file) }
        let head = box("ftyp", 24) + box("moov", 40)
        XCTAssertTrue(try whole(head + box("mdat", 100)))
        XCTAssertFalse(try whole(head + box("mdat", 100, body: 60)))
        XCTAssertTrue(try whole(head + box("moof", 30) + box("mdat", 50) + box("moof", 30) + box("mdat", 50)))
        XCTAssertFalse(try whole(head + box("moof", 30) + box("mdat", 50) + box("moof", 30, body: 10)))
        XCTAssertTrue(try whole(head + box("mdat", 0, body: 60)))
        let large = Data([0, 0, 0, 1] + Array("mdat".utf8) + [0, 0, 0, 0, 0, 0, 0, 80])
        XCTAssertTrue(try whole(head + large + Data(count: 64)))
        XCTAssertFalse(try whole(head + large + Data(count: 60)))
    }

    func testWhatAConvertedFilmWasFilledUpWithIsCutOff() throws {
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let file = root.appending(path: "film.mp4")
        func trimmed(_ data: Data) throws -> (Int?, Int) {
            try data.write(to: file)
            return (PocketFile.trim(file), try Data(contentsOf: file).count)
        }
        let film = box("ftyp", 24) + box("moov", 40) + box("moof", 30) + box("mdat", 50)
        XCTAssertTrue(try trimmed(film + box("free", 500)) == (144, 144))
        XCTAssertTrue(try trimmed(film + box("free", 500, body: 60)) == (144, 144))
        XCTAssertTrue(try trimmed(film + box("mfra", 60) + box("free", 500)) == (204, 204))
        let wide = Data([0, 0, 0, 1] + Array("free".utf8) + [0, 0, 0, 0, 0, 0, 0, 80])
        XCTAssertTrue(try trimmed(film + wide + Data(count: 64)) == (144, 144))
        XCTAssertTrue(try trimmed(film) == (nil, 144))
        XCTAssertTrue(try trimmed(box("ftyp", 24) + box("free", 20) + box("mdat", 50)) == (nil, 94))
        XCTAssertTrue(try trimmed(film + box("mdat", 100, body: 10)) == (nil, 162))
    }

    func testRestartOnlyReplacesAPartialTransferMissingFromTheSystem() async throws {
        let server = FakeServer(), carrier = Carrier()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        let first = keeper(store(), server, carrier)
        first.keep([["kind": "library", "path": "Film.mp4"]])
        await until("first transfer") { carrier.handed.count == 1 }
        let id = try XCTUnwrap(carrier.handed.first?.id)
        carrier.told?(id, .received(40, of: 100))

        let attached = keeper(PocketStore(root, server: "http://tv.test:8090", account: "ada"), server, carrier)
        await attached.resume()
        XCTAssertEqual(carrier.handed.count, 1)
        XCTAssertTrue(carrier.stopped.isEmpty)

        let fresh = Carrier()
        let disk = PocketStore(root, server: "http://tv.test:8090", account: "ada")
        let restarted = keeper(disk, server, fresh)
        await restarted.resume()
        XCTAssertEqual(fresh.handed.map(\.id), [id])
        XCTAssertFalse(try XCTUnwrap(fresh.handed.first).resume)
        XCTAssertEqual(server.bodies("POST /api/device-download").count, 2)
        let bytes = Data(repeating: 7, count: 100)
        fresh.arrive(id, bytes, length: bytes.count)
        await until("complete copy after restart") { restarted.titles.first?.isReady == true }
        XCTAssertEqual(disk.titles.count, 1)
        XCTAssertEqual(try Data(contentsOf: disk.file(XCTUnwrap(disk.title(id)))), bytes)
    }

    func testABrokenConversionGoesOnWhereItStoppedButNotForEverAtTheSamePlace() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": true, "size": 700, "duration": 100, "texts": [], "playback": [:]], status: 201)
        let keeper = keeper(store, server, carrier, look: { _ in PocketLook(playable: true, duration: 100, texts: []) })
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the first transfer") { carrier.handed.count == 1 }
        let id = carrier.handed[0].id
        for (step, bytes) in [200, 400].enumerated() {
            carrier.told?(id, .received(bytes, of: 700))
            carrier.told?(id, .failed(offline: true, resuming: true))
            await until("it goes on") { carrier.handed.count == step + 2 }
            XCTAssertTrue(carrier.handed[step + 1].resume)
        }
        carrier.told?(id, .failed(offline: false, resuming: true))
        await until("it starts over") { carrier.handed.count == 4 }
        XCTAssertFalse(carrier.handed[3].resume)
        carrier.arrive(id, box("ftyp", 24) + box("moov", 40) + box("moof", 30) + box("mdat", 50) + box("free", 556), length: 700)
        await until("it is ready") { keeper.titles.first?.isReady == true }
        XCTAssertEqual(keeper.titles.first?.size, 144)
    }

    func testWhatCameOfAFilmThatGaveUpIsLetGo() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": true, "size": 700, "duration": 100, "texts": [], "playback": [:]], status: 201)
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        for step in 1...6 {
            await until("transfer \(step)") { carrier.handed.count == step }
            XCTAssertTrue(carrier.stopped.isEmpty)
            carrier.told?(carrier.handed[0].id, .failed(offline: false, resuming: true))
        }
        await until("it gave up") { keeper.titles.first?.state == .failed }
        XCTAssertEqual(carrier.stopped, [carrier.handed[0].id])
    }

    func testTheTransferCorrectsAGuessedSize() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": true, "size": 700, "duration": 100, "texts": [], "playback": [:]], status: 201)
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the transfer") { carrier.handed.count == 1 }
        let id = carrier.handed[0].id
        func told() -> [Double?] { keeper.listed.items.flatMap { [$0["received"].double, $0["size"].double] } }
        carrier.told?(id, .received(500, of: nil))
        XCTAssertEqual(told(), [500, 700])
        carrier.told?(id, .received(800, of: nil))
        XCTAssertEqual(told(), [800, nil], "more came than was promised")
        carrier.told?(id, .received(900, of: 2_000))
        XCTAssertEqual(told(), [900, 2_000])
    }

    func testTheSystemHearsThatTheQueueIsAtWorkUntilEverythingIsHandedOver() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": false, "size": 100, "duration": 100, "texts": [], "playback": [:]], status: 201)
        let keeper = keeper(store, server, carrier)
        var heard: [(Bool, Int)] = []
        keeper.working = { heard.append(($0, carrier.handed.count)) }
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the queue rests") { heard.last?.0 == false }
        XCTAssertEqual(heard.first?.0, true)
        XCTAssertEqual(heard.last?.1, 1)
        XCTAssertTrue(keeper.expects)
    }

    func testALongFilmThatMissesAMinuteIsFetchedOnceMoreAndTakenWhenItIsTheSame() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": true, "size": 100, "duration": 6000, "texts": [], "playback": ["duration": 6000]], status: 201)
        let keeper = keeper(store, server, carrier, look: { _ in PocketLook(playable: true, duration: 5940, texts: []) })
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the first transfer") { carrier.handed.count == 1 }
        carrier.arrive(carrier.handed[0].id, Data(count: 100))
        await until("the second transfer") { carrier.handed.count == 2 }
        carrier.arrive(carrier.handed[1].id, Data(count: 100))
        await until("it is taken") { keeper.titles.first?.isReady == true }
    }

    func testNothingIsAskedForOrToldInTheNameOfAnotherAccount() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        store.write("account", ["id": "ada-1", "username": "ada"])
        store.write("events", [["id": "e1", "kind": "progress", "key": "movie:tt1", "at": "2026-01-01T00:00:00.000Z", "body": [:]]])
        server.on("GET /api/auth/me", ["id": "bob-1", "username": "bob"])
        server.on("POST /api/progress/offline", ["results": [["id": "e1", "outcome": "applied"]]])
        let client = makeClient(server)
        let keeper = PocketKeeper(client, store, carrier: carrier, look: { _ in nil }, room: { PocketKeeper.spare + 10_000 })
        client.forgetSession()
        await keeper.meet()
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the queue went round") { server.lines.filter { $0.contains("/api/auth/me") }.count >= 2 }
        XCTAssertTrue(server.lines.allSatisfy { $0.contains("/api/auth/me") }, "\(server.lines)")
        XCTAssertEqual(store.read("events").items.count, 1)
        XCTAssertEqual(store.read("account")["id"], "ada-1")
        XCTAssertEqual(keeper.titles.first?.state, .waiting)
        keeper.retire()
    }

    func testANewAccountOfTheSameNameTakesTheOldOnesPlace() throws {
        let old = PocketStore(root, server: "http://tv.test:8090", account: "ada-1"), other = PocketStore(root, server: "http://tv.test:8090", account: "bob-1")
        for (store, id, name) in [(old, "ada-1", "ada"), (other, "bob-1", "bob")] {
            store.put(PocketTitle(path: "Film.mp4", addedAt: "2026-01-01T00:00:00.000Z"))
            store.forgetReplaced(by: ["id": .string(id), "username": .string(name)])
        }
        let new = PocketStore(root, server: "http://tv.test:8090", account: "ada-2")
        XCTAssertTrue(new.titles.isEmpty)
        new.forgetReplaced(by: ["id": "ada-2", "username": "ada"])
        XCTAssertFalse(FileManager.default.fileExists(atPath: old.folder.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: other.folder.path))
    }

    func testAMendThatFindsLessKeepsThePicturesThatAreHere() async throws {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        server.on("GET /api/auth/me", ["id": "ada-1", "username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("GET /api/image/wide", { _ in Reply(status: 404, body: Data()) })
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the transfer") { carrier.handed.count == 1 }
        carrier.arrive(carrier.handed[0].id, Data(count: 100))
        await until("ready") { keeper.titles.first?.isReady == true }
        let poster = try XCTUnwrap(keeper.titles.first?.item["poster"].text)

        server.on("GET /api/image/poster", { _ in Reply(status: 404, body: Data()) })
        await keeper.meet()
        XCTAssertEqual(keeper.titles.first?.item["poster"].text, poster)
        server.on("GET /api/image/poster", { _ in Reply(body: Data([7])) })
        server.on("GET /api/image/wide", { _ in Reply(body: Data([8])) })
        await keeper.meet()
        let title = try XCTUnwrap(keeper.titles.first)
        XCTAssertNotEqual(title.item["poster"].text, poster)
        XCTAssertNotNil(title.item["wide"].text)
        XCTAssertFalse(title["lacks"].isTrue)
        XCTAssertEqual(try FileManager.default.contentsOfDirectory(atPath: store.folder(of: title.id).path).filter { $0.hasPrefix("picture-") }.count, 2)
    }

    func testAFilmIsKeptOnceWhateverSourceItComesFromAndAnotherSourceReplacesAFailedOne() async {
        let store = store(), carrier = Carrier(), server = FakeServer()
        let keeper = keeper(store, server, carrier)
        keeper.keep([film("one")])
        keeper.keep([film("two"), film("three", title: "Heat, another name")])
        XCTAssertEqual(store.titles.map { $0["wish"]["sourceId"] }, ["one"])

        var failed = store.titles[0]
        failed.state = .failed
        store.put(failed)
        keeper.keep([film("two")])
        XCTAssertEqual(store.titles.map { $0["wish"]["sourceId"] }, ["two"])
        XCTAssertEqual(store.titles[0].state, .waiting)
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.folder(of: failed.id).path))
    }

    func testASeasonGoesFromItsFirstEpisode() async {
        let store = store(), carrier = Carrier(), server = FakeServer()
        server.on("GET /api/meta/series/tt9", ["id": "tt9", "type": "series", "name": "Show", "videos": .array((1...8).map { number in
            ["id": .string("tt9:1:\(number)"), "season": 1, "episode": .number(Double(number)), "released": number > 6 ? "2999-01-01T00:00:00.000Z" : "2020-01-01T00:00:00.000Z"]
        })])
        server.on("GET /api/subtitles/series/tt9%3A1%3A1", [])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "e.mp4", "converted": true, "size": 20, "duration": 50, "texts": [], "playback": [:]], status: 201)
        let keeper = keeper(store, server, carrier)
        keeper.keep([10, 2, 1].map { number in
            ["kind": "catalogue", "type": "series", "id": "tt9", "videoId": .string("tt9:1:\(number)"), "title": "Show", "season": 1,
             "episode": .number(Double(number)), "sourceId": .string("source-\(number)")]
        })
        await until("all go") { carrier.handed.count == 3 }
        XCTAssertEqual(server.bodies("POST /api/device-download").map { $0["sourceId"] }, ["source-1", "source-2", "source-10"])
        XCTAssertEqual(store.titles[0].trail.prefix(2).map { $0["knownCount"] }, [6, 6], "episodes still to come do not count")
    }

    func testSubtitlesThatCameWithTheSourceAreKeptAndOthersAreAskedForWhenThereAreNone() async {
        for own in [true, false] {
            try? FileManager.default.removeItem(at: root)
            let store = store(), carrier = Carrier(), server = FakeServer()
            let mine: JSON = own ? [["subtitleId": "own", "lang": "cze"], ["subtitleId": "other", "lang": "fr"]] : []
            server.on("POST /api/device-source", ["kind": "stream", "stream": ["sourceId": "picked", "subtitles": mine], "subtitles": []])
            server.on("GET /api/meta/movie/tt1", ["id": "tt1", "type": "movie", "name": "Heat"])
            server.on("GET /api/subtitles/movie/tt1", [["subtitleId": "asked", "lang": "cs"]])
            for name in ["own", "asked"] { server.on("GET /api/subtitle/\(name)", { _ in Reply(body: Data(name.utf8)) }) }
            server.on("POST /api/device-download", ["url": "/ticket", "filename": "h.mp4", "converted": true, "duration": 50, "texts": [], "playback": [:]], status: 201)
            let keeper = keeper(store, server, carrier)
            keeper.keep([film("").with("sourceId", .null).with("profile", ["profileId": "p", "revision": 1])])
            await until("the film goes") { carrier.handed.count == 1 }
            let place = store.folder(of: store.titles[0].id).appending(path: "subtitle-0.vtt")
            XCTAssertEqual(store.titles[0]["subtitles"].items.count, 1)
            XCTAssertEqual(try? String(contentsOf: place, encoding: .utf8), own ? "own" : "asked")
        }
    }

    func testAPictureTheServerDidNotHaveYetIsFetchedAtTheNextMeeting() async throws {
        let store = store(), carrier = Carrier(), server = FakeServer()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")], size: 20)
        server.on("GET /api/image/poster", { _ in Reply(status: 404, body: Data()) })
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "library", "path": "Film/Film.mp4"]])
        await until("the film goes") { carrier.handed.count == 1 }
        let id = carrier.handed[0].id
        carrier.arrive(id, Data(count: 20), length: 20)
        await until("the film is ready") { store.title(id)?.isReady == true }
        XCTAssertEqual(store.title(id)?.item["poster"], .null)

        server.on("GET /api/image/poster", { _ in Reply(body: Data([7])) })
        server.on("GET /api/auth/me", ["user": ["id": "u1", "username": "ada", "role": "admin"]])
        server.on("GET /api/settings", ["trackProgress": true])
        server.on("GET /api/libraries", [["id": "lib_1", "name": "Films", "type": "movie"]])
        await keeper.meet()
        guard let poster = store.title(id)?.item["poster"].text else { return XCTFail("still no poster") }
        let number = try XCTUnwrap(Int(poster.split(separator: "-").last ?? ""))
        XCTAssertEqual(try Data(contentsOf: store.folder(of: id).appending(path: PocketServer.pictureFile(number))), Data([7]))
        XCTAssertEqual(store.title(id)?.isReady, true)
    }

    func testAnEpisodeKeepsTheCataloguesWordsAndTheDeviceAnswersWithTheEpisodesItHas() async throws {
        let server = FakeServer(), store = store(), carrier = Carrier()
        libraryHandlers(server, rows: [:])
        server.on("GET /api/subtitles/series/tt9%3A1%3A1", [])
        server.on("GET /api/subtitles/series/tt9%3A1%3A2", [])
        server.on("GET /api/meta/series/tt9", [
            "id": "tt9", "type": "series", "name": "Show", "description": "What it is about.", "genres": ["Drama"], "url": "https://example.org",
            "poster": "/api/image/poster", "links": [["name": "x"]],
            "videos": [["id": "tt9:1:1", "season": 1, "episode": 1, "title": "One"], ["id": "tt9:1:2", "season": 1, "episode": 2, "title": "Two"],
                       ["id": "tt9:1:3", "season": 1, "episode": 3, "title": "Three"]],
        ])
        server.on("GET /api/meta/series/tt9/extras", [
            "source": "tmdb", "people": [["name": "Somebody", "role": "cast", "photo": "/api/image/wide"]], "related": [["id": "tt10"]],
            "seasons": [["season": 1, "poster": "/api/image/poster"], ["season": 2, "poster": "/api/image/poster"]],
        ])
        server.on("GET /api/meta/series/tt9/seasons/1/ratings", [
            "episodes": [["episode": 1, "rating": 8, "votes": 20], ["episode": 2, "rating": 7, "votes": 20], ["episode": 3, "rating": 6, "votes": 20]],
            "texts": [["episode": 1, "title": "První"], ["episode": 3, "title": "Třetí"]],
            "seasonAirDates": [], "episodeNumbers": [1, 2, 3],
        ])
        let keeper = keeper(store, server, carrier)
        keeper.keep((1...2).map { number -> JSON in ["kind": "catalogue", "type": "series", "id": "tt9", "videoId": .string("tt9:1:\(number)"), "title": "Show",
                                                     "season": 1, "episode": .number(Double(number)), "sourceId": .string("s\(number)")] })
        await until("both are on their way") { carrier.handed.count == 2 }
        for title in store.titles {
            _ = try store.prepare(title.id)
            try Data([1]).write(to: store.file(title))
            var ready = title
            ready.state = .ready
            store.put(ready)
        }
        let device = PocketServer(store, version: "1")
        let meta = json(device.answer(PocketRequest("GET", URL(string: "http://x/api/meta/series/tt9?language=cs")!)))
        XCTAssertEqual(store.episodeChoices("tt9").last, ["season": 1, "episode": 3, "videoId": "tt9:1:3"])
        XCTAssertEqual(meta["description"].string, "What it is about.")
        XCTAssertEqual(meta["videos"].items.map { $0["title"].words }, ["One", "Two"])
        XCTAssertEqual(meta["genres"], ["Drama"])
        XCTAssertTrue(store.titles.allSatisfy { !$0["lacks"].isTrue })
        XCTAssertTrue(meta["url"].isNull)
        XCTAssertTrue(meta["links"].isNull)
        XCTAssertTrue(meta["poster"].words.hasPrefix("/api/library/thumb?kept="))
        let extras = json(device.answer(PocketRequest("GET", URL(string: "http://x/api/meta/series/tt9/extras")!)))
        XCTAssertTrue(extras["people"].items.first?["photo"].words.hasPrefix("/api/library/thumb?kept=") ?? false)
        XCTAssertEqual(extras["related"].items.count, 0)
        XCTAssertEqual(extras["seasons"].items.count, 1)
        let facts = json(device.answer(PocketRequest("GET", URL(string: "http://x/api/meta/series/tt9/seasons/1/ratings")!)))
        XCTAssertEqual(Set(facts["episodes"].items.compactMap { $0["rating"].int }), [8, 7])
        XCTAssertEqual(facts["texts"].items.map { $0["title"].words }, ["První"])
        XCTAssertEqual(Set(facts["episodeNumbers"].items.compactMap(\.int)), [1, 2])
        XCTAssertEqual(device.answer(PocketRequest("GET", URL(string: "http://x/api/meta/series/tt9/seasons/2/ratings")!)).status, 503)
        XCTAssertEqual(device.answer(PocketRequest("GET", URL(string: "http://x/api/meta/series/other")!)).status, 503)
    }

    func testTheDisplayStaysOnOnlyWhenAskedAndWhileSomethingComes() async {
        let server = FakeServer(), carrier = Carrier(), store = store(), clock = Box(Date())
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        let keeper = keeper(store, server, carrier, now: { clock.value })
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the transfer") { carrier.handed.count == 1 }
        XCTAssertEqual(keeper.network["staysLit"].bool, false)
        XCTAssertFalse(keeper.lightsDisplay, "off until the person asks")
        keeper.stayLit(true)
        XCTAssertEqual(keeper.network["staysLit"].bool, true)
        XCTAssertTrue(keeper.lightsDisplay)
        clock.value += PocketKeeper.litFor + 1
        XCTAssertFalse(keeper.lightsDisplay, "nothing comes")
        let id = carrier.handed[0].id
        carrier.told?(id, .received(10, of: nil))
        XCTAssertTrue(keeper.lightsDisplay)
        XCTAssertTrue(self.keeper(store, server, Carrier()).staysLit, "kept for the next start")
        keeper.remove(id)
        XCTAssertFalse(keeper.lightsDisplay)
    }

    func testFilmsWaitForWiFiUntilMobileDataAreAllowed() async {
        let server = FakeServer(), store = store(), carrier = Carrier()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")])
        let keeper = keeper(store, server, carrier)
        keeper.moved(onMobile: true)
        keeper.keep([["kind": "library", "path": "Film/Film.mp4"]])
        await until("the film is handed over") { carrier.handed.count == 1 }
        guard carrier.handed.count == 1 else { return }
        XCTAssertFalse(carrier.handed[0].request.allowsCellularAccess, "the system holds it until there is Wi-Fi")
        keeper.allowMobile(true)
        await until("it starts anew with the permission") { carrier.handed.count == 2 }
        guard carrier.handed.count == 2 else { return }
        XCTAssertTrue(carrier.handed[1].request.allowsCellularAccess)
        XCTAssertEqual(carrier.stopped, [carrier.handed[0].id])
        XCTAssertTrue(store.read("mobile").isTrue)
        keeper.moved(onMobile: false)
        keeper.moved(onMobile: true)
        XCTAssertEqual(carrier.stopped.count, 1, "a permitted film goes on when the network changes")
        let restarted = self.keeper(store, server, carrier)
        await restarted.resume()
        restarted.moved(onMobile: true)
        XCTAssertEqual(carrier.stopped.count, 1, "and after the app started again")
        restarted.moved(onMobile: false)
        restarted.allowMobile(false)
        await until("a permission taken back counts even on Wi-Fi") { carrier.handed.count == 3 }
        guard carrier.handed.count == 3 else { return }
        XCTAssertFalse(carrier.handed[2].request.allowsCellularAccess)
    }

    func testAChoiceMadeBeforeTheAppKnowsWhatIsOnItsWayCounts() async {
        let server = FakeServer(), store = store(), carrier = Carrier()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")])
        let first = keeper(store, server, carrier)
        first.allowMobile(true)
        first.keep([["kind": "library", "path": "Film/Film.mp4"]])
        await until("the film is handed over") { carrier.handed.count == 1 }
        let again = keeper(store, server, carrier)
        again.allowMobile(false)
        XCTAssertTrue(carrier.stopped.isEmpty)
        await again.resume()
        await until("it starts anew without the permission") { carrier.handed.count == 2 }
        XCTAssertEqual(carrier.stopped.count, 1)
        XCTAssertEqual(carrier.handed.last?.request.allowsCellularAccess, false)
    }

    func testATransferOfAnEarlierVersionThatMayUseMobileDataStartsAnew() async {
        let server = FakeServer(), store = store(), carrier = Carrier()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")])
        let first = keeper(store, server, carrier)
        first.keep([["kind": "library", "path": "Film/Film.mp4"]])
        await until("the film is handed over") { carrier.handed.count == 1 }
        var old = store.titles[0]
        old["mobile"] = .null
        store.put(old)
        carrier.running[old.id] = true
        let again = keeper(store, server, carrier)
        await again.resume()
        await until("it starts anew without the permission") { carrier.handed.count == 2 }
        XCTAssertEqual(carrier.stopped, [old.id])
        XCTAssertEqual(carrier.handed.last?.request.allowsCellularAccess, false)
    }

    func testAnOldTransferOfAWaitingFilmIsCalledOffBeforeANewOneStarts() async {
        let server = FakeServer(), store = store(), carrier = Carrier()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")])
        var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
        store.put(title)
        carrier.running[title.id] = true
        let keeper = keeper(store, server, carrier)
        await keeper.resume()
        await until("one new transfer") { carrier.handed.count == 1 }
        XCTAssertEqual(carrier.stopped, [title.id])
        XCTAssertEqual(store.title(title.id)?.state, .loading)
    }

    func testFactsOfAnotherNumberingAreNotKeptForAnEpisode() {
        let answer: JSON = ["episodes": [["episode": 1, "rating": 8]], "seasonAirDates": [["episode": 1, "airDate": "2024-02-01"]], "episodeNumbers": [1, 2]]
        XCTAssertNil(PocketKeeper.facts(answer, of: 1, among: [["episode": 1], ["episode": 2], ["episode": 3]]))
        XCTAssertNotNil(PocketKeeper.facts(answer, of: 1, among: [["episode": 1], ["episode": 2]]))
        XCTAssertNotNil(PocketKeeper.facts(answer, of: 1, among: [["episode": 1, "released": "2024-02-01"], ["episode": 3]]), "the page compares the dates")
        XCTAssertNil(PocketKeeper.facts(.null, of: 1, among: []))
    }

    func testNothingIsSweptWhileTheRecordsCannotBeReadYet() throws {
        let store = store()
        let title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        store.put(title)
        try Data(count: 10).write(to: store.file(title))
        let record = store.folder(of: title.id).appending(path: "title.json").path
        try FileManager.default.setAttributes([.posixPermissions: 0], ofItemAtPath: record)
        XCTAssertEqual(PocketStore(root, server: "http://tv.test:8090", account: "ada").sweep(), 0)
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: record)
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.file(title).path))
    }

    func testAnExpiredLinkIsPreparedAgainOnceByItself() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")], size: 20)
        server.on("POST /api/device-download", [
            "url": "/ticket", "filename": "film.mp4", "converted": false, "size": 20, "duration": 100, "texts": [],
            "playback": ["mode": "direct", "playlist": false, "offset": 0, "duration": 100, "audioTracks": [], "subtitleTracks": [], "audioTrack": 0,
                         "subtitleTrack": .null, "quality": .null, "hardware": false, "acceleration": false],
        ], status: 201)
        let keeper = keeper(store, server, carrier)
        var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
        title["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film"]]
        store.put(title)
        await keeper.pump()
        await until("the first transfer starts") { carrier.handed.count == 1 }
        carrier.arrive(carrier.handed[0].id, Data(), status: 404)
        await until("the link is prepared again") { carrier.handed.count == 2 }
        XCTAssertEqual(server.bodies("POST /api/device-download").count, 2)
        XCTAssertFalse(carrier.handed[1].resume)
    }

    func testRemovalCancelsTheTransferDeletesItsFolderAndDropsALaterArrival() async throws {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")], size: 10)
        let keeper = keeper(store, server, carrier)
        let title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        var stored = title
        stored["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
        stored["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film"]]
        store.put(stored)
        await keeper.pump()
        await until("the transfer starts") { carrier.handed.count == 1 }
        guard carrier.handed.count == 1 else { return XCTFail("the transfer did not start") }
        let folder = store.folder(of: title.id)
        XCTAssertTrue(FileManager.default.fileExists(atPath: folder.path))

        keeper.remove([title.id])
        XCTAssertEqual(carrier.stopped, [title.id])
        XCTAssertNil(store.title(title.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))

        carrier.arrive(title.id, Data(count: 10), length: 10)
        XCTAssertNil(store.title(title.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: folder.path))
    }

    func testRemovalBeingPreparedLeavesNoFolderAndRemovesProgressAfterItsEventIsSent() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        libraryHandlers(server, rows: ["Film": libraryFolder("Film"), "Film/Film.mp4": libraryVideo("Film/Film.mp4")], size: 10)
        server.on("POST /api/library/source") { _ in
            Reply(body: JSON(["sourceId": "source", "subtitles": []]).data)
        }
        server.hold("POST /api/library/source")
        let keeper = keeper(store, server, carrier)
        var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["wish"] = ["kind": "library", "path": "Film/Film.mp4"]
        title["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        store.put(title)
        store.write("progress", ["movie:tt1": ["position": 20, "duration": 100, "updatedAt": "2028-01-01T00:00:00.000Z"]])
        store.write("events", [["id": "event-1", "kind": "progress", "key": "movie:tt1", "at": "2028-01-01T00:00:00.000Z", "body": ["key": "movie:tt1"]]])

        let pumping = Task { await keeper.pump() }
        await until("preparation is waiting") { !server.bodies("POST /api/library/source").isEmpty }
        keeper.remove([title.id])
        server.release("POST /api/library/source")
        await pumping.value

        XCTAssertNil(store.title(title.id))
        XCTAssertFalse(FileManager.default.fileExists(atPath: store.folder(of: title.id).path))
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 20)

        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            let outcomes = ["applied", "older", "invalid"]
            return Reply(body: JSON(["results": body["events"].items.enumerated().map { at, event in
                JSON.object(["id": event["id"], "outcome": .string(outcomes[at % outcomes.count])])
            }]).data)
        })
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("GET /api/languages", [])
        server.on("GET /api/views", [])
        await keeper.meet()
        XCTAssertTrue(store.read("progress")["movie:tt1"].isNull)
    }

    func testSweepDeletesEverythingTheRecordDoesNotNameAndCountsBytesFreed() throws {
        let store = store()
        let title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        var known = title
        known["trail"] = JSON([["kind": "folder", "path": "Film", "name": "Film", "poster": PocketServer.pictureAddress(title.id, 0)],
                               ["kind": "file", "path": "Film/Film.mp4", "label": "Film"]])
        known["extension"] = "mkv"
        known["subtitles"] = [["lang": "cs", "file": "text-0.vtt"]]
        let place = try store.prepare(title.id)
        try Data(count: 10).write(to: store.file(known))
        try Data(count: 20).write(to: place.appending(path: "text-0.vtt"))
        try Data(count: 30).write(to: place.appending(path: PocketServer.pictureFile(0)))
        try Data(count: 40).write(to: place.appending(path: "junk"))
        store.put(known)
        let invalid = store.folder.appending(path: "titles").appending(path: "unreadable", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: invalid, withIntermediateDirectories: true)
        try Data(count: 50).write(to: invalid.appending(path: "part"))
        let unknown = store.folder.appending(path: "titles").appending(path: "unknown", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: unknown, withIntermediateDirectories: true)
        try Data(count: 60).write(to: unknown.appending(path: "film.mp4"))

        let freed = store.sweep()

        XCTAssertEqual(freed, 150)
        XCTAssertTrue(FileManager.default.fileExists(atPath: store.file(known).path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: place.appending(path: "text-0.vtt").path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: place.appending(path: PocketServer.pictureFile(0)).path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: place.appending(path: "junk").path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: invalid.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: unknown.path))
    }

    func testRemovingTheLastTitleLeavesOnlyTheSmallAccountFiles() throws {
        let store = store()
        let title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        _ = try store.prepare(title.id)
        try Data(count: 100).write(to: store.file(title))
        store.put(title)
        store.write("account", ["username": "ada"])

        store.remove(title.id)

        let files = FileManager.default.enumerator(at: store.folder, includingPropertiesForKeys: [.isRegularFileKey])!
            .compactMap { $0 as? URL }
            .filter { (try? $0.resourceValues(forKeys: [.isRegularFileKey]).isRegularFile) == true }
        XCTAssertEqual(Set(files.map { $0.lastPathComponent }), ["account.json", "settings.json", "libraries.json"])
    }

    func testOfflineEventsAreSentInBatchesOf500AndOnesAddedMeanwhileStay() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        var events: [JSON] = []
        for number in 1...501 {
            events.append(["id": .string("event-\(number)"), "kind": "progress", "key": "movie:tt1", "at": "2028-01-01T00:00:00.000Z", "body": ["position": .number(Double(number))]])
        }
        store.write("events", .array(events))
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("GET /api/languages", [])
        server.on("GET /api/views", [])
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            let outcomes = ["applied", "older", "invalid"]
            return Reply(body: JSON(["results": body["events"].items.enumerated().map { at, event in
                JSON.object(["id": event["id"], "outcome": .string(outcomes[at % outcomes.count])])
            }]).data)
        })
        let sending = server.bodies("POST /api/progress/offline").count
        server.hold("POST /api/progress/offline")
        let keeper = keeper(store, server, carrier)

        let work = Task { await keeper.meet() }
        await until("the first batch is in flight") { server.bodies("POST /api/progress/offline").count > sending }
        store.change("events") { _ in [["id": "late", "kind": "progress", "key": "movie:tt1", "at": "2028-01-02T00:00:00.000Z", "body": [:]]] }
        server.release("POST /api/progress/offline")
        await work.value

        XCTAssertEqual(server.bodies("POST /api/progress/offline").map { $0["events"].items.count }, [500, 1])
        XCTAssertEqual(store.read("events").items.map { $0["id"] }, ["late"])
    }

    func testAnOlderServerWithoutTheOfflineRouteKeepsTheEvents() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        store.write("events", [["id": "event-1", "kind": "progress", "key": "movie:tt1", "at": "2028-01-01T00:00:00.000Z", "body": [:]]])
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("GET /api/languages", [])
        server.on("GET /api/views", [])
        server.on("POST /api/progress/offline", ["error": "missing", "messageKey": "err.notFound"], status: 404)
        let keeper = keeper(store, server, carrier)

        await keeper.meet()

        XCTAssertEqual(store.read("events").items.map { $0["id"] }, ["event-1"])
    }

    func testMeetRefreshesPositionsButANewerPocketPositionStays() async {
        let server = FakeServer()
        let carrier = Carrier()
        let store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("GET /api/languages", [])
        server.on("GET /api/views", [])
        server.on("GET /api/progress/movie:newer", ["position": 60, "duration": 100, "updatedAt": "2028-01-02T00:00:00.000Z"])
        server.on("GET /api/progress/movie:older", ["position": 30, "duration": 100, "updatedAt": "2027-12-31T00:00:00.000Z"])
        store.write("progress", [
            "movie:newer": ["position": 20, "duration": 100, "updatedAt": "2028-01-01T00:00:00.000Z"],
            "movie:older": ["position": 40, "duration": 100, "updatedAt": "2028-01-02T00:00:00.000Z"],
        ])
        for (id, path) in [("newer", "A/Film.mp4"), ("older", "B/Film.mp4")] {
            var title = PocketTitle(path: path, addedAt: "2026-01-01T00:00:00.000Z")
            title["trail"] = JSON([["kind": "file", "path": path, "label": "Film", "titleType": "movie", "titleId": id]])
            title.state = .ready
            store.put(title)
        }
        let keeper = keeper(store, server, carrier)

        await keeper.meet()

        XCTAssertEqual(store.read("progress")["movie:newer"]["position"], 60, "\(server.lines)")
        XCTAssertEqual(store.read("progress")["movie:older"]["position"], 40)
    }

    func testMeetReadsUniqueProgressKeysInBoundedBatches() async {
        for count in [1, 20, 100, 101] {
            let server = FakeServer()
            let store = PocketStore(root.appending(path: "\(count)"), server: "http://tv.test:8090", account: "ada")
            store.write("account", ["username": "ada", "role": "admin", "language": "en"])
            store.write("settings", ["trackProgress": true, "uiLanguage": "en"])
            store.write("libraries", [["id": "lib_1", "name": "Films", "type": "movie"]])
            server.on("GET /api/settings", ["uiLanguage": "en"])
            server.on("GET /api/libraries", [])
            server.on("POST /api/progress/batch", { request in
                let body = try! JSON(data: request.httpBody!)
                return Reply(body: JSON.object([
                    "items": .array(body["keys"].items.map { ["key": $0, "progress": .null] }),
                ]).data)
            })
            server.on("POST /api/watched/batch", { request in
                let body = try! JSON(data: request.httpBody!)
                let items = body["titles"].items.reversed().map { $0.with("state", $0.with("enabled", true).with("watched", true)) }
                return Reply(body: JSON.object(["items": .array(items)]).data)
            })
            server.on("GET /api/watched/title/movie/tt0", ["enabled": true, "watched": true])
            for number in 0..<count {
                let path = "A/Film\(number).mp4"
                var title = PocketTitle(path: path, addedAt: "2026-01-01T00:00:00.000Z")
                title["trail"] = [["kind": "file", "path": .string(path), "label": "Film", "titleType": "movie", "titleId": .string("tt\(number)")]]
                title.state = .ready
                store.put(title)
            }
            let keeper = keeper(store, server, Carrier())

            await keeper.meet()

            let batches = server.bodies("POST /api/progress/batch")
            let watched = server.bodies("POST /api/watched/batch")
            XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/watched/title/") }.count, count == 1 ? 1 : 0)
            XCTAssertEqual(watched.count, count == 1 ? 0 : (count + 99) / 100)
            XCTAssertTrue(watched.allSatisfy { $0["titles"].items.count <= 100 })
            XCTAssertEqual(store.read("marks").fields?.count, count)
            XCTAssertEqual(batches.count, (count * 2 + 99) / 100, "\(count) titles")
            XCTAssertEqual(batches.flatMap { $0["keys"].items.map(\.text) }.compactMap { $0 }.count, count * 2)
            XCTAssertTrue(server.lines.filter { $0.hasPrefix("GET /api/progress/") }.isEmpty)
        }
    }

    func testBatchChoosesTheNewestFileAliasAcrossCopies() async {
        let server = FakeServer(), store = store()
        _ = version("A/First.mp4", in: store)
        _ = version("A/Second.mp4", in: store)
        server.on("GET /api/settings", ["uiLanguage": "en"])
        server.on("GET /api/libraries", [])
        server.on("POST /api/progress/batch", ["items": [
            ["key": "movie:tt1", "progress": .null],
            ["key": "file:A/First.mp4", "progress": ["position": 10, "updatedAt": "2028-01-01T00:00:00.000Z"]],
            ["key": "file:A/Second.mp4", "progress": ["position": 80, "updatedAt": "2028-01-02T00:00:00.000Z"]],
        ]])
        await keeper(store, server, Carrier()).meet()
        XCTAssertEqual(server.bodies("POST /api/progress/batch").first?["keys"].items.count, 3)
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 80)
    }

    func testAnUnavailableBatchKeepsProgressWithoutRetryingEveryKey() async {
        let server = FakeServer(), store = store()
        _ = version("A/Film.mp4", in: store)
        store.write("progress", ["movie:tt1": ["position": 42, "served": true]])
        server.on("POST /api/progress/batch", ["messageKey": "err.unavailable"], status: 503)
        await keeper(store, server, Carrier()).refreshPlace("movie:tt1")
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 42)
        XCTAssertEqual(server.bodies("POST /api/progress/batch").count, 1)
        XCTAssertFalse(server.lines.contains { $0.hasPrefix("GET /api/progress/") })
    }

    func testAnOldServerIsProbedOnlyOnce() async {
        let server = FakeServer(), store = store()
        _ = version("A/Film.mp4", in: store)
        server.on("POST /api/progress/batch", [:], status: 404)
        let phone = keeper(store, server, Carrier())
        await phone.refreshPlace("movie:tt1")
        await phone.refreshPlace("movie:tt1")
        XCTAssertEqual(server.bodies("POST /api/progress/batch").count, 1)
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/progress/") }.count, 4)
    }

    func testABatchWithMissingKeysFallsBackOnlyForThoseKeys() async {
        let server = FakeServer(), store = store()
        server.on("POST /api/progress/batch", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object([
                "items": .array(body["keys"].items.prefix(1).map { ["key": $0, "progress": .null] }),
            ]).data)
        })
        let path = "A/Film.mp4"
        let fileKey = "file:" + path
        server.on("GET /api/progress/" + fileKey, ["position": 50, "duration": 100, "updatedAt": "2028-01-02T00:00:00.000Z"])
        _ = version(path, in: store)

        await keeper(store, server, Carrier()).refreshPlace("movie:tt1")

        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 50)
        XCTAssertEqual(server.bodies("POST /api/progress/batch").first?["keys"].items.map(\.text), ["movie:tt1", fileKey])
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/progress/") }, ["GET /api/progress/" + fileKey])
    }

    func testAPlaceTheServerTookAndLaterClearedIsNotKeptHere() async {
        let server = FakeServer(), store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["results": .array(body["events"].items.map { ["id": $0["id"], "outcome": "applied"] })]).data)
        })
        for line in ["GET /api/progress/movie:tt1", "GET /api/progress/file:A/Film.mp4"] { server.on(line, .null) }
        var title = PocketTitle(path: "A/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "A/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        title.state = .ready
        store.put(title)
        let keeper = keeper(store, server, Carrier()), pages = PocketServer(store, version: "1")
        let body: JSON = ["key": "file:A/Film.mp4", "path": "A/Film.mp4", "position": 40, "duration": 100]
        _ = pages.answer(PocketRequest("POST", URL(string: "pocket://phone/api/progress")!, body: body.data))
        await keeper.report()
        XCTAssertEqual(store.read("progress")["movie:tt1"]["served"], true)
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 40)
        await keeper.refreshPlace("movie:tt1")
        XCTAssertTrue(store.read("progress")["movie:tt1"].isNull)
    }

    func testPlaybackTicksKeepOneGenericAndOneRemoteOfflineEvent() async {
        let server = FakeServer(), store = store(), clock = Box(Date(timeIntervalSince1970: 1_800_000_000))
        let remote = "remote:" + String(repeating: "a", count: 64)
        var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        title["wish"] = ["kind": "catalogue", "type": "movie", "id": "tt1", "title": "Film"]
        title["offlineRemote"] = ["libraryId": "rlib_a", "itemId": "remote-movie", "mediaSourceId": "v1", "progressKey": .string(remote)]
        title.state = .ready
        store.put(title)
        let pages = PocketServer(store, version: "1", now: { clock.value })
        for position in [40.0, 60.0] {
            clock.value.addTimeInterval(10)
            _ = pages.answer(PocketRequest("POST", URL(string: "pocket://phone/api/progress")!,
                body: JSON.object(["key": "movie:tt1", "position": .number(position), "duration": 100]).data))
        }

        let pending = store.read("events").items
        XCTAssertEqual(pending.compactMap { $0["kind"].text }, ["progress", "remote-progress"])
        XCTAssertEqual(store.read("events").items.map { $0["body"]["position"].double }, [60, 60])
        XCTAssertEqual(pending[1]["body"], ["key": .string(remote), "libraryId": "rlib_a", "itemId": "remote-movie", "position": 60, "duration": 100])

        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["results": .array(body["events"].items.map { ["id": $0["id"], "outcome": "applied"] })]).data)
        })
        await keeper(store, server, Carrier(), now: { clock.value }).report()

        let sent = server.bodies("POST /api/progress/offline")
        XCTAssertEqual(sent.count, 1)
        XCTAssertEqual(sent[0]["events"].items.compactMap { $0["kind"].text }, ["progress", "remote-progress"])
        XCTAssertTrue(store.read("events").items.isEmpty)
    }

    func testAnOldServerCanRefuseTheRemoteEventWhileKeepingGenericProgress() async {
        let server = FakeServer(), store = store()
        let remote = "remote:" + String(repeating: "b", count: 64)
        store.write("events", [
            ["id": "generic", "kind": "progress", "key": "movie:tt1", "at": "2026-01-01T00:00:00.000Z",
             "body": ["key": "movie:tt1", "position": 40, "duration": 100]],
            ["id": "remote", "kind": "remote-progress", "key": .string(remote), "at": "2026-01-01T00:00:00.000Z",
             "body": ["key": .string(remote), "position": 40, "duration": 100]],
        ])
        store.write("progress", ["movie:tt1": ["position": 40, "duration": 100, "updatedAt": "2026-01-01T00:00:00.000Z"]])
        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["results": .array(body["events"].items.map { event in
                ["id": event["id"], "outcome": .string(event["kind"].text == "remote-progress" ? "invalid" : "applied")]
            })]).data)
        })

        await keeper(store, server, Carrier()).report()

        XCTAssertTrue(store.read("events").items.isEmpty)
        XCTAssertEqual(store.read("progress")["movie:tt1"]["served"], true)
    }

    func testAnUnavailableLibraryOnlyKeepsItsOwnEventForLater() async {
        let server = FakeServer(), store = store()
        store.write("events", [["id": "generic", "kind": "progress"], ["id": "remote", "kind": "remote-progress"]])
        server.on("POST /api/progress/offline", ["results": [
            ["id": "generic", "outcome": "applied"], ["id": "remote", "outcome": "retry"],
        ]])
        await keeper(store, server, Carrier()).report()
        XCTAssertEqual(store.read("events").items.map { $0["id"].words }, ["remote"])
    }

    func testForgettingAPlaceClearsTheRemoteResumeAtTheNewerTime() {
        let store = store(), clock = Box(Date(timeIntervalSince1970: 1_800_000_000))
        let remote = "remote:" + String(repeating: "e", count: 64)
        var title = PocketTitle(path: "Film/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "Film/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        title["wish"] = ["kind": "catalogue", "type": "movie", "id": "tt1", "title": "Film"]
        title["offlineRemote"] = ["libraryId": "rlib_a", "itemId": "remote-movie", "progressKey": .string(remote)]
        title.state = .ready
        store.put(title)
        let pages = PocketServer(store, version: "1", now: { clock.value })
        _ = pages.answer(PocketRequest("POST", URL(string: "pocket://phone/api/progress")!,
            body: JSON.object(["key": "movie:tt1", "position": 60, "duration": 100]).data))
        clock.value.addTimeInterval(5)

        XCTAssertEqual(pages.answer(PocketRequest("DELETE", URL(string: "pocket://phone/api/progress/movie%3Att1")!)).status, 204)

        let pending = store.read("events").items
        let clear = try! XCTUnwrap(pending.first { $0["kind"].text == "remote-progress" })
        XCTAssertEqual(clear["key"].text, remote)
        XCTAssertEqual(clear["body"]["position"], 0)
        XCTAssertEqual(clear["body"]["duration"], 0)
        XCTAssertGreaterThan(clear["at"].words, pending.first { $0["kind"].text == "progress" }?["at"].words ?? "")
    }

    func testRemoteResumeReadBindsTheServerKeyAndFillsGenericProgress() async {
        let server = FakeServer(), store = store()
        let remote = "remote:" + String(repeating: "c", count: 64)
        var title = PocketTitle(path: "A/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "A/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        title["wish"] = ["kind": "catalogue", "type": "movie", "id": "tt1", "title": "Film",
                         "remote": ["libraryId": "rlib_a", "itemId": "remote-movie"]]
        title.state = .ready
        store.put(title)
        server.on("POST /api/progress/batch") { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["items": .array(body["keys"].items.map { ["key": $0, "progress": .null] })]).data)
        }
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("GET /api/progress/file:A/Film.mp4", .null)
        server.on("GET /api/remote-libraries/rlib_a/items/remote-movie/state", [
            "key": .string(remote), "position": 70, "duration": 100, "updatedAt": "2026-02-01T00:00:00.000Z",
        ])

        await keeper(store, server, Carrier()).refreshPlace("movie:tt1")

        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 70)
        XCTAssertEqual(store.titles.first?["offlineRemote"]["progressKey"].text, remote)
        XCTAssertEqual(store.titles.first?["offlineRemote"]["libraryId"], "rlib_a")

        server.on("POST /api/progress/batch") { request in
            let body = try! JSON(data: request.httpBody!)
            if !body["remote"].items.isEmpty {
                XCTAssertEqual(body["remote"].items.first?["progressKey"].text, remote)
                let finished: JSON = ["key": .string(remote), "position": 0, "duration": 0, "watched": true,
                                      "updatedAt": "2026-03-01T00:00:00.000Z"]
                return Reply(body: JSON.object(["items": [], "remote": .array([finished])]).data)
            }
            let old: JSON = ["position": 50, "duration": 100, "updatedAt": "2026-01-01T00:00:00.000Z"]
            return Reply(body: JSON.object(["items": .array(body["keys"].items.map { ["key": $0, "progress": old] })]).data)
        }
        await keeper(store, server, Carrier()).refreshPlace("movie:tt1")
        XCTAssertTrue(store.read("progress")["movie:tt1"].isNull)
        XCTAssertEqual(server.lines.filter { $0.contains("/remote-libraries/") }.count, 1)
    }

    private func version(_ path: String, in store: PocketStore) -> PocketTitle {
        var title = PocketTitle(path: path, addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = JSON([["kind": "file", "path": path, "label": "Film", "titleType": "movie", "titleId": "tt1"]])
        title.state = .ready
        store.put(title)
        return title
    }

    func testAPlaceForgottenHereDoesNotComeBackBeforeTheServerHearsOfIt() async {
        let server = FakeServer(), store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.fail("POST /api/progress/offline")
        server.on("GET /api/progress/movie:tt1", ["position": 40, "duration": 100, "updatedAt": "2026-01-01T00:00:00.000Z"])
        server.on("GET /api/progress/file:A/Film.mp4", .null)
        _ = version("A/Film.mp4", in: store)
        let keeper = keeper(store, server, Carrier())
        await keeper.refreshPlace("movie:tt1")
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 40)
        for (key, address) in [("movie:tt1", "movie%3Att1"), ("movie:tt1", "file%3AA%2FFilm.mp4")] {
            _ = PocketServer(store, version: "1").answer(PocketRequest("DELETE", URL(string: "pocket://phone/api/progress/" + address)!))
            await keeper.refreshPlace("movie:tt1")
            XCTAssertTrue(store.read("progress")[key].isNull)
        }
        server.on("GET /api/progress/movie:tt1", ["position": 70, "duration": 100, "updatedAt": "2099-01-01T00:00:00.000Z"])
        await keeper.refreshPlace("movie:tt1")
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 70, "somebody watched it elsewhere after that")
    }

    func testAPlaceOlderThanTheServersEndIsNotKeptHere() async {
        let server = FakeServer(), store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["results": .array(body["events"].items.map { ["id": $0["id"], "outcome": "older"] })]).data)
        })
        for line in ["GET /api/progress/movie:tt1", "GET /api/progress/file:A/Film.mp4"] { server.on(line, .null) }
        _ = version("A/Film.mp4", in: store)
        let body: JSON = ["key": "movie:tt1", "position": 40, "duration": 100]
        _ = PocketServer(store, version: "1").answer(PocketRequest("POST", URL(string: "pocket://phone/api/progress")!, body: body.data))
        await keeper(store, server, Carrier()).refreshPlace("movie:tt1")
        XCTAssertTrue(store.read("progress")["movie:tt1"].isNull)
    }

    func testAPlaceStaysWhileAnotherVersionOfTheFilmIsHere() async {
        let server = FakeServer(), store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["results": .array(body["events"].items.map { ["id": $0["id"], "outcome": "applied"] })]).data)
        })
        let versions = ["A/Film.mp4", "B/Film.mp4", "C/Film.mp4"].map { version($0, in: store) }
        let place: JSON = ["position": 40, "duration": 100, "updatedAt": "2026-01-01T00:00:00.000Z"]
        store.write("progress", ["movie:tt1": place])
        let keeper = keeper(store, server, Carrier())
        keeper.remove(versions[0].id)
        XCTAssertEqual(store.read("progress")["movie:tt1"], place)
        store.write("events", [["id": "e1", "kind": "progress", "key": "movie:tt1", "at": "2026-01-01T00:00:00.000Z", "body": [:]]])
        keeper.remove(versions[1].id)
        await keeper.report()
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 40)
        keeper.remove(versions[2].id)
        XCTAssertTrue(store.read("progress")["movie:tt1"].isNull)
    }

    func testTheQueueLeavesAFilmThatGotReadyMeanwhile() {
        let store = store()
        let ready = version("A/Film.mp4", in: store)
        var coming = PocketTitle(path: "B/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        coming.state = .loading
        store.put(coming)
        let keeper = keeper(store, FakeServer(), Carrier())
        keeper.remove([ready.id, coming.id], unfinished: true)
        XCTAssertEqual(keeper.titles.map(\.id), [ready.id])
        keeper.remove([ready.id])
        XCTAssertTrue(keeper.titles.isEmpty)
    }

    func testWhatWasWatchedReachesTheServerByItselfWhenItIsBack() async throws {
        let server = FakeServer(), store = store()
        libraryHandlers(server, rows: [:])
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("GET /api/settings", ["uiLanguage": "en", "trackProgress": true])
        server.on("GET /api/libraries", [])
        server.on("POST /api/progress/offline", { request in
            let body = try! JSON(data: request.httpBody!)
            return Reply(body: JSON.object(["results": .array(body["events"].items.map { ["id": $0["id"], "outcome": "applied"] })]).data)
        })
        for line in ["GET /api/progress/movie:tt1", "GET /api/progress/file:A/Film.mp4"] { server.on(line, .null) }
        _ = version("A/Film.mp4", in: store)
        let watch = { (position: Double) in
            _ = PocketServer(store, version: "1").answer(PocketRequest("POST", URL(string: "pocket://phone/api/progress")!,
                body: JSON.object(["key": "movie:tt1", "position": .number(position), "duration": 100]).data))
        }
        let sent = { server.bodies("POST /api/progress/offline").map { $0["events"].items[0]["body"]["position"].int ?? 0 } }
        let status: JSON = ["status": "ok", "version": "2"]
        let account = Account(["username": "ada"]), keeper = keeper(store, server, Carrier()), client = makeClient(server)

        let pocket = Session(client, account, phoneTexts(), keeper: keeper, pocket: true)
        watch(40)
        server.fail("GET /api/status")
        await pocket.readServer()
        XCTAssertFalse(pocket.serverIsBack)
        XCTAssertEqual(sent(), [])
        server.on("GET /api/status", status)
        await pocket.readServer()
        XCTAssertTrue(pocket.serverIsBack)
        await until("the server knows") { sent() == [40] && store.read("events").items.isEmpty }
        await until("the place is compared") { server.lines.contains("GET /api/progress/movie:tt1") }
        await keeper.meet()
        server.forgetLog()
        await pocket.readServer()
        watch(50)
        await pocket.readServer()
        await until("the rest follows") { sent() == [50] }
        XCTAssertFalse(server.lines.contains("GET /api/libraries"), "the whole account is compared once")

        let online = Session(client, account, phoneTexts(), keeper: keeper)
        await online.readServer()
        server.forgetLog()
        server.fail("GET /api/status")
        await online.readServer()
        await online.readServer()
        watch(60)
        server.on("GET /api/status", status)
        await online.readServer()
        await until("it was told after the outage") { sent() == [60] && server.lines.contains("GET /api/libraries") }
    }

    func testAnOutageDuringTheComparisonIsFollowedByAnother() async {
        let server = FakeServer(), store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("GET /api/settings", .object([:]))
        server.on("GET /api/libraries", .object([:]))
        let status: JSON = ["status": "ok", "version": "2"]
        let pocket = Session(makeClient(server), Account(["username": "ada"]), phoneTexts(), keeper: keeper(store, server, Carrier()), pocket: true)
        let compared = { server.lines.filter { $0 == "GET /api/libraries" }.count }
        server.on("GET /api/status", status)
        server.hold("GET /api/libraries")
        await pocket.readServer()
        await until("the first comparison runs") { compared() == 1 }
        server.fail("GET /api/status")
        await pocket.readServer()
        server.release("GET /api/libraries")
        server.on("GET /api/status", status)
        await until("the account is compared again") { await pocket.readServer(); return compared() == 2 }
    }

    func testAFilmIsReadyEvenWhenTheServerHangs() async {
        let server = FakeServer(), carrier = Carrier(), store = store()
        libraryHandlers(server, rows: ["Film.mp4": libraryVideo("Film.mp4")])
        let keeper = keeper(store, server, carrier)
        keeper.keep([["kind": "library", "path": "Film.mp4"]])
        await until("the transfer starts") { carrier.handed.count == 1 }
        guard let id = carrier.handed.first?.id else { return XCTFail("nothing was handed over") }
        let asked = ["GET /api/progress/movie:tt1", "GET /api/progress/file:Film.mp4"]
        for line in asked { server.on(line, .null); server.hold(line) }
        keeper.placePatience = 0.3
        carrier.arrive(id, Data(count: 100), length: 100)
        await until("the server is asked") { server.lines.contains { asked.contains($0) } }
        XCTAssertEqual(store.title(id)?.state, .checking, "it waits for the place")
        await until("the film is here") { store.title(id)?.state == .ready }
        for line in asked { server.release(line) }
    }

    func testAPlaceIsReadAgainBeforeAFilmStarts() async {
        let server = FakeServer()
        let store = store()
        server.on("GET /api/auth/me", ["username": "ada"])
        server.on("POST /api/progress/offline", ["results": []])
        var title = PocketTitle(path: "A/Film.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": "A/Film.mp4", "label": "Film", "titleType": "movie", "titleId": "tt1"]]
        title.state = .ready
        store.put(title)
        let place = { store.read("progress")["movie:tt1"] }
        let keeper = keeper(store, server, Carrier())

        store.write("progress", ["movie:tt1": ["position": 20, "duration": 100, "updatedAt": "2028-01-01T00:00:00.000Z"]])
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("GET /api/progress/file:A/Film.mp4", .null)
        await keeper.refreshPlace("movie:tt1")
        XCTAssertEqual(place()["position"], 20, "the server never knew it, so it says nothing against it")

        server.on("GET /api/progress/movie:tt1", ["position": 60, "duration": 100, "updatedAt": "2028-01-02T00:00:00.000Z"])
        await keeper.refreshPlace("file:A/Film.mp4")
        XCTAssertEqual(place()["position"], 60)

        server.fail("GET /api/progress/movie:tt1")
        await keeper.refreshPlace("movie:tt1")
        XCTAssertEqual(place()["position"], 60, "a server that is away takes nothing back")

        server.on("GET /api/progress/movie:tt1", .null)
        await keeper.refreshPlace("movie:tt1")
        XCTAssertTrue(place().isNull, "it was cleared elsewhere")
    }

    func testListedSaysWhatWasWatchedToItsEnd() {
        let store = store()
        for (name, state) in [("Seen", PocketTitle.State.ready), ("Half", .ready), ("Coming", .loading)] {
            var title = PocketTitle(path: name + ".mp4", addedAt: "2026-01-01T00:00:00.000Z")
            title["trail"] = [["kind": "file", "path": .string(title.path), "label": .string(name)]]
            title.state = state
            store.put(title)
        }
        store.write("progress", .object(Dictionary(uniqueKeysWithValues: store.titles.map { ($0.progressKey, ["finished": .bool($0.path != "Half.mp4")]) })))
        let rows = keeper(store, FakeServer(), Carrier()).listed.items
        XCTAssertEqual(rows.filter { $0["watched"].isTrue }.map { $0["path"] }, ["Seen.mp4"])
    }

    func testListedCarriesTheCatalogueAndEpisodeFieldsThePocketPageReads() {
        let store = store()
        var title = PocketTitle(path: "Show/Season 1/Show S01E02.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = JSON([
            ["kind": "folder", "path": "Show", "name": "Show", "catalogName": "Show", "titleType": "series", "titleId": "tt9"],
            ["kind": "folder", "path": "Show/Season 1", "name": "Season 1", "titleType": "series", "titleId": "tt9"],
            ["kind": "file", "path": title.path, "label": "The Second", "episodeName": "The Second", "season": 1, "episode": 2,
             "titleType": "series", "titleId": "tt9"],
        ])
        title.state = .loading
        title["size"] = 25
        store.put(title)
        let keeper = keeper(store, FakeServer(), Carrier())

        let row = keeper.listed.items[0]
        XCTAssertEqual(row["show"], "Show")
        XCTAssertEqual(row["season"], 1)
        XCTAssertEqual(row["episode"], 2)
        XCTAssertEqual(row["titleType"], "series")
        XCTAssertEqual(row["titleId"], "tt9")
        XCTAssertEqual(row["size"], 25)
        XCTAssertEqual(row["received"], 0)
    }

    func testBrowseShowsHowManyEpisodesAreHereAndHowManyTheServerKnew() throws {
        let store = store()
        for number in [1, 4] {
            var title = PocketTitle(path: "Show/Season 1/Show S01E0\(number).mp4", addedAt: "2026-01-01T00:00:0\(number).000Z")
            title["trail"] = JSON([
                ["kind": "folder", "path": "Show", "name": "Show", "fileCount": 10, "knownCount": 10],
                ["kind": "folder", "path": "Show/Season 1", "name": "Season 1", "fileCount": 10, "knownCount": 10],
                ["kind": "file", "path": title.path, "label": "Episode", "season": 1, "episode": number, "size": 10],
            ])
            title.state = .ready
            _ = try store.prepare(title.id)
            try Data(count: 10).write(to: store.file(title))
            store.put(title)
        }
        var duplicate = PocketTitle(path: "Show/Season 1/Show S01E01.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        duplicate["trail"] = JSON([
            ["kind": "folder", "path": "Show", "name": "Show", "fileCount": 1, "knownCount": 1],
            ["kind": "folder", "path": "Show/Season 1", "name": "Season 1", "fileCount": 1, "knownCount": 1],
            ["kind": "file", "path": duplicate.path, "label": "Episode", "season": 1, "episode": 1, "size": 10],
        ])
        duplicate.state = .ready
        _ = try store.prepare(duplicate.id)
        try Data(count: 10).write(to: store.file(duplicate))
        store.put(duplicate)
        let server = PocketServer(store, version: "1")

        let show = json(server.answer(PocketRequest("GET", URL(string: "pocket://phone/api/library/browse")!)))
        let season = json(server.answer(PocketRequest("GET", URL(string: "pocket://phone/api/library/browse?path=Show")!)))

        XCTAssertEqual(show["items"].items[0]["fileCount"], 2)
        XCTAssertEqual(show["items"].items[0]["knownCount"], 10)
        XCTAssertEqual(season["items"].items[0]["fileCount"], 2)
        XCTAssertEqual(season["items"].items[0]["knownCount"], 10)
    }

    private func readyLibraryTitle(_ store: PocketStore, path: String) async -> PocketTitle {
        var title = PocketTitle(path: path, addedAt: "2026-01-01T00:00:00.000Z")
        title["trail"] = [["kind": "file", "path": .string(path), "label": "Film", "titleType": "movie", "titleId": "tt4"]]
        title.state = .ready
        _ = try? store.prepare(title.id)
        try? Data(count: 10).write(to: store.file(title))
        store.put(title)
        return title
    }
}
