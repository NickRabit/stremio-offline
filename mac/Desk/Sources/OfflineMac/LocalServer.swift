import Darwin
import Foundation
import Network

public struct MediaTools: Equatable, Sendable {
    public var ffmpeg: String
    public var ffprobe: String

    public init(ffmpeg: String, ffprobe: String) {
        self.ffmpeg = ffmpeg
        self.ffprobe = ffprobe
    }
}

@MainActor
public protocol ServerChild: AnyObject {
    var pid: Int32? { get }
    var onMessage: (([String: Any]) -> Void)? { get set }
    var onExit: ((Int32) -> Void)? { get set }
    func send(_ message: [String: Any]) throws
    func terminate()
    func kill()
}

public struct ServerLaunch: Equatable, Sendable {
    public var environment: [String: String]
    public var directory: URL

    public init(environment: [String: String], directory: URL) {
        self.environment = environment
        self.directory = directory
    }
}

public struct LANInterface: Equatable, Sendable {
    public var address: String
    public var isIPv4: Bool
    public var isLoopback: Bool

    public init(address: String, isIPv4: Bool, isLoopback: Bool) {
        self.address = address
        self.isIPv4 = isIPv4
        self.isLoopback = isLoopback
    }
}

@MainActor
public final class LocalServer {
    public struct Options {
        public var userData: URL
        public var tools: MediaTools?
        public var parentEnvironment: [String: String]
        public var launch: (ServerLaunch) throws -> ServerChild
        public var probe: (String) async -> Result<StatusInfo, StatusProbe.Failure>
        public var loopbackTaken: (Int) async -> Bool
        public var prepareKey: (URL, [String: String]) -> String
        public var stopTimeout: Duration
        public var startLimit: Duration
        public var onActivity: ((Activity) -> Void)?
        public var onAccountRecovery: ((AccountRecoveryResult) -> Void)?
        public var onUnexpectedExit: (() -> Void)?
        public var onPlannedRestart: (() -> Void)?
        public var log: ((String) -> Void)?

        public init(
            userData: URL,
            tools: MediaTools? = nil,
            parentEnvironment: [String: String] = ProcessInfo.processInfo.environment,
            launch: @escaping (ServerLaunch) throws -> ServerChild,
            probe: @escaping (String) async -> Result<StatusInfo, StatusProbe.Failure> = {
                await StatusProbe.probe($0, session: .shared, timeout: 5)
            },
            loopbackTaken: @escaping (Int) async -> Bool = { await LocalServer.loopbackAnswers(port: $0) },
            prepareKey: @escaping (URL, [String: String]) -> String = {
                MediaKey.prepare(userData: $0, parentEnvironment: $1)
            },
            stopTimeout: Duration = .seconds(5),
            startLimit: Duration = .seconds(180),
            onActivity: ((Activity) -> Void)? = nil,
            onAccountRecovery: ((AccountRecoveryResult) -> Void)? = nil,
            onUnexpectedExit: (() -> Void)? = nil,
            onPlannedRestart: (() -> Void)? = nil,
            log: ((String) -> Void)? = nil
        ) {
            self.userData = userData
            self.tools = tools
            self.parentEnvironment = parentEnvironment
            self.launch = launch
            self.probe = probe
            self.loopbackTaken = loopbackTaken
            self.prepareKey = prepareKey
            self.stopTimeout = stopTimeout
            self.startLimit = startLimit
            self.onActivity = onActivity
            self.onAccountRecovery = onAccountRecovery
            self.onUnexpectedExit = onUnexpectedExit
            self.onPlannedRestart = onPlannedRestart
            self.log = log
        }
    }

    public struct Connection: Equatable, Sendable {
        public var origin: String
        public var port: Int
        public var status: StatusInfo
        public var published: Bool
        public var addresses: [String]

