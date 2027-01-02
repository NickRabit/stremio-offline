import CoreFoundation
import Foundation

public struct StatusInfo: Equatable, Sendable {
    public var version: String
    public var restricted: Bool
    public var secure: Bool

    public init(version: String, restricted: Bool, secure: Bool) {
        self.version = version
        self.restricted = restricted
        self.secure = secure
    }
}

public enum StatusProbe {
    public enum Failure: String, Error, Equatable, Sendable {
        case invalid
        case insecureTransport = "insecure-transport"
        case unreachable
        case notStatus = "not-status"
        case accessRequired = "access-required"
    }

    private static let bodyLimit = 64 * 1024

    public static func readStatus(_ body: Any) -> StatusInfo? {
        guard let record = body as? [String: Any],
              record["status"] as? String == "ok",
              let version = record["version"] as? String, !version.isEmpty,
              let restricted = boolean(record["restricted"]),
              let secure = boolean(record["secure"]) else { return nil }
        return StatusInfo(version: version, restricted: restricted, secure: secure)
    }

    public static func accessChallenge(_ response: HTTPURLResponse) -> Bool {
        if (300...399).contains(response.statusCode) {
            guard let location = response.value(forHTTPHeaderField: "location") else { return false }
            return ServerAddress.isAccessSignInUrl(location)
        }
        if response.statusCode != 200 {
            let header = (response.value(forHTTPHeaderField: "www-authenticate") ?? "")
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .lowercased()
            return header.hasPrefix("cloudflare-access")
        }
        return false
    }

    public static func probe(
        _ origin: String,
        session: URLSession,
        timeout: TimeInterval
    ) async -> Result<StatusInfo, Failure> {
        guard let server = ServerAddress.parseServerOrigin(origin) else { return .failure(.invalid) }
        guard ServerAddress.httpAllowed(server) else { return .failure(.insecureTransport) }
        guard let url = URL(string: server.origin + "/api/status") else { return .failure(.invalid) }
        var request = URLRequest(url: url)
        request.timeoutInterval = timeout
        // The request's own limit starts anew with every byte, so a server that drips would never be given up.
        let asking = Task { [request] in
            let (bytes, response) = try await session.bytes(for: request, delegate: NoRedirectDelegate())
            var data = Data()
            // Another answer says enough without its body.
            guard (response as? HTTPURLResponse)?.statusCode == 200 else { return (data, response) }
            for try await byte in bytes {
                guard data.count < bodyLimit else { return (Data(), response) }
                data.append(byte)
            }
            return (data, response)
        }
        let limit = Task {
            try await Task.sleep(for: .seconds(timeout))
            asking.cancel()
        }
        defer { limit.cancel() }
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await withTaskCancellationHandler { try await asking.value } onCancel: { asking.cancel() }
        } catch {
            return .failure(.unreachable)
        }
        guard let http = response as? HTTPURLResponse else { return .failure(.notStatus) }
        guard http.statusCode == 200 else {
            return .failure(accessChallenge(http) ? .accessRequired : .notStatus)
        }
        guard let body = try? JSONSerialization.jsonObject(with: data),
              let status = readStatus(body) else { return .failure(.notStatus) }
        return .success(status)
    }

    public static func fetchStatus(
        _ input: String,
        session: URLSession = .shared,
        timeout: TimeInterval = 5
    ) async -> Result<StatusInfo, Failure> {
        await probe(input, session: session, timeout: timeout)
    }

    private static func boolean(_ value: Any?) -> Bool? {
        guard let value, let number = value as? NSNumber,
              CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
        return number.boolValue
    }
}

private final class NoRedirectDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }
}
