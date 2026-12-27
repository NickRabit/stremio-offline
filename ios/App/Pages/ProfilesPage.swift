import OfflineCore
import OfflinePhone
import SwiftUI

struct ProfilesPage: View {
    @Bindable var model: ProfilesModel
    let texts: Texts
    let fullPage: Bool
    var preselect: String?
    var closed: (() -> Void)?
    var signOut: (() -> Void)?
    var signOutDevice: (() -> Void)?
    var addAccount: (() -> Void)?
    private enum Spot: Hashable { case pin, password, code }
    @FocusState private var focus: Spot?
    @State private var recovery = false
    /// The keyboard leaves too little for the face above the field.
    @State private var cramped = false
    @State private var bodyHeight: CGFloat = 0
    @State private var sentCode = ""
    @State private var opened = false

    var body: some View {
        GeometryReader { geometry in
            let compact = geometry.size.width <= 700 || geometry.size.width <= 980 && geometry.size.height <= 500
            let fill = compact
            ZStack {
                if fullPage {
                    Look.pageBackground
                } else {
                    Color(rgb: 0x030507, alpha: 0.95).ignoresSafeArea()
                }
                if fill { Look.panel.ignoresSafeArea() }
                card(radius: fill ? 0 : fullPage ? 14 : 16, fill: fill)
                    .frame(maxWidth: fill ? .infinity : fullPage ? 600 : 440)
                    .frame(maxHeight: fill ? .infinity : geometry.size.height - (fullPage ? 48 : 0))
                    .padding(fill ? 0 : fullPage ? 24 : 0)
                    .frame(maxWidth: .infinity, maxHeight: .infinity,
                           alignment: compact && !fullPage ? .bottom : .center)
            }
        }
        .task {
            guard !opened else { return }
            opened = true
            if model.isLoading { await model.load() }
            if let preselect, let chosen = model.profiles.first(where: { $0.id == preselect && !$0.isCurrent }) {
                model.choose(chosen)
            }
        }
        .onChange(of: model.step) { _, step in
            switch step {
            case .pin: focus = .pin
            case .password: focus = .password
            case .code: focus = .code
            default: focus = nil
            }
        }
        .onChange(of: model.code) { _, _ in updateCode() }
    }

    private var removing: Bool {
        switch model.step {
        case .pin(_, let removing), .password(_, _, _, let removing): removing
        default: false
        }
    }

    private var choosing: Bool {
        if case .choose = model.step { true } else { false }
    }

    private func card(radius: CGFloat, fill: Bool) -> some View {
        VStack(spacing: 0) {
            header
                .padding(.horizontal, fill ? 17 : 22)
                .padding(.top, 22)
                .padding(.bottom, choosing ? 24 : 12)
            ScrollView {
                bodyContent
                    .padding(.horizontal, fill ? 17 : 22)
                    .padding(.bottom, choosing ? 28 : 16)
                    .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { bodyHeight = $0 }
            }
            .scrollBounceBehavior(.basedOnSize)
            .safeAreaPadding(.bottom, cramped ? FieldRoom.below : 0)
            .frame(maxHeight: fill ? .infinity : bodyHeight)
            .scrollDismissesKeyboard(.interactively)
            .onGeometryChange(for: Bool.self) { $0.size.height < 250 } action: { cramped = $0 }
            footer
                .padding(.horizontal, fill ? 17 : 22)
                .padding(.top, 14)
                .padding(.bottom, 22)
                .background(Color(rgb: 0x121721, alpha: 0.96), ignoresSafeAreaEdges: [.bottom, .horizontal])
                .overlay(alignment: .top) {
                    Shade.line.color.frame(height: 1).ignoresSafeArea(edges: .horizontal)
                }
        }
        .modifier(CardEdge(radius: radius, whole: fill))
    }

    private var header: some View {
        HStack(spacing: 8) {
            if model.step.profile != nil {
                IconButton(icon: .chevronLeft, label: texts("profiles_back"),
                           action: { _ = model.back() })
                    .disabled(!model.canSend)
            }
            Text(model.title)
                .font(Look.font(18, .bold, relativeTo: .title3))
                .foregroundStyle(Shade.text.color)
                .lineLimit(1)
            Spacer(minLength: 0)
            if !fullPage, let closed {
                IconButton(icon: .x, label: texts("common_close"), action: closed)
                    .disabled(!model.canSend)
            }
        }
    }

