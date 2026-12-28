import BackgroundTasks
import UIKit

/// Keeps the app from being put to sleep while it takes in what came and hands over what is next.
@MainActor
final class Awake {
    static let shared = Awake()
    static let refresh = "cz.stremiooffline.phone.refresh"

    private var finished: (() -> Void)?
    private var came = false
    private var busy = false
    private var time = UIBackgroundTaskIdentifier.invalid

    /// The system waits to hear that the app has taken everything that came while it slept.
    func filesCame(_ finished: @escaping () -> Void) {
        self.finished?()
        (self.finished, came) = (finished, false)
    }

    func allCame() {
        came = true
        Task {
            // The last file only now makes the queue move.
            try? await Task.sleep(for: .milliseconds(300))
            settle()
        }
    }

    func working(_ now: Bool) {
        busy = now
        guard now else { return settle() }
        guard time == .invalid else { return }
        time = UIApplication.shared.beginBackgroundTask(withName: "pocket") { [weak self] in
            MainActor.assumeIsolated { self?.tell(); self?.end() }
        }
    }

    /// Asks for a moment later, when the system finds it fitting.
    static func askForMore() {
        let request = BGAppRefreshTaskRequest(identifier: refresh)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 2 * 3600)
        try? BGTaskScheduler.shared.submit(request)
    }

    private func settle() {
        guard !busy else { return }
        if came { tell() }
        end()
    }

    private func tell() {
        came = false
        finished?()
        finished = nil
    }

    private func end() {
        guard time != .invalid else { return }
        UIApplication.shared.endBackgroundTask(time)
        time = .invalid
    }
}
