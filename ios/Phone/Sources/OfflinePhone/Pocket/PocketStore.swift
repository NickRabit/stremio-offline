import CryptoKit
import Foundation
import OfflineCore

/// What one account has in this device from one server: the films, what their pages need, and what was watched away from the server.
public final class PocketStore: @unchecked Sendable {
    public let folder: URL
    private let lock = NSRecursiveLock()
    private var known: [PocketTitle]?
    private var lists: [String: JSON] = [:]

    public init(_ root: URL, server: String, account: String) {
        folder = root.appending(path: Self.name(server + "\n" + account), directoryHint: .isDirectory)
    }

    static func name(_ words: String) -> String {
        SHA256.hash(data: Data(words.utf8)).prefix(16).map { byte in
            let hex = String(byte, radix: 16)
            return byte < 16 ? "0" + hex : hex
        }.joined()
    }

    /// Everything the account asked for, the newest first.
    public var titles: [PocketTitle] { lock.withLock { all() } }

    /// Only what can be played now. A file that went missing takes its title out until it is fetched again.
    public var ready: [PocketTitle] {
        titles.filter { $0.isReady && FileManager.default.fileExists(atPath: file($0).path(percentEncoded: false)) }
    }

    public func title(_ id: String) -> PocketTitle? { titles.first { $0.id == id } }

    public func put(_ title: PocketTitle) {
        lock.withLock {
            var now = all().filter { $0.id != title.id }
            now.append(title)
            known = now.sorted { $0.addedAt > $1.addedAt }
            write(title.record, to: folder(of: title.id).appending(path: "title.json"))
        }
    }

    public func remove(_ id: String) {
        lock.withLock {
            known = all().filter { $0.id != id }
            try? FileManager.default.removeItem(at: folder(of: id))
        }
    }

    public func removeAll() {
        lock.withLock {
            (known, lists) = ([], [:])
            try? FileManager.default.removeItem(at: folder)
        }
    }

    /// Where the parts of a title lie. The identifier is ours, so no name from the server can lead out of the folder.
    public func folder(of id: String) -> URL {
        folder.appending(path: "titles", directoryHint: .isDirectory).appending(path: Self.name(id), directoryHint: .isDirectory)
    }

    public func file(_ title: PocketTitle) -> URL { folder(of: title.id).appending(path: title.fileName) }

    /// Makes the folder of a title. Films stay out of the backup: they can be fetched again.
    public func prepare(_ id: String) throws -> URL {
        let place = folder(of: id)
        try FileManager.default.createDirectory(at: place, withIntermediateDirectories: true)
        var root = folder.appending(path: "titles", directoryHint: .isDirectory), values = URLResourceValues()
        values.isExcludedFromBackup = true
        try? root.setResourceValues(values)
        return place
    }

    /// A small list kept beside the films, for example the positions.
    public func read(_ name: String) -> JSON {
        lock.withLock {
            if let value = lists[name] { return value }
            let value = (try? Data(contentsOf: folder.appending(path: name + ".json"))).flatMap { try? JSON(data: $0) } ?? .null
            lists[name] = value
            return value
        }
    }

    public func write(_ name: String, _ value: JSON) {
        lock.withLock {
            guard lists[name] != value else { return }
            lists[name] = value
            write(value, to: folder.appending(path: name + ".json"))
        }
    }

    /// Reads and writes a list without anybody in between.
    public func change(_ name: String, _ change: (JSON) -> JSON) {
        lock.withLock { write(name, change(read(name))) }
    }

    private func all() -> [PocketTitle] {
        if let known { return known }
        let places = (try? FileManager.default.contentsOfDirectory(at: folder.appending(path: "titles"), includingPropertiesForKeys: nil)) ?? []
        let found = places.compactMap { place in
            (try? Data(contentsOf: place.appending(path: "title.json"))).flatMap { try? JSON(data: $0) }.flatMap(PocketTitle.init)
        }.sorted { $0.addedAt > $1.addedAt }
        known = found
        return found
    }

    private func write(_ value: JSON, to file: URL) {
        try? FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? value.data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}

/// One film or episode in this device, with everything its page and the player ask the server for.
public struct PocketTitle: Equatable, Sendable, Identifiable {
    public enum State: String, Sendable { case waiting, loading, checking, ready, failed }

    public private(set) var record: JSON

    public init?(_ record: JSON) {
        guard record["id"].text != nil, record["path"].text != nil else { return nil }
        self.record = record
    }

    public init(id: String = UUID().uuidString, path: String, addedAt: String) {
        record = ["id": .string(id), "path": .string(path), "addedAt": .string(addedAt), "state": "waiting"]
    }

    public subscript(name: String) -> JSON {
        get { record[name] }
        set { record = record.with(name, newValue) }
    }

    public var id: String { record["id"].words }
    /// The path the server knows the file by.
    public var path: String { record["path"].words }
    public var addedAt: String { record["addedAt"].words }
    public var state: State {
        get { State(rawValue: record["state"].words) ?? .waiting }
        set { self["state"] = .string(newValue.rawValue) }
    }
    /// The key of the text that says why it failed or waits.
    public var reason: String? {
        get { record["reason"].text }
        set { self["reason"] = newValue.map(JSON.string) ?? .null }
    }
    public var isReady: Bool { state == .ready }
    public var size: Int { record["size"].int ?? 0 }
    var fileName: String { "film." + (record["extension"].text ?? "mp4") }

    /// The library's rows from the top one to the file itself, as the server listed them.
    var trail: [JSON] { record["trail"].items }
    var item: JSON { trail.last ?? .null }
    var season: Int? { item["season"].int }
    var episode: Int? { item["episode"].int }
    public var name: String { item["label"].text ?? path.split(separator: "/").last.map(String.init) ?? path }
    /// The folder of the show an episode belongs to.
    var showFolder: JSON? {
        guard episode != nil, trail.count > 1 else { return nil }
        let folders = trail.dropLast().filter { $0["kind"].string == "folder" }
        return folders.last { $0["titleType"].string == "series" } ?? folders.first
    }

    /// The key a position is kept under: the title's own when the file is known to be one, else the file's.
    var progressKey: String {
        guard let type = item["titleType"].text, let id = item["titleId"].text else { return "file:" + path }
        if type == "movie" { return "movie:" + id }
        guard let season, let episode else { return "file:" + path }
        return "series:\(id):\(season):\(episode)"
    }
}
