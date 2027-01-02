import AppKit
import CryptoKit
import OfflineCore
import OfflineMac
import OfflinePhone
import SwiftUI
import WebKit

/// The page of a server as a browser shows it, with its own sign-in: the server on this Mac, or one behind the sign-in of a network.
@MainActor
final class PlainPage: NSObject {
    enum Place {
        case thisMac(String)
        case behindAccess(String)

        var origin: String { switch self { case .thisMac(let origin), .behindAccess(let origin): origin } }
        var isThisMac: Bool { if case .thisMac = self { true } else { false } }
    }

    /// Fixed, so the sign-in lasts although the port may change.
    private static let thisMac = UUID(uuidString: "5D0E3C6A-5B7E-4C0B-9E43-6F1A0C8B2D11")!

    let webView: WKWebView
    private let place: Place
    private weak var shell: Shell?
    private let arrived: () -> Void
    private var waiting: CheckedContinuation<Bool, Never>?
    private var result: Bool?
    private var left: CheckedContinuation<Void, Never>?
    private var leaving: Task<Void, Never>?
    private var files: FilesBridge?
    private var television: (play: AirPlayPlay, view: NSView)?
    /// What the web's own sign-in in this page is asked with by the app itself.
    private static let web = Web(agent: "StremioOfflineMacServer/\(Parts.version)")

