import Foundation

/// How a protected film gets its licence: through the server, which knows the service. The device keeps none.
public struct OnlineLicence: Sendable {
    public let certificate: @Sendable () async throws -> Data
    /// Turns the request of the device's own protection into the service's answer. The second value is the id of the key, for a service that has to be told.
    public let ask: @Sendable (Data, String?) async throws -> Data
    /// The service wants the key named without the "skd://" the list has before it.
    public let bare: Bool

    public init(certificate: @escaping @Sendable () async throws -> Data, bare: Bool = false, ask: @escaping @Sendable (Data, String?) async throws -> Data) {
        (self.certificate, self.ask, self.bare) = (certificate, ask, bare)
    }

    /// The key's name as the request carries it: the whole one, as Safari sends it, unless the service wants less.
    public func content(_ name: String) -> Data { Data((bare ? name.replacing("skd://", with: "", maxReplacements: 1) : name).utf8) }

    /// The key's id in the name a list gives it, where the name is one.
    public static func key(_ name: String) -> String? {
        let id = name.replacing("skd://", with: "", maxReplacements: 1).lowercased()
        return id.count == 32 && id.allSatisfy { "0123456789abcdef".contains($0) } ? id : nil
    }
}

/// What a protected film says about itself once the player has read it; the server does not know its tracks.
public struct OnlineTracks: Equatable, Sendable {
    public var sounds: [JSON], sound: Int, subtitles: [JSON], duration: Double?
    public init(sounds: [JSON], sound: Int, subtitles: [JSON], duration: Double?) { (self.sounds, self.sound, self.subtitles, self.duration) = (sounds, sound, subtitles, duration) }
}

/// Films that play only while their service is online, encrypted all the way to the device.
public enum Online {
    static let kind = "online", prefix = "online:", drm = "fairplay"
    static let unavailable = "err.onlineUnavailable"
    /// Why the service, the server or the protection refused, and the words for it.
    static let refusals = ["err.notAllowed": "err_not_allowed", "err.onlineDisabled": "err_online_disabled", "err.onlineSignIn": "err_online_sign_in", "err.onlineNotEntitled": "err_online_not_entitled",
                           "err.onlineNotAvailable": "err_online_not_available", unavailable: "err_online_unavailable", "err.onlineLicenseRefused": "err_online_license_refused",
                           "err.onlineNotSupported": "err_online_not_supported"]
    public static func words(_ key: String) -> String { refusals[key] ?? "tv_player_error" }
    /// The refusal in an error of ours; nothing for an outage, which may be over in a moment.
    public static func refusal(_ error: Error) -> String? {
        guard let key = (error as? ApiError)?.key, key.hasPrefix("err.online") || key == "err.notAllowed", key != unavailable else { return nil }
        return key
    }

    /// The server lists a film described in DASH as HLS for this player, so the protection alone decides.
    private static func plays(_ handle: JSON) -> Bool {
        handle["drm"].items.contains(.string(drm)) || handle["variants"].items.contains { $0["drm"].string == drm }
    }

    /// Sources this device can play under its own protection become ones to pick. The server leaves the handle out while that is switched off.
    static func offer(_ raws: [JSON], protected: Bool) -> [JSON] {
        guard protected else { return raws }
        return raws.map { one in
            let handle = one["online"]
            guard one["kind"].string == "unsupported", handle["kind"].string == "online-drm", plays(handle), let id = one["sourceId"].text else { return one }
            return one.with("sourceId", .string(prefix + id)).with("kind", .string(kind)).with("playable", true)
        }
    }

    /// Why protected sources are listed but not on offer, each reason once. Said nothing, the addon seems to have no source.
    static func missing(_ raws: [JSON]) -> [String] {
        let left = raws.filter { $0["kind"].string == "unsupported" && $0["onlineOnly"].isTrue }
        return [(false, "err_online_not_supported"), (true, "err_online_disabled")].filter { off, _ in left.contains { !$0["online"].isObject == off } }.map(\.1)
    }

    static func id(_ playback: String) -> String? { playback.hasPrefix(prefix) ? String(playback.dropFirst(prefix.count)) : nil }

    /// Where a track is now: a new playback may list the same ones in another order.
    static func same(_ tracks: [JSON], _ wanted: JSON) -> Int? {
        func alike(_ one: JSON) -> Bool { Words.code(one["language"].text) == Words.code(wanted["language"].text) && one["forced"].isTrue == wanted["forced"].isTrue }
        return tracks.firstIndex { alike($0) && $0["title"].text == wanted["title"].text && $0["channels"].int == wanted["channels"].int } ?? tracks.firstIndex(where: alike)
    }

    /// The tracks a film starts with, by the rules the server has for a file it has read: the viewer's language, and subtitles only for speech
    /// they do not follow. A language the film has no subtitles in is left to the addons. The web has the same rules in `pickOnlineTracks`.
    /// `understood` is the language that needs no subtitles, `wanted` the languages of the subtitles in their order, nothing when none are.
    static func pick(_ film: OnlineTracks, sound: String?, second: String? = nil, understood: String?, wanted: [String]?, addons: [String]) -> (sound: Int, subtitle: Int?) {
        func code(_ one: JSON?) -> String? { Words.code(one?["language"].text) }
        let heard = [Words.code(sound), second == "none" ? nil : Words.code(second)].compactMap { $0 }.first { language in film.sounds.contains { code($0) == language } }
        let spoken = code(film.sounds.dropFirst(film.sound).first) == heard ? film.sound : film.sounds.firstIndex { heard != nil && code($0) == heard } ?? film.sound
        guard let wanted else { return (spoken, nil) }
        func written(_ language: String?, forced: Bool) -> Int? { film.subtitles.firstIndex { language != nil && code($0) == language && $0["forced"].isTrue == forced } }
        if let understood = Words.code(understood), code(film.sounds.dropFirst(spoken).first) == understood { return (spoken, written(wanted.first, forced: true)) }
        for language in wanted {
            if let found = written(language, forced: false) { return (spoken, found) }
            if addons.contains(where: { Words.code($0) == language }) { return (spoken, nil) }
        }
        return (spoken, wanted.lazy.compactMap { written($0, forced: true) }.first)
    }
}

extension Client {
    func startOnline(_ source: String) async throws -> JSON {
        let asked: JSON = ["sourceId": .string(source), "drm": .string(Online.drm), "protocol": "hls"], shows = await onlineDevice()
        let made = try await json("/api/online", shows.isObject ? asked.with("device", shows) : asked, timeout: 90)
        return made.with("id", .string(Online.prefix + made["id"].words)).with("mode", .string(Online.kind)).with("url", made["manifestUrl"])
            // Addon subtitles are asked for by their own ids, not by those of the playback before.
            .with("subtitleIds", .object([:]))
    }

    func licence(_ made: JSON) -> OnlineLicence {
        let certificate = made["certificateUrl"].words, licence = made["licenseUrl"].words
        return OnlineLicence(certificate: { [self] in try await data(certificate) }, bare: made["keyName"].string == "bare", ask: { [self] in try await exchange($1.map { "\(licence)?key=\($0)" } ?? licence, $0) })
    }
}
