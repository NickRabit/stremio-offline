import Foundation
import os

/// The words of the app in one language, generated from the Android TV app.
public struct Texts: Sendable {
    public static let languages = ["en", "cs", "de", "es", "fr", "it", "pl", "pt-BR", "ru", "sk"]
    private static let source = OSAllocatedUnfairLock(initialState: Bundle.module)

    public let language: String
    private let known: [String: String]
    private let english: [String: String]

    public init(_ wanted: String) {
        language = Self.closest(wanted)
        let bundle = Self.source.withLock { $0 }
        english = Self.read("en", from: bundle)
        known = language == "en" ? english : Self.read(language, from: bundle)
    }

    public static func read(from bundle: Bundle) {
        source.withLock { $0 = bundle }
    }

    /// The language of the app nearest to `wanted`, a code such as "cs-CZ".
    public static func closest(_ wanted: String) -> String {
        if let same = languages.first(where: { $0.lowercased() == wanted.lowercased() }) { return same }
        let short = wanted.lowercased().prefix { $0 != "-" && $0 != "_" }
        return languages.first { $0.lowercased().prefix { $0 != "-" } == short } ?? "en"
    }

    private static func read(_ language: String, from bundle: Bundle) -> [String: String] {
        guard let url = bundle.url(forResource: "texts-\(language)", withExtension: "json"),
              let data = try? Data(contentsOf: url) else { return [:] }
        return (try? JSONDecoder().decode([String: String].self, from: data)) ?? [:]
    }

    public var locale: Locale { Locale(identifier: language) }
    public var decimalComma: Bool { locale.decimalSeparator == "," }

    /// "12 tis." for a count nobody reads to the last digit.
    public func compact(_ number: Int) -> String {
        number.formatted(.number.notation(.compactName).precision(.fractionLength(0...1)).locale(locale))
    }

    public func has(_ key: String) -> Bool { known[key] != nil || english[key] != nil }

    /// A text by its key, with `%1$s` and the like filled in.
    public func callAsFunction(_ key: String, _ values: CustomStringConvertible...) -> String {
        Self.fill(known[key] ?? english[key] ?? key, values)
    }

    /// A text that counts something, in the form the language wants.
    public func count(_ key: String, _ number: Int, _ values: CustomStringConvertible...) -> String {
        let form = Self.form(number, language)
        let said = known["\(key)#\(form)"] ?? known["\(key)#other"] ?? english["\(key)#other"] ?? key
        return Self.fill(said, values.isEmpty ? [number] : values)
    }

    static func fill(_ text: String, _ values: [CustomStringConvertible]) -> String {
        var out = text
        for (at, value) in values.enumerated() {
            for kind in ["s", "d"] { out = out.replacingOccurrences(of: "%\(at + 1)$\(kind)", with: value.description) }
        }
        return out.replacingOccurrences(of: "%%", with: "%")
    }

    static func form(_ number: Int, _ language: String) -> String {
        let ones = number % 10, tens = number % 100
        switch language {
        case "cs", "sk": return number == 1 ? "one" : (2...4).contains(number) ? "few" : "other"
        case "pl": return number == 1 ? "one" : (2...4).contains(ones) && !(12...14).contains(tens) ? "few" : "many"
        case "ru": return ones == 1 && tens != 11 ? "one" : (2...4).contains(ones) && !(12...14).contains(tens) ? "few" : "many"
        case "fr", "pt-BR": return number < 2 ? "one" : "other"
        default: return number == 1 ? "one" : "other"
        }
    }
}
