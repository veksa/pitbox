// What every part of the Mac runner stands on: the error a command fails with and the wait that keeps AppKit current.

import Foundation

struct RunnerError: Error {
  let message: String
  init(_ message: String) { self.message = message }
}

/// Waits with the run loop going: AppKit learns of apps that start, quit and come to the front only through it.
func pause(_ seconds: TimeInterval) {
  RunLoop.current.run(until: Date().addingTimeInterval(max(0, seconds)))
}
