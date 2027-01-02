import Foundation
import OfflineCore

public struct AirPlayFilm: Equatable, Sendable {
    public let saved: String?
    public let source: JSON?
    public let position: Double
    public let duration: Double
    public let playing: Bool
    public let sound: Int
    /// The language of the subtitles shown with a saved film.
    public let subtitle: String?
    /// What the server is told about the subtitles of its film; nothing when the page is older.
    public let texts: JSON?
    public let title: String
    public let line: String
    public let poster: String?
    public let progress: JSON?

    public init?(_ raw: JSON) {
        let saved: String? = raw["saved"].isNull ? nil : raw["saved"].string
        let source: JSON?
        if raw["source"].isNull { source = nil } else { source = raw["source"] }
        guard (saved != nil) != (source != nil) else { return nil }
        if let saved {
            let mark = PocketShelf.mark
            let value = saved.hasPrefix(mark) ? String(saved.dropFirst(mark.count)) : saved
            guard value.hasPrefix("pocket-"), value.count > "pocket-".count else { return nil }
        }
        if let source {
            guard source.isObject, source["sourceId"].text != nil, ["library", "remote"].contains(source["kind"].string ?? "") else { return nil }
        }
        guard let position = raw["position"].double, let duration = raw["duration"].double,
              position >= 0, duration >= 0 else { return nil }
        self.saved = saved
        self.source = source
        self.position = duration > 0 ? min(position, duration) : position
        self.duration = duration
        playing = raw["playing"].bool ?? false
        sound = max(0, raw["sound"].int ?? 0)
        subtitle = raw["subtitle"].text
        if saved == nil, raw["texts"].isObject { texts = raw["texts"] } else { texts = nil }
        title = raw["title"].text ?? ""
        line = raw["line"].text ?? ""
        poster = raw["poster"].text
        let progress: JSON?
        if raw["progress"].isObject { progress = raw["progress"] } else { progress = nil }
        self.progress = saved == nil ? progress : progress.map { PocketShelf.plain($0) }
    }

    /// What the page is told when nothing was done with the film.
    public var untouched: JSON {
        let answer: JSON = ["position": .number(position), "playing": .bool(playing), "sound": .number(Double(sound)), "ended": false]
        return texts.map { answer.with("subtitle", $0["wanted"]) } ?? answer
    }

    var savedId: String? {
        guard let saved else { return nil }
        let value = saved.hasPrefix(PocketShelf.mark) ? String(saved.dropFirst(PocketShelf.mark.count)) : saved
        return String(value.dropFirst("pocket-".count))
    }
}
