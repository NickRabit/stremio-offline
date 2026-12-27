import XCTest
@testable import OfflineCore

@MainActor final class ServerReturnTests: XCTestCase {
    private var waits: [Double] = []
    private var answers: [Bool] = []
    /// Waits as long as there are answers prepared.
    private lazy var outage = ServerReturn { [unowned self] in
        if answers.isEmpty { throw CancellationError() }
        waits.append($0)
    }
    private func comes(_ said: [Bool]) async -> Bool {
        answers = said
        return await outage.comes { answers.removeFirst() }
    }

    func testAsksLessAndLessOften() async {
        let back = await comes([false, false, false, false, false, true])
        XCTAssertTrue(back)
        XCTAssertEqual(waits, [3, 6, 12, 24, 30, 30])
    }

    func testSaysSoOnceForEachOutage() async {
        var back = await comes([true])
        XCTAssertTrue(back)
        back = await comes([true, true])
        XCTAssertFalse(back)
        back = await comes([true, false, true])
        XCTAssertTrue(back)
        outage.read()
        back = await comes([true])
        XCTAssertTrue(back)
        XCTAssertEqual(waits.last, 3)
    }
}
