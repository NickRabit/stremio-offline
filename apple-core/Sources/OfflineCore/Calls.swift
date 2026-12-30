import Foundation

/// Everything the app asks the server for.
extension Client {
    func at(_ parts: CustomStringConvertible...) -> String { parts.map { "/" + quoted($0.description) }.joined() }

    // The server and the account

    /// The version of the server, or an error when it is not ours.
    public func status() async throws -> String {
        try await serverInfo()["version"].words.trimmed
    }

    /// The whole answer of this server's status endpoint.
    public func serverInfo() async throws -> JSON {
        let said = try await json("/api/status", timeout: 8)
        guard said["status"].string == "ok" else { throw ApiError.notTheApp }
        return said
    }

    public func me() async throws -> JSON { try await json("/api/auth/me") }
    public func startPairing() async throws -> JSON { try await json("/api/auth/pair/start", ["deviceLabel": .string(String(device.name.prefix(80)))]) }
    public func pollPairing(_ token: String) async throws -> JSON { try await json("/api/auth/pair/poll", ["pollToken": .string(token)]) }
    public func cancelPairing(_ token: String) async throws { _ = try await json("/api/auth/pair/cancel", ["pollToken": .string(token)]) }

    public func setup(_ username: String, _ password: String, _ language: String) async throws -> JSON {
        try await json("/api/auth/setup", ["username": .string(username), "password": .string(password), "language": .string(language)])
    }

    public func signIn(_ name: String, _ password: String, remember: Bool = true) async throws -> JSON {
        try await json("/api/auth/login", ["username": .string(name), "password": .string(password), "remember": .bool(remember), "deviceName": .string(String(device.name.prefix(80)))])
    }

    /// Finishes a sign-in with a code from an app or a recovery code.
    public func signIn(challenge: String, code: String) async throws -> JSON {
        try await json("/api/auth/login/code", .object(["challenge": .string(challenge)].merging(Self.secondFactor(code)) { $1 }
            .merging(["deviceName": .string(String(device.name.prefix(80)))]) { $1 }))
    }

    static func secondFactor(_ value: String) -> [String: JSON] {
        let compact = value.replacingOccurrences(of: " ", with: "")
        let field = compact.count == 6 && compact.allSatisfy { $0.isASCII && $0.isNumber } ? "code" : "recoveryCode"
        return [field: .string(compact)]
    }

    /// How many accounts the device still remembers.
    @discardableResult public func signOut(device all: Bool = false) async throws -> Int { try await json("/api/auth/logout", all ? ["device": true] : [:])["remaining"].int ?? 0 }
    public func settings() async throws -> JSON { try await json("/api/settings") }
    public func change(_ settings: JSON, turn: Int? = nil) async throws -> JSON { try await json("/api/settings", settings, method: "PATCH", turn: turn) }
    public func changeCredentials(_ body: JSON) async throws -> JSON { try await json("/api/auth/password", body, method: "PATCH") }
    public func changeCredentials(username: String? = nil, currentPassword: String? = nil, newPassword: String, code: String? = nil, recoveryCode: String? = nil) async throws -> JSON {
        var body: [String: JSON] = ["newPassword": .string(newPassword)]
        body["username"] = username.map(JSON.string)
        body["currentPassword"] = currentPassword.map(JSON.string)
        body["code"] = code.map(JSON.string)
        body["recoveryCode"] = recoveryCode.map(JSON.string)
        return try await changeCredentials(.object(body))
    }

    public func twoFactorSetup(_ currentPassword: String) async throws -> JSON {
        try await json("/api/auth/two-factor/setup", ["currentPassword": .string(currentPassword)])
    }

    public func twoFactorEnable(_ code: String, name: String? = nil) async throws -> JSON {
        try await json("/api/auth/two-factor/enable", .object(["code": .string(code)].merging(name.map { ["name": .string($0)] } ?? [:]) { $1 }))
    }

