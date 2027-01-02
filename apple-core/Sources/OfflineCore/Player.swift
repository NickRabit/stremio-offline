import Foundation
import Observation

/// What shows the picture. It counts time from the first frame it was given.
@MainActor
public protocol Engine: AnyObject {
    var happened: (EngineEvent) -> Void { get set }
    /// Opens a stream and stands at `at`, playing when `playing`. `sound` is the wanted sound of a file that has audio.
    func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool)
    /// Opens a file the player of the system does not. The server names such a file `engine`.
    func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool)
    /// Opens a protected film under the protection of this device. It then names its tracks.
    func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool)
    func play()
    func pause()
    /// `exact` where a fraction of a second matters.
    func seek(_ at: Double, exact: Bool)
    func setSpeed(_ speed: Double)
    /// Takes the sound of the file at this place in its list; false when the engine cannot.
    func takeSound(_ index: Int) -> Bool
    /// Shows subtitles of a protected film, which the engine draws itself.
    func takeSubtitle(_ index: Int?)
    func close()
    /// Where the stream stands right now; nothing while it is on its way to a place.
    var place: Double? { get }
    /// The picture is there to be played, or plays.
    var isReady: Bool { get }
    /// How fast it really plays.
    var realSpeed: Double { get }
}

extension Engine {
    func seek(_ at: Double) { seek(at, exact: false) }
    public func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) { open(url, cookies: cookies, at: at, sound: sound, playing: playing, picture: true) }
    func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {}
    func takeSubtitle(_ index: Int?) {}
}

public enum EngineEvent: Equatable, Sendable {
    /// Where the stream stands. Comes only once it has really reached the place it was opened at.
    case time(Double)
    case playing(Bool)
    case waiting(Bool)
    case ended
    /// The file does not offer the sound it was opened with.
    case soundMissing(Int)
    /// A protected film named its tracks.
    case tracks(OnlineTracks)
    /// The service of a protected film would not let it play; the key says why.
    case refused(String)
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
    public enum Trouble: Equatable, Sendable {
        case unreadable, network, stopped
        /// The source is gone and nothing like it was found.
        case gone
        /// The service of a protected film refused; the key says why.
        case online(String)
    }

    public private(set) var order: PlayOrder
    public private(set) var loading = true
    public private(set) var playing = false
    /// The person wants it to play; it may still be loading. A move or a conversion must not start a paused film.
    public private(set) var wants = true
    /// The source is being looked for under a new id.
    public private(set) var finding = false
    /// How far the remote is moving the film, shown for a moment.
    public private(set) var bubble: String?
    public private(set) var trouble: Trouble?
    /// The source that played before the one chosen now, until the chosen one shows a picture.
    public private(set) var previous: Source?
    /// Seconds from the beginning of the film. While the server prepares a move, the place asked for.
    public private(set) var position: Double
    public private(set) var duration = 0.0
    public private(set) var descriptor: JSON = .null
    public private(set) var segments = Segments()
    public private(set) var subtitle = Track.Kind.off
    public private(set) var cue = ""
    /// Everybody in a party plays at the speed of the film.
    public var speed: Double { seat?.party == nil ? ownSpeed : 1 }
    private var ownSpeed = 1.0
    /// A sentence shown for a moment.
    public private(set) var notice: String?
    /// The next episode is on offer.
    public private(set) var offersNext = false
    /// The question whether anybody still watches.
    public private(set) var asksStillWatching = false
    /// Several episodes followed one another without a press.
    public private(set) var followed = 0

    /// The next episode, when there is one and the viewer may go on to it.
    public var next: EpisodeInfo? {
        get { seat.map { $0.next(ownNext) } ?? ownNext }
        set { ownNext = newValue }
    }
    private var ownNext: EpisodeInfo?
    /// The place in a party, when somebody watches along.
    public internal(set) var seat: PartySeat?
    @ObservationIgnored public var goOn: () -> Void = {}
    /// Nothing follows: the player closes.
    @ObservationIgnored public var leave: () -> Void = {}
    /// Finds the source again under an id the server knows, or one like it: what it played, the language heard, whether this is the last try.
    @ObservationIgnored public var renewed: (PlayOrder, String?, Bool) async -> PlayOrder? = { _, _, _ in nil }
    @ObservationIgnored var wait: @Sendable (Double) async -> Void = { try? await Task.sleep(for: .seconds($0)) }
    /// When the server last heard that the playback goes on.
    @ObservationIgnored private var pinged = 0.0
    public var silence: Double { max(0, clock() - pinged) }

    private let client: Client
    private let engine: Engine
    let texts: Texts
    private let preferences: Preferences
    private let capabilities: JSON
    var refused = Refused.sinceStart
    private let clock: @Sendable () -> Double

    private var streamStart = 0.0
    private var serverOffset = 0.0
    private(set) var addonTracks: [JSON] = []
    private var askedAddons = false
    /// The addon's subtitle on screen before the lists were read again: its language, its addon and which of the same it was.
    private var wantedAgain: (language: String?, addon: String?, order: Int)?
    /// Nobody has chosen the subtitles, so better ones may take over.
    private var automatic = true
    private var soundOfferKey: String?
    private var soundOfferTask: Task<Void, Never>?
    private var soundOffersSeen: Set<String> = []
    /// Sounds whose answer is on its way to the server.
    private var understanding: Set<String> = []
    /// Languages and quality a new start of the same film goes on with.
    private var carried: [String: JSON] = [:]
    /// Said with every start of this film, also when it is prepared again.
    @ObservationIgnored public var also: [String: JSON] = [:]
    private var addonIds: JSON = .null
    private var cues = Cues()
    /// Seconds the subtitles come later than written.
    public private(set) var delay = 0.0
    public private(set) var timing = SubtitleTiming.none
    private var timings: [String: SubtitleTiming] = [:]
    /// The addon subtitle on screen could not be read.
    public private(set) var subtitleFailed = false
    /// The person asked for the conversion, not the player.
    private var forced = false
    public private(set) var sleep = Sleep.off
    /// The timer stopped the film and nobody has pressed anything since.
    public private(set) var slept = false
    /// The same for an episode that was already on its way.
    private var held = false
    private var dozing: Task<Void, Never>?
    private let day: @Sendable () -> Date
    private var ticks = InTurn()
    private var turn = 0
    private var converted = false
    private var repacked = false
    /// Where a lost play was started again, until it has played on from there for a while.
    private var restartedAt: Double?
    private var refills = 0
    private var refilledAt = 0.0
    private var starting = false
    /// A place asked for while the film is being prepared again.
    private var late: Double?
    private var renewing = false
    private var parked = false
    /// How many times the app left. What was reported before that no longer counts.
    private var visits = 0
    /// The server forgot a paused film; Play starts it again.
    private var forgotten = false
    private var switches = 0
    /// Grows with every place the person asks for.
    public private(set) var wishes = 0
    /// Changes of the server's playback follow one another; each answer describes the whole of it.
    private var changes: Task<Void, Never>?
    /// The subtitles asked for while the server still works on them.
    private var coming: Track.Kind?
    /// Grows with every choice of subtitles; only the last one may settle what is shown.
    private var chosen = 0
    /// A protected film has named its tracks.
    private var isNamed = false
    /// What was heard and read of it, for the playback that takes over.
    private var kept: (sound: JSON?, subtitle: JSON?) = (nil, nil)
    /// The next film was asked for and has not come yet.
    private var advancing = false
    /// From where to where the server has read the subtitles of the file.
    private var written = (from: -Double.infinity, to: -Double.infinity)
    private var rereading = false
    private var rereads = 0
    private var moving: Double?
    /// Where the remote started to move from.
    private var steppedFrom: Double?
    /// What the old stream said while a move was on its way.
    private var stranded: EngineEvent?
    /// The place seen last, to know how a segment was entered.
    private var before = 0.0
    /// The film has reached its start.
    private var shown = false
    private var last: (position: Double, duration: Double)? { shown ? (position, duration) : nil }
    /// Where the film stood before a move.
    private var reached = 0.0
    private var moves: Task<Void, Never>?
    private var reading: Task<Void, Never>?
    /// The subtitles on screen are there to their end.
    private var isRead = false
    private var beat: Task<Void, Never>?
    private var question: Task<Void, Never>?
    private var fading: Task<Void, Never>?
    private var skipped: Set<Segments.Kind> = []
    private var trigger = UpNextTrigger()
    private var hasEnded = false
    private var aheadBefore: [Bool] = []
    private var closed = false
    private var again: Repeat?
    private var spare: (id: String?, cues: Cues) = (nil, Cues())

