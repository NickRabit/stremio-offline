import AppKit
import OfflineMac
import UniformTypeIdentifiers
import WebKit

/// A page of the app itself: the welcome, the errors, the settings or a short message (web/src/desktop). Only these get
/// `window.stremioShell`, and nothing else is ever loaded into their views.
@MainActor
final class ShellPage: NSObject {
    enum Kind: String { case main, settings, toast }

    let webView: WKWebView
    private let kind: Kind
    private weak var shell: Shell?
    private var ready = false
    private var last: ShellState?
    private static let start = "shell://app/desktop.html"

    init(_ kind: Kind, shell: Shell) {
        (self.kind, self.shell) = (kind, shell)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(ShellFiles(), forURLScheme: "shell")
        configuration.userContentController.addUserScript(WKUserScript(source: Self.script(kind), injectionTime: .atDocumentStart, forMainFrameOnly: true))
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
        configuration.userContentController.addScriptMessageHandler(Asked(self), contentWorld: .page, name: "shell")
        webView.navigationDelegate = self
        webView.underPageBackgroundColor = .ground
        // Without it a page is white until it is drawn, and a message would have a box around it.
        webView.setValue(false, forKey: "drawsBackground")
        #if DEBUG
        webView.isInspectable = true
        #endif
        load()
    }

    func load() {
        ready = false
        if let url = URL(string: Self.start + "?view=" + kind.rawValue) { webView.load(URLRequest(url: url)) }
    }

    func push(_ state: ShellState) {
        guard ready, state != last else { return }
        last = state
        webView.callAsyncJavaScript("window.__stremioShellState?.(JSON.parse(state))", arguments: ["state": Self.json(state)], in: nil, in: .page, completionHandler: nil)
    }

    fileprivate static func json(_ value: some Encodable) -> String { (try? JSONEncoder().encode(value)).map { String(decoding: $0, as: UTF8.self) } ?? "null" }

    private static func script(_ kind: Kind) -> String {
        """
        (() => {
          const ask = async (name, input = null) => {
            const answer = await window.webkit.messageHandlers.shell.postMessage({ name, input: JSON.stringify(input) });
            return answer === null ? undefined : JSON.parse(answer);
          };
          const tell = (name) => (input) => { ask(name, input).catch(() => {}); };
          const listeners = new Set();
          Object.defineProperty(window, "__stremioShellState", { value: (state) => { for (const listener of listeners) listener(state); } });
          const names = ["connect", "cancelSetup", "saveProfile", "deleteProfile", "probe", "setLocalSettings", "restartLocal", "recoverAccount",
            "setAppPrefs", "setLocale", "pickFolder", "prepareDownloadDir", "resetLocal"];
          const told = ["openUpdate", "openSettings", "toastAction", "dismissToast", "copyText"];
          window.stremioShell = Object.freeze({
            version: 1,
            view: "\(kind.rawValue)",
            getState: () => ask("getState"),
            onState: (listener) => { listeners.add(listener); return () => listeners.delete(listener); },
            ...Object.fromEntries(names.map((name) => [name, (input) => ask(name, input)])),
            ...Object.fromEntries(told.map((name) => [name, tell(name)])),
          });
        })();
        """
    }

    fileprivate struct Refused: LocalizedError {
        let why: String
        var errorDescription: String? { "shell: " + why }
    }

