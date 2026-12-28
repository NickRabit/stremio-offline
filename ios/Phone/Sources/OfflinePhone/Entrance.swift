import Observation
import OfflineCore

public protocol Choices {
    subscript(key: String) -> String? { get set }
}

/// From the start of the app to a signed-in account.
@MainActor @Observable public final class Entrance {
    public enum Place {
        case opening
        case offline(String)
        case signIn(SignInModel)
        case firstRun(FirstRun)
        case password(PasswordChange)
        case secondFactor(SecondFactorSetup)
        case chooser(ProfilesModel)
        case inside(Session)
    }

    public private(set) var place: Place = .opening
    public private(set) var texts: Texts

    private let store: SessionStore
    private var choices: any Choices
    private let make: (Address) -> Client
    private var client: Client?
    private var server: (base: String, info: ServerInfo)?
    private let webMemory = WebCookieMemory()
    private let pockets: ((Client, _ account: String) -> PocketKeeper)?
    private var keeper: (server: String, account: String, keeper: PocketKeeper)?
    private var opened = false
    private var turn = 0
    private var answeredTurn = 0
    private var confirming = false
    private var pending: Pending?
    private var origin: Place?

    public init(store: SessionStore, choices: any Choices, language: String, pockets: ((Client, _ account: String) -> PocketKeeper)? = nil, make: @escaping (Address) -> Client) {
        (self.store, self.choices, texts, self.pockets, self.make) = (store, choices, Texts(language), pockets, make)
    }

    /// How long the start waits for the server before it opens what is in this device: for its first answer,
    /// and then, when it is only slow, for the rest.
    var patience: (first: Duration, rest: Duration) = (.seconds(2), .seconds(10))

    /// What is in this device for the account that was here last; nothing when there is nothing to play.
    private func pocketSession(_ client: Client, serverIsBack: Bool = false) async -> Session? {
        guard let account = choices["pocket"], let keeper = keeper(client, account), !keeper.store.ready.isEmpty else { return nil }
        let known = Account(keeper.store.read("account").with("role", "user").with("canSwitch", false))
        let session = Session(client, known, texts, serverInfo: ServerInfo(searchesEverywhere: true, away: true), keeper: keeper, pocket: true,
                              serverIsBack: serverIsBack)
        await session.readPreferences()
        return session
    }

    /// Goes from the server's pages to what is in this device.
    public func openPocket() async {
        guard case .inside(let session) = place, !session.pocket, let pocket = await pocketSession(session.client, serverIsBack: !session.server.away),
              case .inside(let now) = place, now === session else { return }
        _ = step()
        place = .inside(pocket)
    }

    /// Goes back to the pages of the server that answers again.
    public func leavePocket() async {
        guard case .inside(let session) = place, session.pocket else { return }
        await open(patient: true)
    }

    private func keeper(_ client: Client, _ account: String) -> PocketKeeper? {
        if let keeper, keeper.server == client.address.base, keeper.account == account { return keeper.keeper }
        guard let made = pockets?(client, account) else { return nil }
        keeper?.keeper.retire()
        keeper = (client.address.base, account, made)
        return made
    }

    private func retireKeeper() {
        keeper?.keeper.retire()
        keeper = nil
    }

    /// The system started the app, or let it go on, without a window.
    public func wake() async {
        if let keeper { return await keeper.keeper.wake() }
        guard !opened, let address = Address(choices["server"] ?? ""), choices["leaving"] == nil, choices["forget"] != "1",
              let account = choices["pocket"] else { return }
        let client = client(address)
        guard client.signedIn, let keeper = keeper(client, account) else { return }
        await keeper.wake()
    }

    public var expects: Bool { keeper?.keeper.expects == true }

