// What a plain `snapshot()` cannot read: the app actually in front when it is not the one the host names, and a
// tree too deep for one snapshot. Both go through XCTest's own private interfaces, looked up at run time: a
// missing one leaves the runner as it was (the home screen read, the snapshot's error passed on).

import XCTest

enum Deep {
  /// The apps running now, as XCTest's accessibility client lists them, each with its bundle id from the test
  /// daemon (asked once per process and kept).
  static func activeApps() -> [(id: String, pid: Int32)] {
    guard let client = AXClient() else { return [] }
    return client.processes().compactMap { pid in bundleId(pid).map { ($0, pid) } }
  }

  private static var bundleIds: [Int32: String] = [:]

  /// A process's bundle id, from the test daemon (`_XCT_requestBundleIDForPID:reply:`).
  static func bundleId(_ pid: Int32) -> String? {
    if let id = bundleIds[pid] { return id }
    let get = NSSelectorFromString("testRunnerProxy")
    guard let cls = NSClassFromString("XCTestDaemonsProxy") as AnyObject?, cls.responds(to: get),
          let proxy = cls.perform(get)?.takeUnretainedValue() as? NSObject else { return nil }
    let sel = NSSelectorFromString("_XCT_requestBundleIDForPID:reply:")
    guard let imp = proxy.method(for: sel) else { return nil }
    typealias Reply = @convention(block) (NSString?, NSError?) -> Void
    typealias Fn = @convention(c) (AnyObject, Selector, Int32, Reply) -> Void
    final class Box: @unchecked Sendable { var id: String? }
    let box = Box()
    let done = DispatchSemaphore(value: 0)
    let reply: Reply = { id, _ in
      box.id = id as String?
      done.signal()
    }
    unsafeBitCast(imp, to: Fn.self)(proxy, sel, pid, reply)
    _ = done.wait(timeout: .now() + 1)
    if let id = box.id { bundleIds[pid] = id }
    return box.id
  }

  /// The process of an app XCTest drives (`-[XCUIApplication processID]`), 0 when it has none.
  static func pid(of app: XCUIApplication) -> Int32 {
    (app.value(forKey: "processID") as? NSNumber)?.int32Value ?? 0
  }

  /// Whether a snapshot failed because the tree is too deep for one go (or an element went away inside it).
  static func tooDeep(_ error: Error) -> Bool {
    let s = "\(error) \(error.localizedDescription)"
    return s.contains("kAXErrorIllegalArgument") || s.contains("kAXErrorInvalidUIElement")
  }

  /// How many levels one piece reads.
  static let pieceDepth = 60
  /// How long reading a tree in pieces may take before the rest is left out.
  static let piecesBudget: TimeInterval = 20

  /// The app's tree read `pieceDepth` levels at a time through XCTest's accessibility client: each leaf at the
  /// depth limit is read again from there, and its children hang where it is.
  static func inPieces(_ app: XCUIApplication) throws -> XCUIElementSnapshot {
    guard let client = AXClient() else { throw RunnerError("the tree is too deep for one snapshot, and XCTest has no accessibility client to read it in pieces") }
    let pid = pid(of: app)
    guard pid > 0, let element = client.element(pid: pid) else { throw RunnerError("the tree is too deep for one snapshot, and XCTest's accessibility client has no element for the app's process (\(pid))") }
    let deadline = Date().addingTimeInterval(piecesBudget)
    let root = try client.snapshot(element, maxDepth: pieceDepth)
    return Stitched(root, depth: 0) { leaf in
      guard Date() < deadline, let e = (leaf as? NSObject)?.value(forKey: "accessibilityElement") as AnyObject? else { return nil }
      return try? client.snapshot(e, maxDepth: pieceDepth)
    }
  }
}

/// XCTest's accessibility client (`XCUIDevice.accessibilityInterface`), called through the runtime.
struct AXClient {
  let client: NSObject

  init?() {
    guard let c = XCUIDevice.shared.value(forKey: "accessibilityInterface") as? NSObject else { return nil }
    client = c
  }

  private func applications() -> [NSObject] {
    let sel = NSSelectorFromString("activeApplications")
    guard client.responds(to: sel), let apps = client.perform(sel)?.takeUnretainedValue() as? [NSObject] else { return [] }
    return apps
  }

  func processes() -> [Int32] {
    applications().compactMap { ($0.value(forKey: "processIdentifier") as? NSNumber)?.int32Value }
  }

  func element(pid: Int32) -> AnyObject? {
    applications().first { ($0.value(forKey: "processIdentifier") as? NSNumber)?.int32Value == pid }
  }

