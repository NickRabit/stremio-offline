import XCTest
@testable import OfflineCore

@MainActor final class GridTests: XCTestCase {
    private let server = FakeServer()
    private func film(_ id: Int) -> JSON { ["type": "movie", "id": .string("tt\(id)"), "name": .string("Film \(id)")] }
    private func films(_ range: Range<Int>) -> JSON { .array(range.map(film)) }
    private func paged(_ line: String, _ all: Range<Int>, size: Int = 60, kind: JSON = "catalog") {
        for skip in stride(from: all.lowerBound, to: all.upperBound, by: size) {
            let part = skip..<min(skip + size, all.upperBound)
            server.on("\(line)\(skip)", ["items": .array(part.map { film($0).with("kind", kind) }), "total": .number(Double(all.upperBound))])
        }
    }

    // Catalogues

    private func catalogues() {
        server.on("GET /api/catalogs", [["type": "movie", "id": "top", "name": "Popular", "addonKey": "a", "addonName": "One", "extra": [["name": "genre", "options": ["Drama", "Horror"]], ["name": "skip"]]],
                                        ["type": "series", "id": "year", "name": "By year", "addonKey": "b", "addonName": "Two", "extra": [["name": "genre", "options": ["2001"], "isRequired": true]]],
                                        ["type": "movie", "id": "find", "addonKey": "b", "extra": [["name": "search", "isRequired": true]]], ["type": "tv", "id": "live", "addonKey": "b"]])
    }

    func testAPageKeyMovesFiveRowsInTheSameColumnAndStopsOnLoadedCards() {
        let cards = (0..<600).map(String.init)
        XCTAssertEqual(CardGrid.pageTarget(cards, columns: 6, from: "0", direction: .down), "30")
        XCTAssertEqual(CardGrid.pageTarget(cards, columns: 6, from: "30", direction: .down), "60")
        XCTAssertEqual(CardGrid.pageTarget(cards, columns: 6, from: "1", direction: .down), "31")
        XCTAssertEqual(CardGrid.pageTarget(cards, columns: 6, from: "31", direction: .up), "1")
        XCTAssertEqual(CardGrid.pageTarget(cards, columns: 6, from: "8", direction: .up), "2")

        let short = (0..<32).map(String.init)
        XCTAssertEqual(CardGrid.pageTarget(short, columns: 6, from: "28", direction: .down), "31", "the last row stops at its last card")
        XCTAssertEqual(CardGrid.pageTarget(short, columns: 6, from: "31", direction: .down), "31")
        XCTAssertNil(CardGrid.pageTarget(short, columns: 6, from: "missing", direction: .down))
        XCTAssertNil(CardGrid.pageTarget(short, columns: 0, from: "0", direction: .down))
    }

    func testACatalogueGrowsNearItsEndAndStopsWhenNothingNewComes() async {
        catalogues()
        server.on("GET /api/catalog?addon=a&type=movie&id=top", films(0..<40))
        server.on("GET /api/catalog?addon=a&type=movie&id=top&skip=40", films(30..<70))
        server.on("GET /api/catalog?addon=a&type=movie&id=top&skip=80", films(30..<70))
        let page = CatalogueModel(client(server), english)
        await page.load()
        await until("first page") { page.grid.phase == .ready && !page.grid.asking }
        XCTAssertEqual(page.catalogues.map(\.id), ["a:movie:top", "b:series:year"], "what needs a search or is no film cannot be browsed")
        XCTAssertEqual(page.current?.fullTitle(english), "One · Popular (movie)")
        XCTAssertEqual(page.genres, [nil, "Drama", "Horror"])
        page.grid.reached(page.grid.cards[33].id)
        XCTAssertFalse(page.grid.asking, "not the last row yet")
        page.grid.reached(page.grid.cards[34].id)
        await until("second page") { page.grid.cards.count == 70 && !page.grid.asking }
        page.grid.reached(page.grid.cards[69].id)
        await until("last page") { !page.grid.asking }
        page.grid.reached(page.grid.cards[69].id)
        XCTAssertFalse(page.grid.asking)
        XCTAssertEqual(page.grid.cards.count, 70)
    }

    func testARequiredGenreOpensOnItsFirstAndShowAllNamesTheCatalogue() async {
        catalogues()
        server.on("GET /api/catalog?addon=b&type=series&id=year&genre=2001", [["id": "tt9", "name": "Show"]])
        server.on("GET /api/catalog?addon=a&type=movie&id=top", films(0..<1))
        server.on("GET /api/catalog?addon=a&type=movie&id=top&genre=Horror", films(5..<6))
        let page = CatalogueModel(client(server), english)
        page.open(addon: "b", kind: "series", id: "year")
        await page.load()
        await until("titles") { page.grid.phase == .ready }
        XCTAssertEqual([page.current?.id, page.genre], ["b:series:year", "2001"])
        XCTAssertEqual(page.genres, [nil, "2001"])
        XCTAssertEqual(page.grid.cards.first?.about, TitleRef("series", "tt9"), "the title takes the kind of its catalogue")
        server.on("GET /api/catalog?addon=b&type=series&id=year", [["id": "tt10", "name": "All genres"]])
        page.choose(genre: nil)
        await until("all genres") { page.genre == nil && page.grid.cards.first?.name == "All genres" }
        page.open(addon: "a", kind: "movie", id: "top")
        page.choose(genre: "Horror")
        await until("genre") { page.grid.cards.map(\.name) == ["Film 5"] }
    }

