import Foundation

/// A title of the catalogue, perhaps with one of its episodes.
public struct TitleRef: Hashable, Sendable {
    public let kind: String
    public let id: String

    public init(_ kind: String, _ id: String) { (self.kind, self.id) = (kind, id) }

    public init?(_ ref: JSON) {
        guard let kind = ref["type"].string, ["movie", "series"].contains(kind), let id = ref["id"].text else { return nil }
        self.init(kind, id)
    }

    public var isSeries: Bool { kind == "series" }
}

public struct Episode: Hashable, Comparable, Sendable {
    public let season: Int
    public let number: Int

    public init(_ season: Int, _ number: Int) { (self.season, self.number) = (season, number) }

    public init?(_ value: JSON) {
        guard let season = value["season"].int, let number = value["episode"].int else { return nil }
        self.init(season, number)
    }

    public var code: String { Labels.code(season, number) }
    public static func < (one: Self, other: Self) -> Bool { (one.season, one.number) < (other.season, other.number) }
}

/// An item of a Jellyfin, Emby or Plex library.
public struct ServerItem: Hashable, Sendable {
    public let library: String
    public let item: String
    public let version: String?

    public init(_ library: String, _ item: String, version: String? = nil) { (self.library, self.item, self.version) = (library, item, version) }

    public init?(_ ref: JSON) {
        guard let library = ref["libraryId"].text, let item = ref["itemId"].text else { return nil }
        self.init(library, item, version: ref["mediaSourceId"].text)
    }
}

/// The version a title was opened from, so that Play starts that one.
public struct Origin: Hashable, Sendable {
    public var server: ServerItem?
    public var path: String?
    public var stableKey: String?

    public init(server: ServerItem? = nil, path: String? = nil, stableKey: String? = nil) { (self.server, self.path, self.stableKey) = (server, path, stableKey) }
    public var isEmpty: Bool { server == nil && path == nil && stableKey == nil }
}

/// Where OK on a card leads.
public enum Way: Hashable, Sendable {
    case title(TitleRef, Episode?, Origin)
    case file(String)
    case folder(String)
    case server(ServerItem)
    /// Plays at once; there is no page for it.
    case play(String)
}

public struct Card: Identifiable, Hashable, Sendable {
    public var id: String
    public var kind: String
    public var name: String
    /// "S01E02" when the card stands for an episode.
    public var code: String
    public var year: String
    public var caption: String
    public var subtitle: String
    public var poster: String?
    public var wide: String?
    public var isWide: Bool
    /// How much was watched, 0 to 1; nothing without a stored position.
    public var progress: Double?
    /// The next episode of a series, with nothing watched yet.
    public var pending: Bool
    public var way: Way?
    /// The title whose description the card may show.
    public var about: TitleRef?
    public var forgetKeys: [String]

    private static let known: Set = ["resume-file", "resume-catalogue", "completed", "favorite", "favorite-catalogue", "recent",
                                     "episode", "discovery", "list-title", "tonight", "remote"]

    /// Nothing for a kind this version does not know.
    public init?(_ raw: JSON, _ texts: Texts) {
        guard let kind = raw["kind"].string, Self.known.contains(kind) else { return nil }
        let episode = Episode(raw)
        self.kind = kind
        code = episode?.code ?? ""
        let titled = ["favorite", "tonight"].contains(kind) ? nil : raw["title"].text
        name = raw["seriesName"].text ?? raw["series"].text ?? raw["name"].text ?? raw["label"].text ?? titled ?? ""
        id = raw["key"].text ?? "\(kind):\(raw["type"].words):\(raw["id"].words):\(code)"
        year = String(raw["year"].words.prefix(4))
        subtitle = kind == "resume-file" ? raw["subtitle"].text ?? "" : ""
        poster = raw["poster"].text ?? raw["wide"].text
        wide = raw["wide"].text ?? raw["poster"].text
        isWide = ["resume-file", "resume-catalogue", "episode"].contains(kind) || kind == "remote" && raw["itemType"].string == "episode"
        pending = raw["pending"].isTrue
        let stored = raw["progress"]
        progress = pending || !stored.isObject ? nil : stored["duration"].double.flatMap { $0 > 0 ? min(1, max(0, (stored["position"].double ?? 0) / $0)) : 0 } ?? 0
        way = Self.way(raw, kind, episode)
        about = Self.about(raw, kind)
        forgetKeys = raw["forgetKeys"].items.compactMap(\.text)
        let leading: String? = switch kind {
        case "completed", "recent": "home_open_detail"
        case "episode": "home_new_episode"
        case "resume-catalogue" where pending: "home_next_episode"
        default: nil
        }
        caption = [leading.map { texts($0) } ?? "", code, raw["episodeName"].text ?? "", subtitle, year].joinedBy(" · ")
    }

    /// A title from a catalogue, a search or a row of related titles.
    public init?(title raw: JSON, kind: String? = nil, _ texts: Texts) {
        let made: JSON = ["kind": "discovery", "type": .string(raw["type"].text ?? kind ?? ""), "id": raw["id"], "name": raw["name"],
                          "year": .string(Labels.year(raw)), "poster": raw["poster"], "wide": raw["background"]]
        guard TitleRef(made) != nil else { return nil }
        self.init(made, texts)
    }

    private static func about(_ raw: JSON, _ kind: String) -> TitleRef? {
        switch kind {
        case "resume-file", "remote": TitleRef(raw["identity"])
        case "tonight", "favorite": TitleRef(raw["title"])
        case "episode": raw["metaId"].text.map { TitleRef(raw["type"].text ?? "series", $0) }
        case "resume-catalogue", "discovery", "list-title", "favorite-catalogue": TitleRef(raw)
        default: nil
        }
    }

    private static func way(_ raw: JSON, _ kind: String, _ episode: Episode?) -> Way? {
        let path = raw["path"].text
        func title(_ ref: TitleRef?, _ origin: Origin = Origin(), numbered: Bool = false) -> Way? {
            ref.map { .title($0, numbered && $0.isSeries ? episode : nil, origin) }
        }
        switch kind {
        case "resume-file":
            return title(TitleRef(raw["identity"]), Origin(path: path), numbered: true) ?? path.map { .file($0) }
        case "completed", "recent":
            return path.map { .file($0) }
        case "favorite", "tonight":
            let folder = raw["itemKind"].string == "folder"
            return title(TitleRef(raw["title"]), Origin(path: folder ? nil : path)) ?? path.map { folder ? .folder($0) : .play($0) }
        case "resume-catalogue":
            return title(TitleRef(raw), Origin(server: ServerItem(raw["remote"]), path: path, stableKey: raw["stableKey"].text), numbered: true)
        case "episode":
            return title(about(raw, kind), numbered: true)
        case "remote":
            guard let item = ServerItem(raw) else { return nil }
            let identity = TitleRef(raw["identity"])
            let agrees = raw["itemType"].string == "movie" && identity?.kind == "movie" || raw["itemType"].string == "episode" && identity?.kind == "series"
            return agrees ? title(identity, Origin(server: item), numbered: true) : .server(item)
        case "list-title":
            if let own = raw["local"]["path"].text { return raw["local"]["itemKind"].string == "folder" ? .folder(own) : .play(own) }
            if let item = ServerItem(raw["remote"]) { return .server(item) }
            return title(TitleRef(raw))
        default:
            return title(TitleRef(raw))
        }
    }
}

/// Watched long enough to go on from, and not yet to the end.
public func resumable(_ position: Double, _ duration: Double) -> Bool {
    position >= 30 && !(duration > 0 && position / duration > 0.94)
}
