import Foundation
import OfflineCore

public struct PagePlace: Equatable, Sendable {
    public struct Title: Equatable, Sendable {
        public let type: String
        public let id: String
        public let season: Int?
        public let episode: Int?

        public init(type: String, id: String, season: Int? = nil, episode: Int? = nil) {
            (self.type, self.id, self.season, self.episode) = (type, id, season, episode)
        }
    }

    public struct Item: Equatable, Sendable {
        public let library: String
        public let item: String

        public init(library: String, item: String) {
            (self.library, self.item) = (library, item)
        }
    }

    public let view: Page
    public let list: String?
    public let filter: String?
    public let title: Title?
    public let file: String?
    public let folder: String?
    public let item: Item?

    public init(view: Page, list: String? = nil, filter: String? = nil, title: Title? = nil,
                file: String? = nil, folder: String? = nil, item: Item? = nil) {
        (self.view, self.list, self.filter, self.title, self.file, self.folder, self.item) =
            (view, list, filter, title, file, folder, item)
    }

    public init?(_ value: JSON) {
        guard Self.stringsFit(value) else { return nil }
        guard let name = value["view"].text, let view = Page(rawValue: name) else { return nil }
        guard value["list"].isNull || value["list"].text != nil,
              value["filter"].isNull || value["filter"].text != nil else { return nil }
        let list = value["list"].text
        let offered = value["filter"].text
        let filter = offered.flatMap { ["all", "movies", "series"].contains($0) ? $0 : nil }
        let title = value["title"]
        let file = value["file"]
        let folder = value["folder"]
        let item = value["item"]
        let details = [title, file, folder, item].filter { !$0.isNull }.count
        guard details <= 1 else { return nil }

        var parsedTitle: Title?
        if !title.isNull {
            guard let type = title["type"].text, ["movie", "series"].contains(type),
                  let id = title["id"].text, !id.isEmpty, Self.fit(type), Self.fit(id) else { return nil }
            let season = title["season"]
            let episode = title["episode"]
            guard season.isNull == episode.isNull else { return nil }
            let atSeason: Int? = season.isNull ? nil : season.int
            let atEpisode: Int? = episode.isNull ? nil : episode.int
            if !season.isNull, atSeason == nil || atSeason! < 0 || atEpisode == nil || atEpisode! < 0 { return nil }
            parsedTitle = Title(type: type, id: id, season: atSeason, episode: atEpisode)
        }

        var parsedFile: String?
        if !file.isNull {
            guard let path = file.text, Self.path(path) else { return nil }
            parsedFile = path
        }
        var parsedFolder: String?
        if !folder.isNull {
            guard let path = folder.text, Self.path(path) else { return nil }
            parsedFolder = path
        }
        var parsedItem: Item?
        if !item.isNull {
            guard let library = item["library"].text, !library.isEmpty, Self.fit(library),
                  let own = item["item"].text, !own.isEmpty, Self.fit(own) else { return nil }
            parsedItem = Item(library: library, item: own)
        }
        for words in [list, filter].compactMap({ $0 }) where !Self.fit(words) { return nil }
        self.init(view: view, list: list, filter: filter, title: parsedTitle, file: parsedFile,
                  folder: parsedFolder, item: parsedItem)
    }

    public var json: JSON {
        var fields: [String: JSON] = ["view": .string(view.rawValue)]
        if let list { fields["list"] = .string(list) }
        if let filter { fields["filter"] = .string(filter) }
        if let title {
            var detail: [String: JSON] = ["type": .string(title.type), "id": .string(title.id)]
            if let season = title.season, let episode = title.episode {
                detail["season"] = .number(Double(season))
                detail["episode"] = .number(Double(episode))
            }
            fields["title"] = .object(detail)
        }
        if let file { fields["file"] = .string(file) }
        if let folder { fields["folder"] = .string(folder) }
        if let item { fields["item"] = ["library": .string(item.library), "item": .string(item.item)] }
        return .object(fields)
    }

    private static func fit(_ words: String) -> Bool { words.count <= 1024 }

    private static func stringsFit(_ value: JSON) -> Bool {
        switch value {
        case .string(let words): fit(words)
        case .array(let rows): rows.allSatisfy(stringsFit)
        case .object(let fields): fields.values.allSatisfy(stringsFit)
        default: true
        }
    }

    private static func path(_ words: String) -> Bool {
        !words.isEmpty && fit(words) &&
            !words.split(whereSeparator: { $0 == "/" || $0 == "\\" }).contains { $0 == ".." }
    }
}

extension WebAddress {
    public static func url(_ base: String, _ place: PagePlace) -> URL? {
        guard let address = Address(base) else { return nil }
        return URL(string: address.base + query(place))
    }

    public static func query(_ place: PagePlace) -> String {
        var pairs: [(String, String)]
        if let title = place.title {
            pairs = [("open", "title"), ("type", title.type), ("id", title.id)]
            if let season = title.season, let episode = title.episode {
                pairs += [("season", String(season)), ("episode", String(episode))]
            }
            pairs.append(("under", place.view.rawValue))
        } else if let file = place.file {
            pairs = [("open", "file"), ("path", file), ("under", place.view.rawValue)]
        } else if let folder = place.folder {
            pairs = [("open", "folder"), ("path", folder), ("under", place.view.rawValue)]
        } else if let item = place.item {
            pairs = [("open", "item"), ("library", item.library), ("item", item.item), ("under", place.view.rawValue)]
        } else {
            pairs = [("open", place.view.rawValue)]
        }
        if let list = place.list { pairs.append(("list", list)) }
        if let filter = place.filter { pairs.append(("filter", filter)) }
        return "?" + pairs.map { encoded($0.0) + "=" + encoded($0.1) }.joined(separator: "&")
    }
}

