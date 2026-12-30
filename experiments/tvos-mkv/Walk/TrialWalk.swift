import XCTest

/// The same walk through the player on both routes, with the trial on and off, and with a failure on purpose.
/// Needs TEST_RUNNER_ATV_SERVER, TEST_RUNNER_ATV_COOKIES and the clips of tools/clocked.sh in the library under "Clocked".
@MainActor final class TrialWalk: XCTestCase {
    private let app = XCUIApplication(), remote = XCUIRemote.shared
    override func setUp() async throws { continueAfterFailure = false }
    override func tearDown() async throws { app.terminate() }

    private var shown: [String] { app.descendants(matching: .any).matching(NSPredicate(format: "label != ''")).allElementsBoundByIndex.map { ($0.hasFocus ? "> " : "") + $0.label } }
    private func says(_ text: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", text)).firstMatch }
    private func see(_ text: String, _ wait: Double = 12, line: UInt = #line) { XCTAssertTrue(says(text).waitForExistence(timeout: wait), "\(text) is missing among \(shown)", line: line) }
    private func press(_ keys: XCUIRemote.Button...) { for key in keys { remote.press(key); Thread.sleep(forTimeInterval: 0.5) } }
    private func keep(_ name: String) {
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        (picture.name, picture.lifetime) = (name, .keepAlways)
        add(picture)
    }

    private func play(_ change: [String: String], file: String = "hd-aac") throws {
        let given = ProcessInfo.processInfo.environment
        guard let server = given["ATV_SERVER"], let cookies = given["ATV_COOKIES"] else { throw XCTSkip("no server given") }
        app.launchEnvironment = ["ATV_SERVER": server, "ATV_COOKIES": cookies, "ATV_OPEN": "library"].merging(change) { $1 }
        app.launch()
        for name in ["downloads", "Clocked"] {
            see(name)
            let there = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label CONTAINS[c] %@", name)).firstMatch
            for turn in 0..<16 where !there.exists { press(turn % 6 == 5 ? .down : .right) }
            XCTAssertTrue(there.exists, "not on \(name) among \(shown)")
            press(.select)
        }
        see("Will play")
        let again = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND (label == 'Start over' OR label == 'Play')")).firstMatch
        press(.up, .up, .left, .left, .left, .left)
        for _ in 0..<5 where !again.exists { press(.right) }
        XCTAssertTrue(again.exists, "no beginning among \(shown)")
        press(.select)
        Thread.sleep(forTimeInterval: 6)
    }

    /// Seconds the player says it is at, with its controls shown.
    private func place(line: UInt = #line) -> Int {
        press(.down)
        // The first one is the time of day.
        let clock = app.staticTexts.matching(NSPredicate(format: "label MATCHES '[0-9]+:[0-9]{2}'")).element(boundBy: 1)
        XCTAssertTrue(clock.waitForExistence(timeout: 4), "no time among \(shown)", line: line)
        let parts = clock.label.split(separator: ":").compactMap { Int($0) }
        return parts[0] * 60 + parts[1]
    }

    /// How many different colours a row in the middle of the screen has. The clock may run over a black screen.
    private func colours() -> Int {
        guard let picture = XCUIScreen.main.screenshot().image.cgImage else { return 0 }
        var row = [UInt8](repeating: 0, count: 64 * 4)
        let space = CGColorSpaceCreateDeviceRGB()
        guard let paper = CGContext(data: &row, width: 64, height: 1, bitsPerComponent: 8, bytesPerRow: 256, space: space, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return 0 }
        paper.draw(picture, in: CGRect(x: 0, y: -20, width: 64, height: 40))
        return Set(stride(from: 0, to: 256, by: 4).map { [row[$0] / 32, row[$0 + 1] / 32, row[$0 + 2] / 32] }).count
    }

    private func walk(_ name: String, _ change: [String: String]) throws {
        try play(change)
        let first = place()
        keep(name + "-controls")
        print("SHOWN", name, first, shown)
        XCTAssertTrue((1...25).contains(first), "\(name) is at \(first)")
        Thread.sleep(forTimeInterval: 7)
        keep(name + "-picture")
        XCTAssertGreaterThan(colours(), 4, "\(name) shows no picture")
        press(.playPause)
        let stopped = place()
        Thread.sleep(forTimeInterval: 3)
        XCTAssertLessThanOrEqual(abs(place() - stopped), 1, "\(name) goes on while paused")
        press(.playPause)
        Thread.sleep(forTimeInterval: 3)
        XCTAssertGreaterThan(place(), stopped, "\(name) does not go on")
        press(.menu, .menu)
        see("Will play")
    }

    private let trial = ["MKV_TRIAL": "1", "MKV_TRIAL_FILES": "Clocked/hd-aac.mkv"]
    func testOff() throws { try walk("off", [:]) }
    func testOn() throws { try walk("on", trial) }
    func testFailureOnPurpose() throws { try walk("failed", trial.merging(["MKV_TRIAL_FAIL_AFTER": "2"]) { $1 }) }
}
