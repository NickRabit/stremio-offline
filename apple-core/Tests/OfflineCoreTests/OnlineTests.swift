import XCTest
@testable import OfflineCore

@MainActor final class OnlineTests: XCTestCase {
    private let server = FakeServer(), engine = FakeEngine()
    private nonisolated static let cs: JSON = ["language": "cs"], en: JSON = ["language": "en"], forced: JSON = ["language": "cs", "forced": true]
    private let cs = OnlineTests.cs, en = OnlineTests.en, forced = OnlineTests.forced

    private nonisolated static func listed(_ id: String, _ drm: JSON) -> JSON {
        ["sourceId": .string(id), "kind": "unsupported", "playable": false, "onlineOnly": true, "title": "1080p CZ", "addonKey": "x",
         "online": ["version": 1, "kind": "online-drm", "provider": "demo", "assetId": "a", "sourceId": "film", "drm": drm]]
    }

    private func player(subtitles: [JSON] = [], preferences: JSON = ["audioLanguage": "cs", "subtitleLanguage": "cs", "secondSubtitleLanguage": "en"],
                        tracks: [String: JSON] = [:]) async -> PlayerModel {
        for line in ["POST /api/progress", "POST /api/online/p1/ping", "DELETE /api/online/p1"] { server.on(line, ["ok": true]) }
        server.on("POST /api/online", ["id": "p1", "manifestUrl": "/api/online/p1/manifest.m3u8", "licenseUrl": "/api/online/p1/license", "certificateUrl": "/api/online/p1/certificate", "drm": "fairplay", "protocol": "hls"])
        server.on("GET /api/subtitles/movie/tt1234567", .array(subtitles))
        let one = client(server), source = Source(Online.offer([Self.listed("s1", ["widevine", "fairplay"])], protected: true)[0])!
        let order = PlayOrder(source: source, start: 0, name: "Film", line: "", poster: nil, key: "movie:tt1234567", kind: "movie", videoId: "tt1234567",
                              keeper: PlayKeeper(one, .title("movie:tt1234567", stableKey: "s", mediaSource: nil), server: nil), episode: nil)
            .with(start: nil, tracks: tracks)
        let model = PlayerModel(one, engine, order, preferences: Preferences(preferences), english, capabilities: ["h264": true])
        model.wait = { _ in }
        await model.start()
        return model
    }
    private func names(_ sounds: [JSON], _ subtitles: [JSON], sound: Int = 0) { engine.happened(.tracks(OnlineTracks(sounds: sounds, sound: sound, subtitles: subtitles, duration: 5400))) }

    func testAFilmProtectedByFairPlayIsOfferedOnATelevisionThatHasIt() {
        let raws = [Self.listed("s1", ["widevine", "fairplay"]), Self.listed("s2", ["widevine"]), ["sourceId": "s3", "kind": "unsupported", "playable": false, "onlineOnly": true]]
        XCTAssertEqual(Sources.arrange(Online.offer(raws, protected: true), .addon).map(\.id), ["online:s1"])
        XCTAssertEqual(Sources.arrange(Online.offer(raws, protected: false), .addon).map(\.id), [])
        let one = Source(Online.offer(raws, protected: true)[0])!
        XCTAssertEqual(one.badge(english), "ONLINE")
        XCTAssertFalse(SavingModel.canSave(one.raw, debrid: true), "there is no file to save")
    }

    func testAFilmTheServiceDescribesInDashIsOfferedBecauseTheServerListsItAnew() {
        let one = Self.listed("s1", []), handle = one["online"]
        func offered(_ variant: JSON) -> [String] { Sources.arrange(Online.offer([one.with("online", handle.with("variants", .array([variant])))], protected: true), .addon).map(\.id) }
        XCTAssertEqual(offered(["drm": "fairplay", "protocol": "dash"]), ["online:s1"])
        XCTAssertEqual(offered(["drm": "widevine", "protocol": "dash"]), [])
    }

    func testTheServerIsToldWhatTheTelevisionShows() async throws {
        server.on("POST /api/online", ["id": "p1", "manifestUrl": "/m", "licenseUrl": "/l"])
        let shows: JSON = ["secure": true, "hevc": true, "hdr": ["hdr10"]]
        let one = Client(client(server).address, transport: server, protectedPlayback: true, onlineDevice: { shows })
        _ = try await one.staged().startOnline("s1")
        XCTAssertEqual(server.bodies("POST /api/online").first, ["sourceId": "s1", "drm": "fairplay", "protocol": "hls", "device": shows])
    }

