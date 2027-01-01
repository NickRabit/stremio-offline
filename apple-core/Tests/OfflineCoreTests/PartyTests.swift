import XCTest
@testable import OfflineCore

/// Keeping one picture on the time line. The same cases as on Android TV and on the web.
@MainActor final class PartySyncTests: XCTestCase {
    func testAnswersTheSameCasesAsTheWebPlayer() throws {
        let file = URL(filePath: #filePath).deletingLastPathComponent().appending(path: "../../../web/src/party-drift-cases.json")
        let cases = try JSON(data: Data(contentsOf: file)).items
        XCTAssertGreaterThan(cases.count, 10)
        for one in cases {
            let answer = correctDrift(one["ahead"].double!, direct: one["direct"].isTrue, sinceMove: one["sinceMoveMs"].double! / 1000, sinceSeek: one["sinceSeekMs"].double! / 1000, rate: one["rate"].double!)
            XCTAssertEqual(answer, one["expect"].double.map { .rate($0) } ?? .seek, one["name"].words)
        }
    }

    func testSoundThatCannotChangeItsSpeedWaitsWhenAheadAndMovesWhenClearlyBehind() {
        func fixed(_ ahead: Double, direct: Bool = true, sinceSeek: Double = 60) -> Correction { correctDrift(ahead, direct: direct, sinceMove: 60, sinceSeek: sinceSeek, rate: 1, fixed: true) }
        XCTAssertEqual([fixed(0.25), fixed(0.4), fixed(3.1), fixed(9.9, direct: false), fixed(10.1)], [.rate(1), .wait, .wait, .wait, .seek])
        XCTAssertEqual([fixed(-1.4), fixed(-1.6), fixed(-1.6, sinceSeek: 10), fixed(-4.9, direct: false), fixed(-5.1, direct: false)], [.rate(1), .seek, .rate(1), .rate(1), .seek])
    }

    func testTheClockTrustsTheAnswerWithTheShortestRoundTrip() async {
        var now = 0.0, trips = [(0.4, 0.0), (0.04, 0.02), (0.6, 0.0)]
        let clock = ServerClock(local: { now }) {
            let (total, there) = trips.removeFirst(), answer = now + there + 5
            now += total
            return answer
        }
        await clock.measure(3)
        XCTAssertEqual(clock.now, now + 5, accuracy: 1e-9)
    }

    func testTheClockKeepsWhatItKnewWhenNothingAnswers() async {
        let clock = ServerClock(local: { 10 }) { throw ApiError.unreachable }
        clock.assume(10.7)
        await clock.measure(3)
        XCTAssertEqual(clock.now, 10.7, accuracy: 1e-9)
    }

    /// A film on the test's own time, with a load after each move.
    private final class Film: PartyPlayer {
        var place = 0.0, plays = false, speed = 1.0, load = 0.0, loading = 0.0, opened = true, hasFailed = false, hasFixedRate = false, isOverTheAir = false, isOver = false, short = 0.0
        var moves: [Double] = [], lag = 0.0, startLag = 0.0, speeds: [Double] = []
        func pass(_ seconds: Double) { if loading > 1e-9 { loading -= seconds } else if plays { if lag > 1e-9 { lag -= seconds } else { place += seconds * speed } } }
        var isBusy: Bool { !opened }
        var isReady: Bool { loading <= 1e-9 }
        var isPaused: Bool { !plays }
        var isDirect: Bool { true }
        func run() { plays = true; lag = max(lag, startLag) }
        func stand() { plays = false }
        func move(to place: Double) { moves.append(place); self.place = place - short; loading = load; lag = max(lag, startLag) }
        func set(rate: Double) { speed = rate; speeds.append(rate) }
    }

    private let film = Film(), time = ManualTime()
    private var reports: [PartyStatus] = [], said = 0, anchors: [Double] = []
    private var line = PartyLine(1, .paused, 100, at: 0)
    private lazy var driver = PartyDriver(film, now: { [time] in time.now + 1000 }, pace: time.pace) { [unowned self] in said += 1; if reports.last != $0 { reports.append($0) } } anchor: { [unowned self] in anchors.append($1) }
    private var ahead: Double { film.place - line.place(at: time.now + 1000) }

    private func go(_ state: PartyLine.State, in seconds: Double = 0) async {
        line = PartyLine(1, state, 100, at: time.now + 1000 + seconds)
        driver.follow(line)
        await time.settle()
    }
    private func pass(_ seconds: Double) async {
        for step in 1...Int((seconds * 100).rounded()) {
            film.pass(0.01)
            await time.step(0.01)
            if step % 25 == 0 { driver.tick(); await time.settle() }
        }
    }

    func testGoesToThePlaceSaysItIsReadyAndStartsAtTheAgreedInstant() async {
        film.load = 0.6
        await go(.waiting)
        XCTAssertEqual(film.moves, [100])
        XCTAssertEqual(reports, [.loading])
        await pass(1)
        XCTAssertEqual(reports, [.loading, .ready])
        XCTAssertFalse(film.plays)
        await go(.playing, in: 0.5)
        await pass(0.49)
        XCTAssertFalse(film.plays)
        await pass(0.06)
        XCTAssertTrue(film.plays)
        XCTAssertEqual(ahead, 0, accuracy: 0.06)
    }

    func testThePictureStaysWhenOnlySomebodyElseIsWaitedFor() async {
        film.place = 100.4
        await go(.waiting)
        XCTAssertEqual(film.moves, [])
        await go(.paused)
        XCTAssertEqual(film.moves, [100])
    }

    func testASmallDifferenceIsCaughtUpWithSpeed() async {
        film.place = 100
        await go(.playing)
        await pass(0.25)
        film.place -= 1
        await pass(6)
        XCTAssertEqual(film.speed, 1.05)
        await pass(25)
        XCTAssertEqual(film.speed, 1)
        XCTAssertEqual(ahead, 0, accuracy: 0.12)
        XCTAssertEqual(film.moves, [])
    }

    func testTheLineOfSomebodyAloneStaysWithAPictureThatStandsFailedOrWasPaused() async {
        film.place = 100
        driver.alone = true
        await go(.playing)
        await pass(6)
        let stood = film.place
        film.loading = 7
        await pass(6)
        XCTAssertEqual(anchors.count, 2)
        XCTAssertFalse(reports.contains(.stalled))
        (film.hasFailed, film.place) = (true, 0)
        await pass(6)
        XCTAssertEqual(anchors.count, 3)
        for place in anchors { XCTAssertEqual(place, stood, accuracy: 0.3) }
        (film.hasFailed, film.place, film.loading) = (false, stood, 0)
        line = PartyLine(1, .paused, stood + 9, at: time.now + 1000)
        driver.follow(line)
        await pass(2)
        XCTAssertEqual(anchors.count, 4)
        XCTAssertEqual(anchors.last ?? 0, film.place, accuracy: 0.3)
        XCTAssertEqual(film.moves, [])
    }

    func testAPauseDoesNotSkipWhatSpeakersOverTheAirAreBehind() async {
        (film.isOverTheAir, film.place, film.startLag) = (true, 100, 2)
        await go(.playing)
        await pass(10)
        line = PartyLine(1, .paused, line.place(at: time.now + 1000), at: time.now + 1000)
        driver.follow(line)
        await pass(2)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(film.moves, [])
        XCTAssertEqual(reports.last, .ready)
    }

    func testSomebodyAloneKeepsTheSpeedAndThePlaceAndIsCorrectedOnceThereAreTwo() async {
        film.place = 100
        film.lag = 2
        driver.alone = true
        await go(.playing)
        await pass(4.5)
        XCTAssertEqual(anchors, [])
        await pass(1)
        XCTAssertEqual(anchors.count, 1)
        XCTAssertEqual(anchors.first ?? 0, film.place, accuracy: 0.6)
        await pass(10)
        XCTAssertEqual(film.speeds + film.moves, [])
        XCTAssertTrue(film.plays)
        line = PartyLine(1, .paused, 117, at: time.now + 1000)
        driver.follow(line)
        await pass(0.5)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(film.moves, [], "a pause does not move the picture")
        line = PartyLine(1, .playing, film.place + 2, at: time.now + 1000)
        driver.follow(line)
        await pass(6)
        XCTAssertEqual(film.speeds + film.moves, [])
        driver.alone = false
        await pass(0.5)
        XCTAssertEqual(film.speeds, [1.05])
    }

    func testMovesWhenFarBehindAndWaitsWhenItLandsAhead() async {
        film.place = 100
        await go(.playing)
        await pass(6)
        film.place -= 8
        film.load = 0.1
        await pass(0.25)
        XCTAssertEqual(film.moves.count, 1)
        await pass(1.5)
        XCTAssertEqual(film.speed, 1)
        XCTAssertEqual(ahead, 0, accuracy: 0.1)
    }

    func testAStreamThatLandsShortEveryTimeIsNotMovedForEver() async {
        (film.short, film.load) = (6, 0.3)
        await go(.playing)
        film.place = 40
        await pass(20)
        XCTAssertTrue(film.plays)
        XCTAssertLessThanOrEqual(film.moves.count, 4)
        await pass(60)
        XCTAssertLessThanOrEqual(film.moves.count, 7)
    }

    func testJoinsLateOpensAheadAndStartsWhenTheOthersGetThere() async {
        film.opened = false
        await go(.playing)
        await pass(1)
        XCTAssertEqual(reports, [.loading])
        (film.place, film.opened) = (103, true)
        driver.opened()
        await pass(1.5)
        XCTAssertFalse(film.plays)
        await pass(0.75)
        XCTAssertTrue(film.plays)
        XCTAssertEqual(ahead, 0, accuracy: 0.1)
    }

    func testAStallIsReportedOnlyAfterASecondAndAHalf() async {
        film.place = 100
        await go(.playing)
        await pass(1)
        film.loading = 1.2
        await pass(1.5)
        XCTAssertFalse(reports.contains(.stalled))
        film.loading = 3
        await pass(2)
        XCTAssertEqual(reports.last, .stalled)
        await pass(1.5)
        XCTAssertEqual(reports.last, .ready)
    }

    func testASourceThatCannotBePlayedDoesNotHoldTheOthersUp() async {
        (film.opened, film.hasFailed) = (false, true)
        await go(.waiting)
        XCTAssertEqual(reports, [.apart])
        film.hasFailed = false
        driver.opened()
        driver.tick()
        XCTAssertEqual(reports, [.apart, .loading])
    }

    func testAViewerWhoPausedAloneIsLeftAloneAndBroughtBack() async {
        film.place = 100
        await go(.playing)
        await pass(0.5)
        driver.apart(true)
        film.plays = false
        let before = said
        await pass(10)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(reports.last, .apart)
        XCTAssertGreaterThan(said, before + 5, "said again, in case the first one got lost")
        driver.apart(false)
        await pass(2)
        XCTAssertTrue(film.plays)
        XCTAssertEqual(ahead, 0, accuracy: 0.1)
    }

    func testTheOriginalIsMovedOnceMoreWhenTheFirstMoveTookLongerThanAllowedFor() async {
        film.place = 100
        await go(.playing)
        await pass(6)
        driver.apart(true)
        film.plays = false
        await pass(5)
        film.load = 1.4
        driver.apart(false)
        await pass(5)
        XCTAssertEqual(film.moves.count, 2)
        XCTAssertTrue(film.plays)
        XCTAssertEqual(ahead, 0, accuracy: 0.1)
    }

    func testAFixedSpeedIsNeverTouched() async {
        (film.hasFixedRate, film.place) = (true, 100)
        await go(.playing)
        await pass(6)
        film.place += 1.2
        await pass(3)
        XCTAssertEqual(film.speed, 1)
        XCTAssertTrue(film.plays)
        XCTAssertEqual(ahead, 0, accuracy: 0.1)
        XCTAssertEqual(film.moves, [])
    }

    func testSpeakersOverTheAirNeverHearAnotherSpeedNorAJumpAfterEachStart() async {
        (film.isOverTheAir, film.place, film.startLag) = (true, 100, 2)
        await go(.playing)
        await pass(70)
        XCTAssertEqual(film.speeds, [])
        XCTAssertEqual(film.moves, [])
        XCTAssertEqual(ahead, -2, accuracy: 0.1)
        film.place -= 4
        await pass(2)
        XCTAssertEqual(film.moves.count, 1, "too far behind, it moves")
        await pass(70)
        XCTAssertEqual(film.moves.count, 1)
        XCTAssertEqual(film.speeds, [])
        XCTAssertTrue(film.plays)
        XCTAssertLessThan(abs(ahead), 3)
    }

    func testAMemberWhoseVersionIsOverDoesNotHoldTheOthersUp() async {
        film.place = 100
        await go(.playing)
        await pass(3)
        (film.isOver, film.plays) = (true, false)
        await pass(4)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(reports.last, .ready)
    }
}

private func reply(_ body: JSON, _ status: Int = 200) -> Reply { Reply(status: status, body: body.data) }

/// A party as the server tells it.
struct FakeParty {
    var id = "p1", title: JSON = ["kind": "title", "type": "series", "id": "tt1", "season": 1, "episode": 1], state = "playing", position = 100.0, revision = 1, at = 0.0
    var host = true, control = true, next: String?, duration: Double?, waiting: [String] = [], last: (Int, String, String)?, status = "loading"
    func said(_ now: Double) -> JSON {
        ["id": .string(id), "host": .bool(host), "canControl": .bool(control), "canInvite": .bool(host), "control": control || host ? "all" : "host", "own": ["title": title, "name": "Heat"], "source": "key",
         "next": next.map { .string($0) } ?? .null, "timeline": ["revision": .number(Double(revision)), "state": .string(state), "position": .number(position), "at": .number(at * 1000)],
         "duration": duration.map { .number($0) } ?? .null, "waitingFor": .array(waiting.map { .string($0) }), "last": last.map { ["seq": .number(Double($0.0)), "by": .string($0.1), "deed": .string($0.2)] } ?? .null,
         "members": [["id": "m1", "name": "Me", "you": true, "host": .bool(host), "status": .string(status)], ["id": "m2", "name": "Ann", "status": "ready"]], "now": .number(now * 1000)]
    }
}

@MainActor class PartyCase: XCTestCase {
    static let ahead = 7.0, channel = "GET /api/live?party=p1"
    let server = FakeServer(), time = ManualTime()
    var room: PartyRoom!, party = FakeParty()
    private var running: Task<Void, Never>?
    var here: Client!

