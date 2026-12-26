import Foundation

/// Intro, recap and credits of what is playing, and when to offer the next episode.
public struct Segments: Equatable, Sendable {
    public enum Kind: String, CaseIterable, Sendable { case intro, recap, outro }
    public struct Range: Equatable, Sendable {
        public let start: Double
        public let end: Double
    }

    public private(set) var ranges: [Kind: Range]

    /// Segments timed for another cut of the title are left out; a length nobody knows keeps everything.
    public init(_ raw: JSON = .null, duration: Double = 0) {
        ranges = [:]
        for kind in Kind.allCases {
            guard let start = raw[kind.rawValue]["start"].double, let end = raw[kind.rawValue]["end"].double else { continue }
            let fits = kind == .outro ? start < duration && end >= duration - 45 : start <= min(duration * 0.2, 1200) && end <= duration
            if duration <= 0 || fits { ranges[kind] = Range(start: start, end: end) }
        }
    }

    public func at(_ position: Double) -> (kind: Kind, range: Range)? {
        for kind in Kind.allCases { if let range = ranges[kind], position >= range.start, position < range.end - 1 { return (kind, range) } }
        return nil
    }

    static let points: [String: @Sendable (Double) -> Double] = [
        "pct97": { $0 * 0.97 }, "pct98": { $0 * 0.98 }, "pct99": { $0 * 0.99 }, "sec30": { $0 - 30 }, "sec60": { $0 - 60 }, "sec120": { $0 - 120 }, "sec180": { $0 - 180 },
    ]

    /// When the next episode is offered; nothing for an offer at the end.
    public func upNext(_ setting: String, duration: Double) -> Double? {
        guard duration > 0, let point = Self.points[setting]?(duration) else { return nil }
        let first = min(point, ranges[.outro]?.start ?? point)
        return first > 0 ? first : nil
    }

    /// What to ask the server for by a progress key.
    public static func question(_ key: String) -> String? {
        if let film = key.match(#"^movie:(tt\d{5,10})$"#)?[1] { return "/api/intro-segments" + query(["imdb": film]) }
        guard let series = key.match(#"^series:(tt\d{5,10}):(\d+):(\d+)$"#) else { return nil }
        return "/api/intro-segments" + query(["imdb": series[1], "season": series[2], "episode": series[3]])
    }
}

/// Fires once when the film crosses the point of the next episode. Going back arms it again.
public struct UpNextTrigger: Sendable {
    private var before = 0.0
    private var spent = false
    public init() {}

    public mutating func crossed(_ position: Double, point: Double?, playing: Bool) -> Bool {
        defer { before = position }
        guard let point else { return false }
        if position < point { spent = false; return false }
        guard playing, before < point, !spent else { return false }
        spent = true
        return true
    }
}