    public func languages() async throws -> [String] { try await json("/api/languages").items.compactMap { $0["code"].text } }
    public func clearSearches() async throws -> JSON { try await json("/api/search/history", method: "DELETE") }
    public func homeLayout() async throws -> JSON { try await json("/api/home/layout") }
    public func trackers() async throws -> JSON { try await json("/api/trackers") }
    /// Asks how the connection to Trakt goes, or with another method starts and ends it.
    public func connectTrakt(_ method: String = "GET") async throws -> JSON { try await json("/api/trackers/trakt/connect", method == "POST" ? [:] : nil, method: method) }
    public func syncTrakt() async throws { _ = try await json("/api/trackers/trakt/sync", [:]) }
    public func leaveTrakt() async throws { _ = try await json("/api/trackers/trakt", method: "DELETE") }
    public func tell(_ level: String, _ message: String, _ context: [String: String]) async throws {
        _ = try await json("/api/client-log", ["client": "tv", "level": .string(level), "message": .string(message), "context": .object(context.mapValues(JSON.string))])
    }
    /// Sends what the app noted and gives the number the server keeps it under.
    public func sendJournal(app: String, device: String) async throws -> String {
        try await json("/api/client-log/bundle", ["client": "tv", "app": .string(app), "device": .string(device), "lines": .array(journal.lines)], timeout: 30)["id"].words
    }

    // Profiles

    public func profiles() async throws -> JSON { try await json("/api/profiles") }
    /// Lets this device keep an account that signed in before the server remembered devices.
    public func rememberDevice() async throws { _ = try await json("/api/auth/device", [:]) }
    public func switchProfile(_ id: String, _ secret: [String: JSON]) async throws {
        _ = try await accept("/api/profiles/switch", .object(["id": .string(id)].merging(secret) { $1 }), timeout: 30)
        settleSession()
    }
    public func forgetProfile(_ id: String, _ secret: [String: JSON]) async throws { _ = try await json("/api/profiles/forget", .object(["id": .string(id)].merging(secret) { $1 })) }
    public func avatars() async throws -> [String] { try await json("/api/avatar/presets")["presets"].items.compactMap(\.text) }
    public func choose(avatar: String?) async throws -> JSON { try await json("/api/auth/avatar", ["preset": avatar.map(JSON.string) ?? .null], method: "PATCH")["avatar"] }

    // Home

    /// The account's rows. Without `rows` everything, with an empty list only their order.
    public func home(_ rows: [String]) async throws -> JSON {
        try await json("/api/home?rows=" + quoted(rows.joined(separator: ",")), timeout: 40)
    }

    // Titles

    public func meta(_ title: TitleRef) async throws -> JSON { try await json("/api/meta" + at(title.kind, title.id), timeout: 40) }
    public func extras(_ title: TitleRef) async throws -> JSON { try await json("/api/meta" + at(title.kind, title.id, "extras"), timeout: 60) }
    public func filmSeries(_ id: String) async throws -> JSON { try await json("/api/meta/movie" + at(id, "film-series"), timeout: 60) }
    public func seasonRatings(_ id: String, _ season: Int) async throws -> JSON { try await json("/api/meta/series" + at(id, "seasons", season, "ratings"), timeout: 40) }
    public func watched(_ title: TitleRef) async throws -> JSON { try await json("/api/watched/title" + at(title.kind, title.id)) }

    public func mark(_ title: TitleRef, watched: Bool, season: Int? = nil, episode: Int? = nil, upTo: Bool = false, episodes: [Episode] = []) async throws -> JSON {
        var body: [String: JSON] = ["type": .string(title.kind), "id": .string(title.id), "watched": .bool(watched),
                                    "scope": .string(season == nil ? "title" : episode == nil ? "season" : upTo ? "upTo" : "episode")]
        body["season"] = season.map { .number(Double($0)) }
        body["episode"] = episode.map { .number(Double($0)) }
        if !episodes.isEmpty { body["episodes"] = .array(episodes.map { ["season": .number(Double($0.season)), "episode": .number(Double($0.number))] }) }
        return try await json("/api/watched", .object(body))
    }