    func testTheLicenceIsAskedForWithTheKeyTheListNames() async throws {
        let id = "0123456789abcdef0123456789abcdef"
        XCTAssertEqual(OnlineLicence.key("skd://" + id.uppercased()), id)
        XCTAssertNil(OnlineLicence.key("skd://film-1"))
        let made = client(server)
        XCTAssertEqual(made.licence(["licenseUrl": "/l", "keyName": "bare"]).content("skd://film-1"), Data("film-1".utf8))
        XCTAssertEqual(made.licence(["licenseUrl": "/l"]).content("skd://film-1"), Data("skd://film-1".utf8))
        XCTAssertNil(OnlineLicence.key("skd://\(id)&more=1"))
        _ = await player()
        server.on("POST /api/online/p1/license", "key")
        _ = try await engine.licence!.ask(Data("question".utf8), id)
        XCTAssertTrue(server.lines.contains { $0.hasPrefix("POST /api/online/p1/license") }, server.lines.joined(separator: "\n"))
    }

    func testAnOnlineFilmNeitherStandsInForALostSourceNorGetsOne() {
        let online = Source(Online.offer([Self.listed("s1", ["fairplay"])], protected: true)[0])!
        let file = Source(["sourceId": "a", "kind": "remote", "playable": true, "title": "1080p CZ", "addonKey": "x"])!
        let other = Source(["sourceId": "b", "kind": "remote", "playable": true, "title": "1080p CZ BluRay", "addonKey": "x"])!
        XCTAssertEqual(file.similar(in: [online, other], heard: nil)?.id, "b")
        XCTAssertNil(file.similar(in: [online], heard: nil))
        XCTAssertNil(online.similar(in: [file], heard: nil))
    }

    func testAnOnlineFilmIsStartedKeptAliveAndEndedInItsOwnPlaceOnTheServer() async throws {
        let player = await player()
        XCTAssertEqual(server.bodies("POST /api/online").first, ["sourceId": "s1", "drm": "fairplay", "protocol": "hls"])
        XCTAssertEqual(engine.log, ["online /api/online/p1/manifest.m3u8 0 true"])
        server.on("GET /api/online/p1/certificate", "certificate")
        server.on("POST /api/online/p1/license", "key")
        let certificate = try await engine.licence!.certificate(), key = try await engine.licence!.ask(Data("question".utf8), nil)
        XCTAssertFalse(certificate.isEmpty || key.isEmpty)
        engine.happened(.time(5))
        engine.happened(.playing(true))
        await until("ping") { self.server.lines.contains("POST /api/online/p1/ping") }
        await player.close()
        XCTAssertTrue(server.lines.contains("DELETE /api/online/p1"))
        XCTAssertFalse(server.lines.contains { $0.contains("/api/playback") })
    }

    func testTheTracksFollowTheViewersLanguages() async {
        let player = await player()
        engine.takesSound = true
        names([en, cs], [en, forced])
        XCTAssertEqual(player.sound, 1)
        XCTAssertEqual(player.subtitle, .embedded(1), "only the forced ones in a film one understands")
        XCTAssertEqual(player.duration, 5400)
        XCTAssertEqual(engine.log.last, "subtitle 1")
        XCTAssertEqual(player.sounds.first?.label, "English · decoded on the TV")
        XCTAssertEqual(player.pathLine, "ONLINE")
        XCTAssertFalse(player.isConverted)
    }

    func testNothingTheViewerPicksAsksTheServerToConvert() async {
        let player = await player()
        engine.takesSound = true
        names([cs, en], [cs, en])
        await player.choose(.sound(1))
        await player.choose(.embedded(0))
        await player.choose(PlayerModel.Quality.height(720))
        await player.choose(PlayerModel.Quality.forced)
        player.seek(60)
        XCTAssertEqual(player.sound, 1)
        XCTAssertEqual(player.subtitle, .embedded(0))
        XCTAssertTrue(engine.log.contains("seek 60"))
        await player.choose(.off)
        XCTAssertEqual(engine.log.last, "subtitle off")
        engine.happened(.unreadable)
        await until("trouble") { player.trouble == .unreadable }
        XCTAssertFalse(server.lines.contains { $0.contains("/api/playback") })
    }

    func testAPlaybackThatTakesOverFromALostOneGoesOnWithThePickedTracksAndPlace() async {
        let player = await player()
        engine.takesSound = true
        names([cs, en], [cs, en])
        await player.choose(.sound(1))
        await player.choose(.embedded(1))
        engine.happened(.time(600))
        engine.happened(.lost)
        await until("a new start") { self.engine.log.last == "online /api/online/p1/manifest.m3u8 600 true" }
        names([en, cs], [en, cs])
        XCTAssertEqual(player.sound, 0)
        XCTAssertEqual(player.subtitle, .embedded(0))
    }

    func testSubtitlesTurnedOffStayOffInThePlaybackThatTakesOver() async {
        let player = await player()
        names([en], [cs])
        XCTAssertEqual(player.subtitle, .embedded(0))
        await player.choose(.off)
        engine.happened(.time(600))
        engine.happened(.lost)
        await until("a new start") { self.engine.log.last == "online /api/online/p1/manifest.m3u8 600 true" }
        names([en], [cs])
        XCTAssertEqual(player.subtitle, .off)
    }

    func testACarriedForcedSubtitleStaysForcedOnAnOnlineRestart() async {
        let player = await player(tracks: ["audioLanguage": "cs", "subtitleLanguage": "cs", "subtitleForced": true])
        names([en, cs], [cs, forced])

        XCTAssertEqual(player.subtitle, .embedded(1))
    }

