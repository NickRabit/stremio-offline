import OfflineCore
import SwiftUI

/// The picture of an account, or its first letter on a colour of its own.
struct Face: View {
    let name: String
    let avatar: JSON
    let client: Client
    var size = 22.0
    var back: AnyShapeStyle?
    var scope: PictureScope?
    @State private var shown: (request: Request, value: Shown)?

    private struct Request: Hashable {
        let scope: PictureScope
        let path: String
        let drawn: Bool
        let side: Int
    }

    private enum Shown {
        case drawing(SvgPicture)
        case photo(UIImage)
    }

    private func request(_ room: CGSize) -> Request? {
        guard let (path, drawn) = Profile.picture(avatar) else { return nil }
        return Request(scope: scope ?? PictureScope(client.address, nil), path: path, drawn: drawn, side: Int(room.width))
    }

    var body: some View {
        let room = CGSize(width: size.dp, height: size.dp)
        let request = request(room)
        let value = shown?.request == request ? shown?.value : nil
        ZStack {
            if case .photo(let photo)? = value {
                Image(uiImage: photo).resizable().scaledToFill()
            } else if case .drawing(let drawing)? = value {
                Tone.panel2.color
                Drawn(picture: drawing).frame(width: room.width * 0.72, height: room.height * 0.72)
            } else {
                Rectangle().fill(back ?? AnyShapeStyle(color))
                Text(name.prefix(1).uppercased()).font(.system(size: room.width / 2.4, weight: .heavy)).foregroundStyle(.white)
            }
        }
        .frame(width: room.width, height: room.height).clipShape(Circle())
        .task(id: request) {
            guard let request else {
                shown = nil
                return
            }
            let value: Shown?
            if request.drawn {
                value = await Drawings.shared.load(request.path, client, request.scope).map(Shown.drawing)
            } else {
                value = await Pictures.shared.load(request.path, CGFloat(request.side), client, request.scope).map(Shown.photo)
            }
            guard !Task.isCancelled, request == self.request(room) else { return }
            shown = value.map { (request, $0) }
        }
        .accessibilityHidden(true)
    }

    private var color: Color {
        let value = Profile.color(name)
        return Color(.sRGB, red: Double(value >> 16) / 255, green: Double(value >> 8 & 255) / 255, blue: Double(value & 255) / 255)
    }
}

private struct Drawn: View {
    let picture: SvgPicture
    var body: some View {
        Canvas { context, size in
            context.scaleBy(x: size.width / picture.side, y: size.height / picture.side)
            for shape in picture.shapes {
                let color = Color(.sRGB, red: Double(shape.fill >> 16) / 255, green: Double(shape.fill >> 8 & 255) / 255, blue: Double(shape.fill & 255) / 255)
                context.fill(Drawing.path(shape.path), with: .color(color), style: FillStyle(eoFill: shape.evenOdd))
            }
        }
    }
}

/// Drawings from the server that have been read.
@MainActor private final class Drawings {
    private struct Key: Hashable, Sendable {
        let scope: PictureScope
        let path: String
    }

    static let shared = Drawings()
    private var known: [Key: SvgPicture] = [:]
    private let reads = SharedWork<Key, SvgPicture>()

    func load(_ path: String, _ client: Client, _ scope: PictureScope) async -> SvgPicture? {
        let key = Key(scope: scope, path: path)
        if let ready = known[key] { return ready }
        let made = await reads.value(key) {
            guard !Task.isCancelled, let data = try? await client.data(path), !Task.isCancelled else { return nil }
            return SvgPicture(data)
        }
        guard !Task.isCancelled, let made else { return nil }
        if known.count >= 200 { known.removeAll() }
        known[key] = made
        return made
    }
}
