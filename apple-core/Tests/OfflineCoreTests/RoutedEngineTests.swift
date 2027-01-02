import Foundation
import XCTest
@testable import OfflineCore

@MainActor private final class Diary { var lines: [String] = [] }

/// Writes down everything it is told. A spy for both sides of the door.
@MainActor private final class Spy: Engine {
    var happened: (EngineEvent) -> Void = { _ in }
    let name: String, shared: Diary
    var place: Double?
    var isReady = true, realSpeed = 1.0, takesSound = true
    init(_ name: String, _ shared: Diary) { (self.name, self.shared) = (name, shared) }
    private func note(_ what: String) { shared.lines.append("\(name) \(what)") }
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) { note("open \(url.path) \(Int(at)) \(playing)") }
    func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) { note("whole \(url.path) \(Int(at)) \(playing) sound \(sound ?? -1)") }
    func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) { note("online \(url.path)") }
    func play() { note("play") }
    func pause() { note("pause") }
    func seek(_ at: Double, exact: Bool) { note("seek \(Int(at))") }
    func setSpeed(_ speed: Double) { note("speed \(speed)") }
    func takeSound(_ index: Int) -> Bool { note("sound \(index)"); return takesSound }
    func takeSubtitle(_ index: Int?) { note("subtitle \(index ?? -1)") }
    func close() { note("close") }
}

@MainActor final class RoutedEngineTests: XCTestCase {
    private let diary = Diary(), server = FakeServer()
    private var log: [String] { diary.lines }
    private lazy var usual = Spy("usual", diary)
    private lazy var second = Spy("second", diary)
    private let refused = PlayerModel.Refused()
    private nonisolated static let sounds: JSON = [["language": "cs", "codec": "aac"], ["language": "en", "codec": "opus"]]
    private nonisolated static let whole: JSON = ["id": "p1", "mode": "direct", "engine": true, "url": "/api/media/1", "duration": 6000, "offset": 0, "audioTracks": sounds, "audioTrack": 1, "subtitleTracks": []]
    private static func remux(_ from: Double = 0) -> JSON {
        whole.with("engine", .null).with("mode", "remux").with("playlist", true).with("url", "/api/playback/p1/1/master.m3u8").with("offset", .number(from)).with("streamStart", .number(from))
    }
    private static let skills: JSON = ["h264": true, "containers": ["mp4"], "audioDecode": ["aac"], "engine": RoutedEngine.skills]

