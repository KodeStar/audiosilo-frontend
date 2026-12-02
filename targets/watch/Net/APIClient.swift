// The watch's server client: `Authorization: Bearer` (never `?token=`), the identity header on
// every request (decision 12), JSON through `Wire`. No `NWPathMonitor` gating (decision 3, W0:
// it reports `unsatisfied` while URLSession works): every call is tried, and a failure with no
// answer (`URLError`) is what offline means. A server's own non-2xx answer throws `APIError`.
// Foundation and Core only: watch-core/ builds this file too, for its tests.
import Foundation

/// This build's version (`CFBundleShortVersionString`).
let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"

final class APIClient: ListeningSyncTransport, @unchecked Sendable {
  /// The ordinary request budget.
  static let TIMEOUT: TimeInterval = 20
  /// An unscanned book folder is indexed on demand by `/item` and `/chapters` (fe#154).
  static let UPSTREAM_TIMEOUT: TimeInterval = 30
  /// How long an address gets to answer the tokenless probe while another is left to try.
  static let PROBE_TIMEOUT: TimeInterval = 2.5
  /// The same with none left to try (`patientProbe`).
  static let PATIENT_PROBE_TIMEOUT: TimeInterval = 10

  let base: String
  private let token: String?
  private let session: URLSession
  /// Whether the server is known to mark its 401s (its last `/server` answer's
  /// `unauthorized_mark`; nil when not known): an unmarked 401 is then a proxy's (`APIError.fromProxy`).
  let marksUnauthorized: Bool?
  /// The account's server, which a 401 to the token is checked against (nil: not checked).
  private let serverId: String?
  /// Whether the base is still proven for the token, asked before each request (nil: made for one
  /// request, as its address was proven).
  private let holds: (@Sendable (String) async -> Bool)?
  /// Told the base when it no longer answers as that server: `forget` when another box answered there
  /// (`ServerAnswer.disproves`), false for no answer or this server's own at another base (fe#568).
  private let disproved: (@Sendable (String, _ forget: Bool) async -> Void)?

  static let sharedSession: URLSession = {
    let c = URLSessionConfiguration.default
    c.urlCache = nil
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    c.timeoutIntervalForRequest = TIMEOUT
    c.allowsExpensiveNetworkAccess = true
    c.allowsConstrainedNetworkAccess = true
    return URLSession(configuration: c)
  }()

  init(base: String, token: String?, marksUnauthorized: Bool? = nil, serverId: String? = nil,
       holds: (@Sendable (String) async -> Bool)? = nil, disproved: (@Sendable (String, _ forget: Bool) async -> Void)? = nil,
       session: URLSession = APIClient.sharedSession)
  {
    self.base = AddressPicker.trimSlashes(base)
    self.token = token
    self.marksUnauthorized = marksUnauthorized
    self.serverId = serverId
    self.holds = holds
    self.disproved = disproved
    self.session = session
  }

  // MARK: - Requests

  /// The `Authorization` header this client sends; nil with no token.
  var authorization: String? { Self.authorization(for: token) }
  static func authorization(for token: String?) -> String? { token.map { "Bearer \($0)" } }

  func url(_ path: String, query: [String: String] = [:]) -> URL? {
    guard var c = URLComponents(string: base + "/api/v1" + path) else { return nil }
    // Encoded by hand: `queryItems` would leave `;` and `+` raw (QueryString).
    if !query.isEmpty { c.percentEncodedQuery = QueryString.encode(query) }
    return c.url
  }

  /// A request with the identity header and, when signed in, the bearer token.
  func request(_ method: String, _ path: String, query: [String: String] = [:], body: Data? = nil,
               timeout: TimeInterval = APIClient.TIMEOUT) throws -> URLRequest
  {
    guard let u = url(path, query: query) else { throw URLError(.badURL) }
    var r = URLRequest(url: u, timeoutInterval: timeout)
    r.httpMethod = method
    r.setValue(ClientHeader.value(version: appVersion), forHTTPHeaderField: ClientHeader.name)
    r.setValue("application/json", forHTTPHeaderField: "Accept")
    if let authorization { r.setValue(authorization, forHTTPHeaderField: "Authorization") }
    if let body {
      r.httpBody = body
      r.setValue("application/json", forHTTPHeaderField: "Content-Type")
    }
    return r
  }

