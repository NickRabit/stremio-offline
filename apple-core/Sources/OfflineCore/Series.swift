import Foundation

/// One episode as the title page lists it.
public struct EpisodeInfo: Identifiable, Hashable, Sendable {
    public let at: Episode
    public let name: String
    public let released: String
    public let overview: String
    public let thumbnail: String?
    /// The id its sources are asked with, when the catalogue names one of its own.
    public let videoId: String?

    public var id: Episode { at }

    public init?(_ video: JSON) {
        guard let at = Episode(video) else { return nil }
        self.at = at
        name = video["name"].text ?? video["title"].text ?? ""
        released = video["released"].string ?? ""
        overview = video["overview"].string ?? ""
        thumbnail = video["thumbnail"].text
        videoId = video["id"].text
    }

    /// Something that has a name and no number.
    public init(name: String) { (at, self.name, released, overview, thumbnail, videoId) = (Episode(-1, -1), name, "", "", nil, nil) }

    /// "S01E02 · Name".
    public var line: String { [at.season < 0 ? "" : at.code, name].joinedBy(" · ") }

    /// Not out yet on `today`, written as "2026-12-26".
    public func isFuture(_ today: String) -> Bool { Day.of(released).map { $0 > today } ?? false }
}

public enum Day {
    /// The date in front of a timestamp; nothing when there is none.
    public static func of(_ text: String) -> String? {
        let day = String(text.prefix(10))
        return day.match(#"^\d{4}-\d{2}-\d{2}$"#) == nil || date(day) == nil ? nil : day
    }

    public static func date(_ day: String) -> Date? { format.date(from: day) }
    public static func today(_ now: Date = Date()) -> String {
        let own = DateFormatter()
        own.locale = Locale(identifier: "en_US_POSIX")
        own.dateFormat = "yyyy-MM-dd"
        return own.string(from: now)
    }

    static func apart(_ one: String, _ other: String) -> Int {
        guard let one = date(one), let other = date(other) else { return .max }
        return Int(abs(one.timeIntervalSince(other)) / 86400)
    }

    private static let format: DateFormatter = {
        let made = DateFormatter()
        made.locale = Locale(identifier: "en_US_POSIX")
        made.timeZone = TimeZone(identifier: "UTC")
        made.isLenient = false
        made.dateFormat = "yyyy-MM-dd"
        return made
    }()
}

/// The seasons of a series and which of its episodes comes next.
public struct Series: Equatable, Sendable {
    private let bySeason: [Int: [EpisodeInfo]]
    /// Specials last.
    public let seasons: [Int]
    /// Every episode in order, without the specials.
    public let regular: [EpisodeInfo]

    public init(_ meta: JSON) {
        var found: [Int: [Int: EpisodeInfo]] = [:]
        for one in meta["videos"].items.compactMap(EpisodeInfo.init) where found[one.at.season]?[one.at.number] == nil {
            found[one.at.season, default: [:]][one.at.number] = one
        }
        let sorted = found.mapValues { $0.values.sorted { $0.at < $1.at } }
        bySeason = sorted
        seasons = sorted.keys.sorted { ($0 == 0 ? 1 : 0, $0) < ($1 == 0 ? 1 : 0, $1) }
        regular = sorted.keys.sorted().filter { $0 != 0 }.flatMap { sorted[$0]! }
    }

    public var isEmpty: Bool { seasons.isEmpty }
    public func episodes(_ season: Int) -> [EpisodeInfo] { bySeason[season] ?? [] }
    public subscript(at: Episode?) -> EpisodeInfo? { at.flatMap { at in bySeason[at.season]?.first { $0.at == at } } }

    /// The episode that follows, or nothing at the end or before its release. Specials lead nowhere.
    public func after(_ at: Episode, today: String = Day.today()) -> Episode? {
        guard let index = regular.firstIndex(where: { $0.at == at }), index + 1 < regular.count, !regular[index + 1].isFuture(today) else { return nil }
        return regular[index + 1].at
    }

    /// The episode Play starts: the one asked for unless another one was watched after `asked`, the one in progress, the one after the last finished, or the first.
    public func nextUp(_ watched: Watched, positions: [JSON], id: String, wanted: Episode? = nil, asked: String? = nil, today: String = Day.today()) -> Episode? {
        if let wanted, self[wanted] != nil {
            let stored = positions.first { Self.episode(of: $0["key"].words, series: id).flatMap { self[$0] } != nil }
            if let stored, let at = Self.episode(of: stored["key"].words, series: id), self[at] != nil,
               !stored["pending"].isTrue, resumable(stored["position"].double ?? 0, stored["duration"].double ?? 0) {
                let cardTime = asked.flatMap(Self.time), storedTime = Self.time(stored["updatedAt"].words)
                let cardIsNewer = cardTime.map { card in storedTime.map { card > $0 } ?? true } ?? false
                return cardIsNewer ? wanted : at
            }
            return wanted
        }
        for position in positions {
            guard let at = Self.episode(of: position["key"].string ?? "", series: id), let known = self[at], !known.isFuture(today) else { continue }
            // The server also lists the episode after a finished one, at position 0.
            let length = position["duration"].double ?? 0
            if length <= 0 || (position["position"].double ?? 0) / length < 0.94 { return at }
        }
        if let last = watched.pointer.flatMap({ pointer in regular.firstIndex { $0.at == pointer } }),
           let next = regular[(last + 1)...].first(where: { !$0.isFuture(today) }) { return next.at }
        if let last = regular.lastIndex(where: { watched[$0.at] }),
           let next = regular[(last + 1)...].first(where: { !watched[$0.at] && !$0.isFuture(today) }) { return next.at }
        return seasons.lazy.flatMap { episodes($0) }.first { !$0.isFuture(today) }?.at
    }

