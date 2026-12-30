import OfflineCore
@testable import OfflinePhone
import XCTest

final class PagePlaceTests: XCTestCase {
    private var root: URL!
    private var store: PocketStore!

    override func setUp() {
        root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        store = PocketStore(root, server: "http://tv.test:8090", account: "owner")
    }

    override func tearDown() {
        try? FileManager.default.removeItem(at: root)
    }

    func testAValidPlaceReadsTheMessageAndWritesItsAddress() throws {
        let place = try XCTUnwrap(PagePlace([
            "view": "favorites", "list": "watch later", "filter": "movies",
            "title": ["type": "series", "id": "tt1", "season": 2, "episode": 4],
        ]))
        XCTAssertEqual(place.view, .favorites)
        XCTAssertEqual(place.list, "watch later")
        XCTAssertEqual(place.filter, "movies")
        XCTAssertEqual(place.title, .init(type: "series", id: "tt1", season: 2, episode: 4))
        XCTAssertEqual(WebAddress.query(place),
                       "?open=title&type=series&id=tt1&season=2&episode=4&under=favorites&list=watch%20later&filter=movies")
        XCTAssertNotNil(WebAddress.url("http://tv.test:8090", place))
    }

    func testUnknownViewsTraversalMoreThanOneDetailAndLongStringsAreRefused() {
        XCTAssertNil(PagePlace(["view": "elsewhere"]))
        XCTAssertNil(PagePlace(["view": "library", "file": "../Film.mp4"]))
        XCTAssertNil(PagePlace(["view": "library", "folder": "A/../B"]))
        XCTAssertNil(PagePlace(["view": "library", "file": "Film.mp4", "folder": "Films"]))
        XCTAssertNil(PagePlace(.object(["view": "home", "list": .string(String(repeating: "a", count: 1025))])))
        XCTAssertNil(PagePlace(.object(["view": "resume", "filter": "series",
                                        "file": .string(String(repeating: "a", count: 1025))])))
    }

    func testResumeAndFavoritesAcceptOnlyTheRealFilters() throws {
        for view in ["resume", "favorites"] {
            for filter in ["all", "movies", "series"] {
                let place = try XCTUnwrap(PagePlace(["view": .string(view), "filter": .string(filter)]))
                XCTAssertEqual(place.filter, filter)
            }
            let old = try XCTUnwrap(PagePlace(["view": .string(view), "filter": "movie"]))
            XCTAssertNil(old.filter)
            let unknown = try XCTUnwrap(PagePlace(["view": .string(view), "filter": "shorts"]))
            XCTAssertNil(unknown.filter)
        }
    }

    func testALibraryFileIsItsReadyTitleWithIdentityAndOtherwiseItsFile() throws {
        let guessed = try keep("Films/Guessed.mp4", type: "movie", id: "tt1")
        let place = PocketPlaces(store).toDevice(PagePlace(view: .library, file: guessed.path))
        XCTAssertEqual(place, PagePlace(view: .library, title: .init(type: "movie", id: "tt1")))

        let unknown = try keep("Home/Clip.mp4")
        XCTAssertEqual(PocketPlaces(store).toDevice(PagePlace(view: .library, file: unknown.path)),
                       PagePlace(view: .library, file: unknown.path))
    }

    func testAMediaServerItemUsesItsLibraryAndItemAndAShowUsesItsSeriesId() throws {
        let movie = try keep("Films/Movie.mp4", type: "movie", id: "tt1",
                             wish: ["kind": "catalogue", "remote": ["libraryId": "lib", "itemId": "movie-item"]])
        let episode = try keep("Shows/Show/S1E2.mp4", type: "series", id: "tt2", season: 1, episode: 2,
                               wish: ["kind": "catalogue", "remote": ["libraryId": "lib", "itemId": "episode-2", "seriesId": "show-id"]])
        let places = PocketPlaces(store)

        XCTAssertEqual(places.toDevice(PagePlace(view: .library, item: .init(library: "lib", item: "movie-item"))),
                       PagePlace(view: .library, title: .init(type: "movie", id: movie.subject!.id)))
        XCTAssertEqual(places.toDevice(PagePlace(view: .library, item: .init(library: "lib", item: "show-id"))),
                       PagePlace(view: .library, title: .init(type: "series", id: episode.subject!.id)))
        XCTAssertEqual(places.toDevice(PagePlace(view: .library, item: .init(library: "lib", item: "episode-2"))),
                       PagePlace(view: .library, title: .init(type: "series", id: episode.subject!.id, season: 1, episode: 2)))
    }

