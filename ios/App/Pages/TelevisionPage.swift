import AVKit
import OfflineCore
import OfflinePhone
import SwiftUI

struct TelevisionPage: View {
    let play: AirPlayPlay
    let texts: Texts
    @State private var system: PlayingNow?
    #if os(iOS)
    @Environment(\.verticalSizeClass) private var height

    /// A phone on its side.
    private var low: Bool { height == .compact }
    #else
    private let low = false
    #endif

    var body: some View {
        GeometryReader { room in
            ScrollView {
                VStack(spacing: low ? 14 : 24) {
                    VStack(spacing: 5) {
                        Text(play.title)
                            .font(Look.font(25, .bold, relativeTo: .title2))
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Shade.text.color)
                        if !play.line.isEmpty {
                            Text(play.line)
                                .font(Look.font(15, relativeTo: .subheadline))
                                .multilineTextAlignment(.center)
                                .foregroundStyle(Shade.muted.color)
                        }
                    }
                    status
                    if play.stage == .playing, play.player.trouble == nil, !play.failed { controls }
                    if !low { back }
                }
                .frame(maxWidth: low ? 560 : 460)
                .padding(.horizontal, 24)
                .padding(.vertical, low ? 10 : 28)
                .frame(maxWidth: .infinity, minHeight: room.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        // The way back never hides under the edge.
        .safeAreaInset(edge: .bottom) {
            if low { back.frame(maxWidth: 560).padding(.horizontal, 24) }
        }
        .background(Shade.bg.color.ignoresSafeArea())
        .preferredColorScheme(.dark)
        .task {
            system = PlayingNow(play)
            system?.tell()
        }
        .task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard !Task.isCancelled else { return }
                system?.tell()
            }
        }
        .onChange(of: [play.player.playing, play.player.isMeantToPlay, play.player.isMoving, play.stage == .playing]) { _, _ in system?.tell() }
        .onDisappear { system?.end() }
    }

    private var back: some View {
        LookButton(title: texts("airplay_continue_here"), kind: play.stage == .playing ? .plain : .primary, busy: play.leaving) {
            Task { _ = await play.finish() }
        }
    }

    @ViewBuilder
    private var status: some View {
        if play.stage != .sound, play.failed || play.player.trouble != nil {
            VStack(spacing: 14) {
                Text(texts("airplay_failed"))
                    .font(Look.font(16, .semibold))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(Shade.text.color)
                LookButton(title: texts("common_retry"), icon: .refreshCw, kind: .primary) {
                    Task { await play.retry() }
                }
            }
        } else {
            switch play.stage {
            case .choosing:
                if play.connecting != nil || play.isWaiting {
                    VStack(spacing: 14) {
                        ProgressView().controlSize(.large).tint(Shade.accent.color)
                        Text(play.connecting.map { texts("airplay_connecting", $0) } ?? texts("airplay_waiting"))
                            .font(Look.font(21, .bold, relativeTo: .title3))
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Shade.text.color)
                        Text(texts("airplay_connecting_hint"))
                            .font(Look.font(15, relativeTo: .subheadline))
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Shade.muted.color)
                        picker(44)
                    }
                } else {
                    VStack(spacing: 12) {
                        Text(play.speakers.map { texts("airplay_speakers", $0) } ?? texts(play.notTaken ? "airplay_not_taken" : "airplay_choose"))
                            .font(Look.font(21, .bold, relativeTo: .title3))
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Shade.text.color)
                        Text(texts(!play.namesOutputs ? "airplay_choose_hint_mac" : play.speakers == nil ? "airplay_choose_hint" : "airplay_speakers_hint"))
                            .font(Look.font(15, relativeTo: .subheadline))
                            .multilineTextAlignment(.center)
                            .foregroundStyle(Shade.muted.color)
                        picker(72)
                    }
                }
            case .playing:
                Text(play.television.map { texts("live_playing_on", $0) } ?? texts(play.namesOutputs ? "live_play_on_tv" : "airplay_on_tv"))
                    .font(Look.font(21, .bold, relativeTo: .title3))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(Shade.text.color)
            case .sound:
                VStack(spacing: 12) {
                    Text(texts("airplay_sound_stays"))
                        .font(Look.font(16, .semibold))
                        .multilineTextAlignment(.center)
                        .foregroundStyle(Shade.text.color)
                    picker(72)
                }
            }
        }
    }

    private var controls: some View {
        VStack(spacing: low ? 12 : 18) {
            TelevisionClock(player: play.player)
            HStack(spacing: 30) {
                IconButton(icon: .rotateCcw, label: texts("live_back")) { play.player.step(by: -10) }
                Button { play.player.toggle() } label: {
                    IconView(icon: play.player.isMeantToPlay ? .pause : .play, size: 28, color: .white)
                        .frame(width: 68, height: 68)
                        .background(Shade.accent.color)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(texts(play.player.isMeantToPlay ? "player_pause" : "player_play"))
                IconButton(icon: .rotateCw, label: texts("live_forward")) { play.player.step(by: 10) }
            }
            .frame(maxWidth: .infinity)
            .overlay(alignment: .trailing) { if low { picker(44) } }
            TelevisionMenus(play: play, texts: texts, low: low)
            if !low { picker(44) }
        }
    }

    private func picker(_ size: CGFloat) -> some View {
        RoutePicker(play: play)
            .frame(width: size, height: size)
            .background(Shade.panel2.color)
            .clipShape(Circle())
            .overlay { Circle().strokeBorder(Shade.line.color) }
            .accessibilityLabel(texts("airplay_choose"))
    }
}

