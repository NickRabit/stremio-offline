import Foundation

/// Two engines behind one door, never both open. The usual one plays everything it can; the second one only the files the server
/// names for it, and after its failure the server prepares the film for the usual one.
@MainActor
public final class RoutedEngine: Engine {
    /// What the second engine opens beside the player of the system. AV1, VP9 and older pictures are left out: a television would have to decode
    /// them in software.
    public static let skills: JSON = [
        "h264": true, "hevc": true, "hevc10": true, "deepColor": ["hevc"],
        "containers": ["mkv", "mp4", "ts", "avi", "flv", "mpeg", "asf"],
        "audioDecode": ["aac", "ac3", "eac3", "mp3", "mp2", "flac", "alac", "dts", "truehd", "mlp", "opus", "vorbis", "wmav2", "wmapro",
                        "pcm_s16le", "pcm_s24le", "pcm_s32le", "pcm_s16be", "pcm_s24be", "pcm_f32le", "pcm_bluray"],
    ]

    public let usual: Engine
    /// Made at the first film it plays.
    public private(set) var second: Engine?
    private let make: () throws -> Engine
    public private(set) var isSecond = false { didSet { if isSecond != oldValue { changed(isSecond) } } }
    /// Told before the engine opens, so that the page can show its picture.
    public var changed: (Bool) -> Void = { _ in }
    public var happened: (EngineEvent) -> Void = { _ in }
    /// For the log. Never a cookie or an address.
    public var tells: (String, [String: String]) -> Void = { _, _ in }
    /// What was asked of the player and what it then did, for the log.
    public var notes: ([String: String]) -> Void = { _ in }
    /// What the engine alone knows about itself, added to each note.
    public var sees: () -> [String: String] = { [:] }
    private var samples: Task<Void, Never>?
    /// Seconds after a start at which the player is looked at. A fault of the sound comes in the first moments.
    private static let looks = [1.0, 2, 2, 2, 3, 5, 10]

    private let wait: @Sendable (Double) async throws -> Void
    /// How long either engine may go without advancing the clock.
    private let patience: Double
    private var speed = 1.0, wanted = false, gone = false
    private var watch: Task<Void, Never>?
    private var monitored = false
    private var waiting = false
    private var lastTime: Double?

    public init(_ usual: Engine, second make: @autoclosure @escaping () throws -> Engine, patience: Double = 15,
                wait: @escaping @Sendable (Double) async throws -> Void = { try await Task.sleep(for: .seconds($0)) }) {
        (self.usual, self.make, self.patience, self.wait) = (usual, make, patience, wait)
        usual.happened = { [weak self] event in
            guard let self, !self.isSecond else { return }
            if self.monitored { self.observe(event) }
            self.happened(event)
        }
    }

    private var now: Engine { isSecond ? second ?? usual : usual }

    /// The usual engine swaps its own films itself.
    private func take(second wants: Bool) {
        calm()
        monitored = false
        waiting = false
        lastTime = nil
        samples?.cancel()
        if isSecond { second?.close() } else if wants { usual.close() }
        isSecond = wants
    }

    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        take(second: false)
        (wanted, gone, monitored) = (playing, false, true)
        guardStart()
        usual.open(url, cookies: cookies, at: at, sound: sound, playing: playing, picture: picture)
        if playing { look() }
    }
    /// A protected film never comes near the second engine.
    public func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {
        take(second: false)
        usual.open(online: url, cookies: cookies, licence, at: at, playing: playing)
        if playing { look() }
    }
    public func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) {
        if second == nil {
            second = try? make()
            second?.happened = { [weak self] in self?.heard($0) }
            if speed != 1 { second?.setSpeed(speed) }
        }
        take(second: second != nil)
        guard let second else { usual.close(); return giveUp("not made") }
        (wanted, gone, monitored) = (playing, false, true)
        guardStart()
        second.open(whole: url, cookies: cookies, at: at, sound: sound, playing: playing)
        if playing { look() }
    }

    public func play() {
        wanted = true
        note("play")
        look()
        if watch == nil { guardStart() }
        now.play()
    }
    public func pause() { wanted = false; samples?.cancel(); note("pause"); calm(); now.pause() }
    public func seek(_ at: Double, exact: Bool) {
        note("seek", ["to": Self.short(at)])
        now.seek(at, exact: exact)
        guardStart()
    }
    public func setSpeed(_ speed: Double) {
        if speed != self.speed { note("speed", ["to": Self.short(speed)]) }
        self.speed = speed
        usual.setSpeed(speed)
        second?.setSpeed(speed)
    }
    public func takeSound(_ index: Int) -> Bool { now.takeSound(index) }
    public func takeSubtitle(_ index: Int?) { now.takeSubtitle(index) }
    public func close() {
        samples?.cancel()
        calm()
        gone = true
        now.close()
    }

    public var place: Double? { now.place }
    public var isReady: Bool { now.isReady }
    public var realSpeed: Double { now.realSpeed }

    // What the second engine says

    private func heard(_ event: EngineEvent) {
        guard isSecond, !gone else { return }
        switch event {
        case .unreadable, .lost, .refused: return giveUp(String(describing: event))
        default: observe(event)
        }
        happened(event)
    }

    private static func short(_ number: Double) -> String { String(format: "%.2f", number) }

    private func note(_ what: String, _ more: [String: String] = [:]) {
        notes(["what": what, "at": now.place.map(Self.short) ?? "", "speed": Self.short(now.realSpeed)].merging(sees()) { $1 }.merging(more) { $1 })
    }

    private func look() {
        samples?.cancel()
        samples = Task { [weak self, wait] in
            for seconds in Self.looks {
                guard (try? await wait(seconds)) != nil, !Task.isCancelled, let self else { return }
                note("look")
            }
        }
    }

    private func observe(_ event: EngineEvent) {
        if case .waiting(let buffering) = event, buffering != waiting { note(buffering ? "waits" : "goes on") }
        switch event {
        case .time(let at): if at.isFinite { lastTime = at }
        case .waiting(let buffering):
            waiting = buffering
            if buffering, watch == nil { guardStart() }
        case .playing(let on):
            if on, watch == nil { guardStart() }
            if !on, !waiting, lastTime != nil { calm() }
        case .ended, .unreadable, .lost, .refused, .soundMissing: calm()
        case .tracks: break
        }
    }

    private func calm() {
        watch?.cancel()
        watch = nil
    }

    /// No picture for too long counts as a failure, whatever the engine still hopes for.
    private func guardStart() {
        calm()
        guard monitored, wanted, !gone else { return }
        watch = Task { [weak self, wait, patience, lastTime] in
            guard (try? await wait(patience)) != nil, !Task.isCancelled, let self, self.wanted, !self.gone else { return }
            if self.lastTime != lastTime { return self.guardStart() }
            if self.isSecond { return self.giveUp("stalled") }
            self.calm()
            self.monitored = false
            self.tells("System player stopped advancing", [:])
            self.happened(.unreadable)
        }
    }

    private func giveUp(_ why: String) {
        calm()
        tells("The second engine gave up", ["why": why])
        // It is let go before the server opens the same source for the conversion.
        if isSecond { gone = true; second?.close() }
        happened(.unreadable)
    }
}
