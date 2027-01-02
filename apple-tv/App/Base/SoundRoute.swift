import AVFoundation
import OfflineCore

/// Where the sound goes, for the log. Speakers are named by their kind, never by the name somebody gave them.
enum SoundRoute {
    /// The sound server may take seconds to answer while the route changes, so it is never asked on the main thread.
    /// As of the last look; `note` takes one.
    @MainActor private(set) static var isOverTheAir = false
    private static let line = DispatchQueue(label: "sound.route", qos: .utility)

    static func note(_ why: String, _ journal: Journal) {
        line.async {
            let session = AVAudioSession.sharedInstance(), ports = session.currentRoute.outputs, air = ports.contains { $0.portType == .airPlay }
            DispatchQueue.main.async { isOverTheAir = air }
            journal.note("INFO", "Sound output", [
                "why": why, "ports": ports.map { "\($0.portType.rawValue) \($0.channels?.count ?? 0)ch" }.joined(separator: ", "),
                "channels": "\(session.outputNumberOfChannels)/\(session.maximumOutputNumberOfChannels)", "rendering": "\(session.renderingMode.rawValue)",
                "rate": "\(Int(session.sampleRate))", "latency": String(format: "%.2f", session.outputLatency),
            ])
        }
    }

    static func reason(_ note: Notification) -> String {
        (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt).map { "change \($0)" } ?? "change"
    }
}