    public init(_ client: Client, _ engine: Engine, _ order: PlayOrder, preferences: Preferences, _ texts: Texts, capabilities: JSON, day: @escaping @Sendable () -> Date = { Date() },
                clock: @escaping @Sendable () -> Double = { ProcessInfo.processInfo.systemUptime }) {
        (self.client, self.engine, self.order, self.preferences, self.texts, self.capabilities, self.clock, self.day) = (client, engine, order, preferences, texts, capabilities, clock, day)
        (position, carried) = (order.start, order.tracks)
        engine.happened = { [weak self] in self?.take($0) }
        ownSpeed = Self.speeds.first { String($0) == client.device[.playerSpeed] } ?? 1
        if ownSpeed != 1 { engine.setSpeed(ownSpeed) }
    }

    private var id: String { descriptor["id"].words }
    private var isStream: Bool { descriptor["playlist"].isTrue }
    /// The server starts a stream anew for every move, except one whose list names the whole film.
    private var movesOnServer: Bool { isStream && !descriptor["whole"].isTrue }
    private var hasPicture: Bool {
        descriptor["playing"]["videoCodec"].text != nil || descriptor["playing"]["resolution"].int != nil || descriptor["video"].text != nil
    }

    // Starting

    /// Seconds between tries: a server that is being restarted, a network that wakes up, a source looked for again.
    static let lostWaits: [Double] = [2, 3, 5, 5, 10, 10, 10, 15], wakeWaits: [Double] = [1, 2, 3, 4, 5, 5], renewWaits: [Double] = [0, 5, 10, 20, 30]

    public func start() async { await begin(at: order.start) }

    private func begin(at place: Double, waits: [Double] = [], prepared: JSON? = nil) async {
        turn += 1
        let mine = turn
        moves?.cancel()
        (loading, trouble, position, moving, moves, starting, stranded, steppedFrom, forgotten) = (true, nil, place, place, nil, true, nil, nil, false)
        (changes, coming, late) = (nil, nil, nil)
        await readAddonSubtitles()
        guard mine == turn, !closed else { return }
        var left = waits[...], made = prepared
        while made == nil {
            do {
                let answer = try await client.play(order.source.id, skills(order), at: place, subtitles: addonTracks.map { $0["subtitleId"].words }, asked(addonTracks))
                guard mine == turn, !closed else { try? await client.stop(answer["id"].words); return }
                made = answer
            } catch {
                guard mine == turn, !closed, !(error is CancellationError) else { return }
                let status = (error as? ApiError)?.status ?? 0
                if [404, 410].contains(status) { return await renew(at: place) }
                if let refusal = Online.refusal(error) { return fail(.online(refusal)) }
                guard [0, 429, 502, 503, 504].contains(status), let pause = left.popFirst() else { return fail((error as? ApiError)?.key == Online.unavailable ? .online(Online.unavailable) : .network) }
                await wait(pause)
                guard mine == turn, !closed else { return }
            }
        }
        guard let made else { return }
        // The place comes from a longer version. At the very end this one would only count as seen.
        let place = place < (made["duration"].double.flatMap { $0 > 0 ? $0 : nil } ?? .infinity) ? place : 0
        await order.keeper.describe(title: order.name, poster: order.poster, path: order.source.path, addonKey: order.source.addonKey)
        guard mine == turn, !closed else { try? await client.stop(made["id"].words); return }
        await order.keeper.begin(made["id"].words, at: place, now: clock())
        guard mine == turn, !closed else { return }
        pinged = clock()
        apply(made, at: place, fresh: true)
        // Some may have come while the server was still preparing the film.
        upgradeSubtitle()
        keepAlive()
        if let found = try? await client.segments(order.key), mine == turn { segments = Segments(found, duration: duration) }
    }

    /// Films the second engine gave up on, until the app ends: nobody waits for the same failure twice.
    @MainActor public final class Refused { public init() {}; var films: Set<String> = []; public static let sinceStart = Refused() }
    private static func name(_ order: PlayOrder) -> String { order.source.path ?? order.source.stableKey ?? order.source.id }
    private func skills(_ order: PlayOrder) -> JSON { refused.films.contains(Self.name(order)) ? capabilities.with("engine", .null) : capabilities }

    /// What a start says besides the source: tracks and quality to go on with, and the languages an addon can fill in.
    private func asked(_ addons: [JSON]) -> [String: JSON] {
        var body = carried.merging(also) { $1 }
        if wantedSubtitles != nil { body["addonSubtitleLanguages"] = .array(Set(addons.compactMap { Words.code($0["lang"].text) }.filter { $0.count == 2 }).sorted().map { .string($0) }) }
        return body
    }

    /// Languages of the subtitles in the order they are wanted; nothing when none are.
    private var wantedSubtitles: [String]? {
        guard let first = Words.code((carried["subtitleLanguage"] ?? preferences.raw["subtitleLanguage"]).text), first != "none" else { return nil }
        return [first] + [Words.code(preferences.raw["secondSubtitleLanguage"].text)].compactMap { $0 }.filter { $0 != "none" && $0 != first }
    }

    private func carry() {
        guard descriptor.isObject else { return }
        let read: Int? = if case .embedded(let index) = subtitle { index } else { nil }
        kept = isOnline && isNamed ? (descriptor["audioTracks"].items.dropFirst(sound).first, read.flatMap { descriptor["subtitleTracks"].items.dropFirst($0).first }) : (nil, nil)
        carried = [:]
        carried["audioLanguage"] = heard.map { .string($0) }
        switch subtitle {
        case .embedded(let index):
            let track = descriptor["subtitleTracks"].items.dropFirst(index).first
            let language = track?["language"].text
            carried["subtitleLanguage"] = language.map { .string($0) }
            if language != nil { carried["subtitleForced"] = .bool(track?["forced"].isTrue == true) }
        case .addon(let id): carried["subtitleLanguage"] = addonTracks.first { $0["subtitleId"].string == id }?["lang"].text.map { .string($0) }
        default: carried["subtitleLanguage"] = .null
        }
        carried["quality"] = descriptor["quality"].int.map { .number(Double($0)) }
    }

    /// The language that is heard.
    private var heard: String? { descriptor["audioTracks"].items.dropFirst(sound).first?["language"].text }

    // Subtitles of addons

    /// Subtitles a media server has beside its version come first. Only a source of an addon waits for the addons.
    private func readAddonSubtitles() async {
        guard !askedAddons else { return }
        askedAddons = true
        addonTracks = Self.named(order.source.raw["subtitles"].items)
        guard let video = order.videoId else { return }
        let kind = order.kind, mine = order.keeper
        if order.source.kind == .addon {
            let found = Self.named((try? await client.subtitles(kind, video)) ?? [])
            if mine === order.keeper { addonTracks += found }
            _ = findAgain()
        } else {
            Task { [weak self, client] in
                guard let found = try? await client.subtitles(kind, video) else { return }
                if let self, mine === order.keeper, !closed { offer(Self.named(found)) }
            }
        }
    }
    /// Ids of listed subtitles live for half an hour, and the server refuses a start that names an old one.
    private func forgetAddons() {
        if case .addon(let id) = subtitle, let now = addonTracks.first(where: { $0["subtitleId"].string == id }) {
            let same = addonTracks.filter { $0["lang"] == now["lang"] && $0["addonName"] == now["addonName"] }
            wantedAgain = (now["lang"].text, now["addonName"].text, same.firstIndex(of: now) ?? 0)
        }
        askedAddons = false
    }

    /// The same subtitle under its new id.
    private func findAgain() -> Bool {
        guard let wanted = wantedAgain, case .addon = subtitle else { wantedAgain = nil; return false }
        let same = addonTracks.filter { $0["lang"].text == wanted.language && $0["addonName"].text == wanted.addon }
        guard let found = same.dropFirst(wanted.order).first ?? same.first else { return false }
        (subtitle, wantedAgain) = (.addon(found["subtitleId"].words), nil)
        return true
    }

    private static func named(_ found: [JSON]) -> [JSON] { found.filter { $0["subtitleId"].text != nil } }

    /// Subtitles that came after the start. Where nobody chose, better ones take over.
    private func offer(_ found: [JSON]) {
        addonTracks += found.filter { one in !addonTracks.contains { $0["subtitleId"] == one["subtitleId"] } }
        if findAgain() { return starting || !descriptor.isObject ? () : readSubtitles() }
        upgradeSubtitle()
    }

