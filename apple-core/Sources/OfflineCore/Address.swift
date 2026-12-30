import Foundation

/// The server's address, with an optional path of a reverse proxy.
public struct Address: Equatable, Sendable {
    public let base: String

    /// Reads what a person typed; nothing when it is no address.
    public init?(_ typed: String) {
        var text = typed.trimmed
        if text.isEmpty { return nil }
        if text.match(#"^[a-z][a-z0-9+.-]*://"#) == nil { text = "http://" + text }
        guard var parts = URLComponents(string: text), let scheme = parts.scheme?.lowercased(), ["http", "https"].contains(scheme),
              let host = parts.host, !host.isEmpty, parts.user == nil, parts.password == nil else { return nil }
        parts.scheme = scheme
        parts.query = nil
        parts.fragment = nil
        parts.path = parts.path.split(separator: "/").map { "/" + $0 }.joined()
        guard let made = parts.string, URL(string: made) != nil else { return nil }
        base = made
    }

    public var origin: String { Self.origin(URL(string: base)!) }

    /// The same server, also when the host is written in capitals or the usual port is spelled out.
    public func isSame(_ other: Address) -> Bool { origin == other.origin && URL(string: base)!.path == URL(string: other.base)!.path }

    static func origin(_ url: URL) -> String {
        let scheme = url.scheme?.lowercased() ?? ""
        return "\(scheme)://\(url.host?.lowercased() ?? ""):\(url.port ?? (scheme == "https" ? 443 : 80))"
    }

    /// An address on this server, or nothing for one that leads elsewhere.
    public func url(_ path: String) -> URL? {
        let full = path.hasPrefix("/") && !path.hasPrefix("//") ? URL(string: base + path) : URL(string: path, relativeTo: URL(string: base + "/"))?.absoluteURL
        return full.flatMap { Self.origin($0) == origin ? $0 : nil }
    }
}

/// `text` as one part of a path or a query.
func quoted(_ text: String) -> String {
    text.addingPercentEncoding(withAllowedCharacters: Unreserved.set) ?? ""
}

private enum Unreserved {
    static let set = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")
}

/// "?a=1&b=2" of what has a value, in the order given.
func query(_ parts: KeyValuePairs<String, String?>) -> String {
    let said = parts.compactMap { name, value in value.map { "\(quoted(name))=\(quoted($0))" } }
    return said.isEmpty ? "" : "?" + said.joined(separator: "&")
}
