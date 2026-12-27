import Foundation
import Observation
import OfflineCore

/// Carries whole files from the server. The app gives one that goes on while it sleeps.
@MainActor public protocol PocketCarrier: AnyObject {
    var told: ((_ id: String, _ news: PocketNews) -> Void)? { get set }
    func carry(_ id: String, _ request: URLRequest)
    func stop(_ id: String)
    /// What was on its way when the app started again.
    func carried() async -> Set<String>
}

public enum PocketNews: Sendable {
    case received(Int, of: Int?)
    /// The file lies at the address until the call returns.
    case arrived(URL, status: Int, length: Int?)
    case failed(offline: Bool)
}

/// Puts films into this device: finds out what goes with them, has the file carried over and checks it before saying it is ready.
@MainActor @Observable public final class PocketKeeper {
    public private(set) var titles: [PocketTitle]
    /// Bytes that came so far, by title.
    public private(set) var received: [String: Int] = [:]
    @ObservationIgnored public let store: PocketStore
    @ObservationIgnored private let client: Client
    @ObservationIgnored private let carrier: PocketCarrier
    @ObservationIgnored private let plays: (URL) async -> Bool
    @ObservationIgnored private let room: () -> Int
    @ObservationIgnored private let now: () -> Date

    /// Left free for the system and the person's own things.
    public static let spare = 1 << 30

    public init(_ client: Client, _ store: PocketStore, carrier: PocketCarrier, plays: @escaping (URL) async -> Bool,
                room: @escaping () -> Int, now: @escaping () -> Date = { Date() }) {
        (self.client, self.store, self.carrier, self.plays, self.room, self.now) = (client, store, carrier, plays, room, now)
        titles = store.titles
        carrier.told = { [weak self] id, news in self?.heard(id, news) }
    }

    /// What the web's Downloads page lists.
    public var listed: JSON {
        .array(titles.map { title in
            ["id": .string(title.id), "path": .string(title.path), "name": .string(title.name), "state": .string(title.state.rawValue),
             "reason": title.reason.map(JSON.string) ?? .null, "received": .number(Double(received[title.id] ?? 0)),
             "size": title.size > 0 ? .number(Double(title.size)) : .null]
        })
    }

    public func title(at path: String) -> PocketTitle? { titles.first { $0.path == path } }

    /// The server is there: what was kept about the account is refreshed and what was left unfinished goes on.
    public func meet() async {
        guard (try? await readServer()) != nil else { return }
        for title in titles where title.isReady { await readPlace(of: title) }
        await resume()
    }

    /// Goes on with what the last run of the app left unfinished.
    public func resume() async {
        let running = await carrier.carried()
        for title in titles where title.state != .ready && title.state != .failed && !running.contains(title.id) { await fetch(title) }
    }

    public func keep(_ path: String) async {
        if let known = title(at: path) {
            if known.state == .failed { await fetch(known) }
            return
        }
        let title = PocketTitle(path: path, addedAt: PocketServer.stamp(now()))
        put(title)
        await fetch(title)
    }

    public func remove(_ id: String) {
        carrier.stop(id)
        store.remove(id)
        received[id] = nil
        titles = store.titles
    }

    private func put(_ title: PocketTitle) {
        store.put(title)
        titles = store.titles
    }

    private func fail(_ id: String, _ reason: String) {
        guard var title = store.title(id) else { return }
        (title.state, title.reason) = (.failed, reason)
        received[id] = nil
        put(title)
    }

    private func fetch(_ asked: PocketTitle) async {
        do {
            var title = try await gathered(asked)
            guard store.title(title.id) != nil else { return }
            let source = title["source"]["sourceId"]
            guard room() > title.size + Self.spare else { put(title); return fail(title.id, "err.noSpace") }
            let ticket = try await client.json("/api/device-download", ["sourceId": source, "title": .string(title.name)])
            guard let url = URL(string: client.address.base + ticket["url"].words), store.title(title.id) != nil else { return }
            var request = URLRequest(url: url)
            for (name, value) in HTTPCookie.requestHeaderFields(with: client.playerCookies) { request.setValue(value, forHTTPHeaderField: name) }
            (title.state, title.reason) = (.loading, nil)
            put(title)
            carrier.carry(title.id, request)
        } catch let error as ApiError where error.isAway {
            guard var title = store.title(asked.id) else { return }
            title.state = .waiting
            put(title)
        } catch let error as ApiError {
            fail(asked.id, error.key.isEmpty ? "err.downloadIncomplete" : error.key)
        } catch {
            fail(asked.id, "err.downloadIncomplete")
        }
    }

