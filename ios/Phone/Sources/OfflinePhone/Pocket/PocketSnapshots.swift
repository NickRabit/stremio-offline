import Foundation
import OfflineCore

/// Copies the server's favourites and lists so their pages keep their shape without it.
final class PocketSnapshots: @unchecked Sendable {
    private enum Start {
        case run(Int)
        case wait
        case skip
    }

    private enum Result {
        case complete
        case unauthorized
        case stopped
    }

    private enum Copy {
        case ready(JSON)
        case keep
        case remove
        case unauthorized
        case stopped
    }

    private let store: PocketStore
    private let child: Bool
    private let now: @Sendable () -> Date
    private let lock = NSRecursiveLock()
    private var generation = 0
    private var stops = 0
    private var running = false
    private var last: Date?

    init(_ store: PocketStore, account: Account? = nil, now: @escaping @Sendable () -> Date = { Date() }) {
        self.store = store
        self.now = now
        let known = account?.raw ?? store.read("account")
        child = known["child"].isTrue
        last = [
            store.read("copy-favorites")["at"].text,
            store.read("copy-lists")["at"].text,
        ].compactMap { $0.flatMap(PocketServer.date) }.max()
    }

    func cancel() {
        lock.withLock {
            generation += 1
            stops += 1
        }
    }

    /// Whose copy was asked for. One that waited for another copy must not serve the account that came meanwhile.
    struct Asked: Sendable {
        fileprivate let turn: Int
        fileprivate let stops: Int
    }

    func asked(_ client: Client) -> Asked {
        lock.withLock { Asked(turn: client.cookiesTurn, stops: stops) }
    }

    @discardableResult
    func refresh(_ client: Client, force: Bool = false, asked: Asked? = nil) async -> Bool {
        let asked = asked ?? self.asked(client)
        while !Task.isCancelled {
            let start: Start = lock.withLock {
                guard stops == asked.stops, client.cookiesTurn == asked.turn else { return .skip }
                if running { return .wait }
                if !force, PocketMembership(store: store).pending.isEmpty, let last, now().timeIntervalSince(last) < 15 * 60 { return .skip }
                generation += 1
                running = true
                return .run(generation)
            }
            switch start {
            case .skip:
                return false
            case .wait:
                do { try await Task.sleep(for: .milliseconds(10)) } catch { return false }
            case .run(let ticket):
                let turn = asked.turn, wiped = store.wiped
                let result = await update(client, turn: turn, ticket: ticket, wiped: wiped)
                lock.withLock {
                    running = false
                    if ticket == generation, result != .stopped { last = now() }
                }
                return result == .complete
            }
        }
        return false
    }

