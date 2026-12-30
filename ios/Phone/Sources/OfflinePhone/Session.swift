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

public enum ServerProbe: Equatable, Sendable {
    case ignored
    case failed
    case answered(ServerInfo)
    case refused(ServerInfo)
    case verified(ServerInfo, Account)
}

/// The signed-in account and the parts of it shared by every page.
@MainActor @Observable public final class Session {
    public enum Ending: Equatable, Sendable {
        case unfinished(String)
        case expired
    }

    public static let serverEvery: Duration = .seconds(30)
    static let probeLimit: Duration = .seconds(5)
    var probeWait: Duration = Session.probeLimit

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
    public private(set) var serverIsBack: Bool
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
    @ObservationIgnored var probed: (ServerProbe) -> Void = { _ in }
    @ObservationIgnored var againNeedsPage = false
    @ObservationIgnored private(set) var comparisonsBeforeProbe: Int?
    @ObservationIgnored var verifiedTurn: Int?
    var isProbingServer: Bool { readingServer }
    public private(set) var inDoubt = false
    @ObservationIgnored private var webMemory = WebCookieMemory()
    private var reading = false
    private var pendingRead = false
    private var pendingRestart = false
    @ObservationIgnored private var copies: PocketSnapshots?
    @ObservationIgnored private var copying: Task<Void, Never>?
    /// The device's folder belongs to whoever the session began with.
    private let copiesOwner: String
    private var readingServer = false
    private var pendingServerRead = false
    private var waitingForServer: [CheckedContinuation<ServerProbe, Never>] = []
    private var serverMisses = 0
    private var outagePending = false
    private var pathTurn = 0
    private var pathIsThere: Bool?
    /// What was kept in this device was compared with the server since it was last away.
    @ObservationIgnored private var met: Bool
    @ObservationIgnored private var outages = 0
    @ObservationIgnored private var comparing = false

    public init(_ client: Client, _ account: Account, _ texts: Texts, restricted: Bool = false, recoveryLeft: Int? = nil, serverInfo: ServerInfo? = nil,
                keeper: PocketKeeper? = nil, pocket: Bool = false, serverIsBack: Bool = false) {
        (self.keeper, self.pocket, self.serverIsBack, met) = (keeper, pocket, serverIsBack, serverIsBack || !pocket)
        self.client = client
        self.account = account
        copiesOwner = Self.owner(account)
        self.texts = texts
        self.recoveryLeft = recoveryLeft
        server = serverInfo ?? ServerInfo(restricted: restricted)
        preferences = Preferences()
        if let keeper { copies = PocketSnapshots(keeper.store, account: account) }
        cookiesChanged = {}
        // The device's own pages have no cookies, and the server's page may stay when they do not come.
        guard !pocket else { return }
        client.onCookiesChanged { [weak self] in
            guard let self else { return }
            Task { @MainActor in self.cookiesChanged() }
        }
    }

    func use(_ memory: WebCookieMemory) { webMemory = memory }

    /// Copies what the server draws on Favourites and Lists without holding up the page.
    func copyFavoritesAndLists(force: Bool = false) {
        guard !pocket, let copies, Self.owner(account) == copiesOwner else { return }
        let asked = copies.asked(client)
        copying = Task { [copies, client] in
            _ = await copies.refresh(client, force: force, asked: asked)
        }
    }

    private static func owner(_ account: Account) -> String { account.raw["id"].text ?? account.name }

    func cancelCopies() {
        copies?.cancel()
        copying?.cancel()
        copying = nil
    }

