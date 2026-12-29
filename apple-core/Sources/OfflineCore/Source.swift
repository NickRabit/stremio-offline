import Foundation

/// One place a film can be played from.
public struct Source: Identifiable, Hashable, Sendable {
    public enum Kind: Sendable { case local, server, addon }
    /// The verdict of the account's rule.
    public enum Verdict: String, Sendable { case meets, unverified, breaks }

    public let id: String
    public let kind: Kind
    public let label: String
    public let size: Double?
    public let addon: String
    public let addonKey: String?
    /// The server's kind, such as "jellyfin".
    public let provider: String
    public let library: String
    public let item: ServerItem?
    public let path: String?
    public let stableKey: String?
    /// Sources an addon says belong together, episode after episode.
    public let group: String?
    public let languages: [String]
    public let addonOrder: Int
    public let raw: JSON
    /// A torrent does not; the server can only save it to the library.
    public let plays: Bool

    public static func == (one: Self, other: Self) -> Bool { one.id == other.id && one.raw == other.raw }
    public func hash(into hasher: inout Hasher) { hasher.combine(id) }

    /// Nothing for a source that cannot be played here, or saved when `torrents` are wanted as well.
    public init?(_ raw: JSON, titleLanguage: String? = nil, torrents: Bool = false) {
        guard let id = raw["sourceId"].text, let kind = raw["kind"].string else { return nil }
        plays = raw["playable"].isTrue && ["library", "remote", Online.kind].contains(kind)
        guard plays || torrents && kind == "torrent" else { return nil }
        self.id = id
        self.raw = raw
        let hints = raw["behaviorHints"]
        item = ServerItem(raw["remoteItem"])
        self.kind = kind == "library" ? .local : raw["remoteItem"].isObject ? .server : .addon
        size = Words.size(raw)
        addon = raw["addonName"].string ?? ""
        addonKey = raw["addonKey"].text
        provider = raw["provider"].string ?? ""
        library = raw["libraryName"].string ?? ""
        path = raw["localPath"].text
        stableKey = raw["stableKey"].text
        group = hints["bingeGroup"].text
        languages = Words.languages(raw, title: titleLanguage)
        addonOrder = raw["_addonOrder"].int ?? .max
        let own = (raw["name"].string ?? "").replacing(#"\s+"#, with: " ").trimmed
        let line = [raw["title"], raw["description"]].compactMap { $0.text?.split(separator: "\n").first.map(String.init) }.first
        label = (kind == "library" ? hints["filename"].text : nil) ?? (own.isEmpty ? line ?? "" : own)
    }

    public func verdict(_ rule: String?) -> Verdict? {
        rule.flatMap { raw["rules"][$0]["status"].string }.flatMap(Verdict.init)
    }

    /// Why the source breaks `rule`, or nothing.
    public func breaks(_ rule: String?, _ texts: Texts) -> String {
        guard let rule, verdict(rule) == .breaks else { return "" }
        let known = ["language": "language", "resolutionLow": "resolution_low", "resolutionHigh": "resolution_high", "cinema": "cinema", "subtitles": "subtitles",
                     "sample": "sample", "size": "size", "provider": "provider", "torrent": "torrent", "codec": "codec", "hdr": "hdr"]
        let reasons = raw["rules"][rule]["reasons"].items.compactMap { $0.string.flatMap { known[$0] } }.map { texts("sources_rule_reason_" + $0) }
        return reasons.isEmpty ? "" : texts("sources_rule_breaks", reasons.joined(separator: ", "))
    }

    /// It lives at a service: there is no file to save, and nothing stands in for it.
    public var isOnline: Bool { raw["kind"].string == Online.kind }

    public func badge(_ texts: Texts) -> String {
        switch kind {
        case .local: texts("sources_local_badge")
        case .server: texts("media_server_source_badge")
        case .addon: isOnline ? texts("player_mode_online") : plays ? "HTTP" : "RD"
        }
    }

    /// The addon, our library, or the media server and its library.
    public func place(_ texts: Texts) -> String {
        switch kind {
        case .local: library
        case .server: [Self.server(provider, texts), library].joinedBy(" · ")
        case .addon: addon
        }
    }

    static func server(_ provider: String, _ texts: Texts) -> String {
        ["jellyfin": "Jellyfin", "emby": "Emby", "plex": "Plex"][provider.lowercased()] ?? (provider.trimmed.isEmpty ? "" : texts("media_server_provider_unknown"))
    }

    /// Size, languages and picture.
    public func facts(_ texts: Texts) -> String {
        let picture = raw["videoFacts"]
        var out = [Labels.size(size, texts)] + languages.map(Words.label)
        if let height = picture["heightPixels"].int, height > 0 { out.append(texts("rules_resolution_value", height)) }
        if let codec = picture["codec"].string, ["h264", "hevc", "av1"].contains(codec) { out.append(texts("sources_codec_" + codec)) }
        switch picture["range"].string {
        case "hdr": out.append(texts("sources_range_hdr"))
        case "dolbyVision": out.append(texts("sources_range_dolby_vision"))
        default: break
        }
        return out.joinedBy(" · ")
    }

    /// The line under the buttons that names what Play starts.
    public func caption(_ texts: Texts) -> String {
        [place(texts), label, Labels.size(size, texts)].joinedBy(" · ")
    }
}

/// What an addon wrote about a source, read for a size and languages. The TV app's rules.
enum Words {
    private static let flags = [("🇨🇿", "cs"), ("🇸🇰", "sk"), ("🇬🇧", "en"), ("🇺🇸", "en"), ("🇩🇪", "de"), ("🇵🇱", "pl"), ("🇭🇺", "hu"),
                                ("🇫🇷", "fr"), ("🇪🇸", "es"), ("🇮🇹", "it"), ("🇷🇺", "ru"), ("🇺🇦", "uk")]
    private static let spoken = [("cs", #"\b(?:czech|cesky|česky|čeština|cestina|cz|cze|ces)\b"#), ("sk", #"\b(?:slovak|slovensky|slovenčina|sk|slk)\b"#),
                                 ("en", #"\b(?:english|eng|en)\b"#), ("de", #"\b(?:german|deutsch|ger|deu)\b"#), ("pl", #"\b(?:polish|polski|pol)\b"#),
                                 ("hu", #"\b(?:hungarian|magyar|hun)\b"#)]
    private static let codes = ["cz": "cs", "cs": "cs", "cze": "cs", "ces": "cs", "czech": "cs", "sk": "sk", "slk": "sk", "slovak": "sk", "en": "en", "eng": "en",
                                "english": "en", "de": "de", "ger": "de", "deu": "de", "german": "de", "pl": "pl", "pol": "pl", "polish": "pl",
                                "hu": "hu", "hun": "hu", "hungarian": "hu"]
    private static let names = ["czech": "cs", "slovak": "sk", "english": "en", "german": "de", "polish": "pl", "hungarian": "hu", "french": "fr", "spanish": "es",
                                "italian": "it", "russian": "ru", "ukrainian": "uk"]
    private static let labels = ["cs": "CZ", "uk": "UA", "ja": "JP", "ko": "KR", "zh": "CN", "da": "DK", "sv": "SE", "sr": "RS", "el": "GR", "he": "IL", "hi": "IN"]
    private static let token = (flags.map(\.0) + spoken.map(\.1)).joined(separator: "|")
    private static let subtitles = #"\b(?:subtitles?|subs?|titulky|tit)\b"#
    private static let several = "(?:\(token))(?:[ ]*[,/][ ]*(?:\(token)))*"

    static func all(_ raw: JSON) -> String {
        [raw["name"], raw["title"], raw["description"], raw["behaviorHints"]["filename"]].compactMap(\.text).joined(separator: " ")
    }

    static func size(_ raw: JSON) -> Double? {
        if let hinted = raw["behaviorHints"]["videoSize"].double, hinted > 0 { return hinted }
        guard let last = all(raw).matches(#"(\d+(?:[.,]\d+)?)\s*(TB|GB|MB|KB|T|G)\b(?!\s*(?:/\s*s|ps|it)\b)"#).last,
              let number = last[1].flatMap({ Double($0.replacingOccurrences(of: ",", with: ".")) }),
              let unit = last[2].flatMap({ ["tb": 1e12, "t": 1e12, "gb": 1e9, "g": 1e9, "mb": 1e6, "kb": 1e3][$0.lowercased()] }) else { return nil }
        return (number * unit).rounded()
    }

    private static func unique(_ codes: [String]) -> [String] {
        var seen = Set<String>()
        return codes.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    static func guess(_ said: String) -> [String] {
        unique(flags.filter { said.contains($0.0) }.map(\.1) + spoken.filter { said.match($0.1) != nil }.map(\.0))
    }

    /// The language of a title, from the English name its catalogue sends.
    static func titleLanguage(_ value: JSON) -> String? {
        value.string?.split { ",/".contains($0) }.compactMap { names[String($0).trimmed.lowercased()] }.first
    }

    /// What is spoken. `title` stands in only for a source whose addon admitted it found no language.
    static func languages(_ raw: JSON, title: String?) -> [String] {
        let listed = raw["audioLanguages"].items.compactMap(\.text)
        if !listed.isEmpty { return unique(listed) }
        let said = all(raw), group = raw["behaviorHints"]["bingeGroup"].string ?? ""
        let left = said.replacing("\(subtitles)[ ]*:[ ]*\(several)", with: " ")
            .replacing("\(several)[ ._-]*\(subtitles)|\(subtitles)[ ._-]*\(several)", with: " ")
        let found = guess(left) + group.split { "|,/ ".contains($0) }.compactMap { codes[$0.lowercased()] }
        let admitted = group.contains("|") && group.split(separator: "|", omittingEmptySubsequences: false).contains("")
        guard found.isEmpty, left == said, let title, admitted else { return unique(found) }
        return [title]
    }

    static func label(_ code: String) -> String { labels[code] ?? code.uppercased() }
}

/// In what order sources stand: by a rule of the account, by size, or as the addons gave them.
public enum Order: Hashable, Sendable {
    case rule(String), largest, smallest, addon

    /// A stored value; nothing when it names no order.
    public init?(wire: String?) {
        switch wire {
        case "size-desc": self = .largest
        case "size-asc": self = .smallest
        case "addon": self = .addon
        case let wire? where wire.hasPrefix("rule:") && wire.count > 5: self = .rule(String(wire.dropFirst(5)))
        default: return nil
        }
    }

    public var wire: String {
        switch self {
        case .rule(let id): "rule:" + id
        case .largest: "size-desc"
        case .smallest: "size-asc"
        case .addon: "addon"
        }
    }

    public var rule: String? { if case .rule(let id) = self { return id } else { return nil } }

    /// The order in force: this device's own when it has one, else the account's; away from home the ones for away first.
    public static func effective(account: String?, accountAway: String?, device: String?, deviceAway: String?, profiles: [String], away: Bool) -> Order {
        func usable(_ wire: String?) -> Order? {
            let order = Order(wire: wire)
            if let rule = order?.rule, !profiles.isEmpty, !profiles.contains(rule) { return nil }
            return order
        }
        let home = usable(device) ?? usable(account) ?? profiles.first.map { .rule($0) } ?? .largest
        return away ? usable(deviceAway) ?? usable(accountAway) ?? home : home
    }
}

public enum Sources {
    /// What addons have to say in place of a source, each message once.
    public static func notices(_ raws: [JSON]) -> [String] {
        var said = Set<String>()
        return raws.compactMap { one in
            guard one["kind"].string == "unsupported", one["onlineOnly"].bool != true, let text = [one["title"], one["description"], one["name"]].compactMap(\.text).first else { return nil }
            let line = text.replacing(#"\s+"#, with: " ").trimmed
            return !line.isEmpty && said.insert(line).inserted ? line : nil
        }
    }

    /// Sources in `order`, each once even when an addon lists it twice. What it leaves equal goes our library first, then media servers, then addons.
    public static func arrange(_ raws: [JSON], _ order: Order, titleLanguage: String? = nil, torrents: Bool = false) -> [Source] {
        var seen = Set<String>()
        let made = raws.compactMap { Source($0, titleLanguage: titleLanguage, torrents: torrents) }.filter { seen.insert($0.id).inserted }
        func kind(_ one: Source) -> Double { one.kind == .local ? 0 : one.kind == .server ? 1 : 2 }
        func rank(_ one: Source) -> [Double] {
            switch order {
            case .addon: return [kind(one), Double(one.addonOrder)]
            case .largest: return one.size.map { [0, -$0] } ?? [1]
            case .smallest: return one.size.map { [0, $0] } ?? [1]
            case .rule(let rule):
                let verdict = one.raw["rules"][rule]
                return verdict.isObject ? [0] + verdict["rank"].items.compactMap(\.double) : [1]
            }
        }
        return made.enumerated().map { ($0.offset, $0.element, rank($0.element)) }.sorted { one, other in
            if one.2 != other.2 { return one.2.lexicographicallyPrecedes(other.2) }
            let kinds = (kind(one.1), kind(other.1))
            return kinds.0 == kinds.1 ? one.0 < other.0 : kinds.0 < kinds.1
        }.map(\.1)
    }

    /// The source of the version a title was opened from: that very file or item, else another version from the same server.
    public static func from(_ origin: Origin, _ sources: [Source]) -> Source? {
        if let wanted = origin.server {
            let rows = sources.filter { $0.item?.library == wanted.library }
            let same = rows.filter { $0.item?.item == wanted.item }
            if let found = same.first(where: { wanted.version != nil && $0.item?.version == wanted.version }) ?? same.first ?? rows.first { return found }
        }
        return sources.first { $0.kind == .local && origin.path != nil && $0.path == origin.path }
            ?? sources.first { origin.stableKey != nil && $0.stableKey == origin.stableKey }
    }

    /// The first that fits `rule`, then the first of unknown quality, then what `home` would start, or a copy we have. Nothing when every one breaks the rule.
    static func pick(_ sources: [Source], _ rule: String?, stableKey: String? = nil, home: (() -> Source?)? = nil) -> Source? {
        if let stable = sources.first(where: { stableKey != nil && $0.stableKey == stableKey }) { return stable }
        let judged = sources.filter { $0.verdict(rule) != nil }
        if judged.isEmpty { return sources.first }
        return judged.first { $0.verdict(rule) == .meets }
            ?? judged.first { $0.verdict(rule) == .unverified }
            ?? home.map { $0() } ?? sources.first { $0.kind == .local }
    }

    /// What Play starts when nobody chose: the version watched before, the one the title was opened from, else the best one.
    /// `before` is the source somebody chose for the episode that has just ended.
    public static func choose(_ sources: [Source], _ rule: String?, position: JSON, origin: Origin, before: Source? = nil, language: String = "en", home: (() -> Source?)? = nil) -> Source? {
        if let before, let same = follow(sources, before, language) { return same }
        let stable = position["stableKey"].text, version = position["mediaSourceId"].text
        let played = version != nil ? sources.first { $0.item?.version == version } : sources.first { stable != nil && $0.stableKey == stable }
        // A folder of own files knows which of them was started.
        if let own = position[ownFile].text, let started = sources.first(where: { $0.path == own }), resumable(position["position"].double ?? 0, position["duration"].double ?? 0) { return started }
        if let played, resumable(position["position"].double ?? 0, position["duration"].double ?? 0) { return played }
        if let found = from(origin, sources) { return found }
        let servers = origin.server == nil ? [] : sources.filter { $0.kind == .server }
        return pick(servers + sources.filter { !servers.contains($0) }, rule, stableKey: stable, home: home)
    }

    /// The next episode from the same addon: in the wanted language, then of the closest size.
    static func follow(_ sources: [Source], _ before: Source, _ language: String) -> Source? {
        let offered = sources.filter { $0.kind == .addon }, same = offered.filter { before.addonKey != nil && $0.addonKey == before.addonKey }
        func far(_ one: Source) -> [Double] {
            [one.languages.contains(language) ? 0 : 1, before.size.map { size in one.size.map { abs(log($0 / size)) } ?? .infinity } ?? 0]
        }
        return (same.isEmpty ? offered.filter { !before.addon.isEmpty && $0.addon == before.addon } : same).min { far($0).lexicographicallyPrecedes(far($1)) }
    }

    /// Names the file a position belongs to, for a title made of several.
    static let ownFile = "ownFile"
    /// The places of all its files, by path.
    static let ownFiles = "ownFiles"

    /// The stored position when it belongs to `source`. One of a media server may name the version it is for.
    public static func position(_ position: JSON, for source: Source) -> JSON {
        if position[ownFiles].isObject { return source.path.map { position[ownFiles][$0] } ?? .null }
        guard let version = position["mediaSourceId"].text else { return position }
        return source.item?.version == version ? position : .null
    }

    /// Whether Play has to ask because every source breaks the rule.
    public static func needsChoice(_ sources: [Source], _ chosen: Source?) -> Bool { chosen == nil && !sources.isEmpty }
}

/// The three choices over the list of sources.
public struct SourceFilter: Equatable, Sendable {
    public enum Part: String, CaseIterable, Sendable { case sort, addon, language }
    public struct Option: Identifiable, Hashable, Sendable {
        public let id: String
        public let label: String
    }
    public struct Menu: Identifiable, Hashable, Sendable {
        public let id: Part
        public let title: String
        public let chosen: String
        public let options: [Option]
        public var value: String { options.first { $0.id == chosen }?.label ?? "" }

        public static func == (one: Self, other: Self) -> Bool { one.id == other.id && one.chosen == other.chosen && one.options == other.options }
        public func hash(into hasher: inout Hasher) { hasher.combine(id) }
    }

    public var sort: Order?
    public var addon = ""
    public var language = ""

    public init() {}

    public mutating func take(_ part: Part, _ value: String) {
        switch part {
        case .sort: sort = Order(wire: value)
        case .addon: addon = value
        case .language: language = value
        }
    }

    public func apply(_ sources: [Source]) -> [Source] {
        sources.filter { one in
            switch addon {
            case "": break
            case "local": if one.kind != .local { return false }
            case let own where own.hasPrefix("remote:"): if one.item?.library != String(own.dropFirst(7)) { return false }
            default: if one.kind != .addon || "addon:" + one.addon != addon { return false }
            }
            return language.isEmpty || one.languages.contains(language)
        }
    }

    /// Each menu counts only what passes the other one, so the two never contradict each other.
    public func menus(_ sources: [Source], order: Order, profiles: [JSON], _ texts: Texts) -> [Menu] {
        var sorting = profiles.compactMap { one in one["id"].text.map { Option(id: "rule:" + $0, label: Self.name(one, texts)) } }
        sorting += [Option(id: "size-desc", label: texts("sources_sort_largest")), Option(id: "size-asc", label: texts("sources_sort_smallest")),
                    Option(id: "addon", label: texts("sources_sort_addon"))]
        let sort = (sort ?? order).wire
        if !sorting.contains(where: { $0.id == sort }) { sorting.insert(Option(id: sort, label: texts("sources_sort_recommended")), at: 0) }

        func passing(_ change: (inout SourceFilter) -> Void) -> [Source] { var other = self; change(&other); return other.apply(sources) }
        let spoken = passing { $0.addon = "" }, placed = passing { $0.language = "" }
        var places = [Option(id: "", label: texts("sources_all_addons"))]
        if spoken.contains(where: { $0.kind == .local }) || addon == "local" { places.append(Option(id: "local", label: texts("sources_local_filter"))) }
        var servers = addon.hasPrefix("remote:") ? [String(addon.dropFirst(7))] : [], addons = addon.hasPrefix("addon:") ? [String(addon.dropFirst(6))] : [], counts: [String: Int] = language.isEmpty ? [:] : [language: 0]
        for one in spoken {
            if let library = one.item?.library { if !servers.contains(library) { servers.append(library) } }
            else if one.kind == .addon, !one.addon.isEmpty, !addons.contains(one.addon) { addons.append(one.addon) }
        }
        for one in placed { for code in one.languages { counts[code, default: 0] += 1 } }
        for library in servers {
            guard let known = sources.first(where: { $0.item?.library == library }) else { continue }
            places.append(Option(id: "remote:" + library, label: "\(known.place(texts)) · \(spoken.count { $0.item?.library == library })"))
        }
        places += addons.map { Option(id: "addon:" + $0, label: $0) }

        var menus = [Menu(id: .sort, title: texts("common_sorting"), chosen: sort, options: sorting),
                     Menu(id: .addon, title: texts("sources_addon"), chosen: addon, options: places)]
        if !counts.isEmpty {
            let codes = counts.keys.sorted { (-counts[$0]!, $0) < (-counts[$1]!, $1) }
            menus.append(Menu(id: .language, title: texts("auth_language"), chosen: language,
                              options: [Option(id: "", label: texts("sources_any_language"))] + codes.map { Option(id: $0, label: Words.label($0)) }))
        }
        return menus
    }

    public static func name(_ profile: JSON, _ texts: Texts) -> String {
        let presets = ["balanced": "balanced", "best": "best", "smaller": "smaller", "myLanguage": "my_language", "uhd": "uhd", "maximum": "maximum"]
        if let key = profile["nameKey"].string, key.hasPrefix("rules.preset."), let known = presets[String(key.dropFirst(13))] { return texts("rules_preset_" + known) }
        return profile["name"].text ?? profile["id"].words
    }
}
