import AVKit
import OfflineCore
import OfflinePhone
import SwiftUI
import UIKit

struct TelevisionPage: View {
    let play: AirPlayPlay
    let session: Session
    @State private var dragged: Double?
    @State private var system: PlayingNow?

    private var texts: Texts { session.texts }

    var body: some View {
        ScrollView {
            VStack(spacing: 18) {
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
                LookButton(title: texts("airplay_continue_here"), kind: .primary) {
                    Task { _ = await play.finish() }
                }
            }
            .frame(maxWidth: 460)
            .padding(.horizontal, 24)
            .padding(.vertical, 28)
            .frame(maxWidth: .infinity)
        }
        .scrollBounceBehavior(.basedOnSize)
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
        .onChange(of: [play.title, String(play.player.playing), String(play.player.onScreen), String(play.player.wants), String(play.stage == .sound)]) {
            _, _ in system?.tell()
        }
        .onDisappear { system?.end() }
    }

    @ViewBuilder
    private var status: some View {
        if play.failed || play.player.trouble != nil {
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
                VStack(spacing: 12) {
                    Text(texts("airplay_choose"))
                        .font(Look.font(21, .bold, relativeTo: .title3))
                        .foregroundStyle(Shade.text.color)
                    Text(texts("airplay_choose_hint"))
                        .font(Look.font(15, relativeTo: .subheadline))
                        .multilineTextAlignment(.center)
                        .foregroundStyle(Shade.muted.color)
                    picker(72)
                }
            case .playing:
                Text(play.television.map { texts("live_playing_on", $0) } ?? texts("live_play_on_tv"))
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
        VStack(spacing: 14) {
            VStack(spacing: 7) {
                Slider(
                    value: Binding(
                        get: { dragged ?? play.player.onScreen },
                        set: { dragged = $0 }
                    ),
                    in: 0...max(play.player.duration, 1),
                    onEditingChanged: { editing in
                        if !editing, let target = dragged {
                            play.player.seek(target)
                            dragged = nil
                        }
                    }
                )
                .tint(Shade.accent.color)
                HStack {
                    Text(Labels.clock(dragged ?? play.player.onScreen))
                    Spacer()
                    Text(Labels.clock(play.player.duration))
                }
                .font(Look.font(12, .medium, relativeTo: .caption))
                .monospacedDigit()
                .foregroundStyle(Shade.muted.color)
            }
            HStack(spacing: 22) {
                IconButton(icon: .rotateCcw, label: texts("live_back")) { play.player.step(by: -10) }
                IconButton(icon: play.player.isMeantToPlay ? .pause : .play,
                           label: texts(play.player.isMeantToPlay ? "player_pause" : "player_play")) {
                    play.player.toggle()
                }
                IconButton(icon: .rotateCw, label: texts("live_forward")) { play.player.step(by: 10) }
            }
            if play.player.sounds.count >= 2 {
                Menu {
                    ForEach(play.player.sounds) { track in
                        if case .sound(let index) = track.id {
                            Button(track.label) { Task { await play.player.choose(.sound(index)) } }
                        }
                    }
                } label: {
                    menuLabel(.audioLines, texts("player_sound"))
                }
            }
            if play.film.saved != nil, !play.subtitles.isEmpty {
                Menu {
                    Button(texts("player_subtitles_off")) { play.choose(subtitle: nil) }
                    ForEach(play.subtitles) { choice in
                        Button(choice.label) { play.choose(subtitle: choice.id) }
                    }
                } label: {
                    menuLabel(.captions, texts("player_subtitles"))
                }
            } else if play.hasServerSubtitlesNote {
                Text(texts("airplay_no_subtitles"))
                    .font(Look.font(13, relativeTo: .footnote))
                    .multilineTextAlignment(.center)
                    .foregroundStyle(Shade.muted.color)
            }
            picker(44)
        }
    }

    private func picker(_ size: CGFloat) -> some View {
        RoutePicker()
            .frame(width: size, height: size)
            .background(Shade.panel2.color)
            .clipShape(Circle())
            .overlay { Circle().strokeBorder(Shade.line.color) }
            .accessibilityLabel(texts("airplay_choose"))
    }

    private func menuLabel(_ icon: Icon, _ title: String) -> some View {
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

private struct RoutePicker: UIViewRepresentable {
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
