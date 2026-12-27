import Observation
import OfflineCore

/// The forced setup of two-factor sign-in, from password to scanned key to saved recovery codes.
@MainActor @Observable public final class SecondFactorSetup {
    public enum Step: Equatable, Sendable { case password, scan, recovery }

    public var password = "" { didSet { error = nil } }
    public var code = "" { didSet { error = nil } }
    public var name: String
    public var saved = false { didSet { error = nil } }
    public var copied = false
    public var factor: String {
        get { code }
        set { code = newValue }
    }
    public private(set) var step = Step.password
    public private(set) var secret = ""
    public private(set) var otpauthURI = ""
    public private(set) var codes: [String] = []
    public private(set) var busy = false
    public private(set) var error: String?

    private let client: Client
    private let account: Account
    private let texts: Texts
    private let leave: (() -> Void)?
    private let finished: (Client, Account) -> Void
    private var finishedSetup = false

    public init(_ client: Client, account: Account, texts: Texts, leave: (() -> Void)? = nil,
                done: @escaping (Client, Account) -> Void) {
        self.client = client
        self.account = account
        self.texts = texts
        self.leave = leave
        finished = done
        name = texts("two_factor_app_default_name", 1)
    }

    public var groupedKey: String { SignInModel.grouped(secret) }
    public var codesFile: String {
        "\(texts("two_factor_codes_file_header", account.name))\n\n\(codes.joined(separator: "\n"))\n"
    }

    public func submit() async {
        guard !busy else { return }
        switch step {
        case .password: await start()
        case .scan: await enable()
        case .recovery: await finish()
        }
    }

    public func confirm() async { await submit() }

    private func start() async {
        guard !password.isEmpty else { return }
        (busy, error) = (true, nil)
        defer { busy = false }
        do {
            let answer = try await client.twoFactorSetup(password)
            guard let nextSecret = answer["secret"].text, let uri = answer["otpauthUri"].text else { throw ApiError.notTheApp }
            (secret, otpauthURI, code) = (nextSecret, uri, "")
            password = ""
            step = .scan
        } catch {
            self.error = texts.describe(error)
        }
    }

    private func enable() async {
        let digits = code.filter { $0.isASCII && $0.isNumber }
        let app = String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(40))
        guard !digits.isEmpty, digits.count == 6, !app.isEmpty else { return }
        (busy, error) = (true, nil)
        defer { busy = false }
        do {
            let answer = try await client.twoFactorEnable(digits, name: app)
            codes = answer["recoveryCodes"].items.compactMap(\.string)
            code = ""
            (saved, copied, step) = (false, false, .recovery)
        } catch let caught as ApiError where caught.key == "err.twoFactorSetupExpired" {
            (secret, otpauthURI, code, step) = ("", "", "", .password)
            error = texts.describe(caught)
        } catch {
            if let caught = error as? ApiError, caught.key == "err.badCode" { code = "" }
            self.error = texts.describe(error)
        }
    }

    private func finish() async {
        guard saved, !finishedSetup else { return }
        (busy, error) = (true, nil)
        defer { busy = false }
        let current = (try? await client.me()).map(Account.init)
        let next = current.flatMap { $0.name == account.name && $0.unfinished == nil ? $0 : nil }
            ?? Account(account.raw.with("twoFactor", true).with("twoFactorSetupRequired", false))
        finishedSetup = true
        finished(client, next)
    }

    public func back() {
        guard !busy, step != .recovery || saved else { return }
        leave?()
    }
}
