import os
import XCTest

@testable import WatchCore

/// Return the URL that served the probe, as URLSession does after a redirect or an HSTS upgrade.
private final class ProbeProtocol: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

  override func startLoading() {
    let url = request.url!
    let me = url.path.hasSuffix("/me")
    XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), me ? "Bearer t" : nil)
    if me { XCTAssertEqual(url.absoluteString, "https://same.test:8443/books/api/v1/me") }
    let destination: String
    switch url.host {
    case "same.test", "wrong.test", "empty.test":
      destination = me ? url.absoluteString : "https://\(url.host!):8443/books/api/v1/server"
    case "downgrade.test": destination = "http://downgrade.test/api/v1/server"
    case "foreign.test": destination = "https://elsewhere.test/api/v1/server"
    default: destination = url.absoluteString
    }
    let response = HTTPURLResponse(url: URL(string: destination)!, statusCode: Int(url.host!.components(separatedBy: ".")[0]) ?? 200,
                                   httpVersion: "HTTP/1.1", headerFields: nil)!
    let id = url.host == "wrong.test" ? "another" : url.host == "empty.test" ? "" : "srv"
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data((me ? #"{"id":7}"# : "{\"server_id\":\"\(id)\"}").utf8))
    client?.urlProtocolDidFinishLoading(self)
  }

  override func stopLoading() {}
}

/// Script the HTTPS check, HTTP home and optional away endpoint independently of DNS or TLS.
private final class PairingProtocol: URLProtocol {
  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    let url = request.url!
    let host = url.host!
    XCTAssertNil(request.value(forHTTPHeaderField: "Authorization"))
    var code = 200
    let body: String
    if request.httpMethod == "GET" {
      XCTAssertEqual(url.path, "/api/v1/server")
      var id = "srv"
      switch (url.scheme, host) {
      case ("https", "pair-timeout.test"), ("https", "pair-home-other.test"), ("https", "pair-away-post-timeout.test"),
        ("https", "pair-away-proxy.test"), ("https", "pair-away-refusal.test"), ("https", "pair-away-other.test"),
        ("https", "pair-used.test"), ("https", "pair-used-away.test"), ("https", "silent-away.test"):
        client?.urlProtocol(self, didFailWithError: URLError(.timedOut))
        return
      case ("https", "pair-lost.test"):
        client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
        return
      case ("https", "pair-408.test"): code = 408
      case ("https", "pair-429.test"): code = 429
      case ("https", "pair-500.test"): code = 500
      case ("https", "pair-504.test"): code = 504
      case ("https", "pair-511.test"): code = 511
      case ("https", "pair-refusal.test"), ("https", "pair-refusal-away.test"), ("https", "refusing-away.test"),
        ("https", "pair-refusal-silent-away.test"): code = 403
      case ("https", "pair-proxy.test"), ("https", "pair-proxy-away.test"), ("https", "proxied-away.test"): code = 401
      case ("https", "pair-other.test"), ("https", "pair-other-away.test"), ("http", "pair-home-other.test"),
        ("https", "other-away.test"):
        id = "elsewhere"
      default: break
      }
      body = #"{"server_id":"\#(id)"}"#
    } else {
      XCTAssertEqual(request.httpMethod, "POST")
      XCTAssertEqual(url.path, "/api/v1/auth/exchange")
      if host == "pair-away.test" {
        client?.urlProtocol(self, didFailWithError: URLError(.timedOut))
        return
      }
      if host == "pair-post-lost.test" {
        client?.urlProtocol(self, didFailWithError: URLError(.networkConnectionLost))
        return
      }
      body = #"{"token":"session","server_id":"srv","user":{"id":7,"username":"reader"}}"#
    }
    let response = HTTPURLResponse(url: url, statusCode: code, httpVersion: nil, headerFields: nil)!
    client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: Data(body.utf8))
    client?.urlProtocolDidFinishLoading(self)
  }
}

