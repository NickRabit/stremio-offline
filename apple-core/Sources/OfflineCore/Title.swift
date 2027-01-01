import Foundation
import Observation

/// One film to play, from which source and where to begin.
@MainActor
public struct PlayOrder {
    public let source: Source
    /// Seconds from the beginning.
    public private(set) var start: Double
    public let name: String
    /// "S01E02 · Name" for an episode.
    public let line: String
    public let poster: String?
    public let key: String
    public let kind: String
    /// The id subtitles of addons are asked with; nothing for a title no catalogue knows.
    public let videoId: String?
    public let keeper: PlayKeeper
    public let episode: Episode?
    /// Languages the film starts with instead of those of the account.
    public private(set) var tracks: [String: JSON] = [:]

    init(source: Source, start: Double, name: String, line: String, poster: String?, key: String, kind: String, videoId: String?, keeper: PlayKeeper, episode: Episode?) {
        (self.source, self.start, self.name, self.line, self.poster, self.key, self.kind, self.videoId, self.keeper, self.episode) = (source, start, name, line, poster, key, kind, videoId, keeper, episode)
    }

    /// A play somebody else has chosen everything for. No catalogue subtitles are asked for it.
    public init(source: Source, start: Double, name: String, line: String, poster: String?, keeper: PlayKeeper, tracks: [String: JSON]) {
        (self.source, self.start, self.name, self.line, self.poster, self.keeper) = (source, start, name, line, poster, keeper)
        (key, kind, videoId, episode, self.tracks) = ("", "", nil, nil, tracks)
    }

    /// The same play from another place and with other languages; nothing leaves the place as it is.
    func with(start: Double?, tracks: [String: JSON]) -> PlayOrder {
        var other = self
        (other.start, other.tracks) = (start ?? self.start, tracks)
        return other
    }

    /// The same play under a new id of its source.
    public func with(_ source: Source) -> PlayOrder {
        PlayOrder(source: source, start: start, name: name, line: line, poster: poster, key: key, kind: kind, videoId: videoId, keeper: keeper, episode: episode).with(start: nil, tracks: tracks)
    }
}

/// A play a phone or a party asked for.
public struct Asked: Equatable, Sendable {
    /// Names the play for whoever asked.
    public let play: String
    /// The stable key of the version to play, when it is among the sources here.
    public let source: String?
    /// The place comes with it, so the stored one does not matter.
    public let placed: Bool
    public init(play: String, source: String?, placed: Bool) { (self.play, self.source, self.placed) = (play, source, placed) }
}

/// The page of one title, wherever it came from.
@MainActor @Observable
public final class TitleModel {
    public enum Phase: Equatable { case loading, ready, failed(String) }
    public enum Playing: Equatable { case idle, waiting }

    public private(set) var phase = Phase.loading
    public private(set) var meta: JSON = .null
    public private(set) var series = Series(.null)
    public private(set) var watched = Watched()
    public private(set) var extras = Extras()
    public private(set) var filmSeries: JSON = .null
    public private(set) var extrasLoaded = false
    public let extraRows: ExtraRowsModel
    /// The season on screen.
    public private(set) var season: Int?
    /// The episode Play is about.
    public private(set) var episode: Episode?
    public private(set) var position: JSON = .null
    public private(set) var positions: [JSON] = []
    public private(set) var ratings: [Episode: Double] = [:]
    /// Nothing while nobody knows.
    public private(set) var starred: Bool?
    public private(set) var notice: String?
    /// The notice is good news.
    public private(set) var isGood = false
    // The square buttons
    public internal(set) var status: StatusModel?
    /// The follow of the series: nothing while nobody knows, `null` when it is not followed.
    var follow: JSON?
    /// The source that has just gone to the queue.
    var queued: String?
    /// A queue request for the title is still on its way.
    public internal(set) var queueBusy = false
    /// The side panel that is open.
    public var choices: (any ChoiceModel)?
    public private(set) var play = Playing.idle

