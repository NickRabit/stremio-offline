import Foundation

/// The player on screen, as a phone sees it.
@MainActor public protocol LivePlayer: AnyObject {
    /// `playId` and `lastCommand` are filled in by the receiver.
    var state: LiveState { get }
    /// Tells one title or episode from the next.
    var key: String { get }
    /// False when the player cannot do it now, such as Next after the last episode.
    func run(_ action: LiveAction) -> Bool
}

/// The pages around the player: they open a sent title and take one away again.
@MainActor public protocol LiveStage: AnyObject {
    /// `play` names this play when it comes to `dress`.
    func open(_ request: LivePlay, as play: String, party: Bool) async throws
    /// `unopened`: no player is up, so one already asked for must not come up either. A player that is up leaves by its own exit.
    func cancel(unopened: Bool)
}

/// The television's end of the live channel: holds the connection, answers the phone and reports what plays.
@MainActor public final class LiveReceiver {
    /// A title sent here that no player has taken up yet.
    private final class Sent {
        let play: String
        let request: LivePlay
        /// Where to start, asked when the player is about to: a party plays on meanwhile.
        let at: () -> Double?
        /// Whether a player started with it; said once.
        let outcome: ((Bool) -> Void)?
        var phase = LivePhase.opening
        /// The play on its way to a player is this one.
        var dressed = false
        var taken = false
        /// Nothing starts by itself any more: the viewer decides, or it cannot play at all.
        var settled = false
        var title = ""
        var poster: String?

        init(_ play: String, _ request: LivePlay, at: (() -> Double?)? = nil, outcome: ((Bool) -> Void)? = nil) {
            (self.play, self.request, self.at, self.outcome) = (play, request, at ?? { request.position }, outcome)
        }
    }

    public weak var stage: (any LiveStage)?
    /// Takes a place in a party for this television; nothing where parties are not watched.
    public var join: ((_ nonce: String) -> Void)?
    /// The app left while the title of a party was opening.
    public var interrupted: () -> Void = {}

    private let client: Client
    private let pace: Pace
    private let newId: () -> String
    private var sent: Sent? {
        didSet { if let oldValue, oldValue !== sent { oldValue.outcome?(oldValue.taken) } }
    }
    private var opening: Task<Void, Never>?
    private weak var player: (any LivePlayer)?
    private var playId = ""
    private var playKey: String?
    private var lastCommand: String?
    /// The commands already run, so one delivered twice is answered and not run again.
    private var answered: [(id: String, result: LiveResult)] = []
    private var watched = false
    private var reported: LiveState?
    /// Nothing until this connection has said anything; the server lists the television only then.
    private var reportedAt: Double?
    private var changes: AsyncStream<Void>.Continuation?
    private var sending: Task<Void, Never>?
    /// The report on its way. An answer the server waits for takes its place.
    private var reporting: Task<Bool?, Never>?
    /// A report given up on its way may still arrive, and after the answer: one more follows it.
    private var overtaken = false

    static let remembered = 32, tick = 1.0, gap = 0.25, retry = 5.0, every = 10.0, failedShown = 20.0, steady = 5.0, slack = 1.5
    static let reconnects = [1.0, 2, 5, 10, 30], refusals: Set = [401, 403, 404]

    public init(_ client: Client, pace: Pace = .real, newId: @escaping () -> String = { UUID().uuidString.lowercased() }) { (self.client, self.pace, self.newId) = (client, pace, newId) }

    /// Keeps the channel open until it is cancelled, or until the server says it is not for this television: an older
    /// server without the channel, a restricted one, an ended session.
    public func run() async {
        var attempt = 0
        while !Task.isCancelled {
            var openedAt: Double?, reports: Task<Void, Never>?
            var refused = false
            do {
                try await client.listen("/api/live?receiver=1") { [self] name, said in
                    guard let event = LiveEvent(name, said) else { return }
                    guard event == .hello else { return handle(event) }
                    (openedAt, reportedAt, watched) = (pace.now(), nil, false)
                    reports?.cancel()
                    reports = Task { await self.report() }
                    client.journal.note("INFO", "Live channel open")
                }
            } catch { refused = (error as? ApiError).map { Self.refusals.contains($0.status) } == true }
            reports?.cancel()
            if refused { return }
            if let openedAt, pace.now() - openedAt >= Self.steady { attempt = 0 }
            do { try await pace.wait(Self.reconnects[min(attempt, Self.reconnects.count - 1)] * .random(in: 0.8...1.2)) } catch { return }
            attempt += 1
        }
    }

