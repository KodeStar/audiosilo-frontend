// WatchLink's record of the `transferUserInfo`s that carry a row of the phone's list (a `book` or a
// `remove`): which ones it cancelled, and which the system could not deliver. A cancelled one goes
// by an id of its own, as the system may report a transfer with another object than the one
// cancelled. Foundation only, so the host tests build it (watch-core/).
import Foundation

struct RowTransfers {
  /// In a `book`'s or `remove`'s dictionary, new for each transfer: a copy sent in a cancelled one's
  /// place has its own. A watch ignores it, as any field it does not know.
  private static let KEY = "transfer_id"
  /// What names a row.
  private static let NAMES = ["type", "server_id", "user_id", "library_id", "path"]

  /// The rows the system could not deliver, this run: it answers once and forgets them, so they
  /// would read as delivered. They stay until sent again or the watch changes.
  private(set) var failed: [[String: Any]] = []
  private var cancelled: Set<String> = []

  /// What a `book` or `remove` names, nil for anything else.
  static func row(of message: [String: Any]) -> [String: Any]? {
    guard let type = message["type"] as? String, type == "book" || type == "remove" else { return nil }
    return message.filter { NAMES.contains($0.key) }
  }

  /// `message` as its transfer carries it, under a new id. It speaks for its row from here on.
  mutating func sending(_ message: [String: Any]) -> [String: Any] {
    if let row = Self.row(of: message) { clear(row) }
    return message.merging([Self.KEY: UUID().uuidString]) { _, new in new }
  }

  /// This link cancels the transfer carrying `info`, to send a copy behind a new `pair`. The system
  /// reports it with an error, which says nothing of that copy.
  mutating func cancelling(_ info: [String: Any]) { cancelled.insert(Self.id(of: info)) }

  /// The system's one report on the transfer carrying `info`, with the transfers still `outstanding`.
  /// A cancelled one's is no failure: its copy was delivered by now or is still on its way. One with a
  /// copy outstanding is none either (cancelled by the last run, whose ids are gone).
  mutating func finished(_ info: [String: Any], error: Bool, outstanding: [[String: Any]]) {
    let mine = cancelled.remove(Self.id(of: info)) != nil
    guard !mine, error, let row = Self.row(of: info),
      !outstanding.contains(where: { Self.row(of: $0).map { Self.same($0, row) } ?? false })
    else { return }
    clear(row)
    failed.append(row)
  }

  /// Another watch: what could not reach the last one says nothing of this one. The ids stay, as a
  /// late report may name one.
  mutating func watchChanged() { failed = [] }

  private mutating func clear(_ row: [String: Any]) { failed.removeAll { Self.same($0, row) } }

  private static func same(_ a: [String: Any], _ b: [String: Any]) -> Bool {
    (a as NSDictionary).isEqual(to: b)
  }

  /// One queued by a build from before the ids goes by what it names and when it was sent.
  private static func id(of info: [String: Any]) -> String {
    if let id = info[KEY] as? String { return id }
    return (NAMES + ["sent_at"]).map { info[$0].map { "\($0)" } ?? "" }.joined(separator: "|")
  }
}
