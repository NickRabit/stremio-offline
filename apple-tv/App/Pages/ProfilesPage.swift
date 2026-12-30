import OfflineCore
import SwiftUI

/// Who is watching, with the PIN or the password of whoever needs one.
struct ProfilesPage: View {
    struct Action: Identifiable { let id: String; let act: () -> Void }
    let client: Client
    let texts: Texts
    /// Buttons under the accounts, by the key of their text.
    let actions: [Action]
    let add: () -> Void
    let close: () -> Void
    @State private var model: ProfilesModel
    private enum Spot: Hashable { case one(String), action(String), retry, close, field, send, back, key(String), waiting }
    @FocusState private var focus: Spot?

    init(_ client: Client, _ texts: Texts, child: Bool = false, chooser: Bool = false, actions: [Action], empty: @escaping () -> Void = {}, add: @escaping () -> Void, close: @escaping () -> Void = {}, switched: @escaping () -> Void) {
        (self.client, self.texts, self.actions, self.add, self.close) = (client, texts, actions, add, close)
        _model = State(initialValue: ProfilesModel(client, texts, child: child, chooser: chooser, empty: empty, switched: switched))
    }

    var body: some View {
        Group {
            switch model.step {
            case .choose: choosing
            case .busy: Text(texts("common_loading")).type(16, .regular, .muted).focusable().focused($focus, equals: .waiting)
            case .confirm(let one): asking(one)
            case .pin(let one, _): pin(one)
            case .password(let one, _, _, _): password(one)
            case .code(let one): password(one)
            }
        }
        .page()
        .task { await model.load() }
        .task(id: place) { await claim($focus, place) }
        .onBack { if !model.back() { close() } }
    }

    /// Where the focus belongs on the step on screen.
    private var place: Spot {
        switch model.step {
        case .choose: model.failure != nil ? .retry : model.nobody ? .close : model.start.map { .one($0) } ?? .waiting
        case .busy: .waiting
        case .confirm: .back
        case .pin: .key("5")
        case .password, .code: .field
        }
    }

    @ViewBuilder private var error: some View {
        if let error = model.error { Text(error).type(14, .regular, .red).multilineTextAlignment(.center).frame(maxWidth: 480.dp) }
    }

    private var choosing: some View {
        VStack(spacing: 28.dp) {
            Text(model.title).type(32, .heavy, tracking: -0.8)
            error
            if let failure = model.failure {
                Text(failure).type(16, .regular, .red)
                FocusButton(texts("common_retry")) { Task { await model.load() } }.focused($focus, equals: .retry)
            }
            if model.nobody {
                Text(texts("profiles_empty")).type(16, .regular, .muted).multilineTextAlignment(.center)
                FocusButton(texts("common_close"), act: close).focused($focus, equals: .close)
            }
            ScrollView(.horizontal) {
                HStack(alignment: .top, spacing: 28.dp) {
                    ForEach(model.profiles) { one in
                        account(one.name, badge: one.badge(texts), dim: one.isCurrent) {
                            if one.isCurrent { face(one, 100) } else {
                                round { model.choose(one) } inside: { face(one, 100) }.holding { model.remove(one) }.focused($focus, equals: .one(one.id)).accessibilityLabel(one.name)
                            }
                        }
                    }
                    if model.canAdd {
                        account(texts("profiles_add_account"), badge: nil, dim: false) {
                            round(add) { Face(name: "+", avatar: .null, client: client, size: 100, back: AnyShapeStyle(LinearGradient(colors: [Tone.accent.color, Tone.plum.color], startPoint: .topLeading, endPoint: .bottomTrailing))) }
                                .focused($focus, equals: .one(ProfilesModel.adding)).accessibilityLabel(texts("profiles_add_account"))
                        }
                    }
                }.padding(.horizontal, 24.dp).padding(.vertical, 12.dp).frame(minWidth: 1920)
            }
            .scrollIndicators(.hidden).scrollClipDisabled().focusSection()
            if model.isLoading { Spinner().focusable().focused($focus, equals: .waiting) }
            HStack(spacing: 12.dp) {
                ForEach(actions.filter { model.canSignOut || !$0.id.contains("sign_out") }) { one in FocusButton(texts(one.id), act: one.act).focused($focus, equals: .action(one.id)) }
            }.focusSection()
        }
        // From the accounts Down always lands on the first button.
        .onChange(of: focus) { before, now in
            if case .one = before, case .action(let id) = now, let first = actions.first, id != first.id { focus = .action(first.id) }
        }
    }

