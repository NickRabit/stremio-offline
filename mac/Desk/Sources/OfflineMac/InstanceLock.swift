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
        descriptor = opened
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
