import OfflineCore
@testable import OfflinePhone
import XCTest

/// What the web hears from the device when there is no server.
final class PocketTests: XCTestCase {
    private var root: URL!
    private var store: PocketStore!
    private var server: PocketServer!
    private let clock = Clock()

    final class Clock: @unchecked Sendable { var now = Date(timeIntervalSince1970: 1_800_000_000) }

    override func setUp() {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        store = PocketStore(root, server: "http://home:8080", account: "ada")
        store.write("account", ["username": "ada", "role": "admin", "language": "en"])
        store.write("settings", ["trackProgress": true, "uiLanguage": "en"])
        store.write("libraries", [["id": "lib_1", "name": "Films", "rights": ["manageFiles": true, "editMetadata": true]], ["id": "lib_2", "name": "Empty"]])
        let clock = clock
        server = PocketServer(store, version: "1", now: { clock.now })
    }

    override func tearDown() { try? FileManager.default.removeItem(at: root) }

    @discardableResult
    private func film(_ path: String, id: String? = nil, state: PocketTitle.State = .ready, file: Bool = true, size: Int = 10) throws -> PocketTitle {
        try keep(path, [["kind": "folder", "path": .string(String(path.split(separator: "/")[0])), "name": .string(String(path.split(separator: "/")[0]))]],
                 ["titleType": id == nil ? .null : "movie", "titleId": id.map(JSON.string) ?? .null], state: state, file: file, size: size)
    }

    func testAPlaceTheServerDidNotTakeWaitsForItButIsNoFilmOfTheDevice() {
        let answer = shelf("POST", "/api/progress", ["key": "movie:tt9", "path": "Films/Nine.mkv", "position": 600, "duration": 1200, "final": true])
        XCTAssertEqual(answer.status, 204)
        XCTAssertEqual(store.read("events").items.map { $0["body"]["position"] }, [600])
        XCTAssertEqual(store.read("events").items.map { $0["body"]["path"] }, ["Films/Nine.mkv"])
        XCTAssertTrue(read("/api/progress").items.isEmpty)
    }

    func testAPlacePutAsideKeepsTheTimeItWasSentAt() {
        let earlier = PocketServer.stamp(clock.now.addingTimeInterval(-5)), later = PocketServer.stamp(clock.now.addingTimeInterval(60))
        let body: JSON = ["key": "movie:tt9", "position": 600, "duration": 1200, "final": true]
        _ = shelf("POST", "/api/progress", body.with("at", .string(earlier)))
        _ = shelf("POST", "/api/progress", body.with("key", "movie:tt8").with("at", .string(later)))
        let events = store.read("events").items
        XCTAssertEqual(events.map { $0["at"].words }, [earlier, PocketServer.stamp(clock.now)])
        XCTAssertTrue(events.allSatisfy { $0["body"]["at"].isNull })
    }

    func testAnEndThatCouldNotBeWrittenIsWrittenTheNextTime() throws {
        try film("Films/One.mp4")
        let body: JSON = ["key": "file:Films/One.mp4", "path": "Films/One.mp4", "position": 99, "duration": 100, "final": true]
        let file = store.folder(of: "x").deletingLastPathComponent().deletingLastPathComponent().appending(path: "events.json")
        try FileManager.default.createDirectory(at: file.appending(path: "in the way"), withIntermediateDirectories: true)
        _ = server.answer(PocketRequest("POST", ["api", "progress"], [:], body))
        XCTAssertTrue(store.read("events").items.isEmpty)
        try FileManager.default.removeItem(at: file)
        _ = server.answer(PocketRequest("POST", ["api", "progress"], [:], body))
        XCTAssertEqual(store.read("events").items.count, 1)
    }

    @discardableResult
    func testASoundTheViewerUnderstandsIsKeptWithTheFilmAndCanBeTakenBack() throws {
        var title = try film("Films/One.mp4")
        title["playback"] = ["duration": 100, "audioTrack": 0, "audioTracks": [["index": 0, "codec": "aac"], ["index": 1, "language": "en"]]]
        store.put(title)
        let say = { (body: JSON) in self.shelf("POST", "/api/playback/pocket-\(title.id)/understood", body) }
        let sound = { self.shelf("POST", "/api/playback", ["sourceId": .string(title.id), "audioLanguage": "cs"]).said["audioTracks"].items[0] }

        XCTAssertEqual(say(["audioTrack": 0, "understood": true]).said, ["understood": true])
        XCTAssertEqual(sound(), ["index": 0, "codec": "aac", "said": true])
        XCTAssertEqual(PocketStore(root, server: "http://home:8080", account: "ada").title(title.id)?["playback"]["audioTracks"].items[0]["said"], true)
        let row = shelf("POST", "/api/library/source", ["path": .string(title.path)]).said
        XCTAssertEqual(row["audioLanguages"], ["en"], "the word of the viewer is no fact about the file")

        XCTAssertEqual(say(["audioTrack": 0, "understood": false]).said, ["understood": false])
        XCTAssertEqual(sound(), ["index": 0, "codec": "aac"])

        for body: JSON in [["audioTrack": 1, "understood": true], ["audioTrack": 2, "understood": true], ["audioTrack": 0], ["understood": true]] {
            XCTAssertEqual(say(body).status, 400, "\(body)")
        }
        XCTAssertEqual(shelf("POST", "/api/playback/pocket-gone/understood", ["audioTrack": 0, "understood": true]).status, 404)
    }

