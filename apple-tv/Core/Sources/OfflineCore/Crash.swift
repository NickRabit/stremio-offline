import Foundation

/// What the previous run left when it crashed.
public struct Crash: Equatable, Sendable {
    public let signal, at: String
    /// Sent to the server's log: no names of titles, no addresses.
    public var context: [String: String] { ["exception": signal, "at": at] }

    /// The note is the signal and under it the calls it came from, the last one first.
    public init?(_ note: String, app: String) {
        let lines = note.split(whereSeparator: \.isNewline).map { $0.split(separator: " ", omittingEmptySubsequences: true).map(String.init) }.filter { !$0.isEmpty }
        guard let first = lines.first, first.count == 1, let number = Int32(first[0]) else { return nil }
        signal = Self.names[number] ?? "signal \(number)"
        // "3   StremioOffline   0x0000000104c3a1b8 $s14Stremio… + 120"
        let calls = lines.dropFirst().filter { $0.count >= 4 && $0[1] == app && !$0[3].contains("crashNote") }.prefix(4).map { $0[3...].joined(separator: " ") }
        at = String(calls.joined(separator: " < ").prefix(600))
    }

    private static let names: [Int32: String] = [SIGTRAP: "SIGTRAP", SIGABRT: "SIGABRT", SIGSEGV: "SIGSEGV", SIGBUS: "SIGBUS", SIGILL: "SIGILL", SIGFPE: "SIGFPE"]
}
