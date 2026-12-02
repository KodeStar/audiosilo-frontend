// The background URLSession that downloads audio files (decision 6): the system carries
// on while the app is suspended and wakes it when they finish (`backgroundTask(.urlSession)`,
// W0 check 2: 300 MB in about 8 minutes standalone). Auth is a header (Bearer, never
// `?token=`), for an original file and a watch rendition alike. A transfer that fails with resume
// data is resumed from it (the system sends the
// Range / If-Range for the bytes it has) while the address and token are still the same; else it
// starts again. A task that got a 503 or 422 still "finishes", with
// the JSON error as its file, so the status is checked in `didFinishDownloadingTo`.
//
// watchOS can start or retry a task while the app sleeps, token and all, on whatever network it
// finds. DownloadManager takes a transfer back, its book queued for a fresh proof, only on evidence
// against its address (`DownloadAddressCheck`, fe#568); no answer, a 5xx or home left unasked by a
// background pick leaves it going. Accepted (fe#216, owner decision): cancelling home transfers on
// going to the background would lose the downloads of a server only reachable at home.
//
// One delegate for the app's one background session; the DownloadManager sets `handler`.
import Foundation

final class BackgroundDownloads: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
  static let shared = BackgroundDownloads()
  static let identifier = BackgroundSession.identifier(".downloads")

  /// Told of every event, on the main queue.
  var handler: ((DownloadEvent, URLSessionTask) -> Void)?
  private let backgroundWake = BackgroundWake()
  /// The share last told per task (by `taskIdentifier`), so a file's progress is told in steps of
  /// `PROGRESS_STEP`, not per chunk. Guarded by `lock`.
  private var told: [Int: Double] = [:]
  private let lock = NSLock()
  private static let PROGRESS_STEP = 0.01

  private lazy var session: URLSession = URLSession(configuration: BackgroundSession.configuration(Self.identifier), delegate: self,
                                        delegateQueue: nil)

  /// Reconnect to the session at launch, so a previous launch's events arrive.
  func attach() { _ = session }

  /// Start (or resume) one file's download. `resumed` is false when it begins at byte zero: no resume
  /// data, or data that would send another request (`resumed(_:sending:)`).
  func start(_ request: URLRequest, tag: DownloadTaskTag, expectedBytes: Int64?, resumeData: Data?)
    -> (task: URLSessionDownloadTask, resumed: Bool)
  {
    let resumedTask = resumeData.flatMap { resumed($0, sending: request) }
    let task = resumedTask ?? session.downloadTask(with: request)
    task.taskDescription = BackgroundSync.describe(tag)
    if let b = expectedBytes, b > 0 { task.countOfBytesClientExpectsToReceive = b }
    task.resume()
    return (task, resumedTask != nil)
  }

  /// A task from resume data only when it sends what `request` does. Resume data replays its
  /// own request: a transfer begun at the home address would go on there from another network
  /// (CROSS-REPO section 7: the token only to a home address proved on this one), or with a
  /// token since replaced. Else it is cancelled untagged (the delegate ignores it).
  private func resumed(_ data: Data, sending request: URLRequest) -> URLSessionDownloadTask? {
    let task = session.downloadTask(withResumeData: data)
    if RenditionPlan.canResume(task.originalRequest, with: request) {
      return task
    }
    task.cancel()
    return nil
  }

  /// Every tagged live task, including any duplicate for the same file left by a previous launch.
  func inFlight() async -> [(DownloadTaskTag, URLSessionTask)] {
    var going: [(DownloadTaskTag, URLSessionTask)] = []
    for task in await session.allTasks where task.state == .running || task.state == .suspended {
      if let tag = Self.tag(task) { going.append((tag, task)) }
    }
    return going
  }

  /// Cancel every task of a book.
  func cancel(book: String, folder: String?) {
    session.getAllTasks { tasks in
      for task in tasks {
        if let tag = Self.tag(task), tag.book == book, tag.folder == folder { task.cancel() }
      }
    }
  }

  /// Cancel every task: the account left, and each is its own (also one of a book no record names
  /// while the download index is unread).
  func cancelAll() {
    session.getAllTasks { tasks in tasks.forEach { $0.cancel() } }
  }

  /// Cancel every transfer that does not send `authorization`: the files they were for. The token
  /// was replaced and the one they carry ends on the server next, so a request the system makes
  /// for one later (not begun yet, or tried again after a broken connection) would be refused 401.
  /// Retired, so it brings no event: not even a progress step already on its way, which would count
  /// its bytes again after the manager cleared them (`DownloadManager.restart`).
  func cancel(notSending authorization: String?) async -> [DownloadTaskTag] {
    var cancelled: [DownloadTaskTag] = []
    for task in await session.allTasks
    where Self.authorization(of: task) != authorization {
      if let tag = Self.tag(task) { cancelled.append(tag) }
      task.retire()
    }
    return cancelled
  }

  /// A background wake for this session: resolves once the system's events are delivered.
  func wake() async {
    attach()
    await backgroundWake.wait()
  }

  private static func tag(_ task: URLSessionTask) -> DownloadTaskTag? {
    BackgroundSync.tag(task.taskDescription, as: DownloadTaskTag.self)
  }

  static func authorization(of task: URLSessionTask) -> String? {
    task.originalRequest?.value(forHTTPHeaderField: "Authorization") ?? task.currentRequest?.value(forHTTPHeaderField: "Authorization")
  }

  private func emit(_ e: DownloadEvent, from task: URLSessionTask) {
    DispatchQueue.main.async { self.handler?(e, task) }
  }

  // MARK: - URLSessionDownloadDelegate

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
    guard let tag = Self.tag(downloadTask) else { return }
    let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? -1
    guard RenditionPlan.downloadSucceeded(status: status) else {
      let http = downloadTask.response as? HTTPURLResponse
      // Whose a 401 is goes by the server's last `/server` answer kept on the watch (fe#499).
      let error = APIError.downloadRefused(
        status: status, body: try? Data(contentsOf: location),
        retryAfterHeader: http?.value(forHTTPHeaderField: "Retry-After"),
        markHeader: http?.value(forHTTPHeaderField: UnauthorizedOrigin.HEADER),
        marksUnauthorized: status == 401 ? ServerCache.load()?.marksUnauthorized : nil)
      emit(.refused(tag, error, authorization: Self.authorization(of: downloadTask),
                    base: APIClient.base(of: downloadTask.originalRequest?.url)), from: downloadTask)
      return
    }
    // The system deletes `location` when this returns: move it now.
    try? FileManager.default.createDirectory(at: Files.staging, withIntermediateDirectories: true)
    let staged = Files.staging.appendingPathComponent(UUID().uuidString)
    do {
      try FileManager.default.moveItem(at: location, to: staged)
      emit(.finished(tag, staged: staged), from: downloadTask)
    } catch {
      emit(.failed(tag, resumeData: nil, authorization: Self.authorization(of: downloadTask)), from: downloadTask)
    }
  }

  func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData bytesWritten: Int64,
                  totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64)
  {
    guard let tag = Self.tag(downloadTask) else { return }
    // A refusal's body (the JSON of a 503 or 422) is no part of the file.
    if let status = (downloadTask.response as? HTTPURLResponse)?.statusCode, !RenditionPlan.downloadSucceeded(status: status) {
      return
    }
    let expected = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : downloadTask.countOfBytesClientExpectsToReceive
    let fraction = DownloadProgress.fraction(received: totalBytesWritten, expected: expected)
    let due = lock.withLock {
      guard fraction - (told[downloadTask.taskIdentifier] ?? -1) >= Self.PROGRESS_STEP else { return false }
      told[downloadTask.taskIdentifier] = fraction
      return true
    }
    if due { emit(.progress(tag, fraction: fraction), from: downloadTask) }
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.withLock { told[task.taskIdentifier] = nil }
    guard let error, let tag = Self.tag(task) else { return }
    if (error as? URLError)?.code == .cancelled, (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] == nil {
      return  // removed by hand
    }
    emit(.failed(tag, resumeData: (error as NSError).userInfo[NSURLSessionDownloadTaskResumeData] as? Data,
                 authorization: Self.authorization(of: task)), from: task)
  }

  func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    backgroundWake.finished()
  }
}
