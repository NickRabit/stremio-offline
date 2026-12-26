import Foundation

/// Everything the app asks the server for.
extension Client {
    private func at(_ parts: CustomStringConvertible...) -> String { parts.map { "/" + quoted($0.description) }.joined() }

    // The server and the account

    /// The version of the server, or an error when it is not ours.
    public func status() async throws -> String {
        let said = try await json("/api/status", timeout: 8)
        guard said["status"].string == "ok" else { throw ApiError.notTheApp }
        return said["version"].words.trimmed
    }

    public func me() async throws -> JSON { try await json("/api/auth/me") }
    public func startPairing() async throws -> JSON { try await json("/api/auth/pair/start", ["deviceLabel": .string(String(device.name.prefix(80)))]) }
    public func pollPairing(_ token: String) async throws -> JSON { try await json("/api/auth/pair/poll", ["pollToken": .string(token)]) }
    public func cancelPairing(_ token: String) async throws { _ = try await json("/api/auth/pair/cancel", ["pollToken": .string(token)]) }

    public func signIn(_ name: String, _ password: String) async throws -> JSON {
        try await json("/api/auth/login", ["username": .string(name), "password": .string(password), "remember": true, "deviceName": .string(String(device.name.prefix(80)))])
    }

    /// Finishes a sign-in with a code from an app or a recovery code.
    public func signIn(challenge: String, code: String) async throws -> JSON {
        let compact = code.replacingOccurrences(of: " ", with: "")
        let field = compact.count == 6 && Int(compact) != nil ? "code" : "recoveryCode"
        return try await json("/api/auth/login/code", .object(["challenge": .string(challenge), field: .string(compact), "deviceName": .string(String(device.name.prefix(80)))]))
    }

    public func signOut(device all: Bool = false) async throws { _ = try await json("/api/auth/logout", all ? ["device": true] : [:]) }
    public func settings() async throws -> JSON { try await json("/api/settings") }
    public func change(_ settings: JSON) async throws -> JSON { try await json("/api/settings", settings, method: "PATCH") }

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

    public func mark(_ title: TitleRef, watched: Bool, season: Int? = nil, episode: Int? = nil, upTo: Bool = false) async throws -> JSON {
        var body: [String: JSON] = ["type": .string(title.kind), "id": .string(title.id), "watched": .bool(watched),
                                    "scope": .string(season == nil ? "title" : episode == nil ? "season" : upTo ? "upTo" : "episode")]
        body["season"] = season.map { .number(Double($0)) }
        body["episode"] = episode.map { .number(Double($0)) }
        return try await json("/api/watched", .object(body))
    }

    public func positions() async throws -> JSON { try await json("/api/progress") }
    public func position(_ key: String) async throws -> JSON { try await json("/api/progress" + at(key)) }
    public func savePosition(_ body: JSON) async throws { _ = try await json("/api/progress", body, timeout: 10) }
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
    public func follow(of title: TitleRef) async throws -> JSON { try await json("/api/follows/by-meta" + at(title.kind, title.id))["follow"] }

    // Sources

    public func localSources(_ kind: String, _ id: String) async throws -> [JSON] { try await json("/api/local-streams" + at(kind, id), timeout: 60).items }
    public func addonsWith(_ kind: String, _ id: String) async throws -> [JSON] { try await json("/api/stream-sources" + at(kind, id), timeout: 30).items }
    public func addonSources(_ kind: String, _ id: String, addon: String) async throws -> [JSON] {
        try await json("/api/streams" + at(kind, id) + query(["addon": addon]), timeout: 60).items
    }
    public func sourceProfiles() async throws -> [JSON] {
        do { return try await json("/api/source-profiles")["profiles"].items } catch let error as ApiError where error.status == 403 { return [] }
    }
    public func fileSource(_ path: String) async throws -> JSON { try await json("/api/library/source", ["path": .string(path)]) }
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
        try await json("/api/remote-libraries" + at(library, "items", item, "state"), patch, method: "PATCH", timeout: 15)
    }
    public func tellServer(_ library: String, _ item: String, _ report: JSON) async throws {
        _ = try await json("/api/remote-libraries" + at(library, "items", item, "playing"), report, timeout: 10)
    }
    /// What the account has in progress on media servers, newest first.
    public func serverResume() async throws -> [JSON] { try await json("/api/remote-libraries/personal?filter=resume&limit=60")["items"].items }

    // Playing

    /// `subtitles` are ids of addon subtitles; the answer maps each to the id this playback must use.
    public func play(_ source: String, _ capabilities: JSON, at start: Double, subtitles: [String] = []) async throws -> JSON {
        try await json("/api/playback", ["sourceId": .string(source), "capabilities": capabilities, "time": .number(start),
                                         "subtitleIds": .array(subtitles.prefix(50).map { .string($0) })], timeout: 90)
    }
    public func seek(_ playback: String, _ time: Double) async throws -> JSON { try await json("/api/playback" + at(playback, "seek"), ["time": .number(time)], timeout: 90) }
    /// Asks for a conversion instead of what the player could not read. `copy` only repacks the file.
    public func escalate(_ playback: String, _ time: Double, copy: Bool = false) async throws -> JSON {
        try await json("/api/playback" + at(playback, "escalate"), copy ? ["time": .number(time), "stalled": true] : ["time": .number(time)], timeout: 90)
    }
    public func track(_ playback: String, _ change: JSON) async throws -> JSON { try await json("/api/playback" + at(playback, "track"), change, timeout: 90) }
    /// Whether a conversion is `running`, `complete`, `short` or `failed`.
    public func conversion(_ playback: String) async throws -> String { try await json("/api/playback" + at(playback, "status"), timeout: 10)["conversion"].string ?? "" }
    public func ping(_ playback: String, paused: Bool) async throws { _ = try await json("/api/playback" + at(playback, "ping"), ["paused": .bool(paused)], timeout: 10) }
    public func stop(_ playback: String) async throws { _ = try await json("/api/playback" + at(playback), method: "DELETE", timeout: 10) }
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