    private func face(_ one: Profile, _ size: Double) -> some View {
        Face(name: one.name, avatar: one.avatar, client: client, size: size, scope: PictureScope(client.address, Account(one.raw)))
    }

    private func round(_ act: @escaping () -> Void, @ViewBuilder inside: () -> some View) -> some View {
        Button(action: act, label: inside).drawn { label, focused in
            label.overlay { if focused { Circle().strokeBorder(Tone.accent2.color, lineWidth: 4) } }.scaleEffect(focused ? 1.08 : 1).shadow(color: focused ? Tone.accent2.color.opacity(0.35) : .clear, radius: 36)
        }
    }

    private func account(_ name: String, badge: (glyph: Glyph?, text: String, shown: Bool)?, dim: Bool, @ViewBuilder face: () -> some View) -> some View {
        VStack(spacing: 12.dp) {
            face()
            Text(name).type(15, .bold).lineLimit(1)
            HStack(spacing: 4.dp) {
                if let badge {
                    if let glyph = badge.glyph { Icon(glyph, 14).foregroundStyle(Tone.muted.color).accessibilityLabel(badge.text) }
                    if badge.shown { Text(badge.text).type(11, .regular, badge.glyph == nil ? .green : .muted) }
                }
            }.frame(height: 14.dp)
        }.opacity(dim ? 0.45 : 1)
    }

    private func asking(_ one: Profile) -> some View {
        VStack(spacing: 22.dp) {
            Text(model.title).type(28, .heavy)
            Text(texts("profiles_remove_confirm", one.name)).type(16, .regular, .muted)
            error
            HStack(spacing: 12.dp) {
                FocusButton(texts("profiles_back")) { _ = model.back() }.focused($focus, equals: .back)
                FocusButton(texts("profiles_remove"), .primary) { model.confirm() }
            }
        }
    }

    private func password(_ one: Profile) -> some View {
        VStack(spacing: 16.dp) {
            face(one, 96)
            Text(model.title).type(14, .regular, .muted)
            if let hint = model.hint { Text(hint).type(13, .regular, .muted, line: 18).multilineTextAlignment(.center) }
            Field(label: texts("auth_password"), text: $model.password, secret: true) { if !model.password.isEmpty { model.confirm() } }.focused($focus, equals: .field)
            error
            FocusButton(texts(model.title == texts("profiles_remove_title", one.name) ? "profiles_remove" : "profiles_submit"), .primary) { model.confirm() }.disabled(!model.canSend).focused($focus, equals: .send)
        }.frame(width: 360.dp)
    }

    private func pin(_ one: Profile) -> some View {
        HStack(spacing: 60.dp) {
            VStack(spacing: 16.dp) {
                face(one, 110)
                Text(model.title).type(14, .regular, .muted)
                HStack(spacing: 10.dp) { ForEach(0..<model.pin.count, id: \.self) { _ in Circle().fill(Tone.text.color).frame(width: 14.dp, height: 14.dp) } }.frame(height: 20.dp)
                Text(model.error ?? " ").type(13, .regular, .red).multilineTextAlignment(.center)
            }.frame(width: 280.dp)
            VStack(spacing: 9.dp) {
                ForEach([["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"], ["delete", "0", "confirm"]], id: \.self) { line in
                    HStack(spacing: 9.dp) { ForEach(line, id: \.self) { key($0) } }
                }
                Button { model.usePassword() } label: {
                    HStack(spacing: 8.dp) { Icon(.profileKey, 16); Text(texts("profiles_use_password")) }
                }
                .drawn { label, focused in
                    label.font(.system(size: 12.5.dp, weight: .bold)).foregroundStyle(focused ? .white : Tone.text.color).frame(width: 294.dp, height: 36.dp).background { ButtonBack(focused: focused, primary: false) }
                }
            }.focusSection()
        }
        // A keyboard or a phone may type the digits.
        .onKeyPress(characters: .decimalDigits) { press in
            press.characters.compactMap(\.wholeNumberValue).forEach(model.press)
            return .handled
        }
        .onKeyPress(.delete) { model.erase(); return .handled }
    }

