import OfflineCore
import SwiftUI
import UIKit

/// Where the focus stands on a page of cards.
enum GridSpot: Hashable { case button(String), waiting, card(String), retry, more, moreRetry }

extension EnvironmentValues {
    /// Changes when the rail enters the section again, without the Library's own level changes.
    @Entry var revisited = 0
    /// Whether this level is the one currently shown in its section.
    @Entry var isTopLevel = true
    /// Whether the section, or the level of it, is the one beside the rail.
    @Entry var isOnScreen = true
    /// Whether the rail currently holds the focus.
    @Entry var isRailFocused = false
    /// Closes the level that is embedded in its section.
    @Entry var popLevel: (() -> Void)?
}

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

struct EmptyCatalogue: View {
    let text: String
    var offers = true
    @FocusState.Binding var focus: GridSpot?
    @Environment(Session.self) private var session
    @Environment(\.openCatalogue) private var openCatalogue

    var body: some View {
        VStack(alignment: .leading, spacing: 10.dp) {
            Text(text).type(12, .regular, .muted)
            if offers, let openCatalogue {
                FocusButton(session.texts("nav_catalog"), .primary, act: openCatalogue)
                    .focused($focus, equals: .button("open-catalogue"))
                    .accessibilityLabel(session.texts("nav_catalog"))
            }
        }
        .focusSection()
    }
}

private final class GridPaging {
    var landing: Card.ID?
    var running = false
    var turn = 0
    var task: Task<Void, Never>?

