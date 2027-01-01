import Foundation
import OfflineCore

/// One server can be reached at more addresses, at home by its number and from outside by its name. Its films lie in one
/// folder, and every address it was reached at leads there.
enum PocketAddresses {
    private static func file(_ root: URL) -> URL { root.appending(path: "addresses.json") }

    /// The folder an address was joined to; the address's own when it was not.
    static func folder(_ own: String, in root: URL) -> String { read(root)[own]?.text ?? own }

    fileprivate static func read(_ root: URL) -> [String: JSON] {
        (try? Data(contentsOf: file(root))).flatMap { try? JSON(data: $0) }?.fields ?? [:]
    }

    /// From now on everything that led to one folder leads to the other.
    fileprivate static func lead(_ from: String, to: String, in root: URL) -> Bool {
        var known = read(root).mapValues { $0.text == from ? .string(to) : $0 }
        known[from] = .string(to)
        known[to] = nil
        // Only hashes are inside. It has to be readable before the first unlock, or a start by the system would open an empty folder.
        return (try? JSON.object(known).data.write(to: file(root), options: [.atomic, .noFileProtection])) != nil
    }

    fileprivate static func isShared(_ folder: String, in root: URL) -> Bool { read(root).values.contains { $0.text == folder } }

    private final class Held { weak var store: PocketStore? }
    private static let lock = NSLock()
    nonisolated(unsafe) private static var held: [String: Held] = [:]

    fileprivate static func shared(_ root: URL, server: String, account: String) -> PocketStore {
        lock.withLock {
            let key = PocketStore.place(root, server: server, account: account).path
            if let store = held[key]?.store { return store }
            let made = PocketStore(root, server: server, account: account), box = Held()
            box.store = made
            held = held.filter { $0.value.store != nil }
            held[key] = box
            return made
        }
    }
}

extension PocketStore {
    /// The one store of its folder in this run of the app. After a change of the address the last work of the old session
    /// and the new one would otherwise write over each other.
    public static func shared(_ root: URL, server: String, account: String) -> PocketStore {
        PocketAddresses.shared(root, server: server, account: account)
    }

    /// The folders of everybody else here, with what each of them says about its owner.
    private var others: [(folder: URL, place: JSON)] {
        let all = (try? FileManager.default.contentsOfDirectory(at: root, includingPropertiesForKeys: nil)) ?? []
        return all.filter { $0.lastPathComponent != folder.lastPathComponent }.compactMap { other in
            (try? Data(contentsOf: other.appending(path: "place.json"))).flatMap { try? JSON(data: $0) }.map { (other, $0) }
        }
    }

    /// Writes down whose the folder is. Deletes what an account of the same name had here before the server replaced it:
    /// nobody can sign in to it any more.
    func forgetReplaced(by account: JSON) {
        write("place", ["server": .string(server), "serverId": account["serverId"], "account": account["id"], "name": account["username"]])
        for (other, place) in others
        where place["server"].string == server && place["name"] == account["username"] && !account["id"].isNull && place["account"] != account["id"] {
            // Somebody else's server can answer at a private address. Films that another address leads to are not its to delete.
            let stranger = place["serverId"].text != nil && place["serverId"] != account["serverId"]
            if stranger, PocketAddresses.isShared(other.lastPathComponent, in: root) { continue }
            try? FileManager.default.removeItem(at: other)
        }
    }

    /// Takes over what the same account of the same server has in this device under another address. Only the server says,
    /// to somebody signed in, which one it is. Stopped halfway, it is finished at the next meeting. True when anything
    /// here may have changed.
    func join(_ account: JSON) -> Bool {
        guard let server = account["serverId"].text, let owner = account["id"].text else { return false }
        return together {
            var changed = false
            for (other, place) in others where place["serverId"].text == server && place["account"].text == owner {
                changed = true
                guard takeTitles(of: other) else { continue }
                takeLists(of: other)
                guard PocketAddresses.lead(other.lastPathComponent, to: folder.lastPathComponent, in: root) else { continue }
                try? FileManager.default.removeItem(at: other)
            }
            return changed
        }
    }

    private func takeTitles(of other: URL) -> Bool {
        let manager = FileManager.default, from = other.appending(path: "titles", directoryHint: .isDirectory)
        guard manager.fileExists(atPath: from.path(percentEncoded: false)) else { return true }
        guard let places = try? manager.contentsOfDirectory(at: from, includingPropertiesForKeys: nil) else { return false }
        for place in places {
            let record = place.appending(path: "title.json")
            guard manager.fileExists(atPath: record.path(percentEncoded: false)) else { continue }
            guard let bytes = try? Data(contentsOf: record) else { return false }
            guard let title = (try? JSON(data: bytes)).flatMap(PocketTitle.init) else { continue }
            let plays = title.isReady && manager.fileExists(atPath: place.appending(path: title.fileName).path(percentEncoded: false))
            let same = titles.filter { $0.path == title.path || $0.id == title.id }
            if same.contains(where: { self.plays($0) || !plays }) { continue }
            do {
                remove(same.map(\.id))
                let here = try prepare(title.id)
                try? manager.removeItem(at: here)
                try manager.moveItem(at: place, to: here)
                reread()
            } catch {
                reread()
                return false
            }
        }
        return true
    }

    private func takeLists(of other: URL) {
        let its = { (name: String) -> JSON in
            (try? Data(contentsOf: other.appending(path: name + ".json"))).flatMap { try? JSON(data: $0) } ?? .null
        }
        /// Rows told apart by their id; the ones here stay as they are.
        let rows = { (name: String) in
            let more = its(name).items
            guard !more.isEmpty else { return }
            self.change(name) { mine in
                let known = Set(mine.items.map { $0["id"].words })
                return .array(mine.items + more.filter { !known.contains($0["id"].words) })
            }
        }
        let fields = { (name: String, newer: @escaping (_ mine: JSON, _ its: JSON) -> JSON) in
            guard let more = its(name).fields, !more.isEmpty else { return }
            self.change(name) { .object(($0.fields ?? [:]).merging(more, uniquingKeysWith: newer)) }
        }
        for name in ["events", "rules", "lists"] { rows(name) }
        fields("progress") { $0["updatedAt"].words >= $1["updatedAt"].words ? $0 : $1 }
        for name in ["marks", "keep-progress", PocketMembership.queue] { fields(name) { mine, _ in mine } }
        for name in ["mobile", "lit", "episode-index"] where read(name).isNull {
            let value = its(name)
            if !value.isNull { write(name, value) }
        }
        if let trip = PocketTrip(its("trip")) {
            if let mine = PocketTrip(read("trip")) {
                if mine.ending == nil, trip.ending == nil { write("trip", trip.adding(mine).record) }
            } else {
                write("trip", trip.record)
            }
        }
    }
}
