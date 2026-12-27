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
