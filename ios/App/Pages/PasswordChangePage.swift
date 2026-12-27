import OfflineCore
import OfflinePhone
import SwiftUI

struct PasswordChangePage: View {
    @Bindable var model: PasswordChange
    let texts: Texts
    let signOut: () -> Void
    private enum Spot: Hashable { case current, next, repeated, code }
    @FocusState private var focus: Spot?

    var body: some View {
        FormScreen(maxWidth: 420) {
            VStack(alignment: .leading, spacing: 14) {
                BrandHeading(texts: texts)
                    .padding(.bottom, 4)
                LookNotice(text: texts("auth_must_change_lead", model.name))
                LookPasswordField(label: texts("auth_current_password"), text: $model.currentPassword,
                                  focus: $focus, spot: .current, contentType: .password,
                                  labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                                  submit: { focus = .next })
                LookPasswordField(label: texts("auth_new_password"), text: $model.newPassword,
                                  focus: $focus, spot: .next, contentType: .newPassword,
                                  labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                                  submit: { focus = .repeated })
                LookPasswordField(label: texts("auth_password_repeat"), text: $model.repeatedPassword,
                                  focus: $focus, spot: .repeated, contentType: .newPassword,
                                  returnKey: model.needsCode ? .next : .go,
                                  labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                                  submit: {
                    if model.needsCode { focus = .code } else { Task { await model.submit() } }
                })
                if model.needsCode {
                    LookField(label: texts(model.recovery ? "auth_recovery_code" : "auth_code"),
                              text: $model.code, focus: $focus, spot: .code, contentType: .oneTimeCode,
                              keyboard: model.recovery ? .default : .numberPad,
                              autocapitalization: model.recovery ? .characters : .never,
                              autocorrection: false, returnKey: .go,
                              submit: { Task { await model.submit() } })
                    LookButton(title: texts(model.recovery ? "auth_use_code" : "auth_use_recovery"),
                               kind: .link) {
                        model.recovery.toggle()
                        model.code = ""
                        focus = .code
                    }
                }
                if let error = model.error { LookNotice(text: error, kind: .error) }
                LookButton(title: texts("auth_change_credentials"), icon: .keyRound, kind: .primary,
                           busy: model.busy, action: { Task { await model.submit() } })
                LookButton(title: texts("auth_sign_out"), icon: .logOut, action: signOut)
                    .disabled(model.busy)
            }
        }
        .onAppear { focus = .current }
        .onChange(of: model.code) { _, code in
            guard !model.recovery else { return }
            let digits = String(code.filter { $0.isASCII && $0.isNumber }.prefix(6))
            if digits != code { model.code = digits }
        }
    }
}
