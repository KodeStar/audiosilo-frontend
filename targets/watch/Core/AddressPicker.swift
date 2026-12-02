// Which address the watch talks to, ports of the phone's `src/lib/server-address.ts`
// (`chooseAddress`, `pickAddress`, `mergeAddresses`), `src/lib/url-host.ts` (`urlEndpoint`) and
// `src/components/connect/connect-model.ts` (`pairingFallback`). CROSS-REPO
// section 7: NEVER does a token (session or pairing) go to a home address before a tokenless
// `GET <home>/api/v1/server` answered this account's `server_id`. Stricter than the phone, no
// session token goes to any of the account's addresses before that, the only one it has included
// (fe#560). Self-signed (decision 1): no certificate override; the server's plain-HTTP home
// address is the way in at home, under `pairingFallback`'s rule.
import Foundation

/// An absolute URL's scheme, host and port (the port defaulting to the scheme's).
struct URLEndpoint: Equatable, Sendable {
  var scheme: String
  var host: String
  var port: String

  init?(_ url: String) {
    let s = url.trimmingCharacters(in: .whitespaces)
    guard let schemeEnd = s.range(of: "://") else { return nil }
    let scheme = s[..<schemeEnd.lowerBound].lowercased()
    guard let first = scheme.first, first.isLetter,
          scheme.allSatisfy({ $0.isLetter || $0.isNumber || "+.-".contains($0) })
    else { return nil }
    var rest = Substring(s[schemeEnd.upperBound...])
    if let stop = rest.firstIndex(where: { "/?#".contains($0) }) { rest = rest[..<stop] }
    if let at = rest.lastIndex(of: "@") { rest = rest[rest.index(after: at)...] }
    var host: Substring
    var port: Substring?
    if rest.hasPrefix("[") {
      guard let close = rest.firstIndex(of: "]") else { return nil }
      host = rest[rest.index(after: rest.startIndex)..<close]
      let after = rest[rest.index(after: close)...]
      if after.hasPrefix(":") { port = after.dropFirst() }
    } else if let colon = rest.firstIndex(of: ":") {
      host = rest[..<colon]
      port = rest[rest.index(after: colon)...]
    } else {
      host = rest
    }
    guard !host.isEmpty else { return nil }
    if let p = port, p.isEmpty || !p.allSatisfy(\.isNumber) { return nil }
    self.scheme = scheme
    self.host = host.lowercased()
    self.port = port.map(String.init) ?? (scheme == "https" ? "443" : scheme == "http" ? "80" : "")
  }

  init?(_ url: URL?) {
    guard let url else { return nil }
    self.init(url.absoluteString)
  }
}

/// The base that served the tokenless server check. An empty id means something else answered.
struct ServerAnswer {
  let base: String
  let id: String

  func id(at address: String) -> String? {
    AddressPicker.sameURL(base, address) ? id : nil
  }

  func serverId(at address: String) -> String? {
    id.isEmpty ? nil : id(at: address)
  }

  func proven(for serverId: String) -> String? {
    !id.isEmpty && id == serverId ? base : nil
  }

  /// Whether `answer` is evidence its address is not `serverId`'s: another or no `server_id` (with no
  /// account read, any answer). No answer is none, nor this server's own at another base (fe#568).
  static func disproves(_ answer: ServerAnswer?, serverId: String?) -> Bool {
    guard let answer else { return false }
    return serverId.map { answer.proven(for: $0) == nil } ?? true
  }
}

typealias ServerProbe = (String) async -> ServerAnswer?

enum AddressPicker {
  /// The tokenless check before the pairing POST got no word (no answer, a `noWord` status, a page
  /// that is not the server's, or a late answer): the token is unused.
  struct ProbeNoWord: Error {}
  /// The server or a sign-in proxy refused the tokenless check: the token was not sent.
  struct ProbeRefusal: Error { let response: APIError }
  /// Another server or user. `tokenSent` false: the tokenless check named another `server_id`.
  struct WrongServer: Error { var tokenSent = true }