    /// Starts, or asks again after the offline screen. A patient start waits for the server as long as it takes.
    public func open(patient: Bool = false) async {
        let first = !opened
        opened = true
        let mine = step()
        let saved = choices["server"] ?? ""
        guard let address = Address(saved) else {
            ask(server: saved)
            return
        }
        place = .opening
        let client = client(address)
        if choices["leaving"] == address.base, client.signedIn {
            await leave(client, mine)
            return
        }
        if first, choices["forget"] == "1" {
            client.forgetSession()
            await nobody(client, mine, signedOut: false)
            return
        }
        if client.signedIn {
            // On a plane nobody waits for a server that is not there.
            if !patient, await pocketSession(client) != nil {
                let patience = patience
                Task { [weak self] in
                    try? await Task.sleep(for: patience.first)
                    if let self, self.answeredTurn == mine { try? await Task.sleep(for: patience.rest) }
                    guard let self, mine == self.turn, case .opening = self.place,
                          let pocket = await self.pocketSession(client, serverIsBack: self.answeredTurn == mine),
                          mine == self.turn, case .opening = self.place else { return }
                    _ = self.step()
                    self.place = .inside(pocket)
                }
            }
            do {
                let info = try await client.serverInfo()
                answeredTurn = mine
                guard mine == turn else { return }
                remember(info, at: address)
                let account = Account(try await client.me())
                guard mine == turn else { return }
                if account.unfinished == "setup" {
                    client.forgetSession()
                    await firstRun(client, mine)
                } else if let unfinished = account.unfinished {
                    offer(unfinished, client: client, account: account, mine: step())
                } else {
                    await enter(client, account, recoveryLeft: nil, mine: mine)
                }
            } catch let error as ApiError where error.signedOut {
                guard mine == turn else { return }
                client.forgetSession()
                await nobody(client, mine, signedOut: true)
            } catch {
                guard mine == turn else { return }
                let pocket = await pocketSession(client)
                if mine == turn { place = pocket.map(Place.inside) ?? .offline(address.base) }
            }
            return
        }
        do {
            let info = try await client.serverInfo()
            guard mine == turn else { return }
            remember(info, at: address)
            let answer = try? await client.me()
            guard mine == turn else { return }
            if let answer, answer["setup"].isTrue {
                await firstRun(client, mine)
            } else {
                await nobody(client, mine, signedOut: false)
            }
        } catch {
            if mine == turn { place = .offline(address.base) }
        }
    }

    /// Opens another address from the offline page.
    public func changeServer() {
        switch place {
        case .offline:
            ask(server: choices["server"] ?? "")
        case .inside(let session):
            ask(server: session.client.address.base)
        default:
            break
        }
    }

    /// Adds an account without discarding the one that was here if this is left unfinished.
    public func addAccount() {
        let server: String
        switch place {
        case .inside(let session):
            server = session.client.address.base
        case .chooser:
            guard let saved = choices["server"] else { return }
            server = saved
        default:
            return
        }
        origin = place
        ask(server: server, adding: true)
    }

    public func signOut() async {
        switch place {
        case .inside(let session):
            await leave(session.client, step())
        case .password, .secondFactor:
            guard let pending else { return }
            if origin != nil { restoreOrigin(); return }
            await leave(pending.client, step())
        default:
            break
        }
    }

    /// A server that is away hears about it on the next start, before anybody gets in.
    private func leave(_ client: Client, _ mine: Int) async {
        place = .opening
        choices["pocket"] = nil
        retireKeeper()
        let base = client.address.base
        var remaining: Int?
        do {
            remaining = try await client.signOut()
        } catch let error as ApiError where error.isAway {
            guard mine == turn else { return }
            let kept = self.client(client.address)
            if kept !== client { kept.adopt(client) }
            (choices["server"], choices["leaving"]) = (base, base)
            place = .offline(base)
            return
        } catch {}
        guard mine == turn else { return }
        client.forgetSession()
        (choices["forget"], choices["leaving"]) = (nil, nil)
        if remaining == 0 {
            client.forgetDevice()
            ask(server: base)
        } else {
            await nobody(client, mine, signedOut: false)
        }
    }

    public func signOutDevice() async {
        guard case .chooser = place, let saved = choices["server"], let address = Address(saved) else { return }
        let mine = step(), client = client(address)
        place = .opening
        _ = try? await client.signOut(device: true)
        guard mine == turn else { return }
        client.forgetDevice()
        choices["forget"] = nil
        ask(server: client.address.base)
    }

    /// Another account's session is about to be stored. The app may be closed right after that,
    /// and the films of the account before must not open for it.
    public func leaving() { choices["pocket"] = nil }

    /// Another account's session has arrived.
    public func switched() {
        _ = step()
        place = .opening
        (choices["forget"], choices["pocket"]) = (nil, nil)
        Task { [weak self] in await self?.open() }
    }

    private func step() -> Int {
        turn += 1
        return turn
    }

    private func client(_ address: Address) -> Client {
        if let client, client.address == address { return client }
        let made = make(address)
        client = made
        if server?.base != address.base { server = nil }
        return made
    }

    private func remember(_ info: JSON, at address: Address) {
        server = (address.base, ServerInfo(info))
    }

    private func serverInfo(for address: Address, mine: Int) async -> ServerInfo {
        if let server, server.base == address.base { return server.info }
        let info = ServerInfo((try? await client(address).serverInfo()) ?? .null)
        guard mine == turn else { return info }
        server = (address.base, info)
        return info
    }