    // Sources
    public private(set) var raws: [JSON] = [] { didSet { arranged = [:] } }
    /// Arranging reads every word of every source, and one drawing of the page asks for them many times.
    @ObservationIgnored private var arranged: [Arrangement: [Source]] = [:]
    private struct Arrangement: Hashable { let order: Order, language: String?, torrents: Bool }
    public private(set) var asking = false
    public private(set) var sourcesFailed = false
    /// The media servers themselves could not be read.
    public private(set) var serversFailed = false
    /// The server did not answer for the title, or for its sources.
    private var titleAway = false
    private var sourcesAway = false
    /// Where the film stopped could not be read, which is not the same as nowhere: playing from the start would write over it.
    private var placeUnread = false
    /// Versions whose own server did not say where they were left.
    private var unreadVersions: Set<ServerItem> = []
    private var placeAway = false
    /// The person was told, so the next press plays from the start.
    private var saidUnread = false
    public private(set) var profiles: [JSON] = []
    public private(set) var order = Order.largest
    public private(set) var filter = SourceFilter()
    /// What the person chose; nothing leaves the choice to the rule.
    private var chosenId: String?
    /// Media servers that could not say what they have.
    public private(set) var silent: [String] = []
    /// The addon source the person chose for this play; the next episode stays with it.
    private var picked: Source?
    /// The stored position of the episode is still being read.
    private var readingPosition = false
    private var reads = 0
    /// Where the media servers say that their versions were left; null is nowhere.
    private var places: [ServerItem: JSON] = [:]
    private var readingVersion: ServerItem?
    /// Grows when another episode is chosen.
    private var picks = 0
    /// The last player storing where it stopped, and how many returns from one still wait for that.
    private var closing: Task<Void, Never>?
    private var returning = 0
    private var pressed = Date.distantPast
    /// The order at home, when the one for away is in force and nobody chose another.
    private var homeOrder: Order?
    /// Opens the panel, because every source breaks the rule.
    public var panelOpen = false
    /// Called when a play may begin.
    @ObservationIgnored public var begin: (PlayOrder) -> Void = { _ in }
    /// Called when a play that waited has nothing to begin with; the page says why. False when the person cannot help it by choosing.
    @ObservationIgnored public var refused: (_ possible: Bool) -> Void = { _ in }
    private var request: Asked?
    /// The episode the request was for.
    private var requested: Episode?
    /// The play somebody asked for from elsewhere, as long as Play is about it.
    public var asked: Asked? { phase == .ready && episode != requested ? nil : request }

    public let texts: Texts
    public let account: Account
    public let preferences: Preferences
    let client: Client
    private let way: Way
    private let card: Card?
    private(set) var backend: (any TitleBackend)?
    private var searches: [String: SourceSearch] = [:]
    private var ratedSeasons = Set<Int>()
    private var beginning = false
    private var waiting: Task<Void, Never>?
    private var autoplay: Bool
    /// Only the version it was opened from counts, not the catalogue.
    private let own: Bool
    private let now: @Sendable () -> Date

    public init(_ client: Client, _ way: Way, card: Card? = nil, account: Account, preferences: Preferences, _ texts: Texts, autoplay: Bool = false, own: Bool = false, asked: Asked? = nil, now: @escaping @Sendable () -> Date = { Date() }) {
        (self.client, self.way, self.card, self.account, self.preferences, self.texts, self.autoplay, self.own, self.request, self.now) = (client, way, card, account, preferences, texts, autoplay || asked != nil, own, asked, now)
        extraRows = ExtraRowsModel(client, texts)
    }

    // What the page says

    public var name: String { meta["name"].text ?? card?.name ?? "" }
    public var isSeries: Bool { backend?.title.isSeries ?? false }
    public var backdrop: String? { meta["background"].text ?? meta["poster"].text ?? card?.wide }
    public var poster: String? { meta["poster"].text ?? card?.poster }
    public var facts: String { Labels.facts(meta, texts, known: card?.year ?? "", rated: extras.raw["ratings"]["imdb"].words.isEmpty && meta["imdbRating"].words.isEmpty) }
    public var pills: [Extras.Pill] { extras.pills(imdb: meta["imdbRating"].words, texts) }
    public var titleLanguage: String? { Words.titleLanguage(meta["language"]) }
    public var canStar: Bool {
        let ownLibrary = backend is FileBackend || backend is LocalFolderBackend
        return backend.map { $0.canStar && (account.seesCatalogue || ownLibrary) } ?? false
    }
    public var episodes: [EpisodeInfo] { season.map(series.episodes) ?? [] }
    private var target: EpisodeInfo? { series[episode] }

