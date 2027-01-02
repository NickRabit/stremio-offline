import Foundation
import Observation

/// Something worth a line on the screen for a few seconds.
public enum PartyNotice: Equatable, Sendable {
    /// Somebody did something that changed what everybody sees.
    case deed(by: String, String, position: Double, title: String)
    case failed(ApiError)
    case ended, noAccess
    /// Only the host may do what the viewer has just tried.
    case hostControls

    public func text(_ texts: Texts) -> String {
        switch self {
        case .ended: return texts("party_ended")
        case .noAccess: return texts("party_no_access")
        case .hostControls: return texts("party_host_controls")
        case .failed(let error):
            let known = ["err.partyTitle": "title", "err.partyGone": "gone", "err.partyCode": "code", "err.partyFull": "full", "err.partyBusy": "busy"][error.key]
            return known.map { texts("err_party_" + $0) } ?? texts.failed(error)
        case .deed(let by, let what, let place, let title):
            switch what {
            case "seek": return texts("party_did_seek", by, Labels.clock(place))
            case "title": return texts("party_did_title", by, title)
            case "pause", "resume", "joined", "left", "refused", "host", "control": return texts("party_did_" + what, by)
            default: return by
            }
        }
    }
}

/// The player that follows the party.
@MainActor protocol PartyFollower: AnyObject {
    /// Goes on to `title` by itself, as the next episode of what it plays. False when it cannot.
    func advance(to title: LiveTitle) -> Bool
    /// The party, or this device's place in it, has changed.
    func followed()
}

/// The television's place in a party: joining and starting one, the connection to it and the title it plays.
@MainActor @Observable public final class PartyRoom {
    public private(set) var view: PartyView?
    public private(set) var connected = false
    public private(set) var notice: PartyNotice?
    public private(set) var code: String?
    /// The player on screen is the one that follows.
    public private(set) var seated = false
    /// The follower is on its way to the party's new title, so what it plays is not the party's.
    private(set) var advancing = false
    private var known = false
    /// This account may start a party on this server; a child only joins one.
    public var available: Bool { mayStart && known }

    /// Opens a title whatever is on screen now. `at` is asked once the player is about to start; the outcome says whether one has started with it.
    @ObservationIgnored public var open: ((LiveTitle, _ source: String?, _ at: @escaping () -> Double, _ outcome: @escaping (Bool) -> Void) -> Void)?
    /// The player that closed has stored where it stopped.
    @ObservationIgnored public var stored: () async -> Void = {}

    @ObservationIgnored private let client: Client
    @ObservationIgnored let pace: Pace
    @ObservationIgnored private let mayStart: Bool
    @ObservationIgnored private let clock: ServerClock
    @ObservationIgnored private weak var follower: (any PartyFollower)?
    @ObservationIgnored private var current: String? { didSet { entries += 1 } }
    /// Grows with every party entered or left; coming back into the same one needs a new connection too.
    @ObservationIgnored private var entries = 0
    @ObservationIgnored private var turns: AsyncStream<Void>.Continuation?
    /// The title the player was opened for, or is about to be.
    @ObservationIgnored private var opened: LiveTitle?
    @ObservationIgnored private var opening = false
    @ObservationIgnored private var attempts = 0
    /// Joining and leaving follow one another, so that the last thing asked for is the last one the server hears of.
    @ObservationIgnored private var joining: Task<Void, Never>?
    @ObservationIgnored private var first: ((Bool) -> Void)?
    @ObservationIgnored private var actedAt = -Double.infinity
    @ObservationIgnored private var codeUntil = 0.0
    @ObservationIgnored private var noticing: Task<Void, Never>?
    @ObservationIgnored private var overdue: Task<Void, Never>?

    /// What this device has just done itself needs no words.
    static let own = 1.5
    /// A late joiner opens the film this far ahead and waits there for the others.
    static let late = 4.0
    static let refusals: Set = [400, 401, 403, 404]

    public init(_ client: Client, mayStart: Bool, pace: Pace = .real) {
        (self.client, self.mayStart, self.pace) = (client, mayStart, pace)
        clock = ServerClock(local: pace.now) { try await client.liveClock() }
    }

    var now: Double { clock.now }

    /// Holds the connection while the app is on screen.
    public func run() async {
        let (heard, turns) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        self.turns = turns
        turns.yield()
        let asking = Task { if !known, mayStart, (try? await client.partiesKnown()) != nil { known = true } }
        var following: Task<Void, Never>?, followed: Int?
        for await _ in heard where followed != entries {
            followed = entries
            following?.cancel()
            following = current.map { id in Task { await follow(id) } }
        }
        asking.cancel()
        following?.cancel()
        connected = false
    }

