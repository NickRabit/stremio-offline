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
    /// Taken out of the device by hand: they do not come back by themselves.
    var refused: Set<Part> {
        get { Set(record["refused"].items.compactMap(Part.init)) }
        set {
            let rows = newValue.sorted { ($0.season, $0.episode) < ($1.season, $1.episode) }.map(\.json)
            record = record.with("refused", rows.isEmpty ? .null : .array(rows))
        }
    }

    var address: String {
        let profile = record["profile"].text.map { "&profile=" + PocketKeeper.encoded($0) } ?? ""
        return "/api/device-next/\(PocketKeeper.encoded(id))?count=\(min(Self.answered, count + refused.count))" + profile
    }

    /// The episodes to have here now, from the server's answer.
    func wanted(_ answer: JSON) -> [JSON] {
        let refused = refused
        return Array(answer["next"].items.filter { row in Part(row).map { !refused.contains($0) } ?? false }.prefix(count))
    }

    /// How an episode is asked for: the library's own file as it is, anything else by the chosen rules.
    func request(_ row: JSON, _ answer: JSON) -> JSON? {
        if let path = row["path"].text { return ["kind": "library", "path": .string(path)] }
        guard !answer["profile"].isNull else { return nil }
        return [
            "kind": "catalogue", "type": "series", "id": .string(id), "videoId": row["videoId"], "title": record["title"],
            "season": row["season"], "episode": row["episode"], "episodeTitle": row["title"],
            "poster": record["poster"], "background": record["background"], "profile": answer["profile"],
        ]
    }
}

extension PocketTitle {
    /// The rule that brought the title here and the episode it stands for in it.
    var rule: (id: String, part: PocketRule.Part)? {
        guard let id = record["rule"]["id"].text, let part = PocketRule.Part(record["rule"]) else { return nil }
        return (id, part)
    }

    /// The same title as if the person had asked for it.
    var byHand: PocketTitle {
        var title = self
        (title["rule"], title["seenAt"]) = (.null, .null)
        return title
    }
}