    /// "S01E02 · Name" of the episode Play is about.
    public var episodeLine: String { target.map { [$0.at.code, $0.name].joinedBy(" · ") } ?? "" }

    /// Seconds and length of the position Play goes on from; nothing when it would start at the beginning.
    public var resume: (position: Double, duration: Double)? {
        guard let at = known["position"].double, resumable(at, known["duration"].double ?? 0) else { return nil }
        return (at, known["duration"].double ?? 0)
    }
    /// There is a stored place to start over from, even when Play would not resume there.
    public var canStartOver: Bool { (known["position"].double ?? 0) > 0 }

    /// Whether there is anything to take back: a stored position or a mark.
    public var canForget: Bool { (known["position"].double ?? 0) > 0 || (episode.map { watched[$0] } ?? watched.all) }
    /// A film that is only marked goes back at once, without the question.
    public var forgetsSilently: Bool { (known["position"].double ?? 0) <= 0 }
    /// The stored position, when it belongs to the version Play is about.
    private var known: JSON { current.map(place(for:)) ?? position }
    /// The place of the title goes first, then the one a media server keeps for this version.
    private func place(for source: Source) -> JSON {
        let own = Sources.position(position, for: source)
        return own.isObject ? own : source.item.flatMap { places[$0] } ?? .null
    }

    public var inCatalogue: Bool { backend?.inCatalogue ?? false }
    /// Watched already and with nothing to go on from.
    public var canFinish: Bool { !(episode.map { watched[$0] } ?? watched.all) || resume != nil }

    /// How much of an episode was watched.
    public func progress(_ at: Episode) -> Double? {
        guard let backend else { return nil }
        let key = backend.key(at), known = positions.first { $0["key"].string == key }
        guard let known, let position = known["position"].double, let length = known["duration"].double, length > 0, position > 0 else { return nil }
        return min(1, position / length)
    }

    // Loading

    /// The server is away, and what it did not say is worth asking for again.
    public var away: Bool { titleAway || placeAway || sourcesAway && chosen == nil }
    /// Everything was read.
    public var isWhole: Bool { phase == .ready && !titleAway && !placeUnread && unreadVersions.isEmpty && !sourcesAway && !asking }

    /// The server is back. What the person chose meanwhile stays.
    public func again() async {
        if titleAway { return await load() }
        if placeUnread { readPlace() } else if !unreadVersions.isEmpty {
            unreadVersions = []
            readVersion()
        }
        if sourcesAway, chosen == nil { retrySources() }
    }

    public func load() async {
        // A film that its card was enough for stays on screen.
        if phase != .ready { phase = .loading }
        var isAway = false
        do {
            var opened: Opened?
            do {
                opened = try await Titles.open(client, way, card: card, own: own)
                guard let opened else { throw ApiError(404, "missing") }
                meta = try await opened.backend.meta()
            } catch let error as ApiError where !own && !error.signedOut && error.status != 0 {
                // The catalogue cannot answer for the title; the version it was opened from still can.
                guard let own = try await Titles.open(client, way, card: card, own: true) else { throw error }
                opened = own
                meta = try await own.backend.meta()
            } catch let error as ApiError where !error.signedOut && opened?.backend.title.isSeries == false && !(card?.name ?? "").isEmpty {
                // The card says enough to play the film.
                isAway = error.isAway
            }
            guard let opened else { return }
            // Said only now: until the answer comes the title is still not read.
            titleAway = isAway
            backend = opened.backend
            try await arrive(opened)
        } catch is CancellationError {
        } catch {
            titleAway = (error as? ApiError)?.isAway == true
            phase = .failed(card.map(\.name).flatMap { $0.isEmpty ? nil : texts("media_server_group_failed", $0) } ?? texts("tv_load_error"))
        }
    }

