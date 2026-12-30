import Foundation
import Observation

/// Cards that come in pages: a catalogue, a folder, Favourites.
@MainActor @Observable
public final class CardGrid {
    public enum PageDirection: Sendable { case up, down }

    public nonisolated static let pageRows = 5

    public enum Phase: Equatable { case loading, ready, failed }
    public struct Page: Sendable {
        public var cards: [Card]
        /// Where the next page starts; nothing after the last one.
        public var next: String?
        /// Some of the servers behind the page did not answer.
        public var partial = false
        /// The library is on a disk that is away.
        public var unreachable = false
        /// The server is still finding out more about these cards.
        public var pending = false
        public init(_ cards: [Card], next: String? = nil, partial: Bool = false, unreachable: Bool = false, pending: Bool = false) {
            (self.cards, self.next, self.partial, self.unreachable, self.pending) = (cards, next, partial, unreachable, pending)
        }
    }
    public typealias Question = @Sendable (_ from: String?) async throws -> Page

    public private(set) var phase = Phase.loading
    public private(set) var cards: [Card] = []
    public private(set) var partial = false
    public private(set) var unreachable = false
    /// The next cards did not come; what is shown stays.
    public private(set) var moreFailed = false
    /// The server rejected the cursor. The rows stay; retrying starts the list again.
    public private(set) var staleCursor = false
    /// It failed because nobody answered, not because the answer was no.
    public private(set) var unanswered = false
    /// What the page showed is gone or no longer allowed.
    public private(set) var gone = false
    public private(set) var asking = false
    public private(set) var loadingMore = false
    public let columns: Int
    public let loadMoreCard: Bool

    static let recheck: Duration = .seconds(4)

    private let pause: @Sendable (Duration) async throws -> Void
    private let repeats: Bool
    private var question: Question?
    private var next: String?
    private var read = 0
    private var place = 0
    private var turn = 0

