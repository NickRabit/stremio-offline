import CryptoKit
import Foundation
import OfflineCore

/// What one account has in this device from one server: the films, what their pages need, and what was watched away from the server.
public final class PocketStore: @unchecked Sendable {
    public let folder: URL
    private let lock = NSRecursiveLock()
    private var known: [PocketTitle]?
    /// Removed since the app started: one of them can still be playing and say where it stopped.
    private var removed: [PocketTitle] = []
    /// When each title last ended, so that its credits stay one play even after the server has heard of it.
    private var endings: [String: String] = [:]
    private var wipes = 0
    private var sendingMembership = false

    func beginMembershipSync() -> Bool {
        together {
            guard !sendingMembership else { return false }
            sendingMembership = true
            return true
        }
    }

    func finishMembershipSync() { together { sendingMembership = false } }
    var membershipBusy: Bool { together { sendingMembership } }
    /// Grows whenever everything of the account is deleted.
    var wiped: Int { lock.withLock { wipes } }
    private var lists: [String: JSON] = [:]
    private let root: URL
    private let server: String

    /// The account is known by its identifier: a name can be changed, or given to somebody else.
    public init(_ root: URL, server: String, account: String) {
        (self.root, self.server) = (root, server)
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
        titles.filter(plays)
    }

    public var opens: Bool { titles.contains(where: plays) }

    public func plays(_ title: PocketTitle) -> Bool {
        title.isReady && FileManager.default.fileExists(atPath: file(title).path(percentEncoded: false))
    }

    public func title(_ id: String) -> PocketTitle? { titles.first { $0.id == id } }

    @discardableResult public func put(_ title: PocketTitle) -> Bool {
        put([title])
    }

    /// Whether the disk took every record.
    @discardableResult public func put(_ titles: [PocketTitle]) -> Bool {
        lock.withLock {
            let titles = Array(Dictionary(titles.map { ($0.id, $0) }, uniquingKeysWith: { $1 }).values)
            let fresh = Set(titles.map(\.id))
            var now = all().filter { !fresh.contains($0.id) }
            now.append(contentsOf: titles)
            known = now.sorted(by: Self.inOrder)
            return titles.reduce(true) { write($1.record, to: folder(of: $1.id).appending(path: "title.json")) && $0 }
        }
    }

    /// The title a page speaks of by its file or by its name, and whether it is gone. Two files of one film share its
    /// name, so the file decides first.
    func spoken(_ key: String) -> (title: PocketTitle, gone: Bool)? {
        lock.withLock {
            let own = { (title: PocketTitle) in "file:" + title.path == key }, named = { (title: PocketTitle) in title.progressKey == key }
            if let title = all().first(where: own) { return (title, false) }
            if let title = removed.last(where: own) { return (title, true) }
            if let title = all().first(where: named) { return (title, false) }
            return removed.last(where: named).map { ($0, true) }
        }
    }

    /// Several steps nobody else comes between.
    func together<Answer>(_ steps: () -> Answer) -> Answer { lock.withLock(steps) }

    /// Notes that a title ended, or that it plays again; answers the end noted before.
    @discardableResult func ends(_ key: String, at: String?) -> String? {
        lock.withLock {
            let before = endings[key]
            endings[key] = at
            return before
        }
    }

    public func remove(_ id: String) {
        remove([id])
    }

    public func remove(_ ids: [String]) {
        let gone = Set(ids)
        lock.withLock {
            removed += all().filter { gone.contains($0.id) }
            known = all().filter { !gone.contains($0.id) }
            for id in ids { try? FileManager.default.removeItem(at: folder(of: id)) }
            removeEmptyTitlesDirectory()
        }
    }

    public func removeAll() {
        lock.withLock {
            (known, lists, removed, endings) = ([], [:], [], [:])
            wipes += 1
            try? FileManager.default.removeItem(at: folder)
        }
    }

    /// Deletes what an account of the same name had here before the server replaced it. Nobody can sign in to it any more.
    func forgetReplaced(by account: JSON) {
        write("place", ["server": .string(server), "account": account["id"], "name": account["username"]])
        let others = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        for other in others where other.lastPathComponent != folder.lastPathComponent {
            guard let place = (try? Data(contentsOf: other.appending(path: "place.json"))).flatMap({ try? JSON(data: $0) }),
                  place["server"].string == server, place["name"] == account["username"], !account["id"].isNull, place["account"] != account["id"] else { continue }
            try? FileManager.default.removeItem(at: other)
        }
    }

