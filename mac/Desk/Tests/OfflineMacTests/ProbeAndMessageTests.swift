import Foundation
import Network
import XCTest
@testable import OfflineMac

final class ProbeAndMessageTests: XCTestCase {
    func testStatusReaderAndAccessChallenge() throws {
        XCTAssertEqual(
            StatusProbe.readStatus([
                "status": "ok", "version": "0.4.62", "restricted": false, "secure": true, "builtAt": "x",
            ]),
            StatusInfo(version: "0.4.62", restricted: false, secure: true)
        )
        XCTAssertNil(StatusProbe.readStatus(["status": "ok", "version": 4, "restricted": false, "secure": false]))
        XCTAssertNil(StatusProbe.readStatus(["status": "ok", "version": "1", "restricted": 1, "secure": false]))

        let redirect = try XCTUnwrap(HTTPURLResponse(
            url: URL(string: "https://server.example/api/status")!,
            statusCode: 302,
            httpVersion: nil,
            headerFields: ["location": "https://team.cloudflareaccess.com/login"]
        ))
        XCTAssertTrue(StatusProbe.accessChallenge(redirect))
        let challenge = try XCTUnwrap(HTTPURLResponse(
            url: URL(string: "https://server.example/api/status")!,
            statusCode: 401,
            httpVersion: nil,
            headerFields: ["www-authenticate": "Cloudflare-Access resource_metadata=x"]
        ))
        XCTAssertTrue(StatusProbe.accessChallenge(challenge))
        let answered = try XCTUnwrap(HTTPURLResponse(
            url: URL(string: "https://server.example/api/status")!,
            statusCode: 200,
            httpVersion: nil,
            headerFields: ["www-authenticate": "Cloudflare-Access"]
        ))
        XCTAssertFalse(StatusProbe.accessChallenge(answered))
    }

