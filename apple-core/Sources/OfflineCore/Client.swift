import Foundation

public struct ApiError: Error, Equatable, Sendable {
    /// 0 when the server did not answer at all.
    public let status: Int
    public let key: String
    public let message: String
    public let vars: JSON
    public let retryAfter: Int?
    public let challenge: String?

    public init(_ status: Int, _ key: String = "", message: String = "", vars: JSON = .null, retryAfter: Int? = nil, challenge: String? = nil) {
        (self.status, self.key, self.message, self.vars, self.retryAfter, self.challenge) = (status, key, message, vars, retryAfter, challenge)
    }

    public static let unreachable = ApiError(0, "unreachable")
    /// The server did not answer at all; a refusal is an answer, and asking again would not change it.
    public var isAway: Bool { status == 0 && key == Self.unreachable.key }
    public static let foreign = ApiError(0, "foreign")
    public static let notTheApp = ApiError(0, "not-the-app")
    public var signedOut: Bool { status == 401 }
}

public struct Reply: Sendable {
    public var status: Int
    public var headers: [String: String]
    public var cookies: [String]
    public var body: Data

    public init(status: Int = 200, headers: [String: String] = [:], cookies: [String] = [], body: Data = Data()) {
        (self.status, self.headers, self.cookies, self.body) = (status, headers, cookies, body)
    }
}

/// Carries one request to the server. Tests answer it themselves.
public protocol Transport: Sendable {
    func send(_ request: URLRequest) async throws -> Reply
    func send(_ request: URLRequest, readingBody: Bool) async throws -> Reply
    /// The lines of an answer that goes on. An answer that is an error comes whole and has no lines.
    func open(_ request: URLRequest) async throws -> (reply: Reply, lines: AsyncThrowingStream<String, Error>)
}

public extension Transport {
    func send(_ request: URLRequest, readingBody: Bool) async throws -> Reply {
        try await send(request)
    }
    func open(_ request: URLRequest) async throws -> (reply: Reply, lines: AsyncThrowingStream<String, Error>) {
        (Reply(status: 404), AsyncThrowingStream { $0.finish() })
    }
}

/// Where the session's cookies are kept between starts.
public protocol SessionStore: Sendable {
    func load(_ base: String) -> [String: String]
    func save(_ base: String, _ cookies: [String: String])
}

public final class Client: @unchecked Sendable {
    public static let sessionCookie = "stremio_offline_session"
    public static let deviceCookie = "stremio_offline_device"

    public let address: Address
    public let device: DeviceChoices
    public let journal = Journal()
    private let transport: Transport
    private let store: SessionStore?
    private let lock = NSLock()
    private var cookies: [String: String]
    // A change of account. An answer asked for before it changes no cookies any more.
    private var epoch = 0
    private var outside = false
    private var left: (@Sendable () -> Void)?
    private var changedCookies: (@Sendable () -> Void)?
    /// The party what is watched from now on belongs to: the server records it from one device of an account.
    private var party: String?
    private var partyReports = 0
    /// This device plays protected films with its own FairPlay.
    let protectedPlayback: Bool
    /// What this device can show of an online film, asked for when one starts; the addon picks the form of the film by it.
    let onlineDevice: @Sendable () async -> JSON

    public init(_ address: Address, transport: Transport, store: SessionStore? = nil, device: DeviceChoices = DeviceChoices(), protectedPlayback: Bool = false, onlineDevice: @escaping @Sendable () async -> JSON = { .null }) {
        (self.address, self.transport, self.store, self.device, self.protectedPlayback, self.onlineDevice) = (address, transport, store, device, protectedPlayback, onlineDevice)
        cookies = store?.load(address.base) ?? [:]
    }

    /// Grows with every change of account.
    var turn: Int { cookiesTurn }
    public var cookiesTurn: Int { lock.withLock { epoch } }
    public var signedIn: Bool { lock.withLock { cookies[Self.sessionCookie] != nil } }
    /// Called when the server no longer knows this session.
    public func onSignedOut(_ call: @escaping @Sendable () -> Void) { lock.withLock { left = call } }
    /// Called after an answer of ours changes the session or device cookie.
    public func onCookiesChanged(_ call: @escaping @Sendable () -> Void) { lock.withLock { changedCookies = call } }
    /// Whether the server sees this device outside the home network.
    public var away: Bool { lock.withLock { outside } }

    /// The cookies for the player, which asks for the film itself.
    public var playerCookies: [HTTPCookie] {
        guard let url = URL(string: address.base), let host = url.host else { return [] }
        return lock.withLock { cookies }.compactMap { name, value in
            HTTPCookie(properties: [.name: name, .value: value, .domain: host, .path: "/"])
        }
    }

