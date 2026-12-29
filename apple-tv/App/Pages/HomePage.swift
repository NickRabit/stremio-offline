import OfflineCore
import SwiftUI

struct HomePage: View {
    @Environment(Session.self) private var session
    @State private var model: HomeModel
    @State private var current: Card?
    @State private var place: String?
    @State private var memory = RowMemory()
    /// The row that had the focus last. Between two rows the focus may be nowhere for a moment.
    @State private var held: String?
    @State private var opened: Opening?
    @State private var arrived = false
    @FocusState private var focus: Spot?
    @Environment(\.entered) private var entered

    let showAll: (HomeModel.Whole) -> Void

    init(_ session: Session, showAll: @escaping (HomeModel.Whole) -> Void) { self.showAll = showAll; _model = State(initialValue: HomeModel(session.client, session.account, session.texts)) }

    private var texts: Texts { session.texts }

    var body: some View {
        ZStack(alignment: .topLeading) {
            Backdrop(path: current?.wide)
            hero.padding(.leading, 32.dp).padding(.top, 48.dp)
            switch model.phase {
            case .failed(let why): Note(text: why, button: texts("home_retry")) { model.load() }
            case .empty: Note(title: texts("home_empty_title"), text: model.emptyText)
            case .loading:
                VStack(alignment: .leading, spacing: 18.dp) {
                    ForEach(0..<3, id: \.self) { _ in HStack(spacing: 18.dp) { ForEach(0..<6, id: \.self) { _ in Shimmer(corner: 10).frame(width: 110.dp, height: 165.dp) } } }
                }.padding(.top, 270.dp).padding(.leading, Look.sideEdge)
            case .ready: rows
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .task { model.load() }
        .onChange(of: session.changes) { model.load() }
        .onChange(of: model.rows.first?.cards.first?.id) { _, first in
            // The app opens on the first card, not on the rail.
            if !arrived, let row = model.rows.first, let first { (arrived, focus) = (true, Spot(row: row.id, card: first)) }
        }
        .onChange(of: focus) { _, now in moved(to: now) }
        .onChange(of: stops) { before, now in changed(from: before, to: now) }
        .onChange(of: entered) { _, now in
            if now == 0 { return }
            // The rail came back to a page read before.
            if arrived { model.load() }
            if let spot = left(in: stops) { Task { await claim($focus, spot) } }
        }
        .over($opened, closed: { session.changes += 1 }) { PageOf($0).environment(session) }
    }

    /// What can hold the focus in one row.
    private struct Stops: Equatable { let row: String; let cards: [String] }
    private var stops: [Stops] {
        model.rows.map { Stops(row: $0.id, cards: $0.cards.isEmpty ? [$0.state == .failed || $0.partial ? "retry" : ""] : $0.cards.map(\.id) + (model.whole($0) == nil ? [] : [Self.all])) }
    }
    fileprivate static let all = "all"

    /// Where the focus belongs in the row it was left in, or in the first row once that one is gone.
    private func left(in stops: [Stops]) -> Spot? {
        guard let row = stops.first(where: { $0.row == place }) ?? stops.first, let card = memory.card(row.row, of: row.cards) else { return nil }
        return Spot(row: row.row, card: card)
    }

    /// Cards came, went or changed places.
    private func changed(from before: [Stops], to now: [Stops]) {
        for row in now where row.row != focus?.row {
            if let old = before.first(where: { $0.row == row.row })?.cards.first, old != row.cards.first { memory.forget(row.row) }
        }
        // What held the focus is gone, or was only holding the place of the first card.
        guard let at = focus, now.first(where: { $0.row == at.row })?.cards.contains(at.card) != true,
              at.card != "retry" || model.rows.first(where: { $0.id == at.row })?.partial != true, let spot = left(in: now) else { return }
        Task { await claim($focus, spot) }
    }

    private func moved(to now: Spot?) {
        guard let now else { return }
        let cards = stops.first { $0.row == now.row }?.cards ?? []
        if held != now.row {
            let coming = held != nil
            held = now.row
            withAnimation(.easeInOut(duration: 0.28)) { place = now.row }
            model.reached(now.row)
            // Up and Down lead to the card left behind in that row, also where the system chose another one.
            if coming, let kept = memory.card(now.row, of: cards), kept != now.card {
                Task { await claim($focus, Spot(row: now.row, card: kept)) }
                return
            }
        }
        memory.stands(now.row, on: now.card, of: cards)
        if let card = model.rows.first(where: { $0.id == now.row })?.cards.first(where: { $0.id == now.card }) {
            current = card
            model.describe(card)
        }
    }

    // The description of the card in focus

    @ViewBuilder private var hero: some View {
        if let current {
            let row = model.rows.first { $0.id == focus?.row ?? place }?.title ?? "", size = current.name.count <= 28 ? 34.0 : current.name.count <= 44 ? 30 : 26
            VStack(alignment: .leading, spacing: 6.dp) {
                Text(row.uppercased()).type(9, .bold, .accent, tracking: 1.6)
                Text(current.name).type(size, .heavy, tracking: -1, line: size + 2).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                Text(model.facts(current)).type(11.5, .medium, .muted).lineLimit(1).frame(height: 18.dp)
                if model.aboutLoading {
                    VStack(alignment: .leading, spacing: 7.dp) { ForEach([260, 520, 380], id: \.self) { Shimmer().frame(width: $0.dp, height: 11.dp) } }.frame(height: 52.dp, alignment: .top)
                } else {
                    Text(model.description(current)).type(12, .regular, .text, line: 16).lineLimit(3).frame(height: 52.dp, alignment: .top)
                }
                if let share = current.progress, share > 0 {
                    HStack(spacing: 9.dp) {
                        ProgressLine(share: share, height: 3).frame(width: 140.dp)
                        Text(texts("tv_detail_watched", Int((share * 100).rounded()))).type(10, .regular, .muted)
                    }
                }
            }
            .containerRelativeFrame(.horizontal, alignment: .leading) { width, _ in width * 0.62 }
            .id(current.id).transition(.opacity)
        }
    }

    // The rows

    private var rows: some View {
        ScrollView(.vertical) {
            LazyVStack(alignment: .leading, spacing: 14.dp) {
                ForEach(model.rows) { row in
                    RowView(row: row, model: model, focus: $focus, showAll: showAll) { opened = Opening(way: $0, card: $1, autoplay: row.id == "resume" && !$1.pending && session.preferences.resumePlays) }
                        .opacity(above(row) ? 0.55 : 1).id(row.id)
                }
            }
            .scrollTargetLayout().padding(.bottom, 200.dp)
        }
        .scrollIndicators(.hidden).scrollTargetBehavior(.viewAligned).scrollPosition(id: $place, anchor: .top)
        // Room for the glow of the row in focus.
        .scrollClipDisabled().mask { Rectangle().padding(.top, -12.dp) }
        .padding(.top, 270.dp)
    }

    private func above(_ row: HomeModel.Row) -> Bool {
        guard let place, let mine = model.rows.firstIndex(where: { $0.id == row.id }), let now = model.rows.firstIndex(where: { $0.id == place }) else { return false }
        return mine < now
    }
}

private struct RowView: View {
    let row: HomeModel.Row
    let model: HomeModel
    @FocusState.Binding var focus: Spot?
    let showAll: (HomeModel.Whole) -> Void
    let open: (Way, Card) -> Void
    @Environment(Session.self) private var session

    var body: some View {
        VStack(alignment: .leading, spacing: 9.dp) {
            Text(row.title).type(15, .bold).padding(.leading, 24.dp)
            switch row.state {
            case .waiting, .loading:
                if row.cards.isEmpty {
                    HStack(spacing: 18.dp) { ForEach(0..<6, id: \.self) { _ in Shimmer(corner: 10).frame(width: 110.dp, height: 165.dp) } }.padding(.leading, 24.dp)
                        // The focus may wait here; the first card takes it over.
                        .focusable().focused($focus, equals: Spot(row: row.id, card: ""))
                } else { cards }
            case .failed: retry(session.texts("home_row_failed"))
            case .ready:
                if row.partial { retry(session.texts("home_partial")) }
                if !row.cards.isEmpty { cards }
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .cutAtMargins(Look.sideEdge)
    }

    private var cards: some View {
        let roomy = row.cards.contains { !$0.caption.isEmpty }
        return ScrollViewReader { reader in
            line(roomy).onChange(of: row.cards.first?.id) { _, first in
                // Another first card means a row arranged anew, and its start is what there is to see.
                guard let first, focus?.row != row.id || fitsFromStart else { return }
                withAnimation { reader.scrollTo(first, anchor: .leading) }
            }
        }
    }

    /// Whether the card in focus is on screen when the row stands at its start.
    private var fitsFromStart: Bool {
        guard let at = row.cards.firstIndex(where: { $0.id == focus?.card }) else { return false }
        let end = row.cards.prefix(at + 1).reduce(24.0) { $0 + (row.isWide($1) ? 190 : 110) + 14 } - 14
        return end.dp <= 1920 - 60.dp - 2 * Look.sideEdge
    }

    private func line(_ roomy: Bool) -> some View {
        CardRow(edge: 24.dp) {
            ForEach(row.cards) { card in
                Group {
                    if row.isWide(card) {
                        WideCard(name: card.name, picture: card.wide, fallback: card.poster, caption: card.caption, roomy: roomy, progress: card.progress) { go(card) }
                    } else {
                        PosterCard(name: card.name, picture: card.poster, fallback: card.wide, caption: card.caption, roomy: roomy, progress: card.progress) { go(card) }
                    }
                }.focused($focus, equals: Spot(row: row.id, card: card.id))
            }
            if let whole = model.whole(row) { ShowAllCard(wide: row.cards.last.map(row.isWide) ?? false, text: session.texts("detail_row_show_all")) { showAll(whole) }.focused($focus, equals: Spot(row: row.id, card: HomePage.all)) }
        }
    }

    private func go(_ card: Card) { if let way = card.way { open(way, card) } }

    private func retry(_ text: String) -> some View {
        HStack(spacing: 12.dp) {
            Text(text).type(11, .regular, .muted)
            FocusButton(session.texts("home_retry")) { model.retry(row.id) }.focused($focus, equals: Spot(row: row.id, card: "retry"))
        }.padding(.leading, 24.dp)
    }
}

/// The picture behind the upper part of a page.
struct Backdrop: View {
    let path: String?
    var body: some View {
        ZStack {
            if let path { Artwork(path: path, side: 1920).id(path).transition(.opacity) }
        }
        .animation(.easeInOut(duration: 0.35), value: path)
        .frame(maxWidth: .infinity).frame(height: 300.dp).clipped()
        .overlay { LinearGradient(stops: [.init(color: Tone.bg.color, location: 0), .init(color: Tone.bg.color.opacity(0.85), location: 0.55), .init(color: Tone.bg.color.opacity(0.25), location: 0.8), .init(color: .clear, location: 1)], startPoint: .leading, endPoint: .trailing) }
        .overlay { LinearGradient(colors: [.clear, Tone.bg.color.opacity(0.7), Tone.bg.color], startPoint: .top, endPoint: .bottom) }
    }
}

/// A sentence in the middle of a page. A button under it takes the focus.
struct Note: View {
    var title = ""
    let text: String
    var button: String?
    var act: () -> Void = {}
    @FocusState private var focus: Bool?
    var body: some View {
        VStack(spacing: 10.dp) {
            if !title.isEmpty { Text(title).type(20, .heavy) }
            Text(text).type(12, .regular, .muted).multilineTextAlignment(.center)
            if let button { FocusButton(button, .primary, act: act).focused($focus, equals: true).padding(.top, 6.dp).task { await claim($focus, true) } }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