    func testProbeRejectsBeforeNetworkAndReadsStatus() async throws {
        MockURLProtocol.handler = { request in
            XCTAssertEqual(request.url?.absoluteString, "http://192.168.1.20:8090/api/status")
            let data = Data(#"{"status":"ok","version":"0.4.62","restricted":true,"secure":false}"#.utf8)
            return (HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!, data)
        }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [MockURLProtocol.self]
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let result = await StatusProbe.probe(
            "http://192.168.1.20:8090",
            session: session,
            timeout: 1
        )
        XCTAssertEqual(result, .success(StatusInfo(version: "0.4.62", restricted: true, secure: false)))
        let insecure = await StatusProbe.probe("http://8.8.8.8", session: session, timeout: 1)
        XCTAssertEqual(insecure, .failure(.insecureTransport))
        let invalid = await StatusProbe.probe("http://192.168.1.20/library", session: session, timeout: 1)
        XCTAssertEqual(invalid, .failure(.invalid))
    }

    func testProbeDoesNotFollowAccessRedirectsAndTimesOut() async throws {
        let redirect = try TinyHTTPServer(
            response: "HTTP/1.1 302 Found\r\nLocation: https://team.cloudflareaccess.com/login\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        let redirectPort = try await redirect.start()
        let redirected = await StatusProbe.probe(
            "http://127.0.0.1:\(redirectPort)",
            session: .shared,
            timeout: 1
        )
        XCTAssertEqual(redirected, .failure(.accessRequired))

        let challenge = try TinyHTTPServer(
            response: "HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Cloudflare-Access resource_metadata=x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        )
        let challengePort = try await challenge.start()
        let challenged = await StatusProbe.probe(
            "http://127.0.0.1:\(challengePort)",
            session: .shared,
            timeout: 1
        )
        XCTAssertEqual(challenged, .failure(.accessRequired))

        let silent = try TinyHTTPServer(response: nil)
        let silentPort = try await silent.start()
        let unreachable = await StatusProbe.probe(
            "http://127.0.0.1:\(silentPort)",
            session: .shared,
            timeout: 0.15
        )
        XCTAssertEqual(unreachable, .failure(.unreachable))
    }

    func testAnotherKindOfServerIsKnownByItsAnswerHoweverLongItIs() async throws {
        let page = String(repeating: "x", count: 70_000)
        for code in ["404 Not Found", "200 OK"] {
            let server = try TinyHTTPServer(response: "HTTP/1.1 \(code)\r\nContent-Length: 70000\r\nConnection: close\r\n\r\n" + page)
            let port = try await server.start()
            let answer = await StatusProbe.probe("http://127.0.0.1:\(port)", session: .shared, timeout: 2)
            XCTAssertEqual(answer, .failure(.notStatus), code)
        }
    }

    func testAServerThatDripsIsGivenUp() async throws {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n"
        let dripping = try TinyHTTPServer(response: head, drips: true)
        let port = try await dripping.start(), started = Date()
        let dripped = await StatusProbe.probe("http://127.0.0.1:\(port)", session: .shared, timeout: 0.5)
        XCTAssertEqual(dripped, .failure(.unreachable))
        XCTAssertLessThan(Date().timeIntervalSince(started), 2)
    }

    func testServerMessageReaders() throws {
        XCTAssertEqual(
            ServerMessages.readReadyMessage(["type": "ready", "port": 51234, "address": "127.0.0.1"]),
            BoundAddress(port: 51234, address: "127.0.0.1")
        )
        XCTAssertNil(ServerMessages.readReadyMessage(["type": "ready", "port": 0, "address": "127.0.0.1"]))
        XCTAssertNil(ServerMessages.readReadyMessage(["type": "ready", "port": 70000, "address": "127.0.0.1"]))
        XCTAssertTrue(ServerMessages.isProgressMessage(["type": "progress"]))
        XCTAssertTrue(ServerMessages.isRestartingMessage(["type": "restarting"]))
        XCTAssertEqual(ServerMessages.readErrorMessage(["type": "error", "code": "EADDRINUSE"]), ServerErrorMessage(code: "EADDRINUSE"))
        XCTAssertEqual(ServerMessages.readErrorMessage(["type": "error", "code": ""]), ServerErrorMessage(code: nil))
        XCTAssertEqual(
            ServerMessages.readActivityMessage(["type": "activity", "streaming": true]),
            Activity(streaming: true, downloading: false)
        )
        XCTAssertNil(ServerMessages.readActivityMessage(["type": "activity", "streaming": 1]))

        XCTAssertEqual(
            ServerMessages.readAccountRecoveryMessage([
                "type": "account-recovery", "outcome": "recovered", "username": "owner",
            ]),
            AccountRecoveryResult(outcome: .recovered, username: "owner")
        )
        XCTAssertEqual(
            ServerMessages.readAccountRecoveryMessage(["type": "account-recovery", "outcome": "unknown-account"]),
            AccountRecoveryResult(outcome: .unknownAccount)
        )
        XCTAssertNil(ServerMessages.readAccountRecoveryMessage([
            "type": "account-recovery", "outcome": "recovered", "username": "",
        ]))
        let requestID = "00000000-0000-4000-8000-000000000000"
        XCTAssertEqual(
            ServerMessages.readAccountRecoveryCheckMessage([
                "type": "desktop-recovery-key-check-result",
                "requestId": requestID,
                "outcome": "weak-password",
                "reason": "auth.adminPasswordLength",
            ]),
            AccountRecoveryCheckReply(
                requestID: requestID,
                outcome: .weakPassword,
                reason: "auth.adminPasswordLength"
            )
        )
        XCTAssertNil(ServerMessages.readAccountRecoveryCheckMessage([
            "type": "desktop-recovery-key-check-result", "requestId": "bad", "outcome": "match",
        ]))
    }
}

private final class MockURLProtocol: URLProtocol {
    static var handler: ((URLRequest) throws -> (HTTPURLResponse, Data))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        do {
            guard let handler = Self.handler else { throw URLError(.badServerResponse) }
            let (response, data) = try handler(request)
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        } catch {
            client?.urlProtocol(self, didFailWithError: error)
        }
    }

    override func stopLoading() {}
}

private final class TinyHTTPServer: @unchecked Sendable {
    private let listener: NWListener
    private let response: String?
    private let queue = DispatchQueue(label: "offline-mac-test-http")
    private var startContinuation: CheckedContinuation<UInt16, Error>?
    private var connections: [NWConnection] = []

    private let drips: Bool

    /// A byte of the body every 50 ms, without an end.
    private func drip(_ connection: NWConnection) {
        connection.send(content: Data(" ".utf8), completion: .contentProcessed { [weak self] error in
            guard let self, error == nil else { return }
            queue.asyncAfter(deadline: .now() + 0.05) { self.drip(connection) }
        })
    }

    init(response: String?, drips: Bool = false) throws {
        (self.response, self.drips) = (response, drips)
        listener = try NWListener(using: .tcp, on: .any)
        listener.newConnectionHandler = { [weak self] connection in
            guard let self else {
                connection.cancel()
                return
            }
            self.connections.append(connection)
            connection.start(queue: self.queue)
            guard let response = self.response else { return }
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { [weak connection] _, _, _, _ in
                connection?.send(content: Data(response.utf8), completion: .contentProcessed { _ in
                    if drips, let connection { return self.drip(connection) }
                    connection?.cancel()
                })
            }
        }
        listener.stateUpdateHandler = { [weak self] state in
            guard let self, let continuation = self.startContinuation else { return }
            switch state {
            case .ready:
                self.startContinuation = nil
                if let port = self.listener.port?.rawValue {
                    continuation.resume(returning: port)
                } else {
                    continuation.resume(throwing: URLError(.cannotConnectToHost))
                }
            case .failed:
                self.startContinuation = nil
                continuation.resume(throwing: URLError(.cannotConnectToHost))
            default:
                break
            }
        }
    }

    func start() async throws -> UInt16 {
        try await withCheckedThrowingContinuation { continuation in
            startContinuation = continuation
            listener.start(queue: queue)
        }
    }

    deinit {
        for connection in connections { connection.cancel() }
        listener.cancel()
    }
}
