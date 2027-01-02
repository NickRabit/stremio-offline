import Darwin
import Foundation

public struct DownloadPlaces: Equatable, Sendable {
    public var home: String
    public var userData: String
    public var knownFolders: [String]
    public var installDir: String?

    public init(home: String, userData: String, knownFolders: [String] = [], installDir: String? = nil) {
        self.home = home
        self.userData = userData
        self.knownFolders = knownFolders
        self.installDir = installDir
    }
}

public enum DownloadDirFailure: String, Equatable, Sendable {
    case notAbsolute = "not-absolute"
    case notFolder = "not-folder"
    case notWritable = "not-writable"
    case reserved
}

public enum DownloadDirResult: Equatable, Sendable {
    case ok(dir: String, owned: Bool)
    case failure(DownloadDirFailure)
}

public struct DownloadOwnership: Codable, Equatable, Sendable {
    public var dir: String
    public var owned: Bool

    public init(dir: String, owned: Bool) {
        self.dir = dir
        self.owned = owned
    }
}

public typealias Places = DownloadPlaces
public typealias Ownership = DownloadOwnership

public protocol DownloadFolderFileSystem {
    func isDirectory(_ path: String) throws -> Bool
    func entries(_ path: String) throws -> [String]
    func createDirectory(_ path: String) throws
    func writeEmptyExclusive(_ path: String) throws
    func remove(_ path: String) throws
    func realPath(_ path: String) throws -> String
}

public typealias DownloadDirFs = DownloadFolderFileSystem

public struct DiskDownloadFolderFileSystem: DownloadFolderFileSystem, Sendable {
    public init() {}

    public func isDirectory(_ path: String) throws -> Bool {
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDirectory) else {
            throw NSError(domain: NSPOSIXErrorDomain, code: Int(ENOENT))
        }
        return isDirectory.boolValue
    }

    public func entries(_ path: String) throws -> [String] {
        try FileManager.default.contentsOfDirectory(atPath: path)
    }

    public func createDirectory(_ path: String) throws {
        try FileManager.default.createDirectory(atPath: path, withIntermediateDirectories: true)
    }

    public func writeEmptyExclusive(_ path: String) throws {
        let descriptor = open(path, O_WRONLY | O_CREAT | O_EXCL | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { throw posixError() }
        close(descriptor)
    }

    public func remove(_ path: String) throws {
        try FileManager.default.removeItem(atPath: path)
    }

    public func realPath(_ path: String) throws -> String {
        guard let resolved = path.withCString({ realpath($0, nil) }) else { throw posixError() }
        defer { free(resolved) }
        return String(cString: resolved)
    }
}

public enum DownloadFolder {
    public static let ownershipFile = "download-folder.json"
    private static let ignored: Set<String> = [".DS_Store", ".localized", "desktop.ini", "Thumbs.db"]
    private static let homeFolders: Set<String> = [
        "Applications", "Desktop", "Documents", "Downloads", "Library", "Movies", "Music", "Pictures", "Public",
    ]

    public static func reserved(_ directory: String, places: DownloadPlaces) -> Bool {
        let resolved = resolve(directory)
        let root = URL(fileURLWithPath: resolved).rootComponentPath
        if resolved == root { return true }
        if isAncestorOrSame(resolved, of: resolve(places.home)) { return true }
        if isAncestorOrSame(resolved, of: resolve(places.userData)) { return true }
        if let installDir = places.installDir {
            let installed = resolve(installDir)
            if isAncestorOrSame(resolved, of: installed) || isAncestorOrSame(installed, of: resolved) {
                return true
            }
        }
        let downloads = URL(fileURLWithPath: resolve(places.userData)).appendingPathComponent("downloads").path
        return isAncestorOrSame(resolve(places.userData), of: resolved) && resolved != downloads
    }

    public static func protected(_ directory: String, places: DownloadPlaces) -> Bool {
        let resolved = resolve(directory)
        let home = resolve(places.home)
        for name in homeFolders where resolved == URL(fileURLWithPath: home).appendingPathComponent(name).path {
            return true
        }
        if resolved.hasPrefix("/Volumes/") {
            let rest = resolved.dropFirst("/Volumes/".count)
            if !rest.isEmpty && !rest.contains("/") { return true }
        }
        if resolved != "/" && places.knownFolders.contains(where: { known in
            let folder = resolve(known)
            return isAncestorOrSame(resolved, of: folder)
        }) { return true }
        return false
    }

    /// An app of its own needs a folder of its own: two that share one would both take it for theirs, and a reset deletes it.
    public static func suggested(home: String, videos: String, app: String = "Stremio Offline") -> String {
        URL(fileURLWithPath: resolve(videos)).appendingPathComponent(app).path
    }

