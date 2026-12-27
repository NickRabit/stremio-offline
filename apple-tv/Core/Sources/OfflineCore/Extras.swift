import Foundation
import Observation

/// What stands around a title: scores, people, videos and related titles.
public struct Extras: Equatable, Sendable {
    public enum Tone: Sendable { case age, gold, tmdb, fresh, rotten, good, mixed, bad, dots }
    public struct Pill: Hashable, Sendable {
        public let tone: Tone
        public let name: String
        public let value: String
    }
    public struct Person: Identifiable, Hashable, Sendable {
        public let id: String
        /// The person's own id, for a page about them.
        public let known: String?
        public let name: String
        public let photo: String?
        public let under: String

        public init(id: String, known: String?, name: String, photo: String?, under: String) { (self.id, self.known, self.name, self.photo, self.under) = (id, known, name, photo, under) }

        public var initials: String {
            let words = name.split(separator: " ")
            return ((words.first?.prefix(1) ?? "") + (words.count > 1 ? words.last!.prefix(1) : "")).uppercased()
        }
    }
    public struct Video: Identifiable, Equatable, Sendable {
        public let id: String
        public let key: String
        public let name: String
        public let kind: String
        public let thumbnail: String?

        public var link: URL? {
            guard !key.trimmed.isEmpty else { return nil }
            return URL(string: "youtube://www.youtube.com/watch?v=\(key)")
        }

        public func kindName(_ texts: Texts) -> String {
            switch kind {
            case "trailer": return texts("detail_video_trailer")
            case "teaser": return texts("detail_video_teaser")
            case "clip": return texts("detail_video_clip")
            case "featurette": return texts("detail_video_featurette")
            case "behindTheScenes": return texts("detail_video_behind_the_scenes")
            default: return kind
            }
        }
    }
    public struct More: Equatable, Sendable {
        public let addon: String
        public let type: String
        public let catalogue: String
        public let extra: [String: String]

        init?(_ value: JSON) {
            guard ["movie", "series"].contains(value["type"].string ?? ""), let addon = value["addon"].text,
                  let catalogue = value["catalog"].text, let fields = value["extra"].fields else { return nil }
            self.addon = addon
            type = value["type"].words
            self.catalogue = catalogue
            extra = fields.compactMapValues(\.string)
        }
    }
    public struct Row: Identifiable, Equatable, Sendable {
        public enum Phase: Equatable, Sendable { case waiting, loading, ready, failed }
        public let id: String
        public let title: String
        public internal(set) var wide: Bool
        public internal(set) var cards: [Card]
        public let more: More?
        public internal(set) var phase: Phase
    }
    public struct FilmSeries: Equatable, Sendable {
        public struct Part: Identifiable, Equatable, Sendable {
            public let id: String
            public let tmdbId: Int
            public let catalogueId: String?
            public let name: String
            public let year: String?
            public let poster: String?
            public let states: [String]
            public let watched: Bool
            public let current: Bool
            public let noID: Bool

            public var opens: Bool { !current && catalogueId != nil }
        }
        public let name: String
        public let parts: [Part]
    }

    public let raw: JSON
    public init(_ raw: JSON = .null) { self.raw = raw }

    public static func score(_ value: Double, _ texts: Texts) -> String {
        let said = String(format: "%.1f", value)
        return texts.decimalComma ? said.replacingOccurrences(of: ".", with: ",") : said
    }

    /// The age rating, then every score out of ten.
    public func pills(imdb fallback: String?, _ texts: Texts) -> [Pill] {
        let ratings = raw["ratings"]
        var out: [Pill] = []
        if let age = raw["ageRating"].text { out.append(Pill(tone: .age, name: "", value: age.trimmed)) }
        let imdb = ratings["imdb"].words.isEmpty ? fallback ?? "" : ratings["imdb"].words
        if !imdb.trimmed.isEmpty {
            out.append(Pill(tone: .gold, name: "IMDb", value: Double(imdb.trimmed.replacingOccurrences(of: ",", with: ".")).map { Self.score($0, texts) } ?? imdb))
        }
        if let tmdb = ratings["tmdb"].double {
            let votes = ratings["tmdbVotes"].int.flatMap { $0 > 0 ? $0 : nil }.map(texts.compact) ?? ""
            out.append(Pill(tone: .tmdb, name: "TMDB", value: [Self.score(tmdb, texts), votes].joinedBy(" · ")))
        }
        if let rotten = ratings["rottenTomatoes"].double { out.append(Pill(tone: rotten < 60 ? .rotten : .fresh, name: "RT", value: Self.score(rotten / 10, texts))) }
        if let meta = ratings["metacritic"].double { out.append(Pill(tone: meta >= 61 ? .good : meta >= 40 ? .mixed : .bad, name: "MC", value: Self.score(meta / 10, texts))) }
        if let boxd = ratings["letterboxd"].double { out.append(Pill(tone: .dots, name: "Letterboxd", value: Self.score(boxd * 2, texts))) }
        return out
    }