    private func follow(_ id: String) async {
        let timing = Task { [clock, pace] in
            await clock.measure(5)
            while (try? await pace.wait(60)) != nil { await clock.measure(3) }
        }
        defer { timing.cancel() }
        var attempt = 0
        while !Task.isCancelled {
            var openedAt: Double?
            do {
                try await client.listen("/api/live?party=" + id) { [self] name, said in
                    guard !Task.isCancelled else { return }
                    openedAt = openedAt ?? pace.now()
                    if name == "party" { arrived(PartyView(said)) } else if name == "party-end" { ended(said["reason"].text ?? "ended") }
                }
            } catch let error as ApiError where Self.refusals.contains(error.status) {
                if !Task.isCancelled { ended("ended") }
                return
            } catch {}
            if Task.isCancelled { return }
            connected = false
            if let openedAt, pace.now() - openedAt >= LiveReceiver.steady { attempt = 0 }
            do { try await pace.wait(LiveReceiver.reconnects[min(attempt, LiveReceiver.reconnects.count - 1)] * .random(in: 0.8...1.2)) } catch { return }
            attempt += 1
        }
    }

    private func arrived(_ next: PartyView) {
        guard next.id == current else { return }
        let before = view
        if before == nil { clock.assume(next.now) }
        if let before, let last = next.last, last.number != before.last?.number, !(last.by == next.me?.name && pace.now() - actedAt < Self.own) {
            say(.deed(by: last.by, last.what, position: next.line.position, title: next.label))
        }
        (connected, view) = (true, next)
        defer { follower?.followed() }
        guard let title = next.title else { return }
        if let first {
            (self.first, opened) = (nil, title)
            return first(true)
        }
        if title != opened { turn(to: title, next.source) }
    }

    /// The party plays something else than this device does.
    private func turn(to title: LiveTitle, _ source: String?) {
        let from = opened
        opened = title
        guard from != nil, seated, !advancing, let follower, follower.advance(to: title) else { return open(title, source) }
        advancing = true
        overdue = Task { [weak self, pace] in
            do { try await pace.wait(20) } catch { return }
            if !Task.isCancelled { self?.open(title, source) }
        }
    }

    private func open(_ title: LiveTitle, _ source: String?) {
        overdue?.cancel()
        (overdue, advancing, opening) = (nil, false, true)
        attempts += 1
        let attempt = attempts
        guard let open else { return leave() }
        open(title, source, { [weak self] in self?.start ?? 0 }) { [weak self] started in
            guard let self, attempt == attempts, opening else { return }
            opening = false
            guard started else { return leave() }
            overdue?.cancel()
            seated = true
            client.report(for: current)
            follower?.followed()
        }
    }

    /// Where a player that is about to open the title should start.
    private var start: Double { view.map { $0.line.place(at: now) + ($0.line.state == .playing && !$0.isAlone ? Self.late : 0) } ?? 0 }

    /// The follower plays another title now; the one it advanced to is not always the right one.
    func turned(_ plays: (LiveTitle) -> Bool) {
        guard advancing, let opened else { return }
        guard plays(opened) else { return open(opened, view?.source) }
        overdue?.cancel()
        (overdue, advancing) = (nil, false)
        follower?.followed()
    }

    func attach(_ player: any PartyFollower) { follower = player }

    /// The player is off the screen. Unless the party itself took it away, this device leaves.
    func detach(_ player: any PartyFollower) {
        guard follower === player else { return }
        follower = nil
        let was = seated
        seated = false
        if was, advancing, let opened { return open(opened, view?.source) }
        if was, !opening, current != nil { leave() }
    }

    /// The app left the screen while a title was opening. It opens again with the next view.
    public func interrupted() {
        guard opening else { return }
        attempts += 1
        (opening, seated, opened) = (false, false, nil)
    }

    private func inTurn(_ work: @escaping () async -> Void) {
        let before = joining
        joining = Task { await before?.value; await work() }
    }

    /// Takes the place a phone was given.
    public func join(_ nonce: String) {
        inTurn { [self] in
            do {
                let id = try await client.joinParty(nonce)
                client.journal.note("INFO", "Joined a party")
                guard let here = view, here.id == id, connected else { return enter(id) }
                if !seated, !opening, let title = here.title {
                    opened = title
                    open(title, here.source)
                }
            } catch { failed(error) }
        }
    }