    public static func prepare(
        _ input: String?,
        places: DownloadPlaces,
        fileSystem: any DownloadFolderFileSystem = DiskDownloadFolderFileSystem()
    ) async -> DownloadDirResult {
        guard let input, input.hasPrefix("/"), input.utf16.count <= 1024,
              !input.utf8.contains(0) else { return .failure(.notAbsolute) }
        let resolved = resolve(input)
        if reserved(resolved, places: places) { return .failure(.reserved) }

        let exists: Bool
        do {
            guard try fileSystem.isDirectory(resolved) else { return .failure(.notFolder) }
            exists = true
        } catch {
            if !isMissingFile(error) { return .failure(.notWritable) }
            exists = false
        }

        let real = exists
            ? (try? fileSystem.realPath(resolved)) ?? resolved
            : realPathOfMissing(resolved, fileSystem: fileSystem)
        var spelledReserved = false
        var spelledProtected = false
        if real != resolved {
            let realPlaces = DownloadPlaces(
                home: (try? fileSystem.realPath(places.home)) ?? places.home,
                userData: (try? fileSystem.realPath(places.userData)) ?? places.userData,
                knownFolders: places.knownFolders.map { (try? fileSystem.realPath($0)) ?? $0 },
                installDir: places.installDir.map { (try? fileSystem.realPath($0)) ?? $0 }
            )
            spelledReserved = reserved(real, places: realPlaces)
            spelledProtected = protected(real, places: realPlaces)
        }
        if spelledReserved { return .failure(.reserved) }

        var fresh = false
        if exists {
            fresh = ((try? fileSystem.entries(resolved)) ?? ["?"]).allSatisfy { ignored.contains($0) }
        } else {
            do {
                try fileSystem.createDirectory(resolved)
                fresh = true
            } catch {
                return .failure(.notWritable)
            }
        }
        let probe = URL(fileURLWithPath: resolved)
            .appendingPathComponent(".stremio-offline-write-test-\(UUID().uuidString.lowercased())").path
        do {
            try fileSystem.writeEmptyExclusive(probe)
        } catch {
            return .failure(.notWritable)
        }
        try? fileSystem.remove(probe)
        return .ok(
            dir: resolved,
            owned: fresh && !spelledProtected && !protected(resolved, places: places)
        )
    }

    public static func readOwnership(_ userData: URL) -> DownloadOwnership? {
        guard let data = try? Data(contentsOf: userData.appendingPathComponent(ownershipFile)),
              let ownership = try? JSONDecoder().decode(DownloadOwnership.self, from: data) else { return nil }
        return ownership
    }

    public static func writeOwnership(_ ownership: DownloadOwnership, to userData: URL) throws {
        var data = try JSONEncoder().encode(ownership)
        data.append(0x0a)
        try StoredFile.write(data, to: userData.appendingPathComponent(ownershipFile))
    }

    public static func mayTrash(
        _ directory: String,
        stored: String?,
        ownership: DownloadOwnership?,
        places: DownloadPlaces
    ) -> Bool {
        let resolved = resolve(directory)
        if reserved(resolved, places: places) || protected(resolved, places: places) { return false }
        let downloads = URL(fileURLWithPath: resolve(places.userData)).appendingPathComponent("downloads").path
        guard let stored else { return resolved == downloads }
        guard let ownership, ownership.owned,
              resolve(ownership.dir) == resolved,
              resolve(stored) == resolved else { return false }
        return true
    }

    public static func mayTrashReal(
        _ directory: String,
        stored: String?,
        ownership: DownloadOwnership?,
        places: DownloadPlaces,
        fileSystem: any DownloadFolderFileSystem = DiskDownloadFolderFileSystem()
    ) async -> Bool {
        guard mayTrash(directory, stored: stored, ownership: ownership, places: places) else { return false }
        let real = (try? fileSystem.realPath(directory)) ?? directory
        let realPlaces = DownloadPlaces(
            home: (try? fileSystem.realPath(places.home)) ?? places.home,
            userData: (try? fileSystem.realPath(places.userData)) ?? places.userData,
            knownFolders: places.knownFolders.map { (try? fileSystem.realPath($0)) ?? $0 },
            installDir: places.installDir.map { (try? fileSystem.realPath($0)) ?? $0 }
        )
        return mayTrash(real, stored: stored, ownership: ownership, places: realPlaces)
    }

    private static func resolve(_ path: String) -> String {
        URL(fileURLWithPath: path).standardizedFileURL.path
    }

    private static func realPathOfMissing(
        _ path: String,
        fileSystem: any DownloadFolderFileSystem
    ) -> String {
        var tail: [String] = []
        var current = path
        while current != "/" {
            if let real = try? fileSystem.realPath(current) {
                return tail.reversed().reduce(real) { $0 + "/" + $1 }
            }
            let parent = URL(fileURLWithPath: current).deletingLastPathComponent().path
            if parent == current { return path }
            tail.append(URL(fileURLWithPath: current).lastPathComponent)
            current = parent
        }
        return tail.reversed().reduce("/") { $0 == "/" ? "/" + $1 : $0 + "/" + $1 }
    }
}

private func isAncestorOrSame(_ ancestor: String, of child: String) -> Bool {
    if ancestor == child { return true }
    let prefix = ancestor == "/" ? "/" : ancestor + "/"
    return child.hasPrefix(prefix)
}

private extension URL {
    var rootComponentPath: String { "/" }
}
