import Foundation

/// Where the data and the actions of the title page come from. There is one page for every title; what differs between a
/// catalogue title, an own file and an item of a media server is answered here.
public protocol TitleBackend: Sendable {
    var title: TitleRef { get }
    /// The library version the title was opened from.
    var origin: Origin { get }
    var inCatalogue: Bool { get }
    /// Whether the title may have a star at all.
    var canStar: Bool { get }

    func meta() async throws -> JSON
    func extras() async throws -> JSON
    func filmSeries() async throws -> JSON
    func seasonRatings(_ season: Int) async throws -> JSON
    func watched() async throws -> Watched
    /// Stored positions of the title's episodes, newest first. `season` is the one on screen.
    func positions(_ season: Int?) async throws -> [JSON]
    func position(_ at: Episode?) async throws -> JSON
    func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched
    /// Marks the film or the episode as finished, so that it leaves Continue watching.
    func finish(_ at: Episode?, name: String, poster: String?) async throws
    /// Takes the position away and the mark with it.
    func forget(_ at: Episode?, also keys: [String]) async throws
    func starred() async throws -> Bool
    func star(_ wanted: Bool, name: String, poster: String?) async throws
    func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question]
    /// The key a position is stored under.
    func key(_ at: Episode?) -> String
    /// Under what a play of the title is remembered.
    func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper?
}

extension TitleBackend {
    public var canStar: Bool { true }
    public func filmSeries() async throws -> JSON { .null }
    public func seasonRatings(_ season: Int) async throws -> JSON { .null }

    public func finish(_ at: Episode?, name: String, poster: String?) async throws { _ = try await mark(true, at, season: nil) }
    public func forget(_ at: Episode?, also keys: [String]) async throws { _ = try await mark(false, at, season: nil) }

    public func key(_ at: Episode?) -> String {
        at.map { "\(title.kind):\(title.id):\($0.season):\($0.number)" } ?? "\(title.kind):\(title.id)"
    }
}

/// The answer, or nothing when it failed. A lost sign-in still counts.
func quiet<Value>(_ ask: () async throws -> Value) async throws -> Value? {
    do { return try await ask() } catch let error as ApiError where !error.signedOut { return nil }
}

/// A title of the catalogue. Its sources come from our library, every media server and every addon.
public struct CatalogueBackend: TitleBackend {
    let client: Client
    public let title: TitleRef
    public let origin: Origin
    /// The episode `origin` is a version of.
    let opened: Episode?
    public var inCatalogue: Bool { true }

    public init(_ client: Client, _ title: TitleRef, origin: Origin = Origin(), opened: Episode? = nil) {
        (self.client, self.title, self.origin, self.opened) = (client, title, origin, opened)
    }

    private func isOwn(_ at: Episode?) -> Bool { title.isSeries ? at != nil && at == opened : true }

    public func meta() async throws -> JSON { try await client.meta(title) }
    public func extras() async throws -> JSON { try await client.extras(title) }
    public func filmSeries() async throws -> JSON { title.isSeries ? .null : try await client.filmSeries(title.id) }
    public func seasonRatings(_ season: Int) async throws -> JSON { try await client.seasonRatings(title.id, season) }
    public func watched() async throws -> Watched { Watched(try await client.watched(title)) }
    public func positions(_ season: Int?) async throws -> [JSON] { title.isSeries ? try await client.positions().items : [] }

    /// The title's own position, else the one the media server's version carries itself.
    public func position(_ at: Episode?) async throws -> JSON {
        let known = try await client.position(key(at))
        guard !known.isObject, isOwn(at), let own = origin.server, !own.item.isEmpty,
              let state = try await quiet({ try await client.serverState(own.library, own.item) }),
              !state["watched"].isTrue, let position = state["position"].double, position > 0 else { return known }
        if let version = own.version, let said = state["mediaSourceId"].text, said != version { return known }
        return ["position": .number(position), "duration": state["duration"], "updatedAt": state["updatedAt"], "mediaSourceId": state["mediaSourceId"]]
    }

    public func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched {
        Watched(try await client.mark(title, watched: watched, season: at?.season ?? season, episode: at?.number))
    }

