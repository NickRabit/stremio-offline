import AppKit
import WebKit

/// Files saved from a page. They outlive the page, which may be left while they come.
@MainActor
final class SavedFiles: NSObject {
    static let shared = SavedFiles()
    var began: () -> Void = {}
    var ended: (_ file: String, _ ok: Bool) -> Void = { _, _ in }

    private struct File {
        let part: URL
        let wanted: URL
    }

    private var downloads: [ObjectIdentifier: (download: WKDownload, window: NSWindow?)] = [:]
    private var files: [ObjectIdentifier: File] = [:]

    func take(_ download: WKDownload, over window: NSWindow?) {
        downloads[ObjectIdentifier(download)] = (download, window)
        download.delegate = self
    }

    private func end(_ download: WKDownload, came: Bool) {
        let id = ObjectIdentifier(download)
        downloads[id] = nil
        // Without a place for it nobody waits for the file.
        guard let file = files.removeValue(forKey: id) else { return }
        defer { try? FileManager.default.removeItem(at: file.part.deletingLastPathComponent()) }
        ended(file.wanted.lastPathComponent, came && put(file))
    }

    /// What the person agreed to replace stays until the new file is whole.
    private func put(_ file: File) -> Bool {
        do {
            if FileManager.default.fileExists(atPath: file.wanted.path(percentEncoded: false)) {
                _ = try FileManager.default.replaceItemAt(file.wanted, withItemAt: file.part)
            } else {
                try FileManager.default.moveItem(at: file.part, to: file.wanted)
            }
            return true
        } catch { return false }
    }
}

extension SavedFiles: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let id = ObjectIdentifier(download)
        guard let wanted = await Dialogs.destination(suggestedFilename, over: downloads[id]?.window), downloads[id] != nil else { return nil }
        // On the same disk, so that the finished file is only moved.
        guard let folder = try? FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: wanted, create: true) else {
            began()
            ended(wanted.lastPathComponent, false)
            return nil
        }
        let file = File(part: folder.appending(path: wanted.lastPathComponent), wanted: wanted)
        files[id] = file
        began()
        return file.part
    }

    func downloadDidFinish(_ download: WKDownload) { end(download, came: true) }
    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) { end(download, came: false) }
}
