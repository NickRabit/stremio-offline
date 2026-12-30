import Foundation
import Observation

/// The settings: sections of rows, and the panel one of them has open.
@MainActor @Observable
public final class SettingsModel {
    public enum Section: String, CaseIterable, Sendable { case account, browsing, languages, playback, sources, device }
    /// Something that is not a panel.
    public enum Door: Sendable { case avatar, profiles, signOut, changeServer }

    public struct Row: Identifiable {
        public enum Kind { case opens, flips, tells, words }
        public let id: String
        public let kind: Kind
        public let name: String
        public var value = ""
        public var note = ""
        public var warns = false
        public var act: () -> Void = {}
    }

    /// What the app says about itself and the device.
    public struct About: Sendable {
        let version, device, plays: String
        public init(version: String, device: String, plays: String) { (self.version, self.device, self.plays) = (version, device, plays) }
    }

    private final class Writes {
        var confirmed: JSON = .null, presses = 0, waiting = 0, last: Task<Void, Never>?
    }

    public private(set) var shown: JSON
    public private(set) var error: String?
    /// A short line about something that has just been done.
    public var notice: String?
    public private(set) var panel: (any ChoiceModel)?
    public let layout: HomeLayoutModel
    public let trakt: TraktModel
    private var profiles: [JSON] = []
    private var languages: [String] = []
    private var searches: JSON = .null
    private var server = ""
    private var journalSays = ""
    /// Grows with a choice of the device, which nobody else watches.
    private var chosen = 0
    @ObservationIgnored private var read = false
    @ObservationIgnored private var reading: Task<Void, Never>?
    @ObservationIgnored private var writes: [String: Writes] = [:]
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let account: Account
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private let about: About
    @ObservationIgnored private let saved: (Preferences, String) -> Void
    @ObservationIgnored private let open: (Door) -> Void
    @ObservationIgnored private let pause: @Sendable (Duration) async throws -> Void

    /// `saved` hears what the server keeps now and which setting it was.
    public init(_ client: Client, _ account: Account, _ preferences: Preferences, _ texts: Texts, about: About,
                pause: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                saved: @escaping (Preferences, String) -> Void = { _, _ in }, open: @escaping (Door) -> Void = { _ in }) {
        (self.client, self.account, self.texts, self.about, self.pause, self.saved, self.open) = (client, account, texts, about, pause, saved, open)
        shown = preferences.raw.isObject ? preferences.raw : [:]
        layout = HomeLayoutModel(client, texts, pause: pause)
        trakt = TraktModel(client, texts, pause: pause, child: account.isChild)
        layout.changed = { [weak self] in self.map { $0.saved(Preferences($0.shown), "homeLayout") } }
        trakt.said = { [weak self] in self?.notice = $0 }
        trakt.closed = { [weak self] in
            guard let self, let panel = self.panel as? TraktModel, panel === self.trakt else { return }
            self.close()
        }
    }

    // Reading

    /// Every visit reads the lists again, and the settings until they have been read once.
    public func load() {
        if !read, reading == nil { reading = Task { await readSettings(); reading = nil } }
        Task { if let found = try? await client.languages() { languages = found } }
        Task { if let found = try? await client.sourceProfiles() { profiles = found } }
        Task { if let found = try? await client.searchState() { searches = found } }
        Task { if let found = try? await client.status() { server = found } }
        Task { await layout.load() }
        Task { await trakt.look() }
    }

    private func readSettings() async {
        for wait in [3, 10, 30, 0] {
            let before = writes.filter { $0.value.waiting == 0 }.mapValues(\.presses)
            do {
                let answer = Preferences(answer: try await client.settings()).raw
                // What was chosen while the answer was on its way is newer than the answer.
                let newer = writes.filter { $0.value.waiting > 0 || $0.value.presses != before[$0.key] }.keys
                shown = newer.reduce(answer) { $0.with($1, shown[$1]) }
                (read, error) = (true, nil)
                return saved(Preferences(shown), "")
            } catch {
                self.error = texts.failed(error)
                if wait == 0 { return }
                do { try await pause(.seconds(wait)) } catch { return }
            }
        }
    }

    // Writing