    private func upgradeSubtitle() {
        guard !starting, descriptor.isObject, !isOnline || isNamed, automatic, !understood, let wanted = wantedSubtitles else { return }
        var languages: [String]
        switch subtitle {
        case .off: languages = descriptor["sidecarUrl"].text == nil ? wanted : []
        case .embedded(let index):
            let track = descriptor["subtitleTracks"].items.dropFirst(index).first ?? .null, code = Words.code(track["language"].text)
            languages = track["forced"].isTrue ? wanted : code == wanted.dropFirst().first && code != nil ? [wanted[0]] : []
        case .addon(let id): languages = Words.code(addonTracks.first { $0["subtitleId"].string == id }?["lang"].text) == wanted.dropFirst().first && wanted.count > 1 ? [wanted[0]] : []
        case .sound: languages = []
        }
        if let better = addonTrack(languages) { Task { await take(subtitle: better) } }
    }

    /// Goes from the source that will not play back to the one that did, where that one stopped.
    public var canGoBack: Bool { trouble != nil && previous != nil && previous?.id != order.source.id }

    private func addonTrack(_ languages: [String]) -> String? {
        languages.lazy.compactMap { code in self.addonTracks.first { Words.code($0["lang"].text) == code }?["subtitleId"].text }.first
    }
    /// The start before this one showed only the forced lines, so its sound is one the viewer follows.
    private var onlyForced: Bool { carried["subtitleForced"]?.isTrue == true }
    private var followedSound: String? { onlyForced ? carried["audioLanguage"]?.text ?? preferences.raw["audioLanguage"].text : nil }
    /// The film is in the language of the account, or the viewer said they understand it, so nothing is written on the screen by itself.
    private var understood: Bool {
        if carried["subtitleLanguage"]?.text == nil || onlyForced, descriptor["audioTracks"].items.dropFirst(sound).first?["said"].isTrue == true { return true }
        guard carried.isEmpty || onlyForced, let known = Words.code(followedSound ?? preferences.raw["audioLanguage"].text) else { return false }
        return Words.code(heard) == known
    }

    // A source the server no longer knows

    private func renew(at place: Double) async {
        let mine = turn
        guard !renewing else { return fail(.gone) }
        (renewing, finding) = (true, true)
        forgetAddons()
        defer { finding = false }
        for pause in Self.renewWaits {
            if pause > 0 { await wait(pause) }
            guard mine == turn, !closed else { return }
            guard let found = await renewed(order, heard ?? carried["audioLanguage"]?.text, pause == Self.renewWaits.last) else { continue }
            guard mine == turn, !closed else { return }
            let old = order
            order = found
            if old.keeper !== found.keeper {
                await old.keeper.finish(last)
                say(texts("player_source_replaced"), for: 8)
            }
            guard mine == turn, !closed else { return }
            return await begin(at: place, waits: Self.lostWaits)
        }
        if mine == turn { fail(.gone) }
    }

    /// The same for an answer that took a while: a place asked for since then still holds.
    private func apply(_ made: JSON, at place: Double, wished: Int) {
        let newer = wished == wishes ? nil : moving ?? position
        apply(made, at: place)
        guard let newer else { return }
        if moves == nil { seek(newer) } else { (position, moving) = (newer, newer) }
    }

    /// Shows what the server prepared.
    private func apply(_ made: JSON, at place: Double, fresh: Bool = false) {
        starting = false
        guard let url = client.address.url(made["url"].words) else { return fail(.network) }
        (descriptor, isNamed) = (made, false)
        if made["subtitleIds"].isObject { addonIds = made["subtitleIds"] }
        written = (place, -.infinity)
        serverOffset = made["offset"].double ?? 0
        streamStart = made["playlist"].isTrue ? made["streamStart"].double ?? serverOffset : 0
        duration = made["duration"].double ?? duration
        (moving, loading, trouble, stranded) = (place, true, nil, nil)
        if case .addon = subtitle {} else if let coming { subtitle = coming } else {
            subtitle = made["subtitleTrack"].int.map { .embedded($0) } ?? .off
            // An addon fills only the gap the file left.
            if fresh, !isOnline, subtitle == .off, made["sidecarUrl"].text == nil, !understood, let own = addonTrack(wantedSubtitles ?? []) { subtitle = .addon(own) }
            // The file has not what the viewer was reading, so an addon that comes later may still bring it.
            if fresh, subtitle == .off, carried["subtitleLanguage"]?.text != nil { automatic = true }
        }
        // The time line starts it, or the viewer who paused only here.
        if seat?.party != nil { wants = false }
        seat?.opened()
        if isOnline { engine.open(online: url, cookies: client.playerCookies, client.licence(made), at: max(0, place), playing: wants) } else {
            let track = !isStream && !descriptor["audioTracks"].items.isEmpty ? sound : nil
            if made["engine"].isTrue { engine.open(whole: url, cookies: client.playerCookies, at: max(0, place), sound: track, playing: wants) } else {
                engine.open(url, cookies: client.playerCookies, at: max(0, place - streamStart), sound: track, playing: wants, picture: hasPicture)
            }
        }
        readSubtitles()
        watchSoundOffer()
        if let place = late { late = nil; seek(place) }
    }

    /// A protected film named its tracks. What was playing goes on; else the languages of the account decide.
    private func name(_ film: OnlineTracks) {
        guard isOnline, !isNamed else { return }
        isNamed = true
        let wanted = wantedSubtitles
        let own = Online.pick(film, sound: (carried["audioLanguage"] ?? preferences.raw["audioLanguage"]).text, second: preferences.raw["secondAudioLanguage"].text ?? "en",
                              understood: carried["subtitleLanguage"] == nil ? preferences.raw["audioLanguage"].text : followedSound,
                              wanted: wanted, addons: addonTracks.compactMap { $0["lang"].text })
        let spoken = kept.sound.flatMap { Online.same(film.sounds, $0) } ?? own.sound
        descriptor = descriptor.with("audioTracks", .array(film.sounds)).with("audioTrack", .number(Double(spoken))).with("subtitleTracks", .array(film.subtitles))
        if let length = film.duration, length > 0 { duration = length }
        if spoken != film.sound { _ = engine.takeSound(spoken) }
        if case .addon = subtitle { return engine.takeSubtitle(nil) }
        // Forced lines belong to the sound they were read with.
        if onlyForced, !understood { kept.subtitle = nil; kept.sound = nil }
        // What was on screen stays, also when nothing was.
        let read = kept.sound != nil && kept.subtitle == nil ? nil : kept.subtitle.map { Online.same(film.subtitles, $0) } ?? own.subtitle
        subtitle = read.map { .embedded($0) } ?? .off
        engine.takeSubtitle(read)
        if read == nil, kept.subtitle != nil || kept.sound == nil && automatic, !understood, let gap = addonTrack(wanted ?? []) { subtitle = .addon(gap); readSubtitles() }
    }

    /// Once more from the place it stopped at. Ids of addon subtitles live only for a while, so they are read again.
    /// `sameFile` keeps the sound by its number, which two sounds of one language need.
    /// `asIs` leaves a paused film paused.
    public func retry(sameFile: Bool = false, asIs: Bool = false) async {
        carry()
        if sameFile, descriptor.isObject { carried["audioTrack"] = .number(Double(sound)) }
        if !asIs { wants = true }
        (converted, repacked, restartedAt, forced, refills, renewing) = (false, false, nil, false, 0, false)
        forgetAddons()
        let mine = turn
        await order.keeper.drop()
        // Another film may have taken over meanwhile.
        guard mine == turn, !closed else { return }
        await begin(at: position)
    }

    // The app in the background

    /// Lets the server's playback go; the film stands until `wake`.
    public func park() async {
        guard !closed, !parked else { return }
        carry()
        parked = true
        turn += 1
        [moves, reading, beat].forEach { $0?.cancel() }
        (position, moving, moves, starting, wants, playing, offersNext) = (moving ?? position, nil, nil, false, false, false, false)
        engine.close()
        visits += 1
        await order.keeper.park(last, visit: visits)
    }

    /// Prepares the film again where it stood, paused.
    public func wake() async {
        guard parked, !closed else { return }
        (parked, offersNext, hasEnded) = (false, false, false)
        (converted, repacked, forced, restartedAt, renewing) = (false, false, false, nil, false)
        forgetAddons()
        await begin(at: position, waits: Self.wakeWaits)
    }

    private func fail(_ what: Trouble) {
        engine.pause()
        (loading, playing, starting, trouble) = (false, false, false, what)
    }

