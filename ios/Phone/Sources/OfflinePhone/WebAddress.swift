import Foundation
import OfflineCore

public enum WebAddress {
    public enum Target: Equatable, Sendable {
        case page(Page)
        case settings(String)
        case title(kind: String, id: String, season: Int?, episode: Int?)
        case file(String)
        case folder(String)
        case item(library: String, item: String)
        case party
        case avatar
    }

    public static func url(_ base: String, _ target: Target) -> URL? {
        guard let address = Address(base) else { return nil }
        return URL(string: address.base + query(target))
    }

    public static func stays(_ url: URL, _ base: String) -> Bool {
        guard let address = Address(base), let host = URL(string: address.base), let origin = url.host else { return false }
        guard url.scheme?.lowercased() == host.scheme?.lowercased(), origin.lowercased() == host.host?.lowercased(),
              url.port ?? defaultPort(url.scheme) == host.port ?? defaultPort(host.scheme) else { return false }
        let prefix = host.path(percentEncoded: false).split(separator: "/").map(String.init)
        let path = url.path(percentEncoded: false).split(separator: "/").map(String.init)
        return path.starts(with: prefix)
    }

    /// The address of a film on the page's own server, and of nothing else: the account's cookie goes along with it.
    public static func media(_ address: String, _ base: String) -> URL? {
        guard let page = URL(string: base), let url = URL(string: address, relativeTo: page)?.absoluteURL, stays(url, base) else { return nil }
        let path = url.path(percentEncoded: false).split(separator: "/").map(String.init)
        guard !path.contains(".."), path.dropFirst(page.path(percentEncoded: false).split(separator: "/").count).starts(with: ["api", "media"]) else { return nil }
        return url
    }

    public static func query(_ target: Target) -> String {
        var pairs: [(String, String)]
        switch target {
        case .page(let page):
            pairs = [("open", page.rawValue)]
        case .settings(let section):
            pairs = [("open", "settings"), ("section", section)]
        case .title(let kind, let id, let season, let episode):
            pairs = [("open", "title"), ("type", kind), ("id", id)]
            if let season, let episode { pairs += [("season", String(season)), ("episode", String(episode))] }
        case .file(let path):
            pairs = [("open", "file"), ("path", path)]
        case .folder(let path):
            pairs = [("open", "folder"), ("path", path)]
        case .item(let library, let item):
            pairs = [("open", "item"), ("library", library), ("item", item)]
        case .party:
            pairs = [("open", "party")]
        case .avatar:
            pairs = [("open", "avatar")]
        }
        return "?" + pairs.map { encoded($0.0) + "=" + encoded($0.1) }.joined(separator: "&")
    }

    static func encoded(_ value: String) -> String {
        value.utf8.map { byte -> String in
            switch byte {
            case 65...90, 97...122, 48...57, 45, 46, 95, 126: String(UnicodeScalar(byte))
            default: String(format: "%%%02X", byte)
            }
        }.joined()
    }

    private static func defaultPort(_ scheme: String?) -> Int? {
        switch scheme?.lowercased() {
        case "http": 80
        case "https": 443
        default: nil
        }
    }
}