    func pathChanged(_ isThere: Bool? = nil) {
        pathTurn += 1
        verifiedTurn = nil
        if let isThere {
            pathIsThere = isThere
            if !isThere, pocket { serverIsBack = false }
        }
    }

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
        // An answer about a session that was replaced meanwhile says nothing of the new one.
        for _ in 0..<3 {
            let before = client.cookiesTurn
            do {
                let now = Account(try await client.me())
                if client.cookiesTurn == before { return accept(now, restart: restart) }
            } catch let error as ApiError where error.signedOut {
                if client.cookiesTurn == before {
                    cancelCopies()
                    return ended(.expired)
                }
            } catch { return }
        }
    }

    /// Another account can have taken the name of a deleted one.
    private static func replaced(_ old: Account, _ now: Account) -> Bool {
        !old.raw["id"].isNull && !now.raw["id"].isNull && old.raw["id"] != now.raw["id"]
    }

    private func accept(_ now: Account, restart: Bool) {
        guard !now.name.isEmpty else { return }
        let sameOwner = now.raw["id"].text.flatMap { id in account.raw["id"].text.map { $0 == id } }
            ?? (now.raw["id"].isNull && account.raw["id"].isNull && now.name == account.name)
        if !sameOwner || now.unfinished != nil { cancelCopies() }
        if now.unfinished == nil {
            inDoubt = false
            confirmed(now)
        }
        if let unfinished = now.unfinished {
            account = now
            cancelCopies()
            ended(.unfinished(unfinished))
        } else if restart {
            account = now
            cancelCopies()
            again(false)
        } else if Self.replaced(account, now) || now.isChild != account.isChild || now.seesCatalogue != account.seesCatalogue {
            account = now
            cancelCopies()
            if sameOwner, now.isChild { keeper?.store.write("copy-lists", .null) }
            again(false)
        } else {
            if now != account { account = now }
            if sameOwner { copyFavoritesAndLists() }
        }
    }

    /// Asks whether the server is there, and after one lost request again soon, so that an outage shows within seconds.
    public func watchServer(again: Duration = .seconds(3)) async {
        await readServer()
        guard serverMisses == 1 else { return }
        try? await Task.sleep(for: again)
        guard !Task.isCancelled else { return }
        await readServer()
    }

    /// A page that found no server does not wait for the next round. One question is on its way already after the first miss.
    public func pageFoundNoServer(again: Duration = .seconds(3)) async {
        guard !pocket, serverMisses == 0 else { return }
        await watchServer(again: again)
    }

    @discardableResult
    public func readServer() async -> ServerProbe {
        guard !readingServer else {
            pendingServerRead = true
            return await withCheckedContinuation { continuation in
                waitingForServer.append(continuation)
            }
        }
        readingServer = true
        defer { readingServer = false }
        var answer = ServerProbe.ignored
        repeat {
            pendingServerRead = false
            answer = await readServerOnce()
        } while pendingServerRead && !Task.isCancelled
        let waiting = waitingForServer
        waitingForServer = []
        for continuation in waiting { continuation.resume(returning: answer) }
        return answer
    }

    private func readServerOnce() async -> ServerProbe {
        guard pathIsThere != false else {
            verifiedTurn = nil
            return .ignored
        }
        let beforePath = pathTurn
        let owner = pocket || keeper != nil ? account.raw["id"].text ?? account.name : nil
        let mustVerify = pocket || outagePending || inDoubt
        let result: ProbeAttempt
        if mustVerify {
            result = await verifiedProbe(owner: owner)
        } else {
            verifiedTurn = nil
            result = ProbeAttempt(await statusProbe())
        }
        guard beforePath == pathTurn, !Task.isCancelled else {
            verifiedTurn = nil
            return .ignored
        }
        if pocket {
            switch result.result {
            case .verified(let info, _):
                serverMisses = 0
                outagePending = false
                server = info
                serverIsBack = true
                comparisonsBeforeProbe = keeper?.completedComparisons
                catchUp()
            case .failed:
                serverMisses += 1
                serverIsBack = false
                lost()
            case .refused:
                serverMisses = 0
                outagePending = false
                serverIsBack = false
            case .answered:
                break
            case .ignored:
                break
            }
            heard(result.result)
            return result.result
        }

        switch result.result {
        case .verified(let next, let now):
            if inDoubt {
                accept(now, restart: false)
                guard !inDoubt else { return .ignored }
            }
            serverMisses = 0
            outagePending = false
            compare(next)
        case .answered(let next):
            serverMisses = 0
            outagePending = false
            compare(next)
        case .failed:
            serverMisses += 1
            outagePending = true
            if serverMisses >= 2 {
                server = server.away(true)
                lost()
            }
        case .refused:
            outagePending = false
        case .ignored:
            break
        }
        heard(result.result)
        return result.result
    }

    private func compare(_ next: ServerInfo) {
        let changed = next.restricted != server.restricted
        server = next
        if changed {
            againNeedsPage = true
            again(false)
            againNeedsPage = false
        } else {
            catchUp()
        }
    }

    private func statusProbe() async -> ServerProbe {
        let client = client, limit = probeWait
        return await withTaskGroup(of: ServerProbe.self) { group in
            group.addTask {
                do {
                    return .answered(ServerInfo(try await client.serverInfo()))
                } catch is CancellationError {
                    return .ignored
                } catch {
                    return .failed
                }
            }
            group.addTask {
                do { try await Task.sleep(for: limit) } catch { return .ignored }
                return .failed
            }
            let first = await group.next() ?? .ignored
            group.cancelAll()
            return first
        }
    }

    private func verifiedProbe(owner: String?) async -> ProbeAttempt {
        let state = ProbePhase()
        let answer = await Self.boundedProbe(client, owner: owner, phase: state, limit: probeWait)
        guard case .verified = answer.result else {
            verifiedTurn = nil
            return answer
        }
        guard let turn = answer.turn, turn == client.cookiesTurn, !Task.isCancelled else {
            verifiedTurn = nil
            return ProbeAttempt(.ignored)
        }
        verifiedTurn = turn
        return answer
    }

    private nonisolated static func boundedProbe(_ client: Client, owner: String?, phase: ProbePhase,
                                                   limit: Duration) async -> ProbeAttempt {
        await withTaskGroup(of: ProbeAttempt.self) { group in
            group.addTask { await verify(client, owner: owner, phase: phase) }
            group.addTask {
                do { try await Task.sleep(for: limit) } catch { return ProbeAttempt(.ignored) }
                return ProbeAttempt(phase.afterStatus ? .ignored : .failed)
            }
            let first = await group.next() ?? ProbeAttempt(.ignored)
            group.cancelAll()
            return first
        }
    }

    private nonisolated static func verify(_ client: Client, owner: String?, phase: ProbePhase) async -> ProbeAttempt {
        for _ in 0..<3 {
            phase.afterStatus = false
            let before = client.cookiesTurn
            let info: ServerInfo
            do {
                info = ServerInfo(try await client.serverInfo())
            } catch is CancellationError {
                return ProbeAttempt(.ignored)
            } catch {
                return ProbeAttempt(.failed)
            }
            guard before == client.cookiesTurn, !Task.isCancelled else { continue }
            phase.afterStatus = true
            let asked = client.cookiesTurn
            do {
                let now = Account(try await client.me())
                guard asked == client.cookiesTurn, !Task.isCancelled else { continue }
                guard !now.name.isEmpty else { return ProbeAttempt(.ignored) }
                guard now.unfinished == nil, !now.isChild,
                      owner == nil || (now.raw["id"].text ?? now.name) == owner else {
                    return ProbeAttempt(.refused(info))
                }
                return ProbeAttempt(.verified(info, now), turn: asked)
            } catch let error as ApiError where error.signedOut {
                return ProbeAttempt(.refused(info))
            } catch is CancellationError {
                return ProbeAttempt(.ignored)
            } catch {
                return ProbeAttempt(.ignored)
            }
        }
        return ProbeAttempt(.ignored)
    }

    private func heard(_ result: ServerProbe) {
        guard !Task.isCancelled else { return }
        probed(result)
    }

    /// What was watched meanwhile goes to the server by itself. After an outage the rest is compared too.
    private func catchUp() {
        guard let keeper else { return }
        Task {
            if met { return await keeper.report() }
            // One that began before the outage says nothing about what came after it.
            guard !comparing else { return }
            comparing = true
            defer { comparing = false }
            let before = outages
            let done = await keeper.meet()
            // The server may have gone again while the two were compared.
            if outages == before { met = done }
        }
    }

    private func lost() {
        met = false
        outages += 1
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
            cancelCopies()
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

private struct ProbeAttempt: Sendable {
    let result: ServerProbe
    let turn: Int?

    init(_ result: ServerProbe, turn: Int? = nil) {
        (self.result, self.turn) = (result, turn)
    }
}

private final class ProbePhase: @unchecked Sendable {
    private let lock = NSLock()
    private var waitingForAccount = false

    var afterStatus: Bool {
        get { lock.withLock { waitingForAccount } }
        set { lock.withLock { waitingForAccount = newValue } }
    }
}
