import XCTest
@testable import OfflineCore

final class BaseTests: XCTestCase {
    private var root: URL { URL(filePath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent() }

    /// Colours, icons and texts come from the Android TV app. This fails when they were changed there and not carried over.
    func testLookAndTextsAreThoseOfTheTelevision() throws {
        let check = Process(), said = Pipe()
        check.executableURL = URL(filePath: "/usr/bin/env")
        check.arguments = ["python3", root.appending(path: "apple-tv/sync_tv.py").path, "--check"]
        check.standardOutput = said
        check.standardError = said
        try check.run()
        let words = String(decoding: said.fileHandleForReading.readDataToEndOfFile(), as: UTF8.self)
        check.waitUntilExit()
        XCTAssertEqual(check.terminationStatus, 0, words)
    }

    /// Every text the code asks for by name exists.
    func testEveryNamedTextExists() throws {
        let folders = ["apple-core/Sources/OfflineCore", "apple-tv/App"].map { root.appending(path: $0) }
        var names = Set<String>()
        for folder in folders {
            for case let file as URL in FileManager.default.enumerator(at: folder, includingPropertiesForKeys: nil) ?? .init() where file.pathExtension == "swift" {
                let code = try String(contentsOf: file, encoding: .utf8)
                for found in code.matches(#"texts(?:\.count)?\((?:[a-zA-Z.!]+ \? )?"([a-z0-9_]+)"(?: : "([a-z0-9_]+)")?"#) { names.formUnion(found.dropFirst().compactMap { $0 }) }
            }
        }
        XCTAssertGreaterThan(names.count, 40)
        for name in names.sorted() where !name.hasSuffix("_") { XCTAssertTrue(english.has(name) || english.has(name + "#other"), name) }
    }

    func testEveryLanguageHasTheTexts() {
        for language in Texts.languages { XCTAssertNotEqual(Texts(language)("player_still_watching_title"), "player_still_watching_title", language) }
        XCTAssertEqual(Texts("cs-CZ").language, "cs")
        XCTAssertEqual(Texts("pt-br").language, "pt-BR")
        XCTAssertEqual(Texts("ja").language, "en")
    }

    func testFillsInValuesAndPlurals() {
        XCTAssertEqual(english("tv_detail_watched", 42), "42 % watched")
        XCTAssertEqual(Texts.form(3, "cs"), "few")
        XCTAssertEqual(Texts.form(12, "pl"), "many")
        XCTAssertEqual(Texts.form(21, "ru"), "one")
    }

    func testReadsWhatThePersonTypedAsAnAddress() {
        XCTAssertEqual(Address(" 192.168.1.5:8080 ")?.base, "http://192.168.1.5:8080")
        XCTAssertEqual(Address("HTTPS://Films.example/app/")?.base, "https://Films.example/app")
        let films = Address("http://nas/app")!
        XCTAssertTrue(films.isSame(Address("HTTP://NAS:80/app/")!))
        for other in ["https://nas/app", "http://nas:8090/app", "http://nas", "http://nas/App"] { XCTAssertFalse(films.isSame(Address(other)!), other) }
        for wrong in ["", "ftp://films.example", "http://", "http://me:secret@films.example"] { XCTAssertNil(Address(wrong), wrong) }
    }

    func testStaysOnItsOwnServer() {
        let address = Address("http://films.example/app")!
        XCTAssertEqual(address.url("/api/home")?.absoluteString, "http://films.example/app/api/home")
        XCTAssertNil(address.url("http://other.example/x"))
        XCTAssertNil(address.url("//other.example/x"))
    }

    func testLabels() {
        XCTAssertEqual(Labels.runtime("PT2H16M"), "2 h 16 min")
        XCTAssertEqual(Labels.runtime("95 min"), "1 h 35 min")
        XCTAssertEqual(Labels.runtime(45), "45 min")
        XCTAssertEqual(Labels.code(1, 2), "S01E02")
        XCTAssertEqual(Labels.size(4_300_000_000, Texts("cs")), "4,3 GB")
        XCTAssertEqual(Labels.clock(3725), "1:02:05")
        XCTAssertEqual(Labels.clock(65), "01:05")
        XCTAssertEqual(Labels.clock(65, long: true), "0:01:05")
        XCTAssertEqual(Labels.facts(["releaseInfo": "2008-", "genres": ["Animation", "Oddity"], "runtime": "10 min", "imdbRating": "6.4"], english), "2008 · Animation · Oddity · 10 min · ★ 6.4")
    }

    func testReadsAnAnswerOfAnyShape() throws {
        let value = try JSON(data: Data(#"{"a":1,"b":true,"c":"x","d":[1,null],"e":1.5}"#.utf8))
        XCTAssertEqual(value["a"].int, 1)
        XCTAssertNil(value["a"].bool)
        XCTAssertNil(value["b"].int)
        XCTAssertEqual(value["d"].items.count, 2)
        XCTAssertEqual(value["missing"]["deeper"], .null)
        XCTAssertEqual(try JSON(data: value.data), value)
    }

    func testReadsSubtitles() {
        let cues = Cues("WEBVTT\n\n1\n00:01.000 --> 00:02.500 line:90%\n<i>Hello</i> &amp; goodbye\n\nNOTE nothing\n\n01:00:00,000 --> 01:00:01,000\nLate", offset: 10)
        XCTAssertEqual(cues.all.count, 2)
        XCTAssertEqual(cues.at(11.5), "Hello & goodbye")
        XCTAssertEqual(cues.at(12.5), "")
        XCTAssertEqual(cues.at(3610), "Late")
    }
}
