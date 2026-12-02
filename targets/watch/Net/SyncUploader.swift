// Sending the outbox (Sync v2). In the foreground `Outbox.flush` posts through `APIClient`
// (the same request as the background upload). In the background (decision 10) one snapshot of the outbox, built with
// `clock_offset` instead of `sent_at`, goes to a background URLSession upload: the system sends
// it when a network appears, without the app open, and its answer arrives on a later wake,
// where it is applied like a foreground one (`Outbox.applyBackground`). Replays are safe: the
// event ids are the idempotency keys. One upload at a time: a newer snapshot cancels the older.
import Foundation

/// A finished background upload, for the main actor.
struct SyncUploadAnswer {
  var tag: SyncUploadTag
  var outcome: BackgroundSync.Outcome
  /// An answer that is not the batch's, and the address it was sent to: what it says of that address
  /// (`AppModel.recheck`). `unauthorized`: its 401 (none by a redirect elsewhere, which is not its own).
  var refused: (base: String, unauthorized: APIError?)?
}

final class SyncUploader: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  static let shared = SyncUploader()
  static let identifier = BackgroundSession.identifier(".sync")

  /// Told of every finished upload, on the main queue (answers that came before it was set wait).
  var handler: ((SyncUploadAnswer) -> Void)? {
    didSet { deliverWaiting() }
  }

  private let lock = NSLock()
  private var bodies: [Int: Data] = [:]
  private var waiting: [SyncUploadAnswer] = []
  /// The newest snapshot (its body file is `sync-upload-<number>.json`).
  private let turn = UploadTurn()
  private let backgroundWake = BackgroundWake()

  private lazy var session: URLSession = URLSession(configuration: BackgroundSession.configuration(Self.identifier), delegate: self,
                                        delegateQueue: nil)

  /// Reconnect at launch, so an upload a previous launch started reports here.
  func attach() { _ = session }

  /// Hand `body` to the system for `api`'s server, replacing any upload not yet answered.
  func enqueue(_ body: SyncRequest, api: APIClient, accountId: String) {
    guard let tagText = BackgroundSync.describe(SyncUploadTag(accountId: accountId, events: body.events)),
      var request = try? api.listeningSyncRequest(body), let data = request.httpBody
    else { return }
    request.httpBody = nil
    // A background upload goes from a file; each snapshot has its own (the system copies it),
    // numbered in order, so a callback can tell it was overtaken and never deletes a newer body.
    let number = turn.next()
    let file = Self.body(number)
    guard (try? data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])) != nil else {
      return
    }
    turn.begin(number, to: api.base)
    session.getAllTasks { tasks in
      // A newer snapshot came meanwhile (its own callback does the work), or this one was taken back.
      let taken = self.turn.take(number) {
        for t in tasks { t.cancel() }
        // A missing body raises (NSInvalidArgumentException) on a background session.
        guard FileManager.default.fileExists(atPath: file.path) else { return }
        // watchOS may start or retry this upload later. It follows redirects itself and can
        // forward the listening body on a 307 or 308. This background delivery is accepted (fe#568).
        let task = self.session.uploadTask(with: request, fromFile: file)
        task.taskDescription = tagText
        task.countOfBytesClientExpectsToSend = Int64(data.count)
        task.countOfBytesClientExpectsToReceive = 64 * 1024
        task.resume()
      }
      if taken {
        Self.removeBodies(before: number)
      } else {
        try? FileManager.default.removeItem(at: file)
      }
    }
  }

  /// Take back any upload (signed out or in again: its token is not this sign-in's).
  func cancelAll() {
    turn.end()
    session.getAllTasks { tasks in tasks.forEach { $0.cancel() } }
    Self.removeBodies(before: .max)
  }

  /// Take back an upload handed over to `base`, its address no longer (the outbox keeps the events).
  func cancel(to base: String) {
    guard let at = URLEndpoint(base) else { return }
    turn.end(to: at)
    session.getAllTasks { tasks in
      for t in tasks where URLEndpoint(t.originalRequest?.url) == at { t.cancel() }
    }
  }

  /// A background wake for this session: resolves once the system's events are delivered.
  func wake() async {
    attach()
    await backgroundWake.wait()
  }

  private static func body(_ number: UInt64) -> URL {
    Files.root.appendingPathComponent("sync-upload-\(number).json")
  }

  /// Deletes the bodies older than `number` (and any not named by a number).
  private static func removeBodies(before number: UInt64) {
    let fm = FileManager.default
    let names = (try? fm.contentsOfDirectory(atPath: Files.root.path)) ?? []
    for n in names where n.hasPrefix("sync-upload-") && n.hasSuffix(".json") {
      let own = UInt64(n.dropFirst("sync-upload-".count).dropLast(".json".count))
      if (own ?? 0) < number { try? fm.removeItem(at: Files.root.appendingPathComponent(n)) }
    }
  }

  private func deliverWaiting() {
    DispatchQueue.main.async {
      guard let handler = self.handler else { return }
      self.lock.lock()
      let ready = self.waiting
      self.waiting = []
      self.lock.unlock()
      ready.forEach(handler)
    }
  }

  // MARK: - URLSessionDataDelegate

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    lock.lock()
    bodies[dataTask.taskIdentifier, default: Data()].append(data)
    lock.unlock()
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    lock.lock()
    let body = bodies.removeValue(forKey: task.taskIdentifier)
    lock.unlock()
    if (error as? URLError)?.code == .cancelled { return }
    guard let tag = BackgroundSync.tag(task.taskDescription, as: SyncUploadTag.self) else { return }
    let status = error == nil ? (task.response as? HTTPURLResponse)?.statusCode : nil
    // The system follows a background session's redirects without asking, a 307 or 308 with the body
    // (never the token): what another address answered is not the server's answer to the batch.
    let sent = task.originalRequest
    let itself = AddressPicker.followsRedirect(
      method: sent?.httpMethod, asked: sent?.url?.absoluteString,
      nextMethod: task.currentRequest?.httpMethod ?? sent?.httpMethod, next: task.response?.url?.absoluteString)
    var answer = SyncUploadAnswer(tag: tag, outcome: BackgroundSync.outcome(status: status, body: body, itself: itself))
    if let status, answer.outcome == .keep, let base = APIClient.base(of: task.originalRequest?.url) {
      let mark = (task.response as? HTTPURLResponse)?.value(forHTTPHeaderField: UnauthorizedOrigin.HEADER)
      let unauthorized = status != 401 || !itself ? nil : APIError(
        status: status, body: body, retryAfterHeader: nil, markHeader: mark,
        marksUnauthorized: ServerCache.load()?.marksUnauthorized)
      answer.refused = (base, unauthorized)
    }
    lock.lock()
    waiting.append(answer)
    lock.unlock()
    deliverWaiting()
  }

  func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    // The answers reach the main actor first (both go through the main queue).
    backgroundWake.finished()
  }
}
