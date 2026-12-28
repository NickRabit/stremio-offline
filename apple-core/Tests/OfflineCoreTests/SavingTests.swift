import XCTest
@testable import OfflineCore

@MainActor final class SavingTests: XCTestCase {
    private let server = FakeServer()
    private var said: [SavingModel.Done?] = []
    private var closed = 0
    private let rules: JSON = ["profiles": [
        ["id": "b", "revision": 3, "operations": ["downloadToLibrary"], "nameKey": "rules.preset.balanced", "policy": ["criteria": [["kind": "audioTier"]], "constraints": [
            "heightPixels": ["min": 1080, "max": 2160], "audio": ["mode": "preferred", "preferred": ["code": "cs"]], "bytes": ["max": 4_500_000_000], "subtitles": ["mode": "off"]]]],
        ["id": "mine", "operations": ["downloadToLibrary"], "name": "Mine", "policy": ["constraints": ["heightPixels": ["max": 720], "audio": ["mode": "strict"], "bytes": ["min": 1_000_000_000, "max": 2_000_000_000]]]],
        ["id": "play", "operations": ["play"], "name": "Only for playing"],
    ]]
    private func library(_ id: String, _ type: String = "movie", _ more: JSON = [:]) -> JSON { .object(["id": .string(id), "name": .string(id.uppercased()), "type": .string(type), "writable": true].merging(more.fields ?? [:]) { $1 }) }

    private func starts(libraries: [JSON]) {
        server.on("GET /api/libraries", .array(libraries))
        server.on("GET /api/addons", [["key": "a", "downloadSettings": ["movie": ["libraryId": "two"]]]])
        server.on("GET /api/source-profiles", rules)
        server.on("GET /api/stream-sources/movie/tt1", [["key": "a"]])
        server.on("GET /api/stream-sources/series/tt2:1:1", [["key": "a"]])
        server.on("POST /api/downloads", ["status": "queued"])
        server.on("POST /api/downloads/bulk", ["added": 1, "skipped": 0])
    }
    private func model(_ subject: SaveSubject, account: JSON = [:]) async -> SavingModel {
        let made = SavingModel(client(server), subject, Preferences(account), english, done: { [weak self] in self?.said.append($0) }, closed: { [weak self] in self?.closed += 1 })
        await made.load()
        return made
    }
    private func film(_ source: JSON? = stream("s1", ["addonKey": "a"])) -> SaveSubject {
        SaveSubject(title: TitleRef("movie", "tt1"), name: "Film", poster: "/p.jpg", year: 2001, source: source.map { Source($0)! })
    }
    private func row(_ model: SavingModel, _ id: String, file: StaticString = #filePath, line: UInt = #line) -> ChoiceRow? {
        let found = model.rows.first { $0.id == id }
        if found == nil { XCTFail("no row \(id) in \(model.rows.map(\.id))", file: file, line: line) }
        return found
    }

    // Rules

    func testARuleSaysWhatItAsksFor() async {
        starts(libraries: [library("one")])
        let model = await model(film())
        XCTAssertEqual(model.title, english("bulk_title_movie"))
        XCTAssertEqual(model.rows.map(\.id), ["source", "rule:b", "rule:mine", "library", "add"])
        XCTAssertEqual(row(model, "rule:b")?.text, english("rules_preset_balanced"))
        XCTAssertTrue(row(model, "rule:b")!.on)
        let under = row(model, "rule:b")!.under
        for part in ["2160", "4.5", "Czech"] { XCTAssertTrue(under.contains(part), under) }
        XCTAssertFalse(under.contains("rules_"), under)
        XCTAssertFalse(row(model, "rule:mine")!.under.contains("rules_"), row(model, "rule:mine")!.under)
    }

    func testTheRememberedRuleComesFirst() async {
        starts(libraries: [library("one")])
        let model = await model(film(), account: ["downloadSourceProfile": "mine"])
        XCTAssertTrue(row(model, "rule:mine")!.on)
    }

    // One film