    /// Deletes anything the account no longer has a record for. The record itself names every file allowed in its folder.
    public func sweep() -> Int {
        lock.withLock {
            let manager = FileManager.default
            let titles = folder.appending(path: "titles", directoryHint: .isDirectory)
            let entries = (try? manager.contentsOfDirectory(at: titles, includingPropertiesForKeys: nil)) ?? []
            // After a restart the system may start the app before the first unlock, when records are there but cannot be read.
            guard !entries.contains(where: { entry in
                let record = entry.appending(path: "title.json")
                return manager.fileExists(atPath: record.path(percentEncoded: false)) && (try? Data(contentsOf: record)) == nil
            }) else { return 0 }
            var found: [PocketTitle] = []
            var freed = 0
            for entry in entries {
                guard (try? entry.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) == true else {
                    freed += remove(entry)
                    continue
                }
                guard let title = (try? Data(contentsOf: entry.appending(path: "title.json")))
                    .flatMap({ try? JSON(data: $0) }).flatMap(PocketTitle.init),
                      folder(of: title.id).lastPathComponent == entry.lastPathComponent else {
                    freed += remove(entry)
                    continue
                }
                found.append(title)
                var named: Set<String> = ["title.json"]
                if !title.fileName.contains("/"), !title.fileName.contains("\\"), title.fileName != ".." {
                    named.insert(title.fileName)
                }
                for row in title["subtitles"].items {
                    if let file = row["file"].text, !file.contains("/"), !file.contains("\\"), file != ".." {
                        named.insert(file)
                    }
                }
                named.formUnion(pictures(of: title).map(PocketServer.pictureFile))
                for inside in (try? manager.contentsOfDirectory(at: entry, includingPropertiesForKeys: nil)) ?? []
                where !named.contains(inside.lastPathComponent) {
                    freed += remove(inside)
                }
            }
            known = found.sorted(by: Self.inOrder)
            removeEmptyTitlesDirectory()
            return freed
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

    static func episodeChoices(in meta: JSON, of id: String, at stamp: String) -> [JSON]? {
        guard meta["id"].text == id, meta["type"].text == "series", let videos = meta["videos"].list else { return nil }
        var counts: [PocketRule.Part: Int] = [:], videosByID: [String: Int] = [:]
        for video in videos {
            if let part = PocketRule.Part(video) { counts[part, default: 0] += 1 }
            if let key = video["id"].text { videosByID[key, default: 0] += 1 }
        }
        return videos.compactMap { video -> JSON? in
            guard let part = PocketRule.Part(video), part.season >= 0, part.episode > 0, counts[part] == 1,
                  let key = video["id"].text, key.utf8.count <= 256, videosByID[key] == 1,
                  video["released"].text.map({ $0 <= stamp }) ?? true else { return nil }
            return part.json.with("videoId", .string(key))
        }
    }

    func rememberEpisodes(_ meta: JSON, of id: String, at stamp: String) {
        guard let choices = Self.episodeChoices(in: meta, of: id, at: stamp) else { return }
        // Keep one bounded index per account. The playable catalogue still lists only local files.
        var index = read("episode-index").items.filter { $0["id"].text != id }
        if !choices.isEmpty {
            index.insert(["id": .string(id), "choices": .array(Array(choices.prefix(1500)))], at: 0)
        }
        write("episode-index", .array(Array(index.prefix(24))))
    }

    func episodeChoices(_ id: String) -> [JSON] {
        read("episode-index").items.first { $0["id"].text == id }?["choices"].items ?? []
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

    @discardableResult
    public func write(_ name: String, _ value: JSON) -> Bool {
        lock.withLock {
            let file = folder.appending(path: name + ".json")
            var directory: ObjCBool = false
            if lists[name] == value,
               FileManager.default.fileExists(atPath: file.path(percentEncoded: false), isDirectory: &directory),
               !directory.boolValue {
                return true
            }
            guard write(value, to: file) else { return false }
            lists[name] = value
            return true
        }
    }

    /// Reads and writes a list without anybody in between.
    @discardableResult
    public func change(_ name: String, _ change: (JSON) -> JSON) -> Bool {
        lock.withLock { write(name, change(read(name))) }
    }

    private func all() -> [PocketTitle] {
        if let known { return known }
        let places = (try? FileManager.default.contentsOfDirectory(at: folder.appending(path: "titles"), includingPropertiesForKeys: nil)) ?? []
        let found = places.compactMap { place in
            (try? Data(contentsOf: place.appending(path: "title.json"))).flatMap { try? JSON(data: $0) }.flatMap(PocketTitle.init)
        }.sorted(by: Self.inOrder)
        known = found
        return found
    }

    /// The newest first, what was asked for at once by name.
    private static func inOrder(_ one: PocketTitle, _ two: PocketTitle) -> Bool {
        one.addedAt == two.addedAt ? one.path.localizedStandardCompare(two.path) == .orderedAscending : one.addedAt > two.addedAt
    }

    /// The numbers of the pictures the record of a title names.
    func pictures(of title: PocketTitle) -> Set<Int> {
        var names: Set<Int> = []
        let prefix = "/api/library/thumb?kept=\(title.id)-"
        func walk(_ value: JSON) {
            switch value {
            case .object(let fields):
                for child in fields.values { walk(child) }
            case .array(let rows):
                for child in rows { walk(child) }
            case .string(let address) where address.hasPrefix(prefix):
                let suffix = address.dropFirst(prefix.count)
                if let number = Int(suffix) { names.insert(number) }
            default:
                break
            }
        }
        walk(title.record)
        return names
    }

    private func remove(_ file: URL) -> Int {
        let manager = FileManager.default
        let values = try? file.resourceValues(forKeys: [.isDirectoryKey, .isRegularFileKey, .fileSizeKey])
        var bytes = 0
        if values?.isDirectory == true {
            if let rows = manager.enumerator(at: file, includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey]) {
                for case let child as URL in rows {
                    let attributes = try? child.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
                    if attributes?.isRegularFile == true { bytes += attributes?.fileSize ?? 0 }
                }
            }
        } else if values?.isRegularFile == true {
            bytes = values?.fileSize ?? 0
        }
        try? manager.removeItem(at: file)
        return bytes
    }

    private func removeEmptyTitlesDirectory() {
        let titles = folder.appending(path: "titles", directoryHint: .isDirectory)
        guard let entries = try? FileManager.default.contentsOfDirectory(atPath: titles.path), entries.isEmpty else { return }
        try? FileManager.default.removeItem(at: titles)
    }

    @discardableResult
    private func write(_ value: JSON, to file: URL) -> Bool {
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try value.data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            return true
        } catch {
            return false
        }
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
    var season: Int? { item["season"].int ?? numbered["season"].int }
    var episode: Int? { item["episode"].int ?? numbered["episode"].int }
    private var numbered: JSON { record["identity"]["kind"].string == "series" ? record["identity"]["parsed"] : .null }
    /// The title a file is in the catalogue. The library's rows do not say it, only what the file was identified as does.
    var subject: (type: String, id: String)? {
        let bound = record["identity"]["match"].string == "matched" ? record["identity"]["bound"] : .null
        guard let type = item["titleType"].text ?? bound["type"].text, let id = item["titleId"].text ?? bound["id"].text else { return nil }
        return (type, id)
    }
    public var name: String { item["catalogName"].text ?? item["label"].text ?? path.split(separator: "/").last.map(String.init) ?? path }
    /// The folder of the show an episode belongs to.
    var showFolder: JSON? {
        guard episode != nil, trail.count > 1 else { return nil }
        let folders = trail.dropLast().filter { $0["kind"].string == "folder" }
        let known = record["identity"]["key"].text
        return folders.first { $0["titleType"].string == "series" } ?? folders.first { $0["path"].text == known } ?? folders.first
    }

    /// The episode's own picture. The library lists every episode with the picture of its show.
    var still: JSON? {
        guard episode != nil, let row = record["about"]["meta"]["videos"].items.first, !row["thumbnail"].isNull else { return nil }
        return row["thumbnail"]
    }

    /// Saved from an add-on's source: the server has no such file and knows only the title.
    var isCatalogue: Bool { record["wish"]["kind"].string == "catalogue" }
    /// The key the server knows a position by.
    var serverKey: String { isCatalogue ? progressKey : "file:" + path }

    /// The key a position is kept under: the title's own when the file is known to be one, else the file's.
    var progressKey: String {
        guard let (type, id) = subject else { return "file:" + path }
        if type == "movie" { return "movie:" + id }
        guard let season, let episode else { return "file:" + path }
        return "series:\(id):\(season):\(episode)"
    }
}