    private func update(_ client: Client, turn: Int, ticket: Int, wiped: Int) async -> Result {
        guard store.beginMembershipSync() else { return .stopped }
        defer { store.finishMembershipSync() }
        let sent = child ? [:] : PocketMembership(store: store).pending
        var resolved: [String: Bool] = [:]
        for (key, batch) in sent.sorted(by: { $0.key < $1.key }) {
            guard alive(client, turn, ticket), store.wiped == wiped else { return .stopped }
            let path = key == PocketMembership.stars ? "/api/watchlist/offline" : "/api/lists/" + PocketKeeper.encoded(key) + "/offline"
            do {
                let reply = try await client.json(path, batch, turn: turn)
                guard let applied = reply["applied"].bool else { return .stopped }
                resolved[key] = applied
            } catch let error as ApiError where [403, 404, 409].contains(error.status) {
                resolved[key] = false
            } catch { return .stopped }
        }
        let favorites = await favorites(client, turn: turn, ticket: ticket)
        if case .unauthorized = favorites { return .unauthorized }
        if case .stopped = favorites { return .stopped }
        var changes: [(String, JSON)] = []
        if case .ready(let value) = favorites { changes.append(("copy-favorites", value)) }
        if child {
            changes.append(("copy-lists", .null))
            return commit(changes, client, turn, ticket, wiped) ? .complete : .stopped
        }
        let lists = await lists(client, turn: turn, ticket: ticket)
        switch lists {
        case .ready(let value):
            changes.append(("copy-lists", value))
        case .remove:
            changes.append(("copy-lists", .null))
        case .unauthorized:
            return .unauthorized
        case .stopped:
            return .stopped
        case .keep:
            break
        }
        guard commit(changes, client, turn, ticket, wiped) else { return .stopped }
        return store.together {
            guard store.wiped == wiped else { return .stopped }
            var queue = PocketMembership(store: store).pending
            for (key, applied) in resolved where queue[key] == sent[key] {
                let name = key == PocketMembership.stars ? "copy-favorites" : "copy-lists"
                guard let copy = changes.first(where: { $0.0 == name })?.1 else { continue }
                let fresh = key == PocketMembership.stars ? copy : copy["items"][key]
                // A failed list read retains the old rows without their revision. Keep the local overlay.
                if !fresh.isNull && fresh["revision"].isNull { continue }
                let present = Set(fresh["items"].items.compactMap { row -> String? in
                    guard row["kind"].isNull || row["kind"].text == "catalog" else { return nil }
                    return Self.itemKey(row)
                })
                let converged = sent[key]?["edits"].items.allSatisfy {
                    present.contains(Self.itemKey($0)) == $0["wanted"].isTrue
                } == true
                if !applied && !converged { store.write("membership-conflict", true) }
                queue[key] = nil
            }
            if !resolved.isEmpty && !store.write(PocketMembership.queue, .object(queue)) { return .stopped }
            return .complete
        }
    }

    private func favorites(_ client: Client, turn: Int, ticket: Int) async -> Copy {
        var restarted = false
        restart: while true {
            var items: [JSON] = []
            var seen: Set<String> = []
            var offset = 0
            var count: Int?
            var revision: JSON?
            while items.count < 2_000 {
                let answer: JSON
                do {
                    answer = try await client.json("/api/favorites?filter=all&skip=\(offset)&limit=120&offline=1", turn: turn)
                } catch let error as ApiError {
                    return refusal(error, lists: false, client, turn: turn, ticket: ticket)
                } catch is CancellationError {
                    return .stopped
                } catch {
                    return alive(client, turn, ticket) ? .keep : .stopped
                }
                guard alive(client, turn, ticket) else { return .stopped }
                guard let rows = answer["items"].list, let total = answer["total"].int, total >= 0,
                      !answer["partial"].isTrue, !(answer["pending"].isTrue && rows.isEmpty) else { return .keep }
                if let count, count != total || revision != answer["membershipRevision"] {
                    if restarted { return .keep }
                    restarted = true
                    continue restart
                }
                count = total
                revision = answer["membershipRevision"]
                let fresh = rows.filter { seen.insert(Self.favoriteKey($0)).inserted }
                // A page that brings nothing before the end is a cut answer, not the end.
                guard !fresh.isEmpty else {
                    if total == 0 { break }
                    return .keep
                }
                items += fresh
                offset += rows.count
                if offset >= total { break }
            }
            if items.count < min(offset, 2_000), !restarted {
                restarted = true
                continue restart
            }
            let clean = items.prefix(2_000).compactMap { Self.favorite($0, store: store) }
            let copy: JSON = ["at": .string(PocketServer.stamp(now())), "items": .array(clean)]
            if let revision, revision.text?.count == 64, clean.count == count { return .ready(copy.with("revision", revision)) }
            return .ready(copy)
        }
    }

