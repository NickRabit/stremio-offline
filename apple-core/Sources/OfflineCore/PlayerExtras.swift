import Foundation

/// When the film stops by itself.
public enum Sleep: Equatable, Sendable {
    case off
    case after(Int, Date)
    case atEnd

    static let minutes = [15, 30, 45, 60, 90, 120]

    private var place: Int {
        switch self {
        case .off: 0
        case .after(let minutes, _): (Self.minutes.firstIndex(of: minutes) ?? 0) + 1
        case .atEnd: Self.minutes.count + 1
        }
    }

    func step(_ by: Int, now: Date) -> Sleep {
        let place = min(max(0, place + by), Self.minutes.count + 1)
        if place == 0 { return .off }
        if place > Self.minutes.count { return .atEnd }
        let minutes = Self.minutes[place - 1]
        return .after(minutes, now.addingTimeInterval(Double(minutes) * 60))
    }
}

/// How the server's measuring moved an addon's subtitle.
public enum SubtitleTiming: Equatable, Sendable {
    case none, measuring, inStep, unsure
    case shifted(Double, stretch: Double)

    init(_ said: JSON) {
        self = switch said["outcome"].string {
        case "shifted": .shifted(said["shift"].double ?? 0, stretch: said["stretch"].double.flatMap { $0 > 0 ? $0 : nil } ?? 1)
        case "inStep": .inStep
        case "unsure": .unsure
        default: .none
        }
    }

    public var shift: Double { if case .shifted(let by, _) = self { by } else { 0 } }
    public var stretch: Double { if case .shifted(_, let by) = self { by } else { 1 } }
}

/// How the account wants its subtitles drawn.
public struct SubtitleLook: Equatable, Sendable {
    public enum Background: String, Sendable { case none, box, line }
    public enum Edge: String, Sendable { case shadow, outline, none }

    /// 0xRRGGBB.
    public let color: Int
    /// 1 is the usual size.
    public let size, textOpacity, backgroundOpacity: Double
    public let background: Background
    public let edge: Edge
    /// A share of the screen's height added below.
    public let lift: Double

    init(_ raw: JSON) {
        func share(_ name: String, _ known: [Int], _ usual: Int) -> Double { Double(raw[name].int.flatMap { known.contains($0) ? $0 : nil } ?? usual) / 100 }
        color = ["yellow": 0xFFE94D, "cyan": 0x5CE1F0, "green": 0x7CF0A8, "grey": 0xC8C8C8][raw["color"].words] ?? 0xFFFFFF
        size = share("size", [75, 100, 125, 150, 200], 100)
        textOpacity = share("textOpacity", [100, 75, 50], 100)
        backgroundOpacity = share("backgroundOpacity", [25, 50, 75, 100], 75)
        background = Background(rawValue: raw["background"].words) ?? .none
        edge = Edge(rawValue: raw["edge"].words) ?? .shadow
        lift = share("position", [0, 5, 10, 15, 20], 0)
    }
}

extension Preferences {
    /// Whether the player may ask about a sound nothing names.
    var asksUnderstood: Bool { raw["askUnderstood"].isTrue }
    /// The first and the second language for subtitles.
    var repeatsWithSubtitles: Bool { raw["skipBackSubtitles"].bool ?? true }
    var subtitleLanguages: [String] { [raw["subtitleLanguage"], raw["secondSubtitleLanguage"]].compactMap { Words.code($0.text) }.filter { $0 != "none" } }

    public func subtitleLook(hdr: Bool) -> SubtitleLook { SubtitleLook(hdr && raw["subtitleStyleHdr"].isObject ? raw["subtitleStyleHdr"] : raw["subtitleStyle"]) }
}

extension PlayerModel {
    /// What the diagnostics panel says, a dash for what nobody knows.
    public struct Fact: Identifiable, Sendable {
        public let id: String
        public let value: String
        public let good: Bool
        public init(id: String, value: String, good: Bool = false) { (self.id, self.value, self.good) = (id, value, good) }
    }

    /// How the film gets here, nothing before the server answers.
    public var path: String? {
        guard let mode = descriptor["mode"].string else { return nil }
        return ["direct", Online.kind].contains(mode) ? mode : mode == "remux" ? descriptor["copy"]["audio"].bool == false ? "audio" : "remux" : "transcode"
    }
    public var pathLine: String { path.map { texts($0 == Online.kind ? "player_mode_online" : "tv_path_" + $0) } ?? "" }
    public var heading: String { [order.name, order.line].joinedBy(" · ") }

    public var facts: [Fact] {
        let playing = descriptor["playing"]
        let written = switch subtitle {
        case .off: texts("player_subtitles_off")
        case .addon(let id): addonTracks.first { $0["subtitleId"].string == id }?["addonName"].text ?? texts("player_from_addon")
        default: texts("tv_subtitle_embedded")
        }
        func dash(_ text: String) -> String { text.isEmpty ? "—" : text }
        return [Fact(id: "path", value: dash(pathLine), good: isDirect),
                Fact(id: "container", value: "—"),
                Fact(id: "video", value: dash([playing["videoCodec"].words.uppercased(), playing["resolution"].int.map { "\($0)p" } ?? ""].joinedBy(" · "))),
                Fact(id: "hdr", value: dash(playing["hdr"].words)),
                Fact(id: "audio", value: dash(sounds.first { $0.id == .sound(sound) }?.label ?? "")),
                Fact(id: "subtitles", value: written)]
    }
    public var isConverted: Bool { !isDirect }
}

extension Words {
    /// The two-letter code of a language written in any usual way.
    static func code(_ language: String?) -> String? {
        guard let short = language?.trimmed.lowercased().split(whereSeparator: { "-_".contains($0) }).first.map(String.init), short != "und" else { return nil }
        return languages[short] ?? (short.count == 2 || short == "none" ? short : Locale.LanguageCode(short).identifier(.alpha2))
    }
}