    // MARK: what goes with a film

    /// Reads what the page and the player show of the title, and saves its pictures and subtitles beside it.
    private func gathered(_ asked: PocketTitle) async throws -> PocketTitle {
        var title = asked
        try await readServer()
        let trail = try await self.trail(to: title.path)
        let source = try await client.json("/api/library/source", ["path": .string(title.path)])
        let session = try await client.json("/api/playback", [
            "sourceId": source["sourceId"], "capabilities": Self.capabilities, "time": 0, "subtitleIds": [], "subtitleLanguage": .null, "addonSubtitleLanguages": [],
        ], timeout: 60)
        if let id = session["id"].text { _ = try? await client.data("/api/playback/" + id, method: "DELETE") }
        guard session["mode"].string == "direct" else { throw ApiError(0, "err.pocketUnplayable") }
        let place = try store.prepare(title.id)
        var number = 0
        var pictures: [String: String] = [:]
        func saved(_ row: JSON) async -> JSON {
            switch row {
            case .object(var fields):
                for (name, value) in fields {
                    if ["poster", "wide", "mosaic", "url", "background"].contains(name), let address = value.text {
                        if pictures[address] == nil, let data = await picture(address), !data.isEmpty {
                            try? data.write(to: place.appending(path: PocketServer.pictureFile(number)), options: .atomic)
                            pictures[address] = PocketServer.pictureAddress(title.id, number)
                            number += 1
                        }
                        fields[name] = pictures[address].map(JSON.string)
                    } else if value.isObject || value.list != nil {
                        fields[name] = await saved(value)
                    }
                }
                return .object(fields)
            case .array(let rows):
                var done: [JSON] = []
                for row in rows {
                    if let address = row.text { done.append(await saved(["url": .string(address)])["url"]) } else { done.append(await saved(row)) }
                }
                return .array(done.filter { !$0.isNull })
            default:
                return row
            }
        }
        var rows: [JSON] = []
        for row in trail { rows.append(await saved(row.with("suggestion", .null))) }
        let asking = "?path=" + Self.encoded(title.path)
        title["trail"] = .array(rows)
        title["libraryId"] = library(of: title.path)
        title["source"] = source.with("subtitles", [])
        title["playback"] = session.with("url", .null)
        title["identity"] = (try? await client.json("/api/library/identity" + asking))?.with("suggestion", .null) ?? .null
        title["gallery"] = await saved((try? await client.json("/api/library/gallery" + asking)) ?? .null)
        title["size"] = trail.last?["size"] ?? 0
        title["extension"] = .string(title.path.lowercased().hasSuffix(".mov") ? "mov" : "mp4")
        var subtitles: [JSON] = []
        for (at, one) in source["subtitles"].items.enumerated() {
            guard let id = one["id"].text, let text = try? await client.data("/api/subtitle/" + id + "?lang=" + Self.encoded(one["lang"].words)) else { continue }
            try text.write(to: place.appending(path: "subtitle-\(at).vtt"), options: .atomic)
            subtitles.append(["lang": one["lang"], "file": .string("subtitle-\(at).vtt")])
        }
        title["subtitles"] = .array(subtitles)
        put(title)
        await readPlace(of: title)
        return title
    }

    /// A picture elsewhere on the internet is asked for without the account's cookies.
    private func picture(_ address: String) async -> Data? {
        if address.hasPrefix("/") { return try? await client.data(address, timeout: 40) }
        guard let url = URL(string: address), url.scheme == "http" || url.scheme == "https",
              let (data, answer) = try? await URLSession.shared.data(from: url), (answer as? HTTPURLResponse)?.statusCode == 200 else { return nil }
        return data
    }

