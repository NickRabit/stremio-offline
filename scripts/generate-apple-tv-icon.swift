#!/usr/bin/env swift
// Draws the layered icon and the top shelf pictures of the Apple TV app into its asset catalogue.
import AppKit

let catalogue = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("apple-tv/App/Assets.xcassets")
let brand = NSGradient(starting: NSColor(srgbRed: 1, green: 91 / 255, blue: 56 / 255, alpha: 1), ending: NSColor(srgbRed: 168 / 255, green: 60 / 255, blue: 121 / 255, alpha: 1))!

func write(_ value: Any, to directory: URL) throws {
    try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    try JSONSerialization.data(withJSONObject: value, options: [.prettyPrinted, .sortedKeys]).write(to: directory.appendingPathComponent("Contents.json"))
}
let info: [String: Any] = ["author": "xcode", "version": 1]

func picture(_ width: Int, _ height: Int, opaque: Bool, to file: URL, draw: (NSRect) -> Void) throws {
    let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: width, pixelsHigh: height, bitsPerSample: 8, samplesPerPixel: opaque ? 3 : 4,
                                  hasAlpha: !opaque, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 32)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    draw(NSRect(x: 0, y: 0, width: width, height: height))
    NSGraphicsContext.restoreGraphicsState()
    try bitmap.representation(using: .png, properties: [:])!.write(to: file)
}

func title(in area: NSRect, size: CGFloat, y: CGFloat) {
    let name = "Stremio Offline" as NSString, words: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: size, weight: .semibold), .foregroundColor: NSColor.white]
    name.draw(at: NSPoint(x: area.midX - name.size(withAttributes: words).width / 2, y: y), withAttributes: words)
}

/// The ring and the triangle in the middle of `area`, as high as `size`.
func mark(in area: NSRect, size: CGFloat) {
    NSColor.white.set()
    let ring = NSBezierPath(ovalIn: NSRect(x: area.midX - size / 2, y: area.midY - size / 2, width: size, height: size))
    ring.lineWidth = size * 0.08
    ring.stroke()
    let play = NSBezierPath()
    play.move(to: NSPoint(x: area.midX - size * 0.12, y: area.midY - size * 0.225))
    play.line(to: NSPoint(x: area.midX + size * 0.26, y: area.midY))
    play.line(to: NSPoint(x: area.midX - size * 0.12, y: area.midY + size * 0.225))
    play.close()
    play.fill()
}

func set(_ name: String, _ sizes: [(scale: Int, width: Int, height: Int)], opaque: Bool, in directory: URL, draw: (NSRect) -> Void) throws {
    let images: [[String: Any]] = sizes.map { ["idiom": "tv", "scale": "\($0.scale)x", "filename": "\(name)@\($0.scale)x.png"] }
    try write(["images": images, "info": info], to: directory)
    for one in sizes { try picture(one.width, one.height, opaque: opaque, to: directory.appendingPathComponent("\(name)@\(one.scale)x.png"), draw: draw) }
}

let icon = catalogue.appendingPathComponent("Icon.brandassets")
try? FileManager.default.removeItem(at: icon)
try write(["info": info], to: catalogue)
try write(["assets": [
    ["idiom": "tv", "role": "primary-app-icon", "size": "1280x768", "filename": "Store.imagestack"],
    ["idiom": "tv", "role": "primary-app-icon", "size": "400x240", "filename": "Home.imagestack"],
    ["idiom": "tv", "role": "top-shelf-image", "size": "1920x720", "filename": "Shelf.imageset"],
    ["idiom": "tv", "role": "top-shelf-image-wide", "size": "2320x720", "filename": "Wide.imageset"],
], "info": info], to: icon)

for (name, sizes) in [("Store", [(1, 1280, 768)]), ("Home", [(1, 400, 240), (2, 800, 480)])] {
    let stack = icon.appendingPathComponent("\(name).imagestack")
    try write(["layers": [["filename": "Front.imagestacklayer"], ["filename": "Back.imagestacklayer"]], "info": info], to: stack)
    for layer in ["Front", "Back"] { try write(["info": info], to: stack.appendingPathComponent("\(layer).imagestacklayer")) }
    try set("front", sizes, opaque: false, in: stack.appendingPathComponent("Front.imagestacklayer/Content.imageset")) { area in
        mark(in: area.offsetBy(dx: 0, dy: area.height * 0.12), size: area.height * 0.44)
        title(in: area, size: area.height * 0.145, y: area.height * 0.11)
    }
    try set("back", sizes, opaque: true, in: stack.appendingPathComponent("Back.imagestacklayer/Content.imageset")) { brand.draw(in: $0, angle: -45) }
}
for (name, width) in [("Shelf", 1920), ("Wide", 2320)] {
    try set("shelf", [(1, width, 720), (2, width * 2, 1440)], opaque: true, in: icon.appendingPathComponent("\(name).imageset")) { area in
        let unit = area.height / 720
        NSColor(srgbRed: 11 / 255, green: 14 / 255, blue: 19 / 255, alpha: 1).setFill()
        area.fill()
        let square = NSRect(x: area.midX - 130 * unit, y: 320 * unit, width: 260 * unit, height: 260 * unit)
        brand.draw(in: NSBezierPath(roundedRect: square, xRadius: 74 * unit, yRadius: 74 * unit), angle: -45)
        mark(in: square, size: 171 * unit)
        title(in: area, size: 66 * unit, y: 180 * unit)
    }
}
