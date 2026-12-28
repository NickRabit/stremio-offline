import Foundation
import OfflineCore

public struct PocketCue: Equatable, Sendable {
    public let start: Double
    public let end: Double
    public let text: String

    public init(start: Double, end: Double, text: String) {
        (self.start, self.end, self.text) = (start, end, text)
    }
}

public struct PocketLook: Equatable, Sendable {
    public let playable: Bool
    public let duration: Double
    public let texts: [[PocketCue]]
    /// The picture in the words of the server: `heightPixels`, `codec` and `range`.
    public let picture: JSON

    public init(playable: Bool, duration: Double, texts: [[PocketCue]], picture: JSON = .null) {
        (self.playable, self.duration, self.texts, self.picture) = (playable, duration, texts, picture)
    }
}

public enum PocketVTT {
    public static func write(_ cues: [PocketCue]) -> String {
        let blocks = cues.compactMap { cue -> String? in
            let text = cue.text
                .replacingOccurrences(of: "\r\n", with: "\n")
                .replacingOccurrences(of: "\r", with: "\n")
                .replacingOccurrences(of: "&", with: "&amp;")
                .replacingOccurrences(of: "<", with: "&lt;")
                .replacingOccurrences(of: ">", with: "&gt;")
                .split(separator: "\n", omittingEmptySubsequences: false)
                .filter { !$0.trimmingCharacters(in: .whitespaces).isEmpty }
                .joined(separator: "\n")
            guard !text.isEmpty else { return nil }
            return "\(stamp(cue.start)) --> \(stamp(cue.end))\n\(text)"
        }
        return blocks.isEmpty ? "" : "WEBVTT\n\n" + blocks.joined(separator: "\n\n") + "\n"
    }

    private static func stamp(_ seconds: Double) -> String {
        let total = max(0, Int(((seconds.isFinite ? seconds : 0) * 1000).rounded()))
        let hours = total / 3_600_000
        let minutes = total / 60_000 % 60
        let whole = total / 1000 % 60
        let millis = total % 1000
        return String(format: "%02d:%02d:%02d.%03d", hours, minutes, whole, millis)
    }
}
