// Sends a Mac keyboard's keys to a booted simulator the way Xcode's device window does. Runs on the Mac (not inside
// the simulator) and talks to the simulator's HID service through SimulatorKit's legacy HID client.
//
//   hid <udid> key <usage>[+<usage>…] …   each argument a chord of USB HID keyboard usages (page 7, hex): the
//                                         usages go down in order and come up in reverse, like a person's fingers
//   hid <udid> tap <x> <y>                a finger's tap at a point of the upright screen, in points
//   hid <udid> serve                      the same commands one per line on stdin (`tap 120 300`, `key e3+09`),
//                                         each answered `ok` or `error <why>` on stdout: one client for many events
//
// A tap is a third of the time XCUITest takes to synthesize one (about 40 ms against 200 ms here): the touch goes
// straight to the simulator's digitizer, addressed to its main screen (`0x40000000 | 1`). The digitizer's own
// target (0x32) takes the message and nothing reaches the screen in Xcode 27.
//
// Why not XCUITest: on visionOS `typeKey` reaches UIKit's key commands but not the GameController framework, where
// a headset app reads the keyboard for its 3D content (an immersive space has no focused view). These events come
// from the simulator's own keyboard, as a person's would.
//
// The same client takes no game controller in Xcode 27: SimulatorKit builds the message
// (IndigoHIDMessageForGameControllerEvent) and the simulator accepts it, and nothing reaches the app's controller.

import Foundation
import CoreGraphics
import ObjectiveC

func fail(_ message: String) -> Never {
  FileHandle.standardError.write("\(message)\n".data(using: .utf8)!)
  exit(2)
}

let args = CommandLine.arguments
guard args.count >= 3 else { fail("usage: hid <udid> key <usage>[+<usage>…] … | tap <x> <y> | serve") }
let developer = ProcessInfo.processInfo.environment["DEVELOPER_DIR"] ?? "/Applications/Xcode.app/Contents/Developer"

guard dlopen("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator", RTLD_NOW) != nil else { fail("CoreSimulator is not installed") }
let kitPath = URL(fileURLWithPath: developer).deletingLastPathComponent().appendingPathComponent("SharedFrameworks/SimulatorKit.framework/SimulatorKit").path
guard let kit = dlopen(kitPath, RTLD_NOW) else { fail("this Xcode has no SimulatorKit at \(kitPath)") }

func symbol<T>(_ name: String, _ type: T.Type) -> T {
  guard let s = dlsym(kit, name) else { fail("this Xcode's SimulatorKit has no \(name)") }
  return unsafeBitCast(s, to: type)
}

typealias KeyMessage = @convention(c) (UInt32, UInt32) -> UnsafeMutableRawPointer?
let keyMessage = symbol("IndigoHIDMessageForKeyboardArbitrary", KeyMessage.self)
typealias MouseMessage = @convention(c) (UnsafeMutablePointer<CGPoint>?, UnsafeMutablePointer<CGPoint>?, UInt32, UInt, CGSize, UInt32) -> UnsafeMutableRawPointer?
let mouseMessage = symbol("IndigoHIDMessageForMouseNSEvent", MouseMessage.self)

/// The simulator by its UDID, from the device set CoreSimulator keeps for this Xcode.
func device(_ udid: String) -> NSObject {
  guard let contextType = NSClassFromString("SimServiceContext") as? NSObject.Type else { fail("CoreSimulator has no SimServiceContext") }
  let shared = NSSelectorFromString("sharedServiceContextForDeveloperDir:error:")
  typealias Shared = @convention(c) (AnyClass, Selector, NSString, UnsafeMutablePointer<NSError?>?) -> NSObject?
  var error: NSError?
  guard let context = unsafeBitCast(method_getImplementation(class_getClassMethod(contextType, shared)!), to: Shared.self)(contextType, shared, developer as NSString, &error) else { fail("no simulator service: \(error?.localizedDescription ?? "?")") }
  let setSelector = NSSelectorFromString("defaultDeviceSetWithError:")
  typealias DeviceSet = @convention(c) (NSObject, Selector, UnsafeMutablePointer<NSError?>?) -> NSObject?
  guard let set = unsafeBitCast(context.method(for: setSelector), to: DeviceSet.self)(context, setSelector, &error) else { fail("no device set: \(error?.localizedDescription ?? "?")") }
  guard let id = UUID(uuidString: udid), let devices = set.value(forKey: "devicesByUDID") as? [UUID: NSObject], let d = devices[id] else { fail("no simulator \(udid)") }
  return d
}

/// The client that carries HID messages into the simulator; each `send` waits until the message is delivered.
final class Client {
  private let client: NSObject
  private let sendSelector = NSSelectorFromString("sendWithMessage:freeWhenDone:completionQueue:completion:")
  private let queue = DispatchQueue(label: "hid")

