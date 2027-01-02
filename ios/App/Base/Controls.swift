import OfflineCore
import OfflinePhone
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

enum LookButtonKind {
    case plain, primary, danger
    /// Without a frame: underlined, only coloured, or grey.
    case link, quiet, muted

    var framed: Bool { self == .plain || self == .danger }
    var bare: Bool { [.link, .quiet, .muted].contains(self) }
}

struct LookButton: View {
    let title: String
    var icon: Icon?
    var kind: LookButtonKind = .plain
    var busy = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 8) {
                if busy {
                    ProgressView().controlSize(.small).tint(foreground)
                } else if let icon {
                    IconView(icon: icon, size: 17, color: foreground)
                }
                Text(title)
                    .font(Look.font(kind == .quiet || kind == .muted ? 13 : 14, kind == .muted ? .medium : .bold,
                                    relativeTo: .callout))
                    .underline(kind == .link, color: foreground)
            }
            .foregroundStyle(foreground)
            .frame(maxWidth: .infinity, minHeight: 44)
            .padding(.horizontal, kind.bare ? 0 : 15)
            .background { background }
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay {
                if kind.framed {
                    RoundedRectangle(cornerRadius: 8).strokeBorder(Shade.line.color, lineWidth: 1)
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .disabled(busy)
    }

    private var foreground: Color {
        switch kind {
        case .link, .quiet: Shade.accent2.color
        case .muted: Shade.muted.color
        case .danger: Shade.red.color
        default: Shade.text.color
        }
    }

    @ViewBuilder private var background: some View {
        switch kind {
        case .primary:
            LinearGradient(colors: [Shade.accent.color, Shade.accent2.color],
                           startPoint: .topLeading, endPoint: .bottomTrailing)
        case .link, .quiet, .muted: Color.clear
        case .danger: Look.errorFill
        default: Shade.panel2.color
        }
    }
}

struct IconButton: View {
    let icon: Icon
    let label: String
    var color: Color = Shade.text.color
    var active = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            IconView(icon: icon, size: 20, color: color)
                .frame(width: 44, height: 44)
                .background(active ? Shade.panel2.color : Color.clear)
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(label)
    }
}

struct LookField<Spot: Hashable>: View {
    let label: String
    @Binding var text: String
    let focus: FocusState<Spot?>.Binding
    let spot: Spot
    var contentType: UITextContentType?
    var keyboard: UIKeyboardType = .default
    var autocapitalization: TextInputAutocapitalization = .sentences
    var autocorrection = true
    var returnKey: SubmitLabel = .next
    var submit: (() -> Void)?

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(Look.font(10, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            TextField("", text: $text)
                .font(Look.font(16))
                .foregroundStyle(Shade.text.color)
                .textContentType(contentType)
                .keyboardType(keyboard)
                // A field that is being typed into keeps the keyboard it was opened with.
                .onChange(of: keyboard) {
                    focus.wrappedValue = nil
                    Task { focus.wrappedValue = spot }
                }
                .textInputAutocapitalization(autocapitalization)
                .autocorrectionDisabled(!autocorrection)
                .submitLabel(returnKey)
                .onSubmit { submit?() }
                .focused(focus, equals: spot)
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(Look.input)
                .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 8)
                        .strokeBorder(focus.wrappedValue == spot ? Shade.accent.color : Shade.line.color)
                }
        }
    }
}

struct LookPasswordField<Spot: Hashable>: View {
    let label: String
    @Binding var text: String
    let focus: FocusState<Spot?>.Binding
    let spot: Spot
    var contentType: UITextContentType?
    var keyboard: UIKeyboardType = .default
    var returnKey: SubmitLabel = .next
    var textSize: CGFloat = 16
    var centered = false
    var tracking: CGFloat = 0
    var labelForToggle: (Bool) -> String
    var submit: (() -> Void)?
    @State private var visible = false

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(Look.font(10, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            HStack(spacing: 0) {
                Group {
                    if visible {
                        TextField("", text: $text)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else {
                        SecureField("", text: $text)
                    }
                }
                .font(Look.font(textSize, textSize >= 24 ? .heavy : .regular,
                                relativeTo: textSize >= 24 ? .title2 : .body))
                .foregroundStyle(Shade.text.color)
                .textContentType(contentType)
                .keyboardType(keyboard)
                .submitLabel(returnKey)
                .onSubmit { submit?() }
                .focused(focus, equals: spot)
                .multilineTextAlignment(centered ? .center : .leading)
                .tracking(tracking)
                .padding(.horizontal, centered ? 42 : 0)
                .padding(.leading, centered ? 0 : 12)
                .frame(minHeight: 44)

                Button {
                    // The other kind of field is a new one, and the keyboard would leave with the old.
                    let typing = focus.wrappedValue == spot
                    visible.toggle()
                    if typing { Task { focus.wrappedValue = spot } }
                } label: {
                    IconView(icon: visible ? .eyeOff : .eye, size: 18, color: Shade.muted.color)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel(labelForToggle(visible))
            }
            .background(Look.input)
            .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(focus.wrappedValue == spot ? Shade.accent.color : Shade.line.color)
            }
        }
    }
}

struct LookCheckbox: View {
    @Binding var isOn: Bool
    let label: String

