import XCTest
@testable import OfflineCore

@MainActor final class EverywhereTests: XCTestCase {
    private let server = FakeServer()
    private func cluster(_ key: String, _ members: [String]? = nil) -> JSON {
        ["key": .string(key), "memberKeys": .array((members ?? [key + "1"]).map(JSON.string)), "title": .string(key.uppercased()), "kind": "movie"]
    }
    private func snapshot(_ revision: Int, _ clusters: [JSON], state: String = "complete", aliases: JSON = [], sources: JSON = [], unidentified: JSON = []) -> JSON {
        ["revision": .number(Double(revision)), "state": .string(state), "clusters": .array(clusters), "aliases": aliases, "sources": sources, "unidentified": unidentified]
    }
    private func starts(_ first: JSON) {
        server.on("POST /api/search/everywhere", ["id": "s", "snapshot": first])
        server.on("POST /api/search/everywhere/s/poll", ["changed": false])
        server.on("GET /api/search/state", ["recent": [["query": "old"]], "saveHistory": true])
        server.on("POST /api/search/history", [:])
    }
    private func page(_ account: JSON = [:], preset: SearchPreset? = nil) -> SearchModel {
        SearchModel(client(server), Account(account), english, preset: preset, pause: { _ in try await Task.sleep(for: .milliseconds(5)) })
    }
    private var asked: [JSON] { server.bodies("POST /api/search/everywhere") }

    func testASearchAsksEverySourceAndIsRemembered() async {
        starts(snapshot(1, [cluster("a"), cluster("b")]))
        let page = page()
        page.submit("  dune ")
        XCTAssertEqual(page.message, "Searching…")
        await until("hits") { page.hits.count == 2 }
        XCTAssertEqual(asked[0]["query"], "dune")
        XCTAssertEqual(asked[0]["sources"], ["catalog", "local", "remote"])
        XCTAssertEqual(asked[0]["generation"], 1)
        XCTAssertGreaterThanOrEqual(asked[0]["slotId"].words.count, 16)
        await until("history") { page.recent == ["old"] }
        XCTAssertEqual(server.bodies("POST /api/search/history"), [["query": "dune"]])
        XCTAssertNil(page.status, "every source has answered")
        page.leave()
        await until("end") { self.server.lines.contains("DELETE /api/search/everywhere/s") }
    }

    func testFiltersNarrowTheRequestAndTakeWhatWasTyped() async {
        starts(snapshot(1, []))
        server.on("GET /api/searchable", [["addonKey": "x", "addonName": "One", "type": "movie", "id": "top", "name": "Top"], ["addonKey": "y", "addonName": "Two", "type": "tv", "id": "z", "globalSearch": false]])
        let page = page()
        await page.readSearchable()
        XCTAssertEqual(page.scopeLabel, "all addons")
        XCTAssertEqual(page.scopeRows.count, 7)
        XCTAssertEqual(page.scopeRows[4], .header("Two ·", onlyWhenPicked: true))
        page.choose(SearchScope(addon: "x", kind: "movie", catalogue: "top"), typed: "dune")
        XCTAssertEqual(page.scopeLabel, "One · Top (movie)")
        page.choose(.series)
        await until("asked") { self.asked.last?["kind"] == "series" }
        XCTAssertEqual(asked.last?["scope"], ["addonKey": "x", "catalogType": "movie", "catalogId": "top"])
        page.choose(.libraries)
        await until("libraries") { self.asked.last?["sources"] == ["local", "remote"] }
        XCTAssertEqual(asked.last?["scope"], .null)
        XCTAssertFalse(page.picksScope)
        page.leave()
    }

