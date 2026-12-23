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

  /// Where the app stands on its screen, and what one of its points measures there. iOS keeps an app that must stay
  /// upright (`UIRequiresFullScreen`, portrait only) at the cover's size on the open phone: scaled to fit, in the
  /// middle, with nothing beside it. XCUITest names its frames in the app's own points all the same, while a touch
  /// counts in the screen's. Identity when they are the same, as in
  /// any app that fills the screen; nil on a device with one screen.
  static func letterbox(_ root: XCUIElementSnapshot) -> CGAffineTransform? {
    guard several, let own = root.children.first(where: { $0.elementType == .window && !$0.frame.isEmpty }),
      let on = (own as? NSObject).flatMap({ id($0) }), on != 0, let screen = XCUIScreen.screens.first(where: { id($0) == on }) else { return nil }
    let frame = own.frame
    // An image is the one thing that says how large the screen is as it is held, and it is asked anew each time: from iOS 27.3
    // the lit screen keeps its id when the phone is closed, so nothing else tells an old answer from a new one.
    let size = screen.screenshot().image.size
    guard size.width > 10, frame.origin == .zero, abs(size.width - frame.width) > 2 || abs(size.height - frame.height) > 2 else { return .identity }
    let scale = min(size.width / frame.width, size.height / frame.height)
    return CGAffineTransform(translationX: (size.width - frame.width * scale) / 2, y: (size.height - frame.height * scale) / 2).scaledBy(x: scale, y: scale)
  }
  #endif
}
