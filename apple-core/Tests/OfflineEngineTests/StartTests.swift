import AVFoundation
@testable import OfflineCore
import XCTest
@testable import OfflineEngine

/// Where a film really starts. Its picture says whether the clock of the player tells the truth.
@MainActor final class StartTests: XCTestCase {
    private static let film = Task { try await NumberedFilm.make(seconds: 40) }
    private static let whole = 20
    private struct NoPicture: Error {}

    /// Where the film began to run, its first picture, and what the clock said just then.
    private func start(at place: Double, written: Int, protected: Bool = false, waits: Bool = false, file: URL? = nil, _ meanwhile: (SystemEngine) -> Void = { _ in }) async throws -> (began: Double, picture: Double, said: Double) {
        let server = try await GrowingServer(try await Self.film.value, written: written), engine = SystemEngine()
        defer { engine.close() }
        engine.player.isMuted = true
        if protected {
            engine.open(online: server.url, cookies: [], OnlineLicence(certificate: { throw NoPicture() }, ask: { _, _ in throw NoPicture() }), at: place, playing: !waits)
        } else {
            engine.open(file ?? server.url, cookies: [], at: place, sound: nil, playing: !waits, picture: true)
        }
        let item = try XCTUnwrap(engine.player.currentItem), output = AVPlayerItemVideoOutput(pixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
        item.add(output)
        meanwhile(engine)
        var began: Double?
        for _ in 0..<2500 {
            if waits, engine.isReady, engine.player.rate == 0 {
                XCTAssertEqual(try XCTUnwrap(engine.place), place, accuracy: 0.2, "stands ready somewhere else")
                engine.play()
            }
            if engine.player.rate > 0, let said = engine.place {
                let first = began ?? said
                began = first
                if let picture = output.copyPixelBuffer(forItemTime: item.currentTime(), itemTimeForDisplay: nil) { return (first, NumberedFilm.place(picture), said) }
            }
            try await Task.sleep(for: .milliseconds(4))
        }
        throw NoPicture()
    }

    /// A slow machine gives out no picture of the first seconds, so the picture is held against the clock and not against the start.
    private func check(_ one: (began: Double, picture: Double, said: Double), _ place: Double, _ what: String, line: UInt = #line) {
        XCTAssertEqual(one.began, place, accuracy: 1, "began, \(what)", line: line)
        XCTAssertEqual(one.picture, one.said, accuracy: 1, "picture and clock, \(what)", line: line)
    }

    /// The server repacks faster than the film opens, so its list may be long by then.
    func testARepackedFilmStartsAtItsBeginningHoweverLongItsListIs() async throws {
        for written in [1, 3, 6, 12, 18, Self.whole] { check(try await start(at: 0, written: written), 0, "\(written) pieces") }
    }
    func testAFilmGoesOnWhereItWasLeft() async throws {
        for (place, written) in [(0.3, 12), (10, 12), (10, Self.whole), (30, 18)] { check(try await start(at: place, written: written), place, "\(written) pieces") }
    }
    /// In a party the film opens paused and the time line starts it.
    func testAFilmThatWaitsForTheOthersStandsAtItsPlace() async throws {
        for (place, written) in [(0.0, 3), (0, 12), (0, Self.whole), (10, 12)] { check(try await start(at: place, written: written, waits: true), place, "\(written) pieces") }
    }
    func testAMoveBeforeTheFilmIsThereWins() async throws {
        for (from, to) in [(0.0, 0.0), (10, 0), (0, 10)] { check(try await start(at: from, written: 12) { $0.seek(to, exact: true) }, to, "from \(from)") }
    }
    /// The film under protection is an open one here; only its way through the engine is tried.
    func testAFilmOfAServiceStartsAtItsPlace() async throws {
        for place in [0.0, 10] { check(try await start(at: place, written: Self.whole, protected: true), place, "whole list") }
    }
    func testAFilePlayedAsItIsStartsAtItsPlace() async throws {
        let film = try await Self.film.value, file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString + ".mp4")
        try film.pieces.reduce(film.head, +).write(to: file)
        defer { try? FileManager.default.removeItem(at: file) }
        for place in [0.0, 10] { check(try await start(at: place, written: 1, file: file), place, "file") }
    }
}
