import XCTest
@testable import OfflinePhone

final class CrossingTests: XCTestCase {
    private let clock = ContinuousClock()

    func testNoPathGoesToTheDeviceAfterTwoSeconds() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.path(isThere: false, at: at)
        XCTAssertEqual(crossing.wish, .nothing)
        XCTAssertEqual(crossing.nextLook, at.advanced(by: .seconds(2)))
        crossing.look(at: at.advanced(by: .seconds(2)))
        XCTAssertEqual(crossing.wish, .goToDevice)
        XCTAssertNil(crossing.nextLook)
    }

    func testASilentServerIsOfferedAtOnceAndTakenAfterThirtySeconds() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.probeFailed(at: at)
        XCTAssertEqual(crossing.wish, .offerDevice)
        XCTAssertEqual(crossing.nextLook, at.advanced(by: .seconds(30)))
        crossing.look(at: at.advanced(by: .seconds(29)))
        XCTAssertEqual(crossing.wish, .offerDevice)
        crossing.probeFailed(at: at.advanced(by: .seconds(10)))
        XCTAssertEqual(crossing.nextLook, at.advanced(by: .seconds(30)))
        crossing.look(at: at.advanced(by: .seconds(30)))
        XCTAssertEqual(crossing.wish, .goToDevice)
    }

    func testAnAnswerClearsTheOfferWithoutTouchingThePage() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.probeFailed(at: at)
        crossing.look(at: at.advanced(by: .seconds(29)))
        XCTAssertEqual(crossing.wish, .offerDevice)
        crossing.probeVerified(at: at.advanced(by: .seconds(29)))
        XCTAssertEqual(crossing.wish, .nothing)
        XCTAssertNil(crossing.nextLook)
    }

    func testAHandChosenOfflineStaysUntilAskedBack() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.choseOffline(at: at)
        XCTAssertEqual(crossing.wish, .goToDevice)
        crossing.showing(.device, at: at.advanced(by: .seconds(1)))
        crossing.probeVerified(at: at.advanced(by: .seconds(2)))
        XCTAssertEqual(crossing.wish, .offerServer)
        crossing.asksBack(at: at.advanced(by: .seconds(3)))
        XCTAssertEqual(crossing.wish, .goToServer)
        crossing.showing(.server, at: at.advanced(by: .seconds(4)))
        XCTAssertEqual(crossing.wish, .nothing)
    }

    func testAHeldPageWaitsForTheWholeStateAtItsEnd() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.held(true, at: at)
        crossing.path(isThere: false, at: at)
        crossing.look(at: at.advanced(by: .seconds(2)))
        XCTAssertEqual(crossing.wish, .nothing)

        crossing.held(false, at: at.advanced(by: .seconds(3)))
        XCTAssertEqual(crossing.wish, .goToDevice)

        crossing = Crossing(opens: true)
        crossing.held(true, at: at)
        crossing.probeFailed(at: at)
        crossing.probeVerified(at: at.advanced(by: .seconds(31)))
        crossing.held(false, at: at.advanced(by: .seconds(32)))
        XCTAssertEqual(crossing.wish, .nothing)
    }

    func testNothingSavedNeverStartsACrossing() {
        let at = clock.now
        var crossing = Crossing(opens: false)
        crossing.path(isThere: false, at: at)
        crossing.probeFailed(at: at)
        XCTAssertEqual(crossing.wish, .nothing)
        XCTAssertNil(crossing.nextLook)
    }

    func testInactiveTimeDoesNotSwitchAnOutageUntilFailureIsSeenAgain() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.probeFailed(at: at)
        crossing.active(false, at: at.advanced(by: .seconds(1)))
        crossing.active(true, at: at.advanced(by: .seconds(3600)))
        XCTAssertEqual(crossing.wish, .nothing)
        XCTAssertNil(crossing.nextLook)

        crossing.probeFailed(at: at.advanced(by: .seconds(3600)))
        XCTAssertEqual(crossing.wish, .goToDevice, "the first outage instant is kept")
    }

    func testInactiveTimeDoesNotSwitchAMissingPathUntilItIsSeenAgain() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.path(isThere: false, at: at)
        crossing.active(false, at: at.advanced(by: .seconds(1)))
        crossing.active(true, at: at.advanced(by: .seconds(3600)))
        XCTAssertEqual(crossing.wish, .nothing)
        XCTAssertNil(crossing.nextLook)

        crossing.path(isThere: false, at: at.advanced(by: .seconds(3600)))
        XCTAssertEqual(crossing.wish, .goToDevice)
    }

    func testAPathThatComesBackStartsItsClockAgain() {
        let at = clock.now
        var crossing = Crossing(opens: true)
        crossing.path(isThere: false, at: at)
        crossing.path(isThere: true, at: at.advanced(by: .seconds(1)))
        XCTAssertEqual(crossing.wish, .nothing)
        XCTAssertNil(crossing.nextLook)
        crossing.path(isThere: false, at: at.advanced(by: .seconds(2)))
        XCTAssertEqual(crossing.nextLook, at.advanced(by: .seconds(4)))
    }

    func testADeviceReturnsAfterVerificationAndARefusalAlsoLeavesIt() {
        let at = clock.now
        var crossing = Crossing(opens: true, shown: .device)
        crossing.probeFailed(at: at)
        XCTAssertEqual(crossing.wish, .nothing)
        crossing.probeVerified(at: at.advanced(by: .seconds(1)))
        XCTAssertEqual(crossing.wish, .goToServer)

        crossing.showing(.device, at: at.advanced(by: .seconds(2)))
        crossing.probeRefused(at: at.advanced(by: .seconds(3)))
        XCTAssertEqual(crossing.wish, .goToServer)

        crossing = Crossing(opens: true)
        crossing.choseOffline(at: at)
        crossing.showing(.device, at: at.advanced(by: .seconds(1)))
        crossing.probeRefused(at: at.advanced(by: .seconds(2)))
        XCTAssertEqual(crossing.wish, .goToServer, "a refusal also ends a hand-chosen stay")
    }

    func testAPathChangeNeedsAVerifiedAnswerBeforeReturning() {
        let at = clock.now
        var crossing = Crossing(opens: true, shown: .device)
        crossing.probeVerified(at: at)
        crossing.path(isThere: false, at: at.advanced(by: .seconds(1)))
        XCTAssertEqual(crossing.wish, .nothing)
        crossing.path(isThere: true, at: at.advanced(by: .seconds(2)))
        XCTAssertEqual(crossing.wish, .nothing)
        crossing.probeVerified(at: at.advanced(by: .seconds(3)))
        XCTAssertEqual(crossing.wish, .goToServer)
    }
}
