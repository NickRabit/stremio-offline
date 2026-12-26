import OfflineCore
import SwiftUI

/// The place a card has in a row, so that the focus can be sent back to it.
struct Spot: Hashable {
    let row: String
    let card: String
}

struct CardFrame<Inside: View>: View {
    let focused: Bool
    var corner = 10.0
    var grow = 1.08
    var selected = false
    @ViewBuilder let inside: () -> Inside
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: corner.dp)
        inside().background(Tone.panel2.color).clipShape(shape)
            .overlay { shape.inset(by: -4).strokeBorder(focused ? Tone.accent2.color : selected ? Tone.text.color.opacity(0.75) : .clear, lineWidth: 4) }
            .shadow(color: focused ? Tone.accent2.color.opacity(0.35) : .clear, radius: 18.dp).scaleEffect(focused ? grow : 1)
    }
}

struct NoPicture: View {
    var glyph = Glyph.film
    var body: some View {
        LinearGradient(colors: [Tone.panel2.color, Tone.panel.color], startPoint: .topLeading, endPoint: .bottomTrailing).overlay { Icon(glyph, 34).foregroundStyle(Tone.muted.color.opacity(0.5)) }
    }
}

struct SeenMark: View {
    var body: some View {
        Text("✓").font(.system(size: 11.dp, weight: .heavy)).foregroundStyle(Tone.bg.color).frame(width: 18.dp, height: 18.dp).background(Tone.green.color, in: Circle()).padding(6.dp)
    }
}

/// A poster with its name and a caption below.
struct PosterCard: View {
    let name: String
    let picture: String?
    var caption = ""
    var progress: Double?
    var seen = false
    var glyph = Glyph.film
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(alignment: .leading, spacing: 5.dp) {
                    CardFrame(focused: focused) {
                        Artwork(path: picture, side: 500) { NoPicture(glyph: glyph) }
                            .overlay(alignment: .bottom) { if let progress { ProgressLine(share: progress) } }
                            .overlay(alignment: .topTrailing) { if seen { SeenMark() } }
                            .frame(width: 110.dp, height: 165.dp)
                    }
                    Text(name).type(11, .semibold).padding(.top, focused ? 7.dp : 0)
                    Text(caption.isEmpty ? " " : caption).type(9.5, .regular, .muted)
                }
                .lineLimit(1).frame(width: 110.dp, alignment: .leading).opacity(focused ? 1 : 0.7)
            }
            .accessibilityLabel([name, caption].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

/// A picture of an episode or a film from the side.
struct WideCard: View {
    let name: String
    let picture: String?
    var caption = ""
    var progress: Double?
    var seen = false
    var selected = false
    var hidden = false
    var dimmed = true
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(alignment: .leading, spacing: 5.dp) {
                    CardFrame(focused: focused, grow: 1.06, selected: selected) {
                        Artwork(path: picture, side: 640) { NoPicture() }
                            .blur(radius: hidden ? 40 : 0).overlay { if hidden { Tone.bg.color.opacity(0.35) } }
                            .overlay(alignment: .bottom) { if let progress { ProgressLine(share: progress, height: 3) } }
                            .overlay(alignment: .topTrailing) { if seen { SeenMark() } }
                            .frame(width: 190.dp, height: 107.dp)
                    }
                    Text(name).type(13, .semibold).padding(.top, focused ? 4.dp : 0)
                    Text(caption.isEmpty ? " " : caption).type(12.5, .regular, .muted)
                }
                .lineLimit(1).frame(width: 190.dp, alignment: .leading).opacity(focused || !dimmed ? 1 : 0.7)
            }
            .accessibilityLabel([name, caption].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

struct ShowAllCard: View {
    var wide = false
    let text: String
    let act: () -> Void
    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                CardFrame(focused: focused, grow: wide ? 1.06 : 1.08) {
                    VStack(spacing: 8.dp) {
                        Icon(.showAll, 22)
                        Text(text).type(12, .bold)
                    }.frame(width: wide ? 190.dp : 110.dp, height: wide ? 107.dp : 165.dp)
                }.opacity(focused ? 1 : 0.7)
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
