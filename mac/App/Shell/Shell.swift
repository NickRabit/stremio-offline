import AppKit
import OfflineMac
import OfflinePhone
import ServiceManagement
import WebKit

/// What the app is on: the server on this Mac or one elsewhere, and the pages of the app itself in between.
/// The rules are those of desktop/src/main.ts.
@MainActor
final class Shell {
    private static let repollEvery = Duration.seconds(30)
    private static let probeLimit: TimeInterval = 4
    private static let recoveryLimit = Duration.seconds(180)

    private(set) var state: ShellState
    private(set) var local: LocalServer!
    private var window: MainWindow?
    private lazy var settingsWindow = SettingsWindow(shell: self)
    private let menus = Menus()

    private var profiles = ProfileStore()
    private var settings = LocalSettings.defaults
    private var ownership: DownloadOwnership?
    /// Folders that passed the check since the app started, and whether each was made by it.
    private var preparedFolders: [String: Bool] = [:]
    private var initialized = false
    private var downloadsOwned = false

    private var running: LocalServer.Connection?
    private var activity = Activity(streaming: false, downloading: false)
    private var savingFiles = 0

    private let turns = Turns(), profileTurns = Turns()
    private let gate = StartGate()
    private let requests = LatestRequest()
    private var quitting = false
    private var setupReturn: Target?
    private var standsInFor: Target?
    private var repoll: Task<Void, Never>?
    private var probing: Task<Result<StatusInfo, StatusProbe.Failure>, Never>?
    private var toastEnd: Task<Void, Never>?
    private var toasts = 0
    /// A child was signed in on the page that was shown last, and where.
    private var child = false
    private var childAt: Target?
    /// That server as it was then: an address changed in the settings since is not where the child is.
    private var childServer: ServerProfile?
    private var resetting = false
    private var recovering = false
    private var heardRecovery: ((AccountRecoveryResult) -> Void)?
    private let data = Parts.data

    init() {
        try? FileManager.default.createDirectory(at: data, withIntermediateDirectories: true)
        let prefs = ShellPrefs.read(data)
        let locale = ShellPrefs.effectiveLocale(choice: prefs.locale, systemLocale: Locale.preferredLanguages.first ?? "en")
        state = ShellState(
            locale: locale, localeChoice: prefs.locale, appVersion: Parts.version, screen: .welcome, connection: nil, chosen: nil, profiles: [],
            local: LocalState(settings: .defaults, running: false, addresses: [], ffmpeg: Parts.ffmpegLine, systemFfmpeg: nil, busy: false,
                              downloadDir: "", suggestedDownloadDir: "", initialized: false, downloadDirOwned: false, restartNeeded: false),
            app: AppState(prefs: AppPrefs(openAtLogin: false, checkUpdates: prefs.checkUpdates), loginItem: .unsupported, update: nil),
            toast: nil)
        DeskWords.locale = locale.rawValue
        profiles = knownServers()
        settings = LocalSettings.read(data)
        ownership = DownloadFolder.readOwnership(data)
        refreshInitialized()
        readLoginItem()
        local = makeServer()
        Pockets.shared.changed = { [weak self] in self?.push() }
        SavedFiles.shared.began = { [weak self] in self?.saving(1) }
        SavedFiles.shared.isChild = { [weak self] in self?.childLocked == true }
        SavedFiles.shared.ended = { [weak self] file, ok, ofChild in
            self?.saving(-1)
            // What an adult saves is not told to a child who came meanwhile.
            guard let self, ofChild || !childLocked else { return }
            show { ok ? .downloadDone(id: $0, file: file) : .downloadFailed(id: $0, file: file) }
        }
    }

    /// The servers saved here; at the very first start those of the desktop app, whose folder is only read.
    private func knownServers() -> ProfileStore {
        let here = data.appending(path: "connection.json").path(percentEncoded: false)
        if FileManager.default.fileExists(atPath: here) { return (try? ProfileStore.read(data)) ?? ProfileStore() }
        // Somebody has already decided here where the app starts.
        guard !FileManager.default.fileExists(atPath: data.appending(path: "startup.json").path(percentEncoded: false)),
              let before = Parts.desktopData, let saved = try? ProfileStore.read(before), !saved.profiles.isEmpty else { return ProfileStore() }
        // The one it was on opens at once. Somebody who ran the server on this Mac there decides here anew: this app has data of its own.
        let chosen: String? = switch Startup.read(before) {
        case .profile(let id): id
        case .local: nil
        // Versions before there was that file had only the choice among the servers.
        case nil: FileManager.default.fileExists(atPath: before.appending(path: "startup.json").path(percentEncoded: false)) ? nil : saved.selectedProfileId
        }
        let found = ProfileStore(profiles: saved.profiles)
        try? found.write(data)
        if let chosen, found.find(chosen) != nil { try? Startup.write(.profile(chosen), to: data) }
        return found
    }

