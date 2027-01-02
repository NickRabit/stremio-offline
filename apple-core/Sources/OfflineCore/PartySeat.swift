import Foundation
import Observation

/// The place of one player in a party: the time line drives the player, and its viewer drives the time line.
/// Without a party every question is answered with "do it yourself".
@MainActor @Observable public final class PartySeat: PartyPlayer, PartyFollower {
    public let room: PartyRoom
    /// Paused here on purpose, while the others go on.
    public private(set) var isApart = false
    public private(set) var starting = false
    /// Another source is being offered because this one has another length.
    public private(set) var offersCut = false
    /// The television stays awake through a pause of the others, but not the whole night.
    public private(set) var keepsAwake = false
    /// Where the viewer is moving to; the server has not said so yet.
    private var moving: Double?

    /// Set by the app, which alone knows where the sound goes.
    @ObservationIgnored public var soundIsOverTheAir: () -> Bool = { false }

    @ObservationIgnored private weak var player: PlayerModel?
    @ObservationIgnored private let titles: () -> [LiveTitle]
    @ObservationIgnored private lazy var driver = PartyDriver(self, now: { [room] in room.now }, pace: room.pace) { [weak self] in self?.report($0) } anchor: { [weak self] in self?.anchor($0, $1) }
    @ObservationIgnored private var driving: Task<Void, Never>?
    @ObservationIgnored private var steps: Task<Void, Never>?
    @ObservationIgnored private var dozing: Task<Void, Never>?
    @ObservationIgnored private var seen: PartyView?
    /// Whether the film was meant to run here, as long as the party was.
    @ObservationIgnored private var running = false
    @ObservationIgnored private var reported: Said?
    @ObservationIgnored private var reporting: Said?
    @ObservationIgnored private var reportedAt = 0.0
    @ObservationIgnored private var asked = (rate: 1.0, at: 0.0)
    @ObservationIgnored private var refusesRate = false
    @ObservationIgnored private var saidCut: Cut?

    private struct Said: Equatable { let revision: Int, status: PartyStatus, duration: Int }
    public struct Cut: Equatable, Sendable, CustomStringConvertible { let theirs: Int, own: Int; public var description: String { "\(theirs) \(own)" } }

    /// `titles` are what the server can be asked to name for the others, the best one first.
    public init(_ room: PartyRoom, _ player: PlayerModel, titles: @escaping () -> [LiveTitle]) { (self.room, self.player, self.titles) = (room, player, titles) }

    /// Nothing when this player does not follow a party.
    public var party: PartyView? { room.seated && !room.advancing ? room.view : nil }
    public var isOffered: Bool { party != nil || room.available && room.view == nil && !titles().isEmpty }

    public func attach() {
        player?.seat = self
        room.attach(self)
        followed()
    }

    /// The player goes away.
    public func detach() {
        stop()
        room.detach(self)
    }
    /// The viewer closes the player. On the way to the next title it would look like making room.
    public func closing() { if room.advancing { room.leave() } }

    /// What the party says over the picture as long as it is so.
    public func says(_ texts: Texts) -> String? {
        guard let party else { return nil }
        if !room.connected { return texts("party_reconnecting") }
        if isApart { return texts("party_alone") }
        return party.line.state == .waiting && !party.waitingFor.isEmpty ? texts("party_waiting_for", party.waitingFor.joined(separator: ", ")) : nil
    }

    // Another cut

    /// The two lengths when this version is not as long as the host's, so the pictures cannot match.
    public var cut: Cut? {
        guard let party, !party.isHost, let theirs = party.duration, let own = player?.duration, theirs > 0, own > 0, abs(theirs - own) > 5 else { return nil }
        return Cut(theirs: Int(theirs), own: Int(own))
    }
    /// Says it once for each pair of lengths, when nothing else is being said. The lengths are compared once both have settled.
    public func offerCut(_ cut: Cut?, free: Bool) async {
        if cut == nil, player.map({ $0.duration > 0 }) == true { saidCut = nil }
        guard let cut, free, saidCut != cut, (try? await room.pace.wait(1.5)) != nil else { return }
        offersCut = true
        if (try? await room.pace.wait(12)) != nil { saidCut = cut }
        offersCut = false
    }

    // What the viewer does. False when there is no party, and the player does it by itself.

    func toggle() -> Bool {
        guard let party else { return false }
        if isApart { apart(false) } else if !party.canControl { apart(true) } else {
            Task { [room] in await room.send(party.line.state == .paused ? .resume : .pause) }
        }
        return true
    }
    func pause() -> Bool { party.map { isApart || $0.line.state == .paused ? true : toggle() } ?? false }
    func resume() -> Bool { party.map { isApart || $0.line.state == .paused ? toggle() : true } ?? false }

    /// Quick steps are one move for the others.
    func seek(_ place: Double) -> Bool {
        guard let party else { return false }
        guard party.canControl else { room.say(.hostControls); return true }
        moving = place
        steps?.cancel()
        steps = Task { [weak self, room] in
            do { try await room.pace.wait(0.35) } catch { return }
            guard !Task.isCancelled, let self else { return }
            // After a while a move the server has taken shows up, or it never will.
            if let line = self.party?.line, await room.send(.seek(revision: line.revision, place)) { try? await room.pace.wait(1.5) }
            if !Task.isCancelled { moving = nil }
        }
        return true
    }

    func next() -> Bool {
        guard let party else { return false }
        if party.canControl, party.next != nil { Task { [room] in await room.send(.next(revision: party.line.revision)) } }
        return true
    }