    /// A separate client for one sign-in; its cookies count only once `adopt` takes them.
    public func staged(includeSession: Bool = true) -> Client {
        let other = Client(address, transport: transport, device: device, protectedPlayback: protectedPlayback, onlineDevice: onlineDevice)
        other.cookies = lock.withLock { cookies }.filter { includeSession || $0.key == Self.deviceCookie }
        return other
    }

    public func adopt(_ other: Client) {
        let fresh = other.lock.withLock { other.cookies }
        change { $0 = fresh }
    }

    /// Takes the session and device cookies the page still has for this server.
    @discardableResult public func adopt(webCookies: [HTTPCookie]) -> Bool {
        guard let host = URL(string: address.base)?.host?.lowercased() else { return false }
        let allowed = [Self.sessionCookie, Self.deviceCookie]
        let fresh = webCookies.compactMap { cookie -> (String, String)? in
            let domain = cookie.domain.lowercased().trimmingCharacters(in: CharacterSet(charactersIn: "."))
            let belongs = domain.isEmpty || domain == host || host.hasSuffix("." + domain)
            guard allowed.contains(cookie.name), belongs, !cookie.value.isEmpty else { return nil }
            return (cookie.name, cookie.value)
        }
        return lock.withLock {
            let before = cookies
            for (name, value) in fresh { cookies[name] = value }
            guard cookies != before else { return false }
            epoch += 1
            store?.save(address.base, cookies)
            return true
        }
    }

    /// Forgets the session. The device stays known, so its accounts can still be switched.
    public func forgetSession() { change { $0[Self.sessionCookie] = nil } }

    /// After a sign-out of the whole device not even its accounts are known.
    public func forgetDevice() { change { $0 = [:] } }
    /// Another account's session has just arrived; answers still on their way belong to the old one.
    func settleSession() { change { _ in } }

    func accept(_ path: String, _ body: JSON? = nil, method: String? = nil, timeout: TimeInterval = 20) async throws -> Reply {
        try await reply(path, body, method: method, timeout: timeout, readingBody: false)
    }

    private func change(_ edit: (inout [String: String]) -> Void) {
        lock.withLock {
            edit(&cookies)
            epoch += 1
            store?.save(address.base, cookies)
        }
    }

    public func request(_ path: String, _ body: JSON? = nil, method: String? = nil, timeout: TimeInterval = 20) throws -> URLRequest {
        try asked(path, body, method: method, timeout: timeout).request
    }

    /// The request with the account it goes out under. One that waited for its turn names the account it is meant for.
    private func asked(_ path: String, _ body: JSON?, method: String?, timeout: TimeInterval, turn: Int? = nil, party: String? = nil) throws -> (request: URLRequest, turn: Int) {
        guard let url = address.url(path) else { throw ApiError.foreign }
        var request = URLRequest(url: url, timeoutInterval: timeout)
        request.httpMethod = method ?? (body == nil ? "GET" : "POST")
        request.setValue(quoted(device.name), forHTTPHeaderField: "X-Device-Name")
        request.setValue("proxied", forHTTPHeaderField: "X-Artwork")
        if let party { request.setValue(party, forHTTPHeaderField: "X-Party") }
        if let body {
            request.httpBody = body.data
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }
        let (known, now) = lock.withLock { (cookies, epoch) }
        if let turn, turn != now { throw CancellationError() }
        if !known.isEmpty {
            request.setValue(known.sorted { $0.key < $1.key }.map { "\($0.key)=\($0.value)" }.joined(separator: "; "), forHTTPHeaderField: "Cookie")
        }
        return (request, now)
    }

    public func data(_ path: String, _ body: JSON? = nil, method: String? = nil, timeout: TimeInterval = 20, turn: Int? = nil, party: String? = nil) async throws -> Data {
        try await reply(path, body, method: method, timeout: timeout, turn: turn, party: party).body
    }

    /// Sends and brings back bytes only the player understands.
    func exchange(_ path: String, _ body: Data) async throws -> Data {
        var (request, asked) = try asked(path, nil, method: "POST", timeout: 20)
        request.httpBody = body
        request.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
        return try await answer(to: request, path, asked).body
    }

    func report(for party: String?) { lock.withLock { self.party = party } }

    /// Sends what was watched, for the party when there is one.
    func reporting<Value>(_ send: (_ party: String?) async throws -> Value) async throws -> Value {
        guard let party = lock.withLock({ party }) else { return try await send(nil) }
        lock.withLock { partyReports += 1 }
        defer { lock.withLock { partyReports -= 1 } }
        return try await send(party)
    }

