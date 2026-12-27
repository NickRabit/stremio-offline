import Foundation

/// The line under a title, worded as on the TV: year, genres, length and rating.
public enum Labels {
    private static let genres: [String: String] = {
        var known = ["film noir": "film_noir", "film-noir": "film_noir", "reality-tv": "reality", "sci-fi": "scifi", "science fiction": "scifi",
                     "sci-fi & fantasy": "scifi_fantasy", "action & adventure": "action_adventure", "talk-show": "talk", "game-show": "game_show",
                     "tv movie": "tv_movie", "war & politics": "war_politics"]
        for name in ["action", "adventure", "animation", "biography", "comedy", "crime", "documentary", "drama", "family", "fantasy", "history",
                     "horror", "music", "musical", "mystery", "news", "reality", "romance", "kids", "soap", "talk", "sport", "thriller", "war", "western"] {
            known[name] = name
        }
        return known
    }()

    public static func genre(_ name: String, _ texts: Texts) -> String {
        genres[name.trimmed.lowercased()].map { texts("genre_" + $0) } ?? name
    }

    /// "2 h 16 min" from any way an addon writes it; a short text that cannot be read stays as it came.
    public static func runtime(_ value: JSON) -> String {
        let text = value.words.trimmed
        var minutes = 0
        if let found = text.match(#"^PT(?:(\d+)H)?(?:(\d+)M)?$"#) ?? text.match(#"^(\d+)\s*h(?:ours?|rs?)?\s*(?:(\d+)\s*m(?:in(?:utes?)?)?)?$"#) {
            minutes = (Int(found[1] ?? "") ?? 0) * 60 + (Int(found[2] ?? "") ?? 0)
        } else if let found = text.match(#"^(\d+)(?:\s*m(?:in(?:utes?)?)?)?$"#) {
            minutes = Int(found[1] ?? "") ?? 0
        }
        if minutes > 0 {
            return [minutes >= 60 ? "\(minutes / 60) h" : "", minutes % 60 > 0 ? "\(minutes % 60) min" : ""].joinedBy(" ")
        }
        return text.count <= 24 && Int(text) == nil ? text : ""
    }

    public static func year(_ meta: JSON) -> String {
        String((meta["releaseInfo"].text ?? meta["year"].words).prefix(4))
    }

    public static func rating(_ value: JSON) -> String {
        let text = value.words.trimmed
        return text.match(#"^\d+(\.\d+)?$"#) == nil ? "" : "★ " + text
    }

    /// `code` is the episode a card stands for, `known` the card's own year.
    public static func facts(_ meta: JSON, _ texts: Texts, code: String = "", known: String = "", rated: Bool = true) -> String {
        let year = year(meta)
        let genres = meta["genres"].items.compactMap(\.text).prefix(3).map { genre($0, texts) }
        return ([year.isEmpty ? known : year, code] + genres + [runtime(meta["runtime"]), rated ? rating(meta["imdbRating"]) : ""]).joinedBy(" · ")
    }

    public static func code(_ season: Int?, _ episode: Int?) -> String {
        guard let season, let episode else { return "" }
        return String(format: "S%02dE%02d", season, episode)
    }

    public static func size(_ bytes: Double?, _ texts: Texts) -> String {
        guard let bytes, bytes > 0 else { return "" }
        let said = bytes >= 1e9 ? String(format: "%.1f GB", bytes / 1e9) : bytes >= 1e6 ? String(format: "%.0f MB", bytes / 1e6) : String(format: "%.0f kB", bytes / 1e3)
        return texts.decimalComma ? said.replacingOccurrences(of: ".", with: ",") : said
    }

    /// `long` keeps the hours of a film that has them, so that the time does not change its width.
    public static func clock(_ seconds: Double, long: Bool = false) -> String {
        let whole = seconds.isFinite ? Int(max(0, seconds)) : 0
        return whole >= 3600 || long ? String(format: "%d:%02d:%02d", whole / 3600, whole % 3600 / 60, whole % 60) : String(format: "%02d:%02d", whole / 60, whole % 60)
    }
}

extension Array where Element == String {
    /// The parts with something in them, joined.
    func joinedBy(_ separator: String) -> String { filter { !$0.isEmpty }.joined(separator: separator) }
}