    private func make(_ answer: JSON = whole, start: Double = 0, patience: Double = 1000, breaks: Bool = false) async -> (PlayerModel, RoutedEngine) {
        for line in ["POST /api/progress", "POST /api/playback/p1/ping", "DELETE /api/playback/p1"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", answer)
        let one = client(server)
        let source = Source(OfflineCoreTests.stream("s1", ["localPath": "Films/One.mkv"]))!
        let order = PlayOrder(source: source, start: start, name: "One", line: "", poster: nil, key: "movie:one", kind: "movie", videoId: nil,
                              keeper: PlayKeeper(one, .title("movie:one", stableKey: nil, mediaSource: nil), server: nil), episode: nil)
        struct Broken: Error {}

        let engine = RoutedEngine(usual, second: try { if breaks { throw Broken() }; return self.second }(), patience: patience)
        let player = PlayerModel(one, engine, order, preferences: Preferences([:]), english, capabilities: Self.skills)
        player.refused = refused
        await player.start()
        return (player, engine)
    }
    private func until(_ what: String, line: UInt = #line, _ holds: () -> Bool) async {
        for _ in 0..<600 where !holds() { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(holds(), "\(what): \(log)", line: line)
    }

    func testTheServerNamesTheFilesOfTheSecondEngine() async {
        _ = await make(start: 40)
        XCTAssertEqual(server.bodies("POST /api/playback").first?["capabilities"]["engine"], RoutedEngine.skills)
        XCTAssertEqual(log, ["usual close", "second whole /api/media/1 40 true sound 1"])
        diary.lines = []
        let (_, engine) = await make(Self.whole.with("engine", .null))
        XCTAssertFalse(engine.isSecond)
        XCTAssertEqual(log, ["usual open /api/media/1 0 true"], "a file the usual engine plays")
    }

    func testAFailureGoesOnFromTheSamePlaceWithTheUsualEngine() async {
        let (player, engine) = await make()
        second.happened(.time(300.4))
        second.happened(.playing(true))
        player.pause()
        second.happened(.playing(false))
        server.on("POST /api/playback/p1/escalate", Self.remux(300))
        diary.lines = []
        second.happened(.unreadable)
        second.happened(.unreadable)
        await until("goes on") { self.log.contains { $0.hasPrefix("usual open") } }
        // Late words of the engine that has left.
        second.happened(.ended)
        second.happened(.time(5))
        XCTAssertFalse(engine.isSecond)
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate"), [["time": 300.4, "stalled": true, "audio": 1, "subtitle": .null]])
        XCTAssertEqual(log.first, "second close", "it lets go of the source first")
        // Film time 300.4 is 0.4 s of a stream that starts at 300, and the film was paused.
        XCTAssertEqual(log.last, "usual open /api/playback/p1/1/master.m3u8 0 false")
        usual.happened(.time(0.4))
        XCTAssertEqual(player.position, 300.4, accuracy: 0.01)
        XCTAssertNil(player.trouble)
        await player.close()
        // The same film does not make anybody wait for the same failure again.
        _ = await make(Self.remux())
        XCTAssertEqual(server.bodies("POST /api/playback").last?["capabilities"]["engine"], .null)
    }

    func testAServerThatWasAwayDoesNotBarTheFilm() async {
        server.on("POST /api/playback/p1/escalate") { _ in throw URLError(.cannotConnectToHost) }
        let (player, engine) = await make()
        second.happened(.time(300))
        diary.lines = []
        second.happened(.lost)
        await until("starts again") { self.log.contains { $0.hasPrefix("second whole") } }
        XCTAssertTrue(engine.isSecond)
        XCTAssertEqual(server.bodies("POST /api/playback").last?["capabilities"]["engine"], RoutedEngine.skills)
        XCTAssertTrue(refused.films.isEmpty)
        // A real failure later still costs only the repacking.
        server.on("POST /api/playback/p1/escalate", Self.remux(300))
        second.happened(.unreadable)
        await until("goes back") { !engine.isSecond }
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").last?["stalled"], true)
        XCTAssertTrue(refused.films.contains("Films/One.mkv"))
        XCTAssertNil(player.trouble)
    }

    func testASoundItDoesNotTakeComesFromTheServer() async {
        server.on("POST /api/playback/p1/track", Self.whole.with("audioTrack", 0))
        server.on("POST /api/playback/p1/escalate", Self.remux(50).with("audioTrack", 0))
        let (player, engine) = await make()
        second.happened(.time(50))
        second.takesSound = false
        await player.choose(.sound(0))
        XCTAssertFalse(engine.isSecond)
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").first?["audio"], 0)
        XCTAssertEqual(player.sound, 0)
        XCTAssertTrue(refused.films.isEmpty, "the film itself plays")
        XCTAssertNil(player.trouble)
    }

    func testASoundMissingAtTheStartComesFromTheServer() async {
        server.on("POST /api/playback/p1/track", Self.whole)
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, engine) = await make()
        second.happened(.soundMissing(1))
        await until("goes back") { !engine.isSecond }
        XCTAssertNil(player.trouble)
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").first?["audio"], 1)
    }

    func testAPlayEventWithoutClockProgressDoesNotHideAStall() async {
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, engine) = await make(patience: 0.05)
        second.happened(.playing(true))
        second.happened(.waiting(false))
        await until("repacked") { !engine.isSecond }
        await player.close()
    }

