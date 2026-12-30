import Foundation
import OfflineCore

public struct PocketRequest: Sendable {
    public let method: String
    /// The words between the slashes; a slash inside a word came encoded and stays in it.
    public let parts: [String]
    public let query: [String: String]
    public let body: JSON

    public init(_ method: String, _ url: URL, body: Data? = nil) {
        self.method = method.uppercased()
        let parts = URLComponents(url: url, resolvingAgainstBaseURL: false)
        self.parts = url.path(percentEncoded: true).split(separator: "/").map { $0.removingPercentEncoding ?? String($0) }
        // The web writes a space as a plus; a plus itself comes encoded.
        let words = parts?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%20")
        var asked = URLComponents()
        asked.percentEncodedQuery = words
        query = Dictionary((asked.queryItems ?? []).map { ($0.name, $0.value ?? "") }, uniquingKeysWith: { $1 })
        self.body = body.flatMap { try? JSON(data: $0) } ?? .null
    }

    init(_ method: String, _ parts: [String], _ query: [String: String], _ body: JSON) {
        (self.method, self.parts, self.query, self.body) = (method, parts, query, body)
    }
}

public struct PocketAnswer: Sendable {
    public enum Body: Equatable, Sendable { case json(JSON), file(URL), none }
    public let status: Int
    public let body: Body
    public let type: String

    static func json(_ value: JSON, status: Int = 200) -> PocketAnswer { .init(status: status, body: .json(value), type: "application/json") }
    static func file(_ url: URL, _ type: String) -> PocketAnswer { .init(status: 200, body: .file(url), type: type) }
    static let done = PocketAnswer(status: 204, body: .none, type: "application/json")
    static func refused(_ status: Int, _ key: String, _ words: String) -> PocketAnswer {
        .json(["error": .string(words), "messageKey": .string(key)], status: status)
    }
    static let missing = refused(404, "err.itemNotFound", "The item was not found.")
    static let storage = refused(507, "err.noSpace", "")
    /// What only the real server can do. The page takes it for a server that does not answer.
    static let away = refused(503, "err.serverUnavailable", "This needs the server.")
}

/// Answers the web's questions from what is in this device, in the server's own words.
/// The pages stay the same; only what they are told is narrower.
public final class PocketServer: @unchecked Sendable {
    /// The share of a film after which it counts as seen, the server's own number.
    static let done = 0.94

    private let store: PocketStore
    private let version: String
    private let now: @Sendable () -> Date

    public init(_ store: PocketStore, version: String, now: @escaping @Sendable () -> Date = { Date() }) {
        (self.store, self.version, self.now) = (store, version, now)
    }

    public func answer(_ request: PocketRequest) -> PocketAnswer {
        let answer = told(request)
        // What the server said word for word stays as it was.
        guard !["auth", "settings", "languages", "views"].contains(request.parts.dropFirst().first), case .json(let said) = answer.body else { return answer }
        return .json(Self.known(said), status: answer.status)
    }

    /// Fields the server sends even when they are empty.
    private static let empty: Set<String> = ["status", "rating", "trailer", "subtitleTrack", "quality", "airDate"]

    /// The server leaves out what it does not know, and a page breaks on an empty value where it expects none.
    private static func known(_ value: JSON) -> JSON {
        switch value {
        case .array(let rows): return .array(rows.map(known))
        case .object(let fields):
            let file = fields["kind"] == "file"
            return .object(fields.filter { name, value in
                !value.isNull || empty.contains(name) || (file && (name == "season" || name == "episode"))
            }.mapValues(known))
        default: return value
        }
    }

    private func told(_ request: PocketRequest) -> PocketAnswer {
        let parts = Array(request.parts.dropFirst())
        let rest = Array(parts.dropFirst())
        switch (request.method, parts.first ?? "") {
        case ("GET", "status"): return .json(["status": "ok", "version": .string(version), "restricted": false, "secure": false, "searchEverywhere": true, "internet": "online"])
        case ("GET", "auth") where rest == ["me"]: return .json(account)
        case ("GET", "settings"): return .json(store.read("settings"))
        case ("GET", "network"): return .json(["away": false])
        case ("GET", "live"): return .json(["targets": []])
        case ("GET", "libraries") where rest.isEmpty: return .json([])
        case ("GET", "remote-libraries"): return .json(["libraries": []])
        case ("GET", "addons"), ("GET", "catalogs"), ("GET", "watchlist"), ("GET", "source-profiles"): return .json([])
        case ("GET", "languages"), ("GET", "views"): return .json(store.read(parts[0]))
        case ("GET", "home") where rest.isEmpty: return .json(home(request))
        case ("GET", "resume") where rest.isEmpty: return .json(resumeIndex(request.query))
        case ("POST", "pocket-membership") where rest.isEmpty: return PocketMembership(store: store).answer(request.body)
        case ("GET", "favorites") where rest.isEmpty: return .json(favoriteIndex(request.query))
        case ("GET", "lists") where rest.isEmpty: return .json(listIndex())
        case ("GET", "lists") where rest.count == 1: return listPage(rest[0], request.query)
        case ("GET", "local-streams") where rest.count == 2: return .json(.array(copies(rest[0], rest[1])))
        case ("GET", "meta") where rest.count == 5 && rest[2] == "seasons" && rest[4] == "ratings": return facts(rest)
        case ("GET", "meta") where rest.count == 2 || (rest.count == 3 && rest[2] == "extras"): return about(rest)
        case (_, "library"): return library(request, rest)
        case ("POST", "playback") where rest.isEmpty: return play(request)
        case ("POST", "playback") where rest.count == 2 && rest[1] == "understood": return understand(request.body, rest[0])
        case (_, "playback"): return request.method == "GET" && rest.last != "preview" ? .missing : .done
        case ("GET", "media"): return media(rest)
        case ("GET", "subtitle"): return subtitle(rest)
        case (_, "progress"): return progress(request, rest)
        case ("GET", "watched") where rest.count == 3: return .json(watched(rest[1], rest[2]))
        case ("POST", "watched"): return mark(request.body)
        case ("GET", "title-status"), ("GET", "title-rating"): return .json(["enabled": false, "status": .null, "rating": .null, "explicit": false])
        case ("POST", "client-log"), ("POST", "auth"): return .done
        default: return .away
        }
    }

