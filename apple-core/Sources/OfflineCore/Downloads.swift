import Foundation
import Observation

/// One download as its row shows it.
public struct Download: Identifiable, Equatable, Sendable {
    public enum Tone: Sendable { case running, waiting, failed, quiet }
    public let id: String
    public let title: String
    public let poster: String?
    public let state: String
    /// How far it is, 0 to 100; nothing when nobody knows.
    public let percent: Int?
    public let speed: Double
    let received: Double
    let total: Double
    let order: Double
    let library: String
    let errorKey: String
    let errorStatus: String

    static let active: Set = ["downloading", "checking", "waiting"]
    private static let failures = [
        "err.noMatchingSource": "err_no_matching_source", "err.sourceHttp": "err_source_http", "err.sourceConnectionLost": "err_source_connection_lost", "err.sourceStalled": "err_source_stalled",
        "err.noSpace": "err_no_space", "err.quotaSpent": "err_quota_spent", "err.downloadIncomplete": "err_download_incomplete", "err.libraryNotWritable": "err_library_not_writable",
        "err.chosenLibraryGone": "err_chosen_library_gone", "err.debridTimeout": "err_debrid_timeout", "err.mediaServerUnavailable": "err_media_server_unavailable",
        "err.storageUnresponsive": "err_storage_unresponsive", "err.downloadCleanupFailed": "err_download_cleanup_failed", "err.debridTokenMissing": "err_debrid_token_missing",
        "err.debridWrongEpisode": "err_debrid_wrong_episode",
    ]

    init(_ raw: JSON) {
        (id, title, poster, state) = (raw["id"].words, raw["title"].words, raw["media"]["poster"].text, raw["status"].words)
        (speed, received, total, order) = (raw["speed"].double ?? 0, raw["received"].double ?? 0, raw["total"].double ?? 0, raw["order"].double ?? 0)
        (library, errorKey, errorStatus) = (raw["libraryId"].words, raw["errorKey"].words, raw["errorVars"]["status"].words)
        let done = state == "waiting" ? raw["debridProgress"].double : total > 0 ? received / total * 100 : nil
        percent = done.map { Int(min(100, max(0, $0))) }
    }

    public var failed: Bool { state == "failed" }
    public var tone: Tone { state == "downloading" ? .running : state == "waiting" ? .waiting : failed ? .failed : .quiet }

    public func status(_ texts: Texts) -> String {
        texts("downloads_status_" + (["waiting", "checking", "downloading", "paused", "failed"].contains(state) ? state : "queued"))
    }

    public func detail(_ texts: Texts, libraries: [String: String]) -> String {
        if failed { return texts(Self.failures[errorKey] ?? "tv_downloads_failed_other", errorStatus) }
        if state == "waiting" { return texts("downloads_waiting_debrid") }
        guard total > 0 else { return "" }
        let done = Labels.size(received, texts)
        return [texts("tv_downloads_progress", done.isEmpty ? "0 kB" : done, Labels.size(total, texts)), libraries[library] ?? ""].joinedBy(" · ")
    }

    /// The speed and the time to the end.
    public func numbers(_ texts: Texts) -> String {
        let pace = Labels.size(speed, texts)
        return [pace.isEmpty ? "" : pace + "/s", left.map { texts("tv_downloads_left", $0) } ?? ""].joinedBy(" · ")
    }

    var left: String? {
        guard state == "downloading", total > 0, speed > 0 else { return nil }
        let seconds = Int(max(0, ((total - received) / speed).rounded(.up)))
        if seconds < 60 { return "\(seconds) s" }
        let minutes = (seconds + 59) / 60
        return minutes < 60 ? "\(minutes) min" : "\(minutes / 60) h \(minutes % 60) min"
    }
}

/// The downloads that run or have failed. They are only looked at here; the web manages them.
@MainActor @Observable
public final class DownloadsModel {
    public struct Counts: Equatable, Sendable { public var queued = 0, paused = 0, failed = 0 }
    public private(set) var phase = CardGrid.Phase.loading
    public private(set) var rows: [Download] = []
    public private(set) var counts = Counts()
    /// There is something in the queue, running or not.
    public private(set) var hasQueue = false
    /// Several answers in a row were lost, so the rows may no longer be true.
    public private(set) var stale = false
    private var libraries: [String: String] = [:]
    private var misses = 0
    private let client: Client
    private let texts: Texts

    public init(_ client: Client, _ texts: Texts) { (self.client, self.texts) = (client, texts) }

    public var running: Int { rows.count { !$0.failed } }
    public var speed: String {
        let sum = Labels.size(rows.filter { $0.state == "downloading" }.reduce(0) { $0 + $1.speed }, texts)
        return sum.isEmpty ? "" : "↓ \(sum)/s"
    }
    public func detail(_ row: Download) -> String { row.detail(texts, libraries: libraries) }

    /// The names of the libraries are a detail of a row, so the queue never waits for them.
    public func readLibraries() async {
        guard let found = try? await client.libraries() else { return }
        libraries = Dictionary(found.map { ($0["id"].words, $0["name"].words) }, uniquingKeysWith: { $1 })
    }

    public func look() async {
        do {
            let jobs = try await client.downloads().map { Download($0) }
            let ranked = jobs.sorted { ($0.order, $0.id) < ($1.order, $1.id) }
            rows = ranked.filter { Download.active.contains($0.state) } + ranked.filter(\.failed)
            func count(_ state: String) -> Int { jobs.count { $0.state == state } }
            counts = Counts(queued: count("queued"), paused: count("paused"), failed: count("failed"))
            (hasQueue, misses, stale, phase) = (!jobs.isEmpty, 0, false, .ready)
        } catch {
            if Task.isCancelled { return }
            misses += 1
            if phase == .ready { stale = misses >= 2 } else { phase = .failed }
        }
    }

    /// Keeps the rows fresh for as long as the page is on screen.
    public func watch() async {
        Task { await readLibraries() }
        repeat { await look() } while (try? await Task.sleep(for: .seconds(3))) != nil
    }
}
