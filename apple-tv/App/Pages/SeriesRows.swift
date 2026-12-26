import OfflineCore
import SwiftUI

/// The seasons and the episodes of the one on screen.
struct SeriesRows: View {
    let model: TitleModel
    @FocusState.Binding var focus: TitlePage.Place?
    let menu: (EpisodeInfo) -> Void
    @Environment(Session.self) private var session

    var body: some View {
        let posters = model.extras.seasonPosters, seasons = model.series.seasons, withPosters = seasons.contains { posters[$0] != nil }
        VStack(alignment: .leading, spacing: 9.dp) {
            ScrollView(.horizontal) {
                HStack(spacing: 4.dp) {
                    ForEach(seasons, id: \.self) { season in
                        SeasonTab(name: session.texts.season(season), number: season, poster: posters[season], posters: withPosters, current: season == model.season) { model.show(season: season) }
                            .focused($focus, equals: .season(season))
                    }
                }.padding(.horizontal, withPosters ? 54.dp : 46.dp)
            }
            .scrollIndicators(.hidden).scrollClipDisabled().focusSection()
            ScrollViewReader { scroll in
                CardRow(edge: 60.dp, gap: 18) {
                    ForEach(model.episodes) { one in
                        let share = model.progress(one.at), seen = model.watched[one.at], hidden = session.preferences.hidesSpoilers && !seen && (share ?? 0) <= 0
                        WideCard(name: [one.at.code, hidden ? nil : model.ratings[one.at].map { "★ " + Extras.score($0, session.texts) }].compactMap { $0 }.joined(separator: " · "),
                                 picture: one.thumbnail, caption: one.name, progress: seen ? nil : share, seen: seen, selected: one.at == model.episode, hidden: hidden, dimmed: false) {
                            model.pick(one.at)
                            focus = .play
                        }
                        .holding { menu(one) }
                        .focused($focus, equals: .episode(one.at)).id(one.at)
                    }
                }
                .onAppear { reveal(scroll) }
                .onChange(of: model.season) { _, _ in reveal(scroll) }
            }
        }
        .onChange(of: focus) { before, now in entered(before, now) }
    }

    /// One earlier card stays in view, so the row still reads as a sequence.
    private func reveal(_ scroll: ScrollViewProxy) {
        let shown = model.episodes, at = shown.firstIndex { $0.at == model.episode } ?? 0
        if let card = shown.dropFirst(max(0, at - 1)).first { scroll.scrollTo(card.at, anchor: UnitPoint(x: 0.035, y: 0.5)) }
    }

    /// The seasons are entered at the one on screen, the episodes at the one Play is about.
    private func entered(_ before: TitlePage.Place?, _ now: TitlePage.Place?) {
        // A panel that closes gives the focus back to where it was.
        guard before != nil else { return }
        func isSeason(_ place: TitlePage.Place?) -> Bool { if case .season = place { return true } else { return false } }
        func isEpisode(_ place: TitlePage.Place?) -> Bool { if case .episode = place { return true } else { return false } }
        if isSeason(now), !isSeason(before), let season = model.season, now != .season(season) { focus = .season(season) }
        if isEpisode(now), !isEpisode(before), let at = model.episode, model.episodes.contains(where: { $0.at == at }), now != .episode(at) { focus = .episode(at) }
    }
}

extension Texts {
    func season(_ number: Int) -> String { number == 0 ? self("episodes_specials") : self("episodes_season_number", number) }
}

private struct SeasonTab: View {
    let name: String
    let number: Int
    let poster: String?
    let posters: Bool
    let current: Bool
    let act: () -> Void

    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                VStack(spacing: 3.dp) {
                    if posters {
                        Artwork(path: poster, side: 260) { Tone.panel2.color.overlay { Text("\(number)").type(20, .bold, focused || current ? .text : .muted) } }
                            .frame(width: 56.dp, height: 84.dp).clipShape(RoundedRectangle(cornerRadius: 6.dp)).padding(.bottom, 2.dp)
                    }
                    Text(name).type(13, current ? .bold : .medium, focused || current ? .text : .muted).lineLimit(1).fixedSize()
                    Capsule().fill(current && !focused ? Tone.accent.color : .clear).frame(width: 18.dp, height: 2.dp)
                }
                .padding(.horizontal, posters ? 6.dp : 14.dp).padding(.vertical, 6.dp)
                .background(focused ? Tone.accent.color : .clear, in: RoundedRectangle(cornerRadius: posters ? 8.dp : 30.dp)).scaleEffect(focused ? 1.04 : 1)
            }
            .accessibilityLabel(name).accessibilityAddTraits(current ? .isSelected : [])
    }
}

/// What can be marked as watched from one episode.
struct MarksPanel: View {
    let model: TitleModel
    let episode: EpisodeInfo
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        let texts = session.texts, at = episode.at, seen = model.watched[at], all = model.series.episodes(at.season).allSatisfy { model.watched[$0.at] }
        SidePanel(title: [at.code, episode.name].filter { !$0.isEmpty }.joined(separator: " · ")) {
            option(texts(seen ? "media_server_unwatch" : "media_server_mark_watched")) { await model.mark(!seen, at) }
            if at.season > 0, model.inCatalogue { option(texts("episodes_mark_up_to_watched", at.code)) { await model.mark(upTo: at) } }
            if at.season == 0 { option(texts(all ? "episodes_mark_specials_unwatched" : "episodes_mark_specials_watched")) { await model.mark(!all, nil, season: 0) } } else {
                option(texts(all ? "episodes_mark_season_unwatched" : "episodes_mark_season_watched", at.season)) { await model.mark(!all, nil, season: at.season) }
            }
            option(texts(model.watched.all ? "episodes_mark_show_unwatched" : "episodes_mark_show_watched")) { await model.mark(!model.watched.all, nil) }
        }
    }

    private func option(_ text: String, _ work: @escaping () async -> Void) -> some View {
        PanelOption(text) {
            dismiss()
            Task { await work(); session.changes += 1 }
        }
    }
}