    func testAnUnknownRequestedCatalogueFailsWithoutShowingAnother() async {
        catalogues()
        server.on("GET /api/catalog?addon=a&type=movie&id=top", films(0..<1))
        let page = CatalogueModel(client(server), english)
        page.open(addon: "missing", kind: "movie", id: "gone")
        await page.load()
        await until("failed grid") { page.grid.phase == .failed }
        XCTAssertNil(page.current)
        XCTAssertEqual(page.phase, .failed)
        XCTAssertTrue(page.grid.cards.isEmpty)
        XCTAssertFalse(server.lines.contains { $0.contains("/api/catalog?") })
    }

    func testChoosingTheCurrentCatalogueOrGenreKeepsTheRows() async {
        catalogues()
        server.on("GET /api/catalog?addon=a&type=movie&id=top", films(0..<1))
        let page = CatalogueModel(client(server), english)
        await page.load()
        // A short first page is followed by another question at once.
        await until("both pages") { page.grid.phase == .ready && self.server.lines.filter { $0.contains("/api/catalog?") }.count == 2 }
        let cards = page.grid.cards, requests = 2
        page.choose(page.current!)
        page.choose(genre: page.genre)
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(page.grid.phase, .ready)
        XCTAssertEqual(page.grid.cards, cards)
        XCTAssertEqual(server.lines.filter { $0.contains("/api/catalog?") }.count, requests)
    }

    func testAFailedPageKeepsTheCardsAndCanBeAskedAgain() async {
        paged("GET /api/favorites?filter=all&limit=60&skip=", 0..<60)
        server.on("GET /api/favorites?filter=all&limit=60&skip=0", ["items": .array((0..<60).map { film($0).with("kind", "catalog") }), "total": 61])
        server.on("GET /api/favorites?filter=all&limit=60&skip=60", ["error": "x"], status: 500)
        let page = FeedModel(client(server), .favorites, english)
        await page.load().value
        page.grid.reached(page.grid.cards[59].id)
        await until("failure") { page.grid.moreFailed }
        XCTAssertEqual(page.grid.cards.count, 60)
        server.on("GET /api/favorites?filter=all&limit=60&skip=60", ["items": [film(60).with("kind", "catalog")], "total": 61])
        page.grid.more()
        await until("the rest") { page.grid.cards.count == 61 }
        XCTAssertFalse(page.grid.moreFailed)
    }

    func testAServerFavouriteShowsItsTitleAndOpensTheRemoteItem() {
        let raw: JSON = ["kind": "remote", "libraryId": "s1", "itemId": "m1", "title": "Alien", "provider": "jellyfin",
                         "libraryName": "Films", "itemType": "movie", "poster": "/alien", "wide": "/alien-wide"]
        let card = Card(favourite: raw, english)
        XCTAssertEqual(card?.name, "Alien")
        XCTAssertEqual(card?.caption, "")
        XCTAssertEqual(card?.poster, "/alien")
        XCTAssertEqual(card?.way, .server(ServerItem("s1", "m1")))
    }

    func testAnUnboundLibraryFavouriteOpensItsDetailWhileHomeStillPlaysIt() async {
        let raw: JSON = ["kind": "library", "path": "Films/It.mkv", "label": "It", "itemKind": "file"]
        let favourite = Card(favourite: raw, english), home = Card(raw.with("kind", "favorite"), english)
        XCTAssertEqual(favourite?.way, .file("Films/It.mkv"))
        XCTAssertEqual(home?.way, .play("Films/It.mkv"))

        let model = FeedModel(client(server), .favorites, english)
        let one = Card(favourite: ["kind": "library", "path": "Films/One", "label": "One", "itemKind": "folder"], english)
        server.on("GET /api/library/browse?path=Films/One&skip=0&limit=60&groupSeries=1", ["items": [["kind": "file", "path": "Films/One/Film.mkv"]]])
        let oneWay = await model.destination(for: one!)
        XCTAssertEqual(oneWay, .file("Films/One"), "a folder holding only files opens its one title")

        let folders = Card(favourite: ["kind": "library", "path": "Films/Box", "label": "Box", "itemKind": "folder"], english)
        server.on("GET /api/library/browse?path=Films/Box&skip=0&limit=60&groupSeries=1", ["items": [["kind": "folder", "path": "Films/Box/S1", "name": "S1"]]])
        let boxWay = await model.destination(for: folders!)
        XCTAssertEqual(boxWay, .folder(Folder("Films/Box", trail: ["Box"])), "a folder of ordinary folders stays in the library")

        let show = Card(favourite: ["kind": "library", "path": "Films/Show", "label": "Show", "itemKind": "folder"], english)
        server.on("GET /api/library/browse?path=Films/Show&skip=0&limit=60&groupSeries=1", ["items": [["kind": "folder", "path": "Films/Show/S1", "name": "S1", "titleType": "series"]]])
        server.on("GET /api/library/browse?path=Films/Show/S1&skip=0&limit=60&groupSeries=1", ["items": [["kind": "file", "path": "Films/Show/S1/First.mkv"]]])
        let showWay = await model.destination(for: show!)
        XCTAssertEqual(showWay, .file("Films/Show"), "a series folder opens its detail")
    }

    private func folder(_ files: [JSON]) async throws -> Opened {
        server.on("GET /api/library/browse?path=Films/Set&skip=0&limit=60&groupSeries=1", ["total": .number(Double(files.count)), "items": .array(files)])
        for file in files { server.on("GET /api/progress/file:" + file["path"].words, file["progress"]) }
        let card = Card(favourite: ["kind": "library", "path": "Films/Set", "label": "Set", "itemKind": "folder"], english)
        let opened = try await Titles.open(client(server), .file("Films/Set"), card: card)
        return try XCTUnwrap(opened)
    }
    private func file(_ name: String, _ season: Int? = nil, _ episode: Int? = nil, size: Double = 1, at position: Double = 0) -> JSON {
        var made: [String: JSON] = ["kind": "file", "path": .string("Films/Set/" + name), "label": .string(name), "size": .number(size)]
        if let season { made["season"] = .number(Double(season)) }
        if let episode { made["episode"] = .number(Double(episode)) }
        if position > 0 { made["progress"] = ["position": .number(position), "duration": 100, "updatedAt": "2026-01-01"] }
        return .object(made)
    }