    public func finish(_ at: Episode?, name: String, poster: String?) async throws { try await client.finish(key(at), name: name, poster: poster) }
    public func forget(_ at: Episode?, also keys: [String]) async throws { try await client.forget(Array(Set([key(at)] + keys)).sorted()) }

    public func starred() async throws -> Bool {
        try await client.starred().items.contains { $0["key"].string == "\(title.kind):\(title.id)" || $0["type"].string == title.kind && $0["id"].string == title.id }
    }

    public func star(_ wanted: Bool, name: String, poster: String?) async throws { try await client.star(title, name: name, poster: poster, wanted) }

    public func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question] {
        if title.isSeries && at == nil { return [] }
        let client = client, kind = title.kind
        let id = at.map { $0.videoId ?? "\(title.id):\($0.at.season):\($0.at.number)" } ?? title.id
        let own = isOwn(at?.at) ? origin.server : nil

        // The versions of the item the title was opened from are there even when its server did not match them to the title.
        let matched = { @Sendable (library: String, label: String) -> SourceSearch.Question in
            {
                var found: [JSON] = [], silent: String?
                do { found = try await client.serverMatches(library, kind, id, name: name) } catch let error as ApiError where !error.signedOut { silent = label }
                if let own, own.library == library, !own.item.isEmpty, !found.contains(where: { $0["remoteItem"]["itemId"].string == own.item }) {
                    do { found += try await client.serverSources(library, own.item) } catch let error as ApiError where !error.signedOut { silent = label }
                }
                return .init(sources: found, silent: found.isEmpty ? silent : nil)
            }
        }
        return [
            { .init(sources: try await client.localSources(kind, id)) },
            { .init(more: try await client.servers().filter { $0["enabled"].bool != false }.compactMap { one in
                one["id"].text.map { matched($0, [["jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"][one["provider"].words.lowercased()] ?? "", one["name"].words].joinedBy(" · ")) }
            }) },
            {
                .init(more: try await client.addonsWith(kind, id).enumerated().compactMap { order, one in
                    one["key"].text.map { key in
                        { .init(sources: try await client.addonSources(kind, id, addon: key).map { $0.with("_addonOrder", .number(Double(order))) }) }
                    }
                })
            },
        ]
    }

    public func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper? {
        if title.isSeries && at == nil { return nil }
        return PlayKeeper(client, .title(key(at), stableKey: source.stableKey, mediaSource: source.item?.version), server: source.item)
    }
}

/// One of our files that no catalogue knows.
public struct FileBackend: TitleBackend {
    let client: Client
    let path: String
    let card: Card?
    public var title: TitleRef { TitleRef("movie", "local:" + path) }
    public var origin: Origin { Origin(path: path) }
    public var inCatalogue: Bool { false }
    /// Nobody tells whether a single file has a star, so the page shows none.
    public var canStar: Bool { false }

    public init(_ client: Client, _ path: String, card: Card? = nil) { (self.client, self.path, self.card) = (client, path, card) }

    public static func name(_ path: String) -> String {
        (path.split(separator: "/").last.map(String.init) ?? path).replacing(#"\.(?:mkv|mp4|avi|m4v|mov|webm|ts|m2ts|wmv|flv|mpg|mpeg)$"#, with: "")
    }

    public func key(_ at: Episode?) -> String { "file:" + path }

    public func meta() async throws -> JSON {
        ["name": .string(card.map(\.name).flatMap { $0.isEmpty ? nil : $0 } ?? Self.name(path)), "releaseInfo": .string(card?.year ?? ""),
         "poster": .string(card?.poster ?? ""), "background": .string(card?.wide ?? "")]
    }
    public func extras() async throws -> JSON { .null }
    public func watched() async throws -> Watched { Watched(["enabled": false]) }
    public func positions(_ season: Int?) async throws -> [JSON] { [] }
    public func position(_ at: Episode?) async throws -> JSON { try await client.position("file:" + path) }
    public func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched { Watched(["enabled": false]) }
    public func finish(_ at: Episode?, name: String, poster: String?) async throws { try await client.finish(key(at), name: name, poster: poster) }
    public func forget(_ at: Episode?, also keys: [String]) async throws { try await client.forget(Array(Set([key(at)] + keys)).sorted()) }
    public func starred() async throws -> Bool { false }
    public func star(_ wanted: Bool, name: String, poster: String?) async throws {}

    public func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question] {
        let client = client, path = path
        return [{
            let found = try await client.fileSource(path)
            return .init(sources: [found.with("sourceId", found["id"].text == nil ? found["sourceId"] : found["id"]).with("kind", "library").with("playable", true).with("localPath", .string(path))])
        }]
    }

