import OfflineCore
import SwiftUI

/// The place a card has in a row, so that the focus can be sent back to it.
struct Spot: Hashable {
    let row: String
    let card: String
    static let waiting = Spot(row: "", card: "")
    /// The retry button of a Home that failed.
    static let again = Spot(row: "", card: "again")
}

struct CardFrame<Inside: View>: View {
    let focused: Bool
    var corner = 10.0
    var grow = 1.08
    var selected = false
    /// What stays in place while the picture grows.
    var from = UnitPoint.center
    var glows = true
    @ViewBuilder let inside: () -> Inside
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: corner.dp)
        inside().background(Tone.panel2.color).clipShape(shape)
            .overlay { shape.inset(by: -4).strokeBorder(focused ? Tone.accent2.color : selected ? Tone.text.color.opacity(0.75) : .clear, lineWidth: 4) }
            .shadow(color: focused && glows ? Tone.accent2.color.opacity(0.35) : .clear, radius: 18.dp).scaleEffect(focused ? grow : 1, anchor: from)
    }
}

struct NoPicture: View {
    var glyph = Glyph.film
    var size = 34.0
    var body: some View {
        LinearGradient(colors: [Tone.panel2.color, Tone.bg.color], startPoint: .top, endPoint: .bottom).overlay { Icon(glyph, size).foregroundStyle(Tone.muted.color) }
    }
}

struct SeenMark: View {
    var body: some View {
        Text("✓").type(10, .heavy, .green).frame(width: 18.dp, height: 18.dp).background(Tone.bg.color.opacity(0.7), in: Circle()).padding(6.dp)
    }
}

