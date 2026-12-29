import Combine
import CryptoKit
import OfflineCore
import OfflinePhone
import SwiftUI
import UIKit
import WebKit

/// What the web wants its bars to show. The app draws them, the web decides.
struct BarState: Equatable {
    /// None while a person or a row covers the page.
    var selected: Page?
    var downloads = 0
    var following = 0
    var showsAddons = false
    /// None until they are known.
    var addons: Int?
    var collapsed: Bool
    /// The size of the interface chosen in the web's settings.
    var scale: CGFloat = 1

    func badge(_ page: Page) -> Int { page == .downloads ? downloads : page == .following ? following : 0 }
}

/// What of the web can lie over the whole page. A question is a small box in the middle of it.
enum Cover: String { case player, dialog, question }

@MainActor
final class WebBrowser: NSObject, ObservableObject {
    let webView: WKWebView
    @Published var offline = false
    @Published var downloadError: String?
    @Published private(set) var bars: BarState
    /// The top bar steps aside while a listing is scrolled.
    @Published private(set) var folded = false
    /// Where the web is, or was before a person or a row covered it.
    private(set) var activePage: Page
    @Published private(set) var shown = false
    /// The page has not come to life for a while, though nobody says that the server is away.
    @Published private(set) var slow = false
    private var watch: Task<Void, Never>?
    /// What of the web lies over the whole page.
    @Published private(set) var cover: Cover?
    /// How much of the top left corner the buttons of an iPad window take.
    @Published var windowButtons: CGFloat = 0 {
        didSet { if windowButtons != oldValue { tellButtons() } }
    }

    /// The address the pages come from: the server's, or this device's own.
    private let base: String
    private let session: Session
    private let start: Page
    private let store: WKWebsiteDataStore
    private var messageBridge: MessageBridge!
    private var cookieBridge: CookieBridge!
    private var shelfBridge: ShelfBridge?
    private var scheme: PocketScheme?
    private var prepared = false
    private var reported = false
    private var processEnded = false
    private var pending: URL?
    private var lastRequested: URL?
    /// The account the page last said it shows; unknown before it speaks.
    private var said: (name: String?, id: String?)?
    private var foreign: Bool { if let said { !session.pocket && !session.shows(said.name, id: said.id) } else { false } }
    private var pocketWaits = false
    private var downloads: [ObjectIdentifier: (file: URL, folder: URL)] = [:]