    func connect(mayStart: Bool = true) async {
        let time = time
        server.on("GET /api/live/clock") { _ in reply(["now": .number((time.now + Self.ahead) * 1000)]) }
        server.on("GET /api/parties", [:])
        server.on("POST /api/parties", ["id": "p1", "code": "ABCD2345", "expiresIn": 600])
        server.on("POST /api/parties/join", ["id": "p1"])
        for line in ["POST /api/parties/p1/command", "PATCH /api/parties/p1", "PUT /api/parties/p1/member", "DELETE /api/parties/p1/member"] { server.on(line, .null, status: 204) }
        nonisolated(unsafe) var kept: [String: String] = [:]
        here = client(server, device: DeviceChoices(read: { kept[$0] }, write: { kept[$0] = $1 }))
        room = PartyRoom(here, mayStart: mayStart, pace: time.pace)
        running = Task { [room] in await room!.run() }
        await until("known") { self.server.lines.contains("GET /api/parties") || !mayStart }
        await time.settle()
    }
    override func tearDown() async throws { running?.cancel() }

    /// The server's clock.
    var now: Double { time.now + Self.ahead }
    func view(_ edit: (inout FakeParty) -> Void = { _ in }) async {
        party.at = now
        edit(&party)
        server.say("party", party.said(now), on: Self.channel)
        await time.settle()
        await time.settle()
    }
    func after(_ seconds: Double) async { await time.pass(seconds) }
    var commands: [JSON] { server.bodies("POST /api/parties/p1/command") }
    var left: Int { server.lines.filter { $0 == "DELETE /api/parties/p1/member" }.count }
    var connections: Int { server.lines.filter { $0 == Self.channel }.count }
    func join() async {
        room.join("nonce")
        await until("connected") { self.connections > 0 }
        await time.settle()
        await view()
    }
    func episode(_ season: Int, _ number: Int, _ id: String = "tt1") -> LiveTitle { .title(TitleRef("series", id), Episode(season, number)) }
    func json(_ season: Int, _ number: Int) -> JSON { episode(season, number).json }
}

@MainActor final class PartyRoomTests: PartyCase {
    private final class Follower: PartyFollower {
        var goes = false, asked: [LiveTitle] = []
        func advance(to title: LiveTitle) -> Bool { asked.append(title); return goes }
        func followed() {}
    }
    private struct Opened { let title: LiveTitle, source: String?, at: () -> Double, outcome: (Bool) -> Void }
    private var opened: [Opened] = []
    private let follower = Follower()