    func testFilesWithoutNumbersAreVersionsOfOneFilm() async throws {
        var backend = try await folder([file("small.mkv", size: 1), file("large.mkv", size: 5)]).backend
        XCTAssertEqual(backend.title.kind, "movie")
        XCTAssertEqual(backend.key(nil), "file:Films/Set/large.mkv", "the largest one unless another was started")
        for name in ["small", "large"] { server.on("POST /api/library/source", { request in
            let path = try JSON(data: request.httpBody!)["path"].words
            return Reply(status: 200, body: (["id": .string("id-" + path), "name": .string(name)] as JSON).data)
        }) }
        let sources = try await backend.sources(nil, name: "Set")[0]().sources
        XCTAssertEqual(sources.map { $0["localPath"].words }, ["Films/Set/large.mkv", "Films/Set/small.mkv"])

        backend = try await folder([file("small.mkv", size: 1, at: 40), file("large.mkv", size: 5)]).backend
        XCTAssertEqual(backend.key(nil), "file:Films/Set/small.mkv")
        let position = try await backend.position(nil)
        XCTAssertEqual(position["position"], 40)
        let known = sources.compactMap { Source($0) }
        XCTAssertEqual(Sources.position(position, for: known[1])["position"], 40)
        XCTAssertNil(Sources.position(position, for: known[0])["position"].double, "the place belongs to the copy it was made in")
    }

    func testEveryVersionKeepsItsOwnPlace() async throws {
        let files = [file("a.mkv", size: 5, at: 1).with("progress", ["position": 1200, "duration": 6000, "updatedAt": "2026-01-01"]), file("b.mkv", size: 1, at: 2400).with("progress", ["position": 2400, "duration": 6000, "updatedAt": "2026-02-01"])]
        _ = try await folder(files)
        server.on("POST /api/library/source") { request in
            let path = try JSON(data: request.httpBody!)["path"].words
            return Reply(status: 200, body: (["id": .string(path), "name": .string(path)] as JSON).data)
        }
        for line in ["POST /api/progress/forget", "POST /api/progress"] { server.on(line, ["ok": true]) }
        let card = Card(favourite: ["kind": "library", "path": "Films/Set", "label": "Set", "itemKind": "folder"], english)
        let page = TitleModel(client(server), .file("Films/Set"), card: card, account: Account([:]), preferences: Preferences([:]), english)
        await page.load()
        await until("sources") { page.sources.count == 2 }
        XCTAssertEqual(page.resume?.position, 2400, "the one played last")
        page.choose(page.sources.first { $0.path == "Films/Set/a.mkv" }!)
        XCTAssertEqual(page.resume?.position, 1200)
        var order: PlayOrder?
        page.begin = { order = $0 }
        page.start()
        await until("plays") { order != nil }
        XCTAssertEqual(order?.start, 1200)
        XCTAssertEqual(order?.key, "file:Films/Set/a.mkv")
        await page.forget()
        XCTAssertEqual(server.bodies("POST /api/progress/forget").map { $0["keys"] }, [["file:Films/Set/a.mkv"]])
        await page.finish()
        XCTAssertEqual(server.bodies("POST /api/progress").last?["key"], "file:Films/Set/a.mkv")
    }

    func testAVersionThatIsGoneLeavesTheOthers() async throws {
        let backend = try await folder([file("a.mkv"), file("b.mkv")]).backend
        server.on("POST /api/library/source") { request in
            let path = try JSON(data: request.httpBody!)["path"].words
            return path.hasSuffix("a.mkv") ? Reply(status: 404, body: Data("{}".utf8)) : Reply(status: 200, body: (["id": "b", "name": "b"] as JSON).data)
        }
        let sources = try await backend.sources(nil, name: "Set")[0]().sources
        XCTAssertEqual(sources.map { $0["localPath"].words }, ["Films/Set/b.mkv"])
        server.on("POST /api/library/source") { request in
            let path = try JSON(data: request.httpBody!)["path"].words
            return path.hasSuffix("a.mkv") ? Reply(status: 503, body: Data("{}".utf8)) : Reply(status: 200, body: (["id": "b", "name": "b"] as JSON).data)
        }
        let answer = try await backend.sources(nil, name: "Set")[0]()
        XCTAssertEqual(answer.silent, "a", "it may come back, so it can be asked for again")
        server.on("GET /api/progress/file:Films/Set/a.mkv", ["position": 900, "duration": 6000])
        server.on("GET /api/progress/file:Films/Set/b.mkv", ["error": "x"], status: 503)
        let place = try await backend.position(nil)
        XCTAssertEqual(place["position"], 900)
        server.on("POST /api/library/source", ["error": "x"], status: 404)
        do { _ = try await backend.sources(nil, name: "Set")[0](); XCTFail("nothing is left") } catch {}
    }

    func testAFolderOfEpisodesOpensAtTheFirstUnfinishedOne() async throws {
        let files = [file("1a.mkv", 1, 1, size: 1), file("1b.mkv", 1, 1, size: 5, at: 97), file("2.mkv", 1, 2, at: 30), file("3.mkv", 1, 3)]
        let opened = try await folder(files), backend = opened.backend
        XCTAssertEqual(backend.title.kind, "series")
        let meta = try await backend.meta()
        XCTAssertEqual(meta["videos"].items.compactMap { $0["episode"].int }, [1, 2, 3], "two copies are one episode")
        XCTAssertEqual(opened.wanted, Episode(1, 2))
        XCTAssertEqual(backend.key(Episode(1, 1)), "file:Films/Set/1b.mkv")
        let positions = try await backend.positions(1)
        XCTAssertEqual(positions.map { $0["key"].words }, ["file:Films/Set/1b.mkv", "file:Films/Set/2.mkv"])
        let finished = try await folder([file("1.mkv", 1, 1, at: 95), file("2.mkv", 1, 2, at: 99)])
        XCTAssertEqual(finished.wanted, Episode(1, 2), "the last one when all are finished")
    }

