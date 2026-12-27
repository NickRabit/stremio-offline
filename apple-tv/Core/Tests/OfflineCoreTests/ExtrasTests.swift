import Dispatch
import XCTest
@testable import OfflineCore

@MainActor final class ExtrasTests: XCTestCase {
    private let server = FakeServer()

    func testAnEpisodeIsAnnouncedUntilItsHour() {
        func said(_ released: String, _ now: String) -> Bool {
            !Extras(["nextEpisode": ["season": 2, "episode": 3, "released": .string(released)]]).announced(english, now: ISO8601DateFormatter().date(from: now)!).isEmpty
        }
        XCTAssertTrue(said("2026-12-27T20:00:00.000Z", "2026-12-27T08:00:00Z"), "later the same day")
        XCTAssertTrue(said("2026-12-27T20:00:00Z", "2026-12-27T19:59:00Z"))
        XCTAssertFalse(said("2026-12-27T20:00:00.000Z", "2026-12-27T20:00:01Z"))
        XCTAssertTrue(said("2026-12-29", "2026-12-27T08:00:00Z"))
        XCTAssertFalse(said("2026-12-27", "2026-12-28T12:00:00Z"))
        XCTAssertFalse(said("soon", "2026-12-28T12:00:00Z"))
    }

    private func title(_ id: Int, _ name: String = "Film") -> JSON {
        ["type": "movie", "id": .string("tt\(id)"), "name": .string("\(name) \(id)"), "year": "2024"]
    }

    private func more(_ name: String) -> JSON {
        ["addon": "example", "type": .string("movie"), "catalog": "pinned", "extra": [name: .string("value")]]
    }

    private func row(_ model: ExtraRowsModel) -> Extras.Row {
        guard let found = model.rows.first(where: { $0.id == "studio-0" }) else {
            XCTFail("missing studio row")
            return model.rows[0]
        }
        return found
    }

    func testVideosUseTheSameYouTubeCheckForAvailabilityAndOpening() {
        let extras = Extras(["videos": [
            ["key": "abcdefghijk", "name": "Official trailer", "kind": "trailer", "thumbnail": "/thumb.jpg"],
            ["key": "", "name": "Broken", "kind": "clip"],
        ]])
        var checked: [URL] = []

        XCTAssertTrue(extras.hasOpenableVideo { url in
            checked.append(url)
            return url.absoluteString == "youtube://www.youtube.com/watch?v=abcdefghijk"
        })
        XCTAssertEqual(checked.map(\.absoluteString), ["youtube://www.youtube.com/watch?v=abcdefghijk"])
        XCTAssertEqual(extras.videos.first?.link?.absoluteString, checked.first?.absoluteString)
        XCTAssertNil(extras.videos.last?.link)
        XCTAssertFalse(extras.hasOpenableVideo { _ in false })
    }

    func testAnAddonRowWithMoreLoadsWhenFocusedAndKeepsATenCardPreview() async {
        let loaded = (0..<15).map { title($0, "Loaded").with("posterShape", "landscape") }
        let answer = JSON.array([title(0).with("posterShape", "landscape")] + loaded)
        server.on("GET /api/catalog?addon=example&type=movie&id=pinned&extra.studio=value") { _ in Reply(body: answer.data) }
        let model = ExtraRowsModel(client(server), english)
        model.show(Extras(["rows": [
            ["kind": "studio", "name": "Studio", "items": [], "more": more("studio")],
        ]]), source: TitleRef("movie", "tt0"))

        let before = row(model)
        XCTAssertEqual(before.phase, .waiting)
        XCTAssertTrue(before.more != nil)

        await model.load(before.id)
        let after = row(model)
        XCTAssertEqual(after.phase, .ready)
        XCTAssertEqual(after.cards.map(\.name), (1..<11).map { "Loaded \($0)" })
        XCTAssertTrue(after.wide)
        XCTAssertTrue(after.more != nil)
        XCTAssertEqual(server.lines, ["GET /api/catalog?addon=example&type=movie&id=pinned&extra.studio=value"])
    }

