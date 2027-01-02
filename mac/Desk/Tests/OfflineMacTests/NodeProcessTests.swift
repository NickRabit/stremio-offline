import Foundation
import XCTest
@testable import OfflineMac

@MainActor
final class NodeProcessTests: XCTestCase {
    func testLinesCanBeSplitOrArriveTogetherAndMessagesGoToStdin() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let script = directory.appendingPathComponent("script.sh")
        try Data("""
        #!/bin/sh
        printf '{"split":'
        sleep 0.02
        printf 'true}\\n{"second":2}\\n'
        IFS= read -r line
        printf '{"echo":%s}\\n' "$line"
        """.utf8).write(to: script)
        let process = NodeProcess(
            node: URL(fileURLWithPath: "/bin/sh"),
            boot: script,
            entry: URL(fileURLWithPath: "/missing/server.js"),
            log: nil
        )
        var messages: [[String: Any]] = []
        let initial = expectation(description: "two lines")
        initial.expectedFulfillmentCount = 2
        let echo = expectation(description: "stdin echoed")
        process.onMessage = { message in
            messages.append(message)
            if message["echo"] != nil {
                echo.fulfill()
            } else {
                initial.fulfill()
            }
        }
        await fulfillment(of: [initial], timeout: 3)
        XCTAssertEqual(messages[0]["split"] as? Bool, true)
        XCTAssertEqual(messages[1]["second"] as? Int, 2)
        try process.send(["value": 42])
        await fulfillment(of: [echo], timeout: 3)
        XCTAssertEqual((messages.last?["echo"] as? [String: Any])?["value"] as? Int, 42)
        process.closeInput()
    }

    func testMessageBeforeExitIsDeliveredAndWritingAfterExitThrows() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let script = directory.appendingPathComponent("script.sh")
        try Data("#!/bin/sh\nprintf '{\"last\":true}\\n'\nexit 3\n".utf8).write(to: script)
        let process = NodeProcess(
            node: URL(fileURLWithPath: "/bin/sh"),
            boot: script,
            entry: URL(fileURLWithPath: "/missing/server.js"),
            log: nil
        )
        var order: [String] = []
        let done = expectation(description: "exit")
        process.onMessage = { message in
            if message["last"] as? Bool == true { order.append("message") }
        }
        process.onExit = { code in
            XCTAssertEqual(code, 3)
            order.append("exit")
            done.fulfill()
        }
        await fulfillment(of: [done], timeout: 3)
        XCTAssertEqual(order, ["message", "exit"])
        XCTAssertThrowsError(try process.send(["late": true]))
    }

    func testClosingInputEndsAReaderAndTerminateEndsAResidentChild() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let reader = directory.appendingPathComponent("reader.sh")
        try Data("#!/bin/sh\nIFS= read -r line\nprintf '{\"eof\":true}\\n'\n".utf8).write(to: reader)
        let eofProcess = NodeProcess(
            node: URL(fileURLWithPath: "/bin/sh"),
            boot: reader,
            entry: URL(fileURLWithPath: "/missing/server.js"),
            log: nil
        )
        let eof = expectation(description: "stdin closed")
        eofProcess.onExit = { code in
            XCTAssertEqual(code, 0)
            eof.fulfill()
        }
        eofProcess.closeInput()
        await fulfillment(of: [eof], timeout: 3)

        let resident = directory.appendingPathComponent("resident.sh")
        try Data("""
        #!/bin/sh
        trap 'printf "{\\"terminated\\":true}\\n"; exit 0' TERM
        while :; do sleep 1; done
        """.utf8).write(to: resident)
        let terminating = NodeProcess(
            node: URL(fileURLWithPath: "/bin/sh"),
            boot: resident,
            entry: URL(fileURLWithPath: "/missing/server.js"),
            log: nil
        )
        let stopped = expectation(description: "terminated")
        terminating.onExit = { code in
            XCTAssertEqual(code, 143)
            stopped.fulfill()
        }
        terminating.terminate()
        await fulfillment(of: [stopped], timeout: 3)
    }

    func testNonJSONIsLoggedAndNotDelivered() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let script = directory.appendingPathComponent("script.sh")
        try Data("#!/bin/sh\nprintf 'not json\\n{\"valid\":true}\\n'\n".utf8).write(to: script)
        let logURL = directory.appendingPathComponent("log")
        FileManager.default.createFile(atPath: logURL.path, contents: nil)
        let log = try FileHandle(forWritingTo: logURL)
        defer { try? log.close() }
        let process = NodeProcess(
            node: URL(fileURLWithPath: "/bin/sh"),
            boot: script,
            entry: URL(fileURLWithPath: "/missing/server.js"),
            log: log
        )
        var messages: [[String: Any]] = []
        let done = expectation(description: "exit")
        process.onMessage = { messages.append($0) }
        process.onExit = { _ in done.fulfill() }
        await fulfillment(of: [done], timeout: 3)
        XCTAssertEqual(messages.count, 1)
        XCTAssertEqual(messages.first?["valid"] as? Bool, true)
        let logged = try String(contentsOf: logURL, encoding: .utf8)
        XCTAssertTrue(logged.contains("not json"))
    }
}