    init(_ session: Session, start: Page, collapsed: Bool, initialQuery: String? = nil) {
        self.session = session
        self.start = start
        activePage = start
        bars = BarState(selected: start, collapsed: collapsed)
        base = session.pocket ? PocketScheme.base : session.client.address.base
        let identifier = Self.identifier(session.pocket ? session.client.address.base + "\n" + session.account.name : session.client.address.base)
        let dataStore = WKWebsiteDataStore(forIdentifier: identifier)
        store = dataStore
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let model = UIDevice.current.userInterfaceIdiom == .pad ? "Pad" : "Phone"
        configuration.applicationNameForUserAgent = "Mobile/15E148 StremioOffline\(model)/\(version)"
        configuration.allowsInlineMediaPlayback = true
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsPictureInPictureMediaPlayback = true
        configuration.allowsAirPlayForMediaPlayback = true
        configuration.preferences.isElementFullscreenEnabled = true
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        // Pages of the server show the kept films too, so their pictures and films have an address there as well.
        let device = (session.keeper?.store).map { PocketServer($0, version: version) }
        if let device {
            let scheme = PocketScheme(device)
            configuration.setURLSchemeHandler(scheme, forURLScheme: PocketScheme.name)
            self.scheme = scheme
        }
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()

        messageBridge = MessageBridge(owner: self)
        configuration.userContentController.add(messageBridge, name: "stremioOffline")
        if !session.pocket, let device {
            shelfBridge = ShelfBridge(PocketShelf(device, base: PocketScheme.base), owner: self)
            configuration.userContentController.addScriptMessageHandler(shelfBridge!, contentWorld: .page, name: "stremioPocket")
        }
        if let left = session.recoveryLeft, left <= 3,
           let words = try? JSONEncoder().encode(session.texts.count("auth_recovery_low", left)) {
            // The web shows this once after its own sign-in; here the app has signed in.
            let script = """
            if (!sessionStorage.getItem("app-notice")) {
              sessionStorage.setItem("app-notice", "1");
              sessionStorage.setItem("two-factor-notice", \(String(decoding: words, as: UTF8.self)));
            }
            """
            configuration.userContentController.addUserScript(
                WKUserScript(source: script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        }
        cookieBridge = CookieBridge(owner: self)
        dataStore.httpCookieStore.add(cookieBridge)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = UIColor(red: 11 / 255, green: 14 / 255, blue: 19 / 255, alpha: 1)
        webView.underPageBackgroundColor = webView.scrollView.backgroundColor
        #if DEBUG
        webView.isInspectable = true
        #endif

        if !session.pocket {
            session.cookiesChanged = { [weak self] in
                Task { @MainActor in await self?.putCookies() }
            }
        }
        Task { await prepare(initialQuery: initialQuery) }
    }

    func open(_ target: WebAddress.Target) {
        guard let url = address(target) else { return }
        lastRequested = url
        if case .page(let page) = target { (activePage, bars.selected) = (page, page) }
        if !prepared {
            pending = url
            return
        }
        if reported, !processEnded {
            guard let query = url.query else { return }
            let webView = webView
            webView.callAsyncJavaScript(
                "window.dispatchEvent(new CustomEvent(\"stremio-offline-open\", { detail: query }));",
                arguments: ["query": query], in: nil, in: .page,
                completionHandler: { [weak self] result in
                    if case .failure = result {
                        Task { @MainActor in self?.load(url) }
                    }
                }
            )
        } else {
            load(url)
        }
    }

    private func address(_ target: WebAddress.Target) -> URL? {
        session.pocket ? URL(string: base + "/" + WebAddress.query(target)) : WebAddress.url(base, target)
    }

    private func stays(_ url: URL) -> Bool { session.pocket ? PocketScheme.holds(url) : WebAddress.stays(url, base) }

    private func tellButtons() {
        webView.evaluateJavaScript("document.documentElement.style.setProperty(\"--window-buttons\", \"\(Int(windowButtons))px\")")
    }

    /// A tap on the bars is a tap beside whatever menu the web has open.
    func closeMenus() {
        webView.evaluateJavaScript("document.body.click()")
    }

    func toggleSidebar() {
        webView.evaluateJavaScript("window.dispatchEvent(new CustomEvent(\"stremio-offline-sidebar\"))")
    }

    func retry() async {
        offline = false
        if !prepared {
            await prepare()
        } else {
            await putCookies()
            load(webView.url ?? lastRequested ?? address(.page(activePage)))
        }
    }

    func clear() async {
        await clearStore()
    }

    private func prepare(initialQuery: String? = nil) async {
        if prepared { return }
        let defaults = UserDefaults.standard
        if session.pocket {
            // The store is the account's own, so there is nobody else's data to clear and no cookie to give.
        } else if defaults.string(forKey: ownerKey) == session.account.name {
            await removeCookies()
        } else {
            await clearStore()
            defaults.set(session.account.name, forKey: ownerKey)
        }
        if !session.pocket { await putCookies() }
        prepared = true
        let target = pending ?? initialLoad(initialQuery)
        pending = nil
        if let target { load(target) }
    }

    /// Whose data the store holds, so that another account never meets it.
    private var ownerKey: String { "web-owner " + session.client.address.base }

    private func initialLoad(_ query: String?) -> URL? {
        if let query, let url = URL(string: base + (session.pocket ? "/?" : "?") + query) { return url }
        return address(.page(start))
    }

    private func load(_ url: URL?) {
        guard let url, prepared else {
            pending = url
            return
        }
        lastRequested = url
        offline = false
        reported = false
        cover = nil
        folded = false
        processEnded = false
        slow = false
        watch?.cancel()
        watch = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled, let self, !self.reported else { return }
            self.slow = true
        }
        webView.load(URLRequest(url: url))
    }

    private func putCookies() async {
        if session.pocket { return }
        for cookie in session.cookiesForWeb() {
            await withCheckedContinuation { continuation in
                store.httpCookieStore.setCookie(cookie) { continuation.resume() }
            }
        }
    }

    private func clearStore() async {
        let store = store
        await withCheckedContinuation { continuation in
            store.removeData(ofTypes: WKWebsiteDataStore.allWebsiteDataTypes(),
                             modifiedSince: .distantPast) { continuation.resume() }
        }
        await removeCookies()
        UserDefaults.standard.removeObject(forKey: ownerKey)
    }

    private func removeCookies() async {
        for cookie in await allCookies() {
            await withCheckedContinuation { continuation in
                store.httpCookieStore.delete(cookie) { continuation.resume() }
            }
        }
    }

    private func allCookies() async -> [HTTPCookie] {
        await withCheckedContinuation { continuation in
            store.httpCookieStore.getAllCookies { continuation.resume(returning: $0) }
        }
    }

    fileprivate func cookiesChanged() {
        if session.pocket { return }
        Task { @MainActor in
            session.take(webCookies: await allCookies())
        }
    }

    fileprivate func received(_ message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame,
              let url = webView.url ?? message.frameInfo.request.url,
              stays(url),
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }
        // Another account in the page gets nothing of this one's until the app has followed it.
        if type == "session" {
            said = (body["account"] as? String, body["id"] as? String)
            scheme?.closed = foreign
        }
        switch type {
        case "pocket", "drop", "mobile", "lit", "keep", "next", "nextOff", "list", "listOff", "trip", "tripOff":
            if foreign { return }
        default: break
        }
        switch type {
        case "session" where session.pocket:
            (reported, shown, slow) = (true, true, false)
        case "pocket":
            tellPocket()
        case "drop":
            let ids = JSON(body["ids"]).items.compactMap(\.text)
            if body["watched"] as? Bool == true { Task { await session.keeper?.dropWatched(ids) } }
            else { session.keeper?.drop(ids, unfinished: body["unfinished"] as? Bool == true) }
        case "unreachable":
            Task { await session.pageFoundNoServer() }
        case "mobile":
            session.keeper?.allowMobile(body["allowed"] as? Bool == true)
        case "lit":
            session.keeper?.stayLit(body["on"] as? Bool == true)
        case "keep":
            guard let keeper = session.keeper else { return }
            keeper.keep(JSON(body["titles"]).items)
        case "next":
            session.keeper?.follow(JSON(body["show"]))
        case "nextOff":
            if let id = body["id"] as? String { session.keeper?.unfollow(id) }
        case "list":
            session.keeper?.keepList(JSON(body["list"]))
        case "listOff":
            if let id = body["id"] as? String { session.keeper?.dropList(id) }
        case "trip":
            session.keeper?.pack(JSON(body["trip"]))
        case "tripOff":
            session.keeper?.endTrip(keep: body["keep"] as? Bool == true)
        case "session":
            let account = body["account"] as? String
            let again = reported
            Task { @MainActor in
                let now = await allCookies()
                let current = webView.url ?? url
                guard stays(current) else { return }
                session.take(webCookies: now)
                reported = true
                shown = true
                slow = false
                let signedOut = account == nil && !now.contains {
                    $0.name == Client.sessionCookie && !$0.value.isEmpty
                }
                if signedOut {
                    await clearStore()
                    await putCookies()
                }
                await session.webSaid(account, id: body["id"] as? String, again: again)
            }
        case "language":
            guard let language = body["language"] as? String else { return }
            Task { await session.webSpeaks(language) }
        case "frame":
            let page = (body["view"] as? String).flatMap(Page.init)
            if let page { activePage = page }
            bars = BarState(selected: page, downloads: body["downloads"] as? Int ?? 0,
                            following: body["following"] as? Int ?? 0,
                            showsAddons: body["addons"] != nil, addons: body["addons"] as? Int,
                            collapsed: body["collapsed"] as? Bool ?? bars.collapsed,
                            scale: body["scale"] as? Double ?? 1)
        case "fold":
            folded = body["folded"] as? Bool == true
        case "cover":
            cover = (body["by"] as? String).flatMap(Cover.init)
        default:
            break
        }
    }