    private func lists(_ client: Client, turn: Int, ticket: Int) async -> Copy {
        let answer: JSON
        do {
            answer = try await client.json("/api/lists", turn: turn)
        } catch let error as ApiError {
            return refusal(error, lists: true, client, turn: turn, ticket: ticket)
        } catch is CancellationError {
            return .stopped
        } catch {
            return alive(client, turn, ticket) ? .keep : .stopped
        }
        guard alive(client, turn, ticket) else { return .stopped }
        guard !answer["partial"].isTrue, let available = answer["available"].bool, let rows = answer["lists"].list else { return .keep }
        guard available else { return .remove }

        var summaries: [JSON] = []
        var ids: Set<String> = []
        for row in rows {
            guard let clean = Self.listSummary(row, store: store), let id = clean["id"].text, ids.insert(id).inserted else { continue }
            summaries.append(clean)
        }
        guard summaries.count == rows.count else { return .keep }

        let old = store.read("copy-lists")
        var items: JSON = .object([:])
        for summary in summaries {
            guard let id = summary["id"].text else { continue }
            let result = await list(id, client, turn: turn, ticket: ticket)
            switch result {
            case .complete(let value):
                items = items.with(id, value)
            case .keep:
                let kept = old["items"][id]
                if kept["items"].list != nil, let at = kept["at"].text {
                    items = items.with(id, ["at": .string(at), "items": kept["items"]])
                }
            case .remove:
                return .remove
            case .unauthorized:
                return .unauthorized
            case .stopped:
                return .stopped
            }
        }
        let complete = summaries.filter { summary in
            guard let id = summary["id"].text else { return false }
            return items[id]["items"].list != nil
        }
        let copy: JSON = ["at": .string(PocketServer.stamp(now())), "lists": .array(complete), "items": items]
        return .ready(copy)
    }

    private enum ItemResult {
        case complete(JSON)
        case keep
        case remove
        case unauthorized
        case stopped
    }

