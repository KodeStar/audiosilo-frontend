// Whose a 401 is (WS-401-MARK, fe#499), the port of the phone's `unauthorizedOrigin`
// (src/api/client.ts) for a request that carries no proxy headers (a watch can't send them).
// A sign-in proxy in front of the server (Cloudflare Access, Authelia, a cookie or IP rule) can
// refuse a request with its own 401: that is no word on the watch's sign-in, so it never reads as
// signed out. The phone and both watches read the same cases in
// watch-core/Tests/WatchCoreTests/Fixtures/unauthorized-origin.json.
import Foundation

enum UnauthorizedOrigin {
  /// The header the server marks every 401 of its own with: the body's `code`, else
  /// `unauthorized` (the phone's `UNAUTHORIZED_HEADER`).
  static let HEADER = "X-AudioSilo-Unauthorized"

  /// The server's mark on an answer's `HEADER`: trimmed, nil when absent or blank.
  static func mark(_ header: String?) -> String? {
    guard let t = header?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
    return t
  }

  /// Whether a 401 is the server's own (a sign-out), not a proxy's in front of it. The mark decides
  /// first: a marked 401 is the server's whatever its body (a proxy that rewrote its page). On a
  /// server known to mark its 401s (`marks`: capability `unauthorized_mark` on its last `/server`
  /// answer) an unmarked one is never the server's, whatever its body. Otherwise (not known, an
  /// older server) the body says: the server's every refusal is JSON with an `error` string, so
  /// one without it (a page, an empty body, someone else's JSON) is the proxy's.
  static func isServers(mark: String?, body: Data?, marks: Bool?) -> Bool {
    if mark != nil { return true }
    if marks == true { return false }
    guard let body, let object = try? JSONSerialization.jsonObject(with: body) as? [String: Any],
      let error = object["error"] as? String
    else { return false }
    return !error.isEmpty
  }

  /// Whether a 401 to the session's token still says something of this account, given who answers
  /// at that address now, asked with no token (`answered`, nil for no answer): the address proved
  /// itself before the token went there, but another server may hold it since (fe#560). That
  /// server's 401 is no answer of this one's: the address is unreachable, never a sign-out. A
  /// proxy's stands with no answer too (it may refuse this request as well). Shared cases in
  /// watch-core/Tests/WatchCoreTests/Fixtures/unauthorized-server.json.
  static func stands(fromProxy: Bool, answered: String?, serverId: String) -> Bool {
    answered == serverId || (fromProxy && answered == nil)
  }

  /// A book's row, Continue listening's note: a proxy turned a request away (the phone's
  /// `proxy_refused` wording). Nothing about the sign-in changed.
  static let REFUSED = "The server's sign-in proxy turned this watch away. Try again once it lets the watch through."

  /// The setup screen after a sign-in a proxy turned away: the watch can't send the proxy headers
  /// the phone can, so only an address the proxy lets through will do.
  static let SIGN_IN_REFUSED =
    "The server's sign-in proxy turned this watch away. The watch can't send proxy headers, so it needs an address the proxy lets through."
}
