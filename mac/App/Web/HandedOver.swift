import AppKit
import OfflineCore
import OfflinePhone
import SwiftUI

/// The phone's screen of a film on a television, over the page that handed it over.
struct HandedOver: View {
    let play: AirPlayPlay
    let texts: Texts

    var body: some View {
        TelevisionPage(play: play, texts: texts)
            // A film kept in this Mac goes to the television from here.
            .onAppear { Awake.shared.set(true, for: .television) }
            .onDisappear { Awake.shared.set(false, for: .television) }
    }
}
