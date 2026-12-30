/// Runs one piece of main-actor work at a time, replacing work that has not started yet.
@MainActor
final class LatestWork<Value> {
    private let perform: @MainActor (Value) async -> Void
    private var waiting: Value?
    private var worker: Task<Void, Never>?
    private(set) var started = 0

    init(_ perform: @escaping @MainActor (Value) async -> Void) {
        self.perform = perform
    }

    var isIdle: Bool { worker == nil && waiting == nil }

    func submit(_ value: Value) {
        waiting = value
        guard worker == nil else { return }
        worker = Task { [weak self] in await self?.drain() }
    }

    func discardWaiting() {
        waiting = nil
    }

    private func drain() async {
        while let value = waiting {
            waiting = nil
            started += 1
            await perform(value)
        }
        worker = nil
    }
}