    /// Tells the web what is in this device, and again after every change, though not oftener than it can be read.
    private func tellPocket() {
        guard !foreign, let keeper = session.keeper else { return }
        let words = withObservationTracking {
            String(decoding: JSON.object(["titles": keeper.listed, "network": keeper.network, "shows": keeper.followed, "lists": keeper.keptLists, "trip": keeper.tripTold]).data, as: UTF8.self)
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self, !self.pocketWaits else { return }
                self.pocketWaits = true
                try? await Task.sleep(for: .milliseconds(500))
                self.pocketWaits = false
                self.tellPocket()
            }
        }
        webView.callAsyncJavaScript(
            """
            const { titles, network, shows, lists, trip } = JSON.parse(words);
            window.dispatchEvent(new CustomEvent("stremio-offline-pocket-trip", { detail: trip ?? null }));
            window.dispatchEvent(new CustomEvent("stremio-offline-pocket-lists", { detail: lists }));
            window.dispatchEvent(new CustomEvent("stremio-offline-pocket-next", { detail: shows }));
            window.dispatchEvent(new CustomEvent("stremio-offline-pocket-network", { detail: network }));
            window.dispatchEvent(new CustomEvent("stremio-offline-pocket", { detail: titles }));
            """,
            arguments: ["words": words], in: nil, in: .page, completionHandler: nil)
    }

    /// Whether a message comes from the server's own page and nothing inside or instead of it.
    fileprivate func trusts(_ message: WKScriptMessage) -> Bool {
        guard !foreign, message.frameInfo.isMainFrame, let url = webView.url ?? message.frameInfo.request.url else { return false }
        return stays(url)
    }

    /// What was watched from this device reaches the server before the page asks it again, unless the server takes long.
    fileprivate func tellServer() async {
        guard let keeper = session.keeper else { return }
        await PocketKeeper.wait(seconds: 4) { await keeper.report() }
    }

    /// Where a film was left on another device, asked before it starts from this one.
    fileprivate func askPlace(_ address: String) async {
        guard let keeper = session.keeper, let key = PocketShelf.progressKey(address) else { return }
        await PocketKeeper.wait(seconds: 3) { await keeper.refreshPlace(key) }
    }

    private func external(_ url: URL) {
        let allowed = ["http", "https", "mailto", "youtube", "webcal"]
        guard let scheme = url.scheme?.lowercased(), allowed.contains(scheme) else { return }
        UIApplication.shared.open(url)
    }

    private func presenter() -> UIViewController? {
        var top = webView.window?.rootViewController
        while let next = top?.presentedViewController { top = next }
        return top
    }

    private func present(_ alert: UIAlertController, completion: @escaping () -> Void) {
        guard let top = presenter() else {
            completion()
            return
        }
        top.present(alert, animated: true)
    }

    private func receiveDownload(_ download: WKDownload, file: URL, folder: URL) {
        downloads[ObjectIdentifier(download)] = (file, folder)
    }

    private func share(_ download: WKDownload) {
        guard let found = downloads.removeValue(forKey: ObjectIdentifier(download)) else { return }
        guard let top = presenter() else {
            try? FileManager.default.removeItem(at: found.folder)
            downloadError = session.texts("err_follow_download_failed")
            return
        }
        let sheet = UIActivityViewController(activityItems: [found.file], applicationActivities: nil)
        sheet.popoverPresentationController?.sourceView = top.view
        sheet.popoverPresentationController?.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY,
                                                                 width: 1, height: 1)
        sheet.completionWithItemsHandler = { _, _, _, _ in
            try? FileManager.default.removeItem(at: found.folder)
        }
        top.present(sheet, animated: true)
    }

    private func failDownload(_ download: WKDownload) {
        if let found = downloads.removeValue(forKey: ObjectIdentifier(download)) {
            try? FileManager.default.removeItem(at: found.folder)
        }
        downloadError = session.texts("err_follow_download_failed")
    }

    private static func identifier(_ base: String) -> UUID {
        let digest = SHA256.hash(data: Data(base.utf8))
        let hex = digest.prefix(16).map { byte in
            let text = String(byte, radix: 16)
            return byte < 16 ? "0" + text : text
        }.joined()
        let formatted = "\(hex.prefix(8))-\(hex.dropFirst(8).prefix(4))-\(hex.dropFirst(12).prefix(4))-\(hex.dropFirst(16).prefix(4))-\(hex.dropFirst(20))"
        return UUID(uuidString: formatted)!
    }
}