    private func list(_ id: String, _ client: Client, turn: Int, ticket: Int) async -> ItemResult {
        var restarted = false
        restart: while true {
            var items: [JSON] = []
            var seen: Set<String> = []
            var offset = 0
            var count: Int?
            var revision: JSON?
            while items.count < 1_000 {
                let asked = id.addingPercentEncoding(withAllowedCharacters: CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")) ?? id
                let answer: JSON
                do {
                    answer = try await client.json("/api/lists/\(asked)?offset=\(offset)&limit=200&offline=1", turn: turn)
                } catch let error as ApiError {
                    switch refusal(error, lists: true, client, turn: turn, ticket: ticket) {
                    case .remove: return .remove
                    case .unauthorized: return .unauthorized
                    case .stopped: return .stopped
                    default: return .keep
                    }
                } catch is CancellationError {
                    return .stopped
                } catch {
                    return alive(client, turn, ticket) ? .keep : .stopped
                }
                guard alive(client, turn, ticket) else { return .stopped }
                guard let rows = answer["items"].list, let total = answer["total"].int, total >= 0,
                      !answer["partial"].isTrue else { return .keep }
                let edited = answer["membershipRevision"].isNull ? answer["list"]["updatedAt"] : answer["membershipRevision"]
                if let count, count != total || revision != edited {
                    if restarted { return .keep }
                    restarted = true
                    continue restart
                }
                (count, revision) = (total, edited)
                let fresh = rows.filter { seen.insert(Self.itemKey($0)).inserted }
                // A page that brings nothing before the end is a cut answer, not the end.
                guard !fresh.isEmpty else {
                    if total == 0 { break }
                    return .keep
                }
                items += fresh
                offset += rows.count
                if offset >= total { break }
            }
            if items.count < min(offset, 1_000), !restarted {
                restarted = true
                continue restart
            }
            let clean = items.prefix(1_000).compactMap { Self.listItem($0, store: store) }
            let copy: JSON = ["at": .string(PocketServer.stamp(now())), "items": .array(clean)]
            if let revision, revision.text?.count == 64, clean.count == count { return .complete(copy.with("revision", revision)) }
            return .complete(copy)
        }
    }

    private func refusal(_ error: ApiError, lists: Bool, _ client: Client, turn: Int, ticket: Int) -> Copy {
        guard alive(client, turn, ticket) else { return .stopped }
        if error.status == 401 { return .unauthorized }
        if lists, error.status == 403 { return .remove }
        return .keep
    }

    private func alive(_ client: Client, _ turn: Int, _ ticket: Int) -> Bool {
        !Task.isCancelled && client.cookiesTurn == turn && lock.withLock { ticket == generation }
    }

    private func commit(_ changes: [(String, JSON)], _ client: Client, _ turn: Int, _ ticket: Int, _ wiped: Int) -> Bool {
        lock.withLock {
            store.together {
                guard !Task.isCancelled, ticket == generation, client.cookiesTurn == turn, store.wiped == wiped else { return false }
                var done = true
                for (name, value) in changes { done = store.write(name, value) && done }
                return done
            }
        }
    }

    private static func favoriteKey(_ item: JSON) -> String {
        switch item["kind"].string {
        case "library": return "library:" + item["path"].words
        case "catalog": return "catalog:" + item["type"].words + ":" + item["id"].words
        case "remote": return "remote:" + item["libraryId"].words + ":" + item["itemId"].words
        default: return String(decoding: item.data, as: UTF8.self)
        }
    }

    private static func itemKey(_ item: JSON) -> String {
        item["type"].words + ":" + item["id"].words
    }

    static func hasList(_ id: String, in store: PocketStore) -> Bool {
        let copy = store.read("copy-lists")
        return copy["lists"].items.contains { $0["id"].string == id } && copy["items"][id]["items"].list != nil
    }
}

extension PocketSnapshots {
    static func favorite(_ item: JSON, store: PocketStore) -> JSON? {
        func certain(_ names: [String]) -> [String: JSON] {
            Dictionary(uniqueKeysWithValues: names.compactMap { name in item[name].text.map { (name, JSON.string($0)) } })
        }
        switch item["kind"].string {
        case "library":
            var fields = certain(["kind", "path", "label", "itemKind"])
            guard !fields.isEmpty, fields["path"] != nil, fields["label"] != nil else { return nil }
            for name in ["year", "catalogId"] {
                if let value = item[name].text { fields[name] = .string(value) }
            }
            for name in ["poster", "wide"] {
                if let value = picture(item[name], store: store) { fields[name] = value }
            }
            if let progress = item["progress"].fields {
                var kept: [String: JSON] = [:]
                for name in ["position", "duration"] where progress[name]?.double != nil { kept[name] = progress[name] }
                if !kept.isEmpty { fields["progress"] = .object(kept) }
            }
            if let title = item["title"].fields {
                let kept = Dictionary(uniqueKeysWithValues: ["type", "id"].compactMap { name in title[name]?.text.map { (name, JSON.string($0)) } })
                if kept.count == 2 { fields["title"] = .object(kept) }
            }
            return .object(fields)
        case "catalog":
            var fields = certain(["kind", "type", "id", "name", "year"])
            guard fields["type"] != nil, fields["id"] != nil, fields["name"] != nil else { return nil }
            for name in ["poster", "wide"] {
                if let value = picture(item[name], store: store) { fields[name] = value }
            }
            return .object(fields)
        case "remote":
            var fields = certain(["kind", "libraryId", "itemId", "title", "provider", "libraryName", "itemType"])
            guard fields["libraryId"] != nil, fields["itemId"] != nil, fields["itemType"] != nil else { return nil }
            for name in ["season", "episode"] where item[name].int != nil { fields[name] = item[name] }
            for name in ["poster", "wide"] {
                if let value = picture(item[name], store: store) { fields[name] = value }
            }
            return .object(fields)
        default:
            return nil
        }
    }