    override func connect(mayStart: Bool = true) async {
        await super.connect(mayStart: mayStart)
        room.open = { [unowned self] in opened.append(Opened(title: $0, source: $1, at: $2, outcome: $3)) }
    }
    private func play(goes: Bool = false) {
        follower.goes = goes
        room.attach(follower)
        opened.last?.outcome(true)
    }

    func testJoiningOpensTheTitleWhereTheOthersWillBeInAMoment() async {
        await connect()
        await join()
        XCTAssertEqual(opened.map(\.title), [episode(1, 1)])
        XCTAssertEqual(opened.first?.source, "key")
        await after(3)
        XCTAssertEqual(opened[0].at(), 107, accuracy: 0.01)
        XCTAssertFalse(room.seated)
        play()
        XCTAssertTrue(room.seated)
    }

    func testAPlaceThatIsGoneIsSaidAndNothingOpens() async {
        await connect()
        server.on("POST /api/parties/join", ["messageKey": "err.partyCode"], status: 404)
        room.join("stale")
        await until("said") { self.room.notice != nil }
        XCTAssertEqual(room.notice?.text(english), english("err_party_code"))
        XCTAssertEqual(connections, 0)
        await after(5)
        XCTAssertNil(room.notice)
    }

    func testATitleThatDidNotStartHereLeavesTheParty() async {
        await connect()
        await join()
        opened[0].outcome(false)
        await until("left") { self.left == 1 }
        XCTAssertNil(room.view)
    }