    func testARuleAddsTheFilmToTheAddonsLibrary() async {
        starts(libraries: [library("one", "movie", ["defaultMovie": true]), library("two"), library("shows", "series"), library("locked", "movie", ["writable": false])])
        let model = await model(film())
        XCTAssertTrue(row(model, "library")!.text.hasSuffix("TWO"), "the addon has its own library")
        row(model, "library")?.act()
        XCTAssertEqual(model.rows.map(\.text), ["ONE", "TWO"])
        row(model, "library:one")?.act()
        XCTAssertEqual(model.step, "library", "choosing a library leaves the list open")
        XCTAssertTrue(row(model, "library:one")!.on)
        XCTAssertTrue(model.back())
        XCTAssertEqual(model.opening, "library", "the focus comes back to the row it left")
        row(model, "add")?.act()
        row(model, "add")?.act()
        await until("added") { self.said.count == 1 }
        let sent = server.bodies("POST /api/downloads/bulk")
        XCTAssertEqual(sent.count, 1, "a second press while saving does nothing")
        XCTAssertEqual(sent[0]["target"], ["libraryId": "one"])
        XCTAssertEqual(sent[0]["selection"], ["profile": ["profileId": "b", "revision": 3]])
        XCTAssertEqual(sent[0]["episodes"], [["id": "tt1", "title": "Film"]])
        XCTAssertEqual(sent[0]["media"], ["id": "tt1", "metaType": "movie", "poster": "/p.jpg"])
        XCTAssertEqual(said[0]?.good, true)
    }

    func testTheChosenSourceGoesStraightToTheOnlyLibrary() async {
        starts(libraries: [library("one")])
        server.on("POST /api/downloads", ["status": "waiting"])
        let model = await model(film())
        row(model, "source")?.act()
        XCTAssertEqual(closed, 1, "the source panel closes as the job is submitted")
        XCTAssertTrue(said.isEmpty)
        await until("queued") { self.said.count == 1 }
        let sent = server.bodies("POST /api/downloads")[0]
        XCTAssertEqual(sent["sourceId"], "s1")
        XCTAssertEqual(sent["target"], ["libraryId": "one"])
        XCTAssertEqual(sent["title"], "Film")
        XCTAssertEqual(sent["media"], ["kind": "movie", "title": "Film", "year": 2001, "id": "tt1", "metaType": "movie", "poster": "/p.jpg"])
        XCTAssertEqual(said[0]?.text, english("downloads_waiting_debrid"))
        XCTAssertEqual(said[0]?.source, "s1")
    }

    func testMoreLibrariesAreAChoiceAndNoneIsSaid() async {
        starts(libraries: [library("one"), library("two")])
        let model = await model(film())
        row(model, "source")?.act()
        await until("places") { model.step == "place" }
        XCTAssertEqual(model.opening, "library:two")
        XCTAssertTrue(model.back())
        XCTAssertEqual(model.step, "one")
        starts(libraries: [library("shows", "series")])
        let other = await self.model(film())
        row(other, "source")?.act()
        await until("said") { self.said.count == 1 }
        XCTAssertEqual(said[0]?.text, english("tv_no_library_to_save"))
        XCTAssertEqual(said[0]?.good, false)
    }

    func testAFailureStaysInThePanel() async {
        starts(libraries: [library("one")])
        server.on("POST /api/downloads/bulk", ["error": "x", "messageKey": "err.bulkRemoteNotInRules"], status: 400)
        let model = await model(film())
        row(model, "add")?.act()
        await until("wrong") { model.rows.last?.kind == .wrong }
        XCTAssertEqual(model.rows.last?.text, english("err_bulk_remote_not_in_rules"))
        XCTAssertTrue(said.isEmpty)
    }

    func testARefusedCopyKeepsItsChoicesAndSaysWhy() async {
        starts(libraries: [library("one")])
        server.on("POST /api/downloads", ["error": "No room on that disk"], status: 409)
        let model = await model(copy([version("same", 1e9)]))
        row(model, "library:one")?.act()
        await until("refused") { model.rows.last?.kind == .wrong }
        XCTAssertEqual(model.rows.last?.text, "No room on that disk")
        XCTAssertEqual(model.rows.filter { $0.id.hasPrefix("library:") }.map(\.id), ["library:one"])
        XCTAssertTrue(said.isEmpty)
        XCTAssertEqual(closed, 0, "the copy panel stays open with its choices")
        XCTAssertFalse(model.busy)
    }

    func testWhatCanBeQueued() {
        let torrent: JSON = ["kind": "torrent", "playable": false]
        XCTAssertFalse(SavingModel.canSave(torrent))
        XCTAssertTrue(SavingModel.canSave(torrent, debrid: true))
        XCTAssertFalse(SavingModel.canSave(stream("own", kind: "library"), debrid: true))
        XCTAssertFalse(SavingModel.canSave(version("x", 1, allowed: false), debrid: true))
    }

    // A series