    /// The original title and language, when they differ from what is shown.
    public func original(_ name: String, _ texts: Texts) -> String {
        let title = raw["originalTitle"].string?.trimmed ?? "", spoken = raw["originalLanguage"].string?.trimmed ?? ""
        let base = { (code: String) in code.lowercased().split { "-_".contains($0) }.first.map(String.init) ?? "" }
        let named = spoken.isEmpty || base(spoken) == base(texts.language) ? "" : texts.locale.localizedString(forLanguageCode: spoken) ?? ""
        if !title.isEmpty, title.lowercased() != name.trimmed.lowercased() { return [texts("detail_original_title", title), named].joinedBy(" · ") }
        return named.isEmpty ? "" : texts("detail_original_language", named)
    }

    private static func moment(_ text: String) -> Date? {
        (try? Date(text, strategy: Date.ISO8601FormatStyle(includingFractionalSeconds: true))) ?? (try? Date(text, strategy: .iso8601))
    }

    /// The next episode with its date, while it is still to come.
    public func announced(_ texts: Texts, now: Date = Date()) -> String {
        let coming = raw["nextEpisode"], released = coming["released"].string?.trimmed ?? "", moment = Self.moment(released)
        guard let date = moment ?? Day.of(released).flatMap(Day.date), moment.map({ $0 > now }) ?? (Day.of(released)! > Day.today(now)) else { return "" }
        let said = DateFormatter()
        said.locale = texts.locale
        // A date without a time is the same day everywhere.
        if moment == nil { said.timeZone = TimeZone(identifier: "UTC") }
        said.dateStyle = .medium
        return texts("detail_next_episode", [Episode(coming)?.code ?? "", coming["name"].string?.trimmed ?? ""].joinedBy(" · "), said.string(from: date))
    }

    /// Who made it, then the cast, then the writers. A crew member carries the role instead of a character.
    public func people(_ texts: Texts) -> [Person] {
        ["creator", "director", "cast", "writer", "novel"].flatMap { role in
            raw["people"].items.enumerated().compactMap { index, one in
                guard one["role"].string?.lowercased() == role, let name = one["name"].text?.trimmed else { return nil }
                return Person(id: "\(index):\(name)", known: one["id"].words.isEmpty ? nil : one["id"].words, name: name, photo: one["photo"].text,
                              under: role == "cast" ? one["character"].string ?? "" : texts("detail_role_" + role))
            }
        }
    }

    /// Posters of the seasons, by number.
    public var seasonPosters: [Int: String] {
        Dictionary(raw["seasons"].items.compactMap { one in one["season"].int.flatMap { season in one["poster"].text.map { (season, $0) } } }, uniquingKeysWith: { $1 })
    }

    public var videos: [Video] {
        raw["videos"].items.enumerated().compactMap { index, one in
            let key = one["key"].string ?? ""
            return Video(id: "\(key):\(index)", key: key, name: one["name"].text ?? "", kind: one["kind"].text ?? "", thumbnail: one["thumbnail"].text)
        }
    }

    /// Any video is enough to show the row; each card uses the same link the check used.
    public func hasOpenableVideo(_ canOpen: (URL) -> Bool) -> Bool {
        videos.contains { video in video.link.map(canOpen) ?? false }
    }

    /// The related titles and the rows of addons. Film series are kept apart because every part shows its state.
    public func rows(_ texts: Texts) -> [Row] {
        func row(_ id: String, _ title: String, _ items: [JSON], kind: String? = nil, more: JSON = .null, wide: Bool = false, keepEmpty: Bool = false) -> Row? {
            let target = More(more)
            let made = items.compactMap { Card(title: $0, kind: kind, texts) }
            var seen = Set<String>()
            let own = Array(made.filter { seen.insert($0.id).inserted }.prefix(target == nil ? .max : 10))
            if own.isEmpty {
                guard keepEmpty, target != nil else { return nil }
                return Row(id: id, title: title, wide: wide, cards: [], more: target, phase: .waiting)
            }
            return Row(id: id, title: title, wide: wide, cards: own, more: target, phase: .ready)
        }
        var out: [Row] = []
        if let related = row("related", texts("detail_related"), raw["related"].items, more: raw["relatedMore"], wide: raw["relatedShape"].string == "landscape") {
            out.append(related)
        }
        let addons = raw["rows"].items.enumerated().filter { ["studio", "cast", "collection"].contains($0.element["kind"].string ?? "") }.prefix(3)
        for (index, one) in addons {
            let kind = one["kind"].words
            if let made = row("\(kind)-\(index)", texts("detail_row_" + kind, one["name"].words), one["items"].items,
                              more: one["more"], wide: one["shape"].string == "landscape", keepEmpty: true) {
                out.append(made)
            }
        }
        return out
    }