    private func arrive(_ opened: Opened) async throws {
        let backend = opened.backend
        series = backend.title.isSeries ? Series(meta) : Series(.null)
        let mine = reads
        async let ordering: Void = readOrder()
        async let seen = quiet { try await backend.watched() }
        async let known = quiet { try await backend.positions(opened.wanted?.season ?? opened.season) }
        let (marks, places) = (try await seen, try await known)
        // A mark made while a film on screen is read again is newer than these answers.
        if mine == reads { (watched, positions) = (marks ?? watched, places ?? positions) }
        if backend.title.isSeries {
            episode = opened.wanted == nil && opened.season != nil ? series.next(in: opened.season!, watched) : series.nextUp(watched, positions: positions, id: backend.title.id, wanted: opened.wanted, asked: card?.updated)
            season = episode?.season ?? series.seasons.first
            requested = episode
        }
        if mine == reads { try await take(placeOf: episode, mine) }
        phase = .ready
        Task { await readAround() }
        await ordering
        search()
        if autoplay { autoplay = false; start() }
    }

    /// An answer that something newer has overtaken changes nothing.
    private func take(placeOf at: Episode?, _ mine: Int) async throws {
        guard let backend else { return }
        do {
            let known = try await backend.position(at)
            if mine == reads {
                (position, placeUnread, placeAway, saidUnread, places, unreadVersions) = (known, false, false, false, [:], [])
                readVersion()
            }
        } catch let error as ApiError {
            if error.signedOut { throw error }
            if mine == reads { (placeUnread, placeAway) = (error.status != 404, error.isAway) }
        }
    }

    /// Reads the place of the version Play is about, when the title has none; says whether there is one to wait for.
    @discardableResult private func readVersion() -> Bool {
        guard let backend, backend.inCatalogue, !placeUnread, let source = current, let item = source.item, !item.library.isEmpty, !item.item.isEmpty,
              !Sources.position(position, for: source).isObject, places[item] == nil, !unreadVersions.contains(item) else { return false }
        guard readingVersion != item else { return true }
        readingVersion = item
        Task { [reads] in
            var place: JSON? = .null
            do { place = try await client.serverPlace(item) } catch { if (error as? ApiError)?.status != 404 { place = nil } }
            if readingVersion == item { readingVersion = nil }
            guard reads == self.reads else {
                if !readingPosition { readVersion() }
                return
            }
            if let place { places[item] = place } else { unreadVersions.insert(item) }
            proceed()
        }
        return true
    }

    private func readOrder() async {
        async let known = client.sourceProfiles()
        profiles = (try? await known) ?? []
        order = Order.effective(account: preferences.raw["streamSort"].string, accountAway: preferences.raw["streamSortAway"].string, device: client.device[.streamSort],
                                deviceAway: client.device[.streamSortAway], profiles: profiles.compactMap { $0["id"].text }, away: client.away)
        homeOrder = client.away ? Order.effective(account: preferences.raw["streamSort"].string, accountAway: nil, device: client.device[.streamSort], deviceAway: nil,
                                                  profiles: profiles.compactMap { $0["id"].text }, away: false) : nil
    }

    private func readAround() async {
        guard let backend else { return }
        async let star = backend.starred()
        async let actions: Void = readActions()
        if account.seesExtras {
            async let films = backend.filmSeries()
            if let found = try? await backend.extras() { extras = Extras(found) }
            extraRows.show(extras, source: backend.title)
            extrasLoaded = true
            filmSeries = (try? await films) ?? .null
            extraRows.show(filmSeries: filmSeries)
        } else {
            extrasLoaded = true
            extraRows.show(extras, source: backend.title)
        }
        if canStar { starred = try? await star }
        await actions
        await rate()
    }

    private func rate() async {
        guard let backend, let season, account.seesExtras, extras.raw.isObject, ratedSeasons.insert(season).inserted, let answer = try? await backend.seasonRatings(season) else { return }
        ratings.merge(EpisodeRatings.match(series.episodes(season), answer)) { $1 }
    }

    /// The app was away, and the title may have been played elsewhere meanwhile. Play waits for the place.
    public func returned() {
        guard phase == .ready else { return }
        readPlace()
        Task { await readMarks() }
    }

    /// Reads again what a play may have changed.
    public func refresh() async {
        await readPlaces()
        await readMarks()
    }

    private func readPlaces() async {
        guard let backend, phase == .ready else { return }
        let before = episode, mine = reads
        // Marks and bars outside the catalogue come from the answers to single questions, so these are asked first.
        let earlier = backend.inCatalogue ? [] : played.subtracting([episode])
        played = []
        for at in earlier { _ = try? await backend.position(at) }
        // The place of an episode chosen since then is on its way already.
        if !readingPosition, mine == reads { try? await take(placeOf: before, mine) }
    }

