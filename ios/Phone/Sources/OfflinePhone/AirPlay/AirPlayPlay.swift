import AVFoundation
import Foundation
import Observation
import OfflineCore
import OfflineEngine

@MainActor @Observable
public final class AirPlayPlay: Identifiable {
    public enum Stage: Equatable {
        case choosing, playing, sound
    }

    public struct Choice: Identifiable, Equatable, Sendable {
        public let id: Int
        public let label: String
        public let language: String?
    }

    public let id = UUID()
    public let film: AirPlayFilm
    public let player: PlayerModel
    public let screen: AVPlayer
    public private(set) var stage = Stage.choosing
    public var television: String? { namesOutputs ? route : nil }
    private var route: String?
    public private(set) var subtitles: [Choice] = []
    public private(set) var subtitle: Int?
    /// The chosen output when it takes the sound and no picture, such as a HomePod.
    public private(set) var speakers: String?
    /// The output chosen here that has not shown the picture yet; a television takes seconds to do so.
    public private(set) var connecting: String?
    /// The list was closed on a Mac, and whether a television was chosen in it shows only by the picture.
    public var isWaiting: Bool { asked && !listIsOpen }
    /// The list was closed on a Mac and no television took the film.
    public private(set) var notTaken = false
    /// A Mac does not tell an app where it plays, so nothing has a name there and speakers look the same as nothing chosen.
    public var namesOutputs: Bool { output != nil }
    /// This device plays no HDR with subtitles itself, so no television is asked about it.
    public let isFlatHere: Bool
    public private(set) var failed = false
    /// The film is being closed, which may wait for the server.
    public private(set) var leaving = false
    /// The subtitles shown on the phone cannot go to the television.
    public private(set) var lacksSubtitles: Bool
    public var title: String { film.title }
    public var line: String { film.line }

    @ObservationIgnored private let steady: SteadyEngine
    @ObservationIgnored private let journal: Journal
    @ObservationIgnored private let report: @MainActor () async -> Void
    @ObservationIgnored private let output: (@MainActor () -> String?)?
    private static let unnamed = "television"
    private var asked = false
    private var listIsOpen = false
    @ObservationIgnored private var isShownThere = false
    @ObservationIgnored private let second: Double
    @ObservationIgnored private var televisions: Set<String> = []
    /// The film is sent in ordinary colours, because this television takes no HDR with subtitles.
    public private(set) var isOrdinary = false
    /// Televisions without HDR, which take an HDR film only without subtitles, and until when that is believed.
    private static let flatKey = "airplayWithoutHDR"
    /// An Apple TV may move to another screen, and a slow one may look the same once. Found again, it holds for longer.
    private static let (firstFlat, againFlat) = (24 * 3600.0, 30 * 24 * 3600.0)
    /// Those that only may be such, because the film never got ready on them. Known for this film.
    @ObservationIgnored private var perhapsFlat: Set<String> = []
    /// The server tried to make an ordinary picture and could not.
    @ObservationIgnored private var cannotBeOrdinary = false
    @ObservationIgnored private var receiver: String?
    /// The output the phone had before this screen; nobody chose it here.
    @ObservationIgnored private var found: String?
    @ObservationIgnored private var probing: String?
    /// Where the film stood before it was tried on an output.
    @ObservationIgnored private var probedAt: Double?
    @ObservationIgnored private var pretended: String?
    /// How the outputs changed, for the server's log. Letters stand for their names.
    @ObservationIgnored private var steps: [String] = []
    @ObservationIgnored private var outputs: [String] = []
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let began = ProcessInfo.processInfo.systemUptime
    @ObservationIgnored private var externalWatch: NSKeyValueObservation?
    @ObservationIgnored private var itemWatch: NSKeyValueObservation?
    @ObservationIgnored private var routeWatch: NSObjectProtocol?
    @ObservationIgnored private var activation: Task<Void, Never>?
    @ObservationIgnored private var departure: Task<Void, Never>?
    @ObservationIgnored private var simulator: Task<Void, Never>?
    @ObservationIgnored private var subtitleLoad: Task<Void, Never>?
    @ObservationIgnored private var selectionGroup: AVMediaSelectionGroup?
    @ObservationIgnored private var selectionOptions: [AVMediaSelectionOption?] = []
    /// What the page and the server call the subtitles of a film from the server, in the order of `subtitles`.
    @ObservationIgnored private var offered: [String] = []
    /// The one the viewer wants, even where the television cannot get it.
    @ObservationIgnored private var wanted: String?
    /// The subtitles of a saved film were chosen here, so its language does not decide any more.
    @ObservationIgnored private var picked = false
    /// What the phone knows about the texts inside the film, in their order.
    @ObservationIgnored private let described: [JSON]
    public let texts: Texts
    @ObservationIgnored private var started = false
    @ObservationIgnored private var finishing = false
    @ObservationIgnored private var abandoned = false
    /// Whether the film should play once a television shows it.
    @ObservationIgnored private var meant: Bool
    /// Paused here because the television went away, not by the viewer.
    @ObservationIgnored private var held = false
    @ObservationIgnored private var ended = false
    @ObservationIgnored private var captured = (position: 0.0, playing: false, sound: 0)
    @ObservationIgnored private var answer: JSON?
    @ObservationIgnored private var waiters: [CheckedContinuation<JSON, Never>] = []

