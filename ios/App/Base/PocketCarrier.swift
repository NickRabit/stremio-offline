import AVFoundation
import Foundation
import Network
import OfflineCore
import OfflinePhone

/// Hands the files over to the system, which goes on carrying them while the app sleeps.
@MainActor
final class BackgroundCarrier: NSObject, PocketCarrier {
    #if !os(macOS)
    static let shared = BackgroundCarrier("cz.stremiooffline.phone.pocket")
    #endif

    private let name: String

    var told: ((String, PocketNews) -> Void)?
    private var resumeData: [String: Data] = [:]
    private var discarded: Set<String> = []
    private var paths: NWPathMonitor?
    /// The transfer that counts for a title. The system may still hold older ones.
    private var tasks: [String: URLSessionTask] = [:]

    /// The system keeps the transfers under the name, also while the app is not running.
    init(_ name: String) { self.name = name }

    private lazy var files: URLSession = {
        let settings = URLSessionConfiguration.background(withIdentifier: name)
        settings.httpShouldSetCookies = false
        settings.httpCookieAcceptPolicy = .never
        settings.httpMaximumConnectionsPerHost = 2
        settings.sessionSendsLaunchEvents = true
        settings.isDiscretionary = false
        settings.timeoutIntervalForResource = 7 * 24 * 3600
        // A conversion that starts over is silent until it gets back to where the transfer broke.
        settings.timeoutIntervalForRequest = 15 * 60
        return URLSession(configuration: settings, delegate: self, delegateQueue: .main)
    }()

    /// Tells whether mobile data is all there is, now and after every change.
    func watch(_ moved: @escaping @MainActor (Bool) -> Void) {
        #if DEBUG
        if ProcessInfo.processInfo.environment["ATV_MOBILE"] == "1" {
            Task { moved(true) }
            return
        }
        #endif
        paths?.cancel()
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { path in
            #if os(macOS)
            // A Mac pays by the megabyte through somebody's phone, which is a Wi-Fi network to it.
            let mobile = path.status == .satisfied && path.isExpensive
            #else
            let mobile = path.status == .satisfied && path.usesInterfaceType(.cellular)
            #endif
            Task { @MainActor in moved(mobile) }
        }
        monitor.start(queue: .main)
        paths = monitor
    }

    func carry(_ id: String, _ request: URLRequest, resume: Bool) {
        let task: URLSessionDownloadTask
        if !resume { dropPart(id) }
        if let data = resumeData.removeValue(forKey: id) {
            task = files.downloadTask(withResumeData: data)
        } else {
            task = files.downloadTask(with: request)
        }
        task.taskDescription = id
        tasks[id] = task
        discarded.remove(id)
        task.resume()
    }

    func stop(_ id: String) {
        discarded.insert(id)
        // The app may be put to sleep before the system says what it carries, so the known one is called off at once.
        let known = tasks.removeValue(forKey: id)
        known?.cancel()
        dropPart(id)
        guard known == nil else { return }
        // The answer may come after the same title was handed over again.
        files.getAllTasks { [weak self] all in
            Task { @MainActor in
                all.filter { $0.taskDescription == id && $0.taskIdentifier != self?.tasks[id]?.taskIdentifier }.forEach { $0.cancel() }
            }
        }
    }

    /// Only a transfer that is started and called off deletes the part the system keeps.
    private func dropPart(_ id: String) {
        if let part = resumeData.removeValue(forKey: id) { files.downloadTask(withResumeData: part).cancel() }
    }

    private func title(of task: URLSessionTask) -> String? {
        guard let id = task.taskDescription, !discarded.contains(id) else { return nil }
        return tasks[id].map { $0.taskIdentifier == task.taskIdentifier } ?? true ? id : nil
    }

    func carried() async -> [String: Bool] {
        let all = await files.allTasks.filter { $0.state == .running || $0.state == .suspended }
        for task in all.sorted(by: { $0.taskIdentifier > $1.taskIdentifier }) {
            guard let id = task.taskDescription else { continue }
            if let known = tasks[id] {
                if known.taskIdentifier != task.taskIdentifier { task.cancel() }
            } else {
                tasks[id] = task
            }
        }
        return Dictionary(all.compactMap { task in
            guard let id = task.taskDescription, tasks[id]?.taskIdentifier == task.taskIdentifier else { return nil }
            return (id, task.originalRequest?.allowsCellularAccess ?? true)
        }, uniquingKeysWith: { $1 })
    }

