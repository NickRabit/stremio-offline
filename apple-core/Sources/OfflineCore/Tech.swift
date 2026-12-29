import Foundation
import Observation

/// One line of the facts under the buttons of a title: what Play plays, its picture, sound, subtitles and file.
public struct TechRow: Identifiable, Equatable, Sendable {
    public enum Tone: Sendable { case neutral, verified, missing }
    public struct Tag: Hashable, Sendable {
        public let text: String
        public var tone = Tone.neutral
    }
    public let id: String
    public let label: String
    public let value: String
    public var tags: [Tag] = []
    public var note = ""
}

/// What the server read out of the file itself.
public struct FileTracks: Equatable, Sendable {
    let audio: [String], subtitles: [String]
    /// The file has sound, but none of its tracks names a language.
    let audioUntagged: Bool
    let noSubtitles: Bool
    let sound: JSON
    let height: Int?

    init(_ raw: JSON) {
        func languages(_ tracks: [JSON]) -> [String] {
            var seen = Set<String>()
            return tracks.compactMap { $0["language"].string?.trimmed }.filter { !$0.isEmpty && seen.insert($0).inserted }
        }
        let sounds = raw["audioTracks"].items, texts = raw["subtitleTracks"].items
        (audio, subtitles) = (languages(sounds), languages(texts))
        (audioUntagged, noSubtitles) = (!sounds.isEmpty && audio.isEmpty, texts.isEmpty)
        sound = sounds.first ?? .null
        height = Self.level(raw["video"]["width"].int ?? 0, raw["video"]["height"].int ?? 0)
    }

    /// The name a release would use: a 1920x800 picture is 1080p, not 800p.
    static func level(_ width: Int, _ height: Int) -> Int? {
        if height <= 0 { return nil }
        if width >= 3200 || height >= 2000 { return 2160 }
        if width >= 1800 || height >= 1000 { return 1080 }
        return width >= 1200 || height >= 700 ? 720 : height
    }
}

/// Reads the tracks of the chosen source, for which nothing but the words of its addon is known.
@MainActor @Observable
public final class SourceCheck {
    public private(set) var checking = false
    public private(set) var tracks: FileTracks?
    private let pause: @Sendable () async throws -> Void

    public init(pause: @escaping @Sendable () async throws -> Void = { try await Task.sleep(for: .milliseconds(500)) }) { self.pause = pause }

    /// Follows the choice; the caller cancels it when another source is chosen.
    public func look(_ source: Source?, _ client: Client) async {
        (checking, tracks) = (false, nil)
        guard let source, source.canBeInspected, (try? await pause()) != nil else { return }
        checking = true
        let found = try? await client.inspect(source.id)
        if Task.isCancelled { return }
        (checking, tracks) = (false, found.map(FileTracks.init))
    }
}

extension Client {
    func inspect(_ source: String) async throws -> JSON { try await json("/api/inspect", ["sourceId": .string(source)], timeout: 60) }
}

