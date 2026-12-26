import OfflineCore
import SwiftUI

struct LibraryPage: View {
    @Environment(Session.self) private var session
    @State private var model: LibraryModel
    @State private var opened: Opening?
    @State private var random: Card?
    /// The libraries and folders gone into, under the same heading.
    @State private var levels: [Opening] = []
    @State private var steps = 0
    @State private var reading: Task<Void, Never>?
    @FocusState private var focus: GridSpot?
    @Environment(\.entered) private var entered

    init(_ session: Session) { _model = State(initialValue: LibraryModel(session.client, session.account, session.texts)) }

    var body: some View {
        let texts = session.texts
        VStack(alignment: .leading, spacing: 6.dp) {
            HStack(spacing: 14.dp) {
                Text(texts("tv_library_title")).type(25, .heavy, tracking: -0.8).lineLimit(1)
                Spacer()
                HStack(spacing: 9.dp) {
                    ForEach(LibraryModel.Filter.allCases, id: \.self) { one in
                        FocusButton(model.label(one), one == model.filter ? .primary : .normal) { levels = []; model.choose(one) }.focused($focus, equals: .button(model.label(one)))
                    }
                }
            }.focusSection()
            ZStack(alignment: .topLeading) {
                Group {
                    switch model.phase {
                    case .loading: ShimmerCards()
                    case .failed: LoadFailed(text: texts("tv_load_error"), focus: $focus) { Task { await model.load() } }
                    case .ready: if model.cards.isEmpty { Text(model.emptyText).type(12, .regular, .muted).padding(.top, 12.dp) } else { tiles }
                    }
                }.shown(levels.isEmpty)
                ForEach(levels) { level in
                    let top = level.id == levels.last?.id
                    PageOf(level).environment(\.deeper) { deepen($0) }.environment(\.entered, top && entered > 0 ? entered + steps : 0).shown(top)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            .onBack(perform: levels.isEmpty ? nil : { levels.removeLast(); steps += 1 })
        }
        .padding(.top, Look.topEdge).padding(.horizontal, Look.sideEdge)
        .task {
            await model.load()
            // A disk that is away comes back by itself.
            while (try? await Task.sleep(for: .seconds(30))) != nil { if model.away { await model.load() } }
        }
        .onChange(of: session.changes) { Task { await model.load() } }
        .arrives(model.phase, $focus) { model.cards.first.map { .card($0.id) } ?? .button(model.label(model.filter)) }
        // Inside a level this page does not count as entered; coming back to it does.
        .environment(\.entered, levels.isEmpty && entered > 0 ? entered + steps : 0)
        .over($opened, closed: { session.changes += 1 }) { PageOf($0).environment(session).environment(\.deeper, nil) }
        .over($random, clear: true) { RandomPanel(card: $0) { opened = $0 }.environment(session) }
    }

    private func deepen(_ level: Opening) {
        reading?.cancel()
        reading = Task {
            // A folder with one film in it is that film.
            if case .way(.folder(let folder)) = level.target, let file = await folder.onlyFile(session.client) {
                if !Task.isCancelled { opened = Opening(way: file, card: level.card) }
            } else if !Task.isCancelled {
                levels.append(level)
                steps += 1
            }
        }
    }

    private var tiles: some View {
        ScrollView(.vertical) {
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 18.dp), count: 2), spacing: 18.dp) {
                ForEach(model.cards) { card in
                    LibraryTile(card: card) { if let way = card.way { deepen(Opening(way: way, card: card)) } }.holding { random = card }.focused($focus, equals: .card(card.id))
                }
            }.padding(.horizontal, 24.dp).padding(.top, 10.dp).padding(.bottom, 40.dp)
        }.scrollIndicators(.hidden).scrollClipDisabled().focusSection()
    }
}

/// The one action of a held library or folder.
struct RandomPanel: View {
    let card: Card
    let start: (Opening) -> Void
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        SidePanel(title: card.name) {
            PanelOption(session.texts("library_play_random")) {
                dismiss()
                if let place = Shuffle.Place(card.way) { start(Opening(way: card.way!, card: card, random: place)) }
            }
        }
    }
}

/// The inside of one of our libraries.
struct FolderPage: View {
    @Environment(Session.self) private var session
    @State private var model: FolderModel
    @State private var opened: Opening?
    @State private var random: Card?
    @FocusState private var focus: GridSpot?
    @Environment(\.deeper) private var deeper

    init(_ session: Session, _ folder: Folder) { _model = State(initialValue: FolderModel(session.client, folder, session.account, session.texts)) }

