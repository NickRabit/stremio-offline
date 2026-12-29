import XCTest
@testable import OfflineCore

/// A film that really runs, on the test's own time.
@MainActor private final class Film: Engine {
    var happened: (EngineEvent) -> Void = { _ in }
    private let time: ManualTime
    private var base = 0.0, since = 0.0, over = false, file = 0
    private(set) var plays = false, realSpeed = 1.0, opened: [String] = [], isOpen = false
    init(_ time: ManualTime) { self.time = time }

    private var here: Double { base + (plays ? (time.now - since) * speed : 0) }
    private var speed = 1.0
    private func rest() { (base, since) = (here, time.now) }
    var place: Double? { isOpen ? here : nil }
    var isReady: Bool { isOpen }
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        (base, since, plays, over, isOpen) = (at, time.now, playing, false, false)
        file += 1
        let mine = file
        opened.append(url.path)
        Task { [pace = time.pace] in
            try? await pace.wait(0.4)
            guard mine == file else { return }
            (isOpen, since) = (true, time.now)
            happened(.time(here))
            happened(.playing(plays))
        }
    }
    func play() { rest(); plays = true; realSpeed = speed; happened(.playing(true)) }
    func pause() { rest(); plays = false; happened(.playing(false)) }
    func seek(_ at: Double, exact: Bool) { (base, since, over) = (at, time.now, false); happened(.time(at)) }
    func setSpeed(_ speed: Double) { rest(); (self.speed, realSpeed) = (speed, speed) }
    func takeSound(_ index: Int) -> Bool { true }
    func close() { file += 1; isOpen = false; plays = false }
    func tick(_ length: Double) {
        guard isOpen, plays, !over else { return }
        if here >= length { rest(); (base, over, plays) = (length, true, false); return happened(.ended) }
        happened(.time(here))
    }
}

@MainActor final class PartyPlayerTests: PartyCase {
    private var film: Film!, player: PlayerModel!, seat: PartySeat!, ticking: Task<Void, Never>?
    private var number = 1, wentOn = 0, isShown = true
    private nonisolated static let length = 3600.0
    private nonisolated static let made: JSON = ["id": "play", "mode": "direct", "url": "/api/media/1", "duration": 3600]
    private func order(_ number: Int, source: String = "s1", start: Double = 0) -> PlayOrder {
        PlayOrder(source: Source(stream(source))!, start: start, name: "Show", line: "", poster: nil, key: "series:tt1234567:1:\(number)", kind: "series", videoId: nil,
                  keeper: PlayKeeper(here, .title("series:tt1234567:1:\(number)", stableKey: "s", mediaSource: nil), server: nil), episode: Episode(1, number))
    }

    private func mount(_ preferences: JSON = [:], speed: String? = nil, start: Double = 500, segments: JSON = .null) async {
        await connect()
        for line in ["POST /api/progress", "POST /api/playback/play/ping", "DELETE /api/playback/play"] { server.on(line, ["ok": true]) }
        server.on("POST /api/playback", Self.made)
        server.on("GET /api/intro-segments", segments)
        if let speed { here.device[.playerSpeed] = speed }
        server.on("POST /api/parties/p1/command") { asked in
            let body = try JSON(data: asked.httpBody!)
            Task { @MainActor in await self.obey(body) }
            return Reply(status: 204)
        }
        film = Film(time)
        player = PlayerModel(here, film, order(1, start: start), preferences: Preferences(preferences), english, capabilities: [:], clock: { [time] in time.now })
        player.goOn = { [unowned self] in wentOn += 1; number += 1; Task { await player.take(order(number)); player.next = EpisodeInfo(["season": 1, "episode": .number(Double(number + 1)), "name": "More"]) } }
        player.leave = { [unowned self] in isShown = false; seat.closing(); Task { await player.close(); seat.detach() } }
        seat = PartySeat(room, player) { [unowned self] in [episode(1, player.order.episode?.number ?? 0)] }
        seat.attach()
        await player.start()
        ticking = Task { [time, film] in while (try? await time.pace.wait(0.25)) != nil, !Task.isCancelled { film!.tick(Self.length) } }
        await time.pass(1)
    }
    override func tearDown() async throws { ticking?.cancel(); try await super.tearDown() }

