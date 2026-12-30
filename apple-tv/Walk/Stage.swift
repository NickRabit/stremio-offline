import Foundation
import Network
import UIKit

final class Stage: @unchecked Sendable {
    struct Row {
        let id: String
        let title: String
        var answer: Answer
    }

    enum Answer {
        case films([String])
        case empty
        case broken
    }
    struct Broken: Sendable {}
    static let broken = Broken()

    private struct Request {
        let method: String
        let target: String
        let path: String
        let query: String
    }

    private struct Pending {
        let connection: NWConnection
        let request: Request
    }

    private struct Response {
        let status: Int
        let type: String
        let body: Data
    }

    private struct StartFailure: Error, CustomStringConvertible {
        let description: String
    }

    private let condition = NSCondition()
    private let listenerQueue = DispatchQueue(label: "atv.focus.stage.listener")
    private var listener: NWListener?
    private var port: UInt16?
    private var startupError: Error?
    private var stateRows: [Row] = []
    private var stateHomeWorks = true
    private var stateHomeRefuses = false
    private var others: [String: @Sendable (String) -> Any] = [:]
    private var pending: [Pending] = []
    private var holds: Set<String> = []
    private var requests: [String] = []
    private var closed = false

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener

        let ready = DispatchSemaphore(value: 0)
        listener.newConnectionHandler = { [weak self] connection in self?.accept(connection) }
        listener.stateUpdateHandler = { [weak self] state in
            guard let self else { return }
            switch state {
            case .ready:
                guard let port = listener.port?.rawValue else { return }
                condition.lock()
                if self.port == nil, startupError == nil {
                    self.port = port
                    condition.unlock()
                    ready.signal()
                } else {
                    condition.unlock()
                }
            case .failed(let error):
                condition.lock()
                if self.port == nil, startupError == nil {
                    startupError = error
                    condition.unlock()
                    ready.signal()
                } else {
                    condition.unlock()
                }
            default:
                break
            }
        }
        listener.start(queue: listenerQueue)

