import Foundation
import Observation

/// Following a series: only news of new episodes, or their downloads as well.
@MainActor @Observable
final class FollowModel: ChoiceModel {
    enum Step { case main, setup, start, ahead, grace, library, status, confirm }
    enum Start: Equatable {
        case new, from(Episode), ahead(Int)
        init(_ auto: JSON) {
            switch auto["startMode"].string {
            case "from":
                let at = (auto["startSeason"].int ?? 0, auto["startEpisode"].int ?? 0)
                self = at.0 >= 1 && at.1 >= 1 ? .from(Episode(at.0, at.1)) : .new
            case "ahead": self = .ahead(auto["aheadCount"].int ?? 3)
            default: self = .new
            }
        }
        var wire: JSON {
            switch self {
            case .new: ["startMode": "new"]
            case .from(let at): ["startMode": "from", "startSeason": .number(Double(at.season)), "startEpisode": .number(Double(at.number))]
            case .ahead(let count): ["startMode": "ahead", "aheadCount": .number(Double(count))]
            }
        }
    }

    private(set) var at: Step
    private(set) var opening: String?
    private(set) var follow: JSON
    private let of: TitleRef
    private let name: String
    private let poster: String?
    private let addon: String?
    private let selected: Episode?
    private let videos: [JSON]
    private let account: Preferences
    private let client: Client
    private let texts: Texts
    private let now: Date
    /// The follow as it is now, and what to say when the panel closes.
    private let changed: (JSON) -> Void
    private let done: (String?) -> Void

    private var libraries: [JSON] = []
    private var rules: [Rule] = []
    private var rulesRead = false
    private var picked: String?
    private var start = Start.new
    private var grace = 2
    private var library: String?
    private var opener = "download"
    private var watching: Episode?
    private var counted: (Start, Int)?
    private var busy = false
    private var failure: String?

    init(_ client: Client, _ title: TitleRef, name: String, poster: String?, addon: String?, selected: Episode?, videos: [JSON], follow: JSON, _ account: Preferences, _ texts: Texts, now: Date = Date(),
         changed: @escaping (JSON) -> Void, done: @escaping (String?) -> Void) {
        (self.client, self.of, self.name, self.poster, self.addon, self.selected, self.videos, self.follow, self.account, self.texts, self.now, self.changed, self.done) =
            (client, title, name, poster, addon, selected, videos, follow, account, texts, now, changed, done)
        at = follow.isObject ? .status : .main
    }

    var step: String { "\(at)" + (at == .status ? (follow["autoDownload"].isObject ? "+" : "-") : "") }

    // Reading

    func load() async {
        async let fresh = client.follow(of: of)
        async let places = client.libraries()
        async let profiles = client.sourceProfiles()
        async let positions = client.positions()
        if follow.isObject, let now = try? await fresh { take(now) }
        libraries = (try? await places) ?? []
        rules = ((try? await profiles) ?? []).compactMap(Rule.init).filter(\.follows)
        rulesRead = true
        let place = (try? await positions)?.items.first { $0["series"]["id"].string == of.id && ($0["series"]["season"].int ?? 0) >= 1 && ($0["series"]["episode"].int ?? 0) >= 1 }
        watching = place.flatMap { Episode($0["series"]) }
        count()
    }

    private func take(_ now: JSON) {
        follow = now
        changed(now)
        if !now.isObject, at != .main { show(.main) }
    }

    private var auto: JSON { follow["autoDownload"] }
    private var places: [Destination] { Destination.all(libraries, for: "series") }
    private var ruleId: String? { picked ?? Rule.following(rules, account: account.raw["followSourceProfile"].text, editing: auto["sourceProfile"]["profileId"].text) }
    private var rule: Rule? { rules.first { $0.id == ruleId } }
    private var target: String? {
        let pinned = auto["selection"]["targetSettings"]["libraryId"].text
        return places.first { $0.id == library }?.id ?? places.first { $0.id == pinned }?.id ?? Destination.preferred(places, for: "series")
    }
    private func placeName(_ id: String?) -> String { libraries.first { $0["id"].text == id && id != nil }?["name"].text ?? texts("save_target_default_library") }

    // Steps

    private func show(_ next: Step, on row: String? = nil) {
        (at, opening, failure) = (next, row, nil)
        if next == .setup { count() }
    }

    func back() -> Bool {
        if busy { return true }
        switch at {
        case .main, .status: return false
        case .start: show(.setup, on: "start")
        case .ahead: show(.start, on: "ahead")
        case .grace: show(.setup, on: "wait")
        case .library: show(.setup, on: "library")
        case .confirm: show(.status, on: "unfollow")
        case .setup: show(follow.isObject ? .status : .main, on: opener)
        }
        return true
    }