    /// Waits until what was already on its way for a party has arrived.
    func partyReportsSent() async {
        while lock.withLock({ partyReports > 0 }), !Task.isCancelled { try? await Task.sleep(for: .milliseconds(20)) }
    }

    /// Subtitles the server is still reading out of the file, or the address they have moved to.
    public func sidecar(_ path: String) async throws -> (text: String, coverage: Double, complete: Bool, moved: String?) {
        let reply = try await reply(path, allowed: [410])
        if reply.status == 410 { return ("", 0, false, (try? JSON(data: reply.body))?["sidecarUrl"].text) }
        return (String(decoding: reply.body, as: UTF8.self), reply.headers["x-sidecar-coverage"].flatMap(Double.init) ?? -.infinity, reply.headers["x-sidecar-complete"] == "1", nil)
    }

    /// Hears the events of one connection until it ends. The server says something at least every twenty seconds.
    @MainActor func listen(_ path: String, _ hear: (_ name: String, _ said: JSON) -> Void) async throws {
        let (request, asked) = try asked(path, nil, method: nil, timeout: 45)
        let reply: Reply, lines: AsyncThrowingStream<String, Error>
        do { (reply, lines) = try await transport.open(request) } catch let error as ApiError { throw error } catch {
            throw Task.isCancelled ? CancellationError() : ApiError.unreachable
        }
        _ = try settle(reply, request, path, asked)
        var parts = EventLines()
        do { for try await line in lines { if let event = parts.take(line) { hear(event.name, event.said) } } } catch {
            throw Task.isCancelled ? CancellationError() : ApiError.unreachable
        }
    }

    private func reply(_ path: String, _ body: JSON? = nil, method: String? = nil, timeout: TimeInterval = 20, allowed: Set<Int> = [], readingBody: Bool = true, turn: Int? = nil, party: String? = nil) async throws -> Reply {
        let (request, asked) = try asked(path, body, method: method, timeout: timeout, turn: turn, party: party)
        return try await answer(to: request, path, asked, allowed, readingBody: readingBody)
    }

    private func answer(to request: URLRequest, _ path: String, _ asked: Int, _ allowed: Set<Int> = [], readingBody: Bool = true) async throws -> Reply {
        let reply: Reply
        do {
            reply = try await transport.send(request, readingBody: readingBody)
        } catch let error as ApiError {
            note(request, path, "was turned away", ["key": error.key])
            throw error
        } catch {
            if Task.isCancelled || (error as? URLError)?.code == .cancelled { throw CancellationError() }
            note(request, path, "did not reach the server", ["code": "\((error as? URLError)?.code.rawValue ?? 0)"])
            throw ApiError.unreachable
        }
        return try settle(reply, request, path, asked, allowed)
    }

    /// Keeps what came with an answer, and throws when it is a refusal.
    private func settle(_ reply: Reply, _ request: URLRequest, _ path: String, _ asked: Int, _ allowed: Set<Int> = []) throws -> Reply {
        let changed = lock.withLock { () -> Bool in
            let changed = asked == epoch ? keep(reply.cookies) : false
            if let place = reply.headers["x-network"], ["home", "away"].contains(place) { outside = place == "away" }
            return changed
        }
        if changed { lock.withLock { changedCookies }?() }
        if (200..<300).contains(reply.status) || allowed.contains(reply.status) { return reply }
        let said = (try? JSON(data: reply.body)) ?? .null
        note(request, path, "answered \(reply.status)", ["key": said["messageKey"].text ?? ""])
        // The sign-in page of a hotel or a proxy says nothing about our session.
        if reply.status == 401, said["messageKey"].text == nil, said["error"].text == nil { throw ApiError.notTheApp }
        if reply.status == 401, !path.hasPrefix("/api/auth/login"), !path.hasPrefix("/api/auth/pair"), !path.hasPrefix("/api/profiles") {
            lock.withLock { asked == epoch ? left : nil }?()
        }
        throw ApiError(reply.status, said["messageKey"].string ?? "", message: said["error"].string ?? "", vars: said["vars"],
                       retryAfter: reply.headers["retry-after"].flatMap(Int.init), challenge: said["challenge"].string ?? said["vars"]["challenge"].string)
    }

