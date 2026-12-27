import Foundation

/// A simple drawing: filled shapes, as the pictures of accounts are made. tvOS cannot open SVG by itself.
public final class SvgPicture: NSObject, XMLParserDelegate, @unchecked Sendable {
    public struct Shape: Equatable, Sendable {
        /// 0xRRGGBB.
        public let fill: Int
        public let evenOdd: Bool
        /// Absolute M, L, C and Z commands, the way the icons are written.
        public let path: String
    }

    public private(set) var shapes: [Shape] = []
    public private(set) var side = 32.0
    private var inherited: [String?] = [nil]

    public init?(_ data: Data) {
        super.init()
        let parser = XMLParser(data: data)
        parser.delegate = self
        guard parser.parse(), !shapes.isEmpty else { return nil }
    }

    public func parser(_ parser: XMLParser, didStartElement name: String, namespaceURI: String?, qualifiedName: String?, attributes: [String: String] = [:]) {
        let fill = attributes["fill"] ?? inherited.last ?? nil
        inherited.append(fill)
        if name == "svg", let box = attributes["viewBox"]?.split(separator: " "), box.count == 4 { side = Double(box[2]) ?? side }
        var path = attributes["d"]
        if name == "circle", let x = attributes["cx"], let y = attributes["cy"], let r = attributes["r"].flatMap(Double.init) { path = "M\(x) \(y)m\(-r) 0a\(r) \(r) 0 1 0 \(2 * r) 0a\(r) \(r) 0 1 0 \(-2 * r) 0z" }
        guard let path, let color = Self.color(fill ?? "#000") else { return }
        shapes.append(Shape(fill: color, evenOdd: attributes["fill-rule"] == "evenodd", path: SvgPath.absolute(path)))
    }

    public func parser(_ parser: XMLParser, didEndElement name: String, namespaceURI: String?, qualifiedName: String?) { inherited.removeLast() }

    private static func color(_ text: String) -> Int? {
        guard text.hasPrefix("#") else { return nil }
        let digits = String(text.dropFirst())
        return Int(digits.count == 3 ? digits.map { "\($0)\($0)" }.joined() : digits, radix: 16)
    }
}

/// Rewrites the commands of a path as absolute moves, lines and curves.
enum SvgPath {
    private struct Point { var x, y: Double }