    func testAReturnReadsAsMuchAsWasShown() async {
        paged("GET /api/resume?filter=all&limit=60&skip=", 0..<70, kind: "resume-catalogue")
        let page = FeedModel(client(server), .resume, english)
        await page.load().value
        page.grid.reached(page.grid.cards[59].id)
        await until("all") { page.grid.cards.count == 70 && !page.grid.asking }
        paged("GET /api/resume?filter=all&limit=60&skip=", 1..<70, kind: "resume-catalogue")
        server.on("GET /api/resume?filter=all&limit=60&skip=0", ["items": .array((1..<61).map { film($0).with("kind", "resume-catalogue") }), "total": 69])
        server.on("GET /api/resume?filter=all&limit=60&skip=60", ["items": .array((61..<70).map { film($0).with("kind", "resume-catalogue") }), "total": 69])
        await page.grid.refresh()?.value
        XCTAssertEqual(page.grid.cards.count, 69)
        XCTAssertEqual(page.grid.cards.first?.name, "Film 1")
        server.on("GET /api/resume?filter=all&limit=60&skip=0", ["error": "x"], status: 500)
        await page.grid.refresh()?.value
        XCTAssertEqual(page.grid.cards.count, 69, "a refresh that fails changes nothing")
    }

    func testFiltersAskAnewAndAnOldAnswerIsDropped() async {
        server.on("GET /api/favorites?filter=all&limit=60&skip=0") { _ in
            Thread.sleep(forTimeInterval: 0.05)
            return Reply(body: Data(#"{"items":[{"kind":"catalog","type":"movie","id":"tt1","name":"Late"}],"total":1}"#.utf8))
        }
        server.on("GET /api/favorites?filter=series&limit=60&skip=0", ["items": [], "total": 0, "partial": true])
        let page = FeedModel(client(server), .favorites, english)
        let first = page.load()
        page.choose(.series)
        await first.value
        await until("answer") { page.grid.phase == .ready }
        XCTAssertTrue(page.grid.isEmpty)
        XCTAssertTrue(page.grid.partial)
        XCTAssertEqual(page.emptyText, english("favorites_empty_series_text"))
    }

    // Lists

    func testListsStandInTwoRowsAndAPinThatFailsGoesBack() async {
        server.on("GET /api/lists", ["available": true, "lists": [["id": "l1", "name": "Mine", "own": true, "count": 1, "pinned": true], ["id": "l2", "name": "Theirs", "own": false, "owner": ["name": "Eva"], "count": 3, "source": ["type": "x"]]]])
        let page = ListsModel(client(server), english)
        await page.load()
        XCTAssertEqual(page.own.map(\.caption), ["1 title · On Home"])
        XCTAssertEqual(page.shared.map(\.caption), ["3 titles · From Eva · MDBList"])
        server.on("GET /api/lists/l1?offset=0&limit=60", ["list": ["name": "Mine", "pinned": true, "count": 1], "items": [film(1)], "total": 1])
        let list = ListModel(client(server), "l1", name: "", english)
        await list.load().value
        XCTAssertEqual([list.name, list.grid.cards.first?.name], ["Mine", "Film 1"])
        XCTAssertTrue(list.pinned)
        await list.togglePin()
        XCTAssertTrue(list.pinned)
        XCTAssertNotNil(list.failure)
        server.on("PUT /api/lists/l1/pin", ["error": "Too many pinned lists"], status: 403)
        await list.togglePin()
        XCTAssertEqual(list.failure, "Too many pinned lists")
        XCTAssertTrue(list.pinned)
        server.on("PUT /api/lists/l1/pin", [:])
        await list.togglePin()
        XCTAssertFalse(list.pinned)
        XCTAssertEqual(server.bodies("PUT /api/lists/l1/pin").last, ["pinned": false])
        server.on("GET /api/lists/l1?offset=0&limit=60", ["error": "x"], status: 404)
        await list.grid.refresh()?.value
        XCTAssertTrue(list.grid.gone, "a list deleted meanwhile closes")
    }

    func testARefreshThatFailsKeepsTheListsAndAsksAgain() async {
        server.on("GET /api/lists", ["available": true, "lists": [["id": "l1", "name": "Mine", "own": true, "count": 1]]])
        nonisolated(unsafe) var waits: [Double] = []
        let page = ListsModel(client(server), english, pause: { waits.append($0) })
        await page.load()
        XCTAssertEqual(page.phase, .ready)
        server.on("GET /api/lists", ["error": "x"], status: 500)
        await page.load()
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.own.map(\.name), ["Mine"])
        XCTAssertEqual(waits, [3, 10, 30])
        XCTAssertEqual(server.lines.filter { $0 == "GET /api/lists" }.count, 5)

        server.on("GET /api/lists", ["error": "No lists"], status: 403)
        await page.load()
        XCTAssertEqual(page.phase, .failed)
    }

    // Our library

    func testLibrariesAreTilesAndOneAloneStandsForItsContent() async {
        server.on("GET /api/library/browse", ["items": [["kind": "library", "name": "Films", "path": "lib_1", "libraryId": "lib_1", "fileCount": 12, "mosaic": "/m?shape=wide&v=1"], ["kind": "library", "name": "Old disk", "path": "lib_2", "unreachable": true]]])
        server.on("GET /api/remote-libraries", ["libraries": [["id": "s2", "name": "Second", "provider": "plex", "order": 2], ["id": "s1", "name": "First", "provider": "emby", "order": 1, "mosaic": true], ["id": "s0", "name": "Off", "enabled": false]]])
        server.on("GET /api/remote-libraries/s1/preview", ["posters": ["/p1"]])
        let page = LibraryModel(client(server), Account([:]), english)
        await page.load()
        XCTAssertEqual(page.cards.map(\.name), ["Films", "Old disk", "First", "Second"])
        XCTAssertEqual(page.cards.map(\.caption), ["12 files", english("library_unreachable"), "Emby · Read only", "Plex · Read only"])
        XCTAssertEqual(page.cards[0].poster, "/m?v=1&shape=poster")
        XCTAssertEqual(page.cards[2].poster, "/p1")
        XCTAssertTrue(page.away)
        page.choose(.servers)
        XCTAssertEqual(page.cards.count, 2)

        server.on("GET /api/library/browse", ["items": [["kind": "folder", "path": "A", "fileCount": 3], ["kind": "file", "path": "b.mkv"]]])
        server.on("GET /api/libraries", [["id": "lib_9", "name": "Only"]])
        server.on("GET /api/remote-libraries", ["error": "x"], status: 500)
        let single = LibraryModel(client(server), Account([:]), english)
        await single.load()
        XCTAssertEqual(single.cards.map(\.name), ["Only"])
        XCTAssertEqual(single.cards.first?.count, 4)
        XCTAssertEqual(single.cards.first?.way, .folder(Folder("", trail: ["Only"], library: "lib_9")))
    }

    func testServersSayTheyFailedToLoadWhenOnlyTheLocalLibrariesAnswered() async {
        server.on("GET /api/library/browse", ["items": [["kind": "library", "name": "Films", "path": "lib_1", "libraryId": "lib_1", "fileCount": 12]]])
        server.on("GET /api/remote-libraries", ["error": "x"], status: 500)
        let page = LibraryModel(client(server), Account([:]), english)
        await page.load()
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.cards.map(\.name), ["Films"])
        XCTAssertTrue(page.serversFailed)
        page.choose(.servers)
        XCTAssertTrue(page.cards.isEmpty)

        server.on("GET /api/remote-libraries", ["libraries": [["id": "s1", "name": "First", "provider": "emby"]]])
        await page.load()
        XCTAssertFalse(page.serversFailed)
        XCTAssertEqual(page.cards.map(\.name), ["First"])
    }

