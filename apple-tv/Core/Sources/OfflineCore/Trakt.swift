import Foundation
import Observation

/// The account's connection to Trakt.
@MainActor @Observable
public final class TraktModel: ChoiceModel {
    private enum State { case loading, hidden, failed(String), ready }

    private var state: State
    private var overview: JSON = .null
    private var connection = ""
    private var pending: JSON = .null
    private var busy = false
    private var asking = false
    @ObservationIgnored private var told = false
    /// Everything asked for before a newer press is void.
    @ObservationIgnored private var turn = 0
    @ObservationIgnored private var watching: Task<Void, Never>?
    @ObservationIgnored var said: (String) -> Void = { _ in }
    @ObservationIgnored var closed: () -> Void = {}
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private let pause: @Sendable (Duration) async throws -> Void
    @ObservationIgnored private let child: Bool

    init(_ client: Client, _ texts: Texts, pause: @escaping @Sendable (Duration) async throws -> Void, child: Bool = false) {
        (self.client, self.texts, self.pause, self.child, state) = (client, texts, pause, child, child ? .hidden : .loading)
    }

    var hidden: Bool { if case .hidden = state { true } else { false } }
    private var link: JSON { overview["links"].items.first { $0["provider"].string == "trakt" } ?? .null }
    private var linked: Bool { link.isObject }
    /// Why nobody can connect on this server.
    private var obstacle: String? {
        !overview["enabled"].isTrue ? texts("trakt_unavailable") : !overview["clientIdConfigured"].isTrue ? texts("trakt_no_client_id") : !overview["keyAvailable"].isTrue ? texts("trakt_no_key") : nil
    }

    var summary: String {
        switch state {
        case .loading: texts("common_loading")
        case .hidden: ""
        case .failed(let why): why
        case .ready: obstacle ?? (linked ? texts("trakt_linked_as", link["serviceUserName"].words) : texts("trakt_not_linked"))
        }
    }

    // Reading

    /// What the row in the settings says.
    func look() async {
        if child { return }
        turn += 1
        let mine = turn
        do {
            let found = try await client.trackers()
            guard mine == turn else { return }
            (overview, state, told) = (found, .ready, found["links"].items.contains { $0["provider"].string == "trakt" })
        } catch { if mine == turn { fail(error, hides: true) } }
    }

    public func load() async {
        if child { return }
        let mine = begin()
        (asking, busy) = (false, false)
        do {
            let found = try await client.trackers()
            guard mine == turn else { return }
            (overview, state) = (found, .ready)
        } catch { if mine == turn { fail(error, hides: true) }; return }
        await work(mine) { try await self.took(try await self.client.connectTrakt(), mine) }
        if mine == turn, link["syncing"].isTrue { watch(mine) }
    }

    private func begin() -> Int {
        watching?.cancel()
        turn += 1
        return turn
    }

    private func fail(_ error: Error, hides: Bool = false) {
        let status = (error as? ApiError)?.status
        if hides && (status == 404 || status == 403) {
            state = .hidden
            closed()
        } else {
            state = .failed(texts.failed(error))
        }
        (busy, asking) = (false, false)
    }

    private func work(_ mine: Int, _ steps: () async throws -> Void) async {
        do { try await steps() } catch { if mine == turn { fail(error) } }
    }

    private func took(_ answer: JSON, _ mine: Int) async throws {
        guard mine == turn else { return }
        let status = answer["status"].words
        (pending, connection, busy) = (answer, ["pending", "linked", "denied", "expired", "failed"].contains(status) ? status : "", false)
        if connection == "pending" { return watch(mine) }
        guard connection == "linked" else { return }
        if !told {
            told = true
            said(texts("trakt_linked_notice", answer["serviceUserName"].words))
        }
        let found = try await client.trackers()
        guard mine == turn else { return }
        (overview, connection) = (found, "")
        if link["syncing"].isTrue { watch(mine) }
    }

    /// Asks again every few seconds while Trakt waits for the person, or while the history is read.
    private func watch(_ mine: Int) {
        watching?.cancel()
        watching = Task { [weak self, pause] in
            while (try? await pause(.seconds(3))) != nil, !Task.isCancelled {
                guard let self, mine == self.turn else { return }
                if self.connection == "pending" {
                    // It starts the next watch itself.
                    return await self.work(mine) { try await self.took(try await self.client.connectTrakt(), mine) }
                }
                guard let found = try? await self.client.trackers(), mine == self.turn else { continue }
                self.overview = found
                if !self.link["syncing"].isTrue { return }
            }
        }
    }

