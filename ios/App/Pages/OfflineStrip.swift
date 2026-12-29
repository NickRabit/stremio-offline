import OfflineCore
import OfflinePhone
import SwiftUI

struct OfflineStripNotice: Identifiable, Equatable {
    enum Kind: Equatable {
        case offer
        case offline
        case online
    }

    let id: String
    let kind: Kind

    static let offer = OfflineStripNotice(id: "offer", kind: .offer)

    static func change(_ kind: Kind) -> OfflineStripNotice {
        OfflineStripNotice(id: UUID().uuidString, kind: kind)
    }
}

struct OfflineStrip: View {
    let texts: Texts
    let notice: OfflineStripNotice
    let watchOffline: () -> Void
    let close: (() -> Void)?

    var body: some View {
        HStack(spacing: 10) {
            HStack(spacing: 9) {
                if notice.kind == .offer {
                    Circle()
                        .fill(Shade.red.color)
                        .frame(width: 8, height: 8)
                        .shadow(color: Shade.red.color, radius: 6)
                        .accessibilityHidden(true)
                }
                Text(message)
                    .font(Look.font(12, .semibold, relativeTo: .callout))
                    .foregroundStyle(Shade.text.color)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .accessibilityElement(children: .combine)

            Spacer(minLength: 0)

            if notice.kind == .offer {
                Button(action: watchOffline) {
                    Text(texts("pocket_watch_offline"))
                        .font(Look.font(12, .bold, relativeTo: .callout))
                        .foregroundStyle(Shade.text.color)
                        .multilineTextAlignment(.center)
                        .padding(.horizontal, 11)
                        .frame(minHeight: 34)
                        .background(Shade.panel2.color)
                        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
                        .overlay {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .strokeBorder(Shade.line.color)
                        }
                        .padding(.vertical, 5)
                        .contentShape(Rectangle())
                }
                .buttonStyle(PressStyle())
            } else if let close {
                IconButton(icon: .x, label: texts("common_close"), action: close)
            }
        }
        .padding(.leading, 13)
        .padding(.trailing, notice.kind == .offer ? 8 : 2)
        .padding(.vertical, 4)
        .frame(maxWidth: .infinity, minHeight: 52)
        .background {
            Color(rgb: 0x0b0e13, alpha: 0.97)
                .overlay(alignment: .bottom) { Shade.line.color.frame(height: 1) }
                .ignoresSafeArea(.container, edges: .trailing)
        }
    }

    private var message: String {
        switch notice.kind {
        case .offer: texts("tv_offline_title")
        case .offline: texts("pocket_now_offline")
        case .online: texts("pocket_now_online")
        }
    }
}