@MainActor
final class AddressProofTests: XCTestCase {
  private func session(_ protocolClass: URLProtocol.Type = ProbeProtocol.self) -> URLSession {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [protocolClass]
    return URLSession(configuration: config)
  }

  func testOnlyTheMatchingHTTPSAnswerGetsTheToken() async throws {
    let session = session()
    defer { session.invalidateAndCancel() }
    let pick = AddressPick(probe: { await APIClient.answerAt($0, timeout: 2, session: session) })
    let http = "http://same.test"
    let https = "https://same.test:8443/books"
    let base = await pick.proven(serverURL: http, addresses: nil, serverId: "srv")
    XCTAssertEqual(base, https)
    XCTAssertEqual(pick.tokenBase(serverURL: http, addresses: nil), https)
    XCTAssertFalse(pick.holds(http))
    XCTAssertFalse(pick.rechecks(serverURL: http, addresses: nil), "the paired URL's own pick is not asked again each recheck")
    let pairing = try await APIClient(base: http, token: nil, session: session).pairingBase(serverId: "srv")
    XCTAssertEqual(pairing, https)
    pick.start(at: pairing, via: http)
    XCTAssertEqual(pick.tokenBase(serverURL: http, addresses: nil), https)
    XCTAssertFalse(pick.holds(http))
    let me = try await APIClient(base: XCTUnwrap(base), token: "t", session: session).me()
    XCTAssertEqual(me, 7)

    for (url, expected) in [("http://wrong.test", "srv"), ("http://foreign.test", "srv"),
                            ("https://downgrade.test", "srv"), ("http://empty.test", "")] {
      await pick.repick(serverURL: url, addresses: nil, serverId: expected)
      XCTAssertNil(pick.tokenBase(serverURL: url, addresses: nil), url)
      do {
        _ = try await APIClient(base: url, token: nil, session: session).pairingBase(serverId: expected)
        XCTFail("Allowed pairing at \(url)")
      } catch {}
    }
  }

  func testCapabilityCheckOnlyUsesFreshAnswersAtTheSourceAndHTTPSBase() {
    let base = "http://books.test"
    let https = "https://books.test:8443"
    let now = ContinuousClock.now
    for current in [base, https] {
      let pick = AddressPick(probe: { _ in nil }, now: { now })
      pick.start(at: current)
      var takenBack: [String] = []
      pick.checkDownloads = { if case .disproved(let url) = $0 { takenBack.append(url) } }
      func accepts(_ id: String, age: Int) -> Bool {
        pick.acceptsServerInfo(ServerInfo(serverId: id), serverId: "srv", from: base, at: https, asked: now - .seconds(age))
      }
      XCTAssertFalse(accepts("other", age: 90))
      XCTAssertFalse(accepts("srv", age: 90))
      XCTAssertTrue(pick.holds(current))
      XCTAssertTrue(takenBack.isEmpty)
      XCTAssertTrue(accepts("srv", age: 89))
      XCTAssertEqual(pick.holds(current), current == https)
      XCTAssertTrue(takenBack.isEmpty)
      pick.start(at: current)
      XCTAssertFalse(accepts("other", age: 0))
      XCTAssertFalse(pick.holds(current))
      XCTAssertEqual(takenBack, [base, https])
    }
  }

