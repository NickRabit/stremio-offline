import XCTest

/// Walks the app with the remote: long presses and the real Back, which only a UI test can send.
/// Needs a server with the demo's titles, TEST_RUNNER_ATV_SERVER, and its cookies, TEST_RUNNER_ATV_COOKIES.
@MainActor final class WalkTests: XCTestCase {
    private let app = XCUIApplication()
    private let remote = XCUIRemote.shared

    override func setUp() async throws { continueAfterFailure = false }

    private func open(_ place: String, cookies other: String? = nil, server wanted: String? = nil) throws {
        let given = ProcessInfo.processInfo.environment
        guard let server = wanted ?? given["ATV_SERVER"], let cookies = given["ATV_COOKIES"] else { throw XCTSkip("no server given") }
        app.launchEnvironment.merge(["ATV_SERVER": server, "ATV_COOKIES": other ?? cookies, "ATV_OPEN": place]) { $1 }
        app.launch()
    }

    private func press(_ keys: XCUIRemote.Button...) {
        for key in keys { remote.press(key); Thread.sleep(forTimeInterval: 0.35) }
    }

    private func says(_ text: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }

    private func see(_ text: String, line: UInt = #line) { XCTAssertTrue(says(text).waitForExistence(timeout: 10), "\(text) is missing among \(shown)", line: line) }

    private func focused(_ text: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label CONTAINS %@", text)).firstMatch }

    private func stands(on text: String, line: UInt = #line) {
        XCTAssertTrue(focused(text).waitForExistence(timeout: 5), "not on \(text) among \(shown)", line: line)
    }

    /// The player with its controls. Where nothing meets the rules, the first source is chosen by hand.
    /// Goes on with whichever comes first, as the controls hide by themselves after five seconds.
    private func playerOpens(line: UInt = #line) {
        let list = says("Does not meet the rules"), pause = focused("Pause"), end = Date().addingTimeInterval(10)
        while Date() < end, !pause.exists {
            guard list.exists else { continue }
            press(.select)
            stands(on: "Play", line: line)
            press(.select)
            break
        }
        stands(on: "Pause", line: line)
    }

    /// The card in focus; which one comes first depends on what has been watched.
    private func card(line: UInt = #line) -> String {
        let card = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label != '' AND label != 'Home'")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 5), "not on a card among \(shown)", line: line)
        return card.label
    }

    private var shown: [String] {
        app.descendants(matching: .any).matching(NSPredicate(format: "label != ''")).allElementsBoundByIndex.map { ($0.hasFocus ? "> " : "") + $0.label }
    }

    /// Not there, or on a page that waits beside the screen.
    private func gone(_ text: String, line: UInt = #line) {
        let end = Date().addingTimeInterval(5)
        while Date() < end {
            let all = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).allElementsBoundByIndex
            if !all.contains(where: { $0.frame.minX < 1920 }) { return }
        }
        XCTFail("\(text) stays among \(shown)", line: line)
    }

    /// Needs a server whose first idle row has wide pictures, TEST_RUNNER_ATV_ROWS.
    func testPicturesComeWhenTheRemoteIsLeftAlone() throws {
        guard let rows = ProcessInfo.processInfo.environment["ATV_ROWS"] else { throw XCTSkip("no server with pictures given") }
        app.launchEnvironment["ATV_MINUTE"] = "0.6"
        try open("home", server: rows)
        func comes(line: UInt = #line) { XCTAssertTrue(says("OK opens the title").waitForExistence(timeout: 25), "no pictures among \(shown)", line: line) }
        let before = card()
        comes()
        press(.down)
        gone("OK opens the title")
        stands(on: before)
        comes()
        press(.menu)
        gone("OK opens the title")
        stands(on: before)
        comes()
        press(.select)
        see("Remove from favorites")
        gone("OK opens the title")
        press(.menu)
        stands(on: before)
    }

    /// Needs a server with a protected film "movie/demo:angel" that has several sounds or subtitles, TEST_RUNNER_ATV_ONLINE. A simulator has no FairPlay, so its film is an open one.
    func testAnOnlineFilmPlaysAndHasNoHeights() throws {
        guard let online = ProcessInfo.processInfo.environment["ATV_ONLINE"] else { throw XCTSkip("no server with an online film given") }
        app.launchEnvironment["PROTECTED_PLAYBACK"] = "1"
        try open("movie/demo:angel", server: online)
        see("Play")
        XCTAssertFalse(says("To library").exists, "there is nothing to save")
        press(.select)
        Thread.sleep(forTimeInterval: 8)
        press(.down)
        see("ONLINE")
        XCTAssertFalse(says("00:00").exists, "the film does not play")
        keep("playing")
        press(.right, .right, .select)
        see("Audio and subtitles")
        keep("tracks")
        press(.menu)
        Thread.sleep(forTimeInterval: 1)
        press(.right, .select)
        see("Speed")
        keep("quality")
        XCTAssertFalse(says("720p").exists, "the server converts nothing")
    }

    private func keep(_ name: String) {
        let picture = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        (picture.name, picture.lifetime) = (name, .keepAlways)
        add(picture)
    }

    func testHoldingAnEpisodeOffersItsMarks() throws {
        try open("series/tt7777100")
        see("To library")
        press(.down, .down, .right)
        // Which season is open depends on what has been watched.
        let card = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label MATCHES 'S[0-9]+E[0-9]+.*'")).firstMatch
        XCTAssertTrue(card.waitForExistence(timeout: 5), "not on an episode among \(shown)")
        let episode = String(card.label.prefix(6))
        remote.press(.select, forDuration: 1)
        see("Mark watched up to")
        press(.menu)
        gone("Mark watched up to")
        stands(on: episode)
        press(.select)
        stands(on: "Play")
        see(episode + " · ")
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
        // To the rail and away.
        _ = card()
        press(.menu)
        stands(on: "Home")
        XCTAssertEqual(app.state, .runningForeground)
        press(.menu)
        XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state != .runningForeground)
    }

    func testHoldingAFolderPlaysFromItAtRandom() throws {
        try open("library")
        see(" files")
        press(.select)
        see("Formats")
        stands(on: "Formats")
        remote.press(.select, forDuration: 1)
        stands(on: "Play random")
        press(.menu)
        stands(on: "Formats")
        // As on Android TV, a folder with nothing but files is one title.
        press(.select)
        see("Sources · ")
        press(.menu)
        stands(on: "Formats")
    }

    /// Asks only; the account stays. TEST_RUNNER_ATV_PEOPLE holds the cookies of a device with more accounts.
    func testHoldingAProfileAsksToRemoveIt() throws {
        guard let people = ProcessInfo.processInfo.environment["ATV_PEOPLE"] else { throw XCTSkip("no accounts given") }
        try open("home", cookies: people)
        // An empty Home leaves the focus on the rail.
        stands(on: "Home")
        press(.down, .down, .down, .down, .down, .down, .down, .select)
        see("Switch profile")
        remote.press(.select, forDuration: 1)
        see("Remove Filip")
        press(.menu)
        see("Switch profile")
    }

    func testBackInThePlayer() throws {
        try open("series/tt7777100")
        see("To library")
        press(.select)
        playerOpens()
        XCTAssertTrue(says("Pause").waitForNonExistence(timeout: 12), "the controls hide by themselves")
        press(.down)
        stands(on: "Pause")
        press(.up)
        press(.down, .right, .right)
        stands(on: "Audio")
        press(.select)
        see("Subtitles")
        press(.menu)
        stands(on: "Audio")
        press(.menu)
        gone("Pause")
        press(.playPause)
        stands(on: "Play")
        press(.menu)
        gone("Ends at")
        press(.menu)
        see("To library")
    }

    func testTheSeekBarMovesTheFilm() throws {
        try open("movie/tt1727587")
        see("Cast and crew")
        press(.select)
        playerOpens()
        // Paused, the controls stay and only the remote moves the film.
        press(.select)
        stands(on: "Play")
        press(.up)
        // The film goes on from the last time, which may have been its end.
        remote.press(.left, forDuration: 2)
        Thread.sleep(forTimeInterval: 2)
        let start = place()
        press(.right, .right, .right)
        XCTAssertEqual(place(), start + 30, accuracy: 2, "three steps forward")
        press(.left)
        XCTAssertEqual(place(), start + 20, accuracy: 2, "one step back")
        remote.press(.right, forDuration: 0.9)
        XCTAssertGreaterThan(place(), start + 70, "held, it runs")
        press(.down)
        XCTAssertTrue(app.descendants(matching: .button).matching(NSPredicate(format: "hasFocus == true")).firstMatch.waitForExistence(timeout: 5), "Down leaves the bar among \(shown)")
    }

    /// Where the film stands, in seconds, from the time before the seek bar.
    private func place() -> Double {
        let clock = app.staticTexts.matching(NSPredicate(format: "label MATCHES '[0-9:]+' AND NOT label MATCHES '.*M'")).allElementsBoundByIndex.filter { $0.frame.minY > 700 }.min { $0.frame.minX < $1.frame.minX }
        return (clock?.label ?? "").split(separator: ":").reduce(0) { $0 * 60 + (Double($1) ?? 0) }
    }

    func testSearchKeepsItsPlaceUnderATitle() throws {
        try open("search")
        see("Search everywhere")
        press(.down)
        stands(on: "All")
        for _ in 0..<4 where !focused("Type").exists { press(.right) }
        stands(on: "Type")
        press(.select)
        see("Series")
        press(.menu)
        stands(on: "Type")
        press(.down)
        see("Remove")
    }

    func testBackFromAResultStaysOnTheRail() throws {
        app.launchEnvironment["ATV_TYPED"] = "sintel"
        try open("search")
        see("Search everywhere")
        press(.select)
        see("2010")
        for _ in 0..<4 where !focused("Sintel, 2010").exists { press(.down) }
        stands(on: "Sintel, 2010")
        press(.menu)
        stands(on: "Search")
        Thread.sleep(forTimeInterval: 1)
        stands(on: "Search")
    }

    func testBackFromALibraryOpenedInAllReturnsToAll() throws {
        try open("library")
        see(" files")
        press(.select)
        see("Formats")
        press(.menu)
        stands(on: " files")
        press(.up)
        XCTAssertTrue(app.buttons["All"].exists)
    }

    /// ATV_OTHER is a second server; typing its address must change nothing of the first one.
    func testTheServerAddressOffersAnotherServer() throws {
        let other = ProcessInfo.processInfo.environment["ATV_OTHER"]
        if let other { app.launchEnvironment["ATV_TYPED"] = other }
        try open("account")
        stands(on: "Account")
        press(.right)
        for _ in 0..<8 where !focused("Server address").exists { press(.down) }
        stands(on: "Server address")
        press(.select)
        stands(on: "Cancel")
        picture("server-panel")
        press(.right, .select)
        see("You are on this server now")
        XCTAssertFalse(app.buttons["Sign in"].isEnabled)
        stands(on: "Server address")
        picture("server-page")
        if other != nil {
            press(.select)
            stands(on: "Username")
            gone("You are on this server now")
            picture("server-other")
        }
        press(.menu)
        stands(on: "Account")
        gone("Change server")
        picture("server-back")
    }

    private func picture(_ name: String) {
        let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
        (shot.name, shot.lifetime) = (name, .keepAlways)
        add(shot)
    }

    func testAKnownServerIsTriedByItself() throws {
        try open("home", cookies: "")
        for _ in 0..<20 where !focused("Sign in").exists && !focused("Přihlásit se").exists { Thread.sleep(forTimeInterval: 0.3) }
        press(.up)
        XCTAssertTrue(focused("Password").exists || focused("Heslo").exists, "\(shown)")
        press(.up, .up)
        XCTAssertTrue(focused("Server address").exists || focused("Adresa serveru").exists, "\(shown)")
    }

    func testListsOfATitle() throws {
        try open("movie/tt1727587")
        see("Favourite")
        press(.right, .right, .right)
        for _ in 0..<3 where !focused("to a list").exists { press(.right) }
        press(.select)
        see("Na víkend")
        press(.menu)
        stands(on: "to a list")
    }

    func testHomeKeepsTheCardThroughTheRailAndARefresh() throws {
        try open("home")
        let first = card()
        press(.right)
        let card = card()
        XCTAssertNotEqual(card, first)
        press(.down, .up)
        stands(on: card)
        press(.menu)
        stands(on: "Home")
        // Entering it anew reads the rows once more.
        press(.select)
        stands(on: card)
        Thread.sleep(forTimeInterval: 3)
        stands(on: card)
        press(.menu, .down, .select)
        see("What do you want to watch?")
        press(.menu, .up, .select)
        stands(on: card)
        // Show all is a place in the row like any other.
        for _ in 0..<30 where !focused("Show all").exists { press(.right) }
        stands(on: "Show all")
        press(.down, .up)
        stands(on: "Show all")
    }

    func testAListOpensBesideTheRail() throws {
        try open("lists")
        see("Na víkend")
        press(.right)
        let card = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch.label
        press(.select)
        see("Unpin", or: "Pin")
        XCTAssertTrue(says("Home").exists, "the rail stays")
        press(.menu)
        stands(on: card)
    }

    func testEachHalfOfTheLibraryKeepsItsFolder() throws {
        try open("library")
        see(" files")
        press(.select)
        see("Formats")
        stands(on: "Formats")
        press(.up, .up)
        for _ in 0..<3 where !focused("Media servers").exists { press(.right) }
        stands(on: "Media servers")
        press(.select)
        gone("Formats")
        press(.left)
        stands(on: "Files")
        press(.select)
        see("Formats")
        press(.down)
        press(.menu)
        see(" files")
    }

    func testBackFromTheMediaServersGoesToTheFiles() throws {
        try open("library")
        see(" files")
        press(.up)
        for _ in 0..<3 where !focused("Media servers").exists { press(.right) }
        stands(on: "Media servers")
        press(.select)
        press(.menu)
        stands(on: "Files")
    }

    func testPlayStartsTheEpisodeInFocus() throws {
        try open("series/tt7777100")
        see("To library")
        press(.down, .down)
        let episode = app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true AND label MATCHES 'S[0-9]+E[0-9]+.*'")).firstMatch
        XCTAssertTrue(episode.waitForExistence(timeout: 5), "not on an episode among \(shown)")
        let chosen = String(episode.label.prefix(6))
        for _ in 0..<2 where String(episode.label.prefix(6)) == chosen { press(.right) }
        if String(episode.label.prefix(6)) == chosen { press(.left) }
        let other = String(episode.label.prefix(6))
        XCTAssertNotEqual(other, chosen)
        press(.playPause)
        XCTAssertTrue(says(other + " · ").waitForExistence(timeout: 10), "\(other) does not play among \(shown)")
    }

    /// TEST_RUNNER_ATV_SLOW is a server that answers late.
    private func openSlow(_ place: String) throws {
        guard let slow = ProcessInfo.processInfo.environment["ATV_SLOW"] else { throw XCTSkip("no slow server given") }
        try open(place, server: slow)
    }

    func testCardsThatComeLateLeaveTheFocusOnTheRail() throws {
        try openSlow("favorites")
        Thread.sleep(forTimeInterval: 1.5)
        press(.menu)
        stands(on: "Favourites")
        see("A Trip to the Moon")
        Thread.sleep(forTimeInterval: 1.5)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch.frame.maxX < 200, "the cards took the focus from the rail among \(shown)")
    }