    static func listSummary(_ item: JSON, store: PocketStore) -> JSON? {
        var fields: [String: JSON] = [:]
        for name in ["id", "name", "description", "sort", "updatedAt"] {
            if let value = item[name].text { fields[name] = .string(value) }
        }
        guard fields["id"] != nil, fields["name"] != nil else { return nil }
        for name in ["own", "editable", "pinned"] where item[name].bool != nil { fields[name] = item[name] }
        if item["count"].int != nil { fields["count"] = item["count"] }
        if let owner = item["owner"].fields ?? (item["own"].isTrue ? nil : [:]) {
            var kept: [String: JSON] = ["name": ""]
            for name in ["id", "name"] {
                if let value = owner[name]?.text { kept[name] = .string(value) }
            }
            fields["owner"] = .object(kept)
        }
        if let source = item["source"].fields, let kind = source["kind"]?.text {
            var kept: [String: JSON] = ["kind": .string(kind)]
            for name in ["syncedAt", "error"] {
                if let value = source[name]?.text { kept[name] = .string(value) }
            }
            if let skipped = source["skipped"]?.int { kept["skipped"] = .number(Double(skipped)) }
            if let truncated = source["truncated"]?.bool { kept["truncated"] = .bool(truncated) }
            fields["source"] = .object(kept)
        }
        fields["posters"] = .array(item["posters"].items.compactMap { picture($0, store: store) })
        return .object(fields)
    }

    static func listItem(_ item: JSON, store: PocketStore) -> JSON? {
        var fields: [String: JSON] = [:]
        for name in ["type", "id", "name", "year", "addedAt"] {
            if let value = item[name].text { fields[name] = .string(value) }
        }
        guard fields["type"] != nil, fields["id"] != nil, fields["name"] != nil else { return nil }
        if let value = picture(item["poster"], store: store) { fields["poster"] = value }
        fields["available"] = .array(item["available"].items.compactMap { $0.text.map(JSON.string) })
        return .object(fields)
    }

    static func picture(_ value: JSON, store: PocketStore) -> JSON? {
        guard let address = value.string, let parts = URLComponents(string: address),
              parts.scheme == nil, parts.host == nil, parts.path == "/api/library/thumb",
              let queries = parts.queryItems, queries.count == 1, queries[0].name == "kept",
              let kept = queries[0].value, let cut = kept.lastIndex(of: "-"),
              let number = Int(kept[kept.index(after: cut)...]) else { return nil }
        let id = String(kept[..<cut])
        guard store.title(id) != nil else { return nil }
        let file = store.folder(of: id).appending(path: PocketServer.pictureFile(number))
        return FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) ? .string(address) : nil
    }
}

/// One pass over the playable titles, shared by every item in one answer.
struct PocketPlayable {
    private let files: [String: PocketTitle]
    private let shows: [String: [PocketTitle]]
    private let subjects: [String: [PocketTitle]]
    private let remoteItems: [String: [PocketTitle]]
    private let remoteShows: [String: [PocketTitle]]

    init(_ ready: [PocketTitle]) {
        var files: [String: PocketTitle] = [:]
        var shows: [String: [PocketTitle]] = [:]
        var subjects: [String: [PocketTitle]] = [:]
        var remoteItems: [String: [PocketTitle]] = [:]
        var remoteShows: [String: [PocketTitle]] = [:]
        for title in ready {
            files[Self.key(title.path)] = files[Self.key(title.path)] ?? title
            if let show = title.showFolder?["path"].text {
                shows[Self.key(show), default: []].append(title)
            }
            if let subject = title.subject {
                subjects["\(subject.type):\(subject.id)", default: []].append(title)
            }
            let remote = title["wish"]["remote"]
            if let library = remote["libraryId"].text, let item = remote["itemId"].text {
                remoteItems["\(library)\u{0}\(item)", default: []].append(title)
            }
            if let library = remote["libraryId"].text, let series = remote["seriesId"].text {
                remoteShows["\(library)\u{0}\(series)", default: []].append(title)
            }
        }
        self.files = files
        self.shows = shows
        self.subjects = subjects
        self.remoteItems = remoteItems
        self.remoteShows = remoteShows
    }

