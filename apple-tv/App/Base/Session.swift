import OfflineCore
import OfflineEngine
import Security
import SwiftUI

/// The signed-in account and what every page needs to know about it.
@MainActor @Observable
final class Session {
    enum Ending { case unfinished(String), expired }

    let client: Client
    private(set) var account: Account
    private(set) var preferences = Preferences()
    private(set) var texts: Texts
    /// Grows when something was played or marked, so that pages under the one on top read again.
    var changes = 0
    /// A film is on screen; nothing is asked for in the background.
    var isPlaying = false
    /// The last player storing where its film stopped.
    @ObservationIgnored var closing: Task<Void, Never>?
    /// What a phone of the same account asks of this television.
    let live: LiveReceiver
    var playsFromPhone: Bool
    /// Watching together with others.
    let room: PartyRoom

    /// The language was just changed in the settings, so they open again at the same row.
    let returnsToLanguage: Bool
    /// Starts over with the same account.
    @ObservationIgnored var again: (_ toLanguage: Bool) -> Void = { _ in }
    @ObservationIgnored var ended: (Ending) -> Void = { _ in }

    init(_ client: Client, _ account: Account, _ texts: Texts, returnsToLanguage: Bool = false) {
        (self.client, self.account, self.texts, self.returnsToLanguage) = (client, account, texts, returnsToLanguage)
        (live, playsFromPhone, room) = (LiveReceiver(client), client.device.playsFromPhone, PartyRoom(client, mayStart: !account.isChild))
        (live.join, live.interrupted) = ({ [weak room] in room?.join($0) }, { [weak room] in room?.interrupted() })
        room.open = { [weak live] in live?.openForParty($0, source: $1, at: $2, outcome: $3) }
        room.stored = { [weak self] in await self?.closing?.value }
    }

    /// Whether the server answers again, once for each outage of a page.
    func serverReturns(_ outage: ServerReturn) async -> Bool { await outage.comes { (try? await client.status()) != nil } }

    func readPreferences() async {
        guard let raw = try? await client.settings() else { return }
        preferences = Preferences(answer: raw)
        if let language = preferences.language { texts = Texts(language) }
    }

    /// The settings the server keeps now, after a change of `field`.
    func take(_ fresh: Preferences, changed field: String) {
        preferences = fresh
        if field == "uiLanguage", fresh.language != texts.language { again(true) } else if field == "homeLayout" { changes += 1 }
    }

    func take(avatar: JSON) { account = account.with(avatar: avatar) }

    var pictures: PictureScope { PictureScope(client.address, account) }

    /// What the account may do can change while the app is open. Another kind of account starts over.
    func readAccount() async {
        do {
            let now = Account(try await client.me())
            guard !now.name.isEmpty else { return }
            if let unfinished = now.unfinished { return ended(.unfinished(unfinished)) }
            if now.isChild != account.isChild || now.seesCatalogue != account.seesCatalogue { again(false) } else if now != account { account = now }
        } catch let error as ApiError where error.signedOut {
            ended(.expired)
        } catch {}
    }
}

/// From the start of the app to a signed-in account.
@MainActor @Observable
final class Entrance {
    enum Place { case opening, offline(String), signIn(SignInModel), chooser(Client), inside(Session) }
    private(set) var place = Place.opening
    private let stored = UserDefaults.standard
    private var texts = Texts(Locale.preferredLanguages.first ?? "en")
    private var confirming = false
    /// Grows with every step from one place to another, so that a late answer to an older one changes nothing.
    private var turn = 0

    init() {
        #if DEBUG
        // A test run hands over a server and a session, so that nobody types on the television.
        let given = ProcessInfo.processInfo.environment
        if let server = given["ATV_SERVER"], let address = Address(server), let cookies = given["ATV_COOKIES"] {
            stored.set(address.base, forKey: "server")
            Keys().save(address.base, Dictionary(cookies.components(separatedBy: "; ").compactMap { one in one.firstIndex(of: "=").map { (String(one[..<$0]), String(one[one.index(after: $0)...])) } }, uniquingKeysWith: { $1 }))
        }
        #endif
    }

    private func client(_ address: Address) -> Client {
        Client(address, transport: Web(), store: Keys(), device: DeviceChoices(model: "Apple TV", read: { UserDefaults.standard.string(forKey: $0) }, write: { UserDefaults.standard.set($1, forKey: $0) }), protectedPlayback: SystemEngine.playsProtected, onlineDevice: { SystemEngine.onlineDevice() })
    }

    func serverReturns(_ server: String, _ outage: ServerReturn) async -> Bool {
        guard let address = Address(server) else { return false }
        let client = client(address)
        return await outage.comes { (try? await client.status()) != nil }
    }

    private func step() -> Int {
        turn += 1
        return turn
    }

