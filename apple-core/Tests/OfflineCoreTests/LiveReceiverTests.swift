import XCTest
@testable import OfflineCore

@MainActor private final class Stage: LiveStage {
    var opened: [LivePlay] = [], plays: [String] = []
    var cancelled = 0, dropped = 0
    var failure: Error?
    var opening: () async throws -> Void = {}
    func open(_ request: LivePlay, as play: String, party: Bool) async throws {
        opened.append(request)
        plays.append(play)
        if let failure { throw failure }
        try await opening()
    }
    func cancel(unopened: Bool) { cancelled += 1; if unopened { dropped += 1 } }
}

@MainActor private final class Port: LivePlayer {
    var state: LiveState, key = "movie:tt1", ran: [LiveAction] = [], able = true
    init(_ title: String = "Heat", phase: LivePhase = .playing) {
        state = LiveState(phase, title, poster: "/poster")
        (state.position, state.duration, state.audio, state.audioTrack) = (10, 100, [.init("0", "Czech")], "0")
    }
    func run(_ action: LiveAction) -> Bool { ran.append(action); return able }
}

/// The same rules as the tests of the Android TV app.
@MainActor final class LiveReceiverTests: XCTestCase {
    private let server = FakeServer(), time = ManualTime(), stage = Stage()
    private var receiver: LiveReceiver!
    private var running: Task<Void, Never>?
    private var ids = 0

    private func connect() async {
        server.on("POST /api/live/receiver/reply", .null, status: 204)
        server.on("PUT /api/live/receiver/state", .null, status: 204)
        receiver = LiveReceiver(client(server), pace: time.pace, newId: { [unowned self] in ids += 1; return "id-\(ids)" })
        receiver.stage = stage
        running = Task { [receiver] in await receiver!.run() }
        await until("connected") { !self.reports.isEmpty }
        await time.settle()
    }
    override func tearDown() async throws { running?.cancel() }

    private var replies: [JSON] { server.bodies("POST /api/live/receiver/reply") }
    private var reports: [JSON] { server.bodies("PUT /api/live/receiver/state").map { $0["state"] } }
    private var connections: Int { server.lines.filter { $0.hasPrefix("GET /api/live?") }.count }
    private func say(_ name: String, _ body: JSON) async { server.say(name, body); await time.settle(); await time.settle() }
    private func play(_ id: String = "play-0001", replace: Bool = false, title: JSON = ["kind": "title", "type": "movie", "id": "tt1"]) -> JSON {
        ["id": .string(id), "title": title, "source": "k", "position": 42, "audio": "cs", "subtitle": nil, "replace": .bool(replace), "from": "Phone"]
    }
    private func command(_ id: String, _ play: String?, _ action: JSON) async { await say("command", action.with("id", .string(id)).with("playId", .string(play ?? ""))) }
    private func order(_ start: Double = 5) -> PlayOrder {
        PlayOrder(source: Source(stream("s1"))!, start: start, name: "Heat", line: "", poster: nil, key: "movie:tt1", kind: "movie", videoId: nil, keeper: PlayKeeper(client(server), .item, server: nil), episode: nil)
    }

    func testSaysItIsIdleOnceConnectedAndAnswersAProbe() async {
        await connect()
        XCTAssertEqual(reports, [.null])
        await say("probe", ["id": "probe-0001"])
        XCTAssertEqual(replies, [["id": "probe-0001", "result": "here", "state": nil]])
        await time.pass(60)
        XCTAssertEqual(reports.count, 1)
    }

    func testASentTitleKeepsItsIdFromOpeningToPlaying() async {
        await connect()
        await say("play", play())
        XCTAssertEqual(replies.last?["result"], "accepted")
        XCTAssertEqual(replies.last?["state"]["phase"], "opening")
        XCTAssertEqual(stage.opened.map(\.title), [.title(TitleRef("movie", "tt1"), nil)])
        XCTAssertEqual(stage.opened.first?.source, "k")
        XCTAssertEqual(stage.opened.first?.from, "Phone")
        let asked = stage.plays[0]
        receiver.describe(asked, "Heat", poster: nil)
        let dressed = receiver.dress(order(), for: asked)
        XCTAssertEqual(dressed.start, 42)
        XCTAssertEqual(dressed.tracks, ["audioLanguage": "cs", "subtitleLanguage": .null])
        let port = Port()
        receiver.attach(port)
        await time.pass(1)
        XCTAssertEqual(reports.last?["playId"].string, asked)
        XCTAssertEqual(reports.last?["phase"], "playing")
        // The next play is the viewer's own: it takes nothing from the phone.
        XCTAssertEqual(receiver.dress(order(), for: nil).start, 5)
        XCTAssertEqual(receiver.dress(order(), for: nil).tracks, [:])
    }

