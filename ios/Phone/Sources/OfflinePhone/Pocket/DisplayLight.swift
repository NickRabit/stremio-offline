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
            let (changes, change) = AsyncStream<Void>.makeStream(bufferingPolicy: .bufferingNewest(1))
            // Read and registered in one step, so that no change falls between the two.
            let lit = withObservationTracking {
                let lit = keeper.lightsDisplay
                // Bytes matter only after a stall. While it is on they would wake it all the time.
                if !lit, keeper.staysLit { _ = keeper.received }
                return lit
            } onChange: { change.yield() }
            if lit != shown {
                shown = lit
                setLight(lit)
            }
            let until = keeper.cameAt.addingTimeInterval(PocketKeeper.litFor)
            let timer = lit ? Task { [sleepUntil] in
                try await sleepUntil(until)
                change.yield()
            } : nil
            for await _ in changes { break }
            timer?.cancel()
        }
    }
}
