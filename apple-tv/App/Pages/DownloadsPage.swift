import OfflineCore
import SwiftUI

struct DownloadsPage: View {
    @Environment(Session.self) private var session
    @Environment(\.entered) private var entered
    @State private var model: DownloadsModel
    @FocusState private var focus: String?

    init(_ session: Session) { _model = State(initialValue: DownloadsModel(session.client, session.texts)) }

    var body: some View {
        let texts = session.texts
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 14.dp) {
                Text(texts("nav_downloads")).type(26, .bold)
                if model.running > 0 { Text(texts.count("tv_downloads_running", model.running)).type(14, .regular, .muted) }
                Spacer()
                if !model.speed.isEmpty { Text(model.speed).type(16, .bold, .green) }
            }.padding(.bottom, 18.dp)
            if model.stale { Text(texts("tv_downloads_load_error")).type(12, .regular, .red).padding(.bottom, 10.dp) }
            Group {
                switch model.phase {
                case .loading: Color.clear
                case .failed: Text(texts("tv_downloads_load_error")).type(12, .regular, .muted)
                case .ready: if model.rows.isEmpty { empty } else { list }
                }
            }.frame(maxWidth: .infinity, maxHeight: .infinity)
            if model.hasQueue { footer }
        }
        .padding(.vertical, Look.topEdge).padding(.horizontal, Look.sideEdge)
        .task(id: entered) { if entered > 0 { await model.watch() } }
        .onChange(of: entered, initial: true) { take() }
        .onChange(of: model.rows.map(\.id)) { before, now in
            // The focus stays on its download wherever that moved, and goes to the first one once it is gone.
            if before.isEmpty || focus.map({ !now.contains($0) }) == true { take() }
        }
    }

    private func take() {
        guard entered > 0, let first = model.rows.first else { return }
        Task { focus = first.id }
    }

    private var list: some View {
        ScrollView(.vertical) {
            LazyVStack(spacing: 10.dp) {
                ForEach(model.rows) { row in DownloadRow(row: row, detail: model.detail(row)).focused($focus, equals: row.id) }
            }.padding(.horizontal, 10.dp).padding(.vertical, 4.dp)
        }.scrollIndicators(.hidden).scrollClipDisabled().cutAbove().focusSection()
    }

    private var empty: some View {
        VStack(spacing: 6.dp) {
            Icon(.download, 56).foregroundStyle(Tone.muted.color).padding(.bottom, 6.dp)
            Text(session.texts("downloads_empty_active")).type(20, .semibold)
            if model.counts.queued > 0 { Text(session.texts.count("tv_downloads_in_queue", model.counts.queued)).type(13, .regular, .muted) }
        }
    }

    private var footer: some View {
        HStack(spacing: 18.dp) {
            count("downloads_status_queued", model.counts.queued)
            count("downloads_status_paused", model.counts.paused)
            count("downloads_status_failed", model.counts.failed, model.counts.failed > 0 ? .red : .text)
            Spacer()
            Text(session.texts("tv_downloads_manage_on_web")).type(13, .regular, .muted)
        }
        .padding(.top, 12.dp).overlay(alignment: .top) { Tone.line.color.frame(height: 2) }
    }

    private func count(_ key: String, _ number: Int, _ tone: Tone = .text) -> some View {
        HStack(spacing: 4.dp) {
            Text(session.texts(key)).type(13, .regular, .muted)
            Text(String(number)).type(13, .bold, tone)
        }
    }
}

private struct DownloadRow: View {
    let row: Download
    let detail: String
    @Environment(Session.self) private var session

    var body: some View {
        let texts = session.texts
        Button {} label: { Color.clear }
            .drawn { _, focused in
                let shape = RoundedRectangle(cornerRadius: 12.dp)
                HStack(spacing: 14.dp) {
                    Artwork(path: row.poster, side: 200) { Tone.panel2.color }.frame(width: 40.dp, height: 60.dp).clipShape(RoundedRectangle(cornerRadius: 6.dp))
                    VStack(alignment: .leading, spacing: 3.dp) {
                        HStack(spacing: 8.dp) {
                            Text(row.title).type(16, .semibold).lineLimit(1)
                            Spacer(minLength: 0)
                            Text(row.status(texts)).type(11, .bold, tone).padding(.horizontal, 8.dp).padding(.vertical, 2.dp).background(tone.color.opacity(0.15), in: RoundedRectangle(cornerRadius: 9.dp))
                        }
                        Text(detail.isEmpty ? " " : detail).type(12.5, .regular, .muted).lineLimit(1)
                        if !row.failed {
                            GeometryReader { space in
                                ZStack(alignment: .leading) {
                                    Tone.line.color
                                    if let done = row.percent, done > 0 {
                                        Rectangle().fill(row.tone == .waiting ? AnyShapeStyle(Tone.gold.color) : AnyShapeStyle(LinearGradient(colors: [Tone.accent.color, Tone.accent2.color], startPoint: .leading, endPoint: .trailing)))
                                            .frame(width: space.size.width * Double(done) / 100)
                                    }
                                }
                            }.frame(height: 6.dp).clipShape(Capsule())
                        }
                    }
                    if !row.failed {
                        VStack(alignment: .trailing, spacing: 3.dp) {
                            Text(row.percent.map { "\($0) %" } ?? "—").type(20, .bold)
                            Text(row.numbers(texts)).type(12.5, .regular, .muted).lineLimit(1)
                        }.frame(width: 150.dp, alignment: .trailing)
                    }
                }
                .padding(.vertical, 10.dp).padding(.leading, 10.dp).padding(.trailing, 16.dp)
                .background(focused ? Tone.panel2.color : Tone.panel.color, in: shape)
                .overlay { shape.strokeBorder(focused ? Tone.accent2.color : Tone.line.color, lineWidth: focused ? 4 : 2) }
                .shadow(color: focused ? Tone.accent2.color.opacity(0.3) : .clear, radius: 16.dp).scaleEffect(focused ? 1.02 : 1)
            }
            .accessibilityLabel([row.title, row.status(texts), row.percent.map { "\($0) %" } ?? "", detail].filter { !$0.isEmpty }.joined(separator: ", "))
    }

    private var tone: Tone {
        switch row.tone {
        case .running: .green
        case .waiting: .gold
        case .failed: .red
        case .quiet: .muted
        }
    }
}
