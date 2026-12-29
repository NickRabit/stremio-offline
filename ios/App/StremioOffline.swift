import AVFoundation
import Combine
import Network
import OfflineCore
import OfflinePhone
import SwiftUI
import UIKit

@main
struct StremioOffline: App {
    @UIApplicationDelegateAdaptor private var delegate: Delegate
    @State private var entrance: Entrance
    @Environment(\.scenePhase) private var phase
    private let choices: Choices

    init() {
        Words.use()
        try? AVAudioSession.sharedInstance().setCategory(.playback, mode: .moviePlayback)

        // A file the last run had not handed over yet, or was closed over, belongs to nobody any more.
        let leftovers = FileManager.default.temporaryDirectory
        for name in (try? FileManager.default.contentsOfDirectory(atPath: leftovers.path(percentEncoded: false))) ?? []
        where name.hasPrefix("StremioOfflineDownloads-") || name.hasPrefix("WKFileUploadPanel-") {
            try? FileManager.default.removeItem(at: leftovers.appending(path: name))
        }

        let choices = Choices()
        let store = SessionKeys()
        if choices["installed"] == nil {
            store.forgetAll()
            choices["installed"] = "1"
        }
        #if DEBUG
        let environment = ProcessInfo.processInfo.environment
        if let server = environment["ATV_SERVER"], let address = Address(server),
           let cookies = environment["ATV_COOKIES"] {
            choices["server"] = address.base
            store.save(address.base, Dictionary(cookies.components(separatedBy: "; ").compactMap { pair in
                guard let equal = pair.firstIndex(of: "=") else { return nil }
                return (String(pair[..<equal]), String(pair[pair.index(after: equal)...]))
            }, uniquingKeysWith: { $1 }))
        }
        #endif

        let defaults = UserDefaults.standard
        let device = DeviceChoices(
            model: UIDevice.current.model,
            read: { defaults.string(forKey: $0) },
            write: { key, value in
                if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
            })
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
        let model = UIDevice.current.userInterfaceIdiom == .pad ? "Pad" : "Phone"
        let agent = "StremioOffline\(model)/\(version)"
        self.choices = choices
        let opensUntil = Self.opensUntil()
        let entrance = Entrance(
            store: store, choices: choices,
            language: Locale.preferredLanguages.first ?? "en",
            pockets: { client, account in
                let keeper = PocketKeeper(
                    client, PocketStore(URL.applicationSupportDirectory.appending(path: "Pocket"), server: client.address.base, account: account),
                    carrier: BackgroundCarrier.shared, look: BackgroundCarrier.look, room: BackgroundCarrier.room)
                keeper.working = { Awake.shared.working($0) }
                keeper.opensUntil = opensUntil
                BackgroundCarrier.shared.watch { [weak keeper] in keeper?.moved(onMobile: $0) }
                return keeper
            },
            make: { address in
                Client(address, transport: Web(agent: agent), store: store, device: device)
            })
        _entrance = State(initialValue: entrance)
        Delegate.wake = { await entrance.wake() }
    }

    private static func opensUntil() -> String? {
        #if targetEnvironment(simulator)
        return Lifetime.always
        #else
        return Lifetime.end(
            profile: Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision").flatMap { try? Data(contentsOf: $0) },
            receipt: Bundle.main.appStoreReceiptURL?.lastPathComponent,
            build: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "")
        #endif
    }

    var body: some Scene {
        WindowGroup {
            EntranceView(entrance: entrance, choices: choices)
                .preferredColorScheme(.dark)
        }
        .onChange(of: phase) { _, now in
            if now == .background, entrance.expects { Awake.askForMore() }
        }
        .backgroundTask(.appRefresh(Awake.refresh)) {
            await entrance.wake()
            if await entrance.expects { await Awake.askForMore() }
        }
    }
}

private struct EntranceView: View {
    let entrance: Entrance
    let choices: Choices
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var phase
    @StateObject private var network: NetworkWatch
    @StateObject private var coordinator: FrameCoordinator
    @State private var changeNotice: OfflineStripNotice?

    init(entrance: Entrance, choices: Choices) {
        self.entrance = entrance
        self.choices = choices
        _network = StateObject(wrappedValue: NetworkWatch())
        _coordinator = StateObject(wrappedValue: FrameCoordinator(entrance: entrance))
    }