  func testPairingCheckWithNoWordAllowsProvenHomeAndARefusalOrAnotherServerOnlyAway() async throws {
    let session = session(PairingProtocol.self)
    defer { session.invalidateAndCancel() }
    /// Each mode's base is `https://pair-<mode>.test:8080`, its home the same host over http.
    struct Case { var away: String?; var used = false; var allowed: Bool; var home: Bool; var post: String? }
    let good = "https://good-away.test"
    let cases: [String: Case] = [
      // No word from the base's check: 429 and any 5xx, like a timeout, fall through to a proven home.
      "timeout": Case(away: nil, allowed: true, home: true, post: "home"),
      "408": Case(away: nil, allowed: true, home: true, post: "home"),
      "429": Case(away: nil, allowed: true, home: true, post: "home"),
      "500": Case(away: nil, allowed: true, home: true, post: "home"),
      "504": Case(away: nil, allowed: true, home: true, post: "home"),
      "511": Case(away: nil, allowed: true, home: true, post: "home"),
      // A connection lost before the check answered: no word, the token never left.
      "lost": Case(away: nil, allowed: true, home: true, post: "home"),
      // A connection lost after the POST went: the server may have used the token, so home never gets it.
      "post-lost": Case(away: nil, allowed: false, home: false, post: "https://pair-post-lost.test:8080"),
      // A refusal or another server at the base rules out its home, not away.
      "refusal": Case(away: nil, allowed: false, home: false, post: nil),
      "refusal-away": Case(away: good, allowed: true, home: false, post: good),
      "other": Case(away: nil, allowed: false, home: false, post: nil),
      "other-away": Case(away: good, allowed: true, home: false, post: good),
      "refusal-silent-away": Case(away: "https://silent-away.test", allowed: false, home: false, post: nil),
      "home-other": Case(away: nil, allowed: false, home: true, post: nil),
      "away-post-timeout": Case(away: "https://pair-away.test", allowed: false, home: false, post: "https://pair-away.test"),
      "proxy": Case(away: "home", allowed: false, home: false, post: nil),
      "proxy-away": Case(away: "https://bypass.test", allowed: true, home: false, post: "https://bypass.test"),
      // At away, before the POST: a proxy's refusal or another server goes on, the server's own refusal stops.
      "away-proxy": Case(away: "https://proxied-away.test", allowed: true, home: true, post: "home"),
      "away-other": Case(away: "https://other-away.test", allowed: true, home: true, post: "home"),
      "away-refusal": Case(away: "https://refusing-away.test", allowed: false, home: false, post: nil),
      // An earlier POST of this token timed out: home never gets it, an https away still does.
      "used": Case(away: nil, used: true, allowed: false, home: false, post: nil),
      "used-away": Case(away: good, used: true, allowed: true, home: false, post: good),
    ]
    for (mode, c) in cases {
      let base = "https://pair-\(mode).test:8080"
      let home = "http://pair-\(mode).test:8080"
      let away = c.away == "home" ? home : c.away
      let pair = PairMessage(serverId: "srv", serverName: "", userId: 7, userName: "", baseURL: base, serverURL: base,
                             addresses: ServerAddresses(home: home, away: away), pairingToken: "pair", expiresAt: .distantFuture, phoneName: "")
      var probes: [String] = []
      var posts: [String] = []
      do {
        let result = try await AddressPicker.exchange(base: base, addresses: pair.addresses, serverId: pair.serverId,
          tokenMaybeUsed: c.used,
          attempt: { url in
            let at = try await APIClient(base: url, token: nil, session: session).pairingBase(serverId: pair.serverId)
            posts.append(at)
            return try await APIClient(base: at, token: nil, session: session).exchange(pair, deviceName: "Watch").session
          }, probe: {
            probes.append($0)
            return await APIClient.answerAt($0, timeout: 2, session: session)
          })
        XCTAssertTrue(c.allowed, mode)
        XCTAssertEqual(result.answer.token, "session")
      } catch { XCTAssertFalse(c.allowed, "\(mode): \(error)") }
      XCTAssertEqual(probes, c.home ? [home] : [], mode)
      XCTAssertEqual(posts, (c.post == "home" ? home : c.post).map { [$0] } ?? [], mode)
    }
  }

