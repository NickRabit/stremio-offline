import Foundation

/// A panel that says itself what is in it: a title and rows, so that one view draws them all.
@MainActor public protocol ChoiceModel: AnyObject, Observable {
    /// The step on screen. A new one brings new rows and the focus to `opening`.
    var step: String { get }
    var title: String { get }
    var rows: [ChoiceRow] { get }
    /// The row the step begins on. Nothing means the ticked one, else the first.
    var opening: String? { get }
    /// One step back. False when the panel is to close.
    func back() -> Bool
    func load() async
}

extension ChoiceModel {
    /// The rows that can take the focus.
    public var reachable: [String] { rows.filter { ($0.kind == .option || $0.kind == .button) && $0.enabled }.map(\.id) }
    public var start: String? {
        let all = reachable
        return [opening, rows.first { $0.on }?.id, all.first].compactMap { $0 }.first { all.contains($0) }
    }
}

@MainActor public struct ChoiceRow: Identifiable {
    public enum Kind { case option, button, words, loud, quiet, wrong }
    public let id: String
    public let kind: Kind
    public let text: String
    public var under = ""
    public var on = false
    public var enabled = true
    public var act: () -> Void = {}

    static func option(_ id: String, _ text: String, under: String = "", on: Bool = false, _ act: @escaping () -> Void) -> Self { Self(id: id, kind: .option, text: text, under: under, on: on, act: act) }
    static func setting(_ id: String, _ name: String, _ value: String, _ act: @escaping () -> Void) -> Self { option(id, "\(name) · \(value)", act) }
    static func button(_ id: String, _ text: String, enabled: Bool = true, _ act: @escaping () -> Void) -> Self { Self(id: id, kind: .button, text: text, enabled: enabled, act: act) }
    static func says(_ text: String, _ kind: Kind = .words) -> Self { Self(id: "says:" + text, kind: kind, text: text) }
}

/// A download rule somebody may choose.
struct Rule: Equatable {
    let raw: JSON
    var id: String { raw["id"].words }
    private static let presets = ["balanced": "balanced", "best": "best", "smaller": "smaller", "uhd": "uhd", "maximum": "maximum", "myLanguage": "my_language"]
    private static func preset(_ raw: JSON) -> String? { raw["nameKey"].text.flatMap { $0.hasPrefix("rules.preset.") ? presets[String($0.dropFirst(13))] : nil } }

    init?(_ raw: JSON) {
        guard raw["operations"].items.contains("downloadToLibrary"), Self.preset(raw) != nil || raw["name"].text != nil else { return nil }
        self.raw = raw
    }

    static func preferred(_ rules: [Self], _ remembered: String?) -> String? {
        (rules.first { $0.id == remembered } ?? rules.first { $0.raw["nameKey"].string == "rules.preset.balanced" } ?? rules.first)?.id
    }

    /// Only a rule made of conditions can wait for new episodes.
    var follows: Bool { ["", "rules"].contains(raw["template"].words) }
    static func following(_ rules: [Self], account: String?, editing: String?) -> String? {
        [editing, account].compactMap { id in rules.first { $0.id == id }?.id }.first ?? rules.first { $0.raw["nameKey"].string == "rules.preset.myLanguage" }?.id ?? preferred(rules, nil)
    }

    private var limits: JSON { raw["policy"]["constraints"] }
    private var ranksSound: Bool { raw["policy"]["criteria"].items.contains { $0["kind"].string == "audioTier" } }
    var soundLanguage: String? { limits["audio"]["preferred"]["code"].text }
    var waitsForSound: Bool { follows && limits["audio"]["mode"].string != "strict" && ranksSound }
    var selection: JSON { ["profile": ["profileId": .string(id), "revision": raw["revision"].int.map { .number(Double($0)) } ?? 0]] }

    func name(_ texts: Texts) -> String { Self.preset(raw).map { texts("rules_preset_" + $0) } ?? raw["name"].words }

