import OfflineCore
import OfflinePhone
import SwiftUI
import UIKit

struct InsideFrame: View {
    let entrance: Entrance
    let session: Session
    let choices: Choices
    @Environment(\.scenePhase) private var phase
    @StateObject private var browser: WebBrowser
    @State private var moreOpen = false
    @State private var accountOpen = false
    @State private var accountModel: ProfilesModel?
    @State private var accountLoaded = false
    @State private var profileRequest: ProfileRequest?
    @State private var collapsed: Bool

    init(entrance: Entrance, session: Session, choices: Choices) {
        self.entrance = entrance
        self.session = session
        self.choices = choices
        let navigation = Navigation(account: session.account, preferences: session.preferences,
                                    restricted: session.server.restricted)
        let start = navigation.start
        let query: String?
        #if DEBUG
        query = ProcessInfo.processInfo.environment["ATV_OPEN"]
        #else
        query = nil
        #endif
        _browser = StateObject(wrappedValue: WebBrowser(session, start: start, initialQuery: query))
        _collapsed = State(initialValue: choices["sidebar-collapsed"] == "1")
    }

    var body: some View {
        GeometryReader { geometry in
            let mode = LayoutMode(width: geometry.size.width, height: geometry.size.height)
            let navigation = Navigation(account: session.account, preferences: session.preferences,
                                        restricted: session.server.restricted)
            ZStack {
                VStack(spacing: 0) {
                    topBar(geometry: geometry.size, mode: mode, navigation: navigation)
                    if mode == .tablet {
                        HStack(spacing: 0) {
                            sidebar(geometry: geometry.size, navigation: navigation)
                            page
                        }
                    } else if mode == .landscape {
                        HStack(spacing: 0) {
                            rail(navigation: navigation)
                            page
                        }
                    } else {
                        page
                        bottomBar(navigation: navigation)
                    }
                }
                if moreOpen {
                    moreOverlay(geometry: geometry.size, mode: mode, navigation: navigation)
                }
                if accountOpen {
                    accountOverlay(geometry: geometry.size, mode: mode)
                }
            }
        }
        .background { Look.pageBackground }
        .task(id: phase) {
            guard phase == .active else { return }
            await session.readAccount()
            while !Task.isCancelled {
                await session.readServer()
                do { try await Task.sleep(for: Session.serverEvery) } catch { return }
            }
        }
        .sheet(item: $profileRequest) { request in
            ProfileSheet(entrance: entrance, session: session, texts: session.texts,
                         request: request, closed: { profileRequest = nil },
                         signOut: {
                             profileRequest = nil
                             Task {
                                 await browser.clear()
                                 await entrance.signOut()
                             }
                         })
                .presentationBackground(.clear)
                .presentationDetents([.large])
        }
        .statusBarHidden(false)
    }

    private var selected: Page { browser.activePage }