extension Source {
    /// A debrid service would start a download only to look inside.
    var canBeInspected: Bool {
        kind == .addon && provider.isEmpty && !isOnline
            && ![raw["name"], raw["title"]].contains { $0.string?.match(#"\[(?:RD|AD|PM|DL|TB|ED|OC|PD|DLS)\b[^\]]*(?:download|⏳)[^\]]*\]"#) != nil }
    }

    /// The facts under the buttons.
    public func tech(_ texts: Texts, tracks: FileTracks? = nil, checking: Bool = false, preferred: String? = nil) -> [TechRow] {
        let file = raw["behaviorHints"]["filename"].text, picture = raw["videoFacts"], said = Words.all(raw)
        let name = place(texts).unlessEmpty ?? (kind == .local ? file : nil) ?? raw["name"].text
        func named(_ codes: [String]) -> String {
            var seen = Set<String>()
            return codes.map { (2...3).contains($0.count) ? texts.title(ofLanguage: $0) : $0 }.filter { seen.insert($0).inserted }.joined(separator: ", ")
        }
        let fromFile = TechRow.Tag(text: "✓ " + texts("detail_tech_from_file"), tone: .verified)
        var rows: [TechRow] = []

        let will = [name ?? "", Labels.size(size, texts)].joinedBy(" · ")
        if !will.isEmpty { rows.append(TechRow(id: "play", label: texts("detail_will_play"), value: will)) }

        let height = Tech.resolution(picture["heightPixels"].int, file ?? raw["title"].text ?? raw["name"].text) ?? tracks?.height.map { "\($0)p" }
        let kinds = [["hdr": "HDR10", "dolbyVision": "Dolby Vision"][picture["range"].words], ["h264": "H.264", "hevc": "HEVC", "av1": "AV1"][picture["codec"].words]].compactMap { $0 }
        if height != nil || !kinds.isEmpty { rows.append(TechRow(id: "video", label: texts("detail_tech_video"), value: height ?? "", tags: kinds.map { TechRow.Tag(text: $0) })) }

        let format = Tech.sound(raw["audioFacts"], texts) ?? Tech.sound(in: said) ?? tracks.flatMap { Tech.sound($0.sound, texts) }
        let read = tracks.flatMap { $0.audio.isEmpty ? nil : $0.audio }
        if checking || !languages.isEmpty || format != nil || read != nil || tracks?.audioUntagged == true {
            var tags = format.map { [TechRow.Tag(text: $0)] } ?? []
            if let read {
                tags.append(fromFile)
                if let preferred, languages.contains(preferred), !read.contains(preferred) { tags.append(.init(text: texts("detail_tech_missing_language", named([preferred])), tone: .missing)) }
            }
            rows.append(TechRow(id: "audio", label: texts("detail_tech_audio"), value: named(read ?? languages), tags: tags,
                                note: checking ? texts("sources_probing") : tracks?.audioUntagged == true ? texts("detail_tech_language_unknown") : ""))
        }

        let listed = raw["subtitleLanguages"].items.compactMap(\.text)
        if let tracks, !tracks.subtitles.isEmpty {
            rows.append(TechRow(id: "subtitles", label: texts("detail_tech_subtitles"), value: named(tracks.subtitles), tags: [fromFile]))
        } else if tracks?.noSubtitles == true {
            rows.append(TechRow(id: "subtitles", label: texts("detail_tech_subtitles"), value: texts("detail_tech_none_in_file")))
        } else if !listed.isEmpty {
            rows.append(TechRow(id: "subtitles", label: texts("detail_tech_subtitles"), value: named(listed)))
        }
        if let file, file != name { rows.append(TechRow(id: "file", label: texts("detail_tech_file"), value: file)) }
        return rows
    }
}

enum Tech {
    /// The usual names from 720 lines up, the exact count below them, else what the release calls itself.
    static func resolution(_ height: Int?, _ said: String?) -> String? {
        if let height, height > 0 { return height >= 2000 ? "2160p" : height >= 1000 ? "1080p" : height >= 700 ? "720p" : "\(height)p" }
        guard let said else { return nil }
        if let found = said.match(#"\b(2160|1440|1080|720|576|480)([pi])\b"#) { return (found[1] ?? "") + (found[2] ?? "").lowercased() }
        return said.match(#"\b(4k|uhd)\b"#) == nil ? nil : "2160p"
    }

    private static let codecs = ["aac": "AAC", "ac3": "DD", "eac3": "DD+", "dts": "DTS", "truehd": "TrueHD", "opus": "Opus", "flac": "FLAC", "mp3": "MP3"]

    /// The codec and channels the server read.
    static func sound(_ facts: JSON, _ texts: Texts) -> String? {
        let channels = facts["channels"].int.flatMap { $0 > 0 ? [1: "1.0", 2: "2.0", 6: "5.1", 8: "7.1"][$0] ?? texts("sources_audio_channels", $0) : nil }
        return [codecs[facts["codec"].words] ?? "", channels ?? ""].joinedBy(" ").unlessEmpty
    }

    /// The same as a release writes it.
    static func sound(in said: String) -> String? {
        let channels = said.match(#"(?<!\d)(7[.,]1|5[.,]1|2[.,]0)(?!\d)"#)?[1]?.replacingOccurrences(of: ",", with: ".")
        let words = said.lowercased().replacing(#"[._-]+"#, with: " "), tight = words.replacing(#"\s+"#, with: "")
        func has(_ parts: String...) -> Bool { parts.contains { tight.contains($0) } }
        let format: String? = has("atmos") ? "Atmos" : has("truehd") ? "TrueHD" : has("dtshdma") ? "DTS-HD MA" : has("dtshd") ? "DTS-HD"
            : words.match(#"\bdts\b"#) != nil ? "DTS" : has("dd+", "ddp", "eac3") ? "DD+" : words.match(#"\bdd\b"#) != nil || has("dd5", "dd2", "ac3") ? "DD"
            : has("aac") ? "AAC" : has("flac") ? "FLAC" : has("opus") ? "Opus" : nil
        return [format ?? "", channels ?? ""].joinedBy(" ").unlessEmpty
    }
}

private extension String { var unlessEmpty: String? { isEmpty ? nil : self } }
