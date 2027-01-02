import AppKit
import WebKit

/// Files saved from a page. They outlive the page, which may be left while they come.
@MainActor
final class SavedFiles: NSObject {
    static let shared = SavedFiles()
    var began: () -> Void = {}
    var ended: (_ file: String, _ ok: Bool, _ ofChild: Bool) -> Void = { _, _, _ in }
    var isChild: () -> Bool = { false }

    private struct File {
        let part: URL
        let wanted: URL
        /// The file the person agreed to replace.
        let replaces: UInt64?
        let ofChild: Bool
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
        let name = came ? put(file) : nil
        ended(name ?? file.wanted.lastPathComponent, name != nil, file.ofChild)
    }

    /// What the person agreed to replace stays until the new file is whole. A file that appeared there meanwhile, such as
    /// one saved at the same time, stays too, and this one takes a free name. Says under which it is.
    private func put(_ file: File) -> String? {
        do {
            if let replaces = file.replaces, Self.number(file.wanted) == replaces {
                _ = try FileManager.default.replaceItemAt(file.wanted, withItemAt: file.part)
                return file.wanted.lastPathComponent
            }
            let end = file.wanted.pathExtension, name = file.wanted.deletingPathExtension().lastPathComponent
            for count in 1...99 {
                let free = count == 1 ? file.wanted
                    : file.wanted.deletingLastPathComponent().appending(path: "\(name) \(count)" + (end.isEmpty ? "" : "." + end))
                // Moving never writes over a file.
                if Self.number(free) == nil { try FileManager.default.moveItem(at: file.part, to: free); return free.lastPathComponent }
            }
        } catch {}
        return nil
    }

    private static func number(_ file: URL) -> UInt64? {
        (try? FileManager.default.attributesOfItem(atPath: file.path(percentEncoded: false)))?[.systemFileNumber] as? UInt64
    }
}

extension SavedFiles: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        let id = ObjectIdentifier(download)
        guard let wanted = await Dialogs.destination(suggestedFilename, over: downloads[id]?.window), downloads[id] != nil else { return nil }
        // On the same disk, so that the finished file is only moved.
        guard let folder = try? FileManager.default.url(for: .itemReplacementDirectory, in: .userDomainMask, appropriateFor: wanted, create: true) else {
            began()
            ended(wanted.lastPathComponent, false, isChild())
            return nil
        }
        let file = File(part: folder.appending(path: wanted.lastPathComponent), wanted: wanted, replaces: Self.number(wanted), ofChild: isChild())
        files[id] = file
        began()
        return file.part
    }

    func downloadDidFinish(_ download: WKDownload) { end(download, came: true) }
    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) { end(download, came: false) }
}