    /// True when the invitation is there to be shown.
    public func start() async -> Bool {
        guard !starting, let player else { return false }
        starting = true
        defer { starting = false }
        return await room.start(titles(), source: player.order.source.stableKey, at: player.place)
    }

    private func apart(_ on: Bool) {
        isApart = on
        running = !on && party.map { $0.line.state != .paused } == true
        if on { stand() }
        driver.apart(on)
    }

    // What the player shows

    func shown(_ place: Double) -> Double { moving ?? place }
    func paused(_ own: Bool) -> Bool { isApart ? own : party.map { $0.line.state == .paused } ?? own }
    func next(_ own: EpisodeInfo?) -> EpisodeInfo? {
        guard let party else { return own }
        return party.canControl ? party.next.map { own ?? EpisodeInfo(name: $0) } : nil
    }
    /// Everybody plays on after a member who only waits for the one in control.
    var waitsForHost: Bool { party.map { $0.next != nil && !$0.canControl } ?? false }
    /// The next episode starts by itself for one of them, not for each at another moment.
    public var countsDown: Bool { party?.isHost != false }
    var isAdvancing: Bool { room.advancing }

    // What the party does

    func advance(to title: LiveTitle) -> Bool {
        guard let player, player.hasNext, let now = titles().first, followsOn(now, title) else { return false }
        // The room has to know first that what comes next is the party's.
        Task { [weak player] in player?.advance() }
        return true
    }

    /// The player has taken over another film.
    func turned() { room.turned { titles().contains($0) } }

    func followed() {
        guard let now = party else { return over() }
        let isNew = driving == nil
        if isNew { begin() }
        driver.alone = now.isAlone
        guard isNew || seen?.id != now.id || seen?.line != now.line else { player?.partyChanged(); return }
        if let seen, seen.id == now.id, moved(seen, now) { steps?.cancel() }
        // The line of somebody alone also moves by itself, which is no answer to a step made here.
        if seen?.id != now.id || seen?.title != now.title || seen?.line.revision != now.line.revision || seen?.line.state != now.line.state { moving = nil }
        seen = now
        running = now.line.state != .paused && !isApart
        doze(now.line.state == .paused)
        driver.follow(now.line)
        player?.partyChanged()
    }

    /// Somebody else moved the film.
    private func moved(_ before: PartyView, _ now: PartyView) -> Bool {
        if before.title != now.title { return true }
        guard let last = now.last, before.line.revision != now.line.revision, last.number != before.last?.number else { return false }
        return ["seek", "title"].contains(last.what) && last.by != now.me?.name
    }

    private func begin() {
        (reported, reporting, refusesRate) = (nil, nil, false)
        player?.partyBegan()
        driving = Task { [weak self, pace = room.pace] in
            while (try? await pace.wait(0.25)) != nil, !Task.isCancelled { self?.driver.tick() }
        }
    }

    private func over() {
        guard driving != nil else { return }
        let goesOn = running && room.view == nil && isPaused && !isOver && !hasFailed
        stop()
        player?.partyEnded()
        // It only waited to be in step.
        if goesOn { run() }
    }

    private func stop() {
        driver.stop()
        driver.apart(false)
        [driving, steps, dozing].forEach { $0?.cancel() }
        (driving, seen, moving, running, isApart, keepsAwake) = (nil, nil, nil, false, false, false)
    }

    private func doze(_ still: Bool) {
        dozing?.cancel()
        keepsAwake = true
        guard still else { return }
        dozing = Task { [weak self, pace = room.pace] in if (try? await pace.wait(20 * 60)) != nil, !Task.isCancelled { self?.keepsAwake = false } }
    }

    /// A new stream is on its way to the picture.
    func opened() {
        refusesRate = false
        driver.opened()
    }

    private func report(_ status: PartyStatus) {
        guard let party, let player else { return }
        let what = Said(revision: party.line.revision, status: status, duration: Int(player.duration)), now = room.pace.now(), isFresh = now - reportedAt < 2
        // Reports may overtake each other on the way, so what the server shows is what counts.
        if reported == what, party.me?.status == status || isFresh { return }
        // The same thing again only after a while, when the last attempt got lost.
        if reporting == what, isFresh { return }
        if reported != what { reported = nil }
        (reporting, reportedAt) = (what, now)
        let duration = player.duration > 0 ? player.duration : nil
        Task { if await room.report(status, what.revision, duration: duration), reporting == what { reported = what } }
    }

    private func anchor(_ status: PartyStatus, _ place: Double) {
        guard let party else { return }
        Task { [room] in _ = await room.report(status, party.line.revision, duration: nil, position: place) }
    }

    // What the time line asks of the player

    var place: Double { player?.place ?? 0 }
    var isBusy: Bool { player?.isBusy ?? true }
    var hasFailed: Bool { player?.trouble != nil }
    var isReady: Bool { player?.isReady ?? false }
    var isPaused: Bool { player.map { !$0.wants } ?? true }
    var isOver: Bool { player?.isOver ?? false }
    var isDirect: Bool { player?.isDirect ?? false }
    /// The player says within a second that it will not change its speed.
    var hasFixedRate: Bool {
        if asked.rate != 1, !refusesRate, room.pace.now() - asked.at > 1, player?.isReady == true { refusesRate = player?.playsAtOne ?? false }
        return refusesRate
    }
    var isOverTheAir: Bool { soundIsOverTheAir() }
    func run() { player?.drive(true) }
    func stand() { player?.drive(false) }
    func move(to place: Double) { player?.drive(to: place) }
    func set(rate: Double) {
        asked = (rate, room.pace.now())
        player?.drive(rate: rate)
    }
}
