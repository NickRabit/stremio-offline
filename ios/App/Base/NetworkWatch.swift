import Foundation
import Network

/// Counts the changes of the device's connection: Wi-Fi lost or found, airplane mode on or off.
@MainActor
final class NetworkWatch: ObservableObject {
    @Published private(set) var turn = 0
    private let monitor = NWPathMonitor()
    private var last: String?

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let now = "\(path.status) \(path.availableInterfaces.map(\.name))"
            Task { @MainActor in self?.moved(now) }
        }
        monitor.start(queue: .main)
    }

    deinit { monitor.cancel() }

    private func moved(_ now: String) {
        if let last, last != now { turn += 1 }
        last = now
    }
}
