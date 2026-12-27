import OfflineCore
import SwiftUI

/// The search in every catalogue and library, or in the place it was opened from.
struct SearchPage: View {
    enum Place: Hashable { case field, reset, area(SearchModel.Area), kind, scope, library, strip, source(String), retry(String), recent(String), forget(String), hit(String), strangers }

    @Environment(Session.self) private var session
    @Environment(\.entered) private var entered
    @Environment(\.scenePhase) private var scene
    @State private var model: SearchModel
    @State private var typed: String
    /// The focus is in the line about the sources, or was when the line went.
    @State private var stripHeld = false
    @State private var expanded = false
    @State private var showsStrangers = false
    @State private var picksKind = false
    @State private var picksScope = false
    @State private var opened: Opening?
    @State private var choosing: MembersModel?
    @State private var last: Place?
    @FocusState private var focus: Place?
    private let preset: SearchPreset?

    init(_ session: Session, _ preset: SearchPreset? = nil) {
        self.preset = preset
        _typed = State(initialValue: preset?.query ?? "")
        _model = State(initialValue: SearchModel(session.client, session.account, session.texts, preset: preset))
    }

    private var texts: Texts { session.texts }
    private var columns: Int { preset == nil ? 5 : 6 }

    var body: some View {
        VStack(alignment: .leading, spacing: 8.dp) {
            HStack(alignment: .bottom, spacing: 10.dp) {
                Field(label: texts("tv_global_search_title"), text: $typed) { model.submit(typed) }.focused($focus, equals: .field)
                Button { (typed, expanded, showsStrangers) = ("", false, false); model.reset() } label: { Color.clear }
                    .drawn { _, focused in Icon(.reset, 18).foregroundStyle(focused ? .white : Tone.text.color).frame(width: 38.dp, height: 38.dp).background { ButtonBack(focused: focused, primary: false) }.scaleEffect(focused ? 1.06 : 1).glow(focused) }
                    .accessibilityLabel(texts("tv_global_search_reset")).focused($focus, equals: .reset)
            }.focusSection()
            if !model.isSubmitted { Text(model.hint).type(12, .regular, .muted) }
            filters
            if let status = model.status { strip(status) }
            if showsRecent { recent } else {
                if model.isPrevious { Text(texts("tv_global_search_previous_query")).type(11, .regular, .muted) }
                ZStack {
                    if let message = model.message { Text(message).type(13, .regular, .muted) } else if model.isSubmitted { results }
                }.frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(maxHeight: .infinity, alignment: .top)
        .padding(.top, Look.topEdge).padding(.horizontal, Look.sideEdge)
        .covering(preset != nil)
        .onChange(of: focus) { _, now in
            switch now {
            case .strip, .source, .retry: stripHeld = true
            // Lost because the line has gone, which is not the same as left for the rail.
            case nil: if model.status != nil { stripHeld = false }
            default: stripHeld = false
            }
        }
        .task {
            async let recent: Void = model.readRecent()
            async let scopes: Void = model.readSearchable()
            _ = await (recent, scopes)
        }
        .onAppear {
            if let preset, !preset.query.isEmpty, !model.isSubmitted { model.submit(preset.query) }
            if preset != nil { Task { await claim($focus, .field) } }
        }
        .onChange(of: entered, initial: true) { _, now in if now > 0, preset == nil { Task { await claim($focus, last ?? .field) } } }
        .onChange(of: isActive, initial: true) { _, now in model.setActive(now) }
        .onDisappear { if opened == nil, choosing == nil { model.leave() } }
        .onChange(of: focus) { before, now in
            if before == .field || before == .reset, let now, isFilter(now) { return focus = model.people.first.map { .hit($0.id) } ?? model.areas.first.map { .area($0) } ?? .kind }
            if let now { last = now } else if case .hit(let id)? = before { regain(id) }
            if case .hit(let id)? = now { model.reached(id, columns: columns) }
        }
        .over($opened) { PageOf($0).environment(session) }
        .over($choosing, clear: true) { MembersPanel(model: $0) { card in choosing = nil; go(card) }.environment(session) }
        .panel($picksKind) {
            SidePanel(title: texts("catalog_type")) {
                PanelList(start: model.kind) { focus in
                    ForEach(SearchModel.Kind.allCases, id: \.self) { one in PanelOption(model.label(one), selected: one == model.kind) { model.choose(one, typed: typed); picksKind = false }.focused(focus, equals: one).id(one) }
                }
            }
        }
        .panel($picksScope) { ScopePanel(model: model) { model.choose($0, typed: typed); picksScope = false }.environment(session) }
    }

    /// Down from the field leads to the first of the row, not to the one below its middle.
    private func isFilter(_ place: Place) -> Bool {
        switch place { case .area, .kind, .scope, .library: true; default: false }
    }

    private var isActive: Bool { opened == nil && scene != .background && (preset != nil || entered > 0) }
    private var showsRecent: Bool { !model.isSubmitted && typed.trimmingCharacters(in: .whitespaces).isEmpty && !model.recent.isEmpty }

    /// The focused card may have been merged into another one.
    private func regain(_ lost: String) {
        Task {
            try? await Task.sleep(for: .milliseconds(60))
            // A card that is still there was left on purpose, for the rail.
            guard !(model.hits + model.strangers).contains(where: { $0.id == lost }), !model.people.contains(where: { $0.id == lost }), focus == nil, isActive, choosing == nil else { return }
            if let id = model.focused ?? model.hits.first?.id { await claim($focus, .hit(id)) } else { await claim($focus, .field) }
        }
    }

    private func go(_ card: Card) { if let way = card.way { opened = Opening(way: way, card: card) } }

    private var filters: some View {
        HStack(spacing: 6.dp) {
            ForEach(model.areas, id: \.self) { one in
                FocusButton(model.label(one), one == model.area ? .primary : .normal) { model.choose(one, typed: typed) }.focused($focus, equals: .area(one))
            }
            Dropdown(text: texts("catalog_type") + " · " + model.label(model.kind)) { picksKind = true }.focused($focus, equals: .kind).padding(.leading, 8.dp)
            if let library = model.library {
                FocusButton(texts("tv_search_library_chip", library.title)) { model.leaveLibrary(); Task { await claim($focus, .area(.libraries)) } }.accessibilityLabel(texts("tv_search_library_clear")).focused($focus, equals: .library)
            } else if model.picksScope {
                Dropdown(text: model.scopeLabel) { picksScope = true }.accessibilityHint(texts("catalog_search_scope")).focused($focus, equals: .scope)
            }
            Spacer(minLength: 0)
        }.focusSection()
    }

    private func strip(_ status: String) -> some View {
        VStack(alignment: .leading, spacing: 5.dp) {
            FocusButton(status) { expanded.toggle() }.focused($focus, equals: .strip)
            if expanded {
                ForEach(model.sources) { one in
                    HStack(spacing: 8.dp) {
                        FocusButton(one.label) {}.focused($focus, equals: .source(one.id))
                        Text(model.words(for: one.state)).type(11, .regular, .muted)
                        if one.retryable { FocusButton(texts("tv_global_search_retry")) { model.retry(one.id) }.focused($focus, equals: .retry(one.id)) }
                    }
                }
            }
        }
        .focusSection()
        .onBack(perform: expanded ? { expanded = false; Task { await claim($focus, .strip) } } : nil)
        .onDisappear {
            // The line leaves once every source has answered, and takes the focus with it.
            expanded = false
            if stripHeld, focus == nil || focus == .strip { Task { await claim($focus, model.hits.first.map { .hit($0.id) } ?? .field) } }
        }
    }

    private var recent: some View {
        VStack(alignment: .leading, spacing: 6.dp) {
            Text(texts("catalog_suggest_recent")).type(11, .bold, .muted)
            ScrollView(.vertical) {
                VStack(spacing: 6.dp) {
                    ForEach(model.recent, id: \.self) { query in
                        HStack(spacing: 6.dp) {
                            RecentButton(text: query) { typed = query; model.submit(query); Task { await claim($focus, .field) } }.focused($focus, equals: .recent(query))
                            RecentButton(text: nil) { forget(query) }.accessibilityLabel(texts("common_remove")).focused($focus, equals: .forget(query))
                        }
                    }
                }.padding(.horizontal, 4.dp).padding(.vertical, 12.dp)
            }.scrollIndicators(.hidden)
        }.frame(maxWidth: 640.dp, maxHeight: .infinity, alignment: .topLeading).focusSection()
    }

    private func forget(_ query: String) {
        let at = model.recent.firstIndex(of: query) ?? 0, next = model.recent.indices.contains(at + 1) ? model.recent[at + 1] : nil
        Task {
            async let gone: Void = model.forget(query)
            await claim($focus, next.map { .recent($0) } ?? .field)
            await gone
        }
    }

    private var results: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 14.dp) {
                if !model.people.isEmpty {
                    VStack(alignment: .leading, spacing: 5.dp) {
                        Text(texts("search_all_people")).type(14, .bold)
                        CardRow(edge: 24, gap: 16) {
                            ForEach(model.people) { one in PersonCard(person: one) { opened = Opening(person: one) }.focused($focus, equals: .hit(one.id)) }
                        }
                    }
                }
                if model.limited { Text(texts("tv_global_search_limit_reached")).type(12, .regular, .muted) }
                grid(model.hits)
                if !model.strangers.isEmpty {
                    FocusButton(texts("tv_global_search_unidentified", model.strangers.count)) { showsStrangers.toggle() }.focused($focus, equals: .strangers).padding(.vertical, 6.dp).frame(maxWidth: .infinity, alignment: .leading).focusSection()
                    if showsStrangers { grid(model.strangers) }
                }
            }.padding(.horizontal, 24.dp).padding(.top, 10.dp).padding(.bottom, 40.dp)
        }
        .scrollIndicators(.hidden).scrollClipDisabled().mask { Rectangle().padding(.horizontal, -24.dp) }.focusSection()
    }

    private func grid(_ hits: [SearchHit]) -> some View {
        LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 18.dp, alignment: .topLeading), count: columns), alignment: .leading, spacing: 14.dp) {
            ForEach(hits) { hit in
                PosterCard(name: hit.title, picture: hit.poster, glyph: hit.kind == "folder" ? .folder : .film, lines: hit.captions) { open(hit) }.focused($focus, equals: .hit(hit.id))
            }
        }
    }

    private func open(_ hit: SearchHit) {
        Task {
            let card = await model.open(hit)
            guard isActive, choosing == nil, focus == .hit(hit.id) else { return }
            if let card { go(card) } else { choosing = MembersModel(model, hit) }
        }
    }
}

