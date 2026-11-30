// Shared by the two WatchConnectivity endpoints and the host tests.
import Foundation

enum PairDelivery {
  /// An older watch takes the ordinary message. A receipt-aware watch takes the retained
  /// context, including after a restart between delivery and the server's answer.
  static func transfer(_ pair: [String: Any], contextSent: Bool, state: [String: Any]?) -> [String: Any]? {
    guard contextSent else { return pair }
    if receivedPairId(state) != nil { return nil }
    return pair.merging(["pair_in_context": true]) { _, new in new }
  }

  static func takesTransfer(_ message: [String: Any]) -> Bool {
    message["type"] as? String != "pair" || message["pair_in_context"] as? Bool != true
  }

  /// A receipt from a different attempt must never clear the current context.
  static func deadline(pair: [String: Any], state: [String: Any]?, allowed: Set<String>?, now: Date) -> Date? {
    guard let id = pair["pair_id"] as? String, !id.isEmpty, allowed?.contains(id) != false,
          let text = pair["expires_at"] as? String else { return nil }
    if receivedPairId(state) == id { return nil }
    guard let until = fractional.date(from: text) ?? whole.date(from: text), until > now else { return nil }
    return until
  }

  /// The pair a receipt-aware watch's `watch-state` says it received, nil from any other state.
  private static func receivedPairId(_ state: [String: Any]?) -> String? {
    guard state?["v"] as? Int == 1, state?["type"] as? String == "watch-state" else { return nil }
    return state?["received_pair_id"] as? String
  }

  private static let fractional: ISO8601DateFormatter = {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f
  }()
  private static let whole = ISO8601DateFormatter()
}

/// The session can refuse both a replacement pair and the attempt to clear the old one.
/// Keep trying to clear that specific attempt until the session accepts the update.
struct PairContextCleanup {
  /// The attempt whose clear the session refused (its `pair_id`; nil inside for a pair without one).
  private var refused: String??

  mutating func nextCheck(id: String?, deadline: Date?, superseded: Bool, now: Date,
                          clear: () throws -> Void) -> Date? {
    if !superseded, let deadline, refused != .some(id) {
      refused = nil
      return deadline
    }
    do {
      try clear()
      refused = nil
      return nil
    } catch {
      refused = .some(id)
      let retry = now.addingTimeInterval(30)
      return min(deadline ?? retry, retry)
    }
  }
}