    func testAPlaceInALibraryNarrowsUntilItIsLeft() async {
        starts(snapshot(1, []))
        let page = page(preset: SearchPreset(library: ["libraryId": "l", "path": "A"], source: "local", title: "Films › A"))
        XCTAssertEqual(page.hint, english("tv_global_search_library_hint"))
        page.submit("x")
        await until("asked") { self.asked.count == 1 }
        XCTAssertEqual(asked[0]["library"], ["libraryId": "l", "path": "A"])
        XCTAssertEqual(asked[0]["sources"], ["local"])
        page.leaveLibrary()
        await until("wider") { self.asked.last?["sources"] == ["local", "remote"] }
        page.leave()
    }

    func testAChildWithoutACatalogueSearchesLibrariesOnly() async {
        starts(snapshot(1, []))
        let page = page(["child": true])
        XCTAssertEqual(page.areas, [.libraries])
        page.submit("ab")
        await until("empty") { page.message == "Nothing found." }
        XCTAssertEqual(asked[0]["sources"], ["local", "remote"])
        XCTAssertFalse(server.lines.contains { $0.contains("/api/person") })
        page.leave()
    }

    func testCardsKeepTheirPlacesOnceSomebodyMovedAmongThem() async {
        starts(snapshot(1, [cluster("a"), cluster("b")], state: "partial"))
        let page = page()
        page.submit("x")
        await until("hits") { page.hits.count == 2 }
        page.reached("b1")
        server.on("POST /api/search/everywhere/s/poll", ["changed": true, "snapshot": snapshot(2, [cluster("c"), cluster("m", ["a1", "b1"])], aliases: [["retired": "b", "current": "m"], ["retired": "a", "current": "m"]])])
        await until("merged") { page.hits.map(\.title) == ["M", "C"] }
        XCTAssertEqual(page.hits[0].id, "b1", "the card with the focus stays itself")
        XCTAssertEqual(page.focused, "b1")
        page.leave()
    }

    func testAFocusedCardThatLeftGivesTheFocusToItsNeighbour() {
        let old = [cluster("a"), cluster("b"), cluster("c")].compactMap { SearchHit($0, focused: nil, english) }
        XCTAssertEqual(SearchModel.keeps("b1", old, [old[0], old[2]], [:]), "c1")
        XCTAssertEqual(SearchModel.keeps("c1", old, [old[0]], [:]), "a1")
        XCTAssertNil(SearchModel.keeps("a1", old, [], [:]))
        XCTAssertEqual(SearchModel.keeps("person:1", old, [], [:]), "person:1")
    }

    func testAForgottenSearchIsStartedAgainOnce() async {
        starts(snapshot(1, [cluster("a")]))
        server.on("POST /api/search/everywhere/s/poll", ["error": "x"], status: 410)
        let page = page()
        page.submit("x")
        await until("gives up") { page.failure == english("tv_global_search_restart_failed") }
        XCTAssertEqual(asked.map { $0["generation"].int }, [1, 2])
        XCTAssertEqual(page.hits.count, 1, "the results stay")
    }

    func testASearchTheServerHasNoRoomForIsNotAskedForever() async {
        starts(snapshot(1, [cluster("a")]))
        let page = page()
        page.submit("x")
        await until("results") { page.hits.count == 1 }
        server.on("POST /api/search/everywhere", ["error": "x", "messageKey": "err.searchCapacityLimit"], status: 503)
        server.on("POST /api/search/everywhere/s/poll", ["error": "x"], status: 410)
        await until("gives up") { page.failure != nil }
        let count = server.lines.count
        try? await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(server.lines.count, count)
        XCTAssertEqual(page.hits.count, 1, "the results stay")
    }

    func testAServerThatIsAwayKeepsTheResults() async {
        starts(snapshot(1, [cluster("a")]))
        server.on("POST /api/search/everywhere/s/poll", ["error": "x"], status: 503)
        let page = page()
        page.submit("x")
        await until("tries on") { self.server.lines.filter { $0.contains("/poll") }.count > 3 }
        XCTAssertNil(page.failure)
        XCTAssertEqual(page.hits.count, 1)
        server.on("POST /api/search/everywhere", ["error": "x"], status: 500)
        page.submit("y")
        await until("fails") { page.failure == english("detail_row_failed") }
        XCTAssertTrue(page.isPrevious)
        page.leave()
    }

