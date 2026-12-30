import OfflineCore
import SwiftUI
import UIKit

/// The one page of a title, wherever it came from.
struct TitlePage: View {
    @Environment(Session.self) private var session
    @State private var model: TitleModel
    @State private var film: Film?
    /// True until the player is really gone; a panel opened before that would only stand in for it.
    @State private var filming = false
    @State private var opened: Opening?
    @State private var asksForget = false
    @State private var marking: EpisodeInfo?
    @State private var videosOpen = false
    @State private var extraGrid: ExtraGridModel?
    @State private var extraLoading: String?
    @State private var extraReturn: Place?
    @FocusState private var focus: Place?

    @State private var check = SourceCheck()
    @State private var outage = ServerReturn()

    enum Place: Hashable { case play, action(String), season(Int), episode(Episode), extra(Spot) }
    struct Film: Identifiable {
        let id = UUID()
        let order: PlayOrder
    }

    @Environment(\.scenePhase) private var scene
    @State private var left = false

    init(_ session: Session, _ way: Way, card: Card?, autoplay: Bool = false, asked: Asked? = nil) {
        _model = State(initialValue: TitleModel(session.client, way, card: card, account: session.account, preferences: session.preferences, session.texts, autoplay: autoplay, asked: asked))
    }

    private var texts: Texts { session.texts }

