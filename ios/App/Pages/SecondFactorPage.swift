import CoreImage.CIFilterBuiltins
import OfflineCore
import OfflinePhone
import SwiftUI
import UIKit
import UniformTypeIdentifiers

struct SecondFactorPage: View {
    @Bindable var model: SecondFactorSetup
    let texts: Texts
    let signOut: () -> Void
    private enum Spot: Hashable { case password, name, code }
    @FocusState private var focus: Spot?
    @State private var exporting = false

    var body: some View {
        FormScreen(maxWidth: 480) {
            VStack(alignment: .leading, spacing: 14) {
                BrandHeading(texts: texts)
                    .padding(.bottom, 4)
                Text(texts(model.step == .recovery ? "two_factor_recovery_title" : "two_factor_setup_title"))
                    .font(Look.font(19, .bold, relativeTo: .title3))
                    .foregroundStyle(Shade.text.color)
                switch model.step {
                case .password:
                    Text(texts("two_factor_setup_password"))
                        .font(Look.font(12, relativeTo: .caption))
                        .foregroundStyle(Shade.muted.color)
                    LookPasswordField(label: texts("auth_current_password"), text: $model.password,
                                      focus: $focus, spot: .password, contentType: .password, returnKey: .go,
                                      labelForToggle: { texts($0 ? "common_hide_password" : "common_show_password") },
                                      submit: { Task { await model.submit() } })
                case .scan:
                    scan
                case .recovery:
                    recovery
                }
                if let error = model.error { LookNotice(text: error, kind: .error) }
                if model.step == .recovery {
                    LookButton(title: texts("two_factor_done"), kind: .primary,
                               action: { Task { await model.submit() } })
                        .disabled(!model.saved || model.busy)
                } else {
                    LookButton(title: texts("two_factor_next"), kind: .primary, busy: model.busy,
                               action: { Task { await model.submit() } })
                }
                if model.step != .recovery || model.saved {
                    LookButton(title: texts("auth_sign_out"), icon: .logOut, action: signOut)
                        .disabled(model.busy)
                }
            }
        }
        .onAppear { focus = .password }
        .onChange(of: model.step) { _, step in focus = step == .scan ? .code : nil }
        .onChange(of: model.code) { _, code in
            let digits = String(code.filter { $0.isASCII && $0.isNumber }.prefix(6))
            if digits != code { model.code = digits }
        }
        .fileExporter(isPresented: $exporting, document: RecoveryDocument(model.codesFile),
                      contentType: .plainText, defaultFilename: "stremio-offline-recovery-codes") { _ in }
    }

    private var scan: some View {
        VStack(alignment: .leading, spacing: 12) {
            QrCanvas(text: model.otpauthURI)
                .frame(width: 180, height: 180)
                .frame(maxWidth: .infinity)
            Text(texts("two_factor_scan"))
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity)
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(texts("two_factor_key"))
                    .font(Look.font(13))
                    .foregroundStyle(Shade.text.color)
                Text(model.groupedKey)
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(Shade.text.color)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity)
            LookButton(title: texts("two_factor_copy_key"), icon: .copy, kind: .link) {
                UIPasteboard.general.string = model.groupedKey
            }
            LookField(label: texts("two_factor_app_name"), text: $model.name, focus: $focus,
                      spot: .name, autocorrection: false, submit: { focus = .code })
            Text(texts("two_factor_enter_code"))
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
            LookField(label: texts("auth_code"), text: $model.code, focus: $focus, spot: .code,
                      contentType: .oneTimeCode, keyboard: .numberPad, autocapitalization: .never,
                      autocorrection: false, returnKey: .done, submit: { Task { await model.submit() } })
        }
    }

    private var recovery: some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(texts("two_factor_recovery_hint"))
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
                .fixedSize(horizontal: false, vertical: true)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 128), alignment: .leading)],
                      alignment: .leading, spacing: 5) {
                ForEach(model.codes, id: \.self) { code in
                    Text(code)
                        .font(.system(size: 14, design: .monospaced))
                        .foregroundStyle(Shade.text.color)
                        .textSelection(.enabled)
                }
            }
            HStack {
                LookButton(title: texts(model.copied ? "two_factor_copied" : "two_factor_copy_codes"),
                           icon: .copy, kind: .link) {
                    UIPasteboard.general.string = model.codes.joined(separator: "\n")
                    model.copied = true
                }
                LookButton(title: texts("two_factor_download_codes"), icon: .download, kind: .link) {
                    exporting = true
                }
            }
            LookCheckbox(isOn: $model.saved, label: texts("two_factor_saved"))
        }
    }
}

private struct RecoveryDocument: FileDocument {
    static let readableContentTypes: [UTType] = [.plainText]
    let text: String

    init(_ text: String) { self.text = text }

    init(configuration: ReadConfiguration) throws {
        text = String(decoding: configuration.file.regularFileContents ?? Data(), as: UTF8.self)
    }

    func fileWrapper(configuration: WriteConfiguration) throws -> FileWrapper {
        FileWrapper(regularFileWithContents: Data(text.utf8))
    }
}

struct QrCanvas: View {
    let text: String

    var body: some View {
        if let picture {
            Image(uiImage: picture)
                .interpolation(.none)
                .resizable()
                .scaledToFit()
                .padding(8)
                .background(.white)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .accessibilityHidden(true)
        }
    }

    private var picture: UIImage? {
        let filter = CIFilter.qrCodeGenerator()
        filter.message = Data(text.utf8)
        guard let output = filter.outputImage,
              let image = CIContext().createCGImage(output, from: output.extent) else { return nil }
        return UIImage(cgImage: image)
    }
}
