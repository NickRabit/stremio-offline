import AppKit
import OfflineMac

@MainActor
final class Menus: NSObject {
    private static let project = URL(string: "https://github.com/NickRabit/stremio-offline")
    private weak var shell: Shell?
    private var drawn = ""

    func install(_ shell: Shell) {
        self.shell = shell
        update(shell)
    }

    /// Only what changed is drawn again: a menu that is open would close.
    func update(_ shell: Shell) {
        let state = shell.state, current = shell.isConnected ? state.connection?.target : nil
        let now = "\(state.locale)|\(state.profiles)|\(String(describing: current))|\(shell.localInUse)|\(shell.childLocked)"
        guard now != drawn else { return }
        drawn = now
        NSApp.mainMenu = menu(shell, current)
    }

    private func menu(_ shell: Shell, _ current: Target?) -> NSMenu {
        let open = !shell.childLocked
        let main = NSMenu()
        add(main, DeskWords.app, [
            system("About %@", #selector(NSApplication.orderFrontStandardAboutPanel(_:))), .separator(),
            own("menu.settings", ",", on: open) { $0.openSettings() }, .separator(),
            services(), .separator(),
            system("Hide %@", #selector(NSApplication.hide(_:)), "h"),
            system("Hide Others", #selector(NSApplication.hideOtherApplications(_:)), "h", [.command, .option]),
            system("Show All", #selector(NSApplication.unhideAllApplications(_:))), .separator(),
            system("Quit %@", #selector(NSApplication.terminate(_:)), "q"),
        ])
        add(main, DeskWords.system("Edit"), [
            system("Undo", Selector(("undo:")), "z"), system("Redo", Selector(("redo:")), "z", [.command, .shift]), .separator(),
            system("Cut", #selector(NSText.cut(_:)), "x"), system("Copy", #selector(NSText.copy(_:)), "c"),
            system("Paste", #selector(NSText.paste(_:)), "v"), system("Select All", #selector(NSText.selectAll(_:)), "a"),
        ])
        add(main, DeskWords.text("menu.view"), [
            own("menu.reload", "r") { $0.reload() },
        ])
        let local = own("window.thisMac", on: open) { shell in Task { await shell.connect(.local) } }
        local.state = current == .local ? .on : .off
        let saved = shell.state.profiles.map { profile in
            let item = Item(profile.name) { [weak shell] in Task { await shell?.connect(.profile(profile.id)) } }
            item.state = current == .profile(profile.id) ? .on : .off
            item.isEnabled = open
            return item
        }
        add(main, DeskWords.text("menu.server"), [local] + saved + [
            .separator(),
            own("menu.reconnect", "r", [.command, .shift]) { $0.reconnect() },
            own("menu.serverSettings", on: open) { $0.openSettings() },
            own("menu.recoverAccount", on: open && shell.localInUse) { $0.openSettings() },
        ])
        NSApp.windowsMenu = add(main, DeskWords.system("Window"), [
            system("Minimize", #selector(NSWindow.performMiniaturize(_:)), "m"), system("Zoom", #selector(NSWindow.performZoom(_:))),
            system("Close Window", #selector(NSWindow.performClose(_:)), "w"), .separator(),
            system("Bring All to Front", #selector(NSApplication.arrangeInFront(_:))),
        ])
        NSApp.helpMenu = add(main, DeskWords.system("Help"), [own("menu.project") { _ in if let project = Self.project { NSWorkspace.shared.open(project) } }])
        return main
    }

    @discardableResult private func add(_ main: NSMenu, _ title: String, _ items: [NSMenuItem]) -> NSMenu {
        let menu = NSMenu(title: title), item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
        menu.autoenablesItems = false
        menu.items = items
        // The system's own commands know whether they can be used; ours are told.
        if !items.contains(where: { $0 is Item && !$0.isEnabled }) { menu.autoenablesItems = true }
        item.submenu = menu
        main.addItem(item)
        return menu
    }

    private func system(_ key: String, _ action: Selector, _ letter: String = "", _ keys: NSEvent.ModifierFlags = .command) -> NSMenuItem {
        let item = NSMenuItem(title: DeskWords.system(key), action: action, keyEquivalent: letter)
        item.keyEquivalentModifierMask = keys
        return item
    }

    private func own(_ key: String, _ letter: String = "", _ keys: NSEvent.ModifierFlags = .command, on: Bool = true, _ act: @escaping @MainActor (Shell) -> Void) -> NSMenuItem {
        let item = Item(DeskWords.text(key), letter) { [weak shell] in if let shell { act(shell) } }
        item.keyEquivalentModifierMask = keys
        item.isEnabled = on
        return item
    }

    private func services() -> NSMenuItem {
        let item = NSMenuItem(title: DeskWords.system("Services"), action: nil, keyEquivalent: ""), menu = NSMenu()
        item.submenu = menu
        NSApp.servicesMenu = menu
        return item
    }
}

private final class Item: NSMenuItem {
    private let act: @MainActor () -> Void

    init(_ title: String, _ letter: String = "", _ act: @escaping @MainActor () -> Void) {
        self.act = act
        super.init(title: title, action: #selector(run), keyEquivalent: letter)
        target = self
    }

    required init(coder: NSCoder) { fatalError("not from a file") }

    @objc private func run() { MainActor.assumeIsolated { act() } }
}