    func testShowAllOpensTheWholeRowAndFiltersTheTitleAndRepeats() async {
        let first = [title(0), title(1), title(1), title(2), title(3)]
        server.on("GET /api/catalog?addon=example&type=movie&id=pinned&extra.studio=value", .array(first))
        server.on("GET /api/catalog?addon=example&type=movie&id=pinned&skip=5&extra.studio=value", [])
        let model = ExtraRowsModel(client(server), english)
        model.show(Extras(["rows": [
            ["kind": "studio", "name": "Studio", "items": [title(1), title(2)], "more": more("studio")],
        ]]), source: TitleRef("movie", "tt0"))

        let source = row(model)
        XCTAssertEqual(source.cards.map(\.name), ["Film 1", "Film 2"])
        let whole = model.open(source)
        XCTAssertNotNil(whole)
        await whole?.load().value

        XCTAssertEqual(whole?.title, english("detail_row_studio", "Studio"))
        XCTAssertEqual(whole?.grid.columns, 6)
        XCTAssertEqual(whole?.grid.cards.map(\.name), ["Film 1", "Film 2", "Film 3"])
        XCTAssertEqual(server.lines, [
            "GET /api/catalog?addon=example&type=movie&id=pinned&extra.studio=value",
            "GET /api/catalog?addon=example&type=movie&id=pinned&skip=5&extra.studio=value",
        ])
    }

    func testARelatedRowKeepsItsPreviewAndShowsAllOnlyWhenItCanOpenMore() {
        let related = (0..<15).map { title($0, "Related") }
        let extras = Extras(["related": .array(related), "relatedMore": more("related"), "relatedShape": "landscape"])
        let model = ExtraRowsModel(client(server), english)
        model.show(extras, source: TitleRef("movie", "tt99"))

        let source = model.rows.first
        XCTAssertEqual(source?.id, "related")
        XCTAssertEqual(source?.cards.count, 10)
        XCTAssertEqual(source?.wide, true)
        XCTAssertNotNil(source.flatMap(model.open))
        XCTAssertEqual(source.flatMap(model.open)?.grid.columns, 4)

        let plain = ExtraRowsModel(client(server), english)
        plain.show(Extras(["related": .array(related)]), source: TitleRef("movie", "tt99"))
        XCTAssertEqual(plain.rows.first?.cards.count, 15)
        XCTAssertNil(plain.rows.first.flatMap(plain.open))
    }

    func testFailingToLoadAnEmptyRowRemovesIt() async {
        server.on("GET /api/catalog?addon=example&type=movie&id=pinned&extra.studio=value", [:], status: 502)
        let model = ExtraRowsModel(client(server), english)
        model.show(Extras(["rows": [
            ["kind": "studio", "name": "Studio", "items": [], "more": ["addon": "example", "type": "movie", "catalog": "pinned", "extra": ["studio": "value"]]],
        ]]), source: TitleRef("movie", "tt0"))

        await model.load("studio-0")
        XCTAssertEqual(model.rows.first?.phase, .failed)
        XCTAssertTrue(model.visibleRows.isEmpty)
    }

    func testFilmSeriesNeedsTwoPartsAndKeepsEveryPartWithItsState() {
        let raw: JSON = ["series": [
            "name": "Trilogy",
            "parts": [
                ["tmdbId": 1, "id": "tt1", "name": "First", "year": "2001", "released": true, "current": true,
                 "available": ["local", "jellyfin"], "watched": true],
                ["tmdbId": 2, "id": "tt2", "name": "Second", "released": true, "download": "queued"],
                ["tmdbId": 3, "name": "Third", "released": false],
            ],
        ]]
        let series = Extras().filmSeries(raw, english)

        XCTAssertEqual(series?.name, "Trilogy")
        XCTAssertEqual(series?.parts.map(\.name), ["First", "Second", "Third"])
        XCTAssertEqual(series?.parts[0].states, [english("film_series_local"), english("film_series_jellyfin")])
        XCTAssertTrue(series?.parts[0].watched == true)
        XCTAssertEqual(series?.parts[1].states, [english("film_series_queued")])
        XCTAssertEqual(series?.parts[2].states, [english("film_series_unreleased")])
        XCTAssertTrue(series?.parts[2].noID == true)
        XCTAssertFalse(series?.parts[2].opens == true)
        XCTAssertTrue(series?.parts[1].opens == true)

        XCTAssertNil(Extras().filmSeries(["series": ["name": "One", "parts": [["tmdbId": 1, "name": "First"]]]], english))
    }

