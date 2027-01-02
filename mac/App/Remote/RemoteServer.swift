import Foundation
import OfflineCore
import OfflinePhone

/// A server elsewhere: who is signed in there and what of it is kept in this Mac.
@MainActor
final class RemoteServer {
    let origin: String
    let entrance: Entrance
    let choices: ServerChoices

    /// One for all: each would hold on to its connections for as long as the app runs.
    private static let web = Web(agent: "StremioOfflineMac/\(Parts.version)")

    init(_ origin: String, language: String) {
        self.origin = origin
        let choices = ServerChoices(origin)
        choices["server"] = origin
        self.choices = choices
        entrance = Entrance(
            store: SessionKeys(), choices: choices, language: language,
            pockets: { Pockets.shared.keeper($0, $1) },
            make: { Self.client($0, choices) })
    }

    private static func client(_ address: Address, _ choices: ServerChoices) -> Client {
        let device = DeviceChoices(model: "Mac", read: { choices[$0] }, write: { choices[$0] = $1 })
        let made = Client(address, transport: web, store: SessionKeys(), device: device)
        clients.add(made)
        return made
    }

    private static let clients = NSHashTable<Client>.weakObjects()

    /// Also those of films still on their way; what they are answered from now on signs nobody in.
    static func forgetClients() { clients.allObjects.forEach { $0.forgetDevice() } }

    private static func store(_ origin: String) -> (store: PocketStore, account: String)? {
        ServerChoices(origin)["pocket"].map { (PocketStore.shared(Parts.data.appending(path: "Pocket"), server: origin, account: $0), $0) }
    }

    /// Whether anything kept from here plays without the server.
    static func keeps(_ origin: String) -> Bool { store(origin)?.store.opens == true }

    /// The same once the films that came while the app was closed are taken in.
    static func keepsAfterAll(_ origin: String) async -> Bool {
        guard let (store, account) = store(origin), let address = Address(origin),
              store.titles.contains(where: { $0.state == .loading || $0.state == .checking }) else { return false }
        await Pockets.shared.keeper(client(address, ServerChoices(origin)), account).takeIn()
        return store.opens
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

    /// Of every server there ever was, also at an address that was changed since. With it goes whose data the web views hold.
    static func forgetAll() {
        for key in UserDefaults.standard.dictionaryRepresentation().keys where key.hasPrefix("server ") || key.hasPrefix("web-owner ") {
            UserDefaults.standard.removeObject(forKey: key)
        }
    }
}
