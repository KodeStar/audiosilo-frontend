// Ending a session on its server: the token goes only where a tokenless ask, right before it, was
// answered as that server (`APIClient.logout`, real requests; `AddressPicker.logoutBase`).
import XCTest

@testable import WatchCore

final class LogoutTests: XCTestCase {
  private func pair(at base: String, serverURL: String, addresses: ServerAddresses = ServerAddresses()) -> PairMessage {
    PairMessage(serverId: "Paired", serverName: "", userId: 1, userName: "", baseURL: base, serverURL: serverURL,
                addresses: addresses, pairingToken: "pair", expiresAt: .distantFuture, phoneName: "")
  }

  func testRejectedExchangeEndsItsIssuedTokenWithoutWaitingForTheProbe() async throws {
    for (serverId, userId) in [("Other_1-A", 1), ("Paired", 2)] {
      let releaseProbe = DispatchSemaphore(value: 0)
      let ended = expectation(description: "logout for \(serverId) user \(userId)")
      let alternate = try await TestServer { _ in (500, nil, "") }
      defer { alternate.stop() }
      let addresses = ServerAddresses(home: alternate.base, away: alternate.base)
      let issued = AuthSession(token: "stray", serverId: serverId, user: WireUser(id: userId, username: "reader"),
                               addresses: addresses)
      let body = String(decoding: try Wire.encoder.encode(issued), as: UTF8.self)
      let server = try await TestServer { line in
        switch line {
        case "POST /api/v1/auth/exchange": return (200, nil, body)
        case "GET /api/v1/server":
          XCTAssertEqual(releaseProbe.wait(timeout: .now() + 4), .success)
          return (200, nil, #"{"server_id":"\#(serverId)"}"#)
        case "POST /api/v1/auth/logout":
          ended.fulfill()
          return (204, nil, "")
        default: return (404, nil, "")
        }
      }
      defer { server.stop() }
      do {
        _ = try await APIClient(base: server.base, token: nil)
          .exchange(pair(at: server.base, serverURL: alternate.base, addresses: addresses), deviceName: "Watch")
        XCTFail("Accepted a session for another account")
      } catch is AddressPicker.WrongServer {}
      releaseProbe.signal()
      await fulfillment(of: [ended], timeout: 4)
      XCTAssertEqual(server.requests.map(\.line), ["POST /api/v1/auth/exchange", "GET /api/v1/server", "POST /api/v1/auth/logout"])
      XCTAssertEqual(server.requests.map(\.authorization), [nil, nil, "Bearer stray"])
      XCTAssertTrue(alternate.requests.isEmpty)
    }
  }

  func testThePairsOwnSessionIsNotEnded() async throws {
    let more = expectation(description: "a request after the exchange")
    more.isInverted = true
    let issued = AuthSession(token: "kept", serverId: "Paired", user: WireUser(id: 1, username: "reader"))
    let body = String(decoding: try Wire.encoder.encode(issued), as: UTF8.self)
    let server = try await TestServer { line in
      if line == "POST /api/v1/auth/exchange" { return (200, nil, body) }
      more.fulfill()
      return (404, nil, "")
    }
    defer { server.stop() }

    let answer = try await APIClient(base: server.base, token: nil)
      .exchange(pair(at: server.base, serverURL: server.base), deviceName: "Watch")

    XCTAssertEqual(answer.session, issued)
    XCTAssertTrue(answer.itself)
    XCTAssertEqual(server.requests.map(\.body), [#"{"device_name":"Watch","pairing_token":"pair"}"#])
    await fulfillment(of: [more], timeout: 0.5)
  }

  // Another address's session, were it followed there, or an answer that names no issuer: nothing is sent.
  func testARedirectedOrUnreadableExchangeEndsNothing() async throws {
    let issued = AuthSession(token: "stray", serverId: "Other", user: WireUser(id: 1, username: "reader"))
    let body = String(decoding: try Wire.encoder.encode(issued), as: UTF8.self)
    let other = try await TestServer { _ in (200, nil, body) }
    defer { other.stop() }
    let elsewhere = other.base + "/api/v1/auth/exchange"
    let answers: [TestServer.Answer] = [
      (307, elsewhere, body), (308, elsewhere, body), (200, nil, #"{"token":"stray","user":{"id":1,"username":"reader"}}"#),
    ]
    for answer in answers {
      let more = expectation(description: "a request after \(answer.status)")
      more.isInverted = true
      let server = try await TestServer { line in
        if line != "POST /api/v1/auth/exchange" { more.fulfill() }
        return answer
      }
      defer { server.stop() }
      do {
        _ = try await APIClient(base: server.base, token: nil)
          .exchange(pair(at: server.base, serverURL: server.base), deviceName: "Watch")
        XCTFail("Took a session from \(answer.status)")
      } catch is URLError {
        XCTAssertNotEqual(answer.status, 200)
      } catch is DecodingError {
        XCTAssertEqual(answer.status, 200)
      }
      await fulfillment(of: [more], timeout: 0.3)
    }
    XCTAssertTrue(other.requests.isEmpty)
  }

  func testStrayNeedsItsOwnAddressAndAUsableIssuerId() async throws {
    let server = try await TestServer { _ in (200, nil, #"{"server_id":"Paired"}"#) }
    defer { server.stop() }
    var issued = AuthSession(token: "stray", serverId: "Issuer", user: WireUser(id: 2, username: "reader"))
    await APIClient.endStray(issued, at: server.base, itself: false)
    for id in ["", " ", " Issuer", "Issuer\n", "a.b", "a/b", "é"] {
      issued.serverId = id
      await APIClient.endStray(issued, at: server.base, itself: true)
    }
    XCTAssertTrue(server.requests.isEmpty)

    issued.serverId = "Issuer"
    await APIClient.endStray(issued, at: server.base, itself: true)
    XCTAssertEqual(server.requests.map(\.line), ["GET /api/v1/server"])
    XCTAssertEqual(server.requests.map(\.authorization), [nil])
  }

  func testExchangeAddressGetsTokenOnlyAfterIdentifyingItself() async throws {
    let server = try await TestServer { line in
      guard line == "GET /api/v1/server" else { return (204, nil, "") }
      // A slow reply from the only address still gets the patient probe's budget.
      Thread.sleep(forTimeInterval: APIClient.PROBE_TIMEOUT + 0.3)
      return (200, nil, #"{"server_id":"Srv"}"#)
    }
    defer { server.stop() }

    await APIClient.logout(token: "unkept", serverId: "Srv", serverURL: server.base)

    XCTAssertEqual(server.requests.map(\.line), ["GET /api/v1/server", "POST /api/v1/auth/logout"])
    XCTAssertEqual(server.requests.map(\.authorization), [nil, "Bearer unkept"])
  }

  func testUnverifiedExchangeAddressGetsOnlyTokenlessProbes() async throws {
    let answers: [TestServer.Answer?] = [
      (200, nil, #"{"server_id":"Other"}"#), (200, nil, #"{"server_id":"srv"}"#), (200, nil, #"{"server_id":""}"#),
      (200, nil, "{}"), (200, nil, "<html>Sign in</html>"), nil,
      // A refusal's body is no word on who it is.
      (401, nil, #"{"server_id":"Srv"}"#), (503, nil, #"{"server_id":"Srv"}"#),
    ]
    for answer in answers {
      let server = try await TestServer { _ in answer }
      defer { server.stop() }

      await APIClient.logout(token: "old", serverId: "Srv", serverURL: server.base)

      let requests = server.requests
      XCTAssertFalse(requests.isEmpty)
      for request in requests {
        XCTAssertEqual(request.line, "GET /api/v1/server", answer.map { "\($0)" } ?? "connection closed")
        XCTAssertNil(request.authorization)
      }
    }
  }

  func testSignOutRechecksThePickBeforeTryingAnotherAddress() async throws {
    let picked = try await TestServer { _ in (200, nil, #"{"server_id":"Other"}"#) }
    defer { picked.stop() }
    let home = try await TestServer { line in
      // The picked address was asked first. Its old proof cannot authorize its logout.
      XCTAssertEqual(picked.requests.map(\.line), ["GET /api/v1/server"])
      return line == "GET /api/v1/server" ? (200, nil, #"{"server_id":"Srv"}"#) : (204, nil, "")
    }
    defer { home.stop() }
    let addresses = ServerAddresses(home: home.base, away: picked.base)

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: picked.base, addresses: addresses, inUse: picked.base)

    XCTAssertEqual(picked.requests.map(\.authorization), [nil])
    XCTAssertEqual(home.requests.map(\.line), ["GET /api/v1/server", "POST /api/v1/auth/logout"])
    XCTAssertEqual(home.requests.map(\.authorization), [nil, "Bearer old"])
  }

  func testSignOutStopsAfterOneLogoutEvenWhenItFails() async throws {
    let picked = try await TestServer { line in
      line == "GET /api/v1/server" ? (200, nil, #"{"server_id":"Srv"}"#) : (500, nil, "")
    }
    defer { picked.stop() }
    let home = try await TestServer { _ in (200, nil, #"{"server_id":"Srv"}"#) }
    defer { home.stop() }
    let addresses = ServerAddresses(home: home.base, away: picked.base)

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: home.base, addresses: addresses, inUse: picked.base)

    XCTAssertEqual(picked.requests.map(\.line), ["GET /api/v1/server", "POST /api/v1/auth/logout"])
    XCTAssertEqual(picked.requests.map(\.authorization), [nil, "Bearer old"])
    XCTAssertTrue(home.requests.isEmpty)
  }

  // An address that only redirects to the server is no proof of it, and the token goes to neither.
  // The probe does not follow a redirect to another host (`AddressPicker.probeRedirect`), so the
  // server is not even asked.
  func testAnAddressThatRedirectsToTheServerGetsNoToken() async throws {
    let server = try await TestServer { _ in (200, nil, #"{"server_id":"Srv"}"#) }
    defer { server.stop() }
    let elsewhere = server.base
    let portal = try await TestServer { _ in (302, elsewhere + "/api/v1/server", "") }
    defer { portal.stop() }

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: portal.base)

    XCTAssertEqual(portal.requests.map(\.line), ["GET /api/v1/server"])
    XCTAssertTrue(server.requests.isEmpty)
    XCTAssertEqual(portal.requests.compactMap(\.authorization), [])
  }

  // A logout redirected to another address is not followed there.
  func testARedirectedLogoutGoesNoFurther() async throws {
    let other = try await TestServer { _ in (204, nil, "") }
    defer { other.stop() }
    let elsewhere = other.base
    let server = try await TestServer { line in
      line == "GET /api/v1/server" ? (200, nil, #"{"server_id":"Srv"}"#) : (307, elsewhere + "/api/v1/auth/logout", "")
    }
    defer { server.stop() }

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: server.base)

    XCTAssertEqual(server.requests.map(\.line), ["GET /api/v1/server", "POST /api/v1/auth/logout"])
    XCTAssertTrue(other.requests.isEmpty)
  }

  // MARK: - The order the addresses are asked in (`AddressPicker.logoutBase`)

  private let home = "http://192.168.1.5:8080"
  private let away = "https://away.example"

  private func ask(_ inUse: String?, _ addresses: ServerAddresses?, quick: ProbeLog, patient: ProbeLog) async -> String? {
    await AddressPicker.logoutBase(inUse: inUse, serverURL: home, addresses: addresses, serverId: "srv",
                                   probe: quick.probe, patient: patient.probe)
  }

  func testThePickIsAskedFirstAndPatiently() async {
    let quick = ProbeLog()
    let patient = ProbeLog([away: "srv", home: "srv"])
    let base = await ask(away, ServerAddresses(home: home, away: away), quick: quick, patient: patient)
    XCTAssertEqual(base, away)
    XCTAssertEqual(patient.asked, [away])
    XCTAssertEqual(quick.asked, [])
  }

  func testEachAddressIsAskedOnceWhenNoneAnswersAsTheServer() async {
    let quick = ProbeLog()
    let patient = ProbeLog([home: "other"])
    let base = await ask(away + "/", ServerAddresses(home: home, away: away), quick: quick, patient: patient)
    XCTAssertNil(base)
    XCTAssertEqual(patient.asked, [away + "/", home])
    XCTAssertEqual(quick.asked, [])

    // The only address, by its pick: nothing is left to ask.
    let only = ProbeLog()
    let none = await ask(home, nil, quick: only, patient: only)
    XCTAssertNil(none)
    XCTAssertEqual(only.asked, [home])
  }

  func testWithNoPickTheAddressesAreAskedAsAPickAsksThem() async {
    let quick = ProbeLog()
    let patient = ProbeLog([away: "srv"])
    let base = await ask(nil, ServerAddresses(home: home, away: away), quick: quick, patient: patient)
    XCTAssertEqual(base, away)
    XCTAssertEqual(quick.asked, [home])
    XCTAssertEqual(patient.asked, [away])
  }

  // The paired URL is none of `candidates` with a home and an away address known; as the pick it is asked.
  func testAPickOutsideTheCandidatesIsAskedBeforeThem() async {
    let quick = ProbeLog()
    let patient = ProbeLog()
    let addresses = ServerAddresses(home: "http://10.0.0.2:8080", away: away)
    let base = await ask(home, addresses, quick: quick, patient: patient)
    XCTAssertNil(base)
    XCTAssertEqual(patient.asked, [home, away])
    XCTAssertEqual(quick.asked, ["http://10.0.0.2:8080"])
  }

  func testAnIssuerWithNoIdIsAskedForNowhere() async {
    let log = ProbeLog([home: ""])
    let base = await AddressPicker.logoutBase(inUse: home, serverURL: home, addresses: nil, serverId: "",
                                              probe: log.probe, patient: log.probe)
    XCTAssertNil(base)
    XCTAssertEqual(log.asked, [])
  }
}
