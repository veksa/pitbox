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

  /// A point of the app's screen, as the tree gives it on a turned device, where it lies on the upright screen. A turned
  /// simulator's app reports its interface orientation as portrait, so a record made with it put such a point where
  /// it would be upright and the touch missed: the point is turned here from the device's orientation instead, when
  /// the app's frame turned with the device (an app that stays portrait keeps upright points).
  private static func upright(_ p: CGPoint, in app: XCUIApplication, frame: CGRect?) -> CGPoint {
    #if os(iOS)
    // The app's frame from its last tree when there is one: asking the app snapshots all of it, which fails on a
    // tree too deep for one snapshot.
    let f = frame ?? app.frame
    let wide = f.width > f.height
    switch XCUIDevice.shared.orientation {
    case .landscapeLeft where wide: return CGPoint(x: f.height - p.y, y: p.x)
    case .landscapeRight where wide: return CGPoint(x: p.y, y: f.width - p.x)
    case .portraitUpsideDown where !wide: return CGPoint(x: f.width - p.x, y: f.height - p.y)
    default: return p
    }
    #else
    return p
    #endif
  }

  /// `count` taps at a point of the app's screen (two: a double tap), each held `hold` seconds (a long press). False
  /// when this XCUITest cannot synthesize them: the caller taps through `XCUICoordinate`. `display` names the screen of a
  /// device with several; without it the touch goes to the main one.
  static func tap(_ point: CGPoint, count: Int = 1, hold: TimeInterval = 0, in app: XCUIApplication, frame: CGRect? = nil, display: Int? = nil) -> Bool {
    guard available, display == nil || alloc(recordClass!).responds(to: NSSelectorFromString("initWithName:displayID:interfaceOrientation:")) else { return false }
    typealias MakeOn = @convention(c) (NSObject, Selector, NSString, Int64, Int) -> NSObject
    typealias Make = @convention(c) (NSObject, Selector, NSString, Int) -> NSObject
    typealias Add = @convention(c) (NSObject, Selector, NSObject) -> Void
    typealias Synthesize = @convention(c) (NSObject, Selector, UnsafeMutablePointer<NSError?>?) -> Bool
    // Synthesis costs about 200 ms plus the touch's length: a tap is down for one frame.
    let down = max(hold, 0.02)
    var point = upright(point, in: app, frame: frame)
    #if os(iOS)
    // The inner screen of a foldable counts from its own upright, a quarter turn from the app on it. A device turned
    // besides is left to `XCUICoordinate`.
    if display != nil {
      let turned = XCUIDevice.shared.orientation
      guard !turned.isLandscape, turned != .portraitUpsideDown else { return false }
      if let f = frame, f.width > f.height { point = CGPoint(x: point.y, y: f.width - point.x) }
    }
    #endif
    // A record each: of two touches in one record the app gets the first only, however far apart (as of XCUITest's own
    // `doubleTap`). The second comes about 260 ms after the first, inside UIKit's double-tap interval.
    for _ in 0..<count {
      let blank = alloc(recordClass!)
      let record: NSObject
      if let display {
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
