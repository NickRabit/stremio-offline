import OfflineCore
import SwiftUI

/// Draws any panel that describes itself, one step at a time.
struct ChoicePanel: View {
    let model: any ChoiceModel
    let close: () -> Void
    @FocusState private var focus: String?
    private static let waiting = "waiting"

    var body: some View {
        let rows = model.rows
        SidePanel(title: model.title) {
            ScrollViewReader { reader in
                ScrollView(.vertical) {
                    VStack(alignment: .leading, spacing: 6.dp) {
                        ForEach(Self.lines(rows), id: \.first!.id) { line in
                            if line.count == 1 { row(for: line[0]) } else { Wrap(gap: 9.dp, line: 9.dp) { ForEach(line) { row(for: $0) } }.focusSection() }
                        }
                        // Back needs something that holds the focus.
                        if model.reachable.isEmpty { Spinner(size: 20).opacity(rows.isEmpty ? 1 : 0).focusable().focused($focus, equals: Self.waiting) }
                    }.padding(.bottom, 40.dp)
                }
                .scrollIndicators(.hidden).scrollClipDisabled()
                .task(id: model.step) {
                    let first = model.start ?? Self.waiting
                    reader.scrollTo(first)
                    await claim($focus, first)
                }
                .onChange(of: model.reachable) { _, now in
                    if focus == nil || focus == Self.waiting || !now.contains(focus!) { Task { await claim($focus, model.start ?? Self.waiting) } }
                }
            }
        }
        .task { await model.load() }
        .onBack { if !model.back() { close() } }
    }

    /// Buttons that follow one another stand side by side.
    private static func lines(_ rows: [ChoiceRow]) -> [[ChoiceRow]] {
        rows.reduce(into: []) { made, one in
            if one.kind == .button, made.last?.last?.kind == .button { made[made.count - 1].append(one) } else { made.append([one]) }
        }
    }

    @ViewBuilder private func row(for one: ChoiceRow) -> some View {
        switch one.kind {
        case .option:
            if let step = one.step {
                PanelOption(one.text, under: one.under, act: one.act).onMoveCommand { if $0 == .left { step(-1) } else if $0 == .right { step(1) } }.focused($focus, equals: one.id)
            } else {
                PanelOption(one.text, under: one.under, selected: one.on, tone: one.tone, mark: one.mark, act: one.act).disabled(!one.enabled).opacity(one.enabled ? 1 : 0.45).focused($focus, equals: one.id)
            }
        case .button: FocusButton(one.text, one.main ? .primary : .normal, act: one.act).disabled(!one.enabled).focused($focus, equals: one.id).padding(.top, 6.dp)
        case .field: Field(label: one.text, text: Binding { one.under } set: { one.typed?($0) }).focused($focus, equals: one.id)
        case .code:
            HStack(spacing: 16.dp) {
                Text(one.text).font(.system(size: 26.dp, weight: .bold, design: .monospaced)).tracking(2.dp).lineLimit(1).minimumScaleFactor(0.6)
                if !one.under.isEmpty { QrCode(text: one.under).frame(width: 112.dp, height: 112.dp) }
            }.padding(.horizontal, 12.dp)
            if !one.under.isEmpty { Text(one.under).type(11).padding(.horizontal, 12.dp) }
        case .notice: Text(one.text).type(11, .regular, .gold).padding(.horizontal, 12.dp)
        case .words: Text(one.text).type(13, .regular).padding(.horizontal, 12.dp)
        case .loud: Text(one.text).type(13, .bold).padding(.horizontal, 12.dp)
        case .quiet: Text(one.text).type(11, .regular, .muted).padding(.horizontal, 12.dp)
        case .wrong: Text(one.text).type(11, .regular, .red).padding(.horizontal, 12.dp)
        }
    }
}

/// Puts what does not fit on one line under it.
struct Wrap: Layout {
    let gap: Double
    let line: Double

    private func places(_ width: Double, _ views: Subviews) -> (at: [CGPoint], size: CGSize) {
        var at: [CGPoint] = [], x = 0.0, y = 0.0, tall = 0.0, wide = 0.0
        for view in views {
            let size = view.sizeThatFits(.unspecified)
            if x > 0, x + size.width > width { (x, y, tall) = (0, y + tall + line, 0) }
            at.append(CGPoint(x: x, y: y))
            wide = max(wide, x + size.width)
            x += size.width + gap
            tall = max(tall, size.height)
        }
        return (at, CGSize(width: wide, height: y + tall))
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize { places(proposal.width ?? .infinity, subviews).size }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for (view, at) in zip(subviews, places(bounds.width, subviews).at) { view.place(at: CGPoint(x: bounds.minX + at.x, y: bounds.minY + at.y), proposal: .unspecified) }
    }
}