    /// Reads the place of the chosen episode; Play waits for it, and an answer asked for earlier no longer counts.
    private func readPlace() {
        guard backend != nil else { return }
        reads += 1
        readingPosition = true
        Task { [reads, closing, episode] in
            await closing?.value
            try? await take(placeOf: episode, reads)
            guard reads == self.reads else { return }
            readingPosition = false
            proceed()
        }
    }

    private func readMarks() async {
        guard let backend, phase == .ready else { return }
        if let seen = try? await backend.watched() { watched = seen }
        if let known = try? await backend.positions(season) { positions = known }
        await status?.load()
    }

    /// The player has closed. Play waits until it has stored where the film stopped.
    @discardableResult public func returned(after closing: Task<Void, Never>?) -> Task<Void, Never> {
        self.closing = closing
        returning += 1
        return Task { [picks] in await takeBack(picks) }
    }

    private func takeBack(_ mine: Int) async {
        let folder = backend as? LocalFolderBackend
        await closing?.value
        await readPlaces()
        if folder != nil { await readMarks() }
        returning -= 1
        // A folder of files goes on to what is not finished, or stays at its last episode.
        if mine == picks, let backend = folder, let at = episode, hasSeen(at) {
            let rest = series.regular.drop { $0.at != at }.dropFirst() + series.episodes(0)
            if let next = rest.first(where: { !hasSeen($0.at) })?.at ?? backend.entries.last?.at, next != at {
                pick(next)
                season = next.season
            }
        }
        proceed()
        if folder == nil { await readMarks() }
    }

    /// Finished, by a mark or by how far it was played where there are no marks.
    public func hasSeen(_ at: Episode) -> Bool { watched[at] || !watched.enabled && (progress(at) ?? 0) >= 0.94 }

    // Seasons and episodes

    public func show(season: Int) {
        guard season != self.season else { return }
        self.season = season
        Task {
            await rate()
            guard let backend, !backend.inCatalogue, let known = try? await backend.positions(season) else { return }
            let seen = try? await backend.watched()
            if self.season == season { (positions, watched) = (known, seen ?? watched) }
        }
    }

    /// Play is about this episode now. What was chosen for another one no longer counts.
    public func pick(_ at: Episode) {
        guard at != episode, let backend else { return }
        cancelPlay()
        (episode, chosenId, position, before, queued, readingPosition) = (at, nil, .null, nil, nil, true)
        filter = SourceFilter()
        search()
        picks += 1
        saidUnread = false
        readPlace()
    }

    // Sources

    /// Every source in the order in force, narrowed by the filters.
    public var sources: [Source] { filter.apply(everySource) }
    public var everySource: [Source] { arrange(filter.sort ?? order, torrents: torrents) }
    private func arrange(_ order: Order, torrents: Bool = false) -> [Source] {
        // Read before the stored answer, so that whoever asks still hears of new sources.
        let raws = raws, wanted = Arrangement(order: order, language: titleLanguage, torrents: torrents)
        if let known = arranged[wanted] { return known }
        let made = Sources.arrange(raws, order, titleLanguage: wanted.language, torrents: torrents)
        arranged[wanted] = made
        return made
    }
    /// The server can turn a torrent into a file of the library, so those who may save see them too.
    private var torrents: Bool { inCatalogue && account.savesToLibrary && preferences.raw["realDebridConfigured"].isTrue }
    public var notices: [String] { Sources.notices(raws) + Online.missing(raws).map { texts($0) } }
    public var rule: String? { (filter.sort ?? order).rule }
    public var menus: [SourceFilter.Menu] { filter.menus(everySource, order: order, profiles: profiles, texts) }

