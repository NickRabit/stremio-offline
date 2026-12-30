import XCTest
@testable import OfflineCore

private let quick: @Sendable (Duration) async throws -> Void = { _ in try await Task.sleep(for: .milliseconds(4)) }

private final class Notes: @unchecked Sendable {
    private let lock = NSLock()
    private var kept: [String: String] = [:]
    subscript(key: String) -> String? {
        get { lock.withLock { kept[key] } }
        set { lock.withLock { kept[key] = newValue } }
    }
}

@MainActor final class SettingsTests: XCTestCase {
    private let server = FakeServer()
    private var saved: [String] = []
    private var doors: [SettingsModel.Door] = []
    private let kept = Notes()

    private func model(_ settings: JSON = [:], account: JSON = ["username": "Ann", "canSwitch": true], version: String = "0.9.2") async -> SettingsModel {
        if !server.lines.contains("ready") { answers(settings) }
        let device = DeviceChoices(model: "Apple TV", read: { [kept] in kept[$0] }, write: { [kept] in kept[$0] = $1 })
        let made = SettingsModel(client(server, device: device), Account(account), Preferences(settings), english, about: .init(version: version, device: "Apple TV · tvOS 26", plays: "HEVC"), pause: quick,
                                 saved: { [weak self] in self?.saved.append($1) }, open: { [weak self] in self?.doors.append($0) })
        made.load()
        await until("read") { self.saved == [""] && self.value(made, .device, "version").contains("server") && made.layout.isReady && made.trakt.summary != english("common_loading") }
        await until("lists") { made.rows(.sources)[0].value == "Balanced" && self.server.lines.contains("GET /api/languages") }
        saved = []
        return made
    }

    private func answers(_ settings: JSON) {
        server.on("GET /api/settings", settings)
        server.on("GET /api/languages", [["code": "cs"], ["code": "en"], ["code": "de"]])
        server.on("GET /api/source-profiles", ["profiles": [["id": "r1", "nameKey": "rules.preset.balanced"], ["id": "r2", "name": "Small ones"]]])
        server.on("GET /api/search/state", ["saveHistory": true, "recent": ["heat"]])
        server.on("GET /api/status", ["status": "ok", "version": "0.9.8"])
        server.on("GET /api/home/layout", ["rows": [["id": "resume", "kind": "builtin", "label": "home.continue", "shown": true, "added": true],
                                                    ["id": "catalog:a:movie:top", "kind": "feed", "label": "Top", "shown": false, "added": true],
                                                    ["id": "catalog:a:movie:off", "kind": "feed", "label": "Off", "shown": true, "added": false],
                                                    ["id": "confirm", "kind": "builtin", "label": "home.toConfirm", "shown": true, "added": true]],
                                           "layout": ["order": ["resume", "gone", "catalog:a:movie:top", "confirm"], "hidden": ["catalog:a:movie:top"], "feeds": ["x"], "filters": []]])
        server.on("GET /api/trackers", ["enabled": true, "clientIdConfigured": true, "keyAvailable": true, "links": []])
        server.on("PATCH /api/settings") { request in Reply(status: 200, body: request.httpBody!) }
    }

    private func value(_ model: SettingsModel, _ section: SettingsModel.Section, _ id: String) -> String { model.rows(section).first { $0.id == id }?.value ?? "none" }
    private func press(_ model: SettingsModel, _ section: SettingsModel.Section, _ id: String, line: UInt = #line) {
        guard let row = model.rows(section).first(where: { $0.id == id }) else { return XCTFail("no row \(id)", line: line) }
        row.act()
    }
    private func pick(_ model: SettingsModel, _ id: String, line: UInt = #line) {
        guard let row = model.panel?.rows.first(where: { $0.id == id }) else { return XCTFail("no \(id) in \(model.panel?.rows.map(\.id) ?? [])", line: line) }
        row.act()
    }

    func testSectionsAndRowsAreTheOnesOfTheTelevision() async {
        let model = await model()
        XCTAssertEqual(SettingsModel.Section.allCases.map(model.name), ["Account", "Appearance and browsing", "Audio and subtitles", "Playback", "Source selection", "This television"])
        XCTAssertEqual(model.rows(.account).map(\.id), ["server", "account", "avatar", "trakt", "profiles"])
        XCTAssertEqual(model.rows(.browsing).map(\.id), ["uiLanguage", "startView", "homeLayout", "resumeOpen", "hideSpoilers", "searches"])
        XCTAssertEqual(model.rows(.languages).map(\.id), ["audioLanguage", "secondAudioLanguage", "subtitleLanguage", "secondSubtitleLanguage", "subtitleMenuPreferredOnly", "subtitleStyle", "subtitleAutoSync", "askUnderstood", "skipBackSubtitles"])
        XCTAssertEqual(model.rows(.playback).map(\.id), ["upNextAt", "stillWatching", "skipSegmentsAuto", "directFiles", "conversion"])
        XCTAssertEqual(model.rows(.sources).map(\.id), ["streamSort", "deviceSort", "streamSortAway", "deviceSortAway", "network"])
        XCTAssertEqual(model.rows(.device).map(\.id), ["deviceName", "phone", "idle", "version", "device", "journal"])
    }

