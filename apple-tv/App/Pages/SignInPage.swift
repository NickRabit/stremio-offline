import CoreImage.CIFilterBuiltins
import OfflineCore
import SwiftUI

struct SignInPage: View {
    @Bindable var model: SignInModel
    let texts: Texts
    private enum Spot: Hashable { case address, username, password, signIn, phone, code, cancel }
    @FocusState private var focus: Spot?
    /// Where the focus goes once the server answers; what is under the address stays closed until then.
    @State private var next = Spot.username

    var body: some View {
        VStack(alignment: .leading, spacing: 11.dp) {
            BrandMark(size: 38, corner: 10)
            Text(texts("auth_brand_eyebrow")).type(8, .bold, .accent, tracking: 1.5)
            Text(texts(model.leave == nil ? "tv_connect_title" : "auth_add_account")).type(23, .heavy, tracking: -0.6)
            VStack(alignment: .leading, spacing: 4.dp) {
                Field(label: texts("tv_server_address"), text: $model.server, address: true) { Task { await model.look() } }.focused($focus, equals: .address)
                status
            }
            if model.pairing != .idle { pairing } else if model.asksCode { code } else { password }
        }
        .padding(.horizontal, 32.dp).padding(.vertical, 28.dp).frame(width: 430.dp)
        .background(Look.panel, in: RoundedRectangle(cornerRadius: 12.dp))
        .overlay { RoundedRectangle(cornerRadius: 12.dp).strokeBorder(Tone.line.color, lineWidth: 2) }
        .frame(maxWidth: .infinity, maxHeight: .infinity).appBackground()
        .onChange(of: model.missing) { _, missing in if let missing { focus = missing == .username ? .username : .password } }
        .onChange(of: model.asksCode) { _, asks in focus = asks ? .code : .username }
        .onAppear {
            // An address known from before is tried without being typed again.
            if model.knowsServer { next = .signIn; Task { await model.look() } }
        }
        .onChange(of: model.check) { _, now in
            guard !model.busy, case .found = now else { return }
            let spot = model.asksCode ? .code : next
            next = .username
            Task { await claim($focus, spot) }
        }
        .onChange(of: model.pairing == .idle) { _, idle in focus = idle ? .phone : .cancel }
        .onChange(of: focus) { before, _ in if before == .address { Task { await model.look() } } }
        .onBack(perform: back)
    }

    private var ready: Bool {
        if case .found = model.check { return true }
        if model.busy, case .checking = model.check { return true }
        return false
    }

    private var back: (() -> Void)? {
        if model.leave != nil {
            return model.busy ? {} : {
                if model.pairing != .idle { model.cancelPairing() }
                model.leave?()
            }
        }
        return model.pairing != .idle ? { model.cancelPairing() } : model.asksCode ? { model.leaveCode() } : model.busy ? {} : nil
    }

    @ViewBuilder private var status: some View {
        switch model.check {
        case .idle: EmptyView()
        case .checking: Text(texts("common_loading")).type(9.5, .regular, .muted)
        case .found(let version):
            HStack(spacing: 6.dp) {
                Circle().fill(Tone.green.color).frame(width: 6.dp, height: 6.dp)
                Text(texts("tv_server_found", version)).type(9.5, .regular, .green)
            }
        case .failed(let why): Text(why).type(9.5, .regular, .red)
        }
    }

    @ViewBuilder private var trouble: some View {
        if let error = model.error { Text(error).type(10, .regular, .red, line: 14).fixedSize(horizontal: false, vertical: true) }
        Text(texts("tv_signin_note")).type(9.5, .regular, .muted, line: 14).fixedSize(horizontal: false, vertical: true)
    }

    @ViewBuilder private var password: some View {
        Field(label: texts("auth_username"), text: $model.username).disabled(!ready).focused($focus, equals: .username)
        Field(label: texts("auth_password"), text: $model.password, secret: true).disabled(!ready).focused($focus, equals: .password)
        HStack(spacing: 10.dp) {
            FocusButton(texts("auth_sign_in"), .primary, busy: model.busy) { Task { await model.signIn() } }.disabled(!ready).focused($focus, equals: .signIn)
            FocusButton(texts("pair_phone")) { model.startPairing() }.disabled(!ready).focused($focus, equals: .phone)
        }
        trouble
    }

    @ViewBuilder private var code: some View {
        Text(texts("auth_code_title")).type(15, .bold)
        Text(texts("tv_code_or_recovery_hint")).type(10, .regular, .muted, line: 14)
        Field(label: texts("auth_code"), text: $model.code) { Task { await model.sendCode() } }.disabled(!ready).focused($focus, equals: .code)
        FocusButton(texts("auth_sign_in"), .primary, busy: model.busy) { Task { await model.sendCode() } }.disabled(!ready)
        FocusButton(texts("pair_phone")) { model.startPairing() }.disabled(!ready)
        FocusButton(texts("auth_back")) { model.leaveCode() }.disabled(!ready)
        trouble
    }

    @ViewBuilder private var pairing: some View {
        Text(texts("pair_phone")).type(15, .bold)
        switch model.pairing {
        case .waiting(let code, let link, let seconds, let blocked):
            HStack(spacing: 18.dp) {
                VStack(alignment: .leading, spacing: 8.dp) {
                    Text(code).font(.system(size: 30.dp, weight: .heavy, design: .monospaced)).tracking(3.dp).lineLimit(1).minimumScaleFactor(0.6)
                    Text(texts("pair_expires", seconds)).type(9.5, .regular, .muted)
                    if let blocked { Text(texts("err_sign_in_banned", blocked)).type(10, .regular, .red) }
                }
                Spacer(minLength: 0)
                QrCode(text: link).frame(width: 112.dp, height: 112.dp)
            }
            Text(texts("pair_instructions")).type(10, .regular, .muted, line: 14).fixedSize(horizontal: false, vertical: true)
        case .failed(let why): Text(why).type(10, .regular, .red, line: 14).fixedSize(horizontal: false, vertical: true)
        default: Text(texts("common_loading")).type(11, .regular, .muted)
        }
        HStack(spacing: 10.dp) {
            FocusButton(texts("common_cancel")) { model.cancelPairing() }.focused($focus, equals: .cancel)
            if case .failed = model.pairing { FocusButton(texts("common_retry"), .primary) { model.startPairing() } }
        }
    }
}

struct QrCode: View {
    let text: String
    var body: some View {
        if let picture { Image(uiImage: picture).interpolation(.none).resizable().padding(6.dp).background(.white, in: RoundedRectangle(cornerRadius: 6.dp)) }
    }
    private var picture: UIImage? {
        let made = CIFilter.qrCodeGenerator()
        made.message = Data(text.utf8)
        return made.outputImage.flatMap { CIContext().createCGImage($0, from: $0.extent) }.map { UIImage(cgImage: $0) }
    }
}
