import Foundation

/// Watching one title together with others. The server keeps the time line and every device follows it.
public enum PartyStatus: String, Sendable { case loading, ready, stalled, apart, lost }

public enum PartyCommand: Equatable, Sendable {
    case pause, resume
    /// `revision` is the place the command was made against; an older one is refused.
    case seek(revision: Int, Double), next(revision: Int)

    var json: JSON {
        switch self {
        case .pause: ["action": "pause"]
        case .resume: ["action": "resume"]
        case .seek(let revision, let place): ["action": "seek", "revision": .number(Double(revision)), "position": .number(place)]
        case .next(let revision): ["action": "next", "revision": .number(Double(revision))]
        }
    }
}

public struct PartyLine: Equatable, Sendable {
    public enum State: String, Sendable { case playing, waiting, paused }
    public let revision: Int
    public let state: State
    let position: Double
    /// When it stood at `position`, by the server's clock in seconds.
    let at: Double

    init(_ revision: Int, _ state: State, _ position: Double, at: Double) { (self.revision, self.state, self.position, self.at) = (revision, state, position, at) }
    init(_ said: JSON) { self.init(said["revision"].int ?? 0, State(rawValue: said["state"].words) ?? .paused, said["position"].double ?? 0, at: (said["at"].double ?? 0) / 1000) }

    /// Where it stands at a moment of the server's clock.
    func place(at now: Double) -> Double { position + (state == .playing ? max(0, now - at) : 0) }
}

public struct PartyMember: Identifiable, Equatable, Sendable {
    public let id: String
    public let name: String
    /// Told only to its own account, when that one is here on more than one.
    public let device: String?
    public let isMe: Bool
    public let isHost: Bool
    public let status: PartyStatus

    init(_ said: JSON) {
        (id, name, device) = (said["id"].words, said["name"].words, said["device"].text)
        (isMe, isHost, status) = (said["you"].isTrue, said["host"].isTrue, PartyStatus(rawValue: said["status"].words) ?? .loading)
    }
}

/// What the server tells one member about its party.
public struct PartyView: Equatable, Sendable {
    public struct Deed: Equatable, Sendable { let number: Int, by: String, what: String }
    let id: String
    public let isHost: Bool
    public let canControl: Bool
    public let canInvite: Bool
    public let hostOnly: Bool
    /// The title the way this account opens it.
    let title: LiveTitle?
    let label: String
    let source: String?
    let next: String?
    public let line: PartyLine
    /// The length of the host's version, to tell a different cut.
    let duration: Double?
    let waitingFor: [String]
    public let members: [PartyMember]
    let last: Deed?
    let now: Double
    /// Somebody who only lost the connection is nobody to be in step with.
    var isAlone: Bool { members.allSatisfy { $0.isMe || $0.status == .lost } }

    init(_ said: JSON) {
        let own = said["own"]
        (id, isHost, canControl, canInvite, hostOnly) = (said["id"].words, said["host"].isTrue, said["canControl"].isTrue, said["canInvite"].isTrue, said["control"].string == "host")
        (title, label) = (LiveTitle(own["title"]), [own["name"].text ?? "", own["episode"].text ?? ""].joinedBy(" · "))
        (source, next, line, duration) = (said["source"].text, said["next"].text, PartyLine(said["timeline"]), said["duration"].double)
        (waitingFor, members) = (said["waitingFor"].items.compactMap(\.text), said["members"].items.map(PartyMember.init))
        last = said["last"].isObject ? Deed(number: said["last"]["seq"].int ?? 0, by: said["last"]["by"].words, what: said["last"]["deed"].words) : nil
        now = (said["now"].double ?? 0) / 1000
    }

    var me: PartyMember? { members.first(where: \.isMe) }
}

struct PartyCode { let id: String, code: String, seconds: Double
    init(_ said: JSON) throws {
        guard let code = said["code"].text else { throw ApiError.notTheApp }
        (id, self.code, seconds) = (said["id"].words, code, said["expiresIn"].double ?? 0)
    }
}

extension Client {
    private func party(_ id: String, _ rest: String = "") -> String { "/api/parties" + at(id) + rest }

