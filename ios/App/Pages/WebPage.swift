import Combine
import CryptoKit
import OfflineCore
import OfflineDirect
import OfflinePhone
import SwiftUI
import WebKit
#if canImport(UIKit)
import UIKit
#endif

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

struct PageLeave: Sendable {
    let busy: Bool
    let stand: PageStand?

    static let free = PageLeave(busy: false, stand: nil)
}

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
    @Published private(set) var loaded = false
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
    let session: Session
    private let start: Page
    private let entrance: Entrance
    private weak var coordinator: FrameCoordinator?
    private let store: WKWebsiteDataStore
    private var messageBridge: MessageBridge!
    private var cookieBridge: CookieBridge!
    private var shelfBridge: ShelfBridge?
    private var filesBridge: FilesBridge?
    private var airPlayBridge: AirPlayBridge?
    private var scheme: PocketScheme?
    private var prepared = false
    private var reported = false
    private var processEnded = false
    private var pending: URL?
    private var lastRequested: URL?
    private var lastPlace: PagePlace?
    private var reportedPlace: PagePlace?
    /// The account the page last said it shows; unknown before it speaks.
    private var said: (name: String?, id: String?)?
    private var foreign: Bool { if let said { !session.pocket && !session.shows(said.name, id: said.id) } else { false } }
    private var namedRight = false
    private var sessionHandled = false
    private var fallbackElapsed = false
    private var saidPlaced = false
    private var placedWait: Task<Void, Never>?
    private var arrived = false
    private var recoveringCover = false
    private var pageSentCover = false
    @Published private(set) var isShown: Bool
    @Published private(set) var television: AirPlayPlay?
    /// A menu or a sheet of the app is open over the page, so the page cannot be changed under it.
    var menuOpen = false
    /// Set where the app chooses servers in a place of its own.
    var choosesServer: (() -> Void)?
    private var pocketWaits = false
    private var downloads: [ObjectIdentifier: (file: URL, folder: URL)] = [:]

    init(_ session: Session, start: Page, collapsed: Bool, initialQuery: String? = nil,
         shown: Bool, entrance: Entrance, coordinator: FrameCoordinator) {
        self.session = session
        self.start = start
        self.entrance = entrance
        self.coordinator = coordinator
        isShown = shown
        activePage = start
        bars = BarState(selected: start, collapsed: collapsed)
        base = session.pocket ? PocketScheme.base : session.client.address.base
        #if canImport(UIKit)
        let whose = session.account.name
        #else
        let whose = session.account.raw["id"].text ?? session.account.name
        #endif
        let identifier = Self.identifier(session.pocket ? session.client.address.base + "\n" + whose : session.client.address.base)
        let dataStore = WKWebsiteDataStore(forIdentifier: identifier)
        store = dataStore
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = dataStore
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        #if canImport(UIKit)
        let model = UIDevice.current.userInterfaceIdiom == .pad ? "Pad" : "Phone"
        configuration.applicationNameForUserAgent = "Mobile/15E148 StremioOffline\(model)/\(version)"
        configuration.allowsInlineMediaPlayback = true
        configuration.allowsPictureInPictureMediaPlayback = true
        #else
        configuration.applicationNameForUserAgent = "StremioOfflineMac/\(version)"
        #endif
        configuration.mediaTypesRequiringUserActionForPlayback = []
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
        if !session.pocket {
            filesBridge = FilesBridge(trusts: { [weak self] in self?.trusts($0) == true }, film: { [weak self] in self?.media($0) },
                                      cookies: { [weak self] in self?.cookiesForMedia() ?? [] })
            configuration.userContentController.addScriptMessageHandler(filesBridge!, contentWorld: .page, name: FilesBridge.name)
        }
        airPlayBridge = AirPlayBridge(
            trusts: { [weak self] in self?.trusts($0) == true },
            busy: { [weak self] in self?.television != nil },
            make: { [weak self] film in
                guard let self else { return nil }
                let session = self.session, keeper = session.keeper
                return AirPlayPlay(film, client: session.client, store: keeper?.store, pocketServer: device, preferences: session.preferences,
                                   texts: session.texts, report: { await keeper?.report() })
            },
            show: { [weak self] in self?.showTelevision($0) == true },
            hide: { [weak self] in self?.hideTelevision($0) })
        configuration.userContentController.addScriptMessageHandler(airPlayBridge!, contentWorld: .page, name: AirPlayBridge.name)
        // The page offers only what the app says it can do.
        configuration.userContentController.addUserScript(
            WKUserScript(source: "window.stremioOfflineApp = { changesServer: true, airPlay: true, files: \(FilesBridge.skills) };", injectionTime: .atDocumentStart, forMainFrameOnly: true))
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
        #if canImport(UIKit)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = UIColor(red: 11 / 255, green: 14 / 255, blue: 19 / 255, alpha: 1)
        webView.underPageBackgroundColor = webView.scrollView.backgroundColor
        #else
        webView.underPageBackgroundColor = NSColor(srgbRed: 11 / 255, green: 14 / 255, blue: 19 / 255, alpha: 1)
        #endif
        #if DEBUG
        webView.isInspectable = true
        #endif

        if !session.pocket {
            session.cookiesChanged = { [weak self] in
                Task { @MainActor in
                    guard let self, self.belongs else { return }
                    await self.putCookies()
                }
            }
        }
        Task { await prepare(initialQuery: initialQuery) }
    }

    deinit {
        placedWait?.cancel()
        let store = store, bridge = cookieBridge
        Task { @MainActor in if let bridge { store.httpCookieStore.remove(bridge) } }
    }

    var belongs: Bool { entrance.contains(session) }

    func setShown(_ value: Bool) {
        guard isShown != value else { return }
        isShown = value
        if value {
            reportPlace()
            if let stand = entrance.takeStand(for: session) { handOver(stand) }
        } else {
            closeTelevision()
        }
    }

    private func handOver(_ stand: PageStand) {
        guard isShown, belongs else { return }
        webView.callAsyncJavaScript(
            "window.stremioOfflineStand?.(stand);",
            arguments: ["stand": stand.json.raw], in: nil, in: .page,
            completionHandler: { _ in }
        )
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

    /// The page opens a scanned code from its address as it loads; servers of every age know that.
    func open(scanned query: String) { load(URL(string: base + query)) }

    private func address(_ target: WebAddress.Target) -> URL? {
        session.pocket ? URL(string: base + "/" + WebAddress.query(target)) : WebAddress.url(base, target)
    }

    private func address(_ place: PagePlace) -> URL? {
        session.pocket ? URL(string: base + "/" + WebAddress.query(place)) : WebAddress.url(base, place)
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
        guard belongs else { return }
        offline = false
        if !prepared {
            await prepare()
        } else {
            await putCookies()
            load(webView.url ?? lastRequested ?? address(.page(activePage)))
        }
    }

    func clear() async {
        closeTelevision()
        await clearStore()
    }

    private func showTelevision(_ play: AirPlayPlay) -> Bool {
        guard television == nil else { return false }
        television = play
        return true
    }

    private func hideTelevision(_ play: AirPlayPlay) {
        if television?.id == play.id { television = nil }
    }

    /// The task ends once the server knows where the film stopped.
    @discardableResult
    func closeTelevision() -> Task<Void, Never>? {
        guard let play = television else { return nil }
        television = nil
        return Task { await play.close() }
    }

    private func prepare(initialQuery: String? = nil) async {
        if prepared { return }
        guard belongs else { return }
        let defaults = UserDefaults.standard, before = defaults.string(forKey: ownerKey)
        // By its id: an account can be deleted and another one made with the same name. Older versions wrote down the name.
        let owner = session.account.raw["id"].text ?? session.account.name
        if session.pocket {
            // The store is the account's own, so there is nobody else's data to clear and no cookie to give.
        } else if before == owner || before == session.account.name {
            await removeCookies()
        } else {
            await clearStore()
        }
        if !session.pocket, before != owner { defaults.set(owner, forKey: ownerKey) }
        guard belongs else { return }
        if !session.pocket { await putCookies() }
        prepared = true
        let target = pending ?? initialLoad(initialQuery)
        pending = nil
        if let target { load(target) }
    }

    /// Whose data the store holds, so that another account never meets it.
    private var ownerKey: String { "web-owner " + session.client.address.base }

    private func initialLoad(_ query: String?) -> URL? {
        if let query {
            let suffix = query.hasPrefix("?") ? query : "?" + query
            if let url = URL(string: base + (session.pocket ? "/" : "") + suffix) { return url }
        }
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
        if cover == .player {
            recoveringCover = true
            pageSentCover = false
        } else {
            cover = nil
            recoveringCover = false
        }
        folded = false
        if processEnded { loaded = false }
        processEnded = false
        slow = false
        said = nil
        namedRight = false
        sessionHandled = false
        fallbackElapsed = false
        saidPlaced = false
        arrived = false
        placedWait?.cancel()
        placedWait = nil
        watch?.cancel()
        watch = Task { [weak self] in
            try? await Task.sleep(for: .seconds(5))
            guard !Task.isCancelled, let self, !self.reported else { return }
            self.slow = true
        }
        webView.load(URLRequest(url: url))
    }

    private func putCookies() async {
        guard belongs, !session.pocket else { return }
        for cookie in session.cookiesForWeb() {
            guard belongs else { return }
            await withCheckedContinuation { continuation in
                store.httpCookieStore.setCookie(cookie) { continuation.resume() }
            }
            guard belongs else { return }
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
        guard belongs, !session.pocket else { return }
        Task { @MainActor [weak self] in
            guard let self, self.belongs else { return }
            let cookies = await self.allCookies()
            guard self.belongs else { return }
            self.session.take(webCookies: cookies)
        }
    }

    fileprivate func received(_ message: WKScriptMessage) {
        guard belongs, message.frameInfo.isMainFrame,
              let url = webView.url ?? message.frameInfo.request.url,
              stays(url),
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else { return }
        // Another account in the page gets nothing of this one's until the app has followed it.
        if type == "session" {
            let account = body["account"] as? String
            let id = body["id"] as? String
            if !isShown, !session.shows(account, id: id) {
                failedArrival()
                return
            }
            said = (account, id)
            if session.shows(account, id: id) { pageNamed() }
            scheme?.closed = foreign
        }
        switch type {
        case "pocket", "drop", "mobile", "lit", "keep", "next", "nextOff", "list", "listOff", "trip", "tripOff":
            if foreign { return }
        default: break
        }
        switch type {
        case "session" where session.pocket:
            (reported, loaded, slow) = (true, true, false)
            sessionHandled = true
            finishArrivalIfReady()
        case "signOut" where session.pocket:
            guard isShown, belongs else { return }
            Task {
                await clear()
                await entrance.signOut()
            }
        case "pocket":
            tellPocket()
        case "drop":
            let ids = JSON(body["ids"]).items.compactMap(\.text)
            guard let keeper = session.keeper else { return }
            if body["watched"] as? Bool == true {
                Task {
                    let kept = await keeper.dropWatched(ids)
                    guard belongs, !foreign, session.keeper === keeper else { return }
                    webView.callAsyncJavaScript(
                        "window.dispatchEvent(new CustomEvent('stremio-offline-pocket-kept', { detail: kept }))",
                        arguments: ["kept": kept], in: nil, in: .page, completionHandler: nil)
                }
            } else { keeper.drop(ids, unfinished: body["unfinished"] as? Bool == true) }
        case "changeServer":
            if isShown, !foreign, !session.pocket {
                closeTelevision()
                if let choosesServer { choosesServer() } else { entrance.changeServer() }
            }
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
            let id = body["id"] as? String
            let again = reported
            Task { @MainActor [weak self] in
                guard let self, self.belongs else { return }
                let now = await self.allCookies()
                guard self.belongs else { return }
                let current = self.webView.url ?? url
                guard self.stays(current) else { return }
                self.session.take(webCookies: now)
                self.reported = true
                self.loaded = true
                self.slow = false
                let signedOut = account == nil && !now.contains {
                    $0.name == Client.sessionCookie && !$0.value.isEmpty
                }
                if signedOut {
                    await self.clearStore()
                    guard self.belongs else { return }
                    await self.putCookies()
                }
                guard self.belongs else { return }
                if signedOut {
                    await self.session.webSaid(account, id: id, again: again)
                } else {
                    self.sessionHandled = true
                    self.finishArrivalIfReady()
                    Task {
                        await self.session.webSaid(account, id: id, again: again)
                        self.finishArrivalIfReady()
                    }
                }
            }
        case "place":
            guard said != nil, !foreign,
                  let place = PagePlace(JSON(body["place"] ?? NSNull())) else { return }
            lastPlace = place
            reportPlace()
        case "placed":
            guard !foreign else { return }
            saidPlaced = true
            finishArrivalIfReady()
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
            if recoveringCover { pageSentCover = true }
            cover = (body["by"] as? String).flatMap(Cover.init)
        default:
            break
        }
    }

    private func pageNamed() {
        namedRight = true
        guard !arrived, placedWait == nil else { return }
        placedWait = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(3)) } catch { return }
            guard let self, !Task.isCancelled, self.belongs, self.namedRight else { return }
            self.fallbackElapsed = true
            self.finishArrivalIfReady()
        }
    }

    private func finishArrivalIfReady() {
        guard namedRight, sessionHandled, saidPlaced || fallbackElapsed, !session.inDoubt else { return }
        pageArrived()
    }

    private func pageArrived() {
        guard !arrived, belongs else { return }
        arrived = true
        placedWait?.cancel()
        placedWait = nil
        if recoveringCover {
            recoveringCover = false
            if cover == .player, !pageSentCover { cover = nil }
        }
        coordinator?.ready(session)
    }

    private func failedArrival() {
        guard !isShown, entrance.arriving === session else { return }
        placedWait?.cancel()
        placedWait = nil
        coordinator?.failed(session)
    }

    private func reportPlace() {
        guard isShown, belongs, let lastPlace, reportedPlace != lastPlace else { return }
        reportedPlace = lastPlace
        entrance.moved(to: lastPlace, in: session)
    }

    private func tellPocket() {
        guard belongs, !foreign, let keeper = session.keeper else { return }
        let words = withObservationTracking {
            String(decoding: JSON.object(["titles": keeper.listed, "network": keeper.network, "shows": keeper.followed, "lists": keeper.keptLists, "trip": keeper.tripTold]).data, as: UTF8.self)
        } onChange: { [weak self] in
            Task { @MainActor in
                guard let self, self.belongs, !self.pocketWaits else { return }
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
    fileprivate func media(_ address: String) -> URL? { WebAddress.media(address, base) }
    fileprivate func cookiesForMedia() -> [HTTPCookie] { session.cookiesForWeb() }

    fileprivate func trusts(_ message: WKScriptMessage) -> Bool {
        guard belongs, !foreign, message.frameInfo.isMainFrame, let url = webView.url ?? message.frameInfo.request.url else { return false }
        return stays(url)
    }

    func asksToLeave() async -> PageLeave {
        if menuOpen || television != nil { return PageLeave(busy: true, stand: nil) }
        guard isShown, belongs, webView.url != nil else { return .free }
        return await withCheckedContinuation { continuation in
            let answer = LeaveAnswer(continuation)
            webView.callAsyncJavaScript(
                """
                const leave = window.stremioOfflineLeave;
                if (typeof leave !== "function") return null;
                return await leave();
                """,
                arguments: [:], in: nil, in: .page
            ) { result in
                switch result {
                case .success(let value):
                    let reply = JSON(value)
                    let busy = reply["busy"].isTrue
                    answer.finish(PageLeave(busy: busy, stand: busy ? nil : PageStand(reply)))
                case .failure:
                    answer.finish(.free)
                }
            }
            Task {
                try? await Task.sleep(for: .seconds(5))
                answer.finish(.free)
            }
        }
    }

    /// What was watched from this device reaches the server before the page asks it again, unless the server takes long.
    fileprivate func tellServer() async {
        guard belongs, let keeper = session.keeper else { return }
        await PocketKeeper.wait(seconds: 4) { await keeper.report() }
    }

    /// Where a film was left on another device, asked before it starts from this one.
    fileprivate func askPlace(_ address: String) async {
        guard belongs, let keeper = session.keeper, let key = PocketShelf.progressKey(address) else { return }
        await PocketKeeper.wait(seconds: 3) { await keeper.refreshPlace(key) }
    }

    private func external(_ url: URL) {
        guard belongs else { return }
        let allowed = ["http", "https", "mailto", "youtube", "webcal"]
        guard let scheme = url.scheme?.lowercased(), allowed.contains(scheme) else { return }
        #if canImport(UIKit)
        UIApplication.shared.open(url)
        #else
        NSWorkspace.shared.open(url)
        #endif
    }

    #if canImport(UIKit)
    private func presenter() -> UIViewController? {
        var top = webView.window?.rootViewController
        while let next = top?.presentedViewController { top = next }
        return top
    }

    private func present(_ alert: UIAlertController, completion: @escaping () -> Void) {
        guard isShown, belongs else {
            completion()
            return
        }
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
        guard isShown, belongs else {
            try? FileManager.default.removeItem(at: found.folder)
            return
        }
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
    #endif

    private func receive(_ download: WKDownload) {
        #if canImport(UIKit)
        download.delegate = self
        #else
        SavedFiles.shared.take(download, over: webView.window)
        #endif
    }

    func failDownload(_ download: WKDownload) {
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
        if !belongs {
            decisionHandler(.cancel)
        } else if action.shouldPerformDownload {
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
        guard belongs else {
            decisionHandler(.cancel)
            return
        }
        let attachment = (response.response as? HTTPURLResponse)?
            .value(forHTTPHeaderField: "Content-Disposition")?.lowercased().contains("attachment") == true
        decisionHandler(attachment || !response.canShowMIMEType ? .download : .allow)
    }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        receive(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        receive(download)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard belongs else { return }
        offline = false
        loaded = true
        if windowButtons > 0 { tellButtons() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        failed(error)
    }

    /// Another page knows nothing of the film the last one had open.
    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) { filesBridge?.close() }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        filesBridge?.close()
        guard belongs else { return }
        guard isShown else {
            failedArrival()
            return
        }
        processEnded = true
        let url = lastPlace.flatMap(address) ?? lastRequested ?? address(.page(activePage))
        Task { @MainActor [weak self] in
            guard let self else { return }
            await self.putCookies()
            guard self.belongs, self.isShown else { return }
            self.load(url)
        }
    }

    private func failed(_ error: Error) {
        guard belongs else { return }
        let error = error as NSError
        guard error.code != NSURLErrorCancelled, error.code != 102 else { return }
        guard isShown else {
            failedArrival()
            return
        }
        if recoveringCover {
            // The film is over with the page it played in.
            recoveringCover = false
            cover = nil
        }
        offline = true
    }
}

extension WebBrowser: WKUIDelegate {
    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard belongs, let url = action.request.url else { return nil }
        if stays(url) {
            webView.load(action.request)
        } else {
            external(url)
        }
        return nil
    }

    #if canImport(UIKit)
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping () -> Void) {
        guard isShown else { completionHandler(); return }
        let alert = UIAlertController(title: message, message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: session.texts("common_close"), style: .default) { _ in completionHandler() })
        present(alert, completion: completionHandler)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping (Bool) -> Void) {
        guard isShown else { completionHandler(false); return }
        let alert = UIAlertController(title: message, message: nil, preferredStyle: .alert)
        alert.addAction(UIAlertAction(title: session.texts("common_cancel"), style: .cancel) { _ in completionHandler(false) })
        alert.addAction(UIAlertAction(title: session.texts("pair_inspect"), style: .default) { _ in completionHandler(true) })
        present(alert) { completionHandler(false) }
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String,
                 defaultText: String?, initiatedByFrame frame: WKFrameInfo,
                 completionHandler: @escaping (String?) -> Void) {
        guard isShown else { completionHandler(nil); return }
        let alert = UIAlertController(title: prompt, message: nil, preferredStyle: .alert)
        alert.addTextField { field in field.text = defaultText }
        alert.addAction(UIAlertAction(title: session.texts("common_cancel"), style: .cancel) { _ in completionHandler(nil) })
        alert.addAction(UIAlertAction(title: session.texts("pair_inspect"), style: .default) { _ in
            completionHandler(alert.textFields?.first?.text)
        })
        present(alert) { completionHandler(nil) }
    }
    #endif
}

