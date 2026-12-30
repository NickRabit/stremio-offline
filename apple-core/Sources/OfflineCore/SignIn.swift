import Foundation
import Observation

/// Signing in: with a phone, or with a name and a password.
@MainActor @Observable
public final class SignInModel {
    public enum Check: Equatable { case idle, checking, found(String), same, failed(String) }
    public enum Field: Equatable, Sendable { case username, password }
    public enum Pairing: Equatable {
        case idle, starting
        case waiting(code: String, link: String, seconds: Int, blocked: Int?)
        case failed(String)
    }

    public var server: String { didSet { if server != oldValue { moved() } } }
    public var username = "" { didSet { error = nil } }
    public var password = "" { didSet { error = nil } }
    public var code = "" { didSet { if !code.isEmpty { error = nil } } }
    public var remember = true
    public private(set) var recoveryLeft: Int?
    public private(set) var check = Check.idle
    public private(set) var busy = false
    public private(set) var error: String?
    public private(set) var pairing = Pairing.idle
    public private(set) var asksCode = false
    public var isReady: Bool {
        if case .found = check { true } else { false }
    }
    /// The field a sign-in was sent without.
    public private(set) var missing: Field?

    /// Goes back to who was here before; there only when another account is being added.
    public var leave: (() -> Void)? {
        goBack.map { back in { [weak self] in self?.cancelPairing(); back() } }
    }
    let goBack: (() -> Void)?
    /// The server to be left for another; the account there stays signed in.
    private let leaving: Address?
    public var changesServer: Bool { leaving != nil }
    /// The server the page was opened with.
    private let known: Address?
    private let make: (Address) -> Client
    private let done: (Client, Account) -> Void
    private let finishes: Bool
    private let empty: ((Client) -> Void)?
    private let texts: Texts
    private let now: @Sendable () -> Date
    private let pause: @Sendable (Duration) async throws -> Void
    private var challenge: (client: Client, token: String)?
    private var turn = 0
    private var polling: Task<Void, Never>?

