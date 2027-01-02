import XCTest
@testable import OfflineCore

@MainActor final class FakeEngine: Engine {
    var happened: (EngineEvent) -> Void = { _ in }
    var log: [String] = []
    var takesSound = false
    var pictures: [Bool] = []
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        sounds.append(sound)
        pictures.append(picture)
        log.append("open \(url.path) \(Int(at)) \(playing)")
    }
    var sounds: [Int?] = []
    var licence: OnlineLicence?
    func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) { self.licence = licence; log.append("online \(url.path) \(Int(at)) \(playing)") }
    func takeSubtitle(_ index: Int?) { log.append("subtitle \(index.map(String.init) ?? "off")") }
    func play() { log.append("play"); happened(.playing(true)) }
    func pause() { log.append("pause"); happened(.playing(false)) }
    func seek(_ at: Double, exact: Bool) { log.append("seek \(Int(at))") }
    var place: Double?
    var isReady = true
    var realSpeed = 1.0
    func setSpeed(_ speed: Double) { log.append("speed \(speed)") }
    func takeSound(_ index: Int) -> Bool { takesSound }
    func close() { log.append("close") }
}

private actor Waits {
    var all: [Double] = []
    func add(_ seconds: Double) { all.append(seconds) }
}

@MainActor final class PlayTests: XCTestCase {
    private let server = FakeServer(), engine = FakeEngine()
    private nonisolated static let direct: JSON = ["id": "p1", "mode": "direct", "url": "/api/media/1", "duration": 6000, "audioTracks": [["language": "cs", "codec": "aac", "channels": 2], ["language": "en"]], "audioTrack": 0,
                                       "subtitleTracks": [["language": "cs", "forced": true]], "subtitleIds": ["a1": "b1"]]
    private nonisolated static func stream(_ from: Double, _ url: String = "/api/playback/p1/1/index.m3u8") -> JSON {
        direct.with("mode", "transcode").with("playlist", true).with("url", .string(url)).with("offset", .number(from)).with("streamStart", .number(from))
    }