    func cancel() {
        turn += 1
        task?.cancel()
        task = nil
        running = false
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
    /// Said when a disk is away and the library or folder has nothing to show.
    var unreachable = ""
    /// How far the page itself is, when it reads something before its cards.
    var before: CardGrid.Phase?
    var retry: (() -> Void)?
    /// Whether the page opens on its first button instead of the first card.
    var startsAbove: String?
    /// Keeps the page's own heading while it sits under the section's outer padding.
    var keepsTitle = false
    /// Whether the channel keys move within the grid.
    var pageKeys = true
    @FocusState.Binding var focus: GridSpot?
    var hold: ((Card) -> Void)?
    let open: (Card) -> Void
    @ViewBuilder let buttons: () -> Buttons
    @ViewBuilder let empty: () -> Empty
    @Environment(Session.self) private var session
    @Environment(\.deeper) private var deeper
    @Environment(\.isOnScreen) private var isOnScreen
    @Environment(\.isRailFocused) private var isRailFocused
    @Environment(\.isTopLevel) private var isTopLevel
    @Uncovered private var isUncovered
    @Environment(\.scenePhase) private var scene
    @State private var outage = ServerReturn()
    @State private var paging = GridPaging()
    @State private var lastFocus: GridSpot?

    private var phase: CardGrid.Phase {
        if let before, before != .ready { return before }
        if grid.phase == .ready, !unreachable.isEmpty, grid.unreachable, grid.cards.isEmpty { return .failed }
        return grid.phase
    }
    private var failureText: String {
        if !unreachable.isEmpty, grid.unreachable { return unreachable }
        if failure == "media_server_error", grid.unanswered { return "media_server_offline" }
        return failure
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 9.dp) {
            PageHead(eyebrow: eyebrow, title: deeper == nil || keepsTitle ? title : "", under: under, buttons: buttons)
            ZStack(alignment: .topLeading) {
                switch phase {
                case .loading: ShimmerCards()
                case .failed:
                    LoadFailed(text: session.texts(failureText), outage: outage, focus: $focus) { retry.map { $0() } ?? grid.retry() }
                case .ready:
                    if grid.cards.isEmpty, !(grid.loadMoreCard && grid.hasMore) {
                        empty().frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
                    } else {
                        cards
                    }
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .padding(.top, deeper == nil ? Look.topEdge : 0).padding(.horizontal, deeper == nil ? Look.sideEdge : 0)
        .arrives(phase, $focus) { startsAbove.map { .button($0) } ?? grid.cards.first.map { .card($0.id) } }
        .keepsPlace(grid.cards.map(\.id), $focus)
        .onChange(of: focus, initial: true) { _, now in
            if let now, now != .waiting, now != .retry { lastFocus = now }
            if paging.running {
                if case .card(let id)? = now, id == paging.landing {
                } else if now != nil {
                    paging.cancel()
                }
            }
            if case .card(let id)? = now { grid.reached(id) }
        }
        .onChange(of: phase) { _, now in if now == .ready { outage.read() } }
        .onChange(of: isRailFocused) { _, now in if now { paging.cancel() } }
        .onChange(of: isTopLevel) { _, now in if !now { paging.cancel() } }
        .onChange(of: isOnScreen) { _, now in if !now { paging.cancel() } }
        .onDisappear { paging.cancel() }
        .onChange(of: grid.cards.map(\.id)) { _, now in
            guard isOnScreen, !now.isEmpty, lastFocus == .button("open-catalogue"),
                  focus == nil || focus == .button("open-catalogue") else { return }
            Task { await claim($focus, .card(now[0])) }
        }
        .task(id: grid.moreFailed && !grid.loadMoreCard && isOnScreen && isUncovered && scene == .active) {
            // The next cards are asked for again by themselves while somebody looks at them.
            guard isOnScreen, isUncovered, scene == .active, !grid.loadMoreCard else { return }
            while grid.moreFailed, (try? await Task.sleep(for: .seconds(10))) != nil { grid.more() }
        }
    }

    private var cards: some View {
        let texts = session.texts
        return VStack(alignment: .leading, spacing: 0) {
            if grid.loadMoreCard, grid.staleCursor || grid.moreFailed {
                HStack(spacing: 11.dp) {
                    Text(texts("media_server_error")).type(11, .regular, .red).lineLimit(1)
                    Spacer()
                    FocusButton(texts("tv_try_again")) {
                        if grid.staleCursor {
                            focus = .waiting
                            grid.retry()
                        } else {
                            focus = .more
                            grid.retryMore()
                        }
                    }.focused($focus, equals: .moreRetry)
                }
                .padding(.horizontal, 24.dp).padding(.top, 10.dp).focusSection()
            }
            ScrollViewReader { reader in
                ScrollView(.vertical) {
                    VStack(alignment: .leading, spacing: 9.dp) {
                        if grid.partial { Text(texts("media_server_personal_partial")).type(11, .regular, .red) }
                        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 18.dp, alignment: .topLeading), count: grid.columns), alignment: .leading, spacing: 18.dp) {
                            ForEach(grid.cards) { card in
                                GridCard(card: card, wide: shape == .wide, hold: hold) { open(card) }.focused($focus, equals: .card(card.id))
                            }
                        }
                        if grid.loadMoreCard, grid.hasMore {
                            FocusButton(texts("media_server_load_more"), busy: grid.loadingMore) { grid.more() }
                                .focused($focus, equals: .more)
                        }
                    }
                    .padding(.horizontal, 24.dp).padding(.top, 10.dp).padding(.bottom, 40.dp)
                }
                .scrollIndicators(.hidden).scrollClipDisabled().mask { Rectangle().padding(.horizontal, -24.dp) }.focusSection()
                .background { PageKeyCapture { page($0, in: reader) } }
            }
        }
        .overlay(alignment: .bottom) {
            if !grid.loadMoreCard, grid.moreFailed {
                Text(texts("detail_row_failed")).type(12).padding(.horizontal, 14.dp).padding(.vertical, 8.dp).background(Tone.bg.color.opacity(0.92), in: RoundedRectangle(cornerRadius: 9.dp)).padding(.bottom, 14.dp)
            }
        }
        .onChange(of: grid.hasMore) { was, now in
            guard was, !now, focus == .more else { return }
            if let last = grid.cards.last {
                Task { await claim($focus, .card(last.id)) }
            } else {
                focus = .waiting
            }
        }
    }

    private func page(_ direction: CardGrid.PageDirection, in reader: ScrollViewProxy) {
        guard pageKeys, isOnScreen, isUncovered, isTopLevel, !isRailFocused, phase == .ready else { return }
        let cards = grid.cards.map(\.id)
        if paging.running {
            guard let target = CardGrid.pageTarget(cards, columns: grid.columns, from: paging.landing, direction: direction) else { return }
            return land(on: target, in: reader)
        }
        switch focus {
        case .button?:
            guard direction == .down, let first = cards.first else { return }
            land(on: first, in: reader)
        case .card(let from)?:
            guard let target = CardGrid.pageTarget(cards, columns: grid.columns, from: from, direction: direction) else { return }
            land(on: target, in: reader)
        default:
            return
        }
    }

