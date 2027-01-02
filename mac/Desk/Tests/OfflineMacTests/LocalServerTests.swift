import Foundation
import XCTest
@testable import OfflineMac

@MainActor
private final class FakeChild: ServerChild {
    var pid: Int32? = 4321
    var onMessage: (([String: Any]) -> Void)?
    var onExit: ((Int32) -> Void)?
    var posted: [[String: Any]] = []
    var terminates = 0
    var kills = 0
    var ignoreTerminate = false
    var onSend: (() -> Void)?
    private var exited = false

    func send(_ message: [String: Any]) throws {
        posted.append(message)
        onSend?()
    }

    func terminate() {
        terminates += 1
        if !ignoreTerminate { emitExit(0) }
    }

    func kill() {
        kills += 1
        emitExit(9)
    }

    func message(_ value: [String: Any]) {
        onMessage?(value)
    }

    func emitExit(_ code: Int32) {
        guard !exited else { return }
        exited = true
        onExit?(code)
    }
}

@MainActor
private final class LaunchQueue {
    private var children: [FakeChild] = []
    private var waits: [(Int, CheckedContinuation<FakeChild, Never>)] = []

    func add(_ child: FakeChild) {
        children.append(child)
        var remaining: [(Int, CheckedContinuation<FakeChild, Never>)] = []
        for (index, continuation) in waits {
            if children.count > index {
                continuation.resume(returning: children[index])
            } else {
                remaining.append((index, continuation))
            }
        }
        waits = remaining
    }

    func child(_ index: Int) async -> FakeChild {
        if children.count > index { return children[index] }
        return await withCheckedContinuation { waits.append((index, $0)) }
    }
}

@MainActor
private final class LaunchLog {
    var items: [ServerLaunch] = []
}

@MainActor
private final class StringLog {
    var items: [String] = []
}

@MainActor
private final class ServerHarness {
    let directory: URL
    let queue: LaunchQueue
    let server: LocalServer
    private let launchLog: LaunchLog
    private let probeLog: StringLog
    var probed: [String] { probeLog.items }
    var launches: [ServerLaunch] { launchLog.items }

    init(
        settings: LocalSettings? = nil,
        tools: MediaTools? = nil,
        prepareKey: ((URL, [String: String]) -> String)? = nil,
        probe: ((String) async -> Result<StatusInfo, StatusProbe.Failure>)? = nil,
        loopbackTaken: ((Int) async -> Bool)? = nil,
        stopTimeout: Duration = .milliseconds(60),
        startLimit: Duration = .seconds(5),
        onActivity: ((Activity) -> Void)? = nil,
        onAccountRecovery: ((AccountRecoveryResult) -> Void)? = nil,
        onUnexpectedExit: (() -> Void)? = nil,
        onPlannedRestart: (() -> Void)? = nil
    ) throws {
        directory = try temporaryDirectory()
        if let settings { try settings.write(directory) }
        let queue = LaunchQueue()
        let launchLog = LaunchLog()
        let probeLog = StringLog()
        self.queue = queue
        self.launchLog = launchLog
        self.probeLog = probeLog
        let launchChild: (ServerLaunch) throws -> ServerChild = { launch in
            let child = FakeChild()
            queue.add(child)
            launchLog.items.append(launch)
            return child
        }
        let probeOrigin: (String) async -> Result<StatusInfo, StatusProbe.Failure> = probe ?? { origin in
            probeLog.items.append(origin)
            return .success(StatusInfo(version: "0.4.73", restricted: false, secure: true))
        }
        let checkLoopback: (Int) async -> Bool = loopbackTaken ?? { _ in false }
        let prepare: (URL, [String: String]) -> String
        if let prepareKey {
            prepare = prepareKey
        } else {
            prepare = { directory, _ in MediaKey.path(in: directory) }
        }
        let options = LocalServer.Options(
            userData: directory,
            tools: tools,
            parentEnvironment: ["PATH": "/usr/bin"],
            launch: launchChild,
            probe: probeOrigin,
            loopbackTaken: checkLoopback,
            prepareKey: prepare,
            stopTimeout: stopTimeout,
            startLimit: startLimit,
            onActivity: onActivity,
            onAccountRecovery: onAccountRecovery,
            onUnexpectedExit: onUnexpectedExit,
            onPlannedRestart: onPlannedRestart
        )
        server = LocalServer(options)
    }