    /// What the server makes of a command.
    private func obey(_ body: JSON) async {
        switch body["action"].string {
        case "pause": await change("paused", at: place)
        case "resume": await change("playing", at: place)
        case "seek": await change(party.state, at: body["position"].double!)
        default: await change("playing", at: 0) { $0.title = self.json(1, self.number + 1); $0.next = "Show · E3" }
        }
    }
    /// Where the party is.
    private var place: Double { party.position + (party.state == "playing" ? max(0, now - party.at) : 0) }
    private func change(_ state: String, at position: Double, _ edit: (inout FakeParty) -> Void = { _ in }) async {
        (party.state, party.position, party.at) = (state, position, now + (state == "playing" ? 0.5 : 0))
        party.revision += 1
        edit(&party)
        await tell()
    }
    private func tell() async {
        server.say("party", party.said(now), on: Self.channel)
        await time.settle()
        await time.settle()
    }

    /// A party of what plays, paused where it stands.
    private func together(_ preferences: JSON = [:], speed: String? = nil, segments: JSON = .null, _ edit: @escaping (inout FakeParty) -> Void = { _ in }) async {
        await mount(preferences, speed: speed, segments: segments)
        party.state = "paused"
        let seat = seat!, starting = Task { await seat.start() }
        await until("asked") { self.connections == 1 }
        (party.position, party.at) = (server.bodies("POST /api/parties").first?["position"].double ?? 0, now)
        edit(&party)
        await time.settle()
        await tell()
        let started = await starting.value
        XCTAssertTrue(started)
        await after(1)
    }
    private var statuses: [String] { server.bodies("PUT /api/parties/p1/member").map { $0["status"].words } }
    private func deeds(_ what: String) -> Int { commands.filter { $0["action"].string == what }.count }
    private func inStep(_ slack: Double = 0.15, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertTrue(film.plays, file: file, line: line)
        XCTAssertEqual(film.place ?? -1, place, accuracy: slack, file: file, line: line)
    }

    func testStartingPausesTheFilmHereAndShowsTheInvitation() async {
        await together()
        XCTAssertFalse(film.plays)
        XCTAssertEqual(party.position, 500, accuracy: 3)
        XCTAssertEqual(room.code, "ABCD2345")
        XCTAssertEqual(statuses.last, "ready")
        XCTAssertEqual(player.live.phase, .paused)
    }

    func testTheRemoteMovesEverybodyAndThePictureFollows() async {
        await together()
        player.toggle()
        await after(2)
        XCTAssertEqual(commands, [["action": "resume"]])
        inStep()
        player.step(by: 30)
        player.step(by: 30)
        let aim = player.onScreen
        await after(3)
        XCTAssertEqual(deeds("seek"), 1, "one move for the quick steps")
        XCTAssertEqual(commands.last?["position"].double ?? 0, aim, accuracy: 0.01)
        inStep()
        player.pause()
        await after(1.5)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(film.place!, place, accuracy: 0.2)
    }

    func testTheOthersMoveThisTelevision() async {
        await together()
        await change("playing", at: 1200)
        await after(2)
        inStep()
        await change("waiting", at: place) { $0.waiting = ["Ann"] }
        await after(0.5)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(seat.says(english), "Waiting for Ann")
        XCTAssertTrue(player.isMeantToPlay, "the button still offers a pause")
    }

    func testASpeedTheViewerLikesIsBackAfterwards() async {
        await together(speed: "1.5")
        XCTAssertEqual(player.speed, 1)
        await change("playing", at: place)
        await after(8)
        inStep()
        XCTAssertEqual(film.realSpeed, 1)
        player.setSpeed(2)
        room.leave()
        await after(0.5)
        XCTAssertEqual(left, 1)
        XCTAssertTrue(film.plays)
        XCTAssertEqual([player.speed, film.realSpeed], [1.5, 1.5])
    }

