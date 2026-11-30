// The example's stand, asked by the app and the watch app alike.

import Foundation

enum Stand {
  /// The stand runs on the Mac. A simulator shares the Mac's network, and a physical iPhone has it on its own
  /// localhost through the runner's relay: localhost is the stand either way.
  static func hello() async -> String {
    do {
      var req = URLRequest(url: URL(string: "http://localhost:4100/hello")!)
      req.timeoutInterval = 3
      let (data, _) = try await URLSession.shared.data(for: req)
      return String(decoding: data, as: UTF8.self)
    } catch {
      return "failed: \(type(of: error))"
    }
  }
}
