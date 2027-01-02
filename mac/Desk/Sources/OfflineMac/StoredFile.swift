import Darwin
import Foundation

public enum StoredFile {
    public static func write(_ data: Data, to target: URL) throws {
        let directory = target.deletingLastPathComponent()
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let temporary = directory.appendingPathComponent(
            "\(target.lastPathComponent).\(UUID().uuidString.lowercased())"
        )
        let descriptor = open(temporary.path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o666)
        guard descriptor >= 0 else { throw posixError() }
        var published = false
        defer {
            close(descriptor)
            if !published { unlink(temporary.path) }
        }
        try data.withUnsafeBytes { bytes in
            var written = 0
            while written < bytes.count {
                guard let base = bytes.baseAddress else { break }
                let count = Darwin.write(descriptor, base.advanced(by: written), bytes.count - written)
                if count < 0 {
                    if errno == EINTR { continue }
                    throw posixError()
                }
                written += count
            }
        }
        guard Darwin.rename(temporary.path, target.path) == 0 else { throw posixError() }
        published = true
    }
}

func posixError() -> NSError {
    NSError(domain: NSPOSIXErrorDomain, code: Int(errno), userInfo: [
        NSLocalizedDescriptionKey: String(cString: strerror(errno)),
    ])
}

func isMissingFile(_ error: Error) -> Bool {
    let error = error as NSError
    if error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError { return true }
    if error.domain == NSPOSIXErrorDomain && error.code == ENOENT { return true }
    return (error.userInfo[NSUnderlyingErrorKey] as? NSError).map { $0.code == ENOENT } == true
}