        public init(
            origin: String,
            port: Int,
            status: StatusInfo,
            published: Bool,
            addresses: [String]
        ) {
            self.origin = origin
            self.port = port
            self.status = status
            self.published = published
            self.addresses = addresses
        }
    }

    public enum Failure: Error, Equatable, Sendable {
        case portBusy(Int)
        case locked
        case cancelled
        case silent
        case exited(Int32)
        case refused
        case launch(String)
    }

    public private(set) var connection: Connection?
    public var launchedSettings: LocalSettings? { launchedWith }

    private let options: Options
    private var launchedWith: LocalSettings?
    private var tracked: TrackedChild?
    private var startContext: StartupContext?
    private var startTask: Task<Connection, Error>?
    private var stopTask: Task<Void, Never>?
    private var instanceLock: InstanceLock?
    private var oneShotEnvironment: [String: String]?
    private var recoveryChecks: [String: RecoveryCheck] = [:]

    public init(_ options: Options) {
        self.options = options
    }

    public func start() async throws -> Connection {
        if let stopTask {
            await stopTask.value
        }
        if let startTask {
            return try await startTask.value
        }
        let context = StartupContext(limit: options.startLimit)
        context.onTimeout = { [weak self, weak context] in
            guard let self, let context else { return }
            self.interrupt(context, with: .silent)
        }
        startContext = context
        context.hear()
        let task = Task { @MainActor [weak self] in
            guard let self else { throw Failure.cancelled }
            do {
                let connection = try await self.ensureStarted(context)
                self.finishStart(context, failed: false)
                return connection
            } catch {
                self.finishStart(context, failed: true)
                throw error
            }
        }
        startTask = task
        return try await task.value
    }

    public func abortStart() {
        guard let context = startContext else { return }
        interrupt(context, with: .cancelled)
    }

    public func stop() async {
        if let stopTask {
            await stopTask.value
            return
        }
        abortStart()
        let starting = startTask
        let task = Task { @MainActor [weak self] in
            if let starting { _ = await starting.result }
            guard let self else { return }
            await self.stopCurrent()
            self.instanceLock?.release()
            self.instanceLock = nil
        }
        stopTask = task
        await task.value
        stopTask = nil
    }

    public func setOneShotEnvironment(_ extra: [String: String]) {
        oneShotEnvironment = extra
    }

    public func clearOneShotEnvironment() {
        oneShotEnvironment = nil
    }

    public func checkAccountRecovery(
        username: String,
        recoveryKey: String,
        password: String? = nil
    ) async -> AccountRecoveryCheckResult {
        guard connection != nil, let tracked, !tracked.exited else {
            return AccountRecoveryCheckResult(outcome: .unavailable)
        }
        let requestID = UUID().uuidString.lowercased()
        var message: [String: Any] = [
            "type": "desktop-recovery-key-check",
            "requestId": requestID,
            "username": username,
            "key": recoveryKey,
        ]
        if let password { message["password"] = password }
        return await withCheckedContinuation { continuation in
            let timeout = Task { @MainActor [weak self] in
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                self?.expireRecovery(requestID)
            }
            recoveryChecks[requestID] = RecoveryCheck(continuation: continuation, timeout: timeout)
            do {
                try tracked.child.send(message)
            } catch {
                if let pending = recoveryChecks.removeValue(forKey: requestID) {
                    pending.timeout.cancel()
                    pending.continuation.resume(returning: AccountRecoveryCheckResult(outcome: .unavailable))
                }
            }
        }
    }

    private func ensureStarted(_ context: StartupContext) async throws -> Connection {
        if let connection, !context.isInterrupted {
            let wanted = LocalSettings.read(options.userData)
            if let launchedWith, sameSettings(wanted, launchedWith) {
                return connection
            }
            options.log?("The local settings changed, restarting the local server.")
            await stopTracked()
        }
        if let interrupted = context.interrupted { throw interrupted }
        return try await startBackend(context)
    }

