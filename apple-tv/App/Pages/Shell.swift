import OfflineCore
import SwiftUI

/// Something a press opens over the page.
struct Opening: Identifiable {
    let id = UUID()
    let way: Way
    var card: Card?
    var autoplay = false
}

/// The rail with the pages of the app beside it.
struct Shell: View {
    @Environment(Session.self) private var session
    @State private var section = Account.Section.home
    @State private var visited: Set<Account.Section> = [.home]
    @State private var leaving = false
    @FocusState private var rail: Item?
    @FocusState private var content: Bool
    @Environment(\.scenePhase) private var phase
    @State private var left: Date?

    enum Item: Hashable { case section(Account.Section), account }

    var body: some View {
        HStack(spacing: 0) {
            menu.zIndex(1)
            ZStack {
                ForEach(session.account.sections.filter(visited.contains), id: \.self) { one in
                    page(one).opacity(one == section ? 1 : 0).disabled(one != section)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .focusSection().focused($content)
            .onExitCommand { rail = .section(section) }
        }
        .frame(width: 1920, height: 1080).ignoresSafeArea().appBackground()
        .overlay(alignment: .bottom) {
            if leaving {
                Text(session.texts("tv_back_to_exit")).type(12, .semibold).padding(.horizontal, 18.dp).padding(.vertical, 9.dp)
                    .background(Tone.panel2.color, in: Capsule()).overlay { Capsule().strokeBorder(Tone.line.color, lineWidth: 2) }.padding(.bottom, 27.dp)
            }
        }
        .onChange(of: phase) { _, now in
            if now == .background { left = Date() } else if now == .active, let gone = left {
                left = nil
                if Date().timeIntervalSince(gone) > 60 { session.changes += 1 }
            }
        }
    }

    private var menu: some View {
        VStack(spacing: 11.dp) {
            BrandMark(size: 32, corner: 9).padding(.bottom, 4.dp)
            ForEach(session.account.sections, id: \.self) { one in
                item(.section(one), Self.glyphs[one]!, session.texts(Self.names[one]!)) {
                    (section, visited) = (one, visited.union([one]))
                    content = true
                }
            }
            Spacer(minLength: 0)
            item(.account, nil, session.texts("tv_account")) {}
        }
        .padding(.vertical, 27.dp).padding(.horizontal, 11.dp).frame(width: 60.dp).frame(maxHeight: .infinity)
        .background(Tone.panel.color.opacity(0.6))
        .focusSection()
        .onExitCommand(perform: leaving ? nil : { leave() })
        .onChange(of: rail) { before, now in
            // The rail is entered at the page on screen, whatever was nearest.
            if before == nil, now != nil, now != .section(section) { rail = .section(section) }
        }
    }

    private func leave() {
        leaving = true
        Task {
            try? await Task.sleep(for: .seconds(2))
            leaving = false
        }
    }

    private func item(_ which: Item, _ glyph: Glyph?, _ name: String, act: @escaping () -> Void) -> some View {
        Button(action: act) { Color.clear }
            .drawn { _, focused in
                let shape = RoundedRectangle(cornerRadius: 9.dp), current = which == .section(section)
                Group {
                    if let glyph { Icon(glyph, 16).foregroundStyle(focused || current ? Tone.text.color : Tone.muted.color) } else { Face(name: session.account.name) }
                }
                .frame(width: 38.dp, height: 36.dp).background(focused ? Tone.panel2.color : .clear, in: shape)
                .overlay { if focused { shape.strokeBorder(Tone.accent2.color, lineWidth: 3) } }
                .overlay(alignment: .leading) { if current { Capsule().fill(Tone.accent.color).frame(width: 2.dp, height: 18.dp).offset(x: -11.dp) } }
                .overlay(alignment: .leading) {
                    if focused {
                        Text(name).type(11, .semibold).fixedSize().padding(.horizontal, 10.dp).padding(.vertical, 6.dp).background(Tone.panel2.color, in: RoundedRectangle(cornerRadius: 7.dp)).offset(x: 48.dp)
                    }
                }
            }
            .focused($rail, equals: which).accessibilityLabel(name).zIndex(rail == which ? 1 : 0)
    }

    private static let glyphs: [Account.Section: Glyph] = [.search: .railSearch, .home: .railHome, .catalog: .railCatalog, .library: .railLibrary, .resume: .railHistory,
                                                          .favorites: .railStar, .lists: .railList, .downloads: .railDownload]
    private static let names: [Account.Section: String] = [.search: "tv_nav_search", .home: "nav_home", .catalog: "nav_catalog", .library: "nav_library", .resume: "nav_resume",
                                                         .favorites: "nav_favorites", .lists: "nav_lists", .downloads: "nav_downloads"]

    @ViewBuilder private func page(_ section: Account.Section) -> some View {
        switch section {
        case .home: HomePage(session)
        default: Waiting(name: session.texts(Self.names[section]!))
        }
    }
}

/// The first letter of an account.
struct Face: View {
    let name: String
    var size = 22.0
    var body: some View {
        Text(name.prefix(1).uppercased()).font(.system(size: (size / 2).dp, weight: .bold)).foregroundStyle(.white).frame(width: size.dp, height: size.dp)
            .background(LinearGradient(colors: [Tone.accent.color, Tone.plum.color], startPoint: .topLeading, endPoint: .bottomTrailing), in: Circle())
    }
}

/// Stands for a page that is not built yet.
private struct Waiting: View {
    let name: String
    @Environment(Session.self) private var session
    var body: some View {
        VStack(spacing: 8.dp) {
            Text(name).type(22, .heavy)
            Text(session.texts("tv_placeholder_title")).type(12, .regular, .muted)
        }.frame(maxWidth: .infinity, maxHeight: .infinity).focusable()
    }
}
