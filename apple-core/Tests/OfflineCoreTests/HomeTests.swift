import XCTest
@testable import OfflineCore

@MainActor final class HomeTests: XCTestCase {
    private let server = FakeServer()
    private func home(_ account: JSON = [:]) -> HomeModel { HomeModel(client(server), Account(account), english, pause: { _ in try await Task.sleep(for: .milliseconds(2)) }) }
    private func film(_ id: String) -> JSON { ["kind": "discovery", "type": "movie", "id": .string(id), "name": .string("Film " + id), "year": "2001"] }
    private func order(_ ids: String...) { server.on("GET /api/home?rows=", ["order": .array(ids.map { ["id": .string($0), "title": .string("Popular")] })]) }

    func testRowsComeInTheServersOrderAndCataloguesWait() async {
        order("confirm", "resume", "catalog:a:movie:x", "catalog:a:series:x", "catalog:b:movie:y", "catalog:b:movie:z")
        server.on("GET /api/home?rows=resume", ["rows": ["resume": ["items": [["kind": "resume-file", "key": "file:A.mkv", "path": "A.mkv", "title": "A", "progress": ["position": 50, "duration": 100]]]]]])
        server.on("GET /api/home?rows=catalog:a:movie:x,catalog:a:series:x", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")], "hasMore": true], "catalog:a:series:x": ["items": []]]])
        server.on("GET /api/home?rows=catalog:b:movie:y,catalog:b:movie:z", ["rows": ["catalog:b:movie:y": ["items": [film("tt2")]], "catalog:b:movie:z": ["status": "error"]]])
        let page = home()
        await page.load().value
        XCTAssertEqual(page.rows.map(\.id), ["resume", "catalog:a:movie:x", "catalog:b:movie:y", "catalog:b:movie:z"], "an empty row is not drawn")
        XCTAssertEqual(page.rows.map(\.state), [.ready, .ready, .waiting, .waiting])
        XCTAssertEqual(page.rows[0].title, english("home_continue"))
        XCTAssertEqual(page.rows[0].cards.first?.progress, 0.5)
        XCTAssertEqual(page.rows[1].title, "Popular (\(english("catalog_type_movie")))")
        XCTAssertEqual(page.whole(page.rows[1]), .catalogue(addon: "a", kind: "movie", id: "x"))
        page.reached("catalog:a:movie:x")
        await until("near rows") { page.rows.last?.state == .failed }
        XCTAssertEqual(page.rows.map(\.state), [.ready, .ready, .ready, .failed])
    }

    func testAFailedRefreshKeepsTheCards() async {
        order("recent")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        let page = home()
        await page.load().value
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["status": "error"]]])
        await page.load().value
        XCTAssertEqual(page.rows.first?.cards.map(\.name), ["A"])
        XCTAssertEqual(page.phase, .ready)
    }

    func testACatalogueAskedAboutMeanwhileIsNotAskedAboutTwice() async {
        order("catalog:a:movie:x", "recent")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        server.on("GET /api/home?rows=catalog:a:movie:x", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]]]])
        server.hold("GET /api/home?rows=recent")
        let page = home(), loading = page.load()
        await until("own rows asked") { server.lines.contains("GET /api/home?rows=recent") }
        page.reached("catalog:a:movie:x")
        await until("the catalogue") { page.rows.first?.state == .ready }
        server.release("GET /api/home?rows=recent")
        await loading.value
        XCTAssertEqual(server.lines.filter { $0 == "GET /api/home?rows=catalog:a:movie:x" }.count, 1)
        XCTAssertEqual(page.rows.map(\.state), [.ready, .ready])
    }

    func testACatalogueReachedDuringARefreshIsNotAskedAboutTwice() async {
        order("recent", "catalog:a:movie:x", "catalog:a:movie:y", "catalog:a:movie:z")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        server.on("GET /api/home?rows=catalog:a:movie:x,catalog:a:movie:y", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]], "catalog:a:movie:y": ["items": [film("tt2")]]]])
        server.on("GET /api/home?rows=catalog:a:movie:z", ["rows": ["catalog:a:movie:z": ["items": [film("tt3")]]]])
        let page = home()
        await page.load().value
        XCTAssertEqual(page.rows.last?.state, .waiting)
        server.hold("GET /api/home?rows=")
        let again = page.load()
        page.reached("catalog:a:movie:z")
        await until("the last catalogue") { page.rows.last?.state == .ready }
        server.forgetLog()
        server.release("GET /api/home?rows=")
        await again.value
        XCTAssertFalse(server.lines.contains { $0.contains("movie:z") }, "\(server.lines)")
        XCTAssertTrue(server.lines.contains("GET /api/home?rows=catalog:a:movie:x,catalog:a:movie:y"), "\(server.lines)")
    }

    func testARowWhoseQuestionWasDroppedFailsWithTheRefresh() async {
        order("recent", "catalog:a:movie:x")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        server.on("GET /api/home?rows=catalog:a:movie:x", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]]]])
        server.hold("GET /api/home?rows=catalog:a:movie:x")
        let page = home(), first = page.load()
        await until("the catalogue asked") { server.lines.contains("GET /api/home?rows=catalog:a:movie:x") }
        server.on("GET /api/home?rows=", ["error": "down"], status: 500)
        let again = page.load()
        await again.value
        await first.value
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.rows.map(\.state), [.ready, .failed])
        XCTAssertEqual(HomeModel.landing(page.rows, left: "catalog:a:movie:x", memory: RowMemory()), .retry(row: "catalog:a:movie:x"))
    }

    func testAQuestionDroppedBeforeItWasSentFailsToo() async {
        order("recent", "catalog:a:movie:x", "catalog:a:movie:y", "catalog:a:movie:z")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        let page = home()
        await page.load().value
        server.on("GET /api/home?rows=", ["error": "down"], status: 500)
        page.reached("catalog:a:movie:z")
        await page.load().value
        XCTAssertEqual(page.rows.last?.state, .failed)
    }

    func testARowReachedAsTheOwnRowsComeIsNotAskedAboutTwice() async {
        order("catalog:a:movie:x", "recent")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        server.on("GET /api/home?rows=catalog:a:movie:x", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]]]])
        server.hold("GET /api/home?rows=recent")
        let page = home(), loading = page.load()
        await until("own rows asked") { server.lines.contains("GET /api/home?rows=recent") }
        server.release("GET /api/home?rows=recent")
        // The answer is in, and only then does the focus come, before anything else gets its turn.
        usleep(50_000)
        page.reached("catalog:a:movie:x")
        await loading.value
        await until("the catalogue") { page.rows.first?.state == .ready }
        XCTAssertEqual(server.lines.filter { $0 == "GET /api/home?rows=catalog:a:movie:x" }.count, 1)
    }

    func testAnAnswerThatWasOnItsWayDoesNotOpenARefusedHome() async {
        order("recent", "catalog:a:movie:x", "catalog:a:movie:y", "catalog:a:movie:z")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        server.on("GET /api/home?rows=catalog:a:movie:x,catalog:a:movie:y", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]], "catalog:a:movie:y": ["items": [film("tt2")]]]])
        server.on("GET /api/home?rows=catalog:a:movie:z", ["rows": ["catalog:a:movie:z": ["items": [film("tt3")]]]])
        let page = home()
        await page.load().value
        server.hold("GET /api/home?rows=")
        server.hold("GET /api/home?rows=catalog:a:movie:z")
        server.on("GET /api/home?rows=", ["error": "refused"], status: 403)
        let again = page.load()
        page.reached("catalog:a:movie:z")
        await until("the last catalogue asked") { server.lines.contains("GET /api/home?rows=catalog:a:movie:z") }
        server.release("GET /api/home?rows=")
        await again.value
        server.release("GET /api/home?rows=catalog:a:movie:z")
        try? await Task.sleep(for: .milliseconds(60))
        XCTAssertEqual(page.phase, .failed(english("tv_home_unavailable")))
        order("recent", "catalog:a:movie:x", "catalog:a:movie:y", "catalog:a:movie:z")
        server.on("GET /api/home?rows=catalog:a:movie:x,catalog:a:movie:y,catalog:a:movie:z", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]], "catalog:a:movie:y": ["items": [film("tt2")]], "catalog:a:movie:z": ["items": [film("tt3")]]]])
        await page.startOver().value
        XCTAssertEqual(page.phase, .ready)
        XCTAssertEqual(page.rows.map(\.state), [.ready, .ready, .ready, .ready])
    }

    func testARefusalOfAnOlderQuestionIsNotTheAnswerToTheNewOne() async {
        order("recent")
        server.on("GET /api/home?rows=recent", ["rows": ["recent": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        let page = home()
        server.on("GET /api/home?rows=") { _ in
            // On its way already, so that nothing can stop it any more.
            usleep(100_000)
            return Reply(status: 403, body: Data(#"{"error":"refused"}"#.utf8))
        }
        let old = page.load()
        await until("the older question") { server.lines.contains("GET /api/home?rows=") }
        try? await Task.sleep(for: .milliseconds(20))
        order("recent")
        await page.load().value
        await old.value
        XCTAssertEqual(page.phase, .ready)
    }

    func testLoadingAgainAfterAFailureShowsThatItIsLoading() async {
        let page = home()
        await page.load().value
        XCTAssertEqual(page.phase, .failed(english("tv_home_unavailable")))
        order("resume")
        server.on("GET /api/home?rows=resume", ["rows": ["resume": ["items": [["kind": "recent", "path": "A.mkv", "title": "A"]]]]])
        let again = page.startOver()
        XCTAssertEqual(page.phase, .loading)
        await again.value
        XCTAssertEqual(page.rows.first?.cards.map(\.name), ["A"])
    }

    func testWithoutAnythingItSaysSo() async {
        order("resume")
        server.on("GET /api/home?rows=resume", ["rows": [:]])
        let page = home()
        await page.load().value
        XCTAssertEqual(page.phase, .empty)
        let broken = HomeModel(client(FakeServer()), Account([:]), english)
        await broken.load().value
        XCTAssertEqual(broken.phase, .failed(english("tv_home_unavailable")))
    }

    func testDescribesOnlyTheCardTheFocusRestsOn() async {
        server.on("GET /api/meta/movie/tt2", ["description": "Second", "genres": ["Drama"]])
        let page = home(), one = Card(film("tt1"), english), two = Card(film("tt2"), english)!
        page.describe(one)
        page.describe(two)
        await until("description") { !page.aboutLoading }
        XCTAssertEqual(page.description(two), "Second")
        XCTAssertEqual(page.facts(two), "2001 · Drama")
        XCTAssertFalse(server.lines.contains("GET /api/meta/movie/tt1"))
    }

    func testAChildWithoutTheCatalogueIsNotLedThere() async {
        order("catalog:a:movie:x")
        server.on("GET /api/home?rows=catalog:a:movie:x", ["rows": ["catalog:a:movie:x": ["items": [film("tt1")]]]])
        let page = home(["child": true])
        await page.load().value
        XCTAssertNil(page.whole(page.rows[0]))
        XCTAssertEqual(Account(["child": true]).sections, [.search, .home, .library])
        XCTAssertEqual(Account(["child": true, "catalogue": true]).sections, [.search, .home, .catalog, .library])
    }

    func testARowRemembersItsCardOrItsPlace() {
        var memory = RowMemory()
        XCTAssertEqual(memory.card("resume", of: ["a", "b", "c"]), "a")
        memory.stands("resume", on: "b", of: ["a", "b", "c"])
        XCTAssertEqual(memory.card("resume", of: ["x", "a", "b"]), "b")
        XCTAssertEqual(memory.card("resume", of: ["a", "c"]), "c", "the card that took its place")
        XCTAssertEqual(memory.card("resume", of: ["a"]), "a")
        XCTAssertNil(memory.card("resume", of: []))
        XCTAssertEqual(memory.card("other", of: ["q"]), "q")
        memory.stands("resume", on: "retry", of: ["a"])
        XCTAssertEqual(memory.card("resume", of: ["a", "b"]), "b", "a button above the cards is no place in the row")
        memory.forget("resume")
        XCTAssertEqual(memory.card("resume", of: ["a", "b"]), "a")
    }

    private func landingRow(_ id: String, _ state: HomeModel.Row.State, _ cards: [String] = [], partial: Bool = false) -> HomeModel.Row {
        var row = HomeModel.Row(id: id, name: id, state: state)
        row.cards = cards.compactMap { Card(film($0), english) }
        row.partial = partial
        return row
    }

    func testLandingKeepsTheCardLeftInTheLastRow() {
        var memory = RowMemory()
        let ids = ["tt1", "tt2", "tt3"].compactMap { Card(film($0), english)?.id }
        memory.stands("recent", on: ids[1], of: ids)
        let rows = [landingRow("recent", .ready, ["tt1", "tt2", "tt3"]), landingRow("other", .ready, ["tt4"])]
        XCTAssertEqual(HomeModel.landing(rows, left: "recent", memory: memory), .card(row: "recent", card: ids[1]))
    }

    func testLandingKeepsShowAllInTheLastRow() {
        let ids = ["tt1", "tt2"].compactMap { Card(film($0), english)?.id }
        var memory = RowMemory()
        memory.stands("recent", on: "all", of: ids + ["all"])
        let rows = [landingRow("recent", .ready, ["tt1", "tt2"])]
        let landing = HomeModel.landing(rows, left: "recent", memory: memory) { $0.cards.map(\.id) + ["all"] }
        XCTAssertEqual(landing, .card(row: "recent", card: "all"))
    }

    func testLandingReturnsToTheLastRowsRetryWaitOrQuestion() {
        var memory = RowMemory()
        memory.stands("recent", on: "tt2", of: ["tt1", "tt2"])
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .failed)], left: "recent", memory: memory), .retry(row: "recent"))
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .loading)], left: "recent", memory: memory), .wait(ask: nil))
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .waiting)], left: "recent", memory: memory), .wait(ask: "recent"))
    }

    func testLandingWorksDownFromTheTop() {
        let memory = RowMemory()
        let one = Card(film("tt1"), english)!.id
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .loading), landingRow("other", .ready, ["tt1"])], left: nil, memory: memory), .wait(ask: nil))
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .waiting), landingRow("other", .ready, ["tt1"])], left: nil, memory: memory), .wait(ask: "recent"))
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .ready, ["tt1", "tt2"])], left: nil, memory: memory), .card(row: "recent", card: one))
        XCTAssertEqual(HomeModel.landing([landingRow("recent", .ready, ["tt1", "tt2"])], left: "gone", memory: memory), .card(row: "recent", card: one))
        XCTAssertEqual(HomeModel.landing([landingRow("partial", .ready, ["tt1"], partial: true)], left: nil, memory: memory), .card(row: "partial", card: one))
    }

    func testLandingPassesFailedRowsAndFallsBackToTheirRetry() {
        let memory = RowMemory()
        let one = Card(film("tt1"), english)!.id
        let failed = landingRow("failed", .failed), other = landingRow("other", .ready, ["tt1"])
        XCTAssertEqual(HomeModel.landing([failed, other], left: nil, memory: memory), .card(row: "other", card: one))
        XCTAssertEqual(HomeModel.landing([failed, landingRow("loading", .loading)], left: nil, memory: memory), .wait(ask: nil))
        XCTAssertEqual(HomeModel.landing([failed, landingRow("waiting", .waiting)], left: nil, memory: memory), .wait(ask: "waiting"))
        XCTAssertEqual(HomeModel.landing([failed, landingRow("failed-again", .failed)], left: nil, memory: memory), .retry(row: "failed"))
        XCTAssertEqual(HomeModel.landing([], left: nil, memory: memory), .wait(ask: nil))
    }

    func testTheCardThatTookThePlaceGetsTheFocus() {
        XCTAssertEqual(standIn(for: "b", ["a", "b", "c"], ["a", "c"]), "c")
        XCTAssertEqual(standIn(for: "c", ["a", "b", "c"], ["a", "b"]), "b")
        XCTAssertNil(standIn(for: "a", ["a"], []))
    }

    func testTheRailLearnsOfRunningDownloads() async throws {
        server.on("GET /api/downloads?active=1", ["jobs": [["status": "paused"], ["status": "waiting"]]])
        let running = try await client(server).isDownloading()
        XCTAssertTrue(running)
        server.on("GET /api/downloads?active=1", ["jobs": [["status": "paused"], ["status": "failed"]]])
        let resting = try await client(server).isDownloading()
        XCTAssertFalse(resting)
    }
}
