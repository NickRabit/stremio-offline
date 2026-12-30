import OfflineCore
import SwiftUI
import UIKit

/// Draws a button by whether it has the focus.
struct FocusStyle<Drawn: View>: ButtonStyle {
    @ViewBuilder let draw: (_ label: ButtonStyleConfiguration.Label, _ focused: Bool) -> Drawn
    func makeBody(configuration: Configuration) -> some View { Inside(label: configuration.label, draw: draw) }

    private struct Inside: View {
        let label: ButtonStyleConfiguration.Label
        let draw: (ButtonStyleConfiguration.Label, Bool) -> Drawn
        @Environment(\.isFocused) private var focused
        var body: some View { draw(label, focused).animation(.easeOut(duration: 0.15), value: focused) }
    }
}

extension View {
    /// Draws the button this is applied to by its focus.
    func drawn<Drawn: View>(@ViewBuilder _ draw: @escaping (ButtonStyleConfiguration.Label, Bool) -> Drawn) -> some View {
        buttonStyle(FocusStyle(draw: draw)).focusEffectDisabled()
    }
}

struct FocusButton: View {
    enum Kind { case normal, primary }
    let text: String
    var kind = Kind.normal
    var busy = false
    var height = 36.0
    let act: () -> Void
    @Environment(\.isEnabled) private var enabled

    init(_ text: String, _ kind: Kind = .normal, busy: Bool = false, height: Double = 36, act: @escaping () -> Void) { (self.text, self.kind, self.busy, self.height, self.act) = (text, kind, busy, height, act) }

    var body: some View {
        Button(action: act) {
            HStack(spacing: 8.dp) {
                if busy { Spinner(size: 14) }
                Text(text).lineLimit(1)
            }
        }
        .drawn { label, focused in
            label.font(.system(size: 12.5.dp, weight: .bold))
                .foregroundStyle(focused ? .white : kind == .primary ? Tone.accent2.color : Tone.text.color)
                .padding(.horizontal, 16.dp).frame(height: height.dp)
                .background { ButtonBack(focused: focused, primary: kind == .primary) }
                .scaleEffect(focused ? 1.06 : 1).glow(focused)
        }
        .opacity(enabled ? 1 : 0.45)
    }
}

struct ButtonBack: View {
    let focused: Bool
    let primary: Bool
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8.dp)
        if focused { shape.fill(Look.accent) } else {
            shape.fill(primary ? Tone.accent.color.opacity(0.15) : Tone.panel2.color).overlay { shape.strokeBorder(primary ? Tone.accent.color.opacity(0.44) : Tone.line.color, lineWidth: 2) }
        }
    }
}

struct Spinner: View {
    var size = 46.0
    @State private var turning = false
    var body: some View {
        Circle().trim(from: 0, to: 0.78).stroke(Tone.accent.color, style: StrokeStyle(lineWidth: max(1.5, size / 11.5).dp, lineCap: .round))
            .frame(width: size.dp, height: size.dp).rotationEffect(.degrees(turning ? 360 : 0))
            .onAppear { withAnimation(.linear(duration: 0.9).repeatForever(autoreverses: false)) { turning = true } }
    }
}

/// A grey place that breathes while something loads.
struct Shimmer: View {
    var corner = 4.0
    @State private var bright = false
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        RoundedRectangle(cornerRadius: corner.dp).fill(Tone.panel2.color).opacity(reduceMotion ? 0.55 : bright ? 0.75 : 0.35)
            .onAppear { if !reduceMotion { breathe() } }
            .onChange(of: reduceMotion) { _, now in
                if now {
                    withAnimation(nil) { bright = false }
                } else {
                    breathe()
                }
            }
    }

    private func breathe() { withAnimation(.easeInOut(duration: 0.9).repeatForever()) { bright = true } }
}

struct ProgressLine: View {
    let share: Double
    var height = 3.5
    var body: some View {
        GeometryReader { room in
            ZStack(alignment: .leading) {
                Capsule().fill(Tone.line.color)
                Capsule().fill(Tone.accent.color).frame(width: room.size.width * min(1, max(0, share)))
            }
        }.frame(height: height.dp)
    }
}

/// A field that opens the keyboard of the television on a press and looks like ours.
struct Field: View {
    let label: String
    @Binding var text: String
    var secret = false
    var address = false
    var done: () -> Void = {}

    var body: some View {
        VStack(alignment: .leading, spacing: 4.dp) {
            Text(label.uppercased()).type(8.5, .heavy, .muted, tracking: 0.8)
            Button {
                Keyboard.open(label: label, text: text, secret: secret, address: address) { text = $0; done() }
            } label: {
                Text(secret ? String(repeating: "•", count: text.count) : text.isEmpty ? " " : text).lineLimit(1).truncationMode(.head).frame(maxWidth: .infinity, alignment: .leading)
            }
            .drawn { label, focused in
                let shape = RoundedRectangle(cornerRadius: 8.dp)
                label.type(13).padding(.horizontal, 12.dp).frame(height: 38.dp).background(Tone.bg.color, in: shape)
                    .overlay { shape.strokeBorder(focused ? Tone.accent2.color : Tone.line.color, lineWidth: focused ? 4 : 2) }
            }
            .accessibilityLabel(label).accessibilityValue(secret ? "" : text)
        }
    }
}

