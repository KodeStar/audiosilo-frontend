// The phone-watch message contract (W3 plan, "The phone-watch message contract"): the watch
// receives `pair`, `book` and `remove` from the phone and sends `watch-state`. Every
// message carries `v: 1`; an unknown type or a newer version is ignored. WatchConnectivity hands
// over property-list dictionaries, so decoding works on `[String: Any]`. The phone also stamps each
// message with `sent_at` (src/watch/watch-model.ts) for Wear OS; this watch does not read it. A
// `book` and a `remove` carry `asked_at` too (fe#219, optional): when the listener asked. A book's
// is kept as when its copy was added (`added_at` in `watch-state`), and a `remove` takes only a copy
// added no later than it was asked (`RemoveMessage.covers`), so a Remove asked again, which keeps
// the first one's time, never takes a copy that came back since.
import Foundation

/// `<server_id>.<user_id>`: the account a message names and the watch is signed in to (the
/// phone's connection id, `connectionIdOf` in src/lib/connection-id.ts). The one spelling, so
/// the ids compared and the background upload's tag always agree.
func accountIdOf(serverId: String, userId: Int) -> String { "\(serverId).\(userId)" }

/// `pair`: sign the watch in (the phone minted the pairing token with `POST /auth/pair
/// {"ttl_seconds":600}`).
struct PairMessage: Equatable, Sendable {
  var serverId: String
  /// The phone's display label, including the address only for colliding saved server names.
  var serverName: String
  var userId: Int
  var userName: String
  /// Where to exchange first (the pairing payload's `base_url`).
  var baseURL: String
  /// The phone connection's paired URL.
  var serverURL: String
  var addresses: ServerAddresses
  var pairingToken: String
  var expiresAt: Date
  var phoneName: String
  /// Non-secret identifiers supplied by a newer phone. A refusal identifies only this attempt.
  var pairId: String? = nil
  var passwordEpoch: String? = nil

  /// Set locally for a pair delivered by the phone's latest application context.
  var fromContext = false

  /// A replacement or cancellation supersedes the retained context before any retry.
  func canHandle(receivedId: String?, currentContextId: String?) -> Bool {
    if let id = pairId, id == receivedId { return false }
    return !fromContext || (pairId != nil && pairId == currentContextId)
  }

  /// The account this message signs in.
  var accountId: String { accountIdOf(serverId: serverId, userId: userId) }

  func expired(now: Date) -> Bool { now >= expiresAt }
}

/// `book`: queue a book for download, like the watch's own Download button. Codable only for
/// `HeldBooks`'s file; the wire form is the dictionary below.
struct BookMessage: Codable, Equatable, Sendable {
  var serverId: String
  var userId: Int
  var ref: BookRef
  var title: String
  var author: String?
  /// When the listener asked for it (the phone's clock); nil from a phone before 2.7.0.
  var askedAt: Date? = nil
  var originalFilesSha256: String? = nil

  var accountId: String { accountIdOf(serverId: serverId, userId: userId) }
}

/// `remove`: take a book off the watch, as removing it by hand does. Only for the account the
/// watch is signed in to (`HeldBooks.finishRemove`). Codable only for `HeldBooks`'s file.
struct RemoveMessage: Codable, Equatable, Sendable {
  var serverId: String
  var userId: Int
  var ref: BookRef
  /// When the listener first asked for it (the phone's clock); nil from a phone before 2.7.0.
  var askedAt: Date? = nil

  var accountId: String { accountIdOf(serverId: serverId, userId: userId) }

  /// Whether it takes a copy added at `addedAt`: one added no later than it was asked. With either
  /// time unknown (an older phone, a copy from before 2.7.0) it does, as before.
  func covers(addedAt: Date?) -> Bool {
    guard let askedAt, let addedAt else { return true }
    return addedAt <= askedAt
  }
}

enum PhoneMessage: Equatable, Sendable {
  case pair(PairMessage)
  case book(BookMessage)
  case remove(RemoveMessage)
}