    func summary(_ texts: Texts) -> String {
        var parts: [String] = []
        switch (limits["heightPixels"]["min"].int, limits["heightPixels"]["max"].int) {
        case (let low?, let high?): parts.append(low == high ? texts("rules_resolution_value", low) : texts("rules_resolution_range", low, high))
        case (let low?, nil): parts.append(texts("rules_resolution_at_least", low))
        case (nil, let high?): parts.append(texts("rules_resolution_at_most", high))
        default: break
        }
        func inside(_ key: String) -> String { texts(key).prefix(1).lowercased(with: texts.locale) + texts(key).dropFirst() }
        switch limits["audio"]["mode"].string {
        case "strict": parts.append(soundLanguage.map { texts("rules_summary_only_language", texts.name(ofLanguage: $0)) } ?? inside("rules_audio_only"))
        case "preferred" where ranksSound: parts.append(soundLanguage.map { texts("rules_summary_prefer_language", texts.name(ofLanguage: $0)) } ?? inside("rules_audio_prefer"))
        case "preferred": parts.append(texts("rules_summary_any_language"))
        default: break
        }
        switch (limits["bytes"]["min"].double, limits["bytes"]["max"].double) {
        case (let low?, let high?): parts.append(texts("rules_summary_range_episode", Self.gigabytes(low, texts), Self.gigabytes(high, texts)))
        case (nil, let high?): parts.append(texts("rules_summary_up_to_episode", Self.gigabytes(high, texts)))
        case (let low?, nil): parts.append(texts("rules_summary_from_episode", Self.gigabytes(low, texts)))
        default: break
        }
        if limits["subtitles"]["mode"].string != "off", let code = limits["subtitles"]["preferred"]["code"].text { parts.append(texts("rules_summary_subtitles_language", texts.name(ofLanguage: code))) }
        return parts.dropFirst().reduce(parts.first ?? "") { texts("rules_summary_join", $0, $1) }
    }

    /// Whole gigabytes, or one decimal.
    static func gigabytes(_ bytes: Double, _ texts: Texts) -> String {
        let tenths = Int((bytes / 1e8).rounded())
        return tenths % 10 == 0 ? String(tenths / 10) : "\(tenths / 10)\(texts.decimalComma ? "," : ".")\(tenths % 10)"
    }

    @MainActor static func rows(_ rules: [Self], _ chosen: String?, _ texts: Texts, _ pick: @escaping (String) -> Void) -> [ChoiceRow] {
        rules.map { one in .option("rule:" + one.id, one.name(texts), under: one.summary(texts), on: one.id == chosen) { pick(one.id) } }
    }
}

/// A library of ours that a title can be saved to.
struct Destination: Equatable {
    let raw: JSON
    var id: String { raw["id"].words }
    var name: String { raw["name"].words }

    static func all(_ libraries: [JSON], for kind: String) -> [Self] {
        libraries.filter { one in
            let writable = one["writable"].bool ?? (one["enabled"].bool != false && !one["readOnly"].isTrue && !one["unreachable"].isTrue)
            return writable && one["id"].text != nil && [kind, "mixed"].contains(one["type"].words)
        }.map(Self.init)
    }

    /// The addon's own library, the one set for this kind, or the first.
    static func preferred(_ all: [Self], for kind: String, addon: JSON = .null) -> String? {
        let own = addon["downloadSettings"][kind == "series" ? "series" : "movie"]["libraryId"].text
        return (all.first { $0.id == own } ?? all.first { $0.raw[kind == "series" ? "defaultSeries" : "defaultMovie"].isTrue } ?? all.first)?.id
    }

    @MainActor static func rows(_ all: [Self], _ chosen: String?, _ texts: Texts, _ pick: @escaping (String) -> Void) -> [ChoiceRow] {
        all.isEmpty ? [.says(texts("save_target_no_library"), .quiet)] : all.map { one in .option("library:" + one.id, one.name, on: one.id == chosen) { pick(one.id) } }
    }
}

extension Texts {
    public func name(ofLanguage code: String?) -> String {
        guard let code = code?.trimmed, !code.isEmpty, code != "und" else { return "" }
        return locale.localizedString(forLanguageCode: code) ?? code.uppercased()
    }

    /// Why saving or following failed.
    func why(_ error: Error) -> String {
        let said = error as? ApiError
        if said?.key == "err.bulkRemoteNotInRules" { return self("err_bulk_remote_not_in_rules") }
        return said.flatMap { $0.message.isEmpty ? nil : $0.message } ?? self(said?.status == 403 ? "err_download_library_not_allowed" : "tv_err_generic")
    }
}