    private func keep(_ lines: [String]) -> Bool {
        let before = cookies
        for line in lines {
            let parts = line.split(separator: ";", maxSplits: 1).map(String.init)
            let pair = (parts.first ?? "").split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false).map { String($0).trimmed }
            guard pair.count == 2, !pair[0].isEmpty else { continue }
            let gone = pair[1].isEmpty || parts.count > 1 && parts[1].lowercased().replacingOccurrences(of: " ", with: "").contains("max-age=0")
            cookies[pair[0]] = gone ? nil : pair[1]
        }
        // What waits to be sent must not go out under a session that came with this answer.
        if cookies[Self.sessionCookie] != before[Self.sessionCookie] { epoch += 1 }
        if cookies != before { store?.save(address.base, cookies) }
        return cookies[Self.sessionCookie] != before[Self.sessionCookie] || cookies[Self.deviceCookie] != before[Self.deviceCookie]
    }

    /// The sources of one addon. When the addon fails, the server sends an empty list and says so beside it.
    func addonList(_ path: String, timeout: TimeInterval) async throws -> JSON {
        let reply = try await reply(path, timeout: timeout)
        if reply.headers["x-source-failed"] != nil { throw ApiError(502, "source-failed") }
        do { return try JSON(data: reply.body) } catch { throw ApiError.notTheApp }
    }

    public func json(_ path: String, _ body: JSON? = nil, method: String? = nil, timeout: TimeInterval = 20, turn: Int? = nil, party: String? = nil) async throws -> JSON {
        let data = try await data(path, body, method: method, timeout: timeout, turn: turn, party: party)
        if data.isEmpty { return .null }
        do { return try JSON(data: data) } catch {
            journal.note("WARN", "\(method ?? (body == nil ? "GET" : "POST")) \(Self.route(path)) answered something else", ["key": ApiError.notTheApp.key])
            throw ApiError.notTheApp
        }
    }

    private func note(_ request: URLRequest, _ path: String, _ what: String, _ context: [String: String]) {
        journal.note("WARN", "\(request.httpMethod ?? "GET") \(Self.route(path)) \(what)", context)
    }

    /// The path without what names a title, a file or an account.
    static func route(_ path: String) -> String {
        path.prefix { $0 != "?" }.split(separator: "/").map { "/" + (words.contains($0) ? String($0) : "*") }.joined()
    }
    /// The words of our own paths. Anything else may be a name.
    private static let words = Set("""
        account addons api at auth avatar browse by-meta bulk bundle cancel catalog catalogs client client-log clock code command
        connect containing delay device downloads episodes escalate everywhere extras favorites film-series filter fit follows forget history
        home inspect intro-segments items join key languages layout libraries library limit list lists live local-streams login logout me
        member members meta movie next online page pair parties password person personal pin ping playback playing poll position prepare presets
        preview profiles progress ratings receiver remote-libraries reply resume retry rows run search searchable season seasons seek series settings
        shuffle sidecar source source-profiles sources start state status stream-sources streams subtitle subtitle-sync subtitles switch sync timing title
        title-status track trackers trakt two-factor setup enable watched watchlist
        """.split { $0.isWhitespace })
}

/// What this device alone remembers.
public final class DeviceChoices: @unchecked Sendable {
    public enum Key: String, CaseIterable, Sendable {
        case deviceName, streamSort, streamSortAway, serverConversion, directFiles, subtitleSize, playerSpeed, pictureFill, pictureZoom, playFromPhone, idleScreen
    }

    private let read: (String) -> String?
    private let write: (String, String?) -> Void
    public let model: String

    public init(model: String = "Apple TV", read: @escaping (String) -> String? = { _ in nil }, write: @escaping (String, String?) -> Void = { _, _ in }) {
        (self.model, self.read, self.write) = (model, read, write)
    }

    public subscript(key: Key) -> String? {
        get { read(key.rawValue).flatMap { $0.trimmed.isEmpty ? nil : $0 } }
        set { write(key.rawValue, newValue?.trimmed) }
    }

    public var name: String { self[.deviceName] ?? model }
    /// Whether a phone of the same account may play here. It may until somebody says no.
    public var playsFromPhone: Bool { self[.playFromPhone] != "0" }
    public static let idleChoices = [0, 5, 10, 15, 30]
    /// After how many minutes without the remote the pictures come; 0 for never.
    public var idleMinutes: Int { self[.idleScreen].flatMap(Int.init) ?? 10 }
}

/// The last things worth knowing when something goes wrong, sent only when somebody asks for it. No names of titles and no addresses.
public final class Journal: @unchecked Sendable {
    private let lock = NSLock()
    private var kept: [JSON] = []

    public func note(_ level: String, _ message: String, _ context: [String: String] = [:]) {
        let line: JSON = ["t": .string(Date().ISO8601Format()), "level": .string(level), "message": .string(message), "context": .object(context.filter { !$0.value.isEmpty }.mapValues(JSON.string))]
        lock.withLock { kept = kept.suffix(999) + [line] }
    }

    public var lines: [JSON] { lock.withLock { kept } }
}