  func send<T: Decodable>(_ r: URLRequest, as: T.Type = T.self) async throws -> T {
    // No answer, as if it were offline: the next client asks who answers first.
    if let holds, await !holds(base) { throw URLError(.cannotConnectToHost) }
    return try Wire.decoder.decode(T.self, from: try await answer(to: r).data)
  }

  /// The checked response after following the app's redirect rules.
  private func answer(to r: URLRequest) async throws -> Redirects.Answer {
    let answer = try await Redirects.data(for: r, on: session)
    try await check(answer)
    return answer
  }

  /// `check`, then whose a 401 to the token is: one that says nothing of this account
  /// (`UnauthorizedOrigin.stands`, the base asked again with no token) is thrown as no answer. So is the
  /// server's own to a request redirected without the token.
  private func check(_ answer: Redirects.Answer) async throws {
    do {
      try Self.check(answer.response, answer.data, marksUnauthorized: marksUnauthorized)
    } catch let e as APIError where e.status == 401 && token != nil {
      if let serverId {
        let answer = await Self.patientProbe(base)
        // Given up on while it was asked (the pull before play's timeout): no word on the address.
        try Task.checkCancellation()
        if !UnauthorizedOrigin.stands(fromProxy: e.fromProxy, answered: answer?.serverId(at: base), serverId: serverId) {
          await disproved?(base, ServerAnswer.disproves(answer, serverId: serverId))
          throw URLError(.cannotConnectToHost)
        }
      }
      if answer.bare, !e.fromProxy { throw URLError(.cannotConnectToHost) }
      throw e
    }
  }

  /// Throw the server's answer as an `APIError` unless it is a success (a 401 a proxy sent says so:
  /// `UnauthorizedOrigin`, with `marksUnauthorized`).
  static func check(_ response: URLResponse, _ data: Data?, marksUnauthorized: Bool?) throws {
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    guard !(200..<300).contains(http.statusCode) else { return }
    throw APIError(status: http.statusCode, body: data, retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After"),
                   markHeader: http.value(forHTTPHeaderField: UnauthorizedOrigin.HEADER),
                   marksUnauthorized: marksUnauthorized)
  }

  private func json<B: Encodable>(_ body: B) throws -> Data { try Wire.encoder.encode(body) }

  // MARK: - Routes

  /// The server information at an allowed probe destination.
  func serverInfo(timeout: TimeInterval = APIClient.TIMEOUT) async throws -> ServerInfo {
    try await serverAnswer(timeout: timeout).info
  }

  func serverAnswer(timeout: TimeInterval = APIClient.TIMEOUT) async throws -> (info: ServerInfo, base: String) {
    let request = try request("GET", "/server", timeout: timeout)
    let answer = try await Redirects.data(for: request, on: session, probing: true)
    guard let base = AddressPicker.probeBase(base, answered: answer.response.url) else {
      throw URLError(.redirectToNonExistentLocation)
    }
    try await check(answer)
    return (try Wire.decoder.decode(ServerInfo.self, from: answer.data), base)
  }

  /// Prove the destination before putting the single-use pairing token in a POST. It throws only the
  /// check's own failures, never one `AddressPicker.postMaybeUsed` counts: no word (`ProbeNoWord`: no
  /// answer, a 408, 429 or 5xx, a page that is not the server's, a redirect elsewhere or a late
  /// answer), a refusal (`ProbeRefusal`), or another `server_id` (`WrongServer`).
  func pairingBase(serverId: String) async throws -> String {
    let asked = ContinuousClock.now
    let answer: (info: ServerInfo, base: String)
    do {
      answer = try await serverAnswer(timeout: Self.PATIENT_PROBE_TIMEOUT)
    } catch let error as APIError where !AddressPicker.noWord(status: error.status) {
      throw AddressPicker.ProbeRefusal(response: error)
    } catch is APIError, is URLError, is DecodingError {
      throw AddressPicker.ProbeNoWord()
    }
    guard AddressPick.isProof(asked: asked) else { throw AddressPicker.ProbeNoWord() }
    guard AddressPicker.isThisServer(answer.info, serverId: serverId) else { throw AddressPicker.WrongServer(tokenSent: false) }
    return answer.base
  }

