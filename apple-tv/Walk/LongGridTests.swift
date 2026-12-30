import XCTest

@MainActor final class LongGridTests: WalkCase {
    private func number(_ label: String) -> Int? {
        guard label.hasPrefix("Film ") else { return nil }
        return Int(label.dropFirst(5).prefix(while: \.isNumber))
    }

    func testAChannelKeyMovesFiveRowsAndAnArrowStillMovesOne() throws {
        try launch(open: "catalog") { stage in
            stage.answer("/api/catalogs") { _ in
                [["type": "movie", "id": "long", "name": "Long", "addonKey": "demo", "addonName": "Demo", "extra": [["name": "skip"]]]]
            }
            stage.answer("/api/catalog") { query in
                let field = query.split(separator: "&").first { $0.hasPrefix("skip=") }
                let skip = field.flatMap { Int($0.dropFirst(5)) } ?? 0
                let range = (skip + 2)..<min(skip + 102, 602)
                return ["metas": range.map { n in
                    ["kind": "discovery", "type": "movie", "id": "tt\(n)", "name": "Film \(n)", "year": "2001",
                     "poster": "/poster/\(n).png", "wide": "/wide/\(n).png"]
                }]
            }
        }
        XCTAssertTrue(stage.waits(for: "/api/catalog"))
        until("the catalogue has no focus") { self.focused.exists && self.focused.frame.maxX > 130 }
        let above = focused.frame

        press(.pageUp)
        stays("Page up leaves the buttons above the cards") { self.focused.exists && self.focused.frame == above }
        press(.pageDown)
        stands(on: "Film 2")
        press(.pageDown, .pageDown)
        stands(on: "Film 62")
        press(.pageUp)
        stands(on: "Film 32")
        press(.pageUp, .pageUp)
        stands(on: "Film 2")
        XCTAssertGreaterThan(focused.frame.minX, 130)

        press(.down)
        stands(on: "Film 8")
        let card = focused.label
        press(.menu)
        onTheRail()
        press(.select)
        stands(on: card)

        XCTAssertEqual(stage.count("skip=100"), 0)
        press(.pageDown, .pageDown, .pageDown)
        stands(on: "Film 98")
        XCTAssertTrue(stage.waits(for: "skip=100"), "the page key did not tell the grid it reached the next page")

        guard let start = number(focused.label) else {
            XCTFail("no film has the focus among \(shown)")
            return
        }
        remote.press(.down, forDuration: 2)
        until("holding Down did not pass five rows") {
            self.number(self.focused.label).map { $0 > start + 30 } ?? false
        }
    }
}
