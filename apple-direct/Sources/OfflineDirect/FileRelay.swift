import AetherEngine
import Foundation

/// Opens a file and serves it at an address of this device as the kind of stream every Apple player takes, so that a web page can play it.
/// One file at a time.
public actor FileRelay {
    public struct Refused: Error {}

    private var engine: HLSVideoEngine?
    private var turn = 0
    /// Where each sound of the last film lies among everything in the file, so that changing the sound does not read it again.
    private var sounds: (file: String, places: [Int32])?

    public init() {}

    /// `sound` counts only the sounds of the film, `of` says how many the server found.
    public func open(_ url: URL, cookies: [HTTPCookie], at: Double, sound: Int, of count: Int) async throws -> URL {
        close()
        let mine = turn, headers = HTTPCookie.requestHeaderFields(with: cookies)
        var place: Int32?
        if count > 1 {
            if sounds?.file != url.path {
                let found = try await Self.apart { try AetherEngine.probe(url: url, options: LoadOptions(httpHeaders: headers)).audioTracks.map { Int32($0.id) } }
                guard mine == turn else { throw CancellationError() }
                sounds = (url.path, found)
            }
            guard let places = sounds?.places, places.indices.contains(sound) else { throw Refused() }
            place = places[sound]
        }
        let display = await MainActor.run { AetherEngine.displayCapabilities }
        guard mine == turn else { throw CancellationError() }
        let made = HLSVideoEngine(url: url, sourceHTTPHeaders: headers, dvModeAvailable: display.supportsDolbyVision, displaySupportsHDR: display.supportsHDR,
                                  panelIsInHDRMode: display.supportsHDR, audioSourceStreamIndexOverride: place)
        if at > 0 { made.initialStartSeconds = at }
        let address = try await Self.apart { try made.start() }
        // It must not be stopped while it starts, so one nobody waits for any more is stopped here.
        guard mine == turn else {
            Self.stop(made)
            throw CancellationError()
        }
        engine = made
        return address
    }

    public func close() {
        turn += 1
        guard let old = engine else { return }
        engine = nil
        Self.stop(old)
    }

    private static func stop(_ engine: HLSVideoEngine) { DispatchQueue.global(qos: .utility).async { engine.stop() } }

    /// The engine waits for the network where it is called.
    private static func apart<T: Sendable>(_ work: @escaping @Sendable () throws -> T) async throws -> T {
        try await withCheckedThrowingContinuation { answer in
            DispatchQueue.global(qos: .userInitiated).async { answer.resume(with: Result { try work() }) }
        }
    }
}
