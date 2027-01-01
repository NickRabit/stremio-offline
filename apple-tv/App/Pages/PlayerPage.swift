import AVFoundation
import OfflineCore
import OfflineDirect
import OfflineEngine
import SwiftUI
import UIKit

struct PlayerPage: View {
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var engine: SystemEngine
    @State private var door: RoutedEngine
    /// The engine of the files the television does not open itself, while it plays one.
    @State private var files: FileEngine?
    @State private var player: PlayerModel
    @State private var title: TitleModel
    private let run: Shuffle?
    @State private var controls = true
    @State private var strip = false
    @State private var panel: Panel?
    @State private var touched = 0
    @State private var finished = false
    @State private var port: LivePort?
    @State private var seat: PartySeat?
    @State private var system: NowPlaying?
    @State private var fills: Bool
    @State private var zoom: Int
    @FocusState private var focus: Control?

    enum Panel: String, Identifiable { case tracks, sources, quality, chapters, facts, party; var id: String { rawValue } }
    enum Control: Hashable { case picture, timeline, back, play, forward, tracks, sources, quality, chapters, next, party, skip, understand, facts, retry }
    private struct HideClock: Equatable {
        let touched: Int
        let running: Bool
        let asking: Bool
        let panel: String?
    }

    init(_ session: Session, _ title: TitleModel, _ order: PlayOrder, run: Shuffle? = nil) {
        let engine = SystemEngine(), device = session.client.device
        let door = RoutedEngine(engine, second: try FileEngine(matching: { Display.isMatching }))
        let converts = device[.serverConversion] == "1", system = SystemEngine.capabilities(prefersConversion: converts)
        _title = State(initialValue: title)
        self.run = run
        _fills = State(initialValue: session.client.device[.pictureFill] == "1")
        _zoom = State(initialValue: min(150, max(100, session.client.device[.pictureZoom].flatMap(Int.init) ?? 100)))
        _engine = State(initialValue: engine)
        _door = State(initialValue: door)
        _player = State(initialValue: PlayerModel(session.client, door, order, preferences: session.preferences, session.texts,
                                                  capabilities: converts || device[.directFiles] == "0" ? system : system.with("engine", RoutedEngine.skills)))
    }

    private var texts: Texts { session.texts }

