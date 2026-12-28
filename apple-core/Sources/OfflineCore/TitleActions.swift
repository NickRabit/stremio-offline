import Foundation
import Observation

/// What somebody says about a title: watching, planned, finished or dropped.
@MainActor @Observable
public final class StatusModel: ChoiceModel {
    static let all = ["watching", "planned", "finished", "dropped"]
    private(set) var now: JSON = .null
    private var confirmed: JSON = .null
    private var ticket = 0
    private var last: Task<Void, Never>?
    private let of: TitleRef
    private let name: String
    private let client: Client
    private let texts: Texts
    /// Called with nothing when a choice was made and with a text when it could not be saved.
    private let done: (String?) -> Void

    init(_ client: Client, _ title: TitleRef, name: String, _ texts: Texts, done: @escaping (String?) -> Void) { (self.client, of, self.name, self.texts, self.done) = (client, title, name, texts, done) }

    public var isOn: Bool { now["enabled"].isTrue }
    private var said: String? { now["status"].string.flatMap { Self.all.contains($0) ? $0 : nil } }
    private var own: String? { now["explicit"].isTrue ? said : nil }
    public var short: String { texts("title_status_" + (said ?? "action")) }
    public var label: String { said != nil && own == nil ? short + " · " + texts("title_status_from_watching") : short }

    public func load() async {
        ticket += 1
        let mine = ticket
        await last?.value
        guard mine == ticket, let answer = try? await client.titleStatus(of), mine == ticket else { return }
        (now, confirmed) = (answer, answer)
    }

    public let step = "status"
    public var title: String { texts("title_status_menu") }
    public var opening: String? { nil }
    public func back() -> Bool { false }
    public var rows: [ChoiceRow] {
        (Self.all + [nil]).map { one in .option(one ?? "none", texts("title_status_" + (one ?? "none")), on: own == one) { self.choose(one) } }
            + (said == "dropped" ? [.says(texts("title_status_dropped_hint"), .quiet)] : [])
    }

    func choose(_ wanted: String?) {
        done(nil)
        if now["explicit"].isTrue, own == wanted { return }
        ticket += 1
        let mine = ticket, before = last
        now = ["enabled": true, "status": wanted.map(JSON.string) ?? .null, "explicit": .bool(wanted != nil)]
        last = Task {
            await before?.value
            do {
                confirmed = try await client.save(titleStatus: wanted, of: of, name: name)
                if mine == ticket { now = confirmed }
            } catch {
                if mine == ticket { now = confirmed; done(texts("title_status_failed")) }
            }
        }
    }
}

/// The person's own lists, with a tick at those the title is in.
@MainActor @Observable
final class ListChoice: ChoiceModel {
    private var lists: [JSON] = []
    private var inside: Set<String> = []
    private var busy: Set<String> = []
    private var loading = true
    private var failure: String?
    private let of: TitleRef
    private let name: String
    private let poster: String?
    private let year: String?
    private let client: Client
    private let texts: Texts

    init(_ client: Client, _ title: TitleRef, name: String, poster: String?, year: String?, _ texts: Texts) {
        (self.client, of, self.name, self.poster, self.year, self.texts) = (client, title, name, poster, year, texts)
    }

    var step: String { loading ? "loading" : "lists" }
    var title: String { texts("lists_add_to_title", name) }
    var opening: String? { lists.first?["id"].text }
    func back() -> Bool { false }

    func load() async {
        defer { loading = false }
        do {
            async let all = client.lists()
            async let holding = client.lists(with: of)
            let known = try await all
            lists = known["lists"].items.filter { $0["own"].isTrue && $0["id"].text != nil && ($0["editable"].bool ?? $0["source"].isNull) }
            inside = Set(try await holding)
        } catch { failure = texts.failed(error, said: true) }
    }

    var rows: [ChoiceRow] {
        let wrong: [ChoiceRow] = failure.map { [.says($0, .wrong)] } ?? []
        if lists.isEmpty {
            if loading { return [.says("", .quiet)] }
            return [.says(texts("tv_lists_create_on_web"), .quiet)] + wrong
        }
        return lists.map { one in .option(one["id"].words, one["name"].words, on: inside.contains(one["id"].words)) { self.toggle(one["id"].words) } } + wrong
    }

    private func toggle(_ id: String) {
        guard busy.insert(id).inserted else { return }
        let add = !inside.contains(id)
        inside.formSymmetricDifference([id])
        failure = nil
        Task {
            defer { busy.remove(id) }
            do { if add { try await client.add(of, name: name, poster: poster, year: year, to: id) } else { try await client.remove(of, from: id) } } catch {
                inside.formSymmetricDifference([id])
                failure = texts.failed(error, said: true)
            }
        }
    }
}

