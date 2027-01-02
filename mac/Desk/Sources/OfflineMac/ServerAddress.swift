import Darwin
import Foundation

public enum Transport: String, Codable, Equatable, Sendable {
    case http
    case https
}

public struct ServerOrigin: Codable, Equatable, Sendable {
    public var origin: String
    public var transport: Transport
    public var host: String
    public var port: String

    public init(origin: String, transport: Transport, host: String, port: String) {
        self.origin = origin
        self.transport = transport
        self.host = host
        self.port = port
    }
}

public enum ServerAddress {
    public static func parseServerOrigin(_ input: String) -> ServerOrigin? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let components = URLComponents(string: trimmed),
              let rawScheme = components.scheme?.lowercased(),
              rawScheme == "http" || rawScheme == "https",
              components.user == nil,
              components.password == nil,
              components.query == nil,
              components.fragment == nil,
              components.path.isEmpty || components.path == "/",
              let rawHost = components.host,
              !rawHost.isEmpty else { return nil }

        let transport = Transport(rawValue: rawScheme) ?? .http
        let host = rawHost.lowercased()
        let displayHost = host.contains(":") && !host.hasPrefix("[") ? "[\(host)]" : host
        let defaultPort = transport == .http ? 80 : 443
        let port = components.port.flatMap { $0 == defaultPort ? nil : String($0) } ?? ""
        let origin = "\(rawScheme)://\(displayHost)\(port.isEmpty ? "" : ":\(port)")"
        return ServerOrigin(origin: origin, transport: transport, host: displayHost, port: port)
    }

    public static func httpAllowedHost(_ input: String) -> Bool {
        var name = input
        if name.hasPrefix("[") && name.hasSuffix("]") {
            name.removeFirst()
            name.removeLast()
        }
        if name.hasSuffix(".") { name.removeLast() }
        name = name.lowercased()
        if name == "localhost" { return true }
        return isPrivateAddress(name)
    }

    public static func httpAllowed(_ server: ServerOrigin) -> Bool {
        server.transport == .https || httpAllowedHost(server.host)
    }

    public static func isAccessSignInUrl(_ input: String) -> Bool {
        guard let components = URLComponents(string: input),
              components.scheme?.lowercased() == "https",
              let host = components.host?.lowercased() else { return false }
        return host.hasSuffix(".cloudflareaccess.com")
    }

    public static func externalBrowserUrl(_ input: String) -> String? {
        guard let url = URL(string: input),
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false),
              components.user == nil,
              components.password == nil,
              components.host != nil else { return nil }
        return url.absoluteString
    }

    private static func isPrivateAddress(_ name: String) -> Bool {
        var address = name
        if address.hasPrefix("::ffff:") {
            let mapped = String(address.dropFirst("::ffff:".count))
            var probe = in_addr()
            if inet_pton(AF_INET, mapped, &probe) == 1 { address = mapped }
        }

        var ipv4 = in_addr()
        if inet_pton(AF_INET, address, &ipv4) == 1 {
            let bytes = withUnsafeBytes(of: &ipv4) { Array($0) }
            return bytes[0] == 127
                || bytes[0] == 10
                || bytes[0] == 172 && (16...31).contains(bytes[1])
                || bytes[0] == 192 && bytes[1] == 168
                || bytes[0] == 169 && bytes[1] == 254
        }

        var ipv6 = in6_addr()
        guard inet_pton(AF_INET6, address, &ipv6) == 1 else { return false }
        let bytes = withUnsafeBytes(of: &ipv6) { Array($0) }
        if bytes == [UInt8](repeating: 0, count: 15) + [1] { return true }
        if bytes[0] & 0xfe == 0xfc { return true }
        if bytes[0] == 0xfe && bytes[1] & 0xc0 == 0x80 { return true }
        if bytes.prefix(10).allSatisfy({ $0 == 0 }) && bytes[10] == 0xff && bytes[11] == 0xff {
            let mapped = (12..<16).map { String(bytes[$0]) }.joined(separator: ".")
            return httpAllowedHost(mapped) && !mapped.hasSuffix(".local")
        }
        return false
    }
}
