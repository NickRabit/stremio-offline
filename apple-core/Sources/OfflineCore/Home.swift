import Foundation
import Observation

/// Home: the account's rows and the description of the card in focus.
@MainActor @Observable
public final class HomeModel {
    public enum Phase: Equatable { case loading, ready, empty, failed(String) }
    /// The page with everything a row shows a part of.
    public enum Whole: Hashable, Sendable { case catalogue(addon: String, kind: String, id: String), section(Account.Section) }

    public struct Row: Identifiable, Equatable {
        public enum State: Sendable { case waiting, loading, ready, failed }
        public let id: String
        public internal(set) var name: String
        public internal(set) var title = ""
        public internal(set) var state: State
        public internal(set) var cards: [Card] = []
        public internal(set) var hasMore = false
        /// The addon had no time to answer; there may be more.
        public internal(set) var partial = false
        /// The cards are from before a refresh that failed.
        var stale = false
        var tries = 0
        var claim = 0

        public var isCatalogue: Bool { id.hasPrefix("catalog:") }
        /// Every card of Continue watching is wide, whatever its kind.
        public func isWide(_ card: Card) -> Bool { id == "resume" || card.isWide }

        var isDrawn: Bool {
            if id == "because" { return !cards.isEmpty }
            return state != .ready || partial || !cards.isEmpty
        }
    }

    /// Catalogues are asked for when the focus comes this near; the first ones at once.
    static let near = 3, firstCatalogues = 2, partialTries = 3
    public nonisolated static let rest: Duration = .milliseconds(300)
    static let partialWait: Duration = .milliseconds(2500)
    static let refreshWaits: [Duration] = [.seconds(3), .seconds(10), .seconds(30)]
    private static let names = ["resume": "home_continue", "favorites": "home_favorites", "tonight": "home_tonight", "because": "home_because_row",
                                "episodes": "home_new_episodes", "completed": "home_ready_to_play", "recent": "home_recent"]

    public private(set) var phase = Phase.loading
    private var slots: [Row] = []
    /// What the catalogue says about the card in focus, once it does.
    public private(set) var about: JSON = .null
    public private(set) var aboutLoading = false

    private let client: Client
    private let texts: Texts
    private let account: Account
    private let pause: @Sendable (Duration) async throws -> Void
    private var tasks: [Task<Void, Never>] = []
    private var loading: Task<Void, Never>?
    private var describing: Task<Void, Never>?
    private var described: TitleRef?
    private var known: [TitleRef: JSON] = [:]
    private var claims = 0

    public init(_ client: Client, _ account: Account, _ texts: Texts, pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        (self.client, self.account, self.texts, self.pause) = (client, account, texts, pause)
    }

    /// The rows the page draws, in the server's order.
    public var rows: [Row] { slots.filter(\.isDrawn) }
    public var emptyText: String { texts(account.isChild ? "home_child_empty_text" : "home_empty_text") }

    // Loading

    /// Reads Home anew. What is on screen stays until something newer comes.
    @discardableResult
    public func load() -> Task<Void, Never> {
        tasks.forEach { $0.cancel() }
        loading?.cancel()
        let dropped = claims
        let task = Task { await load(again: 0, dropped: dropped) }
        loading = task
        return task
    }

    /// Reads a Home that failed. The page is loading until the answer, whatever it knew before.
    @discardableResult
    public func startOver() -> Task<Void, Never> {
        phase = .loading
        return load()
    }

    /// Nobody answers the questions up to `dropped` any more.
    private func load(again: Int, dropped: Int) async {
        do {
            let order = try await client.home([])["order"].items.filter { $0["id"].text != nil && $0["id"].string != "confirm" }
            try Task.checkCancellation()
            let before = Dictionary(slots.map { ($0.id, $0) }, uniquingKeysWith: { one, _ in one })
            var seen = Set<String>()
            slots = order.compactMap { entry in
                let id = entry["id"].words
                guard seen.insert(id).inserted else { return nil }
                var row = before[id] ?? Row(id: id, name: "", state: id.hasPrefix("catalog:") ? .waiting : .loading)
                row.name = entry["title"].words
                row.tries = 0
                if row.title.isEmpty || row.id != "because" { row.title = title(row, nil) }
                return row
            }
            settle()
            let own = slots.filter { !$0.isCatalogue && $0.id != "because" }.map(\.id)
            let shown = slots.filter { $0.isCatalogue && $0.state != .waiting }.map(\.id)
            let first = slots.filter { $0.isCatalogue && $0.state == .waiting }.prefix(Self.firstCatalogues).map(\.id)
            if !own.isEmpty { try await ask(own) }
            if slots.contains(where: { $0.id == "because" }) { start { try? await $0.ask(["because"]) } }
            // The focus may have asked about some of them meanwhile.
            let catalogues = (shown + first).filter { id in slots.contains { $0.id == id && $0.claim <= dropped } }
            if !catalogues.isEmpty { try? await ask(catalogues) }
            if slots.contains(where: \.stale) { start { await $0.askStale() } }
        } catch let error as ApiError where !Task.isCancelled {
            let refused = [403, 404].contains(error.status)
            if refused || !slots.contains(where: { !$0.cards.isEmpty }) {
                // An answer still on its way would open the page again.
                tasks.forEach { $0.cancel() }
                phase = .failed(texts(refused ? "tv_home_unavailable" : "tv_home_load_error"))
            } else if again < Self.refreshWaits.count {
                do { try await pause(Self.refreshWaits[again]) } catch { return }
                await load(again: again + 1, dropped: dropped)
            } else {
                for at in slots.indices where slots[at].state == .loading && slots[at].cards.isEmpty && slots[at].claim <= dropped { slots[at].state = slots[at].id == "because" ? .ready : .failed }
                settle()
            }
        } catch {}
    }

