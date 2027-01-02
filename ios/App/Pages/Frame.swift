import OfflineCore
import OfflinePhone
import SwiftUI
import UIKit

struct InsideFrame: View {
    private static let display = SharedLight { UIApplication.shared.isIdleTimerDisabled = $0 }
    let entrance: Entrance
    let session: Session
    let choices: Choices
    let shown: Bool
    let coordinator: FrameCoordinator
    let notice: OfflineStripNotice?
    let closeNotice: () -> Void
    @Binding var scanned: ScannedCode?
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @StateObject private var browser: WebBrowser
    @State private var moreOpen = false
    @State private var accountOpen = false
    @State private var accountModel: ProfilesModel?
    @State private var accountLoaded = false
    @State private var profileRequest: ProfileRequest?

    init(entrance: Entrance, session: Session, choices: Choices, shown: Bool,
         initialQuery: String?, coordinator: FrameCoordinator,
         notice: OfflineStripNotice?, closeNotice: @escaping () -> Void, scanned: Binding<ScannedCode?>) {
        self.entrance = entrance
        self.session = session
        self.choices = choices
        self.shown = shown
        self.coordinator = coordinator
        (self.notice, self.closeNotice) = (notice, closeNotice)
        _scanned = scanned
        let navigation = Navigation(account: session.account, preferences: session.preferences,
                                    restricted: session.server.restricted, pocket: session.pocket)
        let start = navigation.start
        _browser = StateObject(wrappedValue: WebBrowser(session, start: start,
                                                        collapsed: choices["sidebar-collapsed"] == "1",
                                                        initialQuery: initialQuery, shown: shown,
                                                        entrance: entrance, coordinator: coordinator))
    }