    // What the pages and the player say

    public func attach(_ port: any LivePlayer) {
        (player, playKey) = (port, nil)
        // Anything else that starts meanwhile is the viewer's own.
        if let taken = sent, taken.dressed {
            taken.taken = true
            sent = nil
            (playId, playKey) = (taken.play, port.key)
        } else {
            opening?.cancel()
            sent = nil
        }
        touch()
    }

    public func detach(_ port: any LivePlayer) {
        guard player === port else { return }
        (player, playKey) = (nil, nil)
        touch()
    }

    /// Something the phone draws may have changed.
    public func touch() { changes?.yield() }

    /// The name of the sent title, as soon as the television knows it.
    public func describe(_ play: String?, _ title: String, poster: String?) {
        guard let sent, sent.play == play, sent.title != title || sent.poster != poster else { return }
        (sent.title, sent.poster) = (title, poster)
        touch()
    }

    /// The sent title is open but does not start by itself: the viewer has to choose, or it is not `possible` at all.
    /// Not `settled`: it only takes long, and may start yet.
    public func choosing(possible: Bool = true, settled: Bool = true) {
        guard let sent, !sent.settled else { return }
        (sent.settled, sent.phase) = (settled, possible ? .choosing : .failed)
        touch()
    }

    /// Nothing opened. The phone is told so for a while, because no page here shows it.
    private func fail(_ waiting: Sent) async {
        guard sent === waiting else { return }
        (waiting.settled, waiting.phase) = (true, .failed)
        touch()
        try? await pace.wait(Self.failedShown)
        if !Task.isCancelled, sent === waiting { left() }
    }

    /// The app left the screen (`stopped`) or the phone may not play here any more: a title still opening must not start
    /// later. A party keeps this device and opens its title on the way back.
    public func away(stopped: Bool = true) {
        guard let sent, !sent.settled else { return }
        if sent.outcome != nil {
            if !stopped { return }
            interrupted()
        }
        drop()
    }

    private func drop() {
        opening?.cancel()
        sent = nil
        stage?.cancel(unopened: player == nil)
        touch()
    }

    /// The sent title is off the screen without having played.
    public func left(_ play: String? = nil) {
        guard let sent, play == nil || sent.play == play else { return }
        self.sent = nil
        touch()
    }

    /// Gives the play of a sent title the place and the tracks the phone was at. `play` is the one its page was opened for.
    public func dress(_ order: PlayOrder, for play: String?) -> PlayOrder {
        guard let sent else { return order }
        guard sent.play == play else {
            // The viewer went on to something else here: neither its place nor its id is the phone's.
            opening?.cancel()
            left()
            return order
        }
        sent.dressed = true
        return order.with(start: sent.at(), tracks: sent.request.tracks)
    }

    public var state: LiveState? {
        if let sent {
            var said = LiveState(sent.phase, sent.title, poster: sent.poster)
            said.playId = sent.play
            return said
        }
        guard let player else { return nil }
        if player.key != playKey { (playKey, playId, lastCommand) = (player.key, newId(), nil) }
        var said = player.state
        (said.playId, said.lastCommand) = (playId, lastCommand)
        return said
    }

    // What the phone says

    private func handle(_ event: LiveEvent) {
        switch event {
        case .hello: break
        case .watched(let on):
            watched = on
            touch()
        case .probe(let id): reply(id, .here)
        case .play(let request): once(request.id) { play(request) }
        case .command(let id, let play, let action): once(id) { command(id, play, action) }
        case .join(let id, let nonce, let replace):
            once(id) {
                guard let join else { return .refused }
                if player != nil, !replace { return .busy }
                join(nonce)
                return .accepted
            }
        }
    }

