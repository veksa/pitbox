// The runner is one long test: it serves commands until the host sends `shutdown` or kills xcodebuild.

import XCTest

final class RunnerTests: XCTestCase {
  /// An XCUITest failure inside a command (an event it could not synthesize) ends the test, and the runner with
  /// it, once recorded. It becomes that command's error instead.
  override func record(_ issue: XCTIssue) {
    Commands.issues.append(issue.compactDescription)
  }

  func testServe() throws {
    continueAfterFailure = true
    let env = ProcessInfo.processInfo.environment
    let port = UInt16(env["PITBOX_PORT"] ?? "") ?? 7913
    NSLog("pitbox: starting on port %d", Int(port))
    // Without a token from the host nobody can drive it: a random one no host knows.
    let token = env["PITBOX_TOKEN"].flatMap { $0.isEmpty ? nil : $0 } ?? UUID().uuidString
    let server = try Server(port: port, token: token)
    NSLog("pitbox=ready port=%d", Int(port))
    Quiescence.skip()
    let commands = Commands()
    server.serve { commands.handle($0) }
    NSLog("pitbox: stopped")
  }
}
