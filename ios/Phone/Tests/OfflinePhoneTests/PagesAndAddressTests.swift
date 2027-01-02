import Foundation
import XCTest
@testable import OfflinePhone
@testable import OfflineCore

final class PagesAndAddressTests: XCTestCase {
    private let texts = phoneTexts()

    override class func setUp() {
        super.setUp()
        Words.use()
    }

    func testNavigationForEveryKindOfAccount() {
        let admin = Account(["username": "ada", "role": "admin"])
        let ordinary = Account(["username": "bod"])
        let child = Account(["username": "kid", "child": true, "catalogue": true])
        let childWithoutCatalogue = Account(["username": "kid", "child": true])

        let full = Navigation(account: admin, preferences: Preferences(), restricted: false)
        XCTAssertEqual(full.side, [.home, .catalog, .library, .favorites, .lists, .resume, .following, .downloads, .settings, .stats])
        XCTAssertEqual(full.bar, [.home, .catalog, .library, .downloads])
        XCTAssertEqual(full.more, [.favorites, .lists, .resume, .following, .settings, .stats])
        XCTAssertEqual(full.start, .home)

        let user = Navigation(account: ordinary, preferences: Preferences(["startView": "library"]), restricted: false)
        XCTAssertEqual(user.side, [.home, .catalog, .library, .favorites, .lists, .resume, .following, .downloads, .settings])
        XCTAssertEqual(user.more, [.favorites, .lists, .resume, .following, .settings])
        XCTAssertEqual(user.start, .library)

        let withCatalogue = Navigation(account: child, preferences: Preferences(["startView": "library"]), restricted: false)
        XCTAssertEqual(withCatalogue.bar, [.home, .catalog, .library])
        XCTAssertEqual(withCatalogue.side, withCatalogue.bar)
        XCTAssertTrue(withCatalogue.more.isEmpty)
        XCTAssertEqual(withCatalogue.start, .home)

        let withoutCatalogue = Navigation(account: childWithoutCatalogue, preferences: Preferences(), restricted: false)
        XCTAssertEqual(withoutCatalogue.bar, [.home, .library])
        XCTAssertEqual(withoutCatalogue.side, withoutCatalogue.bar)
        XCTAssertTrue(withoutCatalogue.more.isEmpty)

        let restricted = Navigation(account: ordinary, preferences: Preferences(), restricted: true)
        XCTAssertEqual(restricted.side, [.catalog, .library, .favorites, .lists, .resume, .following, .downloads, .settings])
        XCTAssertEqual(restricted.bar, [.catalog, .library, .downloads])
        XCTAssertEqual(restricted.start, .catalog)
        XCTAssertEqual(Navigation(account: ordinary, preferences: Preferences(["startView": "library"]), restricted: true).start, .library)
    }

    func testPocketNavigationAddsOnlyWhatThePocketCanDraw() {
        let ordinary = Account(["username": "ada"])
        let pocket = Navigation(account: ordinary, preferences: Preferences(), restricted: false, pocket: true)
        XCTAssertEqual(pocket.bar, [.home, .library, .downloads])
        XCTAssertEqual(pocket.more, [.resume, .favorites, .lists])
        XCTAssertEqual(pocket.side, [.home, .library, .resume, .favorites, .lists, .downloads])

        let child = Account(["username": "kid", "child": true, "catalogue": true])
        let little = Navigation(account: child, preferences: Preferences(), restricted: false, pocket: true)
        XCTAssertEqual(little.bar, [.home, .catalog, .library, .downloads])
        XCTAssertEqual(little.side, little.bar)
        XCTAssertTrue(little.more.isEmpty)

        let noCatalogue = Account(["username": "kid", "child": true])
        let plain = Navigation(account: noCatalogue, preferences: Preferences(), restricted: false, pocket: true)
        XCTAssertEqual(plain.bar, [.home, .library, .downloads])
    }

    func testEveryPageHasATextAndAnIcon() {
        for page in Page.allCases {
            XCTAssertTrue(texts.has(page.title), page.title)
            XCTAssertTrue(page.icon.path.hasPrefix("M"), "\(page)")
        }
    }

