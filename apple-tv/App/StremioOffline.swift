import AVFoundation
import OfflineCore
import SwiftUI

@main
struct StremioOffline: App {
    @State private var entrance = Entrance()

    init() {
        let sound = AVAudioSession.sharedInstance()
        try? sound.setCategory(.playback, mode: .moviePlayback)
        try? sound.setSupportsMultichannelContent(true)
        CrashNote.watch()
    }

    var body: some Scene {
        WindowGroup {
            Group {
                switch entrance.place {
                case .opening: Spinner().frame(maxWidth: .infinity, maxHeight: .infinity).appBackground()
                case .offline(let server): Offline(server: server)
                case .signIn(let model): SignInPage(model: model, texts: entrance.words)
                case .chooser(let client):
                    ProfilesPage(client, entrance.words, chooser: true, actions: [.init(id: "profiles_sign_out_device") { Task { await entrance.signOutDevice() } }],
                                 empty: { entrance.signIn() }, add: { entrance.addAccount() }) { entrance.switched() }
                case .inside(let session): Shell(session).environment(session).id(ObjectIdentifier(session))
                }
            }
            .environment(entrance)
            .task { await entrance.open() }
        }
    }
}

private struct Offline: View {
    let server: String
    @Environment(Entrance.self) private var entrance
    @State private var trying = false
    @State private var outage = ServerReturn { _ in try await Task.sleep(for: .seconds(5)) }

    var body: some View {
        let texts = entrance.words
        VStack(spacing: 12.dp) {
            Icon(.offline, 40).foregroundStyle(Tone.muted.color)
            Text(texts("tv_offline_title")).type(22, .heavy)
            Text(texts("tv_offline_text", server)).type(12, .regular, .muted)
            HStack(spacing: 10.dp) {
                FocusButton(texts("tv_try_again"), .primary, busy: trying) { Task { trying = true; await entrance.open(); trying = false } }
                FocusButton(texts("tv_change_server")) { entrance.signIn() }
            }.padding(.top, 8.dp)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity).appBackground()
        .task(id: server) {
            while !Task.isCancelled, await entrance.serverReturns(server, outage) {
                // The page goes away while this runs.
                await Task { await entrance.open() }.value
                if case .offline = entrance.place { outage.read() } else { return }
            }
        }
    }
}