/// A button that opens a choice.
struct Dropdown: View {
    let text: String
    let act: () -> Void
    var body: some View {
        Button(action: act) { Text(text).lineLimit(1) }
            .drawn { label, focused in
                HStack(spacing: 8.dp) {
                    label.font(.system(size: 12.5.dp, weight: .bold))
                    Icon(.dropdownChevron, 14).foregroundStyle(focused ? .white : Tone.muted.color)
                }
                .foregroundStyle(focused ? .white : Tone.text.color).padding(.horizontal, 16.dp).frame(height: 36.dp).background { ButtonBack(focused: focused, primary: false) }
                .scaleEffect(focused ? 1.06 : 1).glow(focused)
            }
    }
}

private struct RecentButton: View {
    /// Nothing for the button that removes the row.
    let text: String?
    let act: () -> Void
    var body: some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                let shape = RoundedRectangle(cornerRadius: 8.dp)
                Text(text ?? "✕").type(13, text == nil ? .bold : .regular).lineLimit(1).padding(.horizontal, text == nil ? 0 : 12.dp)
                    .frame(maxWidth: text == nil ? 40.dp : .infinity, alignment: text == nil ? .center : .leading).frame(height: 40.dp)
                    .background(focused ? Tone.panel2.color : .clear, in: shape).overlay { shape.strokeBorder(focused ? Tone.accent2.color : Tone.line.color, lineWidth: 3) }
            }
            .frame(maxWidth: text == nil ? 40.dp : .infinity)
            .accessibilityLabel(text ?? "")
    }
}