    // MARK: start, window, end

    func start() {
        menus.install(self)
        let plan = Startup.launchPlan(Startup.read(data), profiles: profiles.profiles)
        if case .connect(let target) = plan { state.screen = .connecting(target: target, name: name(target), origin: origin(target)) }
        openWindow()
        if case .connect(let target) = plan { Task { await connect(target, launch: true) } }
    }

    private func openWindow() {
        let window = MainWindow(shell: self)
        self.window = window
        window.show()
        push()
    }

    /// A click in the Dock, or a server picked while there was no window.
    func showWindow(_ asked: Target? = nil, insteadOf stand: Target? = nil) {
        let asked = asked.flatMap { mayConnect($0) ? $0 : nil }
        if let window {
            window.show()
            if let asked { Task { await connect(asked) } }
            return
        }
        let target = asked ?? place ?? state.chosen
        state.screen = target.map { .connecting(target: $0, name: name($0), origin: origin($0)) } ?? .welcome
        openWindow()
        if let target { Task { await connect(target, insteadOf: asked == nil ? standsInFor : stand) } }
    }

    /// Without its window the server on this Mac goes on, and so do the films on their way from elsewhere.
    func windowClosed() {
        window = nil
        settingsWindow.close()
        push()
    }

    /// Something would be lost or stopped.
    var isBusy: Bool { activity.streaming || activity.downloading || savingFiles > 0 || Pockets.shared.isBusy }

    func quit() async -> Bool {
        if isBusy {
            let answer = await Dialogs.ask(DeskWords.text("quit.title"), detail: DeskWords.text("quit.detail"), style: .warning,
                                           buttons: [DeskWords.text("quit.confirm"), DeskWords.text("quit.cancel")], over: window?.window)
            guard answer == .alertFirstButtonReturn else { return false }
        }
        quitting = true
        _ = nextRequest()
        // One that has begun to throw things away is let finish.
        if resetting { await turns.run {} }
        await window?.retirePage()
        await stopLocal()
        return true
    }

    // MARK: what the pages see

    var isConnected: Bool { if case .connected = state.screen { true } else { false } }
    /// A child leaves its profile only through an adult, so the ways to another server are closed to it. Closing the window,
    /// connecting again or a server that went away is no adult: the lock holds until a page says that somebody else is there.
    var childLocked: Bool { child }
    /// Where the page on screen is, or was before the window was closed.
    private var place: Target? { child ? childAt ?? state.connection?.target : state.connection?.target }
    func mayConnect(_ target: Target) -> Bool { !child || target == place }
    private var failedAt: Target? { if case .error(let target, _, _, _, _) = state.screen { target } else { nil } }
    /// Where a television reaches the server on this Mac, when it is shared with the home.
    var televisionOrigin: String? {
        guard let running, running.published, let port = URL(string: running.origin)?.port else { return nil }
        return LocalServer.homeAddress(port: port)
    }
    var localInUse: Bool { state.chosen == .local || state.connection?.target == .local }

    func push() {
        state.profiles = profiles.profiles
        state.local = LocalState(
            settings: settings, running: running != nil, addresses: running?.addresses ?? [], ffmpeg: state.local.ffmpeg, systemFfmpeg: nil,
            busy: activity.streaming || activity.downloading || savingFiles > 0,
            downloadDir: downloadFolder, suggestedDownloadDir: DownloadFolder.suggested(home: NSHomeDirectory(), videos: URL.moviesDirectory.path(percentEncoded: false), app: DeskWords.app + " Preview"),
            initialized: initialized, downloadDirOwned: downloadsOwned, restartNeeded: restartNeeded)
        menus.update(self)
        window?.update(state)
        settingsWindow.push(state)
        Task {
            let owned = await DownloadFolder.mayTrashReal(downloadFolder, stored: settings.downloadDir, ownership: ownership, places: places)
            if owned != downloadsOwned {
                downloadsOwned = owned
                push()
            }
        }
    }

    private func set(_ screen: MainScreen) {
        state.screen = screen
        push()
    }

    private func show(_ toast: (Int) -> Toast) {
        toasts += 1
        let id = toasts, made = toast(id)
        toastEnd?.cancel()
        state.toast = made
        push()
        switch made {
        case .fallback, .update: return
        default: break
        }
        toastEnd = Task {
            try? await Task.sleep(for: .seconds(8))
            guard !Task.isCancelled, state.toast?.id == id else { return }
            hideToast()
        }
    }