    func testASearchThatEndsLateLeavesTheFocusOnTheRail() throws {
        app.launchEnvironment["ATV_TYPED"] = "sintel"
        try openSlow("search")
        press(.select)
        Thread.sleep(forTimeInterval: 1)
        press(.menu)
        stands(on: "Search")
        see("2010")
        Thread.sleep(forTimeInterval: 2)
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "hasFocus == true")).firstMatch.frame.maxX < 200, "the results took the focus from the rail among \(shown)")
    }

    func testWatchingTogetherStartsFromThePlayer() throws {
        try open("series/tt7777100")
        see("To library")
        press(.select)
        playerOpens()
        for _ in 0..<9 where !focused("Watch together").exists { press(.right) }
        stands(on: "Watch together")
        press(.select)
        see("Valid for")
        see("Others open the link")
        press(.down)
        stands(on: "Leave")
        press(.menu)
        gone("Valid for")
        stands(on: "Watch together")
        press(.right, .left)
        // The film waits for whoever is to come.
        see("Play")
        press(.select)
        see("Leave")
        press(.down, .select)
        gone("Valid for")
        stands(on: "Watch together")
    }

    /// Presses the keys TEST_RUNNER_ATV_TOUR lists after the place to open and keeps a picture for every "=name":
    /// TEST_RUNNER_ATV_TOUR="home r r ok 3 =title back". Numbers are seconds to wait.
    func testTour() throws {
        let given = ProcessInfo.processInfo.environment
        guard let tour = given["ATV_TOUR"], let shots = given["ATV_SHOTS"] else { throw XCTSkip("no tour given") }
        let steps = tour.split(separator: " ").map(String.init)
        if let typed = given["ATV_TYPED"] { app.launchEnvironment["ATV_TYPED"] = typed }
        try open(steps[0])
        Thread.sleep(forTimeInterval: 4)
        let keys: [String: XCUIRemote.Button] = ["u": .up, "d": .down, "l": .left, "r": .right, "ok": .select, "back": .menu, "play": .playPause]
        for step in steps.dropFirst() {
            if let key = keys[step] { press(key) }
            else if step == "hold" { remote.press(.select, forDuration: 1.2); Thread.sleep(forTimeInterval: 0.6) }
            else if step == "leave" { remote.press(.home); Thread.sleep(forTimeInterval: 2) }
            else if step == "return" { app.activate(); Thread.sleep(forTimeInterval: 2) }
            else if step.hasPrefix("=") { try XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(shots)/\(step.dropFirst()).png")) }
            else if let wait = Double(step) {
                // A runner that only sleeps for ten seconds is ended by the system.
                RunLoop.current.run(until: Date().addingTimeInterval(wait))
            }
            else { XCTFail("unknown step \(step)") }
        }
    }

    private func see(_ one: String, or other: String, line: UInt = #line) {
        XCTAssertTrue(says(one).waitForExistence(timeout: 6) || says(other).exists, "\(one) and \(other) are missing among \(shown)", line: line)
    }
}
