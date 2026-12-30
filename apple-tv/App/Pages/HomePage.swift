import OfflineCore
import SwiftUI

@MainActor private final class PresentStops {
    var spots: Set<Spot> = []
}

struct HomePage: View {
    @Environment(Session.self) private var session
    @Environment(\.entered) private var entered
    @Environment(\.isOnScreen) private var isOnScreen
    @Environment(\.isRailFocused) private var isRailFocused
    @Uncovered private var isUncovered
    @State private var model: HomeModel
    @State private var current: Card?
    @State private var place: String?
    @State private var memory = RowMemory()
    /// The row that had the focus last. Between two rows the focus may be nowhere for a moment.
    @State private var held: String?
    @State private var opened: Opening?
    @State private var owed = true
    @State private var last: Spot?
    @State private var present = PresentStops()
    @State private var reveal: Spot?
    @FocusState private var focus: Spot?
    @Binding private var railLocked: Bool

    let showAll: (HomeModel.Whole) -> Void

    init(_ session: Session, railLocked: Binding<Bool>, showAll: @escaping (HomeModel.Whole) -> Void) {
        self.showAll = showAll
        _railLocked = railLocked
        _model = State(initialValue: HomeModel(session.client, session.account, session.texts))
    }

    private var texts: Texts { session.texts }

