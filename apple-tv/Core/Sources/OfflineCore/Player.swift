import Foundation
import Observation

/// What shows the picture. It counts time from the first frame it was given.
@MainActor
public protocol Engine: AnyObject {
    var happened: (EngineEvent) -> Void { get set }
    /// Opens a stream and stands at `at`, playing when `playing`. `sound` is the wanted sound of a file with more of them.
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool)
    func play()
    func pause()
    func seek(_ at: Double)
    func setSpeed(_ speed: Double)
    /// Takes the sound of the file at this place in its list; false when the engine cannot.
    func takeSound(_ index: Int) -> Bool
    func close()
}

public enum EngineEvent: Equatable, Sendable {
    /// Where the stream stands. Comes only once it has really reached the place it was opened at.
    case time(Double)
    case playing(Bool)
    case waiting(Bool)
    case ended
    /// The file does not offer the sound it was opened with.
    case soundMissing(Int)
    /// The file could not be read or decoded.
    case unreadable
    /// The stream could not be reached.
    case lost
}

/// One film from its first second to its last report: the start, moves, tracks, a conversion when the player cannot read the file.
@MainActor @Observable
public final class PlayerModel {
    public struct Track: Identifiable, Equatable, Sendable {
        public enum Kind: Hashable, Sendable { case sound(Int), off, embedded(Int), addon(String) }
        public let id: Kind
        public let label: String
    }
    public enum Trouble: Equatable, Sendable { case unreadable, network, stopped }

    public private(set) var order: PlayOrder
    public private(set) var loading = true
    public private(set) var playing = false
    public private(set) var trouble: Trouble?
    /// Seconds from the beginning of the film. While the server prepares a move, the place asked for.
    public private(set) var position: Double
    public private(set) var duration = 0.0
    public private(set) var descriptor: JSON = .null
    public private(set) var segments = Segments()
    public private(set) var subtitle = Track.Kind.off
    public private(set) var cue = ""
    public private(set) var speed = 1.0
    /// A sentence shown for a moment.
    public private(set) var notice: String?
    /// The next episode is on offer.
    public private(set) var offersNext = false
    /// The question whether anybody still watches.
    public private(set) var asksStillWatching = false
    /// Several episodes followed one another without a press.
    public private(set) var followed = 0

    /// The next episode, when there is one.
    public var next: EpisodeInfo?
    @ObservationIgnored public var goOn: () -> Void = {}
    /// Nothing follows: the player closes.
    @ObservationIgnored public var leave: () -> Void = {}

    private let client: Client
    private let engine: Engine
    private let texts: Texts
    private let preferences: Preferences
    private let capabilities: JSON
    private let clock: @Sendable () -> Double

    private var streamStart = 0.0
    private var serverOffset = 0.0
    private var addonTracks: [JSON] = []
    private var addonIds: JSON = .null
    private var cues = Cues()
    private var turn = 0
    private var converted = false
    private var repacked = false
    private var restarted = false
    private var refills = 0
    /// The person wants it to play; a move or a conversion must not start a paused film.
    private var wanted = true
    private var moving: Double?
    /// The film has reached its start.
    private var shown = false
    private var last: (position: Double, duration: Double)? { shown ? (position, duration) : nil }
    /// Where the film stood before a move.
    private var reached = 0.0
    private var moves: Task<Void, Never>?
    private var reading: Task<Void, Never>?
    private var beat: Task<Void, Never>?
    private var skipped: Set<Segments.Kind> = []
    private var trigger = UpNextTrigger()
    private var hasEnded = false
    private var closed = false

