import Foundation
import OfflineCore

struct PocketTransport: Transport {
    let server: PocketServer

    func send(_ request: URLRequest) async throws -> Reply {
        guard let url = request.url else { throw URLError(.badURL) }
        if url.path.hasPrefix("/api/media/") { return Reply(status: 404) }
        let server = server, body = request.httpBody
        let asked = PocketRequest(request.httpMethod ?? "GET", url, body: body)
        let answer = await Task.detached(priority: .userInitiated) { server.answer(asked) }.value
        let headers = ["Content-Type": answer.type]
        switch answer.body {
        case .json(let value):
            return Reply(status: answer.status, headers: headers, body: value.data)
        case .file(let file):
            let parts = url.path.split(separator: "/")
            guard parts.count >= 3, parts[0] == "api", parts[1] == "subtitle",
                  let data = try? Data(contentsOf: file) else { return Reply(status: 404) }
            return Reply(status: answer.status, headers: headers, body: data)
        case .none:
            return Reply(status: answer.status, headers: headers)
        }
    }
}
