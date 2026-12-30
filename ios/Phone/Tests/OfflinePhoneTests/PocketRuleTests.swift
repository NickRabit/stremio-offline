import Foundation
import OfflineCore
import XCTest
@testable import OfflinePhone

@MainActor
final class PocketRuleTests: XCTestCase {
    private final class Carrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        var handed: [String] = []
        func carry(_ id: String, _ request: URLRequest, resume: Bool) { handed.append(id) }
        func stop(_ id: String) {}
        func carried() async -> [String: Bool] { Dictionary(handed.map { ($0, false) }, uniquingKeysWith: { $1 }) }
    }

    private final class Clock: @unchecked Sendable { var now = Date(timeIntervalSince1970: 1_800_000_000) }

    private var root: URL!
    private var clock: Clock!
    private var server: FakeServer!
    private var store: PocketStore!
    private var keeper: PocketKeeper!

    nonisolated private static let show: JSON = ["id": "tt5", "title": "Show", "count": 3, "profile": "best"]
    private static let hour: TimeInterval = 60 * 60

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        (clock, server) = (Clock(), FakeServer())
        store = PocketStore(root, server: "http://tv.test:8090", account: "ada")
        store.write("account", ["username": "ada"])
        store.write("libraries", [["id": "lib", "name": "Shows", "type": "series"]])
        server.on("GET /api/meta/series/tt5", ["id": "tt5", "name": "Show", "videos": []])
        server.on("POST /api/device-source", ["kind": "stream", "stream": ["sourceId": "s", "playable": true], "subtitles": []])
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": false, "size": 100, "duration": 100, "texts": [], "playback": [:]], status: 201)
        open()
    }

    override func tearDown() async throws { try? FileManager.default.removeItem(at: root) }

    private func open() {
        let clock = clock!
        keeper = PocketKeeper(makeClient(server), store, carrier: Carrier(), look: { _ in PocketLook(playable: true, duration: 100, texts: []) },
                              room: { PocketKeeper.spare + 10_000 }, now: { clock.now })
    }

    private func row(_ episode: Int, path: String? = nil) -> JSON {
        let row: JSON = ["season": 1, "episode": .number(Double(episode)), "videoId": .string("tt5:1:\(episode)"), "title": .string("Part \(episode)")]
        return path.map { row.with("path", .string($0)) } ?? row
    }

    private func answers(_ next: [JSON], watched: [Int] = []) {
        server.on("GET /api/device-next/tt5", [
            "next": .array(next), "watched": .array(watched.map { ["season": 1, "episode": .number(Double($0))] }), "profile": ["profileId": "best", "revision": 7],
        ])
    }

    private func follow(_ rule: JSON = PocketRuleTests.show) async {
        keeper.follow(rule)
        await keeper.tend()
        await settle()
    }

    private func later(_ time: TimeInterval) async {
        clock.now += time
        await keeper.tend()
        await settle()
    }

    private func settle() async {
        await keeper.pump()
        for _ in 0..<2000 where store.titles.contains(where: { $0.state == .waiting }) { try? await Task.sleep(for: .milliseconds(1)) }
    }

    private func finish() {
        store.put(store.titles.map { title in
            var ready = title
            ready.state = .ready
            return ready
        })
        for title in store.titles {
            try? FileManager.default.createDirectory(at: store.folder(of: title.id), withIntermediateDirectories: true)
            FileManager.default.createFile(atPath: store.file(title).path(percentEncoded: false), contents: Data([1]))
        }
    }

    private var episodes: [Int] { store.titles.compactMap(\.episode).sorted() }
    private func title(_ episode: Int) -> PocketTitle { store.titles.first { $0.episode == episode }! }

    func testTheNextEpisodesAreAskedForByTheNewestRules() async {
        answers([row(1), row(2), row(3)])
        await follow()

        XCTAssertEqual(episodes, [1, 2, 3])
        XCTAssertTrue(server.lines.contains("GET /api/device-next/tt5?count=3&profile=best"))
        XCTAssertEqual(server.bodies("POST /api/device-source").first?["profile"], ["profileId": "best", "revision": 7])
        XCTAssertEqual(keeper.followed, [["id": "tt5", "title": "Show", "count": 3, "profile": "best"]])
    }

    func testAnEpisodeOfTheLibraryIsTakenFromItEvenWithoutRules() async {
        server.on("GET /api/device-next/tt5", ["next": [row(1, path: "lib/Show/1.mkv"), row(2)], "watched": []])
        await follow(["id": "tt5", "title": "Show", "count": 3])

        XCTAssertEqual(store.titles.map { $0["wish"] }, [["kind": "library", "path": "lib/Show/1.mkv"]])
    }

    func testAWatchedEpisodeGoesAfterADayAndTheNextOneComesAtOnce() async {
        answers([row(1), row(2), row(3)])
        await follow()
        finish()
        answers([row(2), row(3), row(4)], watched: [1])

        await later(Self.hour)
        XCTAssertEqual(episodes, [1, 2, 3, 4])
        await later(23 * Self.hour)
        XCTAssertEqual(episodes, [1, 2, 3, 4])
        await later(2 * Self.hour)
        XCTAssertEqual(episodes, [2, 3, 4])
    }

    func testHomeWithoutTheServerOffersTheEpisodeTheShowHasGotTo() async {
        let home = { () -> [JSON] in
            let server = PocketServer(self.store, version: "1", now: { [clock = self.clock!] in clock.now })
            guard case .json(let answer) = server.answer(PocketRequest("GET", URL(string: "pocket://phone/api/home")!, body: nil)).body else { return [] }
            return answer["rows"]["resume"]["items"].items
        }
        answers([row(1), row(2), row(3)])
        await follow()
        finish()
        XCTAssertEqual(home().map { $0["episode"] }, [1])

        answers([row(2), row(3)], watched: [1])
        await later(Self.hour)
        XCTAssertEqual(home().map { $0["episode"] }, [2])
        await later(25 * Self.hour)
        XCTAssertEqual(episodes, [2, 3])
        XCTAssertEqual(home().map { $0["episode"] }, [2])
        XCTAssertEqual(home().map { $0["progress"]["position"] }, [0])

        store.write("progress", ["series:tt5:1:3": ["position": 5, "duration": 100, "updatedAt": .string(PocketServer.stamp(clock.now))]])
        XCTAssertEqual(home().map { $0["episode"] }, [3])
    }

    func testAnEpisodePlayedAgainStaysForAnotherDay() async {
        answers([row(1)])
        await follow()
        finish()
        answers([], watched: [1])
        await later(Self.hour)
        clock.now += 20 * Self.hour
        store.write("progress", ["series:tt5:1:1": ["position": 5, "duration": 100, "updatedAt": .string(PocketServer.stamp(clock.now))]])

        await later(10 * Self.hour)
        XCTAssertEqual(episodes, [1])
        await later(15 * Self.hour)
        XCTAssertEqual(episodes, [])
    }

    func testAnEpisodeMarkedUnwatchedAgainStays() async {
        answers([row(1)])
        await follow()
        finish()
        answers([], watched: [1])
        await later(Self.hour)
        answers([row(1)])
        await later(30 * Self.hour)
        answers([], watched: [1])
        await later(Self.hour)

        XCTAssertEqual(episodes, [1])
    }

    func testWhatWasSavedByHandIsNeverTakenAway() async {
        store.write("libraries", [])
        keeper.keep([["kind": "catalogue", "type": "series", "id": "tt5", "videoId": "tt5:1:1", "title": "Show", "season": 1, "episode": 1, "sourceId": "s"]])
        answers([row(1), row(2)])
        await follow()
        await settle()
        // The second one came by itself and was then asked for by hand.
        keeper.keep([["kind": "catalogue", "type": "series", "id": "tt5", "videoId": "tt5:1:2", "title": "Show", "season": 1, "episode": 2, "sourceId": "s"]])
        finish()
        answers([], watched: [1, 2])
        await later(Self.hour)
        await later(48 * Self.hour)

        XCTAssertEqual(episodes, [1, 2])
    }

    func testAnEpisodeTakenOutByHandDoesNotComeBack() async {
        answers([row(1), row(2), row(3)])
        await follow()
        keeper.drop([title(2).id])
        answers([row(1), row(2), row(3), row(4)])
        await later(Self.hour)

        XCTAssertEqual(episodes, [1, 3, 4])
        XCTAssertTrue(server.lines.contains("GET /api/device-next/tt5?count=4&profile=best"))
    }

    func testTakingOutEverythingUnseenTurnsTheRuleOff() async {
        answers([row(1), row(2)])
        await follow()
        keeper.drop(store.titles.map(\.id))

        XCTAssertEqual(keeper.followed, [])
        await later(Self.hour)
        XCTAssertEqual(episodes, [])
    }

    func testTakingOutAWatchedEpisodeLeavesTheRuleOn() async {
        answers([row(1)])
        await follow(Self.show.with("count", 1))
        finish()
        answers([], watched: [1])
        await later(Self.hour)
        keeper.drop([title(1).id])

        XCTAssertEqual(keeper.followed.items.count, 1)
        XCTAssertEqual(store.read("rules").items.first?["refused"], .null)
    }

    func testTurningTheRuleOffKeepsWhatIsReadyAndStopsTheRest() async {
        answers([row(1)])
        await follow()
        finish()
        answers([row(1), row(2)])
        await later(Self.hour)
        keeper.unfollow("tt5")

        XCTAssertEqual(episodes, [1])
        XCTAssertNil(title(1).rule)
        XCTAssertTrue(store.read("rules").isNull)
    }

    func testTheRuleOutlivesTheAppAndRestsBetweenRounds() async {
        answers([row(1)])
        await follow()
        server.forgetLog()
        await later(60)
        XCTAssertEqual(server.lines.filter { $0.contains("device-next") }.count, 0)
        open()
        await keeper.tend()
        XCTAssertEqual(server.lines.filter { $0.contains("device-next") }.count, 1)
    }

    func testAMomentWithoutAWindowLastsUntilTheNextEpisodesAreKnown() async throws {
        answers([row(1)])
        await follow()
        clock.now += Self.hour * 24
        server.forgetLog()
        answers([row(1), row(2)])
        server.on("GET /api/auth/me", ["id": "ada-1", "username": "ada"])
        server.on("GET /api/settings", [:])
        server.on("GET /api/libraries", [["id": "lib", "name": "Shows", "type": "series"]])
        server.hold("GET /api/device-next/tt5")
        var over = false, rests = 0
        keeper.working = { if !$0 { rests += 1 } }
        let moment = Task { await keeper.wake(); over = true }
        for _ in 0..<500 where !server.lines.contains(where: { $0.contains("device-next/tt5") }) { try await Task.sleep(for: .milliseconds(2)) }
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertFalse(over)
        XCTAssertEqual(rests, 0, "the system is not told that nothing is left to do")
        server.release("GET /api/device-next/tt5")
        await moment.value
        XCTAssertEqual(episodes, [1, 2])
        XCTAssertNotEqual(title(2).state, .waiting)
        XCTAssertEqual(rests, 1)
    }

    func testAShowTurnedOnDuringARoundGetsItsOwn() async throws {
        answers([row(1)])
        server.hold("GET /api/device-next/tt5")
        keeper.follow(Self.show)
        while !server.lines.contains(where: { $0.contains("device-next/tt5") }) { try await Task.sleep(for: .milliseconds(2)) }
        keeper.follow(["id": "tt6", "title": "Other", "count": 1])
        server.release("GET /api/device-next/tt5")
        await keeper.tend()

        XCTAssertTrue(server.lines.contains("GET /api/device-next/tt6?count=1"))
    }

    func testAnEpisodeNothingWasFoundForRestsBeforeItIsLookedForAgain() async {
        server.on("POST /api/device-source", ["error": "none", "messageKey": "err.noMatchingSource"], status: 404)
        answers([row(1)])
        await follow()
        XCTAssertEqual(title(1).state, .failed)
        await later(Self.hour)
        XCTAssertEqual(server.bodies("POST /api/device-source").count, 1)
        await later(6 * Self.hour)
        XCTAssertEqual(server.bodies("POST /api/device-source").count, 2)
    }

    private func byHand(_ episode: Int) -> JSON {
        ["kind": "catalogue", "type": "series", "id": "tt5", "videoId": .string("tt5:1:\(episode)"), "title": "Show", "season": 1, "episode": .number(Double(episode)), "sourceId": "s"]
    }

    /// Says the episode was watched and waits until it would go.
    private func watched(_ seen: [Int]) async {
        answers([], watched: seen)
        await later(Self.hour)
        await later(25 * Self.hour)
    }

    private func library(_ path: String, id: String) {
        server.on("GET /api/library/browse", ["items": [
            ["kind": "library", "path": "lib", "name": "Shows"], ["kind": "folder", "path": "lib/Show", "name": "Show"],
            ["kind": "file", "path": .string(path), "name": "E", "label": "E", "season": 1, "episode": 1],
        ], "total": 3])
        server.on("POST /api/library/source", ["sourceId": "l", "subtitles": []])
        server.on("GET /api/library/identity", ["kind": "series", "match": "matched", "key": "lib/Show", "bound": ["type": "series", "id": .string(id)], "parsed": ["season": 1, "episode": 1]])
        server.on("GET /api/library/gallery", ["images": []])
    }

    func testAnEpisodeHereIsNotFetchedAgainWhenItsFileInTheLibraryChanges() async {
        answers([row(1)])
        await follow()
        finish()
        for path in ["lib/Show/1.720.mkv", "lib/Show/1.1080.mkv"] {
            answers([row(1, path: path)])
            await later(Self.hour)
            XCTAssertEqual(store.titles.map(\.isReady), [true])
        }
    }

    func testAnEpisodeSavedByHandUnderAnotherIdIsNotFetchedAgain() async {
        library("lib/Show/1.mkv", id: "tmdb:9")
        keeper.keep([["kind": "library", "path": "lib/Show/1.mkv"]])
        await settle()
        finish()
        XCTAssertEqual(title(1).subject?.id, "tmdb:9")
        server.on("GET /api/device-next/tt5", ["next": [row(1)], "watched": [], "ids": ["tt5", "tmdb:9"], "profile": ["profileId": "best", "revision": 7]])
        await follow()

        XCTAssertEqual(store.titles.count, 1)
    }

    func testAnEpisodeAskedForByHandThatFailedStaysThePersonsWhenTheRuleGetsIt() async {
        server.on("POST /api/device-download", ["error": "none", "messageKey": "err.noMatchingSource"], status: 404)
        keeper.keep([byHand(1)])
        await settle()
        XCTAssertEqual(title(1).state, .failed)
        server.on("POST /api/device-download", ["url": "/ticket", "filename": "film.mp4", "converted": false, "size": 100, "duration": 100, "texts": [], "playback": [:]], status: 201)
        answers([row(1)])
        await follow()
        await later(7 * Self.hour)
        finish()

        await watched([1])
        XCTAssertEqual(episodes, [1])
    }

    func testAFailedEpisodeOfTheRuleAskedForByHandIsThePersons() async {
        answers([row(1, path: "lib/Show/1.mkv")])
        await follow()
        fail("err.downloadIncomplete")
        keeper.keep([["kind": "library", "path": "lib/Show/1.mkv", "again": true]])
        XCTAssertNotNil(store.titles[0].rule)
        fail("err.downloadIncomplete")
        keeper.keep([["kind": "library", "path": "lib/Show/1.mkv"]])
        XCTAssertNil(store.titles[0].rule)
    }

    func testAWholeFolderSavedByHandTakesOverWhatTheRuleBrought() async {
        library("lib/Show/1.mkv", id: "tt5")
        answers([row(1, path: "lib/Show/1.mkv")])
        await follow()
        finish()
        server.on("GET /api/library/browse", ["items": [["kind": "file", "path": "lib/Show/1.mkv", "name": "E", "season": 1, "episode": 1]], "total": 1])
        keeper.keep([["kind": "library", "path": "lib/Show"]])
        await settle()

        await watched([1])
        XCTAssertEqual(store.titles.count, 1)
    }

    func testAnEpisodeAskedForByHandWhileItIsPreparedIsThePersons() async throws {
        answers([row(1)])
        server.hold("POST /api/device-source")
        keeper.follow(Self.show)
        await keeper.tend()
        while !server.lines.contains(where: { $0.contains("device-source") }) { try await Task.sleep(for: .milliseconds(2)) }
        keeper.keep([byHand(1)])
        server.release("POST /api/device-source")
        await settle()
        for _ in 0..<500 where title(1).state != .loading { try await Task.sleep(for: .milliseconds(2)) }

        XCTAssertEqual(title(1).state, .loading)
        XCTAssertNil(title(1).rule)
    }

    func testAnEpisodeSavedByHandAndTakenOutDoesNotComeBackByItself() async {
        keeper.keep([byHand(1)])
        await settle()
        answers([row(1), row(2)])
        await follow()
        finish()
        keeper.drop([title(1).id])
        await later(Self.hour)

        XCTAssertEqual(episodes, [2])
        XCTAssertEqual(keeper.followed.items.count, 1)
    }

    func testAFileWithTwoEpisodesTakenOutDoesNotComeBackForTheOther() async {
        let both = "lib/Show/1-2.mkv"
        answers([row(1, path: both), row(2, path: both), row(3)])
        await follow()
        finish()
        XCTAssertEqual(store.titles.count, 2)
        keeper.drop([store.titles.first { $0.path == both }!.id])
        await later(Self.hour)

        XCTAssertFalse(store.titles.contains { $0.path == both })
    }

    func testViewingTimeCountsAPlayableFileWithTwoEpisodesOnce() async throws {
        let both = "lib/Show/1-2.mkv"
        answers([row(1, path: both), row(2, path: both)])
        await follow()
        finish()
        var title = try XCTUnwrap(store.titles.first)
        XCTAssertEqual(title.rule?.parts.count, 2)
        title["duration"] = 100
        store.put(title)
        open()
        XCTAssertEqual(keeper.listed.items.map { $0["playableSeconds"] }, [100])
        try FileManager.default.removeItem(at: store.file(title))
        XCTAssertTrue(keeper.listed.items[0]["playableSeconds"].isNull)
    }

    func testAFileWithTwoEpisodesStaysUntilBothAreWatched() async {
        let both = "lib/Show/1-2.mkv"
        answers([row(1, path: both), row(2, path: both)])
        await follow()
        finish()
        await watched([1])
        XCTAssertEqual(store.titles.count, 1)
        await watched([1, 2])
        XCTAssertEqual(store.titles.count, 0)
    }

    func testAFileThisDeviceCannotPlayIsNotCarriedAgainEverySixHours() async {
        answers([row(1)])
        await follow()
        fail("err.pocketUnplayable")
        await later(24 * Self.hour)
        XCTAssertEqual(title(1).state, .failed)
        // Another file of the same episode is worth trying at once.
        answers([row(1, path: "lib/Show/1.mkv")])
        await later(Self.hour)
        XCTAssertEqual(store.titles.map(\.path), ["lib/Show/1.mkv"])
        XCTAssertNotEqual(store.titles[0].reason, "err.pocketUnplayable")
    }

    func testOneThatFailsAgainAndAgainRestsLonger() async {
        server.on("POST /api/device-download", ["error": "broken", "messageKey": "err.downloadFailed"], status: 500)
        answers([row(1)])
        await follow()
        let tries = { self.server.bodies("POST /api/device-download").count }
        let first = tries()
        XCTAssertEqual(title(1).state, .failed)
        await later(6 * Self.hour)
        XCTAssertEqual(title(1).state, .failed)
        let second = tries()
        XCTAssertGreaterThan(second, first)
        await later(6 * Self.hour)
        XCTAssertEqual(tries(), second)
        await later(6 * Self.hour)
        XCTAssertGreaterThan(tries(), second)
    }

    func testAnAnswerWithoutListsTakesNothingAway() async {
        answers([row(1)])
        await follow()
        server.on("GET /api/device-next/tt5", [:])
        await later(Self.hour)

        XCTAssertEqual(episodes, [1])
    }

    private func fail(_ reason: String) {
        store.put(store.titles.map { title in
            var failed = title
            (failed.state, failed.reason) = (.failed, reason)
            failed["failedAt"] = .string(PocketServer.stamp(clock.now))
            return failed
        })
    }

    func testAnOlderServerAndOneThatIsAwayChangeNothing() async {
        answers([row(1)])
        await follow()
        finish()
        server.on("GET /api/device-next/tt5", ["error": "missing", "messageKey": "err.notFound"], status: 404)
        await later(Self.hour)
        server.fail("GET /api/device-next/tt5")
        await later(Self.hour)

        XCTAssertEqual(episodes, [1])
        answers([row(1), row(2)])
        // Asked again as soon as it answers, without the usual rest.
        await keeper.tend()
        XCTAssertEqual(episodes, [1, 2])
    }

    // MARK: Lists

    nonisolated private static let weekend: JSON = ["id": "lst_1", "title": "Weekend", "count": 2, "profile": "best"]

    private func film(_ number: Int, wanted: Bool = true, watched: Bool = false, path: String? = nil) -> JSON {
        let id = "tt\(100 + number)"
        var row: JSON = ["type": "movie", "id": .string(id), "ids": [.string(id), .string("tmdb:\(number)")], "title": .string("Film \(number)"), "year": 1999]
        if wanted, !watched { row = row.with("wanted", true) }
        if watched { row = row.with("watched", true) }
        return path.map { row.with("path", .string($0)) } ?? row
    }

    private let showRow: JSON = ["type": "series", "id": "tt5", "ids": ["tt5"], "title": "Show", "wanted": true]

    private func holds(_ titles: [JSON], in list: String = "lst_1", name: String = "Weekend") {
        server.on("GET /api/device-list/\(list)", ["name": .string(name), "titles": .array(titles), "profile": ["profileId": "best", "revision": 7]])
    }

    private func keepList(_ list: JSON = PocketRuleTests.weekend) async {
        keeper.keepList(list)
        await keeper.tend()
        await settle()
    }

    private var films: [String] { store.titles.filter { $0.episode == nil }.compactMap { $0.subject?.id }.sorted() }

    func testAListBringsItsFilmsAndTheNextEpisodesOfItsShows() async {
        answers([row(1), row(2)])
        holds([film(1), film(2, wanted: false), film(3, watched: true), showRow])
        await keepList()

        XCTAssertEqual(films, ["tt101"])
        XCTAssertEqual(episodes, [1, 2])
        XCTAssertTrue(server.lines.contains("GET /api/device-list/lst_1?profile=best"))
        XCTAssertTrue(server.lines.contains("GET /api/device-next/tt5?count=2&profile=best"))
        XCTAssertEqual(keeper.keptLists, [["id": "lst_1", "title": "Weekend", "count": 2, "profile": "best"]])
        XCTAssertEqual(keeper.followed.items.first?["list"], "lst_1")
    }

    func testAFilmPutOnTheListLaterComesAndTheListOutlivesTheApp() async {
        holds([film(1)])
        await keepList()
        holds([film(1), film(2)], name: "Holiday")
        open()
        await later(Self.hour)

        XCTAssertEqual(films, ["tt101", "tt102"])
        XCTAssertEqual(keeper.keptLists.items.first?["title"], "Holiday")
    }

    func testAFilmWatchedOrTakenOffTheListGoesAfterADay() async {
        holds([film(1), film(2), film(3)])
        await keepList()
        finish()
        holds([film(1, watched: true), film(3)])

        await later(Self.hour)
        XCTAssertEqual(films, ["tt101", "tt102", "tt103"])
        await later(25 * Self.hour)
        XCTAssertEqual(films, ["tt103"])
    }

    func testAFilmPutBackOnTheListStays() async {
        holds([film(1)])
        await keepList()
        finish()
        holds([])
        await later(Self.hour)
        holds([film(1)])
        await later(20 * Self.hour)
        await later(20 * Self.hour)
        XCTAssertEqual(films, ["tt101"])
    }

    func testAFilmStillOnItsWayDoesNotComeOnceItLeavesTheList() async {
        holds([film(1)])
        await keepList()
        holds([])
        await later(Self.hour)
        XCTAssertEqual(films, [])
    }

    func testAFilmOfTheLibraryIsTakenFromItEvenWithoutRules() async {
        server.on("GET /api/device-list/lst_1", ["name": "Weekend", "titles": [film(1, path: "lib/Film.mkv"), film(2)]])
        await keepList(["id": "lst_1", "title": "Weekend", "count": 2])
        XCTAssertEqual(store.titles.map { $0["wish"] }, [["kind": "library", "path": "lib/Film.mkv"]])
    }

    func testAFilmSavedByHandIsNeitherFetchedAgainNorTakenAway() async {
        keeper.keep([["kind": "catalogue", "type": "movie", "id": "tmdb:1", "videoId": "tmdb:1", "title": "Film 1", "profile": ["profileId": "best", "revision": 7]]])
        await settle()
        finish()
        holds([film(1)])
        await keepList()
        XCTAssertEqual(store.titles.count, 1)

        holds([])
        await later(Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(store.titles.count, 1)
    }

    func testAFilmTakenOutByHandComesOnlyAfterItWasOffTheList() async {
        holds([film(1), film(2)])
        await keepList()
        finish()
        keeper.drop([store.titles.first { $0.subject?.id == "tt101" }!.id])
        await later(Self.hour)
        XCTAssertEqual(films, ["tt102"])

        holds([film(2)])
        await later(Self.hour)
        holds([film(1), film(2)])
        await later(Self.hour)
        XCTAssertEqual(films, ["tt101", "tt102"])
    }

    func testAShowTakenOffTheListLeavesWithItsEpisodesAfterADay() async {
        answers([row(1)])
        holds([showRow])
        await keepList()
        finish()
        holds([])

        await later(Self.hour)
        XCTAssertEqual(episodes, [1])
        XCTAssertEqual(keeper.followed, [])
        await later(25 * Self.hour)
        XCTAssertEqual(episodes, [])
        XCTAssertEqual(store.read("rules").items, [])
    }

    func testAShowThePersonAskedForIsNotTheListsToEnd() async {
        answers([row(1)])
        await follow()
        finish()
        holds([showRow])
        await keepList()
        holds([])
        await later(Self.hour)
        await later(25 * Self.hour)

        XCTAssertEqual(episodes, [1])
        XCTAssertEqual(keeper.followed.items.first?["count"], 3)
    }

    func testAShowOfTheListTurnedOffByHandDoesNotComeBack() async {
        answers([row(1)])
        holds([showRow])
        await keepList()
        keeper.unfollow("tt5")
        await later(Self.hour)
        XCTAssertEqual(keeper.followed, [])
        XCTAssertEqual(episodes, [])
    }

    func testAShowOfThePersonsTurnedOffIsNotBroughtBackByAList() async {
        answers([row(1)])
        await follow()
        holds([showRow])
        holds([showRow], in: "lst_2")
        await keepList()
        await keepList(["id": "lst_2", "title": "Trip", "count": 2, "profile": "best"])
        keeper.unfollow("tt5")
        await later(Self.hour)
        XCTAssertEqual(keeper.followed, [])
        XCTAssertEqual(episodes, [])
    }

    func testKeepingAListAnotherWayDoesNotBringBackWhatWasTakenOut() async {
        holds([film(1), film(2)])
        await keepList()
        finish()
        keeper.drop([store.titles.first { $0.subject?.id == "tt101" }!.id])
        await keepList(Self.weekend.with("count", 5))
        XCTAssertEqual(films, ["tt102"])

        keeper.dropList("lst_1")
        await keepList()
        XCTAssertEqual(films, ["tt101", "tt102"])
    }

    func testAShowOfAListAskedForUnderAnotherIdIsThePersons() async {
        server.on("GET /api/device-next/tt5", ["next": [row(1)], "watched": [], "ids": ["tt5", "tmdb:5"], "profile": ["profileId": "best", "revision": 7]])
        server.on("GET /api/device-next/tmdb:5", ["next": [row(1)], "watched": [], "ids": ["tt5", "tmdb:5"], "profile": ["profileId": "best", "revision": 7]])
        holds([showRow.with("ids", ["tt5", "tmdb:5"])])
        await keepList()
        finish()
        await follow(["id": "tmdb:5", "title": "Show", "count": 3, "profile": "best"])
        XCTAssertEqual(keeper.followed.items.count, 1)
        holds([])
        await later(Self.hour)
        await later(25 * Self.hour)

        XCTAssertEqual(episodes, [1])
        XCTAssertEqual(store.titles.first?.rule?.id, "tmdb:5")
        XCTAssertEqual(keeper.followed.items.map { $0["id"] }, ["tmdb:5"])
    }

    func testAFilmFarDownAnotherListStaysToo() async {
        holds([film(1)])
        holds([film(1, wanted: false)], in: "lst_2")
        await keepList()
        finish()
        await keepList(["id": "lst_2", "title": "Trip", "count": 2, "profile": "best"])
        holds([])
        await later(Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(films, ["tt101"])
    }

    func testAFilmOnTwoListsStaysWhileOneOfThemHasIt() async {
        holds([film(1)])
        holds([film(1)], in: "lst_2")
        await keepList()
        finish()
        await keepList(["id": "lst_2", "title": "Trip", "count": 2, "profile": "best"])
        XCTAssertEqual(store.titles.count, 1)

        holds([])
        await later(Self.hour)
        await later(25 * Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(films, ["tt101"])
        holds([], in: "lst_2")
        await later(Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(films, [])
    }

    func testAShowOnTwoListsStaysWhileOneOfThemHasIt() async {
        answers([row(1)])
        holds([showRow])
        holds([showRow], in: "lst_2")
        await keepList()
        finish()
        await keepList(["id": "lst_2", "title": "Trip", "count": 2, "profile": "best"])
        holds([])
        await later(Self.hour)
        await later(25 * Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(episodes, [1])
        XCTAssertEqual(keeper.followed.items.first?["list"], "lst_2")
    }

    func testStoppingAListKeepsWhatIsReadyAndStopsTheRest() async {
        answers([row(1)])
        holds([film(1), film(2), showRow])
        await keepList()
        store.put(store.titles.filter { $0.subject?.id == "tt101" }.map { title in
            var ready = title
            ready.state = .ready
            return ready
        })
        keeper.dropList("lst_1")

        XCTAssertEqual(store.titles.map { $0.subject?.id }, ["tt101"])
        XCTAssertNil(store.titles.first?.rule)
        XCTAssertEqual(keeper.keptLists, [])
        XCTAssertEqual(keeper.followed, [])
    }

    func testAListThatWasDeletedLeavesItsFilmsHere() async {
        holds([film(1)])
        await keepList()
        finish()
        server.on("GET /api/device-list/lst_1", ["messageKey": "err.listNotFound"], status: 404)
        await later(Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(keeper.keptLists, [])
        XCTAssertEqual(films, ["tt101"])
    }

    func testAnAnswerWithoutAMediaServerOnlyAdds() async {
        answers([row(1)])
        holds([film(1), film(2), showRow])
        await keepList()
        finish()
        let short: JSON = ["name": "Weekend", "partial": true, "titles": [film(2, watched: true), film(3)], "profile": ["profileId": "best", "revision": 7]]
        server.on("GET /api/device-list/lst_1", short)
        await later(Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(films, ["tt101", "tt103"])
        XCTAssertEqual(episodes, [1])
    }

    func testAFilmTakenOutStaysOutWhenAMediaServerIsSilent() async {
        holds([film(1)])
        await keepList()
        finish()
        keeper.drop(store.titles.map(\.id))
        server.on("GET /api/device-list/lst_1", ["partial": true, "titles": []])
        await later(Self.hour)
        holds([film(1)])
        await later(Self.hour)
        XCTAssertEqual(films, [])
        XCTAssertEqual(keeper.keptLists.items.first?["title"], "Weekend")
    }

    func testAnOddAnswerAboutAListTakesNothingAway() async {
        holds([film(1)])
        await keepList()
        finish()
        for (answer, status) in [(JSON.object(["name": "Weekend"]), 200), (["name": "Weekend", "titles": [["type": "movie"]]], 200), (["messageKey": "err.notFound"], 404), (["messageKey": "err.listsUnavailable"], 503)] {
            server.on("GET /api/device-list/lst_1", answer, status: status)
            await later(Self.hour)
            await later(25 * Self.hour)
            XCTAssertEqual(films, ["tt101"])
            XCTAssertEqual(keeper.keptLists.items.count, 1)
        }
    }

    // MARK: A trip

    private func packed(_ rows: [JSON], bytes: Int = 10_000, until: String? = nil) -> JSON {
        ["bytes": .number(Double(bytes)), "until": until.map(JSON.string) ?? .null, "items": .array(rows)]
    }

    private func take(_ number: Int, path: String? = nil) -> JSON {
        let id = "tt\(100 + number)"
        let request: JSON = path.map { ["kind": "library", "path": .string($0)] } ?? [
            "kind": "catalogue", "type": "movie", "id": .string(id), "videoId": .string(id), "title": .string("Film \(number)"), "profile": ["profileId": "best", "revision": 7],
        ]
        return ["type": "movie", "id": .string(id), "ids": [.string(id), .string("tmdb:\(number)")], "title": .string("Film \(number)"), "minutes": 90, "request": request]
    }

    private func takeEpisode(_ episode: Int, path: String? = nil) -> JSON {
        let request: JSON = path.map { ["kind": "library", "path": .string($0)] } ?? [
            "kind": "catalogue", "type": "series", "id": "tt5", "videoId": .string("tt5:1:\(episode)"), "title": "Show", "season": 1, "episode": .number(Double(episode)),
            "profile": ["profileId": "best", "revision": 7],
        ]
        return ["type": "series", "id": "tt5", "ids": ["tt5"], "title": "Show", "season": 1, "episode": .number(Double(episode)), "request": request]
    }

    private func pack(_ trip: JSON) async {
        keeper.pack(trip)
        await settle()
    }

    private var told: [JSON] { keeper.tripTold["items"].items }
    private var owners: [String?] { store.titles.map { $0.rule?.id } }

    func testATripComesInItsOrderAndGoesWhole() async {
        await pack(packed([take(2), take(1), takeEpisode(1)]))

        XCTAssertEqual(store.titles.sorted { $0.addedAt < $1.addedAt }.map { $0.subject?.id }, ["tt102", "tt101", "tt5"])
        XCTAssertEqual(owners, ["trip", "trip", "trip"])
        XCTAssertEqual(server.bodies("POST /api/device-source").map { $0["videoId"] }, ["tt102", "tt101", "tt5:1:1"])
        finish()
        open()
        XCTAssertEqual(told.map { $0["state"] }, ["ready", "ready", "ready"])
        XCTAssertEqual(told.first?["download"].text, store.titles.first { $0.subject?.id == "tt102" }?.id)
        keeper.endTrip(keep: false)
        XCTAssertTrue(store.titles.isEmpty)
        XCTAssertEqual(keeper.tripTold, .null)
        XCTAssertEqual(store.read("trip"), .null)
    }

    func testKeepingATripLeavesWhatIsReadyAsSavedByHand() async {
        await pack(packed([take(1), take(2)]))
        finish()
        var title = store.titles.first { $0.subject?.id == "tt102" }!
        title.state = .loading
        store.put(title)

        keeper.endTrip(keep: true)
        XCTAssertEqual(films, ["tt101"])
        XCTAssertEqual(owners, [nil])
    }

    func testWhatWasHereBeforeTheTripStaysAfterIt() async {
        keeper.keep([take(1)["request"]])
        await settle()
        finish()
        holds([film(2)])
        await keepList()
        finish()
        await pack(packed([take(1), take(2), take(3)]))
        finish()

        XCTAssertEqual(told.map { $0["own"] }, [false, false, true])
        XCTAssertEqual(films, ["tt101", "tt102", "tt103"])
        keeper.endTrip(keep: false)
        XCTAssertEqual(films, ["tt101", "tt102"])
    }

    func testATitleOfTheTripStaysWhenItsListLetsItGo() async {
        holds([film(1)])
        await keepList()
        finish()
        await pack(packed([take(1)]))
        holds([film(1, watched: true)])
        await later(Self.hour)
        await later(25 * Self.hour)
        await later(25 * Self.hour)
        XCTAssertEqual(films, ["tt101"])
        XCTAssertEqual(owners, ["trip"])

        keeper.endTrip(keep: false)
        XCTAssertTrue(films.isEmpty)
    }

    func testAListAndAShowTakeOverWhatTheTripHas() async {
        await pack(packed([take(1), takeEpisode(1), takeEpisode(2)]))
        finish()
        answers([row(1)])
        holds([film(1), showRow])
        await keepList()

        XCTAssertEqual(store.titles.count, 3)
        keeper.endTrip(keep: false)
        XCTAssertEqual(films, ["tt101"])
        XCTAssertEqual(episodes, [1])
    }

    func testStoppingAListGivesWhatIsOnItsWayToTheTrip() async {
        holds([film(1), film(2)])
        await keepList()
        await pack(packed([take(1)]))
        keeper.dropList("lst_1")

        XCTAssertEqual(films, ["tt101"])
        XCTAssertEqual(owners, ["trip"])
    }

    func testWhatIsAskedForByHandIsNoLongerTheTrips() async {
        await pack(packed([take(1)]))
        keeper.keep([take(1)["request"]])
        finish()

        keeper.endTrip(keep: false)
        XCTAssertEqual(films, ["tt101"])
    }

    func testTheTripKeepsToItsLimit() async {
        await pack(packed([take(1), take(2), take(3)], bytes: 250))
        await until { self.told.last?["state"] == "failed" }
        XCTAssertEqual(told.map { $0["state"] }, ["loading", "loading", "failed"])
        XCTAssertEqual(told.last?["reason"], "err.tripFull")

        // Taking one out makes room for the one that did not fit.
        keeper.drop([store.titles.first { $0.subject?.id == "tt101" }!.id])
        await settle()
        await until { self.told.last?["state"] == "loading" }
        XCTAssertEqual(told.map { $0["id"] }, ["tt102", "tt103"])
        XCTAssertEqual(told.map { $0["state"] }, ["loading", "loading"])
    }

    func testAListFetchesAFileTheTripHadNoRoomFor() async {
        await pack(packed([take(1), take(2, path: "films/2.mkv")], bytes: 100))
        await until { self.told.last?["reason"] == "err.tripFull" }
        holds([film(2, path: "films/2.mkv")])
        await keepList()
        await until { self.told.last?["state"] == "loading" }
        XCTAssertEqual(store.titles.first { $0.path == "films/2.mkv" }?.rule?.id == "trip", false)
    }

    func testUnavailableWatchedCheckPreservesCopy() async throws {
        await pack(packed([take(1)]))
        finish()
        let title = try XCTUnwrap(store.titles.first)
        XCTAssertTrue(title.isReady)
        XCTAssertEqual(films, ["tt101"])
        store.write("marks", .object([title.progressKey: true]))
        XCTAssertTrue(store.read("marks")[title.progressKey].isTrue)
        let path = "GET /api/watched/title/movie/tt101"
        let before = server.lines.filter { $0 == path }.count
        server.on(path, ["messageKey":"err.unavailable"], status: 503)
        let file = store.file(title)
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data([42]).write(to: file)
        let trip = store.read("trip")
        let kept = await keeper.dropWatched([title.id])
        XCTAssertGreaterThan(server.lines.filter { $0 == path }.count, before)
        XCTAssertEqual(kept, 1)
        XCTAssertEqual(films, ["tt101"])
        XCTAssertEqual(store.read("trip"), trip)
        XCTAssertEqual(try Data(contentsOf: file), Data([42]))

        server.on(path, ["enabled": true, "watched": true])
        await keeper.dropWatched([title.id])
        XCTAssertTrue(films.isEmpty)
        XCTAssertFalse(FileManager.default.fileExists(atPath: file.path))
    }

    func testCleanupRequiresFreshEvidenceForEachCopy() async {
        await pack(packed([take(1), take(2), take(3)]))
        finish()
        store.write("marks", ["movie:tt101": true, "movie:tt102": true])
        server.on("GET /api/watched/title/movie/tt101", ["enabled": true])
        server.on("GET /api/watched/title/movie/tt102", ["enabled": true, "watched": true, "id": "tt103"])
        server.on("GET /api/watched/title/movie/tt103", ["enabled": true, "watched": true])
        let kept = await keeper.dropWatched(store.titles.map(\.id))
        XCTAssertEqual(kept, 2)
        XCTAssertEqual(films, ["tt101", "tt102"])
        XCTAssertTrue(store.read("marks")["movie:tt101"].isTrue)
    }

    func testCleanupLeavesChangedCopiesAndPendingPlaybackAlone() async throws {
        await pack(packed([take(1)]))
        finish()
        var title = try XCTUnwrap(store.titles.first)
        let path = "GET /api/watched/title/movie/tt101"
        server.on(path, ["enabled": true, "watched": true])
        server.hold(path)
        let work = Task { await keeper.dropWatched([title.id]) }
        await until { self.server.lines.contains(path) }
        title["addedAt"] = "2027-01-03T00:00:00Z"
        store.put(title)
        server.release(path)
        let kept = await work.value
        XCTAssertEqual(kept, 1)
        store.write("events", [["key": .string("file:" + title.path), "kind": "progress"]])
        await keeper.dropWatched([title.id])
        XCTAssertEqual(films, ["tt101"])
        XCTAssertTrue(store.read("marks")[title.progressKey].isNull)
    }

    func testCleanupRequiresEveryEpisodeInTheFile() async throws {
        await pack(packed([takeEpisode(1)]))
        finish()
        var title = try XCTUnwrap(store.titles.first)
        title["rule"] = title["rule"].with("parts", [["season": 1, "episode": 1], ["season": 1, "episode": 2]])
        store.put(title)
        XCTAssertEqual(title.rule?.parts.count, 2)
        let path = "GET /api/watched/title/series/tt5"
        let first: JSON = ["season": 1, "episode": 1, "watched": true]
        server.on(path, ["enabled": true, "episodes": [first]])
        await keeper.dropWatched([title.id])
        XCTAssertEqual(store.titles.count, 1)
        server.on(path, ["enabled": true, "episodes": [first, ["season": 1, "episode": 2, "watched": true]]])
        await keeper.dropWatched([title.id])
        XCTAssertTrue(store.titles.isEmpty)
    }

    func testCleanupStopsWhenAccountRetires() async throws {
        await pack(packed([take(1)]))
        finish()
        let title = try XCTUnwrap(store.titles.first)
        store.write("marks", .object([title.progressKey: true]))
        let path = "GET /api/watched/title/movie/tt101"
        server.on(path, ["enabled": true, "watched": true])
        server.hold(path)
        let work = Task { await keeper.dropWatched([title.id]) }
        await until { self.server.lines.contains(path) }
        keeper.retire()
        server.release(path)
        let kept = await work.value
        XCTAssertEqual(kept, 1)
        XCTAssertEqual(films, ["tt101"])
    }

    func testWhatWasWatchedElsewhereGoesAndAMarkTakenBackKeepsTheFilm() async {
        await pack(packed([take(1), take(2)]))
        finish()
        let ids = store.titles.map(\.id), second = store.titles.first { $0.subject?.id == "tt102" }!
        store.write("progress", .object([second.progressKey: ["finished": true, "updatedAt": "2026-12-28T10:00:00.000Z"]]))
        server.on("GET /api/watched/title/movie/tt101", ["enabled": true, "watched": true])
        server.on("GET /api/watched/title/movie/tt102", ["enabled": true, "watched": false])
        await keeper.dropWatched(ids)
        XCTAssertEqual(films, ["tt102"])

        // Watched once more here.
        store.write("progress", .object([second.progressKey: ["finished": true, "updatedAt": "2026-12-29T10:00:00.000Z"]]))
        XCTAssertEqual(keeper.listed.items.map { $0["watched"].isTrue }, [true])
    }

    func testABiggerLimitFetchesWhatDidNotFit() async {
        await pack(packed([take(1), take(2)], bytes: 100, until: "2027-02-01"))
        await until { self.told.last?["state"] == "failed" }
        await pack(packed([], bytes: 200))
        await until { self.told.last?["state"] == "loading" }

        XCTAssertEqual(told.map { $0["state"] }, ["loading", "loading"])
        XCTAssertEqual(keeper.tripTold["until"], .null)
    }

    func testTheSameTitleIsNotPackedTwice() async {
        await pack(packed([take(1)]))
        var other = take(1)
        other = other.with("id", "tmdb:1").with("request", other["request"].with("id", "tmdb:1"))
        await pack(packed([other, takeEpisode(1)]))

        XCTAssertEqual(told.count, 2)
        XCTAssertEqual(store.titles.count, 2)
    }

    func testATripThatWasCutOffGoesOnAfterAStart() async {
        await pack(packed([take(1), take(2)]))
        store.remove(store.titles.first { $0.subject?.id == "tt102" }!.id)
        open()
        await keeper.resume()
        await settle()
        XCTAssertEqual(films, ["tt101", "tt102"])

        store.write("trip", store.read("trip").with("ending", "remove"))
        open()
        await keeper.resume()
        XCTAssertTrue(store.titles.isEmpty)
        XCTAssertEqual(store.read("trip"), .null)
    }

    func testAFilmTheLibraryHasMeanwhileIsStillTheTrips() async {
        server.on("POST /api/device-source", ["kind": "library", "path": "lib/Film.mkv"])
        await pack(packed([take(1)]))
        await until { self.store.titles.first?.path == "lib/Film.mkv" }

        XCTAssertEqual(told.map { $0["file"] }, ["lib/Film.mkv"])
        XCTAssertEqual(keeper.trip?.items.first?.path, "lib/Film.mkv")
        keeper.endTrip(keep: false)
        XCTAssertTrue(store.titles.isEmpty)
    }

    func testTheLastTitleTakenOutEndsTheTrip() async {
        await pack(packed([take(1)]))
        keeper.drop(store.titles.map(\.id))

        XCTAssertEqual(keeper.tripTold, .null)
        keeper.pack(packed([]))
        XCTAssertNil(keeper.trip)
    }

    private func until(_ done: () -> Bool) async {
        for _ in 0..<2000 where !done() { try? await Task.sleep(for: .milliseconds(1)) }
    }
}