  /// A tokenless check's status that says nothing about who is there: a 408, 429 or 5xx
  /// (`APIClient.answerAt`).
  static func noWord(status: Int) -> Bool {
    status >= 500 || status == 408 || status == 429
  }

  /// A pairing POST whose answer was lost after the token may have reached the server: a timeout
  /// (a gateway's 504 too), a dropped connection, or an answer that could not be read. Not a
  /// failure that sent nothing (`notSent`), nor the tokenless check's own (`ProbeNoWord`,
  /// `ProbeRefusal`, the `WrongServer` it names).
  static func postMaybeUsed(_ error: Error) -> Bool {
    switch error {
    case let e as URLError: return !notSent.contains(e.code)
    case let e as APIError: return e.status == 504
    case is ProbeNoWord, is ProbeRefusal, is WrongServer, is CancellationError: return false
    default: return true
    }
  }

  /// A request's failures before it went out: no host, route or connection, a TLS handshake or
  /// certificate refused, or a redirect not followed (`Redirects`).
  private static let notSent: Set<URLError.Code> = [
    .badURL, .unsupportedURL, .cannotFindHost, .dnsLookupFailed, .cannotConnectToHost, .notConnectedToInternet,
    .internationalRoamingOff, .callIsActive, .dataNotAllowed, .appTransportSecurityRequiresSecureConnection,
    .secureConnectionFailed, .serverCertificateHasBadDate, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot,
    .serverCertificateNotYetValid, .clientCertificateRejected, .clientCertificateRequired,
    .redirectToNonExistentLocation, .httpTooManyRedirects,
  ]

  /// Two URLs say the same, trailing slashes aside.
  static func sameURL(_ a: String, _ b: String) -> Bool {
    trimSlashes(a) == trimSlashes(b)
  }

  static func trimSlashes(_ s: String) -> String {
    var t = s.trimmingCharacters(in: .whitespaces)
    while t.hasSuffix("/") { t.removeLast() }
    return t
  }

  /// The address when home is not an option: away, else the paired URL.
  static func fallback(serverURL: String, addresses: ServerAddresses?) -> String {
    addresses?.away ?? serverURL
  }

  /// The address shown, and asked with no token (the server check), while none has answered: what
  /// a home that did not answer leaves. Never where a token goes (`tokenBase`).
  static func unproven(serverURL: String, addresses: ServerAddresses?) -> String {
    addresses?.home == nil ? serverURL : fallback(serverURL: serverURL, addresses: addresses)
  }

  /// The address for a request the system sends later, on whatever network the watch has joined
  /// by then, where nothing can run the probe first: away, else the paired URL; nil when that is
  /// the home address itself (paired on the home network: it syncs in the foreground).
  static func unattended(serverURL: String, addresses: ServerAddresses?) -> String? {
    let url = fallback(serverURL: serverURL, addresses: addresses)
    if isHome(url, addresses) { return nil }
    return url
  }

  /// The address for the background upload when none is proven now (offline: the system sends it when
  /// a network appears): `unattended`'s, when it is https (its certificate says whose it is, on any
  /// network), not where home is, and one that answered as this server earlier in this sign-in
  /// (`proven`, `ProvenAddresses`). Nil otherwise: the listening waits. Shared cases in
  /// watch-core/Tests/WatchCoreTests/Fixtures/unattended-upload.json.
  static func remembered(serverURL: String, addresses: ServerAddresses?, proven: [String]) -> String? {
    guard let url = unattended(serverURL: serverURL, addresses: addresses), let at = URLEndpoint(url), at.scheme == "https",
      addresses?.home.flatMap(URLEndpoint.init) != at, proven.contains(where: { sameURL($0, url) })
    else { return nil }
    return url
  }

  /// The addresses a token may go to, best first, each only once it has answered as this server
  /// (fe#560): home, then away (else the paired URL); with no home address the paired URL, then the
  /// away address that stands in for it when it is another one (fe#519). `home` false leaves the
  /// home address out while another is known (work in the background: the watch may have left).
  static func candidates(serverURL: String, addresses: ServerAddresses?, home: Bool = true) -> [String] {
    let last = fallback(serverURL: serverURL, addresses: addresses)
    let first = addresses?.home ?? serverURL
    if sameURL(first, last) { return [first] }
    return !home && addresses?.home != nil ? [last] : [first, last]
  }

