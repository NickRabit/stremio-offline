import Foundation
import Observation

/// One result: a title or a folder, with every copy of it that was found.
public struct SearchHit: Identifiable, Equatable, Sendable {
    let key: String
    public let members: [String]
    /// The copy the card stands for. The one that had the focus stays it, so the card survives a merge.
    public internal(set) var id: String
    public let kind: String
    public let title: String
    public let poster: String?
    /// The year, the episodes and the items of a folder.
    public let captions: [String]

    init?(_ raw: JSON, focused: String?, _ texts: Texts) {
        guard let key = raw["key"].text else { return nil }
        self.key = key
        let members = raw["memberKeys"].items.compactMap(\.text)
        self.members = members
        id = focused.flatMap { members.contains($0) ? $0 : nil } ?? members.first ?? key
        (kind, title, poster) = (raw["kind"].words, raw["title"].words, raw["poster"].text ?? raw["background"].text)
        func some(_ value: JSON, _ key: String) -> String? { value.int.flatMap { $0 > 0 ? texts.count(key, $0) : nil } }
        captions = [raw["year"].words.isEmpty ? nil : raw["year"].words, some(raw["episodeCount"], "tv_global_search_episodes"), some(raw["itemCount"], "tv_global_search_folder_items")].compactMap { $0 }
    }
}

/// One of the places a result can be opened from.
public struct SearchMember: Identifiable, Sendable {
    public let id: String
    public let label: String
    public let note: String
    let raw: JSON

    init(_ raw: JSON, _ texts: Texts) {
        self.raw = raw
        id = raw["memberKey"].words
        let source = raw["sourceLabel"].words, addon = raw["locator"]["kind"].string == "catalog" ? source.components(separatedBy: " · ")[0] : source
        label = texts("tv_global_search_member_label", addon, raw["title"].words)
        var episode = ""
        if let at = Episode(raw) {
            episode = if let end = raw["episodeEnd"].int, end != at.number { texts("tv_global_search_episode_range", at.season, at.number, end) } else { texts("tv_global_search_episode_label", at.season, at.number) }
        }
        note = [episode, raw["conflict"].isTrue ? texts("tv_global_search_conflict") : ""].joinedBy(" · ")
    }

    /// Copies of one catalogue title from several catalogues are one choice, and a series opens as a series, never one of its episodes.
    static func openable(_ raws: [JSON]) -> [JSON] {
        var seen = Set<String>()
        let distinct = raws.filter { one in
            let at = one["locator"]
            return at["kind"].string != "catalog" || seen.insert("\(at["addonKey"].words)|\(at["type"].words)|\(at["id"].words)").inserted
        }
        return distinct.contains { $0["kind"].string == "series" } ? distinct.filter { $0["kind"].string != "episode" } : distinct
    }

    /// The card of the page this copy opens.
    public var card: Card? {
        let at = raw["locator"], name = raw["title"].words, kind = raw["kind"].words
        let way: Way
        switch at["kind"].string {
        case "catalog":
            guard let id = at["id"].text, let type = [at["type"].string, kind].compactMap({ $0 }).first(where: { ["movie", "series"].contains($0) }) else { return nil }
            way = .title(TitleRef(type, id), nil, Origin())
        case "local":
            guard let path = at["key"].text else { return nil }
            way = at["itemKind"].string == "file" ? .file(path) : .folder(Folder(path, trail: [name]))
        case "remote":
            guard let library = at["libraryId"].text, let item = at["itemId"].text else { return nil }
            way = (at["itemType"].text ?? kind) == "folder" ? .shelf(Shelf(["id": .string(library), "name": raw["sourceLabel"]]).inside(item, name)) : .server(ServerItem(library, item))
        default: return nil
        }
        return Card(id: id, kind: kind, name: name, poster: raw["poster"].text, way: way)
    }
}

/// Where a search asks, and how it is narrowed.
public struct SearchScope: Hashable, Sendable {
    public var addon = "", kind = "", catalogue = ""
    public init(addon: String = "", kind: String = "", catalogue: String = "") { (self.addon, self.kind, self.catalogue) = (addon, kind, catalogue) }
    /// Only an addon can narrow a search; a catalogue needs its kind as well.
    public init(_ raw: JSON) {
        addon = raw["addonKey"].words
        if !addon.isEmpty, let kind = raw["type"].text, let id = raw["id"].text { (self.kind, catalogue) = (kind, id) }
    }
    var wire: JSON {
        var made: [String: JSON] = ["addonKey": .string(addon)]
        if !catalogue.isEmpty { (made["catalogType"], made["catalogId"]) = (.string(kind), .string(catalogue)) }
        return .object(made)
    }
}