    static func look(_ file: URL) async -> PocketLook? {
        let asset = AVURLAsset(url: file)
        guard (try? await asset.load(.isPlayable)) == true else { return PocketLook(playable: false, duration: 0, texts: []) }
        let seconds = (try? await asset.load(.duration)).map(CMTimeGetSeconds) ?? 0
        let duration = seconds.isFinite && seconds > 0 ? seconds : 0
        let tracks = (try? await asset.loadTracks(withMediaType: .subtitle)) ?? []
        // A long film takes seconds to go through.
        let texts = await Task.detached { tracks.map { cues(asset, $0) } }.value
        return PocketLook(playable: true, duration: duration, texts: texts, picture: await picture(asset))
    }

    private static func picture(_ asset: AVAsset) async -> JSON {
        guard let track = try? await asset.loadTracks(withMediaType: .video).first, let laid = try? await track.load(.naturalSize) else { return .null }
        let size = laid.applying((try? await track.load(.preferredTransform)) ?? .identity)
        let kind = (try? await track.load(.formatDescriptions))?.first.map(CMFormatDescriptionGetMediaSubType)
        let vision = kind.map { [kCMVideoCodecType_DolbyVisionHEVC, FourCharCode(0x64766865)].contains($0) } == true
        let hdr = (try? await track.load(.mediaCharacteristics))?.contains(.containsHDRVideo) == true
        let codec: JSON = switch kind {
        case kCMVideoCodecType_H264, FourCharCode(0x61766333): "h264"
        case kCMVideoCodecType_HEVC, FourCharCode(0x68657631), kCMVideoCodecType_DolbyVisionHEVC, FourCharCode(0x64766865): "hevc"
        case kCMVideoCodecType_AV1: "av1"
        default: .null
        }
        return ["heightPixels": .number(PocketLook.lines(size)), "codec": codec, "range": vision ? "dolbyVision" : hdr ? "hdr" : .null]
    }

    private nonisolated static func cues(_ asset: AVAsset, _ track: AVAssetTrack) -> [PocketCue] {
        guard let reader = try? AVAssetReader(asset: asset) else { return [] }
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
        guard reader.canAdd(output) else { return [] }
        reader.add(output)
        guard reader.startReading() else { return [] }
        var cues: [PocketCue] = []
        while let sample = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(sample) else { continue }
            let length = CMBlockBufferGetDataLength(block)
            guard length >= 2 else { continue }
            var bytes = [UInt8](repeating: 0, count: length)
            let copied = bytes.withUnsafeMutableBytes { buffer in
                CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: buffer.baseAddress!)
            }
            guard copied == kCMBlockBufferNoErr else { continue }
            let count = Int(bytes[0]) << 8 | Int(bytes[1])
            guard count > 0 else { continue }
            let payload = Data(bytes[2..<min(bytes.count, count + 2)])
            let text = decode(payload)
            let start = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(sample))
            let lengthOfCue = CMTimeGetSeconds(CMSampleBufferGetDuration(sample))
            guard start.isFinite, lengthOfCue.isFinite else { continue }
            cues.append(PocketCue(start: max(0, start), end: max(0, start) + max(0, lengthOfCue), text: text))
        }
        return cues
    }

    private nonisolated static func decode(_ payload: Data) -> String {
        if payload.starts(with: [0xFF, 0xFE]) {
            return String(data: payload.dropFirst(2), encoding: .utf16LittleEndian) ?? ""
        }
        if payload.starts(with: [0xFE, 0xFF]) {
            return String(data: payload.dropFirst(2), encoding: .utf16BigEndian) ?? ""
        }
        return String(data: payload, encoding: .utf8) ?? ""
    }

    static func room() -> Int {
        let place = URL.applicationSupportDirectory
        let values = try? place.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return Int(clamping: values?.volumeAvailableCapacityForImportantUsage ?? 0)
    }
}

extension BackgroundCarrier: @preconcurrency URLSessionDownloadDelegate {
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let id = title(of: downloadTask) else { return }
        resumeData[id] = nil
        let answer = downloadTask.response as? HTTPURLResponse
        let length = answer.map { Int($0.expectedContentLength) }.flatMap { $0 > 0 ? $0 : nil }
        told?(id, .arrived(location, status: answer?.statusCode ?? 0, length: answer?.statusCode == 200 ? length : nil))
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let id = title(of: downloadTask) else { return }
        told?(id, .received(Int(totalBytesWritten), of: totalBytesExpectedToWrite > 0 ? Int(totalBytesExpectedToWrite) : nil))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error as? URLError, let id = title(of: task) else { return }
        // A person who swipes the app away calls its transfers off; the system leaves what came so far.
        let data = (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] as? Data
        if let data { resumeData[id] = data }
        let away: Set<URLError.Code> = [.notConnectedToInternet, .cannotConnectToHost, .networkConnectionLost, .timedOut, .cannotFindHost]
        told?(id, .failed(offline: away.contains(error.code), resuming: data != nil))
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        Awake.shared.allCame()
    }
}
