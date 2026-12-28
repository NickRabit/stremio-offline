import Foundation
import XCTest
@testable import OfflinePhone

final class LifetimeTests: XCTestCase {
    func testABuildFromAComputerOpensUntilItsProfileEnds() throws {
        let list = try PropertyListSerialization.data(fromPropertyList: ["ExpirationDate": Date(timeIntervalSince1970: 1_800_000_000)], format: .xml, options: 0)
        let signed = Data([0x30, 0x82, 1]) + list + Data([0, 7])

        XCTAssertEqual(Lifetime.end(profile: signed, receipt: "sandboxReceipt", build: "1"), "2027-01-15T08:00:00.000Z")
        XCTAssertNil(Lifetime.end(profile: Data([1, 2]), receipt: nil, build: "1"))
    }

    func testABuildFromTestFlightOpensNinetyDaysFromTheMinuteItWasMade() {
        XCTAssertEqual(Lifetime.end(profile: nil, receipt: "sandboxReceipt", build: "202612280600"), "2027-03-28T06:00:00.000Z")
        XCTAssertNil(Lifetime.end(profile: nil, receipt: "sandboxReceipt", build: "17"))
    }

    func testOneFromTheAppStoreAlwaysOpens() {
        XCTAssertEqual(Lifetime.end(profile: nil, receipt: "receipt", build: "202612280600"), "always")
        XCTAssertNil(Lifetime.end(profile: nil, receipt: nil, build: "202612280600"))
    }
}