    private func hideToast() {
        toastEnd?.cancel()
        guard state.toast != nil else { return }
        state.toast = nil
        push()
    }

    private func name(_ target: Target) -> String { profile(target)?.name ?? "" }
    private func origin(_ target: Target) -> String? { profile(target)?.origin }
    private func profile(_ target: Target?) -> ServerProfile? {
        guard case .profile(let id) = target else { return nil }
        if child, let childServer, childServer.id == id { return childServer }
        return profiles.find(id)
    }

    // MARK: connecting

    private func nextRequest() -> Int {
        gate.abort()
        probing?.cancel()
        return requests.next()
    }

    /// `stand` is the server this Mac only stands in for, and goes on standing in for.
    func connect(_ target: Target, launch: Bool = false, insteadOf stand: Target? = nil) async {
        guard mayConnect(target) else { return }
        guard let window else { return showWindow(target, insteadOf: stand) }
        let ticket = nextRequest()
        await turns.run { [self] in
            stopRepoll()
            guard requests.isCurrent(ticket) else { return }
            if case .profile = target, profile(target) == nil {
                return set(.error(target: target, name: "", origin: nil, reason: .invalid, port: nil))
            }
            if target == .local {
                refreshInitialized()
                if needsSetup {
                    if case .setup = state.screen {} else { setupReturn = shownTarget }
                    set(.setup)
                    await dropPage()
                    push()
                    window.show()
                    return
                }
            }
            switch state.toast {
            case .fallback, .serverBack: hideToast()
            default: break
            }
            set(.connecting(target: target, name: name(target), origin: origin(target)))
            await dropPage()
            standsInFor = stand
            if let profile = profile(target) { return await open(ticket, target, profile, launch: launch) }
            let instead = profile(stand)
            await openLocal(ticket, instead == nil ? target : stand ?? target, insteadOf: instead, announced: false)
        }
    }

    func reconnect() {
        // A child stays where it is, also when that is only in place of a server that was away.
        let target = child ? place ?? .local : state.chosen ?? .local
        Task { await connect(target, insteadOf: child && target == .local ? standsInFor : nil) }
    }

    /// What a page of the app asks for. "Try again" goes where the failed attempt went, which for a stand-in is this Mac.
    func connectAsked(_ target: Target) async -> Bool {
        let again = failedAt == target
        guard child else {
            await connect(target, insteadOf: again && target == .local ? standsInFor : nil)
            return true
        }
        guard again || target == place, let place else { return false }
        await connect(place, insteadOf: place == .local ? standsInFor : nil)
        return true
    }

    private var shownTarget: Target? {
        switch state.screen {
        case .connected: state.connection?.target
        case .connecting(let target, _, _), .signIn(let target, _, _), .error(let target, _, _, _, _): target
        case .welcome, .setup: nil
        }
    }

    /// A page that leaves is given the time to save where the film was.
    private func dropPage() async {
        await window?.retirePage()
        window?.closePage()
        state.connection = nil
    }

    private func open(_ ticket: Int, _ target: Target, _ profile: ServerProfile, launch: Bool) async {
        // What is kept here opens without the server, and the entrance to it waits only as long as it has to.
        var status: StatusInfo?
        if !RemoteServer.keeps(profile.origin) {
            var answer = await probe(profile.origin, for: ticket)
            if case .failure(.unreachable) = answer, requests.isCurrent(ticket) { answer = await probe(profile.origin, for: ticket) }
            guard requests.isCurrent(ticket) else { return }
            // A film may have come to its end while the app was closed.
            var kept = false
            if case .failure(.unreachable) = answer { kept = await RemoteServer.keepsAfterAll(profile.origin) }
            guard requests.isCurrent(ticket) else { return }
            switch answer {
            case .failure(.unreachable) where kept: break
            case .success(let found): status = found
            case .failure(.accessRequired): return await openBehindAccess(ticket, target, profile)
            case .failure(let reason):
                refreshInitialized()
                if launch, Startup.fallbackApplies(target, reason: reason), !needsSetup {
                    state.chosen = target
                    return await openLocal(ticket, target, insteadOf: profile)
                }
                return set(.error(target: target, name: profile.name, origin: profile.origin, reason: FailureReason(rawValue: reason.rawValue) ?? .unreachable, port: nil))
            }
        } else if let server = ServerAddress.parseServerOrigin(profile.origin), !ServerAddress.httpAllowed(server) {
            return set(.error(target: target, name: profile.name, origin: profile.origin, reason: .insecureTransport, port: nil))
        }
        window?.open(RemoteServer(profile.origin, language: state.locale.rawValue))
        finish(target, profile, status)
        await stopLocal()
        push()
    }