    func testAnotherTitleChosenOnTheTelevisionIsAPlayOfItsOwn() async {
        await connect()
        await say("play", play())
        receiver.choosing()
        let asked = stage.plays[0]
        XCTAssertEqual(receiver.dress(order(), for: nil).start, 5)
        XCTAssertNil(receiver.state)
        let port = Port("It")
        receiver.attach(port)
        XCTAssertNotEqual(receiver.state?.playId, asked)
        await command("stop-1000", asked, ["action": "stop"])
        XCTAssertEqual(replies.last?["result"], "refused")
        XCTAssertEqual(port.ran, [])
    }

    func testARunningPlayerIsOnlyReplacedWhenThePhoneSaysSo() async {
        await connect()
        let port = Port()
        receiver.attach(port)
        await say("play", play())
        XCTAssertEqual(replies.last?["result"], "busy")
        XCTAssertTrue(stage.opened.isEmpty && port.ran.isEmpty)
        let playing = replies.last?["state"]["playId"]
        await say("play", play("play-0002", replace: true))
        XCTAssertEqual(replies.last?["result"], "accepted")
        XCTAssertEqual(port.ran, [.stop])
        XCTAssertEqual(replies.last?["state"]["phase"], "opening")
        XCTAssertNotEqual(replies.last?["state"]["playId"], playing)
        // The old player leaving does not end the new title.
        receiver.detach(port)
        XCTAssertEqual(receiver.state?.phase, .opening)
    }

    func testACommandDeliveredTwiceRunsOnceAndAnswersTwice() async {
        await connect()
        let port = Port()
        receiver.attach(port)
        let id = receiver.state?.playId
        for _ in 0..<2 { await command("cmd-00001", id, ["action": "skip", "seconds": 10]) }
        XCTAssertEqual(port.ran, [.skip(10)])
        XCTAssertEqual(replies.map { $0["result"] }, ["accepted", "accepted"])
        XCTAssertEqual(replies.last?["state"]["lastCommand"], "cmd-00001")
    }

    func testALateCommandNeverReachesTheNextEpisode() async {
        await connect()
        let port = Port()
        receiver.attach(port)
        let first = receiver.state?.playId
        port.key = "series:tt9:1:2"
        await command("cmd-00001", first, ["action": "stop"])
        XCTAssertEqual(replies.last?["result"], "refused")
        XCTAssertEqual(port.ran, [])
        XCTAssertNotEqual(replies.last?["state"]["playId"].string, first)
    }

    func testACommandThePlayerCannotDoIsRefused() async {
        await connect()
        let port = Port()
        port.able = false
        receiver.attach(port)
        await command("cmd-00001", receiver.state?.playId, ["action": "next"])
        XCTAssertEqual(replies.last?["result"], "refused")
        XCTAssertEqual(replies.last?["state"]["lastCommand"], .null)
    }

    func testStopTakesAwayATitleThatIsStillOpeningAndNothingElseWorksOnIt() async {
        await connect()
        await say("play", play())
        let id = receiver.state?.playId
        await command("cmd-00001", id, ["action": "pause"])
        XCTAssertEqual(replies.last?["result"], "refused")
        await command("cmd-00002", id, ["action": "stop"])
        XCTAssertEqual(replies.last?["result"], "accepted")
        XCTAssertEqual(stage.cancelled, 1)
        XCTAssertNil(receiver.state)
    }

    func testATitleThatNeedsAChoiceSaysSoAndOneThatCannotOpenSaysThatForAWhile() async {
        await connect()
        await say("play", play())
        receiver.choosing()
        XCTAssertEqual(receiver.state?.phase, .choosing)
        receiver.left()
        XCTAssertNil(receiver.state)
        stage.failure = ApiError(404)
        await say("play", play("play-0002"))
        XCTAssertEqual(receiver.state?.phase, .failed)
        await time.pass(LiveReceiver.failedShown)
        XCTAssertNil(receiver.state)
        stage.failure = nil
        await say("play", play("play-0003"))
        receiver.choosing(possible: false)
        XCTAssertEqual(receiver.state?.phase, .failed)
    }

