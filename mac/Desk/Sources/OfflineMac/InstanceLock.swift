import Darwin
import Foundation

public final class InstanceLock {
    private let lock = NSLock()
    private var descriptor: Int32

    public init?(_ userData: URL) throws {
        try FileManager.default.createDirectory(at: userData, withIntermediateDirectories: true)
        let path = userData.appendingPathComponent("server.lock").path
        let opened = open(path, O_RDWR | O_CREAT | O_CLOEXEC, 0o600)
        guard opened >= 0 else { throw posixError() }
        if flock(opened, LOCK_EX | LOCK_NB) != 0 {
            let code = errno
            close(opened)
            if code == EWOULDBLOCK { return nil }
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(code))
        }
        // The app that started it is gone, or the lock would be taken, but the server writes for a few seconds more.
        if Self.isServerLeft(userData) {
            close(opened)
            return nil
        }
        descriptor = opened
    }

    /// Writes down the server the lock is for.
    public func belongs(to pid: Int32) {
        lock.lock()
        defer { lock.unlock() }
        guard descriptor >= 0, let started = Self.started(pid) else { return }
        let text = Array("\(pid) \(started)\n".utf8)
        ftruncate(descriptor, 0)
        _ = pwrite(descriptor, text, text.count, 0)
    }

    /// Whether the server that was written down still runs.
    public static func isServerLeft(_ userData: URL) -> Bool {
        guard let text = try? String(contentsOf: userData.appendingPathComponent("server.lock"), encoding: .utf8) else { return false }
        let parts = text.split(whereSeparator: \.isWhitespace)
        guard parts.count == 2, let pid = Int32(parts[0]), let then = UInt64(parts[1]) else { return false }
        return started(pid) == then
    }

    /// When a running process began: its number alone may already belong to another one.
    private static func started(_ pid: Int32) -> UInt64? {
        var info = proc_bsdinfo()
        let size = Int32(MemoryLayout<proc_bsdinfo>.size)
        guard pid > 0, proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_status != UInt32(SZOMB) else { return nil }
        return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
    }

    public func release() {
        lock.lock()
        defer { lock.unlock() }
        if descriptor >= 0 {
            flock(descriptor, LOCK_UN)
            close(descriptor)
            descriptor = -1
        }
    }

    deinit {
        release()
    }
}
