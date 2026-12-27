/// Waits for a server that does not answer. It says so once for each outage: a server that answers
/// while the page itself keeps failing is not asked for the page again and again.
@MainActor
public final class ServerReturn {
    static let first = 3.0, last = 30.0

    private var wait = ServerReturn.first
    private var due = true
    private let pause: (Double) async throws -> Void

    public init(pause: @escaping (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) { self.pause = pause }

    /// Something was read whole, so the next failure is another outage.
    public func read() { (wait, due) = (Self.first, true) }

    /// Whether the server is back; false when nobody waits any more.
    public func comes(_ answers: () async -> Bool) async -> Bool {
        while (try? await pause(wait)) != nil, !Task.isCancelled {
            wait = min(Self.last, wait * 2)
            let answered = await answers()
            if Task.isCancelled { return false }
            if !answered { due = true } else if due {
                due = false
                return true
            }
        }
        return false
    }
}
