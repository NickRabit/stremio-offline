import OfflineCore
import OfflinePhone
import SwiftUI
#if canImport(UIKit)
import UIKit
#endif

struct Face: View {
    let name: String
    let avatar: JSON
    let client: Client
    var size: CGFloat = 32
    @State private var loaded: FacePicture?

    var body: some View {
        let path = Profile.picture(avatar)?.path
        ZStack {
            switch path.flatMap({ FacePictures.kept[client.address.base + $0] }) ?? (path == nil ? nil : loaded) {
            case .photo(let image):
                Image(uiImage: image).resizable().scaledToFill()
            case .drawing(let picture):
                Shade.panel2.color
                Picture(picture: picture).padding(size * 0.06)
            case nil:
                initial
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
        .task(id: path) {
            loaded = nil
            guard let picture = Profile.picture(avatar) else { return }
            loaded = await FacePictures.load(picture.path, drawn: picture.drawn, client)
        }
    }

    private var initial: some View {
        Text(String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1)).uppercased())
            .font(.system(size: max(10, (size * 0.44).rounded()), weight: .heavy))
            .foregroundStyle(Shade.text.color)
            .lineLimit(1)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(rgb: UInt32(Profile.color(name))))
    }
}

private enum FacePicture {
    case photo(UIImage)
    case drawing(SvgPicture)
}

/// Kept while the app runs, so that a menu opens with its faces. An uploaded picture has its version in its address.
@MainActor private enum FacePictures {
    static var kept: [String: FacePicture] = [:]

    static func load(_ path: String, drawn: Bool, _ client: Client) async -> FacePicture? {
        let key = client.address.base + path
        if let picture = kept[key] { return picture }
        guard let data = try? await client.data(path) else { return nil }
        let picture = drawn ? SvgPicture(data).map(FacePicture.drawing) : UIImage(data: data).map(FacePicture.photo)
        if let picture { kept[key] = picture }
        return picture
    }
}

private struct Picture: View {
    let picture: SvgPicture

    var body: some View {
        Canvas { context, size in
            let box = CGRect(origin: .zero, size: size)
            for shape in picture.shapes {
                context.fill(SVGPath.draw(shape.path, in: box, side: CGFloat(picture.side)),
                             with: .color(Color(rgb: UInt32(shape.fill))),
                             style: FillStyle(eoFill: shape.evenOdd))
            }
        }
    }
}