/// What the search opens with when another page asked for it.
public struct SearchPreset: Equatable, Sendable {
    public var query = ""
    public var scope = SearchScope()
    /// The source area another page asked Search to open on.
    public var area: SearchModel.Area?
    /// A place in a library, "local" or "remote", with its name.
    public var library: JSON = .null
    public var source = ""
    public var title = ""
    public var libraries = false

    public init(query: String = "", area: SearchModel.Area? = nil) { (self.query, self.area) = (query, area) }
    public init(scope: SearchScope, area: SearchModel.Area? = nil) { (self.scope, self.area) = (scope, area) }
    public init(library: JSON?, source: String, title: String, area: SearchModel.Area? = .libraries) {
        (self.library, self.source, self.title, libraries, self.area) = (library ?? .null, source, title, true, area)
    }
}

/// The search in every catalogue and library at once.
@MainActor @Observable
public final class SearchModel {
    public enum Area: CaseIterable, Equatable, Sendable { case all, catalogue, libraries }
    public enum Kind: String, CaseIterable, Sendable { case all, movie, series }
    public struct SourceRow: Identifiable, Equatable, Sendable {
        public let id: String, label: String, state: String
        public let retryable: Bool
    }
    public enum ScopeRow: Hashable, Identifiable, Sendable {
        case header(String, onlyWhenPicked: Bool), option(String, SearchScope, indented: Bool)
        public var id: Self { self }
    }

    public private(set) var committed = ""
    public private(set) var area = Area.all
    public private(set) var kind = Kind.all
    public private(set) var scope = SearchScope()
    public private(set) var library: SearchPreset?
    public private(set) var hits: [SearchHit] = []
    /// Files and folders nobody recognised.
    public private(set) var strangers: [SearchHit] = []
    public private(set) var people: [Extras.Person] = []
    public private(set) var sources: [SourceRow] = []
    public private(set) var recent: [String] = []
    public private(set) var loading = false
    public private(set) var failure: String?
    public private(set) var limited = false
    /// The results on screen still belong to the query before.
    public private(set) var isPrevious = false
    public private(set) var hasMore = false
    public private(set) var focused: String?
    private var searchable: [JSON] = []

    public let texts: Texts
    public let seesCatalogue: Bool
    private let seesPeople: Bool
    private let client: Client
    private let pause: @Sendable (Duration) async throws -> Void
    private let now: @Sendable () -> Double
    private let slot = String(UUID().uuidString.filter { $0 != "-" })

    private var state: String?
    private var savesHistory = true
    private var session: String?
    private var isCurrent = false
    private var generation = 0
    private var revision = 0
    private var moreAsked: Int?
    private var completeSince: Double?
    private var turn = 0
    private var active = true
    private var fresh = true
    private var records = false
    private var failures = 0
    private var restarted = false
    private var touched = false
    private var over = false
    private var running: Task<Void, Never>?
    private var asking: Task<Void, Never>?
    private var peopleFor = ""

