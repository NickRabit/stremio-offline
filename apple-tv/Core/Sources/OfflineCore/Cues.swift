import Foundation

/// Subtitles as WebVTT carries them.
public struct Cues: Equatable, Sendable {
    public struct Cue: Equatable, Sendable {
        public let start: Double
        public let end: Double
        public let text: String
    }

    public let all: [Cue]

    /// `offset` is the place in the film the server counts the times from.
    public init(_ text: String = "", offset: Double = 0) {
        let blocks = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n").components(separatedBy: "\n\n")
        all = blocks.compactMap { block in
            let lines = block.split(separator: "\n").map(String.init)
            guard let at = lines.firstIndex(where: { $0.contains("-->") }) else { return nil }
            let sides = lines[at].components(separatedBy: "-->")
            guard let start = Self.seconds(sides[0]), let end = Self.seconds(sides[1].trimmed.components(separatedBy: " ")[0]) else { return nil }
            let said = Self.plain(lines[(at + 1)...].joined(separator: "\n"))
            return said.trimmed.isEmpty ? nil : Cue(start: start + offset, end: end + offset, text: said)
        }
    }

    public func at(_ position: Double) -> String {
        all.filter { position >= $0.start && position < $0.end }.map(\.text).joined(separator: "\n")
    }

    static func seconds(_ text: String) -> Double? {
        let parts = text.trimmed.replacingOccurrences(of: ",", with: ".").split(separator: ":").map { Double($0) }
        guard (2...3).contains(parts.count), !parts.contains(nil) else { return nil }
        return parts.reduce(0) { $0 * 60 + $1! }
    }

    private static func plain(_ text: String) -> String {
        [("&lt;", "<"), ("&gt;", ">"), ("&nbsp;", "\u{a0}"), ("&lrm;", ""), ("&rlm;", ""), ("&amp;", "&")]
            .reduce(text.replacing(#"<[^>]*>"#, with: "")) { $0.replacingOccurrences(of: $1.0, with: $1.1) }
    }
}
