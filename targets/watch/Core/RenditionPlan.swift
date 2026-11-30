// Getting a book's watch rendition onto the watch (decision 6, Track W2's routes): `POST
// /libraries/{id}/renditions` prepares every file, `GET` polls (in the foreground) until each is
// `ready`, and only ready files go to the background download session
// (`/stream?path=<file>&rendition=watch&download=1`, Bearer auth, resumable). Pure: the
// DownloadManager asks what to do next.
import Foundation

enum RenditionPlan {
  /// Poll this soon when the server gave no Retry-After.
  static let DEFAULT_POLL: TimeInterval = 5
  /// Never poll more often than this, whatever the server says.
  static let MIN_POLL: TimeInterval = 2
  /// Free space a download must leave (decision 8).
  static let HEADROOM_BYTES: Int64 = 200 * 1_000_000
  /// About 22 MB per audio hour: the estimate for a file whose size is not known yet.
  static let BYTES_PER_SECOND: Double = 22_000_000 / 3600

  private static func originalExtension(_ path: String) -> String? {
    let ext = (path as NSString).pathExtension.lowercased()
    return ["m4b", "m4a", "mp4"].contains(ext) ? ext : nil
  }

  /// Only the files the phone checked, in the same play order and at the same sizes.
  /// A single chaptered file can take its size from the item when there is no files list.
  static func originalSizes(book: Book, files: [FileSpec], approved: String?,
                            sha256: (Data) -> String) -> [Int64]? {
    guard let approved, book.codec?.lowercased() == "aac", !files.isEmpty else { return nil }
    let single = book.isFolder == false && files.count == 1 && files[0].path == book.relPath
    var manifest = ""
    var sizes: [Int64] = []
    for f in files {
      let size = single && f.size == 0 ? book.size ?? 0 : f.size
      guard size > 0, originalExtension(f.path) != nil else { return nil }
      manifest += "\(f.path)\0\(size)\0"
      sizes.append(size)
    }
    return sha256(Data(manifest.utf8)) == approved ? sizes : nil
  }

  /// Always generate the basename locally. Old records retain their saved NNN.m4a names.
  static func localName(index: Int, path: String, original: Bool) -> String {
    let ext = original ? originalExtension(path) ?? "m4a" : "m4a"
    return String(format: "%03d", index) + "." + ext
  }

  /// The stream route's query for one file: the stored file for an original, else its watch
  /// rendition. Never a token: both send the Bearer header, which a background download task keeps
  /// on its resumes and which stays out of access logs and the task's persisted URL.
  static func streamQuery(path: String, original: Bool) -> [String: String] {
    var query = ["path": path, "download": "1"]
    if !original { query["rendition"] = "watch" }
    return query
  }

  /// What a renditions answer asks for.
  enum Action: Equatable {
    /// Every file is ready.
    case done
    /// Some are still being made: ask again after this long.
    case poll(after: TimeInterval)
    /// A file is `missing` (the server's queue may have been full): prepare again (POST).
    case prepareAgain(after: TimeInterval)
    /// A file can't be made now; tried again by the server after `retryAfter` when known.
    case failed(retryAfter: TimeInterval?)
  }

  struct Step: Equatable {
    /// The files ready to download now (in the answer's order).
    var ready: [RenditionFile]
    var action: Action
  }

  /// The step after a renditions answer. A failed file fails the book (its rendition was
  /// refused or the encode failed); the files already ready still download.
  static func step(_ answer: RenditionsAnswer) -> Step {
    let ready = answer.files.filter { $0.state == "ready" }
    let failed = answer.files.filter { $0.state == "failed" }
    if !failed.isEmpty {
      return Step(ready: ready, action: .failed(retryAfter: failed.compactMap(\.retryAfterSeconds).max()))
    }
    if answer.files.isEmpty || ready.count == answer.files.count { return Step(ready: ready, action: .done) }
    if answer.files.contains(where: { $0.state == "missing" }) {
      return Step(ready: ready, action: .prepareAgain(after: DEFAULT_POLL))
    }
    return Step(ready: ready, action: .poll(after: DEFAULT_POLL))
  }

  /// What a refused renditions request or download asks for.
  enum Refusal: Equatable {
    /// Still being made (503 `rendition_pending`) or a passing failure (503 `rendition_error`,
    /// 5xx): ask again after this long.
    case retry(after: TimeInterval)
    /// The file can't be encoded (422 `rendition_failed`).
    case failed(retryAfter: TimeInterval?)
    /// This server makes no renditions now (404 `rendition_unavailable`, 400 `bad_rendition`).
    case unavailable
    /// The sign-in is gone (the server's own 401): sign in again from the phone.
    case signedOut
    /// A sign-in proxy in front of the server turned the request away (its 401, fe#499): the
    /// sign-in stands; Try again once the proxy lets the watch through.
    case proxy
    /// The book or file is gone (404), or no access (403).
    case gone
  }

  /// Whether a renditions answer holds every file the book's timeline plays (`wanted`, by path).
  /// One that does not (none at all, or other files: the book changed on the server since its
  /// item was read) can never finish, so it is said rather than waited on for good.
  static func covers(_ answer: RenditionsAnswer, wanted: [String]) -> Bool {
    let have = Set(answer.files.map(\.path))
    return !wanted.isEmpty && wanted.allSatisfy(have.contains)
  }