    private func startBackend(_ context: StartupContext) async throws -> Connection {
        // The server of an app that was killed is still finishing its writing, and holds the port.
        for _ in 0..<80 where instanceLock == nil && !context.isInterrupted && InstanceLock.isServerLeft(options.userData) {
            try? await Task.sleep(for: .milliseconds(100))
        }
        if let interrupted = context.interrupted { throw interrupted }
        let settings = LocalSettings.read(options.userData)
        if settings.publish {
            if await options.loopbackTaken(settings.publishPort) {
                throw Failure.portBusy(settings.publishPort)
            }
            return try await launch(port: settings.publishPort, settings: settings, context: context)
        }
        let remembered = LocalServer.readRememberedPort(options.userData)
        let attempts = remembered == nil ? [0] : [remembered ?? 0, 0]
        var lastFailure: Failure = .refused
        for (index, port) in attempts.enumerated() {
            if let interrupted = context.interrupted { throw interrupted }
            do {
                return try await launch(port: port, settings: settings, context: context)
            } catch let failure as Failure {
                lastFailure = failure
                if port == 0 || failure != .portBusy(port) || index + 1 == attempts.count {
                    throw failure
                }
            }
        }
        throw lastFailure
    }

    private func launch(
        port: Int,
        settings: LocalSettings,
        context: StartupContext
    ) async throws -> Connection {
        if let interrupted = context.interrupted { throw interrupted }
        let oneShot = oneShotEnvironment
        oneShotEnvironment = nil
        launchedWith = settings

        var keyFile = MediaKey.path(in: options.userData)
        let prepared = options.prepareKey(options.userData, options.parentEnvironment)
        if !prepared.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { keyFile = prepared }
        var environment = LocalServer.localBackendEnv(
            parentEnvironment: options.parentEnvironment,
            userData: options.userData,
            port: port,
            settings: settings,
            tools: options.tools
        )
        environment[MediaKey.fileEnvironment] = keyFile
        if let oneShot {
            for (key, value) in oneShot { environment[key] = value }
        }
        if let interrupted = context.interrupted {
            launchedWith = nil
            throw interrupted
        }
        try ensureInstanceLock()
        if let interrupted = context.interrupted {
            launchedWith = nil
            throw interrupted
        }

        let child: ServerChild
        do {
            child = try options.launch(ServerLaunch(environment: environment, directory: options.userData))
        } catch {
            launchedWith = nil
            throw Failure.launch(error.localizedDescription)
        }
        if let pid = child.pid { instanceLock?.belongs(to: pid) }
        let tracked = TrackedChild(child: child)
        tracked.port = port
        context.tracked = tracked
        tracked.context = context
        self.tracked = tracked
        child.onMessage = { [weak self, weak tracked] message in
            guard let self, let tracked else { return }
            self.received(message, from: tracked)
        }
        child.onExit = { [weak self, weak tracked] code in
            guard let self, let tracked else { return }
            self.childExited(code, from: tracked)
        }

        let ready = await tracked.awaitReady()
        guard case let .success(address) = ready else {
            await stopTracked()
            if case let .failure(failure) = ready { throw failure }
            throw Failure.refused
        }
        context.hear()
        let accepted = settings.publish
            ? [LocalServer.publishedHost, "::"]
            : [LocalServer.localHost]
        guard accepted.contains(address.address) else {
            await stopTracked()
            throw Failure.launch("The local server did not bind to the expected address.")
        }
        guard let origin = ServerAddress.parseServerOrigin("http://\(LocalServer.localHost):\(address.port)") else {
            await stopTracked()
            throw Failure.launch("The local server reported an invalid port.")
        }

        let probed = await probeStatus(origin.origin, context: context)
        let result: Result<StatusInfo, StatusProbe.Failure>
        switch probed {
        case let .status(value):
            result = value
        case .failure:
            let failure = context.interrupted ?? .refused
            await stopTracked()
            throw failure
        }
        guard case let .success(status) = result else {
            await stopTracked()
            throw Failure.refused
        }
        let addresses = settings.publish
            ? LocalServer.lanAddresses(port: address.port, names: LocalServer.localHostNames())
            : []
        let connected = Connection(
            origin: origin.origin,
            port: address.port,
            status: status,
            published: settings.publish,
            addresses: addresses
        )
        // It can end between its answer and now.
        guard self.tracked === tracked else { throw context.interrupted ?? Failure.refused }
        connection = connected
        if !settings.publish {
            do {
                try LocalServer.writeRememberedPort(address.port, in: options.userData)
            } catch {
                options.log?("The local port could not be remembered: \(error.localizedDescription)")
            }
        }
        return connected
    }

