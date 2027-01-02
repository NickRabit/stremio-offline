import Foundation
import Observation
import OfflineCore

/// Carries whole files from the server. The app gives one that goes on while it sleeps.
@MainActor public protocol PocketCarrier: AnyObject {
    var told: ((_ id: String, _ news: PocketNews) -> Void)? { get set }
    func carry(_ id: String, _ request: URLRequest, resume: Bool)
    func stop(_ id: String)
    /// What was on its way when the app started again, and whether it may come over mobile data. One transfer for a title.
    func carried() async -> [String: Bool]
}

public enum PocketNews: Sendable {
    case received(Int, of: Int?)
    /// The file lies at the address until the call returns.
    case arrived(URL, status: Int, length: Int?)
    case failed(offline: Bool, resuming: Bool)
}

/// One comparison with the server, and whether every question of it was answered.
@MainActor private final class Comparison {
    @TaskLocal static var current: Comparison?
    var isWhole = true
}

/// Puts films into this device: finds out what goes with them, has the file carried over and checks it before saying it is ready.
@MainActor @Observable public final class PocketKeeper {
    public private(set) var titles: [PocketTitle]
    /// The shows whose next episodes come by themselves, in the order they were turned on.
    public private(set) var rules: [PocketRule]
    /// The lists whose titles come by themselves.
    public private(set) var lists: [PocketList]
    public private(set) var trip: PocketTrip?
    /// The day this build stops opening, `always` for one that does not, nothing when that is not known.
    @ObservationIgnored public var opensUntil: String?
    /// Bytes that came so far, by title.
    public private(set) var received: [String: Int] = [:]
    /// Whether films may come over mobile data, which many people pay for by the gigabyte.
    public private(set) var mobileAllowed: Bool
    /// Whether the display should stay on while a film comes.
    public private(set) var staysLit: Bool
    /// When everything was last compared with the server.
    public private(set) var synced: JSON
    /// When something came last, or was handed over.
    @ObservationIgnored private(set) var cameAt = Date.distantPast
    /// Whether the device has nothing better than mobile data now.
    public private(set) var onMobile = false
    @ObservationIgnored public let store: PocketStore
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let carrier: PocketCarrier
    @ObservationIgnored private let look: (URL) async -> PocketLook?
    @ObservationIgnored private let room: () -> Int
    @ObservationIgnored private let now: () -> Date
    @ObservationIgnored private var active: Set<String> = []
    @ObservationIgnored private var pumping = false
    @ObservationIgnored private var pumpAgain = false
    @ObservationIgnored private var looking: Set<String> = []
    @ObservationIgnored private var later: Task<Void, Never>?
    @ObservationIgnored private var recent: [String: Data] = [:]
    @ObservationIgnored private(set) var completedComparisons = 0
    @ObservationIgnored private var meeting: Task<Bool, Never>?
    @ObservationIgnored private var sending: Task<Void, Never>?
    @ObservationIgnored private var tending: Task<Void, Never>?
    @ObservationIgnored private var tended: Date?
    @ObservationIgnored private var tendAgain = false
    /// The session the server said is this account's. None at the start, since nobody has said it yet.
    @ObservationIgnored private var turn = Int.min
    private(set) var retired = false
    /// Hears when there is something the app should not be put to sleep in the middle of.
    @ObservationIgnored public var working: ((Bool) -> Void)?
    @ObservationIgnored private var measured: (room: Int, at: Date)?
    @ObservationIgnored private var work = 0 {
        didSet { if (oldValue == 0) != (work == 0) { working?(work > 0) } }
    }
    @ObservationIgnored private var waking = 0
    /// How many seconds a film that arrived waits for the place the server knows.
    @ObservationIgnored var placePatience = 5.0
    @ObservationIgnored var strandedStep = Duration.seconds(5)
    @ObservationIgnored private var stranded: Task<Void, Never>?

    /// How long the display stays on when nothing comes. A conversion takes a while to start.
    static let litFor: TimeInterval = 2 * 60
    /// Left free for the system and the person's own things.
    public static let spare = 1 << 30
    private static let handedLimit = 30
    /// How long a watched episode stays, in case it only ran to its end while somebody slept.
    static let seenStays: TimeInterval = 24 * 60 * 60
    /// How long an episode nothing was found for is left alone.
    static let failedRests: TimeInterval = 6 * 60 * 60
    /// The longest rest of one that fails again and again, and of a file this device cannot play: every try carries it whole.
    static let longestRest: TimeInterval = 7 * 24 * 60 * 60
    /// The same for one that did not fit.
    static let fullRests: TimeInterval = 60 * 60
    /// How long the server is not asked again what comes next, unless something was watched here.
    static let tendRests: TimeInterval = 10 * 60
    /// How many seconds a file may miss without a second look.
    private static let slack = 20.0
    /// How many people of a title are kept.
    private static let faces = 14
    /// How long to wait before a server that did not answer is asked again.
    static let pause = Duration.seconds(30)
    /// How many steps a transfer from another address may stand still.
    private static let strandedSteps = 24
    /// A conversion that starts over is silent until it gets back to where it broke, for which the carrier gives it 15 minutes.
    private static let strandedConversion = 180
    /// Posters of catalogues come from their own addresses and must not stay in a cache of the system.
    private static let pictures: URLSession = {
        let settings = URLSessionConfiguration.ephemeral
        settings.urlCache = nil
        settings.timeoutIntervalForRequest = 40
        return URLSession(configuration: settings)
    }()

    public init(_ client: Client, _ store: PocketStore, carrier: PocketCarrier, look: @escaping (URL) async -> PocketLook?,
                room: @escaping () -> Int, now: @escaping () -> Date = { Date() }) {
        (self.client, self.store, self.carrier, self.look, self.room, self.now) = (client, store, carrier, look, room, now)
        mobileAllowed = store.read("mobile").isTrue
        staysLit = store.read("lit").isTrue
        synced = store.read("synced")["at"]
        titles = store.titles
        rules = store.read("rules").items.compactMap(PocketRule.init)
        lists = store.read("lists").items.compactMap(PocketList.init)
        trip = PocketTrip(store.read("trip"))
        carrier.told = { [weak self] id, news in self?.heard(id, news) }
    }

    /// What the web's Downloads page lists.
    public var listed: JSON {
        .array(titles.map { title in
            var row: [String: JSON] = [
                "id": .string(title.id), "path": .string(title.path), "name": .string(title.name), "state": .string(title.state.rawValue),
                "reason": title.reason.map(JSON.string) ?? .null, "received": .number(Double(received[title.id] ?? 0)),
            ]
            if title.size > 0 { row["size"] = .number(Double(title.size)) }
            if title.rule != nil { row["byItself"] = true }
            if store.plays(title) { row["playableSeconds"] = .number(max(0, title["duration"].double ?? 0)) }
            if title.isReady, isSeen(title) { row["watched"] = true }
            if let show = showName(title) { row["show"] = .string(show) }
            if let folder = title.shelfFolder { row["folder"] = .string(folder) }
            if let season = title.season { row["season"] = .number(Double(season)) }
            if let episode = title.episode { row["episode"] = .number(Double(episode)) }
            if let type = title["titleType"].text ?? title.subject?.type { row["titleType"] = .string(type) }
            if let id = title["titleId"].text ?? title.subject?.id { row["titleId"] = .string(id) }
            if let library = title["wish"]["remote"]["libraryId"].text, let item = title["wish"]["remote"]["itemId"].text {
                row["remote"] = .string("\(library)/\(item)")
                if let show = title["wish"]["remote"]["seriesId"].text { row["remoteShow"] = .string("\(library)/\(show)") }
            }
            return .object(row)
        })
    }

    /// The system takes its time to answer, and the web is told twice a second.
    private func roomSeen() -> Int {
        if let measured, abs(measured.at.timeIntervalSince(now())) < 10 { return measured.room }
        let found = (room: room(), at: now())
        measured = found
        return found.room
    }

    /// The shows the web says are kept by themselves.
    public var followed: JSON {
        .array(rules.filter { $0.offAt == nil }.map {
            let show: JSON = ["id": .string($0.id), "title": $0.record["title"], "count": .number(Double($0.count)), "profile": $0.record["profile"]]
            return $0.list == nil ? show : show.with("list", $0.record["from"])
        })
    }

    /// The lists the web says are kept by themselves.
    public var keptLists: JSON {
        .array(lists.map { ["id": .string($0.id), "title": $0.record["title"], "count": $0.record["count"], "profile": $0.record["profile"]] })
    }

    /// The trip as the web shows it, nothing when there is none.
    public var tripTold: JSON {
        guard let trip, trip.ending == nil else { return .null }
        let rows = trip.items.map { item in
            let title = held(item, in: titles), ready = title.map { store.plays($0) } ?? false
            let state = title.map { $0.isReady && !ready ? PocketTitle.State.failed : $0.state } ?? .waiting
            var row = item.row.with("request", .null).with("ids", .null).with("path", .null).with("state", .string(state.rawValue))
            guard let title else { return row }
            row = row.with("download", .string(title.id)).with("file", .string(title.path)).with("own", .bool(title.rule?.id == PocketTrip.owner))
            if title.size > 0 { row = row.with("size", .number(Double(title.size))) }
            if state == .failed { row = row.with("reason", .string(title.reason ?? "err.downloadIncomplete")) }
            return row
        }
        return ["bytes": trip.record["bytes"], "until": trip.record["until"], "opensUntil": opensUntil.map(JSON.string) ?? .null, "items": .array(rows)]
    }

    /// What the web says about the network under that list.
    public var network: JSON {
        // In steps, or it would change with every piece that comes.
        let step = 100_000_000, free = max(0, roomSeen() - Self.spare) / step * step
        return ["mobileAllowed": .bool(mobileAllowed), "onMobile": .bool(onMobile), "free": .number(Double(free)),
                "staysLit": .bool(staysLit), "synced": synced]
    }

    public func allowMobile(_ allowed: Bool) {
        guard allowed != mobileAllowed else { return }
        mobileAllowed = allowed
        store.write("mobile", .bool(allowed))
        settle()
    }

    public func stayLit(_ wanted: Bool) {
        guard wanted != staysLit else { return }
        staysLit = wanted
        store.write("lit", .bool(wanted))
    }

    /// Only while something really comes, or a server that went away would keep the display on all night.
    public var lightsDisplay: Bool {
        staysLit && !retired && titles.contains { $0.state == .loading } && now().timeIntervalSince(cameAt) < Self.litFor
    }

    public func moved(onMobile now: Bool) {
        guard now != onMobile else { return }
        onMobile = now
        settle()
    }

    /// A transfer keeps the permission it started with, so one that has to change it starts anew. A permission taken
    /// back counts on Wi-Fi too: the system goes on carrying while the app sleeps and the person leaves the house.
    private func settle() {
        let wrong = titles.filter { title in
            guard title.state == .loading, active.contains(title.id) else { return false }
            return title["mobile"].isTrue ? !mobileAllowed : mobileAllowed && onMobile
        }
        startAnew(wrong)
    }

    /// On their way from another address of the server.
    private var strange: [PocketTitle] {
        titles.filter { title in
            title.state == .loading && active.contains(title.id) && title["from"].text.map { $0 != client.address.base } ?? false
        }
    }

    /// A transfer that began at another address of the server waits for that one, and it may not be reachable from here.
    /// When nothing comes and this address answers, the film is asked for again here. Only the time the app runs counts:
    /// what came while it slept is told after it wakes.
    private func watchStranded() {
        guard stranded == nil, !strange.isEmpty else { return }
        stranded = Task { [weak self] in
            var still: [String: Int] = [:], came: [String: Int] = [:]
            while let step = self?.strandedStep {
                try? await Task.sleep(for: step)
                guard !Task.isCancelled, let self, !self.retired else { return }
                let strange = self.strange
                guard !strange.isEmpty else {
                    self.stranded = nil
                    return
                }
                for title in strange {
                    still[title.id] = self.received[title.id] == came[title.id] ? (still[title.id] ?? 0) + 1 : 0
                    came[title.id] = self.received[title.id]
                }
                let stuck = Set(strange.filter { title in
                    still[title.id] ?? 0 >= (title["converted"].isTrue ? Self.strandedConversion : Self.strandedSteps)
                }.map(\.id))
                guard !stuck.isEmpty, !self.onMobile || self.mobileAllowed else { continue }
                // With nobody here either, the part that came is worth more than another beginning.
                guard (try? await self.ask("/api/auth/me")) != nil else {
                    for id in stuck { still[id] = 0 }
                    continue
                }
                guard !Task.isCancelled, !self.retired else { return }
                self.startAnew(self.strange.filter { stuck.contains($0.id) && self.received[$0.id] == came[$0.id] })
            }
        }
    }

    private func startAnew(_ wrong: [PocketTitle]) {
        guard !wrong.isEmpty else { return }
        for title in wrong {
            carrier.stop(title.id)
            active.remove(title.id)
            received[title.id] = nil
        }
        store.put(wrong.map { title in
            var again = title
            again.state = .waiting
            return again
        })
        titles = store.titles
        schedulePump()
    }

    public func title(at path: String) -> PocketTitle? { titles.first { $0.path == path } }

    // MARK: Shows kept by themselves

    /// Keeps the next episodes of a show here from now on, or changes how many.
    public func follow(_ asked: JSON) {
        guard let id = asked["id"].text else { return }
        let known = rules.firstIndex { $0.ids.contains(id) }
        // Asked for anew, so what was once taken out is wanted again.
        guard let rule = PocketRule(["refused", "from", "offAt"].reduce(asked) { $0.with($1, .null) }) else { return }
        if let known {
            let before = rules[known].id
            rules[known] = rule
            if before != id {
                store.put(store.titles.filter { $0.rule?.id == before }.map { title in
                    var title = title
                    title["rule"] = title["rule"].with("id", .string(id))
                    return title
                })
                titles = store.titles
            }
        } else {
            rules.append(rule)
        }
        saveRules()
        tendNow()
    }