    func testWhereOnlyTheHostControlsThePauseIsOnesOwn() async {
        await together { ($0.host, $0.control) = (false, false) }
        await change("playing", at: 700)
        await after(2)
        player.step(by: 30)
        await after(1)
        XCTAssertEqual(room.notice, .hostControls)
        inStep()
        player.toggle()
        await after(4)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(seat.says(english), english("party_alone"))
        XCTAssertEqual(statuses.last, "apart")
        player.toggle()
        await after(4)
        inStep()
        XCTAssertEqual(commands, [])
    }

    func testAnotherVersionGoesOnWithTheOthers() async {
        await together()
        await change("playing", at: 700)
        await after(2)
        server.on("POST /api/playback", Self.made.with("id", "two").with("url", "/api/media/2"))
        server.on("DELETE /api/playback/two", ["ok": true])
        let changed = await player.change(to: order(1, source: "s2", start: player.position))
        XCTAssertTrue(changed)
        await after(4)
        XCTAssertEqual(film.opened.last, "/api/media/2")
        inStep()
        XCTAssertEqual(commands, [])
    }

    func testAnotherVersionStaysPausedWhereTheViewerPausedAlone() async {
        await together { ($0.host, $0.control) = (false, false) }
        await change("playing", at: 700)
        await after(2)
        player.toggle()
        await after(0.5)
        let at = film.place!
        server.on("POST /api/playback", Self.made.with("url", "/api/media/2"))
        _ = await player.change(to: order(1, source: "s2", start: player.position))
        await after(4)
        XCTAssertFalse(film.plays)
        XCTAssertEqual(film.place!, at, accuracy: 0.5)
        player.toggle()
        await after(4)
        inStep()
    }

    func testAVersionOfAnotherLengthIsSaidOnce() async {
        await together { ($0.host, $0.duration) = (false, 3560) }
        XCTAssertEqual(seat.cut, .init(theirs: 3560, own: 3600))
        let saying = Task { await seat.offerCut(seat.cut, free: true) }
        await after(2)
        XCTAssertTrue(seat.offersCut)
        await after(12)
        await saying.value
        XCTAssertFalse(seat.offersCut)
        let again = Task { await seat.offerCut(seat.cut, free: true) }
        await after(3)
        XCTAssertFalse(seat.offersCut)
        await again.value
    }

    func testAFewSecondsAndTheHostsOwnVersionAreNotWorthAWord() async {
        await together { ($0.host, $0.duration) = (false, 3597) }
        XCTAssertNil(seat.cut)
        (party.host, party.duration) = (true, 3000)
        await tell()
        XCTAssertNil(seat.cut)
    }

    func testTheNextEpisodeStartsForEverybody() async {
        await together { $0.next = "Show · E2" }
        player.next = EpisodeInfo(["season": 1, "episode": 2, "name": "Two"])
        await change("playing", at: 700)
        await after(2)
        player.takeNext()
        await after(4)
        XCTAssertEqual(deeds("next"), 1)
        XCTAssertEqual(wentOn, 1)
        XCTAssertFalse(room.advancing)
        XCTAssertEqual(server.bodies("POST /api/playback").last?["time"], 0)
        inStep()
        XCTAssertEqual(left, 0)
    }

    func testANewerMoveOfSomebodyElseIsNotUndoneByAStepMadeJustBefore() async {
        await together()
        player.step(by: 30)
        await change(party.state, at: 1500) { $0.last = (9, "Ann", "seek") }
        await after(1.5)
        XCTAssertEqual(commands, [])
        XCTAssertEqual(film.place!, 1500, accuracy: 0.3)
        player.step(by: 30)
        await after(1.5)
        XCTAssertEqual(deeds("seek"), 1)
    }

    func testAReportThatWasOvertakenIsSentAgain() async {
        await together()
        await after(2.5)
        let before = statuses.count
        party.status = "loading"
        await tell()
        await after(1)
        XCTAssertGreaterThan(statuses.count, before)
        XCTAssertEqual(statuses.last, "ready")
    }

