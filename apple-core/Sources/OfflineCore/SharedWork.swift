import Foundation

/// Work in flight, shared by everybody who asks for the same thing while it runs.
public final class SharedWork<Key: Hashable & Sendable, Value: Sendable>: @unchecked Sendable {
    private final class Waiter: @unchecked Sendable {
        var continuation: CheckedContinuation<Value?, Never>?
        var registered = false
        var settled = false
        var cancelled = false
    }

    private final class Work: @unchecked Sendable {
        var waiters: [Waiter]
        var task: Task<Void, Never>?

        init(_ waiter: Waiter) {
            waiters = [waiter]
        }
    }

    private let lock = NSLock()
    private var active: [Key: Work] = [:]
    private var startCount = 0

    public init() {}

    /// How many times `make` was started.
    public var started: Int { lock.withLock { startCount } }

    /// How many keys are being worked on.
    public var running: Int { lock.withLock { active.count } }

    /// How many wait for some work.
    var waiting: Int { lock.withLock { active.values.reduce(0) { $0 + $1.waiters.count } } }

    public func value(_ key: Key, _ make: @escaping @Sendable () async -> Value?) async -> Value? {
        guard !Task.isCancelled else { return nil }
        let waiter = Waiter()
        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                var cancelledNow: CheckedContinuation<Value?, Never>?

                lock.lock()
                waiter.continuation = continuation
                waiter.registered = true
                if waiter.cancelled {
                    waiter.settled = true
                    waiter.continuation = nil
                    cancelledNow = continuation
                } else if let work = active[key] {
                    work.waiters.append(waiter)
                } else {
                    let work = Work(waiter)
                    active[key] = work
                    startCount += 1
                    work.task = Task(priority: Task.currentPriority) { [self] in
                        let result = await make()
                        complete(key, work, result)
                    }
                }
                lock.unlock()

                cancelledNow?.resume(returning: nil)
            }
        } onCancel: {
            var cancelledNow: CheckedContinuation<Value?, Never>?
            var cancelTask: Task<Void, Never>?

            lock.lock()
            waiter.cancelled = true
            if waiter.registered, !waiter.settled {
                waiter.settled = true
                cancelledNow = waiter.continuation
                waiter.continuation = nil
                if let work = active[key], let index = work.waiters.firstIndex(where: { $0 === waiter }) {
                    work.waiters.remove(at: index)
                    if work.waiters.isEmpty {
                        active.removeValue(forKey: key)
                        cancelTask = work.task
                    }
                }
            }
            lock.unlock()

            cancelTask?.cancel()
            cancelledNow?.resume(returning: nil)
        }
    }

    private func complete(_ key: Key, _ work: Work, _ result: Value?) {
        var resuming: [CheckedContinuation<Value?, Never>] = []

        lock.lock()
        guard active[key] === work else {
            lock.unlock()
            return
        }
        active.removeValue(forKey: key)
        for waiter in work.waiters where !waiter.settled {
            waiter.settled = true
            if let continuation = waiter.continuation {
                waiter.continuation = nil
                resuming.append(continuation)
            }
        }
        lock.unlock()

        for continuation in resuming {
            continuation.resume(returning: result)
        }
    }
}

/// Whose picture it is and how large. The same path on another server or for another account is another picture.
public struct PictureScope: Hashable, Sendable {
    private let base: String
    private let account: String?

    public init(_ address: Address, _ account: Account?) {
        base = address.base
        let id = account?.raw["id"].text
        let name = account?.name
        self.account = id ?? name.flatMap { $0.isEmpty ? nil : $0 }
    }
}
