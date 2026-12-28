import Foundation
import XCTest
@testable import OfflinePhone
@testable import OfflineCore

final class FakeServer: Transport, @unchecked Sendable {
    typealias Answer = @Sendable (URLRequest) throws -> Reply
    private let lock = NSLock()
    private var answers: [String: Answer] = [:]
    private var log: [(line: String, body: JSON, request: URLRequest)] = []
    private var held: Set<String> = []

    func on(_ line: String, _ answer: JSON, status: Int = 200, cookies: [String] = [], headers: [String: String] = [:]) {
        lock.withLock {
            answers[line] = { _ in Reply(status: status, headers: headers, cookies: cookies, body: answer.isNull ? Data("null".utf8) : answer.data) }
        }
    }

    func on(_ line: String, _ answer: @escaping Answer) { lock.withLock { answers[line] = answer } }
    func fail(_ line: String) { on(line) { _ in throw ApiError.unreachable } }

    var lines: [String] { lock.withLock { log.map(\.line) } }
    func bodies(_ line: String) -> [JSON] { lock.withLock { log.filter { $0.line == line }.map(\.body) } }
    func request(_ line: String) -> URLRequest? { lock.withLock { log.last { $0.line == line }?.request } }
    func hold(_ line: String) { lock.withLock { _ = held.insert(line) } }
    func release(_ line: String) { lock.withLock { _ = held.remove(line) } }
    func forgetLog() { lock.withLock { log = [] } }

    func send(_ request: URLRequest) async throws -> Reply {
        let url = request.url!, method = request.httpMethod ?? "GET"
        let path = "\(method) \(url.path(percentEncoded: false))"
        let full = path + (url.query(percentEncoded: false).map { "?" + $0 } ?? "")
        let answer = lock.withLock {
            log.append((full, request.httpBody.flatMap { try? JSON(data: $0) } ?? .null, request))
            return answers[full] ?? answers[path]
        }
        await Task.yield()
        // The keeper asks whose the session is before anything else; a test that does not care gets the usual account.
        if answer == nil, path == "GET /api/auth/me" { return Reply(body: Data(#"{"username":"ada"}"#.utf8)) }
        guard let answer else { return Reply(status: 404, body: Data(#"{"error":"missing","messageKey":"err.notFound"}"#.utf8)) }
        let made = try answer(request)
        while lock.withLock({ held.contains(full) || held.contains(path) }) { try await Task.sleep(for: .milliseconds(2)) }
        return made
    }
}

final class MemoryStore: SessionStore, @unchecked Sendable {
    var kept: [String: [String: String]] = [:]
    func load(_ base: String) -> [String: String] { kept[base] ?? [:] }
    func save(_ base: String, _ cookies: [String: String]) { kept[base] = cookies }
}

final class MemoryChoices: Choices {
    var values: [String: String]
    init(_ values: [String: String] = [:]) { self.values = values }
    subscript(key: String) -> String? {
        get { values[key] }
        set { values[key] = newValue }
    }
}

func phoneTexts(_ language: String = "en") -> Texts {
    Words.use()
    return Texts(language)
}

func makeClient(_ server: FakeServer, store: MemoryStore? = nil, address: Address? = nil) -> Client {
    Client(address ?? Address("http://tv.test:8090")!, transport: server, store: store)
}

@MainActor func until(_ what: String = "", _ seconds: Double = 3, file: StaticString = #filePath, line: UInt = #line,
                      _ true_: () async -> Bool) async {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
        if await true_() { return }
        try? await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("did not happen: \(what)", file: file, line: line)
}
