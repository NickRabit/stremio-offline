import CryptoKit
import Foundation
import OfflineCore
import OfflinePhone

/// The films kept from every server and account. Each pair has transfers of its own, so going to another server
/// does not call off what is still coming from this one.
@MainActor
final class Pockets {
    static let shared = Pockets()

    /// The system knows the transfers by this name and allows only one of each in the app.
    private var carriers: [String: BackgroundCarrier] = [:]
    private var keepers: [String: PocketKeeper] = [:]
    private var busy: Set<String> = []
    var changed: () -> Void = {}

    func keeper(_ client: Client, _ account: String) -> PocketKeeper {
        let server = client.address.base, name = Self.name(server, account)
        let store = PocketStore.shared(Parts.data.appending(path: "Pocket"), server: server, account: account)
        let own = carrier(name)
        // Left for another server it went on by itself; from now on the new one does the work.
        retire(name)
        let carrier = JoinedCarrier(own) { [weak self] in self?.others(store, account, besides: name) ?? [] }
        let keeper = PocketKeeper(client, store, carrier: carrier, look: BackgroundCarrier.look, room: BackgroundCarrier.room)
        keeper.working = { [weak self] working in
            guard let self else { return }
            if working { busy.insert(name) } else { busy.remove(name) }
            tell()
        }
        own.watch { [weak keeper] in keeper?.moved(onMobile: $0) }
        keepers[name] = keeper
        return keeper
    }

    /// A film is on its way or is being looked at.
    var isBusy: Bool { !busy.isEmpty || keepers.values.contains { $0.titles.contains { $0.state == .loading || $0.state == .checking } } }

    private static func name(_ server: String, _ account: String) -> String {
        SHA256.hash(data: Data((server + "\n" + account).utf8)).prefix(8).map { String(format: "%02x", $0) }.joined()
    }

    private func carrier(_ name: String) -> BackgroundCarrier {
        if let known = carriers[name] { return known }
        let made = BackgroundCarrier((Bundle.main.bundleIdentifier ?? "cz.stremiooffline.mac") + ".pocket." + name)
        carriers[name] = made
        return made
    }

    private func retire(_ name: String) {
        keepers.removeValue(forKey: name)?.retire()
        busy.remove(name)
    }

    /// The transfers of the same films that began at another address of the server.
    private func others(_ store: PocketStore, _ account: String, besides name: String) -> [BackgroundCarrier] {
        store.read("place")["servers"].items.compactMap(\.text).map { Self.name($0, account) }.filter { $0 != name }.map { other in
            retire(other)
            return carrier(other)
        }
    }

    private func tell() {
        Awake.shared.set(isBusy, for: .pocket)
        changed()
    }
}

/// The transfers of one account of a server, whichever of its addresses they began at.
@MainActor
private final class JoinedCarrier: PocketCarrier {
    private let own: BackgroundCarrier
    private let find: () -> [BackgroundCarrier]
    private var others: [BackgroundCarrier] = []
    /// Who carries what did not begin here.
    private var elsewhere: [String: BackgroundCarrier] = [:]
    var told: ((String, PocketNews) -> Void)? {
        didSet { for carrier in [own] + others { carrier.told = told } }
    }

    init(_ own: BackgroundCarrier, others find: @escaping () -> [BackgroundCarrier]) {
        (self.own, self.find) = (own, find)
        // A film may come there before anybody asks what is on its way.
        others = find()
    }

    func carry(_ id: String, _ request: URLRequest, resume: Bool) {
        // Only the one that broke has the part that came.
        if let other = elsewhere[id] {
            if resume { return other.carry(id, request, resume: true) }
            other.stop(id)
            elsewhere[id] = nil
        }
        own.carry(id, request, resume: resume)
    }

    func stop(_ id: String) {
        elsewhere[id] = nil
        for carrier in [own] + others { carrier.stop(id) }
    }

    func carried() async -> [String: Bool] {
        // The server may have said meanwhile that it is the same one as at another address.
        others = find()
        for other in others { other.told = told }
        var all = await own.carried()
        for other in others {
            for (id, mobile) in await other.carried() {
                if all[id] == nil { (all[id], elsewhere[id]) = (mobile, other) } else { other.stop(id) }
            }
        }
        return all
    }
}