    /// Shows a choice at once. Writes of one setting go in order, and only the newest decides what stays.
    func set(_ field: String, _ value: JSON) { set([field: value]) }

    /// Writes several settings together when either order would leave a value the server never had.
    func set(_ values: [String: JSON]) {
        guard !values.isEmpty else { return }
        var before: [String: Task<Void, Never>?] = [:], presses: [String: Int] = [:]
        for (field, value) in values {
            let row = writes[field] ?? Writes()
            writes[field] = row
            if row.waiting == 0 { row.confirmed = shown[field] }
            row.presses += 1
            row.waiting += 1
            shown = shown.with(field, value)
            before[field] = row.last
            presses[field] = row.presses
        }
        error = nil
        let turn = client.turn
        let batch = Task {
            for prior in before.values { await prior?.value }
            var failure: Error?
            do {
                // A choice that waited belongs to the account that made it.
                let answer = Preferences(answer: try await client.change(.object(values), turn: turn)).raw
                for (field, value) in values {
                    guard let row = writes[field] else { continue }
                    let kept = answer[field]
                    row.confirmed = kept.isNull && !value.isNull ? value : kept
                }
            } catch {
                failure = error
                // The server may have taken it and only the answer got lost.
                if (error as? ApiError)?.status == 0 { read = false }
            }
            for field in values.keys {
                guard let row = writes[field] else { continue }
                row.waiting -= 1
                if presses[field] == row.presses { shown = shown.with(field, row.confirmed) }
            }
            if let failure {
                guard !(failure is CancellationError) else { return }
                error = texts.failed(failure)
                // Another choice may have been told together with this one before it was refused.
                saved(Preferences(shown), "")
            }
            else if presses.allSatisfy({ writes[$0.key]?.presses == $0.value }) {
                saved(Preferences(shown), values.keys.sorted().first ?? "")
            }
        }
        for field in values.keys { writes[field]?.last = batch }
    }

    private func flip(_ field: String, _ now: Bool) { set(field, .bool(!now)) }

    private func set(_ key: DeviceChoices.Key, _ value: String?) {
        client.device[key] = value
        chosen += 1
    }

    private func own(_ key: DeviceChoices.Key) -> String? { _ = chosen; return client.device[key] }
    public var playsFromPhone: Bool { _ = chosen; return client.device.playsFromPhone }

    // Rows

    public func name(_ section: Section) -> String {
        texts(["account": "tv_account", "browsing": "settings_section_appearance", "languages": "tv_settings_section_languages", "playback": "tv_settings_section_playback",
               "sources": "tv_settings_section_sources", "device": "tv_settings_title"][section.rawValue]!)
    }

    public func rows(_ section: Section) -> [Row] {
        switch section {
        case .account: accountRows
        case .browsing: browsingRows
        case .languages: languageRows
        case .playback: playbackRows
        case .sources: sourceRows
        case .device: deviceRows
        }
    }

    private func opens(_ id: String, _ key: String, _ value: String = "", note: String = "", _ act: @escaping () -> Void) -> Row { Row(id: id, kind: .opens, name: texts(key), value: value, note: note, act: act) }
    private func flips(_ field: String, _ key: String, note: String = "", usually: Bool = false) -> Row {
        let now = shown[field].bool ?? usually
        return Row(id: field, kind: .flips, name: texts(key), value: texts(now ? "tv_on" : "tv_off"), note: note) { [self] in flip(field, now) }
    }

    private var accountRows: [Row] {
        var rows = [opens("server", "tv_server_address", client.address.base) { [self] in askServer() },
                    opens("account", "tv_account", texts("auth_signed_in_as", account.name)) { [self] in askSignOut() },
                    opens("avatar", "avatar_title") { [self] in open(.avatar) }]
        if !trakt.hidden { rows.append(opens("trakt", "trakt_title", trakt.summary) { [self] in show(trakt) }) }
        if account.canSwitch { rows.append(opens("profiles", "profiles_switch") { [self] in open(.profiles) }) }
        return rows
    }

