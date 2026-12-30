import Observation
import XCTest
@testable import OfflineCore

/// The detail asks for its sources many times on every move of the focus.
@MainActor final class ManySourcesTests: XCTestCase {
    private let server = FakeServer()

    private func page(_ count: Int) async -> TitleModel {
        let found = (0..<count).map { n -> JSON in
            ["sourceId": .string("s\(n)"), "kind": "remote", "playable": true, "addonName": .string("Addon \(n % 5)"), "_addonOrder": .number(Double(n)),
             "name": "Addon 1080p", "title": .string("Some.Long.Film.2012.1080p.BluRay.x265.DTS-HD | \(n % 2 == 0 ? "CZ" : "EN") | 💾 \(10 + n).5 GB"),
             "rules": ["r1": ["status": "meets", "rank": [1, .number(Double(n))], "reasons": []]]]
        }
        server.on("GET /api/meta/movie/tt1", ["name": "Film", "releaseInfo": "2001"])
        server.on("GET /api/watched/title/movie/tt1", ["watched": false])
        server.on("GET /api/progress/movie:tt1", ["position": 0, "duration": 0])
        server.on("GET /api/watchlist", [])
        server.on("GET /api/source-profiles", ["profiles": [["id": "r1", "name": "Mine"]]])
        server.on("GET /api/local-streams/movie/tt1", [])
        server.on("GET /api/remote-libraries", ["libraries": []])
        server.on("GET /api/stream-sources/movie/tt1", [["key": "one"]])
        server.on("GET /api/streams/movie/tt1?addon=one", .array(found))
        let page = TitleModel(client(server), .title(TitleRef("movie", "tt1"), nil, Origin()), account: Account([:]), preferences: Preferences(["streamSort": "rule:r1"]), english)
        await page.load()
        await until("sources") { !page.asking && page.sources.count == count }
        return page
    }

    func testReadingTheSourcesAgainDoesNotArrangeThemAgain() async {
        let page = await page(70), clock = ContinuousClock()
        let once = (0..<5).map { _ in clock.measure { _ = Sources.arrange(page.raws, .rule("r1"), titleLanguage: nil, torrents: false) } }.min()!
        let often = clock.measure { for _ in 0..<200 { _ = page.current; _ = page.everySource; _ = page.sources } }
        XCTAssertLessThan(often, once * 60, "600 readings cost as much as arranging the sources over and over")
    }

    func testAnotherOrderAndAnotherFilterStillTakeEffect() async {
        let page = await page(6)
        XCTAssertEqual(page.sources.map(\.id), ["s0", "s1", "s2", "s3", "s4", "s5"])
        page.filter(.sort, "size-desc")
        XCTAssertEqual(page.sources.map(\.id), ["s5", "s4", "s3", "s2", "s1", "s0"])
        page.filter(.language, "cs")
        XCTAssertEqual(page.sources.map(\.id), ["s4", "s2", "s0"])
        XCTAssertEqual(page.everySource.count, 6)
        page.filter(.sort, "")
        XCTAssertEqual(page.sources.map(\.id), ["s0", "s2", "s4"])
    }

    func testNewSourcesReachWhoeverReadTheOldOnes() async {
        let page = await page(3)
        _ = page.everySource
        let told = expectation(description: "the reader hears of the change")
        withObservationTracking { _ = page.everySource } onChange: { told.fulfill() }
        server.on("GET /api/streams/movie/tt1?addon=one", [["sourceId": "new", "kind": "remote", "playable": true, "addonName": "Addon", "name": "New"]])
        page.retrySources()
        await fulfillment(of: [told], timeout: 3)
        await until("the new source") { page.sources.map(\.id) == ["new"] }
    }
}
