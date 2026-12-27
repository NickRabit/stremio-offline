import OfflineCore
import SwiftUI
import VideoToolbox

/// Sections on the left, the rows of the one with the focus beside them.
struct SettingsPage: View {
    typealias Section = SettingsModel.Section
    @Environment(Session.self) private var session
    @Environment(\.entered) private var entered
    @State private var model: SettingsModel
    @State private var section: Section
    /// The row the focus goes to when the page opens itself, after a change of language.
    @State private var returning: String?
    private enum Spot: Hashable { case section(Section), row(String) }
    @FocusState private var focus: Spot?

    init(_ session: Session, open: @escaping (SettingsModel.Door) -> Void) {
        let system = UIDevice.current, plays = ["H.264", VTIsHardwareDecodeSupported(kCMVideoCodecType_HEVC) ? "HEVC" : nil, VTIsHardwareDecodeSupported(kCMVideoCodecType_AV1) ? "AV1" : nil].compactMap { $0 }
        _model = State(initialValue: SettingsModel(session.client, session.account, session.preferences, session.texts,
                                                   about: .init(version: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "", device: "\(session.client.device.model) · \(system.systemName) \(system.systemVersion)",
                                                                plays: plays.joined(separator: " · ")),
                                                   saved: { session.take($0, changed: $1) }, open: open))
        _section = State(initialValue: session.returnsToLanguage ? .browsing : .account)
        _returning = State(initialValue: session.returnsToLanguage ? "uiLanguage" : nil)
    }

    var body: some View {
        content.onChange(of: model.playsFromPhone) { session.playsFromPhone = $1 }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 14.dp) {
            HStack(alignment: .firstTextBaseline, spacing: 24.dp) {
                Text(session.texts("nav_settings")).type(26, .heavy, tracking: -0.8)
                Spacer(minLength: 0)
                if let error = model.error { Text(error).type(11, .regular, .red, line: 15) }
            }.padding(.trailing, Look.sideEdge)
            HStack(alignment: .top, spacing: 20.dp) {
                VStack(spacing: 4.dp) { ForEach(Section.allCases, id: \.self, content: entry) }.frame(width: 216.dp).focusSection()
                rows
            }
        }
        .padding(.leading, Look.sideEdge).padding(.top, Look.topEdge).frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .onChange(of: focus) { before, now in moved(before, now) }
        .onChange(of: entered, initial: true) { _, now in
            guard now > 0 else { return }
            model.load()
            Task { await session.readAccount() }
            Task {
                await claim($focus, returning.map { .row($0) } ?? .section(section))
                returning = nil
            }
        }
        .onBack(perform: isInList ? nil : { focus = .section(section) })
        .overlay(alignment: .bottom) { if let notice = model.notice { Hint(notice).task(id: notice) { try? await Task.sleep(for: .seconds(3)); model.notice = nil } } }
        .panel(Binding { model.panel != nil } set: { if !$0 { model.close() } }) {
            if let panel = model.panel {
                ChoicePanel(model: panel) { model.close() }
                    .overlay(alignment: .leading) { if let style = panel as? SubtitleStyleModel { Sample(style: style) } }
            }
        }
    }

    /// Asked this way round because a row that gets the focus back from a panel is not told of.
    private var isInList: Bool { if case .section = focus { true } else { false } }

    private func moved(_ before: Spot?, _ now: Spot?) {
        switch (before, now) {
        case (.section, .section(let one)): section = one
        // The list is entered at the open section, whatever lay nearest.
        case (_, .section(let one)) where one != section: focus = .section(section)
        case (.section, .row(let id)):
            if let first = model.rows(section).first?.id, id != first { focus = .row(first) }
        default: break
        }
    }

    private func entry(_ one: Section) -> some View {
        Button { model.rows(one).first.map { focus = .row($0.id) } } label: { Text(model.name(one)) }
            .drawn { label, focused in
                let shape = RoundedRectangle(cornerRadius: 8.dp)
                label.type(14, .semibold, focused || one == section ? .text : .muted, line: 17).lineLimit(2).multilineTextAlignment(.leading)
                    .padding(.horizontal, 14.dp).padding(.vertical, 4.dp).frame(maxWidth: .infinity, minHeight: 44.dp, alignment: .leading)
                    .background(focused ? Tone.panel2.color : one == section ? Tone.panel.color : .clear, in: shape).overlay { if focused { shape.strokeBorder(Tone.accent2.color, lineWidth: 3) } }
            }
            .focused($focus, equals: .section(one)).accessibilityAddTraits(one == section ? .isSelected : [])
    }

    private var rows: some View {
        ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 6.dp) { ForEach(model.rows(section)) { SettingLine(row: $0).focused($focus, equals: .row($0.id)) } }.padding(.bottom, Look.topEdge)
        }
        .id(section).scrollIndicators(.hidden).padding(.trailing, Look.sideEdge).focusSection()
    }
}

private struct SettingLine: View {
    let row: SettingsModel.Row

    var body: some View {
        switch row.kind {
        case .words: Text(row.name).type(11, .regular, .muted).padding(.horizontal, 16.dp)
        case .tells: line(.muted, 13).padding(.horizontal, 16.dp).padding(.vertical, 6.dp).accessibilityElement(children: .combine)
        case .opens, .flips:
            Button(action: row.act) { line(.text, 14) }
                .drawn { label, focused in
                    let shape = RoundedRectangle(cornerRadius: 8.dp)
                    label.padding(.horizontal, 16.dp).padding(.vertical, 8.dp).frame(maxWidth: .infinity, minHeight: row.kind == .flips ? 56.dp : 44.dp, alignment: .leading)
                        .background(focused ? Tone.panel2.color : .clear, in: shape).overlay { if focused { shape.strokeBorder(Tone.accent2.color, lineWidth: 3) } }
                }
        }
    }

    private func line(_ tone: Tone, _ size: Double) -> some View {
        VStack(alignment: .leading, spacing: 2.dp) {
            HStack(spacing: 0) {
                Text(row.name).type(size, .semibold, tone, line: 17).padding(.trailing, 10.dp).frame(width: 284.dp, alignment: .leading)
                Text(row.value).type(13, .regular, .muted, line: 16).frame(maxWidth: .infinity, alignment: .leading)
                Icon(.chevron, 14).foregroundStyle(Tone.muted.color).opacity(row.kind == .opens ? 1 : 0).padding(.leading, 10.dp)
            }.lineLimit(2)
            if !row.note.isEmpty { Text(row.note).type(11, .regular, row.warns ? .gold : .muted, line: 15).lineLimit(2) }
        }.multilineTextAlignment(.leading)
    }
}

/// Two lines of subtitles as they will look, on the part of the screen the panel leaves free.
private struct Sample: View {
    let style: SubtitleStyleModel
    var body: some View {
        SubtitleLines(text: style.sample, lifted: false, look: style.look).frame(width: 1200, height: 1080)
            .background(LinearGradient(colors: [Color(red: 0x18 / 255, green: 0x20 / 255, blue: 0x2B / 255), Color(red: 0x03 / 255, green: 0x05 / 255, blue: 0x07 / 255)], startPoint: .top, endPoint: .bottom))
            .ignoresSafeArea().allowsHitTesting(false)
    }
}