    func testBrandButtonNamesWhereItLeads() {
        let ordinary = Account(["username": "ada"])
        let child = Account(["username": "kid", "child": true])
        let cases: [(Navigation, [String: String])] = [
            (Navigation(account: ordinary, preferences: Preferences(), restricted: false), [
                "en": "Go to the start page", "cs": "Na úvodní stránku",
            ]),
            (Navigation(account: ordinary, preferences: Preferences(["startView": "catalog"]), restricted: false), [
                "en": "Back to a clean catalog", "cs": "Zpět na čistý katalog",
            ]),
            (Navigation(account: ordinary, preferences: Preferences(["startView": "library"]), restricted: false), [
                "en": "Go to the library", "cs": "Přejít do knihovny",
            ]),
            (Navigation(account: child, preferences: Preferences(["startView": "library"]), restricted: false), [
                "en": "Go to the start page", "cs": "Na úvodní stránku",
            ]),
            (Navigation(account: ordinary, preferences: Preferences(), restricted: true), [
                "en": "Back to a clean catalog", "cs": "Zpět na čistý katalog",
            ]),
            (Navigation(account: ordinary, preferences: Preferences(), restricted: false, pocket: true), [
                "en": "Go to the start page", "cs": "Na úvodní stránku",
            ]),
        ]
        for (navigation, expected) in cases {
            for (language, label) in expected {
                XCTAssertEqual(phoneTexts(language)(navigation.brandLabel), label)
            }
        }
    }

    func testWebAddressesEncodeEveryValueForUrlSearchParams() throws {
        let base = "https://a.example/films"
        let title = try XCTUnwrap(WebAddress.url(base, .title(kind: "series", id: "Černý + & # /?", season: nil, episode: 2)))
        XCTAssertEqual(title.absoluteString,
                       "https://a.example/films?open=title&type=series&id=%C4%8Cern%C3%BD%20%2B%20%26%20%23%20%2F%3F")
        let fields = searchParams(title)
        XCTAssertEqual(fields["open"], "title")
        XCTAssertEqual(fields["id"], "Černý + & # /?")
        XCTAssertNil(fields["season"])
        XCTAssertNil(fields["episode"])
        let episode = try XCTUnwrap(WebAddress.url(base, .title(kind: "series", id: "tt1", season: 2, episode: 7)))
        XCTAssertEqual(episode.absoluteString, "https://a.example/films?open=title&type=series&id=tt1&season=2&episode=7")

        XCTAssertEqual(WebAddress.url(base, .page(.home))?.absoluteString, "https://a.example/films?open=home")
        XCTAssertEqual(WebAddress.url(base, .settings("server%&"))?.absoluteString, "https://a.example/films?open=settings&section=server%25%26")
        XCTAssertEqual(WebAddress.url(base, .file("A+B #č"))?.absoluteString, "https://a.example/films?open=file&path=A%2BB%20%23%C4%8D")
        XCTAssertEqual(WebAddress.url(base, .folder("A/B"))?.absoluteString, "https://a.example/films?open=folder&path=A%2FB")
        XCTAssertEqual(WebAddress.url(base, .item(library: "movies", item: "a&b"))?.absoluteString, "https://a.example/films?open=item&library=movies&item=a%26b")
        XCTAssertEqual(WebAddress.url(base, .party)?.absoluteString, "https://a.example/films?open=party")
        XCTAssertEqual(WebAddress.url(base, .avatar)?.absoluteString, "https://a.example/films?open=avatar")
    }

    func testAScannedCodeGetsThroughAloneAndNothingElseDoes() {
        func scanned(_ link: String) -> String? { URL(string: link).flatMap(WebAddress.scanned) }
        XCTAssertEqual(scanned("stremio-offline://open?party=AB12-CD34"), "?party=AB12-CD34")
        XCTAssertEqual(scanned("Stremio-Offline://open?pair=7KX2M9QT"), "?pair=7KX2M9QT")
        for link in ["https://open?party=AB12", "stremio-offline://other?party=AB12", "stremio-offline://open", "stremio-offline://open?party=",
                     "stremio-offline://open?open=settings", "stremio-offline://open?party=AB12&open=settings", "stremio-offline://open?party=AB%26open%3Dx",
                     "stremio-offline://open?party=ABCDEFGHJKMNPQRST", "stremio-offline://open?pair=%C5%BDLU%C5%A4"] {
            XCTAssertNil(scanned(link), link)
        }
    }

