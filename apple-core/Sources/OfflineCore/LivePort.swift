import Foundation
import Observation

/// Connects the player on screen to the live channel.
@MainActor public final class LivePort: LivePlayer {
    private let player: PlayerModel
    /// The page of what plays, which knows the other sources.
    private let title: () -> TitleModel?
    private let texts: Texts
    /// The remote moved something, so the controls show it.
    private let seen: () -> Void
    private let take: (Source) -> Void
    private weak var receiver: LiveReceiver?

    public init(_ receiver: LiveReceiver, _ player: PlayerModel, title: @escaping () -> TitleModel?, _ texts: Texts, seen: @escaping () -> Void, take: @escaping (Source) -> Void) {
        (self.receiver, self.player, self.title, self.texts, self.seen, self.take) = (receiver, player, title, texts, seen, take)
    }

    public func attach() {
        receiver?.attach(self)
        follow()
    }
    public func detach() {
        receiver?.detach(self)
        receiver = nil
    }

    /// Tells the receiver of every change it could report.
    private func follow() {
        guard receiver != nil else { return }
        withObservationTracking { _ = state } onChange: { [weak self] in
            Task { @MainActor in
                self?.receiver?.touch()
                self?.follow()
            }
        }
    }

    public var key: String { player.order.key }

    private var sources: [(source: Source, row: LiveState.Row)] {
        (title()?.everySource.filter(\.plays) ?? []).map { one in
            let place = one.place(texts), name = one.label
            // Never the id of a source or a path: they mean nothing on another device.
            let id = one.stableKey ?? "row-" + String(UInt(bitPattern: [name, place, one.facts(texts), one.addonKey ?? ""].hashValue), radix: 16)
            return (one, .init(id, name.isEmpty ? place : name, [name.isEmpty ? "" : place, one.facts(texts)].joinedBy(" · ")))
        }
    }

    public var state: LiveState {
        var said = player.live
        let all = sources
        said.sources = all.map(\.row)
        said.source = (all.first { $0.source.id == player.order.source.id } ?? all.first { player.order.source.isSame(as: $0.source) })?.row.id
        return said
    }

    public func run(_ action: LiveAction) -> Bool {
        if case .source(let id) = action {
            guard player.trouble == nil, let one = sources.first(where: { $0.row.id == id })?.source else { return false }
            take(one)
        } else if !player.run(live: action) { return false }
        if action != .stop { seen() }
        return true
    }
}
