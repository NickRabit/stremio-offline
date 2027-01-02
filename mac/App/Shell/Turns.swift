import OfflineMac

/// One piece of work after another.
@MainActor
final class Turns {
    private var last: Task<Void, Never>?

    func run<Value: Sendable>(_ work: @escaping @MainActor () async -> Value) async -> Value {
        let before = last
        let mine = Task { @MainActor in
            await before?.value
            return await work()
        }
        last = Task { _ = await mine.value }
        return await mine.value
    }
}

/// Who goes first between a start of the server, which may take minutes, and a change of its settings that waits for it.
@MainActor
final class StartGate {
    struct Yielded: Error {}
    private weak var starting: LocalServer?
    private var waiting = 0

    func abort() { starting?.abortStart() }

    func start(_ server: LocalServer) async throws -> LocalServer.Connection {
        guard waiting == 0 else { throw Yielded() }
        starting = server
        defer { starting = nil }
        return try await server.start()
    }

    func fromSettings<Value: Sendable>(_ turns: Turns, _ work: @escaping @MainActor () async -> Value) async -> Value {
        waiting += 1
        abort()
        return await turns.run { [self] in
            waiting -= 1
            return await work()
        }
    }
}
