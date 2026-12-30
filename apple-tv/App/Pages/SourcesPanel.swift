import OfflineCore
import SwiftUI

/// Every place the title can be played from. A press only chooses; Play starts it.
struct SourcesPanel: View {
    let model: TitleModel
    var playing: Source?
    var choose: ((Source) -> Void)?
    @State private var menu: SourceFilter.Menu?
    @Environment(Session.self) private var session
    @FocusState private var focus: String?

    var body: some View {
        let texts = session.texts, all = model.everySource.filter(offers), shown = model.sources.filter(offers), notices = model.notices, menus = model.menus
        let chosen = model.chosen?.id, preferred = model.preferred?.id
        SidePanel(title: texts("sources_heading")) {
            if all.count > 1 {
                HStack(spacing: 6.dp) { ForEach(menus) { one in chip(one) } }.focusSection()
                if shown.count != all.count { Text(texts("sources_of_total", shown.count, all.count)).type(10, .regular, .muted) }
            }
            if session.client.away, let rule = menus.first?.value { Text(texts("sources_away_order", rule)).type(10, .regular, .muted) }
            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 4.dp) {
                    ForEach(shown) { one in row(one, chosen: chosen, preferred: preferred).focused($focus, equals: one.id) }
                    if model.asking { HStack(spacing: 8.dp) { Spinner(size: 14); Text(texts("tv_finding_sources")).type(11, .regular, .muted) }.padding(12.dp) }
                    ForEach(notices, id: \.self) { Text($0).type(10.5, .regular, .muted, line: 15).padding(.horizontal, 12.dp).padding(.vertical, 4.dp) }
                    if !model.silent.isEmpty { Text(silence).type(11, .regular, .muted).padding(12.dp) }
                    if !model.asking, shown.isEmpty || model.serversFailed || !model.silent.isEmpty {
                        if model.sourcesFailed, model.silent.isEmpty { Text(texts("player_sources_failed")).type(12, .regular, .red).padding(12.dp) }
                        if model.serversFailed { Text(texts("media_server_error")).type(12, .regular, .red).padding(12.dp) }
                        if shown.isEmpty, !model.sourcesFailed, !model.serversFailed { Text(texts("sources_none")).type(12, .regular, .muted).padding(12.dp) }
                        if model.sourcesFailed || model.serversFailed || !model.silent.isEmpty { PanelOption(texts("tv_try_again")) { model.retrySources() }.focused($focus, equals: "retry") }
                    }
                    // Something has to hold the remote until there are rows.
                    if shown.isEmpty, !model.sourcesFailed, !model.serversFailed, model.silent.isEmpty { Color.clear.frame(height: 1).focusable().focused($focus, equals: "waiting") }
                }.padding(.bottom, 40.dp)
            }.scrollIndicators(.hidden).scrollClipDisabled().cutAbove()
        }
        .onAppear { enter() }
        .onChange(of: shown.isEmpty) { _, _ in enter() }
        .onChange(of: model.asking) { _, _ in if focus == nil || focus == "waiting" { enter() } }
        .over($menu, clear: true) { one in FilterPanel(model: model, menu: one).environment(session) }
    }

    /// While a film plays, only what can play in its place.
    private func offers(_ one: Source) -> Bool { playing == nil || one.plays }

    private var silence: String { session.texts("media_server_group_failed", model.silent.joined(separator: ", ")) }

    private func enter() {
        let shown = model.sources.filter(offers), start = playing.flatMap { one in shown.first { $0.id == one.id } } ?? model.current ?? shown.first
        Task { focus = start?.id ?? (!model.asking && (model.sourcesFailed || model.serversFailed || !model.silent.isEmpty) ? "retry" : "waiting") }
    }

    private func chip(_ one: SourceFilter.Menu) -> some View {
        Button { menu = one } label: { Color.clear }
            .drawn { _, focused in
                let shape = RoundedRectangle(cornerRadius: 8.dp)
                VStack(alignment: .leading, spacing: 1.dp) {
                    Text(one.title).type(9, .regular, .muted)
                    Text(one.value).type(11.5, .semibold)
                }
                .lineLimit(1).padding(.horizontal, 9.dp).padding(.vertical, 6.dp).frame(width: 100.dp, alignment: .leading).background(Tone.panel2.color, in: shape)
                .overlay { shape.strokeBorder(focused ? Tone.accent2.color : Tone.line.color, lineWidth: focused ? 3 : 2) }
            }.accessibilityLabel("\(one.title): \(one.value)")
    }

    private func row(_ one: Source, chosen: String?, preferred: String?) -> some View {
        let texts = session.texts, isPlaying = one.id == playing?.id, isChosen = one.id == chosen, isPreferred = one.id == preferred
        // One tick only: at what plays, else at what was chosen, else at what Play would start.
        let ticks = isChosen || isPreferred && chosen == nil
        let mark = isPlaying ? texts("tv_now_playing") : [ticks ? "✓" : "", isPreferred ? texts("tv_default") : ""].filter { !$0.isEmpty }.joined(separator: " ")
        return Button { choose.map { $0(one) } ?? model.choose(one) } label: { Color.clear }
            .drawn { _, focused in
                PanelRow(focused: focused, selected: isChosen || isPlaying) {
                    HStack(spacing: 10.dp) {
                        Text(one.badge(texts)).type(10, .bold, one.kind != .addon ? .accent2 : one.plays ? .green : .accent).lineLimit(1).minimumScaleFactor(0.7).frame(width: 56.dp, alignment: .leading)
                        VStack(alignment: .leading, spacing: 2.dp) {
                            Text(one.place(texts)).type(9.5, .regular, .muted).lineLimit(1)
                            Text(one.label).type(12.5, .semibold).lineLimit(2)
                            Text(one.facts(texts)).type(10, .regular, .muted).lineLimit(1)
                            let broken = one.breaks(model.rule, texts)
                            if !broken.isEmpty { Text(broken).type(10, .regular, .muted).lineLimit(2) }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                        if !mark.isEmpty { Text(mark).type(10, .bold, isPlaying ? .accent : ticks ? .green : .muted).fixedSize() }
                    }
                }
                .overlay(alignment: .leading) { if isPlaying { Capsule().fill(Tone.accent.color).frame(width: 3.dp).padding(.vertical, 6.dp) } }
            }
            .accessibilityLabel([one.badge(texts), one.place(texts), one.label, one.facts(texts), mark, one.kind == .local ? texts("sources_local_hint") : one.kind == .server ? texts("media_server_source_hint") : ""].filter { !$0.isEmpty }.joined(separator: ", "))
    }
}

private struct FilterPanel: View {
    let model: TitleModel
    let menu: SourceFilter.Menu
    @Environment(\.dismiss) private var dismiss
    @FocusState private var focus: String?

    var body: some View {
        SidePanel(title: menu.title) {
            ScrollView(.vertical) {
                VStack(spacing: 4.dp) {
                    ForEach(menu.options) { one in
                        PanelOption(one.label, selected: one.id == menu.chosen) {
                            model.filter(menu.id, one.id)
                            dismiss()
                        }.focused($focus, equals: one.id)
                    }
                }
            }.scrollIndicators(.hidden).scrollClipDisabled().cutAbove()
        }.onAppear { focus = menu.chosen }
    }
}
