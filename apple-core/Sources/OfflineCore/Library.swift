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
        mode = ["folders", "titles"].contains(chosen) ? chosen : raw["provider"].string == "plex" ? "titles" : raw["type"].string == "mixed" ? "folders" : "titles"
    }

    private init(_ above: Shelf, _ parent: String, _ name: String) { (library, trail, self.parent, mode, borrows) = (above.library, above.trail + [name], parent, "folders", above.borrows) }
    func inside(_ parent: String, _ name: String) -> Shelf { Shelf(self, parent, name) }
    public var name: String { trail.last ?? "" }
    public var searchPlace: JSON { parent.map { ["libraryId": .string(library), "parentId": .string($0)] } ?? ["libraryId": .string(library)] }
}

enum Pictures {
    struct Preview: Sendable {
        let mosaic: String?
        let posters: [String]
    }

    /// The composed picture of a folder in the shape of a poster.
    static func mosaic(_ address: String?) -> String? {
        guard let address else { return nil }
        let parts = address.split(separator: "?", maxSplits: 1), asked = parts.count > 1 ? parts[1].split(separator: "&").filter { !$0.hasPrefix("shape=") && $0 != "shape" } : []
        return parts[0] + "?" + (asked + ["shape=poster"]).joined(separator: "&")
    }

    static func poster(_ raw: JSON) -> String? { mosaic(raw["mosaic"].text) ?? raw["poster"].text ?? raw["wide"].text ?? raw["posters"].items.first?.text }

    static func preview(_ raw: JSON) -> Preview? {
        let preview = Preview(mosaic: mosaic(raw["mosaic"].text), posters: raw["posters"].items.compactMap(\.text))
        return preview.mosaic == nil && preview.posters.isEmpty ? nil : preview
    }
}

extension Folder {
    /// What the folder leads to when files are all it holds.
    public func onlyFile(_ client: Client) async -> Way? {
        guard !path.isEmpty, group == nil, let answer = try? await client.folder(path) else { return nil }
        let items = answer["items"].items
        guard !items.isEmpty, items.allSatisfy({ $0["kind"].string == "file" }) else { return nil }
        if items.count == 1 {
            guard let file = items[0]["path"].text else { return nil }
            return .file(file)
        }
        return .file(path)
    }

    /// What a starred folder opens: its own detail for a one-title or series folder, otherwise its Library level.
    public func favouriteWay(_ client: Client) async -> Way {
        guard !path.isEmpty, group == nil, let answer = try? await client.folder(path) else { return .folder(self) }
        let items = answer["items"].items
        let show = items.first?["kind"].string == "folder" && items.allSatisfy {
            $0["kind"].string == "folder" && $0["titleType"].string == "series"
        }
        if show, let files = await seriesFiles(client), !files.isEmpty { return .file(path) }
        let files = items.filter { $0["kind"].string == "file" }
        return !files.isEmpty && files.count == items.count ? .file(path) : .folder(self)
    }

    /// Every video below a show folder, by the same depth and page limits as the TV.
    func seriesFiles(_ client: Client, depth: Int = 0) async -> [JSON]? {
        var found: [JSON] = [], skip = 0
        while true {
            guard let page = try? await client.folder(path, skip: skip) else { return nil }
            let items = page["items"].items
            for item in items {
                if item["kind"].string == "file" { found.append(item) }
                else if item["kind"].string == "folder", depth < 3 {
                    guard let nested = await Folder(item["path"].words).seriesFiles(client, depth: depth + 1) else { return nil }
                    found += nested
                }
            }
            skip += items.count
            let total = page["total"].int ?? skip
            if items.isEmpty || skip >= total || found.count >= 4000 { break }
        }
        return found
    }

