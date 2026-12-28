import Foundation

/// Asks everybody for sources at once and hands answers over as they come.
@MainActor
public final class SourceSearch {
    /// A question answers with sources, or with more questions.
    public struct Answer: Sendable {
        public var sources: [JSON] = []
        public var more: [Question] = []
        /// The media server that could not answer.
        public var silent: String?
        public var serversFailed: Bool
        public var serversAway: Bool
        public init(sources: [JSON] = [], more: [Question] = [], silent: String? = nil, serversFailed: Bool = false, serversAway: Bool = false) {
            (self.sources, self.more, self.silent, self.serversFailed, self.serversAway) = (sources, more, silent, serversFailed, serversAway)
        }
    }
    public typealias Question = @Sendable () async throws -> Answer

    /// Seconds after which Play no longer waits for the slow ones.
    public static let patience: TimeInterval = 8
    /// How long an answer is used again.
    public static let fresh: TimeInterval = 600

    public private(set) var raws: [JSON] = []
    public private(set) var failure: ApiError?
    /// Somebody was not reached at all, whatever the others said.
    public private(set) var isAway = false
    public private(set) var silent: [String] = []
    public private(set) var serversFailed = false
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
        now.timeIntervalSince(began) < Self.fresh && (!done || !raws.isEmpty && failure == nil && silent.isEmpty && !serversFailed)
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
        if let name = answer.silent { silent.append(name) }
        if answer.serversFailed { serversFailed = true }
        if answer.serversAway { isAway = true }
        if error?.isAway == true { isAway = true }
        if let error, failure == nil || error.signedOut { failure = error }
        left -= 1
        changed(self)
    }
}