    var body: some View {
        ZStack {
            Color.black
            if let files { FilePicture(engine: files, fills: fills).scaleEffect(Double(zoom) / 100) } else { Picture(player: engine.player, fills: fills).scaleEffect(Double(zoom) / 100) }
            if player.trouble == nil, !controls, !asking {
                // With the controls hidden the whole screen takes the remote.
                RemoteCatcher(vertical: true) { press($0) }.focused($focus, equals: .picture).onAppear { Task { focus = .picture } }
            }
            if !player.cue.isEmpty { SubtitleLines(text: player.cue, lifted: controls, look: session.preferences.subtitleLook(hdr: player.descriptor["playing"]["hdr"].text != nil)) }
            if player.finding, player.trouble == nil {
                VStack(spacing: 12.dp) { Spinner(); Text(texts("tv_player_finding_source")).type(13, .semibold) }
            } else if player.loading, player.trouble == nil, player.bubble == nil { Spinner() }
            if let bubble = player.bubble { Text(bubble).type(18, .heavy).monospacedDigit().padding(.horizontal, 22.dp).padding(.vertical, 12.dp).background(Tone.bg.color.opacity(0.65), in: Capsule()) }
            if controls, player.trouble == nil { osd } else if strip, player.trouble == nil { seekStrip }
            if player.trouble == nil, !asking, panel == nil, let label = corner {
                Text(label).type(15, .bold).padding(.horizontal, 20.dp).padding(.vertical, 11.dp).background(Tone.bg.color.opacity(0.78), in: Capsule())
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing).padding(.trailing, Look.sideEdge).padding(.bottom, controls ? 128.dp : strip ? 62.dp : Look.topEdge)
            }
            if player.trouble == nil, player.offersNext || player.asksStillWatching {
                Color.black.opacity(0.35).ignoresSafeArea().allowsHitTesting(false)
            }
            if player.trouble == nil, player.offersNext, let next = player.next { NextCard(next: next, texts: texts, rating: title.ratings[next.at], counts: seat?.countsDown != false) { player.takeNext(itself: $0) }.padding(40.dp).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomTrailing) }
            if player.trouble == nil, player.asksStillWatching { StillWatching(next: player.next, texts: texts) { player.takeNext() } stop: { close() } }
            if let notice = player.notice ?? (player.slept ? texts("player_slept") : nil) { Text(notice).type(16, .semibold).padding(.horizontal, 22.dp).padding(.vertical, 10.dp).background(Tone.bg.color.opacity(0.7), in: Capsule()).frame(maxHeight: .infinity, alignment: .top).padding(.top, 27.dp) }
            if session.room.notice == nil, player.notice == nil, let said = seat?.says(texts) ?? (seat?.offersCut == true ? texts("party_other_cut") : nil) { Hint(said).padding(.top, 32.dp).frame(maxHeight: .infinity, alignment: .top) }
            if let trouble = player.trouble { failed(trouble) }
        }
        .ignoresSafeArea()
        .task {
            let journal = session.client.journal
            // A repacked film does not say its frame rate; the server does.
            engine.prepares = { [weak player] format, rate in await Display.match(format, rate ?? player?.descriptor["playing"]["frameRate"].double, journal) }
            engine.tells = { journal.note("WARN", $0, $1) }
            door.tells = engine.tells
            door.notes = { note in
                journal.note("INFO", "Player", note)
                if ["play", "pause"].contains(note["what"]) { SoundRoute.note(note["what"] ?? "", journal) }
            }
            door.sees = { [weak door, weak engine] in
                let files = door?.isSecond == true ? door?.second as? FileEngine : nil
                let buffer = (files?.facts ?? engine?.facts ?? []).first { $0.id == "buffer" }?.value
                return (files?.standing ?? [:]).merging(["engine": files == nil ? "system" : "direct", "buffer": buffer ?? ""]) { $1 }
            }
            door.changed = { [weak door] in
                files = $0 ? door?.second as? FileEngine : nil
                files?.tells = { journal.note($0 == FileEngine.started ? "INFO" : "WARN", $0, $1) }
            }
            player.leave = { close() }
            player.renewed = { [weak player] order, heard, last in guard let player else { return nil }; return await titleOf(player)?.renewed(order, heard, last: last) }
            if let run { follow(run) } else {
                player.next = title.next
                player.goOn = { [title] in title.goOn() }
                title.refused = { _ in close() }
                title.begin = { [player, title] order in
                    Task {
                        await player.take(order)
                        player.next = title.next
                    }
                }
            }
            // An earlier start of this task has connected it already.
            if port == nil, !finished {
                port = LivePort(session.live, player, title: { [player] in titleOf(player) }, texts, seen: { show() }, take: { change(to: $0) })
                port?.attach()
                seat = PartySeat(session.room, player) { [player] in titleOf(player)?.titles(of: player.order) ?? [] }
                seat?.soundIsOverTheAir = { SoundRoute.isOverTheAir }
                SoundRoute.note("open", session.client.journal)
                seat?.attach()
                system = NowPlaying(player, session.client, session.pictures)
            }
            await player.start()
        }
        .task(id: [seat?.cut?.description, String(cutIsFree)]) { await seat?.offerCut(seat?.cut, free: cutIsFree) }
        .onChange(of: seat?.party == nil) { _, alone in if alone, panel == .party { panel = nil } }
        .onChange(of: (player.wants || seat?.keepsAwake == true) && player.trouble == nil, initial: true) { _, watched in UIApplication.shared.isIdleTimerDisabled = watched }
        .onChange(of: [player.heading, String(player.playing), String(player.speed), String(player.duration), String(player.wishes)], initial: true) { _, _ in system?.tell() }
        .task { while (try? await Task.sleep(for: .seconds(5))) != nil { system?.tell() } }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.didEnterBackgroundNotification)) { _ in park() }
        .onReceive(NotificationCenter.default.publisher(for: AVAudioSession.routeChangeNotification).receive(on: DispatchQueue.main)) { SoundRoute.note(SoundRoute.reason($0), session.client.journal) }
        .onReceive(NotificationCenter.default.publisher(for: UIApplication.willEnterForegroundNotification)) { _ in
            Task { await player.wake() }
            show()
        }
        .onAppear { session.isPlaying = true }
        .onDisappear { session.isPlaying = false; UIApplication.shared.isIdleTimerDisabled = false; finish() }
        .onPlayPauseCommand {
            player.toggle()
            if !player.isMeantToPlay { show() }
        }
        .onBack { back() }
        .task(id: HideClock(touched: touched, running: controls ? player.playing : true, asking: asking, panel: panel?.id)) {
            guard controls || strip, !asking, panel == nil else { return }
            if controls, !player.playing { return }
            do { try await Task.sleep(for: .seconds(controls ? 5 : 2)) } catch { return }
            if !controls {
                while !Task.isCancelled, strip, player.isMoving {
                    do { try await Task.sleep(for: .milliseconds(200)) } catch { return }
                }
            }
            guard !Task.isCancelled, panel == nil, !asking, (controls ? player.playing : strip) else { return }
            hide()
        }
        .onChange(of: player.isMeantToPlay) { _, _ in touched += 1 }
        .onChange(of: player.trouble) { _, now in
            if now != nil {
                panel = nil
                Task { focus = .retry }
            } else if !asking {
                Task { focus = controls ? .play : .picture }
            }
        }
        .onChange(of: asking) { _, now in if !now { Task { focus = controls ? .play : .picture } } }
        .onChange(of: player.slept) { _, now in if now { show() } }
        .onChange(of: fills) { _, now in session.client.device[.pictureFill] = now ? "1" : nil }
        .onChange(of: zoom) { _, now in session.client.device[.pictureZoom] = String(now) }
        .onChange(of: focus) { _, _ in touched += 1 }
        .over($panel, clear: true, closed: { touched += 1 }) { which in panels(which).environment(session) }
    }

    /// Films played at random follow one another without a page of their own.
    private func follow(_ run: Shuffle) {
        player.next = run.next
        player.goOn = {
            Task {
                guard let order = await run.goOn(), let made = run.title else { return close() }
                title = made
                await player.take(order)
                player.next = run.next
            }
        }
    }

    /// The page of what plays now; films played at random each bring their own.
    private func titleOf(_ player: PlayerModel) -> TitleModel? { run.map(\.title) ?? title }

    /// The system lets an app in the background finish only what it asked time for.
    private func park() {
        let app = UIApplication.shared
        var pass = UIBackgroundTaskIdentifier.invalid
        pass = app.beginBackgroundTask { app.endBackgroundTask(pass) }
        Task { [player] in
            await player.park()
            app.endBackgroundTask(pass)
        }
    }

    private var asking: Bool { player.offersNext || player.asksStillWatching }
    private var hasSources: Bool { title.everySource.filter(\.plays).count > 1 }
    /// Another version is offered in place of the skip while the lengths differ.
    private var offersOther: Bool { seat?.offersCut == true && hasSources }
    private var corner: String? {
        if offersOther { return texts("player_choose_other_source") }
        if let skip = player.skip { return skip.label }
        return player.offersSound ? texts("player_understand_sound") : nil
    }
    private var cutIsFree: Bool { seat?.says(texts) == nil && session.room.notice == nil && panel != .party }

    private func show() {
        (controls, strip) = (true, false)
        touched += 1
    }

    private func hide() {
        (controls, strip) = (false, false)
        focus = .picture
    }

    private func back() {
        if player.trouble != nil { close() } else if asking { player.declineNext() } else if controls { hide() } else { close() }
    }

    private func close() {
        title.cancelPlay()
        seat?.closing()
        finish()
        dismiss()
    }

    /// Whoever opened the player waits for this before reading where the film stopped.
    private func finish() {
        guard !finished else { return }
        finished = true
        port?.detach()
        port = nil
        system?.end()
        system = nil
        engine.prepares = nil
        Display.rest()
        session.closing = Task { [player] in await player.close() }
        seat?.detach()
    }

    private func press(_ press: RemotePress) {
        player.touched()
        switch press {
        case .left(let step): seek(-step)
        case .right(let step): seek(step)
        case .up, .down: show()
        case .click:
            if offersOther { panel = .sources }
            else if player.skip != nil { player.takeSkip() }
            else if player.offersSound { player.tell(understood: true) }
            else { show() }
        }
    }

    private func seek(_ step: Double) {
        player.step(by: step)
        if !controls { strip = true }
        touched += 1
    }

    /// The same film from another source.
    private func change(to source: Source) {
        guard source.id != player.order.source.id, let title = titleOf(player), let order = title.order(source, from: player.position) else { return }
        Task { if await player.change(to: order) { title.took(player.order.source) } }
    }

    // Controls

    private var osd: some View {
        VStack(spacing: 0) {
            HStack(alignment: .top) {
                VStack(alignment: .leading, spacing: 4.dp) {
                    Text(player.pathLine).type(10, .bold, .accent, tracking: 1.8)
                    Text(player.heading).type(22, .heavy)
                    HStack(spacing: 6.dp) {
                        ForEach(player.badges, id: \.self) { Text($0).type(9, .bold).padding(.horizontal, 8.dp).padding(.vertical, 3.dp).background(.white.opacity(0.14), in: Capsule()) }
                    }
                }
                Spacer()
                TimelineView(.everyMinute) { _ in
                    VStack(alignment: .trailing) {
                        Text(Date(), format: .dateTime.hour().minute()).type(20, .bold)
                        if player.duration > player.onScreen { Text(texts("player_ends_at", Date().addingTimeInterval((player.duration - player.onScreen) / player.speed).formatted(date: .omitted, time: .shortened))).type(12, .regular, .muted) }
                        if let line = player.sleepLine { Text(line).type(12, .regular, .accent) }
                    }
                }
            }
            .padding(.horizontal, Look.sideEdge).padding(.vertical, Look.topEdge).background(LinearGradient(colors: [.black.opacity(0.8), .clear], startPoint: .top, endPoint: .bottom))
            Spacer()
            VStack(alignment: .leading, spacing: 12.dp) {
                if let chapter = player.chapter { Text(chapter).type(11, .regular, .muted) }
                HStack(spacing: 12.dp) {
                    Text(Labels.clock(player.onScreen, long: player.duration >= 3600)).type(11).monospacedDigit()
                    Timeline(player: player, focused: focus == .timeline)
                        .overlay { RemoteCatcher(vertical: false) { if case .left(let step) = $0 { seek(-step) } else if case .right(let step) = $0 { seek(step) } else if $0 == .click { player.toggle() } }.focused($focus, equals: .timeline) }
                    Text(Labels.clock(player.duration)).type(11).monospacedDigit()
                }
                HStack(spacing: 14.dp) {
                    round(.back, "10", texts("tv_back10"), mark: SeekMark(forward: false)) { seek(-10) }
                    Button { player.toggle(); touched += 1 } label: { Image(systemName: player.isMeantToPlay ? "pause.fill" : "play.fill") }
                        .drawn { label, focused in
                            label.font(.system(size: 17.dp, weight: .bold)).foregroundStyle(.white).frame(width: 46.dp, height: 46.dp).background(Look.accent, in: Circle())
                                .overlay { if focused { Circle().fill(.white.opacity(0.12)); Circle().strokeBorder(.white, lineWidth: 4) } }
                        }
                        .focused($focus, equals: .play).accessibilityLabel(texts(player.isMeantToPlay ? "tv_pause" : "tv_play"))
                    round(.forward, "10", texts("tv_forward10"), mark: SeekMark(forward: true)) { seek(10) }
                    round(.tracks, player.soundLanguage.isEmpty ? "CC" : player.soundLanguage, texts("tv_tracks_title")) { panel = .tracks }
                    if hasSources { round(.sources, texts("sources_heading"), texts("sources_heading"), mark: SourcesMark()) { panel = .sources } }
                    round(.quality, player.isOnline ? texts("player_quality") : player.label(player.quality), texts("player_quality")) { panel = .quality }
                    if player.chapters.count >= 2 { round(.chapters, "☰", texts("player_chapters")) { panel = .chapters } }
                    if player.next != nil { round(.next, "»", texts("player_next_episode")) { player.takeNext() } }
                    // It stays while everybody goes on to the next title, or it would lose the focus.
                    if let seat, session.room.seated || seat.isOffered && player.descriptor.isObject {
                        let count = session.room.seated ? session.room.view?.members.count ?? 0 : 0
                        round(.party, count > 1 ? String(count) : texts("party_action"), texts("party_title"), mark: PeopleMark()) {
                            if seat.party != nil { panel = .party } else if !session.room.seated { Task { if await seat.start() { panel = .party } } }
                        }
                    }
                    if let skip = player.skip { round(.skip, skip.label, skip.label) { player.takeSkip(); focus = .play; touched += 1 } }
                    else if player.offersSound, panel == nil {
                        round(.understand, texts("player_understand_sound"), texts("player_understand_sound")) {
                            player.tell(understood: true)
                        }
                    }
                    round(.facts, "i", texts("diag_title")) { panel = .facts }
                }
                .focusSection()
                // A press that moves nothing keeps the controls too. Around the seek bar as well, this would take its arrows.
                .onMoveCommand { _ in touched += 1; player.touched() }
            }
            .padding(.horizontal, Look.sideEdge).padding(.vertical, Look.topEdge).background(LinearGradient(colors: [.clear, .black.opacity(0.82)], startPoint: .top, endPoint: .bottom))
        }
        // Only what is on screen can take the focus.
        .defaultFocus($focus, .play, priority: .userInitiated).onAppear { Task { focus = .play } }
    }

    private func round(_ which: Control, _ text: String, _ name: String, mark: (some View)? = Optional<EmptyView>.none, act: @escaping () -> Void) -> some View {
        Button(action: act) { HStack(spacing: 7.dp) { mark; Text(text) } }
            .drawn { label, focused in
                label.type(12, .bold).padding(.horizontal, 16.dp).padding(.vertical, 9.dp).background(focused ? Tone.panel2.color : .white.opacity(0.14), in: Capsule())
                    .overlay { if focused { Capsule().strokeBorder(Tone.accent2.color, lineWidth: 3) } }
            }
            .focused($focus, equals: which).accessibilityLabel(name)
    }

    private var seekStrip: some View {
        HStack(spacing: 12.dp) {
            Text(Labels.clock(player.onScreen, long: player.duration >= 3600)).type(13, .bold).monospacedDigit()
            ProgressLine(share: player.duration > 0 ? player.onScreen / player.duration : 0, height: 4)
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
                change(to: source)
            }
        case .chapters:
            SidePanel(title: texts("player_chapters")) {
                PanelList(start: player.chapterIndex ?? 0) { focus in
                    ForEach(Array(player.chapters.enumerated()), id: \.offset) { index, one in
                        PanelOption("\(one.name) · \(Labels.clock(one.start))", selected: index == player.chapterIndex) { player.seek(one.start); panel = nil }.focused(focus, equals: index)
                    }
                }
            }
        case .party: if let seat { PartyPanel(seat: seat) }
        case .quality: QualityPanel(player: player, together: seat?.party != nil, fills: $fills, zoom: $zoom) { panel = nil }
        case .facts:
            SidePanel(title: texts("diag_title")) {
                TimelineView(.periodic(from: .now, by: 1)) { _ in
                    VStack(alignment: .leading, spacing: 0) {
                    ForEach(player.facts + (files?.facts ?? engine.facts) + device) { one in
                        HStack(alignment: .firstTextBaseline) {
                            Text(texts("tv_diag_" + one.id)).type(12, .semibold, .muted)
                            Spacer()
                            Text(one.value).type(12, .semibold, one.good ? .green : .text).multilineTextAlignment(.trailing)
                        }.padding(.horizontal, 12.dp).padding(.vertical, 5.dp)
                    }
                    if player.isConverted { Text(texts("tv_diag_converted")).type(11.5, .regular, .muted, line: 16).padding(.horizontal, 12.dp).padding(.top, 5.dp) }
                    }
                }.focusable()
            }
        }
    }

    private var device: [PlayerModel.Fact] {
        let ago = Int(player.silence)
        return [.init(id: "session", value: ago < 1 ? texts("diag_just_now") : texts("tv_diag_ping", ago)), .init(id: "device", value: "Apple TV · tvOS \(UIDevice.current.systemVersion)")]
    }

    private func words(_ trouble: PlayerModel.Trouble) -> String {
        switch trouble {
        case .stopped: "player_source_stopped_early"
        case .network: "tv_err_unreachable"
        case .gone: "tv_player_source_not_found"
        case .online(let key): Online.words(key)
        default: "tv_player_error"
        }
    }

    private func failed(_ trouble: PlayerModel.Trouble) -> some View {
        ZStack {
            Color.black.opacity(0.75)
            VStack(spacing: 12.dp) {
                Text("!").type(20, .heavy, .red).frame(width: 40.dp, height: 40.dp).background(Tone.red.color.opacity(0.14), in: RoundedRectangle(cornerRadius: 10.dp))
                Text(texts(words(trouble))).type(12, .regular, .muted)
                HStack(spacing: 10.dp) {
                    FocusButton(texts("tv_try_again"), .primary) { Task { await player.retry() }; show() }.focused($focus, equals: .retry)
                    if player.canGoBack, let source = player.previous { FocusButton(texts("tv_back_to_source")) { change(to: source); show() } }
                    FocusButton(texts("tv_back")) { close() }
                }
            }.padding(.horizontal, 32.dp).padding(.vertical, 24.dp).background(Tone.panel.color, in: RoundedRectangle(cornerRadius: 12.dp))
        }.onAppear {
            Task { focus = .retry }
        }
    }
}