    /// The server's clock in seconds.
    func liveClock() async throws -> Double {
        guard let now = try await json("/api/live/clock", timeout: 5)["now"].double else { throw ApiError.notTheApp }
        return now / 1000
    }
    /// Fails on a server that does not know parties.
    func partiesKnown() async throws { _ = try await json("/api/parties") }
    func startParty(_ title: LiveTitle, source: String?, at place: Double) async throws -> PartyCode {
        try PartyCode(await json("/api/parties", .object(["title": title.json, "position": .number(place)].merging(source.map { ["source": .string($0)] } ?? [:]) { $1 })))
    }
    func joinParty(_ nonce: String) async throws -> String {
        guard let id = try await json("/api/parties/join", ["nonce": .string(nonce)])["id"].text else { throw ApiError.notTheApp }
        return id
    }
    func partyCode(_ id: String) async throws -> PartyCode { try PartyCode(await json(party(id, "/code"), [:])) }
    func commandParty(_ id: String, _ command: PartyCommand) async throws { _ = try await json(party(id, "/command"), command.json) }
    func controlParty(_ id: String, hostOnly: Bool) async throws { _ = try await json(party(id), ["control": .string(hostOnly ? "host" : "all")], method: "PATCH") }
    func reportToParty(_ id: String, _ revision: Int, _ status: PartyStatus, duration: Double?, position: Double? = nil) async throws {
        var body: [String: JSON] = ["revision": .number(Double(revision)), "status": .string(status.rawValue)]
        body["duration"] = duration.map { .number($0) }
        body["position"] = position.map { .number($0) }
        _ = try await json(party(id, "/member"), .object(body), method: "PUT")
    }
    func leaveParty(_ id: String) async throws { _ = try await json(party(id, "/member"), method: "DELETE") }
}

enum Correction: Equatable {
    case rate(Double), seek
    /// Stand still until the others come.
    case wait
}

/// What brings the picture back in step; the web player answers the same table of cases (`web/src/party-drift-cases.json`).
/// `ahead` is negative when the picture is behind; `fixed` is a sound that cannot change its speed, `air` one that must not
/// and starts late each time, so a jump would only bring the same delay again.
func correctDrift(_ ahead: Double, direct: Bool, sinceMove: Double, sinceSeek: Double, rate: Double, fixed: Bool = false, air: Bool = false) -> Correction {
    if sinceMove < 5 { return .rate(1) }
    let fixed = fixed || air
    let off = abs(ahead), far = fixed ? (ahead > 0 ? 10 : !direct ? 5 : air ? 3 : 1.5) : direct ? 3.0 : 10
    if off > far, sinceSeek >= 30 { return .seek }
    if fixed { return ahead > 0.3 ? .wait : .rate(1) }
    let wanted = ahead > 0 ? 0.95 : 1.05
    // Once correcting, it goes on until really in step, or the speed would keep switching.
    return .rate(off < (rate == wanted ? 0.1 : 0.3) ? 1 : wanted)
}

/// The server's clock. The answer with the shortest round trip is the most exact one.
@MainActor final class ServerClock {
    private let ask: () async throws -> Double
    private let local: () -> Double
    private var offset = 0.0

    init(local: @escaping () -> Double, ask: @escaping () async throws -> Double) { (self.ask, self.local) = (ask, local) }

    var now: Double { local() + offset }
    /// A first estimate from a message whose delay is not known.
    func assume(_ now: Double) { offset = now - local() }

    func measure(_ times: Int) async {
        var best = Double.infinity
        for _ in 0..<times where !Task.isCancelled {
            let asked = local()
            guard let answer = try? await ask() else { continue }
            let trip = local() - asked
            if trip >= best { continue }
            (best, offset) = (trip, answer + trip / 2 - local())
        }
    }
}