    func testAFullSubtitleTheNextFilmDoesNotHaveIsFilledInByAnAddon() async {
        let player = await player(subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]])
        names([en], [cs])
        XCTAssertEqual(player.subtitle, .embedded(0))
        await player.retry()
        names([en], [forced])
        XCTAssertEqual(player.subtitle, .addon("a1"))
    }

    func testForcedLinesGiveWayToFullOnesWhenTheSoundChangesItsLanguage() async {
        let player = await player()
        names([cs], [cs, forced])
        XCTAssertEqual(player.subtitle, .embedded(1))
        await player.retry()
        names([en], [cs, forced])
        XCTAssertEqual(player.subtitle, .embedded(0))
    }

    func testASubtitleOfAnOrdinaryFileIsFilledInByAnAddonOfTheProtectedOne() async {
        let plain: JSON = ["id": "p0", "mode": "direct", "url": "/api/media/1", "duration": 5400, "audioTracks": [en], "audioTrack": 0, "subtitleTracks": [cs], "subtitleTrack": 0]
        server.on("POST /api/playback", plain)
        server.on("POST /api/playback/p0/track", plain)
        let protected = await player(subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]]).order, one = client(server)
        let file = PlayOrder(source: Source(stream("s0"))!, start: 0, name: "Film", line: "", poster: nil, key: protected.key, kind: "movie", videoId: "tt1234567", keeper: PlayKeeper(one, .item, server: nil), episode: nil)
        let player = PlayerModel(one, engine, file, preferences: Preferences(["audioLanguage": "en", "subtitleLanguage": "de"]), english, capabilities: [:])
        await player.start()
        await player.choose(.embedded(0))
        _ = await player.change(to: protected)
        names([en], [forced])
        XCTAssertEqual(player.subtitle, .addon("a1"))
    }

    func testAnAddonFillsInOnlyTheLanguageTheFilmHasNoSubtitlesIn() async {
        let player = await player(subtitles: [["subtitleId": "a1", "lang": "cs", "addonName": "Subs"]])
        XCTAssertEqual(player.subtitle, .off, "nothing is picked before the film names its own")
        names([en], [en])
        XCTAssertEqual(player.subtitle, .addon("a1"))
        await player.choose(.embedded(0))
        await player.choose(.addon("a1"))
        XCTAssertEqual(engine.log.last, "subtitle off", "the film's own go when an addon's come")
        await player.close()
    }

    func testAStartOrALicenceTheServiceRefusedSaysWhy() async {
        let player = await player()
        engine.happened(.refused("err.onlineLicenseRefused"))
        XCTAssertEqual(player.trouble, .online("err.onlineLicenseRefused"))
        XCTAssertEqual(english(Online.words("err.onlineLicenseRefused")), "The online service did not issue a licence for this title.")
        XCTAssertEqual(english(Online.words("err.notAllowed")), "This account may not do that.")
        XCTAssertEqual(Online.refusal(ApiError(403, "err.notAllowed")), "err.notAllowed")
        XCTAssertNil(Online.refusal(ApiError(502, "err.onlineUnavailable")), "an outage may be over in a moment")
        server.on("POST /api/online", ["messageKey": "err.onlineNotEntitled"], status: 409)
        await player.retry()
        XCTAssertEqual(player.trouble, .online("err.onlineNotEntitled"))
    }

    func testTheRulesOfTheTracks() {
        func pick(_ sounds: [JSON], _ subtitles: [JSON], understood: String? = "cs", wanted: [String]? = ["cs", "en"], addons: [String] = []) -> [Int?] {
            let one = Online.pick(OnlineTracks(sounds: sounds, sound: 0, subtitles: subtitles, duration: nil), sound: "cs", understood: understood, wanted: wanted, addons: addons)
            return [one.sound, one.subtitle]
        }
        XCTAssertEqual(pick([en, cs], [cs, forced]), [1, 1])
        XCTAssertEqual(pick([en, cs], [cs, en]), [1, nil])
        XCTAssertEqual(pick([en], [en]), [0, 0])
        let foreign = OnlineTracks(sounds: [["language": "de"], en], sound: 0, subtitles: [], duration: nil)
        XCTAssertEqual(["en", "none", "fr"].map { Online.pick(foreign, sound: "cs", second: $0, understood: "cs", wanted: nil, addons: []).sound }, [1, 0, 0])
        XCTAssertEqual(pick([en], [en], addons: ["cze"]), [0, nil])
        XCTAssertEqual(pick([en], [cs], wanted: nil), [0, nil])
        XCTAssertEqual(pick([en], [forced]), [0, 0])
        XCTAssertEqual(Online.same([en, ["language": "cs", "title": "A"], ["language": "cs", "title": "B"]], ["language": "cze", "title": "B"]), 2)
        XCTAssertNil(Online.same([cs], forced))
    }
}