    func open() async {
        let mine = step()
        guard let base = stored.string(forKey: "server"), let address = Address(base) else { return signIn() }
        let client = client(address)
        guard client.signedIn else { return await nobodyIsHere(client, mine) }
        do {
            let account = Account(try await client.me())
            guard mine == turn else { return }
            if let unfinished = account.unfinished {
                client.forgetSession()
                return signIn(accountError(unfinished))
            }
            guard !account.name.isEmpty else { throw ApiError.notTheApp }
            await enter(client, account, mine)
        } catch let error as ApiError where error.signedOut {
            guard mine == turn else { return }
            client.forgetSession()
            await nobodyIsHere(client, mine, texts("tv_err_session_expired"))
        } catch {
            if mine == turn { place = .offline(address.base) }
        }
    }

    /// The accounts the device still remembers, or a sign-in when there are none.
    private func nobodyIsHere(_ client: Client, _ mine: Int, _ error: String? = nil) async {
        do {
            let known = try await client.profiles()["profiles"].items
            guard mine == turn else { return }
            if !known.isEmpty { return place = .chooser(client) }
        } catch let error as ApiError where error.key == "unreachable" {
            if mine == turn { place = .offline(client.address.base) }
            return
        } catch {}
        guard mine == turn else { return }
        signIn(error)
    }

    func signIn(_ error: String? = nil) { ask(error) }

    /// Signs another account in; Back returns to where it was asked for.
    func addAccount() {
        let before = place
        ask { [weak self] in
            guard let self else { return }
            _ = step()
            place = before
        }
    }

    /// Signs in on another server. The account here stays signed in; a child stays where it was put.
    func changeServer() {
        guard case .inside(let session) = place, !session.account.isChild else { return }
        ask(leaving: session.client.address) { [weak self] in
            guard let self else { return }
            _ = step()
            place = .inside(session)
            // Its rights may have changed, or its session ended, while the form was open.
            Task { await session.readAccount() }
        }
    }

    private func ask(_ error: String? = nil, leaving: Address? = nil, leave: (() -> Void)? = nil) {
        let server = stored.string(forKey: "server") ?? ""
        _ = step()
        place = .signIn(SignInModel(server: server, texts, error: error, leave: leave, leaving: leaving, make: { [self] in client($0) }) { [weak self] staged, account in
            guard let self else { return }
            // Its session is stored from here on, so there is no way back to the account before.
            place = .opening
            let client = client(staged.address)
            client.adopt(staged)
            stored.set(client.address.base, forKey: "server")
            let mine = step()
            Task { await self.enter(client, account, mine) }
        })
    }

    private func enter(_ client: Client, _ account: Account, _ mine: Int, toLanguage: Bool = false) async {
        let session = Session(client, account, texts, returnsToLanguage: toLanguage)
        await session.readPreferences()
        guard mine == turn else { return }
        texts = session.texts
        session.ended = { [weak self, weak session] ending in
            guard let self, let session else { return }
            Task { @MainActor in await self.accountEnded(session, ending) }
        }
        session.again = { [weak self, weak session] toLanguage in
            // A setting stored late belongs to an account that may not be here any more.
            guard let self, case .inside(let now) = place, now === session else { return }
            let mine = step()
            Task {
                guard let now = (try? await client.me()).map(Account.init), mine == self.turn else { return }
                await self.enter(client, now, mine, toLanguage: toLanguage)
            }
        }
        client.onSignedOut { [weak self, weak session] in Task { @MainActor in if let session { await self?.refused(session) } } }
        if !account.knowsDevice { Task { try? await client.rememberDevice() } }
        place = .inside(session)
    }

    /// Something was refused; only the server can say whether the sign-in is over.
    private func refused(_ session: Session) async {
        guard !confirming, case .inside(let now) = place, now === session else { return }
        confirming = true
        defer { confirming = false }
        await session.readAccount()
    }

    private func accountEnded(_ session: Session, _ ending: Session.Ending) async {
        guard case .inside(let now) = place, now === session else { return }
        let mine = step()
        session.client.forgetSession()
        switch ending {
        case .unfinished(let reason): signIn(accountError(reason))
        case .expired: await nobodyIsHere(session.client, mine, texts("tv_err_session_expired"))
        }
    }

    private func accountError(_ unfinished: String) -> String {
        texts(["setup": "tv_err_needs_setup", "password": "tv_err_must_change_password"][unfinished] ?? "tv_err_two_factor_setup")
    }

    /// The device has another account's session now.
    func switched() {
        place = .opening
        Task { await open() }
    }

    func signOut() async {
        guard case .inside(let session) = place else { return }
        place = .opening
        let mine = step(), client = session.client, others = try? await client.signOut()
        guard mine == turn else { return }
        client.forgetSession()
        if let others {
            if others == 0 {
                client.forgetDevice()
                signIn()
            } else {
                place = .chooser(client)
            }
        } else {
            await nobodyIsHere(client, mine)
        }
    }

    /// Nobody of those the device remembers stays.
    func signOutDevice() async {
        guard case .chooser(let client) = place else { return }
        _ = try? await client.signOut(device: true)
        client.forgetDevice()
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
