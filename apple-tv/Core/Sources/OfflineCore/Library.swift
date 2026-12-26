import Foundation
import Observation

/// A folder of our own library.
public struct Folder: Hashable, Sendable {
    public let path: String
    /// The names on the way here; the last one is its own.
    public let trail: [String]
    /// A series of films shown as one card, by its id.
    public let group: String?
    public let library: String?

    public init(_ path: String, trail: [String] = [], group: String? = nil, library: String? = nil) {
        (self.path, self.group, self.library) = (path, group, library)
        self.trail = trail.isEmpty ? [path.split(separator: "/").last.map(String.init) ?? path] : trail
    }
    public var name: String { trail.last ?? "" }
    /// The library list itself has nothing to play at random.
    public var shuffles: Bool { !path.isEmpty && group == nil }

    /// Where Search looks when it is opened from here; nothing for every library.
    public var searchPlace: JSON? {
        let first = path.split(separator: "/").first.map(String.init) ?? ""
        guard let own = library ?? (first.hasPrefix("lib_") ? first : nil) else { return nil }
        let inner = first == own ? String(path.dropFirst(own.count + 1)) : path
        return inner.isEmpty ? ["libraryId": .string(own)] : ["libraryId": .string(own), "path": .string(inner)]
    }
}

/// A library of Jellyfin, Emby or Plex, or a folder in it.
public struct Shelf: Hashable, Sendable {
    public let library: String
    public let trail: [String]
    public let parent: String?
    /// "titles" lists everything there is, "folders" goes in as on the server.
    public let mode: String
    /// Whether its cards may borrow pictures from what is inside.
    public let borrows: Bool

    init(_ raw: JSON) {
        (library, trail, parent, borrows) = (raw["id"].words, [raw["name"].words], nil, raw["mosaic"].isTrue)
        let chosen = raw["browseMode"].string ?? ""
        mode = raw["provider"].string == "plex" ? "titles" : ["folders", "titles"].contains(chosen) ? chosen : raw["type"].string == "mixed" ? "folders" : "titles"
    }

    private init(_ above: Shelf, _ parent: String, _ name: String) { (library, trail, self.parent, mode, borrows) = (above.library, above.trail + [name], parent, "folders", above.borrows) }
    func inside(_ parent: String, _ name: String) -> Shelf { Shelf(self, parent, name) }
    public var name: String { trail.last ?? "" }
    public var searchPlace: JSON { parent.map { ["libraryId": .string(library), "parentId": .string($0)] } ?? ["libraryId": .string(library)] }
}

enum Pictures {
    /// The composed picture of a folder in the shape of a poster.
    static func mosaic(_ address: String?) -> String? {
        guard let address else { return nil }
        let parts = address.split(separator: "?", maxSplits: 1), asked = parts.count > 1 ? parts[1].split(separator: "&").filter { !$0.hasPrefix("shape=") && $0 != "shape" } : []
        return parts[0] + "?" + (asked + ["shape=poster"]).joined(separator: "&")
    }

    static func poster(_ raw: JSON) -> String? { mosaic(raw["mosaic"].text) ?? raw["poster"].text ?? raw["wide"].text ?? raw["posters"].items.first?.text }
}

extension Folder {
    /// What the folder leads to when a single file is all it holds.
    public func onlyFile(_ client: Client) async -> Way? {
        guard !path.isEmpty, group == nil, let answer = try? await client.folder(path), let one = answer["items"].items.first,
              answer["items"].items.count == 1, one["kind"].string == "file", let file = one["path"].text else { return nil }
        return .file(file)
    }
}

extension Way {
    /// Another level of a library, not a title.
    public var isLevel: Bool {
        switch self {
        case .folder, .shelf: true
        default: false
        }
    }
}

/// Every library the account sees, as wide tiles.
@MainActor @Observable
public final class LibraryModel {
    public enum Filter: CaseIterable, Sendable { case all, files, servers }
    public private(set) var phase = CardGrid.Phase.loading
    public private(set) var filter = Filter.all
    public private(set) var files: [Card] = []
    public private(set) var servers: [Card] = []
    /// Some library is on a disk that is away; it comes back by itself, so the page keeps asking.
    public private(set) var away = false

