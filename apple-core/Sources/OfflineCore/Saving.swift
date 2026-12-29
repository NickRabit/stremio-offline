import Foundation
import Observation

/// What is to be saved to the library.
struct SaveSubject {
    /// One film or episode of a media server, with the versions it has.
    struct Copy {
        let item: JSON
        /// The series an episode belongs to.
        let series: JSON
        /// Nothing until they are read.
        var versions: [JSON]?
    }
    struct Server {
        let library: String
        /// Such as "Jellyfin / Films".
        let provider: String
        let name: String
        let series: String
    }

    let title: TitleRef
    let name: String
    var poster: String?
    var background: String?
    var year: Int?
    var videos: [JSON] = []
    /// The episode Play is about, as the catalogue describes it, and the line that names it.
    var episode: JSON?
    var line = ""
    /// The source Play would start, when it can be saved.
    var source: Source?
    /// A title that lives on a media server only.
    var server: Server?
    var copy: Copy?
}

/// To library: which episodes, by what rule and where to.
@MainActor @Observable
final class SavingModel: ChoiceModel {
    enum Step { case one, place, versions, scope, seasons, settings, origin, rules, library, skipped }
    enum Scope: String { case episode, season, from, all }
    struct Done { let text: String; var good = true; var source: String? }

    private(set) var at: Step
    private(set) var opening: String?
    private let subject: SaveSubject
    private let client: Client
    private let texts: Texts
    private let account: Preferences
    private let done: (Done?) -> Void
    private let closed: () -> Void
    private let busyChanged: (Bool) -> Void
    private var kind: String { subject.title.kind }

    // What the server knows
    private var libraries: [JSON]?
    private var addons: [JSON] = []
    private var firstAddon: String?
    private var rules: [Rule] = []
    private var rulesRead = false
    private var ruleId: String?

    // What was chosen
    private var picked: String?
    private var scope: Scope?
    private var season: Int?
    private var specials = false
    private var back_: [Step] = []

    // The episodes as the server prepared them
    private var prepared: JSON = .null
    private var preparing = false
    private var prepareFailure: String?
    private var preparation: Task<Void, Never>?
    /// The catalogue's version of a series that lives on a media server.
    private var catalogue: (videos: [JSON], media: JSON)?
    private var usesCatalogue = false
    private var seeking = false
    private var sourceFailure: String?

    // Saving
    private(set) var busy = false
    private var added = 0
    private var total = 0
    private var failure: String?
    /// The exact source waiting for its library.
    private var pending: Source?
    private var copy: SaveSubject.Copy?
    private var version: JSON?

    init(_ client: Client, _ subject: SaveSubject, _ account: Preferences, _ texts: Texts, done: @escaping (Done?) -> Void, closed: @escaping () -> Void = {}, busyChanged: @escaping (Bool) -> Void = { _ in }) {
        (self.client, self.subject, self.account, self.texts, self.done, self.closed, self.busyChanged) = (client, subject, account, texts, done, closed, busyChanged)
        at = subject.title.isSeries ? .scope : subject.server == nil ? .one : .place
        opening = "source"
        copy = subject.title.isSeries ? nil : subject.copy
        if !subject.videos.isEmpty { catalogue = (subject.videos, Self.media(subject)) }
        usesCatalogue = subject.server == nil
    }

    var step: String { "\(at)" }

    var title: String {
        switch at {
        case .one: texts(kind == "movie" ? "bulk_title_movie" : "bulk_title_episode")
        case .place: texts("save_to_library")
        case .versions: texts("media_server_versions")
        case .scope: texts("tv_download_which_episodes")
        case .seasons: texts("tv_series_bulk_seasons_title")
        case .settings: texts("tv_download_settings")
        case .origin: texts("series_bulk_source")
        case .rules: texts("rules_title")
        case .library: texts("nav_library")
        case .skipped: texts("tv_series_bulk_skipped_row", skipped.count)
        }
    }