    private func land(on target: Card.ID, in reader: ScrollViewProxy) {
        paging.task?.cancel()
        paging.turn += 1
        let turn = paging.turn, grid = grid
        paging.landing = target
        paging.running = true
        reader.scrollTo(target, anchor: .center)
        paging.task = Task {
            let landed = await claim($focus, .card(target))
            guard !Task.isCancelled, paging.turn == turn else { return }
            if landed { grid.reached(target) }
            paging.running = false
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
            if wide { WideCard(name: card.name, picture: card.wide, fallback: card.poster, caption: card.caption, progress: card.progress, act: act) } else {
                PosterCard(name: card.name, picture: card.poster, fallback: card.wide, caption: card.caption, progress: card.progress, seen: card.seen, glyph: card.isFolder ? .folder : .film, act: act)
            }
        }
        .holding(hold.map { hold in { hold(card) } })
    }
}

extension View {
    /// Holds the focus while a page loads and then hands it to what the page opens on.
    func arrives(_ phase: CardGrid.Phase, _ focus: FocusState<GridSpot?>.Binding, to first: @escaping () -> GridSpot?) -> some View { modifier(Arrival(phase: phase, focus: focus, first: first)) }

    /// Hands the focus on when the card that has it goes away.
    func keepsPlace(_ ids: [Card.ID], _ focus: FocusState<GridSpot?>.Binding, empty: GridSpot = .waiting) -> some View {
        onChange(of: ids) { before, now in
            guard case .card(let id)? = focus.wrappedValue, !now.contains(id) else { return }
            let spot = standIn(for: id, before, now).map(GridSpot.card) ?? empty
            Task { await claim(focus, spot) }
        }
    }

    /// Rows that scroll away go behind what stands above and below them; the glow at the sides stays.
    func cutAbove() -> some View { mask { Rectangle().padding(.horizontal, -24.dp).padding(.vertical, -4.dp) } }

    /// A long press, where there is something for it.
    @ViewBuilder func holding(_ act: (() -> Void)?) -> some View {
        if let act { highPriorityGesture(LongPressGesture(minimumDuration: 0.5).onEnded { _ in act() }) } else { self }
    }
}

/// Sends the focus to something that may only just be coming on screen.
@MainActor @discardableResult func claim<Place: Hashable>(_ focus: FocusState<Place?>.Binding, _ spot: Place) async -> Bool {
    for _ in 0..<20 where !Task.isCancelled {
        focus.wrappedValue = spot
        try? await Task.sleep(for: .milliseconds(40))
        if !Task.isCancelled, focus.wrappedValue == spot { return true }
    }
    return false
}

private final class PageKeyRecognizer: UIGestureRecognizer {
    var pressed: (CardGrid.PageDirection) -> Void = { _ in }

    init() {
        super.init(target: nil, action: nil)
        (cancelsTouchesInView, delaysTouchesBegan, delaysTouchesEnded) = (false, false, false)
        allowedPressTypes = [UIPress.PressType.pageUp, .pageDown].map { NSNumber(value: $0.rawValue) }
    }

    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent) {
        for press in presses {
            if press.type == .pageUp { pressed(.up) }
            if press.type == .pageDown { pressed(.down) }
        }
        state = .failed
    }
}

private final class PageKeyView: UIView {
    let recognizer = PageKeyRecognizer()
    private weak var attached: UIWindow?

    override init(frame: CGRect) {
        super.init(frame: frame)
        isUserInteractionEnabled = false
    }

    required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        attached?.removeGestureRecognizer(recognizer)
        attached = nil
        if let window {
            window.addGestureRecognizer(recognizer)
            attached = window
        }
    }

    deinit { attached?.removeGestureRecognizer(recognizer) }
}

private struct PageKeyCapture: UIViewRepresentable {
    let pressed: (CardGrid.PageDirection) -> Void

    func makeUIView(context: Context) -> PageKeyView {
        let view = PageKeyView()
        view.recognizer.pressed = pressed
        return view
    }

