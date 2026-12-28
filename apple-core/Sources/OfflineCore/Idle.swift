import Foundation
import Observation

/// One picture of the screen shown while nobody touches the remote.
public struct IdleSlide: Identifiable, Equatable, Sendable {
    public let card: Card
    public let image: String
    public var id: String { card.id }

    /// The rows take turns; a title without a wide picture or already shown is left out.
    static func made(_ rows: [[JSON]], _ texts: Texts, limit: Int = 20) -> [IdleSlide] {
        let rows = rows.map { row in row.compactMap { raw in raw["wide"].text.flatMap { image in Card(raw, texts).map { IdleSlide(card: $0, image: image) } } } }
        var seen: Set<String> = [], found: [IdleSlide] = []
        for at in 0..<(rows.map(\.count).max() ?? 0) {
            for row in rows where at < row.count && found.count < limit && seen.insert(row[at].card.name).inserted { found.append(row[at]) }
        }
        return found
    }
}

/// Pictures from the libraries once the remote has been left alone.
@MainActor @Observable
public final class IdleModel {
    public private(set) var slides: [IdleSlide] = []
    private var index = 0
    /// What is on the screen; nothing while somebody is here.
    public var slide: IdleSlide? { slides.isEmpty ? nil : slides[index] }
    /// Read ahead, so that one picture fades into the other.
    public var coming: IdleSlide? { slides.count < 2 ? nil : slides[(index + 1) % slides.count] }

    @ObservationIgnored private let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private var touched: ContinuousClock.Instant
    @ObservationIgnored private let now: () -> ContinuousClock.Instant
    @ObservationIgnored private let minute: Duration
    @ObservationIgnored private let each: Duration

    public init(_ client: Client, _ texts: Texts, minute: Duration = .seconds(60), each: Duration = .seconds(12),
                now: @escaping () -> ContinuousClock.Instant = { .now }) {
        (self.client, self.texts, self.minute, self.each, self.now, touched) = (client, texts, minute, each, now, now())
    }

    public func touch() { touched = now() }

    /// Back to the app; the title that was shown.
    @discardableResult public func hide() -> Card? {
        defer { (slides, index) = ([], 0) }
        touch()
        return slide?.card
    }

    /// Runs while nothing plays and the app is in front.
    public func run() async {
        touch()
        defer { hide() }
        while !Task.isCancelled {
            if slides.isEmpty { await wait() } else {
                do { try await Task.sleep(for: each) } catch { return }
                if !slides.isEmpty { index = (index + 1) % slides.count }
            }
        }
    }

    private func wait() async {
        // The choice may change while this waits, so it never waits for long.
        let minutes = client.device.idleMinutes, left = touched + minute * minutes - now()
        guard minutes > 0, left <= .zero else { return (try? await Task.sleep(for: minutes > 0 ? min(left, minute) : minute)) ?? () }
        let from = touched, rows = ["tonight", "recent"], answer = (try? await client.home(rows)) ?? .null
        // Reading takes a while; somebody may have come back.
        guard !Task.isCancelled, from == touched else { return }
        let found = IdleSlide.made(rows.map { answer["rows"][$0]["items"].items }, texts)
        if found.isEmpty { touch() } else { slides = found }
    }
}
