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
    private let play = UUID().uuidString.replacingOccurrences(of: "-", with: "").lowercased()
    private var about: [String: JSON] = [:]
    private var playback: String?
    private var pinged = 0.0, savedAt = 0.0, toldAt = 0.0
    private var saved: Int?
    private var position: Double?
    private var duration = 0.0
    private var paused = true
    private var told = false, ended = false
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

    public func begin(_ playback: String, at start: Double, now: Double) async {
        (self.playback, pinged, savedAt, lost) = (playback, now, now, false)
        if !told, server?.version != nil {
            (told, toldAt) = (true, now)
            await tell("start", start)
        }
    }

    /// Only places the film has really reached come here, never the beginning it was opened at.
    public func tick(_ position: Double, _ duration: Double, paused: Bool, now: Double) async {
        guard !ended else { return }
        let jumped = self.position.map { abs($0 - position) > 5 } ?? false, turned = paused != self.paused
        (self.position, self.duration, self.paused) = (position, duration, paused)
        if now - pinged >= Self.pingEvery || turned { pinged = now; await ping() }
        if jumped || turned && paused || now - savedAt >= Self.saveEvery { savedAt = now; await save(final: false) }
        if told, turned || now - toldAt >= (paused ? Self.pausedEvery : Self.saveEvery) { toldAt = now; await tell("progress", position) }
    }

    /// The film stands and nothing new comes from the player.
    public func still(now: Double) async {
        guard !ended, now - pinged >= Self.pingEvery else { return }
        pinged = now
        await ping()
    }

    private func ping() async {
        guard let playback, !lost else { return }
        do { try await client.ping(playback, paused: paused) } catch let error as ApiError where [403, 404].contains(error.status) { lost = true } catch {}
    }

    private func save(final: Bool) async {
        guard let position, duration > 0, final || saved != Int(position) else { return }
        var body: [String: JSON] = ["position": .number((position * 10).rounded() / 10), "duration": .number((duration * 10).rounded() / 10)]
        if final { body["final"] = true }
        do {
            switch place {
            case .title(let key, let stable, let version):
                body.merge(about) { $1 }
                body["key"] = .string(key)
                body["stableKey"] = stable.map { .string($0) }
                if let server, let version { body["remote"] = ["libraryId": .string(server.library), "itemId": .string(server.item), "mediaSourceId": .string(version)] }
                try await client.savePosition(.object(body))
            case .item:
                guard let server else { return }
                body["mediaSourceId"] = server.version.map { .string($0) }
                _ = try await client.saveServerState(server.library, server.item, .object(body))
            }
            saved = Int(position)
        } catch {}
    }

    private func tell(_ event: String, _ position: Double) async {
        guard let server, let version = server.version else { return }
        try? await client.tellServer(server.library, server.item, ["mediaSourceId": .string(version), "position": .number(max(0, position.rounded())),
                                                                   "paused": .bool(paused), "event": .string(event), "playId": .string(play)])
    }

    /// Ends the server's playback but not the play, which goes on in another one.
    public func drop() async {
        guard let playback else { return }
        self.playback = nil
        try? await client.stop(playback)
    }

    /// `last` is the place the film stands at, when it has reached any.
    public func finish(_ last: (position: Double, duration: Double)? = nil) async {
        guard !ended else { return }
        ended = true
        if let last { (position, duration) = last }
        await save(final: true)
        if told { await tell("stop", position ?? 0) }
        await drop()
    }
}