    private let videos: [JSON] = [["id": "tt2:0:1", "season": 0, "episode": 1], ["id": "tt2:1:1", "season": 1, "episode": 1, "title": "One"], ["id": "tt2:1:2", "season": 1, "episode": 2], ["id": "tt2:2:1", "season": 2, "episode": 1]]
    private var prepared: JSON {
        ["series": ["title": "Show"], "listing": ["complete": true], "episodes": .array(videos.enumerated().map { $1.with("status", $0 == 2 ? "inTarget" : "ready") })]
    }
    private func show(_ episode: Int? = 1) -> SaveSubject {
        SaveSubject(title: TitleRef("series", "tt2"), name: "Show", videos: videos, episode: episode.map { videos[$0] }, line: "S01E01", source: Source(stream("s1", ["addonKey": "a"])))
    }

    func testASeriesOffersWhatToTakeWithCounts() async {
        starts(libraries: [library("shows", "series", ["defaultSeries": true])])
        server.on("POST /api/downloads/bulk/prepare", prepared)
        let model = await model(show())
        await until("counts") { model.rows.contains { $0.text.hasSuffix(" · 2") } }
        XCTAssertEqual(model.rows.map(\.id), ["this", "season", "from", "all", "specials"])
        XCTAssertEqual(model.rows.map(\.text).dropFirst().map { $0.split(separator: " ").last! }, ["1", "2", "2", "1"].map { Substring($0) })
        let asked = server.bodies("POST /api/downloads/bulk/prepare")[0]
        XCTAssertEqual(asked["target"], ["libraryId": "shows"])
        XCTAssertEqual(asked["origin"]["kind"], "catalogue")
        XCTAssertEqual(asked["origin"]["episodes"].items.count, 4)
        row(model, "specials")?.act()
        XCTAssertTrue(row(model, "all")!.text.hasSuffix(" · 3"))
    }

    func testAddsTheReadyEpisodes() async {
        starts(libraries: [library("shows", "series")])
        server.on("POST /api/downloads/bulk/prepare", prepared)
        server.on("POST /api/downloads/bulk", ["added": 2, "skipped": 1])
        let model = await model(show())
        await until("counts") { model.rows.contains { $0.text.hasSuffix(" · 2") } }
        row(model, "all")?.act()
        XCTAssertEqual(model.rows.first?.text, "2 episodes ready · " + english("series_bulk_in_target", 1))
        row(model, "skipped")?.act()
        XCTAssertTrue(model.rows[0].text.hasSuffix(english("series_bulk_reason_in_target")))
        XCTAssertTrue(model.back())
        row(model, "add")?.act()
        await until("added") { self.said.count == 1 }
        let sent = server.bodies("POST /api/downloads/bulk")[0]
        XCTAssertEqual(sent["episodes"].items.compactMap { $0["id"].string }, ["tt2:1:1", "tt2:2:1"])
        XCTAssertEqual(sent["type"], "series")
        XCTAssertEqual(sent["origin"], .null)
        XCTAssertTrue(said[0]!.text.contains(english.count("episodes_bulk_skipped", 1)))
    }

    func testTheSourcePanelClosesBeforeALaterQueueFailureIsSaid() async {
        starts(libraries: [library("one")])
        server.on("POST /api/downloads", ["error": "No room"], status: 500)
        let model = await model(film())
        row(model, "source")?.act()
        XCTAssertEqual(closed, 1)
        await until("reported") { self.said.count == 1 }
        XCTAssertEqual(said[0]?.good, false)
        XCTAssertEqual(said[0]?.text, "No room")
    }

