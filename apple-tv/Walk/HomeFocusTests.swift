import XCTest

@MainActor final class HomeFocusTests: WalkCase {
    private let alpha = (1...8).map { "Alpha \($0)" }
    private let beta = (1...8).map { "Beta \($0)" }

    private var standard: [Stage.Row] {
        [Stage.Row(id: "recent", title: "A", answer: .films(alpha)),
         Stage.Row(id: "catalog:demo:movie:top", title: "B", answer: .films(beta))]
    }
    override var launchRows: [Stage.Row] { standard }

    private func opens(_ name: String, line: UInt = #line) {
        let path = "/api/stream-sources/movie/" + Stage.id(of: name)
        let before = stage.count(path)
        XCTAssertEqual(before, 0, "\(name) was asked for before Select among \(shown)", line: line)
        press(.select)
        XCTAssertTrue(stage.waits(for: path, atLeast: before + 1), "\(name) did not open among \(shown)", line: line)
    }

    private func comes(_ name: String, line: UInt = #line) {
        let element = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 10), "\(name) is not on screen among \(shown)", line: line)
    }

    private func noCardFocused(line: UInt = #line) {
        let label = focused.exists ? focused.label : ""
        XCTAssertFalse((alpha + beta).contains { label.hasPrefix($0) }, "a card has the focus among \(shown)", line: line)
    }

    func testOpensOnTheFirstCard() throws {
        for attempt in 0..<4 {
            if attempt > 0 { app.terminate() }
            try launch()
            stands(on: "Alpha 1")
            heroSays("Alpha 1")
            opens("Alpha 1")
        }
    }

    func testOpensOnTheFirstCardThatComesLate() throws {
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        noCardFocused()
        stage.release("rows=recent")
        stands(on: "Alpha 1")
        heroSays("Alpha 1")
        opens("Alpha 1")
    }

    func testOrderThatComesLate() throws {
        // A trailing $ anchors the match; plain "rows=" is also part of "rows=recent".
        try launch { $0.hold("/api/home?rows=$") }
        XCTAssertTrue(stage.waits(for: "/api/home?rows=$"), "Home was not asked for its order")
        noCardFocused()
        stage.release("/api/home?rows=$")
        stands(on: "Alpha 1")
        heroSays("Alpha 1")
        opens("Alpha 1")
    }

    func testAMoveToTheRailIsKept() throws {
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        press(.menu)
        let first = onTheRail()
        press(.down)
        until("Down did not move the rail") {
            let element = self.focused
            return element.exists && element.label != first && element.frame.maxX <= 130
        }
        let kept = focused.label
        stage.release("rows=recent")
        comes("Alpha 1")
        stays(onTheRail: kept)
    }

    func testAFailureThatComesLateLeavesTheFocusOnTheRail() throws {
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        press(.menu)
        let first = onTheRail()
        press(.down)
        until("Down did not move the rail") {
            let element = self.focused
            return element.exists && element.label != first && element.frame.maxX <= 130
        }
        let kept = focused.label
        stage.homeWorks = false
        stage.release("rows=recent")
        comes("Try again")
        stays(onTheRail: kept)
    }

    func testAnotherPageKeepsTheFocus() throws {
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        press(.menu)
        let first = onTheRail()
        press(.down)
        until("Down did not move the rail") {
            let element = self.focused
            return element.exists && element.label != first && element.frame.maxX <= 130
        }
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/catalogs"), "the catalogue page did not open")
        stage.release("rows=recent")
        stays(off: alpha + beta)
    }

    func testAnEmptyFirstRowIsPassedOver() throws {
        var rows = standard
        rows[0].answer = .empty
        try launch(rows)
        stands(on: "Beta 1")
        heroSays("Beta 1")
    }

    func testABrokenFirstRowDoesNotKeepTheFocus() throws {
        var rows = standard
        rows[0].answer = .broken
        try launch(rows)
        stands(on: "Beta 1")
        heroSays("Beta 1")
    }

    func testNothingAtAll() throws {
        var rows = standard
        rows[0].answer = .empty
        rows[1].answer = .empty
        try launch(rows)
        let rail = onTheRail()
        stays(onTheRail: rail)
        stage.rows = standard
        press(.select)
        stands(on: "Alpha 1")
    }

    func testBrokenHome() throws {
        try launch { $0.homeWorks = false }
        let button = app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10), "no button has the focus among \(shown)")
        XCTAssertGreaterThan(button.frame.minX, 130, "the focused button is on the rail among \(shown)")
        stage.homeWorks = true
        press(.select)
        stands(on: "Alpha 1")
        heroSays("Alpha 1")
        opens("Alpha 1")
    }

    func testAHomeThatKeepsFailingLetsGo() throws {
        // The order comes, the rows under it do not.
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        stage.homeWorks = false
        stage.release("rows=recent")
        let button = app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10) && button.frame.minX > 130, "no retry button has the focus among \(shown)")
        let reads = stage.count("/api/home?rows=$")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/home?rows=$", atLeast: reads + 1), "Home was not read again")
        until("the retry button is not back") { button.exists && button.frame.minX > 130 }
        press(.menu)
        onTheRail()
        stage.homeWorks = true
        press(.select)
        stands(on: "Alpha 1")
        heroSays("Alpha 1")
    }

    func testARefusedRefreshLeadsToTheButton() throws {
        try launch()
        stands(on: "Alpha 1")
        press(.right)
        stands(on: "Alpha 2")
        press(.menu)
        onTheRail()
        stage.hold("/api/home?rows=$")
        press(.select)
        stands(on: "Alpha 2")
        stage.homeRefuses = true
        stage.release("/api/home?rows=$")
        stands(on: "Try again")
        stays(on: "Try again")
        press(.menu)
        stays(onTheRail: onTheRail())
        press(.right)
        stands(on: "Try again")
        stage.homeRefuses = false
        press(.select)
        stands(on: "Alpha 2")
        heroSays("Alpha 2")
    }

    func testTwoFailedRowsLeadToRetryAndThenTheFirstFilm() throws {
        var rows = standard
        rows[0].answer = .broken
        rows[1].answer = .broken
        try launch(rows)
        let button = app.buttons.matching(NSPredicate(format: "hasFocus == true")).firstMatch
        XCTAssertTrue(button.waitForExistence(timeout: 10), "no retry button has the focus among \(shown)")
        XCTAssertGreaterThan(button.frame.minX, 130, "the focused retry button is on the rail among \(shown)")
        stage.rows = standard
        press(.select)
        stands(on: "Alpha 1")
        heroSays("Alpha 1")
    }

    func testMenuReachesTheRailWhileTheFirstAnswerIsHeld() throws {
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        until("the waiting place does not have the focus") {
            let element = self.focused
            return element.exists && element.label.isEmpty && element.frame.maxX > 130
        }
        press(.menu)
        onTheRail()
        XCTAssertEqual(app.state, .runningForeground)
    }

    func testMenuInTheMomentTheFirstCardComes() throws {
        for late in stride(from: 0, through: 0.35, by: 0.05) {
            try launch { $0.hold("rows=recent") }
            XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
            until("the waiting place does not have the focus") { self.focused.exists && self.focused.frame.maxX > 130 }
            let stage = stage!
            DispatchQueue.global().asyncAfter(deadline: .now() + late) { stage.release("rows=recent") }
            press(.menu)
            comes("Alpha 1")
            stays("Menu was lost with the card \(late) s after it") { self.focused.exists && self.focused.frame.maxX <= 130 }
            app.terminate()
        }
    }

    func testMenuInTheMomentHomeFails() throws {
        for late in stride(from: 0, through: 0.35, by: 0.05) {
            try launch { $0.hold("rows=recent") }
            XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
            until("the waiting place does not have the focus") { self.focused.exists && self.focused.frame.maxX > 130 }
            stage.homeWorks = false
            let stage = stage!
            DispatchQueue.global().asyncAfter(deadline: .now() + late) { stage.release("rows=recent") }
            press(.menu)
            comes("Try again")
            stays("Menu was lost with the failure \(late) s after it") { self.focused.exists && self.focused.frame.maxX <= 130 }
            app.terminate()
        }
    }

    func testTheFilmOpenedFromTheSecondCardIsReplacedAfterItsReturn() throws {
        // The new row may come just before the system gives the focus back.
        for late in stride(from: 0.04, through: 0.13, by: 0.03) {
            try launch()
            stands(on: "Alpha 1")
            press(.right)
            stands(on: "Alpha 2")
            opens("Alpha 2")
            var rows = stage.rows
            rows[0].answer = .films(alpha.filter { $0 != "Alpha 2" })
            stage.rows = rows
            Thread.sleep(forTimeInterval: late)
            press(.menu)
            stands(on: "Alpha 3")
            heroSays("Alpha 3")
            stays(on: "Alpha 3")
            app.terminate()
        }
    }

    func testTheWaitingPlaceKeepsItsFocusAndDoesNotOpenAnything() throws {
        try launch { $0.hold("rows=recent") }
        XCTAssertTrue(stage.waits(for: "rows=recent"), "Home was not asked for the first row")
        until("the waiting place does not have the focus") {
            let element = self.focused
            return element.exists && element.label.isEmpty && element.frame.maxX > 130
        }
        let waiting = focused.frame
        press(.down)
        stays("Down changed the waiting place") { self.focused.exists && self.focused.frame == waiting }
        press(.right)
        stays("Right changed the waiting place") { self.focused.exists && self.focused.frame == waiting }
        press(.select)
        stays("Select changed the waiting place") { self.focused.exists && self.focused.frame == waiting }
        XCTAssertEqual(app.state, .runningForeground)
        XCTAssertEqual(stage.count("/api/stream-sources/movie/"), 0)
    }

    func testBackFromATitle() throws {
        try launch()
        stands(on: "Alpha 1")
        press(.right)
        stands(on: "Alpha 2")
        press(.right)
        stands(on: "Alpha 3")
        opens("Alpha 3")
        let reads = stage.count("/api/home?rows=recent")
        press(.menu)
        XCTAssertTrue(stage.waits(for: "/api/home?rows=recent", atLeast: reads + 1), "returning did not read Home again")
        stands(on: "Alpha 3")
        heroSays("Alpha 3")
        stays(on: "Alpha 3")
    }

    func testReturnThroughTheRail() throws {
        try launch()
        stands(on: "Alpha 1")
        press(.right)
        stands(on: "Alpha 2")
        press(.menu)
        onTheRail()
        var rows = stage.rows
        rows[0].answer = .films(["Alpha 0"] + alpha)
        stage.rows = rows
        let reads = stage.count("/api/home?rows=recent")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/home?rows=recent", atLeast: reads + 1), "the rail did not read Home again")
        stands(on: "Alpha 2")
        stays(on: "Alpha 2")
    }

    func testEachRowKeepsItsCard() throws {
        try launch(standard + [Stage.Row(id: "catalog:demo:movie:new", title: "C", answer: .films((1...8).map { "Gamma \($0)" }))])
        stands(on: "Alpha 1")
        press(.right, .right, .right)
        stands(on: "Alpha 4")
        press(.down)
        stands(on: beta)
        let below = focused.label
        press(.up)
        stands(on: "Alpha 4")
        for _ in 0..<3 {
            press(.down, .down, .up, .up)
            stands(on: "Alpha 4")
            heroSays("Alpha 4")
        }
        press(.down)
        stands(on: below)
    }

    func testDownIntoARowThatIsStillLoading() throws {
        try launch { $0.hold("rows=catalog") }
        stands(on: "Alpha 1")
        press(.down)
        until("Down did not leave the first row") { !self.focused.exists || !self.focused.label.hasPrefix("Alpha") }
        press(.up)
        stands(on: "Alpha 1")
        press(.down)
        stage.release("rows=catalog")
        stands(on: beta)
        heroSays("Beta 1")
    }

    func testTheRowInFocusGoesFarDownThePage() throws {
        let many = (0..<10).map { row in Stage.Row(id: "catalog:demo:movie:r\(row)", title: "R\(row)", answer: .films((1...8).map { "Row \(row) film \($0)" })) }
        try launch(many)
        stands(on: "Row 0 film 1")
        for row in 1...8 {
            press(.down)
            stands(on: "Row \(row) film 1")
        }
        press(.menu)
        onTheRail()
        stage.rows = many.filter { !$0.id.hasSuffix("r8") }
        press(.select)
        stands(on: "Row 0 film 1")
        heroSays("Row 0 film 1")
    }

    func testRefreshThatDropsTheCard() throws {
        try launch()
        stands(on: "Alpha 1")
        press(.right)
        stands(on: "Alpha 2")
        press(.menu)
        onTheRail()
        var rows = stage.rows
        rows[0].answer = .films(alpha.filter { $0 != "Alpha 2" })
        stage.rows = rows
        let reads = stage.count("/api/home?rows=recent")
        press(.select)
        XCTAssertTrue(stage.waits(for: "/api/home?rows=recent", atLeast: reads + 1), "the rail did not read Home again")
        stands(on: "Alpha 3")
        heroSays("Alpha 3")
        stays(on: "Alpha 3")
    }
}
