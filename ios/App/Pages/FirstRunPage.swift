import OfflineCore
import OfflinePhone
import SwiftUI

struct FirstRunPage: View {
    @Bindable var model: FirstRun
    /// Set where the app chooses servers in a place of its own.
    var choosesServer: (() -> Void)?
    private enum Spot: Hashable { case username, password, repeated, tmdb }
    @FocusState private var focus: Spot?

    var body: some View {
        FormScreen(maxWidth: 420) {
            VStack(alignment: .leading, spacing: 14) {
                BrandHeading(texts: model.texts)
                    .padding(.bottom, 4)
                if model.step == .account {
                    account
                } else {
                    tmdb
                }
            }
        }
        .onAppear { focus = model.step == .account ? .username : .tmdb }
        .onChange(of: model.step) { _, step in
            focus = step == .account ? .username : .tmdb
        }
    }

    private var account: some View {
        VStack(alignment: .leading, spacing: 14) {
            LookNotice(text: model.texts("auth_setup_lead"))
            language
            LookField(label: model.texts("auth_username"), text: $model.username, focus: $focus,
                      spot: .username, contentType: .username, autocapitalization: .never,
                      autocorrection: false, submit: { focus = .password })
            LookPasswordField(label: model.texts("auth_password"), text: $model.password, focus: $focus,
                              spot: .password, contentType: .newPassword,
                              labelForToggle: { model.texts($0 ? "common_hide_password" : "common_show_password") },
                              submit: { focus = .repeated })
            Text(model.texts("auth_admin_password_length"))
                .font(Look.font(11, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            LookPasswordField(label: model.texts("auth_password_repeat"), text: $model.repeatedPassword,
                              focus: $focus, spot: .repeated, contentType: .newPassword, returnKey: .done,
                              labelForToggle: { model.texts($0 ? "common_hide_password" : "common_show_password") },
                              submit: { Task { await model.submit() } })
            if let error = model.error { LookNotice(text: error, kind: .error) }
            LookButton(title: model.texts("auth_create_account"), icon: .keyRound, kind: .primary,
                       busy: model.busy, action: { Task { await model.submit() } })
            LookButton(title: model.texts("tv_change_server"), action: choosesServer ?? model.changeServer)
                .disabled(model.busy)
        }
    }

    private var language: some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(model.texts("auth_language"))
                .font(Look.font(10, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            Menu {
                ForEach(Texts.languages, id: \.self) { language in
                    Button(languageName(language)) { model.language = language }
                }
            } label: {
                HStack {
                    Text(languageName(model.language))
                        .font(Look.font(16))
                        .foregroundStyle(Shade.text.color)
                    Spacer()
                    IconView(icon: .chevronDown, size: 16, color: Shade.muted.color)
                }
                .padding(.horizontal, 12)
                .frame(minHeight: 44)
                .background(Look.input)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Shade.line.color) }
            }
            .accessibilityLabel(model.texts("auth_language"))
        }
    }

    private var tmdb: some View {
        VStack(alignment: .leading, spacing: 14) {
            Text(model.texts("tmdb_setup_title"))
                .font(Look.font(18, .bold, relativeTo: .title3))
                .foregroundStyle(Shade.text.color)
            Text(model.texts("tmdb_setup_lead"))
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
                .fixedSize(horizontal: false, vertical: true)
            LookPasswordField(label: model.texts("tmdb_api_key"), text: $model.tmdbKey, focus: $focus,
                              spot: .tmdb, returnKey: .done,
                              labelForToggle: { model.texts($0 ? "common_hide_password" : "common_show_password") },
                              submit: { Task { await model.submit() } })
                .accessibilityLabel(model.texts("tmdb_key_label"))
            if let error = model.error { LookNotice(text: error, kind: .error) }
            LookButton(title: model.texts("tmdb_save_key"), icon: .keyRound, kind: .primary,
                       busy: model.busy, action: { Task { await model.submit() } })
                .disabled(model.needsKey)
            LookButton(title: model.texts("tmdb_setup_skip"), action: { Task { await model.skip() } })
                .disabled(model.busy)
        }
    }

    private func languageName(_ code: String) -> String {
        let locale = Locale(identifier: code)
        return locale.localizedString(forLanguageCode: code)?.capitalized(with: locale) ?? code
    }
}
