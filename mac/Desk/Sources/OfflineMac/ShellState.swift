import Foundation

public let SHELL_API_VERSION = 1

public enum ShellPlatform: String, Encodable, Equatable, Sendable {
    case darwin
    case win32
    case linux
}

public enum ShellView: String, Encodable, Equatable, Sendable {
    case main
    case settings
    case toast
}

public enum FailureReason: String, Equatable, Sendable {
    case invalid
    case insecureTransport = "insecure-transport"
    case unreachable
    case notStatus = "not-status"
    case accessRequired = "access-required"
    case localStartup = "local-startup"
    case portBusy = "port-busy"
}

public enum MainScreen: Equatable, Sendable {
    case welcome
    case setup
    case connecting(target: Target, name: String, origin: String?)
    case signIn(target: Target, name: String, origin: String)
    case connected
    case error(target: Target, name: String, origin: String?, reason: FailureReason, port: Int?)
}

extension MainScreen: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .welcome:
            try container.encode("welcome", forKey: .kind)
        case .setup:
            try container.encode("setup", forKey: .kind)
        case let .connecting(target, name, origin):
            try container.encode("connecting", forKey: .kind)
            try container.encode(target, forKey: .target)
            try container.encode(name, forKey: .name)
            try container.encodeOptional(origin, forKey: .origin)
        case let .signIn(target, name, origin):
            try container.encode("sign-in", forKey: .kind)
            try container.encode(target, forKey: .target)
            try container.encode(name, forKey: .name)
            try container.encode(origin, forKey: .origin)
        case .connected:
            try container.encode("connected", forKey: .kind)
        case let .error(target, name, origin, reason, port):
            try container.encode("error", forKey: .kind)
            try container.encode(target, forKey: .target)
            try container.encode(name, forKey: .name)
            try container.encodeOptional(origin, forKey: .origin)
            try container.encode(reason.rawValue, forKey: .reason)
            if let port {
                try container.encode(port, forKey: .port)
            } else {
                try container.encodeNil(forKey: .port)
            }
        }
    }

    private enum CodingKeys: String, CodingKey {
        case kind
        case target
        case name
        case origin
        case reason
        case port
    }
}

public struct ShellConnection: Equatable, Sendable {
    public var target: Target
    public var name: String
    public var origin: String
    public var version: String
    public var restricted: Bool
    public var secure: Bool
    public var fallbackFrom: String?

    public init(
        target: Target,
        name: String,
        origin: String,
        version: String,
        restricted: Bool,
        secure: Bool,
        fallbackFrom: String? = nil
    ) {
        self.target = target
        self.name = name
        self.origin = origin
        self.version = version
        self.restricted = restricted
        self.secure = secure
        self.fallbackFrom = fallbackFrom
    }
}

public typealias Connection = ShellConnection

extension ShellConnection: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(target, forKey: .target)
        try container.encode(name, forKey: .name)
        try container.encode(origin, forKey: .origin)
        try container.encode(version, forKey: .version)
        try container.encode(restricted, forKey: .restricted)
        try container.encode(secure, forKey: .secure)
        try container.encodeOptional(fallbackFrom, forKey: .fallbackFrom)
    }

    private enum CodingKeys: String, CodingKey {
        case target
        case name
        case origin
        case version
        case restricted
        case secure
        case fallbackFrom
    }
}

public enum Toast: Equatable, Sendable {
    case fallback(id: Int, server: String)
    case serverBack(id: Int, server: String)
    case downloadDone(id: Int, file: String)
    case downloadFailed(id: Int, file: String)
    case localRestarted(id: Int)
    case update(id: Int, version: String)
}

