// Which `transferUserInfo`s WatchLink cancelled, by an id of their own: the system may report a
// transfer with another object than the one cancelled. Foundation only, so the host tests build it
// (watch-core/).
import Foundation

struct CancelledTransfers {
  /// In a `book`'s or `remove`'s dictionary, new for each transfer: a copy sent in a cancelled one's
  /// place has its own. A watch ignores it, as any field it does not know.
  private static let KEY = "transfer_id"

  private var ids: Set<String> = []

  /// `message` as one transfer carries it, under a new id.
  static func stamped(_ message: [String: Any]) -> [String: Any] {
    message.merging([KEY: UUID().uuidString]) { _, new in new }
  }

  /// This link cancels the transfer carrying `info`.
  mutating func note(_ info: [String: Any]) { ids.insert(Self.id(of: info)) }

  /// Whether a report on the transfer carrying `info` is on a cancelled one. Asked once per report:
  /// the system makes one for each transfer.
  mutating func take(_ info: [String: Any]) -> Bool { ids.remove(Self.id(of: info)) != nil }

  /// One queued by a build from before the ids goes by what it names and when it was sent.
  private static func id(of info: [String: Any]) -> String {
    if let id = info[KEY] as? String { return id }
    return ["type", "server_id", "user_id", "library_id", "path", "sent_at"]
      .map { info[$0].map { "\($0)" } ?? "" }.joined(separator: "|")
  }
}
