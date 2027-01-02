import Foundation
import OfflineCore
@testable import OfflinePhone
import XCTest

@MainActor
final class AirPlayTests: XCTestCase {
    private var root: URL!
    private var store: PocketStore!
    private var pocket: PocketServer!

    override func setUp() async throws {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        store = PocketStore(root, server: "http://home:8080", account: "ada")
        store.write("settings", ["trackProgress": true])
        pocket = PocketServer(store, version: "1")
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: root)
    }

    func testFilmReadsSavedAndServerHandOversAndRefusesBrokenOnes() {
        let saved: JSON = ["saved": "pocket-one", "position": 25, "duration": 100, "playing": true, "sound": 1,
                           "title": "Film", "line": "A film", "progress": ["key": "movie:tt1234567", "poster": .string(PocketShelf.mark + "/p")]]
        XCTAssertEqual(AirPlayFilm(saved)?.savedId, "one")
        let marked = saved.with("saved", .string(PocketShelf.mark + "pocket-two"))
        XCTAssertEqual(AirPlayFilm(marked)?.savedId, "two")
        XCTAssertEqual(AirPlayFilm(saved)?.progress?["poster"], .string("p"))
        let server: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 100, "duration": 90,
                            "playing": false, "sound": 0, "title": "Server film", "line": ""]
        XCTAssertEqual(AirPlayFilm(server)?.position, 90)
        for broken in [
            saved.with("source", ["sourceId": "s", "kind": "remote"]),
            ["position": 0, "duration": 1],
            ["source": ["sourceId": "s", "kind": "torrent"], "position": 0, "duration": 1],
            saved.with("position", .number(.nan)),
            saved.with("position", -1),
            saved.with("duration", -1),
            saved.with("saved", "Films/one.mp4"),
            saved.with("saved", "pocket-"),
        ] {
            XCTAssertNil(AirPlayFilm(broken), "\(broken)")
        }
    }

    func testPocketsPlayAndProgressWithoutReadingTheFilm() async throws {
        let title = try readyFilm(playing: true)
        let transport = PocketTransport(server: pocket)
        let client = Client(Address("http://pocket.invalid")!, transport: transport)
        let made = try await client.play(title.id, ["h264": true], at: 40)
        XCTAssertEqual(made["url"].string, "/api/media/\(title.id)")
        try await client.savePosition(["key": .string(title.progressKey), "position": 44, "duration": 120])
        XCTAssertEqual(store.read("progress")[title.progressKey]["position"], 44)
        let media = try await transport.send(URLRequest(url: URL(string: "http://pocket.invalid/api/media/\(title.id)")!))
        XCTAssertEqual(media.status, 404)
        XCTAssertTrue(media.body.isEmpty)
    }

    func testAFailureSoonAfterOpeningReopensThreeTimesWithItsPlaceSoundAndIntent() async {
        let time = TestClock(), waiter = TestWaiter(time)
        let inner = TestEngine()
        inner.announces = false
        inner.isReady = false
        let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
        var heard: [EngineEvent] = []
        steady.happened = { heard.append($0) }
        steady.open(URL(string: "http://home/film")!, cookies: [], at: 75, sound: 1, playing: true, picture: true)

        let delays = [0.5, 1.5, 3.0]
        for delay in delays {
            inner.emit(.lost)
            await settle()
            await waiter.advance(delay)
            await settle()
        }
        XCTAssertEqual(inner.opens.count, 4)
        XCTAssertTrue(inner.opens.dropFirst().allSatisfy { $0.at == 75 && $0.sound == 1 && $0.playing })
        XCTAssertTrue(heard.isEmpty)

        inner.emit(.lost)
        XCTAssertEqual(heard, [.lost])
        XCTAssertEqual(inner.opens.count, 4)

        steady.close()
        inner.emit(.lost)
        await waiter.advance(5)
        await settle()
        XCTAssertEqual(heard, [.lost])
    }

    func testASoundChangeReturnsOnceAndALaterSeekWins() async {
        let time = TestClock(), waiter = TestWaiter(time)
        let inner = TestEngine()
        inner.announces = false
        inner.isReady = false
        let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
        steady.isAway = true
        var heard: [EngineEvent] = []
        steady.happened = { heard.append($0) }
        steady.open(URL(string: "http://home/film")!, cookies: [], at: 40, sound: 0, playing: true, picture: true)
        inner.emit(.time(40))
        XCTAssertTrue(steady.takeSound(1))
        inner.emit(.time(0))
        inner.emit(.time(0))
        XCTAssertEqual(inner.seeks, [40])
        XCTAssertFalse(heard.contains(.time(0)))
        inner.emit(.time(40))
        XCTAssertEqual(heard.filter { $0 == .time(40) }.count, 2)

        let before = inner.seeks.count
        XCTAssertTrue(steady.takeSound(0))
        steady.seek(80, exact: true)
        inner.emit(.time(0))
        XCTAssertEqual(Array(inner.seeks.dropFirst(before)), [80, 80])
        XCTAssertFalse(heard.contains(.time(0)))
        steady.close()
    }

    /// An Apple TV on a screen without HDR says nothing when it refuses the list that names HDR. The film only never moves.
    func testAnHDRFilmATelevisionRefusesWithSubtitlesPlaysWithoutThem() async {
        let list = URL(string: "http://home/p/1/texts.m3u8?airplay=x")!, bare = "http://home/p/1/index-0.m3u8?airplay=x"
        for (hdr, moves, reads) in [(true, false, true), (true, true, true), (false, false, true), (true, false, false)] {
            let time = TestClock(), waiter = TestWaiter(time), inner = TestEngine()
            inner.announces = false
            let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
            var reads = reads, refused = 0
            steady.isHDR = { hdr }
            steady.wantsTexts = { reads }
            steady.refusedTexts = { _ in refused += 1; return false }
            steady.open(list, cookies: [], at: 12, sound: nil, playing: true, picture: true)
            XCTAssertEqual(inner.opens.map(\.url.absoluteString), [reads ? list.absoluteString : bare], "nobody reads, so nothing may stop the film")
            steady.isAway = true
            await settle()
            inner.emit(.time(12))
            inner.emit(.waiting(true))
            for second in 1...9 {
                if moves { (inner.place, _) = (12 + Double(second), inner.emit(.time(12 + Double(second)))) }
                await waiter.advance(1)
                await settle()
            }
            let left = hdr && !moves && reads
            XCTAssertEqual(refused, left ? 1 : 0)
            XCTAssertEqual(inner.opens.last?.url.absoluteString, left || !reads ? bare : list.absoluteString, "\(hdr) \(moves) \(reads)")
            guard left else {
                let before = inner.opens.count
                if hdr, !reads {
                    reads = true
                    steady.textsChanged()
                    XCTAssertEqual(inner.opens.last?.url, list, "chosen later, they are tried")
                } else { XCTAssertEqual(before, 1) }
                steady.close()
                continue
            }
            steady.open(list, cookies: [], at: 40, sound: nil, playing: true, picture: true)
            XCTAssertEqual(inner.opens.last?.url.absoluteString, bare, "the next place is not held up again")
            steady.textsChanged(refused: false)
            XCTAssertEqual(inner.opens.last?.url, list, "another television is asked anew")
            steady.close()
        }
    }

    func testATelevisionThatNeverGetsReadyIsRecognisedSoonerWhenTheServerIsNotToBlame() async {
        let list = URL(string: "http://home/p/1/texts.m3u8?airplay=x")!
        for (given, expected) in [(18.0, 8), (0.0, 15)] {
            let time = TestClock(), waiter = TestWaiter(time), inner = TestEngine()
            inner.announces = false
            inner.isReady = false
            let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
            var verdicts: [Bool] = [], at = 0
            steady.isHDR = { true }
            steady.delivered = { given }
            steady.refusedTexts = { verdicts.append($0); return true }
            steady.open(list, cookies: [], at: 12, sound: nil, playing: true, picture: true)
            steady.isAway = true
            await settle()
            for second in 1...17 where verdicts.isEmpty {
                await waiter.advance(1)
                await settle()
                at = second
            }
            XCTAssertEqual(verdicts, [given > 0])
            XCTAssertTrue((expected...expected + 1).contains(at), "\(at) s, expected \(expected)")
            steady.close()
        }
    }

    func testATelevisionWithoutHDRIsRememberedForADayAndThenForAMonth() {
        let name = "Flat \(UUID())", now = Date(), day = 24 * 3600.0
        XCTAssertFalse(AirPlayPlay.isKnownFlat(name, now: now))
        AirPlayPlay.rememberFlat(name, now: now)
        XCTAssertTrue(AirPlayPlay.isKnownFlat(name, now: now + day / 2))
        XCTAssertFalse(AirPlayPlay.isKnownFlat(name, now: now + day * 2))
        AirPlayPlay.rememberFlat(name, now: now + day * 2)
        XCTAssertTrue(AirPlayPlay.isKnownFlat(name, now: now + day * 20))
        XCTAssertFalse(AirPlayPlay.isKnownFlat(name, now: now + day * 40))
        AirPlayPlay.forgetFlat(name)
        AirPlayPlay.rememberFlat(name, now: now)
        XCTAssertFalse(AirPlayPlay.isKnownFlat(name, now: now + day * 2), "it took the film in between, so the count starts again")
    }

    func testATelevisionThatTakesHDRWithSubtitlesIsNamedOnce() async {
        let time = TestClock(), waiter = TestWaiter(time), inner = TestEngine()
        let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
        var took = 0
        steady.isHDR = { true }
        steady.tookTexts = { took += 1 }
        steady.open(URL(string: "http://home/p/1/texts.m3u8")!, cookies: [], at: 12, sound: nil, playing: true, picture: true)
        steady.isAway = true
        await settle()
        for second in 1...6 {
            (inner.place, _) = (12 + Double(second), inner.emit(.time(12 + Double(second))))
            await waiter.advance(1)
            await settle()
        }
        XCTAssertEqual(took, 1)
        steady.close()
    }

    private func flatPlay(_ server: FakeServer, _ fake: TestEngine, second: Double = 0.01, output: @escaping () -> String?) -> AirPlayPlay {
        let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 0, "title": "Film", "line": "",
                         "texts": ["wanted": "embedded:0", "list": [["id": "embedded:0", "embedded": 0]]]]
        return AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(server), store: nil, pocketServer: nil, preferences: Preferences(), texts: phoneTexts(),
                           engine: { fake }, output: output, second: second)!
    }

    private static let flatFilm: JSON = ["id": "play", "url": "/p/1/texts.m3u8", "mode": "remux", "duration": 100, "audioTracks": [["index": 0]], "audioTrack": 0,
                                         "texts": [["id": "embedded:0", "label": "Cs", "language": "cs"]], "ordinaryPicture": true, "playing": ["hdr": "hdr10"]]

    /// A picture in ordinary colours is no longer HDR, and the server says so.
    private func serveFlat(_ server: FakeServer, _ film: JSON = flatFilm) {
        server.on("POST /api/playback") { request in
            let asked = try JSON(data: request.httpBody ?? Data())["ordinaryPicture"].isTrue
            return Reply(body: (asked ? film.with("playing", [:]) : film).data)
        }
    }

    private func asksForOrdinary(_ server: FakeServer) -> [JSON] { server.bodies("POST /api/playback").map { $0["ordinaryPicture"] } }

    func testAnOrdinaryPictureThatCannotEvenStartGivesWayToHDR() async throws {
        let server = FakeServer(), name = "Flat \(UUID())"
        AirPlayPlay.rememberFlat(name)
        server.on("POST /api/playback", ["error": "no"], status: 500)
        var output: String? = name
        let play = flatPlay(server, TestEngine()) { output }
        await play.start()
        XCTAssertEqual(asksForOrdinary(server).first, true)
        XCTAssertEqual(asksForOrdinary(server).last, false)
        await play.retry()
        XCTAssertEqual(asksForOrdinary(server).last, false)
        output = nil
        _ = await play.finish()
    }

    func testAKnownTelevisionChosenLaterNeverPlaysTheListItRefuses() async throws {
        let server = FakeServer(), name = "Flat \(UUID())", fake = TestEngine()
        AirPlayPlay.rememberFlat(name)
        serveFlat(server)
        var output: String?
        let play = flatPlay(server, fake) { output }
        await play.start()
        XCTAssertEqual(asksForOrdinary(server).last, .null)
        let played = fake.calls.filter { $0 == "play" }.count, opened = fake.opens.count
        output = name
        play.refreshRoute()
        XCTAssertTrue(play.isOrdinary)
        XCTAssertEqual(fake.calls.filter { $0 == "play" }.count, played, "the refused list waits")
        await until("the ordinary picture plays", 10) { fake.opens.count > opened && fake.opens.last?.playing == true }
        XCTAssertEqual(asksForOrdinary(server).last, true)
        output = nil
        _ = await play.finish()
    }

    func testATelevisionIsNotBlamedWhileTheServerMakesItsPicture() async throws {
        let server = FakeServer(), name = "Flat \(UUID())", fake = TestEngine()
        AirPlayPlay.rememberFlat(name)
        serveFlat(server)
        var output: String?
        let play = flatPlay(server, fake) { output }
        await play.start()
        server.hold("POST /api/playback")
        output = name
        play.refreshRoute()
        try await Task.sleep(for: .seconds(0.6))
        XCTAssertFalse(play.failed)
        server.release("POST /api/playback")
        await until("the ordinary picture plays", 10) { fake.opens.last?.playing == true && asksForOrdinary(server).last == true && fake.opens.count > 1 }
        output = nil
        _ = await play.finish()
    }

    func testAKnownTelevisionChosenDuringThePreparationGetsItsSubtitles() async throws {
        let server = FakeServer(), name = "Flat \(UUID())"
        AirPlayPlay.rememberFlat(name)
        serveFlat(server)
        var output: String?
        let play = flatPlay(server, TestEngine(), second: 0.2) { output }
        server.hold("POST /api/playback")
        let starting = Task { await play.start() }
        await until("the film is asked for", 10) { !asksForOrdinary(server).isEmpty }
        XCTAssertFalse(play.player.descriptor.isObject)
        output = name
        play.refreshRoute()
        server.release("POST /api/playback")
        await starting.value
        for _ in 0..<400 where asksForOrdinary(server).count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        XCTAssertEqual(asksForOrdinary(server).last, true)
        XCTAssertTrue(play.isOrdinary)
        output = nil
        _ = await play.finish()
    }

    /// The owner's Apple TV let go of AirPlay when subtitles were chosen again on a film it had refused with them.
    func testSubtitlesOnATelevisionWithoutHDRComeWithAnOrdinaryPicture() async throws {
        let server = FakeServer()
        let offers: JSON = [["id": "embedded:0", "label": "Čeština", "language": "cs"]]
        serveFlat(server, Self.flatFilm.with("texts", offers))
        let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 0, "title": "Film", "line": "",
                         "texts": ["wanted": "embedded:0", "list": [["id": "embedded:0", "embedded": 0]]]]
        let name = "Flat \(UUID())"
        var output: String? = name
        func handOver(_ fake: TestEngine) -> AirPlayPlay {
            AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(server), store: nil, pocketServer: nil, preferences: Preferences(), texts: phoneTexts(),
                        engine: { fake }, output: { output }, second: 0.01)!
        }
        let fake = TestEngine(), other = TestEngine()
        func starts(_ count: Int) async throws -> [JSON] {
            await until("start \(count) is open", 10) { fake.opens.count + other.opens.count >= count }
            return server.bodies("POST /api/playback").map { $0["ordinaryPicture"] }
        }
        let play = handOver(fake)
        await play.start()
        play.externalChanged(true)
        XCTAssertFalse(play.isOrdinary)
        play.refusedWithSubtitles()
        XCTAssertTrue(play.isOrdinary)
        let before = fake.opens.count
        fake.emit(.lost)
        XCTAssertEqual(fake.opens.count, before, "the refused film is not opened again meanwhile")
        var asked = try await starts(2)
        XCTAssertEqual(asked, [.null, true])
        XCTAssertEqual(fake.opens.last?.url.lastPathComponent, "texts.m3u8")
        play.choose(subtitle: nil)
        asked = try await starts(3)
        XCTAssertEqual(asked.last, false, "nobody reads, so the film is in HDR again")
        XCTAssertEqual(fake.opens.last?.url.lastPathComponent, "index-0.m3u8")
        play.choose(subtitle: 0)
        asked = try await starts(4)
        XCTAssertEqual(asked.last, true, "the list the television refused is not tried again")
        XCTAssertEqual(fake.opens.last?.url.lastPathComponent, "texts.m3u8")
        output = nil
        _ = await play.finish()

        output = name
        let next = handOver(other)
        await next.start()
        asked = try await starts(5)
        XCTAssertEqual(asked.count, 5, "the next film does not wait for a refusal")
        XCTAssertEqual(asked.last, true)
        next.externalChanged(true)
        next.player.pause()
        output = "Another"
        next.refreshRoute()
        asked = try await starts(6)
        XCTAssertEqual(asked.last, false, "another television may take HDR")
        XCTAssertEqual(other.opens.last?.url.lastPathComponent, "texts.m3u8", "and the subtitles with it")
        XCTAssertEqual(other.opens.last?.playing, false, "a paused film stays paused")
        output = nil
        _ = await next.finish()
    }

    func testAServerThatFailsToMakeAnOrdinaryPictureSendsHDRWithoutSubtitles() async throws {
        let server = FakeServer()
        let film: JSON = ["id": "play", "url": "/p/1/texts.m3u8", "mode": "remux", "duration": 100, "audioTracks": [["index": 0]], "audioTrack": 0,
                          "texts": [["id": "embedded:0", "label": "Čeština", "language": "cs"]], "ordinaryPicture": true, "playing": ["hdr": "hdr10"]]
        server.on("POST /api/playback", film)
        let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 0, "title": "Film", "line": "",
                         "texts": ["wanted": "embedded:0", "list": [["id": "embedded:0", "embedded": 0]]]]
        let name = "Flat \(UUID())"
        var output: String? = name
        let fake = TestEngine()
        let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(server), store: nil, pocketServer: nil, preferences: Preferences(), texts: phoneTexts(),
                               engine: { fake }, output: { output }, second: 0.01)!
        await play.start()
        play.externalChanged(true)
        server.on("POST /api/playback", ["error": "no"], status: 500)
        play.refusedWithSubtitles()
        for _ in 0..<400 where play.isOrdinary { try await Task.sleep(for: .milliseconds(5)) }
        server.on("POST /api/playback", film)
        XCTAssertFalse(play.isOrdinary)
        await play.retry()
        XCTAssertEqual(server.bodies("POST /api/playback").last?["ordinaryPicture"], false)
        XCTAssertEqual(fake.opens.last?.url.lastPathComponent, "index-0.m3u8")
        output = nil
        _ = await play.finish()
    }

    func testAnHDRFilmThatStandsEvenWithoutSubtitlesIsMadeOrdinary() async {
        for (ready, seconds) in [(true, 9), (false, 16)] {
            let time = TestClock(), waiter = TestWaiter(time), inner = TestEngine()
            (inner.announces, inner.isReady) = (false, ready)
            let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
            var heard: [EngineEvent] = []
            steady.happened = { heard.append($0) }
            steady.isHDR = { true }
            steady.isAway = true
            steady.open(URL(string: "http://home/p/1/master.m3u8")!, cookies: [], at: 12, sound: nil, playing: true, picture: true)
            await settle()
            inner.place = 12.4
            inner.emit(.waiting(true))
            for _ in 1..<seconds { await waiter.advance(1); await settle() }
            XCTAssertFalse(heard.contains(.unreadable), "a television may take a while to switch")
            await waiter.advance(1)
            await settle()
            XCTAssertEqual(heard.filter { $0 == .unreadable }.count, 1)
            steady.close()
        }
    }

    func testAStuckClockNudgesReopensAndThenReportsTheLoss() async {
        let time = TestClock(), waiter = TestWaiter(time)
        let inner = TestEngine()
        inner.announces = false
        inner.isReady = true
        let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
        var heard: [EngineEvent] = []
        steady.happened = { heard.append($0) }
        steady.open(URL(string: "http://home/film")!, cookies: [], at: 12, sound: 0, playing: true, picture: true)
        await settle()
        inner.emit(.time(12))
        inner.emit(.waiting(false))
        inner.emit(.playing(true))

        for _ in 0..<13 {
            await waiter.advance(1)
            await settle()
        }
        XCTAssertEqual(inner.seeks, [12])
        XCTAssertEqual(inner.opens.count, 2)
        XCTAssertEqual(heard.last, .lost)
        steady.close()
    }

    func testATelevisionThatIgnoresAMoveInAFileGetsAStream() async {
        let time = TestClock()
        func steady(_ address: String, away: Bool = true) -> (SteadyEngine, TestEngine, () -> [EngineEvent]) {
            let inner = TestEngine()
            inner.announces = false
            let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { _ in try? await Task.sleep(for: .seconds(60)) })
            let heard = Heard()
            steady.happened = { heard.events.append($0) }
            steady.open(URL(string: address)!, cookies: [], at: 100, sound: 0, playing: true, picture: true)
            steady.isAway = away
            inner.emit(.time(100))
            heard.events = []
            return (steady, inner, { heard.events })
        }
        for place in [900.0, 109.5, 90] {
            let (film, inner, heard) = steady("http://home/film"), asked = time.now
            film.seek(place, exact: false)
            for _ in 0..<4 {
                time.advance(1)
                inner.emit(.time(100 + time.now - asked))
            }
            XCTAssertEqual(heard(), [.unreadable], "the old place is never told, for the move to \(place) still waits")
        }

        for (address, away, landed) in [("http://home/film", true, true), ("http://home/index.m3u8", true, false), ("http://home/film", false, false)] {
            let (film, inner, heard) = steady(address, away: away)
            film.seek(900, exact: false)
            for second in 1...6 {
                time.advance(1)
                inner.emit(.time((landed ? 900 : 100) + Double(second)))
            }
            XCTAssertFalse(heard().contains(.unreadable), "\(address) \(away) \(landed)")
            XCTAssertEqual(heard().count, 6)
        }
    }

    func testAPausedOrWaitingFilmIsNotStuck() async {
        for kind in ["paused", "reported pause", "waiting"] {
            let time = TestClock(), waiter = TestWaiter(time)
            let inner = TestEngine()
            inner.announces = false
            inner.isReady = true
            let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
            steady.open(URL(string: "http://home/film")!, cookies: [], at: 12, sound: 0, playing: true, picture: true)
            inner.emit(.time(12))
            inner.emit(.waiting(false))
            inner.emit(.playing(true))
            if kind == "paused" {
                steady.pause()
            } else if kind == "reported pause" {
                inner.emit(.playing(false))
            } else {
                inner.emit(.waiting(true))
            }
            for _ in 0..<12 {
                await waiter.advance(1)
                await settle()
            }
            XCTAssertTrue(inner.seeks.isEmpty, kind)
            XCTAssertEqual(inner.opens.count, 1)
            steady.close()
        }
    }

    func testASavedHandOverSavesItsPlaceAndCanBeFinishedTwice() async throws {
        let title = try readyFilm(playing: true)
        let fake = TestEngine()
        let film = AirPlayFilm(savedHandOver(title.id, position: 40))!
        let play = AirPlayPlay(film, client: makeClient(FakeServer()), store: store, pocketServer: pocket,
                               preferences: Preferences(["trackProgress": true]), texts: phoneTexts(), engine: { fake })!
        await play.start()
        await settle()
        fake.emit(.time(47))
        let answer = await play.finish()
        let again = await play.finish()
        XCTAssertEqual(answer, again)
        XCTAssertEqual(answer["position"], 47)
        XCTAssertEqual(answer["sound"], 0)
        XCTAssertFalse(answer["ended"].isTrue)
        let saved = store.read("progress")["file:Films/One.mp4"]
        XCTAssertEqual(saved["position"], 47)
        XCTAssertTrue((store.read("events").items.last?["body"]["final"] ?? .null).isTrue)
        XCTAssertEqual(play.stage, .choosing)
    }

    func testAnEndedSavedFilmAnswersEnded() async throws {
        let title = try readyFilm(playing: true)
        let fake = TestEngine()
        let film = AirPlayFilm(savedHandOver(title.id, position: 40))!
        let play = AirPlayPlay(film, client: makeClient(FakeServer()), store: store, pocketServer: pocket,
                               preferences: Preferences(), texts: phoneTexts(), engine: { fake })!
        await play.start()
        await settle()
        play.externalChanged(true)
        fake.emit(.ended)
        let answer = await play.done()
        XCTAssertTrue(answer["ended"].isTrue)
        XCTAssertEqual(answer["position"], 40)
    }

    func testAPlaceIsFiledUnderItsPathAndAddon() async throws {
        let title = try readyFilm(playing: true)
        let fake = TestEngine()
        let raw = savedHandOver(title.id, position: 40).with("progress", [
            "key": "file:Films/One.mp4", "path": "Films/One.mp4", "addonKey": "local",
        ])
        let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(FakeServer()), store: store, pocketServer: pocket,
                               preferences: Preferences(), texts: phoneTexts(), engine: { fake })!
        await play.start()
        await settle()
        fake.emit(.time(47))
        _ = await play.finish()
        let body = store.read("events").items.last?["body"] ?? .null
        XCTAssertEqual(body["path"], "Films/One.mp4")
        XCTAssertEqual(body["addonKey"], "local")
    }

    func testAFlickerOfTheTelevisionLeavesAPausedFilmPaused() async throws {
        let (play, _) = try await started(playing: true)
        play.externalChanged(true)
        XCTAssertTrue(play.player.isMeantToPlay)
        play.player.pause()
        play.externalChanged(false)
        play.externalChanged(true)
        XCTAssertFalse(play.player.isMeantToPlay)
    }

    func testATelevisionThatComesBackGoesOnAsItWas() async throws {
        let (play, _) = try await started(playing: false)
        play.externalChanged(true)
        XCTAssertFalse(play.player.isMeantToPlay, "it stood on the phone")
        play.player.resume()
        play.externalChanged(false)
        XCTAssertFalse(play.player.isMeantToPlay, "without an output it stops at once")
        await until("the television is given up", 10) { play.stage == .choosing }
        XCTAssertFalse(play.player.isMeantToPlay, "nothing sounds from the phone by itself")
        play.externalChanged(true)
        XCTAssertTrue(play.player.isMeantToPlay)
    }

    func testGoingBackWithoutATelevisionPlaysOnAsBefore() async throws {
        let (play, _) = try await started(playing: true)
        XCTAssertFalse(play.player.isMeantToPlay)
        let answer = await play.finish()
        XCTAssertTrue(answer["playing"].isTrue)
    }

    private final class Route { var name: String? }

    private func routed(_ route: Route, playing: Bool = true) async throws -> (AirPlayPlay, TestEngine) {
        let title = try readyFilm(playing: true)
        let fake = TestEngine()
        let raw = savedHandOver(title.id, position: 40).with("playing", .bool(playing))
        let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(FakeServer()), store: store, pocketServer: pocket,
                               preferences: Preferences(), texts: phoneTexts(), engine: { fake }, output: { route.name }, second: 0.02)!
        await play.start()
        await settle()
        return (play, fake)
    }

    func testSpeakersChosenHereSendThePictureBackAndKeepTheSound() async throws {
        let route = Route()
        let (play, fake) = try await routed(route)
        route.name = "HomePod A"
        play.refreshRoute()
        XCTAssertTrue(play.player.isMeantToPlay)
        fake.emit(.time(44))
        let answer = await play.done()
        XCTAssertEqual(answer["position"], 40, "nobody has seen the picture meanwhile")
        XCTAssertTrue(answer["playing"].isTrue)
        XCTAssertFalse(play.failed)
        XCTAssertNotEqual(play.stage, .sound)
    }

    private func onTelevision(_ route: Route) async throws -> AirPlayPlay {
        let (play, _) = try await routed(route)
        route.name = "TV"
        play.refreshRoute()
        play.externalChanged(true)
        XCTAssertEqual(play.stage, .playing)
        return play
    }

    func testSoundThatReturnsToTheTelevisionIsNotTakenForReleased() async throws {
        let route = Route()
        let play = try await onTelevision(route)
        route.name = nil
        let finishing = Task { await play.finish() }
        try await Task.sleep(for: .seconds(0.01))
        route.name = "TV"
        // The page would play its picture here and its sound on the television.
        await until("asks for the phone", 10) { play.stage == .sound }
        XCTAssertFalse(play.leaving)
        route.name = nil
        play.refreshRoute()
        let answer = await finishing.value
        XCTAssertTrue(answer["playing"].isTrue)
    }

    func testSoundThatComesBackSlowlyAsksNobody() async throws {
        let route = Route()
        let play = try await onTelevision(route)
        let finishing = Task { await play.finish() }
        try await Task.sleep(for: .seconds(0.01))
        route.name = nil
        try await Task.sleep(for: .seconds(0.4))
        XCTAssertNotEqual(play.stage, .sound)
        _ = await play.finish()
        _ = await finishing.value
    }

    func testTheLogSaysWhereTheFilmWasMoved() async throws {
        let time = TestClock(), waiter = TestWaiter(time), inner = TestEngine()
        let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
        var told: [String] = []
        steady.tells = { told.append($0) }
        steady.open(URL(string: "http://home/film.mp4")!, cookies: [], at: 800, sound: nil, playing: true, picture: true)
        inner.emit(.time(801))
        steady.seek(1300, exact: false)
        inner.emit(.time(801.2))
        inner.emit(.time(801.4))
        XCTAssertEqual(told, ["open file 800", "move 1300", "at 801"], "the film stayed where it was")
        steady.close()
    }

    func testAskedAgainTheFilmGoesBackEvenWithTheSoundOnTheTelevision() async throws {
        let route = Route()
        let play = try await onTelevision(route)
        let first = Task { await play.finish() }
        await until("asks for the phone", 10) { play.stage == .sound }
        let answer = await play.finish()
        let same = await first.value
        XCTAssertEqual(answer, same)
    }

    func testAPausedFilmComesBackFromSpeakersPaused() async throws {
        let route = Route()
        let (play, fake) = try await routed(route, playing: false)
        route.name = "HomePod B"
        play.refreshRoute()
        fake.emit(.time(44))
        let answer = await play.done()
        XCTAssertFalse(answer["playing"].isTrue)
    }

    func testSpeakersThePhoneHadBeforeLeaveRoomToChooseATelevision() async throws {
        let route = Route()
        route.name = "HomePod C"
        let (play, fake) = try await routed(route)
        fake.emit(.time(44))
        await until("the speakers are known", 10) { play.speakers == "HomePod C" }
        XCTAssertEqual(play.stage, .choosing)
        XCTAssertFalse(play.player.isMeantToPlay)
        XCTAssertFalse(play.failed)
        let answer = await play.finish()
        XCTAssertNotEqual(play.stage, .sound, "the sound stays with the speakers and nobody is asked about it")
        XCTAssertEqual(answer["position"], 40)

    }

    func testAnOutputFromBeforeIsTriedWithoutASoundAndATelevisionAfterItWithOne() async throws {
        let route = Route()
        route.name = "HomePod F"
        let (play, fake) = try await routed(route)
        XCTAssertTrue(play.screen.isMuted)
        XCTAssertNil(play.connecting, "nobody chose it here")
        fake.emit(.time(44))
        await until("the speakers are known", 10) { play.speakers == "HomePod F" }
        XCTAssertFalse(play.screen.isMuted)
        route.name = nil
        play.refreshRoute()
        route.name = "Television F"
        play.refreshRoute()
        XCTAssertEqual(play.connecting, "Television F")
        XCTAssertFalse(play.screen.isMuted)
        XCTAssertTrue(play.player.isMeantToPlay)
        play.externalChanged(true)
        XCTAssertNil(play.connecting)
        XCTAssertEqual(play.stage, .playing)
        await play.close()
    }

    func testATelevisionThatFaltersWhileConnectingIsTriedAgainByItself() async throws {
        let route = Route()
        let (play, _) = try await routed(route)
        route.name = "Television G"
        play.refreshRoute()
        play.externalChanged(true)
        play.externalChanged(false)
        await until("the television is given up", 10) { play.stage == .choosing }
        XCTAssertTrue(play.player.isMeantToPlay, "still chosen, so nobody has to choose it again")
        play.externalChanged(true)
        XCTAssertEqual(play.stage, .playing)
        XCTAssertTrue(play.player.isMeantToPlay)
        await play.close()
    }

    func testAnOutputThatGoesAfterThePictureStopsTheFilmAtOnce() async throws {
        let route = Route()
        let (play, _) = try await routed(route)
        route.name = "Television H"
        play.refreshRoute()
        play.externalChanged(true)
        play.externalChanged(false)
        XCTAssertTrue(play.player.isMeantToPlay)
        route.name = nil
        play.refreshRoute()
        XCTAssertFalse(play.player.isMeantToPlay, "the phone would play on aloud")
        let answer = await play.finish()
        XCTAssertTrue(answer["playing"].isTrue, "it played until the television went")
    }

    func testSpeakersThatGoOnTheWayBackLeaveTheFilmPaused() async throws {
        let route = Route()
        let (play, fake) = try await routed(route)
        route.name = "HomePod I"
        play.refreshRoute()
        fake.emit(.time(44))
        fake.closing = { route.name = nil }
        let answer = await play.done()
        XCTAssertFalse(answer["playing"].isTrue)
    }

    func testTryingSpeakersNeitherEndsNorMovesTheFilm() async throws {
        let route = Route()
        let (play, fake) = try await routed(route, playing: false)
        route.name = "HomePod J"
        play.refreshRoute()
        fake.emit(.time(44))
        fake.closing = { route.name = nil }
        fake.emit(.ended)
        let answer = await play.done()
        XCTAssertFalse(answer["ended"].isTrue)
        XCTAssertEqual(answer["position"], 40)
        XCTAssertEqual(store.read("progress")["file:Films/One.mp4"]["position"], 40)
    }

    func testRetryKeepsTheSoundByItsNumber() async throws {
        let route = Route()
        var title = try readyFilm(playing: true)
        title["playback"] = title["playback"].with("audioTracks", [
            ["index": 0, "codec": "aac", "language": "en"], ["index": 1, "codec": "aac", "language": "en"],
        ])
        store.put(title)
        let fake = TestEngine()
        let play = AirPlayPlay(AirPlayFilm(savedHandOver(title.id, position: 40).with("sound", 1))!, client: makeClient(FakeServer()),
                               store: store, pocketServer: pocket, preferences: Preferences(), texts: phoneTexts(),
                               engine: { fake }, output: { route.name }, second: 0.02)!
        await play.start()
        await settle()
        XCTAssertEqual(play.player.sound, 1)
        await play.retry()
        await settle()
        XCTAssertEqual(play.player.sound, 1)
        _ = await play.finish()
    }

    func testAnOutputWhereTheFilmStandsIsAFailure() async throws {
        let route = Route()
        let (play, _) = try await routed(route)
        route.name = "Television D"
        play.refreshRoute()
        await until("the output is given up", 10) { play.failed }
        XCTAssertNil(play.speakers)
    }

    func testATelevisionIsNeverTakenForSpeakers() async throws {
        let route = Route()
        let (play, fake) = try await routed(route)
        route.name = "Television E"
        play.refreshRoute()
        play.externalChanged(true)
        fake.emit(.time(44))
        try await Task.sleep(for: .seconds(0.4))
        XCTAssertEqual(play.stage, .playing)
        XCTAssertNil(play.speakers)
    }

    private func started(playing: Bool) async throws -> (AirPlayPlay, TestEngine) { try await routed(Route(), playing: playing) }

    /// A Mac names no outputs: only the picture on a television tells that one was chosen.
    private func onMac(playing: Bool = true, second: Double = 0.02) async throws -> (AirPlayPlay, TestEngine) {
        let title = try readyFilm(playing: true)
        let fake = TestEngine()
        let raw = savedHandOver(title.id, position: 40).with("playing", .bool(playing))
        let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(FakeServer()), store: store, pocketServer: pocket,
                               preferences: Preferences(), texts: phoneTexts(), engine: { fake }, output: nil, flatHere: false, second: second)!
        await play.start()
        await settle()
        return (play, fake)
    }

    func testAListClosedOnAMacWithoutATelevisionPutsTheFilmBack() async throws {
        let (play, fake) = try await onMac()
        XCTAssertFalse(play.player.isMeantToPlay)
        XCTAssertTrue(play.screen.isMuted, "nothing sounds from the Mac before a television shows the film")
        play.listOpened()
        XCTAssertTrue(play.player.isMeantToPlay, "a television takes only a film that plays")
        XCTAssertFalse(play.isWaiting, "the button with the open list must not go away")
        try await Task.sleep(for: .seconds(0.5))
        XCTAssertTrue(play.player.isMeantToPlay, "an open list is not counted")
        fake.emit(.time(61))
        play.listClosed()
        XCTAssertTrue(play.isWaiting)
        await until("nobody took it", 10) { play.notTaken }
        XCTAssertFalse(play.isWaiting)
        XCTAssertFalse(play.failed)
        XCTAssertNil(play.speakers)
        XCTAssertFalse(play.player.isMeantToPlay)
        XCTAssertEqual(fake.seeks.last, 40)
        XCTAssertTrue(play.screen.isMuted)
        play.listOpened()
        XCTAssertFalse(play.notTaken)
        play.listClosed()
        let answer = await play.finish()
        XCTAssertEqual(answer["position"], 40)
        XCTAssertTrue(answer["playing"].isTrue)
    }

    func testATelevisionChosenOnAMacStartsWhereTheFilmStoodAndWithItsSound() async throws {
        let (play, fake) = try await onMac()
        play.listOpened()
        fake.emit(.time(58))
        play.externalChanged(true)
        play.listClosed()
        XCTAssertEqual(play.stage, .playing)
        XCTAssertEqual(fake.seeks.last, 40)
        XCTAssertFalse(play.screen.isMuted)
        XCTAssertTrue(play.player.isMeantToPlay)
        XCTAssertNil(play.television, "the system does not tell its name")
        fake.emit(.time(70))
        let began = Date()
        let answer = await play.finish()
        XCTAssertLessThan(Date().timeIntervalSince(began), 1, "no output is left behind to wait for")
        XCTAssertEqual(answer["position"], 70)
        XCTAssertEqual(play.stage, .playing)
    }

    func testATelevisionThatGoesAwayFromAMacIsWaitedForInSilence() async throws {
        let (play, fake) = try await onMac(second: 0.2)
        play.listOpened()
        play.externalChanged(true)
        play.listClosed()
        fake.emit(.time(50))
        play.externalChanged(false)
        XCTAssertTrue(play.screen.isMuted)
        XCTAssertTrue(play.player.isMeantToPlay, "paused, it would never come back")
        play.externalChanged(true)
        XCTAssertFalse(play.screen.isMuted)
        XCTAssertEqual(play.stage, .playing)
        play.externalChanged(false)
        await until("it is tried again", 10) { play.stage == .choosing && play.isWaiting }
        XCTAssertTrue(play.screen.isMuted)
        play.externalChanged(true)
        XCTAssertEqual(play.stage, .playing)
        XCTAssertTrue(play.player.isMeantToPlay)
        play.externalChanged(false)
        await until("nobody took it", 10) { play.notTaken }
        XCTAssertFalse(play.player.isMeantToPlay)
        _ = await play.finish()
    }

    func testAMacWithoutHDRAsksForAnOrdinaryPictureOnlyWithSubtitles() async throws {
        for wanted in ["embedded:0", nil] {
            let server = FakeServer()
            serveFlat(server)
            let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 0, "title": "Film", "line": "",
                             "texts": ["wanted": wanted.map { .string($0) } ?? .null, "list": [["id": "embedded:0", "embedded": 0]]]]
            let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(server), store: nil, pocketServer: nil, preferences: Preferences(), texts: phoneTexts(),
                                   engine: { TestEngine() }, output: nil, flatHere: true, second: 0.01)!
            await play.start()
            XCTAssertEqual(asksForOrdinary(server), [wanted == nil ? .null : true])
            XCTAssertEqual(play.isOrdinary, wanted != nil)
            _ = await play.finish()
        }
    }

    func testAFilmThatWasNotHandedOverComesBackAsItWas() {
        let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 2, "title": "Film", "line": "",
                         "texts": ["wanted": "addon:1", "list": []]]
        XCTAssertEqual(AirPlayFilm(raw)?.untouched, ["position": 20, "playing": true, "sound": 2, "ended": false, "subtitle": "addon:1"])
        XCTAssertEqual(AirPlayFilm(raw.with("texts", .null))?.untouched["subtitle"], .null)
    }

    func testAFilmThatSaysNothingAboutItsTextsIsNamedFromTheRecord() {
        let texts = phoneTexts()
        let found = AirPlayPlay.choices([("\u{7F}\u{7F}\u{7F}", "\u{7F}\u{7F}\u{7F}"), ("", nil)],
                                        described: [["lang": "cs"], ["lang": "en", "forced": true], ["lang": "de", "title": "Hörgeschädigte"]], texts)
        XCTAssertEqual(found.map(\.language), ["cs", "de"])
        XCTAssertEqual(found[0].label, texts.name(ofLanguage: "cs"))
        XCTAssertEqual(found[1].label, "Hörgeschädigte")
        let own = AirPlayPlay.choices([("Czech", "cs")], described: [], texts)
        XCTAssertEqual(own, [AirPlayPlay.Choice(id: 0, label: "Czech", language: "cs")])
        XCTAssertFalse(AirPlayPlay.choices([("", nil)], described: [], texts)[0].label.isEmpty)
    }

    func testASavedFilmMustBeReady() {
        let film = AirPlayFilm(savedHandOver("missing", position: 40))!
        XCTAssertNil(AirPlayPlay(film, client: makeClient(FakeServer()), store: store, pocketServer: pocket,
                                 preferences: Preferences(), texts: phoneTexts(), engine: { TestEngine() }))
    }

    func testAServerHandOverStartsWithAirPlayCapabilitiesAndEndsItsPlayback() async {
        let server = FakeServer()
        server.on("POST /api/playback", [
            "id": "p1", "mode": "direct", "url": "/api/media/p1", "duration": 120,
            "audioTracks": [["language": "en", "codec": "aac", "channels": 2]], "audioTrack": 0,
            "subtitleTracks": [], "subtitleIds": [:],
        ], status: 201)
        server.on("DELETE /api/playback/p1", .null, status: 204)
        server.on("POST /api/progress", .null, status: 204)
        let client = makeClient(server)
        let raw: JSON = [
            "source": ["sourceId": "source-1", "kind": "remote", "stableKey": "stable",
                       "remoteItem": ["libraryId": "lib", "itemId": "item", "mediaSourceId": "version"]],
            "position": 35, "duration": 120, "playing": true, "sound": 0,
            "title": "Server film", "line": "Episode", "poster": .null,
            "progress": ["key": "movie:tt1234567", "stableKey": "stable", "mediaSourceId": "version"],
        ]
        let fake = TestEngine()
        let play = AirPlayPlay(AirPlayFilm(raw)!, client: client, store: nil, pocketServer: nil,
                               preferences: Preferences(), texts: phoneTexts(), engine: { fake })!
        await play.start()
        await settle()
        let start = server.bodies("POST /api/playback").last ?? .null
        XCTAssertEqual(start["capabilities"]["airplay"], true)
        XCTAssertEqual(start["capabilities"]["wholeList"], true)
        XCTAssertFalse(start["capabilities"]["av1"].isTrue)
        XCTAssertTrue(start["capabilities"]["flac"].isNull)
        XCTAssertEqual(start["capabilities"]["containers"], ["mp4"])
        XCTAssertFalse(start["capabilities"]["audioDecode"].items.contains("flac"))
        XCTAssertEqual(start["audioTrack"], 0)
        XCTAssertTrue(start["subtitleTrack"].isNull)
        XCTAssertTrue(start["subtitleLanguage"].isNull)

        fake.emit(.time(52))
        let answer = await play.finish()
        XCTAssertEqual(answer["position"], 52)
        XCTAssertTrue(server.lines.contains("DELETE /api/playback/p1"))
        let final = server.bodies("POST /api/progress").last ?? .null
        XCTAssertEqual(final["position"], 52)
        XCTAssertTrue(final["final"].isTrue)
    }

    private func serverFilm(_ source: JSON, sound: Int = 0) -> AirPlayFilm {
        AirPlayFilm([
            "source": source, "position": 35, "duration": 120, "playing": true, "sound": .number(Double(sound)),
            "title": "Server film", "line": "", "poster": .null, "progress": ["key": "movie:tt1234567"],
        ])!
    }

    private func serverPlay(_ film: AirPlayFilm, _ server: FakeServer) -> AirPlayPlay {
        AirPlayPlay(film, client: makeClient(server), store: nil, pocketServer: nil,
                    preferences: Preferences(), texts: phoneTexts(), engine: { TestEngine() })!
    }

    func testSubtitlesOfAServerFilmAreAskedForAndChosenAgain() async throws {
        let server = FakeServer()
        let offers: JSON = [["id": "embedded:0", "label": "Čeština", "language": "cs"], ["id": "addon:2", "label": "Doplněk", "language": "cs"]]
        server.on("POST /api/playback", ["id": "play", "url": "/film", "mode": "direct", "duration": 100, "audioTracks": [["index": 0]], "audioTrack": 0, "texts": offers])
        let texts: JSON = ["wanted": .null, "delay": 1.5, "list": [["id": "embedded:0", "embedded": 0], ["id": "addon:2", "subtitleId": "s"]]]
        let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 0, "title": "Film", "line": "", "texts": texts]
        let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(server), store: nil, pocketServer: nil,
                               preferences: Preferences(), texts: phoneTexts(), engine: { TestEngine() })!
        await play.start()
        XCTAssertEqual(play.subtitles.map(\.label), ["Čeština", "Doplněk"])
        XCTAssertNil(play.subtitle)
        XCTAssertFalse(play.lacksSubtitles)
        play.choose(subtitle: 1)
        for _ in 0..<200 where server.bodies("POST /api/playback").count < 2 { try await Task.sleep(for: .milliseconds(5)) }
        let bodies = server.bodies("POST /api/playback")
        XCTAssertEqual(bodies.map { $0["texts"]["wanted"] }, [.null, "addon:2"])
        XCTAssertEqual(bodies.last?["texts"]["delay"], 1.5)
        let answer = await play.finish()
        XCTAssertEqual(answer["subtitle"], "addon:2")
    }

    func testAnOlderPageOrServerLeavesTheFilmWithoutSubtitles() async throws {
        for texts in [JSON.null, ["wanted": "addon:0", "delay": 0, "list": []]] {
            let server = FakeServer()
            server.on("POST /api/playback", ["id": "play", "url": "/film", "mode": "remux", "duration": 100])
            let raw: JSON = ["source": ["sourceId": "s", "kind": "remote"], "position": 20, "duration": 100, "playing": true, "sound": 0, "title": "Film", "line": "", "texts": texts]
            let play = AirPlayPlay(AirPlayFilm(raw)!, client: makeClient(server), store: nil, pocketServer: nil,
                                   preferences: Preferences(), texts: phoneTexts(), engine: { TestEngine() })!
            await play.start()
            XCTAssertTrue(play.subtitles.isEmpty)
            XCTAssertTrue(play.lacksSubtitles)
            let answer = await play.finish()
            XCTAssertEqual(answer["subtitle"], texts["wanted"])
        }
    }

    func testTheLastReopeningGivesUpTheSubtitles() async {
        let time = TestClock(), waiter = TestWaiter(time), inner = TestEngine()
        (inner.announces, inner.isReady) = (false, false)
        let steady = SteadyEngine(inner, file: { _ in nil }, clock: { time.now }, wait: { await waiter.wait($0) })
        steady.open(URL(string: "http://home/api/playback/p/1/texts.m3u8?airplay=x")!, cookies: [], at: 5, sound: nil, playing: true, picture: true)
        for delay in [0.5, 1.5, 3.0] {
            inner.emit(.unreadable)
            await settle()
            await waiter.advance(delay)
            await settle()
        }
        XCTAssertEqual(inner.opens.map(\.url.lastPathComponent), ["texts.m3u8", "texts.m3u8", "texts.m3u8", "index-0.m3u8"])
        XCTAssertEqual(inner.opens.last?.url.query, "airplay=x")
        steady.close()
    }

    func testAFilmTheServerNeverPreparedKeepsItsSound() async {
        let server = FakeServer()
        server.on("POST /api/playback", ["error": "busy"], status: 503)
        let play = serverPlay(serverFilm(["sourceId": "s1", "kind": "remote"], sound: 2), server)
        let starting = Task { await play.start() }
        await settle()
        let answer = await play.finish()
        XCTAssertEqual(answer["sound"], 2)
        starting.cancel()
    }

    func testAnAddonSourceTheServerForgotFailsAtOnce() async throws {
        let server = FakeServer()
        server.on("POST /api/playback", ["error": "gone"], status: 410)
        let play = serverPlay(serverFilm(["sourceId": "s1", "kind": "remote"]), server)
        let starting = Task { await play.start() }
        await until("the failure shows", 10) { play.failed }
        let answer = await play.finish()
        XCTAssertTrue(answer["playing"].isTrue, "the page finds the source again and goes on")
        starting.cancel()
    }

    func testALibraryFileTheServerForgotIsAskedForAgain() async throws {
        let server = FakeServer()
        server.on("POST /api/playback", ["error": "gone"], status: 410)
        server.on("POST /api/library/source", ["sourceId": "s2", "kind": "library", "playable": true])
        let play = serverPlay(serverFilm(["sourceId": "s1", "kind": "library", "localPath": "Films/One.mkv"]), server)
        let starting = Task { await play.start() }
        await until("asked for again", 10) { server.bodies("POST /api/playback").count >= 2 }
        XCTAssertEqual(server.bodies("POST /api/library/source").first?["path"], "Films/One.mkv")
        XCTAssertEqual(server.bodies("POST /api/playback").last?["sourceId"], "s2")
        XCTAssertFalse(play.failed)
        _ = await play.finish()
        starting.cancel()
    }

    private func readyFilm(playing: Bool) throws -> PocketTitle {
        var title = PocketTitle(id: "one", path: "Films/One.mp4", addedAt: "2027-01-01T00:00:00.000Z")
        title.state = .ready
        title["playback"] = [
            "duration": 120, "audioTrack": 0,
            "audioTracks": [["index": 0, "codec": "aac", "channels": 2]],
            "subtitleTracks": [], "subtitleIds": [:], "sidecarUrl": .null,
        ]
        title["subtitles"] = []
        _ = try store.prepare(title.id)
        try Data([0]).write(to: store.file(title))
        store.put(title)
        return title
    }

    private func savedHandOver(_ id: String, position: Double) -> JSON {
        [
            "saved": .string("pocket-" + id), "source": .null,
            "position": .number(position), "duration": 120, "playing": true, "sound": 0,
            "subtitle": .null, "title": "Film", "line": "A film", "poster": .null,
            "progress": ["key": "file:Films/One.mp4", "stableKey": .null, "path": .null, "poster": .null,
                         "addonKey": .null, "mediaSourceId": .null],
        ]
    }

    private func settle() async {
        for _ in 0..<8 { await Task.yield() }
    }
}

