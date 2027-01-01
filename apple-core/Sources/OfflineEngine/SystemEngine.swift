import AVFoundation
import OfflineCore
import VideoToolbox

/// Apple's own player.
@MainActor
public final class SystemEngine: Engine {
    public let player = AVPlayer()
    public var happened: (EngineEvent) -> Void = { _ in }
    /// Called with every film before it starts, so that the television can switch to its picture. The frame rate is known only for a file played as it is.
    public var prepares: ((CMFormatDescription, Double?) async -> Void)?
    /// What happened in the player, for the log a person can send.
    public var tells: (String, [String: String]) -> Void = { _, _ in }

    private var turn = 0
    private var ready = false
    /// The film has been brought to its first place.
    private var opened = false
    /// The place asked for last, and how many there were.
    private var aim: Double?
    private var seeks = 0
    private var speed = 1.0
    private var wanted = false
    private var expectsPicture = false
    private var sounds: AVMediaSelectionGroup?
    /// The subtitles of a protected film, and what gets its licences.
    private var written: (group: AVMediaSelectionGroup, options: [AVMediaSelectionOption])?
    private var keys: KeyDesk?
    /// The film lists its tracks to the app, because the server cannot.
    private var names = false
    private var opening: Task<Void, Never>?
    private var pictureCheck: Task<Void, Never>?
    private struct Seek {
        let to: Double
        let exact: Bool
        let turn: Int
        let number: Int
        let item: AVPlayerItem
    }
    private lazy var seeksInFlight = LatestWork<Seek> { [weak self] seek in
        guard let self, seek.turn == turn, seek.number == seeks, seek.item === player.currentItem else { return }
        let slack = seek.exact ? CMTime.zero : Self.time(0.5)
        await player.seek(to: Self.time(seek.to), toleranceBefore: slack, toleranceAfter: slack)
        guard seek.turn == turn, seek.number == self.seeks, seek.item === player.currentItem else { return }
        ready = true
        happened(.time(seek.item.currentTime().seconds))
        // A film that has ended stands still even after a move back.
        if wanted, player.rate == 0 { play() }
    }
    private var checkedPicture = false
    private var watches: [NSKeyValueObservation] = []
    private var notes: [NSObjectProtocol] = []
    private var ticks: Any?

    public init() {
        // Which sound plays is our choice, and subtitles are drawn by the app.
        player.appliesMediaSelectionCriteriaAutomatically = false
        player.actionAtItemEnd = .pause
        ticks = player.addPeriodicTimeObserver(forInterval: CMTime(value: 1, timescale: 4), queue: .main) { [weak self] time in
            MainActor.assumeIsolated { self?.ticked(time.seconds) }
        }
        watches = [player.observe(\.timeControlStatus) { [weak self] _, _ in Task { @MainActor in self?.turned() } }]
    }

