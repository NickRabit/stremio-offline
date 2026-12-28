import AVFoundation
import OfflineCore

/// Asks for the licences of one protected film. The keys stay in Apple's own protection and are gone with the film.
final class KeyDesk: NSObject, AVContentKeySessionDelegate, @unchecked Sendable {
    private let session = AVContentKeySession(keySystem: .fairPlayStreaming)
    private let licence: OnlineLicence
    private let failed: @Sendable (Error) -> Void

    init(_ licence: OnlineLicence, for asset: AVURLAsset, failed: @escaping @Sendable (Error) -> Void) {
        (self.licence, self.failed) = (licence, failed)
        super.init()
        session.setDelegate(self, queue: DispatchQueue(label: "licences"))
        session.addContentKeyRecipient(asset)
    }

    func close() {
        session.setDelegate(nil, queue: nil)
        session.expire()
    }

    func contentKeySession(_ session: AVContentKeySession, didProvide request: AVContentKeyRequest) { answer(request) }
    func contentKeySession(_ session: AVContentKeySession, didProvideRenewingContentKeyRequest request: AVContentKeyRequest) { answer(request) }
    func contentKeySession(_ session: AVContentKeySession, contentKeyRequest request: AVContentKeyRequest, didFailWithError error: Error) { failed(error) }

    private func answer(_ request: AVContentKeyRequest) {
        nonisolated(unsafe) let request = request
        Task { [licence, failed] in
            do {
                // The whole name, "skd://" included, as Safari sends it.
                guard let name = request.identifier as? String else { throw CocoaError(.coderInvalidValue) }
                let asked = try await request.makeStreamingContentKeyRequestData(forApp: licence.certificate(), contentIdentifier: Data(name.utf8))
                request.processContentKeyResponse(AVContentKeyResponse(fairPlayStreamingKeyResponseData: try await licence.ask(asked)))
            } catch {
                failed(error)
                request.processContentKeyResponseError(error)
            }
        }
    }
}
