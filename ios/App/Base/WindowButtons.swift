import SwiftUI
import UIKit

/// Says how much of the top left corner the system's buttons of an iPad window take; nothing on a whole screen.
struct WindowButtons: UIViewRepresentable {
    let changed: @MainActor (CGFloat) -> Void

    func makeUIView(context: Context) -> Corner { Corner(changed) }
    func updateUIView(_ view: Corner, context: Context) {}

    final class Corner: UIView {
        private let changed: @MainActor (CGFloat) -> Void
        private var said: CGFloat = 0

        init(_ changed: @escaping @MainActor (CGFloat) -> Void) {
            self.changed = changed
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        required init?(coder: NSCoder) { nil }

        override func layoutSubviews() {
            super.layoutSubviews()
            guard #available(iOS 26.0, *) else { return }
            let taken = edgeInsets(for: .safeArea(cornerAdaptation: .horizontal)).left - safeAreaInsets.left
            guard taken != said else { return }
            said = taken
            let changed = changed
            Task { @MainActor in changed(taken) }
        }
    }
}
