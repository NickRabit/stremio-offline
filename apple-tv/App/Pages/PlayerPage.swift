import AVFoundation
import OfflineCore
import OfflineEngine
import SwiftUI
import UIKit

struct PlayerPage: View {
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var engine: SystemEngine
    @State private var player: PlayerModel
    let title: TitleModel
    @State private var controls = false
    @State private var strip = false
    @State private var panel: Panel?
    @State private var touched = 0
    @FocusState private var focus: Control?

    enum Panel: String, Identifiable { case tracks, sources, chapters; var id: String { rawValue } }
    enum Control: Hashable { case picture, timeline, back, play, forward, tracks, sources, chapters, next, skip }

    init(_ session: Session, _ title: TitleModel, _ order: PlayOrder) {
        let engine = SystemEngine()
        self.title = title
        _engine = State(initialValue: engine)
        _player = State(initialValue: PlayerModel(session.client, engine, order, preferences: session.preferences, session.texts,
                                                  capabilities: SystemEngine.capabilities(prefersConversion: session.client.device[.serverConversion] == "1")))
    }

    private var texts: Texts { session.texts }

    var body: some View {
        ZStack {
            Color.black
            Picture(player: engine.player)
            if player.trouble == nil, !controls, !asking {
                // With the controls hidden the whole screen takes the remote.
                RemoteCatcher(vertical: true) { press($0) }.focused($focus, equals: .picture)
            }
            if !player.cue.isEmpty { SubtitleLines(text: player.cue, lifted: controls) }
            if player.loading, player.trouble == nil { Spinner() }
            if controls { osd } else if strip { seekStrip }
            if !controls, !asking, let skip = player.skip { VStack { FocusHint(text: skip.label) }.frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing).padding(.trailing, Look.sideEdge).padding(.bottom, 60.dp) }
            if player.offersNext, let next = player.next { NextCard(next: next, texts: texts, rating: title.ratings[next.at]) { player.takeNext(itself: $0) }.padding(40.dp).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing) }
            if player.asksStillWatching { StillWatching(next: player.next, texts: texts) { player.takeNext() } stop: { close() } }
            if let notice = player.notice { Text(notice).type(12, .semibold).padding(.horizontal, 18.dp).padding(.vertical, 9.dp).background(Tone.panel2.color, in: Capsule()).frame(maxHeight: .infinity, alignment: .top).padding(.top, 27.dp) }
            if let trouble = player.trouble { failed(trouble) }
        }
        .ignoresSafeArea()
        .task {
            player.next = title.next
            player.leave = { close() }
            player.goOn = { [title, player] in title.goOn(from: player.order.source) }
            title.begin = { [player, title] order in
                Task {
                    await player.take(order)
                    player.next = title.next
                }
            }
            focus = .picture
            UIApplication.shared.isIdleTimerDisabled = true
            await player.start()
        }
        .onDisappear { UIApplication.shared.isIdleTimerDisabled = false; Task { await player.close() } }
        .onPlayPauseCommand { player.toggle(); if !player.playing { show() } }
        .onExitCommand { back() }
        .task(id: touched) {
            guard controls || strip else { return }
            try? await Task.sleep(for: .seconds(controls ? 5 : 2))
            if !Task.isCancelled, panel == nil, player.playing || !controls { hide() }
        }
        .onChange(of: player.playing) { _, _ in touched += 1 }
        .onChange(of: focus) { _, _ in touched += 1 }
        .over($panel, clear: true, closed: { touched += 1 }) { which in panels(which).environment(session) }
    }

    private var asking: Bool { player.offersNext || player.asksStillWatching }

    private func show() {
        (controls, strip) = (true, false)
        touched += 1
    }

    private func hide() {
        (controls, strip) = (false, false)
        focus = .picture
    }

    private func back() {
        if asking { player.declineNext(); focus = .picture } else if controls { hide() } else { close() }
    }

    private func close() { dismiss() }

    private func press(_ press: RemotePress) {
        player.touched()
        switch press {
        case .left(let step): seek(-step)
        case .right(let step): seek(step)
        case .up, .down: show()
        case .click: if let skip = player.skip { player.seek(skip.end) } else { show() }
        }
    }

    private func seek(_ step: Double) {
        player.seek(player.position + step)
        if !controls { strip = true }
        touched += 1
    }

    // Controls

    private var osd: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4.dp) {
                    Text((player.order.line.isEmpty ? player.order.source.place(texts) : player.order.name).uppercased()).type(10, .bold, .accent, tracking: 1.8)
                    Text(player.order.line.isEmpty ? player.order.name : player.order.line).type(22, .heavy)
                    HStack(spacing: 6.dp) {
                        ForEach(player.badges, id: \.self) { Text($0).type(9, .bold).padding(.horizontal, 8.dp).padding(.vertical, 3.dp).background(.white.opacity(0.14), in: Capsule()) }
                    }
                }
                Spacer()
                TimelineView(.everyMinute) { _ in
                    VStack(alignment: .trailing) {
                        Text(Date(), format: .dateTime.hour().minute()).type(20, .bold)
                        if player.duration > player.position { Text(texts("player_ends_at", Date().addingTimeInterval((player.duration - player.position) / player.speed).formatted(date: .omitted, time: .shortened))).type(12, .regular, .muted) }
                    }
                }
            }
            .padding(.horizontal, Look.sideEdge).padding(.vertical, Look.topEdge).background(LinearGradient(colors: [.black.opacity(0.8), .clear], startPoint: .top, endPoint: .bottom))
            Spacer()
            VStack(alignment: .leading, spacing: 12.dp) {
                if let chapter = player.chapter { Text(chapter).type(11, .regular, .muted) }
                HStack(spacing: 12.dp) {
                    Text(Labels.clock(player.position)).type(11).monospacedDigit()
                    Timeline(player: player, focused: focus == .timeline)
                        .overlay { RemoteCatcher(vertical: false) { if case .left(let step) = $0 { seek(-step) } else if case .right(let step) = $0 { seek(step) } else if $0 == .click { player.toggle() } }.focused($focus, equals: .timeline) }
                    Text(Labels.clock(player.duration)).type(11).monospacedDigit()
                }
                HStack(spacing: 14.dp) {
                    round(.back, "−10", texts("tv_back10")) { seek(-10) }
                    Button { player.toggle(); touched += 1 } label: { Image(systemName: player.playing ? "pause.fill" : "play.fill") }
                        .drawn { label, focused in
                            label.font(.system(size: 17.dp, weight: .bold)).foregroundStyle(.white).frame(width: 46.dp, height: 46.dp).background(Look.accent, in: Circle())
                                .overlay { if focused { Circle().fill(.white.opacity(0.12)); Circle().strokeBorder(.white, lineWidth: 4) } }
                        }
                        .focused($focus, equals: .play).accessibilityLabel(texts(player.playing ? "tv_pause" : "tv_play"))
                    round(.forward, "+10", texts("tv_forward10")) { seek(10) }
                    round(.tracks, player.soundLanguage.isEmpty ? "CC" : player.soundLanguage, texts("tv_tracks_title")) { panel = .tracks }
                    if title.everySource.count > 1 { round(.sources, texts("sources_heading"), texts("sources_heading")) { panel = .sources } }
                    if player.chapters.count >= 2 { round(.chapters, "☰", texts("player_chapters")) { panel = .chapters } }
                    if player.next != nil { round(.next, "»", texts("player_next_episode")) { player.takeNext() } }
                    if let skip = player.skip { round(.skip, skip.label, skip.label) { player.seek(skip.end); touched += 1 } }
                }.focusSection()
            }
            .padding(.horizontal, Look.sideEdge).padding(.vertical, Look.topEdge).background(LinearGradient(colors: [.clear, .black.opacity(0.82)], startPoint: .top, endPoint: .bottom))
        }        // Only what is on screen can take the focus.
        .onAppear { Task { focus = .play } }
    }

    private func round(_ which: Control, _ text: String, _ name: String, act: @escaping () -> Void) -> some View {
        Button(action: act) { Text(text) }
            .drawn { label, focused in
                label.type(12, .bold).padding(.horizontal, 16.dp).padding(.vertical, 9.dp).background(focused ? Tone.panel2.color : .white.opacity(0.14), in: Capsule())
                    .overlay { if focused { Capsule().strokeBorder(Tone.accent2.color, lineWidth: 3) } }
            }
            .focused($focus, equals: which).accessibilityLabel(name)
    }

    private var seekStrip: some View {
        HStack(spacing: 12.dp) {
            Text(Labels.clock(player.position)).type(13, .bold).monospacedDigit()
            ProgressLine(share: player.duration > 0 ? player.position / player.duration : 0, height: 4)
            Text(Labels.clock(player.duration)).type(13).monospacedDigit()
        }
        .padding(.horizontal, Look.sideEdge).padding(.vertical, Look.topEdge).background(LinearGradient(colors: [.clear, .black.opacity(0.7)], startPoint: .top, endPoint: .bottom))
        .frame(maxHeight: .infinity, alignment: .bottom)
    }

    @ViewBuilder private func panels(_ which: Panel) -> some View {
        switch which {
        case .tracks: TracksPanel(player: player)
        case .sources:
            SourcesPanel(model: title, playing: player.order.source) { source in
                panel = nil
                guard source.id != player.order.source.id, let order = title.order(source, from: player.position) else { return }
                Task { await player.take(order) }
            }
        case .chapters:
            SidePanel(title: texts("player_chapters")) {
                ScrollView(.vertical) {
                    VStack(spacing: 4.dp) {
                        ForEach(Array(player.chapters.enumerated()), id: \.offset) { index, one in
                            PanelOption(one.name, under: Labels.clock(one.start), selected: index == player.chapterIndex) { player.seek(one.start); panel = nil }
                        }
                    }
                }.scrollIndicators(.hidden).scrollClipDisabled()
            }
        }
    }

    private func failed(_ trouble: PlayerModel.Trouble) -> some View {
        ZStack {
            Color.black.opacity(0.75)
            VStack(spacing: 12.dp) {
                Text("!").type(20, .heavy, .red).frame(width: 40.dp, height: 40.dp).background(Tone.red.color.opacity(0.14), in: RoundedRectangle(cornerRadius: 10.dp))
                Text(texts(trouble == .stopped ? "player_source_stopped_early" : trouble == .network ? "tv_err_unreachable" : "tv_player_error")).type(12, .regular, .muted)
                HStack(spacing: 10.dp) {
                    FocusButton(texts("tv_try_again"), .primary) { Task { await player.retry() }; focus = .picture }
                    FocusButton(texts("tv_back")) { close() }
                }
            }.padding(.horizontal, 32.dp).padding(.vertical, 24.dp).background(Tone.panel.color, in: RoundedRectangle(cornerRadius: 12.dp))
        }
    }
}