  func testAPairingPostThatLostItsAnswerIsRememberedAsPossiblyUsed() {
    struct Unreadable: Error {}
    for code: URLError.Code in [.timedOut, .networkConnectionLost, .cannotParseResponse, .badServerResponse] {
      XCTAssertTrue(AddressPicker.postMaybeUsed(URLError(code)), "\(code)")
    }
    XCTAssertTrue(AddressPicker.postMaybeUsed(APIError(status: 504)))
    XCTAssertTrue(AddressPicker.postMaybeUsed(Unreadable()), "an answer that could not be read")
    for code: URLError.Code in [.cannotConnectToHost, .cannotFindHost, .notConnectedToInternet, .secureConnectionFailed,
                                .serverCertificateUntrusted, .redirectToNonExistentLocation] {
      XCTAssertFalse(AddressPicker.postMaybeUsed(URLError(code)), "\(code): nothing went out")
    }
    XCTAssertFalse(AddressPicker.postMaybeUsed(AddressPicker.ProbeNoWord()))
    XCTAssertFalse(AddressPicker.postMaybeUsed(AddressPicker.ProbeRefusal(response: APIError(status: 403))))
    XCTAssertFalse(AddressPicker.postMaybeUsed(AddressPicker.WrongServer(tokenSent: false)))
    XCTAssertFalse(AddressPicker.postMaybeUsed(APIError(status: 503)))
    for status in [408, 429, 500, 503, 511] { XCTAssertTrue(AddressPicker.noWord(status: status), "\(status)") }
    for status in [400, 401, 403, 404] { XCTAssertFalse(AddressPicker.noWord(status: status), "\(status)") }
  }

  func testGatewayFailureWithdrawsLiveProofAndOnlyDefinitiveAnswersForgetTheAddress() async {
    let session = session()
    defer { session.invalidateAndCancel() }
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let kept = ProvenAddresses(url: file)
    kept.signIn = { "srv.1" }
    let pick = AddressPick(probe: { await APIClient.answerAt($0, timeout: 2, session: session) }, kept: kept)
    var checks: [DownloadAddressCheck] = []
    var forgotten: [String?] = []
    pick.checkDownloads = { checks.append($0) }
    kept.forgot = { forgotten.append($0) }
    for status in [500, 502, 503, 504, 520, 408, 429, 403] {
      let base = "https://\(status).test"
      pick.start(at: base)
      checks = []
      forgotten = []
      await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
      XCTAssertFalse(pick.holds(base))
      XCTAssertNil(pick.tokenBase(serverURL: base, addresses: nil))
      XCTAssertEqual(pick.remembered(serverURL: base, addresses: nil), status == 403 ? nil : base)
      XCTAssertEqual(checks.contains { $0.takesBack(base) }, status == 403)
      XCTAssertEqual(forgotten.contains(base), status == 403)
    }
  }

  func testSignInStartsAtTheHTTPSBaseProvenByTheHomeFallback() async throws {
    let session = session()
    defer { session.invalidateAndCancel() }
    let paired = "https://same.test:8080"
    let home = "http://same.test:8080"
    let https = "https://same.test:8443/books"
    let addresses = ServerAddresses(home: home)
    let result = try await AddressPicker.exchange(base: paired, addresses: addresses, serverId: "srv", attempt: { url in
      if url == paired { throw URLError(.secureConnectionFailed) }
      XCTAssertEqual(url, https)
      return try await APIClient(base: url, token: nil, session: session).pairingBase(serverId: "srv")
    }, probe: { await APIClient.answerAt($0, timeout: 2, session: session) })
    let pick = AddressPick(probe: { _ in XCTFail("a fresh sign-in already has a pick"); return nil })
    pick.start(at: result.answer, via: result.candidate)
    XCTAssertEqual(pick.tokenBase(serverURL: paired, addresses: addresses), https)
    XCTAssertFalse(pick.holds(home))
    pick.leaveHome(serverURL: paired, addresses: addresses)
    XCTAssertNil(pick.tokenBase(serverURL: paired, addresses: addresses))
  }

