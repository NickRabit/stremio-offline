import Foundation
import Observation

/// Keeps the display on while a film comes. It sleeps until something changes or until the last bytes are too old.
@MainActor public final class DisplayLight {
    private let keeper: PocketKeeper
    private let setLight: @MainActor (Bool) -> Void
    private let sleepUntil: @MainActor @Sendable (Date) async throws -> Void

    public init(_ keeper: PocketKeeper, setLight: @escaping @MainActor (Bool) -> Void,
                sleepUntil: @escaping @MainActor @Sendable (Date) async throws -> Void) {
        (self.keeper, self.setLight, self.sleepUntil) = (keeper, setLight, sleepUntil)
    }

    public func run() async {
        var shown = false
        defer { if shown { setLight(false) } }
        while !Task.isCancelled {
            // True for a change, false for the end of the two minutes.
            let (news, tell) = AsyncStream<Bool>.makeStream()
            // Read and registered in one step, so that no change falls between the two.
            let lit = withObservationTracking {
                let lit = keeper.lightsDisplay
                // Bytes matter only after a stall. While it is on they would wake it all the time.
                if !lit, keeper.staysLit { _ = keeper.received }
                return lit
            } onChange: { tell.yield(true) }
            if lit != shown {
                shown = lit
                setLight(lit)
            }
            var timer = lit ? wake(tell) : nil
            for await changed in news {
                if changed || !keeper.lightsDisplay { break }
                timer = wake(tell)
            }
            timer?.cancel()
        }
    }

    private func wake(_ tell: AsyncStream<Bool>.Continuation) -> Task<Void, Error> {
        let until = keeper.cameAt.addingTimeInterval(PocketKeeper.litFor)
        return Task { [sleepUntil] in
            try await sleepUntil(until)
            tell.yield(false)
        }
    }
}

/// The light of the whole app. While one page takes the place of another both speak for a moment, and the one that leaves
/// must not switch it off under the other.
@MainActor public final class SharedLight {
    private let setLight: @MainActor (Bool) -> Void
    private var holders: Set<UUID> = []

    public init(_ setLight: @escaping @MainActor (Bool) -> Void) { self.setLight = setLight }

    public func set(_ on: Bool, for holder: UUID) {
        if on { holders.insert(holder) } else { holders.remove(holder) }
        setLight(!holders.isEmpty)
    }
}
