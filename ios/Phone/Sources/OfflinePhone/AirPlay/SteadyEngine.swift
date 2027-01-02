import Foundation
import OfflineCore
import OfflineEngine

@MainActor
public final class SteadyEngine: Engine {
    public var happened: (EngineEvent) -> Void = { _ in }
    public var isAway = false {
        didSet {
            if isAway, !oldValue {
                connectedAt = clock()
                reopenings = 0
            } else if !isAway {
                clearSoundReturn()
            }
        }
    }

    var duration = 0.0
    /// What was asked of the player and where it got, for the server's log.
    var tells: (String) -> Void = { _ in }
    /// Whether the film is in HDR. Apple's player shows such a picture with subtitles in its list only on a screen with HDR.
    var isHDR: () -> Bool = { false }
    /// Whether anybody wants to read them.
    var wantsTexts: () -> Bool = { true }
    /// The television does not show the film with subtitles; `sure` when it had the film ready. True when somebody else opens it another way.
    var refusedTexts: (_ sure: Bool) -> Bool = { _ in false }
    /// How many seconds of this stream the server has handed out.
    var delivered: () async -> Double = { 0 }
    var textsRefused = false
    /// Another stream is being prepared, so what happens to this one does not matter any more.
    private var replaced = false
    /// And it must not reach the television either.
    private var held = false
    /// The television plays HDR together with subtitles.
    var tookTexts: () -> Void = {}
    private var stood: (place: Double, since: Double, ready: Double?)?
    /// What the player really got, where that is not the address itself.
    private var opened: URL?
    private var asked = false

    private let inner: any Engine
    private let file: (URL) -> URL?
    private let clock: () -> Double
    private let wait: (Double) async -> Void
    private var openedAt = 0.0
    private var connectedAt: Double?
    private var reopenings = 0
    private var opening = 0
    private var closed = false
    private var address: URL?
    private var cookies: [HTTPCookie] = []
    private var sound: Int?
    private var wanted = false
    private var picture = true
    private var currentPlace = 0.0
    private var waiting = false
    private var actuallyPlaying = false
    private var recovery: Task<Void, Never>?
    private var watching: Task<Void, Never>?
    private var stuck = StuckWatch()
    private var move: Move?
    private var returnUntil: Double?
    private var returnPlace = 0.0
    private var returning = false

    /// A move in a file of the server. A television may play on where it was, as if nobody had asked.
    private struct Move {
        let from: Double, to: Double, at: Double
        var ignoredSince: Double?
    }
    private static let ignoredFor = 3.0
    /// A television may first have to switch itself to HDR.
    private static let refusedFor = 8.0
    private static let unreadyFor = 15.0
    /// So much of the film is enough to start with.
    private static let plenty = 5.0