    /// Every part of a series of at least two films, including the ones that cannot be opened.
    public func filmSeries(_ value: JSON, _ texts: Texts) -> FilmSeries? {
        let series = value["series"], parts = series["parts"].items
        guard parts.count >= 2 else { return nil }
        return FilmSeries(name: series["name"].words, parts: parts.enumerated().map { index, part in
            let tmdbId = part["tmdbId"].int ?? 0, current = part["current"].isTrue
            let available = part["available"].items.compactMap(\.string)
            let confirmed = [
                ("local", "film_series_local"), ("jellyfin", "film_series_jellyfin"), ("emby", "film_series_emby"), ("plex", "film_series_plex"),
            ].compactMap { provider, key in available.contains(provider) ? texts(key) : nil }
                + (available.contains { !["local", "jellyfin", "emby", "plex"].contains($0) } ? [texts("film_series_remote")] : [])
            let states: [String]
            if part["download"].string == "downloading" {
                states = [texts("film_series_downloading")]
            } else if part["download"].string != nil {
                states = [texts("film_series_queued")]
            } else if !confirmed.isEmpty {
                states = confirmed
            } else if !part["released"].isTrue {
                states = [texts("film_series_unreleased")]
            } else if part["availabilityUnknown"].isTrue {
                states = [texts("film_series_unknown")]
            } else {
                states = [texts("film_series_missing")]
            }
            let catalogueId = part["id"].text
            return FilmSeries.Part(id: "\(tmdbId):\(index)", tmdbId: tmdbId, catalogueId: catalogueId, name: part["name"].words,
                                   year: part["year"].text, poster: part["poster"].text, states: states, watched: part["watched"].isTrue,
                                   current: current, noID: !current && catalogueId == nil && !part["availabilityUnknown"].isTrue)
        })
    }
}

/// Rows that are read lazily and the series of films under the current title.
@MainActor @Observable public final class ExtraRowsModel {
    public private(set) var rows: [Extras.Row] = []
    public private(set) var filmSeries: Extras.FilmSeries?
    public var visibleRows: [Extras.Row] { rows.filter { $0.phase != .failed } }

    @ObservationIgnored private let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private var source: TitleRef?
    @ObservationIgnored private var generation = 0

    public init(_ client: Client, _ texts: Texts) { (self.client, self.texts) = (client, texts) }

    public func show(_ extras: Extras, source: TitleRef) {
        generation += 1
        self.source = source
        rows = extras.rows(texts)
    }

    public func show(filmSeries value: JSON) { filmSeries = Extras().filmSeries(value, texts) }

    /// The focus reached a row that was waiting for its first page.
    public func load(_ id: String) async {
        guard let at = rows.firstIndex(where: { $0.id == id }), rows[at].phase == .waiting, let more = rows[at].more else { return }
        rows[at].phase = .loading
        let generation = generation
        do {
            let raw = try await client.catalogue(more, skip: 0)
            guard generation == self.generation, at < rows.count, rows[at].id == id else { return }
            let cards = extraCards(raw, kind: more.type, source: source, texts)
            rows[at].cards = Array(cards.prefix(10))
            if !rows[at].wide, raw.first?["posterShape"].string == "landscape",
               raw.allSatisfy({ $0["posterShape"].string == "landscape" }) {
                rows[at].wide = true
            }
            rows[at].phase = cards.isEmpty ? .failed : .ready
        } catch is CancellationError {
            if generation == self.generation, at < rows.count, rows[at].id == id { rows[at].phase = .waiting }
        } catch {
            if generation == self.generation, at < rows.count, rows[at].id == id { rows[at].phase = .failed }
        }
    }

    public func open(_ row: Extras.Row) -> ExtraGridModel? {
        guard let more = row.more else { return nil }
        return ExtraGridModel(client, texts, title: row.title, wide: row.wide, more: more, source: source)
    }
}

/// The complete row behind a Show all card.
@MainActor @Observable public final class ExtraGridModel: Identifiable {
    public let id = UUID()
    public let title: String
    public let wide: Bool
    public let more: Extras.More
    public let grid: CardGrid
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private let source: TitleRef?

    init(_ client: Client, _ texts: Texts, title: String, wide: Bool, more: Extras.More, source: TitleRef?) {
        grid = CardGrid(columns: wide ? 4 : 6, repeats: true)
        (self.client, self.texts, self.title, self.wide, self.more, self.source) = (client, texts, title, wide, more, source)
    }

    public func load() -> Task<Void, Never> {
        let client = client, texts = texts, more = more, source = source
        return grid.open { from in
            let skip = from.flatMap(Int.init) ?? 0
            let raw = try await client.catalogue(more, skip: skip)
            return CardGrid.Page(extraCards(raw, kind: more.type, source: source, texts),
                                 next: raw.isEmpty ? nil : String(skip + raw.count))
        }
    }
}

private func extraCards(_ raw: [JSON], kind: String, source: TitleRef?, _ texts: Texts) -> [Card] {
    var seen = Set<String>()
    return raw.compactMap { one in
        let type = one["type"].text ?? kind, id = one["id"].words
        guard !(type == source?.kind && id == source?.id) else { return nil }
        guard let card = Card(title: one, kind: kind, texts), seen.insert(card.id).inserted else { return nil }
        return card
    }
}