    private func probeStatus(
        _ origin: String,
        context: StartupContext
    ) async -> StartupContext.ProbeWait {
        if let interrupted = context.interrupted { return .failure(interrupted) }
        return await withCheckedContinuation { continuation in
            if let interrupted = context.interrupted {
                continuation.resume(returning: .failure(interrupted))
                return
            }
            context.probeWaiter = continuation
            let probe = options.probe
            context.probeTask = Task { @MainActor [weak context] in
                let result = await probe(origin)
                guard let context else { return }
                context.finishProbe(.status(result))
            }
        }
    }

    private func interrupt(_ context: StartupContext, with failure: Failure) {
        context.interrupt(failure)
    }

    private func received(_ message: [String: Any], from tracked: TrackedChild) {
        guard self.tracked === tracked else { return }
        if let context = tracked.context, !context.isInterrupted { context.hear() }
        if let ready = ServerMessages.readReadyMessage(message) {
            tracked.resolveReady(.success(ready))
            return
        }
        if let error = ServerMessages.readErrorMessage(message), tracked.ready == nil {
            let failure: Failure = error.code == "EADDRINUSE"
                ? .portBusy(tracked.port)
                : .launch("The local server could not start.")
            tracked.resolveReady(.failure(failure))
            return
        }
        if ServerMessages.isRestartingMessage(message) {
            tracked.restarting = true
        }
        if let reply = ServerMessages.readAccountRecoveryCheckMessage(message) {
            completeRecovery(reply)
        }
        if let recovery = ServerMessages.readAccountRecoveryMessage(message) {
            options.onAccountRecovery?(recovery)
        }
        if connection != nil, let activity = ServerMessages.readActivityMessage(message) {
            options.onActivity?(activity)
        }
    }

    private func childExited(_ code: Int32, from tracked: TrackedChild) {
        tracked.markExited(code)
        if let context = tracked.context, !context.isInterrupted {
            if tracked.ready == nil {
                context.interrupt(.exited(code))
            } else {
                context.interrupt(.refused)
            }
        }
        guard self.tracked === tracked else { return }
        let wasConnected = connection != nil
        self.tracked = nil
        connection = nil
        launchedWith = nil
        tracked.context = nil
        clearRecoveryChecks()
        guard wasConnected else { return }
        if tracked.restarting {
            options.onPlannedRestart?()
            return
        }
        instanceLock?.release()
        instanceLock = nil
        options.log?("The local server exited (code \(code)).")
        options.onUnexpectedExit?()
    }

    private func finishStart(_ context: StartupContext, failed: Bool) {
        context.finish()
        if startContext === context {
            startContext = nil
            startTask = nil
        }
        if failed, tracked == nil, connection == nil {
            instanceLock?.release()
            instanceLock = nil
        }
    }

    private func ensureInstanceLock() throws {
        if instanceLock != nil { return }
        do {
            guard let lock = try InstanceLock(options.userData) else { throw Failure.locked }
            instanceLock = lock
        } catch let failure as Failure {
            throw failure
        } catch {
            throw Failure.launch(error.localizedDescription)
        }
    }

