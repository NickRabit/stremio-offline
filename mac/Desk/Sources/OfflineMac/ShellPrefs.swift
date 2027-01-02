import Foundation

public enum ShellLocale: String, CaseIterable, Codable, Equatable, Sendable {
    case en
    case cs
    case sk
    case de
    case es
    case fr
    case it
    case pl
    case ptBR = "pt-BR"
    case ru
}

public let SHELL_LOCALES = ShellLocale.allCases

public struct ShellPrefs: Equatable, Sendable {
    public var locale: ShellLocale?
    public var checkUpdates: Bool
    public var trayNoticeShown: Bool
    private var preserved: Data?

    public init(locale: ShellLocale? = nil, checkUpdates: Bool = true, trayNoticeShown: Bool = false) {
        self.locale = locale
        self.checkUpdates = checkUpdates
        self.trayNoticeShown = trayNoticeShown
        preserved = nil
    }

    public static func read(_ directory: URL) -> ShellPrefs {
        let file = directory.appendingPathComponent("shell-prefs.json")
        guard let data = try? Data(contentsOf: file),
              let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
              let body = value as? [String: Any] else { return ShellPrefs() }
        let locale = (body["locale"] as? String).flatMap(ShellLocale.init(rawValue:))
        var prefs = ShellPrefs(
            locale: locale,
            checkUpdates: boolean(body["checkUpdates"]) != false,
            trayNoticeShown: boolean(body["trayNoticeShown"]) == true
        )
        prefs.preserved = data
        return prefs
    }

    public static func readSync(_ directory: URL) -> ShellPrefs {
        read(directory)
    }

    public func write(_ directory: URL) throws {
        var body: [String: Any] = [:]
        if let preserved,
           let value = try? JSONSerialization.jsonObject(with: preserved),
           let existing = value as? [String: Any] {
            body = existing
        }
        if let locale {
            body["locale"] = locale.rawValue
        } else {
            body["locale"] = NSNull()
        }
        body["checkUpdates"] = checkUpdates
        body["trayNoticeShown"] = trayNoticeShown
        var data = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys, .withoutEscapingSlashes])
        data.append(0x0a)
        try StoredFile.write(data, to: directory.appendingPathComponent("shell-prefs.json"))
    }

    public static func effectiveLocale(choice: ShellLocale?, systemLocale: String) -> ShellLocale {
        if let choice { return choice }
        let tag = systemLocale.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        if let exact = SHELL_LOCALES.first(where: { $0.rawValue.lowercased() == tag }) {
            return exact
        }
        let language = tag.split(separator: "-", maxSplits: 1).first.map(String.init) ?? ""
        return SHELL_LOCALES.first {
            $0.rawValue.lowercased().split(separator: "-", maxSplits: 1).first.map(String.init) == language
        } ?? .en
    }

    public static func == (lhs: ShellPrefs, rhs: ShellPrefs) -> Bool {
        lhs.locale == rhs.locale
            && lhs.checkUpdates == rhs.checkUpdates
            && lhs.trayNoticeShown == rhs.trayNoticeShown
    }
}
