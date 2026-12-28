import OfflineCore
import SwiftUI

/// What a person has made.
struct PersonPage: View {
    enum Place: Hashable { case field, waiting, retry, text, title(String) }
    @Environment(Session.self) private var session
    @State private var model: PersonModel
    @State private var typed: String
    @State private var opened: Opening?
    @FocusState private var focus: Place?
    private let person: Extras.Person
    private let from: String

    init(_ session: Session, _ person: Extras.Person, from title: String) {
        (self.person, from) = (person, title)
        _typed = State(initialValue: person.name)
        _model = State(initialValue: PersonModel(session.client, person, session.texts))
    }

    var body: some View {
        let texts = session.texts
        if model.unknown {
            // Nothing is known about them, so the name is looked for as text, with Back leading out of here.
            SearchPage(session, SearchPreset(query: person.name))
        } else {
            VStack(alignment: .leading, spacing: 8.dp) {
                if !from.isEmpty { Text(texts("person_back_to", from)).type(11, .regular, .muted) }
                Field(label: texts("tv_global_search_title"), text: $typed) { if typed != model.name { search(typed) } }.focused($focus, equals: .field)
                switch model.phase {
                case .loading: Text(texts("person_loading")).type(13, .regular, .muted).frame(maxWidth: .infinity, maxHeight: .infinity).focusable().focused($focus, equals: .waiting)
                case .failed:
                    VStack(spacing: 14.dp) {
                        Text(model.failure).type(13, .regular, .muted)
                        FocusButton(texts("person_retry")) { load() }.focused($focus, equals: .retry)
                    }.frame(maxWidth: .infinity, maxHeight: .infinity)
                case .ready:
                    header
                    if let notice = model.notice { Text(notice).type(12, .regular, .red).padding(.horizontal, 24.dp).padding(.vertical, 4.dp) }
                    if model.sections.isEmpty { Text(texts("person_empty")).type(13, .regular, .muted).frame(maxWidth: .infinity, maxHeight: .infinity) } else { grid }
                }
            }
            .padding(.top, Look.topEdge).padding(.horizontal, Look.sideEdge).page()
            .onAppear { if model.phase == .loading { load() } }
            .over($opened) { PageOf($0).environment(session) }
        }
    }

    private func load() {
        Task {
            async let asked: Void = model.load()
            await claim($focus, .waiting)
            await asked
            if model.phase == .ready, typed == person.name { typed = model.name }
            await claim($focus, model.phase == .failed ? .retry : model.sections.first?.titles.first.map { .title($0.id) } ?? .text)
        }
    }

    private func search(_ query: String) { if !query.trimmingCharacters(in: .whitespaces).isEmpty { opened = Opening(search: SearchPreset(query: query)) } }

    private var header: some View {
        HStack(spacing: 14.dp) {
            Artwork(path: model.photo, side: 280) { Tone.panel2.color }.frame(width: 64.dp, height: 64.dp).clipShape(Circle())
            VStack(alignment: .leading, spacing: 3.dp) {
                Text(model.name).type(15, .bold)
                Text(model.under).type(11, .regular, .muted)
            }.lineLimit(1)
            Spacer(minLength: 0)
            FocusButton(session.texts("person_search_as_text", model.name)) { search(model.name) }.focused($focus, equals: .text)
        }.padding(.horizontal, 24.dp).padding(.vertical, 4.dp).focusSection()
    }

    private var grid: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 14.dp) {
                ForEach(model.sections) { section in
                    Text(section.name).type(15, .bold)
                    LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 18.dp, alignment: .topLeading), count: 6), alignment: .leading, spacing: 14.dp) {
                        ForEach(section.titles) { one in
                            PosterCard(name: one.card.name, picture: one.card.poster, fallback: one.card.wide, lines: model.captions(one)) {
                                Task {
                                    if let found = await model.openTitle(one), let way = found.card.way, opened == nil, focus == .title(one.id) {
                                        opened = Opening(way: way, card: found.card, notice: found.notice)
                                    }
                                }
                            }.focused($focus, equals: .title(one.id))
                        }
                    }.focusSection()
                }
            }.padding(.horizontal, 24.dp).padding(.top, 10.dp).padding(.bottom, 40.dp)
        }.scrollIndicators(.hidden).scrollClipDisabled().mask { Rectangle().padding(.horizontal, -24.dp) }.focusSection()
    }
}