    private func stopTracked() async {
        guard let tracked else {
            connection = nil
            launchedWith = nil
            clearRecoveryChecks()
            return
        }
        self.tracked = nil
        connection = nil
        launchedWith = nil
        tracked.context = nil
        clearRecoveryChecks()
        await stop(tracked)
    }

    private func stopCurrent() async {
        if let tracked {
            self.tracked = nil
            connection = nil
            launchedWith = nil
            tracked.context = nil
            clearRecoveryChecks()
            await stop(tracked)
        } else {
            connection = nil
            launchedWith = nil
            clearRecoveryChecks()
        }
    }

    private func stop(_ tracked: TrackedChild) async {
        if tracked.exited { return }
        tracked.child.terminate()
        if await tracked.waitForStop(timeout: options.stopTimeout) { return }
        tracked.child.kill()
        _ = await tracked.waitForExit()
    }

    private func completeRecovery(_ reply: AccountRecoveryCheckReply) {
        guard let pending = recoveryChecks.removeValue(forKey: reply.requestID) else { return }
        pending.timeout.cancel()
        pending.continuation.resume(
            returning: AccountRecoveryCheckResult(outcome: reply.outcome, reason: reply.reason)
        )
    }

    private func expireRecovery(_ requestID: String) {
        guard let pending = recoveryChecks.removeValue(forKey: requestID) else { return }
        pending.continuation.resume(returning: AccountRecoveryCheckResult(outcome: .unavailable))
    }

    private func clearRecoveryChecks() {
        let pending = Array(recoveryChecks.values)
        recoveryChecks.removeAll()
        for check in pending {
            check.timeout.cancel()
            check.continuation.resume(returning: AccountRecoveryCheckResult(outcome: .unavailable))
        }
    }
}

private let LOCAL_HOST = "127.0.0.1"
private let PUBLISHED_HOST = "0.0.0.0"

private func sameSettings(_ first: LocalSettings, _ second: LocalSettings) -> Bool {
    first.allowPrivateAddons == second.allowPrivateAddons
        && first.publish == second.publish
        && first.publishPort == second.publishPort
        && first.downloadDir == second.downloadDir
        && first.useSystemFfmpeg == second.useSystemFfmpeg
}

@MainActor
extension LocalServer {
    public static let localHost = "127.0.0.1"
    public static let publishedHost = "0.0.0.0"
    public static let instanceDirectory = "instance"
    public static let downloadsDirectory = "downloads"
    public static let portFile = "local-backend.json"
    public static let localPartition = "persist:stremio-local"
    public static let macToolDirectories = ["/opt/homebrew/bin", "/usr/local/bin"]
    private static let macFallbackPath = "/usr/bin:/bin:/usr/sbin:/sbin"

