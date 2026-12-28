import XCTest
@testable import OfflineCore

@MainActor final class IdleTests: XCTestCase {
    private let server = FakeServer()
    private func card(_ id: String, _ name: String, wide: String? = "/w") -> JSON {
        ["kind": "discovery", "key": .string(id), "type": "movie", "id": .string("tt00000" + id), "name": .string(name), "year": "2001", "wide": wide.map { .string($0 + id) } ?? .null]
    }
    private func rows(_ tonight: [JSON], _ recent: [JSON]) -> JSON { ["rows": ["tonight": ["items": .array(tonight)], "recent": ["items": .array(recent)]]] }
    private func model(_ minutes: String? = nil, minute: Double = 0.02, now: @escaping () -> ContinuousClock.Instant = { .now }) -> IdleModel {
        IdleModel(client(server, device: DeviceChoices(read: { $0 == "idleScreen" ? minutes : nil })), english, minute: .seconds(minute), each: .seconds(0.05), now: now)
    }

    func testTheRowsTakeTurnsAndATitleIsShownOnce() {
        let slides = IdleSlide.made([[card("1", "One"), card("2", "Two", wide: nil), card("3", "One"), card("4", "Four")], [card("5", "Five"), card("6", "Six")]], english)
        XCTAssertEqual(slides.map(\.card.name), ["One", "Five", "Six", "Four"])
        XCTAssertEqual(slides[0].image, "/w1")
        XCTAssertEqual(IdleSlide.made([(10..<50).map { card("\($0)", "Film \($0)") }], english).count, 20)
    }

    func testThePicturesComeWhenTheRemoteIsLeftAloneAndGoWithTheFirstPress() async {
        server.on("GET /api/home?rows=tonight,recent", rows([card("1", "One")], [card("2", "Two")]))
        let model = model("5"), running = Task { await model.run() }
        await until("shown") { model.slide?.card.name == "One" }
        XCTAssertEqual(model.coming?.card.name, "Two")
        await until("the next one") { model.slide?.card.name == "Two" }
        XCTAssertEqual(model.hide()?.name, "Two")
        XCTAssertNil(model.slide)
        await until("again") { model.slide != nil }
        running.cancel()
        await running.value
        XCTAssertNil(model.slide, "a film or another app takes them away")
    }

    func testNothingComesWhenItIsOffOrSomebodyIsHereOrThereIsNoPicture() async throws {
        server.on("GET /api/home?rows=tonight,recent", rows([card("1", "One")], []))
        var time = ContinuousClock.now
        let off = model("0"), here = model("5", now: { time }), tasks = [off, here].map { one in Task { await one.run() } }
        for _ in 0..<10 { try await Task.sleep(for: .milliseconds(25)); time += .seconds(0.08); here.touch() }
        XCTAssertNil(off.slide)
        XCTAssertNil(here.slide)
        XCTAssertTrue(server.lines.isEmpty)
        time += .seconds(0.1)
        await until("left alone") { here.slide != nil }
        tasks.forEach { $0.cancel() }
        server.forgetLog()
        server.on("GET /api/home?rows=tonight,recent", rows([card("1", "One", wide: nil)], []))
        let bare = model("5"), running = Task { await bare.run() }
        await until("asked twice") { self.server.lines.count >= 2 }
        XCTAssertNil(bare.slide)
        running.cancel()
    }

    func testACrashIsToldByItsSignalAndItsCalls() {
        let note = """
        5
        0   StremioOffline                      0x0000000104c3a1b8 $s14StremioOffline9crashNoteyySo + 120
        1   libsystem_platform.dylib            0x00000001a2b3c4d5 _sigtramp + 56
        2   StremioOffline                      0x0000000104c3b000 $s14StremioOffline6PlayerV4playyyF + 88
        3   StremioOffline                      0x0000000104c3c000 main + 12
        """
        let crash = Crash(note, app: "StremioOffline")
        XCTAssertEqual(crash?.context, ["exception": "SIGTRAP", "at": "$s14StremioOffline6PlayerV4playyyF + 88 < main + 12"])
        XCTAssertNil(Crash("", app: "StremioOffline"))
        XCTAssertNil(Crash("half a", app: "StremioOffline"))
    }
}