    init(_ place: Place, shell: Shell, arrived: @escaping () -> Void = {}) {
        (self.place, self.shell, self.arrived) = (place, shell, arrived)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = WKWebsiteDataStore(forIdentifier: place.isThisMac ? Self.thisMac : Self.identifier(place.origin))
        // Not the name of the app with kept films: this page is the whole client, with a sign-in of its own.
        configuration.applicationNameForUserAgent = "StremioOfflineMacServer/\(Parts.version)"
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsAirPlayForMediaPlayback = true
        configuration.preferences.isElementFullscreenEnabled = true
        if place.isThisMac {
            let locale = (try? JSONEncoder().encode(shell.state.locale)).map { String(decoding: $0, as: UTF8.self) } ?? "null"
            configuration.userContentController.addUserScript(WKUserScript(source: """
                if (location.origin === "\(place.origin)") window.stremioDesktop = Object.freeze({
                  version: 1,
                  locale: \(locale),
                  pickFolder: () => window.webkit.messageHandlers.pickFolder.postMessage(null),
                });
                """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        configuration.userContentController.addUserScript(WKUserScript(
            source: "if (location.origin === \"\(place.origin)\") window.stremioOfflineApp = { airPlay: \(place.isThisMac), files: \(FilesBridge.skills) };",
            injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        let files = FilesBridge(trusts: { [weak self] in self?.trusts($0) == true }, film: { WebAddress.media($0, place.origin) },
                                cookies: { [weak self] in await self?.cookies() ?? [] })
        self.files = files
        configuration.userContentController.addScriptMessageHandler(files, contentWorld: .page, name: FilesBridge.name)
        if place.isThisMac {
            configuration.userContentController.addScriptMessageHandler(FolderAsked(self), contentWorld: .page, name: "pickFolder")
            // A television could not get through the sign-in of a network, so only this Mac's own films go to one.
            configuration.userContentController.addScriptMessageHandler(AirPlayBridge(
                trusts: { [weak self] in self?.trusts($0) == true },
                busy: { [weak self] in self?.television != nil },
                stops: { [weak self] in await self?.stopsUnshared($0) },
                make: { [weak self] in await self?.handOver($0) },
                show: { [weak self] in self?.showTelevision($0) == true },
                hide: { [weak self] in self?.hideTelevision($0) }), contentWorld: .page, name: AirPlayBridge.name)
        }
        configuration.userContentController.addUserScript(WKUserScript(source: Self.whoIsHere, injectionTime: .atDocumentEnd, forMainFrameOnly: true, in: .defaultClient))
        configuration.userContentController.add(ChildTold(self), contentWorld: .defaultClient, name: "child")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.underPageBackgroundColor = .ground
        #if DEBUG
        webView.isInspectable = true
        #endif
        if let url = URL(string: place.origin + "/") { webView.load(URLRequest(url: url)) } else { settle(false) }
    }

    /// Whether the page came.
    func opened() async -> Bool {
        if let result { return result }
        return await withCheckedContinuation { waiting = $0 }
    }

    private func settle(_ came: Bool) {
        guard result == nil else { return }
        result = came
        waiting?.resume(returning: came)
        waiting = nil
    }

    func close() {
        closeTelevision()
        files?.close()
        settle(false)
    }

    // MARK: a film on a television

    /// The television fetches the film itself, and the server answers others only when it is shared.
    private func stopsUnshared(_ film: AirPlayFilm) async -> JSON? {
        guard shell?.televisionOrigin == nil else { return nil }
        let words = Texts(DeskWords.locale)
        // Only an adult changes what the server lets in.
        let opens = shell?.childLocked == false
        let answer = await Dialogs.ask(words("airplay_share_needed"), detail: words("airplay_share_needed_text"),
                                       buttons: (opens ? [DeskWords.text("menu.settings")] : []) + [words("airplay_continue_here")], over: webView.window)
        if opens, answer == .alertFirstButtonReturn { shell?.openSettings() }
        return film.untouched
    }

    private func handOver(_ film: AirPlayFilm) async -> AirPlayPlay? {
        guard let origin = shell?.televisionOrigin, let address = Address(origin), let host = URL(string: origin)?.host() else { return nil }
        let client = Client(address, transport: Self.web, device: DeviceChoices(model: "Mac"))
        client.adopt(webCookies: await cookies().compactMap {
            HTTPCookie(properties: [.name: $0.name, .value: $0.value, .domain: host, .path: "/"])
        })
        let preferences = (try? await client.settings()).map { Preferences(answer: $0) } ?? Preferences()
        return AirPlayPlay(film, client: client, store: nil, pocketServer: nil, preferences: preferences, texts: Texts(preferences.language ?? DeskWords.locale))
    }

    private func showTelevision(_ play: AirPlayPlay) -> Bool {
        guard television == nil, leaving == nil else { return false }
        let view = NSHostingView(rootView: HandedOver(play: play, texts: play.texts))
        view.sizingOptions = []
        view.frame = webView.bounds
        view.autoresizingMask = [.width, .height]
        webView.addSubview(view)
        webView.window?.makeFirstResponder(view)
        television = (play, view)
        return true
    }

    private func hideTelevision(_ play: AirPlayPlay) {
        guard let television, television.play.id == play.id else { return }
        self.television = nil
        television.view.removeFromSuperview()
        webView.window?.makeFirstResponder(webView)
    }

    /// The task ends once the server knows where the film stopped.
    @discardableResult
    private func closeTelevision() -> Task<Void, Never>? {
        guard let play = television?.play else { return nil }
        hideTelevision(play)
        return Task { await play.close() }
    }

    /// An empty page in its place makes the page end its session properly.
    func retire() async {
        guard let blank = URL(string: "about:blank"), result == true else { return }
        await closeTelevision()?.value
        // Asked for twice when the window is closed in the middle of a change of server.
        let leaving = leaving ?? Task {
            await withCheckedContinuation { continuation in
                left = continuation
                webView.load(URLRequest(url: blank))
                Task {
                    try? await Task.sleep(for: .seconds(2))
                    gone()
                }
            }
        }
        self.leaving = leaving
        await leaving.value
    }

    private func gone() {
        left?.resume()
        left = nil
    }

    /// The same for a page that may not be left: it is only told that it goes.
    static func sayGoodbye(_ webView: WKWebView) async {
        webView.callAsyncJavaScript("window.dispatchEvent(new PageTransitionEvent('pagehide'))", arguments: [:], in: nil, in: .page, completionHandler: nil)
        try? await Task.sleep(for: .milliseconds(300))
    }

    static func forgetThisMac() async {
        let store = WKWebsiteDataStore(forIdentifier: thisMac)
        await store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
    }

    /// The sign-ins and everything else the pages of other servers left here.
    static func forgetOthers() async {
        for one in await WKWebsiteDataStore.allDataStoreIdentifiers where one != thisMac {
            await WKWebsiteDataStore(forIdentifier: one).removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(), modifiedSince: .distantPast)
        }
    }

    private static func identifier(_ origin: String) -> UUID {
        var bytes = Array(SHA256.hash(data: Data(("access " + origin).utf8)).prefix(16))
        bytes[6] = bytes[6] & 0x0F | 0x40
        bytes[8] = bytes[8] & 0x3F | 0x80
        return bytes.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
    }

    private func trusts(_ message: WKScriptMessage) -> Bool {
        leaving == nil && message.webView === webView && message.frameInfo.isMainFrame && stays(message.frameInfo.request.url)
    }

    /// What the page itself would ask for a film with.
    private func cookies() async -> [HTTPCookie] {
        guard let film = WebAddress.media("/api/media/", place.origin) else { return [] }
        return WebAddress.cookies(await webView.configuration.websiteDataStore.httpCookieStore.allCookies(), for: film)
    }

    private func stays(_ url: URL?) -> Bool {
        guard let url, let home = URL(string: place.origin) else { return false }
        return url.scheme == home.scheme && url.host()?.lowercased() == home.host()?.lowercased() && url.port == home.port
    }

    /// Asks the server who is signed in, now and after every sign-in. It runs apart from the page, which can neither see it nor answer for it.
    private static let whoIsHere = """
        const ask = async () => {
          try {
            const answer = await fetch("/api/auth/me", { cache: "no-store" });
            const child = answer.status === 200 ? (await answer.json()).child === true : answer.status === 401 ? false : null;
            if (child !== null) window.webkit.messageHandlers.child.postMessage(child);
          } catch {}
        };
        new PerformanceObserver((list) => {
          const paths = list.getEntries().map((entry) => new URL(entry.name).pathname);
          if (paths.some((path) => path.startsWith("/api/auth/") && path !== "/api/auth/me")) void ask();
        }).observe({ type: "resource" });
        void ask();
        """

    fileprivate func told(child message: WKScriptMessage) {
        guard message.webView === webView, message.frameInfo.isMainFrame, stays(message.frameInfo.request.url), let now = message.body as? Bool else { return }
        shell?.child(now)
    }

    fileprivate func pickFolder(_ message: WKScriptMessage) async -> String? {
        guard message.webView === webView, message.frameInfo.isMainFrame, stays(message.frameInfo.request.url) else { return nil }
        return await Dialogs.folder(title: DeskWords.text("folder.pickTitle"), from: nil, over: webView.window)
    }

    private func external(_ url: URL) {
        guard let address = ServerAddress.externalBrowserUrl(url.absoluteString), let url = URL(string: address) else { return }
        NSWorkspace.shared.open(url)
    }
}

extension PlainPage: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if action.shouldPerformDownload { return .download }
        guard action.targetFrame?.isMainFrame != false, let url = action.request.url else { return .allow }
        if leaving != nil || stays(url) { return .allow }
        if !place.isThisMac, ServerAddress.isAccessSignInUrl(url.absoluteString) { return .allow }
        external(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let attached = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().contains("attachment") == true
        return attached || !response.canShowMIMEType ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { SavedFiles.shared.take(download, over: webView.window) }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { SavedFiles.shared.take(download, over: webView.window) }

    /// Another page knows nothing of the film the last one had open.
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        closeTelevision()
        files?.close()
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if leaving != nil { return gone() }
        settle(true)
        guard stays(webView.url), webView.url?.path().hasPrefix("/cdn-cgi/") != true else { return }
        arrived()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        closeTelevision()
        files?.close()
        webView.reload()
    }

    private func failed(_ error: Error) {
        let code = (error as NSError).code
        // Called off for another page, or turned into a download.
        guard leaving == nil, code != NSURLErrorCancelled, code != 102 else { return }
        if result == nil { settle(false) } else { shell?.pageFailed() }
    }
}

extension PlainPage: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if stays(url) { webView.load(action.request) } else { external(url) }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        await Dialogs.say(message, close: DeskWords.system("OK"), over: webView.window)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        await Dialogs.confirm(message, yes: DeskWords.system("OK"), no: DeskWords.text("quit.cancel"), over: webView.window)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?, initiatedByFrame frame: WKFrameInfo) async -> String? {
        await Dialogs.type(prompt, defaultText, yes: DeskWords.system("OK"), no: DeskWords.text("quit.cancel"), over: webView.window)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        await Dialogs.files(parameters, over: webView.window)
    }
}

private final class FolderAsked: NSObject, WKScriptMessageHandlerWithReply {
    weak var page: PlainPage?

    init(_ page: PlainPage) { self.page = page }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        (await page?.pickFolder(message) ?? NSNull(), nil)
    }
}

private final class ChildTold: NSObject, WKScriptMessageHandler {
    weak var page: PlainPage?

    init(_ page: PlainPage) { self.page = page }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) { page?.told(child: message) }
}
