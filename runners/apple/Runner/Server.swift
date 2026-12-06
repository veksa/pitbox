// A blocking JSON-lines server on 127.0.0.1. A simulator shares the Mac's network, so the host connects
// straight to this port. Everything runs on the test's main thread: XCUITest calls must be made there.
//
// Every request carries the token the host gave at the start (PITBOX_TOKEN): the port is open to every process of
// the Mac, or to every app on a phone's loopback, and the runner drives the whole UI. A request without it, or a line
// that is not JSON (a web page that reached the port sends an HTTP request line first), closes the connection.

import Darwin
import Foundation

struct RunnerError: Error {
  let message: String
  init(_ message: String) { self.message = message }
}

final class Server {
  private let listener: Int32
  private let token: String

  init(port: UInt16, token: String) throws {
    self.token = token
    listener = socket(AF_INET, SOCK_STREAM, 0)
    if listener < 0 { throw RunnerError("socket failed") }
    var yes: Int32 = 1
    setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
    var addr = sockaddr_in()
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")
    let bound = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size)) }
    }
    if bound != 0 { throw RunnerError("bind on port \(port) failed: \(String(cString: strerror(errno)))") }
    if listen(listener, 4) != 0 { throw RunnerError("listen failed") }
  }

  /// Serves one client at a time until `handle` asks to stop.
  func serve(_ handle: ([String: Any]) -> (reply: [String: Any], stop: Bool)) {
    while true {
      let client = accept(listener, nil, nil)
      if client < 0 { continue }
      var yes: Int32 = 1
      setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
      // A reply to a host that went away mid-call answers EPIPE instead of ending the runner with SIGPIPE.
      setsockopt(client, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
      var buffer = Data()
      var chunk = [UInt8](repeating: 0, count: 65536)
      var stop = false
      reading: while true {
        let n = recv(client, &chunk, chunk.count, 0)
        if n <= 0 { break }
        buffer.append(chunk, count: n)
        while let nl = buffer.firstIndex(of: 0x0A) {
          let line = buffer.subdata(in: buffer.startIndex..<nl)
          buffer.removeSubrange(buffer.startIndex...nl)
          if line.isEmpty { continue }
          guard var req = (try? JSONSerialization.jsonObject(with: line)) as? [String: Any] else { break reading }
          guard let sent = req.removeValue(forKey: "token") as? String, Server.same(sent, token) else { break reading }
          let (reply, done) = handle(req)
          send(client, reply)
          if done {
            stop = true
            break reading
          }
        }
      }
      close(client)
      if stop { break }
    }
    close(listener)
  }

  /// Compared in full whatever differs first, so the time a refusal takes tells nothing about the token.
  private static func same(_ a: String, _ b: String) -> Bool {
    let x = Array(a.utf8), y = Array(b.utf8)
    var diff = x.count ^ y.count
    for i in 0..<max(x.count, y.count) { diff |= Int(i < x.count ? x[i] : 0) ^ Int(i < y.count ? y[i] : 0) }
    return diff == 0
  }

  private func send(_ client: Int32, _ obj: [String: Any]) {
    guard var data = try? JSONSerialization.data(withJSONObject: obj) else { return }
    data.append(0x0A)
    data.withUnsafeBytes { raw in
      var off = 0
      while off < raw.count {
        let n = Darwin.send(client, raw.baseAddress!.advanced(by: off), raw.count - off, 0)
        if n <= 0 { return }
        off += n
      }
    }
  }
}
