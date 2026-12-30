import OfflineCore
import SwiftUI

/// Something a press opens over the page.
struct Opening: Identifiable {
    enum Target {
        case way(Way), random(Shuffle.Place)
        case search(SearchPreset), person(Extras.Person, from: String)
    }
    let id = UUID()
    let target: Target
    var card: Card?
    var autoplay = false
    var asked: Asked?
    var notice: String?

    init(way: Way, card: Card? = nil, autoplay: Bool = false, random: Shuffle.Place? = nil, notice: String? = nil, asked: Asked? = nil) {
        (target, self.card, self.autoplay, self.notice, self.asked) = (random.map(Target.random) ?? .way(way), card, autoplay, notice, asked)
    }
    init(search preset: SearchPreset) { target = .search(preset) }
    /// Somebody without an id of their own is searched by name.
    init(person: Extras.Person, from title: String = "") { target = person.known == nil ? .search(SearchPreset(query: person.name)) : .person(person, from: title) }
}

/// The page something opens on.
struct PageOf: View {
    let opening: Opening
    @Environment(Session.self) private var session
    init(_ opening: Opening) { self.opening = opening }

    var body: some View {
        switch opening.target {
        case .random(let place): RandomPage(session, place)
        case .way(.folder(let folder)): FolderPage(session, folder)
        case .way(.shelf(let shelf)): ShelfPage(session, shelf)
        case .way(.list(let id, let name)): ListPage(session, id, name)
        case .way(let way):
            TitlePage(session, way, card: opening.card, autoplay: opening.autoplay, asked: opening.asked)
                .overlay(alignment: .bottom) { if let notice = opening.notice { Hint(notice) } }
        case .search(let preset): SearchPage(session, preset)
        case .person(let person, let title): PersonPage(session, person, from: title)
        }
    }
}

extension View {
    /// A page that covers the whole screen, the rail with it.
    func page() -> some View { frame(width: 1920, height: 1080).ignoresSafeArea().appBackground() }
    @ViewBuilder func covering(_ whole: Bool) -> some View { if whole { page() } else { self } }
    /// Keeps a page alive behind the one on screen.
    /// Moved aside, not made transparent: a page that was transparent once never takes the focus by itself again.
    /// A container of its own, or a page hidden once stays silent for VoiceOver.
    func shown(_ now: Bool) -> some View { offset(x: now ? 0 : 5000).disabled(!now).accessibilityElement(children: .contain).accessibilityHidden(!now) }
}

extension EnvironmentValues {
    /// Changes when the page is entered from the rail; 0 while it is not on screen.
    @Entry var entered = 0
    /// Opens a level inside the library section; nothing for a page that covers the whole screen.
    @Entry var deeper: ((Opening) -> Void)?
    @Entry var openCatalogue: (() -> Void)?
}

/// The rail with the pages of the app beside it.
struct Shell: View {
    @Environment(Session.self) private var session
    @Environment(Entrance.self) private var entrance
    @State private var section: Account.Section
    @State private var visited: Set<Account.Section>
    private enum Cover: String, Identifiable { case profiles, avatar; var id: String { rawValue } }
    @State private var cover: Cover?
    @State private var wanted: HomeModel.Whole?
    @FocusState private var rail: Item?
    /// Grows when a page is entered from the rail, which hands it the focus.
    @State private var entries = 0
    @Environment(\.scenePhase) private var phase
    @State private var left: Date?
    @State private var downloading = false
    @State private var titles = SentTitles()
    /// The title the pictures of the idle screen led to.
    @State private var chosen: Opening?
    @State private var railLocked: Bool
    @State private var returnFromCatalogue: Account.Section?

    enum Item: Hashable { case section(Account.Section), account }

    init(_ session: Session) {
        #if DEBUG
        let asked = ProcessInfo.processInfo.environment["ATV_OPEN"].flatMap(Account.Section.init)
        #else
        let asked: Account.Section? = nil
        #endif
        let first = session.returnsToLanguage ? .account : asked != nil ? asked! : !session.account.isChild && session.account.sections.contains(session.preferences.start) ? session.preferences.start : Account.Section.home
        _section = State(initialValue: first)
        _visited = State(initialValue: [first])
        _railLocked = State(initialValue: first == .home)
    }
    private var current: Item { section == .account ? .account : .section(section) }