    private func go(_ next: Step, from row: String? = nil) {
        back_.append(at)
        came.append(row)
        let first: String? = switch next {
        case .one: "source"
        case .rules: rules.first.map { "rule:" + $0.id }
        default: nil
        }
        (at, opening, failure) = (next, first, nil)
    }
    private func root(_ next: Step) {
        back_.removeAll()
        came.removeAll()
        let first = next == .one ? "source" : nil
        (at, opening, failure) = (next, first, nil)
    }
    /// The rows the steps were left from, which get the focus on the way back.
    private var came: [String?] = []

    func back() -> Bool {
        if busy { return true }
        guard let before = back_.popLast() else { return false }
        (at, opening) = (before, came.popLast() ?? nil)
        return true
    }

    // Reading

    func load() async {
        async let places = client.libraries()
        async let every = client.addons()
        async let profiles = client.sourceProfiles()
        async let own = asked()
        if copy != nil { await readCopy() }
        libraries = try? await places
        addons = (try? await every) ?? []
        rules = ((try? await profiles) ?? []).compactMap(Rule.init)
        firstAddon = await own
        if ruleId == nil { ruleId = Rule.preferred(rules, account.raw["downloadSourceProfile"].text) }
        rulesRead = true
        prepare()
    }

    /// The first addon that would be asked for the title: its settings say where its files belong.
    private func asked() async -> String? {
        let first = catalogue?.videos.filter { ($0["season"].int ?? 0) >= 1 && $0["episode"].int != nil && $0["id"].text != nil }.min { Episode($0)! < Episode($1)! }
        guard usesCatalogue, let id = kind == "movie" ? subject.title.id : (subject.episode ?? first)?["id"].text else { return nil }
        return (try? await client.addonsWith(kind, id))?.first?["key"].text
    }

    private var places: [Destination] { Destination.all(libraries ?? [], for: kind) }
    private var rule: Rule? { rules.first { $0.id == ruleId } }
    private var preferred: String? { Destination.preferred(places, for: kind, addon: addons.first { $0["key"].text != nil && $0["key"].text == firstAddon } ?? .null) }
    private var target: String? { places.first { $0.id == picked }?.id ?? (usesCatalogue ? preferred : nil) }
    private var targetName: String { places.first { $0.id == target }?.name ?? prepared["target"]["libraryName"].text ?? texts("save_target_default_library") }

    private func prepare() {
        guard kind == "series" else { return }
        preparation?.cancel()
        (prepared, prepareFailure) = (.null, nil)
        guard let rule else { preparing = false; return }
        preparing = true
        var body: [String: JSON] = ["scope": "series", "specials": true, "title": .string(subject.name), "selection": rule.selection]
        if let target { body["target"] = ["libraryId": .string(target)] }
        if usesCatalogue, let catalogue { body["origin"] = ["kind": "catalogue", "media": catalogue.media, "episodes": .array(catalogue.videos.compactMap(Self.episode))] } else if let server = subject.server { body["origin"] = Self.remote(server) }
        preparation = Task {
            do {
                let answer = try await client.prepareDownloads(.object(body))
                if Task.isCancelled { return }
                prepared = answer
                if season == nil { season = subject.episode?["season"].int.flatMap { $0 >= 1 ? $0 : nil } ?? seasons.first }
            } catch {
                if Task.isCancelled { return }
                prepareFailure = texts.why(error)
            }
            preparing = false
        }
    }

    /// How the catalogue's title is described with a download.
    private static func media(_ subject: SaveSubject) -> JSON {
        JSON.made(["id": .string(subject.title.id), "metaType": .string(subject.title.kind)]).adding(["poster": subject.poster, "background": subject.background])
    }
    private static func remote(_ server: SaveSubject.Server) -> JSON { ["kind": "remote", "libraryId": .string(server.library), "seriesItemId": .string(server.series)] }
    private static func episode(_ video: JSON) -> JSON? {
        guard let id = video["id"].text else { return nil }
        return JSON.made(["id": .string(id)]).adding(["title": video["title"].text ?? video["name"].text, "released": video["released"].text]).adding(numbers: ["season": video["season"].int, "episode": video["episode"].int])
    }