    func testATitleStillOpeningWhenTheAppLeavesNeverStartsLater() async {
        await connect()
        await say("play", play())
        receiver.away()
        XCTAssertNil(receiver.state)
        XCTAssertEqual([stage.cancelled, stage.dropped], [1, 1])
        let port = Port()
        receiver.attach(port)
        receiver.away()
        XCTAssertEqual(receiver.state?.phase, .playing)
        XCTAssertEqual(stage.cancelled, 1)
        // The player it was to replace is still leaving, and saves its place on the way.
        await say("play", play("play-0002", replace: true))
        receiver.away()
        XCTAssertEqual([stage.cancelled, stage.dropped], [2, 1])
        // One that waits for the viewer's choice is still there when they come back.
        receiver.detach(port)
        await say("play", play("play-0003"))
        receiver.choosing(settled: false)
        receiver.choosing()
        receiver.away()
        XCTAssertEqual(stage.cancelled, 2)
        XCTAssertEqual(receiver.state?.phase, .choosing)
    }

    func testAPlayerTheViewerStartsWhileTheSentTitleIsLookedUpStays() async {
        await connect()
        var opened = false
        stage.opening = { [time] in try await time.pace.wait(4); opened = true }
        await say("play", play())
        let asked = receiver.state?.playId
        let port = Port("It")
        receiver.attach(port)
        XCTAssertEqual(receiver.state?.title, "It")
        XCTAssertNotEqual(receiver.state?.playId, asked)
        await time.pass(5)
        XCTAssertFalse(opened)
    }

    func testAnAnswerDoesNotWaitBehindASlowReport() async {
        await connect()
        let port = Port()
        receiver.attach(port)
        await time.pass(1)
        server.hold("PUT /api/live/receiver/state")
        port.state.phase = .paused
        receiver.touch()
        await time.settle()
        let before = reports.count
        await say("probe", ["id": "probe-0001"])
        await until("answer") { self.replies.last?["state"]["phase"] == "paused" }
        server.release("PUT /api/live/receiver/state")
        // The report given up may still reach the server, after the answer: the truth follows it.
        await time.pass(2)
        XCTAssertEqual(reports.count, before + 1)
        XCTAssertEqual(reports.last?["phase"], "paused")
        XCTAssertEqual(connections, 1)
    }

    func testWithoutAWatchingPhoneOnlyChangesAreReportedAndWithOneThePlaceToo() async {
        await connect()
        let port = Port()
        receiver.attach(port)
        await time.pass(0.5)
        func run(_ seconds: Int) async { for _ in 0..<seconds { await time.pass(1); port.state.position += 1 } }
        server.forgetLog()
        await run(30)
        XCTAssertEqual(reports.count, 0)
        await say("watched", ["on": true])
        server.forgetLog()
        await run(35)
        XCTAssertTrue((3...4).contains(reports.count), "\(reports.count)")
        await say("watched", ["on": false])
        server.forgetLog()
        port.state.position = 5
        await time.pass(1.5)
        XCTAssertEqual(reports.map { $0["position"] }, [5])
        port.state.phase = .paused
        receiver.touch()
        await time.pass(0.3)
        XCTAssertEqual(reports.last?["phase"], "paused")
    }

    func testOneFieldTheServerWouldRefuseNeverLosesTheReport() async {
        await connect()
        let port = Port()
        (port.state.poster, port.state.position, port.state.duration, port.state.speed, port.state.next) = ("file:///x", .nan, -1, 0, "")
        port.state.audio = [.init("0", String(repeating: "x", count: 500)), .init("1", "")]
        port.state.subtitles = (0..<150).map { .init("e\($0)", "S") }
        receiver.attach(port)
        let said = receiver.state!.json
        XCTAssertEqual([said["poster"], said["next"]], [.null, .null])
        XCTAssertEqual([said["position"], said["duration"], said["speed"]], [0, 0, 0.1])
        XCTAssertEqual(said["audio"].items.map { $0["label"].words.count }, [200])
        XCTAssertEqual(said["subtitles"].items.count, 100)
    }

    func testAReportThatFailedIsSentAgain() async {
        await connect()
        server.on("PUT /api/live/receiver/state") { _ in throw URLError(.timedOut) }
        let port = Port(phase: .paused)
        receiver.attach(port)
        await time.pass(0.5)
        let tried = reports.count
        server.on("PUT /api/live/receiver/state", .null, status: 204)
        await time.pass(7)
        XCTAssertEqual(reports.count, tried + 1)
        XCTAssertEqual(reports.last?["phase"], "paused")
    }

