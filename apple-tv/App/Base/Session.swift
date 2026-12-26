import OfflineCore
import Security
import SwiftUI

/// The signed-in account and what every page needs to know about it.
@MainActor @Observable
final class Session {
    let client: Client
    private(set) var account: Account
    private(set) var preferences = Preferences()
    private(set) var texts: Texts
    /// Grows when something was played or marked, so that pages under the one on top read again.
    var changes = 0

    /// Opens the search, perhaps limited to one catalogue.
    @ObservationIgnored var search: (JSON) -> Void = { _ in }

    init(_ client: Client, _ account: Account, _ texts: Texts) { (self.client, self.account, self.texts) = (client, account, texts) }

    func readPreferences() async {
        guard let raw = try? await client.settings() else { return }
        preferences = Preferences(raw["settings"].isObject ? raw["settings"] : raw)
        if let language = preferences.language { texts = Texts(language) }
    }
}

/// From the start of the app to a signed-in account.
@MainActor @Observable
final class Entrance {
    enum Place { case opening, offline(String), signIn(SignInModel), inside(Session) }
    private(set) var place = Place.opening
    private let stored = UserDefaults.standard
    private var texts = Texts(Locale.preferredLanguages.first ?? "en")

    private func client(_ address: Address) -> Client {
        Client(address, transport: Web(), store: Keys(), device: DeviceChoices(model: "Apple TV", read: { UserDefaults.standard.string(forKey: $0) }, write: { UserDefaults.standard.set($1, forKey: $0) }))
    }

    func open() async {
        #if DEBUG
        // A test run hands over a server and a session, so that nobody types on the television.
        let given = ProcessInfo.processInfo.environment
        if let server = given["ATV_SERVER"], let address = Address(server), let cookies = given["ATV_COOKIES"] {
            stored.set(address.base, forKey: "server")
            Keys().save(address.base, Dictionary(cookies.components(separatedBy: "; ").compactMap { one in one.firstIndex(of: "=").map { (String(one[..<$0]), String(one[one.index(after: $0)...])) } }, uniquingKeysWith: { $1 }))
        }
        #endif
        guard let base = stored.string(forKey: "server"), let address = Address(base) else { return signIn() }
        let client = client(address)
        guard client.signedIn else { return signIn() }
        do {
            let account = Account(try await client.me())
            if account.unfinished != nil { return signIn() }
            await enter(client, account)
        } catch let error as ApiError where error.signedOut {
            signIn(texts("tv_err_session_expired"))
        } catch {
            place = .offline(address.base)
        }
    }

    func signIn(_ error: String? = nil) {
        let server = stored.string(forKey: "server") ?? ""
        place = .signIn(SignInModel(server: server, texts, error: error, make: { [self] in client($0) }) { [weak self] staged, account in
            guard let self else { return }
            let client = client(staged.address)
            client.adopt(staged)
            stored.set(client.address.base, forKey: "server")
            Task { await self.enter(client, account) }
        })
    }

    private func enter(_ client: Client, _ account: Account) async {
        let session = Session(client, account, texts)
        await session.readPreferences()
        texts = session.texts
        client.onSignedOut { [weak self] in
            Task { @MainActor in
                guard let self, case .inside(let now) = self.place, now === session else { return }
                client.forgetSession()
                self.signIn(self.texts("tv_err_session_expired"))
            }
        }
        place = .inside(session)
    }

    func signOut() async {
        guard case .inside(let session) = place else { return }
        try? await session.client.signOut()
        session.client.forgetSession()
        signIn()
    }

    var words: Texts { texts }
}

/// Sessions in the keychain of the device, by server.
struct Keys: SessionStore {
    private func query(_ base: String) -> [CFString: Any] { [kSecClass: kSecClassGenericPassword, kSecAttrService: "cz.stremiooffline.session", kSecAttrAccount: base] }

    func load(_ base: String) -> [String: String] {
        var found: CFTypeRef?
        guard SecItemCopyMatching(query(base).merging([kSecReturnData: true]) { $1 } as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    func save(_ base: String, _ cookies: [String: String]) {
        guard let data = try? JSONEncoder().encode(cookies) else { return }
        if SecItemUpdate(query(base) as CFDictionary, [kSecValueData: data] as CFDictionary) == errSecItemNotFound {
            SecItemAdd(query(base).merging([kSecValueData: data, kSecAttrAccessible: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly]) { $1 } as CFDictionary, nil)
        }
    }
}
