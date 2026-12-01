// The app's own requests against real redirects (fe#568): two servers on this Mac, the second one
// another address to the first (another port).
import Network
import XCTest

@testable import WatchCore

/// A small HTTP server. Records each request and closes without a response if `answer` returns nil.
final class TestServer: @unchecked Sendable {
  struct Request {
    var line: String
    var authorization: String?
    var body: String
  }

  typealias Answer = (status: Int, location: String?, body: String)

  private let listener: NWListener
  private let queue = DispatchQueue(label: "test-server")
  private let lock = NSLock()
  private var seen: [Request] = []
  private let answer: @Sendable (String) -> Answer?

  init(_ answer: @escaping @Sendable (String) -> Answer?) async throws {
    self.answer = answer
    let parameters = NWParameters.tcp
    parameters.requiredInterfaceType = .loopback
    listener = try NWListener(using: parameters)
    listener.newConnectionHandler = { [weak self] connection in
      guard let self else { return }
      connection.start(queue: self.queue)
      self.read(connection, Data())
    }
    try await withCheckedThrowingContinuation { (ready: CheckedContinuation<Void, Error>) in
      listener.stateUpdateHandler = { state in
        switch state {
        case .ready: ready.resume()
        case .failed(let e): ready.resume(throwing: e)
        default: break
        }
      }
      listener.start(queue: queue)
    }
    listener.stateUpdateHandler = nil
  }

  var base: String { "http://127.0.0.1:\(listener.port!.rawValue)" }
  var requests: [Request] { lock.withLock { seen } }
  func stop() { listener.cancel() }

  private func read(_ connection: NWConnection, _ had: Data) {
    connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { data, _, done, error in
      let got = had + (data ?? Data())
      let text = String(decoding: got, as: UTF8.self)
      guard let end = text.range(of: "\r\n\r\n") else {
        if !done, error == nil { self.read(connection, got) }
        return
      }
      let head = text[..<end.lowerBound].components(separatedBy: "\r\n")
      let body = String(text[end.upperBound...])
      func header(_ name: String) -> String? {
        head.dropFirst().first { $0.lowercased().hasPrefix(name + ":") }?.dropFirst(name.count + 1).trimmingCharacters(in: .whitespaces)
      }
      if body.utf8.count < Int(header("content-length") ?? "0") ?? 0 {
        self.read(connection, got)
        return
      }
      let line = head[0].components(separatedBy: " ").prefix(2).joined(separator: " ")
      self.lock.withLock { self.seen.append(Request(line: line, authorization: header("authorization"), body: body)) }
      guard let a = self.answer(line) else { connection.cancel(); return }
      let location = a.location.map { "Location: \($0)\r\n" } ?? ""
      let reply = "HTTP/1.1 \(a.status) X\r\n\(location)Content-Length: \(a.body.utf8.count)\r\nConnection: close\r\n\r\n\(a.body)"
      connection.send(content: Data(reply.utf8), completion: .contentProcessed { _ in connection.cancel() })
    }
  }
}

final class RedirectsTests: XCTestCase {
  private let session = URLSession(configuration: .ephemeral)

  override func tearDown() { session.invalidateAndCancel() }

  private func request(_ method: String, _ url: String) -> URLRequest {
    var r = URLRequest(url: URL(string: url)!, timeoutInterval: 10)
    r.httpMethod = method
    r.setValue("Bearer t", forHTTPHeaderField: "Authorization")
    if method == "POST" { r.httpBody = Data("listened".utf8) }
    return r
  }

  // Denied: elsewhere with the body, and as a GET without it, there or at the same address.
  func testAPostRedirectedElsewhereGoesNowhere() async throws {
    let other = try await TestServer { _ in (200, nil, "{}") }
    defer { other.stop() }
    for status in [301, 302, 303, 307, 308] {
      let server = try await TestServer { line in line == "POST /a" ? (status, other.base + "/a", "") : (200, nil, "{}") }
      defer { server.stop() }
      do {
        _ = try await Redirects.data(for: request("POST", server.base + "/a"), on: session)
        XCTFail("\(status) followed")
      } catch let e as URLError {
        XCTAssertEqual(e.code, .redirectToNonExistentLocation, "no answer: \(status)")
        XCTAssertTrue(AddressPicker.noAnswer(e))
      }
      XCTAssertEqual(server.requests.map(\.line), ["POST /a"])
    }
    XCTAssertTrue(other.requests.isEmpty)
    // Another spelling of this Mac is another host.
    let server = try await TestServer { _ in (307, other.base.replacingOccurrences(of: "127.0.0.1", with: "localhost") + "/a", "") }
    defer { server.stop() }
    let answer = try? await Redirects.data(for: request("POST", server.base + "/a"), on: session)
    XCTAssertNil(answer)
    XCTAssertTrue(other.requests.isEmpty)
  }