    /// The film ends here for good; what was reached is stored, or the `place` the viewer is taken back to.
    public func close(at place: Double? = nil) async {
        guard !closed else { return }
        closed = true
        turn += 1
        [moves, reading, beat, dozing, question].forEach { $0?.cancel() }
        soundOfferTask?.cancel()
        engine.close()
        // They hold the page and its models.
        (goOn, leave, renewed, engine.happened) = ({}, {}, { _, _, _ in nil }, { _ in })
        await ticks.wait()
        await order.keeper.finish(last.map { (place ?? $0.position, $0.duration) })
    }

    // What the engine says

    private func take(_ event: EngineEvent) {
        if closed || starting || parked { return }
        if moves != nil, event == .ended || event == .lost { return stranded = event }
        switch event {
        case .time(let time):
            if moves != nil { return }
            (moving, loading, shown, renewing, previous) = (nil, false, true, false, nil)
            position = time + streamStart
            passed()
        case .playing(let now):
            guard now != playing else { return }
            // Something else than the person paused it.
            if !now, wants, shown, moving == nil, position < duration - 2, !loading { wants = false }
            playing = now
            report()
        case .waiting(let now):
            loading = now || !shown
            if now, playing {
                playing = false
                report()
            }
        case .ended:
            let mine = turn, wished = wishes
            Task { await ended(mine, wished) }
        case .soundMissing(let index): Task { await askSound(index) }
        case .tracks(let film): name(film)
        case .refused(let key): fail(.online(key))
        case .unreadable: Task { await convert() }
        case .lost: Task { await recover() }
        }
    }

    private func passed() {
        cue = repeated() ?? cues.at((position - delay - timing.shift) / timing.stretch)
        report()
        if let at = restartedAt, position >= at + 30 { restartedAt = nil }
        if refills > 0, position >= refilledAt + 60 { refills = 0 }
        let from = before
        before = position
        // Only a segment the film came to is skipped, not one the person went back into.
        if preferences.skipsSegments, seat?.party == nil, playing, let now = segments.at(position), now.kind != .outro, from < now.range.start + 1, skipped.insert(now.kind).inserted {
            seek(min(now.range.end, duration > 0 ? duration - 1 : now.range.end))
        }
        if trigger.crossed(position, point: next == nil ? nil : segments.upNext(preferences.upNextAt, duration: duration), playing: playing), sleep != .atEnd, !asksStillWatching { offerNext() }
    }

    private func report() {
        guard shown else { return }
        let (keeper, position, duration, paused, now, visit) = (order.keeper, position, duration, !playing, clock(), visits)
        ticks.add { await keeper.tick(position, duration, paused: paused, now: now, visit: visit) }
    }