    @ViewBuilder private var bodyContent: some View {
        switch model.step {
        case .choose:
            choose
        case .busy:
            HStack {
                Spacer()
                LookSpinner()
                Spacer()
            }
            .padding(.vertical, 40)
        case .confirm(let profile):
            Text(texts("profiles_remove_confirm", profile.name))
                .font(Look.font(13))
                .foregroundStyle(Shade.muted.color)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, 4)
        case .pin(let profile, _):
            pin(profile)
        case .password(let profile, _, _, _):
            unlock(profile, mode: .password)
        case .code(let profile):
            unlock(profile, mode: .code)
        }
    }

    @ViewBuilder private var choose: some View {
        if model.isLoading {
            HStack {
                Spacer()
                LookSpinner()
                Spacer()
            }
            .padding(.vertical, 40)
        } else {
            VStack(spacing: 8) {
                if model.profiles.isEmpty, model.failure == nil {
                    Text(texts("profiles_empty"))
                        .font(Look.font(13))
                        .foregroundStyle(Shade.muted.color)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                ForEach(model.profiles) { profile in
                    if profile.isCurrent {
                        current(profile)
                    } else {
                        HStack(spacing: 8) {
                            profileButton(profile)
                            if model.canRemove {
                                IconButton(icon: .trash2, label: texts("profiles_remove_from", profile.name),
                                           color: Shade.muted.color,
                                           action: { model.remove(profile) })
                                    .disabled(!model.canSend)
                            }
                        }
                    }
                }
                if fullPage, model.canAdd, let addAccount {
                    LookButton(title: texts("profiles_add_account"), icon: .plus, kind: .quiet,
                               action: addAccount)
                        .overlay {
                            RoundedRectangle(cornerRadius: 8)
                                .strokeBorder(Shade.line.color, style: StrokeStyle(lineWidth: 1, dash: [4]))
                        }
                        .disabled(!model.canSend)
                }
                if !fullPage, model.canSignOut, let signOut,
                   model.profiles.contains(where: { !$0.isCurrent }) {
                    LookButton(title: texts("app_sign_out"), kind: .muted, action: signOut)
                        .disabled(!model.canSend)
                }
                if let error = model.error { LookNotice(text: error, kind: .error) }
                if model.failure != nil {
                    LookButton(title: texts("common_retry"), action: { Task { await model.load() } })
                }
            }
            .frame(maxWidth: .infinity)
            .frame(maxWidth: .infinity)
        }
    }

    private func current(_ profile: Profile) -> some View {
        HStack(spacing: 14) {
            Face(name: profile.name, avatar: profile.avatar, client: model.client, size: 42)
            Text(profile.name)
                .font(Look.font(15, .bold))
                .foregroundStyle(Shade.text.color)
                .lineLimit(1)
            Spacer(minLength: 0)
            Text(texts("profiles_current"))
                .font(Look.font(11, .bold, relativeTo: .caption))
                .foregroundStyle(Shade.green.color)
        }
        .frame(minHeight: 60)
        .padding(.horizontal, 10)
        .opacity(0.75)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isSelected)
    }

    private func profileButton(_ profile: Profile) -> some View {
        Button {
            model.choose(profile)
        } label: {
            HStack(spacing: 14) {
                Face(name: profile.name, avatar: profile.avatar, client: model.client, size: 42)
                Text(profile.name)
                    .font(Look.font(15, .bold))
                    .foregroundStyle(Shade.text.color)
                    .lineLimit(1)
                Spacer(minLength: 0)
                if let badge = profile.badge(texts) {
                    if badge.shown {
                        Text(badge.text)
                            .font(Look.font(11, .bold, relativeTo: .caption))
                            .foregroundStyle(Shade.green.color)
                            .lineLimit(1)
                    }
                    if let glyph = badge.glyph {
                        BadgeGlyph(glyph: glyph, label: badge.text, size: 18)
                    }
                }
            }
            .frame(maxWidth: .infinity, minHeight: 60)
            .padding(.leading, 10)
            .padding(.trailing, 14)
            .background(Shade.panel2.color.opacity(0.45))
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Shade.line.color) }
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .disabled(!model.canSend)
        .accessibilityLabel(texts("profiles_switch_to", profile.name))
    }

    private enum UnlockMode { case pin, password, code }

    private func pin(_ profile: Profile) -> some View {
        VStack(spacing: 12) {
            if !cramped { Face(name: profile.name, avatar: profile.avatar, client: model.client, size: 64) }
            Text(texts("profiles_needs_pin"))
                .font(Look.font(13))
                .foregroundStyle(Shade.muted.color)
            LookPasswordField(label: texts("profiles_pin_for", profile.name), text: pinInput,
                              focus: $focus, spot: .pin, contentType: .oneTimeCode,
                              keyboard: .numberPad, returnKey: .done, textSize: 28,
                              centered: true, tracking: 6,
                              labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                              submit: { model.confirm() })
                .frame(maxWidth: 320)
            LookButton(title: texts("profiles_use_password"), kind: .quiet, action: { model.usePassword() })
            if let hint = model.hint { hintText(hint) }
        }
        .frame(maxWidth: 520)
    }

    private var pinInput: Binding<String> {
        Binding(get: { model.pin }, set: { value in
            let digits = String(value.filter { $0.isASCII && $0.isNumber }.prefix(8))
            while model.pin.count > digits.count { model.erase() }
            if digits.hasPrefix(model.pin) {
                for character in digits.dropFirst(model.pin.count) {
                    if let digit = character.wholeNumberValue { model.press(digit) }
                }
            } else {
                while !model.pin.isEmpty { model.erase() }
                for character in digits {
                    if let digit = character.wholeNumberValue { model.press(digit) }
                }
            }
        })
    }

    private func unlock(_ profile: Profile, mode: UnlockMode) -> some View {
        VStack(spacing: 12) {
            if !cramped { Face(name: profile.name, avatar: profile.avatar, client: model.client, size: 64) }
            Text(texts(mode == .code ? "profiles_code_hint" : "profiles_needs_password"))
                .font(Look.font(13))
                .foregroundStyle(Shade.muted.color)
                .multilineTextAlignment(.center)
            LookPasswordField(label: texts("profiles_password_for", profile.name),
                              text: $model.password, focus: $focus, spot: .password,
                              contentType: .password,
                              returnKey: mode == .code ? .next : .go,
                              labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                              submit: {
                if mode == .code { focus = .code } else { model.confirm() }
            })
            if mode == .code {
                LookField(label: texts(recovery ? "auth_recovery_code" : "auth_code"),
                          text: $model.code, focus: $focus, spot: .code, contentType: .oneTimeCode,
                          keyboard: recovery ? .default : .numberPad,
                          autocapitalization: recovery ? .characters : .never,
                          autocorrection: false, returnKey: .go,
                          submit: { model.confirm() })
                LookButton(title: texts(recovery ? "auth_use_code" : "auth_use_recovery"),
                           kind: .link) {
                    recovery.toggle()
                    sentCode = ""
                    model.code = ""
                    focus = .code
                }
            }
            if let hint = model.hint { hintText(hint) }
        }
    }

    @ViewBuilder
    private func hintText(_ hint: String) -> some View {
        if case .password(_, true, _, _) = model.step {
            LookNotice(text: hint, kind: .error)
        } else {
            Text(hint)
                .font(Look.font(13))
                .foregroundStyle(Shade.muted.color)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    @ViewBuilder private var footer: some View {
        switch model.step {
        case .choose:
            if fullPage, model.canSignOut, let signOutDevice {
                LookButton(title: texts("profiles_sign_out_device"), kind: .muted,
                           action: signOutDevice)
            } else if !fullPage, let closed {
                LookButton(title: texts("common_close"), action: closed)
                    .disabled(!model.canSend)
            }
        case .confirm:
            if let error = model.error { LookNotice(text: error, kind: .error) }
            HStack(spacing: 10) {
                LookButton(title: texts("common_cancel"), action: { _ = model.back() })
                LookButton(title: texts("profiles_remove"), kind: .primary,
                           action: { model.confirm() })
                    .disabled(!model.canSend)
            }
        case .busy:
            EmptyView()
        case .pin, .password, .code:
            if let error = model.error { LookNotice(text: error, kind: .error) }
            HStack(spacing: 10) {
                LookButton(title: texts("common_cancel"),
                           action: { if !fullPage, let closed { closed() } else { _ = model.back() } })
                LookButton(title: texts(removing ? "profiles_remove" : "profiles_submit"),
                           kind: .primary,
                           action: { model.confirm() })
                    .disabled(!model.canConfirm)
            }
        }
    }

    private func updateCode() {
        guard model.step.profile != nil, case .code = model.step, !recovery else {
            sentCode = ""
            return
        }
        let digits = String(model.code.filter { $0.isASCII && $0.isNumber }.prefix(6))
        if digits != model.code {
            model.code = digits
            return
        }
        if digits.count < 6 {
            sentCode = ""
        } else if sentCode != digits, model.canSend, !model.password.isEmpty {
            sentCode = digits
            model.confirm()
        }
    }
}

/// A panel that fills the window has no edge of its own.
private struct CardEdge: ViewModifier {
    let radius: CGFloat
    let whole: Bool

    func body(content: Content) -> some View {
        if whole {
            content
        } else {
            content
                .background { Look.panel }
                .clipShape(RoundedRectangle(cornerRadius: radius, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: radius, style: .continuous)
                        .strokeBorder(Shade.line.color, lineWidth: 1)
                }
                .shadow(color: .black.opacity(0.45), radius: 30, y: 18)
        }
    }
}

/// How an account opens. The shared badge names a picture of the television; the web's own is drawn here.
struct BadgeGlyph: View {
    let glyph: Glyph
    let label: String
    let size: CGFloat

    var body: some View {
        IconView(icon: glyph == .profileLock ? .lock : .keyRound, size: size)
            .accessibilityHidden(false)
            .accessibilityLabel(label)
    }
}
