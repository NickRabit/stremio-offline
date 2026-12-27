import Darwin
import Foundation
import OfflineCore

/// The one line a crash leaves behind for the next start, since nobody can read the television's own reports.
enum CrashNote {
    private static let file = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appending(path: "crash.txt")

    static func watch() {
        #if DEBUG
        // A debugger wants them for itself.
        if ProcessInfo.processInfo.environment["ATV_KEEPS_CRASHES"] == nil { return }
        #endif
        // Everything the handler needs exists before it: a crashed app may not ask for memory.
        crashPath = file.withUnsafeFileSystemRepresentation { strdup($0!) }
        for signal in [SIGTRAP, SIGABRT, SIGSEGV, SIGBUS, SIGILL, SIGFPE] { Darwin.signal(signal, crashNote) }
    }

    /// Takes the note of the previous run away.
    static func take() -> Crash? {
        defer { try? FileManager.default.removeItem(at: file) }
        return (try? String(contentsOf: file, encoding: .utf8)).flatMap { Crash($0, app: ProcessInfo.processInfo.processName) }
    }
}

nonisolated(unsafe) private var crashPath: UnsafeMutablePointer<CChar>?
nonisolated(unsafe) private let crashCalls = UnsafeMutablePointer<UnsafeMutableRawPointer?>.allocate(capacity: 64)

private func crashNote(_ number: Int32) {
    if let crashPath {
        let file = open(crashPath, O_WRONLY | O_CREAT | O_TRUNC, 0o600)
        if file >= 0 {
            var digits: (UInt8, UInt8, UInt8) = (UInt8(48 + number / 10 % 10), UInt8(48 + number % 10), 10)
            write(file, &digits, 3)
            backtrace_symbols_fd(crashCalls, backtrace(crashCalls, 64), file)
            close(file)
        }
    }
    // The system still makes its own report.
    signal(number, SIG_DFL)
    raise(number)
}
