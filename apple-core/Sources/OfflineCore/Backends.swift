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
    /// Marks the film or the episode as finished, so that it leaves Continue watching. `source` is the version Play is about.
    func finish(_ at: Episode?, _ source: Source?, name: String, poster: String?) async throws
    /// Takes the position away and the mark with it.
    func forget(_ at: Episode?, _ source: Source?, also keys: [String]) async throws
    func starred() async throws -> Bool
    func star(_ wanted: Bool, name: String, poster: String?) async throws
    func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question]
    /// The key a position is stored under.
    func key(_ at: Episode?) -> String
    /// The same for one version, where every version has a place of its own.
    func key(_ at: Episode?, _ source: Source?) -> String
    /// Under what a play of the title is remembered.
    func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper?
}

extension TitleBackend {
    public var canStar: Bool { true }
    public func filmSeries() async throws -> JSON { .null }
    public func seasonRatings(_ season: Int) async throws -> JSON { .null }

    public func finish(_ at: Episode?, _ source: Source?, name: String, poster: String?) async throws { _ = try await mark(true, at, season: nil) }
    public func forget(_ at: Episode?, _ source: Source?, also keys: [String]) async throws { _ = try await mark(false, at, season: nil) }
    public func key(_ at: Episode?, _ source: Source?) -> String { key(at) }

    public func key(_ at: Episode?) -> String {
        at.map { "\(title.kind):\(title.id):\($0.season):\($0.number)" } ?? "\(title.kind):\(title.id)"
    }
}

extension Client {
    /// Where a media server itself says that its version was left.
    func serverPlace(_ item: ServerItem) async throws -> JSON {
        let state = try await serverState(item.library, item.item)
        guard !state["watched"].isTrue, let position = state["position"].double, position > 0 else { return .null }
        // An older server does not say which version it was; then it belongs to none.
        if let version = item.version, state["mediaSourceId"].text != version { return .null }
        return ["position": .number(position), "duration": state["duration"], "updatedAt": state["updatedAt"], "mediaSourceId": state["mediaSourceId"]]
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
              let place = try await quiet({ try await client.serverPlace(own) }) else { return known }
        return place.isObject ? place : known
    }

    public func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched {
        Watched(try await client.mark(title, watched: watched, season: at?.season ?? season, episode: at?.number))
    }

    public func finish(_ at: Episode?, _ source: Source?, name: String, poster: String?) async throws { try await client.finish(key(at), name: name, poster: poster) }
    public func forget(_ at: Episode?, _ source: Source?, also keys: [String]) async throws { try await client.forget(Array(Set([key(at)] + keys)).sorted()) }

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
            {
                do {
                    let servers = try await client.servers().filter { $0["enabled"].bool != false }
                    return .init(more: servers.compactMap { one in
                        one["id"].text.map { matched($0, [["jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"][one["provider"].words.lowercased()] ?? "", one["name"].words].joinedBy(" · ")) }
                    })
                } catch let error as ApiError where !error.signedOut {
                    return .init(serversFailed: true, serversAway: error.isAway)
                }
            },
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
    /// What the library lists for it: the file, or the folder it is alone in.
    let listed: String
    public var title: TitleRef { TitleRef("movie", "local:" + path) }
    public var origin: Origin { Origin(path: path) }
    public var inCatalogue: Bool { false }

    public init(_ client: Client, _ path: String, card: Card? = nil, listed: String? = nil) {
        (self.client, self.path, self.card, self.listed) = (client, path, card, listed ?? path)
    }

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
    public func finish(_ at: Episode?, _ source: Source?, name: String, poster: String?) async throws { try await client.finish(key(at), name: name, poster: poster) }
    public func forget(_ at: Episode?, _ source: Source?, also keys: [String]) async throws { try await client.forget(Array(Set([key(at)] + keys)).sorted()) }
    public func starred() async throws -> Bool { try await client.hasStar(own: listed) }
    public func star(_ wanted: Bool, name: String, poster: String?) async throws { try await client.star(own: listed, wanted) }