    private func once(_ id: String, _ act: () -> LiveResult) {
        if let known = answered.first(where: { $0.id == id }) { return reply(id, known.result) }
        let result = act()
        answered = answered.suffix(Self.remembered - 1) + [(id, result)]
        reply(id, result)
    }

    private func play(_ request: LivePlay) -> LiveResult {
        guard stage != nil else { return .refused }
        if player != nil, !request.replace { return .busy }
        client.journal.note("INFO", "Play from a phone", ["kind": request.title.kind])
        take(Sent(newId(), request))
        return .accepted
    }

    /// Opens the title of a party the way a sent one opens.
    public func openForParty(_ title: LiveTitle, source: String?, at: @escaping () -> Double, outcome: @escaping (Bool) -> Void) {
        guard stage != nil else { return outcome(false) }
        client.journal.note("INFO", "Play in a party", ["kind": title.kind])
        take(Sent(newId(), LivePlay(id: "", title: title, source: source, replace: true), at: at, outcome: outcome))
    }

    private func take(_ waiting: Sent) {
        (sent, lastCommand) = (waiting, nil)
        // Its own exit stores the place and closes the playback before anything new opens.
        _ = player?.run(.stop)
        opening?.cancel()
        opening = Task { [weak self] in
            do { try await self?.stage?.open(waiting.request, as: waiting.play, party: waiting.outcome != nil) } catch is CancellationError {
            } catch {
                guard !Task.isCancelled else { return }
                self?.client.journal.note("WARN", "A sent title did not open")
                await self?.fail(waiting)
            }
        }
        touch()
    }

    private func command(_ id: String, _ play: String, _ action: LiveAction) -> LiveResult {
        guard state?.playId == play else { return .refused }
        if sent != nil {
            guard action == .stop else { return .refused }
            drop()
            return .accepted
        }
        guard player?.run(action) == true else { return .refused }
        lastCommand = id
        touch()
        return .accepted
    }

    // What the server hears

    private func reply(_ id: String, _ result: LiveResult) {
        reporting?.cancel()
        send { [client] in try await client.answerLive(id, result, $0) }
    }

    /// One message at a time, each with the state of the moment it leaves, so an older report can never arrive after a
    /// newer answer. Nothing comes back for one that was given up.
    @discardableResult private func send(_ call: @escaping (LiveState?) async throws -> Void) -> Task<Bool?, Never> {
        let before = sending
        let task = Task { () -> Bool? in
            await before?.value
            if Task.isCancelled { return nil }
            let state = state
            do {
                try await call(state)
                (reported, reportedAt) = (state, pace.now())
                return true
            } catch { return Task.isCancelled || error is CancellationError ? nil : false }
        }
        sending = Task { _ = await task.value }
        return task
    }

    private func report() async {
        let (heard, changes) = AsyncStream.makeStream(of: Void.self, bufferingPolicy: .bufferingNewest(1))
        self.changes = changes
        let ticking = Task { [pace] in while (try? await pace.wait(Self.tick)) != nil, !Task.isCancelled { changes.yield() } }
        defer { ticking.cancel() }
        changes.yield()
        for await _ in heard {
            if Task.isCancelled { return }
            guard isDue else { continue }
            let call = send { [client] in try await client.reportLive($0) }
            reporting = call
            guard let arrived = await call.value else { overtaken = true; changes.yield(); continue }
            overtaken = false
            if !arrived { reportedAt = nil }
            do { try await pace.wait(arrived ? Self.gap : Self.retry) } catch { return }
        }
    }

    private var isDue: Bool {
        guard let at = reportedAt, !overtaken else { return true }
        let state = state
        guard var now = state, var last = reported else { return state != reported }
        let passed = pace.now() - at, expected = last.position + (last.phase == .playing ? passed * last.speed : 0), place = now.position
        (now.position, last.position) = (0, 0)
        return now != last || watched && passed >= Self.every || abs(place - expected) > Self.slack
    }
}
