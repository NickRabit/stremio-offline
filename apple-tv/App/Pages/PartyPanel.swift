import OfflineCore
import SwiftUI

/// Who watches along, the invitation, and the way out.
struct PartyPanel: View {
    private enum Place: Hashable { case code, new, members, onlyMe, leave }
    let seat: PartySeat
    @Environment(Session.self) private var session
    @State private var left = 1.0
    @FocusState private var focus: Place?

    var body: some View {
        let texts = session.texts, room = seat.room
        SidePanel(title: texts("party_title")) {
            if let party = seat.party {
                let invites = party.canInvite && room.code != nil && left > 0
                ScrollView(.vertical) {
                    VStack(alignment: .leading, spacing: 10.dp) {
                        if seat.cut != nil { note(texts("party_other_cut")) }
                        if party.canInvite {
                            note(texts("party_invite_hint"))
                            if invites, let code = room.code { invitation(code, texts) } else {
                                PanelOption(texts("party_new_code")) { Task { await room.renewCode() } }.focused($focus, equals: .new)
                            }
                        }
                        Text(texts("party_members")).type(13, .bold).padding(.top, 8.dp)
                        let members = VStack(alignment: .leading, spacing: 8.dp) { ForEach(party.members) { member($0, alone: party.members.count == 1, texts) } }.padding(.vertical, 6.dp).frame(maxWidth: .infinity, alignment: .leading)
                        if party.canInvite { members } else { readable(members, .members) }
                        if party.isHost, party.members.count > 1 {
                            PanelOption(texts("party_only_me"), under: party.hostOnly ? "\(texts("tv_on")) · \(texts("party_only_me_note"))" : texts("tv_off"), selected: party.hostOnly) { room.hostOnly(!party.hostOnly) }.focused($focus, equals: .onlyMe)
                        }
                        if !party.canControl { note(texts("party_host_controls")) }
                        PanelOption(texts("party_leave")) { room.leave() }.focused($focus, equals: .leave)
                    }.padding(.bottom, 40.dp)
                }
                .scrollIndicators(.hidden).scrollClipDisabled().cutAbove()
                // The remote starts at the top, on what is there to be read, and never on Leave.
                .task(id: invites) { focus = party.canInvite ? invites ? .code : .new : .members }
                .task(id: party.canInvite) {
                    if party.canInvite, room.codeLeft == 0 { await room.renewCode() }
                    repeat { left = room.codeLeft } while (try? await Task.sleep(for: .milliseconds(500))) != nil
                }
            }
        }
    }

    private func invitation(_ code: String, _ texts: Texts) -> some View {
        readable(HStack(spacing: 16.dp) {
            QrCode(text: session.client.address.base + "/?party=" + code).frame(width: 124.dp, height: 124.dp)
            VStack(alignment: .leading, spacing: 4.dp) {
                Text(code.prefix(4) + "\n" + code.dropFirst(4)).font(.system(size: 24.dp, weight: .heavy)).tracking(3.dp).lineSpacing(4.dp).accessibilityLabel(code)
                note(texts("party_code_valid", Labels.clock(left)))
            }
        }.padding(10.dp), .code)
    }

    /// Something to read that takes the remote, so the panel can be scrolled past it.
    private func readable(_ inside: some View, _ place: Place) -> some View {
        inside.focusable().focused($focus, equals: place).focusEffectDisabled()
            .overlay { if focus == place { RoundedRectangle(cornerRadius: 8.dp).strokeBorder(Tone.accent2.color, lineWidth: 3) } }
    }

    private func note(_ text: String) -> some View { Text(text).type(11, .regular, .muted, line: 15) }

    private func member(_ one: PartyMember, alone: Bool, _ texts: Texts) -> some View {
        let facts = [one.device ?? "", one.isHost ? texts("party_host") : "", alone && one.status == .ready ? "" : texts("party_status_" + one.status.rawValue)].filter { !$0.isEmpty }.joined(separator: " · ")
        return HStack(spacing: 10.dp) {
            Circle().fill(one.status == .ready ? Tone.green.color : Tone.muted.color).frame(width: 7.dp, height: 7.dp)
            VStack(alignment: .leading, spacing: 2.dp) {
                Text(one.name + (one.isMe ? " (\(texts("party_you")))" : "")).type(13, .semibold).lineLimit(1)
                if !facts.isEmpty { note(facts) }
            }
        }.padding(.horizontal, 12.dp)
    }
}

/// Two people side by side.
struct PeopleMark: View {
    var body: some View {
        Path { line in
            line.addEllipse(in: CGRect(x: 5, y: 4, width: 7, height: 7))
            line.move(to: CGPoint(x: 2, y: 20)); line.addLine(to: CGPoint(x: 2, y: 18))
            line.addArc(tangent1End: CGPoint(x: 2, y: 14), tangent2End: CGPoint(x: 6, y: 14), radius: 4)
            line.addLine(to: CGPoint(x: 11, y: 14))
            line.addArc(tangent1End: CGPoint(x: 15, y: 14), tangent2End: CGPoint(x: 15, y: 18), radius: 4)
            line.addLine(to: CGPoint(x: 15, y: 20))
            line.move(to: CGPoint(x: 16, y: 4.2)); line.addArc(center: CGPoint(x: 15.3, y: 7.5), radius: 3.4, startAngle: .degrees(-78), endAngle: .degrees(78), clockwise: false)
            line.move(to: CGPoint(x: 19, y: 14.2)); line.addArc(tangent1End: CGPoint(x: 22, y: 14.6), tangent2End: CGPoint(x: 22, y: 18), radius: 3.4)
            line.addLine(to: CGPoint(x: 22, y: 20))
        }
        .applying(CGAffineTransform(scaleX: 18.dp / 24, y: 18.dp / 24))
        .stroke(.white, style: StrokeStyle(lineWidth: 1.6.dp, lineCap: .round, lineJoin: .round)).frame(width: 18.dp, height: 18.dp)
    }
}
