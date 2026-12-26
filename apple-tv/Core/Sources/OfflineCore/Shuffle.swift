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
        do {
            return await play(try await client.startShuffle(place))
        } catch is CancellationError {
            return nil
        } catch {
            let status = (error as? ApiError)?.status ?? 0
            failure = status == 404 ? texts("library_play_random_empty") : loadFailure
            return nil
        }
    }

    /// The film after this one; nothing when the run is over.
    public func goOn() async -> PlayOrder? {
        guard let run else { return nil }
        failure = nil
        do {
            return await play(try await client.nextInShuffle(run))
        } catch {
            return nil
        }
    }

    private var loadFailure: String {
        if case .shelf = place { texts("media_server_error") } else { texts("tv_load_error") }
    }

    private func play(_ answer: JSON) async -> PlayOrder? {
        run = answer["id"].text ?? run
        next = answer["upcoming"]["title"].text.map(EpisodeInfo.init(name:))
        let item = answer["item"]
        guard item.isObject else {
            failure = loadFailure
            return nil
        }
        do {
            guard let way = ServerItem(item["remote"]).map(Way.server) ?? item["path"].text.map(Way.file) else { throw ApiError(0) }
            var card = Card(id: "random", kind: "file", name: item["title"].words, way: way)
            var identity: (kind: String, videoId: String)?
            switch way {
            case .file(let path):
                let binding = try? await client.titleOf(file: path)
                identity = Self.localIdentity(binding)
                if let title = binding.flatMap(TitleRef.init), let meta = try? await client.meta(title) {
                    if card.name.isEmpty { card.name = meta["name"].words }
                    card.poster = meta["poster"].text ?? meta["background"].text
                    card.wide = meta["background"].text ?? meta["poster"].text
                    card.year = String(meta["releaseInfo"].words.prefix(4))
                }
            case .server(let server):
                identity = await remoteIdentity(server)
            default:
                break
            }
            // Only this version plays, so nobody else is asked for sources.
            let title = TitleModel(client, way, card: card, account: account, preferences: preferences, texts, own: true)
            var order: PlayOrder?
            title.begin = { order = $0 }
            await title.load()
            guard title.phase == .ready else { throw ApiError(0) }
            title.start(beginning: true)
            while order == nil, title.play == .waiting { try await Task.sleep(for: .milliseconds(30)) }
            title.panelOpen = false
            guard let produced = order else { throw ApiError(0) }
            let ready = Self.identified(produced, identity)
            if case .file = way { await ready.keeper.markAsShuffle() }
            self.title = title
            return ready
        } catch is CancellationError {
            return nil
        } catch {
            failure = loadFailure
            return nil
        }
    }

    private func remoteIdentity(_ server: ServerItem) async -> (kind: String, videoId: String)? {
        guard let item = try? await client.serverItem(server.library, server.item) else { return nil }
        switch item["type"].string {
        case "movie":
            return ServerTitle.identity(item).map { ("movie", $0) }
        case "episode":
            guard let series = item["seriesId"].text, let parent = try? await client.serverItem(server.library, series),
                  let id = ServerTitle.identity(parent), let at = Episode(item) else { return nil }
            return ("series", "\(id):\(at.season):\(at.number)")
        default:
            return nil
        }
    }

    private static func localIdentity(_ binding: JSON?) -> (kind: String, videoId: String)? {
        guard let binding, let title = TitleRef(binding) else { return nil }
        guard title.isSeries else { return (title.kind, title.id) }
        guard let video = binding["videoId"].text, video.hasPrefix(title.id + ":") else { return nil }
        let tail = video.dropFirst(title.id.count + 1).split(separator: ":", omittingEmptySubsequences: false)
        guard tail.count == 2, let season = Int(tail[0]), let number = Int(tail[1]), season >= 0, number >= 1 else { return nil }
        return (title.kind, video)
    }

    private static func identified(_ order: PlayOrder, _ identity: (kind: String, videoId: String)?) -> PlayOrder {
        guard let identity else { return order }
        return PlayOrder(source: order.source, start: order.start, name: order.name, line: order.line, poster: order.poster, key: order.key,
                         kind: identity.kind, videoId: identity.videoId, keeper: order.keeper, episode: order.episode)
    }

    public func end() async {
        guard let run else { return }
        (self.run, next) = (nil, nil)
        try? await client.endShuffle(run)
    }
}