    func testWhatIsNotSetShowsWhatTheServerUses() async {
        let model = await model()
        XCTAssertEqual(value(model, .browsing, "startView"), "Home")
        XCTAssertEqual(value(model, .languages, "secondAudioLanguage"), "English")
        XCTAssertEqual(value(model, .languages, "skipBackSubtitles"), english("tv_on"))
        XCTAssertEqual(value(model, .languages, "hideSpoilers"), "none")
        XCTAssertEqual(value(model, .playback, "upNextAt"), english("settings_up_next_end"))
        XCTAssertEqual(value(model, .playback, "stillWatching"), english("settings_still_watching_after", 3))
        XCTAssertEqual(value(model, .sources, "deviceSort"), english("settings_stream_sort_device_account"))
        XCTAssertEqual(value(model, .sources, "streamSortAway"), english("settings_stream_sort_away_same"))
    }

    func testOpeningFilesHereIsOnUntilTurnedOffAndStandsAgainstConversion() async {
        let model = await model()
        let shown = { self.value(model, .playback, "directFiles") }, conversion = { self.value(model, .playback, "conversion") }
        XCTAssertEqual(shown(), english("tv_on"))
        press(model, .playback, "directFiles")
        XCTAssertEqual(shown(), english("tv_off"))
        press(model, .playback, "directFiles")
        XCTAssertEqual(shown(), english("tv_on"))
        press(model, .playback, "conversion")
        XCTAssertEqual([shown(), conversion()], [english("tv_off"), english("tv_on")], "who prefers conversion has chosen the server")
        press(model, .playback, "directFiles")
        XCTAssertEqual([shown(), conversion()], [english("tv_on"), english("tv_off")])
    }

    func testAChoiceShowsAtOnceAndIsKept() async {
        let model = await model(["audioLanguage": "cs"])
        press(model, .languages, "audioLanguage")
        XCTAssertEqual(model.panel?.rows.map(\.text), ["Czech", "English", "German"])
        XCTAssertEqual(model.panel?.start, "value:cs")
        pick(model, "value:de")
        XCTAssertNil(model.panel)
        XCTAssertEqual(value(model, .languages, "audioLanguage"), "German")
        await until("saved") { self.saved == ["audioLanguage"] }
        XCTAssertEqual(server.bodies("PATCH /api/settings"), [["audioLanguage": "de"]])
    }

    func testTheSecondLanguageCanBeNone() async {
        let model = await model()
        press(model, .languages, "secondSubtitleLanguage")
        XCTAssertEqual(model.panel?.rows.map(\.id), ["value:none", "value:cs", "value:en", "value:de"])
        pick(model, "value:none")
        XCTAssertEqual(value(model, .languages, "secondSubtitleLanguage"), english("settings_subtitle_fallback_none"))
    }

    func testARefusedChoiceGoesBack() async {
        let model = await model(["hideSpoilers": true])
        server.on("PATCH /api/settings", ["error": "no"], status: 500)
        press(model, .browsing, "hideSpoilers")
        XCTAssertEqual(value(model, .browsing, "hideSpoilers"), english("tv_off"))
        await until("back") { self.value(model, .browsing, "hideSpoilers") == english("tv_on") }
        XCTAssertEqual(model.error, english("tv_err_generic"))
        XCTAssertEqual(saved, [""], "the pages hear what stayed, and of no change")
    }

    func testQuickPressesAreSentInOrderAndTheLastOneStays() async {
        let model = await model()
        for _ in 0..<3 { press(model, .browsing, "hideSpoilers") }
        XCTAssertEqual(value(model, .browsing, "hideSpoilers"), english("tv_on"))
        await until("sent") { self.server.bodies("PATCH /api/settings").count == 3 }
        XCTAssertEqual(server.bodies("PATCH /api/settings").map { $0["hideSpoilers"].bool }, [true, false, true])
        await until("saved") { self.saved == ["hideSpoilers"] }
        XCTAssertEqual(value(model, .browsing, "hideSpoilers"), english("tv_on"))
    }

    func testAChoiceThatWaitedDoesNotGoToTheNextProfile() async throws {
        answers(["hideSpoilers": false])
        let switcher = client(server)
        let model = SettingsModel(switcher, Account(["username": "Ann"]), Preferences(["hideSpoilers": false]), english, about: .init(version: "1", device: "x", plays: "x"), pause: quick)
        server.on("POST /api/profiles/switch", ["ok": true], cookies: ["stremio_offline_session=next; Path=/"])
        server.hold("PATCH /api/settings")
        press(model, .browsing, "hideSpoilers")
        press(model, .browsing, "hideSpoilers")
        await until("sent") { self.server.lines.contains("PATCH /api/settings") }
        try await switcher.switchProfile("u2", [:])
        server.release("PATCH /api/settings")
        try await Task.sleep(for: .milliseconds(80))
        XCTAssertEqual(server.lines.filter { $0 == "PATCH /api/settings" }.count, 1)
    }

    /// The pages follow what `saved` hears, so it has to hear of a choice that went back too.
    func testAChoiceThatWentBackIsToldToThePages() async {
        var told: [JSON] = []
        answers(["hideSpoilers": true, "resumeOpen": "detail"])
        let model = SettingsModel(client(server), Account(["username": "Ann"]), Preferences(["hideSpoilers": true]), english, about: .init(version: "1", device: "x", plays: "x"), pause: quick,
                                  saved: { preferences, _ in told.append(preferences.raw["hideSpoilers"]) })
        server.on("PATCH /api/settings") { request in
            if try JSON(data: request.httpBody!)["hideSpoilers"].isNull { return Reply(status: 200, body: request.httpBody!) }
            Thread.sleep(forTimeInterval: 0.1)
            return Reply(status: 500, body: Data("{}".utf8))
        }
        model.set("skipSegmentsAuto", true)
        model.set("hideSpoilers", false)
        await until("the other one is kept") { !told.isEmpty }
        await until("refused") { model.error != nil }
        XCTAssertEqual(model.shown["hideSpoilers"], true)
        XCTAssertEqual(told.last, true)
    }

