import Foundation

/// An answer of the server, read without failing on a field that is missing or of another kind:
/// older and newer servers must both work.
public enum JSON: Equatable, Sendable {
    case null
    case bool(Bool)
    case number(Double)
    case string(String)
    case array([JSON])
    case object([String: JSON])

    public init(data: Data) throws {
        self.init(try JSONSerialization.jsonObject(with: data, options: .fragmentsAllowed))
    }

    public init(_ value: Any?) {
        switch value {
        case let value as JSON: self = value
        case let value as NSNumber:
            self = CFGetTypeID(value) == CFBooleanGetTypeID() ? .bool(value.boolValue) : .number(value.doubleValue)
        case let value as String: self = .string(value)
        case let value as [Any]: self = .array(value.map { JSON($0) })
        case let value as [String: Any]: self = .object(value.mapValues { JSON($0) })
        default: self = .null
        }
    }

    public subscript(name: String) -> JSON {
        if case .object(let fields) = self { return fields[name] ?? .null }
        return .null
    }

    public var isNull: Bool { self == .null }
    public var isObject: Bool { fields != nil }
    public var fields: [String: JSON]? { if case .object(let value) = self { return value } else { return nil } }
    public var list: [JSON]? { if case .array(let value) = self { return value } else { return nil } }
    /// The items of a list; nothing for anything else.
    public var items: [JSON] { list ?? [] }
    public var bool: Bool? { if case .bool(let value) = self { return value } else { return nil } }
    public var isTrue: Bool { bool == true }
    public var double: Double? { if case .number(let value) = self, value.isFinite { return value } else { return nil } }
    public var int: Int? { double.flatMap { $0 == $0.rounded() && abs($0) < 1e15 ? Int($0) : nil } }
    public var string: String? { if case .string(let value) = self { return value } else { return nil } }
    /// A text with something in it.
    public var text: String? { string.flatMap { $0.trimmed.isEmpty ? nil : $0 } }
    /// A text or a number as a text; nothing for the rest.
    public var words: String { string ?? int.map(String.init) ?? double.map { "\($0)" } ?? "" }

    public var raw: Any {
        switch self {
        case .null: return NSNull()
        case .bool(let value): return value
        case .number(let value): return int ?? value
        case .string(let value): return value
        case .array(let value): return value.map(\.raw)
        case .object(let value): return value.mapValues(\.raw)
        }
    }

    public var data: Data { (try? JSONSerialization.data(withJSONObject: raw, options: [.fragmentsAllowed, .sortedKeys])) ?? Data() }

    public func with(_ name: String, _ value: JSON) -> JSON {
        guard case .object(var known) = self else { return self }
        known[name] = value
        return .object(known)
    }
}

extension JSON: ExpressibleByStringLiteral, ExpressibleByIntegerLiteral, ExpressibleByFloatLiteral, ExpressibleByBooleanLiteral,
    ExpressibleByArrayLiteral, ExpressibleByDictionaryLiteral, ExpressibleByNilLiteral {
    public init(stringLiteral value: String) { self = .string(value) }
    public init(integerLiteral value: Int) { self = .number(Double(value)) }
    public init(floatLiteral value: Double) { self = .number(value) }
    public init(booleanLiteral value: Bool) { self = .bool(value) }
    public init(arrayLiteral elements: JSON...) { self = .array(elements) }
    public init(dictionaryLiteral elements: (String, JSON)...) { self = .object(Dictionary(elements, uniquingKeysWith: { $1 })) }
    public init(nilLiteral: ()) { self = .null }
}

extension String {
    var trimmed: String { trimmingCharacters(in: .whitespacesAndNewlines) }

    /// Every match of `pattern`, each as its groups; group 0 is the whole match.
    func matches(_ pattern: String) -> [[String?]] {
        guard let expression = Expressions.shared[pattern] else { return [] }
        return expression.matches(in: self, range: NSRange(startIndex..., in: self)).map { found in
            (0..<found.numberOfRanges).map { Range(found.range(at: $0), in: self).map { String(self[$0]) } }
        }
    }

    func match(_ pattern: String) -> [String?]? { matches(pattern).first }

    func replacing(_ pattern: String, with text: String) -> String {
        guard let expression = Expressions.shared[pattern] else { return self }
        return expression.stringByReplacingMatches(in: self, range: NSRange(startIndex..., in: self), withTemplate: text)
    }
}

private final class Expressions: @unchecked Sendable {
    static let shared = Expressions()
    private let lock = NSLock()
    private var known: [String: NSRegularExpression] = [:]

    subscript(pattern: String) -> NSRegularExpression? {
        lock.withLock {
            if let found = known[pattern] { return found }
            let made = try? NSRegularExpression(pattern: pattern, options: .caseInsensitive)
            known[pattern] = made
            return made
        }
    }
}