struct PocketPlaces {
    private let store: PocketStore

    init(_ store: PocketStore) {
        self.store = store
    }

    func toDevice(_ original: PagePlace) -> PagePlace {
        let place: PagePlace
        if original.view == .lists, let list = original.list, !PocketSnapshots.hasList(list, in: store) {
            place = PagePlace(view: .lists)
        } else {
            place = original
        }
        if let title = place.title {
            let ready = store.ready.filter {
                guard let subject = $0.subject else { return false }
                return subject.type == title.type && subject.id == title.id
            }
            if title.type == "series", let season = title.season, let episode = title.episode {
                if let one = ready.first(where: { $0.season == season && $0.episode == episode }),
                   let subject = one.subject {
                    return fallback(place).with(title: .init(type: subject.type, id: subject.id, season: season, episode: episode))
                }
                if let one = ready.first, let subject = one.subject {
                    return fallback(place).with(title: .init(type: subject.type, id: subject.id))
                }
            } else if let one = ready.first, let subject = one.subject {
                return fallback(place).with(title: .init(type: subject.type, id: subject.id))
            }
            return fallback(place)
        }

        if let item = place.item {
            let exact = store.ready.filter { title in
                let remote = title["wish"]["remote"]
                return remote["libraryId"].text == item.library && remote["itemId"].text == item.item
            }
            let show = store.ready.filter { title in
                let remote = title["wish"]["remote"]
                return remote["libraryId"].text == item.library && remote["seriesId"].text == item.item
            }
            if let one = exact.first {
                let remote = one["wish"]["remote"]
                let show = one["wish"]["type"].string == "series" && remote["seriesId"].text == item.item
                return detail(for: one, requestedItem: item, fallback: fallback(place), show: show)
            }
            if let one = show.first {
                return detail(for: one, requestedItem: item, fallback: fallback(place), show: true)
            }
            return fallback(place)
        }

        if let file = place.file {
            let marked = file == PocketShelf.mark || file.hasPrefix(PocketShelf.mark + "/")
            let path = plain(file)
            if let one = store.ready.first(where: { $0.path == path }) {
                if let subject = one.subject {
                    let isEpisode = subject.type == "series" && one.season != nil && one.episode != nil
                    return fallback(place).with(title: .init(type: subject.type, id: subject.id,
                                                            season: isEpisode ? one.season : nil,
                                                            episode: isEpisode ? one.episode : nil))
                }
                return fallback(place).with(file: path)
            }
            if marked {
                return fallback(place).with(file: path)
            }
            return fallback(place)
        }

        if let folder = place.folder {
            let path = plain(folder)
            let marked = folder.hasPrefix(PocketShelf.mark + "/") || folder == PocketShelf.mark
            let present = store.ready.contains { title in
                title.path == path || title.path.hasPrefix(path + "/") ||
                    title.trail.contains { $0["path"].text == path }
            }
            if marked || present {
                return fallback(place).with(folder: path)
            }
            return fallback(place)
        }

        return fallback(place)
    }

    func toServer(_ place: PagePlace) -> PagePlace {
        if let file = place.file {
            return PagePlace(view: place.view, list: place.list, filter: place.filter, file: marked(file))
        }
        if let folder = place.folder {
            return PagePlace(view: place.view, list: place.list, filter: place.filter, folder: marked(folder))
        }
        return place
    }

    private func detail(for title: PocketTitle, requestedItem: PagePlace.Item, fallback: PagePlace, show: Bool = false) -> PagePlace {
        guard let subject = title.subject else {
            return PagePlace(view: fallback.view, list: fallback.list, filter: fallback.filter, file: title.path)
        }
        let episode = subject.type == "series" && !show && title["wish"]["remote"]["itemId"].text == requestedItem.item
        return PagePlace(view: fallback.view, list: fallback.list, filter: fallback.filter,
                         title: .init(type: subject.type, id: subject.id,
                                      season: episode ? title.season : nil,
                                      episode: episode ? title.episode : nil))
    }

    private func fallback(_ place: PagePlace) -> PagePlace {
        offline(place.view) ? PagePlace(view: place.view, list: place.list, filter: place.filter) : PagePlace(view: .home)
    }

    private func offline(_ view: Page) -> Bool { [.home, .library, .search, .resume, .favorites, .lists, .downloads].contains(view) }

    private func plain(_ path: String) -> String {
        guard path == PocketShelf.mark || path.hasPrefix(PocketShelf.mark + "/") else { return path }
        let rest = path.dropFirst(PocketShelf.mark.count)
        return rest.first == "/" ? String(rest.dropFirst()) : String(rest)
    }

    private func marked(_ path: String) -> String {
        guard !path.isEmpty else { return PocketShelf.mark }
        guard path != PocketShelf.mark, !path.hasPrefix(PocketShelf.mark + "/") else { return path }
        return PocketShelf.mark + "/" + path
    }
}

private extension PagePlace {
    func with(title: Title) -> PagePlace {
        PagePlace(view: view, list: list, filter: filter, title: title)
    }

    func with(file: String) -> PagePlace {
        PagePlace(view: view, list: list, filter: filter, file: file)
    }

    func with(folder: String) -> PagePlace {
        PagePlace(view: view, list: list, filter: filter, folder: folder)
    }
}
