import AppKit
import OfflinePhone
import SwiftUI
import WebKit

// The Mac's half of WebBrowser (ios/App/Pages/WebPage.swift): dialogs, files and the view itself.

extension WebBrowser {
    func webView(_ webView: WKWebView, runJavaScriptAlertPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async {
        guard isShown, belongs else { return }
        await Dialogs.say(message, close: session.texts("common_close"), over: webView.window)
    }

    func webView(_ webView: WKWebView, runJavaScriptConfirmPanelWithMessage message: String, initiatedByFrame frame: WKFrameInfo) async -> Bool {
        guard isShown, belongs else { return false }
        return await Dialogs.confirm(message, yes: session.texts("pair_inspect"), no: session.texts("common_cancel"), over: webView.window)
    }

    func webView(_ webView: WKWebView, runJavaScriptTextInputPanelWithPrompt prompt: String, defaultText: String?,
                 initiatedByFrame frame: WKFrameInfo) async -> String? {
        guard isShown, belongs else { return nil }
        return await Dialogs.type(prompt, defaultText, yes: session.texts("pair_inspect"), no: session.texts("common_cancel"), over: webView.window)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        guard isShown, belongs else { return nil }
        return await Dialogs.files(parameters, over: webView.window)
    }
}

extension WebBrowser: WKDownloadDelegate {
    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        await Dialogs.destination(suggestedFilename, over: webView.window)
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        // Not choosing a place for the file is no failure.
        if (error as NSError).code != NSURLErrorCancelled { failDownload(download) }
    }
}

struct WebSurface: NSViewRepresentable {
    let browser: WebBrowser
    let shown: Bool

    func makeNSView(context: Context) -> WKWebView { browser.webView }

    func updateNSView(_ webView: WKWebView, context: Context) {
        webView.setAccessibilityHidden(!shown)
        guard shown, webView.window?.firstResponder === webView.window else { return }
        webView.window?.makeFirstResponder(webView)
    }
}