    private func tendNow() {
        (tended, tendAgain) = (nil, tending != nil)
        Task { [weak self] in await self?.tend() }
    }

    /// Keeps what a list holds here from now on, or changes how.
    public func keepList(_ asked: JSON) {
        let known = lists.firstIndex { $0.id == asked["id"].text }
        guard let list = PocketList(asked.with("refused", known.map { lists[$0].record["refused"] } ?? .null)) else { return }
        if let known { lists[known] = list } else { lists.append(list) }
        saveLists()
        tendNow()
    }

    /// What is ready stays as if it was saved by hand, what is still on its way does not come.
    public func dropList(_ id: String) {
        guard let list = lists.first(where: { $0.id == id }) else { return }
        lists.removeAll { $0.id == id }
        saveLists()
        let shows = rules.filter { $0.list == id }.map(\.id)
        rules.removeAll { $0.list == id }
        saveRules()
        for rule in [list.ruleId] + shows { release(rule) }
    }

    // MARK: A trip

    /// Packs titles for a trip, or adds more of them and changes its limit and its end.
    public func pack(_ asked: JSON) {
        guard let new = PocketTrip(asked.with("ending", .null)), !new.items.isEmpty || trip != nil else { return }
        finishTrip()
        let trip = trip?.adding(new) ?? new
        self.trip = trip
        saveTrip()
        fillTrip { title in title.reason == "err.tripFull" || new.items.contains { $0.isHeld(by: title) } }
    }

    /// Ends the trip: what it fetched goes, or stays as if saved by hand once it is ready.
    public func endTrip(keep: Bool) {
        guard trip != nil else { return }
        trip?.ending = keep ? "keep" : "remove"
        saveTrip()
        finishTrip()
    }

    private func finishTrip() {
        guard let ending = trip?.ending else { return }
        let mine = store.titles.filter { $0.rule?.id == PocketTrip.owner }
        if ending == "keep" { store.put(mine.filter(\.isReady).map(\.byHand)) }
        trip = nil
        remove(mine.filter { ending != "keep" || !$0.isReady }.map(\.id))
        saveTrip()
    }

    private func saveTrip() { store.write("trip", trip?.record ?? .null) }

    private func held(_ item: PocketTrip.Item, in titles: [PocketTitle]) -> PocketTitle? {
        let same = titles.filter(item.isHeld)
        return same.first(where: \.isReady) ?? same.first { $0.state != .failed } ?? same.first
    }

    /// Queues what the trip lacks, in its own order. What failed is tried again only when `again` says so.
    private func fillTrip(again: (PocketTitle) -> Bool = { _ in false }) {
        guard let trip, trip.ending == nil else { return }
        let start = now()
        for (number, item) in trip.items.enumerated() {
            let same = store.titles.filter(item.isHeld)
            guard same.allSatisfy({ $0.state == .failed && again($0) }) else { continue }
            let path = item.row["request"]["path"].text
            store.remove(same.filter { path == nil || $0.path != path }.map(\.id))
            // Whoever wanted it first still does.
            let mark = same.first.map { $0["rule"] } ?? item.mark
            keep([item.row["request"]], by: (mark, 0), at: PocketServer.stamp(start.addingTimeInterval(Double(number) / 1000)))
        }
        titles = store.titles
    }

    /// Titles a list or a show lets go. The trip still wants its own.
    private func leave(_ ids: [String]) {
        guard let trip else { return remove(ids) }
        let staying = ids.compactMap(store.title).compactMap { title -> PocketTitle? in
            guard let item = trip.items.first(where: { $0.isHeld(by: title) }) else { return nil }
            var title = title
            (title["rule"], title["seenAt"]) = (item.mark, .null)
            return title
        }
        store.put(staying)
        let kept = Set(staying.map(\.id))
        remove(ids.filter { !kept.contains($0) })
    }

    /// Whether what the trip has fetched leaves room for one more. A title without a known size counts once it is here.
    private func fitsTrip(_ title: PocketTitle) -> Bool {
        guard let trip, store.title(title.id)?.rule?.id == PocketTrip.owner else { return true }
        let used = store.titles.filter { $0.id != title.id && $0.rule?.id == PocketTrip.owner && $0.state != .failed && $0.state != .waiting }
            .reduce(0) { $0 + $1.size }
        return used + title.size <= trip.bytes && (title.size > 0 || used < trip.bytes)
    }

    private func saveLists() { store.write("lists", lists.isEmpty ? .null : .array(lists.map(\.record))) }

    /// What is ready stays as if it was saved by hand, what is still on its way does not come.
    public func unfollow(_ id: String) {
        guard let rule = rules.first(where: { $0.id == id }) else { return }
        rules.removeAll { $0.id == id }
        saveRules()
        refuse(rule.ids.map { "series:" + $0 })
        release(id)
    }

    private func refuse(_ names: [String]) {
        guard !lists.isEmpty, !names.isEmpty else { return }
        for at in lists.indices { for name in names { lists[at].refuse(name) } }
        saveLists()
    }

    private func release(_ id: String) {
        let mine = store.titles.filter { $0.rule?.id == id }
        store.put(mine.filter(\.isReady).map { $0.byHand })
        leave(mine.filter { !$0.isReady }.map(\.id))
    }

    private func saveRules() { store.write("rules", rules.isEmpty ? .null : .array(rules.map(\.record))) }

    /// Played to its end here, or marked on the server. A mark taken back there holds until it is played here once more.
    private func isSeen(_ title: PocketTitle) -> Bool {
        let place = store.read("progress")[title.progressKey], mark = store.read("marks")[title.progressKey]
        return place.isNull ? mark.isTrue : place["finished"].isTrue && (mark.isNull || mark != place["updatedAt"])
    }

    @ObservationIgnored private var legacyWatched = false

    private struct WatchKey: Hashable {
        let type: String
        let id: String
        var record: JSON { ["type": .string(type), "id": .string(id)] }
    }

    private func watchedAnswers(_ keys: [WatchKey], timeout: TimeInterval, turn: Int, cleanup: Bool) async -> [WatchKey: JSON] {
        var answers: [WatchKey: JSON] = [:]
        // Keep the destructive action on its independent, fresh per-title check.
        if !cleanup && keys.count > 1 && !legacyWatched {
            for start in stride(from: 0, to: keys.count, by: 100) {
                guard !retired, !Task.isCancelled, turn == client.cookiesTurn else { return [:] }
                let chunk = keys[start..<min(start + 100, keys.count)]
                do {
                    let reply = try await client.json("/api/watched/batch", ["titles": .array(chunk.map(\.record))],
                                                      timeout: timeout, turn: try await session())
                    var remaining = Set(chunk)
                    for item in reply["items"].items {
                        guard let type = item["type"].text, let id = item["id"].text else { continue }
                        let key = WatchKey(type: type, id: id), state = item["state"]
                        guard remaining.remove(key) != nil else { continue }
                        guard state["enabled"].bool == false || state["enabled"].isTrue &&
                            state["type"].text == type && state["id"].text == id &&
                            (type == "movie" ? state["watched"].bool != nil : state["episodes"].list != nil)
                        else { Comparison.current?.isWhole = false; continue }
                        answers[key] = state
                    }
                    if !remaining.isEmpty { Comparison.current?.isWhole = false }
                } catch let error as ApiError where [403, 404, 405].contains(error.status) {
                    legacyWatched = true
                    break
                } catch {
                    Comparison.current?.isWhole = false
                    return answers
                }
            }
            if !legacyWatched { return answers }
        }
        for key in keys where answers[key] == nil {
            guard !retired, !Task.isCancelled, turn == client.cookiesTurn else { return [:] }
            answers[key] = try? await ask("/api/watched/title/\(key.type)/" + Self.encoded(key.id), timeout: timeout)
        }
        return answers
    }

    /// A film finished on another device has no place on the server any more, only its mark.
    @discardableResult private func readMarks(of asked: [PocketTitle], timeout: TimeInterval = 20, cleanup: Bool = false) async -> Int {
        let sessionTurn = client.cookiesTurn
        let progress = store.read("progress"), marks = store.read("marks")
        var seenKeys = Set<WatchKey>()
        let keys = asked.compactMap { $0.subject.map { WatchKey(type: $0.type, id: $0.id) } }
            .filter { seenKeys.insert($0).inserted }
        let answers = await watchedAnswers(keys, timeout: timeout, turn: sessionTurn, cleanup: cleanup)

        // Decide together after the last await. A cached mark alone must never authorize removal.
        guard !retired, !Task.isCancelled, sessionTurn == client.cookiesTurn else { return 0 }
        return store.together {
            let current = store.read("progress"), currentMarks = store.read("marks")
            let pending = Set(store.read("events").items.map { $0["key"].words })
            var confirmed: [String] = []
            var changes: [String: JSON] = [:]
            for title in asked {
                let key = title.progressKey, place = current[key]
                guard store.title(title.id) == title, place == progress[key], marks[key] == currentMarks[key],
                      pending.isDisjoint(with: progressKeys(title)) else { continue }
                guard let (type, id) = title.subject else {
                    if cleanup, (title.rule?.parts.count ?? 0) <= 1, place["finished"].isTrue, !place["served"].isTrue, isSeen(title) { confirmed.append(title.id) }
                    continue
                }
                guard let answer = answers[WatchKey(type: type, id: id)], answer["enabled"].isTrue,
                      answer["id"].isNull || answer["id"].text == id,
                      answer["type"].isNull || answer["type"].text == type else { continue }
                let seen: Bool
                if type == "movie", case .bool(let watched) = answer["watched"] {
                    seen = watched
                } else if type == "series", let season = title.season, let episode = title.episode,
                          answer["episodes"].list != nil {
                    let watched = Watched(answer)
                    seen = watched[Episode(season, episode)]
                    if cleanup, let parts = title.rule?.parts, !parts.allSatisfy({ watched[Episode($0.season, $0.episode)] }) { continue }
                } else { continue }
                let mark: JSON = seen ? true : place["finished"].isTrue ? place["updatedAt"] : .null
                if currentMarks[key] != mark { changes[key] = mark }
                if seen && (place.isNull || place["finished"].isTrue) { confirmed.append(title.id) }
            }
            if !changes.isEmpty {
                store.change("marks") { rows in
                    var marks = rows.fields ?? [:]
                    for (key, mark) in changes { marks[key] = mark.isNull ? nil : mark }
                    return .object(marks)
                }
            }
            if cleanup && !confirmed.isEmpty { drop(confirmed) }
            return confirmed.count
        }
    }

    /// Return the number kept so the page can explain a partial cleanup.
    @discardableResult public func dropWatched(_ asked: [String]) async -> Int {
        let candidates = Set(asked).compactMap(store.title).filter(\.isReady)
        let removed = await readMarks(of: candidates, timeout: 5, cleanup: true)
        titles = store.titles
        return candidates.count - removed
    }

    /// Takes titles out because the person said so: an episode of a show kept here does not come back, and with the last
    /// unseen one the rule brought gone the show is not wanted here any more.
    public func drop(_ asked: [String], unfinished: Bool = false) {
        // A folder may have become its files while the page still showed the folder.
        let gone = store.titles.filter { asked.contains($0.id) || unfinished && $0["folder"].text.map(asked.contains) == true }
            .filter { !unfinished || !$0.isReady }
        let unseen = { (title: PocketTitle) in title["seenAt"].isNull && !self.store.read("progress")[title.progressKey]["finished"].isTrue }
        let wanted = gone.filter(unseen)
        leaveTrip(gone)
        remove(gone.map(\.id))
        for var rule in rules {
            let mine = wanted.filter { !rule.parts(of: $0).isEmpty }
            guard !mine.isEmpty, let at = rules.firstIndex(where: { $0.id == rule.id }) else { continue }
            if mine.contains(where: { $0.rule?.id == rule.id }), !store.titles.contains(where: { !rule.parts(of: $0).isEmpty && unseen($0) }) {
                unfollow(rule.id)
                continue
            }
            for title in mine { rule.refuse(rule.parts(of: title), path: isLibrary(title) ? title.path : nil) }
            rules[at] = rule
            saveRules()
        }
        refuse(wanted.compactMap { title in
            (title["rule"]["film"].text ?? title.subject.flatMap { $0.type == "movie" ? $0.id : nil }).map { "movie:" + $0 }
        })
    }

    /// What is taken out by hand is not packed any more, and may make room for what did not fit.
    private func leaveTrip(_ gone: [PocketTitle]) {
        guard var trip else { return }
        let left = trip.items.filter { item in !gone.contains { item.isHeld(by: $0) } }
        guard left.count < trip.items.count else { return }
        trip.items = left
        self.trip = left.isEmpty ? nil : trip
        saveTrip()
        let full = titles.filter { $0.reason == "err.tripFull" && !gone.contains($0) }
        store.put(full.map(retry))
    }

    /// Asks the server what comes next in every show kept here, fetches it and lets the watched go. One round at a time.
    func tend() async { await startTending()?.value }

    /// Counted as work from its very start to what it put into the queue, or the system would let the app sleep in between.
    @discardableResult private func startTending() -> Task<Void, Never>? {
        if let tending { return tending }
        guard !retired, !rules.isEmpty || !lists.isEmpty, tended.map({ now().timeIntervalSince($0) >= Self.tendRests }) ?? true else { return nil }
        work += 1
        let round = Task {
            repeat {
                (tendAgain, tended) = (false, now())
                if await !tendAll() {
                    tended = nil
                    break
                }
            } while tendAgain && !retired
            tending = nil
            Task {
                await pump()
                work -= 1
            }
        }
        tending = round
        return round
    }

    /// False when the server went away.
    private func tendAll() async -> Bool {
        for list in lists {
            do {
                let answer = try await ask(list.address, timeout: 60)
                if lists.contains(list) { tend(list, answer) }
            } catch let error as ApiError where error.isAway {
                return false
            } catch is Stranger {
                return false
            } catch let error as ApiError where error.key == "err.listNotFound" {
                // Deleted, or no longer shared. What it brought is not lost with it.
                if lists.contains(list) { dropList(list.id) }
            } catch { continue }
        }
        for rule in rules where rule.offAt == nil {
            do {
                let answer = try await ask(rule.address, timeout: 60)
                // Changed or turned off while the server was thinking.
                if rules.contains(rule) { tend(rule, answer) }
            } catch let error as ApiError where error.isAway {
                return false
            } catch is Stranger {
                return false
            } catch { continue }
        }
        return true
    }