    public init(server: String, _ texts: Texts, error: String? = nil, leave: (() -> Void)? = nil, leaving: Address? = nil, finishes: Bool = false, empty: ((Client) -> Void)? = nil,
                make: @escaping (Address) -> Client, now: @escaping @Sendable () -> Date = { Date() },
                pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }, done: @escaping (Client, Account) -> Void) {
        (known, self.leaving) = (Address(server), leaving)
        (self.server, self.texts, self.error, goBack, self.make, self.now, self.pause, self.done, self.finishes, self.empty) =
            (server.isEmpty ? "http://" : server, texts, error, leave, make, now, pause, done, finishes, empty)
    }

    /// The code in groups a person can read out.
    public static func grouped(_ code: String) -> String {
        stride(from: 0, to: code.count, by: 4).map { String(code.dropFirst($0).prefix(4)) }.joined(separator: " ")
    }

    // The address

    /// A new address voids every attempt still out against the old one.
    private func moved() {
        cancelPairing()
        (check, error, asksCode, challenge, code, recoveryLeft) = (.idle, nil, false, nil, "", nil)
    }

    private func address() -> Address? {
        let found = Address(server)
        if found == nil { check = .failed(texts("tv_err_unreachable")) }
        return found
    }

    /// An address was given beforehand, not only the start of one.
    public var knowsServer: Bool { Address(server) != nil }

    /// Signing in again where the device already is would end the session it means to keep.
    private func isSame(_ address: Address) -> Bool {
        guard let leaving, address.isSame(leaving) else { return false }
        check = .same
        return true
    }

    /// Whether our server answers there.
    public func look() async {
        if case .found = check { return }
        guard let address = address(), !isSame(address) else { return }
        let mine = turn
        check = .checking
        do {
            let client = make(address)
            let version = try await client.status()
            if mine == turn { check = .found(version) }
            if let empty {
                do {
                    let answer = try await client.me()
                    if mine == turn, answer["setup"].isTrue { empty(client) }
                } catch {}
            }
        } catch {
            if mine == turn { check = .failed(message(error)) }
        }
    }

    // A name and a password

    public func signIn() async {
        guard !busy else { return }
        cancelPairing()
        recoveryLeft = nil
        guard let address = address() else { error = texts("tv_err_unreachable"); return }
        if isSame(address) { return }
        missing = nil
        // A session kept on another server could be anybody's, behind a PIN there.
        let resumes = leave == nil && known?.base == address.base
        let mine = turn, client = make(address).staged(includeSession: resumes)
        await attempt(mine) {
            self.check = .checking
            let version = try await client.status()
            guard mine == self.turn else { return }
            self.check = .found(version)
            // An address alone lets in whoever is still signed in there; a name asks for that person.
            if resumes, self.username.trimmed.isEmpty, client.signedIn, let answer = try? await client.me() {
                guard mine == self.turn else { return }
                let account = Account(answer)
                if account.unfinished == "setup", let empty = self.empty {
                    empty(client)
                    return
                }
                if self.refusal(account.unfinished, client, mine) != nil { return }
                if !account.name.isEmpty {
                    self.done(client, account)
                    return
                }
            }
            self.missing = self.username.trimmed.isEmpty ? .username : self.password.isEmpty ? .password : nil
            if self.missing != nil { return }
            do {
                let answer = try await client.signIn(self.username.trimmed, self.password, remember: self.remember)
                if self.finishes, mine == self.turn { self.password = "" }
                try await self.enter(client, answer, mine)
            } catch let error as ApiError where error.key == "err.noAccount" && self.empty != nil {
                guard mine == self.turn else { return }
                self.empty?(client)
            } catch let error as ApiError where error.challenge != nil {
                guard mine == self.turn else { return }
                (self.challenge, self.asksCode, self.password, self.code) = ((client, error.challenge!), true, "", "")
            }
        }
    }

    public func sendCode() async {
        guard !busy, let challenge, !code.trimmed.isEmpty else { return }
        let mine = turn
        await attempt(mine) {
            do {
                try await self.enter(challenge.client, try await challenge.client.signIn(challenge: challenge.token, code: self.code), mine)
            } catch let error as ApiError where error.key == "err.challengeExpired" && mine == self.turn {
                self.dropCode()
                self.error = self.texts("err_challenge_expired")
            }
        }
    }

    /// Back to the name and the password.
    public func leaveCode() { if !busy { dropCode() } }
    private func dropCode() { (challenge, asksCode, code, error) = (nil, false, "", nil) }

    private func attempt(_ mine: Int, _ work: () async throws -> Void) async {
        (busy, error) = (true, nil)
        do { try await work() } catch {
            if mine == turn {
                self.error = message(error)
                if check == .checking { check = .failed(message(error)) }
                if let error = error as? ApiError, ["err.badCode", "err.challengeExpired"].contains(error.key) { code = "" }
            }
        }
        if mine == turn { busy = false }
    }

    private func enter(_ client: Client, _ answer: JSON, _ mine: Int) async throws {
        if let left = answer["recoveryCodesLeft"].int, mine == turn { recoveryLeft = left }
        let key = answer["mustChangePassword"].isTrue ? "tv_err_must_change_password" : answer["twoFactorSetupRequired"].isTrue ? "tv_err_two_factor_setup" : nil
        if let key, !finishes {
            _ = try? await client.signOut()
            if mine == turn { error = texts(key) }
            return
        }
        _ = try await finish(client, mine)
    }

    private func finish(_ client: Client, _ mine: Int, says: Bool = true) async throws -> String? {
        let account = Account(try await client.me())
        guard mine == turn else { return nil }
        if account.unfinished == "setup", let empty {
            empty(client)
            return nil
        }
        if let key = refusal(account.unfinished, client, mine, says: says) { return key }
        done(client, account)
        return nil
    }

    private func refusal(_ unfinished: String?, _ client: Client, _ mine: Int, says: Bool = true) -> String? {
        guard let unfinished else { return nil }
        if finishes, unfinished != "setup" { return nil }
        if let key = unfinishedKey(unfinished) {
            if says { error = texts(key) }
            return key
        }
        return nil
    }

    private func unfinishedKey(_ unfinished: String?) -> String? {
        unfinished.map { ["setup": "tv_err_needs_setup", "password": "tv_err_must_change_password"][$0] ?? "tv_err_two_factor_setup" }
    }

    // With a phone

    public func startPairing() {
        guard !busy, let address = address(), !isSame(address) else { return }
        cancelPairing()
        let mine = turn, client = make(address).staged(includeSession: false)
        (pairing, error) = (.starting, nil)
        polling = Task { [weak self] in await self?.pair(client, address, mine) }
    }

    public func cancelPairing() {
        turn += 1
        polling?.cancel()
        (polling, pairing, busy) = (nil, .idle, false)
    }

    private func pair(_ client: Client, _ address: Address, _ mine: Int) async {
        var token = ""
        do {
            let started = try await client.startPairing()
            guard mine == turn, let code = started["code"].text, let poll = started["pollToken"].text else { throw ApiError.notTheApp }
            token = poll
            let every = max(1, started["interval"].int ?? 5), ends = now().addingTimeInterval(Double(max(1, started["expiresIn"].int ?? 300)))
            let link = address.base + "/?pair=" + quoted(code)
            var wait = every, failures = 0, blocked: Int?
            while mine == turn {
                let left = Int(ends.timeIntervalSince(now()).rounded(.up))
                if left <= 0 { throw ApiError(0, "expired") }
                pairing = .waiting(code: Self.grouped(code), link: link, seconds: left, blocked: blocked)
                // One second at a time, so that the seconds on the screen run.
                try await pause(.seconds(1))
                wait -= 1
                if wait > 0 { blocked = blocked.map { max(1, $0 - 1) }; continue }
                do {
                    let answer = try await client.pollPairing(token)
                    if mine != turn { throw CancellationError() }
                    (wait, failures, blocked) = (every, 0, nil)
                    if answer["status"].string == "approved" || client.signedIn {
                        if let key = try await finish(client, mine, says: false), mine == turn { pairing = .failed(texts(key)) }
                        return
                    }
                } catch let error as ApiError {
                    switch error.key {
                    case "err.signInBanned":
                        guard let seconds = error.retryAfter ?? error.vars["seconds"].int, Double(seconds) < ends.timeIntervalSince(now()) else { throw error }
                        (wait, blocked) = (max(every, seconds), seconds)
                    case "err.pairBusy":
                        wait = max(every, error.retryAfter ?? 5)
                    case _ where error.status == 0 || error.status >= 500:
                        failures += 1
                        wait = min(30, every * (1 << min(failures, 3)))
                    default: throw error
                    }
                }
            }
            throw CancellationError()
        } catch is CancellationError {
            if client.signedIn { Task { _ = try? await client.signOut() } }
            else if !token.isEmpty { Task { try? await client.cancelPairing(token) } }
        } catch {
            if mine == turn {
                if let error = error as? ApiError, error.key == "err.noAccount", let empty { empty(client) }
                else { pairing = .failed(pairingMessage(error)) }
            }
        }
    }

    private func pairingMessage(_ error: Error) -> String {
        guard let error = error as? ApiError else { return texts("tv_err_generic") }
        switch (error.key, error.status) {
        case ("expired", _), ("err.pairInvalid", _), (_, 410): return texts("pair_expired")
        case ("err.pairBusy", _): return texts("err_pair_busy")
        case ("err.restricted", _): return texts("err_restricted")
        case (_, 404), (_, 405): return texts("pair_unsupported")
        default: return message(error)
        }
    }

    /// The sentence for a failure, worded as on the TV.
    private func message(_ error: Error) -> String {
        guard let error = error as? ApiError else { return texts("tv_err_generic") }
        let seconds = (error.retryAfter ?? error.vars["seconds"].int).map(String.init)
        switch error.key {
        case "unreachable": return texts("tv_err_unreachable")
        case "not-the-app", "foreign", "redirect": return texts("tv_err_incompatible")
        case "err.noAccount": return texts("tv_err_needs_setup")
        case "err.mustChangePassword": return texts("tv_err_must_change_password")
        case "err.secondFactorRequired": return texts("tv_err_second_factor")
        case "err.badCode": return texts("err_bad_code")
        case "err.challengeExpired": return texts("err_challenge_expired")
        case "err.signInBanned": return texts("err_sign_in_banned", seconds ?? "60")
        case "err.signInBannedPermanent": return texts("err_sign_in_banned_permanent")
        case "err.signInUnavailable": return texts("err_sign_in_unavailable")
        default: break
        }
        switch error.status {
        case 401: return texts("tv_err_bad_credentials")
        case 429: return texts("tv_err_too_many", seconds ?? "60")
        case 404, 405: return texts("tv_err_incompatible")
        default: return texts("tv_err_generic")
        }
    }
}
