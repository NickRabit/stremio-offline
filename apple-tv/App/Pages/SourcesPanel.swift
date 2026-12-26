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
        let texts = session.texts, all = model.everySource, shown = model.sources
        SidePanel(title: texts("sources_heading")) {
            if all.count > 1 {
                HStack(spacing: 6.dp) { ForEach(model.menus) { one in chip(one) } }.focusSection()
                if shown.count != all.count { Text(texts("sources_of_total", shown.count, all.count)).type(10, .regular, .muted) }
            }
            if session.client.away, let rule = model.menus.first?.value { Text(texts("sources_away_order", rule)).type(10, .regular, .muted) }
            ScrollView(.vertical) {
                LazyVStack(alignment: .leading, spacing: 4.dp) {
                    ForEach(shown) { one in row(one).focused($focus, equals: one.id) }
                    if model.asking { HStack(spacing: 8.dp) { Spinner(size: 14); Text(texts("tv_finding_sources")).type(11, .regular, .muted) }.padding(12.dp) }
                    if !model.silent.isEmpty { Text(silence).type(11, .regular, .muted).padding(12.dp) }
                    if !model.asking, shown.isEmpty || !model.silent.isEmpty {
                        if model.sourcesFailed, model.silent.isEmpty { Text(texts("player_sources_failed")).type(12, .regular, .red).padding(12.dp) }
                        if shown.isEmpty, !model.sourcesFailed { Text(texts("sources_none")).type(12, .regular, .muted).padding(12.dp) }
                        if model.sourcesFailed || !model.silent.isEmpty { PanelOption(texts("tv_try_again")) { model.retrySources() }.focused($focus, equals: "retry") }
                    }
                    // Something has to hold the remote until there are rows.
                    if shown.isEmpty, !model.sourcesFailed, model.silent.isEmpty { Color.clear.frame(height: 1).focusable().focused($focus, equals: "waiting") }
                }.padding(.bottom, 40.dp)
            }.scrollIndicators(.hidden).scrollClipDisabled()
        }
        .onAppear { enter() }
        .onChange(of: shown.isEmpty) { _, _ in enter() }
        .onChange(of: model.asking) { _, _ in if focus == nil || focus == "waiting" { enter() } }
        .over($menu, clear: true) { one in FilterPanel(model: model, menu: one).environment(session) }
    }

    private var silence: String { session.texts("media_server_group_failed", model.silent.joined(separator: ", ")) }

    private func enter() {
        let shown = model.sources, start = playing.flatMap { one in shown.first { $0.id == one.id } } ?? model.current ?? shown.first
        Task { focus = start?.id ?? (!model.asking && (model.sourcesFailed || !model.silent.isEmpty) ? "retry" : "waiting") }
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

    private func row(_ one: Source) -> some View {
        let texts = session.texts, isPlaying = one.id == playing?.id, isChosen = one.id == model.chosen?.id, isPreferred = one.id == model.preferred?.id
        let mark = isPlaying ? texts("tv_now_playing") : isPreferred ? "✓ " + texts("tv_default") : isChosen ? "✓" : ""
        return Button { choose.map { $0(one) } ?? model.choose(one) } label: { Color.clear }
            .drawn { _, focused in
                PanelRow(focused: focused, selected: isChosen || isPlaying) {
                    HStack(spacing: 10.dp) {
                        Text(one.badge(texts)).type(10, .bold, one.kind == .addon ? .green : .accent2).lineLimit(1).minimumScaleFactor(0.7).frame(width: 56.dp, alignment: .leading)
                        VStack(alignment: .leading, spacing: 2.dp) {
                            Text(one.place(texts)).type(9.5, .regular, .muted).lineLimit(1)
                            Text(one.label).type(12.5, .semibold).lineLimit(2)
                            Text(one.facts(texts)).type(10, .regular, .muted).lineLimit(1)
                            let broken = one.breaks(model.rule, texts)
                            if !broken.isEmpty { Text(broken).type(10, .regular, .muted).lineLimit(2) }
                        }.frame(maxWidth: .infinity, alignment: .leading)
                        if !mark.isEmpty { Text(mark).type(10, .bold, .accent2).fixedSize() }
                    }
                }
                .overlay(alignment: .leading) { if isPlaying { Capsule().fill(Tone.accent.color).frame(width: 3.dp).padding(.vertical, 6.dp) } }
            }
            .accessibilityLabel([one.badge(texts), one.place(texts), one.label, one.facts(texts), mark].filter { !$0.isEmpty }.joined(separator: ", "))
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
            }.scrollIndicators(.hidden).scrollClipDisabled()
        }.onAppear { focus = menu.chosen }
    }
}
