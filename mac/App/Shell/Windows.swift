import AppKit
import OfflineMac
import SwiftUI

/// The one window: a page of the app itself, or a server's page over it, and short messages over both.
@MainActor
final class MainWindow: NSObject, NSWindowDelegate {
    private static let message = NSSize(width: 460, height: 96)
    let window: NSWindow
    private weak var shell: Shell?
    private let own: ShellPage
    private let toast: ShellPage
    private var page: Page?
    private var retired = false

    private enum Page {
        case plain(PlainPage)
        case remote(RemoteServer, NSView, Shown)
    }

    /// Which of the pages of a server elsewhere is on screen.
    private final class Shown { weak var browser: WebBrowser? }

    init(shell: Shell) {
        self.shell = shell
        own = ShellPage(.main, shell: shell)
        toast = ShellPage(.toast, shell: shell)
        window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1280, height: 800), styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        super.init()
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.contentMinSize = NSSize(width: 800, height: 560)
        window.backgroundColor = .ground
        window.titlebarAppearsTransparent = true
        window.collectionBehavior = [.fullScreenPrimary]
        window.tabbingMode = .disallowed
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("main")
        let content = NSView()
        window.contentView = content
        fill(own.webView)
        let view = toast.webView
        view.translatesAutoresizingMaskIntoConstraints = false
        view.isHidden = true
        content.addSubview(view)
        let width = view.widthAnchor.constraint(equalToConstant: Self.message.width)
        width.priority = .defaultHigh
        NSLayoutConstraint.activate([
            width, view.heightAnchor.constraint(equalToConstant: Self.message.height),
            view.topAnchor.constraint(equalTo: content.topAnchor, constant: 12),
            view.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -12),
            view.leadingAnchor.constraint(greaterThanOrEqualTo: content.leadingAnchor, constant: 12),
        ])
    }

    private func fill(_ view: NSView) {
        guard let content = window.contentView else { return }
        view.frame = content.bounds
        view.autoresizingMask = [.width, .height]
        content.addSubview(view, positioned: .below, relativeTo: toast.webView.superview == nil ? nil : toast.webView)
    }

    func show() {
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
    }

    func update(_ state: ShellState) {
        own.push(state)
        toast.push(state)
        toast.webView.isHidden = state.toast == nil
        let onServer: Bool = switch state.screen {
        case .connected, .signIn: true
        default: false
        }
        own.webView.isHidden = onServer
        pageView?.isHidden = !onServer
        let name: String? = switch state.screen {
        case .welcome: nil
        case .connected: state.connection?.name
        case .setup: ""
        case .connecting(_, let name, _), .signIn(_, let name, _), .error(_, let name, _, _, _): name
        }
        window.title = name.map { "\(DeskWords.app) — \($0.isEmpty ? DeskWords.text("window.thisMac") : $0)" } ?? DeskWords.app
    }

    // MARK: a server's page

    private var pageView: NSView? {
        switch page {
        case .plain(let page): page.webView
        case .remote(_, let view, _): view
        case nil: nil
        }
    }

    func open(_ plain: PlainPage) {
        closePage()
        page = .plain(plain)
        plain.webView.isHidden = true
        fill(plain.webView)
    }

    func open(_ server: RemoteServer) {
        closePage()
        let shown = Shown()
        let view = NSHostingView(rootView: RemotePage(
            server: server, changeServer: { [weak shell] in shell?.openSettings() },
            shows: { [weak self, weak shell] browser in
                shown.browser = browser
                guard let browser, let self, case .remote(let current, _, _) = page, current === server else { return }
                shell?.child(browser.session.account.isChild)
            },
            asks: { [weak self, weak shell] in
                guard let self, case .remote(let current, _, _) = page, current === server else { return }
                shell?.child(false)
            },
            locked: { [weak shell] in shell?.childLocked == true })
            // The shared pages draw their own fields; the Mac would put its frame inside them.
            .textFieldStyle(.plain))
        view.sizingOptions = []
        page = .remote(server, view, shown)
        view.isHidden = true
        fill(view)
    }

    func closePage() {
        pageView?.removeFromSuperview()
        switch page {
        case .plain(let plain): plain.close()
        case .remote(let server, _, _): server.entrance.abandon()
        case nil: break
        }
        page = nil
    }

    /// Lets the page save where the film was before it goes.
    func retirePage() async {
        switch page {
        case .plain(let plain): await plain.retire()
        case .remote(_, _, let shown):
            guard let browser = shown.browser else { return }
            await browser.closeTelevision()?.value
            await PlainPage.sayGoodbye(browser.webView)
        case nil: break
        }
    }

    func reload() {
        switch page {
        case .plain(let plain) where !plain.webView.isHidden: plain.webView.reloadFromOrigin()
        case .remote(_, let view, let shown) where !view.isHidden: shown.browser?.webView.reload()
        default: own.load()
        }
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard !retired, page != nil else { return true }
        retired = true
        Task {
            await retirePage()
            window.close()
        }
        return false
    }

    func windowWillClose(_ notification: Notification) {
        closePage()
        shell?.windowClosed()
    }
}

@MainActor
final class SettingsWindow: NSObject, NSWindowDelegate {
    private weak var shell: Shell?
    private var window: NSWindow?
    private var page: ShellPage?

    init(shell: Shell) { self.shell = shell }

    func open() {
        if let window { return window.makeKeyAndOrderFront(nil) }
        guard let shell else { return }
        let page = ShellPage(.settings, shell: shell)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 680, height: 780), styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
                              backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.isRestorable = false
        window.contentMinSize = NSSize(width: 560, height: 520)
        window.backgroundColor = .ground
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.collectionBehavior = [.fullScreenNone]
        window.tabbingMode = .disallowed
        window.contentView = page.webView
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("settings")
        (self.window, self.page) = (window, page)
        window.makeKeyAndOrderFront(nil)
    }

    func push(_ state: ShellState) {
        page?.push(state)
        window?.title = DeskWords.text("settings.title")
    }

    func close() { window?.close() }

    func windowWillClose(_ notification: Notification) { (window, page) = (nil, nil) }
}