    func testLeavingWhileThePictureOnlyWaitsPlaysOn() async {
        await together()
        await change("waiting", at: place)
        await after(0.5)
        XCTAssertFalse(film.plays)
        room.leave()
        await after(0.5)
        XCTAssertTrue(film.plays)
    }

    func testLeavingAPausedPartyLeavesThePicturePaused() async {
        await together()
        room.leave()
        await after(2)
        XCTAssertFalse(film.plays)
        player.toggle()
        await after(1)
        XCTAssertTrue(film.plays, "the remote is one's own again")
        XCTAssertEqual(commands, [])
    }

    func testAMoveFromThePhoneAnswersStillWatchingForEverybody() async {
        await together(["stillWatching": "2"]) { $0.next = "Show · E2" }
        player.next = EpisodeInfo(["season": 1, "episode": 2, "name": "Two"])
        await change("playing", at: 3598)
        await after(4)
        XCTAssertTrue(player.offersNext)
        player.takeNext(itself: true)
        await after(4)
        await change("playing", at: 3598)
        await after(4)
        XCTAssertTrue(player.asksStillWatching)
        XCTAssertEqual(party.state, "paused", "paused for all")
        XCTAssertTrue(player.run(live: .seek(1000)))
        await after(1)
        XCTAssertEqual(party.position, 1000, accuracy: 0.1)
        XCTAssertTrue(player.run(live: .resume))
        await after(3)
        XCTAssertFalse(player.asksStillWatching)
        inStep()
    }

    func testAnOfferTheHostTakesAwayIsGone() async {
        await together { ($0.host, $0.next) = (false, "Show · E2") }
        player.next = EpisodeInfo(["season": 1, "episode": 2, "name": "Two"])
        await change("playing", at: 3598)
        await after(4)
        XCTAssertTrue(player.offersNext)
        XCTAssertFalse(seat.countsDown)
        await change("paused", at: 3000) { $0.control = false }
        await after(1)
        XCTAssertFalse(player.offersNext)
        XCTAssertTrue(isShown)
    }

    func testAMemberThatMayNotControlWaitsAtTheEnd() async {
        await together { ($0.host, $0.control, $0.next) = (false, false, "Show · E2") }
        await change("playing", at: 3598)
        await after(6)
        XCTAssertTrue(isShown)
        XCTAssertFalse(player.offersNext)
        party.next = nil
        await tell()
        await after(1)
        XCTAssertFalse(isShown, "the last one is over for everybody")
        XCTAssertEqual(left, 1)
    }

    func testLeavingThePlayerLeavesThePartyAlsoWhileTheNextOneIsOnItsWay() async {
        await together { $0.next = "Show · E2" }
        player.next = EpisodeInfo(["season": 1, "episode": 2, "name": "Two"])
        player.goOn = {}
        await change("playing", at: 0) { $0.title = self.json(1, 2) }
        XCTAssertTrue(room.advancing)
        player.leave()
        await after(1)
        XCTAssertEqual(left, 1)
        XCTAssertNil(room.view)
    }

    func testAnIntroIsNotSkippedByItselfAndSkippingTakesEverybodyAlong() async {
        await together(["skipSegmentsAuto": true], segments: ["intro": ["start": 600, "end": 660]])
        await change("playing", at: 598)
        await after(6)
        XCTAssertEqual(commands, [])
        XCTAssertNotNil(player.skip)
        player.takeSkip()
        await after(1)
        XCTAssertEqual(commands.last?["position"], 660)
        XCTAssertEqual(deeds("seek"), 1)
    }

    func testASleepTimerHasNoSayInAParty() async {
        await mount()
        player.step(sleep: 1)
        XCTAssertNotEqual(player.sleep, .off)
        party.state = "paused"
        let starting = Task { await seat.start() }
        await until("asked") { self.connections == 1 }
        await tell()
        _ = await starting.value
        XCTAssertEqual(player.sleep, .off)
    }
}