    public init(_ client: Client, _ account: Account, _ texts: Texts, preset: SearchPreset? = nil, pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                now: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }) {
        (self.client, seesCatalogue, seesPeople, self.texts, self.pause, self.now) = (client, account.seesCatalogue, account.seesExtras, texts, pause, now)
        area = seesCatalogue ? .all : .libraries
        if let preset { apply(preset) }
    }

    public var areas: [Area] { seesCatalogue ? Area.allCases : [.libraries] }
    public func label(_ area: Area) -> String { texts([.all: "tv_global_search_source_all", .catalogue: "tv_global_search_source_catalog", .libraries: "tv_global_search_source_libraries"][area]!) }
    public func label(_ kind: Kind) -> String { texts([.all: "tv_global_search_kind_all", .movie: "tv_global_search_kind_movies", .series: "tv_global_search_kind_series"][kind]!) }
    public var isSubmitted: Bool { !committed.isEmpty }
    public var hint: String { texts(library == nil ? "tv_global_search_hint" : "tv_global_search_library_hint") }
    public var picksScope: Bool { area != .libraries && library == nil }

    // Asking

    private func apply(_ preset: SearchPreset) {
        if let requested = preset.area ?? (preset.libraries ? .libraries : !preset.scope.addon.isEmpty ? .catalogue : nil) {
            area = seesCatalogue || requested == .libraries ? requested : .libraries
            if area == .catalogue, seesCatalogue, !preset.scope.addon.isEmpty { scope = preset.scope }
        }
        library = !preset.library.isNull && ["local", "remote"].contains(preset.source) ? preset : nil
    }

    public func submit(_ query: String) {
        let query = query.trimmed
        if !query.isEmpty { begin(query, records: true) }
    }

    /// A filter takes along what was typed and not sent yet, so that both are searched at once.
    private func again(_ typed: String) {
        let query = typed.trimmed.isEmpty ? committed : typed.trimmed
        if !query.isEmpty { begin(query, records: query != committed) }
    }

    private func unsent(_ typed: String) -> Bool {
        let query = typed.trimmed
        return !query.isEmpty && query != committed
    }

    public func choose(_ area: Area, typed: String = "") {
        guard area != self.area || library != nil && area != .libraries || unsent(typed) else { return }
        self.area = area
        if area == .libraries { scope = SearchScope() } else { library = nil }
        again(typed)
    }

    public func choose(_ kind: Kind, typed: String = "") {
        guard kind != self.kind || unsent(typed) else { return }
        self.kind = kind
        again(typed)
    }

    public func choose(_ scope: SearchScope, typed: String = "") {
        guard picksScope, scope != self.scope || unsent(typed) else { return }
        self.scope = scope
        again(typed)
    }

    public func leaveLibrary() {
        guard library != nil else { return }
        library = nil
        again("")
    }

    private var body: JSON {
        let asked = library.map { [$0.source] } ?? (area == .libraries ? ["local", "remote"] : area == .catalogue ? ["catalog"] : ["catalog", "local", "remote"])
        var made: [String: JSON] = ["query": .string(committed), "kind": .string(kind.rawValue), "sources": .array(asked.map(JSON.string)), "slotId": .string(slot), "generation": .number(Double(generation))]
        if !scope.addon.isEmpty, asked.contains("catalog") { made["scope"] = scope.wire }
        if let library { made["library"] = library.library }
        return .object(made)
    }

    private func begin(_ query: String, records: Bool) {
        let isOther = query != committed
        (committed, isCurrent, fresh, touched, restarted, failures) = (query, false, true, false, false, 0)
        self.records = records || self.records && !isOther
        (loading, failure, isPrevious, moreAsked, completeSince) = (true, nil, state != nil, nil, nil)
        if isOther { (people, focused) = ([], nil) }
        asking?.cancel()
        findPeople()
        run()
    }

    private func run() {
        running?.cancel()
        turn += 1
        guard active, isSubmitted, !over else { return }
        let mine = turn
        running = Task { [weak self] in
            while !Task.isCancelled, let self, turn == mine, let wait = await step(mine) { do { try await pause(wait) } catch { return } }
        }
    }

    /// Whether asking again may help. A server that has no room for a search says so with a 503.
    private static func passes(_ error: ApiError) -> Bool {
        if ["err.searchSessionLimit", "err.searchCapacityLimit"].contains(error.key) { return false }
        return error.status == 0 ? error.key == "unreachable" : error.status == 408 || error.status >= 500
    }

    /// One question to the server; says how long to wait before the next one, nothing when there is none.
    private func step(_ mine: Int) async -> Duration? {
        do {
            if !isCurrent {
                generation += 1
                let answer = try await client.startSearch(body)
                guard turn == mine else { return nil }
                (session, isCurrent, failures) = (answer["id"].text, true, 0)
                take(answer["snapshot"])
                if records { records = false; note(committed) }
            }
            guard let session else { throw ApiError(500) }
            let answer = try await client.pollSearch(session, after: revision)
            guard turn == mine else { return nil }
            (failures, restarted, failure) = (0, false, nil)
            if answer["changed"].isTrue, answer["snapshot"].isObject {
                take(answer["snapshot"])
                return .zero
            }
            if state == "partial" { return .milliseconds(250) }
            return .seconds(completeSince.map { now() - $0 > 30 } == true ? 10 : 1)
        } catch let error as ApiError {
            guard turn == mine else { return nil }
            if error.status == 410 || error.status == 404 && session != nil {
                // The server forgets a search after a while. It is started again, once.
                (session, isCurrent) = (nil, false)
                if !restarted {
                    (restarted, loading) = (true, true)
                    return .zero
                }
                (loading, failure) = (false, texts("tv_global_search_restart_failed"))
                return nil
            }
            loading = false
            let passes = Self.passes(error)
            if fresh || hits.isEmpty && strangers.isEmpty { failure = texts("detail_row_failed") }
            if !passes, session == nil { failure = texts("tv_global_search_restart_failed") }
            if fresh || !passes { return nil }
            failures += 1
            return .seconds(min(15, 1 << min(failures - 1, 4)))
        } catch { return nil }
    }

    /// The page is on screen, or something covers it.
    public func setActive(_ now: Bool) {
        guard now != active else { return }
        active = now
        if !now { running?.cancel(); turn += 1 } else if isSubmitted, failure == nil || !fresh { run() }
    }

    // What comes

    private func take(_ snapshot: JSON) {
        state = snapshot["state"].words
        completeSince = state == "complete" ? completeSince ?? now() : nil
        let aliases = snapshot["aliases"].items.reduce(into: [String: String]()) { if let old = $1["retired"].text, let new = $1["current"].text, $0[old] == nil { $0[old] = new } }
        let made = snapshot["clusters"].items.compactMap { SearchHit($0, focused: focused, texts) }, other = snapshot["unidentified"].items.compactMap { SearchHit($0, focused: focused, texts) }
        let anchor = Self.keeps(focused, hits + strangers, made + other, aliases)
        // Cards keep their places once somebody has moved among them.
        let settled = fresh || !touched
        (hits, strangers) = (settled ? made : Self.merge(hits, made, aliases), settled ? other : Self.merge(strangers, other, aliases))
        focused = anchor
        sources = snapshot["sources"].items.map { SourceRow(id: $0["id"].words, label: $0["label"].words, state: $0["state"].words, retryable: $0["retryable"].isTrue) }
        (hasMore, limited) = (snapshot["sources"].items.contains { $0["hasMore"].isTrue }, snapshot["limitReached"].isTrue)
        (revision, isPrevious, failure, loading, fresh) = (snapshot["revision"].int ?? 0, false, nil, false, false)
    }

    private static func resolve(_ key: String, _ aliases: [String: String]) -> String {
        var key = key, seen = Set<String>()
        while let next = aliases[key], seen.insert(key).inserted { key = next }
        return key
    }

    /// Old cards stay where they were; new ones follow in the server's order.
    static func merge(_ old: [SearchHit], _ new: [SearchHit], _ aliases: [String: String]) -> [SearchHit] {
        let known = Dictionary(new.map { ($0.key, $0) }, uniquingKeysWith: { $1 })
        var added = Set<String>()
        return (old.map { resolve($0.key, aliases) } + new.map(\.key)).compactMap { key in known[key].flatMap { added.insert(key).inserted ? $0 : nil } }
    }

    /// The card the focus belongs to after the results have changed: the same one, else its nearest neighbour.
    static func keeps(_ focused: String?, _ old: [SearchHit], _ new: [SearchHit], _ aliases: [String: String]) -> String? {
        guard let focused else { return nil }
        if focused.hasPrefix("person:") || new.contains(where: { $0.members.contains(focused) }) { return focused }
        guard let at = old.firstIndex(where: { $0.members.contains(focused) || $0.id == focused }) else { return nil }
        for near in Array(at + 1..<max(at + 1, old.count)) + (0..<at).reversed() {
            let key = resolve(old[near].key, aliases)
            if let now = new.first(where: { $0.key == key }) ?? new.first(where: { !Set($0.members).isDisjoint(with: old[near].members) }) { return now.id }
        }
        return nil
    }

    /// The line over the results; nothing once every source has answered.
    public var status: String? {
        guard isSubmitted, failure == nil || state != nil else { return nil }
        let isPartial = state == nil || state == "partial"
        guard isPartial || sources.contains(where: { $0.retryable || !["ready", "exhausted"].contains($0.state) }) else { return nil }
        if isPartial { return texts.count("tv_global_search_status_loading", max(1, sources.count { ["queued", "loading", "indexing"].contains($0.state) })) }
        let lost = sources.count { ["failed", "timedOut", "unavailable"].contains($0.state) }
        return lost > 0 ? texts.count("search_all_status_failed", lost) : texts("tv_global_search_status_done")
    }

    public func words(for state: String) -> String {
        let known = ["queued", "loading", "ready", "exhausted", "stalled", "failed", "indexing"]
        return texts("tv_global_search_state_" + (known.contains(state) ? state : state == "timedOut" ? "timed_out" : "unavailable"))
    }

    /// What stands in place of the results.
    public var message: String? {
        guard isSubmitted, people.isEmpty else { return nil }
        if let failure { return failure }
        if state == nil { return texts("tv_global_search_state_loading") }
        guard hits.isEmpty, strangers.isEmpty, state != "partial", !loading else { return nil }
        return texts(limited ? "tv_global_search_limit_reached" : "tv_global_search_empty")
    }

    // Going through the results

    /// The focus came to a card; near the end more results are asked for, once for each state of the results.
    public func reached(_ id: String, columns: Int = 5) {
        (focused, touched) = (id, true)
        guard hasMore, isCurrent, let session, moreAsked != revision, let at = hits.firstIndex(where: { $0.id == id }), at >= hits.count - columns else { return }
        moreAsked = revision
        ask { try await $0.moreSearch(session) }
    }

    public func retry(_ source: String) {
        guard isCurrent, let session else { return }
        ask { try await $0.retrySearch(session, source: source) }
    }

    /// Asks the running search for more. A failure leaves the results as they are.
    private func ask(_ what: @escaping (Client) async throws -> Void) {
        let mine = turn
        asking = Task { [weak self] in
            var attempt = 0
            while let self, !Task.isCancelled, self.active, self.turn == mine, self.isCurrent, self.session != nil {
                do {
                    try await what(self.client)
                    break
                } catch is CancellationError {
                    return
                } catch let error as ApiError {
                    if error.status == 410 || error.status == 404 && self.session != nil { break }
                    if !Self.passes(error) { break }
                    self.moreAsked = nil
                    do { try await self.pause(.seconds(min(15, 1 << min(attempt, 4)))) } catch { return }
                    attempt += 1
                } catch {
                    break
                }
            }
            guard let self, !Task.isCancelled, self.active, self.turn == mine else { return }
            self.run()
        }
    }

    public func members(of hit: SearchHit, from: Int = 0) async throws -> JSON {
        guard let session else { throw ApiError(500) }
        do { return try await client.searchMembers(session, hit.id, from: from) } catch let error as ApiError {
            if [404, 410].contains(error.status), session == self.session { (self.session, isCurrent) = (nil, false); run() }
            throw error
        }
    }

    /// The page behind a card, when there is only one thing it can mean.
    public func open(_ hit: SearchHit) async -> Card? {
        focused = hit.id
        guard let page = try? await members(of: hit) else { return nil }
        if let title = Self.canonical(page) { return title }
        let choices = SearchMember.openable(page["members"].items)
        return choices.count == 1 && (page["nextFrom"].isNull || hit.kind == "series") ? SearchMember(choices[0], texts).card : nil
    }

    /// The title page all the copies belong to.
    static func canonical(_ page: JSON) -> Card? {
        let said = page["canonical"]
        return TitleRef(said).map { Card(id: $0.id, kind: $0.kind, name: said["name"].words, poster: said["poster"].text, way: .title($0, nil, Origin())) }
    }

    // People

    private func findPeople() {
        guard seesPeople, area != .libraries, committed.count >= 2 else { (people, peopleFor) = ([], ""); return }
        let query = committed
        guard peopleFor != query else { return }
        peopleFor = query
        Task {
            let found = (try? await client.people(named: query)) ?? .null
            guard peopleFor == query else { return }
            people = found["people"].items.compactMap { one in
                guard let name = one["name"].text, !one["id"].words.isEmpty else { return nil }
                return Extras.Person(id: "person:" + one["id"].words, known: one["id"].words, name: name, photo: one["photo"].text,
                                     under: [texts(one["knownFor"].string == "crew" ? "person_crew" : "person_acting"), one["knownTitles"].items.compactMap(\.text).first ?? ""].joinedBy(" · "))
            }
        }
    }

    // Recent searches

    public func readRecent() async { if let answer = try? await client.searchState() { take(history: answer) } }

    private func take(history: JSON) {
        recent = history["recent"].items.compactMap { $0["query"].text }
        savesHistory = history["saveHistory"].bool != false
    }

    private func note(_ query: String) {
        Task {
            if savesHistory { try? await client.recordSearch(query) }
            await readRecent()
        }
    }

    public func forget(_ query: String) async {
        recent.removeAll { $0 == query }
        if let answer = try? await client.forgetSearch(query) { take(history: answer) } else { await readRecent() }
    }

    // The scope

    public func readSearchable() async {
        if seesCatalogue, searchable.isEmpty, let found = try? await client.searchable() { searchable = found }
    }

    private func named(_ one: JSON) -> String {
        let kind = one["type"].words
        return "\(one["name"].text ?? one["id"].words) (\(["movie", "series"].contains(kind) ? texts("catalog_type_" + kind) : kind))"
    }

    public var scopeLabel: String {
        if scope.addon.isEmpty { return texts("tv_global_search_all_addons") }
        let own = searchable.filter { $0["addonKey"].string == scope.addon }, addon = own.first?["addonName"].text ?? scope.addon
        if scope.catalogue.isEmpty { return addon }
        return addon + " · " + (own.first { $0["type"].string == scope.kind && $0["id"].string == scope.catalogue }.map(named) ?? scope.catalogue)
    }

    public var scopeRows: [ScopeRow] {
        var order: [String] = [], groups: [String: [JSON]] = [:]
        for one in searchable {
            let key = one["addonKey"].words
            if groups[key] == nil { order.append(key) }
            groups[key, default: []].append(one)
        }
        return [.option(texts("catalog_all_addons"), SearchScope(), indented: false)] + order.flatMap { key -> [ScopeRow] in
            let own = groups[key]!, quiet = own[0]["globalSearch"].bool == false, mark = quiet ? " ·" : ""
            return [.header((own[0]["addonName"].text ?? key) + mark, onlyWhenPicked: quiet), .option(texts("catalog_all_catalogs") + mark, SearchScope(addon: key), indented: true)]
                + own.map { .option(named($0) + mark, SearchScope(addon: key, kind: $0["type"].words, catalogue: $0["id"].words), indented: true) }
        }
    }

    // Leaving

    /// Back to how the page opens from the rail; the recent searches stay.
    public func reset() {
        drop()
        (committed, area, kind, scope, library) = ("", seesCatalogue ? .all : .libraries, .all, SearchScope(), nil)
        (hits, strangers, people, sources, peopleFor, focused) = ([], [], [], [], "", nil)
        (loading, failure, limited, isPrevious, hasMore, records) = (false, nil, false, false, false, false)
    }

    public func leave() { over = true; drop() }

    private func drop() {
        running?.cancel()
        asking?.cancel()
        turn += 1
        if let session { Task { [client] in try? await client.endSearch(session) } }
        (session, isCurrent, state, revision, moreAsked) = (nil, false, nil, 0, nil)
    }
}

/// The copies of one result to choose from.
@MainActor @Observable
public final class MembersModel: Identifiable {
    public let title: String
    public private(set) var choices: [SearchMember] = []
    public private(set) var canonical: Card?
    public private(set) var loading = false
    public private(set) var failed = false
    public private(set) var hasMore = false
    private var raws: [JSON] = []
    private var next = 0
    private let hit: SearchHit
    private let search: SearchModel

    public init(_ search: SearchModel, _ hit: SearchHit) { (self.search, self.hit, title) = (search, hit, search.texts("tv_global_search_chooser_title", hit.title)) }

    public func load() async {
        guard !loading else { return }
        (loading, failed) = (true, false)
        defer { loading = false }
        do {
            let page = try await search.members(of: hit, from: next)
            raws += page["members"].items
            choices = SearchMember.openable(raws).map { SearchMember($0, search.texts) }
            canonical = SearchModel.canonical(page)
            (hasMore, next) = (page["nextFrom"].int != nil, page["nextFrom"].int ?? next)
        } catch { failed = true }
    }
}