    public static func localBackendEnv(
        parentEnvironment: [String: String],
        userData: URL,
        port: Int,
        settings: LocalSettings = .defaults,
        tools: MediaTools? = nil,
        directoryExists: (String) -> Bool = { path in
            var directory: ObjCBool = false
            return FileManager.default.fileExists(atPath: path, isDirectory: &directory) && directory.boolValue
        }
    ) -> [String: String] {
        var environment = parentEnvironment
        environment.removeValue(forKey: "NODE_OPTIONS")
        environment.removeValue(forKey: "NODE_PATH")
        environment.removeValue(forKey: "ELECTRON_RUN_AS_NODE")
        environment["HOST"] = settings.publish ? publishedHost : localHost
        environment["HOST_CHECK"] = settings.publish ? "published" : "loopback"
        if settings.publish {
            environment["HOST_NAMES"] = localHostNames().joined(separator: ",")
        } else {
            environment.removeValue(forKey: "HOST_NAMES")
        }
        environment["DESKTOP_LOCAL_BACKEND"] = "1"
        environment["PORT"] = String(port)
        environment["DATA_DIR"] = userData.appendingPathComponent(instanceDirectory).path
        environment["DOWNLOAD_DIR"] = settings.downloadDir
            ?? userData.appendingPathComponent(downloadsDirectory).path
        if (environment[MediaKey.fileEnvironment] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            environment[MediaKey.fileEnvironment] = MediaKey.path(in: userData)
        }
        if settings.allowPrivateAddons { environment["ALLOW_PRIVATE_ADDONS"] = "1" }
        let inheritedPath = environment["PATH"]
        let base = inheritedPath.flatMap { $0.isEmpty ? nil : $0 } ?? macFallbackPath
        var present = Set(
            base.split(separator: ":", omittingEmptySubsequences: false).map {
                withoutTrailingSlash(String($0))
            }
        )
        var additions: [String] = []
        for directory in macToolDirectories
        where directoryExists(directory) && !present.contains(withoutTrailingSlash(directory)) {
            present.insert(withoutTrailingSlash(directory))
            additions.append(directory)
        }
        environment["PATH"] = additions.isEmpty ? base : base + ":" + additions.joined(separator: ":")
        if let tools {
            if (environment["FFMPEG_PATH"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                environment["FFMPEG_PATH"] = tools.ffmpeg
            }
            if (environment["FFPROBE_PATH"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                environment["FFPROBE_PATH"] = tools.ffprobe
            }
        }
        return environment
    }

    public static func environment(
        parentEnvironment: [String: String],
        userData: URL,
        port: Int,
        settings: LocalSettings,
        tools: MediaTools? = nil
    ) -> [String: String] {
        localBackendEnv(
            parentEnvironment: parentEnvironment,
            userData: userData,
            port: port,
            settings: settings,
            tools: tools
        )
    }

    public static func readRememberedPort(_ directory: URL) -> Int? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent(portFile)),
              let value = try? JSONSerialization.jsonObject(with: data),
              let body = value as? [String: Any],
              let port = integer(body["port"]), (1...65535).contains(port) else { return nil }
        return port
    }

    public static func writeRememberedPort(_ port: Int, in directory: URL) throws {
        var data = Data(#"{"port":"#.utf8)
        data.append(Data(String(port).utf8))
        data.append(Data([0x7d, 0x0a]))
        try StoredFile.write(data, to: directory.appendingPathComponent(portFile))
    }

    public static func localHostNames() -> [String] {
        localHostNames(hostname: ProcessInfo.processInfo.hostName, announced: bonjourName())
    }

    public static func localHostNames(hostname: String?, announced: String?) -> [String] {
        var names: [String] = []
        for candidate in [announced, hostname] {
            guard let candidate else { continue }
            let name = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if name.isEmpty { continue }
            let local = name.hasSuffix(".local") ? name : name + ".local"
            if !names.contains(local) { names.append(local) }
        }
        return names
    }

    public static func lanAddresses(
        interfaces: [String: [LANInterface]],
        port: Int,
        names: [String]
    ) -> [String] {
        var addresses: [String] = []
        func add(_ address: String) {
            if !addresses.contains(address) { addresses.append(address) }
        }
        for entries in interfaces.values {
            for entry in entries
            where entry.isIPv4 && !entry.isLoopback {
                add("http://\(entry.address):\(port)")
            }
        }
        for name in names { add("http://\(name):\(port)") }
        return addresses
    }

    /// Where a television in the home reaches the server at this port. It is given one address only, so that of a VPN or of a
    /// virtual machine will not do. Nothing without a network.
    public static func homeAddress(port: Int) -> String? { homeAddress(interfaces: networkInterfaces(), port: port) }

    public static func homeAddress(interfaces: [(name: String, address: String)], port: Int) -> String? {
        interfaces.filter { $0.name.hasPrefix("en") && !$0.address.hasPrefix("169.254.") }
            .min { $0.name.localizedStandardCompare($1.name) == .orderedAscending }
            .map { "http://\($0.address):\(port)" }
    }

    public static func lanAddresses(port: Int, names: [String]) -> [String] {
        lanAddresses(interfaces: systemInterfaces(), port: port, names: names)
    }

    public static func loopbackAnswers(port: Int, timeoutMilliseconds: Int = 1_000) async -> Bool {
        guard port > 0, port <= 65535, let endpointPort = NWEndpoint.Port(rawValue: UInt16(port)) else {
            return false
        }
        let gate = ContinuationGate<Bool>()
        let connection = NWConnection(host: NWEndpoint.Host(localHost), port: endpointPort, using: .tcp)
        connection.stateUpdateHandler = { state in
            switch state {
            case .ready:
                gate.resolve(true)
            case .failed, .cancelled:
                gate.resolve(false)
            default:
                break
            }
        }
        connection.start(queue: DispatchQueue.global(qos: .utility))
        let timeout = Task.detached {
            do { try await Task.sleep(for: .milliseconds(timeoutMilliseconds)) } catch { return }
            gate.resolve(false)
        }
        let answer = await gate.wait()
        timeout.cancel()
        connection.cancel()
        return answer
    }

    private static func withoutTrailingSlash(_ entry: String) -> String {
        entry.count > 1 && entry.hasSuffix("/") ? String(entry.dropLast()) : entry
    }

    private static func bonjourName() -> String? {
        let process = Process()
        let pipe = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/sbin/scutil")
        process.arguments = ["--get", "LocalHostName"]
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            process.waitUntilExit()
            let name = String(decoding: data, as: UTF8.self)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            return name.isEmpty ? nil : name
        } catch {
            return nil
        }
    }