  // Denied: a redirect that names no place, or none a request can go to, is no word of the server's.
  func testARedirectNowhereIsNoAnswer() async throws {
    // A 304, 305 or 306 is followed nowhere, a Location or not.
    let answers: [(Int, String?)] = [(302, nil), (302, " "), (302, "market://details"), (304, nil), (305, "/x"), (306, nil)]
    for (status, location) in answers {
      for method in ["GET", "POST"] {
        let server = try await TestServer { _ in (status, location, status == 304 ? "" : "{}") }
        defer { server.stop() }
        do {
          _ = try await Redirects.data(for: request(method, server.base + "/a"), on: session)
          XCTFail("\(method) \(status) \(location ?? "-") answered")
        } catch { XCTAssertTrue(AddressPicker.noAnswer(error), "\(method) \(status) \(location ?? "-")") }
        XCTAssertEqual(server.requests.map(\.line), ["\(method) /a"])
      }
    }
  }

  func testAPostMadeAGetIsNoAnswer() async throws {
    for status in [301, 302, 303] {
      let server = try await TestServer { line in line == "POST /a" ? (status, "/a/", "") : (200, nil, "{}") }
      defer { server.stop() }
      let answer = try? await Redirects.data(for: request("POST", server.base + "/a"), on: session)
      XCTAssertNil(answer, "\(status)")
      XCTAssertEqual(server.requests.map(\.line), ["POST /a"])
    }
  }

  // Denied: from its own address it may go on, but the next hop is not it.
  func testAPostSentElsewhereByItsOwnAddressLater() async throws {
    let other = try await TestServer { _ in (200, nil, "{}") }
    defer { other.stop() }
    let server = try await TestServer { line in line == "POST /a" ? (308, "/a/", "") : (307, other.base + "/a", "") }
    defer { server.stop() }
    let answer = try? await Redirects.data(for: request("POST", server.base + "/a"), on: session)
    XCTAssertNil(answer)
    XCTAssertEqual(server.requests.map(\.line), ["POST /a", "POST /a/"])
    XCTAssertTrue(other.requests.isEmpty)
  }

  // Allowed: the same address under another path, with the token and the body.
  func testAPostRedirectedAtItsOwnAddressKeepsTokenAndBody() async throws {
    for status in [307, 308] {
      let server = try await TestServer { line in line == "POST /a" ? (status, "/a/", "") : (200, nil, "{}") }
      defer { server.stop() }
      let answer = try await Redirects.data(for: request("POST", server.base + "/a"), on: session)
      XCTAssertFalse(answer.bare)
      XCTAssertEqual(server.requests.map(\.line), ["POST /a", "POST /a/"])
      XCTAssertEqual(server.requests.map(\.authorization), ["Bearer t", "Bearer t"])
      XCTAssertEqual(server.requests.map(\.body), ["listened", "listened"])
    }
  }

  // Allowed: a GET goes on elsewhere, but its token does not, nor comes back with it.
  func testAGetRedirectedElsewhereLeavesItsTokenBehind() async throws {
    let other = try await TestServer { line in line == "GET /a" ? (200, nil, "{}") : (302, nil, "") }
    defer { other.stop() }
    for status in [301, 302, 303, 307, 308] {
      let server = try await TestServer { line in line == "GET /a" ? (status, "/a/", "") : (status, other.base + "/a", "") }
      defer { server.stop() }
      let answer = try await Redirects.data(for: request("GET", server.base + "/a"), on: session)
      XCTAssertTrue(answer.bare, "\(status)")
      XCTAssertEqual(server.requests.map(\.authorization), ["Bearer t", "Bearer t"], "\(status)")
    }
    XCTAssertEqual(other.requests.map(\.line), Array(repeating: "GET /a", count: 5))
    XCTAssertEqual(other.requests.compactMap(\.authorization), [])
  }

  func testATokenLeftBehindDoesNotComeBack() async throws {
    let home = Back()
    let other = try await TestServer { _ in (302, home.url, "") }
    defer { other.stop() }
    let server = try await TestServer { line in
      switch line {
      case "GET /a": return (302, other.base + "/a", "")
      case "GET /b": return (302, "/c", "")
      default: return (200, nil, "{}")
      }
    }
    defer { server.stop() }
    home.url = server.base + "/b"
    let answer = try await Redirects.data(for: request("GET", server.base + "/a"), on: session)
    XCTAssertTrue(answer.bare)
    XCTAssertEqual(server.requests.map(\.line), ["GET /a", "GET /b", "GET /c"])
    XCTAssertEqual(server.requests.map(\.authorization), ["Bearer t", nil, nil])
    XCTAssertEqual(other.requests.compactMap(\.authorization), [])
  }

  func testNoRedirectIsTheAnswerItself() async throws {
    let server = try await TestServer { _ in (401, nil, "no") }
    defer { server.stop() }
    let answer = try await Redirects.data(for: request("POST", server.base + "/a"), on: session)
    XCTAssertEqual((answer.response as? HTTPURLResponse)?.statusCode, 401)
    XCTAssertFalse(answer.bare)
    XCTAssertEqual(answer.data, Data("no".utf8))
  }

  private final class Back: @unchecked Sendable {
    var url: String?
  }
}
