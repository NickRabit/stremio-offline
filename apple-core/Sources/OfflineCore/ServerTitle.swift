import Foundation

/// One film or series of a media server that no catalogue knows, with the states of its episodes.
actor ServerTitle {
    let client: Client
    let library: String
    let subject: JSON
    private(set) var episodes: [JSON] = []
    private(set) var wanted: Episode?
    private(set) var season: Int?
    private var ids: [Episode: String] = [:]
    private var states: [String: JSON] = [:]

    init(_ client: Client, _ library: String, _ subject: JSON) { (self.client, self.library, self.subject) = (client, library, subject) }

    var isSeries: Bool { subject["type"].string == "series" }
    private var subjectId: String { subject["id"].words }

    /// The catalogue's id of an item, when its server knows one.
    static func identity(_ item: JSON) -> String? {
        let ids = item["providerIds"]
        if let imdb = ids["imdb"].text?.trimmed, imdb.lowercased().hasPrefix("tt"), imdb.count > 2 { return imdb }
        return ids["tmdb"].words.trimmed.isEmpty ? nil : "tmdb:" + ids["tmdb"].words.trimmed
    }

    static func finished(_ state: JSON) -> Bool {
        if state["watched"].isTrue { return true }
        let length = state["duration"].double ?? 0
        return length > 0 && (state["position"].double ?? 0) / length >= 0.94
    }

    /// Reads the title. A failure stops the page: without its position a film would start over and lose it.
    func load(opened: JSON?) async throws {
        states[subjectId] = try await client.serverState(library, subjectId)
        guard isSeries else { return }
        var cursor: String?
        repeat {
            let page = try await client.serverEpisodes(library, subjectId, cursor: cursor)
            for one in page["items"].items where one["type"].string == "episode" {
                guard let at = Episode(one), let id = one["id"].text, ids[at] == nil else { continue }
                ids[at] = id
                episodes.append(one)
            }
            let next = page["cursor"].text
            if next == cursor { break }
            cursor = next
        } while cursor != nil
        if let opened {
            season = opened["season"].int
            if opened["type"].string == "episode" { wanted = Episode(opened) }
        } else {
            let known = Dictionary(ids.map { ($1, $0) }, uniquingKeysWith: { one, _ in one })
            let under = try await quiet { try await client.serverResume() } ?? []
            wanted = under.first { $0["libraryId"].string == library && known[$0["itemId"].words] != nil }.flatMap { known[$0["itemId"].words] }
            season = wanted?.season
        }
        if let season {
            try await read(season)
            if wanted == nil { wanted = Series(meta).next(in: season, watched) }
        }
    }

    private func read(_ season: Int, again: Bool = false) async throws {
        let missing = ids.filter { $0.key.season == season && (again || states[$0.value] == nil) }.map(\.value)
        let (client, library) = (client, library)
        for start in stride(from: 0, to: missing.count, by: 6) {
            try await withThrowingTaskGroup(of: (String, JSON?).self) { group in
                for id in missing[start..<min(start + 6, missing.count)] {
                    group.addTask { (id, try await quiet { try await client.serverState(library, id) }) }
                }
                for try await (id, state) in group { if let state { states[id] = state } }
            }
        }
    }

    var meta: JSON {
        let year = subject["year"].words
        var made: [String: JSON] = [
            "name": subject["name"], "description": subject["overview"], "releaseInfo": .string(year), "genres": subject["genres"], "poster": subject["poster"],
            "background": [subject["fanart"], subject["wide"], subject["poster"]].first { $0.text != nil } ?? .null,
            "videos": .array(episodes.map { one in
                ["season": one["season"], "episode": one["episode"], "name": one["name"], "overview": one["overview"], "released": .string(String(one["premiereDate"].words.prefix(10))),
                 "thumbnail": one["wide"].text == nil ? one["poster"] : one["wide"]]
            }),
        ]
        if let ticks = subject["durationTicks"].double, ticks > 0 { made["runtime"] = .string("\(Int((ticks / 6e8).rounded())) min") }
        return .object(made)
    }

    var watched: Watched {
        let seen = ids.compactMap { at, id in states[id].flatMap { Self.finished($0) ? (at, $0["updatedAt"].string ?? "") : nil } }
        var made: [String: JSON] = ["enabled": true, "watched": .bool(!isSeries && states[subjectId]?["watched"].isTrue == true),
                                    "episodes": .array(seen.map { ["season": .number(Double($0.0.season)), "episode": .number(Double($0.0.number)), "watched": true] })]
        if let last = seen.max(by: { ($0.1, $0.0) < ($1.1, $1.0) })?.0 { made["pointer"] = ["season": .number(Double(last.season)), "episode": .number(Double(last.number))] }
        return Watched(.object(made))
    }

    func positions(_ season: Int?) async throws -> [JSON] {
        guard isSeries, let season = season ?? self.season else { return [] }
        try await read(season)
        self.season = season
        return ids.filter { $0.key.season == season }.compactMap { at, id -> JSON? in
            guard let state = states[id], !Self.finished(state), let position = state["position"].double, position > 0 else { return nil }
            return ["key": .string("series:\(subjectId):\(at.season):\(at.number)"), "position": .number(position), "duration": state["duration"],
                    "updatedAt": .string(state["updatedAt"].string ?? ""), "mediaSourceId": state["mediaSourceId"]]
        }.sorted { $0["updatedAt"].words > $1["updatedAt"].words }
    }

    /// One episode as its server describes it.
    func item(_ at: Episode?) -> JSON? { at.flatMap { at in episodes.first { Episode($0) == at } } }

    func id(_ at: Episode?) -> String? { isSeries ? at.flatMap { ids[$0] } : subjectId }

    /// The position as the server knows it now. A watched title starts over.
    func position(_ at: Episode?) async throws -> JSON {
        guard let id = id(at) else { return .null }
        let state = try await client.serverState(library, id)
        states[id] = state
        return ["position": state["watched"].isTrue ? 0 : .number(state["position"].double ?? 0), "duration": .number(state["duration"].double ?? 0), "mediaSourceId": state["mediaSourceId"]]
    }

    func mark(_ seen: Bool, _ at: Episode?, season: Int?) async throws -> Watched {
        let wanted: [String] = at == nil && isSeries ? ids.filter { season == nil || $0.key.season == season }.sorted { $0.key < $1.key }.map(\.value) : [id(at)].compactMap { $0 }
        if wanted.isEmpty { throw ApiError(404, "missing") }
        for id in wanted {
            // The place goes as well: near the end it alone would count as watched.
            var patch: JSON = seen ? ["watched": true] : ["position": 0, "duration": 0, "final": true]
            // A season nobody has opened may hold watched ones.
            if !seen, states[id].map({ $0["watched"].isTrue }) ?? true { patch = patch.with("watched", false) }
            let state = try await client.saveServerState(library, id, patch)
            states[id] = state.isObject ? state : patch
        }
        return watched
    }

    var starred: Bool { states[subjectId]?["favorite"].isTrue == true }

    func star(_ wanted: Bool) async throws {
        _ = try await client.saveServerState(library, subjectId, ["favorite": .bool(wanted)])
        states[subjectId] = (states[subjectId] ?? [:]).with("favorite", .bool(wanted))
    }
}

