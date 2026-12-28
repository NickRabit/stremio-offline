import Foundation

/// The part of a file a player asked for.
public struct ByteRange: Equatable, Sendable {
    public let start: Int
    public let count: Int
    public let partial: Bool

    /// Nothing when the part lies outside the file. A header that is not understood means the whole file.
    public init?(_ header: String?, of size: Int) {
        guard let header, header.hasPrefix("bytes="), !header.contains(",") else { (start, count, partial) = (0, size, false); return }
        let ends = header.dropFirst(6).split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        guard ends.count == 2, let first = ends[0].isEmpty ? Int?.some(-1) : Int(ends[0]), let last = ends[1].isEmpty ? Int?.some(-1) : Int(ends[1]),
              first >= 0 || last >= 0 else { (start, count, partial) = (0, size, false); return }
        guard size > 0 else { return nil }
        if first < 0 {
            guard last > 0 else { return nil }
            (start, count, partial) = (max(0, size - last), min(size, last), true)
            return
        }
        guard first < size, last < 0 || last >= first else { return nil }
        (start, count, partial) = (first, (last < 0 ? size - 1 : min(last, size - 1)) - first + 1, true)
    }
}
