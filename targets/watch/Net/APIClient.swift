// The watch's server client: `Authorization: Bearer` (never `?token=`), the identity header on
// every request (decision 12), JSON through `Wire`. No `NWPathMonitor` gating (decision 3, W0:
// it reports `unsatisfied` while URLSession works): every call is tried, and a failure with no
// answer (`URLError`) is what offline means. A server's own non-2xx answer throws `APIError`.
import Foundation

/// This build's version (`CFBundleShortVersionString`).
let appVersion = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "0"

final class APIClient: ListeningSyncTransport, @unchecked Sendable {
  /// The ordinary request budget.
  static let TIMEOUT: TimeInterval = 20
  /// An unscanned book folder is indexed on demand by `/item` and `/chapters` (fe#154).
  static let UPSTREAM_TIMEOUT: TimeInterval = 30
  /// How long a home address gets to answer the tokenless probe.
  static let PROBE_TIMEOUT: TimeInterval = 2.5

  let base: String
  private let token: String?
  private let session: URLSession
  /// Whether the server is known to mark its 401s (its last `/server` answer's
  /// `unauthorized_mark`; nil when not known): an unmarked 401 is then a proxy's (`APIError.fromProxy`).
  let marksUnauthorized: Bool?

  static let sharedSession: URLSession = {
    let c = URLSessionConfiguration.default
    c.urlCache = nil
    c.requestCachePolicy = .reloadIgnoringLocalCacheData
    c.timeoutIntervalForRequest = TIMEOUT
    c.allowsExpensiveNetworkAccess = true
    c.allowsConstrainedNetworkAccess = true
    return URLSession(configuration: c)
  }()

  init(base: String, token: String?, marksUnauthorized: Bool? = nil, session: URLSession = APIClient.sharedSession) {
    self.base = AddressPicker.trimSlashes(base)
    self.token = token
    self.marksUnauthorized = marksUnauthorized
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
    let (data, response) = try await session.data(for: r)
    try Self.check(response, data, marksUnauthorized: marksUnauthorized)
    return try Wire.decoder.decode(T.self, from: data)
  }

  /// Throw the server's answer as an `APIError` unless it is a success (a 401 a proxy sent says so:
  /// `UnauthorizedOrigin`, with `marksUnauthorized`).
  static func check(_ response: URLResponse, _ data: Data?, marksUnauthorized: Bool? = nil) throws {
    guard let http = response as? HTTPURLResponse else { throw URLError(.badServerResponse) }
    guard !(200..<300).contains(http.statusCode) else { return }
    throw APIError(status: http.statusCode, body: data, retryAfterHeader: http.value(forHTTPHeaderField: "Retry-After"),
                   markHeader: http.value(forHTTPHeaderField: UnauthorizedOrigin.HEADER),
                   marksUnauthorized: marksUnauthorized)
  }

  private func json<B: Encodable>(_ body: B) throws -> Data { try Wire.encoder.encode(body) }

  // MARK: - Routes

  func serverInfo(timeout: TimeInterval = APIClient.TIMEOUT) async throws -> ServerInfo {
    try await send(request("GET", "/server", timeout: timeout))
  }

  func exchange(pairingToken: String, deviceName: String) async throws -> AuthSession {
    struct Body: Encodable { var pairingToken: String; var deviceName: String }
    return try await send(request("POST", "/auth/exchange", body: json(Body(pairingToken: pairingToken, deviceName: deviceName))))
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

  /// `POST /auth/logout`: end this watch's token on the server (signing out).
  func logout() async throws {
    let (data, response) = try await session.data(for: request("POST", "/auth/logout", timeout: Self.PROBE_TIMEOUT * 2))
    try Self.check(response, data, marksUnauthorized: marksUnauthorized)
  }

  /// The same JSON request goes directly in the foreground or from a file in the background.
  func listeningSyncRequest(_ body: SyncRequest) throws -> URLRequest {
    try request("POST", "/me/listening/sync", body: json(body))
  }

  func syncListening(_ body: SyncRequest) async throws -> SyncResponse {
    try await send(listeningSyncRequest(body))
  }

  /// Ask `url` who it is with NO token: its `server_id`, else nil. Never throws.
  static func probeServerId(_ url: String) async -> String? {
    let info = try? await APIClient(base: url, token: nil).serverInfo(timeout: PROBE_TIMEOUT)
    return info?.serverId
  }
}
