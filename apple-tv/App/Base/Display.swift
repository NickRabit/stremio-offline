import AVFoundation
import AVKit
import OfflineCore
import UIKit

/// The picture mode of the television. A film shown by our own player has to ask for its mode itself.
@MainActor enum Display {
    /// The call comes from AVKit without naming anything of it, so the project links AVKit by force. Without it the app crashes here.
    private static var manager: AVDisplayManager? {
        UIApplication.shared.connectedScenes.lazy.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first?.avDisplayManager
    }

    static var isMatching: Bool { manager?.isDisplayCriteriaMatchingEnabled ?? true }

    /// Asks for the film's mode and waits for the television to get there. Changes nothing when Match Content is off.
    static func match(_ format: CMFormatDescription, _ rate: Double?, _ journal: Journal) async {
        guard let manager else { return }
        var context = ["matching": manager.isDisplayCriteriaMatchingEnabled ? "on" : "off", "rate": rate.map { String(format: "%.3f", $0) } ?? "",
                       "transfer": CMFormatDescriptionGetExtension(format, extensionKey: kCMFormatDescriptionExtension_TransferFunction) as? String ?? ""]
        if manager.isDisplayCriteriaMatchingEnabled {
            // Without the film's rate the television keeps its own.
            manager.preferredDisplayCriteria = AVDisplayCriteria(refreshRate: Float(rate ?? Double(UIScreen.main.maximumFramesPerSecond)), formatDescription: format)
            let start = Date()
            // The switch is announced a moment after it was asked for.
            try? await Task.sleep(for: .milliseconds(200))
            while manager.isDisplayModeSwitchInProgress, Date().timeIntervalSince(start) < 5, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(100)) }
            context["seconds"] = String(format: "%.1f", Date().timeIntervalSince(start))
        }
        journal.note("INFO", "Picture mode of the television", context)
    }

    static func rest() { manager?.preferredDisplayCriteria = nil }
}