    private func setUp(from row: String) {
        (start, grace, library, picked, opener) = (Start(auto), auto.isObject ? auto["graceDays"].int ?? 0 : 2, auto["selection"]["targetSettings"]["libraryId"].text, nil, row)
        show(.setup, on: "start")
    }

    private func choose(_ start: Start, _ next: Step, on row: String) {
        self.start = start
        show(next, on: row)
    }

    /// Asks how many episodes would be downloaded at once. Before the series is followed the app counts them itself.
    private func count() {
        guard at == .setup, let id = follow["id"].text else { return }
        let asked = start
        Task { if let said = try? await client.followPreview(id, asked.wire) { counted = (asked, said) } }
    }

    static func count(_ videos: [JSON], _ start: Start, watching: Episode?, now: Date) -> Int {
        func out(_ one: JSON) -> Bool {
            guard let text = one["released"].text else { return false }
            if text.count == 10 { return Day.date(text).map { $0 <= now } ?? false }
            let plain = ISO8601DateFormatter(), exact = ISO8601DateFormatter()
            exact.formatOptions.insert(.withFractionalSeconds)
            return (plain.date(from: text) ?? exact.date(from: text)).map { $0 <= now } ?? false
        }
        let numbered = videos.compactMap { one in Episode(one).map { ($0, one) } }
        switch start {
        case .new: return 0
        case .from(let at): return numbered.count { $0.0 >= at && out($0.1) }
        case .ahead(let count): return numbered.filter { $0.0.season >= 1 && $0.0 >= watching ?? $0.0 }.sorted { $0.0 < $1.0 }.prefix(count).count { out($0.1) }
        }
    }

    // The rows

    var title: String {
        switch at {
        case .main: texts("follow_create_title")
        case .setup: texts("follow_setup_title")
        case .start: texts("follow_start_heading")
        case .ahead: texts("follow_start_ahead")
        case .grace: texts("rules_wait_for_audio")
        case .library: texts("nav_library")
        case .status: texts("follow_dialog_title")
        case .confirm: texts("follow_unfollow")
        }
    }

    private func words(_ start: Start) -> String {
        switch start {
        case .new: texts("follow_start_new")
        case .from(let at): texts("follow_start_from", at.code)
        case .ahead(let count): texts.count("follow_start_ahead_summary", count)
        }
    }

    private func wait(_ days: Int) -> String { days == 0 ? texts("rules_wait_none") : texts.count("rules_wait_days", days) }

    var rows: [ChoiceRow] { made + (failure.map { [.says($0, .wrong)] } ?? []) }

    private var made: [ChoiceRow] {
        switch at {
        case .main:
            return [.option("notify", texts("follow_mode_notify"), under: texts("follow_mode_notify_hint")) { self.create() },
                    .option("download", texts("follow_mode_download"), under: texts("follow_mode_download_hint")) { self.setUp(from: "download") }]
        case .setup: return setupRows
        case .start:
            var rows: [ChoiceRow] = [.option("new", texts("follow_start_new"), on: start == .new) { self.choose(.new, .setup, on: "start") }]
            var isFrom = false, isAhead = false
            if case .from = start { isFrom = true }
            if case .ahead = start { isAhead = true }
            if let selected, selected.season >= 1, selected.number >= 1 { rows.append(.option("from", texts("follow_start_from", selected.code), on: isFrom) { self.choose(.from(selected), .setup, on: "start") }) }
            return rows + [.option("ahead", texts("follow_start_ahead"), on: isAhead) { self.show(.ahead, on: "ahead:1") }]
        case .ahead:
            var chosen = 3
            if case .ahead(let count) = start { chosen = count }
            return (1...10).map { count in .option("ahead:\(count)", texts.count("follow_ahead_count", count), on: count == chosen) { self.choose(.ahead(count), .start, on: "ahead") } }
        case .grace: return [0, 1, 2, 3, 7, 14].map { days in .option("grace:\(days)", wait(days), on: days == grace) { self.grace = days; self.show(.setup, on: "wait") } }
        case .library: return Destination.rows(places, target, texts) { self.library = $0; self.show(.setup, on: "library") }
        case .status: return statusRows
        case .confirm:
            return [.says(texts("follow_unfollow_confirm")), .option("yes", texts("follow_unfollow")) { self.unfollow() }, .option("no", texts("common_cancel")) { _ = self.back() }]
        }
    }

