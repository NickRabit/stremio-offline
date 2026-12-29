import Foundation
import OfflineCore

/// A show whose next episodes this device keeps by itself.
public struct PocketRule: Equatable, Sendable {
    struct Part: Hashable, Sendable {
        let season: Int, episode: Int

        init(_ season: Int, _ episode: Int) { (self.season, self.episode) = (season, episode) }

        init?(_ row: JSON) {
            guard let season = row["season"].int, let episode = row["episode"].int else { return nil }
            self.init(season, episode)
        }

        var json: JSON { ["season": .number(Double(season)), "episode": .number(Double(episode))] }
    }

    public static let most = 10
    /// The server answers no more of them at once.
    private static let answered = 40

    private(set) var record: JSON

    init?(_ record: JSON) {
        guard record["id"].text != nil, let count = record["count"].int, (1...Self.most).contains(count) else { return nil }
        self.record = record
    }

    var id: String { record["id"].words }
    var count: Int { record["count"].int ?? 1 }
    var title: String { record["title"].words }
    /// Every id the show goes by, as the server said the last time.
    var ids: Set<String> {
        get { Set([id] + record["ids"].items.compactMap(\.text)) }
        set { record = record.with("ids", .array(newValue.sorted().map(JSON.string))) }
    }
    /// The list that brought the show, when the person did not ask for the show itself.
    var list: String? {
        get { record["from"].text }
        set { record = record.with("from", newValue.map(JSON.string) ?? .null) }
    }
    /// Since when the show is no longer on that list.
    var offAt: String? {
        get { record["offAt"].text }
        set { record = record.with("offAt", newValue.map(JSON.string) ?? .null) }
    }
    /// Taken out of the device by hand: they do not come back by themselves. A file of the library is remembered too,
    /// because it may hold one more episode.
    private(set) var refused: [JSON] {
        get { record["refused"].items }
        set { record = record.with("refused", newValue.isEmpty ? .null : .array(newValue)) }
    }

    /// The same show as its list wants it now.
    mutating func follow(_ other: PocketRule) {
        for field in ["count", "profile", "from", "offAt"] where record[field] != other.record[field] { record = record.with(field, other.record[field]) }
    }

    mutating func refuse(_ parts: Set<Part>, path: String?) {
        refused = refused.filter { row in Part(row).map { !parts.contains($0) } ?? false }
            + parts.sorted { ($0.season, $0.episode) < ($1.season, $1.episode) }.map { $0.json.with("path", path.map(JSON.string) ?? .null) }
    }

    /// What was watched after all needs no remembering: started again later, the show is wanted whole.
    mutating func forget(_ seen: Set<Part>) {
        let left = refused.filter { row in Part(row).map { !seen.contains($0) } ?? false }
        if left.count != refused.count { refused = left }
    }

    /// The episodes of this show a title stands for, whoever brought it.
    func parts(of title: PocketTitle) -> Set<Part> {
        if let own = title.rule, own.id == id || own.id == PocketTrip.owner && ids.contains(title["rule"]["show"].words) { return own.parts }
        guard let subject = title.subject, ids.contains(subject.id), let season = title.season, let episode = title.episode else { return [] }
        return [Part(season, episode)]
    }

    private var refusedPaths: Set<String> { Set(refused.compactMap { $0["path"].text }) }

    var address: String {
        let profile = record["profile"].text.map { "&profile=" + PocketKeeper.encoded($0) } ?? ""
        return "/api/device-next/\(PocketKeeper.encoded(id))?count=\(min(Self.answered, count + refused.count + refusedPaths.count))" + profile
    }

    /// The episodes to have here now, from the server's answer.
    func wanted(_ answer: JSON) -> [JSON] {
        let parts = Set(refused.compactMap(Part.init)), paths = refusedPaths
        return Array(answer["next"].items.filter { row in
            guard let part = Part(row) else { return false }
            return !parts.contains(part) && !(row["path"].text.map(paths.contains) ?? false)
        }.prefix(count))
    }

    func mark(_ parts: Set<Part>) -> JSON {
        ["id": .string(id), "parts": .array(parts.sorted { ($0.season, $0.episode) < ($1.season, $1.episode) }.map(\.json))]
    }

    /// How an episode is asked for: the library's own file as it is, anything else by the chosen rules.
    func request(_ row: JSON, _ answer: JSON) -> JSON? {
        if let path = row["path"].text { return ["kind": "library", "path": .string(path)] }
        guard !answer["profile"].isNull else { return nil }
        return [
            "kind": "catalogue", "type": "series", "id": .string(id), "ids": .array(ids.sorted().map(JSON.string)), "videoId": row["videoId"], "title": record["title"],
            "season": row["season"], "episode": row["episode"], "episodeTitle": row["title"],
            "poster": record["poster"], "background": record["background"], "profile": answer["profile"],
        ]
    }
}

extension PocketTitle {
    /// The rule that brought the title here and the episodes it stands for in it. One file may hold more of them.
    var rule: (id: String, parts: Set<PocketRule.Part>)? {
        guard let id = record["rule"]["id"].text else { return nil }
        return (id, Set(record["rule"]["parts"].items.compactMap(PocketRule.Part.init)))
    }

    /// The same title as if the person had asked for it.
    var byHand: PocketTitle {
        var title = self
        (title["rule"], title["seenAt"]) = (.null, .null)
        return title
    }
}