    private static let providers = ["jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"]
    private let client: Client
    private let texts: Texts
    private let isChild: Bool

    public init(_ client: Client, _ account: Account, _ texts: Texts) { (self.client, isChild, self.texts) = (client, account.isChild, texts) }

    public var cards: [Card] { (filter == .servers ? [] : files) + (filter == .files ? [] : servers) }
    public func label(_ filter: Filter) -> String { texts([.all: "media_server_filter_all", .files: "media_server_tab_files", .servers: "media_server_tab_servers"][filter]!) }
    public var emptyText: String { texts(filter == .servers ? "media_server_empty_shared" : isChild ? "library_child_empty_text" : "tv_library_empty") }
    public func choose(_ filter: Filter) { self.filter = filter }

    /// Reads both halves; one that fails leaves the other alone.
    public func load() async {
        if phase != .ready { phase = .loading }
        async let own = readFiles()
        async let theirs = client.servers()
        var failed = 0
        do { files = try await own } catch { failed += 1 }
        do {
            let known = Dictionary(servers.filter(\.borrowed).map { ($0.id, $0.poster) }, uniquingKeysWith: { $1 })
            servers = try await theirs.filter { $0["enabled"].bool != false }.sorted { ($0["order"].double ?? 0) < ($1["order"].double ?? 0) }.map { raw in
                var card = Card(id: "server:" + raw["id"].words, kind: "library", name: raw["name"].words, caption: Self.providers[raw["provider"].words] ?? "", poster: raw["poster"].text, way: .shelf(Shelf(raw)))
                card.isFolder = true
                if card.poster == nil, let picture = known[card.id] { card.lend(picture) }
                return card
            }
        } catch { failed += 1 }
        if failed == 2, cards.isEmpty { phase = .failed; return }
        phase = .ready
        for card in servers where card.poster == nil {
            guard case .shelf(let shelf)? = card.way, shelf.borrows, let picture = await Self.borrow(client, shelf.library, nil) else { continue }
            if let at = servers.firstIndex(where: { $0.id == card.id }) { servers[at].lend(picture) }
        }
    }

    static func borrow(_ client: Client, _ library: String, _ parent: String?) async -> String? {
        guard let found = try? await client.shelfPosters(library, parent: parent) else { return nil }
        return Pictures.mosaic(found["mosaic"].text) ?? found["posters"].items.first?.text
    }

    private func readFiles() async throws -> [Card] {
        async let named = quiet { try await client.libraries() }
        let answer = try await client.folder(""), items = answer["items"].items, listed = items.filter { $0["kind"].string == "library" }
        let known = (try await named ?? []).filter { $0["enabled"].bool != false }
        if !listed.isEmpty {
            away = listed.contains { $0["unreachable"].isTrue }
            return listed.filter { $0["enabled"].bool != false }.map { tile($0["name"].text ?? $0["label"].words, $0["fileCount"].int ?? 0, $0["unreachable"].isTrue, Pictures.poster($0), $0["path"].words, $0["libraryId"].text) }
        }
        // One library alone answers with what is in it; it gets a tile all the same.
        let only = known.count == 1 ? known[0] : .null
        away = answer["unreachable"].isTrue || only["unreachable"].isTrue
        if items.isEmpty, only.isNull { return [] }
        let count = items.reduce(0) { $0 + ($1["kind"].string == "folder" ? $1["fileCount"].int ?? 0 : 1) }
        return [tile(only["name"].text ?? texts("tv_library_title"), only["files"].int ?? count, away, items.lazy.compactMap(Pictures.poster).first, "", only["id"].text)]
    }

    private func tile(_ name: String, _ files: Int, _ away: Bool, _ poster: String?, _ path: String, _ library: String?) -> Card {
        var card = Card(id: "files:" + path, kind: "library", name: name, caption: away ? texts("library_unreachable") : texts("tv_library_files", files), poster: poster,
                        way: .folder(Folder(path, trail: [name], library: library)))
        (card.count, card.isFolder) = (away ? nil : files, true)
        return card
    }
}

