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

    public enum Offer: Equatable, Sendable {
        case none
        case device
        case server
    }

    public private(set) var place: Place = .opening
    public private(set) var arriving: Session?
    public private(set) var arrivingQuery: String?
    public private(set) var offer: Offer = .none
    public private(set) var arrivedByItself = false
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
    private var origin: Place? { didSet { if origin == nil { leftServer = nil } } }
    /// Set while another server is being looked for.
    private var leftServer: Address?
    private var crossing = Crossing(opens: false)
    private var lookTask: Task<Void, Never>?
    private var arrivalTask: Task<Void, Never>?
    private var retryTask: Task<Void, Never>?
    private var networkThere: Bool?
    private var appActive = true
    private var pageHeld = false
    private var networkGeneration = 0
    private var transition: Transition?
    private var changeSequence = 0
    private var activeAction: Int?
    private var returningByHand = false
    private var pendingRestart: Session?
    private var pendingRefusal: Session?
    private var refusing = false
    private var waitingForChange = false
    private var lastPlace: PagePlace?
    private var returnPlace: PagePlace?
    /// Where the device's pages were opened for the place the server's page was left at.
    private var openedPlace: PagePlace?
    private var movedSinceChange = false
    private var ignoreFirstPlace = false
    private var arrivingPlace: PagePlace?
    private var stand: PageStand?
    private weak var standOwner: Session?

    private struct Transition {
        enum Direction {
            case device
            case server
        }

        let direction: Direction
        let source: Session?
        let id: Int
        let generation: Int
        let automatic: Bool
        let verifiedTurn: Int?
    }

    private struct Verified {
        let account: Account
        let turn: Int
        let client: Client
    }

    private struct ServerPreparation {
        let session: Session
        let keeper: PocketKeeper?
        let keeperKey: (server: String, account: String)?
        let owner: String
    }

    public init(store: SessionStore, choices: any Choices, language: String, pockets: ((Client, _ account: String) -> PocketKeeper)? = nil, make: @escaping (Address) -> Client) {
        (self.store, self.choices, texts, self.pockets, self.make) = (store, choices, Texts(language), pockets, make)
    }

    /// How long the start waits for the server before it opens what is in this device: for its first answer,
    /// and then, when it is only slow, for the rest.
    var patience: (first: Duration, rest: Duration) = (.seconds(2), .seconds(10))
    var arrivalPatience: Duration = Entrance.arrivalWait
    /// How long a change to the device rests after its page did not come.
    var retryPatience: Duration = .seconds(30)

    /// What is in this device for the account that was here last; nothing when there is nothing to play.
    private func pocketSession(_ client: Client) async -> Session? {
        guard let account = choices["pocket"], let keeper = keeper(client, account) else { return nil }
        // Only a device with nothing else to open waits for what came while the app was not running.
        if keeper.store.opens { Task { await keeper.takeIn() } } else { await keeper.takeIn() }
        guard keeper.store.opens else { return nil }
        let saved = keeper.store.read("account")
        var fields = saved.fields ?? [:]
        if fields["id"]?.isNull != false { fields["id"] = .string(account) }
        let identified = JSON.object(fields)
        let known = Account(identified.with("role", "user").with("canSwitch", false))
        let session = Session(client, known, texts, serverInfo: ServerInfo(searchesEverywhere: true, away: true),
                              keeper: keeper, pocket: true)
        await session.readPreferences()
        return session
    }

    /// Goes from the server's pages to what is in this device.
    public func openPocket() async {
        dropArrival()
        guard case .inside(let session) = place, !session.pocket, session.keeper?.store.opens == true else { return }
        waitingForChange = false
        refreshOpens(at: ContinuousClock().now)
        crossing.choseOffline(at: ContinuousClock().now)
        returningByHand = false
        let action = beginAction()
        await runWish(automatic: false, change: action)
        finishAction(action)
        publishWish()
    }

    /// Goes back to the pages of the server that answers again.
    public func leavePocket() async {
        guard activeAction == nil, transition == nil, arriving == nil else { return }
        dropArrival()
        guard case .inside(let session) = place, session.pocket else { return }
        let action = beginAction(), generation = networkGeneration
        returningByHand = true
        waitingForChange = false
        let now = ContinuousClock().now
        crossing.hasSomething(toOpen: true, at: now)
        crossing.asksBack(at: now)
        await probe(session)
        guard isCurrent(action), generation == networkGeneration, !pageHeld,
              case .inside(let shown) = place, shown === session,
              let verified = lastVerified, verified.client === session.client,
              verified.turn == session.client.cookiesTurn, shown.verifiedTurn == verified.turn else {
            finishAction(action)
            return
        }
        await runWish(automatic: false, change: action)
        finishAction(action)
        publishWish()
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

    public func network(isThere: Bool) {
        let changed = networkThere != isThere
        networkThere = isThere
        if changed { networkGeneration += 1 }
        guard case .inside(let session) = place else {
            if changed, !isThere, opened, case .opening = place, let saved = choices["server"], let address = Address(saved),
               let client, client.address == address, client.signedIn {
                let mine = turn
                Task { [weak self] in
                    guard let self, mine == self.turn, let pocket = await self.pocketSession(client),
                          mine == self.turn, self.networkThere == false, case .opening = self.place else { return }
                    _ = self.step()
                    await self.beginDevice(with: pocket, automatic: true)
                }
            }
            return
        }
        session.pathChanged(isThere)
        if let arriving { arriving.pathChanged(isThere) }
        let now = ContinuousClock().now
        refreshOpens(at: now)
        crossing.network(isThere: isThere, at: now)
        guard changed else {
            if isThere { Task { await probe(session) } }
            publishWish()
            return
        }
        if !isThere { lastVerified = nil }
        dropArrival()
        if isThere, transition == nil { Task { await probe(session) } }
        publishWish()
    }

    public func active(_ now: Bool) {
        appActive = now
        let instant = ContinuousClock().now
        if !now {
            lookTask?.cancel()
            lookTask = nil
            // What was found out before the app slept is asked again when it wakes.
            dropArrival()
        }
        refreshOpens(at: instant)
        crossing.active(now, at: instant)
        if now, networkThere != false, case .inside(let session) = place {
            Task { await probe(session) }
        }
        publishWish()
    }

    public func held(_ now: Bool) {
        pageHeld = now
        let instant = ContinuousClock().now
        refreshOpens(at: instant)
        crossing.pageHeld(now, at: instant)
        if now { dropArrival() }
        if !now, let waiting = pendingRestart {
            pendingRestart = nil
            if contains(waiting) { restart(waiting) }
            return
        }
        if !now, let waiting = pendingRefusal {
            pendingRefusal = nil
            guard case .inside(let shown) = place, shown.client === waiting.client else { return }
            Task { await open(patient: true) }
            return
        }
        publishWish()
    }

    /// Where a page is now. The first word of a page that has just arrived is where it was opened.
    public func moved(to place: PagePlace, in session: Session? = nil) {
        if let session, session === arriving {
            arrivingPlace = place
            return
        }
        if let session {
            guard contains(session) else { return }
        }
        if arriving != nil, place != lastPlace {
            // The new page was being opened where the person no longer is.
            lastPlace = place
            if case .inside(let shown) = self.place, shown.pocket { movedSinceChange = place != openedPlace }
            dropArrival()
            publishWish()
            return
        }
        if ignoreFirstPlace {
            ignoreFirstPlace = false
            lastPlace = place
            return
        }
        lastPlace = place
        if case .inside(let session) = self.place, session.pocket {
            // A page that opens a film says its library first, and the film a moment later.
            movedSinceChange = place != openedPlace
        }
    }

    /// Starts, or asks again after the offline screen. A patient start waits for the server as long as it takes.
    public func open(patient: Bool = false) async {
        refusing = false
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
            if let available = await pocketSession(client) {
                guard mine == turn else { return }
                let offlineByHand = choseOfflineByHand(for: client, owner: offlineOwner())
                if networkThere == false || (!patient && offlineByHand) {
                    guard mine == turn, case .opening = place else { return }
                    let automatic = networkThere == false && !offlineByHand
                    await beginDevice(with: available, automatic: automatic)
                    return
                }
                if !patient {
                    let patience = patience
                    Task { [weak self] in
                        try? await Task.sleep(for: patience.first)
                        if let self, self.answeredTurn == mine { try? await Task.sleep(for: patience.rest) }
                        guard let self, mine == self.turn, case .opening = self.place else { return }
                        _ = self.step()
                        await self.beginDevice(with: available, automatic: true)
                    }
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
                let available = await pocketSession(client)
                guard mine == turn, case .opening = place else { return }
                if let available {
                    answeredTurn = -1
                    _ = step()
                    await beginDevice(with: available, automatic: true)
                } else {
                    place = .offline(address.base)
                }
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

    /// Opens another address. Whoever is signed in here stays so and can come back; a child stays where it was put.
    public func changeServer() {
        if case .inside(let session) = place, session.account.isChild { return }
        dropArrival()
        switch place {
        case .offline:
            ask(server: choices["server"] ?? "")
        case .inside(let session):
            (origin, leftServer) = (place, session.client.address)
            ask(server: session.client.address.base, adding: true)
        default:
            break
        }
    }

    /// Adds an account without discarding the one that was here if this is left unfinished.
    public func addAccount() {
        dropArrival()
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
        (origin, leftServer) = (place, nil)
        ask(server: server, adding: true)
    }

    /// Nobody is signed in here any more, also when the server could not be told yet.
    public var nobodyHere: Bool {
        switch place {
        case .opening, .inside: false
        default: client?.signedIn != true || choices["leaving"] == client?.address.base
        }
    }

    /// Its page is gone for good. What still waits for an answer must not write down any more whose films open here.
    public func abandon() {
        place = .opening
        _ = step()
    }

    public func signOut() async {
        dropArrival()
        choices["offline-by-hand"] = nil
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
        if case .inside(let session) = place { session.cancelCopies() }
        place = .opening
        choices["pocket"] = nil
        choices["offline-by-hand"] = nil
        forgetPlaces()
        retireKeeper()
        let base = client.address.base
        // Before the server answers: if the app ends or the page goes meanwhile, the next start finishes it.
        if client === self.client { choices["leaving"] = base }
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
        choices["offline-by-hand"] = nil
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
    public func leaving() {
        cancelCopies()
        dropArrival()
        clearHeldActions()
        choices["pocket"] = nil
        choices["offline-by-hand"] = nil
    }

    /// Another account's session has arrived.
    public func switched() {
        cancelCopies()
        dropArrival()
        _ = step()
        place = .opening
        (choices["forget"], choices["pocket"], choices["offline-by-hand"]) = (nil, nil, nil)
        forgetPlaces()
        Task { [weak self] in await self?.open() }
    }

    private func cancelCopies() {
        if case .inside(let session) = place { session.cancelCopies() }
        arriving?.cancelCopies()
    }

    private func step() -> Int {
        turn += 1
        dropArrival()
        clearHeldActions()
        return turn
    }

    private func nextChange() -> Int {
        changeSequence += 1
        return changeSequence
    }

    private func beginAction() -> Int {
        let id = nextChange()
        activeAction = id
        return id
    }

    private func finishAction(_ id: Int) {
        if activeAction == id { activeAction = nil }
    }

    private func isCurrent(_ id: Int) -> Bool {
        changeSequence == id
    }

    private func invalidateChanges() {
        changeSequence += 1
        activeAction = nil
    }

    private func clearHeldActions() {
        pendingRestart = nil
        pendingRefusal = nil
        refusing = false
    }

    private func client(_ address: Address) -> Client {
        if let client, client.address == address { return client }
        if let client, client.address.base != address.base {
            choices["offline-by-hand"] = nil
            forgetPlaces()
        }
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
                                leaving: adding ? leftServer : nil, finishes: true, empty: { [weak self] staged in
                                    guard let self, mine == self.turn, let offered = reference.model else { return }
                                    let value = offered.server, next = self.step()
                                    self.place = .opening
                                    Task { @MainActor in
                                        guard next == self.turn, offered.server == value else { return }
                                        await self.firstRun(staged, next)
                                    }
                                }, make: { [weak self] address in
                                    guard let self else { return fallback(address) }
                                    // Only looking at another server must not touch the account that may be returned to.
                                    return adding && client?.address.base != address.base ? fallback(address) : client(address)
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
        if let left = choices["server"], left != staged.address.base, choices["forget"] == "1", let address = Address(left) {
            // Nobody asked for that sign-in to be remembered, and the next start asks only about this server.
            make(address).forgetSession()
        }
        choices["server"] = staged.address.base
        choices["forget"] = remember ? nil : "1"
        if choices["leaving"] == staged.address.base { choices["leaving"] = nil }
        choices["pocket"] = nil
        choices["offline-by-hand"] = nil
        forgetPlaces()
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
            self.ask(server: "", adding: self.origin != nil)
        }, taken: { [weak self] in
            guard let self, mine == self.turn else { return }
            if self.origin != nil {
                self.ask(server: client.address.base, adding: true)
                return
            }
            _ = self.step()
            self.choices["server"] = client.address.base
            Task { await self.open() }
        }) { [weak self] client, account in
            self?.complete(client, account, recoveryLeft: nil, remember: true, after: mine)
        }
        place = .firstRun(model)
    }

    private func prepareServerSession(_ client: Client, _ account: Account, recoveryLeft: Int?, mine: Int,
                                      change: Int? = nil, verifiedTurn: Int? = nil) async -> ServerPreparation? {
        let info = await serverInfo(for: client.address, mine: mine)
        guard mine == turn, change.map(isCurrent) ?? true,
              verifiedTurn.map({ client.cookiesTurn == $0 }) ?? true else { return nil }
        let owner = account.raw["id"].text ?? account.name
        let keeper: PocketKeeper?
        if account.isChild {
            keeper = nil
        } else if let known = self.keeper, known.server == client.address.base, known.account == owner {
            keeper = known.keeper
        } else {
            keeper = pockets?(client, owner)
        }
        let session = Session(client, account, texts, restricted: info.restricted, recoveryLeft: recoveryLeft, serverInfo: info, keeper: keeper)
        session.use(webMemory)
        await session.readPreferences()
        guard mine == turn, change.map(isCurrent) ?? true,
              verifiedTurn.map({ client.cookiesTurn == $0 }) ?? true else {
            if keeper !== self.keeper?.keeper { keeper?.retire() }
            return nil
        }
        return ServerPreparation(session: session, keeper: keeper,
                                 keeperKey: keeper.map { _ in (client.address.base, owner) }, owner: owner)
    }

    private func commit(_ prepared: ServerPreparation) -> Session {
        if let keeper = prepared.keeper, let key = prepared.keeperKey {
            if self.keeper?.keeper !== keeper {
                self.keeper?.keeper.retire()
                self.keeper = (key.server, key.account, keeper)
            }
        } else {
            retireKeeper()
        }
        choices["pocket"] = prepared.keeper == nil ? nil : prepared.owner
        return prepared.session
    }

    private func enter(_ client: Client, _ account: Account, recoveryLeft: Int?, mine: Int) async {
        let cookies = client.cookiesTurn
        guard let prepared = await prepareServerSession(client, account, recoveryLeft: recoveryLeft, mine: mine) else { return }
        if client.cookiesTurn != cookies {
            // The page may have brought another account's session meanwhile.
            let now = try? await client.me()
            guard mine == turn else { return }
            guard let now, owner(Account(now)) == prepared.owner else {
                if prepared.keeper !== keeper?.keeper { prepared.keeper?.retire() }
                await open()
                return
            }
        }
        let session = commit(prepared), owner = prepared.owner
        texts = session.texts
        wire(session, owner: owner)
        if account.raw["deviceCredential"].isNull { Task { try? await client.rememberDevice() } }
        place = .inside(session)
        if !session.pocket { session.copyFavoritesAndLists() }
        arrivedByItself = false
        if !choseOfflineByHand(for: client, owner: owner) { choices["offline-by-hand"] = nil }
        resetCrossing(shown: .server, opens: session.keeper?.store.opens == true, manual: false)
        if !session.pocket, let keeper = session.keeper { Task { await keeper.meet() } }
    }

    private func wire(_ session: Session, owner: String) {
        session.again = { [weak self, weak session] _ in
            guard let self, let session, self.contains(session) else { return }
            session.cancelCopies()
            if self.arriving === session {
                self.dropArrival()
                if session.againNeedsPage, self.pageHeld {
                    self.pendingRestart = session
                } else {
                    self.restart(session)
                }
                return
            }
            if self.arriving != nil || self.transition != nil { self.dropArrival() }
            if session.againNeedsPage, self.pageHeld {
                self.pendingRestart = session
                return
            }
            if !session.againNeedsPage {
                self.forgetPlaces()
                self.lastVerified = nil
            }
            self.restart(session)
        }
        session.ended = { [weak self, weak session] ending in
            guard let self, let session, self.contains(session) else { return }
            session.cancelCopies()
            if self.arriving === session {
                self.dropArrival()
                return
            }
            if self.arriving != nil || self.transition != nil { self.dropArrival() }
            Task { @MainActor in await self.accountEnded(session, ending) }
        }
        session.doubted = { [weak self, weak session] in
            guard let self, let session, self.contains(session) else { return }
            session.cancelCopies()
            self.choices["pocket"] = nil
            // The coming page may only have had its cookie renewed. It is not shown before that is confirmed.
            if self.arriving === session { return }
            self.dropArrival()
            self.clearHeldActions()
            self.lastVerified = nil
        }
        session.confirmed = { [weak self, weak session] now in
            guard let self, let session, self.contains(session), session.keeper != nil,
                  self.owner(now) == owner else { return }
            self.choices["pocket"] = owner
        }
        session.probed = { [weak self, weak session] result in
            guard let self, let session else { return }
            self.heard(result, from: session)
        }
        listenSignedOut(session)
    }

    private func listenSignedOut(_ session: Session) {
        session.client.onSignedOut { [weak self, weak session] in
            Task { @MainActor in
                guard let self, let session, self.contains(session) else { return }
                guard !session.isProbingServer, !self.refusing else { return }
                if self.arriving === session {
                    self.dropArrival()
                    if self.pageHeld { self.pendingRefusal = session }
                    else { await self.open(patient: true) }
                } else {
                    if self.transition != nil { self.dropArrival() }
                    await self.refused(session)
                }
            }
        }
    }

    private func restart(_ session: Session) {
        session.cancelCopies()
        let client = session.client
        server = (client.address.base, session.server)
        let mine = step()
        place = .opening
        Task { await enter(client, session.account, recoveryLeft: session.recoveryLeft, mine: mine) }
    }

    public func contains(_ session: Session) -> Bool {
        if arriving === session { return true }
        if case .inside(let now) = place { return now === session }
        return false
    }

    static let arrivalWait: Duration = .seconds(15)

    private func resetCrossing(shown: Crossing.Shown, opens: Bool, manual: Bool) {
        lookTask?.cancel()
        lookTask = nil
        crossing = Crossing(opens: opens, shown: .server)
        let now = ContinuousClock().now
        if let networkThere {
            crossing.path(isThere: networkThere, at: now)
            if case .inside(let session) = place { session.pathChanged(networkThere) }
        }
        if !appActive { crossing.active(false, at: now) }
        crossing.showing(shown, at: now)
        if shown == .device, manual { crossing.choseOffline(at: now) }
        publishWish()
    }

    private func publishWish() {
        switch crossing.wish {
        case .offerDevice: offer = .device
        case .offerServer: offer = .server
        default: offer = .none
        }
        scheduleLook()
        requestWishIfNeeded()
    }

    private func scheduleLook() {
        lookTask?.cancel()
        lookTask = nil
        guard appActive, let at = crossing.nextLook else { return }
        let clock = ContinuousClock()
        let wait = clock.now.duration(to: at)
        lookTask = Task { [weak self] in
            if wait > .zero {
                do { try await Task.sleep(for: wait) } catch { return }
            }
            guard let self, !Task.isCancelled else { return }
            self.refreshOpens(at: clock.now)
            self.crossing.look(at: clock.now)
            self.publishWish()
        }
    }

    private func requestWishIfNeeded() {
        guard activeAction == nil, transition == nil, !pageHeld, !waitingForChange,
              [.goToDevice, .goToServer].contains(crossing.wish) else { return }
        let automatic = crossing.wish == .goToDevice ? !crossing.offersOfflineByHand : !returningByHand
        let action = beginAction()
        Task { [weak self] in
            guard let self else { return }
            await self.runWish(automatic: automatic, change: action)
            self.finishAction(action)
            if self.isCurrent(action) { self.publishWish() }
        }
    }

    private func runWish(automatic: Bool, change: Int) async {
        guard isCurrent(change), !transitionSet, !pageHeld, !waitingForChange,
              case .inside(let shown) = place else { return }
        switch crossing.wish {
        case .goToDevice where !shown.pocket:
            let generation = networkGeneration, cookies = shown.client.cookiesTurn
            transition = Transition(direction: .device, source: shown, id: change, generation: generation,
                                    automatic: automatic, verifiedTurn: nil)
            guard let pocket = await pocketSession(shown.client) else {
                if isCurrent(change) {
                    transition = nil
                    waitingForChange = true
                }
                return
            }
            guard isCurrent(change), transition?.id == change, generation == networkGeneration,
                  shown.client.cookiesTurn == cookies, !pageHeld,
                  case .inside(let now) = place, now === shown else {
                cancelTransition(change)
                return
            }
            await beginDevice(with: pocket, automatic: automatic, change: change)
        case .goToServer where shown.pocket:
            await beginReturn(from: shown, automatic: automatic, change: change)
        default:
            break
        }
    }

    private var transitionSet: Bool { transition != nil }

    private func beginDevice(with pocket: Session, automatic: Bool, change: Int? = nil) async {
        guard change == nil || isCurrent(change!) else { return }
        lastVerified = nil
        let owner = owner(pocket.account)
        wire(pocket, owner: owner)
        let old = { () -> Session? in
            if case .inside(let session) = self.place { return session }
            return nil
        }()
        old?.cancelCopies()
        guard let old else {
            place = .inside(pocket)
            arrivedByItself = automatic
            texts = pocket.texts
            if !automatic { persistOfflineChoice(for: pocket) }
            resetCrossing(shown: .device, opens: pocket.keeper?.store.opens == true, manual: !automatic)
            if automatic, networkThere != false { Task { await probe(pocket) } }
            return
        }
        guard let change, isCurrent(change), let pending = transition, pending.id == change,
              pending.direction == .device, pending.source === old else { return }
        returnPlace = lastPlace
        movedSinceChange = false
        if !automatic { persistOfflineChoice(for: pocket) }
        setArriving(pocket, from: old, direction: .device)
    }

    private func beginReturn(from shown: Session, automatic: Bool, change: Int) async {
        guard isCurrent(change), transition == nil, !pageHeld,
              let verified = lastVerified, verified.client === shown.client,
              verified.turn == shown.client.cookiesTurn, shown.verifiedTurn == verified.turn else {
            if isCurrent(change) { waitingForChange = true }
            return
        }
        let mine = turn, generation = networkGeneration
        transition = Transition(direction: .server, source: shown, id: change, generation: generation,
                                automatic: automatic, verifiedTurn: verified.turn)
        guard let prepared = await prepareServerSession(shown.client, verified.account, recoveryLeft: nil, mine: mine,
                                                         change: change, verifiedTurn: verified.turn) else {
            cancelTransition(change)
            return
        }
        guard isCurrent(change), transition?.id == change, mine == turn, generation == networkGeneration,
              shown.client.cookiesTurn == verified.turn, shown.verifiedTurn == verified.turn, !pageHeld,
              case .inside(let still) = place, still === shown else {
            if prepared.keeper !== self.keeper?.keeper { prepared.keeper?.retire() }
            if isCurrent(change) { waitingForChange = true }
            cancelTransition(change)
            return
        }
        let next = commit(prepared)
        wire(next, owner: prepared.owner)
        setArriving(next, from: shown, direction: .server)
    }

    private var lastVerified: Verified?

    private func cancelTransition(_ id: Int) {
        if transition?.id == id { transition = nil }
    }

    private func setArriving(_ session: Session, from old: Session, direction: Transition.Direction) {
        arriving = session
        arrivingPlace = nil
        if direction == .device, let keeper = old.keeper {
            let mapped = lastPlace.map { PocketPlaces(keeper.store).toDevice($0) }
            openedPlace = mapped
            arrivingQuery = mapped.map { WebAddress.query($0) }
        } else if direction == .server, let keeper = old.keeper {
            let mapped: PagePlace?
            if !movedSinceChange, let returnPlace {
                mapped = returnPlace
            } else if let lastPlace {
                mapped = PocketPlaces(keeper.store).toServer(lastPlace)
            } else {
                mapped = nil
            }
            arrivingQuery = mapped.map { WebAddress.query($0) }
        } else {
            arrivingQuery = nil
        }
        offer = .none
        lookTask?.cancel()
        lookTask = nil
        arrivalTask?.cancel()
        arrivalTask = Task { [weak self, weak session] in
            do { try await Task.sleep(for: self?.arrivalPatience ?? Self.arrivalWait) } catch { return }
            guard let self, let session else { return }
            self.failed(session)
        }
    }

    public func arrived(_ session: Session, stand: PageStand? = nil) {
        guard arriving === session, let transition else { return }
        guard !session.inDoubt else { return failed(session) }
        let accepted = transition.source.map { sameAccount($0.account, session.account) } == true ? stand : nil
        arrivedByItself = transition.automatic
        arrivalTask?.cancel()
        arrivalTask = nil
        arriving = nil
        arrivingQuery = nil
        invalidateChanges()
        clearHeldActions()
        self.transition = nil
        place = .inside(session)
        self.stand = accepted
        standOwner = accepted == nil ? nil : session
        texts = session.texts
        if !session.pocket { session.copyFavoritesAndLists() }
        ignoreFirstPlace = arrivingPlace == nil
        if let arrivingPlace { lastPlace = arrivingPlace }
        movedSinceChange = false
        refreshOpens(at: ContinuousClock().now)
        switch transition.direction {
        case .device:
            crossing.showing(.device, at: ContinuousClock().now)
        case .server:
            returnPlace = nil
            crossing.showing(.server, at: ContinuousClock().now)
            if returningByHand { choices["offline-by-hand"] = nil }
        }
        returningByHand = false
        lastVerified = nil
        if let keeper = session.keeper {
            let source = transition.source
            let returning = transition.automatic && transition.direction == .server &&
                source?.keeper === keeper && transition.verifiedTurn == session.client.cookiesTurn
            let before = returning ? source?.comparisonsBeforeProbe : nil
            Task { await keeper.finishArrival(comparedBeforeProbe: before) }
        }
        publishWish()
        if session.pocket, networkThere != false { Task { await probe(session) } }
    }

    /// The arriving page takes what the leaving page sent only after it is the shown one.
    public func takeStand(for session: Session) -> PageStand? {
        guard case .inside(let shown) = place, shown === session,
              standOwner === session, let stand else { return nil }
        (self.stand, standOwner) = (nil, nil)
        return stand
    }

    public func failed(_ session: Session) {
        guard arriving === session else { return }
        let toDevice = transition?.direction == .device
        dropArrival()
        waitingForChange = true
        // Without a network no answer of the server comes to end the wait.
        guard toDevice else { return }
        retryTask = Task { [weak self] in
            do { try await Task.sleep(for: self?.retryPatience ?? .seconds(30)) } catch { return }
            guard let self, self.waitingForChange, self.arriving == nil else { return }
            self.waitingForChange = false
            self.refreshOpens(at: ContinuousClock().now)
            self.publishWish()
        }
    }

    private func dropArrival() {
        invalidateChanges()
        arriving = nil
        arrivingQuery = nil
        transition = nil
        arrivalTask?.cancel()
        arrivalTask = nil
        retryTask?.cancel()
        retryTask = nil
        waitingForChange = false
        offer = .none
        if case .inside(let shown) = place { listenSignedOut(shown) }
    }

    private func probe(_ session: Session) async {
        guard contains(session) else { return }
        _ = await session.readServer()
    }

    private func heard(_ result: ServerProbe, from session: Session) {
        guard contains(session), arriving !== session else { return }
        let now = ContinuousClock().now
        refreshOpens(at: now)
        switch result {
        case .verified(let info, let account):
            if transition?.direction == .device, transition?.automatic == true { dropArrival() }
            if pendingRefusal?.client === session.client { pendingRefusal = nil }
            refusing = false
            server = (session.client.address.base, info)
            if session.keeper != nil { choices["pocket"] = owner(account) }
            if let turn = session.verifiedTurn, turn == session.client.cookiesTurn {
                lastVerified = Verified(account: account, turn: turn, client: session.client)
            } else {
                lastVerified = nil
            }
            waitingForChange = false
            crossing.probeVerified(at: now)
            publishWish()
        case .failed:
            if transition?.direction == .server { dropArrival() }
            // Silence does not take back a refusal that waits for the end of a film.
            if pendingRefusal == nil { refusing = false }
            lastVerified = nil
            waitingForChange = false
            crossing.probeFailed(at: now)
            publishWish()
        case .refused:
            if arriving != nil { dropArrival() }
            refusing = true
            // Until the server knows this account again, its films do not open without it.
            choices["pocket"] = nil
            lastVerified = nil
            waitingForChange = true
            crossing.probeRefused(at: now)
            publishWish()
            if !pageHeld {
                Task { await open(patient: true) }
            } else {
                pendingRefusal = session
            }
        case .answered:
            break
        case .ignored:
            break
        }
    }

    private func owner(_ account: Account) -> String {
        account.raw["id"].text ?? account.name
    }

    private func refreshOpens(at now: ContinuousClock.Instant) {
        guard case .inside(let session) = place else { return }
        crossing.hasSomething(toOpen: session.keeper?.store.opens == true, at: now)
    }

    private func offlineOwner() -> String? {
        choices["pocket"]
    }

    private func choseOfflineByHand(for client: Client, owner: String?) -> Bool {
        guard let owner, let value = choices["offline-by-hand"], let data = value.data(using: .utf8),
              let saved = try? JSON(data: data),
              saved["server"].text == client.address.base, saved["owner"].text == owner,
              keeper(client, owner)?.store.opens == true else { return false }
        return true
    }

    private func persistOfflineChoice(for session: Session) {
        guard let keeper = session.keeper, keeper.store.opens else { return }
        let value: JSON = ["server": .string(session.client.address.base), "owner": .string(owner(session.account))]
        choices["offline-by-hand"] = String(decoding: value.data, as: UTF8.self)
    }

    private func forgetPlaces() {
        lastPlace = nil
        returnPlace = nil
        openedPlace = nil
        movedSinceChange = false
        ignoreFirstPlace = false
        arrivingQuery = nil
        (stand, standOwner) = (nil, nil)
    }

    private func sameAccount(_ first: Account, _ second: Account) -> Bool {
        if let mine = first.raw["id"].text, let theirs = second.raw["id"].text { return mine == theirs }
        return first.name == second.name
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
        let elsewhere = leftServer != nil, abandoned = pending, mine = step()
        origin = nil
        pending = nil
        guard let abandoned else {
            place = before
            // Its rights may have changed, or its session ended, while the form was open.
            if elsewhere, case .inside(let session) = before { Task { await session.readAccount() } }
            return
        }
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