    private func start(_ work: @escaping @MainActor (HomeModel) async -> Void) {
        tasks.removeAll(where: \.isCancelled)
        tasks.append(Task { [weak self] in if let self { await work(self) } })
    }

    /// Reads some rows. An answer older than the newest question about a row is dropped.
    private func ask(_ ids: [String]) async throws {
        try Task.checkCancellation()
        var asked: [String: Int] = [:]
        for at in slots.indices where ids.contains(slots[at].id) {
            claims += 1
            slots[at].claim = claims
            asked[slots[at].id] = claims
            if [.waiting, .failed].contains(slots[at].state) { slots[at].state = .loading }
        }
        let answer: JSON?, failure: ApiError?
        do { (answer, failure) = (try await client.home(ids), nil) } catch let error as ApiError { (answer, failure) = (nil, error) }
        try Task.checkCancellation()
        var again: [String] = []
        for at in slots.indices where asked[slots[at].id] == slots[at].claim {
            take(at, answer?["rows"][slots[at].id])
            if slots[at].partial, slots[at].isCatalogue, slots[at].tries < Self.partialTries {
                slots[at].tries += 1
                again.append(slots[at].id)
            }
        }
        settle()
        if !again.isEmpty {
            start { page in
                do { try await page.pause(Self.partialWait); try await page.ask(again) } catch {}
            }
        }
        if let failure, !ids.allSatisfy({ $0.hasPrefix("catalog:") || $0 == "because" }) { throw failure }
    }

    private func take(_ at: Int, _ answer: JSON?) {
        // A row the server left out has nothing in it; one that failed keeps the cards already shown.
        if let answer, !answer.isNull, answer["status"].string != "error" {
            slots[at].cards = answer["items"].items.compactMap { Card($0, texts) }
            (slots[at].hasMore, slots[at].partial) = (answer["hasMore"].isTrue, answer["partial"].isTrue)
            slots[at].title = title(slots[at], answer)
        } else if answer == nil || answer?["status"].string == "error" {
            slots[at].stale = !slots[at].cards.isEmpty
            slots[at].state = slots[at].cards.isEmpty && slots[at].id != "because" ? .failed : .ready
            return
        } else {
            (slots[at].cards, slots[at].partial) = ([], false)
        }
        (slots[at].state, slots[at].stale) = (.ready, false)
    }

    private func settle() {
        phase = rows.isEmpty && slots.allSatisfy { [.ready, .failed].contains($0.state) } ? .empty : .ready
    }

    private func askStale() async {
        for wait in Self.refreshWaits {
            do { try await pause(wait) } catch { return }
            let ids = slots.filter(\.stale).map(\.id)
            if ids.isEmpty { return }
            try? await ask(ids)
        }
    }

    /// The focus came to `row`: asks for the catalogues it is coming near to.
    public func reached(_ row: String) {
        guard let place = slots.firstIndex(where: { $0.id == row }) else { return }
        let ids = slots.prefix(place + Self.near + 1).filter { $0.state == .waiting }.map(\.id)
        if ids.isEmpty { return }
        for at in slots.indices where ids.contains(slots[at].id) {
            claims += 1
            (slots[at].state, slots[at].claim) = (.loading, claims)
        }
        start { try? await $0.ask(ids) }
    }

    public func retry(_ row: String) { start { try? await $0.ask([row]) } }

    /// Where the focus goes when Home owes it to somebody.
    public enum Landing: Equatable {
        case card(row: String, card: String)
        case retry(row: String)
        case wait(ask: String?)
    }

