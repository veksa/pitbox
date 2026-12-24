// The runner's commands, the same protocol as the Android runner: a flat node list with parent indexes and
// short flags, input at screen points, idleness, focus, and images that are reduced on the device.

import XCTest

/// Must match RUNNER_VERSION in src/drivers/apple/runner.ts.
let runnerVersion = 38

final class Commands {
  private var apps: [String: XCUIApplication] = [:]
  private var lastTree: (at: Date, app: String, value: [String: Any], signature: Int)?
  /// The frame of the app the last tree was read from.
  private var lastFrame: (app: String, frame: CGRect)?

  #if os(tvOS)
  static let shellId = "com.apple.HeadBoard"
  #elseif os(watchOS)
  static let shellId = "com.apple.Carousel"
  #elseif os(visionOS)
  static let shellId = "com.apple.SurfBoard"
  /// System alerts (permissions, "Open in …?") come from their own process on visionOS.
  static let alertsId = "com.apple.RealityNotifications"
  #else
  static let shellId = "com.apple.springboard"
  #endif
  #if !os(visionOS)
  static let alertsId = shellId
  #endif

  /// A fresh handle for an app: one kept across a crash and relaunch points at the dead process and hangs
  /// queries. The system shell never restarts, so its handle is kept.
  private func app(_ id: String) -> XCUIApplication {
    if id != Self.shellId { return Self.patient(XCUIApplication(bundleIdentifier: id)) }
    if let a = apps[id] { return a }
    let a = Self.patient(XCUIApplication(bundleIdentifier: id))
    apps[id] = a
    return a
  }

  /// Before and after every event (a tap, `activate`) XCUITest waits for the app to idle, and that includes the
  /// "animations complete" notification. On visionOS an open system menu (SwiftUI `Menu`, a picker in an ornament)
  /// keeps animating, the notification never comes, and each wait runs out its full minute: the press that opened
  /// the menu, a press on its item and every command queued behind them time out. The event loop still idles, so
  /// the wait for it stays; the host settles on its own by comparing trees (`idle`).
  static func patient(_ a: XCUIApplication) -> XCUIApplication {
    #if os(visionOS)
    let setter = NSSelectorFromString("setIdleAnimationWaitEnabled:")
    if a.responds(to: setter) { a.setValue(false, forKey: "idleAnimationWaitEnabled") }
    #endif
    return a
  }

  /// Whether XCUITest can be told to skip the animation wait (it is not public API): `info` reports it, and the
  /// host tells the agent when it cannot, instead of every press into a menu timing out unexplained.
  static var animationWaitOff: Bool {
    #if os(visionOS)
    return XCUIApplication.instancesRespond(to: NSSelectorFromString("setIdleAnimationWaitEnabled:"))
    #else
    return true
    #endif
  }

  /// The app on screen: the one the host names when it is in front, otherwise the app that is (Safari after a
  /// link, Settings, an app a sign-in went to), otherwise the system shell.
  private func front(_ req: [String: Any]) -> (XCUIApplication, String) {
    if let id = req["app"] as? String, !id.isEmpty {
      let a = app(id)
      if a.state == .runningForeground { return (a, id) }
      if let other = foreground(except: id) { return (app(other), other) }
    }
    return (app(Self.shellId), Self.shellId)
  }

  /// Processes that show as running apps and are not one: the shell, a home-screen service of the iPad, and the
  /// views an app hosts from other processes (read with the app, `hosted`).
  private static let notApps = Set([shellId, alertsId, "com.apple.DocumentManager.DockFolderViewService"] + hosted.map { $0.id })

  /// The app in front other than `except`, from the apps XCTest lists as running; asked at most twice a second.
  private func foreground(except: String) -> String? {
    if let last = lastForeground, Date().timeIntervalSince(last.at) < 0.5 { return last.id }
    var found: String?
    for (id, _) in Deep.activeApps() where id != except && !Self.notApps.contains(id) {
      if XCUIApplication(bundleIdentifier: id).state == .runningForeground {
        found = id
        break
      }
    }
    lastForeground = (Date(), found)
    return found
  }

  private var lastForeground: (at: Date, id: String?)?

  /// Views an app shows from another process from iOS 26 on, which XCTest leaves out of the app's snapshot: an
  /// in-app browser or a web sign-in (SFSafariViewController, ASWebAuthenticationSession) and the photo pickers.
  static let hosted: [(id: String, web: Bool)] = [
    ("com.apple.SafariViewService", true),
    ("com.apple.mobileslideshow.photo-picker", false),
    ("com.apple.mobileslideshow.photospicker", false),
  ]

  /// The hosted views running now, asked at most once a second (each question goes to another process).
  private func hostedRunning() -> [(id: String, web: Bool)] {
    if let last = lastHosted, Date().timeIntervalSince(last.at) < 1 { return last.ids }
    let ids = Self.hosted.filter { h in
      let state = XCUIApplication(bundleIdentifier: h.id).state
      return state == .runningForeground || (h.web && state == .runningBackground)
    }
    lastHosted = (Date(), ids)
    return ids
  }

  private var lastHosted: (at: Date, ids: [(id: String, web: Bool)])?

  /// Whether a tree holds a web view (an in-app browser showing a page, not its process idling).
  private static func holdsWeb(_ n: XCUIElementSnapshot, depth: Int = 0) -> Bool {
    n.elementType == .webView || (depth < 60 && n.children.contains { holdsWeb($0, depth: depth + 1) })
  }

  /// XCUITest failures recorded during the current command.
  static var issues: [String] = []

  func handle(_ req: [String: Any]) -> (reply: [String: Any], stop: Bool) {
    let id = req["id"] ?? 0
    let cmd = req["cmd"] as? String ?? ""
    Self.issues.removeAll()
    do {
      var out = try run(cmd, req)
      if let issue = Self.issues.first { return (["id": id, "ok": false, "error": issue], false) }
      out["id"] = id
      out["ok"] = true
      return (out, cmd == "shutdown")
    } catch let e as RunnerError {
      return (["id": id, "ok": false, "error": e.message], false)
    } catch {
      return (["id": id, "ok": false, "error": "\(error)"], false)
    }
  }

