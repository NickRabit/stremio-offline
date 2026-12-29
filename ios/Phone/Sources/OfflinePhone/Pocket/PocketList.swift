import Foundation
import OfflineCore

/// A list, Favourites or Continue watching, whose films this device keeps by itself, and the next episodes of its shows.
public struct PocketList: Equatable, Sendable {
    struct Item {
        let row: JSON
        let ids: Set<String>
        var isFilm: Bool { row["type"].string == "movie" }
        var watched: Bool { row["watched"].isTrue }
        var wanted: Bool { row["wanted"].isTrue }

        init?(_ row: JSON) {
            guard let type = row["type"].text, ["movie", "series"].contains(type), let id = row["id"].text else { return nil }
            (self.row, ids) = (row, Set([id] + row["ids"].items.compactMap(\.text)))
        }

        /// The names it can be refused under.
        var names: Set<String> { Set(ids.map { row["type"].words + ":" + $0 }) }
    }

    private(set) var record: JSON

    init?(_ record: JSON) {
        guard record["id"].text != nil, let count = record["count"].int, (1...PocketRule.most).contains(count) else { return nil }
        self.record = record
    }

    var id: String { record["id"].words }
    /// What the titles it brought are marked with. No show goes by such an id.
    var ruleId: String { "list:" + id }
    /// Taken out of the device by hand: they do not come back while they stay on the list.
    private(set) var refused: Set<String> {
        get { Set(record["refused"].items.compactMap(\.text)) }
        set { record = record.with("refused", newValue.isEmpty ? .null : .array(newValue.sorted().map(JSON.string))) }
    }

    mutating func refuse(_ name: String) { refused.insert(name) }

    mutating func read(_ name: String?, _ items: [Item], partial: Bool) {
        if let name { record = record.with("title", .string(name)) }
        guard !partial else { return }
        let there = items.filter { !$0.watched }.reduce(into: Set<String>()) { $0.formUnion($1.names) }
        if !refused.isSubset(of: there) { refused.formIntersection(there) }
    }

    func refuses(_ item: Item) -> Bool { !refused.isDisjoint(with: item.names) }

    var address: String {
        "/api/device-list/" + PocketKeeper.encoded(id) + (record["profile"].text.map { "?profile=" + PocketKeeper.encoded($0) } ?? "")
    }

    func mark(_ item: Item) -> JSON { ["id": .string(ruleId), "film": item.row["id"]] }

    /// The library's own file as it is, anything else by the chosen rules.
    func request(_ item: Item, _ answer: JSON) -> JSON? {
        if let path = item.row["path"].text { return ["kind": "library", "path": .string(path)] }
        guard !answer["profile"].isNull else { return nil }
        return [
            "kind": "catalogue", "type": "movie", "id": item.row["id"], "ids": .array(item.ids.sorted().map(JSON.string)), "videoId": item.row["id"],
            "title": item.row["title"], "year": item.row["year"], "poster": item.row["poster"], "profile": answer["profile"],
        ]
    }

    func rule(for item: Item) -> PocketRule? {
        PocketRule([
            "id": item.row["id"], "title": item.row["title"], "count": record["count"], "profile": record["profile"], "poster": item.row["poster"],
            "ids": .array(item.ids.sorted().map(JSON.string)), "from": .string(id),
        ])
    }
}