    func testClosingThePlayerLeavesAfterItsLastReportHasArrived() async {
        await connect()
        server.on("POST /api/progress", ["ok": true])
        await join()
        play()
        var stored = false
        room.stored = { [here] in try? await here!.savePosition(["key": "k", "position": 5]); stored = true }
        server.hold("POST /api/progress")
        room.detach(follower)
        XCTAssertNil(room.view)
        await until("asked") { self.server.lines.contains("POST /api/progress") }
        XCTAssertEqual(server.header("X-Party", of: "POST /api/progress"), "p1")
        XCTAssertEqual(left, 0)
        server.release("POST /api/progress")
        await until("left") { self.left == 1 }
        XCTAssertTrue(stored)
        room.stored = {}
        try? await here.savePosition(["key": "k", "position": 6])
        XCTAssertNil(server.header("X-Party", of: "POST /api/progress"))
    }

    func testAPlaceTakenBackWhileTheLastReportIsOnItsWayIsKept() async {
        await connect()
        await join()
        play()
        var wait: CheckedContinuation<Void, Never>?
        room.stored = { await withCheckedContinuation { wait = $0 } }
        room.leave()
        await time.settle()
        server.forgetLog()
        await join()
        wait?.resume()
        await time.settle()
        XCTAssertEqual(left, 0)
        XCTAssertEqual(room.view?.id, "p1")
    }

