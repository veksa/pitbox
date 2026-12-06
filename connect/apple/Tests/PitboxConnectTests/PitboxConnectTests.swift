import XCTest
@testable import PitboxConnect

final class PitboxConnectTests: XCTestCase {
  private var defaults: UserDefaults!

  override func setUp() {
    defaults = UserDefaults(suiteName: "pitbox-connect-tests-\(UUID().uuidString)")
  }

  func testSavesHostsFromAConnectLinkAndMirrorsTheDevServer() {
    let link = URL(string: "pitbox.com.example.app://connect?devserver=192.168.1.5:8082&api=api.example.test:3000")!
    XCTAssertTrue(PitboxConnect.handle(link, defaults: defaults))
    XCTAssertEqual(PitboxConnect.host("devserver", defaults: defaults), "192.168.1.5:8082")
    XCTAssertEqual(defaults.string(forKey: "RCT_jsLocation"), "192.168.1.5:8082")
    XCTAssertEqual(PitboxConnect.url("api", defaults: defaults)?.absoluteString, "http://api.example.test:3000")
    XCTAssertEqual(PitboxConnect.hosts(defaults: defaults), ["devserver": "192.168.1.5:8082", "api": "api.example.test:3000"])
  }

  func testAnEmptyValueForgetsAHost() {
    PitboxConnect.handle(URL(string: "pitbox.com.example.app://connect?devserver=localhost:8082")!, defaults: defaults)
    PitboxConnect.handle(URL(string: "pitbox.com.example.app://connect?devserver=")!, defaults: defaults)
    XCTAssertNil(PitboxConnect.host("devserver", defaults: defaults))
    XCTAssertNil(defaults.string(forKey: "RCT_jsLocation"))
  }

  func testLeavesOtherLinksToTheApp() {
    XCTAssertFalse(PitboxConnect.handle(URL(string: "myapp://item/42")!, defaults: defaults))
    XCTAssertFalse(PitboxConnect.handle(URL(string: "pitbox.com.example.app://other?devserver=x:1")!, defaults: defaults))
    XCTAssertNil(PitboxConnect.host("devserver", defaults: defaults))
  }

  func testKeepsOutHostsOnTheInternetThatAnyWebPageCouldName() {
    let link = URL(string: "pitbox.com.example.app://connect?devserver=attacker.example.com:8081&api=8.8.8.8:443&media=10.0.0.7:9000")!
    XCTAssertTrue(PitboxConnect.handle(link, defaults: defaults))
    XCTAssertNil(PitboxConnect.host("devserver", defaults: defaults))
    XCTAssertNil(defaults.string(forKey: "RCT_jsLocation"))
    XCTAssertNil(PitboxConnect.host("api", defaults: defaults))
    XCTAssertEqual(PitboxConnect.host("media", defaults: defaults), "10.0.0.7:9000")
    for local in ["localhost:8081", "127.0.0.1:8081", "[::1]:8081", "172.20.1.2:80", "100.101.1.2:8081", "devbox:8081", "devbox.local:8081", "api.example.test:3000"] {
      XCTAssertTrue(PitboxConnect.isLocalHost(local), local)
    }
    for remote in ["example.com:80", "172.32.0.1:80", "1.2.3.4:80", "[2001:db8::1]:80"] {
      XCTAssertFalse(PitboxConnect.isLocalHost(remote), remote)
    }
  }

  func testFallsBackWhenUnset() {
    let fallback = URL(string: "https://api.example.test")!
    XCTAssertEqual(PitboxConnect.url("api", fallback: fallback, defaults: defaults), fallback)
  }
}
