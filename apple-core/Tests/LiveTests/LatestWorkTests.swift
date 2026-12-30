import XCTest
@testable import OfflineEngine

@MainActor final class LatestWorkTests: XCTestCase {
    func testRequestsShareOneWorkerAndKeepOnlyTheLatestWaitingValue() async {
        var seen: [Int] = []
        var waiting: [CheckedContinuation<Void, Never>] = []
        let work = LatestWork<Int> { value in
            seen.append(value)
            await withCheckedContinuation { waiting.append($0) }
        }

        work.submit(0)
        await until { !waiting.isEmpty }
        for value in 1...100 { work.submit(value) }

        XCTAssertEqual(seen, [0])
        XCTAssertEqual(waiting.count, 1)

        waiting.removeFirst().resume()
        await until { waiting.count == 1 }
        XCTAssertEqual(seen, [0, 100])
        XCTAssertEqual(waiting.count, 1)

        waiting.removeFirst().resume()
        await until { work.isIdle }
        XCTAssertEqual(seen, [0, 100])
    }

    func testDiscardingWaitingWorkLetsTheActiveOperationFinish() async {
        var seen: [Int] = []
        var waiting: CheckedContinuation<Void, Never>?
        let work = LatestWork<Int> { value in
            seen.append(value)
            await withCheckedContinuation { waiting = $0 }
        }

        work.submit(0)
        await until { waiting != nil }
        work.submit(1)
        work.discardWaiting()
        waiting?.resume()

        await until { work.isIdle }
        XCTAssertEqual(seen, [0])
    }

    private func until(_ condition: @escaping @MainActor () -> Bool, file: StaticString = #filePath, line: UInt = #line) async {
        for _ in 0..<10_000 {
            if condition() { return }
            await Task.yield()
        }
        XCTFail("condition did not become true", file: file, line: line)
    }
}
