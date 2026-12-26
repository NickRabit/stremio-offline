import Foundation
import Observation

/// How the account has the rows of Home arranged.
@MainActor @Observable
public final class HomeLayoutModel: ChoiceModel {
    struct Row: Equatable { let raw: JSON; var id: String { raw["id"].words }; var shown: Bool { raw["shown"].isTrue } }
    private enum State { case loading, unavailable, ready }

    private var state = State.loading
    private var arranged: [Row] = []
    private var failure: String?
    /// The row whose actions are open.
    private var chosen: String?
    public private(set) var opening: String?
    @ObservationIgnored private var layout: JSON = [:]
    /// What the server is known to have.
    @ObservationIgnored private var kept: (rows: [Row], layout: JSON)?
    /// An arrangement that has not been sent; null puts the usual one back.
    @ObservationIgnored private var waiting: JSON?
    @ObservationIgnored private var edits = 0
    @ObservationIgnored private var quiet: Task<Void, Never>?
    @ObservationIgnored private var saving = false
    @ObservationIgnored var changed: () -> Void = {}
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let texts: Texts
    @ObservationIgnored private let pause: @Sendable (Duration) async throws -> Void

    init(_ client: Client, _ texts: Texts, pause: @escaping @Sendable (Duration) async throws -> Void) { (self.client, self.texts, self.pause) = (client, texts, pause) }

    var isReady: Bool { state == .ready }
    var summary: String { state == .unavailable ? texts("tv_home_layout_unavailable") : failure ?? "" }
    public var step: String { chosen.map { "row:" + $0 } ?? "rows" }
    public var title: String { chosen.flatMap { id in arranged.first { $0.id == id } }.map(name) ?? texts("settings_section_home") }

    public func load() async {
        guard waiting == nil, !saving else { return }
        await read()
    }

    private func read(after said: String? = nil) async {
        let before = edits
        do {
            let answer = try await client.homeLayout()
            guard before == edits else { failure = said; return }
            arranged = answer["rows"].items.filter { $0["added"].isTrue && $0["id"].text != nil }.map(Row.init)
            (layout, failure, state) = (answer["layout"].isObject ? answer["layout"] : [:], said, .ready)
            kept = (arranged, layout)
        } catch {
            guard before == edits else { return }
            if (error as? ApiError)?.status == 404 { state = .unavailable; return }
            failure = said ?? texts.failed(error, said: true)
            if let kept { (arranged, layout, state) = (kept.rows, kept.layout, .ready) }
        }
    }

    private static let own = ["home.continue": "home_continue", "home.favorites": "home_favorites", "home.becauseRow": "home_because_row", "home.tonight": "home_tonight",
                              "home.newEpisodes": "home_new_episodes", "home.readyToPlay": "home_ready_to_play", "home.recent": "home_recent", "home.toConfirm": "home_to_confirm"]

    private func name(_ row: Row) -> String {
        let label = row.raw["label"].words
        switch row.raw["kind"].words {
        case "list", "filter": return label
        case "builtin": return Self.own[label].map { texts($0) } ?? (label.hasPrefix("home.") ? String(label.dropFirst(5)) : label)
        default:
            let parts = row.id.split(separator: ":").map(String.init)
            guard parts.count == 4, parts[0] == "catalog" else { return label.isEmpty ? row.id : label }
            let kind = parts[2].removingPercentEncoding ?? parts[2]
            return "\(label) (\(["movie", "series"].contains(kind) ? texts("catalog_type_" + kind) : kind))"
        }
    }