/// The film itself.
private struct Picture: UIViewRepresentable {
    let player: AVPlayer
    let fills: Bool
    final class Screen: UIView {
        override static var layerClass: AnyClass { AVPlayerLayer.self }
        override var canBecomeFocused: Bool { false }
    }
    func makeUIView(context: Context) -> Screen {
        let screen = Screen()
        (screen.layer as? AVPlayerLayer)?.player = player
        return screen
    }
    func updateUIView(_ screen: Screen, context: Context) { (screen.layer as? AVPlayerLayer)?.videoGravity = fills ? .resizeAspectFill : .resizeAspect }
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

        override func pressesBegan(_ presses: Set<UIPress>, with event: UIPressesEvent?) {
            guard let type = presses.first?.type else { return super.pressesBegan(presses, with: event) }
            switch type {
            case .leftArrow, .rightArrow:
                send(type, 10)
                held?.timer.invalidate()
                let since = Date()
                held = (type, since, .scheduledTimer(withTimeInterval: HeldArrow.every, repeats: true) { [weak self] _ in
                    let passed = Date().timeIntervalSince(since)
                    MainActor.assumeIsolated { if passed >= HeldArrow.pause, let self { self.send(type, HeldArrow.step(after: passed)) } }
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
            let share = player.duration > 0 ? min(1, max(0, player.onScreen / player.duration)) : 0, height = focused ? 6.dp : 4.dp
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

struct SubtitleLines: View {
    let text: String
    let lifted: Bool
    let look: SubtitleLook

    var body: some View {
        let color = Color(red: Double(look.color >> 16 & 255) / 255, green: Double(look.color >> 8 & 255) / 255, blue: Double(look.color & 255) / 255), back = Color.black.opacity(look.backgroundOpacity)
        let outline = look.edge == .outline ? Color.black : .clear
        Text(line(back)).font(.system(size: 48 * look.size, weight: .semibold)).foregroundStyle(color.opacity(look.textOpacity)).multilineTextAlignment(.center).lineSpacing(6)
            .shadow(color: look.edge == .shadow ? .black : .clear, radius: 1, x: 3, y: 3).shadow(color: look.edge == .shadow ? .black.opacity(0.8) : .clear, radius: 6)
            .shadow(color: outline, radius: 1, x: 2, y: 2).shadow(color: outline, radius: 1, x: -2, y: -2)
            .padding(.horizontal, look.background == .box ? 48 * look.size * 0.45 : 0).padding(.vertical, look.background == .box ? 48 * look.size * 0.15 : 0)
            .background(look.background == .box ? back : .clear, in: RoundedRectangle(cornerRadius: 4.dp))
            .padding(.horizontal, Look.sideEdge).padding(.bottom, (lifted ? 132.dp : 24.dp) + 1080 * look.lift).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottom)
    }

    private func line(_ back: Color) -> AttributedString {
        var said = AttributedString(text)
        if look.background == .line { said.backgroundColor = back }
        return said
    }
}

/// Rows of a panel that opens with the focus on `start`.
struct PanelList<Place: Hashable, Inside: View>: View {
    let start: Place
    var gap = 4.0
    @ViewBuilder let inside: (FocusState<Place?>.Binding) -> Inside
    @FocusState private var focus: Place?

    var body: some View {
        ScrollViewReader { reader in
            ScrollView(.vertical) { VStack(alignment: .leading, spacing: gap.dp) { inside($focus) }.padding(.bottom, 40.dp) }
                .scrollIndicators(.hidden).scrollClipDisabled().cutAbove()
                .onAppear {
                    reader.scrollTo(start, anchor: .center)
                    Task { focus = start }
                }
        }
    }
}

private extension PlayerModel {
    /// The answer is about the sound that played when the button was pressed.
    func tell(understood: Bool) {
        let mark = soundMark
        Task { await sayUnderstood(understood, about: mark) }
    }
}

private struct TracksPanel: View {
    enum Place: Hashable { case track(PlayerModel.Track.Kind), understand, more, timing, delay }
    let player: PlayerModel
    @Environment(Session.self) private var session
    @State private var all = false

    var body: some View {
        let texts = session.texts, short = player.shortSubtitles, shown = all ? player.subtitles : short.tracks
        SidePanel(title: texts("tv_tracks_title")) {
            PanelList(start: Place.track(player.sounds.isEmpty ? player.subtitle : .sound(player.sound)), gap: 8) { focus in
                Text(texts("tv_audio_section")).type(12, .bold, .muted)
                ForEach(player.sounds) { option($0, $0.id == .sound(player.sound), focus) }
                if player.sounds.isEmpty { Text("—").type(13, .regular, .muted) }
                if player.canUnderstandSound {
                    PanelOption(
                        texts("player_understand_sound"),
                        under: "\(texts(player.understandsSound ? "tv_on" : "tv_off")) · \(texts("player_understand_sound_note"))",
                        selected: player.understandsSound,
                    ) { player.tell(understood: !player.understandsSound) }
                        .focused(focus, equals: .understand)
                }
                Text(texts("player_subtitles")).type(12, .bold, .muted).padding(.top, 6.dp)
                ForEach(shown) { one in
                    option(one, one.id == player.subtitle, focus)
                    if player.subtitleFailed, one.id == player.subtitle { Text(texts("player_subtitle_load_failed")).type(13, .semibold, .red).padding(.horizontal, 12.dp) }
                }
                if short.more, !all {
                    PanelOption(texts("player_subtitles_more_languages")) {
                        let first = player.subtitles.first { one in !short.tracks.contains { $0.id == one.id } }
                        all = true
                        if let first { Task { focus.wrappedValue = .track(first.id) } }
                    }.focused(focus, equals: .more)
                }
                if let line = player.timingLine {
                    if case .shifted = player.timing {
                        PanelOption(line, under: texts("player_subtitle_sync_undo")) { focus.wrappedValue = .delay; player.undoTiming() }.focused(focus, equals: .timing)
                    } else { Text(line).type(13, .semibold, .muted).padding(.horizontal, 12.dp) }
                }
                if player.canDelay {
                    StepOption(texts("player_subtitle_delay"), value: player.delayLabel) { player.step(delay: $0) }.focused(focus, equals: .delay)
                } else {
                    VStack(alignment: .leading, spacing: 2.dp) { Text(texts("player_subtitle_delay")).type(13, .semibold, .muted); Text(texts("tv_delay_embedded")).type(12, .regular, .muted) }.padding(.horizontal, 12.dp).padding(.vertical, 10.dp)
                }
            }
        }
    }

    private func option(_ one: PlayerModel.Track, _ selected: Bool, _ focus: FocusState<Place?>.Binding) -> some View {
        PanelOption(one.label, selected: selected) { Task { await player.choose(one.id) } }.focused(focus, equals: .track(one.id)).id(Place.track(one.id))
    }
}

/// A row whose value Left and Right change.
private struct StepOption: View {
    let text: String
    let value: String
    var selected = false
    let step: (Int) -> Void
    var press: (() -> Void)?

    init(_ text: String, value: String, selected: Bool = false, press: (() -> Void)? = nil, step: @escaping (Int) -> Void) { (self.text, self.value, self.selected, self.press, self.step) = (text, value, selected, press, step) }

    var body: some View {
        PanelOption(text, under: value, selected: selected) { press?() }
            .onMoveCommand { if $0 == .left { step(-1) } else if $0 == .right { step(1) } }
    }
}

private struct QualityPanel: View {
    enum Place: Hashable { case speed, fill, zoom, sleep, quality(PlayerModel.Quality) }
    let player: PlayerModel
    /// Everybody plays by one clock, so there is no speed and no timer of one's own.
    let together: Bool
    @Binding var fills: Bool
    @Binding var zoom: Int
    let done: () -> Void
    @Environment(Session.self) private var session

    var body: some View {
        let texts = session.texts, zoomed = (Double(zoom) / 100).formatted(.percent.locale(texts.locale))
        SidePanel(title: texts("player_quality")) {
            PanelList(start: !player.isOnline ? .quality(player.quality) : together ? .fill : Place.speed) { focus in
                if !together {
                    StepOption(texts("player_speed"), value: player.speedLabel, press: { player.speed == PlayerModel.speeds.last ? player.setSpeed(PlayerModel.speeds[0]) : player.step(speed: 1) }) { player.step(speed: $0) }
                        .focused(focus, equals: .speed)
                }
                PanelOption(texts("player_fill_screen"), under: "\(texts(fills ? "tv_on" : "tv_off")) · \(texts("tv_fill_screen_note"))", selected: fills) { fills.toggle() }.focused(focus, equals: .fill)
                StepOption(texts("player_zoom"), value: "\(zoom == 100 ? texts("player_zoom_off") : zoomed) · \(texts("player_zoom_note"))", selected: zoom > 100, press: { zoom = zoom == 150 ? 100 : zoom + 5 }) { zoom = min(150, max(100, zoom + 5 * $0)) }
                    .focused(focus, equals: .zoom)
                if !together {
                    StepOption(texts("player_sleep"), value: "\(player.sleepLine ?? texts("player_sleep_off")) · \(texts("player_sleep_note"))", selected: player.sleep != .off, press: { player.cycleSleep() }) { player.step(sleep: $0) }
                        .focused(focus, equals: .sleep)
                }
                if !player.isOnline {
                    row(.original, focus)
                    ForEach(PlayerModel.heights, id: \.self) { row(.height($0), focus, under: $0 > player.qualityLimit ?? 9999 ? texts("player_quality_above_limit") : "") }
                    row(.forced, focus)
                    Text(texts("tv_force_conversion_note")).type(10.5, .regular, .muted, line: 15).padding(.horizontal, 12.dp)
                }
            }
        }
    }

    private func row(_ one: PlayerModel.Quality, _ focus: FocusState<Place?>.Binding, under: String = "") -> some View {
        PanelOption(player.label(one), under: under, selected: one == player.quality) { done(); Task { await player.choose(one) } }.focused(focus, equals: .quality(one)).id(Place.quality(one))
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
    /// In a party the next one starts by itself only for the host.
    let counts: Bool
    /// Told whether it started by itself.
    let play: (Bool) -> Void
    @State private var seconds = 5
    @FocusState private var focused: Bool

    var body: some View {
        Button { play(false) } label: { Color.clear }
            .drawn { _, _ in
                PromptCard {
                    Text(texts("player_up_next")).type(10, .bold, .accent, tracking: 1.8)
                    Text(next.line).type(18, .heavy).lineLimit(2)
                    if let rating { Text("★ " + Extras.score(rating, texts)).type(14, .bold, .muted) }
                    if counts { Text(texts("player_up_next_countdown", seconds)).type(12, .regular, .muted) }
                    Text(texts("player_play_now")).type(13, .bold)
                }
            }
            .focused($focused).onAppear { focused = true }
            .task(id: counts) {
                guard counts else { return }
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
            if let next { Text(texts("player_up_next") + " " + next.line).type(12, .bold, .accent) }
            HStack(spacing: 10.dp) {
                FocusButton(texts("player_still_watching_continue"), .primary, act: goOn).focused($focused)
                FocusButton(texts("player_still_watching_stop"), act: stop)
            }.padding(.top, 4.dp)
        }.onAppear { focused = true }
    }
}

/// The open circle beside the ten seconds, open to the side the film moves to.
private struct SeekMark: View {
    let forward: Bool
    var body: some View {
        Circle().trim(from: 0, to: 240.0 / 360).stroke(.white, style: StrokeStyle(lineWidth: 2.dp, lineCap: .round))
            .rotationEffect(.degrees(forward ? 120 : 60)).frame(width: 20.dp, height: 20.dp)
    }
}

/// A list whose top row is the one playing.
private struct SourcesMark: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 2.5.dp) {
            ForEach([0.62, 0.85, 1], id: \.self) { share in Capsule().fill(.white.opacity(share < 0.7 ? 1 : 0.55)).frame(width: (18 * share).dp, height: 3.dp) }
        }.frame(width: 18.dp, height: 18.dp, alignment: .topLeading)
    }
}
