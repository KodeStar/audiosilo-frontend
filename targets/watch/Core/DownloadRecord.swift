import Foundation

struct DownloadedFile: Codable, Equatable {
  /// The original file's rel path (the rendition's `path`).
  var path: String
  /// Its file name in the book's folder.
  var local: String
  var bytes: Int64?
  var done: Bool
  /// Its audio seconds (the timeline's), weighing it in the book's percent; nil on a record
  /// written before 2.7.0, where every file weighs the same.
  var duration: Double? = nil
  /// Stored bytes approved on the phone, including before hand-off and after a retry.
  var originalBytes: Int64? = nil
}

struct DownloadRecord: Codable, Equatable, Identifiable {
  var ref: BookRef
  var title: String
  var author: String?
  /// The book's folder under downloads/.
  var folder: String
  var state: WatchStateBook.State
  /// In play order (the timeline's), filled once the item is read.
  var files: [DownloadedFile] = []
  /// Why it failed, or what it waits for.
  var message: String?
  /// When this copy was last asked for: the phone's `asked_at` for a book it sent (a `remove` asked
  /// before it leaves it alone, `RemoveMessage.covers`), else the watch's clock. `watch-state`'s
  /// `added_at`.
  var addedAt: Date
  /// The furthest percent reached by the current transfers (0...99), kept across launches.
  /// Nil until it downloads, and on a record written before 2.7.0.
  var reached: Int? = nil
  var originalFilesSha256: String? = nil

  /// The folder that tags this copy's background tasks: `folder` on a record made from 2.7.0, nil
  /// on one written before, so it reattaches to its untagged transfers.
  var taskFolder: String? = nil
  func tag(for path: String) -> DownloadTaskTag { DownloadTaskTag(book: id, path: path, folder: taskFolder) }

  /// A cancelled file starts at byte zero. The next percent counts the files and partial transfers kept.
  mutating func withdrewFile(_ path: String, fractions: inout [String: Double]) {
    fractions[path] = nil
    reached = nil
  }

  func percent(fractions: [String: Double]) -> Int? {
    guard state == .downloading, !files.isEmpty else { return nil }
    let now = DownloadProgress.percent(files.map { file in
      DownloadProgress.File(duration: file.duration ?? 0, done: file.done, fraction: fractions[file.path] ?? 0)
    })
    return DownloadProgress.shown(now, reached: reached)
  }

  /// Read the item again on the next run, under a new task tag: an event of a transfer begun
  /// before (still finishing as it is cancelled) is no longer this copy's.
  mutating func forgetFiles() {
    files = []
    taskFolder = UUID().uuidString
    reached = nil
  }

  /// A manual retry takes the quality requested now. Try again on the watch and a phone
  /// Send again without an approval both request the watch copy.
  func retried(at date: Date, originalFilesSha256 approval: String?) -> Self {
    var copy = self
    if approval != originalFilesSha256 {
      copy.forgetFiles()
      copy.originalFilesSha256 = approval
    }
    copy.state = .queued
    copy.message = nil
    copy.addedAt = date
    return copy
  }

  /// The phone's approved original files, not the watch rendition.
  var isOriginal: Bool { originalFilesSha256 != nil }
  var preparesOnWake: Bool { state == .queued && !isOriginal }

  /// Originals are ready to transfer once the fresh timeline matches the phone's selection.
  var originalDownloads: [RenditionFile]? {
    guard isOriginal, !files.isEmpty else { return nil }
    return files.map { RenditionFile(path: $0.path, state: "ready", bytes: $0.originalBytes) }
  }

  var id: String { ref.key }
  var doneCount: Int { files.filter(\.done).count }
  /// The bytes on the watch (each file's size, set when it lands).
  var bytes: Int64 { files.compactMap(\.bytes).reduce(0, +) }
  /// Neither ready nor failed: a run has work to do (a failed one waits for Try again).
  var wantsWork: Bool { state != .ready && state != .failed }

  /// The server answered or a file landed: a wait the message named is over when `sign` ends it
  /// (`DownloadWait.ends`; a failure stays).
  mutating func endWait(_ sign: DownloadWait.Sign) {
    if let wait = DownloadWait(message: message), wait.ends(by: sign) { message = nil }
  }

  /// Every file has landed: the book is ready.
  mutating func readyIfDone() {
    guard !files.isEmpty, files.allSatisfy(\.done) else { return }
    state = .ready
    message = nil
    reached = nil
  }
}