    public init(_ inner: any Engine, file: @escaping (URL) -> URL?, clock: @escaping () -> Double, wait: @escaping (Double) async -> Void) {
        (self.inner, self.file, self.clock, self.wait) = (inner, file, clock, wait)
        inner.happened = { [weak self] event in self?.heard(event) }
    }

    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        guard !closed else { return }
        self.address = url
        self.cookies = cookies
        self.sound = sound
        wanted = playing
        self.picture = picture
        currentPlace = at
        waiting = false
        actuallyPlaying = playing
        recovery?.cancel()
        recovery = nil
        reopenings = 0
        openedAt = clock()
        opening += 1
        stuck = StuckWatch()
        move = nil
        stood = nil
        (replaced, held) = (false, false)
        clearSoundReturn()
        let local = file(url)
        tells("open \(url.pathExtension == "m3u8" ? "list" : "file") \(Int(at))")
        asked = false
        opened = local ?? list(url)
        inner.open(opened ?? url, cookies: local == nil ? cookies : [], at: at, sound: sound, playing: playing, picture: picture)
        watch(opening)
    }

    public func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) {
        open(url, cookies: cookies, at: at, sound: sound, playing: playing, picture: true)
    }

    public func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {
        guard !closed else { return }
        happened(.unreadable)
    }

    public func play() {
        guard !closed else { return }
        wanted = true
        actuallyPlaying = true
        if !held { inner.play() }
    }

    public func pause() {
        guard !closed else { return }
        wanted = false
        actuallyPlaying = false
        inner.pause()
    }

    public func seek(_ at: Double, exact: Bool) {
        guard !closed else { return }
        let plain = address.map { $0.pathExtension != "m3u8" && file($0) == nil } == true
        move = isAway && plain && abs(at - (move?.from ?? currentPlace)) > 5 ? Move(from: move?.from ?? currentPlace, to: at, at: move?.at ?? clock()) : nil
        currentPlace = at
        if stood?.since != .infinity { stood = nil }
        tells("move \(Int(at))")
        asked = true
        if returnUntil != nil {
            returnPlace = at
            returning = false
        }
        inner.seek(at, exact: exact)
    }

    public func setSpeed(_ speed: Double) {
        guard !closed else { return }
        inner.setSpeed(speed)
    }

    public func takeSound(_ index: Int) -> Bool {
        guard !closed, inner.takeSound(index) else { return false }
        sound = index
        if isAway {
            returnPlace = currentPlace
            returnUntil = clock() + 6
            returning = false
        }
        return true
    }

    public func takeSubtitle(_ index: Int?) {
        guard !closed else { return }
        inner.takeSubtitle(index)
    }

    public func close() {
        guard !closed else { return }
        closed = true
        opening += 1
        recovery?.cancel()
        recovery = nil
        watching?.cancel()
        watching = nil
        inner.close()
    }

    public var place: Double? { inner.place }
    /// A film that another one is about to replace does not count.
    public var isReady: Bool { !replaced && inner.isReady }
    public var realSpeed: Double { inner.realSpeed }

    private func heard(_ event: EngineEvent) {
        guard !closed else { return }
        if recovery != nil, (event == .unreadable || event == .lost) { return }
        if recover(event) { return }
        switch event {
        case .time(let time):
            guard !duringSoundReturn(time), !moveIgnored(time) else { return }
            currentPlace = time
            if asked { tells("at \(Int(time))") }
            asked = false
            happened(event)
        case .waiting(let value):
            waiting = value
            happened(event)
        case .playing(let value):
            actuallyPlaying = value
            happened(event)
        case .ended:
            if let until = returnUntil, clock() <= until, isAway, !nearEnd {
                reopenNow()
            } else {
                happened(event)
            }
        case .unreadable, .lost:
            happened(event)
        default:
            happened(event)
        }
    }

    /// True when this failure was taken over by a reopening.
    private func recover(_ event: EngineEvent) -> Bool {
        if replaced, event == .unreadable || event == .lost { return true }
        guard event == .unreadable || event == .lost, recovery == nil, reopenings < 3 else { return false }
        let now = clock()
        let recent = now - openedAt < 20 || connectedAt.map { now - $0 < 20 } == true
        guard recent else { return false }
        let after: Double = [0.5, 1.5, 3][reopenings]
        reopenings += 1
        let mine = opening
        recovery = Task { [weak self] in
            guard let self else { return }
            await wait(after)
            guard !Task.isCancelled, !closed, opening == mine else { return }
            recovery = nil
            reopenNow()
        }
        return true
    }

    private func reopenNow() {
        guard !closed, let address else { return }
        actuallyPlaying = wanted
        tells("open again")
        let local = file(address)
        // Better without subtitles than not at all.
        let list = reopenings == 3 ? SystemEngine.withoutTexts(address) ?? address : list(address)
        opened = local ?? list
        inner.open(opened ?? address, cookies: local == nil ? cookies : [], at: currentPlace, sound: sound, playing: wanted, picture: picture)
    }

    /// The list to open, without the subtitles where they would only stop the film.
    private func list(_ address: URL) -> URL {
        isHDR() && (textsRefused || !wantsTexts()) ? SystemEngine.withoutTexts(address) ?? address : address
    }

    /// Nothing is opened again until the next film comes.
    func willBeReplaced(holding: Bool) {
        (replaced, held) = (true, holding)
        if holding { inner.pause() }
        recovery?.cancel()
        recovery = nil
    }

    /// Another output took the film, so what the last one did with it says nothing.
    func outputChanged() {
        if stood?.since != .infinity { stood = nil }
    }

    /// Apple's player refused the list aloud. True when the film is opened another way.
    func heardRefusal() -> Bool {
        if replaced { return true }
        guard isAway, isHDR(), let address, let bare = SystemEngine.withoutTexts(address) else { return false }
        tells("refused with subtitles, said so")
        if refusedTexts(true) { return true }
        (textsRefused, opened) = (true, bare)
        return false
    }

    /// Other subtitles were chosen, or another television. Opens the film again where that changes the list.
    func textsChanged(refused: Bool? = nil) {
        if let refused { textsRefused = refused }
        guard !closed, let address, file(address) == nil, list(address) != opened else { return }
        (stood, stuck, openedAt) = (nil, StuckWatch(), clock())
        reopenNow()
    }

    /// A television that refuses an HDR picture says nothing about it. The film only never starts to move.
    private func looksRefused() async -> Bool {
        guard isAway, wanted, isHDR(), let address, file(address) == nil else {
            stood = nil
            return false
        }
        let place = inner.place ?? currentPlace, now = clock()
        guard let known = stood else {
            stood = (place, now, inner.isReady ? now : nil)
            return false
        }
        // The film may begin a little beside the place asked for, which is no movement yet.
        if abs(place - known.place) > 1 {
            if known.since != .infinity, inner.isReady, opened != SystemEngine.withoutTexts(address) { tookTexts() }
            stood?.since = .infinity
        }
        if known.ready == nil, inner.isReady { stood?.ready = now }
        let waited = now - (stood?.since ?? now)
        if waited >= Self.unreadyFor || stood?.since != .infinity && now - (stood?.ready ?? now) >= Self.refusedFor { return true }
        // Not ready, though it has enough to start with: the server is not what holds it.
        guard waited >= Self.refusedFor, await delivered() >= Self.plenty, stood != nil, stood?.since != .infinity, !replaced, !closed,
              abs((inner.place ?? currentPlace) - known.place) <= 1 else { return false }
        stood?.ready = known.since
        return true
    }

    /// First without the subtitles, whose list has to name HDR. Then the server makes an ordinary picture of it.
    private func takeRefusal() {
        let sure = stood?.ready != nil
        stood = nil
        if let address, let bare = SystemEngine.withoutTexts(address), opened != bare {
            tells("refused with subtitles")
            if !refusedTexts(sure) { textsChanged(refused: true) }
        } else {
            tells("refused in HDR")
            happened(.unreadable)
        }
    }

    private var nearEnd: Bool {
        duration > 0 && currentPlace >= max(0, duration - 2)
    }

    /// True while the film plays on at the place it was to leave. When that lasts, the server makes a stream of it, and in a stream the move works.
    private func moveIgnored(_ time: Double) -> Bool {
        guard var now = move else { return false }
        guard isAway, abs(time - now.to) > min(5, abs(now.to - now.from) / 3), time > now.from - 2, time < now.from + clock() - now.at + 2 else {
            move = nil
            return false
        }
        let since = now.ignoredSince ?? clock()
        now.ignoredSince = since
        move = now
        if clock() - since >= Self.ignoredFor {
            move = nil
            tells("move ignored at \(Int(time))")
            happened(.unreadable)
        }
        return true
    }

    private func duringSoundReturn(_ time: Double) -> Bool {
        guard isAway, let until = returnUntil, clock() <= until else {
            clearSoundReturn()
            return false
        }
        if time < returnPlace - 1.5 {
            if !returning {
                returning = true
                inner.seek(returnPlace, exact: true)
            }
            return true
        }
        if time >= returnPlace - 1.5 {
            returning = false
            returnPlace = max(returnPlace, time)
        }
        return false
    }

    private func clearSoundReturn() {
        returnUntil = nil
        returning = false
    }

    private func watch(_ mine: Int) {
        watching?.cancel()
        watching = Task { [weak self] in
            guard let self else { return }
            while !Task.isCancelled {
                await wait(1)
                guard !Task.isCancelled, !closed, opening == mine else { return }
                if replaced { continue }
                if await looksRefused() {
                    guard opening == mine else { return }
                    takeRefusal()
                    continue
                }
                let active = wanted && actuallyPlaying && inner.isReady && !waiting
                if !active {
                    stuck.opened()
                    continue
                }
                guard let step = stuck.look(now: clock(), position: inner.place ?? currentPlace, playing: true, failed: false) else { continue }
                switch step {
                case .nudge:
                    tells("stands")
                    inner.seek(currentPlace, exact: true)
                    inner.play()
                case .reopen:
                    reopenNow()
                case .giveUp:
                    happened(.lost)
                }
            }
        }
    }
}

private struct StuckWatch {
    enum Step {
        case nudge, reopen, giveUp
    }

    private var last: Double?
    private var since = 0.0
    private var movingSince: Double?
    private var tries = 0

    mutating func opened() {
        last = nil
        movingSince = nil
    }

    mutating func look(now: Double, position: Double, playing: Bool, failed: Bool) -> Step? {
        guard playing else {
            opened()
            return nil
        }
        guard let last, abs(position - last) < 0.05 else {
            if last != nil {
                let start = movingSince ?? now
                movingSince = start
                if now - start >= 5 { tries = 0 }
            }
            last = position
            since = now
            return nil
        }
        movingSince = nil
        guard now - since >= (failed ? 2 : 4) else { return nil }
        since = now
        tries += 1
        switch tries {
        case 1: return failed ? .reopen : .nudge
        case 2: return .reopen
        case 3: return .giveUp
        default: return nil
        }
    }
}
