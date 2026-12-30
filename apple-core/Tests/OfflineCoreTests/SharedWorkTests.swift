import XCTest
@testable import OfflineCore

@MainActor final class SharedWorkTests: XCTestCase {
    func testTwentyWaitersShareOneStart() async {
        let work = SharedWork<Int, Int>(), gate = Gate()
        let results = Results<Int?>()
        let tasks = (0..<20).map { _ in
            Task {
                let value = await work.value(1) {
                    await gate.wait()
                    return 7
                }
                results.append(value)
            }
        }

        await until("all waiters") { work.waiting == 20 && gate.arrived == 1 }
        XCTAssertEqual(work.started, 1)
        XCTAssertEqual(work.running, 1)
        gate.open()
        _ = await tasks.asyncMap { await $0.value }
        await until("all values") { results.values.count == 20 }
        XCTAssertEqual(results.values.compactMap { $0 }, Array(repeating: 7, count: 20))
        XCTAssertEqual(work.started, 1)
        XCTAssertEqual(work.running, 0)
    }

    func testDifferentKeysDoNotWaitForEachOther() async {
        let work = SharedWork<Int, Int>(), gate = Gate()
        let first = Task {
            await work.value(1) {
                await gate.wait()
                return 1
            }
        }
        let second = Task {
            await work.value(2) {
                await gate.wait()
                return 2
            }
        }

        await until("both started") { gate.arrived == 2 }
        gate.open()
        let values = await (first.value, second.value)
        XCTAssertEqual(values.0, 1)
        XCTAssertEqual(values.1, 2)
        XCTAssertEqual(work.started, 2)
        XCTAssertEqual(work.running, 0)
    }

    func testOneCancelledWaiterLeavesTheOthersWaiting() async {
        let work = SharedWork<Int, Int>(), gate = Gate()
        let results = Results<Int?>()
        let tasks = (0..<3).map { _ in
            Task {
                results.append(await work.value(1) {
                    await gate.wait()
                    return 7
                })
            }
        }

        await until("three waiters") { work.waiting == 3 && gate.arrived == 1 }
        tasks[0].cancel()
        await until("cancelled waiter") { results.values.count == 1 }
        XCTAssertNil(results.values[0])
        XCTAssertEqual(work.running, 1)
        gate.open()
        _ = await tasks.asyncMap { await $0.value }
        await until("remaining values") { results.values.count == 3 }
        XCTAssertEqual(results.values.compactMap { $0 }, [7, 7])
        XCTAssertEqual(work.started, 1)
        XCTAssertEqual(work.running, 0)
    }

    func testCancellingEveryWaiterCancelsTheWorkAndDoesNotAffectTheNextOne() async {
        let work = SharedWork<Int, Int>(), gate = Gate()
        let observed = Results<Bool>()
        let tasks = (0..<2).map { _ in
            Task {
                await work.value(1) {
                    await gate.wait()
                    observed.append(Task.isCancelled)
                    return 1
                }
            }
        }

        await until("old work started") { work.waiting == 2 && gate.arrived == 1 }
        tasks.forEach { $0.cancel() }
        let cancelled = await tasks.asyncMap { await $0.value }
        XCTAssertEqual(cancelled, [nil, nil])
        XCTAssertEqual(work.running, 0)

        let next = await work.value(1) { 2 }
        XCTAssertEqual(next, 2)
        gate.open()
        await until("old work ended") { observed.values.count == 1 }
        XCTAssertEqual(observed.values, [true])
        XCTAssertEqual(work.started, 2)
        XCTAssertEqual(work.running, 0)
    }

    func testFailureIsNotRemembered() async {
        let work = SharedWork<Int, Int>()
        let failed = await work.value(1) { nil }
        XCTAssertNil(failed)
        XCTAssertEqual(work.running, 0)

        let succeeded = await work.value(1) { 9 }
        XCTAssertEqual(succeeded, 9)
        XCTAssertEqual(work.started, 2)
        XCTAssertEqual(work.running, 0)
    }