  /// Whether a tokenless `GET /server` answer at one of the account's addresses is its own
  /// server's (fe#552): the `server_id` it names is the account's. A paired URL now held by another
  /// server answers with that server's capabilities (`unauthorized_mark` included), which are not
  /// kept, so the address counts as not this server. As in the pick and the phone's
  /// `acceptsServerAnswer`, an answer that names no `server_id` is not this server's: every server
  /// the watch supports sends it (since 1.9.0).
  static func isThisServer(_ info: ServerInfo, serverId: String) -> Bool {
    !serverId.isEmpty && info.serverId == serverId
  }

  /// The address a token may go to given the pick (`current`, nil while none has answered): the
  /// pick while it is one of the account's own. Nil otherwise: whatever is there may be a captive
  /// page or another box, the only address the watch has included (fe#560), so the token waits for
  /// the pick to prove one, at a launch as in a wake.
  static func tokenBase(current: String?, serverURL: String, addresses: ServerAddresses?) -> String? {
    current.flatMap { isOwn($0, serverURL: serverURL, addresses: addresses) ? $0 : nil }
  }

  /// Pick now: the first of `candidates` that, asked with no token, answers as this server; the last
  /// one, with nothing left to try after it, with `patient`'s longer wait (a slow link). Nil
  /// when none does (offline, a captive page, another server there now): no token goes anywhere.
  /// So a sign-in made through away when the paired URL gave a captive page or a gateway error
  /// stays there until the paired URL works again.
  static func pick(serverURL: String, addresses: ServerAddresses?, serverId: String, home: Bool = true,
                   probe: ServerProbe, patient: ServerProbe? = nil) async -> String?
  {
    await first(of: candidates(serverURL: serverURL, addresses: addresses, home: home), serverId: serverId,
                probe: probe, patient: patient)
  }

  private static func first(of all: [String], serverId: String, probe: ServerProbe, patient: ServerProbe?) async -> String? {
    for url in all.dropLast() {
      if let base = await probe(url)?.proven(for: serverId) { return base }
    }
    guard let last = all.last else { return nil }
    let answer = if let patient { await patient(last) } else { await probe(last) }
    return answer?.proven(for: serverId)
  }

  /// Where a session being ended gets its one logout: the first address that, asked now with no token,
  /// answers as the server that issued it, however lately it did before (fe#560). `inUse` (the pick) is
  /// asked first, as patiently as the last one, then the rest of `candidates` as `pick` does, each once.
  /// Nil when none does, and for an issuer with no id.
  static func logoutBase(inUse: String?, serverURL: String, addresses: ServerAddresses?, serverId: String,
                         probe: ServerProbe, patient: @escaping ServerProbe) async -> String?
  {
    guard !serverId.isEmpty else { return nil }
    var rest = candidates(serverURL: serverURL, addresses: addresses)
    if let inUse {
      if let base = await patient(inUse)?.proven(for: serverId) { return base }
      rest.removeAll { sameURL($0, inUse) }
    }
    return await first(of: rest, serverId: serverId, probe: probe, patient: patient)
  }

  /// Whether the foreground asks the pick again every `HOME_RECHECK` (walking in the door, or the
  /// paired URL coming back, raises no event): while nothing has answered, with a home address, or
  /// while the pick (`current`) is the away address standing in for the paired URL.
  static func rechecks(current: String?, serverURL: String, addresses: ServerAddresses?) -> Bool {
    guard addresses?.home == nil, let url = tokenBase(current: current, serverURL: serverURL, addresses: addresses)
    else { return true }
    return !sameURL(url, serverURL)
  }