    private func ask(server: String, error: String? = nil, adding: Bool = false) {
        let mine = step(), fallback = make
        let reference = SignInReference()
        let model = SignInModel(server: server, texts, error: error, leave: adding ? { [weak self] in self?.restoreOrigin() } : nil,
                                finishes: true, empty: { [weak self] staged in
                                    guard let self, mine == self.turn, let offered = reference.model else { return }
                                    let value = offered.server, next = self.step()
                                    self.place = .opening
                                    Task { @MainActor in
                                        guard next == self.turn, offered.server == value else { return }
                                        await self.firstRun(staged, next)
                                    }
                                }, make: { [weak self] address in
                                    self?.client(address) ?? fallback(address)
                                }) { [weak self] staged, account in
            guard let reference = reference.model else { return }
            self?.complete(staged, account, recoveryLeft: reference.recoveryLeft, remember: reference.remember, after: mine)
        }
        reference.model = model
        if adding {
            origin = origin ?? place
        } else {
            origin = nil
            pending = nil
        }
        place = .signIn(model)
    }

    private func complete(_ staged: Client, _ account: Account, recoveryLeft: Int?, remember: Bool, after mine: Int) {
        guard mine == turn else { return }
        let next = step()
        place = .opening
        Task { @MainActor in await accept(staged, account, recoveryLeft: recoveryLeft, remember: remember, mine: next) }
    }

    private func accept(_ staged: Client, _ account: Account, recoveryLeft: Int?, remember: Bool, mine: Int) async {
        guard mine == turn else { return }
        let account = pending.map { merge($0.account, account) } ?? account
        if let unfinished = account.unfinished {
            if unfinished == "setup" {
                await firstRun(staged, step())
            } else {
                offer(unfinished, client: staged, account: account, mine: step(), recoveryLeft: recoveryLeft, remember: remember)
            }
            return
        }
        place = .opening
        choices["server"] = staged.address.base
        choices["forget"] = remember ? nil : "1"
        if choices["leaving"] == staged.address.base { choices["leaving"] = nil }
        choices["pocket"] = nil
        let base = client(staged.address)
        if base !== staged { base.adopt(staged) }
        pending = nil
        origin = nil
        await enter(base, account, recoveryLeft: recoveryLeft, mine: mine)
    }

    private func merge(_ before: Account, _ after: Account) -> Account {
        guard case .object(var fields) = before.raw, case .object(let changes) = after.raw else { return after }
        fields.merge(changes) { $1 }
        return Account(.object(fields))
    }

    private func offer(_ unfinished: String, client: Client, account: Account, mine: Int, recoveryLeft: Int? = nil, remember: Bool = true) {
        guard mine == turn else { return }
        pending = Pending(client: client, account: account, recoveryLeft: recoveryLeft, remember: remember)
        let leave: (() -> Void)? = origin == nil ? nil : { [weak self] in self?.restoreOrigin() }
        switch unfinished {
        case "password":
            place = .password(PasswordChange(client, account: account, texts: texts, leave: leave) { [weak self] client, account in
                guard let self, let saved = self.pending else { return }
                self.complete(client, account, recoveryLeft: saved.recoveryLeft, remember: saved.remember, after: mine)
            })
        case "second-factor":
            place = .secondFactor(SecondFactorSetup(client, account: account, texts: texts, leave: leave) { [weak self] client, account in
                guard let self, let saved = self.pending else { return }
                self.complete(client, account, recoveryLeft: saved.recoveryLeft, remember: saved.remember, after: mine)
            })
        default:
            ask(server: client.address.base, error: account.unfinished == "setup" ? texts("tv_err_needs_setup") : texts("tv_err_two_factor_setup"))
        }
    }

    private func firstRun(_ client: Client, _ mine: Int) async {
        guard mine == turn else { return }
        let isRestricted = (await serverInfo(for: client.address, mine: mine)).restricted
        guard mine == turn else { return }
        let model = FirstRun(client, texts, language: texts.language, restricted: isRestricted, changed: { [weak self] next in
            guard let self, mine == self.turn else { return }
            self.texts = next
        }, changeServer: { [weak self] in
            guard let self, mine == self.turn else { return }
            self.ask(server: "")
        }, taken: { [weak self] in
            guard let self, mine == self.turn else { return }
            _ = self.step()
            self.choices["server"] = client.address.base
            Task { await self.open() }
        }) { [weak self] client, account in
            self?.complete(client, account, recoveryLeft: nil, remember: true, after: mine)
        }
        place = .firstRun(model)
    }

