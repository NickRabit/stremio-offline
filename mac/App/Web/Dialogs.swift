import AppKit
import WebKit

/// What a page may ask the system for, the same for every web view of the app.
@MainActor
enum Dialogs {
    static func say(_ message: String, close: String, over window: NSWindow?) async {
        _ = await ask(message, buttons: [close], over: window)
    }

    static func confirm(_ message: String, yes: String, no: String, over window: NSWindow?) async -> Bool {
        await ask(message, buttons: [yes, no], over: window) == .alertFirstButtonReturn
    }

    static func type(_ message: String, _ text: String?, yes: String, no: String, over window: NSWindow?) async -> String? {
        let field = NSTextField(frame: NSRect(x: 0, y: 0, width: 260, height: 24))
        field.stringValue = text ?? ""
        return await ask(message, buttons: [yes, no], field: field, over: window) == .alertFirstButtonReturn ? field.stringValue : nil
    }

    static func ask(_ message: String, detail: String = "", style: NSAlert.Style = .informational, buttons: [String],
                    field: NSView? = nil, over window: NSWindow?) async -> NSApplication.ModalResponse {
        let alert = NSAlert()
        (alert.messageText, alert.informativeText, alert.alertStyle, alert.accessoryView) = (message, detail, style, field)
        for (number, title) in buttons.enumerated() {
            let button = alert.addButton(withTitle: title)
            if number > 0, number == buttons.count - 1 { button.keyEquivalent = "\u{1b}" }
        }
        if let field { alert.window.initialFirstResponder = field }
        guard let window, window.isVisible else { return alert.runModal() }
        return await alert.beginSheetModal(for: window)
    }

    static func files(_ asked: WKOpenPanelParameters, over window: NSWindow?) async -> [URL]? {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = asked.allowsMultipleSelection
        panel.canChooseDirectories = asked.allowsDirectories
        return await run(panel, over: window) == .OK ? panel.urls : nil
    }

    static func folder(title: String?, from: String?, over window: NSWindow?) async -> String? {
        let panel = NSOpenPanel()
        (panel.canChooseFiles, panel.canChooseDirectories, panel.canCreateDirectories) = (false, true, true)
        if let title { panel.message = title }
        if let from { panel.directoryURL = URL(fileURLWithPath: from, isDirectory: true) }
        return await run(panel, over: window) == .OK ? panel.url?.path(percentEncoded: false).droppingLastSlash : nil
    }

    /// Where a file from a page is to be saved.
    static func destination(_ name: String, over window: NSWindow?) async -> URL? {
        let panel = NSSavePanel()
        panel.nameFieldStringValue = (name as NSString).lastPathComponent
        panel.directoryURL = URL.downloadsDirectory
        guard await run(panel, over: window) == .OK, let url = panel.url else { return nil }
        // The person has just agreed to replace it, and a download does not write over a file.
        try? FileManager.default.removeItem(at: url)
        return url
    }

    private static func run(_ panel: NSSavePanel, over window: NSWindow?) async -> NSApplication.ModalResponse {
        guard let window, window.isVisible else { return panel.runModal() }
        return await panel.beginSheetModal(for: window)
    }
}

extension String {
    var droppingLastSlash: String { count > 1 && hasSuffix("/") ? String(dropLast()) : self }
}