    // The episodes

    private var episodes: [JSON] { prepared["episodes"].items }
    private var seasons: [Int] { Array(Set(episodes.compactMap { $0["season"].int }.filter { $0 >= 1 })).sorted() }

    private func within(_ scope: Scope?, season: Int?) -> [JSON] {
        let ordered = episodes.sorted { ($0["season"].int ?? .max, $0["episode"].int ?? .max) < ($1["season"].int ?? .max, $1["episode"].int ?? .max) }
        switch scope {
        case nil: return []
        case .episode: return ordered.filter { $0["id"].text != nil && $0["id"] == subject.episode?["id"] }
        case .season: return ordered.filter { $0["season"].int != nil && $0["season"].int == season }
        case .from:
            guard let start = subject.episode.flatMap(Episode.init) else { return [] }
            return ordered.filter { one in Episode(one).map { $0.season >= 1 && $0 >= start } ?? false }
        case .all: return ordered.filter { one in Episode(one).map { $0.season >= 1 || specials && $0.season == 0 } ?? false }
        }
    }

    private func ready(_ scope: Scope, season: Int? = nil) -> Int { within(scope, season: season).count { $0["status"].string == "ready" } }
    private var chosen: [JSON] { within(scope, season: season) }
    private var skipped: [JSON] { chosen.filter { $0["status"].string != "ready" } }

    private var summary: String {
        if rulesRead, rule == nil || prepareFailure != nil { return texts("series_bulk_nothing") }
        if preparing || prepared.isNull { return texts("series_bulk_preparing") }
        let all = chosen
        func some(_ states: [String]) -> Int { all.count { states.contains($0["status"].words) } }
        let ready = some(["ready"])
        if ready == 0 { return texts("series_bulk_nothing") }
        return [texts.count("series_bulk_ready", ready)].joined() + [("series_bulk_in_target", ["inTarget"]), ("series_bulk_queued", ["queued"]), ("series_bulk_unreleased", ["unreleased"]), ("series_bulk_unnumbered", ["unnumbered", "invalid"])]
            .map { key, states in (key, some(states)) }.filter { $0.1 > 0 }.map { " · " + texts($0.0, $0.1) }.joined()
    }

    // The rows

    var rows: [ChoiceRow] {
        switch at {
        case .one: return oneRows
        case .place: return placeRows
        case .versions:
            return zip(versions, versionNames).map { one, name in .option("version:" + one["sourceId"].words, name, on: one == version) { self.version = one; self.go(.place) } }
        case .scope: return scopeRows
        case .seasons:
            return seasons.isEmpty ? [.says(texts(preparing ? "series_bulk_preparing" : "series_bulk_nothing"), .quiet)]
                : seasons.map { one in .option("season:\(one)", texts("episodes_season_number", one) + " · \(ready(.season, season: one))") { (self.season, self.scope) = (one, .season); self.go(.settings) } }
        case .settings: return settingRows
        case .origin: return originRows
        case .rules: return Rule.rows(rules, ruleId, texts) { self.ruleId = $0; self.prepare(); _ = self.back() }
        case .library: return Destination.rows(places, target ?? preferred, texts) { id in
                self.picked = id
                if self.kind == "series" { self.prepare() }
            }
        case .skipped:
            return skipped.enumerated().map { order, one in
                let why = ["inTarget": "in_target", "queued": "queued", "unreleased": "unreleased"][one["status"].words] ?? "unnumbered"
                return .option("skipped:\(order)", [Labels.code(one["season"].int, one["episode"].int), one["title"].words, texts("series_bulk_reason_" + why)].joinedBy(" · ")) {}
            }
        }
    }

    private var ruleRows: [ChoiceRow] {
        rules.isEmpty && rulesRead ? [.says(texts("rules_unavailable"))] : Rule.rows(rules, ruleId, texts) { self.ruleId = $0 }
    }

