// Continue listening's rule, from the phone's `isInProgress` (progress-view.ts) and Home's
// order (home-model.ts): the books started and not finished, newest `updated_at` first.
import Foundation

enum ContinueOrder {
  static let cantReach = "Can't reach your server."

  /// The problem left once an address proves the server again: only the connection's own goes, and
  /// only over rows to show. An empty list keeps it until it is read again: a list never read is not
  /// said to hold nothing (Wear's `ContinueOrder.problemAfterProof`).
  static func problemAfterProof(_ problem: String, rows: Int) -> String {
    problem == cantReach && rows > 0 ? "" : problem
  }

  /// Home owns the wait. Check again after sleeping so leaving Home, switching accounts
  /// or a successful manual refresh ends it before any client is obtained.
  @MainActor
  static func retry(while needed: () -> Bool,
                    sleep: (Duration) async throws -> Void = { try await Task.sleep(for: $0) },
                    read: () async -> Void) async {
    var seconds = 10
    while needed() && !Task.isCancelled {
      do { try await sleep(.seconds(seconds)) } catch { return }
      guard needed(), !Task.isCancelled else { return }
      await read()
      seconds = min(seconds * 2, 60)
    }
  }

  /// The note above Continue listening's rows, nil with rows to show. An empty list says it is
  /// loading before a failed refresh's problem, as a refresh is already under way.
  static func status(total: Int, visible: Int, loading: Bool, problem: String) -> String? {
    if total == 0 && loading { return "Loading" }
    if !problem.isEmpty { return problem }
    if visible > 0 { return nil }
    if total > 0 { return "Your books in progress are listed under On the way." }
    return "Nothing in progress"
  }

  static func inProgress(_ all: [ProgressRow], limit: Int) -> [ProgressRow] {
    let started = all.filter { !$0.finished && $0.position > 0 }
    let timed = started.map { (row: $0, time: ISOTime.parse($0.updatedAt)?.timeIntervalSince1970 ?? 0) }
    return timed.sorted { $0.time > $1.time }.prefix(limit).map(\.row)
  }
}

/// A fresh `/item` read's title and author for a copy the watch keeps (the item cache, a
/// download's record), after a server retag (fe#217): the server's word, but a blank title keeps
/// the one shown. Nil when neither changed, so an unchanged read writes nothing.
enum TitleRefresh {
  static func of(title: String, author: String?, fresh: Book) -> (title: String, author: String?)? {
    let named = fresh.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? title : fresh.title
    guard named != title || fresh.author != author else { return nil }
    return (named, fresh.author)
  }
}

/// Continue listening adds display metadata to the server's place. Keeping the place whole
/// also preserves its version, speed and device for a first play offline.
struct ContinueRow: Codable, Equatable, Identifiable {
  var progress: ProgressRow
  var title: String
  var author: String?
  var metadataReadAt: Date?

  var ref: BookRef { progress.ref }
  var id: String { ref.key }
  var fraction: Double { progress.duration > 0 ? min(1, max(0, progress.position / progress.duration)) : 0 }

  /// A wrist raise can use today's metadata. Refresh always asks for the title again.
  func needsMetadata(at now: Date) -> Bool {
    guard let metadataReadAt else { return true }
    let age = now.timeIntervalSince(metadataReadAt)
    return age < 0 || age >= 24 * 60 * 60
  }

  /// `shown`: the title the watch shows for the book now (the row before, else its item cache),
  /// kept when the read's title is blank, as Wear's ContinueRows.build does (fe#540). Asked only
  /// then, so a named read never looks it up.
  init(progress: ProgressRow, book: Book?, readAt: Date?, shown: @autoclosure () -> String? = nil) {
    self.progress = progress
    if progress.duration <= 0 { self.progress.duration = book?.duration ?? 0 }
    // A blank title reads as none: the one shown, else the folder name, never an empty row.
    func named(_ t: String?) -> String? { t?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? t : nil }
    title = named(book?.title) ?? named(shown()) ?? (progress.path as NSString).lastPathComponent
    author = book?.author
    metadataReadAt = readAt
  }

  mutating func updateProgress(_ latest: ProgressRow) {
    let duration = progress.duration
    progress = latest
    if latest.duration <= 0 { progress.duration = duration }
  }

  /// Older continue.json files stored the progress fields beside the title.
  init(from decoder: Decoder) throws {
    let values = try decoder.container(keyedBy: CodingKeys.self)
    title = try values.decode(String.self, forKey: .title)
    author = try values.decodeIfPresent(String.self, forKey: .author)
    metadataReadAt = try values.decodeIfPresent(Date.self, forKey: .metadataReadAt)
    if values.contains(.progress) {
      progress = try values.decode(ProgressRow.self, forKey: .progress)
    } else {
      enum Legacy: CodingKey { case ref, position, duration, updatedAt, playbackSpeed, version, deviceId }
      let old = try decoder.container(keyedBy: Legacy.self)
      let ref = try old.decode(BookRef.self, forKey: .ref)
      progress = try ProgressRow(libraryId: ref.libraryId, path: ref.path,
        position: old.decode(Double.self, forKey: .position), duration: old.decode(Double.self, forKey: .duration),
        finished: false, playbackSpeed: old.decodeIfPresent(Double.self, forKey: .playbackSpeed),
        version: old.decodeIfPresent(Int.self, forKey: .version) ?? 0, deviceId: old.decodeIfPresent(String.self, forKey: .deviceId),
        updatedAt: old.decode(String.self, forKey: .updatedAt))
    }
  }
}