    /// `repeats` is for an addon that knows no pages and may send the first one again.
    public init(columns: Int = 6, repeats: Bool = false, loadMoreCard: Bool = false,
                pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }) {
        (self.columns, self.repeats, self.loadMoreCard, self.pause) = (columns, repeats, loadMoreCard, pause)
    }

    public var isEmpty: Bool { phase == .ready && cards.isEmpty }
    public var hasMore: Bool { next != nil }

    /// Shows the answers to another question from their beginning.
    @discardableResult
    public func open(_ question: @escaping Question) -> Task<Void, Never> {
        (self.question, cards, next, read, place) = (question, [], nil, 0, 0)
        (phase, partial, unreachable, moreFailed, staleCursor, loadingMore, gone) = (.loading, false, false, false, false, false, false)
        return start { await $0.first($1) }
    }

    public func retry() { if let question { open(question) } }
    public func retryMore() { if staleCursor { retry() } else { more() } }

    private func start(_ work: @escaping @MainActor (CardGrid, Int) async -> Void) -> Task<Void, Never> {
        turn += 1
        asking = true
        loadingMore = false
        let mine = turn
        return Task { [weak self] in
            guard let self else { return }
            await work(self, mine)
            if mine == turn { asking = false }
        }
    }

    private func first(_ mine: Int) async {
        guard let question else { return }
        do {
            let page = try await question(nil)
            guard mine == turn else { return }
            take(page)
            phase = .ready
            if page.pending { Task { await lookAgain(mine) } }
            await fill(mine)
        } catch { if mine == turn { (phase, unanswered) = (.failed, (error as? ApiError)?.key == "unreachable") } }
    }

    private func take(_ page: Page) {
        let new = fresh(page.cards, in: cards)
        cards += new
        read += 1
        (partial, unreachable) = (partial || page.partial, unreachable || page.unreachable)
        next = repeats && new.isEmpty ? nil : page.next
        staleCursor = false
    }

    private func fresh(_ found: [Card], in known: [Card]) -> [Card] {
        var seen = Set(known.map(\.id))
        return found.filter { seen.insert($0.id).inserted }
    }

    private var wanting: Bool { next != nil && place >= cards.count - columns }

    private func fill(_ mine: Int) async {
        while mine == turn, wanting, let question {
            loadingMore = true
            do {
                let page = try await question(next)
                guard mine == turn else { return }
                take(page)
                moreFailed = false
                loadingMore = false
            } catch let error as ApiError where error.status == 409 {
                guard mine == turn else { return }
                next = nil
                staleCursor = true
                moreFailed = false
                loadingMore = false
                return
            } catch {
                if mine == turn {
                    moreFailed = true
                    loadingMore = false
                }
                return
            }
        }
        if mine == turn { loadingMore = false }
    }

    /// The focus came to a card; on the last row the next ones are asked for.
    public func reached(_ id: Card.ID) {
        guard let at = cards.firstIndex(where: { $0.id == id }) else { return }
        place = at
        if phase == .ready, !asking, !moreFailed, wanting { more() }
    }

    public func more() {
        guard phase == .ready, !asking, next != nil else { return }
        moreFailed = false
        _ = start { await $0.fill($1) }
    }

    /// Reads as much as is shown once more. The cards stay until the answer is here.
    @discardableResult
    public func refresh() -> Task<Void, Never>? {
        guard question != nil else { return nil }
        if phase != .ready { retry(); return nil }
        return start { await $0.again($1) }
    }

    private func again(_ mine: Int) async {
        guard let question else { return }
        var found: [Card] = [], at: String?, pages = 0, said = (partial: false, unreachable: false)
        do {
            repeat {
                let page = try await question(at)
                guard mine == turn else { return }
                let new = fresh(page.cards, in: found)
                found += new
                pages += 1
                said = (said.partial || page.partial, said.unreachable || page.unreachable)
                at = repeats && new.isEmpty ? nil : page.next
            } while at != nil && pages < read
            // A picture borrowed for a card stays with it.
            let borrowed = Dictionary(cards.filter(\.borrowed).map { ($0.id, $0.poster) }, uniquingKeysWith: { $1 })
            for index in found.indices where found[index].poster == nil {
                if let picture = borrowed[found[index].id] { found[index].lend(picture) }
            }
            if found != cards { cards = found }
            (next, read, partial, unreachable, moreFailed, staleCursor) = (at, max(1, pages), said.partial, said.unreachable, false, false)
        } catch let error as ApiError {
            if mine == turn, [403, 404].contains(error.status) { gone = true }
        } catch {}
    }

    private func lookAgain(_ mine: Int) async {
        do { try await pause(Self.recheck) } catch { return }
        if mine == turn { await refresh()?.value }
    }

    /// Puts a picture found later on a card that has none.
    public func lend(_ picture: String, to id: Card.ID) {
        if let at = cards.firstIndex(where: { $0.id == id && $0.poster == nil }) { cards[at].lend(picture) }
    }

    func lend(_ picture: Pictures.Preview, to id: Card.ID) {
        if let at = cards.firstIndex(where: { $0.id == id }) { cards[at].lend(picture) }
    }

    /// The card five rows away, kept in the same column and on loaded cards.
    public nonisolated static func pageTarget(_ cards: [Card.ID], columns: Int, from: Card.ID?, rows: Int = pageRows, direction: PageDirection) -> Card.ID? {
        guard columns > 0, rows > 0, let from, let at = cards.firstIndex(of: from) else { return nil }
        let column = at % columns, lastRow = (cards.count - 1) / columns
        let row = min(max(at / columns + (direction == .down ? rows : -rows), 0), lastRow)
        return cards[min(row * columns + column, cards.count - 1)]
    }
}

/// Where the focus goes when the card that had it is gone: to the one now in its place.
public func standIn<ID: Equatable>(for gone: ID, _ before: [ID], _ now: [ID]) -> ID? {
    now.isEmpty ? nil : now[min(before.firstIndex(of: gone) ?? 0, now.count - 1)]
}