    func updateUIView(_ view: PageKeyView, context: Context) { view.recognizer.pressed = pressed }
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
            .onChange(of: focus.wrappedValue) { before, now in
                if let now, now != .waiting, now != .retry { last = now }
                // Left for the rail while the cards were still coming.
                if before == .waiting, now == nil, phase == .loading { asking?.cancel(); arriving = false }
            }
            .onChange(of: entered, initial: true) { _, now in
                arriving = now > 0
                if now > 0 { go(phase == .loading ? .waiting : phase == .failed ? .retry : last ?? first()) }
            }
            .onChange(of: phase) { _, now in
                // The button goes when a page is asked for again by itself, and the focus would go to the rail.
                if now == .loading, focus.wrappedValue == .retry { go(.waiting) }
                if now != .loading, arriving || [.waiting, .retry].contains(focus.wrappedValue) { go(now == .failed ? .retry : first()) }
            }
    }

    /// Only what is on screen can take the focus, so a page that has just come asks a few times.
    private func go(_ spot: GridSpot?) {
        asking?.cancel()
        guard let spot else { return }
        asking = Task {
            await claim(focus, spot)
            // What had the focus before may be gone by now.
            if !Task.isCancelled, focus.wrappedValue == nil, spot != .waiting, let other = first(), other != spot { await claim(focus, other) }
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
    /// Kept by the page, which says when it was read.
    let outage: ServerReturn
    @FocusState.Binding var focus: GridSpot?
    let retry: () -> Void
    @Environment(Session.self) private var session

    var body: some View {
        VStack(spacing: 11.dp) {
            Text(text).type(12, .regular, .muted)
            FocusButton(session.texts("tv_try_again"), .primary) { focus = .waiting; retry() }.focused($focus, equals: .retry)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task { if await session.serverReturns(outage) { retry() } }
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
                    LibraryTileArt(card: card).frame(width: 132.dp)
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

private struct LibraryTileArt: View {
    let card: Card

    var body: some View {
        ZStack {
            LinearGradient(colors: [Tone.panel2.color, Tone.bg.color], startPoint: .top, endPoint: .bottom)
                .overlay { Icon(.folder, 46).foregroundStyle(Tone.muted.color) }
            if let picture = card.poster {
                Artwork(path: picture, side: 500)
            }
            if card.posters.count >= 2 {
                PosterMosaic(posters: card.posters)
            } else if let picture = card.posters.first {
                Artwork(path: picture, side: 500)
            }
            if let mosaic = card.mosaic {
                Artwork(path: mosaic, side: 500)
            }
        }
    }
}

private struct MosaicSlot {
    let x: Double, y: Double, width: Double, height: Double, tilt: Double
}

private struct PosterMosaic: View {
    let posters: [String]
    private static let slots = [
        MosaicSlot(x: 0, y: 0, width: 0.70, height: 1, tilt: 0),
        MosaicSlot(x: 0.26, y: 0.02, width: 0.55, height: 0.54, tilt: -3),
        MosaicSlot(x: 0.61, y: 0.08, width: 0.42, height: 0.43, tilt: 4),
        MosaicSlot(x: 0.28, y: 0.54, width: 0.43, height: 0.42, tilt: 2),
        MosaicSlot(x: 0.49, y: 0.47, width: 0.55, height: 0.51, tilt: -3),
    ]

    var body: some View {
        GeometryReader { room in
            ZStack(alignment: .topLeading) {
                ForEach(Array(posters.prefix(Self.slots.count).enumerated()), id: \.offset) { index, picture in
                    let slot = Self.slots[index], shape = RoundedRectangle(cornerRadius: 4.dp)
                    Artwork(path: picture, side: 500)
                        .frame(width: room.size.width * CGFloat(slot.width), height: room.size.height * CGFloat(slot.height))
                        .clipShape(RoundedRectangle(cornerRadius: index == 0 ? 0 : 4.dp))
                        .overlay {
                            if index > 0 { shape.strokeBorder(Tone.line.color, lineWidth: 1.5) }
                        }
                        .rotationEffect(.degrees(slot.tilt))
                        .offset(x: room.size.width * CGFloat(slot.x), y: room.size.height * CGFloat(slot.y))
                        .shadow(color: index > 0 ? .black.opacity(0.25) : .clear, radius: 6.dp)
                }
            }
        }
        .clipped()
        .accessibilityHidden(true)
    }
}