    func testARepeatedSearchThatIsCompleteAtOnceSlowsDownToo() async {
        starts(snapshot(1, [cluster("a")]))
        let clock = Clock()
        let page = SearchModel(client(server), Account([:]), english, pause: { clock.waited($0); try await Task.sleep(for: .milliseconds(2)) }, now: { clock.now })
        page.submit("x")
        await until("polls") { clock.waits.count > 2 }
        page.submit("x")
        await until("starts anew") { self.asked.count == 2 }
        await until("polls again") { clock.waits.count > 6 }
        clock.now = 40
        await until("rests") { clock.waits.last == .seconds(10) }
        page.leave()
    }

    func testTheEndOfTheResultsAsksForMoreOnce() async {
        starts(snapshot(1, (0..<12).map { cluster("k\($0)") }, sources: [["id": "a", "label": "A", "state": "ready", "hasMore": true]]))
        server.on("POST /api/search/everywhere/s/page", [:])
        let page = page()
        page.submit("x")
        await until("hits") { page.hits.count == 12 }
        page.reached("k31")
        XCTAssertFalse(server.lines.contains { $0.hasSuffix("/page") })
        page.reached("k111")
        page.reached("k101")
        await until("more") { self.server.lines.contains { $0.hasSuffix("/page") } }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(server.lines.filter { $0.hasSuffix("/page") }.count, 1)
        page.leave()
    }