/// The side panels of the title page.
extension TitleModel {
    /// Everything but the player's own panels: only one is open at a time.
    public enum Panel { case status, list, follow, saving }

    public var canSave: Bool {
        guard account.savesToLibrary, let backend else { return false }
        if let server = backend as? ServerBackend { return SavingModel.canSave(current, from: server.library, series: server.title.isSeries) }
        return backend.inCatalogue && (saveable != nil || !meta["videos"].items.isEmpty && isSeries)
    }
    private var saveable: Source? { current.flatMap { SavingModel.canSave($0.raw, debrid: preferences.raw["realDebridConfigured"].isTrue) ? $0 : nil } }
    public var canList: Bool { inCatalogue && account.savesToLibrary }
    public var canFollow: Bool { follow != nil }
    public var isFollowed: Bool { follow?.isObject == true }
    public var isQueued: Bool { queued != nil && queued == current?.id }

    /// The folder of our own copy: the chosen one's, else the first one's.
    public var folder: Folder? {
        let path = (current?.kind == .local ? current?.path : nil) ?? everySource.first { $0.kind == .local && $0.path != nil }?.path
        return path.flatMap { $0.contains("/") ? Folder(String($0[..<$0.lastIndex(of: "/")!]), trail: []) : nil }
    }

    /// Reads what the square buttons say.
    func readActions() async {
        guard let backend, backend.inCatalogue else { return }
        let status = status ?? StatusModel(client, backend.title, name: name, texts) { [weak self] said in
            if let self { close(self.status) }
            if let said { self?.say(said) }
        }
        self.status = status
        async let known: Void = status.load()
        if account.savesToLibrary, isSeries, follow == nil, let answer = try? await client.follow(of: backend.title) { follow = answer }
        await known
    }

    public func open(_ panel: Panel) async {
        guard let backend, choices == nil, panel != .saving || !queueBusy else { return }
        cancelPlay()
        say(nil)
        switch panel {
        case .status: choices = status
        case .list:
            let released = meta["releaseInfo"].text.map { String($0.prefix(4)).trimmed }.flatMap { $0.isEmpty ? nil : $0 }
            choices = ListChoice(client, backend.title, name: name, poster: poster, year: meta["year"].string ?? released, texts)
        case .follow:
            weak var made: FollowModel?
            let model = FollowModel(client, backend.title, name: name, poster: poster, addon: meta["addonKey"].text, selected: episode, videos: meta["videos"].items, follow: follow ?? .null, preferences, texts,
                                  changed: { [weak self] in self?.follow = $0 }, done: { [weak self] in self?.close(made); self?.say($0, good: true) })
            made = model
            choices = model
        case .saving:
            guard let subject = await subject(backend) else { return }
            weak var made: SavingModel?
            let model = SavingModel(client, subject, preferences, texts, done: { [weak self] said in
                self?.close(made)
                if let said { self?.say(said.text, good: said.good); self?.queued = said.source ?? self?.queued }
            }, closed: { [weak self] in self?.close(made) }, busyChanged: { [weak self] in self?.queueBusy = $0 })
            made = model
            choices = model
        }
    }

    /// Closes a panel that has done its work. By then another one may be open.
    private func close(_ panel: AnyObject?) {
        if let panel, choices as AnyObject? === panel { choices = nil }
    }

    private func subject(_ backend: any TitleBackend) async -> SaveSubject? {
        var made = SaveSubject(title: backend.title, name: name, poster: poster, background: backdrop, year: Int(meta["releaseInfo"].words.prefix(4)), line: episodeLine, source: saveable)
        if let server = backend as? ServerBackend {
            let item = isSeries ? await server.view.item(episode) : server.view.subject
            if let item { made.copy = .init(item: item, series: isSeries ? server.view.subject : .null, versions: isSeries ? nil : SavingModel.nativeVersions(current, from: server.library)) }
            if isSeries {
                let library = (try? await client.servers())?.first { $0["id"].string == server.library } ?? .null
                let provider = current?.provider ?? library["provider"].text ?? library["type"].words
                made.server = .init(library: server.library, provider: Source.server(provider, texts), name: library["name"].text ?? current?.library ?? "", series: backend.title.id)
            } else { made.server = .init(library: server.library, provider: "", name: "", series: "") }
        } else {
            made.videos = isSeries ? meta["videos"].items : []
            made.episode = made.videos.first { Episode($0) == episode && episode != nil }
        }
        return made
    }
}