    private func key(_ which: String) -> some View {
        let sends = which == "confirm"
        return Button {
            if let digit = Int(which) { model.press(digit) } else if sends { model.confirm() } else { model.erase() }
        } label: { Text(Int(which) == nil ? texts("profiles_pin_" + which) : which) }
            .drawn { label, focused in
                let shape = RoundedRectangle(cornerRadius: 8.dp)
                label.font(.system(size: 17.dp, weight: .bold)).lineLimit(1).minimumScaleFactor(0.6).foregroundStyle(focused ? .white : sends ? Tone.accent2.color : Tone.text.color).padding(.horizontal, 6.dp)
                    .frame(width: 92.dp, height: 52.dp)
                    .background { if focused { shape.fill(Look.accent) } else { shape.fill(sends ? Tone.accent.color.opacity(0.15) : Tone.panel2.color); shape.strokeBorder(sends ? Tone.accent.color.opacity(0.44) : Tone.line.color, lineWidth: 2) } }
                    .scaleEffect(focused ? 1.06 : 1)
            }
            .disabled(sends && !model.canSend).opacity(sends && !model.canSend ? 0.5 : 1).focused($focus, equals: .key(which))
    }
}

/// Choosing the picture of the account.
struct AvatarPage: View {
    @Environment(\.dismiss) private var dismiss
    private let client: Client
    private let texts: Texts
    private let scope: PictureScope
    @State private var model: AvatarModel
    @State private var saving: Task<Void, Never>?
    private enum Spot: Hashable { case initial, one(String) }
    @FocusState private var focus: Spot?

    init(_ session: Session) {
        (client, texts, scope) = (session.client, session.texts, session.pictures)
        _model = State(initialValue: AvatarModel(session.client, session.account, session.texts) { session.take(avatar: $0) })
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 14.dp) {
            HStack(spacing: 18.dp) {
                Face(name: model.name, avatar: model.avatar, client: client, size: 72, scope: scope)
                Text(texts("avatar_pick")).type(28, .heavy)
            }
            FocusButton(texts("avatar_use_initial")) { choose(nil) }.focused($focus, equals: .initial)
            if let error = model.error { Text(error).type(13, .regular, .red) }
            ScrollViewReader { reader in
                ScrollView(.vertical) {
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 14.dp), count: 8), spacing: 14.dp) {
                        ForEach(model.all, id: \.self) { one in
                            Button { choose(one) } label: { Face(name: model.name, avatar: ["kind": "preset", "id": .string(one)], client: client, size: 96, scope: scope) }
                                .drawn { label, focused in
                                    label.overlay { if focused || one == model.chosen { Circle().strokeBorder(focused ? Tone.accent2.color : Tone.accent.color.opacity(0.6), lineWidth: 4) } }.scaleEffect(focused ? 1.08 : 1)
                                }
                                .focused($focus, equals: .one(one)).accessibilityLabel(one.replacingOccurrences(of: "-", with: " "))
                        }
                    }.padding(12.dp)
                }
                .scrollIndicators(.hidden).focusSection()
                .onChange(of: model.all) { _, all in
                    guard let now = model.chosen, all.contains(now) else { return }
                    reader.scrollTo(now, anchor: .center)
                    Task { await claim($focus, .one(now)) }
                }
            }
        }
        .padding(.horizontal, Look.sideEdge).padding(.top, Look.topEdge).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading).page()
        .task { await claim($focus, .initial) }
        .task { await model.load() }
        .onBack {
            saving?.cancel()
            dismiss()
        }
        .onDisappear { saving?.cancel() }
    }

    private func choose(_ one: String?) {
        saving?.cancel()
        saving = Task {
            await model.choose(one)
            if !Task.isCancelled, model.error == nil { dismiss() }
        }
    }
}
