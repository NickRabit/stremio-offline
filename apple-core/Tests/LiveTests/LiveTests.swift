import AVFoundation
import XCTest
@testable import OfflineCore
@testable import OfflineEngine

/// Plays real files from a running server through the whole chain. Runs only when it is told where:
/// `ATV_SERVER=http://localhost:28211 ATV_COOKIES=<file with "name=value; …"> swift test --filter LiveTests`, against a server with test data only.
@MainActor final class LiveTests: XCTestCase {
    private struct Kept: SessionStore {
        let cookies: [String: String]
        func load(_ base: String) -> [String: String] { cookies }
        func save(_ base: String, _ cookies: [String: String]) {}
    }

    private func client() throws -> Client {
        let given = ProcessInfo.processInfo.environment
        guard let server = given["ATV_SERVER"].flatMap(Address.init), let file = given["ATV_COOKIES"] else { throw XCTSkip("no server given") }
        let pairs = try String(contentsOfFile: file, encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines).components(separatedBy: "; ").map { $0.split(separator: "=", maxSplits: 1).map(String.init) }
        return Client(server, transport: Web(), store: Kept(cookies: Dictionary(uniqueKeysWithValues: pairs.map { ($0[0], $0[1]) })))
    }

    private func until(_ what: String, _ player: PlayerModel, _ seconds: Double = 20, _ holds: () -> Bool) async {
        let end = Date().addingTimeInterval(seconds)
        while Date() < end, !holds() {
            if let trouble = player.trouble { return XCTFail("\(what): \(trouble)") }
            try? await Task.sleep(for: .milliseconds(30))
        }
        if !holds() { XCTFail("did not happen: \(what), at \(player.position), \(player.descriptor["mode"].string ?? "?")") }
    }

    private func open(_ client: Client, _ path: String, _ prepares: ((CMFormatDescription, Double?) async -> Void)? = nil) async throws -> (TitleModel, PlayerModel, SystemEngine) {
        let page = TitleModel(client, .file(path), account: Account(try await client.me()), preferences: Preferences(), Texts("en"))
        var order: PlayOrder?
        page.begin = { order = $0 }
        await page.load()
        page.start()
        for _ in 0..<200 where order == nil { try await Task.sleep(for: .milliseconds(20)) }
        let engine = SystemEngine()
        engine.player.isMuted = true
        engine.prepares = prepares
        let player = PlayerModel(client, engine, try XCTUnwrap(order, path), preferences: Preferences(), Texts("en"), capabilities: SystemEngine.capabilities())
        await player.start()
        return (page, player, engine)
    }

    /// A film under FairPlay, which only a real device or a Mac can show: `ATV_ONLINE=<kind>/<id>?addon=<key>` names one a service offers.
    func testAProtectedFilmPlaysMovesAndGoesOnFromItsPlace() async throws {
        guard let listed = ProcessInfo.processInfo.environment["ATV_ONLINE"] else { throw XCTSkip("no protected film given") }
        let client = try client()
        let raws = try await client.json("/api/streams/" + listed).items
        let source = try XCTUnwrap(Online.offer(raws, protected: true).compactMap { Source($0) }.first { $0.raw["kind"].string == "online" }, "nothing on offer")
        var place = 0.0
        for start in [0.0, 600] {
            let engine = SystemEngine()
            engine.player.isMuted = true
            let order = PlayOrder(source: source, start: start, name: "Film", line: "", poster: nil, key: "live:online", kind: "movie", videoId: "live",
                                  keeper: PlayKeeper(client, .title("live:online", stableKey: "live", mediaSource: nil), server: nil), episode: nil)
            let player = PlayerModel(client, engine, order, preferences: Preferences(["audioLanguage": "cs", "subtitleLanguage": "cs"]), Texts("en"), capabilities: SystemEngine.capabilities())
            await player.start()
            await until("starts at \(start)", player) { player.position > start + 3 && !player.loading }
            XCTAssertGreaterThan(engine.player.currentItem?.presentationSize.width ?? 0, 0)
            XCTAssertLessThan(player.position, start + 12)
            print("online:", engine.player.currentItem?.presentationSize ?? .zero, "of", player.duration, "sounds", player.descriptor["audioTracks"].items.map { $0["language"].words },
                  "subtitles", player.descriptor["subtitleTracks"].items.map { "\($0["language"].words)\($0["forced"].isTrue ? " forced" : "")" }, "key", engine.player.currentItem?.accessLog()?.events.last?.indicatedBitrate ?? 0)
            player.seek(start + 900)
            await until("moves from \(start)", player) { player.position > start + 902 && !player.loading }
            XCTAssertLessThan(player.position, start + 912)
            place = player.position
            await player.close()
        }
        XCTAssertGreaterThan(place, 1500)
    }