    var body: some View {
        HStack(spacing: 0) {
            menu.zIndex(1)
            ZStack {
                ForEach((session.account.sections + [.account]).filter(visited.contains), id: \.self) { one in
                    page(one).environment(\.entered, one == section ? entries : 0).environment(\.isOnScreen, one == section).environment(\.isRailFocused, rail != nil)
                        .environment(\.openCatalogue, session.account.sections.contains(.catalog) ? { openCatalogue(from: one) } : nil).shown(one == section)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .focusSection()
            .onBack {
                if section == .catalog, rail == nil, let origin = returnFromCatalogue {
                    returnFromCatalogue = nil
                    enter(origin)
                } else {
                    rail = current
                }
            }
        }
        .frame(width: 1920, height: 1080).ignoresSafeArea().appBackground()
        .over($cover) { one in
            switch one {
            case .avatar: AvatarPage(session)
            case .profiles: ProfilesPage(session.client, session.texts, child: session.account.isChild, actions: actions, add: { leave { entrance.addAccount() } }, close: { cover = nil }) { leave { entrance.switched() } }
            }
        }
        .over($titles.sent, closed: { titles.closed() }) { PageOf(Opening(way: $0.way, asked: $0.asked)).environment(session).environment(entrance) }
        .over($chosen, closed: { session.changes += 1 }) { PageOf($0).environment(session) }
        .modifier(Announces())
        .modifier(ShowsIdle(session) { card in
            guard let way = card.way else { return }
            leave { chosen = Opening(way: way, card: card) }
        })
        .task { await tellCrash() }
        .onAppear { titles.take(session); if section != .home { entries += 1 } }
        .task(id: phase != .background && session.playsFromPhone) {
            if phase != .background, session.playsFromPhone { await session.live.run() } else { session.live.away(stopped: phase == .background) }
        }
        .task(id: phase != .background) { if phase != .background { await session.room.run() } else { session.live.away() } }
        .onChange(of: session.room.notice) { _, now in if let now { Curtain.say(now.text(session.texts), for: 5) } }
        .task(id: phase == .active && !session.isPlaying && !session.account.isChild) {
            guard phase == .active, !session.isPlaying, !session.account.isChild else { return }
            repeat { if let now = try? await session.client.isDownloading() { downloading = now } } while (try? await Task.sleep(for: .seconds(15))) != nil
        }
        #if DEBUG
        .modifier(OpensAtStart())
        #endif
        .onChange(of: phase) { _, now in
            if now == .background { left = Date() } else if now == .active, let gone = left {
                left = nil
                Task { await session.readAccount() }
                if Date().timeIntervalSince(gone) > 60 { session.changes += 1 }
            }
        }
    }

    /// A crash of the previous run is worth one line, and one for the server's log.
    private func tellCrash() async {
        guard let crash = CrashNote.take() else { return }
        session.client.journal.note("ERROR", "App crashed in the previous run", crash.context)
        Curtain.say(session.texts("tv_crash_hint"), for: 4)
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        try? await session.client.tell("ERROR", "App crashed in the previous run", crash.context.merging(["app": version]) { $1 })
    }

    /// What stands under the accounts: a child has no settings, only its picture.
    private var actions: [ProfilesPage.Action] {
        let first = session.account.isChild ? ProfilesPage.Action(id: "avatar_change") { swap(to: .avatar) } : ProfilesPage.Action(id: "nav_settings") { cover = nil; go(to: .account) }
        return [first, ProfilesPage.Action(id: "auth_sign_out") { leave { Task { await entrance.signOut() } } }]
    }

    /// A cover has to be gone before the page under it changes.
    private func leave(_ then: @escaping () -> Void) {
        cover = nil
        Task { try? await Task.sleep(for: .milliseconds(100)); then() }
    }
    private func swap(to next: Cover) { leave { cover = next } }

    private var menu: some View {
        VStack(spacing: 11.dp) {
            BrandMark(size: 32, corner: 9).padding(.bottom, 17.dp)
            ForEach(session.account.sections, id: \.self) { one in
                item(.section(one), Self.glyphs[one]!, session.texts(Self.names[one]!)) {
                    go(to: one)
                }
            }
            Spacer(minLength: 0)
            item(.account, nil, session.texts("tv_account")) { if session.account.opensProfiles { cover = .profiles } else { go(to: .account) } }
                .holding(session.account.opensProfiles ? { cover = .profiles } : nil)
        }
        .padding(.vertical, 27.dp).padding(.horizontal, 11.dp).frame(width: 60.dp).frame(maxHeight: .infinity)
        .background(LinearGradient(colors: [Tone.bg.color, Tone.bg.color, .clear], startPoint: .leading, endPoint: .trailing))
        .focusSection()
        .disabled(railLocked)
        .onChange(of: rail) { before, now in
            // The rail is entered at the page on screen, whatever was nearest.
            if before == nil, now != nil, now != current { rail = current }
        }
    }

    private func go(to one: Account.Section) {
        returnFromCatalogue = nil
        enter(one)
    }

    private func enter(_ one: Account.Section) {
        // A search begins anew every time it is entered.
        if section == .search, one != .search { visited.remove(.search) }
        (section, visited) = (one, visited.union([one]))
        entries += 1
    }

    private func openCatalogue(from one: Account.Section) {
        returnFromCatalogue = one
        enter(.catalog)
    }

    private func showAll(_ whole: HomeModel.Whole) {
        switch whole {
        case .catalogue: wanted = whole; go(to: .catalog)
        case .section(let one): go(to: one)
        }
    }

    private func item(_ which: Item, _ glyph: Glyph?, _ name: String, act: @escaping () -> Void) -> some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                let shape = RoundedRectangle(cornerRadius: 8.dp), current = which == current
                Group {
                    if let glyph {
                        Icon(glyph, 16).foregroundStyle(focused || current ? Tone.text.color : Tone.muted.color).frame(width: 24.dp, height: 24.dp)
                            .overlay(alignment: .topTrailing) {
                                if downloading, which == .section(.downloads) {
                                    Circle().fill(Tone.accent2.color).padding(2.dp).background(Tone.bg.color, in: Circle()).frame(width: 8.dp, height: 8.dp)
                                }
                            }
                    } else { Face(name: session.account.name, avatar: session.account.avatar, client: session.client, scope: session.pictures) }
                }
                .frame(width: 38.dp, height: 36.dp).background(focused ? Tone.panel2.color : .clear, in: shape)
                .overlay { if focused { shape.strokeBorder(Tone.accent2.color, lineWidth: 3) } }
                .overlay(alignment: .leading) { if current { Capsule().fill(Tone.accent.color).frame(width: 2.dp, height: 18.dp) } }
            }
            .focused($rail, equals: which).accessibilityLabel(name)
    }

