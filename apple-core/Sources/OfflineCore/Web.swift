import Foundation

/// Requests over the network. Cookies are the client's own business, and a redirect must not carry
/// them to another host or from https to http.
public final class Web: NSObject, Transport, URLSessionTaskDelegate, @unchecked Sendable {
    private var session: URLSession!

    /// The server knows a television by this name. A phone finds only televisions to play on.
    public init(agent: String = "StremioOfflineAppleTV/" + (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0")) {
        super.init()
        let settings = URLSessionConfiguration.ephemeral
        settings.httpShouldSetCookies = false
        settings.httpCookieAcceptPolicy = .never
        settings.httpCookieStorage = nil
        settings.urlCache = nil
        settings.httpMaximumConnectionsPerHost = 12
        settings.httpAdditionalHeaders = ["User-Agent": agent]
        session = URLSession(configuration: settings, delegate: self, delegateQueue: nil)
    }

    public func send(_ request: URLRequest) async throws -> Reply {
        let (body, answer) = try await session.data(for: request)
        return try reply(answer, body)
    }

    public func send(_ request: URLRequest, readingBody: Bool) async throws -> Reply {
        if readingBody { return try await send(request) }
        let (bytes, answer) = try await session.bytes(for: request)
        if let answer = answer as? HTTPURLResponse, (200..<300).contains(answer.statusCode) {
            bytes.task.cancel()
            return try reply(answer, Data())
        }
        var body = Data()
        for try await byte in bytes { body.append(byte) }
        return try reply(answer, body)
    }

    public func open(_ request: URLRequest) async throws -> (reply: Reply, lines: AsyncThrowingStream<String, Error>) {
        let (bytes, answer) = try await session.bytes(for: request)
        guard let http = answer as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
            var body = Data()
            for try await byte in bytes { body.append(byte) }
            return (try reply(answer, body), AsyncThrowingStream { $0.finish() })
        }
        return (try reply(answer, Data()), AsyncThrowingStream { lines in
            let reading = Task {
                do {
                    // `bytes.lines` leaves out the empty ones, which end an event.
                    var line = Data()
                    for try await byte in bytes {
                        if byte != UInt8(ascii: "\n") { line.append(byte); continue }
                        if line.last == UInt8(ascii: "\r") { line.removeLast() }
                        lines.yield(String(decoding: line, as: UTF8.self))
                        line.removeAll(keepingCapacity: true)
                    }
                    lines.finish()
                } catch { lines.finish(throwing: error) }
            }
            lines.onTermination = { _ in reading.cancel(); bytes.task.cancel() }
        })
    }

    private func reply(_ response: URLResponse, _ body: Data) throws -> Reply {
        guard let answer = response as? HTTPURLResponse else { throw ApiError.notTheApp }
        if (300..<400).contains(answer.statusCode) { throw ApiError(0, "redirect", message: answer.value(forHTTPHeaderField: "Location") ?? "") }
        var headers: [String: String] = [:]
        for (name, value) in answer.allHeaderFields { headers["\(name)".lowercased()] = "\(value)" }
        let known = HTTPCookie.cookies(withResponseHeaderFields: answer.allHeaderFields as? [String: String] ?? [:], for: answer.url!)
        let cookies = known.map { one in
            "\(one.name)=\(one.value)" + ((one.expiresDate.map { $0 <= Date() } ?? false) ? "; Max-Age=0" : "")
        }
        return Reply(status: answer.statusCode, headers: headers, cookies: cookies, body: body)
    }

    public func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                           newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) {
        guard let from = task.originalRequest?.url, let to = request.url, Address.origin(from) == Address.origin(to) else {
            return completionHandler(nil)
        }
        var next = request
        next.setValue(task.originalRequest?.value(forHTTPHeaderField: "Cookie"), forHTTPHeaderField: "Cookie")
        completionHandler(next)
    }
}