    func testTheNextEpisodeIsGoneOnToByThePlayerItself() async {
        await connect()
        await join()
        play(goes: true)
        await view { $0.title = self.json(1, 2) }
        XCTAssertEqual(follower.asked, [episode(1, 2)])
        XCTAssertTrue(room.advancing)
        // It opened something else.
        room.turned { $0 == self.episode(1, 1) }
        XCTAssertEqual(opened.count, 2)
    }

    func testAPlayerThatReachedTheNextTitleStaysAndOneThatNeverDoesIsOpenedAgain() async {
        await connect()
        await join()
        play(goes: true)
        await view { $0.title = self.json(1, 2) }
        room.turned { $0 == self.episode(1, 2) }
        XCTAssertFalse(room.advancing)
        await after(30)
        XCTAssertEqual(opened.count, 1)
        await view { $0.title = self.json(1, 1) }
        XCTAssertTrue(room.advancing)
        await after(20)
        XCTAssertEqual(opened.map(\.title), [episode(1, 1), episode(1, 1)])
        // The old player goes away to make room for it, which is no leaving.
        room.detach(follower)
        await time.settle()
        XCTAssertEqual(left, 0)
    }

    func testAnOpeningCutShortByLeavingTheAppBeginsAgain() async {
        await connect()
        await join()
        room.interrupted()
        opened[0].outcome(false)
        await time.settle()
        XCTAssertEqual(left, 0)
        await view()
        XCTAssertEqual(opened.count, 2)
        play()
        XCTAssertTrue(room.seated)
    }

    func testAnotherTitleIsOpenedWhenThePlayerCannotGoOnToIt() async {
        await connect()
        await join()
        play()
        await view { $0.title = ["kind": "file", "path": "a.mkv"] }
        XCTAssertEqual(opened.last?.title, .file("a.mkv"))
        // What the first one says now is no longer news.
        opened[0].outcome(false)
        await time.settle()
        XCTAssertEqual(left, 0)
    }