private struct ScopePanel: View {
    let model: SearchModel
    let pick: (SearchScope) -> Void
    @Environment(Session.self) private var session

    var body: some View {
        SidePanel(title: session.texts("catalog_search_scope")) {
            PanelList(start: model.scope, gap: 6) { focus in
                ForEach(model.scopeRows) { row in
                    switch row {
                    case .header(let name, let quiet):
                        VStack(alignment: .leading, spacing: 1.dp) {
                            Text(name).type(12, .bold)
                            if quiet { Text(session.texts("catalog_only_when_picked")).type(9.5, .regular, .muted) }
                        }.padding(.horizontal, 12.dp).padding(.top, 10.dp)
                    case .option(let name, let scope, let indented):
                        PanelOption(name, selected: scope == model.scope) { pick(scope) }.padding(.leading, indented ? 22.dp : 0).focused(focus, equals: scope).id(scope)
                    }
                }
            }
        }
    }
}

/// Where to open a result that is in more places.
private struct MembersPanel: View {
    let model: MembersModel
    let open: (Card) -> Void
    @Environment(Session.self) private var session
    @FocusState private var focus: String?

    var body: some View {
        let texts = session.texts
        SidePanel(title: model.title) {
            ScrollView(.vertical) {
                VStack(alignment: .leading, spacing: 6.dp) {
                    if model.loading, model.choices.isEmpty { Text(texts("tv_global_search_state_loading")).type(12, .regular, .muted).focusable().focused($focus, equals: "wait") }
                    if model.failed { Text(texts("tv_global_search_open_failed")).type(12, .regular, .muted) }
                    ForEach(model.choices) { one in
                        PanelOption(one.label, under: one.note) { if let card = one.card { open(card) } }.focused($focus, equals: one.id)
                    }
                    if let title = model.canonical { FocusButton(texts("tv_global_search_open_title_page"), .primary) { open(title) } }
                    if model.hasMore { FocusButton(texts("tv_global_search_load_more"), busy: model.loading) { Task { await model.load() } } }
                }.padding(.bottom, 40.dp)
            }.scrollIndicators(.hidden).scrollClipDisabled().cutAbove()
        }
        .task {
            await model.load()
            if let first = model.choices.first { await claim($focus, first.id) }
        }
    }
}
