import OfflineCore
import SwiftUI

/// Continue watching and Favourites.
struct FeedPage: View {
    @Environment(Session.self) private var session
    @State private var model: FeedModel
    @State private var opened: Opening?
    @State private var seen = false
    @FocusState private var focus: GridSpot?
    @Environment(\.entered) private var entered

    init(_ session: Session, _ feed: FeedModel.Feed) { _model = State(initialValue: FeedModel(session.client, feed, session.texts)) }

    var body: some View {
        let texts = session.texts, isResume = model.feed == .resume
        GridPage(eyebrow: texts(isResume ? "nav_resume" : "nav_favorites"), title: model.title, grid: model.grid, shape: isResume ? .wide : .poster, focus: $focus) { card in
            Task {
                if let way = await model.destination(for: card) {
                    opened = Opening(way: way, card: card, autoplay: isResume && !card.pending && session.preferences.resumePlays)
                }
            }
        } buttons: {
            ForEach(FeedModel.Filter.allCases, id: \.self) { one in
                FocusButton(model.label(one), one == model.filter ? .primary : .normal) { model.choose(one) }.focused($focus, equals: .button(one.rawValue))
            }
        } empty: {
            VStack(alignment: .leading, spacing: 6.dp) {
                if model.grid.partial { Text(texts("media_server_personal_partial")).type(11, .regular, .red) }
                if !model.emptyTitle.isEmpty { Text(model.emptyTitle).type(18, .heavy) }
                Text(model.emptyText).type(12, .regular, .muted)
            }
        }
        .task { model.load() }
        .onChange(of: entered, initial: true) { _, now in
            guard now > 0 else { return }
            if seen { model.grid.refresh() } else { seen = true }
        }
        .onChange(of: session.changes) { model.grid.refresh() }
        .onChange(of: model.grid.isEmpty) { _, now in if now, focus == .waiting || focus == nil { Task { focus = .button(model.filter.rawValue) } } }
        .onChange(of: model.grid.cards.map(\.id)) { _, ids in
            guard case .card(let id)? = focus, !ids.contains(id) else { return }
            if let first = ids.first {
                Task { await claim($focus, .card(first)) }
            } else {
                focus = .button(model.filter.rawValue)
            }
        }
        .over($opened, closed: { session.changes += 1 }) { PageOf($0).environment(session) }
    }
}

struct ListsPage: View {
    @Environment(Session.self) private var session
    @State private var model: ListsModel
    @State private var levels: [Opening] = []
    @State private var steps = 0
    @State private var seen = false
    @FocusState private var focus: GridSpot?
    @Environment(\.entered) private var entered

    init(_ session: Session) { _model = State(initialValue: ListsModel(session.client, session.texts)) }

