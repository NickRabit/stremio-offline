import AppKit
import OfflinePhone

@main
@MainActor
final class Main: NSObject, NSApplicationDelegate {
    private static let delegate = Main()
    private var shell: Shell?

    static func main() {
        // It opens its window by itself; the system would ask after a crash whether to, and nothing starts before the answer.
        UserDefaults.standard.register(defaults: ["ApplePersistenceIgnoreState": true])
        NSApplication.shared.delegate = delegate
        NSApplication.shared.run()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        Words.use()
        NSApp.appearance = NSAppearance(named: .darkAqua)
        let shell = Shell()
        self.shell = shell
        shell.start()
        NSApp.activate()
    }

    /// Closed, the window leaves the app in the Dock: the server goes on, and so do the films on their way.
    func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { false }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        if !hasVisibleWindows { shell?.showWindow() }
        return true
    }

    private var ending = false

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard let shell, !ending else { return .terminateNow }
        ending = true
        Task {
            let ends = await shell.quit()
            ending = ends
            sender.reply(toApplicationShouldTerminate: ends)
        }
        return .terminateLater
    }
}