    private static func time(_ text: String) -> Date? {
        let value = text.trimmed
        guard !value.isEmpty else { return nil }
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        if let date = formatter.date(from: value) { return date }
        formatter.formatOptions = [.withInternetDateTime]
        return formatter.date(from: value) ?? Day.date(value)
    }

    /// The first episode of `season` nobody has watched, or its first one.
    public func next(in season: Int, _ watched: Watched) -> Episode? {
        let found = episodes(season)
        return (found.first { !watched[$0.at] } ?? found.first)?.at
    }

    /// The episode a `series:<id>:<season>:<episode>` key names.
    public static func episode(of key: String, series id: String) -> Episode? {
        guard key.hasPrefix("series:\(id):") else { return nil }
        let tail = key.dropFirst("series:\(id):".count).split(separator: ":", omittingEmptySubsequences: false).map { Int($0) }
        guard tail.count == 2, let season = tail[0], let number = tail[1] else { return nil }
        return Episode(season, number)
    }

    /// The episode at the end of a source id. The title id in front may contain colons itself.
    public static func tail(_ id: String) -> Episode? {
        let parts = id.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count > 2, let season = Int(parts[parts.count - 2]), let number = Int(parts[parts.count - 1]) else { return nil }
        return Episode(season, number)
    }
}

/// What the account has seen of a title.
public struct Watched: Equatable, Sendable {
    public let raw: JSON
    private let known: [Episode: Bool]
    private let floor: Episode?

    public init(_ raw: JSON = .null) {
        self.raw = raw
        known = Dictionary(raw["episodes"].items.compactMap { one in Episode(one).map { ($0, one["watched"].isTrue) } }, uniquingKeysWith: { one, _ in one })
        floor = Episode(raw["floor"])
    }

    public var enabled: Bool { raw["enabled"].isTrue }
    /// The whole title is marked.
    public var all: Bool { enabled && raw["watched"].isTrue }
    /// The episode finished last.
    public var pointer: Episode? { Episode(raw["pointer"]) }

    public subscript(at: Episode) -> Bool {
        guard enabled else { return false }
        if let said = known[at] { return said }
        guard let floor else { return false }
        return (at.season == 0) == (floor.season == 0) && at <= floor
    }
}

/// Ratings of episodes from TMDB, kept only where they surely belong to the same episode.
public enum EpisodeRatings {
    public static func match(_ episodes: [EpisodeInfo], _ answer: JSON) -> [Episode: Double] {
        let rows = Dictionary(answer["episodes"].items.compactMap { one in one["episode"].int.map { ($0, one) } }, uniquingKeysWith: { $1 })
        let dates = answer["seasonAirDates"].items.compactMap { one in one["episode"].int.map { (number: $0, day: Day.of(one["airDate"].string ?? "")) } }
        let aired = Dictionary(dates.map { ($0.number, $0.day) }, uniquingKeysWith: { $1 })
        let listed = answer["episodeNumbers"].items.compactMap(\.int)
        let near = { (one: String, other: String) in Day.apart(one, other) <= 2 }
        let days = Dictionary(uniqueKeysWithValues: episodes.map { ($0.at, Day.of($0.released)) })
        let whole = Set(listed).count == listed.count && Set(episodes.map(\.at.number)) == Set(listed) && episodes.allSatisfy { one in
            guard let day = days[one.at] ?? nil, let known = aired[one.at.number] else { return true }
            return known.map { near(day, $0) } ?? false
        }
        var found: [Episode: Double] = [:], matched = 0, failed = 0
        for one in episodes {
            guard let row = rows[one.at.number] else { continue }
            matched += 1
            if !whole {
                guard let day = days[one.at] ?? nil, let own = Day.of(row["airDate"].string ?? ""), near(day, own),
                      !episodes.contains(where: { $0.at != one.at && (days[$0.at] ?? nil).map { near($0, own) } ?? false }),
                      !dates.contains(where: { $0.number != one.at.number && $0.day.map { near($0, day) } ?? false }) else { failed += 1; continue }
            }
            found[one.at] = row["rating"].double
        }
        return failed * 2 > matched ? [:] : found
    }
}