@MainActor private final class Heard { var events: [EngineEvent] = [] }

@MainActor
private final class TestEngine: Engine {
    struct Open {
        let url: URL
        let cookies: [HTTPCookie]
        let at: Double
        let sound: Int?
        let playing: Bool
        let picture: Bool
    }

    var happened: (EngineEvent) -> Void = { _ in }
    var opens: [Open] = []
    var seeks: [Double] = []
    var calls: [String] = []
    var announces = true
    var closing: () -> Void = {}
    var place: Double?
    var isReady = true
    var realSpeed = 1.0

    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        opens.append(Open(url: url, cookies: cookies, at: at, sound: sound, playing: playing, picture: picture))
        place = at
        if announces {
            let happened = happened
            Task { @MainActor in
                await Task.yield()
                happened(.time(at))
                happened(.playing(playing))
            }
        }
    }

    func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) {
        open(url, cookies: cookies, at: at, sound: sound, playing: playing, picture: true)
    }

    func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {}
    func play() {
        calls.append("play")
        happened(.playing(true))
    }
    func pause() {
        calls.append("pause")
        happened(.playing(false))
    }
    func seek(_ at: Double, exact: Bool) {
        seeks.append(at)
        place = at
    }
    func setSpeed(_ speed: Double) { realSpeed = speed }
    func takeSound(_ index: Int) -> Bool { true }
    func takeSubtitle(_ index: Int?) {}
    func close() {
        calls.append("close")
        closing()
    }

    func emit(_ event: EngineEvent) { happened(event) }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var value = 0.0
    var now: Double { lock.withLock { value } }
    func advance(_ seconds: Double) { lock.withLock { value += seconds } }
}

private final class TestWaiter: @unchecked Sendable {
    private struct Waiting {
        let until: Double
        let continuation: CheckedContinuation<Void, Never>
    }

    private let lock = NSLock()
    private let time: TestClock
    private var all: [Waiting] = []

    init(_ time: TestClock) { self.time = time }

    func wait(_ seconds: Double) async {
        await withCheckedContinuation { continuation in
            lock.withLock { all.append(Waiting(until: time.now + seconds, continuation: continuation)) }
        }
    }

    func advance(_ seconds: Double) async {
        time.advance(seconds)
        let ready = lock.withLock {
            let due = all.filter { $0.until <= time.now }
            all.removeAll { $0.until <= time.now }
            return due
        }
        ready.forEach { $0.continuation.resume() }
        for _ in 0..<8 { await Task.yield() }
    }
}
