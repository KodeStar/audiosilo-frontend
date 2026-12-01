// The background upload of the outbox (decision 10): when the app goes to the background (or a
// span closes there) with events unsent, a snapshot body carrying `clock_offset` is handed to a
// background URLSession, which sends it when a network appears, without the app open. Its
// answer arrives on a later wake and is applied like a foreground one (`Outbox.applyBackground`);
// replays are safe, the event ids are the idempotency keys.
import Foundation

/// What an upload task carries in its `taskDescription`: whose events and which.
struct SyncUploadTag: Codable, Equatable, Sendable {
  /// `server_id.user_id`: an answer for an account since replaced is not applied.
  var accountId: String
  var ids: [String]
  /// An upload made before its tag recorded this has no known Stay to re-offer.
  var sentStay: Bool?

  init(accountId: String, events: [ListeningEvent]) {
    self.accountId = accountId
    ids = events.map(\.id)
    sentStay = events.contains { event in
      if case .listen(let span) = event { return span.start == .stay }
      return false
    }
  }
}

enum BackgroundSync {
  enum Outcome: Equatable {
    /// The server answered for the batch: apply it.
    case answered(SyncResponse)
    /// No usable answer (offline, a refusal, a body that does not parse): the events wait for
    /// the foreground flush, which handles 413/400 by its own rules.
    case keep
  }

  /// What a finished upload means: `status` nil when no answer came. Not `itself`: the system followed a
  /// redirect `AddressPicker.followsRedirect` would not have, so the answer is another address's, or one
  /// to a request without the batch.
  static func outcome(status: Int?, body: Data?, itself: Bool) -> Outcome {
    guard itself, let status, (200..<300).contains(status), let body,
      let answer = try? Wire.decoder.decode(SyncResponse.self, from: body)
    else { return .keep }
    return .answered(answer)
  }

  /// Whether an address still passes for the account's server after it gave the upload an answer that
  /// is not the batch's (`unauthorized`: its 401), given who answers there now, asked with no token
  /// ("": something that is no server's). No answer says nothing, but to a 401 that reads as a
  /// server's (`UnauthorizedOrigin.stands`).
  static func addressStands(answered: String?, unauthorized: APIError?, serverId: String) -> Bool {
    if let answered { return answered == serverId }
    guard let unauthorized else { return true }
    return UnauthorizedOrigin.stands(fromProxy: unauthorized.fromProxy, answered: nil, serverId: serverId)
  }

  /// A task's tag as its `taskDescription` (JSON), and back (the upload's and the downloads').
  static func describe<T: Encodable>(_ tag: T) -> String? {
    (try? JSONEncoder().encode(tag)).flatMap { String(data: $0, encoding: .utf8) }
  }

  static func tag<T: Decodable>(_ description: String?, as: T.Type = T.self) -> T? {
    guard let d = description?.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(T.self, from: d)
  }

  /// Whether an upload's answer belongs to the account signed in now.
  static func applies(_ tag: SyncUploadTag, accountId: String?) -> Bool {
    tag.accountId == accountId && !tag.ids.isEmpty
  }
}

/// Whose turn the upload is: one snapshot at a time. A hand-over first waits for the session to list
/// its tasks, so a newer snapshot, a sign-out or its address's disproof meanwhile ends its turn.
final class UploadTurn: @unchecked Sendable {
  private let lock = NSLock()
  /// The newest snapshot's number. It only grows, taken back or not and whatever the clock does: an older
  /// one's callback deletes the bodies numbered before its own.
  private var newest: UInt64 = 0
  /// Whose turn it is, and where it goes; nil once it is taken back.
  private var turn: (number: UInt64, base: URLEndpoint?)?

  /// The next snapshot's number.
  func next() -> UInt64 {
    lock.withLock { max(UInt64(Date().timeIntervalSince1970 * 1_000_000), newest + 1) }
  }

  func begin(_ number: UInt64, to base: String) {
    lock.withLock {
      newest = number
      turn = (number, URLEndpoint(base))
    }
  }

  /// Runs `handOver` when it is still `number`'s turn (its answer: whether it is). Ended before it, none
  /// goes; ended after it, its task is there to be cancelled.
  func take(_ number: UInt64, _ handOver: () -> Void) -> Bool {
    lock.withLock {
      guard turn?.number == number else { return false }
      handOver()
      return true
    }
  }

  /// No snapshot's turn any more, wherever it goes.
  func end() {
    lock.withLock { turn = nil }
  }

