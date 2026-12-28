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

    /// The class the server gives a picture: a wide film cut to 1600 lines is still 2160.
    public static func lines(_ size: CGSize) -> Double {
        let lines = max(abs(size.height), abs(size.width) * 9 / 16)
        return [2160, 1440, 1080, 720, 576, 480, 360].first { lines >= $0 * 0.9 } ?? lines.rounded()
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
