import OfflineCore
import OfflinePhone
import SwiftUI

struct OfflinePage: View {
    let address: String
    let texts: Texts
    let retry: () -> Void
    var watch: (() -> Void)?
    /// Nothing for a child, who stays where it was put.
    var changeServer: (() -> Void)?

    var body: some View {
        VStack(spacing: 14) {
            BrandMark(size: 48, corner: 14)
            Text(texts("tv_offline_title"))
                .font(Look.font(24, .heavy, relativeTo: .title2))
                .foregroundStyle(Shade.text.color)
                .multilineTextAlignment(.center)
            Text(texts("tv_offline_text", address))
                .font(Look.font(13))
                .foregroundStyle(Shade.muted.color)
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            LookButton(title: texts("tv_try_again"), icon: .refreshCw, kind: .primary, action: retry)
                .frame(maxWidth: 320)
            if let watch {
                LookButton(title: texts("pocket_watch_offline"), icon: .hardDrive, action: watch)
                    .frame(maxWidth: 320)
            }
            if let changeServer {
                LookButton(title: texts("tv_change_server"), action: changeServer)
                    .frame(maxWidth: 320)
            }
        }
        .padding(30)
        .frame(maxWidth: 460)
        .panelChrome()
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background { Look.pageBackground }
    }
}