    /// The account as the server last knew it, with nothing that only the server can do.
    private var account: JSON {
        store.read("account").with("role", "user").with("pocket", true).with("canSwitch", false).with("deviceCredential", true)
    }

    /// Everything that is here as one library beside the server's own.
    var shelf: JSON {
        let ready = store.ready
        // One picture of each film or show, as the server chooses them.
        var units = Set<String>()
        let pictures = ready.filter { $0.picture("poster").text != nil && units.insert($0.unit).inserted }.prefix(4).compactMap { $0.picture("poster").text }
        return ["kind": "library", "fileCount": .number(Double(ready.count)), "titles": .number(Double(Set(ready.map(\.unit)).count)),
                "size": .number(Double(ready.reduce(0) { $0 + $1.size })), "posters": .array(pictures.map(JSON.string))]
    }

    /// Every path a row of a kept title has.
    var paths: Set<String> { Set(store.ready.flatMap { $0.trail.compactMap { $0["path"].text } }) }

    /// The catalogue's words about a title, its episodes put together from the ones that are here.
    private func about(_ rest: [String]) -> PocketAnswer {
        let told = store.ready.filter { $0.subject.map { $0 == (rest[0], rest[1]) } ?? false }.map { $0["about"] }
        if rest.count == 3 {
            guard let extras = told.map({ $0["extras"] }).first(where: \.isObject) else { return .away }
            let seasons = told.flatMap { $0["extras"]["seasons"].items }.reduce(into: [JSON]()) { all, one in
                if !all.contains(where: { $0["season"] == one["season"] }) { all.append(one) }
            }
            return .json(extras.with("seasons", .array(seasons)))
        }
        guard let meta = told.map({ $0["meta"] }).first(where: \.isObject) else { return .away }
        let videos = told.flatMap { $0["meta"]["videos"].items }
            .sorted { ($0["season"].int ?? 0, $0["episode"].int ?? 0) < ($1["season"].int ?? 0, $1["episode"].int ?? 0) }
        return .json(meta.with("videos", .array(videos)))
    }

    /// What the catalogue knows about the episodes of a season that are here.
    private func facts(_ rest: [String]) -> PocketAnswer {
        let told = store.ready.filter { title in
            title.season == Int(rest[3]) && title.subject.map { $0 == (rest[0], rest[1]) } ?? false
        }.map { $0["about"]["facts"] }.filter(\.isObject)
        guard !told.isEmpty else { return .away }
        return .json(.object(Dictionary(uniqueKeysWithValues: ["episodes", "texts", "seasonAirDates", "episodeNumbers"].map { name in
            (name, .array(told.flatMap { $0[name].items }))
        })))
    }

    // MARK: library

    private func library(_ request: PocketRequest, _ rest: [String]) -> PocketAnswer {
        switch (request.method, rest.first ?? "") {
        case ("GET", "browse"): return .json(browse(request.query))
        case ("GET", "ops"): return .json(["jobs": []])
        case ("GET", "scan"): return .json(["status": "idle", "total": 0, "done": 0, "matched": 0, "skipped": 0, "failed": 0, "remainingCount": 0])
        case ("GET", "suggestions"): return .json(["items": [], "total": 0])
        case ("GET", "links"): return .json(["links": []])
        case ("GET", "trailer"): return .json(["trailer": .null])
        case ("GET", "thumb"): return picture(request.query["kept"] ?? "")
        case ("GET", "identity"), ("GET", "gallery"):
            guard let title = holder(of: request.query["path"] ?? "") else { return .missing }
            let own = title.path == request.query["path"]
            if rest[0] == "gallery" { return .json(own && title["gallery"].isObject ? title["gallery"] : ["images": []]) }
            return own ? .json(title["identity"]) : folderIdentity(title, request.query["path"] ?? "")
        case ("POST", "source"):
            guard let title = store.ready.first(where: { $0.path == request.body["path"].string }) else { return .missing }
            return .json(source(title))
        case ("GET", "next"), ("GET", "previous"):
            guard let title = store.ready.first(where: { $0.id == rest.last }), let near = beside(title, rest[0] == "next" ? 1 : -1) else { return .json(.null) }
            return .json(["path": .string(near.path), "title": .string(near.item["label"].text ?? near.name)])
        default: return .away
        }
    }