    private func tend(_ asked: PocketList, _ answer: JSON) {
        guard let rows = answer["titles"].list, let place = lists.firstIndex(of: asked) else { return }
        let items = rows.compactMap(PocketList.Item.init), at = now()
        guard items.count == rows.count else { return }
        // A media server did not answer, so what is missing may still be there.
        let partial = answer["partial"].isTrue
        var list = asked
        list.read(answer["name"].text, items, partial: partial)
        if list != asked {
            lists[place] = list
            saveLists()
        }
        tendShows(list, items.filter { !$0.isFilm }, partial: partial, at)
        let films = items.filter(\.isFilm)
        var gone: [String] = [], changed: [PocketTitle] = []
        for known in store.titles where known.rule?.id == list.ruleId {
            var title = known
            defer { if title != known { changed.append(title) } }
            let film = title["rule"]["film"].words
            if films.contains(where: { $0.ids.contains(film) && !$0.watched && !list.refuses($0) }) {
                title["seenAt"] = .null
            } else if partial, !films.contains(where: { $0.ids.contains(film) }) {
                continue
            } else if !title.isReady || dayPassed(&title, at) {
                gone.append(title.id)
            }
        }
        store.put(changed)
        titles = store.titles
        leave(gone)
        for item in films where !item.watched && !list.refuses(item) {
            let path = item.row["path"].text, mark = list.mark(item)
            let same = store.titles.filter { title in
                title.path == path || title.subject.map { $0.type == "movie" && item.ids.contains($0.id) } ?? false
                    || title["rule"]["film"].text.map(item.ids.contains) ?? false
            }
            guard same.allSatisfy({ $0.state == .failed && !rests($0, path, at) }) else {
                // On two lists, and the one that brought it wants it no more. Or only the trip had it.
                store.put(same.filter { $0.rule?.id == PocketTrip.owner || !$0["rule"]["film"].isNull && !$0["seenAt"].isNull }.map { title in
                    var title = title
                    (title["rule"], title["seenAt"]) = (mark, .null)
                    return title
                })
                continue
            }
            guard item.wanted, let request = list.request(item, answer) else { continue }
            store.remove(same.filter { $0.path != path }.map(\.id))
            keep([request], by: (same.contains { $0.rule == nil } ? .null : mark, same.compactMap { $0["failures"].int }.max() ?? 0))
        }
        titles = store.titles
    }

    /// Every show of a list has a rule of its own, unless the person made one.
    private func tendShows(_ list: PocketList, _ shows: [PocketList.Item], partial: Bool, _ at: Date) {
        let before = rules
        for show in shows where !list.refuses(show) {
            guard let wish = list.rule(for: show) else { continue }
            if let known = rules.firstIndex(where: { !$0.ids.isDisjoint(with: show.ids) }) {
                if rules[known].list == list.id || rules[known].offAt != nil { rules[known].follow(wish) }
            } else if show.wanted {
                rules.append(wish)
            }
        }
        var gone: [String] = []
        for rule in rules where !partial && rule.list == list.id && !shows.contains(where: { !$0.ids.isDisjoint(with: rule.ids) }) {
            guard let place = rules.firstIndex(of: rule) else { continue }
            guard let since = rule.offAt else {
                rules[place].offAt = PocketServer.stamp(at)
                continue
            }
            let mine = store.titles.filter { $0.rule?.id == rule.id }, progress = store.read("progress")
            let played = mine.map { progress[$0.progressKey]["updatedAt"].words }.max() ?? ""
            guard let last = PocketServer.date(max(since, played)), at.timeIntervalSince(last) >= Self.seenStays else { continue }
            rules.remove(at: place)
            gone.append(contentsOf: mine.map(\.id))
        }
        if rules != before { saveRules() }
        leave(gone)
    }

    /// Whether a day passed since a title was last wanted or played.
    private func dayPassed(_ title: inout PocketTitle, _ at: Date) -> Bool {
        let place = store.read("progress")[title.progressKey], played = place["updatedAt"].words
        guard let since = title["seenAt"].text else {
            title["seenAt"] = .string(place["finished"].isTrue ? played : PocketServer.stamp(at))
            return false
        }
        // Played once more meanwhile, so the day starts again.
        return PocketServer.date(max(since, played)).map { at.timeIntervalSince($0) >= Self.seenStays } ?? false
    }

    private func tend(_ asked: PocketRule, _ answer: JSON) {
        // Anything else than both lists is no answer, and must not take a thing away.
        guard answer["next"].list != nil, answer["watched"].list != nil, let place = rules.firstIndex(of: asked) else { return }
        let seen = Set(answer["watched"].items.compactMap(PocketRule.Part.init))
        var rule = asked
        rule.ids = Set([rule.id] + answer["ids"].items.compactMap(\.text))
        rule.forget(seen)
        if rule != asked {
            rules[place] = rule
            saveRules()
        }
        let wanted = rule.wanted(answer), parts = Set(wanted.compactMap(PocketRule.Part.init)), paths = Set(wanted.compactMap { $0["path"].text })
        let together = answer["next"].items.reduce(into: [String: Set<PocketRule.Part>]()) { files, row in
            if let path = row["path"].text, let part = PocketRule.Part(row) { files[path, default: []].insert(part) }
        }
        let at = now()
        var gone: [String] = [], changed: [PocketTitle] = []
        for known in store.titles {
            guard var own = known.rule, own.id == rule.id else { continue }
            var title = known
            defer { if title != known { changed.append(title) } }
            own.parts.formUnion(together[title.path] ?? [])
            title["rule"] = rule.mark(own.parts)
            let stays = !own.parts.isDisjoint(with: parts) || paths.contains(title.path)
            guard title.isReady else {
                if !stays { gone.append(title.id) }
                continue
            }
            // Two episodes in one file leave together.
            guard !stays, !own.parts.isEmpty, own.parts.isSubset(of: seen) else {
                title["seenAt"] = .null
                continue
            }
            if dayPassed(&title, at) { gone.append(title.id) }
        }
        store.put(changed)
        titles = store.titles
        leave(gone)
        for row in wanted {
            guard let part = PocketRule.Part(row), let request = rule.request(row, answer) else { continue }
            let path = row["path"].text
            // The same episode from anywhere: another source, another version, or saved by hand.
            let same = store.titles.filter { $0.path == path || rule.parts(of: $0).contains(part) }
            guard same.allSatisfy({ $0.state == .failed && !rests($0, path, at) }) else {
                store.put(same.filter { $0.rule?.id == PocketTrip.owner }.map { title in
                    var title = title
                    title["rule"] = rule.mark(rule.parts(of: title).union(together[title.path] ?? [part]))
                    return title
                })
                continue
            }
            store.remove(same.filter { $0.path != path }.map(\.id))
            // What the person asked for stays theirs, even when only the rule gets it here.
            let mark = same.contains { $0.rule == nil } ? .null : rule.mark(path.flatMap { together[$0] } ?? [part])
            keep([request], by: (mark, same.compactMap { $0["failures"].int }.max() ?? 0))
        }
        titles = store.titles
    }

    /// Whether an episode that failed is left alone for now. Another file of it is worth trying at once.
    private func rests(_ title: PocketTitle, _ path: String?, _ at: Date) -> Bool {
        if path.map({ $0 != title.path }) ?? false || title.reason == "err.tripFull" { return false }
        guard let failed = title["failedAt"].text.flatMap(PocketServer.date) else { return false }
        let rest = switch title.reason {
        case "err.noSpace": Self.fullRests
        case "err.noMatchingSource": Self.failedRests
        case "err.pocketUnplayable": Self.longestRest
        default: min(Self.longestRest, Self.failedRests * pow(2, Double(max(1, title["failures"].int ?? 1) - 1)))
        }
        return at.timeIntervalSince(failed) < rest
    }

    /// Queues every request before any of them goes to the server. What is here or on its way stays, what failed starts again.
    /// `again` in a request only repeats what failed, whoever asked for it.
    public func keep(_ requests: [JSON]) { keep(requests, by: nil) }

    private func keep(_ requests: [JSON], by rule: (mark: JSON, failures: Int)?, at asked: String? = nil) {
        let mark = rule?.mark ?? .null, failures: JSON = rule.map { .number(Double($0.failures)) } ?? .null
        let at = asked ?? PocketServer.stamp(now())
        var known = Dictionary(grouping: store.titles, by: \.path)
        var same = Dictionary(grouping: store.titles.filter { identity($0) != nil }, by: { identity($0)! })
        var fresh: [PocketTitle] = [], replaced: [String] = []
        var held = Held(store.titles.map { ($0.path, $0["wish"]) })
        // Asked for by hand, so it is not the rule's to take away any more.
        let owned = { (here: [PocketTitle]) in
            guard rule == nil else { return }
            fresh.append(contentsOf: here.filter { $0.rule != nil && $0.state != .failed }.map(\.byHand))
        }
        for request in requests {
            switch request["kind"].string {
            case "library":
                guard let path = request["path"].text else { continue }
                let here = known[path] ?? [], repeated = request["again"].isTrue
                if here.contains(where: { $0.state != .failed }) {
                    if !repeated { owned(here) }
                    continue
                }
                if !here.isEmpty {
                    let again = here.map { title in
                        var again = rule == nil && !repeated ? retry(title).byHand : retry(title)
                        again["failures"] = failures
                        // The limit of the trip no longer holds it back.
                        if !mark.isNull, title.rule?.id == PocketTrip.owner { again["rule"] = mark }
                        return again
                    }
                    known[path] = again
                    fresh.append(contentsOf: again)
                    continue
                }
                var title = PocketTitle(path: path, addedAt: at)
                title["wish"] = ["kind": "library", "path": .string(path)]
                (title["rule"], title["failures"]) = (mark, failures)
                known[path] = [title]
                fresh.append(title)
            case "catalogue":
                if request["later"].isTrue, request["type"].text == "series" {
                    guard let id = request["id"].text, let part = PocketRule.Part(request),
                          let video = request["videoId"].text, request["sourceId"].isNull, request["remote"].isNull,
                          store.episodeChoices(id).contains(part.json.with("videoId", .string(video))) else { continue }
                }
                let request = apart(request, from: &held)
                var title = catalogueWaiting(request, at: at)
                title["wish"] = request
                (title["rule"], title["failures"]) = (mark, failures)
                let here = (identity(title).flatMap { same[$0] } ?? []) + (known[title.path] ?? [])
                // Asked for without the server: a rule that brings the film keeps it.
                let later = request["later"].isTrue
                if here.contains(where: { $0.state != .failed }) {
                    if !later { owned(here) }
                    continue
                }
                if later, here.contains(where: { $0.rule != nil }) {
                    let again = here.map(retry)
                    known[title.path] = again
                    if let identity = identity(title) { same[identity] = again }
                    fresh.append(contentsOf: again)
                    continue
                }
                replaced.append(contentsOf: here.map(\.id))
                known[title.path] = [title]
                if let identity = identity(title) { same[identity] = [title] }
                fresh.append(title)
            default:
                continue
            }
        }
        guard !fresh.isEmpty else { return }
        if !replaced.isEmpty { store.remove(replaced) }
        store.put(fresh)
        titles = store.titles
        schedulePump()
    }

    /// Which film or show from a catalogue or a media server lies in which folder here.
    private struct Held {
        private var folders: [String: [JSON]] = [:], names: [String: JSON] = [:]

        init(_ titles: [(path: String, wish: JSON)]) { for title in titles { add(title.path, title.wish) } }

        mutating func add(_ path: String, _ wish: JSON) {
            let own = Self.names(wish)
            guard !own.isEmpty else { return }
            folders[Self.folder(path, wish), default: []].append(wish)
            for name in own { names[name] = wish }
        }

        func same(_ wish: JSON) -> JSON? { Self.names(wish).lazy.compactMap { names[$0] }.first }

        /// Whether another film or show lies where this one would. The same one can go by the number of another catalogue.
        func taken(_ path: String, _ wish: JSON) -> Bool {
            let here = folders[Self.folder(path, wish)] ?? []
            return here.allSatisfy { Self.names($0).isDisjoint(with: Self.names(wish)) } && here.contains { Self.differ(wish, $0) }
        }

        private static func differ(_ wish: JSON, _ other: JSON) -> Bool {
            let one = ids(wish), two = ids(other)
            guard !one.isEmpty, !two.isEmpty, wish["remote"].isNull || other["remote"].isNull else { return true }
            if !Set(one.map(catalogue)).isDisjoint(with: two.map(catalogue)) { return true }
            guard let year = wish["year"].int, let known = other["year"].int else { return false }
            return year != known
        }

        /// Every number the title is known to go by.
        private static func ids(_ wish: JSON) -> Set<String> {
            Set((wish["ids"].items + [wish["id"]]).compactMap(\.text))
        }

        private static func catalogue(_ id: String) -> Substring { id.hasPrefix("tt") ? "tt" : id.prefix { $0 != ":" } }

        private static func folder(_ path: String, _ wish: JSON) -> String {
            path.split(separator: "/").dropLast(wish["type"].string == "movie" ? 1 : 2).joined(separator: "/")
        }

        private static func names(_ wish: JSON) -> Set<String> {
            var own = Set(ids(wish).map { wish["type"].words + ":" + $0 })
            if let library = wish["remote"]["libraryId"].text, let item = wish["remote"]["itemId"].text {
                own.insert(library + "/" + (wish["type"].string == "movie" ? item : wish["remote"]["seriesId"].text ?? item))
            }
            return own
        }
    }