    public func positions() async throws -> JSON { try await json("/api/progress") }
    public func position(_ key: String) async throws -> JSON { try await json("/api/progress" + at(key)) }
    public func savePosition(_ body: JSON) async throws { _ = try await reporting { try await json("/api/progress", body, timeout: 10, party: $0) } }
    /// A film watched to its end leaves Continue watching, and a series moves on to its next episode.
    public func finish(_ key: String, name: String, poster: String?) async throws {
        try await savePosition(.object(["key": .string(key), "position": 1, "duration": 1, "title": .string(name), "final": true].merging(poster.map { ["poster": .string($0)] } ?? [:]) { $1 }))
    }
    public func forget(_ keys: [String]) async throws { _ = try await json("/api/progress/forget", ["keys": .array(keys.map { .string($0) }), "unwatched": true]) }
    public func starred() async throws -> JSON { try await json("/api/watchlist") }

    public func star(_ title: TitleRef, name: String, poster: String?, _ wanted: Bool, addonKey: String? = nil) async throws {
        var body: [String: JSON] = ["type": .string(title.kind), "id": .string(title.id), "name": .string(name), "favorite": .bool(wanted)]
        body["poster"] = poster.map { .string($0) }
        body["addonKey"] = addonKey.map { .string($0) }
        _ = try await json("/api/watchlist", .object(body))
    }

    public func titleStatus(_ title: TitleRef) async throws -> JSON { try await json("/api/title-status" + at(title.kind, title.id)) }
    public func save(titleStatus wanted: String?, of title: TitleRef, name: String) async throws -> JSON {
        try await json("/api/title-status" + at(title.kind, title.id), ["status": wanted.map(JSON.string) ?? .null, "name": .string(name)], method: "PUT")
    }

    // Following

    public func follow(of title: TitleRef) async throws -> JSON { try await json("/api/follows/by-meta" + at(title.kind, title.id))["follow"] }
    public func follow(_ body: JSON) async throws -> JSON { try await json("/api/follows", body) }
    public func update(follow id: String, _ body: JSON) async throws -> JSON { try await json("/api/follows" + at(id), body, method: "PATCH") }
    public func unfollow(_ id: String) async throws { _ = try await json("/api/follows" + at(id), method: "DELETE") }
    /// How many episodes would be downloaded at once.
    func followPreview(_ id: String, _ start: JSON) async throws -> Int {
        try await json("/api/follows" + at(id, "preview") + query(["startMode": start["startMode"].text, "startSeason": start["startSeason"].words, "startEpisode": start["startEpisode"].words, "aheadCount": start["aheadCount"].words]))["count"].int ?? 0
    }

    // Catalogues and the account's own pages

    public func catalogues() async throws -> [JSON] { try await json("/api/catalogs").items }
    public func catalogue(_ one: Catalogue, genre: String?, skip: Int) async throws -> [JSON] {
        let answer = try await json("/api/catalog" + query(["addon": one.addon, "type": one.kind, "id": one.own, "skip": skip > 0 ? String(skip) : nil, "genre": genre]), timeout: 40)
        return answer.list ?? answer["metas"].items
    }
    public func catalogue(_ more: Extras.More, skip: Int) async throws -> [JSON] {
        let base = query(["addon": more.addon, "type": more.type, "id": more.catalogue, "skip": skip > 0 ? String(skip) : nil])
        let named = more.extra.keys.sorted().map { "extra.\(quoted($0))=\(quoted(more.extra[$0] ?? ""))" }
        let answer = try await json("/api/catalog" + base + (named.isEmpty ? "" : "&" + named.joined(separator: "&")), timeout: 40)
        return answer.list ?? answer["metas"].items
    }
    /// How many cards one page of the server holds.
    static let page = 60
    /// Where the page after `skip` starts, by how many there are in all.
    static func next(_ answer: JSON, _ skip: Int) -> String? {
        let read = skip + answer["items"].items.count
        guard read > skip, let total = answer["total"].int, read < total else { return nil }
        return String(read)
    }
    public func feed(_ name: String, _ filter: String, skip: Int) async throws -> JSON {
        try await json("/api" + at(name) + query(["filter": filter, "limit": String(Self.page), "skip": String(skip)]), timeout: 40)
    }
    public func lists() async throws -> JSON { try await json("/api/lists") }
    public func list(_ id: String, skip: Int) async throws -> JSON { try await json("/api/lists" + at(id) + query(["offset": String(skip), "limit": String(Self.page)])) }
    /// The lists that hold a title.
    public func lists(with title: TitleRef) async throws -> [String] { try await json("/api/lists/containing" + query(["type": title.kind, "id": title.id]))["lists"].items.compactMap(\.text) }
    public func add(_ title: TitleRef, name: String, poster: String? = nil, year: String? = nil, to list: String) async throws {
        var body: [String: JSON] = ["type": .string(title.kind), "id": .string(title.id), "name": .string(name), "origin": ["kind": "catalog"]]
        body["poster"] = poster.map(JSON.string)
        body["year"] = year.map(JSON.string)
        _ = try await json("/api/lists" + at(list, "items"), .object(body))
    }
    public func remove(_ title: TitleRef, from list: String) async throws { _ = try await json("/api/lists" + at(list, "items", title.kind, title.id), method: "DELETE") }
    public func pin(list id: String, _ wanted: Bool) async throws { _ = try await json("/api/lists" + at(id, "pin"), ["pinned": .bool(wanted)], method: "PUT") }

