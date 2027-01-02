import Foundation
import XCTest
@testable import OfflineMac

final class ShellStateTests: XCTestCase {
    func testFullStateEncodesThePageContract() throws {
        let profile = ServerProfile(id: "p1", name: "Attic", origin: "https://attic.example")
        let state = ShellState(
            locale: .en,
            localeChoice: nil,
            appVersion: "1.2.3",
            screen: .connecting(target: .profile("p1"), name: "Attic", origin: nil),
            connection: nil,
            chosen: .profile("p1"),
            profiles: [profile],
            local: LocalState(
                settings: .defaults,
                running: false,
                addresses: [],
                ffmpeg: nil,
                systemFfmpeg: nil,
                busy: false,
                downloadDir: "/Users/me/Movies",
                suggestedDownloadDir: "/Users/me/Movies/Stremio Offline",
                initialized: false,
                downloadDirOwned: false,
                restartNeeded: false
            ),
            app: AppState(
                prefs: AppPrefs(openAtLogin: false, checkUpdates: true),
                loginItem: .notRegistered,
                update: nil
            ),
            toast: nil
        )
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let actual = String(decoding: try encoder.encode(state), as: UTF8.self)
        XCTAssertEqual(actual, #"{"app":{"loginItem":"not-registered","prefs":{"checkUpdates":true,"openAtLogin":false},"update":null,"updates":false},"appVersion":"1.2.3","chosen":{"id":"p1","kind":"profile"},"connection":null,"local":{"addresses":[],"busy":false,"downloadDir":"/Users/me/Movies","downloadDirOwned":false,"ffmpeg":null,"initialized":false,"restartNeeded":false,"running":false,"settings":{"allowPrivateAddons":false,"downloadDir":null,"publish":false,"publishPort":8091,"useSystemFfmpeg":false},"suggestedDownloadDir":"/Users/me/Movies/Stremio Offline","systemFfmpeg":null},"locale":"en","localeChoice":null,"platform":"darwin","profiles":[{"id":"p1","name":"Attic","origin":"https://attic.example"}],"screen":{"kind":"connecting","name":"Attic","origin":null,"target":{"id":"p1","kind":"profile"}},"toast":null}"#)
    }

    func testUnionKindsAndNullableFields() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
        let screens: [MainScreen] = [
            .setup,
            .signIn(target: .local, name: "", origin: "https://example.com"),
            .error(target: .local, name: "", origin: nil, reason: .portBusy, port: nil),
        ]
        let strings = try screens.map { String(decoding: try encoder.encode($0), as: UTF8.self) }
        XCTAssertEqual(strings[0], #"{"kind":"setup"}"#)
        XCTAssertEqual(
            strings[1],
            #"{"kind":"sign-in","name":"","origin":"https://example.com","target":{"kind":"local"}}"#
        )
        XCTAssertEqual(
            strings[2],
            #"{"kind":"error","name":"","origin":null,"port":null,"reason":"port-busy","target":{"kind":"local"}}"#
        )
        XCTAssertEqual(
            String(decoding: try encoder.encode(Toast.localRestarted(id: 4)), as: UTF8.self),
            #"{"id":4,"kind":"local-restarted"}"#
        )
        XCTAssertEqual(
            String(decoding: try encoder.encode(ProfileResult.failure(.saveFailed)), as: UTF8.self),
            #"{"ok":false,"reason":"save-failed"}"#
        )
    }
}
