import Foundation

/// Which book file a task downloads (its `taskDescription`).
struct DownloadTaskTag: Codable, Hashable {
  var book: String
  var path: String

  /// The UUID of this copy. Absent on transfers started by older builds.
  var folder: String? = nil
}

/// What the pick tells the system's downloads (fe#568). Only evidence takes a transfer back: its
/// address answered the tokenless check as another server or as none (a page, a refusal, a redirect
/// elsewhere), or is no longer one of the account's (`AddressPick.forget`). No answer, a 5xx, or an
/// address the pick never asked (home in a background pick, fe#216) ends the live proof for new
/// requests and leaves transfers with the system; a cancelled ask changes nothing.
enum DownloadAddressCheck {
  /// This address is another server's now, or none of the account's: its transfers go.
  case disproved(String)
  /// A pick landed: what was taken back may be handed over again once an address is proven.
  case picked

  func takesBack(_ base: String?) -> Bool {
    guard case .disproved(let address) = self else { return false }
    guard let base else { return true }
    return AddressPicker.trimSlashes(base) == address
  }
}

/// Files whose system task was taken back on evidence (`DownloadAddressCheck`) stay in their
/// existing book record, the book waiting for a fresh proof.
struct DownloadRequeue {
  private var books: Set<String> = []

  mutating func withdraw(_ task: URLSessionTask, tag: DownloadTaskTag) -> Bool {
    guard task.taskDescription != nil else { return false }
    task.retire()
    books.insert(tag.book)
    return true
  }

  func waiting(_ book: String) -> Bool { books.contains(book) }

  /// The book left the watch: the same book queued again starts at once.
  mutating func drop(_ book: String) { books.remove(book) }

  /// The books to hand over again, once an address is proven.
  mutating func ready() -> Set<String> {
    defer { books.removeAll() }
    return books
  }
}

extension URLSessionTask {
  /// Cancel with no event: the delegate drops callbacks already on their way for a task with no
  /// description (read as removed by hand), even after a replacement starts.
  func retire() {
    taskDescription = nil
    cancel()
  }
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

  /// Refusals asked about before they change a book: a 401 could sign out, any other 4xx fail it or
  /// drop its files (`RenditionPlan.refusal`), and each may come from another box at a stale address
  /// (fe#560, fe#568). A 408 or 429, like a 5xx, is only tried again: nothing to ask.
  static func asks(_ status: Int) -> Bool {
    (400..<500).contains(status) && status != 408 && status != 429
  }

  /// What a refusal is once its base was asked again who it is (`answered`, nil for no answer;
  /// `serverId` nil with no account read yet): one `asks` that says nothing of this account
  /// (`UnauthorizedOrigin.stands`) is a broken transfer, tried again. Anything else is itself.
  func settled(answered: String?, serverId: String?) -> DownloadEvent {
    guard case .refused(let tag, let error, let sent, _) = self, Self.asks(error.status) else { return self }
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
  private var events: [(DownloadEvent, URLSessionTask?)] = []

  mutating func hold(_ event: DownloadEvent, from task: URLSessionTask? = nil) {
    if case .progress = event { return }
    events.append((event, task))
  }

  /// Only the account and books actually recovered from disk can own a pre-unlock transfer.
  /// A newly queued book with the same path must fetch its own audio.
  mutating func take(ownedBy books: Set<String>) -> [(DownloadEvent, URLSessionTask?)] {
    defer { events.removeAll() }
    return events.filter { event, _ in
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