    public func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question] {
        let client = client, path = path
        return [{ .init(sources: [try await Self.source(client, path)]) }]
    }

    static func source(_ client: Client, _ path: String) async throws -> JSON {
        let found = try await client.fileSource(path)
        return found.with("sourceId", found["id"].text == nil ? found["sourceId"] : found["id"]).with("kind", "library").with("playable", true).with("localPath", .string(path))
    }

    public func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper? { PlayKeeper(client, .title("file:" + path, stableKey: nil, mediaSource: nil), server: nil) }
}

/// Where the files of a folder were left.
final class FilePlaces: @unchecked Sendable {
    private let lock = NSLock()
    private var known: [String: JSON]

    init(_ files: [JSON]) {
        known = Dictionary(files.compactMap { one in one["progress"].isObject ? (one["path"].words, one["progress"]) : nil }, uniquingKeysWith: { one, _ in one })
    }

    subscript(path: String) -> JSON {
        get { lock.withLock { known[path] ?? .null } }
        set { lock.withLock { known[path] = newValue } }
    }
}

/// A folder of several unbound files: the episodes of a series, or the versions of one film when none of them has a number.
struct LocalFolderBackend: TitleBackend {
    struct Entry: Sendable {
        let at: Episode?
        /// The largest first.
        let copies: [String]
        let name: String
        let poster: String?
    }

    let client: Client
    let path: String
    let card: Card?
    let entries: [Entry]
    private let isSeries: Bool
    private let places: FilePlaces
    var title: TitleRef { TitleRef(isSeries ? "series" : "movie", "local:" + path) }
    var origin: Origin { Origin(path: isSeries ? path : file(nil)) }
    var inCatalogue: Bool { false }

    init(_ client: Client, _ path: String, files: [JSON], card: Card?) {
        self.client = client
        self.path = path
        self.card = card
        places = FilePlaces(files)
        let numbered = files.contains { $0["season"].int != nil || $0["episode"].int != nil }
        isSeries = numbered
        // A second copy of an episode is another source of it, not another episode.
        var order: [String] = [], groups: [String: [JSON]] = [:]
        for file in files {
            let key = !numbered ? "" : file["season"].int.flatMap { season in file["episode"].int.map { "\(season):\($0)" } } ?? file["path"].words
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(file)
        }
        var last: [Int: Int] = [:]
        entries = order.map { key in
            let copies = groups[key]!.sorted { ($0["size"].double ?? 0) > ($1["size"].double ?? 0) }, first = copies[0], file = first["path"].words
            let season = first["season"].int ?? 1, episode = first["episode"].int ?? (last[season, default: 0] + 1)
            last[season] = max(last[season, default: 0], episode)
            return Entry(at: numbered ? Episode(season, episode) : nil, copies: copies.map { $0["path"].words },
                         name: first["label"].text ?? (first["name"].words.isEmpty ? FileBackend.name(file) : first["name"].words),
                         poster: first["wide"].text ?? first["poster"].text)
        }
    }

    private func entry(_ at: Episode?) -> Entry? {
        at.flatMap { wanted in entries.first { $0.at == wanted } } ?? entries.first
    }

    /// The copy that was started stands for all of them, else the largest.
    private func file(_ at: Episode?) -> String {
        guard let entry = entry(at) else { return path }
        let started = entry.copies.filter { (places[$0]["position"].double ?? 0) > 0 }
        return started.max { places[$0]["updatedAt"].words < places[$1]["updatedAt"].words } ?? entry.copies[0]
    }
    private func place(_ at: Episode?) -> JSON {
        let file = file(at), known = places[file]
        guard known.isObject, let entry = entry(at) else { return .null }
        let each = Dictionary(entry.copies.map { ($0, places[$0]) }, uniquingKeysWith: { one, _ in one }).filter(\.value.isObject)
        return known.with("key", .string("file:" + file)).with(Sources.ownFile, .string(file)).with(Sources.ownFiles, .object(each))
    }

    /// The first episode that is not finished, or the last one.
    var first: Episode? {
        entries.first { entry in
            let place = places[file(entry.at)], length = place["duration"].double ?? 0
            return length <= 0 || (place["position"].double ?? 0) / length < 0.94
        }?.at ?? entries.last?.at
    }

