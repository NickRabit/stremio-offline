import Foundation

public struct BoundAddress: Equatable, Sendable {
    public var port: Int
    public var address: String

    public init(port: Int, address: String) {
        self.port = port
        self.address = address
    }
}

public struct ServerErrorMessage: Equatable, Sendable {
    public var code: String?

    public init(code: String?) {
        self.code = code
    }
}

public struct Activity: Equatable, Sendable {
    public var streaming: Bool
    public var downloading: Bool

    public init(streaming: Bool, downloading: Bool) {
        self.streaming = streaming
        self.downloading = downloading
    }
}

public struct AccountRecoveryResult: Equatable, Sendable {
    public enum Outcome: String, Sendable {
        case recovered
        case restartRequired = "restart-required"
        case unknownAccount = "unknown-account"
        case recoveryFailed = "recovery-failed"
    }

    public var outcome: Outcome
    public var username: String?

    public init(outcome: Outcome, username: String? = nil) {
        self.outcome = outcome
        self.username = username
    }
}

public enum AccountRecoveryCheckOutcome: String, Equatable, Sendable {
    case match
    case unknownAccount = "unknown-account"
    case recoveryFailed = "recovery-failed"
    case weakPassword = "weak-password"
    case unavailable
}

public struct AccountRecoveryCheckResult: Equatable, Sendable {
    public var outcome: AccountRecoveryCheckOutcome
    public var reason: String?

    public init(outcome: AccountRecoveryCheckOutcome, reason: String? = nil) {
        self.outcome = outcome
        self.reason = reason
    }
}

public typealias AccountRecoveryCheck = AccountRecoveryCheckResult

public struct AccountRecoveryCheckReply: Equatable, Sendable {
    public var requestID: String
    public var outcome: AccountRecoveryCheckOutcome
    public var reason: String?

    public init(requestID: String, outcome: AccountRecoveryCheckOutcome, reason: String? = nil) {
        self.requestID = requestID
        self.outcome = outcome
        self.reason = reason
    }
}

public enum ServerMessages {
    public static func readReadyMessage(_ message: [String: Any]) -> BoundAddress? {
        guard message["type"] as? String == "ready",
              let port = integer(message["port"]), (1...65535).contains(port),
              let address = message["address"] as? String,
              !address.isEmpty, address.count <= 128 else { return nil }
        return BoundAddress(port: port, address: address)
    }

    public static func isProgressMessage(_ message: [String: Any]) -> Bool {
        message["type"] as? String == "progress"
    }

    public static func isRestartingMessage(_ message: [String: Any]) -> Bool {
        message["type"] as? String == "restarting"
    }

    public static func readErrorMessage(_ message: [String: Any]) -> ServerErrorMessage? {
        guard message["type"] as? String == "error" else { return nil }
        let code = message["code"] as? String
        return ServerErrorMessage(code: code?.isEmpty == false ? code : nil)
    }

    public static func readActivityMessage(_ message: [String: Any]) -> Activity? {
        guard message["type"] as? String == "activity",
              let streaming = boolean(message["streaming"]) else { return nil }
        return Activity(streaming: streaming, downloading: boolean(message["downloading"]) == true)
    }

    public static func readAccountRecoveryMessage(_ message: [String: Any]) -> AccountRecoveryResult? {
        guard message["type"] as? String == "account-recovery",
              let rawOutcome = message["outcome"] as? String,
              let outcome = AccountRecoveryResult.Outcome(rawValue: rawOutcome) else { return nil }
        let username: String?
        if let raw = message["username"], !(raw is NSNull) {
            guard let value = raw as? String, !value.isEmpty, value.count <= 200 else { return nil }
            username = value
        } else {
            username = nil
        }
        return AccountRecoveryResult(outcome: outcome, username: username)
    }

    public static func readAccountRecoveryCheckMessage(
        _ message: [String: Any]
    ) -> AccountRecoveryCheckReply? {
        guard message["type"] as? String == "desktop-recovery-key-check-result",
              let requestID = message["requestId"] as? String,
              validRequestID(requestID),
              let rawOutcome = message["outcome"] as? String,
              rawOutcome != "unavailable",
              let outcome = AccountRecoveryCheckOutcome(rawValue: rawOutcome) else { return nil }
        let reason = (message["reason"] as? String).flatMap { validReason($0) ? $0 : nil }
        return AccountRecoveryCheckReply(requestID: requestID, outcome: outcome, reason: reason)
    }

    private static func validRequestID(_ value: String) -> Bool {
        value.utf8.count == 36 && value.utf8.allSatisfy {
            $0 == 45 || ($0 >= 48 && $0 <= 57) || ($0 >= 65 && $0 <= 70) || ($0 >= 97 && $0 <= 102)
        }
    }

    private static func validReason(_ value: String) -> Bool {
        guard value.hasPrefix("auth.") else { return false }
        let suffix = value.dropFirst(5)
        return !suffix.isEmpty && suffix.unicodeScalars.allSatisfy {
            ($0.value >= 65 && $0.value <= 90) || ($0.value >= 97 && $0.value <= 122)
        }
    }
}
