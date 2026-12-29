import Foundation
import OfflineCore

/// Titles packed once for so many gigabytes, which go together after the return.
public struct PocketTrip: Equatable, Sendable {
    /// One film or episode of the trip. It is found among the titles by what it is, because a download may be replaced,
    /// become a file of the library, or hold two episodes.
    struct Item: Equatable, Sendable {
        private(set) var row: JSON

        init?(_ row: JSON) {
            guard let type = row["type"].text, ["movie", "series"].contains(type), row["id"].text != nil, row["request"].isObject,
                  type == "movie" || PocketRule.Part(row) != nil else { return nil }
            self.row = row
        }

        var ids: Set<String> { Set((row["ids"].items + [row["id"]]).compactMap(\.text)) }
        var part: PocketRule.Part? { row["type"].string == "series" ? PocketRule.Part(row) : nil }
        var path: String? {
            get { row["path"].text ?? row["request"]["path"].text }
            set { row = row.with("path", newValue.map(JSON.string) ?? .null) }
        }

        var mark: JSON {
            guard let part else { return ["id": .string(PocketTrip.owner), "film": row["id"]] }
            return ["id": .string(PocketTrip.owner), "show": row["id"], "parts": [part.json]]
        }

        func same(as other: Item) -> Bool { part == other.part && !ids.isDisjoint(with: other.ids) }

        func isHeld(by title: PocketTitle) -> Bool {
            if let path, path == title.path { return true }
            let wish = title["wish"], rule = title["rule"], subject = title.subject
            let named = Set((wish["ids"].items + [wish["id"], rule["film"], rule["show"], rule["id"]]).compactMap(\.text) + [subject?.id].compactMap { $0 })
            guard !ids.isDisjoint(with: named) else { return false }
            guard let part else { return wish["type"].string == "movie" || subject?.type == "movie" || !rule["film"].isNull }
            if title.rule?.parts.contains(part) == true { return true }
            return title.season == part.season && title.episode == part.episode
        }
    }

    /// What the titles it fetched are marked with. No show goes by such an id.
    static let owner = "trip"

    private(set) var record: JSON

    init?(_ record: JSON) {
        guard let bytes = record["bytes"].double, bytes >= 0 else { return nil }
        self.record = record.with("items", .array(record["items"].items.filter { Item($0) != nil }))
    }

    var bytes: Int { Int(min(record["bytes"].double ?? 0, 1e15)) }
    var until: String? { record["until"].text }
    /// How it ends, written before a title goes, so that a stopped app finishes it instead of fetching all again.
    var ending: String? {
        get { record["ending"].text }
        set { record = record.with("ending", newValue.map(JSON.string) ?? .null) }
    }
    var items: [Item] {
        get { record["items"].items.compactMap(Item.init) }
        set { record = record.with("items", .array(newValue.map(\.row))) }
    }

    func holds(_ title: PocketTitle) -> Bool { items.contains { $0.isHeld(by: title) } }

    /// The titles asked for later come after those already in it.
    func adding(_ other: PocketTrip) -> PocketTrip {
        var trip = self, all = items
        for item in other.items where !all.contains(where: { $0.same(as: item) }) { all.append(item) }
        trip.record = record.with("bytes", other.record["bytes"]).with("until", other.record["until"])
        trip.items = all
        return trip
    }

    /// The file a title became here: from now on the item is known by it too.
    mutating func moved(_ title: PocketTitle, to path: String) {
        items = items.map { item in
            var item = item
            if item.isHeld(by: title) { item.path = path }
            return item
        }
    }
}
