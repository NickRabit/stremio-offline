import Foundation
import Observation

/// One catalogue of an addon.
public struct Catalogue: Identifiable, Hashable, Sendable {
    public let addon: String
    public let addonName: String
    public let kind: String
    public let own: String
    public let name: String
    public let genres: [String]
    public let needsGenre: Bool
    public let hasPages: Bool

    public var id: String { "\(addon):\(kind):\(own)" }

    /// Films and series; one that insists on anything but a genre cannot be browsed.
    init?(_ raw: JSON) {
        guard let kind = raw["type"].string, ["movie", "series"].contains(kind) else { return nil }
        let extras = raw["extra"].items
        if extras.contains(where: { $0["isRequired"].isTrue && $0["name"].string != "genre" }) { return nil }
        let genre = extras.first { $0["name"].string == "genre" }
        (addon, addonName, self.kind, own) = (raw["addonKey"].words, raw["addonName"].words, kind, raw["id"].words)
        name = raw["name"].text ?? raw["id"].words
        genres = genre?["options"].items.compactMap(\.text) ?? []
        needsGenre = genre?["isRequired"].isTrue ?? false
        hasPages = extras.contains { ($0["name"].string ?? $0.string) == "skip" }
    }

    /// An addon calls its films and its series the same, so the name says which it is.
    public func title(_ texts: Texts) -> String { "\(name) (\(texts("catalog_type_" + kind)))" }
    public func fullTitle(_ texts: Texts) -> String { "\(addonName) · \(title(texts))" }
}

/// The page of catalogues: one of them, perhaps narrowed to a genre.
@MainActor @Observable
public final class CatalogueModel {
    public private(set) var catalogues: [Catalogue] = []
    public private(set) var current: Catalogue?
    /// Nothing for every genre.
    public private(set) var genre: String?
    public private(set) var phase = CardGrid.Phase.loading
    public let grid: CardGrid

    private let client: Client
    private let texts: Texts
    private var wanted: String?

    public init(_ client: Client, _ texts: Texts) { (self.client, self.texts, grid) = (client, texts, CardGrid(repeats: true)) }

    public func load() async {
        phase = .loading
        do {
            catalogues = try await client.catalogues().compactMap(Catalogue.init)
            let requested = wanted
            wanted = nil
            phase = .ready
            if let requested {
                guard let found = catalogues.first(where: { $0.id == requested }) else {
                    current = nil
                    genre = nil
                    phase = .failed
                    grid.open { _ in throw ApiError(404, "missing") }
                    return
                }
                ask(found, found.needsGenre ? found.genres.first : nil)
            } else if let first = catalogues.first(where: { $0.id == current?.id }) ?? catalogues.first {
                ask(first, first.needsGenre ? first.genres.first : nil)
            } else {
                (current, genre) = (nil, nil)
                grid.open { _ in CardGrid.Page([]) }
            }
        } catch { phase = .failed }
    }

    /// Opens on the catalogue Show all named, now or once the list of them is here.
    public func open(addon: String, kind: String, id: String) {
        wanted = "\(addon):\(kind):\(id)"
        guard phase == .ready else {
            if phase == .failed { Task { await load() } }
            return
        }
        guard let found = catalogues.first(where: { $0.id == wanted }) else {
            current = nil
            genre = nil
            phase = .loading
            Task { await load() }
            return
        }
        wanted = nil
        ask(found, found.needsGenre ? found.genres.first : nil)
    }

    public func choose(_ catalogue: Catalogue) {
        guard catalogue.id != current?.id else { return }
        ask(catalogue, catalogue.needsGenre ? catalogue.genres.first : nil)
    }
    public func choose(genre: String?) {
        guard let current, genre != self.genre else { return }
        ask(current, genre)
    }
    /// The choices of the genre panel.
    public var genres: [String?] { [nil] + (current?.genres ?? []) }

    private func ask(_ catalogue: Catalogue, _ genre: String?) {
        (current, self.genre) = (catalogue, genre)
        let client = client, texts = texts
        grid.open { from in
            let skip = from.flatMap(Int.init) ?? 0, raws = try await client.catalogue(catalogue, genre: genre, skip: skip)
            return CardGrid.Page(raws.compactMap { Card(title: $0, kind: catalogue.kind, texts)?.plain }, next: catalogue.hasPages && !raws.isEmpty ? String(skip + raws.count) : nil)
        }
    }
}

/// Continue watching or Favourites.
@MainActor @Observable
public final class FeedModel {
    public enum Feed: String, Sendable { case resume, favorites }
    public enum Filter: String, CaseIterable, Sendable { case all, movies, series }

    public let feed: Feed
    public private(set) var filter = Filter.all
    public let grid: CardGrid
    private let client: Client
    private let texts: Texts

