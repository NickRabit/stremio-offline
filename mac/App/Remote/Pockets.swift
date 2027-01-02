import CryptoKit
import Foundation
import OfflineCore
import OfflinePhone

/// The films kept from every server and account. Each pair has transfers of its own, so going to another server
/// does not call off what is still coming from this one.
@MainActor
final class Pockets {
    static let shared = Pockets()

    private struct Shelf {
        let carrier: BackgroundCarrier
        var keeper: PocketKeeper
    }

    private var shelves: [String: Shelf] = [:]
    private var busy: Set<String> = []
    var changed: () -> Void = {}

    func keeper(_ client: Client, _ account: String) -> PocketKeeper {
        let server = client.address.base
        let hash = SHA256.hash(data: Data((server + "\n" + account).utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
        let carrier = shelves[hash]?.carrier ?? BackgroundCarrier((Bundle.main.bundleIdentifier ?? "cz.stremiooffline.mac") + ".pocket." + hash)
        // Left for another server it went on by itself; from now on the new one does the work.
        shelves[hash]?.keeper.retire()
        let keeper = PocketKeeper(
            client, PocketStore.shared(Parts.data.appending(path: "Pocket"), server: server, account: account),
            carrier: carrier, look: BackgroundCarrier.look, room: BackgroundCarrier.room)
        keeper.working = { [weak self] working in
            guard let self else { return }
            if working { busy.insert(hash) } else { busy.remove(hash) }
            tell()
        }
        carrier.watch { [weak keeper] in keeper?.moved(onMobile: $0) }
        shelves[hash] = Shelf(carrier: carrier, keeper: keeper)
        return keeper
    }

    /// A film is on its way or is being looked at.
    var isBusy: Bool { !busy.isEmpty || shelves.values.contains { $0.keeper.titles.contains { $0.state == .loading || $0.state == .checking } } }

    private func tell() {
        Awake.shared.set(isBusy, for: .pocket)
        changed()
    }
}
