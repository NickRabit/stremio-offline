import Foundation
import Observation
import OfflineCore

public struct ServerInfo: Equatable, Sendable {
    public enum Reachability: Equatable, Sendable { case online, noInternet, offline }

    public let version: String
    public let restricted: Bool
    public let searchesEverywhere: Bool
    public let internet: Bool
    public let away: Bool

    public init(version: String = "", restricted: Bool = false, searchesEverywhere: Bool = false, internet: Bool = true, away: Bool = false) {
        (self.version, self.restricted, self.searchesEverywhere, self.internet, self.away) =
            (version, restricted, searchesEverywhere, internet, away)
    }

    public init(_ answer: JSON) {
        self.init(version: answer["version"].words.trimmingCharacters(in: .whitespacesAndNewlines), restricted: answer["restricted"].isTrue,
                  searchesEverywhere: answer["searchEverywhere"].isTrue, internet: answer["internet"].string != "offline")
    }

    func away(_ value: Bool) -> ServerInfo {
        ServerInfo(version: version, restricted: restricted, searchesEverywhere: searchesEverywhere, internet: internet, away: value)
    }

    public var reachability: Reachability {
        away ? .offline : !internet ? .noInternet : .online
    }
}

/// The signed-in account and the parts of it shared by every page.
@MainActor @Observable public final class Session {
    public enum Ending: Equatable, Sendable {
        case unfinished(String)
        case expired
    }

    public static let serverEvery: Duration = .seconds(30)

    public let client: Client
    public private(set) var account: Account
    public private(set) var preferences: Preferences
    public private(set) var texts: Texts
    public private(set) var server: ServerInfo
    public let recoveryLeft: Int?
    /// The pages are answered from this device, because the server did not answer.
    public let pocket: Bool
    /// The films of this account in this device.
    public let keeper: PocketKeeper?
    /// The server answers again while the pages still come from this device.
    public private(set) var serverIsBack = false
    @ObservationIgnored public var cookiesChanged: () -> Void

    public var restricted: Bool { server.restricted }
    public var canJoinParty: Bool { !restricted }
    public var canChangeAvatar: Bool { !restricted }
    public var signsOutWithoutProfiles: Bool { !account.canSwitch }

    @ObservationIgnored var again: (_ toLanguage: Bool) -> Void = { _ in }
    @ObservationIgnored var ended: (Ending) -> Void = { _ in }
    /// The page brought another session, and until the server says whose it is nobody owns what is in this device.
    @ObservationIgnored var doubted: () -> Void = {}
    @ObservationIgnored var confirmed: (Account) -> Void = { _ in }
    private var inDoubt = false
    @ObservationIgnored private var webMemory = WebCookieMemory()
    private var reading = false
    private var pendingRead = false
    private var pendingRestart = false
    private var readingServer = false
    private var serverMisses = 0

    public init(_ client: Client, _ account: Account, _ texts: Texts, restricted: Bool = false, recoveryLeft: Int? = nil, serverInfo: ServerInfo? = nil,
                keeper: PocketKeeper? = nil, pocket: Bool = false) {
        (self.keeper, self.pocket) = (keeper, pocket)
        self.client = client
        self.account = account
        self.texts = texts
        self.recoveryLeft = recoveryLeft
        server = serverInfo ?? ServerInfo(restricted: restricted)
        preferences = Preferences()
        cookiesChanged = {}
        client.onCookiesChanged { [weak self] in
            guard let self else { return }
            Task { @MainActor in self.cookiesChanged() }
        }
    }

    func use(_ memory: WebCookieMemory) { webMemory = memory }

    /// Reads the account's settings and, when they name one, its language.
    func readPreferences() async {
        guard let raw = pocket ? keeper?.store.read("settings") : try? await client.settings() else { return }
        preferences = Preferences(answer: raw)
        if let language = preferences.language { texts = Texts(language) }
    }

    /// The account's rights can change while the app is open. Only the server's answer changes it here.
    public func readAccount() async {
        if pocket { return }
        if reading {
            pendingRead = true
            return
        }
        await drain(restart: false)
    }

    /// What the web page inside the app says about its session.
    /// The first word about the same account tells nothing new; a later one means that something about it changed.
    public func webSaid(_ said: String?, id: String? = nil, again: Bool = false) async {
        if pocket { return }
        guard let said else { await readAccount(); return }
        guard said != account.name || !shows(said, id: id) else {
            if again || inDoubt { await readAccount() }
            return
        }
        if reading {
            (pendingRead, pendingRestart) = (true, true)
            return
        }
        await drain(restart: true)
    }

    /// Whether the page's account is the one of this session. A name can change, and another account can take it.
    public func shows(_ name: String?, id: String?) -> Bool {
        if let id, let own = account.raw["id"].text { return id == own }
        return name == account.name
    }