    func testTheSystemPlayerCanAlsoFailToStart() async {
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, _) = await make(Self.whole.with("engine", .null), patience: 0.05)
        await until("repacked") { player.descriptor["mode"].string == "remux" }
        await player.close()
    }

    func testTheLogSaysWhatWasAskedAndWhatThePlayerDidAfterIt() async {
        let engine = RoutedEngine(usual, second: self.second, wait: { _ in await Task.yield() })
        var said: [[String: String]] = []
        engine.notes = { said.append($0) }
        engine.sees = { ["buffer": "4 s"] }
        usual.place = 12.345
        engine.setSpeed(1)
        engine.setSpeed(1.05)
        engine.play()
        await until("looked") { said.count == 9 }
        engine.pause()
        XCTAssertEqual(said.map { $0["what"] }, ["speed", "play"] + Array(repeating: "look", count: 7) + ["pause"])
        XCTAssertEqual(said[0], ["what": "speed", "at": "12.35", "speed": "1.00", "to": "1.05", "buffer": "4 s"])
    }

    func testAStallCountsAsAFailure() async {
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, engine) = await make(patience: 0.05)
        second.happened(.time(1))
        second.happened(.waiting(true))
        await until("goes back") { !engine.isSecond }
        XCTAssertNil(player.trouble)
    }

    func testAPictureThatStandsPausedIsNoStall() async {
        let (player, engine) = await make(patience: 0.05)
        second.happened(.time(1))
        player.pause()
        second.happened(.waiting(true))
        try? await Task.sleep(for: .milliseconds(120))
        XCTAssertTrue(engine.isSecond)
    }

    func testAnEngineThatCannotBeMadeCostsOnlyTheRepacking() async {
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, _) = await make(breaks: true)
        await until("goes on") { self.log.contains { $0.hasPrefix("usual open") } }
        XCTAssertNil(player.trouble)
    }

    func testAFailureOfBothSaysSo() async {
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, _) = await make()
        second.happened(.unreadable)
        await until("goes back") { self.log.contains { $0.hasPrefix("usual open") } }
        usual.happened(.unreadable)
        await until("converts") { self.log.filter { $0.hasPrefix("usual open") }.count == 2 }
        usual.happened(.unreadable)
        await until("says so") { player.trouble != nil }
        XCTAssertEqual(log.filter { $0.hasPrefix("second whole") }.count, 1)
    }

    func testALowerQualityLeavesItAndTheOriginalComesBack() async {
        let (player, engine) = await make()
        second.happened(.time(50))
        server.on("POST /api/playback/p1/track", Self.remux().with("mode", "transcode").with("quality", 720))
        await player.choose(.height(720))
        XCTAssertFalse(engine.isSecond)
        XCTAssertEqual(player.quality, .height(720))
        server.on("POST /api/playback/p1/track", Self.whole)
        await player.choose(.original)
        XCTAssertTrue(engine.isSecond)
        XCTAssertFalse(refused.films.contains("Films/One.mkv"), "nothing failed")
    }

    func testAMissingStartupSoundCannotLeaveTheSameFileWaiting() async {
        let file = Self.whole.with("engine", .null)
        server.on("POST /api/playback/p1/track", file)
        server.on("POST /api/playback/p1/escalate", Self.remux())
        let (player, _) = await make(file)
        usual.happened(.soundMissing(1))
        await until("repacked") { player.descriptor["mode"].string == "remux" }
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").count, 1)
        await player.close()
    }

    func testAnotherEngineForTheSameAddressOpensTheFilmAgain() async {
        let (player, engine) = await make(Self.whole.with("engine", .null))
        usual.happened(.time(50))
        server.on("POST /api/playback/p1/track", Self.whole)
        usual.happened(.soundMissing(1))
        await until("opens") { engine.isSecond }
        XCTAssertEqual(log.last, "second whole /api/media/1 50 true sound 1")
        XCTAssertNil(player.trouble)
    }

    func testProtectedFilmsBetweenOrdinaryOnesNeverReachIt() {
        let engine = RoutedEngine(usual, second: self.second)
        let url = URL(string: "http://tv.test:8090/api/media/1")!
        engine.open(whole: url, cookies: [], at: 0, sound: nil, playing: true)
        diary.lines = []
        engine.open(online: URL(string: "http://tv.test:8090/api/online/1")!, cookies: [], client(server).licence(["id": "o1"]), at: 0, playing: true)
        engine.takeSubtitle(2)
        engine.pause()
        engine.play()
        engine.seek(40, exact: false)
        XCTAssertEqual(log, ["second close", "usual online /api/online/1", "usual subtitle 2", "usual pause", "usual play", "usual seek 40"])
        diary.lines = []
        engine.open(whole: url, cookies: [], at: 0, sound: nil, playing: true)
        XCTAssertEqual(log.first, "usual close")
    }
}