#if canImport(UIKit)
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
#endif

private final class MessageBridge: NSObject, WKScriptMessageHandler {
    weak var owner: WebBrowser?
    init(owner: WebBrowser) { self.owner = owner }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        Task { @MainActor in owner?.received(message) }
    }
}

private final class LeaveAnswer: @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<PageLeave, Never>?

    init(_ continuation: CheckedContinuation<PageLeave, Never>) {
        self.continuation = continuation
    }

    func finish(_ value: PageLeave) {
        lock.lock()
        guard let continuation else {
            lock.unlock()
            return
        }
        self.continuation = nil
        lock.unlock()
        continuation.resume(returning: value)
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

/// Opens files for the page's player that WebKit does not open itself.
@MainActor
final class FilesBridge: NSObject, WKScriptMessageHandlerWithReply {
    nonisolated static let name = "stremioFiles"
    /// For the page, as a literal of its script.
    static var skills: String { String(decoding: RoutedEngine.skills.data, as: UTF8.self) }

    private let relay = FileRelay()
    private let trusts: (WKScriptMessage) -> Bool
    private let film: (String) -> URL?
    private let cookies: () async -> [HTTPCookie]

    /// `film` gives the address of a film of the page's own server and nothing for any other, `cookies` what that server is asked with.
    init(trusts: @escaping (WKScriptMessage) -> Bool, film: @escaping (String) -> URL?, cookies: @escaping () async -> [HTTPCookie]) {
        (self.trusts, self.film, self.cookies) = (trusts, film, cookies)
    }
    deinit { close() }

    nonisolated func close() {
        let relay = relay
        Task { await relay.close() }
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard trusts(message), let said = message.body as? [String: Any] else { return (nil, "refused") }
        guard let file = said["open"] as? [String: Any] else {
            await relay.close()
            return ([String: Any](), nil)
        }
        guard let address = (file["url"] as? String).flatMap(film) else { return (nil, "not a film of this server") }
        do {
            let served = try await relay.open(address, cookies: await cookies(), at: (file["at"] as? NSNumber)?.doubleValue ?? 0,
                                              sound: (file["sound"] as? NSNumber)?.intValue ?? 0, of: (file["sounds"] as? NSNumber)?.intValue ?? 1)
            return (["address": served.absoluteString], nil)
        } catch {
            // The kind only: the words of a failure may carry the address.
            return (nil, String(describing: type(of: error)))
        }
    }
}

/// Answers the web's AirPlay questions and keeps one hand-over until the viewer comes back.
@MainActor
final class AirPlayBridge: NSObject, WKScriptMessageHandlerWithReply {
    nonisolated static let name = "stremioAirPlay"
    private static let key = "airplay"

    private let trusts: (WKScriptMessage) -> Bool
    private let busy: () -> Bool
    /// Asked before the film is made. An answer goes back to the page as it is, and nothing is handed over.
    private let stops: (AirPlayFilm) async -> JSON?
    private let make: (AirPlayFilm) async -> AirPlayPlay?
    private let show: (AirPlayPlay) -> Bool
    private let hide: (AirPlayPlay) -> Void

    init(trusts: @escaping (WKScriptMessage) -> Bool, busy: @escaping () -> Bool, stops: @escaping (AirPlayFilm) async -> JSON? = { _ in nil },
         make: @escaping (AirPlayFilm) async -> AirPlayPlay?, show: @escaping (AirPlayPlay) -> Bool, hide: @escaping (AirPlayPlay) -> Void) {
        (self.trusts, self.busy, self.stops, self.make, self.show, self.hide) = (trusts, busy, stops, make, show, hide)
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard trusts(message) else { return (nil, "refused") }
        let said = JSON(message.body)
        let defaults = UserDefaults.standard
        if said["ask"].isTrue { return (["on": defaults.bool(forKey: Self.key)], nil) }
        if let allow = said["allow"].bool {
            defaults.set(allow, forKey: Self.key)
            return (["on": allow], nil)
        }
        guard defaults.bool(forKey: Self.key) else { return (nil, "off") }
        guard let film = AirPlayFilm(said["film"]) else { return (nil, "not a film of this app") }
        guard !busy() else { return (nil, "busy") }
        if let answer = await stops(film) { return (answer.raw, nil) }
        guard let play = await make(film), show(play) else { return (nil, "not a film of this app") }
        // The viewer may go back before the film is prepared.
        Task { await play.start() }
        let answer = await play.done()
        hide(play)
        return (answer.raw, nil)
    }
}

private final class CookieBridge: NSObject, WKHTTPCookieStoreObserver {
    weak var owner: WebBrowser?
    init(owner: WebBrowser) { self.owner = owner }

    func cookiesDidChange(in cookieStore: WKHTTPCookieStore) {
        Task { @MainActor in owner?.cookiesChanged() }
    }
}

#if canImport(UIKit)
struct WebSurface: UIViewRepresentable {
    let browser: WebBrowser
    let shown: Bool

    func makeUIView(context: Context) -> WKWebView {
        update(browser.webView)
        return browser.webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        update(webView)
    }

    private func update(_ webView: WKWebView) {
        webView.isUserInteractionEnabled = shown
        webView.accessibilityElementsHidden = !shown
    }
}
#endif
