import Foundation

/// Which book file a task downloads (its `taskDescription`).
struct DownloadTaskTag: Codable, Hashable {
  var book: String
  var path: String

  /// The UUID of this copy. Absent on transfers started by older builds.
  var folder: String? = nil
}

/// What a finished task brought.
enum DownloadEvent {
  /// The file, moved out of the system's temporary location to `staged`.
  case finished(DownloadTaskTag, staged: URL)
  /// The server refused (the status was not 200/206), at `base` (nil when the request named none).
  case refused(DownloadTaskTag, APIError, authorization: String?, base: String? = nil)
  /// No answer, or the transfer broke; `resumeData` resumes it.
  case failed(DownloadTaskTag, resumeData: Data?, authorization: String?)
  /// Bytes came in: this share of the file is here (0...1). Only while the app runs: a suspended
  /// app hears of a file when it lands.
  case progress(DownloadTaskTag, fraction: Double)

  var tag: DownloadTaskTag {
    switch self {
    case .finished(let tag, _), .refused(let tag, _, _, _), .failed(let tag, _, _), .progress(let tag, _): return tag
    }
  }

  /// The `Authorization` header a refused or broken request sent; nil for the others.
  var authorization: String? {
    switch self {
    case .refused(_, _, let sent, _), .failed(_, _, let sent): return sent
    case .finished, .progress: return nil
    }
  }

  /// What a refusal is once its base was asked again who it is (`answered`, nil for no answer;
  /// `serverId` nil with no account read yet): a 401 that says nothing of this account
  /// (`UnauthorizedOrigin.stands`) is a broken transfer, tried again. Anything else is itself.
  func settled(answered: String?, serverId: String?) -> DownloadEvent {
    guard case .refused(let tag, let error, let sent, _) = self, error.status == 401 else { return self }
    if let serverId, UnauthorizedOrigin.stands(fromProxy: error.fromProxy, answered: answered, serverId: serverId) {
      return self
    }
    return .failed(tag, resumeData: nil, authorization: sent)
  }

  /// A failed request can change the book's state only under the token it used. A finished
  /// file belongs to its copy even if that account has since replaced its token.
  func applies(currentAuthorization: @autoclosure () -> String?) -> Bool {
    switch self {
    case .refused, .failed:
      guard let sent = authorization else { return false }
      return sent == currentAuthorization()
    case .finished, .progress: return true
    }
  }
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
      case .failed(let tag, _, _), .refused(let tag, _, _, _): return books.contains(tag.book)
      case .progress: return false
      }
    }
  }
}