    private var setupRows: [ChoiceRow] {
        var rows: [ChoiceRow] = [.setting("start", texts("follow_start_heading"), words(start)) { self.show(.start, on: "new") }]
        rows += rules.isEmpty && rulesRead ? [.says(texts("rules_unavailable"))] : Rule.rows(rules, ruleId, texts) { self.picked = $0 }
        if let rule, rule.waitsForSound {
            rows.append(.setting("wait", rule.soundLanguage.map { texts("rules_wait_for_audio_language", texts.name(ofLanguage: $0)) } ?? texts("rules_wait_for_audio"), wait(grace)) { self.show(.grace, on: "grace:0") })
        }
        rows.append(.setting("library", texts("nav_library"), placeName(target)) { self.show(.library, on: self.places.first.map { "library:" + $0.id }) })
        let count = counted.flatMap { $0.0 == start ? $0.1 : nil } ?? Self.count(videos, start, watching: watching, now: now)
        rows.append(.says(count == 0 ? texts("follow_preview_none") : texts("follow_preview_count", count), .quiet))
        rows.append(.button("save", texts(follow.isObject ? "common_save" : "follow_follow_and_download"), enabled: rule != nil && !busy) { self.save() })
        return rows
    }

    private var statusRows: [ChoiceRow] {
        let next = Episode(follow["nextEpisode"]), downloads = follow["downloads"]
        var rows: [ChoiceRow] = [.says(next.map { texts("follow_next_episode", $0.code, day(follow["nextEpisode"]["released"].words)) } ?? texts("follow_no_next_episode"))]
        if follow["enabled"].bool == false { rows.append(.says(texts("follow_paused_badge"), .quiet)) }
        if auto.isObject {
            let own = rules.first { $0.id == auto["sourceProfile"]["profileId"].text }
            let language = texts.name(ofLanguage: auto["selection"]["audioLanguage"].text ?? own?.soundLanguage ?? account.raw["audioLanguage"].text)
            let days = auto["graceDays"].int ?? 0
            rows.append(.says([texts("follow_auto_summary", words(Start(auto)), placeName(auto["selection"]["targetSettings"]["libraryId"].text)), days > 0 ? texts.count("follow_grace_summary", days, days, language) : ""].joinedBy(" · "), .quiet))
        }
        let counts = ["queued", "waiting", "completed"].compactMap { key in downloads[key].int.flatMap { $0 > 0 ? texts("follow_count_" + key, $0) : nil } }
        if !counts.isEmpty { rows.append(.says(counts.joined(separator: " · "), .quiet)) }
        if auto.isObject {
            rows.append(.option("edit", texts("follow_auto_edit")) { self.setUp(from: "edit") })
            rows.append(.option("disable", texts("follow_auto_disable")) { self.patch(["autoDownload": nil]) })
        } else { rows.append(.option("enable", texts("follow_auto_enable")) { self.setUp(from: "enable") }) }
        let runs = follow["enabled"].bool != false
        rows.append(.setting("paused", texts("follow_paused"), texts(runs ? "tv_off" : "tv_on")) { self.patch(["enabled": .bool(!runs)]) })
        rows.append(.option("unfollow", texts("follow_unfollow")) { self.show(.confirm) })
        return rows
    }

    private func day(_ text: String) -> String {
        guard let day = Day.of(text).flatMap(Day.date) else { return "" }
        let said = DateFormatter()
        (said.locale, said.timeZone, said.dateStyle, said.timeStyle) = (texts.locale, TimeZone(identifier: "UTC"), .short, .none)
        return said.string(from: day)
    }

    // Saving

    private func send(_ work: @escaping () async throws -> Void) {
        guard !busy else { return }
        (busy, failure) = (true, nil)
        Task {
            defer { busy = false }
            do { try await work() } catch {
                // Somebody else has stopped following meanwhile.
                if (error as? ApiError)?.status == 404, follow.isObject { return take(.null) }
                failure = texts.why(error)
            }
        }
    }

    private func made() async throws -> JSON {
        try await client.follow(JSON.made(["type": "series", "id": .string(of.id), "name": .string(name)]).adding(["poster": poster, "addonKey": addon]))
    }

    private func create() { send { self.take(try await self.made()); self.done(self.texts("follow_followed")) } }

    private func save() {
        guard let rule else { return }
        var body = start.wire.with("graceDays", .number(Double(rule.waitsForSound ? grace : 0))).with("selection", rule.selection)
        if let target {
            let pinned = auto["selection"]["targetSettings"], same = pinned["libraryId"].text == target
            body = body.with("target", JSON.made(["libraryId": .string(target)]).adding(["subfolder": same ? pinned["subfolder"].text : nil, "layout": same ? pinned["layout"].text : nil]))
        }
        send {
            if !self.follow.isObject {
                self.take(try await self.made())
                // Followed now, whatever becomes of the downloads.
                do { self.take(try await self.client.update(follow: self.follow["id"].words, ["autoDownload": body])) } catch { self.show(.status); throw error }
            } else { self.take(try await self.client.update(follow: self.follow["id"].words, ["autoDownload": body])) }
            self.done(self.texts("follow_auto_on_hint"))
        }
    }

    private func patch(_ body: JSON) { send { self.take(try await self.client.update(follow: self.follow["id"].words, body)) } }
    private func unfollow() { send { try await self.client.unfollow(self.follow["id"].words); self.follow = .null; self.changed(.null); self.done(nil) } }
}
