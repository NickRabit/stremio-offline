import XCTest

@MainActor final class EmptyListTests: WalkCase {
    private func focusedButton(line: UInt = #line) -> XCUIElement {
        until("no button has the focus", line: line) {
            let button = self.app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
            return button.exists && button.frame.minX > 130
        }
        return app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
    }

    private func onAPage(line: UInt = #line) {
        until("the focus did not enter the page", line: line) {
            self.focused.exists && self.focused.frame.maxX > 130
        }
    }

    func testAnEmptyFavouritesButtonReturnsFromTheCatalogue() throws {
        try launch(open: "favorites") {
            $0.answer("/api/favorites") { _ in ["items": [], "total": 0] }
            $0.answer("/api/catalogs") { _ in [] }
        }
        let button = focusedButton()
        XCTAssertEqual(button.label, "Catalog")

        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/catalogs"))
        onAPage()

        let reads = stage.count("/api/favorites")
        press(.menu)
        XCTAssertTrue(stage.waits(for: "/api/favorites", atLeast: reads + 1))
        XCTAssertEqual(focusedButton().label, "Catalog")

        press(.menu)
        onTheRail()
    }

    func testAFailedFavouritesButtonAsksForFavouritesAgain() throws {
        try launch(open: "favorites") {
            $0.answer("/api/favorites") { _ in Stage.broken }
        }
        let button = focusedButton()
        XCTAssertTrue(button.exists)
        let reads = stage.count("/api/favorites"), catalogues = stage.count("/api/catalogs")

        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/favorites", atLeast: reads + 1))
        XCTAssertEqual(stage.count("/api/catalogs"), catalogues)
    }

    func testFilmsWithNothingDoNotOfferTheCatalogueBelowTheFilters() throws {
        try launch(open: "favorites") {
            $0.answer("/api/favorites") { query in
                query.contains("filter=movies") ? ["items": [], "total": 0] : ["items": [["kind": "catalog", "type": "movie", "id": "tt1", "name": "Film"]], "total": 1]
            }
        }
        onAPage()
        press(.up)
        stands(on: "Films")
        press(.select)
        XCTAssertTrue(stage.waits(for: "filter=movies&limit=60&skip=0"))
        until("the films are still on screen") { self.stage.count("filter=movies") == 1 && !self.shown.contains("Film") }
        let filter = focused.frame
        press(.down)
        stays("Down leaves the filters") { self.focused.exists && self.focused.frame == filter }
        XCTAssertEqual(stage.count("/api/catalogs"), 0)
    }

    func testAnEmptyOwnListReturnsToTheSameListAndThenTheLists() throws {
        try launch(open: "lists") {
            $0.answer("/api/lists") { _ in
                ["available": true, "lists": [["id": "empty", "name": "Empty list", "own": true, "count": 0]]]
            }
            $0.answer("/api/lists/empty") { _ in
                ["list": ["name": "Empty list", "pinned": false, "count": 0], "items": [], "total": 0]
            }
            $0.answer("/api/catalogs") { _ in [] }
        }
        stands(on: "Empty list")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/lists/empty"))
        XCTAssertEqual(focusedButton().label, "Catalog")

        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/catalogs"))
        onAPage()

        let reads = stage.count("/api/lists/empty")
        press(.menu)
        XCTAssertTrue(stage.waits(for: "/api/lists/empty", atLeast: reads + 1))
        XCTAssertEqual(focusedButton().label, "Catalog")

        press(.menu)
        stands(on: "Empty list")
        XCTAssertGreaterThan(focused.frame.minX, 130)
    }

    func testChoosingAnotherRailPageForgetsTheCatalogueReturn() throws {
        try launch(open: "favorites") {
            $0.answer("/api/favorites") { _ in ["items": [], "total": 0] }
            $0.answer("/api/lists") { _ in ["available": true, "lists": [["id": "one", "name": "One", "own": true, "count": 1]]] }
            $0.answer("/api/catalogs") { _ in [] }
        }
        XCTAssertEqual(focusedButton().label, "Catalog")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/catalogs"))
        onAPage()

        press(.menu)
        XCTAssertTrue(stage.waits(for: "/api/favorites", atLeast: 2))
        XCTAssertEqual(focusedButton().label, "Catalog")
        press(.menu)
        onTheRail()

        press(.down)
        stands(on: "Lists")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/lists"))
        onAPage()
        press(.menu)
        onTheRail()
        for _ in 0..<4 { press(.up) }
        stands(on: "Catalog")
        press(.select)
        onAPage()

        press(.menu)
        XCTAssertEqual(onTheRail(), "Catalog")
    }
}