    /// The one the person chose, unless a filter has hidden it since.
    public var chosen: Source? { chosenId.flatMap { id in sources.first { $0.id == id } } }
    /// The one Play starts when nobody chooses.
    public var preferred: Source? {
        let all = everySource, shown = filter.apply(all).filter(\.plays)
        if let asked {
            if let named = asked.source, let found = all.first(where: { $0.plays && $0.stableKey == named }) { return found }
            if let own = Sources.from(origin, all.filter(\.plays)) { return own }
        }
        return Sources.choose(shown.isEmpty ? all.filter(\.plays) : shown, rule, position: position, origin: origin, before: before, language: before?.languages.first ?? preferences.raw["audioLanguage"].text ?? "en",
                              home: filter.sort == nil ? homeOrder.map { order in { Sources.pick(self.filter.apply(self.arrange(order)), order.rule) } } : nil)
    }
    /// What Play, From the beginning and the line under the buttons are about.
    public var current: Source? { chosen ?? preferred ?? (torrents && !everySource.contains(where: \.plays) ? sources.first : nil) }
    private var before: Source?
    /// The episodes played since they were read last.
    private var played: Set<Episode?> = []
    /// The origin is a version of the film, or of the episode the page was opened with.
    private var origin: Origin { backend?.origin ?? Origin() }

    private func search() {
        guard let backend, phase == .ready || phase == .loading else { return }
        let key = episode?.code ?? ""
        if let known = searches[key], known.usable(now: now()) { return take(known) }
        let made = SourceSearch(backend.sources(target, name: name), now: now()) { [weak self] search in
            guard let self, searches[key] === search, (episode?.code ?? "") == key else { return }
            take(search)
        }
        searches[key] = made
        take(made)
    }

    private func take(_ search: SourceSearch) {
        raws = search.raws
        asking = !search.done
        silent = search.silent
        sourcesAway = search.done && search.isAway
        sourcesFailed = search.done && everySource.isEmpty && (search.failure != nil || !silent.isEmpty)
        serversFailed = search.serversFailed
        if phase == .ready, !readingPosition { readVersion() }
        proceed()
    }

    public func retrySources() {
        searches[episode?.code ?? ""] = nil
        search()
    }

    public func filter(_ part: SourceFilter.Part, _ value: String) { filter.take(part, value) }

    /// OK on a source only chooses it; Play starts it.
    public func choose(_ source: Source) {
        if chosenId != source.id { saidUnread = false }
        chosenId = source.id
        panelOpen = false
        if !readingPosition { readVersion() }
    }

    // Playing

    /// Plays from where it was left, or from the beginning. Waits for the sources when it has to.
    public func start(beginning: Bool = false) {
        self.beginning = beginning
        (play, pressed) = (.waiting, now())
        if everySource.isEmpty, !asking { retrySources() }
        if placeUnread, !readingPosition { readPlace() }
        unreadVersions = []
        waiting?.cancel()
        waiting = Task { [weak self] in
            while !Task.isCancelled, let self, play == .waiting {
                proceed()
                try? await Task.sleep(for: .milliseconds(250))
            }
        }
        proceed()
    }

    public func cancelPlay() {
        waiting?.cancel()
        (waiting, play) = (nil, .idle)
    }

    private func proceed() {
        guard play == .waiting, !readingPosition, returning == 0, let backend, let search = searches[episode?.code ?? ""] else { return }
        let all = everySource
        guard chosen != nil || search.done || current != nil && now().timeIntervalSince(pressed) >= SourceSearch.patience else { return }
        if let source = current, !source.plays, chosen != nil || search.done {
            cancelPlay()
            refused(true)
            return say(texts("err_torrent_not_playable"))
        }
        guard let source = current, source.plays, let keeper = backend.keeper(episode, source) else {
            if search.done {
                cancelPlay()
                refused(Sources.needsChoice(all, current))
                if Sources.needsChoice(all, current) { panelOpen = true } else { say(texts(sourcesFailed ? "player_sources_failed" : "sources_none")) }
            }
            return
        }
        let placed = asked?.placed == true
        if !beginning, !placed, readVersion() { return }
        cancelPlay()
        if !placed, !beginning, placeUnread || source.item.map(unreadVersions.contains) == true, !saidUnread {
            saidUnread = true
            refused(true)
            return say(texts("media_server_state_error"))
        }
        played.insert(episode)
        picked = chosen ?? (before.map { $0.addonKey == source.addonKey } == true ? source : nil)
        let stored = place(for: source), at = stored["position"].double ?? 0
        begin(PlayOrder(source: source, start: !beginning && resumable(at, stored["duration"].double ?? 0) ? at : 0, name: name, line: episodeLine, poster: poster,
                        key: backend.key(episode, source), kind: backend.title.kind, videoId: subtitleId,
                        keeper: keeper, episode: episode))
        request = nil
    }

