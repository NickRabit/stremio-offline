import AVFoundation
import Network

/// A film whose every frame carries its own number as white and black squares, cut into pieces as the server cuts one.
struct NumberedFilm: Sendable {
    static let rate = 24, step = 2.0
    let head: Data, pieces: [Data]

    static func make(seconds: Int) async throws -> NumberedFilm {
        let writer = AVAssetWriter(contentType: .mpeg4Movie), cutter = Cutter()
        writer.outputFileTypeProfile = .mpeg4AppleHLS
        writer.preferredOutputSegmentInterval = CMTime(seconds: step, preferredTimescale: 600)
        writer.initialSegmentStartTime = .zero
        writer.delegate = cutter
        let input = AVAssetWriterInput(mediaType: .video, outputSettings: [
            AVVideoCodecKey: AVVideoCodecType.h264, AVVideoWidthKey: 320, AVVideoHeightKey: 180,
            AVVideoCompressionPropertiesKey: [AVVideoMaxKeyFrameIntervalKey: Int(step) * rate, AVVideoAllowFrameReorderingKey: false],
        ])
        let door = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: input, sourcePixelBufferAttributes: [kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA])
        writer.add(input)
        guard writer.startWriting() else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
        writer.startSession(atSourceTime: .zero)
        for number in 0..<seconds * rate {
            while !input.isReadyForMoreMediaData { try await Task.sleep(for: .milliseconds(1)) }
            guard door.append(try draw(number), withPresentationTime: CMTime(value: CMTimeValue(number), timescale: CMTimeScale(rate))) else { throw writer.error ?? CocoaError(.fileWriteUnknown) }
        }
        input.markAsFinished()
        await writer.finishWriting()
        if let error = writer.error { throw error }
        return NumberedFilm(head: cutter.head, pieces: cutter.pieces)
    }

    private static func draw(_ number: Int) throws -> CVPixelBuffer {
        var made: CVPixelBuffer?
        CVPixelBufferCreate(nil, 320, 180, kCVPixelFormatType_32BGRA, nil, &made)
        guard let made else { throw CocoaError(.fileWriteUnknown) }
        CVPixelBufferLockBaseAddress(made, [])
        defer { CVPixelBufferUnlockBaseAddress(made, []) }
        let row = CVPixelBufferGetBytesPerRow(made), base = CVPixelBufferGetBaseAddress(made)!
        for y in 0..<180 {
            for x in 0..<320 { base.storeBytes(of: x / 32 < 10 && number >> (x / 32) & 1 == 1 ? UInt32(0xFFFF_FFFF) : 0xFF00_0000, toByteOffset: y * row + x * 4, as: UInt32.self) }
        }
        return made
    }

    /// Where in the film the picture is from.
    static func place(_ picture: CVPixelBuffer) -> Double {
        CVPixelBufferLockBaseAddress(picture, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(picture, .readOnly) }
        let row = CVPixelBufferGetBytesPerRowOfPlane(picture, 0), side = CVPixelBufferGetWidthOfPlane(picture, 0) / 10, base = CVPixelBufferGetBaseAddressOfPlane(picture, 0)!
        let number = (0..<10).reduce(0) { $0 | (base.load(fromByteOffset: side * row + $1 * side + side / 2, as: UInt8.self) > 110 ? 1 << $1 : 0) }
        return Double(number) / Double(rate)
    }

    private final class Cutter: NSObject, AVAssetWriterDelegate, @unchecked Sendable {
        var head = Data(), pieces: [Data] = []
        func assetWriter(_ writer: AVAssetWriter, didOutputSegmentData data: Data, segmentType: AVAssetSegmentType) {
            if segmentType == .initialization { head = data } else { pieces.append(data) }
        }
    }
}

/// Gives the film out as the server does while it repacks it: a list that grows with every reading, with `written` pieces there at first.
final class GrowingServer: @unchecked Sendable {
    private let film: NumberedFilm, listener: NWListener, line = DispatchQueue(label: "growing")
    private var written: Int

    init(_ film: NumberedFilm, written: Int) async throws {
        (self.film, self.written) = (film, written)
        let options = NWParameters.tcp
        options.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        listener = try NWListener(using: options)
        listener.newConnectionHandler = { [weak self] one in
            guard let self else { return one.cancel() }
            one.start(queue: line)
            hear(one, Data())
        }
        try await withCheckedThrowingContinuation { (done: CheckedContinuation<Void, Error>) in
            listener.stateUpdateHandler = { [listener] state in
                switch state {
                case .ready: listener.stateUpdateHandler = nil; done.resume()
                case let .failed(error): listener.stateUpdateHandler = nil; done.resume(throwing: error)
                default: break
                }
            }
            listener.start(queue: line)
        }
    }
    deinit { listener.cancel() }

    var url: URL { URL(string: "http://127.0.0.1:\(listener.port!.rawValue)/index-0.m3u8")! }

    private func hear(_ one: NWConnection, _ before: Data) {
        one.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [weak self] data, _, isOver, error in
            guard let self else { return one.cancel() }
            let heard = before + (data ?? Data())
            guard heard.suffix(4) == Data("\r\n\r\n".utf8) else { return isOver || error != nil ? one.cancel() : hear(one, heard) }
            let (kind, body) = answer(String(decoding: heard, as: UTF8.self).split(separator: " ").dropFirst().first.map(String.init) ?? "")
            let head = "HTTP/1.1 \(body == nil ? "404 Not Found" : "200 OK")\r\nContent-Type: \(kind)\r\nContent-Length: \(body?.count ?? 0)\r\nCache-Control: no-store\r\n\r\n"
            one.send(content: Data(head.utf8) + (body ?? Data()), completion: .contentProcessed { _ in self.hear(one, Data()) })
        }
    }

    private func answer(_ path: String) -> (String, Data?) {
        if path == "/index-0.m3u8" {
            defer { written = min(written + 2, film.pieces.count) }
            let pieces = (0..<written).map { "#EXTINF:\(NumberedFilm.step),\nseg-\($0).m4s\n" }.joined()
            return ("application/vnd.apple.mpegurl", Data("#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:EVENT\n#EXT-X-INDEPENDENT-SEGMENTS\n#EXT-X-MAP:URI=\"init.mp4\"\n\(pieces)\(written == film.pieces.count ? "#EXT-X-ENDLIST\n" : "")".utf8))
        }
        if path == "/init.mp4" { return ("video/mp4", film.head) }
        guard let number = path.split(whereSeparator: { !$0.isNumber }).first.flatMap({ Int($0) }), film.pieces.indices.contains(number) else { return ("text/plain", nil) }
        return ("video/iso.segment", film.pieces[number])
    }
}
