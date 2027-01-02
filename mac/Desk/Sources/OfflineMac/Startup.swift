import Foundation

public let MAX_TARGET_ID = 200

public enum Target: Equatable, Sendable, Codable {
    case local
    case profile(String)

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .local:
            try container.encode("local", forKey: .kind)
        case let .profile(id):
            try container.encode("profile", forKey: .kind)
            try container.encode(id, forKey: .id)
        }
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        switch try container.decode(String.self, forKey: .kind) {
        case "local":
            self = .local
        case "profile":
            self = .profile(try container.decode(String.self, forKey: .id))
        default:
            throw DecodingError.dataCorruptedError(forKey: .kind, in: container, debugDescription: "Unknown target kind")
        }
    }

    private enum CodingKeys: String, CodingKey {
        case kind
        case id
    }
}

public enum LaunchPlan: Equatable, Sendable {
    case welcome
    case connect(Target)
}

public enum Startup {
    public static func read(_ directory: URL) -> Target? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent("startup.json")),
              let value = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]),
              let body = value as? [String: Any],
              let target = body["target"] as? [String: Any] else { return nil }
        if target["kind"] as? String == "local" { return .local }
        guard target["kind"] as? String == "profile",
              let id = target["id"] as? String,
              !id.isEmpty, id.count <= MAX_TARGET_ID else { return nil }
        return .profile(id)
    }

    public static func write(_ target: Target?, to directory: URL) throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        var data: Data
        if let target {
            data = try encoder.encode(StartupBody(target: target))
        } else {
            data = Data(#"{"target":null}"#.utf8)
        }
        data.append(0x0a)
        try StoredFile.write(data, to: directory.appendingPathComponent("startup.json"))
    }

    public static func launchPlan(_ choice: Target?, profiles: [ServerProfile]) -> LaunchPlan {
        guard let choice else { return .welcome }
        switch choice {
        case .local:
            return .connect(.local)
        case let .profile(id):
            return profiles.contains(where: { $0.id == id }) ? .connect(choice) : .welcome
        }
    }

    public static func fallbackApplies(_ target: Target, reason: StatusProbe.Failure) -> Bool {
        if case .profile = target { return reason == .unreachable }
        return false
    }

    public static func sameTarget(_ first: Target?, _ second: Target?) -> Bool {
        first == second
    }
}

private struct StartupBody: Encodable {
    let target: Target
}

public final class LatestRequest {
    private var latest: Int?

    public init() {}

    public func next() -> Int {
        latest = (latest ?? 0) + 1
        return latest ?? 1
    }

    public func isCurrent(_ ticket: Int) -> Bool {
        latest == ticket
    }

    public func unchanged() -> () -> Bool {
        let current = latest
        return { self.latest == current }
    }
}
