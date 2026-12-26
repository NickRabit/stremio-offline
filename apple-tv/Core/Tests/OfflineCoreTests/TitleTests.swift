import XCTest
@testable import OfflineCore

@MainActor final class TitleTests: XCTestCase {
    private let server = FakeServer()
    private var orders: [PlayOrder] = []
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

    func testPlayOpensThePanelWhenEverySourceBreaksTheRule() async {
        film([bad])
        let page = await page(.title(TitleRef("movie", "tt1"), nil, Origin()))
        page.start()
        await until("panel") { page.panelOpen }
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
        XCTAssertFalse(page.canStar)
        await until("source") { page.current != nil }
        page.start()
        XCTAssertEqual(orders.first?.key, "file:Films/A.mkv")
        XCTAssertNil(orders.first?.videoId)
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
        page.goOn(from: orders[0].source)
        await until("goes on") { self.orders.count == 2 }
        XCTAssertEqual(orders[1].key, "series:tt1:2:1")
        XCTAssertEqual(page.season, 2)
        XCTAssertNil(page.next)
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

    func testTellsWhenATitleCannotBeRead() async {
        let page = await page(.title(TitleRef("movie", "tt9"), nil, Origin()))
        XCTAssertEqual(page.phase, .failed(english("tv_load_error")))
    }
}
