import Darwin
import Foundation

@MainActor
public final class NodeProcess: ServerChild {
    public private(set) var pid: Int32?
    public var onMessage: (([String: Any]) -> Void)? {
        didSet { deliverMessages() }
    }
    public var onExit: ((Int32) -> Void)? {
        didSet { deliverExit() }
    }

    private let process = Process()
    private let input: FileHandle
    private let output: FileHandle
    private let errors: FileHandle
    private let log: FileHandle
    private var stdoutTask: Task<Void, Never>?
    private var stderrTask: Task<Void, Never>?
    private var line: [UInt8] = []
    private var droppingLine = false
    private var messages: [[String: Any]] = []
    private var pendingExit: Int32?
    private var reportedExit = false

    public convenience init(node: URL, boot: URL, entry: URL, log: FileHandle?) {
        self.init(
            node: node,
            boot: boot,
            entry: entry,
            log: log,
            environment: ProcessInfo.processInfo.environment,
            directory: nil
        )
    }

    public convenience init(
        _ launch: ServerLaunch,
        node: URL,
        boot: URL,
        entry: URL,
        log: FileHandle?
    ) {
        self.init(
            node: node,
            boot: boot,
            entry: entry,
            log: log,
            environment: launch.environment,
            directory: launch.directory
        )
    }

    public init(
        node: URL,
        boot: URL,
        entry: URL,
        log: FileHandle?,
        environment: [String: String]?,
        directory: URL?
    ) {
        let inputPipe = Pipe()
        let outputPipe = Pipe()
        let errorPipe = Pipe()
        input = inputPipe.fileHandleForWriting
        output = outputPipe.fileHandleForReading
        errors = errorPipe.fileHandleForReading
        self.log = log ?? .standardError
        setCloseOnExec(input.fileDescriptor)
        setCloseOnExec(output.fileDescriptor)
        setCloseOnExec(errors.fileDescriptor)
        setCloseOnExec(inputPipe.fileHandleForReading.fileDescriptor)
        setCloseOnExec(outputPipe.fileHandleForWriting.fileDescriptor)
        setCloseOnExec(errorPipe.fileHandleForWriting.fileDescriptor)
        _ = fcntl(input.fileDescriptor, F_SETNOSIGPIPE, 1)

        process.executableURL = node
        process.arguments = [boot.path]
        process.currentDirectoryURL = directory
        process.standardInput = inputPipe
        process.standardOutput = outputPipe
        process.standardError = errorPipe
        var childEnvironment = environment ?? ProcessInfo.processInfo.environment
        childEnvironment["SERVER_ENTRY"] = entry.path
        process.environment = childEnvironment

        process.terminationHandler = { [weak self] finished in
            let status = finished.terminationReason == .exit ? finished.terminationStatus : 128 + finished.terminationStatus
            Task { @MainActor in await self?.processEnded(status) }
        }
        do {
            try process.run()
            pid = process.processIdentifier
            let outputDescriptor = output.fileDescriptor
            let errorDescriptor = errors.fileDescriptor
            let owner = self
            stdoutTask = Task.detached {
                await Self.readLines(outputDescriptor) { bytes in
                    await owner.receiveStdout(bytes)
                }
                await owner.receiveStdoutEnd()
            }
            stderrTask = Task.detached {
                await Self.copy(from: errorDescriptor) { bytes in
                    await owner.receiveStderr(bytes)
                }
            }
        } catch {
            let line = Data("The local server process could not start: \(error.localizedDescription)\n".utf8)
            try? self.log.write(contentsOf: line)
            Task { @MainActor [weak self] in
                self?.pendingExit = 127
                self?.closePipes()
                self?.deliverExit()
            }
        }
    }

    public func send(_ message: [String: Any]) throws {
        guard !reportedExit, process.isRunning, JSONSerialization.isValidJSONObject(message) else {
            throw NodeProcessError.writeFailed
        }
        var data = try JSONSerialization.data(withJSONObject: message, options: [])
        data.append(0x0a)
        try input.write(contentsOf: data)
    }

    public func terminate() {
        if process.isRunning { process.terminate() }
    }

    public func closeInput() {
        try? input.close()
    }

    public func kill() {
        if let pid, pid > 0 { Darwin.kill(pid, SIGKILL) }
    }

    private func receiveStdout(_ bytes: Data) {
        for byte in bytes {
            if byte == 0x0a {
                acceptLine()
            } else if !droppingLine {
                line.append(byte)
                if line.count > 1_048_576 {
                    line.removeAll(keepingCapacity: false)
                    droppingLine = true
                }
            }
        }
    }

    private func receiveStdoutEnd() {
        if droppingLine {
            writeLog("The local server wrote a message larger than 1 MB.\n")
        } else if !line.isEmpty {
            acceptLine()
        }
    }

    private func acceptLine() {
        defer {
            line.removeAll(keepingCapacity: true)
            droppingLine = false
        }
        if droppingLine {
            writeLog("The local server wrote a message larger than 1 MB.\n")
            return
        }
        if line.last == 0x0d { line.removeLast() }
        let text = String(decoding: line, as: UTF8.self)
        guard let data = text.data(using: .utf8),
              let value = try? JSONSerialization.jsonObject(with: data),
              let message = value as? [String: Any] else {
            writeLog("The local server wrote a non-JSON line: \(text)\n")
            return
        }
        messages.append(message)
        deliverMessages()
    }

    private func receiveStderr(_ bytes: Data) {
        try? log.write(contentsOf: bytes)
    }

    private func writeLog(_ text: String) {
        if let data = text.data(using: .utf8) { try? log.write(contentsOf: data) }
    }

    private func deliverMessages() {
        guard let onMessage else { return }
        let pending = messages
        messages.removeAll()
        for message in pending { onMessage(message) }
    }

    private func processEnded(_ code: Int32) async {
        await stdoutTask?.value
        await stderrTask?.value
        closePipes()
        pendingExit = code
        deliverExit()
    }

    private func closePipes() {
        try? input.close()
        try? output.close()
        try? errors.close()
    }

    private func deliverExit() {
        guard !reportedExit, let pendingExit, let onExit else { return }
        reportedExit = true
        self.pendingExit = nil
        messages.removeAll()
        onExit(pendingExit)
    }

    nonisolated private static func readLines(
        _ descriptor: Int32,
        receive: @escaping @Sendable (Data) async -> Void
    ) async {
        while true {
            var buffer = [UInt8](repeating: 0, count: 65_536)
            let count = buffer.withUnsafeMutableBytes { Darwin.read(descriptor, $0.baseAddress, $0.count) }
            if count > 0 {
                await receive(Data(buffer.prefix(count)))
            } else if count < 0 && errno == EINTR {
                continue
            } else {
                break
            }
        }
    }

    nonisolated private static func copy(
        from descriptor: Int32,
        receive: @escaping @Sendable (Data) async -> Void
    ) async {
        while true {
            var buffer = [UInt8](repeating: 0, count: 65_536)
            let count = buffer.withUnsafeMutableBytes { Darwin.read(descriptor, $0.baseAddress, $0.count) }
            if count > 0 {
                await receive(Data(buffer.prefix(count)))
            } else if count < 0 && errno == EINTR {
                continue
            } else {
                break
            }
        }
    }
}

public enum NodeProcessError: Error, Equatable, Sendable {
    case writeFailed
}

private func setCloseOnExec(_ descriptor: Int32) {
    let flags = fcntl(descriptor, F_GETFD)
    if flags >= 0 { _ = fcntl(descriptor, F_SETFD, flags | FD_CLOEXEC) }
}