    /// The answer as JSON; nothing where the page waits for nothing.
    fileprivate func answer(_ message: WKScriptMessage) async throws -> String? {
        guard message.webView === webView, message.frameInfo.isMainFrame, message.frameInfo.request.url?.scheme == "shell",
              let shell, let body = message.body as? [String: Any], let name = body["name"] as? String else { throw Refused(why: "unexpected sender") }
        let input = (body["input"] as? String).flatMap { try? JSONSerialization.jsonObject(with: Data($0.utf8), options: .fragmentsAllowed) }
        let fields = input as? [String: Any] ?? [:]
        // A child may only go on where it is.
        guard !shell.childLocked || Self.openToChild.contains(name) else { throw Refused(why: "a child account cannot change the app") }
        switch name {
        case "getState":
            ready = true
            shell.push()
            last = shell.state
            return Self.json(shell.state)
        case "connect":
            guard let target = Self.target(fields) else { throw Refused(why: "invalid target") }
            guard shell.mayConnect(target) else { throw Refused(why: "a child account cannot change the server") }
            await shell.connect(target)
        case "cancelSetup": await shell.cancelSetup()
        case "saveProfile":
            return Self.json(await shell.save(id: (fields["id"] as? String).flatMap { $0.isEmpty ? nil : $0 }, name: fields["name"] as? String, origin: fields["origin"] as? String))
        case "deleteProfile": return Self.json(["ok": await shell.delete(input as? String)])
        case "probe":
            switch await shell.probeTyped(input as? String) {
            case .success(let found): return Self.json(ShellProbeResult.success(found))
            case .failure(let reason): return Self.json(ShellProbeResult.failure(reason))
            }
        case "setLocalSettings":
            guard let settings = LocalSettings.parse(fields) else { return Self.json(["ok": false, "restartNeeded": false]) }
            let done = await shell.save(settings)
            return Self.json(["ok": done.ok, "restartNeeded": done.restartNeeded])
        case "restartLocal": return Self.json(["ok": await shell.restartLocal()])
        case "recoverAccount":
            return Self.json(Self.words(await shell.recover(fields["username"] as? String ?? "", fields["password"] as? String ?? "", fields["recoveryKey"] as? String ?? "")))
        case "setAppPrefs":
            guard fields.count == 2, let login = fields["openAtLogin"] as? Bool, let updates = fields["checkUpdates"] as? Bool else { return Self.json(["ok": false]) }
            return Self.json(["ok": shell.setPrefs(AppPrefs(openAtLogin: login, checkUpdates: updates))])
        case "setLocale":
            let choice = input as? String
            guard choice == nil || ShellLocale(rawValue: choice ?? "") != nil else { throw Refused(why: "invalid locale") }
            shell.setLocale(choice.flatMap(ShellLocale.init))
        case "pickFolder":
            let from = (input as? String).flatMap { $0.hasPrefix("/") ? $0 : nil }
            return Self.json(await Dialogs.folder(title: nil, from: from, over: webView.window))
        case "prepareDownloadDir":
            switch await shell.prepareFolder(input as? String) {
            case .ok(let dir, _): return Self.json(Prepared(ok: true, dir: dir))
            case .failure(let reason): return Self.json(Prepared(ok: false, reason: reason.rawValue))
            }
        case "resetLocal":
            guard let downloads = fields["deleteDownloads"] as? Bool, let servers = fields["forgetServers"] as? Bool else { throw Refused(why: "invalid reset options") }
            let done = await shell.reset(deleteDownloads: downloads, forgetServers: servers, over: webView.window)
            return Self.json(["ok": done.ok, "cancelled": done.cancelled, "downloadsKept": done.downloadsKept])
        case "openSettings": shell.openSettings()
        case "toastAction": if let id = input as? Int { shell.act(onToast: id) }
        case "dismissToast": if let id = input as? Int { shell.dismiss(toast: id) }
        case "copyText":
            guard let text = input as? String, text.utf16.count <= 10_000 else { break }
            NSPasteboard.general.clearContents()
            NSPasteboard.general.setString(text, forType: .string)
        case "openUpdate": break
        default: throw Refused(why: "unknown request")
        }
        return nil
    }

    private static let openToChild: Set<String> = ["getState", "connect", "toastAction", "dismissToast", "copyText"]

    private struct Prepared: Encodable { let ok: Bool; var dir: String?; var reason: String? }

    private static func target(_ fields: [String: Any]) -> Target? {
        if fields["kind"] as? String == "local" { return .local }
        guard fields["kind"] as? String == "profile", let id = fields["id"] as? String, !id.isEmpty, id.count <= MAX_TARGET_ID else { return nil }
        return .profile(id)
    }

    private static func words(_ recovered: Shell.Recovered) -> [String: String?] {
        switch recovered {
        case .invalid: ["outcome": "invalid"]
        case .invalidKey: ["outcome": "invalid-key"]
        case .unknownAccount: ["outcome": "unknown-account"]
        case .unavailable: ["outcome": "unavailable"]
        case .weakPassword(let reason): reason.map { ["outcome": "weak-password", "reason": $0] } ?? ["outcome": "weak-password"]
        case .result(let result): ["outcome": result.outcome.rawValue, "username": result.username]
        }
    }
}

extension ShellPage: WKNavigationDelegate {
    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.request.url?.absoluteString.hasPrefix(Self.start) == true && action.targetFrame?.isMainFrame == true ? .allow : .cancel
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { load() }
}

/// The content controller holds its handler, and would hold the page with it.
private final class Asked: NSObject, WKScriptMessageHandlerWithReply {
    weak var page: ShellPage?

    init(_ page: ShellPage) { self.page = page }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) async -> (Any?, String?) {
        guard let page else { return (nil, "shell: closed") }
        do { return (try await page.answer(message) ?? NSNull(), nil) } catch { return (nil, error.localizedDescription) }
    }
}

/// The files of the app's own pages.
private final class ShellFiles: NSObject, WKURLSchemeHandler {
    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        guard let url = task.request.url, url.host() == "app" else { return task.didFailWithError(URLError(.badURL)) }
        let root = Parts.shell.resolvingSymlinksInPath().path(percentEncoded: false)
        let file = Parts.shell.appending(path: url.path(percentEncoded: false)).standardizedFileURL.resolvingSymlinksInPath()
        guard file.path(percentEncoded: false).hasPrefix(root), let data = try? Data(contentsOf: file) else { return task.didFailWithError(URLError(.fileDoesNotExist)) }
        let type = file.pathExtension == "js" ? "text/javascript" : UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
        task.didReceive(URLResponse(url: url, mimeType: type, expectedContentLength: data.count, textEncodingName: "utf-8"))
        task.didReceive(data)
        task.didFinish()
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {}
}

extension NSColor {
    static let ground = NSColor(srgbRed: 11 / 255, green: 14 / 255, blue: 19 / 255, alpha: 1)
}