    private func player(_ made: JSON = direct, start: Double = 0, preferences: JSON = [:], place: PlayKeeper.Place = .title("movie:tt1234567", stableKey: "s", mediaSource: nil),
                        subtitles: [JSON] = [], path: String? = nil, capabilities: JSON = ["h264": true], tracks: [String: JSON] = [:],
                        pacing: (@Sendable (Double) async -> Void)? = nil) async -> PlayerModel {
        for line in ["POST /api/progress", "POST /api/playback/p1/ping", "DELETE /api/playback/p1"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", made)
        server.on("GET /api/subtitles/movie/tt1234567", .array(subtitles))
        let one = client(server)
        let source = Source(OfflineCoreTests.stream("s1", ["addonName": "One", "localPath": path.map { .string($0) } ?? nil]))!
        let order = PlayOrder(source: source, start: start, name: "Film", line: "", poster: nil, key: "movie:tt1234567", kind: "movie", videoId: subtitles.isEmpty ? nil : "tt1234567", keeper: PlayKeeper(one, place, server: nil), episode: nil)
            .with(start: nil, tracks: tracks)
        let asking = preferences["askUnderstood"].isNull ? preferences.with("askUnderstood", true) : preferences
        let model = PlayerModel(one, engine, order, preferences: Preferences(asking), english, capabilities: capabilities)
        if let pacing { model.wait = pacing }
        await model.start()
        return model
    }
    /// Time for what must not happen.
    private func settle() async { try? await Task.sleep(for: .milliseconds(80)) }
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

    // A phone holds the remote

    func testAPlaceFromALongerVersionStartsAShorterOneFromItsBeginning() async {
        _ = await player(start: 7000)
        XCTAssertEqual(server.bodies("POST /api/playback").map { $0["time"].double }, [7000])
        XCTAssertEqual(engine.log.first, "open /api/media/1 0 true")
    }

    func testAPhoneSeesWhatPlays() async {
        let player = await player(start: 600, subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]])
        XCTAssertEqual(player.live.phase, .buffering)
        engine.happened(.playing(true))
        engine.happened(.time(605))
        await until("subtitles") { player.live.subtitles.count == 2 }
        let live = player.live
        XCTAssertEqual(live.phase, .playing)
        XCTAssertEqual([live.position, live.duration, live.speed], [605, 6000, 1])
        XCTAssertEqual(live.title, "Film")
        XCTAssertEqual(live.audio.map(\.id), ["0", "1"])
        XCTAssertEqual(live.audio[0].label, "Czech · stereo")
        XCTAssertEqual(live.audioTrack, "0")
        XCTAssertEqual(live.subtitles.map(\.id), ["e0", "aa1"])
        XCTAssertFalse(live.moving)
        player.pause()
        XCTAssertEqual(player.live.phase, .paused)
        XCTAssertNil(live.next)
    }

    func testAPhoneSteersThePlayer() async {
        let player = await player(Self.stream(0))
        engine.happened(.playing(true))
        engine.happened(.time(100))
        XCTAssertTrue(player.run(live: .pause))
        XCTAssertFalse(player.wants)
        XCTAssertTrue(player.run(live: .resume))
        XCTAssertTrue(player.wants)
        XCTAssertTrue(player.run(live: .seek(300)))
        XCTAssertEqual(player.position, 300)
        XCTAssertTrue(player.live.moving, "the server prepares the place")
        XCTAssertTrue(player.run(live: .skip(-10)))
        XCTAssertEqual(player.position, 290)
        XCTAssertFalse(player.run(live: .next), "nothing follows")
        XCTAssertFalse(player.run(live: .audio("7")))
        XCTAssertFalse(player.run(live: .subtitle("nonsense")))
        XCTAssertTrue(player.run(live: .subtitle(nil)))
        var left = false, moved = false
        (player.leave, player.goOn) = ({ left = true }, { moved = true })
        player.next = next
        XCTAssertEqual(player.live.next, next.line)
        XCTAssertTrue(player.run(live: .next))
        XCTAssertTrue(moved)
        XCTAssertFalse(player.run(live: .next), "the next one is on its way")
        XCTAssertTrue(player.run(live: .stop))
        XCTAssertTrue(left)
    }

    func testStartsWithTheTracksThePhoneHad() async {
        for line in ["POST /api/progress", "DELETE /api/playback/p1"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", Self.direct)
        let one = client(server)
        let order = PlayOrder(source: Source(OfflineCoreTests.stream("s1"))!, start: 5, name: "Film", line: "", poster: nil, key: "movie:tt1", kind: "movie", videoId: nil, keeper: PlayKeeper(one, .item, server: nil), episode: nil)
            .with(start: 42, tracks: ["audioLanguage": "en", "subtitleLanguage": .null])
        let player = PlayerModel(one, engine, order, preferences: Preferences([:]), english, capabilities: [:])
        await player.start()
        let asked = server.bodies("POST /api/playback").first
        XCTAssertEqual(asked?["time"], 42)
        XCTAssertEqual(asked?["audioLanguage"], "en")
        XCTAssertEqual(asked?.fields?["subtitleLanguage"], .null)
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
        let player = await player(preferences: ["audioLanguage": "cs", "subtitleLanguage": "de", "secondSubtitleLanguage": "none"], subtitles: german)
        engine.happened(.time(100))
        player.seek(94)
        await until("shown") { self.engine.happened(.time(95)); return player.cue == "Hallo" }
        XCTAssertEqual(player.subtitle, .off, "nothing was chosen")
        engine.happened(.time(100))
        XCTAssertEqual(player.cue, "", "the film is where it was")
        player.seek(60)
        engine.happened(.time(95))
        XCTAssertEqual(player.cue, "", "that was a move, not a question")
        let quiet = await self.player(preferences: ["audioLanguage": "cs", "subtitleLanguage": "de", "skipBackSubtitles": false], subtitles: german)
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

    func testAStreamWhoseListNamesTheWholeFilmMovesLikeAFile() async {
        let model = await player(Self.stream(0).with("whole", true).with("streamStart", .null), start: 1200)
        XCTAssertTrue(engine.log.contains { $0.hasPrefix("open") && $0.contains("1200") }, "\(engine.log)")
        engine.happened(.playing(true))
        engine.happened(.time(1201))
        XCTAssertEqual(model.position, 1201)
        model.seek(5000)
        XCTAssertEqual(engine.log.last, "seek 5000")
        // Moved on the television itself.
        engine.happened(.time(300))
        engine.happened(.time(301))
        XCTAssertEqual(model.position, 301)
        await settle()
        XCTAssertTrue(server.bodies("POST /api/playback/p1/seek").isEmpty)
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

    func testAStreamWhoseSoundRunsWithoutAPictureIsConvertedOnlyOnce() async {
        let made = Self.stream(0).with("playing", ["videoCodec": "h264", "resolution": 1080])
        let player = await player(made)
        server.on("POST /api/playback/p1/escalate", made)
        engine.happened(.unreadable)
        await until("converted") { self.server.bodies("POST /api/playback/p1/escalate").count == 1 }
        XCTAssertEqual(engine.log.count, 2)
        engine.happened(.unreadable)
        await until("given up") { player.trouble == .unreadable }
        XCTAssertEqual(server.bodies("POST /api/playback/p1/escalate").count, 1)
    }

    func testAStreamTellsTheEngineWhetherTheServerSawAPicture() async {
        _ = await player(Self.stream(0).with("playing", ["videoCodec": "h264", "resolution": 1080]))
        XCTAssertEqual(engine.pictures.last, true)
        _ = await player(Self.stream(0))
        XCTAssertEqual(engine.pictures.last, false)
    }

    private func mediaPlayer() async -> PlayerModel {
        for line in ["POST /api/progress", "POST /api/playback/p1/ping", "DELETE /api/playback/p1"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", Self.direct)
        server.on("POST /api/remote-libraries/L/items/I/playing", ["ok": true])
        server.on("PATCH /api/remote-libraries/L/items/I/state", ["ok": true])
        let one = client(server)
        let order = PlayOrder(source: Source(OfflineCoreTests.stream("s1"))!, start: 0, name: "Film", line: "", poster: nil, key: "movie:tt1", kind: "movie",
                              videoId: nil, keeper: PlayKeeper(one, .item, server: ServerItem("L", "I", version: "V")), episode: nil)
        let model = PlayerModel(one, engine, order, preferences: Preferences([:]), english, capabilities: [:])
        await model.start()
        return model
    }

    func testARestartTellsTheMediaServerToStopTheOldPlayAndStartANewOne() async {
        let player = await mediaPlayer()
        let playing = "POST /api/remote-libraries/L/items/I/playing"
        engine.happened(.playing(true))
        engine.happened(.time(100))
        await until("first progress") { self.server.bodies(playing).contains { $0["event"].words == "progress" } }

        server.on("POST /api/playback", Self.direct.with("id", "p2"))
        await player.retry()
        engine.happened(.time(200))
        await until("retried") { self.server.bodies(playing).map { $0["event"].words }.suffix(2) == ["stop", "start"] }

        server.on("POST /api/playback", Self.direct.with("id", "p3"))
        engine.happened(.lost)
        engine.happened(.time(300))
        await until("recovered") { self.server.bodies(playing).filter { $0["event"].words == "start" }.count == 3 }

        server.on("POST /api/playback/p3/escalate", Self.stream(0).with("id", "p3"))
        await player.choose(.forced)
        await until("forced conversion") { player.quality == .forced }
        server.on("POST /api/playback", Self.direct.with("id", "p4"))
        await player.choose(.original)
        await until("new play") { self.server.bodies(playing).filter { $0["event"].words == "start" }.count == 4 }

        let reports = server.bodies(playing)
        XCTAssertEqual(reports.map { $0["event"].words }, ["start", "progress", "stop", "start", "stop", "start", "stop", "start"])
        let starts = reports.filter { $0["event"].words == "start" }
        let stops = reports.filter { $0["event"].words == "stop" }
        XCTAssertEqual(Set(starts.compactMap { $0["playId"].string }).count, 4)
        XCTAssertEqual(stops.compactMap { $0["playId"].string }, Array(starts.prefix(3).compactMap { $0["playId"].string }))
    }

    func testAStallIsReportedAsPausedWithoutChangingThePlayIntent() async {
        let player = await mediaPlayer()
        let playing = "POST /api/remote-libraries/L/items/I/playing"
        engine.happened(.playing(true))
        engine.happened(.time(100))
        await until("playing") { self.server.bodies(playing).last { $0["event"].words == "progress" }?["paused"] == false }

        engine.happened(.waiting(true))
        engine.happened(.playing(false))
        await until("paused during the stall") { self.server.bodies(playing).last { $0["event"].words == "progress" }?["paused"] == true }
        XCTAssertTrue(player.wants)
        XCTAssertTrue(player.isMeantToPlay)

        engine.happened(.waiting(false))
        engine.happened(.playing(true))
        await until("playing again") { self.server.bodies(playing).last { $0["event"].words == "progress" }?["paused"] == false }
        XCTAssertTrue(player.wants)
        XCTAssertTrue(player.isMeantToPlay)
    }

    func testARealEndWritesTheLastPositionAndLeavesThePlaybackForTheWayBack() async {
        let player = await player()
        var left = false
        player.leave = { left = true }
        player.next = next
        engine.happened(.playing(true))
        engine.happened(.time(5990))
        engine.happened(.ended)
        let oldKey = player.order.key
        await until("the end is written") { self.server.bodies("POST /api/progress").contains { $0["key"].words == oldKey && $0["position"] == 5990 } }
        XCTAssertFalse(server.lines.contains("DELETE /api/playback/p1"))
        XCTAssertFalse(left)
        XCTAssertTrue(player.offersNext)
        server.on("POST /api/playback", Self.direct.with("id", "p2"))
        let following = PlayOrder(source: player.order.source, start: 0, name: "Next", line: "", poster: nil, key: "movie:tt2", kind: "movie", videoId: nil,
                                  keeper: PlayKeeper(client(server), .title("movie:tt2", stableKey: nil, mediaSource: nil), server: nil), episode: nil)
        await player.take(following)
        XCTAssertEqual(engine.log.last, "open /api/media/1 0 true")
        engine.happened(.time(1))
        await player.close()
        await settle()
        XCTAssertEqual(server.bodies("POST /api/progress").filter { $0["key"].words == oldKey && $0["final"].isTrue }.count, 1, "closing writes it only once")
        XCTAssertEqual(server.bodies("POST /api/progress").filter { $0["key"].words == "movie:tt2" && $0["final"].isTrue }.count, 1)
    }

    func testARefusedMoveEndsTheSubtitlesForTheReplayedSeconds() async {
        server.on("GET /api/subtitle/b1", { _ in Reply(body: Data("WEBVTT\n\n01:35.000 --> 01:55.000\nHallo".utf8)) })
        let player = await player(Self.stream(0), preferences: ["audioLanguage": "cs", "subtitleLanguage": "de", "secondSubtitleLanguage": "none"], subtitles: [["subtitleId": "a1", "lang": "ger"]])
        engine.happened(.time(100))
        server.on("POST /api/playback/p1/seek", ["error": "no"], status: 500)
        player.seek(94)
        await until("refused move") { player.notice == english("player_seek_restored") }
        await until("replayed subtitles fetched") { self.server.lines.filter { $0.hasPrefix("GET /api/subtitle/b1") }.count == 1 }

        engine.happened(.time(110))
        server.on("POST /api/playback/p1/seek", Self.stream(0))
        player.seek(105)
        await until("moved again") { self.engine.log.filter { $0.hasPrefix("open ") }.count == 2 }
        engine.happened(.time(106))
        XCTAssertEqual(player.cue, "Hallo")
    }

    func testChangingToAnExpiredSourceLooksItUpOnceAndTriesAgain() async {
        let player = await player()
        engine.happened(.time(700))
        func other(_ source: Source) -> PlayOrder {
            PlayOrder(source: source, start: 700, name: "Film", line: "", poster: nil, key: player.order.key, kind: "movie", videoId: nil,
                      keeper: PlayKeeper(client(server), .item, server: nil), episode: nil)
        }
        var asked = 0
        player.renewed = { order, _, _ in asked += 1; return order.with(Source(OfflineCoreTests.stream("s2new"))!) }
        server.on("POST /api/playback") { request in
            let id = try JSON(data: request.httpBody!)["sourceId"].words
            if id == "s2" { return Reply(status: 410, body: Data("{}".utf8)) }
            if id == "s2new" { return Reply(body: Self.direct.with("id", "p2").with("url", "/api/media/2").data) }
            return Reply(status: 500, body: Data("{}".utf8))
        }
        let changed = await player.change(to: other(Source(OfflineCoreTests.stream("s2"))!))
        XCTAssertTrue(changed)
        XCTAssertEqual(asked, 1)
        XCTAssertEqual(player.order.source.id, "s2new")
        XCTAssertEqual(engine.log.last, "open /api/media/2 700 true")

        asked = 0
        player.renewed = { order, _, _ in asked += 1; return order.with(Source(OfflineCoreTests.stream("s4"))!) }
        server.on("POST /api/playback", ["error": "expired"], status: 410)
        let kept = await player.change(to: other(Source(OfflineCoreTests.stream("s3"))!))
        XCTAssertFalse(kept)
        XCTAssertEqual(asked, 1)
        XCTAssertEqual(player.order.source.id, "s2new")
        XCTAssertEqual(engine.log.last, "open /api/media/2 700 true")
    }

    func testGoesOnWaitingForAServerThatIsBeingRestarted() async {
        let player = await player()
        engine.happened(.time(700))
        let waits = Waits()
        player.wait = { await waits.add($0) }
        server.on("POST /api/playback", { _ in throw URLError(.cannotConnectToHost) })
        engine.happened(.lost)
        engine.happened(.lost)
        await until("given up") { player.trouble == .network }
        let waited = await waits.all
        XCTAssertEqual(waited, PlayerModel.lostWaits)
        server.on("POST /api/playback", Self.direct)
        await player.retry()
        XCTAssertEqual(engine.log.last, "open /api/media/1 700 true")
        engine.happened(.time(701))
        engine.happened(.lost)
        await until("again") { self.engine.log.filter { $0 == "open /api/media/1 701 true" }.count == 1 }
        engine.happened(.time(740))
        engine.happened(.lost)
        await until("a loss after a while counts anew") { self.engine.log.last == "open /api/media/1 740 true" }
    }

    func testAStartCarriesTheTracksThatWereChosen() async {
        engine.takesSound = true
        let player = await player()
        engine.happened(.time(700))
        await player.choose(.sound(1))
        engine.happened(.lost)
        await until("again") { self.engine.log.last == "open /api/media/1 700 true" }
        let body = server.bodies("POST /api/playback").last!
        XCTAssertEqual(body["audioLanguage"], "en")
        XCTAssertTrue(body.fields?["subtitleLanguage"]?.isNull == true, "no subtitles were on")
        XCTAssertNil(server.bodies("POST /api/playback").first?.fields?["audioLanguage"], "the first start leaves it to the account")
    }

    func testRetryCarriesAFullEmbeddedSubtitle() async {
        let made = Self.direct
            .with("subtitleTracks", [["language": "cs"], ["language": "cs", "forced": true]])
            .with("subtitleTrack", 0)
        let player = await player(made, preferences: ["audioLanguage": "cs", "subtitleLanguage": "cs"])
        XCTAssertEqual(player.subtitle, .embedded(0))

        await player.retry()

        XCTAssertEqual(server.bodies("POST /api/playback").last?["subtitleForced"], false)
    }

    func testRetryCarriesAForcedEmbeddedSubtitle() async {
        let made = Self.direct
            .with("subtitleTracks", [["language": "cs"], ["language": "cs", "forced": true]])
            .with("subtitleTrack", 1)
        let player = await player(made, preferences: ["audioLanguage": "cs", "subtitleLanguage": "cs"])
        XCTAssertEqual(player.subtitle, .embedded(1))

        await player.retry()

        XCTAssertEqual(server.bodies("POST /api/playback").last?["subtitleForced"], true)
    }

    func testRetryDoesNotMarkAnAddonSubtitleAsEmbedded() async {
        let made = Self.direct
            .with("subtitleTracks", .array([]))
            .with("subtitleTrack", .null)
        let player = await player(made, preferences: ["audioLanguage": "sk", "subtitleLanguage": "cs"],
                                  subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]])
        XCTAssertEqual(player.subtitle, .addon("a1"))

        await player.retry()

        XCTAssertNil(server.bodies("POST /api/playback").last?.fields?["subtitleForced"])
    }

    func testRetryDoesNotMarkSubtitlesOffAsEmbedded() async {
        let player = await player(preferences: ["audioLanguage": "sk", "subtitleLanguage": "cs"])
        XCTAssertEqual(player.subtitle, .off)

        await player.retry()

        XCTAssertNil(server.bodies("POST /api/playback").last?.fields?["subtitleForced"])
    }

    func testAnAddonThatComesLaterStillFillsInAfterAChangeOfSource() async {
        let made = Self.direct.with("audioTracks", [["language": "en"]]).with("subtitleTracks", .array([])).with("subtitleTrack", .null)
        let player = await player(made, preferences: ["audioLanguage": "cs", "subtitleLanguage": "cs"])
        server.on("GET /api/subtitles/movie/tt1", [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]])
        server.on("POST /api/playback", made.with("id", "p2"))
        let library = PlayOrder(source: Source(OfflineCoreTests.stream("s2", kind: "library"))!, start: 700, name: "Film", line: "", poster: nil, key: player.order.key, kind: "movie", videoId: "tt1", keeper: PlayKeeper(client(server), .item, server: nil), episode: nil)
            .with(start: 700, tracks: ["audioLanguage": "en", "subtitleLanguage": "cs"])
        server.hold("GET /api/subtitles/movie/tt1")
        await player.take(library)
        XCTAssertEqual(player.subtitle, .off)
        server.release("GET /api/subtitles/movie/tt1")
        await until("the addon") { player.subtitle == .addon("a1") }
    }

    func testForcedLinesOverASoundNothingNamesAreNotReplacedByAFullAddon() async {
        let made = Self.direct.with("audioTracks", [["language": "cs"]]).with("subtitleTracks", .array([])).with("subtitleTrack", .null)
        let player = await player(made, preferences: ["audioLanguage": "cs", "subtitleLanguage": "cs"],
                                  subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]],
                                  tracks: ["subtitleLanguage": "cs", "subtitleForced": true])
        XCTAssertEqual(player.subtitle, .off)
    }

    func testAChangeOfSourceSaysTheLanguagesOfItsOwnSubtitles() async {
        let player = await player(Self.direct.with("subtitleTracks", [["language": "cs"]]).with("subtitleTrack", 0), preferences: ["audioLanguage": "en", "subtitleLanguage": "cs"])
        server.on("POST /api/playback", Self.direct.with("id", "p2"))
        let other = PlayOrder(source: Source(OfflineCoreTests.stream("s2", ["subtitles": [["subtitleId": "b1", "lang": "cs"]]]))!, start: 700, name: "Film", line: "", poster: nil, key: player.order.key, kind: "movie", videoId: nil, keeper: PlayKeeper(client(server), .item, server: nil), episode: nil)
        _ = await player.change(to: other)
        let asked = server.bodies("POST /api/playback").last
        XCTAssertEqual(asked?["subtitleIds"], ["b1"])
        XCTAssertEqual(asked?["addonSubtitleLanguages"], ["cs"])
    }

    func testAFilmWithoutForcedLinesDoesNotGetAFullAddonSubtitleOverSpeechTheViewerFollows() async {
        for (forced, shown) in [(true, PlayerModel.Track.Kind.off), (false, .addon("a1"))] {
            let made = Self.direct.with("audioTracks", [["language": "cs"]]).with("subtitleTracks", .array([])).with("subtitleTrack", .null)
            let player = await player(made, preferences: ["audioLanguage": "cs", "subtitleLanguage": "cs"],
                                      subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]],
                                      tracks: ["audioLanguage": "cs", "subtitleLanguage": "cs", "subtitleForced": .bool(forced)])
            XCTAssertEqual(player.subtitle, shown)
        }
    }

    func testASourceTheServerForgotIsLookedForAgain() async {
        let player = await player()
        player.wait = { _ in }
        engine.happened(.time(700))
        let old = player.order
        var asked = 0
        player.renewed = { order, heard, last in
            asked += 1
            XCTAssertEqual(heard, "cs")
            return asked == 1 ? nil : order.with(Source(OfflineCoreTests.stream("s2"))!)
        }
        server.on("POST /api/playback") { request in
            let id = try JSON(data: request.httpBody!)["sourceId"].string
            return id == "s2" ? Reply(body: Self.direct.data) : Reply(status: 404, body: Data("{}".utf8))
        }
        engine.happened(.lost)
        await until("found") { self.engine.log.last == "open /api/media/1 700 true" }
        XCTAssertEqual(asked, 2)
        XCTAssertTrue(player.order.keeper === old.keeper)
        player.renewed = { _, _, _ in nil }
        server.on("POST /api/playback", ["error": "gone"], status: 404)
        engine.happened(.time(760))
        engine.happened(.lost)
        await until("given up") { player.trouble == .gone && !player.finding }
    }

    func testAnotherSourceTakesOverOnlyWhenItStarts() async {
        let player = await player()
        engine.happened(.time(700))
        let old = player.order
        func other() -> PlayOrder { PlayOrder(source: Source(OfflineCoreTests.stream("s2"))!, start: 700, name: "Film", line: "", poster: nil, key: old.key, kind: "movie", videoId: nil, keeper: PlayKeeper(client(server), .item, server: nil), episode: nil) }
        server.on("POST /api/playback", ["error": "no"], status: 500)
        let refused = await player.change(to: other())
        XCTAssertFalse(refused)
        XCTAssertEqual(player.order.source.id, "s1")
        XCTAssertEqual(player.notice, english("player_source_kept"))
        XCTAssertEqual(engine.log.count, 1, "the old one plays on")
        server.on("POST /api/playback", Self.direct.with("id", "p2").with("url", "/api/media/2"))
        let taken = await player.change(to: other())
        XCTAssertTrue(taken)
        XCTAssertEqual(engine.log.last, "open /api/media/2 700 true")
        XCTAssertEqual(server.bodies("POST /api/playback").last?["audioLanguage"], "cs")
        await until("the old one ends") { self.server.lines.contains("DELETE /api/playback/p1") }
    }

    func testASourceThatWillNotPlayOffersTheOneBefore() async {
        let player = await player()
        engine.happened(.time(700))
        func other(_ id: String) -> PlayOrder { PlayOrder(source: Source(OfflineCoreTests.stream(id))!, start: 700, name: "Film", line: "", poster: nil, key: player.order.key, kind: "movie", videoId: nil, keeper: PlayKeeper(client(server), .item, server: nil), episode: nil) }
        server.on("POST /api/playback", Self.direct.with("id", "p2").with("url", ""))
        _ = await player.change(to: other("s2"))
        XCTAssertNotNil(player.trouble)
        XCTAssertTrue(player.canGoBack)
        XCTAssertEqual(player.previous?.id, "s1")
        _ = await player.change(to: other("s3"))
        XCTAssertEqual(player.previous?.id, "s1", "still the one that played")
        server.on("POST /api/playback", Self.direct.with("id", "p3"))
        _ = await player.change(to: other("s1"))
        XCTAssertNil(player.trouble)
        XCTAssertFalse(player.canGoBack)
        engine.happened(.time(701))
        XCTAssertNil(player.previous)
    }

    func testOnlySubtitlesThatAreReadCanBeMoved() async {
        let player = await player()
        XCTAssertFalse(player.canDelay)
        XCTAssertEqual(player.facts.first { $0.id == "subtitles" }?.value, english("player_subtitles_off"))
    }

    func testTheAppInTheBackgroundLetsThePlaybackGo() async {
        let player = await player()
        engine.happened(.playing(true))
        engine.happened(.time(700))
        await player.park()
        XCTAssertTrue(server.lines.contains("DELETE /api/playback/p1"))
        XCTAssertEqual(saved(), [700])
        engine.happened(.lost)
        XCTAssertNil(player.trouble)
        await player.wake()
        XCTAssertEqual(engine.log.last, "open /api/media/1 700 false")
        XCTAssertFalse(player.wants)
    }

    func testTheRemoteMovesOnceWhenThePressesStop() async {
        let player = await player()
        engine.happened(.time(100))
        for _ in 0..<3 { player.step(by: 30) }
        XCTAssertEqual(player.position, 190)
        XCTAssertEqual(player.bubble, "+1:30")
        XCTAssertEqual(engine.log.count, 1)
        engine.happened(.time(101))
        XCTAssertEqual(player.position, 190)
        await until("one move") { self.engine.log.last == "seek 190" }
        XCTAssertEqual(engine.log.count, 2)
        XCTAssertEqual(PlayerModel.bubble(-10), "\u{2212}0:10")
    }

    func testARefusedMoveLeavesTheFilmWhereItWas() async {
        let player = await player(Self.stream(0))
        engine.happened(.time(100))
        server.on("POST /api/playback/p1/seek", ["error": "no"], status: 500)
        player.seek(1200)
        await until("said") { player.notice == english("player_seek_restored") }
        XCTAssertEqual(player.position, 100)
        XCTAssertFalse(player.loading)
        XCTAssertEqual(engine.log.count, 1)
        engine.happened(.time(102))
        XCTAssertEqual(player.position, 102)
    }

    func testPauseWorksWhileTheFilmStillLoads() async {
        let player = await player()
        XCTAssertTrue(player.wants)
        player.toggle()
        XCTAssertFalse(player.wants)
        XCTAssertEqual(engine.log.last, "pause")
        player.toggle()
        XCTAssertEqual(engine.log.last, "play")
    }

    func testAnAddonFillsTheGapTheFileLeft() async {
        server.on("GET /api/subtitle/b1", { _ in Reply(body: Data("WEBVTT\n\n00:10.000 --> 00:12.000\nHallo".utf8)) })
        let german: [JSON] = [["subtitleId": "a0", "lang": "fr"], ["subtitleId": "a1", "lang": "ger"]]
        let foreign = await player(preferences: ["audioLanguage": "sk", "subtitleLanguage": "de"], subtitles: german)
        XCTAssertEqual(foreign.subtitle, .addon("a1"))
        XCTAssertEqual(server.bodies("POST /api/playback").last?["addonSubtitleLanguages"], ["de", "fr"])
        let known = await player(preferences: ["audioLanguage": "cs", "subtitleLanguage": "de"], subtitles: german)
        XCTAssertEqual(known.subtitle, .off, "the film is in the language of the account")
        let off = await player(preferences: ["audioLanguage": "sk", "subtitleLanguage": "none"], subtitles: german)
        XCTAssertEqual(off.subtitle, .off)
        let said = await player(Self.direct.with("audioTracks", [["index": 0, "codec": "aac", "said": true]]), preferences: ["audioLanguage": "sk", "subtitleLanguage": "de"], subtitles: german)
        XCTAssertEqual(said.subtitle, .off, "the viewer said they understand it")
        func moved(_ carried: [String: JSON]) async -> PlayerModel {
            let player = PlayerModel(client(server), engine, said.order.with(start: 0, tracks: carried), preferences: Preferences(["audioLanguage": "sk", "subtitleLanguage": "de"]), english, capabilities: [:])
            await player.start()
            return player
        }
        let quiet = await moved(["audioLanguage": "cs"])
        XCTAssertEqual(quiet.subtitle, .off, "sent from the web without subtitles")
        let read = await moved(["audioLanguage": "cs", "subtitleLanguage": "de"])
        XCTAssertEqual(read.subtitle, .addon("a1"), "the ones the viewer was reading stay")
    }

    func testSubtitlesOfAddonsJoinAFileOfOursLater() async {
        for line in ["POST /api/progress", "DELETE /api/playback/p1"] { server.on(line, ["ok": true]) }
        server.on("GET /api/subtitle/a1", { _ in Reply(body: Data("WEBVTT\n\n00:10.000 --> 00:12.000\nHallo".utf8)) })
        server.on("POST /api/playback", Self.direct.with("subtitleIds", [:]))
        server.on("GET /api/subtitles/movie/tt1", [["subtitleId": "a1", "lang": "de"]])
        let one = client(server), source = Source(OfflineCoreTests.stream("own", kind: "library", ["localPath": "A.mkv"]))!
        let model = PlayerModel(one, engine, PlayOrder(source: source, start: 0, name: "Film", line: "", poster: nil, key: "movie:tt1", kind: "movie", videoId: "tt1", keeper: PlayKeeper(one, .item, server: nil), episode: nil),
                                preferences: Preferences(["audioLanguage": "sk", "subtitleLanguage": "de"]), english, capabilities: [:])
        await model.start()
        XCTAssertEqual(server.bodies("POST /api/playback").first?["subtitleIds"], [])
        await until("joined") { model.subtitle == .addon("a1") }
    }

    func testARefusedSubtitleLeavesTheOneOnScreen() async {
        let player = await player()
        engine.happened(.time(100))
        server.on("POST /api/playback/p1/track", ["error": "no"], status: 500)
        await player.choose(.embedded(0))
        XCTAssertEqual(player.subtitle, .off)
        XCTAssertEqual(player.notice, english("player_track_kept"))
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

    func testAMoveBackRightAfterTheEndGoesOnWithTheFilm() async {
        let player = await player(Self.stream(0).with("whole", true))
        var left = false
        player.leave = { left = true }
        server.on("GET /api/playback/p1/status", ["conversion": "complete"])
        engine.happened(.time(5990))
        engine.happened(.ended)
        player.seek(300)
        await settle()
        XCTAssertFalse(left)
        XCTAssertEqual(engine.log.last, "seek 300")
    }

    func testAMoveWhileTheFilmIsPreparedAgainIsNotLostAndAPausedFilmStaysPaused() async {
        let player = await player(Self.stream(0).with("whole", true))
        engine.happened(.time(100))
        player.pause()
        server.hold("POST /api/playback")
        let again = Task { await player.retry(sameFile: true, asIs: true) }
        await settle()
        player.seek(900)
        XCTAssertEqual(player.position, 900)
        server.release("POST /api/playback")
        await again.value
        await settle()
        XCTAssertEqual(engine.log.last, "seek 900")
        XCTAssertFalse(player.isMeantToPlay)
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

    func testBackOnlyTakesTheCardAwayAndPlayAnswersTheQuestion() async {
        let player = await player(preferences: ["stillWatching": "2", "upNextAt": "sec60"])
        var went = 0, left = 0
        player.next = next
        player.goOn = { went += 1 }
        player.leave = { left += 1 }
        player.wait = { _ in }
        player.takeNext(itself: true)
        engine.happened(.playing(true))
        engine.happened(.time(5900))
        engine.happened(.time(5941))
        XCTAssertTrue(player.asksStillWatching)
        XCTAssertFalse(player.wants)
        await until("nobody answered for ten minutes") { left == 1 }
        player.toggle()
        XCTAssertFalse(player.asksStillWatching)
        XCTAssertEqual(engine.log.last, "play", "before the end it only goes on")
        XCTAssertEqual(went, 1)
        engine.happened(.ended)
        await until("offered at the end") { player.offersNext }
        player.declineNext()
        XCTAssertFalse(player.offersNext)
        XCTAssertEqual(left, 1, "the player stays")
    }

    func testCreditsAreSkippedStraightIntoTheNextEpisode() async {
        server.on("GET /api/intro-segments", ["outro": ["start": 5000, "end": 5990]])
        let player = await player()
        var went = 0
        player.next = next
        player.goOn = { went += 1 }
        engine.happened(.time(5001))
        XCTAssertEqual(player.skip?.label, english("player_skip_outro"))
        player.takeSkip()
        XCTAssertEqual(went, 1)
        player.next = nil
        player.takeSkip()
        XCTAssertEqual(player.position, 5990)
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
        let inside = await self.player(preferences: ["skipSegmentsAuto": true])
        inside.seek(40)
        engine.happened(.playing(true))
        engine.happened(.time(40))
        XCTAssertEqual(inside.position, 70, "a move over its beginning counts as coming to it")
    }

    // An unnamed sound asks once, and only when a subtitle came by itself.

    private var unnamedSubtitle: JSON {
        Self.direct.with("audioTracks", [["codec": "aac", "channels": 2]])
            .with("subtitleTracks", [["language": "cs", "forced": false]])
            .with("subtitleTrack", 0)
    }

    func testAnUnnamedSoundWithAnAutomaticSubtitleAsksAndTheOthersDoNot() async {
        let automatic = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"])
        XCTAssertTrue(automatic.offersSound)
        XCTAssertTrue(automatic.canUnderstandSound)
        XCTAssertFalse(automatic.understandsSound)

        let named = await player(unnamedSubtitle.with("audioTracks", [["language": "en", "codec": "aac", "channels": 2]]), preferences: ["subtitleLanguage": "cs"])
        XCTAssertFalse(named.offersSound)
        let said = await player(unnamedSubtitle.with("audioTracks", [["codec": "aac", "channels": 2, "said": true]]), preferences: ["subtitleLanguage": "cs"])
        XCTAssertFalse(said.offersSound)
        let off = await player(unnamedSubtitle.with("subtitleTrack", .null), preferences: ["subtitleLanguage": "cs"])
        XCTAssertFalse(off.offersSound)
        let online = await player(unnamedSubtitle.with("mode", "online"), preferences: ["subtitleLanguage": "cs"])
        XCTAssertFalse(online.offersSound)
        XCTAssertFalse(online.canUnderstandSound)
        let carried = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"], tracks: ["subtitleLanguage": "cs"])
        XCTAssertFalse(carried.offersSound)

        let quiet = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs", "askUnderstood": false])
        XCTAssertFalse(quiet.offersSound, "nobody turned the question on")
        XCTAssertTrue(quiet.canUnderstandSound, "the switch in the panel stays")

        server.on("POST /api/playback/p1/track", unnamedSubtitle)
        await automatic.choose(.embedded(0))
        XCTAssertFalse(automatic.offersSound)
    }

    func testTheSoundOfferEndsAfterFifteenSecondsAndAReplacementKeepsItsOwnTime() async {
        let time = ManualTime()
        let player = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"], pacing: { try? await time.pace.wait($0) })
        XCTAssertTrue(player.offersSound)
        await time.pass(15)
        XCTAssertFalse(player.offersSound)

        server.on("POST /api/playback/p1/seek", unnamedSubtitle.with("url", "/api/media/2"))
        player.seek(100)
        await time.pass(15)
        XCTAssertFalse(player.offersSound, "a seek must not start the question again")
    }

    func testAnotherUnnamedSoundAsksAnew() async {
        let two = unnamedSubtitle.with("audioTracks", [["codec": "aac", "channels": 2], ["codec": "aac", "channels": 2]])
        let time = ManualTime()
        let player = await player(two, preferences: ["subtitleLanguage": "cs"], pacing: { try? await time.pace.wait($0) })
        await time.pass(15)
        XCTAssertFalse(player.offersSound)

        engine.takesSound = true
        await player.choose(.sound(1))
        XCTAssertTrue(player.offersSound)
        await player.choose(.sound(0))
        XCTAssertFalse(player.offersSound)
    }

    func testSkipIntroComesBeforeTheSoundButTheSoundKeepsItsOwnTime() async {
        server.on("GET /api/intro-segments", ["intro": ["start": 10, "end": 70]])
        let time = ManualTime()
        let player = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"], pacing: { try? await time.pace.wait($0) })
        engine.happened(.time(12))
        XCTAssertEqual(player.skip?.label, english("player_skip_intro"))
        XCTAssertTrue(player.offersSound)
        await time.pass(15)
        XCTAssertFalse(player.offersSound)
    }

    func testSayingItPostsTheAnswerAndTurnsAnAutomaticSubtitleOff() async {
        let off = unnamedSubtitle
            .with("audioTracks", [["codec": "aac", "channels": 2, "said": true]])
            .with("subtitleTrack", .null)
        server.on("POST /api/playback/p1/track", off)
        server.on("POST /api/playback/p1/understood", ["understood": true])
        let player = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"])

        await player.sayUnderstood(true)

        XCTAssertEqual(server.bodies("POST /api/playback/p1/understood"), [["audioTrack": 0, "understood": true]])
        XCTAssertTrue(player.descriptor["audioTracks"].items[0]["said"].isTrue)
        XCTAssertTrue(player.understandsSound)
        XCTAssertEqual(player.subtitle, .off)
        XCTAssertEqual(player.notice, english("player_understand_sound_note"))
        XCTAssertFalse(player.offersSound)
    }

    func testSayingItKeepsAForcedSubtitleAndOnePickedByTheViewer() async {
        let forced = unnamedSubtitle.with("subtitleTracks", [["language": "cs", "forced": true]])
        server.on("POST /api/playback/p1/understood", ["understood": true])
        let forcedPlayer = await player(forced, preferences: ["subtitleLanguage": "cs"])
        await forcedPlayer.sayUnderstood(true)
        XCTAssertEqual(forcedPlayer.subtitle, .embedded(0))

        let two = unnamedSubtitle.with("subtitleTracks", [["language": "cs"], ["language": "cs", "forced": true]])
        server.on("POST /api/playback/p1/track", two)
        server.on("POST /api/playback/p1/understood", ["understood": true])
        let picked = await player(two, preferences: ["subtitleLanguage": "cs"])
        await picked.choose(.embedded(0))
        await picked.sayUnderstood(true)
        XCTAssertEqual(picked.subtitle, .embedded(0), "the viewer's subtitle stays")
    }

    func testTakingItBackRestoresAnAutomaticSubtitleAndDoesNotAskAgain() async {
        let said = unnamedSubtitle.with("audioTracks", [["codec": "aac", "channels": 2, "said": true]]).with("subtitleTrack", .null)
        server.on("POST /api/playback/p1/track", unnamedSubtitle)
        server.on("POST /api/playback/p1/understood", ["understood": false])
        let time = ManualTime()
        let player = await player(said, preferences: ["subtitleLanguage": "cs"], pacing: { try? await time.pace.wait($0) })

        await player.sayUnderstood(false)

        XCTAssertEqual(server.bodies("POST /api/playback/p1/understood"), [["audioTrack": 0, "understood": false]])
        XCTAssertEqual(player.subtitle, .embedded(0))
        XCTAssertFalse(player.understandsSound)
        XCTAssertFalse(player.offersSound)
        await time.pass(15)
        XCTAssertFalse(player.offersSound)
    }

    func testTakingItBackBringsTheAddonSubtitleBack() async {
        let addon: JSON = ["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]
        let said = unnamedSubtitle
            .with("audioTracks", [["codec": "aac", "channels": 2, "said": true]])
            .with("subtitleTracks", [])
            .with("subtitleTrack", .null)
        server.on("POST /api/playback/p1/understood", ["understood": false])
        server.on("GET /api/subtitle/a1", { _ in Reply(body: Data("WEBVTT\n\n00:01.000 --> 00:02.000\nHello".utf8)) })
        let player = await player(said, preferences: ["subtitleLanguage": "cs"], subtitles: [addon])

        await player.sayUnderstood(false)

        XCTAssertEqual(player.subtitle, .addon("a1"))
        XCTAssertFalse(player.offersSound)
    }

    func testAnAnswerBelongsToTheSoundItWasGivenFor() async {
        let two = unnamedSubtitle.with("audioTracks", [["codec": "aac", "channels": 2], ["codec": "aac", "channels": 2]])
        server.on("POST /api/playback/p1/understood", ["understood": true])
        let player = await player(two, preferences: ["subtitleLanguage": "cs"]), first = player.soundMark
        engine.takesSound = true
        await player.choose(.sound(1))
        await player.sayUnderstood(true, about: first)
        XCTAssertEqual(server.bodies("POST /api/playback/p1/understood"), [])
        XCTAssertFalse(player.understandsSound)
    }

    func testASlowAnswerAboutOneSoundDoesNotHoldTheNextOne() async {
        let two = unnamedSubtitle.with("audioTracks", [["codec": "aac", "channels": 2], ["codec": "aac", "channels": 2]])
        server.on("POST /api/playback/p1/understood", ["understood": true])
        server.on("POST /api/playback/p1/track", two.with("subtitleTrack", .null))
        server.hold("POST /api/playback/p1/understood")
        let player = await player(two, preferences: ["subtitleLanguage": "cs"])
        engine.takesSound = true
        let first = Task { await player.sayUnderstood(true) }
        await until("the first answer") { self.server.bodies("POST /api/playback/p1/understood").count == 1 }
        await player.choose(.sound(1))
        let second = Task { await player.sayUnderstood(true) }
        await until("the second answer") { self.server.bodies("POST /api/playback/p1/understood").count == 2 }
        server.release("POST /api/playback/p1/understood")
        await first.value
        await second.value
        XCTAssertEqual(server.bodies("POST /api/playback/p1/understood").map { $0["audioTrack"] }.sorted { ($0.int ?? 0) < ($1.int ?? 0) }, [0, 1])
    }

    func testASubtitlePickedWhileTheAnswerTakesTheOldOneAwayStaysTheViewers() async {
        let two = unnamedSubtitle.with("subtitleTracks", [["language": "cs"], ["language": "de"]])
        server.on("POST /api/playback/p1/understood", ["understood": true])
        server.on("POST /api/playback/p1/track", two.with("subtitleTrack", 1))
        server.hold("POST /api/playback/p1/track")
        let player = await player(two, preferences: ["subtitleLanguage": "cs"])
        let asking = Task { await player.sayUnderstood(true) }
        await until("the old one goes") { player.subtitle == .off }
        let picking = Task { await player.choose(.embedded(1)) }
        await until("the new one") { player.subtitle == .embedded(1) }
        server.release("POST /api/playback/p1/track")
        await asking.value
        await picking.value
        await player.sayUnderstood(false)
        XCTAssertEqual(player.subtitle, .embedded(1))
    }

    func testAFilmWithoutASoundAsksNothing() async {
        let player = await player(unnamedSubtitle.with("audioTracks", []), preferences: ["subtitleLanguage": "cs"])
        XCTAssertFalse(player.canUnderstandSound)
        XCTAssertFalse(player.offersSound)
    }

    func testForcedLinesGiveWayToAFullAddonOfTheSecondLanguage() async {
        let made = unnamedSubtitle.with("audioTracks", [["language": "de"]]).with("subtitleTracks", [["language": "cs", "forced": true]])
        server.on("POST /api/progress", ["ok": true])
        server.on("POST /api/playback", made)
        server.on("POST /api/playback/p1/track", made.with("subtitleTrack", .null))
        server.on("GET /api/subtitles/movie/tt1", [["subtitleId": "a1", "lang": "en", "addonName": "Subs"]])
        let order = PlayOrder(source: Source(OfflineCoreTests.stream("s2", kind: "library"))!, start: 0, name: "Film", line: "", poster: nil, key: "movie:tt1", kind: "movie", videoId: "tt1", keeper: PlayKeeper(client(server), .item, server: nil), episode: nil)
        let player = PlayerModel(client(server), engine, order, preferences: Preferences(["audioLanguage": "cs", "subtitleLanguage": "cs", "secondSubtitleLanguage": "en"]), english, capabilities: ["h264": true])
        await player.start()
        await until("the addon") { player.subtitle == .addon("a1") }
    }

    func testARefusedOrUnansweredAnswerLeavesTheSoundAndSubtitleAsTheyWere() async {
        server.on("POST /api/playback/p1/understood", ["error": "no"], status: 500)
        let refused = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"])
        let before = refused.descriptor
        await refused.sayUnderstood(true)
        XCTAssertEqual(refused.descriptor, before)
        XCTAssertEqual(refused.subtitle, .embedded(0))
        XCTAssertEqual(refused.notice, english("player_track_kept"))

        server.on("POST /api/playback/p1/understood", ["understood": true])
        server.hold("POST /api/playback/p1/understood")
        let waiting = await player(unnamedSubtitle, preferences: ["subtitleLanguage": "cs"])
        let asking = Task { await waiting.sayUnderstood(true) }
        await until("understood request sent") { self.server.bodies("POST /api/playback/p1/understood").count == 2 }
        XCTAssertEqual(waiting.descriptor, unnamedSubtitle)
        XCTAssertEqual(waiting.subtitle, .embedded(0))
        XCTAssertNil(waiting.notice)
        server.release("POST /api/playback/p1/understood")
        await asking.value
        XCTAssertTrue(waiting.understandsSound)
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

    func testAPausedFilmIsStillReportedAndALateReportNeverOvertakesTheEnd() async {
        let keeper = PlayKeeper(client(server), .item, server: ServerItem("L", "I", version: "V")), playing = "POST /api/remote-libraries/L/items/I/playing"
        server.on("PATCH /api/remote-libraries/L/items/I/state", ["ok": true])
        server.on(playing, ["ok": true])
        await keeper.begin("p9", at: 0, now: 0)
        await keeper.tick(20, 100, paused: false, now: 1)
        await keeper.tick(20, 100, paused: true, now: 2)
        await keeper.still(now: 15)
        await keeper.still(now: 23)
        await keeper.park((21, 100))
        await keeper.begin("p10", at: 21, now: 50)
        await keeper.finish()
        let said = server.bodies(playing)
        XCTAssertEqual(said.map { $0["event"].words }, ["start", "progress", "progress", "progress", "stop", "start", "stop"])
        XCTAssertNotEqual(said[0]["playId"], said[5]["playId"], "a play after the background is a new one")
    }

    func testTheBadgeOfTheSoundFollowsTheTrackThePlayerTook() async {
        let tracks: JSON = [["language": "cs", "codec": "aac", "channels": 2], ["language": "en", "codec": "ac3", "channels": 6]]
        let player = await player(Self.direct.with("audioTracks", tracks).with("playing", ["audioCodec": "aac", "audioChannels": 2]))
        XCTAssertEqual(player.badges, ["AAC stereo"])
        engine.takesSound = true
        await player.choose(.sound(1))
        XCTAssertEqual(player.badges, ["AC-3 5.1"])
    }

    func testASoundTheServerConvertsIsNotCalledDecoded() async {
        let tracks: JSON = [["language": "cs", "codec": "eac3", "channels": 6], ["language": "en", "codec": "eac3", "channels": 6]]
        let made = Self.stream(0).with("mode", "remux").with("audioTracks", tracks).with("copy", ["video": true, "audio": false]).with("playing", ["audioCodec": "aac", "audioChannels": 2])
        let player = await player(made, capabilities: ["audioDecode": ["aac", "eac3"]])
        XCTAssertEqual(player.sounds.map { $0.label.hasSuffix(english("tv_audio_converted")) }, [true, false])
        XCTAssertEqual(player.badges, ["AAC stereo"])
    }

    func testAacMadeOfAacIsConvertedAsWell() async {
        let made = Self.stream(0).with("mode", "transcode").with("audioTracks", [["language": "cs", "codec": "aac", "channels": 6]]).with("playing", ["audioCodec": "aac", "audioChannels": 2])
        for copy: JSON in [["video": false, "audio": false], .null] {
            let player = await player(made.with("copy", copy), capabilities: ["audioDecode": ["aac"]])
            XCTAssertTrue(player.sounds[0].label.hasSuffix(english("tv_audio_converted")), player.sounds[0].label)
        }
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

    // Answers that come late

    func testTheEndOfOneFilmSaysNothingAboutTheNext() async {
        let player = await player(Self.stream(0))
        var left = false
        player.leave = { left = true }
        server.on("GET /api/playback/p1/status", ["conversion": "short"])
        server.hold("GET /api/playback/p1/status")
        engine.happened(.time(300))
        engine.happened(.ended)
        await until("asked") { self.server.lines.contains("GET /api/playback/p1/status") }
        await player.take(PlayOrder(source: player.order.source, start: 0, name: "Two", line: "", poster: nil, key: "movie:tt2", kind: "movie", videoId: nil, keeper: PlayKeeper(client(server), .title("movie:tt2", stableKey: nil, mediaSource: nil), server: nil), episode: nil))
        engine.log = []
        server.release("GET /api/playback/p1/status")
        await settle()
        XCTAssertFalse(server.lines.contains("POST /api/playback/p1/seek"), "the new film is not refilled")
        XCTAssertEqual(engine.log, [])
        XCTAssertFalse(left)
    }

    func testAPlaybackThatComesAfterTheEndIsStopped() async {
        let keeper = PlayKeeper(client(server), .item, server: nil)
        await keeper.finish()
        await keeper.begin("p1", at: 0, now: 0)
        XCTAssertTrue(server.lines.contains("DELETE /api/playback/p1"))
    }

    func testALateRefusalOfAnOldPlaybackDoesNotLoseTheNewOne() async {
        let keeper = PlayKeeper(client(server), .item, server: nil), line = "POST /api/playback/p1/ping"
        server.on(line, ["error": "x"], status: 404)
        server.hold(line)
        await keeper.begin("p1", at: 0, now: 0)
        async let old: Void = keeper.still(now: 40)
        await until("asked") { self.server.lines.contains(line) }
        await keeper.begin("p2", at: 0, now: 41)
        server.release(line)
        await old
        let lost = await keeper.lost
        XCTAssertFalse(lost)
    }

    func testAFilmThatNeverStartedStopsWhereItWasToGoOn() async {
        let keeper = PlayKeeper(client(server), .item, server: ServerItem("L", "I", version: "V")), playing = "POST /api/remote-libraries/L/items/I/playing"
        server.on(playing, ["ok": true])
        await keeper.begin("p1", at: 1800, now: 0)
        await keeper.finish()
        XCTAssertEqual(server.bodies(playing).map { $0["position"] }, [1800, 1800])
        XCTAssertFalse(server.lines.contains("PATCH /api/remote-libraries/L/items/I/state"), "nothing was watched, so nothing is stored")
    }

    func testTheLastOfSeveralChoicesStays() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track"
        engine.happened(.time(100))
        server.on(line, Self.stream(100, "/api/playback/p1/2/index.m3u8").with("audioTrack", 1))
        server.on("POST /api/playback/p1/seek", Self.stream(900, "/api/playback/p1/3/index.m3u8").with("audioTrack", 1))
        server.hold(line)
        async let sound: Void = player.choose(.sound(1))
        await until("asked") { self.server.lines.contains(line) }
        player.seek(900)
        try? await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(server.lines.contains("POST /api/playback/p1/seek"), "one change after another")
        server.release(line)
        await sound
        await until("moved") { self.engine.log.last == "open /api/playback/p1/3/index.m3u8 0 true" }
        XCTAssertEqual(player.position, 900)
        XCTAssertEqual(player.sound, 1)
    }

    func testAChoiceTakesAWaitingMoveAlong() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track"
        engine.happened(.time(100))
        server.on(line, Self.stream(900, "/api/playback/p1/2/index.m3u8").with("audioTrack", 1))
        player.seek(900)
        await player.choose(.sound(1))
        XCTAssertEqual(server.bodies(line).first?["time"], 900)
        try? await Task.sleep(for: .milliseconds(500))
        XCTAssertFalse(server.lines.contains("POST /api/playback/p1/seek"))
        XCTAssertEqual(player.position, 900)
    }

    func testAMoveBeforeTheSubtitlesOfAFileReadsThemAgainFromThere() async {
        let line = "GET /api/playback/p1/sidecar.vtt", player = await player(Self.direct.with("subtitleTrack", 0).with("sidecarUrl", "/api/playback/p1/sidecar.vtt?revision=1"), start: 1000)
        server.on(line) { request in
            request.url!.query!.contains("revision=1") ? Reply(headers: ["x-sidecar-complete": "1"], body: Data("WEBVTT\n\n16:40.000 --> 17:00.000\nLate".utf8))
                : Reply(headers: ["x-sidecar-complete": "0", "x-sidecar-coverage": "400"], body: Data("WEBVTT\n\n01:40.000 --> 01:50.000\nEarly".utf8))
        }
        server.on("POST /api/playback/p1/sidecar/seek", ["sidecarUrl": "/api/playback/p1/sidecar.vtt?revision=2", "seekId": 1])
        await until("read") { self.engine.happened(.time(1001)); return player.cue == "Late" }
        player.seek(1005)
        engine.happened(.time(1005))
        await settle()
        XCTAssertFalse(server.lines.contains("POST /api/playback/p1/sidecar/seek"), "it is all there")
        player.seek(100)
        await until("read again") { self.engine.happened(.time(101)); return player.cue == "Early" }
        XCTAssertEqual(server.bodies("POST /api/playback/p1/sidecar/seek").map { $0["position"] }, [100])
        player.seek(3000)
        await until("ahead of what is read") { self.server.bodies("POST /api/playback/p1/sidecar/seek").count == 2 }
    }

    func testTwoPressesOfNextGoOnOnce() async {
        let player = await player()
        var steps = 0
        player.next = next
        player.goOn = { steps += 1 }
        engine.happened(.time(100))
        player.takeNext()
        player.takeNext()
        XCTAssertEqual(steps, 1)
        await player.take(player.order)
        player.takeNext()
        XCTAssertEqual(steps, 2)
    }

    func testARefusedChoiceLeavesANewerMoveAlone() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track"
        engine.happened(.time(100))
        server.on(line, ["error": "x"], status: 500)
        server.on("POST /api/playback/p1/seek", Self.stream(1500, "/api/playback/p1/3/index.m3u8"))
        server.hold(line)
        player.seek(900)
        async let sound: Void = player.choose(.sound(1))
        await until("asked") { self.server.lines.contains(line) }
        player.seek(1500)
        server.release(line)
        await sound
        await until("moved") { self.server.lines.contains("POST /api/playback/p1/seek") }
        await settle()
        XCTAssertEqual(server.bodies("POST /api/playback/p1/seek").map { $0["time"] }, [1500])
        XCTAssertEqual(player.position, 1500)
    }

    func testTheFirstSoundCanBeTakenBackBeforeTheOtherOneCame() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track"
        engine.happened(.time(100))
        server.on(line) { request in
            let wanted = try JSON(data: request.httpBody!)["audio"]
            return Reply(status: 200, body: Self.stream(100, "/api/playback/p1/\(wanted.int! + 5)/index.m3u8").with("audioTrack", wanted).data)
        }
        server.hold(line)
        async let other: Void = player.choose(.sound(1))
        await until("asked") { self.server.lines.contains(line) }
        async let first: Void = player.choose(.sound(0))
        await settle()
        server.release(line)
        _ = await (other, first)
        XCTAssertEqual(server.bodies(line).map { $0["audio"] }, [1, 0])
        XCTAssertEqual(player.sound, 0)
    }

    func testSubtitlesChosenWhileTheSoundChangesAreShown() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track", second = "/api/playback/p1/2/index.m3u8"
        engine.happened(.time(100))
        server.on("GET /api/playback/p1/sidecar.vtt", { _ in Reply(headers: ["x-sidecar-complete": "1"], body: Data("WEBVTT\n\n01:30.000 --> 02:00.000\nWords".utf8)) })
        server.on(line) { request in
            let made = Self.stream(100, second).with("audioTrack", 1).with("offset", 0)
            let asks = try JSON(data: request.httpBody!)["subtitle"].int != nil
            return Reply(status: 200, body: (asks ? made.with("subtitleTrack", 0).with("sidecarUrl", "/api/playback/p1/sidecar.vtt?revision=1") : made).data)
        }
        server.hold(line)
        async let sound: Void = player.choose(.sound(1))
        await until("asked") { self.server.lines.contains(line) }
        async let words: Void = player.choose(.embedded(0))
        await settle()
        server.release(line)
        _ = await (sound, words)
        XCTAssertEqual(player.subtitle, .embedded(0))
        await until("shown") { self.engine.happened(.time(1)); return player.cue == "Words" }
    }

    func testAChoiceOfTheLastFilmDoesNotHoldUpTheNextOne() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track"
        server.on(line, Self.stream(0, "/api/playback/p1/2/index.m3u8").with("audioTrack", 1))
        server.hold(line)
        async let old: Void = player.choose(.sound(1))
        await until("asked") { self.server.lines.contains(line) }
        await player.take(player.order)
        async let new: Void = player.choose(.sound(1))
        await until("asked for the next one") { self.server.lines.filter { $0 == line }.count == 2 }
        server.release(line)
        _ = await (old, new)
    }

    /// Answers every change of tracks as the server does: only another sound makes another stream.
    private func answersTracks(refusing refused: Int? = nil) {
        nonisolated(unsafe) var (sound, words, asked) = (0, Int?.none, 0)
        server.on("POST /api/playback/p1/track") { request in
            let body = try JSON(data: request.httpBody!)
            asked += 1
            if asked == refused { return Reply(status: 500, body: Data("{}".utf8)) }
            if let index = body["audio"].int { sound = index }
            if body.fields?["subtitle"] != nil { words = body["subtitle"].int }
            let made = Self.stream(100, "/api/playback/p1/s\(sound)/index.m3u8").with("offset", 0).with("audioTrack", .number(Double(sound)))
            return Reply(status: 200, body: (words == nil ? made : made.with("subtitleTrack", 0).with("sidecarUrl", "/api/playback/p1/sidecar.vtt?revision=1")).data)
        }
        server.on("GET /api/playback/p1/sidecar.vtt") { _ in Reply(headers: ["x-sidecar-complete": "1"], body: Data("WEBVTT\n\n01:30.000 --> 02:00.000\nWords".utf8)) }
    }

    func testTheLastOfManySubtitleChoicesIsShown() async {
        for refused in [nil, 1] {
            let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track", before = server.lines.filter { $0 == line }.count
            engine.happened(.time(100))
            answersTracks(refusing: refused)
            server.hold(line)
            async let one: Void = player.choose(.embedded(0))
            await until("asked") { self.server.lines.filter { $0 == line }.count == before + 1 }
            async let two: Void = player.choose(.off)
            await settle()
            async let three: Void = player.choose(.sound(1))
            await settle()
            async let four: Void = player.choose(.embedded(0))
            await settle()
            server.release(line)
            _ = await (one, two, three, four)
            XCTAssertEqual(player.subtitle, .embedded(0))
            XCTAssertEqual(player.sound, 1)
            await until("shown") { self.engine.happened(.time(1)); return player.cue == "Words" }
        }
    }

    func testARefusedChoiceKeepsTheMeasuredTiming() async {
        let player = await player(preferences: ["subtitleAutoSync": true], subtitles: [["subtitleId": "a1", "lang": "ger"]], path: "A.mkv")
        server.on("GET /api/subtitle/b1") { _ in Reply(body: Data("WEBVTT\n\n00:10.000 --> 00:12.000\nHallo".utf8)) }
        server.on("POST /api/playback/p1/subtitle-sync", ["outcome": "shifted", "shift": 2, "stretch": 1])
        await player.choose(.addon("a1"))
        await until("measured") { player.timing == .shifted(2, stretch: 1) }
        for line in ["GET /api/subtitle/b1", "POST /api/playback/p1/track"] { server.on(line, [:], status: 500) }
        await player.choose(.embedded(0))
        await settle()
        XCTAssertEqual(player.subtitle, .addon("a1"))
        XCTAssertEqual(player.timing, .shifted(2, stretch: 1))
        XCTAssertFalse(player.subtitleFailed)
        engine.happened(.time(13))
        XCTAssertEqual(player.cue, "Hallo")
    }

    func testAnAddonsSubtitlesComeBackAfterARefusedChoice() async {
        let player = await player(Self.stream(0), subtitles: [["subtitleId": "a1", "lang": "de"]]), line = "POST /api/playback/p1/track"
        server.on("GET /api/subtitle/b1") { _ in Reply(body: Data("WEBVTT\n\n01:30.000 --> 02:00.000\nHallo".utf8)) }
        answersTracks(refusing: 3)
        server.hold(line)
        async let one: Void = player.choose(.embedded(0))
        await until("asked") { self.server.lines.contains(line) }
        async let two: Void = player.choose(.addon("a1"))
        await settle()
        async let three: Void = player.choose(.embedded(1))
        await settle()
        server.release(line)
        _ = await (one, two, three)
        XCTAssertEqual(player.subtitle, .addon("a1"))
        await until("shown") { self.engine.happened(.time(1)); return player.cue == "Hallo" }
    }

    func testARefusalForTheLastFilmLeavesTheSubtitlesOfTheNextOne() async {
        let player = await player(Self.stream(0)), line = "POST /api/playback/p1/track"
        engine.happened(.time(100))
        answersTracks(refusing: 2)
        await player.choose(.embedded(0))
        XCTAssertEqual(player.subtitle, .embedded(0))
        server.hold(line)
        async let off: Void = player.choose(.off)
        await until("asked") { self.server.lines.filter { $0 == line }.count == 2 }
        await player.take(player.order)
        XCTAssertEqual(player.subtitle, .off)
        server.release(line)
        await off
        XCTAssertEqual(player.subtitle, .off)
    }

    // After the first evening on a real television

    func testSubtitlesOfAnAddonAreFoundAgainAfterALongSleep() async {
        let player = await player(preferences: ["subtitleLanguage": "de"], subtitles: [["subtitleId": "a1", "lang": "ger", "addonName": "Subs"], ["subtitleId": "a2", "lang": "ger", "addonName": "Subs"]])
        await player.choose(.addon("a2"))
        engine.happened(.time(700))
        await player.park()
        // The server forgets the listed subtitles after half an hour and refuses a start that names them.
        server.on("GET /api/subtitles/movie/tt1234567", [["subtitleId": "n1", "lang": "ger", "addonName": "Subs"], ["subtitleId": "n2", "lang": "ger", "addonName": "Subs"]])
        await player.wake()
        XCTAssertEqual(server.bodies("POST /api/playback").last?["subtitleIds"], ["n1", "n2"])
        XCTAssertEqual(player.subtitle, .addon("n2"))
    }

    func testAQuickReturnKeepsTheNewPlayback() async {
        let player = await player()
        engine.happened(.playing(true))
        engine.happened(.time(700))
        await until("told") { self.server.lines.contains("POST /api/playback/p1/ping") }
        server.hold("POST /api/playback/p1/ping")
        engine.happened(.playing(false))
        await until("asked again") { self.server.lines.filter { $0 == "POST /api/playback/p1/ping" }.count == 2 }
        engine.happened(.time(650))
        let leaving = Task { await player.park() }
        await until("let go") { self.server.lines.contains("DELETE /api/playback/p1") }
        for line in ["POST /api/playback/p2/ping", "DELETE /api/playback/p2"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", Self.direct.with("id", "p2"))
        await player.wake()
        server.release("POST /api/playback/p1/ping")
        await leaving.value
        await settle()
        XCTAssertFalse(server.lines.contains("DELETE /api/playback/p2"))
        XCTAssertEqual(saved().last, 650)
    }

    func testAnotherSoundOutlivesAChoiceOfSubtitlesAndIsMeasuredAgain() async {
        engine.takesSound = true
        let player = await player(preferences: ["subtitleAutoSync": true], subtitles: [["subtitleId": "a1", "lang": "ger"]], path: "A.mp4")
        server.on("GET /api/subtitle/b1", { _ in Reply(body: Data("WEBVTT\n\n00:10.000 --> 00:12.000\nHallo".utf8)) })
        server.on("POST /api/playback/p1/subtitle-sync", ["outcome": "shifted", "shift": 2, "stretch": 1])
        await player.choose(.addon("a1"))
        await until("measured") { player.timing == .shifted(2, stretch: 1) }
        server.on("POST /api/playback/p1/subtitle-sync", ["outcome": "shifted", "shift": 5, "stretch": 1])
        await player.choose(.sound(1))
        await until("measured for the other sound") { player.timing == .shifted(5, stretch: 1) }
        server.on("POST /api/playback/p1/track", Self.direct.with("subtitleTrack", 0))
        await player.choose(.embedded(0))
        XCTAssertEqual(player.sound, 1)
    }

    func testAHeldArrowMovesAsFarAsOnAndroid() {
        func reached(_ held: Double) -> Double {
            10 + stride(from: HeldArrow.pause, to: held, by: HeldArrow.every).reduce(0) { $0 + HeldArrow.step(after: $1) }
        }
        XCTAssertEqual(reached(0.4), 10, "a press is ten seconds")
        XCTAssertEqual(reached(1), 110, accuracy: 30)
        XCTAssertEqual(reached(3), 1310, accuracy: 90, "twenty minutes in three seconds")
        XCTAssertGreaterThan(reached(7), 7000, "a whole film in seven")
    }

    func testTheSleepTimerHoldsAnEpisodeThatWasOnItsWay() async {
        nonisolated(unsafe) var now = Date(timeIntervalSince1970: 0)
        server.on("DELETE /api/playback/p1", ["ok": true])
        let start = await player()
        let player = PlayerModel(client(server), engine, start.order, preferences: Preferences([:]), english, capabilities: [:], day: { now })
        await player.start()
        player.next = next
        engine.happened(.playing(true))
        engine.happened(.time(5990))
        player.cycleSleep()
        player.takeNext(itself: true)
        now = Date(timeIntervalSince1970: 901)
        await until("slept") { player.sleep == .off }
        await player.take(player.order)
        XCTAssertFalse(player.wants)
        XCTAssertTrue(engine.log.last!.hasSuffix("false"), engine.log.last!)
        player.toggle()
        XCTAssertTrue(player.wants)
    }

    func testNothingGoesOnInTheBackground() async {
        let player = await player()
        var steps = 0
        player.next = next
        player.goOn = { steps += 1 }
        engine.happened(.playing(true))
        engine.happened(.time(5990))
        engine.happened(.ended)
        await until("offered") { player.offersNext }
        await player.park()
        XCTAssertFalse(player.offersNext)
        player.takeNext(itself: true)
        XCTAssertEqual(steps, 0)

        // One that was asked for before the app left waits, paused, for the return.
        await player.wake()
        player.takeNext()
        XCTAssertEqual(steps, 1)
        await player.park()
        let starts = server.bodies("POST /api/playback").count
        await player.take(player.order)
        XCTAssertEqual(server.bodies("POST /api/playback").count, starts)
        await player.wake()
        XCTAssertEqual(server.bodies("POST /api/playback").count, starts + 1)
        XCTAssertFalse(player.wants)
    }

    func testAnEpisodeOnItsWayStartsOnceAcrossAQuickReturn() async {
        let player = await player()
        engine.happened(.playing(true))
        engine.happened(.time(700))
        server.on("DELETE /api/playback/p1", ["ok": true])
        server.hold("DELETE /api/playback/p1")
        let going = Task { await player.take(player.order) }
        await until("the old one ends") { self.server.lines.contains("DELETE /api/playback/p1") }
        let starts = server.bodies("POST /api/playback").count
        await player.park()
        let waking = Task { await player.wake() }
        await until("started") { self.server.bodies("POST /api/playback").count == starts + 1 }
        server.release("DELETE /api/playback/p1")
        await going.value
        await waking.value
        await settle()
        XCTAssertEqual(server.bodies("POST /api/playback").count, starts + 1)
    }

    func testAReturnStartsWithoutTheForcedConversion() async {
        let player = await player()
        server.on("POST /api/playback/p1/escalate", Self.stream(0))
        await player.choose(.forced)
        await player.park()
        await player.wake()
        XCTAssertEqual(player.quality, .original)
    }

    func testRepeatedWordsKeepTheChosenDelay() async {
        server.on("GET /api/subtitle/b1", { _ in Reply(body: Data("WEBVTT\n\n01:30.000 --> 01:33.000\nHallo".utf8)) })
        let player = await player(preferences: ["audioLanguage": "cs", "subtitleLanguage": "de", "secondSubtitleLanguage": "none"], subtitles: [["subtitleId": "a1", "lang": "ger"]])
        for _ in 0..<20 { player.step(delay: 1) }
        engine.happened(.time(100))
        player.seek(94)
        await until("shown later") { self.engine.happened(.time(96)); return player.cue == "Hallo" }
    }
}
