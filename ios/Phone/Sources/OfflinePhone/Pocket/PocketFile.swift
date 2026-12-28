import Foundation

/// Reads how a film's file is built.
enum PocketFile {
    private static let parts: Set<String> = ["ftyp", "moov", "moof", "mdat"]

    /// Whether the last part of an MP4 ends within the file. One cut off on its way says it is longer than it is.
    static func isWhole(_ file: URL) -> Bool {
        guard let handle = try? FileHandle(forReadingFrom: file), let end = try? handle.seekToEnd() else { return false }
        defer { try? handle.close() }
        var at: UInt64 = 0
        while at + 8 <= end {
            guard (try? handle.seek(toOffset: at)) != nil, let head = try? handle.read(upToCount: 16), head.count >= 8 else { return false }
            let bytes = [UInt8](head)
            guard let name = String(bytes: bytes[4..<8], encoding: .ascii), parts.contains(name) || at > 0 else { return true }
            var size = bytes[0..<4].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            // Zero means to the end of the file, one that the size follows in eight bytes.
            if size == 0 { return true }
            if size == 1 {
                guard bytes.count == 16 else { return false }
                size = bytes[8..<16].reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
            }
            guard size >= 8 else { return true }
            guard size <= end - at else { return !parts.contains(name) }
            at += size
        }
        return true
    }
}