/// The full-screen keyboard of the system. It belongs to a text field, which exists only while somebody types:
/// one kept in the page would stand in the way of the focus.
@MainActor private final class Keyboard: NSObject, UITextFieldDelegate {
    private static var current: Keyboard?
    private let field = UITextField()
    private let typed: (String) -> Void

    private init(_ typed: @escaping (String) -> Void) { self.typed = typed }

    static func open(label: String, text: String, secret: Bool, address: Bool, typed: @escaping (String) -> Void) {
        #if DEBUG
        // The simulator cannot press the letters, so a walk through the pages says beforehand what is typed.
        if let given = ProcessInfo.processInfo.environment["ATV_TYPED"] { return typed(given) }
        #endif
        guard current == nil, let window = UIApplication.shared.connectedScenes.compactMap({ ($0 as? UIWindowScene)?.keyWindow }).first else { return }
        let made = Keyboard(typed), field = made.field
        (field.frame, field.alpha, field.delegate, field.text) = (CGRect(x: 0, y: 0, width: 1, height: 1), 0.01, made, text)
        (field.placeholder, field.isSecureTextEntry, field.returnKeyType) = (label, secret, .done)
        (field.autocapitalizationType, field.autocorrectionType, field.keyboardType) = (.none, .no, address ? .URL : .default)
        window.addSubview(field)
        if field.becomeFirstResponder() { current = made } else { field.removeFromSuperview() }
    }

    func textFieldDidEndEditing(_ field: UITextField) {
        typed(field.text ?? "")
        field.removeFromSuperview()
        Self.current = nil
    }
    func textFieldShouldReturn(_ field: UITextField) -> Bool { field.resignFirstResponder(); return true }
}

/// A short line over the bottom of the page.
struct Hint: View {
    let text: String
    init(_ text: String) { self.text = text }
    var body: some View {
        HStack(spacing: 7.dp) {
            Circle().fill(Tone.green.color).frame(width: 5.dp, height: 5.dp)
            Text(text).type(11, .semibold)
        }
        .padding(.horizontal, 15.dp).padding(.vertical, 9.dp).background(Tone.panel2.color, in: Capsule()).overlay { Capsule().strokeBorder(Tone.line.color, lineWidth: 2) }.padding(.bottom, 40.dp)
    }
}

/// A panel over the right side of the page. Back closes it and the focus returns where it was.
struct SidePanel<Inside: View>: View {
    let title: String
    @ViewBuilder let inside: () -> Inside

    var body: some View {
        ZStack(alignment: .trailing) {
            Color.black.opacity(0.45)
            VStack(alignment: .leading, spacing: 12.dp) {
                Text(title).type(20, .heavy)
                inside()
            }
            .padding(.horizontal, 24.dp).padding(.top, 27.dp)
            .frame(width: 360.dp, alignment: .topLeading).frame(maxHeight: .infinity, alignment: .topLeading)
            .background(Look.panel, in: UnevenRoundedRectangle(topLeadingRadius: 14.dp, bottomLeadingRadius: 14.dp))
        }
        .ignoresSafeArea()
    }
}

struct PanelOption<Leading: View>: View {
    let text: String
    var under = ""
    var selected = false
    var tone: Tone?
    var mark: (text: String, tone: Tone)?
    let act: () -> Void
    @ViewBuilder var leading: () -> Leading

    var body: some View {
        Button(action: act) {
            HStack(spacing: 10.dp) {
                leading()
                VStack(alignment: .leading, spacing: 2.dp) {
                    Text(text).type(13, .semibold, tone ?? .text)
                    if !under.isEmpty { Text(under).type(11, .regular, .muted) }
                }
                Spacer(minLength: 0)
                if let mark { Text(mark.text).type(10, .semibold, mark.tone) }
                if selected { Text("✓").type(13, .bold, .accent2) }
            }.multilineTextAlignment(.leading)
        }
        .drawn { label, focused in PanelRow(focused: focused, selected: selected) { label } }
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

extension PanelOption where Leading == EmptyView {
    init(_ text: String, under: String = "", selected: Bool = false, tone: Tone? = nil, mark: (text: String, tone: Tone)? = nil, act: @escaping () -> Void) {
        self.init(text: text, under: under, selected: selected, tone: tone, mark: mark, act: act) { EmptyView() }
    }
}

struct PanelRow<Inside: View>: View {
    let focused: Bool
    let selected: Bool
    @ViewBuilder let inside: () -> Inside
    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 8.dp)
        inside().padding(.horizontal, 12.dp).padding(.vertical, 10.dp).frame(maxWidth: .infinity, alignment: .leading)
            .background(focused || selected ? Tone.panel2.color : .clear, in: shape)
            .overlay { if focused { shape.strokeBorder(Tone.accent2.color, lineWidth: 3) } }
    }
}

