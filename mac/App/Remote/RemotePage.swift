import Network
import OfflineCore
import OfflinePhone
import SwiftUI

/// From the sign-in to the pages of a server elsewhere, and to what is kept of it here. The web draws its own bars.
struct RemotePage: View {
    let server: RemoteServer
    /// The servers are chosen in the settings of the app.
    let changeServer: () -> Void
    /// Whose page is on screen has changed.
    let shows: (WebBrowser?) -> Void
    /// Nobody is signed in, so the page asks who it is.
    let asks: () -> Void
    /// A child was here last, and only an adult leads it away.
    let locked: () -> Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var network = NetworkWatch()
    @StateObject private var coordinator: FrameCoordinator
    @State private var changeNotice: OfflineStripNotice?

    private var entrance: Entrance { server.entrance }

    init(server: RemoteServer, changeServer: @escaping () -> Void, shows: @escaping (WebBrowser?) -> Void, asks: @escaping () -> Void,
         locked: @escaping () -> Bool) {
        (self.server, self.changeServer, self.shows, self.asks, self.locked) = (server, changeServer, shows, asks, locked)
        _coordinator = StateObject(wrappedValue: FrameCoordinator(entrance: server.entrance))
    }

    var body: some View {
        ZStack {
            placeView
            ForEach(frames) { frame in
                PageFrame(entrance: entrance, session: frame.session, choices: server.choices, shown: frame.shown,
                          initialQuery: frame.query, coordinator: coordinator,
                          notice: frame.shown ? activeNotice : nil, closeNotice: { changeNotice = nil },
                          changeServer: changeServer, shows: shows)
                    .id(frame.id)
                    .zIndex(frame.shown ? 1 : 0)
            }
        }
        .preferredColorScheme(.dark)
        // A Mac app goes on working behind another one, so it is active as long as it has a window.
        .onAppear {
            entrance.active(true)
            network.look()
            Task { await entrance.open() }
        }
        .onDisappear { shows(nil) }
        .onChange(of: standing, initial: true) { if entrance.nobodyHere { asks() } }
        .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.willSleepNotification)) { _ in entrance.active(false) }
        .onReceive(NSWorkspace.shared.notificationCenter.publisher(for: NSWorkspace.didWakeNotification)) { _ in
            entrance.active(true)
            network.look()
        }
        .onReceive(network.$isThere) { if let isThere = $0 { entrance.network(isThere: isThere) } }
        .onChange(of: shownSession) { old, new in
            guard old != new else { return }
            guard new != nil, entrance.arrivedByItself, case .inside(let session) = entrance.place else {
                changeNotice = nil
                return
            }
            changeNotice = .change(session.pocket ? .offline : .online)
        }
        .onChange(of: entrance.offer, initial: true) { _, offer in if offer == .device { changeNotice = nil } }
        .task(id: changeNotice?.id) {
            guard changeNotice != nil else { return }
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            changeNotice = nil
        }
    }

    /// Changes with every page of the entrance.
    private var standing: String {
        switch entrance.place {
        case .opening: "opening"
        case .offline: "offline"
        case .inside(let session): "inside \(ObjectIdentifier(session))"
        case .signIn(let model): "sign in \(ObjectIdentifier(model))"
        case .firstRun(let model): "first run \(ObjectIdentifier(model))"
        case .password(let model): "password \(ObjectIdentifier(model))"
        case .secondFactor(let model): "second factor \(ObjectIdentifier(model))"
        case .chooser(let model): "chooser \(ObjectIdentifier(model))"
        }
    }

    @ViewBuilder private var placeView: some View {
        switch entrance.place {
        case .opening:
            ZStack {
                Look.pageBackground
                LookSpinner()
            }
        case .offline(let address):
            OfflinePage(address: address, texts: entrance.texts, retry: { Task { await entrance.open() } }, changeServer: locked() ? nil : changeServer)
        case .signIn(let model):
            SignInPage(model: model, texts: entrance.texts, fixedServer: true)
        case .firstRun(let model):
            FirstRunPage(model: model, choosesServer: changeServer)
        case .password(let model):
            PasswordChangePage(model: model, texts: entrance.texts, signOut: { Task { await entrance.signOut() } })
        case .secondFactor(let model):
            SecondFactorPage(model: model, texts: entrance.texts, signOut: { Task { await entrance.signOut() } })
        case .chooser(let model):
            ProfilesPage(model: model, texts: entrance.texts, fullPage: true,
                         signOutDevice: { Task { await entrance.signOutDevice() } },
                         addAccount: { entrance.addAccount() })
        case .inside:
            EmptyView()
        }
    }

    private struct Frame: Identifiable {
        let session: Session
        let shown: Bool
        let query: String?
        var id: ObjectIdentifier { ObjectIdentifier(session) }
    }

    private var frames: [Frame] {
        var found: [Frame] = []
        if case .inside(let session) = entrance.place { found.append(Frame(session: session, shown: true, query: nil)) }
        if let arriving = entrance.arriving { found.append(Frame(session: arriving, shown: false, query: entrance.arrivingQuery)) }
        return found
    }

    private var shownSession: ObjectIdentifier? {
        if case .inside(let session) = entrance.place { ObjectIdentifier(session) } else { nil }
    }

    private var activeNotice: OfflineStripNotice? { entrance.offer == .device ? .offer : changeNotice }
}

private struct PageFrame: View {
    private static let display = SharedLight { Awake.shared.light($0) }
    let entrance: Entrance
    let session: Session
    let shown: Bool
    let coordinator: FrameCoordinator
    let notice: OfflineStripNotice?
    let closeNotice: () -> Void
    let changeServer: () -> Void
    let shows: (WebBrowser?) -> Void
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var browser: WebBrowser

