import Observation
import OfflineCore

/// The forced change of an administrator's password.
@MainActor @Observable public final class PasswordChange {
    public var currentPassword = "" { didSet { error = nil } }
    public var newPassword = "" { didSet { error = nil } }
    public var repeatedPassword = "" { didSet { error = nil } }
    public var code = "" { didSet { error = nil } }
    public var recovery = false { didSet { error = nil } }
    public private(set) var busy = false
    public private(set) var error: String?
    public let needsCode: Bool
    public let name: String

    private let client: Client
    private let account: Account
    private let texts: Texts
    private let leave: (() -> Void)?
    private let finished: (Client, Account) -> Void

    public init(_ client: Client, account: Account, texts: Texts, leave: (() -> Void)? = nil,
                done: @escaping (Client, Account) -> Void) {
        (self.client, self.account, self.texts, self.leave, finished) = (client, account, texts, leave, done)
        name = account.name
        needsCode = account.raw["twoFactor"].isTrue
    }

    public func submit() async {
        guard !busy else { return }
        if newPassword.unicodeScalars.count < 6 { error = texts("auth_new_password_too_short"); return }
        if newPassword != repeatedPassword { error = texts("auth_password_mismatch"); return }
        (busy, error) = (true, nil)
        defer { busy = false }
        do {
            var factor: [String: JSON] = [:]
            if needsCode {
                let value = code.trimmingCharacters(in: .whitespacesAndNewlines)
                if recovery {
                    factor["recoveryCode"] = .string(value)
                } else {
                    factor["code"] = .string(value.filter { $0.isASCII && $0.isNumber })
                }
            }
            let answer = try await client.changeCredentials(currentPassword: currentPassword, newPassword: newPassword,
                                                            code: factor["code"]?.string, recoveryCode: factor["recoveryCode"]?.string)
            (currentPassword, newPassword, repeatedPassword, code) = ("", "", "", "")
            finished(client, Account(answer))
        } catch {
            self.error = texts.describe(error)
        }
    }

    public func confirm() async { await submit() }

    public func back() {
        guard !busy else { return }
        leave?()
    }
}