/// A Jellyfin, Emby or Plex title no catalogue knows: everything comes from that server.
struct ServerBackend: TitleBackend {
    let client: Client
    let view: ServerTitle
    let title: TitleRef
    let library: String
    var origin: Origin { Origin(server: ServerItem(library, title.isSeries ? "" : title.id)) }
    var inCatalogue: Bool { false }

    func meta() async throws -> JSON { await view.meta }
    func extras() async throws -> JSON {
        guard let imdb = view.subject["providerIds"]["imdb"].text else { return .null }
        return try await client.extras(TitleRef(title.kind, imdb))
    }
    func watched() async throws -> Watched { await view.watched }
    func positions(_ season: Int?) async throws -> [JSON] { try await view.positions(season) }
    func position(_ at: Episode?) async throws -> JSON { try await view.position(at) }
    func mark(_ watched: Bool, _ at: Episode?, season: Int?) async throws -> Watched { try await view.mark(watched, at, season: season) }
    func starred() async throws -> Bool { await view.starred }
    func star(_ wanted: Bool, name: String, poster: String?) async throws { try await view.star(wanted) }

    func sources(_ at: EpisodeInfo?, name: String) -> [SourceSearch.Question] {
        [{ [client, view, library] in
            guard let id = await view.id(at?.at) else { return .init() }
            return .init(sources: try await client.serverSources(library, id))
        }]
    }

    func keeper(_ at: Episode?, _ source: Source) -> PlayKeeper? { source.item.map { PlayKeeper(client, .item, server: $0) } }
}