    public var rows: [ChoiceRow] {
        let said = failure.map { [ChoiceRow.says($0, .wrong)] } ?? []
        guard let chosen, let at = arranged.firstIndex(where: { $0.id == chosen }) else {
            return said + arranged.map { one in
                var row = ChoiceRow.option("row:" + one.id, name(one)) { [self] in self.chosen = one.id }
                row.mark = one.shown ? (texts("tv_home_layout_shown"), .green) : (texts("tv_home_layout_hidden"), .muted)
                return row
            } + (state == .ready ? [reset, .says(texts("tv_home_layout_note"), .quiet)] : [])
        }
        func place(_ id: String, _ key: String, _ to: Int, _ possible: Bool) -> ChoiceRow {
            var row = ChoiceRow.option(id, texts(key)) { [self] in move(chosen, to: to) }
            row.enabled = possible
            return row
        }
        let flip = ChoiceRow.option("flip", texts(arranged[at].shown ? "tv_home_hide" : "tv_home_show")) { [self] in toggle(chosen) }
        return chosen == "confirm" ? [flip] : [flip, place("up", "tv_home_move_up", at - 1, at > 0), place("down", "tv_home_move_down", at + 1, at + 1 < arranged.count), place("top", "tv_home_move_top", 0, at > 0)]
    }

    private var reset: ChoiceRow {
        var row = ChoiceRow.option("reset", texts("tv_home_layout_reset")) { [self] in
            draft(arranged.map { Row(raw: $0.raw.with("shown", true)) }, ["order": [], "hidden": [], "feeds": []], sent: .null)
        }
        row.tone = .red
        return row
    }

    public func back() -> Bool {
        guard let chosen else { send(); return false }
        (opening, self.chosen) = ("row:" + chosen, nil)
        return true
    }

    private func toggle(_ id: String) {
        let hidden = layout["hidden"].items.compactMap(\.text), next = hidden.contains(id) ? hidden.filter { $0 != id } : hidden + [id]
        draft(arranged.map { $0.id == id ? Row(raw: $0.raw.with("shown", .bool(!$0.shown))) : $0 }, layout.with("hidden", .array(next.map(JSON.string))))
    }

    private func move(_ id: String, to place: Int) {
        guard let from = arranged.firstIndex(where: { $0.id == id }), arranged.indices.contains(place) else { return }
        var next = arranged
        next.insert(next.remove(at: from), at: place)
        // What the account does not have on Home keeps its word in the order, behind the rest.
        let ids = next.map(\.id), others = layout["order"].items.compactMap(\.text).filter { !ids.contains($0) }
        draft(next, layout.with("order", .array((ids + others).map(JSON.string))))
    }

    private func draft(_ rows: [Row], _ next: JSON, sent: JSON? = nil) {
        edits += 1
        (arranged, layout, failure, waiting) = (rows, next, nil, sent ?? next)
        if let chosen { (opening, self.chosen) = ("row:" + chosen, nil) }
        quiet?.cancel()
        quiet = Task { [weak self, pause] in
            guard (try? await pause(.milliseconds(400))) != nil, !Task.isCancelled else { return }
            self?.send()
        }
    }

    /// Sends what waits. One at a time; of those that gather meanwhile only the newest.
    func send() {
        guard !saving, waiting != nil else { return }
        saving = true
        Task {
            while let next = waiting {
                waiting = nil
                let sent = arranged
                do {
                    _ = try await client.change(["homeLayout": next])
                    kept = (sent, next.isNull ? [:] : next)
                    // Only the server knows the usual order.
                    if next.isNull, waiting == nil { await read() }
                } catch {
                    waiting = nil
                    edits += 1
                    await read(after: texts.failed(error, said: true))
                }
            }
            saving = false
            changed()
        }
    }
}