    func testStartingTakesTheFirstTitleTheServerCanName() async {
        await connect()
        server.on("POST /api/parties") { asked in
            (try JSON(data: asked.httpBody!))["title"]["kind"].string == "file" ? reply(["messageKey": "err.partyTitle"], 422) : reply(["id": "p1", "code": "ABCD2345", "expiresIn": 600])
        }
        let starting = Task { await room.start([.file("a.mkv"), episode(1, 1)], source: "key", at: 12) }
        await until("connected") { self.connections == 1 }
        await time.settle()
        await view()
        let started = await starting.value
        XCTAssertTrue(started)
        XCTAssertTrue(room.seated)
        XCTAssertEqual([room.code, String(Int(room.codeLeft))], ["ABCD2345", "600"])
        XCTAssertEqual(server.bodies("POST /api/parties").map { $0["title"]["kind"] }, ["file", "title"])
        XCTAssertEqual(server.bodies("POST /api/parties").last?["position"], 12)
        XCTAssertTrue(opened.isEmpty)
    }

    func testWhatTheOthersDoIsSaidAndWhatThisTelevisionDidIsNot() async {
        await connect()
        await join()
        await view { $0.last = (2, "Ann", "pause") }
        XCTAssertEqual(room.notice?.text(english), "Ann: paused")
        await after(5)
        _ = await room.send(.resume)
        await view { $0.last = (3, "Me", "resume") }
        XCTAssertNil(room.notice)
        // Somebody else, a moment later.
        await view { $0.last = (4, "Ann", "seek") }
        XCTAssertEqual(room.notice?.text(english), "Ann: moved to 01:40")
    }

    func testACommandSomebodyWasFasterThanIsNoFailure() async {
        await connect()
        await join()
        server.on("POST /api/parties/p1/command", [:], status: 409)
        var taken = await room.send(.seek(revision: 1, 5))
        XCTAssertFalse(taken)
        XCTAssertNil(room.notice)
        server.on("POST /api/parties/p1/command") { _ in throw URLError(.timedOut) }
        taken = await room.send(.pause)
        XCTAssertEqual(room.notice?.text(english), english("tv_err_unreachable"))
    }

    func testALostConnectionIsMadeAgainAndAPartyThatIsGoneEnds() async {
        await connect()
        await join()
        play()
        server.hangUp(Self.channel)
        await time.settle()
        XCTAssertFalse(room.connected)
        await after(1.3)
        XCTAssertEqual(connections, 2)
        await view()
        XCTAssertTrue(room.connected)
        server.on(Self.channel, [:], status: 404)
        server.hangUp(Self.channel)
        await after(3)
        XCTAssertNil(room.view)
        XCTAssertEqual(room.notice, .ended)
    }

    func testLeavingOnAnotherDeviceIsQuietAndLosingAccessIsNot() async {
        await connect()
        await join()
        server.say("party-end", ["reason": "left"], on: Self.channel)
        await time.settle()
        XCTAssertNil(room.notice)
        XCTAssertNil(room.view)
        server.forgetLog()
        await join()
        server.say("party-end", ["reason": "access"], on: Self.channel)
        await time.settle()
        XCTAssertEqual(room.notice, .noAccess)
    }

    func testNothingIsOfferedWithoutPartiesOrToAChild() async {
        await connect()
        XCTAssertTrue(room.available)
        await connect(mayStart: false)
        XCTAssertFalse(room.available)
        server.on("GET /api/parties", [:], status: 404)
        let old = PartyRoom(here, mayStart: true, pace: time.pace), run = Task { await old.run() }
        await time.settle()
        XCTAssertFalse(old.available)
        run.cancel()
    }

    func testOnlyAnEpisodeRightAfterTheOneThatPlaysIsGoneOnTo() {
        XCTAssertTrue(followsOn(episode(1, 1), episode(1, 2)))
        XCTAssertTrue(followsOn(episode(1, 9), episode(2, 1)))
        XCTAssertFalse(followsOn(episode(1, 1), episode(1, 3)))
        XCTAssertFalse(followsOn(episode(1, 1), episode(1, 2, "tt2")))
        XCTAssertFalse(followsOn(.title(TitleRef("movie", "tt1"), nil), .title(TitleRef("movie", "tt1"), nil)))
    }
}
