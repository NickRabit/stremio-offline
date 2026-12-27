import OfflinePhone
import SwiftUI

enum SVGPath {
    static func draw(_ source: String, in rect: CGRect, side: CGFloat = 24) -> Path {
        let tokens = source.matches(of: #/[MLCZmlcz]|[-+]?(?:\d+\.\d*|\.\d+|\d+)(?:[eE][-+]?\d+)?/#)
            .map { String($0.output) }
        var path = Path()
        var index = 0
        var command: Character = "M"
        var point = CGPoint.zero
        var start = CGPoint.zero
        let sx = rect.width / side
        let sy = rect.height / side

        func number() -> CGFloat {
            guard index < tokens.count, let value = Double(tokens[index]) else { return 0 }
            index += 1
            return CGFloat(value)
        }
        func placed(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
            CGPoint(x: rect.minX + x * sx, y: rect.minY + y * sy)
        }

        while index < tokens.count {
            if tokens[index].count == 1, let first = tokens[index].first, first.isLetter {
                command = first
                index += 1
            }
            let relative = command.isLowercase
            switch command.uppercased() {
            case "M":
                let one = CGPoint(x: number(), y: number())
                point = relative ? CGPoint(x: point.x + one.x, y: point.y + one.y) : one
                start = point
                path.move(to: placed(point.x, point.y))
                command = relative ? "l" : "L"
            case "L":
                let one = CGPoint(x: number(), y: number())
                point = relative ? CGPoint(x: point.x + one.x, y: point.y + one.y) : one
                path.addLine(to: placed(point.x, point.y))
            case "C":
                let one = CGPoint(x: number(), y: number())
                let two = CGPoint(x: number(), y: number())
                let three = CGPoint(x: number(), y: number())
                if relative {
                    path.addCurve(to: placed(point.x + three.x, point.y + three.y),
                                  control1: placed(point.x + one.x, point.y + one.y),
                                  control2: placed(point.x + two.x, point.y + two.y))
                    point = CGPoint(x: point.x + three.x, y: point.y + three.y)
                } else {
                    path.addCurve(to: placed(three.x, three.y), control1: placed(one.x, one.y),
                                  control2: placed(two.x, two.y))
                    point = three
                }
            case "Z":
                path.closeSubpath()
                point = start
            default:
                index += 1
            }
        }
        return path
    }
}

struct IconView: View {
    let icon: Icon
    var size: CGFloat = 20
    var color: Color = Shade.muted.color

    var body: some View {
        Canvas { context, canvas in
            let box = CGRect(x: (canvas.width - size) / 2, y: (canvas.height - size) / 2,
                             width: size, height: size)
            let style = StrokeStyle(lineWidth: size * 2 / 24, lineCap: .round, lineJoin: .round)
            context.stroke(SVGPath.draw(icon.path, in: box), with: .color(color), style: style)
            if let filled = icon.filled {
                context.fill(SVGPath.draw(filled, in: box), with: .color(color))
            }
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}