    /// One film or episode of the catalogue: the chosen source, or a rule that finds one.
    private var oneRows: [ChoiceRow] {
        var rows: [ChoiceRow] = []
        if let source = subject.source { rows.append(.option("source", texts("rules_selected_source"), under: source.caption(texts)) { self.take(source) }) }
        rows += ruleRows
        rows.append(.setting("library", texts("nav_library"), targetName) { self.go(.library, from: "library") })
        rows.append(.button("add", texts(busy ? "save_adding" : "bulk_add"), enabled: rule != nil) { self.addOne() })
        return rows + wrong
    }

    private var wrong: [ChoiceRow] { [failure, at == .settings ? prepareFailure : nil, at == .settings ? sourceFailure : nil].compactMap { $0 }.map { .says($0, .wrong) } }

    private var scopeRows: [ChoiceRow] {
        let wait = preparing || !rulesRead ? texts("series_bulk_preparing") : "", counts = !prepared.isNull && !preparing
        func row(_ scope: Scope, _ name: String, season: Int? = nil) -> ChoiceRow {
            .option(scope.rawValue, counts ? "\(name) · \(ready(scope, season: season))" : name, under: wait) {
                self.scope = scope
                if scope == .season { self.season = season }
                self.go(.settings, from: scope.rawValue)
            }
        }
        var rows: [ChoiceRow] = []
        if subject.server == nil, let episode = subject.episode {
            rows.append(subject.source == nil ? row(.episode, texts("tv_download_this_episode")) : .option("this", texts("series_bulk_this_source"), under: subject.line) { self.root(.one) })
            rows += [row(.season, texts("tv_download_this_season", episode["season"].int ?? 0), season: episode["season"].int), row(.from, texts("tv_download_from_episode")), row(.all, texts("tv_download_all_episodes"))]
        } else {
            if subject.copy != nil { rows.append(.option("this", texts("tv_download_this_episode"), under: subject.line) { Task { await self.takeCopy() } }) }
            let every = counts ? " · \(ready(.all))" : ""
            rows.append(.option("season", texts("tv_series_bulk_season_picker") + every, under: wait) { self.go(.seasons, from: "season") })
            rows.append(.option("all", texts("series_bulk_whole_series") + every, under: wait) { self.scope = .all; self.go(.settings, from: "all") })
        }
        if episodes.contains(where: { $0["season"].int == 0 }) {
            rows.append(.option("specials", texts("episodes_specials") + (counts ? " · \(ready(.season, season: 0))" : ""), under: wait, on: specials) { self.specials.toggle() })
        }
        return rows + wrong
    }

    private var originName: String { texts("series_bulk_from_library", subject.server?.provider ?? "", subject.server?.name ?? "") }

    private var settingRows: [ChoiceRow] {
        var rows: [ChoiceRow] = [.says(summary, .loud), .says(texts("series_bulk_sources_later"), .quiet)]
        let complete = prepared["listing"]["complete"].isTrue, ready = chosen.count { $0["status"].string == "ready" }
        if !prepared.isNull && !complete {
            rows.append(.says(texts("series_bulk_incomplete"), .wrong))
            rows.append(.option("retry", texts("tv_try_again")) { self.prepare() })
        }
        if subject.server != nil, prepared["series"]["catalogueId"].text != nil || usesCatalogue { rows.append(.setting("origin", texts("series_bulk_source"), usesCatalogue ? texts("series_bulk_from_catalogue") : originName) { self.go(.origin, from: "origin") }) }
        if rules.isEmpty { if rulesRead { rows.append(.says(texts("rules_unavailable"))) } } else { rows.append(.setting("rules", texts("rules_title"), rule?.name(texts) ?? "") { self.go(.rules, from: "rules") }) }
        rows.append(.setting("library", texts("nav_library"), targetName) { self.go(.library, from: "library") })
        if !skipped.isEmpty { rows.append(.option("skipped", texts("tv_series_bulk_skipped_row", skipped.count)) { self.go(.skipped, from: "skipped") }) }
        rows.append(.button("add", busy ? texts("series_bulk_adding", added, total) : texts.count("series_bulk_add", ready), enabled: busy || complete && ready > 0 && !preparing) { self.addAll() })
        return rows + wrong
    }