    /// A folder says which title it holds, without the numbers of the episode that told it.
    private func folderIdentity(_ title: PocketTitle, _ path: String) -> PocketAnswer {
        let known = title["identity"]
        guard known.isObject, known["bound"].isObject, known["key"].string == path || title.showFolder?["path"].string == path else { return .missing }
        return .json(known.with("path", .string(path)).with("file", false).with("label", .string(path.split(separator: "/").last.map(String.init) ?? path))
            .with("parsed", known["parsed"].with("season", .null).with("episode", .null).with("episodeTitle", .null))
            .with("bound", known["bound"].with("season", .null).with("episode", .null)))
    }

    /// The kept files of one film, or of one episode of a show.
    private func copies(_ type: String, _ id: String) -> [JSON] {
        store.ready.filter { title in
            guard let (kind, own) = title.subject, kind == type else { return false }
            return type == "series" ? id == "\(own):\(title.season ?? -1):\(title.episode ?? -1)" : id == own
        }.map { source($0).with("localPath", .string($0.path)) }
    }

    private func holder(of path: String) -> PocketTitle? {
        let ready = store.ready
        return ready.first { $0.path == path } ?? ready.first { $0.path.hasPrefix(path + "/") }
    }

    /// The rows the server listed on the way to each kept file, and nothing beside them.
    private func browse(_ query: [String: String]) -> JSON {
        let path = query["path"] ?? "", words = Self.folded(query["query"] ?? "")
        // The device is one library. It begins with its films and shows, whatever library and folders they had on the server.
        // What no catalogue knows, such as home videos, keeps its folders.
        let flat = path.isEmpty
        let positions = store.read("progress")
        var rows: [String: (item: JSON, titles: [PocketTitle])] = [:]
        for title in store.ready {
            for row in title.trail {
                guard let own = row["path"].text else { continue }
                var item = row
                // The page opens a known show at once and any other folder as a folder.
                if item["match"].isNull, own == title.showFolder?["path"].text, let (type, id) = title.subject, type == "series" {
                    item = item.with("match", "matched").with("titleType", "series").with("titleId", .string(id))
                }
                let folder = title.shelfFolder.map { own == $0 || title.showFolder == nil && own.hasPrefix($0 + "/") } ?? false
                guard !flat || item["kind"].string == "file" || folder else { continue }
                if flat, words.isEmpty {
                    if own == title.shelfFolder ?? title.path { rows[own, default: (item, [])].titles.append(title) }
                    continue
                }
                let parent = own.lastIndex(of: "/").map { String(own[..<$0]) } ?? ""
                // A search goes through the whole folder, a visit shows one level of it.
                let here = words.isEmpty ? parent == path : (path.isEmpty || own.hasPrefix(path + "/")) && Self.folded(label(item)).contains(words)
                if here { rows[own, default: (item, [])].titles.append(title) }
            }
        }
        var items = rows.values.map { row -> JSON in
            var seen = Set<String>()
            let mine = row.titles.filter { seen.insert($0.path).inserted }
            let known = row.titles.compactMap { title in
                title.trail.first { $0["path"].string == row.item["path"].string }?["knownCount"].int
            }.max() ?? 0
            var item = row.item.with("knownCount", .number(Double(max(known, mine.count))))
            let size = mine.reduce(0) { $0 + $1.size }
            item = item.with("size", .number(Double(size)))
            if item["kind"].string == "file", let title = mine.first {
                if item["poster"].isNull, let still = title.still { item = item.with("poster", still) }
                return item.with("knownCount", .null).with("progress", shown(positions[title.progressKey]))
            }
            return item.with("fileCount", .number(Double(mine.count)))
        }
        if query["favorites"] == "1" { items = items.filter { $0["favorite"].isTrue } }
        if query["unconfirmed"] == "1" || query["status"] != nil { items = [] }
        let added = Dictionary(rows.map { ($0.key, $0.value.titles.map(\.addedAt).max() ?? "") }, uniquingKeysWith: { $1 })
        items.sort { one, two in
            switch query["sort"] {
            case "size": return one["size"].double ?? 0 < two["size"].double ?? 0
            case "added": return added[one["path"].words] ?? "" < added[two["path"].words] ?? ""
            case "random": return Self.shuffled(one, query["seed"]) < Self.shuffled(two, query["seed"])
            default:
                let folders = (one["kind"].string == "file", two["kind"].string == "file")
                if folders.0 != folders.1 { return folders.1 }
                if folders.0, !flat, words.isEmpty {
                    let numbers = [one, two].map { ($0["season"].int ?? .max, $0["episode"].int ?? .max) }
                    if numbers[0] != numbers[1] { return numbers[0] < numbers[1] }
                }
                return label(one).localizedStandardCompare(label(two)) == .orderedAscending
            }
        }
        if query["order"] == "desc" { items.reverse() }
        let skip = max(0, query["skip"].flatMap { Int($0) } ?? 0), limit = max(1, query["limit"].flatMap { Int($0) } ?? 60)
        return ["path": .string(path), "items": .array(Array(items.dropFirst(skip).prefix(limit))), "total": .number(Double(items.count)), "pending": false]
    }

    private func label(_ item: JSON) -> String { item["catalogName"].text ?? item["label"].text ?? item["name"].words }

    private static func folded(_ words: String) -> String {
        words.trimmingCharacters(in: .whitespaces).folding(options: [.caseInsensitive, .diacriticInsensitive], locale: nil)
    }

    private static func shuffled(_ item: JSON, _ seed: String?) -> String { PocketStore.name((seed ?? "") + item["path"].words) }

