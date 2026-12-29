import Foundation

/// How long this build of the app opens.
public enum Lifetime {
    public static let always = "always"
    private static let trialDays = 90.0

    /// The day it stops opening, `always` for one from the App Store, nothing when it cannot be told.
    /// `profile` is what the build was signed with outside the App Store. TestFlight leaves none in the app,
    /// but its receipt has another name, and the number of the build is the minute it was made.
    public static func end(profile: Data?, receipt: String?, build: String) -> String? {
        if let profile { return end(of: profile) }
        switch receipt {
        case "sandboxReceipt": return made(build).map { PocketServer.stamp($0.addingTimeInterval(trialDays * 24 * 60 * 60)) }
        case "receipt": return always
        default: return nil
        }
    }

    /// The profile is a signed envelope around a property list.
    private static func end(of profile: Data) -> String? {
        guard let start = profile.range(of: Data("<?xml".utf8)), let end = profile.range(of: Data("</plist>".utf8)), start.lowerBound < end.upperBound,
              let list = try? PropertyListSerialization.propertyList(from: profile[start.lowerBound..<end.upperBound], format: nil) as? [String: Any],
              let date = list["ExpirationDate"] as? Date else { return nil }
        return PocketServer.stamp(date)
    }

    private static func made(_ build: String) -> Date? {
        guard build.count == 12, build.allSatisfy(\.isNumber) else { return nil }
        let format = DateFormatter()
        (format.locale, format.timeZone, format.dateFormat) = (Locale(identifier: "en_US_POSIX"), TimeZone(identifier: "UTC"), "yyyyMMddHHmm")
        return format.date(from: build)
    }
}