    var body: some View {
        GeometryReader { geometry in
            let safe = geometry.safeAreaInsets
            let window = CGSize(width: geometry.size.width + safe.leading + safe.trailing,
                                height: geometry.size.height + safe.top + safe.bottom)
            let mode = LayoutMode(window)
            ZStack(alignment: .top) {
                placeView
                ForEach(frames) { frame in
                    InsideFrame(entrance: entrance, session: frame.session, choices: choices,
                                shown: frame.shown, initialQuery: frame.query, coordinator: coordinator)
                        .id(frame.id)
                        .zIndex(frame.shown ? 1 : 0)
                }
                if let notice = activeNotice, !coordinator.playing {
                    OfflineStrip(texts: entrance.texts, notice: notice,
                                 watchOffline: { Task { await entrance.openPocket() } },
                                 close: notice.kind == .offer ? nil : { changeNotice = nil })
                        .padding(.top, isInside ? mode.top : 0)
                        .padding(.leading, max(safe.leading, 0))
                        .padding(.trailing, max(safe.trailing, 0))
                        .transition(reduceMotion
                            ? .opacity
                            : .move(edge: .top).combined(with: .opacity))
                        .zIndex(3)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .animation(reduceMotion ? .easeInOut(duration: 0.16) : .easeOut(duration: 0.22),
                       value: activeNotice?.id)
        }
        .onChange(of: phase, initial: true) { _, now in
            entrance.active(now == .active)
            if now == .active { network.look() }
        }
        .onReceive(network.$isThere) { isThere in
            if let isThere { entrance.network(isThere: isThere) }
        }
        .onChange(of: shownSession) { old, new in
            guard old != new else { return }
            guard new != nil, entrance.arrivedByItself, case .inside(let session) = entrance.place else {
                changeNotice = nil
                return
            }
            changeNotice = .change(session.pocket ? .offline : .online)
        }
        .onChange(of: entrance.offer, initial: true) { _, offer in
            if offer == .device { changeNotice = nil }
        }
        .task(id: changeNotice?.id) {
            guard changeNotice != nil else { return }
            do { try await Task.sleep(for: .seconds(4)) } catch { return }
            changeNotice = nil
        }
        .onAppear {
            Task { await entrance.open() }
        }
    }

    @ViewBuilder
    private var placeView: some View {
        switch entrance.place {
        case .opening:
            ZStack {
                Look.pageBackground
                LookSpinner()
            }
        case .offline(let address):
            OfflinePage(address: address, texts: entrance.texts,
                        retry: { Task { await entrance.open() } },
                        changeServer: { entrance.changeServer() })
        case .signIn(let model):
            SignInPage(model: model, texts: entrance.texts)
        case .firstRun(let model):
            FirstRunPage(model: model)
        case .password(let model):
            PasswordChangePage(model: model, texts: entrance.texts,
                               signOut: { Task { await entrance.signOut() } })
        case .secondFactor(let model):
            SecondFactorPage(model: model, texts: entrance.texts,
                             signOut: { Task { await entrance.signOut() } })
        case .chooser(let model):
            ProfilesPage(model: model, texts: entrance.texts,
                         fullPage: true,
                         signOutDevice: { Task { await entrance.signOutDevice() } },
                         addAccount: { entrance.addAccount() })
        case .inside:
            EmptyView()
        }
    }

    private var frames: [FrameEntry] {
        var found: [FrameEntry] = []
        if case .inside(let session) = entrance.place {
            found.append(FrameEntry(session: session, shown: true, query: openingQuery))
        }
        if let arriving = entrance.arriving {
            found.append(FrameEntry(session: arriving, shown: false, query: entrance.arrivingQuery))
        }
        return found
    }

    private var openingQuery: String? {
        #if DEBUG
        ProcessInfo.processInfo.environment["ATV_OPEN"]
        #else
        nil
        #endif
    }

    private var shownSession: ObjectIdentifier? {
        if case .inside(let session) = entrance.place { ObjectIdentifier(session) }
        else { nil }
    }

    private var isInside: Bool {
        if case .inside = entrance.place { true } else { false }
    }

    private var activeNotice: OfflineStripNotice? {
        entrance.offer == .device ? .offer : changeNotice
    }
}

private struct FrameEntry: Identifiable {
    let session: Session
    let shown: Bool
    let query: String?

    var id: ObjectIdentifier { ObjectIdentifier(session) }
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

    /// Says the present state once more: what was heard before the app slept proves nothing.
    func look() {
        if isThere != nil { isThere = monitor.currentPath.status == .satisfied }
    }
}

/// Hears that files came while the app slept.
final class Delegate: NSObject, UIApplicationDelegate {
    static var wake: (@MainActor () async -> Void)?

    func application(_ application: UIApplication, handleEventsForBackgroundURLSession identifier: String,
                     completionHandler: @escaping () -> Void) {
        Awake.shared.filesCame(completionHandler)
        Task { await Self.wake?() }
    }
}