/// The film itself.
private struct Picture: UIViewRepresentable {
    let player: AVPlayer
    final class Screen: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        override var canBecomeFocused: Bool { false }
    }
    func makeUIView(context: Context) -> Screen {
        let screen = Screen()
        (screen.layer as? AVPlayerLayer)?.player = player
        return screen
    }
    func updateUIView(_ screen: Screen, context: Context) {}
}

enum RemotePress: Equatable { case left(Double), right(Double), up, down, click }

/// Takes the presses of the remote. An arrow held longer takes bigger steps.
struct RemoteCatcher: UIViewRepresentable {
    /// Up and Down are taken too; otherwise they move the focus.
    let vertical: Bool
    let act: (RemotePress) -> Void

    final class Catcher: UIView {
        var act: (RemotePress) -> Void = { _ in }
        var vertical = false
        private var held: (press: UIPress.PressType, since: Date, timer: Timer)?
        override var canBecomeFocused: Bool { true }

        override init(frame: CGRect) {
            super.init(frame: frame)
            for direction in [UISwipeGestureRecognizer.Direction.left, .right] {
                let swipe = UISwipeGestureRecognizer(target: self, action: #selector(swiped))
                swipe.direction = direction
                swipe.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.indirect.rawValue)]
                addGestureRecognizer(swipe)
            }
        }
        required init?(coder: NSCoder) { nil }