    public static func landing(_ rows: [Row], left place: String?, memory: RowMemory, stops: (Row) -> [String] = { $0.cards.map(\.id) }) -> Landing {
        func card(_ row: Row) -> Landing? {
            guard let first = row.cards.first else { return nil }
            let cards = stops(row)
            return .card(row: row.id, card: memory.card(row.id, of: cards) ?? first.id)
        }
        func retries(_ row: Row) -> Bool { row.state == .failed || row.partial }
        if let place, let row = rows.first(where: { $0.id == place }) {
            if let card = card(row) { return card }
            if retries(row) { return .retry(row: row.id) }
            if row.state == .loading { return .wait(ask: nil) }
            if row.state == .waiting { return .wait(ask: row.id) }
        }
        var failed: String?
        for row in rows {
            if row.state == .loading { return .wait(ask: nil) }
            if row.state == .waiting { return .wait(ask: row.id) }
            if let first = row.cards.first { return .card(row: row.id, card: first.id) }
            if retries(row), failed == nil { failed = row.id }
        }
        return failed.map { .retry(row: $0) } ?? .wait(ask: nil)
    }

    // Words and ways

    private func title(_ row: Row, _ answer: JSON?) -> String {
        if row.id == "because", let source = answer?["title"].text { return texts("home_because", source) }
        if let name = Self.names[row.id] { return texts(name) }
        // An addon calls its films and its series the same, so the name says which it is.
        guard case .catalogue(_, let kind, _)? = Self.whole(row.id, more: true) else { return row.name }
        return "\(row.name) (\(["movie", "series"].contains(kind) ? texts("catalog_type_" + kind) : kind))"
    }

    static func whole(_ id: String, more: Bool) -> Whole? {
        let parts = id.split(separator: ":", omittingEmptySubsequences: false).map { String($0).replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String($0) }
        if parts.count == 4, parts[0] == "catalog" { return .catalogue(addon: parts[1], kind: parts[2], id: parts[3]) }
        switch id {
        case "resume": return .section(.resume)
        case "favorites": return .section(.favorites)
        case "recent": return more ? .section(.library) : nil
        default: return nil
        }
    }

    /// Where Show all at the end of a row leads; nothing when the row has none.
    public func whole(_ row: Row) -> Whole? {
        guard !row.cards.isEmpty, let whole = Self.whole(row.id, more: row.hasMore) else { return nil }
        switch whole {
        case .catalogue: return account.seesCatalogue ? whole : nil
        case .section(let section): return account.sections.contains(section) ? whole : nil
        }
    }

    // The description

    /// The focus rests on `card`. A card crossed on the way to another one is never asked about.
    public func describe(_ card: Card?) {
        describing?.cancel()
        described = account.seesCatalogue ? card?.about : nil
        guard let title = described else { (about, aboutLoading) = (.null, false); return }
        if let known = known[title] { (about, aboutLoading) = (known, false); return }
        (about, aboutLoading) = (.null, true)
        describing = Task { [weak self] in
            guard let self else { return }
            do { try await pause(Self.rest) } catch { return }
            let meta = try? await client.meta(title)
            if Task.isCancelled || described != title { return }
            if let meta {
                if known.count >= 60 { known.removeAll() }
                known[title] = meta
            }
            (about, aboutLoading) = (meta ?? .null, false)
        }
    }

    /// The line under the name in the panel.
    public func facts(_ card: Card) -> String {
        // The card knows its own year; one that carries none says none.
        let meta = about.with("releaseInfo", .null).with("year", .null)
        let line = about.isObject && card.kind != "episode" ? Labels.facts(meta, texts, code: card.code, known: card.year) : ""
        return line.isEmpty ? [card.year, card.code].joinedBy(" · ") : line
    }

    public func description(_ card: Card) -> String { about["description"].text ?? card.subtitle }
}

/// Which card was left in each row, so that Up, Down and a refresh lead back to it.
public struct RowMemory: Sendable {
    private var kept: [String: (card: String, at: Int)] = [:]
    public init() {}

    public mutating func stands(_ row: String, on card: String, of cards: [String]) {
        if let at = cards.firstIndex(of: card) { kept[row] = (card, at) }
    }

    /// The same card, or the one that took its place; the first one in a row not visited yet.
    public func card(_ row: String, of cards: [String]) -> String? {
        guard let left = kept[row], !cards.isEmpty else { return cards.first }
        return cards.contains(left.card) ? left.card : cards[min(left.at, cards.count - 1)]
    }

    public mutating func forget(_ row: String) { kept[row] = nil }
}
