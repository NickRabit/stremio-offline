import OfflineCore
import SwiftUI

extension Tone {
    var color: Color { Color(.sRGB, red: Double(rawValue >> 16 & 255) / 255, green: Double(rawValue >> 8 & 255) / 255, blue: Double(rawValue & 255) / 255, opacity: Double(rawValue >> 24 & 255) / 255) }
}

/// Sizes are those of the Android TV app, whose screen is 960 by 540; ours has twice as many points.
extension CGFloat { var dp: CGFloat { self * 2 } }
extension Int { var dp: CGFloat { CGFloat(self) * 2 } }
extension Double { var dp: CGFloat { CGFloat(self) * 2 } }

enum Look {
    static let sideEdge = 48.dp, topEdge = 27.dp
    static let accent = LinearGradient(colors: [Tone.accent.color, Tone.accent2.color], startPoint: .leading, endPoint: .trailing)
    static let panel = LinearGradient(colors: [Tone.panel.color, Color(red: 0x11 / 255, green: 0x16 / 255, blue: 0x1E / 255)], startPoint: .top, endPoint: .bottom)
}

extension View {
    func type(_ size: Double, _ weight: Font.Weight = .regular, _ tone: Tone = .text, tracking: Double = 0, line: Double? = nil) -> some View {
        font(.system(size: size.dp, weight: weight)).foregroundStyle(tone.color).tracking(tracking.dp)
            .lineSpacing(line.map { max(0, ($0 - size * 1.2).dp) } ?? 0)
    }

    /// The dark background with its glow in the upper right.
    func appBackground() -> some View {
        background {
            ZStack {
                Tone.bg.color
                GeometryReader { room in
                    RadialGradient(colors: [Color(red: 0x25 / 255, green: 0x20 / 255, blue: 0x31 / 255).opacity(0.33), .clear], center: UnitPoint(x: 0.78, y: -0.1), startRadius: 0, endRadius: room.size.width * 0.45)
                }
            }.ignoresSafeArea()
        }
    }

    func glow(_ on: Bool) -> some View { shadow(color: on ? Tone.accent.color.opacity(0.45) : .clear, radius: 18) }
}

/// An icon drawn from the strokes of the Android TV app.
struct Icon: View {
    let glyph: Glyph
    var size = 16.0

    init(_ glyph: Glyph, _ size: Double = 16) { (self.glyph, self.size) = (glyph, size) }

    var body: some View {
        Strokes(glyph: glyph).stroke(style: StrokeStyle(lineWidth: size.dp / 12, lineCap: .round, lineJoin: .round)).frame(width: size.dp, height: size.dp)
    }
}

private struct Strokes: Shape {
    let glyph: Glyph
    func path(in room: CGRect) -> Path {
        Drawing.path(glyph.rawValue).applying(CGAffineTransform(translationX: room.minX, y: room.minY).scaledBy(x: room.width / 24, y: room.height / 24))
    }
}

/// Reads absolute M, L, C, A and Z commands.
enum Drawing {
    nonisolated(unsafe) private static var known: [String: Path] = [:]

    static func path(_ text: String) -> Path {
        if let path = known[text] { return path }
        var path = Path(), words = text.split(separator: " ").map(String.init)[...], command = "M"
        func number() -> CGFloat { words.isEmpty ? 0 : CGFloat(Double(words.removeFirst()) ?? 0) }
        func point() -> CGPoint { let x = number(); return CGPoint(x: x, y: number()) }
        while let word = words.first {
            if Double(word) == nil { command = word; words.removeFirst() }
            switch command {
            case "M": path.move(to: point()); command = "L"
            case "L": path.addLine(to: point())
            case "C": let one = point(), other = point(); path.addCurve(to: point(), control1: one, control2: other)
            case "A": let size = point(), turn = number(), large = number() != 0, sweep = number() != 0; arc(&path, to: point(), size, turn, large, sweep)
            default: path.closeSubpath()
            }
        }
        known[text] = path
        return path
    }

    private static func arc(_ path: inout Path, to end: CGPoint, _ size: CGPoint, _ turn: CGFloat, _ large: Bool, _ sweep: Bool) {
        guard let start = path.currentPoint, start != end, size.x > 0, size.y > 0 else { return }
        // Drawn on a unit circle and squeezed back; the icons never turn their ellipses.
        let half = CGPoint(x: (start.x - end.x) / 2 / size.x, y: (start.y - end.y) / 2 / size.y), apart = half.x * half.x + half.y * half.y
        let grow = max(1, sqrt(apart)), reach = sqrt(max(0, 1 / apart - 1)) * (large == sweep ? -1 : 1)
        let middle = CGPoint(x: (start.x + end.x) / 2 / size.x + (grow > 1 ? 0 : reach * half.y), y: (start.y + end.y) / 2 / size.y - (grow > 1 ? 0 : reach * half.x))
        let from = atan2(start.y / size.y - middle.y, start.x / size.x - middle.x), to = atan2(end.y / size.y - middle.y, end.x / size.x - middle.x)
        path.addArc(center: middle, radius: grow, startAngle: .radians(from), endAngle: .radians(to), clockwise: !sweep, transform: CGAffineTransform(scaleX: size.x, y: size.y))
    }
}

/// Our mark: a circle with a triangle on a gradient.
struct BrandMark: View {
    var size = 32.0, corner = 9.0
    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: corner.dp).fill(LinearGradient(colors: [Tone.accent.color, Tone.plum.color], startPoint: .topLeading, endPoint: .bottomTrailing))
            Path { path in
                path.addEllipse(in: CGRect(x: 3, y: 3, width: 18, height: 18))
            }.applying(CGAffineTransform(scaleX: size.dp / 24, y: size.dp / 24)).stroke(.white, lineWidth: size.dp / 12)
            Path { path in
                path.addLines([CGPoint(x: 10, y: 8.5), CGPoint(x: 10, y: 15.5), CGPoint(x: 16, y: 12)])
                path.closeSubpath()
            }.applying(CGAffineTransform(scaleX: size.dp / 24, y: size.dp / 24)).fill(.white)
        }.frame(width: size.dp, height: size.dp)
    }
}