        @objc private func swiped(_ swipe: UISwipeGestureRecognizer) { act(swipe.direction == .left ? .left(10) : .right(10)) }

        private func step(_ seconds: TimeInterval) -> Double { seconds < 1 ? 10 : seconds < 3 ? 30 : seconds < 6 ? 60 : 120 }

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard let type = presses.first?.type else { return super.pressesBegan(presses, with: event) }
            switch type {
            case .leftArrow, .rightArrow:
                send(type, 10)
                held?.timer.invalidate()
                let since = Date()
                held = (type, since, .scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
                    let passed = Date().timeIntervalSince(since)
                    MainActor.assumeIsolated { if passed > 0.5, let self { self.send(type, self.step(passed)) } }
                })
            case .upArrow where vertical: act(.up)
            case .downArrow where vertical: act(.down)
            case .select: act(.click)
            default: super.pressesBegan(presses, with: event)
            }
        }

        private func send(_ type: UIPress.PressType, _ step: Double) { act(type == .leftArrow ? .left(step) : .right(step)) }

        private func release() {
            held?.timer.invalidate()
            held = nil
        }
        override func pressesEnded(_ presses: Set<UIPress>, with event: UIPressesEvent?) { release(); super.pressesEnded(presses, with: event) }
        override func pressesCancelled(_ presses: Set<UIPress>, with event: UIPressesEvent?) { release(); super.pressesCancelled(presses, with: event) }
        override func willMove(toWindow window: UIWindow?) { if window == nil { release() } }
    }

    func makeUIView(context: Context) -> Catcher { Catcher() }
    func updateUIView(_ view: Catcher, context: Context) { (view.act, view.vertical) = (act, vertical) }
}