    private static let interfaces = [("en", "English"), ("cs", "Čeština"), ("sk", "Slovenčina"), ("de", "Deutsch"), ("es", "Español"), ("fr", "Français"), ("it", "Italiano"), ("pl", "Polski"),
                                     ("pt-BR", "Português (Brasil)"), ("ru", "Русский")]
    private var keepsSearches: Bool { searches["saveHistory"].bool != false && !searches["recent"].items.isEmpty }

    private var browsingRows: [Row] {
        let language = shown["uiLanguage"].words, start = shown["startView"].string.flatMap { ["home", "catalog", "library"].contains($0) ? $0 : nil } ?? "home"
        let plays = Preferences(shown).resumePlays
        var rows = [
            opens("uiLanguage", "settings_ui_language", Self.interfaces.first { $0.0 == language }?.1 ?? language) { [self] in
                choose("settings_ui_language", Self.interfaces.map { ($0.0, $0.1) }, language) { [self] in set("uiLanguage", .string($0)) }
            },
            opens("startView", "settings_start_view", texts("nav_" + start)) { [self] in
                choose("settings_start_view", ["home", "catalog", "library"].map { ($0, texts("nav_" + $0)) }, start) { [self] in set("startView", .string($0)) }
            },
            opens("homeLayout", "settings_section_home", layout.summary) { [self] in if layout.isReady { show(layout) } },
            Row(id: "resumeOpen", kind: .flips, name: texts("settings_resume_open"), value: texts(plays ? "settings_resume_open_play" : "settings_resume_open_detail")) { [self] in set("resumeOpen", plays ? "detail" : "play") },
            flips("hideSpoilers", "tv_hide_spoilers"),
        ]
        if keepsSearches { rows.append(opens("searches", "settings_clear_search_history", texts("settings_clear_search_history_hint")) { [self] in askForget() }) }
        return rows
    }

    private var languageRows: [Row] {
        func language(_ field: String, _ key: String, none: String? = nil) -> Row {
            let now = shown[field].text ?? (none == nil ? "" : "en")
            return opens(field, key, now == "none" ? none.map { texts($0) } ?? "" : now.isEmpty ? "" : texts.title(ofLanguage: now)) { [self] in
                panel = PlainChoice(texts(key)) { [self] in
                    let options = (none.map { [("none", texts($0))] } ?? []) + languages.map { ($0, texts.title(ofLanguage: $0)) }
                    return self.options(options, now) { [self] in set(field, .string($0)) }
                }
            }
        }
        return [language("audioLanguage", "settings_audio_language"), language("secondAudioLanguage", "settings_audio_fallback", none: "settings_audio_fallback_none"),
                language("subtitleLanguage", "settings_subtitle_language"), language("secondSubtitleLanguage", "settings_subtitle_fallback", none: "settings_subtitle_fallback_none"),
                flips("subtitleMenuPreferredOnly", "settings_subtitle_menu_preferred"),
                opens("subtitleStyle", "settings_subtitle_style_title", SubtitleStyleModel.summary(shown, texts)) { [self] in show(SubtitleStyleModel(self, texts)) },
                flips("subtitleAutoSync", "settings_subtitle_auto_sync", note: texts("settings_subtitle_auto_sync_hint")),
                flips("askUnderstood", "settings_ask_understood", note: texts("settings_ask_understood_hint")),
                flips("skipBackSubtitles", "tv_skip_back_subtitles", usually: true)]
    }

    private static let offers = ["end", "pct97", "pct98", "pct99", "sec30", "sec60", "sec120", "sec180"]
    private func offer(_ value: String) -> String {
        let number = Int(value.drop { !$0.isNumber }) ?? 0
        if value.hasPrefix("pct") { return texts("settings_up_next_percent", number) }
        return value == "end" ? texts("settings_up_next_end") : number < 60 ? texts("settings_up_next_seconds", number) : texts("settings_up_next_minutes", number / 60)
    }