    /// A row with what can be played of it here, and with the device's own picture of that.
    func dressed(_ row: JSON, _ here: JSON?) -> JSON {
        guard let here, let path = here["path"].text else { return row }
        var row = row.with("here", here)
        let folder = here["folder"].isTrue
        guard let title = folder ? shows[Self.key(path)]?.first : files[Self.key(path)] else { return row }
        for name in ["poster", "wide"] where row[name].isNull {
            let picture = folder ? title.showFolder?[name] ?? .null : title.item[name].isNull ? title.picture(name) : title.item[name]
            if !picture.isNull { row = row.with(name, picture) }
        }
        return row
    }

    func favorite(_ item: JSON) -> JSON? {
        switch item["kind"].string {
        case "library":
            if let path = item["path"].text {
                if let title = files[Self.key(path)], item["itemKind"].string != "folder" {
                    return film(title)
                }
                if let group = shows[Self.key(path)] { return series(group) }
                if item["itemKind"].string == "folder", let inside = folder(Self.key(path), item["title"]) { return inside }
            }
            if let title = item["title"].fields, let type = title["type"]?.text, let id = title["id"]?.text {
                return subject(type, id)
            }
            if let id = item["catalogId"].text {
                return subject("movie", id) ?? subject("series", id)
            }
            return nil
        case "catalog":
            guard let type = item["type"].text, let id = item["id"].text else { return nil }
            return subject(type, id)
        case "remote":
            guard let library = item["libraryId"].text, let id = item["itemId"].text else { return nil }
            switch item["itemType"].string {
            case "series":
                return series(remoteShows["\(library)\u{0}\(id)"] ?? remoteItems["\(library)\u{0}\(id)"] ?? [])
            default:
                return remoteItems["\(library)\u{0}\(id)"]?.first.map(film)
            }
        default:
            return nil
        }
    }

    /// A starred film is found by its identity, or as the only one in its folder. Any other one, such as home videos, stays a folder.
    private func folder(_ path: String, _ known: JSON) -> JSON? {
        let inside = files.values.filter { $0.path.hasPrefix(path + "/") }.sorted { $0.path < $1.path }
        guard let first = inside.first else { return nil }
        let same = inside.filter { $0.subject.map { $0.type == known["type"].string && $0.id == known["id"].string } ?? false }
        if let one = same.first { return film(one) }
        return inside.count == 1 ? film(first) : ["path": .string(path), "folder": true]
    }

    func item(_ item: JSON) -> JSON? {
        guard let type = item["type"].text, let id = item["id"].text else { return nil }
        return subject(type, id)
    }

    private func subject(_ type: String, _ id: String) -> JSON? {
        let group = subjects["\(type):\(id)"] ?? []
        return type == "series" ? series(group) : group.first.map(film)
    }

    private func film(_ title: PocketTitle) -> JSON {
        ["path": .string(title.path), "folder": false]
    }

    private func series(_ titles: [PocketTitle]) -> JSON? {
        guard let first = titles.first else { return nil }
        let path = first.showFolder?["path"].text ?? first.path.split(separator: "/").dropLast().joined(separator: "/")
        guard !path.isEmpty else { return film(first) }
        let group = shows[Self.key(path)] ?? titles.filter { ($0.showFolder?["path"].text ?? path) == path }
        let episodes = Set(group.compactMap { title in
            guard let season = title.season, let episode = title.episode else { return nil as String? }
            return "\(season):\(episode)"
        })
        return ["path": .string(path), "folder": true, "episodes": .number(Double(episodes.isEmpty ? group.count : episodes.count))]
    }

    private static func key(_ path: String) -> String {
        var path = path
        for prefix in ["/", PocketShelf.mark + "/"] where path.hasPrefix(prefix) { path.removeFirst(prefix.count) }
        return path
    }
}