  init(_ device: NSObject) {
    guard let type = NSClassFromString("_TtC12SimulatorKit24SimDeviceLegacyHIDClient") as? NSObject.Type else { fail("this Xcode's SimulatorKit has no HID client") }
    let initSelector = NSSelectorFromString("initWithDevice:error:")
    typealias Init = @convention(c) (AnyObject, Selector, AnyObject, UnsafeMutablePointer<NSError?>?) -> NSObject?
    var error: NSError?
    let allocated = type.perform(NSSelectorFromString("alloc"))!.takeUnretainedValue()
    guard let c = unsafeBitCast(class_getMethodImplementation(type, initSelector)!, to: Init.self)(allocated, initSelector, device, &error) else { fail("the simulator's HID service refused: \(error?.localizedDescription ?? "?")") }
    client = c
  }

  func send(_ message: UnsafeMutableRawPointer?) {
    if let failure = trySend(message) { fail(failure) }
  }

  /// Sends one message; the reason when the simulator did not take it.
  func trySend(_ message: UnsafeMutableRawPointer?) -> String? {
    guard let message else { return "SimulatorKit made no message" }
    typealias Send = @convention(c) (AnyObject, Selector, UnsafeMutableRawPointer, Bool, DispatchQueue?, (@convention(block) (NSError?) -> Void)?) -> Void
    let done = DispatchSemaphore(value: 0)
    var failure: NSError?
    unsafeBitCast(client.method(for: sendSelector), to: Send.self)(client, sendSelector, message, true, queue) { e in
      failure = e
      done.signal()
    }
    if done.wait(timeout: .now() + 5) == .timedOut { return "the simulator did not take the HID message in 5 s" }
    if let failure { return "the simulator refused the HID message: \(failure.localizedDescription)" }
    return nil
  }
}

let simulator = device(args[1])
let client = Client(simulator)
let pause = { (ms: Double) in _ = usleep(UInt32(ms * 1000)) }

/// The upright screen in points, from the device type: its pixels over its scale.
let screen: CGSize = {
  guard let type = simulator.value(forKey: "deviceType") as? NSObject, let pixels = (type.value(forKey: "mainScreenSize") as? NSValue)?.sizeValue, let scale = (type.value(forKey: "mainScreenScale") as? NSNumber)?.doubleValue, scale > 0, pixels.width > 0 else { return .zero }
  return CGSize(width: pixels.width / scale, height: pixels.height / scale)
}()

/// The main screen, as a touch's target: the digitizer's own (0x32) reaches no screen.
let mainScreen: UInt32 = 0x4000_0001

/// A touch going down (1) or up (2) at a point of the screen as a fraction of its width and height. SimulatorKit
/// builds it for a mouse; the fractions are set in both of its payloads (the second is the contact's copy).
func touch(_ x: Double, _ y: Double, _ phase: UInt) -> UnsafeMutableRawPointer? {
  var p = CGPoint(x: x, y: y)
  guard let m = mouseMessage(&p, nil, mainScreen, phase, CGSize(width: 1, height: 1), 0) else { return nil }
  let inner = Int(m.load(fromByteOffset: 0x18, as: UInt32.self))
  for payload in [0, inner] {
    m.storeBytes(of: x, toByteOffset: 0x3c + payload, as: Double.self)
    m.storeBytes(of: y, toByteOffset: 0x44 + payload, as: Double.self)
  }
  return m
}

/// Runs one command; the reason when it failed.
func perform(_ words: [String]) -> String? {
  switch words.first {
  case "key":
    for chord in words.dropFirst() {
      var usages: [UInt32] = []
      for part in chord.split(separator: "+") {
        guard let u = UInt32(part, radix: 16) else { return "not a hex usage: \(part)" }
        usages.append(u)
      }
      for u in usages { if let e = client.trySend(keyMessage(u, 1)) { return e } }
      pause(40)
      for u in usages.reversed() { if let e = client.trySend(keyMessage(u, 2)) { return e } }
      pause(60)
    }
    return nil
  case "tap":
    guard words.count == 3, let x = Double(words[1]), let y = Double(words[2]) else { return "tap <x> <y>" }
    guard screen.width > 0 else { return "this simulator's device type has no screen size" }
    let fx = x / screen.width, fy = y / screen.height
    guard (0...1).contains(fx), (0...1).contains(fy) else { return "\(Int(x)),\(Int(y)) is off the \(Int(screen.width))x\(Int(screen.height)) screen" }
    if let e = client.trySend(touch(fx, fy, 1)) { return e }
    // Down for about a frame, as XCUITest's own tap.
    pause(20)
    return client.trySend(touch(fx, fy, 2))
  default:
    return "hid <udid> key <usage>[+<usage>…] … | tap <x> <y> | serve"
  }
}

if args[2] == "serve" {
  setvbuf(stdout, nil, _IOLBF, 0)
  while let line = readLine() {
    let words = line.split(separator: " ").map(String.init)
    if words.isEmpty { continue }
    if let e = perform(words) { print("error \(e)") } else { print("ok") }
  }
  exit(0)
}
if let e = perform(Array(args[2...])) { fail(e) }
print("ok")
