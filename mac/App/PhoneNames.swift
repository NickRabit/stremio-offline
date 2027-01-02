import AppKit
import SwiftUI

// The pages shared with the iPhone app (ios/App) are compiled here as they are. What they name and a Mac does not have
// is given its nearest meaning here, so that those files stay the phone's own.

typealias UIImage = NSImage
typealias UITextContentType = NSTextContentType

extension NSImage {
    convenience init(cgImage: CGImage) { self.init(cgImage: cgImage, size: .zero) }
}

extension Image {
    init(uiImage: NSImage) { self.init(nsImage: uiImage) }
}

@MainActor
final class UIPasteboard {
    static let general = UIPasteboard()

    var string: String? {
        get { NSPasteboard.general.string(forType: .string) }
        set {
            NSPasteboard.general.clearContents()
            if let newValue { NSPasteboard.general.setString(newValue, forType: .string) }
        }
    }
}

enum UIAccessibility {
    enum Notification { case announcement }

    @MainActor
    static func post(notification: Notification, argument: String) {
        NSAccessibility.post(element: NSApp.mainWindow as Any, notification: .announcementRequested,
                             userInfo: [.announcement: argument, .priority: NSAccessibilityPriorityLevel.high.rawValue])
    }
}

/// A Mac has one size of text.
struct UIFontMetrics {
    init(forTextStyle: UIFont.TextStyle) {}
    func scaledValue(for size: CGFloat) -> CGFloat { size }
}

enum UIFont {
    enum TextStyle {
        case largeTitle, title1, title2, title3, headline, subheadline, body, callout, footnote, caption1, caption2
    }
}

enum UIKeyboardType { case `default`, numberPad, URL }

struct TextInputAutocapitalization {
    static let never = Self(), sentences = Self(), words = Self(), characters = Self()
}

extension View {
    func keyboardType(_ type: UIKeyboardType) -> some View { self }
    func textInputAutocapitalization(_ kind: TextInputAutocapitalization?) -> some View { self }
}
