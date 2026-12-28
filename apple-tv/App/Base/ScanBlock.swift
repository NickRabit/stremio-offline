import CoreImage.CIFilterBuiltins
import OfflineCore
import SwiftUI

/// A picture to scan with the code to type under it, as on the web: what to do, the picture, the code, then the rest.
struct ScanBlock<Rest: View>: View {
    let lead: String
    let link: String
    let code: String
    @ViewBuilder let rest: Rest

    var body: some View {
        VStack(spacing: 10.dp) {
            if !lead.isEmpty { ScanNote(lead) }
            if !link.isEmpty { QrCode(text: link).frame(width: 120.dp, height: 120.dp) }
            Text(code).font(.system(size: 24.dp, weight: .heavy, design: .monospaced)).tracking(3.dp).lineLimit(1).minimumScaleFactor(0.6)
                .padding(.horizontal, 18.dp).padding(.vertical, 8.dp)
                .background(Color(red: 11 / 255, green: 16 / 255, blue: 24 / 255), in: RoundedRectangle(cornerRadius: 8.dp))
                .overlay { RoundedRectangle(cornerRadius: 8.dp).strokeBorder(Tone.line.color, lineWidth: 2) }
            rest
        }.frame(maxWidth: .infinity)
    }
}

struct ScanNote: View {
    let text: String
    let tone: Tone
    init(_ text: String, _ tone: Tone = .muted) { (self.text, self.tone) = (text, tone) }
    var body: some View { Text(text).type(11, .regular, tone, line: 15).multilineTextAlignment(.center).fixedSize(horizontal: false, vertical: true) }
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
