import Observation
import OfflineCore

/// Creating the first account and, unless the server is restricted, its optional TMDB key.
@MainActor @Observable public final class FirstRun {
    public enum Step: Equatable, Sendable { case account, tmdb }

    public var username = "" { didSet { error = nil } }
    public var password = "" { didSet { error = nil } }
    public var repeatedPassword = "" { didSet { error = nil } }
    public var tmdbKey = "" { didSet { error = nil } }
    public var language: String {
        didSet {
            let chosen = Texts(language)
            if chosen.language != language { language = chosen.language; return }
            guard chosen.language != texts.language else { return }
            texts = chosen
            changed(texts)
        }
    }
    public private(set) var texts: Texts
    public private(set) var step = Step.account
    public private(set) var busy = false
    public private(set) var error: String?
    public let restricted: Bool
    public let changeServer: () -> Void

    private let client: Client
    private let changed: (Texts) -> Void
    private let taken: () -> Void
    private let finished: (Client, Account) -> Void
    private var created: Account?

    /// `taken` hears that somebody else has created the first account meanwhile.
    public init(_ client: Client, _ texts: Texts, language: String? = nil, restricted: Bool = false,
                changed: @escaping (Texts) -> Void = { _ in }, changeServer: @escaping () -> Void = {}, taken: @escaping () -> Void = {}, done: @escaping (Client, Account) -> Void) {
        let chosen = Texts(language ?? texts.language)
        self.client = client
        self.texts = chosen
        self.language = chosen.language
        self.restricted = restricted
        self.changed = changed
        (self.changeServer, self.taken) = (changeServer, taken)
        finished = done
    }

    public var needsKey: Bool { step == .tmdb && tmdbKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    public func submit() async {
        guard !busy else { return }
        switch step {
        case .account: await create()
        case .tmdb: await saveKey()
        }
    }

    public func confirm() async { await submit() }

    private func create() async {
        let name = username.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.utf16.count < 3 { error = texts("auth_username_too_short"); return }
        if password.unicodeScalars.count < 12 { error = texts("auth_admin_password_length"); return }
        if password != repeatedPassword { error = texts("auth_password_mismatch"); return }
        (busy, error) = (true, nil)
        defer { busy = false }
        do {
            let answer = try await client.setup(name, password, language)
            var account = Account(answer)
            if account.name.isEmpty { account = Account(answer.with("username", .string(name))) }
            (password, repeatedPassword) = ("", "")
            if restricted {
                await finish(account)
            } else {
                created = account
                step = .tmdb
            }
        } catch let error as ApiError where error.key == "err.setupDone" {
            taken()
        } catch {
            self.error = texts.describe(error)
        }
    }

    private func saveKey() async {
        let value = tmdbKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty else { return }
        (busy, error) = (true, nil)
        defer { busy = false }
        do {
            _ = try await client.change(["tmdbApiKey": .string(value)])
            if let created { await finish(created) }
        } catch {
            self.error = texts.describe(error)
        }
    }

    /// Leaving this step makes no request.
    public func skip() async {
        guard !busy, step == .tmdb, let created else { return }
        busy = true
        defer { busy = false }
        await finish(created)
    }

    private func finish(_ account: Account) async {
        let current = (try? await client.me()).map(Account.init)
        let next = current.flatMap { $0.name == account.name && $0.unfinished == nil ? $0 : nil } ?? account
        finished(client, next)
    }
}