    private func enter(_ client: Client, _ account: Account, recoveryLeft: Int?, mine: Int) async {
        let info = await serverInfo(for: client.address, mine: mine)
        guard mine == turn else { return }
        // A child's account may save nothing, so it has nothing here either.
        let owner = account.raw["id"].text ?? account.name
        let keeper = account.isChild ? nil : keeper(client, owner)
        if keeper == nil { retireKeeper() }
        choices["pocket"] = keeper == nil ? nil : owner
        let session = Session(client, account, texts, restricted: info.restricted, recoveryLeft: recoveryLeft, serverInfo: info, keeper: keeper)
        session.use(webMemory)
        await session.readPreferences()
        guard mine == turn else { return }
        texts = session.texts
        session.again = { [weak self, weak session] _ in
            guard let self, let session, case .inside(let now) = self.place, now === session else { return }
            self.server = (client.address.base, session.server)
            let mine = self.step()
            self.place = .opening
            Task { await self.enter(client, session.account, recoveryLeft: session.recoveryLeft, mine: mine) }
        }
        session.ended = { [weak self, weak session] ending in
            guard let self, let session else { return }
            Task { @MainActor in await self.accountEnded(session, ending) }
        }
        session.doubted = { [weak self, weak session] in
            guard let self, let session, case .inside(let now) = self.place, now === session else { return }
            self.choices["pocket"] = nil
        }
        session.confirmed = { [weak self, weak session] now in
            guard let self, let session, case .inside(let shown) = self.place, shown === session, keeper != nil,
                  (now.raw["id"].text ?? now.name) == owner else { return }
            self.choices["pocket"] = owner
        }
        client.onSignedOut { [weak self, weak session] in
            Task { @MainActor in if let session { await self?.refused(session) } }
        }
        if account.raw["deviceCredential"].isNull { Task { try? await client.rememberDevice() } }
        place = .inside(session)
        if let keeper { Task { await keeper.meet() } }
    }

    private func refused(_ session: Session) async {
        guard !confirming, case .inside(let now) = place, now === session else { return }
        confirming = true
        defer { confirming = false }
        await session.readAccount()
    }

    private func accountEnded(_ session: Session, _ ending: Session.Ending) async {
        guard case .inside(let now) = place, now === session else { return }
        let client = session.client
        switch ending {
        case .unfinished(let reason):
            offer(reason, client: client, account: session.account, mine: step(), recoveryLeft: session.recoveryLeft)
        case .expired:
            let mine = step()
            place = .opening
            client.forgetSession()
            choices["forget"] = nil
            await nobody(client, mine, signedOut: true)
        }
    }

    private func nobody(_ client: Client, _ mine: Int, signedOut: Bool) async {
        do {
            let answer = try await client.profiles()
            guard mine == turn else { return }
            if !answer["profiles"].items.isEmpty { return await chooser(client, mine, signedOut: signedOut) }
        } catch let error as ApiError where error.key == "unreachable" || error.status == 0 {
            if mine == turn { place = .offline(client.address.base) }
            return
        } catch let error as ApiError where error.status == 401 {
            // No remembered account can be offered without a session.
        } catch {
            guard mine == turn else { return }
        }
        guard mine == turn else { return }
        ask(server: client.address.base, error: signedOut ? texts("auth_signed_out_remotely") : nil)
    }

    private func chooser(_ client: Client, _ mine: Int, signedOut: Bool) async {
        let model = ProfilesModel(client, texts, chooser: true, asksCode: true, empty: { [weak self] in
            guard let self, mine == self.turn else { return }
            self.ask(server: client.address.base, error: signedOut ? self.texts("auth_signed_out_remotely") : nil)
        }, leaving: { [weak self] in self?.leaving() }, switched: { [weak self] in self?.switched() })
        place = .chooser(model)
        await model.load()
    }

    private func restoreOrigin() {
        guard let before = origin else { return }
        let abandoned = pending, mine = step()
        origin = nil
        pending = nil
        guard let abandoned else { place = before; return }
        place = .opening
        Task { await giveBack(before, abandoned.client, mine) }
    }

    /// Signing in as somebody else has ended the session that was here, so the server says whether it still holds.
    private func giveBack(_ before: Place, _ abandoned: Client, _ mine: Int) async {
        _ = try? await abandoned.signOut()
        guard mine == turn else { return }
        guard case .inside(let session) = before else {
            place = before
            if case .chooser(let model) = before { await model.load() }
            return
        }
        do {
            _ = try await session.client.me()
        } catch let error as ApiError where error.signedOut {
            guard mine == turn else { return }
            session.client.forgetSession()
            await nobody(session.client, mine, signedOut: false)
            return
        } catch {}
        if mine == turn { place = before }
    }

    public var words: Texts { texts }
}

private struct Pending {
    let client: Client
    let account: Account
    let recoveryLeft: Int?
    let remember: Bool
}

private final class SignInReference {
    weak var model: SignInModel?
}
