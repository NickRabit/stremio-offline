import AetherEngine
import AVFoundation
import Combine
import MkvTrial
import OfflineCore

/// AetherEngine as one of our engines. It draws no controls and no subtitles; the app does.
@MainActor
public final class AetherCandidate: OfflineCore.Engine {
    public var happened: (EngineEvent) -> Void = { _ in }
    public var tells: (String, [String: String]) -> Void = { _, _ in }

    public let inner: AetherEngine
    private var watches: Set<AnyCancellable> = []
    private var loading: Task<Void, Never>?
    private var turn = 0, seeks = 0
    private var ready = false, wanted = false, isOpen = false
    private var speed = 1.0

    public init() throws {
        inner = try AetherEngine()
        inner.$state.removeDuplicates().sink { [weak self] state in Task { @MainActor in self?.turned(state) } }.store(in: &watches)
        inner.$isBuffering.removeDuplicates().sink { [weak self] waits in Task { @MainActor in if self?.ready == true { self?.happened(.waiting(waits)) } } }.store(in: &watches)
        // Asking again with the same session would only repeat the refusal.
        inner.sourceAuthorizationRefused.sink { [weak self] _ in Task { @MainActor in if let self, self.isOpen { self.failed("refused") } } }.store(in: &watches)
        inner.clock.$currentTime.throttle(for: .milliseconds(250), scheduler: DispatchQueue.main, latest: true)
            .sink { [weak self] at in MainActor.assumeIsolated { if let self, self.ready, self.inner.state == .playing { self.happened(.time(at)) } } }.store(in: &watches)
    }

    /// Only what this engine adds to the usual one. The server keeps these for the whole playback, so they are never left standing for the usual engine.
    public static func capabilities(over usual: JSON) -> JSON {
        let sounds = ["aac", "ac3", "eac3", "mp3", "flac", "dts", "truehd", "opus"]
        return usual.with("containers", .array((usual["containers"].items.compactMap(\.string) + ["mkv"]).map { .string($0) }))
            .with("audioDecode", .array(sounds.map { .string($0) })).with("opus", .bool(true))
    }

    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) {
        turn += 1
        loading?.cancel()
        (ready, wanted, isOpen) = (false, playing, true)
        let mine = turn
        var options = LoadOptions(httpHeaders: HTTPCookie.requestHeaderFields(with: cookies))
        options.autoplay = false
        loading = Task {
            do {
                try await inner.load(url: url, startPosition: at, options: options)
                guard mine == turn else { return }
                if let sound, !takeSound(sound), sound > 0 { happened(.soundMissing(sound)) }
                if seeks == 0 || aim == nil { settled() }
            } catch {
                guard mine == turn, !(error is CancellationError) else { return }
                failed(String(describing: type(of: error)))
            }
        }
    }

    private var aim: Double?
    private func settled() {
        ready = true
        happened(.time(inner.clock.currentTime))
        if wanted { play() }
    }

    private func turned(_ state: PlaybackState) {
        // A failure counts also while a move is on its way.
        if isOpen, case .error = state { return failed("state") }
        guard ready else { return }
        switch state {
        case .playing: happened(.playing(true)); happened(.waiting(false))
        case .paused: happened(.playing(false))
        case .ended: happened(.ended)
        default: break
        }
    }

    private func failed(_ what: String) {
        (ready, isOpen) = (false, false)
        tells("The embedded engine gave up", ["what": what, "route": String(describing: inner.videoRoute)])
        happened(.unreadable)
    }

    public func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {
        assertionFailure("a protected film reached the candidate")
        happened(.unreadable)
    }
    public func takeSubtitle(_ index: Int?) {}

    public func play() {
        wanted = true
        guard ready else { return }
        inner.play()
        if speed != 1 { inner.setRate(Float(speed)) }
    }
    public func pause() {
        wanted = false
        inner.pause()
    }

    public func seek(_ at: Double, exact: Bool) {
        seeks += 1
        aim = at
        let mine = turn, which = seeks
        ready = false
        Task {
            await loading?.value
            guard mine == turn, which == seeks, isOpen else { return }
            await inner.seek(to: at, exact: exact)
            guard mine == turn, which == seeks, isOpen else { return }
            aim = nil
            settled()
        }
    }

    public func setSpeed(_ speed: Double) {
        self.speed = speed
        if inner.state == .playing { inner.setRate(Float(speed)) }
    }

    public func takeSound(_ index: Int) -> Bool {
        guard inner.audioTracks.indices.contains(index) else { return false }
        let id = inner.audioTracks[index].id
        if inner.activeAudioTrackIndex != id { inner.selectAudioTrack(index: id) }
        return true
    }

    public func close() {
        turn += 1
        loading?.cancel()
        (loading, ready, isOpen, aim) = (nil, false, false, nil)
        inner.stop()
    }

    public var place: Double? { ready ? inner.clock.currentTime : nil }
    public var isReady: Bool { ready && !inner.isBuffering }
    public var realSpeed: Double { inner.currentAVPlayer.map { Double($0.rate) } ?? (inner.state == .playing ? speed : 0) }

    /// How it plays, for the record of a run.
    public var route: String { "\(inner.videoRoute)/\(inner.videoFormat)/\(inner.audioDelivery)" }
}
