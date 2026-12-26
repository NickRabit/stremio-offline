import Foundation

/// Asks everybody for sources at once and hands answers over as they come.
@MainActor
public final class SourceSearch {
    /// A question answers with sources, or with more questions.
    public struct Answer: Sendable {
        public var sources: [JSON] = []
        public var more: [Question] = []
        public init(sources: [JSON] = [], more: [Question] = []) { (self.sources, self.more) = (sources, more) }
    }
    public typealias Question = @Sendable () async throws -> Answer

    /// Seconds after which a source known to be good starts without waiting for the slow ones.
    public static let patience: TimeInterval = 5
    /// The same while the version the title was opened from is missing.
    public static let longPatience: TimeInterval = 12
    /// How long an answer is used again.
    public static let fresh: TimeInterval = 600

    public private(set) var raws: [JSON] = []
    public private(set) var failure: ApiError?
    public let began: Date
    private var left = 0
    private var tasks: [Task<Void, Never>] = []
    private let changed: (SourceSearch) -> Void

    public init(_ questions: [Question], now: Date = Date(), changed: @escaping (SourceSearch) -> Void = { _ in }) {
        (began, self.changed) = (now, changed)
        ask(questions)
    }

    public var done: Bool { left == 0 }

    /// Whether a later question can take this answer.
    public func usable(now: Date = Date()) -> Bool {
        now.timeIntervalSince(began) < Self.fresh && (!done || !raws.isEmpty && failure == nil)
    }

    public func cancel() { tasks.forEach { $0.cancel() } }

    private func ask(_ questions: [Question]) {
        left += questions.count
        for question in questions {
            tasks.append(Task { [weak self] in
                do {
                    let answer = try await question()
                    self?.take(answer, nil)
                } catch is CancellationError {
                    self?.take(Answer(), nil)
                } catch {
                    self?.take(Answer(), error as? ApiError ?? .notTheApp)
                }
            })
        }
    }

    private func take(_ answer: Answer, _ error: ApiError?) {
        ask(answer.more)
        raws += answer.sources
        if let error, failure == nil || error.signedOut { failure = error }
        left -= 1
        changed(self)
    }

    /// Whether Play can start: the source played last is here, or one that meets the rule is and the others had their time.
    public func enough(_ sources: [Source], _ rule: String?, stableKey: String?, awaited: Bool, now: Date = Date()) -> Bool {
        if done || stableKey != nil && sources.contains(where: { $0.stableKey == stableKey }) { return true }
        return now.timeIntervalSince(began) > (awaited ? Self.longPatience : Self.patience) && sources.contains { $0.verdict(rule) == .meets }
    }
}
