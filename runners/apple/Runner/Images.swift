// Screen images reduced on the device: a downscaled JPEG, a brightness grid for visual comparison, and
// per-frame brightness and motion for media checks. Rectangles come in screen points.

import CoreText
import ImageIO
import UIKit
import XCTest

enum Images {
  /// The app's window, where the screen's own screenshot is empty: on visionOS it is 1×1, and a visual check
  /// would always match. Set for each command that takes an image.
  static var window: XCUIElement?

  /// The screen the app is on when it is not the main one (an open foldable). Set for each command that takes an image.
  static var lit: XCUIScreen?

  /// visionOS reports element bounds in a space of its own, not as places on the window's image.
  static func checkRegions(_ any: Bool) throws {
    if any && window != nil { throw RunnerError("a part of the window cannot be picked out on visionOS: element bounds are not places on its image — check the whole window") }
  }

  /// The bitmap the way it is looked at: a foldable's inner screen hands it over lying on its side, with the turn only
  /// in the image's orientation, which `cgImage` leaves out.
  private static func upright(_ image: UIImage) -> UIImage {
    #if os(iOS)
    guard image.imageOrientation != .up else { return image }
    let format = UIGraphicsImageRendererFormat()
    format.scale = image.scale
    format.opaque = true
    return UIGraphicsImageRenderer(size: image.size, format: format).image { _ in image.draw(at: .zero) }
    #else
    return image
    #endif
  }

  private static func screen() -> (cg: CGImage, points: CGSize) {
    let image = window?.screenshot().image ?? (lit ?? XCUIScreen.main).screenshot().image
    guard let cg = upright(image).cgImage else { fatalError("screenshot has no bitmap") }
    return (cg, image.size)
  }

