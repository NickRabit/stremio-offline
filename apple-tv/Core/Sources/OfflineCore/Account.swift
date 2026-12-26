import Foundation

/// Who is signed in and what they may see.
public struct Account: Equatable, Sendable {
    public enum Section: String, CaseIterable, Sendable {
        case search, home, catalog, library, resume, favorites, lists, downloads, account
    }

    public let raw: JSON
    public init(_ raw: JSON) { self.raw = raw }

    public var name: String { raw["username"].string ?? "" }
    public var avatar: JSON { raw["avatar"] }
    /// The device can come back to this account without a new sign-in.
    public var knowsDevice: Bool { raw["deviceCredential"].isTrue }
    /// The picture of the account opens the profiles; everybody else gets the settings.
    public var opensProfiles: Bool { canSwitch || isChild }
    public func with(avatar: JSON) -> Account { Account(raw.with("avatar", avatar)) }
    public var isChild: Bool { raw["child"].isTrue }
    public var canSwitch: Bool { raw["canSwitch"].isTrue }
    public var isAdmin: Bool { raw["role"].string == "admin" }
    /// Has to be finished on the web before anything else answers.
    public var unfinished: String? {
        raw["setup"].isTrue ? "setup" : raw["mustChangePassword"].isTrue ? "password" : raw["twoFactorSetupRequired"].isTrue ? "second-factor" : nil
    }
    public var seesCatalogue: Bool { !isChild || raw["catalogue"].isTrue }

    public var sections: [Section] {
        isChild ? [.search, .home] + (seesCatalogue ? [.catalog] : []) + [.library] : Section.allCases.filter { $0 != .account }
    }

    // What the title page offers.
    public var seesExtras: Bool { !isChild }
    public var savesToLibrary: Bool { !isChild }
    public func stars(_ inCatalogue: Bool) -> Bool { seesCatalogue || !inCatalogue }
}

/// The account's settings the app acts on.
public struct Preferences: Equatable, Sendable {
    public let raw: JSON
    public init(_ raw: JSON = .null) { self.raw = raw }

    /// Out of an answer that may wrap them.
    public init(answer: JSON) { raw = answer["settings"].isObject ? answer["settings"] : answer }

    public var language: String? { raw["uiLanguage"].text }
    /// The page the app opens on.
    public var start: Account.Section { ["library": .library, "catalog": .catalog][raw["startView"].words] ?? .home }
    public var hidesSpoilers: Bool { raw["hideSpoilers"].isTrue }
    public var skipsSegments: Bool { raw["skipSegmentsAuto"].isTrue }
    public var upNextAt: String { raw["upNextAt"].string.flatMap { Segments.points[$0] == nil ? nil : $0 } ?? "end" }
    /// OK on a card of Continue watching plays at once instead of opening the title.
    public var resumePlays: Bool { raw["resumeOpen"].string == "play" }
    /// How many episodes may follow one another before the question; nothing when it is off.
    public var stillWatching: Int? {
        let said = raw["stillWatching"].words
        return said == "off" ? nil : ["2", "3", "4", "5"].contains(said) ? Int(said) : 3
    }

    public func asksStillWatching(_ followed: Int) -> Bool { stillWatching.map { followed + 1 >= $0 } ?? false }
}
