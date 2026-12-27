import CoreImage.CIFilterBuiltins
import OfflineCore
import OfflinePhone
import SwiftUI

/// A picture to scan with the code to type under it, in the order and sizes of the web's ScanCode:
/// what to do, the picture, the code, Copy, and then whatever the page has to add.
struct ScanCode<More: View>: View {
    let lead: String
    let link: String
    let code: String
    var label: String?
    var long = false
    let copy: String
    let copied: String
    @ViewBuilder var more: More
    @Environment(\.horizontalSizeClass) private var width
    @State private var taken = ""

    var body: some View {
        VStack(spacing: 12) {
            Text(lead)
                .font(Look.font(12, relativeTo: .caption))
                .foregroundStyle(Shade.muted.color)
                .fixedSize(horizontal: false, vertical: true)
            QrCanvas(text: link).frame(width: 180, height: 180)
            Text(code)
                .font(.system(size: long ? 18 : width == .regular ? 34 : 28, weight: .heavy, design: .monospaced))
                .tracking(long ? 1 : width == .regular ? 5.4 : 4.4)
                .foregroundStyle(Shade.text.color)
                .lineLimit(long ? nil : 1)
                .minimumScaleFactor(long ? 1 : 0.65)
                .textSelection(.enabled)
                .frame(maxWidth: long ? 240 : nil)
                .padding(.horizontal, 12)
                .padding(.vertical, 16)
                .frame(maxWidth: .infinity)
                .background(Look.input, in: RoundedRectangle(cornerRadius: 10, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Shade.line.color)
                }
                .accessibilityLabel(Text(label.map { "\($0) \(code)" } ?? code))
            LookButton(title: taken == code ? copied : copy, icon: taken == code ? .check : .copy, kind: .link) {
                UIPasteboard.general.string = long ? code : code.filter { !$0.isWhitespace }
                taken = code
            }
            more
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: 360)
        .frame(maxWidth: .infinity)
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