    func cleanUp() {
        try? FileManager.default.removeItem(at: directory)
    }
}

@MainActor
final class LocalServerTests: XCTestCase {
    func testRememberedPortAndReadyAddressDriveTheConnection() async throws {
        let harness = try ServerHarness()
        defer { harness.cleanUp() }
        try LocalServer.writeRememberedPort(51234, in: harness.directory)
        let started = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        XCTAssertEqual(harness.launches.first?.environment["PORT"], "51234")
        XCTAssertEqual(harness.launches.first?.environment["HOST"], "127.0.0.1")
        XCTAssertEqual(harness.launches.first?.environment["HOST_CHECK"], "loopback")
        XCTAssertEqual(harness.launches.first?.environment["DESKTOP_LOCAL_BACKEND"], "1")
        XCTAssertEqual(harness.launches.first?.environment["DATA_DIR"], harness.directory.path + "/instance")
        XCTAssertEqual(harness.launches.first?.environment["DOWNLOAD_DIR"], harness.directory.path + "/downloads")
        child.message(["type": "ready", "port": 51235, "address": "127.0.0.1"])
        let connection = try await started.value
        XCTAssertEqual(connection.origin, "http://127.0.0.1:51235")
        XCTAssertEqual(connection.status, StatusInfo(version: "0.4.73", restricted: false, secure: true))
        XCTAssertEqual(harness.probed, ["http://127.0.0.1:51235"])
        XCTAssertEqual(LocalServer.readRememberedPort(harness.directory), 51235)
        XCTAssertEqual(harness.server.launchedSettings, .defaults)
        await harness.server.stop()
        XCTAssertEqual(child.terminates, 1)
        XCTAssertNil(harness.server.connection)
        XCTAssertNil(harness.server.launchedSettings)
    }

    func testOccupiedRememberedPortFallsBackToZero() async throws {
        let harness = try ServerHarness()
        defer { harness.cleanUp() }
        try LocalServer.writeRememberedPort(51234, in: harness.directory)
        let started = Task { try await harness.server.start() }
        let first = await harness.queue.child(0)
        XCTAssertEqual(harness.launches.first?.environment["PORT"], "51234")
        first.message(["type": "error", "code": "EADDRINUSE", "message": "busy"])
        let second = await harness.queue.child(1)
        XCTAssertEqual(harness.launches[1].environment["PORT"], "0")
        second.message(["type": "ready", "port": 51235, "address": "127.0.0.1"])
        let connection = try await started.value
        XCTAssertEqual(connection.origin, "http://127.0.0.1:51235")
        await harness.server.stop()
    }

    func testConcurrentStartsShareOneChildAndConnection() async throws {
        let harness = try ServerHarness()
        defer { harness.cleanUp() }
        let first = Task { try await harness.server.start() }
        let second = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        await Task.yield()
        XCTAssertEqual(harness.launches.count, 1)
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        let a = try await first.value
        let b = try await second.value
        XCTAssertEqual(a, b)
        XCTAssertEqual(harness.launches.count, 1)
        await harness.server.stop()
    }

    func testAbortAndStopDuringAStartRejectAndTerminateTheChild() async throws {
        let aborted = try ServerHarness(startLimit: .seconds(10))
        defer { aborted.cleanUp() }
        let start = Task { try await aborted.server.start() }
        let child = await aborted.queue.child(0)
        aborted.server.abortStart()
        do {
            _ = try await start.value
            XCTFail("start should have been cancelled")
        } catch let failure as LocalServer.Failure {
            XCTAssertEqual(failure, .cancelled)
        }
        XCTAssertEqual(child.terminates, 1)
        XCTAssertNil(aborted.server.connection)

        let stopped = try ServerHarness(startLimit: .seconds(10))
        defer { stopped.cleanUp() }
        let waiting = Task { try await stopped.server.start() }
        let second = await stopped.queue.child(0)
        await stopped.server.stop()
        do {
            _ = try await waiting.value
            XCTFail("start should have been cancelled")
        } catch let failure as LocalServer.Failure {
            XCTAssertEqual(failure, .cancelled)
        }
        XCTAssertEqual(second.terminates, 1)
    }