    var body: some View {
        let texts = session.texts, folder = model.folder
        GridPage(title: folder.name, under: folder.trail.joined(separator: "  ›  "), grid: model.grid, failure: "tv_load_error", focus: $focus, hold: { random = $0 }) { card in
            guard let way = card.way else { return }
            let next = Opening(way: way, card: card)
            if let deeper, way.isLevel { deeper(next) } else { opened = next }
        } buttons: {
            FocusButton(texts("tv_nav_search")) { opened = Opening(search: SearchPreset(library: folder.searchPlace, source: "local", title: folder.trail.joined(separator: "  ›  "))) }.focused($focus, equals: .button("search"))
            if folder.shuffles { ShuffleButton { opened = Opening(way: .folder(folder), random: .folder(folder.path)) } }
        } empty: {
            Text(model.emptyText).type(12, .regular, .muted)
        }
        .covering(deeper == nil)
        .task {
            model.load()
            while (try? await Task.sleep(for: .seconds(30))) != nil { if model.grid.unreachable { model.grid.refresh() } }
        }
        .onAppear { if deeper == nil { Task { focus = .waiting } } }
        .onChange(of: model.grid.isEmpty) { _, now in if now { Task { focus = .button("search") } } }
        .over($opened, closed: { model.grid.refresh() }) { PageOf($0).environment(session).environment(\.deeper, nil) }
        .over($random, clear: true) { card in
            RandomPanel(card: card.isFolder && Shuffle.Place(card.way) != nil ? card : card.standing(for: folder)) { opened = $0 }.environment(session)
        }
    }
}

/// The inside of a library of a media server.
struct ShelfPage: View {
    @Environment(Session.self) private var session
    @State private var model: ShelfModel
    @State private var opened: Opening?
    @State private var random: Card?
    @State private var narrowing = false
    @FocusState private var focus: GridSpot?
    @Environment(\.deeper) private var deeper

    init(_ session: Session, _ shelf: Shelf) { _model = State(initialValue: ShelfModel(session.client, shelf, session.texts)) }

    var body: some View {
        let texts = session.texts, shelf = model.shelf, trail = shelf.trail.joined(separator: "  ›  ")
        GridPage(title: shelf.name, under: trail, grid: model.grid, failure: "media_server_error", focus: $focus, hold: { if $0.isFolder { random = $0 } }) { card in
            guard let way = card.way else { return }
            let next = Opening(way: way, card: card)
            if let deeper, way.isLevel { deeper(next) } else { opened = next }
        } buttons: {
            FocusButton(texts("tv_nav_search")) { opened = Opening(search: SearchPreset(library: shelf.searchPlace, source: "remote", title: trail)) }.focused($focus, equals: .button("search"))
            FocusButton(model.label(model.kind)) { narrowing = true }.focused($focus, equals: .button("kind"))
            ShuffleButton { opened = Opening(way: .shelf(shelf), random: .shelf(shelf.library, shelf.parent)) }
        } empty: { Text(texts("media_server_empty_items")).type(12, .regular, .muted) }
        .covering(deeper == nil)
        .task { model.load() }
        .onAppear { if deeper == nil { Task { focus = .waiting } } }
        .onChange(of: model.grid.isEmpty) { _, now in if now, focus == nil || focus == .waiting { Task { focus = .button("kind") } } }
        .over($opened, closed: { model.grid.refresh() }) { PageOf($0).environment(session).environment(\.deeper, nil) }
        .over($random, clear: true) { RandomPanel(card: $0) { opened = $0 }.environment(session) }
        .panel($narrowing) {
            SidePanel(title: texts("tv_library_type_panel")) {
                PanelList(start: model.kind) { focus in
                    ForEach(ShelfModel.kinds, id: \.self) { one in PanelOption(model.label(one), selected: one == model.kind) { model.choose(one); narrowing = false }.focused(focus, equals: one).id(one) }
                }
            }
        }
    }
}

struct ShuffleButton: View {
    let act: () -> Void
    @Environment(Session.self) private var session
    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in Icon(.shuffle, 18).foregroundStyle(focused ? .white : Tone.text.color).frame(width: 44.dp, height: 36.dp).background { ButtonBack(focused: focused, primary: false) }.scaleEffect(focused ? 1.06 : 1).glow(focused) }
            .accessibilityLabel(session.texts("library_play_random"))
    }
}

/// Plays a library or a folder at random, film after film.
struct RandomPage: View {
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var run: Shuffle
    @State private var film: Film?

    struct Film: Identifiable {
        let id = UUID()
        let title: TitleModel
        let order: PlayOrder
    }

    init(_ session: Session, _ place: Shuffle.Place) {
        _run = State(initialValue: Shuffle(session.client, place, account: session.account, preferences: session.preferences, session.texts))
    }

    var body: some View {
        ZStack {
            if let failure = run.failure { Note(text: failure, button: session.texts("common_close")) { dismiss() } } else if film == nil { Spinner().focusable() }
        }
        .page()
        .task { if film == nil, let order = await run.start(), let title = run.title { film = Film(title: title, order: order) } }
        .over($film, closed: { session.changes += 1; if run.failure == nil { dismiss() } }) { PlayerPage(session, $0.title, $0.order, run: run).environment(session) }
        .onDisappear { Task { await run.end() } }
    }
}