    /// Two films or shows can have the same name. The second one gets a folder of its own, and its next episodes go there too.
    private func apart(_ request: JSON, from held: inout Held) -> JSON {
        guard request["id"].text != nil || !request["remote"].isNull else { return request }
        var asked = request
        if let known = held.same(request) {
            asked = request.with("twin", known["twin"])
        } else {
            for number in 2... {
                guard held.taken(catalogueWaiting(asked, at: "").path, asked) else { break }
                asked = request.with("twin", .number(Double(number)))
            }
        }
        held.add(catalogueWaiting(asked, at: "").path, asked)
        return asked
    }

    /// What a title is in the catalogue, the same for a file of the library and for a source of an add-on.
    private func identity(_ title: PocketTitle) -> String? {
        guard title.item["kind"].string == "file", let (type, id) = title.subject else { return nil }
        if type == "movie" { return "movie|" + id }
        guard let season = title.season, let episode = title.episode else { return nil }
        return "series|\(id)|\(season)|\(episode)"
    }

    func finishArrival(comparedBeforeProbe: Int?) async {
        // The offline page may already have completed this comparison while the online page loaded.
        if let comparedBeforeProbe, completedComparisons > comparedBeforeProbe {
            await report()
        } else {
            await meet()
        }
    }

    /// The server is there: what was kept about the account is refreshed and sent, then what was left unfinished goes on.
    /// False when it went away before it said who is signed in.
    @discardableResult public func meet() async -> Bool {
        if let meeting { return await meeting.value }
        let met = Task { () -> Bool in
            work += 1
            defer { (meeting, work) = (nil, work - 1) }
            let comparison = Comparison()
            do {
                try await Comparison.$current.withValue(comparison) {
                    try await readServer()
                    await sendEvents()
                    await readPlaces(of: titles.filter(\.isReady))
                    await readMarks(of: titles.filter(\.isReady))
                }
            } catch { return (error as? ApiError)?.isAway != true }
            guard !retired else { return true }
            await resume()
            await mend()
            startTending()
            guard comparison.isWhole, store.read("events").items.isEmpty else { return true }
            synced = .string(PocketServer.stamp(now()))
            store.write("synced", ["at": synced])
            completedComparisons += 1
            return true
        }
        meeting = met
        return await met.value
    }