    var body: some View {
        GeometryReader { geometry in
            let safe = geometry.safeAreaInsets
            // The web measures the whole window, so the same width must choose the same layout here.
            let window = CGSize(width: geometry.size.width + safe.leading + safe.trailing,
                                height: geometry.size.height + safe.top + safe.bottom)
            let mode = LayoutMode(window), scale = browser.bars.scale
            let size = CGSize(width: geometry.size.width / scale, height: geometry.size.height / scale)
            let navigation = Navigation(account: session.account, preferences: session.preferences,
                                        restricted: session.server.restricted, pocket: session.pocket)
            ZStack(alignment: .topLeading) {
                if shown {
                    WindowButtons { browser.windowButtons = $0 }.ignoresSafeArea().accessibilityHidden(true)
                }
                WebSurface(browser: browser, shown: shown,
                           takesEdge: shown && browser.loaded && !browser.offline && !moreOpen && !accountOpen)
                    .opacity(browser.offline || !browser.loaded ? 0 : 1)
                    .allowsHitTesting(shown && !browser.offline)
                    .accessibilityHidden(!shown || browser.offline)
                    .ignoresSafeArea()
                ZStack(alignment: .topLeading) {
                    // Not on the whole frame: said outside, "not hidden" would uncover the bars a player hides.
                    besideWeb.padding(mode.bars(sidebar(window))).accessibilityHidden(!shown)
                    strip(mode: mode).padding(mode.bars(sidebar(window)))
                    navigationBars(window: window, mode: mode, navigation: navigation, safe: safe)
                    if moreOpen { moreOverlay(geometry: size, mode: mode, navigation: navigation) }
                    if accountOpen { accountOverlay(geometry: size, mode: mode) }
                }
                .frame(width: size.width, height: size.height)
                .scaleEffect(scale, anchor: .topLeading)
            }
            .statusBarHidden(playing && mode != .portrait)
        }
        .ignoresSafeArea(.keyboard)
        .opacity(shown ? 1 : 0)
        .allowsHitTesting(shown)
        .background { if playing { Color.black.ignoresSafeArea() } else { Look.pageBackground } }
        .onChange(of: collapsed) { _, collapsed in choices["sidebar-collapsed"] = collapsed ? "1" : "0" }
        .onChange(of: moreOpen || accountOpen) { _, open in
            // The bars take a tap for a moment more while the player is opening over them.
            if open, playing { (moreOpen, accountOpen) = (false, false) } else if open { browser.closeMenus() }
        }
        .onChange(of: moreOpen || accountOpen || profileRequest != nil) { _, open in
            browser.menuOpen = open
            coordinator.coverChanged(for: browser)
        }
        .onChange(of: browser.cover) { _, cover in
            if cover != nil { (moreOpen, accountOpen) = (false, false) }
            coordinator.coverChanged(for: browser)
        }
        .persistentSystemOverlays(playing ? .hidden : .automatic)
        .task(id: FrameRun(shown: shown, active: phase == .active)) {
            guard shown, phase == .active else { return }
            #if DEBUG
            if !session.pocket, let paths = ProcessInfo.processInfo.environment["ATV_KEEP"] {
                session.keeper?.keep(paths.components(separatedBy: "|").map { ["kind": "library", "path": .string($0)] })
            }
            #endif
            await session.readAccount()
            await readProfiles()
            while !Task.isCancelled {
                await session.watchServer()
                do { try await Task.sleep(for: session.pocket || session.server.away ? .seconds(10) : Session.serverEvery) } catch { return }
            }
        }
        .task(id: FrameRun(shown: shown, active: phase == .active)) {
            guard shown, phase == .active else { return }
            guard let keeper = session.keeper else { return }
            let page = UUID()
            let light = DisplayLight(keeper, setLight: { Self.display.set($0, for: page) }, sleepUntil: { until in
                let delay = until.timeIntervalSinceNow
                if delay > 0 { try await Task.sleep(for: .seconds(delay)) }
            })
            await light.run()
        }
        .onAppear { activate(); openScanned() }
        .onChange(of: shown) { _, _ in activate(); openScanned() }
        .onChange(of: scanned) { _, _ in openScanned() }
        .onDisappear {
            browser.closeTelevision()
            coordinator.retire(browser)
        }
        .sheet(item: Binding(
            get: { shown ? profileRequest : nil },
            set: { profileRequest = $0 }
        )) { request in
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
        .fullScreenCover(item: Binding(
            get: { shown ? browser.television : nil },
            set: { _ in }
        )) { play in
            TelevisionPage(play: play, session: session)
        }
    }

    /// Without the server there is nobody to ask about the code, so it waits for it.
    private func openScanned() {
        guard shown, !session.pocket, let code = scanned else { return }
        scanned = nil
        guard code.isValid else { return }
        (moreOpen, accountOpen) = (false, false)
        browser.open(scanned: code.query)
    }

    private func activate() {
        browser.setShown(shown)
        coordinator.show(browser, shown: shown)
    }

    private func navigationBars(window: CGSize, mode: LayoutMode, navigation: Navigation,
                                safe: EdgeInsets) -> some View {
        let folded = browser.folded && mode != .tablet
        return VStack(spacing: 0) {
            topBar(geometry: window, mode: mode, navigation: navigation, safe: safe)
                .modifier(Veil(cover: browser.cover, away: folded || !shown))
                .offset(y: folded ? -mode.top - safe.top : 0)
                .zIndex(1)
            switch mode {
            case .tablet:
                sidebar(geometry: window, navigation: navigation)
                    .modifier(Veil(cover: browser.cover, away: !shown))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
            case .landscape:
                rail(navigation: navigation)
                    .modifier(Veil(cover: browser.cover, away: !shown))
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                    .padding(.top, folded ? -mode.top : 0)
            case .portrait:
                Spacer(minLength: 0)
                bottomBar(navigation: navigation)
                    .modifier(Veil(cover: browser.cover, away: !shown))
            }
        }
        .animation(reduceMotion ? nil : .timingCurve(0.22, 0.7, 0.26, 1, duration: 0.34), value: folded)
    }

    private func narrow(_ size: CGSize) -> Bool { size.width <= 980 && size.width < size.height }

    private func sidebar(_ size: CGSize) -> CGFloat { narrow(size) || collapsed ? 76 : 226 }

    private var selected: Page? { browser.bars.selected }

    private var collapsed: Bool { browser.bars.collapsed }

    private func litMore(_ navigation: Navigation) -> Bool { selected.map(navigation.more.contains) ?? false }

    private var playing: Bool { browser.cover == .player }

    /// Says that the server is away or that the pages were changed, over the top edge of the page.
    private func strip(mode: LayoutMode) -> some View {
        let folded = browser.folded && mode != .tablet
        return ZStack(alignment: .top) {
            Color.clear.allowsHitTesting(false)
            if let notice, browser.cover == nil {
                OfflineStrip(texts: session.texts, notice: notice, watchOffline: watchOffline,
                             close: notice.kind == .offer ? nil : closeNotice)
                    .offset(y: folded ? -mode.top : 0)
                    .transition(reduceMotion ? .opacity : .move(edge: .top).combined(with: .opacity))
            }
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.16) : .easeOut(duration: 0.22), value: notice?.id)
        .animation(reduceMotion ? nil : .timingCurve(0.22, 0.7, 0.26, 1, duration: 0.34), value: folded)
    }

