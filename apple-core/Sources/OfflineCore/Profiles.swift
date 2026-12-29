import Foundation
import Observation

/// One account the device remembers.
public struct Profile: Identifiable, Equatable, Sendable {
    public let raw: JSON
    public init(_ raw: JSON) { self.raw = raw }
    public var id: String { raw["id"].words }
    public var name: String { raw["username"].words }
    public var avatar: JSON { raw["avatar"] }
    public var isCurrent: Bool { raw["current"].isTrue }
    var expired: Bool { raw["expired"].isTrue }
    var unlock: String { raw["unlock"].words }

    /// The line under the name.
    public func badge(_ texts: Texts) -> (glyph: Glyph?, text: String, shown: Bool)? {
        if isCurrent { return (nil, texts("profiles_current"), true) }
        if expired { return (.profileKey, texts("profiles_expired"), true) }
        return ["pin": (.profileLock, texts("profiles_needs_pin"), false), "password": (.profileKey, texts("profiles_needs_password"), false)][unlock]
    }

    private static let colors = [0x9B3F36, 0x8A5A2B, 0x477A48, 0x2F7474, 0x3B63A0, 0x704C9B, 0x9A3F6E, 0x666B75]
    /// The colour of an account without a picture, the same on every device.
    public static func color(_ name: String) -> Int {
        let sum = name.trimmed.lowercased().unicodeScalars.reduce(Int64(7)) { Int64(Int32(truncatingIfNeeded: $0) &* 31) + Int64($1.value) }
        return colors[Int(abs(sum) % Int64(colors.count))]
    }

    /// Where the picture is: one of ours, or one that was uploaded.
    public static func picture(_ avatar: JSON) -> (path: String, drawn: Bool)? {
        switch avatar["kind"].string {
        case "preset": avatar["id"].text.map { ("/avatars/\(quoted($0)).svg", true) }
        case "custom": avatar["url"].text.map { ($0, false) }
        default: nil
        }
    }
}

/// Who is watching: switching accounts, and taking them off the device.
@MainActor @Observable
public final class ProfilesModel {
    public enum Step: Equatable {
        case choose, busy
        case confirm(Profile)
        case pin(Profile, removing: Bool)
        case password(Profile, locked: Bool, expired: Bool, removing: Bool)
        case code(Profile)

        public var profile: Profile? {
            switch self {
            case .choose, .busy: nil
            case .confirm(let one), .pin(let one, _), .password(let one, _, _, _), .code(let one): one
            }
        }
    }

    public static let adding = "add"
    /// Asked at the start, when nobody is signed in any more.
    public let chooser: Bool
    public private(set) var profiles: [Profile] = []
    public var others: [Profile] { profiles.filter { !$0.isCurrent } }
    public private(set) var step = Step.choose
    public private(set) var pin = ""
    public var password = "" { didSet { if !password.isEmpty, !waits { said = nil } } }
    public var code = "" { didSet { if !code.isEmpty, !waits { said = nil } } }
    /// Why the accounts could not be read.
    public private(set) var failure: String?
    public private(set) var nobody = false
    /// Whom the row of accounts begins on.
    public private(set) var target: String?
    public private(set) var wait = 0
    private var said: String?
    private var limited: Int?
    private var answer: JSON = .null
    @ObservationIgnored private var countdown: Task<Void, Never>?
    @ObservationIgnored public let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private let child: Bool
    @ObservationIgnored private let asksCode: Bool
    @ObservationIgnored private let pause: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private let leaving: () -> Void
    @ObservationIgnored private let switched: () -> Void
    @ObservationIgnored private let empty: () -> Void

    /// `empty` hears that a chooser has nobody to offer, `leaving` that another account's session is about to be stored.
    public init(_ client: Client, _ texts: Texts, child: Bool = false, chooser: Bool = false, asksCode: Bool = false,
                pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                empty: @escaping () -> Void = {}, leaving: @escaping () -> Void = {}, switched: @escaping () -> Void) {
        (self.client, self.texts, self.child, self.chooser, self.asksCode, self.pause, self.empty, self.leaving, self.switched) =
            (client, texts, child, chooser, asksCode, pause, empty, leaving, switched)
    }

