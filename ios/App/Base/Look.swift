import OfflinePhone
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

extension Shade {
    var color: Color { Color(rgb: rawValue) }
}

extension Color {
    init(rgb: UInt32, alpha: Double = 1) {
        self.init(.sRGB,
                  red: Double((rgb >> 16) & 0xff) / 255,
                  green: Double((rgb >> 8) & 0xff) / 255,
                  blue: Double(rgb & 0xff) / 255,
                  opacity: alpha)
    }
}

enum Look {
    static let input = Color(rgb: 0x0d1117)
    static let warningInk = Color(rgb: 0xe7b867)
    static let warningFill = Color(rgb: 0x2a2113)
    static let errorFill = Color(rgb: 0x29191d)
    static let sidebar = Color(rgb: 0x0f131a)
    static let dialog = Color(rgb: 0x141922)

    static func font(_ size: CGFloat, _ weight: Font.Weight = .regular,
                     relativeTo style: Font.TextStyle = .body) -> Font {
        .system(size: UIFontMetrics(forTextStyle: uiStyle(style)).scaledValue(for: size), weight: weight)
    }

    private static func uiStyle(_ style: Font.TextStyle) -> UIFont.TextStyle {
        switch style {
        case .largeTitle: .largeTitle
        case .title: .title1
        case .title2: .title2
        case .title3: .title3
        case .headline: .headline
        case .subheadline: .subheadline
        case .body: .body
        case .callout: .callout
        case .footnote: .footnote
        case .caption: .caption1
        case .caption2: .caption2
        @unknown default: .body
        }
    }

    static var pageBackground: some View {
        ZStack {
            Shade.bg.color
            RadialGradient(colors: [Color(rgb: 0x252031), .clear],
                           center: UnitPoint(x: 0.78, y: -0.08),
                           startRadius: 0, endRadius: 430)
        }
        .ignoresSafeArea()
    }

    static var panel: some View {
        LinearGradient(colors: [Color(rgb: 0x191f2a, alpha: 0.96), Color(rgb: 0x11161e, alpha: 0.96)],
                       startPoint: .topLeading, endPoint: .bottomTrailing)
    }
}

extension View {
    func lookBackground() -> some View {
        background { Look.pageBackground }
    }

    func panelChrome() -> some View {
        background { Look.panel }
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous)
                    .strokeBorder(Shade.line.color, lineWidth: 1)
            }
            .shadow(color: .black.opacity(0.2), radius: 25, y: 16)
    }

    func announce(_ text: String?) -> some View {
        onChange(of: text) { _, next in
            guard let next, !next.isEmpty else { return }
            UIAccessibility.post(notification: .announcement, argument: next)
        }
    }
}

struct PressStyle: ButtonStyle {
    @Environment(\.isEnabled) private var enabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .contentShape(Rectangle())
            .opacity(!enabled ? 0.4 : configuration.isPressed ? 0.72 : 1)
    }
}
