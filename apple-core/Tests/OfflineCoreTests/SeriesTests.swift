import XCTest
@testable import OfflineCore

final class SeriesTests: XCTestCase {
    static let meta: JSON = ["name": "Show", "videos": .array([(0, 1, "2020-01-01"), (1, 1, "2020-01-01"), (1, 2, "2020-01-08"), (2, 1, "2021-01-01"), (2, 2, "2099-01-01")].map {
        ["id": .string("tt1:\($0.0):\($0.1)"), "season": .number(Double($0.0)), "episode": .number(Double($0.1)), "name": .string("E\($0.0)\($0.1)"), "released": .string($0.2 + "T00:00:00Z")]
    })]
    private let series = Series(meta), today = "2026-12-26"

    func testSpecialsComeLastAndLeadNowhere() {
        XCTAssertEqual(series.seasons, [1, 2, 0])
        XCTAssertEqual(series.after(Episode(1, 2), today: today), Episode(2, 1))
        XCTAssertNil(series.after(Episode(2, 1), today: today), "not out yet")
        XCTAssertNil(series.after(Episode(0, 1), today: today))
    }

    func testWhatPlayStarts() {
        func next(_ watched: JSON = .null, _ positions: [JSON] = [], _ wanted: Episode? = nil) -> Episode? {
            series.nextUp(Watched(watched), positions: positions, id: "tt1", wanted: wanted, today: today)
        }
        XCTAssertEqual(next(), Episode(1, 1))
        XCTAssertEqual(next(.null, [], Episode(2, 1)), Episode(2, 1))
        XCTAssertEqual(next(.null, [["key": "series:tt1:1:2", "position": 100, "duration": 1000]]), Episode(1, 2))
        XCTAssertEqual(next(["pointer": ["season": 1, "episode": 2]], [["key": "series:tt1:1:2", "position": 990, "duration": 1000]]), Episode(2, 1))
        XCTAssertEqual(next(["enabled": true, "episodes": [["season": 1, "episode": 1, "watched": true]]]), Episode(1, 2))
        let running: [JSON] = [["key": "series:tt1:1:2", "position": 100, "duration": 1000, "updatedAt": "2026-02-02"]]
        func card(_ time: String?) -> Episode? { series.nextUp(Watched(.null), positions: running, id: "tt1", wanted: Episode(1, 1), asked: time, today: today) }
        XCTAssertEqual(card("2026-02-01"), Episode(1, 2), "another episode was watched since the card was drawn")
        XCTAssertEqual(card("2026-02-02"), Episode(1, 2), "a tie still favours the stored episode")
        XCTAssertEqual(card(nil), Episode(1, 2), "a card without a time cannot replace an in-progress episode")
        XCTAssertEqual(card("not-a-time"), Episode(1, 2))
        XCTAssertEqual(card("2026-02-03"), Episode(1, 1))
    }

    func testMarksUpToAPlace() {
        let watched = Watched(["enabled": true, "floor": ["season": 1, "episode": 2], "episodes": [["season": 1, "episode": 1, "watched": false]]])
        XCTAssertFalse(watched[Episode(1, 1)])
        XCTAssertTrue(watched[Episode(1, 2)])
        XCTAssertFalse(watched[Episode(2, 1)])
        XCTAssertFalse(watched[Episode(0, 1)])
        XCTAssertFalse(Watched(["enabled": false, "watched": true]).all)
    }

    func testMarksAreEnabledOnlyWhenTheServerSaysSo() {
        XCTAssertFalse(Watched().enabled)
        XCTAssertFalse(Watched(["watched": false]).enabled)
        XCTAssertTrue(Watched(["enabled": true]).enabled)
    }

    func testReadsKeys() {
        XCTAssertEqual(Series.episode(of: "series:a:b:3:4", series: "a:b"), Episode(3, 4))
        XCTAssertNil(Series.episode(of: "series:tt10:1:1", series: "tt1"))
        XCTAssertEqual(Series.tail("kitsu:7:1:12"), Episode(1, 12))
    }

    func testSegmentsAndTheNextEpisode() {
        let all = Segments(["intro": ["start": 10, "end": 60], "outro": ["start": 2900, "end": 2999]], duration: 3000)
        XCTAssertEqual(all.at(20)?.kind, .intro)
        XCTAssertNil(all.at(59.5))
        XCTAssertEqual(all.upNext("sec30", duration: 3000), 2900)
        XCTAssertNil(all.upNext("end", duration: 3000))
        XCTAssertNil(Segments(["outro": ["start": 2000, "end": 2100]], duration: 3000).ranges[.outro], "timed for another cut")
        var trigger = UpNextTrigger()
        XCTAssertFalse(trigger.crossed(2800, point: 2900, playing: true))
        XCTAssertTrue(trigger.crossed(2901, point: 2900, playing: true))
        XCTAssertFalse(trigger.crossed(2902, point: 2900, playing: true))
        XCTAssertEqual(Segments.question("series:tt1234567:1:2"), "/api/intro-segments?imdb=tt1234567&season=1&episode=2")
        XCTAssertNil(Segments.question("file:Films/A.mkv"))
    }
}