    public func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper? { PlayKeeper(client, .title("file:" + path, stableKey: nil, mediaSource: nil), server: nil) }
}

/// A folder of several unbound files, opened as one local title with its files listed.
struct LocalFolderBackend: TitleBackend {
    struct Entry: Sendable {
        let at: Episode
        let path: String
        let name: String
        let poster: String?
    }

    let client: Client
    let path: String
    let card: Card?
    let entries: [Entry]
    public var title: TitleRef { TitleRef("series", "local:" + path) }
    public var origin: Origin { Origin(path: path) }
    public var inCatalogue: Bool { false }
    public var canStar: Bool { false }

    init(_ client: Client, _ path: String, files: [JSON], card: Card?) {
        self.client = client
        self.path = path
        self.card = card
        var last: [Int: Int] = [:]
        entries = files.map { raw in
            let season = raw["season"].int ?? 1
            let episode = raw["episode"].int ?? (last[season, default: 0] + 1)
            last[season] = max(last[season, default: 0], episode)
            let file = raw["path"].words
            return Entry(at: Episode(season, episode), path: file,
                         name: raw["label"].text ?? (raw["name"].words.isEmpty ? FileBackend.name(file) : raw["name"].words),
                         poster: raw["wide"].text ?? raw["poster"].text)
        }
    }

    private func entry(_ at: Episode?) -> Entry? {
        at.flatMap { wanted in entries.first { $0.at == wanted } } ?? entries.first
    }

    public func meta() async throws -> JSON {
        let videos: [JSON] = entries.map { entry in
            ["season": .number(Double(entry.at.season)), "episode": .number(Double(entry.at.number)), "name": .string(entry.name),
             "thumbnail": .string(entry.poster ?? "")]
        }
        return ["name": .string(card?.name ?? FileBackend.name(path)), "poster": .string(card?.poster ?? ""),
                "background": .string(card?.wide ?? card?.poster ?? ""), "videos": .array(videos)]
    }
    public func extras() async throws -> JSON { .null }
    public func watched() async throws -> Watched { Watched(["enabled": false]) }
    public func positions(_ season: Int?) async throws -> [JSON] { [] }
    public func position(_ at: Episode?) async throws -> JSON { try await client.position(key(at)) }
    public func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched { Watched(["enabled": false]) }
    public func finish(_ at: Episode?, name: String, poster: String?) async throws { try await client.finish(key(at), name: name, poster: poster) }
    public func forget(_ at: Episode?, also keys: [String]) async throws { try await client.forget(Array(Set([key(at)] + keys)).sorted()) }
    public func starred() async throws -> Bool { false }
    public func star(_ wanted: Bool, name: String, poster: String?) async throws {}

    public func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question] {
        guard let entry = entry(at?.at) else { return [] }
        let client = client, path = entry.path
        return [{
            let found = try await client.fileSource(path)
            return .init(sources: [found.with("sourceId", found["id"].text == nil ? found["sourceId"] : found["id"]).with("kind", "library").with("playable", true).with("localPath", .string(path))])
        }]
    }

    public func key(_ at: Episode?) -> String { "file:" + (entry(at)?.path ?? path) }
    public func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper? { PlayKeeper(client, .title(key(at), stableKey: nil, mediaSource: nil), server: nil) }
}

/// What a card opens.
public struct Opened: Sendable {
    public let backend: any TitleBackend
    public let wanted: Episode?
    /// The season to begin with, when no episode was asked for.
    public let season: Int?
}