    private func beside(_ title: PocketTitle, _ step: Int) -> PocketTitle? {
        let parent = { (path: String) in path.lastIndex(of: "/").map { String(path[..<$0]) } ?? "" }
        let show = title.showFolder?["path"].text ?? parent(title.path)
        let row = store.ready.filter { ($0.showFolder?["path"].text ?? parent($0.path)) == show }.sorted(by: Self.inOrder)
        guard let at = row.firstIndex(where: { $0.id == title.id }), row.indices.contains(at + step) else { return nil }
        return row[at + step]
    }

    private static func inOrder(_ one: PocketTitle, _ two: PocketTitle) -> Bool {
        if let a = one.season, let b = two.season, let c = one.episode, let d = two.episode, (a, c) != (b, d) { return (a, c) < (b, d) }
        return one.path.localizedStandardCompare(two.path) == .orderedAscending
    }

    /// A picture is known by the title it came with and its number there.
    private func picture(_ name: String) -> PocketAnswer {
        guard let cut = name.lastIndex(of: "-"), let number = Int(name[name.index(after: cut)...]), store.title(String(name[..<cut])) != nil else { return .missing }
        let file = store.folder(of: String(name[..<cut])).appending(path: Self.pictureFile(number))
        return FileManager.default.fileExists(atPath: file.path(percentEncoded: false)) ? .file(file, "image/jpeg") : .missing
    }

    static func pictureFile(_ number: Int) -> String { "picture-\(number)" }
    static func pictureAddress(_ id: String, _ number: Int) -> String { "/api/library/thumb?kept=\(id)-\(number)" }

    // MARK: playing

    private func source(_ title: PocketTitle) -> JSON {
        // Whatever it was made from, here it is a file of a library.
        var row = title["source"].with("sourceId", .string(title.id)).with("playable", true).with("kind", "library")
        let inside = title["subtitles"].items.filter { $0["file"].text?.hasPrefix("text-") == true }
        row = row.with("subtitleLanguages", .array(inside.map { $0["lang"] }))
        row = row.with("subtitles", .array(title["subtitles"].items.enumerated().map { at, one in
            let id = "\(title.id)-\(at)"
            var subtitle: JSON = ["subtitleId": .string(id), "id": .string(id), "url": .string("/api/subtitle/" + id), "lang": one["lang"]]
            for name in ["addonName", "title"] where !one[name].isNull { subtitle = subtitle.with(name, one[name]) }
            if one["file"].text?.hasPrefix("text-") == true { subtitle = subtitle.with("embedded", true) }
            if one["forced"].isTrue { subtitle = subtitle.with("forced", true) }
            return subtitle
        }))
        // The kept file may be another than the source it was made from, so what was known of that one gives way.
        let made = title["playback"], sound = made["audioTracks"].items
        let first = sound.first { $0["index"].int == made["audioTrack"].int } ?? sound.first
        let known: (String) -> JSON = { ["h264", "hevc", "av1", "aac", "ac3", "eac3", "mp3", "flac", "opus", "dts", "truehd"].contains($0) ? .string($0) : .null }
        if title.size > 0 { row = row.with("behaviorHints", (row["behaviorHints"].isObject ? row["behaviorHints"] : [:]).with("videoSize", .number(Double(title.size)))) }
        row = row.with("videoFacts", title["picture"].isObject ? title["picture"] : ["codec": known(made["video"].words)])
        row = row.with("audioFacts", .null).with("audioLanguages", .null).with("audioLanguagesGuessed", .null)
        guard let first else { return row }
        row = row.with("audioFacts", ["codec": known(first["codec"].text ?? made["audio"].words), "channels": first["channels"]])
        let spoken = sound.compactMap { $0["language"].text }
        return spoken.isEmpty ? row : row.with("audioLanguages", .array(spoken.map(JSON.string)))
    }

    private func play(_ request: PocketRequest) -> PocketAnswer {
        guard let title = store.ready.first(where: { $0.id == request.body["sourceId"].string }) else { return .missing }
        let ids = request.body["subtitleIds"].items.compactMap(\.text)
        let sounds = title["playback"]["audioTracks"].items, wanted = request.body["audioTrack"].int
        let spoken = request.body["audioLanguage"].text.flatMap { language in sounds.firstIndex { $0["language"].text == language } }
        let sound = wanted.flatMap { sounds.indices.contains($0) ? $0 : nil } ?? spoken ?? 0
        return .json(title["playback"].with("audioTrack", .number(Double(sound)))
            .with("id", .string("pocket-" + title.id)).with("mode", "direct").with("playlist", false)
            .with("url", .string("/api/media/" + title.id)).with("offset", 0).with("sidecarUrl", .null)
            .with("subtitleIds", .object(Dictionary(ids.map { ($0, .string($0)) }, uniquingKeysWith: { $1 }))), status: 201)
    }

    /// The viewer understands a sound the file does not name, or takes it back. Kept with the film, like the rest of its sound.
    private func understand(_ said: JSON, _ playback: String) -> PocketAnswer {
        guard playback.hasPrefix("pocket-"), var title = store.title(String(playback.dropFirst("pocket-".count))) else { return .missing }
        var sounds = title["playback"]["audioTracks"].items
        guard let at = said["audioTrack"].int, sounds.indices.contains(at), let understood = said["understood"].bool, var sound = sounds[at].fields,
              sounds[at]["language"].text == nil else { return .refused(400, "err.invalidRequest", "The request was not understood.") }
        sound["said"] = understood ? true : nil
        sounds[at] = .object(sound)
        title["playback"] = title["playback"].with("audioTracks", .array(sounds))
        store.put(title)
        return .json(["understood": .bool(understood)])
    }