/// The inside of one of our libraries.
@MainActor @Observable
public final class FolderModel {
    public let folder: Folder
    public let grid: CardGrid
    private let client: Client
    private let texts: Texts
    private let isChild: Bool

    public init(_ client: Client, _ folder: Folder, _ account: Account, _ texts: Texts, pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        (self.client, self.folder, isChild, self.texts, grid) = (client, folder, account.isChild, texts, CardGrid(pause: pause))
    }

    public var emptyText: String { texts(grid.unreachable ? "library_unreachable_title" : isChild ? "library_child_empty_text" : "tv_library_empty") }

    @discardableResult
    public func load() -> Task<Void, Never> {
        let client = client, texts = texts, folder = folder, titles = FileTitles(client)
        return grid.open { from in
            let skip = from.flatMap(Int.init) ?? 0, answer = try await client.folder(folder.path, group: folder.group, skip: skip)
            var cards: [Card] = []
            for raw in answer["items"].items {
                if let card = await Card(file: raw, in: folder, titles, texts) { cards.append(card) }
            }
            return CardGrid.Page(cards, next: Client.next(answer, skip), unreachable: answer["unreachable"].isTrue, pending: skip == 0 && answer["pending"].isTrue)
        }
    }
}

/// Which title a folder belongs to, asked once for each.
actor FileTitles {
    private let client: Client
    private var known: [String: TitleRef?] = [:]
    init(_ client: Client) { self.client = client }

    static func given(_ raw: JSON) -> TitleRef? {
        guard [nil, "matched"].contains(raw["match"].string) else { return nil }
        let kind = raw["titleType"].text ?? raw["type"].text ?? "", id = raw["titleId"].isNull ? raw["id"].words : raw["titleId"].words
        return ["movie", "series"].contains(kind) && !id.trimmed.isEmpty ? TitleRef(kind, id.trimmed) : nil
    }

    func title(of path: String) async -> TitleRef? {
        if path.isEmpty { return nil }
        if let same = known[path] { return same }
        guard let answer = try? await client.titleOf(file: path) else { return nil }
        known[path] = .some(Self.given(answer))
        return Self.given(answer)
    }
}

extension Card {
    private static let video = #"(?i)\.(?:mkv|mp4|avi|m4v|mov|webm|ts|m2ts|wmv|flv|mpg|mpeg)$"#

    /// A folder, a file or a series of films in one of our folders.
    init?(file raw: JSON, in folder: Folder, _ titles: FileTitles, _ texts: Texts) async {
        guard let kind = raw["kind"].string, ["folder", "file", "series"].contains(kind), let path = raw["path"].text else { return nil }
        let matched = [nil, "matched"].contains(raw["match"].string), said = raw["label"].text ?? raw["name"].words
        let name = (matched ? raw["catalogName"].text : nil) ?? said.replacingOccurrences(of: Self.video, with: "", options: .regularExpression)
        let year = raw["year"].words, files = texts("tv_library_files", raw["fileCount"].int ?? raw["filmCount"].int ?? 0)
        let inside = Folder(path, trail: folder.trail + [name], library: folder.library)
        var way: Way, caption: String
        switch kind {
        case "series":
            guard case let id = raw["seriesId"].words, !id.isEmpty else { return nil }
            // Its own path names no folder: the films are in this one.
            (way, caption) = (.folder(Folder(folder.path, trail: folder.trail + [name], group: id, library: folder.library)), files)
            self.init(id: "series:" + id, kind: kind, name: name, caption: caption, poster: raw["posters"].items.first?.text, way: way)
        case "folder":
            (way, caption) = (.folder(inside), [year, files].joinedBy(" · "))
            if matched, let type = raw["titleType"].text ?? raw["type"].text, ["movie", "series"].contains(type) {
                var title = FileTitles.given(raw)
                if title == nil { title = await titles.title(of: path) }
                // A season has the title of its show; that one leads to its files.
                var isSeason = false
                if let title, title.isSeries { isSeason = await titles.title(of: folder.path) == title }
                if let title, !isSeason { way = .title(title, nil, Origin()) }
            }
            self.init(id: path, kind: kind, name: name, caption: caption, poster: Pictures.poster(raw), way: way)
        default:
            let title = FileTitles.given(raw), code = Episode(raw)?.code ?? ""
            way = title?.kind == "movie" ? .title(title!, nil, Origin(path: path)) : .file(path)
            self.init(id: path, kind: kind, name: name, caption: year.isEmpty ? code : year, poster: Pictures.poster(raw), way: way)
            if let position = raw["progress"]["position"].double, let length = raw["progress"]["duration"].double, length > 0, position > 0 {
                progress = min(1, position / length)
                seen = position / length >= 0.94
            }
        }
        isFolder = kind != "file"
    }