    func testASeriesHereOnlyInPartOpensTheEpisodeOrFallsBackToTheShow() throws {
        let episode = try keep("Shows/Show/S1E2.mp4", type: "series", id: "tt9", season: 1, episode: 2)
        let places = PocketPlaces(store)
        XCTAssertEqual(places.toDevice(PagePlace(view: .library, title: .init(type: "series", id: "tt9", season: 1, episode: 2))),
                       PagePlace(view: .library, title: .init(type: "series", id: "tt9", season: 1, episode: 2)))
        XCTAssertEqual(places.toDevice(PagePlace(view: .library, title: .init(type: "series", id: "tt9", season: 1, episode: 1))),
                       PagePlace(view: .library, title: .init(type: "series", id: "tt9")))
        XCTAssertEqual(episode.path, "Shows/Show/S1E2.mp4")
    }

    func testAMissingDetailUsesAnOfflinePageOrHome() {
        let places = PocketPlaces(store)
        XCTAssertEqual(places.toDevice(PagePlace(view: .library, file: "Missing.mp4")), PagePlace(view: .library))
        XCTAssertEqual(places.toDevice(PagePlace(view: .search)), PagePlace(view: .search))
        XCTAssertEqual(places.toDevice(PagePlace(view: .downloads, title: .init(type: "movie", id: "tt404"))),
                       PagePlace(view: .downloads))
        XCTAssertEqual(places.toDevice(PagePlace(view: .catalog, title: .init(type: "movie", id: "tt404"))),
                       PagePlace(view: .home))
    }

    func testDevicePathsGetTheMarkAndCatalogueTitlesStay() throws {
        let film = try keep("Films/Film.mp4", type: "movie", id: "tt1")
        let places = PocketPlaces(store)
        let file = PagePlace(view: .library, file: film.path)
        XCTAssertEqual(places.toDevice(file), PagePlace(view: .library, title: .init(type: "movie", id: "tt1")))
        XCTAssertEqual(places.toServer(file), PagePlace(view: .library, file: PocketShelf.mark + "/Films/Film.mp4"))
        XCTAssertEqual(places.toServer(PagePlace(view: .library, folder: "Films")),
                       PagePlace(view: .library, folder: PocketShelf.mark + "/Films"))
        let title = PagePlace(view: .catalog, title: .init(type: "movie", id: "tt1"))
        XCTAssertEqual(places.toServer(title), title)
    }

    func testAFolderThatHoldsAReadyTitleLiesOnTheDevice() throws {
        _ = try keep("Films/Film.mp4", type: "movie", id: "tt1")
        XCTAssertEqual(PocketPlaces(store).toDevice(PagePlace(view: .library, folder: "Films")),
                       PagePlace(view: .library, folder: "Films"))
    }

    func testPocketViewsKeepTheirFilterAndListInBothDirections() {
        let places = PocketPlaces(store)
        for view in [Page.resume, .favorites, .lists] {
            let place = PagePlace(view: view, list: view == .lists ? nil : "lst_1", filter: view == .lists ? nil : "movies")
            XCTAssertEqual(places.toDevice(place), place)
            XCTAssertEqual(places.toServer(place), place)
        }
    }

    func testAListDetailWithoutACopyFallsBackToLists() {
        let places = PocketPlaces(store)
        XCTAssertEqual(places.toDevice(PagePlace(view: .lists, list: "lst_missing")), PagePlace(view: .lists))
        store.write("copy-lists", [
            "at": "now",
            "lists": [["id": "lst_1", "name": "List", "sort": "manual", "own": true, "editable": true,
                       "owner": ["id": "u", "name": "Ada"], "pinned": false, "count": 0, "posters": [], "updatedAt": "now"]],
            "items": ["lst_1": ["at": "now", "items": []]],
        ])
        XCTAssertEqual(places.toDevice(PagePlace(view: .lists, list: "lst_1")),
                       PagePlace(view: .lists, list: "lst_1"))
    }

    private func keep(_ path: String, type: String? = nil, id: String? = nil, season: Int? = nil,
                      episode: Int? = nil, wish: JSON = .null) throws -> PocketTitle {
        let added = "2026-01-01T00:00:00.000Z"
        var title = PocketTitle(path: path, addedAt: added)
        let folders = [
            JSON.object(["kind": "folder", "path": .string(String(path.split(separator: "/")[0])),
                         "titleType": type == "series" ? "series" : .null,
                         "titleId": type == "series" ? JSON.string(id ?? "") : .null]),
        ]
        let file: JSON = [
            "kind": "file", "path": .string(path), "label": .string(path),
            "titleType": type.map(JSON.string) ?? .null, "titleId": id.map(JSON.string) ?? .null,
            "season": season.map { .number(Double($0)) } ?? .null,
            "episode": episode.map { .number(Double($0)) } ?? .null,
        ]
        title["trail"] = .array(folders + [file])
        title["wish"] = wish
        title.state = .ready
        _ = try store.prepare(title.id)
        try Data([1]).write(to: store.file(title))
        store.put(title)
        return title
    }
}