    /// The same film or episode from another source.
    public func order(_ source: Source, from start: Double) -> PlayOrder? {
        guard let backend, let keeper = backend.keeper(episode, source) else { return nil }
        return PlayOrder(source: source, start: start, name: name, line: episodeLine, poster: poster, key: backend.key(episode, source), kind: backend.title.kind,
                         videoId: subtitleId, keeper: keeper, episode: episode)
    }

    /// What the server can be asked to name for others who watch along, the best name first.
    public func titles(of order: PlayOrder) -> [LiveTitle] {
        guard let backend else { return [] }
        return [backend.inCatalogue ? .title(TitleRef(backend.title.kind, backend.title.id), order.episode) : nil, order.source.path.map { .file($0) },
                order.source.item.map { .remote(library: $0.library, item: $0.item) }].compactMap { $0 }
    }

    /// The player plays this one now.
    public func took(_ source: Source) { (chosenId, picked) = (source.id, source) }

    /// The source that plays, asked for again: under an id the server knows, or one like it once whoever offered it no longer does.
    public func renewed(_ gone: PlayOrder, _ heard: String?, last: Bool) async -> PlayOrder? {
        let key = episode?.code ?? ""
        retrySources()
        guard let search = searches[key] else { return nil }
        func found() -> [Source] { Sources.arrange(search.raws, order, titleLanguage: titleLanguage) }
        while !search.done, !found().contains(where: gone.source.isSame) { try? await Task.sleep(for: .milliseconds(100)) }
        guard key == episode?.code ?? "" else { return nil }
        let fresh = found()
        if let same = fresh.first(where: gone.source.isSame) { return gone.with(same) }
        guard last || gone.source.isMissed(in: fresh), let other = gone.source.similar(in: fresh, heard: heard) else { return nil }
        took(other)
        return self.order(other, from: gone.start)
    }

    private var subtitleId: String? {
        guard let backend, backend.inCatalogue else { return nil }
        return target?.videoId ?? episode.map { "\(backend.title.id):\($0.season):\($0.number)" } ?? backend.title.id
    }

    /// The episode after the one that is playing.
    public var next: EpisodeInfo? { episode.flatMap { series.after($0) }.flatMap { series[$0] } }

    /// Goes on to the next episode, with the addon the person chose if there was one.
    public func goOn() {
        guard let next else { return }
        let chosen = picked?.kind == .addon ? picked : nil
        pick(next.at)
        (before, season) = (chosen, next.at.season)
        Task { await rate() }
        start(beginning: false)
    }

    // Marks

    public func say(_ text: String?, good: Bool = false) { (notice, isGood) = (text, good) }

    public func toggleStar() async {
        guard let backend, let was = starred else { return }
        starred = !was
        do {
            try await backend.star(!was, name: name, poster: poster)
            // A starred title counts as planned.
            await status?.load()
        } catch {
            starred = was
            say(texts("tv_err_generic"))
        }
    }

    public func finish() async {
        let (at, source) = (episode, current)
        await change { try await $0.finish(at, source, name: self.name, poster: self.poster) }
    }
    public func forget() async {
        let (at, source) = (episode, current)
        await change { try await $0.forget(at, source, also: self.isSeries ? [] : self.card?.forgetKeys ?? []) }
    }

    /// Marks one episode, or a whole season.
    public func mark(_ seen: Bool, _ at: Episode?, season: Int? = nil) async {
        await change { self.watched = try await $0.mark(seen, at, season: season) }
    }

    public func mark(upTo at: Episode) async { await change { _ in self.watched = Watched(try await self.client.mark(self.backend!.title, watched: true, season: at.season, episode: at.number, upTo: true)) } }

    private func change(_ work: (any TitleBackend) async throws -> Void) async {
        guard let backend else { return }
        // What the player still stores would take the change back.
        await closing?.value
        do {
            try await work(backend)
            say(nil)
            // A place that was read before the change is an old one.
            if readingPosition { readPlace() } else { reads += 1 }
            await refresh()
        } catch {
            say(texts("episodes_mark_failed"))
        }
    }
}
