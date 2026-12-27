import OfflineCore
import OfflinePhone
import SwiftUI

struct Face: View {
    let name: String
    let avatar: JSON
    let base: String
    var size: CGFloat = 32
    @State private var preset: SvgPicture?
    @State private var failed = false

    var body: some View {
        ZStack {
            switch kind {
            case .custom(let url):
                AsyncImage(url: url) { phase in
                    if let image = phase.image {
                        image.resizable().scaledToFill()
                    } else {
                        initial
                    }
                }
            case .preset(let path):
                Group {
                    if let preset {
                        Picture(picture: preset)
                            .padding(size * 0.06)
                    } else {
                        Color.clear
                    }
                }
                .task(id: path) { await load(path) }
            case .initial:
                initial
            }
        }
        .frame(width: size, height: size)
        .background(kind.isInitial ? Color.clear : Shade.panel2.color)
        .clipShape(Circle())
        .accessibilityHidden(true)
    }

    private var initial: some View {
        Text(String(name.trimmingCharacters(in: .whitespacesAndNewlines).prefix(1)).uppercased())
            .font(.system(size: max(10, (size * 0.44).rounded()), weight: .heavy))
            .foregroundStyle(Shade.text.color)
            .lineLimit(1)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(Color(rgb: UInt32(Profile.color(name))))
    }

    private enum Kind {
        case custom(URL?)
        case preset(String)
        case initial

        var isInitial: Bool {
            if case .initial = self { true } else { false }
        }
    }

    private var kind: Kind {
        if failed { return .initial }
        guard let picture = Profile.picture(avatar) else { return .initial }
        if picture.drawn { return .preset(picture.path) }
        return .custom(URL(string: picture.path) ??
                       URL(string: picture.path, relativeTo: URL(string: base))?.absoluteURL)
    }

    @MainActor private func load(_ path: String) async {
        guard let url = URL(string: path, relativeTo: URL(string: base))?.absoluteURL,
              let (data, _) = try? await URLSession.shared.data(from: url),
              let picture = SvgPicture(data) else {
            failed = true
            return
        }
        preset = picture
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
