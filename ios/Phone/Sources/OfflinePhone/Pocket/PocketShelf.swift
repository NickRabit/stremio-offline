import Foundation
import OfflineCore

/// What is in this device, for the pages of a server that answers: one more library beside its own.
/// Its paths and identifiers begin with a mark, so that a page knows whom to ask; the rest is what `PocketServer` says.
public struct PocketShelf: Sendable {
    /// Stands where the server's paths have the name of a library. No letter of it changes in an address.
    public static let mark = "--this-device--"

    private let server: PocketServer
    private let base: String

    public init(_ server: PocketServer, base: String) {
        (self.server, self.base) = (server, base)
    }

    public func answer(_ method: String, _ address: String, _ body: JSON) -> PocketAnswer {
        guard address.hasPrefix("/api/"), let url = URL(string: base + address) else { return .missing }
        let asked = PocketRequest(method, url)
        var query = asked.query.mapValues(Self.plain)
        let parts = asked.parts.map(Self.plain)
        if parts == ["api", "libraries"] {
            return .json(marked(server.shelf.with("path", "").with("libraryId", "")))
        }
        if parts == ["api", "library", "browse"], query["path"] == "" { query["flat"] = "1" }
        let answer = server.answer(PocketRequest(asked.method, parts, query, Self.plain(body)))
        guard case .json(let said) = answer.body, answer.status < 400 else { return answer }
        return .json(marked(said), status: answer.status)
    }

    /// The key whose place an address asks for.
    public static func progressKey(_ address: String) -> String? {
        guard let url = URL(string: "pocket://phone" + address) else { return nil }
        let parts = PocketRequest("GET", url).parts
        return parts.count == 3 && parts[0] == "api" && parts[1] == "progress" ? plain(parts[2]) : nil
    }

    // MARK: What the page says, without the mark

    static func plain(_ words: String) -> String {
        for start in ["", "file:", "local:"] where words.hasPrefix(start + mark) {
            let rest = words.dropFirst((start + mark).count)
            return start + (rest.hasPrefix("/") ? rest.dropFirst() : rest)
        }
        return words
    }

    static func plain(_ value: JSON) -> JSON {
        switch value {
        case .string(let words): .string(plain(words))
        case .array(let rows): .array(rows.map(plain))
        case .object(let fields): .object(Dictionary(fields.map { (plain($0.key), plain($0.value)) }, uniquingKeysWith: { $1 }))
        default: value
        }
    }

    // MARK: What the page is told, with it

    private static let paths: Set<String> = ["path", "seriesPath", "localPath"]
    private static let names: Set<String> = ["sourceId", "subtitleId", "libraryId"]

    private func marked(_ value: JSON) -> JSON {
        let paths = server.paths
        return marked(value, "", paths)
    }

    private func marked(_ value: JSON, _ name: String, _ paths: Set<String>) -> JSON {
        switch value {
        case .array(let rows): return .array(rows.map { marked($0, "", paths) })
        case .object(let fields):
            if name == "subtitleIds" {
                return .object(Dictionary(fields.map { (Self.mark + "/" + $0.key, .string(Self.mark + "/" + $0.value.words)) }, uniquingKeysWith: { $1 }))
            }
            // A row of subtitles names itself twice.
            let subtitle = fields["subtitleId"] != nil
            return .object(Dictionary(fields.map { ($0.key, marked($0.value, subtitle && $0.key == "id" ? "subtitleId" : $0.key, paths)) }, uniquingKeysWith: { $1 }))
        case .string(let words):
            if Self.paths.contains(name) || (name == "key" && paths.contains(words)) { return .string(words.isEmpty ? Self.mark : Self.mark + "/" + words) }
            if Self.names.contains(name) { return .string(words.isEmpty || name == "libraryId" ? Self.mark : Self.mark + "/" + words) }
            for start in ["file:", "local:"] where words.hasPrefix(start) && (name == "key" || name == "id") {
                return .string(start + Self.mark + "/" + words.dropFirst(start.count))
            }
            if name == "id", words.hasPrefix("pocket-") { return .string(Self.mark + words) }
            if words.hasPrefix("/api/library/thumb?kept=") || words.hasPrefix("/api/media/") { return .string(base + words) }
            return value
        default: return value
        }
    }
}
