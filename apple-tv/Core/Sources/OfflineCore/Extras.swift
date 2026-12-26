import Foundation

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
    public struct Row: Identifiable, Equatable, Sendable {
        public let id: String
        public let title: String
        public let wide: Bool
        public let cards: [Card]
        public let watched: Set<String>
        public let more: JSON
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

    /// The next episode with its date, while it is still to come.
    public func announced(_ texts: Texts, today: String = Day.today()) -> String {
        let coming = raw["nextEpisode"]
        guard let day = Day.of(coming["released"].string ?? ""), day > today, let date = Day.date(day) else { return "" }
        let said = DateFormatter()
        said.locale = texts.locale
        said.timeZone = TimeZone(identifier: "UTC")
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

    /// The other films of the series, related titles and the rows of addons.
    public func rows(filmSeries: JSON, _ texts: Texts) -> [Row] {
        func row(_ id: String, _ title: String, _ items: [JSON], kind: String? = nil, more: JSON = .null, wide: Bool = false) -> Row? {
            let made = items.compactMap { one in Card(title: one, kind: kind, texts).map { ($0, one["watched"].isTrue) } }
            var seen = Set<String>()
            let own = made.filter { seen.insert($0.0.id).inserted }.prefix(more.isNull ? .max : 10)
            guard !own.isEmpty else { return nil }
            return Row(id: id, title: title, wide: wide, cards: own.map(\.0), watched: Set(own.filter(\.1).map(\.0.id)), more: more)
        }
        let series = filmSeries["series"]
        var out = [row("film-series", series["name"].words, series["parts"].items.filter { !$0["current"].isTrue }, kind: "movie"),
                   row("related", texts("detail_related"), raw["related"].items, more: Self.more(raw["relatedMore"]), wide: raw["relatedShape"].string == "landscape")].compactMap { $0 }
        out += raw["rows"].items.enumerated().filter { ["studio", "cast", "collection"].contains($0.element["kind"].string ?? "") }.compactMap { index, one in
            let kind = one["kind"].words
            return row("\(kind)-\(index)", texts("detail_row_" + kind, one["name"].words), one["items"].items, more: Self.more(one["more"]), wide: one["shape"].string == "landscape")
        }.prefix(3)
        return out
    }

    private static func more(_ value: JSON) -> JSON {
        ["movie", "series"].contains(value["type"].string ?? "") && value["addon"].text != nil && value["catalog"].text != nil && value["extra"].isObject ? value : .null
    }
}