    func testSilenceIsAnErrorAndForceKillIsUsedAfterTheStopTimeout() async throws {
        let silent = try ServerHarness(startLimit: .milliseconds(25))
        defer { silent.cleanUp() }
        let start = Task { try await silent.server.start() }
        _ = await silent.queue.child(0)
        do {
            _ = try await start.value
            XCTFail("silent start should fail")
        } catch let failure as LocalServer.Failure {
            XCTAssertEqual(failure, .silent)
        }

        let stubborn = try ServerHarness(stopTimeout: .milliseconds(25))
        defer { stubborn.cleanUp() }
        let running = Task { try await stubborn.server.start() }
        let child = await stubborn.queue.child(0)
        child.ignoreTerminate = true
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await running.value
        await stubborn.server.stop()
        XCTAssertEqual(child.terminates, 1)
        XCTAssertEqual(child.kills, 1)
    }

    func testStatusFailureAndWrongAddressNeverPublishAConnection() async throws {
        let refused = try ServerHarness(probe: { _ in .failure(.unreachable) })
        defer { refused.cleanUp() }
        let start = Task { try await refused.server.start() }
        let child = await refused.queue.child(0)
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        do {
            _ = try await start.value
            XCTFail("status failure should fail the start")
        } catch let failure as LocalServer.Failure {
            XCTAssertEqual(failure, .refused)
        }
        XCTAssertNil(refused.server.connection)
        XCTAssertNil(LocalServer.readRememberedPort(refused.directory))

        let wrong = try ServerHarness()
        defer { wrong.cleanUp() }
        let other = Task { try await wrong.server.start() }
        let wrongChild = await wrong.queue.child(0)
        wrongChild.message(["type": "ready", "port": 51234, "address": "0.0.0.0"])
        do {
            _ = try await other.value
            XCTFail("wrong address should fail the start")
        } catch let failure as LocalServer.Failure {
            guard case .launch = failure else { return XCTFail("wrong failure: \(failure)") }
        }
    }

    func testChangedSettingsReplaceTheChildWithoutReportingACrash() async throws {
        var unexpected = 0
        let harness = try ServerHarness(onUnexpectedExit: { unexpected += 1 })
        defer { harness.cleanUp() }
        let first = Task { try await harness.server.start() }
        let old = await harness.queue.child(0)
        old.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await first.value
        try LocalSettings(allowPrivateAddons: true).write(harness.directory)
        let second = Task { try await harness.server.start() }
        let replacement = await harness.queue.child(1)
        XCTAssertEqual(old.terminates, 1)
        XCTAssertEqual(harness.launches[1].environment["ALLOW_PRIVATE_ADDONS"], "1")
        replacement.message(["type": "ready", "port": 51235, "address": "127.0.0.1"])
        _ = try await second.value
        old.message(["type": "activity", "streaming": true])
        XCTAssertEqual(unexpected, 0)
        XCTAssertEqual(harness.server.connection?.port, 51235)
        await harness.server.stop()
    }

    func testStaleExitDoesNotTouchANewerChild() async throws {
        var unexpected = 0
        let harness = try ServerHarness(onUnexpectedExit: { unexpected += 1 })
        defer { harness.cleanUp() }
        let first = Task { try await harness.server.start() }
        let old = await harness.queue.child(0)
        old.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await first.value
        try LocalSettings(allowPrivateAddons: true).write(harness.directory)
        let second = Task { try await harness.server.start() }
        let current = await harness.queue.child(1)
        current.message(["type": "ready", "port": 51235, "address": "127.0.0.1"])
        _ = try await second.value
        old.emitExit(9)
        XCTAssertEqual(unexpected, 0)
        XCTAssertEqual(harness.server.connection?.port, 51235)
        await harness.server.stop()
    }