    /// Nothing is known about the accounts yet.
    public var isLoading: Bool { answer.isNull && failure == nil }
    public var canAdd: Bool { answer["canAdd"].isTrue && !child }
    public var canSignOut: Bool { answer["canSignOut"].isTrue }
    public var canSignOutInMenu: Bool { answer.isNull ? !child : answer["canSignOut"].isTrue }
    public var canRemove: Bool { answer["canRemove"].isTrue && !child }
    private var waits: Bool { wait > 0 }
    public var canSend: Bool { !waits }
    public var isBusy: Bool { step == .busy }
    public var canConfirm: Bool {
        guard canSend else { return false }
        switch step {
        case .confirm: return true
        case .pin: return !pin.isEmpty
        case .password: return !password.isEmpty
        case .code:
            return !password.isEmpty && !code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        case .choose, .busy: return false
        }
    }
    public var error: String? {
        limited.map { texts("err_too_many_attempts", wait > 0 ? wait : $0) } ?? said
    }

    /// Where the focus belongs among the accounts.
    public var start: String? {
        let others = profiles.filter { !$0.isCurrent }.map(\.id)
        if let target, others.contains(target) || target == Self.adding && canAdd { return target }
        return others.first ?? (canAdd ? Self.adding : nil)
    }

    public var title: String {
        switch step {
        case .choose, .busy: texts(chooser ? "profiles_who_is_watching" : "profiles_switch")
        case .confirm(let one), .pin(let one, true), .password(let one, _, _, true): texts("profiles_remove_title", one.name)
        case .pin(let one, false): texts("profiles_pin_for", one.name)
        case .password(let one, _, _, false): texts("profiles_password_for", one.name)
        case .code: texts("auth_code_title")
        }
    }

    public var hint: String? {
        switch step {
        case .password(let one, let locked, let expired, let removing):
            return expired ? texts("profiles_expired_hint") : locked ? texts("profiles_pin_locked") : !removing && one.unlock == "password" ? texts("profiles_set_pin_to_switch") : nil
        case .code: return nil
        default: return nil
        }
    }

    public func load() async { await read(gone: nil) }

    private func read(gone: String?) async {
        let before = profiles.filter { !$0.isCurrent }.map(\.id)
        (failure, nobody) = (nil, false)
        do {
            answer = try await client.profiles()
        } catch {
            if chooser, (error as? ApiError)?.status == 401 { return empty() }
            (answer, profiles) = (.null, [])
            failure = texts((error as? ApiError)?.key == "unreachable" ? "tv_err_unreachable" : "tv_err_generic")
            return
        }
        profiles = answer["profiles"].items.map(Profile.init)
        if chooser, profiles.isEmpty { return empty() }
        let now = profiles.filter { !$0.isCurrent }.map(\.id)
        if let gone, let at = before.firstIndex(of: gone) {
            target = now.indices.contains(at) ? now[at] : canAdd ? Self.adding : now.last
        }
        nobody = !chooser && now.isEmpty && !canAdd
    }

    // Pressing

    public func choose(_ one: Profile) { if !one.isCurrent { start(one, removing: false) } }
    /// Nothing for whoever is signed in, and nothing for a child.
    public func remove(_ one: Profile) { if !one.isCurrent, canRemove { start(one, removing: true) } }

    private func start(_ one: Profile, removing: Bool) {
        clear()
        switch one.unlock {
        case _ where one.expired: step = .password(one, locked: false, expired: true, removing: removing)
        case "none": if removing { step = .confirm(one) } else { send(one, false, [:]) }
        case "pin": step = one.raw["pinLocked"].isTrue ? .password(one, locked: true, expired: false, removing: removing) : .pin(one, removing: removing)
        default: step = .password(one, locked: false, expired: false, removing: removing)
        }
    }

    private func clear() {
        countdown?.cancel()
        (said, limited, pin, password, code, wait) = (nil, nil, "", "", "", 0)
    }

    public func press(_ digit: Int) {
        guard case .pin = step, pin.count < 8 else { return }
        pin += String(digit)
        if !waits {
            said = nil
            limited = nil
        }
    }
    public func erase() { pin = String(pin.dropLast()) }

    public func usePassword() {
        guard case .pin(let one, let removing) = step else { return }
        clear()
        step = .password(one, locked: false, expired: false, removing: removing)
    }

