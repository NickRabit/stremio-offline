import Foundation
import XCTest
@testable import OfflinePhone
@testable import OfflineCore

final class BaseTests: XCTestCase {
    private var root: URL {
        URL(filePath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
    }

    override class func setUp() {
        super.setUp()
        Words.use()
    }

    func testReadsTextsOnlyTheWebHas() {
        XCTAssertEqual(Texts("cs")("settings_section_users"), "Uživatelé")
        XCTAssertEqual(Texts("en")("settings_section_users"), "Users")
    }

    /// Every text the shared package asks for by name exists in the phone's set.
    func testEveryNamedTextExists() throws {
        let folder = root.appending(path: "apple-core/Sources/OfflineCore")
        let english = Texts("en")
        var names = Set<String>()
        for case let file as URL in FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil) ?? .init() where file.pathExtension == "swift" {
            let code = try String(contentsOf: file, encoding: .utf8)
            for found in code.matches(#"texts(?:\.count)?\((?:[a-zA-Z.!]+ \? )?"([a-z0-9_]+)"(?: : "([a-z0-9_]+)")?"#) {
                names.formUnion(found.dropFirst().compactMap { $0 })
            }
        }
        XCTAssertGreaterThan(names.count, 40)
        for name in names.sorted() where !name.hasSuffix("_") {
            XCTAssertTrue(english.has(name) || english.has(name + "#other"), name)
        }
    }

    func testEveryIconHasAPath() {
        for icon in Icon.allCases {
            XCTAssertTrue(icon.path.hasPrefix("M"), "\(icon)")
            if let filled = icon.filled { XCTAssertTrue(filled.hasPrefix("M"), "\(icon)") }
        }
    }

    func testEveryLanguageHasTheSameTextNames() throws {
        let folder = root.appending(path: "ios/Phone/Sources/OfflinePhone/Resources")
        func names(_ language: String) throws -> Set<String> {
            let data = try Data(contentsOf: folder.appending(path: "texts-\(language).json"))
            let texts = try JSONDecoder().decode([String: String].self, from: data)
            return Set(texts.keys.map { String($0.split(separator: "#", maxSplits: 1)[0]) })
        }
        let expected = try names("en")
        for language in Texts.languages {
            XCTAssertEqual(try names(language), expected, language)
        }
    }
}