  /// What the watch keeps after the server told it `fresh`, given what it knew before (the
  /// phone's `mergeAddresses`). Nil `fresh` keeps `prior`. Otherwise `away` is the server's
  /// configuration (absent = none) while `home` falls back to `prior`'s: a server with no home
  /// address configured derives it from the request, so an answer read through the away address
  /// cannot know it. A home that became the away address is dropped; empty counts as absent.
  static func merge(prior: ServerAddresses?, fresh: ServerAddresses?) -> ServerAddresses? {
    guard let fresh else { return prior }
    let away = fresh.away.flatMap { $0.isEmpty ? nil : $0 }
    var home = (fresh.home ?? prior?.home).flatMap { $0.isEmpty ? nil : $0 }
    if let h = home, let a = away, sameURL(h, a) { home = nil }
    if home == nil && away == nil { return nil }
    return ServerAddresses(home: home, away: away)
  }

  /// Whether `url` is one of the account's own addresses (a pick that no longer is one falls
  /// back to the paired URL).
  static func isOwn(_ url: String, serverURL: String, addresses: ServerAddresses?) -> Bool {
    sameURL(url, serverURL) || isHome(url, addresses) || addresses?.away.map { sameURL(url, $0) } == true
  }

  /// Whether the answer came from the address asked (`asked`, a request's URL), given the URL that
  /// answered in the end. A redirect to another host or port is no proof of this address (fe#560):
  /// its box only points at the server, and the token would go to that box first. (The token does not
  /// follow such a redirect, so nothing signed in works there anyway.) The same host's https is its own
  /// answer: the system makes that change itself too (HSTS, the host's HTTPS record), with no redirect.
  /// Shared cases in
  /// watch-core/Tests/WatchCoreTests/Fixtures/redirected-answer.json.
  static func answersItself(asked: String?, answered: String?) -> Bool {
    guard let a = asked.flatMap(URLEndpoint.init), let b = answered.flatMap(URLEndpoint.init) else { return false }
    return a == b || (a.host == b.host && a.scheme == "http" && a.port == "80" && b.scheme == "https" && b.port == "443")
  }

  /// A probe can move to HTTPS on the same host, including a reverse proxy on a custom port. Shared
  /// cases in watch-core/Tests/WatchCoreTests/Fixtures/probe-redirect.json.
  static func probeRedirect(from: URL?, to: URL?) -> Bool {
    guard let a = URLEndpoint(from), let b = URLEndpoint(to) else { return false }
    return a == b || (a.scheme == "http" && b.scheme == "https" && a.host == b.host)
  }

  /// Keep the configured spelling for its own endpoint. On upgrade, use the base path and port
  /// that actually served /api/v1/server.
  static func probeBase(_ base: String, answered: URL?) -> String? {
    guard let from = URL(string: base), let answered, probeRedirect(from: from, to: answered) else { return nil }
    if URLEndpoint(from) == URLEndpoint(answered) { return base }
    guard var parts = URLComponents(url: answered, resolvingAgainstBaseURL: false),
      parts.user == nil, parts.password == nil else { return nil }
    let path = trimSlashes(parts.percentEncodedPath)
    let suffix = "/api/v1/server"
    guard path.hasSuffix(suffix) else { return nil }
    parts.percentEncodedPath = String(path.dropLast(suffix.count))
    parts.query = nil
    parts.fragment = nil
    return parts.string
  }

  /// Whether a request may be redirected to `next` (fe#568). A GET may: both watches' HTTP stacks drop
  /// the token on the way to another address. A POST carries a body, the pairing token or what was
  /// listened to, so it goes only to its own address (`answersItself`), and only as itself: a 301, 302 or
  /// 303 makes it a GET without its body, whose answer is none to it. Shared cases in
  /// watch-core/Tests/WatchCoreTests/Fixtures/redirect-followed.json.
  static func followsRedirect(method: String?, asked: String?, nextMethod: String?, next: String?) -> Bool {
    method == "GET" || (method == nextMethod && answersItself(asked: asked, answered: next))
  }

  /// Whether `url` is the account's home address.
  static func isHome(_ url: String, _ addresses: ServerAddresses?) -> Bool {
    addresses?.home.map { sameURL(url, $0) } == true
  }

