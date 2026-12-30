import XCTest
@testable import OfflineCore

@MainActor final class TitleTests: XCTestCase {
    private let server = FakeServer()
    private var orders: [PlayOrder] = [], asked: [String?] = []
    private func page(_ way: Way, card: Card? = nil, account: JSON = [:], autoplay: Bool = false) async -> TitleModel {
        let page = TitleModel(client(server), way, card: card, account: Account(account), preferences: Preferences(["streamSort": "rule:r1"]), english, autoplay: autoplay)
        page.begin = { [weak self] in self?.orders.append($0) }
        await page.load()
        return page
    }
    private func film(_ sources: [JSON], position: JSON = .null) {
        server.on("GET /api/meta/movie/tt1", ["name": "Film", "releaseInfo": "2001"])
        server.on("GET /api/watched/title/movie/tt1", ["watched": false])
        server.on("GET /api/progress/movie:tt1", position)
        server.on("GET /api/watchlist", [["type": "movie", "id": "tt1"]])
        server.on("GET /api/source-profiles", ["profiles": [["id": "r1", "name": "Mine"]]])
        server.on("GET /api/local-streams/movie/tt1", .array(sources.filter { $0["kind"].string == "library" }))
        server.on("GET /api/remote-libraries", ["libraries": []])
        server.on("GET /api/stream-sources/movie/tt1", [["key": "one"]])
        server.on("GET /api/streams/movie/tt1?addon=one", .array(sources.filter { $0["kind"].string != "library" }))
    }
    private let good = stream("good", rule: "meets", rank: 1), other = stream("other", rule: "meets", rank: 2), bad = stream("bad", rule: "breaks", rank: 9)

