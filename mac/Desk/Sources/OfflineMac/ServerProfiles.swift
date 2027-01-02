import Foundation

public let MAX_PROFILE_NAME = 80

public struct ServerProfile: Codable, Equatable, Sendable, Identifiable {
    public var id: String
    public var name: String
    public var origin: String

    public init(id: String, name: String, origin: String) {
        self.id = id
        self.name = name
        self.origin = origin
    }
}

public struct ProfileStore: Codable, Equatable, Sendable {
    public var profiles: [ServerProfile]
    public var selectedProfileId: String?

    public init(profiles: [ServerProfile] = [], selectedProfileId: String? = nil) {
        self.profiles = profiles
        self.selectedProfileId = selectedProfileId
    }

    public static func read(_ directory: URL) throws -> ProfileStore {
        let file = directory.appendingPathComponent("connection.json")
        let data: Data
        do {
            data = try Data(contentsOf: file)
        } catch {
            if isMissingFile(error) { return ProfileStore() }
            throw error
        }
        guard let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
              let body = value as? [String: Any] else { return ProfileStore() }
        if body["profiles"] as? [Any] != nil {
            return readStore(body)
        }
        return migrateLegacyOrigin(body["origin"])
    }

    public func write(_ directory: URL) throws {
        let normalized = try profiles.map { profile -> ServerProfile in
            guard !profile.id.isEmpty,
                  let name = ServerProfiles.normalizeProfileName(profile.name),
                  let origin = ServerProfiles.normalizeProfileOrigin(profile.origin) else {
                throw ServerProfiles.Error.invalidProfile
            }
            return ServerProfile(id: profile.id, name: name, origin: origin)
        }
        guard Set(normalized.map(\.id)).count == normalized.count else {
            throw ServerProfiles.Error.duplicateID
        }
        if let selected = selectedProfileId, !normalized.contains(where: { $0.id == selected }) {
            throw ServerProfiles.Error.invalidSelection
        }
        let body = ProfileStore(profiles: normalized, selectedProfileId: selectedProfileId)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        var data = try encoder.encode(body)
        data.append(0x0a)
        try StoredFile.write(data, to: directory.appendingPathComponent("connection.json"))
    }

    public func adding(id: String, name: String, origin: String) -> ProfileStore? {
        guard !id.isEmpty, find(id) == nil,
              let name = ServerProfiles.normalizeProfileName(name),
              let origin = ServerProfiles.normalizeProfileOrigin(origin) else { return nil }
        return ProfileStore(
            profiles: profiles + [ServerProfile(id: id, name: name, origin: origin)],
            selectedProfileId: id
        )
    }

    public func updating(id: String, name: String, origin: String) -> ProfileStore? {
        guard find(id) != nil,
              let name = ServerProfiles.normalizeProfileName(name),
              let origin = ServerProfiles.normalizeProfileOrigin(origin) else { return nil }
        return ProfileStore(
            profiles: profiles.map {
                $0.id == id ? ServerProfile(id: id, name: name, origin: origin) : $0
            },
            selectedProfileId: selectedProfileId
        )
    }

    public func removing(_ id: String) -> ProfileStore {
        ProfileStore(
            profiles: profiles.filter { $0.id != id },
            selectedProfileId: selectedProfileId == id ? nil : selectedProfileId
        )
    }

    public func find(_ id: String?) -> ServerProfile? {
        guard let id else { return nil }
        return profiles.first { $0.id == id }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(profiles, forKey: .profiles)
        if let selectedProfileId {
            try container.encode(selectedProfileId, forKey: .selectedProfileId)
        } else {
            try container.encodeNil(forKey: .selectedProfileId)
        }
    }

    private enum CodingKeys: String, CodingKey, CaseIterable {
        case profiles
        case selectedProfileId
    }
}

public enum ServerProfiles {
    public enum Error: Swift.Error, Equatable, Sendable {
        case invalidProfile
        case duplicateID
        case invalidSelection
    }

    public static func normalizeProfileName(_ input: String?) -> String? {
        guard let input else { return nil }
        let name = input.trimmingCharacters(in: .whitespacesAndNewlines)
        return !name.isEmpty && name.count <= MAX_PROFILE_NAME ? name : nil
    }

    public static func normalizeProfileOrigin(_ input: String?) -> String? {
        guard let input, let server = ServerAddress.parseServerOrigin(input),
              ServerAddress.httpAllowed(server) else { return nil }
        return server.origin
    }

    public static func findProfile(_ store: ProfileStore, id: String?) -> ServerProfile? {
        store.find(id)
    }

    public static func addProfile(_ store: ProfileStore, id: String, name: String, origin: String) -> ProfileStore? {
        store.adding(id: id, name: name, origin: origin)
    }

    public static func updateProfile(_ store: ProfileStore, id: String, name: String, origin: String) -> ProfileStore? {
        store.updating(id: id, name: name, origin: origin)
    }

    public static func removeProfile(_ store: ProfileStore, id: String) -> ProfileStore {
        store.removing(id)
    }
}

private func readStoredProfile(_ value: Any) -> ServerProfile? {
    guard let body = value as? [String: Any],
          let id = body["id"] as? String, !id.isEmpty,
          let rawName = body["name"] as? String,
          let name = ServerProfiles.normalizeProfileName(rawName),
          let rawOrigin = body["origin"] as? String,
          let origin = ServerProfiles.normalizeProfileOrigin(rawOrigin) else { return nil }
    return ServerProfile(id: id, name: name, origin: origin)
}

private func readStore(_ body: [String: Any]) -> ProfileStore {
    let entries = body["profiles"] as? [Any] ?? []
    var profiles: [ServerProfile] = []
    for entry in entries {
        guard let profile = readStoredProfile(entry),
              !profiles.contains(where: { $0.id == profile.id }) else { continue }
        profiles.append(profile)
    }
    let selected = body["selectedProfileId"] as? String
    return ProfileStore(
        profiles: profiles,
        selectedProfileId: profiles.contains(where: { $0.id == selected }) ? selected : nil
    )
}

private func migrateLegacyOrigin(_ value: Any?) -> ProfileStore {
    guard let raw = value as? String,
          let origin = ServerProfiles.normalizeProfileOrigin(raw) else { return ProfileStore() }
    let id = UUID().uuidString.lowercased()
    return ProfileStore(
        profiles: [ServerProfile(id: id, name: "Server", origin: origin)],
        selectedProfileId: id
    )
}
