import XCTest

/// Walks the app with the remote: long presses and the real Back, which only a UI test can send.
/// Needs a server with the demo's titles, TEST_RUNNER_ATV_SERVER, and its cookies, TEST_RUNNER_ATV_COOKIES.
@MainActor final class WalkTests: XCTestCase {
    private let app = XCUIApplication()
    private let remote = XCUIRemote.shared

    override func setUp() async throws { continueAfterFailure = false }

    private func open(_ place: String, cookies other: String? = nil) throws {
        let given = ProcessInfo.processInfo.environment
        guard let server = given["ATV_SERVER"], let cookies = given["ATV_COOKIES"] else { throw XCTSkip("no server given") }
        app.launchEnvironment = ["ATV_SERVER": server, "ATV_COOKIES": other ?? cookies, "ATV_OPEN": place]
        app.launch()
    }

    private func press(_ keys: XCUIRemote.Button...) {
        for key in keys { remote.press(key); Thread.sleep(forTimeInterval: 0.35) }
    }

    private func says(_ text: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }

    private func see(_ text: String, line: UInt = #line) { XCTAssertTrue(says(text).waitForExistence(timeout: 10), "\(text) is missing among \(shown)", line: line) }

    private func stands(on text: String, line: UInt = #line) {
        let there = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label CONTAINS %@", text)).firstMatch
        XCTAssertTrue(there.waitForExistence(timeout: 5), "not on \(text) among \(shown)", line: line)
    }

    private var shown: [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "label != ''")).allElementsBoundByIndex.map { ($0.hasFocus ? "> " : "") + $0.label }
    }

    private func gone(_ text: String, line: UInt = #line) {
        XCTAssertTrue(says(text).waitForNonExistence(timeout: 5), text, line: line)
    }

    func testHoldingAnEpisodeOffersItsMarks() throws {
        try open("series/tt7777100")
        see("To library")
        press(.down, .down, .right)
        stands(on: "S01E08")
        remote.press(.select, forDuration: 1)
        see("Mark watched up to")
        press(.menu)
        gone("Mark watched up to")
        stands(on: "S01E08")
        press(.select)
        stands(on: "Play")
        see("S01E08 · ")
    }

    func testBackClosesOnePanelAtATime() throws {
        try open("series/tt7777100")
        see("To library")
        press(.right, .right)
        stands(on: "To library")
        press(.select)
        see("Which episodes")
        press(.down, .select)
        see("Download settings")
        press(.menu)
        see("Which episodes")
        press(.menu)
        gone("Which episodes")
        see("To library")
    }

    func testBackLeavesTheAppFromTheRail() throws {
        try open("home")
        see("Continue watching")
        // To the rail, the warning, and away.
        press(.menu, .menu)
        see("Press Back again")
        XCTAssertEqual(app.state, .runningForeground)
        press(.menu)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state != .runningForeground)
    }

    func testHoldingAFolderPlaysFromItAtRandom() throws {
        try open("library")
        see("20 files")
        press(.select)
        see("Formats")
        stands(on: "Formats")
        remote.press(.select, forDuration: 1)
        stands(on: "Play random")
        press(.menu)
        stands(on: "Formats")
        press(.select)
        stands(on: "t-av1-opus")
    }

    /// Asks only; the account stays. TEST_RUNNER_ATV_PEOPLE holds the cookies of a device with more accounts.
    func testHoldingAProfileAsksToRemoveIt() throws {
        guard let people = ProcessInfo.processInfo.environment["ATV_PEOPLE"] else { throw XCTSkip("no accounts given") }
        try open("home", cookies: people)
        see("Search")
        press(.menu, .down, .down, .down, .down, .down, .down, .down, .select)
        see("Switch profile")
        remote.press(.select, forDuration: 1)
        see("Remove Filip")
        press(.menu)
        see("Switch profile")
    }
}
