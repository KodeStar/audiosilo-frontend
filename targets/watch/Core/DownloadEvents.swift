import Foundation

/// Which book file a task downloads (its `taskDescription`).
struct DownloadTaskTag: Codable, Equatable {
  var book: String
  var path: String

  /// `book|path`: one file of one book.
  var key: String { "\(book)|\(path)" }
}

/// What a finished task brought.
enum DownloadEvent {
  /// The file, moved out of the system's temporary location to `staged`.
  case finished(DownloadTaskTag, staged: URL)
  /// The server refused (the status was not 200/206).
  case refused(DownloadTaskTag, APIError)
  /// No answer, or the transfer broke; `resumeData` resumes it.
  case failed(DownloadTaskTag, resumeData: Data?)
  /// Bytes came in: this share of the file is here (0...1). Only while the app runs: a suspended
  /// app hears of a file when it lands.
  case progress(DownloadTaskTag, fraction: Double)
}

/// Before the index reads, keep terminal events in delivery order. Progress is transient and
/// can arrive many times while locked. A staged file stays where the delegate put it.
struct DeferredDownloadEvents {
  private var events: [DownloadEvent] = []

  mutating func hold(_ event: DownloadEvent) {
    if case .progress = event { return }
    events.append(event)
  }

  /// Only the account and books actually recovered from disk can own a pre-unlock transfer.
  /// A newly queued book with the same path must fetch its own audio.
  mutating func take(ownedBy books: Set<String>) -> [DownloadEvent] {
    defer { events.removeAll() }
    return events.filter { event in
      switch event {
      case .finished(let tag, let staged):
        if books.contains(tag.book) { return true }
        try? FileManager.default.removeItem(at: staged)
        return false
      case .failed(let tag, _), .refused(let tag, _): return books.contains(tag.book)
      case .progress: return false
      }
    }
  }
}
