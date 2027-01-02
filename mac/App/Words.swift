import Foundation

/// The words of menus and dialogs. They are the desktop app's own (desktop/src/i18n.ts), written into the app as it is built.
@MainActor
enum DeskWords {
    static var locale = "en"

    private static let all: [String: [String: String]] = {
        guard let file = Bundle.main.url(forResource: "strings", withExtension: "json"), let data = try? Data(contentsOf: file) else { return [:] }
        return (try? JSONDecoder().decode([String: [String: String]].self, from: data)) ?? [:]
    }()

    /// Standard commands as the system words them itself. Missing in some later system, they would be in English.
    private static let systems: [NSDictionary] = [
        "/System/Library/Frameworks/SwiftUI.framework/Resources/MainMenu.loctable",
        "/System/Library/Frameworks/AppKit.framework/Resources/MenuCommands.loctable",
    ].compactMap { NSDictionary(contentsOfFile: $0) }

    static func text(_ key: String, _ values: [String: String] = [:]) -> String {
        let words = all[locale]?[key] ?? all["en"]?[key] ?? key
        return values.reduce(words) { $0.replacingOccurrences(of: "{\($1.key)}", with: $1.value) }
    }

    /// `key` is the English wording; `%@` in it is the app's name.
    static func system(_ key: String) -> String {
        let language = locale == "pt-BR" ? "pt" : locale
        let words = systems.lazy.compactMap { ($0[language] as? NSDictionary)?[key] as? String }.first ?? key
        return words.replacingOccurrences(of: "%@", with: Self.app)
    }

    static let app = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "Stremio Offline"
}