extension WebBrowser: WKScriptMessageHandler {
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        received(message)
    }
}

extension WebBrowser: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        if action.shouldPerformDownload {
            decisionHandler(.download)
        } else if action.targetFrame?.isMainFrame == false {
            decisionHandler(.allow)
        } else if let url = action.request.url, !stays(url) {
            external(url)
            decisionHandler(.cancel)
        } else {
            decisionHandler(.allow)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        let attachment = (response.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition")?.lowercased().contains("attachment") == true
        decisionHandler(attachment || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        download.delegate = self
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        offline = false
        shown = true
        if windowButtons > 0 { tellButtons() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        processEnded = true
        let url = webView.url ?? lastRequested ?? address(.page(activePage))
        Task { @MainActor in
            await putCookies()
            load(url)
        }
    }

    private func failed(_ error: Error) {
        let error = error as NSError
        guard error.code != NSURLErrorCancelled, error.code != 102 else { return }
        offline = true
    }
}

extension WebBrowser: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard let url = action.request.url else { return nil }
        if stays(url) {
            webView.load(action.request)
        } else {
            external(url)
        }
        return nil
    }

    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        let alert = UIAlertController(title: message, message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: session.texts("common_close"), style: .default) { _ in completionHandler() })
        present(alert, completion: completionHandler)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        let alert = UIAlertController(title: message, message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: session.texts("common_cancel"), style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: session.texts("pair_inspect"), style: .default) { _ in completionHandler(true) })
        present(alert) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        let alert = UIAlertController(title: prompt, message: nil, preferredStyle: .alert)
        alert.addTextField { field in field.text = defaultText }
        alert.addAction(UIAlertAction(title: session.texts("common_cancel"), style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: session.texts("pair_inspect"), style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        present(alert) { completionHandler(nil) }
    }
}

