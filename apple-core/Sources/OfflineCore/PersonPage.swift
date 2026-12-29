import Foundation
import Observation

/// What one person has made.
@MainActor @Observable
public final class PersonModel {
    public struct Title: Identifiable, Equatable, Sendable {
        public let id: String
        public let captions: [String]
        public let card: Card
        let tmdb: String
    }
    public struct Section: Identifiable, Equatable, Sendable {
        public let id: String
        public let name: String
        public let titles: [Title]
    }
    public struct OpenedTitle: Equatable, Sendable {
        public let card: Card
        public let notice: String?
    }

    public private(set) var phase = CardGrid.Phase.loading
    public private(set) var name: String
    public private(set) var photo: String?
    public private(set) var under = ""
    public private(set) var sections: [Section] = []
    public private(set) var failure = ""
    public private(set) var notice: String?
    /// The title whose page is being looked up.
    public private(set) var opening: String?
    /// Nobody knows this person, so their name is searched as text.
    public private(set) var unknown = false
    private let person: Extras.Person
    private let client: Client
    private let texts: Texts

    public init(_ client: Client, _ person: Extras.Person, _ texts: Texts) { (self.client, self.person, self.texts, name, photo) = (client, person, texts, person.name, person.photo) }

    public func load() async {
        phase = .loading
        do {
            let answer = try await client.person(person.known ?? "")
            name = answer["name"].text ?? person.name
            photo = answer["photo"].text ?? person.photo
            under = [texts(answer["knownFor"].string == "crew" ? "person_crew" : "person_acting"), texts.count("person_title_count", answer["total"].int ?? 0)].joinedBy(" · ")
            sections = answer["sections"].items.compactMap { one in
                guard let key = one["key"].string, ["acting", "crew"].contains(key) else { return nil }
                let titles = one["titles"].items.compactMap { title($0, key) }
                return titles.isEmpty ? nil : Section(id: key, name: texts("person_" + key), titles: titles)
            }
            phase = .ready
        } catch is CancellationError {
        } catch {
            if (error as? ApiError)?.key == "err.personUnavailable" { unknown = true; return }
            (failure, phase) = (words(error), .failed)
        }
    }

    private func words(_ error: Error) -> String {
        let said = error as? ApiError
        return said?.key == "err.personLookupFailed" ? texts("err_person_lookup_failed") : said?.message.isEmpty == false ? said!.message : texts("tv_err_generic")
    }

    private func title(_ raw: JSON, _ section: String) -> Title? {
        let tmdb = raw["tmdbId"].words
        guard let title = TitleRef(raw), title.id.hasPrefix("tt") || title.id.hasPrefix("tmdb:") && !tmdb.isEmpty else { return nil }
        let jobs = raw["jobs"].items.compactMap(\.string).filter { ["director", "writer", "creator", "novel"].contains($0) }.map { texts("detail_role_" + $0) }.joined(separator: " · ")
        let captions = [raw["year"].words, texts(title.isSeries ? "person_series" : "person_movie"), jobs, raw["character"].words, raw["inLibrary"].isTrue ? texts("person_in_library") : ""].filter { !$0.isEmpty }
        var card = Card(id: title.id, kind: title.kind, name: raw["name"].words, poster: raw["poster"].text ?? raw["background"].text, way: .title(title, nil, Origin()))
        card.wide = raw["background"].text ?? raw["poster"].text
        return Title(id: "\(section):\(title.kind):\(tmdb.isEmpty ? title.id : tmdb)", captions: captions, card: card, tmdb: tmdb)
    }

    public func captions(_ title: Title) -> [String] { opening == title.id ? [texts("person_opening")] : title.captions }

    /// The card to open and what belongs over it. A title without its catalogue id is looked up first.
    public func openTitle(_ title: Title) async -> OpenedTitle? {
        guard opening == nil else { return nil }
        notice = nil
        if title.card.id.hasPrefix("tt") { return OpenedTitle(card: title.card, notice: nil) }
        guard title.card.id.hasPrefix("tmdb:") else { return nil }
        opening = title.id
        defer { opening = nil }
        do {
            let found = try await client.personTitle(title.card.kind, title.tmdb)
            guard let id = found["id"].text else { throw ApiError(0, "err.personLookupFailed") }
            var card = title.card
            (card.id, card.way) = (id, .title(TitleRef(card.kind, id), nil, Origin()))
            return OpenedTitle(card: card, notice: found["imdb"].string == "none" ? texts("person_no_imdb") : nil)
        } catch {
            notice = words(error)
            return nil
        }
    }

    public func open(_ title: Title) async -> Card? {
        await openTitle(title)?.card
    }
}