extension Toast: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .fallback(id, server):
            try container.encode(id, forKey: .id)
            try container.encode("fallback", forKey: .kind)
            try container.encode(server, forKey: .server)
        case let .serverBack(id, server):
            try container.encode(id, forKey: .id)
            try container.encode("server-back", forKey: .kind)
            try container.encode(server, forKey: .server)
        case let .downloadDone(id, file):
            try container.encode(id, forKey: .id)
            try container.encode("download-done", forKey: .kind)
            try container.encode(file, forKey: .file)
        case let .downloadFailed(id, file):
            try container.encode(id, forKey: .id)
            try container.encode("download-failed", forKey: .kind)
            try container.encode(file, forKey: .file)
        case let .localRestarted(id):
            try container.encode(id, forKey: .id)
            try container.encode("local-restarted", forKey: .kind)
        case let .update(id, version):
            try container.encode(id, forKey: .id)
            try container.encode("update", forKey: .kind)
            try container.encode(version, forKey: .version)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case kind
        case server
        case file
        case version
    }
}

public struct LocalState: Equatable, Sendable {
    public var settings: LocalSettings
    public var running: Bool
    public var addresses: [String]
    public var ffmpeg: String?
    public var systemFfmpeg: String?
    public var busy: Bool
    public var downloadDir: String
    public var suggestedDownloadDir: String
    public var initialized: Bool
    public var downloadDirOwned: Bool
    public var restartNeeded: Bool

    public init(
        settings: LocalSettings,
        running: Bool,
        addresses: [String],
        ffmpeg: String?,
        systemFfmpeg: String?,
        busy: Bool,
        downloadDir: String,
        suggestedDownloadDir: String,
        initialized: Bool,
        downloadDirOwned: Bool,
        restartNeeded: Bool
    ) {
        self.settings = settings
        self.running = running
        self.addresses = addresses
        self.ffmpeg = ffmpeg
        self.systemFfmpeg = systemFfmpeg
        self.busy = busy
        self.downloadDir = downloadDir
        self.suggestedDownloadDir = suggestedDownloadDir
        self.initialized = initialized
        self.downloadDirOwned = downloadDirOwned
        self.restartNeeded = restartNeeded
    }
}

extension LocalState: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(settings, forKey: .settings)
        try container.encode(running, forKey: .running)
        try container.encode(addresses, forKey: .addresses)
        try container.encodeOptional(ffmpeg, forKey: .ffmpeg)
        try container.encodeOptional(systemFfmpeg, forKey: .systemFfmpeg)
        try container.encode(busy, forKey: .busy)
        try container.encode(downloadDir, forKey: .downloadDir)
        try container.encode(suggestedDownloadDir, forKey: .suggestedDownloadDir)
        try container.encode(initialized, forKey: .initialized)
        try container.encode(downloadDirOwned, forKey: .downloadDirOwned)
        try container.encode(restartNeeded, forKey: .restartNeeded)
    }

    private enum CodingKeys: String, CodingKey {
        case settings
        case running
        case addresses
        case ffmpeg
        case systemFfmpeg
        case busy
        case downloadDir
        case suggestedDownloadDir
        case initialized
        case downloadDirOwned
        case restartNeeded
    }
}

public struct AppPrefs: Codable, Equatable, Sendable {
    public var openAtLogin: Bool
    public var checkUpdates: Bool

    public init(openAtLogin: Bool, checkUpdates: Bool) {
        self.openAtLogin = openAtLogin
        self.checkUpdates = checkUpdates
    }
}

public enum LoginItemStatus: String, Codable, Equatable, Sendable {
    case enabled
    case notRegistered = "not-registered"
    case requiresApproval = "requires-approval"
    case notFound = "not-found"
    case unsupported
}

public struct AppUpdate: Equatable, Sendable {
    public var version: String
    public var url: String

    public init(version: String, url: String) {
        self.version = version
        self.url = url
    }
}

extension AppUpdate: Encodable {}

public struct AppState: Equatable, Sendable {
    public var prefs: AppPrefs
    public var loginItem: LoginItemStatus
    public var update: AppUpdate?
    /// Whether the app looks for its own new versions.
    public var updates: Bool