/// Apart from the rest, because it is drawn again several times a second and an open menu would lose its taps.
private struct TelevisionClock: View {
    let player: PlayerModel
    @State private var dragged: Double?

    var body: some View {
        VStack(spacing: 7) {
            Slider(
                value: Binding(get: { dragged ?? player.onScreen }, set: { dragged = $0 }),
                in: 0...max(player.duration, 1),
                onEditingChanged: { editing in
                    if !editing, let target = dragged {
                        player.seek(target)
                        dragged = nil
                    }
                }
            )
            .tint(Shade.accent.color)
            HStack {
                Text(Labels.clock(dragged ?? player.onScreen))
                Spacer()
                Text(Labels.clock(player.duration))
            }
            .font(Look.font(12, .medium, relativeTo: .caption))
            .monospacedDigit()
            .foregroundStyle(Shade.muted.color)
        }
    }
}

private struct TelevisionMenus: View {
    let play: AirPlayPlay
    let texts: Texts
    let low: Bool

    var body: some View {
        VStack(spacing: 14) {
            let row = low ? AnyLayout(HStackLayout(spacing: 14)) : AnyLayout(VStackLayout(spacing: 14))
            row { menus }
            if play.lacksSubtitles || play.isOrdinary {
                Text(texts(play.lacksSubtitles ? "airplay_no_subtitles" : play.isFlatHere ? "airplay_ordinary_here" : "airplay_ordinary"))
                    .font(Look.font(13, relativeTo: .footnote))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(Shade.muted.color)
            }
        }
    }

    @ViewBuilder
    private var menus: some View {
        if play.player.sounds.count >= 2 {
            Menu {
                Picker(texts("player_sound"), selection: Binding(
                    get: { PlayerModel.Track.Kind.sound(play.player.sound) },
                    set: { kind in Task { await play.player.choose(kind) } }
                )) {
                    ForEach(play.player.sounds) { Text($0.label).tag($0.id) }
                }
            } label: {
                label(.audioLines, texts("player_sound"))
            }
        }
        if !play.subtitles.isEmpty {
            Menu {
                Picker(texts("player_subtitles"), selection: Binding(
                    get: { play.subtitle },
                    set: { play.choose(subtitle: $0) }
                )) {
                    Text(texts("player_subtitles_off")).tag(Int?.none)
                    ForEach(play.subtitles) { Text($0.label).tag(Int?.some($0.id)) }
                }
            } label: {
                label(.captions, texts("player_subtitles"))
            }
        }
    }

    private func label(_ icon: Icon, _ title: String) -> some View {
        HStack(spacing: 8) {
            IconView(icon: icon, size: 18, color: Shade.text.color)
            Text(title)
                .font(Look.font(14, .semibold))
            IconView(icon: .chevronDown, size: 15, color: Shade.muted.color)
        }
        .foregroundStyle(Shade.text.color)
        .frame(maxWidth: .infinity, minHeight: 44)
        .background(Shade.panel2.color)
        .clipShape(RoundedRectangle(cornerRadius: 8, style: .continuous))
    }
}

#if os(iOS)
private struct RoutePicker: UIViewRepresentable {
    let play: AirPlayPlay

    func makeUIView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.prioritizesVideoDevices = true
        picker.tintColor = UIColor(Shade.accent.color)
        picker.activeTintColor = UIColor(Shade.accent.color)
        return picker
    }

    func updateUIView(_ picker: AVRoutePickerView, context: Context) {
        picker.prioritizesVideoDevices = true
        picker.tintColor = UIColor(Shade.accent.color)
        picker.activeTintColor = UIColor(Shade.accent.color)
    }
}
#else
private struct RoutePicker: NSViewRepresentable {
    let play: AirPlayPlay

    func makeNSView(context: Context) -> AVRoutePickerView {
        let picker = AVRoutePickerView()
        picker.player = play.screen
        picker.isRoutePickerButtonBordered = false
        for state in [AVRoutePickerView.ButtonState.normal, .normalHighlighted, .active, .activeHighlighted] {
            picker.setRoutePickerButtonColor(NSColor(Shade.accent.color), for: state)
        }
        picker.delegate = context.coordinator
        return picker
    }

    func updateNSView(_ picker: AVRoutePickerView, context: Context) {}

    /// A button that goes away with its list open hears nothing of the end.
    static func dismantleNSView(_ picker: AVRoutePickerView, coordinator: Listener) {
        picker.delegate = nil
        if coordinator.isOpen { coordinator.play.listClosed() }
    }

    func makeCoordinator() -> Listener { Listener(play) }

    @MainActor
    final class Listener: NSObject, @preconcurrency AVRoutePickerViewDelegate {
        let play: AirPlayPlay
        private(set) var isOpen = false

        init(_ play: AirPlayPlay) { self.play = play }

        func routePickerViewWillBeginPresentingRoutes(_ picker: AVRoutePickerView) {
            isOpen = true
            play.listOpened()
        }

        func routePickerViewDidEndPresentingRoutes(_ picker: AVRoutePickerView) {
            isOpen = false
            play.listClosed()
        }
    }
}
#endif