    private func keepAlive() {
        beat?.cancel()
        beat = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard let self, !Task.isCancelled else { return }
                await order.keeper.still(now: clock())
                pinged = await order.keeper.pinged
                if await order.keeper.lost, trouble == nil, !starting, !forgotten {
                    if wants || seat?.party != nil { await recover() } else { forgotten = true }
                }
            }
        }
    }

    /// `barring` keeps the film from the second engine from now on, once the server has taken it over.
    private func convert(barring: Bool = true) async {
        guard !closed, trouble == nil else { return }
        let direct = descriptor["mode"].string == "direct"
        if converted || isOnline || !descriptor.isObject { return fail(.unreadable) }
        let copy = direct && !repacked
        if copy { repacked = true } else { converted = true }
        let left = descriptor["engine"].isTrue ? Self.name(order) : nil
        let place = moving ?? position, mine = turn, wished = wishes
        loading = true
        do {
            let made = try await client.escalate(id, place, copy: copy, tracks: playedTracks)
            if barring, let left { refused.films.insert(left) }
            if mine == turn, !closed { apply(made, at: place, wished: wished) }
        } catch let error as ApiError where copy && error.status != 0 && ![404, 410].contains(error.status) {
            if mine == turn { await convert(barring: barring) }
        } catch {
            guard mine == turn else { return }
            // The server was away, so the engine may have failed only for that: the film starts again with it.
            if left != nil { (repacked, converted) = (false, false) }
            await recover()
        }
    }

    /// The tracks of a file the player reads itself; the server does not know what was chosen.
    private var playedTracks: [String: JSON] {
        guard descriptor["mode"].string == "direct", !(descriptor["audioTracks"].items + descriptor["subtitleTracks"].items).isEmpty else { return [:] }
        var body: [String: JSON] = ["audio": .number(Double(sound)), "subtitle": .null]
        if case .embedded(let index) = subtitle { body["subtitle"] = .number(Double(index)) }
        return body
    }

    /// The server forgot the playback or could not be reached for a moment: the same source once more, from the same place.
    private func recover() async {
        guard !closed, trouble == nil, !starting else { return }
        if restartedAt != nil { return fail(.network) }
        let place = moving ?? position
        (restartedAt, starting, loading) = (place, true, true)
        carry()
        let mine = turn
        await order.keeper.drop()
        guard mine == turn, !closed else { return }
        await begin(at: place, waits: Self.lostWaits)
    }

    private func ended(_ mine: Int, _ wished: Int) async {
        guard mine == turn, wished == wishes, !closed, !hasEnded, moves == nil else { return }
        let url = descriptor["url"], said = isStream ? try? await client.conversion(id) : nil
        // Another film or another place may have come before the answer.
        guard mine == turn, wished == wishes, !closed, !hasEnded, moves == nil, url == descriptor["url"] else { return }
        if let said, ["short", "failed"].contains(said) {
            // The conversion stopped before the film did.
            if refills == 3 { return fail(.stopped) }
            (refills, refilledAt) = (refills + 1, position)
            return await refill(wished)
        }
        hasEnded = true
        playing = false
        await order.keeper.reached(last)
        guard mine == turn, !closed else { return }
        if sleep == .atEnd {
            sleep = .off
            leave()
            return
        }
        atEnd()
    }

    private func atEnd() {
        if next != nil { if !offersNext, !asksStillWatching { offerNext() } } else if seat?.waitsForHost != true { leave() }
    }

    private func refill(_ wished: Int) async {
        let mine = turn, place = position
        do {
            let made = try await client.seek(id, place)
            guard mine == turn, !closed else { return }
            made["seekRestored"].isTrue ? fail(.stopped) : apply(made, at: place, wished: wished)
        } catch let error as ApiError where error.status == 404 {
            if mine == turn { await recover() }
        } catch {
            if mine == turn, !closed { fail(.stopped) }
        }
    }

    // What the person does

    public func toggle() { isMeantToPlay ? pause() : resume() }
    /// The viewer, or the party, wants it to play.
    public var isMeantToPlay: Bool { seat.map { !$0.paused(!wants) } ?? wants }
    /// The place the controls show: where the viewer is moving to, before the others hear of it.
    public var onScreen: Double { seat?.shown(position) ?? position }
    /// Whether a move is still waiting for the server or its new stream.
    public var isMoving: Bool { moves != nil }

    /// Also the answer to the question whether anybody watches.
    public func resume() {
        touched()
        slept = false
        if asksStillWatching {
            asksStillWatching = false
            if hasEnded, next != nil { return goNext() }
        }
        if seat?.resume() != true { go() }
    }

    private func go() {
        wants = true
        if forgotten { Task { await recover() } } else { engine.play() }
    }

    public func pause() { if seat?.pause() != true { stand() } }

    private func stand() {
        wants = false
        engine.pause()
    }

    /// Any press says that somebody is watching.
    public func touched() { (followed, held) = (0, false) }

    public static let speeds = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2]

    /// One step faster or slower; it stops at the ends.
    public func step(speed by: Int) { setSpeed(Self.speeds[min(max(0, (Self.speeds.firstIndex(of: speed) ?? 2) + by), Self.speeds.count - 1)]) }

    public func setSpeed(_ speed: Double) {
        guard seat?.party == nil else { return }
        ownSpeed = speed
        client.device[.playerSpeed] = String(speed)
        engine.setSpeed(speed)
    }

    public var speedLabel: String { speed == 1 ? texts("player_speed_normal") : Self.multiple(speed, texts) }
    static func multiple(_ speed: Double, _ texts: Texts) -> String { speed.formatted(.number.precision(.fractionLength(0...2)).locale(texts.locale)) + "×" }

    // The sleep timer

    /// The next choice or the one before; it stops at both ends.
    public func step(sleep by: Int) { set(sleep: sleep.step(by, now: day())) }
    /// The next choice, and off again after the last one.
    public func cycleSleep() { sleep == .atEnd ? set(sleep: .off) : step(sleep: 1) }

    private func set(sleep: Sleep) {
        self.sleep = sleep
        dozing?.cancel()
        if sleep == .atEnd, hasEnded, !asksStillWatching { return leave() }
        guard case .after(_, let end) = sleep else { return }
        dozing = Task { [weak self] in
            while let self, !Task.isCancelled {
                let left = end.timeIntervalSince(day())
                if left <= 0 {
                    self.sleep = .off
                    if asksStillWatching { return }
                    (slept, held, offersNext) = (playing, true, false)
                    stand()
                    return
                }
                try? await Task.sleep(for: .seconds(min(left, 1)))
            }
        }
    }

    /// "Stops at 23:40"; nothing without a timer.
    public var sleepLine: String? {
        switch sleep {
        case .off: nil
        case .atEnd: texts("player_sleeps_at_end")
        case .after(_, let end): texts("player_sleeps_at", end.formatted(date: .omitted, time: .shortened))
        }
    }

    // Quality

    public enum Quality: Hashable, Sendable { case original, height(Int), forced }
    public static let heights = [1080, 720, 480]
    public var quality: Quality { descriptor["quality"].int.map { .height($0) } ?? (forced ? .forced : .original) }
    /// The height the server does not exceed outside the home network.
    public var qualityLimit: Int? { descriptor["limit"].int }

    public func label(_ quality: Quality) -> String {
        switch quality {
        case .original: qualityLimit.map { texts("player_quality_auto_limited", $0) } ?? texts("player_quality_original")
        case .height(let height): "\(height)p"
        case .forced: texts("tv_force_conversion")
        }
    }

    public func choose(_ wanted: Quality) async {
        guard wanted != quality, trouble == nil, descriptor.isObject, !isOnline else { return }
        switch wanted {
        case .forced:
            (forced, converted) = (true, true)
            let mine = turn
            await inTurn { [self] in
                guard mine == turn, !closed else { return }
                let place = moving ?? position, wished = wishes
                loading = true
                do {
                    let made = try await client.escalate(id, place, tracks: playedTracks)
                    if mine == turn, !closed { apply(made, at: place, wished: wished) }
                } catch { if mine == turn { await recover() } }
            }
        case .original where converted:
            // The server does not go back to copying within one playback.
            (forced, converted, repacked) = (false, false, false)
            carry()
            carried["quality"] = nil
            await order.keeper.drop()
            await begin(at: position)
        case .original: await change(["quality": nil])
        case .height(let height):
            var body: [String: JSON] = ["quality": .number(Double(height))]
            if !isStream {
                body["audio"] = .number(Double(sound))
                if case .embedded(let index) = subtitle { body["subtitle"] = .number(Double(index)) } else { body["subtitle"] = .null }
            }
            await change(.object(body))
        }
    }

    /// Moves to a place in the film. The server has to prepare a converted one, so moves that follow one another make one.
    public func seek(_ place: Double) {
        if seat?.seek(within(place)) == true { return }
        steppedFrom = nil
        go(to: place, after: movesOnServer ? 0.4 : 0)
    }
    private func within(_ place: Double) -> Double { min(max(0, place), duration > 0 ? max(0, duration - 1) : place) }

    /// An arrow of the remote. Nothing moves until the presses stop, so a held one makes one move.
    public func step(by seconds: Double) {
        guard trouble == nil, descriptor.isObject else { return }
        let from = steppedFrom ?? onScreen
        if seat?.seek(within(onScreen + seconds)) == true { if seat?.party?.canControl != true { return } } else { go(to: position + seconds, after: 0.6) }
        steppedFrom = from
        bubble = Self.bubble(onScreen - from)
        fading?.cancel()
        fading = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(1.5)) } catch { return }
            self?.bubble = nil
            if self?.seat?.party != nil { self?.steppedFrom = nil }
        }
    }

    static func bubble(_ seconds: Double) -> String {
        let whole = Int(abs(seconds).rounded())
        return (seconds < 0 ? "\u{2212}" : "+") + (whole >= 3600 ? Labels.clock(Double(whole)) : String(format: "%d:%02d", whole / 60, whole % 60))
    }

    private func go(to place: Double, after: Double) {
        guard trouble == nil, descriptor.isObject else { return }
        if starting { (late, position, moving) = (within(place), within(place), within(place)); return }
        let place = within(place), from = moves == nil ? position : reached
        reached = from
        (position, moving) = (place, place)
        wishes += 1
        cue = ""
        moves?.cancel()
        if after == 0 { return land(at: place) }
        moves = Task { [weak self] in
            try? await Task.sleep(for: .seconds(after))
            await self?.changes?.value
            guard let self, !Task.isCancelled else { return }
            steppedFrom = nil
            if !movesOnServer { return land(at: place) }
            (loading, hasEnded) = (true, false)
            if seat?.party == nil { repeats(from: from, to: place) }
            await move(to: place)
            if !Task.isCancelled { moves = nil }
        }
    }

    /// Moves in a file the player reads itself.
    private func land(at place: Double) {
        (moves, hasEnded) = (nil, false)
        if seat?.party == nil { repeats(from: reached, to: place) }
        if stranded == .lost {
            Task { await recover() }
        } else {
            engine.seek(place, exact: seat?.party != nil)
            rereadSubtitles(from: place)
        }
        stranded = nil
    }

    /// The server reads the subtitles of a file from one place on. A move outside of what it has read makes it start there.
    private func rereadSubtitles(from place: Double) {
        guard case .embedded = subtitle, descriptor["sidecarUrl"].text != nil, rereading || place < written.from || place > written.to else { return }
        reading?.cancel()
        rereads += 1
        (rereading, cues, cue) = (true, Cues(), "")
        let which = rereads, mine = turn, id = id
        reading = Task { [weak self, client, wait] in
            while !Task.isCancelled {
                do {
                    let answer = try await client.moveSubtitles(id, to: place, which)
                    guard let self, !Task.isCancelled, mine == turn else { return }
                    descriptor = descriptor.with("sidecarUrl", answer["sidecarUrl"])
                    written = (place, -.infinity)
                    return readSubtitles()
                } catch let error as ApiError where 400..<500 ~= error.status && ![408, 429].contains(error.status) {
                    // Refused: what was read before is read again.
                    if let self, !Task.isCancelled, mine == turn { readSubtitles() }
                    return
                } catch { await wait(2) }
            }
        }
    }

    private func move(to place: Double) async {
        let mine = turn
        do {
            let made = try await client.seek(id, place)
            guard mine == turn, !Task.isCancelled, !closed else { return }
            guard made["seekRestored"].isTrue else { return apply(made, at: place) }
            if made["url"] == descriptor["url"] { return await stay(place) }
            say(texts("player_seek_restored"))
            apply(made, at: made["offset"].double ?? reached)
        } catch {
            guard mine == turn, !Task.isCancelled, !closed else { return }
            (moves, again) = (nil, nil)
            if let known = error as? ApiError, [403, 404, 410].contains(known.status) {
                await recover()
            } else {
                await stay(place)
            }
        }
    }

    /// The server refused the move: the film goes on where it was, unless there is nothing left of it to play.
    private func stay(_ place: Double) async {
        moves = nil
        again = nil
        if stranded != nil {
            stranded = nil
            return await recover()
        }
        (moving, loading, position) = (nil, false, reached)
        say(texts("player_seek_restored"))
    }

    public func say(_ text: String, for seconds: Double = 3) {
        notice = text
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(seconds))
            if self?.notice == text { self?.notice = nil }
        }
    }

    /// The button that skips what is playing now, with its words.
    public var skip: (label: String, end: Double)? {
        segments.at(position).map { (texts("player_skip_" + $0.kind.rawValue), $0.range.end) }
    }
    /// The credits are skipped straight into the next episode.
    public func takeSkip() {
        guard let now = segments.at(position) else { return }
        now.kind == .outro && next != nil ? takeNext() : seek(now.range.end)
    }

    // The next episode

    private func offerNext() {
        if seat?.countsDown != false, preferences.asksStillWatching(followed) {
            asksStillWatching = true
            if seat?.pause() != true || hasEnded { stand() }
            question?.cancel()
            question = Task { [weak self, wait] in
                await wait(600)
                if let self, !Task.isCancelled, asksStillWatching { leave() }
            }
        } else {
            offersNext = true
        }
    }

    /// Goes on to the next episode; `itself` when nobody pressed anything.
    public func takeNext(itself: Bool = false) {
        guard !parked else { return }
        followed = itself ? followed + 1 : 0
        if !itself { held = false }
        (offersNext, asksStillWatching) = (false, false)
        goNext()
    }

    /// For everybody, when others watch too.
    private func goNext() { if seat?.next() != true { advance() } }

    /// Another press while the next film is on its way must not leave one out.
    func advance() {
        guard !advancing else { return }
        advancing = true
        goOn()
    }

    /// Back on the card or the question only takes it away.
    public func declineNext() {
        question?.cancel()
        (offersNext, asksStillWatching) = (false, false)
    }

    /// Another source of the same film. What plays goes on until the new one has started, and stays when it does not.
    public func change(to order: PlayOrder) async -> Bool {
        let before = carried
        carry()
        guard descriptor.isObject, trouble == nil, !starting else { await take(order, keeping: true); return true }
        switches += 1
        let which = switches, mine = turn
        let tracks = Self.named(order.source.raw["subtitles"].items) + addonTracks.filter { one in !self.order.source.raw["subtitles"].items.contains { $0["subtitleId"] == one["subtitleId"] } }
        var wanted = order
        func attempt() async throws -> JSON {
            try await client.play(wanted.source.id, skills(wanted), at: wanted.start, subtitles: tracks.map { $0["subtitleId"].words }, asked(tracks))
        }
        var made: JSON?
        do {
            made = try await attempt()
        } catch let known as ApiError where [404, 410].contains(known.status) {
            guard which == switches, mine == turn, !closed else { return false }
            guard let fresh = await renewed(wanted, heard ?? carried["audioLanguage"]?.text, false) else {
                guard which == switches, mine == turn, !closed else { return false }
                carried = before
                say(texts("player_source_kept"))
                return false
            }
            wanted = fresh
            guard which == switches, mine == turn, !closed else { return false }
            made = try? await attempt()
        } catch {
            made = nil
        }
        guard which == switches, mine == turn, !closed else {
            if let made { try? await client.stop(made["id"].words) }
            return false
        }
        guard let made else {
            carried = before
            say(texts("player_source_kept"))
            return false
        }
        await take(wanted, prepared: made, keeping: true, tracks: tracks)
        return true
    }

    /// Takes over another film in the same player.
    public func take(_ order: PlayOrder) async { await take(order, keeping: false) }

    private func take(_ order: PlayOrder, prepared: JSON? = nil, keeping: Bool, tracks: [JSON]? = nil) async {
        // A party starts its next title from the beginning, wherever this account once left it.
        let order = !keeping && seat?.isAdvancing == true ? order.with(start: 0, tracks: order.tracks) : order
        let before = self.order.keeper, last = last, replaced = self.order.source, played = shown
        shown = false
        turn += 1
        let mine = turn
        moves?.cancel()
        question?.cancel()
        (moves, changes, starting, loading) = (nil, nil, true, true)
        engine.pause()
        (self.order, position) = (order, order.start)
        (refills, self.before) = (0, order.start)
        (converted, repacked, restartedAt, renewing, forced, hasEnded, trigger) = (false, false, nil, false, false, false, UpNextTrigger())
        (timing, timings, again, spare, cues, cue) = (.none, [:], nil, (nil, Cues()), Cues(), "")
        if keeping { if played { previous = replaced } } else {
            kept = (nil, nil)
            (advancing, next, previous) = (false, nil, nil)
            (wants, automatic, carried, skipped, segments, delay) = (!held && !parked, true, order.tracks, [], Segments(), 0)
            if held { slept = true }
            (subtitle, descriptor, duration) = (.off, .null, 0)
        }
        soundOfferTask?.cancel()
        soundOfferTask = nil
        soundOfferKey = nil
        if let tracks { addonTracks = tracks } else { (addonTracks, askedAddons) = ([], false) }
        if case .addon(let id) = subtitle, !addonTracks.contains(where: { $0["subtitleId"].string == id }) { subtitle = .off }
        if !keeping { seat?.turned() }
        // An episode that comes while the app is away waits for its return.
        if parked {
            starting = false
            return await before.finish(last)
        }
        // The new playback is ready, so the old one ends beside it.
        if prepared == nil { await before.finish(last) } else { Task { await before.finish(last) } }
        // The app left meanwhile; its return starts the film.
        guard mine == turn else { return }
        await begin(at: order.start, prepared: prepared)
    }

    // Tracks

    public var sounds: [Track] {
        descriptor["audioTracks"].items.enumerated().map { index, one in
            let channels = one["channels"].int ?? 0
            let shape = [1: "mono", 2: "stereo", 6: "5.1", 8: "7.1"][channels] ?? (channels > 0 ? "\(channels)ch" : "")
            return Track(id: .sound(index), label: [language(one["language"].string), one["title"].text ?? "", one["codec"].text ?? "", shape,
                                                          texts(isDecoded(index, one["codec"]) ? "tv_audio_decoded" : "tv_audio_converted")].joinedBy(" · "))
        }
    }
    /// The track that is heard may be converted even when the television knows its codec; the server says what it sends.
    private func isDecoded(_ index: Int, _ codec: JSON) -> Bool {
        if index == sound, !isDirect {
            if case .bool(let copied) = descriptor["copy"]["audio"] { return copied }
            let sent = descriptor["playing"], channels = descriptor["audioTracks"].items[index]["channels"].int
            if let made = sent["audioCodec"].text { return made == codec.string && (channels == nil || sent["audioChannels"].int == nil || sent["audioChannels"].int == channels) }
        }
        return isOnline || (capabilities["audioDecode"].items + (descriptor["engine"].isTrue ? capabilities["engine"]["audioDecode"].items : [])).contains(codec)
    }
    /// The language of what is heard, short enough for a button.
    public var soundLanguage: String { heard.flatMap { $0 == "und" ? nil : Words.label(String($0.prefix(2)).lowercased()) } ?? "" }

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
        var facts = descriptor["playing"]
        // The television changes the sound of a film it plays as it is by itself, without the server.
        if path == "direct", let one = descriptor["audioTracks"].items.dropFirst(sound).first, !one["codec"].isNull {
            facts = facts.with("audioCodec", one["codec"]).with("audioChannels", one["channels"])
        }
        let codecs = ["eac3": "E-AC-3", "ac3": "AC-3", "truehd": "TrueHD", "dts": "DTS", "aac": "AAC", "opus": "Opus", "flac": "FLAC", "mp3": "MP3", "vorbis": "Vorbis"]
        var out: [String] = []
        if let height = facts["resolution"].int { out.append(height == 2160 ? "4K" : "\(height)p") }
        if let range = facts["hdr"].text { out.append(["dolbyVision": "Dolby Vision", "hdr10": "HDR10", "hlg": "HLG"][range] ?? range) }
        if let codec = facts["audioCodec"].text {
            let count = facts["audioChannels"].int, shape = count.map { [1: "mono", 2: "stereo", 6: "5.1", 8: "7.1"][$0] ?? "\($0)ch" }
            out.append([codecs[codec.lowercased()] ?? codec.uppercased(), shape ?? ""].joinedBy(" "))
        }
        if speed != 1 { out.append(Self.multiple(speed, texts)) }
        return out
    }

    public var sound: Int { descriptor["audioTrack"].int ?? 0 }

    private var playingSound: JSON {
        let tracks = descriptor["audioTracks"].items
        return tracks.indices.contains(sound) ? tracks[sound] : .null
    }
    private var unnamedSound: Bool {
        let language = Words.code(playingSound["language"].text)
        return language == nil || language == "und"
    }
    /// The route cannot name a protected film or a session the server did not issue.
    public var canUnderstandSound: Bool {
        descriptor.isObject && playingSound.isObject && !isOnline && !id.isEmpty && unnamedSound
    }
    /// The sound that plays, in the session that plays it.
    public var soundMark: String { "\(id):\(sound)" }
    public var understandsSound: Bool { playingSound["said"].isTrue }
    /// Neither chosen here nor brought from the start before.
    private var undecided: Bool { automatic && carried["subtitleLanguage"] == nil }
    public var offersSound: Bool {
        preferences.asksUnderstood && canUnderstandSound && !understandsSound && undecided && subtitle != .off && trouble == nil && !starting && !closed
            && soundOfferKey == soundKey()
    }

    private func soundKey(_ index: Int? = nil) -> String? {
        let file = order.source.stableKey?.trimmed.isEmpty == false ? order.source.stableKey : order.source.id
        guard let file, !file.trimmed.isEmpty else { return nil }
        return "\(file):\(index ?? sound)"
    }

    private func watchSoundOffer() {
        guard preferences.asksUnderstood, canUnderstandSound, !understandsSound, undecided, subtitle != .off, trouble == nil, !starting, !closed,
              let key = soundKey() else { return }
        if soundOfferKey == key { return }
        if soundOffersSeen.contains(key) { return }
        if let previous = soundOfferKey { soundOffersSeen.insert(previous) }
        soundOfferTask?.cancel()
        soundOfferKey = key
        soundOfferTask = Task { [weak self, wait] in
            await wait(15)
            guard let self, !Task.isCancelled, !closed else { return }
            soundOffersSeen.insert(key)
            if soundOfferKey == key { soundOfferKey = nil }
        }
    }

    private func automaticSubtitleChoice() -> Track.Kind {
        let wanted = preferences.subtitleLanguages
        let subtitles = descriptor["subtitleTracks"].items
        func embedded(_ language: String?, forced: Bool) -> Track.Kind? {
            guard let language else { return nil }
            return subtitles.firstIndex { Words.code($0["language"].text) == language && $0["forced"].isTrue == forced }.map(Track.Kind.embedded)
        }
        if understandsSound {
            return embedded(wanted.first, forced: true) ?? .off
        }
        for language in wanted {
            if let found = embedded(language, forced: false) { return found }
            if let addon = addonTracks.first(where: { Words.code($0["lang"].text) == language })?["subtitleId"].text {
                return .addon(addon)
            }
        }
        return wanted.lazy.compactMap { embedded($0, forced: true) }.first ?? .off
    }

    public func sayUnderstood(_ understood: Bool, about mark: String? = nil) async {
        let track = sound, mine = turn, about = soundMark
        guard canUnderstandSound, mark ?? about == about, !closed, understanding.insert(about).inserted else { return }
        defer { understanding.remove(about) }
        do {
            try await client.understood(id, track, understood)
        } catch is CancellationError {
            return
        } catch {
            guard mine == turn, !closed else { return }
            say(texts("player_track_kept"))
            return
        }
        guard mine == turn, !closed else { return }
        let key = soundKey(track)
        if let key {
            soundOffersSeen.insert(key)
            if soundOfferKey == key {
                soundOfferTask?.cancel()
                soundOfferTask = nil
                soundOfferKey = nil
            }
        }
        var tracks = descriptor["audioTracks"].items
        guard tracks.indices.contains(track), var fields = tracks[track].fields else { return }
        if understood { fields["said"] = .bool(true) } else { fields.removeValue(forKey: "said") }
        tracks[track] = .object(fields)
        descriptor = descriptor.with("audioTracks", .array(tracks))
        if understood { say(texts("player_understand_sound_note"), for: 8) }
        guard undecided, sound == track else { return }
        await choose(automaticSubtitleChoice(), byItself: true)
    }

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

    /// The subtitles worth showing first; `more` when others are left out.
    public var shortSubtitles: (tracks: [Track], more: Bool) {
        let all = subtitles, wanted = preferences.subtitleLanguages
        guard preferences.raw["subtitleMenuPreferredOnly"].isTrue, !wanted.isEmpty else { return (all, false) }
        let kept = all.filter { track in
            let code: String? = switch track.id {
            case .embedded(let index): descriptor["subtitleTracks"].items[index]["language"].text
            case .addon(let id): addonTracks.first { $0["subtitleId"].string == id }?["lang"].text
            default: nil
            }
            guard let short = Words.code(code) else { return true }
            return wanted.contains(short) || track.id == subtitle
        }
        return (kept, kept.count < all.count)
    }

    /// Moves the subtitles by a quarter of a second, half a minute at most.
    public func step(delay by: Int) { delay = min(30, max(-30, ((delay + Double(by) * 0.25) * 100).rounded() / 100)) }
    /// Subtitles that are a part of the picture cannot be moved.
    public var canDelay: Bool {
        switch subtitle {
        case .addon: true
        case .embedded: descriptor["sidecarUrl"].text != nil
        case .off, .sound: false
        }
    }
    public var delayLabel: String { delay == 0 ? texts("player_subtitle_in_step") : Self.shift(delay) }
    static func shift(_ seconds: Double) -> String { String(format: "%+.2f s", seconds) }

    public var timingLine: String? {
        switch timing {
        case .none: nil
        case .measuring: texts("player_subtitle_sync_measuring")
        case .shifted(let shift, _): texts("player_subtitle_sync_shifted", Self.shift(shift))
        case .inStep: texts("player_subtitle_sync_in_step")
        case .unsure: texts("player_subtitle_sync_unsure")
        }
    }
    public func undoTiming() {
        if case .shifted = timing, case .addon(let id) = subtitle { (timing, timings["\(id)|\(sound)"]) = (.none, SubtitleTiming.none) }
    }

    /// Asks the server whether this subtitle fits the film.
    private func measure(_ id: String) {
        guard preferences.raw["subtitleAutoSync"].isTrue, order.source.path != nil else { return timing = .none }
        let key = "\(id)|\(sound)", playback = self.id, own = addonIds[id].text ?? id, track = addonTracks.first { $0["subtitleId"].string == id } ?? .null
        if let known = timings[key] { return timing = known }
        timing = .measuring
        Task {
            let said = try? await client.timing(playback, subtitle: own, language: track["lang"].text, sound: sound, label: [track["lang"].text ?? "", track["addonName"].text ?? ""].joinedBy(" "))
            let found = SubtitleTiming(said ?? .null)
            if said != nil { timings[key] = found }
            if case .addon(id) = subtitle, key == "\(id)|\(sound)" { timing = found }
        }
    }

    private func language(_ code: String?) -> String {
        texts.name(ofLanguage: code)
    }

    public func choose(_ track: Track.Kind) async { await choose(track, byItself: false) }

    /// The player did not take the sound, so the server prepares it. A file the second engine has open would only be named to it again.
    private func askSound(_ index: Int, unlessPlayed: Bool = false) async {
        // The playback on the server is being replaced by another one.
        while starting, !closed { try? await Task.sleep(for: .milliseconds(100)) }
        guard !closed, trouble == nil else { return }
        if descriptor["engine"].isTrue {
            descriptor = descriptor.with("audioTrack", .number(Double(index)))
            return await convert(barring: false)
        }
        // What is playing is known only after the choices before this one.
        let mine = turn, before = descriptor["url"]
        await change(["audio": .number(Double(index))]) { [self] in !unlessPlayed || index != sound }
        // A missing startup track leaves no running player to keep if /track returns the same file.
        if !unlessPlayed, mine == turn, !closed, descriptor["url"] == before, !descriptor["engine"].isTrue {
            await convert()
        }
    }

    private func choose(_ track: Track.Kind, byItself: Bool) async {
        switch track {
        case .sound(let index):
            if !isStream, index == sound || engine.takeSound(index) {
                let other = index != sound
                descriptor = descriptor.with("audioTrack", .number(Double(index)))
                watchSoundOffer()
                if other, isRead, case .addon(let id) = subtitle { measure(id) }
                return
            }
            await askSound(index, unlessPlayed: true)
        case .off, .embedded:
            let before = (subtitle, cues, automatic), whole = isRead, tuned = timing
            (subtitle, automatic) = (track, byItself)
            (cues, cue, again, isRead) = (Cues(), "", nil, false)
            reading?.cancel()
            if isOnline {
                let index: Int? = if case .embedded(let index) = track { index } else { nil }
                return engine.takeSubtitle(index)
            }
            var body: JSON = ["subtitle": nil]
            if case .embedded(let index) = track { body = ["subtitle": .number(Double(index))] }
            // The server draws nothing: a subtitle an addon gave is only ours to take away.
            if case .addon = before.0, track == .off, descriptor["subtitleTrack"].int == nil { return }
            coming = track
            chosen += 1
            let mine = turn, ask = chosen, done = await change(body)
            guard mine == turn, ask == chosen else { return }
            coming = nil
            if done { return }
            if case .addon = before.0 { subtitle = before.0 } else {
                // Back to what the server draws, which may come from a choice before this one.
                subtitle = descriptor["subtitleTrack"].int.map { .embedded($0) } ?? .off
            }
            automatic = before.2
            if subtitle == before.0 { cues = before.1 }
            if subtitle == before.0, whole, tuned != .measuring { (isRead, timing) = (true, tuned) } else { readSubtitles() }
        case .addon(let id):
            automatic = byItself
            await take(subtitle: id)
        }
    }

    /// Shows a subtitle of an addon. One of the file the server draws has to go first.
    private func take(subtitle id: String) async {
        let pending = coming != nil
        (subtitle, coming) = (.addon(id), nil)
        (cues, cue, again, isRead) = (Cues(), "", nil, false)
        chosen += 1
        if isOnline { engine.takeSubtitle(nil) }
        guard pending || descriptor["subtitleTrack"].int != nil else { return readSubtitles() }
        let mine = turn, ask = chosen
        var sent = false
        let done = await change(["subtitle": nil]) { [self] in
            sent = descriptor["subtitleTrack"].int != nil
            return sent
        }
        if mine == turn, ask == chosen, !(sent && done) { readSubtitles() }
    }

    @discardableResult private func change(_ body: JSON, when needed: @escaping @MainActor () -> Bool = { true }) async -> Bool {
        let mine = turn
        return await inTurn { [self] in mine == turn && !closed && needed() ? await send(body, mine) : true }
    }

    private func inTurn<Value: Sendable>(_ work: @escaping @MainActor () async -> Value) async -> Value {
        let before = changes, mine = Task { await before?.value; return await work() }
        changes = Task { _ = await mine.value }
        return await mine.value
    }

    private func send(_ body: JSON, _ mine: Int) async -> Bool {
        // A new stream begins at the place that was asked for, so a move that still waits is not needed.
        let taken = moves != nil && (body["audio"].int != nil || body.fields?["quality"] != nil)
        if taken { moves?.cancel(); (moves, steppedFrom) = (nil, nil) }
        let place = taken ? moving ?? position : position, before = descriptor, wished = wishes
        do {
            let made = try await client.track(id, body.with("time", .number(place)))
            guard mine == turn, !closed else { return true }
            if made["url"] == before["url"], made["engine"] == before["engine"] {
                if taken, wished == wishes { seek(place) }
                // Only a subtitle changed; the picture goes on.
                // The sound of a file is chosen in the player, and the server does not know of it.
                descriptor = isStream ? made : made.with("audioTrack", .number(Double(sound)))
                if made["subtitleIds"].isObject { addonIds = made["subtitleIds"] }
                written = (place, -.infinity)
                readSubtitles()
            } else {
                apply(made, at: place, wished: wished)
            }
            return true
        } catch {
            if mine == turn {
                say(texts("player_track_kept"))
                if taken, wished == wishes { seek(place) }
            }
            return false
        }
    }

    // What did they say?

    /// A short move back shows subtitles until the film is where it was.
    private struct Repeat { let until: Double; var reached = false }

    private func repeats(from: Double, to: Double) {
        guard to < from else { return }
        let until = again?.until ?? from
        guard preferences.repeatsWithSubtitles, subtitle == .off, until - to <= 30, let track = spoken else { return again = nil }
        again = Repeat(until: until)
        guard spare.id != track["subtitleId"].text else { return }
        let id = track["subtitleId"].words
        spare = (id, Cues())
        Task { if let text = try? await client.subtitle(addonIds[id].text ?? id, language: track["lang"].string), spare.id == id { spare.cues = Cues(text) } }
    }

    /// Subtitles of an addon in the languages of the account, or in the one that is heard.
    private var spoken: JSON? {
        let heard = Words.code(heard)
        return (preferences.subtitleLanguages + [heard].compactMap { $0 }).lazy.compactMap { code in self.addonTracks.first { Words.code($0["lang"].text) == code } }.first
    }

    private func repeated() -> String? {
        guard let now = again else { return nil }
        if position < now.until {
            again?.reached = true
            let fit = timings["\(spare.id ?? "")|\(sound)"] ?? .none
            return spare.cues.at((position - delay - fit.shift) / fit.stretch)
        }
        if now.reached { again = nil }
        return nil
    }

    private func readSubtitles() {
        reading?.cancel()
        (subtitleFailed, timing, rereading, isRead) = (false, .none, false, false)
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
                    if Task.isCancelled { return }
                    cues = Cues(text)
                    isRead = true
                    measure(id)
                } catch {
                    if !Task.isCancelled { subtitleFailed = true }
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
                        written.to = found.complete ? .infinity : found.coverage
                        if found.complete { return isRead = true }
                    }
                    try? await Task.sleep(for: .seconds(2))
                }
            }
        }
    }
}