    private var page: some View {
        ZStack {
            WebSurface(browser: browser)
                .opacity(browser.offline ? 0 : 1)
                .allowsHitTesting(!browser.offline)
                .accessibilityHidden(browser.offline)
            if !browser.shown, !browser.offline { LookSpinner() }
            if browser.offline {
                OfflinePage(address: session.client.address.base, texts: session.texts,
                            retry: { Task { await browser.retry() } },
                            changeServer: {
                                Task {
                                    await browser.clear()
                                    entrance.changeServer()
                                }
                            })
            }
            if let error = browser.downloadError {
                HStack(alignment: .top, spacing: 8) {
                    LookNotice(text: error, kind: .error)
                    IconButton(icon: .x, label: session.texts("common_close"),
                               action: { browser.downloadError = nil })
                }
                .padding(12)
                .frame(maxHeight: .infinity, alignment: .bottom)
                .background(Color.clear)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .clipped()
    }

    @ViewBuilder
    private func topBar(geometry: CGSize, mode: LayoutMode, navigation: Navigation) -> some View {
        let height: CGFloat = mode == .tablet ? 82 : mode == .landscape ? 54 : 66
        let inset: CGFloat = mode == .tablet ? 28 : mode == .landscape ? 14 : 15
        HStack(spacing: mode == .tablet ? 14 : 8) {
            Button {
                select(navigation.start)
            } label: {
                brand(mode, width: geometry.width)
            }
            .buttonStyle(PressStyle())
            .frame(minHeight: 44)
            .accessibilityLabel(session.texts(navigation.start == .home ? "app_go_to_start" : "app_go_to_clean_catalog"))
            Spacer(minLength: 0)
            HStack(spacing: geometry.width <= 380 ? 8 : 14) {
                if session.restricted, mode == .tablet {
                    Text(session.texts("restricted_chip"))
                        .font(Look.font(11, .bold, relativeTo: .caption))
                        .tracking(0.4)
                        .foregroundStyle(Look.warningInk)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 5)
                        .background(Look.warningFill)
                        .clipShape(Capsule())
                        .overlay { Capsule().strokeBorder(Look.warningInk.opacity(0.33)) }
                }
                if session.server.searchesEverywhere {
                    IconButton(icon: .search, label: session.texts("search_all_open"),
                               action: { select(.search) })
                }
                serverState(mode: mode)
                Button {
                    toggleAccount(geometry: geometry)
                } label: {
                    Face(name: session.account.name, avatar: session.account.avatar,
                         base: session.client.address.base, size: 36)
                        .frame(width: 44, height: 44)
                        .background(accountOpen ? Shade.panel2.color : Color.clear)
                        .clipShape(Circle())
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel(session.texts("account_menu"))
                .accessibilityValue(session.account.name)
            }
        }
        .padding(.horizontal, inset)
        .frame(height: height)
        .background(Color(rgb: 0x0b0e13, alpha: 0.91))
        .background(.ultraThinMaterial)
        .overlay(alignment: .bottom) { Shade.line.color.frame(height: 1) }
    }

    @ViewBuilder
    private func brand(_ mode: LayoutMode, width: CGFloat) -> some View {
        let size: CGFloat = mode == .tablet ? 39 : mode == .landscape ? 34 : 38
        let corner: CGFloat = mode == .tablet ? 11 : mode == .landscape ? 9 : 10
        if mode == .portrait || mode == .landscape && width <= 700 {
            BrandMark(size: size, corner: corner)
        } else {
            HStack(spacing: 12) {
                BrandMark(size: size, corner: corner)
                if mode == .tablet {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(session.texts("auth_brand_eyebrow"))
                            .font(Look.font(9, .heavy, relativeTo: .caption2))
                            .tracking(1.8)
                            .foregroundStyle(Shade.accent.color)
                        brandName(size: 21)
                    }
                } else {
                    brandName(size: 16)
                }
            }
        }
    }

    private func brandName(size: CGFloat) -> some View {
        let parts = appName.split(separator: " ", maxSplits: 1).map(String.init)
        return HStack(spacing: 4) {
            Text(verbatim: parts.first ?? appName).foregroundStyle(Shade.text.color)
            if parts.count > 1 { Text(verbatim: parts[1]).foregroundStyle(Shade.accent.color) }
        }
        .font(Look.font(size, .heavy, relativeTo: .title3))
        .lineLimit(1)
    }

    private var appName: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? ""
    }

    @ViewBuilder
    private func serverState(mode: LayoutMode) -> some View {
        let reachability = session.server.reachability
        if mode == .tablet || reachability != .online {
            let label = switch reachability {
            case .offline: session.texts("tv_offline_title")
            case .noInternet: session.texts("app_server_no_internet")
            case .online: session.texts("app_server_online")
            }
            let tone = reachability == .online ? Shade.green.color : Shade.red.color
            HStack(spacing: 9) {
                Circle()
                    .fill(tone)
                    .frame(width: 8, height: 8)
                    .shadow(color: tone, radius: 7)
                Text(label)
                    .font(Look.font(12, relativeTo: .caption))
                    .foregroundStyle(Shade.muted.color)
                    .lineLimit(1)
            }
            .accessibilityElement(children: .combine)
            .accessibilityLabel(label)
        }
    }

