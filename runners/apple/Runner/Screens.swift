// Which screen the app is on. A foldable iPhone has two and lights one at a time. XCUITest's main screen is the cover
// whatever the hinge does up to iOS 27.2, where an image of it is black once the phone is open, and the lit one from
// 27.3; on both a point of the app resolved against the application misses on the inner screen. The app's window
// knows its own screen; the id is XCUITest's and not public API, and a runner whose XCUITest lacks it takes the main
// screen, as on a device that has only one.

import XCTest

enum Screens {
  #if os(iOS)
  /// Fixed for a device, and asked of it once: every other device has one screen and pays nothing more.
  private static let several = XCUIScreen.screens.count > 1

  private static func id(_ object: NSObject) -> Int? {
    guard object.responds(to: NSSelectorFromString("displayID")) else { return nil }
    return (object.value(forKey: "displayID") as? NSNumber)?.intValue
  }

  /// The app's window and its screen, on a device with several. Asked anew each time: the hinge moves the app
  /// between calls.
  static func window(of app: XCUIApplication) -> (element: XCUIElement, screen: XCUIScreen, display: Int)? {
    guard several else { return nil }
    let window = app.windows.firstMatch
    // Only a snapshot of the window names its screen: the live element answers 0.
    guard window.exists, let shot = try? window.snapshot() as? NSObject, let on = id(shot), on != 0, let screen = XCUIScreen.screens.first(where: { id($0) == on }) else { return nil }
    return (window, screen, on)
  }

  /// What the app covers on its screen, on a device with several, from its tree: its window's frame. The
  /// application's own frame keeps the cover's upright shape on the wide inner screen, and everything right of it (and
  /// the keyboard, wider than it) would count as off the screen.
  static func frame(in root: XCUIElementSnapshot) -> CGRect? {
    guard several else { return nil }
    return root.children.first { n in
      guard n.elementType == .window, !n.frame.isEmpty, let on = (n as? NSObject).flatMap({ id($0) }) else { return false }
      return on != 0
    }?.frame
  }
  #endif
}