/// What the time line needs to know about the player and ask of it.
@MainActor protocol PartyPlayer: AnyObject {
    /// Seconds of the film on screen.
    var place: Double { get }
    /// The stream is being opened, or restarted elsewhere.
    var isBusy: Bool { get }
    /// Nothing plays until the viewer tries again or picks another source.
    var hasFailed: Bool { get }
    /// The picture at the place is there to be played.
    var isReady: Bool { get }
    var isPaused: Bool { get }
    var isOver: Bool { get }
    /// The original file, where a move costs nothing.
    var isDirect: Bool { get }
    var hasFixedRate: Bool { get }
    /// The sound goes to speakers over the air. They take a while to start, and a changed speed is heard as a fault.
    var isOverTheAir: Bool { get }
    func run()
    func stand()
    func move(to place: Double)
    func set(rate: Double)
}

/// Keeps the player on the party's time line. It is given the time line and `tick` four times a second, and decides nothing for the others.
@MainActor final class PartyDriver {
    private weak var player: (any PartyPlayer)?
    private let now: () -> Double
    private let pace: Pace
    private let report: (PartyStatus) -> Void
    /// Tells the server where the picture of somebody watching alone really is.
    private let anchor: (PartyStatus, Double) -> Void
    /// Nobody else is there to be in step with, so neither the speed nor the place is corrected.
    var alone = false
    private var anchoredAt = -Double.infinity
    /// The move after which the picture has played alone or behind the others, and where it was last seen alone.
    /// A pause leaves it where it stands.
    private var own: (revision: Int, place: Double?)?
    private var line: PartyLine?
    private var apart = false
    private var played = false
    /// Just opened or moved: a picture that came too early waits for the others instead of slowing down.
    private var aligning = true
    /// Moves made while aligning. A quick one is worth repeating once its delay is known.
    private var attempts = 0
    private var rate = 1.0
    private var placedFor: (revision: Int, place: Double)?
    private var movedAt = 0.0, soughtAt = 0.0
    private var starvedSince: Double?
    /// How far ahead a move of a playing film has to aim, learned from the last one.
    private var lead = 0.5
    private var seekingSince: Double?
    private var start: Task<Void, Never>?

    init(_ player: any PartyPlayer, now: @escaping () -> Double, pace: Pace, report: @escaping (PartyStatus) -> Void, anchor: @escaping (PartyStatus, Double) -> Void = { _, _ in }) {
        (self.player, self.now, self.pace, self.report, self.anchor) = (player, now, pace, report, anchor)
    }

    func follow(_ line: PartyLine) {
        self.line = line
        stopTimer()
        tick()
    }

    /// On its own the player does what its viewer says; coming back it returns to the time line.
    func apart(_ on: Bool) {
        guard apart != on else { return }
        apart = on
        set(rate: 1)
        stopTimer()
        if on { return report(.apart) }
        placedFor = nil
        tick()
    }

    /// A new stream: whatever was known about the last one is not true of this one.
    func opened() {
        (played, placedFor, starvedSince, seekingSince) = (false, nil, nil, nil)
        (rate, aligning, attempts, movedAt) = (1, true, 0, now())
    }

    func stop() {
        stopTimer()
        set(rate: 1)
        line = nil
    }

    func tick() {
        guard let line, let player else { return }
        if apart { return report(.apart) }
        let now = now()
        if player.isOver, line.place(at: now) > player.place - 2 { return report(.ready) }
        // The others would wait in vain at every start and move.
        if player.hasFailed || player.isBusy {
            let status = player.hasFailed ? PartyStatus.apart : .loading
            starvedSince = nil
            report(status)
            return keep(status, line, now)
        }
        if let since = seekingSince, player.isReady { (lead, seekingSince, movedAt) = (min(8, max(0.2, now - since)), nil, now) }
        line.state != .playing || now < line.at ? hold(player, line, now) : run(player, line, now)
    }

