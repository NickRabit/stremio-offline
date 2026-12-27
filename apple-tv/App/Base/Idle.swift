import OfflineCore
import SwiftUI
import UIKit

/// Hears every touch of the remote and takes none.
private final class RemoteListener: UIGestureRecognizer {
    var heard: () -> Void = {}

    init() {
        super.init(target: nil, action: nil)
        (cancelsTouchesInView, delaysTouchesBegan, delaysTouchesEnded) = (false, false, false)
        allowedPressTypes = [.upArrow, .downArrow, .leftArrow, .rightArrow, .select, .menu, .playPause, .pageUp, .pageDown].map { (one: UIPress.PressType) in NSNumber(value: one.rawValue) }
        allowedTouchTypes = [UITouch.TouchType.indirect, .direct].map { NSNumber(value: $0.rawValue) }
    }
    override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent) { heard(); state = .failed }
    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) { heard(); state = .failed }
}

/// Lies over every page and panel in a window of its own; the press that ends it reaches nothing below.
@MainActor private final class IdleWindow {
    private var window: UIWindow?
    private weak var below: UIWindow?

    func show(_ session: Session, _ model: IdleModel, _ done: @escaping (_ opens: Bool) -> Void) {
        guard window == nil, let under = Self.key, let scene = under.windowScene else { return }
        below = under
        let made = UIWindow(windowScene: scene), root = Root(rootView: AnyView(IdlePicture(model: model).environment(session)))
        root.done = done
        made.windowLevel = .alert
        made.rootViewController = root
        made.makeKeyAndVisible()
        window = made
    }

    func hide() {
        guard let window else { return }
        window.isHidden = true
        self.window = nil
        below?.makeKey()
    }

    static var key: UIWindow? { UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first }

    private final class Root: UIHostingController<AnyView> {
        var done: (Bool) -> Void = { _ in }
        override func viewDidLoad() {
            super.viewDidLoad()
            view.addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(swiped)))
        }
        @objc private func swiped(_ pan: UIPanGestureRecognizer) { if pan.state == .changed { finish(false) } }
        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {}
        // The end of the press, so that the window below does not get half of it.
        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) { finish(presses.contains { $0.type == .select }) }
        private func finish(_ opens: Bool) { let done = done; self.done = { _ in }; done(opens) }
    }
}

private struct IdlePicture: View {
    let model: IdleModel
    @Environment(Session.self) private var session

    var body: some View {
        ZStack {
            Color.black
            if let slide = model.slide {
                picture(slide).id(slide.id).transition(.opacity)
                // Read ahead, so the fade never goes through black.
                if let coming = model.coming { Artwork(path: coming.image, side: 1920).frame(width: 1, height: 1).opacity(0.01) }
            }
        }
        .animation(.easeInOut(duration: 1.5), value: model.slide?.id)
        .ignoresSafeArea()
        .accessibilityIdentifier("idle")
    }

    private func picture(_ slide: IdleSlide) -> some View {
        Artwork(path: slide.image, side: 1920).frame(width: 1920, height: 1080)
            .overlay(alignment: .bottom) { LinearGradient(colors: [.clear, .black.opacity(0.92)], startPoint: .top, endPoint: .bottom).frame(height: 210.dp) }
            .overlay(alignment: .bottom) {
                HStack(alignment: .bottom, spacing: 32.dp) {
                    VStack(alignment: .leading, spacing: 6.dp) {
                        Text(slide.card.name).type(36, .heavy).lineLimit(2)
                        if !slide.card.year.isEmpty { Text(slide.card.year).type(18, .medium).opacity(0.78) }
                    }
                    Spacer(minLength: 0)
                    Text(session.texts("tv_idle_screen_hint")).type(13, .regular, .muted).multilineTextAlignment(.trailing).lineLimit(2)
                }.padding(.horizontal, Look.sideEdge).padding(.vertical, Look.topEdge)
            }
    }
}

/// Shows the pictures when nobody has touched the remote for a while and nothing plays.
struct ShowsIdle: ViewModifier {
    let session: Session
    let open: (Card) -> Void
    @State private var model: IdleModel
    @State private var window = IdleWindow()
    @State private var listener = RemoteListener()
    @Environment(\.scenePhase) private var phase

    init(_ session: Session, open: @escaping (Card) -> Void) {
        (self.session, self.open) = (session, open)
        var minute = Duration.seconds(60)
        #if DEBUG
        if let short = ProcessInfo.processInfo.environment["ATV_MINUTE"].flatMap(Double.init) { minute = .seconds(short) }
        #endif
        _model = State(initialValue: IdleModel(session.client, session.texts, minute: minute))
    }

    func body(content: Content) -> some View {
        content
            .onAppear {
                listener.heard = { [model] in model.touch() }
                if listener.view == nil { IdleWindow.key?.addGestureRecognizer(listener) }
            }
            .onDisappear { listener.view?.removeGestureRecognizer(listener); window.hide() }
            // Swipes move the focus without a press.
            .onReceive(NotificationCenter.default.publisher(for: UIFocusSystem.didUpdateNotification)) { _ in if model.slide == nil { model.touch() } }
            .task(id: phase == .active && !session.isPlaying) { if phase == .active, !session.isPlaying { await model.run() } }
            .onChange(of: model.slide == nil) { _, gone in
                if gone { return window.hide() }
                window.show(session, model) { opens in
                    let card = model.hide()
                    if opens, let card { open(card) }
                }
            }
    }
}