    private var originRows: [ChoiceRow] {
        [.option("own", originName, under: texts("series_bulk_from_library_hint"), on: !usesCatalogue) { self.usesCatalogue = false; self.sourceFailure = nil; self.prepare(); _ = self.back() },
         .option("catalogue", texts("series_bulk_from_catalogue"), under: texts(seeking ? "series_bulk_preparing" : "series_bulk_from_catalogue_hint"), on: usesCatalogue) { self.askCatalogue() }]
            + (sourceFailure.map { [.says($0, .wrong)] } ?? [])
    }

    private func askCatalogue() {
        guard !seeking, let id = usesCatalogue ? "" : prepared["series"]["catalogueId"].text else { return }
        if usesCatalogue || catalogue != nil { usesCatalogue = true; prepare(); _ = back(); return }
        (seeking, sourceFailure) = (true, nil)
        Task {
            defer { seeking = false }
            do {
                let meta = try await client.meta(TitleRef("series", id))
                catalogue = (meta["videos"].items, JSON.made(["id": .string(meta["id"].text ?? id), "metaType": "series"]).adding(["poster": meta["poster"].text, "background": meta["background"].text ?? meta["poster"].text]))
                usesCatalogue = true
                firstAddon = await asked()
                prepare()
                if at == .origin { _ = back() }
            } catch { sourceFailure = texts.why(error) }
        }
    }

    // Saving

    private func send(reporting: Bool = false, _ work: @escaping () async throws -> Done) {
        guard !busy else { return }
        (busy, failure) = (true, nil)
        busyChanged(true)
        if reporting { closed() }
        Task {
            do {
                let said = try await work()
                busy = false
                busyChanged(false)
                done(said)
            } catch {
                busy = false
                busyChanged(false)
                let why = texts.why(error) + (added > 0 ? " " + texts.count("series_bulk_partly_added", added) : "")
                if reporting { done(Done(text: why, good: false)) }
                else { failure = why }
            }
        }
    }

    private func told(_ added: Int, _ skipped: Int) -> Done { Done(text: texts.count("episodes_bulk_added", added) + (skipped > 0 ? " " + texts.count("episodes_bulk_skipped", skipped) : "")) }

    private func body(_ episodes: [JSON], _ rule: Rule, _ media: JSON) -> JSON {
        JSON.made(["title": .string(prepared["series"]["title"].text ?? subject.name), "type": .string(kind), "episodes": .array(episodes), "selection": rule.selection, "media": media])
            .adding("target", target.map { ["libraryId": .string($0)] })
    }

    private func addOne() {
        guard let rule else { return }
        let one: JSON? = kind == "movie" ? ["id": .string(subject.title.id), "title": .string(subject.name)] : subject.episode.flatMap(Self.episode)
        guard let one else { return }
        let body = body([one], rule, catalogue?.media ?? Self.media(subject))
        send { let answer = try await self.client.download(many: body); return self.told(answer["added"].int ?? 0, answer["skipped"].int ?? 0) }
    }

    private func addAll() {
        let ready = chosen.filter { $0["status"].string == "ready" }
        guard let rule, !ready.isEmpty, !busy else { return }
        let own = usesCatalogue ? nil : subject.server
        let media = own.map { ["id": .string($0.series), "metaType": "series"] as JSON } ?? catalogue?.media ?? .null
        let bodies = stride(from: 0, to: ready.count, by: 500).map { start in
            body(ready[start..<min(start + 500, ready.count)].map { one in
                Self.episode(one)!.with("released", .null).pruned.adding("remoteItemId", own == nil ? nil : one["remoteItemId"].text.map(JSON.string))
            }, rule, media).adding("origin", own.map(Self.remote))
        }
        (added, total) = (0, ready.count)
        send {
            var skipped = 0
            for body in bodies {
                let answer = try await self.client.download(many: body)
                self.added += answer["added"].int ?? 0
                skipped += answer["skipped"].int ?? 0
            }
            return self.told(self.added, skipped)
        }
    }

