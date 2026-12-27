import AVFoundation
import Foundation
import OfflinePhone

/// Hands the files over to the system, which goes on carrying them while the app sleeps.
@MainActor
final class BackgroundCarrier: NSObject, PocketCarrier {
    static let shared = BackgroundCarrier()
    static let session = "cz.stremiooffline.phone.pocket"

    var told: ((String, PocketNews) -> Void)?
    /// What the system wants to hear once the app has taken everything that came while it slept.
    var finished: (() -> Void)?

    private lazy var files: URLSession = {
        let settings = URLSessionConfiguration.background(withIdentifier: Self.session)
        settings.httpShouldSetCookies = false
        settings.httpCookieAcceptPolicy = .never
        settings.sessionSendsLaunchEvents = true
        settings.isDiscretionary = false
        settings.timeoutIntervalForResource = 7 * 24 * 3600
        return URLSession(configuration: settings, delegate: self, delegateQueue: .main)
    }()

    func carry(_ id: String, _ request: URLRequest) {
        let task = files.downloadTask(with: request)
        task.taskDescription = id
        task.resume()
    }

    func stop(_ id: String) {
        files.getAllTasks { tasks in tasks.filter { $0.taskDescription == id }.forEach { $0.cancel() } }
    }

    func carried() async -> Set<String> {
        await Set(files.allTasks.filter { $0.state == .running || $0.state == .suspended }.compactMap(\.taskDescription))
    }

    static func plays(_ file: URL) async -> Bool {
        let asset = AVURLAsset(url: file)
        return (try? await asset.load(.isPlayable)) == true
    }

    static func room() -> Int {
        let place = URL.applicationSupportDirectory
        let values = try? place.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey])
        return Int(clamping: values?.volumeAvailableCapacityForImportantUsage ?? 0)
    }
}

extension BackgroundCarrier: @preconcurrency URLSessionDownloadDelegate {
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
        guard let id = downloadTask.taskDescription else { return }
        let answer = downloadTask.response as? HTTPURLResponse
        let length = answer.map { Int($0.expectedContentLength) }.flatMap { $0 > 0 ? $0 : nil }
        told?(id, .arrived(location, status: answer?.statusCode ?? 0, length: answer?.statusCode == 200 ? length : nil))
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                    totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        guard let id = downloadTask.taskDescription else { return }
        told?(id, .received(Int(totalBytesWritten), of: totalBytesExpectedToWrite > 0 ? Int(totalBytesExpectedToWrite) : nil))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard let error = error as? URLError, error.code != .cancelled, let id = task.taskDescription else { return }
        let away: Set<URLError.Code> = [.notConnectedToInternet, .cannotConnectToHost, .networkConnectionLost, .timedOut, .cannotFindHost]
        told?(id, .failed(offline: away.contains(error.code)))
    }

    func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
        finished?()
        finished = nil
    }
}