  /// Whether a refused `/chapters` means the book has none to give. Not a passing failure or a
  /// lost sign-in: kept as "no chapters", those would stay in the book's timeline for good.
  static func meansNoChapters(_ e: APIError) -> Bool {
    switch refusal(e) {
    case .retry, .signedOut, .proxy: return false
    case .failed, .unavailable, .gone: return true
    }
  }

  /// Whether a transfer in flight may go on for a file the watch would now ask for with `wanted`:
  /// not with another token, and not at the account's first address (`AddressPicker.candidates`)
  /// when the watch's pick has left it: that address did not answer as this server here. The system
  /// would go on sending the token there from whatever network the watch is on, with no probe first
  /// (CROSS-REPO section 7).
  static func keepsTransfer(url: String?, authorization: String?, wantedURL: String?, wantedAuthorization: String?,
                            first: String?) -> Bool
  {
    guard authorization == wantedAuthorization else { return false }
    guard let first = first.flatMap(URLEndpoint.init), url.flatMap(URLEndpoint.init) == first else { return true }
    return wantedURL.flatMap(URLEndpoint.init) == first
  }

  /// Resume data replays its own request: only when it goes to the same URL with the same
  /// Bearer header (a token since replaced, or the other copy of the file, starts again).
  static func canResume(_ previous: URLRequest?, with request: URLRequest) -> Bool {
    guard let previous, previous.url == request.url else { return false }
    return previous.value(forHTTPHeaderField: "Authorization") == request.value(forHTTPHeaderField: "Authorization")
  }

  /// Whether a download refused so drops the copy's file list, so Try again reads the item afresh.
  /// An original copy never asks for a renditions answer, which is what tells a watch copy that
  /// the book changed (`covers`): a file gone from the server would be asked for again for good.
  static func forgetsFiles(after r: Refusal, original: Bool) -> Bool {
    original && r == .gone
  }

  /// What a book's row says after a refusal; nil for `retry`, which waits instead.
  static func message(_ r: Refusal) -> String? {
    switch r {
    case .retry: return nil
    case .failed: return "A file of this book can't be made for the watch."
    case .unavailable: return "This server can't make books for the watch now."
    case .signedOut: return "Signed out. Set up the watch again from your iPhone."
    case .proxy: return UnauthorizedOrigin.REFUSED
    case .gone: return "This book is no longer on the server."
    }
  }

  /// Whether a book that failed saying `message` waits only for a new token: a sign-in that replaces
  /// the account's token takes it up again (`DownloadManager.tokenReplaced`). The phone's `pair`
  /// for a receipt-aware watch goes by the application context, with no order against the `book`
  /// sent right after it, so after a password change the book can be tried first with the revoked
  /// token and refused 401.
  static func resumesWithNewToken(_ message: String?) -> Bool {
    message != nil && message == Self.message(.signedOut)
  }

  /// What went wrong in a book's run (DownloadManager `run`; a cancellation is the caller's).
  enum Trouble: Equatable {
    /// The server's own answer, not a success.
    case refused(Refusal)
    /// A success whose body the watch can't decode (another build's format, a proxy's page). The
    /// server answered, so this is no wait on the connection: asked again, it says the same
    /// (fe#320). The book fails with `UNREADABLE`, and Try again asks afresh.
    case unreadable
    /// No answer at all: the book waits on the connection.
    case noAnswer
  }

  /// A book's row when the server's answer could not be read.
  static let UNREADABLE = "Your server sent something this watch can't read."

  static func trouble(_ error: Error) -> Trouble {
    if let e = error as? APIError { return .refused(refusal(e)) }
    if error is DecodingError { return .unreadable }
    return .noAnswer
  }

  static func refusal(_ e: APIError) -> Refusal {
    let retry = max(MIN_POLL, e.retryAfter ?? DEFAULT_POLL)
    switch (e.status, e.code) {
    case (422, _): return .failed(retryAfter: e.retryAfter)
    case (401, _): return e.fromProxy ? .proxy : .signedOut
    case (_, "rendition_unavailable"), (_, "bad_rendition"): return .unavailable
    case (403, _), (404, _): return .gone
    case (500..., _), (429, _), (408, _): return .retry(after: retry)
    default: return .failed(retryAfter: nil)
    }
  }

  /// A download task's HTTP status as an outcome: a background task that got a 503 or 422
  /// still "finishes" (its body is the JSON error), so the status is checked, never assumed.
  static func downloadSucceeded(status: Int) -> Bool { status == 200 || status == 206 }

  /// The bytes a book's rendition needs: each file's `bytes` when known, else estimated from
  /// its audio duration (`durations` by path).
  static func neededBytes(_ files: [RenditionFile], durations: [String: Double]) -> Int64 {
    files.reduce(Int64(0)) { sum, f in
      if let b = f.bytes, b > 0 { return sum + b }
      let d = durations[f.path] ?? 0
      return sum + Int64((d > 0 ? d : 0) * BYTES_PER_SECOND)
    }
  }

  /// Whether `free` bytes hold `needed` plus the headroom.
  static func fits(needed: Int64, free: Int64) -> Bool {
    free >= needed + HEADROOM_BYTES
  }
}