    var body: some View {
        let texts = session.texts
        ZStack(alignment: .topLeading) {
            VStack(alignment: .leading, spacing: 9.dp) {
                PageHead(eyebrow: texts("nav_lists"), title: texts("nav_lists")) { EmptyView() }
                switch model.phase {
                case .loading: ShimmerCards()
                case .failed: LoadFailed(text: texts("detail_row_failed"), focus: $focus) { Task { await model.load() } }
                case .ready:
                    if model.own.isEmpty, model.shared.isEmpty {
                        Text(texts(model.stored ? "lists_empty" : "lists_unavailable")).type(12, .regular, .muted).frame(maxWidth: .infinity, maxHeight: .infinity)
                    } else {
                        ScrollView(.vertical) {
                            VStack(alignment: .leading, spacing: 10.dp) {
                                row(texts("lists_own"), model.own)
                                row(texts("lists_shared"), model.shared)
                            }.padding(.top, 8.dp).padding(.bottom, 40.dp)
                        }.scrollIndicators(.hidden).scrollClipDisabled()
                    }
                }
                Spacer(minLength: 0)
            }.shown(levels.isEmpty)
            ForEach(levels) { level in
                let top = level.id == levels.last?.id
                PageOf(level)
                    .environment(\.deeper) { _ in }
                    .environment(\.entered, top && entered > 0 ? entered + steps : 0)
                    .environment(\.revisited, entered)
                    .environment(\.isTopLevel, top)
                    .environment(\.popLevel) { if !levels.isEmpty { levels.removeLast(); steps += 1 } }
                    .shown(top)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .padding(.top, Look.topEdge).padding(.horizontal, Look.sideEdge)
        .task { await model.load() }
        .onChange(of: session.changes) { Task { await model.load() } }
        .onChange(of: entered, initial: true) { _, now in
            guard now > 0 else { return }
            if seen {
                if levels.isEmpty { Task { await model.load() } }
            } else {
                seen = true
            }
        }
        .environment(\.entered, levels.isEmpty && entered > 0 ? entered + steps : 0)
        .arrives(model.phase, $focus) { (model.own + model.shared).first.map { .card($0.id) } }
        .onChange(of: (model.own + model.shared).map(\.id)) { _, ids in
            guard levels.isEmpty, case .card(let id)? = focus, !ids.contains(id) else { return }
            if let first = ids.first {
                Task { await claim($focus, .card(first)) }
            } else {
                focus = .waiting
            }
        }
        .onBack(perform: levels.isEmpty ? nil : { levels.removeLast(); steps += 1 })
    }

    @ViewBuilder private func row(_ title: String, _ cards: [Card]) -> some View {
        if !cards.isEmpty {
            Text(title).type(15, .bold).padding(.leading, 24.dp)
            CardRow(edge: 24.dp, gap: 18) {
                ForEach(cards) { card in
                    GridCard(card: card) { if let way = card.way { levels.append(Opening(way: way, card: card)); steps += 1 } }.focused($focus, equals: .card(card.id))
                }
            }
        }
    }
}

/// The titles of one list.
struct ListPage: View {
    @Environment(Session.self) private var session
    @State private var model: ListModel
    @State private var opened: Opening?
    @State private var seen = false
    @FocusState private var focus: GridSpot?
    @Environment(\.dismiss) private var dismiss
    @Environment(\.deeper) private var deeper
    @Environment(\.revisited) private var revisited
    @Environment(\.isTopLevel) private var isTopLevel
    @Environment(\.popLevel) private var popLevel

    init(_ session: Session, _ id: String, _ name: String) { _model = State(initialValue: ListModel(session.client, id, name: name, session.texts)) }

    var body: some View {
        let texts = session.texts, count = model.count.map { texts.count("lists_count", $0) } ?? ""
        GridPage(title: model.name, under: model.linked ? "\(count) · \(texts("lists_linked"))" : count, grid: model.grid, startsAbove: "pin", keepsTitle: true, focus: $focus) { card in
            if let way = card.way { opened = Opening(way: way, card: card) }
        } buttons: {
            FocusButton(texts(model.pinned ? "lists_unpin" : "lists_pin")) { Task { await model.togglePin(); session.changes += 1 } }.focused($focus, equals: .button("pin"))
            if let failure = model.failure { Text(failure).type(11, .regular, .red) }
        } empty: { Text(texts("lists_empty_list")).type(12, .regular, .muted).frame(maxWidth: .infinity, maxHeight: .infinity) }
        .covering(deeper == nil)
        .task { model.load() }
        .onChange(of: revisited, initial: true) { _, now in
            guard now > 0, isTopLevel else { return }
            if seen { model.grid.refresh() } else { seen = true }
        }
        .onChange(of: model.grid.isEmpty) { _, now in if now, focus == .waiting { focus = .button("pin") } }
        .onAppear { Task { focus = .waiting } }
        .onChange(of: model.grid.gone) { _, gone in
            guard gone else { return }
            if let popLevel { popLevel() } else { dismiss() }
        }
        .over($opened, closed: { model.grid.refresh() }) { PageOf($0).environment(session).environment(\.deeper, nil) }
    }
}