    func testPlannedRestartIsNotACrashAndUnexpectedExitClearsTheConnection() async throws {
        var planned = 0
        var unexpected = 0
        let harness = try ServerHarness(
            onUnexpectedExit: { unexpected += 1 },
            onPlannedRestart: { planned += 1 }
        )
        defer { harness.cleanUp() }
        let first = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await first.value
        child.message(["type": "restarting"])
        child.emitExit(75)
        XCTAssertEqual(planned, 1)
        XCTAssertEqual(unexpected, 0)
        XCTAssertNil(harness.server.connection)

        let again = Task { try await harness.server.start() }
        let second = await harness.queue.child(1)
        second.message(["type": "ready", "port": 51235, "address": "127.0.0.1"])
        _ = try await again.value
        second.emitExit(9)
        XCTAssertEqual(unexpected, 1)
        XCTAssertNil(harness.server.connection)
        await harness.server.stop()
    }

    func testOneShotEnvironmentAndBundledToolsReachTheChild() async throws {
        let tools = MediaTools(ffmpeg: "/app/ffmpeg", ffprobe: "/app/ffprobe")
        let harness = try ServerHarness(
            tools: tools,
            probe: { _ in .success(StatusInfo(version: "1", restricted: false, secure: true)) }
        )
        defer { harness.cleanUp() }
        harness.server.setOneShotEnvironment(["ADMIN_USERNAME": "owner"])
        let first = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        XCTAssertEqual(harness.launches[0].environment["ADMIN_USERNAME"], "owner")
        XCTAssertEqual(harness.launches[0].environment["FFMPEG_PATH"], tools.ffmpeg)
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await first.value
        await harness.server.stop()
        let second = Task { try await harness.server.start() }
        let next = await harness.queue.child(1)
        XCTAssertNil(harness.launches[1].environment["ADMIN_USERNAME"])
        next.message(["type": "ready", "port": 51235, "address": "127.0.0.1"])
        _ = try await second.value
        await harness.server.stop()
    }

    func testPublishedStartHasAFixedPortAndAcceptsTheIPv6Wildcard() async throws {
        let settings = LocalSettings(publish: true, publishPort: 8091)
        let harness = try ServerHarness(settings: settings)
        defer { harness.cleanUp() }
        let start = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        XCTAssertEqual(harness.launches[0].environment["PORT"], "8091")
        XCTAssertEqual(harness.launches[0].environment["HOST"], "0.0.0.0")
        child.message(["type": "ready", "port": 8091, "address": "::"])
        let connection = try await start.value
        XCTAssertTrue(connection.published)
        XCTAssertEqual(connection.origin, "http://127.0.0.1:8091")
        XCTAssertNil(LocalServer.readRememberedPort(harness.directory))
        await harness.server.stop()

        let busy = try ServerHarness(settings: settings, loopbackTaken: { _ in true })
        defer { busy.cleanUp() }
        do {
            _ = try await busy.server.start()
            XCTFail("busy port should fail")
        } catch let failure as LocalServer.Failure {
            XCTAssertEqual(failure, .portBusy(8091))
        }
        XCTAssertEqual(busy.launches.count, 0)
    }