  /// The same, only when it goes to `base`.
  func end(to base: URLEndpoint) {
    lock.withLock { if turn?.base == base { turn = nil } }
  }
}

/// Start the server's encode once per queued copy during a phone wake. Metadata, polling and
/// transfers can carry on in the foreground. Expiration cancels any request still in flight.
enum PhoneBookWake {
  /// A 202 can contain only missing files if the encode queue is full.
  static func state(after answer: RenditionsAnswer) -> WatchStateBook.State {
    if case .failed = RenditionPlan.step(answer).action { return .failed }
    return answer.files.contains { $0.state == "pending" || $0.state == "ready" } ? .preparing : .queued
  }

  /// `work`'s answer; nil once `deadline` has passed (it is cancelled then).
  @MainActor
  static func within<T: Sendable>(_ deadline: ContinuousClock.Instant,
                                  _ work: @escaping @MainActor () async -> T?) async -> T? {
    await withTaskGroup(of: T?.self) { group in
      group.addTask { await work() }
      group.addTask {
        try? await Task.sleep(until: deadline, clock: .continuous)
        return nil
      }
      let first = await group.next() ?? nil
      group.cancelAll()
      return first
    }
  }

  @MainActor
  static func prepare<Copy: Sendable>(_ copies: [Copy], until deadline: ContinuousClock.Instant,
                                      isQueued: @escaping @MainActor (Copy) -> Bool,
                                      request: @escaping @MainActor (Copy) async throws -> RenditionsAnswer,
                                      received: @escaping @MainActor (Copy, WatchStateBook.State) -> Void) async {
    guard !copies.isEmpty, .now < deadline, !Task.isCancelled else { return }
    await withTaskGroup(of: Void.self) { group in
      group.addTask { @MainActor in
        for copy in copies {
          guard !Task.isCancelled, .now < deadline else { return }
          guard isQueued(copy) else { continue }
          guard let answer = try? await request(copy) else { continue }
          // A remove, account switch, foreground run or expiration may have won the race.
          let next = state(after: answer)
          if next != .queued, !Task.isCancelled, .now < deadline, isQueued(copy) { received(copy, next) }
        }
      }
      group.addTask { try? await Task.sleep(until: deadline, clock: .continuous) }
      await group.next()
      group.cancelAll()
    }
  }
}

/// One background session's wake (`backgroundTask(.urlSession)`): `wait` resolves at
/// `urlSessionDidFinishEvents`, also when those events came just before the wait began (a cold
/// launch delivers them before the task's closure runs), and at the latest after its timeout, so
/// a wake whose events never come does not hold the task until the system expires it.
final class BackgroundWake: @unchecked Sendable {
  static let TIMEOUT: TimeInterval = 20
  /// Events this recent count for a wait that begins now; older ones were an earlier wake's.
  static let EARLY_WINDOW: TimeInterval = 30

  private let lock = NSLock()
  private let clock: () -> Date
  /// The wakes waiting (the system can hand over a second before the first's events are in;
  /// each one's background task completes only when its wait returns).
  private var waiting: [UUID: CheckedContinuation<Void, Never>] = [:]
  /// When the events were delivered with nobody waiting.
  private var finishedEarlyAt: Date?

  init(clock: @escaping () -> Date = Date.init) {
    self.clock = clock
  }

  func wait(timeout: TimeInterval = BackgroundWake.TIMEOUT) async {
    let id = UUID()
    await withCheckedContinuation { (c: CheckedContinuation<Void, Never>) in
      lock.lock()
      let early = finishedEarlyAt.map { clock().timeIntervalSince($0) < Self.EARLY_WINDOW } ?? false
      finishedEarlyAt = nil
      if early {
        lock.unlock()
        c.resume()
        return
      }
      waiting[id] = c
      lock.unlock()
      DispatchQueue.main.asyncAfter(deadline: .now() + timeout) { self.giveUp(id) }
    }
  }

  private func giveUp(_ id: UUID) {
    lock.lock()
    let c = waiting.removeValue(forKey: id)
    lock.unlock()
    c?.resume()
  }

  /// `urlSessionDidFinishEvents`: resolve every wait on the main queue, after what the
  /// delegate already handed it.
  func finished() {
    lock.lock()
    let done = Array(waiting.values)
    waiting = [:]
    if done.isEmpty { finishedEarlyAt = clock() }
    lock.unlock()
    DispatchQueue.main.async { done.forEach { $0.resume() } }
  }
}