    /// Starts a party with what the player shows, paused at `place`. The first of `titles` that the server can name for others is taken.
    /// True once the time line is here.
    func start(_ titles: [LiveTitle], source: String?, at place: Double) async -> Bool {
        var failure: Error?
        for title in titles {
            let made: PartyCode
            do { made = try await client.startParty(title, source: source, at: place) } catch {
                failure = error
                if (error as? ApiError)?.key == "err.partyTitle" { continue }
                break
            }
            actedAt = pace.now()
            client.journal.note("INFO", "Started a party")
            // Set first, so the first view finds the player that shows it already there.
            forget()
            (opened, seated) = (title, true)
            client.report(for: made.id)
            enter(made.id, keeping: true)
            take(made)
            return await withCheckedContinuation { heard in
                var said = false
                let answer = { (here: Bool) in if !said { said = true; heard.resume(returning: here) } }
                first = answer
                Task { [pace] in try? await pace.wait(8); answer(false) }
            }
        }
        if let failure { failed(failure) }
        return false
    }

    private func enter(_ id: String, keeping: Bool = false) {
        if !keeping { forget() }
        (view, code, current) = (nil, nil, id)
        turns?.yield()
    }

    private func take(_ made: PartyCode) { (code, codeUntil) = (made.code, pace.now() + made.seconds) }
    /// How long the invitation is still valid, in seconds.
    public var codeLeft: Double { code == nil ? 0 : max(0, codeUntil - pace.now()) }

    public func renewCode() async {
        guard let id = current else { return }
        do {
            let made = try await client.partyCode(id)
            if current == id { take(made) }
        } catch { failed(error) }
    }

    /// False when the server refused; the time line then stays what it was.
    func send(_ command: PartyCommand) async -> Bool {
        guard let id = current else { return false }
        actedAt = pace.now()
        do {
            try await client.commandParty(id, command)
            return true
        } catch {
            // Somebody was faster; the time line that came with their change is what counts.
            if (error as? ApiError)?.status != 409 { failed(error) }
            return false
        }
    }

    public func hostOnly(_ on: Bool) {
        guard let id = current else { return }
        actedAt = pace.now()
        Task { do { try await client.controlParty(id, hostOnly: on) } catch { failed(error) } }
    }

    /// True when the server has it.
    func report(_ status: PartyStatus, _ revision: Int, duration: Double?, position: Double? = nil) async -> Bool {
        guard let id = current else { return false }
        return (try? await client.reportToParty(id, revision, status, duration: duration, position: position)) != nil
    }

    public func leave() {
        guard let id = current else { return }
        forget()
        Task {
            // The last report still counts for the party: the server has to have it before this device goes.
            await within(5) { [self] in
                await stored()
                await client.partyReportsSent()
            }
            if current == nil { client.report(for: nil) }
            inTurn { [self] in
                // Taken back into the same party meanwhile, the server would now throw this device out again. One that is away it lets go by itself.
                if current != id { try? await client.leaveParty(id) }
            }
        }
    }

    private func within(_ seconds: Double, _ work: @escaping () async -> Void) async {
        await withCheckedContinuation { done in
            var over = false
            let end = { if !over { over = true; done.resume() } }
            Task { await work(); end() }
            Task { [pace] in try? await pace.wait(seconds); end() }
        }
    }

    private func ended(_ reason: String) {
        guard current != nil else { return }
        if reason == "access" { say(.noAccess) } else if reason != "left" { say(.ended) }
        forget()
        client.report(for: nil)
    }

    private func forget() {
        overdue?.cancel()
        first?(false)
        (overdue, opened, first, opening, advancing, seated) = (nil, nil, nil, false, false, false)
        (connected, view, code, current) = (false, nil, nil, nil)
        turns?.yield()
        follower?.followed()
    }

    private func failed(_ error: Error) { if let error = error as? ApiError { say(.failed(error)) } }

    func say(_ what: PartyNotice) {
        notice = what
        noticing?.cancel()
        noticing = Task { [weak self, pace] in
            do { try await pace.wait(5) } catch { return }
            if !Task.isCancelled { self?.notice = nil }
        }
    }
}

/// Whether `next` is the episode a player of `now` would go on to by itself. It is only a guess worth trying: what the player really opened is checked afterwards.
func followsOn(_ now: LiveTitle, _ next: LiveTitle) -> Bool {
    guard case .title(let one, let from?) = now, case .title(let other, let to?) = next, one == other else { return false }
    return to.season == from.season && to.number == from.number + 1 || to.season == from.season + 1 && to.number == 1
}
