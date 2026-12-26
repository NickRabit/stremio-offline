import OfflineCore
import SwiftUI

/// Where the focus stands on a page of cards.
enum GridSpot: Hashable { case button(String), waiting, card(String), retry }

/// The heading and the buttons above the cards.
struct PageHead<Buttons: View>: View {
    var eyebrow = ""
    let title: String
    var under = ""
    @ViewBuilder let buttons: () -> Buttons

    var body: some View {
        VStack(alignment: .leading, spacing: 9.dp) {
            if !eyebrow.isEmpty { Text(eyebrow.uppercased()).type(10, .bold, .accent, tracking: 1.8) }
            if !title.isEmpty { Text(title).type(26, .heavy, tracking: -0.8).lineLimit(2) }
            if !under.isEmpty { Text(under).type(10, .medium, .muted).lineLimit(1).truncationMode(.head) }
            HStack(spacing: 9.dp) { buttons() }
        }
        .frame(maxWidth: .infinity, alignment: .leading).focusSection()
    }
}

/// A page with a heading and cards under it. The focus goes to the cards when they come, unless it is on a button.
struct GridPage<Buttons: View, Empty: View>: View {
    enum Shape { case poster, wide }
    var eyebrow = ""
    let title: String
    var under = ""
    let grid: CardGrid
    var shape = Shape.poster
    var failure = "detail_row_failed"
    /// How far the page itself is, when it reads something before its cards.
    var before: CardGrid.Phase?
    var retry: (() -> Void)?
    /// Whether the page opens on its first button instead of the first card.
    var startsAbove: String?
    @FocusState.Binding var focus: GridSpot?
    var hold: ((Card) -> Void)?
    let open: (Card) -> Void
    @ViewBuilder let buttons: () -> Buttons
    @ViewBuilder let empty: () -> Empty
    @Environment(Session.self) private var session
    @Environment(\.deeper) private var deeper

    private var phase: CardGrid.Phase { before.flatMap { $0 == .ready ? nil : $0 } ?? grid.phase }

    var body: some View {
        VStack(alignment: .leading, spacing: 9.dp) {
            PageHead(eyebrow: eyebrow, title: deeper == nil ? title : "", under: under, buttons: buttons)
            ZStack(alignment: .topLeading) {
                switch phase {
                case .loading: ShimmerCards()
                case .failed: LoadFailed(text: session.texts(failure), focus: $focus) { retry.map { $0() } ?? grid.retry() }
                case .ready: if grid.cards.isEmpty { empty().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading) } else { cards }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .padding(.top, deeper == nil ? Look.topEdge : 0).padding(.horizontal, deeper == nil ? Look.sideEdge : 0)
        .arrives(phase, $focus) { startsAbove.map { .button($0) } ?? grid.cards.first.map { .card($0.id) } }
        .task(id: grid.moreFailed) {
            // The next cards are asked for again by themselves.
            while grid.moreFailed, (try? await Task.sleep(for: .seconds(10))) != nil { grid.more() }
        }
    }

    private var cards: some View {
        let texts = session.texts
        return ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 9.dp) {
                if grid.partial { Text(texts("media_server_personal_partial")).type(11, .regular, .red) }
                LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 18.dp, alignment: .topLeading), count: grid.columns), alignment: .leading, spacing: 18.dp) {
                    ForEach(grid.cards) { card in
                        GridCard(card: card, wide: shape == .wide, hold: hold) { open(card) }.focused($focus, equals: .card(card.id))
                    }
                }
            }
            .padding(.horizontal, 24.dp).padding(.top, 10.dp).padding(.bottom, 40.dp)
        }
        .scrollIndicators(.hidden).scrollClipDisabled().mask { Rectangle().padding(.horizontal, -24.dp) }.focusSection()
        .onChange(of: focus) { _, now in if case .card(let id)? = now { grid.reached(id) } }
        .overlay(alignment: .bottom) {
            if grid.moreFailed {
                Text(texts("detail_row_failed")).type(12).padding(.horizontal, 14.dp).padding(.vertical, 8.dp).background(Tone.bg.color.opacity(0.92), in: RoundedRectangle(cornerRadius: 9.dp)).padding(.bottom, 14.dp)
            }
        }
    }
}

struct GridCard: View {
    let card: Card
    var wide = false
    var hold: ((Card) -> Void)?
    let act: () -> Void

    var body: some View {
        Group {
            if wide { WideCard(name: card.name, picture: card.wide, caption: card.caption, progress: card.progress, act: act) } else {
                PosterCard(name: card.name, picture: card.poster, caption: card.caption, progress: card.progress, seen: card.seen, glyph: card.isFolder ? .folder : .film, act: act)
            }
        }
        .holding(hold.map { hold in { hold(card) } })
    }
}

extension View {
    /// Holds the focus while a page loads and then hands it to what the page opens on.
    func arrives(_ phase: CardGrid.Phase, _ focus: FocusState<GridSpot?>.Binding, to first: @escaping () -> GridSpot?) -> some View { modifier(Arrival(phase: phase, focus: focus, first: first)) }

