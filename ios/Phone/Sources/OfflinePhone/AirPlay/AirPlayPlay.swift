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
    public private(set) var television: String?
    public private(set) var subtitles: [Choice] = []
    public private(set) var subtitle: Int?
    public private(set) var failed = false
    public var hasServerSubtitlesNote: Bool { film.saved == nil }
    public var title: String { film.title }
    public var line: String { film.line }

    @ObservationIgnored private let steady: SteadyEngine
    @ObservationIgnored private let journal: Journal
    @ObservationIgnored private let report: @MainActor () async -> Void
    @ObservationIgnored private var externalWatch: NSKeyValueObservation?
    @ObservationIgnored private var itemWatch: NSKeyValueObservation?
    @ObservationIgnored private var routeWatch: NSObjectProtocol?
    @ObservationIgnored private var activation: Task<Void, Never>?
    @ObservationIgnored private var departure: Task<Void, Never>?
    @ObservationIgnored private var simulator: Task<Void, Never>?
    @ObservationIgnored private var subtitleLoad: Task<Void, Never>?
    @ObservationIgnored private var selectionGroup: AVMediaSelectionGroup?
    @ObservationIgnored private var selectionOptions: [AVMediaSelectionOption] = []
    @ObservationIgnored private var started = false
    @ObservationIgnored private var finishing = false
    /// Whether the film should play once a television shows it.
    @ObservationIgnored private var meant: Bool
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
          report: @escaping @MainActor () async -> Void = {}) {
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
        self.player = player
        self.screen = screen
        self.steady = steady
        journal = client.journal
        self.report = report
        player.leave = { [weak self] in
            guard let self else { return }
            ended = true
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
        journal.note("INFO", "AirPlay hand-over started")
        player.pause()
        await player.start()
        steady.duration = player.duration > 0 ? player.duration : film.duration
        itemChanged(screen.currentItem)
        refreshRoute()
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["ATV_TELEVISION"] == "1" {
            simulator = Task { [weak self] in
                try? await Task.sleep(for: .seconds(3))
                guard let self, !Task.isCancelled, !finishing, stage == .choosing else { return }
                television = "Simulator"
                stage = .playing
                steady.isAway = true
                if meant { player.resume() } else { player.pause() }
                journal.note("INFO", "AirPlay television is active")
            }
        }
        #endif
    }

    public func choose(subtitle index: Int?) {
        guard film.saved != nil, let item = screen.currentItem, let group = selectionGroup else {
            subtitle = nil
            return
        }
        if let index, selectionOptions.indices.contains(index) {
            item.select(selectionOptions[index], in: group)
            subtitle = index
        } else {
            item.select(nil, in: group)
            subtitle = nil
        }
    }

    public func finish() async -> JSON {
        if let answer { return answer }
        if !finishing {
            finishing = true
            activation?.cancel()
            departure?.cancel()
            simulator?.cancel()
            let plays = stage == .choosing ? meant : player.isMeantToPlay
            captured = (player.position, plays && player.trouble == nil, player.sound)
            await player.close()
            if film.saved != nil {
                let report = report
                Task { await report() }
            }
            journal.note("INFO", "AirPlay hand-over ended")
            if hasAirPlayOutput {
                await releaseOutput()
                if hasAirPlayOutput {
                    stage = .sound
                    journal.note("WARN", "AirPlay output remained after release")
                } else if answer == nil {
                    finalize()
                }
            } else if answer == nil {
                finalize()
            }
        } else if stage == .sound {
            // Asked a second time: the viewer goes back even if the sound stays on the television.
            await releaseOutput()
            if answer == nil { finalize() }
        }
        return await waitForAnswer()
    }

    public func done() async -> JSON {
        await waitForAnswer()
    }

    public func retry() async {
        failed = false
        await player.retry()
        guard !screen.isExternalPlaybackActive, stage == .choosing else { return }
        player.pause()
        refreshRoute()
    }

    private func waitForAnswer() async -> JSON {
        if let answer { return answer }
        return await withCheckedContinuation { waiters.append($0) }
    }

    private func finalize() {
        guard answer == nil else { return }
        let value: JSON = [
            "position": .number(max(0, captured.position)),
            "playing": .bool(captured.playing),
            "sound": .number(Double(captured.sound)),
            "ended": .bool(ended),
        ]
        answer = value
        let waiting = waiters
        waiters = []
        waiting.forEach { $0.resume(returning: value) }
    }

    func externalChanged(_ active: Bool) {
        guard started, !finishing else { return }
        if active {
            failed = false
            activation?.cancel()
            departure?.cancel()
            departure = nil
            // A change of sound and a reopening come here too; they leave a paused film paused.
            guard stage != .playing else { return }
            stage = .playing
            steady.isAway = true
            refreshRoute()
            if meant { player.resume() } else { player.pause() }
            journal.note("INFO", "AirPlay television is active")
        } else if stage == .playing {
            departure?.cancel()
            let mine = stage, plays = player.isMeantToPlay
            departure = Task { [weak self] in
                try? await Task.sleep(for: .seconds(2))
                guard let self, !Task.isCancelled, stage == mine, stage == .playing, !screen.isExternalPlaybackActive, !finishing else { return }
                meant = plays
                player.pause()
                steady.isAway = false
                stage = .choosing
                journal.note("INFO", "AirPlay television is no longer active")
            }
        }
    }

    private func refreshRoute() {
        let name = airPlayName
        television = name
        guard started, !finishing else { return }
        if name != nil {
            if stage == .choosing {
                activation?.cancel()
                player.resume()
                activation = Task { [weak self] in
                    try? await Task.sleep(for: .seconds(8))
                    guard let self, !Task.isCancelled, stage == .choosing, !screen.isExternalPlaybackActive, !finishing else { return }
                    player.pause()
                    failed = true
                    journal.note("WARN", "AirPlay output did not accept playback")
                }
            }
        } else if stage == .sound, answer == nil {
            finalize()
        }
    }

    private func releaseOutput() async {
        guard hasAirPlayOutput else { return }
        #if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        try? session.setActive(true)
        #endif
        television = airPlayName
    }

    private var hasAirPlayOutput: Bool { airPlayName != nil }

    private var airPlayName: String? {
        #if os(iOS)
        AVAudioSession.sharedInstance().currentRoute.outputs.first { $0.portType == .airPlay }?.portName
        #else
        nil
        #endif
    }

    private func itemChanged(_ item: AVPlayerItem?) {
        guard film.saved != nil else { return }
        subtitleLoad?.cancel()
        subtitleLoad = nil
        selectionGroup = nil
        selectionOptions = []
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
            subtitles = options.enumerated().map { index, option in
                Choice(id: index, label: option.displayName, language: option.extendedLanguageTag ?? option.locale?.identifier)
            }
            let wanted = AirPlayLanguage.code(film.subtitle)
            let found = wanted.flatMap { wanted in self.subtitles.first { AirPlayLanguage.code($0.language) == wanted }?.id }
            choose(subtitle: found)
        }
    }

    private static func capabilities() -> JSON {
        var fields = SystemEngine.capabilities().fields ?? [:]
        fields.removeValue(forKey: "flac")
        fields["airplay"] = true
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
