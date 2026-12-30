import Foundation
import OfflineCore

/// Which films may leave the usual way. Everything not named here stays on it.
public struct TrialRules: Sendable {
    public enum Refusal: String, Sendable, Equatable {
        case off, notLibrary, notListed, protected, limited, triedBefore
        case notDirect, converted, picture, container
    }

    public var isOn: Bool
    /// Paths of library files, as the server names them.
    public var files: Set<String>

    public init(isOn: Bool = false, files: Set<String> = []) { (self.isOn, self.files) = (isOn, files) }

    /// `MKV_TRIAL=1` and `MKV_TRIAL_FILES=Films/One.mkv|Films/Two.mkv`. Without both nothing changes.
    public init(_ environment: [String: String]) {
        self.init(isOn: environment["MKV_TRIAL"] == "1", files: Set((environment["MKV_TRIAL_FILES"] ?? "").split(separator: "|").map(String.init)))
    }

    /// Before the server is asked.
    @MainActor public func refuses(_ order: PlayOrder, asked: [String: JSON]) -> Refusal? {
        let source = order.source
        if !isOn { return .off }
        if source.isOnline || source.raw["onlineOnly"].isTrue { return .protected }
        guard source.kind == .local, source.raw["kind"].string == "library", !source.raw["remoteItem"].isObject else { return .notLibrary }
        guard let path = source.path, files.contains(path) else { return .notListed }
        if asked["quality"]?.int != nil { return .limited }
        return nil
    }

    /// The server's answer has to be the very file, whole and as it is.
    public func refuses(_ made: JSON) -> Refusal? {
        if made["mode"].string == "online" || made["licence"].isObject || made["license"].isObject { return .protected }
        guard made["mode"].string == "direct" else { return .notDirect }
        if made["playlist"].isTrue || (made["offset"].double ?? 0) != 0 { return .converted }
        if made["quality"].int != nil || made["limit"].int != nil { return .limited }
        guard ["h264", "hevc"].contains(made["playing"]["videoCodec"].string ?? made["video"].string ?? "") else { return .picture }
        return nil
    }
}

/// What the first bytes of a file say it is. The server's probe gives Matroska and WebM one name.
public enum Container: String, Sendable {
    case matroska, webm, other

    public init(_ head: Data) {
        let bytes = [UInt8](head.prefix(4096))
        guard bytes.starts(with: [0x1A, 0x45, 0xDF, 0xA3]) else { self = .other; return }
        var at = 4
        guard let size = Self.size(bytes, &at) else { self = .other; return }
        let end = min(bytes.count, at + size)
        while at < end {
            // Every id of this header has one or two bytes.
            guard at + 1 < end else { break }
            let wide = bytes[at] & 0x80 == 0, id = wide ? Int(bytes[at]) << 8 | Int(bytes[at + 1]) : Int(bytes[at])
            at += wide ? 2 : 1
            guard let length = Self.size(bytes, &at), at + length <= end else { break }
            if id == 0x4282 {
                let said = String(decoding: bytes[at..<at + length].prefix { $0 != 0 }, as: UTF8.self)
                self = Container(rawValue: said) ?? .other
                return
            }
            at += length
        }
        self = .other
    }

    private static func size(_ bytes: [UInt8], _ at: inout Int) -> Int? {
        guard at < bytes.count, bytes[at] != 0 else { return nil }
        let extra = bytes[at].leadingZeroBitCount
        guard extra < 4, at + extra < bytes.count else { return nil }
        var value = Int(bytes[at]) & (0x7F >> extra)
        for step in 0..<extra { value = value << 8 | Int(bytes[at + 1 + step]) }
        at += extra + 1
        return value
    }
}

/// Reads the head of a library file with the session of the account. A library file is served by the server itself, so any redirect is refused.
public final class HeadReader: NSObject, URLSessionTaskDelegate, Sendable {
    public static func read(_ url: URL, _ cookies: [HTTPCookie]) async -> Container? {
        let setup = URLSessionConfiguration.ephemeral
        setup.httpShouldSetCookies = false
        setup.timeoutIntervalForRequest = 8
        let session = URLSession(configuration: setup)
        defer { session.finishTasksAndInvalidate() }
        var ask = URLRequest(url: url)
        HTTPCookie.requestHeaderFields(with: cookies).forEach { ask.setValue($1, forHTTPHeaderField: $0) }
        ask.setValue("bytes=0-4095", forHTTPHeaderField: "Range")
        guard let (body, answer) = try? await session.data(for: ask, delegate: HeadReader()), (answer as? HTTPURLResponse)?.statusCode == 206 else { return nil }
        return Container(body)
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> URLRequest? { nil }
}