    public init(_ client: Client, _ engine: Engine, _ order: PlayOrder, preferences: Preferences, _ texts: Texts, capabilities: JSON,
                clock: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }) {
        (self.client, self.engine, self.order, self.preferences, self.texts, self.capabilities, self.clock) = (client, engine, order, preferences, texts, capabilities, clock)
        position = order.start
        engine.happened = { [weak self] in self?.take($0) }
    }

    private var id: String { descriptor["id"].words }
    private var isStream: Bool { descriptor["playlist"].isTrue }

    // Starting

    public func start() async { await begin(at: order.start) }

    private func begin(at place: Double) async {
        turn += 1
        let mine = turn
        (loading, trouble, position, moving) = (true, nil, place, place)
        do {
            if addonTracks.isEmpty, let video = order.videoId, let found = try? await client.subtitles(order.kind, video) { addonTracks = found.filter { $0["subtitleId"].text != nil } }
            let made = try await client.play(order.source.id, capabilities, at: place, subtitles: addonTracks.map { $0["subtitleId"].words })
            guard mine == turn, !closed else { try? await client.stop(made["id"].words); return }
            addonIds = made["subtitleIds"]
            await order.keeper.describe(title: order.name, poster: order.poster, path: order.source.path, addonKey: order.source.addonKey)
            await order.keeper.begin(made["id"].words, at: place, now: clock())
            apply(made, at: place)
            keepAlive()
            if let found = try? await client.segments(order.key), mine == turn { segments = Segments(found, duration: duration) }
        } catch is CancellationError {
        } catch {
            if mine == turn { fail(.network) }
        }
    }

    /// Shows what the server prepared.
    private func apply(_ made: JSON, at place: Double) {
        guard let url = client.address.url(made["url"].words) else { return fail(.network) }
        descriptor = made
        serverOffset = made["offset"].double ?? 0
        streamStart = made["playlist"].isTrue ? made["streamStart"].double ?? serverOffset : 0
        duration = made["duration"].double ?? duration
        (moving, loading, trouble) = (place, true, nil)
        if case .addon = subtitle {} else { subtitle = made["subtitleTrack"].int.map { .embedded($0) } ?? .off }
        engine.open(url, cookies: client.playerCookies, at: max(0, place - streamStart), sound: !isStream && descriptor["audioTracks"].items.count > 1 ? sound : nil, playing: wanted)
        readSubtitles()
    }

    /// Once more from the place it stopped at.
    public func retry() async {
        wanted = true
        (converted, repacked, restarted, refills) = (false, false, false, 0)
        await order.keeper.drop()
        await begin(at: position)
    }

    private func fail(_ what: Trouble) {
        engine.pause()
        (loading, playing, trouble) = (false, false, what)
    }

    /// The film ends here for good; what was reached is stored.
    public func close() async {
        guard !closed else { return }
        closed = true
        turn += 1
        [moves, reading, beat].forEach { $0?.cancel() }
        engine.close()
        await order.keeper.finish(last)
    }

    // What the engine says

    private func take(_ event: EngineEvent) {
        if closed { return }
        switch event {
        case .time(let time):
            if moving != nil, moves != nil { return }
            (moving, loading, shown) = (nil, false, true)
            position = time + streamStart
            passed()
        case .playing(let now):
            guard now != playing else { return }
            playing = now
            report()
        case .waiting(let now): loading = now
        case .ended: Task { await ended() }
        case .soundMissing(let index): Task { await change(["audio": .number(Double(index))]) }
        case .unreadable: Task { await convert() }
        case .lost: Task { await recover() }
        }
    }

    private func passed() {
        cue = cues.at(position)
        report()
        if preferences.skipsSegments, playing, let now = segments.at(position), !skipped.contains(now.kind), now.kind != .outro || next == nil {
            skipped.insert(now.kind)
            seek(min(now.range.end, duration > 0 ? duration - 1 : now.range.end))
        }
        if trigger.crossed(position, point: next == nil ? nil : segments.upNext(preferences.upNextAt, duration: duration), playing: playing) { offerNext() }
    }

    private func report() {
        let (keeper, position, duration, paused, now) = (order.keeper, position, duration, !playing, clock())
        Task { await keeper.tick(position, duration, paused: paused, now: now) }
    }

    private func keepAlive() {
        beat?.cancel()
        beat = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard let self, !Task.isCancelled else { return }
                await order.keeper.still(now: clock())
                if await order.keeper.lost, trouble == nil { await recover() }
            }
        }
    }

    private func convert() async {
        guard !closed, trouble == nil else { return }
        let direct = descriptor["mode"].string == "direct"
        if converted || !descriptor.isObject { return fail(.unreadable) }
        let copy = direct && !repacked
        if copy { repacked = true } else { converted = true }
        let place = moving ?? position, mine = turn
        loading = true
        do {
            let made = try await client.escalate(id, place, copy: copy)
            if mine == turn, !closed { apply(made, at: place) }
        } catch let error as ApiError where copy && error.status != 0 && ![404, 410].contains(error.status) {
            if mine == turn { await convert() }
        } catch {
            if mine == turn { await recover() }
        }
    }

    /// The server forgot the playback or could not be reached for a moment: the same source once more, from the same place.
    private func recover() async {
        guard !closed, trouble == nil else { return }
        if restarted { return fail(.network) }
        restarted = true
        let place = moving ?? position
        await order.keeper.drop()
        await begin(at: place)
    }

    private func ended() async {
        guard !closed, !hasEnded, moves == nil else { return }
        if isStream, let said = try? await client.conversion(id), ["short", "failed"].contains(said) {
            // The conversion stopped before the film did.
            if refills == 3 { return fail(.stopped) }
            refills += 1
            reached = position
            return await move(to: position)
        }
        hasEnded = true
        playing = false
        if next != nil, !offersNext, !asksStillWatching { offerNext() } else if next == nil { leave() }
    }

    // What the person does

    public func toggle() { playing ? pause() : resume() }

    public func resume() {
        touched()
        wanted = true
        engine.play()
    }

    public func pause() {
        wanted = false
        engine.pause()
    }

    /// Any press says that somebody is watching.
    public func touched() { followed = 0 }

    public func setSpeed(_ speed: Double) {
        self.speed = speed
        engine.setSpeed(speed)
    }

    /// Moves to a place in the film. The server has to prepare a converted one, so presses that follow one another make one move.
    public func seek(_ place: Double) {
        guard trouble == nil, descriptor.isObject else { return }
        let place = min(max(0, place), duration > 0 ? max(0, duration - 1) : place), before = moves == nil ? position : reached
        reached = before
        (position, moving, hasEnded) = (place, place, false)
        cue = ""
        if !isStream {
            engine.seek(place)
            return
        }
        loading = true
        moves?.cancel()
        moves = Task { [weak self] in
            try? await Task.sleep(for: .milliseconds(400))
            guard let self, !Task.isCancelled else { return }
            await move(to: place)
            if !Task.isCancelled { moves = nil }
        }
    }

    private func move(to place: Double) async {
        let mine = turn, before = reached
        do {
            let made = try await client.seek(id, place)
            guard mine == turn, !Task.isCancelled, !closed else { return }
            if made["seekRestored"].isTrue { say(texts("player_seek_restored")) }
            apply(made, at: made["seekRestored"].isTrue ? before : place)
        } catch {
            guard mine == turn, !Task.isCancelled, !closed else { return }
            moves = nil
            await recover()
        }
    }

    public func say(_ text: String) {
        notice = text
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            if self?.notice == text { self?.notice = nil }
        }
    }

    /// The button that skips what is playing now, with its words.
    public var skip: (label: String, end: Double)? {
        guard let now = segments.at(position), now.kind != .outro || next == nil else { return nil }
        return (texts("player_skip_" + now.kind.rawValue), now.range.end)
    }

    // The next episode

    private func offerNext() {
        if preferences.asksStillWatching(followed) {
            asksStillWatching = true
            pause()
        } else {
            offersNext = true
        }
    }

    /// Goes on to the next episode; `itself` when nobody pressed anything.
    public func takeNext(itself: Bool = false) {
        followed = itself ? followed + 1 : 0
        (offersNext, asksStillWatching) = (false, false)
        goOn()
    }

    public func declineNext() {
        let asked = asksStillWatching
        (offersNext, asksStillWatching) = (false, false)
        if hasEnded { leave() } else if asked { resume() }
    }

    /// Takes over another film in the same player.
    public func take(_ order: PlayOrder) async {
        let before = self.order.keeper, last = last
        shown = false
        turn += 1
        moves?.cancel()
        moves = nil
        engine.pause()
        await before.finish(last)
        self.order = order
        (wanted, refills) = (true, 0)
        (converted, repacked, restarted, hasEnded, skipped, trigger, segments) = (false, false, false, false, [], UpNextTrigger(), Segments())
        (addonTracks, subtitle, cues, cue, descriptor, duration) = ([], .off, Cues(), "", .null, 0)
        await begin(at: order.start)
    }

    // Tracks

    public var sounds: [Track] {
        descriptor["audioTracks"].items.enumerated().map { index, one in
            let channels = one["channels"].int ?? 0
            let shape = [1: "mono", 2: "stereo", 6: "5.1", 8: "7.1"][channels] ?? (channels > 0 ? "\(channels)ch" : "")
            return Track(id: .sound(index), label: [language(one["language"].string), one["title"].text ?? "", one["codec"].text ?? "", shape].joinedBy(" · "))
        }
    }
    /// The language of what is heard, short enough for a button.
    public var soundLanguage: String { descriptor["audioTracks"].items.dropFirst(sound).first?["language"].text.flatMap { $0 == "und" ? nil : Words.label(String($0.prefix(2)).lowercased()) } ?? "" }

    // What the controls say

    public struct Chapter: Equatable, Sendable {
        public let start: Double
        public let name: String
    }
    public var chapters: [Chapter] {
        descriptor["chapters"].items.enumerated().map { Chapter(start: $1["start"].double ?? 0, name: $1["title"].text ?? texts("player_chapter_number", $0 + 1)) }
    }
    public var chapterIndex: Int? { chapters.lastIndex { $0.start <= position } }
    public var chapter: String? { chapters.count >= 2 ? chapterIndex.map { chapters[$0].name } : nil }

    /// Resolution, HDR and sound of what is playing.
    public var badges: [String] {
        let facts = descriptor["playing"]
        let codecs = ["eac3": "E-AC-3", "ac3": "AC-3", "truehd": "TrueHD", "dts": "DTS", "aac": "AAC", "opus": "Opus", "flac": "FLAC", "mp3": "MP3", "vorbis": "Vorbis"]
        var out: [String] = []
        if let height = facts["resolution"].int { out.append(height == 2160 ? "4K" : "\(height)p") }
        if let range = facts["hdr"].text { out.append(["dolbyVision": "Dolby Vision", "hdr10": "HDR10", "hlg": "HLG"][range] ?? range) }
        if let codec = facts["audioCodec"].text {
            let count = facts["audioChannels"].int, shape = count.map { [1: "mono", 2: "stereo", 6: "5.1", 8: "7.1"][$0] ?? "\($0)ch" }
            out.append([codecs[codec.lowercased()] ?? codec.uppercased(), shape ?? ""].joinedBy(" "))
        }
        if speed != 1 { out.append(Extras.score(speed, texts) + "×") }
        return out
    }

    public var sound: Int { descriptor["audioTrack"].int ?? 0 }

    public var subtitles: [Track] {
        let embedded = descriptor["subtitleTracks"].items.enumerated().map { index, one in
            Track(id: .embedded(index), label: [language(one["language"].string), one["title"].text ?? "", one["forced"].isTrue ? texts("tv_subtitle_forced") : "", texts("tv_subtitle_embedded")].joinedBy(" · "))
        }
        let names = addonTracks.map { [language($0["lang"].string), $0["addonName"].text ?? ""].joinedBy(" · ") }
        var seen: [String: Int] = [:]
        let addons = zip(addonTracks, names).map { one, name in
            seen[name, default: 0] += 1
            return Track(id: .addon(one["subtitleId"].words), label: names.filter { $0 == name }.count > 1 ? "\(name) · \(seen[name]!)" : name)
        }
        return [Track(id: .off, label: texts("player_subtitles_off"))] + embedded + addons
    }

    private func language(_ code: String?) -> String {
        guard let code = code?.trimmed, !code.isEmpty, code != "und" else { return "" }
        return texts.locale.localizedString(forLanguageCode: code) ?? code.uppercased()
    }

    public func choose(_ track: Track.Kind) async {
        switch track {
        case .sound(let index):
            guard index != sound else { return }
            if !isStream, engine.takeSound(index) { descriptor = descriptor.with("audioTrack", .number(Double(index))) } else { await change(["audio": .number(Double(index))]) }
        case .off, .embedded:
            let before = subtitle
            subtitle = track
            (cues, cue) = (Cues(), "")
            var body: JSON = ["subtitle": nil]
            if case .embedded(let index) = track { body = ["subtitle": .number(Double(index))] }
            // The server draws nothing: a subtitle an addon gave is only ours to take away.
            if case .addon = before, track == .off, descriptor["subtitleTrack"].int == nil { reading?.cancel(); return }
            await change(body)
        case .addon:
            subtitle = track
            (cues, cue) = (Cues(), "")
            readSubtitles()
        }
    }

    private func change(_ body: JSON) async {
        let mine = turn, place = position, url = descriptor["url"]
        do {
            let made = try await client.track(id, body.with("time", .number(place)))
            guard mine == turn, !closed else { return }
            if made["url"] == url {
                // Only a subtitle changed; the picture goes on.
                descriptor = made
                readSubtitles()
            } else {
                apply(made, at: place)
            }
        } catch {
            if mine == turn { say(texts("player_track_kept")) }
        }
    }

    private func readSubtitles() {
        reading?.cancel()
        let offset = serverOffset
        switch subtitle {
        case .off, .sound: (cues, cue) = (Cues(), "")
        case .addon(let id):
            let language = addonTracks.first { $0["subtitleId"].string == id }?["lang"].string
            let own = addonIds[id].text ?? id
            reading = Task { [weak self] in
                guard let self else { return }
                do {
                    let text = try await client.subtitle(own, language: language)
                    if !Task.isCancelled { cues = Cues(text) }
                } catch {
                    if !Task.isCancelled { say(texts("player_subtitle_load_failed")) }
                }
            }
        case .embedded:
            guard var url = descriptor["sidecarUrl"].text else { return }
            // The server writes them down as it reads the file, so they are asked for until they are whole.
            reading = Task { [weak self] in
                while !Task.isCancelled, let self {
                    let ask = url + (url.contains("?") ? "&" : "?") + String(format: "position=%.3f", max(0, position))
                    if let found = try? await client.sidecar(ask) {
                        if Task.isCancelled { return }
                        if let moved = found.moved { url = moved; continue }
                        cues = Cues(found.text, offset: offset)
                        if found.complete { return }
                    }
                    try? await Task.sleep(for: .seconds(2))
                }
            }
        }
    }
}