    var body: some View {
        ZStack {
            background
            switch model.phase {
            case .loading: Spinner()
            case .failed(let why): Note(text: why, button: texts("common_retry")) { Task { await model.load() } }
            case .ready: page
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity).ignoresSafeArea().appBackground()
        .task {
            listen()
            if model.phase != .ready { await model.load() }
        }
        .task(id: model.away && !filming) {
            // Reading again ends this waiting, so it is not a part of it.
            while model.away, !filming, await session.serverReturns(outage) { await Task { await model.again() }.value }
        }
        .onChange(of: model.isWhole) { _, whole in if whole { outage.read() } }
        .task(id: model.current?.id) { await check.look(model.current.flatMap { $0.plays ? $0 : nil }, session.client) }
        .onChange(of: model.extrasLoaded, initial: true) { _, loaded in
            videosOpen = loaded && model.extras.hasOpenableVideo { UIApplication.shared.canOpenURL($0) }
        }
        .onChange(of: model.phase) { _, now in
            if now == .ready { focus = .play }
            if case .failed = now, model.asked != nil { session.live.choosing(possible: false) }
        }
        .onChange(of: model.name + model.episodeLine) { if let play = model.asked?.play { session.live.describe(play, [model.name, model.episodeLine].filter { !$0.isEmpty }.joined(separator: " · "), poster: model.poster) } }
        .onChange(of: focus) { before, now in
            guard case .extra(let spot) = now, spot.card == "load",
                  model.extraRows.rows.contains(where: { $0.id == spot.row && $0.phase == .waiting }) else { return }
            extraReturn = before
            extraLoading = spot.row
            Task { await model.extraRows.load(spot.row) }
        }
        .onChange(of: model.extraRows.visibleRows) { _, rows in handOn(rows) }
        .panel(Binding { model.panelOpen && !filming } set: { model.panelOpen = $0 }) { SourcesPanel(model: model).environment(session) }
        .panel($asksForget) { forgetPanel }
        .panel(Binding { model.choices != nil } set: { if !$0 { model.choices = nil } }) { if let choices = model.choices { ChoicePanel(model: choices) { model.choices = nil } } }
        .over($marking, clear: true) { MarksPanel(model: model, episode: $0).environment(session) }
        .over($film, closed: { filming = false; listen(); let back = model.returned(after: session.closing); Task { await back.value; session.changes += 1 } }) { PlayerPage(session, model, $0.order) }
        .over($opened, closed: { Task { await model.refresh() } }) { PageOf($0).environment(session) }
        .over($extraGrid) { ExtraGridPage(model: $0).environment(session) }
        .onPlayPauseCommand {
            // The episode in focus is the one the person means.
            if case .episode(let at) = focus { model.pick(at) }
            model.start()
        }
        .onChange(of: scene) { _, now in
            if now == .background { left = true } else if now == .active, left { left = false; if !filming { model.returned() } }
        }
        .onBack(perform: model.play == .waiting ? { model.cancelPlay(); if model.asked != nil { session.live.choosing() } } : nil)
    }

    /// The player takes the starts over while it is open, to play them in itself.
    private func listen() {
        model.begin = { (filming, film) = (true, Film(order: session.live.dress($0, for: model.asked?.play))) }
        model.refused = { if model.asked != nil { session.live.choosing(possible: $0) } }
    }

    private var background: some View {
        Artwork(path: model.backdrop, side: 1920)
            .overlay { LinearGradient(colors: [Tone.bg.color, Tone.bg.color.opacity(0.8), .clear], startPoint: .leading, endPoint: .trailing) }
            .overlay { LinearGradient(colors: [.clear, Tone.bg.color.opacity(0.7), Tone.bg.color], startPoint: .top, endPoint: .bottom) }
            .ignoresSafeArea()
    }

    private var page: some View {
        ScrollViewReader { scroll in
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 9.dp) {
                    VStack(alignment: .leading, spacing: 9.dp) { facts; actions; chosen }.padding(.horizontal, 60.dp)
                    if model.isSeries, !model.series.isEmpty { SeriesRows(model: model, focus: $focus) { marking = $0 }.padding(.top, 6.dp) }
                    extras.frame(maxWidth: .infinity, alignment: .leading)
                        .background {
                            // Names and grey roles stay legible over a bright picture, down to the end of the screen.
                            if hasExtras {
                                VStack(spacing: 0) {
                                    LinearGradient(colors: [.clear, Tone.bg.color.opacity(0.92)], startPoint: .top, endPoint: .bottom).frame(height: 24.dp)
                                    Tone.bg.color.opacity(0.92)
                                }.padding(.bottom, -1080)
                            }
                        }
                }
                .padding(.top, 27.dp).padding(.bottom, 60.dp).frame(maxWidth: .infinity, alignment: .leading).id("top")
            }
            .scrollIndicators(.hidden)
            .onChange(of: focus) { before, now in
                switch now {
                case .extra(let spot):
                    if case .extra(let last) = before, last.row == spot.row { return }
                    // The name of the row stays on screen above its cards.
                    withAnimation(.easeInOut(duration: 0.28)) { scroll.scrollTo("row " + spot.row, anchor: UnitPoint(x: 0, y: 0.25)) }
                case .play, .action: withAnimation(.easeInOut(duration: 0.28)) { scroll.scrollTo("top", anchor: .top) }
                default: break
                }
            }
        }
    }

    // What the title is

    private var eyebrow: String {
        let addon = model.meta["addonName"].text ?? ""
        guard model.inCatalogue, !addon.isEmpty else { return model.inCatalogue ? texts(model.isSeries ? "catalog_type_series" : "catalog_type_movie") : texts("tv_detail_eyebrow_library") }
        return texts(model.isSeries ? "tv_detail_eyebrow_series" : "tv_detail_eyebrow_movie", addon)
    }

    @ViewBuilder private var facts: some View {
        Text(eyebrow.uppercased()).type(10, .bold, .accent, tracking: 1.8)
        Text(model.name).type(42, .heavy, tracking: -1.2).lineLimit(2).minimumScaleFactor(0.7).frame(maxWidth: 760.dp, alignment: .leading)
        let original = model.extras.original(model.name, texts), line = model.facts
        if !original.isEmpty { Text(original).type(10.5, .regular, .muted) }
        if !line.isEmpty { Text(line).type(11.5, .medium, .muted) }
        if !model.pills.isEmpty { HStack(spacing: 6.dp) { ForEach(model.pills, id: \.self) { ScorePill(pill: $0) } } }
        if model.isSeries, !model.extras.announced(texts).isEmpty {
            TimelineView(.periodic(from: .now, by: 60)) { time in
                let announced = model.extras.announced(texts, now: time.date)
                if !announced.isEmpty { Text(announced).type(10.5, .semibold).padding(.horizontal, 10.dp).padding(.vertical, 5.dp).background(Tone.panel2.color, in: Capsule()) }
            }
        }
        if !model.episodeLine.isEmpty { Text(model.episodeLine).type(11.5, .medium, .muted) }
        if let about = model.meta["description"].text { Text(about).type(12.5, .regular, .text, line: 18).opacity(0.82).lineLimit(3).frame(maxWidth: 700.dp, alignment: .leading) }
        if let at = model.resume, at.duration <= 0 { Text(Labels.clock(at.position)).type(10, .regular, .muted) }
        if let at = model.resume, at.duration > 0 {
            VStack(alignment: .leading, spacing: 5.dp) {
                ProgressLine(share: at.position / at.duration, height: 5).frame(width: 140.dp)
                Text(texts("tv_detail_watched", Int((min(1, at.position / at.duration) * 100).rounded()))).type(10, .regular, .muted)
            }
        }
    }

    // What can be done

    private var playWords: String {
        if model.play == .waiting { return texts("tv_play_when_ready") }
        if model.asking, model.sources.isEmpty { return texts("tv_finding_sources") }
        return texts(model.resume == nil ? "player_play" : "tv_resume")
    }

    private var actions: some View {
        Wrap(gap: icons > 7 ? 6.dp : 12.dp, line: 6.dp) {
            FocusButton(playWords, .primary, busy: model.play == .waiting || model.asking && model.sources.isEmpty, height: 44) { model.play == .waiting ? model.cancelPlay() : model.start() }.focused($focus, equals: .play)
            FocusButton(model.sourcesFailed && model.sources.isEmpty ? texts("sources_heading") : texts("tv_sources_count", model.sources.count), busy: model.asking, height: 44) { model.cancelPlay(); model.panelOpen = true }
                .focused($focus, equals: .action("sources"))
            if model.canStartOver { action("over", .replay, texts("detail_action_from_start"), texts("tv_start_over")) { model.start(beginning: true) } }
            if model.canSave {
                let words = texts(model.isQueued ? "save_queued" : "save_to_library")
                action("save", model.isQueued ? .check : .download, words, words, enabled: !model.queueBusy) { open(.saving) }
            }
            if model.canStar, let starred = model.starred {
                action("star", nil, texts("detail_action_favorite"), texts(starred ? "favorite_remove" : "favorite_add"), on: starred) { Task { await model.toggleStar() } }
            }
            if model.canList { action("list", .addToList, texts("detail_action_list"), texts("lists_add_to_title", model.name)) { open(.list) } }
            if let status = model.status, status.isOn { action("status", .titleStatus, status.short, status.label) { open(.status) } }
            if model.canFollow {
                let words = texts(model.isFollowed ? "follow_following" : "follow_follow")
                action("follow", model.isFollowed ? .bellRing : .bell, words, words) { open(.follow) }
            }
            if model.canForget {
                action("unwatched", .eyeOff, texts("detail_action_unwatched"), texts("media_server_unwatch")) { if model.forgetsSilently { Task { await model.forget() } } else { asksForget = true } }
            }
            if model.canFinish { action("watched", .eye, texts("detail_action_watched"), texts("media_server_mark_watched")) { Task { await model.finish(); session.changes += 1 } } }
            if let folder = model.folder { action("folder", .folder, texts("detail_action_folder"), texts("library_show_in_library")) { opened = Opening(way: .folder(folder), card: nil) } }
        }
        .padding(.top, 3.dp).focusSection()
    }

    private var icons: Int {
        [model.canStartOver, model.canSave, model.canStar && model.starred != nil, model.canList, model.status?.isOn == true, model.canFollow, model.canForget, model.canFinish, model.folder != nil].count { $0 }
    }

    private func open(_ panel: TitleModel.Panel) { Task { await model.open(panel) } }

    @MainActor private func handOn(_ rows: [Extras.Row]) {
        guard let id = extraLoading else { return }
        let placeholder = Place.extra(Spot(row: id, card: "load"))
        guard focus == placeholder || focus == nil else {
            extraLoading = nil
            return
        }
        if let row = rows.first(where: { $0.id == id }), row.phase == .ready, let first = row.cards.first {
            extraLoading = nil
            Task { await claim($focus, .extra(Spot(row: id, card: first.id))) }
        } else if !rows.contains(where: { $0.id == id }) {
            extraLoading = nil
            focus = extraReturn ?? .play
        }
    }

    private func action(_ id: String, _ glyph: Glyph?, _ short: String, _ name: String, on: Bool = false, enabled: Bool = true, act: @escaping () -> Void) -> some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(spacing: 5.dp) {
                    Group {
                        if let glyph { Icon(glyph, 18) } else { Text(on ? "★" : "☆").font(.system(size: 15.dp, weight: .bold)) }
                    }
                        .foregroundStyle(focused ? .white : Tone.text.color).frame(width: 44.dp, height: 44.dp)
                        .background { ButtonBack(focused: focused, primary: false) }.scaleEffect(focused ? 1.06 : 1).glow(focused)
                    Text(short).type(11, focused ? .semibold : .regular, focused ? .text : .muted, line: 16).lineLimit(1).fixedSize().padding(.bottom, 3.dp)
                }.frame(minWidth: 64.dp)
            }
            .focused($focus, equals: .action(id)).accessibilityLabel(name).disabled(!enabled)
    }

    @ViewBuilder private var chosen: some View {
        if let current = model.current { TechFacts(rows: current.tech(texts, tracks: check.tracks, checking: check.checking, preferred: session.preferences.raw["audioLanguage"].text)) }
        if let notice = model.notice { Text(notice).type(11, .regular, model.isGood ? .green : .red) }
    }

    private var forgetPanel: some View {
        SidePanel(title: texts("tv_forget_title")) {
            PanelOption(texts("common_cancel")) { asksForget = false }
            PanelOption(texts("tv_forget_remove")) {
                asksForget = false
                Task { await model.forget(); session.changes += 1 }
            }
        }
    }

    // People and other titles

    @ViewBuilder private var extras: some View {
        if session.account.seesExtras, !model.extrasLoaded {
            extrasSkeleton
        } else {
            extrasContent
        }
    }

    private var hasExtras: Bool {
        session.account.seesExtras && !model.extrasLoaded || !model.extras.people(texts).isEmpty || videosOpen && !model.extras.videos.isEmpty
            || model.extraRows.filmSeries != nil || !model.extraRows.visibleRows.isEmpty
    }

    @ViewBuilder private var extrasContent: some View {
        VStack(alignment: .leading, spacing: 8.dp) { extraSections }
    }

    @ViewBuilder private var extraSections: some View {
        let people = model.extras.people(texts)
        if !people.isEmpty {
            section("people", texts("detail_people"), hint: texts(people.contains { $0.known != nil } ? "person_hint_tv" : "detail_people_hint_tv"), gap: 16) {
                ForEach(people) { one in PersonCard(person: one) { opened = Opening(person: one, from: model.name) }.focused($focus, equals: .extra(Spot(row: "people", card: one.id))) }
            }
        }
        if videosOpen, !model.extras.videos.isEmpty {
            section("videos", texts("detail_videos"), gap: 16) {
                ForEach(model.extras.videos) { video in
                    VideoCard(video: video, texts: texts) {
                        if let link = video.link { UIApplication.shared.open(link) }
                    }.focused($focus, equals: .extra(Spot(row: "videos", card: video.id)))
                }
            }
        }
        if let series = model.extraRows.filmSeries {
            section("film-series", texts("film_series_title")) {
                ForEach(series.parts) { part in
                    FilmSeriesCard(part: part, texts: texts) {
                        guard let id = part.catalogueId else { return }
                        opened = Opening(way: .title(TitleRef("movie", id), nil, Origin()))
                    }.focused($focus, equals: .extra(Spot(row: "film-series", card: part.id)))
                }
            }
        }
        ForEach(model.extraRows.visibleRows) { row in extraRow(row) }
    }

    @ViewBuilder private func extraRow(_ row: Extras.Row) -> some View {
        let width = RelatedCard.width(row.wide), height = RelatedCard.height(row.wide)
        section(row.id, row.title) {
            if row.phase == .ready {
                ForEach(row.cards) { card in
                    RelatedCard(card: card, wide: row.wide) { go(card) }.focused($focus, equals: .extra(Spot(row: row.id, card: card.id)))
                }
                if row.more != nil {
                    ShowAllCard(related: row.wide, text: texts("detail_row_show_all")) { extraGrid = model.extraRows.open(row) }
                        .focused($focus, equals: .extra(Spot(row: row.id, card: "all")))
                }
            } else {
                Button(action: {}) { Color.clear }
                    .frame(width: width, height: height)
                    .drawn { _, _ in
                        Group {
                            if row.phase == .loading { Spinner(size: 22) } else { Color.clear }
                        }.frame(width: width, height: height)
                    }
                    .focused($focus, equals: .extra(Spot(row: row.id, card: "load")))
            }
        }
    }

    private var extrasSkeleton: some View {
        VStack(alignment: .leading, spacing: 10.dp) {
            Shimmer().frame(width: 132.dp, height: 14.dp)
            HStack(spacing: 16.dp) {
                ForEach(0..<5, id: \.self) { _ in Shimmer(corner: 29).frame(width: 58.dp, height: 58.dp).clipShape(Circle()) }
            }
            Shimmer().frame(width: 116.dp, height: 14.dp)
            HStack(alignment: .top, spacing: 20.dp) {
                ForEach(0..<3, id: \.self) { _ in Shimmer(corner: 10).frame(width: 110.dp, height: 165.dp) }
            }
        }
        .padding(.leading, 60.dp).padding(.top, 6.dp)
    }

    private func go(_ card: Card) { if let way = card.way { opened = Opening(way: way, card: card) } }

    private func section<Cards: View>(_ id: String, _ title: String, hint: String = "", gap: Double = 20, @ViewBuilder cards: @escaping () -> Cards) -> some View {
        VStack(alignment: .leading, spacing: 8.dp) {
            Text(title).type(14, .bold).padding(.leading, 60.dp)
            if !hint.isEmpty { Text(hint).type(9.5, .regular, .muted).padding(.leading, 60.dp) }
            CardRow(edge: 24.dp, gap: gap, inside: cards).cutAtMargins(60.dp).padding(.vertical, 8.dp)
        }.id("row " + id)
    }
}

