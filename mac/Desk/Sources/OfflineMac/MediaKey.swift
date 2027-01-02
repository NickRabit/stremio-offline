import CryptoKit
import Darwin
import Foundation

public enum MediaKeyOutcome: String, Equatable, Sendable {
    case existing
    case created
    case declined
    case failed
}

public enum MediaKey {
    public static let fileEnvironment = "MEDIA_SERVER_KEY_FILE"
    public static let fileName = "media-server.key"
    public static let secretsDirectory = "media-server-secrets"
    private static let keyBytes = 32

    public static func path(in userData: URL) -> String {
        userData.appendingPathComponent(fileName).path
    }

    public static func mediaServerKeyPath(_ userData: URL) -> String {
        path(in: userData)
    }

    public static func prepareDesktopMediaKey(
        userData: URL,
        parentEnvironment: [String: String],
        log: ((String) -> Void)? = nil
    ) -> String {
        prepare(userData: userData, parentEnvironment: parentEnvironment, log: log)
    }

    public static func prepare(
        userData: URL,
        parentEnvironment: [String: String],
        log: ((String) -> Void)? = nil
    ) -> String {
        if let override = parentEnvironment[fileEnvironment],
           !override.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return override
        }
        let intended = path(in: userData)
        let outcome = establish(userData: userData, intended: intended)
        if outcome == .declined {
            log?("The desktop media-server key was not created because this install may already hold encrypted credentials.")
        } else if outcome == .failed {
            log?("The desktop media-server key could not be prepared; remote-server credentials cannot be stored.")
        }
        return intended
    }

    public static func establish(userData: URL, intended: String) -> MediaKeyOutcome {
        do {
            if exists(intended) { return .existing }
            guard try ensureRealDirectory(userData) else { return .declined }
            if try hasCredentialEvidence(userData) { return .declined }
            return try publish(in: userData, intended: intended)
        } catch {
            return .failed
        }
    }

    private static func publish(in userData: URL, intended: String) throws -> MediaKeyOutcome {
        let temporary = userData.appendingPathComponent("\(fileName).\(UUID().uuidString.lowercased()).tmp").path
        let descriptor = open(temporary, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw posixError() }
        defer { unlink(temporary) }
        var bytes = Array(SymmetricKey(size: .bits256).withUnsafeBytes { Array($0) })
        var written = 0
        while written < bytes.count {
            let remaining = bytes.count - written
            let count = bytes.withUnsafeMutableBytes {
                Darwin.write(descriptor, $0.baseAddress?.advanced(by: written), remaining)
            }
            if count < 0 {
                if errno == EINTR { continue }
                close(descriptor)
                throw posixError()
            }
            written += count
        }
        if fsync(descriptor) != 0 {
            let error = posixError()
            close(descriptor)
            throw error
        }
        close(descriptor)
        var info = stat()
        guard lstat(temporary, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG else {
            return .declined
        }
        if info.st_mode & 0o077 != 0 || info.st_uid != getuid() { return .declined }
        if link(temporary, intended) != 0 {
            if errno == EEXIST { return .existing }
            throw posixError()
        }
        return .created
    }

    private static func exists(_ path: String) -> Bool {
        var info = stat()
        return lstat(path, &info) == 0
    }

    private static func ensureRealDirectory(_ directory: URL) throws -> Bool {
        var info = stat()
        if lstat(directory.path, &info) == 0 {
            return (info.st_mode & S_IFMT) == S_IFDIR
        }
        guard errno == ENOENT else { throw posixError() }
        try FileManager.default.createDirectory(
            at: directory,
            withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        guard lstat(directory.path, &info) == 0 else { return false }
        return (info.st_mode & S_IFMT) == S_IFDIR
    }

    private static func hasCredentialEvidence(_ userData: URL) throws -> Bool {
        let instance = userData.appendingPathComponent("instance")
        var info = stat()
        if lstat(instance.path, &info) == 0 {
            guard (info.st_mode & S_IFMT) == S_IFDIR else { return true }
        } else if errno != ENOENT {
            return true
        }
        if try stateBindsSecret(instance.appendingPathComponent("state.json").path) { return true }
        return try vaultHasEntries(instance.appendingPathComponent(secretsDirectory).path)
    }

    private static func stateBindsSecret(_ file: String) throws -> Bool {
        var info = stat()
        if lstat(file, &info) != 0 {
            return errno != ENOENT
        }
        guard (info.st_mode & S_IFMT) == S_IFREG else { return true }
        let data: Data
        do { data = try Data(contentsOf: URL(fileURLWithPath: file)) } catch { return true }
        guard let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
              let body = value as? [String: Any] else { return true }
        guard let rawConnections = body["mediaConnections"] else { return false }
        guard let connections = rawConnections as? [Any] else { return true }
        return connections.contains { entry in
            guard let record = entry as? [String: Any],
                  let reference = record["secretRef"] as? String else { return false }
            return !reference.isEmpty
        }
    }

    private static func vaultHasEntries(_ directory: String) throws -> Bool {
        var info = stat()
        if lstat(directory, &info) != 0 { return errno != ENOENT }
        guard (info.st_mode & S_IFMT) == S_IFDIR else { return true }
        guard let stream = opendir(directory) else { return true }
        defer { closedir(stream) }
        while let entry = readdir(stream) {
            let name = withUnsafePointer(to: entry.pointee.d_name) {
                $0.withMemoryRebound(to: CChar.self, capacity: Int(NAME_MAX) + 1) { String(cString: $0) }
            }
            if name != "." && name != ".." { return true }
        }
        return false
    }
}
