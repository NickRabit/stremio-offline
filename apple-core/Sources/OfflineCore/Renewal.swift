import Foundation

/// A source found again, or one like it, when the server no longer knows the id it was offered under.
extension Source {
    /// Whether `fresh` is this very version under a new id.
    func isSame(as fresh: Source) -> Bool {
        if let stableKey, let other = fresh.stableKey { return stableKey == other }
        if let item, item.version != nil { return item == fresh.item }
        if let path { return path == fresh.path }
        return item == nil && fresh.item == nil && (addonKey ?? addon) == (fresh.addonKey ?? fresh.addon) && raw["name"] == fresh.raw["name"] && raw["title"] == fresh.raw["title"]
            && raw["behaviorHints"]["filename"] == fresh.raw["behaviorHints"]["filename"]
    }

    /// Whether whoever offered this one has answered among `fresh`. A silent one may only rest, and still have it.
    func isMissed(in fresh: [Source]) -> Bool {
        fresh.contains { one in item.map { $0.library == one.item?.library } ?? (addonKey != nil && one.item == nil && one.addonKey == addonKey) }
    }

    /// One of the same resolution and range that speaks `heard`, or everything this one does. The same addon goes first, then the closest size.
    func similar(in fresh: [Source], heard: String?) -> Source? {
        let heard = Words.code(heard), wanted = heard.map { languages.contains($0) ? [$0] : languages } ?? languages
        guard !isOnline, !wanted.isEmpty, let resolution else { return nil }
        func far(_ one: Source) -> (Int, Double) {
            (one.addonKey == addonKey && one.item?.library == item?.library ? 0 : 1, zip2(one.size, size).map { abs(log($0 / $1)) } ?? .greatestFiniteMagnitude)
        }
        return fresh.filter { one in
            one.kind != .local && !one.isOnline && one.id != id && !isSame(as: one) && Words.all(one.raw).match(#"\[(?:RD|AD|PM|DL|TB|ED|OC|PD|DLS)\b[^\]]*(?:download|⏳)[^\]]*\]"#) == nil
                && one.resolution == resolution && one.range == range && wanted.allSatisfy(one.languages.contains)
        }.min { far($0) < far($1) }
    }

    private var resolution: String? {
        switch raw["videoFacts"]["heightPixels"].int ?? 0 {
        case 2000...: "2160p"
        case 1000...: "1080p"
        case 700...: "720p"
        case let height where height > 0: "\(height)p"
        default: Words.all(raw).match(#"\b((?:2160|1440|1080|720|576|480)[pi])\b"#)?[1]?.lowercased()
        }
    }

    /// Nothing for an ordinary picture. The server calls all but Dolby Vision "hdr", so the name says which one it is.
    private var range: String? {
        let read = raw["videoFacts"]["range"].text
        if let read, read != "hdr" { return read }
        let said = " " + Words.all(raw).lowercased().replacing(#"[^\p{L}\p{N}+]+"#, with: " ") + " "
        func names(_ pattern: String) -> Bool { said.match(pattern) != nil }
        if read == nil, names(" (?:dv|dovi|dolby ?vision) ") { return "dolbyVision" }
        if names(#" hdr10(?:\+|p|plus| plus) "#) { return "hdr10+" }
        if names(" hlg ") { return "hlg" }
        return read != nil || names(#" hdr(?:10)?\+? "#) ? "hdr" : nil
    }
}

private func zip2<One, Other>(_ one: One?, _ other: Other?) -> (One, Other)? { if let one, let other { (one, other) } else { nil } }
