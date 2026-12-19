// The acknowledged version per book (`base_version`) and the offer of another device's place,
// ports of `progress-sync.ts` (`ackVersion`, `answerOffer`), `listening-outbox.ts`
// (`keptMine`) and `place-reconcile.ts` (`offerOf`, `OFFER_REPEAT_MS`). CROSS-REPO section 25:
// every span carries `base_version`, the version this device acknowledged when it closed (0 on
// a cold start), so an old offline span never moves a further place back.
import Foundation

/// What the watch keeps per book: the acknowledged version and the offers settled.
struct BookAck: Codable, Equatable, Sendable {
  var ackVersion: Int?
  /// `device_id|updated_at` keys of the offers answered (the newest `MAX_ANSWERED`).
  var answered: [String] = []
  /// Keys of the offers closed with neither answer (the newest `MAX_ANSWERED`; nil in a file from
  /// before they were kept apart, whose closed offers are in `answered`). A held listen's new play
  /// or move offers such a place again (`OfferThrottle.offer`), an answered one never.
  var ignored: [String]?
}

/// The acknowledged versions, kept in a file (`acks.json`).
@MainActor
final class AckStore {
  static let MAX_ANSWERED = 20

  private let file: JSONFile<[String: BookAck]>?
  private var books: [String: BookAck] = [:]

  /// `url` nil keeps it in memory only (tests).
  init(url: URL?) {
    file = url.map { JSONFile(url: $0) }
    reload()
  }

  /// Read the file: at launch, and again after a launch before the watch's first unlock read none
  /// (nothing has changed it since: no book plays until then).
  func reload() {
    if let kept = file?.read() { books = kept }
  }

  func ackVersion(_ ref: BookRef) -> Int? { books[ref.key]?.ackVersion }
  func answered(_ ref: BookRef) -> [String] { books[ref.key]?.answered ?? [] }
  func ignored(_ ref: BookRef) -> [String] { books[ref.key]?.ignored ?? [] }

  /// Acknowledge `version` of a book's row; never lowers a known acknowledgement.
  func ack(_ ref: BookRef, version: Int) {
    var b = books[ref.key] ?? BookAck()
    if let known = b.ackVersion, known >= version { return }
    b.ackVersion = version
    books[ref.key] = b
    file?.write(books)
  }

  /// An offer answered (Jump or Stay): the row's version acknowledged (never lowered) and the
  /// offer's key noted, the newest `MAX_ANSWERED` kept.
  func answerOffer(_ ref: BookRef, row: ProgressRow, key: String, save: Bool = true) {
    var b = books[ref.key] ?? BookAck()
    b.ackVersion = max(b.ackVersion ?? row.version, row.version)
    b.answered = Array((b.answered.filter { $0 != key } + [key]).suffix(Self.MAX_ANSWERED))
    books[ref.key] = b
    if save { self.save() }
  }

  /// A Jump writes its acknowledgement after its new span and place are recorded.
  func save() {
    file?.write(books)
  }

  /// An offer closed with neither Jump nor Stay: its key is noted so it is not offered again
  /// (unless a held listen's new play or move asks, `OfferThrottle.offer`), and nothing is
  /// acknowledged, so this watch's next spans still never move the other device's place back (the
  /// phone's `ignoreOffer`, fe#208).
  func ignoreOffer(_ ref: BookRef, key: String) {
    var b = books[ref.key] ?? BookAck()
    let ignored = b.ignored ?? []
    guard !b.answered.contains(key), !ignored.contains(key) else { return }
    b.ignored = Array((ignored + [key]).suffix(Self.MAX_ANSWERED))
    books[ref.key] = b
    file?.write(books)
  }

  /// Resuming from a server row (pull before play): a version above 0 is acknowledged, so the
  /// first span goes on what this device saw. Auto-moving to another device's place is the same.
  func ackResume(_ row: ProgressRow) {
    if row.version > 0 { ack(row.ref, version: row.version) }
  }

  /// Forget every book (signing out).
  func clear() {
    books = [:]
    file?.write(nil)
  }
}

enum AckRules {
  /// Whether the server kept this device's event for the row's book in this answer (applied,
  /// or diverged with the event kept): the rule for acknowledging the row's version.
  static func keptMine(_ row: ProgressRow, deviceId: String, sent: [ListeningEvent], results: [String: SyncResult]) -> Bool {
    guard row.deviceId == deviceId else { return false }
    return sent.contains { e in
      guard e.ref == row.ref, let r = results[e.id] else { return false }
      return r.status == "applied" || (r.status == "diverged" && r.kept == "event")
    }
  }

  /// The books whose stored place this answer kept over a listen from here (the phone's
  /// `heldListens`): `diverged` with `kept: stored` (another device's Stay holding it, CROSS-REPO
  /// section 25 "Stay wins"), or a resume or continue behind a row it had not seen
  /// (`not_applied`, `resume_behind`). A held `stay` takes precedence over another held span of the
  /// book in the request. `sent` as it went: a `stay` sent as a `jump` (the flag gone) is a listen.
  static func heldListens(sent: [ListeningEvent], results: [String: SyncResult]) -> [BookRef: HeldListen] {
    var held: [BookRef: HeldListen] = [:]
    for case .listen(let e) in sent {
      guard let r = results[e.id],
        (r.status == "diverged" && r.kept == "stored") || (r.status == "not_applied" && r.reason == "resume_behind")
      else { continue }
      let ref = BookRef(libraryId: e.libraryId, path: e.path)
      if held[ref] != .stay { held[ref] = e.start == .stay ? .stay : .listen }
    }
    return held
  }
}