  /// The pair's session; one for anyone else is ended, waiting for nothing, and thrown as `WrongServer`.
  /// `itself`: whether this address answered (`AddressPicker.answersItself`). Not by the system's own
  /// change to https on another port, which no session token goes to.
  func exchange(_ pair: PairMessage, deviceName: String) async throws -> (session: AuthSession, itself: Bool) {
    struct Body: Encodable { var pairingToken: String; var deviceName: String }
    let r = try request("POST", "/auth/exchange", body: json(Body(pairingToken: pair.pairingToken, deviceName: deviceName)))
    let answer = try await answer(to: r)
    let issued = try Wire.decoder.decode(AuthSession.self, from: answer.data)
    let itself = Self.answersItself(r, answer.response)
    guard issued.serverId == pair.serverId, issued.user.id == pair.userId else {
      Task { await Self.endStray(issued, at: base, itself: itself) }
      throw AddressPicker.WrongServer()
    }
    return (issued, itself)
  }

  /// At the address that issued it, and only there, end a session the watch never takes. Its issuer may be
  /// anything, and an id no server mints (they are base64url) names none.
  static func endStray(_ issued: AuthSession, at base: String, itself: Bool) async {
    guard itself, issued.serverId.wholeMatch(of: #/[A-Za-z0-9_-]+/#) != nil else { return }
    await logout(token: issued.token, serverId: issued.serverId, serverURL: base)
  }

  private static func answersItself(_ r: URLRequest, _ response: URLResponse) -> Bool {
    AddressPicker.answersItself(asked: r.url?.absoluteString, answered: response.url?.absoluteString)
  }

  /// `GET /me`: the id of the user this token signs in as (an `APIError` 401 once it no longer
  /// does; a body with no id throws too).
  func me() async throws -> Int {
    struct Me: Decodable { var id: Int }
    let me: Me = try await send(request("GET", "/me"))
    return me.id
  }

  /// `GET /addresses`: the server's addresses as seen from here (capability `addresses`).
  func addresses() async throws -> ServerAddresses {
    try await send(request("GET", "/addresses"))
  }

  func allProgress() async throws -> [ProgressRow] {
    let list: ProgressList = try await send(request("GET", "/me/progress"))
    return list.progress ?? []
  }

  func progress(_ ref: BookRef) async throws -> ProgressRow? {
    struct One: Decodable { var progress: ProgressRow? }
    let one: One = try await send(request("GET", "/libraries/\(ref.libraryId)/progress", query: ["path": ref.path]))
    return one.progress
  }

  func item(_ ref: BookRef) async throws -> Book {
    try await send(request("GET", "/libraries/\(ref.libraryId)/item", query: ["path": ref.path], timeout: Self.UPSTREAM_TIMEOUT))
  }

  func chapters(_ ref: BookRef) async throws -> ChaptersResponse {
    try await send(request("GET", "/libraries/\(ref.libraryId)/chapters", query: ["path": ref.path], timeout: Self.UPSTREAM_TIMEOUT))
  }

  /// `POST .../renditions {"kind":"watch"}`: queue every file of the book (202).
  func prepareRenditions(_ ref: BookRef) async throws -> RenditionsAnswer {
    struct Body: Encodable { var kind = "watch" }
    return try await send(request("POST", "/libraries/\(ref.libraryId)/renditions", query: ["path": ref.path], body: json(Body())))
  }

  /// `GET .../renditions?kind=watch`: where each file stands, queueing nothing.
  func renditionStatus(_ ref: BookRef) async throws -> RenditionsAnswer {
    try await send(request("GET", "/libraries/\(ref.libraryId)/renditions", query: ["path": ref.path, "kind": "watch"]))
  }

  /// A file as a download, the stored original or its watch rendition (Bearer, resumable with
  /// Range). Either copy goes through the same background download session.
  func audioDownload(libraryId: Int, file: String, original: Bool) throws -> URLRequest {
    try request("GET", "/libraries/\(libraryId)/stream", query: RenditionPlan.streamQuery(path: file, original: original))
  }

  /// `POST /auth/logout`: end a session on its server, best effort, once, at the address that answers as
  /// that server now (`AddressPicker.logoutBase`); nowhere when none does. An exchange's or a pick's own
  /// answer is not enough: the watch can have joined another network since (fe#560).
  static func logout(token: String, serverId: String, serverURL: String, addresses: ServerAddresses? = nil,
                     inUse: String? = nil) async
  {
    guard let base = await AddressPicker.logoutBase(inUse: inUse, serverURL: serverURL, addresses: addresses, serverId: serverId,
                                                    probe: probeServer, patient: patientProbe)
    else { return }
    let client = APIClient(base: base, token: token)
    _ = try? await client.answer(to: client.request("POST", "/auth/logout", timeout: PROBE_TIMEOUT * 2))
  }

  /// The same JSON request goes directly in the foreground or from a file in the background.
  func listeningSyncRequest(_ body: SyncRequest) throws -> URLRequest {
    try request("POST", "/me/listening/sync", body: json(body))
  }

  func syncListening(_ body: SyncRequest) async throws -> SyncResponse {
    try await send(listeningSyncRequest(body))
  }

  static func probeServer(_ url: String) async -> ServerAnswer? {
    await answerAt(url, timeout: PROBE_TIMEOUT)
  }

  /// A timeout, 408, 429 or 5xx gives no word on who is there. Any other refusal, a page or a forbidden
  /// redirect is evidence against the address.
  static func answerAt(_ url: String, timeout: TimeInterval, session: URLSession = sharedSession) async -> ServerAnswer? {
    let asked = ContinuousClock.now
    let answer: ServerAnswer
    do {
      let result = try await APIClient(base: url, token: nil, session: session).serverAnswer(timeout: timeout)
      answer = ServerAnswer(base: result.base, id: result.info.serverId ?? "")
    } catch is CancellationError {
      return nil
    } catch let e as URLError where e.code != .redirectToNonExistentLocation && e.code != .httpTooManyRedirects {
      return nil
    } catch let e as APIError where AddressPicker.noWord(status: e.status) {
      return nil
    } catch {
      answer = ServerAnswer(base: url, id: "")
    }
    return AddressPick.isProof(asked: asked) ? answer : nil
  }

  static func patientProbe(_ url: String) async -> ServerAnswer? {
    await answerAt(url, timeout: PATIENT_PROBE_TIMEOUT)
  }

  /// Why no address answered as the account's server, `base` asked again with no token: a sign-in
  /// proxy's refusal (fe#499) when it turns even that ask away, else no answer. The server itself
  /// never answers it with a 401, and one that reads as a server's is another server's: no word on
  /// the sign-in (`UnauthorizedOrigin.stands`).
  static func whyNoAnswer(_ base: String, marksUnauthorized: Bool?) async -> Error {
    do {
      _ = try await APIClient(base: base, token: nil, marksUnauthorized: marksUnauthorized).serverInfo(timeout: PROBE_TIMEOUT)
    } catch let e as APIError where e.fromProxy {
      return e
    } catch {}
    return URLError(.cannotConnectToHost)
  }

  /// The server a file request was sent to: its URL up to the API's path.
  static func base(of url: URL?) -> String? {
    guard let s = url?.absoluteString, let api = s.range(of: "/api/v1/") else { return nil }
    return String(s[..<api.lowerBound])
  }
}

/// Where the outbox goes while no address has answered as the account's server: nothing is sent,
/// and it counts as a failed attempt.
struct NoServer: ListeningSyncTransport {
  func syncListening(_ request: SyncRequest) async throws -> SyncResponse { throw URLError(.cannotConnectToHost) }
}
