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
    var fallback: String? = nil
    @ViewBuilder var empty: () -> Empty
    @Environment(Session.self) private var session
    @State private var shown: (path: String, picture: UIImage)?

    private var candidates: [String] {
        [path, fallback].compactMap { $0 }.reduce(into: []) { found, one in
            if !found.contains(one) { found.append(one) }
        }
    }

    private var picture: UIImage? {
        for one in candidates {
            if let ready = Pictures.shared.ready(one, side) { return ready }
        }
        guard let shown, candidates.contains(shown.path) else { return nil }
        return shown.picture
    }

    var body: some View {
        Color.clear.overlay {
            if let picture { Image(uiImage: picture).resizable().scaledToFill() } else { empty() }
        }
        .clipped()
        .task(id: candidates) {
            guard let first = candidates.first else { shown = nil; return }
            if shown?.path == first, shown?.picture != nil { return }
            for one in candidates {
                guard !Task.isCancelled, let found = await Pictures.shared.load(one, side, session.client) else { continue }
                guard !Task.isCancelled else { return }
                shown = (one, found)
                return
            }
            shown = nil
        }
        .accessibilityHidden(true)
    }
}

extension Artwork where Empty == EmptyView {
    init(path: String?, side: CGFloat = 660, fallback: String? = nil) { self.init(path: path, side: side, fallback: fallback) { EmptyView() } }
}
