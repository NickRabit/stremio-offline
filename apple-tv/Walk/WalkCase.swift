import XCTest

@MainActor class WalkCase: XCTestCase {
    let app = XCUIApplication()
    let remote = XCUIRemote.shared
    var stages: [Stage] = []
    var stage: Stage!

    var launchRows: [Stage.Row] { [] }

    override func setUp() async throws { continueAfterFailure = false }

    override func tearDown() async throws {
        app.terminate()
        stages.forEach { $0.close() }
        stages.removeAll()
    }

    @discardableResult
    func launch(_ rows: [Stage.Row]? = nil, open: String? = nil, _ configure: (Stage) -> Void = { _ in }) throws -> Stage {
        let next = try Stage()
        next.rows = rows ?? launchRows
        configure(next)
        stages.append(next)
        stage = next
        var environment = ["ATV_SERVER": next.address, "ATV_COOKIES": "stremio_offline_session=walk"]
        if let open { environment["ATV_OPEN"] = open }
        app.launchEnvironment = environment
        app.launch()
        return next
    }

    var shown: [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "label != ''")).allElementsBoundByIndex.map { ($0.hasFocus ? "> " : "") + $0.label }
    }

    var focused: XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch
    }

    func until(_ what: String, timeout: TimeInterval = 10, line: UInt = #line, _ ready: @escaping () -> Bool) {
        let expectation = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in ready() }, object: app)
        let result = XCTWaiter().wait(for: [expectation], timeout: timeout)
        XCTAssertEqual(result, .completed, "\(what) among \(shown)", line: line)
    }

    func stands(on name: String, line: UInt = #line) {
        let element = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label BEGINSWITH %@", name)).firstMatch
        XCTAssertTrue(element.waitForExistence(timeout: 10), "not on \(name) among \(shown)", line: line)
    }

    @nonobjc func stands(on names: [String], line: UInt = #line) {
        until("not on a film of \(names)", line: line) {
            let element = self.focused
            return element.exists && names.contains { element.label.hasPrefix($0) }
        }
    }

    func heroSays(_ name: String, line: UInt = #line) {
        until("the hero does not say \(name)", line: line) {
            self.app.staticTexts.matching(NSPredicate(format: "label == %@", name)).allElementsBoundByIndex.contains {
                $0.frame.minY >= 0 && $0.frame.maxY <= 540
            }
        }
    }

    @discardableResult
    func onTheRail(line: UInt = #line) -> String {
        until("the focus is not on the rail", line: line) {
            let element = self.focused
            return element.exists && element.frame.maxX <= 130
        }
        return focused.label
    }

    func stays(on name: String, line: UInt = #line) {
        stays("\(name) does not keep the focus", line: line) {
            let element = self.focused
            return element.exists && element.label.hasPrefix(name)
        }
    }

    func stays(onTheRail label: String, line: UInt = #line) {
        stays("the rail does not keep \(label)", line: line) {
            let element = self.app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label == %@", label)).firstMatch
            return element.exists && element.frame.maxX <= 130
        }
    }

    func stays(off names: [String], line: UInt = #line) {
        stays("one of the old cards takes the focus", line: line) {
            let element = self.focused
            guard element.exists else { return true }
            return !names.contains { element.label.hasPrefix($0) }
        }
    }

    func stays(_ what: String, line: UInt = #line, _ remains: () -> Bool) {
        let deadline = Date().addingTimeInterval(1.5)
        while Date() < deadline {
            if !remains() { XCTFail("\(what) among \(shown)", line: line); return }
            Thread.sleep(forTimeInterval: 0.05)
        }
        if !remains() { XCTFail("\(what) among \(shown)", line: line) }
    }

    func press(_ keys: XCUIRemote.Button...) {
        for key in keys { remote.press(key) }
    }
}
