import Foundation

/// Where the app has what it is made of, and where it keeps its data.
enum Parts {
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"
    static let resources = Bundle.main.resourceURL ?? Bundle.main.bundleURL

    static let node = resources.appending(path: "node")
    static let boot = resources.appending(path: "boot.mjs")
    static let server = resources.appending(path: "runtime/server/dist/index.js")
    static let ffmpeg = resources.appending(path: "ffmpeg")
    static let shell = resources.appending(path: "shell")

    /// The preview has a folder of its own beside the one of the app it will once replace.
    static let data: URL = {
        #if DEBUG
        if let folder = ProcessInfo.processInfo.environment["STREMIO_OFFLINE_DATA"] { return URL(fileURLWithPath: folder, isDirectory: true) }
        #endif
        return URL.applicationSupportDirectory.appending(path: "Stremio Offline Preview", directoryHint: .isDirectory)
    }()

    /// The folder of the desktop app. Nothing is ever written there.
    static var desktopData: URL? {
        #if DEBUG
        if let folder = ProcessInfo.processInfo.environment["STREMIO_OFFLINE_DESKTOP"] { return URL(fileURLWithPath: folder, isDirectory: true) }
        if ProcessInfo.processInfo.environment["STREMIO_OFFLINE_DATA"] != nil { return nil }
        #endif
        return URL.applicationSupportDirectory.appending(path: "@stremio-offline/desktop", directoryHint: .isDirectory)
    }

    static var ffmpegLine: String? {
        let text = try? String(contentsOf: ffmpeg.appending(path: "BUILDINFO.txt"), encoding: .utf8)
        return text?.split(separator: "\n", omittingEmptySubsequences: false).first.map { $0.trimmingCharacters(in: .whitespaces) }.flatMap { $0.isEmpty ? nil : $0 }
    }
}