/// One book on the watch, as `watch-state` reports it.
struct WatchStateBook: Equatable, Sendable {
  enum State: String, Codable, Sendable {
    case queued, preparing, downloading, ready, failed

    /// Still on its way to the watch: what Home lists above Continue listening.
    var onTheWay: Bool { self == .queued || self == .preparing || self == .downloading }
  }
  var ref: BookRef
  var title: String
  var state: State
  var bytes: Int64?
  /// While downloading: the share of its audio on the watch, in `DownloadProgress.STEP`s, under 100.
  var progress: Int? = nil
  /// While preparing or downloading: how many of its files the server has ready, of how many.
  var filesReady: Int? = nil
  var filesTotal: Int? = nil
  /// While preparing or downloading: what it waits for, if anything.
  var waiting: DownloadWait? = nil
  /// When this copy was added: the phone's `asked_at` for a book it sent, else the watch's clock.
  var addedAt: Date? = nil
}

/// `watch-state`: the latest only (`updateApplicationContext`).
struct WatchState: Equatable, Sendable {
  var signedIn: Bool
  var serverId: String?
  var userId: Int?
  var appVersion: String
  var books: [WatchStateBook]
  var unsentEvents: Int
  var couldntSync: Int
  var lastSyncAt: Date?
  /// New at each launch (fe#219; optional, the phone ignores it). The session drops a context
  /// identical to the last it took, so without it a phone app installed again, which has lost what
  /// it held, would hear nothing until the watch's state changed.
  var launchId: String?
  var receivedPairId: String? = nil
  var rejectedPairId: String? = nil
  var passwordEpoch: String? = nil
}

enum PhoneMessages {
  static let VERSION = 1

  /// Decode a received message; nil for an unknown type, a newer version or a malformed one.
  static func decode(_ m: [String: Any]) -> PhoneMessage? {
    guard let v = int(m["v"]), v == VERSION, let type = m["type"] as? String else { return nil }
    switch type {
    case "pair": return decodePair(m).map(PhoneMessage.pair)
    case "book": return decodeBook(m).map(PhoneMessage.book)
    case "remove": return decodeRemove(m).map(PhoneMessage.remove)
    default: return nil
    }
  }

  /// A message given as JSON text (the DEBUG simulator sign-in's `AUDIOSILO_DEBUG_PAIR`).
  static func decodeJSON(_ text: String) -> PhoneMessage? {
    guard let data = text.data(using: .utf8),
      let m = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    else { return nil }
    return decode(m)
  }

  private static func decodePair(_ m: [String: Any]) -> PairMessage? {
    guard let serverId = nonEmpty(m["server_id"]), let userId = int(m["user_id"]),
          let base = httpURL(m["base_url"]), let token = nonEmpty(m["pairing_token"]),
          let expires = date(m["expires_at"])
    else { return nil }
    let addrs = m["addresses"] as? [String: Any] ?? [:]
    return PairMessage(
      serverId: serverId, serverName: m["server_name"] as? String ?? "", userId: userId,
      userName: m["user_name"] as? String ?? "", baseURL: base,
      serverURL: httpURL(m["server_url"]) ?? base,
      addresses: ServerAddresses(home: httpURL(addrs["home"]), away: httpURL(addrs["away"])),
      pairingToken: token, expiresAt: expires, phoneName: m["phone_name"] as? String ?? "",
      pairId: nonEmpty(m["pair_id"]), passwordEpoch: nonEmpty(m["password_epoch"]))
  }

  private static func decodeBook(_ m: [String: Any]) -> BookMessage? {
    guard let serverId = nonEmpty(m["server_id"]), let userId = int(m["user_id"]),
          let lib = int(m["library_id"]), let path = nonEmpty(m["path"])
    else { return nil }
    return BookMessage(
      serverId: serverId, userId: userId, ref: BookRef(libraryId: lib, path: path),
      title: m["title"] as? String ?? path, author: nonEmpty(m["author"]), askedAt: date(m["asked_at"]),
      originalFilesSha256: nonEmpty(m["original_files_sha256"]))
  }