    /// What the app shows in the page's place, or over it.
    private var besideWeb: some View {
        ZStack {
            if !browser.loaded, !browser.offline {
                VStack(spacing: 26) {
                    LookSpinner()
                    if browser.slow, savedHere {
                        LookButton(title: session.texts("pocket_watch_offline"), icon: .hardDrive, action: watchOffline)
                            .frame(maxWidth: 320)
                            .transition(.opacity)
                    }
                }
                .padding(24)
                .animation(reduceMotion ? nil : .easeOut(duration: 0.2), value: browser.slow)
            }
            if browser.offline {
                OfflinePage(address: session.client.address.base, texts: session.texts,
                            retry: { Task { await browser.retry() } },
                            watch: savedHere ? watchOffline : nil,
                            changeServer: session.account.isChild ? nil : { entrance.changeServer() })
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
    private func topBar(geometry: CGSize, mode: LayoutMode, navigation: Navigation,
                        safe: EdgeInsets) -> some View {
        let inset: CGFloat = mode == .tablet ? 28 : mode == .landscape ? 14 : 15
        HStack(spacing: mode == .tablet ? 14 : 8) {
            Button {
                select(navigation.start)
            } label: {
                brand(mode, width: geometry.width)
            }
            .buttonStyle(PressStyle())
            .frame(minHeight: 44)
            .accessibilityLabel(session.texts(navigation.brandLabel))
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
                    searchButton(words: mode != .portrait)
                }
                serverState(mode: mode)
                Button {
                    toggleAccount(geometry: geometry)
                } label: {
                    Face(name: session.account.name, avatar: session.account.avatar,
                         client: session.client, size: 36)
                        .frame(width: 44, height: 44)
                        .background(accountOpen ? Shade.panel2.color : Color.clear)
                        .clipShape(Circle())
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel(session.texts("account_menu"))
                .accessibilityValue(session.account.name)
            }
        }
        .padding(.leading, max(inset - safe.leading, browser.windowButtons / browser.bars.scale, 0))
        .padding(.trailing, max(inset - safe.trailing, 0))
        .frame(height: mode.top)
        .background(Color(rgb: 0x0b0e13, alpha: 0.91))
        .background(.ultraThinMaterial)
        .overlay(alignment: .bottom) { Shade.line.color.frame(height: 1).ignoresSafeArea(edges: .horizontal) }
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

    private func searchButton(words: Bool) -> some View {
        Button { select(.search) } label: {
            HStack(spacing: 8) {
                IconView(icon: .search, size: 16, color: Shade.text.color)
                if words {
                    Text(session.texts("search_all_open"))
                        .font(Look.font(11, .bold, relativeTo: .caption))
                        .foregroundStyle(Shade.text.color)
                        .lineLimit(1)
                }
            }
            .padding(.horizontal, words ? 13 : 9)
            .frame(minHeight: 34)
            .background(Shade.panel2.color)
            .clipShape(RoundedRectangle(cornerRadius: 8))
            .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Shade.line.color) }
            // Drawn as on the web, but as easy to hit as any other button.
            .padding(.vertical, 5)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(session.texts("search_all_open"))
    }

    private func brandName(size: CGFloat) -> some View {
        let parts = appName.split(separator: " ", maxSplits: 1).map(String.init)
        return HStack(spacing: 4) {
            Text(verbatim: parts.first ?? appName).foregroundStyle(Shade.text.color)
            if parts.count > 1 { Text(verbatim: parts[1]).foregroundStyle(Shade.accent.color) }
        }
        .font(Look.font(size, .bold, relativeTo: .title3))
        .lineLimit(1)
    }

    private var appName: String {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? ""
    }

    @ViewBuilder
    private func serverState(mode: LayoutMode) -> some View {
        let reachability = session.server.reachability
        if session.pocket, session.serverIsBack {
            stateButton(session.texts("pocket_back_to_server"), Shade.green.color, action: backToServer)
        } else if savedHere, browser.slow, browser.loaded, entrance.offer != .device {
            stateButton(session.texts("pocket_watch_offline"), Shade.red.color, action: watchOffline)
        } else if notice?.kind == .offer, reachability == .offline {
            // The strip says it.
        } else if mode == .tablet || reachability != .online {
            let label = switch reachability {
            case .offline: session.texts("tv_offline_title")
            case .noInternet: session.texts("app_server_no_internet")
            case .online: session.texts("app_server_online")
            }
            let tone = reachability == .online ? Shade.green.color : Shade.red.color
            stateLabel(label, tone)
                .accessibilityElement(children: .combine)
                .accessibilityLabel(label)
        }
    }

    private func stateButton(_ label: String, _ tone: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            stateLabel(label, tone)
                .padding(.horizontal, 10)
                .frame(minHeight: 34)
                .background(Shade.panel2.color)
                .clipShape(RoundedRectangle(cornerRadius: 8))
                .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Shade.line.color) }
                .padding(.vertical, 5)
                .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(label)
    }