  /// Greyscale bitmap of `rect` (pixels of `cg`) drawn into `cols`×`rows`, masks (pixels) blacked out first.
  private static func grey(_ cg: CGImage, crop: CGRect? = nil, cols: Int, rows: Int, masks: [CGRect] = []) throws -> [UInt8] {
    var source = cg
    if let crop {
      guard let c = cg.cropping(to: crop.intersection(CGRect(x: 0, y: 0, width: cg.width, height: cg.height))) else { throw RunnerError("bounds outside the screen") }
      source = c
    }
    if !masks.isEmpty {
      guard let ctx = CGContext(data: nil, width: source.width, height: source.height, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { throw RunnerError("no bitmap context") }
      ctx.draw(source, in: CGRect(x: 0, y: 0, width: source.width, height: source.height))
      ctx.setFillColor(CGColor(red: 0, green: 0, blue: 0, alpha: 1))
      // CoreGraphics counts y from the bottom.
      for m in masks { ctx.fill(CGRect(x: m.minX, y: CGFloat(source.height) - m.maxY, width: m.width, height: m.height)) }
      guard let masked = ctx.makeImage() else { throw RunnerError("mask failed") }
      source = masked
    }
    var px = [UInt8](repeating: 0, count: cols * rows)
    let ok = px.withUnsafeMutableBytes { raw -> Bool in
      guard let ctx = CGContext(data: raw.baseAddress, width: cols, height: rows, bitsPerComponent: 8, bytesPerRow: cols, space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
      ctx.interpolationQuality = .medium
      ctx.draw(source, in: CGRect(x: 0, y: 0, width: cols, height: rows))
      return true
    }
    if !ok { throw RunnerError("no grey context") }
    return px
  }

  private static func toPixels(_ r: CGRect, _ scale: CGFloat) -> CGRect {
    CGRect(x: r.minX * scale, y: r.minY * scale, width: r.width * scale, height: r.height * scale)
  }

  /// Downscaled with CoreGraphics and encoded with ImageIO: UIKit's renderer does not exist on watchOS.
  /// With `marks` (boxes in screen points and their refs) each is framed and labelled on the image (set-of-marks).
  static func jpeg(scale: Double, quality: Double, marks: [(box: CGRect, label: String)]? = nil) throws -> [String: Any] {
    if marks?.isEmpty == false { try checkRegions(true) }
    let (cg, points) = screen()
    let w = max(1, Int(Double(cg.width) * scale))
    let h = max(1, Int(Double(cg.height) * scale))
    guard let ctx = CGContext(data: nil, width: w, height: h, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue) else { throw RunnerError("no bitmap context") }
    ctx.interpolationQuality = .medium
    ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
    if let marks { Marks.draw(marks, in: ctx, width: w, height: h, perPoint: CGFloat(w) / max(1, points.width)) }
    guard let small = ctx.makeImage() else { throw RunnerError("downscale failed") }
    let out = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(out, "public.jpeg" as CFString, 1, nil) else { throw RunnerError("no jpeg encoder") }
    CGImageDestinationAddImage(dest, small, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
    if !CGImageDestinationFinalize(dest) { throw RunnerError("jpeg encoding failed") }
    var r: [String: Any] = ["width": w, "height": h, "jpeg": (out as Data).base64EncodedString()]
    if let marks { r["marked"] = marks.count }
    return r
  }

  static func fingerprint(cols: Int, masks: [CGRect]) throws -> [String: Any] {
    try checkRegions(!masks.isEmpty)
    let (cg, points) = screen()
    let scale = CGFloat(cg.width) / max(1, points.width)
    let rows = max(1, Int(Double(cols) * Double(points.height) / Double(points.width)))
    let grid = try grey(cg, cols: cols, rows: rows, masks: masks.map { toPixels($0, scale) })
    return ["cols": cols, "rows": rows, "width": Int(points.width), "height": Int(points.height), "grid": grid.map { Int($0) }]
  }

  static func frames(bounds: CGRect?, count: Int, interval: TimeInterval, size: Int) throws -> [String: Any] {
    try checkRegions(bounds != nil)
    var luma: [Double] = []
    var diff: [Double] = []
    var grids: [[Int]] = []
    var prev: [UInt8]?
    for i in 0..<max(1, count) {
      if i > 0 { Thread.sleep(forTimeInterval: interval) }
      let (cg, points) = screen()
      let scale = CGFloat(cg.width) / max(1, points.width)
      let px = try grey(cg, crop: bounds.map { toPixels($0, scale) }, cols: size, rows: size)
      luma.append(Double(px.reduce(0) { $0 + Int($1) }) / Double(px.count))
      // The grid itself too: the host cuts it into tiles, so a change in one corner is not lost in the mean.
      grids.append(px.map { Int($0) })
      if let p = prev { diff.append(Double(zip(px, p).reduce(0) { $0 + abs(Int($1.0) - Int($1.1)) }) / Double(px.count)) }
      prev = px
    }
    return ["luma": luma, "diff": diff, "cols": size, "rows": size, "grids": grids]
  }
}

/// Refs drawn on a screenshot: a frame round each box and its label in the top-left corner, in one of four colours
/// so neighbours tell apart. With CoreGraphics and CoreText alone, as UIKit's drawing does not exist on watchOS.
enum Marks {
  static func draw(_ marks: [(box: CGRect, label: String)], in ctx: CGContext, width: Int, height: Int, perPoint: CGFloat) {
    let colours: [CGColor] = [CGColor(red: 0.9, green: 0, blue: 0.49, alpha: 1), CGColor(red: 0, green: 0.39, blue: 0.86, alpha: 1), CGColor(red: 0, green: 0.53, blue: 0.35, alpha: 1), CGColor(red: 0.76, green: 0.32, blue: 0, alpha: 1)]
    let size = max(11, CGFloat(width) / 32)
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, size, nil)
    let white = CGColor(red: 1, green: 1, blue: 1, alpha: 1)
    ctx.setLineWidth(max(2, CGFloat(width) / 360))
    for (i, m) in marks.enumerated() {
      let colour = colours[i % colours.count]
      // CoreGraphics counts y from the bottom.
      let r = CGRect(x: m.box.minX * perPoint, y: CGFloat(height) - m.box.maxY * perPoint, width: m.box.width * perPoint, height: m.box.height * perPoint)
      ctx.setStrokeColor(colour)
      ctx.stroke(r)
      let line = CTLineCreateWithAttributedString(NSAttributedString(string: m.label, attributes: [NSAttributedString.Key(kCTFontAttributeName as String): font, NSAttributedString.Key(kCTForegroundColorAttributeName as String): white]))
      let textWidth = CTLineGetTypographicBounds(line, nil, nil, nil)
      let tag = CGRect(x: r.minX, y: r.maxY - size - 2, width: textWidth + 4, height: size + 2)
      ctx.setFillColor(colour)
      ctx.fill(tag)
      ctx.textPosition = CGPoint(x: tag.minX + 2, y: tag.minY + CTFontGetDescent(font) + 1)
      CTLineDraw(line, ctx)
    }
  }

  /// Marks as the host sends them: `[{b: [minX, minY, maxX, maxY], t: ref}]`.
  static func parse(_ any: Any?) -> [(box: CGRect, label: String)]? {
    guard let list = any as? [[String: Any]] else { return nil }
    return list.compactMap { m in
      guard let b = m["b"] as? [Double], b.count == 4 else { return nil }
      return (CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1]), m["t"] as? String ?? "")
    }
  }
}
