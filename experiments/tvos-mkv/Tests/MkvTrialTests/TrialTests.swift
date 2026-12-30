import Foundation
import XCTest
@testable import MkvTrial
@testable import OfflineCore

/// Writes down everything it is told. A spy for both sides of the door.
@MainActor final class Spy: Engine {
    var happened: (EngineEvent) -> Void = { _ in }
    let name: String
    let shared: Diary
    var place: Double?
    var isReady = true, realSpeed = 1.0
    init(_ name: String, _ shared: Diary) { (self.name, self.shared) = (name, shared) }
    private func note(_ what: String) { shared.lines.append("\(name) \(what)") }
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) { note("open \(url.path) \(Int(at)) \(playing) sound \(sound ?? -1)") }
    func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) { note("online \(url.path)") }
    func play() { note("play") }
    func pause() { note("pause") }
    func seek(_ at: Double, exact: Bool) { note("seek \(Int(at))") }
    func setSpeed(_ speed: Double) {}
    func takeSound(_ index: Int) -> Bool { note("sound \(index)"); return true }
    func takeSubtitle(_ index: Int?) { note("subtitle \(index ?? -1)") }
    func close() { note("close") }
}
@MainActor final class Diary { var lines: [String] = [] }

/// A server made of answers.
final class Server: Transport, @unchecked Sendable {
    private let lock = NSLock()
    private var asked: [(line: String, body: JSON)] = []
    var plays: [JSON] { lock.withLock { asked.filter { $0.line == "POST /api/playback" }.map(\.body) } }
    var lines: [String] { lock.withLock { asked.map(\.line) } }
    /// What every start answers, in turn; the last one stays.
    var answers: [JSON] = []
    /// What "/p1/track" and "/p1/escalate" answer.
    var conversions: [String: JSON] = [:]
    func send(_ request: URLRequest) async throws -> Reply {
        let line = "\(request.httpMethod ?? "GET") \(request.url!.path)"
        let body = request.httpBody.flatMap { try? JSON(data: $0) } ?? .null
        let made: JSON? = lock.withLock {
            asked.append((line, body))
            if let one = conversions.first(where: { line.hasSuffix($0.key) }) { return one.value }
            guard line == "POST /api/playback" else { return nil }
            return answers.count > 1 ? answers.removeFirst() : answers.first
        }
        if let made { return Reply(body: made.data) }
        return line.hasPrefix("POST") || line.hasPrefix("DELETE") ? Reply(body: Data("{}".utf8)) : Reply(status: 404, body: Data(#"{"error":"missing"}"#.utf8))
    }
    func open(_ request: URLRequest) async throws -> (reply: Reply, lines: AsyncThrowingStream<String, Error>) { throw URLError(.badURL) }
}

@MainActor final class TrialTests: XCTestCase {
    private let diary = Diary(), server = Server()
    private var log: [String] { diary.lines }
    private var kind = Container.matroska
    private var reads = 0
    private var gate: CheckedContinuation<Void, Never>?
    private var holdsHead = false

    private nonisolated static let sounds: JSON = [["language": "cs", "codec": "aac"], ["language": "en", "codec": "opus"]]
    private func direct(_ id: String = "p1") -> JSON { ["id": .string(id), "mode": "direct", "url": "/api/media/1", "duration": 6000, "offset": 0, "audioTracks": Self.sounds, "audioTrack": 1, "subtitleTracks": [], "playing": ["videoCodec": "h264"]] }
    private func remux(_ id: String = "p2", from: Double = 0) -> JSON { direct(id).with("mode", "remux").with("playlist", .bool(true)).with("url", .string("/api/playback/\(id)/1/master.m3u8")).with("offset", .number(from)).with("streamStart", .number(from)) }

    private func order(_ change: [String: JSON] = [:], start: Double = 0) -> PlayOrder {
        let raw = JSON.object(["sourceId": "s1", "kind": "library", "playable": true, "localPath": "Films/One.mkv", "title": "One"].merging(change) { $1 })
        let source = Source(raw)!
        return PlayOrder(source: source, start: start, name: "One", line: "", poster: nil, key: "movie:one", kind: "movie", videoId: nil,
                         keeper: PlayKeeper(client, .title("movie:one", stableKey: nil, mediaSource: nil), server: nil), episode: nil)
    }
    private lazy var client = Client(Address("http://tv.test:8090")!, transport: server, store: nil, device: DeviceChoices())
    private let rules = TrialRules(isOn: true, files: ["Films/One.mkv"])
    private let usualSkills: JSON = ["h264": true, "containers": ["mp4", "ts"], "audioDecode": ["aac"]]
    private let bothSkills: JSON = ["h264": true, "containers": ["mp4", "ts", "mkv"], "audioDecode": ["aac", "opus"], "opus": true]

    private func make(_ order: PlayOrder, _ rules: TrialRules? = nil, patience: Double = 1000) -> (PlayerModel, TrialEngine, Spy, Spy) {
        let usual = Spy("usual", diary), candidate = Spy("candidate", diary)
        let engine = TrialEngine(usual: usual, candidate: candidate, rules: rules ?? self.rules, both: bothSkills, patience: patience, head: { [weak self] _, _ in
            guard let self else { return nil }
            reads += 1
            if holdsHead { await withCheckedContinuation { self.gate = $0 } }
            return kind
        })
        let player = PlayerModel(client, engine, order, preferences: Preferences(), Texts("en"), capabilities: usualSkills)
        player.detour = engine
        return (player, engine, usual, candidate)
    }
    private func until(_ what: String, line: UInt = #line, _ holds: () -> Bool) async {
        for _ in 0..<600 where !holds() { try? await Task.sleep(for: .milliseconds(5)) }
        XCTAssertTrue(holds(), "\(what): \(log)", line: line)
    }

    // The way of a film

    func testAListedMatroskaGoesToTheCandidateAlone() async {
        server.answers = [direct()]
        let (player, engine, _, _) = make(order())
        await player.start()
        await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
        XCTAssertEqual(engine.owner, .candidate)
        XCTAssertEqual(server.plays.first?["capabilities"], bothSkills)
        XCTAssertFalse(log.contains { $0.hasPrefix("usual") }, "\(log)")
    }

    func testEverythingElseKeepsItsWay() async {
        let ways: [(String, PlayOrder, TrialRules)] = [
            ("switched off", order(), TrialRules(isOn: false, files: ["Films/One.mkv"])),
            ("not listed", order(["localPath": "Films/Two.mkv"]), rules),
            ("no path", order(["localPath": .null]), rules),
            ("an addon", order(["kind": "remote"]), rules),
            ("a media server", order(["kind": "library", "remoteItem": ["library": "x"]]), rules),
            ("only online", order(["onlineOnly": true]), rules),
        ]
        for (what, order, rules) in ways {
            diary.lines = []
            server.answers = [remux()]
            let (player, engine, _, _) = make(order, rules)
            await player.start()
            XCTAssertEqual(engine.owner, .usual, what)
            XCTAssertEqual(server.plays.last?["capabilities"], usualSkills, what)
            XCTAssertFalse(log.contains { $0.hasPrefix("candidate") }, "\(what): \(log)")
            await player.close()
        }
        XCTAssertEqual(reads, 0)
    }

    func testAnAnswerThatIsNotTheFileItselfKeepsItsWay() async {
        for (what, answer) in [("repacked by an old server", remux()), ("limited", direct().with("limit", 720)), ("a list", direct().with("playlist", .bool(true))),
                               ("another picture", direct().with("playing", ["videoCodec": "av1"])), ("nothing known", direct().with("playing", .null))] as [(String, JSON)] {
            diary.lines = []
            server.answers = [answer]
            let (player, engine, _, _) = make(order())
            await player.start()
            XCTAssertEqual(engine.owner, .usual, what)
            XCTAssertFalse(log.contains { $0.hasPrefix("candidate") }, "\(what): \(log)")
            await player.close()
        }
    }

    func testAWebmNamedMkvStartsAgainTheUsualWay() async {
        kind = .webm
        server.answers = [direct(), remux()]
        let (player, engine, _, _) = make(order())
        await player.start()
        await until("goes back") { engine.owner == .usual }
        XCTAssertFalse(log.contains { $0.hasPrefix("candidate open") }, "\(log)")
        XCTAssertEqual(server.plays.map { $0["capabilities"] }, [bothSkills, usualSkills])
    }

    func testProtectedFilmsBetweenOrdinaryOnesNeverReachTheCandidate() async {
        let (_, engine, _, _) = make(order())
        let url = URL(string: "http://tv.test:8090/api/media/1")!
        _ = engine.capabilities(for: order(), asked: [:])
        engine.answered(direct(), for: order())
        engine.open(url, cookies: [], at: 0, sound: nil, playing: true, picture: true)
        await until("ordinary") { self.log.contains { $0.hasPrefix("candidate open") } }
        diary.lines = []
        engine.open(online: URL(string: "http://tv.test:8090/api/online/1")!, cookies: [], client.licence(["id": "o1"]), at: 0, playing: true)
        engine.takeSubtitle(2)
        engine.pause()
        engine.play()
        engine.seek(40, exact: false)
        XCTAssertEqual(log, ["candidate close", "usual online /api/online/1", "usual subtitle 2", "usual pause", "usual play", "usual seek 40"])
        diary.lines = []
        _ = engine.capabilities(for: order(), asked: [:])
        engine.answered(direct(), for: order())
        engine.open(url, cookies: [], at: 0, sound: nil, playing: true, picture: true)
        await until("ordinary again") { self.log.contains { $0.hasPrefix("candidate open") } }
        XCTAssertEqual(log.first, "usual close")
    }

    // When it fails

    func testAFailureGoesOnOnceFromTheSamePlaceWithTheSkillsOfTheUsualEngine() async {
        server.answers = [direct(), remux(from: 300)]
        let (player, engine, usual, candidate) = make(order())
        await player.start()
        await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
        candidate.happened(.time(300.4))
        candidate.happened(.playing(true))
        player.pause()
        candidate.happened(.playing(false))
        candidate.happened(.unreadable)
        candidate.happened(.unreadable)
        await until("goes on") { self.log.contains { $0.hasPrefix("usual open") } }
        // Late words of the engine that has left.
        candidate.happened(.ended)
        candidate.happened(.time(5))
        XCTAssertEqual(engine.owner, .usual)
        XCTAssertEqual(server.plays.count, 2)
        // The server copied Opus for the candidate; the usual engine never said it can play it.
        XCTAssertEqual(server.plays.last?["capabilities"], usualSkills)
        XCTAssertEqual(server.plays.last?["audioTrack"], 1)
        XCTAssertEqual(server.plays.last?["time"].double ?? 0, 300.4, accuracy: 0.01)
        XCTAssertTrue(server.lines.contains("DELETE /api/playback/p1"), "\(server.lines)")
        XCTAssertLessThan(log.firstIndex(of: "candidate close")!, log.firstIndex { $0.hasPrefix("usual open") }!)
        // Film time 300.4 is 0.4 s of a stream that starts at 300, and the film was paused.
        XCTAssertTrue(log.contains { $0.hasPrefix("usual open /api/playback/p2/1/master.m3u8 0 false") }, "\(log)")
        usual.happened(.time(0.4))
        XCTAssertEqual(player.position, 300.4, accuracy: 0.01)
        XCTAssertFalse(player.offersNext)
        XCTAssertNil(player.trouble)
        // It is not tried again on this film.
        XCTAssertNil(engine.capabilities(for: player.order, asked: [:]))
    }

    func testAStallCountsAsAFailure() async {
        server.answers = [direct(), remux()]
        let (player, engine, _, candidate) = make(order(), patience: 0.05)
        await player.start()
        await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
        candidate.happened(.time(1))
        candidate.happened(.waiting(true))
        await until("goes back") { engine.owner == .usual }
        XCTAssertNil(player.trouble)
    }

    func testAFailedReturnSaysSo() async {
        server.answers = [direct(), remux()]
        let (player, _, usual, candidate) = make(order())
        await player.start()
        await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
        candidate.happened(.unreadable)
        await until("goes back") { self.log.contains { $0.hasPrefix("usual open") } }
        server.answers = [remux("p3")]
        usual.happened(.unreadable)
        await until("says so") { player.trouble != nil }
        XCTAssertEqual(log.filter { $0.hasPrefix("candidate open") }.count, 1)
    }

    func testAConversionAskedForNeverUsesTheSkillsOfTheCandidate() async {
        for (what, quality) in [("a height", PlayerModel.Quality.height(720)), ("forced", .forced)] {
            diary.lines = []
            server.answers = [direct(), remux("p2")]
            let converted = remux("p2").with("url", "/api/playback/p2/2/master.m3u8")
            server.conversions = ["/p1/track": remux("p1"), "/p1/escalate": remux("p1"), "/p2/track": converted.with("quality", 720), "/p2/escalate": converted]
            let before = server.lines.count
            let (player, engine, _, candidate) = make(order())
            await player.start()
            await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
            candidate.happened(.time(50))
            await player.choose(quality)
            XCTAssertEqual(engine.owner, .usual, what)
            XCTAssertEqual(server.plays.last?["capabilities"], usualSkills, what)
            XCTAssertTrue(server.lines.dropFirst(before).contains("DELETE /api/playback/p1"), "\(what): \(server.lines)")
            XCTAssertTrue(log.last { $0.contains("open") }?.hasPrefix("usual open /api/playback/p2/2/") == true, "\(what): \(log)")
            XCTAssertFalse(log.contains { $0.hasPrefix("usual open /api/playback/p1/") }, "\(what): \(log)")
            XCTAssertEqual(player.quality, quality, what)
            await player.close()
        }
    }

    func testATextSubtitleChangesNothingAboutTheEngine() async {
        let texts = direct().with("subtitleTracks", [["language": "cs", "codec": "subrip", "text": true]])
        server.answers = [texts]
        server.conversions = ["/p1/track": texts.with("subtitleTrack", 0)]
        let (player, engine, _, candidate) = make(order())
        await player.start()
        await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
        candidate.happened(.time(50))
        await player.choose(.embedded(0))
        XCTAssertEqual(engine.owner, .candidate)
        XCTAssertEqual(server.plays.count, 1)
        XCTAssertEqual(log.filter { $0.contains("open") }.count, 1)
    }

    // Late answers

    func testClosingWhileItOpensLeavesNothing() async {
        holdsHead = true
        server.answers = [direct()]
        let (player, engine, _, _) = make(order())
        await player.start()
        await until("reads") { self.gate != nil }
        await player.close()
        gate?.resume()
        try? await Task.sleep(for: .milliseconds(30))
        XCTAssertEqual(engine.owner, .none)
        XCTAssertFalse(log.contains { $0.hasPrefix("candidate open") }, "\(log)")
    }

    func testAMoveAndAPauseWhileItOpensHold() async {
        holdsHead = true
        server.answers = [direct()]
        let (player, _, _, _) = make(order())
        await player.start()
        await until("reads") { self.gate != nil }
        player.seek(1200)
        player.seek(900)
        player.pause()
        gate?.resume()
        await until("opens") { self.log.contains { $0.hasPrefix("candidate open") } }
        XCTAssertTrue(log.contains { $0.hasPrefix("candidate open /api/media/1 900 false") }, "\(log)")
        XCTAssertEqual(log.filter { $0.contains("seek") }, [])
    }

    // The head of a file

    func testContainers() {
        func head(_ type: String) -> Data { Data([0x1A, 0x45, 0xDF, 0xA3, 0x80 | UInt8(type.count + 7), 0x42, 0x86, 0x81, 1, 0x42, 0x82, 0x80 | UInt8(type.count)] + Array(type.utf8)) }
        XCTAssertEqual(Container(head("matroska")), .matroska)
        XCTAssertEqual(Container(head("webm")), .webm)
        XCTAssertEqual(Container(head("else")), .other)
        XCTAssertEqual(Container(Data([0, 0, 0, 0x20, 0x66, 0x74, 0x79, 0x70])), .other)
        XCTAssertEqual(Container(Data()), .other)
        XCTAssertEqual(Container(head("matroska").prefix(9)), .other)
        XCTAssertEqual(Container(Data([0x1A, 0x45, 0xDF, 0xA3, 0xFF, 0x42, 0x82, 0x01])), .other)
    }

    func testTheSwitchNeedsBothItsParts() {
        XCTAssertFalse(TrialRules([:]).isOn)
        XCTAssertTrue(TrialRules(["MKV_TRIAL": "1"]).files.isEmpty)
        XCTAssertEqual(TrialRules(["MKV_TRIAL": "1", "MKV_TRIAL_FILES": "a/b.mkv|c.mkv"]).files, ["a/b.mkv", "c.mkv"])
    }
}