    private func finish(_ target: Target, _ profile: ServerProfile, _ status: StatusInfo?) {
        state.connection = ShellConnection(target: target, name: profile.name, origin: profile.origin, version: status?.version ?? "",
                                      restricted: status?.restricted ?? false, secure: profile.origin.hasPrefix("https:"), fallbackFrom: nil)
        standsInFor = nil
        remember(target)
        set(.connected)
    }

    private func remember(_ target: Target?) {
        state.chosen = target
        if child { stay() }
        try? Startup.write(target, to: data)
    }

    /// The server hides behind a sign-in of its network. The page goes through it as in a browser, so nothing can be kept from it.
    private func openBehindAccess(_ ticket: Int, _ target: Target, _ profile: ServerProfile) async {
        guard let window else { return }
        set(.signIn(target: target, name: profile.name, origin: profile.origin))
        window.open(PlainPage(.behindAccess(profile.origin), shell: self) { [weak self] in
            guard let self, requests.isCurrent(ticket), !isConnected else { return }
            finish(target, profile, nil)
            Task { await self.stopLocal(); self.push() }
        })
    }

    /// With a ticket it is given up as soon as somebody wants to be elsewhere.
    private func probe(_ origin: String, for ticket: Int? = nil) async -> Result<StatusInfo, StatusProbe.Failure> {
        let asking = Task { await StatusProbe.probe(origin, session: Self.asking, timeout: Self.probeLimit) }
        if let ticket, requests.isCurrent(ticket) { probing = asking }
        return await asking.value
    }

    private static let asking: URLSession = {
        let settings = URLSessionConfiguration.ephemeral
        settings.urlCache = nil
        // A server is told only by its name, so one at another port would be sent the cookies of this one.
        settings.httpShouldSetCookies = false
        settings.httpCookieAcceptPolicy = .never
        settings.httpCookieStorage = nil
        settings.httpAdditionalHeaders = ["User-Agent": "StremioOfflineMac/\(Parts.version)"]
        return URLSession(configuration: settings)
    }()

    // MARK: the server on this Mac

    private func makeServer() -> LocalServer {
        let log = Self.openLog(data)
        var options = LocalServer.Options(
            userData: data,
            tools: MediaTools(ffmpeg: Parts.ffmpeg.appending(path: "ffmpeg").path(percentEncoded: false),
                              ffprobe: Parts.ffmpeg.appending(path: "ffprobe").path(percentEncoded: false)),
            launch: { launch in
                NodeProcess(node: Parts.node, boot: Parts.boot, entry: Parts.server, log: log, environment: launch.environment, directory: launch.directory)
            })
        options.onActivity = { [weak self] now in
            guard let self else { return }
            activity = now
            keepAwake()
            push()
        }
        options.onAccountRecovery = { [weak self] result in
            let heard = self?.heardRecovery
            self?.heardRecovery = nil
            heard?(result)
        }
        options.onUnexpectedExit = { [weak self] in
            self?.forgetRunning()
            self?.failLocal()
        }
        options.onPlannedRestart = { [weak self] in Task { await self?.resumeLocal() } }
        options.log = { NSLog("server: %@", $0) }
        return LocalServer(options)
    }

    /// What the server says before it has a log of its own. Kept from one start only.
    private static func openLog(_ data: URL) -> FileHandle? {
        let file = data.appending(path: "server-start.log")
        FileManager.default.createFile(atPath: file.path(percentEncoded: false), contents: nil)
        return try? FileHandle(forWritingTo: file)
    }

    private func keepAwake() { Awake.shared.set(running?.published == true || activity.streaming || activity.downloading, for: .server) }

    private func forgetRunning() {
        running = nil
        activity = Activity(streaming: false, downloading: false)
        keepAwake()
    }

    private func stopLocal() async {
        forgetRunning()
        await local.stop()
    }

    private func failLocal() {
        let was = state.connection
        window?.closePage()
        state.connection = nil
        set(.error(target: was?.target ?? state.chosen ?? .local, name: was?.name ?? "", origin: was?.origin, reason: .localStartup, port: nil))
    }

