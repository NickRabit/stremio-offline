import Foundation
import OfflineCore
import OfflinePhone

/// A server elsewhere: who is signed in there and what of it is kept in this Mac.
@MainActor
final class RemoteServer {
    let origin: String
    let entrance: Entrance
    let choices: ServerChoices

    init(_ origin: String, language: String) {
        self.origin = origin
        let choices = ServerChoices(origin), store = SessionKeys()
        choices["server"] = origin
        self.choices = choices
        let device = DeviceChoices(
            model: "Mac",
            read: { choices[$0] },
            write: { choices[$0] = $1 })
        entrance = Entrance(
            store: store, choices: choices, language: language,
            pockets: { Pockets.shared.keeper($0, $1) },
            make: { Client($0, transport: Web(agent: "StremioOfflineMac/\(Parts.version)"), store: store, device: device) })
    }

    /// Whether anything kept from here plays without the server.
    static func keeps(_ origin: String) -> Bool {
        guard let account = ServerChoices(origin)["pocket"] else { return false }
        let store = PocketStore.shared(Parts.data.appending(path: "Pocket"), server: origin, account: account)
        return store.opens || store.titles.contains { $0.state == .loading || $0.state == .checking }
    }
}

/// What the phone remembers of its one server, for each of several.
struct ServerChoices: OfflinePhone.Choices {
    private let prefix: String

    init(_ origin: String) { prefix = "server " + origin + " " }

    subscript(key: String) -> String? {
        get { UserDefaults.standard.string(forKey: prefix + key) }
        nonmutating set {
            if let newValue { UserDefaults.standard.set(newValue, forKey: prefix + key) } else { UserDefaults.standard.removeObject(forKey: prefix + key) }
        }
    }

    func forget() {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix(prefix) { UserDefaults.standard.removeObject(forKey: key) }
    }
}
