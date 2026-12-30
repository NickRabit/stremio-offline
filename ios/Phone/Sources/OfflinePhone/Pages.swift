import OfflineCore

public enum Page: String, CaseIterable, Sendable {
    case home, catalog, library, search, resume, favorites, following, lists, downloads, stats, settings

    public var title: String { self == .search ? "search_all_open" : "nav_\(rawValue)" }

    public var icon: Icon {
        switch self {
        case .home: .home
        case .catalog: .library
        case .library: .hardDrive
        case .search: .search
        case .resume: .history
        case .favorites: .star
        case .following: .bellRing
        case .lists: .listVideo
        case .downloads: .download
        case .stats: .barChart3
        case .settings: .settings
        }
    }
}

public struct Navigation: Equatable, Sendable {
    public let bar: [Page]
    public let more: [Page]
    public let side: [Page]
    public let start: Page

    public var brandLabel: String {
        switch start {
        case .home: "app_go_to_start"
        case .catalog: "app_go_to_clean_catalog"
        case .library: "app_go_to_library"
        default: "app_go_to_start"
        }
    }

    public init(account: Account, preferences: Preferences, restricted: Bool, pocket: Bool = false) {
        if pocket {
            if account.isChild {
                let pages: [Page] = [.home] + (account.seesCatalogue ? [.catalog] : []) + [.library, .downloads]
                (bar, more, side, start) = (pages, [], pages, .home)
            } else {
                let extra: [Page] = [.resume, .favorites, .lists]
                (bar, more, side, start) = ([.home, .library, .downloads], extra,
                                             [.home, .library] + extra + [.downloads], .home)
            }
            return
        }
        if account.isChild {
            let pages: [Page] = [.home] + (account.seesCatalogue ? [.catalog] : []) + [.library]
            (bar, more, side, start) = (pages, [], pages, .home)
            return
        }

        var side: [Page] = restricted ? [] : [.home]
        side += [.catalog, .library, .favorites, .lists, .resume, .following, .downloads, .settings]
        if account.isAdmin { side.append(.stats) }
        self.side = side
        bar = side.filter { [.home, .catalog, .library, .downloads].contains($0) }
        more = [.favorites, .lists, .resume, .following, .settings] + (account.isAdmin ? [.stats] : [])
        if restricted, preferences.start == .home { start = .catalog } else { start = preferences.start == .catalog ? .catalog : preferences.start == .library ? .library : .home }
    }
}