    // One exact source

    /// Saves the chosen source. Where it goes is asked only when there is a choice.
    private func take(_ source: Source) {
        guard !busy else { return }
        pending = source
        if libraries != nil { route(source); return }
        Task {
            libraries = try? await client.libraries()
            guard pending?.id == source.id else { return }
            route(source)
        }
    }

    private func route(_ source: Source) {
        let all = places
        if source.kind == .server {
            guard libraries != nil, !all.isEmpty else { return refuseNoLibrary() }
            if all.contains(where: { $0.id == Self.home(source.raw) }) { return post(source, nil) }
        } else {
            if libraries != nil, all.isEmpty { return refuseNoLibrary() }
            if all.count < 2 { return post(source, all.first?.id) }
        }
        go(.place)
        opening = "library:" + (placeChoice ?? "")
    }

    private func refuseNoLibrary() {
        closed()
        done(Done(text: texts("tv_no_library_to_save"), good: false))
    }

    private func post(_ source: Source, _ library: String?) {
        var media: [String: JSON] = ["kind": .string(kind == "series" ? "episode" : "movie"), "title": .string(subject.name)]
        if kind == "movie" { media["year"] = subject.year.map { .number(Double($0)) } }
        let whole = JSON.object(media).adding(["id": subject.title.id, "metaType": kind, "poster": subject.poster, "background": subject.background])
            .adding(["episodeTitle": subject.episode.flatMap { $0["title"].text ?? $0["name"].text }]).adding(numbers: ["season": subject.episode?["season"].int, "episode": subject.episode?["episode"].int])
        let body = JSON.made(["title": .string([subject.name, subject.line].joinedBy(" · ")), "sourceId": .string(source.id), "media": whole]).adding("target", library.map { ["libraryId": .string($0)] })
        send(reporting: true) { try await self.queue(body, source.id) }
    }

    private func queue(_ body: JSON, _ source: String) async throws -> Done {
        let job = try await client.download(body)
        return Done(text: texts(job["status"].string == "waiting" ? "downloads_waiting_debrid" : "save_queued"), source: source)
    }

    // A copy from a media server

    /// The library the server itself would save a source to.
    static func home(_ source: JSON) -> String? { source["downloadTarget"]["libraryId"].text ?? source["downloadLibraryId"].text }
    static func canSave(_ raw: JSON, debrid: Bool = false) -> Bool {
        if raw["remoteItem"].isObject { return raw["playable"].isTrue && raw["capabilities"]["downloadToLibrary"].isTrue }
        return !["library", Online.kind].contains(raw["kind"].string) && (raw["playable"].isTrue || debrid && raw["kind"].string == "torrent")
    }
    static func canSave(_ source: Source?, from library: String, series: Bool) -> Bool {
        if series { return true }
        guard let source, source.kind == .server, source.raw["remoteItem"]["libraryId"].string == library else { return false }
        return canSave(source.raw)
    }
    static func nativeVersions(_ source: Source?, from library: String) -> [JSON] {
        guard let source, source.kind == .server, source.raw["remoteItem"]["libraryId"].string == library, canSave(source.raw) else { return [] }
        return [source.raw]
    }
    private var versions: [JSON] { (copy?.versions ?? []).filter { Self.canSave($0) } }

    private var versionNames: [String] {
        let plain = versions.map { [$0["name"].text ?? $0["title"].text ?? texts("tv_version"), Labels.size(Words.size($0), texts)].joinedBy(" · ") }
        return plain.enumerated().map { at, name in plain.count { $0 == name } > 1 ? texts("media_server_version_number", at + 1) : name }
    }

    private var placeChoice: String? {
        if let version { return places.first { $0.id == Self.home(version) }?.id ?? places.first?.id }
        return Destination.preferred(places, for: kind, addon: addons.first { $0["key"].text != nil && $0["key"].text == pending?.addonKey } ?? .null)
    }

