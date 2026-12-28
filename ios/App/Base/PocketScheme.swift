import Foundation
import OfflineCore
import OfflinePhone
import UniformTypeIdentifiers
import WebKit

/// Gives the web page inside the app its own files and the answers of this device, so that it runs without a server.
final class PocketScheme: NSObject, WKURLSchemeHandler {
    static let name = "pocket"
    static let base = "pocket://phone"

    private let server: PocketServer
    private let web: URL?
    private let queue = DispatchQueue(label: "pocket", qos: .userInitiated, attributes: .concurrent)
    private let lock = NSLock()
    private var running: Set<ObjectIdentifier> = []
    private var shut = false
    /// The page shows another account now, whose films these are not.
    var closed: Bool {
        get { lock.withLock { shut } }
        set { lock.withLock { shut = newValue } }
    }

    init(_ server: PocketServer) {
        self.server = server
        web = Bundle.main.url(forResource: "web", withExtension: nil)?.resolvingSymlinksInPath()
    }

    static func holds(_ url: URL) -> Bool { url.scheme == name && url.host() == "phone" }

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, Self.holds(url) else { return task.didFailWithError(URLError(.badURL)) }
        let id = ObjectIdentifier(task)
        lock.withLock { _ = running.insert(id) }
        let request = task.request
        queue.async { [self] in
            defer { lock.withLock { _ = running.remove(id) } }
            answer(request, url, task, id)
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        lock.withLock { _ = running.remove(ObjectIdentifier(task)) }
    }

    private func answer(_ request: URLRequest, _ url: URL, _ task: any WKURLSchemeTask, _ id: ObjectIdentifier) {
        let path = url.path(percentEncoded: false)
        guard path == "/api" || path.hasPrefix("/api/") else { return page(path, request, url, task, id) }
        if closed { return send(403, "text/plain", Data(), url, task, id) }
        let reply = server.answer(PocketRequest(request.httpMethod ?? "GET", url, body: request.httpBody ?? request.httpBodyStream.map(Self.read)))
        switch reply.body {
        case .json(let value): send(reply.status, reply.type, value.data, url, task, id)
        case .none: send(reply.status, reply.type, Data(), url, task, id)
        case .file(let file): send(file, reply.type, request, url, task, id)
        }
    }

    /// A file of the web itself; any other path is the page, as on the server.
    private func page(_ path: String, _ request: URLRequest, _ url: URL, _ task: any WKURLSchemeTask, _ id: ObjectIdentifier) {
        guard let web else { return send(404, "text/plain", Data(), url, task, id) }
        let asked = web.appending(path: path).standardizedFileURL.resolvingSymlinksInPath()
        let inside = asked.path(percentEncoded: false).hasPrefix(web.path(percentEncoded: false))
        var folder: ObjCBool = false
        let found = inside && FileManager.default.fileExists(atPath: asked.path(percentEncoded: false), isDirectory: &folder) && !folder.boolValue
        if !found, path.hasPrefix("/assets/") { return send(404, "text/plain", Data(), url, task, id) }
        let file = found ? asked : web.appending(path: "index.html")
        send(file, Self.type(file.pathExtension), request, url, task, id)
    }

    private static func type(_ ending: String) -> String {
        switch ending.lowercased() {
        case "js", "mjs": "text/javascript; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "html": "text/html; charset=utf-8"
        case "wasm": "application/wasm"
        case "webmanifest": "application/manifest+json"
        default: UTType(filenameExtension: ending)?.preferredMIMEType ?? "application/octet-stream"
        }
    }

    private static func read(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data(), buffer = [UInt8](repeating: 0, count: 16_384)
        while data.count < 4 << 20 {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }

    // MARK: sending

    /// Only a task the page still waits for may be told anything; a word to a stopped one ends the app.
    private func tell(_ id: ObjectIdentifier, _ say: @escaping () -> Void) -> Bool {
        DispatchQueue.main.sync {
            guard lock.withLock({ running.contains(id) }) else { return false }
            say()
            return true
        }
    }

    private func head(_ url: URL, _ status: Int, _ type: String, _ more: [String: String]) -> HTTPURLResponse {
        HTTPURLResponse(url: url, statusCode: status, httpVersion: "HTTP/1.1",
                        headerFields: ["Content-Type": type, "Cache-Control": "no-store"].merging(more) { $1 })!
    }

    private func send(_ status: Int, _ type: String, _ data: Data, _ url: URL, _ task: any WKURLSchemeTask, _ id: ObjectIdentifier) {
        let head = head(url, status, type, ["Content-Length": "\(data.count)"])
        _ = tell(id) {
            task.didReceive(head)
            if !data.isEmpty { task.didReceive(data) }
            task.didFinish()
        }
    }

    private func send(_ file: URL, _ type: String, _ request: URLRequest, _ url: URL, _ task: any WKURLSchemeTask, _ id: ObjectIdentifier) {
        guard let handle = try? FileHandle(forReadingFrom: file), let size = try? handle.seekToEnd() else {
            return send(404, "text/plain", Data(), url, task, id)
        }
        defer { try? handle.close() }
        guard let part = ByteRange(request.value(forHTTPHeaderField: "Range"), of: Int(size)) else {
            let head = head(url, 416, type, ["Content-Range": "bytes */\(size)", "Content-Length": "0"])
            _ = tell(id) { task.didReceive(head); task.didFinish() }
            return
        }
        #if DEBUG
        if type.hasPrefix("video") { print("pocket", request.value(forHTTPHeaderField: "Range") ?? "whole", part.start, part.count) }
        #endif
        var fields = ["Accept-Ranges": "bytes", "Content-Length": "\(part.count)"]
        if part.partial { fields["Content-Range"] = "bytes \(part.start)-\(part.start + part.count - 1)/\(size)" }
        let head = head(url, part.partial ? 206 : 200, type, fields)
        guard tell(id, { task.didReceive(head) }) else { return }
        try? handle.seek(toOffset: UInt64(part.start))
        var left = request.httpMethod == "HEAD" ? 0 : part.count
        while left > 0 {
            guard let data = try? handle.read(upToCount: min(left, 512 << 10)), !data.isEmpty else {
                _ = tell(id) { task.didFailWithError(URLError(.cannotOpenFile)) }
                return
            }
            left -= data.count
            guard tell(id, { task.didReceive(data) }) else { return }
        }
        _ = tell(id) { task.didFinish() }
    }
}