    func testLongSeriesGoInPartsAndAPartialFailureIsSaid() async {
        let many = (1...501).map { ["id": .string("e\($0)"), "season": 1, "episode": .number(Double($0)), "status": "ready"] as JSON }
        starts(libraries: [library("shows", "series")])
        server.on("POST /api/downloads/bulk/prepare", ["listing": ["complete": true], "episodes": .array(many)])
        nonisolated(unsafe) var calls = 0
        server.on("POST /api/downloads/bulk") { _ in
            calls += 1
            return calls == 1 ? Reply(status: 200, body: Data(#"{"added":500,"skipped":0}"#.utf8)) : Reply(status: 500, body: Data("{}".utf8))
        }
        let model = await model(show())
        await until("counts") { model.rows.contains { $0.text.hasSuffix(" · 501") } }
        row(model, "all")?.act()
        row(model, "add")?.act()
        await until("wrong") { model.rows.last?.kind == .wrong }
        XCTAssertEqual(server.bodies("POST /api/downloads/bulk").map { $0["episodes"].items.count }, [500, 1])
        XCTAssertTrue(model.rows.last!.text.contains("500"), model.rows.last!.text)
    }

    func testAnUnfinishedListingCannotBeAdded() async {
        starts(libraries: [library("shows", "series")])
        server.on("POST /api/downloads/bulk/prepare", prepared.with("listing", ["complete": false]))
        let model = await model(show())
        await until("counts") { model.rows.contains { $0.text.hasSuffix(" · 2") } }
        row(model, "all")?.act()
        XCTAssertNotNil(row(model, "retry"))
        XCTAssertFalse(row(model, "add")!.enabled)
    }

    func testAnOutrightPreparationFailureDoesNotOfferRetry() async {
        starts(libraries: [library("shows", "series")])
        server.on("POST /api/downloads/bulk/prepare", ["error": "No listing"], status: 500)
        let model = await model(show())
        row(model, "all")?.act()
        await until("failed") { model.rows.last?.kind == .wrong }
        XCTAssertNil(model.rows.first { $0.id == "retry" })
        XCTAssertEqual(model.rows.last?.text, "No listing")
    }

    func testChoosingThisSourceMakesTheOneTitlePanelTheRoot() async {
        starts(libraries: [library("shows", "series")])
        server.on("POST /api/downloads/bulk/prepare", prepared)
        let model = await model(show())
        row(model, "this")?.act()
        XCTAssertEqual(model.step, "one")
        XCTAssertFalse(model.back(), "Back returns to the title page")
    }

    func testChoosingAJobsRuleFocusesTheFirstRule() async {
        starts(libraries: [library("shows", "series")])
        server.on("POST /api/downloads/bulk/prepare", prepared)
        let model = await model(show(), account: ["downloadSourceProfile": "mine"])
        await until("counts") { model.rows.contains { $0.text.hasSuffix(" · 2") } }
        row(model, "all")?.act()
        row(model, "rules")?.act()
        XCTAssertEqual(model.rows.first?.id, "rule:b")
        XCTAssertEqual(model.opening, "rule:b")
        XCTAssertTrue(row(model, "rule:mine")!.on, "the chosen rule still has its tick")
    }

    // Media servers

    private func copy(_ versions: [JSON], ids: JSON = ["imdb": "tt9"], matched: Bool = false) -> SaveSubject {
        var made = SaveSubject(title: TitleRef("movie", "m1"), name: "Film")
        made.server = .init(library: "L", provider: "", name: "", series: "")
        made.copy = .init(item: ["id": "m1", "type": "movie", "name": "Film", "year": 1999, "providerIds": ids, "providerIdsMatched": .bool(matched)], series: .null, versions: versions)
        return made
    }
    private func version(_ id: String, _ size: Double, allowed: Bool = true) -> JSON {
        ["sourceId": .string(id), "kind": "remote", "name": "Copy", "size": .number(size), "behaviorHints": ["videoSize": .number(size)],
         "playable": true, "remoteItem": ["libraryId": "L", "itemId": "m1"],
         "capabilities": ["downloadToLibrary": .bool(allowed)], "downloadLibraryId": "one"]
    }

    func testACopyFromAServerAsksForTheVersionThenThePlace() async {
        starts(libraries: [library("one"), library("two")])
        let model = await model(copy([version("small", 1e9), version("big", 1e9), version("no", 9e9, allowed: false)]))
        XCTAssertEqual(model.rows.map(\.text), [english("media_server_version_number", 1), english("media_server_version_number", 2)])
        row(model, "version:small")?.act()
        XCTAssertEqual(model.rows.map(\.id), ["library:one", "library:two"])
        XCTAssertTrue(model.rows[0].on)
        model.rows[0].act()
        await until("queued") { self.said.count == 1 }
        let sent = server.bodies("POST /api/downloads")[0]
        XCTAssertEqual(sent["target"], .null, "the server's own library needs no target")
        XCTAssertEqual(sent["media"], ["kind": "movie", "title": "Film", "year": 1999, "id": "tt9", "metaType": "movie"])
    }

    func testAGuessedIdIsNotSentAndADisabledServerIsSaid() async {
        XCTAssertEqual(SavingModel.media(copy([], matched: true).copy!)["id"], .null)
        XCTAssertEqual(SavingModel.media(copy([], ids: ["tmdb": "77"]).copy!)["id"], "tmdb:77")
        starts(libraries: [library("one")])
        let model = await model(copy([version("no", 1, allowed: false)]))
        XCTAssertEqual(model.rows.map(\.text), [english("media_server_download_disabled")])
    }

    func testAServersSeriesCanTakeItsSourcesFromTheCatalogue() async {
        starts(libraries: [library("shows", "series")])
        server.on("GET /api/meta/series/tt2", ["id": "tt2", "videos": .array(videos)])
        let answer = prepared.with("series", ["title": "Show", "catalogueId": "tt2"])
        server.on("POST /api/downloads/bulk/prepare", answer.with("episodes", .array(answer["episodes"].items.map { $0.with("remoteItemId", "r") })))
        var subject = SaveSubject(title: TitleRef("series", "m2"), name: "Show")
        subject.server = .init(library: "L", provider: "Jellyfin", name: "Shows", series: "m2")
        let model = await model(subject)
        await until("counts") { model.rows.contains { $0.text.hasSuffix(" · 2") } }
        XCTAssertEqual(model.rows.map(\.id), ["season", "all", "specials"])
        XCTAssertEqual(server.bodies("POST /api/downloads/bulk/prepare")[0]["origin"], ["kind": "remote", "libraryId": "L", "seriesItemId": "m2"])
        XCTAssertEqual(server.bodies("POST /api/downloads/bulk/prepare")[0]["target"], .null, "a server's series keeps its own library until another is picked")
        row(model, "all")?.act()
        row(model, "add")?.act()
        await until("added") { self.said.count == 1 }
        let own = server.bodies("POST /api/downloads/bulk")[0]
        XCTAssertEqual(own["origin"]["kind"], "remote")
        XCTAssertEqual(own["episodes"].items[0]["remoteItemId"], "r")
        row(model, "origin")?.act()
        row(model, "catalogue")?.act()
        await until("settings") { model.step == "settings" }
        await until("prepared") { self.server.bodies("POST /api/downloads/bulk/prepare").last?["origin"]["kind"] == "catalogue" }
    }

    func testOnlyAMatchingDownloadableServerVersionOffersNativeCopy() {
        let matching = Source(version("same", 1e9))!
        let otherLibrary = Source(version("other", 1e9).with("remoteItem", ["libraryId": "elsewhere", "itemId": "m1"]))!
        let addon = Source(stream("addon"))!
        XCTAssertTrue(SavingModel.canSave(matching, from: "L", series: false))
        XCTAssertFalse(SavingModel.canSave(otherLibrary, from: "L", series: false))
        XCTAssertFalse(SavingModel.canSave(addon, from: "L", series: false))
        XCTAssertEqual(SavingModel.nativeVersions(matching, from: "L"), [matching.raw])
        XCTAssertEqual(SavingModel.nativeVersions(addon, from: "L"), [])
    }

    func testANativeCopyVersionPickerFocusesTheFirstVersion() async {
        starts(libraries: [library("one"), library("two")])
        let model = await model(copy([version("small", 1e9), version("big", 2e9)]))
        XCTAssertEqual(model.rows.first?.id, "version:small")
        XCTAssertEqual(model.opening, "version:small")
        XCTAssertTrue(row(model, "version:big")!.on, "the preferred version still has its tick")
    }

    func testAFailedLibraryLookupDoesNotQueueAServerSource() async {
        starts(libraries: [library("one")])
        server.on("GET /api/libraries", ["error": "No libraries"], status: 500)
        let raw = version("same", 1e9)
        let model = await model(film(raw))
        row(model, "source")?.act()
        await until("refused") { self.said.count == 1 }
        XCTAssertEqual(said[0]?.good, false)
        XCTAssertEqual(said[0]?.text, english("tv_no_library_to_save"))
        XCTAssertEqual(closed, 1)
        XCTAssertTrue(server.bodies("POST /api/downloads").isEmpty)
    }

    func testServerSeriesThisEpisodeReplacesTheScopePanel() async {
        starts(libraries: [library("shows", "series")])
        let item: JSON = ["id": "ep1", "type": "episode", "name": "One", "season": 1, "episode": 1]
        var subject = SaveSubject(title: TitleRef("series", "m2"), name: "Show", line: "S01E01")
        subject.server = .init(library: "L", provider: "Jellyfin", name: "Shows", series: "m2")
        subject.copy = .init(item: item, series: ["name": "Show"], versions: [version("small", 1e9), version("big", 2e9)])
        let model = await model(subject)
        XCTAssertEqual(model.step, "scope")
        row(model, "this")?.act()
        await until("versions") { model.step == "versions" }
        XCTAssertFalse(model.back(), "Back returns to the title page")
    }
}
