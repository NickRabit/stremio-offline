import XCTest

@MainActor final class HomeFocusTests: XCTestCase {
    private let app = XCUIApplication()
    private let remote = XCUIRemote.shared
    private let alpha = (1...8).map { "Alpha \($0)" }
    private let beta = (1...8).map { "Beta \($0)" }
    private var stages: [Stage] = []
    private var stage: Stage!

    private var standard: [Stage.Row] {
        [Stage.Row(id: "recent", title: "A", answer: .films(alpha)),
         Stage.Row(id: "catalog:demo:movie:top", title: "B", answer: .films(beta))]
    }

    override func setUp() async throws { continueAfterFailure = false }

    override func tearDown() async throws {
        app.terminate()
        stages.forEach { $0.close() }
        stages.removeAll()
    }

    @discardableResult
    private func launch(_ rows: [Stage.Row]? = nil, _ configure: (Stage) -> Void = { _ in }) throws -> Stage {
        let next = try Stage()
        next.rows = rows ?? standard
        configure(next)
        stages.append(next)
        stage = next
        app.launchEnvironment = ["ATV_SERVER": next.address, "ATV_COOKIES": "stremio_offline_session=walk"]
        app.launch()
        return next
    }

    private var shown: [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "label != ''")).allElementsBoundByIndex.map { ($0.hasFocus ? "> " : "") + $0.label }
    }

    private var focused: XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch
    }

    private func until(_ what: String, timeout: TimeInterval = 10, line: UInt = #line, _ ready: @escaping () -> Bool) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in ready() }, object: app)
        let result = XCTWaiter().wait(for: [expectation], timeout: timeout)
        XCTAssertEqual(result, .completed, "\(what) among \(shown)", line: line)
    }

    private func stands(on name: String, line: UInt = #line) {
        let element = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 10), "not on \(name) among \(shown)", line: line)
    }

    private func stands(on names: [String], line: UInt = #line) {
        until("not on a film of \(names)", line: line) {
            let element = self.focused
            return element.exists && names.contains { element.label.hasPrefix($0) }
        }
    }

    private func heroSays(_ name: String, line: UInt = #line) {
        until("the hero does not say \(name)", line: line) {
            self.app.staticTexts.matching(NSPredicate(format: "label == %@", name)).allElementsBoundByIndex.contains {
                $0.frame.minY >= 0 && $0.frame.maxY <= 540
            }
        }
    }

    private func opens(_ name: String, line: UInt = #line) {
        let path = "/api/stream-sources/movie/" + Stage.id(of: name)
        let before = stage.count(path)
        XCTAssertEqual(before, 0, "\(name) was asked for before Select among \(shown)", line: line)
        press(.select)
        XCTAssertTrue(stage.waits(for: path, atLeast: before + 1), "\(name) did not open among \(shown)", line: line)
    }

    @discardableResult
    private func onTheRail(line: UInt = #line) -> XCUIElement {
        until("the focus is not on the rail", line: line) {
            let element = self.focused
            return element.exists && element.frame.maxX <= 130
        }
        return focused
    }

    private func comes(_ name: String, line: UInt = #line) {
        let element = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 10), "\(name) is not on screen among \(shown)", line: line)
    }

    private func noCardFocused(line: UInt = #line) {
        let label = focused.exists ? focused.label : ""
        XCTAssertFalse((alpha + beta).contains { label.hasPrefix($0) }, "a card has the focus among \(shown)", line: line)
    }

    private func stays(on name: String, line: UInt = #line) {
        stays("\(name) does not keep the focus", line: line) {
            let element = focused
            return element.exists && element.label.hasPrefix(name)
        }
    }

    private func stays(onTheRail label: String, line: UInt = #line) {
        stays("the rail does not keep \(label)", line: line) {
            let element = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label == %@", label)).firstMatch
            return element.exists && element.frame.maxX <= 130
        }
    }

    private func stays(off names: [String], line: UInt = #line) {
        stays("a Home film takes the focus", line: line) {
            let element = focused
            guard element.exists else { return true }
            return !names.contains { element.label.hasPrefix($0) }
        }
    }

    private func stays(_ what: String, line: UInt = #line, _ remains: () -> Bool) {
        let deadline = Date().addingTimeInterval(1.5)
        while Date() < deadline {
            if !remains() { XCTFail("\(what) among \(shown)", line: line); return }
            Thread.sleep(forTimeInterval: 0.05)
        }
        if !remains() { XCTFail("\(what) among \(shown)", line: line) }
    }

    private func press(_ keys: XCUIRemote.Button...) {
        for key in keys { remote.press(key) }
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
            return element.exists && element.label != first.label && element.frame.maxX <= 130
        }
        let kept = focused.label
        stage.release("rows=recent")
        comes("Alpha 1")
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
            return element.exists && element.label != first.label && element.frame.maxX <= 130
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
        stays(onTheRail: rail.label)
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
        stands(on: alpha.filter { $0 != "Alpha 2" })
    }
}