private struct Timeline: View {
    let player: PlayerModel
    let focused: Bool
    var body: some View {
        GeometryReader { room in
            let share = player.duration > 0 ? min(1, max(0, player.position / player.duration)) : 0, height = focused ? 6.dp : 4.dp
            ZStack(alignment: .leading) {
                Capsule().fill(.white.opacity(0.18)).frame(height: height)
                Capsule().fill(Tone.accent.color).frame(width: room.size.width * share, height: height)
                if player.duration > 0 {
                    ForEach(Segments.Kind.allCases, id: \.self) { kind in
                        if let range = player.segments.ranges[kind], range.start < player.duration {
                            RoundedRectangle(cornerRadius: 2.dp).fill(Color(red: 0x6E / 255, green: 0xC6 / 255, blue: 1).opacity(0.85))
                                .frame(width: room.size.width * (min(range.end, player.duration) - range.start) / player.duration, height: height + 4.dp).offset(x: room.size.width * range.start / player.duration)
                        }
                    }
                    ForEach(Array(player.chapters.enumerated()), id: \.offset) { _, one in
                        if one.start > 0, one.start < player.duration { Rectangle().fill(.black.opacity(0.55)).frame(width: 2.dp, height: height).offset(x: room.size.width * one.start / player.duration) }
                    }
                }
                if focused { Circle().fill(.white).frame(width: 14.dp, height: 14.dp).offset(x: room.size.width * share - 7.dp) }
            }.frame(maxHeight: .infinity)
        }.frame(height: 28.dp)
    }
}

private struct SubtitleLines: View {
    let text: String
    let lifted: Bool
    var body: some View {
        Text(text).font(.system(size: 48, weight: .semibold)).foregroundStyle(.white).multilineTextAlignment(.center).lineSpacing(6)
            .shadow(color: .black, radius: 1, x: 2, y: 2).shadow(color: .black, radius: 1, x: -2, y: -1).shadow(color: .black.opacity(0.8), radius: 6)
            .padding(.horizontal, Look.sideEdge).padding(.bottom, lifted ? 132.dp : 24.dp).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }
}