    private func openLocal(_ ticket: Int, _ target: Target, insteadOf profile: ServerProfile?, announced: Bool = true) async {
        @MainActor func fail(_ reason: FailureReason, _ port: Int? = nil) {
            guard requests.isCurrent(ticket) else { return }
            set(.error(target: target, name: profile?.name ?? "", origin: profile?.origin, reason: reason, port: port))
        }
        let found: LocalServer.Connection
        do { found = try await gate.start(local) } catch {
            NSLog("server: %@", String(describing: error))
            refreshInitialized()
            guard requests.isCurrent(ticket) else { return await stopLocal() }
            if case LocalServer.Failure.portBusy(let port) = error { return fail(.portBusy, port) }
            return fail(.localStartup)
        }
        guard requests.isCurrent(ticket), let window else { return await stopLocal() }
        if found != running { activity = Activity(streaming: false, downloading: false) }
        running = found
        refreshInitialized()
        keepAwake()
        let page = PlainPage(.thisMac(found.origin), shell: self)
        window.open(page)
        guard await page.opened() else {
            window.closePage()
            await stopLocal()
            return fail(.localStartup)
        }
        guard requests.isCurrent(ticket) else { return await stopLocal() }
        state.connection = ShellConnection(target: .local, name: "", origin: found.origin, version: found.status.version,
                                      restricted: found.status.restricted, secure: found.status.secure, fallbackFrom: profile?.name)
        standsInFor = profile == nil ? nil : target
        if child { stay() }
        if profile == nil { remember(target) }
        set(.connected)
        guard let profile else { return }
        if announced { show { .fallback(id: $0, server: profile.name) } }
        startRepoll(profile)
    }

