import XCTest

@testable import WatchCore

final class LogoutTests: XCTestCase {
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
    let bodies: [String?] = [
      #"{"server_id":"Other"}"#, #"{"server_id":"srv"}"#, #"{"server_id":""}"#,
      "{}", "<html>Sign in</html>", nil,
    ]
    for body in bodies {
      let server = try await TestServer { _ in body.map { (200, nil, $0) } }
      defer { server.stop() }

      await APIClient.logout(token: "old", serverId: "Srv", serverURL: server.base)

      let requests = server.requests
      XCTAssertFalse(requests.isEmpty)
      for request in requests {
        XCTAssertEqual(request.line, "GET /api/v1/server", body ?? "connection closed")
        XCTAssertNil(request.authorization)
      }
    }
  }

  func testEmptyIssuerCannotAuthorizeLogout() async throws {
    let server = try await TestServer { _ in (200, nil, #"{"server_id":""}"#) }
    defer { server.stop() }
    await APIClient.logout(token: "old", serverId: "", serverURL: server.base)
    XCTAssertTrue(server.requests.isEmpty)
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

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: picked.base, addresses: addresses, first: picked.base)

    XCTAssertEqual(picked.requests.map(\.authorization), [nil])
    XCTAssertEqual(home.requests.map(\.line), ["GET /api/v1/server", "POST /api/v1/auth/logout"])
    XCTAssertEqual(home.requests.map(\.authorization), [nil, "Bearer old"])
  }

  func testSignOutStopsAfterOneLogoutEvenWhenItFails() async throws {
    let picked = try await TestServer { line in
      guard line == "GET /api/v1/server" else { return (500, nil, "") }
      Thread.sleep(forTimeInterval: APIClient.PROBE_TIMEOUT + 0.3)
      return (200, nil, #"{"server_id":"Srv"}"#)
    }
    defer { picked.stop() }
    let home = try await TestServer { _ in (200, nil, #"{"server_id":"Srv"}"#) }
    defer { home.stop() }
    let addresses = ServerAddresses(home: home.base, away: picked.base)

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: home.base, addresses: addresses, first: picked.base)

    XCTAssertEqual(picked.requests.map(\.line), ["GET /api/v1/server", "POST /api/v1/auth/logout"])
    XCTAssertEqual(picked.requests.map(\.authorization), [nil, "Bearer old"])
    XCTAssertTrue(home.requests.isEmpty)
  }

  func testSignOutProbesEachAddressOnceWhenNeitherMatches() async throws {
    let home = try await TestServer { _ in (200, nil, #"{"server_id":"Other"}"#) }
    defer { home.stop() }
    let away = try await TestServer { _ in (200, nil, "{}") }
    defer { away.stop() }
    let addresses = ServerAddresses(home: home.base, away: away.base)

    await APIClient.logout(token: "old", serverId: "Srv", serverURL: home.base, addresses: addresses, first: away.base + "/")

    for server in [home, away] {
      XCTAssertEqual(server.requests.map(\.line), ["GET /api/v1/server"])
      XCTAssertEqual(server.requests.map(\.authorization), [nil])
    }
  }
}