    private static func systemInterfaces() -> [String: [LANInterface]] {
        Dictionary(grouping: networkInterfaces(loopback: true), by: \.name).mapValues { found in
            found.map { LANInterface(address: $0.address, isIPv4: true, isLoopback: $0.loopback) }
        }
    }

    private static func networkInterfaces() -> [(name: String, address: String)] {
        networkInterfaces(loopback: false).map { ($0.name, $0.address) }
    }

    private static func networkInterfaces(loopback wanted: Bool) -> [(name: String, address: String, loopback: Bool)] {
        var result: [(name: String, address: String, loopback: Bool)] = []
        var head: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&head) == 0 else { return result }
        defer { freeifaddrs(head) }
        var current = head
        while let interface = current {
            defer { current = interface.pointee.ifa_next }
            guard let address = interface.pointee.ifa_addr,
                  address.pointee.sa_family == UInt8(AF_INET) else { continue }
            var host = [CChar](repeating: 0, count: Int(NI_MAXHOST))
            guard getnameinfo(
                address,
                socklen_t(address.pointee.sa_len),
                &host,
                socklen_t(host.count),
                nil,
                0,
                NI_NUMERICHOST
            ) == 0 else { continue }
            let loopback = interface.pointee.ifa_flags & UInt32(IFF_LOOPBACK) != 0
            if loopback, !wanted { continue }
            result.append((String(cString: interface.pointee.ifa_name), String(cString: host), loopback))
        }
        return result
    }
}

@MainActor
private final class TrackedChild {
    let child: ServerChild
    var port = 0
    weak var context: StartupContext?
    var ready: Result<BoundAddress, LocalServer.Failure>?
    var restarting = false
    var exited = false
    var exitCode: Int32?
    private var readyWaiter: CheckedContinuation<Result<BoundAddress, LocalServer.Failure>, Never>?
    private var exitWaiters: [CheckedContinuation<Int32, Never>] = []
    private var stopWaiter: CheckedContinuation<Bool, Never>?
    private var exitTimeout: Task<Void, Never>?

    init(child: ServerChild) {
        self.child = child
    }

    func resolveReady(_ result: Result<BoundAddress, LocalServer.Failure>) {
        guard ready == nil else { return }
        ready = result
        if let readyWaiter {
            self.readyWaiter = nil
            readyWaiter.resume(returning: result)
        }
    }

