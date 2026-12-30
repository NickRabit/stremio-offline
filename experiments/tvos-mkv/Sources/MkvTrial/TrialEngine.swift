import Foundation
import OfflineCore

/// Two engines behind one door, never both open. The usual engine plays everything; the candidate only what the rules let through,
/// and after its first failure the film starts again the usual way.
@MainActor
public final class TrialEngine: Engine, Detour {
    public enum Owner: String, Sendable { case none, usual, candidate }

    public let usual: Engine
    /// Made at the first film it may play.
    public private(set) lazy var candidate: Engine = {
        let made = make()
        made.happened = { [weak self] in self?.heard($0) }
        if speed != 1 { made.setSpeed(speed) }
        isMade = true
        return made
    }()
    private let make: () -> Engine
    private var isMade = false
    public var rules: TrialRules
    public var happened: (EngineEvent) -> Void = { _ in }
    /// For the log and the record of a run. Never a cookie or an address.
    public var tells: (String, [String: String]) -> Void = { _, _ in }
    public private(set) var owner = Owner.none { didSet { if owner != oldValue { changed(owner) } } }
    public var changed: (Owner) -> Void = { _ in }

    private let both: JSON
    private let head: (URL, [HTTPCookie]) async -> Container?
    private let wait: @Sendable (Double) async throws -> Void
    /// How long the candidate may stand without a picture, at the start and later.
    private let patience: Double

    /// The answer on its way to the engine is one for the candidate.
    private var cleared = false
    /// Sources the candidate has failed on. They stay with the usual engine until the page closes.
    private var failed: Set<String> = []
    private var current: String?
    private var turn = 0
    private var speed = 1.0
    private var wanted = false
    private var opening: Task<Void, Never>?
    private var watch: Task<Void, Never>?
    private var held: (at: Double, exact: Bool)?
    private var isIn = false

    /// `both` are the abilities of the candidate, said only for a film it may play.
    public init(usual: Engine, candidate: @autoclosure @escaping () -> Engine, rules: TrialRules, both: JSON, patience: Double = 15,
                head: @escaping (URL, [HTTPCookie]) async -> Container? = HeadReader.read,
                wait: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        (self.usual, self.make, self.rules, self.both, self.patience, self.head, self.wait) = (usual, candidate, rules, both, patience, head, wait)
        usual.happened = { [weak self] in if self?.owner == .usual { self?.happened($0) } }
    }

    // The way of a film

    public func capabilities(for order: PlayOrder, asked: [String: JSON]) -> JSON? {
        (cleared, current) = (false, order.source.id)
        let no = failed.contains(order.source.id) ? .triedBefore : rules.refuses(order, asked: asked)
        if let no { if no != .off { tells("Usual engine", ["why": no.rawValue]) }; return nil }
        cleared = true
        return both
    }

    public func answered(_ made: JSON, for order: PlayOrder) {
        guard cleared else { return }
        if let no = rules.refuses(made) {
            cleared = false
            tells("Usual engine", ["why": no.rawValue, "mode": made["mode"].string ?? ""])
        }
    }

    public func gaveUp() -> Bool {
        guard owner == .candidate, let current else { return false }
        letGo()
        failed.insert(current)
        cleared = false
        return true
    }

    private func letGo() {
        turn += 1
        opening?.cancel()
        watch?.cancel()
        (opening, watch, held, isIn) = (nil, nil, nil, false)
        if owner == .candidate { candidate.close() }
        if owner == .usual { usual.close() }
        owner = .none
    }

    // What the player asks for

    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        let mayTry = cleared
        cleared = false
        // The usual engine swaps its own films itself.
        if owner != .usual || mayTry { letGo() }
        wanted = playing
        guard mayTry else {
            owner = .usual
            return usual.open(url, cookies: cookies, at: at, sound: sound, playing: playing, picture: picture)
        }
        owner = .candidate
        let mine = turn
        guardStart()
        opening = Task { [weak self, head] in
            let kind = await head(url, cookies)
            guard let self, !Task.isCancelled, mine == turn else { return }
            guard kind == .matroska else { return giveUp(TrialRules.Refusal.container.rawValue) }
            isIn = true
            candidate.open(url, cookies: cookies, at: held?.at ?? at, sound: sound, playing: wanted, picture: picture)
            held = nil
        }
    }

    /// A protected film never comes near the candidate.
    public func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {
        cleared = false
        if owner == .candidate { letGo() }
        owner = .usual
        usual.open(online: url, cookies: cookies, licence, at: at, playing: playing)
    }
    public func takeSubtitle(_ index: Int?) { if owner == .usual { usual.takeSubtitle(index) } }

    public func play() {
        wanted = true
        if owner == .usual { usual.play() } else if isIn { candidate.play() }
    }
    public func pause() {
        wanted = false
        if owner == .usual { usual.pause() } else if isIn { candidate.pause() }
    }
    public func seek(_ at: Double, exact: Bool) {
        if owner == .usual { return usual.seek(at, exact: exact) }
        guard owner == .candidate else { return }
        if isIn { candidate.seek(at, exact: exact); guardStart() } else { held = (at, exact) }
    }
    public func setSpeed(_ speed: Double) {
        self.speed = speed
        usual.setSpeed(speed)
        if isMade { candidate.setSpeed(speed) }
    }
    public func takeSound(_ index: Int) -> Bool { owner == .usual ? usual.takeSound(index) : isIn && candidate.takeSound(index) }
    public func close() { letGo() }

    public var place: Double? { owner == .usual ? usual.place : isIn ? candidate.place : nil }
    public var isReady: Bool { owner == .usual ? usual.isReady : isIn && candidate.isReady }
    public var realSpeed: Double { owner == .usual ? usual.realSpeed : isIn ? candidate.realSpeed : 0 }

    // What the candidate says

    private func heard(_ event: EngineEvent) {
        guard owner == .candidate, isIn else { return }
        switch event {
        case .unreadable, .lost, .refused: giveUp(String(describing: event))
        case .tracks: break
        case .waiting(true):
            if watch == nil, wanted { guardStart() }
            happened(event)
        case .time, .playing(true), .waiting(false):
            watch?.cancel()
            watch = nil
            happened(event)
        default: happened(event)
        }
    }

    /// No picture for too long counts as a failure, whatever the engine still hopes for.
    private func guardStart() {
        watch?.cancel()
        let mine = turn
        watch = Task { [weak self, wait, patience] in
            guard (try? await wait(patience)) != nil, !Task.isCancelled, let self, mine == turn, owner == .candidate else { return }
            giveUp("stalled")
        }
    }

    private func giveUp(_ why: String) {
        tells("The candidate gave up", ["why": why])
        watch?.cancel()
        watch = nil
        // The player answers with gaveUp(), which closes the candidate before anything else opens.
        happened(.unreadable)
    }
}
