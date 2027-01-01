import Foundation
import OfflineCore

/// Stored separately so a fresh page cannot overwrite an unsent change.
struct PocketMembership {
    let store: PocketStore
    static let stars = "favorites"
    static let queue = "membership-edits"

    var pending: [String: JSON] { store.read(Self.queue).fields ?? [:] }

    private func copy(_ key: String) -> JSON {
        key == Self.stars ? store.read("copy-favorites") : store.read("copy-lists")["items"][key]
    }

    private func matches(_ row: JSON, _ title: JSON) -> Bool {
        (row["kind"].isNull || row["kind"].text == "catalog") &&
            row["type"] == title["type"] && row["id"] == title["id"]
    }

    /// Changes of one collection that waited in two places, the newer one of each title; nothing when they were made over
    /// two different states of it.
    static func joined(_ mine: JSON, _ its: JSON) -> JSON? {
        if mine == its { return mine }
        // JSON has a null of its own, so "nothing" has to be said in full.
        guard mine["revision"] == its["revision"] else { return Optional<JSON>.none }
        var edits = mine["edits"].items
        for edit in its["edits"].items {
            if let at = edits.firstIndex(where: { $0["type"] == edit["type"] && $0["id"] == edit["id"] }) {
                if edits[at]["at"].words < edit["at"].words { edits[at] = edit }
            } else {
                edits.append(edit)
            }
        }
        return mine.with("edits", .array(edits))
    }

    func rows(_ key: String) -> JSON {
        let saved = copy(key)
        let edits = pending[key]?["edits"].items ?? []
        guard !edits.isEmpty else { return saved }
        var rows = saved["items"].items
        for edit in edits {
            rows.removeAll { matches($0, edit) }
            if edit["wanted"].isTrue {
                var row: JSON = ["type": edit["type"], "id": edit["id"], "name": edit["name"]]
                if key == Self.stars {
                    row = row.with("kind", "catalog")
                    rows.insert(row, at: 0)
                } else {
                    rows.append(row.with("addedAt", edit["at"]).with("available", []))
                }
            }
        }
        return saved.with("items", .array(rows))
    }

    private var collections: [JSON] {
        let lists = store.read("copy-lists")["lists"].items.filter {
            $0["own"].isTrue && $0["editable"].isTrue && $0["source"].isNull
        }
        return [["id": .string(Self.stars)]] + lists
    }

    func editable(_ row: JSON) -> JSON {
        guard !store.read("account")["child"].isTrue, row["kind"].isNull || row["kind"].text == "catalog",
              ["movie", "series"].contains(row["type"].words), row["id"].text != nil,
              collections.contains(where: { copy($0["id"].words)["revision"].text != nil }) else { return row }
        return row.with("canOrganize", true)
    }

    func answer(_ body: JSON) -> PocketAnswer {
        store.together {
            guard !store.read("account")["child"].isTrue, let id = body["id"].text, id.count <= 256,
                  ["movie", "series"].contains(body["type"].words), let name = body["name"].text else { return .missing }
            let options = collections.compactMap { collection -> JSON? in
                guard let key = collection["id"].text, let revision = copy(key)["revision"].text else { return nil }
                return ["id": .string(key), "name": collection["name"], "revision": .string(revision),
                        "selected": .bool(rows(key)["items"].items.contains { matches($0, body) })]
            }
            guard let changes = body["changes"].list else {
                return .json(["options": .array(options), "conflict": .bool(store.read("membership-conflict").isTrue)])
            }
            guard !store.membershipBusy else { return .refused(409, "pocket.editBusy", "Sync in progress. Try again shortly.") }
            var queue = pending
            for change in changes {
                guard let key = change["id"].text, let wanted = change["wanted"].bool,
                      let option = options.first(where: { $0["id"].text == key }),
                      option["revision"] == change["revision"], option["selected"] == change["before"],
                      queue[key] == nil || queue[key]?["revision"] == option["revision"] else { return .missing }
                var edits = queue[key]?["edits"].items ?? []
                edits.removeAll { matches($0, body) }
                if copy(key)["items"].items.contains(where: { matches($0, body) }) != wanted {
                    guard edits.count < 100 else { return .storage }
                    edits.append(["id": .string(id), "type": body["type"], "name": .string(String(name.prefix(150))),
                                  "wanted": .bool(wanted), "at": .string(PocketServer.stamp(Date()))])
                }
                queue[key] = edits.isEmpty ? nil : ["revision": option["revision"], "edits": .array(edits)]
            }
            guard store.write(Self.queue, .object(queue)) else { return .storage }
            store.write("membership-conflict", false)
            return .json(["saved": true])
        }
    }
}
