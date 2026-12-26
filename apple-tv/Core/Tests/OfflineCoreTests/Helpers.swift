import Foundation
import XCTest
@testable import OfflineCore

let english = Texts("en")

/// A server made of answers. Keys are "GET /api/path", with or without the query.
final class FakeServer: Transport, @unchecked Sendable {
    typealias Answer = @Sendable (URLRequest) throws -> Reply
    private let lock = NSLock()
    private var answers: [String: Answer] = [:]
    private var log: [(line: String, body: JSON)] = []
    private var held: Set<String> = []

    func on(_ line: String, _ answer: JSON, status: Int = 200, cookies: [String] = [], headers: [String: String] = [:]) {
        lock.withLock { answers[line] = { _ in Reply(status: status, headers: headers, cookies: cookies, body: answer.isNull ? Data("null".utf8) : answer.data) } }
    }
    func on(_ line: String, _ answer: @escaping Answer) { lock.withLock { answers[line] = answer } }

    var lines: [String] { lock.withLock { log.map(\.line) } }
    func bodies(_ line: String) -> [JSON] { lock.withLock { log.filter { $0.line == line }.map(\.body) } }
    /// The answer to this waits for `release`, though it is made at once.
    func hold(_ line: String) { lock.withLock { _ = held.insert(line) } }
    func release(_ line: String) { lock.withLock { _ = held.remove(line) } }
    func forgetLog() { lock.withLock { log = [] } }

    func send(_ request: URLRequest) async throws -> Reply {
        let url = request.url!, method = request.httpMethod ?? "GET"
        let path = "\(method) \(url.path(percentEncoded: false))", full = path + (url.query(percentEncoded: false).map { "?" + $0 } ?? "")
        let answer = lock.withLock {
            log.append((full, request.httpBody.flatMap { try? JSON(data: $0) } ?? .null))
            return answers[full] ?? answers[path]
        }
        await Task.yield()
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

func client(_ server: FakeServer, store: MemoryStore? = nil, device: DeviceChoices = DeviceChoices()) -> Client {
    Client(Address("http://tv.test:8090")!, transport: server, store: store, device: device)
}

/// Waits for something that other tasks bring about.
@MainActor func until(_ what: String = "", _ seconds: Double = 3, file: StaticString = #filePath, line: UInt = #line, _ true_: () async -> Bool) async {
    let end = Date().addingTimeInterval(seconds)
    while Date() < end {
        if await true_() { return }
        try? await Task.sleep(for: .milliseconds(5))
    }
    XCTFail("did not happen: \(what)", file: file, line: line)
}

func stream(_ id: String, kind: String = "remote", rule: String? = nil, rank: Double = 0, _ more: JSON = [:]) -> JSON {
    var made: [String: JSON] = ["sourceId": .string(id), "kind": .string(kind), "playable": true, "name": .string(id), "stableKey": .string("s-" + id)]
    if let rule { made["rules"] = ["r1": ["status": .string(rule), "rank": [.number(rank)]]] }
    made.merge(more.fields ?? [:]) { $1 }
    return .object(made)
}
