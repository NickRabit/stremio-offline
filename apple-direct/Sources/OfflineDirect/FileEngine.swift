import AetherEngine
import AVFoundation
import Combine
import OfflineCore
import SwiftUI

/// AetherEngine as one of our engines, for the files the player of the system does not open. It draws no controls and no subtitles; the app does.
@MainActor
public final class FileEngine: OfflineCore.Engine {
    public var happened: (EngineEvent) -> Void = { _ in }
    public var tells: (String, [String: String]) -> Void = { _, _ in }

    let inner: AetherEngine
    private var watches: Set<AnyCancellable> = []
    private var loading: Task<Void, Never>?
    private var turn = 0, seeks = 0
    private var ready = false, wanted = false, isOpen = false
    private var speed = 1.0

    public static let started = "AetherEngine plays"
    private let matching: () -> Bool

    /// `matching` says whether the television changes its mode with the film.
    public init(matching: @escaping () -> Bool = { true }) throws {
        self.matching = matching
        inner = try AetherEngine()
        inner.$state.removeDuplicates().sink { [weak self] state in Task { @MainActor in self?.turned(state) } }.store(in: &watches)
        inner.$isBuffering.removeDuplicates().sink { [weak self] _ in Task { @MainActor in self?.tell() } }.store(in: &watches)
        // Asking again with the same session would only repeat the refusal.
        inner.sourceAuthorizationRefused.sink { [weak self] _ in Task { @MainActor in if let self, self.isOpen { self.failed("refused") } } }.store(in: &watches)
        inner.clock.$currentTime.throttle(for: .milliseconds(250), scheduler: DispatchQueue.main, latest: true)
            .sink { [weak self] at in MainActor.assumeIsolated { if let self, self.ready, self.inner.state == .playing { self.happened(.time(at)) } } }.store(in: &watches)
    }

    public func open(whole url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool) {
        turn += 1
        loading?.cancel()
        (ready, wanted, isOpen) = (false, playing, true)
        let mine = turn
        var options = LoadOptions(httpHeaders: HTTPCookie.requestHeaderFields(with: cookies))
        options.autoplay = false
        options.matchContentEnabled = matching()
        loading = Task {
            do {
                try await inner.load(url: url, startPosition: at, options: options)
                guard mine == turn else { return }
                tells(Self.started, ["route": route])
                if let sound, !takeSound(sound) { happened(.soundMissing(sound)); return }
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
        tell()
    }

    /// A wait inside a film that plays leaves its state at playing, so the end of the wait has to say that the film runs again.
    private func tell() {
        guard ready else { return }
        let waits = inner.isBuffering
        happened(.waiting(waits))
        if !waits, inner.state == .playing { happened(.playing(true)) } else if !wanted, inner.state == .paused { happened(.playing(false)) }
    }

    private func turned(_ state: PlaybackState) {
        // A failure counts also while a move is on its way.
        if isOpen, case .error = state { return failed("state") }
        guard ready else { return }
        switch state {
        case .playing: tell()
        case .paused: happened(.playing(false))
        case .ended: happened(.ended)
        default: break
        }
    }

    private func failed(_ what: String) {
        (ready, isOpen) = (false, false)
        tells("AetherEngine gave up", ["what": what, "route": String(describing: inner.videoRoute)])
        happened(.unreadable)
    }

    public func open(online url: URL, cookies: [HTTPCookie], _ licence: OnlineLicence, at: Double, playing: Bool) {
        assertionFailure("a protected film reached the second engine")
        happened(.unreadable)
    }
    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int?, playing: Bool, picture: Bool) { open(whole: url, cookies: cookies, at: at, sound: sound, playing: playing) }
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

    /// How it plays, for the log.
    private var route: String { "\(inner.videoRoute)/\(inner.videoFormat)/\(inner.audioDelivery)" }

    /// What the player inside is doing, for the log.
    public var standing: [String: String] {
        guard let player = inner.currentAVPlayer else { return [:] }
        let state = switch player.timeControlStatus { case .paused: "paused"; case .playing: "playing"; case .waitingToPlayAtSpecifiedRate: "waiting"; @unknown default: "other" }
        return ["state": state, "why": player.reasonForWaitingToPlay?.rawValue ?? ""]
    }

    /// What it knows itself, for the diagnostics panel.
    public var facts: [PlayerModel.Fact] {
        let rate = Double(inner.sourceVideoBitrate), ahead = inner.bufferedPosition - inner.clock.currentTime
        return [PlayerModel.Fact(id: "bitrate", value: rate > 0 ? String(format: "%.1f Mb/s", rate / 1e6) : "—"),
                PlayerModel.Fact(id: "buffer", value: ahead > 0 ? String(format: "%.0f s", ahead) : "—")]
    }
}

/// Its picture.
public struct FilePicture: View {
    private let engine: FileEngine, fills: Bool
    public init(engine: FileEngine, fills: Bool) { (self.engine, self.fills) = (engine, fills) }
    public var body: some View {
        AetherPlayerSurface(engine: engine.inner)
            .onChange(of: fills, initial: true) { _, fills in engine.inner.videoGravity = fills ? .resizeAspectFill : .resizeAspect }
    }
}