    func testEpisodesInAFolderGoByTheirNumbersAndShowTheirOwnPicture() throws {
        for (number, name) in [(2, "Alpha"), (1, "Zulu"), (3, "Mike")] {
            var title = try episode("Show", 1, number)
            title["trail"] = .array(title.trail.dropLast() + [title.item.with("catalogName", .string(name))])
            title["about"] = ["meta": ["videos": [["season": 1, "episode": .number(Double(number)), "thumbnail": .string("/still-\(number)")]]]]
            store.put(title)
        }
        let rows = read("/api/library/browse?path=Show/Season%201")["items"].items
        XCTAssertEqual(rows.map { $0["episode"] }, [1, 2, 3])
        XCTAssertEqual(rows.map { $0["poster"] }, ["/still-1", "/still-2", "/still-3"])
    }

    func testAVideoWithoutAPictureShowsTheOneOfItsFolder() throws {
        var title = try film("Two Sounds/Two Sounds.mkv")
        title["trail"] = .array([title.trail[0].with("poster", "/folder").with("wide", "/folder-wide"), title.item.with("poster", .null).with("wide", .null)])
        store.put(title)
        let card = home("recent")[0]
        XCTAssertEqual([card["poster"], card["wide"]], ["/folder", "/folder-wide"])
        XCTAssertEqual(server.shelf["posters"], ["/folder"])
    }

    private func episode(_ show: String, _ season: Int, _ episode: Int, id: String? = "tt9") throws -> PocketTitle {
        let folder = "\(show)/Season \(season)"
        return try keep("\(folder)/S\(season)E\(episode).mp4",
                        [["kind": "folder", "path": .string(show), "name": .string(show), "fileCount": 99, "titleType": id == nil ? .null : "series", "titleId": id.map(JSON.string) ?? .null],
                         ["kind": "folder", "path": .string(folder), "name": .string("Season \(season)"), "fileCount": 50]],
                        ["season": .number(Double(season)), "episode": .number(Double(episode)), "titleType": id == nil ? .null : "series", "titleId": id.map(JSON.string) ?? .null])
    }

    private func keep(_ path: String, _ folders: [JSON], _ more: [String: JSON], state: PocketTitle.State = .ready, file: Bool = true, size: Int = 10) throws -> PocketTitle {
        clock.now += 60
        var title = PocketTitle(path: path, addedAt: PocketServer.stamp(clock.now))
        let name = String(path.split(separator: "/").last!.dropLast(4))
        let own: [String: JSON] = ["kind": "file", "path": .string(path), "label": .string(name), "size": .number(Double(size)), "season": .null, "episode": .null]
        title["trail"] = .array(folders + [.object(own.merging(more) { $1 })])
        title["libraryId"] = "lib_1"
        title["size"] = .number(Double(size))
        title["source"] = ["sourceId": "old", "stableKey": "f:1", "behaviorHints": ["filename": .string(name)]]
        title["playback"] = ["id": "old", "duration": 100, "audioTracks": [["index": 0]], "sidecarUrl": "/api/x"]
        title["subtitles"] = [["lang": "cs", "file": "subtitle-0.vtt"]]
        title.state = state
        _ = try store.prepare(title.id)
        if file { try Data(count: size).write(to: store.file(title)) }
        store.put(title)
        return title
    }

    private func ask(_ method: String, _ path: String, _ body: JSON? = nil) -> PocketAnswer {
        server.answer(PocketRequest(method, URL(string: "pocket://phone" + path)!, body: body?.data))
    }
    private func read(_ path: String) -> JSON { if case .json(let value) = ask("GET", path).body { value } else { .null } }
    private func paths(_ path: String) -> [String] { read(path)["items"].items.map { $0["path"].words } }
    private func home(_ row: String) -> [JSON] { read("/api/home")["rows"][row]["items"].items }

    func testTheAccountIsNarrowAndSaysThatNoServerIsBehindIt() {
        let me = read("/api/auth/me")
        XCTAssertEqual(me["username"], "ada")
        XCTAssertEqual(me["pocket"], true)
        XCTAssertEqual(me["role"], "user")
    }

