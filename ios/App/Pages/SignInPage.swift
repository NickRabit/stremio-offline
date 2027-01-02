import OfflineCore
import OfflinePhone
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct SignInPage: View {
    @Bindable var model: SignInModel
    let texts: Texts
    /// The app opens one saved server here, and another one is chosen elsewhere.
    var fixedServer = false
    private enum Spot: Hashable { case address, username, password, signIn, phone, code, cancel, retry }
    @FocusState private var focus: Spot?
    @Environment(\.scenePhase) private var phase
    @State private var recovery = false
    @State private var sentCode = ""

    var body: some View {
        FormScreen(maxWidth: 420) {
            VStack(alignment: .leading, spacing: 14) {
                if model.leave != nil { addingHeader }
                BrandHeading(texts: texts)
                    .padding(.bottom, 4)
                if model.pairing != .idle {
                    pairing
                } else if model.asksCode {
                    codeForm
                } else {
                    passwordForm
                }
            }
        }
        .onAppear {
            if model.knowsServer { Task { await model.look() } }
        }
        .onChange(of: model.check) { _, check in
            if case .found = check, focus == nil || focus == .address { focus = .username }
        }
        .onChange(of: focus) { before, _ in
            if before == .address, model.knowsServer { Task { await model.look() } }
        }
        // The first question to a server at home fails while the system asks whether the app may; allowing it counts a moment later.
        .task(id: phase) {
            guard phase == .active, model.knowsServer else { return }
            for wait in [0, 1, 2] {
                try? await Task.sleep(for: .seconds(wait))
                guard !Task.isCancelled, case .failed = model.check else { return }
                await model.look()
            }
        }
        .onChange(of: model.missing) { _, missing in
            if let missing { focus = missing == .username ? .username : .password }
        }
        .onChange(of: model.asksCode) { _, asks in
            focus = asks ? .code : .username
        }
        .onChange(of: model.code) { _, _ in updateCode() }
    }

    private var addingHeader: some View {
        HStack(spacing: 8) {
            IconButton(icon: .chevronLeft, label: texts(model.changesServer ? "auth_back" : "profiles_back"),
                       action: { if !model.busy { model.leave?() } })
            Text(texts(model.changesServer ? "tv_change_server" : "auth_add_account"))
                .font(Look.font(18, .bold, relativeTo: .title3))
                .foregroundStyle(Shade.text.color)
            Spacer(minLength: 0)
        }
    }

    private var ready: Bool { model.knowsServer && model.check != .same }

    private var address: some View {
        VStack(alignment: .leading, spacing: 5) {
            LookField(label: texts("tv_server_address"), text: $model.server, focus: $focus, spot: .address,
                      contentType: .URL, keyboard: .URL, autocapitalization: .never, autocorrection: false,
                      submit: {
                if model.isReady { focus = .username } else { Task { await model.look() } }
            })
            .disabled(fixedServer)
            switch model.check {
            case .idle:
                EmptyView()
            case .checking:
                HStack(spacing: 7) {
                    LookSpinner()
                    Text(texts("common_loading"))
                        .font(Look.font(11, relativeTo: .caption))
                        .foregroundStyle(Shade.muted.color)
                }
            case .found(let version):
                HStack(spacing: 6) {
                    Circle().fill(Shade.green.color).frame(width: 7, height: 7)
                    Text(texts("tv_server_found", version))
                        .font(Look.font(11, relativeTo: .caption))
                        .foregroundStyle(Shade.green.color)
                }
            case .same:
                Text(texts("tv_same_server"))
                    .font(Look.font(11, relativeTo: .caption))
                    .foregroundStyle(Shade.muted.color)
            case .failed(let message):
                Text(message)
                    .font(Look.font(11, relativeTo: .caption))
                    .foregroundStyle(Shade.red.color)
            }
        }
    }

    private var passwordForm: some View {
        VStack(alignment: .leading, spacing: 14) {
            address
            Text(texts("auth_sign_in_lead"))
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            LookField(label: texts("auth_username"), text: $model.username, focus: $focus, spot: .username,
                      contentType: .username, autocapitalization: .never, autocorrection: false,
                      submit: { focus = .password })
            LookPasswordField(label: texts("auth_password"), text: $model.password, focus: $focus,
                              spot: .password, contentType: .password, returnKey: .go,
                              labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                              submit: { Task { await model.signIn() } })
            LookCheckbox(isOn: $model.remember, label: texts("auth_remember"))
            if let error = model.error { LookNotice(text: error, kind: .error) }
            LookButton(title: texts("auth_sign_in"), icon: .keyRound, kind: .primary, busy: model.busy,
                       action: { Task { await model.signIn() } })
                .disabled(!ready || model.username.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                          || model.password.isEmpty)
            LookButton(title: texts("pair_phone"), icon: .smartphone,
                       action: { model.startPairing() })
                .disabled(!ready || model.busy)
        }
    }

    private var codeForm: some View {
        VStack(alignment: .leading, spacing: 14) {
            address
            Text(texts("auth_code_title"))
                .font(Look.font(18, .bold, relativeTo: .title3))
                .foregroundStyle(Shade.text.color)
            Text(texts("auth_code_hint"))
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            LookField(label: texts(recovery ? "auth_recovery_code" : "auth_code"), text: $model.code,
                      focus: $focus, spot: .code, contentType: .oneTimeCode,
                      keyboard: recovery ? .default : .numberPad,
                      autocapitalization: recovery ? .characters : .never,
                      autocorrection: false, returnKey: .go,
                      submit: { Task { await model.sendCode() } })
            LookButton(title: texts(recovery ? "auth_use_code" : "auth_use_recovery"), kind: .link) {
                recovery.toggle()
                sentCode = ""
                model.code = ""
                focus = .code
            }
            if let error = model.error { LookNotice(text: error, kind: .error) }
            LookButton(title: texts("auth_sign_in"), icon: .keyRound, kind: .primary, busy: model.busy,
                       action: { Task { await model.sendCode() } })
                .disabled((!recovery && model.code.count != 6)
                          || (recovery && model.code.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty))
            LookButton(title: texts("auth_back"), action: {
                recovery = false
                model.leaveCode()
            })
            LookButton(title: texts("pair_phone"), icon: .smartphone,
                       action: { model.startPairing() })
        }
    }

    @ViewBuilder private var pairing: some View {
        Text(texts("pair_phone"))
            .font(Look.font(18, .bold, relativeTo: .title3))
            .foregroundStyle(Shade.text.color)
            .multilineTextAlignment(.center)
            .frame(maxWidth: .infinity)
        switch model.pairing {
        case .waiting(let code, let link, let seconds, let blocked):
            ScanCode(lead: texts("pair_instructions"), link: link, code: code, label: texts("pair_code"),
                     copy: texts("common_copy"), copied: texts("two_factor_copied")) {
                HStack(spacing: 16) {
                    Text(texts("pair_valid_for")).foregroundStyle(Shade.muted.color)
                    Text(String(format: "%d:%02d", seconds / 60, seconds % 60))
                        .fontWeight(.semibold)
                        .monospacedDigit()
                        .foregroundStyle(Shade.text.color)
                }
                .font(Look.font(14))
                Text(texts("phone_waiting"))
                    .font(Look.font(12, relativeTo: .caption))
                    .foregroundStyle(Shade.muted.color)
                if let blocked {
                    Text(texts("err_sign_in_banned", blocked))
                        .font(Look.font(12, relativeTo: .caption))
                        .foregroundStyle(Shade.red.color)
                }
            }
        case .failed(let message):
            LookNotice(text: message, kind: .error)
        default:
            HStack(spacing: 9) {
                LookSpinner()
                Text(texts("common_loading"))
                    .font(Look.font(12, relativeTo: .caption))
                    .foregroundStyle(Shade.muted.color)
            }
        }
        if model.pairing != .idle {
            HStack(spacing: 10) {
                LookButton(title: texts("common_cancel"), action: { model.cancelPairing() })
                if case .failed = model.pairing {
                    LookButton(title: texts("common_retry"), kind: .primary,
                               action: { model.startPairing() })
                }
            }
        }
    }

    private func updateCode() {
        if recovery {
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
        } else if sentCode != digits, !model.busy {
            sentCode = digits
            Task { await model.sendCode() }
        }
    }
}
