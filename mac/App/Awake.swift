import Foundation

/// Keeps the Mac from falling asleep over work, and its display from going dark over a film that asks for it.
@MainActor
final class Awake {
    static let shared = Awake()

    enum Reason: Hashable { case server, pocket, television }

    private var reasons: Set<Reason> = []
    private var system: NSObjectProtocol?
    private var display: NSObjectProtocol?

    func set(_ on: Bool, for reason: Reason) {
        if on { reasons.insert(reason) } else { reasons.remove(reason) }
        hold(&system, !reasons.isEmpty, .idleSystemSleepDisabled, "downloading or playing")
    }

    func light(_ on: Bool) { hold(&display, on, .idleDisplaySleepDisabled, "the display was asked to stay on") }

    /// The phone waits for this before it sleeps; a Mac app is not put to sleep.
    func allCame() {}

    private func hold(_ held: inout NSObjectProtocol?, _ on: Bool, _ options: ProcessInfo.ActivityOptions, _ why: String) {
        guard on == (held == nil) else { return }
        if let activity = held { ProcessInfo.processInfo.endActivity(activity) }
        held = on ? ProcessInfo.processInfo.beginActivity(options: options, reason: why) : nil
    }
}
