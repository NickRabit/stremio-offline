import Foundation
import Observation

/// Play random: the films of a library or a folder in an order the server keeps.
@MainActor @Observable
public final class Shuffle {
    public enum Place: Hashable, Sendable {
        case folder(String), shelf(String, String?)

        /// What a held card can be played at random from.
        public init?(_ way: Way?) {
            switch way {
            case .folder(let folder) where folder.group == nil: self = .folder(folder.path)
            case .shelf(let shelf): self = .shelf(shelf.library, shelf.parent)
            default: return nil
            }
        }
    }

    /// Why nothing plays.
    public private(set) var failure: String?
    /// What comes after the film that is playing.
    public private(set) var next: EpisodeInfo?
    public private(set) var title: TitleModel?

    private let client: Client
    private let place: Place
    private let account: Account
    private let preferences: Preferences
    private let texts: Texts
    private var run: String?

    public init(_ client: Client, _ place: Place, account: Account, preferences: Preferences, _ texts: Texts) {
        (self.client, self.place, self.account, self.preferences, self.texts) = (client, place, account, preferences, texts)
    }

    /// Starts anew and hands over the first film.
    public func start() async -> PlayOrder? {
        failure = nil
        return await play { [client, place] in try await client.startShuffle(place) }
    }

    /// The film after this one; nothing when the run is over.
    public func goOn() async -> PlayOrder? {
        guard let run else { return nil }
        return await play { [client] in try await client.nextInShuffle(run) }
    }

    private func play(_ ask: () async throws -> JSON) async -> PlayOrder? {
        do {
            let answer = try await ask(), item = answer["item"]
            run = answer["id"].text ?? run
            next = answer["upcoming"]["title"].text.map(EpisodeInfo.init(name:))
            guard let way = ServerItem(item["remote"]).map(Way.server) ?? item["path"].text.map(Way.file) else { throw ApiError(404) }
            let card = Card(id: "random", kind: "file", name: item["title"].words, way: way)
            // Only this version plays, so nobody else is asked for sources.
            let title = TitleModel(client, way, card: card, account: account, preferences: preferences, texts, own: true)
            var order: PlayOrder?
            title.begin = { order = $0 }
            await title.load()
            guard title.phase == .ready else { throw ApiError(0) }
            title.start(beginning: true)
            while order == nil, title.play == .waiting { try await Task.sleep(for: .milliseconds(30)) }
            title.panelOpen = false
            guard let order else { throw ApiError(404) }
            self.title = title
            return order
        } catch is CancellationError {
            return nil
        } catch {
            let status = (error as? ApiError)?.status ?? 0
            failure = [404, 410].contains(status) ? texts("library_play_random_empty") : { if case .shelf = place { texts("media_server_error") } else { texts("tv_load_error") } }()
            return nil
        }
    }

    public func end() async {
        guard let run else { return }
        (self.run, next) = (nil, nil)
        try? await client.endShuffle(run)
    }
}
