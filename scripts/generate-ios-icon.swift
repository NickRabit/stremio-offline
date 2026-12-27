#!/usr/bin/env swift
// Draws web/public/favicon.svg to the edges, because iOS rounds the corners itself.
import AppKit

let folder = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("ios/App/Assets.xcassets/AppIcon.appiconset")
let side = 1024, unit = CGFloat(side) / 56
let space = CGColorSpace(name: CGColorSpace.sRGB)!
let page = CGContext(data: nil, width: side, height: side, bitsPerComponent: 8, bytesPerRow: 0, space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!
page.translateBy(x: 0, y: CGFloat(side))
page.scaleBy(x: unit, y: -unit)
page.translateBy(x: -4, y: -4)
func color(_ hex: Int) -> CGColor { CGColor(colorSpace: space, components: [16, 8, 0].map { CGFloat(hex >> $0 & 255) / 255 } + [1])! }
let shade = CGGradient(colorsSpace: space, colors: [color(0xFF5B38), color(0xA83C79)] as CFArray, locations: [0, 1])!
page.drawLinearGradient(shade, start: CGPoint(x: 8, y: 4), end: CGPoint(x: 56, y: 60), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
page.translateBy(x: 32, y: 32)
page.scaleBy(x: 1.5, y: 1.5)
page.setStrokeColor(color(0xF1F4F8))
page.setFillColor(color(0xF1F4F8))
page.setLineWidth(2)
page.setLineCap(.round)
page.setLineJoin(.round)
page.strokeEllipse(in: CGRect(x: -10, y: -10, width: 20, height: 20))
page.addLines(between: [CGPoint(x: -2, y: -4), CGPoint(x: 4, y: 0), CGPoint(x: -2, y: 4)])
page.closePath()
page.drawPath(using: .fillStroke)
try NSBitmapImageRep(cgImage: page.makeImage()!).representation(using: .png, properties: [:])!.write(to: folder.appendingPathComponent("icon.png"))