    func awaitReady() async -> Result<BoundAddress, LocalServer.Failure> {
        if let ready { return ready }
        return await withCheckedContinuation { continuation in
            if let ready {
                continuation.resume(returning: ready)
            } else {
                readyWaiter = continuation
            }
        }
    }

    func markExited(_ code: Int32) {
        guard !exited else { return }
        exited = true
        exitCode = code
        let waiters = exitWaiters
        exitWaiters.removeAll()
        for waiter in waiters { waiter.resume(returning: code) }
        if let stopWaiter {
            self.stopWaiter = nil
            stopWaiter.resume(returning: true)
        }
    }

    func waitForExit() async -> Int32 {
        if let exitCode { return exitCode }
        return await withCheckedContinuation { continuation in
            if let exitCode {
                continuation.resume(returning: exitCode)
            } else {
                exitWaiters.append(continuation)
            }
        }
    }

    func waitForStop(timeout: Duration) async -> Bool {
        if exited { return true }
        let timeoutTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: timeout) } catch { return }
            guard let self, let waiter = self.stopWaiter else { return }
            self.stopWaiter = nil
            waiter.resume(returning: false)
        }
        exitTimeout = timeoutTask
        let result = await withCheckedContinuation { continuation in
            if exited {
                continuation.resume(returning: true)
            } else {
                stopWaiter = continuation
            }
        }
        timeoutTask.cancel()
        exitTimeout = nil
        return result
    }
}

@MainActor
private final class StartupContext {
    enum ProbeWait {
        case status(Result<StatusInfo, StatusProbe.Failure>)
        case failure(LocalServer.Failure)
    }

    private let limit: Duration
    weak var tracked: TrackedChild?
    var interrupted: LocalServer.Failure?
    var onTimeout: (() -> Void)?
    var probeWaiter: CheckedContinuation<ProbeWait, Never>?
    var probeTask: Task<Void, Never>?
    private var silenceTask: Task<Void, Never>?

    init(limit: Duration) {
        self.limit = limit
    }

    var isInterrupted: Bool { interrupted != nil }

    func hear() {
        silenceTask?.cancel()
        let limit = self.limit
        silenceTask = Task { @MainActor [weak self] in
            do { try await Task.sleep(for: limit) } catch { return }
            guard !Task.isCancelled else { return }
            self?.onTimeout?()
        }
    }

    func finish() {
        silenceTask?.cancel()
        silenceTask = nil
        probeTask?.cancel()
        probeTask = nil
        probeWaiter = nil
    }

    func interrupt(_ failure: LocalServer.Failure) {
        guard interrupted == nil else { return }
        interrupted = failure
        silenceTask?.cancel()
        silenceTask = nil
        probeTask?.cancel()
        probeTask = nil
        tracked?.resolveReady(.failure(failure))
        if let probeWaiter {
            self.probeWaiter = nil
            probeWaiter.resume(returning: .failure(failure))
        }
    }

    func finishProbe(_ result: StartupContext.ProbeWait) {
        guard let probeWaiter else { return }
        self.probeWaiter = nil
        probeTask = nil
        probeWaiter.resume(returning: result)
    }
}

@MainActor
private struct RecoveryCheck {
    let continuation: CheckedContinuation<AccountRecoveryCheckResult, Never>
    let timeout: Task<Void, Never>
}

private final class ContinuationGate<Value: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value?
    private var waiter: CheckedContinuation<Value, Never>?

    func wait() async -> Value {
        await withCheckedContinuation { continuation in
            lock.lock()
            if let value {
                lock.unlock()
                continuation.resume(returning: value)
            } else {
                waiter = continuation
                lock.unlock()
            }
        }
    }

    func resolve(_ value: Value) {
        lock.lock()
        guard self.value == nil else {
            lock.unlock()
            return
        }
        self.value = value
        let waiter = self.waiter
        self.waiter = nil
        lock.unlock()
        waiter?.resume(returning: value)
    }
}
