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
    /// A header of the last such request.
    func header(_ name: String, of line: String) -> String? { lock.withLock { sent[line]?.value(forHTTPHeaderField: name) } }
    func bodies(_ line: String) -> [JSON] { lock.withLock { log.filter { $0.line == line }.map(\.body) } }
    /// The answer to this waits for `release`, though it is made at once.
    func hold(_ line: String) { lock.withLock { _ = held.insert(line) } }
    func release(_ line: String) { lock.withLock { _ = held.remove(line) } }
    private var sent: [String: URLRequest] = [:]
    func forgetLog() { lock.withLock { log = [] } }

    func send(_ request: URLRequest) async throws -> Reply {
        let url = request.url!, method = request.httpMethod ?? "GET"
        let path = "\(method) \(url.path(percentEncoded: false))", full = path + (url.query(percentEncoded: false).map { "?" + $0 } ?? "")
        let answer = lock.withLock {
            log.append((full, request.httpBody.flatMap { try? JSON(data: $0) } ?? .null))
            sent[full] = request
            return answers[full] ?? answers[path]
        }
        await Task.yield()
        guard let answer else { return Reply(status: 404, body: Data(#"{"error":"missing","messageKey":"err.notFound"}"#.utf8)) }
        let made = try answer(request)
        while lock.withLock({ held.contains(full) || held.contains(path) }) { try await Task.sleep(for: .milliseconds(2)) }
        return made
    }

    // Answers that go on. Every connection opens with "hello", unless there is an answer that refuses it.
    private var talks: [String: AsyncThrowingStream<String, Error>.Continuation] = [:]
    func open(_ request: URLRequest) async throws -> (reply: Reply, lines: AsyncThrowingStream<String, Error>) {
        let line = "GET \(request.url!.path(percentEncoded: false))?\(request.url!.query(percentEncoded: false) ?? "")"
        let refusal = lock.withLock { log.append((line, .null)); return answers[line] }
        let (lines, talk) = AsyncThrowingStream.makeStream(of: String.self, throwing: Error.self)
        if let refusal { talk.finish(); return (try refusal(request), lines) }
        lock.withLock { talks[line] = talk }
        say("hello", [:], on: line)
        return (Reply(), lines)
    }
    func say(_ name: String, _ body: JSON, on line: String = "GET /api/live?receiver=1") {
        let talk = lock.withLock { talks[line] }
        for part in [": beat", "", "event: \(name)", "data: " + String(decoding: body.data, as: UTF8.self), ""] { talk?.yield(part) }
    }
    func hangUp(_ line: String = "GET /api/live?receiver=1") { lock.withLock { talks.removeValue(forKey: line) }?.finish() }
}

/// Time that moves only when a test says so.
final class ManualTime: @unchecked Sendable {
    private let lock = NSLock()
    private var time = 0.0, count = 0
    private var asleep: [Int: (until: Double, wake: CheckedContinuation<Void, Error>)] = [:]
    var now: Double { lock.withLock { time } }
    var pace: Pace { Pace(now: { self.now }, wait: { try await self.wait($0) }) }

    private func wait(_ seconds: Double) async throws {
        let id = lock.withLock { count += 1; return count }
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { wake in
                lock.withLock { asleep[id] = (time + seconds, wake) }
                if Task.isCancelled { give(up: id) }
            }
        } onCancel: { give(up: id) }
    }
    private func give(up id: Int) { lock.withLock { asleep.removeValue(forKey: id) }?.wake.resume(throwing: CancellationError()) }

    /// Lets everything that can run now run.
    @MainActor func settle() async {
        for _ in 0..<2 {
            for _ in 0..<30 { await Task.yield() }
            try? await Task.sleep(for: .microseconds(600))
        }
    }
    /// A moment in which only those run whose time has come.
    @MainActor func step(_ seconds: Double) async {
        let due = lock.withLock { time += seconds; return asleep.filter { $0.value.until <= time + 1e-9 }.map(\.key).sorted().compactMap { asleep.removeValue(forKey: $0) } }
        if due.isEmpty { return }
        due.forEach { $0.wake.resume() }
        await settle()
    }
    @MainActor func pass(_ seconds: Double) async {
        let end = now + seconds
        await settle()
        while let next = lock.withLock({ asleep.filter { $0.value.until <= end }.min { ($0.value.until, $0.key) < ($1.value.until, $1.key) } }) {
            lock.withLock { time = max(time, next.value.until); return asleep.removeValue(forKey: next.key) }?.wake.resume()
            await settle()
        }
        lock.withLock { time = end }
        await settle()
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