    // Acting

    private func act(_ steps: @escaping (Int) async throws -> Void) {
        guard !busy else { return }
        let mine = begin()
        busy = true
        Task {
            await work(mine) { try await steps(mine) }
            if mine == turn { busy = false }
        }
    }

    private func reread(_ mine: Int) async throws {
        let found = try await client.trackers()
        guard mine == turn else { return }
        overview = found
        if link["syncing"].isTrue { watch(mine) }
    }

    private func connect() {
        told = false
        act { [self] in try await took(try await client.connectTrakt("POST"), $0) }
    }
    private func cancel() {
        act { [self] mine in
            _ = try await client.connectTrakt("DELETE")
            if mine == turn { connection = "" }
        }
    }
    private func sync() { act { [self] in try await client.syncTrakt(); try await reread($0) } }
    private func disconnect() {
        act { [self] mine in
            try await client.leaveTrakt()
            guard mine == turn else { return }
            (told, asking, connection) = (false, false, "")
            said(texts("trakt_disconnected"))
            try await reread(mine)
        }
    }

    // The panel

    public var title: String { texts("trakt_title") }
    public var step: String { asking ? "ask" : connection.isEmpty ? "trakt" : connection }
    public var opening: String? { asking || connection == "pending" ? "cancel" : linked && link["syncing"].isTrue ? "disconnect" : nil }

    public func back() -> Bool {
        if asking { asking = false; return false }
        _ = begin()
        busy = false
        return false
    }

    public var rows: [ChoiceRow] { inside + [.says(texts("trakt_attribution"), .quiet)] }

    private var inside: [ChoiceRow] {
        switch state {
        case .hidden: return []
        case .loading: return [.says(texts("common_loading"), .quiet)]
        case .failed(let why): return [.says(why, .wrong)]
        case .ready: break
        }
        if let obstacle { return [.says(obstacle, .quiet)] }
        let start = ChoiceRow.button("connect", texts("trakt_connect"), enabled: !busy) { [self] in connect() }
        if asking {
            return [.says(texts("trakt_disconnect_confirm"), .quiet), .button("cancel", texts("common_cancel"), enabled: !busy, main: false) { [self] in asking = false },
                    .button("disconnect", texts("trakt_disconnect"), enabled: !busy) { [self] in disconnect() }]
        }
        switch connection {
        case "pending":
            return [.says(texts("trakt_code_lead"), .quiet), ChoiceRow(id: "code", kind: .code, text: pending["userCode"].words, under: pending["verificationUrl"].words), .says(texts("trakt_waiting"), .quiet),
                    .button("cancel", texts("common_cancel"), enabled: !busy, main: false) { [self] in cancel() }]
        case "denied", "expired", "failed": return [.says(texts("trakt_" + connection), .wrong), start]
        default: break
        }
        guard linked else { return [.says(texts("trakt_not_linked"), .quiet), start] }
        var rows = [ChoiceRow.says(texts("trakt_linked_as", link["serviceUserName"].words), .loud)]
        let refused = link["state"].string == "needs-sign-in", syncing = link["syncing"].isTrue
        if refused { rows.append(.says(texts("trakt_needs_sign_in"), .wrong)) }
        if link["state"].string == "limit" { rows.append(.says(texts("trakt_limit"), .notice)) }
        for (field, key) in [("pending", "trakt_pending"), ("couldNotSend", "trakt_could_not_send")] {
            if let count = link[field].int, count > 0 { rows.append(.says(texts.count(key, count), .quiet)) }
        }
        rows.append(.says(syncing ? texts("trakt_syncing") : lastSync.map { texts("trakt_last_sync", $0) } ?? texts("trakt_not_synced"), .quiet))
        if let skipped = link["skipped"].int, skipped > 0 { rows.append(.says(texts("trakt_skipped", skipped), .quiet)) }
        rows.append(refused ? start : .button("sync", texts("trakt_sync_now"), enabled: !busy && !syncing) { [self] in sync() })
        rows.append(.button("disconnect", texts("trakt_disconnect"), enabled: !busy, main: false) { [self] in asking = true })
        return rows
    }

    private var lastSync: String? {
        guard let said = link["lastSyncAt"].text, let date = try? Date(String(said.prefix(19)) + "Z", strategy: .iso8601) else { return nil }
        return date.formatted(Date.FormatStyle(date: .numeric, time: .shortened, locale: texts.locale))
    }
}
