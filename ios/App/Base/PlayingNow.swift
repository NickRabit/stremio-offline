import MediaPlayer
import OfflineCore
import OfflinePhone

/// What the lock screen and Control Centre show while a film is handed to a television.
@MainActor
final class PlayingNow {
    private let player: PlayerModel
    private weak var play: AirPlayPlay?
    private var held: [(MPRemoteCommand, Any)] = []

    init(_ play: AirPlayPlay) {
        player = play.player
        self.play = play
        let center = MPRemoteCommandCenter.shared()
        hear(center.playCommand) { player, _ in if !player.isMeantToPlay { player.resume() } }
        hear(center.pauseCommand) { player, _ in if player.isMeantToPlay { player.pause() } }
        hear(center.changePlaybackPositionCommand) { player, event in
            if let event = event as? MPChangePlaybackPositionCommandEvent { player.seek(event.positionTime) }
        }
        center.skipForwardCommand.preferredIntervals = [10]
        center.skipBackwardCommand.preferredIntervals = [10]
        hear(center.skipForwardCommand) { player, _ in player.step(by: 10) }
        hear(center.skipBackwardCommand) { player, _ in player.step(by: -10) }
    }

    private func hear(_ command: MPRemoteCommand, _ act: @escaping @MainActor (PlayerModel, MPRemoteCommandEvent) -> Void) {
        held.append((command, command.addTarget { [weak play] event in
            nonisolated(unsafe) let event = event
            return MainActor.assumeIsolated {
                // While the television is being chosen nothing may sound from the phone.
                guard let play, play.stage == .playing, play.player.trouble == nil else { return .noActionableNowPlayingItem }
                act(play.player, event)
                return .success
            }
        }))
    }

    func tell() {
        guard !held.isEmpty else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: player.order.name,
            MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: player.onScreen,
            MPNowPlayingInfoPropertyPlaybackRate: player.playing ? player.speed : 0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: player.speed,
        ]
        if !player.order.line.isEmpty { info[MPMediaItemPropertyArtist] = player.order.line }
        if player.duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = player.duration }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        #if os(macOS)
        // A Mac does not follow the rate.
        MPNowPlayingInfoCenter.default().playbackState = player.isMeantToPlay ? .playing : .paused
        #endif
    }

    func end() {
        held.forEach { $0.0.removeTarget($0.1) }
        held = []
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        #if os(macOS)
        MPNowPlayingInfoCenter.default().playbackState = .stopped
        #endif
    }
}