  private func run(_ cmd: String, _ req: [String: Any]) throws -> [String: Any] {
    switch cmd {
    case "ping": return ["version": runnerVersion]
    case "shutdown": return [:]
    case "info": return info(req)
    case "tree": return try tree(req, maxAge: 0.05).value
    case "idle": return ["idle": try idle(req, quiet: double(req, "quiet", 300) / 1000, timeout: double(req, "timeout", 3000) / 1000)]
    case "focus": return try focus(req)
    case "tap", "doubletap", "longpress":
      #if os(tvOS)
      throw RunnerError("tvOS has no touch — use key up/down/left/right/select")
      #else
      #if os(visionOS)
      // A synthesized touch at a point does not press a control on visionOS; the element is pressed. The host's
      // node first: every window has its own coordinates, so a point can be inside views of several windows.
      let point = CGPoint(x: double(req, "x", 0), y: double(req, "y", 0))
      if let hit = node(req) ?? control(at: point, req) ?? element(at: point, req, where: { $0 != .application && $0 != .window && $0 != .other }) {
        let e = hit.element
        if cmd == "tap" && hit.menu { return try pressMenuItem(hit, req) }
        if cmd == "tap" { e.tap() } else if cmd == "doubletap" { e.doubleTap() } else { e.press(forDuration: double(req, "hold", 800) / 1000) }
        return [:]
      }
      #endif
      // A button of the shell's alert (a permission request, "Open in …?") is pressed as the shell's element. A
      // point is tapped through the app, and XCTest first clears an alert that blocks the app on its own (UI
      // interruption handling) and then puts the tap on the app underneath.
      if (req["window"] as? String) == Self.alertsId, let label = req["label"] as? String, !label.isEmpty {
        // iOS draws an alert's button as a button inside a button of the same name: the query matches both, and
        // an element that is not the only match cannot be tapped.
        let button = systemAlert().buttons[label].firstMatch
        if button.exists {
          // The shell drops a touch on an alert that is still animating in, and the alert is in the tree, frames
          // and all, from the animation's first frame: the tap waits for the shell's animations to end, as
          // XCUITest's own wait (turned off for every other event) would.
          Quiescence.beforeEvent(app(Self.alertsId))
          if cmd == "tap" { button.tap() } else if cmd == "doubletap" { button.doubleTap() } else { button.press(forDuration: double(req, "hold", 800) / 1000) }
          return [:]
        }
      }
      #if os(iOS)
      let point = CGPoint(x: double(req, "x", 0), y: double(req, "y", 0))
      let hold = cmd == "longpress" ? double(req, "hold", 800) / 1000 : 0
      let (target, frontId) = front(req)
      Quiescence.beforeEvent(target, animations: req["animations"] as? Bool ?? true)
      let lit = Screens.window(of: target)
      // On a device with two screens a touch goes through the window, all but a double tap: of XCUITest's own the app
      // gets the first touch only, so its two touches are synthesized here, for the screen the app is on.
      if let lit, cmd == "doubletap", Events.tap(point, count: 2, in: target, frame: lit.element.frame, lit: (lit.screen, lit.display)) { return [:] }
      if lit == nil, Events.tap(point, count: cmd == "doubletap" ? 2 : 1, hold: hold, in: target, frame: lastFrame?.app == frontId ? lastFrame?.frame : nil) { return [:] }
      // XCUITest takes the app's own alert for an interruption of a touch aimed at the window: it presses Cancel first,
      // whatever the touch was for. Aimed at the alert, the touch arrives.
      let alert = target.alerts.firstMatch
      let c = lit != nil && alert.exists && alert.frame.contains(point)
        ? alert.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: point.x - alert.frame.minX, dy: point.y - alert.frame.minY))
        : coordinate(req)
      #else
      let c = coordinate(req)
      #endif
      let started = Date()
      if cmd == "tap" { c.tap() } else if cmd == "doubletap" { c.doubleTap() } else { c.press(forDuration: double(req, "hold", 800) / 1000) }
      #if os(visionOS)
      // A touch at a point with no control under it (3D content of a space, the place of a control that has hidden)
      // reaches no scene on visionOS: XCUITest gives up delivering it after about five seconds and reports nothing.
      // The time it took is the only sign, so it is said instead of passing as a tap.
      let hold = cmd == "longpress" ? double(req, "hold", 800) / 1000 : 0
      if Date().timeIntervalSince(started) > 4 + hold {
        throw RunnerError("the touch at \(Int(double(req, "x", 0))),\(Int(double(req, "y", 0))) reached no window: nothing pressable is there (XCUITest cannot touch a space's 3D content, and a control that has hidden takes no touch)")
      }
      #endif
      return [:]
      #endif
    case "swipe": return try swipe(req)
    case "touch": throw RunnerError("XCUITest cannot hold a finger between calls — use swipe or longpress")
    case "text": return try text(req)
    case "key": return try key(req)
    case "rotate": return try rotate(req)
    case "rotary": return try rotary(req)
    case "mouse": return try mouse(req)
    case "screenshot", "fingerprint", "frames":
      #if os(visionOS)
      Images.window = front(req).0.windows.firstMatch
      #elseif os(iOS)
      Images.lit = Screens.window(of: front(req).0)?.screen
      #endif
      return try image(cmd, req)
    case "relays": return ["relayed": [Int]()]
    // The Mac's ports on a physical device's loopback (Reverse.swift).
    case "reverses": return Reverse.state()
    case "reverse":
      let ports = (req["ports"] as? [Any] ?? []).compactMap { ($0 as? NSNumber)?.intValue }
      guard let back = UInt16(exactly: Int(double(req, "back", 0))), back > 0 else { throw RunnerError("reverse needs a back port") }
      return try Reverse.start(ports: ports, back: back)
    case "banners", "tapBanner":
      // Notification banners: the shell draws them over whatever app is in front, so the tree of that app does
      // not hold them. `tapBanner` taps the newest one whose text holds `text`.
      #if os(iOS)
      let banners = notificationBanners()
      if cmd == "banners" { return ["banners": banners.map { $0.label }, "front": front(req).1] }
      let text = req["text"] as? String ?? ""
      guard let hit = banners.first(where: { text.isEmpty || $0.label.contains(text) }) else { return ["tapped": false] }
      let shell = app(Self.shellId)
      // The shell gives a banner in the screen's own upright however the interface lies (standing on end over a landscape
      // app), and its coordinate would turn that point once more: it is touched as it is. On a foldable the touch names
      // the lit screen, and a banner that lies wide there is in the interface's own points.
      let lit = Screens.window(of: shell)
      let turned = lit == nil || hit.frame.height > hit.frame.width
      if Events.tap(CGPoint(x: hit.frame.midX, y: hit.frame.midY), in: shell, frame: lit?.element.frame, lit: lit.map { ($0.screen, $0.display) }, turned: turned) {
        return ["tapped": true, "label": hit.label]
      }
      shell.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: hit.frame.midX, dy: hit.frame.midY)).tap()
      return ["tapped": true, "label": hit.label]
      #else
      return cmd == "banners" ? ["banners": [String](), "front": front(req).1] : ["tapped": false]
      #endif
    case "foreground":
      // After a launch: wait until the app is in front, so the next tree is the app and not the shell.
      guard let id = req["app"] as? String, !id.isEmpty else { return ["foreground": false] }
      return ["foreground": app(id).wait(for: .runningForeground, timeout: double(req, "timeout", 5000) / 1000)]
    case "confirmOpen":
      // `simctl openurl` asks "Open in <app>?" in the shell before a link reaches the app. The question has two
      // buttons, the confirming one last; its words depend on the system language. tvOS opens links directly;
      // visionOS asks too.
      #if os(tvOS) || os(watchOS)
      return ["confirmed": false]
      #else
      // The question is asked only for an app that is not in front: a link into the app already open goes
      // straight in. So the wait ends once the app is in front with no question up (after a moment for the shell
      // to put one up), instead of the whole timeout on every link into a running app.
      // Every `exists` is a query of the whole shell, so it is asked once after the moment, not in a loop.
      let alert = systemAlert()
      if let id = req["app"] as? String, !id.isEmpty {
        Thread.sleep(forTimeInterval: 0.25)
        if app(id).state == .runningForeground && !alert.exists { return ["confirmed": false] }
      }
      guard alert.waitForExistence(timeout: double(req, "timeout", 3000) / 1000) else { return ["confirmed": false] }
      let buttons = alert.buttons.allElementsBoundByIndex
      guard buttons.count == 2 else { return ["confirmed": false] }
      buttons[1].tap()
      return ["confirmed": true]
      #endif
    case "activate":
      // Starting the runner puts its own process in front; bring the app back when it was running.
      if let id = req["app"] as? String, !id.isEmpty {
        let a = app(id)
        if a.state != .notRunning && a.state != .unknown { a.activate() }
      }
      return [:]
    default: throw RunnerError("unknown command: \(cmd)")
    }
  }

  private func double(_ req: [String: Any], _ key: String, _ fallback: Double) -> Double {
    (req[key] as? NSNumber)?.doubleValue ?? fallback
  }

  private func rects(_ v: Any?) -> [CGRect] {
    guard let list = v as? [[NSNumber]] else { return [] }
    return list.filter { $0.count == 4 }.map { b in
      CGRect(x: b[0].doubleValue, y: b[1].doubleValue, width: b[2].doubleValue - b[0].doubleValue, height: b[3].doubleValue - b[1].doubleValue)
    }
  }

  private func info(_ req: [String: Any]) -> [String: Any] {
    var screen = XCUIScreen.main
    #if os(iOS)
    if let lit = Screens.window(of: front(req).0)?.screen { screen = lit }
    #endif
    var size = screen.screenshot().image.size
    // visionOS has no screen to capture (a 1x1 image): the app's frame is the space its windows live in.
    if size.width < 10 { size = front(req).0.frame.size }
    #if os(tvOS)
    let platform = "tvos"
    #elseif os(visionOS)
    let platform = "visionos"
    #elseif os(watchOS)
    let platform = "watchos"
    #else
    let platform = "ios"
    #endif
    return ["width": Int(size.width), "height": Int(size.height), "platform": platform, "version": runnerVersion, "animationWaitOff": Self.animationWaitOff]
  }

  // MARK: tree

  private static let typeNames: [XCUIElement.ElementType: String] = [
    .button: "Button", .staticText: "Text", .textField: "TextField", .secureTextField: "SecureTextField",
    .searchField: "SearchField", .textView: "TextView", .image: "Image", .icon: "Icon", .switch: "Switch",
    .toggle: "Toggle", .checkBox: "CheckBox", .radioButton: "RadioButton", .cell: "Cell", .link: "Link",
    .scrollView: "ScrollView", .table: "Table", .collectionView: "CollectionView", .webView: "WebView",
    .navigationBar: "NavigationBar", .tabBar: "TabBar", .tab: "Tab", .toolbar: "Toolbar", .alert: "Alert",
    .sheet: "Sheet", .slider: "Slider", .picker: "Picker", .pickerWheel: "PickerWheel",
    .segmentedControl: "SegmentedControl", .menuItem: "MenuItem", .menu: "Menu", .key: "Key", .keyboard: "Keyboard",
    .window: "Window", .application: "Application", .progressIndicator: "ProgressIndicator",
    .activityIndicator: "ActivityIndicator", .pageIndicator: "PageIndicator", .stepper: "Stepper",
    .popUpButton: "PopUpButton", .menuButton: "MenuButton", .statusBar: "StatusBar", .group: "Group", .other: "Other",
  ]

  private static let tappable: Set<XCUIElement.ElementType> = [.button, .cell, .link, .switch, .toggle, .checkBox, .radioButton, .tab, .icon, .menuItem, .key, .popUpButton, .menuButton, .stepper, .pickerWheel, .slider]
  private static let editable: Set<XCUIElement.ElementType> = [.textField, .secureTextField, .searchField, .textView]
  private static let checkable: Set<XCUIElement.ElementType> = [.switch, .toggle, .checkBox, .radioButton]
  private static let scrollable: Set<XCUIElement.ElementType> = [.scrollView, .table, .collectionView]

  /// The shell's notification banners with their frames, newest first. Read from a snapshot of the shell: an
  /// element query for them comes back empty while another app is in front.
  private func notificationBanners() -> [(label: String, frame: CGRect)] {
    guard let root = try? app(Self.shellId).snapshot() else { return [] }
    var out: [(label: String, frame: CGRect)] = []
    func visit(_ n: XCUIElementSnapshot, _ depth: Int) {
      if depth > 80 { return }
      if n.identifier == "NotificationShortLookView" {
        out.append((n.label, n.frame))
        return
      }
      for c in n.children { visit(c, depth + 1) }
    }
    visit(root, 0)
    return out
  }

  /// A system alert over the app; visionOS draws it as a plain element of its notifications process.
  private func systemAlert() -> XCUIElement {
    #if os(visionOS)
    return app(Self.alertsId).otherElements["com.apple.RealityNotifications.CriticalSystemAlert"]
    #else
    return app(Self.alertsId).alerts.firstMatch
    #endif
  }

  private static func holds(_ n: XCUIElementSnapshot, depth: Int, _ match: (XCUIElementSnapshot) -> Bool) -> Bool {
    if match(n) { return true }
    return depth < 12 && n.children.contains { holds($0, depth: depth + 1, match) }
  }

  /// The frames on screen inside a window that are smaller than the screen: what the window shows.
  private static func parts(of n: XCUIElementSnapshot, screen: CGRect, depth: Int) -> [CGRect] {
    let f = n.frame
    if depth > 0 && !f.isEmpty && f.height < screen.height * 0.9 && screen.contains(f) { return [f] }
    return depth < 12 ? n.children.flatMap { parts(of: $0, screen: screen, depth: depth + 1) } : []
  }

  /// Whether a view shows anything: text or a control somewhere inside it.
  private static func shows(_ n: XCUIElementSnapshot, depth: Int = 0) -> Bool {
    if !n.label.isEmpty || n.elementType == .button || n.elementType == .staticText { return true }
    return depth < 12 && n.children.contains { shows($0, depth: depth + 1) }
  }

  /// The keyboard's frame in the tree being built.
  private var keyboard: CGRect?

  private func tree(_ req: [String: Any], maxAge: TimeInterval) throws -> (value: [String: Any], signature: Int) {
    let (a, id) = front(req)
    if let last = lastTree, last.app == id, Date().timeIntervalSince(last.at) <= maxAge { return (last.value, last.signature) }
    let all = req["all"] as? Bool ?? false
    var nodes: [[String: Any]] = []
    var windows: [[String: Any]] = []
    var hasher = Hasher()
    // A tree too deep for one snapshot (deeply nested views) is read in pieces instead of failing.
    let root: XCUIElementSnapshot
    do {
      root = try a.snapshot()
    } catch where Deep.tooDeep(error) {
      root = try Deep.inPieces(a)
    }
    lastFrame = (id, root.frame)
    var screen = root.frame.isEmpty ? CGRect(origin: .zero, size: XCUIScreen.main.screenshot().image.size) : root.frame
    // visionOS's shell has no frame and its screenshot is 1x1: nothing would be on screen. Its windows float apart,
    // each in its own space, and the root's frame is whichever window was used last (an ornament after a tap
    // on it): no frame there tells what is on screen.
    #if os(visionOS)
    screen = CGRect(x: -100_000, y: -100_000, width: 200_000, height: 200_000)
    #else
    #if os(iOS)
    if let lit = Screens.frame(in: root) { screen = lit }
    #endif
    if screen.width < 10 { screen = CGRect(x: -100_000, y: -100_000, width: 200_000, height: 200_000) }
    #endif
    windows.append(["type": "app", "title": root.label, "pkg": id])
    keyboard = nil
    walk(root, parent: -1, window: 0, screen: screen, all: all, out: &nodes, hasher: &hasher, depth: 0)
    // The keyboard as its own window, like Android's input method: the host keeps gestures above it. Its keys
    // stay out — text goes in with `text`.
    if let k = keyboard {
      let b = Self.box(k)
      nodes.append(["p": -1, "w": windows.count, "c": "Keyboard", "b": b])
      windows.append(["type": "ime", "title": "keyboard", "pkg": "com.apple.keyboard"])
      hasher.combine(b)
    }
    #if os(iOS)
    // The shell's windows below are the screen's own: only what the app drew is moved.
    if let fit = Screens.letterbox(root) {
      for i in nodes.indices where !fit.isIdentity {
        guard let b = nodes[i]["b"] as? [Int], b.count == 4 else { continue }
        nodes[i]["b"] = Self.box(CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1]).applying(fit))
      }
      // For an app the tree has no node of (it draws all of itself): where it stands. The hinge changes it between calls.
      windows[0]["b"] = Self.box(screen.applying(fit))
      hasher.combine(windows[0]["b"] as? [Int])
    }
    #endif
    // System alerts (permissions, notifications) live in the shell, not in the app.
    if id != Self.shellId {
      let alert = systemAlert()
      // visionOS keeps its alert container whether or not an alert shows: an empty one is not listed.
      if alert.exists, let snap = try? alert.snapshot(), Self.shows(snap) {
        windows.append(["type": "app", "title": snap.label, "pkg": Self.alertsId])
        walk(snap, parent: -1, window: windows.count - 1, screen: screen, all: all, out: &nodes, hasher: &hasher, depth: 0)
      }
    }
    #if os(iOS)
    // An in-app browser, a web sign-in or a photo picker drawn by another process: a window of its own, unless the
    // app's tree already has it (labels and frames it shows already listed).
    if id != Self.shellId, #available(iOS 26, *) {
      for h in hostedRunning() {
        guard let snap = try? app(h.id).snapshot(), Self.shows(snap), !h.web || Self.holdsWeb(snap) else { continue }
        var extra: [[String: Any]] = []
        var extraHash = Hasher()
        walk(snap, parent: -1, window: windows.count, screen: screen, all: all, out: &extra, hasher: &extraHash, depth: 0)
        let seen = Set(nodes.compactMap { n in (n["t"] as? String).map { "\($0)|\(n["b"] as? [Int] ?? [])" } })
        let labelled = extra.compactMap { n in (n["t"] as? String).map { "\($0)|\(n["b"] as? [Int] ?? [])" } }
        if !labelled.isEmpty && labelled.filter({ seen.contains($0) }).count * 2 >= labelled.count { continue }
        // Parent indexes move by the nodes already listed.
        let base = nodes.count
        for var n in extra {
          if let p = n["p"] as? Int, p >= 0 { n["p"] = p + base }
          nodes.append(n)
        }
        windows.append(["type": "app", "title": snap.label, "pkg": h.id])
        hasher.combine(extraHash.finalize())
      }
    }
    #endif
    var value: [String: Any] = ["windows": windows, "nodes": nodes]
    #if os(iOS)
    // An app that turns the interface by itself (it allows landscape only) changes the screen's shape with no call of
    // the host's: said with every tree, so the host measures the screen anew.
    if !root.frame.isEmpty { value["wide"] = root.frame.width > root.frame.height }
    #endif
    let signature = hasher.finalize()
    lastTree = (Date(), id, value, signature)
    return (value, signature)
  }

  private func walk(_ n: XCUIElementSnapshot, parent: Int, window: Int, screen: CGRect, all: Bool, out: inout [[String: Any]], hasher: inout Hasher, depth: Int, focused: Bool = false, echo: (String, CGRect)? = nil, host: CGRect? = nil) {
    // Deep enough for a tree read in pieces (`Deep.inPieces`), bounded so a cycle cannot run away.
    if depth > 400 { return }
    var host = host
    if n is Moved { host = nil } else if n.identifier.hasSuffix("RemoteContainerView"), Self.finite(n.frame), n.frame.minX > 1 || n.frame.minY > 1 { host = n.frame }
    let children = Self.placed(n, host: host)
    var index = parent
    let f = n.frame
    if n.elementType == .keyboard {
      if Self.finite(f) && !f.isEmpty && f.intersects(screen) { keyboard = keyboard.map { $0.union(f) } ?? f }
      return
    }
    // From iOS 26 the keyboard draws out of process, in a window of its own that also holds the prediction bar
    // and the globe and dictation buttons beside the keys, with an empty host view (`inputView`) in another
    // window: both windows are the keyboard.
    if depth == 1 && n.elementType == .window && Self.holds(n, depth: 0, { $0.identifier == "inputView" || $0.elementType == .keyboard }) {
      // The keyboard's frame comes from the window with the keys; the host view's window adds nothing to it.
      if Self.holds(n, depth: 0, { $0.elementType == .keyboard }) {
        for part in Self.parts(of: n, screen: screen, depth: 0) { keyboard = keyboard.map { $0.union(part) } ?? part }
      }
      return
    }
    // A skipped wrapper hands its focus down to the control that stands for it.
    var passFocus = false
    let visible = Self.finite(f) && !f.isEmpty && f.intersects(screen) && n.elementType != .application
    if visible {
      let type = n.elementType
      let label = n.label
      let value = (n.value as? String) ?? ""
      let ident = n.identifier
      let isEditable = Self.editable.contains(type)
      let interactive = Self.tappable.contains(type) || isEditable || Self.scrollable.contains(type)
      // A wrapper without its own text around a control of the same size (a cell around its button) adds a
      // line that says nothing; the control stands for both.
      let wrapper = label.isEmpty && value.isEmpty && ident.isEmpty && Self.wraps(n, frame: f, depth: 6)
      if wrapper && (n.hasFocus || focused) { passFocus = true }
      // React Native's Text is a view carrying the text with the static text inside it: one line, not two.
      let repeats = ident.isEmpty && !interactive && echo.map { $0.0 == label && Self.same($0.1, f) } == true
      if !wrapper && !repeats && (all || interactive || !label.isEmpty || !value.isEmpty || !ident.isEmpty) {
        let b = Self.box(f)
        var o: [String: Any] = ["p": parent, "w": window, "c": Self.typeNames[type] ?? "Other", "b": b]
        if !ident.isEmpty { o["id"] = ident }
        let placeholder = n.placeholderValue ?? ""
        if isEditable {
          if !value.isEmpty && value != placeholder { o["t"] = value }
          if !placeholder.isEmpty { o["h"] = placeholder }
          if !label.isEmpty { o["d"] = label }
        } else if Self.checkable.contains(type) {
          if !label.isEmpty { o["t"] = label }
        } else {
          if !label.isEmpty { o["t"] = label } else if !value.isEmpty { o["t"] = value }
          if !label.isEmpty && !value.isEmpty && value != label { o["d"] = value }
        }
        var flags = ""
        if Self.tappable.contains(type) { flags += "c" }
        #if os(tvOS)
        // Focus lands on a list's items, never on the list.
        if Self.tappable.contains(type) || isEditable { flags += "f" }
        #endif
        if n.hasFocus || (focused && (Self.tappable.contains(type) || isEditable)) { flags += "F" }
        if isEditable { flags += "e" }
        if Self.scrollable.contains(type) { flags += "s" }
        if Self.checkable.contains(type) {
          let on = (n.value as? NSNumber)?.boolValue ?? (value == "1")
          flags += on ? "X" : "x"
        }
        if n.isSelected { flags += "S" }
        if !n.isEnabled { flags += "d" }
        if type == .secureTextField { flags += "p" }
        if !flags.isEmpty { o["f"] = flags }
        // The same element twice (a system alert's button inside a button of the same name and frame, or twin
        // siblings) is one line: its children hang under the line already there.
        if let twin = Self.twin(o, in: out) {
          index = twin
          for child in children {
            walk(child, parent: index, window: window, screen: screen, all: all, out: &out, hasher: &hasher, depth: depth + 1, focused: passFocus || (focused && index == parent), echo: n.label.isEmpty ? nil : (n.label, f), host: host)
          }
          return
        }
        hasher.combine(b)
        hasher.combine(label)
        hasher.combine(value)
        hasher.combine(flags)
        index = out.count
        out.append(o)
      }
    }
    for child in children {
      walk(child, parent: index, window: window, screen: screen, all: all, out: &out, hasher: &hasher, depth: depth + 1, focused: passFocus || (focused && index == parent), echo: n.label.isEmpty ? nil : (n.label, f), host: host)
    }
  }

  /// A view's children with their frames on the screen. The share sheet is drawn by another process inside a container
  /// (`ShareSheet.RemoteContainerView`), and from some view inside it on, its frames count from the container's corner: a
  /// tap at them landed above the sheet and closed it. `host` is the container's frame while walking inside it; the
  /// views are moved from the first one that starts at the screen's corner, outside the container.
  private static func placed(_ n: XCUIElementSnapshot, host: CGRect?) -> [XCUIElementSnapshot] {
    guard let host else { return n.children }
    return n.children.map { c in
      let f = c.frame
      let outside = finite(f) && !f.isEmpty && abs(f.minX) < 1 && abs(f.minY) < 1
      return outside ? Moved(c, by: CGVector(dx: host.minX, dy: host.minY)) : c
    }
  }

  /// A line already listed that `o` repeats: its parent, or one of the last siblings before it.
  private static func twin(_ o: [String: Any], in out: [[String: Any]]) -> Int? {
    func equal(_ a: [String: Any], _ b: [String: Any]) -> Bool {
      ["c", "id", "t", "d", "f"].allSatisfy { (a[$0] as? String) == (b[$0] as? String) } && (a["b"] as? [Int]) == (b["b"] as? [Int]) && (a["w"] as? Int) == (b["w"] as? Int)
    }
    guard let parent = o["p"] as? Int else { return nil }
    if parent >= 0, equal(out[parent], o) { return parent }
    var k = out.count - 1
    while k > parent && k >= out.count - 8 {
      if (out[k]["p"] as? Int) == parent, equal(out[k], o) { return k }
      k -= 1
    }
    return nil
  }

  /// Whether every edge of a frame is a real number. The system shell reports some elements (lock-screen
  /// Live Activity cards, views laid out at the largest text sizes) with infinite or NaN frames.
  static func finite(_ f: CGRect) -> Bool {
    f.minX.isFinite && f.minY.isFinite && f.maxX.isFinite && f.maxY.isFinite
  }

  /// A frame as whole points, `[minX, minY, maxX, maxY]`. `Int(_:)` traps on a non-finite or out-of-range
  /// value and takes the whole runner down, so each edge is clamped first.
  static func box(_ f: CGRect) -> [Int] {
    func px(_ v: CGFloat) -> Int {
      guard v.isFinite else { return v.isNaN ? 0 : (v > 0 ? 1_000_000 : -1_000_000) }
      return Int(min(max(v, -1_000_000), 1_000_000).rounded())
    }
    return [px(f.minX), px(f.minY), px(f.maxX), px(f.maxY)]
  }

  private static func same(_ g: CGRect, _ f: CGRect) -> Bool {
    abs(g.minX - f.minX) < 2 && abs(g.minY - f.minY) < 2 && abs(g.maxX - f.maxX) < 2 && abs(g.maxY - f.maxY) < 2
  }

  /// Whether a control with (nearly) the same frame sits within `depth` levels below (UIKit nests a cell's
  /// button four plain views deep).
  private static func wraps(_ n: XCUIElementSnapshot, frame f: CGRect, depth: Int) -> Bool {
    if depth == 0 { return false }
    for c in n.children {
      let g = c.frame
      let same = Self.same(g, f)
      if same && (tappable.contains(c.elementType) || editable.contains(c.elementType)) { return true }
      if wraps(c, frame: f, depth: depth - 1) { return true }
    }
    return false
  }

  /// Quiet once two trees `quiet` apart are the same; XCUITest already waits for the app to idle before each.
  private func idle(_ req: [String: Any], quiet: TimeInterval, timeout: TimeInterval) throws -> Bool {
    let deadline = Date().addingTimeInterval(timeout)
    var prev = try tree(req, maxAge: 0).signature
    while Date() < deadline {
      Thread.sleep(forTimeInterval: min(quiet, max(0, deadline.timeIntervalSinceNow)))
      let next = try tree(req, maxAge: 0).signature
      if next == prev { return true }
      prev = next
    }
    return false
  }

  private func describe(_ e: XCUIElementSnapshot) -> [String: Any] {
    var o: [String: Any] = ["c": Self.typeNames[e.elementType] ?? "Other", "b": Self.box(e.frame)]
    if !e.identifier.isEmpty { o["id"] = e.identifier }
    if !e.label.isEmpty { o["t"] = e.label }
    return o
  }

  /// The focused node as the tree reports it, so the host can match it against snapshot nodes exactly.
  private func focus(_ req: [String: Any]) throws -> [String: Any] {
    #if os(tvOS)
    let nodes = (try tree(req, maxAge: 0).value["nodes"] as? [[String: Any]]) ?? []
    if let hit = nodes.last(where: { ($0["f"] as? String ?? "").contains("F") }) { return ["input": hit] }
    return [:]
    #else
    let (a, _) = front(req)
    // Read as one snapshot: the field can go between a look and a read of its frame, and no match is no focus.
    let field = a.descendants(matching: .any).element(matching: NSPredicate(format: "hasKeyboardFocus == true"))
    guard field.exists, let s = try? field.snapshot() else { return [:] }
    return ["input": describe(s)]
    #endif
  }

  // MARK: input

  #if !os(tvOS)
  /// An element to act on, with the snapshot node it was found as and whether it is an item of a system menu.
  struct Hit {
    let element: XCUIElement
    let node: XCUIElementSnapshot
    let menu: Bool
  }

  /// The window an element is drawn in (XCUITest's own attribute, not public API).
  private static func context(_ n: XCUIElementSnapshot) -> Int? {
    (n.dictionaryRepresentation[XCUIElement.AttributeName(rawValue: "windowContextID")] as? NSNumber)?.intValue
  }

  /// Whether a node, reached through `path` (its ancestors, the root first), is an item of a system menu (a SwiftUI
  /// `Menu`, a picker in menu style): a row of a list drawn in a window of its own, not the app's. On visionOS the
  /// menu is a platter with its own window over the app's.
  private static func menuItem(_ n: XCUIElementSnapshot, path: [XCUIElementSnapshot]) -> Bool {
    guard let root = path.first, let own = context(n), let app = context(root), own != app else { return false }
    let chain = path + [n]
    return chain.indices.dropFirst().contains { chain[$0].elementType == .cell && chain[$0 - 1].elementType == .collectionView }
  }

  #if os(visionOS)
  /// A system menu on visionOS drops some synthesized taps on its items: the touch reaches the menu's platter (it
  /// becomes the key window, or nothing happens at all) and the item is not chosen, about one tap in two, at any
  /// time after the menu opened. A chosen item closes the menu (or, in a menu that stays open, changes its
  /// checkmark), so an item still there as it was after the tap was not chosen and is tapped again.
  ///
  /// The item is watched, not waited for: its element is asked every 0.1 s whether it is still where it was (one
  /// query, not a snapshot of the app), so a tap that landed answers as soon as the menu starts to close — about a
  /// third of a second. Only an item still in place after 0.8 s is compared in a snapshot (a menu that stays open
  /// shows its choice by a checkmark) and, unchanged, tapped again.
  private func pressMenuItem(_ hit: Hit, _ req: [String: Any]) throws -> [String: Any] {
    let n = hit.node
    var e = hit.element
    for attempt in 1...4 {
      e.tap()
      let deadline = Date().addingTimeInterval(0.8)
      repeat {
        // A label can come back elsewhere (a menu's button shows the chosen item): the item is its frame too.
        if !e.exists || !Self.same(e.frame, n.frame) { return ["attempts": attempt] }
        Thread.sleep(forTimeInterval: 0.1)
      } while Date() < deadline
      guard let root = try? front(req).0.snapshot() else { return ["attempts": attempt] }
      var same: XCUIElementSnapshot?
      func visit(_ m: XCUIElementSnapshot) {
        if same != nil { return }
        if m.elementType == n.elementType && m.label == n.label && m.identifier == n.identifier && m.isSelected == n.isSelected
          && Self.same(m.frame, n.frame) && Self.context(m) == Self.context(n) { same = m; return }
        m.children.forEach(visit)
      }
      visit(root)
      guard let still = same else { return ["attempts": attempt] }
      guard attempt < 4, let again = resolve(still, in: front(req).0) else { break }
      e = again
    }
    throw RunnerError("the menu item \"\(n.label)\" was tapped 4 times and the menu stayed open: another window in front of the menu (a second window of the app) takes the touches — move or close it first")
  }
  #endif

  /// The smallest control whose frame holds the point, as an element to act on.
  private func control(at point: CGPoint, _ req: [String: Any]) -> Hit? {
    element(at: point, req) { Self.tappable.contains($0) || Self.editable.contains($0) }
  }

  /// The element the host aimed at, by its id or label and its frame: found in one snapshot, then fetched by its
  /// type (a query over every type is slow enough on visionOS to time a tap out).
  private func node(_ req: [String: Any]) -> Hit? {
    guard let b = req["bounds"] as? [Double], b.count == 4 else { return nil }
    let frame = CGRect(x: b[0], y: b[1], width: b[2] - b[0], height: b[3] - b[1])
    let id = req["ident"] as? String ?? "", label = req["label"] as? String ?? ""
    if id.isEmpty && label.isEmpty { return nil }
    let (a, _) = front(req)
    guard let root = try? a.snapshot() else { return nil }
    var hit: (XCUIElementSnapshot, [XCUIElementSnapshot])?
    var path: [XCUIElementSnapshot] = []
    func visit(_ n: XCUIElementSnapshot) {
      if hit != nil { return }
      if (id.isEmpty ? n.label == label : n.identifier == id) && Self.same(n.frame, frame) { hit = (n, path); return }
      path.append(n)
      n.children.forEach(visit)
      path.removeLast()
    }
    visit(root)
    guard let (n, ancestors) = hit, let e = resolve(n, in: a) else { return nil }
    return Hit(element: e, node: n, menu: Self.menuItem(n, path: ancestors))
  }

  /// A live element for a snapshot node: by its type and id or label, at the same frame.
  private func resolve(_ n: XCUIElementSnapshot, in a: XCUIApplication) -> XCUIElement? {
    let all = a.descendants(matching: n.elementType)
    let query = n.identifier.isEmpty ? all.matching(NSPredicate(format: "label == %@", n.label)) : all.matching(identifier: n.identifier)
    return query.allElementsBoundByIndex.first { Self.same($0.frame, n.frame) }
  }

  private func scroller(at point: CGPoint, _ req: [String: Any]) -> XCUIElement? {
    element(at: point, req) { Self.scrollable.contains($0) }?.element
  }

  private func element(at point: CGPoint, _ req: [String: Any], where wanted: (XCUIElement.ElementType) -> Bool) -> Hit? {
    let (a, _) = front(req)
    guard let root = try? a.snapshot() else { return nil }
    var best: (XCUIElementSnapshot, [XCUIElementSnapshot])?
    var path: [XCUIElementSnapshot] = []
    func visit(_ n: XCUIElementSnapshot) {
      if wanted(n.elementType) && n.frame.contains(point) {
        if best.map({ n.frame.width * n.frame.height < $0.0.frame.width * $0.0.frame.height }) ?? true { best = (n, path) }
      }
      path.append(n)
      n.children.forEach(visit)
      path.removeLast()
    }
    visit(root)
    guard let (n, ancestors) = best, let e = resolve(n, in: a) else { return nil }
    return Hit(element: e, node: n, menu: Self.menuItem(n, path: ancestors))
  }

  private func coordinate(_ req: [String: Any], x xKey: String = "x", y yKey: String = "y") -> XCUICoordinate {
    let (a, _) = front(req)
    let x = double(req, xKey, 0), y = double(req, yKey, 0)
    #if os(visionOS)
    // An event from the application has no scene on visionOS; it goes through the window under the point.
    let point = CGPoint(x: x, y: y)
    // The smallest window under the point: the scene's own, not the full-space ones around it.
    let under = a.windows.allElementsBoundByIndex.filter { $0.frame.contains(point) }
    if let w = under.min(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) {
      return w.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0)).withOffset(CGVector(dx: x - w.frame.minX, dy: y - w.frame.minY))
    }
    #elseif os(iOS)
    if let w = Screens.window(of: a)?.element {
      return w.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x - w.frame.minX, dy: y - w.frame.minY))
    }
    #endif
    return a.coordinate(withNormalizedOffset: CGVector(dx: 0, dy: 0)).withOffset(CGVector(dx: x, dy: y))
  }
  #endif

  private func swipe(_ req: [String: Any]) throws -> [String: Any] {
    #if os(tvOS)
    throw RunnerError("tvOS has no touch — use key up/down/left/right")
    #else
    let dx = double(req, "x2", 0) - double(req, "x1", 0)
    let dy = double(req, "y2", 0) - double(req, "y1", 0)
    // A held swipe stays down at its end (a scrubber shows its preview while the finger is there); the host takes
    // the screen meanwhile, from outside this busy runner.
    let hold = max(0, double(req, "hold", 0) / 1000)
    #if os(visionOS)
    // A drag between points does not move a slider on visionOS either (and `adjust(toNormalizedSliderPosition:)`
    // fails: a SwiftUI slider there reports no scrubber positions): the drag is made on the slider under the start,
    // from its own coordinates. A visionOS slider follows a pinch-drag by its length, as an indirect one does, so the
    // knob moves by x2 - x1 wherever the drag starts — and it starts on the slider's left quarter, because a drag
    // that starts on its right half never reaches it (the knob stays where it was).
    let start = CGPoint(x: double(req, "x1", 0), y: double(req, "y1", 0))
    if let s = element(at: start, req, where: { $0 == .slider })?.element {
      let f = s.frame
      let from = s.coordinate(withNormalizedOffset: CGVector(dx: 0.25, dy: 0.5))
      let to = s.coordinate(withNormalizedOffset: CGVector(dx: 0.25 + dx / f.width, dy: 0.5 + dy / f.height))
      if hold > 0 {
        let seconds = max(0.05, double(req, "duration", 300) / 1000)
        from.press(forDuration: 0.3, thenDragTo: to, withVelocity: XCUIGestureVelocity(CGFloat(max(100, (dx * dx + dy * dy).squareRoot() / seconds))), thenHoldForDuration: hold)
      } else {
        from.press(forDuration: 0.3, thenDragTo: to)
      }
      return ["slider": true]
    }
    // A drag between points does not scroll on visionOS; the scroller under the start swipes itself (a held swipe
    // is not a scroll).
    if hold == 0, let e = scroller(at: CGPoint(x: double(req, "x1", 0), y: double(req, "y1", 0)), req) {
      if abs(dy) >= abs(dx) { dy < 0 ? e.swipeUp(velocity: .slow) : e.swipeDown(velocity: .slow) } else { dx < 0 ? e.swipeLeft(velocity: .slow) : e.swipeRight(velocity: .slow) }
      return [:]
    }
    #endif
    #if os(iOS)
    // A swipe of a search catches the list still gliding from the one before, as a finger would: waiting for the
    // app first would wait out the glide (about 2 s after a fling).
    if !(req["gliding"] as? Bool ?? false) { Quiescence.beforeEvent(front(req).0, animations: req["animations"] as? Bool ?? true) }
    #endif
    let from = coordinate(req, x: "x1", y: "y1")
    let to = coordinate(req, x: "x2", y: "y2")
    let seconds = max(0.05, double(req, "duration", 300) / 1000)
    let velocity = max(100, (dx * dx + dy * dy).squareRoot() / seconds)
    from.press(forDuration: 0.03, thenDragTo: to, withVelocity: XCUIGestureVelocity(CGFloat(velocity)), thenHoldForDuration: hold)
    return [:]
    #endif
  }

  private func text(_ req: [String: Any]) throws -> [String: Any] {
    let (a, _) = front(req)
    let text = req["text"] as? String ?? ""
    var field = a.descendants(matching: .any).element(matching: NSPredicate(format: "hasKeyboardFocus == true"))
    #if os(iOS)
    // XCUITest no longer waits for the app before it types (`Quiescence`), so the runner does: a screen still being
    // built (a JS reload) takes the focus from a field typed into meanwhile. The host types right after its tap
    // (`waitsForFocus`): the field can take the focus a moment later. Its animations too only when the host says so:
    // a playing video never lets that wait return.
    Quiescence.beforeEvent(a, animations: req["animations"] as? Bool ?? true)
    if !field.exists { _ = field.waitForExistence(timeout: 1.5) }
    #endif
    // visionOS does not report keyboard focus: the field the host aimed at, by its bounds. Typing into the
    // element focuses it.
    if !field.exists, let b = rects(req["bounds"].map { [$0] }).first {
      let fields = a.descendants(matching: .any).matching(NSPredicate(format: "elementType IN %@", Self.editable.map { $0.rawValue })).allElementsBoundByIndex
      if let hit = fields.first(where: { Self.same($0.frame, b) }) {
        field = hit
        #if !os(tvOS)
        hit.tap()
        #endif
        #if os(visionOS)
        // Without XCUITest's wait for animations (`patient`) the tap returns before the field has taken the
        // keyboard, and typing then fails ("Neither element nor any descendant has keyboard focus").
        _ = a.descendants(matching: .any).element(matching: NSPredicate(format: "hasKeyboardFocus == true")).waitForExistence(timeout: 2)
        #endif
      }
    }
    guard field.exists else { return ["set": false] }
    return try type(text, into: field, req)
  }

  /// Types into a field that has the keyboard focus: what it held first goes, unless the text is appended.
  private func type(_ text: String, into field: XCUIElement, _ req: [String: Any]) throws -> [String: Any] {
    // What the field holds goes with the same event as the text: the cursor to the end, then delete keys ahead of
    // the text (a fill of a field with text took 6.2 s with the cursor moved twice and the deletes an event of their
    // own, 3 s this way). A secure field shows only bullets, and goes the careful way. What is left over is caught by
    // the check after the keys.
    var erase = ""
    if !(req["append"] as? Bool ?? false) {
      let held = shown(field)
      if field.elementType == .secureTextField {
        try clear(field)
      } else if !held.isEmpty {
        #if os(iOS) || os(visionOS)
        field.typeKey(.downArrow, modifierFlags: .command)
        #endif
        erase = String(repeating: XCUIKeyboardKey.delete.rawValue, count: held.count)
      }
    }
    // What the field holds, never its placeholder: an empty field reports the placeholder as its value, and the
    // check after the keys then wanted placeholder + text, and the retype typed the placeholder into the field.
    let before = req["append"] as? Bool ?? false ? shown(field) : ""
    // `field` can be the query for the focused element, which types into whichever field holds the focus when the
    // keys go: a retype first checks that the focus is still on this field — by what the field is, not where it is,
    // as a form scrolled to show the field above the keyboard moves it while it is typed into.
    let (a, _) = front(req)
    let mark = FieldMark(try field.snapshot())
    if field.elementType == .secureTextField {
      return try secureText(field, text, held: before.count, mark: mark, in: a)
    }
    let issued = Self.issues.count
    // Typed without XCUITest's waits for the app between the keys, which cost 1.5–2 s for an app that keeps busy
    // as it is typed into (a search updating its results): a field that dropped keys meanwhile is caught by the check
    // below and typed again key by key, with the waits.
    if !(erase + text).isEmpty { field.typeText(erase + text) }
    // All the keys went: the field is read where it is now, by its mark, never through the focus query, which the
    // last key can leave matching nothing (the app went on to another screen) or another field (the app moved the
    // focus on). A field gone, or one that gave the focus up as the last key went in (the app submitted or dismissed),
    // took the text: the app moved on, and typing it again would submit twice.
    let now = landing(field, mark, in: a)
    if case .left(let s) = now, holds(s, whole: before + text, live: element(of: s, in: a)) == before + text {
      forgive(since: issued)
      return ["set": true]
    }
    if let done = movedOn(now, since: issued) { return done }
    // A controlled React Native input re-renders between keystrokes and can drop one that XCUITest typed
    // meanwhile. Checked, and typed again key by key when the field does not hold what was typed. A part of the
    // text is in the field by then: the retype is not given up for a focus that moved, the field is tapped where it
    // is now to take the focus back first.
    let whole = before + text
    if case .there(let s) = now, s.value is String, case let held = holds(s, whole: whole, live: field), held != whole {
      // The start of the text is in and the rest is not: a field with a length limit, or keys lost at the end. The rest
      // goes in once more in one go, which tells them apart: a full field stays as it is. Typed again key by key, a
      // text of hundreds of characters over the limit took minutes and ended the same.
      if !held.isEmpty, whole.hasPrefix(held) {
        field.typeText(String(whole.dropFirst(held.count)))
        let after = landing(field, mark, in: a)
        if let done = movedOn(after, since: issued) { return done }
        if case .there(let s2) = after {
          let holding = holds(s2, whole: whole, live: field)
          if holding == whole { return ["set": true] }
          if holding == held { return ["set": true, "limit": held.count] }
        }
      }
      guard try regain(mark, in: a) else { return ["set": true, "gone": true] }
      try clear(field)
      try typeKeys(before + text, into: field, mark: mark, in: a)
      return movedOn(landing(field, mark, in: a), since: issued, retyped: true) ?? ["set": true, "retyped": true]
    }
    return ["set": true]
  }

  /// What a field read in a snapshot holds: an empty one reports its placeholder as its value (a fill of "" empties
  /// the field and must not read as keys dropped).
  private func holds(_ s: XCUIElementSnapshot) -> String {
    let value = (s.value as? String) ?? ""
    return value == (s.placeholderValue ?? "") ? "" : value
  }

  /// What a field read in a snapshot holds, read again on the field itself when the snapshot cut it short. XCUITest's
  /// snapshot gives at most 512 UTF-16 units of a value, the element itself all of it (a field of 679 characters read
  /// 512 in the snapshot and 679 live): a fill or type into a field past 512 never matched, and was typed again key by
  /// key from an empty field, which took minutes and timed out. Only a value that is the start of what was typed and
  /// shorter is read again, one query more where the check would otherwise fail.
  private func holds(_ s: XCUIElementSnapshot, whole: String, live: XCUIElement?) -> String {
    // Text equal to the field's placeholder reads as an empty field. All the keys have just gone, so the field took
    // them: read as empty, it was typed into once more and held the text twice.
    if !whole.isEmpty, whole == s.placeholderValue, s.value as? String == whole { return whole }
    let read = holds(s)
    guard read.utf16.count < whole.utf16.count, whole.utf16.starts(with: read.utf16), let live, live.exists else { return read }
    return shown(live)
  }

  /// The element of a field read in a snapshot, by its id; nil for a field without one.
  private func element(of s: XCUIElementSnapshot, in a: XCUIApplication) -> XCUIElement? {
    s.identifier.isEmpty ? nil : a.descendants(matching: s.elementType).matching(identifier: s.identifier).firstMatch
  }

  /// Where a field typed into is once its keys have gone.
  enum Landing {
    /// It holds the keyboard focus (on iOS; elsewhere: it is still there).
    case there(XCUIElementSnapshot)
    /// It is still on the screen but no longer holds the keyboard focus (iOS).
    case left(XCUIElementSnapshot)
    /// It is no longer on the screen: the app went on to another one.
    case gone
  }

  /// Where the marked field is now. `field` is the element typed into: on iOS the focus query, which can match nothing
  /// or another field by now — no match is no focus, not a failure.
  private func landing(_ field: XCUIElement, _ mark: FieldMark, in a: XCUIApplication) -> Landing {
    if field.exists, let s = try? field.snapshot() {
      #if os(iOS)
      if isField(s, mark, in: a) { return .there(s) }
      #else
      return .there(s)
      #endif
    }
    guard let s = find(mark, in: a) else { return .gone }
    #if os(iOS)
    return .left(s)
    #else
    return .there(s)
    #endif
  }

  /// The answer of a text whose field went away or gave the focus up once all its keys were typed — the app moved on,
  /// which is what the last key was for — or nil while the field still holds the focus. A query of the focused
  /// element that matched nothing meanwhile (failures recorded since `issued`) is the field gone, not a failure.
  private func movedOn(_ now: Landing, since issued: Int, retyped: Bool = false) -> [String: Any]? {
    var out: [String: Any] = ["set": true]
    switch now {
    case .there: return nil
    case .gone: out["gone"] = true
    case .left: out["left"] = true
    }
    if retyped { out["retyped"] = true }
    forgive(since: issued)
    return out
  }

  /// Drops the failures XCUITest recorded since `issued` for a query that matched nothing: the element it looked for
  /// went away with the last key.
  private func forgive(since issued: Int) {
    guard Self.issues.count > issued else { return }
    let kept = Self.issues[issued...].filter { !$0.contains("No matches found") }
    Self.issues.removeSubrange(issued...)
    Self.issues.append(contentsOf: kept)
  }

  /// Types `text` key by key into the field. Before each key after the first the field must still be there and, on
  /// iOS, still hold the keyboard focus — the keys go to whichever field holds it; otherwise typing stops, saying how
  /// many keys went in, and nothing is typed elsewhere. After the last key nothing is checked here.
  private func typeKeys(_ text: String, into field: XCUIElement, mark: FieldMark, in a: XCUIApplication) throws {
    let keys = Array(text)
    for (i, ch) in keys.enumerated() {
      if i > 0 {
        switch beforeKey(field, mark, in: a) {
        case .there: break
        case .gone: throw RunnerError("the field went away after \(i) of \(keys.count) keys typed one by one: typing stopped, \(keys.count - i) keys not typed — the screen changed before the text was in")
        case .left: throw RunnerError("the keyboard focus left the field after \(i) of \(keys.count) keys typed one by one: typing stopped, \(keys.count - i) keys not typed, nothing typed elsewhere")
        }
      }
      Quiescence.waiting { field.typeText(String(ch)) }
      Thread.sleep(forTimeInterval: 0.05)
    }
  }

  /// Where the field is before the next key typed one by one. One look can miss a field that is there and focused:
  /// the key just typed re-renders the field (a controlled React Native input; a secure field masking its last
  /// character), and the focus query and the tree read meanwhile find neither. Looked at again for up to `steady`
  /// seconds while the field is not there with the focus; the last look is the answer — a screen that changed stays
  /// changed.
  private func beforeKey(_ field: XCUIElement, _ mark: FieldMark, in a: XCUIApplication, steady: TimeInterval = 1) -> Landing {
    let end = Date().addingTimeInterval(steady)
    while true {
      let now = landing(field, mark, in: a)
      if case .there = now { return now }
      if Date() >= end { return now }
      Thread.sleep(forTimeInterval: 0.1)
    }
  }

  /// What a field is, to tell it from another field while the form under it moves (scrolled to show the field or a
  /// button above the keyboard): its type and id; without an id its label, placeholder, width and left edge, and only
  /// when no other field on the screen looks the same; its frame as the last resort.
  struct FieldMark {
    let type: XCUIElement.ElementType
    let id: String
    let label: String
    let placeholder: String
    let frame: CGRect

    init(_ s: XCUIElementSnapshot) {
      type = s.elementType
      id = s.identifier
      label = s.label
      placeholder = s.placeholderValue ?? ""
      frame = s.frame
    }

    /// Whether `s` could be the field by everything but its place: a field scrolled up or down keeps its width and left
    /// edge, and grows taller only as a multi-line field takes lines.
    func alike(_ s: XCUIElementSnapshot) -> Bool {
      guard s.elementType == type, s.identifier == id else { return false }
      if !id.isEmpty { return true }
      return s.label == label && (s.placeholderValue ?? "") == placeholder && abs(s.frame.width - frame.width) < 2 && abs(s.frame.minX - frame.minX) < 2
    }
  }

  /// The fields on the screen that could be the marked one by everything but their place (`FieldMark.alike`).
  private func fields(like mark: FieldMark, in a: XCUIApplication) -> [XCUIElementSnapshot] {
    guard let root = try? a.snapshot() else { return [] }
    var out: [XCUIElementSnapshot] = []
    func visit(_ n: XCUIElementSnapshot) {
      if Self.editable.contains(n.elementType), mark.alike(n) { out.append(n) }
      n.children.forEach(visit)
    }
    visit(root)
    return out
  }

  /// Whether `s`, the element holding the keyboard focus, is the marked field: the same id; without one, the only field
  /// on the screen alike; the same frame and type when nothing else tells them apart.
  private func isField(_ s: XCUIElementSnapshot, _ mark: FieldMark, in a: XCUIApplication) -> Bool {
    if mark.alike(s) { return !mark.id.isEmpty || Self.same(s.frame, mark.frame) || fields(like: mark, in: a).count == 1 }
    return mark.id.isEmpty && s.identifier.isEmpty && s.elementType == mark.type && Self.same(s.frame, mark.frame)
  }

  /// The marked field where it is now (it moves when the form scrolls), or nil when it is gone or cannot be told apart.
  private func find(_ mark: FieldMark, in a: XCUIApplication) -> XCUIElementSnapshot? {
    let found = fields(like: mark, in: a)
    if !mark.id.isEmpty || found.count == 1 { return found.first }
    return found.first { Self.same($0.frame, mark.frame) }
  }

  /// Where the marked field is now (it moves when the form scrolls), or nil when it cannot be told apart.
  private func locate(_ mark: FieldMark, in a: XCUIApplication) -> CGRect? {
    find(mark, in: a)?.frame
  }

  /// Waits up to `timeout` for the marked field to hold the keyboard focus: nil once it does, else what holds it (a
  /// nil inside when nothing does).
  private func awaitFocus(_ mark: FieldMark, in a: XCUIApplication, timeout: TimeInterval) -> XCUIElementSnapshot?? {
    let focused = a.descendants(matching: .any).element(matching: NSPredicate(format: "hasKeyboardFocus == true"))
    let end = Date().addingTimeInterval(timeout)
    var holder: XCUIElementSnapshot?
    while true {
      holder = focused.exists ? try? focused.snapshot() : nil
      if let h = holder, isField(h, mark, in: a) { return nil }
      if Date() >= end { break }
      Thread.sleep(forTimeInterval: 0.05)
    }
    return .some(holder)
  }

  /// Makes sure the keys about to be typed again go to the marked field: true once it holds the keyboard focus. Waits
  /// for the focus, taps the field where it is now when another element (or none) holds it, and fails naming the
  /// holder when the focus still does not come — nothing more is typed then, the keys would go there. Every caller has
  /// typed all the keys once already: a field gone from the screen took them and the app moved on, so it answers false
  /// rather than tapping or failing.
  private func regain(_ mark: FieldMark, in a: XCUIApplication) throws -> Bool {
    #if !os(iOS)
    // Only iOS types into the focus query: visionOS reports no keyboard focus (the field there is the element found
    // by its bounds), and tvOS types through its own fullscreen keyboard.
    return true
    #else
    guard var holder = awaitFocus(mark, in: a, timeout: 1) else { return true }
    if let f = locate(mark, in: a) {
      a.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: f.midX, dy: f.midY)).tap()
      guard let still = awaitFocus(mark, in: a, timeout: 1.5) else { return true }
      holder = still
    } else if fields(like: mark, in: a).isEmpty {
      return false
    }
    guard let h = holder else { throw RunnerError("no field holds the keyboard focus to type into again, and a tap on the field did not give it the focus: typing stopped, the field may hold a part of the text") }
    let name = [Self.typeNames[h.elementType] ?? "Other", h.identifier.isEmpty ? nil : "#\(h.identifier)", h.label.isEmpty ? nil : "\"\(h.label)\""].compactMap { $0 }.joined(separator: " ")
    throw RunnerError("the keyboard focus left the field for \(name), and a tap on the field did not bring it back: typing stopped, nothing typed there, the field may hold a part of the text")
    #endif
  }

  /// What a field holds: an empty one reports its placeholder as its value.
  private func shown(_ field: XCUIElement) -> String {
    let value = (field.value as? String) ?? ""
    return value == (field.placeholderValue ?? "") ? "" : value
  }

  /// Empties a field and checks that it is empty. The tap that focused the field leaves the cursor where it landed —
  /// inside a longer text — and delete keys remove only what is before the cursor, so the cursor goes to the end
  /// first. A controlled React Native input can drop keys typed in one burst: what is left goes key by key, and
  /// select-all takes whatever remains after that.
  private func clear(_ field: XCUIElement) throws {
    for attempt in 0..<3 {
      let left = shown(field)
      if left.isEmpty { return }
      #if os(iOS) || os(visionOS)
      field.typeKey(.downArrow, modifierFlags: .command)
      field.typeKey(.rightArrow, modifierFlags: .command)
      if attempt == 2 { field.typeKey(XCUIKeyboardKey(rawValue: "a"), modifierFlags: .command) }
      #endif
      if attempt == 0 {
        Quiescence.waiting { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: left.count)) }
      } else {
        for _ in 0..<(attempt == 2 ? 1 : left.count) {
          Quiescence.waiting { field.typeText(XCUIKeyboardKey.delete.rawValue) }
          Thread.sleep(forTimeInterval: 0.03)
        }
      }
    }
    let left = shown(field)
    if !left.isEmpty { throw RunnerError("the field still holds \"\(left)\" after it was cleared") }
  }

  /// A secure field reports only bullets, one per character, so what it holds is checked by their count — and the
  /// count is what it holds: a single bullet after a whole word typed is one character, not a masked word.
  /// XCUITest types into it by pressing the keyboard's keys, and two things on iOS keep typed keys out of it:
  /// - a keyboard layout with no key for a character drops it without an error (on a Cyrillic layout only the digits
  ///   and punctuation of a Latin password arrive);
  /// - a field for a new password brings up the system's strong password sheet in place of the keyboard, and while it
  ///   is up each key replaces what the field holds: a whole password typed leaves its last character.
  /// Typing again key by key fails the same way, so a fill the keys did not put in goes in through the pasteboard
  /// (`paste`: the edit menu's Paste, else ⌘V) at once, tried twice. Only a field that takes no paste either is typed
  /// again key by key from an empty field, and then the fill fails, naming all three.
  private func secureText(_ field: XCUIElement, _ text: String, held: Int, mark: FieldMark, in a: XCUIApplication) throws -> [String: Any] {
    // An empty field reports its placeholder as its value.
    let count = { () -> Int in
      let value = (field.value as? String) ?? ""
      return value == (field.placeholderValue ?? "") ? 0 : value.count
    }
    let issued = Self.issues.count
    if !text.isEmpty { Quiescence.waiting { field.typeText(text) } }
    // A field gone, or one that gave the focus up, once all the keys went: the app moved on (`movedOn`). Otherwise
    // `field` is the field holding the focus, and what it holds is counted.
    if let done = movedOn(landing(field, mark, in: a), since: issued) { return done }
    var typed = count()
    if typed == held + text.count { return ["set": true] }
    var tried: [String] = ["typed \(typed - held) of \(text.count)"]
    #if os(iOS) || os(visionOS)
    // The second try goes the other way: a field that took no paste from its menu is sent ⌘V, and the other way round.
    var via: String?
    for attempt in 1...2 {
      // ⌘V goes to whichever field holds the focus: pasted only once the focus is on this field. A field gone by
      // the second try took the first paste: the app moved on.
      guard try regain(mark, in: a) else { return ["set": true, "gone": true, "pasted": true] }
      // What the keys (or a paste of something else) put in goes first. A delete in a secure field that has just
      // taken the focus empties it whole: an empty field is cleared, not counted down.
      if typed != held {
        if held == 0 { try clear(field) } else if typed > held { Quiescence.waiting { field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: typed - held)) } }
      }
      let pasted = try paste(text, into: field, mark: mark, menu: via != "menu", from: count(), count: count, in: a)
      via = pasted.via
      if var done = movedOn(landing(field, mark, in: a), since: issued) {
        done["pasted"] = true
        done["pasteVia"] = pasted.via
        return done
      }
      typed = count()
      if typed == held + text.count { return ["set": true, "pasted": true, "pasteVia": pasted.via] }
      let how = pasted.via == "menu" ? "from the edit menu" : "with ⌘V"
      tried.append(pasted.changed ? "paste \(attempt) \(how) left \(typed - held)" : "paste \(attempt) \(how) changed nothing\(pasted.note)")
    }
    #endif
    // tvOS has no touch to tap the field again with.
    #if !os(tvOS)
    if held == 0 {
      // Tapped again first: the keys of a burst that landed nowhere went to a field that had not yet taken them. The
      // tap goes to where the field is now, not to `field`, which can be the query for the focused element; the keys
      // go only once the focus is back on the field, never to another one.
      // All the keys went before each round: a field gone by then took them, and is not tapped or typed into again.
      for settle in [0.5, 1.5] {
        guard try regain(mark, in: a) else { return ["set": true, "gone": true] }
        try clear(field)
        let frame = locate(mark, in: a) ?? mark.frame
        a.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: frame.midX, dy: frame.midY)).tap()
        Thread.sleep(forTimeInterval: settle)
        guard try regain(mark, in: a) else { throw RunnerError("the secure field went away after it was cleared to be typed into again: nothing typed, the screen changed") }
        try typeKeys(text, into: field, mark: mark, in: a)
        if let done = movedOn(landing(field, mark, in: a), since: issued, retyped: true) { return done }
        typed = count()
        if typed == text.count { return ["set": true, "retyped": true] }
        tried.append("key by key \(typed)")
      }
    }
    #endif
    throw RunnerError("the secure field holds \(typed) characters, not \(held + text.count) (\(tried.joined(separator: ", "))): the keyboard has no keys for some of them, or a sheet over the keyboard takes them, and the field took no paste")
  }

  #if os(iOS) || os(visionOS)
  /// Pastes `text` into the field holding the focus, and answers whether the field changed from holding `before`
  /// characters, and how it was pasted (`via`). With `menu`, an empty field is pasted into from its edit menu
  /// (`pasteFromMenu`), which goes around the keyboard; ⌘V when no menu with a Paste item came up, when the field holds
  /// text a press would put the cursor into, or without `menu`. ⌘V alone was not enough: on a simulator whose first
  /// keyboard is Cyrillic a field once took neither of two ⌘V while the pasteboard held the text. The pasteboard is set
  /// right before and read back. The app reads it when it handles the key,
  /// which can be well after XCUITest has sent it (a busy JS thread): the pasteboard keeps the text until the field
  /// changes, for up to 3 seconds, and loses it after — a pasteboard emptied at once was pasted empty. What it held
  /// before cannot be given back: another app's items read from the runner come back empty, so writing them back
  /// only emptied it.
  /// A system prompt asking to allow the paste (iOS asks for a paste the app starts itself) is allowed.
  private func paste(_ text: String, into field: XCUIElement, mark: FieldMark, menu: Bool, from before: Int, count: () -> Int, in a: XCUIApplication) throws -> (changed: Bool, note: String, via: String) {
    let board = UIPasteboard.general
    // On this device only (no Universal Clipboard to the user's other devices), and gone by itself soon after even if
    // the runner dies before it clears it: it may be a password.
    board.setItems([["public.utf8-plain-text": text]], options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(10)])
    let mine = board.changeCount
    // Its own item reads back without a prompt; a pasteboard that kept something else is not pasted from.
    guard board.string == text else { throw RunnerError("the pasteboard did not take the text to paste: nothing pasted") }
    let via = menu && before == 0 && pasteFromMenu(mark, in: a) ? "menu" : "shortcut"
    if via == "shortcut" { Quiescence.waiting { field.typeKey(XCUIKeyboardKey(rawValue: "v"), modifierFlags: .command) } }
    let end = Date().addingTimeInterval(3)
    var prompt = false
    var asked = false
    var now = count()
    while now == before && Date() < end {
      Thread.sleep(forTimeInterval: 0.1)
      now = count()
      // Asked once, after a moment: every look at an alert is a query of the whole shell.
      if now == before && !asked && Date() > end.addingTimeInterval(-2.4) {
        asked = true
        prompt = allowPaste(a)
      }
    }
    // The text stays on the pasteboard no longer than it is needed, unless something has written over it since.
    if board.changeCount == mine { board.items = [] }
    return (now != before, prompt ? " (a prompt to allow the paste was allowed)" : "", via)
  }

  /// Pastes into the marked field from its edit menu, as a person does: a long press on the field brings the menu up,
  /// and its Paste item is pressed. The menu works whatever the keyboard layout, and a paste the person chose from it
  /// asks no permission. The press waits for the field to stand still (`stillFrame`) and is tried three times: on a
  /// simulator with a hardware keyboard the first touch on the focused field brought no menu up and the form scrolled
  /// the field 67 points up (every time, a tap, a long press or a double tap alike); the next press, on the field where
  /// it then stood, did. False when no Paste item came up: nothing was pasted.
  private func pasteFromMenu(_ mark: FieldMark, in a: XCUIApplication) -> Bool {
    let item = a.menuItems.matching(NSPredicate(format: "label IN %@", Self.pasteLabels)).firstMatch
    for _ in 1...3 {
      guard let f = stillFrame(mark, in: a) else { return false }
      a.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: f.midX, dy: f.midY)).press(forDuration: 0.8)
      if item.waitForExistence(timeout: 1.5) {
        item.tap()
        return true
      }
    }
    return false
  }

  /// Where the marked field is once three reads in a row, over a quarter second, agree to a point — or after
  /// two seconds, where it was last. Nil when the field is gone.
  private func stillFrame(_ mark: FieldMark, in a: XCUIApplication) -> CGRect? {
    let end = Date().addingTimeInterval(2)
    var frames: [CGRect] = []
    while true {
      guard let f = locate(mark, in: a) else { return nil }
      frames.append(f)
      if frames.count >= 3, frames.suffix(3).allSatisfy({ abs($0.minY - f.minY) < 1 && abs($0.minX - f.minX) < 1 }) { return f }
      if Date() >= end { return f }
      Thread.sleep(forTimeInterval: 0.12)
    }
  }

  /// The Paste item's label: the menu has no identifier for it, only its title in the device's language, which UIKit
  /// translates from its own table.
  private static let pasteLabels: [String] = {
    let own = Bundle(identifier: "com.apple.UIKitCore")?.localizedString(forKey: "Paste", value: nil, table: nil)
    return Array(Set(["Paste", own].compactMap { $0 }))
  }()

  /// Allows a paste the system asks about — the prompt over the app or the shell whose buttons name the paste — and
  /// answers whether there was one.
  private func allowPaste(_ a: XCUIApplication) -> Bool {
    for alert in [a.alerts.firstMatch, systemAlert()] where alert.exists {
      let buttons = alert.buttons.allElementsBoundByIndex
      let allow = buttons.first { $0.label.localizedCaseInsensitiveContains("paste") && !$0.label.contains("Don") }
      guard let button = allow else { continue }
      button.tap()
      return true
    }
    return false
  }
  #endif

  /// Android key codes, so flows stay the same across platforms.
  private func key(_ req: [String: Any]) throws -> [String: Any] {
    let code = Int(double(req, "code", -1))
    let (a, _) = front(req)
    #if os(tvOS)
    let remote: [Int: XCUIRemote.Button] = [19: .up, 20: .down, 21: .left, 22: .right, 23: .select, 66: .select, 4: .menu, 82: .menu, 3: .home, 85: .playPause]
    guard let button = remote[code] else { throw RunnerError("no Siri Remote button for key code \(code)") }
    XCUIRemote.shared.press(button)
    #else
    #if os(iOS)
    // A combination from a hardware keyboard (an iPad's): Android's key code and meta flags as a key and modifiers.
    let meta = Int(double(req, "meta", 0))
    if meta != 0 {
      guard let k = Self.keyName(code) else { throw RunnerError("key code \(code) has no key on an Apple keyboard") }
      var flags: XCUIElement.KeyModifierFlags = []
      if meta & 0x1000 != 0 { flags.insert(.control) }
      if meta & 0x1 != 0 { flags.insert(.shift) }
      if meta & 0x2 != 0 { flags.insert(.option) }
      if meta & 0x10000 != 0 { flags.insert(.command) }
      a.typeKey(k, modifierFlags: flags)
      return [:]
    }
    #endif
    switch code {
    #if os(iOS) || os(visionOS)
    // visionOS: a press of the Digital Crown, which brings up Home.
    case 3: XCUIDevice.shared.press(.home)
    #endif
    case 66: a.typeText("\n")
    case 67: a.typeText(XCUIKeyboardKey.delete.rawValue)
    default: throw RunnerError("key code \(code) has no equivalent on this device (home, enter and del do)")
    }
    #endif
    _ = a
    return [:]
  }

  #if os(iOS)
  /// Android key codes as the keys `typeKey` takes: letters, digits and the named keys a shortcut uses.
  private static func keyName(_ code: Int) -> String? {
    if (29...54).contains(code) { return String(UnicodeScalar(UInt8(97 + code - 29))) }
    if (7...16).contains(code) { return String(code - 7) }
    let named: [Int: XCUIKeyboardKey] = [61: .tab, 66: .return, 67: .delete, 111: .escape, 62: .space, 19: .upArrow, 20: .downArrow, 21: .leftArrow, 22: .rightArrow, 112: .forwardDelete, 122: .home, 123: .end, 92: .pageUp, 93: .pageDown]
    return named[code]?.rawValue
  }
  #endif

  /// Turns the device: Android's rotation in degrees as an orientation. Simulators have no sensor, so `auto`
  /// A screen image: a downscaled JPEG, a brightness grid, or frames of a region.
  private func image(_ cmd: String, _ req: [String: Any]) throws -> [String: Any] {
    switch cmd {
    case "screenshot": return try Images.jpeg(scale: double(req, "scale", 0.5), quality: double(req, "quality", 70) / 100, marks: Marks.parse(req["marks"]))
    case "fingerprint": return try Images.fingerprint(cols: Int(double(req, "cols", 54)), masks: rects(req["masks"]))
    default: return try Images.frames(bounds: rects(req["bounds"].map { [$0] }).first, count: Int(double(req, "count", 4)), interval: double(req, "interval", 400) / 1000, size: Int(double(req, "size", 32)))
    }
  }

  /// is portrait again.
  private func rotate(_ req: [String: Any]) throws -> [String: Any] {
    #if os(iOS)
    let value = req["value"] as? String ?? ""
    let map: [String: UIDeviceOrientation] = ["0": .portrait, "90": .landscapeLeft, "180": .portraitUpsideDown, "270": .landscapeRight, "auto": .portrait]
    guard let o = map[value] else { throw RunnerError("rotate 0, 90, 180, 270 or auto") }
    XCUIDevice.shared.orientation = o
    Thread.sleep(forTimeInterval: 0.8)
    // Some screens stay portrait whatever the device does (the cover screen of a folded phone, an app that
    // supports portrait only): a turn that did not reach the app is an error, not a silent success.
    let frame = front(req).0.windows.firstMatch.frame
    if !frame.isEmpty, (frame.width > frame.height) != o.isLandscape {
      throw RunnerError("the screen stayed \(frame.width > frame.height ? "landscape" : "portrait") (\(Int(frame.width))x\(Int(frame.height))): this screen or the app does not turn to \(value)")
    }
    return ["rotation": value]
    #else
    throw RunnerError("this device does not rotate")
    #endif
  }

  /// The Digital Crown turned `steps` detents; a negative amount moves the content as a swipe up would.
  private func rotary(_ req: [String: Any]) throws -> [String: Any] {
    #if os(watchOS)
    let amount = double(req, "amount", -1), steps = double(req, "steps", 3)
    XCUIDevice.shared.rotateDigitalCrown(delta: -amount * steps * 0.05, velocity: .default)
    return [:]
    #else
    throw RunnerError("this device has no crown")
    #endif
  }

  /// A pointer on an iPad: hover, a secondary click, the wheel over the control or scroller under the point.
  private func mouse(_ req: [String: Any]) throws -> [String: Any] {
    #if os(iOS)
    let point = CGPoint(x: double(req, "x", 0), y: double(req, "y", 0))
    let action = req["action"] as? String ?? ""
    if action == "wheel" {
      let e = element(at: point, req) { Self.scrollable.contains($0) }?.element ?? front(req).0
      // A notch is about three lines, as a wheel's; a positive amount scrolls towards the top, which iOS takes
      // as a negative delta.
      e.scroll(byDeltaX: 0, deltaY: CGFloat(-double(req, "amount", -1) * 120))
      return [:]
    }
    let target = element(at: point, req) { _ in true }?.element
    guard let e = target else { throw RunnerError("nothing under \(Int(point.x)),\(Int(point.y))") }
    switch action {
    case "hover": e.hover()
    case "right": e.rightClick()
    default: throw RunnerError("mouse right|hover|wheel")
    }
    return [:]
    #else
    throw RunnerError("this device has no pointer")
    #endif
  }
}
