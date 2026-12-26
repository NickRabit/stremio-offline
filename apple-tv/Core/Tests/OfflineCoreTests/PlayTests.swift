import XCTest
@testable import OfflineCore

@MainActor final class FakeEngine: Engine {
    var happened: (EngineEvent) -> Void = { _ in }
    var log: [String] = []
    var takesSound = false
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) { sounds.append(sound); log.append("open \(url.path) \(Int(at)) \(playing)") }
    var sounds: [Int?] = []
    func play() { log.append("play"); happened(.playing(true)) }
    func pause() { log.append("pause"); happened(.playing(false)) }
    func seek(_ at: Double) { log.append("seek \(Int(at))") }
    func setSpeed(_ speed: Double) { log.append("speed \(speed)") }
    func takeSound(_ index: Int) -> Bool { takesSound }
    func close() { log.append("close") }
}

@MainActor final class PlayTests: XCTestCase {
    private let server = FakeServer(), engine = FakeEngine()
    private nonisolated static let direct: JSON = ["id": "p1", "mode": "direct", "url": "/api/media/1", "duration": 6000, "audioTracks": [["language": "cs", "codec": "aac", "channels": 2], ["language": "en"]], "audioTrack": 0,
                                       "subtitleTracks": [["language": "cs", "forced": true]], "subtitleIds": ["a1": "b1"]]
    private static func stream(_ from: Double, _ url: String = "/api/playback/p1/1/index.m3u8") -> JSON {
        direct.with("mode", "transcode").with("playlist", true).with("url", .string(url)).with("offset", .number(from)).with("streamStart", .number(from))
    }