/// A button the click of the remote stands for while nothing else has the focus.
private struct FocusHint: View {
    let text: String
    var body: some View {
        Text(text).font(.system(size: 12.5.dp, weight: .bold)).foregroundStyle(.white).padding(.horizontal, 16.dp).frame(height: 36.dp).background(Look.accent, in: RoundedRectangle(cornerRadius: 8.dp))
    }
}

private struct TracksPanel: View {
    let player: PlayerModel
    @Environment(Session.self) private var session
    @FocusState private var focus: PlayerModel.Track.Kind?

    var body: some View {
        let texts = session.texts
        SidePanel(title: texts("tv_tracks_title")) {
            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 8.dp) {
                    Text(texts("tv_audio_section")).type(12, .bold, .muted)
                    ForEach(player.sounds) { one in option(one, one.id == .sound(player.sound)) }
                    if player.sounds.isEmpty { Text("—").type(13, .regular, .muted) }
                    Text(texts("player_subtitles")).type(12, .bold, .muted).padding(.top, 6.dp)
                    ForEach(player.subtitles) { one in option(one, one.id == player.subtitle) }
                }.padding(.bottom, 40.dp)
            }.scrollIndicators(.hidden).scrollClipDisabled()
        }.onAppear { focus = player.sounds.isEmpty ? player.subtitle : .sound(player.sound) }
    }

    private func option(_ one: PlayerModel.Track, _ selected: Bool) -> some View {
        PanelOption(one.label, selected: selected) { Task { await player.choose(one.id) } }.focused($focus, equals: one.id)
    }
}

private struct PromptCard<Inside: View>: View {
    @ViewBuilder let inside: () -> Inside
    var body: some View {
        VStack(alignment: .leading, spacing: 6.dp) { inside() }.padding(.horizontal, 22.dp).padding(.vertical, 18.dp).frame(width: 360.dp, alignment: .leading)
            .background(Look.panel, in: RoundedRectangle(cornerRadius: 14.dp)).overlay { RoundedRectangle(cornerRadius: 14.dp).strokeBorder(Tone.accent2.color, lineWidth: 3) }
    }
}

private struct NextCard: View {
    let next: EpisodeInfo
    let texts: Texts
    let rating: Double?
    /// Told whether it started by itself.
    let play: (Bool) -> Void
    @State private var seconds = 5
    @FocusState private var focused: Bool

    var body: some View {
        Button { play(false) } label: { Color.clear }
            .drawn { _, _ in
                PromptCard {
                    Text(texts("player_up_next")).type(10, .bold, .accent, tracking: 1.8)
                    Text([next.at.code, next.name].filter { !$0.isEmpty }.joined(separator: " · ")).type(18, .heavy).lineLimit(2)
                    if let rating { Text("★ " + Extras.score(rating, texts)).type(14, .bold, .muted) }
                    Text(texts("player_up_next_countdown", seconds)).type(12, .regular, .muted)
                    Text(texts("player_play_now")).type(13, .bold)
                }
            }
            .focused($focused).onAppear { focused = true }
            .task {
                while seconds > 0 {
                    do { try await Task.sleep(for: .seconds(1)) } catch { return }
                    seconds -= 1
                }
                play(true)
            }
    }
}

private struct StillWatching: View {
    let next: EpisodeInfo?
    let texts: Texts
    let goOn: () -> Void
    let stop: () -> Void
    @FocusState private var focused: Bool

    var body: some View {
        PromptCard {
            Text(texts("player_still_watching_title")).type(18, .heavy)
            Text(texts("player_still_watching_body")).type(13, .regular, .muted, line: 18)
            if let next { Text(texts("player_up_next") + " " + [next.at.code, next.name].filter { !$0.isEmpty }.joined(separator: " · ")).type(12, .bold, .accent) }
            HStack(spacing: 10.dp) {
                FocusButton(texts("player_still_watching_continue"), .primary, act: goOn).focused($focused)
                FocusButton(texts("player_still_watching_stop"), act: stop)
            }.padding(.top, 4.dp)
        }.onAppear { focused = true }
    }
}
