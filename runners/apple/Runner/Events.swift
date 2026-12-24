// Touches synthesized as one event record, the way XCUITest builds them inside `tap()`, without what `tap()` does
// around it: resolving the coordinate against a fresh snapshot of the app and waiting for the app to idle before and
// after. The classes are XCUITest's own and not public API (WebDriverAgent and Maestro drive them the same way); a
// runner whose XCUITest lacks them taps through `XCUICoordinate`.

import ObjectiveC
import XCTest

enum Events {
  private static let pathClass: AnyClass? = NSClassFromString("XCPointerEventPath")
  private static let recordClass: AnyClass? = NSClassFromString("XCSynthesizedEventRecord")

  /// Whether this XCUITest has everything a synthesized touch needs.
  static let available: Bool = {
    guard let path = pathClass, let record = recordClass else { return false }
    return ["initForTouchAtPoint:offset:", "liftUpAtOffset:"].allSatisfy { path.instancesRespond(to: NSSelectorFromString($0)) }
      && ["initWithName:interfaceOrientation:", "addPointerEventPath:", "synthesizeWithError:"].allSatisfy { record.instancesRespond(to: NSSelectorFromString($0)) }
  }()

  /// A new, uninitialised instance (`alloc`), owned by the caller, which initialises it with an `init…` method.
  private static func alloc(_ cls: AnyClass) -> NSObject {
    (cls as AnyObject).perform(NSSelectorFromString("alloc")).takeRetainedValue() as! NSObject
  }

  private static func method<T>(_ object: NSObject, _ name: String, as _: T.Type) -> (T, Selector) {
    let selector = NSSelectorFromString(name)
    return (unsafeBitCast(object.method(for: selector), to: T.self), selector)
  }

  /// One finger: down at `point`, lifted `hold` seconds later.
  private static func touch(_ point: CGPoint, hold: TimeInterval) -> NSObject {
    typealias Start = @convention(c) (NSObject, Selector, CGPoint, Double) -> NSObject
    typealias Lift = @convention(c) (NSObject, Selector, Double) -> Void
    let blank = alloc(pathClass!)
    let (start, startSel) = method(blank, "initForTouchAtPoint:offset:", as: Start.self)
    let path = start(blank, startSel, point, 0)
    let (lift, liftSel) = method(path, "liftUpAtOffset:", as: Lift.self)
    lift(path, liftSel, hold)
    return path
  }

  /// `UIInterfaceOrientation.portrait`, spelled out: the type is unavailable on tvOS, where the runner builds too. The
  /// record is always made upright, its points turned by `upright`.
  private static let portrait = 1

  #if os(iOS)
  /// Which way the interface lies on the screen (`UIInterfaceOrientation`'s numbers), for an app whose frame is `wide` or
  /// not. The device's own orientation does not tell: an app that allows landscape only is drawn on its side on a phone
  /// held upright, on whichever side it allows or was last on, and an app that does not turn stays as it was on a turned
  /// one. The app's `interfaceOrientation` (XCUITest's own, not public API) tells at no cost, but a runner that has just
  /// started can read portrait there until XCUITest has heard from the device: when it does not fit the frame, the
  /// screen's image, which says how it is turned, decides (about 70 ms).
  private static func side(of app: XCUIApplication, wide: Bool, on screen: XCUIScreen) -> Int {
    let told = app.responds(to: NSSelectorFromString("interfaceOrientation")) ? (app.value(forKey: "interfaceOrientation") as? NSNumber)?.intValue ?? 0 : 0
    let device = XCUIDevice.shared.orientation
    let fits = wide ? told == landscapeRight || told == landscapeLeft : told == upsideDown || device != .portraitUpsideDown
    if fits { return told }
    let image = screen.screenshot().image
    switch image.imageOrientation {
    case .left: return landscapeRight
    case .right: return landscapeLeft
    case .down: return upsideDown
    // An upright image of a tall screen: a wide window on it (an iPad's) is not turned.
    case _ where !wide || image.size.width <= image.size.height: return portrait
    // A wide image that names no turn: the device's own, or the side iOS puts such an app on by default.
    default: return device == .landscapeRight ? landscapeLeft : landscapeRight
    }
  }

  private static let (upsideDown, landscapeRight, landscapeLeft) = (2, 3, 4)
  #endif

  /// A point of the app's screen, as the tree gives it, where it lies on the upright screen: turned as the interface is
  /// (`side`), when the app's frame is turned with it.
  private static func upright(_ p: CGPoint, in app: XCUIApplication, frame: CGRect?, on screen: XCUIScreen) -> CGPoint {
    #if os(iOS)
    // The app's frame from its last tree when there is one: asking the app snapshots all of it, which fails on a
    // tree too deep for one snapshot.
    let f = frame ?? app.frame
    let wide = f.width > f.height
    switch side(of: app, wide: wide, on: screen) {
    case landscapeRight where wide: return CGPoint(x: f.height - p.y, y: p.x)
    case landscapeLeft where wide: return CGPoint(x: p.y, y: f.width - p.x)
    case upsideDown where !wide: return CGPoint(x: f.width - p.x, y: f.height - p.y)
    default: return p
    }
    #else
    return p
    #endif
  }

  /// `count` taps at a point of the app's screen (two: a double tap), each held `hold` seconds (a long press). False
  /// when this XCUITest cannot synthesize them: the caller taps through `XCUICoordinate`. `lit` names the screen of a
  /// device with several; without it the touch goes to the main one. `turned` says the point is the upright screen's already.
  static func tap(_ point: CGPoint, count: Int = 1, hold: TimeInterval = 0, in app: XCUIApplication, frame: CGRect? = nil, lit: (screen: XCUIScreen, display: Int)? = nil, turned: Bool = false) -> Bool {
    guard available, lit == nil || alloc(recordClass!).responds(to: NSSelectorFromString("initWithName:displayID:interfaceOrientation:")) else { return false }
    typealias MakeOn = @convention(c) (NSObject, Selector, NSString, Int64, Int) -> NSObject
    typealias Make = @convention(c) (NSObject, Selector, NSString, Int) -> NSObject
    typealias Add = @convention(c) (NSObject, Selector, NSObject) -> Void
    typealias Synthesize = @convention(c) (NSObject, Selector, UnsafeMutablePointer<NSError?>?) -> Bool
    // Synthesis costs about 200 ms plus the touch's length: a tap is down for one frame.
    let down = max(hold, 0.02)
    let point = turned ? point : upright(point, in: app, frame: frame, on: lit?.screen ?? XCUIScreen.main)
    // A record each: of two touches in one record the app gets the first only, however far apart (as of XCUITest's own
    // `doubleTap`). The second comes about 260 ms after the first, inside UIKit's double-tap interval.
    for _ in 0..<count {
      let blank = alloc(recordClass!)
      let record: NSObject
      if let display = lit?.display {
        let (make, makeSel) = method(blank, "initWithName:displayID:interfaceOrientation:", as: MakeOn.self)
        record = make(blank, makeSel, "pitbox" as NSString, Int64(display), portrait)
      } else {
        let (make, makeSel) = method(blank, "initWithName:interfaceOrientation:", as: Make.self)
        record = make(blank, makeSel, "pitbox" as NSString, portrait)
      }
      let (add, addSel) = method(record, "addPointerEventPath:", as: Add.self)
      add(record, addSel, touch(point, hold: down))
      let (synthesize, synthesizeSel) = method(record, "synthesizeWithError:", as: Synthesize.self)
      guard synthesize(record, synthesizeSel, nil) else { return false }
    }
    return true
  }
}