    private func player(_ made: JSON = direct, start: Double = 0, preferences: JSON = [:], place: PlayKeeper.Place = .title("movie:tt1234567", stableKey: "s", mediaSource: nil),
                        subtitles: [JSON] = [], path: String? = nil) async -> PlayerModel {
        for line in ["POST /api/progress", "POST /api/playback/p1/ping", "DELETE /api/playback/p1"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", made)
        server.on("GET /api/subtitles/movie/tt1234567", .array(subtitles))
        let one = client(server)
        let source = Source(OfflineCoreTests.stream("s1", ["addonName": "One", "localPath": path.map { .string($0) } ?? nil]))!
        let order = PlayOrder(source: source, start: start, name: "Film", line: "", poster: nil, key: "movie:tt1234567", kind: "movie", videoId: subtitles.isEmpty ? nil : "tt1234567", keeper: PlayKeeper(one, place, server: nil), episode: nil)
        let model = PlayerModel(one, engine, order, preferences: Preferences(preferences), english, capabilities: ["h264": true])
        await model.start()
        return model
    }
    private func saved() -> [Double] { server.bodies("POST /api/progress").compactMap { $0["position"].double } }
    private let next = EpisodeInfo(["season": 1, "episode": 2, "name": "Two"])!

    func testGoesOnWhereItWasLeftAndNeverSavesTheBeginning() async {
        let player = await player(start: 600)
        XCTAssertEqual(engine.log, ["open /api/media/1 600 true"])
        XCTAssertEqual(server.bodies("POST /api/playback").first?["time"], 600)
        await player.close()
        XCTAssertEqual(saved(), [], "the film never reached its start")
        XCTAssertTrue(server.lines.contains("DELETE /api/playback/p1"))
    }

    func testStoresWhereItStopped() async {
        let player = await player(start: 600)
        engine.happened(.playing(true))
        engine.happened(.time(605))
        XCTAssertEqual(player.position, 605)
        XCTAssertFalse(player.loading)
        player.pause()
        await until("saved on pause") { self.saved() == [605] }
        engine.happened(.time(640))
        await player.close()
        XCTAssertEqual(saved().last, 640)
        let last = server.bodies("POST /api/progress").last
        XCTAssertEqual(last?["final"], true)
        XCTAssertEqual(last?["key"], "movie:tt1234567")
        XCTAssertEqual(last?["stableKey"], "s")
        XCTAssertEqual(last?["title"], "Film")
    }

    func testAStreamCountsFromItsOwnBeginning() async {
        let player = await player(Self.stream(590), start: 600)
        XCTAssertEqual(engine.log, ["open /api/playback/p1/1/index.m3u8 10 true"])
        engine.happened(.time(12))
        XCTAssertEqual(player.position, 602)
    }

    func testDiagnosticsSayWhatTheServerDoes() async {
        func path(_ made: JSON) async -> PlayerModel.Fact { await player(made).facts.first { $0.id == "path" }! }
        let remux = Self.direct.with("mode", "remux")
        let direct = await path(Self.direct), whole = await path(remux.with("copy", ["video": true, "audio": true])), sound = await path(remux.with("copy", ["video": true, "audio": false])), all = await path(Self.stream(0))
        XCTAssertEqual([direct, whole, sound, all].map(\.value), ["direct", "remux", "audio", "transcode"].map { english("tv_path_" + $0) })
        XCTAssertEqual([direct, whole, sound, all].map(\.good), [true, false, false, false])
        let playing = await player(Self.direct)
        XCTAssertEqual(playing.pathLine, english("tv_path_direct"))
    }

    func testLanguagesAreKnownByAnyOfTheirNames() {
        XCTAssertEqual(["ger", "cze", "slo", "fre", "cs-CZ", "pt_BR", "English", "cz", "pol", "und", "none", "xx1"].map(Words.code), ["de", "cs", "sk", "fr", "cs", "pt", "en", "cs", "pl", nil, "none", nil])
        XCTAssertEqual(english.name(ofLanguage: "ger"), "German")
    }

    func testAShortMoveBackSaysWithSubtitlesWhatWasSaid() async {
        server.on("GET /api/subtitle/b1", { _ in Reply(body: Data("WEBVTT\n\n01:30.000 --> 01:50.000\nHallo".utf8)) })
        let german: [JSON] = [["subtitleId": "x", "lang": "fr"], ["subtitleId": "a1", "lang": "ger"]]
        let player = await player(preferences: ["subtitleLanguage": "de", "secondSubtitleLanguage": "none"], subtitles: german)
        engine.happened(.time(100))
        player.seek(94)
        await until("shown") { self.engine.happened(.time(95)); return player.cue == "Hallo" }
        XCTAssertEqual(player.subtitle, .off, "nothing was chosen")
        engine.happened(.time(100))
        XCTAssertEqual(player.cue, "", "the film is where it was")
        player.seek(60)
        engine.happened(.time(95))
        XCTAssertEqual(player.cue, "", "that was a move, not a question")
        let quiet = await self.player(preferences: ["subtitleLanguage": "de", "skipBackSubtitles": false], subtitles: german)
        engine.happened(.time(100))
        quiet.seek(94)
        engine.happened(.time(95))
        XCTAssertEqual(server.lines.filter { $0.hasPrefix("GET /api/subtitle/") }.count, 1)
    }

    func testMovesInAFileAtOnceAndInAStreamThroughTheServer() async {
        let file = await player()
        file.seek(9999)
        XCTAssertEqual(engine.log.last, "seek 5999")
        XCTAssertFalse(server.lines.contains("POST /api/playback/p1/seek"))

        engine.log = []
        let stream = await player(Self.stream(0))
        server.on("POST /api/playback/p1/seek", Self.stream(1200, "/api/playback/p1/2/index.m3u8"))
        engine.happened(.time(100))
        stream.seek(1100)
        stream.seek(1200)
        XCTAssertEqual(stream.position, 1200)
        engine.happened(.time(101))
        XCTAssertEqual(stream.position, 1200, "the old stream says nothing about the new place")
        await until("one move") { self.engine.log.last == "open /api/playback/p1/2/index.m3u8 0 true" }
        XCTAssertEqual(server.bodies("POST /api/playback/p1/seek").map { $0["time"] }, [1200])
    }

    func testAPausedFilmStaysPausedAfterAMove() async {
        let player = await player(Self.stream(0))
        server.on("POST /api/playback/p1/seek", Self.stream(1200, "/api/playback/p1/2/index.m3u8"))
        engine.happened(.time(100))
        player.pause()
        player.seek(1200)
        await until("moved") { self.engine.log.last == "open /api/playback/p1/2/index.m3u8 0 false" }
    }

    func testAnUnreadableFileIsRepackedThenConvertedThenGivenUp() async {
        let player = await player(start: 600)
        server.on("POST /api/playback/p1/escalate", Self.stream(600))
        engine.happened(.unreadable)
        await until("repacked") { self.engine.log.count == 2 }
        engine.happened(.unreadable)
        await until("converted") { self.engine.log.count == 3 }
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").map { $0["stalled"].isTrue }, [true, false])
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").map { $0["time"] }, [600, 600])
        engine.happened(.unreadable)
        await until("given up") { player.trouble == .unreadable }
    }

    func testALostPlaybackIsStartedOnceMoreAtTheSamePlace() async {
        let player = await player()
        engine.happened(.time(700))
        engine.happened(.lost)
        await until("again") { self.engine.log.last == "open /api/media/1 700 true" }
        engine.happened(.lost)
        await until("given up") { player.trouble == .network }
        await player.retry()
        XCTAssertNil(player.trouble)
        XCTAssertEqual(engine.log.last, "open /api/media/1 700 true")
    }

    func testAConversionThatStoppedEarlyIsNotTheEnd() async {
        let player = await player(Self.stream(0))
        var left = false
        player.leave = { left = true }
        server.on("GET /api/playback/p1/status", ["conversion": "short"])
        server.on("POST /api/playback/p1/seek", Self.stream(300))
        engine.happened(.time(300))
        engine.happened(.ended)
        await until("moved on") { self.engine.log.count == 2 }
        XCTAssertFalse(left)
        server.on("GET /api/playback/p1/status", ["conversion": "complete"])
        engine.happened(.time(5700))
        engine.happened(.ended)
        await until("closed") { left }
    }

    func testOffersTheNextEpisodeBeforeTheEnd() async {
        let player = await player(preferences: ["upNextAt": "sec60"])
        var went = 0
        player.next = next
        player.goOn = { went += 1 }
        engine.happened(.playing(true))
        engine.happened(.time(5900))
        XCTAssertFalse(player.offersNext)
        engine.happened(.time(5941))
        XCTAssertTrue(player.offersNext)
        player.takeNext(itself: true)
        XCTAssertEqual(went, 1)
        XCTAssertEqual(player.followed, 1)
    }

    func testAsksWhetherAnybodyStillWatches() async {
        let player = await player(preferences: ["stillWatching": "2"])
        player.next = next
        player.goOn = {}
        player.takeNext(itself: true)
        engine.happened(.time(5999))
        engine.happened(.ended)
        await until("asks") { player.asksStillWatching }
        player.takeNext()
        XCTAssertEqual(player.followed, 0)
        XCTAssertFalse(player.asksStillWatching)
    }

    func testSkipsTheIntro() async {
        server.on("GET /api/intro-segments", ["intro": ["start": 10, "end": 70]])
        let player = await player()
        engine.happened(.time(12))
        XCTAssertEqual(player.skip?.label, english("player_skip_intro"))
        XCTAssertEqual(player.skip?.end, 70)
        let itself = await self.player(preferences: ["skipSegmentsAuto": true])
        engine.happened(.playing(true))
        engine.happened(.time(12))
        XCTAssertEqual(itself.position, 70)
        engine.happened(.time(15))
        XCTAssertEqual(itself.position, 15, "gone back on purpose")
    }

    func testChangesSoundThroughTheServerOnlyWhenThePlayerCannot() async {
        let player = await player()
        engine.happened(.time(100))
        XCTAssertEqual(engine.sounds, [0], "the sound the account prefers, not the first one of the file")
        engine.takesSound = true
        await player.choose(.sound(1))
        XCTAssertEqual(player.sound, 1)
        XCTAssertFalse(server.lines.contains("POST /api/playback/p1/track"))
        engine.takesSound = false
        server.on("POST /api/playback/p1/track", Self.stream(100))
        await player.choose(.sound(0))
        XCTAssertEqual(server.bodies("POST /api/playback/p1/track"), [["audio": 0, "time": 100]])
        XCTAssertEqual(engine.log.last, "open /api/playback/p1/1/index.m3u8 0 true")
        server.on("POST /api/playback/p1/track", ["messageKey": "err.x"], status: 500)
        await player.choose(.sound(1))
        XCTAssertEqual(player.notice, english("player_track_kept"))
    }

    func testDrawsTheSubtitlesOfTheFile() async {
        let player = await player()
        let with = Self.direct.with("subtitleTrack", 0).with("sidecarUrl", "/api/playback/p1/sidecar.vtt?revision=1")
        server.on("POST /api/playback/p1/track", with)
        server.on("GET /api/playback/p1/sidecar.vtt") { _ in Reply(headers: ["x-sidecar-complete": "1"], body: Data("WEBVTT\n\n01:40.000 --> 01:50.000\nAhoj".utf8)) }
        engine.happened(.time(100))
        await player.choose(.embedded(0))
        XCTAssertEqual(engine.log.count, 1, "the picture goes on")
        await until("read") { self.engine.happened(.time(101)); return player.cue == "Ahoj" }
        XCTAssertEqual(player.subtitles.map(\.id), [.off, .embedded(0)])
        server.on("POST /api/playback/p1/track", Self.direct)
        await player.choose(.off)
        XCTAssertEqual(player.cue, "")
        XCTAssertTrue(server.bodies("POST /api/playback/p1/track").last?["subtitle"].isNull ?? false)
    }

    func testTheSleepTimerStopsTheFilmOrWaitsForItsEnd() async {
        let now = Date(timeIntervalSince1970: 0)
        XCTAssertEqual(Sleep.off.step(-1, now: now), .off)
        XCTAssertEqual(Sleep.off.step(1, now: now), .after(15, Date(timeIntervalSince1970: 900)))
        XCTAssertEqual(Sleep.after(120, now).step(1, now: now), .atEnd)
        XCTAssertEqual(Sleep.atEnd.step(1, now: now), .atEnd)

        let player = await player(preferences: ["upNextAt": "sec60"])
        var left = false
        player.next = next
        player.leave = { left = true }
        for _ in 0..<7 { player.cycleSleep() }
        XCTAssertEqual(player.sleep, .atEnd)
        engine.happened(.playing(true))
        engine.happened(.time(5990))
        XCTAssertFalse(player.offersNext, "nothing follows once the timer waits for the end")
        engine.happened(.ended)
        await until("left") { left }
        for _ in 0..<8 { player.cycleSleep() }
        XCTAssertEqual(player.sleep, .off, "after the last choice comes none")
    }

    func testAsksForAHeightAndForTheConversion() async {
        let player = await player()
        engine.happened(.time(100))
        server.on("POST /api/playback/p1/track", Self.stream(100).with("quality", 720))
        await player.choose(.height(720))
        XCTAssertEqual(server.bodies("POST /api/playback/p1/track"), [["quality": 720, "audio": 0, "subtitle": nil, "time": 100]])
        XCTAssertEqual(player.quality, .height(720))
        server.on("POST /api/playback/p1/escalate", Self.stream(100))
        await player.choose(.forced)
        XCTAssertEqual(player.quality, .forced)
        await player.choose(.original)
        XCTAssertEqual(player.quality, .original)
        XCTAssertEqual(server.lines.filter { $0 == "POST /api/playback" }.count, 2, "a forced conversion is left only by a new start")
    }

    func testSubtitlesOfAnAddonMoveAndAreMeasured() async {
        let player = await player(preferences: ["subtitleAutoSync": true, "subtitleMenuPreferredOnly": true, "subtitleLanguage": "de"], subtitles: [["subtitleId": "a1", "lang": "ger"], ["subtitleId": "a2", "lang": "fr"]], path: "A.mkv")
        server.on("GET /api/subtitle/b1", { _ in Reply(body: Data("WEBVTT\n\n00:10.000 --> 00:12.000\nHallo".utf8)) })
        server.on("POST /api/playback/p1/subtitle-sync", ["outcome": "shifted", "shift": 2, "stretch": 1])
        XCTAssertEqual(player.shortSubtitles.tracks.map(\.id), [.off, .addon("a1")])
        XCTAssertTrue(player.shortSubtitles.more)
        await player.choose(.addon("a1"))
        await until("measured") { player.timing == .shifted(2, stretch: 1) }
        engine.happened(.time(13))
        XCTAssertEqual(player.cue, "Hallo")
        player.step(delay: 1)
        XCTAssertEqual(player.delayLabel, "+0.25 s")
        player.undoTiming()
        engine.happened(.time(11))
        XCTAssertEqual(player.cue, "Hallo")
        XCTAssertNil(player.timingLine)
        for _ in 0..<200 { player.step(delay: -1) }
        XCTAssertEqual(player.delay, -30)
    }

    func testThePlayerRemembersItsSpeed() async {
        let player = await player()
        for _ in 0..<9 { player.step(speed: 1) }
        XCTAssertEqual(player.speed, 2)
        XCTAssertEqual(player.badges.last, "2×")
        XCTAssertEqual(engine.log.last, "speed 2.0")
    }

    func testAPlaybackTheServerForgotIsNoticed() async {
        let keeper = PlayKeeper(client(server), .item, server: ServerItem("L", "I", version: "V"))
        for line in ["POST /api/remote-libraries/L/items/I/playing", "PATCH /api/remote-libraries/L/items/I/state"] { server.on(line, ["ok": true]) }
        await keeper.begin("p9", at: 0, now: 0)
        await keeper.tick(20, 100, paused: false, now: 1)
        let lost = await keeper.lost
        XCTAssertTrue(lost)
        await keeper.finish()
        await keeper.tick(30, 100, paused: false, now: 50)
        XCTAssertEqual(server.bodies("POST /api/remote-libraries/L/items/I/playing").map { $0["event"].words }, ["start", "progress", "stop"])
        XCTAssertEqual(server.bodies("PATCH /api/remote-libraries/L/items/I/state").last?["mediaSourceId"], "V")
    }
}
