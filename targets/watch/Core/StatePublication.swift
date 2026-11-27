// Which `watch-state` the phone is still owed. A launch starts owing the state whatever it is, so
// a reinstall or a sign-out corrects a phone still holding an older one; after that only a change
// is owed. A state counts as handed over only once the session took it: a refused send stays
// owed and goes at the next natural moment (`PhoneLink`), with no timer of its own.
import Foundation

struct StatePublication: Sendable {
  /// The state to report: the latest wins.
  private var latest: WatchState?
  /// The one the session last took, this launch.
  private var handedOver: WatchState?

  private var lastRefusalCode: Int?

  /// Report a refusal once while it repeats. The latest state stays due for the next retry.
  mutating func shouldLogRefusal(code: Int) -> Bool {
    defer { lastRefusalCode = code }
    return code != lastRefusalCode
  }

  /// What to send now, nil when the session already holds the latest (or there is none yet).
  var due: WatchState? { latest == handedOver ? nil : latest }

  /// Whether it is news: an unchanged state is no moment to try a refused send again, however
  /// often a download reports one.
  @discardableResult
  mutating func update(_ state: WatchState) -> Bool {
    defer { latest = state }
    return state != latest
  }

  /// The session took `state`.
  mutating func tookIt(_ state: WatchState) {
    handedOver = state
    lastRefusalCode = nil
  }
}
