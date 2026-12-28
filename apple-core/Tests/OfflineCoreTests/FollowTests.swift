import XCTest
@testable import OfflineCore

@MainActor final class FollowTests: XCTestCase {
    private let server = FakeServer()
    private var said: [String?] = []
    private var now: JSON = .null
    private let title = TitleRef("series", "tt2")
    private func rule(_ id: String, _ key: String, _ more: JSON = [:]) -> JSON {
        .object(["id": .string(id), "revision": 1, "operations": ["downloadToLibrary"], "nameKey": .string("rules.preset." + key)].merging(more.fields ?? [:]) { $1 })
    }
    private func model(_ follow: JSON = .null, selected: Episode? = Episode(2, 3), account: JSON = [:]) async -> FollowModel {
        let sound: JSON = ["policy": ["criteria": [["kind": "audioTier"]], "constraints": ["audio": ["mode": "preferred", "preferred": ["code": "cs"]]]]]
        server.on("GET /api/source-profiles", ["profiles": [rule("b", "balanced"), rule("mine", "myLanguage", sound), rule("odd", "best", ["template": "keywords"])]])
        server.on("GET /api/libraries", [["id": "one", "name": "One", "type": "series", "writable": true], ["id": "two", "name": "Two", "type": "mixed", "writable": true, "defaultSeries": true]])
        server.on("GET /api/progress", [["series": ["id": "tt2", "season": 1, "episode": 2]]])
        server.on("GET /api/follows/by-meta/series/tt2", ["follow": follow])
        server.on("POST /api/follows", ["id": "f", "enabled": true])
        server.on("PATCH /api/follows/f", ["id": "f", "enabled": true, "autoDownload": ["startMode": "new"]])
        server.on("DELETE /api/follows/f", ["ok": true])
        server.on("GET /api/follows/f/preview", ["count": 7])
        let videos: [JSON] = (1...4).map { ["id": .string("e\($0)"), "season": 1, "episode": .number(Double($0)), "released": .string($0 < 4 ? "2020-01-0\($0)" : "2099-01-01")] }
        let made = FollowModel(client(server), title, name: "Show", poster: "/p", addon: "a", selected: selected, videos: videos, follow: follow, Preferences(account), english,
                               changed: { [weak self] in self?.now = $0 }, done: { [weak self] in self?.said.append($0) })
        await made.load()
        return made
    }
    private func press(_ model: FollowModel, _ id: String, file: StaticString = #filePath, line: UInt = #line) {
        guard let row = model.rows.first(where: { $0.id == id }) else { return XCTFail("no row \(id) in \(model.rows.map(\.id))", file: file, line: line) }
        row.act()
    }

    func testOnlyNews() async {
        let model = await model()
        XCTAssertEqual(model.rows.map(\.id), ["notify", "download"])
        press(model, "notify")
        await until("followed") { self.said == [english("follow_followed")] }
        XCTAssertEqual(server.bodies("POST /api/follows"), [["type": "series", "id": "tt2", "name": "Show", "poster": "/p", "addonKey": "a"]])
        XCTAssertEqual(now["id"], "f")
    }

    func testDownloadsAreSetUpAndSaved() async {
        let model = await model()
        press(model, "download")
        XCTAssertEqual(model.rows.filter { $0.id.hasPrefix("rule:") }.map(\.id), ["rule:b", "rule:mine"], "a rule of another kind cannot wait for episodes")
        XCTAssertTrue(model.rows.first { $0.id == "rule:mine" }!.on)
        XCTAssertTrue(model.rows.first { $0.id == "wait" }!.text.hasSuffix(english.count("rules_wait_days", 2)))
        press(model, "wait")
        XCTAssertEqual(model.opening, "grace:0", "a forward option list starts on its first row")
        press(model, "grace:7")
        XCTAssertEqual(model.opening, "wait")
        press(model, "start")
        XCTAssertEqual(model.opening, "new")
        press(model, "ahead")
        XCTAssertEqual(model.opening, "ahead:1")
        press(model, "ahead:4")
        XCTAssertEqual([model.step, model.opening], ["start", "ahead"])
        XCTAssertTrue(model.back())
        XCTAssertEqual(model.rows.first { $0.kind == .quiet }?.text, english("follow_preview_count", 2), "from the episode being watched, only what is out")
        press(model, "library")
        XCTAssertEqual(model.opening, "library:one")
        XCTAssertTrue(model.back())
        XCTAssertEqual(model.opening, "library")
        press(model, "save")
        XCTAssertFalse(model.rows.first { $0.id == "save" }!.enabled, "Save is disabled while its request is in flight")
        await until("saved") { self.said == [english("follow_auto_on_hint")] }
        XCTAssertEqual(server.bodies("PATCH /api/follows/f"), [["autoDownload": ["startMode": "ahead", "aheadCount": 4, "graceDays": 7, "selection": ["profile": ["profileId": "mine", "revision": 1]], "target": ["libraryId": "two"]]]])
    }