    private func library(of path: String) -> JSON {
        let libraries = store.read("libraries").items
        return (libraries.first { path.hasPrefix($0["id"].words + "/") } ?? libraries.first)?["id"] ?? .null
    }

    /// The rows of the library from its top to the file, each as the server lists it.
    private func trail(to path: String) async throws -> [JSON] {
        let parts = path.split(separator: "/").map(String.init)
        var rows: [JSON] = []
        for depth in parts.indices {
            let parent = parts[..<depth].joined(separator: "/"), own = parts[...depth].joined(separator: "/")
            var skip = 0
            while true {
                let page = try await client.json("/api/library/browse?limit=120&skip=\(skip)" + (parent.isEmpty ? "" : "&path=" + Self.encoded(parent)))
                if let row = page["items"].items.first(where: { $0["path"].string == own }) { rows.append(row); break }
                skip += page["items"].items.count
                guard !page["items"].items.isEmpty, skip < page["total"].int ?? 0 else { throw ApiError(404, "err.libraryFileMissing") }
            }
        }
        return rows
    }

    /// The account and what surrounds the films. Read whenever the server is there.
    public func readServer() async throws {
        let account = try await client.me()
        store.write("account", account)
        store.write("settings", try await client.settings())
        store.write("libraries", try await client.json("/api/libraries"))
        for name in ["languages", "views"] { if let value = try? await client.json("/api/" + name) { store.write(name, value) } }
    }

    private func readPlace(of title: PocketTitle) async {
        let key = title.progressKey
        if let row = try? await client.json("/api/progress/" + Self.encoded("file:" + title.path)), !row.isNull {
            store.change("progress") { rows in
                let known = rows.isObject ? rows : .object([:])
                return row["updatedAt"].words > known[key]["updatedAt"].words ? known.with(key, row.with("key", .string(key))) : known
            }
        }
    }

    // MARK: the file

    private func heard(_ id: String, _ news: PocketNews) {
        guard var title = store.title(id) else { return }
        switch news {
        case .received(let bytes, _):
            received[id] = bytes
        case .failed(let offline):
            if offline { title.state = .waiting; put(title) } else { fail(id, "err.downloadIncomplete") }
        case .arrived(let file, let status, let length):
            let whole = (try? FileManager.default.attributesOfItem(atPath: file.path(percentEncoded: false)))?[.size] as? Int ?? 0
            guard status == 200 || status == 206 else { return fail(id, status == 401 || status == 404 ? "err.downloadTicketExpired" : "err.downloadIncomplete") }
            // A page of a hotel's network or half a film must not pass for the film.
            guard whole > 0, length.map({ $0 == whole }) ?? true, title.size == 0 || title.size == whole else { return fail(id, "err.downloadIncomplete") }
            let place = store.file(title)
            do {
                _ = try store.prepare(id)
                try? FileManager.default.removeItem(at: place)
                try FileManager.default.moveItem(at: file, to: place)
            } catch { return fail(id, "err.downloadIncomplete") }
            title.state = .checking
            title["size"] = .number(Double(whole))
            put(title)
            Task {
                let fine = await plays(place)
                guard var title = store.title(id) else { return }
                guard fine else { return fail(id, "err.pocketUnplayable") }
                (title.state, title.reason) = (.ready, nil)
                title["readyAt"] = .string(PocketServer.stamp(now()))
                received[id] = nil
                put(title)
            }
        }
    }

    /// What the system's player opens from a file. The server says by it whether the original will do.
    static let capabilities: JSON = ["h264": true, "hevc": true, "hevc10": true, "vp8": false, "vp9": false, "av1": false, "aac": true, "mp3": true,
                                     "opus": false, "vorbis": false, "ac3": true, "eac3": true, "flac": true, "startsInside": true]

    static func encoded(_ words: String) -> String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-_.~")
        return words.addingPercentEncoding(withAllowedCharacters: allowed) ?? words
    }
}