    func testCancellationBeforeAskingStartsNothing() async {
        let work = SharedWork<Int, Int>(), gate = Gate()
        let task = Task {
            await gate.wait()
            return await work.value(1) { 1 }
        }

        await until("ready to ask") { gate.arrived == 1 }
        task.cancel()
        gate.open()
        let value = await task.value
        XCTAssertNil(value)
        XCTAssertEqual(work.started, 0)
        XCTAssertEqual(work.running, 0)
    }

    func testStormOfCancellationsEndsWithNothingRunning() async {
        let work = SharedWork<Int, Int>(), gate = Gate()
        var generator = SystemRandomNumberGenerator()
        let cancels = (0..<200).map { _ in Bool.random(using: &generator) }
        let tasks = cancels.enumerated().map { index, _ in
            Task {
                _ = await work.value(index % 10) {
                    await gate.wait()
                    return index % 10
                }
            }
        }

        await until("all waiters") { work.waiting == 200 && gate.arrived == 10 }
        for (index, task) in tasks.enumerated() where cancels[index] { task.cancel() }
        gate.open()
        for task in tasks { _ = await task.value }
        await until("storm finished") { work.running == 0 }
        XCTAssertEqual(work.running, 0)
        XCTAssertLessThanOrEqual(work.started, 200)
    }

    func testPictureScopeUsesTheServerPrefixAndStableAccountIdentity() {
        let first = Address("http://one.test:8090")!
        let second = Address("http://two.test:8090")!
        let prefixed = Address("http://one.test:8090/library")!
        let secondPrefix = Address("http://one.test:8090/family")!
        let ann = Account(["id": "u1", "username": "Ann"])
        let ben = Account(["id": "u2", "username": "Ben"])
        let changed = Account(ann.raw.with("avatar", ["kind": "preset", "id": "fox"]).with("permissions", ["download": true]))

        let scopes = [
            PictureScope(first, ann),
            PictureScope(second, ann),
            PictureScope(prefixed, ann),
            PictureScope(secondPrefix, ann),
            PictureScope(first, ben),
            PictureScope(first, nil),
        ]
        XCTAssertEqual(Set(scopes).count, scopes.count)
        XCTAssertEqual(PictureScope(first, ann), PictureScope(first, changed))
        XCTAssertEqual(PictureScope(first, Account(["username": "Ann", "role": "admin"])), PictureScope(first, Account(["username": "Ann", "role": "user"])))
        XCTAssertNotEqual(PictureScope(first, Account(["username": "Ann"])), PictureScope(first, Account(["username": "Ben"])))
    }

    func testPictureScopeDoesNotDescribeCookiesOrTokens() {
        let account = Account(["id": "u1", "username": "Ann", "cookie": "stremio_offline_session=private", "token": "secret"])
        let scope = PictureScope(Address("http://one.test:8090")!, account)
        let description = String(describing: scope) + String(reflecting: scope)
        XCTAssertFalse(description.contains("private"))
        XCTAssertFalse(description.contains("secret"))
        XCTAssertFalse(description.contains("cookie"))
        XCTAssertFalse(description.contains("token"))
    }
}

private final class Gate: @unchecked Sendable {
    private let lock = NSLock()
    private var waiting: [CheckedContinuation<Void, Never>] = []
    private var opened = false
    private var count = 0

    var arrived: Int { lock.withLock { count } }

    func wait() async {
        await withCheckedContinuation { continuation in
            var resume = false
            lock.withLock {
                count += 1
                if opened {
                    resume = true
                } else {
                    waiting.append(continuation)
                }
            }
            if resume { continuation.resume() }
        }
    }

    func open() {
        let continuations = lock.withLock {
            opened = true
            defer { waiting = [] }
            return waiting
        }
        continuations.forEach { $0.resume() }
    }
}

private final class Results<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: [Value] = []

    var values: [Value] { lock.withLock { stored } }
    func append(_ value: Value) { lock.withLock { stored.append(value) } }
}

private extension Array {
    func asyncMap<T>(_ transform: (Element) async -> T) async -> [T] {
        var found: [T] = []
        found.reserveCapacity(count)
        for one in self {
            let value = await transform(one)
            found.append(value)
        }
        return found
    }
}
