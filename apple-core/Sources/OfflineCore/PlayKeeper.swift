import Foundation

/// Keeps what the server knows about one play: that it goes on, where it stands, and that it ended.
public actor PlayKeeper {
    public enum Place: Equatable, Sendable {
        /// Under the title's own key, naming the version when a media server's was played.
        case title(String, stableKey: String?, mediaSource: String?)
        /// On the item's own state; no title is known.
        case item
    }

    static let pingEvery = 30.0, saveEvery = 10.0, pausedEvery = 20.0

    private let client: Client
    public let place: Place
    private let server: ServerItem?
    private var play = ""
    private var about: [String: JSON] = [:]
    private var playback: String?
    /// When the server last heard that the playback goes on.
    public private(set) var pinged = 0.0
    private var savedAt = 0.0, toldAt = 0.0
    private var saved: Int?
    private var position: Double?
    /// Where the film was opened, for a report before it has reached any place.
    private var opened = 0.0
    private var duration = 0.0
    private var paused = true
    private var told = false, ended = false
    /// Reports from before the app last left come too late.
    private var visit = 0
    /// Chosen at random, which the server keeps out of Continue watching.
    private var shuffled = false
    private var saves = InTurn(), reports = InTurn()
    /// The server no longer knows this playback; it has to be started anew.
    public private(set) var lost = false

    public init(_ client: Client, _ place: Place, server: ServerItem?) { (self.client, self.place, self.server) = (client, place, server) }

    /// What a saved position says about the film, for Continue watching.
    public func describe(title: String, poster: String?, path: String?, addonKey: String?) {
        about = ["title": .string(title)]
        about["poster"] = poster.map { .string($0) }
        about["path"] = path.map { .string($0) }
        about["addonKey"] = addonKey.map { .string($0) }
    }

    func markAsShuffle() { shuffled = true }

    public func begin(_ playback: String, at start: Double, now: Double) async {
        // The viewer left while the server was still preparing it.
        guard !ended else { try? await client.stop(playback); return }
        (self.playback, pinged, savedAt, lost) = (playback, now, now, false)
        if !told, server?.version != nil {
            (told, toldAt, opened, play) = (true, now, start, UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased())
            tell("start", start)
        }
    }

    /// Only places the film has really reached come here, never the beginning it was opened at.
    public func tick(_ position: Double, _ duration: Double, paused: Bool, now: Double, visit: Int = 0) async {
        guard !ended, visit >= self.visit else { return }
        let jumped = self.position.map { abs($0 - position) > 5 } ?? false, turned = paused != self.paused
        (self.position, self.duration, self.paused) = (position, duration, paused)
        if now - pinged >= Self.pingEvery || turned { pinged = now; await ping() }
        if jumped || turned && paused || now - savedAt >= Self.saveEvery { savedAt = now; save(final: false) }
        report(turned, now)
    }

    private func report(_ turned: Bool, _ now: Double) {
        guard told, let position, turned || now - toldAt >= (paused ? Self.pausedEvery : Self.saveEvery) else { return }
        toldAt = now
        tell("progress", position)
    }

    /// The film stands and nothing new comes from the player.
    public func still(now: Double) async {
        guard !ended else { return }
        if paused { report(false, now) }
        guard now - pinged >= Self.pingEvery else { return }
        pinged = now
        await ping()
    }

    private func ping() async {
        guard let playback, !lost else { return }
        do { try await client.ping(playback, paused: paused) } catch let error as ApiError where [403, 404].contains(error.status) {
            // A newer playback of the same film may have begun meanwhile.
            if playback == self.playback { lost = true }
        } catch {}
    }

    private func save(final: Bool) {
        guard let position, duration > 0, final || saved != Int(position) else { return }
        saved = Int(position)
        var body: [String: JSON] = ["position": .number((position * 10).rounded() / 10), "duration": .number((duration * 10).rounded() / 10)]
        if final { body["final"] = true }
        if shuffled { body["shuffle"] = true }
        switch place {
        case .title(let key, let stable, let source):
            body.merge(about) { $1 }
            body["key"] = .string(key)
            body["stableKey"] = stable.map { .string($0) }
            if let server, let source { body["remote"] = ["libraryId": .string(server.library), "itemId": .string(server.item), "mediaSourceId": .string(source)] }
        case .item:
            guard let server else { return }
            body["mediaSourceId"] = server.version.map { .string($0) }
        }
        let (made, place, server, client) = (JSON.object(body), place, server, client)
        saves.add { [weak self] in
            do {
                if case .title = place { try await client.savePosition(made) } else if let server { _ = try await client.saveServerState(server.library, server.item, made) }
            } catch { await self?.unsaved() }
        }
    }

    private func unsaved() { saved = nil }

    private func tell(_ event: String, _ position: Double) {
        guard let server, let version = server.version else { return }
        let report: JSON = ["mediaSourceId": .string(version), "position": .number(max(0, position.rounded())), "paused": .bool(paused), "event": .string(event), "playId": .string(play)]
        reports.add { [client] in try? await client.tellServer(server.library, server.item, report) }
    }

    /// Ends the server's playback but not the play, which goes on in another one.
    public func drop() async {
        if told {
            tell("stop", position ?? opened)
            told = false
        }
        guard let playback else { return }
        self.playback = nil
        try? await client.stop(playback)
    }

    /// The app goes to the background: the server is told the end, and a later start is a new one.
    /// Everything is let go before the first wait: a quick return may already bring a new playback.
    public func park(_ last: (position: Double, duration: Double)?, visit: Int = 0) async {
        guard !ended else { return }
        self.visit = visit
        if let last { (position, duration) = last }
        paused = true
        save(final: false)
        await stop()
    }

    /// The film played to its end. Its page stays, and the viewer may still go back in it.
    func reached(_ last: (position: Double, duration: Double)?) {
        guard !ended, let last else { return }
        (position, duration) = last
        save(final: false)
    }

    /// `last` is the place the film stands at, when it has reached any.
    public func finish(_ last: (position: Double, duration: Double)? = nil) async {
        guard !ended else { return }
        ended = true
        if let last { (position, duration) = last }
        save(final: true)
        await stop()
    }

    private func stop() async {
        if told { tell("stop", position ?? opened) }
        told = false
        await drop()
        await saves.wait()
        await reports.wait()
    }
}

/// Sends one thing after another, so that a late one never overtakes the last.
struct InTurn {
    private var last: Task<Void, Never>?
    mutating func add(_ work: @escaping @Sendable () async -> Void) {
        let before = last
        last = Task { await before?.value; await work() }
    }
    func wait() async { await last?.value }
}