/// What Play plays, line by line.
private struct TechFacts: View {
    let rows: [TechRow]

    var body: some View {
        VStack(alignment: .leading, spacing: 4.dp) {
            ForEach(rows) { row in
                HStack(spacing: 12.dp) {
                    Text(row.label).type(10, .bold, .muted).lineLimit(1).fixedSize().frame(minWidth: 82.dp, alignment: .leading)
                    HStack(spacing: 7.dp) {
                        if !row.value.isEmpty { Text(row.value).type(10.5).opacity(0.88).lineLimit(2) }
                        ForEach(row.tags, id: \.self) { tag in
                            let tone: Tone = tag.tone == .verified ? .green : tag.tone == .missing ? .gold : .text
                            Text(tag.text).type(8.5, .black, tone).lineLimit(1).fixedSize().padding(.horizontal, 5.dp).padding(.vertical, 2.dp)
                                .background(tag.tone == .neutral ? Tone.panel2.color : tone.color.opacity(0.14), in: RoundedRectangle(cornerRadius: 4.dp))
                        }
                        if !row.note.isEmpty { Text(row.note).type(10, .regular, .muted).italic() }
                    }
                }
            }
        }
        .accessibilityElement(children: .combine)
    }
}

private struct VideoCard: View {
    let video: Extras.Video
    let texts: Texts
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(alignment: .leading, spacing: 0) {
                    CardFrame(focused: focused, grow: 1.06, from: .top) {
                        Artwork(path: video.thumbnail, side: 480) {
                            Tone.panel2.color.overlay {
                                Text(video.name).type(10.5, .bold).multilineTextAlignment(.center).lineLimit(2).padding(8.dp)
                            }
                        }.frame(width: 168.dp, height: 94.5.dp)
                    }
                    Text(video.name).type(10.5, .semibold).lineLimit(1).opacity(focused ? 1 : 0.82).padding(.top, 7.dp)
                    Text(video.kindName(texts)).type(9.5, .regular, .muted).lineLimit(1)
                }.frame(width: 168.dp, alignment: .leading)
            }
            .accessibilityLabel([video.name, video.kindName(texts)].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

private struct FilmSeriesCard: View {
    let part: Extras.FilmSeries.Part
    let texts: Texts
    let act: () -> Void

    @ViewBuilder var body: some View {
        if part.opens {
            Button(action: act) { Color.clear }.drawn { _, focused in card(focused) }
        } else {
            card(false)
        }
    }

    private func card(_ focused: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            CardFrame(focused: focused || part.current, grow: focused ? 1.06 : 1, from: .top, glows: focused) {
                Artwork(path: part.poster, side: 500) { Tone.panel2.color.overlay { Text(part.name).type(11, .bold).multilineTextAlignment(.center).padding(8.dp) } }
                    .overlay(alignment: .bottomLeading) {
                        if part.current {
                            Text(texts("film_series_current")).type(9, .bold, .bg)
                                .padding(.horizontal, 7.dp).padding(.vertical, 3.dp)
                                .background(Tone.accent2.color, in: Capsule()).padding(8.dp)
                        }
                    }
                    .frame(width: 110.dp, height: 165.dp)
            }
            Text(part.name).type(10.5, .semibold).lineLimit(1).opacity(focused ? 1 : 0.82).padding(.top, 12.dp)
            if let year = part.year { Text(year).type(9.5, .regular, .muted).lineLimit(1) }
            Text(part.states.joined(separator: ", ")).type(9.5, .regular, .muted, line: 12).lineLimit(2)
            if part.noID { Text(texts("film_series_no_id")).type(9.5, .regular, .muted, line: 12).lineLimit(4) }
            if part.watched { Text(texts("film_series_watched")).type(9.5, .regular, .green).lineLimit(1) }
        }
        .frame(width: 110.dp, alignment: .leading)
        .accessibilityElement(children: .combine)
    }
}

