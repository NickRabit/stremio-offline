import AppKit
import CryptoKit
import OfflineMac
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
    private var leaving = false
    private var checking: Task<Void, Never>?
    private var files: [ObjectIdentifier: String] = [:]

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
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        if place.isThisMac { configuration.userContentController.addScriptMessageHandler(FolderAsked(self), contentWorld: .page, name: "pickFolder") }
        configuration.websiteDataStore.httpCookieStore.add(self)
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
        checking?.cancel()
        settle(false)
        webView.configuration.websiteDataStore.httpCookieStore.remove(self)
    }

    /// An empty page in its place makes the page end its session properly.
    func retire() async {
        guard let blank = URL(string: "about:blank"), result == true else { return }
        leaving = true
        await withCheckedContinuation { continuation in
            left = continuation
            webView.load(URLRequest(url: blank))
            Task {
                try? await Task.sleep(for: .seconds(2))
                gone()
            }
        }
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

    private static func identifier(_ origin: String) -> UUID {
        var bytes = Array(SHA256.hash(data: Data(("access " + origin).utf8)).prefix(16))
        bytes[6] = bytes[6] & 0x0F | 0x40
        bytes[8] = bytes[8] & 0x3F | 0x80
        return bytes.withUnsafeBytes { UUID(uuid: $0.loadUnaligned(as: uuid_t.self)) }
    }

    private func stays(_ url: URL?) -> Bool {
        guard let url, let home = URL(string: place.origin) else { return false }
        return url.scheme == home.scheme && url.host()?.lowercased() == home.host()?.lowercased() && url.port == home.port
    }

    /// The server is asked who is signed in, not the page.
    private func lookWhoIsHere() {
        checking?.cancel()
        checking = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(300))
            guard let self, !Task.isCancelled, let url = URL(string: place.origin + "/api/auth/me") else { return }
            let cookies = await webView.configuration.websiteDataStore.httpCookieStore.allCookies().filter { $0.domain == url.host() || $0.domain == "." + (url.host() ?? "") }
            var request = URLRequest(url: url, timeoutInterval: 5)
            for (name, value) in HTTPCookie.requestHeaderFields(with: cookies) { request.setValue(value, forHTTPHeaderField: name) }
            request.httpShouldHandleCookies = false
            guard let (body, answer) = try? await URLSession.shared.data(for: request), let http = answer as? HTTPURLResponse, !Task.isCancelled else { return }
            if http.statusCode == 401 { shell?.child(false) }
            guard http.statusCode == 200, let account = try? JSONSerialization.jsonObject(with: body) as? [String: Any] else { return }
            shell?.child(account["child"] as? Bool == true)
        }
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

extension PlainPage: WKHTTPCookieStoreObserver {
    nonisolated func cookiesDidChange(in cookieStore: WKHTTPCookieStore) { Task { @MainActor in lookWhoIsHere() } }
}

extension PlainPage: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        if action.shouldPerformDownload { return .download }
        guard action.targetFrame?.isMainFrame != false, let url = action.request.url else { return .allow }
        if leaving || stays(url) { return .allow }
        if !place.isThisMac, ServerAddress.isAccessSignInUrl(url.absoluteString) { return .allow }
        external(url)
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        let attached = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().contains("attachment") == true
        return attached || !response.canShowMIMEType ? .download : .allow
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) { download.delegate = self }
    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) { download.delegate = self }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        if leaving { return gone() }
        settle(true)
        guard stays(webView.url), webView.url?.path().hasPrefix("/cdn-cgi/") != true else { return }
        arrived()
        lookWhoIsHere()
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { failed(error) }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { webView.reload() }

    private func failed(_ error: Error) {
        let code = (error as NSError).code
        // Called off for another page, or turned into a download.
        guard !leaving, code != NSURLErrorCancelled, code != 102 else { return }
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

extension PlainPage: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        guard let place = await Dialogs.destination(suggestedFilename, over: webView.window) else { return nil }
        files[ObjectIdentifier(download)] = place.lastPathComponent
        shell?.saving(1)
        return place
    }

    func downloadDidFinish(_ download: WKDownload) { ended(download, ok: true) }
    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) { ended(download, ok: false) }

    private func ended(_ download: WKDownload, ok: Bool) {
        guard let name = files.removeValue(forKey: ObjectIdentifier(download)) else { return }
        shell?.saving(-1)
        shell?.saved(name, ok: ok)
    }
}

private final class FolderAsked: NSObject, WKScriptMessageHandlerWithReply {
    weak var page: PlainPage?

    init(_ page: PlainPage) { self.page = page }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        (await page?.pickFolder(message) ?? NSNull(), nil)
    }
}