// What the time line of a party asks and does.
extension PlayerModel {
    /// Seconds of the film on screen, to the frame.
    var place: Double { moving ?? engine.place.map { $0 + streamStart } ?? position }
    var isBusy: Bool { starting || parked || closed || !descriptor.isObject || moves != nil || moving != nil }
    var isReady: Bool { engine.isReady }
    var isOver: Bool { hasEnded }
    /// The player reads the original itself.
    var isDirect: Bool { descriptor["mode"].string == "direct" || isOnline }
    /// Encrypted, straight from its service: the server never converts it.
    public var isOnline: Bool { descriptor["mode"].string == Online.kind }
    var playsAtOne: Bool { engine.realSpeed == 1 }
    var hasNext: Bool { ownNext != nil }

    func drive(_ on: Bool) { on ? go() : stand() }
    func drive(to place: Double) {
        steppedFrom = nil
        go(to: place, after: movesOnServer ? 0.01 : 0)
    }
    func drive(rate: Double) { engine.setSpeed(rate) }

    func partyBegan() {
        if sleep != .off { set(sleep: .off) }
        (slept, held) = (false, false)
        engine.setSpeed(1)
    }
    func partyEnded() { engine.setSpeed(ownSpeed) }

    /// What the viewer may go on to can change while the film stands at its end.
    func partyChanged() {
        let ahead = [next != nil, seat?.waitsForHost == true]
        if offersNext, next == nil { offersNext = false }
        // Somebody moved the film on, so somebody watches.
        if asksStillWatching, seat?.party?.line.state == .playing { asksStillWatching = false }
        defer { aheadBefore = ahead }
        if hasEnded, !advancing, trouble == nil, ahead != aheadBefore { atEnd() }
    }
}

