import XCTest
@testable import OfflineCore

final class SourceTests: XCTestCase {
    private let own = stream("own", kind: "library", rule: "unverified", rank: 5, ["localPath": "Films/A.mkv", "libraryName": "NAS"])
    private let server = stream("server", rule: "meets", rank: 2, ["remoteItem": ["libraryId": "L", "itemId": "I", "mediaSourceId": "V"], "provider": "jellyfin", "libraryName": "Films"])
    private let small = stream("small", rule: "meets", rank: 1, ["addonName": "One", "addonKey": "one", "title": "700 MB 🇨🇿"])
    private let big = stream("big", rule: "breaks", rank: 9, ["addonName": "Two", "addonKey": "two", "title": "20 GB CZ, EN"])
    private var all: [JSON] { [big, small, server, own] }
    private func ids(_ sources: [Source]) -> [String] { sources.map(\.id) }

    func testOrders() {
        XCTAssertEqual(ids(Sources.arrange(all, .rule("r1"))), ["small", "server", "own", "big"])
        XCTAssertEqual(ids(Sources.arrange(all, .largest)), ["big", "small", "own", "server"])
        XCTAssertEqual(ids(Sources.arrange(all, .addon)), ["own", "server", "big", "small"])
        XCTAssertEqual(ids(Sources.arrange([stream("no", ["playable": false])] , .largest)), [])
    }

    func testTheOrderInForce() {
        func order(_ account: String?, _ device: String?, away: String? = nil, isAway: Bool = false) -> Order {
            .effective(account: account, accountAway: away, device: device, deviceAway: nil, profiles: ["r1"], away: isAway)
        }
        XCTAssertEqual(order("size-asc", nil), .smallest)
        XCTAssertEqual(order("size-asc", "addon"), .addon)
        XCTAssertEqual(order("rule:gone", nil), .rule("r1"))
        XCTAssertEqual(order("size-asc", nil, away: "size-desc", isAway: true), .largest)
    }

    func testPlayTakesTheVersionWatchedBefore() {
        let sources = Sources.arrange(all, .rule("r1"))
        let watched: JSON = ["position": 600, "duration": 6000, "stableKey": "s-own"]
        XCTAssertEqual(Sources.choose(sources, "r1", position: watched, origin: Origin())?.id, "own")
        // One watched to its end says nothing about what to play now.
        XCTAssertEqual(Sources.choose(sources, "r1", position: watched.with("position", 5900).with("stableKey", .null), origin: Origin())?.id, "small")
        XCTAssertEqual(Sources.choose(sources, "r1", position: .null, origin: Origin(server: ServerItem("L", "I")))?.id, "server")
        XCTAssertEqual(Sources.choose(sources, "r1", position: .null, origin: Origin(path: "Films/A.mkv"))?.id, "own")
    }

    func testAsksWhenEverySourceBreaksTheRule() {
        let sources = Sources.arrange([big], .rule("r1")), chosen = Sources.choose(sources, "r1", position: .null, origin: Origin())
        XCTAssertNil(chosen)
        XCTAssertTrue(Sources.needsChoice(sources, chosen))
        XCTAssertFalse(Sources.needsChoice([], nil))
    }

    func testAPositionOfAServerBelongsToItsVersion() {
        let position: JSON = ["position": 600, "duration": 6000, "mediaSourceId": "V"]
        XCTAssertEqual(Sources.position(position, for: Source(server)!), position)
        XCTAssertEqual(Sources.position(position, for: Source(small)!), .null)
    }

    func testTheNextEpisodeStaysWithTheSameAddonAndGroup() {
        func one(_ id: String, _ group: String, _ rule: String = "meets") -> JSON {
            stream(id, rule: rule, ["addonKey": "one", "addonName": "One", "behaviorHints": ["bingeGroup": .string(group)]])
        }
        let before = Source(one("before", "g2"))!
        let sources = Sources.arrange([small.with("addonKey", "other"), one("a", "g1"), one("b", "g2")], .addon)
        XCTAssertEqual(Sources.choose(sources, "r1", position: .null, origin: Origin(), before: before)?.id, "b")
    }

    func testReadsSizeAndLanguages() {
        XCTAssertEqual(Source(small)?.size, 700_000_000)
        XCTAssertEqual(Source(small)?.languages, ["cs"])
        XCTAssertEqual(Source(big)?.languages, ["cs", "en"])
        XCTAssertEqual(Source(stream("x", ["title": "Film EN / titulky: CZ"]))?.languages, ["en"])
        XCTAssertNil(Source(stream("x", ["title": "25 GB/s"]))?.size)
    }

    func testFiltersAndTheirWords() {
        let sources = Sources.arrange(all, .rule("r1"))
        var filter = SourceFilter()
        filter.take(.addon, "local")
        XCTAssertEqual(ids(filter.apply(sources)), ["own"])
        filter.take(.addon, "remote:L")
        XCTAssertEqual(ids(filter.apply(sources)), ["server"])
        filter.take(.addon, "addon:One")
        filter.take(.language, "en")
        XCTAssertEqual(ids(filter.apply(sources)), [])
        let menus = SourceFilter().menus(sources, order: .rule("r1"), profiles: [["id": "r1", "name": "Mine"]], english)
        XCTAssertEqual(menus.map(\.id), [.sort, .addon, .language])
        XCTAssertEqual(menus[0].value, "Mine")
        XCTAssertEqual(menus[1].options.map(\.id), ["", "local", "remote:L", "addon:One", "addon:Two"])
        XCTAssertEqual(menus[2].options.map(\.label).dropFirst(), ["CZ", "EN"])
    }

    func testWordsUnderTheButtons() {
        XCTAssertEqual(Source(server)?.badge(english), english("media_server_source_badge"))
        XCTAssertEqual(Source(small)?.badge(english), "HTTP")
        XCTAssertEqual(Source(small)?.caption(english), "One · small · 700 MB")
        XCTAssertEqual(Source(big.with("rules", ["r1": ["status": "breaks", "reasons": ["size", "unheard"]]]))?.breaks("r1", english),
                       english("sources_rule_breaks", english("sources_rule_reason_size")))
    }
}
