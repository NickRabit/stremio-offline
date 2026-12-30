import ImageIO
import OfflineCore
import SwiftUI
import UIKit

/// Pictures from the server, made no larger than they are drawn.
final class Pictures: @unchecked Sendable {
    struct Key: Hashable, Sendable {
        let scope: PictureScope
        let path: String
        let side: Int
    }

    private struct FileKey: Hashable, Sendable {
        let scope: PictureScope
        let path: String
    }

    private final class Boxed<Key: Hashable>: NSObject {
        let key: Key

        init(_ key: Key) { self.key = key }
        override func isEqual(_ object: Any?) -> Bool { (object as? Boxed)?.key == key }
        override var hash: Int { key.hashValue }
    }

    static let shared = Pictures()
    private let known = NSCache<Boxed<Key>, UIImage>()
    /// The files as they came. The backdrop of a card is the same file, only drawn larger.
    private let kept = NSCache<Boxed<FileKey>, NSData>()
    private let files = SharedWork<FileKey, Data>()
    private let pictures = SharedWork<Key, UIImage>()

    init() { (known.totalCostLimit, kept.totalCostLimit) = (96 << 20, 16 << 20) }

    private func key(_ path: String, _ side: CGFloat, _ scope: PictureScope) -> Key {
        Key(scope: scope, path: path, side: Int(side))
    }

    func ready(_ path: String, _ side: CGFloat, _ scope: PictureScope) -> UIImage? {
        known.object(forKey: Boxed(key(path, side, scope)))
    }

    func load(_ path: String, _ side: CGFloat, _ client: Client, _ scope: PictureScope) async -> UIImage? {
        let key = key(path, side, scope)
        if let known = known.object(forKey: Boxed(key)) { return known }
        return await pictures.value(key) { [self] in
            if let known = known.object(forKey: Boxed(key)) { return known }
            let file = FileKey(scope: scope, path: path)
            guard let data = await files.value(file, { [self] in
                if let kept = kept.object(forKey: Boxed(file)) { return kept as Data }
                guard !Task.isCancelled, let data = try? await client.data(path, timeout: 30), !Task.isCancelled else { return nil }
                kept.setObject(data as NSData, forKey: Boxed(file), cost: data.count)
                return data
            }) else { return nil }
            guard !Task.isCancelled else { return nil }

            let decoding = Task.detached(priority: .utility) { [self] () -> UIImage? in
                guard !Task.isCancelled else { return nil }
                guard let source = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
                let options: [CFString: Any] = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceShouldCacheImmediately: true, kCGImageSourceCreateThumbnailWithTransform: true,
                                                kCGImageSourceThumbnailMaxPixelSize: side]
                return CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary).map { UIImage(cgImage: $0) }
            }
            let picture = await withTaskCancellationHandler {
                await decoding.value
            } onCancel: {
                decoding.cancel()
            }
            guard !Task.isCancelled else { return nil }
            guard let picture else {
                // What is no picture is asked for again the next time.
                kept.removeObject(forKey: Boxed(file))
                return nil
            }
            let cost = picture.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
            known.setObject(picture, forKey: Boxed(key), cost: cost)
            return picture
        }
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
    @State private var shown: (key: Pictures.Key, picture: UIImage)?

    private var candidates: [String] {
        [path, fallback].compactMap { $0 }.reduce(into: []) { found, one in
            if !found.contains(one) { found.append(one) }
        }
    }

    private struct Request: Hashable {
        let candidates: [String]
        let scope: PictureScope
        let side: Int
    }

    private var request: Request { Request(candidates: candidates, scope: session.pictures, side: Int(side)) }

    private var picture: UIImage? {
        let scope = session.pictures
        for one in candidates {
            if let ready = Pictures.shared.ready(one, side, scope) { return ready }
        }
        guard let shown, shown.key.scope == scope, shown.key.side == Int(side), candidates.contains(shown.key.path) else { return nil }
        return shown.picture
    }

    var body: some View {
        Color.clear.overlay {
            if let picture { Image(uiImage: picture).resizable().scaledToFill() } else { empty() }
        }
        .clipped()
        .task(id: request) {
            let request = request
            guard let first = request.candidates.first else {
                if self.request == request { shown = nil }
                return
            }
            if shown?.key == Pictures.Key(scope: request.scope, path: first, side: request.side) { return }
            for one in request.candidates {
                guard !Task.isCancelled, let found = await Pictures.shared.load(one, side, session.client, request.scope) else { continue }
                guard !Task.isCancelled, self.request == request else { return }
                shown = (Pictures.Key(scope: request.scope, path: one, side: request.side), found)
                return
            }
            if !Task.isCancelled, self.request == request { shown = nil }
        }
        .accessibilityHidden(true)
    }
}

extension Artwork where Empty == EmptyView {
    init(path: String?, side: CGFloat = 660, fallback: String? = nil) { self.init(path: path, side: side, fallback: fallback) { EmptyView() } }
}
