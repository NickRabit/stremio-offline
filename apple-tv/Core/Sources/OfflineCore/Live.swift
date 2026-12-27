import Foundation

/// What a phone or a party may ask this television to play. A name, never an address or the id of a source.
public enum LiveTitle: Equatable, Sendable {
    case title(TitleRef, Episode?)
    case file(String)
    case remote(library: String, item: String)

    public init?(_ said: JSON) {
        switch said["kind"].string {
        case "title":
            guard let kind = said["type"].string, let id = said["id"].text else { return nil }
            self = .title(TitleRef(kind, id), Episode(said))
        case "file":
            guard let path = said["path"].text else { return nil }
            self = .file(path)
        case "remote":
            guard let library = said["libraryId"].text, let item = said["itemId"].text else { return nil }
            self = .remote(library: library, item: item)
        default: return nil
        }
    }

    public var json: JSON {
        switch self {
        case .title(let title, let episode):
            var body: [String: JSON] = ["kind": "title", "type": .string(title.kind), "id": .string(title.id)]
            if let episode { (body["season"], body["episode"]) = (.number(Double(episode.season)), .number(Double(episode.number))) }
            return .object(body)
        case .file(let path): return ["kind": "file", "path": .string(path)]
        case .remote(let library, let item): return ["kind": "remote", "libraryId": .string(library), "itemId": .string(item)]
        }
    }

    /// What it opens here.
    public var way: Way {
        switch self {
        case .title(let title, let episode): .title(title, episode, Origin())
        case .file(let path): .play(path)
        case .remote(let library, let item): .server(ServerItem(library, item))
        }
    }

    var kind: String {
        switch self {
        case .title(let title, _): title.kind
        case .file: "file"
        case .remote: "remote"
        }
    }
}

public enum LiveAction: Equatable, Sendable {
    case pause, resume, next, stop
    case seek(Double), skip(Double)
    case audio(String), source(String)
    /// Nothing turns the subtitles off.
    case subtitle(String?)

    init?(_ said: JSON) {
        switch said["action"].string {
        case "pause": self = .pause
        case "resume": self = .resume
        case "next": self = .next
        case "stop": self = .stop
        case "seek":
            guard let to = said["position"].double else { return nil }
            self = .seek(to)
        case "skip":
            guard let by = said["seconds"].double else { return nil }
            self = .skip(by)
        case "audio":
            guard let track = said["track"].text else { return nil }
            self = .audio(track)
        case "source":
            guard let source = said["source"].text else { return nil }
            self = .source(source)
        case "subtitle": self = .subtitle(said["track"].text)
        default: return nil
        }
    }
}

/// A title sent here, with where the phone was in it.
public struct LivePlay: Equatable, Sendable {
    public var id: String
    public var title: LiveTitle
    /// The stable key of the version the phone played.
    public var source: String?
    public var position: Double?
    /// The languages the phone had; `null` for subtitles turned off.
    public var tracks: [String: JSON] = [:]
    public var replace = false
    /// The name of the phone.
    public var from: String?

    init?(_ said: JSON) {
        guard let id = said["id"].text, let title = LiveTitle(said["title"]) else { return nil }
        self.init(id: id, title: title, source: said["source"].text, position: said["position"].double, replace: said["replace"].isTrue, from: said["from"].text)
        tracks["audioLanguage"] = said["audio"].text.map { .string($0) }
        if said.fields?["subtitle"] != nil { tracks["subtitleLanguage"] = said["subtitle"].text.map { .string($0) } ?? .null }
    }

    public init(id: String, title: LiveTitle, source: String? = nil, position: Double? = nil, replace: Bool = false, from: String? = nil) {
        (self.id, self.title, self.source, self.position, self.replace, self.from) = (id, title, source, position, replace, from)
    }
}

enum LiveEvent: Equatable {
    case hello
    case watched(Bool)
    case probe(String)
    case play(LivePlay)
    case command(id: String, play: String, LiveAction)
    /// A place in a party, which the television takes by itself.
    case join(id: String, nonce: String, replace: Bool)

    /// Nothing for an event this app does not know, so a newer server can say more.
    init?(_ name: String, _ said: JSON) {
        let id = said["id"].text
        switch name {
        case "hello": self = .hello
        case "watched": self = .watched(said["on"].isTrue)
        case "probe":
            guard let id else { return nil }
            self = .probe(id)
        case "play":
            guard let play = LivePlay(said) else { return nil }
            self = .play(play)
        case "command":
            guard let id, let play = said["playId"].text, let action = LiveAction(said) else { return nil }
            self = .command(id: id, play: play, action)
        case "join":
            guard let id, let nonce = said["nonce"].text else { return nil }
            self = .join(id: id, nonce: nonce, replace: said["replace"].isTrue)
        default: return nil
        }
    }
}

