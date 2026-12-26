import OfflineCore
import SwiftUI

/// The picture of an account, or its first letter on a colour of its own.
struct Face: View {
    let name: String
    let avatar: JSON
    let client: Client
    var size = 22.0
    var back: AnyShapeStyle?
    @State private var drawing: SvgPicture?
    @State private var photo: UIImage?

    var body: some View {
        let room = CGSize(width: size.dp, height: size.dp)
        ZStack {
            if let photo {
                Image(uiImage: photo).resizable().scaledToFill()
            } else if let drawing {
                Tone.panel2.color
                Drawn(picture: drawing).frame(width: room.width * 0.72, height: room.height * 0.72)
            } else {
                Rectangle().fill(back ?? AnyShapeStyle(color))
                Text(name.prefix(1).uppercased()).font(.system(size: room.width / 2.4, weight: .heavy)).foregroundStyle(.white)
            }
        }
        .frame(width: room.width, height: room.height).clipShape(Circle())
        .task(id: Profile.picture(avatar)?.path) {
            (drawing, photo) = (nil, nil)
            guard let (path, drawn) = Profile.picture(avatar) else { return }
            if drawn { drawing = await Drawings.shared.load(path, client) } else { photo = await Pictures.shared.load(path, room.width, client) }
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
    static let shared = Drawings()
    private var known: [String: SvgPicture] = [:]

    func load(_ path: String, _ client: Client) async -> SvgPicture? {
        if let ready = known[path] { return ready }
        guard let data = try? await client.data(path), let made = SvgPicture(data) else { return nil }
        known[path] = made
        return made
    }
}