    // Search

    public func startSearch(_ body: JSON) async throws -> JSON { try await json("/api/search/everywhere", body, timeout: 40) }
    public func pollSearch(_ id: String, after revision: Int) async throws -> JSON { try await json("/api/search/everywhere" + at(id, "poll"), ["revision": .number(Double(revision))]) }
    public func moreSearch(_ id: String) async throws { _ = try await json("/api/search/everywhere" + at(id, "page"), [:]) }
    public func retrySearch(_ id: String, source: String) async throws { _ = try await json("/api/search/everywhere" + at(id, "sources", source, "retry"), [:]) }
    public func searchMembers(_ id: String, _ member: String, from: Int) async throws -> JSON { try await json("/api/search/everywhere" + at(id, "members", member) + "?from=\(from)") }
    public func endSearch(_ id: String) async throws { _ = try await json("/api/search/everywhere" + at(id), method: "DELETE", timeout: 10) }
    public func searchable() async throws -> [JSON] { try await json("/api/searchable").items }
    public func searchState() async throws -> JSON { try await json("/api/search/state") }
    public func recordSearch(_ query: String) async throws { _ = try await json("/api/search/history", ["query": .string(query)]) }
    public func forgetSearch(_ query: String) async throws -> JSON { try await json("/api/search/history/forget", ["query": .string(query)]) }

    // People

    public func people(named query: String) async throws -> JSON { try await json("/api/person/search" + OfflineCore.query(["query": query])) }
    public func person(_ id: String) async throws -> JSON { try await json("/api/person" + at(id), timeout: 40) }
    public func personTitle(_ kind: String, _ tmdb: String) async throws -> JSON { try await json("/api/person/title" + at(kind, tmdb)) }

    // Downloads

    public func addons() async throws -> [JSON] { try await json("/api/addons").items }
    public func download(_ body: JSON) async throws -> JSON { try await json("/api/downloads", body, timeout: 30) }
    public func download(many body: JSON) async throws -> JSON { try await json("/api/downloads/bulk", body, timeout: 60) }
    /// Every episode of a series with what stands in the way of its download.
    public func prepareDownloads(_ body: JSON) async throws -> JSON { try await json("/api/downloads/bulk/prepare", body, timeout: 60) }
    /// Whether anything is being downloaded right now.
    public func isDownloading() async throws -> Bool {
        try await json("/api/downloads" + query(["active": "1"]))["jobs"].items.contains { Download.active.contains($0["status"].words) }
    }
    public func downloads() async throws -> [JSON] { try await json("/api/downloads")["jobs"].items }

    // Libraries

    public func libraries() async throws -> [JSON] { try await json("/api/libraries").items }
    /// One page of a folder; without a path the libraries, or what is in the only one.
    public func folder(_ path: String, group: String? = nil, skip: Int = 0) async throws -> JSON {
        try await json("/api/library/browse" + query(["path": path, "skip": String(skip), "limit": String(Self.page), "groupSeries": "1", "series": group]), timeout: 40)
    }
    public func shelf(_ library: String, mode: String, parent: String?, cursor: String?, kind: String?) async throws -> JSON {
        try await json("/api/remote-libraries" + at(library, "browse") + query(["limit": String(Self.page), "parentId": parent, "mode": mode, "cursor": cursor, "type": kind]), timeout: 40)
    }
    /// Posters from inside a library or a folder that has no picture of its own.
    public func shelfPosters(_ library: String, parent: String?, children: Bool = false) async throws -> JSON {
        try await json("/api/remote-libraries" + at(library, "preview") + query(["parentId": parent, "artwork": children ? "children" : nil]), timeout: 30)
    }