    var body: some View {
        Button {
            isOn.toggle()
        } label: {
            HStack(spacing: 9) {
                Image(systemName: "checkmark")
                    .font(.system(size: 12, weight: .heavy))
                    .opacity(isOn ? 1 : 0)
                    .frame(width: 19, height: 19)
                    .foregroundStyle(Shade.text.color)
                    .background(isOn ? Shade.accent.color : Look.input)
                    .clipShape(RoundedRectangle(cornerRadius: 4))
                    .overlay {
                        RoundedRectangle(cornerRadius: 4)
                            .strokeBorder(isOn ? Shade.accent.color : Shade.line.color)
                    }
                Text(label)
                    .font(Look.font(13))
                    .foregroundStyle(Shade.text.color)
                    .multilineTextAlignment(.leading)
                Spacer(minLength: 0)
            }
            .frame(minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

struct LookNotice: View {
    enum Kind { case warning, error }
    let text: String
    var kind: Kind = .warning

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            if kind == .warning {
                IconView(icon: .triangleAlert, size: 17, color: Look.warningInk)
            }
            Text(text)
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(kind == .warning ? Look.warningInk : Shade.red.color)
                .frame(maxWidth: .infinity, alignment: .leading)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(11)
        .background(kind == .warning ? Look.warningFill : Look.errorFill)
        .clipShape(RoundedRectangle(cornerRadius: 8))
        .accessibilityElement(children: .combine)
        .announce(text)
        .onAppear {
            if kind == .error { UIAccessibility.post(notification: .announcement, argument: text) }
        }
    }
}

struct LookSpinner: View {
    var body: some View {
        ProgressView().tint(Shade.accent.color).accessibilityHidden(true)
    }
}

struct BrandMark: View {
    var size: CGFloat = 39
    var corner: CGFloat = 11

    var body: some View {
        IconView(icon: .circlePlay, size: size * 22 / 39, color: .white)
            .frame(width: size, height: size)
            .background {
                LinearGradient(colors: [Shade.accent.color, Color(rgb: 0xa83c79)],
                               startPoint: .topLeading, endPoint: .bottomTrailing)
            }
            .clipShape(RoundedRectangle(cornerRadius: corner, style: .continuous))
            .shadow(color: Shade.accent.color.opacity(0.22), radius: 12, y: 8)
            .accessibilityHidden(true)
    }
}

struct BrandHeading: View {
    let texts: Texts
    var size: CGFloat = 39

    var body: some View {
        HStack(spacing: 12) {
            BrandMark(size: size, corner: size == 39 ? 11 : 10)
            VStack(alignment: .leading, spacing: 2) {
                Text(texts("auth_brand_eyebrow"))
                    .font(Look.font(9, .heavy, relativeTo: .caption2))
                    .tracking(1.8)
                    .foregroundStyle(Shade.accent.color)
                brandName
            }
        }
    }

    private var brandName: some View {
        let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? ""
        let parts = name.split(separator: " ", maxSplits: 1).map(String.init)
        return HStack(spacing: 4) {
            Text(verbatim: parts.first ?? name)
                .foregroundStyle(Shade.text.color)
            if parts.count > 1 {
                Text(verbatim: parts[1]).foregroundStyle(Shade.accent.color)
            }
        }
        .font(Look.font(20, .heavy, relativeTo: .title3))
        .lineLimit(1)
        .minimumScaleFactor(0.7)
    }
}

/// The system scrolls only the line of text above the keyboard; this shows the rest of its box.
enum FieldRoom {
    static let below: CGFloat = 18
}

struct FormScreen<Content: View>: View {
    let maxWidth: CGFloat
    let content: Content

    init(maxWidth: CGFloat, @ViewBuilder content: () -> Content) {
        self.maxWidth = maxWidth
        self.content = content()
    }

    var body: some View {
        GeometryReader { geometry in
            let phone = geometry.size.width <= 700 || geometry.size.width <= 980 && geometry.size.height <= 500
            ScrollView {
                content
                    .padding(phone ? 24 : 30)
                    .frame(maxWidth: phone ? .infinity : maxWidth)
                    .panelChrome()
                    .padding(.horizontal, 24)
                    .padding(.top, 24)
                    .padding(.bottom, 24 - FieldRoom.below)
                    .frame(maxWidth: .infinity, minHeight: geometry.size.height - FieldRoom.below, alignment: .center)
            }
            .safeAreaPadding(.bottom, FieldRoom.below)
            .scrollDismissesKeyboard(.interactively)
            .background { Look.pageBackground }
        }
    }
}
