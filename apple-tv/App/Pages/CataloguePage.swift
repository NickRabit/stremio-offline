import OfflineCore
import SwiftUI

struct CataloguePage: View {
    @Environment(Session.self) private var session
    /// A catalogue Show all on Home named.
    @Binding var wanted: HomeModel.Whole?
    @State private var model: CatalogueModel
    @State private var opened: Opening?
    @State private var picking = false
    @State private var narrowing = false
    @FocusState private var focus: GridSpot?

    init(_ session: Session, wanted: Binding<HomeModel.Whole?>) {
        _wanted = wanted
        _model = State(initialValue: CatalogueModel(session.client, session.texts))
    }

    private var texts: Texts { session.texts }

    var body: some View {
        GridPage(eyebrow: texts("nav_catalog"), title: texts("catalog_title"), grid: model.grid, before: model.phase, retry: model.phase == .failed ? { Task { await model.load() } } : nil,
                 startsAbove: model.current == nil ? "search" : "catalogue", focus: $focus) { card in
            if let way = card.way { opened = Opening(way: way, card: card) }
        } buttons: { buttons } empty: { Text(texts("detail_row_empty")).type(12, .regular, .muted).padding(24.dp) }
        .task { await model.load() }
        .onChange(of: wanted, initial: true) { _, now in
            guard case .catalogue(let addon, let kind, let id)? = now else { return }
            wanted = nil
            model.open(addon: addon, kind: kind, id: id)
        }
        .over($opened, closed: { session.changes += 1 }) { PageOf($0).environment(session) }
        .panel($picking) { CataloguePanel(model: model).environment(session) }
        .panel($narrowing) {
            SidePanel(title: texts("catalog_genre")) {
                PanelList(start: model.genre) { focus in
                    ForEach(model.genres, id: \.self) { one in
                        PanelOption(label(one), selected: one == model.genre) { model.choose(genre: one); narrowing = false }.focused(focus, equals: one).id(one)
                    }
                }
            }
        }
    }

    private func label(_ genre: String?) -> String { genre.map { Labels.genre($0, texts) } ?? texts("catalog_all_genres") }

    @ViewBuilder private var buttons: some View {
        FocusButton(texts("tv_nav_search")) {
            let scope = model.current.map { SearchScope(addon: $0.addon, kind: $0.kind, catalogue: $0.own) } ?? SearchScope()
            opened = Opening(search: SearchPreset(scope: scope, area: .catalogue))
        }.focused($focus, equals: .button("search"))
        FocusButton(model.current?.fullTitle(texts) ?? texts("nav_catalog")) { picking = true }.focused($focus, equals: .button("catalogue"))
        if let current = model.current {
            if !current.genres.isEmpty { FocusButton(label(model.genre)) { narrowing = true }.focused($focus, equals: .button("genre")) }
        }
    }
}

/// The catalogues under the names of their addons.
private struct CataloguePanel: View {
    let model: CatalogueModel
    @Environment(Session.self) private var session
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        SidePanel(title: session.texts("nav_catalog")) {
            PanelList(start: model.current?.id ?? "") { focus in
                ForEach(Array(model.catalogues.enumerated()), id: \.element.id) { at, one in
                    if at == 0 || model.catalogues[at - 1].addon != one.addon { Text(one.addonName).type(11, .bold, .muted).padding(.top, at == 0 ? 0 : 8.dp).padding(.horizontal, 12.dp) }
                    PanelOption(one.title(session.texts), selected: one.id == model.current?.id) { model.choose(one); dismiss() }.padding(.leading, 12.dp).focused(focus, equals: one.id).id(one.id)
                }
            }
        }
    }
}