extension WebBrowser: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let folder = FileManager.default.temporaryDirectory
            .appendingPathComponent("StremioOfflineDownloads-\(UUID().uuidString)", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
            let name = URL(fileURLWithPath: suggestedFilename).lastPathComponent
            let file = folder.appendingPathComponent(name.isEmpty ? UUID().uuidString : name)
            receiveDownload(download, file: file, folder: folder)
            completionHandler(file)
        } catch {
            completionHandler(nil)
            failDownload(download)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        share(download)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        failDownload(download)
    }
}

private final class MessageBridge: NSObject, WKScriptMessageHandler {
    weak var owner: WebBrowser?
    init(owner: WebBrowser) { self.owner = owner }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        Task { @MainActor in owner?.received(message) }
    }
}

/// Answers the page's questions about what is in this device. The page cannot ask the device's address itself:
/// a page that came over HTTPS may show pictures and films from it, but not read from it.
private final class ShelfBridge: NSObject, WKScriptMessageHandlerWithReply {
    private let shelf: PocketShelf
    weak var owner: WebBrowser?

    init(_ shelf: PocketShelf, owner: WebBrowser) { (self.shelf, self.owner) = (shelf, owner) }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let owner, owner.trusts(message), let said = message.body as? [String: Any],
              let method = said["method"] as? String, let address = said["address"] as? String else { return (nil, "refused") }
        let body = (said["body"] as? String).flatMap { try? JSON(data: Data($0.utf8)) } ?? .null
        let shelf = shelf
        if method == "GET" { await owner.askPlace(address) }
        let answer = await Task.detached(priority: .userInitiated) { shelf.answer(method, address, body) }.value
        if method != "GET", address.hasPrefix("/api/progress") || address.hasPrefix("/api/watched") { await owner.tellServer() }
        switch answer.body {
        case .json(let value): return (["status": answer.status, "body": String(decoding: value.data, as: UTF8.self)], nil)
        case .file(let file): return (["status": answer.status, "body": (try? String(contentsOf: file, encoding: .utf8)) ?? ""], nil)
        case .none: return (["status": answer.status], nil)
        }
    }
}

private final class CookieBridge: NSObject, WKHTTPCookieStoreObserver {
    weak var owner: WebBrowser?
    init(owner: WebBrowser) { self.owner = owner }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor in owner?.cookiesChanged() }
    }
}

struct WebSurface: UIViewRepresentable {
    let browser: WebBrowser

    func makeUIView(context: Context) -> WKWebView { browser.webView }
    func updateUIView(_ webView: WKWebView, context: Context) {}
}