    private var playbackRows: [Row] {
        let now = Preferences(shown), after = now.stillWatching.map(String.init) ?? "off", converts = own(.serverConversion) == "1"
        func asks(_ value: String) -> String { value == "off" ? texts("settings_still_watching_off") : texts("settings_still_watching_after", value) }
        return [
            opens("upNextAt", "settings_up_next_at", offer(now.upNextAt)) { [self] in
                choose("settings_up_next_at", Self.offers.map { ($0, offer($0)) }, now.upNextAt) { [self] in set("upNextAt", .string($0)) }
            },
            opens("stillWatching", "settings_still_watching", asks(after)) { [self] in
                choose("settings_still_watching", ["off", "2", "3", "4", "5"].map { ($0, asks($0)) }, after) { [self] in set("stillWatching", .string($0)) }
            },
            flips("skipSegmentsAuto", "tv_skip_segments_auto"),
            Row(id: "directFiles", kind: .flips, name: texts("tv_direct_files"), value: texts(converts || own(.directFiles) == "0" ? "tv_off" : "tv_on"), note: texts("tv_direct_files_note")) { [self] in
                if converts { set(.serverConversion, nil); set(.directFiles, nil) } else { set(.directFiles, own(.directFiles) == "0" ? nil : "0") }
            },
            Row(id: "conversion", kind: .flips, name: texts("tv_prefer_conversion"), value: texts(converts ? "tv_on" : "tv_off"), note: texts("tv_prefer_conversion_note")) { [self] in set(.serverConversion, converts ? nil : "1") },
        ]
    }

    private var orders: [(String, String)] {
        profiles.compactMap { one in one["id"].text.map { ("rule:" + $0, SourceFilter.name(one, texts)) } }
            + [("size-desc", texts("sources_sort_largest")), ("size-asc", texts("sources_sort_smallest")), ("addon", texts("sources_sort_addon"))]
    }
    /// The order a stored word stands for. One of a rule that is gone counts as none.
    private func order(_ wire: String?, legacyRecommended: Bool = false) -> String? {
        if legacyRecommended, wire == "recommended", let first = profiles.first?["id"].text { return "rule:" + first }
        return Order(wire: wire).flatMap { one in orders.first { $0.0 == one.wire }?.0 }
    }

    private var sourceRows: [Row] {
        func row(_ id: String, _ key: String, _ hint: String, _ stored: String?, none: String? = nil, legacyRecommended: Bool = false, _ keep: @escaping (String) -> Void) -> Row {
            let now = order(stored, legacyRecommended: legacyRecommended) ?? (none == nil ? orders[0].0 : ""), all = (none.map { [("", texts($0))] } ?? []) + orders
            return opens(id, key, all.first { $0.0 == now }?.1 ?? "", note: texts(hint)) { [self] in choose(key, all, now, note: hint, keep) }
        }
        let same = "settings_stream_sort_device_account"
        return [row("streamSort", "settings_stream_sort", "settings_default_rules_hint", shown["streamSort"].text) { [self] in set("streamSort", .string($0)) },
                row("deviceSort", "settings_stream_sort_device", "settings_stream_sort_device_hint", own(.streamSort), none: same) { [self] in set(.streamSort, $0.isEmpty ? nil : $0) },
                row("streamSortAway", "settings_stream_sort_away", "settings_stream_sort_away_hint", shown["streamSortAway"].text, none: "settings_stream_sort_away_same", legacyRecommended: true) { [self] in set("streamSortAway", .string($0)) },
                row("deviceSortAway", "settings_stream_sort_away_device", "settings_stream_sort_away_device_hint", own(.streamSortAway), none: same) { [self] in set(.streamSortAway, $0.isEmpty ? nil : $0) },
                Row(id: "network", kind: .words, name: texts(client.away ? "settings_network_away" : "settings_network_home"))]
    }