    private static let glyphs: [Account.Section: Glyph] = [.search: .railSearch, .home: .railHome, .catalog: .railCatalog, .library: .railLibrary, .resume: .railHistory,
                                                          .favorites: .railStar, .lists: .railList, .downloads: .railDownload]
    private static let names: [Account.Section: String] = [.search: "tv_nav_search", .home: "nav_home", .catalog: "nav_catalog", .library: "nav_library", .resume: "nav_resume",
                                                         .favorites: "nav_favorites", .lists: "nav_lists", .downloads: "nav_downloads"]

    @ViewBuilder private func page(_ section: Account.Section) -> some View {
        switch section {
        case .search: SearchPage(session)
        case .home: HomePage(session, railLocked: $railLocked) { showAll($0) }
        case .catalog: CataloguePage(session, wanted: $wanted)
        case .library: LibraryPage(session)
        case .resume: FeedPage(session, .resume)
        case .favorites: FeedPage(session, .favorites)
        case .lists: ListsPage(session)
        case .downloads: DownloadsPage(session)
        case .account:
            SettingsPage(session) { door in
                switch door {
                case .avatar: cover = .avatar
                case .profiles: cover = .profiles
                case .signOut: Task { await entrance.signOut() }
                case .changeServer: leave { entrance.changeServer() }
                }
            }
        }
    }
}

#if DEBUG
/// Opens a title at once, "series/tt1234567" in ATV_OPEN, or a section, "library", to look at it without walking there.
private struct OpensAtStart: ViewModifier {
    @Environment(Session.self) private var session
    @State private var opened = ProcessInfo.processInfo.environment["ATV_OPEN"].flatMap { said -> Opening? in
        let parts = said.split(separator: "/", maxSplits: 1).map(String.init)
        return parts.count == 2 ? Opening(way: .title(TitleRef(parts[0], parts[1]), nil, Origin()), card: nil) : nil
    }
    func body(content: Content) -> some View { content.over($opened) { PageOf($0).environment(session) } }
}
#endif
