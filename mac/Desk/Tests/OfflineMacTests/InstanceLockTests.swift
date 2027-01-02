import Foundation
import XCTest
@testable import OfflineMac

final class InstanceLockTests: XCTestCase {
    func testOneDataFolderHasOneHolder() throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let first = try XCTUnwrap(try InstanceLock(directory))
        XCTAssertNil(try InstanceLock(directory))
        first.release()
        let second = try XCTUnwrap(try InstanceLock(directory))
        second.release()
    }
}