    /// The page inside the app shows this language now.
    public func webSpeaks(_ language: String) async {
        if !pocket, language != texts.language { await readPreferences() }
    }

    private func drain(restart: Bool) async {
        reading = true
        defer { reading = false }
        var restart = restart
        while true {
            await readAccountOnce(restart: restart)
            guard pendingRead else { return }
            (pendingRead, restart, pendingRestart) = (false, pendingRestart, false)
        }
    }

    private func readAccountOnce(restart: Bool) async {
        let before = client.cookiesTurn
        do {
            accept(Account(try await client.me()), restart: restart, sure: client.cookiesTurn == before)
        } catch let error as ApiError where error.signedOut {
            let now = client.cookiesTurn
            if now != before {
                do { accept(Account(try await client.me()), restart: restart, sure: client.cookiesTurn == now) }
                catch let error as ApiError where error.signedOut { ended(.expired) }
                catch {}
            } else {
                ended(.expired)
            }
        } catch {}
    }

    /// Another account can have taken the name of a deleted one.
    private static func replaced(_ old: Account, _ now: Account) -> Bool {
        !old.raw["id"].isNull && !now.raw["id"].isNull && old.raw["id"] != now.raw["id"]
    }

    private func accept(_ now: Account, restart: Bool, sure: Bool) {
        guard !now.name.isEmpty else { return }
        // An answer about a session that was replaced meanwhile says nothing of the new one.
        if sure, now.unfinished == nil {
            inDoubt = false
            confirmed(now)
        }
        if let unfinished = now.unfinished {
            account = now
            ended(.unfinished(unfinished))
        } else if restart {
            account = now
            again(false)
        } else if Self.replaced(account, now) || now.isChild != account.isChild || now.seesCatalogue != account.seesCatalogue {
            account = now
            again(false)
        } else if now != account {
            account = now
        }
    }

    public func readServer() async {
        guard !readingServer else { return }
        readingServer = true
        defer { readingServer = false }
        if pocket {
            serverIsBack = (try? await client.serverInfo()) != nil
            return
        }
        do {
            let next = ServerInfo(try await client.serverInfo()), changed = next.restricted != server.restricted
            serverMisses = 0
            server = next
            if changed { again(false) } else if inDoubt { await readAccount() }
        } catch let error as ApiError where error.isAway {
            serverMisses += 1
            if serverMisses >= 2 { server = server.away(true) }
        } catch {}
    }

    /// Both cookies as the server itself sets them, out of reach of scripts in the page.
    public func cookiesForWeb() -> [HTTPCookie] {
        let secure = URL(string: client.address.base)?.scheme?.lowercased() == "https"
        let cookies = client.playerCookies.map { cookie -> HTTPCookie in
            guard tracked(cookie.name) else { return cookie }
            let device = cookie.name == Client.deviceCookie
            var properties: [HTTPCookiePropertyKey: Any] = [
                .name: cookie.name, .value: cookie.value, .domain: cookie.domain, .path: device ? "/api" : cookie.path,
                .sameSitePolicy: device ? HTTPCookieStringPolicy.sameSiteStrict : .sameSiteLax, HTTPCookiePropertyKey("HttpOnly"): "TRUE",
            ]
            if secure { properties[.secure] = "TRUE" }
            return HTTPCookie(properties: properties) ?? cookie
        }
        for cookie in cookies where tracked(cookie.name) { webMemory.given[cookie.name, default: []].insert(cookie.value) }
        return cookies
    }

    /// Takes only values the page changed after the last ones we shared or accepted.
    public func take(webCookies: [HTTPCookie]) {
        let host = URL(string: client.address.base)?.host?.lowercased() ?? ""
        var fresh: [HTTPCookie] = []
        for cookie in webCookies where tracked(cookie.name) && !cookie.value.isEmpty {
            let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            guard domain.isEmpty || domain == host || host.hasSuffix("." + domain),
                  !(webMemory.given[cookie.name]?.contains(cookie.value) ?? false) else { continue }
            var taken = webMemory.taken[cookie.name] ?? []
            guard taken.insert(cookie.value).inserted else { continue }
            webMemory.taken[cookie.name] = taken
            fresh.append(cookie)
        }
        guard !fresh.isEmpty else { return }
        // Said before the session is written down: the app can be closed between the two.
        if fresh.contains(where: { $0.name == Client.sessionCookie }) {
            inDoubt = true
            doubted()
        }
        _ = client.adopt(webCookies: fresh)
    }

    private func tracked(_ name: String) -> Bool {
        name == Client.sessionCookie || name == Client.deviceCookie
    }
}

final class WebCookieMemory {
    var given: [String: Set<String>] = [:]
    var taken: [String: Set<String>] = [:]
}