    public func startShuffle(_ place: Shuffle.Place) async throws -> JSON {
        let body: JSON = switch place {
        case .folder(let path): ["path": .string(path)]
        case .shelf(let library, let parent): ["remote": .object(["libraryId": .string(library)].merging(parent.map { ["parentId": .string($0)] } ?? [:]) { $1 })]
        }
        return try await json("/api/shuffle", body, timeout: 40)
    }
    public func nextInShuffle(_ run: String) async throws -> JSON { try await json("/api/shuffle" + at(run, "next"), [:], timeout: 40) }
    public func endShuffle(_ run: String) async throws { _ = try await json("/api/shuffle" + at(run), method: "DELETE", timeout: 10) }

    // Sources

    public func localSources(_ kind: String, _ id: String) async throws -> [JSON] { try await json("/api/local-streams" + at(kind, id), timeout: 60).items }
    public func addonsWith(_ kind: String, _ id: String) async throws -> [JSON] { try await json("/api/stream-sources" + at(kind, id), timeout: 30).items }
    public func addonSources(_ kind: String, _ id: String, addon: String) async throws -> [JSON] {
        Online.offer(try await addonList("/api/streams" + at(kind, id) + query(["addon": addon]), timeout: 60).items, protected: protectedPlayback)
    }
    public func sourceProfiles() async throws -> [JSON] {
        do { return try await json("/api/source-profiles")["profiles"].items } catch let error as ApiError where error.status == 403 { return [] }
    }
    public func fileSource(_ path: String) async throws -> JSON { try await json("/api/library/source", ["path": .string(path)]) }
    /// Whether the account has a star on this file or folder of ours.
    func hasStar(own path: String) async throws -> Bool {
        var skip = 0
        while true {
            let page = try await json("/api/library/favorites" + query(["limit": "120", "skip": String(skip)]), timeout: 40), items = page["items"].items
            if items.contains(where: { $0["path"].string == path }) { return true }
            skip += items.count
            if items.isEmpty || skip >= page["total"].int ?? skip { return false }
        }
    }
    func star(own path: String, _ wanted: Bool) async throws { _ = try await json("/api/library/favorite", ["path": .string(path), "favorite": .bool(wanted)]) }
    public func titleOf(file path: String) async throws -> JSON { try await json("/api/library/title" + query(["path": path])) }
    public func fileAfter(_ source: String) async throws -> JSON { try await json("/api/library/next" + at(source)) }

    // Media servers

    public func servers() async throws -> [JSON] { try await json("/api/remote-libraries", timeout: 30)["libraries"].items }
    public func serverItem(_ library: String, _ item: String) async throws -> JSON { try await json("/api/remote-libraries" + at(library, "items", item), timeout: 30)["item"] }
    public func serverSources(_ library: String, _ item: String) async throws -> [JSON] {
        try await json("/api/remote-libraries" + at(library, "items", item, "sources"), timeout: 40)["streams"].items
    }
    public func serverMatches(_ library: String, _ kind: String, _ id: String, name: String) async throws -> [JSON] {
        try await json("/api/remote-libraries" + at(library, "streams", kind, id) + query(["name": name.isEmpty ? nil : name]), timeout: 15)["streams"].items
    }
    public func serverEpisodes(_ library: String, _ item: String, cursor: String?) async throws -> JSON {
        try await json("/api/remote-libraries" + at(library, "items", item, "episodes") + query(["limit": "100", "cursor": cursor]), timeout: 40)
    }
    public func serverState(_ library: String, _ item: String) async throws -> JSON { try await json("/api/remote-libraries" + at(library, "items", item, "state"), timeout: 20) }
    public func saveServerState(_ library: String, _ item: String, _ patch: JSON) async throws -> JSON {
        try await reporting { try await json("/api/remote-libraries" + at(library, "items", item, "state"), patch, method: "PATCH", timeout: 15, party: $0) }
    }
    public func tellServer(_ library: String, _ item: String, _ report: JSON) async throws {
        _ = try await reporting { try await json("/api/remote-libraries" + at(library, "items", item, "playing"), report, timeout: 10, party: $0) }
    }
    /// What the account has in progress on media servers, newest first.
    public func serverResume() async throws -> [JSON] { try await json("/api/remote-libraries/personal?filter=resume&limit=60")["items"].items }