    func testFilmSeriesAvailabilityKeepsTheTvOrderAndDownloadStateWins() {
        var part: JSON = ["tmdbId": 1, "id": "tt1", "name": "Film", "released": true, "available": ["plex", "emby", "jellyfin", "local", "kodi"]]
        func states(_ part: JSON) -> [String]? {
            let other: JSON = ["tmdbId": 2, "id": "tt2", "name": "Other", "released": true]
            return Extras().filmSeries(["series": ["name": "Series", "parts": [part, other]]], english)?.parts.first?.states
        }
        XCTAssertEqual(states(part), [
            english("film_series_local"), english("film_series_jellyfin"), english("film_series_emby"),
            english("film_series_plex"), english("film_series_remote"),
        ])

        part = part.with("download", .string("downloading"))
        XCTAssertEqual(states(part), [english("film_series_downloading")])
        part = part.with("download", .string("queued"))
        XCTAssertEqual(states(part), [english("film_series_queued")])
        part = part.with("download", .null).with("available", []).with("availabilityUnknown", true)
        XCTAssertEqual(states(part), [english("film_series_unknown")])
        let unknown: JSON = ["tmdbId": 1, "name": "Film", "released": true, "availabilityUnknown": true]
        XCTAssertFalse(Extras().filmSeries(["series": ["name": "Series", "parts": [unknown, ["tmdbId": 2, "name": "Other"]]]], english)?.parts.first?.noID == true)
        part = part.with("availabilityUnknown", .null).with("id", .null)
        XCTAssertEqual(states(part), [english("film_series_missing")])
        XCTAssertTrue(Extras().filmSeries(["series": ["name": "Series", "parts": [part, ["tmdbId": 2, "name": "Other"]]]], english)?.parts.first?.noID == true)
    }

    func testTitleExtrasStayLoadingUntilTheyArrive() async {
        server.on("GET /api/meta/movie/tt1", ["name": "Film"])
        server.on("GET /api/watched/title/movie/tt1", ["watched": false])
        server.on("GET /api/progress/movie:tt1", .null)
        server.on("GET /api/watchlist", [])
        server.on("GET /api/source-profiles", ["profiles": []])
        server.on("GET /api/local-streams/movie/tt1", [])
        server.on("GET /api/remote-libraries", ["libraries": []])
        server.on("GET /api/stream-sources/movie/tt1", [])
        server.on("GET /api/meta/movie/tt1/film-series", ["series": [
            "name": "Films", "parts": [["tmdbId": 1, "id": "tt1", "name": "First"], ["tmdbId": 2, "id": "tt2", "name": "Second"]],
        ]])
        let release = DispatchSemaphore(value: 0)
        server.on("GET /api/meta/movie/tt1/extras") { _ in
            release.wait()
            return Reply(body: Data(#"{"related":[{"type":"movie","id":"tt2","name":"Second"}]}"#.utf8))
        }
        let page = TitleModel(client(server), .title(TitleRef("movie", "tt1"), nil, Origin()), account: Account([:]), preferences: Preferences([:]), english)

        await page.load()
        XCTAssertFalse(page.extrasLoaded)
        release.signal()
        await until("extras") { page.extrasLoaded && page.extraRows.filmSeries != nil }
        XCTAssertTrue(page.extrasLoaded)
        XCTAssertEqual(page.extraRows.rows.first?.cards.map(\.name), ["Second"])
        XCTAssertEqual(page.extraRows.filmSeries?.parts.map(\.name), ["First", "Second"])
    }
}