public enum LiveResult: String, Sendable { case here, accepted, busy, refused }
public enum LivePhase: String, Sendable { case opening, choosing, playing, paused, buffering, ended, failed }

/// What the phone draws. Holds only what the server accepts: one field it refused would lose the whole report.
public struct LiveState: Equatable, Sendable {
    public struct Row: Equatable, Sendable {
        public let id: String
        public let label: String
        public var detail: String?
        public init(_ id: String, _ label: String, _ detail: String? = nil) { (self.id, self.label, self.detail) = (id, label, detail) }

        fileprivate var json: JSON {
            var body: [String: JSON] = ["id": .string(id), "label": .string(cut(label, 200))]
            body["detail"] = detail.flatMap { $0.isEmpty ? nil : .string(cut($0, 300)) }
            return .object(body)
        }
    }

    public var playId = ""
    public var phase: LivePhase
    public var title: String
    public var poster: String?
    public var position = 0.0
    public var duration = 0.0
    /// A move is on its way and `position` is its target.
    public var moving = false
    public var speed = 1.0
    public var next: String?
    public var audio: [Row] = []
    public var audioTrack: String?
    public var subtitles: [Row] = []
    public var subtitleTrack: String?
    public var sources: [Row] = []
    public var source: String?
    public var lastCommand: String?

    public init(_ phase: LivePhase, _ title: String, poster: String? = nil) { (self.phase, self.title, self.poster) = (phase, title, poster) }

    static let longest = 48 * 3600.0
    private static func seconds(_ value: Double) -> Double { value.isFinite ? min(longest, max(0, value)) : 0 }
    private static func rows(_ rows: [Row]) -> JSON { .array(rows.prefix(100).filter { (1...200).contains($0.id.utf16.count) && !$0.label.isEmpty }.map(\.json)) }

    var json: JSON {
        var body: [String: JSON] = [
            "playId": .string(playId), "phase": .string(phase.rawValue), "title": .string(cut(title, 300)), "position": .number(Self.seconds(position)), "duration": .number(Self.seconds(duration)),
            "speed": .number(speed.isFinite ? min(8, max(0.1, speed)) : 1), "audio": Self.rows(audio), "subtitles": Self.rows(subtitles), "sources": Self.rows(sources),
            "subtitleTrack": subtitleTrack.map { .string($0) } ?? .null,
        ]
        if moving { body["moving"] = true }
        body["poster"] = poster.flatMap { $0.utf16.count <= 2048 && $0.match("^(/(?!/)|https?://)") != nil ? .string($0) : nil }
        body["next"] = next.flatMap { $0.isEmpty ? nil : .string(cut($0, 300)) }
        body["audioTrack"] = audioTrack.map { .string($0) }
        body["source"] = source.flatMap { (1...200).contains($0.utf16.count) ? .string($0) : nil }
        body["lastCommand"] = lastCommand.map { .string($0) }
        return .object(body)
    }
}

/// The server counts a text the way JavaScript does.
private func cut(_ text: String, _ most: Int) -> String {
    guard text.utf16.count > most else { return text }
    var kept = "", length = 0
    for one in text {
        length += one.utf16.count
        if length > most { break }
        kept.append(one)
    }
    return kept
}

/// Puts the lines of an event stream together. A comment, the server's heartbeat, gives nothing.
struct EventLines {
    private var name = "", data = ""

    mutating func take(_ line: String) -> (name: String, said: JSON)? {
        if line.isEmpty {
            defer { (name, data) = ("", "") }
            return name.isEmpty ? nil : (try? JSON(data: Data(data.utf8))).map { (name, $0) }
        }
        if line.hasPrefix("event:") { name = String(line.dropFirst(6)).trimmed } else if line.hasPrefix("data:") { data += String(line.dropFirst(5)).trimmed }
        return nil
    }
}

/// The time and the waiting, so that tests need not wait.
public struct Pace: Sendable {
    public var now: @Sendable () -> Double
    public var wait: @Sendable (Double) async throws -> Void

    public init(now: @escaping @Sendable () -> Double, wait: @escaping @Sendable (Double) async throws -> Void) { (self.now, self.wait) = (now, wait) }
    public static let real = Pace(now: { ProcessInfo.processInfo.systemUptime }, wait: { try await Task.sleep(for: .seconds($0)) })
}

extension Client {
    func answerLive(_ id: String, _ result: LiveResult, _ state: LiveState?) async throws {
        _ = try await json("/api/live/receiver/reply", ["id": .string(id), "result": .string(result.rawValue), "state": state?.json ?? .null], timeout: 10)
    }
    func reportLive(_ state: LiveState?) async throws { _ = try await json("/api/live/receiver/state", ["state": state?.json ?? .null], method: "PUT", timeout: 10) }
}