    /// Sends what was typed, or the answer to the question.
    public func confirm() {
        guard canConfirm else { return }
        switch step {
        case .choose, .busy: break
        case .confirm(let one): send(one, true, [:])
        case .pin(let one, let removing): send(one, removing, pin.isEmpty ? [:] : ["pin": .string(pin)])
        case .password(let one, _, _, let removing): send(one, removing, password.isEmpty ? [:] : ["password": .string(password)])
        case .code(let one):
            guard !code.trimmed.isEmpty, !password.isEmpty else { return }
            var secret: [String: JSON] = ["password": .string(password)]
            secret.merge(Client.secondFactor(code)) { $1 }
            send(one, false, secret)
        }
    }

    /// One step back. False when the page is to close, which a chooser never does.
    public func back() -> Bool {
        guard let one = step.profile else { return chooser }
        clear()
        (target, step) = (one.id, .choose)
        return true
    }

    private func send(_ one: Profile, _ removing: Bool, _ secret: [String: JSON]) {
        let before = step
        step = .busy
        Task {
            do {
                if !removing {
                    // What is still open belongs to the account before, so the new session waits for `switched`.
                    let next = client.staged()
                    try await next.switchProfile(one.id, secret)
                    leaving()
                    client.adopt(next)
                    (password, code) = ("", "")
                    return switched()
                }
                try await client.forgetProfile(one.id, secret)
                clear()
                await read(gone: one.id)
                step = .choose
            } catch { failed(error, one, removing, before) }
        }
    }

    private func failed(_ error: Error, _ one: Profile, _ removing: Bool, _ before: Step) {
        let error = error as? ApiError
        pin = ""
        limited = nil
        switch (error?.status, error?.key) {
        case (401, "err.badPin"): (step, said) = (before, texts("err_bad_pin"))
        case (401, "err.badCredentials"): (password, step) = ("", before); said = texts("err_bad_credentials")
        case (403, "err.pinLocked"): (password, said, step) = ("", nil, .password(one, locked: true, expired: false, removing: removing))
        case (_, "err.secondFactorRequired") where asksCode && !removing && isPassword(before):
            (code, said, step) = ("", nil, .code(one))
        case (_, "err.badCode") where isCode(before):
            (code, step, said) = ("", before, texts("err_bad_code"))
        case (403, "err.secondFactorRequired"): (password, step) = ("", .choose); said = texts("tv_switch_second_factor")
        case (404, _): (step, said) = (.choose, texts("err_profile_unavailable"))
        case (429, _):
            step = before
            count(from: error?.vars["seconds"].int ?? error?.retryAfter ?? 60)
        default: (step, said) = (before, texts(error?.key == "unreachable" ? "tv_err_unreachable" : "tv_err_generic"))
        }
        if isCode(before), !isCode(step) { (password, code) = ("", "") }
    }

    private func isPassword(_ step: Step) -> Bool {
        if case .password(_, _, _, false) = step { return true }
        return false
    }

    private func isCode(_ step: Step) -> Bool {
        if case .code = step { return true }
        return false
    }

    private func count(from seconds: Int) {
        countdown?.cancel()
        wait = seconds
        limited = seconds
        countdown = Task { [weak self, pause] in
            while (try? await pause(.seconds(1))) != nil, let self, !Task.isCancelled, self.wait > 0 { self.wait -= 1 }
        }
    }
}

/// Choosing the picture of the account.
@MainActor @Observable
public final class AvatarModel {
    public private(set) var all: [String] = []
    public private(set) var busy = false
    public private(set) var error: String?
    public let name: String
    public let avatar: JSON
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private let done: (JSON) -> Void

    public init(_ client: Client, _ account: Account, _ texts: Texts, done: @escaping (JSON) -> Void) { (self.client, name, avatar, self.texts, self.done) = (client, account.name, account.avatar, texts, done) }

    public var chosen: String? { avatar["kind"].string == "preset" ? avatar["id"].text : nil }

    public func load() async {
        do { all = try await client.avatars() } catch { self.error = texts.failed(error) }
    }

    /// Without a picture the account keeps its first letter.
    public func choose(_ one: String?) async {
        guard !busy else { return }
        (busy, error) = (true, nil)
        do {
            let answer = try await client.choose(avatar: one)
            guard !Task.isCancelled else { busy = false; return }
            done(answer)
        } catch is CancellationError {
            busy = false
        } catch {
            (self.error, busy) = (texts.failed(error), false)
        }
    }
}
