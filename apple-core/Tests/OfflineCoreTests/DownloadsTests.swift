import XCTest
@testable import OfflineCore

@MainActor final class DownloadsTests: XCTestCase {
    private let server = FakeServer()

    func testRowsRunInQueueOrderWithTheFailedOnesLast() async {
        server.on("GET /api/libraries", [["id": "a", "name": "Films"]])
        server.on("GET /api/downloads", ["jobs": [
            ["id": "3", "title": "Lost", "status": "failed", "order": 0, "errorKey": "err.sourceHttp", "errorVars": ["status": 404]],
            ["id": "2", "title": "Second", "status": "downloading", "order": 2, "total": 4e9, "received": 1e9, "speed": 1e7, "libraryId": "a"],
            ["id": "1", "title": "First", "status": "waiting", "order": 1, "debridProgress": 41.9],
            ["id": "4", "title": "Later", "status": "queued", "order": 3], ["id": "5", "title": "Done", "status": "completed", "order": 4],
            ["id": "6", "title": "Odd", "status": "failed", "order": 9, "errorKey": "err.new"],
        ]])
        let page = DownloadsModel(client(server), english)
        await page.readLibraries()
        await page.look()
        XCTAssertEqual(page.rows.map(\.title), ["First", "Second", "Lost", "Odd"])
        XCTAssertEqual(page.rows.map(\.percent), [41, 25, nil, nil])
        XCTAssertEqual(page.rows.map(\.tone), [.waiting, .running, .failed, .failed])
        XCTAssertEqual(page.rows.map(page.detail), ["Waiting for Real-Debrid.", "1.0 GB of 4.0 GB · Films", "The source answered with error HTTP 404.", english("tv_downloads_failed_other")])
        XCTAssertEqual(page.rows[1].numbers(english), "10 MB/s · 5 min left")
        XCTAssertEqual([page.speed, String(page.running)], ["↓ 10 MB/s", "2"])
        XCTAssertEqual(page.counts, .init(queued: 1, paused: 0, failed: 2))
    }

    func testTheTimeLeftIsRoundedUp() {
        func left(_ seconds: Double) -> String? { Download(["status": "downloading", "total": .number(seconds), "speed": 1, "received": 0]).left }
        XCTAssertEqual([left(59.2), left(61), left(3601), left(0.1)], ["1 min", "2 min", "1 h 1 min", "1 s"])
        XCTAssertNil(Download(["status": "checking", "total": 10, "speed": 1]).left)
        XCTAssertNil(Download(["status": "downloading", "total": 10, "speed": 0]).left)
    }

    func testOneLostAnswerIsNothingTwoSaySo() async {
        server.on("GET /api/downloads", ["jobs": [["id": "1", "title": "One", "status": "checking"]]])
        let page = DownloadsModel(client(server), english)
        await page.look()
        server.on("GET /api/downloads", ["error": "x"], status: 500)
        await page.look()
        XCTAssertFalse(page.stale)
        await page.look()
        XCTAssertTrue(page.stale)
        XCTAssertEqual(page.rows.count, 1, "the rows stay")
        server.on("GET /api/downloads", ["jobs": []])
        await page.look()
        XCTAssertFalse(page.stale)
        XCTAssertTrue(page.rows.isEmpty)
    }

    func testAQueueThatNeverCameFails() async {
        let page = DownloadsModel(client(server), english)
        await page.look()
        XCTAssertEqual(page.phase, .failed)
    }
}