    private func media(_ rest: [String]) -> PocketAnswer {
        guard let title = store.ready.first(where: { $0.id == rest.first }) else { return .missing }
        return .file(store.file(title), title.fileName.hasSuffix(".mov") ? "video/quicktime" : "video/mp4")
    }

    private func subtitle(_ rest: [String]) -> PocketAnswer {
        for title in store.ready where rest.first?.hasPrefix(title.id + "-") == true {
            guard let at = rest.first.flatMap({ Int($0.dropFirst(title.id.count + 1)) }), title["subtitles"].items.indices.contains(at),
                  let name = title["subtitles"].items[at]["file"].text else { continue }
            return .file(store.folder(of: title.id).appending(path: name), "text/vtt; charset=utf-8")
        }
        return .missing
    }

    // MARK: positions and marks

    /// One title keeps one position, whether the page names its file or the title.
    private func key(_ asked: String) -> String {
        asked.hasPrefix("file:") ? store.spoken(asked)?.title.progressKey ?? asked : asked
    }

    /// A finished title has no position, only the mark of an ended one, as in the server's listing.
    private func shown(_ row: JSON) -> JSON {
        if row["finished"].isTrue { return ["position": 1, "duration": 1] }
        return row["position"].isNull ? .null : ["position": row["position"], "duration": row["duration"]]
    }

    private var time: String { Self.stamp(now()) }