    private func startRepoll(_ profile: ServerProfile) {
        stopRepoll()
        repoll = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: Self.repollEvery)
                guard !Task.isCancelled else { return }
                switch await probe(profile.origin) {
                case .success, .failure(.accessRequired):
                    guard !Task.isCancelled else { return }
                    return show { .serverBack(id: $0, server: profile.name) }
                default: break
                }
            }
        }
    }

    private func stopRepoll() {
        repoll?.cancel()
        repoll = nil
    }

    private func startInBackground() async -> Bool {
        do { running = try await gate.start(local) } catch {
            NSLog("server: %@", String(describing: error))
            push()
            return false
        }
        refreshInitialized()
        keepAwake()
        push()
        return true
    }

    func restartLocal() async -> Bool {
        if window != nil, isConnected, state.connection?.target == .local {
            let instead = profile(standsInFor), target = instead == nil ? Target.local : standsInFor ?? .local
            let ticket = nextRequest()
            let ok = await turns.run { [self] in
                set(.connecting(target: .local, name: "", origin: nil))
                await dropPage()
                await stopLocal()
                await openLocal(ticket, target, insteadOf: instead, announced: false)
                return isConnected
            }
            if ok { show { .localRestarted(id: $0) } }
            return ok
        }
        guard running != nil else { return true }
        return await turns.run { [self] in
            // Going to another server has stopped it meanwhile.
            guard running != nil, !quitting else { return true }
            await stopLocal()
            let ok = await startInBackground()
            if ok { show { .localRestarted(id: $0) } }
            return ok
        }
    }

    /// The server went down to restore a backup. Its page waits for it, unless it comes back on another port.
    private func resumeLocal() async {
        let before = running?.origin, unchanged = requests.unchanged()
        forgetRunning()
        push()
        await turns.run { [self] in
            @MainActor func wanted() -> Bool { !quitting && unchanged() }
            // Meanwhile somebody may have gone to another server, and this one is not needed there.
            guard wanted(), state.connection?.target == .local else {
                // It was kept for the restart that is not coming.
                if running == nil { await stopLocal() }
                return
            }
            // A backup it cannot start with makes the first start fail; the next one has the previous data again.
            var ok = await startInBackground()
            if !ok, wanted() { ok = await startInBackground() }
            guard wanted(), isConnected, state.connection?.target == .local else { return }
            guard ok else { return failLocal() }
            // Without a window the next one asks for the address.
            guard running?.origin != before, window != nil else { return }
            await openLocal(nextRequest(), standsInFor ?? .local, insteadOf: profile(standsInFor), announced: false)
        }
    }

    // MARK: settings

    private var needsSetup: Bool { !initialized && settings.downloadDir == nil }
    private var downloadFolder: String { settings.downloadDir ?? data.appending(path: LocalServer.downloadsDirectory).path(percentEncoded: false) }

    private var restartNeeded: Bool {
        guard running != nil else { return false }
        guard var launched = local.launchedSettings else { return true }
        launched.downloadDir = settings.downloadDir
        return launched != settings
    }

    private var places: DownloadPlaces {
        let folders: [URL] = [.moviesDirectory, .desktopDirectory, .documentsDirectory, .downloadsDirectory, .musicDirectory, .picturesDirectory]
        return DownloadPlaces(home: NSHomeDirectory(), userData: data.path(percentEncoded: false).droppingLastSlash,
                              knownFolders: folders.map { $0.path(percentEncoded: false).droppingLastSlash },
                              installDir: Bundle.main.bundleURL.path(percentEncoded: false).droppingLastSlash)
    }

    private func refreshInitialized() {
        var folder: ObjCBool = false
        initialized = FileManager.default.fileExists(atPath: data.appending(path: LocalServer.instanceDirectory).path(percentEncoded: false), isDirectory: &folder) && folder.boolValue
    }

    private func refuses(_ folder: String?) -> Bool {
        folder != settings.downloadDir && (initialized || (folder != nil && preparedFolders[folder ?? ""] == nil))
    }

    func save(_ next: LocalSettings) async -> (ok: Bool, restartNeeded: Bool) {
        if next == settings { return (true, restartNeeded) }
        if refuses(next.downloadDir) { return (false, false) }
        return await gate.fromSettings(turns) { [self] in
            refreshInitialized()
            guard !refuses(next.downloadDir) else { return (false, false) }
            do {
                try next.write(data)
                if next.downloadDir != settings.downloadDir {
                    ownership = next.downloadDir.map { DownloadOwnership(dir: $0, owned: preparedFolders[$0] == true) }
                    if let ownership { try DownloadFolder.writeOwnership(ownership, to: data) } else { discard(DownloadFolder.ownershipFile) }
                }
            } catch { return (false, false) }
            settings = next
            push()
            return (true, restartNeeded)
        }
    }

    func prepareFolder(_ folder: String?) async -> DownloadDirResult {
        let result = await DownloadFolder.prepare(folder, places: places)
        if case .ok(let dir, let owned) = result { preparedFolders[dir] = owned }
        return result
    }

    func cancelSetup() async {
        guard case .setup = state.screen else { return }
        if let back = setupReturn {
            setupReturn = nil
            return await connect(back)
        }
        _ = nextRequest()
        await turns.run { [self] in if case .setup = state.screen { set(.welcome) } }
    }

    func setLocale(_ choice: ShellLocale?) {
        state.localeChoice = choice
        state.locale = ShellPrefs.effectiveLocale(choice: choice, systemLocale: Locale.preferredLanguages.first ?? "en")
        DeskWords.locale = state.locale.rawValue
        writePrefs()
        push()
    }

    func setPrefs(_ prefs: AppPrefs) -> Bool {
        var ok = true
        if prefs.openAtLogin != state.app.prefs.openAtLogin {
            do { if prefs.openAtLogin { try SMAppService.mainApp.register() } else { try SMAppService.mainApp.unregister() } } catch { ok = false }
        }
        state.app.prefs.checkUpdates = prefs.checkUpdates
        readLoginItem()
        writePrefs()
        push()
        return ok
    }

    private func writePrefs() {
        var prefs = ShellPrefs.read(data)
        (prefs.locale, prefs.checkUpdates) = (state.localeChoice, state.app.prefs.checkUpdates)
        try? prefs.write(data)
    }

    private func readLoginItem() {
        let status = SMAppService.mainApp.status
        state.app.loginItem = switch status {
        case .enabled: .enabled
        case .requiresApproval: .requiresApproval
        // Also what the system says of an app that has never asked.
        default: .notRegistered
        }
        state.app.prefs.openAtLogin = status == .enabled
    }

    func openSettings() {
        guard !childLocked else { return }
        readLoginItem()
        settingsWindow.open()
        push()
    }

    // MARK: saved servers

    func save(id: String?, name: String?, origin: String?) async -> ProfileResult {
        await profileTurns.run { [self] in
            guard let name = ServerProfiles.normalizeProfileName(name) else { return .failure(.invalidName) }
            guard let origin = ServerProfiles.normalizeProfileOrigin(origin) else { return .failure(.invalidData) }
            let known = id ?? UUID().uuidString.lowercased()
            guard let next = id == nil ? profiles.adding(id: known, name: name, origin: origin) : profiles.updating(id: known, name: name, origin: origin) else {
                return .failure(.invalidData)
            }
            guard keep(next) else { return .failure(.saveFailed) }
            // What is asked whether it is back is the address it has now.
            if repoll != nil, standsInFor == .profile(known), let changed = profiles.find(known) {
                if case .serverBack = state.toast { hideToast() }
                state.connection?.fallbackFrom = changed.name
                startRepoll(changed)
            }
            push()
            return profiles.find(known).map { .success($0) } ?? .failure(.notFound)
        }
    }

    private func keep(_ next: ProfileStore) -> Bool {
        do { try next.write(data) } catch { return false }
        profiles = next
        return true
    }

    func delete(_ id: String?) async -> Bool {
        guard let id else { return false }
        let target = Target.profile(id)
        let work: @MainActor () async -> Bool = { [self] in await profileTurns.run { [self] in removeProfile(id) } }
        return state.chosen == target || shownTarget == target ? await gate.fromSettings(turns, work) : await work()
    }

    private func removeProfile(_ id: String) -> Bool {
        let target = Target.profile(id)
        guard profiles.find(id) != nil, state.connection?.target != target else { return false }
        if case .error = state.screen {} else if shownTarget == target { return false }
        guard keep(profiles.removing(id)) else { return false }
        if state.chosen == target {
            stopRepoll()
            switch state.toast {
            case .fallback, .serverBack: hideToast()
            default: break
            }
            state.connection?.fallbackFrom = nil
            standsInFor = nil
            remember(state.connection?.target == .local ? .local : nil)
        }
        push()
        return true
    }

    func probeTyped(_ origin: String?) async -> Result<StatusInfo, StatusProbe.Failure> {
        guard let origin else { return .failure(.invalid) }
        return await probe(origin)
    }

    // MARK: recovering an account, and a fresh start

    enum Recovered {
        case invalid, invalidKey, unknownAccount, unavailable
        case weakPassword(String?)
        case result(AccountRecoveryResult)
    }

    func recover(_ username: String, _ password: String, _ recoveryKey: String) async -> Recovered {
        guard !childLocked, !recovering else { return .unavailable }
        recovering = true
        defer { recovering = false }
        let username = username.trimmingCharacters(in: .whitespacesAndNewlines), recoveryKey = recoveryKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let key = recoveryKey.uppercased().filter { !$0.isWhitespace && $0 != "-" }.map { $0 == "O" ? "0" : "IL".contains($0) ? "1" : $0 }
        guard (1...200).contains(username.utf16.count), (6...1024).contains(password.utf16.count), key.count == 32,
              key.allSatisfy({ "0123456789ABCDEFGHJKMNPQRSTVWXYZ".contains($0) }) else { return .invalid }
        guard localInUse else { return .unavailable }
        // A password the rules refuse must not cost a restart.
        let checked = await local.checkAccountRecovery(username: username, recoveryKey: recoveryKey, password: password)
        switch checked.outcome {
        case .unknownAccount: return .unknownAccount
        case .recoveryFailed: return .invalidKey
        case .weakPassword: return .weakPassword(checked.reason)
        case .match: break
        default: return .unavailable
        }
        guard !childLocked else { return .unavailable }
        local.setOneShotEnvironment(["ADMIN_USERNAME": username, "ADMIN_PASSWORD_RESET": password, "DESKTOP_ACCOUNT_RECOVERY": "1", "DESKTOP_RECOVERY_KEY": recoveryKey])
        let (answers, heard) = AsyncStream<AccountRecoveryResult>.makeStream()
        var received: AccountRecoveryResult?
        heardRecovery = { received = $0; heard.yield($0) }
        defer { heardRecovery = nil }
        let wasRunning = running != nil
        var ok = await restartLocal()
        if ok, !wasRunning { ok = await turns.run { [self] in await startInBackground() } }
        local.clearOneShotEnvironment()
        let failed = AccountRecoveryResult(outcome: .recoveryFailed)
        guard ok else { return .result(received?.outcome == .restartRequired ? received ?? failed : failed) }
        let limit = Task { try await Task.sleep(for: Self.recoveryLimit); heard.finish() }
        defer { limit.cancel() }
        for await answer in answers { return .result(answer) }
        return .result(failed)
    }

    /// Moves what the server on this Mac has to the Trash and starts from the welcome page.
    func reset(deleteDownloads: Bool, forgetServers: Bool, over owner: NSWindow?) async -> (ok: Bool, cancelled: Bool, downloadsKept: Bool) {
        let folder = downloadFolder
        // The desktop app may have been given the same folder by hand.
        let shared = Parts.desktopData.flatMap { LocalSettings.read($0).downloadDir }.map { URL(filePath: $0).resolvingSymlinksInPath().path == URL(filePath: folder).resolvingSymlinksInPath().path } == true
        let trash = deleteDownloads && !shared ? await DownloadFolder.mayTrashReal(folder, stored: settings.downloadDir, ownership: ownership, places: places) : false
        var detail = [DeskWords.text("reset.detail"), trash ? DeskWords.text("reset.detailDownloads", ["dir": folder]) : DeskWords.text("reset.detailKeepsFilms")]
        if forgetServers { detail.append(DeskWords.text("reset.detailServers")) }
        let answer = await Dialogs.ask(DeskWords.text("reset.title"), detail: detail.joined(separator: "\n\n"), style: .warning,
                                       buttons: [DeskWords.text("reset.confirm"), DeskWords.text("reset.cancel")], over: owner)
        guard answer == .alertFirstButtonReturn else { return (false, true, true) }
        let previous = state.connection?.target
        var leftovers: [String] = []
        let done: (ok: Bool, touched: Bool, kept: Bool) = await gate.fromSettings(turns) { [self] in
            guard downloadFolder == folder, !quitting else { return (false, false, true) }
            resetting = true
            defer { resetting = false }
            _ = nextRequest()
            stopRepoll()
            hideToast()
            await dropPage()
            window?.closePage()
            await stopLocal()
            // Another copy of the app may be running the server on the same data.
            guard let lock = try? InstanceLock(data) else { return (false, true, true) }
            defer { lock.release() }
            let instance = data.appending(path: LocalServer.instanceDirectory)
            if FileManager.default.fileExists(atPath: instance.path(percentEncoded: false)) {
                do { try FileManager.default.trashItem(at: instance, resultingItemURL: nil) } catch { return (false, true, true) }
            }
            var kept = !trash
            if trash, FileManager.default.fileExists(atPath: folder) {
                do { try FileManager.default.trashItem(at: URL(fileURLWithPath: folder), resultingItemURL: nil) } catch { kept = true }
            }
            await PlainPage.forgetThisMac()
            leftovers = ["local-settings.json", "startup.json", LocalServer.portFile, DownloadFolder.ownershipFile].filter { !discard($0) }
            if forgetServers {
                // An answer still on its way would write its sign-in down again.
                RemoteServer.forgetClients()
                if let why = SessionKeys().forgetAll() { leftovers.append(why) }
                ServerChoices.forgetAll()
                await PlainPage.forgetOthers()
                if !(await profileTurns.run { [self] in keep(ProfileStore()) }) { leftovers.append("connection.json") }
            }
            (settings, ownership, preparedFolders) = (.defaults, nil, [:])
            (state.chosen, state.connection, standsInFor) = (nil, nil, nil)
            refreshInitialized()
            set(.welcome)
            settingsWindow.close()
            return (true, true, kept)
        }
        if !done.ok, done.touched, let previous { Task { await connect(previous) } }
        var said: [String] = []
        if done.ok, deleteDownloads, done.kept { said.append(DeskWords.text("reset.downloadsKept", ["dir": folder])) }
        if !leftovers.isEmpty { said.append(DeskWords.text("reset.leftovers", ["reason": leftovers.joined(separator: ", ")])) }
        if !said.isEmpty { Task { for text in said { await Dialogs.say(text, close: DeskWords.system("OK"), over: window?.window) } } }
        return (done.ok, false, done.kept)
    }

    /// Whether the file is gone.
    @discardableResult private func discard(_ file: String) -> Bool {
        let place = data.appending(path: file)
        try? FileManager.default.removeItem(at: place)
        return !FileManager.default.fileExists(atPath: place.path(percentEncoded: false))
    }

    // MARK: what the pages tell

    func act(onToast id: Int) {
        guard let toast = state.toast, toast.id == id else { return }
        switch toast {
        case .fallback, .serverBack: if let chosen = state.chosen { Task { await connect(chosen) } }
        default: break
        }
        hideToast()
    }

    func dismiss(toast id: Int) { if state.toast?.id == id { hideToast() } }

    func reload() { window?.reload() }

    /// The child is where the page is now.
    private func stay() {
        childAt = state.connection?.target ?? shownTarget ?? childAt
        guard let connection = state.connection, case .profile(let id) = connection.target else { return }
        childServer = ServerProfile(id: id, name: connection.name, origin: connection.origin)
    }

    func child(_ now: Bool) {
        if now { stay() } else { (childAt, childServer) = (nil, nil) }
        guard child != now else { return }
        child = now
        if childLocked { settingsWindow.close() }
        push()
    }

    private func saving(_ change: Int) {
        savingFiles += change
        push()
    }

    /// The page left its server, or the server left it.
    func pageFailed() {
        guard isConnected, let was = state.connection else { return }
        window?.closePage()
        state.connection = nil
        set(.error(target: was.target, name: was.name, origin: was.origin, reason: .unreachable, port: nil))
    }
}

extension Toast {
    var id: Int {
        switch self {
        case .fallback(let id, _), .serverBack(let id, _), .downloadDone(let id, _), .downloadFailed(let id, _), .localRestarted(let id), .update(let id, _): id
        }
    }
}
