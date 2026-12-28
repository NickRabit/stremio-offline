import Foundation

/// The boxes an MP4 is made of, read from their heads alone.
enum PocketFile {
    private static let parts: Set<String> = ["ftyp", "moov", "moof", "mdat"]

    /// Whether the last part of an MP4 ends within the file. One cut off on its way says it is longer than it is.
    static func isWhole(_ file: URL) -> Bool { look(file).whole }

    /// Cuts off what the server filled a converted film up with to keep the length it promised, and says how long the rest is.
    static func trim(_ file: URL) -> Int? {
        let found = look(file)
        guard found.whole, let end = found.filled, let handle = try? FileHandle(forWritingTo: file) else { return nil }
        defer { try? handle.close() }
        guard (try? handle.truncate(atOffset: end)) != nil else { return nil }
        return Int(end)
    }

    private static func look(_ file: URL) -> (whole: Bool, filled: UInt64?) {
        guard let handle = try? FileHandle(forReadingFrom: file), let end = try? handle.seekToEnd() else { return (false, nil) }
        defer { try? handle.close() }
        var at: UInt64 = 0, before = ""
        while at + 8 <= end {
            guard (try? handle.seek(toOffset: at)) != nil, let head = try? handle.read(upToCount: 16), head.count >= 8 else { return (false, nil) }
            let bytes = [UInt8](head)
            guard let name = String(bytes: bytes[4..<8], encoding: .ascii), parts.contains(name) || at > 0 else { return (true, nil) }
            var size = bytes[0..<4].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            // Zero means to the end of the file, one that the size follows in eight bytes.
            if size == 0 { return (true, nil) }
            if size == 1 {
                guard bytes.count == 16 else { return (false, nil) }
                size = bytes[8..<16].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            }
            guard size >= 8 else { return (true, nil) }
            // FFmpeg closes the copy with an index of its parts, and only then comes the filling.
            if name == "free", before == "mdat" || before == "mfra", at + size >= end { return (true, at) }
            guard size <= end - at else { return (!parts.contains(name), nil) }
            at += size
            before = name
        }
        return (true, nil)
    }
}