        guard ready.wait(timeout: .now() + 5) == .success else {
            listener.stateUpdateHandler = nil
            listener.cancel()
            self.listener = nil
            throw StartFailure(description: "Stage did not start within 5 seconds")
        }
        condition.lock()
        let failure = startupError
        let started = port != nil
        condition.unlock()
        if let failure {
            listener.stateUpdateHandler = nil
            listener.cancel()
            self.listener = nil
            throw failure
        }
        guard started else {
            listener.stateUpdateHandler = nil
            listener.cancel()
            self.listener = nil
            throw StartFailure(description: "Stage did not receive a port")
        }
    }

    var address: String {
        condition.lock()
        defer { condition.unlock() }
        return "http://127.0.0.1:\(port ?? 0)"
    }

    var rows: [Row] {
        get {
            condition.lock()
            defer { condition.unlock() }
            return stateRows
        }
        set {
            condition.lock()
            stateRows = newValue
            condition.unlock()
        }
    }

    var homeWorks: Bool {
        get {
            condition.lock()
            defer { condition.unlock() }
            return stateHomeWorks
        }
        set {
            condition.lock()
            stateHomeWorks = newValue
            condition.unlock()
        }
    }

    var homeRefuses: Bool {
        get {
            condition.lock()
            defer { condition.unlock() }
            return stateHomeRefuses
        }
        set {
            condition.lock()
            stateHomeRefuses = newValue
            condition.unlock()
        }
    }

    /// What a path of the server answers, by its query. It goes before the answers the stage has of its own.
    func answer(_ path: String, _ made: @escaping @Sendable (_ query: String) -> Any) {
        condition.lock()
        others[path] = made
        condition.unlock()
    }

    func hold(_ part: String) {
        condition.lock()
        holds.insert(part)
        condition.unlock()
    }

    func release(_ part: String) {
        condition.lock()
        holds.remove(part)
        var ready: [Pending] = []
        var waiting: [Pending] = []
        for item in pending {
            if holds.contains(where: { matches(item.request.target, $0) }) {
                waiting.append(item)
            } else {
                ready.append(item)
            }
        }
        pending = waiting
        let rows = stateRows
        let works = stateHomeWorks
        condition.unlock()
        for item in ready {
            send(answer(item.request, rows: rows, homeWorks: works), on: item.connection)
        }
    }

    /// Every request so far whose decoded path and query contains `part`, in their order.
    func asked(_ part: String) -> [String] {
        condition.lock()
        defer { condition.unlock() }
        return requests.filter { matches($0, part) }
    }

    func count(_ part: String) -> Int {
        condition.lock()
        defer { condition.unlock() }
        return countLocked(part)
    }

    func waits(for part: String, atLeast count: Int = 1, _ seconds: TimeInterval = 10) -> Bool {
        let deadline = Date().addingTimeInterval(seconds)
        condition.lock()
        defer { condition.unlock() }
        while countLocked(part) < count {
            if closed { return false }
            if !condition.wait(until: deadline) {
                return countLocked(part) >= count
            }
        }
        return true
    }

    func close() {
        condition.lock()
        if closed {
            condition.unlock()
            return
        }
        closed = true
        let listener = listener
        let connections = pending.map(\.connection)
        pending.removeAll()
        holds.removeAll()
        condition.broadcast()
        condition.unlock()
        listener?.stateUpdateHandler = nil
        listener?.cancel()
        connections.forEach { $0.cancel() }
    }

    static func id(of name: String) -> String { "tt\(seed(of: name))" }

    private static func seed(of name: String) -> UInt64 {
        var value: UInt64 = 0xcbf29ce484222325
        for byte in name.utf8 {
            value ^= UInt64(byte)
            value = value &* 0x100000001b3
        }
        return value
    }

    private static func picture(of name: String) -> Int {
        Int(seed(of: name) % 1_000_000) + 1
    }

    private func accept(_ connection: NWConnection) {
        let queue = DispatchQueue(label: "atv.focus.stage.connection")
        Reader(connection: connection).start(queue: queue, stage: self)
    }

    private func deliver(_ request: Request, from connection: NWConnection) {
        condition.lock()
        if closed {
            condition.unlock()
            connection.cancel()
            return
        }
        requests.append(request.target)
        condition.broadcast()
        if holds.contains(where: { matches(request.target, $0) }) {
            pending.append(Pending(connection: connection, request: request))
            condition.unlock()
            return
        }
        let rows = stateRows
        let works = stateHomeWorks
        condition.unlock()
        send(answer(request, rows: rows, homeWorks: works), on: connection)
    }

    private func drop(_ connection: NWConnection) {
        condition.lock()
        pending.removeAll { $0.connection === connection }
        condition.unlock()
    }

    private func countLocked(_ part: String) -> Int {
        requests.filter { matches($0, part) }.count
    }

    private func matches(_ target: String, _ part: String) -> Bool {
        // A trailing $ anchors the match to the full decoded path and query.
        if part.hasSuffix("$") { return target == String(part.dropLast()) }
        return target.contains(part)
    }

    private func answer(_ request: Request, rows: [Row], homeWorks: Bool) -> Response {
        guard request.method == "GET" else { return missing }
        condition.lock()
        let other = others[request.path]
        condition.unlock()
        if let other {
            let made = other(request.query)
            return made is Broken ? json(["error": "broken"], status: 503) : json(made)
        }
        if request.path == "/api/home", homeRefuses { return json(["error": "refused"], status: 403) }
        if request.path == "/api/home", !homeWorks { return json(["error": "away"], status: 503) }

        switch request.path {
        case "/api/status":
            guard request.query.isEmpty else { return missing }
            return json(["status": "ok", "app": "stremio-offline", "version": "1.0.0"])
        case "/api/auth/me":
            guard request.query.isEmpty else { return missing }
            return json(["username": "walk", "role": "user", "deviceCredential": true])
        case "/api/settings":
            guard request.query.isEmpty else { return missing }
            return json(["uiLanguage": "en", "startView": "home"])
        case "/api/catalogs":
            guard request.query.isEmpty else { return missing }
            return json([])
        case "/api/home":
            guard let listed = query("rows", in: request.query) else { return missing }
            if listed.isEmpty {
                return json(["order": rows.map { ["id": $0.id, "title": $0.title] }])
            }
            let ids = listed.split(separator: ",", omittingEmptySubsequences: false).map(String.init)
            var found: [String: Any] = [:]
            for id in ids {
                if let row = rows.first(where: { $0.id == id }) { found[id] = rowAnswer(row.answer) }
            }
            return json(["rows": found])
        default:
            break
        }

        if let id = suffix(of: request.path, after: "/api/meta/movie/") {
            guard let name = name(of: id, in: rows) else { return missing }
            return json(["id": id, "type": "movie", "name": name, "description": "About \(name)"])
        }
        if suffix(of: request.path, after: "/api/stream-sources/movie/") != nil { return json([]) }
        // As large as the real ones, for what counts and weighs pictures.
        for (prefix, size) in [("/picture/", CGSize(width: 40, height: 60)), ("/poster/", CGSize(width: 500, height: 750)), ("/wide/", CGSize(width: 1920, height: 1080))] {
            if let number = pictureNumber(of: request.path, prefix) { return picture(number, size) }
        }
        return missing
    }

    private func query(_ name: String, in query: String) -> String? {
        for field in query.split(separator: "&", omittingEmptySubsequences: false) {
            let pair = field.split(separator: "=", maxSplits: 1, omittingEmptySubsequences: false)
            if pair.first == Substring(name) { return pair.count == 2 ? String(pair[1]) : "" }
        }
        return nil
    }

    private func suffix(of path: String, after prefix: String) -> String? {
        guard path.hasPrefix(prefix) else { return nil }
        let value = String(path.dropFirst(prefix.count))
        return value.isEmpty || value.contains("/") ? nil : value
    }

    private func name(of id: String, in rows: [Row]) -> String? {
        for row in rows {
            guard case .films(let names) = row.answer else { continue }
            if let name = names.first(where: { Self.id(of: $0) == id }) { return name }
        }
        return nil
    }

    private func rowAnswer(_ answer: Answer) -> [String: Any] {
        switch answer {
        case .films(let names):
            return ["items": names.map(film), "hasMore": false]
        case .empty:
            return ["items": []]
        case .broken:
            return ["status": "error"]
        }
    }

    private func film(_ name: String) -> [String: Any] {
        let picture = "/picture/\(Self.picture(of: name)).png"
        return ["kind": "discovery", "type": "movie", "id": Self.id(of: name), "name": name, "year": "2001",
                "poster": picture, "wide": picture]
    }

    private func pictureNumber(of path: String, _ prefix: String) -> Int? {
        guard path.hasPrefix(prefix), path.hasSuffix(".png") else { return nil }
        let number = path.dropFirst(prefix.count).dropLast(".png".count)
        guard !number.isEmpty, number.allSatisfy({ $0 >= "0" && $0 <= "9" }) else { return nil }
        return Int(number)
    }

    private var missing: Response {
        json(["error": "missing", "messageKey": "err.notFound"], status: 404)
    }

    private func json(_ object: Any, status: Int = 200) -> Response {
        let body = (try? JSONSerialization.data(withJSONObject: object)) ?? Data("{}".utf8)
        return Response(status: status, type: "application/json", body: body)
    }

    private func picture(_ number: Int, _ size: CGSize) -> Response {
        let hue = CGFloat(number % 360) / 360
        let colour = UIColor(hue: hue, saturation: 0.6, brightness: 0.85, alpha: 1)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let bounds = CGRect(origin: .zero, size: size)
        let image = UIGraphicsImageRenderer(size: bounds.size, format: format).image { context in
            colour.setFill()
            context.fill(bounds)
        }
        return Response(status: 200, type: "image/png", body: image.pngData() ?? Data())
    }

    private func send(_ response: Response, on connection: NWConnection) {
        let reason: String
        switch response.status {
        case 200: reason = "OK"
        case 404: reason = "Not Found"
        case 503: reason = "Service Unavailable"
        default: reason = "Error"
        }
        var data = Data("HTTP/1.1 \(response.status) \(reason)\r\nContent-Type: \(response.type)\r\nContent-Length: \(response.body.count)\r\nConnection: close\r\n\r\n".utf8)
        data.append(response.body)
        connection.send(content: data, completion: .contentProcessed { _ in connection.cancel() })
    }

    private final class Reader {
        private enum Reading {
            case more
            case request(Request)
            case invalid
        }

        private let connection: NWConnection
        private var buffer = Data()

        init(connection: NWConnection) { self.connection = connection }

        func start(queue: DispatchQueue, stage: Stage) {
            connection.stateUpdateHandler = { [self, weak stage] state in
                switch state {
                case .ready:
                    receive(stage: stage)
                case .failed:
                    stage?.drop(connection)
                    connection.stateUpdateHandler = nil
                case .cancelled:
                    stage?.drop(connection)
                    connection.stateUpdateHandler = nil
                default:
                    break
                }
            }
            connection.start(queue: queue)
        }

        private func receive(stage: Stage?) {
            connection.receive(minimumIncompleteLength: 1, maximumLength: 64 * 1024) { [weak self, weak stage] data, _, complete, error in
                guard let self, let stage else {
                    self?.connection.cancel()
                    return
                }
                if let data { buffer.append(data) }
                switch read() {
                case .more:
                    if complete || error != nil { connection.cancel() } else { receive(stage: stage) }
                case .request(let request):
                    stage.deliver(request, from: connection)
                case .invalid:
                    connection.cancel()
                }
            }
        }

        private func read() -> Reading {
            let boundary = Data("\r\n\r\n".utf8)
            guard let end = buffer.range(of: boundary) else { return .more }
            let header = String(decoding: buffer[buffer.startIndex..<end.lowerBound], as: UTF8.self)
            let lines = header.components(separatedBy: "\r\n")
            let first = (lines.first ?? "").split(separator: " ").map(String.init)
            guard first.count >= 2 else { return .invalid }
            var length = 0
            for line in lines.dropFirst() {
                let pair = line.split(separator: ":", maxSplits: 1, omittingEmptySubsequences: false)
                guard pair.count == 2 else { continue }
                if pair[0].trimmingCharacters(in: .whitespaces).lowercased() == "content-length" {
                    let value = pair[1].trimmingCharacters(in: .whitespaces)
                    guard let parsed = Int(value), parsed >= 0 else { return .invalid }
                    length = parsed
                }
            }
            let start = buffer.distance(from: buffer.startIndex, to: end.upperBound)
            guard buffer.count >= start + length else { return .more }
            let target = first[1].removingPercentEncoding ?? first[1]
            let pieces = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
            let request = Request(method: first[0], target: target, path: String(pieces[0]),
                                  query: pieces.count == 2 ? String(pieces[1]) : "")
            return .request(request)
        }
    }
}