    func testAccountRecoveryReportsAndChecks() async throws {
        var reports: [AccountRecoveryResult] = []
        let harness = try ServerHarness(onAccountRecovery: { reports.append($0) })
        defer { harness.cleanUp() }
        let start = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        child.message(["type": "account-recovery", "outcome": "recovered", "username": "owner"])
        child.message(["type": "account-recovery", "outcome": "recovered", "username": ""])
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await start.value
        XCTAssertEqual(reports, [AccountRecoveryResult(outcome: .recovered, username: "owner")])

        let sent = expectation(description: "recovery check sent")
        child.onSend = { sent.fulfill() }
        let checking = Task {
            await harness.server.checkAccountRecovery(
                username: "owner",
                recoveryKey: "KEY",
                password: "short-pass"
            )
        }
        await fulfillment(of: [sent], timeout: 2)
        let request = try XCTUnwrap(child.posted.last)
        XCTAssertEqual(request["type"] as? String, "desktop-recovery-key-check")
        XCTAssertEqual(request["username"] as? String, "owner")
        XCTAssertEqual(request["key"] as? String, "KEY")
        XCTAssertEqual(request["password"] as? String, "short-pass")
        let requestID = try XCTUnwrap(request["requestId"] as? String)
        child.message([
            "type": "desktop-recovery-key-check-result",
            "requestId": requestID,
            "outcome": "weak-password",
            "reason": "auth.adminPasswordLength",
        ])
        let result = await checking.value
        XCTAssertEqual(
            result,
            AccountRecoveryCheckResult(outcome: .weakPassword, reason: "auth.adminPasswordLength")
        )
        await harness.server.stop()
        let unavailable = await harness.server.checkAccountRecovery(username: "owner", recoveryKey: "KEY")
        XCTAssertEqual(unavailable, AccountRecoveryCheckResult(outcome: .unavailable))
    }

    func testACrashLetsAnotherCopyOfTheAppRunTheServer() async throws {
        let harness = try ServerHarness()
        defer { harness.cleanUp() }
        let start = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await start.value
        XCTAssertNil(try InstanceLock(harness.directory))
        child.emitExit(9)
        XCTAssertNotNil(try InstanceLock(harness.directory))
    }

    func testTheLockHoldsWhileTheServerOfAKilledAppIsStillEnding() async throws {
        let directory = try temporaryDirectory()
        defer { try? FileManager.default.removeItem(at: directory) }
        let left = Process()
        left.executableURL = URL(fileURLWithPath: "/bin/sleep")
        left.arguments = ["30"]
        try left.run()
        let lock = try XCTUnwrap(try InstanceLock(directory))
        lock.belongs(to: left.processIdentifier)
        // As when the app is killed: nobody holds the file any more.
        lock.release()
        XCTAssertTrue(InstanceLock.isServerLeft(directory))
        XCTAssertNil(try InstanceLock(directory))
        left.terminate()
        left.waitUntilExit()
        XCTAssertFalse(InstanceLock.isServerLeft(directory))
        XCTAssertNotNil(try InstanceLock(directory))
    }

    func testASharedPortHeldByTheServerOfAKilledAppIsWaitedFor() async throws {
        let left = Process()
        left.executableURL = URL(fileURLWithPath: "/bin/sleep")
        left.arguments = ["1"]
        let harness = try ServerHarness(settings: LocalSettings(publish: true, publishPort: 8091), loopbackTaken: { _ in left.isRunning })
        defer { harness.cleanUp() }
        try FileManager.default.createDirectory(at: harness.directory, withIntermediateDirectories: true)
        try left.run()
        let lock = try XCTUnwrap(try InstanceLock(harness.directory))
        lock.belongs(to: left.processIdentifier)
        lock.release()
        let start = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        XCTAssertFalse(left.isRunning)
        child.message(["type": "ready", "port": 8091, "address": "0.0.0.0"])
        _ = try await start.value
        await harness.server.stop()
    }

    func testTheOtherInstanceLockBlocksALaunchUntilStop() async throws {
        let harness = try ServerHarness()
        defer { harness.cleanUp() }
        try FileManager.default.createDirectory(at: harness.directory, withIntermediateDirectories: true)
        let held = try XCTUnwrap(try InstanceLock(harness.directory))
        do {
            _ = try await harness.server.start()
            XCTFail("a held lock should refuse the start")
        } catch let failure as LocalServer.Failure {
            XCTAssertEqual(failure, .locked)
        }
        XCTAssertEqual(harness.launches.count, 0)
        held.release()
        let start = Task { try await harness.server.start() }
        let child = await harness.queue.child(0)
        child.message(["type": "ready", "port": 51234, "address": "127.0.0.1"])
        _ = try await start.value
        await harness.server.stop()
    }
}
