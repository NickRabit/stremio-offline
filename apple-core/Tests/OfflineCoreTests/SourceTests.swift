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

    func testARuleNeverChoosesAnUnjudgedSourceWhenAnySourceHasAVerdict() {
        let blind = Source(stream("blind"))!
        XCTAssertEqual(Sources.pick([blind, Source(small)!], "r1")?.id, "small")
        XCTAssertEqual(Sources.pick([blind, Source(stream("unknown", rule: "unverified"))!], "r1")?.id, "unknown")
        XCTAssertNil(Sources.pick([blind, Source(big)!], "r1"))
        XCTAssertEqual(Sources.pick([blind], "r1")?.id, "blind")
    }

    func testAPositionOfAServerBelongsToItsVersion() {
        let position: JSON = ["position": 600, "duration": 6000, "mediaSourceId": "V"]
        XCTAssertEqual(Sources.position(position, for: Source(server)!), position)
        XCTAssertEqual(Sources.position(position, for: Source(small)!), .null)
    }

    func testTheNextEpisodeStaysWithTheAddonInTheSameLanguageAndSize() {
        func one(_ id: String, _ size: Double, _ language: String) -> JSON {
            stream(id, rule: "breaks", ["addonKey": "one", "addonName": "One", "audioLanguages": [.string(language)], "behaviorHints": ["videoSize": .number(size)]])
        }
        let before = Source(one("before", 4e9, "cs"))!
        let sources = Sources.arrange([small.with("addonKey", "other"), one("a", 9e9, "cs"), one("b", 5e9, "cs"), one("c", 4e9, "en")], .addon)
        func next(_ language: String) -> String? { Sources.choose(sources, "r1", position: .null, origin: Origin(), before: before, language: language)?.id }
        XCTAssertEqual(next("cs"), "b")
        XCTAssertEqual(next("en"), "c")
        XCTAssertEqual(next("de"), "c", "no language fits, so the size decides")
    }

    func testASourceIsFoundAgainOrAnotherLikeIt() {
        func one(_ id: String, _ height: Double, _ size: Double, _ language: String = "cs", _ key: String = "one") -> Source {
            Source(stream(id, ["addonKey": .string(key), "audioLanguages": [.string(language)], "videoFacts": ["heightPixels": .number(height)], "behaviorHints": ["videoSize": .number(size)]]))!
        }
        let gone = one("gone", 1080, 4e9)
        XCTAssertTrue(gone.isSame(as: Source(stream("new", ["stableKey": "s-gone"]))!))
        XCTAssertFalse(gone.isMissed(in: [one("x", 1080, 4e9, "cs", "two")]))
        XCTAssertTrue(gone.isMissed(in: [one("x", 720, 4e9)]))
        XCTAssertEqual(gone.similar(in: [one("other", 1080, 4e9, "cs", "two"), one("low", 720, 4e9), one("far", 1080, 40e9), one("near", 1080, 5e9), one("english", 1080, 4e9, "en")], heard: "cze")?.id, "near")
        XCTAssertNil(gone.similar(in: [one("english", 1080, 4e9, "en")], heard: nil))
        XCTAssertNil(Source(stream("blind"))!.similar(in: [one("near", 1080, 5e9)], heard: "cs"), "nothing is known about it")
    }

    func testAwayTheRuleOfHomeStandsIn() {
        let sources = Sources.arrange([stream("a", rule: "breaks")], .rule("r1"))
        XCTAssertNil(Sources.choose(sources, "r1", position: .null, origin: Origin()))
        XCTAssertEqual(Sources.choose(sources, "r1", position: .null, origin: Origin(), home: { sources.first })?.id, "a")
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
        let narrow = filter.menus(sources, order: .rule("r1"), profiles: [], english)
        XCTAssertTrue(narrow[1].options.contains { $0.id == "addon:One" }, "the chosen one stays, although nothing passes")
        XCTAssertTrue(narrow[1].options.contains { $0.id == "addon:Two" })
        XCTAssertFalse(narrow[1].options.contains { $0.id == "local" }, "nothing of ours is known to speak English")
    }

    func testWordsUnderTheButtons() {
        XCTAssertEqual(Source(server)?.badge(english), english("media_server_source_badge"))
        XCTAssertEqual(Source(small)?.badge(english), "HTTP")
        XCTAssertEqual(Source(small)?.caption(english), "One · small · 700 MB")
        XCTAssertEqual(Source(big.with("rules", ["r1": ["status": "breaks", "reasons": ["size", "unheard"]]]))?.breaks("r1", english),
                       english("sources_rule_breaks", english("sources_rule_reason_size")))
    }

    private func rows(_ source: Source, _ tracks: FileTracks? = nil, checking: Bool = false, preferred: String? = nil) -> [String] {
        source.tech(english, tracks: tracks, checking: checking, preferred: preferred).map { row in "\(row.id): \(row.value)\(row.tags.map { " [\($0.text)]" }.joined())\(row.note.isEmpty ? "" : " (\(row.note))")" }
    }

    func testTheFactsOfAFileInALibrary() {
        let file = Source(stream("a", kind: "library", ["libraryName": "Films", "behaviorHints": ["filename": "Sintel (2010).mkv", "videoSize": 1.2e9], "audioLanguages": ["en"], "subtitleLanguages": ["de", "cs"],
                                                         "videoFacts": ["heightPixels": 800, "codec": "h264", "range": "hdr"], "audioFacts": ["codec": "ac3", "channels": 6]]))!
        XCTAssertEqual(rows(file), ["play: Films · 1.2 GB", "video: 720p [HDR10] [H.264]", "audio: English [DD 5.1]", "subtitles: German, Czech", "file: Sintel (2010).mkv"])
        XCTAssertFalse(file.canBeInspected)
    }

    func testAnAddonsWordsGiveWayToWhatIsInTheFile() {
        let one = Source(stream("a", ["addonName": "Shop", "name": "Film", "behaviorHints": ["filename": "Film.2160p.CZ.EN.DTS-HD.MA.5.1.mkv"]]))!
        XCTAssertEqual(rows(one, checking: true), ["play: Shop", "video: 2160p", "audio: Czech, English [DTS-HD MA 5.1] (\(english("sources_probing")))", "file: Film.2160p.CZ.EN.DTS-HD.MA.5.1.mkv"])
        let read = FileTracks(["video": ["width": 1920, "height": 800], "audioTracks": [["language": "en", "codec": "dts", "channels": 6]], "subtitleTracks": []])
        XCTAssertEqual(read.height, 1080)
        XCTAssertEqual(rows(one, read, preferred: "cs")[2...3], ["audio: English [DTS-HD MA 5.1] [✓ \(english("detail_tech_from_file"))] [\(english("detail_tech_missing_language", "Czech"))]", "subtitles: \(english("detail_tech_none_in_file"))"])
        let silent = FileTracks(["audioTracks": [["codec": "aac", "channels": 3]], "subtitleTracks": [["codec": "srt"]]])
        let bare = Source(stream("b", ["name": "Film", "addonName": "Shop"]))!
        XCTAssertEqual(rows(bare, silent), ["play: Shop", "audio:  [AAC 3 ch] (\(english("detail_tech_language_unknown")))"])
    }

    @MainActor func testOnlyAnAddonsReadySourceIsLookedInto() async {
        let server = FakeServer(), check = SourceCheck(pause: {})
        server.on("POST /api/inspect", ["audioTracks": [["language": "cs"]], "subtitleTracks": []])
        await check.look(Source(stream("a", ["name": "[RD download] Film"])), client(server))
        XCTAssertNil(check.tracks)
        XCTAssertTrue(server.lines.isEmpty)
        await check.look(Source(stream("b")), client(server))
        XCTAssertEqual(check.tracks?.audio, ["cs"])
        XCTAssertEqual(server.bodies("POST /api/inspect"), [["sourceId": "b"]])
        server.on("POST /api/inspect", .null, status: 502)
        await check.look(Source(stream("c")), client(server))
        XCTAssertNil(check.tracks)
        XCTAssertFalse(check.checking)
    }
}