/// A poster with its name and a caption below. Only the picture grows in focus.
struct PosterCard: View {
    let name: String
    let picture: String?
    var fallback: String? = nil
    var caption = ""
    /// Leaves the line of the caption free, for the sake of the cards beside this one.
    var roomy = false
    var progress: Double?
    var seen = false
    var glyph = Glyph.film
    /// More lines in place of the one caption.
    var lines: [String]?
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(alignment: .leading, spacing: 6.dp) {
                    CardFrame(focused: focused) {
                        Artwork(path: picture, side: 500, fallback: fallback) { NoPicture(glyph: glyph) }
                            .overlay(alignment: .bottom) { if let progress { ProgressLine(share: progress) } }
                            .overlay(alignment: .topTrailing) { if seen { SeenMark() } }
                            .frame(width: 110.dp, height: 165.dp)
                    }
                    VStack(alignment: .leading, spacing: 1.dp) {
                        Text(name).type(11, .semibold)
                        if let lines { ForEach(Array(lines.enumerated()), id: \.offset) { at, line in Text(line).type(at == 0 ? 10 : 9, .regular, .muted) } } else if roomy || !caption.isEmpty {
                            Text(caption.isEmpty ? " " : caption).type(9.5, .regular, .muted)
                        }
                    }
                    // The name makes room for the picture that grows.
                    .offset(y: focused ? 5.dp : 0).opacity(focused ? 1 : 0.7)
                }
                .lineLimit(1).frame(width: 110.dp, alignment: .leading)
            }
            .accessibilityLabel(([name] + (lines ?? [caption])).filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

/// A picture of an episode or a film from the side.
struct WideCard: View {
    let name: String
    let picture: String?
    var fallback: String? = nil
    var caption = ""
    var roomy = false
    var progress: Double?
    var seen = false
    var selected = false
    var hidden = false
    /// Its own text, so that a long name of the episode gives way to it.
    var rating: String?
    let act: () -> Void
    @Environment(Session.self) private var session

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                let bright = focused || selected
                VStack(alignment: .leading, spacing: 6.dp) {
                    CardFrame(focused: focused, grow: 1.06, selected: selected) {
                        Artwork(path: picture, side: 640, fallback: fallback) { NoPicture(size: 28) }
                            .blur(radius: hidden ? 40 : 0).overlay { if hidden { Tone.bg.color.opacity(0.35) } }
                            .overlay(alignment: .bottom) { if let progress { ProgressLine(share: progress, height: 3) } }
                            .overlay(alignment: .topTrailing) { if seen { SeenMark() } }
                            .frame(width: 190.dp, height: 107.dp)
                    }
                    VStack(alignment: .leading, spacing: 1.dp) {
                        Text(name).type(13, .semibold).opacity(bright ? 1 : 0.75)
                        if roomy || !caption.isEmpty || rating != nil {
                            HStack(spacing: 8.dp) {
                                if roomy || !caption.isEmpty { Text(caption.isEmpty ? " " : caption) }
                                if let rating { Text(rating).fixedSize() }
                            }.type(12.5, .regular, .muted).opacity(bright ? 1 : 0.9)
                        }
                    }
                }
                .lineLimit(1).frame(width: 190.dp, alignment: .leading)
            }
            .accessibilityLabel([name, caption, rating.map { session.texts("episodes_rating", $0.trimmingCharacters(in: ["★", " "])) } ?? ""].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

/// A title in a row under another title. The picture grows from its upper edge, away from the name.
struct RelatedCard: View {
    let card: Card
    var wide = false
    let act: () -> Void
    @Environment(Session.self) private var session

    static func width(_ wide: Bool) -> CGFloat { wide ? 168.dp : 110.dp }
    static func height(_ wide: Bool) -> CGFloat { wide ? 94.5.dp : 165.dp }

    var body: some View {
        let owned = card.inLibrary ? session.texts("detail_in_library") : ""
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(alignment: .leading, spacing: 14.dp) {
                    CardFrame(focused: focused, grow: 1.06, from: .top) {
                        Artwork(path: wide ? card.wide : card.poster, side: 500, fallback: wide ? card.poster : card.wide) {
                            Tone.panel2.color.overlay(alignment: .bottomLeading) { Text(card.name).type(11, .bold).multilineTextAlignment(.leading).padding(8.dp) }
                        }.frame(width: Self.width(wide), height: Self.height(wide))
                    }
                    VStack(alignment: .leading, spacing: 1.dp) {
                        Text(card.name).type(10.5, .semibold).opacity(focused ? 1 : 0.82)
                        if !card.year.isEmpty { Text(card.year).type(9.5, .regular, .muted) }
                        if !owned.isEmpty { Text(owned).type(9.5, .regular, .green) }
                    }.lineLimit(1)
                }.frame(width: Self.width(wide), alignment: .leading)
            }
            .accessibilityLabel([card.name, card.year, owned].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

struct ShowAllCard: View {
    let width: CGFloat
    let height: CGFloat
    var gap = 6.0
    var size = 11.0
    let text: String
    let act: () -> Void

    /// At the end of a row of posters or of wide pictures.
    init(wide: Bool, text: String, act: @escaping () -> Void) { (width, height, size, self.text, self.act) = (wide ? 190.dp : 110.dp, wide ? 107.dp : 165.dp, wide ? 13 : 11, text, act) }
    /// At the end of a row under a title.
    init(related wide: Bool, text: String, act: @escaping () -> Void) { (width, height, gap, size, self.text, self.act) = (RelatedCard.width(wide), RelatedCard.height(wide), 14, 10.5, text, act) }

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(alignment: .leading, spacing: gap.dp) {
                    CardFrame(focused: focused, grow: 1.06, from: .top) { Icon(.showAll, 40).frame(width: width, height: height) }
                    Text(text).type(size, .semibold).lineLimit(1).opacity(focused ? 1 : 0.82)
                }.frame(width: width, alignment: .leading)
            }
            .accessibilityLabel(text)
    }
}

/// Cards side by side. The one in focus stands at the start, as on Android TV.
struct CardRow<Inside: View>: View {
    var edge = Look.sideEdge
    var gap = 14.0
    @ViewBuilder let inside: () -> Inside
    var body: some View {
        ScrollView(.horizontal) { LazyHStack(alignment: .top, spacing: gap.dp) { inside() }.scrollTargetLayout() }
            .scrollIndicators(.hidden).scrollClipDisabled().scrollTargetBehavior(.viewAligned).contentMargins(.horizontal, edge, for: .scrollContent)
            .focusSection()
    }
}

extension View {
    /// Cards leave at the margins of the page; the glow of the focused one may reach above and below its row.
    func cutAtMargins(_ margin: CGFloat) -> some View { mask { Rectangle().padding(.vertical, -30.dp) }.padding(.horizontal, margin) }
}

struct PersonCard: View {
    let person: Extras.Person
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(spacing: 6.dp) {
                    Portrait(person: person, size: 58)
                        .overlay { Circle().inset(by: -4).strokeBorder(focused ? Tone.accent2.color : .clear, lineWidth: 4) }
                        .shadow(color: focused ? Tone.accent2.color.opacity(0.35) : .clear, radius: 18.dp).scaleEffect(focused ? 1.08 : 1, anchor: .top)
                    VStack(spacing: 1.dp) {
                        Text(person.name).type(10.5, .semibold, line: 13).lineLimit(2).opacity(focused ? 1 : 0.82)
                        if !person.under.isEmpty { Text(person.under).type(9.5, .regular, .muted).lineLimit(1) }
                    }.multilineTextAlignment(.center)
                }.frame(width: 82.dp)
            }
            .accessibilityLabel([person.name, person.under].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

struct Portrait: View {
    let person: Extras.Person
    let size: Double
    var body: some View {
        Artwork(path: person.photo, side: 280) { Tone.panel2.color.overlay { Text(person.initials).type(size * 15 / 58, .heavy) } }.frame(width: size.dp, height: size.dp).clipShape(Circle())
    }
}