    func testAChoiceMadeWhileTheSettingsAreBeingReadWins() async {
        answers(["hideSpoilers": false, "resumeOpen": "play"])
        let model = SettingsModel(client(server), Account(["username": "Ann"]), Preferences(), english, about: .init(version: "1", device: "", plays: ""), pause: quick, saved: { [weak self] in self?.saved.append($1) })
        model.load()
        press(model, .browsing, "hideSpoilers")
        await until("both") { self.saved.contains("") && self.saved.contains("hideSpoilers") }
        XCTAssertEqual(value(model, .browsing, "hideSpoilers"), english("tv_on"))
        XCTAssertEqual(value(model, .browsing, "resumeOpen"), english("settings_resume_open_play"))
    }

    func testTheSettingsAreReadAgainUntilTheyArrive() async {
        answers([:])
        nonisolated(unsafe) var asked = 0
        server.on("GET /api/settings") { _ in
            asked += 1
            if asked < 3 { throw ApiError.unreachable }
            return Reply(status: 200, body: Data(#"{"hideSpoilers":true}"#.utf8))
        }
        let model = SettingsModel(client(server), Account(["username": "Ann"]), Preferences(), english, about: .init(version: "1", device: "", plays: ""), pause: quick)
        model.load()
        await until("arrived") { self.value(model, .browsing, "hideSpoilers") == english("tv_on") }
        XCTAssertNil(model.error)
    }

    func testOrdersOfTheDeviceStayOnIt() async {
        let model = await model(["streamSort": "recommended", "streamSortAway": "rule:gone"])
        XCTAssertEqual(value(model, .sources, "streamSort"), "Balanced", "an old word means the first rule")
        XCTAssertEqual(value(model, .sources, "streamSortAway"), english("settings_stream_sort_away_same"), "a rule that is gone counts as none")
        press(model, .sources, "deviceSort")
        XCTAssertEqual(model.panel?.rows.map(\.text), [english("settings_stream_sort_device_hint"), english("settings_stream_sort_device_account"), "Balanced", "Small ones",
                                                       english("sources_sort_largest"), english("sources_sort_smallest"), english("sources_sort_addon")])
        pick(model, "value:rule:r2")
        XCTAssertEqual(value(model, .sources, "deviceSort"), "Small ones")
        XCTAssertEqual(kept["streamSort"], "rule:r2")
        XCTAssertEqual(server.bodies("PATCH /api/settings"), [])
        press(model, .sources, "deviceSort")
        pick(model, "value:")
        XCTAssertNil(kept["streamSort"])
    }

    func testRecommendedAwayOrderShowsAndSelectsTheFirstRule() async {
        let model = await model(["streamSortAway": "recommended"])
        XCTAssertEqual(value(model, .sources, "streamSortAway"), "Balanced")
        press(model, .sources, "streamSortAway")
        XCTAssertEqual(model.panel?.start, "value:rule:r1")
    }

    func testRecommendedIsNotADeviceOverride() async {
        kept["streamSort"] = "recommended"
        kept["streamSortAway"] = "recommended"
        let model = await model()
        XCTAssertEqual(value(model, .sources, "deviceSort"), english("settings_stream_sort_device_account"))
        XCTAssertEqual(value(model, .sources, "deviceSortAway"), english("settings_stream_sort_device_account"))
    }

    func testTheHistoryOfSearchesIsForgottenAfterAQuestion() async {
        let model = await model()
        server.on("DELETE /api/search/history", ["saveHistory": true, "recent": []])
        press(model, .browsing, "searches")
        XCTAssertEqual(model.panel?.start, "no")
        pick(model, "yes")
        XCTAssertFalse(model.rows(.browsing).contains { $0.id == "searches" })
        await until("told") { model.notice == english("settings_search_history_cleared") }
        XCTAssertFalse(model.rows(.browsing).contains { $0.id == "searches" })
    }

    func testAHistoryThatStaysComesBack() async {
        let model = await model()
        server.on("DELETE /api/search/history", [:], status: 500)
        press(model, .browsing, "searches")
        pick(model, "yes")
        await until("back") { model.rows(.browsing).contains { $0.id == "searches" } && model.error != nil }
    }

    func testAPhoneMayPlayHereUntilSomebodySaysNo() async {
        let model = await model()
        XCTAssertTrue(model.playsFromPhone)
        XCTAssertEqual(value(model, .device, "phone"), english("tv_on"))
        press(model, .device, "phone")
        XCTAssertFalse(model.playsFromPhone)
        press(model, .device, "phone")
        XCTAssertTrue(model.playsFromPhone)
    }

    func testTheIdleScreenGoesThroughItsTimes() async {
        let model = await model()
        XCTAssertEqual(value(model, .device, "idle"), english("tv_idle_screen_after", 10))
        var seen: [String] = []
        for _ in 0..<5 { press(model, .device, "idle"); seen.append(value(model, .device, "idle")) }
        XCTAssertEqual(seen, [15, 30].map { english("tv_idle_screen_after", $0) } + [english("tv_off")] + [5, 10].map { english("tv_idle_screen_after", $0) })
    }

    func testTheDeviceIsNamed() async {
        let model = await model()
        XCTAssertEqual(value(model, .device, "deviceName"), english("settings_device_name_placeholder"))
        press(model, .device, "deviceName")
        model.panel?.rows.first { $0.id == "name" }?.typed?("  Bedroom ")
        XCTAssertEqual(model.panel?.rows.first { $0.id == "name" }?.under, "  Bedroom ")
        pick(model, "save")
        XCTAssertEqual(value(model, .device, "deviceName"), "Bedroom")
        await until("told") { self.server.lines.contains("GET /api/auth/me") }
        press(model, .device, "deviceName")
        pick(model, "clear")
        XCTAssertEqual(value(model, .device, "deviceName"), english("settings_device_name_placeholder"))
    }

    func testVersionsThatDoNotMatchAreSaid() async {
        let same = await model()
        XCTAssertFalse(same.rows(.device)[3].warns)
        XCTAssertEqual(same.rows(.device)[3].value, english("tv_version_row", "0.9.2", "0.9.8"))
        let older = await model(version: "0.8.40")
        XCTAssertEqual(older.rows(.device)[3].note, english("tv_version_mismatch", "0.9.8", "0.8.40"))
    }

    func testTheJournalIsSentWithoutAddresses() async {
        let model = await model()
        server.on("POST /api/client-log/bundle", ["id": "log_7"], status: 201)
        server.on("PATCH /api/settings", ["messageKey": "err.x"], status: 500)
        press(model, .browsing, "hideSpoilers")
        await until("refused") { model.error != nil }
        press(model, .device, "journal")
        await until("sent") { self.value(model, .device, "journal") == english("tv_diagnostics_sent", "log_7") }
        let sent = server.bodies("POST /api/client-log/bundle")[0]
        XCTAssertEqual([sent["client"], sent["app"]], ["tv", "0.9.2"])
        XCTAssertEqual(sent["lines"].items.last?["message"], "PATCH /api/settings answered 500")
        XCTAssertFalse(sent.data.contains(Data("tv.test".utf8)))
    }

    func testARefusedJournalShowsWhatTheServerSaid() async {
        let model = await model()
        server.on("POST /api/client-log/bundle", ["error": "The log is too large"], status: 413)
        press(model, .device, "journal")
        await until("refused") { self.value(model, .device, "journal") == "The log is too large" }
    }

    func testSigningOutIsAskedFirst() async {
        let model = await model()
        press(model, .account, "account")
        XCTAssertEqual(model.panel?.start, "no")
        pick(model, "no")
        XCTAssertNil(model.panel)
        press(model, .account, "account")
        pick(model, "yes")
        press(model, .account, "profiles")
        XCTAssertEqual(doors, [.signOut, .profiles])
    }

    func testTheServerAddressOffersAnotherServerAndSignsNobodyOut() async {
        let model = await model()
        press(model, .account, "server")
        XCTAssertEqual(model.panel?.start, "no")
        pick(model, "no")
        XCTAssertEqual(doors, [])
        press(model, .account, "server")
        pick(model, "yes")
        XCTAssertEqual(doors, [.changeServer])
    }

    // Home

    func testRowsOfHomeAreNamedAndArranged() async {
        let model = await model(), layout = model.layout
        press(model, .browsing, "homeLayout")
        XCTAssertEqual(layout.rows.map(\.text), ["Continue watching", "Top (\(english("catalog_type_movie")))", "To confirm", english("tv_home_layout_reset"), english("tv_home_layout_note")])
        XCTAssertEqual(layout.rows.prefix(3).map { $0.mark?.text }, ["Shown", "Hidden", "Shown"])
        pick(model, "row:catalog:a:movie:top")
        XCTAssertEqual(layout.rows.map(\.text), ["Show", "Move up", "Move down", "Move to the top"])
        pick(model, "flip")
        XCTAssertEqual([layout.step, layout.opening], ["rows", "row:catalog:a:movie:top"], "the focus stays with the row")
        pick(model, "row:catalog:a:movie:top")
        pick(model, "up")
        XCTAssertEqual(layout.rows.prefix(2).map(\.id), ["row:catalog:a:movie:top", "row:resume"])
        pick(model, "row:catalog:a:movie:top")
        XCTAssertEqual(layout.reachable, ["flip", "up", "down", "top"], "the TV keeps impossible moves focusable")
        pick(model, "up")
        pick(model, "top")
        XCTAssertEqual(layout.rows.map(\.id), ["flip", "up", "down", "top"], "a move past the edge keeps the action list open")
        XCTAssertTrue(layout.back())
        XCTAssertEqual(layout.rows.prefix(2).map(\.id), ["row:catalog:a:movie:top", "row:resume"])
        XCTAssertFalse(layout.back())
        await until("saved") { self.saved == ["homeLayout"] }
        XCTAssertEqual(server.bodies("PATCH /api/settings"), [["homeLayout": ["order": ["catalog:a:movie:top", "resume", "confirm", "gone"], "hidden": [], "feeds": ["x"], "filters": []]]], "two quick changes are one write")
        XCTAssertFalse(layout.back())
    }

    func testTheRowToConfirmIsOnlyShownOrHidden() async {
        let model = await model()
        press(model, .browsing, "homeLayout")
        pick(model, "row:confirm")
        XCTAssertEqual(model.layout.rows.map(\.id), ["flip"])
    }

    func testARefusedArrangementIsReadAgain() async {
        let model = await model()
        server.on("PATCH /api/settings", ["error": "Not now"], status: 409)
        press(model, .browsing, "homeLayout")
        pick(model, "row:resume")
        pick(model, "down")
        XCTAssertEqual(model.layout.rows.first?.id, "row:catalog:a:movie:top")
        await until("back") { model.layout.rows.first?.text == "Not now" }
        XCTAssertEqual(model.layout.rows[1].id, "row:resume")
        XCTAssertEqual(value(model, .browsing, "homeLayout"), "Not now")
    }

    func testTheUsualArrangementComesFromTheServer() async {
        let model = await model()
        press(model, .browsing, "homeLayout")
        let before = server.lines.filter { $0 == "GET /api/home/layout" }.count
        pick(model, "reset")
        await until("read") { self.server.lines.filter { $0 == "GET /api/home/layout" }.count == before + 1 }
        XCTAssertEqual(server.bodies("PATCH /api/settings"), [["homeLayout": .null]])
    }

    func testAnOlderServerHasNoArrangement() async {
        let model = await model()
        server.on("GET /api/home/layout", [:], status: 404)
        await model.layout.load()
        XCTAssertEqual(value(model, .browsing, "homeLayout"), english("tv_home_layout_unavailable"))
        press(model, .browsing, "homeLayout")
        XCTAssertNil(model.panel)
    }

    func testAnInitialLayoutFailureCanBeOpenedAndRetried() async {
        answers([:])
        server.on("GET /api/home/layout", ["error": "No layout"], status: 500)
        let model = SettingsModel(client(server), Account(["username": "Ann"]), Preferences(), english, about: .init(version: "1", device: "", plays: ""), pause: quick)
        model.load()
        await until("failed read") { model.layout.isReady && model.layout.summary == "No layout" }
        press(model, .browsing, "homeLayout")
        XCTAssertNotNil(model.panel)
        server.on("GET /api/home/layout", ["rows": [["id": "resume", "kind": "builtin", "label": "home.continue", "shown": true, "added": true]],
                                           "layout": ["order": [], "hidden": [], "feeds": []]])
        await model.layout.load()
        XCTAssertEqual(model.layout.rows.first?.text, "Continue watching")
    }

    // Subtitles

    func testSubtitlesAreStyledStepByStep() async {
        let model = await model()
        XCTAssertEqual(value(model, .languages, "subtitleStyle"), english("settings_subtitle_position_default"))
        press(model, .languages, "subtitleStyle")
        XCTAssertEqual(model.panel?.rows.map(\.id), ["size", "color", "textOpacity", "background", "edge", "position", "hdr", "reset"], "no background has no strength")
        XCTAssertEqual(model.panel?.start, "size")
        model.panel?.rows[0].step?(-1)
        XCTAssertEqual(model.panel?.rows[0].under, english.percent(75))
        model.panel?.rows[0].step?(-1)
        XCTAssertEqual(model.panel?.rows[0].under, english.percent(200), "it goes round")
        let shown = model.panel!.rows[0]
        shown.step?(1)
        shown.step?(1)
        XCTAssertEqual(model.panel?.rows[0].under, english.percent(100), "quick presses on a row drawn before them count too")
        model.panel?.rows[0].step?(-2)
        pick(model, "background")
        XCTAssertTrue(model.panel!.rows.contains { $0.id == "backgroundOpacity" })
        pick(model, "color")
        XCTAssertEqual(value(model, .languages, "subtitleStyle"), "\(english.percent(200)) · Yellow")
        await until("saved") { self.saved == ["subtitleStyle"] }
        XCTAssertEqual(server.bodies("PATCH /api/settings").last, ["subtitleStyle": ["size": 200, "color": "yellow", "textOpacity": 100, "background": "box", "backgroundOpacity": 75, "edge": "shadow", "position": 0]])
    }

    func testHdrGetsAStyleOfItsOwn() async {
        let model = await model(["subtitleStyle": ["size": 150]])
        press(model, .languages, "subtitleStyle")
        pick(model, "hdr")
        XCTAssertEqual(model.panel?.rows[0].text, english("settings_subtitle_editing_hdr"))
        XCTAssertEqual(model.panel?.rows.first { $0.id == "textOpacity" }?.under, english.percent(75))
        pick(model, "size")
        XCTAssertEqual(model.shown["subtitleStyleHdr"]["size"], 200)
        XCTAssertEqual(model.shown["subtitleStyle"]["size"], 150)
        pick(model, "which")
        XCTAssertEqual(model.panel?.rows.first { $0.id == "size" }?.under, english.percent(150))
        pick(model, "reset")
        XCTAssertTrue(model.shown["subtitleStyle"].isNull && model.shown["subtitleStyleHdr"].isNull)
    }

    func testResettingBothSubtitleStylesIsOneWrite() async {
        let model = await model(["subtitleStyle": ["size": 150], "subtitleStyleHdr": ["size": 200]])
        press(model, .languages, "subtitleStyle")
        pick(model, "reset")
        await until("saved") { self.saved == ["subtitleStyle"] }
        XCTAssertEqual(server.bodies("PATCH /api/settings"), [["subtitleStyle": .null, "subtitleStyleHdr": .null]])
    }

    func testAChildNeverShowsOrAsksForTrakt() async {
        let model = await model(account: ["username": "Kid", "child": true])
        XCTAssertFalse(model.rows(.account).contains { $0.id == "trakt" })
        XCTAssertFalse(model.trakt.rows.contains { $0.text == english("common_loading") })
        XCTAssertFalse(server.lines.contains("GET /api/trackers"))
    }

    func testTraktHiddenByAnOlderServerClosesItsPanel() async {
        let model = await model()
        press(model, .account, "trakt")
        XCTAssertNotNil(model.panel)
        server.on("GET /api/trackers", [:], status: 404)
        await model.trakt.look()
        XCTAssertNil(model.panel)
    }
}

@MainActor final class TraktTests: XCTestCase {
    private let server = FakeServer()
    private var said: [String] = []
    private let able: [String: JSON] = ["enabled": true, "clientIdConfigured": true, "keyAvailable": true]

    private func overview(_ link: JSON? = nil) -> JSON { .object(able.merging(["links": .array(link.map { [$0.with("provider", "trakt")] } ?? [])]) { $1 }) }
    private func model(_ link: JSON? = nil, connection: JSON = ["status": "none"]) async -> TraktModel {
        server.on("GET /api/trackers", overview(link))
        server.on("GET /api/trackers/trakt/connect", connection)
        let made = TraktModel(client(server), english, pause: quick)
        made.said = { [weak self] in self?.said.append($0) }
        await made.look()
        await made.load()
        return made
    }
    private func press(_ model: TraktModel, _ id: String, line: UInt = #line) {
        guard let row = model.rows.first(where: { $0.id == id }), row.enabled else { return XCTFail("no \(id) in \(model.rows.map(\.id))", line: line) }
        row.act()
    }

    func testConnectingWithACode() async {
        let model = await model()
        XCTAssertEqual(model.summary, english("trakt_not_linked"))
        XCTAssertEqual(model.start, "connect")
        server.on("POST /api/trackers/trakt/connect", ["status": "pending", "userCode": "AB12", "verificationUrl": "https://trakt.tv/activate"])
        server.on("GET /api/trackers/trakt/connect", ["status": "pending", "userCode": "AB12", "verificationUrl": "https://trakt.tv/activate"])
        press(model, "connect")
        await until("code") { model.step == "pending" }
        XCTAssertEqual(model.rows.first { $0.kind == .code }.map { [$0.lead, $0.text, $0.under, $0.after] }, [english("trakt_code_lead"), "AB12", "https://trakt.tv/activate", english("trakt_waiting")])
        XCTAssertEqual(model.start, "cancel")
        server.on("GET /api/trackers", overview(["serviceUserName": "ann"]))
        server.on("GET /api/trackers/trakt/connect", ["status": "linked", "serviceUserName": "ann"])
        await until("linked") { model.start == "sync" }
        XCTAssertEqual(said, [english("trakt_linked_notice", "ann")])
        XCTAssertEqual(model.summary, english("trakt_linked_as", "ann"))
    }

    func testACodeCanBeGivenUpOrRunOut() async {
        let model = await model(connection: ["status": "pending", "userCode": "AB12"])
        server.on("DELETE /api/trackers/trakt/connect", [:])
        press(model, "cancel")
        await until("given up") { model.start == "connect" }
        let late = await self.model(connection: ["status": "expired"])
        XCTAssertEqual(late.rows.first?.text, english("trakt_expired"))
        XCTAssertEqual(late.start, "connect")
    }

    func testDisconnectingIsAskedFirst() async {
        let model = await model(["serviceUserName": "ann", "pending": 2, "skipped": 1])
        XCTAssertEqual(said, [], "an old connection is no news")
        XCTAssertTrue(model.rows.map(\.text).contains(english.count("trakt_pending", 2)))
        XCTAssertTrue(model.rows.map(\.text).contains(english("trakt_not_synced")))
        press(model, "disconnect")
        XCTAssertEqual(model.start, "cancel")
        XCTAssertFalse(model.back(), "Back closes the whole Trakt panel while confirmation is open")
        await model.load()
        press(model, "disconnect")
        server.on("DELETE /api/trackers/trakt", [:])
        server.on("GET /api/trackers", overview())
        press(model, "disconnect")
        await until("gone") { model.start == "connect" }
        XCTAssertEqual(said, [english("trakt_disconnected")])
    }

    func testTheHistoryIsFollowedWhileItIsRead() async {
        let model = await model(["serviceUserName": "ann"])
        server.on("POST /api/trackers/trakt/sync", [:])
        server.on("GET /api/trackers", overview(["serviceUserName": "ann", "syncing": true]))
        press(model, "sync")
        await until("reading") { model.rows.map(\.text).contains(english("trakt_syncing")) }
        XCTAssertEqual(model.start, "disconnect")
        server.on("GET /api/trackers", overview(["serviceUserName": "ann", "lastSyncAt": "2026-12-26T10:00:00.000Z"]))
        await until("read") { model.rows.contains { $0.text.hasPrefix("Last synced ") } }
    }

    func testServersThatCannotConnect() async {
        server.on("GET /api/trackers", ["enabled": true, "clientIdConfigured": false, "keyAvailable": true, "links": []])
        let model = TraktModel(client(server), english, pause: quick)
        await model.look()
        XCTAssertEqual(model.summary, english("trakt_no_client_id"))
        XCTAssertEqual(model.reachable, [])
        server.on("GET /api/trackers", [:], status: 404)
        await model.look()
        XCTAssertTrue(model.hidden)
    }
}

@MainActor final class ProfilesTests: XCTestCase {
    private let server = FakeServer()
    private var switched = 0, emptied = 0

    private func one(_ id: String, _ unlock: String = "none", _ more: JSON = [:]) -> JSON { .object(["id": .string(id), "username": .string(id.capitalized), "unlock": .string(unlock)].merging(more.fields ?? [:]) { $1 }) }
    private func answer(_ all: [JSON]) { server.on("GET /api/profiles", ["profiles": .array(all), "canAdd": true, "canSignOut": true, "canRemove": true]) }
    private func model(_ all: [JSON], child: Bool = false, chooser: Bool = false, asksCode: Bool = false) async -> ProfilesModel {
        answer(all)
        let made = ProfilesModel(client(server), english, child: child, chooser: chooser, asksCode: asksCode, pause: quick, empty: { [weak self] in self?.emptied += 1 }) { [weak self] in self?.switched += 1 }
        await made.load()
        return made
    }
    private func refuse(_ path: String, _ status: Int, _ key: String, _ vars: JSON = [:]) { server.on("POST /api/profiles/" + path, ["messageKey": .string(key), "vars": vars], status: status) }

    func testAnOpenProfileIsSwitchedAtOnce() async {
        let model = await model([one("ann", "password", ["current": true]), one("ben")])
        XCTAssertEqual(model.start, "ben")
        model.choose(model.profiles[0])
        XCTAssertEqual(model.step, .choose, "whoever is signed in stays")
        server.on("POST /api/profiles/switch", ["username": "Ben"])
        model.choose(model.profiles[1])
        XCTAssertEqual(model.step, .busy)
        await until("switched") { self.switched == 1 }
        XCTAssertEqual(server.bodies("POST /api/profiles/switch"), [["id": "ben"]])
    }

    /// Somebody signed in without being remembered: there is only the button to add an account.
    func testADeviceThatRemembersNobodyIsNotLoading() async {
        XCTAssertTrue(ProfilesModel(client(server), english) {}.isLoading)
        let model = await model([])
        XCTAssertFalse(model.isLoading)
        XCTAssertFalse(model.nobody)
        XCTAssertEqual(model.start, ProfilesModel.adding)
    }

    func testAPin() async {
        let model = await model([one("ben", "pin")])
        model.choose(model.profiles[0])
        XCTAssertEqual(model.title, english("profiles_pin_for", "Ben"))
        (1...9).forEach(model.press)
        XCTAssertEqual(model.pin, "12345678")
        model.erase()
        refuse("switch", 401, "err.badPin")
        model.confirm()
        await until("refused") { model.error == english("err_bad_pin") }
        XCTAssertEqual(model.pin, "")
        XCTAssertEqual(server.bodies("POST /api/profiles/switch"), [["id": "ben", "pin": "1234567"]])
        model.press(1)
        XCTAssertNil(model.error)
        refuse("switch", 403, "err.pinLocked")
        model.confirm()
        await until("locked") { model.hint == english("profiles_pin_locked") }
        XCTAssertTrue(model.back())
        XCTAssertEqual([model.start], ["ben"])
        XCTAssertFalse(model.back())
    }

    func testTooManyAttemptsCountDown() async {
        let model = await model([one("ben", "password")])
        model.choose(model.profiles[0])
        XCTAssertEqual(model.hint, english("profiles_set_pin_to_switch"))
        refuse("switch", 429, "err.tooManyAttempts", ["seconds": 20])
        model.password = "x"
        model.confirm()
        await until("waits") { !model.canSend }
        XCTAssertEqual(model.error, english("err_too_many_attempts", model.wait))
        await until("over") { model.canSend }
        XCTAssertEqual(model.error, english("err_too_many_attempts", 20), "the warning keeps its original seconds")
    }

    func testTooManyPinAttemptsCountDownAndDigitsDoNotHideTheWarning() async {
        let time = ManualTime()
        answer([one("ben", "pin")])
        let model = ProfilesModel(client(server), english, pause: { try await time.pace.wait(Double($0.components.seconds)) }) {}
        await model.load()
        model.choose(model.profiles[0])
        for digit in [1, 2, 3, 4] { model.press(digit) }
        refuse("switch", 429, "err.tooManyAttempts", ["seconds": 2])
        model.confirm()
        await time.settle()
        XCTAssertEqual(model.wait, 2)
        XCTAssertEqual(model.error, english("err_too_many_attempts", 2))
        model.press(5)
        XCTAssertEqual(model.error, english("err_too_many_attempts", 2))
        await time.step(1)
        XCTAssertEqual(model.wait, 1)
        XCTAssertEqual(model.error, english("err_too_many_attempts", 1))
        await time.step(1)
        XCTAssertTrue(model.canSend)
        XCTAssertEqual(model.error, english("err_too_many_attempts", 2))
    }

    func testAWrongPinDoesNotSignAnybodyOut() async {
        answer([one("ben", "pin")])
        refuse("switch", 401, "err.badPin")
        let client = client(server)
        nonisolated(unsafe) var left = false
        client.onSignedOut { left = true }
        try? await client.switchProfile("ben", [:])
        XCTAssertFalse(left)
    }

    func testAnAccountIsTakenOffTheDevice() async {
        let model = await model([one("ann"), one("ben"), one("cid", "none", ["current": true])])
        model.remove(model.profiles[2])
        XCTAssertEqual(model.step, .choose)
        model.remove(model.profiles[0])
        XCTAssertEqual(model.title, english("profiles_remove_title", "Ann"))
        server.on("POST /api/profiles/forget", [:])
        answer([one("ben"), one("cid", "none", ["current": true])])
        model.confirm()
        await until("gone") { model.step == .choose }
        XCTAssertEqual(model.start, "ben", "the neighbour takes the focus")
        XCTAssertEqual(switched, 0)
    }

    func testAChildRemovesAndAddsNobody() async {
        let model = await model([one("ann", "pin")], child: true)
        model.remove(model.profiles[0])
        XCTAssertEqual(model.step, .choose)
        XCTAssertFalse(model.canAdd)
    }

    func testAChooserNeedsSomebody() async {
        let full = await model([one("ann")], chooser: true)
        XCTAssertEqual(full.title, english("profiles_who_is_watching"))
        XCTAssertTrue(full.back(), "there is nothing behind it")
        _ = await model([], chooser: true)
        XCTAssertEqual(emptied, 1)
        server.on("GET /api/profiles", ["messageKey": "err.notSignedIn"], status: 401)
        await full.load()
        XCTAssertEqual(emptied, 2)
        server.on("GET /api/profiles", [:], status: 500)
        await full.load()
        XCTAssertEqual(full.failure, english("tv_err_generic"))
    }

    func testPicturesAndColours() {
        XCTAssertEqual(Profile.picture(["kind": "preset", "id": "fox"])?.path, "/avatars/fox.svg")
        XCTAssertEqual(Profile.picture(["kind": "custom", "url": "/api/avatar/1"])?.drawn, false)
        XCTAssertNil(Profile.picture(.null))
        XCTAssertEqual(["probe", " Ondřej ", "someone with a long name"].map { String(Profile.color($0), radix: 16).uppercased() }, ["8A5A2B", "9B3F36", "704C9B"])
    }

    func testAnAskedSecondFactorKeepsThePasswordUntilTheCodeStepIsLeft() async {
        let profiles = await model([one("ben", "password")], asksCode: true)
        profiles.choose(profiles.profiles[0])
        refuse("switch", 401, "err.secondFactorRequired")
        profiles.password = "secret"
        profiles.confirm()
        await until("code") { profiles.step == .code(profiles.profiles[0]) }
        XCTAssertEqual(profiles.password, "secret")
        XCTAssertNil(profiles.hint)

        profiles.code = "123 456"
        server.on("POST /api/profiles/switch", ["username": "Ben"])
        profiles.confirm()
        await until("switched") { self.switched == 1 }
        XCTAssertEqual(server.bodies("POST /api/profiles/switch").last, ["id": "ben", "password": "secret", "code": "123456"])
    }

    func testAnAskedRecoveryCodeAndABadCode() async {
        let profiles = await model([one("ben", "password")], asksCode: true)
        profiles.choose(profiles.profiles[0])
        refuse("switch", 401, "err.secondFactorRequired")
        profiles.password = "secret"
        profiles.confirm()
        await until("code") { if case .code = profiles.step { return true } else { return false } }
        profiles.code = "ABCD-EFGH"
        refuse("switch", 401, "err.badCode")
        profiles.confirm()
        await until("bad code") { profiles.error == english("err_bad_code") }
        XCTAssertEqual(profiles.password, "secret")
        XCTAssertEqual(profiles.code, "")
        server.on("POST /api/profiles/switch", ["username": "Ben"])
        profiles.code = "ABCD-EFGH"
        profiles.confirm()
        await until("switched") { self.switched == 1 }
        XCTAssertEqual(server.bodies("POST /api/profiles/switch").last?["recoveryCode"], "ABCD-EFGH")
        XCTAssertEqual(server.bodies("POST /api/profiles/switch").last?["password"], "secret")
    }

    func testLeavingTheCodeStepClearsTheKeptPassword() async {
        let profiles = await model([one("ben", "password")], asksCode: true)
        profiles.choose(profiles.profiles[0])
        refuse("switch", 401, "err.secondFactorRequired")
        profiles.password = "secret"
        profiles.confirm()
        await until("code") { if case .code = profiles.step { return true } else { return false } }
        profiles.code = "123456"
        XCTAssertTrue(profiles.back())
        XCTAssertEqual(profiles.step, .choose)
        XCTAssertEqual(profiles.password, "")
        XCTAssertEqual(profiles.code, "")
    }

    func testRemovingNeverSendsACodeAndTheDefaultStillRefuses() async {
        let asking = await model([one("ben", "password")], asksCode: true)
        asking.remove(asking.profiles[0])
        asking.password = "secret"
        refuse("forget", 403, "err.secondFactorRequired")
        asking.confirm()
        await until("refused") { asking.error != nil }
        XCTAssertEqual(asking.step, .choose)
        XCTAssertEqual(server.bodies("POST /api/profiles/forget").last?["code"], .null)

        let plain = await model([one("cid", "password")])
        plain.choose(plain.profiles[0])
        plain.password = "secret"
        refuse("switch", 403, "err.secondFactorRequired")
        plain.confirm()
        await until("old refusal") { plain.error == english("tv_switch_second_factor") }
        XCTAssertEqual(plain.step, .choose)
    }

    func testCancellingAnAvatarChoiceDoesNotApplyIt() async {
        server.on("GET /api/avatar/presets", ["presets": ["fox"]])
        server.on("PATCH /api/auth/avatar", ["avatar": ["kind": "preset", "id": "fox"]])
        var applied: JSON?
        let model = AvatarModel(client(server), Account(["username": "Ann"]), english) { applied = $0 }
        let choice = Task { await model.choose("fox") }
        choice.cancel()
        await choice.value
        try? await Task.sleep(for: .milliseconds(20))
        XCTAssertNil(applied)
        XCTAssertFalse(model.busy)
        XCTAssertNil(model.error)
    }
}
