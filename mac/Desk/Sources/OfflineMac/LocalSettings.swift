import CoreFoundation
import Foundation

public struct LocalSettings: Codable, Equatable, Sendable {
    public var allowPrivateAddons: Bool
    public var publish: Bool
    public var publishPort: Int
    public var downloadDir: String?
    public var useSystemFfmpeg: Bool

    public init(
        allowPrivateAddons: Bool = false,
        publish: Bool = false,
        publishPort: Int = 8091,
        downloadDir: String? = nil,
        useSystemFfmpeg: Bool = false
    ) {
        self.allowPrivateAddons = allowPrivateAddons
        self.publish = publish
        self.publishPort = publishPort
        self.downloadDir = downloadDir
        self.useSystemFfmpeg = useSystemFfmpeg
    }

    public static let defaults = LocalSettings()

    public static func read(_ directory: URL) -> LocalSettings {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("local-settings.json")),
              let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
              let body = value as? [String: Any] else { return .defaults }
        return settingsFromStored(body)
    }

    public func write(_ directory: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        var data = try encoder.encode(self)
        data.append(0x0a)
        try StoredFile.write(data, to: directory.appendingPathComponent("local-settings.json"))
    }

    public static func parse(_ input: Any) -> LocalSettings? {
        guard let body = input as? [String: Any] else { return nil }
        let expected: Set<String> = [
            "allowPrivateAddons", "downloadDir", "publish", "publishPort", "useSystemFfmpeg",
        ]
        guard Set(body.keys) == expected,
              let allowPrivateAddons = boolean(body["allowPrivateAddons"]),
              let publish = boolean(body["publish"]),
              let publishPort = integer(body["publishPort"]), validPort(publishPort),
              let useSystemFfmpeg = boolean(body["useSystemFfmpeg"]),
              let downloadValue = body["downloadDir"] else { return nil }
        let downloadDir: String?
        if downloadValue is NSNull {
            downloadDir = nil
        } else if let value = downloadValue as? String, validDownloadDir(value) {
            downloadDir = value
        } else {
            return nil
        }
        return LocalSettings(
            allowPrivateAddons: allowPrivateAddons,
            publish: publish,
            publishPort: publishPort,
            downloadDir: downloadDir,
            useSystemFfmpeg: useSystemFfmpeg
        )
    }

    public static func parse(_ data: Data) -> LocalSettings? {
        guard let value = try? JSONSerialization.jsonObject(with: data) else { return nil }
        return parse(value)
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(allowPrivateAddons, forKey: .allowPrivateAddons)
        try container.encode(publish, forKey: .publish)
        try container.encode(publishPort, forKey: .publishPort)
        if let downloadDir {
            try container.encode(downloadDir, forKey: .downloadDir)
        } else {
            try container.encodeNil(forKey: .downloadDir)
        }
        try container.encode(useSystemFfmpeg, forKey: .useSystemFfmpeg)
    }

    private enum CodingKeys: String, CodingKey {
        case allowPrivateAddons
        case publish
        case publishPort
        case downloadDir
        case useSystemFfmpeg
    }
}

private func settingsFromStored(_ body: [String: Any]) -> LocalSettings {
    let port = integer(body["publishPort"]).flatMap { validPort($0) ? $0 : nil } ?? 8091
    let download = (body["downloadDir"] as? String).flatMap { validDownloadDir($0) ? $0 : nil }
    return LocalSettings(
        allowPrivateAddons: boolean(body["allowPrivateAddons"]) ?? false,
        publish: boolean(body["publish"]) ?? false,
        publishPort: port,
        downloadDir: download,
        useSystemFfmpeg: boolean(body["useSystemFfmpeg"]) ?? false
    )
}

public func validPort(_ value: Int) -> Bool {
    (1024...65535).contains(value)
}

public func validDownloadDir(_ value: String) -> Bool {
    value.hasPrefix("/") && value.utf16.count <= 1024 && !value.utf8.contains(0)
}

func boolean(_ value: Any?) -> Bool? {
    guard let value, let number = value as? NSNumber,
          CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
}

func integer(_ value: Any?) -> Int? {
    guard let number = value as? NSNumber,
          CFGetTypeID(number) != CFBooleanGetTypeID() else { return nil }
    let double = number.doubleValue
    guard double.isFinite, double.rounded() == double,
          double >= Double(Int.min), double <= Double(Int.max) else { return nil }
    return number.intValue
}