    /// What the server is told this player reads.
    public static func capabilities(prefersConversion: Bool = false) -> JSON {
        if prefersConversion { return ["h264": true, "aac": true, "containers": [], "audioDecode": ["aac"], "startsInside": true] }
        return ["h264": true, "hevc": true, "hevc10": true, "av1": .bool(VTIsHardwareDecodeSupported(kCMVideoCodecType_AV1)),
                "aac": true, "mp3": true, "ac3": true, "eac3": true, "flac": true, "containers": ["mp4", "ts"],
                "audioDecode": ["aac", "mp3", "ac3", "eac3", "flac"], "audioPassthrough": [], "subtitles": [], "deepColor": ["hevc"], "startsInside": true, "surroundAac": true]
    }

    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) { open(url, cookies, at, sound, playing, picture, tries: 12) }
    public func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) { open(url, cookies, at, nil, playing, false, tries: 0, licence) }

    /// Whether this device can show a film under Apple's protection. A simulator cannot; a test there says so itself and plays an open film in its place.
    public nonisolated static var playsProtected: Bool {
        #if targetEnvironment(simulator)
        ProcessInfo.processInfo.environment["PROTECTED_PLAYBACK"] != nil
        #else
        true
        #endif
    }

    /// What this device can show of a film under Apple's protection, whose keys are always in hardware.
    public nonisolated static func onlineDevice() -> JSON {
        guard VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) else { return ["secure": true] }
        #if os(macOS)
        let hdr: [JSON] = AVPlayer.eligibleForHDRPlayback ? ["hdr10"] : []
        #else
        let modes = AVPlayer.availableHDRModes
        let hdr: [JSON] = (modes.contains(.hdr10) ? ["hdr10"] : []) + (modes.contains(.dolbyVision) ? ["dolby-vision"] : [])
        #endif
        return ["secure": true, "hevc": true, "hdr": .array(hdr)]
    }

    /// Asked before the list with subtitles is left for the one without. True when somebody opens the film another way.
    public var refusedTexts: () -> Bool = { false }

    /// The list of the picture alone, for a list of the server that names subtitles too.
    public nonisolated static func withoutTexts(_ url: URL) -> URL? {
        url.lastPathComponent == "texts.m3u8" ? url.deletingLastPathComponent().appending(path: "index-0.m3u8") : nil
    }

    /// The server announces a stream a moment before its list is written, so one that is not there yet is asked for again.
    private func open(_ url: URL, _ cookies: [HTTPCookie], _ at: Double, _ sound: Int?, _ playing: Bool, _ picture: Bool, tries: Int, _ licence: OnlineLicence? = nil) {
        clear()
        (wanted, ready, expectsPicture) = (playing, false, picture)
        let mine = turn
        // The master list says nothing about HDR, and Apple's player then refuses the film. The list behind it plays.
        let plain = url.lastPathComponent == "master.m3u8" ? url.deletingLastPathComponent().appending(path: "index-0.m3u8") : url
        let asset = AVURLAsset(url: plain, options: [AVURLAssetHTTPCookiesKey: cookies])
        names = licence != nil
        #if !targetEnvironment(simulator)
        if let licence {
            keys = KeyDesk(licence, for: asset) { [weak self] error in Task { @MainActor in if let self, mine == self.turn { self.refused(error) } } }
        }
        #endif
        let item = AVPlayerItem(asset: asset)
        item.appliesPerFrameHDRDisplayMetadata = true
        watches.append(item.observe(\.status) { [weak self] item, _ in
            Task { @MainActor in
                guard let self, mine == self.turn else { return }
                if item.status == .failed, let bare = Self.withoutTexts(url), [-12927, -17223, -11868].contains(Self.code(item.error) ?? 0) {
                    // The screen has no HDR, and a list that says the picture has it is refused there.
                    self.tells("The list with subtitles was refused", ["code": String(Self.code(item.error) ?? 0)])
                    if self.refusedTexts() { return }
                    self.open(bare, cookies, self.place ?? self.aim ?? at, sound, self.wanted, picture, tries: tries)
                } else if item.status == .failed {
                    if Self.code(item.error) == -12938, plain.pathExtension == "m3u8", tries > 0 {
                        try? await Task.sleep(for: .milliseconds(400))
                        if mine == self.turn { self.open(url, cookies, at, sound, self.wanted, picture, tries: tries - 1) }
                    } else {
                        self.fail(item.error)
                    }
                }
                if item.status == .readyToPlay, self.opening == nil { self.opening = Task { await self.begin(item, asset, at: at, sound: sound, mine) } }
            }
        })
        note(AVPlayerItem.didPlayToEndTimeNotification, item) { engine, _ in engine.happened(.ended) }
        note(AVPlayerItem.failedToPlayToEndTimeNotification, item) { engine, note in engine.fail(note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error) }
        player.replaceCurrentItem(with: item)
    }

    private func begin(_ item: AVPlayerItem, _ asset: AVURLAsset, at: Double, sound: Int?, _ mine: Int) async {
        if names {
            let audible = try? await asset.loadMediaSelectionGroup(for: .audible)
            let legible = (try? await asset.loadMediaSelectionGroup(for: .legible)).map { ($0, $0.options.filter { $0.mediaType != .closedCaption }) }
            if mine != turn { return }
            (sounds, written) = (audible, legible)
            let heard = sounds.flatMap { item.currentMediaSelection.selectedMediaOption(in: $0) }
            happened(.tracks(OnlineTracks(sounds: Self.named(sounds?.options ?? []), sound: heard.flatMap { sounds?.options.firstIndex(of: $0) } ?? 0,
                                          subtitles: Self.named(written?.options ?? []), duration: item.duration.seconds.isFinite ? item.duration.seconds : nil)))
        } else if asset.url.pathExtension != "m3u8" {
            if await Self.hidesPicture(asset) { if mine == turn { happened(.unreadable) }; return }
            let audible = try? await asset.loadMediaSelectionGroup(for: .audible)
            if mine != turn { return }
            sounds = audible
            if let sound, !takeSound(sound) {
                if sound > 0 { happened(.soundMissing(sound)); return }
                // A single audio track need not have a selection group.
                let tracks = try? await asset.loadTracks(withMediaType: .audio)
                guard mine == turn else { return }
                if let tracks {
                    var playable = false
                    for track in tracks where !playable { playable = (try? await track.load(.isPlayable)) != false }
                    guard mine == turn else { return }
                    if !playable { happened(.unreadable); return }
                }
            }
        }
        if prepares != nil, let (format, rate) = await Self.picture(item, while: { mine == self.turn }), mine == turn { await prepares?(format, rate) }
        if mine != turn { return }
        // A list that still grows would start at its newest end, so the place is always said. Even there the player believes it stands at 0,
        // and a move to exactly 0 does nothing.
        await player.seek(to: Self.time(asset.url.pathExtension == "m3u8" ? max(at, 0.01) : at), toleranceBefore: .zero, toleranceAfter: Self.time(0.5))
        guard mine == turn else { return }
        opened = true
        // Somebody moved on before the film was there.
        if let aim { return seek(aim, exact: false) }
        ready = true
        happened(.time(item.currentTime().seconds))
        if wanted { play() }
    }

    /// The tracks as the server describes those of a file. The language says it, so the player's own name is kept only where two share one.
    private static func named(_ options: [AVMediaSelectionOption]) -> [JSON] {
        options.map { one in
            let language = one.extendedLanguageTag ?? one.locale?.identifier, alone = options.filter { ($0.extendedLanguageTag ?? $0.locale?.identifier) == language }.count == 1
            return .object(["language": language.map { .string($0) } ?? .null, "title": alone ? .null : .string(one.displayName),
                            "forced": .bool(one.hasMediaCharacteristic(.containsOnlyForcedSubtitles))])
        }
    }

    /// The licence did not come. The item fails after it, and is not asked any more.
    private func refused(_ error: Error) {
        let said = Online.refusal(error), known = error as? ApiError
        tells("No licence", ["key": known?.key ?? "", "code": String((error as NSError).code), "domain": (error as NSError).domain])
        clear()
        player.replaceCurrentItem(with: nil)
        happened(said.map { .refused($0) } ?? (known != nil ? .lost : .unreadable))
    }

    /// The tracks of a list come with its first piece, a moment after the item says it is ready.
    private static func picture(_ item: AVPlayerItem, while wanted: () -> Bool) async -> (CMFormatDescription, Double?)? {
        for _ in 0..<20 where wanted() {
            for track in item.tracks {
                guard let film = track.assetTrack, film.mediaType == .video, let format = try? await film.load(.formatDescriptions).first else { continue }
                let rate = Double((try? await film.load(.nominalFrameRate)) ?? 0)
                return (format, rate > 0 ? rate : nil)
            }
            try? await Task.sleep(for: .milliseconds(100))
        }
        return nil
    }

    /// HEVC marked "hev1" plays here as sound without a picture and without an error.
    private static func hidesPicture(_ asset: AVURLAsset) async -> Bool {
        guard let track = try? await asset.loadTracks(withMediaType: .video).first, let format = try? await track.load(.formatDescriptions).first else { return false }
        return CMFormatDescriptionGetMediaSubType(format) == 0x6865_7631
    }

    private func ticked(_ seconds: Double) {
        guard ready, seconds.isFinite, player.rate != 0 else { return }
        happened(.time(seconds))
        checkPictureSoon()
    }

    private func turned() {
        guard ready else { return }
        let status = player.timeControlStatus
        happened(.waiting(status == .waitingToPlayAtSpecifiedRate))
        happened(.playing(status == .playing))
        if status == .playing { checkPictureSoon() }
    }

    /// Sound can run for a converted stream whose picture never arrives, with no error at all.
    private func checkPictureSoon() {
        guard ready, expectsPicture, !checkedPicture, player.timeControlStatus == .playing, let item = player.currentItem,
              let asset = item.asset as? AVURLAsset, asset.url.pathExtension == "m3u8" else { return }
        checkedPicture = true
        let mine = turn
        pictureCheck?.cancel()
        pictureCheck = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self, !Task.isCancelled, mine == self.turn, self.ready else { return }
            // Another screen draws it, and says nothing about the picture here.
            guard self.player.timeControlStatus == .playing, !self.player.isExternalPlaybackActive else {
                self.checkedPicture = false
                return
            }
            let seen = await Self.hasPicture(item)
            if !seen, !Task.isCancelled, mine == self.turn, self.player.currentItem === item { self.happened(.unreadable) }
        }
    }

    private static func hasPicture(_ item: AVPlayerItem) async -> Bool {
        let size = item.presentationSize
        if size.width > 0, size.height > 0 { return true }
        for track in item.tracks {
            guard let film = track.assetTrack, film.mediaType == .video,
                  let format = try? await film.load(.formatDescriptions).first else { continue }
            let size = CMVideoFormatDescriptionGetDimensions(format)
            if size.width > 0, size.height > 0 { return true }
        }
        return false
    }

    private func fail(_ error: Error?) {
        guard player.currentItem != nil else { return }
        (ready, opened) = (false, false)
        let cause = Self.cause(error)
        tells("The player gave up", ["domain": cause?.domain ?? "", "code": cause.map { String($0.code) } ?? "", "kind": (player.currentItem?.asset as? AVURLAsset)?.url.pathExtension ?? ""])
        happened(Self.isLoss(Self.cause(error)) ? .lost : .unreadable)
    }

    private static func cause(_ error: Error?) -> NSError? {
        var said = error as NSError?
        while let deeper = said?.userInfo[NSUnderlyingErrorKey] as? NSError { said = deeper }
        return said
    }
    private static func code(_ error: Error?) -> Int? { cause(error)?.code }

    /// The stream could not be reached, or the server no longer knows it.
    nonisolated static func isLoss(_ error: NSError?) -> Bool {
        guard let error else { return false }
        let network: Set = [NSURLErrorTimedOut, NSURLErrorCannotFindHost, NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost, NSURLErrorDNSLookupFailed,
                            NSURLErrorNotConnectedToInternet, NSURLErrorBadServerResponse, NSURLErrorFileDoesNotExist, NSURLErrorNoPermissionsToReadFile, NSURLErrorResourceUnavailable]
        // -12938, -12660, -12937 and -12661: the list or a piece of it was not found or was refused.
        return error.domain == NSURLErrorDomain && network.contains(error.code) || error.domain == "CoreMediaErrorDomain" && [-12938, -12660, -12937, -12661].contains(error.code)
    }

    private static func time(_ seconds: Double) -> CMTime { CMTime(seconds: seconds, preferredTimescale: 600) }

    private func note(_ name: Notification.Name, _ item: AVPlayerItem, _ work: @escaping @MainActor (SystemEngine, Notification) -> Void) {
        notes.append(NotificationCenter.default.addObserver(forName: name, object: item, queue: .main) { [weak self] note in
            nonisolated(unsafe) let note = note
            MainActor.assumeIsolated { if let self { work(self, note) } }
        })
    }

    private func clear() {
        turn += 1
        opening?.cancel()
        pictureCheck?.cancel()
        seeksInFlight.discardWaiting()
        player.currentItem?.cancelPendingSeeks()
        pictureCheck = nil
        checkedPicture = false
        expectsPicture = false
        keys?.close()
        (opening, sounds, written, keys, ready, opened, aim) = (nil, nil, nil, nil, false, false, nil)
        watches.removeLast(watches.count - 1)
        notes.forEach(NotificationCenter.default.removeObserver)
        notes = []
    }

    public func play() {
        wanted = true
        if ready { player.playImmediately(atRate: Float(speed)) }
        if ready, player.currentItem?.isPlaybackLikelyToKeepUp == false { player.play(); player.rate = Float(speed) }
    }

    public func pause() {
        wanted = false
        player.pause()
    }

    public var place: Double? { ready ? player.currentTime().seconds : nil }
    public var realSpeed: Double { Double(player.rate) }
    public var isReady: Bool {
        guard ready, let item = player.currentItem else { return false }
        if player.timeControlStatus != .paused { return player.timeControlStatus == .playing }
        let now = item.currentTime()
        return item.isPlaybackLikelyToKeepUp || item.isPlaybackBufferFull || item.loadedTimeRanges.contains { $0.timeRangeValue.containsTime(now) && $0.timeRangeValue.end.seconds - now.seconds > 2 }
    }

    public func seek(_ at: Double, exact: Bool) {
        guard let item = player.currentItem else { return }
        aim = at
        seeks += 1
        guard opened else { return }
        let mine = turn, which = seeks
        ready = false
        if !seeksInFlight.isIdle { item.cancelPendingSeeks() }
        seeksInFlight.submit(Seek(to: at, exact: exact, turn: mine, number: which, item: item))
    }

    public func setSpeed(_ speed: Double) {
        self.speed = speed
        if player.rate != 0 { player.rate = Float(speed) }
    }

    public func takeSound(_ index: Int) -> Bool {
        guard let sounds, sounds.options.indices.contains(index), sounds.options[index].isPlayable else { return false }
        player.currentItem?.select(sounds.options[index], in: sounds)
        return true
    }

    public func takeSubtitle(_ index: Int?) {
        guard let written else { return }
        player.currentItem?.select(index.flatMap { written.options.indices.contains($0) ? written.options[$0] : nil }, in: written.group)
    }

    public func close() {
        clear()
        player.pause()
        player.replaceCurrentItem(with: nil)
    }
}

extension SystemEngine {
    /// What the player itself knows, for the diagnostics panel.
    public var facts: [PlayerModel.Fact] {
        let item = player.currentItem, log = item?.accessLog()?.events.last, ahead = item.map { item in item.loadedTimeRanges.map(\.timeRangeValue).filter { $0.containsTime(item.currentTime()) }.map { $0.end.seconds - item.currentTime().seconds }.max() ?? 0 }
        // What the list promises, else what the parts read so far come to. The observed rate is that of the network.
        let rate = log.map { $0.indicatedBitrate > 0 ? $0.indicatedBitrate : $0.segmentsDownloadedDuration > 0 ? Double($0.numberOfBytesTransferred) * 8 / $0.segmentsDownloadedDuration : 0 } ?? 0
        return [PlayerModel.Fact(id: "bitrate", value: rate > 0 ? String(format: "%.1f Mb/s", rate / 1e6) : "—"),
                PlayerModel.Fact(id: "buffer", value: ahead.map { String(format: "%.0f s", $0) } ?? "—")]
    }
}