    func testShowsTheTitleItsSourcesAndTheStar() async {
        film([other, good])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.name, "Film")
        await until("sources") { !page.asking && page.starred == true }
        XCTAssertEqual(page.sources.map(\.id), ["good", "other"])
        XCTAssertEqual(page.current?.id, "good")
    }

    /// OK on a source only chooses it. Play, From the beginning and the line under the buttons are then about it.
    func testChoosingASourceDoesNotPlayIt() async {
        film([other, good], position: ["position": 600, "duration": 6000])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.panelOpen = true
        page.choose(page.sources[1])
        XCTAssertFalse(page.panelOpen)
        XCTAssertEqual(orders.count, 0)
        XCTAssertEqual(page.current?.id, "other")
        XCTAssertEqual(page.resume?.position, 600)
        page.start()
        page.start(beginning: true)
        XCTAssertEqual(orders.map(\.source.id), ["other", "other"])
        XCTAssertEqual(orders.map(\.start), [600, 0])
        XCTAssertEqual(orders[0].key, "movie:tt1")
    }

    func testPlayWaitsForTheSources() async {
        film([good])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()), autoplay: true)
        await until("play") { self.orders.count == 1 }
        XCTAssertEqual(page.play, .idle)
    }

    // A play a phone or a party asked for

    private func sent(_ way: Way, source: String? = nil, placed: Bool = true) async -> TitleModel {
        let page = TitleModel(client(server), way, account: Account([:]), preferences: Preferences(["streamSort": "rule:r1"]), english, asked: Asked(play: "id-1", source: source, placed: placed))
        page.begin = { [weak self, weak page] in self?.orders.append($0); self?.asked.append(page?.asked?.play) }
        await page.load()
        return page
    }

    func testASentTitleStartsItselfFromTheSourceThePhonePlayed() async {
        film([good, other], position: ["position": 600, "duration": 6000, "stableKey": "s-good"])
        let page = await sent(.title(TitleRef("movie", "tt1"), nil, Origin()), source: "s-other")
        await until("play") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].source.id, "other")
        XCTAssertEqual(asked, ["id-1"])
        XCTAssertNil(page.asked, "the next play here is the viewer's own")
    }

    func testASentTitleWithoutThatSourceGoesByTheRule() async {
        film([other, good])
        _ = await sent(.title(TitleRef("movie", "tt1"), nil, Origin()), source: "s-elsewhere")
        await until("play") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].source.id, "good")
    }

    /// The phone says where to start, so the stored place that could not be read does not matter.
    func testASentTitleWithAPlaceDoesNotWaitForTheStoredOne() async {
        film([good])
        server.on("GET /api/progress/movie:tt1", [:], status: 500)
        _ = await sent(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("play") { self.orders.count == 1 }
        orders = []
        var refused: Bool?
        let page = await sent(.title(TitleRef("movie", "tt1"), nil, Origin()), placed: false)
        page.refused = { refused = $0 }
        await until("told") { refused != nil || page.notice != nil }
        XCTAssertEqual(orders.count, 0)
    }

    func testSaysWhetherTheViewerCanHelpASentTitle() async {
        film([bad])
        var said: [Bool] = []
        let page = await sent(.title(TitleRef("movie", "tt1"), nil, Origin()))
        page.refused = { said.append($0) }
        page.start()
        await until("a choice") { !said.isEmpty }
        film([])
        let empty = await sent(.title(TitleRef("movie", "tt1"), nil, Origin()))
        empty.refused = { said.append($0) }
        empty.start()
        await until("nothing") { said.count > 1 }
        XCTAssertEqual([said.first, said.last], [true, false])
    }

    func testPlayOpensThePanelWhenEverySourceBreaksTheRule() async {
        film([bad])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        var open: Bool?
        page.refused = { _ in open = page.panelOpen }
        page.start()
        await until("panel") { page.panelOpen }
        XCTAssertEqual(open, false)
        XCTAssertEqual(orders.count, 0)
    }

    func testSaysThatThereIsNothingToPlay() async {
        film([])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        page.start()
        await until("says so") { page.notice == english("sources_none") }
        server.on("GET /api/streams/movie/tt1?addon=one", [:], status: 502)
        page.retrySources()
        page.start()
        await until("failed") { page.notice == english("player_sources_failed") }
    }

    func testAnOwnFileTheCatalogueCannotAnswerForStillOpens() async {
        server.on("GET /api/meta/movie/tt1", [:], status: 502)
        server.on("GET /api/progress/file:Films/A.mkv", .null)
        server.on("POST /api/library/source", ["id": "s1", "stableKey": "k"])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin(path: "Films/A.mkv")))
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.name, "A")
        XCTAssertTrue(page.canStar)
        await until("source") { page.current != nil }
        page.start()
        XCTAssertEqual(orders.first?.key, "file:Films/A.mkv")
        XCTAssertNil(orders.first?.videoId)
    }

    func testAnOwnFileOutsideTheCatalogueCanHaveAStar() async {
        server.on("GET /api/library/title?path=Films/A.mkv", .null)
        server.on("GET /api/progress/file:Films/A.mkv", .null)
        server.on("POST /api/library/source", ["id": "s1", "stableKey": "k"])
        server.on("GET /api/library/favorites?limit=120&skip=0", ["items": [["path": "Films/B.mkv"]], "total": 2])
        server.on("GET /api/library/favorites?limit=120&skip=1", ["items": [["path": "Films/A.mkv"]], "total": 2])
        server.on("POST /api/library/favorite", ["path": "Films/A.mkv", "favorite": false])
        let page = await page(.file("Films/A.mkv"))
        await until("the star is known") { page.starred != nil }
        XCTAssertEqual(page.starred, true)
        await page.toggleStar()
        XCTAssertEqual(page.starred, false)
        XCTAssertEqual(server.bodies("POST /api/library/favorite").last, ["path": "Films/A.mkv", "favorite": false])
    }

    func testAChildCanStarAnOwnLibraryFileWithoutSeeingTheCatalogue() async {
        server.on("GET /api/library/title?path=Films/A.mkv", .null)
        server.on("GET /api/progress/file:Films/A.mkv", .null)
        server.on("POST /api/library/source", ["id": "s1", "stableKey": "k"])
        server.on("GET /api/library/favorites?limit=120&skip=0", ["items": [["path": "Films/A.mkv"]], "total": 1])
        server.on("POST /api/library/favorite", ["path": "Films/A.mkv", "favorite": false])
        let page = await page(.file("Films/A.mkv"), account: ["child": true, "catalogue": false])
        await until("the star is read") { page.starred != nil }
        XCTAssertTrue(page.canStar)
        await page.toggleStar()
        XCTAssertEqual(server.bodies("POST /api/library/favorite").last, ["path": "Films/A.mkv", "favorite": false])
    }

    func testFromTheBeginningIsOfferedForAnyStoredPosition() async {
        film([good], position: ["position": 10, "duration": 6000])
        let first = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !first.asking && first.current != nil }
        XCTAssertNil(first.resume)
        XCTAssertTrue(first.canStartOver)
        first.start()
        await until("starts over") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 0)

        film([good], position: ["position": 5900, "duration": 6000])
        let finished = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !finished.asking && finished.current != nil }
        XCTAssertNil(finished.resume)
        XCTAssertTrue(finished.canStartOver)
    }

    func testOwnFolderEpisodesCanBeMarkedWithSeasonAndWholeShow() async {
        let files: [JSON] = (1...2).map { ["kind": "file", "path": .string("Set/\($0).mkv"), "season": 1, "episode": .number(Double($0)), "label": .string("E\($0)")] }
        server.on("GET /api/library/browse?path=Set&skip=0&limit=60&groupSeries=1", ["total": 2, "items": .array(files)])
        for name in 1...2 { server.on("GET /api/progress/file:Set/\(name).mkv", .null) }
        let marked: JSON = ["enabled": true, "type": "series", "episodes": [["season": 1, "episode": 1, "watched": true], ["season": 1, "episode": 2, "watched": true]]]
        server.on("GET /api/watched/title/series/local:Set", marked)
        server.on("POST /api/watched", marked)
        let page = await page(.file("Set"), card: Card(favourite: ["kind": "library", "path": "Set", "label": "Set", "itemKind": "folder"], english))
        await until("marks") { page.watched.enabled }
        await page.mark(true, Episode(1, 2))
        let one = server.bodies("POST /api/watched").last
        XCTAssertEqual(one?["id"], "local:Set")
        XCTAssertEqual(one?["scope"], "episode")
        XCTAssertEqual(one?["season"], 1)
        XCTAssertEqual(one?["episode"], 2)
        XCTAssertEqual(one?["episodes"], [["season": 1, "episode": 1], ["season": 1, "episode": 2]])
        await page.mark(false, nil)
        let whole = server.bodies("POST /api/watched").last
        XCTAssertEqual(whole?["scope"], "title")
        XCTAssertEqual(whole?["episodes"], [["season": 1, "episode": 1], ["season": 1, "episode": 2]])
    }

    func testGoingOnReadsTheNextSeasonsRatings() async {
        server.on("GET /api/meta/series/tt1", SeriesTests.meta)
        server.on("GET /api/meta/series/tt1/extras", ["rate": true])
        server.on("GET /api/meta/series/tt1/seasons/2/ratings", ["episodes": [["episode": 1, "rating": 8.4, "airDate": "2021-01-01"]],
                                                                   "episodeNumbers": [1], "seasonAirDates": [["episode": 1, "airDate": "2021-01-01"]]])
        server.on("GET /api/watched/title/series/tt1", ["enabled": true, "pointer": ["season": 1, "episode": 1]])
        server.on("GET /api/progress", [])
        server.on("GET /api/remote-libraries", ["libraries": []])
        for id in ["tt1:1:2", "tt1:2:1"] {
            server.on("GET /api/progress/series:" + id, .null)
            server.on("GET /api/local-streams/series/" + id, [])
            server.on("GET /api/stream-sources/series/" + id, [["key": "one"]])
            server.on("GET /api/streams/series/\(id)?addon=one", [stream("x" + id, ["addonKey": "one"])])
        }
        let page = await page(.title(TitleRef("series", "tt1"), nil, Origin()))
        await until("extras") { page.extrasLoaded }
        XCTAssertEqual(page.episode, Episode(1, 2))
        page.goOn()
        await until("season ratings") { page.ratings[Episode(2, 1)] == 8.4 }
        XCTAssertTrue(server.lines.contains("GET /api/meta/series/tt1/seasons/2/ratings"))
    }

    func testMediaServerListFailureIsShownWithOtherSourcesAndCanBeRetried() async {
        film([good])
        server.on("GET /api/remote-libraries", ["error": "unavailable"], status: 503)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        XCTAssertEqual(page.sources.map(\.id), ["good"])
        XCTAssertTrue(page.serversFailed)
        XCTAssertFalse(page.sourcesFailed)
        server.on("GET /api/remote-libraries", ["libraries": []])
        page.retrySources()
        await until("retried") { !page.asking && !page.serversFailed }
    }

    func testAFolderWithOneFileKeepsItsStarOnTheFolder() async throws {
        server.on("GET /api/library/browse?groupSeries=1&limit=60&path=Films/A&skip=0", ["items": [["kind": "file", "path": "Films/A/A.mkv"]], "total": 1])
        server.on("GET /api/library/title?path=Films/A", .null)
        server.on("GET /api/library/favorites?limit=120&skip=0", ["items": [["path": "Films/A"]], "total": 1])
        server.on("POST /api/library/favorite", ["path": "Films/A", "favorite": false])
        var card = Card(id: "f", kind: "folder", name: "A", way: .file("Films/A"))
        card.isFolder = true
        let opened = try await Titles.open(client(server), .file("Films/A"), card: card)
        let backend = try XCTUnwrap(opened?.backend)
        XCTAssertTrue(backend.canStar)
        let starred = try await backend.starred()
        XCTAssertTrue(starred)
        try await backend.star(false, name: "A", poster: nil)
        XCTAssertEqual(server.bodies("POST /api/library/favorite").last, ["path": "Films/A", "favorite": false])
    }

    func testASeriesPlaysTheNextEpisodeAndGoesOn() async {
        server.on("GET /api/meta/series/tt1", SeriesTests.meta)
        server.on("GET /api/watched/title/series/tt1", ["pointer": ["season": 1, "episode": 1]])
        server.on("GET /api/progress", [])
        server.on("GET /api/remote-libraries", ["libraries": []])
        for id in ["tt1:1:2", "tt1:2:1"] {
            server.on("GET /api/progress/series:" + id, .null)
            server.on("GET /api/local-streams/series/" + id, [])
            server.on("GET /api/stream-sources/series/" + id, [["key": "one"]])
            server.on("GET /api/streams/series/\(id)?addon=one", [stream("x" + id, ["addonKey": "one"])])
        }
        let page = await page(.title(TitleRef("series", "tt1"), nil, Origin()))
        XCTAssertEqual(page.episode, Episode(1, 2))
        XCTAssertEqual(page.episodeLine, "S01E02 · E12")
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].videoId, "tt1:1:2")
        XCTAssertEqual(page.next?.at, Episode(2, 1))
        page.goOn()
        await until("goes on") { self.orders.count == 2 }
        XCTAssertEqual(orders[1].key, "series:tt1:2:1")
        XCTAssertEqual(page.season, 2)
        XCTAssertNil(page.next)
    }

    func testOwnEpisodesGoOnToTheUnfinishedOneAfterAPlay() async {
        let files: [JSON] = (1...3).map { ["kind": "file", "path": .string("Set/\($0).mkv"), "season": 1, "episode": .number(Double($0)), "label": .string("\($0)")] }
        server.on("GET /api/library/browse?path=Set&skip=0&limit=60&groupSeries=1", ["total": 3, "items": .array(files)])
        for name in 1...3 { server.on("GET /api/progress/file:Set/\(name).mkv", .null) }
        server.on("POST /api/library/source") { Reply(status: 200, body: (["id": .string(try JSON(data: $0.httpBody!)["path"].words), "name": "x"] as JSON).data) }
        let page = await page(.file("Set"), card: Card(favourite: ["kind": "library", "path": "Set", "label": "Set", "itemKind": "folder"], english))
        XCTAssertEqual(page.episode, Episode(1, 1))
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].key, "file:Set/1.mkv")
        // The answer about the place is there only after the player has stored it.
        let server = server
        await page.returned(after: Task { server.on("GET /api/progress/file:Set/1.mkv", ["position": 98, "duration": 100]) }).value
        XCTAssertTrue(page.hasSeen(Episode(1, 1)))
        XCTAssertEqual(page.episode, Episode(1, 2))
    }

    func testAnEpisodeChosenRightAfterAPlayWaitsForItsOwnPlace() async {
        server.on("GET /api/meta/series/tt1", SeriesTests.meta)
        server.on("GET /api/watched/title/series/tt1", ["pointer": ["season": 1, "episode": 1]])
        server.on("GET /api/progress", [])
        server.on("GET /api/remote-libraries", ["libraries": []])
        for id in ["tt1:1:2", "tt1:2:1"] {
            server.on("GET /api/progress/series:" + id, ["position": 600, "duration": 1000])
            server.on("GET /api/local-streams/series/" + id, [])
            server.on("GET /api/stream-sources/series/" + id, [["key": "one"]])
            server.on("GET /api/streams/series/\(id)?addon=one", [stream("x" + id, ["addonKey": "one"])])
        }
        let page = await page(.title(TitleRef("series", "tt1"), nil, Origin()))
        XCTAssertEqual(page.episode, Episode(1, 2))
        // The player is still storing where it stopped; the other episode's place comes late.
        let server = server
        server.on("GET /api/progress/series:tt1:1:2", ["position": 100, "duration": 1000])
        server.hold("GET /api/progress/series:tt1:2:1")
        let closing = Task { try? await Task.sleep(for: .milliseconds(60)); server.on("GET /api/progress/series:tt1:1:2", ["position": 700, "duration": 1000]) }
        let back = page.returned(after: closing)
        page.pick(Episode(2, 1))
        page.start()
        await back.value
        XCTAssertEqual(orders.count, 0, "its place is not known yet")
        server.release("GET /api/progress/series:tt1:2:1")
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 600)

        // There and back before the place is stored.
        server.on("GET /api/progress/series:tt1:1:2", ["position": 100, "duration": 1000])
        let slow = Task { try? await Task.sleep(for: .milliseconds(150)); server.on("GET /api/progress/series:tt1:1:2", ["position": 800, "duration": 1000]) }
        let again = page.returned(after: slow)
        page.pick(Episode(1, 2))
        page.start()
        await until("plays again") { self.orders.count == 2 }
        XCTAssertEqual(orders[1].start, 800)
        await again.value
    }

    func testAPlaceReadBeforeAMarkIsForgotten() async {
        let line = "GET /api/progress/series:tt1:2:1"
        server.on("GET /api/meta/series/tt1", SeriesTests.meta)
        server.on("GET /api/watched/title/series/tt1", ["pointer": ["season": 1, "episode": 1]])
        server.on("GET /api/progress", [])
        server.on("GET /api/remote-libraries", ["libraries": []])
        for id in ["tt1:1:2", "tt1:2:1"] {
            server.on("GET /api/progress/series:" + id, ["position": 600, "duration": 1000])
            server.on("GET /api/local-streams/series/" + id, [])
            server.on("GET /api/stream-sources/series/" + id, [])
        }
        server.on("POST /api/progress", ["ok": true])
        let page = await page(.title(TitleRef("series", "tt1"), nil, Origin()))
        server.hold(line)
        page.pick(Episode(2, 1))
        await until("asked") { self.server.lines.contains(line) }
        try? await Task.sleep(for: .milliseconds(20))
        server.on(line, ["position": 1000, "duration": 1000])
        async let marked: Void = page.finish()
        await until("marked") { self.server.lines.contains("POST /api/progress") }
        server.release(line)
        await marked
        await until("read again") { self.server.lines.filter { $0 == line }.count == 2 }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertNil(page.resume)
    }

    func testAMediaServersEpisodesAreReadAgainAfterTheyWerePlayed() async {
        let at = "GET /api/remote-libraries/s/items/"
        server.on(at + "show", ["item": ["id": "show", "type": "series", "name": "Show"]])
        server.on(at + "show/state", [:])
        server.on(at + "show/episodes", ["items": .array((1...3).map { ["id": .string("e\($0)"), "type": "episode", "season": 1, "episode": .number(Double($0)), "name": .string("\($0)")] })])
        server.on("GET /api/remote-libraries/personal", ["items": []])
        for name in 1...3 {
            server.on(at + "e\(name)/state", ["watched": false, "position": 0])
            server.on(at + "e\(name)/sources", ["streams": [["sourceId": .string("v\(name)"), "kind": "remote", "playable": true, "name": "x", "remoteItem": ["libraryId": "s", "itemId": .string("e\(name)")]]]])
        }
        let page = await page(.server(ServerItem("s", "show")))
        XCTAssertEqual(page.episode, Episode(1, 1))
        page.start()
        await until("plays") { self.orders.count == 1 }
        page.goOn()
        await until("goes on") { self.orders.count == 2 }
        server.on(at + "e1/state", ["watched": true])
        await page.returned(after: nil).value
        XCTAssertTrue(page.watched[Episode(1, 1)], "the first of two played episodes is marked as well")
    }

    func testAnAnswerToAPanelLeftBehindDoesNotCloseAnother() async {
        film([good])
        server.on("GET /api/libraries", [["id": "one", "name": "One", "type": "movie", "writable": true]])
        server.on("GET /api/addons", [["key": "one"]])
        server.on("POST /api/downloads", ["status": "queued"])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()), account: ["role": "admin"])
        await until("sources") { page.sources.count == 1 && page.canSave }
        await page.open(.saving)
        guard let saving = page.choices as? SavingModel else { return XCTFail("no panel") }
        await saving.load()
        server.hold("POST /api/downloads")
        saving.rows.first { $0.id == "source" }?.act()
        await until("asked") { self.server.lines.contains("POST /api/downloads") }
        page.choices = nil
        await page.open(.list)
        XCTAssertTrue(page.choices is ListChoice)
        server.release("POST /api/downloads")
        await until("said") { page.notice != nil }
        XCTAssertTrue(page.choices is ListChoice)
    }

    func testMarksAndTakesBack() async {
        film([good], position: ["position": 600, "duration": 6000])
        server.on("POST /api/progress", ["ok": true])
        server.on("POST /api/progress/forget", ["ok": true])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        XCTAssertTrue(page.canForget)
        XCTAssertFalse(page.forgetsSilently)
        await page.finish()
        XCTAssertEqual(server.bodies("POST /api/progress").first?["final"], true)
        await page.forget()
        XCTAssertEqual(server.bodies("POST /api/progress/forget").first?["keys"], ["movie:tt1"])
        XCTAssertNil(page.notice)
    }

    func testAMarkWaitsForThePlayerToStoreWhereItStopped() async {
        film([good], position: ["position": 600, "duration": 6000])
        server.on("POST /api/progress", ["ok": true])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        let (stopped, stores) = AsyncStream.makeStream(of: Void.self)
        let closing = Task { for await _ in stopped {} }
        page.returned(after: closing)
        let mark = Task { await page.finish() }
        try? await Task.sleep(for: .milliseconds(60))
        XCTAssertFalse(server.lines.contains("POST /api/progress"), "the place the player stores later would take the mark back")
        stores.finish()
        await mark.value
        XCTAssertTrue(server.lines.contains("POST /api/progress"))
    }

    private func version(_ id: String, _ item: String, library: String = "s") -> JSON {
        stream(id, rule: "meets", rank: id == "far" ? 3 : 1, ["remoteItem": ["libraryId": .string(library), "itemId": .string(item), "mediaSourceId": .string("v-" + item)]])
    }

    func testAVersionOfAMediaServerGoesOnFromItsOwnPlace() async {
        film([good, version("far", "i1")])
        server.on("GET /api/remote-libraries/s/items/i1/state", ["watched": false, "position": 900, "duration": 6000, "mediaSourceId": "v-i1"])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        XCTAssertNil(page.resume)
        page.choose(page.sources.first { $0.id == "far" }!)
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 900)
        XCTAssertEqual(page.resume?.position, 900)
        page.choose(page.sources.first { $0.id == "good" }!)
        XCTAssertNil(page.resume, "the place belongs to the other version")
    }

    func testAPlaceOfAVersionThatCannotBeReadIsSaidBeforeTheFilmStartsOver() async {
        film([version("far", "i1")])
        let line = "GET /api/remote-libraries/s/items/i1/state"
        server.on(line, ["error": "x"], status: 502)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.start()
        await until("said") { page.notice == english("media_server_state_error") }
        XCTAssertEqual(orders.count, 0)
        server.on(line, ["watched": false, "position": 900, "duration": 6000, "mediaSourceId": "v-i1"])
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 900)
    }

    func testAPlaceOfAVersionThatStaysUnreadStartsOverWhenAskedAgain() async {
        film([version("far", "i1")])
        server.on("GET /api/remote-libraries/s/items/i1/state", ["error": "x"], status: 502)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.start()
        await until("said") { page.notice != nil }
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 0)
    }

    func testAPlaceWithoutAVersionBelongsToNoneOfThem() async {
        film([version("far", "i1")])
        server.on("GET /api/remote-libraries/s/items/i1/state", ["watched": false, "position": 900, "duration": 6000])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 0)
    }

    func testThePlaceOfTheTitleGoesBeforeTheOneOfItsVersion() async {
        film([version("far", "i1")], position: ["position": 600, "duration": 6000])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.start()
        XCTAssertEqual(orders.map(\.start), [600])
        XCTAssertFalse(server.lines.contains { $0.hasSuffix("/state") })
    }

    private func show(_ states: [String: JSON]) {
        let at = "/api/remote-libraries/s/items/"
        server.on("GET " + at + "show", ["item": ["id": "show", "type": "series", "name": "Show"]])
        server.on("GET " + at + "show/state", [:])
        server.on("GET " + at + "show/episodes", ["items": .array([(1, 1), (1, 2), (2, 1)].map { ["id": .string("e\($0)\($1)"), "type": "episode", "season": .number(Double($0)), "episode": .number(Double($1)), "name": "x"] })])
        server.on("GET /api/remote-libraries/personal", ["items": []])
        for (id, state) in states {
            server.on("GET " + at + id + "/state", state)
            server.on("GET " + at + id + "/sources", ["streams": []])
            server.on("PATCH " + at + id + "/state", ["watched": true])
        }
    }

    func testASeasonOfAMediaServerShowsWhatWasSeenInIt() async {
        show(["e11": ["watched": false], "e12": ["watched": false], "e21": ["watched": true]])
        let page = await page(.server(ServerItem("s", "show")))
        page.show(season: 2)
        await until("the season is read") { page.watched[Episode(2, 1)] }
    }

    func testAWholeShowOfAMediaServerIsMarked() async {
        show(["e11": ["watched": false], "e12": ["watched": false], "e21": ["watched": false]])
        let page = await page(.server(ServerItem("s", "show")))
        await page.mark(true, nil)
        XCTAssertNil(page.notice)
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("PATCH") }.count, 3)
        XCTAssertTrue(page.watched[Episode(2, 1)])
    }

    func testUnmarkingAWholeShowReachesSeasonsNobodyOpened() async {
        show(["e11": ["watched": false], "e12": ["watched": false], "e21": ["watched": true]])
        let page = await page(.server(ServerItem("s", "show")))
        await page.mark(false, nil)
        XCTAssertEqual(server.bodies("PATCH /api/remote-libraries/s/items/e21/state").first?["watched"], false)
    }

    func testListsAreShownOnceItIsKnownWhichHoldTheTitle() async {
        server.on("GET /api/lists", ["lists": [["id": "l1", "name": "Mine", "own": true, "editable": true]]])
        server.on("GET /api/lists/containing", ["lists": ["l1"]])
        server.hold("GET /api/lists/containing")
        let choice = ListChoice(client(server), TitleRef("movie", "tt1"), name: "Film", poster: nil, year: nil, english)
        let load = Task { await choice.load() }
        await until("asked") { self.server.lines.count == 2 }
        try? await Task.sleep(for: .milliseconds(40))
        XCTAssertEqual(choice.rows.map(\.text), ["Mine"])
        server.release("GET /api/lists/containing")
        await load.value
        XCTAssertEqual(choice.rows.map(\.on), [true])
    }

    func testListsAreShownEvenWhenTheTitleCannotBeCheckedAgainstThem() async {
        server.on("GET /api/lists", ["lists": [["id": "l1", "name": "Mine", "own": true, "editable": true]]])
        server.on("GET /api/lists/containing", ["error": "Lists are busy"], status: 503)
        let choice = ListChoice(client(server), TitleRef("movie", "tt1"), name: "Film", poster: nil, year: nil, english)
        await choice.load()
        XCTAssertEqual(choice.rows.map(\.text), ["Mine", "Lists are busy"])
        XCTAssertEqual(choice.rows.last?.kind, .wrong)
    }

    func testAnAddonThatFailedIsNotAnAddonWithoutSources() async {
        film([])
        server.on("GET /api/streams/movie/tt1?addon=one", [], headers: ["x-source-failed": "1"])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("answers") { !page.asking }
        XCTAssertTrue(page.sourcesFailed)
        server.on("GET /api/streams/movie/tt1?addon=one", [good])
        page.retrySources()
        await until("asked again") { page.sources.count == 1 }
        XCTAssertFalse(page.sourcesFailed)
    }

    func testANoticeDoesNotHideAnAddonThatFailed() async {
        film([])
        server.on("GET /api/stream-sources/movie/tt1", [["key": "one"], ["key": "two"]])
        server.on("GET /api/streams/movie/tt1?addon=one", [stream("a", kind: "unsupported", ["playable": false, "title": "Set up"])])
        server.on("GET /api/streams/movie/tt1?addon=two", [], headers: ["x-source-failed": "1"])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("answers") { !page.asking }
        XCTAssertTrue(page.sourcesFailed)
        server.on("GET /api/streams/movie/tt1?addon=two", [good])
        page.start()
        await until("Play asks again") { self.orders.count == 1 }
    }

    func testWhatAnAddonSaysIsShownOnceAndASourceListedTwiceToo() async {
        let said = stream("a", kind: "unsupported", ["playable": false, "title": "Set up  your\naccount"])
        film([good, good, other, said, said])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        XCTAssertEqual(page.sources.map(\.id), ["good", "other"])
        XCTAssertEqual(page.notices, ["Set up your account"])
    }

    func testAProtectedSourceThatCannotPlayHereSaysWhy() async {
        func online(_ id: String, _ handle: JSON) -> JSON { stream(id, kind: "unsupported", ["playable": false, "onlineOnly": true, "title": "1080p"]).with("online", handle) }
        let foreign = online("a", ["kind": "online-drm", "drm": ["widevine"]])
        film([foreign, foreign.with("sourceId", "b")])
        var page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        XCTAssertEqual(page.sources.map(\.id), [])
        XCTAssertEqual(page.notices, [english("err_online_not_supported")])
        film([online("c", .null), good])
        page = await self.page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        XCTAssertEqual(page.sources.map(\.id), ["good"])
        XCTAssertEqual(page.notices, [english("err_online_disabled")])
    }

    private func torrents(_ settings: JSON, account: JSON = ["role": "admin"]) async -> TitleModel {
        let page = TitleModel(client(server), .title(TitleRef("movie", "tt1"), nil, Origin()), account: Account(account), preferences: Preferences(settings), english)
        page.begin = { [weak self] in self?.orders.append($0) }
        await page.load()
        await until("sources") { !page.asking }
        return page
    }

    func testATorrentIsOfferedForSavingAndNeverPlayed() async {
        let torrent = stream("magnet", kind: "torrent", ["playable": false])
        film([torrent, good])
        let page = await torrents(["realDebridConfigured": true])
        XCTAssertEqual(Set(page.sources.map(\.id)), ["magnet", "good"])
        XCTAssertEqual(page.preferred?.id, "good")
        page.choose(page.sources.first { $0.id == "magnet" }!)
        XCTAssertEqual(page.current?.badge(english), "RD")
        XCTAssertTrue(page.canSave)
        page.start()
        XCTAssertEqual(orders.count, 0)
        XCTAssertEqual(page.notice, english("err_torrent_not_playable"))
        XCTAssertEqual(page.play, .idle)

        film([torrent])
        let alone = await torrents(["realDebridConfigured": true])
        XCTAssertTrue(alone.canSave)
        let plain = await torrents([:])
        XCTAssertTrue(plain.sources.isEmpty)
        XCTAssertFalse(plain.canSave)
    }

    /// Somebody watched on elsewhere while this television slept.
    func testAPlaceIsReadAgainAfterTheAppWasAway() async {
        film([good], position: ["position": 600, "duration": 6000])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        server.on("GET /api/progress/movie:tt1", ["position": 3600, "duration": 6000])
        page.returned()
        page.start()
        await until("plays") { self.orders.count == 1 }
        XCTAssertEqual(orders[0].start, 3600)
    }

    func testTellsWhenATitleCannotBeRead() async {
        let page = await page(.title(TitleRef("movie", "tt9"), nil, Origin()))
        XCTAssertEqual(page.phase, .failed(english("tv_load_error")))
        let way = Way.title(TitleRef("series", "tt9"), nil, Origin()), named = await self.page(way, card: Card(id: "1", kind: "series", name: "The Show", way: way))
        XCTAssertEqual(named.phase, .failed("The Show could not be loaded."))
    }

    func testAFilmOpenedWithoutTheServerIsReadWhenItReturns() async {
        for line in ["GET /api/meta/movie/tt1", "GET /api/stream-sources/movie/tt1", "GET /api/local-streams/movie/tt1"] { server.on(line) { _ in throw ApiError.unreachable } }
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()), card: Card(id: "1", kind: "movie", name: "From the card", way: .title(TitleRef("movie", "tt1"), nil, Origin())))
        await until("asked") { !page.asking }
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.name, "From the card")
        XCTAssertTrue(page.away)
        film([good, other])
        await page.again()
        XCTAssertEqual(page.name, "Film")
        await until("whole") { page.isWhole }
        XCTAssertFalse(page.away)
        XCTAssertEqual(page.current?.id, "good")
    }

    func testATitleThatFailedWithoutTheServerIsReadWhenItReturns() async {
        server.on("GET /api/meta/movie/tt1") { _ in throw ApiError.unreachable }
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        XCTAssertEqual(page.phase, .failed(english("tv_load_error")))
        XCTAssertTrue(page.away)
        film([good])
        await page.again()
        XCTAssertEqual(page.phase, .ready)
        XCTAssertFalse(page.away)
    }

    func testAPlaceThatCouldNotBeReadIsReadBeforePlaying() async {
        film([good], position: ["position": 2400, "duration": 6000])
        server.on("GET /api/progress/movie:tt1") { _ in throw ApiError.unreachable }
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        XCTAssertTrue(page.away)
        XCTAssertFalse(page.isWhole)
        server.on("GET /api/progress/movie:tt1", ["position": 2400, "duration": 6000])
        page.start()
        await until("played") { self.orders.count == 1 }
        XCTAssertEqual(orders.map(\.start), [2400])
        XCTAssertTrue(page.isWhole)
    }

    func testAPlaceThatStaysUnreadIsSaidBeforePlayingFromTheStart() async {
        film([good])
        server.on("GET /api/progress/movie:tt1", [:], status: 500)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.start()
        await until("said") { page.notice == english("media_server_state_error") }
        XCTAssertEqual(page.play, .idle)
        XCTAssertEqual(orders.count, 0)
        page.start()
        await until("played") { self.orders.count == 1 }
    }

    func testAChosenSourceStaysWhenThePlaceIsReadAgain() async {
        film([good, stream("own", kind: "library")])
        for line in ["GET /api/progress/movie:tt1", "GET /api/remote-libraries"] { server.on(line) { _ in throw ApiError.unreachable } }
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking }
        page.choose(page.sources.first { $0.id == "good" }!)
        XCTAssertTrue(page.away)
        film([stream("own", kind: "library")], position: ["position": 2400, "duration": 6000])
        await page.again()
        await until("place") { page.resume != nil && !page.asking }
        XCTAssertEqual(page.current?.id, "good")
    }

    func testAMarkMadeWhileAFilmIsReadAgainStays() async {
        film([good], position: ["position": 2400, "duration": 6000])
        server.on("GET /api/meta/movie/tt1") { _ in throw ApiError.unreachable }
        let way = Way.title(TitleRef("movie", "tt1"), nil, Origin()), page = await page(way, card: Card(id: "1", kind: "movie", name: "Film", way: way))
        await until("sources") { !page.asking }
        XCTAssertNotNil(page.resume)
        server.on("GET /api/meta/movie/tt1", ["name": "Film"])
        server.forgetLog()
        server.hold("GET /api/progress/movie:tt1")
        let again = Task { await page.again() }
        await until("asked") { self.server.lines.contains("GET /api/progress/movie:tt1") }
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("POST /api/progress/forget", [:])
        let mark = Task { await page.forget() }
        await until("marked") { self.server.lines.filter { $0 == "GET /api/progress/movie:tt1" }.count > 1 }
        server.release("GET /api/progress/movie:tt1")
        await again.value
        await mark.value
        XCTAssertNil(page.resume)
    }

    /// Until the answer comes the title is still not read, or the waiting would begin anew each time.
    func testATitleThatIsBeingReadAgainIsNotWhole() async {
        film([good])
        server.on("GET /api/meta/movie/tt1") { _ in throw ApiError.unreachable }
        let way = Way.title(TitleRef("movie", "tt1"), nil, Origin()), page = await page(way, card: Card(id: "1", kind: "movie", name: "Film", way: way))
        await until("sources") { !page.asking }
        server.forgetLog()
        server.hold("GET /api/meta/movie/tt1")
        server.on("GET /api/meta/movie/tt1", ["name": "Film"])
        let again = Task { await page.again() }
        await until("asked") { self.server.lines.contains("GET /api/meta/movie/tt1") }
        XCTAssertFalse(page.isWhole)
        XCTAssertTrue(page.away)
        server.release("GET /api/meta/movie/tt1")
        await again.value
        await until("whole") { page.isWhole }
    }

    /// A refusal is an answer, and a source the person has chosen needs no others.
    func testOnlyASilentServerIsWaitedFor() async {
        film([good, stream("own", kind: "library")])
        server.on("GET /api/streams/movie/tt1?addon=one", [:], status: 502)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("refused") { !page.asking }
        XCTAssertFalse(page.away)
        server.on("GET /api/streams/movie/tt1?addon=one") { _ in throw ApiError.unreachable }
        page.retrySources()
        await until("silent") { page.away }
        page.choose(page.sources[0])
        XCTAssertFalse(page.away)
    }

    func testARefusalDoesNotHideThatAnotherWasNotReached() async {
        film([good])
        server.on("GET /api/remote-libraries", [:], status: 503)
        server.on("GET /api/stream-sources/movie/tt1") { _ in throw ApiError.unreachable }
        let line = "GET /api/stream-sources/movie/tt1"
        server.hold(line)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("refused") { self.server.lines.contains("GET /api/remote-libraries") }
        server.release(line)
        await until("done") { !page.asking }
        XCTAssertTrue(page.away)
    }

    // The square buttons

    func testTheStatusIsChosenAtOnceAndTakenBackWhenItFails() async {
        film([good])
        server.on("GET /api/title-status/movie/tt1", ["enabled": true, "status": "watching", "explicit": false])
        server.on("PUT /api/title-status/movie/tt1", ["enabled": true, "status": "planned", "explicit": true])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("status") { page.status?.isOn == true }
        XCTAssertEqual(page.status?.short, "Watching")
        XCTAssertEqual(page.status?.label, "Watching · From watching")
        await page.open(.status)
        XCTAssertEqual(page.choices?.rows.filter(\.on).map(\.id), ["none"], "only a choice of one's own is ticked")
        page.choices?.rows[1].act()
        XCTAssertNil(page.choices)
        XCTAssertEqual(page.status?.short, "Planned")
        await until("sent") { self.server.bodies("PUT /api/title-status/movie/tt1") == [["status": "planned", "name": "Film"]] }
        server.on("PUT /api/title-status/movie/tt1", ["error": "x"], status: 500)
        await page.open(.status)
        page.choices?.rows[3].act()
        XCTAssertEqual(page.status?.short, "Dropped")
        await until("taken back") { page.status?.short == "Planned" && page.notice == english("title_status_failed") }
    }

    func testListsAreTickedWithoutClosing() async {
        film([good])
        server.on("GET /api/meta/movie/tt1", ["name": "Film", "releaseInfo": "2001", "poster": "/p.jpg"])
        server.on("GET /api/lists", ["lists": [["id": "l1", "name": "Mine", "own": true, "editable": true], ["id": "l2", "name": "Theirs", "own": false], ["id": "l3", "name": "Tracked", "own": true, "editable": false]]])
        server.on("GET /api/lists/containing", ["lists": ["l1"]])
        server.on("DELETE /api/lists/l1/items/movie/tt1", ["ok": true])
        server.on("POST /api/lists/l1/items", ["error": "full"], status: 409)
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await page.open(.list)
        await page.choices?.load()
        XCTAssertEqual(page.choices?.rows.map(\.text), ["Mine"])
        page.choices?.rows[0].act()
        XCTAssertEqual(page.choices?.rows[0].on, false)
        await until("removed") { self.server.lines.contains("DELETE /api/lists/l1/items/movie/tt1") }
        try? await Task.sleep(for: .milliseconds(30))
        page.choices?.rows[0].act()
        XCTAssertEqual(page.choices?.rows[0].on, true)
        await until("taken back") { page.choices?.rows.last?.kind == .wrong }
        XCTAssertEqual(page.choices?.rows[0].on, false)
        XCTAssertEqual(self.server.bodies("POST /api/lists/l1/items")[0], ["type": "movie", "id": "tt1", "name": "Film", "year": "2001", "poster": "/p.jpg", "origin": ["kind": "catalog"]])
    }

    func testAForbiddenAddToAListDoesNotMentionDownloadRights() async {
        server.on("GET /api/lists", ["lists": [["id": "l1", "name": "Mine", "own": true, "editable": true]]])
        server.on("GET /api/lists/containing", ["lists": []])
        server.on("POST /api/lists/l1/items", [:], status: 403)
        let choice = ListChoice(client(server), TitleRef("movie", "tt1"), name: "Film", poster: nil, year: nil, english)
        await choice.load()
        choice.rows[0].act()
        await until("refused") { choice.rows.last?.kind == .wrong }
        XCTAssertEqual(choice.rows.last?.text, english("tv_err_generic"))
        XCTAssertNotEqual(choice.rows.last?.text, english("err_download_library_not_allowed"))
        XCTAssertFalse(choice.rows[0].on)
    }

    func testListLoadingIsBlankAndAFailedLoadStillSaysToCreateOnWeb() async {
        server.on("GET /api/lists", ["error": "No lists"], status: 500)
        let choice = ListChoice(client(server), TitleRef("movie", "tt1"), name: "Film", poster: nil, year: nil, english)
        XCTAssertEqual(choice.rows.map(\.text), [""])
        XCTAssertTrue(choice.reachable.isEmpty)
        await choice.load()
        XCTAssertEqual(choice.rows.map(\.text), [english("tv_lists_create_on_web"), "No lists"])
        XCTAssertEqual(choice.rows.last?.kind, .wrong)
    }

    func testAChildHasNoneOfTheSavingButtons() async {
        film([good, stream("own", kind: "library", ["localPath": "Films/Film/film.mkv"])])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()), account: ["child": true, "catalogue": true])
        await until("sources") { !page.asking }
        XCTAssertFalse(page.canSave)
        XCTAssertFalse(page.canList)
        XCTAssertFalse(page.canFollow)
    }

    func testOurOwnFileShowsItsFolderAndIsNotSavedAgain() async {
        film([stream("own", kind: "library", ["localPath": "Films/Film/film.mkv"])])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking && page.current != nil }
        XCTAssertEqual(page.folder?.path, "Films/Film")
        XCTAssertFalse(page.canSave)
    }

    func testAQueuedSourceIsSaidWhileItIsTheChosenOne() async {
        film([good, other])
        server.on("GET /api/libraries", [["id": "one", "name": "One", "type": "movie", "writable": true]])
        server.on("GET /api/source-profiles", ["profiles": []])
        server.on("POST /api/downloads", ["status": "queued"])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking && page.canSave }
        await page.open(.saving)
        await page.choices?.load()
        page.choices?.rows[0].act()
        await until("queued") { page.isQueued }
        XCTAssertTrue(page.isGood)
        XCTAssertEqual(page.notice, english("save_queued"))
        page.choose(page.sources[1])
        XCTAssertFalse(page.isQueued)
    }

    func testToLibraryIsDisabledUntilAnExactSourceHasBeenAnswered() async {
        film([good])
        server.on("GET /api/libraries", [["id": "one", "name": "One", "type": "movie", "writable": true]])
        server.on("GET /api/source-profiles", ["profiles": []])
        server.on("POST /api/downloads", ["status": "queued"])
        server.hold("POST /api/downloads")
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        await until("sources") { !page.asking && page.canSave }
        await page.open(.saving)
        await page.choices?.load()
        page.choices?.rows.first { $0.id == "source" }?.act()
        await until("sent") { self.server.lines.contains("POST /api/downloads") }
        XCTAssertTrue(page.queueBusy)
        XCTAssertNil(page.choices, "the source panel closes while its request runs")
        await page.open(.saving)
        XCTAssertNil(page.choices, "the disabled action cannot open a second save")
        server.release("POST /api/downloads")
        await until("answered") { page.isQueued && !page.queueBusy }
    }
}
