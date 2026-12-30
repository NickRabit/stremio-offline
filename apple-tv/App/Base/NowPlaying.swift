import MediaPlayer
import OfflineCore

/// Tells the system what plays, so that Control Centre, the Remote app on a phone and Siri can stop it and move in it.
@MainActor final class NowPlaying {
    private let player: PlayerModel
    private let client: Client
    private let scope: PictureScope
    private var held: [(MPRemoteCommand, Any)] = []
    private var pictured: (key: Pictures.Key, picture: MPMediaItemArtwork)?
    private var pending: Pictures.Key?
    /// A poster that did not come is asked for again after a while, not with every line about the film.
    private var failed: (key: Pictures.Key, at: Date)?
    private static let rest: TimeInterval = 60
    private var asking: Task<Void, Never>?
    private var generation = 0

    init(_ player: PlayerModel, _ client: Client, _ scope: PictureScope) {
        (self.player, self.client, self.scope) = (player, client, scope)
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
        guard !held.isEmpty else { return }
        var info: [String: Any] = [MPMediaItemPropertyTitle: player.order.name, MPNowPlayingInfoPropertyMediaType: MPNowPlayingInfoMediaType.video.rawValue,
                                   MPNowPlayingInfoPropertyElapsedPlaybackTime: player.onScreen, MPNowPlayingInfoPropertyPlaybackRate: player.playing ? player.speed : 0,
                                   MPNowPlayingInfoPropertyDefaultPlaybackRate: player.speed]
        if !player.order.line.isEmpty { info[MPMediaItemPropertyArtist] = player.order.line }
        if player.duration > 0 { info[MPMediaItemPropertyPlaybackDuration] = player.duration }
        if let path = player.order.poster {
            let key = Pictures.Key(scope: scope, path: path, side: 660)
            if pictured?.key == key { info[MPMediaItemPropertyArtwork] = pictured?.picture } else if failed?.key != key || Date().timeIntervalSince(failed?.at ?? .distantPast) > Self.rest { picture(path, key) }
        } else {
            generation += 1
            asking?.cancel()
            asking = nil
            pending = nil
            failed = nil
            pictured = nil
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
    }

    private func picture(_ path: String, _ key: Pictures.Key) {
        guard pending != key else { return }
        generation += 1
        let mine = generation
        asking?.cancel()
        pending = key
        failed = nil
        asking = Task {
            let found = await Pictures.shared.load(path, 660, client, scope)
            guard !Task.isCancelled, mine == generation, pending == key, !held.isEmpty else { return }
            asking = nil
            pending = nil
            guard player.order.poster == path else { return }
            guard let found else {
                failed = (key, Date())
                return
            }
            pictured = (key, Self.artwork(found))
            tell()
        }
    }
    // The system asks for the picture on a thread of its own.
    private nonisolated static func artwork(_ picture: UIImage) -> MPMediaItemArtwork { MPMediaItemArtwork(boundsSize: picture.size) { _ in picture } }

    func end() {
        generation += 1
        asking?.cancel()
        asking = nil
        pending = nil
        failed = nil
        pictured = nil
        held.forEach { $0.0.removeTarget($0.1) }
        held = []
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
    }
}