    private func hold(_ player: any PartyPlayer, _ line: PartyLine, _ now: Double) {
        (starvedSince, attempts) = (nil, 0)
        set(rate: 1)
        if !player.isPaused { player.stand() }
        // A paused picture is set exactly; one that only waits for somebody is not moved for a trifle.
        let late = line.position - player.place, played = own?.revision == line.revision
        let stays = played && (alone || player.isOverTheAir && late > 0 && late < (player.isDirect ? 3 : 5))
        if stays, alone, line.state == .paused, player.isReady, abs(late) > 0.2, placedFor.map({ $0 != (line.revision, line.position) }) ?? true {
            placedFor = (line.revision, line.position)
            anchor(.ready, player.place)
        }
        if !stays, abs(player.place - line.position) > (line.state == .paused ? 0.2 : 0.5), placedFor.map({ $0 != (line.revision, line.position) }) ?? true {
            placedFor = (line.revision, line.position)
            player.move(to: line.position)
            return report(.loading)
        }
        report(player.isReady ? .ready : .loading)
        if line.state == .playing { start(in: line.at - now) }
    }

    private func run(_ player: any PartyPlayer, _ line: PartyLine, _ now: Double) {
        let ahead = player.place - line.place(at: now)
        if alone { return runAlone(player, line, now) }
        if player.isOverTheAir { own = (line.revision, nil) }
        guard player.isReady else {
            let since = starvedSince ?? now
            starvedSince = since
            if seekingSince != nil || !played { report(.loading) } else if now - since >= 1.5 { report(.stalled) }
            return
        }
        starvedSince = nil
        if player.isPaused {
            if ahead > 0.04, ahead < 60 {
                start(in: ahead)
                return report(.ready)
            }
            // A stream that never lands close enough plays from where it is, and the correction below takes over.
            if attempts < 3, ahead < (attempts < 2 && player.isDirect ? -0.4 : -1) || ahead >= 60 { return seekAhead(player, line, now) }
            (movedAt, played) = (now, true)
            player.run()
            return report(.ready)
        }
        report(.ready)
        if aligning, ahead > 0.15, ahead < 60 { return stand(player) }
        aligning = false
        if abs(ahead) < 1 { attempts = 0 }
        switch correctDrift(ahead, direct: player.isDirect, sinceMove: now - movedAt, sinceSeek: now - soughtAt, rate: rate, fixed: player.hasFixedRate, air: player.isOverTheAir) {
        case .rate(let rate): set(rate: rate)
        case .wait: stand(player)
        case .seek:
            soughtAt = now
            set(rate: 1)
            seekAhead(player, line, now)
        }
    }

    private func runAlone(_ player: any PartyPlayer, _ line: PartyLine, _ now: Double) {
        if own?.revision != line.revision { own = (line.revision, nil) }
        set(rate: 1)
        (starvedSince, aligning, attempts) = (nil, false, 0)
        if player.isPaused {
            movedAt = now
            player.run()
        }
        if player.isReady { (played, own) = (true, (line.revision, player.place)) }
        let status = player.isReady ? PartyStatus.ready : .loading
        report(status)
        keep(status, line, now)
    }

    /// The time line of somebody alone stays with the picture, also while that stands.
    private func keep(_ status: PartyStatus, _ line: PartyLine, _ now: Double) {
        guard alone, line.state == .playing, let own, own.revision == line.revision, let place = own.place else { return }
        // The same rest after a start as the correction takes.
        guard abs(place - line.place(at: now)) > 0.3, now - movedAt >= 5, now - anchoredAt >= 5 else { return }
        anchoredAt = now
        anchor(status, place)
    }

    private func stand(_ player: any PartyPlayer) {
        set(rate: 1)
        player.stand()
        tick()
    }

    private func seekAhead(_ player: any PartyPlayer, _ line: PartyLine, _ now: Double) {
        (seekingSince, movedAt, aligning) = (now, now, true)
        attempts += 1
        report(.loading)
        player.move(to: line.place(at: now) + lead)
    }

    private func start(in seconds: Double) {
        guard start == nil else { return }
        start = Task { [weak self, pace] in
            do { try await pace.wait(max(0, seconds)) } catch { return }
            guard let self, !Task.isCancelled else { return }
            start = nil
            tick()
        }
    }

    private func stopTimer() {
        start?.cancel()
        start = nil
    }

    private func set(rate: Double) {
        guard self.rate != rate else { return }
        self.rate = rate
        player?.set(rate: rate)
    }
}