private struct ExtraGridPage: View {
    let model: ExtraGridModel
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss
    @State private var opened: Opening?
    @FocusState private var focus: GridSpot?

    var body: some View {
        GridPage(title: model.title, grid: model.grid, shape: model.wide ? .wide : .poster, pageKeys: false, focus: $focus) { card in
            if let way = card.way { opened = Opening(way: way, card: card) }
        } buttons: {
            FocusButton(session.texts("tv_back")) { dismiss() }.focused($focus, equals: .button("back"))
        } empty: {
            Text(session.texts("detail_row_empty")).type(12, .regular, .muted).padding(24.dp)
        }
        .onAppear { Task { focus = .waiting } }
        .task { await model.load().value }
        .onBack { dismiss() }
        .over($opened) { PageOf($0).environment(session) }
    }
}

private struct ScorePill: View {
    let pill: Extras.Pill
    var body: some View {
        HStack(spacing: 5.dp) {
            switch pill.tone {
            case .age: EmptyView()
            case .dots: HStack(spacing: -2.dp) { ForEach([0xFF8000, 0x00E054, 0x40BCF4], id: \.self) { Circle().fill(Self.color($0)).frame(width: 6.dp, height: 6.dp) } }
            default:
                Text(pill.name).font(.system(size: 9.dp, weight: .heavy)).foregroundStyle(ink).padding(.horizontal, 4.dp).padding(.vertical, 1.dp).background(back, in: RoundedRectangle(cornerRadius: 3.dp))
            }
            Text(pill.value).type(10.5, .bold)
        }
        .padding(.horizontal, 8.dp).padding(.vertical, 4.dp)
        .background(pill.tone == .age ? .clear : Tone.panel2.color, in: Capsule()).overlay { if pill.tone == .age { Capsule().strokeBorder(Tone.muted.color, lineWidth: 2) } }
        .accessibilityElement().accessibilityLabel(spoken)
    }