/// What an answer held of this device's listens for a book (`AckRules.heldListens`).
enum HeldListen: Equatable, Sendable {
  /// A span the stored row was kept over: a new play or move offers that row again.
  case listen
  /// A Stay another device's Stay held: its kept place is offered again at once.
  case stay
}

/// The listener's own plays and moves so far (the engine counts them; the phone's
/// `localPlayAskedAt` and `localMoveCount`): a held listen's place is offered again after a new one.
struct LocalMoves: Equatable, Sendable {
  var plays = 0
  var moves = 0

  /// With the play about to be asked counted: an offer made just before it (the pull before play)
  /// is that play's, so its own held listens never offer the place again (the phone asks first).
  func askingPlay() -> LocalMoves { LocalMoves(plays: plays + 1, moves: moves) }
}

/// Another device's place to offer (never to move to by itself).
struct PlaceOffer: Equatable, Sendable {
  var position: Double
  /// "" when the server doesn't know the device's name.
  var deviceName: String
  /// `device_id|updated_at` of the offered place.
  var key: String
}

enum Offers {
  /// A smaller difference is not worth offering.
  static let MOVE_THRESHOLD: Double = 30
  /// A device's places are offered at most once in this long per book.
  static let OFFER_REPEAT: TimeInterval = 10 * 60

  /// The offer for a row, or nil: (a) the kept row when another device wrote it above this
  /// device's ack version; else (b) the row's `other_place` when another device's; either only
  /// when more than 30 s from here and not answered yet.
  static func offerOf(_ row: ProgressRow?, deviceId: String, ackVersion: Int?, enginePosition: Double,
                      answered: [String] = []) -> PlaceOffer?
  {
    guard let row else { return nil }
    func candidate(position: Double, device: String?, name: String?, updatedAt: String) -> PlaceOffer? {
      guard let device, !device.isEmpty, device != deviceId else { return nil }
      if abs(position - enginePosition) <= MOVE_THRESHOLD { return nil }
      let key = "\(device)|\(updatedAt)"
      return answered.contains(key) ? nil : PlaceOffer(position: position, deviceName: name ?? "", key: key)
    }
    let kept =
      !row.finished && row.version > (ackVersion ?? 0)
      ? candidate(position: row.position, device: row.deviceId, name: row.deviceName, updatedAt: row.updatedAt)
      : nil
    if let kept { return kept }
    guard let other = row.otherPlace else { return nil }
    return candidate(position: other.position, device: other.deviceId, name: other.deviceName, updatedAt: other.updatedAt)
  }
}

/// Each offer once per launch, each device at most once per book in `OFFER_REPEAT` (the phone's
/// `offerLoadedPlace`), except a held listen's place (`HeldListen`): offered again after a new play
/// or move of the listener's, even when it was shown or closed unanswered, and a held Stay's kept
/// place at once.
@MainActor
final class OfferThrottle {
  private struct Offered {
    var at: Date
    var local: LocalMoves
  }

  private var shown = Set<String>()
  private var offeredAt: [String: Offered] = [:]

  init() {}

  /// The offer to show for `ref` from its server `row` now, recorded when there is one, else nil.
  /// `answered`, `ignored`: the book's settled offer keys (`AckStore`); `held`: what the answer
  /// held of this watch's listens for the book; `local`: the listener's plays and moves so far.
  func offer(_ row: ProgressRow, for ref: BookRef, deviceId: String, ackVersion: Int?, enginePosition: Double,
             answered: [String], ignored: [String], held: HeldListen? = nil, local: LocalMoves = LocalMoves(),
             now: Date) -> PlaceOffer?
  {
    let keptKey = "\(row.deviceId ?? "")|\(row.updatedAt)"
    let previous = offeredAt["\(ref.key)|\(row.deviceId ?? "")"]
    // A held listen with a play or move since its place was last offered offers it again.
    let changed = held != nil && previous?.local != local
    let settled = answered + ignored.filter { !changed || $0 != keptKey }
    guard let offer = Offers.offerOf(row, deviceId: deviceId, ackVersion: ackVersion, enginePosition: enginePosition,
                                     answered: settled)
    else { return nil }
    let again = changed && offer.key == keptKey
    let shownKey = "\(ref.key)|\(offer.key)"
    if !again && shown.contains(shownKey) { return nil }
    let deviceKey = "\(ref.key)|\(Self.deviceOf(offer))"
    let stayHeld = held == .stay && offer.key == keptKey
    if !again, !stayHeld, let last = offeredAt[deviceKey],
      !Spans.due(since: last.at, now: now, every: Offers.OFFER_REPEAT)
    {
      return nil
    }
    shown.insert(shownKey)
    offeredAt[deviceKey] = Offered(at: now, local: local)
    return offer
  }

  /// The listener answered `offer` with Stay: a move made while it showed is the Stay's, so only a
  /// later one offers its place again (the phone's `latest.moves`).
  func stayed(_ offer: PlaceOffer, for ref: BookRef, local: LocalMoves) {
    offeredAt["\(ref.key)|\(Self.deviceOf(offer))"]?.local.moves = local.moves
  }

  private static func deviceOf(_ offer: PlaceOffer) -> String {
    offer.key.lastIndex(of: "|").map { String(offer.key[..<$0]) } ?? offer.key
  }
}