    func testWithoutAServerTheDeviceIsOneLibraryAsItIsBesideOne() throws {
        for (library, name, id) in [("lib_1", "Arrival", "tt1"), ("lib_2", "Sintel", "tt2")] {
            _ = try keep("\(library)/\(name)/\(name).mp4", [["kind": "library", "path": .string(library), "name": "Words of the server"],
                ["kind": "folder", "path": .string("\(library)/\(name)"), "name": .string(name)]], ["titleType": "movie", "titleId": .string(id)])
        }
        XCTAssertEqual(read("/api/libraries").items.count, 0, "their names say nothing here")
        XCTAssertEqual(paths("/api/library/browse"), ["lib_1/Arrival/Arrival.mp4", "lib_2/Sintel/Sintel.mp4"])
        XCTAssertEqual(shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)").said["items"].items.map { $0["path"].words },
                       paths("/api/library/browse").map { PocketShelf.mark + "/" + $0 })
    }

    func testAnUnsavedListIsReportedAndProgressAnswers507() throws {
        let blocked = store.folder.appending(path: "blocked.json")
        try FileManager.default.createDirectory(at: blocked, withIntermediateDirectories: true)
        XCTAssertFalse(store.write("blocked", ["saved": true]))
        XCTAssertFalse(store.change("blocked") { _ in ["saved": true] })

        try film("Films/One.mp4", id: "tt1")
        let progress = store.folder.appending(path: "progress.json")
        try FileManager.default.createDirectory(at: progress, withIntermediateDirectories: true)
        let answer = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 40, "duration": 100])
        XCTAssertEqual(answer.status, 507)
    }

    func testBulkMarksAndForgettingAnswer507WhenProgressWasNotWritten() throws {
        let progress = store.folder.appending(path: "progress.json")
        try FileManager.default.createDirectory(at: progress, withIntermediateDirectories: true)
        let marked = ask("POST", "/api/watched", ["type": "movie", "id": "tt1", "watched": true])
        XCTAssertEqual(marked.status, 507)
        let forgotten = ask("POST", "/api/progress/forget", ["keys": ["movie:tt1"]])
        XCTAssertEqual(forgotten.status, 507)
    }

    func testAKnownShowSaysSoAndItsSeasonsDoNot() throws {
        try episode("Show", 1, 1)
        try episode("Unknown", 1, 1, id: nil)
        let rows = read("/api/library/browse")["items"].items
        XCTAssertEqual(rows.map { $0["match"] }, ["matched", .null])
        XCTAssertEqual([rows[0]["titleType"], rows[0]["titleId"]], ["series", "tt9"])
        XCTAssertTrue(read("/api/library/browse?path=Show")["items"].items[0]["match"].isNull)
    }

    func testATitleFromASourceIsToldToTheServerByItsPlaceInTheCatalogueAndAFileByItsPath() throws {
        var title = try episode("Show", 1, 2)
        title["wish"] = ["kind": "catalogue", "title": "Show", "poster": "https://example.org/p.jpg"]
        store.put(title)
        try film("Sintel/Sintel.mp4", id: "tt1")
        for path in ["Show/Season 1/S1E2.mp4", "Sintel/Sintel.mp4"] {
            for position in [96, 99] {
                _ = ask("POST", "/api/progress", ["key": .string("file:" + path), "path": .string(path), "poster": "/api/library/thumb?kept=x-1",
                                                  "title": "S1E2", "position": .number(Double(position)), "duration": 100])
                clock.now += 5
            }
        }
        let events = store.read("events").items
        XCTAssertEqual(events.map { $0["key"] }, ["series:tt9:1:2", "file:Sintel/Sintel.mp4"])
        XCTAssertEqual(events.map { $0["body"]["key"] }, events.map { $0["key"] })
        XCTAssertEqual(events[0]["body"]["poster"], "https://example.org/p.jpg")
        XCTAssertEqual(events[0]["body"]["title"], "Show")
        XCTAssertTrue(events[0]["body"]["path"].isNull)
        XCTAssertTrue(events[1]["body"]["poster"].isNull)
        XCTAssertEqual(events[1]["body"]["path"], "Sintel/Sintel.mp4")
        _ = ask("POST", "/api/watched", ["type": "series", "id": "local:Show", "scope": "episode", "season": 1, "episode": 2, "watched": true])
        XCTAssertEqual(store.read("events").items.last?["body"]["id"], "tt9")
    }

    func testAFileOfTheLibraryIsTheTitleItWasIdentifiedAs() throws {
        for number in 1...2 {
            var title = try episode("Group", 1, number, id: nil)
            title["trail"] = [["kind": "folder", "path": "Group", "name": "Group"], ["kind": "folder", "path": "Group/Show", "name": "Show"],
                              title.item.with("path", .string("Group/Show/E\(number).mp4")).with("season", .null).with("episode", .null)]
            title["path"] = .string("Group/Show/E\(number).mp4")
            title["identity"] = ["path": title["path"], "key": "Group/Show", "file": true, "kind": "series", "match": "matched",
                                 "parsed": ["title": "Show", "season": 1, "episode": .number(Double(number))], "bound": ["type": "series", "id": "tt5", "name": "Show"]]
            title["about"] = ["meta": ["id": "tt5", "description": "Words.", "videos": [["season": 1, "episode": .number(Double(number))]]]]
            store.put(title)
        }
        XCTAssertEqual(store.titles.map(\.progressKey).sorted(), ["series:tt5:1:1", "series:tt5:1:2"])
        XCTAssertEqual(store.titles[0].showFolder?["path"], "Group/Show")
        let folder = read("/api/library/identity?path=Group%2FShow")
        XCTAssertEqual(folder["bound"]["id"], "tt5")
        XCTAssertEqual(folder["file"], false)
        XCTAssertTrue(folder["parsed"]["episode"].isNull)
        XCTAssertEqual(ask("GET", "/api/library/identity?path=Group").status, 404)
        XCTAssertEqual(read("/api/local-streams/series/tt5%3A1%3A2").items.map { $0["localPath"] }, ["Group/Show/E2.mp4"])
        XCTAssertEqual(read("/api/meta/series/tt5")["videos"].items.count, 2)
        XCTAssertEqual(ask("GET", "/api/meta/movie/tt5").status, 503)
    }

    func testAFolderShowsOnlyWhatIsHereWithItsOwnCount() throws {
        try episode("Show", 1, 1)
        try episode("Show", 1, 4)
        try film("Sintel/Sintel.mp4")
        XCTAssertEqual(paths("/api/library/browse?limit=60&sort=name&order=asc"), ["Show", "Sintel"])
        XCTAssertEqual(read("/api/library/browse")["items"].items[0]["fileCount"], 2)
        XCTAssertEqual(paths("/api/library/browse?path=Show"), ["Show/Season 1"])
        XCTAssertEqual(paths("/api/library/browse?path=Show%2FSeason+1"), ["Show/Season 1/S1E1.mp4", "Show/Season 1/S1E4.mp4"])
    }

    func testSearchGoesThroughTheWholeFolderWithoutAccentsAndPagesWork() throws {
        try film("Příběh/Příběh hraček.mp4")
        try film("Sintel/Sintel.mp4")
        XCTAssertEqual(paths("/api/library/browse?query=pribeh%20hra"), ["Příběh/Příběh hraček.mp4"])
        XCTAssertEqual(paths("/api/library/browse?limit=1&skip=1&order=asc"), ["Sintel"])
        XCTAssertEqual(read("/api/library/browse?limit=1")["total"], 2)
    }

    func testAFileThatIsNotReadyOrWentMissingIsNotOffered() throws {
        try film("A/A.mp4", state: .loading)
        try film("B/B.mp4", file: false)
        XCTAssertEqual(paths("/api/library/browse"), [])
        XCTAssertTrue(home("recent").isEmpty)
    }

    func testAFilmPlaysFromTheDeviceWithItsSubtitles() throws {
        let title = try film("Sintel/Sintel.mp4")
        guard case .json(let source) = ask("POST", "/api/library/source", ["path": "Sintel/Sintel.mp4"]).body else { return XCTFail() }
        XCTAssertEqual(source["stableKey"], "f:1")
        XCTAssertEqual(source["subtitles"].items.map { $0["lang"] }, ["cs"])
        let answer = ask("POST", "/api/playback", ["sourceId": source["sourceId"]])
        XCTAssertEqual(answer.status, 201)
        guard case .json(let session) = answer.body else { return XCTFail() }
        XCTAssertEqual(session["mode"], "direct")
        XCTAssertEqual(session["duration"], 100)
        XCTAssertTrue(session["sidecarUrl"].isNull)
        XCTAssertEqual(ask("GET", session["url"].words).body, .file(store.file(title)))
        XCTAssertEqual(ask("GET", source["subtitles"].items[0]["url"].words + "?offset=1").type, "text/vtt; charset=utf-8")
        XCTAssertEqual(ask("POST", "/api/playback/\(session["id"].words)/ping").status, 204)
        XCTAssertEqual(ask("POST", "/api/playback", ["sourceId": "other"]).status, 404)
    }

    func testAKeptCopyStartsWithTheSoundThatIsAskedFor() throws {
        var title = try film("Sintel/Sintel.mp4")
        title["playback"] = ["duration": 100, "audioTrack": 0, "audioTracks": [["index": 0, "language": "cs"], ["index": 1, "language": "en"]]]
        store.put(title)
        func sound(_ asked: JSON) -> Int? {
            guard case .json(let session) = ask("POST", "/api/playback", asked.with("sourceId", .string(title.id))).body else { return nil }
            return session["audioTrack"].int
        }
        XCTAssertEqual(sound([:]), 0)
        XCTAssertEqual(sound(["audioLanguage": "en"]), 1)
        XCTAssertEqual(sound(["audioLanguage": "de"]), 0)
        XCTAssertEqual(sound(["audioLanguage": "en", "audioTrack": 0]), 0)
    }

    func testAPlaceIsKeptOnceUnderTheTitleAndWaitsForTheServer() throws {
        try film("Sintel/Sintel.mp4", id: "tt1")
        for position in [40, 50] { _ = ask("POST", "/api/progress", ["key": "file:Sintel/Sintel.mp4", "title": "Sintel", "position": .number(Double(position)), "duration": 100]) }
        XCTAssertEqual(read("/api/progress/file%3ASintel%2FSintel.mp4")["position"], 50)
        XCTAssertEqual(read("/api/progress/movie%3Att1")["position"], 50)
        XCTAssertEqual(read("/api/library/browse?path=Sintel")["items"].items[0]["progress"], ["position": 50, "duration": 100])
        XCTAssertEqual(store.read("events").items.map { $0["body"]["position"] }, [50])
    }

    func testTheFirstSecondsDoNotMoveAPlaceAndTheEndMarksTheTitle() throws {
        try film("Sintel/Sintel.mp4", id: "tt1")
        _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 50, "duration": 100])
        _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 3, "duration": 100])
        XCTAssertEqual(read("/api/progress/movie%3Att1")["position"], 50)
        _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 97, "duration": 100])
        XCTAssertTrue(read("/api/progress/movie%3Att1").isNull)
        XCTAssertEqual(read("/api/watched/title/movie/tt1")["watched"], true)
        XCTAssertTrue(home("resume").isEmpty)
        // A second viewing does not take the finished one back.
        _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 40, "duration": 100])
        XCTAssertEqual(store.read("events").items.map { $0["body"]["position"] }, [97, 40])
        // The credits tell the end several times, a second end is a second play.
        for position in [96, 98] { _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": .number(Double(position)), "duration": 100]) }
        XCTAssertEqual(store.read("events").items.map { $0["body"]["position"] }, [97, 96])
    }

    func testTheEndKeepsItsNameWhileItsAnswerIsOnTheWay() throws {
        try film("Sintel/Sintel.mp4", id: "tt1")
        _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 97, "duration": 100])
        let first = store.read("events")
        clock.now += 20
        _ = ask("POST", "/api/progress", ["key": "movie:tt1", "position": 99, "duration": 100])
        XCTAssertEqual(store.read("events"), first, "a new name or time would be a second play")
    }

    func testTheShelfShowsEveryTitleOnce() throws {
        for number in 1...3 { try episode("Show", 1, number) }
        try film("Sintel/Sintel.mp4", id: "tt1")
        for title in store.ready {
            var title = title
            title["trail"] = .array(title.trail.map { $0.with("poster", .string("/api/library/thumb?kept=\(title.id)-\($0["path"].words)")) })
            store.put(title)
        }
        XCTAssertEqual(server.shelf["posters"].items.count, 2)
        XCTAssertEqual(server.shelf["titles"], 2)
    }

    func testTrackingTurnedOffKeepsNothing() throws {
        try film("Sintel/Sintel.mp4")
        store.write("settings", ["trackProgress": false])
        _ = ask("POST", "/api/progress", ["key": "file:Sintel/Sintel.mp4", "position": 50, "duration": 100])
        XCTAssertTrue(read("/api/progress").items.isEmpty)
        XCTAssertTrue(store.read("events").items.isEmpty)
    }

    func testHomeGoesOnWithTheNextEpisodeThatIsHere() throws {
        for number in [1, 2, 5] { try episode("Show", 1, number) }
        _ = ask("POST", "/api/progress", ["key": "series:tt9:1:1", "position": 99, "duration": 100])
        XCTAssertEqual(home("resume").map { $0["episode"] }, [2])
        clock.now += 60
        _ = ask("POST", "/api/progress", ["key": "series:tt9:1:2", "position": 99, "duration": 100])
        XCTAssertEqual(home("resume").map { $0["episode"] }, [5])
        clock.now += 60
        _ = ask("POST", "/api/progress", ["key": "series:tt9:1:5", "position": 60, "duration": 100])
        XCTAssertEqual(home("resume").map { $0["progress"]["position"] }, [60])
        XCTAssertEqual(home("resume")[0]["series"], "Show")
    }

    func testResumeReachesPastHomeAndFiltersBeforePaging() throws {
        store.write("progress", [:])
        for number in 1...24 {
            let title = try film("Films/Film \(number).mp4", id: "movie\(number)")
            store.change("progress") { rows in
                rows.with(title.progressKey, ["updatedAt": .string(String(format: "2026-01-01T00:%02d:00.000Z", number)),
                                               "position": 40, "duration": 100])
            }
        }
        for (name, id) in [("Show One", "one"), ("Show Two", "two")] {
            let title = try keep("\(name)/Season 1/S01E01.mp4",
                                 [["kind": "folder", "path": .string(name), "name": .string(name),
                                   "titleType": "series", "titleId": .string("series-\(id)")]],
                                 ["season": 1, "episode": 1, "titleType": "series", "titleId": .string("series-\(id)")])
            store.change("progress") { rows in
                rows.with(title.progressKey, ["updatedAt": "2026-01-01T00:30:00.000Z", "position": 40, "duration": 100])
            }
        }

        XCTAssertEqual(home("resume").count, 20)
        XCTAssertEqual(read("/api/resume?limit=120")["items"].items.count, 26)
        XCTAssertEqual(read("/api/resume?filter=series&skip=1&limit=1")["total"], 2)
        XCTAssertEqual(read("/api/resume?filter=series&skip=1&limit=1")["items"].items.count, 1)
        XCTAssertEqual(read("/api/resume?filter=movies&skip=23&limit=1")["items"].items[0]["identity"]["id"].string, "movie1",
                       "the filter applies before skip and limit")
        XCTAssertEqual(read("/api/resume?limit=999")["items"].items.count, 26)
    }

    func testAnEpisodeOnHomeShowsItsOwnPicture() throws {
        var title = try episode("Show", 1, 1)
        title["about"] = ["meta": ["videos": [["season": 1, "episode": 1, "thumbnail": "/api/library/thumb?kept=x.still.jpg"]]]]
        store.put(title)
        XCTAssertEqual(home("recent").map { $0["wide"].words }, ["/api/library/thumb?kept=x.still.jpg"])
    }

    func testHomeHasABannerWhenTheAccountHasOneAndTwoTitlesHaveAPicture() throws {
        let banner = { self.read("/api/home")["order"].items.map { $0["spotlight"].isTrue } }
        let picture: (PocketTitle) -> Void = { [store] title in
            var title = title
            title["about"] = ["meta": ["videos": [["season": 1, "episode": 1, "thumbnail": "/api/library/thumb?kept=x.still.jpg"]]]]
            store!.put(title)
        }
        store.write("settings", ["homeLayout": ["spotlight": ["resume"]]])
        picture(try episode("Show", 1, 1))
        picture(try episode("Show", 1, 2))
        XCTAssertEqual(banner(), [false, false, false])
        picture(try episode("Another", 1, 1))
        XCTAssertEqual(banner(), [true, true, true])
        store.write("settings", ["homeLayout": ["spotlight": []]])
        XCTAssertEqual(banner(), [false, false, false])
    }

    func testAnUnknownShowKeepsItsEpisodesByTheirFiles() throws {
        try episode("Show", 1, 1, id: nil)
        try episode("Show", 1, 2, id: nil)
        guard case .json(let answer) = ask("POST", "/api/watched", ["type": "series", "id": "local:Show", "scope": "upTo", "season": 1, "episode": 1, "watched": true]).body else { return XCTFail() }
        XCTAssertEqual(answer["episodes"].items.filter { $0["watched"].isTrue }.map { $0["episode"] }, [1])
        XCTAssertEqual(store.read("events").items.map { $0["kind"] }, ["watched"])
    }

    func testTheRowForTonightWaitsUntilThereIsSomethingToChooseFrom() throws {
        for name in ["A", "B", "C"] { try film("\(name)/\(name).mp4") }
        XCTAssertTrue(home("tonight").isEmpty)
        try film("D/D.mp4")
        XCTAssertEqual(home("tonight").count, 4)
        try film("E/E.mp4", id: "tt5")
        XCTAssertEqual(home("tonight").compactMap { $0["title"]["id"].text }, ["tt5"])
        XCTAssertEqual(home("recent").map { $0["label"] }, ["E", "D", "C", "B", "A"])
    }

    func testWhatOnlyTheServerCanDoIsRefusedAndNoPathLeadsOut() throws {
        try film("Sintel/Sintel.mp4")
        XCTAssertEqual(ask("DELETE", "/api/library/item?path=Sintel").status, 503)
        XCTAssertEqual(ask("PATCH", "/api/settings", ["uiLanguage": "cs"]).status, 503)
        for name in ["..-0", "x/../../y-1", "-1", ""] { XCTAssertEqual(ask("GET", "/api/library/thumb?kept=" + name).status, 404) }
        XCTAssertEqual(ask("GET", "/api/media/..%2F..%2Faccount.json").status, 404)
    }

    func testAnotherAccountOnTheSameDeviceSeesNothing() throws {
        try film("Sintel/Sintel.mp4")
        XCTAssertTrue(PocketStore(root, server: "http://home:8080", account: "eva").titles.isEmpty)
        XCTAssertEqual(PocketStore(root, server: "http://home:8080", account: "ada").ready.count, 1)
    }

    func testPartsOfAFile() {
        XCTAssertEqual(ByteRange(nil, of: 10), ByteRange("bytes=x", of: 10))
        XCTAssertEqual(ByteRange("bytes=0-1", of: 10).map { [$0.start, $0.count] }, [0, 2])
        XCTAssertEqual(ByteRange("bytes=4-", of: 10).map { [$0.start, $0.count] }, [4, 6])
        XCTAssertEqual(ByteRange("bytes=8-99", of: 10).map { [$0.start, $0.count] }, [8, 2])
        XCTAssertEqual(ByteRange("bytes=-3", of: 10).map { [$0.start, $0.count] }, [7, 3])
        XCTAssertNil(ByteRange("bytes=10-", of: 10))
        XCTAssertNil(ByteRange("bytes=5-4", of: 10))
    }

    // MARK: One more library beside the server's

    func testTwoFilesOfOneFilmGoOnAsOneCard() throws {
        try film("Films/Arrival 1080p.mp4", id: "tt1")
        try film("Films/Arrival 4K.mp4", id: "tt1")
        store.write("progress", ["movie:tt1": ["position": 40, "duration": 100, "updatedAt": "2026-01-01T00:30:00.000Z"]])
        XCTAssertEqual(home("resume").count, 1)
        XCTAssertEqual(read("/api/resume")["total"], 1)
    }

    private func shelf(_ method: String, _ path: String, _ body: JSON = .null) -> (status: Int, said: JSON) {
        let answer = PocketShelf(server, base: "pocket://phone").answer(method, path, body)
        guard case .json(let said) = answer.body else { return (answer.status, .null) }
        return (answer.status, said)
    }

    func testTheDeviceIsOneLibraryOfFilmsAndShows() throws {
        try film("Films/A/Arrival.mp4", id: "tt1")
        try episode("Show", 1, 1)
        try episode("Show", 1, 2)
        let whole = shelf("GET", "/api/libraries").said
        XCTAssertEqual(whole["path"].string, PocketShelf.mark)
        XCTAssertEqual([whole["fileCount"].int, whole["titles"].int], [3, 2])
        let first = shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)").said
        XCTAssertEqual(first["path"].string, PocketShelf.mark)
        XCTAssertEqual(Set(first["items"].items.compactMap { $0["path"].text }), ["\(PocketShelf.mark)/Films/A/Arrival.mp4", "\(PocketShelf.mark)/Show"])
        let show = shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)%2FShow").said
        XCTAssertEqual(show["items"].items.compactMap { $0["path"].text }, ["\(PocketShelf.mark)/Show/Season 1"])
        XCTAssertEqual(show["items"].items[0]["fileCount"].int, 2)
        let found = shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)&query=arriv").said
        XCTAssertEqual(found["items"].items.compactMap { $0["path"].text }, ["\(PocketShelf.mark)/Films/A/Arrival.mp4"])
    }

    func testHomeVideosKeepTheirFoldersInTheDevicesLibrary() throws {
        let library: JSON = ["kind": "library", "path": "lib_1", "name": "Videos"]
        let folders = { (paths: [String]) -> [JSON] in
            [library] + paths.map { ["kind": "folder", "path": .string($0), "name": .string(String($0.split(separator: "/").last!))] }
        }
        _ = try keep("lib_1/Trips/2019/Beach.mp4", folders(["lib_1/Trips", "lib_1/Trips/2019"]), [:])
        _ = try keep("lib_1/Trips/Garden.mp4", folders(["lib_1/Trips"]), [:])
        _ = try keep("lib_1/Loose.mp4", folders([]), [:])
        _ = try keep("lib_1/Arrival (2016)/Arrival.mp4", folders(["lib_1/Arrival (2016)"]), ["titleType": "movie", "titleId": "tt1"])
        func rows(_ path: String, _ more: String = "") -> [String] {
            shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)\(path)\(more)").said["items"].items
                .compactMap { $0["path"].text.map { String($0.dropFirst(PocketShelf.mark.count)) } }
        }
        XCTAssertEqual(rows(""), ["/lib_1/Trips", "/lib_1/Arrival (2016)/Arrival.mp4", "/lib_1/Loose.mp4"])
        XCTAssertEqual(shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)").said["items"].items[0]["fileCount"].int, 2)
        XCTAssertEqual(rows("/lib_1/Trips"), ["/lib_1/Trips/2019", "/lib_1/Trips/Garden.mp4"])
        XCTAssertEqual(rows("/lib_1/Trips/2019"), ["/lib_1/Trips/2019/Beach.mp4"])
        XCTAssertEqual(rows("", "&query=2019"), ["/lib_1/Trips/2019"])
        XCTAssertEqual(rows("", "&query=arrival"), ["/lib_1/Arrival (2016)/Arrival.mp4"], "a film's own folder is not a second answer")
        XCTAssertEqual(shelf("GET", "/api/libraries").said["titles"].int, 4)
    }

    func testAFilmOfTheShelfPlaysAndItsPlaceIsKeptForTheServer() throws {
        let title = try film("Films/Arrival.mp4", id: "tt1")
        let path = "\(PocketShelf.mark)/Films/Arrival.mp4"
        let source = shelf("POST", "/api/library/source", ["path": .string(path)]).said
        XCTAssertEqual(source["sourceId"].string, "\(PocketShelf.mark)/\(title.id)")
        let subtitle = source["subtitles"].items[0]
        XCTAssertEqual(subtitle["subtitleId"].string, "\(PocketShelf.mark)/\(title.id)-0")
        XCTAssertEqual(subtitle["id"], subtitle["subtitleId"])
        let copy = shelf("GET", "/api/local-streams/movie/tt1").said.items[0]
        XCTAssertEqual(copy["localPath"].string, path)
        let started = shelf("POST", "/api/playback", ["sourceId": source["sourceId"], "subtitleIds": [subtitle["subtitleId"]]])
        XCTAssertEqual(started.status, 201)
        XCTAssertEqual(started.said["url"].string, "pocket://phone/api/media/\(title.id)")
        XCTAssertEqual(started.said["id"].string, "\(PocketShelf.mark)pocket-\(title.id)")
        XCTAssertEqual(started.said["subtitleIds"][subtitle["subtitleId"].words], subtitle["subtitleId"])
        XCTAssertEqual(shelf("POST", "/api/playback/\(PocketShelf.mark)pocket-\(title.id)/ping").status, 204)
        XCTAssertEqual(shelf("POST", "/api/progress", ["key": "movie:tt1", "path": .string(path), "title": "Arrival", "position": 40, "duration": 100]).status, 204)
        let event = store.read("events").items[0]
        XCTAssertEqual(event["body"]["path"].string, "Films/Arrival.mp4", "the server knows the file by its own path")
        XCTAssertFalse(String(decoding: store.read("progress").data, as: UTF8.self).contains(PocketShelf.mark))
    }

    func testAFileNoCatalogueKnowsKeepsItsPlaceUnderItsPath() throws {
        try film("Films/Home video.mp4")
        let key = "file:\(PocketShelf.mark)/Films/Home video.mp4"
        XCTAssertEqual(shelf("POST", "/api/progress", ["key": .string(key), "title": "Home video", "position": 40, "duration": 100]).status, 204)
        XCTAssertEqual(store.read("events").items[0]["key"].string, "file:Films/Home video.mp4")
        let address = "/api/progress/" + key.addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        XCTAssertEqual(shelf("GET", address).said["position"].int, 40)
        XCTAssertEqual(shelf("GET", address).said["key"].string, key)
        let watched = "/api/watched/title/movie/" + "local:\(PocketShelf.mark)/Films/Home video.mp4".addingPercentEncoding(withAllowedCharacters: .alphanumerics)!
        XCTAssertEqual(shelf("GET", watched).said["id"].string, "local:\(PocketShelf.mark)/Films/Home video.mp4")
        XCTAssertEqual(shelf("GET", "https://elsewhere/api/libraries").status, 404)
    }

    func testTheKeptFileSaysWhatItHolds() throws {
        var title = try film("Films/Arrival.mp4", id: "tt1")
        title["source"] = title["source"].with("videoFacts", ["heightPixels": 2160, "codec": "av1"]).with("audioLanguages", ["en"]).with("audioLanguagesGuessed", true)
        title["playback"] = ["duration": 100, "video": "h264", "audio": "aac", "audioTrack": 0, "audioTracks": [["index": 0, "codec": "aac", "channels": 6, "language": "cs"]]]
        title["subtitles"] = [["lang": "cs", "file": "text-0.vtt"], ["lang": "en", "file": "subtitle-1.vtt"]]
        store.put(title)
        func copy() -> JSON { shelf("GET", "/api/local-streams/movie/tt1").said.items[0] }
        XCTAssertEqual(copy()["behaviorHints"]["videoSize"].int, title.size)
        XCTAssertEqual(copy()["videoFacts"]["codec"].string, "h264")
        XCTAssertTrue(copy()["videoFacts"]["heightPixels"].isNull)
        XCTAssertEqual(copy()["audioFacts"]["channels"].int, 6)
        XCTAssertEqual(copy()["audioLanguages"].items.compactMap(\.text), ["cs"])
        XCTAssertFalse(copy()["audioLanguagesGuessed"].isTrue)
        XCTAssertEqual(copy()["subtitleLanguages"].items.compactMap(\.text), ["cs"])
        title["picture"] = ["heightPixels": 1080, "codec": "hevc", "range": "hdr"]
        store.put(title)
        XCTAssertEqual(copy()["videoFacts"]["range"].string, "hdr")
        title["source"] = title["source"].with("audioFacts", ["codec": "eac3"])
        title["playback"] = ["duration": 100, "video": "h264"]
        store.put(title)
        XCTAssertTrue(copy()["audioFacts"].isNull, "nothing of the source it was made from")
        XCTAssertTrue(copy()["audioLanguages"].isNull)
    }

    /// A page takes a missing field for unknown; an empty one of a kind it does not expect breaks it.
    func testWhatIsNotKnownIsLeftOutAsTheServerLeavesItOut() throws {
        var title = try film("Films/Arrival.mp4", id: "tt1")
        title["playback"] = ["duration": 100, "video": "h264", "audio": "aac", "audioTrack": 0, "subtitleTrack": .null, "quality": .null, "audioTracks": [["index": 0, "codec": "aac", "channels": 2]]]
        title["identity"] = title["identity"].with("suggestion", .null).with("bound", ["type": "movie", "id": "tt1", "season": .null, "episode": .null])
        title["about"] = ["meta": ["id": "tt1", "logo": .null], "extras": ["people": [["name": "Somebody", "photo": .null]]]]
        title["trail"] = .array(title.trail.map { $0["kind"].string == "file" ? $0.with("season", .null).with("episode", .null).with("poster", .null).with("year", .null) : $0 })
        store.put(title)
        let path = "\(PocketShelf.mark)/Films/Arrival.mp4"
        let copy = shelf("GET", "/api/local-streams/movie/tt1").said.items[0].fields
        for name in ["audioLanguages", "audioLanguagesGuessed"] { XCTAssertNil(copy?[name], name) }
        XCTAssertNil(shelf("POST", "/api/library/source", ["path": .string(path)]).said.fields?["audioLanguages"])
        let identity = shelf("GET", "/api/library/identity?path=\(PocketShelf.mark)/Films/Arrival.mp4").said
        XCTAssertNil(identity.fields?["suggestion"])
        XCTAssertNil(identity["bound"].fields?["season"])
        XCTAssertNil(read("/api/meta/movie/tt1").fields?["logo"])
        XCTAssertNil(read("/api/meta/movie/tt1/extras")["people"].items[0].fields?["photo"])
        XCTAssertNil(read("/api/home?rows=recent")["rows"]["recent"]["items"].items[0].fields?["poster"])
        let row = shelf("GET", "/api/library/browse?path=\(PocketShelf.mark)/Films").said["items"].items[0].fields
        for name in ["poster", "year", "progress", "knownCount"] { XCTAssertNil(row?[name], name) }
        // These the server says even when they are empty.
        XCTAssertEqual(row?["season"], .null)
        XCTAssertEqual(row?["episode"], .null)
        let started = shelf("POST", "/api/playback", ["sourceId": .string("\(PocketShelf.mark)/\(title.id)")]).said.fields
        XCTAssertEqual(started?["subtitleTrack"], .null)
        XCTAssertEqual(started?["quality"], .null)
        XCTAssertNil(started?["sidecarUrl"])
    }

    func testAPictureHasTheServersClass() {
        XCTAssertEqual(PocketLook.lines(CGSize(width: 3840, height: 1600)), 2160)
        XCTAssertEqual(PocketLook.lines(CGSize(width: 1920, height: 804)), 1080)
        XCTAssertEqual(PocketLook.lines(CGSize(width: 1280, height: 720)), 720)
        XCTAssertEqual(PocketLook.lines(CGSize(width: 320, height: 180)), 180)
    }

    func testAFilmRemovedWhileItPlaysStillTellsTheServerWhereItEnded() throws {
        var title = try film("Films/Arrival.mp4", id: "tt1")
        title["wish"] = ["kind": "catalogue", "title": "Arrival", "poster": "https://server.example/a.jpg"]
        store.put(title)
        store.remove(title.id)
        _ = shelf("POST", "/api/progress", ["key": .string("file:\(PocketShelf.mark)/Films/Arrival.mp4"), "path": "x", "poster": "pocket://phone/x", "title": "Arrival", "position": 50, "duration": 100])
        let event = store.read("events").items.last ?? .null
        XCTAssertEqual(event["key"].string, "movie:tt1")
        XCTAssertTrue(event["body"]["path"].isNull)
        XCTAssertEqual(event["body"]["poster"].string, "https://server.example/a.jpg")
        XCTAssertTrue(store.read("progress")["movie:tt1"].isNull)
    }

    func testCreditsAfterTheServerHeardOfTheEndAreNotASecondPlay() throws {
        try film("Films/Sintel.mp4", id: "tt1")
        let watch = { (position: Double) in
            _ = self.ask("POST", "/api/progress", ["key": "movie:tt1", "position": .number(position), "duration": 5000])
        }
        watch(4900)
        XCTAssertEqual(store.read("events").items.count, 1)
        store.write("events", [])
        clock.now += 400
        watch(4990)
        XCTAssertTrue(store.read("events").items.isEmpty, "the server already counted this play")
        _ = ask("POST", "/api/watched", ["type": "movie", "id": "tt1", "watched": true])
        store.write("events", [])
        watch(4995)
        XCTAssertTrue(store.read("events").items.isEmpty, "a mark is not a new play")

        clock.now += 60
        watch(300)
        clock.now += 60
        watch(4950)
        XCTAssertEqual(store.read("events").items.map { $0["body"]["position"] }, [4950], "watched again")
    }

    func testTheServerHearsOfTheFileThatPlayedWhenAFilmIsHereTwice() throws {
        let small = try film("Films/Sintel small.mp4", id: "tt1"), large = try film("Films/Sintel large.mp4", id: "tt1")
        for title in [small, large] {
            _ = ask("POST", "/api/progress", ["key": .string("file:" + title.path), "path": .string(title.path), "position": 40, "duration": 100])
            XCTAssertEqual(store.read("events").items.last?["key"].string, title.serverKey)
            XCTAssertEqual(store.read("events").items.last?["body"]["path"].string, title.path)
        }
        XCTAssertNotEqual(small.serverKey, large.serverKey)

        store.remove(small.id)
        _ = ask("POST", "/api/progress", ["key": .string("file:" + small.path), "position": 60, "duration": 100])
        XCTAssertEqual(store.read("events").items.last?["key"].string, small.serverKey)
        XCTAssertEqual(store.read("progress")["movie:tt1"]["position"], 60, "the other file of the film goes on from there")
    }

    func testAPlaceIsAskedForByItsAddress() {
        XCTAssertEqual(PocketShelf.progressKey("/api/progress/file%3A--this-device--%2FFilms%2FA.mp4"), "file:Films/A.mp4")
        XCTAssertEqual(PocketShelf.progressKey("/api/progress/movie:tt1"), "movie:tt1")
        XCTAssertNil(PocketShelf.progressKey("/api/progress"))
        XCTAssertNil(PocketShelf.progressKey("/api/library/browse?path=x"))
    }

    func testOnlyTheBeginningOfAPathIsTheMark() {
        XCTAssertEqual(PocketShelf.plain("file:\(PocketShelf.mark)/Films/\(PocketShelf.mark)/A.mp4"), "file:Films/\(PocketShelf.mark)/A.mp4")
        XCTAssertEqual(PocketShelf.plain(PocketShelf.mark), "")
        XCTAssertEqual(PocketShelf.plain("\(PocketShelf.mark)pocket-1"), "pocket-1")
        XCTAssertEqual(PocketShelf.plain("a \(PocketShelf.mark)"), "a \(PocketShelf.mark)")
    }
}