    // Playing

    /// `subtitles` are ids of addon subtitles; the answer maps each to the id this playback must use.
    /// `more` names languages and a quality; what it leaves out the account decides.
    public func play(_ source: String, _ capabilities: JSON, at start: Double, subtitles: [String] = [], _ more: [String: JSON] = [:]) async throws -> JSON {
        if let online = Online.id(source) { return try await startOnline(online) }
        return try await json("/api/playback", .object(["sourceId": .string(source), "capabilities": capabilities, "time": .number(start),
                                                 "subtitleIds": .array(subtitles.prefix(50).map { .string($0) })].merging(more) { $1 }), timeout: 90)
    }
    public func seek(_ playback: String, _ time: Double) async throws -> JSON { try await json("/api/playback" + at(playback, "seek"), ["time": .number(time)], timeout: 90) }
    /// Asks for a conversion instead of what the player could not read. `copy` only repacks the file, `tracks` are the ones it plays.
    public func escalate(_ playback: String, _ time: Double, copy: Bool = false, tracks: [String: JSON] = [:]) async throws -> JSON {
        var body = tracks
        body["time"] = .number(time)
        if copy { body["stalled"] = true }
        return try await json("/api/playback" + at(playback, "escalate"), .object(body), timeout: 90)
    }
    public func track(_ playback: String, _ change: JSON) async throws -> JSON { try await json("/api/playback" + at(playback, "track"), change, timeout: 90) }
    public func understood(_ playback: String, _ audioTrack: Int, _ understood: Bool) async throws {
        _ = try await json("/api/playback" + at(playback, "understood"), ["audioTrack": .number(Double(audioTrack)), "understood": .bool(understood)])
    }
    /// Whether a conversion is `running`, `complete`, `short` or `failed`.
    /// Has the subtitles of a file read from `time` on; the number tells an older request from a newer one.
    func moveSubtitles(_ playback: String, to time: Double, _ number: Int) async throws -> JSON {
        try await json("/api/playback" + at(playback, "sidecar", "seek"), ["position": .number(time), "seekId": .number(Double(number))])
    }
    public func conversion(_ playback: String) async throws -> String { try await json("/api/playback" + at(playback, "status"), timeout: 10)["conversion"].string ?? "" }
    private func place(_ playback: String, _ rest: String...) -> String { (Online.id(playback).map { "/api/online" + at($0) } ?? "/api/playback" + at(playback)) + rest.map { at($0) }.joined() }
    public func ping(_ playback: String, paused: Bool) async throws { _ = try await json(place(playback, "ping"), ["paused": .bool(paused)], timeout: 10) }
    public func stop(_ playback: String) async throws { _ = try await json(place(playback), method: "DELETE", timeout: 10) }
    public func subtitles(_ kind: String, _ id: String) async throws -> [JSON] { try await json("/api/subtitles" + at(kind, id)).items }
    public func subtitle(_ id: String, language: String?) async throws -> String {
        String(decoding: try await data("/api/subtitle" + at(id) + query(["lang": language])), as: UTF8.self)
    }
    public func timing(_ playback: String, subtitle: String, language: String?, sound: Int, label: String) async throws -> JSON {
        try await json("/api/playback" + at(playback, "subtitle-sync"), .object(["subtitleId": .string(subtitle), "audioTrack": .number(Double(sound)), "label": .string(label)]
            .merging(language.map { ["lang": .string($0)] } ?? [:]) { $1 }), timeout: 180)
    }
    public func segments(_ key: String) async throws -> JSON {
        guard let question = Segments.question(key) else { return .null }
        return try await json(question, timeout: 10)
    }
}