    private func bottomBar(navigation: Navigation) -> some View {
        HStack(spacing: 2) {
            ForEach(navigation.bar, id: \.self) { page in
                compactItem(page, selected: selected == page)
            }
            if !navigation.more.isEmpty {
                Button {
                    moreOpen.toggle()
                    accountOpen = false
                } label: {
                    VStack(spacing: 3) {
                        IconView(icon: .moreHorizontal, size: 20,
                                 color: navigation.more.contains(selected) ? Shade.text.color : Shade.muted.color)
                        Text(session.texts("nav_more"))
                            .font(Look.font(10, .semibold, relativeTo: .caption2))
                            .lineLimit(2)
                    }
                    .foregroundStyle(navigation.more.contains(selected) ? Shade.text.color : Shade.muted.color)
                    .frame(maxWidth: .infinity, minHeight: 56)
                    .background(navigation.more.contains(selected) ? Shade.panel2.color : Color.clear)
                    .clipShape(RoundedRectangle(cornerRadius: 9))
                    .overlay(alignment: .bottom) {
                        if navigation.more.contains(selected) {
                            Shade.accent.color.frame(height: 3)
                        }
                    }
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel(session.texts("nav_more"))
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(height: 68)
        .background(Look.sidebar)
        .overlay(alignment: .top) { Shade.line.color.frame(height: 1) }
    }

    private func compactItem(_ page: Page, selected active: Bool) -> some View {
        Button {
            select(page)
        } label: {
            VStack(spacing: 3) {
                IconView(icon: page.icon, size: 20, color: active ? Shade.text.color : Shade.muted.color)
                Text(session.texts(page.title))
                    .font(Look.font(10, .semibold, relativeTo: .caption2))
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
            }
            .foregroundStyle(active ? Shade.text.color : Shade.muted.color)
            .frame(maxWidth: .infinity, minHeight: 56)
            .background(active ? Shade.panel2.color : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 9))
            .overlay(alignment: .bottom) {
                if active { Shade.accent.color.frame(height: 3) }
            }
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(session.texts(page.title))
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func rail(navigation: Navigation) -> some View {
        ScrollView {
            VStack(spacing: 0) {
                ForEach(navigation.bar, id: \.self) { page in
                    Button {
                        select(page)
                    } label: {
                        VStack(spacing: 1) {
                            IconView(icon: page.icon, size: 18,
                                     color: selected == page ? Shade.text.color : Shade.muted.color)
                            Text(session.texts(page.title))
                                .font(Look.font(9.5, .semibold, relativeTo: .caption2))
                                .lineLimit(1)
                        }
                        .foregroundStyle(selected == page ? Shade.text.color : Shade.muted.color)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(selected == page ? Shade.panel2.color : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .overlay(alignment: .leading) {
                            if selected == page { Shade.accent.color.frame(width: 3) }
                        }
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityLabel(session.texts(page.title))
                }
                if !navigation.more.isEmpty {
                    Button {
                        moreOpen.toggle()
                        accountOpen = false
                    } label: {
                        VStack(spacing: 1) {
                            IconView(icon: .moreHorizontal, size: 18,
                                     color: navigation.more.contains(selected) ? Shade.text.color : Shade.muted.color)
                            Text(session.texts("nav_more"))
                                .font(Look.font(9.5, .semibold, relativeTo: .caption2))
                                .lineLimit(1)
                        }
                        .foregroundStyle(navigation.more.contains(selected) ? Shade.text.color : Shade.muted.color)
                        .frame(maxWidth: .infinity, minHeight: 48)
                        .background(navigation.more.contains(selected) ? Shade.panel2.color : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .overlay(alignment: .leading) {
                            if navigation.more.contains(selected) { Shade.accent.color.frame(width: 3) }
                        }
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityLabel(session.texts("nav_more"))
                }
            }
            .padding(.horizontal, 5)
            .padding(.vertical, 5)
        }
        .frame(width: 64)
        .background(Look.sidebar)
        .overlay(alignment: .trailing) { Shade.line.color.frame(width: 1) }
    }

    @ViewBuilder
    private func sidebar(geometry: CGSize, navigation: Navigation) -> some View {
        let narrow = geometry.width <= 980 && geometry.width < geometry.height
        let hidden = narrow || collapsed
        let width: CGFloat = narrow ? 76 : collapsed ? 76 : 226
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: narrow ? 2 : 6) {
                    ForEach(navigation.side, id: \.self) { page in
                        Button {
                            select(page)
                        } label: {
                            if hidden {
                                VStack(spacing: 2) {
                                    IconView(icon: page.icon, size: 19,
                                             color: selected == page ? Shade.text.color : Shade.muted.color)
                                    Text(session.texts(page.title))
                                        .font(Look.font(10, .semibold, relativeTo: .caption2))
                                        .lineLimit(narrow ? 3 : 2)
                                        .multilineTextAlignment(.center)
                                }
                                .frame(maxWidth: .infinity, minHeight: 52)
                            } else {
                                HStack(spacing: 12) {
                                    IconView(icon: page.icon, size: 19,
                                             color: selected == page ? Shade.text.color : Shade.muted.color)
                                    Text(session.texts(page.title))
                                        .font(Look.font(14, .semibold))
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: 0)
                                }
                                .padding(.horizontal, 14)
                                .frame(maxWidth: .infinity, minHeight: 44)
                            }
                        }
                        .foregroundStyle(selected == page ? Shade.text.color : Shade.muted.color)
                        .background(selected == page ? Shade.panel2.color : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 9))
                        .overlay(alignment: .leading) {
                            if selected == page { Shade.accent.color.frame(width: 3) }
                        }
                        .buttonStyle(PressStyle())
                        .accessibilityLabel(session.texts(page.title))
                        .accessibilityAddTraits(selected == page ? .isSelected : [])
                    }
                }
                .padding(.horizontal, hidden ? 6 : 14)
                .padding(.top, narrow ? 20 : 24)
            }
            if !narrow {
                Button {
                    collapsed.toggle()
                    choices["sidebar-collapsed"] = collapsed ? "1" : "0"
                } label: {
                    HStack(spacing: 9) {
                        if collapsed { Spacer(minLength: 0) }
                        IconView(icon: collapsed ? .panelLeftOpen : .panelLeftClose, size: 17,
                                 color: Shade.muted.color)
                        if !collapsed {
                            Text(session.texts(collapsed ? "app_expand_menu" : "app_collapse_menu"))
                                .font(Look.font(12, .semibold, relativeTo: .caption))
                            Spacer(minLength: 0)
                        }
                        if collapsed { Spacer(minLength: 0) }
                    }
                    .frame(maxWidth: .infinity, minHeight: 44)
                    .padding(.horizontal, collapsed ? 0 : 14)
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel(session.texts(collapsed ? "app_expand_menu" : "app_collapse_menu"))
                .padding(.horizontal, collapsed ? 10 : 14)
                .padding(.bottom, 24)
            }
        }
        .frame(width: width)
        .background(Look.sidebar)
        .overlay(alignment: .trailing) { Shade.line.color.frame(width: 1) }
    }

    private func moreOverlay(geometry: CGSize, mode: LayoutMode, navigation: Navigation) -> some View {
        ZStack {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { moreOpen = false }
                .accessibilityHidden(true)
            AsTall(limit: mode == .landscape ? geometry.height - 16 : geometry.height * 0.6) {
                ScrollView {
                    VStack(spacing: 2) {
                        ForEach(navigation.more, id: \.self) { page in
                            Button {
                                moreOpen = false
                                select(page)
                            } label: {
                                HStack(spacing: 12) {
                                    IconView(icon: page.icon, size: 20,
                                             color: selected == page ? Shade.accent.color : Shade.text.color)
                                    Text(session.texts(page.title))
                                        .font(Look.font(15, .semibold))
                                        .foregroundStyle(Shade.text.color)
                                        .multilineTextAlignment(.leading)
                                        .lineLimit(2)
                                    Spacer(minLength: 0)
                                }
                                .frame(maxWidth: .infinity, minHeight: 48)
                                .padding(.horizontal, 14)
                                .background(selected == page ? Shade.panel2.color : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 9))
                            }
                            .buttonStyle(PressStyle())
                            .accessibilityLabel(session.texts(page.title))
                        }
                    }
                    .padding(6)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            .background(Look.dialog)
            .clipShape(RoundedRectangle(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Shade.line.color) }
            .shadow(color: .black.opacity(0.55), radius: 25, y: 18)
            .frame(maxWidth: mode == .landscape ? min(260, geometry.width - 82) : geometry.width - 24)
            .frame(maxWidth: .infinity, maxHeight: .infinity,
                   alignment: mode == .landscape ? .bottomLeading : .bottom)
            .padding(.leading, mode == .landscape ? 70 : 12)
            .padding(.trailing, mode == .landscape ? 12 : 12)
            .padding(.bottom, mode == .landscape ? 8 : 76)
        }
    }

    @ViewBuilder
    private func accountOverlay(geometry: CGSize, mode: LayoutMode) -> some View {
        let top: CGFloat = mode == .tablet ? 90 : mode == .landscape ? 62 : 74
        ZStack(alignment: .topTrailing) {
            Color.clear
                .contentShape(Rectangle())
                .onTapGesture { accountOpen = false }
                .accessibilityHidden(true)
            AsTall(limit: geometry.height - top - 8) {
                ScrollView {
                    VStack(spacing: 2) {
                        accountHead
                        if session.account.canSwitch {
                            accountProfiles
                        }
                        if session.canJoinParty {
                            menuButton(texts: session.texts("party_enter"), icon: .users) {
                                finishAccount()
                                browser.open(.party)
                            }
                        }
                        if session.canChangeAvatar {
                            menuButton(texts: session.texts("avatar_change"), icon: .camera) {
                                finishAccount()
                                browser.open(.avatar)
                            }
                        }
                        if session.account.opensSettings {
                            menuButton(texts: session.texts("nav_settings"), icon: .settings) {
                                finishAccount()
                                select(.settings)
                            }
                        }
                        if canSignOut {
                            menuButton(texts: session.texts("app_sign_out"), icon: .logOut) {
                                accountOpen = false
                                Task {
                                    await browser.clear()
                                    await entrance.signOut()
                                }
                            }
                        }
                    }
                    .padding(6)
                }
                .scrollBounceBehavior(.basedOnSize)
            }
            .frame(width: min(300, geometry.width - 16))
            .background(Look.dialog)
            .clipShape(RoundedRectangle(cornerRadius: 14))
            .overlay { RoundedRectangle(cornerRadius: 14).strokeBorder(Shade.line.color) }
            .shadow(color: .black.opacity(0.55), radius: 25, y: 18)
            .padding(.top, top)
            .padding(.trailing, 8)
        }
    }

    private var accountHead: some View {
        HStack(spacing: 11) {
            Face(name: session.account.name, avatar: session.account.avatar,
                 base: session.client.address.base, size: 44)
            VStack(alignment: .leading, spacing: 4) {
                Text(session.account.name)
                    .font(Look.font(13, .bold))
                    .foregroundStyle(Shade.text.color)
                    .lineLimit(1)
                if session.account.isAdmin {
                    Text(session.texts("users_administrator"))
                        .font(Look.font(10, .bold, relativeTo: .caption))
                        .foregroundStyle(Shade.muted.color)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 2)
                        .overlay { Capsule().strokeBorder(Shade.line.color) }
                }
            }
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 10)
        .padding(.top, 8)
        .padding(.bottom, 10)
        .overlay(alignment: .bottom) { Shade.line.color.frame(height: 1) }
        .padding(.bottom, 4)
    }

    @ViewBuilder
    private var accountProfiles: some View {
        if let model = accountModel {
            if accountLoaded, model.failure != nil {
                menuButton(texts: session.texts("profiles_switch"), icon: .users) {
                    openProfiles(nil)
                }
            } else if !accountLoaded {
                HStack(spacing: 8) {
                    LookSpinner()
                    Text(session.texts("common_loading"))
                        .font(Look.font(12, relativeTo: .caption))
                        .foregroundStyle(Shade.muted.color)
                }
                .padding(10)
            } else {
                let others = model.others
                ForEach(others) { profile in
                    Button {
                        openProfiles(profile.id)
                    } label: {
                        menuRow {
                            Face(name: profile.name, avatar: profile.avatar,
                                 base: session.client.address.base, size: 32)
                            Text(profile.name)
                                .font(Look.font(14))
                                .foregroundStyle(Shade.text.color)
                                .lineLimit(1)
                            if let badge = profile.badge(session.texts) {
                                if badge.shown {
                                    Text(badge.text)
                                        .font(Look.font(10, .bold, relativeTo: .caption))
                                        .foregroundStyle(Shade.muted.color)
                                }
                                if let glyph = badge.glyph {
                                    BadgeGlyph(glyph: glyph, label: badge.text)
                                        .frame(width: 16, height: 16)
                                }
                            }
                        }
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityLabel(session.texts("profiles_switch_to", profile.name))
                }
                if others.isEmpty {
                    Text(session.texts("profiles_empty"))
                        .font(Look.font(12, relativeTo: .caption))
                        .foregroundStyle(Shade.muted.color)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                }
                if model.canAdd {
                    menuButton(texts: session.texts("profiles_add_account"), icon: .plus) {
                        accountOpen = false
                        entrance.addAccount()
                    }
                }
            }
        }
    }

    private var canSignOut: Bool {
        if session.signsOutWithoutProfiles { return true }
        return accountModel?.canSignOutInMenu ?? false
    }

    private func menuButton(texts: String, icon: Icon, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            menuRow {
                IconView(icon: icon, size: 17, color: Shade.muted.color)
                Text(texts)
                    .font(Look.font(14, .semibold))
                    .foregroundStyle(Shade.text.color)
                    .lineLimit(1)
            }
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(texts)
    }

    private func menuRow<Content: View>(@ViewBuilder content: () -> Content) -> some View {
        HStack(spacing: 10) {
            content()
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, minHeight: 44)
        .padding(.horizontal, 10)
        .contentShape(Rectangle())
    }

    private func toggleAccount(geometry: CGSize) {
        accountOpen.toggle()
        moreOpen = false
        guard accountOpen, session.account.canSwitch else { return }
        accountLoaded = false
        let model = ProfilesModel(session.client, session.texts, child: session.account.isChild,
                                  switched: { entrance.switched() })
        accountModel = model
        Task {
            await model.load()
            accountLoaded = true
        }
    }

    private func finishAccount() {
        accountOpen = false
    }

    private func openProfiles(_ target: String?) {
        accountOpen = false
        profileRequest = ProfileRequest(target: target)
    }

    private func select(_ page: Page) {
        browser.open(.page(page))
    }
}

/// A scroll view as tall as what it holds, up to the limit.
private struct AsTall: Layout {
    let limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let full = subviews[0].sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: proposal.width ?? full.width, height: min(full.height, max(limit, 0)))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews[0].place(at: bounds.origin, proposal: ProposedViewSize(bounds.size))
    }
}

private enum LayoutMode: Equatable {
    case portrait, landscape, tablet

    init(width: CGFloat, height: CGFloat) {
        if width <= 980 && height <= 500 { self = .landscape }
        else if width <= 700 { self = .portrait }
        else { self = .tablet }
    }
}

private struct ProfileRequest: Identifiable {
    let id = UUID()
    let target: String?
}

private struct ProfileSheet: View {
    let entrance: Entrance
    let session: Session
    let texts: Texts
    let request: ProfileRequest
    let closed: () -> Void
    let signOut: () -> Void
    @State private var model: ProfilesModel

    init(entrance: Entrance, session: Session, texts: Texts, request: ProfileRequest,
         closed: @escaping () -> Void, signOut: @escaping () -> Void) {
        self.entrance = entrance
        self.session = session
        self.texts = texts
        self.request = request
        self.closed = closed
        self.signOut = signOut
        _model = State(initialValue: ProfilesModel(
            session.client, texts, child: session.account.isChild, asksCode: true,
            switched: { entrance.switched() }))
    }

    var body: some View {
        ProfilesPage(model: model, texts: texts, base: session.client.address.base, fullPage: false,
                     preselect: request.target, closed: closed,
                     signOut: signOut)
            .interactiveDismissDisabled(!model.canSend)
    }
}
