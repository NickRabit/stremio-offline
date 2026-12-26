import ImageIO
import OfflineCore
import SwiftUI
import UIKit

/// Pictures from the server, made no larger than they are drawn.
final class Pictures: @unchecked Sendable {
    static let shared = Pictures()
    private let known = NSCache<NSString, UIImage>()

    init() { known.totalCostLimit = 96 << 20 }

    private func key(_ path: String, _ width: CGFloat) -> NSString { "\(Int(width)) \(path)" as NSString }
    func ready(_ path: String, _ width: CGFloat) -> UIImage? { known.object(forKey: key(path, width)) }

    func load(_ path: String, _ width: CGFloat, _ client: Client) async -> UIImage? {
        if let known = ready(path, width) { return known }
        guard let data = try? await client.data(path, timeout: 30), !Task.isCancelled else { return nil }
        let picture = await Task.detached(priority: .utility) { () -> UIImage? in
            guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
            let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceShouldCacheImmediately: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                            kCGImageSourceThumbnailMaxPixelSize: width]
            return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
        }.value
        if let picture { known.setObject(picture, forKey: key(path, width), cost: Int(picture.size.width * picture.size.height * 4)) }
        return picture
    }
}

/// A picture that fills its room; `empty` stands there while there is none.
struct Artwork<Empty: View>: View {
    let path: String?
    /// The longer side, in pixels.
    var side: CGFloat = 660
    @ViewBuilder var empty: () -> Empty
    @Environment(Session.self) private var session
    @State private var shown: (path: String, picture: UIImage)?

    private var picture: UIImage? {
        guard let path else { return nil }
        return shown?.path == path ? shown?.picture : Pictures.shared.ready(path, side)
    }

    var body: some View {
        Color.clear.overlay {
            if let picture { Image(uiImage: picture).resizable().scaledToFill() } else { empty() }
        }
        .clipped()
        .task(id: path) {
            guard let path, let found = await Pictures.shared.load(path, side, session.client) else { return }
            shown = (path, found)
        }
        .accessibilityHidden(true)
    }
}

extension Artwork where Empty == EmptyView {
    init(path: String?, side: CGFloat = 660) { self.init(path: path, side: side) { EmptyView() } }
}