/// How the account likes its subtitles, for usual pictures and for HDR.
@MainActor @Observable
public final class SubtitleStyleModel: ChoiceModel {
    private struct Part { let field, key: String; let values: [JSON] }
    private static let parts = [
        Part(field: "size", key: "settings_subtitle_size", values: [75, 100, 125, 150, 200]),
        Part(field: "color", key: "settings_subtitle_color", values: ["white", "yellow", "cyan", "green", "grey"]),
        Part(field: "textOpacity", key: "settings_subtitle_text_opacity", values: [100, 75, 50]),
        Part(field: "background", key: "settings_subtitle_background", values: ["none", "box", "line"]),
        Part(field: "backgroundOpacity", key: "settings_subtitle_background_opacity", values: [25, 50, 75, 100]),
        Part(field: "edge", key: "settings_subtitle_edge", values: ["shadow", "outline", "none"]),
        Part(field: "position", key: "settings_subtitle_position", values: [0, 5, 10, 15, 20]),
    ]
    private static let usual: JSON = ["size": 100, "color": "white", "textOpacity": 100, "background": "none", "backgroundOpacity": 75, "edge": "shadow", "position": 0]

    public let step = "style"
    public let opening: String? = "size"
    private var forHdr = false
    @ObservationIgnored private let settings: SettingsModel
    @ObservationIgnored private let texts: Texts

    init(_ settings: SettingsModel, _ texts: Texts) { (self.settings, self.texts) = (settings, texts) }

    public var title: String { texts("settings_subtitle_style_title") }
    public func back() -> Bool { false }
    public func load() async {}

    /// Every part with a value we know.
    private static func whole(_ raw: JSON) -> JSON {
        parts.reduce(usual) { made, part in part.values.contains(raw[part.field]) ? made.with(part.field, raw[part.field]) : made }
    }

    private var ownHdr: Bool { settings.shown["subtitleStyleHdr"].isObject }
    private var hdr: Bool { forHdr && ownHdr }
    private var field: String { hdr ? "subtitleStyleHdr" : "subtitleStyle" }
    private var style: JSON { Self.whole(settings.shown[field]) }
    public var look: SubtitleLook { SubtitleLook(style) }
    public var sample: String { texts("settings_subtitle_preview_line1") + "\n" + texts("settings_subtitle_preview_line2") }

    private static func value(_ part: Part, _ style: JSON, _ texts: Texts) -> String {
        let now = style[part.field]
        if let word = now.string { return texts("settings_subtitle_\(part.field)_\(word)") }
        let number = now.int ?? 0
        return part.field != "position" ? texts.percent(number) : number == 0 ? texts("settings_subtitle_position_default") : "+" + texts.percent(number)
    }

    static func summary(_ settings: JSON, _ texts: Texts) -> String {
        let style = whole(settings["subtitleStyle"])
        if style == usual, !settings["subtitleStyleHdr"].isObject { return texts("settings_subtitle_position_default") }
        return value(parts[0], style, texts) + " · " + value(parts[1], style, texts)
    }

    public var rows: [ChoiceRow] {
        let style = style, own = ownHdr
        var rows: [ChoiceRow] = own ? [.option("which", texts(hdr ? "settings_subtitle_editing_hdr" : "settings_subtitle_editing_sdr")) { [self] in forHdr = !hdr }] : []
        // How strong no background is changes nothing.
        rows += Self.parts.filter { $0.field != "backgroundOpacity" || style["background"].string != "none" }.map { part in
            .steps(part.field, texts(part.key), Self.value(part, style, texts)) { [self] by in
                // The style of this moment: a row on screen may be one press behind.
                let style = self.style, at = part.values.firstIndex(of: style[part.field]) ?? 0, count = part.values.count
                settings.set(field, style.with(part.field, part.values[(at + by + count) % count]))
            }
        }
        rows.append(.option("hdr", texts("settings_subtitle_hdr"), under: texts(own ? "settings_subtitle_hdr_own" : "settings_subtitle_hdr_same") + "\n" + texts("settings_subtitle_hdr_hint")) { [self] in
            forHdr = !own
            settings.set("subtitleStyleHdr", own ? .null : Self.whole(settings.shown["subtitleStyle"]).with("textOpacity", 75))
        })
        rows.append(.option("reset", texts("settings_subtitle_style_reset")) { [self] in
            forHdr = false
            settings.set("subtitleStyle", .null)
            if own { settings.set("subtitleStyleHdr", .null) }
        })
        return rows
    }
}