    init(entrance: Entrance, session: Session, choices: ServerChoices, shown: Bool, initialQuery: String?, coordinator: FrameCoordinator,
         notice: OfflineStripNotice?, closeNotice: @escaping () -> Void, changeServer: @escaping () -> Void, shows: @escaping (WebBrowser?) -> Void) {
        (self.entrance, self.session, self.shown, self.coordinator) = (entrance, session, shown, coordinator)
        (self.notice, self.closeNotice, self.changeServer, self.shows) = (notice, closeNotice, changeServer, shows)
        let start = Navigation(account: session.account, preferences: session.preferences,
                               restricted: session.server.restricted, pocket: session.pocket).start
        _browser = StateObject(wrappedValue: {
            let browser = WebBrowser(session, start: start, collapsed: choices["sidebar-collapsed"] == "1", initialQuery: initialQuery,
                                     shown: shown, entrance: entrance, coordinator: coordinator)
            browser.choosesServer = changeServer
            return browser
        }())
    }

    var body: some View {
        ZStack(alignment: .top) {
            WebSurface(browser: browser, shown: shown, covered: browser.television != nil)
                .opacity(browser.offline || !browser.loaded ? 0 : 1)
                .allowsHitTesting(shown && !browser.offline)
                .accessibilityHidden(!shown || browser.offline)
            besideWeb
            strip
            if shown, let play = browser.television { HandedOver(play: play, texts: session.texts) }
        }
        .opacity(shown ? 1 : 0)
        .allowsHitTesting(shown)
        .background { Look.pageBackground }
        .onChange(of: browser.cover) { _, _ in coordinator.coverChanged(for: browser) }
        .task(id: shown) {
            guard shown else { return }
            await session.readAccount()
            while !Task.isCancelled {
                await session.watchServer()
                do { try await Task.sleep(for: session.pocket || session.server.away ? .seconds(10) : Session.serverEvery) } catch { return }
            }
        }
        .task(id: shown) {
            guard shown, let keeper = session.keeper else { return }
            let page = UUID()
            await DisplayLight(keeper, setLight: { Self.display.set($0, for: page) }, sleepUntil: { until in
                let delay = until.timeIntervalSinceNow
                if delay > 0 { try await Task.sleep(for: .seconds(delay)) }
            }).run()
        }
        .onAppear { activate() }
        .onChange(of: shown) { _, _ in activate() }
        .onDisappear {
            browser.closeTelevision()
            coordinator.retire(browser)
        }
    }

    private func activate() {
        browser.setShown(shown)
        coordinator.show(browser, shown: shown)
        if shown { shows(browser) }
    }

    /// Something in this Mac plays without the server.
    private var savedHere: Bool {
        guard !session.pocket, let keeper = session.keeper else { return false }
        return keeper.titles.contains(where: keeper.store.plays)
    }

    private func watchOffline() { Task { await entrance.openPocket() } }

    @ViewBuilder private var besideWeb: some View {
        if browser.offline {
            OfflinePage(address: session.client.address.base, texts: session.texts, retry: { Task { await browser.retry() } },
                        watch: savedHere ? watchOffline : nil, changeServer: session.account.isChild ? nil : changeServer)
        } else if !browser.loaded {
            VStack(spacing: 26) {
                LookSpinner()
                if browser.slow, savedHere {
                    LookButton(title: session.texts("pocket_watch_offline"), icon: .hardDrive, action: watchOffline)
                        .frame(maxWidth: 320)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        if let error = browser.downloadError {
            HStack(alignment: .top, spacing: 8) {
                LookNotice(text: error, kind: .error)
                IconButton(icon: .x, label: session.texts("common_close"), action: { browser.downloadError = nil })
            }
            .padding(12)
            .frame(maxWidth: 520, maxHeight: .infinity, alignment: .bottom)
        }
    }

    /// Lies over the page's own top bar, so it is only as wide as what it says.
    private var strip: some View {
        ZStack(alignment: .top) {
            Color.clear.allowsHitTesting(false)
            if browser.cover == nil {
                if let notice {
                    OfflineStrip(texts: session.texts, notice: notice, watchOffline: watchOffline, close: notice.kind == .offer ? nil : closeNotice)
                        .floating()
                        .transition(move)
                } else if session.pocket, session.serverIsBack {
                    LookButton(title: session.texts("pocket_back_to_server"), icon: .refreshCw) { Task { await entrance.leavePocket() } }
                        .fixedSize()
                        .padding(.top, 14)
                        .transition(move)
                }
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.16) : .easeOut(duration: 0.22), value: notice?.id)
        .animation(reduceMotion ? .easeInOut(duration: 0.16) : .easeOut(duration: 0.22), value: session.serverIsBack)
    }

    private var move: AnyTransition { reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity) }
}

private extension View {
    func floating() -> some View {
        frame(maxWidth: 560)
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .overlay { RoundedRectangle(cornerRadius: 12).strokeBorder(Shade.line.color) }
            .shadow(color: .black.opacity(0.5), radius: 18, y: 8)
            .padding(.top, 14)
            .padding(.horizontal, 20)
    }
}

@MainActor
final class NetworkWatch: ObservableObject {
    @Published private(set) var isThere: Bool?
    private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let isThere = path.status == .satisfied
            Task { @MainActor in self?.isThere = isThere }
        }
        monitor.start(queue: .main)
    }

    deinit { monitor.cancel() }

    /// Says the present state once more: what was heard before the Mac slept proves nothing.
    func look() { if isThere != nil { isThere = monitor.currentPath.status == .satisfied } }
}
