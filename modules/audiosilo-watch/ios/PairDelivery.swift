// Shared by the two WatchConnectivity endpoints and the host tests.
import Foundation

enum PairDelivery {
  /// An older watch takes the ordinary message. A receipt-aware watch takes the retained
  /// context, including after a restart between delivery and the server's answer.
  static func transfer(_ pair: [String: Any], contextSent: Bool, state: [String: Any]?) -> [String: Any]? {
    guard contextSent else { return pair }
    if state?["v"] as? Int == 1, state?["type"] as? String == "watch-state", state?["received_pair_id"] is String {
      return nil
    }
    return pair.merging(["pair_in_context": true]) { _, new in new }
  }

  static func takesTransfer(_ message: [String: Any]) -> Bool {
    message["type"] as? String != "pair" || message["pair_in_context"] as? Bool != true
  }

  /// A receipt from a different attempt must never clear the current context.
  static func deadline(pair: [String: Any], state: [String: Any]?, allowed: Set<String>?, now: Date) -> Date? {
    guard let id = pair["pair_id"] as? String, !id.isEmpty, allowed?.contains(id) != false,
          let text = pair["expires_at"] as? String else { return nil }
    if state?["v"] as? Int == 1, state?["type"] as? String == "watch-state",
       state?["received_pair_id"] as? String == id { return nil }
    let iso = ISO8601DateFormatter()
    iso.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    guard let until = iso.date(from: text) ?? ISO8601DateFormatter().date(from: text), until > now else { return nil }
    return until
  }
}