    private var deviceRows: [Row] {
        let minor = { (version: String) in version.split(separator: ".").prefix(2).map(String.init) }, differs = !server.isEmpty && minor(server) != minor(about.version)
        let idle = own(.idleScreen).flatMap(Int.init) ?? client.device.idleMinutes
        return [
            opens("deviceName", "settings_device_name", own(.deviceName) ?? texts("settings_device_name_placeholder")) { [self] in nameDevice() },
            Row(id: "phone", kind: .flips, name: texts("tv_play_from_phone"), value: texts(playsFromPhone ? "tv_on" : "tv_off"), note: texts("tv_play_from_phone_hint")) { [self] in set(.playFromPhone, playsFromPhone ? "0" : nil) },
            Row(id: "idle", kind: .flips, name: texts("tv_idle_screen"), value: idle == 0 ? texts("tv_off") : texts("tv_idle_screen_after", idle), note: texts("tv_idle_screen_note")) { [self] in
                let all = DeviceChoices.idleChoices
                set(.idleScreen, String(all[((all.firstIndex(of: idle) ?? -1) + 1) % all.count]))
            },
            Row(id: "version", kind: .tells, name: texts("tv_version"), value: server.isEmpty ? about.version : texts("tv_version_row", about.version, server),
                note: differs ? texts("tv_version_mismatch", server, about.version) : "", warns: differs),
            Row(id: "device", kind: .tells, name: texts("tv_device"), value: about.device, note: about.plays),
            opens("journal", "tv_send_diagnostics", journalSays, note: texts("tv_send_diagnostics_note")) { [self] in sendJournal() },
        ]
    }

    // Panels

    public func close() { panel = nil }
    private func show(_ one: any ChoiceModel) { panel = one }

    private func options(_ all: [(String, String)], _ now: String, _ keep: @escaping (String) -> Void) -> [ChoiceRow] {
        all.map { value, name in .option("value:" + value, name, on: value == now) { [self] in close(); keep(value) } }
    }

    private func choose(_ key: String, _ all: [(String, String)], _ now: String, note: String? = nil, _ keep: @escaping (String) -> Void) {
        panel = PlainChoice(texts(key)) { [self] in (note.map { [.says(texts($0), .quiet)] } ?? []) + options(all, now, keep) }
    }

    private func ask(_ title: String, _ question: String, _ yes: String, _ act: @escaping () -> Void) {
        panel = PlainChoice(texts(title)) { [self] in
            [.says(texts(question), .quiet), .button("no", texts("common_cancel"), main: false) { [self] in close() }, .button("yes", texts(yes)) { [self] in close(); act() }]
        }
    }

    private func askSignOut() { ask("auth_sign_out", "tv_sign_out_confirm", "auth_sign_out") { [self] in open(.signOut) } }

    private func askServer() { ask("tv_change_server", "tv_change_server_text", "tv_change_server") { [self] in open(.changeServer) } }

    private func askForget() {
        ask("settings_search_history", "settings_search_history_confirm", "settings_clear_search_history") { [self] in
            let before = searches
            searches = searches.with("recent", [])
            Task {
                do {
                    let answer = try await client.clearSearches()
                    if answer.isObject { searches = answer }
                    notice = texts("settings_search_history_cleared")
                } catch { (searches, self.error) = (before, texts.failed(error)) }
            }
        }
    }

    private func nameDevice() {
        let typed = Typed(own(.deviceName) ?? "")
        func keep(_ name: String) {
            close()
            set(.deviceName, String(name.trimmed.prefix(80)))
            // Any request carries the name; the server notes it with this one.
            Task { _ = try? await client.me() }
        }
        panel = PlainChoice(texts("settings_device_name")) { [self] in
            [.field("name", texts("settings_device_name"), typed.text) { typed.text = $0 }, .says(texts("settings_device_name_hint"), .quiet),
             .button("clear", texts("tv_settings_device_name_clear"), main: false) { keep("") }, .button("save", texts("tv_settings_device_name_save")) { keep(typed.text) }]
        }
    }

    private func sendJournal() {
        guard journalSays != texts("common_loading") else { return }
        journalSays = texts("common_loading")
        Task {
            do { journalSays = texts("tv_diagnostics_sent", try await client.sendJournal(app: about.version, device: about.device)) } catch { journalSays = texts.failed(error, said: true) }
        }
    }
}

@MainActor @Observable private final class Typed {
    var text: String
    init(_ text: String) { self.text = text }
}

extension Texts {
    /// Why something of the account could not be read or changed. `said` prefers the server's own words.
    func failed(_ error: Error, said: Bool = false) -> String {
        guard let error = error as? ApiError else { return self("tv_err_generic") }
        if error.status == 0 { return self(error.key == "unreachable" ? "tv_err_unreachable" : "tv_err_incompatible") }
        return said && !error.message.isEmpty ? error.message : self("tv_err_generic")
    }
}