  func testHomeRetriesProgressWithBackoffAndRenewsOnlyAnExpiredProof() async throws {
    for sameServer in [true, false] {
      let probes = OSAllocatedUnfairLock(initialState: 0)
      let reads = OSAllocatedUnfairLock(initialState: 0)
      let server = try await TestServer { line in
        if line == "GET /api/v1/server" {
          let first = probes.withLock { count in count += 1; return count == 1 }
          return (200, nil, first || sameServer ? #"{"server_id":"srv"}"# : #"{"server_id":"other"}"#)
        }
        XCTAssertEqual(line, "GET /api/v1/me/progress")
        let success = reads.withLock { count in count += 1; return count == 6 }
        return success ? (200, nil, #"{"progress":[]}"#) : (502, nil, "")
      }
      defer { server.stop() }
      var now = ContinuousClock.now
      let pick = AddressPick(probe: APIClient.probeServer, now: { now })
      let base = server.base
      var problem = ContinueOrder.cantReach
      func read() async {
        guard pick.canRetryContinue(serverURL: base, addresses: nil),
          let at = await pick.proven(serverURL: base, addresses: nil, serverId: "srv") else { return }
        do {
          _ = try await APIClient(base: at, token: "home", holds: { await pick.holds($0) }).allProgress()
          problem = ""
        } catch {}
      }
      await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
      await read()
      XCTAssertEqual(problem, ContinueOrder.cantReach)
      var waits: [Duration] = []
      var homeVisible = true
      await ContinueOrder.retry(while: { homeVisible && problem == ContinueOrder.cantReach }, sleep: { delay in
        waits.append(delay)
        now += delay
        if waits.count == 6 { homeVisible = false }
      }, read: read)
      let delays: [Duration] = [10, 20, 40, 60, 60].map { .seconds($0) }
      XCTAssertEqual(waits, sameServer ? delays : delays + [.seconds(60)])
      XCTAssertEqual(problem, sameServer ? "" : ContinueOrder.cantReach)
      let requests = server.requests
      XCTAssertEqual(requests.filter { $0.authorization == nil }.map(\.line), Array(repeating: "GET /api/v1/server", count: 2))
      XCTAssertEqual(requests.filter { $0.authorization == "Bearer home" }.map(\.line),
                     Array(repeating: "GET /api/v1/me/progress", count: sameServer ? 6 : 4))
      if !sameServer { XCTAssertEqual(requests.last?.line, "GET /api/v1/server") }
    }
  }

  func testClearingTheNoteDuringBackoffSkipsTheRead() async {
    var problem = ContinueOrder.cantReach
    await ContinueOrder.retry(while: { problem == ContinueOrder.cantReach }, sleep: { delay in
      XCTAssertEqual(delay, .seconds(10))
      problem = ""
    }) {
      XCTFail("Home no longer needs a read")
    }
    XCTAssertEqual(problem, "")
  }

  func testFreshProofClearsOnlyTheConnectionProblem() async {
    let base = "https://books.test"
    let log = ProbeLog([base: "other"])
    let pick = AddressPick(probe: log.probe)
    var problem = ContinueOrder.cantReach
    var rows = 2
    var proofs = 0
    pick.onProof = {
      proofs += 1
      problem = ContinueOrder.problemAfterProof(problem, rows: rows)
    }
    // An answer read only after a suspension proves nothing now (before any disproof, which would
    // turn it away on its own).
    pick.start(at: base, asked: .now - .seconds(90))
    XCTAssertEqual(proofs, 0)
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(proofs, 0)
    XCTAssertEqual(problem, ContinueOrder.cantReach)
    log.ids[base] = "srv"
    // A list never read is not said to hold nothing: the note stays until it is read again.
    rows = 0
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(proofs, 1)
    XCTAssertEqual(problem, ContinueOrder.cantReach)
    rows = 2
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(problem, "")
    problem = UnauthorizedOrigin.REFUSED
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(problem, UnauthorizedOrigin.REFUSED)
  }

  // An upload handed over at the https an address redirected to is taken back with that address,
  // when the away address moves or a Send again names another paired URL.
  func testAnAddressLeftTakesBackWhatItsHTTPSProved() async {
    let file = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    defer { try? FileManager.default.removeItem(at: file) }
    let kept = ProvenAddresses(url: file)
    kept.signIn = { "srv.1" }
    var forgot: [String?] = []
    kept.forgot = { forgot.append($0) }
    let paired = "http://paired.test"
    let away = "http://away.test"
    let upgrade = ["http://paired.test": "https://paired.test:8443", "http://away.test": "https://away.test:8443"]
    let pick = AddressPick(probe: { url in upgrade[url].map { ServerAnswer(base: $0, id: "srv") } }, kept: kept)
    let addrs = ServerAddresses(home: nil, away: away)

    let proven = await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv")
    XCTAssertEqual(proven, "https://away.test:8443")
    pick.moved(from: addrs, to: ServerAddresses(home: nil, away: "https://new.test"), serverURL: paired)
    XCTAssertTrue(forgot.contains("https://away.test:8443"), "\(forgot)")

    forgot = []
    let picked = await pick.proven(serverURL: paired, addresses: nil, serverId: "srv")
    XCTAssertEqual(picked, "https://paired.test:8443")
    pick.sentAgain(from: paired, to: "https://other.test", addresses: nil)
    XCTAssertTrue(forgot.contains("https://paired.test:8443"), "\(forgot)")
  }

  // A wake whose time ran out while it asked heard nothing: the address keeps its proof, and no
  // transfer there is taken back.
  func testACancelledWakesProbeWithdrawsNothing() async {
    let paired = "https://paired.example"
    let away = "https://away.example"
    let addrs = ServerAddresses(home: nil, away: away)
    let log = ProbeLog([paired: "srv", away: "srv"])
    let held = HeldProbe()
    var useHeld = false
    let pick = AddressPick(probe: { useHeld ? await held.probe($0) : await log.probe($0) })
    await pick.repick(serverURL: paired, addresses: addrs, serverId: "srv")
    _ = await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv")
    XCTAssertTrue(pick.holds(away))
    var checks: [DownloadAddressCheck] = []
    pick.checkDownloads = { checks.append($0) }
    useHeld = true
    pick.withdraw(paired, forget: false)
    checks = []
    let upload = Task { await pick.provenBase(away, serverURL: paired, addresses: addrs, serverId: "srv") }
    await held.asks(1)
    upload.cancel()
    await held.answer(away, nil)
    let base = await upload.value
    XCTAssertNil(base)
    XCTAssertTrue(pick.holds(away), "no word, not silence")
    XCTAssertTrue(checks.isEmpty, "\(checks)")
  }

  // fe#216, fe#568: a background pick never asks home, and an address that does not answer says
  // nothing of who is there: a home transfer stays with the system. Only home answering as another
  // server takes it back.
  func testOnlyAnotherServerAtHomeTakesBackItsDownloads() async {
    let home = "http://192.168.1.5:8080"
    let away = "https://books.example"
    let addrs = ServerAddresses(home: home, away: away)
    let log = ProbeLog([home: "srv", away: "srv"])
    let pick = AddressPick(probe: log.probe)
    var checks: [DownloadAddressCheck] = []
    pick.checkDownloads = { checks.append($0) }
    await pick.repick(serverURL: home, addresses: addrs, serverId: "srv")
    XCTAssertEqual(pick.current, home)

    pick.leaveHome(serverURL: home, addresses: addrs)
    log.asked = []
    let background = await pick.proven(serverURL: home, addresses: addrs, serverId: "srv", home: { false })
    XCTAssertEqual(background, away)
    XCTAssertFalse(log.asked.contains(home), "\(log.asked)")
    XCTAssertFalse(checks.contains { $0.takesBack(home) }, "a background pick leaves home transfers running: \(checks)")

    log.ids[home] = nil
    await pick.repick(serverURL: home, addresses: addrs, serverId: "srv")
    XCTAssertTrue(log.asked.contains(home))
    XCTAssertFalse(pick.holds(home))
    XCTAssertFalse(checks.contains { $0.takesBack(home) }, "no answer at home takes nothing back: \(checks)")

    log.ids[home] = "other"
    await pick.repick(serverURL: home, addresses: addrs, serverId: "srv")
    XCTAssertTrue(checks.contains { $0.takesBack(home) }, "another server at home: \(checks)")
    XCTAssertFalse(checks.contains { $0.takesBack(away) })
  }

  // A Send again to a new paired URL forgets the old one: its system download goes and is handed over
  // again once the new address is proven. A timeout at the address still known takes nothing back.
  func testAForgottenAddressTakesItsDownloadsBackAndRequeuesAtTheNewOne() async throws {
    let old = "https://old.test"
    let new = "https://new.test"
    let log = ProbeLog([old: "srv", new: "srv"])
    let pick = AddressPick(probe: log.probe)
    let session = session()
    defer { session.invalidateAndCancel() }
    let tag = DownloadTaskTag(book: "book", path: "track.mp3")
    let task = session.downloadTask(with: URL(string: old + "/api/v1/libraries/1/stream")!)
    task.taskDescription = BackgroundSync.describe(tag)
    // The transfer the system holds now, at `live`.
    var (live, at) = (task, old)
    var requeue = DownloadRequeue()
    var withdrawn = 0
    var restarted: [String] = []
    pick.checkDownloads = { check in
      if check.takesBack(at), requeue.withdraw(live, tag: tag) { withdrawn += 1 }
      if case .picked = check, let base = pick.tokenBase(serverURL: new, addresses: nil) {
        restarted += requeue.ready().map { "\($0) at \(base)" }
      }
    }
    await pick.repick(serverURL: old, addresses: nil, serverId: "srv")
    XCTAssertEqual(pick.current, old)

    pick.sentAgain(from: old, to: new, addresses: nil)
    XCTAssertEqual(withdrawn, 1, "the old address's transfer is taken back")
    XCTAssertNil(task.taskDescription)
    XCTAssertFalse(pick.holds(old))
    XCTAssertNil(pick.current)
    await pick.repick(serverURL: new, addresses: nil, serverId: "srv")
    XCTAssertEqual(restarted, ["book at \(new)"])
    XCTAssertFalse(requeue.waiting(tag.book))

    // Handed over again at the new address, where a timeout is no evidence: the transfer stays.
    live = session.downloadTask(with: URL(string: new + "/api/v1/libraries/1/stream")!)
    live.taskDescription = BackgroundSync.describe(tag)
    at = new
    log.ids[new] = nil
    await pick.repick(serverURL: new, addresses: nil, serverId: "srv")
    XCTAssertFalse(pick.holds(new))
    XCTAssertEqual(withdrawn, 1)
    XCTAssertNotNil(live.taskDescription)
  }

  // An address that is still one of the account's is not forgotten: the old paired URL now its home,
  // the old away now its paired URL, the https the old paired URL redirected to now the paired URL.
  // When away and home both move, both are forgotten.
  func testAnAddressStillTheAccountsIsNotForgotten() async {
    var disproved: [String] = []
    let lan = "http://192.168.1.5:8080"
    let away = "https://away.test"
    let pick = AddressPick(probe: ProbeLog([lan: "srv", away: "srv"]).probe)
    pick.checkDownloads = { if case .disproved(let a) = $0 { disproved.append(a) } }
    await pick.repick(serverURL: lan, addresses: nil, serverId: "srv")
    pick.sentAgain(from: lan, to: away, addresses: ServerAddresses(home: lan, away: nil))
    XCTAssertEqual(pick.current, lan)
    XCTAssertTrue(pick.holds(lan))
    pick.moved(from: ServerAddresses(home: lan, away: away), to: ServerAddresses(home: lan, away: nil), serverURL: away)
    XCTAssertEqual(disproved, [])

    let upgrade = ["http://host.test": "https://host.test"]
    let redirected = AddressPick(probe: { url in upgrade[url].map { ServerAnswer(base: $0, id: "srv") } })
    redirected.checkDownloads = { if case .disproved(let a) = $0 { disproved.append(a) } }
    let base = await redirected.proven(serverURL: "http://host.test", addresses: nil, serverId: "srv")
    XCTAssertEqual(base, "https://host.test")
    redirected.sentAgain(from: "http://host.test", to: "https://host.test", addresses: nil)
    XCTAssertEqual(disproved, ["http://host.test"], "the http goes, not the https it is paired at now")
    XCTAssertTrue(redirected.holds("https://host.test"))
    XCTAssertEqual(redirected.tokenBase(serverURL: "https://host.test", addresses: nil), "https://host.test",
                   "its own address now, not the departed http's")
    XCTAssertFalse(redirected.rechecks(serverURL: "https://host.test", addresses: nil))

    disproved = []
    pick.moved(from: ServerAddresses(home: lan, away: away), to: ServerAddresses(home: "http://10.0.0.2", away: "https://new.test"),
               serverURL: "https://paired.test")
    XCTAssertEqual(Set(disproved), [lan, away])
  }

  func testWithdrawnDownloadWaitsForFreshProof() async throws {
    let base = "https://books.test"
    let log = ProbeLog([base: "srv"])
    let pick = AddressPick(probe: log.probe)
    let session = session()
    defer { session.invalidateAndCancel() }
    let api = APIClient(base: base, token: "t", session: session)
    let tag = DownloadTaskTag(book: "book", path: "track.mp3")
    let task = session.downloadTask(with: try api.audioDownload(libraryId: 1, file: tag.path, original: true))
    task.taskDescription = BackgroundSync.describe(tag)
    var requeue = DownloadRequeue()
    var cancelled = 0
    var restarted: [String] = []
    pick.checkDownloads = { check in
      if check.takesBack(base), requeue.withdraw(task, tag: tag) { cancelled += 1 }
      if case .picked = check, pick.tokenBase(serverURL: base, addresses: nil) != nil { restarted += requeue.ready() }
    }
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(cancelled, 0)
    log.ids[base] = "other"
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(cancelled, 1)
    XCTAssertNil(task.taskDescription)
    XCTAssertTrue(task.state == .canceling || task.state == .completed)
    log.ids[base] = nil
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertTrue(restarted.isEmpty)
    XCTAssertTrue(requeue.waiting(tag.book))
    log.ids[base] = "srv"
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    XCTAssertEqual(restarted, [tag.book])
    XCTAssertFalse(requeue.waiting(tag.book))
    XCTAssertEqual(cancelled, 1)
  }

  func testRestoredTaskListedAfterReproofStillGoesBack() async throws {
    let base = "https://books.test"
    let log = ProbeLog([base: "srv"])
    let pick = AddressPick(probe: log.probe)
    let session = session()
    defer { session.invalidateAndCancel() }
    let task = session.downloadTask(with: URL(string: base + "/api/v1/libraries/1/stream")!)
    let tag = DownloadTaskTag(book: "book", path: "file")
    task.taskDescription = BackgroundSync.describe(tag)
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    var checks: [DownloadAddressCheck] = []
    pick.checkDownloads = { checks.append($0) }
    log.ids[base] = "other"
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    log.ids[base] = "srv"
    await pick.repick(serverURL: base, addresses: nil, serverId: "srv")
    // watchOS now returns the original task. Its earlier cancellation still applies.
    XCTAssertTrue(pick.holds(base))
    var requeue = DownloadRequeue()
    let at = APIClient.base(of: task.originalRequest?.url)
    XCTAssertTrue(checks.contains { $0.takesBack(at) } && requeue.withdraw(task, tag: tag))
    XCTAssertEqual(requeue.ready(), [tag.book])
  }

}