extension PlayerModel {
    /// The film as a phone draws it.
    var live: LiveState {
        var said = LiveState(livePhase, [order.name, order.line].joinedBy(" · "), poster: order.poster)
        (said.position, said.duration, said.moving, said.speed, said.next) = (onScreen, duration, moves != nil, speed, next?.line)
        said.audio = descriptor["audioTracks"].items.enumerated().map { index, one in
            let shape = one["channels"].int.flatMap { [1: "mono", 2: "stereo", 6: "5.1", 8: "7.1"][$0] ?? ($0 > 0 ? "\($0)ch" : nil) }
            return .init(String(index), [language(one["language"].string), one["title"].text ?? "", shape ?? ""].joinedBy(" · "))
        }
        said.audioTrack = said.audio.indices.contains(sound) ? String(sound) : nil
        said.subtitles = subtitles.compactMap { track in Self.liveId(track.id).map { .init($0, track.label) } }
        said.subtitleTrack = Self.liveId(subtitle)
        return said
    }

    private var livePhase: LivePhase {
        if trouble != nil { return .failed }
        if !descriptor.isObject { return .opening }
        if advancing || starting { return .buffering }
        // The countdown or the question before the next episode: the play goes on after it.
        if hasEnded { return next == nil ? .ended : .paused }
        if !isMeantToPlay { return .paused }
        return loading || moves != nil || !playing ? .buffering : .playing
    }

