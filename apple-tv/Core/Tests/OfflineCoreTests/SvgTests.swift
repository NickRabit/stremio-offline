import XCTest
@testable import OfflineCore

final class SvgTests: XCTestCase {
    private func numbers(_ path: String) -> [Double] { path.split(separator: " ").compactMap { Double($0) } }

    func testCommandsBecomeAbsolute() {
        XCTAssertEqual(SvgPath.absolute("M1 2l3 4h-1.5v.5H0V0z"), "M 1.0 2.0 L 4.0 6.0 L 2.5 6.0 L 2.5 6.5 L 0.0 6.5 L 0.0 0.0 Z")
        XCTAssertEqual(SvgPath.absolute("m1 1 2 0-1-1zm1 1h1"), "M 1.0 1.0 L 3.0 1.0 L 2.0 0.0 Z M 2.0 2.0 L 3.0 2.0", "after closing, the next move counts from the beginning")
        XCTAssertEqual(SvgPath.absolute("M0 0c1 0 2 1 2 2s1 2 2 2"), "M 0.0 0.0 C 1.0 0.0 2.0 1.0 2.0 2.0 C 2.0 3.0 3.0 4.0 4.0 4.0")
        XCTAssertEqual(SvgPath.absolute("M.5.5-.5-.5"), "M 0.5 0.5 L -0.5 -0.5")
    }

    func testArcs() {
        // Half a circle from the left to the right goes over the top in two quarters; the flags may stand without spaces.
        let half = numbers(SvgPath.absolute("M0 5a5 5 0 0110 0"))
        XCTAssertEqual(half.count, 14)
        XCTAssertEqual(half[6], 5, accuracy: 1e-9)
        XCTAssertEqual(half[7], 0, accuracy: 1e-9)
        XCTAssertEqual(Array(half.suffix(2)), [10, 5])
        // Too small a radius grows, and a turned ellipse still ends where it should.
        XCTAssertEqual(Array(numbers(SvgPath.absolute("M0 0A1 1 0 0 0 10 0")).suffix(2)), [10, 0])
        XCTAssertEqual(Array(numbers(SvgPath.absolute("M0 0A4 2 30 1 1 3 3")).suffix(2)), [3, 3])
    }

    func testEveryPictureOfAnAccountCanBeDrawn() throws {
        let folder = URL(filePath: #filePath).appending(path: "../../../../../web/public/avatars").standardized
        let files = try FileManager.default.contentsOfDirectory(at: folder, includingPropertiesForKeys: nil).filter { $0.pathExtension == "svg" }
        XCTAssertGreaterThan(files.count, 90)
        for file in files {
            let picture = try XCTUnwrap(SvgPicture(Data(contentsOf: file)), file.lastPathComponent)
            XCTAssertEqual(picture.side, 32)
            for shape in picture.shapes {
                XCTAssertTrue(shape.path.hasPrefix("M "), file.lastPathComponent)
                XCTAssertTrue(numbers(shape.path).allSatisfy { $0 > -3 && $0 < 35 }, "\(file.lastPathComponent) leaves its field")
            }
        }
    }
}