    var body: some View {
        ZStack(alignment: .topLeading) {
            Backdrop(path: current?.wide)
            hero.padding(.leading, 32.dp).padding(.top, 48.dp)
            switch model.phase {
            case .failed(let why): Note(text: why, button: texts("home_retry"), place: $focus, appeared: hand) { startOver() }
            case .empty: Note(title: texts("home_empty_title"), text: model.emptyText)
            case .loading:
                // On a clear ground, because rows taller than the screen would push the whole page up.
                Color.clear.overlay(alignment: .topLeading) {
                    VStack(alignment: .leading, spacing: 14.dp) {
                        ForEach(0..<2, id: \.self) { _ in
                            VStack(alignment: .leading, spacing: 9.dp) {
                                Text(" ").type(15, .bold).overlay(alignment: .leading) { Shimmer().frame(width: 120.dp, height: 11.dp) }.padding(.leading, 24.dp)
                                GreyCards()
                            }
                        }
                    }.padding(.top, 270.dp).padding(.leading, Look.sideEdge)
                }.accessibilityHidden(true)
            case .ready: rows
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background {
            if canWait {
                Color.clear.frame(width: 600, height: 300).focusable().focused($focus, equals: .waiting).onAppear { hand() }
            }
        }
        .task { model.load() }
        .onChange(of: session.changes) { if hasFailed, isOnScreen, !isRailFocused { startOver() } else { model.load() } }
        .onChange(of: model.phase, initial: true) { _, now in
            if now == .empty || hasFailed {
                current = nil
                model.describe(nil)
            }
            if case .empty = now { railLocked = false }
            // A refresh that is refused takes the cards away under the focus.
            if hasFailed, isOnScreen, isUncovered, !isRailFocused { (owed, railLocked) = (true, true) } else if hasFailed { railLocked = false }
            hand()
        }
        .onChange(of: owed) { _, now in if now { hand() } }
        .onChange(of: focus) { _, now in
            if now != nil { railLocked = false }
            moved(to: now)
            if now != nil || !isRailFocused { hand() }
        }
        .onChange(of: stops) { before, now in
            changed(from: before, to: now)
            hand()
        }
        .onChange(of: standing) { _, now in if let now { current = now } }
        .onChange(of: entered) { _, now in
            if now == 0 { return }
            if hasFailed { model.startOver() } else { model.load() }
            owed = true
            hand()
        }
        .onChange(of: isUncovered) { _, now in
            if now { lost() }
            hand()
        }
        // After a page over this one closes, the system gives the focus back a moment later, and what was asked for before is lost.
        // Only then does it come from nowhere; a move of the remote always comes from somewhere.
        .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { news in
            let update = news.userInfo?[UIFocusSystem.focusUpdateContextUserInfoKey] as? UIFocusUpdateContext
            if let update, update.previouslyFocusedItem == nil, update.nextFocusedItem != nil, focus == nil, isOnScreen, isUncovered, !isRailFocused { hand() }
        }
        .onChange(of: isRailFocused) { _, now in
            if now {
                // Whoever goes to the rail stays there until a page is chosen.
                (owed, reveal) = (false, nil)
            } else {
                lost()
                hand()
            }
        }
        .onChange(of: isOnScreen) { _, now in
            if now { lost() }
            hand()
        }
        .over($opened, closed: { session.changes += 1 }) { PageOf($0).environment(session) }
    }

    /// What can hold the focus in one row.
    private struct Stops: Equatable {
        let row: String
        let cards: [String]
        let retry: Bool
        /// Whether the row still shows the grey places of its cards, which hold the focus as one.
        let grey: Bool

        func has(_ card: String) -> Bool { card == "retry" ? retry : card.isEmpty ? grey : cards.contains(card) }
    }
    private var stops: [Stops] {
        model.rows.map(rowStops)
    }
    fileprivate static let all = "all"

    private func rowStops(_ row: HomeModel.Row) -> Stops {
        let cards = row.state == .failed ? [] : row.cards.map(\.id) + (model.whole(row) == nil ? [] : [Self.all])
        return Stops(row: row.id, cards: cards, retry: row.state == .failed || row.partial, grey: row.cards.isEmpty && (row.state == .waiting || row.state == .loading))
    }

    /// The card the focus is on, as the last answer has it.
    private var standing: Card? { last.flatMap { at in model.rows.first { $0.id == at.row }?.cards.first { $0.id == at.card } } }

    private var hasFailed: Bool { if case .failed = model.phase { true } else { false } }

    /// The button of a failed page goes away under the focus, and the rail must not get it instead.
    private func startOver() {
        (owed, railLocked) = (true, true)
        model.startOver()
    }

    private var canWait: Bool {
        guard owed else { return false }
        switch model.phase {
        case .loading, .ready, .failed: return true
        case .empty: return false
        }
    }

    private func hand() {
        guard canWait else { return }
        guard focus == .waiting else {
            focus = .waiting
            return
        }
        if hasFailed { focus = .again }
        // The rows of a page that starts over are the old ones.
        guard model.phase == .ready else { return }
        let target = HomeModel.landing(model.rows, left: place, memory: memory) { rowStops($0).cards }
        switch target {
        case .wait(let ask):
            if let ask { model.reached(ask) }
        case .card(let row, let card):
            move(to: Spot(row: row, card: card))
        case .retry(let row):
            move(to: Spot(row: row, card: "retry"))
        }
    }

    private func move(to spot: Spot) {
        if present.spots.contains(spot) {
            reveal = nil
            focus = spot
        } else {
            // A row far from the one on screen does not exist until the page stands at it.
            if place != spot.row { place = spot.row }
            reveal = spot
        }
    }

    private func lost() {
        guard !owed, focus != .again, let last, isOnScreen, isUncovered, !isRailFocused else { return }
        // The cards of a Home that failed are kept, but not shown.
        if hasFailed { (owed, railLocked) = (true, true) } else if !stops.contains(where: { $0.row == last.row && $0.has(last.card) }) { owed = true }
    }

    /// Cards came, went or changed places.
    private func changed(from before: [Stops], to now: [Stops]) {
        for row in now where row.row != focus?.row {
            if let old = before.first(where: { $0.row == row.row })?.cards.first, old != row.cards.first { memory.forget(row.row) }
        }
        lost()
    }

    private func moved(to now: Spot?) {
        guard let now, now != .waiting else {
            if now == nil { lost() }
            return
        }
        if now == .again {
            owed = false
            return
        }
        let row = stops.first { $0.row == now.row }
        if held != now.row {
            let coming = held != nil
            held = now.row
            withAnimation(.easeInOut(duration: 0.28)) { place = now.row }
            model.reached(now.row)
            // Up and Down lead to the card left behind in that row, also where the system chose another one.
            if coming, let kept = memory.card(now.row, of: row?.cards ?? []), kept != now.card {
                owed = true
                hand()
                return
            }
        }
        guard row?.has(now.card) == true else { return }
        last = now
        owed = false
        reveal = nil
        if now.card.isEmpty { return }
        memory.stands(now.row, on: now.card, of: row?.cards ?? [])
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
        } else if model.phase == .loading || model.phase == .ready {
            VStack(alignment: .leading, spacing: 6.dp) {
                Shimmer().frame(width: 120.dp, height: 11.dp)
                // One line, as most titles have.
                Shimmer(corner: 8).frame(width: 360.dp, height: 26.dp).frame(height: 40.5.dp)
                Shimmer().frame(width: 260.dp, height: 11.dp).frame(height: 18.dp)
                VStack(alignment: .leading, spacing: 7.dp) { ForEach([260, 520, 380], id: \.self) { Shimmer().frame(width: $0.dp, height: 11.dp) } }.frame(height: 52.dp, alignment: .top)
            }
            .containerRelativeFrame(.horizontal, alignment: .leading) { width, _ in width * 0.62 }
            .accessibilityHidden(true)
        }
    }

    // The rows

    private var rows: some View {
        ScrollView(.vertical) {
            LazyVStack(alignment: .leading, spacing: 14.dp) {
                ForEach(model.rows) { row in
                    RowView(row: row, model: model, focus: $focus, owed: owed, present: present, reveal: $reveal, showAll: showAll, open: {
                        opened = Opening(way: $0, card: $1, autoplay: row.id == "resume" && !$1.pending && session.preferences.resumePlays)
                    }, appeared: hand)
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

/// Where the cards of a row will stand.
private struct GreyCards: View {
    var body: some View {
        HStack(spacing: 14.dp) { ForEach(0..<6, id: \.self) { _ in Shimmer(corner: 10).frame(width: 110.dp, height: 165.dp) } }.padding(.leading, 24.dp)
    }
}

private struct RowView: View {
    let row: HomeModel.Row
    let model: HomeModel
    @FocusState.Binding var focus: Spot?
    let owed: Bool
    let present: PresentStops
    @Binding var reveal: Spot?
    let showAll: (HomeModel.Whole) -> Void
    let open: (Way, Card) -> Void
    let appeared: () -> Void
    @Environment(Session.self) private var session

    var body: some View {
        VStack(alignment: .leading, spacing: 9.dp) {
            Text(row.title).type(15, .bold).padding(.leading, 24.dp)
            switch row.state {
            case .waiting, .loading:
                if row.cards.isEmpty {
                    GreyCards().accessibilityElement().accessibilityLabel(row.title)
                        .focusable(!owed).focused($focus, equals: Spot(row: row.id, card: ""))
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
            line(roomy)
                .onChange(of: row.cards.first?.id) { _, first in
                    // Another first card means a row arranged anew, and its start is what there is to see.
                    guard let first, focus?.row != row.id || fitsFromStart else { return }
                    withAnimation { reader.scrollTo(first, anchor: .leading) }
                }
                .onChange(of: reveal) { _, now in seek(now, in: reader) }
                .onAppear { seek(reveal, in: reader) }
        }
    }

    private func seek(_ spot: Spot?, in reader: ScrollViewProxy) {
        guard let spot, spot.row == row.id, spot.card != "retry" else { return }
        withAnimation { reader.scrollTo(spot.card, anchor: .center) }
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
                    .reporting(Spot(row: row.id, card: card.id), to: present, appeared: appeared)
            }
            if let whole = model.whole(row) {
                ShowAllCard(wide: row.cards.last.map(row.isWide) ?? false, text: session.texts("detail_row_show_all")) { showAll(whole) }
                    .id(HomePage.all).focused($focus, equals: Spot(row: row.id, card: HomePage.all))
                    .reporting(Spot(row: row.id, card: HomePage.all), to: present, appeared: appeared)
            }
        }
    }

    private func go(_ card: Card) { if let way = card.way { open(way, card) } }

    private func retry(_ text: String) -> some View {
        HStack(spacing: 12.dp) {
            Text(text).type(11, .regular, .muted)
            FocusButton(session.texts("home_retry")) { model.retry(row.id) }
                .focused($focus, equals: Spot(row: row.id, card: "retry"))
                .reporting(Spot(row: row.id, card: "retry"), to: present, appeared: appeared)
        }.padding(.leading, 24.dp)
    }
}

private extension View {
    func reporting(_ spot: Spot, to present: PresentStops, appeared: @escaping () -> Void) -> some View {
        onAppear {
            present.spots.insert(spot)
            appeared()
        }.onDisappear { present.spots.remove(spot) }
    }
}

/// The picture behind the upper part of a page.
struct Backdrop: View {
    let path: String?
    @Environment(Session.self) private var session
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var shown: String?

    var body: some View {
        ZStack {
            if let shown { Artwork(path: shown, side: 1920).id(shown).transition(.opacity) }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.35), value: shown)
        .frame(maxWidth: .infinity).frame(height: 300.dp).clipped()
        .overlay { LinearGradient(stops: [.init(color: Tone.bg.color, location: 0), .init(color: Tone.bg.color.opacity(0.85), location: 0.55), .init(color: Tone.bg.color.opacity(0.25), location: 0.8), .init(color: .clear, location: 1)], startPoint: .leading, endPoint: .trailing) }
        .overlay { LinearGradient(colors: [.clear, Tone.bg.color.opacity(0.7), Tone.bg.color], startPoint: .top, endPoint: .bottom) }
        .task(id: path) {
            guard path != shown else { return }
            if shown == nil || path.map({ Pictures.shared.ready($0, 1920, session.pictures) != nil }) == true {
                shown = path
                return
            }
            do { try await Task.sleep(for: HomeModel.rest) } catch { return }
            shown = path
        }
    }
}

/// A sentence in the middle of a page. A button under it takes the focus, unless the page has a `place` and hands it over by itself.
struct Note: View {
    var title = ""
    let text: String
    var button: String?
    var place: FocusState<Spot?>.Binding?
    var appeared: () -> Void = {}
    var act: () -> Void = {}
    @FocusState private var focus: Bool?
    var body: some View {
        VStack(spacing: 10.dp) {
            if !title.isEmpty { Text(title).type(20, .heavy) }
            Text(text).type(12, .regular, .muted).multilineTextAlignment(.center)
            if let button {
                let shown = FocusButton(button, .primary, act: act).padding(.top, 6.dp)
                if let place { shown.focused(place, equals: .again).onAppear(perform: appeared) } else { shown.focused($focus, equals: true).task { await claim($focus, true) } }
            }
        }.frame(maxWidth: .infinity, maxHeight: .infinity)
    }
}