    static func stamp(_ date: Date) -> String { date.formatted(Date.ISO8601FormatStyle(includingFractionalSeconds: true)) }
    static func date(_ words: String) -> Date? {
        (try? Date(words, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(words, strategy: .iso8601))
    }

    private func progress(_ request: PocketRequest, _ rest: [String]) -> PocketAnswer {
        switch (request.method, rest.first) {
        case ("GET", nil):
            let rows = (store.read("progress").fields ?? [:]).filter { !$0.value["finished"].isTrue }
            return .json(.array(rows.map { $0.value.with("key", .string($0.key)) }.sorted { $0["updatedAt"].words > $1["updatedAt"].words }))
        case ("GET", let asked?):
            let row = store.together { store.read("progress")[key(asked)] }
            return .json(row["finished"].isTrue ? .null : row)
        case ("POST", nil):
            return store.together { save(request.body) } ? .done : .storage
        case ("POST", "forget"):
            var saved = true
            for asked in request.body["keys"].items.compactMap(\.text) { saved = store.together { forget(asked, request.query) } && saved }
            return saved ? .done : .storage
        case ("DELETE", let asked?):
            return store.together { forget(asked, request.query) } ? .done : .storage
        default:
            return .away
        }
    }

    private func save(_ said: JSON) -> Bool {
        guard store.read("settings")["trackProgress"].bool != false, let asked = said["key"].text, let position = said["position"].double, let duration = said["duration"].double else { return true }
        let done = duration > 0 && position / duration > PocketServer.done
        // The very beginning says nothing, as on the server.
        guard done || duration <= 0 || position >= 30 else { return true }
        let spoken = store.spoken(asked), key = spoken?.title.progressKey ?? asked
        // A place the server's page put aside happened when that page first sent it.
        let sent = said["at"].text.flatMap(Self.date).map(Self.stamp)
        let at = min(sent ?? time, time), said = said.with("at", .null)
        // A removed film has no place here any more, nor has one that the server's page played, but the server learns where it ended.
        let left = spoken?.gone != false && !store.titles.contains { $0.progressKey == key }
        // What the server must hear is written first: the app can be closed between the two.
        var notified: Bool
        if let title = spoken?.title {
            // The pictures' addresses mean nothing outside this device, nor does the path of a title that came from a source.
            var body = said.with("key", .string(title.serverKey)).with("poster", .null)
            if title.isCatalogue {
                body = body.with("path", .null).with("poster", title["wish"]["poster"]).with("title", title["wish"]["title"].isNull ? said["title"] : title["wish"]["title"])
            }
            let remote = remoteProgress(of: title)
            notified = later("progress", key: title.serverKey, at: at, body: body)
            if let remote, let remoteKey = remote["progressKey"].text {
                let place: JSON = ["key": .string(remoteKey), "libraryId": remote["libraryId"], "itemId": remote["itemId"],
                                   "position": body["position"], "duration": body["duration"]]
                notified = later("remote-progress", key: remoteKey, at: at, body: place) && notified
            }
        } else {
            notified = later("progress", key: key, at: at, body: said)
        }
        guard !left else { return notified }
        let kept = store.change("progress") { rows in
            let row: JSON = done ? ["finished": true, "updatedAt": .string(at), "path": said["path"], "title": said["title"]] : said.with("key", .string(key)).with("final", .null).with("updatedAt", .string(at))
            return (rows.isObject ? rows : .object([:])).with(key, row)
        }
        return notified && kept
    }

    /// The server-issued identity of a downloaded media-server item. No identity is guessed from
    /// the catalogue match: only a stream handed out by the server can name the account's item.
    private func remoteProgress(of title: PocketTitle) -> JSON? {
        let remote = title["offlineRemote"]
        let hex = CharacterSet(charactersIn: "0123456789abcdef")
        guard let key = remote["progressKey"].text, key.hasPrefix("remote:"), key.count == 71,
              key.dropFirst(7).unicodeScalars.allSatisfy({ hex.contains($0) }),
              let library = remote["libraryId"].text, !library.isEmpty,
              let item = remote["itemId"].text, !item.isEmpty else { return nil }
        return remote.with("libraryId", .string(library)).with("itemId", .string(item)).with("progressKey", .string(key))
    }

    private func forget(_ asked: String, _ query: [String: String]) -> Bool {
        let key = key(asked)
        let spoken = store.spoken(asked)?.title
        var notified = later("forget", key: spoken?.serverKey ?? key, at: time, body: ["unwatched": .bool(query["unwatched"] == "1"), "seen": .bool(query["seen"] == "1")])
        if let spoken, let remote = remoteProgress(of: spoken) {
            let body = remote.with("key", remote["progressKey"]).with("position", 0).with("duration", 0)
            notified = later("remote-progress", key: remote["progressKey"].words, at: time, body: body) && notified
        }
        let kept = store.change("progress") { rows in
            guard case .object(var known) = rows else { return rows }
            if query["seen"] == "1" { known[key] = ["finished": true, "updatedAt": .string(time)] } else { known[key] = nil }
            return .object(known)
        }
        return notified && kept
    }

    /// What the server hears about when it answers again. A newer place in the same title replaces the older one, a finished play stays.
    private func later(_ kind: String, key: String, at: String, body: JSON) -> Bool {
        let position = body["position"].double ?? 0, duration = body["duration"].double ?? 0
        let placing = kind == "progress" || kind == "remote-progress"
        let finished = placing && duration > 0 && position / duration > PocketServer.done
        let recent = Self.stamp(now().addingTimeInterval(-max(duration, 60)))
        return store.together {
            let before = placing ? store.ends(key, at: finished ? at : nil) : nil
            let told = finished && (before ?? "") > recent
            let stored = store.change("events") { events in
                let mine = { (event: JSON) in event["key"].string == key && event["kind"].string == kind }
                // The credits report the same play again and again. A place in between belongs to a new one.
                let last = events.items.last(where: mine), same = finished && last?["finished"].isTrue == true && (last?["at"].words ?? "") > recent
                // The first word about the end keeps its name and time, or a lost answer would make it two plays.
                if told || same { return events }
                let kept = events.items.filter { event in
                    !placing || !mine(event) || event["finished"].isTrue
                }
                return .array(kept + [["id": .string(UUID().uuidString), "kind": .string(kind), "key": .string(key), "at": .string(at), "body": body,
                                       "finished": .bool(finished)]])
            }
            if !stored, placing { store.ends(key, at: before) }
            return stored
        }
    }

    private func titles(_ type: String, _ id: String) -> [PocketTitle] {
        store.titles.filter { title in
            if let subject = title.subject, subject.id == id { return subject.type == type }
            guard id.hasPrefix("local:") else { return false }
            let path = id.dropFirst(6)
            return title.path == path || title.path.hasPrefix(path + "/")
        }
    }

    private func watched(_ type: String, _ id: String) -> JSON {
        let positions = store.read("progress"), mine = titles(type, id)
        let seen = { (title: PocketTitle) in positions[title.progressKey]["finished"].isTrue }
        guard type == "series" else {
            let done = mine.contains(where: seen)
            return ["enabled": true, "type": "movie", "id": .string(id), "watched": .bool(done), "plays": done ? 1 : 0]
        }
        return ["enabled": true, "type": "series", "id": .string(id), "episodes": .array(mine.compactMap { title in
            guard let season = title.season, let episode = title.episode else { return nil }
            return ["season": .number(Double(season)), "episode": .number(Double(episode)), "watched": .bool(seen(title)), "plays": seen(title) ? 1 : 0, "source": "row"]
        })]
    }

    private func mark(_ said: JSON) -> PocketAnswer {
        guard let type = said["type"].text, let id = said["id"].text, let watched = said["watched"].bool else { return .refused(400, "err.invalidRequest", "The request is invalid.") }
        let season = said["season"].int ?? 0, episode = said["episode"].int ?? 0
        let marked = titles(type, id).filter { title in
            switch said["scope"].string {
            case "episode": title.season == season && title.episode == episode
            case "season": title.season == season
            case "upTo": (title.season ?? 0, title.episode ?? 0) <= (season, episode)
            default: true
            }
        }
        let at = time
        // A title that came from a source has no folder on the server, only its place in the catalogue.
        var told: Set<String> = [], saved = true
        for title in marked.isEmpty ? [nil] : marked.map(Optional.some) {
            let own = title.flatMap { $0.isCatalogue ? $0.subject : nil } ?? (type, id)
            guard told.insert(own.0 + ":" + own.1).inserted else { continue }
            saved = later("watched", key: own.0 + ":" + own.1, at: at,
                          body: said.with("type", .string(own.0)).with("id", .string(own.1))) && saved
        }
        let kept = store.change("progress") { rows in
            var known = rows.fields ?? [:]
            for title in marked { known[title.progressKey] = watched ? ["finished": true, "updatedAt": .string(at), "path": .string(title.path)] : nil }
            return .object(known)
        }
        return saved && kept ? .json(self.watched(type, id)) : .storage
    }

    // MARK: Home

    private static let rows = ["resume", "recent", "tonight"]

    private func home(_ request: PocketRequest) -> JSON {
        let ready = store.ready
        let asked = request.query["rows"].map { $0.split(separator: ",").map(String.init) } ?? Self.rows
        var rows: [String: JSON] = [:]
        for row in asked {
            let cards: [JSON] = switch row {
            case "resume": resume(ready)
            case "recent": recent(ready)
            case "tonight": tonight(ready, shuffle: request.query["shuffle"] ?? "")
            default: []
            }
            rows[row] = ["status": "ok", "items": .array(Array(cards.prefix(20))), "hasMore": .bool(cards.count > 20)]
        }
        let banner = hasBanner(ready)
        return ["generatedAt": .string(time), "order": .array(Self.rows.map { banner ? ["id": .string($0), "spotlight": true] : ["id": .string($0)] }), "rows": .object(rows)]
    }

    /// The banner of Home, when the account has one on the server. It changes pictures, so it needs two titles with one.
    private func hasBanner(_ ready: [PocketTitle]) -> Bool {
        guard !store.read("account")["child"].isTrue, !store.read("settings")["homeLayout"]["spotlight"].items.isEmpty else { return false }
        return Set(ready.filter { !card($0, "recent")["wide"].isNull }.map(\.unit)).count > 1
    }

    private func card(_ title: PocketTitle, _ kind: String) -> JSON {
        var card: JSON = ["kind": .string(kind), "key": .string(title.progressKey), "path": .string(title.path), "poster": title.item["poster"], "wide": title.still ?? title.item["wide"]]
        if title.showFolder == nil { for name in ["poster", "wide"] where card[name].isNull { card = card.with(name, title.picture(name)) } }
        for name in ["season", "episode"] where !title.item[name].isNull { card = card.with(name, title.item[name]) }
        if let show = title.showFolder {
            card = card.with("seriesPath", show["path"]).with("series", .string(label(show))).with("episodeName", .string(title.item["episodeName"].text ?? title.name))
            if card["poster"].isNull { card = card.with("poster", show["poster"]) }
        }
        if let (type, id) = title.subject { card = card.with("identity", ["type": .string(type), "id": .string(id)]) }
        return card
    }

    /// What was started, and the next episode after one that was finished, when it is here.
    private func resume(_ ready: [PocketTitle]) -> [JSON] {
        let positions = store.read("progress")
        var found: [(at: String, card: JSON)] = []
        var shows: Set<String> = [], played: Set<String> = []
        for title in ready.sorted(by: { positions[$0.progressKey]["updatedAt"].words > positions[$1.progressKey]["updatedAt"].words }) {
            let row = positions[title.progressKey]
            guard let at = row["updatedAt"].text, played.insert(title.progressKey).inserted else { continue }
            let show = title.showFolder?["path"].text
            if let show, !shows.insert(show).inserted { continue }
            var shown = title, place: JSON = ["position": row["position"], "duration": row["duration"]]
            if row["finished"].isTrue {
                var next = show == nil ? nil : beside(title, 1)
                while let one = next, positions[one.progressKey]["finished"].isTrue { next = beside(one, 1) }
                guard let next else { continue }
                (shown, place) = (next, shownPlace(positions[next.progressKey]))
            }
            found.append((at, card(shown, "resume-file").with("title", .string(shown.showFolder.map(label) ?? label(shown.item)))
                .with("progress", place).with("updatedAt", .string(at)).with("forgetKeys", [.string(title.progressKey)])))
        }
        // Of a show that keeps its next episodes here the watched one is gone, and what it led to is known by being kept.
        let kept = Dictionary(grouping: ready.filter { $0.rule != nil && $0["seenAt"].isNull && positions[$0.progressKey].isNull && !shows.contains($0.unit) }, by: \.unit)
        for title in kept.values.compactMap({ $0.min { ($0.season ?? 0, $0.episode ?? 0) < ($1.season ?? 0, $1.episode ?? 0) } }).sorted(by: { $0.addedAt > $1.addedAt }) {
            found.append((title.addedAt, card(title, "resume-file").with("title", .string(title.showFolder.map(label) ?? label(title.item)))
                .with("progress", shownPlace(.null)).with("updatedAt", .string(title.addedAt)).with("forgetKeys", [])))
        }
        return found.map(\.card)
    }

    private func resumeIndex(_ query: [String: String]) -> JSON {
        let asked = query["filter"] ?? ""
        let filter = ["movies", "series"].contains(asked) ? asked : "all"
        let cards = resume(store.ready).filter { card in
            guard filter != "all" else { return true }
            let type = card["identity"]["type"].text ?? (card["season"].isNull ? "movie" : "series")
            return type == (filter == "movies" ? "movie" : "series")
        }
        let skip = max(0, query["skip"].flatMap(Int.init) ?? 0)
        let limit = pageLimit(query, most: 120)
        return ["items": .array(Array(cards.dropFirst(skip).prefix(limit))), "total": .number(Double(cards.count)), "pending": false]
    }

    private func withEpisodeChoices(_ row: JSON) -> JSON {
        let item = PocketMembership(store: store).editable(row)
        guard item["type"].text == "series", let id = item["id"].text,
              item["kind"].isNull || item["kind"].text == "catalog" else { return item }
        let choices = store.episodeChoices(id)
        return choices.isEmpty ? item : item.with("episodeChoices", .array(choices))
    }

    private func favoriteIndex(_ query: [String: String]) -> JSON {
        let copy = PocketMembership(store: store).rows(PocketMembership.stars)
        guard let at = copy["at"].text, copy["items"].list != nil else {
            return ["items": [], "total": 0, "pending": false]
        }
        let asked = query["filter"] ?? "all"
        let filter = ["all", "movies", "series", "library", "catalog", "remote"].contains(asked) ? asked : "all"
        let lookup = PocketPlayable(store.ready)
        let clean = copy["items"].items.compactMap { PocketSnapshots.favorite($0, store: store) }
        let kept = clean.filter { item in
            switch filter {
            case "movies":
                if item["kind"].string == "library" { return item["title"]["type"].string == "movie" }
                if item["kind"].string == "remote" { return item["itemType"].string == "movie" }
                return item["type"].string == "movie"
            case "series":
                if item["kind"].string == "library" { return item["title"]["type"].string == "series" }
                if item["kind"].string == "remote" { return ["series", "episode"].contains(item["itemType"].string ?? "") }
                return item["type"].string == "series"
            case "library", "catalog", "remote":
                return item["kind"].string == filter || (filter == "catalog" && item["kind"].string == "library" && !item["catalogId"].isNull)
            default:
                return true
            }
        }
        let skip = max(0, query["skip"].flatMap(Int.init) ?? 0)
        let limit = pageLimit(query, most: 120)
        let items = kept.dropFirst(skip).prefix(limit).map { item -> JSON in
            withEpisodeChoices(lookup.dressed(item, lookup.favorite(item)))
        }
        return ["items": .array(Array(items)), "total": .number(Double(kept.count)), "pending": false, "syncedAt": .string(at)]
    }

    private func listIndex() -> JSON {
        let copy = store.read("copy-lists")
        guard let at = copy["at"].text, copy["lists"].list != nil else {
            return ["lists": [], "available": false, "mdblist": false, "tmdb": false]
        }
        let lookup = PocketPlayable(store.ready)
        let lists = copy["lists"].items.compactMap { item -> JSON? in
            guard let clean = PocketSnapshots.listSummary(item, store: store), let id = clean["id"].text else { return nil }
            let rows = PocketMembership(store: store).rows(id)["items"].items
            let posters = rows.lazy.compactMap { lookup.dressed($0, lookup.item($0))["poster"].text }.prefix(4)
            return clean.with("editable", false).with("count", .number(Double(rows.count))).with("posters", .array(posters.map(JSON.string)))
        }
        return ["lists": .array(lists), "available": true, "mdblist": false, "tmdb": false, "syncedAt": .string(at)]
    }

    private func listPage(_ id: String, _ query: [String: String]) -> PocketAnswer {
        let copy = store.read("copy-lists")
        guard let summary = copy["lists"].items.first(where: { $0["id"].string == id }),
              let clean = PocketSnapshots.listSummary(summary, store: store),
              let saved = PocketMembership(store: store).rows(id).fields, let at = saved["at"]?.text, let rows = saved["items"]?.list else { return .missing }
        let lookup = PocketPlayable(store.ready)
        let all = rows.compactMap { PocketSnapshots.listItem($0, store: store) }
        let offset = max(0, query["offset"].flatMap(Int.init) ?? 0)
        let limit = pageLimit(query, most: 200)
        let page = all.dropFirst(offset).prefix(limit).map { item in
            withEpisodeChoices(lookup.dressed(item, lookup.item(item)))
        }
        return .json(["list": clean.with("editable", false).with("count", .number(Double(all.count))),
                      "items": .array(page), "total": .number(Double(all.count)),
                      "syncedAt": .string(at)])
    }

    private func pageLimit(_ query: [String: String], most: Int) -> Int {
        let asked = query["limit"].flatMap(Int.init) ?? 0
        return min(most, max(1, asked == 0 ? 60 : asked))
    }

    private func shownPlace(_ row: JSON) -> JSON {
        row["position"].isNull ? ["position": 0, "duration": 0] : ["position": row["position"], "duration": row["duration"]]
    }

    private func recent(_ ready: [PocketTitle]) -> [JSON] {
        ready.map { card($0, "recent").with("label", .string(label($0.item))).with("addedAt", .string($0.addedAt)).with("libraryId", $0["libraryId"]) }
    }

    private func tonight(_ ready: [PocketTitle], shuffle: String) -> [JSON] {
        let positions = store.read("progress")
        let fresh = ready.filter { $0.episode == nil && positions[$0.progressKey].isNull }
        // With a film or two the row would only repeat the one above it.
        guard fresh.count > 3 else { return [] }
        return fresh.sorted { PocketStore.name(shuffle + $0.id) < PocketStore.name(shuffle + $1.id) }.map { title -> JSON in
            let card = card(title, "tonight")
            // Named as on the server, the card opens the film instead of playing it.
            return card.with("title", card["identity"]).with("label", .string(label(title.item))).with("itemKind", "file").with("libraryId", title["libraryId"]).with("year", title.item["year"])
        }
    }
}

extension PocketTitle {
    /// What counts as one title: a film, or the whole show.
    var unit: String { showFolder?["path"].text ?? path }
    /// The picture of the show; that of a film is its own, or lies with the folder it is in.
    func picture(_ name: String) -> JSON {
        if let showFolder { return showFolder[name] }
        return item[name].isNull ? trail.dropLast().last?[name] ?? .null : item[name]
    }
    /// The folder it stands in where the device is one library: that of its show, or the topmost one of a file no catalogue knows.
    var shelfFolder: String? {
        if let showFolder { return showFolder["path"].text }
        return subject == nil ? trail.dropLast().first { $0["kind"].string == "folder" }?["path"].text : nil
    }
}