    func testOnlyAddressesBelowThisServerStayInThePage() {
        let base = "https://a.example/films"
        XCTAssertTrue(WebAddress.stays(URL(string: "https://a.example/films")!, base))
        XCTAssertTrue(WebAddress.stays(URL(string: "https://A.EXAMPLE:443/films/one?x=1")!, base))
        XCTAssertFalse(WebAddress.stays(URL(string: "http://a.example/films")!, base))
        XCTAssertFalse(WebAddress.stays(URL(string: "https://a.example:444/films")!, base))
        XCTAssertFalse(WebAddress.stays(URL(string: "https://b.example/films")!, base))
        XCTAssertFalse(WebAddress.stays(URL(string: "https://a.example/filmsevil")!, base))
        XCTAssertFalse(WebAddress.stays(URL(string: "https://a.example/other/films")!, base))
    }

    func testOnlyFilmsOfThePagesServerAreOpenedInTheApp() {
        XCTAssertEqual(WebAddress.media("/api/media/abc?x=1", "https://a.example")?.absoluteString, "https://a.example/api/media/abc?x=1")
        XCTAssertEqual(WebAddress.media("https://a.example/films/api/media/abc", "https://a.example/films")?.path, "/films/api/media/abc")
        for (address, base) in [("https://b.example/api/media/abc", "https://a.example"), ("//b.example/api/media/abc", "https://a.example"),
                                ("http://a.example/api/media/abc", "https://a.example"), ("/api/settings", "https://a.example"), ("/api/media/../settings", "https://a.example"),
                                ("/api/media/%2e%2e/settings", "https://a.example"), ("/api/media/abc", "https://a.example/films"), ("file:///api/media/abc", "https://a.example")] {
            XCTAssertNil(WebAddress.media(address, base), address)
        }
    }

    func testAFilmIsAskedForWithTheCookiesABrowserWouldSend() throws {
        func cookie(_ name: String, _ domain: String, _ path: String = "/", secure: Bool = false, ends: Date? = nil) throws -> HTTPCookie {
            var made: [HTTPCookiePropertyKey: Any] = [.name: name, .value: "v", .domain: domain, .path: path]
            if secure { made[.secure] = "TRUE" }
            if let ends { made[.expires] = ends }
            return try XCTUnwrap(HTTPCookie(properties: made))
        }
        let all = [
            try cookie("session", "a.example"), try cookie("device", "a.example", "/api"), try cookie("access", "a.example", secure: true),
            try cookie("parent", ".example"), try cookie("other", "b.example"), try cookie("ending", "ample"), try cookie("below", "x.a.example"),
            try cookie("profile", "a.example", "/api/auth"), try cookie("prefix", "a.example", "/ap"), try cookie("old", "a.example", ends: .now.addingTimeInterval(-60)),
        ]
        func names(_ address: String) throws -> [String] { WebAddress.cookies(all, for: try XCTUnwrap(URL(string: address))).map(\.name) }
        XCTAssertEqual(try names("https://a.example/api/media/1"), ["session", "device", "access", "parent"])
        XCTAssertEqual(try names("http://A.example/api/media/1"), ["session", "device", "parent"])
        XCTAssertEqual(try names("http://127.0.0.1:8090/api/media/1"), [])
    }

    func testProblemsUseKnownLocalizedKeysBeforeServerProseAndStatus() {
        let english = phoneTexts("en")
        let czech = phoneTexts("cs")
        let error = ApiError(503, "err.hostUnavailable", message: "raw server text", vars: ["seconds": 9, "host": "box"])
        XCTAssertEqual(english.describe(error), "box is not answering. Try again in 9 s.")
        XCTAssertEqual(czech.describe(error), "box neodpovídá. Zkuste to za 9 s.")
        XCTAssertEqual(english.describe(ApiError(400, "err.unknownFuture", message: "The server explains it.")), "The server explains it.")
        XCTAssertEqual(english.describe(ApiError(401, "err.unknownFuture")), english("tv_err_bad_credentials"))
        XCTAssertEqual(english.describe(ApiError.unreachable), english("tv_err_unreachable"))
        XCTAssertEqual(czech.describe(ApiError(404)), czech("tv_err_incompatible"))
        XCTAssertEqual(english.describe(ApiError(503, "err.hostUnavailable")), "{host} is not answering. Try again in {seconds} s.")
    }

    private func searchParams(_ url: URL) -> [String: String] {
        var found: [String: String] = [:]
        for pair in url.query?.split(separator: "&", omittingEmptySubsequences: false) ?? [] {
            let parts = pair.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            func decode(_ value: Substring) -> String {
                value.replacingOccurrences(of: "+", with: " ").removingPercentEncoding ?? String(value)
            }
            found[decode(parts[0])] = decode(parts.count == 2 ? parts[1] : "")
        }
        return found
    }
}
