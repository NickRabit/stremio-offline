import Foundation
import OfflineCore
@testable import OfflinePhone
import XCTest

@MainActor final class PageStandTests: XCTestCase {
    private let base = "http://tv.test:8090"
    private let server = FakeServer()
    private let store = MemoryStore()
    private var roots: [URL] = []

    override func setUp() {
        super.setUp()
        Words.use()
        server.on("GET /api/status", ["status": "ok", "version": "1"])
    }

    override func tearDown() {
        for root in roots { try? FileManager.default.removeItem(at: root) }
        roots = []
        super.tearDown()
    }

    func testAnAnswerWithAStandKeepsTheObjectUnread() throws {
        let object: JSON = ["view": "favorites", "filter": "series", "top": 320, "other": ["kept": true]]
        let answer: JSON = ["busy": false, "stand": object]
        XCTAssertEqual(try XCTUnwrap(PageStand(answer)).json, object)
    }

    func testAnAnswerWithoutAStandHasNothingToHandOver() {
        XCTAssertNil(PageStand(["busy": false]))
    }

    func testAStandThatIsNotAnObjectIsIgnored() {
        XCTAssertNil(PageStand(["busy": false, "stand": "favorites"]))
        XCTAssertNil(PageStand(["busy": false, "stand": ["favorites"]]))
        XCTAssertNil(PageStand(["busy": false, "stand": 12]))
        XCTAssertNil(PageStand(["busy": false, "stand": .null]))
    }

    func testAStandMustBeUnderFourKilobytes() {
        let empty: JSON = ["x": ""]
        let overhead = empty.data.count
        let tooLarge: JSON = ["x": .string(String(repeating: "a", count: 4_096 - overhead))]
        XCTAssertEqual(tooLarge.data.count, 4_096)
        XCTAssertNil(PageStand(["busy": false, "stand": tooLarge]))

        let fitting: JSON = ["x": .string(String(repeating: "a", count: 4_095 - overhead))]
        XCTAssertEqual(fitting.data.count, 4_095)
        XCTAssertNotNil(PageStand(["busy": false, "stand": fitting]))
    }

    func testTheNewPageGetsTheStandOnceAfterTheExchange() async throws {
        let (made, _, original, _) = try await serverWithDevice()
        made.moved(to: PagePlace(view: .favorites, filter: "series"))
        await made.openPocket()
        guard let arriving = made.arriving else { return XCTFail("no device page") }
        let stand = try XCTUnwrap(PageStand(["busy": false, "stand": ["view": "favorites", "filter": "series", "top": 320]]))

        XCTAssertNil(made.takeStand(for: original), "not handed to the page that left")
        XCTAssertNil(made.takeStand(for: arriving), "not handed before the exchange")

        made.arrived(arriving, stand: stand)
        XCTAssertNil(made.takeStand(for: original), "not handed to the old page after the exchange")
        made.network(isThere: false)
        XCTAssertEqual(made.takeStand(for: arriving), stand)
        XCTAssertNil(made.takeStand(for: arriving), "used only once")
    }

    func testAnotherAccountDoesNotGetTheStand() async throws {
        let (made, choices, _, root) = try await serverWithDevice()
        let other = PocketStore(root, server: base, account: "2")
        try addFilm(to: other)
        choices["pocket"] = "2"
        await made.openPocket()
        guard let arriving = made.arriving else { return XCTFail("no device page") }
        XCTAssertEqual(arriving.account.raw["id"].text, "2")
        let stand = try XCTUnwrap(PageStand(["busy": false, "stand": ["view": "favorites", "top": 320]]))

        made.arrived(arriving, stand: stand)
        XCTAssertNil(made.takeStand(for: arriving))
    }

    private func serverWithDevice() async throws -> (Entrance, MemoryChoices, Session, URL) {
        let root = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        roots.append(root)
        let choices = MemoryChoices(["server": base])
        let made = Entrance(store: store, choices: choices, language: "en", pockets: { client, account in
            PocketKeeper(client, PocketStore(root, server: client.address.base, account: account),
                         carrier: IdleCarrier(), look: { _ in nil }, room: { 0 })
        }, make: { [self] address in
            Client(address, transport: server, store: store)
        })
        store.kept[base] = [Client.sessionCookie: "a", Client.deviceCookie: "d1"]
        server.on("GET /api/auth/me", ["id": "1", "username": "Ada"])
        server.on("GET /api/settings", ["uiLanguage": "en"])
        await made.open()
        guard case .inside(let original) = made.place, let keeper = original.keeper else {
            XCTFail("not signed in")
            throw TestError.missing
        }
        try addFilm(to: keeper.store)
        return (made, choices, original, root)
    }

    private func addFilm(to pocketStore: PocketStore) throws {
        var title = PocketTitle(path: "Films/Sintel.mp4", addedAt: "2026-01-01T00:00:00.000Z")
        title.state = .ready
        _ = try pocketStore.prepare(title.id)
        try Data([1]).write(to: pocketStore.file(title))
        pocketStore.put(title)
    }

    private enum TestError: Error { case missing }

    private final class IdleCarrier: PocketCarrier {
        var told: ((String, PocketNews) -> Void)?
        func carry(_ id: String, _ request: URLRequest, resume: Bool) {}
        func stop(_ id: String) {}
        func carried() async -> [String: Bool] { [:] }
    }
}
