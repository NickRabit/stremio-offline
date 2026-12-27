import OfflineCore
import SwiftUI

/// Opens a title a phone or a party sent, over whatever is on screen, and follows it until it plays.
@MainActor @Observable final class SentTitles: LiveStage {
    struct Sent: Identifiable {
        let asked: Asked
        let way: Way
        var id: String { asked.play }
    }
    /// The page of the sent title.
    var sent: Sent?
    @ObservationIgnored private var last: String?
    @ObservationIgnored private weak var session: Session?

    /// A page still looking for a source after this long shows the viewer something to decide.
    private static let stillOpening = 30.0
    /// How long the player before it may take to store its place.
    private static let leaving = 4.0

    func take(_ session: Session) {
        self.session = session
        session.live.stage = self
    }

    func open(_ request: LivePlay, as play: String, party: Bool) async throws {
        guard let session else { throw CancellationError() }
        if !party { Curtain.say(request.from.map { session.texts("tv_playing_from", $0) } ?? session.texts("tv_playing_from_phone"), for: 5) }
        clear()
        // The title starts from an empty screen: the same one sent twice opens twice, and the player that ran has closed its playback.
        let end = Date().addingTimeInterval(Self.leaving)
        while !Curtain.isOpen || session.isPlaying, Date() < end { try await Task.sleep(for: .milliseconds(50)) }
        var stored = false
        Task { await session.closing?.value; stored = true }
        while !stored, Date() < end { try await Task.sleep(for: .milliseconds(20)) }
        try await Task.sleep(for: .milliseconds(100))
        last = play
        sent = Sent(asked: Asked(play: play, source: request.source, placed: party || request.position != nil), way: request.title.way)
        try await Task.sleep(for: .seconds(Self.stillOpening))
        session.live.choosing(settled: false)
    }

    func cancel(unopened: Bool) { clear() }

    /// The page of the sent title has gone.
    func closed() { session?.live.left(last) }

    private func clear() {
        sent = nil
        Curtain.clear()
    }
}