    public convenience init?(_ film: AirPlayFilm, client: Client, store: PocketStore?, pocketServer: PocketServer?,
                             preferences: Preferences, texts: Texts) {
        self.init(film, client: client, store: store, pocketServer: pocketServer, preferences: preferences, texts: texts,
                  engine: { SystemEngine() }, report: {})
    }

    public convenience init?(_ film: AirPlayFilm, client: Client, store: PocketStore?, pocketServer: PocketServer?,
                             preferences: Preferences, texts: Texts, report: @escaping @MainActor () async -> Void) {
        self.init(film, client: client, store: store, pocketServer: pocketServer, preferences: preferences, texts: texts,
                  engine: { SystemEngine() }, report: report)
    }

    init?(_ film: AirPlayFilm, client: Client, store: PocketStore?, pocketServer: PocketServer?,
          preferences: Preferences, texts: Texts, engine: @escaping @MainActor () -> any Engine,
          report: @escaping @MainActor () async -> Void = {},
          output: (@MainActor () -> String?)? = AirPlayPlay.systemOutput, flatHere: Bool = AirPlayPlay.isFlatSystem, second: Double = 1) {
        let saved: PocketTitle?
        let playingClient: Client
        let source: Source
        // The player files the place under the path and the addon of its source.
        let filed: (JSON) -> JSON = { raw in
            guard let progress = film.progress else { return raw }
            return raw.with("localPath", progress["path"]).with("addonKey", progress["addonKey"])
        }
        if film.saved != nil {
            guard let store, let pocketServer, let id = film.savedId,
                  let title = store.ready.first(where: { $0.id == id }),
                  let known = Source(filed(["sourceId": .string(title.id), "kind": "library", "playable": true])) else { return nil }
            saved = title
            playingClient = Client(Address("http://pocket.invalid")!, transport: PocketTransport(server: pocketServer))
            source = known
        } else {
            guard let raw = film.source, let known = Source(filed(raw.with("playable", true))) else { return nil }
            saved = nil
            playingClient = client
            source = known
        }
        let key = film.progress?["key"].text ?? saved?.progressKey
        let place: PlayKeeper.Place = key.map {
            .title($0, stableKey: film.progress?["stableKey"].text, mediaSource: film.progress?["mediaSourceId"].text)
        } ?? .item
        let keeper = PlayKeeper(playingClient, place, server: source.item)
        let tracks: [String: JSON] = [
            "audioTrack": .number(Double(film.sound)),
            "subtitleTrack": .null,
            "subtitleLanguage": .null,
        ]
        let order = PlayOrder(source: source, start: film.position, name: film.title, line: film.line,
                              poster: film.poster, keeper: keeper, tracks: tracks)
        let made = engine()
        let screen = (made as? SystemEngine)?.player ?? AVPlayer()
        let id = saved?.id
        let map: (URL) -> URL? = { url in
            guard let store, let id, let title = store.ready.first(where: { $0.id == id }),
                  url.path == "/api/media/" + id else { return nil }
            return store.file(title)
        }
        let steady = SteadyEngine(made, file: map, clock: { ProcessInfo.processInfo.systemUptime },
                                  wait: { seconds in try? await Task.sleep(for: .seconds(seconds)) })
        steady.duration = film.duration
        let player = PlayerModel(playingClient, steady, order, preferences: preferences, texts,
                                 capabilities: Self.capabilities())
        self.film = film
        meant = film.playing
        described = saved?["texts"].items ?? []
        self.texts = texts
        lacksSubtitles = film.saved == nil && film.texts == nil
        wanted = film.texts?["wanted"].text
        if let asked = film.texts { player.also = ["texts": asked] }
        self.player = player
        self.screen = screen
        self.steady = steady
        self.client = client
        journal = client.journal
        self.report = report
        (self.output, self.second, isFlatHere) = (output, second, flatHere)
        steady.tells = { [weak self] what in
            self?.step(what)
            // The viewer may close the app over a film that stands.
            if what.hasPrefix("refused") { self?.tellSteps() }
        }
        steady.isHDR = { [weak player] in player?.descriptor["playing"]["hdr"].text != nil }
        steady.wantsTexts = { [weak self] in self?.wanted != nil }
        steady.delivered = { [weak player] in
            guard film.saved == nil, let id = player?.descriptor["id"].text else { return 0 }
            return (try? await client.json("/api/playback/\(id)/status", timeout: 3))?["fetched"].double ?? 0
        }
        steady.refusedTexts = { [weak self] sure in self?.refusedWithSubtitles(sure: sure) ?? false }
        steady.tookTexts = { [weak self] in
            guard let self, !isOrdinary, let name = airPlayName else { return }
            Self.forgetFlat(name)
        }
        (made as? SystemEngine)?.refusedTexts = { [weak steady] in steady?.heardRefusal() ?? false }
        // The server may have forgotten the source while the film stood. Only the page can look an addon's source up again.
        player.renewed = { [weak self] order, _, _ in
            guard film.saved == nil, let path = film.source?["localPath"].text else {
                self?.failed = true
                return nil
            }
            guard let raw = try? await client.fileSource(path), let fresh = Source(filed(raw.with("playable", true))) else { return nil }
            return order.with(fresh)
        }
        player.leave = { [weak self] in
            guard let self else { return }
            // Nobody has seen an end the film reached while an output was only being tried.
            ended = stage != .choosing
            Task { _ = await self.finish() }
        }
        let active = screen.isExternalPlaybackActive
        externalWatch = screen.observe(\.isExternalPlaybackActive, options: [.new]) { [weak self] player, _ in
            let active = player.isExternalPlaybackActive
            Task { @MainActor in self?.externalChanged(active) }
        }
        itemWatch = screen.observe(\.currentItem, options: [.new]) { [weak self] player, _ in
            let item = player.currentItem
            Task { @MainActor in self?.itemChanged(item) }
        }
        #if os(iOS)
        routeWatch = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.refreshRoute() }
        }
        #endif
        if active { externalChanged(true) }
    }

    deinit {
        if let routeWatch { NotificationCenter.default.removeObserver(routeWatch) }
    }

    public func start() async {
        guard !started, !finishing else { return }
        started = true
        found = airPlayName
        // Until a television shows it, a Mac plays the film only to have it taken over.
        if !namesOutputs { screen.isMuted = true }
        journal.note("INFO", "AirPlay hand-over started")
        player.pause()
        if wanted != nil, isFlat(airPlayName) {
            isOrdinary = true
            player.also["ordinaryPicture"] = true
        }
        await player.start()
        if isOrdinary, player.trouble != nil, !finishing {
            leaveOrdinary()
            await player.retry(sameFile: true, asIs: true)
        }
        isOrdinary = isOrdinary && player.descriptor["ordinaryPicture"].isTrue
        steady.duration = player.duration > 0 ? player.duration : film.duration
        itemChanged(screen.currentItem)
        // A television chosen while the server was preparing the film was not asked about its picture.
        if let name = airPlayName, name == receiver { fitReceiver(name) }
        refreshRoute()
        #if DEBUG && os(macOS)
        // Stands for a television that takes the film once the list was opened.
        if ProcessInfo.processInfo.environment["ATV_TELEVISION"] == "1" {
            simulator = Task { [weak self] in
                while self?.asked == false { try? await Task.sleep(for: .seconds(0.5)) }
                try? await Task.sleep(for: .seconds(4))
                guard let self, !Task.isCancelled else { return }
                externalChanged(true)
                // It really plays here, where nobody asked for its sound.
                screen.isMuted = true
            }
        }
        #endif
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["ATV_TELEVISION"] == "speakers" {
            simulator = Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                guard let self, !Task.isCancelled else { return }
                pretended = "HomePod"
                refreshRoute()
            }
        }
        if ProcessInfo.processInfo.environment["ATV_TELEVISION"] == "1" {
            simulator = Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                guard let self, !Task.isCancelled, !finishing, stage == .choosing else { return }
                route = "Simulator"
                stage = .playing
                steady.isAway = true
                if meant { player.resume() } else { player.pause() }
                journal.note("INFO", "AirPlay television is active")
            }
        }
        #endif
    }

    public func choose(subtitle index: Int?) {
        guard film.saved != nil else { return choose(offer: index) }
        guard let item = screen.currentItem, let group = selectionGroup else {
            subtitle = nil
            return
        }
        picked = true
        if let index, selectionOptions.indices.contains(index) {
            item.select(selectionOptions[index], in: group)
            subtitle = index
        } else {
            item.select(nil, in: group)
            subtitle = nil
        }
    }

    private func choose(offer index: Int?) {
        guard let asked = film.texts else { return }
        subtitle = index.flatMap { offered.indices.contains($0) ? $0 : nil }
        wanted = subtitle.map { offered[$0] }
        player.also["texts"] = asked.with("wanted", wanted.map { .string($0) } ?? .null)
        if fitPicture() { return select() }
        steady.textsChanged()
        select()
        // The server plays the file as it is, and nothing can be added to that.
        guard subtitle != nil, player.descriptor["mode"].string == "direct" else { return }
        step("subtitles")
        prepareAgain()
    }

    private func prepareAgain(holding: Bool = false) {
        steady.willBeReplaced(holding: holding)
        Task {
            await player.retry(sameFile: true, asIs: true)
            guard isOrdinary, player.trouble != nil, !finishing else { return }
            leaveOrdinary()
            await player.retry(sameFile: true, asIs: true)
        }
    }

    /// The film in HDR without subtitles is better than none.
    private func leaveOrdinary() {
        step("no ordinary picture")
        (cannotBeOrdinary, isOrdinary, steady.textsRefused) = (true, false, true)
        player.also["ordinaryPicture"] = false
    }

    static func isKnownFlat(_ name: String, now: Date = Date()) -> Bool {
        (UserDefaults.standard.dictionary(forKey: flatKey)?[name] as? Double).map { now.timeIntervalSince1970 < $0 } ?? false
    }

    static func rememberFlat(_ name: String, now: Date = Date()) {
        var all = UserDefaults.standard.dictionary(forKey: flatKey) ?? [:]
        all[name] = now.timeIntervalSince1970 + (all[name] == nil ? firstFlat : againFlat)
        UserDefaults.standard.set(all, forKey: flatKey)
    }

    /// It was only slow, or it has another screen now.
    static func forgetFlat(_ name: String) {
        guard var all = UserDefaults.standard.dictionary(forKey: flatKey), all.removeValue(forKey: name) != nil else { return }
        UserDefaults.standard.set(all, forKey: flatKey)
    }

    private func isFlat(_ name: String?) -> Bool {
        guard namesOutputs else { return isFlatHere || perhapsFlat.contains(Self.unnamed) }
        return name.map { Self.isKnownFlat($0) || perhapsFlat.contains($0) } ?? false
    }

    /// Another television may take what the last one refused, and the other way round.
    private func fitReceiver(_ name: String) {
        if receiver != name { steady.outputChanged() }
        receiver = name
        if !fitPicture() { steady.textsChanged(refused: isFlat(name)) }
    }

    /// True when the film is opened in another way.
    @discardableResult
    func refusedWithSubtitles(sure: Bool = true) -> Bool {
        guard let name = airPlayName else { return false }
        if sure, namesOutputs { Self.rememberFlat(name) } else { perhapsFlat.insert(name) }
        return fitPicture()
    }

    /// Asks the server for the picture this television can show with the chosen subtitles. True when that is another one than now.
    private func fitPicture() -> Bool {
        guard player.descriptor["ordinaryPicture"].isTrue, !cannotBeOrdinary else { return false }
        let ordinary = wanted != nil && isFlat(airPlayName)
        guard ordinary != isOrdinary else { return false }
        steady.textsRefused = isFlat(airPlayName)
        isOrdinary = ordinary
        player.also["ordinaryPicture"] = .bool(ordinary)
        step(ordinary ? "ordinary picture" : "HDR picture")
        prepareAgain(holding: ordinary)
        return true
    }

    /// Shows the chosen subtitles in the film that is open.
    private func select() {
        guard let item = screen.currentItem, let group = selectionGroup else {
            lacksSubtitles = film.texts == nil || wanted != nil && (subtitle == nil || isBare)
            return
        }
        let option = subtitle.flatMap { selectionOptions.indices.contains($0) ? selectionOptions[$0] : nil }
        item.select(option, in: group)
        lacksSubtitles = wanted != nil && option == nil
    }

    /// The film is open without the subtitles the server offers, because the screen refused them.
    private var isBare: Bool {
        (screen.currentItem?.asset as? AVURLAsset)?.url.lastPathComponent == "index-0.m3u8"
    }

    /// For a screen that is gone: nobody is left to ask about the sound, so the answer never waits for it.
    public func close() async {
        abandoned = true
        if !finishing { _ = await finish() } else if answer == nil, stage == .sound { finalize() }
    }

    public func finish() async -> JSON {
        if let answer { return answer }
        if !finishing {
            finishing = true
            leaving = true
            activation?.cancel()
            departure?.cancel()
            simulator?.cancel()
            let plays = stage == .choosing || held ? meant : player.isMeantToPlay
            let place = stage == .choosing ? probedAt ?? player.position : player.position
            let kept = keepsOutput ? airPlayName : nil
            let away = stage == .playing
            captured = (place, plays && player.trouble == nil, player.sounds.isEmpty ? film.sound : player.sound)
            await player.close(at: place)
            var stays = kept != nil
            if let kept, airPlayName != kept {
                try? await Task.sleep(for: .seconds(0.5))
                // The speakers are gone, and the film must not go on from the phone instead.
                if airPlayName != kept { (stays, captured.playing) = (false, false) }
            }
            step("end")
            if film.saved != nil {
                let report = report
                Task { await report() }
            }
            journal.note("INFO", "AirPlay hand-over ended")
            // On a Mac the output belongs to the player, and goes with it.
            if namesOutputs, away || hasAirPlayOutput, !stays {
                let free = await releaseOutput()
                if !free, !abandoned {
                    stage = .sound
                    leaving = false
                    step("sound stays")
                    tellSteps()
                    journal.note("WARN", "AirPlay output remained after release")
                } else if answer == nil {
                    finalize()
                }
            } else if answer == nil {
                finalize()
            }
        } else if stage == .sound {
            // Asked a second time: the viewer goes back even if the sound stays on the television.
            _ = await releaseOutput()
            if answer == nil { finalize() }
        }
        return await waitForAnswer()
    }

    public func done() async -> JSON {
        await waitForAnswer()
    }

    public func retry() async {
        failed = false
        if isOrdinary { leaveOrdinary() }
        step("retry")
        await player.retry(sameFile: true)
        guard !finishing, !screen.isExternalPlaybackActive, stage == .choosing else { return }
        // An output chosen meanwhile was tried on the film that is gone.
        activation?.cancel()
        (activation, probing) = (nil, nil)
        player.pause()
        refreshRoute()
    }

    private func waitForAnswer() async -> JSON {
        if let answer { return answer }
        return await withCheckedContinuation { waiters.append($0) }
    }

    private func finalize() {
        guard answer == nil else { return }
        step("back")
        tellSteps()
        var value: JSON = [
            "position": .number(max(0, captured.position)),
            "playing": .bool(captured.playing),
            "sound": .number(Double(captured.sound)),
            "ended": .bool(ended),
        ]
        if film.texts != nil { value = value.with("subtitle", wanted.map { .string($0) } ?? .null) }
        answer = value
        let waiting = waiters
        waiters = []
        waiting.forEach { $0.resume(returning: value) }
    }

    /// The viewer has opened the system's list on a Mac. A television takes only a film that plays, so it plays meanwhile without a sound.
    public func listOpened() {
        guard !namesOutputs, started, !finishing else { return }
        listIsOpen = true
        guard stage == .choosing else { return }
        (asked, notTaken) = (true, false)
        refreshRoute()
    }

    public func listClosed() { listIsOpen = false }

    func externalChanged(_ active: Bool) {
        isShownThere = active
        guard started, !finishing else { return }
        step(active ? "picture" : "no picture")
        if active {
            failed = false
            let before = namesOutputs ? nil : probedAt
            (probing, probedAt, speakers, connecting) = (nil, nil, nil, nil)
            (asked, notTaken) = (false, false)
            screen.isMuted = false
            if let name = airPlayName { televisions.insert(name) }
            activation?.cancel()
            activation = nil
            departure?.cancel()
            departure = nil
            // A change of sound and a reopening come here too; they leave a paused film paused.
            guard stage != .playing else {
                if held, meant { player.resume() }
                held = false
                return
            }
            stage = .playing
            steady.isAway = true
            refreshRoute()
            // The film went on here while the television was being chosen.
            if let before, player.position > before + 3 { player.seek(before) }
            if meant { player.resume() } else { player.pause() }
            journal.note("INFO", "AirPlay television is active")
        } else if stage == .playing {
            departure?.cancel()
            let mine = stage
            if !held { meant = player.isMeantToPlay }
            // Paused, a Mac would never give the film to the television again.
            if !namesOutputs { screen.isMuted = true } else if !hasAirPlayOutput { hold() }
            departure = Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard let self, !Task.isCancelled, stage == mine, stage == .playing, !screen.isExternalPlaybackActive, !finishing else { return }
                player.pause()
                held = false
                steady.isAway = false
                stage = .choosing
                departure = nil
                journal.note("INFO", "AirPlay television is no longer active")
                asked = !namesOutputs
                // Still chosen: the television was slow to come back, or was swapped for a HomePod.
                refreshRoute()
            }
        }
    }

    /// Without an output to play to, the film would go on from the phone.
    private func hold() {
        held = true
        player.pause()
    }

    func refreshRoute() {
        let name = airPlayName
        if name != route { step("output " + letter(name)) }
        route = name
        if name == nil, stage == .playing, departure != nil, !held { return hold() }
        if name == nil, stage == .sound, answer == nil { return finalize() }
        if started, !finishing, stage == .playing, let name, name != receiver { fitReceiver(name) }
        guard started, !finishing, stage == .choosing else { return }
        if name != found { found = nil }
        guard let name else {
            (probing, speakers, connecting) = (nil, nil, nil)
            guard activation != nil else { return }
            activation?.cancel()
            activation = nil
            player.pause()
            return
        }
        guard name != probing else { return }
        probing = name
        speakers = nil
        failed = false
        probe(name)
    }

    /// Plays on the output to see what it takes. A television shows the picture at once; speakers never do.
    private func probe(_ name: String) {
        activation?.cancel()
        step("try")
        // Nobody asked here for the output the phone already had, so it is tried without a sound.
        screen.isMuted = name == found || !namesOutputs
        connecting = name == found || !namesOutputs ? nil : name
        fitReceiver(name)
        let from = player.position
        if probedAt == nil { probedAt = from }
        player.resume()
        activation = Task { [weak self, second] in
            // The server may still be preparing the film; the television is not to blame for that.
            var left = 12
            while left > 0 {
                try? await Task.sleep(for: .seconds(second))
                guard let self, !Task.isCancelled, stage == .choosing, !screen.isExternalPlaybackActive, !finishing else { return }
                if listIsOpen { left = 12 } else if steady.isReady || player.trouble != nil { left -= 1 }
                if namesOutputs, left <= 8, player.trouble == nil, player.position >= from + 3, !televisions.contains(name) { return soundOnly(name) }
            }
            guard let self else { return }
            guard namesOutputs else { return leftHere() }
            (activation, connecting) = (nil, nil)
            player.pause()
            screen.isMuted = false
            failed = true
            step("failed")
            journal.note("WARN", "AirPlay output did not accept playback")
        }
    }

    private func leftHere() {
        (activation, probing, asked, notTaken, route) = (nil, nil, false, true, nil)
        player.pause()
        if let probedAt { player.seek(probedAt) }
        step("not taken")
    }

    /// The picture stays in the phone. Speakers chosen here send the film back at once; those the phone
    /// had before leave the viewer on the screen, to choose a television.
    private func soundOnly(_ name: String) {
        (activation, connecting) = (nil, nil)
        player.pause()
        screen.isMuted = false
        speakers = name
        step("only sound")
        journal.note("INFO", "AirPlay output takes only the sound")
        if name != found { Task { _ = await finish() } }
    }

    /// The sound goes on from the speakers after the way back. A television is let go.
    private var keepsOutput: Bool {
        guard stage == .choosing, player.trouble == nil, let name = airPlayName, !televisions.contains(name) else { return false }
        return name == speakers || name == found
    }

    /// Whether the sound is back in the phone. The system says so for a moment even when it returns to the
    /// television, so only an answer that lasts counts.
    private func releaseOutput() async -> Bool {
        #if os(iOS)
        if hasAirPlayOutput {
            let session = AVAudioSession.sharedInstance()
            try? session.setActive(false, options: .notifyOthersOnDeactivation)
            try? session.setActive(true)
        }
        #endif
        var quiet = 0
        for _ in 0..<8 where !abandoned && answer == nil {
            try? await Task.sleep(for: .seconds(second / 4))
            quiet = hasAirPlayOutput ? 0 : quiet + 1
            if quiet == 4 { break }
        }
        if airPlayName != route { step("output " + letter(airPlayName)) }
        route = airPlayName
        return quiet == 4
    }

    private func step(_ what: String) {
        // A finger on the time line asks for dozens of places.
        if what.hasPrefix("move "), steps.last?.contains(" move ") == true { steps.removeLast() }
        guard steps.count < 60 else { return }
        steps.append(String(format: "%.1f ", ProcessInfo.processInfo.systemUptime - began) + what)
    }

    private func letter(_ name: String?) -> String {
        guard let name else { return "phone" }
        if !outputs.contains(name) { outputs.append(name) }
        return outputs.firstIndex(of: name).flatMap { UnicodeScalar(65 + min($0, 25)).map { String(Character($0)) } } ?? "?"
    }

    private func tellSteps() {
        let told = steps.joined(separator: ", ")
        Task { [client] in try? await client.tell("INFO", "AirPlay hand-over", ["steps": told]) }
    }

    private var hasAirPlayOutput: Bool { airPlayName != nil }

    private var airPlayName: String? {
        if let pretended { return pretended }
        guard let output else { return asked || isShownThere ? Self.unnamed : nil }
        return output()
    }

    private nonisolated static var systemOutput: (@MainActor () -> String?)? {
        #if os(iOS)
        { AVAudioSession.sharedInstance().currentRoute.outputs.first { $0.portType == .airPlay }?.portName }
        #else
        nil
        #endif
    }

    private nonisolated static var isFlatSystem: Bool {
        #if os(macOS)
        !AVPlayer.eligibleForHDRPlayback
        #else
        false
        #endif
    }

    private func itemChanged(_ item: AVPlayerItem?) {
        subtitleLoad?.cancel()
        subtitleLoad = nil
        selectionGroup = nil
        selectionOptions = []
        guard film.saved != nil else { return offersChanged(item) }
        let before = subtitle
        subtitles = []
        subtitle = nil
        guard let item else { return }
        subtitleLoad = Task { [weak self, weak item] in
            guard let item, let asset = item.asset as? AVURLAsset,
                  let group = try? await asset.loadMediaSelectionGroup(for: .legible), !Task.isCancelled else { return }
            let options = group.options.filter { !$0.hasMediaCharacteristic(.containsOnlyForcedSubtitles) }
            guard let self, !Task.isCancelled, screen.currentItem === item else { return }
            selectionGroup = group
            selectionOptions = options
            subtitles = Self.choices(options.map { ($0.displayName, $0.extendedLanguageTag ?? $0.locale?.identifier) },
                                     described: described, texts)
            let wanted = AirPlayLanguage.code(film.subtitle)
            let found = wanted.flatMap { wanted in self.subtitles.first { AirPlayLanguage.code($0.language) == wanted }?.id }
            lacksSubtitles = wanted != nil && found == nil
            if picked { choose(subtitle: before) } else {
                choose(subtitle: found)
                picked = false
            }
        }
    }

    private func offersChanged(_ item: AVPlayerItem?) {
        let offers = player.descriptor["texts"].items
        offered = offers.map { $0["id"].words }
        subtitles = offers.enumerated().map { Choice(id: $0, label: $1["label"].words, language: $1["language"].text) }
        subtitle = wanted.flatMap { offered.firstIndex(of: $0) }
        select()
        guard !offers.isEmpty, let item, let asset = item.asset as? AVURLAsset, asset.url.lastPathComponent == "texts.m3u8" else { return }
        subtitleLoad = Task { [weak self, weak item] in
            guard let group = try? await asset.loadMediaSelectionGroup(for: .legible), !Task.isCancelled else { return }
            var titles: [String?] = []
            for option in group.options {
                let title = AVMetadataItem.metadataItems(from: option.commonMetadata, filteredByIdentifier: .commonIdentifierTitle).first
                titles.append(try? await title?.load(.stringValue))
            }
            guard let self, let item, !Task.isCancelled, screen.currentItem === item else { return }
            selectionGroup = group
            selectionOptions = subtitles.map { choice in titles.firstIndex(of: choice.label).map { group.options[$0] } }
            select()
        }
    }

    /// A film kept by an older server says nothing about its texts, so the phone's own record names them.
    static func choices(_ found: [(name: String, language: String?)], described: [JSON], _ texts: Texts) -> [Choice] {
        let plain = described.filter { !$0["forced"].isTrue }
        let known = plain.count == found.count ? plain : described.count == found.count ? described : []
        return found.enumerated().map { index, option in
            let mine = known.indices.contains(index) ? known[index] : .null
            // A track without a language comes as three delete characters, in its name too.
            let blank = CharacterSet.whitespacesAndNewlines.union(.controlCharacters)
            let told = option.language?.trimmingCharacters(in: blank) ?? ""
            let language = told.isEmpty || told == "und" ? mine["lang"].text : told
            let name = [option.name.trimmingCharacters(in: blank), mine["title"].text ?? "", texts.name(ofLanguage: language)]
                .first { !$0.isEmpty }
            return Choice(id: index, label: name ?? texts("player_subtitles") + " \(index + 1)", language: language)
        }
    }

    private static func capabilities() -> JSON {
        var fields = SystemEngine.capabilities().fields ?? [:]
        fields.removeValue(forKey: "flac")
        fields["airplay"] = true
        fields["wholeList"] = true
        fields["av1"] = false
        fields["containers"] = ["mp4"]
        fields["audioDecode"] = .array(fields["audioDecode"]?.items.filter { $0.string != "flac" } ?? [])
        return .object(fields)
    }
}

private enum AirPlayLanguage {
    static func code(_ language: String?) -> String? {
        guard let short = language?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init), short != "und" else { return nil }
        let known = ["ces": "cs", "cze": "cs", "czech": "cs", "eng": "en", "english": "en",
                     "deu": "de", "ger": "de", "german": "de", "spa": "es", "spanish": "es",
                     "fra": "fr", "fre": "fr", "french": "fr", "ita": "it", "italian": "it",
                     "pol": "pl", "portuguese": "pt", "rus": "ru", "russian": "ru", "slk": "sk",
                     "slo": "sk", "slovak": "sk", "ukr": "uk", "ukrainian": "uk"]
        return known[short] ?? Locale.LanguageCode(short).identifier(.alpha2)?.lowercased() ?? short
    }
}