    static func absolute(_ text: String) -> String {
        let bytes = Array(text.utf8)
        var at = 0, out: [String] = [], now = Point(x: 0, y: 0), first = now, bend: Point?, kind = UInt8(ascii: "M"), last = kind

        func skip() { while at < bytes.count, [32, 44, 10, 9, 13].contains(bytes[at]) { at += 1 } }
        func more() -> Bool { skip(); return at < bytes.count && !(bytes[at] >= 65 && bytes[at] != 101 && bytes[at] != 69) }
        func number() -> Double {
            skip()
            let from = at
            var dot = false, power = false
            while at < bytes.count {
                let one = bytes[at]
                if one == 45 || one == 43 { if at != from, ![101, 69].contains(bytes[at - 1]) { break } } else if one == 46 { if dot || power { break }; dot = true } else if one == 101 || one == 69 { power = true } else if one < 48 || one > 57 { break }
                at += 1
            }
            return Double(String(decoding: bytes[from..<at], as: UTF8.self)) ?? 0
        }
        /// A flag of an arc is one digit, even with nothing after it.
        func flag() -> Bool { skip(); at += 1; return at <= bytes.count && bytes[at - 1] == 49 }
        func say(_ command: String, _ points: Point...) { out.append(([command] + points.flatMap { [String($0.x), String($0.y)] }).joined(separator: " ")) }

        while at < bytes.count {
            skip()
            guard at < bytes.count else { break }
            if !more() { kind = bytes[at]; at += 1 } else if kind | 32 == 122 { break }
            let relative = kind >= 97, start = now
            func point() -> Point { let x = number(), y = number(); return relative ? Point(x: start.x + x, y: start.y + y) : Point(x: x, y: y) }
            func mirrored(_ kinds: String) -> Point { bend.flatMap { kinds.utf8.contains(last | 32) ? Point(x: 2 * start.x - $0.x, y: 2 * start.y - $0.y) : nil } ?? start }
            switch kind | 32 {
            case UInt8(ascii: "m"):
                now = point(); first = now; say("M", now)
                last = kind
                // Further pairs are lines.
                kind = relative ? UInt8(ascii: "l") : UInt8(ascii: "L")
                continue
            case UInt8(ascii: "l"): now = point(); say("L", now)
            case UInt8(ascii: "h"): now.x = number() + (relative ? start.x : 0); say("L", now)
            case UInt8(ascii: "v"): now.y = number() + (relative ? start.y : 0); say("L", now)
            case UInt8(ascii: "c"): let one = point(), other = point(); now = point(); bend = other; say("C", one, other, now)
            case UInt8(ascii: "s"): let one = mirrored("cs"), other = point(); now = point(); bend = other; say("C", one, other, now)
            case UInt8(ascii: "q"), UInt8(ascii: "t"):
                let pull = kind | 32 == UInt8(ascii: "q") ? point() : mirrored("qt")
                now = point(); bend = pull
                say("C", Point(x: start.x + (pull.x - start.x) * 2 / 3, y: start.y + (pull.y - start.y) * 2 / 3), Point(x: now.x + (pull.x - now.x) * 2 / 3, y: now.y + (pull.y - now.y) * 2 / 3), now)
            case UInt8(ascii: "a"):
                let rx = abs(number()), ry = abs(number()), turn = number() * .pi / 180, large = flag(), sweep = flag()
                now = point()
                arc(from: start, to: now, rx, ry, turn, large, sweep) { say("C", $0, $1, $2) }
            case UInt8(ascii: "z"): now = first; out.append("Z")
            default: return out.joined(separator: " ")
            }
            last = kind
        }
        return out.joined(separator: " ")
    }

    /// An arc of an ellipse as curves of at most a quarter turn, after the SVG specification (B.2.4).
    private static func arc(from: Point, to: Point, _ wide: Double, _ tall: Double, _ turn: Double, _ large: Bool, _ sweep: Bool, _ curve: (Point, Point, Point) -> Void) {
        if from.x == to.x, from.y == to.y { return }
        if wide == 0 || tall == 0 { return curve(from, to, to) }
        let (c, s) = (cos(turn), sin(turn)), dx = (from.x - to.x) / 2, dy = (from.y - to.y) / 2, x = c * dx + s * dy, y = c * dy - s * dx
        let grow = max(1, sqrt(x * x / (wide * wide) + y * y / (tall * tall))), rx = wide * grow, ry = tall * grow
        let below = rx * rx * y * y + ry * ry * x * x, reach = sqrt(max(0, (rx * rx * ry * ry - below) / below)) * (large == sweep ? -1 : 1)
        let mx = reach * rx * y / ry, my = -reach * ry * x / rx
        let middle = Point(x: c * mx - s * my + (from.x + to.x) / 2, y: s * mx + c * my + (from.y + to.y) / 2)
        let begin = atan2((y - my) / ry, (x - mx) / rx)
        var sum = atan2((-y - my) / ry, (-x - mx) / rx) - begin
        if sweep, sum < 0 { sum += 2 * .pi } else if !sweep, sum > 0 { sum -= 2 * .pi }
        let count = max(1, Int((abs(sum) / (.pi / 2) - 1e-9).rounded(.up))), part = sum / Double(count), pull = 4 / 3 * tan(part / 4)
        func place(_ a: Double, _ b: Double) -> Point { Point(x: middle.x + c * rx * a - s * ry * b, y: middle.y + s * rx * a + c * ry * b) }
        for step in 0..<count {
            let a = begin + part * Double(step), b = a + part
            curve(place(cos(a) - pull * sin(a), sin(a) + pull * cos(a)), place(cos(b) + pull * sin(b), sin(b) - pull * cos(b)), step == count - 1 ? to : place(cos(b), sin(b)))
        }
    }
}