    @Environment(Session.self) private var session
    private var spoken: String {
        switch pill.tone {
        case .age: session.texts("detail_age_rating", pill.value)
        case .fresh, .rotten: session.texts("detail_rating_rotten_tomatoes", pill.value)
        default: "\(pill.name) \(pill.value)"
        }
    }

    private var ink: Color {
        switch pill.tone {
        case .gold: Self.color(0x111111)
        case .tmdb: Self.color(0x0D253F)
        default: .white
        }
    }
    private var back: AnyShapeStyle {
        switch pill.tone {
        case .gold: AnyShapeStyle(Tone.gold.color)
        case .tmdb: AnyShapeStyle(LinearGradient(colors: [Self.color(0x90CEA1), Self.color(0x01B4E4)], startPoint: .leading, endPoint: .trailing))
        case .rotten: AnyShapeStyle(Self.color(0x0AC855))
        case .fresh: AnyShapeStyle(Self.color(0xFA320A))
        case .good: AnyShapeStyle(Self.color(0x00CE7A))
        case .mixed: AnyShapeStyle(Self.color(0xFFBD3F))
        case .bad: AnyShapeStyle(Self.color(0xFF6874))
        default: AnyShapeStyle(.clear)
        }
    }
    private static func color(_ rgb: Int) -> Color { Color(red: Double(rgb >> 16 & 255) / 255, green: Double(rgb >> 8 & 255) / 255, blue: Double(rgb & 255) / 255) }
}