    func files(_ client: Client) async -> [JSON]? {
        var found: [JSON] = [], skip = 0
        while true {
            guard let page = try? await client.folder(path, skip: skip) else { return nil }
            let items = page["items"].items
            guard items.allSatisfy({ $0["kind"].string == "file" }) else { return nil }
            found += items
            skip += items.count
            let total = page["total"].int ?? skip
            if items.isEmpty || skip >= total { break }
        }
        return found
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
    public enum Filter: CaseIterable, Hashable, Sendable { case all, files, servers }
    public private(set) var phase = CardGrid.Phase.loading
    public private(set) var filter = Filter.all
    public private(set) var files: [Card] = []
    public private(set) var servers: [Card] = []
    /// Some library is on a disk that is away; it comes back by itself, so the page keeps asking.
    public private(set) var away = false
    /// The media servers did not answer.
    public private(set) var serversFailed = false

    private static let providers = ["jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"]
    private let client: Client
    private let texts: Texts
    private let isChild: Bool
    private var turn = 0
    private var localAnswered = false

    public init(_ client: Client, _ account: Account, _ texts: Texts) { (self.client, isChild, self.texts) = (client, account.isChild, texts) }

    public var cards: [Card] { (filter == .servers ? [] : files) + (filter == .files ? [] : servers) }
    public func label(_ filter: Filter) -> String { texts([.all: "media_server_filter_all", .files: "media_server_tab_files", .servers: "media_server_tab_servers"][filter]!) }
    public var emptyText: String { texts(filter == .servers ? "media_server_empty_shared" : isChild ? "library_child_empty_text" : "tv_library_empty") }
    public func choose(_ filter: Filter) { self.filter = filter }

    /// Reads both halves; one that fails leaves the other alone.
    public func load() async {
        let initial = phase != .ready
        if initial {
            phase = .loading
            localAnswered = false
            serversFailed = false
        }
        turn += 1
        let mine = turn
        let own = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let found = try await self.readFiles()
                guard mine == self.turn else { return }
                self.localAnswered = true
                self.files = found.cards
                self.away = found.away
                self.phase = .ready
            } catch {
                guard mine == self.turn else { return }
                self.localAnswered = true
                if initial { self.phase = self.servers.isEmpty ? .failed : .ready }
            }
        }
        let theirs = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                let found = try await self.readServers()
                guard mine == self.turn else { return }
                self.servers = found
                self.serversFailed = false
                if !initial || self.localAnswered { self.phase = .ready }
                await self.borrow(mine)
            } catch {
                guard mine == self.turn else { return }
                self.serversFailed = true
                if initial, self.localAnswered, self.files.isEmpty, self.servers.isEmpty { self.phase = .failed }
            }
        }
        await own.value
        await theirs.value
    }

    static func borrow(_ client: Client, _ library: String, _ parent: String?, children: Bool = false) async -> Pictures.Preview? {
        guard let found = try? await client.shelfPosters(library, parent: parent, children: children) else { return nil }
        return Pictures.preview(found)
    }

    private func readServers() async throws -> [Card] {
        let known = Dictionary(servers.filter(\.borrowed).map { ($0.id, $0.poster) }, uniquingKeysWith: { $1 })
        return try await client.servers().filter { $0["enabled"].bool != false }.sorted { ($0["order"].double ?? 0) < ($1["order"].double ?? 0) }.map { raw in
            var card = Card(id: "server:" + raw["id"].words, kind: "library", name: raw["name"].words,
                            caption: [Self.providers[raw["provider"].words] ?? "", texts("media_server_read_only")].joinedBy(" · "), poster: raw["poster"].text, way: .shelf(Shelf(raw)))
            card.wide = raw["wide"].text ?? card.wide
            card.isFolder = true
            if card.poster == nil, let picture = known[card.id] { card.lend(picture) }
            return card
        }
    }

    private func borrow(_ mine: Int) async {
        for card in servers {
            guard case .shelf(let shelf)? = card.way, shelf.borrows, let preview = await Self.borrow(client, shelf.library, nil, children: true) else { continue }
            guard mine == turn, let at = servers.firstIndex(where: { $0.id == card.id }) else { return }
            servers[at].lend(preview)
        }
    }

    private func readFiles() async throws -> (cards: [Card], away: Bool) {
        async let named = quiet { try await client.libraries() }
        let answer = try await client.folder(""), items = answer["items"].items, listed = items.filter { $0["kind"].string == "library" }
        let known = (try await named ?? []).filter { $0["enabled"].bool != false }
        if !listed.isEmpty {
            let away = listed.contains { $0["unreachable"].isTrue }
            return (listed.filter { $0["enabled"].bool != false }.map { tile($0["name"].text ?? $0["label"].words, $0["fileCount"].int ?? 0, $0["unreachable"].isTrue, Pictures.poster($0), $0["path"].words, $0["libraryId"].text) }, away)
        }
        // One library alone answers with what is in it; it gets a tile all the same.
        let only = known.count == 1 ? known[0] : .null
        let away = answer["unreachable"].isTrue || only["unreachable"].isTrue
        if items.isEmpty, only.isNull { return ([], away) }
        let count = items.reduce(0) { $0 + ($1["kind"].string == "folder" ? $1["fileCount"].int ?? 0 : 1) }
        return ([tile(only["name"].text ?? texts("tv_library_title"), only["files"].int ?? count, away, items.lazy.compactMap(Pictures.poster).first, "", only["id"].text)], away)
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
        if let background = raw["wide"].text ?? raw["poster"].text { wide = background }
    }

    /// What plays at random when this one is held: a folder its own films, even when OK opens the title it was matched to,
    /// and a file those around it.
    public func random(in folder: Folder) -> Card {
        if isFolder, Shuffle.Place(way) != nil { return self }
        guard kind == "folder" else { return standing(for: folder) }
        return Card(id: id, kind: kind, name: name, way: .folder(Folder(id, trail: folder.trail + [name], library: folder.library)))
    }

    private func standing(for folder: Folder) -> Card { Card(id: id, kind: "folder", name: folder.name, way: .folder(folder)) }

    /// Something from a library of a media server.
    init?(shelved raw: JSON, on shelf: Shelf, _ texts: Texts) {
        guard let kind = raw["type"].string, ["movie", "series", "season", "episode", "folder"].contains(kind), case let id = raw["id"].words, !id.isEmpty else { return nil }
        let name = raw["name"].words
        let container = kind == "folder" || kind == "season"
        self.init(id: id, kind: kind, name: name, caption: kind == "episode" ? Episode(raw)?.code ?? raw["year"].words : raw["year"].words, poster: raw["poster"].text ?? raw["wide"].text,
                  way: container ? .shelf(shelf.inside(id, name)) : .server(ServerItem(shelf.library, id)))
        wide = raw["wide"].text ?? raw["poster"].text ?? wide
        isFolder = container
        if container { caption = texts("media_server_read_only") }
    }
}

/// The inside of a library of a media server.
@MainActor @Observable
public final class ShelfModel {
    /// Nothing for everything.
    public static let kinds: [String?] = [nil, "movie", "series"]
    public let shelf: Shelf
    public private(set) var kind: String?
    public let grid = CardGrid(loadMoreCard: true)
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
        let client = client, shelf = shelf, kind = kind, texts = texts
        return grid.open { [weak self] from in
            let answer = try await client.shelf(shelf.library, mode: shelf.mode, parent: shelf.parent, cursor: from, kind: kind)
            let cards = Self.offered(answer["items"].items, shelf.mode, kind).compactMap { Card(shelved: $0, on: shelf, texts) }, next = answer["cursor"].text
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
        for card in cards where card.poster == nil && (card.kind == "folder" || card.kind == "series") {
            if let picture = await LibraryModel.borrow(client, shelf.library, card.id) { grid.lend(picture, to: card.id) }
        }
    }
}
