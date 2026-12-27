import MediaPlayer
import OfflineCore

/// Tells the system what plays, so that Control Centre, the Remote app on a phone and Siri can stop it and move in it.
@MainActor final class NowPlaying {
    private let player: PlayerModel
    private let client: Client
    private var held: [(MPRemoteCommand, Any)] = []
    private var pictured: (path: String, picture: MPMediaItemArtwork)?

    init(_ player: PlayerModel, _ client: Client) {
        (self.player, self.client) = (player, client)
        let center = MPRemoteCommandCenter.shared()
        hear(center.playCommand) { player, _ in if !player.isMeantToPlay { player.resume() } }
        hear(center.pauseCommand) { player, _ in if player.isMeantToPlay { player.pause() } }
        hear(center.changePlaybackPositionCommand) { player, event in if let event = event as? MPChangePlaybackPositionCommandEvent { player.seek(event.positionTime) } }
        center.skipForwardCommand.preferredIntervals = [10]
        center.skipBackwardCommand.preferredIntervals = [10]
        hear(center.skipForwardCommand) { player, _ in player.step(by: 10) }
        hear(center.skipBackwardCommand) { player, _ in player.step(by: -10) }
    }

    private func hear(_ command: MPRemoteCommand, _ act: @escaping @MainActor (PlayerModel, MPRemoteCommandEvent) -> Void) {
        held.append((command, command.addTarget { [weak player] event in
            guard let player, player.trouble == nil else { return .noActionableNowPlayingItem }
            nonisolated(unsafe) let event = event
            MainActor.assumeIsolated { act(player, event) }
            return .success
        }))
    }

    func tell() {
        var info: [String: Any] = [MPMediaItemPropertyTitle: player.order.name, MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
                                   MPNowPlayingInfoPropertyElapsedPlaybackTime: player.onScreen, MPNowPlayingInfoPropertyPlaybackRate: player.playing ? player.speed : 0,
                                   MPNowPlayingInfoPropertyDefaultPlaybackRate: player.speed]
        if !player.order.line.isEmpty { info[MPMediaItemPropertyArtist] = player.order.line }
        if player.duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = player.duration }
        if let path = player.order.poster {
            if pictured?.path == path { info[MPMediaItemPropertyArtwork] = pictured?.picture } else { picture(path) }
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func picture(_ path: String) {
        Task {
            guard let found = await Pictures.shared.load(path, 660, client), player.order.poster == path, !held.isEmpty else { return }
            pictured = (path, Self.artwork(found))
            tell()
        }
    }
    // The system asks for the picture on a thread of its own.
    private nonisolated static func artwork(_ picture: UIImage) -> MPMediaItemArtwork { MPMediaItemArtwork(boundsSize: picture.size) { _ in picture } }

    func end() {
        held.forEach { $0.0.removeTarget($0.1) }
        held = []
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }
}