    func testLoadMoreRetriesTransientFailures() async {
        starts(snapshot(1, (0..<12).map { cluster("k\($0)") }, sources: [["id": "a", "label": "A", "state": "ready", "hasMore": true]]))
        let line = "POST /api/search/everywhere/s/page", server = self.server
        server.on(line) { _ in
            switch server.bodies(line).count {
            case 1: throw URLError(.cannotConnectToHost)
            case 2: Reply(status: 503, body: Data(#"{"error":"busy"}"#.utf8))
            case 3: Reply(status: 408, body: Data(#"{"error":"timeout"}"#.utf8))
            default: Reply(body: Data("{}".utf8))
            }
        }
        let page = page()
        page.submit("x")
        await until("hits") { page.hits.count == 12 }
        page.reached("k111")
        await until("page retried") { server.bodies(line).count == 4 }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(server.bodies(line).count, 4)
        page.leave()
    }

    func testSourceRetryRetriesTransientFailures() async {
        starts(snapshot(1, [cluster("a")], sources: [["id": "a", "label": "A", "state": "failed", "retryable": true]]))
        let line = "POST /api/search/everywhere/s/sources/a/retry", server = self.server
        server.on(line) { _ in
            server.bodies(line).count == 1
                ? Reply(status: 503, body: Data(#"{"error":"busy"}"#.utf8))
                : Reply(body: Data("{}".utf8))
        }
        let page = page()
        page.submit("x")
        await until("status") { page.status == "1 source did not answer" }
        page.retry("a")
        await until("source retried") { server.bodies(line).count == 2 }
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(server.bodies(line).count, 2)
        page.leave()
    }

    func testSubmittingTheSameQueryAgainStartsANewSearch() async {
        starts(snapshot(1, [cluster("a")]))
        let page = page()
        page.submit("dune")
        await until("first search") { self.asked.count == 1 && page.hits.count == 1 }
        page.submit(" dune ")
        await until("second search") { self.asked.count == 2 }
        page.leave()
    }

    func testChoosingTheSameFilterUsesAnUnsentDraft() async {
        starts(snapshot(1, [cluster("a")]))
        server.on("GET /api/searchable", [["addonKey": "x", "addonName": "One", "type": "movie", "id": "top", "name": "Top"]])
        let page = page()
        page.submit("one")
        await until("first") { self.asked.count == 1 }
        page.choose(SearchModel.Area.all, typed: " two ")
        await until("same area") { self.asked.count == 2 && self.asked.last?["query"] == "two" }
        page.choose(.series, typed: "three")
        await until("other kind") { self.asked.count == 3 && self.asked.last?["kind"] == "series" }
        page.choose(.series, typed: " four ")
        await until("same kind") { self.asked.count == 4 && self.asked.last?["query"] == "four" }
        await page.readSearchable()
        let scope = SearchScope(addon: "x", kind: "movie", catalogue: "top")
        page.choose(scope, typed: "five")
        await until("other scope") { self.asked.count == 5 && self.asked.last?["scope"] != .null }
        page.choose(scope, typed: " six ")
        await until("same scope") { self.asked.count == 6 && self.asked.last?["query"] == "six" }
        page.leave()
    }

    func testACataloguePresetSelectsCatalogueSearchWithoutAScope() async {
        starts(snapshot(1, []))
        let page = page(preset: SearchPreset(scope: SearchScope(), area: .catalogue))
        XCTAssertEqual(page.area, .catalogue)
        page.submit("ab")
        await until("asked") { self.asked.count == 1 }
        XCTAssertEqual(asked[0]["sources"], ["catalog"])
        page.leave()
    }

    func testTheLineOverTheResultsSaysWhoDidNotAnswer() async {
        starts(snapshot(1, [cluster("a")], sources: [["id": "a", "label": "A", "state": "failed", "retryable": true], ["id": "b", "label": "B", "state": "ready"]]))
        server.on("POST /api/search/everywhere/s/sources/a/retry", [:])
        let page = page()
        page.submit("x")
        await until("status") { page.status == "1 source did not answer" }
        XCTAssertEqual(page.words(for: "timedOut"), "Timed out")
        page.retry("a")
        await until("retry") { self.server.lines.contains("POST /api/search/everywhere/s/sources/a/retry") }
        page.leave()
    }

    func testOneMeaningOpensAtOnceMoreAskWhere() async {
        starts(snapshot(1, [cluster("a")]))
        let film: JSON = ["memberKey": "1", "title": "Dune", "kind": "movie", "sourceLabel": "One · Top", "locator": ["kind": "catalog", "addonKey": "x", "type": "movie", "id": "tt1"]]
        let file: JSON = ["memberKey": "2", "title": "Dune", "kind": "movie", "sourceLabel": "Films", "locator": ["kind": "local", "key": "A/Dune.mkv", "itemKind": "file"]]
        let line = "GET /api/search/everywhere/s/members/a1?from="
        let page = page()
        page.submit("x")
        await until("hits") { page.hits.count == 1 }
        let hit = page.hits[0]
        server.on(line + "0", ["members": [film, film.with("memberKey", "3")]])
        let one = await page.open(hit)
        XCTAssertEqual(one?.way, .title(TitleRef("movie", "tt1"), nil, Origin()))
        server.on(line + "0", ["members": [film, file], "nextFrom": 2])
        server.on(line + "2", ["members": [["memberKey": "4", "title": "Pilot", "kind": "episode", "season": 1, "episode": 2, "episodeEnd": 3, "conflict": true, "sourceLabel": "NAS", "locator": ["kind": "remote", "libraryId": "l", "itemId": "i"]]]])
        let several = await page.open(hit)
        XCTAssertNil(several)
        let choice = MembersModel(page, hit)
        await choice.load()
        XCTAssertEqual(choice.title, "Where to open A")
        XCTAssertEqual(choice.choices.map(\.label), ["One: Dune", "Films: Dune"])
        XCTAssertEqual(choice.choices[1].card?.way, .file("A/Dune.mkv"))
        await choice.load()
        XCTAssertFalse(choice.hasMore)
        XCTAssertEqual(choice.choices[2].note, "S1E2–E3 · Conflicting ids")
        XCTAssertEqual(choice.choices[2].card?.way, .server(ServerItem("l", "i")))
        server.on(line + "0", ["members": [film, file], "canonical": ["type": "series", "id": "tt9", "name": "Dune"]])
        let known = await page.open(hit)
        XCTAssertEqual(known?.way, .title(TitleRef("series", "tt9"), nil, Origin()))
        page.leave()
    }

    func testAForgottenQueryLeavesTheHistory() async {
        server.on("GET /api/search/state", ["recent": [["query": "one"], ["query": "two"]]])
        server.on("POST /api/search/history/forget", ["recent": [["query": "two"]]])
        let page = page()
        await page.readRecent()
        await page.forget("one")
        XCTAssertEqual(page.recent, ["two"])
    }

    // People

    private var ann: Extras.Person { Extras.Person(id: "0", known: "7", name: "Ann", photo: nil, under: "") }

    func testAPersonHasTheirWorkInSections() async {
        server.on("GET /api/person/7", ["name": "Ann Lee", "knownFor": "crew", "total": 2, "sections": [
            ["key": "acting", "titles": [["type": "movie", "id": "tmdb:5", "tmdbId": 5, "name": "One", "year": "1999", "character": "Bob", "poster": "/one-poster.jpg", "background": "/one-wide.jpg", "inLibrary": true],
                                        ["type": "movie", "id": "tt7", "name": "Older response", "year": "1984"]]],
            ["key": "crew", "titles": [["type": "series", "id": "tt2", "tmdbId": 6, "name": "Two", "jobs": ["director", "odd"]]]], ["key": "else", "titles": []],
        ]])
        server.on("GET /api/person/title/movie/5", ["id": "tt5", "imdb": "none"])
        let page = PersonModel(client(server), ann, english)
        await page.load()
        XCTAssertEqual([page.name, page.under], ["Ann Lee", "Directing and writing · 2 titles"])
        XCTAssertEqual(page.sections.map(\.name), ["Acting", "Directing and writing"])
        XCTAssertEqual(page.sections[0].titles[0].captions, ["1999", "Film", "Bob", "In your library"])
        XCTAssertEqual(page.sections[0].titles.map(\.card.id), ["tmdb:5", "tt7"])
        XCTAssertEqual(page.sections[0].titles[0].card.poster, "/one-poster.jpg")
        XCTAssertEqual(page.sections[0].titles[0].card.wide, "/one-wide.jpg")
        XCTAssertEqual(page.sections[1].titles[0].captions, ["Series", english("detail_role_director")])
        let direct = await page.open(page.sections[1].titles[0])
        XCTAssertEqual(direct?.id, "tt2")
        let legacy = await page.open(page.sections[0].titles[1])
        XCTAssertEqual(legacy?.id, "tt7")
        let looked = await page.openTitle(page.sections[0].titles[0])
        XCTAssertEqual(looked?.card.way, .title(TitleRef("movie", "tt5"), nil, Origin()))
        XCTAssertEqual(looked?.notice, english("person_no_imdb"))
        XCTAssertNil(page.notice, "the notice belongs over the opened title, not on the person page")
    }

    func testAnUnknownPersonIsSearchedAsText() async {
        server.on("GET /api/person/7", ["messageKey": "err.personUnavailable"], status: 404)
        let page = PersonModel(client(server), ann, english)
        await page.load()
        XCTAssertTrue(page.unknown)
        server.on("GET /api/person/7", ["messageKey": "err.personLookupFailed", "error": "x"], status: 502)
        await page.load()
        XCTAssertEqual(page.failure, english("err_person_lookup_failed"))
    }
}

private final class Clock: @unchecked Sendable {
    private let lock = NSLock()
    private var time = 0.0, log: [Duration] = []
    var now: Double { get { lock.withLock { time } } set { lock.withLock { time = newValue } } }
    var waits: [Duration] { lock.withLock { log } }
    func waited(_ time: Duration) { lock.withLock { log.append(time) } }
}