    private static func liveId(_ track: Track.Kind) -> String? {
        switch track {
        case .embedded(let index): "e\(index)"
        case .addon(let id): "a" + id
        case .off, .sound: nil
        }
    }

    /// Does what a phone asks for; false when it cannot be done now. Another source is up to the page.
    func run(live action: LiveAction) -> Bool {
        if action == .stop { leave(); return true }
        guard descriptor.isObject, trouble == nil, !closed else { return false }
        touched()
        switch action {
        case .pause: pause()
        case .resume: if hasEnded, next != nil, !asksStillWatching { takeNext() } else if !isMeantToPlay || seat?.isApart == true { resume() }
        case .next:
            guard next != nil, !advancing else { return false }
            takeNext()
        case .seek(let to): step(by: to - onScreen)
        case .skip(let by): step(by: by)
        case .audio(let track):
            guard let index = Int(track), descriptor["audioTracks"].items.indices.contains(index) else { return false }
            if index != sound { Task { await choose(.sound(index)) } }
        case .subtitle(let wanted):
            guard let track = wanted == nil ? .off : subtitles.first(where: { Self.liveId($0.id) == wanted })?.id else { return false }
            if track != subtitle { Task { await choose(track) } }
        case .stop, .source: return false
        }
        return true
    }
}
