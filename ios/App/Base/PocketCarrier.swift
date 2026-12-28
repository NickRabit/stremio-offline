import AVFoundation
import Foundation
import Network
import OfflinePhone

/// Hands the files over to the system, which goes on carrying them while the app sleeps.
@MainActor
final class BackgroundCarrier: NSObject, PocketCarrier {
    static let shared = BackgroundCarrier()
    static let session = "cz.stremiooffline.phone.pocket"

    var told: ((String, PocketNews) -> Void)?
    /// What the system wants to hear once the app has taken everything that came while it slept.
    var finished: (() -> Void)?
    private var resumeData: [String: Data] = [:]
    private var discarded: Set<String> = []
    private var paths: NWPathMonitor?
    /// The transfer that counts for a title once it was started more than once.
    private var newest: [String: Int] = [:]

    private lazy var files: URLSession = {
        let settings = URLSessionConfiguration.background(withIdentifier: Self.session)
        settings.httpShouldSetCookies = false
        settings.httpCookieAcceptPolicy = .never
        settings.httpMaximumConnectionsPerHost = 2
        settings.sessionSendsLaunchEvents = true
        settings.isDiscretionary = false
        settings.timeoutIntervalForResource = 7 * 24 * 3600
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
            let mobile = path.status == .satisfied && path.usesInterfaceType(.cellular)
            Task { @MainActor in moved(mobile) }
        }
        monitor.start(queue: .main)
        paths = monitor
    }

    func carry(_ id: String, _ request: URLRequest, resume: Bool) {
        let task: URLSessionDownloadTask
        if resume, let data = resumeData.removeValue(forKey: id) {
            task = files.downloadTask(withResumeData: data)
        } else {
            task = files.downloadTask(with: request)
        }
        task.taskDescription = id
        newest[id] = task.taskIdentifier
        discarded.remove(id)
        if !resume { resumeData[id] = nil }
        task.resume()
    }

    func stop(_ id: String) {
        discarded.insert(id)
        newest[id] = nil
        // Only a transfer that is started and called off deletes the part the system keeps.
        if let part = resumeData.removeValue(forKey: id) { files.downloadTask(withResumeData: part).cancel() }
        // The answer may come after the same title was handed over again.
        files.getAllTasks { [weak self] tasks in
            Task { @MainActor in
                tasks.filter { $0.taskDescription == id && $0.taskIdentifier != self?.newest[id] }.forEach { $0.cancel() }
            }
        }
    }

    private func title(of task: URLSessionTask) -> String? {
        guard let id = task.taskDescription, !discarded.contains(id) else { return nil }
        return newest[id].map { $0 == task.taskIdentifier } ?? true ? id : nil
    }

    func carried() async -> Set<String> {
        await Set(files.allTasks.filter { $0.state == .running || $0.state == .suspended }.compactMap(\.taskDescription))
    }

    static func look(_ file: URL) async -> PocketLook? {
        let asset = AVURLAsset(url: file)
        guard (try? await asset.load(.isPlayable)) == true else { return PocketLook(playable: false, duration: 0, texts: []) }
        let seconds = (try? await asset.load(.duration)).map(CMTimeGetSeconds) ?? 0
        let duration = seconds.isFinite && seconds > 0 ? seconds : 0
        let tracks = (try? await asset.loadTracks(withMediaType: .subtitle)) ?? []
        // A long film takes seconds to go through.
        let texts = await Task.detached { tracks.map { cues(asset, $0) } }.value
        return PocketLook(playable: true, duration: duration, texts: texts)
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
        finished?()
        finished = nil
    }
}