    func testLibraryShowsLocalTilesWhileTheServersAreStillComing() async {
        let gate = DispatchSemaphore(value: 0)
        server.on("GET /api/library/browse", ["items": [["kind": "library", "name": "Films", "path": "lib_1", "libraryId": "lib_1", "fileCount": 12]]])
        server.on("GET /api/remote-libraries") { _ in
            gate.wait()
            return Reply(body: Data(#"{"libraries":[{"id":"s1","name":"First","provider":"emby"}]}"#.utf8))
        }
        let page = LibraryModel(client(server), Account([:]), english)
        let loading = Task { await page.load() }
        await until("the local tiles shown") { page.cards.map(\.name) == ["Films"] && page.phase == .ready }
        XCTAssertTrue(page.servers.isEmpty, "the grid does not wait for the media servers")
        gate.signal()
        await until("the server joins them") { page.cards.map(\.name) == ["Films", "First"] }
        await loading.value
    }

    func testRefreshingTheLibraryKeepsTheCardsUntilTheAnswerArrives() async {
        server.on("GET /api/library/browse", ["items": [["kind": "library", "name": "Films", "path": "lib_1", "libraryId": "lib_1", "fileCount": 12]]])
        server.on("GET /api/remote-libraries", ["libraries": [["id": "s1", "name": "First", "provider": "emby"]]])
        let page = LibraryModel(client(server), Account([:]), english)
        await page.load()
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/library/browse") }.count, 1)

        server.on("GET /api/library/browse") { _ in
            Thread.sleep(forTimeInterval: 0.2)
            return Reply(body: Data(#"{"items":[{"kind":"library","name":"Films","path":"lib_1","libraryId":"lib_1","fileCount":13}]}"#.utf8))
        }
        async let refreshing: Void = page.load()
        await until("the refreshing request") { server.lines.filter { $0.hasPrefix("GET /api/library/browse") }.count == 2 }
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.cards.map(\.name), ["Films", "First"])
        await until("the refreshed count") { page.files.first?.count == 13 }
        await refreshing
    }

    func testServerTilesAskForChildrenArtworkAndKeepEveryPoster() async {
        server.on("GET /api/library/browse", ["items": []])
        server.on("GET /api/remote-libraries", ["libraries": [["id": "s1", "name": "Films", "provider": "emby", "poster": "/root", "mosaic": true]]])
        server.on("GET /api/remote-libraries/s1/preview", ["posters": ["/one", "/two"], "mosaic": "/made?v=1"])
        let page = LibraryModel(client(server), Account([:]), english)
        await page.load()
        XCTAssertTrue(server.lines.contains("GET /api/remote-libraries/s1/preview?artwork=children"), "a root asks for its children's artwork even when it has its own poster")
        XCTAssertEqual(page.cards.first?.poster, "/root")
        XCTAssertEqual(page.cards.first?.posters, ["/one", "/two"])
        XCTAssertEqual(page.cards.first?.mosaic, "/made?v=1&shape=poster")
    }

    func testAFolderLeadsToTitlesAndSeasonsStayFolders() async {
        server.on("GET /api/library/browse?path=lib_1&skip=0&limit=60&groupSeries=1", ["total": 5, "items": [
            ["kind": "folder", "path": "lib_1/Show", "name": "Show", "match": "matched", "titleType": "series", "titleId": "tt5", "catalogName": "The Show", "year": 2001, "fileCount": 8],
            ["kind": "folder", "path": "lib_1/Other", "name": "Other", "match": "unmatched", "fileCount": 2],
            ["kind": "file", "path": "lib_1/Film.mkv", "name": "Film.mkv", "match": "matched", "titleType": "movie", "titleId": "tt6", "progress": ["position": 95, "duration": 100]],
            ["kind": "file", "path": "lib_1/Home video.MKV", "name": "Home video.MKV"],
            ["kind": "series", "path": "lib_1", "seriesId": "c1", "name": "Trilogy", "filmCount": 3, "posters": ["/t"]]]])
        let page = FolderModel(client(server), Folder("lib_1", trail: ["Films"], library: "lib_1"), Account([:]), english)
        await page.load().value
        let cards = page.grid.cards
        XCTAssertEqual(cards.map(\.name), ["The Show", "Other", "Film", "Home video", "Trilogy"])
        XCTAssertEqual(cards[0].way, .title(TitleRef("series", "tt5"), nil, Origin()))
        XCTAssertEqual(cards[0].caption, "2001 · 8 files")
        XCTAssertEqual(cards[1].way, .folder(Folder("lib_1/Other", trail: ["Films", "Other"], library: "lib_1")))
        XCTAssertEqual(cards[2].way, .title(TitleRef("movie", "tt6"), nil, Origin(path: "lib_1/Film.mkv")))
        XCTAssertTrue(cards[2].seen)
        XCTAssertEqual(cards[3].way, .file("lib_1/Home video.MKV"))
        XCTAssertEqual(cards[4].way, .folder(Folder("lib_1", trail: ["Films", "Trilogy"], group: "c1", library: "lib_1")))
        let films = Folder("lib_1", trail: ["Films"], library: "lib_1")
        XCTAssertEqual(cards.map { Shuffle.Place($0.random(in: films).way) }, [.folder("lib_1/Show"), .folder("lib_1/Other"), .folder("lib_1"), .folder("lib_1"), .folder("lib_1")], "a held folder plays its own films, a file those around it")

        server.on("GET /api/library/title?path=lib_1/Show", ["type": "series", "id": "tt5"])
        server.on("GET /api/library/browse?path=lib_1/Show&skip=0&limit=60&groupSeries=1", ["total": 1, "items": [["kind": "folder", "path": "lib_1/Show/Season 1", "name": "Season 1", "titleType": "series", "titleId": "tt5"]]])
        let show = FolderModel(client(server), Folder("lib_1/Show"), Account([:]), english)
        await show.load().value
        guard case .folder(let season)? = show.grid.cards.first?.way else { return XCTFail("a season is not a show") }
        XCTAssertEqual(season.path, "lib_1/Show/Season 1")
        XCTAssertEqual(season.searchPlace, ["libraryId": "lib_1", "path": "Show/Season 1"])
    }

    func testPendingPostersAreReadOnceMore() async {
        server.on("GET /api/library/browse", ["pending": true, "total": 1, "items": [["kind": "folder", "path": "A", "name": "A"]]])
        let page = FolderModel(client(server), Folder("x"), Account([:]), english, pause: { _ in try await Task.sleep(for: .milliseconds(100)) })
        await page.load().value
        XCTAssertNil(page.grid.cards.first?.poster)
        server.on("GET /api/library/browse", ["pending": true, "total": 1, "items": [["kind": "folder", "path": "A", "name": "A", "poster": "/a"]]])
        await until("poster") { page.grid.cards.first?.poster == "/a" }
    }

    func testAnAwayFolderKeepsWhatItSaysForTheRetry() async {
        server.on("GET /api/library/browse", ["unreachable": true, "items": []])
        let page = FolderModel(client(server), Folder("lib_1"), Account([:]), english)
        await page.load().value
        XCTAssertTrue(page.grid.unreachable)
        XCTAssertEqual(page.emptyText, english("library_unreachable_title"))
    }

    // Media servers

    func testAShelfFollowsTheCursorAndDropsWhatTheFilterHides() async {
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders", ["cursor": "c2", "items": [["id": "f", "type": "folder", "name": "Inside"], ["id": "m", "type": "movie", "name": "Film", "year": 1999]]])
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders&cursor=c2", ["cursor": "c2", "items": [["id": "e", "type": "episode", "name": "Pilot", "season": 1, "episode": 2], ["id": "x", "type": "photo"]]])
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders&type=movie", ["items": [["id": "f", "type": "folder", "name": "Inside"], ["id": "m", "type": "movie", "name": "Film"], ["id": "s", "type": "series", "name": "Show"]]])
        server.on("GET /api/remote-libraries/s1/preview?parentId=f", ["mosaic": "/mix"])
        let shelf = Shelf(["id": "s1", "name": "Disk", "provider": "jellyfin", "type": "mixed", "mosaic": true]), page = ShelfModel(client(server), shelf, english)
        await page.load().value
        XCTAssertEqual(page.grid.cards.map(\.caption), ["Read only", "1999", "S01E02"])
        await until("borrowed picture") { page.grid.cards.first?.poster == "/mix?shape=poster" }
        guard case .shelf(let inner)? = page.grid.cards.first?.way else { return XCTFail("a folder opens") }
        XCTAssertEqual([inner.parent, inner.mode, inner.trail.joined(separator: "/")], ["f", "folders", "Disk/Inside"])
        page.choose("movie")
        await until("filter") { page.grid.phase == .ready && !page.grid.asking }
        XCTAssertEqual(page.grid.cards.map(\.id), ["f", "m"])
        XCTAssertEqual(Shelf(["id": "p", "provider": "plex", "browseMode": "folders"]).mode, "folders")
        XCTAssertEqual(Shelf(["id": "p", "provider": "plex", "browseMode": "titles", "type": "mixed"]).mode, "titles")
        XCTAssertEqual(Shelf(["id": "j", "provider": "jellyfin", "browseMode": "folders", "type": "movie"]).mode, "folders")
    }

    func testASeasonInsideAServerFolderIsAnotherFolderLevel() async {
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders", ["items": [["id": "season-1", "type": "season", "name": "Season 1", "poster": "/season"]]])
        let page = ShelfModel(client(server), Shelf(["id": "s1", "name": "Show", "provider": "jellyfin", "browseMode": "folders", "mosaic": true]), english)
        await page.load().value
        guard case .shelf(let season)? = page.grid.cards.first?.way else { return XCTFail("a season opens a level") }
        XCTAssertEqual([season.library, season.parent, season.mode, season.name], ["s1", "season-1", "folders", "Season 1"])
        XCTAssertTrue(page.grid.cards.first?.isFolder == true)
        XCTAssertTrue(server.lines.allSatisfy { !$0.contains("/preview") }, "a season never asks for an episode collage")
    }

    func testAnExpiredServerCursorKeepsTheRowsAndRetriesFromTheBeginning() async {
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders", ["cursor": "old", "items": .array((0..<60).map { ["id": .string("m\($0)"), "type": "movie", "name": .string("Film \($0)")] })])
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders&cursor=old", ["error": "x"], status: 409)
        let page = ShelfModel(client(server), Shelf(["id": "s1", "name": "Films", "provider": "jellyfin", "browseMode": "folders"]), english)
        XCTAssertTrue(page.grid.loadMoreCard)
        await page.load().value
        XCTAssertEqual(page.grid.cards.count, 60)
        guard page.grid.cards.count == 60 else { return }
        page.grid.reached(page.grid.cards[59].id)
        await until("the cursor rejected") { page.grid.staleCursor }
        XCTAssertEqual(page.grid.cards.count, 60)
        XCTAssertFalse(page.grid.hasMore)
        XCTAssertFalse(page.grid.moreFailed)

        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders", ["items": [["id": "new", "type": "movie", "name": "New"]]])
        page.grid.retry()
        await until("the first page read again") { page.grid.cards.map(\.id) == ["new"] && !page.grid.asking }
        XCTAssertEqual(page.grid.cards.map(\.id), ["new"])
        XCTAssertFalse(page.grid.staleCursor)
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/remote-libraries/s1/browse") }.count, 3)
    }

    func testAFailedNextPageKeepsTheCursorAndRetriesThatPage() async {
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders", ["cursor": "next", "items": .array((0..<60).map { ["id": .string("m\($0)"), "type": "movie", "name": .string("Film \($0)")] })])
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders&cursor=next", ["error": "x"], status: 500)
        let page = ShelfModel(client(server), Shelf(["id": "s1", "name": "Films", "provider": "jellyfin", "browseMode": "folders"]), english)
        await page.load().value
        XCTAssertEqual(page.grid.cards.count, 60)
        guard page.grid.cards.count == 60 else { return }
        page.grid.reached(page.grid.cards[59].id)
        await until("the next page failed") { page.grid.moreFailed }
        XCTAssertEqual(page.grid.cards.count, 60)
        XCTAssertTrue(page.grid.hasMore)
        server.on("GET /api/remote-libraries/s1/browse?limit=60&mode=folders&cursor=next", ["items": [["id": "last", "type": "movie", "name": "Last"]]])
        page.grid.retryMore()
        await until("the same cursor is read again") { page.grid.cards.count == 61 }
        XCTAssertFalse(page.grid.moreFailed)
        XCTAssertEqual(server.lines.filter { $0.contains("cursor=next") }.count, 2)
    }

    // Play random

    func testARandomRunPlaysOneVersionAfterAnotherAndEnds() async {
        server.on("POST /api/shuffle", ["id": "run", "item": ["path": "A/One.mkv", "title": "One"], "upcoming": ["title": "Two"]])
        server.on("GET /api/library/title?path=A/One.mkv", ["type": "movie", "id": "tt1"])
        server.on("GET /api/meta/movie/tt1", ["name": "Film One", "poster": "/one.jpg", "background": "/one-wide.jpg"])
        server.on("POST /api/library/source", ["sourceId": "f1", "name": "One.mkv"])
        server.on("POST /api/shuffle/run/next", ["item": ["path": "A/Two.mkv", "title": "Two"]])
        server.on("DELETE /api/shuffle/run", [:])
        server.on("POST /api/progress", ["ok": true])
        let run = Shuffle(client(server), .folder("A"), account: Account([:]), preferences: Preferences(), english)
        let first = await run.start()
        XCTAssertEqual([first?.key, first?.name, run.next?.line], ["file:A/One.mkv", "One", "Two"])
        XCTAssertEqual(first?.kind, "movie")
        XCTAssertEqual(first?.videoId, "tt1")
        XCTAssertEqual(first?.poster, "/one.jpg")
        XCTAssertEqual(first?.start, 0)
        XCTAssertTrue(server.lines.contains("GET /api/library/title?path=A/One.mkv"))
        XCTAssertFalse(server.lines.contains { $0.contains("/api/local-streams") || $0.contains("/api/streams") })
        if let keeper = first?.keeper {
            await keeper.begin("p1", at: 0, now: 0)
            await keeper.tick(20, 100, paused: false, now: 1)
            await keeper.finish()
        } else {
            XCTFail("no keeper")
        }
        XCTAssertEqual(server.bodies("POST /api/progress").last?["shuffle"], true)
        let second = await run.goOn()
        XCTAssertEqual(second?.key, "file:A/Two.mkv")
        XCTAssertNil(run.next)
        server.on("POST /api/shuffle/run/next", ["error": "x"], status: 404)
        let third = await run.goOn()
        XCTAssertNil(third)
        await run.end()
        XCTAssertTrue(server.lines.contains("DELETE /api/shuffle/run"))
    }

    func testALocalShuffleUsesASeriesBindingForSubtitles() async {
        server.on("POST /api/shuffle", ["id": "run", "item": ["path": "A/Show.S01E02.mkv", "title": "Pilot"], "upcoming": [:]])
        server.on("GET /api/library/title?path=A/Show.S01E02.mkv", ["type": "series", "id": "tt5", "videoId": "tt5:1:2"])
        server.on("GET /api/meta/series/tt5", ["name": "Show", "poster": "/show.jpg"])
        server.on("POST /api/library/source", ["sourceId": "f2", "name": "Pilot.mkv"])
        let run = Shuffle(client(server), .folder("A"), account: Account([:]), preferences: Preferences(), english)
        let order = await run.start()
        XCTAssertEqual(order?.key, "file:A/Show.S01E02.mkv")
        XCTAssertEqual(order?.kind, "series")
        XCTAssertEqual(order?.videoId, "tt5:1:2")
        XCTAssertEqual(order?.poster, "/show.jpg")
        XCTAssertEqual(order?.source.path, "A/Show.S01E02.mkv")
    }

    func testARemoteShuffleUsesItsCatalogueSubtitleIdentity() async {
        let remote: JSON = ["libraryId": "L", "itemId": "I"]
        server.on("POST /api/shuffle", ["id": "run", "item": ["remote": remote, "title": "Film"], "upcoming": [:]])
        server.on("GET /api/remote-libraries/L/items/I", ["item": ["id": "I", "type": "movie", "name": "Film", "poster": "/film.jpg", "providerIds": ["imdb": "tt9"]]])
        server.on("GET /api/remote-libraries/L/items/I/state", ["watched": false])
        server.on("GET /api/remote-libraries/L/items/I/sources", ["streams": [stream("s1", kind: "remote", rule: nil, rank: 0, ["remoteItem": remote])]])
        server.on("PATCH /api/remote-libraries/L/items/I/state", ["ok": true])
        let run = Shuffle(client(server), .shelf("L", nil), account: Account([:]), preferences: Preferences(), english)
        let order = await run.start()
        XCTAssertEqual(order?.videoId, "tt9")
        XCTAssertEqual(order?.kind, "movie")
        XCTAssertEqual(order?.poster, "/film.jpg")
        XCTAssertEqual(order?.source.kind, .server)
        if let keeper = order?.keeper {
            await keeper.begin("p2", at: 0, now: 0)
            await keeper.tick(20, 100, paused: false, now: 1)
            await keeper.finish()
        }
        XCTAssertEqual(server.bodies("PATCH /api/remote-libraries/L/items/I/state").last?["shuffle"], .null)
    }

    func testASelectedShuffleItemWithoutAPlayableSourceIsALoadError() async {
        let remote: JSON = ["libraryId": "L", "itemId": "I"]
        server.on("POST /api/shuffle", ["id": "run", "item": ["remote": remote, "title": "Film"], "upcoming": [:]])
        server.on("GET /api/remote-libraries/L/items/I", ["item": ["id": "I", "type": "movie", "name": "Film", "providerIds": ["imdb": "tt9"]]])
        server.on("GET /api/remote-libraries/L/items/I/state", ["watched": false])
        server.on("GET /api/remote-libraries/L/items/I/sources", ["streams": []])
        let run = Shuffle(client(server), .shelf("L", nil), account: Account([:]), preferences: Preferences(), english)
        let order = await run.start()
        XCTAssertNil(order)
        XCTAssertEqual(run.failure, english("media_server_error"))
    }

    func testAnEmptyLibrarySaysSo() async {
        server.on("POST /api/shuffle", ["error": "x"], status: 404)
        let run = Shuffle(client(server), .shelf("s1", nil), account: Account([:]), preferences: Preferences(), english)
        let order = await run.start()
        XCTAssertNil(order)
        XCTAssertEqual(run.failure, english("library_play_random_empty"))
        XCTAssertEqual(server.bodies("POST /api/shuffle"), [["remote": ["libraryId": "s1"]]])
    }

    func testAFolderWithOneFileIsThatFile() async {
        server.on("GET /api/library/browse", ["items": [["kind": "file", "path": "A/One.mkv"]]])
        let one = await Folder("A").onlyFile(client(server))
        XCTAssertEqual(one, .file("A/One.mkv"))
        server.on("GET /api/library/browse", ["items": [["kind": "file", "path": "A/One.mkv"], ["kind": "file", "path": "A/Two.mkv"]]])
        let two = await Folder("A").onlyFile(client(server)), root = await Folder("").onlyFile(client(server))
        XCTAssertEqual(two, .file("A"))
        XCTAssertNil(root)
        server.on("GET /api/library/browse", ["items": [["kind": "file", "path": "A/One.mkv"], ["kind": "folder", "path": "A/Special"]]])
        let mixed = await Folder("A").onlyFile(client(server))
        XCTAssertNil(mixed)
    }

    func testAServerWithoutCataloguesShowsAnEmptyPage() async {
        server.on("GET /api/catalogs", [])
        let page = CatalogueModel(client(server), english)
        await page.load()
        await until("the grid") { page.grid.phase == .ready }
        XCTAssertTrue(page.grid.isEmpty)
        XCTAssertNil(page.current)
    }
}