    /// A file held in a folder stands for the folder, which is what plays at random.
    public func standing(for folder: Folder) -> Card { Card(id: id, kind: "folder", name: folder.name, way: .folder(folder)) }

    /// Something from a library of a media server.
    init?(shelved raw: JSON, on shelf: Shelf) {
        guard let kind = raw["type"].string, ["movie", "series", "season", "episode", "folder"].contains(kind), case let id = raw["id"].words, !id.isEmpty else { return nil }
        let name = raw["name"].words
        self.init(id: id, kind: kind, name: name, caption: kind == "episode" ? Episode(raw)?.code ?? raw["year"].words : raw["year"].words, poster: raw["poster"].text ?? raw["wide"].text,
                  way: kind == "folder" ? .shelf(shelf.inside(id, name)) : .server(ServerItem(shelf.library, id)))
        isFolder = kind == "folder"
    }
}

/// The inside of a library of a media server.
@MainActor @Observable
public final class ShelfModel {
    /// Nothing for everything.
    public static let kinds: [String?] = [nil, "movie", "series"]
    public let shelf: Shelf
    public private(set) var kind: String?
    public let grid = CardGrid()
    private let client: Client
    private let texts: Texts

    public init(_ client: Client, _ shelf: Shelf, _ texts: Texts) { (self.client, self.shelf, self.texts) = (client, shelf, texts) }

    public func label(_ kind: String?) -> String { texts(kind == nil ? "catalog_all_genres" : kind == "movie" ? "media_server_filter_movies" : "media_server_filter_series") }
    public func choose(_ kind: String?) {
        guard kind != self.kind else { return }
        self.kind = kind
        load()
    }

    @discardableResult
    public func load() -> Task<Void, Never> {
        let client = client, shelf = shelf, kind = kind
        return grid.open { [weak self] from in
            let answer: JSON
            do { answer = try await client.shelf(shelf.library, mode: shelf.mode, parent: shelf.parent, cursor: from, kind: kind) } catch let error as ApiError where error.status == 409 && from != nil {
                // The server's connection changed; what is already shown is left out.
                answer = try await client.shelf(shelf.library, mode: shelf.mode, parent: shelf.parent, cursor: nil, kind: kind)
            }
            let cards = Self.offered(answer["items"].items, shelf.mode, kind).compactMap { Card(shelved: $0, on: shelf) }, next = answer["cursor"].text
            if shelf.borrows { Task { await self?.borrow(cards) } }
            return CardGrid.Page(cards, next: next == from ? nil : next)
        }
    }

    /// Folders stay whatever the filter is; a list of titles has no episodes or seasons.
    nonisolated static func offered(_ items: [JSON], _ mode: String, _ kind: String?) -> [JSON] {
        if mode == "titles" { return items.filter { !["episode", "season"].contains($0["type"].string) } }
        guard let kind else { return items }
        let kept = kind == "movie" ? ["folder", "movie"] : ["folder", "series", "season", "episode"]
        return items.filter { kept.contains($0["type"].string ?? "") }
    }

    private func borrow(_ cards: [Card]) async {
        for card in cards where card.poster == nil && ["folder", "series"].contains(card.kind) {
            if let picture = await LibraryModel.borrow(client, shelf.library, card.id) { grid.lend(picture, to: card.id) }
        }
    }
}