    /// The system gave the app a moment without a window: files came meanwhile, or it is time to see what is missing.
    public func wake() async {
        // One piece of work from its start to its end, or the system would be told in between that all is done.
        (waking, work) = (waking + 1, work + 1)
        defer { (waking, work) = (waking - 1, work - 1) }
        await resume()
        await meet()
        while work > waking, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(200)) }
    }

    /// Whether a moment without a window would have anything to do.
    public var expects: Bool { !rules.isEmpty || !lists.isEmpty || titles.contains { $0.state == .waiting || $0.state == .loading } }

    /// Tells the server at once what was watched here, when it can be told.
    public func report() async {
        guard !retired else { return }
        if !store.read("events").items.isEmpty {
            await sendEvents()
            if store.read("events").items.isEmpty { tended = nil }
        }
        Task { await tend() }
    }

    /// Goes on with what the last run of the app left unfinished.
    public func resume() async {
        // The films may belong to a newer session by now, and it alone knows which transfers are wanted.
        guard !retired else { return }
        _ = store.sweep()
        titles = store.titles
        let running = await carrier.carried()
        guard !retired else { return }
        // What was handed over while the system was asked is not in its answer.
        for (id, mobile) in running {
            guard var title = store.title(id), title.state == .loading else {
                carrier.stop(id)
                continue
            }
            active.insert(id)
            guard title["mobile"].bool != mobile else { continue }
            title["mobile"] = .bool(mobile)
            store.put(title)
        }
        titles = store.titles
        var changed: [PocketTitle] = []
        for title in titles where title.state == .loading && !active.contains(title.id) {
            var again = title
            again.state = .waiting
            changed.append(again)
        }
        if !changed.isEmpty {
            store.put(changed)
            titles = store.titles
        }
        for title in titles where title.state == .checking {
            if FileManager.default.fileExists(atPath: store.file(title).path) {
                Task { [weak self] in await self?.check(title.id) }
            } else {
                var again = title
                again.state = .waiting
                put(again)
            }
        }
        finishTrip()
        fillTrip()
        // The choice or the network may have changed before it was known what is on its way.
        settle()
        watchStranded()
        await pump()
    }

    public func pump() async {
        guard !retired else { return }
        if pumping {
            pumpAgain = true
            return
        }
        titles = store.titles
        pumping = true
        work += 1
        defer { (pumping, recent, work) = (false, [:], work - 1) }
        repeat {
            pumpAgain = false
            await drain()
        } while pumpAgain
    }

    /// Only what is unfinished, when the queue asks: a film can get ready while the person decides.
    public func remove(_ asked: [String], unfinished: Bool = false) {
        let ids = unfinished ? asked.filter { store.title($0)?.isReady == false } : asked
        for id in ids {
            guard let title = store.title(id) else { continue }
            carrier.stop(id)
            active.remove(id)
            received[id] = nil
            // Another version of the same film still has its place here.
            let others = store.titles.filter { !ids.contains($0.id) }.reduce(into: Set<String>()) { $0.formUnion(progressKeys($1)) }
            let keys = progressKeys(title).subtracting(others)
            let spoken = store.read("events").items.contains { event in
                keys.contains(event["key"].words)
            }
            if spoken {
                store.change("keep-progress") { rows in
                    var known = rows.fields ?? [:]
                    for key in keys { known[key] = true }
                    return .object(known)
                }
            } else {
                store.change("progress") { rows in
                    guard case .object(var known) = rows else { return rows }
                    for key in keys { known[key] = nil }
                    return .object(known)
                }
            }
            store.remove(id)
        }
        titles = store.titles
        schedulePump()
    }

    public func remove(_ id: String) { remove([id]) }

    // MARK: The queue

    private func schedulePump() {
        Task { [weak self] in await self?.pump() }
    }

    private func drain() async {
        var away = false
        // Before anything loses what it could go on with. Refused, the queue waits for the next meeting with the server.
        if turn != client.cookiesTurn, nextWaiting != nil {
            do { _ = try await session() } catch {
                if let error = error as? ApiError, error.isAway || error.status >= 500 || error.status == 429 { askLater() }
                return
            }
        }
        while !away, active.count < Self.handedLimit, let asked = nextWaiting {
            if !isVideo(asked.path) && isLibrary(asked) {
                if await walk(asked) { continue }
                if store.title(asked.id)?.state == .waiting { away = true }
                continue
            }
            if asked["resume"].isTrue, !active.isEmpty, !fits(asked) { return }
            if await handResumed(asked) != nil { continue }
            guard store.title(asked.id) != nil else { continue }
            do {
                guard let title = try await prepared(asked), alive(title.id) else { continue }
                guard fitsTrip(title) else {
                    fail(title.id, "err.tripFull")
                    continue
                }
                guard fits(title) else {
                    // What is on its way may turn out smaller than it was said to be.
                    if !active.isEmpty { return }
                    fail(title.id, "err.noSpace")
                    continue
                }
                let placed = try await localized(title)
                guard alive(asked.id) else { continue }
                let place = try store.prepare(asked.id)
                for (name, bytes) in placed.files {
                    try bytes.write(to: place.appending(path: name), options: .atomic)
                }
                put(placed.title)
                guard let request = request(for: placed.title) else {
                    await waiting(asked.id)
                    away = true
                    continue
                }
                // The trip may have got a lower limit while the subtitles were on their way.
                guard fitsTrip(placed.title) else {
                    fail(placed.title.id, "err.tripFull")
                    continue
                }
                hand(placed.title.id, request, resume: false)
            } catch where !alive(asked.id) {
                continue
            } catch let error as ApiError where error.isAway {
                await waiting(asked.id)
                away = true
            } catch let error as ApiError where error.status == 409 && error.key == "err.pocketUnplayable" {
                fail(asked.id, "err.pocketUnplayable")
            } catch let error as ApiError where error.status == 404 && asked["wish"]["sourceId"].text != nil {
                fail(asked.id, "err.downloadTicketExpired")
            } catch let error as ApiError where error.key == "err.noMatchingSource" {
                fail(asked.id, "err.noMatchingSource")
            } catch is Gone {
                continue
            } catch where error is Stranger || error is CancellationError {
                await waiting(asked.id)
                away = true
            } catch {
                let reason = (error as? ApiError)?.key.nonEmpty ?? "err.downloadIncomplete"
                await automatic(asked.id, reason)
            }
        }
        if away { askLater() }
    }

    /// In the order they were asked for, a season from its first episode.
    private var nextWaiting: PocketTitle? {
        titles.filter { $0.state == .waiting }.min {
            $0.addedAt == $1.addedAt ? $0.path.localizedStandardCompare($1.path) == .orderedAscending : $0.addedAt < $1.addedAt
        }
    }

    private func askLater() {
        guard later == nil, !retired else { return }
        later = Task { [weak self] in
            try? await Task.sleep(for: Self.pause)
            guard !Task.isCancelled, let self else { return }
            self.later = nil
            await self.pump()
        }
    }

    private func handResumed(_ title: PocketTitle) async -> Bool? {
        guard title["resume"].isTrue, title["mobile"].isTrue == mobileAllowed else {
            if title["resume"].isTrue, var title = store.title(title.id) {
                title["resume"] = .null
                put(title)
            }
            return nil
        }
        var title = title
        title["resume"] = .null
        title.state = .loading
        put(title)
        guard let request = request(for: title) else {
            await waiting(title.id)
            return nil
        }
        if !fitsTrip(title) {
            fail(title.id, "err.tripFull")
        } else if fits(title) {
            hand(title.id, request, resume: true)
        } else {
            fail(title.id, "err.noSpace")
        }
        return false
    }

    private func fits(_ title: PocketTitle) -> Bool {
        let used = store.titles.filter { active.contains($0.id) }.reduce(0) { $0 + max(0, $1.size - (received[$1.id] ?? 0)) }
        return room() - used >= title.size + Self.spare
    }

    private func hand(_ id: String, _ request: URLRequest, resume: Bool) {
        guard store.title(id) != nil else { return }
        active.insert(id)
        cameAt = now()
        if !resume, var title = store.title(id) {
            title["mobile"] = .bool(request.allowsCellularAccess)
            title["from"] = .string(client.address.base)
            put(title)
        }
        carrier.carry(id, request, resume: resume)
    }

    private func request(for title: PocketTitle) -> URLRequest? {
        // The cookies go along, so the address may be the server's only.
        guard !retired, client.cookiesTurn == turn, let url = title["ticket"]["url"].text.flatMap(client.address.url) else { return nil }
        var request = URLRequest(url: url)
        request.allowsCellularAccess = mobileAllowed
        #if os(macOS)
        request.allowsExpensiveNetworkAccess = mobileAllowed
        #endif
        for (name, value) in HTTPCookie.requestHeaderFields(with: client.playerCookies) {
            request.setValue(value, forHTTPHeaderField: name)
        }
        return request
    }

    // MARK: A request becomes something to transfer

    private struct Prepared {
        var title: PocketTitle
        var files: [String: Data]
    }

    @MainActor private final class Assets {
        var number = 0
        var lacks = false
        var pictures: [String: String] = [:]
        var files: [String: Data] = [:]
    }

    private struct Draft {
        var title: PocketTitle
        var trail: [JSON]
        var source: JSON
        var inputs: [JSON]
        var identity: JSON
        var gallery: JSON
        var libraryId: JSON
        var about: JSON
    }

    private func prepared(_ asked: PocketTitle) async throws -> PocketTitle? {
        var title = asked
        var supplied: (source: JSON, subtitles: [JSON])?
        var verifiedMeta: JSON?
        let wish = title["wish"]
        if wish["later"].isTrue, wish["type"].text == "series" {
            let meta = try await catalogueMeta(wish)
            guard alive(title.id) else { throw Gone() }
            guard let id = wish["id"].text, let part = PocketRule.Part(wish),
                  let choices = PocketStore.episodeChoices(in: meta, of: id, at: PocketServer.stamp(now())),
                  choices.contains(part.json.with("videoId", wish["videoId"])) else {
                throw ApiError(404, "err.noMatchingSource")
            }
            verifiedMeta = meta
        }
        if isCatalogue(title), !title["wish"]["remote"].isNull, title["wish"]["sourceId"].text == nil {
            let source = try await ownVersion(title["wish"]["remote"])
            guard alive(title.id) else { throw Gone() }
            supplied = (source, [])
        } else if isCatalogue(title), title["wish"]["sourceId"].text == nil {
            let profile = title["wish"]["profile"]
            let answer: JSON
            do {
                answer = try await ask("/api/device-source", [
                    "type": title["wish"]["type"], "videoId": title["wish"]["videoId"], "profile": profile,
                ], timeout: 100)
            } catch let error as ApiError where error.status == 404 {
                throw ApiError(404, "err.noMatchingSource")
            }
            guard alive(title.id) else { throw Gone() }
            if answer["kind"].string == "library" {
                let path = answer["path"].words
                if trip?.holds(title) == true {
                    trip?.moved(title, to: path)
                    saveTrip()
                }
                if let other = store.titles.first(where: { $0.id != title.id && $0.path == path && $0.state != .failed }) {
                    if store.title(title.id)?.rule == nil, !title["wish"]["later"].isTrue { store.put(other.byHand) }
                    store.remove(title.id)
                    titles = store.titles
                    return nil
                }
                // One that failed would come beside this one when it is tried again.
                let failed = store.titles.filter { $0.id != title.id && $0.path == path }
                if title["wish"]["later"].isTrue, store.title(title.id)?.rule == nil, let ruled = failed.first(where: { $0.rule != nil }) {
                    title["rule"] = ruled["rule"]
                    store.put(title)
                }
                for other in failed { store.remove(other.id) }
                title["path"] = .string(path)
                title["wish"] = ["kind": "library", "path": .string(path)]
                put(title)
                return try await prepared(title)
            }
            var stream = answer["stream"]
            stream = stream.with("sourceId", .string(stream["sourceId"].text ?? title["wish"]["sourceId"].words))
            supplied = (stream, answer["subtitles"].items)
        }
        let draft = try await draft(title, supplied: supplied, verifiedMeta: verifiedMeta)
        guard alive(title.id) else { throw Gone() }
        let sourceId = draft.source["sourceId"].words
        let name = draft.trail.last?["label"].text ?? draft.title.name
        let ticket = try await ask("/api/device-download", [
            "sourceId": .string(sourceId), "title": .string(name), "fit": "apple",
        ], timeout: 100)
        guard alive(title.id) else { throw Gone() }
        return saveTicket(ticket, to: draft)
    }

    /// The first version a media server lets out of itself. Asked for when the turn comes: what it says does not last a long queue.
    private func ownVersion(_ item: JSON) async throws -> JSON {
        let path = "/api/remote-libraries" + Self.parts(item["libraryId"].words, "items", item["itemId"].words, "sources")
        do {
            let streams = try await ask(path, timeout: 60)["streams"].items
            guard let source = streams.first(where: { $0["playable"].isTrue && $0["capabilities"]["downloadToDevice"].isTrue }) else {
                throw ApiError(404, "err.noMatchingSource")
            }
            return source
        } catch let error as ApiError where error.status == 404 {
            throw ApiError(404, "err.noMatchingSource")
        }
    }

    private func draft(_ title: PocketTitle, supplied: (source: JSON, subtitles: [JSON])?, verifiedMeta: JSON?) async throws -> Draft {
        if isCatalogue(title) {
            let request = title["wish"]
            let meta: JSON
            if let verifiedMeta { meta = verifiedMeta } else { meta = try await catalogueMeta(request) }
            let trail = syntheticTrail(request, meta: meta)
            let source: JSON, inputs: [JSON]
            if let supplied {
                source = supplied.source
                let own = subtitles(supplied.subtitles + source["subtitles"].items)
                inputs = own.isEmpty ? subtitles(try await listedSubtitles(request)) : own
            } else if let id = request["sourceId"].text {
                source = ["sourceId": .string(id), "name": request["title"], "title": request["title"], "playable": true]
                inputs = subtitles(try await listedSubtitles(request))
            } else {
                throw ApiError(404, "err.noMatchingSource")
            }
            return Draft(title: title, trail: trail, source: source, inputs: inputs, identity: catalogueIdentity(title, trail: trail, meta: meta),
                         gallery: ["images": meta["images"].list == nil ? [] : meta["images"]], libraryId: libraryId(pointsTo: trail),
                         about: try await about(catalogueIdentity(title, trail: trail, meta: meta), meta: meta))
        }
        let trail = try await self.trail(to: title.path)
        let source = try await ask("/api/library/source", ["path": .string(title.path)])
        let asking = "?path=" + Self.encoded(title.path)
        let identity = (try? await ask("/api/library/identity" + asking))?.with("suggestion", .null) ?? .null
        let gallery = (try? await ask("/api/library/gallery" + asking)) ?? ["images": []]
        return Draft(title: title, trail: trail, source: source, inputs: source["subtitles"].items, identity: identity,
                     gallery: gallery, libraryId: libraryId(of: title.path), about: try await about(identity))
    }

    /// An add-on that has no subtitles must not stand in the way of the film.
    private func listedSubtitles(_ request: JSON) async throws -> [JSON] {
        do { return try await ask("/api/subtitles" + Self.parts(request["type"].words, request["videoId"].text ?? request["id"].words)).items }
        catch let error as ApiError where error.isAway { throw error }
        catch { return [] }
    }

    private func saveTicket(_ ticket: JSON, to draft: Draft) -> PocketTitle {
        var title = draft.title
        let filename = ticket["filename"].text ?? String(title.path.split(separator: "/").last ?? "film.mp4")
        let converted = ticket["converted"].bool ?? false
        let playback = ticket["playback"]
        let promised = ticket["duration"].double ?? playback["duration"].double ?? 0
        let size = ticket["size"].int ?? draft.trail.last?["size"].int ?? 0
        var trail = draft.trail
        if !trail.isEmpty { trail[trail.count - 1] = trail[trail.count - 1].with("size", .number(Double(size))) }
        title["trail"] = .array(trail)
        title["libraryId"] = draft.libraryId
        let hints = (draft.source["behaviorHints"].isObject ? draft.source["behaviorHints"] : .object([:])).with("filename", .string(filename))
        title["source"] = draft.source.with("behaviorHints", hints)
        if let remote = stableRemote(draft.source["remoteItem"]) { title["offlineRemote"] = remote }
        title["identity"] = draft.identity
        title["gallery"] = draft.gallery
        title["about"] = draft.about
        title["playback"] = playback
        title["download"] = ticket
        title["ticket"] = ticket
        title["size"] = .number(Double(size))
        title["duration"] = .number(promised)
        title["promised"] = .number(promised)
        title["converted"] = .bool(converted)
        title["texts"] = ticket["texts"]
        title["extension"] = .string(filename.split(separator: ".").last.map(String.init) ?? "mp4")
        title["subtitles"] = .array(inputDrafts(draft.inputs))
        title.state = .loading
        title.reason = nil
        return title
    }

    private func inputDrafts(_ inputs: [JSON]) -> [JSON] {
        inputs.enumerated().compactMap { number, input in
            guard input["subtitleId"].text != nil || input["id"].text != nil else { return nil }
            return input.with("file", .string("subtitle-\(number).vtt"))
        }
    }

    /// Fetches the pictures the rows name and points the rows at them.
    private func pictured(_ prepared: PocketTitle, from first: Int = 0) async -> Prepared {
        var title = prepared
        let assets = Assets()
        assets.number = first
        title["lacks"] = .null
        func saved(_ row: JSON, addresses: Bool = false) async -> JSON {
            switch row {
            case .object(var fields):
                for (name, value) in fields {
                    if ["poster", "wide", "mosaic", "url", "background", "thumbnail", "photo", "logo"].contains(name), let address = value.text {
                        if assets.pictures[address] == nil {
                            if let data = await shared(address), !data.isEmpty {
                                assets.files[PocketServer.pictureFile(assets.number)] = data
                                assets.pictures[address] = PocketServer.pictureAddress(title.id, assets.number)
                                assets.number += 1
                            } else {
                                assets.lacks = true
                                fields[name] = .null
                                continue
                            }
                        }
                        fields[name] = assets.pictures[address].map(JSON.string) ?? .null
                    } else if value.isObject || value.list != nil {
                        fields[name] = await saved(value, addresses: name == "images" || name == "mosaic")
                    }
                }
                return .object(fields)
            case .array(let rows):
                var done: [JSON] = []
                for row in rows {
                    if addresses, let address = row.text {
                        done.append(await saved(["url": .string(address)])["url"])
                    } else {
                        done.append(await saved(row))
                    }
                }
                return .array(done.filter { !$0.isNull })
            default:
                return row
            }
        }
        var trail: [JSON] = []
        for row in title.trail { trail.append(await saved(row.with("suggestion", .null))) }
        title["trail"] = .array(trail)
        title["gallery"] = await saved(title["gallery"])
        title["about"] = await saved(title["about"])
        if assets.lacks { title["lacks"] = true }
        return Prepared(title: title, files: assets.files)
    }

    private func localized(_ prepared: PocketTitle) async throws -> Prepared {
        var placed = await pictured(prepared)
        let title = placed.title
        var subtitles: [JSON] = []
        for (number, input) in title["subtitles"].items.enumerated() {
            guard let id = input["subtitleId"].text ?? input["subtitleId"].idText ?? input["id"].text else { continue }
            let lang = input["lang"].words
            guard let data = try await subtitle("/api/subtitle/" + Self.encoded(id) + (lang.isEmpty ? "" : "?lang=" + Self.encoded(lang))) else { continue }
            let file = "subtitle-\(number).vtt"
            placed.files[file] = data
            subtitles.append(input.with("file", .string(file)).with("subtitleId", .null).with("id", .null))
        }
        placed.title["subtitles"] = .array(subtitles)
        guard alive(title.id) else { throw Gone() }
        return placed
    }

    /// Asked twice: the add-on may only be slow the first time.
    private func subtitle(_ address: String) async throws -> Data? {
        for _ in 0..<2 {
            do {
                let data = try await bytes(address)
                if !data.isEmpty { return data }
            } catch let error as ApiError where error.isAway {
                throw error
            } catch { continue }
        }
        return nil
    }

    /// What the title page tells about a title besides its file: the synopsis, the names of its episodes, the cast and the ratings.
    private func about(_ identity: JSON, meta known: JSON = .null) async throws -> JSON {
        let bound = identity["bound"]
        guard identity["match"].string == "matched", let type = bound["type"].text, let id = bound["id"].text else { return [:] }
        let season = identity["parsed"]["season"].int ?? bound["season"].int, episode = identity["parsed"]["episode"].int ?? bound["episode"].int
        let language = store.read("settings")["uiLanguage"].text.map { "?language=" + Self.encoded($0) } ?? ""
        func asked(_ address: String) async throws -> JSON {
            do { return try await ask(address + language) }
            catch let error as ApiError where error.isAway { throw error }
            catch { return .null }
        }
        var meta = known.isNull || !language.isEmpty ? try await asked("/api/meta" + Self.parts(type, id)) : known
        if meta.isNull { meta = known }
        if !retired, type == "series" { store.rememberEpisodes(meta, of: id, at: PocketServer.stamp(now())) }
        let extras = try await asked("/api/meta" + Self.parts(type, id) + "/extras")
        var about: [String: JSON] = [:]
        if case .object(let fields) = meta {
            // Only what is shown, and of the episodes only this one: the others bring their own.
            var kept = fields.filter { name, value in
                name != "url" && !value.isObject && !(value.list?.contains { $0.isObject || $0.list != nil } ?? false)
            }
            kept["videos"] = .array(fields["videos"]?.items.filter { $0["season"].int == season && $0["episode"].int == episode } ?? [])
            about["meta"] = .object(kept)
        }
        if case .object(let fields) = extras {
            // Similar titles, trailers and what comes next need the server.
            var kept = fields.filter { !["rows", "relatedMore", "relatedShape", "videos", "nextEpisode"].contains($0.key) }
            kept["people"] = .array(Array(extras["people"].items.prefix(Self.faces)))
            kept["related"] = []
            kept["seasons"] = .array(extras["seasons"].items.filter { $0["season"].int == season })
            about["extras"] = .object(kept)
        }
        if type == "series", let season, let episode, !extras.isNull {
            let facts = try await asked("/api/meta" + Self.parts(type, id) + "/seasons/\(season)/ratings")
            about["facts"] = Self.facts(facts, of: episode, among: meta["videos"].items.filter { $0["season"].int == season })
        }
        return .object(about)
    }

    /// The rating and the translated words of one episode. The page matches a season by its numbers and dates;
    /// here only a part of the season is left, so the numbers are compared while the whole of it is known.
    static func facts(_ answer: JSON, of episode: Int, among videos: [JSON]) -> JSON? {
        guard answer.isObject else { return nil }
        let mine = { (name: String) in JSON.array(answer[name].items.filter { $0["episode"].int == episode }) }
        let told = videos.compactMap { $0["episode"].int }, numbers = answer["episodeNumbers"].items.compactMap(\.int)
        let alike = told.count == Set(told).count && Set(told) == Set(numbers)
        let dated = videos.first { $0["episode"].int == episode }?["released"].text != nil && mine("seasonAirDates").items.first?["airDate"].text != nil
        guard numbers.contains(episode), alike || dated else { return nil }
        var kept: [String: JSON] = ["episodes": mine("episodes"), "seasonAirDates": mine("seasonAirDates"), "episodeNumbers": [.number(Double(episode))]]
        if answer["texts"].list != nil { kept["texts"] = mine("texts") }
        return .object(kept)
    }

    /// Files nobody knew when they were saved. Each is asked for once an hour at most, and those that wait longest go first.
    private var unknown: Set<String> {
        let asked = store.read("asked"), limit = PocketServer.stamp(now().addingTimeInterval(-3600))
        return Set(titles.filter { title in
            title.isReady && !isCatalogue(title) && title["wish"]["remote"].isNull && title.subject == nil && asked[title.id].words <= limit
        }.sorted { asked[$0.id].words < asked[$1.id].words }.prefix(20).map(\.id))
    }

    /// The server may have matched the file since it was saved.
    private func identified(_ title: PocketTitle) async -> PocketTitle {
        guard let answer = try? await ask("/api/library/identity?path=" + Self.encoded(title.path)), var known = store.title(title.id), known.isReady else { return title }
        known["identity"] = answer.with("suggestion", .null)
        guard known.subject != nil else { return title }
        // Its words and pictures come with the next lines, or at another comparison.
        (known["lacks"], known["mended"]) = (true, 0)
        return settle(known) ? known : title
    }

    /// Saves a title whose name may have changed, and its place goes along. A player may be saving one right now, and the
    /// disk may refuse any of the steps, so the former place goes last.
    private func settle(_ title: PocketTitle) -> Bool {
        store.together {
            let key = title.progressKey, rows = store.read("progress")
            let former = Set([store.title(title.id)?.progressKey, "file:" + title.path].compactMap(\.self)).subtracting([key]).filter { !rows[$0].isNull }
            let newest = former.map { rows[$0] }.max { $0["updatedAt"].words < $1["updatedAt"].words }
            if let newest, newest["updatedAt"].words > rows[key]["updatedAt"].words {
                guard store.change("progress", { $0.with(key, newest.with("key", .string(key))) }) else { return false }
            }
            guard put(title) else { return false }
            let left = former.subtracting(store.titles.map(\.progressKey))
            if !left.isEmpty {
                store.change("progress") { rows in .object((rows.fields ?? [:]).filter { !left.contains($0.key) }) }
            }
            return true
        }
    }

    /// Pictures the server did not have yet when a title was saved are asked for again.
    private func mend() async {
        var mended = false
        defer {
            recent = [:]
            if mended {
                _ = store.sweep()
                titles = store.titles
            }
        }
        let unknown = unknown
        if !unknown.isEmpty {
            let at = JSON.string(PocketServer.stamp(now())), here = Set(titles.map(\.id))
            store.change("asked") { asked in
                .object((asked.fields ?? [:]).filter { here.contains($0.key) }.merging(unknown.map { ($0, at) }) { $1 })
            }
        }
        for known in titles where known.isReady {
            let title = unknown.contains(known.id) ? await identified(known) : known
            guard title["about"].isNull || title["lacks"].isTrue && (title["mended"].int ?? 0) < 3 else { continue }
            var fresh = title
            fresh["mended"] = .number(Double((title["mended"].int ?? 0) + 1))
            if isCatalogue(title) {
                guard let meta = try? await catalogueMeta(title["wish"]), !meta.isNull else { continue }
                fresh["trail"] = .array(syntheticTrail(title["wish"], meta: meta))
            } else {
                guard let trail = try? await trail(to: title.path) else { continue }
                fresh["trail"] = .array(trail)
                if let gallery = try? await ask("/api/library/gallery?path=" + Self.encoded(title.path)) { fresh["gallery"] = gallery }
            }
            guard let about = try? await about(fresh["identity"]) else { continue }
            fresh["about"] = about
            fresh["trail"] = .array(fresh.trail.enumerated().map { at, row in
                at == fresh.trail.count - 1 ? row.with("size", .number(Double(title.size))) : row
            })
            // New pictures take new names, so the old ones serve until the record names the new.
            let old = store.pictures(of: title)
            let placed = await pictured(fresh, from: (old.max() ?? -1) + 1)
            guard store.title(title.id)?.isReady == true, let place = try? store.prepare(title.id) else { continue }
            guard store.pictures(of: placed.title).count >= old.count,
                  placed.files.allSatisfy({ name, bytes in (try? bytes.write(to: place.appending(path: name), options: .atomic)) != nil }) else {
                var same = title
                same["mended"] = fresh["mended"]
                put(same)
                continue
            }
            guard settle(placed.title) else { continue }
            mended = true
        }
    }

    /// The episodes of a show share most of their pictures.
    private func shared(_ address: String) async -> Data? {
        if let known = recent[address] { return known }
        let data = await picture(address)
        if recent.count < 80 { recent[address] = data }
        return data
    }

    private func picture(_ address: String) async -> Data? {
        if address.hasPrefix("/") { return try? await bytes(address, timeout: 40) }
        guard let url = URL(string: address), url.scheme == "http" || url.scheme == "https",
              let (data, answer) = try? await Self.pictures.data(from: url),
              (answer as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    // MARK: Library folders and rows

    private func walk(_ placeholder: PocketTitle) async -> Bool {
        do {
            var rows: [String: JSON] = [:]
            var visited: Set<String> = []
            try await browse(placeholder.path, into: &rows, visited: &visited)
            guard alive(placeholder.id) else { return true }
            var fresh: [PocketTitle] = []
            var restarted: [PocketTitle] = [], owned: [PocketTitle] = []
            for path in rows.keys.sorted() {
                let same = store.titles.filter { $0.path == path }
                if same.contains(where: { $0.state != .failed }) {
                    owned.append(contentsOf: same.filter { $0.rule != nil }.map(\.byHand))
                    continue
                }
                if !same.isEmpty {
                    restarted.append(contentsOf: same.map { retry($0).byHand })
                    continue
                }
                var title = PocketTitle(path: path, addedAt: placeholder.addedAt)
                title["wish"] = ["kind": "library", "path": .string(path)]
                title["folder"] = .string(placeholder.id)
                if let row = rows[path] { title["trail"] = [row] }
                fresh.append(title)
            }
            store.remove(placeholder.id)
            if !fresh.isEmpty { store.put(fresh) }
            if !restarted.isEmpty || !owned.isEmpty { store.put(restarted + owned) }
            titles = store.titles
            return true
        } catch let error as ApiError where error.isAway {
            await waiting(placeholder.id)
            return false
        } catch let error as ApiError {
            fail(placeholder.id, error.key.nonEmpty ?? "err.libraryUnavailable")
            return false
        } catch where error is Stranger || error is CancellationError {
            await waiting(placeholder.id)
            return false
        } catch {
            fail(placeholder.id, "err.libraryUnavailable")
            return false
        }
    }

    private func browse(_ path: String, into found: inout [String: JSON], visited: inout Set<String>) async throws {
        guard visited.insert(path).inserted else { return }
        var skip = 0
        var total = 0
        repeat {
            let query = "limit=120&skip=\(skip)&path=" + Self.encoded(path)
            let page = try await ask("/api/library/browse?" + query)
            let items = page["items"].items
            total = page["total"].int ?? 0
            for row in items {
                switch row["kind"].string {
                case "file":
                    if let own = row["path"].text, isVideo(own) { found[own] = row }
                case "folder", "library":
                    if let own = row["path"].text, !own.isEmpty { try await browse(own, into: &found, visited: &visited) }
                default:
                    break
                }
            }
            skip += items.count
            guard !items.isEmpty else { break }
        } while skip < total
    }

    private func trail(to path: String) async throws -> [JSON] {
        let parts = path.split(separator: "/").map(String.init)
        var rows: [JSON] = []
        for depth in parts.indices {
            let parent = parts[..<depth].joined(separator: "/")
            let own = parts[...depth].joined(separator: "/")
            var skip = 0
            while true {
                let page = try await ask("/api/library/browse?limit=120&skip=\(skip)" + (parent.isEmpty ? "" : "&path=" + Self.encoded(parent)))
                if var row = page["items"].items.first(where: { $0["path"].string == own }) {
                    if row["kind"].string == "folder", let known = row["knownCount"].int ?? row["fileCount"].int {
                        row = row.with("knownCount", .number(Double(known)))
                    }
                    rows.append(row)
                    break
                }
                skip += page["items"].items.count
                guard !page["items"].items.isEmpty, skip < (page["total"].int ?? 0) else { throw ApiError(404, "err.libraryFileMissing") }
            }
        }
        return rows
    }

    private func catalogueMeta(_ request: JSON) async throws -> JSON {
        guard let id = request["id"].text else { return .null }
        let type = request["type"].text ?? "movie"
        do { return try await ask("/api/meta" + Self.parts(type, id)) }
        catch let error as ApiError where error.isAway { throw error }
        catch { return .null }
    }

    private func syntheticTrail(_ request: JSON, meta: JSON) -> [JSON] {
        let type = request["type"].text ?? "movie"
        let name = request["title"].text ?? meta["name"].text ?? "Video"
        // A media server's title that no catalogue knows lies here like a home video.
        let catalogueId = request["id"].text ?? request["videoId"].text, matched = catalogueId != nil
        let bound: [String: JSON] = [
            "titleType": matched ? (type == "movie" ? "movie" : "series") : .null, "titleId": catalogueId.map(JSON.string) ?? .null,
            "match": matched ? "matched" : "unmatched",
        ]
        let modified = PocketServer.stamp(now())
        let twin = request["twin"].int.map { " [\($0)]" } ?? ""
        let prefix = catalogueLibrary(type)
        let above = libraryRow(prefix)
        let description = meta["description"]
        let poster = meta["poster"].text ?? request["poster"].text
        let wide = meta["background"].text ?? request["background"].text
        if type == "movie" {
            let year = request["year"].words.nonEmpty ?? meta["year"].words.nonEmpty
            let folder = Self.safeName(year.map { name.hasSuffix("(\($0))") ? name : "\(name) (\($0))" } ?? name) + twin
            let folderPath = Self.join(prefix, folder)
            let file = folder + ".mp4"
            let path = Self.join(folderPath, file)
            let common: [String: JSON] = [
                "catalogName": matched ? .string(name) : .null, "description": description,
                "poster": poster.map(JSON.string) ?? .null, "wide": wide.map(JSON.string) ?? .null,
                "year": year.map(JSON.string) ?? .null,
            ].merging(bound) { $1 }
            return above + [
                JSON.object(["kind": "folder", "path": .string(folderPath), "name": .string(folder), "label": .string(folder),
                             "fileCount": 1, "knownCount": 1, "size": 0, "modified": .string(modified)].merging(common) { $1 }),
                JSON.object(["kind": "file", "path": .string(path), "label": .string(folder), "name": .string(folder),
                             "season": .null, "episode": .null, "size": 0, "modified": .string(modified)].merging(common) { $1 }),
            ]
        }
        let season = request["season"].int ?? 1
        let episode = request["episode"].int ?? 1
        let show = Self.safeName(name) + twin
        let seasonName = String(format: "Season %02d", season)
        let episodeName = request["episodeTitle"].text ?? episodeTitle(meta, videoId: request["videoId"].text, season: season, episode: episode)
        let file = String(format: "%@ S%02dE%02d.mp4", show, season, episode)
        let fallbackName = String(file.dropLast(4))
        let showPath = Self.join(prefix, show)
        let seasonPath = Self.join(showPath, seasonName)
        let path = Self.join(seasonPath, file)
        let picture = episodeStill(meta, videoId: request["videoId"].text, season: season, episode: episode), still = picture ?? poster
        let showCommon: [String: JSON] = [
            "catalogName": matched ? .string(name) : .null, "description": description,
            "poster": poster.map(JSON.string) ?? .null, "wide": wide.map(JSON.string) ?? .null, "year": meta["year"],
        ].merging(bound.filter { matched ? $0.key != "match" : true }) { $1 }
        // As in the server's listing, an episode says its own name and what happens in it, never the show's.
        let episodeCommon: [String: JSON] = [
            "titleType": bound["titleType"] ?? .null, "titleId": bound["titleId"] ?? .null,
            "description": episodeRow(meta, videoId: request["videoId"].text, season: season, episode: episode)?["overview"] ?? .null,
            "poster": still.map(JSON.string) ?? .null, "wide": (picture ?? wide).map(JSON.string) ?? .null,
        ]
        let aired = meta["videos"].items.filter { video in
            (video["season"].int ?? 0) > 0 && (video["released"].text.map { $0 <= modified } ?? true)
        }
        let all = max(1, aired.count), inSeason = max(1, aired.filter { $0["season"].int == season }.count)
        return above + [
            JSON.object(["kind": "folder", "path": .string(showPath), "name": .string(show), "label": .string(show),
                         "fileCount": 1, "knownCount": .number(Double(all)), "size": 0, "modified": .string(modified)].merging(showCommon) { $1 }),
            JSON.object(["kind": "folder", "path": .string(seasonPath), "name": .string(seasonName), "label": .string(seasonName),
                         "fileCount": 1, "knownCount": .number(Double(inSeason)), "size": 0, "modified": .string(modified)].merging(showCommon) { $1 }),
            JSON.object(["kind": "file", "path": .string(path), "label": .string(fallbackName), "name": .string(fallbackName),
                         "catalogName": episodeName.map(JSON.string) ?? .null, "season": .number(Double(season)), "episode": .number(Double(episode)),
                         "episodeName": episodeName.map(JSON.string) ?? .null, "size": 0, "modified": .string(modified)]
                .merging(episodeCommon) { $1 }),
        ]
    }

    private func catalogueIdentity(_ title: PocketTitle, trail: [JSON], meta: JSON) -> JSON {
        let item = trail.last ?? .null
        let request = title["wish"]
        let series = (request["type"].text ?? "movie") != "movie"
        let id = item["titleId"].text ?? ""
        let bound: JSON = id.isEmpty ? .null : [
            "type": series ? "series" : "movie", "id": .string(id), "name": series ? request["title"] : item["catalogName"],
            "season": series ? item["season"] : .null, "episode": series ? item["episode"] : .null,
        ]
        let key = series ? (title.showFolder?["path"] ?? item["path"]) : item["path"]
        let parsed: JSON = [
            "title": request["title"], "year": request["year"], "season": request["season"], "episode": request["episode"],
            "episodeTitle": request["episodeTitle"],
        ]
        return [
            "path": .string(title.path), "key": key, "file": true,
            "label": .string(String(title.path.split(separator: "/").last ?? "")), "kind": series ? "series" : "movie",
            "parsed": parsed, "match": id.isEmpty ? "unmatched" : "matched", "bound": bound,
        ]
    }

    private func catalogueWaiting(_ request: JSON, at: String) -> PocketTitle {
        let type = request["type"].text ?? "movie"
        let meta: JSON = ["name": request["title"]]
        let trail = syntheticTrail(request, meta: meta)
        var title = PocketTitle(path: trail.last?["path"].words ?? "", addedAt: at)
        title["trail"] = .array(trail)
        title["titleType"] = type == "movie" ? "movie" : "series"
        title["titleId"] = request["id"]
        return title
    }

    private func catalogueLibrary(_ type: String) -> String {
        let libraries = store.read("libraries").items
        guard libraries.count > 1 else { return "" }
        let wanted = type == "movie" ? "movie" : "series"
        let picked = libraries.first { ($0["kind"].text ?? $0["type"].text) == wanted } ?? libraries.first
        return picked?["id"].text ?? ""
    }

    /// With more libraries than one the first level lists them.
    private func libraryRow(_ id: String) -> [JSON] {
        guard !id.isEmpty, let library = store.read("libraries").items.first(where: { $0["id"].text == id }) else { return [] }
        return [["kind": "library", "libraryId": .string(id), "name": library["name"], "label": library["name"], "type": library["type"],
                 "enabled": true, "path": .string(id), "posters": [], "size": 0]]
    }

    private func libraryId(pointsTo trail: [JSON]) -> JSON {
        libraryId(of: trail.first?["path"].words ?? "")
    }

    private func libraryId(of path: String) -> JSON {
        let libraries = store.read("libraries").items
        return (libraries.first { path == $0["id"].words || path.hasPrefix($0["id"].words + "/") } ?? libraries.first)?["id"] ?? .null
    }

    private func episodeTitle(_ meta: JSON, videoId: String?, season: Int, episode: Int) -> String? {
        let video = episodeRow(meta, videoId: videoId, season: season, episode: episode)
        return video?["title"].text ?? video?["name"].text
    }

    private func episodeStill(_ meta: JSON, videoId: String?, season: Int, episode: Int) -> String? {
        episodeRow(meta, videoId: videoId, season: season, episode: episode)?["thumbnail"].text
    }

    private func episodeRow(_ meta: JSON, videoId: String?, season: Int, episode: Int) -> JSON? {
        let videos = meta["videos"].items
        return videos.first { videoId != nil && $0["id"].string == videoId }
            ?? videos.first { $0["season"].int == season && $0["episode"].int == episode }
    }

    // MARK: The file arrives

    private func heard(_ id: String, _ news: PocketNews) {
        guard let title = store.title(id) else {
            if case .arrived(let file, _, _) = news { try? FileManager.default.removeItem(at: file) }
            return
        }
        switch news {
        case .received(let bytes, let whole):
            received[id] = bytes
            cameAt = now()
            // The server only guesses the size of some files; the transfer itself knows it, or at least that the guess was too small.
            let size = whole ?? (bytes > title.size ? 0 : title.size)
            if size != title.size {
                var known = title
                known["size"] = .number(Double(size))
                put(known)
            }
        case .failed(let offline, let resuming):
            active.remove(id)
            let came = received[id] ?? 0
            // One that breaks at the same place every time would go on for ever.
            if resuming, title["ticket"]["url"].text != nil, title["cameTo"].int.map({ came > $0 }) ?? true {
                var waiting = title
                waiting["cameTo"] = .number(Double(came))
                waiting.state = .waiting
                waiting.reason = nil
                waiting["resume"] = true
                put(waiting)
                schedulePump()
            } else {
                Task { [weak self] in await self?.automatic(id, "err.downloadIncomplete", tries: offline ? 10 : 3) }
            }
        case .arrived(let file, let status, let length):
            active.remove(id)
            if status == 401 || status == 404 {
                try? FileManager.default.removeItem(at: file)
                if title["renewed"].isTrue {
                    Task { [weak self] in await self?.automatic(id, "err.downloadTicketExpired") }
                } else {
                    var again = title
                    again.state = .waiting
                    again.reason = nil
                    again["renewed"] = true
                    put(again)
                    schedulePump()
                }
                return
            }
            guard status == 200 || status == 206 else {
                try? FileManager.default.removeItem(at: file)
                Task { [weak self] in await self?.automatic(id, "err.downloadIncomplete") }
                return
            }
            let whole = (try? FileManager.default.attributesOfItem(atPath: file.path(percentEncoded: false)))?[.size] as? Int ?? 0
            // An add-on's word about the size of its file is only a word.
            let exact = isCatalogue(title) ? 0 : title["download"]["size"].int ?? 0
            let converted = title["converted"].bool ?? false
            guard whole > 0,
                  length.map({ status != 200 || $0 == whole }) ?? true,
                  converted || exact == 0 || exact == whole else {
                try? FileManager.default.removeItem(at: file)
                Task { [weak self] in await self?.automatic(id, "err.downloadIncomplete") }
                return
            }
            let place = store.file(title)
            do {
                _ = try store.prepare(id)
                try? FileManager.default.removeItem(at: place)
                try FileManager.default.moveItem(at: file, to: place)
            } catch {
                try? FileManager.default.removeItem(at: file)
                Task { [weak self] in await self?.automatic(id, "err.downloadIncomplete") }
                return
            }
            guard store.title(id) != nil else {
                try? FileManager.default.removeItem(at: place)
                return
            }
            var checking = title
            checking.state = .checking
            checking.reason = nil
            checking["size"] = .number(Double(whole))
            received[id] = whole
            put(checking)
            schedulePump()
            Task { [weak self] in await self?.check(id) }
        }
    }

    private func check(_ id: String) async {
        guard let title = store.title(id), title.state == .checking, looking.insert(id).inserted else { return }
        work += 1
        defer { (_, work) = (looking.remove(id), work - 1) }
        let file = store.file(title), converted = title["converted"].isTrue
        let (whole, trimmed) = await Task.detached {
            let whole = PocketFile.isWhole(file)
            return (whole, whole && converted ? PocketFile.trim(file) : nil)
        }.value
        guard store.title(id) != nil else { return }
        guard whole else {
            try? FileManager.default.removeItem(at: file)
            return await automatic(id, "err.downloadIncomplete")
        }
        let found = await look(file)
        guard store.title(id) != nil else { return }
        guard let found, found.playable else {
            try? FileManager.default.removeItem(at: store.file(title))
            return fail(id, "err.pocketUnplayable")
        }
        let promised = title["promised"].double ?? 0
        let short = promised - found.duration
        // Some files say they are a little longer than they are, and such a one comes as long the second time.
        let expected = promised <= 0 || short <= promised * 0.03
            && (short <= Self.slack || abs((title["measured"].double ?? 0) - found.duration) < 2)
        guard expected else {
            try? FileManager.default.removeItem(at: file)
            var again = title
            again["measured"] = .number(found.duration)
            put(again)
            return await automatic(id, "err.downloadIncomplete")
        }
        var ready = title
        var texts: [JSON] = []
        let metadata = title["texts"].items
        let folder = store.folder(of: id)
        for (number, cues) in found.texts.enumerated() where number < metadata.count {
            let words = PocketVTT.write(cues)
            guard !words.isEmpty else { continue }
            let name = "text-\(number).vtt"
            do { try Data(words.utf8).write(to: folder.appending(path: name), options: .atomic) }
            catch { fail(id, "err.downloadIncomplete"); return }
            var row: [String: JSON] = ["lang": metadata[number]["lang"], "file": .string(name)]
            if !metadata[number]["title"].isNull { row["title"] = metadata[number]["title"] }
            if metadata[number]["forced"].isTrue { row["forced"] = true }
            texts.append(.object(row))
        }
        ready["subtitles"] = .array(ready["subtitles"].items + texts)
        ready["duration"] = .number(found.duration)
        ready["picture"] = found.picture
        ready.state = .ready
        ready.reason = nil
        ready["readyAt"] = .string(PocketServer.stamp(now()))
        ready["tries"] = .null
        ready["failures"] = .null
        ready["renewed"] = .null
        ready["resume"] = .null
        ready["cameTo"] = .null
        if let trimmed { ready["size"] = .number(Double(trimmed)) }
        ready["measured"] = .null
        active.remove(id)
        // Known before the first start, or a film begun elsewhere would start over here and win as the newer one.
        await Self.wait(seconds: placePatience) { await self.readPlace(of: ready, timeout: 5) }
        received[id] = nil
        guard store.title(id) != nil else { return }
        guard !put(ready) else { return }
        // Said to be ready and not written down, it would be gone after the next start.
        try? FileManager.default.removeItem(at: file)
        fail(id, "err.noSpace")
    }

    /// Finishes what came while the app was not running; until it is asked, the system does not say that it has anything.
    /// Asks no server, so it works without a network too.
    public func takeIn() async {
        guard !retired, store.titles.contains(where: { $0.state == .loading || $0.state == .checking }) else { return }
        // Being asked what it carries, the system hands over what it has finished, a moment after it answers.
        let running = await carrier.carried()
        guard !retired else { return }
        // Known here too, or a permission taken back before the server answers would not reach them.
        for (id, mobile) in running {
            guard var title = store.title(id), title.state == .loading else { continue }
            active.insert(id)
            guard title["mobile"].bool != mobile else { continue }
            title["mobile"] = .bool(mobile)
            put(title)
        }
        for _ in 0..<10 where !store.titles.contains(where: { $0.state == .checking }) { try? await Task.sleep(for: .milliseconds(50)) }
        for title in store.titles where title.state == .checking && !looking.contains(title.id) { await check(title.id) }
        while !looking.isEmpty, !Task.isCancelled { try? await Task.sleep(for: .milliseconds(50)) }
    }

    private func waiting(_ id: String) async {
        guard var title = store.title(id) else { return }
        title.state = .waiting
        title.reason = nil
        received[id] = nil
        put(title)
    }

    private func automatic(_ id: String, _ reason: String, tries most: Int = 3) async {
        guard var title = store.title(id) else { return }
        let tries = (title["tries"].int ?? 0) + 1
        if tries >= most {
            fail(id, reason)
            return
        }
        title["tries"] = .number(Double(tries))
        title["cameTo"] = .null
        title.state = .waiting
        title.reason = nil
        received[id] = nil
        put(title)
        await pump()
    }

    private func fail(_ id: String, _ reason: String) {
        guard var title = store.title(id) else { return }
        title.state = .failed
        title.reason = reason
        title["failedAt"] = .string(PocketServer.stamp(now()))
        title["failures"] = .number(Double((title["failures"].int ?? 0) + 1))
        title["resume"] = .null
        title["cameTo"] = .null
        received[id] = nil
        active.remove(id)
        // The part that came would take up room and nobody would come back for it.
        carrier.stop(id)
        put(title)
        schedulePump()
    }

    // MARK: Server catch-up

    /// One sending at a time, so that nothing is told twice.
    private func sendEvents() async {
        while let sending { await sending.value }
        let work = Task {
            await deliverEvents()
            sending = nil
        }
        sending = work
        await work.value
    }

    private func deliverEvents() async {
        let snapshot = store.read("events").items
        var at = 0
        while at < snapshot.count {
            let batch = snapshot[at..<min(at + 500, snapshot.count)].map { event in
                JSON.object(["id": event["id"], "kind": event["kind"], "key": event["key"], "at": event["at"], "body": event["body"]])
            }
            at += batch.count
            do {
                let answer = try await ask("/api/progress/offline", ["events": .array(batch), "now": .string(PocketServer.stamp(now()))])
                let answered = Set(answer["results"].items.filter { $0["outcome"].words != "retry" }.compactMap { $0["id"].text })
                store.change("events") { rows in
                    .array(rows.items.filter { !answered.contains($0["id"].words) })
                }
                // The server has these places or something newer, so its silence about one later means that it was cleared.
                let taken = Set(answer["results"].items.filter { ["applied", "older"].contains($0["outcome"].words) }.compactMap { $0["id"].text })
                let places = Set(batch.filter { $0["kind"].string == "progress" && taken.contains($0["id"].words) }.map { $0["at"].words })
                if !places.isEmpty {
                    store.change("progress") { rows in
                        guard case .object(let known) = rows else { return rows }
                        return .object(known.mapValues { row in
                            places.contains(row["updatedAt"].words) && !row["finished"].isTrue ? row.with("served", true) : row
                        })
                    }
                }
                for key in store.read("keep-progress").fields?.keys.sorted() ?? [] {
                    let stillSpoken = store.read("events").items.contains { $0["key"].words == key }
                    guard !stillSpoken else { continue }
                    let used = store.titles.contains { progressKeys($0).contains(key) }
                    if !used { store.change("progress") { rows in
                        guard case .object(var known) = rows else { return rows }
                        known[key] = nil
                        return .object(known)
                    } }
                    store.change("keep-progress") { rows in
                        guard case .object(var known) = rows else { return rows }
                        known[key] = nil
                        return .object(known)
                    }
                }
            } catch {
                return
            }
        }
    }

    /// The place the server knows, read just before a film of this device starts while the server is there.
    public func refreshPlace(_ key: String) async {
        guard !retired, let title = store.spoken(key)?.title else { return }
        await report()
        await readPlace(of: title, timeout: 5)
    }

    private func readPlace(of title: PocketTitle, timeout: TimeInterval = 20) async {
        await readPlaces(of: [title], timeout: timeout)
    }

    @ObservationIgnored private var legacyProgress = false

    private func readPlaces(of asked: [PocketTitle], timeout: TimeInterval = 20) async {
        guard !asked.isEmpty else { return }
        let progress = store.read("progress"), sessionTurn = client.cookiesTurn
        var seen = Set<String>()
        let keys = asked.flatMap { [$0.progressKey, "file:" + $0.path] }.filter { seen.insert($0).inserted }
        var found: [String: JSON] = [:]
        for start in stride(from: 0, to: keys.count, by: 100) {
            guard !retired, !Task.isCancelled, sessionTurn == client.cookiesTurn else { return }
            if legacyProgress { break }
            let chunk = keys[start..<min(start + 100, keys.count)]
            do {
                let answer = try await client.json("/api/progress/batch", ["keys": .array(chunk.map(JSON.string))],
                                                   timeout: timeout, turn: try await session())
                for item in answer["items"].items {
                    guard let key = item["key"].text, chunk.contains(key), found[key] == nil,
                          let row = item.fields?["progress"], row.isNull || row["updatedAt"].text != nil else { continue }
                    found[key] = row
                }
            } catch let error as ApiError where [403, 404, 405].contains(error.status) {
                legacyProgress = true
            } catch let error as ApiError where [400, 413].contains(error.status) {
                continue
            } catch {
                // A server outage must not fan out into one retry per key.
                Comparison.current?.isWhole = false
                return
            }
        }
        for key in keys where found[key] == nil {
            guard !retired, !Task.isCancelled, sessionTurn == client.cookiesTurn else { return }
            found[key] = try? await ask("/api/progress/" + Self.encoded(key), timeout: timeout)
        }
        let remote = await readRemotePlaces(of: asked, timeout: timeout)
        let requested = Dictionary(asked.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        for one in remote {
            for id in one.titles {
                guard let title = requested[id], let row = one.row,
                      let current = store.title(id), current.progressKey == title.progressKey, current.path == title.path else { continue }
                let key = title.progressKey
                if (found[key]?["updatedAt"].words ?? "") <= row["updatedAt"].words { found[key] = row }
            }
        }
        guard !retired, !Task.isCancelled, sessionTurn == client.cookiesTurn else { return }
        var renamed: [PocketTitle] = []
        store.change("progress") { rows in
            var known = rows.fields ?? [:]
            let events = store.read("events").items
            let unchanged = asked.filter { title in
                guard let current = store.title(title.id) else { return false }
                if current.progressKey != title.progressKey { renamed.append(current); return false }
                return current.path == title.path
            }
            // All copies share one position. Compare their file aliases before changing it.
            for (key, copies) in Dictionary(grouping: unchanged, by: \.progressKey) {
                let before = progress[key]
                guard rows[key] == before else { continue }
                let aliases = [key] + copies.map { "file:" + $0.path }
                let mine = copies.reduce(into: Set<String>()) { $0.formUnion(progressKeys($1)) }
                let told = events.filter { mine.contains($0["key"].words) }.map { $0["at"].words }.max()
                let row = aliases.compactMap { found[$0] }.filter { !$0.isNull }
                    .max { $0["updatedAt"].words < $1["updatedAt"].words }
                if let row {
                    if let told, row["updatedAt"].words < told { continue }
                    if row["updatedAt"].words >= before["updatedAt"].words || before["served"].isTrue && told == nil {
                        if row["remoteClear"].isTrue {
                            if row["updatedAt"].words >= before["updatedAt"].words { known[key] = nil }
                        } else {
                            known[key] = row.with("key", .string(key)).with("served", true)
                        }
                    }
                } else if before["served"].isTrue, told == nil, aliases.allSatisfy({ found[$0] != nil }) {
                    known[key] = nil
                }
            }
            return .object(known)
        }
        for one in remote {
            for id in one.titles {
                guard let title = requested[id], let current = store.title(id),
                      current.progressKey == title.progressKey, current.path == title.path,
                      current["offlineRemote"] != one.binding else { continue }
                var bound = current
                bound["offlineRemote"] = one.binding
                if !store.put(bound) { Comparison.current?.isWhole = false }
            }
        }
        if !renamed.isEmpty { await readPlaces(of: renamed, timeout: timeout) }
    }

    /// Reads the account's own remote record for a downloaded original. Only the server-issued
    /// key is stored as its identity; old servers without the read route simply keep generic
    /// account progress. These reads run at comparison time, never for every playback tick.
    private func readRemotePlaces(of asked: [PocketTitle], timeout: TimeInterval) async
        -> [(titles: [String], row: JSON?, binding: JSON)] {
        var order: [String] = []
        var groups: [String: (reference: JSON, titles: [String])] = [:]
        for title in asked {
            guard let reference = remoteReference(title) else { continue }
            let id = reference["libraryId"].words + "\u{0}" + reference["itemId"].words
            if groups[id] == nil {
                order.append(id)
                groups[id] = (reference, [title.id])
            } else {
                groups[id]!.titles.append(title.id)
            }
        }
        var found: [(titles: [String], row: JSON?, binding: JSON)] = []
        let sessionTurn = client.cookiesTurn
        let bound = order.compactMap { groups[$0] }.filter { $0.reference["progressKey"].text != nil }
        func add(_ group: (reference: JSON, titles: [String]), _ answer: JSON) {
            guard let key = stableRemoteKey(answer["key"].text),
                  group.reference["progressKey"].text.map({ $0 == key }) ?? true else { return }
            let binding = group.reference.with("progressKey", .string(key))
            var row: JSON?
            if let position = answer["position"].double, let duration = answer["duration"].double,
               position >= 0, duration >= 0, let stamp = answer["updatedAt"].text, PocketServer.date(stamp) != nil,
               group.reference["mediaSourceId"].isNull || answer["mediaSourceId"].isNull ||
               group.reference["mediaSourceId"] == answer["mediaSourceId"] {
                if position >= 5, duration > 0, position / duration < PocketServer.done, !answer["watched"].isTrue {
                    row = ["position": .number(position), "duration": .number(duration), "updatedAt": .string(stamp)]
                } else {
                    row = ["remoteClear": true, "updatedAt": .string(stamp)]
                }
            }
            found.append((group.titles, row, binding))
        }
        for start in stride(from: 0, to: bound.count, by: 100) {
            guard !retired, !Task.isCancelled, sessionTurn == client.cookiesTurn, !legacyProgress else { return found }
            let chunk = bound[start..<min(start + 100, bound.count)]
            do {
                let reply = try await client.json("/api/progress/batch", ["keys": [], "remote": .array(chunk.map(\.reference))],
                                                  timeout: timeout, turn: try await session())
                guard let answers = reply["remote"].list, answers.count == chunk.count else { return found }
                for (group, answer) in zip(chunk, answers) { add(group, answer) }
            } catch {
                Comparison.current?.isWhole = false
                return found
            }
        }
        // Older downloads need one authenticated lookup to learn their stable identity.
        for id in order {
            guard !retired, !Task.isCancelled, sessionTurn == client.cookiesTurn, let group = groups[id] else { break }
            guard group.reference["progressKey"].isNull else { continue }
            let library = group.reference["libraryId"].words, item = group.reference["itemId"].words
            do {
                let answer = try await ask("/api/remote-libraries" + Self.parts(library, "items", item, "state"), timeout: timeout)
                add(group, answer)
            } catch let error as ApiError where [400, 403, 404, 405].contains(error.status) {
                continue
            } catch {
                Comparison.current?.isWhole = false
                break
            }
        }
        return found
    }

    /// The store took over what this account had here under another address of the server.
    private func reread() {
        mobileAllowed = store.read("mobile").isTrue
        staysLit = store.read("lit").isTrue
        titles = store.titles
        rules = store.read("rules").items.compactMap(PocketRule.init)
        lists = store.read("lists").items.compactMap(PocketList.init)
        trip = PocketTrip(store.read("trip"))
        active.formIntersection(titles.map(\.id))
    }

    /// The account and what surrounds the films. Read whenever the server is there.
    public func readServer() async throws {
        let account = try await ask("/api/auth/me")
        guard !retired else { throw Stranger() }
        guard mine(account) else {
            turn = .min
            throw Stranger()
        }
        store.write("account", account)
        store.forgetReplaced(by: account)
        if store.join(account) { reread() }
        store.write("settings", try await ask("/api/settings"))
        store.write("libraries", try await ask("/api/libraries"))
        for name in ["languages", "views"] {
            if let value = try? await ask("/api/" + name) { store.write(name, value) }
        }
    }

    // MARK: Helpers

    /// Lets the work go on by itself when it takes longer.
    public static func wait(seconds: Double, for work: @escaping @MainActor () async -> Void) async {
        await withCheckedContinuation { waiting in
            var waits = true
            let go = { if waits { waits = false; waiting.resume() } }
            Task { @MainActor in await work(); go() }
            Task { @MainActor in try? await Task.sleep(for: .seconds(seconds)); go() }
        }
    }

    private struct Gone: Error {}
    /// Somebody else is signed in now, and this device's things of one account are none of theirs.
    private struct Stranger: Error {}

    /// Another account came. What the system already carries still arrives, nothing new is asked for.
    public func retire() {
        retired = true
        later?.cancel()
        later = nil
        stranded?.cancel()
        stranded = nil
    }

    private func mine(_ account: JSON) -> Bool {
        let known = store.read("account")["id"]
        return known.isNull || known == account["id"]
    }

    /// The session cookie belongs to whoever is signed in, so after every change of it the server is asked who that is.
    private func session() async throws -> Int {
        guard !retired else { throw Stranger() }
        let now = client.cookiesTurn
        guard now != turn else { return now }
        guard mine(try await client.json("/api/auth/me", turn: now)), !retired else { throw Stranger() }
        turn = now
        return now
    }

    private func ask(_ path: String, _ body: JSON? = nil, timeout: TimeInterval = 20) async throws -> JSON {
        do { return try await client.json(path, body, timeout: timeout, turn: try await session()) }
        catch {
            // Not found and not allowed are answers too.
            if ![403, 404].contains((error as? ApiError)?.status) { Comparison.current?.isWhole = false }
            throw error
        }
    }

    private func bytes(_ path: String, timeout: TimeInterval = 20) async throws -> Data {
        try await client.data(path, timeout: timeout, turn: try await session())
    }

    /// Still waits for its turn. A transfer the system finished meanwhile may have brought it.
    private func alive(_ id: String) -> Bool { store.title(id)?.state == .waiting }

    /// Work on a title takes a while, and whose it is may have changed meanwhile.
    @discardableResult private func put(_ title: PocketTitle) -> Bool {
        var title = title
        if let current = store.title(title.id) { (title["rule"], title["seenAt"]) = (current["rule"], current["seenAt"]) }
        let written = store.put(title)
        titles = store.titles
        return written
    }

    private func retry(_ title: PocketTitle) -> PocketTitle {
        var retry = title
        retry.state = .waiting
        retry.reason = nil
        retry["tries"] = .null
        retry["renewed"] = .null
        retry["resume"] = .null
        return retry
    }

    private func isCatalogue(_ title: PocketTitle) -> Bool { title.isCatalogue }
    private func isLibrary(_ title: PocketTitle) -> Bool { title["wish"]["kind"].string == "library" }

    private func progressKeys(_ title: PocketTitle) -> Set<String> {
        var keys: Set<String> = [title.progressKey, "file:" + title.path]
        if let (type, id) = title.subject { keys.insert(type + ":" + id) }
        if let key = remoteReference(title)?["progressKey"].text { keys.insert(key) }
        return keys
    }

    private func stableRemoteKey(_ key: String?) -> String? {
        guard let key, key.hasPrefix("remote:"), key.count == 71 else { return nil }
        let hex = CharacterSet(charactersIn: "0123456789abcdef")
        guard key.dropFirst(7).unicodeScalars.allSatisfy({ hex.contains($0) }) else { return nil }
        return key
    }

    private func stableRemote(_ remote: JSON) -> JSON? {
        guard let key = stableRemoteKey(remote["progressKey"].text),
              let library = remote["libraryId"].text, !library.isEmpty,
              let item = remote["itemId"].text, !item.isEmpty else { return nil }
        var kept: [String: JSON] = ["libraryId": .string(library), "itemId": .string(item), "progressKey": .string(key)]
        if let source = remote["mediaSourceId"].text, !source.isEmpty { kept["mediaSourceId"] = .string(source) }
        return .object(kept)
    }

    private func remoteReference(_ title: PocketTitle) -> JSON? {
        if let stable = stableRemote(title["offlineRemote"]) { return stable }
        let remote = title["wish"]["remote"]
        guard let library = remote["libraryId"].text, !library.isEmpty,
              let item = remote["itemId"].text, !item.isEmpty else { return nil }
        return ["libraryId": .string(library), "itemId": .string(item)]
    }

    private func showName(_ title: PocketTitle) -> String? {
        guard title.episode != nil else { return nil }
        return title.showFolder?["catalogName"].text ?? title.showFolder?["label"].text ?? title.showFolder?["name"].text
    }

    nonisolated static func encoded(_ words: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        return words.addingPercentEncoding(withAllowedCharacters: allowed) ?? words
    }

    private static func parts(_ parts: String...) -> String {
        parts.map { "/" + encoded($0) }.joined()
    }

    private static func join(_ first: String, _ second: String) -> String {
        first.isEmpty ? second : first + "/" + second
    }

    private static func safeName(_ value: String) -> String {
        let forbidden = CharacterSet(charactersIn: "\u{00}\u{01}\u{02}\u{03}\u{04}\u{05}\u{06}\u{07}\u{08}\u{09}\u{0a}\u{0b}\u{0c}\u{0d}\u{0e}\u{0f}\u{10}\u{11}\u{12}\u{13}\u{14}\u{15}\u{16}\u{17}\u{18}\u{19}\u{1a}\u{1b}\u{1c}\u{1d}\u{1e}\u{1f}/:*?\"<>|\\")
        let cleaned = value.precomposedStringWithCanonicalMapping
            .components(separatedBy: forbidden).joined(separator: " ")
            .split(whereSeparator: \.isWhitespace).filter { !$0.allSatisfy { $0 == "." } }.joined(separator: " ")
            .trimmingCharacters(in: CharacterSet(charactersIn: ". "))
        return String(cleaned.prefix(150)).trimmingCharacters(in: .whitespaces).nonEmpty ?? "video"
    }

    private func isVideo(_ path: String) -> Bool {
        let suffix = path.split(separator: ".").last.map { $0.lowercased() } ?? ""
        return ["mkv", "mp4", "avi", "m4v", "mov", "webm", "ts", "m2ts", "wmv", "flv", "mpg", "mpeg"].contains(suffix)
    }

    private func subtitles(_ listed: [JSON]) -> [JSON] {
        let raw = Preferences(answer: store.read("settings")).raw
        let wanted = [raw["subtitleLanguage"].words, raw["secondSubtitleLanguage"].words]
            .compactMap(languageCode)
            .reduce(into: [String]()) { rows, code in if !rows.contains(code) { rows.append(code) } }
        var picked: [JSON] = []
        var used = Set<Int>()
        for code in wanted {
            if let (index, row) = listed.enumerated().first(where: { !used.contains($0.offset) && languageCode($0.element["lang"].words) == code }) {
                used.insert(index)
                picked.append(row)
            }
        }
        return picked
    }

    private func languageCode(_ raw: String?) -> String? {
        guard let short = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            .split(whereSeparator: { $0 == "-" || $0 == "_" }).first.map(String.init), short != "none" else { return nil }
        let known = ["cz": "cs", "ces": "cs", "cze": "cs", "czech": "cs", "eng": "en", "english": "en",
                     "ger": "de", "deu": "de", "german": "de", "deutsch": "de", "spa": "es", "spanish": "es", "espanol": "es",
                     "fre": "fr", "fra": "fr", "french": "fr", "francais": "fr", "ita": "it", "italian": "it",
                     "pol": "pl", "polish": "pl", "por": "pt", "portuguese": "pt", "rus": "ru", "russian": "ru",
                     "slo": "sk", "slk": "sk", "slovak": "sk", "ukr": "uk", "ukrainian": "uk"]
        if let code = known[short] { return code }
        return Locale.LanguageCode(short).identifier(.alpha2)?.lowercased() ?? short
    }
}

private extension JSON {
    var idText: String? { self == .null ? nil : words }
}

private extension String {
    var nonEmpty: String? {
        let value = trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}