    func testARuleThatDoesNotWaitSendsNoWait() async {
        let model = await model()
        press(model, "download")
        press(model, "rule:b")
        XCTAssertFalse(model.rows.contains { $0.id == "wait" })
        press(model, "start")
        press(model, "from")
        press(model, "save")
        await until("saved") { !self.said.isEmpty }
        let sent = server.bodies("PATCH /api/follows/f")[0]["autoDownload"]
        XCTAssertEqual(sent["graceDays"], 0)
        XCTAssertEqual([sent["startSeason"], sent["startEpisode"]], [2, 3])
    }

    func testAnEarlierSettingIsShownAndKept() async {
        let auto: JSON = ["startMode": "ahead", "aheadCount": 5, "graceDays": 3, "sourceProfile": ["profileId": "mine"], "selection": ["targetSettings": ["libraryId": "one", "subfolder": "Kids", "layout": "flat"]]]
        let model = await model(["id": "f", "enabled": true, "autoDownload": auto, "nextEpisode": ["season": 3, "episode": 1, "released": "2027-02-05T23:30:00Z"], "downloads": ["queued": 2, "waiting": 0, "completed": 4]])
        XCTAssertEqual(model.title, english("follow_dialog_title"))
        let said = model.rows.map(\.text)
        XCTAssertTrue(said[0].contains("2/5/27"), said[0])
        XCTAssertTrue(said[1].contains("One") && said[1].contains("Czech") && said[1].contains("3"), said[1])
        XCTAssertEqual(said[2], english("follow_count_queued", 2) + " · " + english("follow_count_completed", 4))
        press(model, "edit")
        await until("the server counts") { model.rows.contains { $0.text == english("follow_preview_count", 7) } }
        press(model, "save")
        await until("saved") { !self.said.isEmpty }
        XCTAssertEqual(server.bodies("PATCH /api/follows/f")[0]["autoDownload"]["target"], ["libraryId": "one", "subfolder": "Kids", "layout": "flat"])
        XCTAssertEqual(server.bodies("PATCH /api/follows/f")[0]["autoDownload"]["aheadCount"], 5)
    }

    func testAChangedAheadCountIsPreviewedAgainOnReturnToSetup() async {
        let auto: JSON = ["startMode": "ahead", "aheadCount": 3, "selection": ["targetSettings": ["libraryId": "one"]]]
        let model = await model(["id": "f", "enabled": true, "autoDownload": auto])
        press(model, "edit")
        press(model, "start")
        press(model, "ahead")
        press(model, "ahead:4")
        XCTAssertFalse(server.lines.contains { $0.contains("aheadCount=4") }, "the start list is not the setup page")
        XCTAssertTrue(model.back())
        await until("the new preview") { self.server.lines.contains { $0.hasPrefix("GET /api/follows/f/preview") && $0.contains("aheadCount=4") } }
        XCTAssertEqual(model.step, "setup")
    }

    func testPauseStopAndSomebodyElsesChange() async {
        let model = await model(["id": "f", "enabled": true])
        press(model, "paused")
        await until("paused") { self.server.bodies("PATCH /api/follows/f") == [["enabled": false]] }
        await until("answer") { model.step == "status+" }
        press(model, "unfollow")
        press(model, "no")
        XCTAssertEqual(model.opening, "unfollow")
        press(model, "unfollow")
        press(model, "yes")
        await until("stopped") { self.said == [nil] && self.now == .null }

        let other = await self.model(["id": "f", "enabled": true])
        server.on("PATCH /api/follows/f", ["error": "gone"], status: 404)
        press(other, "paused")
        await until("starts again") { other.step == "main" }
    }

    func testAFailureKeepsThePanel() async {
        let model = await model()
        server.on("POST /api/follows", ["error": "x"], status: 500)
        press(model, "notify")
        await until("wrong") { model.rows.last?.kind == .wrong }
        XCTAssertTrue(said.isEmpty)
    }
}