    private func stateLabel(_ label: String, _ tone: Color) -> some View {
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
    }

    /// Something in this device plays without the server.
    private var savedHere: Bool {
        guard !session.pocket, let keeper = session.keeper else { return false }
        return keeper.titles.contains(where: keeper.store.plays)
    }

    private func watchOffline() {
        accountOpen = false
        Task { await entrance.openPocket() }
    }

    private func backToServer() {
        accountOpen = false
        Task { await entrance.leavePocket() }
    }

    private func bottomBar(navigation: Navigation) -> some View {
        HStack(spacing: 0) {
            ForEach(navigation.bar, id: \.self) { page in
                compactItem(page.icon, session.texts(page.title), badge: browser.bars.badge(page),
                            on: selected == page) { select(page) }
            }
            if !navigation.more.isEmpty {
                compactItem(.moreHorizontal, session.texts("nav_more"), badge: browser.bars.following,
                            on: litMore(navigation)) {
                    moreOpen.toggle()
                    accountOpen = false
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(height: LayoutMode.bottom)
        .background(Look.sidebar)
        .overlay(alignment: .top) { Shade.line.color.frame(height: 1) }
    }

    private func compactItem(_ icon: Icon, _ title: String, badge: Int, on: Bool,
                             action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 3) {
                IconView(icon: icon, size: 19, color: on ? Shade.text.color : Shade.muted.color)
                    .overlay(alignment: .topLeading) {
                        Badge(count: badge, small: true).fixedSize().offset(x: 18, y: -5)
                    }
                Text(title)
                    // The bar has one height, so its words grow only as far as the longest of them fits.
                    .font(.system(size: min(12.5, UIFontMetrics(forTextStyle: .caption2).scaledValue(for: 10)), weight: .bold))
                    .lineLimit(title.contains(" ") ? 2 : 1)
                    .minimumScaleFactor(0.7)
                    .multilineTextAlignment(.center)
            }
            .foregroundStyle(on ? Shade.text.color : Shade.muted.color)
            .frame(maxWidth: .infinity, minHeight: 43)
            .modifier(Lit(on: on, edge: .bottom))
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(title)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    private func rail(navigation: Navigation) -> some View {
        GeometryReader { geometry in
            ScrollView {
                VStack(spacing: 0) {
                    ForEach(navigation.bar, id: \.self) { page in
                        railItem(page.icon, session.texts(page.title), badge: browser.bars.badge(page),
                                 on: selected == page) { select(page) }
                    }
                    if !navigation.more.isEmpty {
                        railItem(.moreHorizontal, session.texts("nav_more"), badge: browser.bars.following,
                                 on: litMore(navigation)) {
                            moreOpen.toggle()
                            accountOpen = false
                        }
                    }
                }
                .padding(.horizontal, 5)
                .padding(.vertical, 5)
                .frame(minHeight: geometry.size.height)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .frame(width: LayoutMode.rail)
        .background(Look.sidebar)
        .overlay(alignment: .trailing) { Shade.line.color.frame(width: 1).ignoresSafeArea(edges: .bottom) }
    }

    private func railItem(_ icon: Icon, _ title: String, badge: Int, on: Bool,
                          action: @escaping () -> Void) -> some View {
        Button(action: action) {
            VStack(spacing: 1) {
                IconView(icon: icon, size: 18, color: on ? Shade.text.color : Shade.muted.color)
                    .overlay(alignment: .topLeading) {
                        Badge(count: badge, small: true).fixedSize().offset(x: 18, y: -5)
                    }
                Text(title)
                    .font(Look.font(9.5, .bold, relativeTo: .caption2))
                    .lineLimit(1)
            }
            .foregroundStyle(on ? Shade.text.color : Shade.muted.color)
            .frame(maxWidth: .infinity, minHeight: 44, maxHeight: .infinity)
            .modifier(Lit(on: on, edge: .leading))
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel(title)
        .accessibilityAddTraits(on ? .isSelected : [])
    }

    @ViewBuilder
    private func sidebar(geometry: CGSize, navigation: Navigation) -> some View {
        let narrow = narrow(geometry)
        // As the web: the menu goes before the addon count.
        let short = geometry.height / browser.bars.scale <= 770
        VStack(spacing: 0) {
            ScrollView {
                VStack(spacing: 6) {
                    ForEach(navigation.side, id: \.self) { page in
                        Button {
                            select(page)
                        } label: {
                            let badge = browser.bars.badge(page)
                            let icon = IconView(icon: page.icon, size: 19,
                                                color: selected == page ? Shade.text.color : Shade.muted.color)
                            if narrow {
                                VStack(spacing: 2) {
                                    icon
                                    Text(session.texts(page.title))
                                        .font(Look.font(10, .bold, relativeTo: .caption2))
                                        .lineLimit(3)
                                        .multilineTextAlignment(.center)
                                }
                                .padding(.vertical, 9)
                                .padding(.horizontal, 2)
                                .frame(maxWidth: .infinity, minHeight: 49)
                                .overlay(alignment: .topTrailing) { Badge(count: badge).padding(3) }
                            } else if collapsed {
                                icon
                                    .frame(maxWidth: .infinity, minHeight: 41)
                                    .overlay(alignment: .topTrailing) { Badge(count: badge).padding(3) }
                            } else {
                                HStack(spacing: 12) {
                                    icon
                                    Text(session.texts(page.title))
                                        .font(Look.font(16, .bold))
                                        .lineLimit(2)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: 0)
                                    Badge(count: badge)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 6)
                                .frame(maxWidth: .infinity, minHeight: 42)
                            }
                        }
                        .foregroundStyle(selected == page ? Shade.text.color : Shade.muted.color)
                        .modifier(Lit(on: selected == page, edge: .leading))
                        .buttonStyle(PressStyle())
                        .accessibilityLabel(session.texts(page.title))
                        .accessibilityAddTraits(selected == page ? .isSelected : [])
                    }
                }
                .padding(.horizontal, narrow ? 6 : collapsed ? 10 : 14)
                .padding(.top, narrow ? 20 : 24)
            }
            if !narrow {
                VStack(spacing: 10) {
                    Button {
                        browser.toggleSidebar()
                    } label: {
                        HStack(spacing: 8) {
                            IconView(icon: collapsed ? .panelLeftOpen : .panelLeftClose, size: 17,
                                     color: Shade.muted.color)
                            if !collapsed {
                                Text(session.texts("app_collapse_menu"))
                                    .font(Look.font(11, .bold, relativeTo: .caption))
                                    .foregroundStyle(Shade.muted.color)
                                Spacer(minLength: 0)
                            }
                        }
                        .padding(.horizontal, collapsed ? 0 : 15)
                        .frame(maxWidth: .infinity, minHeight: 39)
                        .overlay { RoundedRectangle(cornerRadius: 8).strokeBorder(Shade.line.color) }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityLabel(session.texts(collapsed ? "app_expand_menu" : "app_collapse_menu"))
                    if browser.bars.showsAddons, !collapsed, !short { addonState }
                }
                .padding(.horizontal, collapsed ? 10 : 14)
                .padding(.bottom, 24)
            }
        }
        .frame(width: sidebar(geometry))
        .background(Look.sidebar)
        .overlay(alignment: .trailing) { Shade.line.color.frame(width: 1).ignoresSafeArea(edges: .bottom) }
    }

    private var addonState: some View {
        VStack(alignment: .leading, spacing: 7) {
            Text(session.texts("app_active_addons"))
                .font(Look.font(9, relativeTo: .caption2))
                .foregroundStyle(Shade.muted.color)
            HStack(alignment: .lastTextBaseline) {
                Text(verbatim: browser.bars.addons.map(String.init) ?? "–")
                    .font(Look.font(22, .bold, relativeTo: .title2))
                    .foregroundStyle(Shade.text.color)
                Spacer(minLength: 4)
                Text(session.texts("app_catalogs_and_sources"))
                    .font(Look.font(10, relativeTo: .caption2))
                    .foregroundStyle(Shade.muted.color)
            }
        }
        .padding(15)
        .background(Shade.panel.color)
        .clipShape(RoundedRectangle(cornerRadius: 11))
        .overlay { RoundedRectangle(cornerRadius: 11).strokeBorder(Shade.line.color) }
        .accessibilityElement(children: .combine)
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
                                    IconView(icon: page.icon, size: 17,
                                             color: selected == page ? Shade.accent.color : Shade.text.color)
                                    Text(session.texts(page.title))
                                        .font(Look.font(16, .semibold))
                                        .foregroundStyle(Shade.text.color)
                                        .multilineTextAlignment(.leading)
                                        .lineLimit(2)
                                    Spacer(minLength: 0)
                                    Badge(count: browser.bars.badge(page))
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
                        if savedHere {
                            menuButton(texts: session.texts("pocket_watch_offline"), icon: .hardDrive, action: watchOffline)
                        }
                        if session.pocket, session.serverIsBack {
                            menuButton(texts: session.texts("pocket_back_to_server"), icon: .refreshCw, action: backToServer)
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
                 client: session.client, size: 44)
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 7) { accountName }
                VStack(alignment: .leading, spacing: 4) { accountName }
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
    private var accountName: some View {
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

    @ViewBuilder
    private var accountProfiles: some View {
        if let model = accountModel {
            if accountLoaded, model.failure != nil {
                menuButton(texts: session.texts("profiles_switch"), icon: .users) {
                    openProfiles(nil)
                }
            } else {
                let others = model.others
                ForEach(others) { profile in
                    Button {
                        openProfiles(profile.id)
                    } label: {
                        menuRow {
                            Face(name: profile.name, avatar: profile.avatar,
                                 client: session.client, size: 32)
                            Text(profile.name)
                                .font(Look.font(16, .bold))
                                .foregroundStyle(Shade.text.color)
                                .lineLimit(1)
                            if let badge = profile.badge(session.texts) {
                                if badge.shown {
                                    Text(badge.text)
                                        .font(Look.font(10, .bold, relativeTo: .caption))
                                        .foregroundStyle(Shade.muted.color)
                                }
                                if let glyph = badge.glyph {
                                    BadgeGlyph(glyph: glyph, label: badge.text, size: 16)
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
        } else {
            HStack(spacing: 8) {
                LookSpinner()
                Text(session.texts("common_loading"))
                    .font(Look.font(12, relativeTo: .caption))
                    .foregroundStyle(Shade.muted.color)
            }
            .padding(10)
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
                    .font(Look.font(16, .bold))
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
        if accountOpen { Task { await readProfiles() } }
    }

    /// Read ahead, so that the menu does not grow under a finger.
    private func readProfiles() async {
        guard session.account.canSwitch else { return }
        let model = ProfilesModel(session.client, session.texts, child: session.account.isChild,
                                  leaving: { entrance.leaving() }, switched: { entrance.switched() })
        await model.load()
        if model.failure == nil || !accountLoaded { (accountModel, accountLoaded) = (model, true) }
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

@MainActor
final class FrameCoordinator: ObservableObject {
    private weak var entrance: Entrance?
    private weak var shownBrowser: WebBrowser?
    private var held = false
    private var waiting: Session?
    private var busy = false
    private var checking = false
    private var checkAgain = false
    private var retry: Task<Void, Never>?

    init(entrance: Entrance) {
        self.entrance = entrance
    }

    func show(_ browser: WebBrowser, shown: Bool) {
        guard shown else { return }
        shownBrowser = browser
        if browser.cover == .player {
            waiting = nil
            busy = false
            retry?.cancel()
            setHeld(true)
        } else if busy || checking {
            requestCheck()
        } else {
            setHeld(false)
        }
    }

    func retire(_ browser: WebBrowser) {
        guard shownBrowser === browser else { return }
        shownBrowser = nil
        waiting = nil
        busy = false
        retry?.cancel()
        retry = nil
        setHeld(false)
    }

    func coverChanged(for browser: WebBrowser) {
        guard shownBrowser === browser else { return }
        if browser.cover == .player {
            waiting = nil
            busy = false
            retry?.cancel()
            retry = nil
            setHeld(true)
        } else if busy || checking {
            requestCheck()
        } else {
            setHeld(false)
        }
    }

    func ready(_ session: Session) {
        guard let entrance, entrance.arriving === session else { return }
        waiting = session
        busy = false
        retry?.cancel()
        retry = nil
        if shownBrowser?.cover == .player {
            setHeld(true)
        } else {
            requestCheck()
        }
    }

    func failed(_ session: Session) {
        guard entrance?.arriving === session else { return }
        entrance?.failed(session)
    }

    private func requestCheck() {
        guard let browser = shownBrowser else { return }
        if checking {
            checkAgain = true
            return
        }
        guard browser.cover != .player else {
            waiting = nil
            setHeld(true)
            return
        }
        checking = true
        let target = waiting
        Task { @MainActor [weak self, weak browser] in
            let answer = await browser?.asksToLeave() ?? .free
            guard let self else { return }
            self.checked(answer, target: target, browser: browser)
        }
    }

    private func checked(_ answer: PageLeave, target: Session?, browser: WebBrowser?) {
        checking = false
        guard let browser, shownBrowser === browser else {
            checkAgain = false
            return
        }
        let live = (waiting ?? target).map { entrance?.arriving === $0 } ?? false
        if browser.cover == .player {
            waiting = nil
            busy = false
            retry?.cancel()
            retry = nil
            setHeld(true)
        } else if checkAgain, live || busy {
            // Something opened or closed while the page was answering.
            checkAgain = false
            requestCheck()
            return
        } else if answer.busy, live || busy {
            waiting = nil
            busy = true
            setHeld(true)
            scheduleRetry()
        } else {
            let wasBusy = busy
            let waiting = waiting ?? target
            self.waiting = nil
            busy = false
            retry?.cancel()
            retry = nil
            if let waiting, entrance?.arriving === waiting {
                setHeld(false)
                entrance?.arrived(waiting, stand: answer.stand)
            } else if wasBusy {
                setHeld(false)
            }
        }
        checkAgain = false
    }

    private func scheduleRetry() {
        retry?.cancel()
        retry = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            guard let self, !Task.isCancelled, self.busy else { return }
            self.requestCheck()
        }
    }

    private func setHeld(_ value: Bool) {
        guard held != value else { return }
        held = value
        entrance?.held(value)
    }
}

private struct FrameRun: Hashable {
    let shown: Bool
    let active: Bool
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

/// The web lays a dialog or a player over its bars, and a question only darkens them.
private struct Veil: ViewModifier {
    let cover: Cover?
    var away = false

    func body(content: Content) -> some View {
        content
            .overlay(Color(rgb: 0x030507, alpha: cover == .question ? 0.78 : 0))
            .opacity(cover == nil || cover == .question ? 1 : 0)
            .allowsHitTesting(cover == nil)
            .accessibilityHidden(cover != nil || away)
    }
}

enum LayoutMode: Equatable {
    case portrait, landscape, tablet

    init(_ window: CGSize) {
        if window.width <= 980 && window.height <= 500 { self = .landscape }
        else if window.width <= 700 { self = .portrait }
        else { self = .tablet }
    }

    static let bottom: CGFloat = 68
    static let rail: CGFloat = 64

    var top: CGFloat { self == .tablet ? 82 : self == .landscape ? 54 : 66 }

    /// What the bars take from the page.
    func bars(_ sidebar: CGFloat) -> EdgeInsets {
        switch self {
        case .portrait: EdgeInsets(top: top, leading: 0, bottom: Self.bottom, trailing: 0)
        case .landscape: EdgeInsets(top: top, leading: Self.rail, bottom: 0, trailing: 0)
        case .tablet: EdgeInsets(top: top, leading: sidebar, bottom: 0, trailing: 0)
        }
    }
}

/// The destination that is open: a panel with the accent along one edge, following its corners.
private struct Lit: ViewModifier {
    let on: Bool
    let edge: Edge

    func body(content: Content) -> some View {
        let shape = RoundedRectangle(cornerRadius: 9)
        content
            .background {
                if on {
                    shape.fill(Shade.accent.color)
                        .overlay {
                            shape.fill(Shade.panel2.color)
                                .offset(x: edge == .leading ? 3 : 0, y: edge == .bottom ? -3 : 0)
                        }
                        .clipShape(shape)
                }
            }
            .contentShape(shape)
    }
}

/// Downloads under way, new episodes. The web hides the number from a screen reader, so does this.
private struct Badge: View {
    let count: Int
    var small = false

    var body: some View {
        if count > 0 {
            Text(verbatim: String(count))
                .font(Look.font(small ? 9 : 10, .bold, relativeTo: .caption2))
                .foregroundStyle(Shade.text.color)
                .padding(.horizontal, small ? 4 : 7)
                .padding(.vertical, small ? 1 : 2)
                .background(Color(rgb: 0x2a3340))
                .clipShape(Capsule())
                .accessibilityHidden(true)
        }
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
            leaving: { entrance.leaving() }, switched: { entrance.switched() }))
    }

    var body: some View {
        ProfilesPage(model: model, texts: texts, fullPage: false,
                     preselect: request.target, closed: closed,
                     signOut: signOut)
            .interactiveDismissDisabled(model.isBusy)
    }
}