  /// The home fallback after a connection failure. A POST of this token that lost its answer, now
  /// or earlier (`tokenMaybeUsed`), blocks it. The home address must be plain http on the base's own
  /// https host and port and, asked with no token, answers as exactly `serverId`. Else nil.
  static func pairingFallback(base: String, home: String?, serverId: String?, tokenMaybeUsed: Bool, probe: ServerProbe) async
    -> String?
  {
    guard let home, let serverId, !serverId.isEmpty, !tokenMaybeUsed else { return nil }
    guard let b = URLEndpoint(base), let h = URLEndpoint(home), b.scheme == "https", h.scheme == "http" else { return nil }
    guard h.host == b.host, h.port == b.port else { return nil }
    return await probe(home)?.proven(for: serverId)
  }

  /// Whether a failed exchange may still get the server's own answer: none came at all (a
  /// `URLError`), or a gateway in front of the server said 502, 503 or 504. The pairing token may
  /// be unused, so another address, or the same one later, is tried with it.
  static func noAnswer(_ error: Error) -> Bool {
    if error is URLError || error is ProbeNoWord { return true }
    if let e = error as? APIError { return (502...504).contains(e.status) }
    return false
  }

  /// Whether a failed exchange left the pairing token unused: no answer (`noAnswer`), or a sign-in
  /// proxy in front of the server turned it away (`APIError.fromProxy`, fe#499).
  static func tokenUnused(_ error: Error) -> Bool {
    noAnswer(error) || (error as? APIError)?.fromProxy == true
  }

  /// Exchange a pairing token (decision: the pair message's `base_url`, then `away`, then the
  /// home http address under `pairingFallback`'s rule). A server's own answer (`APIError`, not a
  /// gateway's, `noAnswer`, nor a proxy's) at any address ends it: the token is single use.
  /// Anything else at the base goes on to away, but a refusal of its tokenless check or another
  /// `server_id` there rules out home, on the base's own host, and then away's no word leaves the
  /// pair waiting for it. At away, no answer, a proxy's refusal or another `server_id` before the
  /// POST goes on; a lost answer after it ends it. `tokenMaybeUsed`: an earlier POST of this token
  /// lost its answer, so it never goes to home. `postMaybeUsed` is told each time a POST of the token
  /// loses its answer here (`postMaybeUsed(_:)`), for the caller to remember it. `attempt` exchanges
  /// at a base. Returns the answer and the configured candidate that led to it, or throws the base's
  /// own error, or away's when its answer, lost answer or no word ends the exchange.
  static func exchange<T>(
    base: String, addresses: ServerAddresses?, serverId: String, tokenMaybeUsed: Bool = false,
    postMaybeUsed maybeUsed: () async -> Void = {},
    attempt: (String) async throws -> T, probe: ServerProbe
  ) async throws -> (answer: T, candidate: String) {
    // The tokenless check throws only its own failures (`APIClient.pairingBase`): any other followed the POST.
    var tokenMaybeUsed = tokenMaybeUsed
    func at(_ url: String) async throws -> T {
      do {
        return try await attempt(url)
      } catch {
        if postMaybeUsed(error) {
          tokenMaybeUsed = true
          await maybeUsed()
        }
        throw error
      }
    }
    let firstError: Error
    do {
      return (try await at(base), base)
    } catch let e as WrongServer where e.tokenSent {
      throw e
    } catch let e as APIError where !tokenUnused(e) {
      throw e
    } catch {
      firstError = error
    }
    let checkFailed = firstError is ProbeRefusal || firstError is WrongServer
    if let away = addresses?.away, !sameURL(away, base), !(checkFailed && isHome(away, addresses)) {
      do {
        return (try await at(away), away)
      } catch let e where !postMaybeUsed(e) && (tokenUnused(e) || (e as? ProbeRefusal)?.response.fromProxy == true
        || (e as? WrongServer)?.tokenSent == false) {
        // The base is not the way in, and away may answer later: the pair waits for it.
        if checkFailed, noAnswer(e) { throw e }
      }
    }
    if !checkFailed, let home = addresses?.home, let proven = await pairingFallback(
      base: base, home: home, serverId: serverId, tokenMaybeUsed: tokenMaybeUsed, probe: probe)
    {
      do {
        return (try await at(proven), home)
      } catch let e where tokenUnused(e) {}
    }
    throw firstError
  }
}