    public init(prefs: AppPrefs, loginItem: LoginItemStatus, update: AppUpdate?, updates: Bool = false) {
        self.prefs = prefs
        self.loginItem = loginItem
        self.update = update
        self.updates = updates
    }
}

extension AppState: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(prefs, forKey: .prefs)
        try container.encode(loginItem, forKey: .loginItem)
        try container.encodeOptional(update, forKey: .update)
        try container.encode(updates, forKey: .updates)
    }

    private enum CodingKeys: String, CodingKey {
        case prefs
        case loginItem
        case update
        case updates
    }
}

public struct ShellState: Equatable, Sendable {
    public var platform: ShellPlatform
    public var locale: ShellLocale
    public var localeChoice: ShellLocale?
    public var appVersion: String
    public var screen: MainScreen
    public var connection: ShellConnection?
    public var chosen: Target?
    public var profiles: [ServerProfile]
    public var local: LocalState
    public var app: AppState
    public var toast: Toast?

    public init(
        platform: ShellPlatform = .darwin,
        locale: ShellLocale,
        localeChoice: ShellLocale?,
        appVersion: String,
        screen: MainScreen,
        connection: ShellConnection?,
        chosen: Target?,
        profiles: [ServerProfile],
        local: LocalState,
        app: AppState,
        toast: Toast?
    ) {
        self.platform = platform
        self.locale = locale
        self.localeChoice = localeChoice
        self.appVersion = appVersion
        self.screen = screen
        self.connection = connection
        self.chosen = chosen
        self.profiles = profiles
        self.local = local
        self.app = app
        self.toast = toast
    }
}

extension ShellState: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(platform, forKey: .platform)
        try container.encode(locale, forKey: .locale)
        try container.encodeOptional(localeChoice, forKey: .localeChoice)
        try container.encode(appVersion, forKey: .appVersion)
        try container.encode(screen, forKey: .screen)
        try container.encodeOptional(connection, forKey: .connection)
        try container.encodeOptional(chosen, forKey: .chosen)
        try container.encode(profiles, forKey: .profiles)
        try container.encode(local, forKey: .local)
        try container.encode(app, forKey: .app)
        try container.encodeOptional(toast, forKey: .toast)
    }

    private enum CodingKeys: String, CodingKey {
        case platform
        case locale
        case localeChoice
        case appVersion
        case screen
        case connection
        case chosen
        case profiles
        case local
        case app
        case toast
    }
}

public enum ProfileResult: Equatable, Sendable {
    public enum Failure: String, Equatable, Sendable {
        case invalidName = "invalid-name"
        case invalidData = "invalid-data"
        case saveFailed = "save-failed"
        case notFound = "not-found"
    }

    case success(ServerProfile)
    case failure(Failure)
}

extension ProfileResult: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .success(profile):
            try container.encode(true, forKey: .ok)
            try container.encode(profile, forKey: .profile)
        case let .failure(reason):
            try container.encode(false, forKey: .ok)
            try container.encode(reason.rawValue, forKey: .reason)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case profile
        case reason
    }
}

public enum ShellProbeResult: Equatable, Sendable {
    case success(StatusInfo)
    case failure(StatusProbe.Failure)
}

public typealias ProbeResult = ShellProbeResult

extension ShellProbeResult: Encodable {
    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case let .success(info):
            try container.encode(true, forKey: .ok)
            try container.encode(info.version, forKey: .version)
            try container.encode(info.restricted, forKey: .restricted)
            try container.encode(info.secure, forKey: .secure)
        case let .failure(reason):
            try container.encode(false, forKey: .ok)
            try container.encode(reason.rawValue, forKey: .reason)
        }
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case version
        case restricted
        case secure
        case reason
    }
}

private extension KeyedEncodingContainer {
    mutating func encodeOptional<Value: Encodable>(
        _ value: Value?,
        forKey key: Key
    ) throws {
        if let value {
            try encode(value, forKey: key)
        } else {
            try encodeNil(forKey: key)
        }
    }
}
