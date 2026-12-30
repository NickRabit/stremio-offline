import AVFoundation
import OfflineCore

/// Asks for the licences of one protected film. The keys stay in Apple's own protection and are gone with the film.
final class KeyDesk: NSObject, AVContentKeySessionDelegate, @unchecked Sendable {
    private let session = AVContentKeySession(keySystem: .fairPlayStreaming)
    private let licence: OnlineLicence
    private let failed: @Sendable (Error) -> Void
    private let lock = NSLock()
    private var closed = false
    private var asking: [UUID: Task<Void, Never>] = [:]

    init(_ licence: OnlineLicence, for asset: AVURLAsset, failed: @escaping @Sendable (Error) -> Void) {
        (self.licence, self.failed) = (licence, failed)
        super.init()
        session.setDelegate(self, queue: DispatchQueue(label: "licences"))
        session.addContentKeyRecipient(asset)
    }

    func close() {
        let left = lock.withLock { closed = true; defer { asking = [:] }; return Array(asking.values) }
        left.forEach { $0.cancel() }
        session.setDelegate(nil, queue: nil)
        session.expire()
    }

    func contentKeySession(_ session: AVContentKeySession, didProvide request: AVContentKeyRequest) { answer(request) }
    func contentKeySession(_ session: AVContentKeySession, didProvideRenewingContentKeyRequest request: AVContentKeyRequest) { answer(request) }
    func contentKeySession(_ session: AVContentKeySession, contentKeyRequest request: AVContentKeyRequest, didFailWithError error: Error) { failed(error) }

    private func answer(_ request: AVContentKeyRequest) {
        nonisolated(unsafe) let request = request
        let mine = UUID()
        lock.lock()
        defer { lock.unlock() }
        if closed { return }
        asking[mine] = Task { [weak self, licence, failed] in
            defer { self?.done(mine) }
            do {
                // The whole name, "skd://" included, as Safari sends it.
                guard let name = request.identifier as? String else { throw CocoaError(.coderInvalidValue) }
                let asked = try await request.makeStreamingContentKeyRequestData(forApp: licence.certificate(), contentIdentifier: Data(name.utf8))
                try Task.checkCancellation()
                let answer = try await licence.ask(asked, OnlineLicence.key(name))
                try Task.checkCancellation()
                request.processContentKeyResponse(AVContentKeyResponse(fairPlayStreamingKeyResponseData: answer))
            } catch {
                // The film was left; nobody waits for this answer.
                if Task.isCancelled { return }
                failed(error)
                request.processContentKeyResponseError(error)
            }
        }
    }

    private func done(_ mine: UUID) { lock.withLock { _ = asking.removeValue(forKey: mine) } }
}