    func testReconnectsAfterTheConnectionEndsAndTellsEverythingAgain() async {
        await connect()
        let port = Port()
        receiver.attach(port)
        await time.pass(6)
        server.forgetLog()
        server.hangUp()
        await time.pass(1.3)
        XCTAssertEqual(connections, 1)
        XCTAssertEqual(reports.map { $0["phase"] }, ["playing"])
    }

    func testKeepsTryingAServerThatIsAwayWithLongerAndLongerWaits() async {
        await connect()
        await time.pass(6)
        server.on("GET /api/live?receiver=1") { _ in throw URLError(.cannotConnectToHost) }
        server.hangUp()
        await time.pass(300)
        XCTAssertTrue((10...18).contains(connections), "\(connections)")
    }

    func testStaysQuietAgainstAServerThatHasNoChannelForIt() async {
        for status in [401, 403, 404] {
            let server = FakeServer()
            server.on("GET /api/live?receiver=1", ["messageKey": "err.x"], status: status)
            await LiveReceiver(client(server), pace: time.pace).run()
            XCTAssertEqual(server.lines.count, 1)
        }
    }

    func testAPlaceInAPartyIsTakenWhenNothingPlaysOrWhenThePhoneInsists() async {
        await connect()
        var taken: [String] = []
        receiver.join = { taken.append($0) }
        func ask(_ id: String, _ replace: Bool = false) async -> JSON? {
            await say("join", ["id": .string(id), "nonce": .string(id), "replace": .bool(replace)])
            return replies.last?["result"]
        }
        let first = await ask("join-0001")
        XCTAssertEqual(first, "accepted")
        let port = Port()
        receiver.attach(port)
        let second = await ask("join-0002"), third = await ask("join-0003", true)
        XCTAssertEqual([second, third], ["busy", "accepted"])
        XCTAssertEqual(taken, ["join-0001", "join-0003"])
    }

    func testAPartysTitleStartsWhereThePartyIsByThenAndSaysWhetherItStarted() async {
        await connect()
        var at = 10.0, outcomes: [Bool] = []
        func open() async { receiver.openForParty(.title(TitleRef("movie", "tt1"), nil), source: "k", at: { at }) { outcomes.append($0) }; await time.settle() }
        await open()
        at = 25
        let dressed = receiver.dress(order(), for: stage.plays.last)
        XCTAssertEqual(dressed.start, 25)
        XCTAssertEqual(dressed.tracks, [:])
        let port = Port()
        receiver.attach(port)
        XCTAssertEqual(outcomes, [true])
        await open()
        receiver.left()
        XCTAssertEqual(outcomes, [true, false])
        await open()
        await say("play", play("play-0009", replace: true))
        XCTAssertEqual(outcomes, [true, false, false])
    }

    func testLeavingTheAppWhileAPartysTitleOpensTellsTheParty() async {
        await connect()
        var interrupted = 0
        receiver.interrupted = { interrupted += 1 }
        receiver.openForParty(.file("A.mkv"), source: nil, at: { 0 }) { _ in }
        // The phone may no longer play here, but the party goes on.
        receiver.away(stopped: false)
        XCTAssertNotNil(receiver.state)
        receiver.away()
        XCTAssertNil(receiver.state)
        XCTAssertEqual(interrupted, 1)
    }

    func testReadsWhatAPhoneSends() {
        XCTAssertEqual(LiveTitle(["kind": "title", "type": "series", "id": "tt9", "season": 1, "episode": 2])?.json, ["kind": "title", "type": "series", "id": "tt9", "season": 1, "episode": 2])
        XCTAssertEqual(LiveTitle(["kind": "file", "path": "a/b.mkv"])?.way, .play("a/b.mkv"))
        XCTAssertEqual(LiveTitle(["kind": "remote", "libraryId": "l", "itemId": "i"])?.way, .server(ServerItem("l", "i")))
        XCTAssertNil(LiveTitle(["kind": "hologram"]))
        XCTAssertNil(LiveEvent("new-thing", [:]))
        XCTAssertEqual(LiveEvent("command", ["id": "c", "playId": "p", "action": "subtitle", "track": nil]), .command(id: "c", play: "p", .subtitle(nil)))
        XCTAssertNil(LiveEvent("command", ["id": "c", "playId": "p", "action": "dance"]))
        XCTAssertEqual(LivePlay(["id": "p", "title": ["kind": "file", "path": "x"]])?.tracks, [:], "nothing said leaves the tracks to the account")
    }
}