extension View {
    /// Back on the remote, and Escape on a keyboard, which would otherwise close a whole cover past `onExitCommand`.
    func onBack(perform act: (() -> Void)?) -> some View { modifier(HearsBack(act: act)) }

    func over<Item: Identifiable, Page: View>(_ item: Binding<Item?>, clear: Bool = false, closed: (() -> Void)? = nil, @ViewBuilder page: @escaping (Item) -> Page) -> some View {
        fullScreenCover(item: item, onDismiss: closed) { one in page(one).modifier(Covers()).presentationBackground(clear ? AnyShapeStyle(.clear) : AnyShapeStyle(Tone.bg.color)) }
            .transaction(value: item.wrappedValue?.id) { $0.disablesAnimations = true }
            .modifier(Clears { item.wrappedValue = nil })
    }

    func panel<Inside: View>(_ open: Binding<Bool>, closed: (() -> Void)? = nil, @ViewBuilder inside: @escaping () -> Inside) -> some View {
        fullScreenCover(isPresented: open, onDismiss: closed) { inside().modifier(Covers()).presentationBackground(.clear) }.transaction(value: open.wrappedValue) { $0.disablesAnimations = true }
            .modifier(Clears { open.wrappedValue = false })
    }
}

/// What lies over the pages, for those who have to act on all of it.
@MainActor enum Curtain {
    /// Nothing lies over the pages.
    static var isOpen: Bool { Layers.shared.top == 0 }
    /// Takes every page and panel over the rail and its sections away.
    static func clear() { Layers.shared.clears += 1 }
    /// Says something at the top of the screen, over whatever is there.
    static func say(_ text: String, for seconds: Double = 4) {
        let mine = Layers.Said(text: text)
        Layers.shared.said = mine
        Task {
            try? await Task.sleep(for: .seconds(seconds))
            if Layers.shared.said == mine { Layers.shared.said = nil }
        }
    }
}

private struct Clears: ViewModifier {
    let act: () -> Void
    @Environment(\.layer) private var layer
    func body(content: Content) -> some View { content.onChange(of: Layers.shared.clears) { if layer == 0 { act() } } }
}

/// Shows what `Curtain` says, on the topmost layer only.
struct Announces: ViewModifier {
    @Environment(\.layer) private var layer
    func body(content: Content) -> some View {
        content.overlay(alignment: .top) {
            if Layers.shared.top == layer, let said = Layers.shared.said { Hint(said.text).padding(.top, 32.dp).allowsHitTesting(false) }
        }
    }
}

/// Who hears Back. The system asks the outermost view first, which then has to leave it to a page inside it.
@MainActor @Observable private final class Layers {
    static let shared = Layers()
    /// What lies over the pages now.
    var open: [UUID: Int] = [:]
    var top: Int { open.values.max() ?? 0 }
    var clears = 0
    struct Said: Equatable { let id = UUID(), text: String }
    var said: Said?
    /// Those who would hear it, by their place: everything around them and themselves at the end.
    @ObservationIgnored var listening: [UUID: (place: [UUID], act: () -> Void)] = [:]
    /// When Escape was last heard. The system may report the same press as the remote's Back too.
    @ObservationIgnored private var escaped = Date.distantPast

    func hear(inside id: UUID, escape: Bool) -> Bool {
        guard escape || Date().timeIntervalSince(escaped) > 0.4 else { return true }
        guard let one = listening.values.filter({ $0.place.contains(id) }).max(by: { $0.place.count < $1.place.count }) else { return false }
        if escape { escaped = Date() }
        one.act()
        return true
    }
}

private extension EnvironmentValues {
    @Entry var layer = 0
    @Entry var around: [UUID] = []
}

/// Whether no page and no panel lies over the view.
@MainActor @propertyWrapper struct Uncovered: DynamicProperty {
    @Environment(\.layer) private var layer
    var wrappedValue: Bool { Layers.shared.top == layer }
}

private struct Covers: ViewModifier {
    @Environment(\.layer) private var layer
    @State private var id = UUID()
    func body(content: Content) -> some View {
        content.modifier(Announces()).environment(\.layer, layer + 1).onAppear { Layers.shared.open[id] = layer + 1 }.onDisappear { Layers.shared.open[id] = nil }
    }
}

private struct HearsBack: ViewModifier {
    let act: (() -> Void)?
    @Environment(\.layer) private var layer
    @Environment(\.around) private var around
    @Environment(\.isEnabled) private var enabled
    @State private var id = UUID()

    func body(content: Content) -> some View {
        // Only what lies on top: a page under a cover would take it from the cover.
        let act = Layers.shared.top == layer && enabled ? act : nil
        let _ = listen(act)
        content.environment(\.around, around + [id])
            .onExitCommand(perform: act.map { _ in { _ = Layers.shared.hear(inside: id, escape: false) } })
            .onKeyPress(.escape) { Layers.shared.hear(inside: id, escape: true) ? .handled : .ignored }
            .onAppear { listen(act) }.onDisappear { listen(nil) }
    }

    private func listen(_ act: (() -> Void)?) { Layers.shared.listening[id] = act.map { (around + [id], $0) } }
}
