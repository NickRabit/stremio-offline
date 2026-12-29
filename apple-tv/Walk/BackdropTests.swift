import XCTest

@MainActor final class BackdropTests: WalkCase {
    private func wideNumbers() -> [Int] {
        stage.asked("/wide/").compactMap { target in
            guard let name = target.split(separator: "/").last else { return nil }
            return Int(name.dropLast(".png".count))
        }
    }

    func testTheBackdropWaitsForTheCardInFocus() throws {
        try launch {
            $0.answer("/api/home") { query in
                if query == "rows=" { return ["order": [["id": "recent", "title": "Recent"]]] }
                let films: [[String: Any]] = (1...20).map { number in
                    ["kind": "discovery", "type": "movie", "id": "tt\(number)", "name": "Film \(number)", "year": "2001",
                     "poster": "/poster/\(number).png", "wide": "/wide/\(number).png"]
                }
                return ["rows": ["recent": ["items": films, "hasMore": false]]]
            }
        }
        heroSays("Film 1")
        XCTAssertTrue(stage.waits(for: "/wide/1.png"))

        for _ in 0..<10 { remote.press(.right) }
        heroSays("Film 11")
        XCTAssertTrue(stage.waits(for: "/wide/11.png"))
        let requested = wideNumbers()
        XCTAssertLessThanOrEqual(requested.count, 3)
        XCTAssertEqual(requested.last, 11, "the last backdrop is not the card in focus")

        let before = stage.count("/wide/")
        for _ in 0..<10 { remote.press(.left) }
        heroSays("Film 1")
        stays("a known backdrop was asked for again") { self.stage.count("/wide/") == before }
    }

    func testWhatARefreshChangesOnTheCardInFocusShows() throws {
        try launch {
            $0.answer("/api/home") { query in
                if query == "rows=" { return ["order": [["id": "recent", "title": "Recent"]]] }
                return ["rows": ["recent": ["items": [["kind": "discovery", "type": "movie", "id": "tt1", "name": "Old name", "wide": "/wide/1.png"]]]]]
            }
            $0.answer("/api/meta/movie/tt1") { _ in ["id": "tt1", "type": "movie", "name": "A film"] }
        }
        heroSays("Old name")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/stream-sources/movie/tt1"))
        stage.answer("/api/home") { query in
            if query == "rows=" { return ["order": [["id": "recent", "title": "Recent"]]] }
            return ["rows": ["recent": ["items": [["kind": "discovery", "type": "movie", "id": "tt1", "name": "New name", "wide": "/wide/2.png"]]]]]
        }
        press(.menu)
        heroSays("New name")
        XCTAssertTrue(stage.waits(for: "/wide/2.png"))
    }
}