    /// Starts, plays, moves, closes, and goes on from the same place.
    private func walk(_ path: String, _ expected: String) async throws {
        let client = try client()
        try await client.forget(["file:" + path])
        let (page, player, engine) = try await open(client, path)
        await until("\(path) starts", player) { player.position > 1 && !player.loading }
        XCTAssertGreaterThan(engine.player.currentItem?.presentationSize.width ?? 0, 0, path)
        player.seek(60)
        await until("\(path) moves", player) { player.position > 61 && !player.loading }
        XCTAssertLessThan(player.position, 66, path)
        let mode = player.descriptor["mode"].string ?? ""
        XCTAssertEqual(mode, expected, path)
        await player.close()
        await page.refresh()
        let left = try XCTUnwrap(page.resume?.position, path)
        XCTAssertEqual(left, player.position, accuracy: 1, path)

        let (_, again, _) = try await open(client, path)
        await until("\(path) goes on", again) { again.position > left + 1 && !again.loading }
        XCTAssertLessThan(again.position, left + 6, path)
        print("\(path): \(mode), left at \(Int(left)), went on at \(Int(again.position))")
        await again.close()
        try await client.forget(["file:" + path])
    }

    func testDirectFilm() async throws { try await walk("Formats/t-h264-aac.mp4", "direct") }
    func testDirectHDR() async throws { try await walk("Formats/t-hevc10-eac3.mp4", "direct") }
    func testRepackedFilm() async throws { try await walk("Formats/t-h264-ac3-subs.mkv", "remux") }
    func testRepackedHDR() async throws { try await walk("Formats/t-hevc10-eac3.mkv", "remux") }
    func testConvertedFilm() async throws { try await walk("Formats/t-xvid-mp3.avi", "transcode") }
    /// The player shows no picture of the file itself, so the server has to repack it.
    func testFilmWithoutAPicture() async throws { try await walk("Formats/u-hev1.mp4", "remux") }

    /// The television learns the kind of picture before the film starts; the frame rate of a repacked film is not known.
    func testThePictureIsToldBeforeTheFilmStarts() async throws {
        for (path, hdr, rate) in [("Formats/t-hevc10-eac3.mkv", true, nil), ("Formats/t-h264-ac3-subs.mkv", false, nil), ("Formats/t-hevc10-eac3.mp4", true, 24.0)] as [(String, Bool, Double?)] {
            var told: [(CMFormatDescription, Double?)] = [], place = 0.0
            var engine: SystemEngine?
            let (_, player, made) = try await open(try client(), path) { format, rate in
                told.append((format, rate))
                place = engine?.player.rate ?? 0 > 0 ? 1 : 0
            }
            engine = made
            await until("\(path) starts", player) { player.position > 0.5 && !player.loading }
            XCTAssertEqual(told.count, 1, path)
            XCTAssertEqual(place, 0, path)
            let transfer = told.first.flatMap { CMFormatDescriptionGetExtension($0.0, extensionKey: kCMFormatDescriptionExtension_TransferFunction) } as? String
            XCTAssertEqual(transfer == kCMFormatDescriptionTransferFunction_SMPTE_ST_2084_PQ as String, hdr, path)
            XCTAssertEqual(told.first?.1, rate, path)
            XCTAssertEqual(player.descriptor["playing"]["frameRate"].double, 24, "\(path): the server knows the rate")
            await player.close()
        }
    }

    /// Sound the player cannot open comes converted, with all its speakers, at the start and after a move.
    func testConvertedSoundKeepsItsSpeakers() async throws {
        for path in ["Formats/t-hevc10-truehd.mkv", "Formats/t-hevc10-dts.mkv"] {
            let (_, player, engine) = try await open(try client(), path)
            await until("starts", player) { player.position > 1 }
            XCTAssertEqual(player.badges.first { $0.hasPrefix("AAC") }, "AAC 5.1", path)
            var heard: [UInt32?] = [await speakers(engine)]
            player.seek(60)
            await until("moved", player) { player.position > 61 && !player.loading }
            heard.append(await speakers(engine))
            XCTAssertEqual(heard, [6, 6], path)
            XCTAssertNil(player.trouble)
            await player.close()
        }
    }

    /// AVPlayer tells the format of a stream's sound a moment after it starts to play it.
    private func speakers(_ engine: SystemEngine) async -> UInt32? {
        for _ in 0..<100 {
            for track in engine.player.currentItem?.tracks ?? [] {
                guard let sound = track.assetTrack, sound.mediaType == .audio, let format = try? await sound.load(.formatDescriptions).first else { continue }
                return CMAudioFormatDescriptionGetStreamBasicDescription(format)?.pointee.mChannelsPerFrame
            }
            try? await Task.sleep(for: .milliseconds(30))
        }
        return nil
    }

    func testTwoSounds() async throws {
        let (_, player, engine) = try await open(try client(), "Formats/u-two-audio.mp4")
        await until("starts", player) { player.position > 1 }
        XCTAssertEqual(player.sounds.count, 2)
        let other = 1 - player.sound
        await player.choose(.sound(other))
        await until("changed", player) { player.sound == other && !player.loading }
        XCTAssertEqual(player.descriptor["mode"].string, "direct")
        XCTAssertNotNil(engine.player.currentItem)
        await player.close()
    }

    func testSubtitlesOfTheFile() async throws {
        let (_, player, _) = try await open(try client(), "Formats/t-h264-ac3-subs.mkv")
        await until("starts", player) { player.position > 1 }
        print(player.subtitles.map(\.label))
        let first = try XCTUnwrap(player.subtitles.dropFirst().first)
        await player.choose(first.id)
        await until("draws a line", player, 30) { !player.cue.isEmpty }
        print("line:", player.cue, "at", player.position)
        await player.close()
    }
}