  private static func decodeRemove(_ m: [String: Any]) -> RemoveMessage? {
    decodeBook(m).map { RemoveMessage(serverId: $0.serverId, userId: $0.userId, ref: $0.ref, askedAt: $0.askedAt) }
  }

  /// A `book` or `remove` the phone asked for `HeldBooks.MAX_AGE` ago or more is not acted on: the
  /// phone shows its row as stale by then (`holdExpired`), and Wear OS skips it the same way
  /// (wear-core `staleRequest`, the shared vector in Fixtures/phone-messages.json). A book counts
  /// from when it was asked for, else sent; a remove from its send (one asked again keeps the
  /// first `asked_at` to spare a newer copy). One with neither time (an older phone) is applied.
  static func staleRequest(_ m: [String: Any], now: Date) -> Bool {
    let requested: Date?
    switch m["type"] as? String {
    case "book": requested = date(m["asked_at"]) ?? date(m["sent_at"])
    case "remove": requested = date(m["sent_at"])
    default: requested = nil
    }
    guard let requested else { return false }
    return now.timeIntervalSince(requested) >= HeldBooks.MAX_AGE
  }

  /// `watch-state` as a property list (no nils: WatchConnectivity takes plist types only).
  static func encode(_ s: WatchState) -> [String: Any] {
    var out: [String: Any] = [
      "original_downloads": true,
      "v": VERSION, "type": "watch-state", "signed_in": s.signedIn, "app_version": s.appVersion,
      "unsent_events": s.unsentEvents, "couldnt_sync": s.couldntSync,
      "books": s.books.map { b -> [String: Any] in
        var d: [String: Any] = [
          "library_id": b.ref.libraryId, "path": b.ref.path, "title": b.title, "state": b.state.rawValue,
        ]
        if let bytes = b.bytes { d["bytes"] = bytes }
        // Optional (fe#241): older watches may omit these fields.
        if let p = b.progress { d["progress"] = p }
        if let n = b.filesReady { d["files_ready"] = n }
        if let n = b.filesTotal { d["files_total"] = n }
        if let w = b.waiting { d["waiting"] = w.rawValue }
        // Optional (fe#219): older watches may omit this field.
        if let t = b.addedAt { d["added_at"] = ISOTime.string(t) }
        return d
      },
    ]
    if let id = s.serverId { out["server_id"] = id }
    if let id = s.userId { out["user_id"] = id }
    if let t = s.lastSyncAt { out["last_sync_at"] = ISOTime.string(t) }
    out["received_pair_id"] = s.receivedPairId ?? ""
    if let id = s.rejectedPairId { out["rejected_pair_id"] = id }
    // An empty stamp distinguishes a watch that can confirm a password change from an older one.
    if s.signedIn { out["password_epoch"] = s.passwordEpoch ?? "" }
    if let id = s.launchId { out["launch_id"] = id }
    return out
  }

  // MARK: - Reading plist values

  /// A whole number. Numbers only (fe#412): a string of digits is no number, as the phone's
  /// `watch-model.ts` and Wear's `PhoneMessages` read them (the phone has only ever sent numbers).
  static func int(_ v: Any?) -> Int? {
    if let n = v as? Int { return n }
    if let n = v as? NSNumber, n.doubleValue == n.doubleValue.rounded() { return n.intValue }
    return nil
  }

  private static func nonEmpty(_ v: Any?) -> String? {
    guard let s = v as? String, !s.trimmingCharacters(in: .whitespaces).isEmpty else { return nil }
    return s
  }

  private static func httpURL(_ v: Any?) -> String? {
    guard let s = nonEmpty(v), let e = URLEndpoint(s), e.scheme == "http" || e.scheme == "https" else { return nil }
    return s
  }

  /// An RFC 3339 string, or seconds since 1970.
  private static func date(_ v: Any?) -> Date? {
    if let s = v as? String { return ISOTime.parse(s) }
    if let n = v as? NSNumber { return Date(timeIntervalSince1970: n.doubleValue) }
    return nil
  }
}