    /// A long press, where there is something for it.
    @ViewBuilder func holding(_ act: (() -> Void)?) -> some View {
        if let act { highPriorityGesture(LongPressGesture(minimumDuration: 0.5).onEnded { _ in act() }) } else { self }
    }
}

/// Sends the focus to something that may only just be coming on screen.
@MainActor func claim<Place: Hashable>(_ focus: FocusState<Place?>.Binding, _ spot: Place) async {
    for _ in 0..<20 where !Task.isCancelled {
        focus.wrappedValue = spot
        try? await Task.sleep(for: .milliseconds(40))
        if focus.wrappedValue == spot { return }
    }
}

private struct Arrival: ViewModifier {
    let phase: CardGrid.Phase
    let focus: FocusState<GridSpot?>.Binding
    let first: () -> GridSpot?
    @State private var last: GridSpot?
    /// Entered, and nothing in the page has the focus yet.
    @State private var arriving = false
    @State private var asking: Task<Void, Never>?
    @Environment(\.entered) private var entered

    func body(content: Content) -> some View {
        content
            .background {
                // Stays until the focus is elsewhere, or the system would send it to the rail.
                if phase == .loading || focus.wrappedValue == .waiting { Color.clear.frame(width: 600, height: 300).focusable().focused(focus, equals: .waiting) }
            }
            .onChange(of: focus.wrappedValue) { _, now in if let now, now != .waiting { last = now } }
            .onChange(of: entered, initial: true) { _, now in
                arriving = now > 0
                if now > 0 { go(phase == .loading ? .waiting : phase == .failed ? .retry : last ?? first()) }
            }
            .onChange(of: phase) { _, now in
                if now != .loading, arriving || [.waiting, .retry].contains(focus.wrappedValue) { go(now == .failed ? .retry : first()) }
            }
    }

    /// Only what is on screen can take the focus, so a page that has just come asks a few times.
    private func go(_ spot: GridSpot?) {
        asking?.cancel()
        guard let spot else { return }
        asking = Task {
            await claim(focus, spot)
            if !Task.isCancelled, spot != .waiting { arriving = false }
        }
    }
}

/// Places of the cards that are on their way.
struct ShimmerCards: View {
    var body: some View {
        HStack(spacing: 18.dp) { ForEach(0..<6, id: \.self) { _ in Shimmer(corner: 10).frame(width: 110.dp, height: 165.dp) } }
            .padding(.leading, 24.dp).padding(.top, 10.dp)
    }
}

/// What stands there when nothing came. It asks again by itself once the server answers.
struct LoadFailed: View {
    let text: String
    @FocusState.Binding var focus: GridSpot?
    let retry: () -> Void
    @Environment(Session.self) private var session

    var body: some View {
        VStack(spacing: 11.dp) {
            Text(text).type(12, .regular, .muted)
            FocusButton(session.texts("tv_try_again"), .primary) { focus = .waiting; retry() }.focused($focus, equals: .retry)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task {
            var away = false, wait = 5
            while (try? await Task.sleep(for: .seconds(wait))) != nil {
                if (try? await session.client.status()) == nil { away = true } else if away { return retry() }
                wait = min(60, wait * 2)
            }
        }
    }
}

/// A library as a wide tile with its picture on the left.
struct LibraryTile: View {
    let card: Card
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                let shape = RoundedRectangle(cornerRadius: 11.dp)
                HStack(spacing: 0) {
                    Artwork(path: card.poster, side: 500) {
                        LinearGradient(colors: [Tone.panel2.color, Tone.bg.color], startPoint: .top, endPoint: .bottom).overlay { Icon(.folder, 46).foregroundStyle(Tone.muted.color) }
                    }
                    .frame(width: 132.dp)
                    .overlay(alignment: .topTrailing) {
                        if let count = card.count {
                            Text(String(count)).type(10, .heavy).padding(.horizontal, 9.dp).padding(.vertical, 4.dp).background(Tone.bg.color.opacity(0.86), in: Capsule()).padding(9.dp)
                        }
                    }
                    VStack(alignment: .leading, spacing: 8.dp) {
                        Text(card.name).type(16, .bold).lineLimit(3)
                        if !card.caption.isEmpty { Text(card.caption).type(11, .regular, .muted).lineLimit(3) }
                    }
                    .multilineTextAlignment(.leading).padding(16.dp).frame(maxWidth: .infinity, alignment: .leading)
                }
                .frame(height: 164.dp).background(focused ? Tone.panel2.color : Tone.panel.color).clipShape(shape)
                .overlay { shape.strokeBorder(focused ? Tone.accent2.color : Tone.line.color, lineWidth: focused ? 4 : 2) }
                .shadow(color: focused ? Tone.accent2.color.opacity(0.3) : .clear, radius: 16.dp).scaleEffect(focused ? 1.03 : 1)
            }
            .accessibilityLabel([card.name, card.caption].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}