    public init(_ client: Client, _ feed: Feed, _ texts: Texts) {
        (self.client, self.feed, self.texts) = (client, feed, texts)
        grid = CardGrid(columns: feed == .resume ? 3 : 6)
    }

    public var title: String { texts(feed.rawValue + "_title") }
    public func label(_ filter: Filter) -> String { texts("\(feed.rawValue)_filter_\(filter.rawValue)") }
    public var emptyTitle: String { feed == .resume ? texts("resume_empty_\(filter.rawValue)_title") : "" }
    public var emptyText: String { texts("\(feed.rawValue)_empty_\(filter.rawValue)_text") }

    @discardableResult
    public func load() -> Task<Void, Never> {
        let client = client, texts = texts, feed = feed, filter = filter
        return grid.open { from in
            let skip = from.flatMap(Int.init) ?? 0, answer = try await client.feed(feed.rawValue, filter.rawValue, skip: skip)
            return CardGrid.Page(answer["items"].items.compactMap { feed == .resume ? Card($0, texts) : Card(favourite: $0, texts) },
                             next: Client.next(answer, skip), partial: answer["partial"].isTrue)
        }
    }

    public func choose(_ filter: Filter) {
        guard filter != self.filter else { return }
        self.filter = filter
        load()
    }

    /// A starred folder is checked when it is opened; Home cards keep their own destinations.
    public func destination(for card: Card) async -> Way? {
        guard feed == .favorites, case .folder(let folder)? = card.way else { return card.way }
        return await folder.favouriteWay(client)
    }
}

/// The account's lists and those others share with it.
@MainActor @Observable
public final class ListsModel {
    public private(set) var phase = CardGrid.Phase.loading
    public private(set) var own: [Card] = []
    public private(set) var shared: [Card] = []
    /// The server has nowhere to keep lists.
    public private(set) var stored = true

    private let client: Client
    private let texts: Texts
    private var turn = 0
    private let pause: @Sendable (Double) async throws -> Void
    public init(_ client: Client, _ texts: Texts, pause: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        (self.client, self.texts, self.pause) = (client, texts, pause)
    }

    public func load() async {
        let refreshing = phase == .ready && (!own.isEmpty || !shared.isEmpty)
        if !refreshing { phase = .loading }
        turn += 1
        let mine = turn
        do {
            let answer: JSON
            if refreshing {
                guard let found = try await again() else { return }
                answer = found
            } else {
                answer = try await client.lists()
            }
            guard mine == turn else { return }
            let found = answer["lists"].items.compactMap { raw in Card(list: raw, texts).map { (raw["own"].isTrue, $0) } }
            stored = answer["available"].bool != false
            (own, shared, phase) = (found.filter(\.0).map(\.1), found.filter { !$0.0 }.map(\.1), .ready)
        } catch is CancellationError {
        } catch {
            if mine == turn { phase = .failed }
        }
    }

    private func again() async throws -> JSON? {
        for wait in [0, 3, 10, 30] {
            if wait > 0 { try await pause(Double(wait)) }
            do {
                return try await client.lists()
            } catch is CancellationError {
                throw CancellationError()
            } catch let error as ApiError where [403, 404].contains(error.status) {
                throw error
            } catch {}
        }
        return nil
    }
}

/// The titles of one list.
@MainActor @Observable
public final class ListModel {
    public let id: String
    public private(set) var name: String
    public private(set) var count: Int?
    public private(set) var pinned = false
    public private(set) var linked = false
    /// Why the pin did not change.
    public private(set) var failure: String?
    public let grid = CardGrid()

    private let client: Client
    private let texts: Texts
    private var pinning = false

    public init(_ client: Client, _ id: String, name: String, _ texts: Texts) { (self.client, self.id, self.name, self.texts) = (client, id, name, texts) }

    @discardableResult
    public func load() -> Task<Void, Never> {
        let client = client, texts = texts, id = id
        return grid.open { [weak self] from in
            let skip = from.flatMap(Int.init) ?? 0, answer = try await client.list(id, skip: skip)
            await self?.take(answer["list"])
            return CardGrid.Page(answer["items"].items.compactMap { Card(listed: $0, texts)?.plain }, next: Client.next(answer, skip))
        }
    }

    private func take(_ list: JSON) {
        name = list["name"].text ?? name
        count = list["count"].int ?? count
        linked = list["source"].isObject
        if !pinning { pinned = list["pinned"].bool ?? pinned }
    }

    public func togglePin() async {
        guard !pinning else { return }
        (pinning, failure) = (true, nil)
        pinned.toggle()
        do { try await client.pin(list: id, pinned) } catch {
            pinned.toggle()
            failure = texts.failed(error, said: true)
        }
        pinning = false
    }
}