  /// The attributes XCTest asks for in its own snapshots.
  private static let attributes: AnyObject? = {
    guard let cls = NSClassFromString("XCElementSnapshot") as AnyObject? else { return nil }
    let sel = NSSelectorFromString("sanitizedElementSnapshotHierarchyAttributesForAttributes:isMacOS:")
    guard cls.responds(to: sel), let imp = cls.method(for: sel) else { return nil }
    typealias Fn = @convention(c) (AnyObject, Selector, AnyObject?, Bool) -> AnyObject?
    let result = unsafeBitCast(imp, to: Fn.self)(cls, sel, nil, false)
    if let set = result as? NSSet { return set.allObjects as AnyObject }
    return result
  }()

  func snapshot(_ element: AnyObject, maxDepth: Int) throws -> XCUIElementSnapshot {
    let paramsSel = NSSelectorFromString("defaultParameters")
    let base = client.responds(to: paramsSel) ? client.perform(paramsSel)?.takeUnretainedValue() as? NSDictionary : nil
    let params = (base?.mutableCopy() as? NSMutableDictionary) ?? NSMutableDictionary()
    params["maxDepth"] = maxDepth
    let sel = NSSelectorFromString("requestSnapshotForElement:attributes:parameters:error:")
    guard client.responds(to: sel), let imp = client.method(for: sel) else { throw RunnerError("XCTest's accessibility client takes no snapshot request") }
    typealias Fn = @convention(c) (AnyObject, Selector, AnyObject, AnyObject?, AnyObject, AutoreleasingUnsafeMutablePointer<NSError?>?) -> AnyObject?
    var error: NSError?
    var result = unsafeBitCast(imp, to: Fn.self)(client, sel, element, Self.attributes, params, &error)
    if let e = error { throw e }
    // Newer Xcodes wrap the snapshot in a request result.
    if let r = result as? NSObject, r.responds(to: NSSelectorFromString("rootElementSnapshot")) { result = r.value(forKey: "rootElementSnapshot") as AnyObject? }
    guard let snap = result as? XCUIElementSnapshot else { throw RunnerError("XCTest's accessibility client answered no snapshot") }
    return snap
  }
}

/// A snapshot whose leaves at a piece's depth limit have the next piece's children.
private final class Stitched: NSObject, XCUIElementSnapshot {
  let inner: XCUIElementSnapshot
  let depth: Int
  let next: (XCUIElementSnapshot) -> XCUIElementSnapshot?

  init(_ inner: XCUIElementSnapshot, depth: Int, next: @escaping (XCUIElementSnapshot) -> XCUIElementSnapshot?) {
    self.inner = inner
    self.depth = depth
    self.next = next
  }

  lazy var children: [XCUIElementSnapshot] = {
    let own = inner.children
    if own.isEmpty, depth >= Deep.pieceDepth - 1, let piece = next(inner) {
      return piece.children.map { Stitched($0, depth: 1, next: next) }
    }
    return own.map { Stitched($0, depth: depth + 1, next: next) }
  }()

  var identifier: String { inner.identifier }
  var frame: CGRect { inner.frame }
  var value: Any? { inner.value }
  var title: String { inner.title }
  var label: String { inner.label }
  var elementType: XCUIElement.ElementType { inner.elementType }
  var isEnabled: Bool { inner.isEnabled }
  var horizontalSizeClass: XCUIElement.SizeClass { inner.horizontalSizeClass }
  var verticalSizeClass: XCUIElement.SizeClass { inner.verticalSizeClass }
  var placeholderValue: String? { inner.placeholderValue }
  var isSelected: Bool { inner.isSelected }
  var hasFocus: Bool { inner.hasFocus }
  var dictionaryRepresentation: [XCUIElement.AttributeName: Any] { inner.dictionaryRepresentation }
}

/// A snapshot moved, with everything inside it, to where it is on the screen.
final class Moved: NSObject, XCUIElementSnapshot {
  let inner: XCUIElementSnapshot
  let offset: CGVector

  init(_ inner: XCUIElementSnapshot, by offset: CGVector) {
    self.inner = inner
    self.offset = offset
  }

  lazy var children: [XCUIElementSnapshot] = inner.children.map { Moved($0, by: offset) }

  var identifier: String { inner.identifier }
  var frame: CGRect { inner.frame.offsetBy(dx: offset.dx, dy: offset.dy) }
  var value: Any? { inner.value }
  var title: String { inner.title }
  var label: String { inner.label }
  var elementType: XCUIElement.ElementType { inner.elementType }
  var isEnabled: Bool { inner.isEnabled }
  var horizontalSizeClass: XCUIElement.SizeClass { inner.horizontalSizeClass }
  var verticalSizeClass: XCUIElement.SizeClass { inner.verticalSizeClass }
  var placeholderValue: String? { inner.placeholderValue }
  var isSelected: Bool { inner.isSelected }
  var hasFocus: Bool { inner.hasFocus }
  var dictionaryRepresentation: [XCUIElement.AttributeName: Any] { inner.dictionaryRepresentation }
}