    func meta() async throws -> JSON {
        let videos: [JSON] = entries.compactMap { entry in
            entry.at.map { ["season": .number(Double($0.season)), "episode": .number(Double($0.number)), "name": .string(entry.name), "thumbnail": .string(entry.poster ?? "")] }
        }
        return ["name": .string(card?.name ?? FileBackend.name(path)), "poster": .string(card?.poster ?? ""),
                "background": .string(card?.wide ?? card?.poster ?? ""), "videos": .array(videos)]
    }
    func extras() async throws -> JSON { .null }
    func watched() async throws -> Watched { Watched(try await client.watched(title)) }
    func positions(_ season: Int?) async throws -> [JSON] { isSeries ? entries.map { place($0.at) }.filter(\.isObject) : [] }
    func position(_ at: Episode?) async throws -> JSON {
        var failure: ApiError?
        for copy in entry(at)?.copies ?? [] {
            do { places[copy] = try await client.position("file:" + copy) } catch let error as ApiError where !error.signedOut { failure = error }
        }
        // One that did not answer keeps what is known of it and does not hide the others.
        let known = place(at)
        if !known.isObject, let failure { throw failure }
        return known
    }
    func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched {
        let episodes = entries.compactMap(\.at)
        return Watched(try await client.mark(title, watched: watched, season: at?.season ?? season, episode: at?.number, episodes: isSeries ? episodes : []))
    }
    func finish(_ at: Episode?, _ source: Source?, name: String, poster: String?) async throws { try await client.finish(key(at, source), name: name, poster: poster) }
    func forget(_ at: Episode?, _ source: Source?, also keys: [String]) async throws { try await client.forget(Array(Set([key(at, source)] + keys)).sorted()) }
    func starred() async throws -> Bool { try await client.hasStar(own: path) }
    func star(_ wanted: Bool, name: String, poster: String?) async throws { try await client.star(own: path, wanted) }

    func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question] {
        guard let entry = entry(at?.at) else { return [] }
        let client = client
        return [{
            var found: [JSON] = [], failure: ApiError?, silent: String?
            for start in stride(from: 0, to: entry.copies.count, by: 6) {
                let part = Array(entry.copies[start..<min(start + 6, entry.copies.count)])
                let answers = try await withThrowingTaskGroup(of: (Int, Result<JSON, ApiError>).self) { group in
                    for (index, path) in part.enumerated() {
                        group.addTask {
                            do { return (index, .success(try await FileBackend.source(client, path))) } catch let error as ApiError where !error.signedOut { return (index, .failure(error)) }
                        }
                    }
                    return try await group.reduce(into: []) { $0.append($1) }.sorted { $0.0 < $1.0 }.map(\.1)
                }
                // One that has gone since the folder was read does not take the others along.
                for (path, answer) in zip(part, answers) {
                    switch answer {
                    case .success(let one): found.append(one)
                    case .failure(let error): (failure, silent) = (error, error.status == 404 ? silent : FileBackend.name(path))
                    }
                }
            }
            if found.isEmpty, let failure { throw failure }
            return .init(sources: found, silent: silent)
        }]
    }

    func key(_ at: Episode?) -> String { "file:" + file(at) }
    func key(_ at: Episode?, _ source: Source?) -> String { source?.path.map { "file:" + $0 } ?? key(at) }
    func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper? {
        PlayKeeper(client, .title(key(at, source), stableKey: nil, mediaSource: nil), server: nil)
    }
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
                return folder(LocalFolderBackend(client, path, files: files, card: card))
            }
            if !show, let files = await Folder(path).files(client), !files.isEmpty {
                if files.count == 1, let file = files.first?["path"].text {
                    return Opened(backend: FileBackend(client, file, card: card, listed: path), wanted: nil, season: nil)
                }
                return folder(LocalFolderBackend(client, path, files: files, card: card))
            }
        }
        return Opened(backend: FileBackend(client, path, card: card), wanted: nil, season: nil)
    }

    private static func folder(_ backend: LocalFolderBackend) -> Opened { Opened(backend: backend, wanted: backend.first, season: nil) }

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