public enum Titles {
    /// Finds out what `way` leads to; nothing when there is no title behind it. `own` skips the catalogue, for a title it cannot answer for.
    public static func open(_ client: Client, _ way: Way, card: Card? = nil, own: Bool = false) async throws -> Opened? {
        switch way {
        case .title(let title, let episode, let origin):
            if own {
                if let server = origin.server, !server.item.isEmpty { return try await item(client, server, own: true) }
                return origin.path.map { Opened(backend: FileBackend(client, $0, card: card), wanted: nil, season: nil) }
            }
            return Opened(backend: CatalogueBackend(client, title, origin: origin, opened: episode), wanted: episode, season: nil)
        case .file(let path):
            return try await file(client, path, card: card, own: own, mayBeFolder: true)
        case .play(let path):
            return try await file(client, path, card: card, own: own, mayBeFolder: false)
        case .server(let server):
            return try await item(client, server, own: own)
        case .folder, .shelf, .list:
            return nil
        }
    }

    private static func file(_ client: Client, _ path: String, card: Card?, own: Bool, mayBeFolder: Bool) async throws -> Opened? {
        let info = own ? nil : try await quiet { try await client.titleOf(file: path) }
        if let info, [nil, "matched"].contains(info["match"].string),
           let title = TitleRef(["type": info["titleType"].text == nil ? info["type"] : info["titleType"], "id": info["titleId"].text == nil ? info["id"] : info["titleId"]]) {
            let wanted = title.isSeries ? Series.tail(info["videoId"].string ?? "") : nil
            return Opened(backend: CatalogueBackend(client, title, origin: Origin(path: path), opened: wanted), wanted: wanted, season: nil)
        }
        if !own, mayBeFolder, card?.isFolder == true, let page = try? await client.folder(path) {
            let items = page["items"].items
            let show = items.first?["kind"].string == "folder" && items.allSatisfy {
                $0["kind"].string == "folder" && $0["titleType"].string == "series"
            }
            if show, let files = await Folder(path).seriesFiles(client), !files.isEmpty {
                return Opened(backend: LocalFolderBackend(client, path, files: files, card: card), wanted: nil, season: nil)
            }
            if !show, let files = await Folder(path).files(client), !files.isEmpty {
                if files.count == 1, let file = files.first?["path"].text {
                    return Opened(backend: FileBackend(client, file, card: card), wanted: nil, season: nil)
                }
                return Opened(backend: LocalFolderBackend(client, path, files: files, card: card), wanted: nil, season: nil)
            }
        }
        return Opened(backend: FileBackend(client, path, card: card), wanted: nil, season: nil)
    }

    private static func item(_ client: Client, _ server: ServerItem, own: Bool) async throws -> Opened? {
        let item = try await client.serverItem(server.library, server.item)
        let kind = item["type"].string ?? ""
        guard ["movie", "series", "season", "episode"].contains(kind) else { return nil }
        var subject = item
        if ["season", "episode"].contains(kind) {
            guard let series = item["seriesId"].text else { return nil }
            subject = try await client.serverItem(server.library, series)
        }
        if !own, let id = ServerTitle.identity(subject), try await catalogueOpen(client) {
            let title = TitleRef(kind == "movie" ? "movie" : "series", id)
            var wanted = kind == "episode" ? Episode(item) : nil
            var origin = Origin(server: ServerItem(server.library, kind == "movie" || wanted != nil ? server.item : "", version: server.version))
            if kind == "series", let under = try await quiet({ try await client.serverResume() })?.first(where: {
                $0["libraryId"].string == server.library && TitleRef($0["identity"]) == title && Episode($0) != nil
            }) {
                // Unless the title has a newer one of its own.
                let own = try await quiet { try await client.positions() }?.items ?? []
                if !own.contains(where: { Series.episode(of: $0["key"].words, series: id) != nil && $0["updatedAt"].words >= under["updatedAt"].words }) {
                    wanted = Episode(under)
                    origin = Origin(server: ServerItem(under))
                }
            }
            return Opened(backend: CatalogueBackend(client, title, origin: origin, opened: wanted), wanted: wanted, season: kind == "season" ? item["season"].int : nil)
        }
        let view = ServerTitle(client, server.library, subject)
        try await view.load(opened: kind == "movie" || kind == "series" ? nil : item)
        return Opened(backend: ServerBackend(client: client, view: view, title: TitleRef(kind == "movie" ? "movie" : "series", subject["id"].words), library: server.library),
                      wanted: await view.wanted, season: await view.season)
    }

    private static func catalogueOpen(_ client: Client) async throws -> Bool {
        let me = try await quiet { try await client.me() } ?? .null
        return Account(me).seesCatalogue
    }
}