    private var placeRows: [ChoiceRow] {
        if copy != nil {
            if copy?.versions == nil || libraries == nil && !rulesRead { return [.says(failure ?? texts("series_bulk_preparing"), failure == nil ? .quiet : .wrong)] }
            if versions.isEmpty { return [.option("none", texts("media_server_download_disabled")) { self.done(nil) }] }
            if places.isEmpty { return [.option("none", texts("save_target_no_library")) { self.done(nil) }] }
        }
        return places.map { one in .option("library:" + one.id, one.name, on: one.id == placeChoice) { self.save(to: one.id) } } + wrong
    }

    private func readCopy() async {
        guard var copy else { return }
        if copy.versions == nil {
            guard let server = subject.server else { return }
            do { copy.versions = try await client.serverSources(server.library, copy.item["id"].words) } catch { failure = texts.why(error); return }
        }
        self.copy = copy
        version = versions.first { $0["sourceId"].string == subject.source?.id } ?? versions.max { (Words.size($0) ?? -1) < (Words.size($1) ?? -1) }
        if versions.count > 1, at == .place { (at, opening) = (.versions, versions.first.map { "version:" + $0["sourceId"].words }) }
    }

    private func takeCopy() async {
        copy = subject.copy
        root(.place)
        await readCopy()
    }

    private func save(to library: String) {
        guard let copy, let version else { return pending.map { post($0, library) } ?? () }
        let media = Self.media(copy), at = copy.item["type"].string == "episode"
        let title = at ? "\(media["title"].words) · S\(media["season"].int ?? 0) · E\(media["episode"].int ?? 0)" : media["title"].words
        let body = JSON.made(["title": .string(title), "sourceId": version["sourceId"], "media": media]).adding("target", library == Self.home(version) ? nil : ["libraryId": .string(library)])
        send { try await self.queue(body, version["sourceId"].words) }
    }

    /// What a copied film or episode is, with the catalogue's id only when its server is sure of it.
    static func media(_ copy: SaveSubject.Copy) -> JSON {
        let item = copy.item, isEpisode = item["type"].string == "episode", known = isEpisode ? copy.series : item, sure = !item["providerIdsMatched"].isTrue && !known["providerIdsMatched"].isTrue
        var id: String?
        if sure { if let imdb = known["providerIds"]["imdb"].text, imdb.match(#"^tt\d+$"#) != nil { id = imdb } else if known["providerIds"]["tmdb"].words.match(#"^\d+$"#) != nil { id = "tmdb:" + known["providerIds"]["tmdb"].words } }
        let ids = ["id": id, "metaType": id == nil ? nil : isEpisode ? "series" : "movie"]
        if !isEpisode { return JSON.made(["kind": "movie", "title": item["name"]]).adding(ids).adding(numbers: ["year": item["year"].int]) }
        return JSON.made(["kind": "episode", "title": .string(copy.series["name"].text ?? item["seriesName"].text ?? item["name"].words), "episodeTitle": item["name"]]).adding(ids).adding(numbers: ["season": item["season"].int, "episode": item["episode"].int])
    }
}

extension JSON {
    /// Lets a literal be gone on with.
    static func made(_ value: JSON) -> JSON { value }
    func adding(_ key: String, _ value: JSON?) -> JSON { value.map { with(key, $0) } ?? self }
    /// Adds the texts that are there.
    func adding(_ some: [String: String?]) -> JSON { some.reduce(self) { made, one in made.adding(one.key, one.value.flatMap { $0.isEmpty ? nil : .string($0) }) } }
    func adding(numbers some: [String: Int?]) -> JSON { some.reduce(self) { made, one in made.adding(one.key, one.value.map { .number(Double($0)) }) } }
    /// Without the fields that hold nothing.
    var pruned: JSON { fields.map { .object($0.filter { !$0.value.isNull }) } ?? self }
}
